/** Tipe bersama (server + client) untuk kolom DEX Pools. */

export type DexId =
  | "univ2"
  | "univ3"
  | "sushi"
  | "balancer"
  | "cow"
  | "pancakev2"
  | "pancakev3"
  | "raydium"
  | "orca"
  | "univ4"
  | "curve"
  | "thena"
  | "thenafusion"
  | "thenav3"
  | "biswap"
  | "meteora"
  | "quickswapv2"
  | "quickswapv3"
  | "pancakeinf"
  | "pumpswap";

export const DEX_LABELS: Record<DexId, string> = {
  univ2: "Uni V2",
  univ3: "Uni V3",
  sushi: "Sushi",
  balancer: "Balancer",
  cow: "CoW",
  pancakev2: "Pancake V2",
  pancakev3: "Pancake V3",
  raydium: "Raydium",
  orca: "Orca",
  univ4: "Uni V4",
  curve: "Curve",
  thena: "THENA",
  thenafusion: "THENA Fusion",
  thenav3: "THENA V3",
  biswap: "Biswap",
  meteora: "Meteora",
  quickswapv2: "QuickSwap V2",
  quickswapv3: "QuickSwap V3",
  pancakeinf: "Pancake Infinity",
  pumpswap: "PumpSwap",
};

export type DexPoolInfo = {
  dex: DexId;
  /** Alamat pool (V2 pair / V3 pool / Balancer pool). */
  pool: string;
  /** Balancer poolId (bytes32), kalau ada. */
  poolId?: string;
  /** Label pair, mis. "UNI/WETH". */
  pair: string;
  /** Alamat kontrak lawan (base token: WETH/USDC/USDT/DAI). */
  quoteToken: string;
  quoteSymbol: string;
  /** Fee tier dalam persen (0.3 = 0.3%). */
  feePct: number | null;
  /** Reserve/saldo token di pool (unit manusia). */
  reserveToken: number | null;
  /** Reserve/saldo base token di pool (unit manusia). */
  reserveQuote: number | null;
  /** Estimasi likuiditas sisi base dalam USD. */
  liquidityUsd: number | null;
  /**
   * Estimasi likuiditas AKTIF (USD) untuk gerak harga ±2% dari L di tick saat ini (V2/V3/Algebra/V4/Infinity).
   * Beda dengan liquidityUsd (TVL = total saldo, termasuk posisi di luar range). null = tidak bisa dihitung.
   */
  activeDepthUsd?: number | null;
  /** liquidityUsd sebenarnya estimasi kedalaman (V4/Infinity singleton: saldo per pool tidak ada). */
  liqIsDepth?: boolean;
  /** Likuiditas aktif sangat tipis dibanding TVL, atau impact quote ukuran ref > 50%. */
  thin?: boolean;
  /** V3: liquidity() mentah (string). */
  v3Liquidity?: string;
  /** Harga mid pool (USD per token), kalau bisa dihitung. */
  midUsd: number | null;
  /** Harga eksekusi riil jual token sebesar sizeUsd (USD per token). */
  execUsd: number | null;
  /** Price impact % (positif = lebih buruk) dibanding quote kecil. */
  impactPct: number | null;
  untradeable: boolean;
  note?: string;
  /**
   * Uniswap V4 / PancakeSwap Infinity CL: PoolKey (pool = poolId bytes32).
   * Infinity menambah poolManager + parameters (bytes32: bitmap hook 16 bit + tickSpacing).
   */
  v4Key?: { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string; poolManager?: string; parameters?: string };
  /** THENA classic (Solidly): pair stable (true) / volatile (false). */
  stable?: boolean;
  /** Curve: index koin token (i) & base (j) di pool, uint = get_dy(uint256,...) (cryptoswap) vs int128 (stableswap). */
  curveIdx?: { i: number; j: number; uint: boolean };
};

export type DexCowInfo = {
  ok: boolean;
  execUsd: number | null;
  buyToken: string;
  error?: string;
};

