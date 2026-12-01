"use client";

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { FundingIcons } from "@/components/FundingIcons";
import { useOrderBook } from "@/components/OrderBookModal";
import { RelativeTime } from "@/components/RelativeTime";
import { useExchangeSettings } from "@/components/ExchangeSettings";
import { formatPct, formatPrice, formatUsdCompact } from "@/lib/format";
import { usePersistedState } from "@/lib/persist";
import type { PoolSummary } from "@/lib/pool-summary";

export type DbColId = "exchange" | "pair" | "last" | "bidask" | "vol" | "chg" | "dw" | "orderbook" | "upd";
export type DbColVisibility = Record<DbColId, boolean>;

export const DB_COLUMNS: Array<{ id: DbColId; label: string; num?: boolean; locked?: boolean }> = [
  { id: "exchange", label: "Exchange", locked: true },
  { id: "pair", label: "Pair" },
  { id: "last", label: "Harga", num: true },
  { id: "bidask", label: "Bid / Ask", num: true },
  { id: "vol", label: "Vol 24j", num: true },
  { id: "chg", label: "24j", num: true },
  { id: "dw", label: "D/W" },
  { id: "orderbook", label: "Orderbook" },
  { id: "upd", label: "Update" },
];
export const DB_COLUMNS_KEY = "arbit-pool-db-columns-v1";
export const DB_COLUMNS_DEFAULT: DbColVisibility = {
  exchange: true,
  pair: true,
  last: true,
  bidask: false,
  vol: true,
  chg: true,
  dw: true,
  orderbook: true,
  upd: true,
};

export function parseDbColumns(raw: unknown): DbColVisibility | null {
  if (!raw || typeof raw !== "object") return null;
  const next = { ...DB_COLUMNS_DEFAULT };
  for (const c of DB_COLUMNS) {
    const v = (raw as Record<string, unknown>)[c.id];
    if (typeof v === "boolean") next[c.id] = v;
  }
  next.exchange = true;
  return next;
}

const SUMMARY_TTL_MS = 60_000;
const summaryCache = new Map<string, { at: number; summary: PoolSummary }>();

function summaryKey(chain: string, contract: string, symbol: string): string {
  const addr = chain === "SOL" ? contract.trim() : contract.trim().toLowerCase();
  return `${chain}|${addr}|${symbol.trim().toUpperCase()}`;
}


function OrderBookGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" style={{ display: "inline", verticalAlign: "-1px" }}>
      <path d="M3 1.5A1.5 1.5 0 0 0 1.5 3v10A1.5 1.5 0 0 0 3 14.5h10.5V13H3a.5.5 0 0 1-.5-.5V3A.5.5 0 0 1 3 2.5h10.5V1.5H3z" />
      <path d="M5 5h6v1.1H5V5zm0 2.45h6v1.1H5v-1.1zM5 9.9h4v1.1H5V9.9z" />
    </svg>
  );
}

type SummaryState = { kind: "loading" } | { kind: "ok"; summary: PoolSummary } | { kind: "error"; error: string };

