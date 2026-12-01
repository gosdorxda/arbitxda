/**
 * PumpSwap (Pump AMM) discovery via the official on-chain program.
 * Program + account layout: github.com/pump-fun/pump-public-docs (PUMP_SWAP_README + idl/pump_amm.json)
 * Program ID: pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA
 * Reserves are read from pool_base_token_account / pool_quote_token_account (SPL / Token-2022).
 * Quotes use official constant-product math (lp 20 bps + protocol 5 bps from GlobalConfig).
 */
import type { DexPoolInfo } from "./dex-pools-types";
import { hasRpcEnv, isRetryableRpcError, rpcCall } from "./rpc-endpoints";

export const PUMP_SWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** lp 20 bps + protocol 5 bps from official GlobalConfig (docs). Creator fees may add on top. */
export const PUMP_SWAP_FEE_PCT = 0.25;
export const PUMP_SWAP_FEE_BPS = 25;

// Official IDL Pool fields (8-byte Anchor discriminator + body).
const OFF_BASE_MINT = 43;
const OFF_QUOTE_MINT = 75;
const OFF_BASE_VAULT = 139;
const OFF_QUOTE_VAULT = 171;
const POOL_DISC = Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]);
/** Official / observed live sizes including discriminator: 271 legacy, 287 (protocol/creator fee fields), 300–301 current allocation. */
const POOL_DATA_SIZES = [271, 287, 300, 301];

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function encodeBase58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const size = Math.ceil(((bytes.length - zeros) * 138) / 100) + 1;
  const b = new Uint8Array(size);
  let length = 0;
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i];
    let j = 0;
    for (let k = size - 1; (carry !== 0 || j < length) && k >= 0; k -= 1, j += 1) {
      carry += 256 * b[k];
      b[k] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    length = j;
  }
  let it = size - length;
  while (it < size && b[it] === 0) it += 1;
  let out = "1".repeat(zeros);
  for (; it < size; it += 1) out += B58[b[it]];
  return out;
}

const POOL_DISC_B58 = encodeBase58(POOL_DISC);

function pubkeyAt(data: Buffer, offset: number): string {
  return encodeBase58(data.subarray(offset, offset + 32));
}

const SOL_RPC_ENV = "SOL_RPC_URL";

async function rpc(method: string, params: unknown[], timeoutMs = 20_000): Promise<unknown> {
  return rpcCall({ envName: SOL_RPC_ENV, method, params, priority: "low", timeoutMs });
}

type GpaItem = { pubkey: string; account: { data: [string, string] | string } };

function accountData(item: GpaItem): Buffer | null {
  const data = item.account?.data;
  if (Array.isArray(data) && typeof data[0] === "string") {
    try {
      return Buffer.from(data[0], data[1] === "base58" ? "utf8" : "base64");
    } catch {
      return null;
    }
  }
  if (typeof data === "string") {
    try {
      return Buffer.from(data, "base64");
    } catch {
      return null;
    }
  }
  return null;
}

export type PumpSwapPoolRaw = {
  pool: string;
  baseMint: string;
  quoteMint: string;
  baseVault: string;
  quoteVault: string;
  reserveBase: number | null;
  reserveQuote: number | null;
  reserveBaseRaw: string | null;
  reserveQuoteRaw: string | null;
  baseDecimals: number | null;
  quoteDecimals: number | null;
};

const PUMP_TTL_MS = 10 * 60_000;
const PUMP_EMPTY_TTL_MS = 10 * 60_000;
const PUMP_RETRY_TTL_MS = 15_000;
const PUMP_DISABLED_TTL_MS = 30 * 60_000;
const pumpCache = new Map<string, { at: number; ttl: number; value: { pools: PumpSwapPoolRaw[]; error?: string; disabled?: boolean } }>();
const pumpInflight = new Map<string, Promise<{ pools: PumpSwapPoolRaw[]; error?: string; disabled?: boolean }>>();

