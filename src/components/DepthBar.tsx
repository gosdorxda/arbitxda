"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { formatRelativeId, formatUsdPrecise } from "@/lib/format";

export type DepthView = {
  status: "idle" | "loading" | "ok" | "error" | "stale";
  bidUsd: number | null;
  askUsd: number | null;
  at?: number;
};

export type DepthProgress = {
  running: boolean;
  page: number | null;
  done: number;
  total: number;
  queued: number;
  failed: number;
  staleCount: number;
  lastUpdated: number | null;
};

export type DepthLookup = {
  getDepth: (exchange: string, rawSymbol: string) => DepthView;
  progress: DepthProgress;
  retryFailed: () => void;
  retryOne: (exchange: string, rawSymbol: string) => void;
};

const emptyProgress: DepthProgress = {
  running: false,
  page: null,
  done: 0,
  total: 0,
  queued: 0,
  failed: 0,
  staleCount: 0,
  lastUpdated: null,
};

const DepthContext = createContext<DepthLookup>({
  getDepth: () => ({ status: "idle", bidUsd: null, askUsd: null }),
  progress: emptyProgress,
  retryFailed: () => {},
  retryOne: () => {},
});

export function DepthProvider({ value, children }: { value: DepthLookup; children: ReactNode }) {
  return <DepthContext.Provider value={value}>{children}</DepthContext.Provider>;
}

export function DepthCell({ exchange, rawSymbol }: { exchange: string; rawSymbol: string }) {
  const { getDepth, retryOne, progress } = useContext(DepthContext);
  const view = getDepth(exchange, rawSymbol);
  if (view.status === "loading") {
    return (
      <div className="depth-bar-wrap">
        <DepthSkeleton />
        <span className="depth-stale-hint">&nbsp;</span>
      </div>
    );
  }
  if (view.status === "error") {
    return (
      <div className="depth-bar-wrap depth-bar-error">
        <span className="muted">-</span>
        <button
          type="button"
          className="depth-retry-btn"
          title="Coba lagi"
          aria-label="Coba lagi"
          disabled={progress.running}
          onClick={() => retryOne(exchange, rawSymbol)}
        >
          ↻
        </button>
      </div>
    );
  }
  if (view.status === "idle" || (view.bidUsd == null && view.askUsd == null)) {
    return (
      <div className="depth-bar-wrap">
        <span className="muted">-</span>
        <span className="depth-stale-hint">&nbsp;</span>
      </div>
    );
  }
  const stale = view.status === "stale";
  const updated = view.at ? formatRelativeId(new Date(view.at).toISOString()) : "";
  return (
    <div className={stale ? "depth-bar-wrap depth-bar-stale" : "depth-bar-wrap"} title={stale ? `Data lama · update ${updated}` : undefined}>
      <DepthBar bidUsd={view.bidUsd ?? 0} askUsd={view.askUsd ?? 0} />
      <span className="depth-stale-hint">{stale ? "data lama" : "\u00a0"}</span>
    </div>
  );
}

export function DepthSkeleton() {
  return (
    <div className="depth-bar-cell" aria-hidden="true">
      <div className="flex justify-between">
        <span className="inline-block h-2.5 w-8 animate-pulse rounded bg-panel-2" />
        <span className="inline-block h-2.5 w-8 animate-pulse rounded bg-panel-2" />
      </div>
      <div className="mt-0.5 h-1.5 animate-pulse rounded-full bg-panel-2" />
    </div>
  );
}

export function DepthBar({
  bidUsd,
  askUsd,
  format = formatUsdPrecise,
  title,
}: {
  bidUsd: number;
  askUsd: number;
  /** Formatter angka (default USD presisi: nilai kecil tidak dibulatkan ke $0). */
  format?: (value: number) => string;
  title?: string;
}) {
  const bid = Number.isFinite(bidUsd) ? Math.max(0, bidUsd) : 0;
  const ask = Number.isFinite(askUsd) ? Math.max(0, askUsd) : 0;
  const total = bid + ask;
  const bidPct = total > 0 ? (bid / total) * 100 : 50;
  const askPct = total > 0 ? (ask / total) * 100 : 50;
  return (
    <div className="depth-bar-cell" title={title ?? `Bid ${format(bid)} · Ask ${format(ask)} (top 5)`}>
      <div className="flex items-baseline justify-between gap-1 text-[10px] leading-none">
        <span className="num up">{format(bid)}</span>
        <span className="num down">{format(ask)}</span>
      </div>
      <div className="mt-0.5 flex h-1.5 overflow-hidden rounded-full bg-panel-2">
        <span className="depth-bar-bid h-full shrink-0" style={{ width: `${bidPct}%` }} />
        <span className="depth-bar-ask h-full shrink-0" style={{ width: `${askPct}%` }} />
      </div>
    </div>
  );
}

/**
 * Toast pojok kanan atas untuk progres depth.
 * Status bar lama (baris penuh "Depth siap · halaman 1 · 25/25 selesai · update 1 menit lalu")
 * memakan satu baris tinggi tabel; sekarang ringkasannya muncul sebagai toast yang hilang sendiri.
 * Bisa dipakai lewat DepthContext (tabel utama) atau lewat prop `progress` (halaman Manifest,
 * yang memakai lookup depth sendiri berbasis tickerId).
 */
export function DepthStatusToast({ progress: progressOverride }: { progress?: DepthProgress } = {}) {
  const contextProgress = useContext(DepthContext).progress;
  const progress = progressOverride ?? contextProgress;
  const [visible, setVisible] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const busy = progress.running || progress.queued > 0;
  // Teks ringkas: satu kalimat, bukan rangkaian bagian.
  const text = busy
    ? `Depth ${progress.done}/${progress.total}${progress.failed > 0 ? ` · ${progress.failed} gagal` : ""}`
    : progress.failed > 0 && progress.done === 0
      ? `Depth gagal ${progress.failed} pair`
      : progress.done > 0
        ? `Depth siap · ${progress.done}/${progress.total} pair`
        : "";

  useEffect(() => {
    if (!text) {
      setVisible(false);
      return;
    }
    setVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    if (busy) return;
    // Setelah selesai, toast menutup sendiri.
    hideTimer.current = setTimeout(() => setVisible(false), 2600);
    return () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    };
  }, [text, busy]);

  useEffect(
    () => () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    },
    [],
  );

  if (!text) return null;
  const tone = busy ? "is-busy" : progress.failed > 0 && progress.done === 0 ? "is-error" : "is-done";
  return (
    <div className={`app-toast ${tone}${visible ? " is-visible" : ""}`} role="status" aria-live="polite">
      {busy ? <span className="app-toast-spinner" aria-hidden="true" /> : null}
      <span className="app-toast-text">{text}</span>
    </div>
  );
}
