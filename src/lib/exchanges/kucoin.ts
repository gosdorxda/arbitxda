/**
 * Adapter KuCoin — REST spot publik resmi (tanpa API key).
 * Dokumentasi: https://www.kucoin.com/docs-rest/spot-market/
 * Host: https://api.kucoin.com
 *
 * Simbol: GET /api/v2/symbols (enableTrading=true; quote USD/USDT — USDC/BTC/ETH/KCS dll dilewati).
 * Ticker massal: GET /api/v1/market/allTickers
 *   - buy/sell = best bid/ask, bestBidSize/bestAskSize = ukurannya (jadi TIDAK perlu enrichBidAsk).
 *   - vol = volume 24j base, volValue = volume 24j quote, changeRate = pecahan (-0.0264 = -2,64%).
 * Depth: GET /api/v1/market/orderbook/level2_20?symbol=BTC-USDT (maks 20 level per sisi,
 *   level2_100 untuk permintaan lebih dalam; keduanya publik).
 * Depo/WD: GET /api/v3/currencies — PUBLIK (tanpa API key; endpoint v2 yang signed sudah
 *   deprecated). Berisi per koin + per chain: isDepositEnabled/isWithdrawEnabled,
 *   contractAddress, withdrawFee, chainName. Level koin: isDebitEnabled.
 * Pair volume 0 dan bid/ask kosong tetap diambil dan ditampilkan.
 */

import { withDerivedFields } from "../calc";
import { normalizeContracts } from "../contracts";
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
  TokenContract,
} from "../types";
import { getSpotUrl } from "./spot-urls";
import { isLeveragedToken, isTokenizedStock } from "./stock-filter";

const EXCHANGE_ID = "kucoin";
const BASE_URL = "https://api.kucoin.com";
const ALLOWED_QUOTES = new Set(["USDT", "USD"]);
/** Endpoint publik KuCoin dibatasi per IP; jaga jarak antar request. */
const schedule = createRateLimiter(100);

type KucoinEnvelope<T> = {
  code?: string | number;
  msg?: string;
  data?: T;
};

type KucoinSymbol = {
  symbol?: string;
  baseCurrency?: string;
  quoteCurrency?: string;
  enableTrading?: boolean;
};

type KucoinTicker = {
  symbol?: string;
  buy?: string;
  sell?: string;
  bestBidSize?: string;
  bestAskSize?: string;
  changeRate?: string;
  vol?: string;
  volValue?: string;
  last?: string;
};

type KucoinAllTickers = {
  time?: number;
  ticker?: KucoinTicker[];
};

type KucoinBook = {
  time?: number;
  sequence?: string;
  bids?: Array<[string, string]>;
  asks?: Array<[string, string]>;
};

type KucoinChain = {
  chainName?: string;
  isDepositEnabled?: boolean;
  isWithdrawEnabled?: boolean;
  contractAddress?: string;
};