export type DexPoolsResult = {
  chain: string;
  /** Nama chain untuk tampilan (Ethereum / BNB Smart Chain / Solana). */
  chainName?: string;
  contract: string;
  symbol: string | null;
  decimals: number | null;
  sizeUsd: number;
  /** Harga referensi token (USD) untuk menentukan ukuran trade. */
  refUsd: number | null;
  refSource: string | null;
  pools: DexPoolInfo[];
  cow: DexCowInfo | null;
  /** DEX dengan harga mid terbaik (tertinggi) antar DEX. */
  bestDex: DexId | null;
  bestPool: string | null;
  /** Harga mid pool terbaik (USD). Nama lama dipertahankan untuk kompatibilitas. */
  bestExecUsd: number | null;
  bestMidUsd?: number | null;
  /** Selisih % harga mid terbaik vs terburuk antar DEX. */
  gapPct: number | null;
  /** Selisih % mid DEX terbaik vs quote CoW (positif = DEX lebih tinggi). */
  vsCowPct: number | null;
  /** DEX yang punya pool/quote tradable. */
  dexes: DexId[];
  fetchedAt: number;
  warnings: string[];
  /** true jika hop / PumpSwap / scan event masih dilanjutkan di latar belakang. */
  partial?: boolean;
  /**
   * true = hasil jalur cepat (tabel): probe pool + harga mid saja, tanpa quote eksekusi / hop / CoW.
   * Modal memakai detail penuh; jangan anggap `lite` sama dengan data lengkap.
   */
  lite?: boolean;
};

/** Timing satu sumber di /api/dex-pools (untuk log server + panel UI). */
export type DexSourceTiming = {
  source: string;
  ms: number;
  pools?: number;
  error?: string;
  cached?: boolean;
};

export type DexPoolTrace = {
  chain: string;
  contract: string;
  token: string;
  cached: boolean;
  detail?: boolean;
  partial?: boolean;
  totalMs: number;
  sources: DexSourceTiming[];
  errors: string[];
  poolCount: number;
  pricedCount?: number;
};

export type DexPoolsResponse =
  | { ok: true; result: DexPoolsResult; cached: boolean; trace?: DexPoolTrace }
  | { ok: false; code: "no-rpc" | "unsupported-chain" | "bad-request" | "error"; error: string; trace?: DexPoolTrace };

/** Pool di bawah likuiditas ini tidak ikut menentukan Best DEX / Gap (mid pool kering sering ngaco). */
const SUMMARY_MIN_LIQ_USD = 1_000;
/** Kedalaman ±2% pool full-range ≈ 1% TVL: skor kedalaman = activeDepthUsd, atau TVL × 1% kalau tidak ada. */
const FULL_RANGE_DEPTH_RATIO = 0.01;

/** Skor kedalaman yang bisa dibandingkan antar tipe pool (USD yang bisa dieksekusi untuk gerak ±2%). */
export function poolDepthScore(p: Pick<DexPoolInfo, "activeDepthUsd" | "liquidityUsd" | "liqIsDepth">): number | null {
  if (p.activeDepthUsd != null && Number.isFinite(p.activeDepthUsd)) return p.activeDepthUsd;
  if (p.liquidityUsd == null || !Number.isFinite(p.liquidityUsd)) return null;
  return p.liqIsDepth ? p.liquidityUsd : p.liquidityUsd * FULL_RANGE_DEPTH_RATIO;
}

/**
 * Best-per-DEX dari harga MID: per DEX ambil mid tertinggi di antara pool tradable yang likuiditasnya
 * >= SUMMARY_MIN_LIQ_USD (kalau tidak ada, pakai pool terdalam DEX itu). Lalu bandingkan antar DEX.
 */
export function summarizeMid(pools: DexPoolInfo[]): { best: DexPoolInfo | null; gapPct: number | null } {
  const byDex = new Map<DexId, DexPoolInfo[]>();
  for (const p of pools) {
    if (p.untradeable || p.midUsd == null || !(p.midUsd > 0)) continue;
    const list = byDex.get(p.dex) ?? [];
    list.push(p);
    byDex.set(p.dex, list);
  }
  let maxScore = 0;
  for (const list of byDex.values()) {
    for (const p of list) {
      if (p.thin) continue;
      const s = poolDepthScore(p) ?? 0;
      if (s > maxScore) maxScore = s;
    }
  }
  // "Dalam": tidak tipis, dan kedalaman >= max($10, 5% kedalaman terdalam) agar pool $2K tidak
  // mengalahkan pool $9.6M hanya karena mid-nya 3 bps lebih tinggi.
  const minDeep = Math.max(SUMMARY_MIN_LIQ_USD * FULL_RANGE_DEPTH_RATIO, maxScore * 0.05);
  const reps: DexPoolInfo[] = [];
  for (const list of byDex.values()) {
    const deep = list.filter((p) => !p.thin && (poolDepthScore(p) ?? 0) >= minDeep);
    if (!deep.length) continue; // DEX tanpa pool cukup dalam tidak ikut Best DEX / gap
    reps.push(deep.reduce((a, b) => ((b.midUsd ?? 0) > (a.midUsd ?? 0) ? b : a)));
  }
  if (!reps.length) {
    // fallback: pool terdalam per DEX (token yang semua pool-nya kecil)
    for (const list of byDex.values()) {
      reps.push(list.reduce((a, b) => ((poolDepthScore(b) ?? -1) > (poolDepthScore(a) ?? -1) ? b : a)));
    }
  }
  let best: DexPoolInfo | null = null;
  let worst: DexPoolInfo | null = null;
  for (const p of reps) {
    if (!best || (p.midUsd ?? 0) > (best.midUsd ?? 0)) best = p;
    if (!worst || (p.midUsd ?? 0) < (worst.midUsd ?? 0)) worst = p;
  }
  const gapPct = best && worst && best !== worst ? ((best.midUsd! - worst.midUsd!) / worst.midUsd!) * 100 : null;
  return { best, gapPct };
}

