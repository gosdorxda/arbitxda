/**
 * Adapter WhiteBIT — REST v4 publik resmi (tanpa API key).
 * Dokumentasi: https://docs.whitebit.com/public/http-v4/
 *
 * Pair & aturan trading: GET /api/v4/public/markets
 *   - `type` harus "spot" (endpoint juga memuat market futures/perpetual).
 *   - `tradesEnabled: false` dan `delistedAt` terisi = pasar mati, dilewati.
 *   - `takerFee` / `makerFee` tersedia per pair (persen).
 * Ticker massal: GET /api/v4/public/ticker
 *   - Kunci berisi SEMUA market termasuk akhiran `_PERP` (perpetual). Kunci itu harus dibuang,
 *     kalau tidak ~394 entri futures ikut dianggap spot.
 *   - Berisi last_price, quote_volume, base_volume, change (persen), isFrozen.
 *   - TIDAK memuat bid/ask maupun ukuran top-of-book -> diisi lewat enrichBidAsk (orderbook 1 level),
 *     pola sama seperti CoinW/LBank.
 * Depth: GET /api/v4/public/orderbook/{market}?limit=&level=2
 * Depo/WD: GET /api/v4/public/assets (can_deposit, can_withdraw, networks.deposits/withdraws).
 *   Tidak ada alamat kontrak di endpoint publik.
 */

import { withDerivedFields } from "../calc";
import { fetchJson } from "../http";
import { createRateLimiter } from "../rate-limit";
import type {
  DerivedTicker,
  EnrichBidAskResult,
  EnrichPlan,
  ExchangeAdapter,
  MarketInfo,
  NormalizedTicker,
  OrderBookFetchResult,
  OrderBookLevel,
  RawResponse,
  TickerFetchResult,
} from "../types";
import { getSpotUrl } from "./spot-urls";
import { isLeveragedToken, isTokenizedStock } from "./stock-filter";

const EXCHANGE_ID = "whitebit";
const BASE_URL = "https://whitebit.com/api/v4/public";
const ALLOWED_QUOTES = new Set(["USDT", "USD"]);
/** Endpoint publik WhiteBIT dibatasi per IP; jaga jarak antar request. */
const schedule = createRateLimiter(120);

type WhitebitMarket = {
  name?: string;
  stock?: string;
  money?: string;
  takerFee?: string;
  makerFee?: string;
  tradesEnabled?: boolean;
  type?: string;
  delistedAt?: string | null;
  isTradFiFutures?: boolean;
};

type WhitebitTicker = {
  last_price?: string;
  quote_volume?: string;
  base_volume?: string;
  change?: string;
  isFrozen?: boolean;
};

type WhitebitAsset = {
  name?: string;
  can_deposit?: boolean;
  can_withdraw?: boolean;
  min_withdraw?: string;
  networks?: { deposits?: string[]; withdraws?: string[]; default?: string } | null;
};

type WhitebitDepth = {
  bids?: Array<[string, string]>;
  asks?: Array<[string, string]>;
  timestamp?: number;
};

type ApiResponse<T> = { data: T; rawText: string; url: string };

