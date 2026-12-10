"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlsoOnCell } from "@/components/AlsoOnCell";
import { AppHeader } from "@/components/AppHeader";
import { BanIcon, BlacklistPopoverButton, useCoinBlacklist } from "@/components/BlacklistSettings";
import { usePriceMode } from "@/components/PriceMode";
import { DepthBar, DepthSkeleton, DepthStatusToast, type DepthProgress } from "@/components/DepthBar";
import { DexPoolsCell, DexPoolsLogButtons, DexPoolsLogPanel, DexPoolsProvider, useDexPools, type DexTarget } from "@/components/DexPoolsCell";
import { FavoriteStar } from "@/components/FavoriteStar";
import { useManifestOrderBook } from "@/components/OrderBookModal";
import { RelativeTime } from "@/components/RelativeTime";
import { spreadPct as calcSpreadPct } from "@/lib/calc";
import { colorClass, formatAmountPrecise, formatPct, formatPrice, formatUsdCompact, formatUsdPrecise } from "@/lib/format";
import type {
  ManifestDepthItem,
  ManifestMarket,
  ManifestSnapshot,
  ManifestTokenGroup,
} from "@/lib/manifest-types";
import { isUsdLikeQuote, MANIFEST_DUST_USD, MANIFEST_PAGE_SIZE } from "@/lib/manifest-types";
import { usePersistedState } from "@/lib/persist";

/** Depth is fetched once per market (page load / newly shown rows). No periodic refresh. */
/** Small chunks (server cap is 80) so depth shows progressively for tokens with 100+ markets. */
const MAX_DEPTH_IDS = 24;
const CLIENT_FETCH_TIMEOUT_MS = 35_000;
const STALE_POLL_MS = 4_000;
const MAX_STALE_POLLS = 8;

/** Favorit & blacklist listing Manifest memakai id exchange ini (raw_symbol = base mint). */
const MANIFEST_EXCHANGE_ID = "manifest";
const MANIFEST_EXCHANGE_NAMES = { [MANIFEST_EXCHANGE_ID]: "Manifest" };

// ---------- kolom yang bisa disembunyikan (disimpan di localStorage) ----------
const TOKEN_COLUMNS = [
  { id: "markets", label: "Market" },
  { id: "volume", label: "Vol 24j" },
  { id: "usd", label: "USD" },
  { id: "spread", label: "Spread" },
  { id: "gap", label: "Gap CEX" },
  { id: "adadi", label: "Ada di (DB)" },
  { id: "dexpools", label: "DEX Pools" },
] as const;
const MARKET_COLUMNS = [
  { id: "last", label: "Last" },
  { id: "usd", label: "USD" },
  { id: "volume", label: "Vol 24j" },
  { id: "bid", label: "Bid" },
  { id: "ask", label: "Ask" },
  { id: "spread", label: "Spread" },
  { id: "liq", label: "Liq (API)" },
  { id: "depth", label: "Depth" },
  { id: "orderbook", label: "Orderbook" },
  { id: "trade", label: "Trade" },
] as const;
type TokenColId = (typeof TOKEN_COLUMNS)[number]["id"];
type MarketColId = (typeof MARKET_COLUMNS)[number]["id"];
type ManifestColumns = { token: Record<TokenColId, boolean>; market: Record<MarketColId, boolean> };

const COLUMNS_KEY = "arbit.manifest.columns.v1";
const FILTERS_KEY = "arbit.manifest.filters.v1";
const DEFAULT_COLUMNS: ManifestColumns = {
  token: { markets: true, volume: true, usd: true, spread: true, gap: true, adadi: true, dexpools: true },
  // liquidity_in_usd dari API resmi selalu 0, jadi default disembunyikan.
  market: { last: true, usd: true, volume: true, bid: true, ask: true, spread: true, liq: false, depth: true, orderbook: true, trade: true },
};

function parseColumns(raw: unknown): ManifestColumns | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as { token?: Record<string, unknown>; market?: Record<string, unknown> };
  const next: ManifestColumns = { token: { ...DEFAULT_COLUMNS.token }, market: { ...DEFAULT_COLUMNS.market } };
  for (const column of TOKEN_COLUMNS) {
    const flag = value.token?.[column.id];
    if (typeof flag === "boolean") next.token[column.id] = flag;
  }
  for (const column of MARKET_COLUMNS) {
    const flag = value.market?.[column.id];
    if (typeof flag === "boolean") next.market[column.id] = flag;
  }
  return next;
}

type ManifestFilters = { favoritesOnly: boolean };
function parseFilters(raw: unknown): ManifestFilters | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return { favoritesOnly: value.favoritesOnly === true };
}

type DepthView = {
  status: "idle" | "loading" | "ok" | "error";
  item: ManifestDepthItem | null;
};
type DepthCacheEntry = DepthView & { at: number; ttl: number };

/** Kolom tabel market dalam expand Manifest yang bisa di-sort (klik header). */
type MarketSortKey = "last" | "usd" | "volume" | "bid" | "ask" | "spread" | "liq" | "depth";

const depthCache = new Map<string, DepthCacheEntry>();

function formatUsdPrice(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  return `$${formatPrice(value)}`;
}

