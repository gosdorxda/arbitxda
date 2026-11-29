/**
 * Konfigurasi + tipe bersama (server + client) untuk fitur Swap langsung ke satu pool DEX.
 * Single-pool saja (tanpa routing): V2 = swapExactTokensForTokens path [tokenIn, tokenOut],
 * V3 = exactInputSingle dengan fee tier pool (dibungkus multicall(deadline, data)).
 * Semua tanda tangan di MetaMask; app tidak pernah memegang private key.
 */
import type { DexId, DexPoolInfo, DexSimSide } from "./dex-pools-types";

export type SwapKind = "v2" | "v3" | "balancer";

/** router = kontrak yang dipanggil + spender approve (Balancer: Vault). factory kosong untuk Balancer (verifikasi via Vault.getPool). */
export type SwapDexConfig = { kind: SwapKind; router: string; factory: string };

export const BALANCER_V2_VAULT = "0xBA12222222228d8Ba445958a75a0704d566BF2C8";

/** Selector fungsi swap yang boleh diestimasi server (allowlist ketat). */
export const SWAP_SELECTORS: Record<SwapKind, string> = {
  v2: "38ed1739", // swapExactTokensForTokens(uint256,uint256,address[],address,uint256)
  v3: "5ae401dc", // multicall(uint256,bytes[])
  balancer: "52bbbe29", // Vault.swap(SingleSwap,FundManagement,uint256,uint256)
};

export type SwapChainKey = "ERC20" | "BEP20" | "POLYGON";

export type SwapChainConfig = {
  key: SwapChainKey;
  name: string;
  chainIdHex: string;
  chainId: number;
  nativeSymbol: string;
  explorer: string;
  dexes: Partial<Record<DexId, SwapDexConfig>>;
};

