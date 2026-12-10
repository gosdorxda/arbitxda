/**
 * Adapter Indodax (x2) — REST spot publik resmi (tanpa API key).
 * Dokumentasi publik: https://indodax.com/api (host: https://indodax.com)
 *
 * Dua entri exchange dari host yang sama (10 Des 2026, atas permintaan user):
 *  - "indodax-idr" (Indodax IDR): pasar Rupiah (~412 pair *_idr) — nilai tetap
 *    dikonversi ke USDT via rate internal pair usdt_idr supaya bisa dibandingkan
 *    lintas exchange, tapi jadi exchange tersendiri sehingga gap pasar Rupiah
 *    vs pasar global kelihatan sebagai dua "kaki" berbeda.
 *  - "indodax-usdt" (Indodax USDT): 12 pair *_usdt native, dipakai apa adanya.
 *
 * Ticker massal: GET /api/summaries — map ticker_id ("btc_idr") -> { buy (bid),
 *   sell (ask), last, high, low, server_time, vol_<base>, vol_<quote> }. String semua.
 * Pair + status: GET /api/pairs — flag is_maintenance, is_market_suspended,
 *   disable_deposit (publik, level pair; tanpa flag withdraw).
 * Depth: GET /api/depth/{id} (id "btcidr" — underscore dibuang) — buy/ask [[harga, volume]].
 * Rate: GET /api/ticker/usdtidr — harga 1 USDT dalam IDR (untuk konversi depth).
 * rawSymbol tetap ticker_id asli ("btc_idr") supaya depth + URL market benar.
 */

import { createHmac } from "node:crypto";
import { withDerivedFields } from "../calc";
import { normalizeContracts } from "../contracts";
import { fetchJson } from "../http";
import { createRateLimiter } from "../rate-limit";
import type {
  DerivedTicker,
  ExchangeAdapter,
  MarketInfo,
  TokenContract,
  OrderBookFetchResult,
  OrderBookLevel,
  RawResponse,
  TickerFetchResult,
} from "../types";
import { getSpotUrl } from "./spot-urls";
import { isLeveragedToken, isTokenizedStock } from "./stock-filter";

const BASE_URL = "https://indodax.com";
/** Host API private (TAPI v2) terpisah dari host publik. */
const PRIVATE_BASE_URL = "https://api.indodax.com";
/** Quote hasil normalisasi: semua pair tampil sebagai USDT. */
const OUTPUT_QUOTE = "USDT";
const USDT_IDR_KEY = "usdt_idr";
const schedule = createRateLimiter(100);

type MarketKind = "idr" | "usdt";

type IndodaxTicker = {
  buy?: string;
  sell?: string;
  last?: string;
  high?: string;
  low?: string;
  name?: string;
  server_time?: number;
  [key: string]: string | number | undefined;
};

type IndodaxPair = {
  id?: string;
  ticker_id?: string;
  base_currency?: string;
  traded_currency?: string;
  is_maintenance?: number;
  is_market_suspended?: number;
  disable_deposit?: boolean;
};

