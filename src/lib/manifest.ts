/**
 * Official Manifest Trade stats client (server-only).
 *
 * Data source: https://mfx-stats-mainnet.fly.dev only.
 *   GET /tickers   — markets, last, bid/ask, 24h volume
 *   GET /metadata  — marketAddress -> [baseSymbol, quoteSymbol]
 *   GET /asset     — fallback mint -> symbol (used only if /metadata misses a mint)
 *   GET /orderbook?ticker_id=&depth= — bid/ask levels for the depth column
 *
 * This page is exempt from the scanner's USDT/USD-only quote rule: every
 * quote mint is shown. Tokenized stocks are still excluded when metadata
 * is available (see isManifestTokenizedStock).
 */
import fs from "node:fs";
import path from "node:path";
import { midPrice, spreadPct } from "@/lib/calc";
import { getLatestTickers } from "@/lib/db";
import type { AlsoOnPeer } from "@/lib/also-on";
import { shortChainLabel } from "@/lib/contracts";
import { SOL_STABLES } from "@/lib/dex-stable-tokens";
import { getAdapter, hasAdapter } from "@/lib/exchanges/registry";
import { getSpotUrl } from "@/lib/exchanges/spot-urls";
import { CRYPTO_KEEP, EQUITY_TICKERS, isTokenizedStock } from "@/lib/exchanges/stock-filter";
import { ExchangeApiError, fetchJson } from "@/lib/http";
import type {
  ManifestCexGap,
  ManifestDepthItem,
  ManifestListing,
  ManifestMarket,
  ManifestMatchKind,
  ManifestOrderBook,
  ManifestSnapshot,
  ManifestSolRate,
  ManifestTokenGroup,
} from "@/lib/manifest-types";
import { MANIFEST_STATS_BASE, MANIFEST_TRADE_URL } from "@/lib/manifest-types";

export { MANIFEST_STATS_BASE, MANIFEST_TRADE_URL };

const TICKERS_TTL_MS = 60_000;
const TICKERS_STALE_MS = 30 * 60_000;
const METADATA_TTL_MS = 15 * 60_000;
const DEPTH_TTL_MS = 60_000;
const DEPTH_ERROR_TTL_MS = 15_000;
const TICKERS_TIMEOUT_MS = 20_000;
const METADATA_TIMEOUT_MS = 20_000;
const DEPTH_TIMEOUT_MS = 12_000;
const DEPTH_CONCURRENCY = 6;
const DEPTH_MAX_MARKETS = 80;
/**
 * Official /orderbook `depth` = total levels split evenly. 40 => up to 20 bids + 20 asks,
 * so the ±2% band can be measured; the bar itself still uses the top 5 per side.
 */
const DEPTH_LEVELS = 40;
const DEPTH_TOP_LEVELS = 5;
const DEPTH_BAND_PCT = 2;
const DEPTH_OUTLIER_PCT = 50;
/** Official /orderbook depth is total levels split evenly; 40 => 20 bids + 20 asks. */
export const MANIFEST_BOOK_LEVELS = 20;
const BOOK_DEPTH_PARAM = MANIFEST_BOOK_LEVELS * 2;
const BOOK_TIMEOUT_MS = 20_000;

/** Official well-known Solana mints, used as symbol + USD-rate seeds when metadata is thin. */
export const KNOWN_MINTS: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  So11111111111111111111111111111111111111112: "SOL",
};

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const SOL_RATE_TTL_MS = 60_000;
const SOL_RATE_TIMEOUT_MS = 8_000;

/**
 * Manifest tokenized-stock heuristic (this page only).
 *
 * Official /tickers identifies tokens by mint, not by CoinGecko names, so we
 * only see whatever /metadata (or /asset) returns — usually a short symbol,
 * sometimes a longer display string. A market / token group is dropped when:
 *
 * 1. Name or symbol text matches xStock / xStocks, "Ondo Tokenized",
 *    "Backpack Securities", "tokenized/tokenised stock|etf|equity",
 *    or "pre-IPO" equity wrappers.
 * 2. The symbol uses the official xStock / Ondo ticker casing: caps equity
 *    ticker + literal lowercase "x" (AAPLx, BRK.Bx, PT-STRCx) or "on"
 *    (NVDAon, NTESon, Von). All-caps crypto (TRX, ONDO, VON, PT-USX) and
 *    meme names (Onion, baton, Max) are not matched.
 * 3. The symbol/name is a known pre-IPO / private-company wrapper
 *    (OpenAI, Anthropic, Anduril, SpaceX, SK Hynix) that has no x/on suffix.
 * 4. The existing scanner `isTokenizedStock()` matches the resolved symbol
 *    plus those names (NVDAX-style suffix against known equity tickers, and
 *    the shared name regex). Crypto keep-list symbols (ONDO, RENDER, …)
 *    are not dropped by those suffix rules.
 * 5. The symbol itself is a known equity ticker of length >= 3, except
 *    CRYPTO_KEEP and a short conflict list (META is MetaDAO on Solana,
 *    APP/SOLV/ARM also collide with crypto or ambiguous tickers). A short
 *    Manifest-only list covers 2-letter tickers that appear as bare bases
 *    (BA, BE, MU). Other 2-letter equity tickers are left alone (BP looked
 *    like crypto on this venue).
 *
 * If /metadata and /asset are both unavailable we cannot apply this safely
 * (we only have mints), so the snapshot keeps every market and sets
 * `stockFilterApplied: false`.
 */
const NAME_STOCK_RE =
  /\b(x[\s-]?stocks?|ondo\s+tokenized|backpack\s+securities|tokenized\s+(stock|equity|etf|asset)|tokenised\s+(stock|equity|etf|asset)|pre-?ipo)\b/i;

/** Backpack xStocks: equity ticker in caps + literal lowercase "x". */
const XSTOCK_SYMBOL_RE = /^[A-Z][A-Z0-9]{0,4}(?:\.[A-Z])?x$/;
/** Prefixed xStock wrappers such as PT-STRCx. Must not match all-caps PT-USX. */
const PREFIXED_XSTOCK_RE = /^PT-[A-Z][A-Z0-9.]*x$/;
/** Ondo Global Markets: caps ticker + literal lowercase "on". */
const ONDO_SYMBOL_RE = /^[A-Z][A-Z0-9]{0,4}on$/;
/** Pre-IPO / private-company wrappers that do not use the x/on suffix. */
const PRIVATE_STOCK_RE = /openai|anthropic|anduril|spacex|skhynix/i;
/** 2-letter equity tickers seen as bare Manifest bases (3-letter uses EQUITY_TICKERS). */
const MANIFEST_TWO_LETTER_EQUITY = new Set(["BA", "BE", "MU"]);

const SYMBOL_CONFLICT_KEEP = new Set(["META", "APP", "SOLV", "ARM", "NOW", "ALL", "HAS", "NET", "FUN", "GAS", "KEY", "WIN", "ICE", "BOX", "CAT", "LOW"]);

