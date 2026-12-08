"use client";

import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { shortChainLabel } from "@/lib/contracts";
import { formatAmountCompact, formatPrice, formatUsdCompact } from "@/lib/format";
import { usePersistedState } from "@/lib/persist";
import {
  DEX_LABELS,
  DEX_SIM_COW_KEY,
  DEX_SUPPORTED_CHAINS,
  dexPoolKey,
  isValidDexAddress,
  type DexPoolInfo,
  type DexPoolTrace,
  type DexPoolsResponse,
  type DexPoolsResult,
  type DexSourceTiming,
  type DexSimAmountUnit,
  type DexSimResponse,
  type DexSimResult,
  type DexSimRow,
  type DexSimSide,
} from "@/lib/dex-pools-types";
import type { TokenContract } from "@/lib/types";
import type { DexId } from "@/lib/dex-pools-types";
import { countUntradeableRows, isSwapEligible } from "@/lib/dex-swap-types";
import {
  PoolDbColumnPicker,
  PoolDbSummary,
  useDbColumns,
} from "@/components/PoolDbSummary";
import {
  allocWantedScope,
  bumpJobToFront,
  cache,
  clearWantedScope,
  enqueue,
  getDexFetchLogs,
  getDexQueueSnapshot,
  hydrate,
  isDexJobStuck,
  isDexQueueKeyCurrent,
  listeners,
  loading,
  noRpc,
  pinWantedKey,
  prioritize,
  pump,
  queuedKeys,
  readSizeUsd,
  reloadOne,
  reloadWantedFresh,
  scheduleEmit,
  setWantedScope,
  targetKey,
  type DexFetchLogEntry,
  type DexTarget,
} from "@/lib/dex-pools-client-queue";

export type { DexFetchLogEntry, DexTarget } from "@/lib/dex-pools-client-queue";
export { getDexFetchLogs, getDexQueueSnapshot, isDexQueueKeyCurrent, reloadWantedFresh } from "@/lib/dex-pools-client-queue";

export type DexCellState =
  | { kind: "none"; reason: string }
  | { kind: "idle" }
  | { kind: "queued" }
  | { kind: "loading" }
  | { kind: "stuck"; phase: "queued" | "loading" }
  | { kind: "no-rpc"; error: string }
  | { kind: "error"; error: string }
  | { kind: "ok"; result: DexPoolsResult };

/** Pilih kontrak pertama yang chain-nya didukung (ERC20 = Ethereum, BEP20 = BSC, SOL = Solana). */
export function pickDexContract(contracts: TokenContract[] | null | undefined): { chain: string; contract: string } | null {
  const tabs = listDexContracts(contracts);
  const i = preferredSupportedIndex(tabs);
  const tab = i >= 0 ? tabs[i] : null;
  return tab ? { chain: tab.chain, contract: tab.contract } : null;
}

/** Chain fokus (ETH/BSC/SOL) didahulukan; Polygon (RPC opsional) hanya kalau tidak ada yang lain. */
function preferredSupportedIndex(tabs: Array<{ chain: string; supported: boolean }>): number {
  const main = tabs.findIndex((item) => item.supported && item.chain !== "POLYGON");
  return main >= 0 ? main : tabs.findIndex((item) => item.supported);
}

export type DexContractTab = {
  chain: string;
  contract: string;
  supported: boolean;
};

function contractDedupeKey(chain: string, contract: string): string {
  const addr = chain === "SOL" ? contract.trim() : contract.trim().toLowerCase();
  return `${chain}|${addr}`;
}

/** Semua kontrak koin, unik per chain+alamat, urutan asli. */
export function listDexContracts(contracts: TokenContract[] | null | undefined): DexContractTab[] {
  if (!contracts?.length) return [];
  const out: DexContractTab[] = [];
  const seen = new Set<string>();
  for (const item of contracts) {
    const addr = item.contract.trim();
    if (!addr) continue;
    const chain = shortChainLabel(item.chain);
    const key = contractDedupeKey(chain, addr);
    if (seen.has(key)) continue;
    seen.add(key);
    const supported = (DEX_SUPPORTED_CHAINS as readonly string[]).includes(chain) && isValidDexAddress(chain, addr);
    out.push({ chain, contract: addr, supported });
  }
  return out;
}

export function defaultDexTabIndex(tabs: DexContractTab[]): number {
  const i = preferredSupportedIndex(tabs);
  return i >= 0 ? i : 0;
}

/** "POLYGON_RPC_URL belum diisi di .env" -> "butuh POLYGON_RPC_URL". */
function noRpcLabel(error: string): string {
  const env = error.match(/[A-Z0-9_]+_RPC_URL/)?.[0];
  return env ? `butuh ${env}` : `RPC? ${error}`;
}

/** Label tab pendek: ERC, BSC, SOL, POLYGON, ... */
export function dexTabLabel(chain: string): string {
  if (chain === "ERC20") return "ERC";
  if (chain === "BEP20") return "BSC";
  if (chain === "TRC20") return "TRC";
  return chain;
}

function chainDisplayName(chain: string): string {
  if (chain === "ERC20") return "Ethereum";
  if (chain === "BEP20") return "BSC";
  if (chain === "SOL") return "Solana";
  if (chain === "POLYGON") return "Polygon";
  if (chain === "TRC20") return "Tron";
  if (chain === "ARB") return "Arbitrum";
  if (chain === "BASE") return "Base";
  if (chain === "OP") return "Optimism";
  if (chain === "AVAX") return "Avalanche";
  return chain;
}

function tabButtonLabel(tab: DexContractTab, tabs: DexContractTab[]): string {
  const base = dexTabLabel(tab.chain);
  const clashes = tabs.filter((item) => dexTabLabel(item.chain) === base).length;
  return clashes > 1 ? `${base} ${shortAddr(tab.contract)}` : base;
}

// ---------- hook + context ----------
export type DexLookup = {
  enabled: boolean;
  sizeUsd: number;
  get: (target: { chain: string; contract: string } | null) => DexCellState;
  refresh: (target: DexTarget, opts?: { detail?: boolean }) => void;
  /** Paksa refetch token ini: buang cache klien, abort job, bypass cache server (fresh=1). */
  reload: (target: DexTarget) => void;
  /** Reload semua baris yang sedang tampil di tabel. */
  reloadCurrent: () => void;
  /** Antrikan fetch jika belum ada cache segar (untuk tab yang dibuka belakangan). */
  ensure: (target: DexTarget) => void;
  /** Fetch lengkap (hop + PumpSwap/getLogs) — dipakai saat modal dibuka. */
  ensureDetail: (target: DexTarget) => void;
  /** Baris terlihat: lompat ke depan antrian. */
  prioritize: (target: DexTarget, visible: boolean) => void;
  progress: { total: number; done: number; pending: number };
};

const DexContext = createContext<DexLookup | null>(null);
export const DexPoolsProvider = DexContext.Provider;