let gpaDisabled = false;
let gpaWarned = false;

export function isPumpSwapGpaDisabled(): boolean {
  return gpaDisabled;
}

export function resetPumpSwapStateForTests(): void {
  gpaDisabled = false;
  gpaWarned = false;
  pumpCache.clear();
  pumpInflight.clear();
}

function isGpaUnsupported(msg: string): boolean {
  return /disabled|not (available|supported|allowed|enabled)|method not found|-32601|getProgramAccounts is not|forbidden|403|410|access denied|exclude.?from.?gpa|gpa.?not|unsupported method|method not found/i.test(msg);
}

function disableGpa(reason: string): void {
  gpaDisabled = true;
  if (gpaWarned) return;
  gpaWarned = true;
  console.warn(`[dex-pools] PumpSwap dinonaktifkan: RPC tidak mendukung getProgramAccounts (${reason.slice(0, 160)})`);
}

/**
 * Official constant-product quote: amount_out = afterFee * reserveOut / (reserveIn + afterFee)
 * where afterFee = amountIn * (10000 - feeBps) / 10000. Default fee = 25 bps (lp 20 + protocol 5).
 */
export function quotePumpSwapCp(amountInRaw: bigint, reserveInRaw: bigint, reserveOutRaw: bigint, feeBps = PUMP_SWAP_FEE_BPS): bigint {
  if (amountInRaw <= BigInt(0) || reserveInRaw <= BigInt(0) || reserveOutRaw <= BigInt(0)) return BigInt(0);
  const den = BigInt(10_000);
  const bps = BigInt(feeBps);
  const afterFee = (amountInRaw * (den - bps)) / den;
  return (afterFee * reserveOutRaw) / (reserveInRaw + afterFee);
}

function cacheTtl(value: { pools: PumpSwapPoolRaw[]; error?: string; disabled?: boolean }): number {
  if (value.disabled) return PUMP_DISABLED_TTL_MS;
  if (value.error && isGpaUnsupported(value.error)) return PUMP_DISABLED_TTL_MS;
  if (value.error && isRetryableRpcError(value.error)) return PUMP_RETRY_TTL_MS;
  if (value.error) return PUMP_RETRY_TTL_MS;
  return value.pools.length ? PUMP_TTL_MS : PUMP_EMPTY_TTL_MS;
}

export async function discoverPumpSwapPools(
  mint: string,
  opts?: { waitMs?: number },
): Promise<{ pools: PumpSwapPoolRaw[]; error?: string; pending?: boolean; cached?: boolean; disabled?: boolean }> {
  if (gpaDisabled) return { pools: [], disabled: true, pending: false, cached: true };
  if (!hasRpcEnv(SOL_RPC_ENV)) return { pools: [], error: "PumpSwap: SOL_RPC_URL belum diisi (getProgramAccounts)" };
  const hit = pumpCache.get(mint);
  if (hit && Date.now() - hit.at < hit.ttl) {
    return { ...hit.value, pending: false, cached: true };
  }
  let job = pumpInflight.get(mint);
  if (!job) {
    job = discoverPumpSwapPoolsUncached(mint)
      .then((value) => {
        pumpCache.set(mint, { at: Date.now(), ttl: cacheTtl(value), value });
        return value;
      })
      .finally(() => {
        pumpInflight.delete(mint);
      });
    pumpInflight.set(mint, job);
  }
  const waitMs = opts?.waitMs;
  if (waitMs != null && Number.isFinite(waitMs) && waitMs >= 0) {
    const stale = hit?.value;
    const raced = await Promise.race([
      job.then((value) => ({ ...value, pending: false as const, cached: false })),
      new Promise<{ pools: PumpSwapPoolRaw[]; error?: string; pending: true; cached?: boolean; disabled?: boolean }>((resolve) => {
        setTimeout(() => {
          resolve({
            pools: stale?.pools ?? [],
            error: stale?.error,
            disabled: stale?.disabled,
            pending: true,
            cached: Boolean(stale),
          });
        }, waitMs);
      }),
    ]);
    return raced;
  }
  const value = await job;
  return { ...value, pending: false, cached: false };
}