export function isManifestTokenizedStock(input: {
  symbol?: string | null;
  name?: string | null;
  mint?: string | null;
}): boolean {
  const symbol = (input.symbol ?? "").trim();
  const name = (input.name ?? "").trim();
  const blob = `${symbol} ${name}`.trim();
  if (blob && NAME_STOCK_RE.test(blob)) return true;
  if (XSTOCK_SYMBOL_RE.test(symbol) || PREFIXED_XSTOCK_RE.test(symbol) || ONDO_SYMBOL_RE.test(symbol)) {
    return true;
  }
  if (blob && PRIVATE_STOCK_RE.test(blob)) return true;
  if (
    isTokenizedStock({
      base: symbol || input.mint || "",
      names: [name, symbol],
    })
  ) {
    return true;
  }
  const upper = symbol.toUpperCase();
  if (!upper || CRYPTO_KEEP.has(upper) || SYMBOL_CONFLICT_KEEP.has(upper)) return false;
  if (upper.length >= 3 && EQUITY_TICKERS.has(upper)) return true;
  if (MANIFEST_TWO_LETTER_EQUITY.has(upper)) return true;
  return false;
}

type RawTicker = {
  ticker_id?: unknown;
  base_currency?: unknown;
  target_currency?: unknown;
  last_price?: unknown;
  base_volume?: unknown;
  target_volume?: unknown;
  pool_id?: unknown;
  liquidity_in_usd?: unknown;
  trade_url?: unknown;
  bid?: unknown;
  ask?: unknown;
};

export type ParsedTicker = {
  tickerId: string;
  baseMint: string;
  quoteMint: string;
  last: number | null;
  bid: number | null;
  ask: number | null;
  baseVolume: number | null;
  quoteVolume: number | null;
  liquidityUsd: number | null;
};

type CacheBox<T> = { value: T; at: number; ttl: number };

let solRateCache: CacheBox<ManifestSolRate> | null = null;
let tickersCache: CacheBox<ParsedTicker[]> | null = null;
let metadataCache: CacheBox<Map<string, [string, string]>> | null = null;
let lastGoodTickers: CacheBox<ParsedTicker[]> | null = null;
let lastGoodMetadata: CacheBox<Map<string, [string, string]>> | null = null;
let diskSnapshotLoaded = false;
let refreshInFlight: Promise<void> | null = null;
let lastRefreshError: string | null = null;
let lastRefreshAttemptAt: number | null = null;

function manifestSnapshotPath(): string {
  return path.resolve(process.cwd(), "data", "manifest-snapshot.json");
}

const depthCache = new Map<string, CacheBox<ManifestDepthItem>>();
const assetSymbolCache = new Map<string, CacheBox<string | null>>();

function nowMs(): number {
  return Date.now();
}

function readCache<T>(box: CacheBox<T> | null, now = nowMs()): T | null {
  if (!box) return null;
  if (now - box.at >= box.ttl) return null;
  return box.value;
}

function asFinite(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function asPositive(value: unknown): number | null {
  const n = asFinite(value);
  return n != null && n > 0 ? n : null;
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text ? text : null;
}

export function isSolanaAddress(value: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

function parseTickers(data: unknown): ParsedTicker[] {
  if (!Array.isArray(data)) {
    throw new Error("Respons /tickers Manifest bukan array");
  }
  const out: ParsedTicker[] = [];
  for (const row of data as RawTicker[]) {
    const tickerId = asText(row.ticker_id);
    const baseMint = asText(row.base_currency);
    const quoteMint = asText(row.target_currency);
    if (!tickerId || !baseMint || !quoteMint) continue;
    if (!isSolanaAddress(tickerId) || !isSolanaAddress(baseMint) || !isSolanaAddress(quoteMint)) continue;
    out.push({
      tickerId,
      baseMint,
      quoteMint,
      // /tickers sends 0 for "no trade yet" / empty side and liquidity_in_usd is always 0;
      // keep those as null so the UI shows "-" instead of a fake 0 price.
      last: asPositive(row.last_price),
      bid: asPositive(row.bid),
      ask: asPositive(row.ask),
      baseVolume: asFinite(row.base_volume),
      quoteVolume: asFinite(row.target_volume),
      liquidityUsd: asPositive(row.liquidity_in_usd),
    });
  }
  return out;
}

function parseMetadata(data: unknown): Map<string, [string, string]> {
  const map = new Map<string, [string, string]>();
  if (!data || typeof data !== "object") return map;
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (!isSolanaAddress(key)) continue;
    if (Array.isArray(value) && value.length >= 2) {
      const base = asText(value[0]) ?? "";
      const quote = asText(value[1]) ?? "";
      if (base || quote) map.set(key, [base, quote]);
      continue;
    }
    if (value && typeof value === "object") {
      const rec = value as { base?: unknown; quote?: unknown; 0?: unknown; 1?: unknown };
      const base = asText(rec.base) ?? asText(rec[0]) ?? "";
      const quote = asText(rec.quote) ?? asText(rec[1]) ?? "";
      if (base || quote) map.set(key, [base, quote]);
    }
  }
  return map;
}

async function fetchTickersFresh(): Promise<ParsedTicker[]> {
  const { data } = await fetchJson<unknown>(`${MANIFEST_STATS_BASE}/tickers`, {
    timeoutMs: TICKERS_TIMEOUT_MS,
    retries: 0,
  });
  return parseTickers(data);
}

async function fetchMetadataFresh(): Promise<Map<string, [string, string]>> {
  const { data } = await fetchJson<unknown>(`${MANIFEST_STATS_BASE}/metadata`, {
    timeoutMs: METADATA_TIMEOUT_MS,
    retries: 0,
  });
  return parseMetadata(data);
}

type PersistedManifestSnapshot = {
  version: 1;
  fetchedAt: string;
  tickers: ParsedTicker[];
  metadata: Record<string, [string, string]>;
  metadataFetchedAt?: string;
};

function reviveTickers(data: unknown): ParsedTicker[] | null {
  if (!Array.isArray(data) || data.length === 0) return null;
  const out: ParsedTicker[] = [];
  for (const row of data) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Partial<ParsedTicker>;
    const tickerId = asText(rec.tickerId);
    const baseMint = asText(rec.baseMint);
    const quoteMint = asText(rec.quoteMint);
    if (!tickerId || !baseMint || !quoteMint) continue;
    if (!isSolanaAddress(tickerId) || !isSolanaAddress(baseMint) || !isSolanaAddress(quoteMint)) continue;
    out.push({
      tickerId,
      baseMint,
      quoteMint,
      last: asPositive(rec.last),
      bid: asPositive(rec.bid),
      ask: asPositive(rec.ask),
      baseVolume: asFinite(rec.baseVolume),
      quoteVolume: asFinite(rec.quoteVolume),
      liquidityUsd: asPositive(rec.liquidityUsd),
    });
  }
  return out.length > 0 ? out : null;
}