/** Alamat router resmi (dokumentasi Uniswap / Sushi / PancakeSwap / QuickSwap; Biswap dari BscScan "Biswap: Router"). Factory sama dengan dex-pools.ts. */
export const SWAP_CHAINS: Record<SwapChainKey, SwapChainConfig> = {
  ERC20: {
    key: "ERC20",
    name: "Ethereum",
    chainIdHex: "0x1",
    chainId: 1,
    nativeSymbol: "ETH",
    explorer: "https://etherscan.io",
    dexes: {
      univ2: { kind: "v2", router: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D", factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f" },
      sushi: { kind: "v2", router: "0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F", factory: "0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac" },
      // Uniswap SwapRouter02 (exactInputSingle tanpa deadline di struct; deadline via multicall)
      univ3: { kind: "v3", router: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984" },
      // Balancer V2: swap single-pool lewat Vault.swap (GIVEN_IN); approve ke Vault.
      balancer: { kind: "balancer", router: "0xBA12222222228d8Ba445958a75a0704d566BF2C8", factory: "" },
    },
  },
  BEP20: {
    key: "BEP20",
    name: "BNB Smart Chain",
    chainIdHex: "0x38",
    chainId: 56,
    nativeSymbol: "BNB",
    explorer: "https://bscscan.com",
    dexes: {
      pancakev2: { kind: "v2", router: "0x10ED43C718714eb63d5aA57B78B54704E256024E", factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73" },
      // PancakeSwap V3 SmartRouter (antarmuka IV3SwapRouter sama dengan SwapRouter02)
      pancakev3: { kind: "v3", router: "0x13f4EA83D0bd40E75C8222255bc855a974568Dd4", factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865" },
      // Uniswap V3 BNB: SwapRouter02 + UniswapV3Factory (docs.uniswap.org v3 BNB deployments), pola sama dengan ETH univ3.
      univ3: { kind: "v3", router: "0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2", factory: "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7" },
      // Biswap V2 router (BiswapRouter02, router.factory() == factory). Antarmuka swapExactTokensForTokens sama dengan UniV2.
      biswap: { kind: "v2", router: "0x3a6d8cA21D1CF76F653A67577FA0D27453350dD8", factory: "0x858E3312ed3A876947EA49d572A7C42DE08af7EE" },
    },
  },
  POLYGON: {
    key: "POLYGON",
    name: "Polygon",
    chainIdHex: "0x89",
    chainId: 137,
    nativeSymbol: "POL",
    explorer: "https://polygonscan.com",
    dexes: {
      // QuickSwap V2 router (docs.quickswap.exchange, router.factory() == factory)
      quickswapv2: { kind: "v2", router: "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff", factory: "0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32" },
    },
  },
};

/** Parameter wallet_addEthereumChain (hanya dipakai kalau MetaMask belum punya BSC). RPC publik resmi BNB Chain. */
export const ADD_CHAIN_PARAMS: Record<string, unknown> = {
  "0x38": {
    chainId: "0x38",
    chainName: "BNB Smart Chain",
    nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
    rpcUrls: ["https://bsc-dataseed.bnbchain.org"],
    blockExplorerUrls: ["https://bscscan.com"],
  },
  "0x89": {
    chainId: "0x89",
    chainName: "Polygon Mainnet",
    nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 },
    rpcUrls: ["https://polygon-bor-rpc.publicnode.com", "https://polygon-rpc.com"],
    blockExplorerUrls: ["https://polygonscan.com"],
  },
};

export function getSwapDex(chain: string, dex: DexId): { chain: SwapChainConfig; dex: SwapDexConfig } | null {
  const c = SWAP_CHAINS[chain as SwapChainKey];
  const d = c?.dexes[dex];
  return c && d ? { chain: c, dex: d } : null;
}

export function isSwapEligible(chain: string, dex: DexId, poolId?: string | null): boolean {
  if (getSwapDex(chain, dex) == null) return false;
  return dex !== "balancer" || /^0x[0-9a-fA-F]{64}$/.test(poolId ?? "");
}

/**
 * True kalau baris pool bisa di-swap lewat tombol Swap kita (MetaMask, single pool).
 * False untuk: DEX/chain tidak didukung (CoW, Raydium, Orca, Solana, dll),
 * Balancer tanpa poolId 32-byte, pool untradeable, likuiditas 0/kosong, atau tidak ada quote (midUsd).
 */
export function isPoolSwappable(chain: string, pool: DexPoolInfo): boolean {
  if (pool.untradeable) return false;
  if (!isSwapEligible(chain, pool.dex, pool.poolId)) return false;
  if (pool.liquidityUsd == null || !Number.isFinite(pool.liquidityUsd) || pool.liquidityUsd <= 0) return false;
  if (pool.midUsd == null || !Number.isFinite(pool.midUsd) || pool.midUsd <= 0) return false;
  if (!pool.quoteToken) return false;
  return true;
}

/** Jumlah baris (pool + CoW) yang tidak bisa di-swap lewat tombol Swap kita. CoW selalu dihitung. */
export function countUnswappableRows(chain: string, pools: DexPoolInfo[], hasCow: boolean): number {
  return pools.reduce((n, p) => n + (isPoolSwappable(chain, p) ? 0 : 1), 0) + (hasCow ? 1 : 0);
}

/** Filter UI: hanya baris berflag untradeable. CoW / DEX belum didukung / likuiditas 0 tidak dihitung. */
export function countUntradeableRows(pools: Array<{ untradeable?: boolean }>): number {
  return pools.reduce((n, p) => n + (p.untradeable ? 1 : 0), 0);
}

export type SwapQuoteRequest = {
  chain: string;
  contract: string;
  dex: DexId;
  pool: string;
  quoteToken: string;
  feePct: number | null;
  /** Balancer V2 poolId (bytes32). */
  poolId?: string | null;
  side: DexSimSide;
  /** Jumlah tokenIn dalam unit manusia (string desimal). Jual = token, Beli = base pool. */
  amount: string;
  owner?: string | null;
};

export type SwapTokenMeta = { address: string; symbol: string; decimals: number };

export type SwapQuote = {
  chain: string;
  kind: SwapKind;
  dex: DexId;
  pool: string;
  router: string;
  fee: number | null;
  poolId: string | null;
  tokenIn: SwapTokenMeta;
  tokenOut: SwapTokenMeta;
  amountInRaw: string;
  amountOutRaw: string;
  /** Pool hasil factory.getPair / getPool cocok dengan pool yang dipilih. */
  poolVerified: boolean;
  allowanceRaw: string | null;
  balanceRaw: string | null;
  nativeBalanceRaw: string | null;
  gasPriceWei: string | null;
  nativeUsd: number | null;
  fetchedAt: number;
};

export type SwapQuoteResponse = { ok: true; quote: SwapQuote } | { ok: false; error: string };

export type SwapGasRequest = { chain: string; from: string; to: string; data: string };
export type SwapGasResponse = { ok: true; gas: string; gasPriceWei: string | null } | { ok: false; error: string };

/** "1.5" -> raw bigint dengan desimal tertentu (tanpa pembulatan float). */
export function parseUnitsStr(value: string, decimals: number): bigint | null {
  const v = value.trim().replace(",", ".");
  if (!/^\d*\.?\d*$/.test(v) || v === "" || v === ".") return null;
  const [i, f = ""] = v.split(".");
  if (f.length > decimals) return BigInt((i || "0") + f.slice(0, decimals));
  return BigInt((i || "0") + f.padEnd(decimals, "0"));
}

export function formatUnitsStr(raw: string | bigint, decimals: number, maxFrac = 8): string {
  const big = typeof raw === "bigint" ? raw : BigInt(raw);
  const neg = big < BigInt(0);
  const s = (neg ? -big : big).toString().padStart(decimals + 1, "0");
  const i = s.slice(0, s.length - decimals);
  let f = s.slice(s.length - decimals).replace(/0+$/, "");
  if (f.length > maxFrac) {
    // pertahankan angka signifikan untuk nilai kecil
    const lead = f.match(/^0*/)?.[0].length ?? 0;
    f = f.slice(0, Math.max(maxFrac, Math.min(lead + 4, decimals)));
    f = f.replace(/0+$/, "");
  }
  return `${neg ? "-" : ""}${i}${f ? "." + f : ""}`;
}
