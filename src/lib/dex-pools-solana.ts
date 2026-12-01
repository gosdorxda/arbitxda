/**
 * Deteksi pool Solana (server-only): Raydium + Orca lewat API publik resmi masing-masing.
 * - Raydium: api-v3.raydium.io (pools/info/mint, mint/price) + transaction-v1.raydium.io (compute/swap-base-in) untuk harga eksekusi.
 * - Orca: api.orca.so/v2/solana/pools?token= (whirlpool) untuk daftar pool. Quote simulasi on-demand
 *   lewat @orca-so/whirlpools-core + state on-chain (bukan HTTP quote).
 * - Meteora: Data API resmi dlmm.datapi.meteora.ag (DLMM) + damm-v2.datapi.meteora.ag (DAMM v2), filter token_x / token_y.
 *   Quote resmi lewat SDK on-chain (@meteora-ag/dlmm, @meteora-ag/cp-amm-sdk) — belum dipasang.
 * - PumpSwap: program resmi pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA (pump-public-docs IDL),
 *   discovery getProgramAccounts via SOL_RPC_URL, reserve dari token account pool.
 *   Quote simulasi: constant-product resmi (lp 20 bps + protocol 5 bps).
 * - SOL_RPC_URL: opsional untuk desimal; wajib untuk PumpSwap.
 * Semua pair dari API resmi diambil (bukan hanya quote USDC/USDT/SOL). Counter non-stable dihargai
 * lewat hop resmi (Raydium mint/price); kalau tidak ada, pool tetap ditampilkan dengan status
 * 'tanpa harga USD' dan tidak ikut Best DEX / gap / ref.
 * Tidak memakai DexScreener / GeckoTerminal.
 */
import { sleep } from "./rate-limit";
import { dexPoolKey, summarizeMid, type DexSourceTiming } from "./dex-pools-types";
import { tokenAmountToRaw, type DexId, type DexPoolInfo, type DexPoolsResult, type DexSimAmountUnit, type DexSimResult, type DexSimRow, type DexSimSide } from "./dex-pools-types";
import { SOL_STABLES } from "./dex-stable-tokens";
import { discoverPumpSwapPools, humanToRaw, pumpSwapToInfo, quotePumpSwapCp, rawToHuman, uiReserveToRaw } from "./dex-pumpswap";
import { quoteOrcaWhirlpool } from "./dex-sim-orca";
import { hasRpcEnv, rpcCall } from "./rpc-endpoints";

type SolBase = { symbol: string; mint: string; decimals: number; stable: boolean };

export const SOL_RPC_ENV = "SOL_RPC_URL";
const WSOL: SolBase = { symbol: "SOL", mint: "So11111111111111111111111111111111111111112", decimals: 9, stable: false };
const SOL_BASES: SolBase[] = [
  WSOL,
  ...SOL_STABLES.map((s) => ({ symbol: s.symbol, mint: s.address, decimals: s.decimals, stable: s.stable })),
];
const MAX_POOLS_PER_DEX = 16;
const RETRIES = 1;
const SRC_TTL_MS = 5 * 60_000;
const PRICE_TTL_MS = 5 * 60_000;
const srcCache = new Map<string, { at: number; value: unknown }>();
const priceCache = new Map<string, { at: number; usd: number }>();
const hopCache = new Map<string, { at: number; usd: number | null; ttl?: number }>();

const hostActive = new Map<string, number>();
const hostWaiters = new Map<string, Array<() => void>>();
const HOST_MAX: Record<string, number> = {
  "api-v3.raydium.io": 6,
  "transaction-v1.raydium.io": 4,
  "api.orca.so": 1,
  "dlmm.datapi.meteora.ag": 4,
  "damm-v2.datapi.meteora.ag": 4,
};

async function withHostLimit<T>(url: string, fn: () => Promise<T>): Promise<T> {
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    return fn();
  }
  const max = HOST_MAX[host] ?? 8;
  while ((hostActive.get(host) ?? 0) >= max) {
    await new Promise<void>((resolve) => {
      const list = hostWaiters.get(host) ?? [];
      list.push(resolve);
      hostWaiters.set(host, list);
    });
  }
  hostActive.set(host, (hostActive.get(host) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    hostActive.set(host, Math.max(0, (hostActive.get(host) ?? 1) - 1));
    hostWaiters.get(host)?.shift()?.();
  }
}

async function fetchJson(url: string, init?: RequestInit, timeoutMs = 8_000): Promise<unknown> {
  try {
    if (new URL(url).host === "api.orca.so") {
      throw new Error("Orca harus lewat fetchOrcaPoolsForMint");
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("fetchOrcaPoolsForMint")) throw error;
  }
  return withHostLimit(url, () => fetchJsonUncached(url, init, timeoutMs));
}