function ensureDiskSnapshotLoaded(): void {
  if (diskSnapshotLoaded) return;
  diskSnapshotLoaded = true;
  if (lastGoodTickers?.value.length) return;
  const file = manifestSnapshotPath();
  try {
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<PersistedManifestSnapshot>;
    if (raw.version !== 1) return;
    const tickers = reviveTickers(raw.tickers);
    const at = raw.fetchedAt ? Date.parse(raw.fetchedAt) : Number.NaN;
    if (!tickers || !Number.isFinite(at)) return;
    lastGoodTickers = { value: tickers, at, ttl: TICKERS_STALE_MS };
    if (raw.metadata && typeof raw.metadata === "object") {
      const metadata = parseMetadata(raw.metadata);
      if (metadata.size > 0) {
        const metaAt = raw.metadataFetchedAt ? Date.parse(raw.metadataFetchedAt) : at;
        lastGoodMetadata = {
          value: metadata,
          at: Number.isFinite(metaAt) ? metaAt : at,
          ttl: TICKERS_STALE_MS,
        };
      }
    }
  } catch (error) {
    console.warn(
      "[manifest] gagal baca data/manifest-snapshot.json:",
      error instanceof Error ? error.message : error,
    );
  }
}

function persistDiskSnapshot(): void {
  if (!lastGoodTickers?.value.length) return;
  const file = manifestSnapshotPath();
  const payload: PersistedManifestSnapshot = {
    version: 1,
    fetchedAt: new Date(lastGoodTickers.at).toISOString(),
    tickers: lastGoodTickers.value,
    metadata: Object.fromEntries(lastGoodMetadata?.value ?? []),
    metadataFetchedAt: lastGoodMetadata ? new Date(lastGoodMetadata.at).toISOString() : undefined,
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, file);
  } catch (error) {
    console.warn(
      "[manifest] gagal tulis data/manifest-snapshot.json:",
      error instanceof Error ? error.message : error,
    );
    try {
      fs.unlinkSync(`${file}.tmp`);
    } catch {
      // ignore leftover tmp
    }
  }
}

async function refreshManifestFromUpstream(): Promise<void> {
  const [tickersResult, metaResult] = await Promise.allSettled([
    fetchTickersFresh(),
    fetchMetadataFresh(),
  ]);
  if (tickersResult.status === "rejected") {
    if (metaResult.status === "fulfilled" && metaResult.value.size > 0) {
      const now = nowMs();
      metadataCache = { value: metaResult.value, at: now, ttl: METADATA_TTL_MS };
      lastGoodMetadata = { value: metaResult.value, at: now, ttl: TICKERS_STALE_MS };
    }
    throw tickersResult.reason;
  }
  const tickers = tickersResult.value;
  if (tickers.length === 0) throw new Error("Respons /tickers Manifest kosong");
  const now = nowMs();
  tickersCache = { value: tickers, at: now, ttl: TICKERS_TTL_MS };
  lastGoodTickers = { value: tickers, at: now, ttl: TICKERS_STALE_MS };

  let metadata = lastGoodMetadata?.value ?? new Map<string, [string, string]>();
  if (metaResult.status === "fulfilled") {
    metadata = metaResult.value;
    metadataCache = { value: metadata, at: now, ttl: METADATA_TTL_MS };
    lastGoodMetadata = { value: metadata, at: now, ttl: TICKERS_STALE_MS };
  }
  if (metadata.size < tickers.length) {
    try {
      metadata = await fillMissingSymbols(tickers, metadata);
      lastGoodMetadata = { value: metadata, at: now, ttl: TICKERS_STALE_MS };
      metadataCache = { value: metadata, at: now, ttl: METADATA_TTL_MS };
    } catch (error) {
      console.warn(
        "[manifest] fillMissingSymbols gagal:",
        error instanceof Error ? error.message : error,
      );
    }
  }
  persistDiskSnapshot();
}

function startManifestRefresh(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  lastRefreshAttemptAt = nowMs();
  const run = refreshManifestFromUpstream()
    .then(() => {
      lastRefreshError = null;
    })
    .catch((error) => {
      lastRefreshError = describeManifestError(error);
      throw error;
    })
    .finally(() => {
      refreshInFlight = null;
    });
  refreshInFlight = run;
  return run;
}

function scheduleManifestRefresh(): boolean {
  void startManifestRefresh().catch((error) => {
    console.warn("[manifest] refresh latar gagal:", lastRefreshError ?? describeManifestError(error));
  });
  return true;
}

function tickersAreFresh(box: CacheBox<ParsedTicker[]> | null, now = nowMs()): box is CacheBox<ParsedTicker[]> {
  return Boolean(box && now - box.at < TICKERS_TTL_MS);
}

async function lookupAssetSymbol(mint: string): Promise<string | null> {
  const hit = readCache(assetSymbolCache.get(mint) ?? null);
  if (hit !== null) return hit;
  try {
    const { data } = await fetchJson<{ asset?: { symbol?: unknown } }>(
      `${MANIFEST_STATS_BASE}/asset?id=${encodeURIComponent(mint)}`,
      { timeoutMs: 8_000, retries: 0 },
    );
    const symbol = asText(data?.asset?.symbol);
    assetSymbolCache.set(mint, { value: symbol, at: nowMs(), ttl: METADATA_TTL_MS });
    return symbol;
  } catch {
    assetSymbolCache.set(mint, { value: null, at: nowMs(), ttl: 5 * 60_000 });
    return null;
  }
}

export async function getManifestTickers(): Promise<{
  tickers: ParsedTicker[];
  cached: boolean;
  stale: boolean;
  warning: string | null;
}> {
  ensureDiskSnapshotLoaded();
  const now = nowMs();
  if (tickersAreFresh(tickersCache, now)) {
    return { tickers: tickersCache.value, cached: true, stale: false, warning: null };
  }
  if (lastGoodTickers?.value.length) {
    const stale = now - lastGoodTickers.at >= TICKERS_TTL_MS;
    if (stale) scheduleManifestRefresh();
    return {
      tickers: lastGoodTickers.value,
      cached: true,
      stale,
      warning: stale && lastRefreshError
        ? `API Manifest gagal (${lastRefreshError}). Menampilkan data cache.`
        : null,
    };
  }
  await startManifestRefresh();
  if (!lastGoodTickers?.value.length) throw new Error("Snapshot Manifest kosong");
  return { tickers: lastGoodTickers.value, cached: false, stale: false, warning: null };
}

export async function getManifestMetadata(): Promise<{
  metadata: Map<string, [string, string]>;
  ok: boolean;
}> {
  ensureDiskSnapshotLoaded();
  const fresh = readCache(metadataCache);
  if (fresh) return { metadata: fresh, ok: true };
  if (lastGoodMetadata && lastGoodMetadata.value.size > 0) {
    if (!tickersAreFresh(tickersCache) && !tickersAreFresh(lastGoodTickers)) {
      scheduleManifestRefresh();
    }
    return { metadata: lastGoodMetadata.value, ok: true };
  }
  try {
    const metadata = await fetchMetadataFresh();
    const box = { value: metadata, at: nowMs(), ttl: METADATA_TTL_MS };
    metadataCache = box;
    lastGoodMetadata = { value: metadata, at: box.at, ttl: TICKERS_STALE_MS };
    return { metadata, ok: true };
  } catch {
    return { metadata: new Map(), ok: false };
  }
}