function shortMint(mint: string): string {
  if (mint.length <= 10) return mint;
  return `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

function bestSpreadPct(token: ManifestTokenGroup): number | null {
  let best: number | null = null;
  for (const market of token.markets) {
    const spread = market.spreadPct;
    if (spread == null || !Number.isFinite(spread) || spread < 0) continue;
    if (best == null || spread < best) best = spread;
  }
  return best;
}

function readDepth(id: string): DepthCacheEntry | null {
  return depthCache.get(id) ?? null;
}

function setDepthError(id: string, stamp: number) {
  depthCache.set(id, { status: "error", item: null, at: stamp, ttl: 0 });
}

type ManifestDepthLookup = {
  get: (id: string) => DepthView;
  /** Progres depth market yang sedang terbuka (untuk toast, pola sama seperti halaman Tabel). */
  progress: DepthProgress;
  reloadCurrent: () => void;
  reloadOne: (id: string) => void;
};

function useManifestDepth(tickerIds: string[], enabled: boolean): ManifestDepthLookup {
  const idsRef = useRef(tickerIds);
  idsRef.current = tickerIds;
  const loadingRef = useRef(new Set<string>());
  const forceIdsRef = useRef<Set<string> | null>(null);
  const [tick, setTick] = useState(0);
  const [reloadNonce, setReloadNonce] = useState(0);
  const fingerprint = useMemo(() => (enabled ? tickerIds.join("\n") : ""), [tickerIds, enabled]);

  useEffect(() => {
    if (!enabled) return;
    const forced = forceIdsRef.current;
    forceIdsRef.current = null;
    const needed = idsRef.current.filter((id) => {
      if (loadingRef.current.has(id) && !forced?.has(id)) return false;
      if (forced?.has(id)) return true;
      return !readDepth(id);
    });
    if (needed.length === 0) return;

    const controller = new AbortController();
    for (const id of needed) loadingRef.current.add(id);
    setTick((value) => value + 1);

    const loadChunk = async (chunk: string[]) => {
      try {
        const response = await fetch("/api/manifest/depth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          cache: "no-store",
          signal: controller.signal,
          body: JSON.stringify({ markets: chunk }),
        });
        const data = (await response.json()) as { ok?: boolean; items?: ManifestDepthItem[] };
        if (controller.signal.aborted) return;
        const stamp = Date.now();
        if (!response.ok || !data.ok || !Array.isArray(data.items)) {
          throw new Error("Gagal memuat depth Manifest");
        }
        const seen = new Set<string>();
        for (const item of data.items) {
          seen.add(item.tickerId);
          if (item.ok === false) {
            setDepthError(item.tickerId, stamp);
            continue;
          }
          depthCache.set(item.tickerId, { status: "ok", item, at: stamp, ttl: 0 });
        }
        for (const id of chunk) if (!seen.has(id)) setDepthError(id, stamp);
      } catch (error) {
        if (controller.signal.aborted) return;
        const stamp = Date.now();
        for (const id of chunk) if (!readDepth(id)) setDepthError(id, stamp);
        console.warn(error instanceof Error ? error.message : String(error));
      } finally {
        for (const id of chunk) loadingRef.current.delete(id);
        if (!controller.signal.aborted) setTick((value) => value + 1);
      }
    };

    const run = async () => {
      for (let i = 0; i < needed.length; i += MAX_DEPTH_IDS) {
        if (controller.signal.aborted) return;
        await loadChunk(needed.slice(i, i + MAX_DEPTH_IDS));
      }
    };

    void run();
    return () => {
      controller.abort();
      for (const id of needed) loadingRef.current.delete(id);
    };
  }, [fingerprint, enabled, reloadNonce]);

  const progress = useMemo<DepthProgress>(() => {
    const ids = fingerprint ? fingerprint.split("\n").filter(Boolean) : [];
    if (!enabled || ids.length === 0) {
      return { running: false, page: null, done: 0, total: 0, queued: 0, failed: 0, staleCount: 0, lastUpdated: null };
    }
    let done = 0;
    let failed = 0;
    let queued = 0;
    let running = false;
    let lastUpdated: number | null = null;
    for (const id of ids) {
      const loading = loadingRef.current.has(id);
      if (loading) {
        queued += 1;
        running = true;
      }
      const entry = readDepth(id);
      if (!entry) {
        if (!loading) queued += 1;
        continue;
      }
      if (entry.status === "ok") {
        done += 1;
        if (lastUpdated == null || entry.at > lastUpdated) lastUpdated = entry.at;
      } else if (entry.status === "error") {
        failed += 1;
      }
    }
    return { running, page: null, done, total: ids.length, queued, failed, staleCount: 0, lastUpdated };
  }, [enabled, fingerprint, tick]);

  const get = useCallback(
    (id: string): DepthView => {
      const hit = readDepth(id);
      if (hit) return { status: hit.status, item: hit.item };
      if (loadingRef.current.has(id) || (fingerprint && fingerprint.split("\n").includes(id))) {
        return { status: "loading", item: null };
      }
      return { status: "idle", item: null };
    },
    [tick, fingerprint],
  );

  const reloadCurrent = useCallback(() => {
    const ids = idsRef.current;
    for (const id of ids) depthCache.delete(id);
    forceIdsRef.current = new Set(ids);
    setReloadNonce((value) => value + 1);
  }, []);

  const reloadOne = useCallback((id: string) => {
    depthCache.delete(id);
    const extra = forceIdsRef.current ?? new Set<string>();
    extra.add(id);
    forceIdsRef.current = extra;
    setReloadNonce((value) => value + 1);
  }, []);

  return { get, progress, reloadCurrent, reloadOne };
}

function depthTitle(item: ManifestDepthItem, fmt: (n: number | null | undefined) => string): string {
  const parts = [
    `Top 5 level (tanpa order >50% dari best): bid ${fmt(item.bidQuote)} · ask ${fmt(item.askQuote)}`,
    `Top 5 mentah: bid ${fmt(item.bidRawQuote)} · ask ${fmt(item.askRawQuote)}`,
    `±2% dari mid: bid ${fmt(item.bidBandQuote)} · ask ${fmt(item.askBandQuote)}`,
    `Level terbaca: ${item.bidLevels ?? 0} bid · ${item.askLevels ?? 0} ask (maks 20/sisi)`,
  ];
  if (item.quoteUsd == null) parts.push(`Kurs USD ${item.quoteSymbol ?? "quote"} tidak diketahui, angka dalam ${item.quoteSymbol ?? "quote"}`);
  parts.push("Sumber: /orderbook resmi Manifest (live)");
  return parts.join("\n");
}

function DepthReloadBtn({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="depth-cell-reload"
      title="Reload depth / orderbook market ini"
      aria-label="Reload depth market ini"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      }}
    >
      ↻
    </button>
  );
}

function DepthCell({
  tickerId,
  getDepth,
  onReload,
}: {
  tickerId: string;
  getDepth: (id: string) => DepthView;
  onReload?: (id: string) => void;
}) {
  const view = getDepth(tickerId);
  const wrap = (node: ReactNode, error = false) =>
    onReload ? (
      <span className={`depth-cell-wrap${error ? " is-error" : ""}`}>
        {node}
        <DepthReloadBtn onClick={() => onReload(tickerId)} />
      </span>
    ) : (
      <>{node}</>
    );
  if (view.status === "loading") return <DepthSkeleton />;
  if (view.status === "idle") return <span className="muted">-</span>;
  if (view.status === "error" || !view.item) {
    return wrap(
      <span className="muted" title="Gagal membaca /orderbook Manifest — klik ↻ untuk coba lagi">
        gagal
      </span>,
      true,
    );
  }
  const item = view.item;
  if ((item.bidLevels ?? 0) === 0 && (item.askLevels ?? 0) === 0) {
    return (
      <span className="muted" title="Orderbook on-chain benar-benar kosong (tidak ada order bid/ask)">
        kosong
      </span>
    );
  }
  const quoteRate = item.quoteUsd ?? null;
  if (quoteRate != null && item.bidUsd != null && item.askUsd != null) {
    const usdFmt = (n: number | null | undefined) => (n == null ? "-" : formatUsdPrecise(n * quoteRate));
    return wrap(
      <DepthBar
        bidUsd={item.bidUsd}
        askUsd={item.askUsd}
        title={depthTitle(item, usdFmt)}
      />,
    );
  }
  const unit = item.quoteSymbol ? ` ${item.quoteSymbol}` : "";
  const nativeFmt = (n: number | null | undefined) => formatAmountPrecise(n, "", unit);
  return wrap(
    <DepthBar
      bidUsd={item.bidQuote ?? 0}
      askUsd={item.askQuote ?? 0}
      format={(n) => formatAmountPrecise(n)}
      title={depthTitle(item, nativeFmt)}
    />,
  );
}

/** Ganti bid/ask/spread dari /tickers (bisa telat ~1 menit) dengan best level live dari /orderbook. */
function withLiveBook(market: ManifestMarket, view: DepthView): { market: ManifestMarket; live: boolean } {
  const item = view.status === "ok" ? view.item : null;
  if (!item || (item.bestBid == null && item.bestAsk == null)) return { market, live: false };
  const bid = item.bestBid ?? null;
  const ask = item.bestAsk ?? null;
  const rate = market.quoteUsd;
  return {
    live: true,
    market: {
      ...market,
      bid,
      ask,
      bidUsd: bid != null && rate != null ? bid * rate : null,
      askUsd: ask != null && rate != null ? ask * rate : null,
      spreadPct: calcSpreadPct(bid, ask),
    },
  };
}

function QuotePrice({ market, field }: { market: ManifestMarket; field: "last" | "bid" | "ask" }) {
  const native = market[field];
  const usd = field === "last" ? market.lastUsd : field === "bid" ? market.bidUsd : market.askUsd;
  const convert = !isUsdLikeQuote(market.quoteSymbol, market.quoteUsd) && usd != null;
  if (!convert) return <span className="num">{formatPrice(native)}</span>;
  return (
    <span className="num inline-flex flex-col items-end leading-tight">
      <span>{formatPrice(usd)}</span>
      <span className="text-[10px] font-normal text-muted">
        {formatPrice(native)} {market.quoteSymbol}
      </span>
    </span>
  );
}

function CopyMint({ mint }: { mint: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title={mint}
      className="num inline-flex items-center gap-1 rounded px-1 text-[11px] text-muted hover:bg-panel-2 hover:text-foreground"
      onClick={async (event) => {
        event.stopPropagation();
        try {
          await navigator.clipboard.writeText(mint);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        } catch {
          setCopied(false);
        }
      }}
    >
      <span>{shortMint(mint)}</span>
      <span className="text-[10px]">{copied ? "tersalin" : "salin"}</span>
    </button>
  );
}

type SortKey = "volume" | "symbol" | "markets" | "gap" | "adadi";

function clientFetchError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "AbortError" || name === "TimeoutError" || /abort|timeout/i.test(message)) {
    return "Timeout: API Manifest tidak merespons. Coba lagi.";
  }
  return message || "Gagal memuat data Manifest";
}

export function ManifestPage() {
  const [snapshot, setSnapshot] = useState<ManifestSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [updating, setUpdating] = useState(false);
  const snapshotRef = useRef<ManifestSnapshot | null>(null);
  const pollCountRef = useRef(0);
  const [search, setSearch] = useState("");
  const [minVolInput, setMinVolInput] = useState(String(MANIFEST_DUST_USD));
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "volume", desc: true });
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [syncing, setSyncing] = useState(false);
  const { openOrderBook, orderBookModal } = useManifestOrderBook();
  const { isBlocked, ready: blacklistReady } = useCoinBlacklist();
  const { mode: priceMode } = usePriceMode();
  const [columns, setColumns] = usePersistedState<ManifestColumns>(COLUMNS_KEY, DEFAULT_COLUMNS, parseColumns);
  const [filters, setFilters] = usePersistedState<ManifestFilters>(FILTERS_KEY, { favoritesOnly: false }, parseFilters);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const columnsRef = useRef<HTMLDivElement>(null);
  const [dexLogOpen, setDexLogOpen] = useState(false);
  const [favorites, setFavorites] = useState<Set<string>>(() => new Set());
  const [favBanner, setFavBanner] = useState<string | null>(null);

  const load = useCallback(async (options?: { refreshSol?: boolean; quiet?: boolean }) => {
    const refreshSol = options?.refreshSol === true;
    const hasOk = snapshotRef.current?.ok === true;
    const quiet = options?.quiet === true || (hasOk && !refreshSol);
    if (!quiet) pollCountRef.current = 0;
    if (refreshSol) setSyncing(true);
    else if (!hasOk) setLoading(true);
    else setUpdating(true);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), CLIENT_FETCH_TIMEOUT_MS);
    try {
      const url = refreshSol ? "/api/manifest?refreshSol=1" : "/api/manifest";
      const response = await fetch(url, { cache: "no-store", signal: controller.signal });
      const data = (await response.json()) as ManifestSnapshot;
      if (data.ok || !hasOk) setSnapshot(data);
    } catch (error) {
      if (!hasOk) {
        setSnapshot({
          ok: false,
          error: clientFetchError(error),
          status: null,
          fetchedAt: new Date().toISOString(),
          source: "https://mfx-stats-mainnet.fly.dev/tickers",
        });
      }
    } finally {
      window.clearTimeout(timer);
      if (refreshSol) setSyncing(false);
      setLoading(false);
      setUpdating(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!snapshot?.ok) {
      pollCountRef.current = 0;
      return;
    }
    if (!snapshot.stale && !snapshot.refreshing) {
      pollCountRef.current = 0;
      return;
    }
    if (pollCountRef.current >= MAX_STALE_POLLS) return;
    const id = window.setTimeout(() => {
      pollCountRef.current += 1;
      void load({ quiet: true });
    }, STALE_POLL_MS);
    return () => window.clearTimeout(id);
  }, [snapshot, load]);

  snapshotRef.current = snapshot;

  // ---------- favorit (tabel DB favorites, exchange "manifest", raw_symbol = base mint) ----------
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/favorites", { cache: "no-store" });
        const data = (await res.json()) as { ok?: boolean; items?: Array<{ exchange: string; raw_symbol: string }> };
        if (cancelled || !data.ok || !Array.isArray(data.items)) return;
        setFavorites(new Set(data.items.filter((item) => item.exchange === MANIFEST_EXCHANGE_ID).map((item) => item.raw_symbol)));
      } catch {
        // favorit opsional
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleFavorite = useCallback(async (token: ManifestTokenGroup, nextActive: boolean) => {
    const mint = token.baseMint;
    setFavorites((prev) => {
      const next = new Set(prev);
      if (nextActive) next.add(mint);
      else next.delete(mint);
      return next;
    });
    try {
      const res = await fetch("/api/favorites", {
        method: nextActive ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ exchange: MANIFEST_EXCHANGE_ID, raw_symbol: mint }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || data?.ok === false) throw new Error(data?.error || "Gagal menyimpan favorit");
      setFavBanner(null);
    } catch (error) {
      setFavorites((prev) => {
        const next = new Set(prev);
        if (nextActive) next.delete(mint);
        else next.add(mint);
        return next;
      });
      setFavBanner(`${token.symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, []);

  useEffect(() => {
    if (!columnsOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (columnsRef.current && !columnsRef.current.contains(event.target as Node)) setColumnsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setColumnsOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [columnsOpen]);

  const tokens = useMemo(() => (snapshot && snapshot.ok ? snapshot.tokens : []), [snapshot]);

  const { visibleTokens, hiddenByBlacklist } = useMemo(() => {
    if (!blacklistReady) return { visibleTokens: tokens, hiddenByBlacklist: 0 };
    const out: ManifestTokenGroup[] = [];
    let hidden = 0;
    for (const token of tokens) {
      if (isBlocked(token.symbol, MANIFEST_EXCHANGE_ID)) hidden += 1;
      else out.push(token);
    }
    return { visibleTokens: out, hiddenByBlacklist: hidden };
  }, [tokens, isBlocked, blacklistReady]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const minVolRaw = Number(minVolInput);
    const minVol = Number.isFinite(minVolRaw) && minVolRaw > 0 ? minVolRaw : 0;
    let rows = filters.favoritesOnly
      ? visibleTokens.filter((token) => favorites.has(token.baseMint))
      : visibleTokens.filter((token) => token.volume24hUsd >= minVol || favorites.has(token.baseMint));
    if (q) {
      rows = rows.filter((token) => {
        if (token.symbol.toLowerCase().includes(q)) return true;
        if (token.baseMint.toLowerCase().includes(q)) return true;
        return token.markets.some(
          (market) =>
            market.quoteSymbol.toLowerCase().includes(q) ||
            market.tickerId.toLowerCase().includes(q),
        );
      });
    }
    const sorted = [...rows];
    sorted.sort((a, b) => {
      // Favorit selalu di atas (pin), lalu urutan pilihan.
      const fa = favorites.has(a.baseMint) ? 0 : 1;
      const fb = favorites.has(b.baseMint) ? 0 : 1;
      if (fa !== fb) return fa - fb;
      const dir = sort.desc ? -1 : 1;
      if (sort.key === "symbol") return dir * a.symbol.localeCompare(b.symbol);
      if (sort.key === "markets") return dir * (a.marketCount - b.marketCount);
      if (sort.key === "adadi") {
        const da = a.contractMatches * 1000 + a.symbolMatches;
        const db = b.contractMatches * 1000 + b.symbolMatches;
        if (da !== db) return dir * (da - db);
        return a.symbol.localeCompare(b.symbol);
      }
      if (sort.key === "gap") {
        // Ikuti mode harga global: bidask = gap eksekusi nyata, last = gap harga last.
        const ga = priceMode === "bidask" ? (a.cexGap?.gapPctBidAsk ?? a.cexGap?.gapPct) : a.cexGap?.gapPct;
        const gb = priceMode === "bidask" ? (b.cexGap?.gapPctBidAsk ?? b.cexGap?.gapPct) : b.cexGap?.gapPct;
        if (ga == null && gb == null) return a.symbol.localeCompare(b.symbol);
        if (ga == null) return 1;
        if (gb == null) return -1;
        return dir * (ga - gb);
      }
      const dv = a.volume24hUsd - b.volume24hUsd;
      if (dv !== 0) return dir * dv;
      return a.symbol.localeCompare(b.symbol);
    });
    return sorted;
  }, [visibleTokens, search, minVolInput, sort, favorites, filters.favoritesOnly, priceMode]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / MANIFEST_PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = filtered.slice(safePage * MANIFEST_PAGE_SIZE, (safePage + 1) * MANIFEST_PAGE_SIZE);

  useEffect(() => {
    setPage(0);
  }, [search, minVolInput, sort, filters.favoritesOnly]);

  const allPageOpen = pageRows.length > 0 && pageRows.every((token) => expanded.has(token.baseMint));

  const toggleToken = (mint: string) => {
    setExpanded((prev) => {
      // Mode akordeon: buka satu = tutup yang lain, biar tidak perlu menutup manual satu per satu.
      if (prev.has(mint)) return new Set();
      return new Set([mint]);
    });
  };

  const toggleAllOnPage = () => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (allPageOpen) {
        for (const token of pageRows) next.delete(token.baseMint);
      } else {
        for (const token of pageRows) next.add(token.baseMint);
      }
      return next;
    });
  };

  const depthOn = columns.market.depth || columns.market.bid || columns.market.ask || columns.market.spread;
  const expandedMarketIds = useMemo(
    () =>
      pageRows
        .filter((token) => expanded.has(token.baseMint))
        .flatMap((token) => token.markets.map((market) => market.tickerId)),
    [pageRows, expanded],
  );
  const depthLookup = useManifestDepth(
    expandedMarketIds,
    depthOn && Boolean(snapshot?.ok) && !loading && expandedMarketIds.length > 0,
  );
  const getDepth = depthLookup.get;

  // DEX pools: kontrak Solana = base mint, hanya baris halaman ini; antrian DexPoolsCell (5 paralel, utamakan baris terlihat).
  const dexEnabled = columns.token.dexpools && Boolean(snapshot?.ok);
  const dexSig = pageRows.map((token) => token.baseMint).join(",");
  const dexTargets = useMemo<DexTarget[]>(
    () => pageRows.map((token) => ({ chain: "SOL", contract: token.baseMint, hintUsd: token.priceUsd })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dexSig adalah isi mint halaman
    [dexSig],
  );
  const dexLookup = useDexPools(dexTargets, dexEnabled);

  const toggleSort = (key: SortKey) => {
    setSort((prev) => (prev.key === key ? { key, desc: !prev.desc } : { key, desc: key !== "symbol" }));
  };
  const sortMark = (key: SortKey) => (sort.key === key ? (sort.desc ? "↓" : "↑") : "");

  const ok = snapshot?.ok === true;
  const stats = ok ? snapshot.stats : null;
  const tc = columns.token;
  const colSpan = 2 + TOKEN_COLUMNS.filter((column) => tc[column.id]).length;
  const favCount = useMemo(() => tokens.filter((token) => favorites.has(token.baseMint)).length, [tokens, favorites]);

  return (
    <DexPoolsProvider value={dexLookup}>
    <div className="app-shell flex h-dvh min-h-0 flex-col overflow-hidden bg-background">
      <AppHeader current="manifest">
        <button type="button" onClick={() => void load()} disabled={loading && !ok} className="btn-ghost">
          {loading && !ok ? "Memuat..." : "Muat ulang"}
        </button>
      </AppHeader>

      {snapshot && !snapshot.ok ? (
        <div className="border-b border-border bg-panel px-4 py-3 text-[13px] sm:px-5">
          <p className="font-medium text-foreground">API resmi Manifest sedang down.</p>
          <p className="mt-1 text-muted">
            {snapshot.error}
            {snapshot.status != null ? ` (HTTP ${snapshot.status})` : ""}. Sumber: {snapshot.source}. Belum ada
            snapshot tersimpan, jadi daftar tidak bisa ditampilkan. Coba lagi setelah API pulih.
          </p>
          <button type="button" className="btn-ghost mt-2" onClick={() => void load()} disabled={loading}>
            {loading ? "Memuat..." : "Coba lagi"}
          </button>
        </div>
      ) : null}

      {ok && snapshot.warning ? (
        <div className="border-b border-border bg-panel px-4 py-2 text-[13px] text-muted sm:px-5">{snapshot.warning}</div>
      ) : null}
      {favBanner ? (
        <div className="border-b border-border bg-panel px-4 py-2 text-[13px] text-muted sm:px-5">{favBanner}</div>
      ) : null}

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background p-3 sm:p-4">
        <div className="mb-3 flex flex-wrap items-center gap-2 sm:gap-3">
          <h2 className="text-[15px] font-semibold leading-none">Manifest Trade</h2>
          {ok ? (
            <span
              className={`inline-flex h-6 items-center gap-1 rounded-full border bg-panel-2 px-2 text-[11px] ${
                snapshot.lastError ? "border-warn/60 text-warn" : "border-border text-muted"
              }`}
              title={
                snapshot.lastError
                  ? `Update terakhir gagal: ${snapshot.lastError}${
                      snapshot.lastAttemptAt ? ` (dicoba ${new Date(snapshot.lastAttemptAt).toLocaleTimeString("id-ID")})` : ""
                    }. Data di bawah dari fetch berhasil terakhir.`
                  : "Waktu fetch /tickers resmi Manifest terakhir yang berhasil"
              }
            >
              <RelativeTime prefix="Fetch terakhir: " value={snapshot.fetchedAt} />
              {snapshot.lastError ? <span>· update gagal</span> : null}
            </span>
          ) : null}
          {stats ? (
            <>
              <span className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-panel-2 px-2 text-[11px] text-muted">
                <span className="num font-medium text-foreground">{stats.tokens.toLocaleString("id-ID")}</span>
                token
              </span>
              <span className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-panel-2 px-2 text-[11px] text-muted">
                <span className="num font-medium text-foreground">{stats.keptMarkets.toLocaleString("id-ID")}</span>
                market
              </span>
              {stats.droppedStockMarkets > 0 ? (
                <span className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-panel-2 px-2 text-[11px] text-muted">
                  <span className="num font-medium text-foreground">{stats.droppedStockMarkets.toLocaleString("id-ID")}</span>
                  saham disaring
                </span>
              ) : null}
              {hiddenByBlacklist > 0 ? (
                <span className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-panel-2 px-2 text-[11px] text-muted">
                  <span className="num font-medium text-foreground">{hiddenByBlacklist.toLocaleString("id-ID")}</span>
                  di-blacklist
                </span>
              ) : null}
            </>
          ) : null}
          {ok && snapshot.stale ? (
            <span className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-panel-2 px-2 text-[11px] text-muted">
              Data lama
            </span>
          ) : null}
          {updating || (ok && snapshot.refreshing) ? (
            <span className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-panel-2 px-2 text-[11px] text-muted">
              Lagi update...
            </span>
          ) : null}
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Cari symbol, mint, atau quote..."
            className="w-full min-w-0 rounded-full border border-border bg-panel-2 py-1.5 px-3 text-[13px] text-foreground outline-none placeholder:text-muted focus:border-border-strong sm:w-64"
          />
          <label className="inline-flex items-center gap-1.5 text-[12px] text-muted">
            Min vol
            <input
              type="number"
              min={0}
              step={1}
              inputMode="decimal"
              value={minVolInput}
              onChange={(event) => {
                const value = event.target.value;
                if (value === "") {
                  setMinVolInput("");
                  return;
                }
                const parsed = Number(value);
                if (!Number.isFinite(parsed) || parsed < 0) return;
                setMinVolInput(value);
              }}
              className="h-8 w-[4.5rem] rounded-full border border-border bg-panel-2 px-2 text-[13px] text-foreground outline-none placeholder:text-muted focus:border-border-strong num"
            />
            USD
          </label>
          <button
            type="button"
            className={`btn-ghost inline-flex items-center gap-1 ${filters.favoritesOnly ? "!border-warn/60 text-foreground" : ""}`}
            aria-pressed={filters.favoritesOnly}
            onClick={() => setFilters((prev) => ({ ...prev, favoritesOnly: !prev.favoritesOnly }))}
            title="Tampilkan favorit saja (favorit selalu disematkan di atas)"
          >
            <span style={{ color: filters.favoritesOnly ? "#f5c14a" : undefined }}>★</span>
            Favorit
            <span className="num text-[10px] text-muted">{favCount}</span>
          </button>
          <div className="relative" ref={columnsRef}>
            <button type="button" className="btn-ghost" aria-expanded={columnsOpen} onClick={() => setColumnsOpen((v) => !v)}>
              Kolom
            </button>
            {columnsOpen ? (
              <div className="manifest-col-menu" role="dialog" aria-label="Pilih kolom">
                <p className="muted px-1 pb-1 text-[11px] uppercase tracking-wide">Kolom token</p>
                {TOKEN_COLUMNS.map((column) => (
                  <label key={column.id} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-xs text-foreground hover:bg-hover">
                    <input
                      type="checkbox"
                      className="accent-foreground"
                      checked={columns.token[column.id]}
                      onChange={(event) =>
                        setColumns((prev) => ({ ...prev, token: { ...prev.token, [column.id]: event.target.checked } }))
                      }
                    />
                    {column.label}
                  </label>
                ))}
                <p className="muted mt-2 px-1 pb-1 text-[11px] uppercase tracking-wide">Kolom kontrak market</p>
                {MARKET_COLUMNS.map((column) => (
                  <label key={column.id} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-xs text-foreground hover:bg-hover">
                    <input
                      type="checkbox"
                      className="accent-foreground"
                      checked={columns.market[column.id]}
                      onChange={(event) =>
                        setColumns((prev) => ({ ...prev, market: { ...prev.market, [column.id]: event.target.checked } }))
                      }
                    />
                    {column.label}
                  </label>
                ))}
                <div className="mt-2 flex justify-end">
                  <button type="button" className="btn-ghost !h-6 !px-2 !text-[11px]" onClick={() => setColumns(DEFAULT_COLUMNS)}>
                    Reset
                  </button>
                </div>
              </div>
            ) : null}
          </div>
          <BlacklistPopoverButton exchangeNames={MANIFEST_EXCHANGE_NAMES} />
          <button
            type="button"
            className="btn-ghost"
            disabled={pageRows.length === 0}
            onClick={toggleAllOnPage}
          >
            {allPageOpen ? "Tutup semua" : "Buka semua"}
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={syncing || loading}
            onClick={() => void load({ refreshSol: true })}
          >
            {syncing ? "Menyinkronkan..." : "Sinkron SOL/USD"}
          </button>
          {ok && snapshot.solRate ? (
            <span className="text-[12px] text-muted">
              <span className="num font-medium text-foreground">{formatPrice(snapshot.solRate.price)}</span>
              {" USDT · "}
              {snapshot.solRate.source}
              {" · "}
              <RelativeTime value={snapshot.solRate.fetchedAt} />
            </span>
          ) : ok ? (
            <span className="text-[12px] text-muted">Kurs SOL/USDT belum tersedia</span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Log DEX + Reload DEX: pola sama seperti halaman Tabel (tombol toggle, panel tertutup default). */}
          <DexPoolsLogButtons
            enabled={dexEnabled}
            logOpen={dexLogOpen}
            onToggleLog={() => setDexLogOpen((v) => !v)}
          />
          {depthOn ? (
            <button
              type="button"
              className="btn-ghost depth-reload-btn"
              title="Fetch ulang depth/orderbook market yang sedang terbuka (sekali, tanpa auto-refresh)"
              onClick={() => depthLookup.reloadCurrent()}
            >
              ↻ Reload depth
            </button>
          ) : null}
        </div>
        {/* Toast progres depth: pola sama seperti halaman Tabel (DepthStatusToast). */}
        {depthOn ? <DepthStatusToast progress={depthLookup.progress} /> : null}
        <DexPoolsLogPanel enabled={dexEnabled} open={dexLogOpen} />
        <div className="tickers-scroll min-h-0 flex-1 overflow-auto">
          <table className="tickers-table w-full min-w-[52rem] border-separate border-spacing-0 text-left">
            <thead>
              <tr>
                <th style={{ width: "2rem" }} />
                <th>
                  <button type="button" onClick={() => toggleSort("symbol")} className="inline-flex items-center gap-1">
                    Token <span className="text-[10px] text-foreground">{sortMark("symbol")}</span>
                  </button>
                </th>
                {tc.markets ? (
                  <th>
                    <button type="button" onClick={() => toggleSort("markets")} className="inline-flex items-center gap-1">
                      Market <span className="text-[10px] text-foreground">{sortMark("markets")}</span>
                    </button>
                  </th>
                ) : null}
                {tc.volume ? (
                  <th className="text-right">
                    <button type="button" onClick={() => toggleSort("volume")} className="inline-flex w-full items-center justify-end gap-1">
                      Vol 24j <span className="text-[10px] text-foreground">{sortMark("volume")}</span>
                    </button>
                  </th>
                ) : null}
                {tc.usd ? <th className="text-right">USD</th> : null}
                {tc.spread ? <th className="text-right">Spread</th> : null}
                {tc.gap ? (
                  <th className="text-right">
                    <button type="button" onClick={() => toggleSort("gap")} className="inline-flex w-full items-center justify-end gap-1">
                      Gap CEX <span className="text-[10px] text-foreground">{sortMark("gap")}</span>
                    </button>
                  </th>
                ) : null}
                {tc.adadi ? (
                  <th>
                    <button
                      type="button"
                      onClick={() => toggleSort("adadi")}
                      className="inline-flex items-center gap-1"
                      title="Exchange di DB scanner: hijau = kontrak sama, abu = symbol saja"
                    >
                      Ada di <span className="text-[10px] text-foreground">{sortMark("adadi")}</span>
                    </button>
                  </th>
                ) : null}
                {tc.dexpools ? <th>DEX Pools</th> : null}
              </tr>
            </thead>
            <tbody>
              {loading && !ok ? (
                <tr>
                  <td colSpan={colSpan} className="py-8 text-center text-muted">
                    Memuat data resmi Manifest…
                  </td>
                </tr>
              ) : pageRows.length === 0 ? (
                <tr>
                  <td colSpan={colSpan} className="py-8 text-center text-muted">
                    {ok
                      ? filters.favoritesOnly
                        ? "Belum ada token favorit yang cocok."
                        : "Tidak ada token yang cocok."
                      : snapshot && !snapshot.ok
                        ? "API Manifest sedang down. Tidak ada snapshot cache untuk ditampilkan."
                        : "Tidak ada data."}
                  </td>
                </tr>
              ) : (
                pageRows.map((token) => (
                  <TokenBlock
                    key={token.baseMint}
                    token={token}
                    open={expanded.has(token.baseMint)}
                    onToggle={() => toggleToken(token.baseMint)}
                    getDepth={getDepth}
                    onReloadDepth={depthLookup.reloadOne}
                    onOpenOrderBook={openOrderBook}
                    columns={columns}
                    colSpan={colSpan}
                    favorite={favorites.has(token.baseMint)}
                    onToggleFavorite={(next) => void toggleFavorite(token, next)}
                    priceMode={priceMode}
                  />
                ))
              )}
            </tbody>
          </table>
        </div>

        {filtered.length > 0 ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted">
            <span>
              {safePage * MANIFEST_PAGE_SIZE + 1}–{Math.min(filtered.length, (safePage + 1) * MANIFEST_PAGE_SIZE)} dari{" "}
              {filtered.length.toLocaleString("id-ID")} token
              {tokens.length !== filtered.length ? ` (dari ${tokens.length.toLocaleString("id-ID")} setelah filter saham)` : ""}
            </span>
            <div className="flex items-center gap-2">
              <button type="button" className="btn-ghost" disabled={safePage <= 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
                Sebelumnya
              </button>
              <span>
                {safePage + 1} / {pageCount}
              </span>
              <button
                type="button"
                className="btn-ghost"
                disabled={safePage >= pageCount - 1}
                onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
              >
                Berikutnya
              </button>
            </div>
          </div>
        ) : null}
      </main>
      {orderBookModal}
    </div>
    </DexPoolsProvider>
  );
}

function AdaDiCell({ token }: { token: ManifestTokenGroup }) {
  const total = token.listings.length;
  if (total === 0) return <span className="muted" title="Tidak ada di DB scanner (symbol maupun kontrak)">-</span>;
  const symbolish = token.symbolMatches + token.mismatchMatches;
  const parts = [
    `${token.contractMatches} kontrak sama`,
    `${token.symbolMatches} symbol saja`,
  ];
  if (token.mismatchMatches > 0) parts.push(`${token.mismatchMatches} kontrak beda`);
  return (
    <AlsoOnCell
      count={total}
      peers={token.listings}
      heading={`Ada di ${total} exchange (DB) · ${parts.join(" · ")}`}
      badge={
        <span className="manifest-adadi-badge" title={parts.join(" · ")}>
          {token.contractMatches > 0 ? (
            <span className="manifest-adadi-contract">{token.contractMatches}✓</span>
          ) : null}
          {symbolish > 0 ? (
            <span className="manifest-adadi-symbol">
              {token.contractMatches > 0 ? "+" : ""}
              {symbolish}
            </span>
          ) : null}
          <span className="manifest-adadi-unit">ex</span>
        </span>
      }
    />
  );
}

function TokenBlock({
  token,
  open,
  onToggle,
  getDepth,
  onReloadDepth,
  onOpenOrderBook,
  columns,
  colSpan,
  favorite,
  onToggleFavorite,
  priceMode,
}: {
  token: ManifestTokenGroup;
  open: boolean;
  onToggle: () => void;
  getDepth: (id: string) => DepthView;
  onReloadDepth?: (id: string) => void;
  onOpenOrderBook: (input: { tickerId: string; baseSymbol: string; quoteSymbol: string }) => void;
  columns: ManifestColumns;
  colSpan: number;
  favorite: boolean;
  onToggleFavorite: (next: boolean) => void;
  /** Mode harga global: bidask = gap eksekusi nyata, last = harga last. */
  priceMode: "bidask" | "last";
}) {
  const gap = token.cexGap;
  const spread = bestSpreadPct(token);
  const tc = columns.token;
  const mc = columns.market;
  const { addCoin } = useCoinBlacklist();
  // Sort kolom market: klik header = dari terbesar, klik lagi = terkecil, klik ketiga = balik default (volume).
  const [marketSort, setMarketSort] = useState<{ key: MarketSortKey; desc: boolean } | null>(null);
  const marketSortValue = (market: ManifestMarket, key: MarketSortKey): number | null => {
    switch (key) {
      case "last":
        return market.last;
      case "usd":
        return market.lastUsd;
      case "volume":
        return market.volume24hUsd;
      case "bid":
        return market.bid;
      case "ask":
        return market.ask;
      case "spread":
        return market.spreadPct;
      case "liq":
        return market.liquidityUsd;
      case "depth": {
        const view = getDepth(market.tickerId);
        const item = view.status === "ok" ? view.item : null;
        return item && item.bidUsd != null && item.askUsd != null ? item.bidUsd + item.askUsd : null;
      }
    }
  };
  const sortedMarkets = (() => {
    if (!marketSort) return token.markets;
    const { key, desc } = marketSort;
    return token.markets
      .map((market, index) => ({ market, index, value: marketSortValue(market, key) }))
      .sort((a, b) => {
        if (a.value == null && b.value == null) return a.index - b.index;
        if (a.value == null) return 1;
        if (b.value == null) return -1;
        return desc ? b.value - a.value : a.value - b.value;
      })
      .map((entry) => entry.market);
  })();
  const sortTh = (key: MarketSortKey, label: string, className?: string, title?: string) => {
    const active = marketSort?.key === key;
    return (
      <th className={className}>
        <button
          type="button"
          className="inline-flex items-center gap-0.5"
          title={title ?? `Urutkan dari ${label} (klik lagi untuk balik arah, klik ketiga untuk urutan default volume)`}
          onClick={() =>
            setMarketSort((prev) => {
              if (!prev || prev.key !== key) return { key, desc: true };
              if (prev.desc) return { key, desc: false };
              return null;
            })
          }
        >
          {label}
          <span className="text-[10px] text-foreground">{active ? (marketSort?.desc ? "↓" : "↑") : ""}</span>
        </button>
      </th>
    );
  };
  const dexContracts = useMemo(() => [{ chain: "SOL", contract: token.baseMint }], [token.baseMint]);
  return (
    <>
      <tr
        className={`manifest-token-row cursor-pointer${favorite ? " is-favorite" : ""}`}
        onClick={onToggle}
        aria-expanded={open}
      >
        <td className="w-8 text-center text-[11px] text-muted">
          <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        </td>
        <td className="sticky-coin">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            {/* Bintang + ban + nama token satu grup nowrap: selalu sebaris, tombol di kiri nama. */}
            <span className="inline-flex min-w-0 items-center gap-x-1.5 whitespace-nowrap">
              <FavoriteStar active={favorite} symbol={token.symbol} onToggle={() => onToggleFavorite(!favorite)} />
              <button
                type="button"
                className="compare-bl-btn"
                title={`Blacklist ${token.symbol} (sembunyikan dari halaman ini; kelola lewat tombol Blacklist di atas)`}
                aria-label={`Blacklist ${token.symbol}`}
                onClick={() => addCoin(token.symbol)}
              >
                <BanIcon size={12} />
              </button>
              <span className="truncate text-[13px] font-semibold text-foreground">{token.symbol}</span>
            </span>
            <CopyMint mint={token.baseMint} />
          </div>
        </td>
        {tc.markets ? <td className="num">{token.marketCount}</td> : null}
        {tc.volume ? <td className="num text-right">{formatUsdCompact(token.volume24hUsd)}</td> : null}
        {tc.usd ? <td className="num text-right">{formatUsdPrice(token.priceUsd)}</td> : null}
        {tc.spread ? <td className={`num text-right ${colorClass(spread)}`}>{formatPct(spread)}</td> : null}
        {tc.gap ? (
          <td className="num text-right">
            {gap ? (
              <span
                className={colorClass(Math.abs(priceMode === "bidask" ? (gap.gapPctBidAsk ?? gap.gapPct) : gap.gapPct))}
                title={`Manifest ${formatUsdPrice(gap.manifestPriceUsd)} vs CEX ${formatUsdPrice(gap.cexPriceUsd)} · ${
                  priceMode === "bidask"
                    ? gap.gapPctBidAsk != null
                      ? "gap eksekusi: beli di ask termurah, jual di bid termahal"
                      : "gap eksekusi tidak bisa dihitung (bid/ask kurang), menampilkan gap last"
                    : "gap harga last"
                } · ${
                  gap.matchKind === "contract" ? "kontrak Solana sama (token sama)" : "cocok symbol saja; bisa token yang berbeda"
                }`}
              >
                {(priceMode === "bidask" ? (gap.gapPctBidAsk ?? gap.gapPct) : gap.gapPct) >= 0 ? "+" : ""}
                {formatPct(priceMode === "bidask" ? (gap.gapPctBidAsk ?? gap.gapPct) : gap.gapPct)}
                <span className="ml-1 text-[10px] font-normal text-muted">
                  {gap.spotUrl ? (
                    <a
                      href={gap.spotUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-muted underline-offset-2 hover:text-foreground hover:underline"
                      title={`Buka ${gap.symbol}/${gap.quote} di ${gap.exchange}`}
                      onClick={(event) => event.stopPropagation()}
                    >
                      {gap.exchange}
                    </a>
                  ) : (
                    gap.exchange
                  )}{" "}
                  {gap.quote} {formatUsdPrice(gap.cexPriceUsd)}
                  {gap.matchKind === "contract" ? <span className="up"> ✓</span> : <span> (sym)</span>}
                </span>
              </span>
            ) : (
              <span className="muted">-</span>
            )}
          </td>
        ) : null}
        {tc.adadi ? (
          <td onClick={(event) => event.stopPropagation()}>
            <AdaDiCell token={token} />
          </td>
        ) : null}
        {tc.dexpools ? (
          <td onClick={(event) => event.stopPropagation()}>
            <DexPoolsCell contracts={dexContracts} hintUsd={token.priceUsd} />
          </td>
        ) : null}
      </tr>
      {open ? (
        <tr className="manifest-markets-row">
          <td colSpan={colSpan} className="manifest-markets-cell p-0">
            <div className="manifest-markets-panel px-3 py-2 pl-8">
              <table className="tickers-table w-full min-w-[60rem] border-separate border-spacing-0 text-left">
                <thead>
                  <tr>
                    <th>Kontrak</th>
                    <th>Quote</th>
                    {mc.last ? sortTh("last", "Last", "text-right") : null}
                    {mc.usd ? sortTh("usd", "USD", "text-right") : null}
                    {mc.volume ? sortTh("volume", "Vol 24j", "text-right") : null}
                    {mc.bid ? sortTh("bid", "Bid", "text-right") : null}
                    {mc.ask ? sortTh("ask", "Ask", "text-right") : null}
                    {mc.spread ? sortTh("spread", "Spread", "text-right") : null}
                    {mc.liq ? sortTh("liq", "Liq", "text-right", "liquidity_in_usd dari /tickers resmi (saat ini selalu 0)") : null}
                    {mc.depth
                      ? sortTh(
                          "depth",
                          "Depth",
                          "text-left",
                          "Top 5 level per sisi; hover untuk ±2% dan jumlah level. Tidak di-refresh otomatis — pakai ↻ untuk fetch ulang.",
                        )
                      : null}
                    {mc.orderbook ? <th>Orderbook</th> : null}
                    {mc.trade ? <th /> : null}
                  </tr>
                </thead>
                <tbody>
                  {/* Default: urutan volume 24 jam (stabil). Klik header kolom untuk sort
                      (terbesar → terkecil → balik default); sort Depth memakai data live. */}
                  {sortedMarkets.map((raw) => {
                    const { market, live } = withLiveBook(raw, getDepth(raw.tickerId));
                    const liveTitle = live ? "Live dari /orderbook resmi" : "Dari /tickers resmi (bisa telat ~1 menit)";
                    return (
                      <tr key={market.tickerId}>
                        <td>
                          <span className="num text-[12px] text-muted" title={market.tickerId}>
                            {shortMint(market.tickerId)}
                          </span>
                        </td>
                        <td className="font-medium">{market.quoteSymbol}</td>
                        {mc.last ? (
                          <td className="text-right" title={market.last == null ? "Belum ada trade" : undefined}>
                            <QuotePrice market={market} field="last" />
                          </td>
                        ) : null}
                        {mc.usd ? <td className="num text-right">{formatUsdPrice(market.lastUsd)}</td> : null}
                        {mc.volume ? <td className="num text-right">{formatUsdCompact(market.volume24hUsd)}</td> : null}
                        {mc.bid ? <td className="text-right" title={liveTitle}><QuotePrice market={market} field="bid" /></td> : null}
                        {mc.ask ? <td className="text-right" title={liveTitle}><QuotePrice market={market} field="ask" /></td> : null}
                        {mc.spread ? (
                          <td className={`num text-right ${colorClass(market.spreadPct)}`} title={liveTitle}>
                            {formatPct(market.spreadPct)}
                          </td>
                        ) : null}
                        {mc.liq ? <td className="num text-right">{formatUsdCompact(market.liquidityUsd)}</td> : null}
                        {mc.depth ? (
                          <td>
                            <DepthCell tickerId={market.tickerId} getDepth={getDepth} onReload={onReloadDepth} />
                          </td>
                        ) : null}
                        {mc.orderbook ? (
                          <td>
                            <button
                              type="button"
                              className="btn-ghost !px-2 !py-0.5 !text-[11px]"
                              onClick={(event) => {
                                event.stopPropagation();
                                onOpenOrderBook({
                                  tickerId: market.tickerId,
                                  baseSymbol: market.baseSymbol,
                                  quoteSymbol: market.quoteSymbol,
                                });
                              }}
                            >
                              Orderbook
                            </button>
                          </td>
                        ) : null}
                        {mc.trade ? (
                          <td>
                            <a
                              href={market.tradeUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="text-[12px] text-foreground underline-offset-2 hover:underline"
                              onClick={(event) => event.stopPropagation()}
                            >
                              Trade
                            </a>
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}
