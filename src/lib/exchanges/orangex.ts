/**
 * Adapter OrangeX — REST JSON-RPC publik resmi (tanpa API key).
 * Dokumentasi: https://openapi-docs.orangex.com/ (host: https://api.orangex.com/api/v1)
 * Gaya JSON-RPC (mirip Deribit): POST ke /api/v1/{method} dengan body
 * { id, method: "/public/...", params }. Metode public tidak butuh auth.
 *
 * Ticker massal: POST /public/tickers params { currency: "SPOT", kind: "spot" } —
 *   instrument_name "BTC-USDT", best_bid_price/amount, best_ask_price/amount,
 *   last_price, stats { volume (base), turnover (quote), price_change (pecahan) }, state.
 * Simbol: POST /public/get_instruments params { currency: "SPOT", kind: "spot", expired: false }.
 * Depth: POST /public/get_order_book params { instrument_name: "BTC-USDT", depth } —
 *   bids/asks [[harga, volume]] + timestamp (ms string).
 * Depo/WD: POST /public/get_coin_config — per koin: deposit_status/withdraw_status
 *   + token_config_list per chain (main_chain_show, status per chain). Publik.
 * Quote filter USDT/USD (pair USDC/BTC-quote dilewati).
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
import { getSpotUrl } from "./spot-urls";
import { isLeveragedToken, isTokenizedStock } from "./stock-filter";

const EXCHANGE_ID = "orangex";
const BASE_URL = "https://api.orangex.com/api/v1";
const ALLOWED_QUOTES = new Set(["USDT", "USD"]);
const schedule = createRateLimiter(100);

type OrangexEnvelope<T> = {
  id?: string | number;
  jsonrpc?: string;
  result?: T;
  error?: { code?: number; message?: string };
};

type OrangexTicker = {
  instrument_name?: string;
  best_ask_amount?: string;
  best_ask_price?: string;
  best_bid_amount?: string;
  best_bid_price?: string;
  last_price?: string;
  state?: string;
  stats?: {
    high?: string;
    low?: string;
    volume?: string;
    turnover?: string;
    price_change?: string;
  };
};

type OrangexCoin = {
  coin_type?: string;
  enable?: boolean;
  deposit_status?: boolean;
  withdraw_status?: boolean;
  token_config_list?: Array<{
    token_code?: string;
    main_chain_show?: string;
    deposit_status?: boolean;
    withdraw_status?: boolean;
  }>;
};

type OrangexBook = {
  instrument_name?: string;
  timestamp?: string;
  bids?: Array<Array<string>>;
  asks?: Array<Array<string>>;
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

async function orangexPost<T>(
  method: string,
  params: Record<string, unknown>,
  opts: { signal?: AbortSignal; retries?: number } = {},
): Promise<ApiResponse<T>> {
  const url = `${BASE_URL}${method}`;
  const body = JSON.stringify({ id: 1, method, params });
  const result = await schedule(() =>
    fetchJson<OrangexEnvelope<T>>(url, {
      retries: opts.retries ?? 1,
      signal: opts.signal,
      timeoutMs: 25_000,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    }),
  );
  const envelope = result.data;
  if (envelope.error || envelope.result == null) {
    throw new Error(
      `OrangeX ${method}: ${envelope.error?.message ?? "respons tanpa hasil"}`,
    );
  }
  return { data: envelope.result, rawText: result.rawText, url };
}

function toLevels(rows: Array<Array<string>> | undefined, limit: number, tsMs: number | null): OrderBookLevel[] {
  const stamp = tsMs != null && tsMs > 0 ? tsMs : null;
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

function splitInstrument(name: string): { base: string; quote: string } {
  const parts = name.split("-");
  const quote = parts.length > 1 ? parts[parts.length - 1]! : "";
  const base = parts.length > 1 ? parts.slice(0, -1).join("-") : name;
  return { base, quote };
}

function summarizeCoin(coin: OrangexCoin): { depositEnabled: number; withdrawEnabled: number; chainstatusRaw: string } {
  const deposit = coin.deposit_status === true;
  const withdraw = coin.withdraw_status === true;
  const chains = (coin.token_config_list ?? [])
    .map((token) => {
      const label = token.main_chain_show?.trim() || token.token_code?.trim() || "?";
      const d = token.deposit_status === true;
      const w = token.withdraw_status === true;
      return `${label}: D${d ? "✓" : "✗"} W${w ? "✓" : "✗"}`;
    })
    .join(", ");
  return {
    depositEnabled: deposit ? 1 : 0,
    withdrawEnabled: withdraw ? 1 : 0,
    chainstatusRaw: chains,
  };
}

function toNormalizedTicker(market: MarketInfo, ticker: OrangexTicker | undefined, fetchedAt: string): NormalizedTicker {
  const change = toNum(ticker?.stats?.price_change);
  return {
    exchange: EXCHANGE_ID,
    rawSymbol: market.rawSymbol,
    base: market.base,
    quote: market.quote,
    last: toNum(ticker?.last_price),
    bid: positiveOrNull(ticker?.best_bid_price),
    ask: positiveOrNull(ticker?.best_ask_price),
    bidSize: positiveOrNull(ticker?.best_bid_amount),
    askSize: positiveOrNull(ticker?.best_ask_amount),
    baseVolume24h: toNum(ticker?.stats?.volume),
    quoteVolume24h: toNum(ticker?.stats?.turnover),
    // stats.price_change adalah pecahan (-0.0074 = -0,74%).
    change24hPct: change != null ? change * 100 : null,
    exchangeTimestamp: null,
    fetchedAt,
  };
}

async function fetchTickers(): Promise<TickerFetchResult> {
  const rawResponses: RawResponse[] = [];
  const [tickerRes, coinRes] = await Promise.all([
    orangexPost<OrangexTicker[]>("/public/tickers", { currency: "SPOT", kind: "spot" }),
    orangexPost<OrangexCoin[]>("/public/get_coin_config", {}).catch((error) => {
      console.warn(
        "[orangex] gagal ambil /public/get_coin_config, depo/wd dilewati:",
        error instanceof Error ? error.message : error,
      );
      return null;
    }),
  ]);
  rawResponses.push({ endpoint: tickerRes.url, rawJson: tickerRes.rawText });
  if (coinRes) rawResponses.push({ endpoint: coinRes.url, rawJson: coinRes.rawText });

  const coins = new Map<string, ReturnType<typeof summarizeCoin>>();
  for (const coin of Array.isArray(coinRes?.data) ? coinRes!.data : []) {
    const key = String(coin.coin_type ?? "").trim().toUpperCase();
    if (key) coins.set(key, summarizeCoin(coin));
  }

  const markets: MarketInfo[] = [];
  let skippedQuote = 0;
  for (const ticker of Array.isArray(tickerRes.data) ? tickerRes.data : []) {
    const instrumentName = String(ticker.instrument_name ?? "").trim().toUpperCase();
    if (!instrumentName) continue;
    const { base, quote } = splitInstrument(instrumentName);
    if (!base || !quote) continue;
    if (!ALLOWED_QUOTES.has(quote)) {
      skippedQuote += 1;
      continue;
    }
    const open = String(ticker.state ?? "").toLowerCase() === "open";
    const market: MarketInfo = {
      rawSymbol: instrumentName,
      base,
      quote,
      active: open,
      status: open ? "trading" : `state ${ticker.state ?? "?"}`,
      isStock: isTokenizedStock({ base, rawSymbol: instrumentName }),
      isLeveraged: isLeveragedToken({ base, rawSymbol: instrumentName }),
      displayName: null,
    };
    const funding = coins.get(base);
    if (funding) {
      market.depositEnabled = funding.depositEnabled;
      market.withdrawEnabled = funding.withdrawEnabled;
      market.chainstatusRaw = funding.chainstatusRaw || null;
    }
    markets.push(market);
  }
  if (skippedQuote > 0) console.log(`[orangex] lewati ${skippedQuote} pair bukan USDT/USD`);

  const byRaw = new Map<string, OrangexTicker>();
  for (const ticker of Array.isArray(tickerRes.data) ? tickerRes.data : []) {
    byRaw.set(String(ticker.instrument_name ?? "").trim().toUpperCase(), ticker);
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
  const result = await orangexPost<OrangexBook>("/public/get_order_book", {
    instrument_name: symbol,
    depth: limit,
  });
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

export const orangexAdapter: ExchangeAdapter = {
  id: EXCHANGE_ID,
  name: "OrangeX",
  fetchTickers,
  fetchOrderBook,
  spotUrl: (base, quote) =>
    base && quote
      ? `https://www.orangex.com/spot/${base.toUpperCase()}-${quote.toUpperCase()}-SPOT`
      : null,
};
