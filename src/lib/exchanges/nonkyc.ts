/**
 * Adapter NonKYC — REST spot publik resmi (tanpa API key).
 * Dokumentasi: https://api.nonkyc.io/ (host API: https://api.nonkyc.io)
 *
 * Ticker massal: GET /api/v2/tickers — gaya CoinGecko: ticker_id "IMX_USDT",
 *   base_currency, target_currency, last_price, bid, ask, high, low,
 *   base_volume, target_volume, change_percent ("+0.88" — string bertanda, sudah persen).
 *   Bid/ask sudah ada di ticker (tanpa enrich); ukuran top-of-book tidak tersedia -> null.
 * Markets: GET /api/v2/markets (id, base, quote, type spot, market_url, active).
 * Depth: GET /api/v2/market/orderbook?symbol=IMX_USDT — bids/asks [{price, quantity}].
 * Depo/WD: GET /api/v2/asset/getlist — PUBLIK (docs api.nonkyc.io, SDK resmi):
 *   depositActive/withdrawalActive/withdrawFee/isMaintenance per koin (level koin,
 *   bukan per chain; NonKYC pakai asset child per network tapi getlist cukup level ini).
 *   Bonus: isActive/isDelisting untuk status market.
 * Quote diambil USDT/USD saja (BTC/USDC/XMR dll dilewati).
 */

import { withDerivedFields } from "../calc";
import { fetchJson } from "../http";
import { createRateLimiter } from "../rate-limit";
import type {
  DerivedTicker,
  ExchangeAdapter,
  MarketInfo,
  NormalizedTicker,
  OrderBookFetchResult,
  OrderBookLevel,
  RawResponse,
  TickerFetchResult,
} from "../types";
import { isLeveragedToken, isTokenizedStock } from "./stock-filter";

const EXCHANGE_ID = "nonkyc";
const BASE_URL = "https://api.nonkyc.io";
const ALLOWED_QUOTES = new Set(["USDT", "USD"]);
const schedule = createRateLimiter(100);

type NonkycTicker = {
  ticker_id?: string;
  base_currency?: string;
  target_currency?: string;
  last_price?: string;
  bid?: string;
  ask?: string;
  high?: string;
  low?: string;
  base_volume?: string;
  target_volume?: string;
  change_percent?: string;
};

type NonkycAsset = {
  ticker?: string;
  isActive?: boolean;
  isMaintenance?: boolean;
  isDelisting?: boolean;
  depositActive?: boolean;
  withdrawalActive?: boolean;
};

type NonkycBook = {
  timestamp?: number;
  bids?: Array<{ price?: string; quantity?: string }>;
  asks?: Array<{ price?: string; quantity?: string }>;
};

type ApiResponse<T> = { data: T; rawText: string; url: string };

