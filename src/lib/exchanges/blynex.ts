/**
 * Adapter Blynex — REST spot publik resmi (tanpa API key).
 * Dokumentasi: https://docs.blynex.com/ (host API: https://api.blynex.com)
 *
 * Market massal: GET /v1/market — semua pair spot (id "BTC_USDT", type "spot")
 *   dengan lastPrice, bidPrice/askPrice, baseVolume, quoteVolume,
 *   priceChangePercent_24h (sudah persen), high/low 24j, makerFee/takerFee,
 *   openTime/closeTime (epoch detik). Tanpa ukuran bid/ask -> bidSize/askSize null.
 * Depth: GET /v1/orderbook?market_id=BTC_USDT — bids/asks [[harga, volume]].
 * Depo/WD: GET /v1/assets — per simbol koin, withdrawStatus/depositStatus (publik).
 *   Tidak ada alamat kontrak di endpoint publik.
 * Quote diambil USDT/USD saja (EUR/USDB dilewati). /v1/market hanya memuat pair
 * crypto (saham/forex di web tidak muncul di endpoint ini); stock-filter tetap
 * dijalankan untuk jaga-jaga.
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

const EXCHANGE_ID = "blynex";
const BASE_URL = "https://api.blynex.com";
const ALLOWED_QUOTES = new Set(["USDT", "USD"]);
const schedule = createRateLimiter(100);

type BlynexMarket = {
  id?: string;
  type?: string;
  base?: string;
  quote?: string;
  lastPrice?: number;
  askPrice?: number;
  bidPrice?: number;
  baseVolume?: number;
  quoteVolume?: number;
  priceChangePercent_24h?: number;
  openTime?: number;
  closeTime?: number;
};

type BlynexAsset = {
  name?: string;
  withdrawStatus?: boolean;
  depositStatus?: boolean;
  tradeStatus?: boolean;
  platform?: string;
};

type BlynexBook = {
  lastUpdated?: number;
  bids?: Array<Array<number>>;
  asks?: Array<Array<number>>;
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

async function blynexGet<T>(
  path: string,
  opts: { signal?: AbortSignal; retries?: number } = {},
): Promise<ApiResponse<T>> {
  const url = `${BASE_URL}${path}`;
  const result = await schedule(() =>
    fetchJson<T>(url, { retries: opts.retries ?? 1, signal: opts.signal, timeoutMs: 25_000 }),
  );
  return { data: result.data, rawText: result.rawText, url };
}

function toLevels(rows: Array<Array<number>> | undefined, limit: number, tsSec: number | null): OrderBookLevel[] {
  const stamp = tsSec != null && tsSec > 0 ? tsSec * 1000 : null;
  const out: OrderBookLevel[] = [];
  for (const row of rows ?? []) {
    const price = toNum(row?.[0]);
    const volume = toNum(row?.[1]);
    if (price == null || volume == null) continue;
    out.push({ price, volume, timestamp: stamp });
    if (out.length >= limit) break;
  }
  return out;
}

function toNormalizedTicker(market: MarketInfo, row: BlynexMarket | undefined, fetchedAt: string): NormalizedTicker {
  const closeTime = toNum(row?.closeTime);
  return {
    exchange: EXCHANGE_ID,
    rawSymbol: market.rawSymbol,
    base: market.base,
    quote: market.quote,
    last: toNum(row?.lastPrice),
    bid: positiveOrNull(row?.bidPrice),
    ask: positiveOrNull(row?.askPrice),
    bidSize: null,
    askSize: null,
    baseVolume24h: toNum(row?.baseVolume),
    quoteVolume24h: toNum(row?.quoteVolume),
    // priceChangePercent_24h sudah dalam persen (-0.595 = -0,595%).
    change24hPct: toNum(row?.priceChangePercent_24h),
    exchangeTimestamp: closeTime != null && closeTime > 0 ? new Date(closeTime * 1000).toISOString() : null,
    fetchedAt,
  };
}

async function fetchTickers(): Promise<TickerFetchResult> {
  const rawResponses: RawResponse[] = [];
  const [marketRes, assetRes] = await Promise.all([
    blynexGet<BlynexMarket[]>("/v1/market"),
    blynexGet<Record<string, BlynexAsset>>("/v1/assets").catch((error) => {
      console.warn(
        "[blynex] gagal ambil /v1/assets, depo/wd dilewati:",
        error instanceof Error ? error.message : error,
      );
      return null;
    }),
  ]);
  rawResponses.push({ endpoint: marketRes.url, rawJson: marketRes.rawText });
  if (assetRes) rawResponses.push({ endpoint: assetRes.url, rawJson: assetRes.rawText });

  const assets = assetRes?.data ?? {};
  const rows = Array.isArray(marketRes.data) ? marketRes.data : [];
  const markets: MarketInfo[] = [];
  let skippedQuote = 0;
  for (const row of rows) {
    const rawSymbol = String(row.id ?? "").trim().toUpperCase();
    const base = String(row.base ?? "").trim().toUpperCase();
    const quote = String(row.quote ?? "").trim().toUpperCase();
    if (!rawSymbol || !base || !quote) continue;
    if (String(row.type ?? "").toLowerCase() !== "spot") continue;
    if (!ALLOWED_QUOTES.has(quote)) {
      skippedQuote += 1;
      continue;
    }
    const market: MarketInfo = {
      rawSymbol,
      base,
      quote,
      active: true,
      status: "trading",
      isStock: isTokenizedStock({ base, rawSymbol }),
      isLeveraged: isLeveragedToken({ base, rawSymbol }),
      displayName: null,
    };
    const asset = assets[base];
    if (asset) {
      market.depositEnabled = asset.depositStatus === true ? 1 : 0;
      market.withdrawEnabled = asset.withdrawStatus === true ? 1 : 0;
      const chain = asset.platform?.trim();
      market.chainstatusRaw = chain
        ? `${chain}: D${asset.depositStatus === true ? "✓" : "✗"} W${asset.withdrawStatus === true ? "✓" : "✗"}`
        : `D${asset.depositStatus === true ? "✓" : "✗"} W${asset.withdrawStatus === true ? "✓" : "✗"}`;
    }
    markets.push(market);
  }
  if (skippedQuote > 0) console.log(`[blynex] lewati ${skippedQuote} pair bukan USDT/USD`);

  const byRaw = new Map<string, BlynexMarket>();
  for (const row of rows) byRaw.set(String(row.id ?? "").trim().toUpperCase(), row);
  const fetchedAt = new Date().toISOString();
  const tickers: DerivedTicker[] = markets.map((market) =>
    withDerivedFields(toNormalizedTicker(market, byRaw.get(market.rawSymbol), fetchedAt)),
  );
  return { tickers, markets, rawResponses };
}

async function fetchOrderBook(rawSymbol: string, count = 5): Promise<OrderBookFetchResult> {
  const symbol = rawSymbol.trim().toUpperCase();
  const limit = Math.max(1, count);
  const result = await blynexGet<BlynexBook>(`/v1/orderbook?market_id=${encodeURIComponent(symbol)}`, {
    retries: 1,
  });
  const book = result.data ?? {};
  const updated = toNum(book.lastUpdated);
  return {
    endpoint: result.url,
    rawJson: result.rawText,
    orderbook: {
      exchange: EXCHANGE_ID,
      rawSymbol: symbol,
      bids: toLevels(book.bids, limit, updated),
      asks: toLevels(book.asks, limit, updated),
      fetchedAt: new Date().toISOString(),
    },
  };
}

export const blynexAdapter: ExchangeAdapter = {
  id: EXCHANGE_ID,
  name: "Blynex",
  fetchTickers,
  fetchOrderBook,
  spotUrl: (base, quote) =>
    base && quote ? `https://blynex.com/spot/${base.toUpperCase()}_${quote.toUpperCase()}` : null,
};