// ---------- simulasi beli/jual (on-demand dari tooltip) ----------

export type DexSimSide = "buy" | "sell";
/** Satuan input simulasi jual: USD (perilaku lama) atau jumlah token. Beli selalu USD. */
export type DexSimAmountUnit = "usd" | "token";

export type DexSimRow = {
  /** Harga eksekusi riil (USD per token) untuk ukuran simulasi. */
  execUsd: number | null;
  /** Price impact % (positif = lebih buruk) vs quote 1/100 ukuran. */
  impactPct: number | null;
  /** Jual mode USD: USD diterima. Beli: jumlah token diterima. Jual mode token: USD diterima (kalau ada). */
  result: number | null;
  /** Jual: jumlah base/quote pool yang diterima (USDT/WETH/WBNB, dll.). */
  outAmount?: number | null;
  outSymbol?: string | null;
  /** Nilai USD dari outAmount, kalau harga base diketahui. */
  outUsd?: number | null;
  note?: string;
};

export type DexSimResult = {
  chain: string;
  contract: string;
  side: DexSimSide;
  amountUsd: number;
  /** Input yang diminta user (USD atau jumlah token). */
  amount: number;
  amountUnit: DexSimAmountUnit;
  resultUnit: "USD" | "TOKEN";
  /** Key = dexPoolKey(pool). */
  rows: Record<string, DexSimRow>;
  cow: DexSimRow | null;
  bestKey: string | null;
  fetchedAt: number;
  warnings: string[];
};

export type DexSimResponse =
  | { ok: true; sim: DexSimResult; cached: boolean }
  | { ok: false; code: "no-rpc" | "unsupported-chain" | "bad-request" | "error"; error: string; trace?: DexPoolTrace };

/** Ubah jumlah token manusia ke satuan raw pakai desimal token (tanpa konversi USD). */
export function tokenAmountToRaw(amount: number | string, decimals: number): bigint {
  if (!Number.isFinite(decimals) || decimals < 0 || decimals > 36) return BigInt(0);
  let s: string;
  if (typeof amount === "number") {
    if (!Number.isFinite(amount) || amount <= 0) return BigInt(0);
    const raw = String(amount);
    s = /e/i.test(raw)
      ? amount.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: Math.min(decimals, 18) })
      : raw;
  } else {
    s = amount.trim().replace(",", ".");
  }
  if (!/^(?:\d+)(?:\.\d*)?$/.test(s) && !/^\.\d+$/.test(s)) return BigInt(0);
  const neg = s.startsWith("-");
  if (neg) return BigInt(0);
  const [intPart, frac = ""] = s.split(".");
  const fracPadded = (frac + "0".repeat(decimals)).slice(0, decimals);
  const whole = `${intPart || "0"}${fracPadded}`.replace(/^0+(?=\d)/, "") || "0";
  try {
    return BigInt(whole);
  } catch {
    return BigInt(0);
  }
}

export const DEX_SIM_COW_KEY = "cow";

export function dexPoolKey(p: Pick<DexPoolInfo, "dex" | "pool" | "pair">): string {
  return `${p.dex}:${p.pool}:${p.pair}`;
}

/** Label chain (hasil shortChainLabel) yang punya detektor. */
export const DEX_SUPPORTED_CHAINS = ["ERC20", "BEP20", "SOL", "POLYGON"] as const;

export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const SOLANA_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function isValidDexAddress(chain: string, address: string): boolean {
  return chain === "SOL" ? SOLANA_MINT_RE.test(address) : EVM_ADDRESS_RE.test(address);
}
