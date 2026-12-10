/** Shared types for the Manifest Trade page (safe to import from client components). */
import type { AlsoOnPeer } from "@/lib/also-on";

export const MANIFEST_TRADE_URL = "https://app.manifest.trade/market";
export const MANIFEST_STATS_BASE = "https://mfx-stats-mainnet.fly.dev";
export const MANIFEST_DUST_USD = 100;
export const MANIFEST_PAGE_SIZE = 35;

/** Quotes that are already ~1 USD, so last/bid/ask need no SOL-style conversion. */
export const USD_LIKE_QUOTES = new Set([
  "USD",
  "USDT",
  "USDC",
  "PYUSD",
  "USDG",
  "USD1",
  "USDV",
  "HYUSD",
  "CASH",
  "JUPUSD",
  "RLUSD",
  "DAI",
  "USDS",
]);

export function isUsdLikeQuote(symbol?: string | null, quoteUsd?: number | null): boolean {
  const value = (symbol ?? "").trim().toUpperCase();
  if (value && USD_LIKE_QUOTES.has(value)) return true;
  if (quoteUsd != null && Number.isFinite(quoteUsd) && quoteUsd >= 0.98 && quoteUsd <= 1.02) return true;
  return false;
}

export type ManifestSolRate = {
  price: number;
  source: string;
  fetchedAt: string;
};

export type ManifestCexGap = {
  symbol: string;
  exchange: string;
  quote: string;
  rawSymbol: string;
  spotUrl: string | null;
  cexPriceUsd: number;
  manifestPriceUsd: number;
  gapPct: number;
  /** Gap eksekusi nyata: beli di ask sisi murah, jual di bid sisi mahal (kedua sisi dalam USD). Null kalau bid/ask salah satu sisi tidak ada. */
  gapPctBidAsk: number | null;
  /** True kalau harga CEX dipasangkan lewat symbol saja (bukan mint/kontrak yang sama). */
  symbolMatchOnly: boolean;
  matchKind: ManifestMatchKind;
};

/**
 * Cara listing CEX dicocokkan dengan base mint Manifest:
 * - contract: exchange mencatat kontrak Solana yang sama persis dengan mint.
 * - symbol: symbol sama, exchange tidak mencatat kontrak Solana (belum pasti token yang sama).
 * - mismatch: symbol sama, tapi kontrak Solana di exchange beda (hampir pasti token lain).
 */
export type ManifestMatchKind = "contract" | "symbol" | "mismatch";

export type ManifestListing = AlsoOnPeer & { matchKind: ManifestMatchKind };

export type ManifestMarket = {
  tickerId: string;
  baseMint: string;
  quoteMint: string;
  baseSymbol: string;
  quoteSymbol: string;
  last: number | null;
  bid: number | null;
  ask: number | null;
  spreadPct: number | null;
  lastUsd: number | null;
  bidUsd: number | null;
  askUsd: number | null;
  quoteUsd: number | null;
  volume24hUsd: number | null;
  liquidityUsd: number | null;
  tradeUrl: string;
};

export type ManifestTokenGroup = {
  baseMint: string;
  symbol: string;
  name: string | null;
  marketCount: number;
  volume24hUsd: number;
  priceUsd: number | null;
  cexGap: ManifestCexGap | null;
  /** Listing di DB scanner (1 per exchange), kontrak dulu lalu symbol. */
  listings: ManifestListing[];
  contractMatches: number;
  symbolMatches: number;
  mismatchMatches: number;
  markets: ManifestMarket[];
};

export type ManifestSnapshotOk = {
  ok: true;
  fetchedAt: string;
  cached: boolean;
  stale: boolean;
  /** True when a background refresh of the official Manifest API is in flight. */
  refreshing: boolean;
  warning: string | null;
  source: string;
  /** Percobaan refresh terakhir ke API Manifest (berhasil atau gagal). */
  lastAttemptAt: string | null;
  /** Error refresh terakhir, null kalau refresh terakhir berhasil. */
  lastError: string | null;
  solRate: ManifestSolRate | null;
  stats: {
    rawMarkets: number;
    keptMarkets: number;
    droppedStockMarkets: number;
    tokens: number;
    stockFilterApplied: boolean;
  };
  tokens: ManifestTokenGroup[];
};

export type ManifestSnapshotErr = {
  ok: false;
  error: string;
  status: number | null;
  fetchedAt: string;
  source: string;
};

export type ManifestSnapshot = ManifestSnapshotOk | ManifestSnapshotErr;

export type ManifestDepthItem = {
  tickerId: string;
  /** Notional 5 level teratas per sisi (tanpa order >50% dari best), USD; null kalau kurs quote tidak diketahui. */
  bidUsd: number | null;
  askUsd: number | null;
  /** Notional yang sama dalam token quote asli (selalu ada kalau orderbook terbaca). */
  bidQuote?: number | null;
  askQuote?: number | null;
  /** Top 5 mentah tanpa buang order harga ekstrem (quote asli). */
  bidRawQuote?: number | null;
  askRawQuote?: number | null;
  /** Notional dalam ±2% dari mid (quote asli). */
  bidBandQuote?: number | null;
  askBandQuote?: number | null;
  bidLevels?: number;
  askLevels?: number;
  /** Best bid/ask live dari /orderbook (lebih baru dari /tickers). */
  bestBid?: number | null;
  bestAsk?: number | null;
  quoteSymbol?: string | null;
  quoteUsd?: number | null;
  ok: boolean;
};

export type ManifestOrderBookLevel = {
  price: number;
  volume: number;
};

export type ManifestOrderBook = {
  tickerId: string;
  bids: ManifestOrderBookLevel[];
  asks: ManifestOrderBookLevel[];
  baseSymbol: string;
  quoteSymbol: string;
  quoteMint: string | null;
  quoteUsd: number | null;
  fetchedAt: string;
};