export function useDexPools(targets: DexTarget[], enabled: boolean): DexLookup {
  hydrate();
  const [tick, setTick] = useState(0);
  const [sizeUsd, setSizeUsd] = useState(100);

  useEffect(() => {
    const sync = () => setSizeUsd(readSizeUsd());
    sync();
    window.addEventListener("storage", sync);
    window.addEventListener("focus", sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener("focus", sync);
    };
  }, []);

  useEffect(() => {
    const fn = () => setTick((v) => v + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);

  const signature = targets
    .map((t) => `${t.chain}|${t.chain === "SOL" ? t.contract : t.contract.toLowerCase()}|${t.hintUsd ?? ""}`)
    .join(",");
  const uniqueTargets = useMemo(() => {
    const seen = new Set<string>();
    const out: DexTarget[] = [];
    for (const t of targets) {
      const key = `${t.chain}|${t.chain === "SOL" ? t.contract : t.contract.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- signature adalah isi targets
  }, [signature]);

  const scopeIdRef = useRef(0);
  if (scopeIdRef.current === 0) scopeIdRef.current = allocWantedScope();

  useEffect(() => {
    const id = scopeIdRef.current;
    if (!enabled || uniqueTargets.length === 0) {
      setWantedScope(id, [], false);
      return;
    }
    const keys = uniqueTargets.map((item) => targetKey(item.chain, item.contract, sizeUsd));
    setWantedScope(id, keys, true);
    let added = false;
    // Mode tabel: cukup tahu pool-nya ada di DEX mana + harga mid. Detail penuh menyusul saat modal dibuka.
    for (const item of uniqueTargets) {
      if (enqueue(item, sizeUsd, false, false, false, true)) added = true;
    }
    if (added) pump();
    else scheduleEmit();
  }, [enabled, signature, sizeUsd, uniqueTargets]);

  useEffect(() => {
    const id = scopeIdRef.current;
    return () => {
      clearWantedScope(id);
    };
  }, []);

  const get = useCallback(
    (target: { chain: string; contract: string } | null): DexCellState => {
      void tick;
      if (!target) return { kind: "none", reason: "Tidak ada kontrak ERC20 / BEP20 / Solana" };
      const key = targetKey(target.chain, target.contract, sizeUsd);
      const entry = cache.get(key);
      if (entry?.status === "ok") return { kind: "ok", result: entry.result };
      if (loading.has(key)) return isDexJobStuck(key) ? { kind: "stuck", phase: "loading" } : { kind: "loading" };
      const nr = noRpc.get(target.chain);
      if (nr) return { kind: "no-rpc", error: nr.error };
      if (queuedKeys.has(key)) return isDexJobStuck(key) ? { kind: "stuck", phase: "queued" } : { kind: "queued" };
      if (entry?.status === "error") return { kind: "error", error: entry.error };
      // Target yang hook ini akan fetch (mis. /pool): tampil antri sebelum effect jalan.
      if (uniqueTargets.some((item) => item.chain === target.chain && (item.chain === "SOL" ? item.contract === target.contract : item.contract.toLowerCase() === target.contract.toLowerCase()))) {
        return { kind: "queued" };
      }
      return { kind: "idle" };
    },
    [tick, sizeUsd, uniqueTargets],
  );

  /**
   * Muat ulang satu token. `detail` hanya untuk "coba lagi" di dalam modal DEX.
   * Halaman /pool memakai ini untuk setiap token yang di-paste — kalau dipaksa detail, satu
   * permintaan bisa melewati batas waktu 16 detik (hop + CoW + quote) dan muncul "signal timeout".
   */
  const refresh = useCallback(
    (target: DexTarget, opts?: { detail?: boolean }) => {
      reloadOne(target, sizeUsd, { detail: opts?.detail === true });
    },
    [sizeUsd],
  );

  const reload = refresh;

  const reloadCurrent = useCallback(() => {
    reloadWantedFresh();
  }, []);

  const ensure = useCallback(
    (target: DexTarget) => {
      pinWantedKey(targetKey(target.chain, target.contract, sizeUsd));
      if (!enqueue(target, sizeUsd, false, false, false, true)) return;
      pump();
    },
    [sizeUsd],
  );

  const ensureDetail = useCallback(
    (target: DexTarget) => {
      const key = targetKey(target.chain, target.contract, sizeUsd);
      pinWantedKey(key);
      if (!enqueue(target, sizeUsd, false, true)) {
        bumpJobToFront(key);
        pump();
        return;
      }
      bumpJobToFront(key);
      pump();
    },
    [sizeUsd],
  );

  const prioritizeTarget = useCallback(
    (target: DexTarget, visible: boolean) => {
      prioritize(target, sizeUsd, visible);
      if (visible) pump();
    },
    [sizeUsd],
  );

  const progress = useMemo(() => {
    void tick;
    let done = 0;
    let pending = 0;
    for (const t of uniqueTargets) {
      const key = targetKey(t.chain, t.contract, sizeUsd);
      if (cache.has(key) && !loading.has(key)) done += 1;
      else pending += 1;
    }
    return { total: uniqueTargets.length, done, pending };
  }, [tick, uniqueTargets, sizeUsd]);

  return { enabled, sizeUsd, get, refresh, reload, reloadCurrent, ensure, ensureDetail, prioritize: prioritizeTarget, progress };
}

// ---------- tampilan ----------
function fmtPct(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return "-";
  return `${value > 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function shortAddr(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

function CopyGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" style={{ display: "inline", verticalAlign: "-1px" }}>
      <path d="M4 4V2.5A1.5 1.5 0 0 1 5.5 1h8A1.5 1.5 0 0 1 15 2.5v8a1.5 1.5 0 0 1-1.5 1.5H12v1.5A1.5 1.5 0 0 1 10.5 15h-8A1.5 1.5 0 0 1 1 13.5v-8A1.5 1.5 0 0 1 2.5 4H4zm1.5 0h5A1.5 1.5 0 0 1 12 5.5v5h1.5V2.5h-8V4zM2.5 5.5v8h8v-8h-8z" />
    </svg>
  );
}

function CopyAddr({ address, label }: { address: string; label?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="dex-pop-addr"
      title={`${address} (klik untuk copy)`}
      onClick={async (event) => {
        event.stopPropagation();
        try {
          await navigator.clipboard.writeText(address);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1000);
        } catch {
          // abaikan
        }
      }}
    >
      {copied ? (label ? "✓" : "✓ copied") : label ?? shortAddr(address)}
    </button>
  );
}

/** Link halaman pool/DEX. Format yang tidak bisa diverifikasi -> explorer (Etherscan/BscScan/PolygonScan/Solscan). */
function dexPoolUrl(p: DexPoolInfo, chain: string): string {
  const uniNet = chain === "POLYGON" ? "polygon" : chain === "BEP20" ? "bnb" : "ethereum";
  if (p.dex === "univ3" || p.dex === "univ2") {
    return `https://app.uniswap.org/explore/pools/${uniNet}/${p.pool}`;
  }
  if (p.dex === "univ4") return `https://app.uniswap.org/explore/pools/${uniNet}/${p.poolId ?? p.pool}`;
  // Halaman pool resmi PancakeSwap (format dari docs Infinity: /liquidity/pool/bsc/<poolId>)
  if (p.dex === "pancakeinf") return `https://pancakeswap.finance/liquidity/pool/bsc/${p.poolId ?? p.pool}`;
  if (p.dex === "sushi") return `https://www.sushi.com/ethereum/pool/v2/${p.pool}`;
  if (p.dex === "balancer" && p.poolId) return `https://balancer.fi/pools/ethereum/v2/${p.poolId}`;
  if (p.dex === "orca") return `https://www.orca.so/pools/${p.pool}`;
  if (p.dex === "pumpswap") return `https://solscan.io/account/${p.pool}`;
  if (p.dex === "meteora" && p.note?.startsWith("DLMM")) return `https://app.meteora.ag/dlmm/${p.pool}`;
  if (chain === "SOL") return `https://solscan.io/account/${p.pool}`;
  if (chain === "BEP20") return `https://bscscan.com/address/${p.pool}`;
  if (chain === "POLYGON") return `https://polygonscan.com/address/${p.pool}`;
  return `https://etherscan.io/address/${p.pool}`;
}

function tokenUrl(chain: string, address: string): string {
  if (chain === "SOL") return `https://solscan.io/token/${address}`;
  if (chain === "BEP20") return `https://bscscan.com/token/${address}`;
  if (chain === "POLYGON") return `https://polygonscan.com/token/${address}`;
  if (chain === "ARB") return `https://arbiscan.io/token/${address}`;
  if (chain === "BASE") return `https://basescan.org/token/${address}`;
  if (chain === "OP") return `https://optimistic.etherscan.io/token/${address}`;
  if (chain === "AVAX") return `https://snowtrace.io/token/${address}`;
  if (chain === "TRC20") return `https://tronscan.org/#/token20/${address}`;
  return `https://etherscan.io/token/${address}`;
}

function cowSwapUrl(contract: string, buyToken: string): string {
  return `https://swap.cow.fi/#/1/swap/${contract}/${buyToken}`;
}

function ExtLink({ href, title, children, className }: { href: string; title?: string; children: ReactNode; className?: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={className ? `dex-pop-link ${className}` : "dex-pop-link"}
      title={title ?? href}
      onClick={(event) => event.stopPropagation()}
    >
      {children}
    </a>
  );
}

function fmtUsdPrice(value: number | null | undefined): string {
  return value != null && Number.isFinite(value) ? `$${formatPrice(value)}` : "–";
}

// ---------- simulasi (on-demand) ----------
const SIM_FRESH_MS = 30_000;
const simCache = new Map<string, { at: number; sim: DexSimResult }>();

type SimState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ok"; sim: DexSimResult }
  | { status: "error"; error: string };

async function fetchSim(
  result: DexPoolsResult,
  side: DexSimSide,
  amount: number,
  amountUnit: DexSimAmountUnit,
  amountStr: string,
  hintUsd: number | null,
  signal: AbortSignal,
): Promise<DexSimResult> {
  const unit: DexSimAmountUnit = side === "sell" && amountUnit === "token" ? "token" : "usd";
  const amtKey = unit === "token" ? `token|${amountStr}` : `usd|${Math.round(amount * 100) / 100}`;
  const key = `${result.chain}|${result.contract}|${side}|${amtKey}`;
  const hit = simCache.get(key);
  if (hit && Date.now() - hit.at < SIM_FRESH_MS) return hit.sim;
  const response = await fetch("/api/dex-pools", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    signal,
    body: JSON.stringify({
      mode: "sim",
      chain: result.chain,
      contract: result.contract,
      sizeUsd: result.sizeUsd,
      hintUsd,
      side,
      amountUnit: unit,
      amount: unit === "token" ? amountStr : Math.round(amount * 100) / 100,
      amountUsd: unit === "usd" ? Math.round(amount * 100) / 100 : undefined,
    }),
  });
  const data = (await response.json().catch(() => null)) as DexSimResponse | null;
  if (!data) throw new Error(`HTTP ${response.status}`);
  if (!data.ok) throw new Error(data.error);
  simCache.set(key, { at: Date.now(), sim: data.sim });
  return data.sim;
}

function SimCells({
  row,
  side,
  symbol,
  unit,
}: {
  row: DexSimRow | null | undefined;
  side: DexSimSide;
  symbol: string;
  unit: DexSimAmountUnit;
}) {
  if (!row) {
    return (
      <>
        <td className="num dex-sim-col">–</td>
        <td className="num dex-sim-col">–</td>
        <td className="num dex-sim-col">–</td>
      </>
    );
  }
  let resultNode: ReactNode;
  if (side === "sell" && unit === "token") {
    resultNode =
      row.outAmount != null ? (
        <>
          {formatAmountCompact(row.outAmount)} {row.outSymbol ?? ""}
          {row.outUsd != null ? ` (${formatUsdCompact(row.outUsd)})` : ""}
        </>
      ) : (
        <span className="muted">{row.note && row.note.length <= 28 ? row.note : "–"}</span>
      );
  } else if (row.result != null) {
    resultNode =
      side === "sell" ? (
        formatUsdCompact(row.result)
      ) : (
        <>
          {formatAmountCompact(row.result)} <span className="muted">{symbol}</span>
        </>
      );
  } else {
    resultNode = <span className="muted">{row.note && row.note.length <= 28 ? row.note : "–"}</span>;
  }
  return (
    <>
      <td className="num dex-sim-col" title={row.note}>
        {fmtUsdPrice(row.execUsd)}
      </td>
      <td className={`num dex-sim-col${row.impactPct != null && row.impactPct > 5 ? " down" : ""}`} title={row.note}>
        {row.impactPct != null ? `${row.impactPct.toFixed(2)}%` : "–"}
      </td>
      <td className="num dex-sim-col dex-sim-result" title={row.note}>
        {resultNode}
      </td>
    </>
  );
}

function openSwap(result: DexPoolsResult, pool: DexPoolInfo) {
  // ethers + modal dimuat hanya saat Swap diklik (tidak membebani tabel utama).
  void import("@/components/DexSwapModal").then((m) =>
    m.openDexSwap({ chain: result.chain, contract: result.contract, symbol: result.symbol, pool }),
  );
}

/** File logo lokal di public/dex-logos (svg/png). */
const DEX_LOGO: Partial<Record<DexId, string>> = {
  univ2: "uniswap.svg",
  univ3: "uniswap.svg",
  univ4: "uniswap.svg",
  sushi: "sushiswap.svg",
  balancer: "balancer.svg",
  cow: "cow.svg",
  pancakev2: "pancakeswap.svg",
  pancakev3: "pancakeswap.svg",
  raydium: "raydium.svg",
  orca: "orca.svg",
  curve: "curve.png",
  thena: "thena.png",
  thenafusion: "thena.png",
  thenav3: "thena.png",
  biswap: "biswap.svg",
  meteora: "meteora.png",
  quickswapv2: "quickswap.png",
  quickswapv3: "quickswap.png",
  pancakeinf: "pancakeswap.svg",
};

/** Label versi hanya untuk DEX yang punya beberapa versi (ikon sama); DEX lain cukup ikon. THENA Fusion = "F". */
const DEX_VER: Partial<Record<DexId, string>> = {
  univ2: "V2",
  univ3: "V3",
  univ4: "V4",
  pancakev2: "V2",
  pancakev3: "V3",
  thena: "V2",
  thenafusion: "F",
  thenav3: "V3",
  quickswapv2: "V2",
  quickswapv3: "V3",
  pancakeinf: "INF",
};

/**
 * Badge kolom DEX Pools: maksimal 3 ikon + "+N".
 *
 * `result.dexes` berisi SEMUA varian (univ2/univ3/univ4, pancakev2/v3/INF, …). Menampilkan semuanya
 * membuat kolom melebar (BSC bisa 6 ikon). Jadi dikelompokkan per BRAND (file logo), satu ikon per
 * brand, dan versi yang dipilih adalah versi milik Best DEX kalau ada.
 */
const MAX_PILL_BRANDS = 3;

/** Peringkat versi supaya ikon yang tampil mewakili varian tertinggi saat bestDex tidak ada di brand itu. */
const DEX_VERSION_RANK: Partial<Record<DexId, number>> = {
  univ4: 4,
  pancakeinf: 4,
  univ3: 3,
  pancakev3: 3,
  thenav3: 3,
  quickswapv3: 3,
  univ2: 2,
  pancakev2: 2,
  thena: 2,
  quickswapv2: 2,
  thenafusion: 1,
};

function brandOf(dex: DexId): string {
  return DEX_LOGO[dex] ?? dex;
}

function pickPillDexes(
  dexes: DexId[],
  bestDex: DexId | null,
): { shown: DexId[]; hidden: number; hiddenLabels: string[] } {
  const byBrand = new Map<string, DexId[]>();
  for (const dex of dexes) {
    const key = brandOf(dex);
    const list = byBrand.get(key);
    if (list) list.push(dex);
    else byBrand.set(key, [dex]);
  }
  const brands = [...byBrand.values()].map((variants) => {
    const preferred =
      (bestDex ? variants.find((v) => v === bestDex) : undefined) ??
      variants.reduce((a, b) => ((DEX_VERSION_RANK[b] ?? 0) > (DEX_VERSION_RANK[a] ?? 0) ? b : a));
    return { preferred, variants };
  });
  // Brand milik Best DEX didahulukan supaya highlight tetap terlihat setelah dipangkas.
  brands.sort((a, b) => Number(b.variants.includes(bestDex as DexId)) - Number(a.variants.includes(bestDex as DexId)));
  const shownBrands = brands.slice(0, MAX_PILL_BRANDS);
  const restBrands = brands.slice(MAX_PILL_BRANDS);
  const shown = shownBrands.map((b) => b.preferred);
  // Satu DEX per brand disembunyikan, jadi "+N" = jumlah brand yang tidak ditampilkan.
  const hiddenLabels = restBrands.map((b) => DEX_LABELS[b.preferred]);
  return { shown, hidden: hiddenLabels.length, hiddenLabels };
}

function DexLogo({ dex }: { dex: DexId }) {
  const [broken, setBroken] = useState(false);
  const file = DEX_LOGO[dex];
  if (broken || !file) {
    return <span className="dex-logo dex-logo-fallback">{DEX_LABELS[dex].charAt(0)}</span>;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className={`dex-logo dex-logo-${file.replace(/\.\w+$/, "")}`}
      src={`/dex-logos/${file}`}
      alt={DEX_LABELS[dex]}
      width={18}
      height={18}
      loading="lazy"
      onError={() => setBroken(true)}
    />
  );
}

function DexNameLink({ dex, href, title }: { dex: DexId; href: string; title?: string }) {
  const label = DEX_LABELS[dex];
  const ver = DEX_VER[dex];
  return (
    <ExtLink href={href} title={title ?? label} className={`dex-row-dex dex-${dex}`}>
      <DexLogo dex={dex} />
      {ver ? <span className="dex-pill-ver">{ver}</span> : null}
    </ExtLink>
  );
}

type DexPopColId = "dex" | "pair" | "pool" | "fee" | "reserve" | "liq" | "active" | "price" | "status" | "swap";
type DexPopColVisibility = Record<DexPopColId, boolean>;
const DEX_POP_COLUMNS: Array<{ id: DexPopColId; label: string; locked?: boolean }> = [
  { id: "dex", label: "DEX", locked: true },
  { id: "pair", label: "Pair" },
  { id: "pool", label: "Pool" },
  { id: "fee", label: "Fee" },
  { id: "reserve", label: "Reserve" },
  { id: "liq", label: "TVL (Likuiditas)" },
  { id: "active", label: "Liq aktif" },
  { id: "price", label: "Harga" },
  { id: "status", label: "Status" },
  { id: "swap", label: "Swap" },
];
const DEX_POP_COLS_KEY = "arbit-dex-table-columns-v1";
const DEX_POP_COLS_DEFAULT: DexPopColVisibility = {
  dex: true,
  pair: true,
  pool: true,
  fee: true,
  reserve: true,
  liq: true,
  active: true,
  price: true,
  status: true,
  swap: true,
};
function parseDexPopCols(raw: unknown): DexPopColVisibility | null {
  if (!raw || typeof raw !== "object") return null;
  const next = { ...DEX_POP_COLS_DEFAULT };
  for (const c of DEX_POP_COLUMNS) {
    const v = (raw as Record<string, unknown>)[c.id];
    if (typeof v === "boolean") next[c.id] = v;
  }
  next.dex = true;
  return next;
}

const HIDE_UNSWAP_KEY = "arbit-pool-hide-unswappable-v1";
/** Harus sama dengan durasi animasi keluar terlama di globals.css (drawer = 160ms). */
const DEX_MODAL_EXIT_MS = 170;
/**
 * Tampilan panel DEX Pools.
 * "drawer" = slide dari kiri (tanpa backdrop gelap penuh, tabel tetap terlihat).
 * "modal"  = dialog tengah seperti sebelumnya.
 * Ubah ke "modal" kalau drawer terasa kurang enak.
 */
const DEX_PANEL_MODE: "drawer" | "modal" = "drawer";

const LIQ_ACTIVE_TIP =
  "Estimasi likuiditas aktif: nilai USD yang bisa dieksekusi untuk gerak harga ±2% dari L di tick sekarang (V2/V3/V4/Infinity). TVL bisa besar tapi likuiditas aktif kecil kalau posisi di luar range.";
const THIN_SIM_IMPACT_PCT = 50;

function isThinRow(p: DexPoolInfo, row: DexSimRow | null | undefined): boolean {
  if (p.untradeable) return false;
  return Boolean(p.thin) || (row?.impactPct != null && row.impactPct > THIN_SIM_IMPACT_PCT);
}

function thinTitle(p: DexPoolInfo, row: DexSimRow | null | undefined): string {
  const parts: string[] = [];
  if (p.activeDepthUsd != null && p.liquidityUsd != null && !p.liqIsDepth && p.activeDepthUsd < p.liquidityUsd * 0.002) {
    parts.push(`Likuiditas aktif ${formatUsdCompact(p.activeDepthUsd)} jauh di bawah TVL ${formatUsdCompact(p.liquidityUsd)} (posisi di luar range)`);
  }
  if (p.impactPct != null && p.impactPct > THIN_SIM_IMPACT_PCT) parts.push(`impact quote ukuran ref ${p.impactPct.toFixed(1)}%`);
  if (row?.impactPct != null && row.impactPct > THIN_SIM_IMPACT_PCT) parts.push(`impact simulasi ${row.impactPct.toFixed(1)}%`);
  return parts.length ? parts.join(" · ") : "Likuiditas aktif tipis";
}

function DexPopHead({
  symbol,
  chain,
  contract,
}: {
  symbol: string | null | undefined;
  chain: string;
  contract: string;
}) {
  const chainName = chainDisplayName(chain);
  return (
    <div className="dex-pop-head">
      <div className="dex-pop-title">
        DEX Pools · <b>{symbol ?? "?"}</b> · {chainName}
      </div>
      {contract ? (
        <span className="dex-pop-head-addr">
          <ExtLink href={tokenUrl(chain, contract)} title={`${contract} — buka di explorer`}>
            {shortAddr(contract)}
          </ExtLink>
          <CopyAddr address={contract} label={<CopyGlyph />} />
        </span>
      ) : null}
    </div>
  );
}

function DexChainTabs({
  tabs,
  activeIndex,
  counts,
  onSelect,
}: {
  tabs: DexContractTab[];
  activeIndex: number;
  counts: Array<number | null>;
  onSelect: (index: number) => void;
}) {
  if (tabs.length <= 1) return null;
  return (
    <div className="dex-chain-tabs" role="tablist" aria-label="Chain kontrak">
      {tabs.map((tab, index) => {
        const count = counts[index];
        return (
          <button
            key={contractDedupeKey(tab.chain, tab.contract)}
            type="button"
            role="tab"
            aria-selected={index === activeIndex}
            className={`dex-chain-tab${index === activeIndex ? " is-on" : ""}`}
            title={tab.supported ? `${chainDisplayName(tab.chain)} · ${tab.contract}` : `${chainDisplayName(tab.chain)} — belum didukung`}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(index);
            }}
          >
            {tabButtonLabel(tab, tabs)}
            {count != null ? <span className="dex-chain-tab-n">{count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function DexTooltip({
  result,
  hintUsd,
  variant = "page",
  viewExchange = null,
  hideHead = false,
  showDbSummary,
  hideUnswappable: hideUnswappableProp,
  onHideUnswappableChange,
}: {
  result: DexPoolsResult;
  hintUsd: number | null;
  /** popover = tooltip tabel utama (ringkasan DB, tanpa blok Best DEX). page = /pool. */
  variant?: "page" | "popover";
  /** Exchange yang sedang ditampilkan di tabel utama; null = semua yang aktif. */
  viewExchange?: string | null;
  hideHead?: boolean;
  showDbSummary?: boolean;
  /** Dipakai saat bar atas panel (DexPoolsCell) yang memegang state "Sembunyikan untradeable". */
  hideUnswappable?: boolean;
  onHideUnswappableChange?: (value: boolean) => void;
}) {
  const includeDb = showDbSummary ?? variant === "popover";
  const bestMid = result.bestMidUsd ?? result.bestExecUsd;
  const bestLabel = result.bestDex ? DEX_LABELS[result.bestDex] : "–";
  const hasCow = result.chain === "ERC20";
  const symbol = result.symbol ?? "token";
  const swapChain = result.chain === "ERC20" || result.chain === "BEP20" || result.chain === "POLYGON";

  // Simulasi hanya jalan setelah user mengubah arah / jumlah / klik Hitung.
  const [side, setSide] = useState<DexSimSide>("sell");
  const [sellUnit, setSellUnit] = usePersistedState<DexSimAmountUnit>(
    "arbit-dex-sim-sell-unit-v1",
    "usd",
    (raw) => (raw === "usd" || raw === "token" ? raw : null),
  );
  const [hideUnswappableLocal, setHideUnswappableLocal] = usePersistedState(
    HIDE_UNSWAP_KEY,
    true,
    (raw) => (typeof raw === "boolean" ? raw : null),
  );
  // Panel modal memegang state-nya sendiri (supaya bisa tampil di bar atas), /pool pakai lokal.
  const hideUnswappable = hideUnswappableProp ?? hideUnswappableLocal;
  const setHideUnswappable = (value: boolean) =>
    onHideUnswappableChange ? onHideUnswappableChange(value) : setHideUnswappableLocal(value);
  const [dexCols, setDexCols] = usePersistedState<DexPopColVisibility>(
    DEX_POP_COLS_KEY,
    DEX_POP_COLS_DEFAULT,
    parseDexPopCols,
  );
  const [dexColsOpen, setDexColsOpen] = useState(false);
  const dexColsRef = useRef<HTMLDivElement>(null);
  const [amountText, setAmountText] = useState(() => String(readSizeUsd()));
  const [active, setActive] = useState(false);
  const [runId, setRunId] = useState(0);
  const [sim, setSim] = useState<SimState>({ status: "idle" });
  const amountValue = Number(amountText.replace(",", "."));
  const amountValid = Number.isFinite(amountValue) && amountValue > 0;
  const unit: DexSimAmountUnit = side === "sell" && sellUnit === "token" ? "token" : "usd";
  const amountStr = amountText.trim().replace(",", ".");
  const showDexCol = (id: DexPopColId) => dexCols[id] && (id !== "swap" || swapChain);

  useEffect(() => {
    if (!dexColsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (dexColsRef.current && !dexColsRef.current.contains(e.target as Node)) setDexColsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDexColsOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [dexColsOpen]);

  useEffect(() => {
    if (!active) return;
    if (!amountValid) {
      setSim({ status: "error", error: "Jumlah tidak valid" });
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      setSim({ status: "loading" });
      fetchSim(result, side, amountValue, unit, amountStr, hintUsd, ctrl.signal)
        .then((value) => setSim({ status: "ok", sim: value }))
        .catch((error: unknown) => {
          if (ctrl.signal.aborted) return;
          setSim({ status: "error", error: error instanceof Error ? error.message : String(error) });
        });
    }, 450);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, side, amountText, sellUnit, runId, result.chain, result.contract]);

  const simData =
    active &&
    sim.status === "ok" &&
    sim.sim.side === side &&
    (sim.sim.amountUnit ?? "usd") === unit
      ? sim.sim
      : null;
  const showSim = active;
  const bestSimKey = simData?.bestKey ?? null;

  const rowClass = (p: DexPoolInfo): string => {
    if (p.untradeable) return "is-untradeable";
    if (showSim) return bestSimKey === dexPoolKey(p) ? "is-best" : "";
    return p.pool === result.bestPool ? "is-best" : "";
  };

  const visiblePools = hideUnswappable
    ? result.pools.filter((pool) => !pool.untradeable)
    : result.pools;
  const showCow = Boolean(result.cow);
  const hiddenCount = countUntradeableRows(result.pools);

  return (
    <div className={variant === "popover" ? "dex-modal-dexpane dex-modal-dexpane-embed" : "dex-pop-inline"}>
      {hideHead ? null : <DexPopHead symbol={result.symbol} chain={result.chain} contract={result.contract} />}
      {includeDb ? (
        <PoolDbSummary
          chain={result.chain}
          contract={result.contract}
          symbol={result.symbol}
          compact
          viewExchange={viewExchange}
        />
      ) : variant === "page" ? (
        <div className="dex-pop-summary">
          <div className="dex-pop-stat">
            <span className="dex-pop-stat-label">Best DEX (mid)</span>
            <span className="dex-pop-stat-value">
              {bestLabel}
              {bestMid != null ? <span className="muted"> @ {fmtUsdPrice(bestMid)}</span> : null}
            </span>
          </div>
          <div className="dex-pop-stat">
            <span className="dex-pop-stat-label">Gap antar DEX</span>
            <span className="dex-pop-stat-value">{result.gapPct != null ? `${result.gapPct.toFixed(2)}%` : "–"}</span>
          </div>
          {hasCow ? (
            <div className="dex-pop-stat">
              <span className="dex-pop-stat-label">Selisih vs CoW</span>
              <span className="dex-pop-stat-value">{fmtPct(result.vsCowPct)}</span>
            </div>
          ) : null}
          {result.refUsd != null ? (
            <div className="dex-pop-stat">
              <span className="dex-pop-stat-label">Harga ref</span>
              <span className="dex-pop-stat-value" title={result.refSource ?? ""}>
                {fmtUsdPrice(result.refUsd)}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="dex-sim-bar" onClick={(e) => e.stopPropagation()}>
        <span className="dex-sim-label">Simulasi</span>
        <div className="dex-sim-toggle" role="group" aria-label="Arah simulasi">
          {(["buy", "sell"] as DexSimSide[]).map((s) => (
            <button
              key={s}
              type="button"
              className={`dex-sim-side is-${s}${active && side === s ? " is-on" : ""}`}
              onClick={() => {
                setSide(s);
                setActive(true);
                setRunId((v) => v + 1);
              }}
            >
              {s === "buy" ? "Beli" : "Jual"}
            </button>
          ))}
        </div>
        {side === "sell" ? (
          <div className="dex-sim-toggle" role="group" aria-label="Satuan jumlah jual">
            <button
              type="button"
              className={`dex-sim-unit${unit === "usd" ? " is-on" : ""}`}
              onClick={() => {
                setSellUnit("usd");
                setActive(true);
                setRunId((v) => v + 1);
              }}
            >
              USD
            </button>
            <button
              type="button"
              className={`dex-sim-unit${unit === "token" ? " is-on" : ""}`}
              onClick={() => {
                setSellUnit("token");
                setActive(true);
                setRunId((v) => v + 1);
              }}
            >
              {symbol}
            </button>
          </div>
        ) : null}
        <label className="dex-sim-amount">
          {unit === "usd" ? <span className="muted">$</span> : null}
          <input
            type="text"
            inputMode="decimal"
            value={amountText}
            onChange={(e) => {
              setAmountText(e.target.value);
              setActive(true);
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                setActive(true);
                setRunId((v) => v + 1);
              }
            }}
            aria-label={unit === "token" ? `Jumlah ${symbol} yang dijual` : "Jumlah simulasi (USD)"}
          />
          {unit === "token" ? <span className="muted">{symbol}</span> : null}
        </label>
        {active ? (
          <button
            type="button"
            className="dex-sim-clear"
            title="Tutup simulasi (kembali ke harga mid)"
            onClick={() => {
              setActive(false);
              setSim({ status: "idle" });
            }}
          >
            ×
          </button>
        ) : (
          <span className="muted dex-sim-hint">pilih Beli/Jual untuk hitung</span>
        )}
        {active && sim.status === "loading" ? <span className="muted dex-sim-hint">menghitung…</span> : null}
        {active && sim.status === "error" ? <span className="down dex-sim-hint" title={sim.error}>✗ {sim.error.slice(0, 60)}</span> : null}
        {active && simData ? (
          <span className="muted dex-sim-hint">
            {side === "sell"
              ? unit === "token"
                ? `jual ${amountText} ${symbol} → base pool`
                : `jual ${symbol} senilai $${amountText} → base pool`
              : `beli ${symbol} pakai $${amountText} base pool`}
          </span>
        ) : null}
        {variant === "popover" ? (
          <>
            <div className="pool-db-cols" ref={dexColsRef} onMouseDown={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="btn-ghost pool-db-cols-btn"
                onClick={() => setDexColsOpen((o) => !o)}
                aria-expanded={dexColsOpen}
              >
                Kolom
              </button>
              {dexColsOpen ? (
                <div className="absolute right-0 z-30 mt-1 w-48 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-panel-2 p-2 shadow-xl">
                  <p className="muted px-1 pb-2 text-[11px] uppercase tracking-wide">Kolom tabel DEX</p>
                  {DEX_POP_COLUMNS.filter((c) => c.id !== "swap" || swapChain).map((c) => (
                    <label
                      key={c.id}
                      className={`flex items-center gap-2 rounded px-1 py-1.5 text-xs text-foreground hover:bg-hover ${c.locked ? "opacity-60" : "cursor-pointer"}`}
                    >
                      <input
                        type="checkbox"
                        className="accent-foreground"
                        checked={dexCols[c.id]}
                        disabled={c.locked}
                        onChange={(e) => setDexCols((prev) => ({ ...prev, [c.id]: e.target.checked, dex: true }))}
                      />
                      {c.label}
                    </label>
                  ))}
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
      {variant === "page" ? (
      <div className="pool-dex-filter">
        <label>
          <input
            type="checkbox"
            className="accent-foreground"
            checked={hideUnswappable}
            onChange={(e) => setHideUnswappable(e.target.checked)}
          />
          Sembunyikan untradeable
        </label>
        {hideUnswappable && hiddenCount > 0 ? (
          <span className="pool-dex-filter-count">{hiddenCount} disembunyikan</span>
        ) : null}
        <div className="pool-db-cols" ref={dexColsRef} onMouseDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="btn-ghost pool-db-cols-btn"
            onClick={() => setDexColsOpen((o) => !o)}
            aria-expanded={dexColsOpen}
          >
            Kolom
          </button>
          {dexColsOpen ? (
            <div className="absolute right-0 z-30 mt-1 w-48 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-panel-2 p-2 shadow-xl">
              <p className="muted px-1 pb-2 text-[11px] uppercase tracking-wide">Kolom tabel DEX</p>
              {DEX_POP_COLUMNS.filter((c) => c.id !== "swap" || swapChain).map((c) => (
                <label
                  key={c.id}
                  className={`flex items-center gap-2 rounded px-1 py-1.5 text-xs text-foreground hover:bg-hover ${c.locked ? "opacity-60" : "cursor-pointer"}`}
                >
                  <input
                    type="checkbox"
                    className="accent-foreground"
                    checked={dexCols[c.id]}
                    disabled={c.locked}
                    onChange={(e) => setDexCols((prev) => ({ ...prev, [c.id]: e.target.checked, dex: true }))}
                  />
                  {c.label}
                </label>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      ) : null}
      <div className="dex-pop-body">
        <table className="dex-pop-table">
          <thead>
            <tr>
              {showDexCol("dex") ? <th className="dex-pop-dexcell">DEX</th> : null}
              {showDexCol("pair") ? <th>Pair</th> : null}
              {showDexCol("pool") ? <th>Pool</th> : null}
              {showDexCol("fee") ? <th className="num">Fee</th> : null}
              {showDexCol("reserve") ? <th className="num">Reserve</th> : null}
              {showDexCol("liq") ? (
                <th className="num" title="TVL: total saldo pool, termasuk posisi di luar range (V3) — belum tentu bisa dieksekusi">
                  TVL
                </th>
              ) : null}
              {showDexCol("active") ? (
                <th className="num" title={LIQ_ACTIVE_TIP}>
                  Liq aktif
                </th>
              ) : null}
              {showDexCol("price") ? <th className="num" title="Harga mid (spot) pool, tanpa slippage">Harga</th> : null}
              {showSim ? (
                <>
                  <th className="num dex-sim-col">Harga eks.</th>
                  <th className="num dex-sim-col">Impact</th>
                  <th className="num dex-sim-col">{side === "sell" ? (unit === "token" ? "Dapat" : "Dapat (USD)") : `Dapat (${symbol})`}</th>
                </>
              ) : null}
              {showDexCol("status") ? <th>Status</th> : null}
              {showDexCol("swap") ? <th>Swap</th> : null}
            </tr>
          </thead>
          <tbody>
            {visiblePools.map((p) => {
              const key = dexPoolKey(p);
              const row = simData?.rows[key];
              return (
                <tr key={key} className={rowClass(p)}>
                  {showDexCol("dex") ? (
                    <td className="dex-pop-dexcell">
                      <DexNameLink dex={p.dex} href={dexPoolUrl(p, result.chain)} />
                    </td>
                  ) : null}
                  {showDexCol("pair") ? (
                    <td>
                      <span className="dex-pop-pair">{p.pair}</span>
                      <CopyAddr address={p.quoteToken} label={<CopyGlyph />} />
                    </td>
                  ) : null}
                  {showDexCol("pool") ? (
                    <td>
                      <ExtLink href={dexPoolUrl(p, result.chain)} title={`${p.pool} — buka pool di ${DEX_LABELS[p.dex]}`}>
                        {shortAddr(p.pool)}
                      </ExtLink>
                      <CopyAddr address={p.pool} label={<CopyGlyph />} />
                    </td>
                  ) : null}
                  {showDexCol("fee") ? <td className="num">{p.feePct != null ? `${p.feePct}%` : "–"}</td> : null}
                  {showDexCol("reserve") ? (
                    <td className="num">
                      {p.reserveToken != null || p.reserveQuote != null ? (
                        <>
                          {formatAmountCompact(p.reserveToken)}
                          <span className="muted"> / </span>
                          {formatAmountCompact(p.reserveQuote)} <span className="muted">{p.quoteSymbol}</span>
                        </>
                      ) : (
                        "–"
                      )}
                    </td>
                  ) : null}
                  {showDexCol("liq") ? (
                    p.liqIsDepth ? (
                      <td className="num muted" title="V4/Infinity (singleton): saldo per pool tidak tersedia — lihat Liq aktif">
                        –
                      </td>
                    ) : (
                      <td className="num" title="Total saldo termasuk di luar range">
                        {p.liquidityUsd != null ? formatUsdCompact(p.liquidityUsd) : "–"}
                      </td>
                    )
                  ) : null}
                  {showDexCol("active") ? (
                    <td className="num" title={LIQ_ACTIVE_TIP}>
                      {p.activeDepthUsd != null ? formatUsdCompact(p.activeDepthUsd) : "–"}
                      {isThinRow(p, row) ? (
                        <span className="dex-thin-badge" title={thinTitle(p, row)}>
                          ⚠ tipis
                        </span>
                      ) : null}
                    </td>
                  ) : null}
                  {showDexCol("price") ? (
                    <td className="num">{p.midUsd != null ? fmtUsdPrice(p.midUsd) : "–"}</td>
                  ) : null}
                  {showSim ? (
                    p.untradeable ? (
                      <SimCells row={null} side={side} symbol={symbol} unit={unit} />
                    ) : simData ? (
                      <SimCells row={row} side={side} symbol={symbol} unit={unit} />
                    ) : (
                      <>
                        <td className="num dex-sim-col muted">…</td>
                        <td className="num dex-sim-col muted">…</td>
                        <td className="num dex-sim-col muted">…</td>
                      </>
                    )
                  ) : null}
                  {showDexCol("status") ? (
                    <td title={p.note}>
                      {p.untradeable ? (
                        <span className="dex-pop-status is-bad">untradeable</span>
                      ) : p.midUsd == null ? (
                        <span className="dex-pop-status is-warn">tanpa harga USD</span>
                      ) : (
                        <span className="dex-pop-status is-ok">OK</span>
                      )}
                      {p.note ? <span className="dex-pop-note">{p.note}</span> : null}
                    </td>
                  ) : null}
                  {showDexCol("swap") ? (
                    <td>
                      {!p.untradeable && isSwapEligible(result.chain, p.dex, p.poolId) ? (
                        <button
                          type="button"
                          className="dex-swap-btn"
                          title={`Swap langsung lewat pool ${DEX_LABELS[p.dex]} ini (MetaMask)`}
                          onClick={(e) => {
                            e.stopPropagation();
                            openSwap(result, p);
                          }}
                        >
                          Swap
                        </button>
                      ) : (
                        <span
                          className="muted"
                          title={p.untradeable ? "Pool untradeable" : "Sim-only: swap langsung belum didukung untuk DEX/pool ini"}
                        >
                          –
                        </span>
                      )}
                    </td>
                  ) : null}
                </tr>
              );
            })}
            {showCow && result.cow ? (
              <tr
                className={
                  !result.cow.ok ? "is-untradeable" : showSim && bestSimKey === DEX_SIM_COW_KEY ? "is-best" : ""
                }
              >
                {showDexCol("dex") ? (
                  <td className="dex-pop-dexcell">
                    <DexNameLink dex="cow" href={cowSwapUrl(result.contract, result.cow.buyToken)} />
                  </td>
                ) : null}
                {showDexCol("pair") ? (
                  <td>
                    <span className="dex-pop-pair">
                      {result.symbol ?? "?"}/{result.cow.buyToken}
                    </span>
                  </td>
                ) : null}
                {showDexCol("pool") ? <td className="muted">—</td> : null}
                {showDexCol("fee") ? <td className="num">–</td> : null}
                {showDexCol("reserve") ? <td className="num">–</td> : null}
                {showDexCol("liq") ? <td className="num">–</td> : null}
                {showDexCol("active") ? <td className="num">–</td> : null}
                {showDexCol("price") ? (
                  <td className="num" title="Quote CoW indikatif (dipakai sebagai harga mid)">
                    {fmtUsdPrice(result.cow.execUsd)}
                  </td>
                ) : null}
                {showSim ? (
                  simData ? (
                    <SimCells row={simData.cow ?? { execUsd: null, impactPct: null, result: null }} side={side} symbol={symbol} unit={unit} />
                  ) : (
                    <>
                      <td className="num dex-sim-col muted">…</td>
                      <td className="num dex-sim-col muted">…</td>
                      <td className="num dex-sim-col muted">…</td>
                    </>
                  )
                ) : null}
                {showDexCol("status") ? (
                  <td title={result.cow.error}>
                    {result.cow.ok ? (
                      <span className="dex-pop-status is-ok">✓ quote</span>
                    ) : (
                      <span className="dex-pop-status is-bad">✗ {result.cow.error ?? ""}</span>
                    )}
                  </td>
                ) : null}
                {showDexCol("swap") ? <td className="muted">–</td> : null}
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {/* Peringatan fetch (mis. "Scan event pabrik dari cache") di LUAR kotak tabel supaya tidak
          terlihat seperti isi tabel. */}
      {result.pools.length === 0 && !result.cow?.ok ? <div className="muted dex-pop-empty">Tidak ada pool yang cocok.</div> : null}
      {result.warnings.length ? <div className="muted dex-pop-empty">{result.warnings.join(" · ")}</div> : null}
      {simData?.warnings.length ? <div className="muted dex-pop-empty">Simulasi: {simData.warnings.join(" · ")}</div> : null}
    </div>
  );
}

/**
 * Skeleton tabel DEX. Baris dibuat mengisi seluruh tinggi area (bukan jumlah tetap) supaya tidak ada
 * ruang kosong bergaris di bawah tabel, dan nama kolom ikut jadi skeleton — jadi yang terlihat seperti
 * tabel kosong, bukan label asli dengan placeholder.
 */
function DexPoolTableSkeleton({ fill = false }: { fill?: boolean }) {
  const shown = DEX_POP_COLUMNS.filter((c) => DEX_POP_COLS_DEFAULT[c.id]);
  const numCols = new Set(["fee", "reserve", "liq", "active", "price"]);
  const widthOf = (id: string) => (id === "pool" || id === "pair" ? 8 : id === "dex" ? 4 : 5.5);
  return (
    <table className={`dex-pop-table dex-pop-table-skeleton${fill ? " is-fill" : ""}`} aria-busy="true" aria-label="Memuat data DEX">
      <colgroup>
        {shown.map((c) => (
          <col key={c.id} style={{ width: `${widthOf(c.id)}rem` }} />
        ))}
      </colgroup>
      <thead>
        <tr>
          {shown.map((c) => (
            <th key={c.id} className={numCols.has(c.id) ? "num" : c.id === "dex" ? "dex-pop-dexcell" : undefined}>
              <span className="dex-skel is-head" />
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {Array.from({ length: 14 }, (_, i) => (
          <tr key={i}>
            {shown.map((c) => (
              <td key={c.id} className={numCols.has(c.id) ? "num" : c.id === "dex" ? "dex-pop-dexcell" : undefined}>
                <span className={`dex-skel ${c.id === "pool" || c.id === "pair" ? "is-lg" : c.id === "dex" ? "is-sm" : "is-md"}`} />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export const DexPoolsCell = memo(function DexPoolsCell({
  contracts,
  hintUsd,
  viewExchange = null,
}: {
  contracts: TokenContract[] | null | undefined;
  hintUsd: number | null;
  viewExchange?: string | null;
}) {
  const lookup = useContext(DexContext);
  const contractsSig = (contracts ?? []).map((c) => `${c.chain}|${c.contract}`).join("\0");
  const tabs = useMemo(() => listDexContracts(contracts), [contractsSig]);
  const target = useMemo(() => tabs.find((item) => item.supported) ?? null, [tabs]);
  const wasOpen = useRef(false);
  const [open, setOpen] = useState(false);
  /** true saat fase animasi keluar: konten tetap dirender sampai animasi selesai. */
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closingRef = useRef(false);
  const [tabIndex, setTabIndex] = useState(() => defaultDexTabIndex(tabs));
  const [dbColumns, setDbColumns] = useDbColumns();
  const [hideUnswappable, setHideUnswappable] = usePersistedState(
    HIDE_UNSWAP_KEY,
    true,
    (raw) => (typeof raw === "boolean" ? raw : null),
  );

  /**
   * Modal DEX memakai portal + role="dialog", BUKAN <dialog> native.
   * Karena itu animasi harus diurus sendiri: `closing` menjaga konten tetap ter-render
   * selama animasi keluar, jadi tidak hilang mendadak (dulu hilang seketika = "jedug").
   */
  const close = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      setOpen(false);
      setClosing(false);
      closingRef.current = false;
    }, DEX_MODAL_EXIT_MS);
  }, []);

  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
  }, []);

  const state: DexCellState = lookup ? lookup.get(target) : { kind: "none", reason: "" };
  const activeTab = tabs[tabIndex] ?? tabs[defaultDexTabIndex(tabs)] ?? null;
  const activeKey = activeTab ? contractDedupeKey(activeTab.chain, activeTab.contract) : "";
  const activeState: DexCellState | { kind: "unsupported" } =
    !activeTab ? { kind: "none", reason: "" } : !activeTab.supported ? { kind: "unsupported" } : lookup ? lookup.get(activeTab) : { kind: "none", reason: "" };

  const ensure = lookup?.ensure;
  const ensureDetail = lookup?.ensureDetail;
  const prioritizeRow = lookup?.prioritize;
  const obsRef = useRef<HTMLSpanElement>(null);
  const box = (node: ReactNode) => (
    <span ref={obsRef} className="dex-cell-obs">
      {node}
    </span>
  );

  useEffect(() => {
    if (open && !wasOpen.current) setTabIndex(defaultDexTabIndex(tabs));
    wasOpen.current = open;
  }, [open, contractsSig]);

  useEffect(() => {
    if (!open || !activeTab?.supported) return;
    const t = { chain: activeTab.chain, contract: activeTab.contract, hintUsd };
    (ensureDetail ?? ensure)?.(t);
  }, [open, activeKey, activeTab?.supported, activeTab?.chain, activeTab?.contract, ensure, ensureDetail, hintUsd]);

  useEffect(() => {
    if (!target || !prioritizeRow) return;
    const row: DexTarget = { chain: target.chain, contract: target.contract, hintUsd };
    const el = obsRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      prioritizeRow(row, true);
      return () => prioritizeRow(row, false);
    }
    const io = new IntersectionObserver(
      ([entry]) => prioritizeRow(row, Boolean(entry?.isIntersecting)),
      { rootMargin: "120px 0px", threshold: 0.01 },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      prioritizeRow(row, false);
    };
  }, [target?.chain, target?.contract, hintUsd, prioritizeRow]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      // Escape menutup lewat `close()` supaya animasi keluar tetap jalan.
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    const html = document.documentElement;
    const body = document.body;
    const tickers = document.querySelector(".tickers-scroll");
    const prevHtml = html.style.overflow;
    const prevBody = body.style.overflow;
    const prevTickers = tickers instanceof HTMLElement ? tickers.style.overflow : null;
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    if (tickers instanceof HTMLElement) tickers.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      html.style.overflow = prevHtml;
      body.style.overflow = prevBody;
      if (tickers instanceof HTMLElement) tickers.style.overflow = prevTickers ?? "";
    };
  }, [open, close]);

  const extraCount = Math.max(0, tabs.length - 1);
  const primaryOk = state.kind === "ok";
  const result = primaryOk ? state.result : null;

  if (tabs.length === 0) {
    return <span className="muted" title="Tidak ada kontrak ERC20 / BEP20 / Solana">-</span>;
  }

  const dbTab = tabs.find((item) => item.supported) ?? tabs[0];
  const dbSymbol = result?.symbol ?? null;
  const tabCounts = tabs.map((tab) => {
    if (!tab.supported || !lookup) return null;
    const s = lookup.get(tab);
    return s.kind === "ok" ? s.result.pools.length : null;
  });
  // Jumlah baris untradeable pada tab aktif, untuk indikator "N disembunyikan" di bar atas panel.
  const hiddenPanelCount =
    activeState.kind === "ok" ? countUntradeableRows(activeState.result.pools) : 0;

  const selectTab = (index: number) => {
    setTabIndex(index);
    const tab = tabs[index];
    if (tab?.supported) ensure?.({ chain: tab.chain, contract: tab.contract, hintUsd });
  };

  const openModal = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closingRef.current = false;
    setClosing(false);
    setTabIndex(defaultDexTabIndex(tabs));
    setOpen(true);
  };

  let modalBody: ReactNode;
  if (!activeTab) {
    modalBody = (
      <div className="dex-modal-dexpane">
        <div className="muted dex-pop-empty">Tidak ada kontrak.</div>
      </div>
    );
  } else if (activeState.kind === "unsupported") {
    const valid = (DEX_SUPPORTED_CHAINS as readonly string[]).includes(activeTab.chain);
    modalBody = (
      <div className="dex-modal-dexpane">
        <div className="muted dex-pop-empty">
          {valid ? "Alamat kontrak tidak valid." : `${dexTabLabel(activeTab.chain)} belum didukung.`}
        </div>
      </div>
    );
  } else if (activeState.kind === "stuck") {
    modalBody = (
      <div className="dex-modal-dexpane">
        <div className="down dex-pop-empty">
          Fetch macet ({activeState.phase === "loading" ? "memuat" : "antri"} &gt;20 dtk).{" "}
          <button
            type="button"
            className="btn-ghost"
            onClick={() => lookup?.reload({ chain: activeTab.chain, contract: activeTab.contract, hintUsd })}
          >
            ↻ Reload
          </button>
        </div>
      </div>
    );
  } else if (activeState.kind === "queued" || activeState.kind === "loading" || activeState.kind === "idle") {
    modalBody = (
      <div className="dex-modal-dexpane">
        <div className="dex-sim-bar dex-sim-bar-placeholder" aria-hidden="true" />
        <div className="dex-pop-body is-fill">
          <DexPoolTableSkeleton fill />
        </div>
      </div>
    );
  } else if (activeState.kind === "no-rpc") {
    modalBody = (
      <div className="dex-modal-dexpane">
        <div className="down dex-pop-empty" title={activeState.error}>{noRpcLabel(activeState.error)}</div>
      </div>
    );
  } else if (activeState.kind === "error") {
    modalBody = (
      <div className="dex-modal-dexpane">
        <div className="down dex-pop-empty">
          {activeState.error}{" "}
          <button
            type="button"
            className="btn-ghost"
            onClick={() => lookup?.refresh({ chain: activeTab.chain, contract: activeTab.contract, hintUsd }, { detail: true })}
          >
            coba lagi
          </button>
        </div>
      </div>
    );
  } else if (activeState.kind === "ok") {
    // Modal selalu butuh data lengkap: kalau yang ada baru hasil jalur cepat (tabel), tampilkan skeleton
    // sampai job detail selesai — jangan tampilkan tabel tanpa kolom exec/impact/CoW.
    const needFull = activeState.result.lite === true;
    modalBody = needFull ? (
      <div className="dex-modal-dexpane">
        <div className="dex-sim-bar dex-sim-bar-placeholder" aria-hidden="true" />
        <div className="dex-pop-body is-fill">
          <DexPoolTableSkeleton fill />
        </div>
        <div className="muted dex-pop-empty">Mengambil data lengkap (quote, impact, CoW)…</div>
      </div>
    ) : (
      <DexTooltip
        key={contractDedupeKey(activeTab.chain, activeTab.contract)}
        result={activeState.result}
        hintUsd={hintUsd}
        variant="popover"
        viewExchange={viewExchange}
        hideHead
        showDbSummary={false}
        hideUnswappable={hideUnswappable}
        onHideUnswappableChange={setHideUnswappable}
      />
    );
  } else {
    modalBody = <div className="muted dex-pop-empty">–</div>;
  }

  const showLogos = Boolean(result && result.dexes.length > 0);
  const primaryEmpty = primaryOk && result != null && result.dexes.length === 0 && result.pools.length === 0;
  const moreTitle = `${tabs.length} kontrak: ${tabs.map((tab) => dexTabLabel(tab.chain)).join(", ")}`;
  const moreBadge =
    extraCount > 0 ? (
      <span className="dex-pill-more" title={moreTitle}>
        +{extraCount}
      </span>
    ) : null;

  const reloadThis = () => {
    if (!target) return;
    lookup?.reload({ chain: target.chain, contract: target.contract, hintUsd });
  };
  const cellBox = (node: ReactNode, opts?: { stuck?: boolean; error?: boolean }) =>
    box(
      <span className={`dex-cell-wrap${opts?.stuck ? " is-stuck" : ""}${opts?.error ? " is-error" : ""}`}>
        {node}
      </span>,
    );

  // Status prefetch (bukan tombol) sampai data pertama ada — biar kelihatan koin mana yang punya pool.
  if (target) {
    if (state.kind === "none") {
      return box(<span className="muted" title={state.reason}>-</span>);
    }
    if (state.kind === "queued" || state.kind === "idle") {
      return cellBox(<span className="dex-status muted" title="Masuk antrian deteksi">antri…</span>);
    }
    if (state.kind === "loading") {
      return cellBox(<span className="dex-status muted">memuat…</span>);
    }
    if (state.kind === "stuck") {
      return cellBox(
        <button
          type="button"
          className="dex-status down"
          title="Fetch macet (>20 dtk) — klik untuk reload"
          onClick={reloadThis}
        >
          macet
        </button>,
        { stuck: true },
      );
    }
    if (state.kind === "no-rpc") {
      return cellBox(
        <span className="dex-status down" title={state.error}>
          RPC?
        </span>,
        { error: true },
      );
    }
    if (state.kind === "error") {
      return cellBox(
        <button
          type="button"
          className="dex-status down"
          title={`${state.error} — klik untuk coba lagi`}
          onClick={reloadThis}
        >
          error
        </button>,
        { error: true },
      );
    }
    if (primaryEmpty && extraCount === 0) {
      return cellBox(<span className="muted" title={result?.warnings.join(" · ") || "Tidak ada pool yang cocok"}>-</span>);
    }
  }

  const pillDexes = result ? pickPillDexes(result.dexes, result.bestDex) : { shown: [] as DexId[], hidden: 0, hiddenLabels: [] as string[] };
  const pillInner = showLogos && result ? (
    <span className="dex-pill">
      {pillDexes.shown.map((dex) => {
        const label = DEX_LABELS[dex];
        const ver = DEX_VER[dex];
        return (
          <span
            key={dex}
            className={`dex-pill-item dex-${dex}${dex === result.bestDex ? " is-best" : ""}`}
            title={label}
            aria-label={label}
          >
            <DexLogo dex={dex} />
            {ver ? <span className="dex-pill-ver">{ver}</span> : null}
          </span>
        );
      })}
      {pillDexes.hidden > 0 ? (
        <span
          className="dex-pill-more dex-pill-item"
          title={`${pillDexes.hidden} DEX lain: ${pillDexes.hiddenLabels.join(", ")}`}
          aria-label={`${pillDexes.hidden} DEX lain`}
        >
          +{pillDexes.hidden}
        </span>
      ) : null}
      {result.cow && !result.cow.ok ? (
        <span className="dex-pill-item dex-cow is-off" title="CoW (quote gagal)" aria-label="CoW (quote gagal)">
          <DexLogo dex="cow" />
        </span>
      ) : null}
    </span>
  ) : (
    <span className="muted">–</span>
  );

  return cellBox(
    <>
      <button
        type="button"
        className="dex-badges"
        onClick={openModal}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={extraCount > 0 ? `Buka DEX pools, +${extraCount} kontrak lain` : "Buka DEX pools"}
        title="Klik untuk buka DEX pools"
      >
        {pillInner}
        {moreBadge}
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              className={`dex-pools-panel-backdrop is-${DEX_PANEL_MODE}${closing ? " is-closing" : ""}`}
              onClick={close}
            >
              <div
                className={`dex-pools-panel is-${DEX_PANEL_MODE}${closing ? " is-closing" : ""}`}
                role="dialog"
                aria-modal="true"
                aria-label="DEX pools"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="dex-pools-panel-head">
                  <label className="dex-pools-panel-hide">
                    <input
                      type="checkbox"
                      className="accent-foreground"
                      checked={hideUnswappable}
                      onChange={(e) => setHideUnswappable(e.target.checked)}
                    />
                    Sembunyikan untradeable
                    {hideUnswappable && hiddenPanelCount > 0 ? (
                      <span className="pool-dex-filter-count">{hiddenPanelCount} disembunyikan</span>
                    ) : null}
                  </label>
                  <PoolDbColumnPicker columns={dbColumns} onChange={setDbColumns} label="Kolom DB" />
                  <button type="button" className="dex-pools-panel-close" onClick={close} aria-label="Tutup">
                    ×
                  </button>
                </div>
                <div className="dex-pools-panel-body">
                  {dbTab ? (
                    <PoolDbSummary
                      chain={dbTab.chain}
                      contract={dbTab.contract}
                      symbol={dbSymbol}
                      compact
                      hideChrome
                      viewExchange={viewExchange}
                      columns={dbColumns}
                      onColumnsChange={setDbColumns}
                    />
                  ) : null}
                  <DexChainTabs tabs={tabs} activeIndex={tabIndex} counts={tabCounts} onSelect={selectTab} />
                  {modalBody}
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>,
  );
});

function formatLogTime(at: number): string {
  return new Date(at).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function formatSources(sources?: DexSourceTiming[]): string {
  if (!sources?.length) return "";
  return sources
    .map((s) => {
      const n = s.pools != null ? `${s.pools}/` : "";
      const cache = s.cached ? " cache" : "";
      const err = s.error ? ` ${s.error}` : "";
      return `${s.source} ${n}${s.ms}ms${cache}${err}`;
    })
    .join(" · ");
}

/**
 * Tombol Log DEX + Reload DEX untuk baris filter (bukan baris tersendiri).
 * Panel log-nya dirender terpisah lewat `DexPoolsLogPanel` di bawah filter, supaya tombol bisa
 * sejajar dengan Filter / Min ada di / Kolom tanpa memakan baris tambahan saat tertutup.
 */
export function DexPoolsLogButtons({ enabled, logOpen, onToggleLog }: { enabled: boolean; logOpen: boolean; onToggleLog: () => void }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const fn = () => setTick((v) => v + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  const lookup = useContext(DexContext);
  if (!enabled) return null;
  void tick;
  const logs = getDexFetchLogs();
  const q = getDexQueueSnapshot();
  const last = logs.find((row) => isDexQueueKeyCurrent(row.id)) ?? logs[0];
  const errCount = logs.filter((row) => isDexQueueKeyCurrent(row.id) && (row.status === "error" || row.status === "no-rpc")).length;
  const summary =
    q.running + q.queued > 0
      ? `${q.running} jalan · ${q.queued} antri`
      : last
        ? `${last.status}${last.clientMs != null ? ` ${last.clientMs}ms` : ""}`
        : "belum ada fetch";
  return (
    <>
      <button
        type="button"
        className="btn-ghost dex-fetch-log-btn"
        aria-expanded={logOpen}
        onClick={onToggleLog}
        title="Log fetch DEX Pools"
      >
        Log DEX
        <span className="muted">{summary}</span>
        {q.stuck > 0 ? <span className="down">{q.stuck} macet</span> : null}
        {errCount > 0 ? <span className="down">{errCount} err</span> : null}
      </button>
      {lookup?.enabled ? (
        <button
          type="button"
          className="btn-ghost dex-reload-btn"
          title="Buang cache baris yang tampil, abort job yang macet, dan fetch ulang (bypass cache server)"
          onClick={() => lookup.reloadCurrent()}
        >
          ↻ Reload DEX
        </button>
      ) : null}
    </>
  );
}

/** Isi panel log DEX (dirender di bawah baris filter saat tombol Log DEX aktif). */
export function DexPoolsLogPanel({ enabled, open }: { enabled: boolean; open: boolean }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const fn = () => setTick((v) => v + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  if (!enabled || !open) return null;
  void tick;
  const logs = getDexFetchLogs();
  const q = getDexQueueSnapshot();
  return (
    <div className="dex-fetch-log is-panel-only">
      {open ? (
        <div className="dex-fetch-log-panel" role="log" aria-label="Log fetch DEX Pools">
          <div className="dex-fetch-log-head muted">
            Antrian halaman ini: {q.running} jalan · {q.queued} menunggu{q.stuck > 0 ? ` · ${q.stuck} macet` : ""}. Baris di luar tabel saat ini tidak diantrikan.
          </div>
          {logs.length === 0 ? (
            <div className="muted dex-fetch-log-empty">Belum ada permintaan DEX Pools di sesi ini.</div>
          ) : (
            <ul className="dex-fetch-log-list">
              {logs.map((row) => {
                const src = formatSources(row.sources);
                const errs = row.errors?.filter(Boolean).join(" · ");
                const ms =
                  row.clientMs != null
                    ? `${row.clientMs}ms${row.serverMs != null ? ` (server ${row.serverMs}ms)` : ""}`
                    : row.serverMs != null
                      ? `server ${row.serverMs}ms`
                      : "";
                const current = isDexQueueKeyCurrent(row.id);
                const stuck = current && (row.status === "loading" || row.status === "queued") && isDexJobStuck(row.id);
                const flags = [
                  row.cached ? "cache" : null,
                  row.partial ? "partial" : null,
                  current ? null : "lama",
                  stuck ? "macet" : null,
                ]
                  .filter(Boolean)
                  .join(" ");
                return (
                  <li key={`${row.id}-${row.at}`} className={`dex-fetch-log-row is-${row.status}${current ? "" : " is-stale"}${stuck ? " is-stuck" : ""}`}>
                    <span className="dex-fetch-log-time muted">{formatLogTime(row.at)}</span>
                    <span className="dex-fetch-log-token">
                      {row.chain} {row.token || (row.contract.length > 10 ? `${row.contract.slice(0, 4)}…${row.contract.slice(-4)}` : row.contract)}
                    </span>
                    <span className={`dex-fetch-log-status${row.status === "error" || row.status === "no-rpc" ? " down" : ""}`}>
                      {row.status}
                      {ms ? ` ${ms}` : ""}
                      {flags ? ` ${flags}` : ""}
                    </span>
                    {src ? <span className="muted dex-fetch-log-src">{src}</span> : null}
                    {errs ? <span className="down dex-fetch-log-err">{errs}</span> : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