export function describeManifestError(error: unknown): string {
  if (error instanceof ExchangeApiError) {
    return `HTTP ${error.status ?? "?"} dari ${MANIFEST_STATS_BASE}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export function manifestErrorStatus(error: unknown): number | null {
  if (error instanceof ExchangeApiError && typeof error.status === "number") return error.status;
  return null;
}

function shortFallback(mint: string): string {
  if (mint.length <= 8) return mint;
  return `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

function symbolForMint(
  mint: string,
  metadata: Map<string, [string, string]>,
  side: "base" | "quote",
  tickerId?: string,
): string {
  const known = KNOWN_MINTS[mint];
  if (known) return known;
  if (tickerId) {
    const pair = metadata.get(tickerId);
    if (pair) {
      const symbol = side === "base" ? pair[0] : pair[1];
      if (symbol) return symbol;
    }
  }
  return shortFallback(mint);
}

/**
 * Reference price for one market: last trade, unless the live book is two-sided
 * and the last trade sits outside [bid, ask] (stale print) — then the book mid.
 * Falls back to mid when there was never a trade.
 */
function marketPrice(ticker: ParsedTicker): number | null {
  const mid = midPrice(ticker.bid, ticker.ask);
  const last = ticker.last != null && ticker.last > 0 ? ticker.last : null;
  if (last == null) return mid;
  if (mid != null && ticker.bid != null && ticker.ask != null && (last < ticker.bid || last > ticker.ask)) {
    return mid;
  }
  return last;
}

/**
 * Official SOL/USDT mid from public REST, used to convert SOL-quoted
 * Manifest prices to USDT. Order: Binance bookTicker, Bybit, OKX,
 * scanner DB SOL/USDT, then Manifest SOL/USDC.
 */
export async function getSolUsdRate(options?: {
  refresh?: boolean;
  tickers?: ParsedTicker[];
  allowNetwork?: boolean;
}): Promise<ManifestSolRate | null> {
  const now = nowMs();
  if (!options?.refresh) {
    const hit = readCache(solRateCache, now);
    if (hit) return hit;
    if (options?.allowNetwork === false) return solRateCache?.value ?? null;
  }
  if (options?.allowNetwork === false && !options?.refresh) {
    return solRateCache?.value ?? null;
  }
  const next = await fetchSolUsdRate(options?.tickers);
  if (next) {
    solRateCache = { value: next, at: nowMs(), ttl: SOL_RATE_TTL_MS };
    return next;
  }
  if (solRateCache && now - solRateCache.at < TICKERS_STALE_MS) {
    return solRateCache.value;
  }
  return null;
}

function bookMid(bid: unknown, ask: unknown, last?: unknown): number | null {
  const bidPx = asFinite(bid);
  const askPx = asFinite(ask);
  if (bidPx != null && askPx != null && bidPx > 0 && askPx > 0) return (bidPx + askPx) / 2;
  const lastPx = asFinite(last);
  return lastPx != null && lastPx > 0 ? lastPx : null;
}

async function fetchSolUsdRate(tickers?: ParsedTicker[]): Promise<ManifestSolRate | null> {
  const fromBinance = await fetchBinanceSolUsdt();
  if (fromBinance) return fromBinance;
  const fromBybit = await fetchBybitSolUsdt();
  if (fromBybit) return fromBybit;
  const fromOkx = await fetchOkxSolUsdt();
  if (fromOkx) return fromOkx;
  const fromDb = solRateFromScannerDb();
  if (fromDb) return fromDb;
  return solRateFromManifest(tickers);
}

async function fetchBinanceSolUsdt(): Promise<ManifestSolRate | null> {
  try {
    const { data } = await fetchJson<{ bidPrice?: unknown; askPrice?: unknown }>(
      "https://api.binance.com/api/v3/ticker/bookTicker?symbol=SOLUSDT",
      { timeoutMs: SOL_RATE_TIMEOUT_MS, retries: 0 },
    );
    const price = bookMid(data.bidPrice, data.askPrice);
    if (price == null) return null;
    return { price, source: "Binance SOLUSDT", fetchedAt: new Date().toISOString() };
  } catch (error) {
    console.warn("[manifest] Binance SOLUSDT gagal:", describeManifestError(error));
    return null;
  }
}

async function fetchBybitSolUsdt(): Promise<ManifestSolRate | null> {
  try {
    const { data } = await fetchJson<{
      retCode?: unknown;
      result?: { list?: Array<{ bid1Price?: unknown; ask1Price?: unknown; lastPrice?: unknown }> };
    }>("https://api.bybit.com/v5/market/tickers?category=spot&symbol=SOLUSDT", {
      timeoutMs: SOL_RATE_TIMEOUT_MS,
      retries: 0,
    });
    const row = data.result?.list?.[0];
    const price = row ? bookMid(row.bid1Price, row.ask1Price, row.lastPrice) : null;
    if (price == null) return null;
    return { price, source: "Bybit SOLUSDT", fetchedAt: new Date().toISOString() };
  } catch (error) {
    console.warn("[manifest] Bybit SOLUSDT gagal:", describeManifestError(error));
    return null;
  }
}

async function fetchOkxSolUsdt(): Promise<ManifestSolRate | null> {
  try {
    const { data } = await fetchJson<{
      code?: unknown;
      data?: Array<{ bidPx?: unknown; askPx?: unknown; last?: unknown }>;
    }>("https://www.okx.com/api/v5/market/ticker?instId=SOL-USDT", {
      timeoutMs: SOL_RATE_TIMEOUT_MS,
      retries: 0,
    });
    const row = Array.isArray(data.data) ? data.data[0] : undefined;
    const price = row ? bookMid(row.bidPx, row.askPx, row.last) : null;
    if (price == null) return null;
    return { price, source: "OKX SOL-USDT", fetchedAt: new Date().toISOString() };
  } catch (error) {
    console.warn("[manifest] OKX SOL-USDT gagal:", describeManifestError(error));
    return null;
  }
}

function solRateFromScannerDb(): ManifestSolRate | null {
  try {
    const rows = getLatestTickers();
    let best: { price: number; exchange: string; volume: number; usdt: boolean; quote: string } | null = null;
    for (const row of rows) {
      if ((row.base ?? "").trim().toUpperCase() !== "SOL") continue;
      const quote = (row.quote ?? "").trim().toUpperCase();
      if (quote !== "USDT" && quote !== "USD") continue;
      const price = midPrice(row.bid, row.ask) ?? (row.last != null && row.last > 0 ? row.last : null);
      if (price == null || price <= 0) continue;
      const volume = row.quote_volume_24h ?? 0;
      const usdt = quote === "USDT";
      if (!best || (usdt && !best.usdt) || (usdt === best.usdt && volume > best.volume)) {
        best = { price, exchange: row.exchange, volume, usdt, quote };
      }
    }
    if (!best) return null;
    return {
      price: best.price,
      source: `DB ${best.exchange} SOL/${best.quote}`,
      fetchedAt: new Date().toISOString(),
    };
  } catch (error) {
    console.warn("[manifest] SOL/USDT dari DB gagal:", error instanceof Error ? error.message : error);
    return null;
  }
}

function solRateFromManifest(tickers?: ParsedTicker[]): ManifestSolRate | null {
  const list = tickers ?? readCache(tickersCache) ?? lastGoodTickers?.value ?? [];
  let best: { price: number; volume: number } | null = null;
  for (const ticker of list) {
    const solUsdc = ticker.baseMint === SOL_MINT && ticker.quoteMint === USDC_MINT;
    const usdcSol = ticker.baseMint === USDC_MINT && ticker.quoteMint === SOL_MINT;
    if (!solUsdc && !usdcSol) continue;
    const raw = marketPrice(ticker);
    if (raw == null || raw <= 0) continue;
    const price = solUsdc ? raw : 1 / raw;
    const volume = ticker.quoteVolume ?? ticker.baseVolume ?? 0;
    if (!best || volume > best.volume) best = { price, volume };
  }
  if (!best) return null;
  return {
    price: best.price,
    source: "Manifest SOL/USDC",
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Derive a USD rate for every mint that can be reached from USDC via
 * markets in the same /tickers snapshot (USDT, SOL, and other quotes).
 * USDC is $1, USDT is $1, and an official SOL/USDT mid is preferred when given.
 */
export function buildUsdRates(tickers: ParsedTicker[], solUsd?: number | null): Map<string, number> {
  const rates = new Map<string, number>();
  rates.set(USDC_MINT, 1);
  rates.set(USDT_MINT, 1);
  // Official Solana USD stablecoin mints (PYUSD, USDG, USD1, USDS, CASH, JupUSD, FDUSD) = $1,
  // instead of deriving them from whatever thin Manifest market lists them first.
  for (const stable of SOL_STABLES) rates.set(stable.address, 1);
  if (solUsd != null && solUsd > 0) rates.set(SOL_MINT, solUsd);
  // Most-traded markets first so a mint's USD rate comes from its deepest route, not a dust pair.
  const edges = tickers
    .map((ticker) => ({ ticker, price: marketPrice(ticker) }))
    .filter((row): row is { ticker: ParsedTicker; price: number } => row.price != null && row.price > 0)
    .sort((a, b) => (b.ticker.quoteVolume ?? 0) - (a.ticker.quoteVolume ?? 0));

  for (let pass = 0; pass < 5; pass += 1) {
    let added = 0;
    for (const { ticker, price } of edges) {
      const quoteUsd = rates.get(ticker.quoteMint);
      const baseUsd = rates.get(ticker.baseMint);
      if (quoteUsd != null && !rates.has(ticker.baseMint)) {
        rates.set(ticker.baseMint, price * quoteUsd);
        added += 1;
      } else if (baseUsd != null && !rates.has(ticker.quoteMint) && price > 0) {
        rates.set(ticker.quoteMint, baseUsd / price);
        added += 1;
      }
    }
    if (added === 0) break;
  }
  return rates;
}

function volumeUsd(ticker: ParsedTicker, quoteUsd: number | undefined, lastUsd: number | null): number | null {
  if (quoteUsd != null && ticker.quoteVolume != null && ticker.quoteVolume >= 0) {
    return ticker.quoteVolume * quoteUsd;
  }
  if (lastUsd != null && ticker.baseVolume != null && ticker.baseVolume >= 0) {
    return ticker.baseVolume * lastUsd;
  }
  return null;
}

type DbRow = ReturnType<typeof getLatestTickers>[number];

type ListingIndex = {
  bySymbol: Map<string, DbRow[]>;
  byMint: Map<string, DbRow[]>;
  names: Map<string, string>;
};

function exchangeDisplayName(id: string, names: Map<string, string>): string {
  const hit = names.get(id);
  if (hit) return hit;
  let name = id;
  try {
    if (hasAdapter(id)) name = getAdapter(id).name || id;
  } catch {
    name = id;
  }
  names.set(id, name);
  return name;
}

function solContractsOf(row: DbRow): string[] {
  const out: string[] = [];
  for (const item of row.contracts ?? []) {
    const addr = (item.contract ?? "").trim();
    if (!addr || !isSolanaAddress(addr)) continue;
    if (shortChainLabel(item.chain ?? "") !== "SOL") continue;
    out.push(addr);
  }
  return out;
}

/**
 * Index of the scanner DB (same rows as the main table): by base symbol and by
 * Solana contract (exact mint, case-sensitive). Only USDT/USD quotes (DB rule) and,
 * when ENABLED_EXCHANGES is set, only enabled exchanges.
 */
function buildListingIndex(): ListingIndex {
  const index: ListingIndex = { bySymbol: new Map(), byMint: new Map(), names: new Map() };
  let rows: DbRow[] = [];
  try {
    rows = getLatestTickers();
  } catch (error) {
    console.warn("[manifest] gagal baca ticker CEX dari DB:", error instanceof Error ? error.message : error);
    return index;
  }
  const enabledRaw = process.env.ENABLED_EXCHANGES?.trim();
  const enabled = enabledRaw
    ? new Set(enabledRaw.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean))
    : null;
  for (const row of rows) {
    if (enabled && !enabled.has(row.exchange.toLowerCase())) continue;
    const quote = (row.quote ?? "").trim().toUpperCase();
    if (quote !== "USDT" && quote !== "USD") continue;
    const symbol = (row.base ?? "").trim().toUpperCase();
    if (symbol) {
      const list = index.bySymbol.get(symbol);
      if (list) list.push(row);
      else index.bySymbol.set(symbol, [row]);
    }
    for (const mint of solContractsOf(row)) {
      const list = index.byMint.get(mint);
      if (list) {
        if (!list.includes(row)) list.push(row);
      } else index.byMint.set(mint, [row]);
    }
  }
  return index;
}

function dbRowPrice(row: DbRow): number | null {
  const price = midPrice(row.bid, row.ask) ?? (row.last != null && row.last > 0 ? row.last : null);
  return price != null && price > 0 ? price : null;
}

function preferRow(a: DbRow, b: DbRow): DbRow {
  const qa = (a.quote ?? "").toUpperCase() === "USDT" ? 0 : 1;
  const qb = (b.quote ?? "").toUpperCase() === "USDT" ? 0 : 1;
  if (qa !== qb) return qa < qb ? a : b;
  return (b.quote_volume_24h ?? 0) > (a.quote_volume_24h ?? 0) ? b : a;
}

const MATCH_RANK: Record<ManifestMatchKind, number> = { contract: 0, symbol: 1, mismatch: 2 };

/** 1 listing per exchange: contract match first, then same symbol (marked symbol / mismatch). */
function listingsForToken(
  index: ListingIndex,
  baseMint: string,
  symbol: string,
  priceUsd: number | null,
): ManifestListing[] {
  const picked = new Map<string, { row: DbRow; kind: ManifestMatchKind }>();
  for (const row of index.byMint.get(baseMint) ?? []) {
    const current = picked.get(row.exchange);
    picked.set(row.exchange, { row: current ? preferRow(current.row, row) : row, kind: "contract" });
  }
  const sym = symbol.trim().toUpperCase();
  if (sym) {
    for (const row of index.bySymbol.get(sym) ?? []) {
      const current = picked.get(row.exchange);
      if (current?.kind === "contract") continue;
      const sol = solContractsOf(row);
      const kind: ManifestMatchKind = sol.length > 0 && !sol.includes(baseMint) ? "mismatch" : "symbol";
      if (!current || MATCH_RANK[kind] < MATCH_RANK[current.kind]) {
        picked.set(row.exchange, { row, kind });
      } else if (MATCH_RANK[kind] === MATCH_RANK[current.kind]) {
        picked.set(row.exchange, { row: preferRow(current.row, row), kind });
      }
    }
  }
  const out: ManifestListing[] = [];
  for (const [exchange, { row, kind }] of picked) {
    const last = dbRowPrice(row);
    const peer: AlsoOnPeer = {
      exchange,
      exchangeName: exchangeDisplayName(exchange, index.names),
      rawSymbol: row.raw_symbol,
      base: row.base,
      quote: row.quote,
      last: row.last,
      bid: row.bid,
      ask: row.ask,
      change24hPct: row.change_24h_pct,
      spreadPct: row.spread_pct,
      quoteVolume24h: row.quote_volume_24h,
      depositEnabled: row.deposit_enabled,
      withdrawEnabled: row.withdraw_enabled,
      chainstatusRaw: row.chainstatus_raw ?? null,
      // Spot links only need contracts for binance-alpha; keep the payload small otherwise.
      contracts: exchange === "binance-alpha" ? row.contracts ?? null : null,
      gapPct: priceUsd != null && priceUsd > 0 && last != null ? ((last - priceUsd) / priceUsd) * 100 : null,
      matchKind: kind,
    };
    out.push(peer as ManifestListing);
  }
  out.sort((a, b) => {
    const rank = MATCH_RANK[a.matchKind] - MATCH_RANK[b.matchKind];
    if (rank !== 0) return rank;
    return (b.quoteVolume24h ?? 0) - (a.quoteVolume24h ?? 0);
  });
  return out;
}

function dbPeerPrice(peer: AlsoOnPeer): number | null {
  const price = midPrice(peer.bid, peer.ask) ?? (peer.last != null && peer.last > 0 ? peer.last : null);
  return price != null && price > 0 ? price : null;
}

function pickTokenPriceUsd(markets: ManifestMarket[]): number | null {
  const usdc = markets
    .filter((market) => market.quoteMint === USDC_MINT && market.lastUsd != null && market.lastUsd > 0)
    .sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0));
  if (usdc[0]?.lastUsd) return usdc[0].lastUsd;
  const any = [...markets]
    .filter((market) => market.lastUsd != null && market.lastUsd > 0)
    .sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0));
  return any[0]?.lastUsd ?? null;
}