function DbTableSkeleton({ columns }: { columns: DbColVisibility }) {
  const shown = DB_COLUMNS.filter((c) => columns[c.id]);
  return (
    <table className="dex-pop-table" aria-busy="true" aria-label="Memuat data DB">
      <thead>
        <tr>
          {shown.map((c) => (
            <th key={c.id} className={c.num ? "num" : undefined}>
              {c.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {Array.from({ length: 6 }, (_, i) => (
          <tr key={i}>
            {shown.map((c) => (
              <td key={c.id} className={c.num ? "num" : undefined}>
                <span className={`dex-skel ${c.num ? "is-sm" : "is-md"}`} />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function PoolDbColumnPicker({
  columns,
  onChange,
  label = "Kolom",
}: {
  columns: DbColVisibility;
  onChange: Dispatch<SetStateAction<DbColVisibility>>;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="pool-db-cols" ref={ref} onMouseDown={(e) => e.stopPropagation()}>
      <button type="button" className="btn-ghost pool-db-cols-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {label}
      </button>
      {open ? (
        <div className="absolute right-0 z-30 mt-1 w-48 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-panel-2 p-2 shadow-xl">
          <p className="muted px-1 pb-2 text-[11px] uppercase tracking-wide">Tampilkan kolom</p>
          {DB_COLUMNS.map((c) => (
            <label
              key={c.id}
              className={`flex items-center gap-2 rounded px-1 py-1.5 text-xs text-foreground hover:bg-hover ${c.locked ? "opacity-60" : "cursor-pointer"}`}
            >
              <input
                type="checkbox"
                className="accent-foreground"
                checked={columns[c.id]}
                disabled={c.locked}
                onChange={(e) => onChange((prev) => ({ ...prev, [c.id]: e.target.checked, exchange: true }))}
              />
              {c.label}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function PoolDbSummary({
  chain,
  contract,
  symbol,
  nonce = 0,
  compact = false,
  hideChrome = false,
  viewExchange = null,
  columns: columnsProp,
  onColumnsChange,
  openOrderBook: openOrderBookProp,
}: {
  chain: string;
  contract: string;
  symbol?: string | null;
  nonce?: number;
  compact?: boolean;
  /** Modal tabel utama: tanpa judul/meta, pemilih Kolom diluar (top bar). */
  hideChrome?: boolean;
  /** Jika diisi (tampilan satu exchange di tabel utama), hanya tampilkan exchange itu. */
  viewExchange?: string | null;
  columns?: DbColVisibility;
  onColumnsChange?: Dispatch<SetStateAction<DbColVisibility>>;
  openOrderBook?: (exchange: string, rawSymbol: string, label?: string) => Promise<void>;
}) {
  const localBook = useOrderBook();
  const openOrderBook = openOrderBookProp ?? localBook.openOrderBook;
  const { isDisabled } = useExchangeSettings();
  const [internalColumns, setInternalColumns] = usePersistedState<DbColVisibility>(DB_COLUMNS_KEY, DB_COLUMNS_DEFAULT, parseDbColumns);
  const controlled = columnsProp != null && onColumnsChange != null;
  const columns = controlled ? columnsProp : internalColumns;
  const setColumns = controlled ? onColumnsChange : setInternalColumns;
  const hint = (symbol ?? "").trim();
  const key = summaryKey(chain, contract, hint);
  const cached = summaryCache.get(key);
  const [state, setState] = useState<SummaryState>(() =>
    cached && Date.now() - cached.at < SUMMARY_TTL_MS ? { kind: "ok", summary: cached.summary } : { kind: "loading" },
  );

  useEffect(() => {
    let alive = true;
    const hit = summaryCache.get(key);
    if (hit && Date.now() - hit.at < SUMMARY_TTL_MS && nonce === 0) {
      setState({ kind: "ok", summary: hit.summary });
      return () => {
        alive = false;
      };
    }
    setState({ kind: "loading" });
    const q = new URLSearchParams({ chain, contract });
    if (hint) q.set("symbol", hint);
    fetch(`/api/pool-summary?${q}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d: { ok: boolean; summary?: PoolSummary; error?: string }) => {
        if (!alive) return;
        if (d.ok && d.summary) {
          summaryCache.set(key, { at: Date.now(), summary: d.summary });
          setState({ kind: "ok", summary: d.summary });
        } else {
          setState({ kind: "error", error: d.error ?? "gagal" });
        }
      })
      .catch((e) => alive && setState({ kind: "error", error: e instanceof Error ? e.message : String(e) }));
    return () => {
      alive = false;
    };
  }, [chain, contract, hint, key, nonce]);

  const picker = hideChrome ? null : <PoolDbColumnPicker columns={columns} onChange={setColumns} />;

  const modal = openOrderBookProp ? null : localBook.orderBookModal;

  if (state.kind === "loading") {
    if (hideChrome) {
      return (
        <div className="dex-pop-db">
          <div className="pool-db">
            <div className="pool-db-scroll">
              <DbTableSkeleton columns={columns} />
            </div>
          </div>
          {modal}
        </div>
      );
    }
    return (
      <div className={compact ? "dex-pop-db" : undefined}>
        <div className="pool-db pool-db-msg muted">DB: memuat…</div>
        {modal}
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div className={compact ? "dex-pop-db" : undefined}>
        <div className="pool-db pool-db-msg down">DB: {state.error}</div>
        {modal}
      </div>
    );
  }
  const s = state.summary;
  if (s.matchedBy === "none" || s.rows.length === 0) {
    return (
      <div className={compact ? "dex-pop-db" : undefined}>
        <div className="pool-db pool-db-msg muted">
          <b>DB kita:</b> tidak ada di DB kita
          {s.matchedBy === "none" ? " (kontrak ini tidak ditemukan di data exchange)." : ` (simbol ${s.symbols.join(", ")} tidak punya ticker).`}
        </div>
        {modal}
      </div>
    );
  }
  const viewId = (viewExchange ?? "").trim().toLowerCase();
  const visibleRows = s.rows.filter((r) => {
    if (isDisabled(r.exchange)) return false;
    if (viewId) return r.exchange.trim().toLowerCase() === viewId;
    return true;
  });
  if (visibleRows.length === 0) {
    return (
      <div className={compact ? "dex-pop-db" : undefined}>
        <div className="pool-db pool-db-msg muted">
          <b>DB kita:</b> tidak ada di exchange yang sedang aktif di tabel utama.
        </div>
        {modal}
      </div>
    );
  }
  const hasSymbolOnly = visibleRows.some((r) => r.match === "symbol");
  const shown = DB_COLUMNS.filter((c) => columns[c.id]);
  return (
    <div className={compact ? "dex-pop-db" : undefined}>
      <div className="pool-db">
        {hideChrome ? null : (
        <div className="pool-db-head">
          <span className="pool-db-title">DB kita</span>
          <span className="pool-db-sym">{s.symbols.join(" / ")}</span>
          <span className="pool-db-note">
            {visibleRows.length} exchange
            <span className="pool-db-dot">·</span>
            {s.matchedBy === "contract" ? "cocok via kontrak" : "via simbol (kontrak tidak ditemukan)"}
          </span>
          {picker}
        </div>
        )}
        <div className="pool-db-scroll">
          <table className={compact || hideChrome ? "dex-pop-table" : "tickers-table w-full border-separate border-spacing-0 text-left"}>
            <thead>
              <tr>
                {shown.map((c) => (
                  <th
                    key={c.id}
                    className={c.num ? "num text-right" : undefined}
                    title={c.id === "dw" ? "Deposit / Withdraw" : undefined}
                  >
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((r) => {
                const chgCls =
                  r.change24hPct == null || !Number.isFinite(r.change24hPct)
                    ? "muted"
                    : r.change24hPct > 0
                      ? "up"
                      : r.change24hPct < 0
                        ? "down"
                        : "";
                return (
                  <tr key={`${r.exchange}|${r.rawSymbol}`}>
                    {shown.map((c) => {
                      switch (c.id) {
                        case "exchange":
                          return (
                            <td key={c.id} className="whitespace-nowrap">
                              <span>{r.exchangeName}</span>
                              {r.match === "contract" ? (
                                <span className="pool-db-tag" title="Exchange mencatat kontrak ini">kontrak</span>
                              ) : (
                                <span className="pool-db-tag pool-db-tag-weak" title="Cuma simbol sama; exchange tidak memberi kontrak untuk chain ini">simbol</span>
                              )}
                            </td>
                          );
                        case "pair":
                          return (
                            <td key={c.id} className="whitespace-nowrap">
                              {r.base}/{r.quote}
                            </td>
                          );
                        case "last":
                          return (
                            <td key={c.id} className="num text-right whitespace-nowrap">
                              {formatPrice(r.last)}
                            </td>
                          );
                        case "bidask":
                          return (
                            <td key={c.id} className="num text-right whitespace-nowrap">
                              {formatPrice(r.bid)} / {formatPrice(r.ask)}
                            </td>
                          );
                        case "vol":
                          return (
                            <td key={c.id} className="num text-right whitespace-nowrap">
                              {formatUsdCompact(r.quoteVolume24h)}
                            </td>
                          );
                        case "chg":
                          return (
                            <td key={c.id} className="num text-right whitespace-nowrap">
                              <span className={chgCls}>{formatPct(r.change24hPct)}</span>
                            </td>
                          );
                        case "dw":
                          return (
                            <td key={c.id}>
                              <FundingIcons
                                depositEnabled={r.deposit == null ? null : r.deposit ? 1 : 0}
                                withdrawEnabled={r.withdraw == null ? null : r.withdraw ? 1 : 0}
                              />
                            </td>
                          );
                        case "orderbook":
                          return (
                            <td key={c.id} className="num">
                              <button
                                type="button"
                                className="pool-db-ob"
                                title={`Orderbook ${r.exchangeName}`}
                                aria-label={`Orderbook ${r.exchangeName}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void openOrderBook(r.exchange, r.rawSymbol, r.exchangeName);
                                }}
                              >
                                <OrderBookGlyph />
                              </button>
                            </td>
                          );
                        case "upd":
                          return (
                            <td key={c.id} className="muted whitespace-nowrap">
                              <RelativeTime value={r.fetchedAt} />
                            </td>
                          );
                      }
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!compact || hasSymbolOnly || s.skippedOtherToken > 0 ? (
          <div className="pool-db-foot">
            Data tersimpan di DB lokal (bukan live)
            {hasSymbolOnly ? "; baris “simbol” = belum terverifikasi kontraknya" : ""}
            {s.skippedOtherToken > 0 ? ` · ${s.skippedOtherToken} exchange disembunyikan (simbol sama tapi kontrak beda)` : ""}.
          </div>
        ) : null}
      </div>
      {modal}
    </div>
  );
}