function gpaParams(offset: number, mint: string, dataSize?: number): unknown[] {
  const filters: Array<Record<string, unknown>> = [
    { memcmp: { offset: 0, bytes: POOL_DISC_B58 } },
    { memcmp: { offset, bytes: mint } },
  ];
  if (dataSize != null) filters.unshift({ dataSize });
  return [
    PUMP_SWAP_PROGRAM,
    { encoding: "base64", commitment: "confirmed", filters },
  ];
}

function needsDataSize(msg: string): boolean {
  return /dataSize|data size|must.*(filter|size)|too many accounts|scan too large/i.test(msg);
}

async function gpaSide(offset: number, mint: string): Promise<GpaItem[]> {
  try {
    const value = await rpc("getProgramAccounts", gpaParams(offset, mint));
    return Array.isArray(value) ? (value as GpaItem[]) : [];
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (isGpaUnsupported(msg) || !needsDataSize(msg)) throw error;
    const settled = await Promise.allSettled(POOL_DATA_SIZES.map((dataSize) => rpc("getProgramAccounts", gpaParams(offset, mint, dataSize))));
    const items: GpaItem[] = [];
    const errors: unknown[] = [];
    for (const row of settled) {
      if (row.status === "fulfilled") {
        if (Array.isArray(row.value)) items.push(...(row.value as GpaItem[]));
        continue;
      }
      errors.push(row.reason);
    }
    if (items.length) return items;
    if (errors.length) throw errors[0];
    return items;
  }
}

async function discoverPumpSwapPoolsUncached(mint: string): Promise<{ pools: PumpSwapPoolRaw[]; error?: string; disabled?: boolean }> {
  if (gpaDisabled) return { pools: [], disabled: true };
  if (!hasRpcEnv(SOL_RPC_ENV)) return { pools: [], error: "PumpSwap: SOL_RPC_URL belum diisi (getProgramAccounts)" };
  try {
    const [asBase, asQuote] = await Promise.all([gpaSide(OFF_BASE_MINT, mint), gpaSide(OFF_QUOTE_MINT, mint)]);
    const items = [...asBase, ...asQuote];
    const seen = new Set<string>();
    const raw: PumpSwapPoolRaw[] = [];
    for (const item of items) {
      if (!item?.pubkey || seen.has(item.pubkey)) continue;
      const buf = accountData(item);
      if (!buf || buf.length < 203) continue;
      if (!buf.subarray(0, 8).equals(POOL_DISC)) continue;
      seen.add(item.pubkey);
      raw.push({
        pool: item.pubkey,
        baseMint: pubkeyAt(buf, OFF_BASE_MINT),
        quoteMint: pubkeyAt(buf, OFF_QUOTE_MINT),
        baseVault: pubkeyAt(buf, OFF_BASE_VAULT),
        quoteVault: pubkeyAt(buf, OFF_QUOTE_VAULT),
        reserveBase: null,
        reserveQuote: null,
        reserveBaseRaw: null,
        reserveQuoteRaw: null,
        baseDecimals: null,
        quoteDecimals: null,
      });
    }
    const vaults = [...new Set(raw.flatMap((p) => [p.baseVault, p.quoteVault]))];
    if (vaults.length) {
      const accs = (await rpc("getMultipleAccounts", [
        vaults,
        { encoding: "jsonParsed", commitment: "confirmed" },
      ])) as {
        value?: Array<{
          data?: { parsed?: { info?: { tokenAmount?: { amount?: string; uiAmount?: number; decimals?: number } } } };
        } | null>;
      };
      const byVault = new Map<string, { ui: number; decimals: number; raw: string }>();
      (accs?.value ?? []).forEach((v, i) => {
        const ta = v?.data?.parsed?.info?.tokenAmount;
        if (!ta) return;
        const rawAmt = typeof ta.amount === "string" ? ta.amount : null;
        if (typeof ta.uiAmount === "number" || rawAmt) {
          byVault.set(vaults[i], {
            ui: typeof ta.uiAmount === "number" ? ta.uiAmount : Number(rawAmt) / 10 ** (ta.decimals ?? 0),
            decimals: ta.decimals ?? 0,
            raw: rawAmt ?? "",
          });
        }
      });
      for (const p of raw) {
        const b = byVault.get(p.baseVault);
        const q = byVault.get(p.quoteVault);
        if (b) {
          p.reserveBase = b.ui;
          p.baseDecimals = b.decimals;
          p.reserveBaseRaw = b.raw || null;
        }
        if (q) {
          p.reserveQuote = q.ui;
          p.quoteDecimals = q.decimals;
          p.reserveQuoteRaw = q.raw || null;
        }
      }
    }
    return { pools: raw };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (isGpaUnsupported(msg)) {
      disableGpa(msg);
      return { pools: [], disabled: true };
    }
    return { pools: [], error: `PumpSwap: ${msg}` };
  }
}