export function buildManifestGroups(
  tickers: ParsedTicker[],
  metadata: Map<string, [string, string]>,
  stockFilterApplied: boolean,
  solUsd?: number | null,
): { tokens: ManifestTokenGroup[]; keptMarkets: number; droppedStockMarkets: number } {
  const rates = buildUsdRates(tickers, solUsd);
  const listingIndex = buildListingIndex();
  const mintSymbols = new Map<string, string>();

  for (const ticker of tickers) {
    const pair = metadata.get(ticker.tickerId);
    if (pair?.[0] && !mintSymbols.has(ticker.baseMint)) mintSymbols.set(ticker.baseMint, pair[0]);
    if (pair?.[1] && !mintSymbols.has(ticker.quoteMint)) mintSymbols.set(ticker.quoteMint, pair[1]);
  }
  for (const [mint, symbol] of Object.entries(KNOWN_MINTS)) {
    if (!mintSymbols.has(mint)) mintSymbols.set(mint, symbol);
  }

  let droppedStockMarkets = 0;
  const byBase = new Map<string, ManifestMarket[]>();

  for (const ticker of tickers) {
    const baseSymbol = mintSymbols.get(ticker.baseMint) ?? symbolForMint(ticker.baseMint, metadata, "base", ticker.tickerId);
    const quoteSymbol = mintSymbols.get(ticker.quoteMint) ?? symbolForMint(ticker.quoteMint, metadata, "quote", ticker.tickerId);
    if (stockFilterApplied) {
      const baseStock = isManifestTokenizedStock({ symbol: baseSymbol, name: baseSymbol, mint: ticker.baseMint });
      const quoteStock = isManifestTokenizedStock({ symbol: quoteSymbol, name: quoteSymbol, mint: ticker.quoteMint });
      if (baseStock || quoteStock) {
        droppedStockMarkets += 1;
        continue;
      }
    }
    const quoteUsd = rates.get(ticker.quoteMint) ?? null;
    const last = marketPrice(ticker);
    const lastUsd = last != null && quoteUsd != null ? last * quoteUsd : null;
    const bidUsd = ticker.bid != null && ticker.bid > 0 && quoteUsd != null ? ticker.bid * quoteUsd : null;
    const askUsd = ticker.ask != null && ticker.ask > 0 && quoteUsd != null ? ticker.ask * quoteUsd : null;
    const market: ManifestMarket = {
      tickerId: ticker.tickerId,
      baseMint: ticker.baseMint,
      quoteMint: ticker.quoteMint,
      baseSymbol,
      quoteSymbol,
      last: ticker.last,
      bid: ticker.bid,
      ask: ticker.ask,
      spreadPct: spreadPct(ticker.bid, ticker.ask),
      lastUsd,
      bidUsd,
      askUsd,
      quoteUsd,
      volume24hUsd: volumeUsd(ticker, quoteUsd ?? undefined, lastUsd),
      liquidityUsd: ticker.liquidityUsd,
      tradeUrl: `${MANIFEST_TRADE_URL}/${ticker.tickerId}`,
    };
    const list = byBase.get(ticker.baseMint) ?? [];
    list.push(market);
    byBase.set(ticker.baseMint, list);
  }

  const tokens: ManifestTokenGroup[] = [];
  for (const [baseMint, markets] of byBase) {
    markets.sort((a, b) => (b.volume24hUsd ?? -1) - (a.volume24hUsd ?? -1));
    const symbol = markets[0]?.baseSymbol ?? shortFallback(baseMint);
    const volume24hUsd = markets.reduce((sum, market) => sum + (market.volume24hUsd ?? 0), 0);
    const priceUsd = pickTokenPriceUsd(markets);
    const listings = listingsForToken(listingIndex, baseMint, symbol, priceUsd);
    let cexGap: ManifestCexGap | null = null;
    // Gap CEX: contract match first (same mint), else a symbol-only match; never a known mismatch.
    const ref =
      listings.find((item) => item.matchKind === "contract" && dbPeerPrice(item) != null) ??
      listings.find((item) => item.matchKind === "symbol" && dbPeerPrice(item) != null) ??
      null;
    const refPrice = ref ? dbPeerPrice(ref) : null;
    if (priceUsd != null && priceUsd > 0 && ref && refPrice != null) {
      // Gap eksekusi nyata (bid/ask): beli di ask termurah, jual di bid termahal, kedua sisi USD.
      // CEX: bid/ask listing dari DB; Manifest: bid/ask USD market terpilih (fallback market mana pun yang punya).
      const cexBidUsd = ref.bid != null && ref.bid > 0 ? ref.bid : null;
      const cexAskUsd = ref.ask != null && ref.ask > 0 ? ref.ask : null;
      const mfxBook = markets.find((m) => m.bidUsd != null && m.askUsd != null && m.bidUsd > 0 && m.askUsd > 0);
      const buyAskUsd = cexAskUsd != null && mfxBook?.askUsd != null ? Math.min(cexAskUsd, mfxBook.askUsd) : null;
      const sellBidUsd = cexBidUsd != null && mfxBook?.bidUsd != null ? Math.max(cexBidUsd, mfxBook.bidUsd) : null;
      const gapPctBidAsk =
        buyAskUsd != null && buyAskUsd > 0 && sellBidUsd != null
          ? ((sellBidUsd - buyAskUsd) / buyAskUsd) * 100
          : null;
      cexGap = {
        symbol: symbol.trim().toUpperCase(),
        exchange: ref.exchange,
        quote: ref.quote,
        rawSymbol: ref.rawSymbol,
        spotUrl: getSpotUrl(ref.exchange, ref.base, ref.quote, ref.rawSymbol, ref.contracts),
        cexPriceUsd: refPrice,
        manifestPriceUsd: priceUsd,
        gapPct: ((priceUsd - refPrice) / refPrice) * 100,
        gapPctBidAsk,
        symbolMatchOnly: ref.matchKind !== "contract",
        matchKind: ref.matchKind,
      };
    }
    tokens.push({
      baseMint,
      symbol,
      name: null,
      marketCount: markets.length,
      volume24hUsd,
      priceUsd,
      cexGap,
      listings,
      contractMatches: listings.filter((item) => item.matchKind === "contract").length,
      symbolMatches: listings.filter((item) => item.matchKind === "symbol").length,
      mismatchMatches: listings.filter((item) => item.matchKind === "mismatch").length,
      markets,
    });
  }

  tokens.sort((a, b) => b.volume24hUsd - a.volume24hUsd);
  return { tokens, keptMarkets: tokens.reduce((sum, token) => sum + token.marketCount, 0), droppedStockMarkets };
}