function toNum(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

function positiveOrNull(value: unknown): number | null {
  const n = toNum(value);
  return n != null && n > 0 ? n : null;
}

/** change_percent berupa string bertanda ("+0.88" / "-1.2"), sudah dalam persen. */
function changePct(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const n = Number(String(value).trim().replace("+", ""));
  return Number.isFinite(n) ? n : null;
}

async function nonkycGet<T>(
  path: string,
  opts: { signal?: AbortSignal; retries?: number } = {},
): Promise<ApiResponse<T>> {
  const url = `${BASE_URL}${path}`;
  const result = await schedule(() =>
    fetchJson<T>(url, { retries: opts.retries ?? 1, signal: opts.signal, timeoutMs: 25_000 }),
  );
  return { data: result.data, rawText: result.rawText, url };
}

function toLevels(
  rows: Array<{ price?: string; quantity?: string }> | undefined,
  limit: number,
  ts: number | null,
): OrderBookLevel[] {
  const stamp = ts != null && ts > 0 ? ts : null;
  const out: OrderBookLevel[] = [];
  for (const row of rows ?? []) {
    const price = toNum(row?.price);
    const volume = toNum(row?.quantity);
    if (price == null || volume == null) continue;
    out.push({ price, volume, timestamp: stamp });
    if (out.length >= limit) break;
  }
  return out;
}

function toNormalizedTicker(market: MarketInfo, ticker: NonkycTicker | undefined, fetchedAt: string): NormalizedTicker {
  return {
    exchange: EXCHANGE_ID,
    rawSymbol: market.rawSymbol,
    base: market.base,
    quote: market.quote,
    last: toNum(ticker?.last_price),
    bid: positiveOrNull(ticker?.bid),
    ask: positiveOrNull(ticker?.ask),
    bidSize: null,
    askSize: null,
    baseVolume24h: toNum(ticker?.base_volume),
    quoteVolume24h: toNum(ticker?.target_volume),
    change24hPct: changePct(ticker?.change_percent),
    exchangeTimestamp: null,
    fetchedAt,
  };
}

async function fetchTickers(): Promise<TickerFetchResult> {
  const rawResponses: RawResponse[] = [];
  const [tickerRes, marketRes, assetRes] = await Promise.all([
    nonkycGet<NonkycTicker[]>("/api/v2/tickers"),
    nonkycGet<Array<{ id?: string; type?: string; active?: boolean }>>("/api/v2/markets").catch((error) => {
      console.warn(
        "[nonkyc] gagal ambil /api/v2/markets, status market dilewati:",
        error instanceof Error ? error.message : error,
      );
      return null;
    }),
    // Depo/wd publik per koin (docs api.nonkyc.io).
    nonkycGet<NonkycAsset[]>("/api/v2/asset/getlist").catch((error) => {
      console.warn(
        "[nonkyc] gagal ambil /api/v2/asset/getlist, depo/wd dilewati:",
        error instanceof Error ? error.message : error,
      );
      return null;
    }),
  ]);
  rawResponses.push({ endpoint: tickerRes.url, rawJson: tickerRes.rawText });
  if (marketRes) rawResponses.push({ endpoint: marketRes.url, rawJson: marketRes.rawText });
  if (assetRes) rawResponses.push({ endpoint: assetRes.url, rawJson: assetRes.rawText });

  const assetsByCoin = new Map<string, NonkycAsset>();
  for (const asset of Array.isArray(assetRes?.data) ? assetRes!.data : []) {
    const key = String(asset.ticker ?? "").trim().toUpperCase();
    if (key) assetsByCoin.set(key, asset);
  }

  const marketActive = new Map<string, boolean>();
  for (const row of Array.isArray(marketRes?.data) ? marketRes!.data : []) {
    const key = String(row.id ?? "").trim().toUpperCase();
    if (key) marketActive.set(key, row.active !== false);
  }

  const markets: MarketInfo[] = [];
  let skippedQuote = 0;
  for (const ticker of Array.isArray(tickerRes.data) ? tickerRes.data : []) {
    const rawSymbol = String(ticker.ticker_id ?? "").trim().toUpperCase();
    const base = String(ticker.base_currency ?? "").trim().toUpperCase();
    const quote = String(ticker.target_currency ?? "").trim().toUpperCase();
    if (!rawSymbol || !base || !quote) continue;
    if (!ALLOWED_QUOTES.has(quote)) {
      skippedQuote += 1;
      continue;
    }
    const active = marketActive.get(rawSymbol) ?? true;
    const asset = assetsByCoin.get(base);
    const maintenance = active === false || asset?.isMaintenance === true || asset?.isDelisting === true;
    markets.push({
      rawSymbol,
      base,
      quote,
      active: !maintenance,
      status: maintenance ? (asset?.isMaintenance === true ? "maintenance" : asset?.isDelisting === true ? "delisting" : "inactive") : "trading",
      isStock: isTokenizedStock({ base, rawSymbol }),
      isLeveraged: isLeveragedToken({ base, rawSymbol }),
      displayName: null,
      depositEnabled: asset ? (asset.depositActive === true ? 1 : 0) : undefined,
      withdrawEnabled: asset ? (asset.withdrawalActive === true ? 1 : 0) : undefined,
      chainstatusRaw: asset ? `D${asset.depositActive === true ? "✓" : "✗"} W${asset.withdrawalActive === true ? "✓" : "✗"}` : null,
    });
  }
  if (skippedQuote > 0) console.log(`[nonkyc] lewati ${skippedQuote} pair bukan USDT/USD`);

  const byRaw = new Map<string, NonkycTicker>();
  for (const ticker of Array.isArray(tickerRes.data) ? tickerRes.data : []) {
    byRaw.set(String(ticker.ticker_id ?? "").trim().toUpperCase(), ticker);
  }
  const fetchedAt = new Date().toISOString();
  const tickers: DerivedTicker[] = markets.map((market) =>
    withDerivedFields(toNormalizedTicker(market, byRaw.get(market.rawSymbol), fetchedAt)),
  );
  return { tickers, markets, rawResponses };
}

async function fetchOrderBook(rawSymbol: string, count = 5): Promise<OrderBookFetchResult> {
  const symbol = rawSymbol.trim().toUpperCase();
  const limit = Math.max(1, count);
  const result = await nonkycGet<NonkycBook>(
    `/api/v2/market/orderbook?symbol=${encodeURIComponent(symbol)}`,
    { retries: 1 },
  );
  const book = result.data ?? {};
  const ts = toNum(book.timestamp);
  return {
    endpoint: result.url,
    rawJson: result.rawText,
    orderbook: {
      exchange: EXCHANGE_ID,
      rawSymbol: symbol,
      bids: toLevels(book.bids, limit, ts),
      asks: toLevels(book.asks, limit, ts),
      fetchedAt: new Date().toISOString(),
    },
  };
}

export const nonkycAdapter: ExchangeAdapter = {
  id: EXCHANGE_ID,
  name: "NonKYC",
  fetchTickers,
  fetchOrderBook,
  spotUrl: (base, quote) =>
    base && quote ? `https://nonkyc.io/market/${base.toUpperCase()}_${quote.toUpperCase()}` : null,
};
