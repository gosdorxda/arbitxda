/**
 * Ringkasan DB untuk satu kontrak token (server-only, read-only): token ini ada di exchange mana, harganya berapa.
 * Cocokkan kontrak (tanpa peduli huruf besar/kecil; checksum EVM diabaikan) -> market (exchange, base)
 * -> semua ticker base itu. Tidak memanggil exchange live; semua angka dari tickers_latest.
 */
import { parseContractsJson, shortChainLabel } from "./contracts";
import { getDb } from "./db";
import { getEnabledExchanges } from "./env";

export type PoolSummaryRow = {
  exchange: string;
  exchangeName: string;
  rawSymbol: string;
  base: string;
  quote: string;
  last: number | null;
  bid: number | null;
  ask: number | null;
  quoteVolume24h: number | null;
  change24hPct: number | null;
  stale: boolean;
  deposit: boolean | null;
  withdraw: boolean | null;
  fetchedAt: string;
  /** contract = kontrak cocok persis; symbol = cuma simbol sama (exchange tidak memberi kontrak untuk chain ini). */
  match: "contract" | "symbol";
  /** Kontrak yang dicatat exchange untuk chain yang sama (kalau ada). */
  chains: string[];
};

export type PoolSummary = {
  contract: string;
  chain: string;
  /** Simbol hasil pencocokan kontrak (atau fallback dari input). */
  symbols: string[];
  matchedBy: "contract" | "symbol" | "none";
  rows: PoolSummaryRow[];
  /** Exchange yang punya simbol sama tapi kontraknya BEDA (token lain), tidak ditampilkan. */
  skippedOtherToken: number;
};

function norm(chain: string, address: string): string {
  const a = address.trim();
  return chain === "SOL" ? a : a.toLowerCase();
}

function toBool(v: number | null | undefined): boolean | null {
  return v == null ? null : v === 1;
}

export function getPoolSummary(chain: string, contract: string, symbolHint?: string | null): PoolSummary {
  const db = getDb();
  const target = norm(chain, contract);
  const sameChain = (label: string) => shortChainLabel(label) === chain;

  // 1) kontrak -> market (LIKE hanya penyaring kasar; cocok persis dicek di JS)
  const cand = db
    .prepare(
      `SELECT exchange, raw_symbol, base, contracts_json FROM markets
       WHERE contracts_json IS NOT NULL AND instr(lower(contracts_json), ?) > 0`,
    )
    .all(contract.trim().toLowerCase()) as Array<{ exchange: string; raw_symbol: string; base: string; contracts_json: string }>;
  const strong = new Set<string>();
  const symbols = new Set<string>();
  for (const m of cand) {
    const list = parseContractsJson(m.contracts_json) ?? [];
    if (list.some((c) => norm(chain, c.contract) === target && sameChain(c.chain))) {
      strong.add(`${m.exchange}|${m.raw_symbol}`);
      symbols.add(m.base.trim().toUpperCase());
    }
  }
  let matchedBy: PoolSummary["matchedBy"] = symbols.size > 0 ? "contract" : "none";
  const hint = (symbolHint ?? "").trim().toUpperCase();
  if (symbols.size === 0 && hint) {
    symbols.add(hint);
    matchedBy = "symbol";
  }
  const out: PoolSummary = { contract, chain, symbols: [...symbols], matchedBy, rows: [], skippedOtherToken: 0 };
  if (symbols.size === 0) return out;

  // 2) semua ticker dengan simbol itu
  const marks = [...symbols].map(() => "?").join(",");
  const tickers = db
    .prepare(
      `SELECT t.exchange, e.name AS exchange_name, t.raw_symbol, t.base, t.quote, t.last, t.bid, t.ask,
              t.quote_volume_24h, t.change_24h_pct, t.stale, t.fetched_at,
              m.deposit_enabled AS m_dep, m.withdraw_enabled AS m_wd, t.deposit_enabled AS t_dep, t.withdraw_enabled AS t_wd,
              m.contracts_json AS contracts_json
       FROM tickers_latest t
       LEFT JOIN markets m ON m.exchange = t.exchange AND m.raw_symbol = t.raw_symbol
       LEFT JOIN exchanges e ON e.id = t.exchange
       WHERE upper(t.base) IN (${marks}) AND (m.active IS NULL OR m.active = 1)`,
    )
    .all(...symbols) as Array<{
    exchange: string;
    exchange_name: string | null;
    raw_symbol: string;
    base: string;
    quote: string;
    last: number | null;
    bid: number | null;
    ask: number | null;
    quote_volume_24h: number | null;
    change_24h_pct: number | null;
    stale: number;
    fetched_at: string;
    m_dep: number | null;
    m_wd: number | null;
    t_dep: number | null;
    t_wd: number | null;
    contracts_json: string | null;
  }>;

  const enabled = new Set(getEnabledExchanges());
  const skippedEx = new Set<string>();
  for (const t of tickers) {
    if (!enabled.has(t.exchange.trim().toLowerCase())) continue;
    const isStrong = strong.has(`${t.exchange}|${t.raw_symbol}`);
    const list = parseContractsJson(t.contracts_json) ?? [];
    const onChain = list.filter((c) => sameChain(c.chain));
    if (!isStrong && matchedBy === "contract" && onChain.length > 0) {
      // Exchange mencatat kontrak lain di chain ini -> token berbeda (bentrok simbol).
      skippedEx.add(t.exchange);
      continue;
    }
    out.rows.push({
      exchange: t.exchange,
      exchangeName: t.exchange_name ?? t.exchange,
      rawSymbol: t.raw_symbol,
      base: t.base,
      quote: t.quote,
      last: t.last,
      bid: t.bid,
      ask: t.ask,
      quoteVolume24h: t.quote_volume_24h,
      change24hPct: t.change_24h_pct,
      stale: t.stale === 1,
      deposit: toBool(t.m_dep ?? t.t_dep),
      withdraw: toBool(t.m_wd ?? t.t_wd),
      fetchedAt: t.fetched_at,
      match: isStrong ? "contract" : "symbol",
      chains: [...new Set(onChain.map((c) => shortChainLabel(c.chain)))],
    });
  }
  out.skippedOtherToken = skippedEx.size;
  // USDT menang atas USD per exchange (aturan proyek), lalu urut harga tertinggi dulu.
  const bestPerEx = new Map<string, PoolSummaryRow>();
  for (const r of out.rows) {
    const key = `${r.exchange}|${r.base.toUpperCase()}`;
    const cur = bestPerEx.get(key);
    if (!cur || (cur.quote !== "USDT" && r.quote === "USDT")) bestPerEx.set(key, r);
  }
  out.rows = [...bestPerEx.values()].sort((a, b) => (b.last ?? -1) - (a.last ?? -1));
  return out;
}