export async function loadManifestSnapshot(options?: { refreshSol?: boolean }): Promise<ManifestSnapshot> {
  const source = `${MANIFEST_STATS_BASE}/tickers`;
  try {
    const [{ tickers, cached, stale, warning }, meta] = await Promise.all([
      getManifestTickers(),
      getManifestMetadata(),
    ]);
    const metadata = meta.metadata;
    const stockFilterApplied = meta.ok && metadata.size > 0;
    const hadFreshTickers = tickersAreFresh(tickersCache) || tickersAreFresh(lastGoodTickers);
    const solRate = await getSolUsdRate({
      refresh: options?.refreshSol === true,
      tickers,
      allowNetwork: options?.refreshSol === true || !cached,
    });
    const { tokens, keptMarkets, droppedStockMarkets } = buildManifestGroups(
      tickers,
      metadata,
      stockFilterApplied,
      solRate?.price,
    );
    const warnings: string[] = [];
    if (warning) warnings.push(warning);
    if (!stockFilterApplied) {
      warnings.push("Metadata symbol Manifest tidak tersedia, filter token saham dilewati.");
    }
    const fetchedAt = lastGoodTickers
      ? new Date(lastGoodTickers.at).toISOString()
      : new Date().toISOString();
    return {
      ok: true,
      fetchedAt,
      cached,
      stale,
      refreshing: Boolean(refreshInFlight) || Boolean(stale && !hadFreshTickers),
      warning: warnings.length ? warnings.join(" ") : null,
      source,
      lastAttemptAt: lastRefreshAttemptAt != null ? new Date(lastRefreshAttemptAt).toISOString() : null,
      lastError: lastRefreshError,
      solRate,
      stats: {
        rawMarkets: tickers.length,
        keptMarkets,
        droppedStockMarkets,
        tokens: tokens.length,
        stockFilterApplied,
      },
      tokens,
    };
  } catch (error) {
    return {
      ok: false,
      error: describeManifestError(error),
      status: manifestErrorStatus(error),
      fetchedAt: new Date().toISOString(),
      source,
    };
  }
}