type IndodaxBook = {
  buy?: Array<Array<string>>;
  sell?: Array<Array<string>>;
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

async function indodaxGet<T>(
  path: string,
  opts: { signal?: AbortSignal; retries?: number } = {},
): Promise<ApiResponse<T>> {
  const url = `${BASE_URL}${path}`;
  const result = await schedule(() =>
    fetchJson<T>(url, { retries: opts.retries ?? 1, signal: opts.signal, timeoutMs: 25_000 }),
  );
  return { data: result.data, rawText: result.rawText, url };
}

function toLevels(rows: Array<Array<string>> | undefined, limit: number): OrderBookLevel[] {
  const out: OrderBookLevel[] = [];
  for (const row of rows ?? []) {
    const price = toNum(row?.[0]);
    const volume = toNum(row?.[1]);
    if (price == null || volume == null) continue;
    out.push({ price, volume, timestamp: null });
    if (out.length >= limit) break;
  }
  return out;
}

/** ticker_id "btc_idr" / "btc_usdt" -> base BTC, quote IDR/USDT. */
function splitTickerId(tickerId: string): { base: string; quote: string } {
  const lower = tickerId.toLowerCase();
  if (lower.endsWith("_idr")) {
    return { base: tickerId.slice(0, -4).toUpperCase(), quote: "IDR" };
  }
  if (lower.endsWith("_usdt")) {
    return { base: tickerId.slice(0, -5).toUpperCase(), quote: "USDT" };
  }
  const at = tickerId.lastIndexOf("_");
  if (at <= 0) return { base: tickerId.toUpperCase(), quote: "" };
  return { base: tickerId.slice(0, at).toUpperCase(), quote: tickerId.slice(at + 1).toUpperCase() };
}

/** Volume 24j base: kunci "vol_<traded>" (mis. vol_btc / vol_usdt). */
function baseVolumeOf(ticker: IndodaxTicker, base: string): number | null {
  return toNum(ticker[`vol_${base.toLowerCase()}`]);
}

/** Volume 24j quote: kunci "vol_<quote>" (mis. vol_idr / vol_usdt). */
function quoteVolumeOf(ticker: IndodaxTicker, quote: string): number | null {
  return toNum(ticker[`vol_${quote.toLowerCase()}`]);
}

/** Rate USDT/IDR untuk konversi, cache 60 detik biar tidak spam endpoint. */
let rateCache: { at: number; rate: number | null } = { at: 0, rate: null };
async function getUsdtIdrRate(): Promise<number | null> {
  const now = Date.now();
  if (rateCache.rate != null && now - rateCache.at < 60_000) return rateCache.rate;
  try {
    const result = await indodaxGet<{ ticker?: IndodaxTicker }>("/api/ticker/usdtidr", { retries: 0 });
    const rate = positiveOrNull(result.data?.ticker?.last);
    if (rate != null && rate > 0) {
      rateCache = { at: now, rate };
      return rate;
    }
  } catch (error) {
    console.warn("[indodax] gagal ambil rate usdt_idr:", error instanceof Error ? error.message : error);
  }
  return rateCache.rate;
}

// ---------- Status depo/wd + kontrak via API key read-only (opsional) ----------
// GET api.indodax.com/api/v2/capital/config/getall (TAPI v2, signed):
// depositAllEnable/withdrawAllEnable per koin + networkList per chain
// (depositEnable/withdrawEnable, withdrawFee, contractAddress). Pola MEXC.

type IndodaxNetwork = {
  network?: string;
  name?: string;
  depositEnable?: boolean;
  withdrawEnable?: boolean;
  contractAddress?: string;
};

type IndodaxCoinConfig = {
  coin?: string;
  name?: string;
  depositAllEnable?: boolean;
  withdrawAllEnable?: boolean;
  networkList?: IndodaxNetwork[];
};

type Funding = {
  depositEnabled: number;
  withdrawEnabled: number;
  chainstatusRaw: string;
  contracts: TokenContract[];
};

let loggedMissingKeys = false;

function readCredentials(): { apiKey: string; apiSecret: string } | null {
  const apiKey = process.env.INDODAX_API_KEY?.trim() ?? "";
  const apiSecret = process.env.INDODAX_API_SECRET?.trim() ?? "";
  if (!apiKey || !apiSecret) return null;
  return { apiKey, apiSecret };
}

function summarizeCoinConfig(coin: IndodaxCoinConfig): Funding {
  const networks = coin.networkList ?? [];
  const depositAll = coin.depositAllEnable === true;
  const withdrawAll = coin.withdrawAllEnable === true;
  let depositEnabled = 0;
  let withdrawEnabled = 0;
  const parts: string[] = [];
  for (const network of networks) {
    const label = (network.network || network.name || "?").trim() || "?";
    const deposit = network.depositEnable === true;
    const withdraw = network.withdrawEnable === true;
    if (deposit && depositAll) depositEnabled = 1;
    if (withdraw && withdrawAll) withdrawEnabled = 1;
    parts.push(`${label}: D${deposit && depositAll ? "✓" : "✗"} W${withdraw && withdrawAll ? "✓" : "✗"}`);
  }
  return {
    depositEnabled,
    withdrawEnabled,
    chainstatusRaw: parts.join(", "),
    contracts: normalizeContracts(
      networks.map((network) => ({
        chain: (network.network || network.name || "?").trim() || "?",
        contract: network.contractAddress ?? "",
      })),
    ),
  };
}

/** Ambil status depo/wd + kontrak via API key; null kalau tanpa key / gagal. */
async function fetchCoinFunding(): Promise<{ funding: Map<string, Funding>; raw: { endpoint: string; rawJson: string } | null }> {
  const creds = readCredentials();
  if (!creds) {
    if (!loggedMissingKeys) {
      loggedMissingKeys = true;
      console.log("[indodax] INDODAX_API_KEY/INDODAX_API_SECRET belum diisi, status depo/wd+kontrak dilewati");
    }
    return { funding: new Map(), raw: null };
  }
  try {
    const params = `timestamp=${Date.now()}&recvWindow=5000`;
    const signature = createHmac("sha256", creds.apiSecret).update(params).digest("hex");
    const href = `${PRIVATE_BASE_URL}/api/v2/capital/config/getall?${params}&signature=${signature}`;
    const result = await schedule(() =>
      fetchJson<IndodaxCoinConfig[]>(href, {
        retries: 1,
        timeoutMs: 25_000,
        headers: { "X-APIKEY": creds.apiKey, Accept: "application/json" },
      }),
    );
    const coins = Array.isArray(result.data) ? result.data : [];
    const funding = new Map<string, Funding>();
    for (const coin of coins) {
      const key = String(coin.coin ?? "").trim().toUpperCase();
      if (key) funding.set(key, summarizeCoinConfig(coin));
    }
    console.log(`[indodax] capital/config/getall: ${funding.size} koin (depo/wd + kontrak)`);
    return { funding, raw: { endpoint: href, rawJson: result.rawText } };
  } catch (error) {
    console.warn(
      "[indodax] gagal ambil capital/config/getall, depo/wd+kontrak dilewati:",
      error instanceof Error ? error.message : error,
    );
    return { funding: new Map(), raw: null };
  }
}

/** Ambil rate IDR->USDT dari /api/summaries (dipakai fetchTickers sekali jalan). */
function rateFromSummaries(tickersMap: Record<string, IndodaxTicker>): number {
  const usdt = tickersMap[USDT_IDR_KEY];
  const rate =
    positiveOrNull(usdt?.last) ??
    (positiveOrNull(usdt?.buy) != null && positiveOrNull(usdt?.sell) != null
      ? (positiveOrNull(usdt?.buy)! + positiveOrNull(usdt?.sell)!) / 2
      : null);
  if (rate == null) {
    throw new Error("Indodax: rate USDT/IDR tidak tersedia dari /api/summaries — konversi IDR tidak bisa dilakukan");
  }
  return rate;
}

function createFetchTickers(exchangeId: string, kind: MarketKind) {
  const suffix = kind === "idr" ? "_idr" : "_usdt";
  return async function fetchTickers(): Promise<TickerFetchResult> {
    const rawResponses: RawResponse[] = [];
    const [summaryRes, pairRes, fundingRes] = await Promise.all([
      indodaxGet<{ tickers?: Record<string, IndodaxTicker> }>("/api/summaries"),
      indodaxGet<IndodaxPair[]>("/api/pairs").catch((error) => {
        console.warn(
          `[${exchangeId}] gagal ambil /api/pairs, status pair/depo dilewati:`,
          error instanceof Error ? error.message : error,
        );
        return null;
      }),
      // Depo/wd + kontrak via API key read-only (opsional, pola MEXC).
      fetchCoinFunding(),
    ]);
    rawResponses.push({ endpoint: summaryRes.url, rawJson: summaryRes.rawText });
    if (pairRes) rawResponses.push({ endpoint: pairRes.url, rawJson: pairRes.rawText });
    if (fundingRes.raw) rawResponses.push(fundingRes.raw);

    const tickersMap = summaryRes.data?.tickers ?? {};
    // Rate hanya dibutuhkan pasar IDR (harga/volume dikonversi ke USDT).
    const rate = kind === "idr" ? rateFromSummaries(tickersMap) : null;

    const pairFlags = new Map<string, IndodaxPair>();
    for (const pair of Array.isArray(pairRes?.data) ? pairRes!.data : []) {
      const key = String(pair.ticker_id ?? "").trim().toLowerCase();
      if (key) pairFlags.set(key, pair);
    }

    const markets: MarketInfo[] = [];
    const rows: Array<{ rawSymbol: string; base: string; ticker: IndodaxTicker }> = [];
    let skippedOther = 0;
    for (const [tickerId, ticker] of Object.entries(tickersMap)) {
      const rawSymbol = String(tickerId).trim().toLowerCase();
      if (!rawSymbol || !ticker) continue;
      if (rawSymbol === USDT_IDR_KEY) continue; // pair rate sendiri tidak masuk daftar
      // Filter per jenis pasar: indodax-idr hanya *_idr, indodax-usdt hanya *_usdt.
      if (!rawSymbol.endsWith(suffix)) {
        skippedOther += 1;
        continue;
      }
      const { base } = splitTickerId(rawSymbol);
      if (!base) continue;
      const pair = pairFlags.get(rawSymbol);
      const maintenance = pair?.is_maintenance === 1 || pair?.is_market_suspended === 1;
      // Funding dari API key: depo/wd per koin + kontrak. Kalau tanpa key,
      // fallback flag depo level pair dari /api/pairs (wd tetap kosong).
      const funding = fundingRes.funding.get(base);
      const market: MarketInfo = {
        rawSymbol,
        base,
        // Tampil sebagai USDT: IDR dikonversi via rate internal, USDT native langsung.
        quote: OUTPUT_QUOTE,
        active: !maintenance,
        status: maintenance ? "maintenance" : "trading",
        isStock: isTokenizedStock({ base, rawSymbol }),
        isLeveraged: isLeveragedToken({ base, rawSymbol }),
        displayName: typeof ticker.name === "string" ? (ticker.name as string) : null,
        depositEnabled: funding ? funding.depositEnabled : pair ? (pair.disable_deposit === false ? 1 : 0) : undefined,
        withdrawEnabled: funding ? funding.withdrawEnabled : undefined,
        chainstatusRaw: funding ? funding.chainstatusRaw || null : null,
        contracts: funding && funding.contracts.length > 0 ? funding.contracts : undefined,
      };
      markets.push(market);
      rows.push({ rawSymbol, base, ticker });
    }
    if (skippedOther > 0)
      console.log(`[${exchangeId}] lewati ${skippedOther} pair pasar lain (${kind === "idr" ? "USDT" : "IDR"})`);
    if (rate != null) console.log(`[${exchangeId}] rate USDT/IDR internal: ${rate}`);

    const fetchedAt = new Date().toISOString();
    const stamp = toNum(tickersMap[USDT_IDR_KEY]?.server_time);
    const exchangeTimestamp = stamp != null && stamp > 0 ? new Date(stamp * 1000).toISOString() : null;
    const conv = (price: number | null) => (price != null && rate != null && price > 0 ? price / rate : price);
    const tickers: DerivedTicker[] = rows.map((row) =>
      withDerivedFields({
        exchange: exchangeId,
        rawSymbol: row.rawSymbol,
        base: row.base,
        quote: OUTPUT_QUOTE,
        last: conv(toNum(row.ticker.last)),
        bid: conv(positiveOrNull(row.ticker.buy)),
        ask: conv(positiveOrNull(row.ticker.sell)),
        bidSize: null,
        askSize: null,
        baseVolume24h: baseVolumeOf(row.ticker, row.base),
        quoteVolume24h: conv(quoteVolumeOf(row.ticker, kind === "idr" ? "IDR" : "USDT")),
        change24hPct: null, // summaries tidak menyertakan perubahan 24j
        exchangeTimestamp,
        fetchedAt,
      }),
    );
    return { tickers, markets, rawResponses };
  };
}

function createFetchOrderBook(exchangeId: string, kind: MarketKind) {
  return async function fetchOrderBook(rawSymbol: string, count = 5): Promise<OrderBookFetchResult> {
    // rawSymbol = ticker_id ("btc_idr"); depth pakai id tanpa underscore ("btcidr").
    const symbol = rawSymbol.trim().toLowerCase();
    const id = symbol.replace(/_/g, "");
    const limit = Math.max(1, count);
    const result = await indodaxGet<IndodaxBook>(`/api/depth/${encodeURIComponent(id)}`, {
      retries: 1,
    });
    const book = result.data ?? {};
    // Pasar IDR: harga depth dikonversi ke USDT supaya konsisten dengan ticker.
    let rate: number | null = null;
    if (kind === "idr") {
      rate = await getUsdtIdrRate();
      if (rate != null && rate > 0) console.log(`[${exchangeId}] depth ${symbol} dikonversi IDR->USDT rate ${rate}`);
    }
    const scale = (level: OrderBookLevel) =>
      rate != null && rate > 0 ? { ...level, price: level.price / rate } : level;
    return {
      endpoint: result.url,
      rawJson: result.rawText,
      orderbook: {
        exchange: exchangeId,
        rawSymbol: symbol,
        bids: toLevels(book.buy, limit).map(scale),
        asks: toLevels(book.sell, limit).map(scale),
        fetchedAt: new Date().toISOString(),
      },
    };
  };
}

function createIndodaxAdapter(id: string, name: string, kind: MarketKind): ExchangeAdapter {
  return {
    id,
    name,
    fetchTickers: createFetchTickers(id, kind),
    fetchOrderBook: createFetchOrderBook(id, kind),
    // URL market pakai raw symbol tanpa underscore ("btc_idr" -> /market/btcidr).
    spotUrl: (base, quote) => getSpotUrl(id, base, quote),
  };
}

/** Indodax IDR: ~412 pair pasar Rupiah, nilai dikonversi ke USDT via rate internal usdt_idr. */
export const indodaxIdrAdapter: ExchangeAdapter = createIndodaxAdapter("indodax-idr", "Indodax IDR", "idr");

/** Indodax USDT: 12 pair *_usdt native, tanpa konversi. */
export const indodaxUsdtAdapter: ExchangeAdapter = createIndodaxAdapter("indodax-usdt", "Indodax USDT", "usdt");