export function pumpSwapToInfo(
  mint: string,
  tokenSymbol: string | null,
  p: PumpSwapPoolRaw,
  quote: { symbol: string; usd: number | null },
): DexPoolInfo {
  const tokenIsBase = p.baseMint === mint;
  const reserveToken = tokenIsBase ? p.reserveBase : p.reserveQuote;
  const reserveQuote = tokenIsBase ? p.reserveQuote : p.reserveBase;
  const midUsd =
    reserveToken != null && reserveToken > 0 && reserveQuote != null && quote.usd != null
      ? (reserveQuote / reserveToken) * quote.usd
      : null;
  const liquidityUsd =
    reserveToken != null && reserveQuote != null && midUsd != null && quote.usd != null
      ? reserveToken * midUsd + reserveQuote * quote.usd
      : null;
  const noUsd = midUsd == null;
  return {
    dex: "pumpswap",
    pool: p.pool,
    pair: `${tokenSymbol ?? "TOKEN"}/${quote.symbol}`,
    quoteToken: tokenIsBase ? p.quoteMint : p.baseMint,
    quoteSymbol: quote.symbol,
    feePct: PUMP_SWAP_FEE_PCT,
    reserveToken,
    reserveQuote,
    liquidityUsd,
    midUsd,
    execUsd: null,
    impactPct: null,
    untradeable: !reserveToken || !reserveQuote,
    note: !reserveToken || !reserveQuote ? "PumpSwap · reserve 0" : noUsd ? "PumpSwap · tanpa harga USD" : "PumpSwap · harga mid",
  };
}

/** Convert a human amount to raw integer, preferring an exact decimal string when given. */
export function humanToRaw(amount: number, decimals: number, amountStr?: string): bigint {
  if (amountStr && /^\d+(\.\d+)?$/.test(amountStr.trim())) {
    const [w, f = ""] = amountStr.trim().split(".");
    const frac = (f + "0".repeat(decimals)).slice(0, decimals);
    return BigInt(w || "0") * BigInt(10) ** BigInt(decimals) + BigInt(frac || "0");
  }
  if (!Number.isFinite(amount) || amount <= 0) return BigInt(0);
  const scaled = BigInt(Math.round(amount * 1e6));
  return (scaled * BigInt(10) ** BigInt(decimals)) / BigInt(1_000_000);
}

export function rawToHuman(raw: bigint, decimals: number): number {
  if (decimals <= 0) return Number(raw);
  const den = BigInt(10) ** BigInt(decimals);
  return Number(raw) / Number(den);
}

export function uiReserveToRaw(ui: number, decimals: number, raw?: string | null): bigint {
  if (raw && /^\d+$/.test(raw)) return BigInt(raw);
  return humanToRaw(ui, decimals);
}