type OrderbookResponse = {
  ticker_id?: unknown;
  bids?: unknown;
  asks?: unknown;
};

function parseOrderbookLevels(levels: unknown, side: "bid" | "ask"): Array<{ price: number; volume: number }> {
  if (!Array.isArray(levels)) return [];
  const parsed: Array<{ price: number; volume: number }> = [];
  for (const level of levels) {
    let price: number | null = null;
    let volume: number | null = null;
    if (Array.isArray(level) && level.length >= 2) {
      price = asFinite(level[0]);
      volume = asFinite(level[1]);
    } else if (level && typeof level === "object") {
      const rec = level as { price?: unknown; volume?: unknown; size?: unknown };
      price = asFinite(rec.price);
      volume = asFinite(rec.volume) ?? asFinite(rec.size);
    }
    if (price != null && volume != null && price > 0 && volume > 0) {
      parsed.push({ price, volume });
    }
  }
  parsed.sort((a, b) => (side === "bid" ? b.price - a.price : a.price - b.price));
  return parsed;
}

type DepthQuote = { usd: number | null; symbol: string | null };

/**
 * Depth from the official /orderbook (levels are already human units: price = quote per
 * base, volume = base tokens; verified against on-chain Manifest market accounts via the
 * official SDK). Top 5 per side for the bar (same as the main table) plus a ±2% band.
 * An empty side is 0, not "unknown"; USD is null only when the quote has no USD rate,
 * and the native-quote notional is always returned so a small book never shows blank.
 */
