"use client";

import { createContext, useContext } from "react";
import { usePersistedState } from "@/lib/persist";

export type PriceMode = "bidask" | "last";

const PRICE_MODE_KEY = "arbit.price-mode";

type PriceModeContextValue = {
  mode: PriceMode;
  setMode: (mode: PriceMode) => void;
};

const PriceModeContext = createContext<PriceModeContextValue>({
  mode: "bidask",
  setMode: () => undefined,
});

/**
 * Mode harga global: "bidask" = gap dihitung dari harga eksekusi nyata
 * (beli di ask termurah, jual di bid termahal); "last" = harga last trad terakhir.
 * Dipakai Scanner, popover "Ada di" (tabel utama), dan gap CEX Manifest —
 * satu toggle di header mengubah semuanya.
 */
export function PriceModeProvider({ children }: { children: React.ReactNode }) {
  const [mode, setValue] = usePersistedState<PriceMode>(
    PRICE_MODE_KEY,
    "bidask",
    (raw) => (raw === "bidask" || raw === "last" ? raw : null),
  );
  const setMode = (next: PriceMode) => setValue(next);
  return <PriceModeContext.Provider value={{ mode, setMode }}>{children}</PriceModeContext.Provider>;
}

export function usePriceMode(): PriceModeContextValue {
  return useContext(PriceModeContext);
}

/** Toggle Last/Bid-Ask untuk header — tampil di semua halaman. */
export function PriceModeToggle() {
  const { mode, setMode } = usePriceMode();
  return (
    <button
      type="button"
      className="btn-ghost !h-8 !px-2.5"
      title={
        mode === "bidask"
          ? "Sekarang: gap dihitung dari harga eksekusi nyata (beli di ask termurah, jual di bid termahal). Klik untuk pakai harga last."
          : "Sekarang: gap dihitung dari harga last (trade terakhir). Klik untuk pakai harga eksekusi bid/ask."
      }
      aria-pressed={mode === "bidask"}
      onClick={() => setMode(mode === "bidask" ? "last" : "bidask")}
    >
      <span className={`text-[12px] ${mode === "bidask" ? "text-foreground" : "text-muted"}`}>Bid/Ask</span>
      <span className="text-[11px] text-muted">/</span>
      <span className={`text-[12px] ${mode === "last" ? "text-foreground" : "text-muted"}`}>Last</span>
    </button>
  );
}