type KucoinCurrency = {
  currency?: string;
  name?: string;
  fullName?: string;
  isDebitEnabled?: boolean;
  contractAddress?: string;
  chains?: KucoinChain[];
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

async function kucoinGet<T>(
  path: string,
  opts: { signal?: AbortSignal; retries?: number } = {},
): Promise<ApiResponse<T>> {
  const url = `${BASE_URL}${path}`;
  const result = await schedule(() =>
    fetchJson<KucoinEnvelope<T>>(url, { retries: opts.retries ?? 1, signal: opts.signal, timeoutMs: 25_000 }),
  );
  const body = result.data;
  const code = body.code == null ? "" : String(body.code);
  if (code !== "200000" || body.data == null) {
    throw new Error(`KuCoin ${path}: ${body.msg || `kode ${code || "gagal"}`}`);
  }
  return { data: body.data, rawText: result.rawText, url };
}

function toLevels(rows: Array<[string, string]> | undefined, limit: number, ts: number | null): OrderBookLevel[] {
  const out: OrderBookLevel[] = [];
  for (const row of rows ?? []) {
    const price = toNum(row?.[0]);
    const volume = toNum(row?.[1]);
    if (price == null || volume == null) continue;
    out.push({ price, volume, timestamp: ts });
    if (out.length >= limit) break;
  }
  return out;
}

function toNormalizedTicker(
  market: MarketInfo,
  ticker: KucoinTicker | undefined,
  fetchedAt: string,
  exchangeTs: number | null,
): NormalizedTicker {
  const pct = toNum(ticker?.changeRate);
  return {
    exchange: EXCHANGE_ID,
    rawSymbol: market.rawSymbol,
    base: market.base,
    quote: market.quote,
    last: toNum(ticker?.last),
    bid: positiveOrNull(ticker?.buy),
    ask: positiveOrNull(ticker?.sell),
    bidSize: positiveOrNull(ticker?.bestBidSize),
    askSize: positiveOrNull(ticker?.bestAskSize),
    baseVolume24h: toNum(ticker?.vol),
    quoteVolume24h: toNum(ticker?.volValue),
    // changeRate KuCoin pecahan (-0.0264 = -2,64%), dikali 100.
    change24hPct: pct != null ? pct * 100 : null,
    exchangeTimestamp: exchangeTs != null ? new Date(exchangeTs).toISOString() : null,
    fetchedAt,
  };
}

async function fetchTickers(): Promise<TickerFetchResult> {
  const rawResponses: RawResponse[] = [];
  const [symbolRes, tickerRes, currencyRes] = await Promise.all([
    kucoinGet<KucoinSymbol[]>("/api/v2/symbols"),
    kucoinGet<KucoinAllTickers>("/api/v1/market/allTickers"),
    // /api/v3/currencies PUBLIK: depo/wd per chain + kontrak, tanpa API key.
    kucoinGet<KucoinCurrency[]>("/api/v3/currencies").catch((error) => {
      console.warn(
        "[kucoin] gagal ambil /api/v3/currencies, depo/wd+kontrak dilewati:",
        error instanceof Error ? error.message : error,
      );
      return null;
    }),
  ]);
  rawResponses.push({ endpoint: symbolRes.url, rawJson: symbolRes.rawText });
  rawResponses.push({ endpoint: tickerRes.url, rawJson: tickerRes.rawText });
  if (currencyRes) rawResponses.push({ endpoint: currencyRes.url, rawJson: currencyRes.rawText });

  // Ringkasan depo/wd per koin: aktif kalau minimal satu chain aktif; kontrak per chain.
  const fundingByCoin = new Map<string, { deposit: number; withdraw: number; chains: string; contracts: TokenContract[] }>();
  for (const coin of Array.isArray(currencyRes?.data) ? currencyRes!.data : []) {
    const key = String(coin.currency ?? "").trim().toUpperCase();
    if (!key) continue;
    let deposit = 0;
    let withdraw = 0;
    const parts: string[] = [];
    const contracts: TokenContract[] = [];
    for (const chain of coin.chains ?? []) {
      const label = (chain.chainName ?? "?").trim() || "?";
      const d = chain.isDepositEnabled === true;
      const w = chain.isWithdrawEnabled === true;
      if (d) deposit = 1;
      if (w) withdraw = 1;
      parts.push(`${label}: D${d ? "✓" : "✗"} W${w ? "✓" : "✗"}`);
      const contract = (chain.contractAddress ?? "").trim();
      if (contract) contracts.push({ chain: label, contract });
    }
    fundingByCoin.set(key, { deposit, withdraw, chains: parts.join(", "), contracts });
  }

  const tickerMap = new Map<string, KucoinTicker>();
  for (const row of tickerRes.data?.ticker ?? []) {
    const key = String(row.symbol ?? "").trim().toUpperCase();
    if (key) tickerMap.set(key, row);
  }

  const markets: MarketInfo[] = [];
  let skippedQuote = 0;
  let skippedTrading = 0;
  for (const row of symbolRes.data ?? []) {
    const rawSymbol = String(row.symbol ?? "").trim().toUpperCase();
    const base = String(row.baseCurrency ?? "").trim().toUpperCase();
    const quote = String(row.quoteCurrency ?? "").trim().toUpperCase();
    if (!rawSymbol || !base || !quote) continue;
    if (!ALLOWED_QUOTES.has(quote)) {
      skippedQuote += 1;
      continue;
    }
    if (row.enableTrading === false) {
      skippedTrading += 1;
      continue;
    }
    const funding = fundingByCoin.get(base);
    markets.push({
      rawSymbol,
      base,
      quote,
      active: true,
      status: "trading",
      isStock: isTokenizedStock({ base, rawSymbol }),
      isLeveraged: isLeveragedToken({ base, rawSymbol }),
      displayName: null,
      depositEnabled: funding?.deposit,
      withdrawEnabled: funding?.withdraw,
      chainstatusRaw: funding?.chains || null,
      contracts: funding && funding.contracts.length > 0 ? funding.contracts : undefined,
    });
  }
  if (skippedQuote > 0) console.log(`[kucoin] lewati ${skippedQuote} pair bukan USDT/USD`);
  if (skippedTrading > 0) console.log(`[kucoin] lewati ${skippedTrading} pair nonaktif (enableTrading=false)`);

  const ts = toNum(tickerRes.data?.time);
  const stamp = ts != null && ts > 0 ? ts : null;
  const fetchedAt = new Date().toISOString();
  const tickers: DerivedTicker[] = markets.map((market) =>
    withDerivedFields(toNormalizedTicker(market, tickerMap.get(market.rawSymbol), fetchedAt, stamp)),
  );
  const missing = tickers.filter((ticker) => ticker.last == null).length;
  if (missing > 0) console.log(`[kucoin] ${missing} pair tanpa last di allTickers`);
  return { tickers, markets, rawResponses };
}

async function fetchOrderBook(rawSymbol: string, count = 5): Promise<OrderBookFetchResult> {
  const symbol = rawSymbol.trim().toUpperCase();
  const limit = Math.max(1, count);
  // Endpoint publik hanya menyediakan 20 atau 100 level per sisi.
  const depth = limit <= 20 ? 20 : 100;
  const result = await kucoinGet<KucoinBook>(
    `/api/v1/market/orderbook/level2_${depth}?symbol=${encodeURIComponent(symbol)}`,
    { retries: 1 },
  );
  const book = result.data ?? {};
  const ts = toNum(book.time);
  const stamp = ts != null && ts > 0 ? ts : null;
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

export const kucoinAdapter: ExchangeAdapter = {
  id: EXCHANGE_ID,
  name: "KuCoin",
  fetchTickers,
  fetchOrderBook,
  spotUrl: (base, quote) => getSpotUrl(EXCHANGE_ID, base, quote),
};