async function fetchOneOrderbook(tickerId: string, quote: DepthQuote): Promise<ManifestDepthItem> {
  const { data } = await fetchJson<OrderbookResponse>(
    `${MANIFEST_STATS_BASE}/orderbook?ticker_id=${encodeURIComponent(tickerId)}&depth=${DEPTH_LEVELS}`,
    { timeoutMs: DEPTH_TIMEOUT_MS, retries: 1 },
  );
  if (!data || typeof data !== "object" || (!Array.isArray(data.bids) && !Array.isArray(data.asks))) {
    throw new Error("Respons /orderbook Manifest tidak valid");
  }
  const bids = parseOrderbookLevels(data.bids, "bid");
  const asks = parseOrderbookLevels(data.asks, "ask");
  const sum = (levels: Array<{ price: number; volume: number }>) =>
    levels.reduce((total, level) => total + level.price * level.volume, 0);
  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  // Top 5 per side, ignoring joke orders priced >50% away from that side's best level
  // (e.g. an ask at 10,000,000 USDC would otherwise show as "$2M depth").
  const bidRawQuote = sum(bids.slice(0, DEPTH_TOP_LEVELS));
  const askRawQuote = sum(asks.slice(0, DEPTH_TOP_LEVELS));
  const bidQuote = sum(
    bids.slice(0, DEPTH_TOP_LEVELS).filter((level) => bestBid != null && level.price >= bestBid * (1 - DEPTH_OUTLIER_PCT / 100)),
  );
  const askQuote = sum(
    asks.slice(0, DEPTH_TOP_LEVELS).filter((level) => bestAsk != null && level.price <= bestAsk * (1 + DEPTH_OUTLIER_PCT / 100)),
  );
  const mid = bestBid != null && bestAsk != null ? (bestBid + bestAsk) / 2 : bestBid ?? bestAsk;
  let bidBandQuote: number | null = null;
  let askBandQuote: number | null = null;
  if (mid != null && mid > 0) {
    const lo = mid * (1 - DEPTH_BAND_PCT / 100);
    const hi = mid * (1 + DEPTH_BAND_PCT / 100);
    bidBandQuote = sum(bids.filter((level) => level.price >= lo));
    askBandQuote = sum(asks.filter((level) => level.price <= hi));
  }
  const rate = quote.usd ?? null;
  return {
    tickerId,
    bidUsd: rate != null ? bidQuote * rate : null,
    askUsd: rate != null ? askQuote * rate : null,
    bidQuote,
    askQuote,
    bidRawQuote,
    askRawQuote,
    bidBandQuote,
    askBandQuote,
    bidLevels: bids.length,
    askLevels: asks.length,
    bestBid,
    bestAsk,
    quoteSymbol: quote.symbol,
    quoteUsd: rate,
    ok: true,
  };
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  const pending = [...items];
  const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
    while (pending.length) {
      const item = pending.shift();
      if (item === undefined) return;
      await worker(item);
    }
  });
  await Promise.all(workers);
}


export async function fetchManifestOrderBook(tickerId: string): Promise<ManifestOrderBook> {
  const id = tickerId.trim();
  if (!isSolanaAddress(id)) {
    throw new Error("ticker_id Manifest tidak valid");
  }

  let quoteMint: string | null = null;
  let quoteUsd: number | null = null;
  let baseSymbol = shortFallback(id);
  let quoteSymbol = "QUOTE";
  try {
    const [{ tickers }, meta] = await Promise.all([getManifestTickers(), getManifestMetadata()]);
    const solRate = await getSolUsdRate({ tickers });
    const rates = buildUsdRates(tickers, solRate?.price);
    const ticker = tickers.find((row) => row.tickerId === id);
    if (ticker) {
      quoteMint = ticker.quoteMint;
      quoteUsd = rates.get(ticker.quoteMint) ?? null;
      baseSymbol = symbolForMint(ticker.baseMint, meta.metadata, "base", id);
      quoteSymbol = symbolForMint(ticker.quoteMint, meta.metadata, "quote", id);
    }
  } catch (error) {
    console.warn("[manifest] orderbook tanpa metadata/rate:", describeManifestError(error));
  }

  const { data } = await fetchJson<OrderbookResponse>(
    `${MANIFEST_STATS_BASE}/orderbook?ticker_id=${encodeURIComponent(id)}&depth=${BOOK_DEPTH_PARAM}`,
    { timeoutMs: BOOK_TIMEOUT_MS, retries: 0 },
  );

  return {
    tickerId: id,
    bids: parseOrderbookLevels(data?.bids, "bid").slice(0, MANIFEST_BOOK_LEVELS),
    asks: parseOrderbookLevels(data?.asks, "ask").slice(0, MANIFEST_BOOK_LEVELS),
    baseSymbol,
    quoteSymbol,
    quoteMint,
    quoteUsd,
    fetchedAt: new Date().toISOString(),
  };
}

export async function fetchManifestDepth(tickerIds: string[]): Promise<ManifestDepthItem[]> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of tickerIds) {
    const id = raw.trim();
    if (!isSolanaAddress(id) || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
    if (unique.length >= DEPTH_MAX_MARKETS) break;
  }

  const now = nowMs();
  const items: ManifestDepthItem[] = [];
  const needed: string[] = [];
  for (const id of unique) {
    const hit = readCache(depthCache.get(id) ?? null, now);
    if (hit) items.push(hit);
    else needed.push(id);
  }
  if (needed.length === 0) return items;

  let rates = new Map<string, number>();
  const quoteByMarket = new Map<string, { mint: string; symbol: string }>();
  try {
    const [{ tickers }, meta] = await Promise.all([getManifestTickers(), getManifestMetadata()]);
    const solRate = await getSolUsdRate({ tickers });
    rates = buildUsdRates(tickers, solRate?.price);
    for (const ticker of tickers) {
      quoteByMarket.set(ticker.tickerId, {
        mint: ticker.quoteMint,
        symbol: symbolForMint(ticker.quoteMint, meta.metadata, "quote", ticker.tickerId),
      });
    }
  } catch (error) {
    console.warn("[manifest] depth tanpa rate USD:", describeManifestError(error));
  }

  await runPool(needed, DEPTH_CONCURRENCY, async (tickerId) => {
    try {
      const quote = quoteByMarket.get(tickerId);
      const result = await fetchOneOrderbook(tickerId, {
        usd: quote ? rates.get(quote.mint) ?? null : null,
        symbol: quote?.symbol ?? null,
      });
      depthCache.set(tickerId, { value: result, at: nowMs(), ttl: DEPTH_TTL_MS });
      items.push(result);
    } catch {
      const result: ManifestDepthItem = { tickerId, bidUsd: null, askUsd: null, ok: false };
      depthCache.set(tickerId, { value: result, at: nowMs(), ttl: DEPTH_ERROR_TTL_MS });
      items.push(result);
    }
  });

  const order = new Map(unique.map((id, index) => [id, index]));
  items.sort((a, b) => (order.get(a.tickerId) ?? 0) - (order.get(b.tickerId) ?? 0));
  return items;
}

/** Optional: fill missing symbols via /asset for a small number of unknown base mints. */
export async function fillMissingSymbols(
  tickers: ParsedTicker[],
  metadata: Map<string, [string, string]>,
  limit = 20,
): Promise<Map<string, [string, string]>> {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const ticker of tickers) {
    if (metadata.has(ticker.tickerId)) continue;
    if (KNOWN_MINTS[ticker.baseMint]) continue;
    if (seen.has(ticker.baseMint)) continue;
    seen.add(ticker.baseMint);
    missing.push(ticker.baseMint);
    if (missing.length >= limit) break;
  }
  if (missing.length === 0) return metadata;
  const next = new Map(metadata);
  const results = await Promise.all(missing.map(async (mint) => [mint, await lookupAssetSymbol(mint)] as const));
  for (const ticker of tickers) {
    const symbol = results.find((row) => row[0] === ticker.baseMint)?.[1];
    if (!symbol) continue;
    if (!next.has(ticker.tickerId)) {
      const quote = KNOWN_MINTS[ticker.quoteMint] ?? shortFallback(ticker.quoteMint);
      next.set(ticker.tickerId, [symbol, quote]);
    }
  }
  return next;
}