function toNum(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

async function whitebitGet<T>(
  path: string,
  opts: { signal?: AbortSignal; retries?: number } = {},
): Promise<ApiResponse<T>> {
  const url = `${BASE_URL}${path}`;
  const result = await schedule(() =>
    fetchJson<T>(url, { retries: opts.retries ?? 1, signal: opts.signal, timeoutMs: 25_000 }),
  );
  return { data: result.data, rawText: result.rawText, url };
}

/** Status depo/wd (level koin, bukan per jaringan) + daftar jaringannya. */
function summarizeAsset(asset: WhitebitAsset): {
  depositEnabled: number;
  withdrawEnabled: number;
  chainstatusRaw: string;
} {
  const depositNetworks = asset.networks?.deposits ?? [];
  const withdrawNetworks = asset.networks?.withdraws ?? [];
  const depositEnabled = asset.can_deposit === true && depositNetworks.length > 0 ? 1 : 0;
  const withdrawEnabled = asset.can_withdraw === true && withdrawNetworks.length > 0 ? 1 : 0;
  const parts: string[] = [];
  for (const network of new Set([...depositNetworks, ...withdrawNetworks])) {
    const d = depositNetworks.includes(network) && asset.can_deposit === true;
    const w = withdrawNetworks.includes(network) && asset.can_withdraw === true;
    parts.push(`${network}: D${d ? "✓" : "✗"} W${w ? "✓" : "✗"}`);
  }
  return { depositEnabled, withdrawEnabled, chainstatusRaw: parts.join(", ") };
}

function toLevels(rows: Array<[string, string]> | undefined, limit: number, ts: number | null): OrderBookLevel[] {
  const out: OrderBookLevel[] = [];
  for (const row of rows ?? []) {
    const price = toNum(row?.[0]);
    const volume = toNum(row?.[1]);
    if (price == null || volume == null || price <= 0) continue;
    out.push({ price, volume, timestamp: ts });
    if (out.length >= limit) break;
  }
  return out;
}

function toNormalizedTicker(
  market: MarketInfo,
  ticker: WhitebitTicker | undefined,
  fetchedAt: string,
): NormalizedTicker {
  return {
    exchange: EXCHANGE_ID,
    rawSymbol: market.rawSymbol,
    base: market.base,
    quote: market.quote,
    last: toNum(ticker?.last_price),
    // Bid/ask diisi enrichBidAsk; /ticker tidak menyediakannya.
    bid: null,
    ask: null,
    bidSize: null,
    askSize: null,
    baseVolume24h: toNum(ticker?.base_volume),
    quoteVolume24h: toNum(ticker?.quote_volume),
    // `change` WhiteBIT sudah dalam persen (mis. -3.02), bukan pecahan.
    change24hPct: toNum(ticker?.change),
    exchangeTimestamp: null,
    fetchedAt,
  };
}

async function fetchTickers(): Promise<TickerFetchResult> {
  const rawResponses: RawResponse[] = [];
  const [marketRes, tickerRes, assetRes] = await Promise.all([
    whitebitGet<WhitebitMarket[]>("/markets"),
    whitebitGet<Record<string, WhitebitTicker>>("/ticker"),
    whitebitGet<Record<string, WhitebitAsset>>("/assets").catch((error) => {
      console.warn(
        "[whitebit] gagal ambil /assets, depo/wd dilewati:",
        error instanceof Error ? error.message : error,
      );
      return null;
    }),
  ]);
  rawResponses.push({ endpoint: marketRes.url, rawJson: marketRes.rawText });
  rawResponses.push({ endpoint: tickerRes.url, rawJson: tickerRes.rawText });
  if (assetRes) rawResponses.push({ endpoint: assetRes.url, rawJson: assetRes.rawText });

  const tickerMap = tickerRes.data ?? {};
  const fundingByCoin = new Map<string, ReturnType<typeof summarizeAsset>>();
  const nameByCoin = new Map<string, string>();
  const assets: Record<string, WhitebitAsset> = assetRes?.data ?? {};
  for (const [coin, asset] of Object.entries(assets)) {
    const key = coin.trim().toUpperCase();
    if (!key) continue;
    fundingByCoin.set(key, summarizeAsset(asset));
    const display = asset?.name?.trim();
    if (display) nameByCoin.set(key, display);
  }

  const markets: MarketInfo[] = [];
  let skippedQuote = 0;
  let skippedDead = 0;
  let skippedNonSpot = 0;
  for (const row of marketRes.data ?? []) {
    const type = String(row.type ?? "").trim().toLowerCase();
    if (type && type !== "spot") {
      skippedNonSpot += 1;
      continue;
    }
    const rawSymbol = String(row.name ?? "").trim().toUpperCase();
    const base = String(row.stock ?? "").trim().toUpperCase();
    const quote = String(row.money ?? "").trim().toUpperCase();
    if (!rawSymbol || !base || !quote) continue;
    if (!ALLOWED_QUOTES.has(quote)) {
      skippedQuote += 1;
      continue;
    }
    // Pasar mati / delisting / futures TradFi tidak masuk tabel.
    if (row.tradesEnabled === false || row.delistedAt || row.isTradFiFutures === true) {
      skippedDead += 1;
      continue;
    }
    const displayName = nameByCoin.get(base) ?? null;
    const names = displayName ? [displayName] : undefined;
    const market: MarketInfo = {
      rawSymbol,
      base,
      quote,
      active: true,
      status: "trading",
      isStock: isTokenizedStock({ base, rawSymbol, names }),
      isLeveraged: isLeveragedToken({ base, rawSymbol, names }),
      displayName,
    };
    const funding = fundingByCoin.get(base);
    if (funding) {
      market.depositEnabled = funding.depositEnabled;
      market.withdrawEnabled = funding.withdrawEnabled;
      market.chainstatusRaw = funding.chainstatusRaw || null;
    }
    markets.push(market);
  }
  if (skippedQuote > 0) console.log(`[whitebit] lewati ${skippedQuote} pair bukan USDT/USD`);
  if (skippedDead > 0) console.log(`[whitebit] lewati ${skippedDead} pair mati/delisting`);
  if (skippedNonSpot > 0) console.log(`[whitebit] lewati ${skippedNonSpot} market non-spot`);

  const fetchedAt = new Date().toISOString();
  const tickers: DerivedTicker[] = markets.map((market) =>
    withDerivedFields(toNormalizedTicker(market, tickerMap[market.rawSymbol], fetchedAt)),
  );
  const missing = tickers.filter((ticker) => ticker.last == null).length;
  if (missing > 0) console.log(`[whitebit] ${missing} pair tanpa last_price di /ticker`);
  return { tickers, markets, rawResponses };
}

async function fetchOrderBook(rawSymbol: string, count = 5): Promise<OrderBookFetchResult> {
  const symbol = rawSymbol.trim().toUpperCase();
  const limit = Math.min(Math.max(1, count), 1000);
  const result = await whitebitGet<WhitebitDepth>(
    `/orderbook/${encodeURIComponent(symbol)}?limit=${limit}&level=2`,
    { retries: 1 },
  );
  const book = result.data ?? {};
  const ts = toNum(book.timestamp);
  const stamp = ts != null && ts > 0 ? ts * 1000 : null;
  return {
    endpoint: result.url,
    rawJson: result.rawText,
    orderbook: {
      exchange: EXCHANGE_ID,
      rawSymbol: symbol,
      bids: toLevels(book.bids, limit, stamp),
      asks: toLevels(book.asks, limit, stamp),
      fetchedAt: new Date().toISOString(),
    },
  };
}

function buildEnrichPlan(input: { tickers: DerivedTicker[]; markets: MarketInfo[] }): EnrichPlan {
  return {
    bidAsk: input.tickers.map((ticker) => ({
      rawSymbol: ticker.rawSymbol,
      quoteVolume24h: ticker.quoteVolume24h,
    })),
    deposits: [],
  };
}

async function enrichBidAsk(rawSymbol: string, signal: AbortSignal): Promise<EnrichBidAskResult> {
  const result = await whitebitGet<WhitebitDepth>(
    `/orderbook/${encodeURIComponent(rawSymbol.trim().toUpperCase())}?limit=1&level=2`,
    { signal, retries: 0 },
  );
  const bid = toLevels(result.data?.bids, 1, null)[0];
  const ask = toLevels(result.data?.asks, 1, null)[0];
  return {
    rawSymbol,
    bid: bid?.price ?? null,
    ask: ask?.price ?? null,
    bidSize: bid?.volume ?? null,
    askSize: ask?.volume ?? null,
  };
}

export const whitebitAdapter: ExchangeAdapter = {
  id: EXCHANGE_ID,
  name: "WhiteBIT",
  fetchTickers,
  fetchOrderBook,
  spotUrl: (base, quote) => getSpotUrl(EXCHANGE_ID, base, quote),
  enrichConcurrency: 4,
  buildEnrichPlan,
  enrichBidAsk,
};