async function fetchJsonUncached(url: string, init?: RequestInit, timeoutMs = 8_000): Promise<unknown> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...init,
        headers: { Accept: "application/json", ...(init?.headers ?? {}) },
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`HTTP ${res.status}`);
        const retryAfter = Number(res.headers.get("retry-after"));
        if (attempt < RETRIES) {
          await sleep(Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 600 * 2 ** attempt, 2_000));
          continue;
        }
        throw lastError;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      if (/^HTTP 4\d\d/.test(msg) && !/429/.test(msg)) throw error;
      if (attempt < RETRIES) {
        await sleep(600 * 2 ** attempt);
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function num(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function toRaw(amount: number, decimals: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "0";
  const scaled = BigInt(Math.round(amount * 1e6));
  return ((scaled * BigInt(10) ** BigInt(decimals)) / BigInt(1_000_000)).toString();
}

function fromRaw(raw: string | number | null | undefined, decimals: number): number | null {
  if (raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n / 10 ** decimals : null;
}


function shortMint(mint: string): string {
  return mint.length <= 8 ? mint : `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

type QuoteRef = SolBase & { usd: number | null; hop: boolean };

function priceMapFrom(res: unknown): Record<string, number> {
  const data = ((res as { data?: Record<string, string> } | null)?.data ?? {}) as Record<string, string>;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(data)) {
    const n = num(v);
    if (n != null && n > 0) out[k] = n;
  }
  return out;
}

function rememberPrices(prices: Record<string, number>): void {
  const at = Date.now();
  for (const [mint, usd] of Object.entries(prices)) {
    if (usd > 0) priceCache.set(mint, { at, usd });
  }
}

function cachedPrice(mint: string): number | undefined {
  const hit = priceCache.get(mint);
  if (hit && Date.now() - hit.at < PRICE_TTL_MS) return hit.usd;
  return undefined;
}

async function fetchJsonCached(url: string): Promise<{ value: unknown; cached: boolean }> {
  const hit = srcCache.get(url);
  if (hit && Date.now() - hit.at < SRC_TTL_MS) return { value: hit.value, cached: true };
  const value = await fetchJson(url);
  srcCache.set(url, { at: Date.now(), value });
  return { value, cached: false };
}

async function timeSource<T>(
  source: string,
  fn: () => Promise<T>,
  pick?: (value: T) => Partial<DexSourceTiming>,
): Promise<{ value: T; timing: DexSourceTiming }> {
  const t0 = Date.now();
  try {
    const value = await fn();
    return { value, timing: { source, ms: Date.now() - t0, ...(pick ? pick(value) : {}) } };
  } catch (error) {
    const timing: DexSourceTiming = {
      source,
      ms: Date.now() - t0,
      error: error instanceof Error ? error.message : String(error),
    };
    return { value: undefined as T, timing };
  }
}

const priceMiss = new Map<string, number>();

async function fillMintPrices(mints: string[]): Promise<{ map: Record<string, number>; fetched: number; cached: number; ms: number; error?: string }> {
  const t0 = Date.now();
  const map: Record<string, number> = {};
  const need: string[] = [];
  let cached = 0;
  for (const m of mints) {
    const usd = cachedPrice(m);
    if (usd != null) {
      map[m] = usd;
      cached += 1;
    } else if ((priceMiss.get(m) ?? 0) + PRICE_TTL_MS > Date.now()) {
      cached += 1;
    } else if (!need.includes(m)) need.push(m);
  }
  let error: string | undefined;
  let fetched = 0;
  for (let i = 0; i < need.length; i += 40) {
    const chunk = need.slice(i, i + 40);
    try {
      const extra = await fetchJson(`https://api-v3.raydium.io/mint/price?mints=${chunk.join(",")}`);
      const part = priceMapFrom(extra);
      rememberPrices(part);
      Object.assign(map, part);
      fetched += chunk.length;
      const at = Date.now();
      for (const m of chunk) if (part[m] == null) priceMiss.set(m, at);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      break;
    }
  }
  return { map, fetched, cached, ms: Date.now() - t0, error };
}

type MintMeta = { address: string; symbol?: string; decimals?: number };

type RaydiumPool = {
  type?: string;
  id: string;
  mintA: MintMeta;
  mintB: MintMeta;
  price?: number;
  mintAmountA?: number;
  mintAmountB?: number;
  feeRate?: number;
  tvl?: number;
};

type MeteoraPool = {
  address: string;
  name?: string;
  token_x: MintMeta;
  token_y: MintMeta;
  token_x_amount?: number;
  token_y_amount?: number;
  tvl?: number;
  current_price?: number;
  is_blacklisted?: boolean;
  pool_config?: { bin_step?: number; base_fee_pct?: number; concentrated_liquidity?: boolean; min_price?: number; max_price?: number };
  dynamic_fee_pct?: number;
};

type MeteoraKind = "DLMM" | "DAMM v2";

const METEORA_APIS: Array<{ kind: MeteoraKind; base: string }> = [
  { kind: "DLMM", base: "https://dlmm.datapi.meteora.ag" },
  { kind: "DAMM v2", base: "https://damm-v2.datapi.meteora.ag" },
];

async function meteoraPools(mint: string): Promise<{ pools: Array<MeteoraPool & { kind: MeteoraKind }>; errors: string[] }> {
  const errors: string[] = [];
  const jobs = METEORA_APIS.flatMap((api) =>
    (["token_x", "token_y"] as const).map(async (side) => {
      const url = `${api.base}/pools?page=1&page_size=20&sort_by=tvl:desc&filter_by=${encodeURIComponent(`${side}=${mint}`)}`;
      try {
        const json = (await fetchJsonCached(url)).value as { data?: MeteoraPool[] };
        return (json?.data ?? []).filter(Boolean).map((p) => ({ ...p, kind: api.kind }));
      } catch (e) {
        errors.push(`Meteora ${api.kind}: ${e instanceof Error ? e.message : e}`);
        return [] as Array<MeteoraPool & { kind: MeteoraKind }>;
      }
    }),
  );
  const seen = new Set<string>();
  const pools: Array<MeteoraPool & { kind: MeteoraKind }> = [];
  for (const list of await Promise.all(jobs)) {
    for (const p of list) {
      if (!p?.address || seen.has(p.address)) continue;
      seen.add(p.address);
      pools.push(p);
    }
  }
  return { pools, errors: [...new Set(errors)] };
}

type OrcaPool = {
  address: string;
  feeRate?: number;
  liquidity?: string;
  price?: string;
  tokenMintA: string;
  tokenMintB: string;
  tokenA?: MintMeta;
  tokenB?: MintMeta;
  tokenBalanceA?: string;
  tokenBalanceB?: string;
  tvlUsdc?: string;
  hasWarning?: boolean;
};

const ORCA_HOST = "api.orca.so";
const ORCA_CONCURRENCY = 1;
const ORCA_PACE_MS = 200;
const ORCA_TIMEOUT_MS = 3_000;
const ORCA_RETRY_SLEEP_MAX_MS = 400;
const ORCA_CIRCUIT_MS = 60_000;
const ORCA_CACHE_TTL_MS = 3 * 60_000;
const ORCA_NEG_TTL_MS = 30_000;
export const SOLANA_LITE_BUDGET_MS = 4_000;
export const SOLANA_DETAIL_BUDGET_MS = 8_000;

type OrcaFetchResult = {
  pools: OrcaPool[];
  cached: boolean;
  error?: string;
  skipped?: boolean;
};

const orcaPoolCache = new Map<string, { at: number; ttl: number; result: OrcaFetchResult }>();
let orcaPausedUntil = 0;
let orcaFetchCount = 0;
let orcaCircuitWarned = false;
let orcaActive = 0;
let orcaLastStart = 0;
type OrcaWaiter = { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
const orcaWaiters: OrcaWaiter[] = [];

export function isOrcaCircuitOpen(now = Date.now()): boolean {
  return now < orcaPausedUntil;
}

export function getOrcaFetchCount(): number {
  return orcaFetchCount;
}

export function resetOrcaStateForTests(): void {
  orcaPoolCache.clear();
  orcaPausedUntil = 0;
  orcaFetchCount = 0;
  orcaCircuitWarned = false;
  orcaActive = 0;
  orcaLastStart = 0;
  while (orcaWaiters.length) {
    const waiter = orcaWaiters.shift();
    if (!waiter) break;
    clearTimeout(waiter.timer);
    waiter.reject(new Error("reset"));
  }
}

function tripOrcaCircuit(): void {
  orcaPausedUntil = Date.now() + ORCA_CIRCUIT_MS;
  if (!orcaCircuitWarned) {
    orcaCircuitWarned = true;
    console.warn("[dex-pools] Orca dilewati ~60s setelah HTTP 429");
  }
  while (orcaWaiters.length) {
    const waiter = orcaWaiters.shift();
    if (!waiter) break;
    clearTimeout(waiter.timer);
    waiter.reject(new Error("orca skipped (429)"));
  }
}

function readOrcaCache(mint: string, now = Date.now()): OrcaFetchResult | null {
  const hit = orcaPoolCache.get(mint);
  if (!hit) return null;
  if (now - hit.at >= hit.ttl) {
    orcaPoolCache.delete(mint);
    return null;
  }
  return { ...hit.result, cached: true };
}

function writeOrcaCache(mint: string, result: OrcaFetchResult, ttl: number): void {
  orcaPoolCache.set(mint, { at: Date.now(), ttl, result: { ...result, cached: false } });
}

function parseRetryAfterMs(res: Response): number | null {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) return sec * 1000;
  const when = Date.parse(raw);
  if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  return null;
}

async function acquireOrcaSlot(deadline: number): Promise<void> {
  if (isOrcaCircuitOpen()) throw new Error("orca skipped (429)");
  const tryEnter = (): boolean => {
    if (isOrcaCircuitOpen()) throw new Error("orca skipped (429)");
    if (orcaActive >= ORCA_CONCURRENCY) return false;
    const waitPace = orcaLastStart + ORCA_PACE_MS - Date.now();
    if (waitPace > 0) return false;
    orcaActive += 1;
    orcaLastStart = Date.now();
    return true;
  };
  if (tryEnter()) return;
  const remain = deadline - Date.now();
  if (remain <= 0) throw new Error("orca skipped (budget)");
  await new Promise<void>((resolve, reject) => {
    const waiter: OrcaWaiter = {
      resolve: () => resolve(),
      reject,
      timer: setTimeout(() => {
        const i = orcaWaiters.indexOf(waiter);
        if (i >= 0) orcaWaiters.splice(i, 1);
        reject(new Error("orca skipped (budget)"));
      }, remain),
    };
    orcaWaiters.push(waiter);
  });
  if (!tryEnter()) throw new Error("orca skipped (budget)");
}

function releaseOrcaSlot(): void {
  orcaActive = Math.max(0, orcaActive - 1);
  const next = orcaWaiters.shift();
  if (!next) return;
  clearTimeout(next.timer);
  const pace = Math.max(0, orcaLastStart + ORCA_PACE_MS - Date.now());
  if (pace > 0) setTimeout(() => next.resolve(), pace);
  else next.resolve();
}

async function fetchOrcaJson(url: string, timeoutMs: number, allowRetry: boolean): Promise<unknown> {
  let lastError: unknown = null;
  const attempts = allowRetry ? 2 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (isOrcaCircuitOpen()) throw new Error("orca skipped (429)");
    try {
      orcaFetchCount += 1;
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429) {
        const retryMs = parseRetryAfterMs(res);
        tripOrcaCircuit();
        lastError = new Error("HTTP 429");
        if (allowRetry && attempt === 0 && retryMs != null && retryMs > 0 && retryMs <= ORCA_RETRY_SLEEP_MAX_MS) {
          await sleep(retryMs);
          continue;
        }
        throw lastError;
      }
      if (res.status >= 500) {
        lastError = new Error(`HTTP ${res.status}`);
        if (allowRetry && attempt === 0) {
          await sleep(200);
          continue;
        }
        throw lastError;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("skipped")) throw error instanceof Error ? error : new Error(msg);
      if (/^HTTP 4\d\d/.test(msg) && !/429/.test(msg)) throw error;
      if (allowRetry && attempt === 0 && !/429/.test(msg)) {
        await sleep(200);
        continue;
      }
      break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function fetchOrcaPoolsForMint(mint: string, deadline: number): Promise<OrcaFetchResult> {
  const cached = readOrcaCache(mint);
  if (cached) return cached;
  if (isOrcaCircuitOpen()) {
    return { pools: [], cached: false, skipped: true, error: "skipped (429)" };
  }
  const remain = deadline - Date.now();
  if (remain <= 0) return { pools: [], cached: false, skipped: true, error: "skipped (budget)" };
  const url = `https://api.orca.so/v2/solana/pools?token=${mint}&sortBy=tvl&sortDirection=desc&size=30`;
  try {
    await acquireOrcaSlot(deadline);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { pools: [], cached: false, skipped: true, error: msg.replace(/^orca /, "") };
  }
  try {
    const timeoutMs = Math.max(200, Math.min(ORCA_TIMEOUT_MS, deadline - Date.now()));
    const json = (await fetchOrcaJson(url, timeoutMs, true)) as { data?: OrcaPool[] } | null;
    const pools = ((json?.data ?? []) as OrcaPool[]).filter(Boolean);
    const result: OrcaFetchResult = { pools, cached: false };
    writeOrcaCache(mint, result, ORCA_CACHE_TTL_MS);
    return result;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const skipped = /skipped/.test(msg);
    const is429 = /429/.test(msg);
    const result: OrcaFetchResult = { pools: [], cached: false, skipped, error: is429 ? "skipped (429)" : msg };
    writeOrcaCache(mint, result, is429 || skipped ? ORCA_NEG_TTL_MS : ORCA_NEG_TTL_MS);
    return result;
  } finally {
    releaseOrcaSlot();
  }
}

async function rpcDecimals(mint: string, timeoutMs = 3_000): Promise<number | null> {
  try {
    const value = await rpcCall<{ value?: { decimals?: number } }>({
      envName: SOL_RPC_ENV,
      method: "getTokenSupply",
      params: [mint],
      priority: "high",
      timeoutMs,
    });
    const d = value?.value?.decimals;
    return typeof d === "number" ? d : null;
  } catch {
    return null;
  }
}

function emptyResult(mint: string, sizeUsd: number, warnings: string[]): DexPoolsResult {
  return {
    chain: "SOL",
    chainName: "Solana",
    contract: mint,
    symbol: null,
    decimals: null,
    sizeUsd,
    refUsd: null,
    refSource: null,
    pools: [],
    cow: null,
    bestDex: null,
    bestPool: null,
    bestExecUsd: null,
    gapPct: null,
    vsCowPct: null,
    dexes: [],
    fetchedAt: Date.now(),
    warnings,
  };
}


/** Harga USD mint lawan lewat pool resmi vs stable/SOL (Raydium pools/info/mint; Orca hanya jika circuit tertutup). */
async function hopUsdFromOfficialPools(
  counterMint: string,
  solUsd: number | null,
  baseByMint: Map<string, SolBase>,
  opts?: { deadline?: number; allowOrca?: boolean },
): Promise<number | null> {
  const hit = hopCache.get(counterMint);
  const ttl = hit?.ttl ?? PRICE_TTL_MS;
  if (hit && Date.now() - hit.at < ttl) return hit.usd;
  const best: { usd: number | null; tvl: number } = { usd: null, tvl: -1 };
  const consider = (usd: number | null, tvl: number | null) => {
    if (usd == null || !(usd > 0)) return;
    const tvlScore = tvl != null && tvl > 0 ? tvl : 0;
    if (best.usd == null || tvlScore > best.tvl) {
      best.usd = usd;
      best.tvl = tvlScore;
    }
  };
  const rayUrl = `https://api-v3.raydium.io/pools/info/mint?mint1=${counterMint}&poolType=all&poolSortField=liquidity&sortType=desc&pageSize=10&page=1`;
  const allowOrca = opts?.allowOrca !== false && !isOrcaCircuitOpen();
  const deadline = opts?.deadline ?? Date.now() + 3_000;
  const [rayRes, orcaRes] = await Promise.all([
    fetchJsonCached(rayUrl).catch(() => null),
    allowOrca ? fetchOrcaPoolsForMint(counterMint, deadline) : Promise.resolve(null),
  ]);
  const rayJson = rayRes?.value as { data?: { data?: RaydiumPool[] } } | undefined;
  for (const pool of rayJson?.data?.data ?? []) {
    const isA = pool.mintA?.address === counterMint;
    const other = isA ? pool.mintB : pool.mintA;
    if (!other?.address || (isA ? pool.mintA : pool.mintB)?.address !== counterMint) continue;
    const known = baseByMint.get(other.address);
    const otherUsd = known ? (known.stable ? 1 : solUsd) : null;
    if (otherUsd == null) continue;
    const priceBA = num(pool.price);
    if (!priceBA || priceBA <= 0) continue;
    consider((isA ? priceBA : 1 / priceBA) * otherUsd, num(pool.tvl));
  }
  for (const pool of orcaRes?.pools ?? []) {
    const isA = pool.tokenMintA === counterMint;
    if (!isA && pool.tokenMintB !== counterMint) continue;
    const otherMint = isA ? pool.tokenMintB : pool.tokenMintA;
    const known = baseByMint.get(otherMint);
    const otherUsd = known ? (known.stable ? 1 : solUsd) : null;
    if (otherUsd == null) continue;
    const priceBA = num(pool.price);
    if (!priceBA || priceBA <= 0) continue;
    consider((isA ? priceBA : 1 / priceBA) * otherUsd, num(pool.tvlUsdc));
  }
  const hopTtl = best.usd != null && best.usd > 0 ? PRICE_TTL_MS : ORCA_NEG_TTL_MS;
  hopCache.set(counterMint, { at: Date.now(), usd: best.usd, ttl: hopTtl });
  if (best.usd != null && best.usd > 0) priceCache.set(counterMint, { at: Date.now(), usd: best.usd });
  return best.usd;
}

export async function detectSolanaPools(
  mint: string,
  opts: { sizeUsd: number; hintUsd?: number | null; detail?: boolean; timings?: DexSourceTiming[] },
): Promise<DexPoolsResult> {
  const warnings: string[] = [];
  const sizeUsd = opts.sizeUsd;
  const baseByMint = new Map(SOL_BASES.map((b) => [b.mint, b]));
  const rpcUrl = hasRpcEnv(SOL_RPC_ENV) ? SOL_RPC_ENV : null;


  const detail = opts.detail === true;
  const budget = detail ? SOLANA_DETAIL_BUDGET_MS : SOLANA_LITE_BUDGET_MS;
  const deadline = Date.now() + budget;
  const remain = () => Math.max(0, deadline - Date.now());
  const pumpWait = Math.min(detail ? 3_000 : 1_000, Math.max(200, remain()));
  const rayUrl = `https://api-v3.raydium.io/pools/info/mint?mint1=${mint}&poolType=all&poolSortField=liquidity&sortType=desc&pageSize=30&page=1`;
  let orcaSettled: OrcaFetchResult | undefined;
  const orcaP = fetchOrcaPoolsForMint(mint, Date.now() + Math.min(ORCA_TIMEOUT_MS, budget)).then((v) => {
    orcaSettled = v;
    return v;
  });
  const [priceWrap, rayWrap, rpcDec, metWrap, pumpWrap] = await Promise.all([
    timeSource("price", () => fillMintPrices([WSOL.mint, mint])),
    timeSource("raydium", () => fetchJsonCached(rayUrl), (v) => ({
      cached: v.cached,
      pools: ((((v.value as { data?: { data?: RaydiumPool[] } } | null)?.data?.data ?? []) as RaydiumPool[]).length),
    })),
    rpcUrl ? rpcDecimals(mint, Math.min(3_000, budget)).catch(() => null) : Promise.resolve(null),
    timeSource("meteora", () => meteoraPools(mint), (v) => ({ pools: v.pools.length, error: v.errors[0] })),
    timeSource("pump", () => discoverPumpSwapPools(mint, { waitMs: pumpWait }), (v) => ({
      pools: v.pools.length,
      cached: v.cached,
      error: v.pending || v.disabled || !v.error ? undefined : v.error,
    })),
  ]);
  const orcaLeft = remain();
  const orcaWrap = await timeSource("orca", async () => {
    if (orcaSettled) return orcaSettled;
    const cached = readOrcaCache(mint);
    if (cached) return cached;
    if (orcaLeft <= 0) return { pools: [] as OrcaPool[], cached: false, skipped: true, error: "skipped (budget)" };
    return await Promise.race([
      orcaP,
      sleep(orcaLeft).then(() => orcaSettled ?? readOrcaCache(mint) ?? {
        pools: [] as OrcaPool[],
        cached: false,
        skipped: true,
        error: "skipped (budget)",
      }),
    ]);
  }, (v) => ({
    cached: v.cached,
    pools: v.pools.length,
    error: v.error,
  }));
  const pricePack = priceWrap.value;
  const rayRes = rayWrap.value?.value ?? null;
  const orcaRes = orcaWrap.value;
  const metRes = metWrap.value ?? { pools: [], errors: [] as string[] };
  const pumpRes = pumpWrap.value ?? { pools: [], error: pumpWrap.timing.error };
  if (priceWrap.timing.error) warnings.push(`Raydium price: ${priceWrap.timing.error}`);
  if (rayWrap.timing.error) warnings.push(`Raydium pools: ${rayWrap.timing.error}`);
  if (orcaWrap.value?.error) warnings.push(`Orca pools: ${orcaWrap.value.error}`);
  warnings.push(...(metRes.errors ?? []));
  // PumpSwap errors: no-pool and gPA-disabled are quiet (cached / one process warning). Do not warn per token.
  const timings = opts.timings;
  if (timings) timings.push(priceWrap.timing, rayWrap.timing, orcaWrap.timing, metWrap.timing, pumpWrap.timing);

  const prices: Record<string, number> = { ...(pricePack?.map ?? {}) };
  const solUsd = prices[WSOL.mint] ?? cachedPrice(WSOL.mint) ?? null;
  const apiTokenUsd = prices[mint] ?? cachedPrice(mint) ?? null;
    const baseUsd = (b: SolBase): number | null => (b.stable ? 1 : solUsd);

  let symbol: string | null = null;
  let decimals: number | null = rpcDec;
  const pools: Array<DexPoolInfo & { base: SolBase }> = [];

  const rayPools = (((rayRes as { data?: { data?: RaydiumPool[] } } | null)?.data?.data ?? []) as RaydiumPool[]).filter(Boolean);
  const orcaPools = (orcaRes?.pools ?? []).filter(Boolean);
  const metSorted = [...metRes.pools].sort((a, b) => (num(b.tvl) ?? -1) - (num(a.tvl) ?? -1));

  // Kumpulkan mint lawan, lalu hop harga USD resmi (Raydium mint/price) untuk yang bukan base whitelist.
  const otherMints = new Set<string>();
  const noteMint = (addr?: string, meta?: MintMeta) => {
    if (!addr) return;
    if (addr === mint) {
      symbol = symbol ?? meta?.symbol ?? null;
      if (decimals == null && typeof meta?.decimals === "number") decimals = meta.decimals;
      return;
    }
    otherMints.add(addr);
    const known = baseByMint.get(addr);
    if (known && typeof meta?.decimals === "number" && known.decimals !== meta.decimals) {
      known.decimals = meta.decimals;
    }
  };
  for (const p of rayPools) {
    noteMint(p.mintA?.address, p.mintA);
    noteMint(p.mintB?.address, p.mintB);
  }
  for (const p of orcaPools) {
    noteMint(p.tokenMintA, p.tokenA);
    noteMint(p.tokenMintB, p.tokenB);
  }
  for (const p of metSorted) {
    noteMint(p.token_x?.address, p.token_x);
    noteMint(p.token_y?.address, p.token_y);
  }
  for (const p of pumpRes.pools) {
    otherMints.add(p.baseMint === mint ? p.quoteMint : p.baseMint);
  }
  const missing = [...otherMints].filter((m) => prices[m] == null && !baseByMint.get(m)?.stable);
  if (missing.length) {
    const extra = await fillMintPrices(missing);
    Object.assign(prices, extra.map);
    if (timings) timings.push({ source: "mint/price", ms: extra.ms, cached: extra.fetched === 0, error: extra.error });
    if (extra.error) warnings.push(`Raydium hop price: ${extra.error}`);
  }
  // Hop lanjutan: cache dulu; fetch pool resmi hanya di jalur detail (modal).
  for (const m of otherMints) {
    if (prices[m] != null || baseByMint.get(m)?.stable) continue;
    const usd = cachedPrice(m);
    if (usd != null && usd > 0) prices[m] = usd;
  }
  const still = [...otherMints].filter((m) => prices[m] == null && !baseByMint.get(m)?.stable);
  if (detail && still.length) {
    const tvlByOther = new Map<string, number>();
    for (const pool of rayPools) {
      const other = pool.mintA?.address === mint ? pool.mintB?.address : pool.mintA?.address;
      if (!other || !still.includes(other)) continue;
      tvlByOther.set(other, Math.max(tvlByOther.get(other) ?? 0, num(pool.tvl) ?? 0));
    }
    for (const pool of orcaPools) {
      const other = pool.tokenMintA === mint ? pool.tokenMintB : pool.tokenMintA;
      if (!other || !still.includes(other)) continue;
      tvlByOther.set(other, Math.max(tvlByOther.get(other) ?? 0, num(pool.tvlUsdc) ?? 0));
    }
    for (const pool of metSorted) {
      const other = pool.token_x?.address === mint ? pool.token_y?.address : pool.token_x?.address;
      if (!other || !still.includes(other)) continue;
      tvlByOther.set(other, Math.max(tvlByOther.get(other) ?? 0, num(pool.tvl) ?? 0));
    }
    const hopBudget = remain();
    if (hopBudget > 400) {
    const top = still.sort((a, b) => (tvlByOther.get(b) ?? 0) - (tvlByOther.get(a) ?? 0)).slice(0, 8);
    const hopT0 = Date.now();
    const hopDeadline = Date.now() + hopBudget;
    const allowOrca = !isOrcaCircuitOpen() && hopBudget > 1_000;
    const hops = await Promise.race([
      Promise.all(
        top.map(async (m) => {
          const usd = await hopUsdFromOfficialPools(m, solUsd ?? null, baseByMint, { deadline: hopDeadline, allowOrca });
          return [m, usd] as const;
        }),
      ),
      sleep(hopBudget).then(() => [] as Array<readonly [string, number | null]>),
    ]);
    for (const [m, usd] of hops) {
      if (usd != null && usd > 0) prices[m] = usd;
    }
    if (timings) timings.push({ source: "hops", ms: Date.now() - hopT0, pools: top.length });
    }
  }

    function resolveQuote(otherMint: string, otherMeta?: MintMeta, vaultDec?: number | null): QuoteRef {
    const known = baseByMint.get(otherMint);
    if (known) return { ...known, usd: baseUsd(known), hop: false };
    const dec =
      typeof otherMeta?.decimals === "number"
        ? otherMeta.decimals
        : vaultDec != null
          ? vaultDec
          : 0;
    return {
      symbol: otherMeta?.symbol || shortMint(otherMint),
      mint: otherMint,
      decimals: dec,
      stable: false,
      usd: prices[otherMint] ?? null,
      hop: prices[otherMint] != null,
    };
  }

  function capPush(info: DexPoolInfo & { base: SolBase }) {
    pools.push(info);
  }

  function finishNote(kind: string, midUsd: number | null, extra?: string): string {
    if (midUsd == null) return extra ? `${kind} · tanpa harga USD · ${extra}` : `${kind} · tanpa harga USD`;
    return extra ?? kind;
  }

  // ---- Raydium ----
  for (const p of rayPools) {
    const tokenIsA = p.mintA?.address === mint;
    const tokenMeta = tokenIsA ? p.mintA : p.mintB;
    const other = tokenIsA ? p.mintB : p.mintA;
    if (tokenMeta?.address !== mint) continue;
    symbol = symbol ?? tokenMeta.symbol ?? null;
    if (decimals == null && typeof tokenMeta.decimals === "number") decimals = tokenMeta.decimals;
    const quote = resolveQuote(other?.address ?? "", other);
    if (!quote.mint || quote.mint === mint) continue;
    const priceBA = num(p.price); // mintB per mintA
    const tokenInBase = priceBA && priceBA > 0 ? (tokenIsA ? priceBA : 1 / priceBA) : null;
    const bu = quote.usd;
    const reserveToken = num(tokenIsA ? p.mintAmountA : p.mintAmountB);
    const reserveQuote = num(tokenIsA ? p.mintAmountB : p.mintAmountA);
    const midUsd = tokenInBase != null && bu != null ? tokenInBase * bu : null;
    const liq = num(p.tvl);
    capPush({
      base: quote,
      dex: "raydium",
      pool: p.id,
      pair: `${tokenMeta.symbol ?? "TOKEN"}/${quote.symbol}`,
      quoteToken: quote.mint,
      quoteSymbol: quote.symbol,
      feePct: p.feeRate != null ? Math.round(p.feeRate * 1e6) / 1e4 : null,
      reserveToken,
      reserveQuote,
      liquidityUsd: liq,
      midUsd,
      execUsd: null,
      impactPct: null,
      untradeable: !reserveToken || !reserveQuote,
      note: finishNote(p.type ?? "Raydium", midUsd, quote.hop ? "hop resmi (mint/price atau pool stable/SOL)" : undefined),
    });
  }

  // ---- Orca (whirlpool) ----
  for (const p of orcaPools) {
    const tokenIsA = p.tokenMintA === mint;
    if (!tokenIsA && p.tokenMintB !== mint) continue;
    const tokenMeta = tokenIsA ? p.tokenA : p.tokenB;
    const otherMint = tokenIsA ? p.tokenMintB : p.tokenMintA;
    const otherMeta = tokenIsA ? p.tokenB : p.tokenA;
    symbol = symbol ?? tokenMeta?.symbol ?? null;
    if (decimals == null && typeof tokenMeta?.decimals === "number") decimals = tokenMeta.decimals;
    const quote = resolveQuote(otherMint, otherMeta);
    if (!quote.mint || quote.mint === mint) continue;
    const priceBA = num(p.price); // tokenB per tokenA (unit manusia)
    const tokenInBase = priceBA && priceBA > 0 ? (tokenIsA ? priceBA : 1 / priceBA) : null;
    const bu = quote.usd;
    const tokDec = typeof tokenMeta?.decimals === "number" ? tokenMeta.decimals : decimals;
    const reserveToken = tokDec != null ? fromRaw(tokenIsA ? p.tokenBalanceA : p.tokenBalanceB, tokDec) : null;
    const reserveQuote = Number.isFinite(quote.decimals) ? fromRaw(tokenIsA ? p.tokenBalanceB : p.tokenBalanceA, quote.decimals) : null;
    const liqZero = p.liquidity != null && p.liquidity === "0";
    const midUsd = tokenInBase != null && bu != null ? tokenInBase * bu : null;
    capPush({
      base: quote,
      dex: "orca",
      pool: p.address,
      pair: `${tokenMeta?.symbol ?? "TOKEN"}/${quote.symbol}`,
      quoteToken: quote.mint,
      quoteSymbol: quote.symbol,
      feePct: p.feeRate != null ? p.feeRate / 10_000 : null,
      reserveToken,
      reserveQuote,
      liquidityUsd: num(p.tvlUsdc),
      midUsd,
      execUsd: null,
      impactPct: null,
      untradeable: liqZero || !reserveToken || !reserveQuote,
      note: finishNote(
        liqZero ? "whirlpool · liquidity 0" : p.hasWarning ? "whirlpool · warning" : "whirlpool",
        midUsd,
        quote.hop ? "hop resmi (mint/price atau pool stable/SOL)" : midUsd != null ? "harga mid" : undefined,
      ),
    });
  }

  // ---- Meteora (DLMM + DAMM v2) ----
  for (const p of metSorted) {
    const tokenIsX = p.token_x?.address === mint;
    if (!tokenIsX && p.token_y?.address !== mint) continue;
    const tokenMeta = tokenIsX ? p.token_x : p.token_y;
    const other = tokenIsX ? p.token_y : p.token_x;
    symbol = symbol ?? tokenMeta?.symbol ?? null;
    if (decimals == null && typeof tokenMeta?.decimals === "number") decimals = tokenMeta.decimals;
    const quote = resolveQuote(other?.address ?? "", other);
    if (!quote.mint || quote.mint === mint) continue;
    const priceXY = num(p.current_price); // harga X dalam Y (unit manusia)
    const tokenInBase = priceXY && priceXY > 0 ? (tokenIsX ? priceXY : 1 / priceXY) : null;
    const bu = quote.usd;
    const reserveToken = num(tokenIsX ? p.token_x_amount : p.token_y_amount);
    const reserveQuote = num(tokenIsX ? p.token_y_amount : p.token_x_amount);
    const fee = num(p.pool_config?.base_fee_pct);
    const binStep = p.pool_config?.bin_step;
    const minP = num(p.pool_config?.min_price);
    const maxP = num(p.pool_config?.max_price);
    const atEdge =
      Boolean(p.pool_config?.concentrated_liquidity) &&
      priceXY != null &&
      ((minP != null && priceXY <= minP * 1.0001) || (maxP != null && priceXY >= maxP * 0.9999));
    const midUsd = tokenInBase != null && bu != null ? tokenInBase * bu : null;
    const baseSideUsd = reserveQuote != null && bu != null ? reserveQuote * bu : null;
    const oneSided = atEdge || (baseSideUsd != null && baseSideUsd < 1);
    capPush({
      base: quote,
      dex: "meteora",
      pool: p.address,
      pair: `${tokenMeta?.symbol ?? "TOKEN"}/${quote.symbol}`,
      quoteToken: quote.mint,
      quoteSymbol: quote.symbol,
      feePct: fee,
      reserveToken,
      reserveQuote,
      liquidityUsd: num(p.tvl),
      midUsd,
      execUsd: null,
      impactPct: null,
      untradeable: Boolean(p.is_blacklisted) || !reserveToken || !reserveQuote || oneSided,
      note: finishNote(
        `${p.kind}${p.kind === "DLMM" && binStep ? ` · bin ${binStep}` : ""}${
          p.is_blacklisted ? " · blacklisted" : oneSided ? " · satu sisi (di luar rentang)" : " · harga mid"
        }`,
        midUsd,
        quote.hop ? "hop resmi (mint/price atau pool stable/SOL)" : undefined,
      ),
    });
  }

  // ---- PumpSwap ----
  for (const p of pumpRes.pools) {
    const tokenIsBase = p.baseMint === mint;
    const otherMint = tokenIsBase ? p.quoteMint : p.baseMint;
    const otherDec = tokenIsBase ? p.quoteDecimals : p.baseDecimals;
    if (decimals == null) {
      const tokDec = tokenIsBase ? p.baseDecimals : p.quoteDecimals;
      if (tokDec != null) decimals = tokDec;
    }
    const quote = resolveQuote(otherMint, { address: otherMint, decimals: otherDec ?? undefined }, otherDec);
    const info = pumpSwapToInfo(mint, symbol, p, { symbol: quote.symbol, usd: quote.usd });
    capPush({ base: quote, ...info });
  }

  // Batasi per DEX menurut TVL (USD kalau ada, sisanya di urutan bawah).
  const ranked = new Map<DexId, Array<DexPoolInfo & { base: SolBase }>>();
  const sortedAll = [...pools].sort((a, b) => (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1));
  pools.length = 0;
  for (const p of sortedAll) {
    const list = ranked.get(p.dex) ?? [];
    if (list.length >= MAX_POOLS_PER_DEX) continue;
    list.push(p);
    ranked.set(p.dex, list);
    pools.push(p);
  }

  // ---- Harga referensi ----
  let refUsd: number | null = null;
  let refSource: string | null = null;
  let bestLiq = 0;
  for (const p of pools) {
    if (p.untradeable || p.midUsd == null || p.liquidityUsd == null) continue;
    if (p.liquidityUsd > bestLiq) {
      bestLiq = p.liquidityUsd;
      refUsd = p.midUsd;
      refSource = `${p.dex} ${p.pair}`;
    }
  }
  if (refUsd == null && apiTokenUsd) {
    refUsd = apiTokenUsd;
    refSource = "Raydium mint price";
  }
  if (refUsd == null && opts.hintUsd) {
    refUsd = opts.hintUsd;
    refSource = "harga CEX (exchange)";
  }

  // Default = harga mid saja; harga eksekusi Raydium dihitung on-demand lewat simulasi (simulateSolanaPools).
  if (pools.some((p) => p.dex === "meteora")) warnings.push("Meteora: simulasi quote belum tersedia (butuh SDK resmi DLMM / DAMM v2)");
  const hopsPending = !detail && [...otherMints].some((m) => prices[m] == null && !baseByMint.get(m)?.stable);
  const partial = Boolean(pumpRes.pending) || hopsPending;

  // ---- Ringkasan (harga mid, best-per-DEX) ----
  const { best, gapPct } = summarizeMid(pools);
  const bestV = best?.midUsd ?? null;

  const dexSet = new Set<DexId>();
  for (const p of pools) if (!p.untradeable) dexSet.add(p.dex);
  const outPools: DexPoolInfo[] = pools
    .map(({ base: _base, ...rest }) => {
      void _base;
      return rest;
    })
    .sort(
      (a, b) =>
        Number(a.untradeable) - Number(b.untradeable) ||
        (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1),
    );

  return {
    chain: "SOL",
    chainName: "Solana",
    contract: mint,
    symbol,
    decimals,
    sizeUsd,
    refUsd,
    refSource,
    pools: outPools,
    cow: null,
    bestDex: best?.dex ?? null,
    bestPool: best?.pool ?? null,
    bestExecUsd: bestV ?? null,
    bestMidUsd: bestV ?? null,
    gapPct,
    vsCowPct: null,
    dexes: (["raydium", "orca", "meteora", "pumpswap"] as DexId[]).filter((d) => dexSet.has(d)),
    fetchedAt: Date.now(),
    warnings,
    partial,
  };
}

// ---------- simulasi beli/jual (on-demand) ----------

type RaydiumCompute = {
  success?: boolean;
  msg?: string;
  data?: { outputAmount?: string; routePlan?: Array<{ poolId: string }> };
};

async function raydiumQuote(inputMint: string, outputMint: string, amountRaw: string): Promise<{ out: string; route: string[] } | { error: string }> {
  if (amountRaw === "0") return { error: "jumlah 0" };
  try {
    const json = (await fetchJson(
      `https://transaction-v1.raydium.io/compute/swap-base-in?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw}&slippageBps=50&txVersion=V0`,
    )) as RaydiumCompute;
    if (json?.success && json.data?.outputAmount) {
      return { out: json.data.outputAmount, route: (json.data.routePlan ?? []).map((r) => r.poolId) };
    }
    return { error: json?.msg ?? "quote gagal" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Simulasi per pool pakai base token pool itu sendiri (hanya saat user klik sim, bukan per sel).
 * Jual = token -> base pool; Beli = base pool -> token.
 * Raydium: compute/swap-base-in resmi. PumpSwap: constant-product + fee GlobalConfig resmi.
 * Orca: @orca-so/whirlpools-core + state on-chain. Meteora: belum (SDK resmi belum dipasang).
 */
export async function simulateSolanaPools(
  result: DexPoolsResult,
  side: DexSimSide,
  amountUsd: number,
  amountUnit: DexSimAmountUnit = "usd",
  amountStr?: string,
): Promise<DexSimResult> {
  const warnings: string[] = [];
  const rows: Record<string, DexSimRow> = {};
  const mint = result.contract;
  const decimals = result.decimals;
  const unit: DexSimAmountUnit = side === "sell" && amountUnit === "token" ? "token" : "usd";
  const amount = amountUsd;
  const baseByMint = new Map(SOL_BASES.map((b) => [b.mint, b]));
  const out: DexSimResult = {
    chain: "SOL",
    contract: mint,
    side,
    amountUsd: unit === "usd" ? amountUsd : 0,
    amount,
    amountUnit: unit,
    resultUnit: side === "sell" && unit === "usd" ? "USD" : "TOKEN",
    rows,
    cow: null,
    bestKey: null,
    fetchedAt: Date.now(),
    warnings,
  };
  if (decimals == null) {
    warnings.push("Desimal token tidak diketahui");
    return out;
  }
  let solUsd: number | null = null;
  try {
    const pr = (await fetchJson(`https://api-v3.raydium.io/mint/price?mints=${WSOL.mint}`)) as { data?: Record<string, string> };
    solUsd = num(pr?.data?.[WSOL.mint]);
  } catch (error) {
    warnings.push(`Raydium price: ${error instanceof Error ? error.message : String(error)}`);
  }
  const baseUsd = (b: SolBase): number | null => (b.stable ? 1 : solUsd);

  for (const p of result.pools) {
    if (p.dex === "meteora") {
      rows[dexPoolKey(p)] = {
        execUsd: null,
        impactPct: null,
        result: null,
        note: "Meteora: quote resmi lewat SDK DLMM / DAMM v2 (belum dipasang). Jupiter adalah opsi aggregator, bukan sumber quote resmi DEX ini.",
      };
    }
  }

  const quoteUsdOf = (p: (typeof result.pools)[number]): number | null => {
    const known = baseByMint.get(p.quoteToken);
    if (known) return baseUsd(known);
    if (p.midUsd != null && p.reserveToken && p.reserveQuote && p.reserveToken > 0) {
      return (p.midUsd * p.reserveToken) / p.reserveQuote;
    }
    return p.quoteSymbol === "SOL" ? solUsd : /USD/i.test(p.quoteSymbol ?? "") ? 1 : null;
  };
  const quoteDecimalsOf = (p: (typeof result.pools)[number]): number =>
    baseByMint.get(p.quoteToken)?.decimals ?? (p.quoteSymbol === "SOL" ? 9 : 6);

  const toSimRow = (
    sideNow: DexSimSide,
    inHuman: number,
    outHuman: number,
    smallOut: number,
    bu: number | null,
    outSymbol?: string,
  ): DexSimRow => {
    if (sideNow === "sell") {
      const usd = bu != null ? outHuman * bu : null;
      const exec = inHuman > 0 && usd != null ? usd / inHuman : null;
      const smallExec = smallOut > 0 && bu != null && inHuman > 0 ? (smallOut * bu) / (inHuman / 100) : null;
      const impactFromOut = smallOut > 0 ? Math.max(0, ((smallOut * 100 - outHuman) / (smallOut * 100)) * 100) : null;
      return {
        execUsd: exec,
        result: usd,
        outAmount: outHuman,
        outSymbol,
        outUsd: usd,
        impactPct: exec != null && smallExec ? Math.max(0, ((smallExec - exec) / smallExec) * 100) : impactFromOut,
      };
    }
    const exec = outHuman > 0 ? amountUsd / outHuman : null;
    const smallExec = smallOut > 0 ? amountUsd / 100 / smallOut : null;
    return {
      execUsd: exec,
      result: outHuman,
      impactPct: exec != null && smallExec ? Math.max(0, ((exec - smallExec) / smallExec) * 100) : null,
    };
  };

  for (const p of result.pools.filter((row) => row.dex === "pumpswap")) {
    if (p.untradeable || p.reserveToken == null || p.reserveQuote == null) {
      rows[dexPoolKey(p)] = { execUsd: null, impactPct: null, result: null, note: "PumpSwap: reserve kosong" };
      continue;
    }
    const bu = quoteUsdOf(p);
    const qDec = quoteDecimalsOf(p);
    if (side === "sell" && unit === "token") {
      // jumlah token langsung
    } else if (bu == null || (side === "sell" && !result.refUsd && unit !== "token")) {
      rows[dexPoolKey(p)] = { execUsd: null, impactPct: null, result: null, note: "harga USD tidak ada" };
      continue;
    }
    const inDec = side === "sell" ? decimals : qDec;
    const outDec = side === "sell" ? qDec : decimals;
    const inHuman =
      side === "sell" && unit === "token" ? amount : side === "sell" ? amountUsd / (result.refUsd as number) : amountUsd / bu!;
    const inRaw =
      side === "sell" && unit === "token" ? tokenAmountToRaw(amountStr ?? amount, inDec) : humanToRaw(inHuman, inDec);
    const smallRaw = inRaw / BigInt(100);
    const reserveIn = uiReserveToRaw(side === "sell" ? p.reserveToken : p.reserveQuote, inDec);
    const reserveOut = uiReserveToRaw(side === "sell" ? p.reserveQuote : p.reserveToken, outDec);
    const outRaw = quotePumpSwapCp(inRaw, reserveIn, reserveOut);
    const smallOutRaw = smallRaw > BigInt(0) ? quotePumpSwapCp(smallRaw, reserveIn, reserveOut) : BigInt(0);
    const row = toSimRow(side, inHuman, rawToHuman(outRaw, outDec), rawToHuman(smallOutRaw, outDec), bu, side === "sell" ? p.quoteSymbol : undefined);
    row.note = "PumpSwap · CP resmi (25 bps; creator fee belum dihitung)";
    rows[dexPoolKey(p)] = row;
  }

  const orcaEligible = result.pools
    .filter((row) => row.dex === "orca" && !row.untradeable)
    .sort((a, b) => (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1));
  const ORCA_SIM_CAP = 6;
  for (const [idx, p] of orcaEligible.entries()) {
    if (idx >= ORCA_SIM_CAP) {
      rows[dexPoolKey(p)] = { execUsd: null, impactPct: null, result: null, note: "Orca: dilewati (batas RPC sim)" };
      continue;
    }
    const bu = quoteUsdOf(p);
    const qDec = quoteDecimalsOf(p);
    if (side === "sell" && unit === "token") {
      // ok
    } else if (bu == null || (side === "sell" && !result.refUsd)) {
      rows[dexPoolKey(p)] = { execUsd: null, impactPct: null, result: null, note: "harga USD tidak ada" };
      continue;
    }
    const inMint = side === "sell" ? mint : p.quoteToken;
    const inDec = side === "sell" ? decimals : qDec;
    const outDec = side === "sell" ? qDec : decimals;
    const inHuman =
      side === "sell" && unit === "token" ? amount : side === "sell" ? amountUsd / result.refUsd! : amountUsd / bu!;
    const inRaw =
      side === "sell" && unit === "token" ? tokenAmountToRaw(amountStr ?? amount, inDec) : humanToRaw(inHuman, inDec);
    const smallRaw = inRaw / BigInt(100);
    const full = await quoteOrcaWhirlpool({ pool: p.pool, inputMint: inMint, amountInRaw: inRaw });
    if ("error" in full) {
      rows[dexPoolKey(p)] = { execUsd: null, impactPct: null, result: null, note: `Orca: ${full.error}`.slice(0, 140) };
      continue;
    }
    const small = smallRaw > BigInt(0) ? await quoteOrcaWhirlpool({ pool: p.pool, inputMint: inMint, amountInRaw: smallRaw }) : full;
    const outHuman = rawToHuman(full.outRaw, outDec);
    const smallOut = "outRaw" in small ? rawToHuman(small.outRaw, outDec) : 0;
    const row = toSimRow(side, inHuman, outHuman, smallOut, bu, side === "sell" ? p.quoteSymbol : undefined);
    row.note = full.usedFetchedTicks ? "Orca · whirlpools-core resmi" : "Orca · whirlpools-core (tick array default)";
    rows[dexPoolKey(p)] = row;
  }

  const ray = result.pools.filter((p) => p.dex === "raydium" && !p.untradeable);
  const basesUsed = [...new Set(ray.map((p) => p.quoteToken))];
  const refUsd = result.refUsd;
  for (const baseMint of basesUsed) {
    const base = baseByMint.get(baseMint);
    if (!base) continue;
    const bu = baseUsd(base);
    const poolsOfBase = ray.filter((p) => p.quoteToken === baseMint);
    const deepest = poolsOfBase.reduce((a, b) => ((b.liquidityUsd ?? -1) > (a.liquidityUsd ?? -1) ? b : a));
    if (side === "sell" && unit === "token") {
      // quote langsung dari jumlah token; harga USD opsional untuk exec/outUsd
    } else if (bu == null || (side === "sell" && !refUsd)) {
      for (const p of poolsOfBase) rows[dexPoolKey(p)] = { execUsd: null, impactPct: null, result: null, note: "harga USD tidak ada" };
      continue;
    }
    const inMint = side === "sell" ? mint : baseMint;
    const outMint = side === "sell" ? baseMint : mint;
    const inDec = side === "sell" ? decimals : base.decimals;
    const outDec = side === "sell" ? base.decimals : decimals;
    const inHuman = side === "sell" && unit === "token" ? amount : side === "sell" ? amountUsd / refUsd! : amountUsd / bu!;
    const inRaw =
      side === "sell" && unit === "token"
        ? tokenAmountToRaw(amountStr ?? amount, inDec).toString()
        : toRaw(inHuman, inDec);
    const smallRaw =
      side === "sell" && unit === "token"
        ? (tokenAmountToRaw(amountStr ?? amount, inDec) / BigInt(100)).toString()
        : toRaw(inHuman / 100, inDec);
    const full = await raydiumQuote(inMint, outMint, inRaw);
    await sleep(150);
    const small = await raydiumQuote(inMint, outMint, smallRaw);
    if ("error" in full) {
      rows[dexPoolKey(deepest)] = { execUsd: null, impactPct: null, result: null, note: `Raydium: ${full.error}`.slice(0, 120) };
      continue;
    }
    const outHuman = fromRaw(full.out, outDec) ?? 0;
    const smallOut = "out" in small ? fromRaw(small.out, outDec) ?? 0 : 0;
    let row: DexSimRow;
    if (side === "sell") {
      const usd = bu != null ? outHuman * bu : null;
      const exec = inHuman > 0 && usd != null ? usd / inHuman : null;
      const smallExec = smallOut > 0 && bu != null && inHuman > 0 ? (smallOut * bu) / (inHuman / 100) : null;
      const impactFromOut = smallOut > 0 ? Math.max(0, ((smallOut * 100 - outHuman) / (smallOut * 100)) * 100) : null;
      row = {
        execUsd: exec,
        result: usd,
        outAmount: outHuman,
        outSymbol: base.symbol,
        outUsd: usd,
        impactPct: exec != null && smallExec ? Math.max(0, ((smallExec - exec) / smallExec) * 100) : impactFromOut,
      };
    } else {
      const exec = outHuman > 0 ? amountUsd / outHuman : null;
      const smallExec = smallOut > 0 ? amountUsd / 100 / smallOut : null;
      row = {
        execUsd: exec,
        result: outHuman,
        impactPct: exec != null && smallExec ? Math.max(0, ((exec - smallExec) / smallExec) * 100) : null,
      };
    }
    const routePool = full.route.length === 1 ? poolsOfBase.find((p) => p.pool === full.route[0]) : undefined;
    const target = routePool ?? deepest;
    if (!routePool) row.note = `router Raydium · ${full.route.length} hop`;
    rows[dexPoolKey(target)] = row;
    for (const p of poolsOfBase) {
      if (p !== target) rows[dexPoolKey(p)] ??= { execUsd: null, impactPct: null, result: null, note: "rute Raydium lewat pool lain" };
    }
  }

  let bestVal = -1;
  for (const [key, row] of Object.entries(rows)) {
    const val = row.outUsd ?? row.result;
    if (val != null && val > bestVal) {
      bestVal = val;
      out.bestKey = key;
    }
  }
  return out;
}
