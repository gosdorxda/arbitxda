/**
 * Deteksi pool DEX on-chain (server-only) untuk satu kontrak token.
 * Semua call EVM lewat RPC dari env (ETH_RPC_URL / BSC_RPC_URL / POLYGON_RPC_URL) dan digabung pakai Multicall3.
 * Balancer: discovery lewat GraphQL resmi api-v3.balancer.fi lalu diverifikasi on-chain via Vault.
 * Uniswap V4: probe PoolKey standar (tanpa hook) on-chain via StateView (poolId = keccak256(PoolKey)), quote via V4Quoter.
 * Curve: MetaRegistry on-chain (find_pools_for_coins / get_coin_indices / get_balances), quote pool.get_dy.
 * THENA classic (Solidly): PairFactory.getPair(a,b,stable) + pair.getAmountOut. Algebra (THENA Fusion/V3, QuickSwap V3): factory.poolByPair.
 * Discovery tambahan: event pabrik resmi (V2 PairCreated, V3 PoolCreated, Solidly PairCreated,
 * Uniswap V4 Initialize) via eth_getLogs, di-cache di data/dex-event-cache, dengan batas waktu.
 * Counter non-whitelist dihargai hop ke WETH/stable; kalau gagal, status 'tanpa harga USD'.
 * CoW: quote resmi api.cow.fi. Tidak memakai DexScreener / GeckoTerminal.
 */
import { keccak256 } from "ethers";
import { sleep } from "./rate-limit";
import { detectSolanaPools, simulateSolanaPools, SOL_RPC_ENV } from "./dex-pools-solana";
import { DEX_SIM_COW_KEY, dexPoolKey, poolDepthScore, summarizeMid, type DexPoolTrace, type DexSourceTiming } from "./dex-pools-types";
import { getSwapDex, parseUnitsStr, SWAP_CHAINS, SWAP_SELECTORS, type SwapChainKey, type SwapGasRequest, type SwapQuote, type SwapQuoteRequest } from "./dex-swap-types";
import { tokenAmountToRaw, type DexCowInfo, type DexId, type DexPoolInfo, type DexPoolsResult, type DexSimAmountUnit, type DexSimResult, type DexSimRow, type DexSimSide } from "./dex-pools-types";
import { BSC_STABLES, ETH_STABLES, mergeBases, POLYGON_STABLES } from "./dex-stable-tokens";
import { discoverEvmPools, UNI_V4_POOL_MANAGER, type FactoryWatch } from "./dex-pools-evm-discover";
import { hasRpcEnv, isRetryableRpcError, rpcCall, rpcPostJson, firstRpcUrl } from "./rpc-endpoints";

// ---------- konfigurasi per chain ----------

type BaseToken = { symbol: string; address: string; decimals: number; stable: boolean };

/** feeFromPair: fee dibaca dari pair.swapFee() (Biswap: per-mil, 2 = 0.2%). */
type V2Dex = { id: DexId; factory: string; router: string; feePct: number; feeFromPair?: boolean };
type V3Dex = { id: DexId; factory: string; quoter: string; fees: number[] };
/** Solidly fork (THENA classic): getPair(a,b,stable), fee dari factory.getFee(stable) (basis 10000). */
type SolidlyDex = { id: DexId; factory: string };
/** Algebra (poolByPair + globalState). quoter null = tidak ada quoter resmi terdokumentasi -> simulasi '–'. */
type AlgebraDex = { id: DexId; factory: string; quoter: string | null };
/**
 * kind "uni" = Uniswap V4 (PoolKey 5 field, state via StateView).
 * kind "pcs" = PancakeSwap Infinity CL (PoolKey 6 field + poolManager + parameters, state langsung di CLPoolManager).
 * tiers: kombinasi fee/tickSpacing yang di-probe (poolId dihitung, tanpa indexer). hooks kosong = tanpa hook.
 * hookBitmap = getHooksRegistrationBitmap() hook (16 bit bawah parameters); fee 0x800000 = dynamic fee flag.
 */
type V4Tier = { fee: number; tickSpacing: number; hooks?: string; hookBitmap?: number };
type V4Config = { id: DexId; kind: "uni" | "pcs"; stateView: string; quoter: string; poolManager?: string; tiers: V4Tier[] };
type CurveConfig = { id: DexId; metaRegistry: string };

/** PancakeSwap Infinity: hook CLDynamicFeeHook resmi (github.com/pancakeswap/infinity-dynamic-fee-hook script/config/bsc-mainnet.json). */
const PCS_DYNAMIC_FEE_FLAG = 0x800000;
const PCS_DYN_HOOKS = [
  "0x32C59D556B16DB81DFc32525eFb3CB257f7e493d", // baseLpFee 0.05% (contoh BNB/CAKE di docs PancakeSwap)
  "0x7136a877Cf751ffc7e826F64B72b3ac41ccc15EC", // baseLpFee 0.1%
  "0x80DAf0057F5A454e70eAecD6e5F6769f563F7AC3", // baseLpFee 0.3%
];
const PCS_DYN_HOOK_BITMAP = 0x00c2; // afterInitialize + beforeSwap + afterSwap (dibaca on-chain)
const PCS_INF_TIERS: V4Tier[] = [
  // tanpa hook (fee tetap)
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 2500, tickSpacing: 50 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10000, tickSpacing: 200 },
  // dynamic fee hook resmi
  ...PCS_DYN_HOOKS.flatMap((hooks) =>
    [1, 10, 50, 100, 200].map((tickSpacing) => ({ fee: PCS_DYNAMIC_FEE_FLAG, tickSpacing, hooks, hookBitmap: PCS_DYN_HOOK_BITMAP })),
  ),
];
type ChainConfig = {
  key: string; // label kontrak di tabel (hasil shortChainLabel)
  name: string;
  rpcEnv: string;
  multicall3: string;
  v2: V2Dex[];
  v3: V3Dex[];
  solidly: SolidlyDex[];
  algebra: AlgebraDex[];
  v4: V4Config[];
  curve: CurveConfig | null;
  /** Native (address 0) untuk pool Uniswap V4 / PancakeSwap Infinity (ETH/BNB). */
  native: BaseToken | null;
  /** Pool V3 native/stable untuk harga native (USD). */
  nativeUsdPool: { pool: string; usdIsToken0: boolean; usdDecimals: number } | null;
  balancerVault: string | null;
  balancerChain: string | null;
  cowNetwork: string | null;
  weth: BaseToken; // wrapped native (WETH / WBNB)
  bases: BaseToken[];
};

const MAINNET_WETH: BaseToken = { symbol: "WETH", address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", decimals: 18, stable: false };
const BSC_WBNB: BaseToken = { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", decimals: 18, stable: false };
const POLYGON_WPOL: BaseToken = { symbol: "WPOL", address: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", decimals: 18, stable: false };

const CHAINS: Record<string, ChainConfig> = {
  ERC20: {
    key: "ERC20",
    name: "Ethereum",
    rpcEnv: "ETH_RPC_URL",
    multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
    v2: [
      { id: "univ2", factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f", router: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D", feePct: 0.3 },
      { id: "sushi", factory: "0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac", router: "0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F", feePct: 0.3 },
    ],
    v3: [
      { id: "univ3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e", fees: [100, 500, 3000, 10000] },
    ],
    solidly: [],
    algebra: [],
    // docs.uniswap.org/contracts/v4/deployments (Ethereum): StateView + Quoter. Probe tier standar tanpa hook.
    v4: [{
      id: "univ4",
      kind: "uni",
      stateView: "0x7ffe42c4a5deea5b0fec41c94c136cf115597227",
      quoter: "0x99bd42B2B22e531f283b7F8a86dFf631EB16A9D1",
      tiers: [
        { fee: 100, tickSpacing: 1 },
        { fee: 500, tickSpacing: 10 },
        { fee: 3000, tickSpacing: 60 },
        { fee: 10000, tickSpacing: 200 },
      ],
    }],
    // docs.curve.finance: MetaRegistry Ethereum (AddressProvider id 7)
    curve: { id: "curve", metaRegistry: "0xF98B45FA17DE75FB1aD0e7aFD971b0ca00e379fC" },
    native: { symbol: "ETH", address: "0x0000000000000000000000000000000000000000", decimals: 18, stable: false },
    // Uniswap V3 USDC/WETH 0.05% (USDC = token0, 6 desimal)
    nativeUsdPool: { pool: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640", usdIsToken0: true, usdDecimals: 6 },
    balancerVault: "0xBA12222222228d8Ba445958a75a0704d566BF2C8",
    balancerChain: "MAINNET",
    cowNetwork: "mainnet",
    weth: MAINNET_WETH,
    bases: mergeBases(
      [
        MAINNET_WETH,
        { symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, stable: true },
        { symbol: "USDT", address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6, stable: true },
        { symbol: "DAI", address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18, stable: true },
      ],
      ETH_STABLES,
    ),
  },
  BEP20: {
    key: "BEP20",
    name: "BNB Smart Chain",
    rpcEnv: "BSC_RPC_URL",
    multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
    v2: [
      { id: "pancakev2", factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73", router: "0x10ED43C718714eb63d5aA57B78B54704E256024E", feePct: 0.25 },
      // Biswap V2 (BscScan "Biswap: Deployer"; router.factory() == factory). Fee per pair: swapFee()/1000.
      { id: "biswap", factory: "0x858E3312ed3A876947EA49d572A7C42DE08af7EE", router: "0x3a6d8cA21D1CF76F653A67577FA0D27453350dD8", feePct: 0.2, feeFromPair: true },
    ],
    v3: [
      { id: "pancakev3", factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865", quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997", fees: [100, 500, 2500, 10000] },
      // docs.uniswap.org v3 BNB deployments: UniswapV3Factory + QuoterV2
      { id: "univ3", factory: "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7", quoter: "0x78D78E420Da98ad378D7799bE8f4AF69033EB077", fees: [100, 500, 3000, 10000] },
    ],
    // THENA classic PairFactory (Solidly: volatile + stable)
    solidly: [{ id: "thena", factory: "0xAFD89d21BdB66d00817d4153E055830B1c2B3970" }],
    algebra: [
      // THENA FUSION = Algebra v1.0 (docs.algebra.finance partners/Thena): factory + Quoter
      { id: "thenafusion", factory: "0x306F06C147f064A010530292A1EB6737c3e378e4", quoter: "0xeA68020D6A9532EeC42D4dB0f92B83580c39b2cA" },
      // THENA V3,3 = Algebra Integral (BscScan verified AlgebraFactory). Tanpa quoter resmi terdokumentasi -> mid + likuiditas saja.
      { id: "thenav3", factory: "0x30055F87716d3DFD0E5198C27024481099fB4A98", quoter: null },
    ],
    v4: [
      // docs.uniswap.org/contracts/v4/deployments (BNB Smart Chain 56): StateView + Quoter. Tier standar tanpa hook.
      {
        id: "univ4",
        kind: "uni",
        stateView: "0xd13dd3d6e93f276fafc9db9e6bb47c1180aee0c4",
        quoter: "0x95C086d7fE28AdD842ee220fef225a777474d781",
        tiers: [
          { fee: 100, tickSpacing: 1 },
          { fee: 500, tickSpacing: 10 },
          { fee: 2500, tickSpacing: 50 },
          { fee: 3000, tickSpacing: 60 },
          { fee: 10000, tickSpacing: 200 },
        ],
      },
      // developer.pancakeswap.finance/contracts/infinity/resources/addresses: CLPoolManager + CLQuoter (BNB)
      {
        id: "pancakeinf",
        kind: "pcs",
        stateView: "0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b",
        poolManager: "0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b",
        quoter: "0xd0737C9762912dD34c3271197E362Aa736Df0926",
        tiers: PCS_INF_TIERS,
      },
    ],
    curve: null,
    native: { symbol: "BNB", address: "0x0000000000000000000000000000000000000000", decimals: 18, stable: false },
    // PancakeSwap V3 USDT/WBNB 0.01% (USDT = token0, 18 desimal di BSC)
    nativeUsdPool: { pool: "0x172fcD41E0913e95784454622d1c3724f546f849", usdIsToken0: true, usdDecimals: 18 },
    balancerVault: null,
    balancerChain: null,
    cowNetwork: null,
    weth: BSC_WBNB,
    bases: mergeBases(
      [
        BSC_WBNB,
        { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18, stable: true },
        { symbol: "USDC", address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18, stable: true },
        { symbol: "BUSD", address: "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", decimals: 18, stable: true },
      ],
      BSC_STABLES,
    ),
  },
  POLYGON: {
    key: "POLYGON",
    name: "Polygon",
    rpcEnv: "POLYGON_RPC_URL",
    multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
    // docs.quickswap.exchange: Polygon POS V2 factory/router
    v2: [{ id: "quickswapv2", factory: "0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32", router: "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff", feePct: 0.3 }],
    // docs.uniswap.org v3 Polygon deployments: UniswapV3Factory + QuoterV2
    v3: [{ id: "univ3", factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984", quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e", fees: [100, 500, 3000, 10000] }],
    solidly: [],
    // docs.quickswap.exchange: Polygon POS V3 Algebra core factory + Quoter
    algebra: [{ id: "quickswapv3", factory: "0x411b0fAcC3489691f28ad58c47006AF5E3Ab3A28", quoter: "0xa15F0D7377B2A0C0c10db057f641beD21028FC89" }],
    v4: [],
    curve: null,
    native: null,
    // Uniswap V3 WPOL/USDT 0.05% (WPOL = token0, USDT token1 6 desimal)
    nativeUsdPool: { pool: "0x9B08288C3Be4F62bbf8d1C20Ac9C5e6f9467d8B7", usdIsToken0: false, usdDecimals: 6 },
    balancerVault: null,
    balancerChain: null,
    cowNetwork: null,
    weth: POLYGON_WPOL,
    bases: mergeBases(
      [
        POLYGON_WPOL,
        { symbol: "USDC", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6, stable: true },
        { symbol: "USDC.e", address: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", decimals: 6, stable: true },
        { symbol: "USDT", address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6, stable: true },
      ],
      POLYGON_STABLES,
    ),
  },
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export function getDexChainConfig(chainKey: string): ChainConfig | null {
  return CHAINS[chainKey] ?? null;
}

export function getRpcUrl(chainKey: string): string | null {
  const cfg = getDexChainConfig(chainKey);
  if (!cfg) return null;
  return firstRpcUrl(cfg.rpcEnv);
}

/** Chain yang punya detektor: EVM (CHAINS) + Solana. */
export function isDexChainSupported(chainKey: string): boolean {
  return chainKey === "SOL" || Boolean(CHAINS[chainKey]);
}

/** Solana jalan lewat API resmi Raydium/Orca; SOL_RPC_URL opsional (validasi desimal). EVM wajib RPC. */
export function isDexRpcReady(chainKey: string): boolean {
  if (chainKey === "SOL") return true;
  const cfg = getDexChainConfig(chainKey);
  return Boolean(cfg && hasRpcEnv(cfg.rpcEnv));
}

export function getRpcEnvName(chainKey: string): string | null {
  if (chainKey === "SOL") return SOL_RPC_ENV;
  return getDexChainConfig(chainKey)?.rpcEnv ?? null;
}

// ---------- ABI helpers (minimal, tanpa dependency) ----------

const SEL = {
  getPair: "e6a43905",
  getReserves: "0902f1ac",
  getPool: "1698ee82",
  liquidity: "1a686502",
  slot0: "3850c7bd",
  decimals: "313ce567",
  symbol: "95d89b41",
  balanceOf: "70a08231",
  getAmountsOut: "d06ca61f",
  quoteExactInputSingle: "c6a5026a",
  getPoolTokens: "f94d4668",
  queryBatchSwap: "f84d066e",
  aggregate3: "82ad56cb",
  // Solidly (THENA classic)
  getPairStable: "6801cc30", // getPair(address,address,bool)
  pairGetAmountOut: "f140a35a", // getAmountOut(uint256,address)
  getFee: "512b45ea", // getFee(bool)
  // Biswap pair
  swapFee: "54cf2aeb",
  // Algebra
  poolByPair: "d9a641e1",
  globalState: "e76c01e4",
  algebraQuote: "2d9ebd1d", // quoteExactInputSingle(address,address,uint256,uint160)
  // Curve MetaRegistry + pool
  findPools: "a064072b", // find_pools_for_coins(address,address)
  coinIndices: "eb85226d", // get_coin_indices(address,address,address)
  getBalances: "92e3cc2d", // get_balances(address)
  getDyInt: "5e0d443f", // get_dy(int128,int128,uint256)
  getDyUint: "556d6e9f", // get_dy(uint256,uint256,uint256)
  fee: "ddca3f43",
  // Uniswap V4 StateView + V4Quoter
  v4Slot0: "c815641c", // getSlot0(bytes32)
  v4Liquidity: "fa6793d5", // getLiquidity(bytes32)
  v4Quote: "aa9d21cb", // quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))
  // PancakeSwap Infinity CLQuoter
  infQuote: "9938b8ed", // quoteExactInputSingle(((address,address,address,address,uint24,bytes32),bool,uint128,bytes))
};

const TWO_256 = BigInt(1) << BigInt(256);

function strip0x(hex: string): string {
  return hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
}

function wordUint(value: bigint | number): string {
  let v = BigInt(value);
  if (v < BigInt(0)) v += TWO_256;
  return v.toString(16).padStart(64, "0");
}

function wordAddr(address: string): string {
  return strip0x(address).toLowerCase().padStart(64, "0");
}

function wordBool(value: boolean): string {
  return wordUint(value ? 1 : 0);
}

function wordBytes32(hex: string): string {
  return strip0x(hex).toLowerCase().padEnd(64, "0").slice(0, 64);
}

function encodeBytes(hex: string): string {
  const body = strip0x(hex);
  const len = body.length / 2;
  const padded = body.padEnd(Math.ceil(body.length / 64) * 64, "0");
  return wordUint(len) + padded;
}

function readWord(hex: string, index: number): string {
  return hex.slice(index * 64, index * 64 + 64);
}

function readUint(hex: string, index: number): bigint {
  const w = readWord(hex, index);
  return w.length === 64 ? BigInt("0x" + w) : BigInt(0);
}

function readAddr(hex: string, index: number): string {
  return "0x" + readWord(hex, index).slice(24);
}

/** Decode uint256[]/address[] dinamis di offset (byte) tertentu. */
function readUintArrayAt(hex: string, byteOffset: number): bigint[] {
  const start = byteOffset * 2;
  const sub = hex.slice(start);
  const len = Number(readUint(sub, 0));
  const out: bigint[] = [];
  for (let i = 0; i < len; i += 1) out.push(readUint(sub, 1 + i));
  return out;
}

function decodeString(hex: string): string | null {
  if (!hex) return null;
  try {
    if (hex.length === 64) {
      // bytes32 (mis. MKR)
      const buf = Buffer.from(hex, "hex");
      return buf.toString("utf8").replace(/\u0000+$/g, "").trim() || null;
    }
    const offset = Number(readUint(hex, 0));
    const sub = hex.slice(offset * 2);
    const len = Number(readUint(sub, 0));
    const data = sub.slice(64, 64 + len * 2);
    return Buffer.from(data, "hex").toString("utf8").replace(/\u0000+$/g, "").trim() || null;
  } catch {
    return null;
  }
}

type V4Key = { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string; poolManager?: string; parameters?: string };

function v4KeyWords(k: V4Key): string {
  if (k.poolManager && k.parameters) {
    // PancakeSwap Infinity PoolKey: (currency0, currency1, hooks, poolManager, fee, parameters)
    return wordAddr(k.currency0) + wordAddr(k.currency1) + wordAddr(k.hooks) + wordAddr(k.poolManager) + wordUint(k.fee) + wordBytes32(strip0x(k.parameters).padStart(64, "0"));
  }
  return wordAddr(k.currency0) + wordAddr(k.currency1) + wordUint(k.fee) + wordUint(k.tickSpacing) + wordAddr(k.hooks);
}

/** parameters Infinity CL = bitmap hook (bit 0-15) | tickSpacing << 16. */
function pcsClParameters(tickSpacing: number, hookBitmap: number): string {
  return "0x" + ((BigInt(tickSpacing) << BigInt(16)) | BigInt(hookBitmap & 0xffff)).toString(16).padStart(64, "0");
}

/** poolId Uniswap V4 / Infinity = keccak256(abi.encode(PoolKey)). */
function v4PoolId(k: V4Key): string {
  return keccak256("0x" + v4KeyWords(k));
}

const enc = {
  noArgs: (sel: string) => "0x" + sel,
  getPair: (a: string, b: string) => "0x" + SEL.getPair + wordAddr(a) + wordAddr(b),
  getPool: (a: string, b: string, fee: number) => "0x" + SEL.getPool + wordAddr(a) + wordAddr(b) + wordUint(fee),
  balanceOf: (owner: string) => "0x" + SEL.balanceOf + wordAddr(owner),
  getAmountsOut: (amountIn: bigint, path: string[]) =>
    "0x" + SEL.getAmountsOut + wordUint(amountIn) + wordUint(0x40) + wordUint(path.length) + path.map(wordAddr).join(""),
  quoteExactInputSingle: (tokenIn: string, tokenOut: string, amountIn: bigint, fee: number) =>
    "0x" + SEL.quoteExactInputSingle + wordAddr(tokenIn) + wordAddr(tokenOut) + wordUint(amountIn) + wordUint(fee) + wordUint(0),
  getPoolTokens: (poolId: string) => "0x" + SEL.getPoolTokens + wordBytes32(poolId),
  getPairStable: (a: string, b: string, stable: boolean) => "0x" + SEL.getPairStable + wordAddr(a) + wordAddr(b) + wordBool(stable),
  pairGetAmountOut: (amountIn: bigint, tokenIn: string) => "0x" + SEL.pairGetAmountOut + wordUint(amountIn) + wordAddr(tokenIn),
  getFee: (stable: boolean) => "0x" + SEL.getFee + wordBool(stable),
  poolByPair: (a: string, b: string) => "0x" + SEL.poolByPair + wordAddr(a) + wordAddr(b),
  algebraQuote: (tokenIn: string, tokenOut: string, amountIn: bigint) =>
    "0x" + SEL.algebraQuote + wordAddr(tokenIn) + wordAddr(tokenOut) + wordUint(amountIn) + wordUint(0),
  findPools: (a: string, b: string) => "0x" + SEL.findPools + wordAddr(a) + wordAddr(b),
  coinIndices: (pool: string, a: string, b: string) => "0x" + SEL.coinIndices + wordAddr(pool) + wordAddr(a) + wordAddr(b),
  getBalances: (pool: string) => "0x" + SEL.getBalances + wordAddr(pool),
  getDy: (uint: boolean, i: number, j: number, dx: bigint) =>
    "0x" + (uint ? SEL.getDyUint : SEL.getDyInt) + wordUint(i) + wordUint(j) + wordUint(dx),
  v4Slot0: (poolId: string) => "0x" + SEL.v4Slot0 + wordBytes32(poolId),
  v4Liquidity: (poolId: string) => "0x" + SEL.v4Liquidity + wordBytes32(poolId),
  v4Quote: (key: V4Key, zeroForOne: boolean, amountIn: bigint) => {
    const pcs = Boolean(key.poolManager && key.parameters);
    return (
      "0x" +
      (pcs ? SEL.infQuote : SEL.v4Quote) +
      wordUint(0x20) + // offset struct (dinamis karena hookData bytes)
      v4KeyWords(key) +
      wordBool(zeroForOne) +
      wordUint(amountIn) +
      wordUint(pcs ? 0x120 : 0x100) + // offset hookData relatif awal struct (Uni 8 word, Infinity 9 word)
      wordUint(0) // hookData kosong
    );
  },
  queryBatchSwap: (poolId: string, amountIn: bigint, assetIn: string, assetOut: string, funds: string) => {
    // head: kind, off(swaps), off(assets), funds(4 words) => 7 words
    const headWords = 7;
    const swaps =
      wordUint(1) + // length
      wordUint(0x20) + // offset elemen 0 (relatif setelah length)
      wordBytes32(poolId) +
      wordUint(0) +
      wordUint(1) +
      wordUint(amountIn) +
      wordUint(0xa0) + // offset userData relatif awal tuple
      wordUint(0); // userData length 0
    const swapsOffset = headWords * 32;
    const assetsOffset = swapsOffset + swaps.length / 2;
    const assets = wordUint(2) + wordAddr(assetIn) + wordAddr(assetOut);
    return (
      "0x" +
      SEL.queryBatchSwap +
      wordUint(0) + // GIVEN_IN
      wordUint(swapsOffset) +
      wordUint(assetsOffset) +
      wordAddr(funds) +
      wordBool(false) +
      wordAddr(funds) +
      wordBool(false) +
      swaps +
      assets
    );
  },
};

type Call = { target: string; data: string };
type CallResult = { success: boolean; data: string };

function encodeAggregate3(calls: Call[]): string {
  const n = calls.length;
  const tuples: string[] = calls.map((c) => wordAddr(c.target) + wordBool(true) + wordUint(0x60) + encodeBytes(c.data));
  let offsets = "";
  let running = n * 32;
  for (const t of tuples) {
    offsets += wordUint(running);
    running += t.length / 2;
  }
  return "0x" + SEL.aggregate3 + wordUint(0x20) + wordUint(n) + offsets + tuples.join("");
}

function decodeAggregate3(hexRaw: string): CallResult[] {
  const hex = strip0x(hexRaw);
  const arrStart = Number(readUint(hex, 0)) * 2;
  const arr = hex.slice(arrStart);
  const n = Number(readUint(arr, 0));
  const body = arr.slice(64);
  const out: CallResult[] = [];
  for (let i = 0; i < n; i += 1) {
    const off = Number(readUint(body, i)) * 2;
    const tuple = body.slice(off);
    const success = readUint(tuple, 0) === BigInt(1);
    const dataOff = Number(readUint(tuple, 1)) * 2;
    const dataPart = tuple.slice(dataOff);
    const len = Number(readUint(dataPart, 0));
    out.push({ success, data: dataPart.slice(64, 64 + len * 2) });
  }
  return out;
}

// ---------- HTTP dengan retry/backoff 429 ----------

const RETRIES = 3;
/** API off-chain (Balancer/CoW) tidak boleh menahan jalur deteksi: sekali coba, timeout ketat. */
const API_ONESHOT_TIMEOUT_MS = 4_000;

async function postJson(
  url: string,
  body: unknown,
  timeoutMs = 15_000,
  opts: { retries?: number; oneshot?: boolean } = {},
): Promise<unknown> {
  const retries = opts.oneshot ? 0 : opts.retries ?? RETRIES;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get("retry-after"));
        lastError = new Error(`HTTP ${res.status}`);
        if (attempt < retries) {
          const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 600 * 2 ** attempt;
          await sleep(Math.min(wait, 8_000));
          continue;
        }
        throw lastError;
      }
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${res.status}: respons bukan JSON`);
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`) as Error & { body?: unknown };
        err.body = json;
        throw err;
      }
      return json;
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      if (/^HTTP 4\d\d/.test(msg) && !/429/.test(msg)) throw error;
      if (attempt < retries) {
        await sleep(600 * 2 ** attempt);
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

let rpcId = 1;

async function ethCall(rpcEnv: string, to: string, data: string): Promise<string> {
  const json = (await rpcPostJson({
    envName: rpcEnv,
    priority: "high",
    timeoutMs: 15_000,
    body: { jsonrpc: "2.0", id: rpcId++, method: "eth_call", params: [{ to, data }, "latest"] },
  })) as { result?: string };
  if (typeof json?.result !== "string") throw new Error("RPC: respons tanpa result");
  return json.result;
}

async function multicall(rpcEnv: string, cfg: ChainConfig, calls: Call[]): Promise<CallResult[]> {
  if (calls.length === 0) return [];
  // Kuota RPC gratis biasanya dihitung per HTTP request, bukan per eth_call di dalam multicall.
  // CHUNK besar = lebih sedikit request untuk pekerjaan yang sama. 40 -> 120 memotong ~3x request.
  // PARALLEL > 1 aman karena limiter per-endpoint tetap membatasi total in-flight (MAX_TOTAL = 2).
  const CHUNK = 120;
  const PARALLEL = 2;
  const chunks: Call[][] = [];
  for (let i = 0; i < calls.length; i += CHUNK) chunks.push(calls.slice(i, i + CHUNK));
  const results: CallResult[][] = new Array(chunks.length);
  for (let i = 0; i < chunks.length; i += PARALLEL) {
    await Promise.all(
      chunks.slice(i, i + PARALLEL).map(async (chunk, k) => {
        const raw = await ethCall(rpcEnv, cfg.multicall3, encodeAggregate3(chunk));
        const decoded = decodeAggregate3(raw);
        results[i + k] = chunk.map((_, j) => decoded[j] ?? { success: false, data: "" });
      }),
    );
  }
  return results.flat();
}

// ---------- angka ----------

function toHuman(raw: bigint, decimals: number): number {
  if (raw === BigInt(0)) return 0;
  const neg = raw < BigInt(0);
  const abs = neg ? -raw : raw;
  const s = abs.toString().padStart(decimals + 1, "0");
  const intPart = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals, s.length - decimals + 18);
  const v = Number(`${intPart}.${frac || "0"}`);
  return neg ? -v : v;
}

function fromHuman(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) return BigInt(0);
  const scaled = BigInt(Math.round(amount * 1e8));
  return (scaled * BigInt(10) ** BigInt(decimals)) / BigInt(10) ** BigInt(8);
}

/** Harga token (dalam base) dari sqrtPriceX96. */
function v3PriceInBase(sqrtPriceX96: bigint, tokenIsToken0: boolean, dt: number, db: number): number | null {
  if (sqrtPriceX96 === BigInt(0)) return null;
  const sp = Number(sqrtPriceX96) / 2 ** 96;
  const p = sp * sp; // raw token1 per raw token0
  if (!Number.isFinite(p) || p <= 0) return null;
  return tokenIsToken0 ? p * 10 ** (dt - db) : 10 ** (dt - db) / p;
}

function isLower(a: string, b: string): boolean {
  return a.toLowerCase() < b.toLowerCase();
}

function pct(a: number, b: number): number | null {
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  return ((a - b) / b) * 100;
}

// ---------- Balancer & CoW API ----------

type BalancerApiPool = {
  id: string;
  address: string;
  type: string;
  poolTokens: Array<{ address: string; symbol: string; decimals: number }>;
  dynamicData?: { totalLiquidity?: string; swapFee?: string };
};

/**
 * Discovery pool Balancer lewat GraphQL resmi. API ini sering menggantung (bukan 429, tapi tidak
 * menjawab sama sekali), dan dulu bisa menahan satu token sampai ~60 detik (4 percobaan x 15 detik).
 *
 * Aturan sekarang:
 * - mode quick (kolom tabel) tidak memanggil Balancer sama sekali;
 * - sekali coba, timeout 4 detik, tanpa retry;
 * - kegagalan di-cache 5 menit supaya token berikutnya tidak ikut menunggu.
 */
const BALANCER_FAIL_TTL_MS = 5 * 60_000;
let balancerDownUntil = 0;

async function balancerPools(cfg: ChainConfig, contract: string): Promise<BalancerApiPool[]> {
  if (!cfg.balancerChain) return [];
  if (Date.now() < balancerDownUntil) {
    throw new Error("Balancer API dilewati (gagal sebelumnya, coba lagi nanti)");
  }
  const query = `query($t:[String!]){ poolGetPools(where:{tokensIn:$t, chainIn:[${cfg.balancerChain}], protocolVersionIn:[2]}, first:8, orderBy: totalLiquidity, orderDirection: desc) { id address type poolTokens { address symbol decimals } dynamicData { totalLiquidity swapFee } } }`;
  try {
    const json = (await postJson(
      "https://api-v3.balancer.fi/",
      { query, variables: { t: [contract.toLowerCase()] } },
      API_ONESHOT_TIMEOUT_MS,
      { oneshot: true },
    )) as { data?: { poolGetPools?: BalancerApiPool[] }; errors?: Array<{ message?: string }> };
    if (json?.errors?.length) throw new Error(`Balancer API: ${json.errors[0]?.message ?? "error"}`);
    balancerDownUntil = 0;
    return json?.data?.poolGetPools ?? [];
  } catch (error) {
    // Tandai API sedang tidak sehat; jangan biarkan tiap baris tabel menunggu timeout yang sama.
    balancerDownUntil = Date.now() + BALANCER_FAIL_TTL_MS;
    throw error;
  }
}

async function cowQuote(
  cfg: ChainConfig,
  contract: string,
  sellAmount: bigint,
  buy: BaseToken,
): Promise<{ buyAmount: bigint } | { error: string }> {
  if (!cfg.cowNetwork) return { error: "chain tidak didukung CoW" };
  try {
    const json = (await postJson(
      `https://api.cow.fi/${cfg.cowNetwork}/api/v1/quote`,
      {
        sellToken: contract,
        buyToken: buy.address,
        from: ZERO_ADDRESS,
        receiver: ZERO_ADDRESS,
        kind: "sell",
        sellAmountBeforeFee: sellAmount.toString(),
        signingScheme: "eip712",
        onchainOrder: false,
        partiallyFillable: false,
      },
      API_ONESHOT_TIMEOUT_MS,
      { oneshot: true },
    )) as { quote?: { buyAmount?: string } };
    const buyAmount = json?.quote?.buyAmount;
    if (!buyAmount) return { error: "tanpa quote" };
    return { buyAmount: BigInt(buyAmount) };
  } catch (error) {
    const body = (error as { body?: { errorType?: string; description?: string } }).body;
    const msg = body?.errorType || body?.description || (error instanceof Error ? error.message : String(error));
    return { error: String(msg).slice(0, 120) };
  }
}

// ---------- deteksi utama ----------

type PoolKind = "v2" | "v3" | "balancer" | "solidly" | "algebra" | "v4" | "curve";

type Candidate = {
  info: DexPoolInfo;
  base: BaseToken;
  fee?: number; // V3 fee raw
  kind: PoolKind;
  /** V2: router getAmountsOut; V3: QuoterV2; Algebra: Quoter (null = tanpa quoter); V4: V4Quoter. */
  router?: string | null;
  /** V4: liquidity aktif mentah (untuk estimasi kedalaman). */
  v4L?: bigint;
  /** Curve: get_coin_indices underlying (metapool) -> tidak didukung. */
  curveUnderlying?: boolean;
};

const MAX_CURVE_POOLS_PER_BASE = 3;
/**
 * Mode quick (kolom tabel): berapa tier V4/Infinity yang di-probe per config.
 * Tier dihitung dari PoolKey (fee + tickSpacing + hook), jadi tanpa indexer setiap tier = 2 eth_call.
 * Full: BSC 5 tier UniV4 + 20 tier Infinity = 400 panggilan untuk 8 base. Quick: 2 tier/config = 32.
 */
const V4_QUICK_MAX_PROBES = 2;
/** Kedalaman V4 (likuiditas aktif) dihitung untuk gerak harga ±2%. */
const V4_DEPTH_PCT = 0.02;

function isNativeAddr(a: string): boolean {
  return a.toLowerCase() === ZERO_ADDRESS;
}

function emptyPoolInfo(dex: DexId, pool: string, pair: string, base: BaseToken, feePct: number | null): DexPoolInfo {
  return {
    dex,
    pool,
    pair,
    quoteToken: base.address,
    quoteSymbol: base.symbol,
    feePct,
    reserveToken: null,
    reserveQuote: null,
    liquidityUsd: null,
    midUsd: null,
    execUsd: null,
    impactPct: null,
    untradeable: false,
  };
}

/** Estimasi nilai USD likuiditas aktif V3/V4 untuk gerak harga ±V4_DEPTH_PCT (asumsi L konstan di rentang itu). */
function v4DepthUsd(L: bigint, sqrtX96: bigint, tokenIs0: boolean, dt: number, db: number, tokenUsd: number, baseUsdV: number): number | null {
  if (L === BigInt(0) || sqrtX96 === BigInt(0)) return null;
  return clDepthUsdFloat(Number(L), Number(sqrtX96) / 2 ** 96, tokenIs0, dt, db, tokenUsd, baseUsdV);
}

/** Pool dianggap tipis kalau impact quote ukuran ref > 50%. */
const THIN_IMPACT_PCT = 50;
/**
 * Pool konsentrasi (V3/Algebra, TVL dari balanceOf) tipis kalau kedalaman aktif ±2% < 0,2% TVL
 * (= 20% dari kedalaman pool full-range dengan TVL sama, yang ≈ 1% TVL). V2 tidak pernah kena (≈ 1% TVL).
 */
const THIN_DEPTH_OF_TVL = 0.002;
function markThin(info: DexPoolInfo): void {
  if (info.untradeable || info.liqIsDepth) return;
  if (info.activeDepthUsd == null || info.liquidityUsd == null || !(info.liquidityUsd > 0)) return;
  if (info.activeDepthUsd < info.liquidityUsd * THIN_DEPTH_OF_TVL) info.thin = true;
}

function clDepthUsdFloat(l: number, sp: number, tokenIs0: boolean, dt: number, db: number, tokenUsd: number, baseUsdV: number): number | null {
  if (!Number.isFinite(l) || !Number.isFinite(sp) || sp <= 0 || l <= 0) return null;
  const d1Raw = l * (sp * Math.sqrt(1 + V4_DEPTH_PCT) - sp); // currency1 raw
  const d0Raw = l * (1 / (sp * Math.sqrt(1 - V4_DEPTH_PCT)) - 1 / sp); // currency0 raw
  const [dec0, dec1] = tokenIs0 ? [dt, db] : [db, dt];
  const [usd0, usd1] = tokenIs0 ? [tokenUsd, baseUsdV] : [baseUsdV, tokenUsd];
  const v = (d0Raw / 10 ** dec0) * usd0 + (d1Raw / 10 ** dec1) * usd1;
  return Number.isFinite(v) && v > 0 ? v : null;
}


function factoryWatches(cfg: ChainConfig): FactoryWatch[] {
  const out: FactoryWatch[] = [];
  for (const d of cfg.v2) out.push({ dex: d.id, kind: "v2", address: d.factory });
  for (const d of cfg.v3) out.push({ dex: d.id, kind: "v3", address: d.factory });
  for (const d of cfg.solidly) out.push({ dex: d.id, kind: "solidly", address: d.factory });
  const pm = UNI_V4_POOL_MANAGER[cfg.key];
  if (pm && cfg.v4.some((v) => v.kind === "uni")) out.push({ dex: "univ4", kind: "v4", address: pm });
  return out;
}

/** Harga USD token non-whitelist lewat pool resmi vs WETH/stable (getPair/getPool + reserves/slot0). */
async function hopQuoteUsd(
  rpcUrl: string,
  cfg: ChainConfig,
  tokens: string[],
  ethUsd: number | null,
): Promise<Map<string, { usd: number; symbol: string; decimals: number }>> {
  const out = new Map<string, { usd: number; symbol: string; decimals: number }>();
  if (tokens.length === 0) return out;
  const hopBases: BaseToken[] = [cfg.weth, ...cfg.bases.filter((b) => b.stable).slice(0, 2)];
  const r1: Call[] = [];
  const keys: string[] = [];
  const push = (key: string, call: Call) => {
    keys.push(key);
    r1.push(call);
  };
  for (const addr of tokens) {
    push(`dec:${addr}`, { target: addr, data: enc.noArgs(SEL.decimals) });
    push(`sym:${addr}`, { target: addr, data: enc.noArgs(SEL.symbol) });
    for (const hb of hopBases) {
      for (const d of cfg.v2.slice(0, 1)) push(`v2:${addr}:${hb.symbol}`, { target: d.factory, data: enc.getPair(addr, hb.address) });
      for (const d of cfg.v3.slice(0, 1)) {
        for (const fee of [500, 3000]) {
          push(`v3:${addr}:${hb.symbol}:${fee}`, { target: d.factory, data: enc.getPool(addr, hb.address, fee) });
        }
      }
    }
  }
  const res1 = await multicall(rpcUrl, cfg, r1);
  const get = (key: string) => {
    const i = keys.indexOf(key);
    return i < 0 ? null : res1[i] ?? null;
  };
  type HopPool = { token: string; hb: BaseToken; kind: "v2" | "v3"; pool: string; fee?: number; dec: number; symbol: string };
  const hops: HopPool[] = [];
  const meta = new Map<string, { dec: number; symbol: string }>();
  for (const addr of tokens) {
    const decRes = get(`dec:${addr}`);
    const dec = decRes?.success && decRes.data.length >= 64 ? Number(readUint(decRes.data, 0)) : 18;
    const symRes = get(`sym:${addr}`);
    const symbol = (symRes?.success ? decodeString(symRes.data) : null) || addr.slice(0, 6);
    meta.set(addr, { dec, symbol });
    for (const hb of hopBases) {
      const v2 = get(`v2:${addr}:${hb.symbol}`);
      if (v2?.success) {
        const pool = readAddr(v2.data, 0);
        if (pool.toLowerCase() !== ZERO_ADDRESS) hops.push({ token: addr, hb, kind: "v2", pool, dec, symbol });
      }
      for (const fee of [500, 3000]) {
        const v3 = get(`v3:${addr}:${hb.symbol}:${fee}`);
        if (!v3?.success) continue;
        const pool = readAddr(v3.data, 0);
        if (pool.toLowerCase() !== ZERO_ADDRESS) hops.push({ token: addr, hb, kind: "v3", pool, fee, dec, symbol });
      }
    }
  }
  if (hops.length === 0) return out;
  const r2: Call[] = [];
  const r2k: string[] = [];
  const p2 = (key: string, call: Call) => {
    r2k.push(key);
    r2.push(call);
  };
  hops.forEach((h, i) => {
    if (h.kind === "v2") p2(`r:${i}`, { target: h.pool, data: enc.noArgs(SEL.getReserves) });
    else {
      p2(`s:${i}`, { target: h.pool, data: enc.noArgs(SEL.slot0) });
      p2(`b0:${i}`, { target: h.token, data: enc.balanceOf(h.pool) });
      p2(`b1:${i}`, { target: h.hb.address, data: enc.balanceOf(h.pool) });
    }
  });
  const res2 = await multicall(rpcUrl, cfg, r2);
  const g2 = (key: string) => {
    const i = r2k.indexOf(key);
    return i < 0 ? null : res2[i] ?? null;
  };
  const hbUsd = (hb: BaseToken): number | null => (hb.stable ? 1 : ethUsd);
  const best = new Map<string, { usd: number; liq: number; symbol: string; decimals: number }>();
  hops.forEach((h, i) => {
    const bu = hbUsd(h.hb);
    if (bu == null) return;
    const tokenIs0 = isLower(h.token, h.hb.address);
    let mid: number | null = null;
    let liq = 0;
    if (h.kind === "v2") {
      const r = g2(`r:${i}`);
      if (!r?.success) return;
      const r0 = readUint(r.data, 0);
      const r1v = readUint(r.data, 1);
      const rt = tokenIs0 ? r0 : r1v;
      const rb = tokenIs0 ? r1v : r0;
      if (rt === BigInt(0) || rb === BigInt(0)) return;
      mid = (toHuman(rb, h.hb.decimals) / toHuman(rt, h.dec)) * bu;
      liq = toHuman(rb, h.hb.decimals) * bu * 2;
    } else {
      const s = g2(`s:${i}`);
      if (!s?.success) return;
      const sqrt = readUint(s.data, 0);
      const priceInHb = v3PriceInBase(sqrt, tokenIs0, h.dec, h.hb.decimals);
      if (priceInHb == null) return;
      mid = priceInHb * bu;
      const b1 = g2(`b1:${i}`);
      if (b1?.success) liq = toHuman(readUint(b1.data, 0), h.hb.decimals) * bu;
    }
    if (mid == null || !(mid > 0)) return;
    const prev = best.get(h.token);
    if (!prev || liq > prev.liq) best.set(h.token, { usd: mid, liq, symbol: h.symbol, decimals: h.dec });
  });
  for (const [addr, v] of best) out.set(addr.toLowerCase(), { usd: v.usd, symbol: v.symbol, decimals: v.decimals });
  // Keep symbol/decimals even without usd (for display).
  for (const [addr, m] of meta) {
    if (!out.has(addr.toLowerCase())) {
      // still useful for labels; usd stays missing
      void m;
    }
  }
  // expose meta via a side map? return only priced. Caller already may have 18/???. We'll also return unpriced meta.
  const metaOut = out as Map<string, { usd: number; symbol: string; decimals: number }> & { meta?: Map<string, { dec: number; symbol: string }> };
  metaOut.meta = meta;
  return metaOut;
}

export type DetectOptions = {
  sizeUsd: number;
  hintUsd?: number | null;
  /** true = tunggu hop + PumpSwap/getLogs (modal). false = jalur cepat untuk sel. */
  detail?: boolean;
  /**
   * true = mode tabel: cukup tahu "ada pool di DEX mana" + harga mid.
   * Melewati quote eksekusi (ronde 3), CoW, dan probe V4/Infinity berlebih.
   * Hasilnya ditandai `lite: true` supaya modal tahu harus ambil detail penuh.
   */
  quick?: boolean;
  timings?: DexSourceTiming[];
};

export function shortDexToken(contract: string, symbol?: string | null): string {
  const s = (symbol ?? "").trim();
  if (s) return s;
  const a = contract.trim();
  return a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}

export function formatDexTrace(trace: DexPoolTrace): string {
  const src = trace.sources
    .map((s) => {
      if (s.error && (s.pools == null || s.pools === 0)) {
        return `${s.source}=${s.error}${s.ms ? ` ${s.ms}ms` : ""}`;
      }
      const count = s.pools != null ? `${s.pools}/` : "";
      const cache = s.cached ? " cache" : "";
      const err = s.error ? ` ${s.error}` : "";
      return `${s.source} ${count}${s.ms}ms${cache}${err}`;
    })
    .join(" · ");
  const fatal = trace.errors.filter((e) => !/^discover=/.test(e));
  const err = fatal.length && trace.poolCount === 0 ? ` err=${fatal.join("; ").slice(0, 180)}` : "";
  const flags = `${trace.cached ? "hit" : "miss"}${trace.partial ? " partial" : ""}${trace.detail ? " detail" : ""}`;
  return `[dex-pools] ${trace.chain} ${trace.token} ${flags} ${trace.totalMs}ms pools=${trace.poolCount}${
    trace.pricedCount != null ? ` priced=${trace.pricedCount}` : ""
  }${src ? ` ${src}` : ""}${err}`;
}

export async function detectDexPools(chainKey: string, contractRaw: string, opts: DetectOptions): Promise<DexPoolsResult> {
  const cfg = getDexChainConfig(chainKey);
  if (!cfg) throw new Error(`Chain ${chainKey} belum didukung`);
  if (!hasRpcEnv(cfg.rpcEnv)) throw new Error(`${cfg.rpcEnv} belum diisi di .env`);
  const rpcUrl = cfg.rpcEnv;
  const contract = contractRaw.trim();
  const tokenLc = contract.toLowerCase();
  const warnings: string[] = [];
  const bases = cfg.bases.filter((b) => b.address.toLowerCase() !== tokenLc);
  const hopUsd = new Map<string, number>();
  const hopMeta = new Map<string, { symbol: string; decimals: number }>();

  // Balancer discovery paralel dengan ronde 1 (API off-chain, cuma discovery).
  // Mode quick (kolom tabel) tidak butuh Balancer: API ini lambat dan sering menggantung.
  const balancerPromise: Promise<BalancerApiPool[]> = opts.quick === true
    ? Promise.resolve([] as BalancerApiPool[])
    : balancerPools(cfg, contract).catch((error) => {
        warnings.push(error instanceof Error ? error.message : String(error));
        return [] as BalancerApiPool[];
      });

  // ---- Ronde 1: metadata token + getPair/getPool + harga ETH ----
  const r1: Call[] = [];
  const idx: Record<string, number> = {};
  const push = (key: string, call: Call) => {
    idx[key] = r1.length;
    r1.push(call);
  };
  push("decimals", { target: contract, data: enc.noArgs(SEL.decimals) });
  push("symbol", { target: contract, data: enc.noArgs(SEL.symbol) });
  if (cfg.nativeUsdPool) push("ethusd", { target: cfg.nativeUsdPool.pool, data: enc.noArgs(SEL.slot0) });
  for (const b of bases) {
    for (const d of cfg.v2) push(`${d.id}:${b.symbol}`, { target: d.factory, data: enc.getPair(contract, b.address) });
    for (const d of cfg.v3) {
      for (const fee of d.fees) {
        push(`${d.id}:${b.symbol}:${fee}`, { target: d.factory, data: enc.getPool(contract, b.address, fee) });
      }
    }
    for (const d of cfg.solidly) {
      push(`${d.id}:${b.symbol}:v`, { target: d.factory, data: enc.getPairStable(contract, b.address, false) });
      push(`${d.id}:${b.symbol}:s`, { target: d.factory, data: enc.getPairStable(contract, b.address, true) });
    }
    for (const d of cfg.algebra) push(`${d.id}:${b.symbol}`, { target: d.factory, data: enc.poolByPair(contract, b.address) });
    if (cfg.curve) push(`curve:${b.symbol}`, { target: cfg.curve.metaRegistry, data: enc.findPools(contract, b.address) });
  }
  for (const d of cfg.solidly) {
    push(`${d.id}:fee:v`, { target: d.factory, data: enc.getFee(false) });
    push(`${d.id}:fee:s`, { target: d.factory, data: enc.getFee(true) });
  }
  // Uniswap V4 / PancakeSwap Infinity CL: PoolKey standar (tier + hook resmi) untuk native + base token.
  // Mode quick (tabel) hanya probe tier normal secukupnya: hook dinamis Infinity = 15 tier tambahan yang
  // hampir selalu tidak ada pool-nya, dan itu penyumbang panggilan RPC terbesar per baris.
  const v4Quick = opts.quick === true;
  // Mode quick: jatah probe tier per config (V4 dan Infinity masing-masing dibatasi).
  const v4TierCap = v4Quick
    ? Math.max(1, Math.floor(V4_QUICK_MAX_PROBES / Math.max(1, cfg.v4.length)))
    : Infinity;
  const v4Bases = cfg.v4.length ? [...(cfg.native ? [cfg.native] : []), ...bases] : [];
  const v4Keys: Array<{ v4: V4Config; tier: V4Tier; base: BaseToken; key: V4Key; id: string; tag: string }> = [];
  for (const v4 of cfg.v4) {
    for (const b of v4Bases) {
      // Mode quick: hanya tier tanpa hook (fee tetap), dibatasi per config.
      const tiers = v4Quick ? v4.tiers.filter((t) => !t.hooks).slice(0, v4TierCap) : v4.tiers;
      for (const t of tiers) {
        const tokenIs0 = isLower(contract, b.address);
        const hooks = t.hooks ?? ZERO_ADDRESS;
        const key: V4Key = {
          currency0: tokenIs0 ? contract : b.address,
          currency1: tokenIs0 ? b.address : contract,
          fee: t.fee,
          tickSpacing: t.tickSpacing,
          hooks,
        };
        if (v4.kind === "pcs" && v4.poolManager) {
          key.poolManager = v4.poolManager;
          key.parameters = pcsClParameters(t.tickSpacing, t.hookBitmap ?? 0);
        }
        const id = v4PoolId(key);
        const tag = `${v4.id}:${b.symbol}:${t.fee}:${t.tickSpacing}:${hooks.slice(0, 10)}`;
        v4Keys.push({ v4, tier: t, base: b, key, id, tag });
        push(`${tag}:slot0`, { target: v4.stateView, data: enc.v4Slot0(id) });
        push(`${tag}:liq`, { target: v4.stateView, data: enc.v4Liquidity(id) });
      }
    }
  }
  let res1: CallResult[];
  try {
    const mcT0 = Date.now();
    res1 = await multicall(rpcUrl, cfg, r1);
    opts.timings?.push({ source: "multicall", ms: Date.now() - mcT0 });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const tag = isRetryableRpcError(error) && /429/.test(raw) ? "429" : raw.slice(0, 120);
    opts.timings?.push({ source: "multicall", ms: 0, error: tag });
    warnings.push(`multicall=${tag}`);
    return {
      chain: chainKey,
      chainName: cfg.name,
      contract,
      symbol: null,
      decimals: null,
      sizeUsd: opts.sizeUsd,
      refUsd: null,
      refSource: null,
      pools: [],
      cow: null,
      bestDex: null,
      bestPool: null,
      bestExecUsd: null,
      gapPct: null,
      vsCowPct: null,
      dexes: [],
      fetchedAt: Date.now(),
      warnings,
      partial: true,
    };
  }
  const get1 = (key: string): CallResult | null => (idx[key] == null ? null : res1[idx[key]] ?? null);

  const decRes = get1("decimals");
  const decimals = decRes?.success && decRes.data.length >= 64 ? Number(readUint(decRes.data, 0)) : null;
  if (decimals == null || decimals > 36) {
    // Bukan ERC-20 di chain ini: hasil kosong (kolom tampil "-").
    return {
      chain: chainKey,
      chainName: cfg.name,
      contract,
      symbol: null,
      decimals: null,
      sizeUsd: opts.sizeUsd,
      refUsd: null,
      refSource: null,
      pools: [],
      cow: null,
      bestDex: null,
      bestPool: null,
      bestExecUsd: null,
      gapPct: null,
      vsCowPct: null,
      dexes: [],
      fetchedAt: Date.now(),
      warnings: ["Bukan kontrak ERC-20 di chain ini (decimals() gagal)"],
    };
  }
  // Discovery getLogs: latar belakang, prioritas rendah, tidak boleh menggagalkan hasil getPair/getPool.
  const discoverPromise = discoverEvmPools({
    chain: chainKey,
    envName: cfg.rpcEnv,
    token: contract,
    factories: factoryWatches(cfg),
    known: new Set(),
    waitMs: 0,
  }).catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    warnings.push(`discover=${/429/.test(msg) ? "429 skipped" : msg.slice(0, 120)}`);
    return null;
  });

  const symRes = get1("symbol");
  const symbol = symRes?.success ? decodeString(symRes.data) : null;

  let ethUsd: number | null = null;
  const ethRes = get1("ethusd");
  if (ethRes?.success && cfg.nativeUsdPool) {
    const sqrt = readUint(ethRes.data, 0);
    // native (WETH/WBNB) sebagai "token", stable sebagai base
    ethUsd = v3PriceInBase(sqrt, !cfg.nativeUsdPool.usdIsToken0, cfg.weth.decimals, cfg.nativeUsdPool.usdDecimals);
  }
  if (!ethUsd) warnings.push(`Harga ${cfg.weth.symbol} tidak terbaca; pool ${cfg.weth.symbol} dihitung tanpa USD`);
  const baseUsd = (b: BaseToken): number | null => {
    if (b.stable) return 1;
    if (b.address.toLowerCase() === cfg.weth.address.toLowerCase() || isNativeAddr(b.address)) return ethUsd;
    return hopUsd.get(b.address.toLowerCase()) ?? null;
  };

  const candidates: Candidate[] = [];
  for (const b of bases) {
    for (const d of cfg.v2) {
      const dex = d.id;
      const r = get1(`${dex}:${b.symbol}`);
      if (!r?.success) continue;
      const pair = readAddr(r.data, 0);
      if (pair.toLowerCase() === ZERO_ADDRESS) continue;
      candidates.push({
        base: b,
        kind: "v2",
        router: d.router,
        info: {
          dex,
          pool: pair,
          pair: `${symbol ?? "TOKEN"}/${b.symbol}`,
          quoteToken: b.address,
          quoteSymbol: b.symbol,
          feePct: d.feePct,
          reserveToken: null,
          reserveQuote: null,
          liquidityUsd: null,
          midUsd: null,
          execUsd: null,
          impactPct: null,
          untradeable: false,
        },
      });
    }
    for (const d of cfg.v3) for (const fee of d.fees) {
      const r = get1(`${d.id}:${b.symbol}:${fee}`);
      if (!r?.success) continue;
      const pool = readAddr(r.data, 0);
      if (pool.toLowerCase() === ZERO_ADDRESS) continue;
      candidates.push({
        base: b,
        fee,
        kind: "v3",
        router: d.quoter,
        info: {
          dex: d.id,
          pool,
          pair: `${symbol ?? "TOKEN"}/${b.symbol}`,
          quoteToken: b.address,
          quoteSymbol: b.symbol,
          feePct: fee / 10_000,
          reserveToken: null,
          reserveQuote: null,
          liquidityUsd: null,
          midUsd: null,
          execUsd: null,
          impactPct: null,
          untradeable: false,
        },
      });
    }
  }

  const pairLabel = (b: BaseToken) => `${symbol ?? "TOKEN"}/${b.symbol}`;
  // THENA classic (Solidly): volatile + stable.
  for (const d of cfg.solidly) {
    const feeOf = (k: "v" | "s"): number | null => {
      const r = get1(`${d.id}:fee:${k}`);
      return r?.success && r.data.length >= 64 ? Number(readUint(r.data, 0)) / 100 : null;
    };
    for (const b of bases) {
      for (const k of ["v", "s"] as const) {
        const r = get1(`${d.id}:${b.symbol}:${k}`);
        if (!r?.success) continue;
        const pair = readAddr(r.data, 0);
        if (pair.toLowerCase() === ZERO_ADDRESS) continue;
        const info = emptyPoolInfo(d.id, pair, pairLabel(b), b, feeOf(k));
        info.stable = k === "s";
        info.note = k === "s" ? "stable" : "volatile";
        candidates.push({ base: b, kind: "solidly", info });
      }
    }
  }
  // Algebra (THENA Fusion / THENA V3 / QuickSwap V3): 1 pool per pasangan.
  for (const d of cfg.algebra) {
    for (const b of bases) {
      const r = get1(`${d.id}:${b.symbol}`);
      if (!r?.success) continue;
      const pool = readAddr(r.data, 0);
      if (pool.toLowerCase() === ZERO_ADDRESS) continue;
      const info = emptyPoolInfo(d.id, pool, pairLabel(b), b, null);
      if (!d.quoter) info.note = "tanpa quoter resmi · harga mid";
      candidates.push({ base: b, kind: "algebra", router: d.quoter, info });
    }
  }
  // Curve: pool dari MetaRegistry.
  if (cfg.curve) {
    const seen = new Set<string>();
    for (const b of bases) {
      const r = get1(`curve:${b.symbol}`);
      if (!r?.success || r.data.length < 128) continue;
      const addrs = readUintArrayAt(r.data, Number(readUint(r.data, 0))).map((v) => "0x" + v.toString(16).padStart(40, "0"));
      let n = 0;
      for (const pool of addrs) {
        const key = `${pool.toLowerCase()}|${b.address.toLowerCase()}`;
        if (pool.toLowerCase() === ZERO_ADDRESS || seen.has(key)) continue;
        seen.add(key);
        candidates.push({ base: b, kind: "curve", info: emptyPoolInfo(cfg.curve.id, pool, pairLabel(b), b, null) });
        if (++n >= MAX_CURVE_POOLS_PER_BASE) break;
      }
    }
  }
  // Uniswap V4 / Infinity CL: pool ada kalau sqrtPriceX96 != 0.
  for (const k of v4Keys) {
    const s0 = get1(`${k.tag}:slot0`);
    if (!s0?.success || s0.data.length < 256) continue;
    const sqrt = readUint(s0.data, 0);
    if (sqrt === BigInt(0)) continue;
    const lpFee = Number(readUint(s0.data, 3));
    const lr = get1(`${k.tag}:liq`);
    const L = lr?.success ? readUint(lr.data, 0) : BigInt(0);
    const info = emptyPoolInfo(k.v4.id, k.id, pairLabel(k.base), k.base, lpFee / 10_000);
    info.poolId = k.id;
    info.v4Key = k.key;
    info.v3Liquidity = L.toString();
    info.liqIsDepth = true;
    const tokenIs0 = k.key.currency0.toLowerCase() === tokenLc;
    const bu = baseUsd(k.base);
    const priceInBase = v3PriceInBase(sqrt, tokenIs0, decimals, k.base.decimals);
    const dyn = k.tier.hooks && k.tier.fee === PCS_DYNAMIC_FEE_FLAG ? "dynamic fee hook · " : "";
    if (L === BigInt(0)) {
      info.untradeable = true;
      info.note = `${dyn}liquidity() = 0`;
    } else if (priceInBase != null && bu != null) {
      info.midUsd = priceInBase * bu;
      info.liquidityUsd = v4DepthUsd(L, sqrt, tokenIs0, decimals, k.base.decimals, info.midUsd, bu);
      info.activeDepthUsd = info.liquidityUsd;
      info.note = `${dyn}kedalaman ±${V4_DEPTH_PCT * 100}% (L aktif)`;
    } else if (dyn) info.note = dyn.replace(/ · $/, "");
    candidates.push({ base: k.base, kind: "v4", router: k.v4.quoter, v4L: L, info });
  }

  // Balancer: pool yang berisi token + salah satu base token.
  const balApi = await balancerPromise;
  type BalCand = { api: BalancerApiPool; base: BaseToken };
  const balCands: BalCand[] = [];
  for (const p of balApi) {
    const addrs = p.poolTokens.map((t) => t.address.toLowerCase());
    if (!addrs.includes(tokenLc)) continue;
    const base = bases.find((b) => addrs.includes(b.address.toLowerCase()));
    if (!base) continue;
    balCands.push({ api: p, base });
    if (balCands.length >= 3) break;
  }

  // ---- Discovery event pabrik (cache) + hop harga USD untuk counter non-whitelist ----
  const knownPool = new Set(candidates.map((c) => c.info.pool.toLowerCase()));
  const discT0 = Date.now();
  const disc = await discoverPromise;
  const discErr = disc?.warning
    ? /429/.test(disc.warning)
      ? "429 skipped"
      : /paused/.test(disc.warning)
        ? disc.warning.replace(/^discover=/, "")
        : /pending/.test(disc.warning)
          ? "pending"
          : disc.warning.slice(0, 80)
    : undefined;
  opts.timings?.push({
    source: "discover",
    ms: Date.now() - discT0,
    pools: disc?.pools.length ?? 0,
    error: discErr && (disc?.pools.length ?? 0) === 0 ? discErr : disc?.warning && discErr !== "pending" && disc?.partial ? discErr : undefined,
    cached: Boolean(disc?.warning?.includes("cache")),
  });
  if (disc?.warning && !warnings.includes(disc.warning)) warnings.push(disc.warning);
  const pendingV4: Array<{ poolId: string; other: BaseToken; fee: number; tickSpacing: number; hooks: string; dex: DexId }> = [];
  const unknownOthers: string[] = [];
  const seenOther = new Set<string>();
  let added = 0;
  for (const p of disc?.pools ?? []) {
    if (knownPool.has(p.pool.toLowerCase()) || p.other.toLowerCase() === tokenLc) continue;
    if (added >= 30) break;
    const otherLc = p.other.toLowerCase();
    const knownBase =
      bases.find((b) => b.address.toLowerCase() === otherLc) ??
      (otherLc === cfg.weth.address.toLowerCase() ? cfg.weth : null);
    const base: BaseToken = knownBase ?? {
      symbol: hopMeta.get(otherLc)?.symbol ?? `${p.other.slice(0, 6)}…`,
      address: p.other,
      decimals: hopMeta.get(otherLc)?.decimals ?? 18,
      stable: false,
    };
    if (!knownBase && !seenOther.has(otherLc)) {
      seenOther.add(otherLc);
      unknownOthers.push(p.other);
    }
    if (p.kind === "v4") {
      pendingV4.push({
        poolId: p.pool,
        other: base,
        fee: p.fee ?? 0,
        tickSpacing: p.tickSpacing ?? 0,
        hooks: p.hooks ?? ZERO_ADDRESS,
        dex: p.dex,
      });
      added += 1;
      continue;
    }
    const pair = `${symbol ?? "TOKEN"}/${base.symbol}`;
    if (p.kind === "v2") {
      const dex = cfg.v2.find((d) => d.id === p.dex);
      if (!dex) continue;
      candidates.push({
        base,
        kind: "v2",
        router: dex.router,
        info: emptyPoolInfo(p.dex, p.pool, pair, base, dex.feePct),
      });
    } else if (p.kind === "v3") {
      const dex = cfg.v3.find((d) => d.id === p.dex);
      if (!dex || p.fee == null) continue;
      const info = emptyPoolInfo(p.dex, p.pool, pair, base, p.fee / 10_000);
      candidates.push({ base, fee: p.fee, kind: "v3", router: dex.quoter, info });
    } else if (p.kind === "solidly") {
      const info = emptyPoolInfo(p.dex, p.pool, pair, base, null);
      info.stable = Boolean(p.stable);
      info.note = p.stable ? "stable" : "volatile";
      candidates.push({ base, kind: "solidly", info });
    } else {
      continue;
    }
    knownPool.add(p.pool.toLowerCase());
    added += 1;
  }

  if (unknownOthers.length && opts.detail === true) {
    try {
      const hopT0 = Date.now();
      const priced = await hopQuoteUsd(rpcUrl, cfg, unknownOthers.slice(0, 20), ethUsd);
      opts.timings?.push({ source: "hops", ms: Date.now() - hopT0, pools: priced.size });
      const meta = (priced as Map<string, { usd: number; symbol: string; decimals: number }> & { meta?: Map<string, { dec: number; symbol: string }> }).meta;
      for (const [addr, v] of priced) hopUsd.set(addr, v.usd);
      if (meta) {
        for (const [addr, m] of meta) hopMeta.set(addr.toLowerCase(), { symbol: m.symbol, decimals: m.dec });
      }
      for (const v of priced.values()) {
        // already set
        void v;
      }
      for (const c of candidates) {
        const meta2 = hopMeta.get(c.base.address.toLowerCase());
        const usd = hopUsd.get(c.base.address.toLowerCase());
        if (meta2 && !c.base.stable && c.base.address.toLowerCase() !== cfg.weth.address.toLowerCase()) {
          c.base = { ...c.base, symbol: meta2.symbol, decimals: meta2.decimals };
          c.info.quoteSymbol = meta2.symbol;
          c.info.pair = `${symbol ?? "TOKEN"}/${meta2.symbol}`;
        }
        if (usd != null && !c.info.note?.includes("hop")) {
          // mid dihitung di ronde 2 setelah reserves
        }
      }
      for (const v of pendingV4) {
        const meta2 = hopMeta.get(v.other.address.toLowerCase());
        if (meta2) v.other = { ...v.other, symbol: meta2.symbol, decimals: meta2.decimals };
      }
    } catch (e) {
      warnings.push(`Hop harga USD: ${e instanceof Error ? e.message : e}`);
    }
  }

  // V4 discovered: baca StateView (PoolKey dari event Initialize).
  if (pendingV4.length) {
    const v4cfg = cfg.v4.find((v) => v.kind === "uni" && v.id === "univ4") ?? cfg.v4.find((v) => v.kind === "uni");
    if (v4cfg) {
      const rv: Call[] = [];
      const tags: string[] = [];
      for (const it of pendingV4) {
        tags.push(it.poolId);
        rv.push({ target: v4cfg.stateView, data: enc.v4Slot0(it.poolId) });
        rv.push({ target: v4cfg.stateView, data: enc.v4Liquidity(it.poolId) });
      }
      try {
        const resV = await multicall(rpcUrl, cfg, rv);
        pendingV4.forEach((it, i) => {
          const s0 = resV[i * 2];
          const lr = resV[i * 2 + 1];
          if (!s0?.success || s0.data.length < 256) return;
          const sqrt = readUint(s0.data, 0);
          if (sqrt === BigInt(0)) return;
          const lpFee = Number(readUint(s0.data, 3));
          const L = lr?.success ? readUint(lr.data, 0) : BigInt(0);
          const tokenIs0 = isLower(contract, it.other.address);
          const key: V4Key = {
            currency0: tokenIs0 ? contract : it.other.address,
            currency1: tokenIs0 ? it.other.address : contract,
            fee: it.fee,
            tickSpacing: it.tickSpacing,
            hooks: it.hooks,
          };
          const info = emptyPoolInfo(it.dex, it.poolId, `${symbol ?? "TOKEN"}/${it.other.symbol}`, it.other, lpFee / 10_000);
          info.poolId = it.poolId;
          info.v4Key = key;
          info.v3Liquidity = L.toString();
          info.liqIsDepth = true;
          const bu = baseUsd(it.other);
          const priceInBase = v3PriceInBase(sqrt, tokenIs0, decimals, it.other.decimals);
          if (L === BigInt(0)) {
            info.untradeable = true;
            info.note = "event · liquidity() = 0";
          } else if (priceInBase != null && bu != null) {
            info.midUsd = priceInBase * bu;
            info.liquidityUsd = v4DepthUsd(L, sqrt, tokenIs0, decimals, it.other.decimals, info.midUsd, bu);
            info.activeDepthUsd = info.liquidityUsd;
            info.note = `event · kedalaman ±${V4_DEPTH_PCT * 100}% (L aktif)${bu !== 1 && !it.other.stable ? " · hop" : ""}`;
          } else {
            info.note = "event · tanpa harga USD";
          }
          candidates.push({ base: it.other, kind: "v4", router: v4cfg.quoter, v4L: L, info });
        });
      } catch (e) {
        warnings.push(`V4 event StateView: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  // ---- Ronde 2: reserves / liquidity / slot0 / saldo / getPoolTokens ----
  const r2: Call[] = [];
  const r2Map: Array<{ cand: Candidate | null; bal?: BalCand; kind: string }> = [];
  const push2 = (call: Call, kind: string, cand: Candidate | null, bal?: BalCand) => {
    r2.push(call);
    r2Map.push({ cand, bal, kind });
  };
  for (const c of candidates) {
    if (c.kind === "v3" || c.kind === "algebra") {
      push2({ target: c.info.pool, data: enc.noArgs(SEL.liquidity) }, "liq", c);
      push2({ target: c.info.pool, data: enc.noArgs(c.kind === "v3" ? SEL.slot0 : SEL.globalState) }, c.kind === "v3" ? "slot0" : "gstate", c);
      push2({ target: contract, data: enc.balanceOf(c.info.pool) }, "balTok", c);
      push2({ target: c.base.address, data: enc.balanceOf(c.info.pool) }, "balBase", c);
    } else if (c.kind === "curve" && cfg.curve) {
      push2({ target: cfg.curve.metaRegistry, data: enc.coinIndices(c.info.pool, contract, c.base.address) }, "cidx", c);
      push2({ target: cfg.curve.metaRegistry, data: enc.getBalances(c.info.pool) }, "cbal", c);
      push2({ target: c.info.pool, data: enc.noArgs(SEL.fee) }, "cfee", c);
    } else if (c.kind === "v2" || c.kind === "solidly") {
      push2({ target: c.info.pool, data: enc.noArgs(SEL.getReserves) }, "reserves", c);
      if (c.kind === "v2" && cfg.v2.find((d) => d.id === c.info.dex)?.feeFromPair) {
        push2({ target: c.info.pool, data: enc.noArgs(SEL.swapFee) }, "swapFee", c);
      }
    }
  }
  if (cfg.balancerVault) {
    for (const b of balCands) push2({ target: cfg.balancerVault, data: enc.getPoolTokens(b.api.id) }, "poolTokens", null, b);
  }
  const res2 = await multicall(rpcUrl, cfg, r2);

  const v3Sqrt = new Map<Candidate, bigint>();
  res2.forEach((r, i) => {
    const m = r2Map[i];
    if (m.bal) {
      const b = m.bal;
      const cand: Candidate = {
        base: b.base,
        kind: "balancer",
        info: {
          dex: "balancer",
          pool: b.api.address,
          poolId: b.api.id,
          pair: `${symbol ?? "TOKEN"}/${b.base.symbol}`,
          quoteToken: b.base.address,
          quoteSymbol: b.base.symbol,
          feePct: b.api.dynamicData?.swapFee != null ? Math.round(Number(b.api.dynamicData.swapFee) * 1e6) / 1e4 : null,
          reserveToken: null,
          reserveQuote: null,
          liquidityUsd: b.api.dynamicData?.totalLiquidity != null ? Number(b.api.dynamicData.totalLiquidity) : null,
          midUsd: null,
          execUsd: null,
          impactPct: null,
          untradeable: false,
          note: b.api.type,
        },
      };
      if (r.success) {
        const tokensOff = Number(readUint(r.data, 0));
        const balsOff = Number(readUint(r.data, 1));
        const tokens = readUintArrayAt(r.data, tokensOff).map((v) => "0x" + v.toString(16).padStart(40, "0"));
        const bals = readUintArrayAt(r.data, balsOff);
        const ti = tokens.findIndex((t) => t.toLowerCase() === tokenLc);
        const bi = tokens.findIndex((t) => t.toLowerCase() === b.base.address.toLowerCase());
        if (ti >= 0) cand.info.reserveToken = toHuman(bals[ti] ?? BigInt(0), decimals);
        if (bi >= 0) cand.info.reserveQuote = toHuman(bals[bi] ?? BigInt(0), b.base.decimals);
        if (!cand.info.reserveToken || !cand.info.reserveQuote) {
          cand.info.untradeable = true;
          cand.info.note = `${b.api.type} · saldo on-chain 0`;
        }
      } else {
        cand.info.untradeable = true;
        cand.info.note = "getPoolTokens gagal";
      }
      candidates.push(cand);
      return;
    }
    const c = m.cand;
    if (!c) return;
    const bu = baseUsd(c.base);
    const tokenIs0 = isLower(contract, c.base.address);
    if (m.kind === "reserves") {
      if (!r.success) {
        c.info.untradeable = true;
        return;
      }
      const r0 = readUint(r.data, 0);
      const r1v = readUint(r.data, 1);
      const rt = tokenIs0 ? r0 : r1v;
      const rb = tokenIs0 ? r1v : r0;
      c.info.reserveToken = toHuman(rt, decimals);
      c.info.reserveQuote = toHuman(rb, c.base.decimals);
      if (rt === BigInt(0) || rb === BigInt(0)) c.info.untradeable = true;
      else if (bu != null) {
        // Solidly stable: kurva x³y+y³x -> mid dari quote kecil (ronde 3), bukan rasio reserve.
        if (!c.info.stable) c.info.midUsd = (c.info.reserveQuote / c.info.reserveToken) * bu;
        c.info.liquidityUsd = c.info.reserveQuote * bu * 2;
        // x*y=k = posisi full-range: L = sqrt(r0*r1), sqrtP = sqrt(r1/r0) -> kedalaman ±2% sama rumusnya dengan V3.
        if (!c.info.stable && c.info.midUsd != null) {
          const r0n = Number(tokenIs0 ? rt : rb);
          const r1n = Number(tokenIs0 ? rb : rt);
          c.info.activeDepthUsd = clDepthUsdFloat(Math.sqrt(r0n * r1n), Math.sqrt(r1n / r0n), tokenIs0, decimals, c.base.decimals, c.info.midUsd, bu);
        }
      }
    } else if (m.kind === "swapFee") {
      if (r.success && r.data.length >= 64) c.info.feePct = Number(readUint(r.data, 0)) / 10;
    } else if (m.kind === "gstate") {
      // Algebra globalState: (uint160 price, int24 tick, uint16 fee, ...) — fee satuan 1e-6.
      if (r.success && r.data.length >= 192) {
        v3Sqrt.set(c, readUint(r.data, 0));
        c.info.feePct = Number(readUint(r.data, 2)) / 10_000;
      }
    } else if (m.kind === "cidx") {
      if (r.success && r.data.length >= 192) {
        c.info.curveIdx = { i: Number(readUint(r.data, 0)), j: Number(readUint(r.data, 1)), uint: false };
        c.curveUnderlying = readUint(r.data, 2) === BigInt(1);
      } else {
        c.info.untradeable = true;
        c.info.note = "get_coin_indices gagal";
      }
    } else if (m.kind === "cbal") {
      if (r.success && r.data.length >= 64 * 8 && c.info.curveIdx && !c.curveUnderlying) {
        const rt = readUint(r.data, c.info.curveIdx.i);
        const rb = readUint(r.data, c.info.curveIdx.j);
        c.info.reserveToken = toHuman(rt, decimals);
        c.info.reserveQuote = toHuman(rb, c.base.decimals);
        if (rt === BigInt(0) || rb === BigInt(0)) {
          c.info.untradeable = true;
          c.info.note = "saldo pool 0";
        } else if (bu != null) c.info.liquidityUsd = c.info.reserveQuote * bu;
      } else if (c.curveUnderlying) {
        c.info.untradeable = true;
        c.info.note = "metapool underlying (tidak didukung)";
      }
    } else if (m.kind === "cfee") {
      if (r.success && r.data.length >= 64) c.info.feePct = Number(readUint(r.data, 0)) / 1e8;
    } else if (m.kind === "liq") {
      const liq = r.success ? readUint(r.data, 0) : BigInt(0);
      c.info.v3Liquidity = liq.toString();
      if (liq === BigInt(0)) {
        c.info.untradeable = true;
        c.info.note = "liquidity() = 0";
      }
    } else if (m.kind === "slot0") {
      if (r.success) v3Sqrt.set(c, readUint(r.data, 0));
    } else if (m.kind === "balTok") {
      if (r.success) c.info.reserveToken = toHuman(readUint(r.data, 0), decimals);
    } else if (m.kind === "balBase") {
      if (r.success) {
        c.info.reserveQuote = toHuman(readUint(r.data, 0), c.base.decimals);
        if (bu != null) c.info.liquidityUsd = c.info.reserveQuote * bu;
      }
    }
  });
  for (const [c, sqrt] of v3Sqrt) {
    const bu = baseUsd(c.base);
    const tokenIs0 = isLower(contract, c.base.address);
    const priceInBase = v3PriceInBase(sqrt, tokenIs0, decimals, c.base.decimals);
    if (priceInBase != null && bu != null && !c.info.untradeable) {
      c.info.midUsd = priceInBase * bu;
      if (c.info.liquidityUsd != null && c.info.reserveToken != null) {
        c.info.liquidityUsd += c.info.reserveToken * c.info.midUsd;
      }
      // Likuiditas AKTIF (L di tick sekarang) untuk ±2%; balanceOf di atas = TVL termasuk posisi di luar range.
      const L = c.info.v3Liquidity ? BigInt(c.info.v3Liquidity) : BigInt(0);
      c.info.activeDepthUsd = L > BigInt(0) ? (v4DepthUsd(L, sqrt, tokenIs0, decimals, c.base.decimals, c.info.midUsd, bu) ?? 0) : 0;
    }
  }

  for (const c of candidates) {
    if (!c.info.untradeable && c.info.midUsd == null) {
      const hop = hopUsd.has(c.base.address.toLowerCase());
      const tag = hop ? "hop gagal" : "tanpa harga USD";
      if (!c.info.note || !c.info.note.includes("tanpa harga USD")) {
        c.info.note = c.info.note ? `${c.info.note} · ${tag}` : tag;
      }
    }
  }

  // ---- Harga referensi untuk ukuran trade ----
  // Tandai pool konsentrasi (V3/Algebra) yang likuiditas aktifnya jauh di bawah TVL (mis. hampir semua posisi out-of-range).
  for (const c of candidates) markThin(c.info);
  let refUsd: number | null = null;
  let refSource: string | null = null;
  // Pilih pool dengan kedalaman AKTIF terbesar (bukan TVL), pool tipis dilewati kalau ada alternatif.
  let bestScore = 0;
  for (const thinPass of [false, true]) {
    for (const c of candidates) {
      if (c.info.untradeable || c.info.midUsd == null || Boolean(c.info.thin) !== thinPass) continue;
      const score = poolDepthScore(c.info);
      if (score == null) continue;
      if (score > bestScore) {
        bestScore = score;
        refUsd = c.info.midUsd;
        refSource = `${c.info.dex} ${c.info.pair}${c.info.feePct != null ? ` ${c.info.feePct}%` : ""}`;
      }
    }
    if (refUsd != null) break;
  }
  if (refUsd == null && opts.hintUsd && opts.hintUsd > 0) {
    refUsd = opts.hintUsd;
    refSource = "harga CEX (exchange)";
  }

  const sizeUsd = opts.sizeUsd;
  const amountIn = refUsd ? fromHuman(sizeUsd / refUsd, decimals) : BigInt(0);
  const amountSmall = amountIn > BigInt(100) ? amountIn / BigInt(100) : amountIn;
  if (!refUsd) warnings.push("Harga referensi tidak ada; quote eksekusi dilewati");

  // ---- Ronde 3: quote eksekusi (size + kecil) ----
  // Mode quick (kolom tabel) tidak butuh exec/impact: cukup ada pool + harga mid + DEX-nya.
  // Ronde ini 2 quote per pool dan hampir selalu jadi beban terbesar kedua setelah probe V4.
  const quick = opts.quick === true;
  const r3: Call[] = [];
  const r3Map: Array<{ cand: Candidate; small: boolean; curveUint?: boolean }> = [];
  /** Pool tanpa metode quote (Algebra tanpa quoter resmi) tidak boleh ditandai untradeable karena quote kosong. */
  const hasQuote = (c: Candidate) => !(c.kind === "algebra" && !c.router);
  if (amountIn > BigInt(0) && !quick) {
    for (const c of candidates) {
      if (c.info.untradeable) continue;
      for (const small of [false, true]) {
        const amt = small ? amountSmall : amountIn;
        const calls: Array<{ call: Call; curveUint?: boolean }> = [];
        if (c.kind === "v3" && c.router && c.fee != null) {
          calls.push({ call: { target: c.router, data: enc.quoteExactInputSingle(contract, c.base.address, amt, c.fee) } });
        } else if (c.kind === "v2" && c.router) {
          calls.push({ call: { target: c.router, data: enc.getAmountsOut(amt, [contract, c.base.address]) } });
        } else if (c.kind === "balancer" && cfg.balancerVault && c.info.poolId) {
          calls.push({
            call: { target: cfg.balancerVault, data: enc.queryBatchSwap(c.info.poolId, amt, contract, c.base.address, cfg.multicall3) },
          });
        } else if (c.kind === "solidly") {
          calls.push({ call: { target: c.info.pool, data: enc.pairGetAmountOut(amt, contract) } });
        } else if (c.kind === "algebra" && c.router) {
          calls.push({ call: { target: c.router, data: enc.algebraQuote(contract, c.base.address, amt) } });
        } else if (c.kind === "v4" && c.router && c.info.v4Key) {
          const zeroForOne = c.info.v4Key.currency0.toLowerCase() === tokenLc;
          calls.push({ call: { target: c.router, data: enc.v4Quote(c.info.v4Key, zeroForOne, amt) } });
        } else if (c.kind === "curve" && c.info.curveIdx) {
          // Stableswap pakai int128, cryptoswap/NG uint256: coba keduanya, ambil yang sukses.
          for (const u of [false, true]) {
            calls.push({ call: { target: c.info.pool, data: enc.getDy(u, c.info.curveIdx.i, c.info.curveIdx.j, amt) }, curveUint: u });
          }
        }
        for (const x of calls) {
          r3.push(x.call);
          r3Map.push({ cand: c, small, curveUint: x.curveUint });
        }
      }
    }
  }
  const res3 = await multicall(rpcUrl, cfg, r3);
  const smallOut = new Map<Candidate, bigint>();
  const sizeOut = new Map<Candidate, bigint>();
  res3.forEach((r, i) => {
    const { cand, small, curveUint } = r3Map[i];
    if (!r.success || !r.data || r.data.length < 64) return;
    let out = BigInt(0);
    if (cand.kind === "v3" || cand.kind === "solidly" || cand.kind === "algebra" || cand.kind === "v4" || cand.kind === "curve") {
      out = readUint(r.data, 0);
      if (cand.kind === "curve") {
        if (out === BigInt(0)) return;
        if (cand.info.curveIdx && curveUint != null) cand.info.curveIdx.uint = curveUint;
      }
    } else if (cand.kind === "balancer") {
      const deltas = readUintArrayAt(r.data, Number(readUint(r.data, 0)));
      const d1 = deltas[1] ?? BigInt(0);
      const signed = d1 >= BigInt(1) << BigInt(255) ? d1 - TWO_256 : d1;
      out = signed < BigInt(0) ? -signed : BigInt(0);
    } else {
      const amounts = readUintArrayAt(r.data, Number(readUint(r.data, 0)));
      out = amounts[amounts.length - 1] ?? BigInt(0);
    }
    (small ? smallOut : sizeOut).set(cand, out);
  });

  const inHuman = toHuman(amountIn, decimals);
  const inSmallHuman = toHuman(amountSmall, decimals);
  for (const c of candidates) {
    if (c.info.untradeable) continue;
    const bu = baseUsd(c.base);
    const o = sizeOut.get(c);
    const so0 = smallOut.get(c);
    // Mode mid: pool baru untradeable kalau quote KECIL pun gagal (quote ukuran penuh gagal = cuma likuiditas tipis).
    // Mode quick tidak menjalankan quote sama sekali, jadi status untradeable tidak boleh diturunkan dari quote kosong.
    if (!quick && amountIn > BigInt(0) && hasQuote(c) && (!so0 || so0 === BigInt(0)) && (!o || o === BigInt(0))) {
      c.info.untradeable = true;
      c.info.note = c.info.note ? `${c.info.note} · quote gagal` : "quote gagal / likuiditas kurang";
      continue;
    }
    if (o && bu != null && inHuman > 0) {
      c.info.execUsd = (toHuman(o, c.base.decimals) * bu) / inHuman;
      const so = smallOut.get(c);
      const ref =
        so && so > BigInt(0) && inSmallHuman > 0 ? (toHuman(so, c.base.decimals) * bu) / inSmallHuman : c.info.midUsd;
      if (ref && ref > 0) c.info.impactPct = Math.max(0, ((ref - c.info.execUsd) / ref) * 100);
      if (c.info.impactPct != null && c.info.impactPct > THIN_IMPACT_PCT) c.info.thin = true;
      if (c.info.midUsd == null && so && so > BigInt(0) && inSmallHuman > 0) {
        c.info.midUsd = (toHuman(so, c.base.decimals) * bu) / inSmallHuman;
      }
    }
    // Curve: tambah sisi token ke likuiditas setelah mid diketahui (sisi base sudah dari get_balances).
    if (c.kind === "curve" && c.info.midUsd != null && c.info.liquidityUsd != null && c.info.reserveToken != null) {
      c.info.liquidityUsd += c.info.reserveToken * c.info.midUsd;
    }
  }

  // ---- CoW ----
  // CoW API = request HTTP eksternal per token; mode quick (tabel) melewatinya, modal yang mengambil.
  let cow: DexCowInfo | null = null;
  if (cfg.cowNetwork && amountIn > BigInt(0) && !quick) {
    const buy = tokenLc === cfg.weth.address.toLowerCase() ? cfg.bases.find((b) => b.symbol === "USDC")! : cfg.weth;
    const q = await cowQuote(cfg, contract, amountIn, buy);
    if ("buyAmount" in q) {
      const bu = baseUsd(buy);
      cow = {
        ok: true,
        buyToken: buy.symbol,
        execUsd: bu != null && inHuman > 0 ? (toHuman(q.buyAmount, buy.decimals) * bu) / inHuman : null,
      };
    } else {
      cow = { ok: false, buyToken: buy.symbol, execUsd: null, error: q.error };
    }
  } else if (cfg.cowNetwork && !quick) {
    cow = { ok: false, buyToken: cfg.weth.symbol, execUsd: null, error: "tanpa harga referensi" };
  }

  // ---- ringkasan (semua dari harga MID) ----
  const { best, gapPct } = summarizeMid(candidates.map((c) => c.info));
  const bestMid = best?.midUsd ?? null;
  const vsCowPct = bestMid != null && cow?.ok && cow.execUsd ? pct(bestMid, cow.execUsd) : null;

  const dexSet = new Set<DexId>();
  for (const c of candidates) if (!c.info.untradeable) dexSet.add(c.info.dex);
  if (cow?.ok) dexSet.add("cow");
  const order: DexId[] = [
    "univ4",
    "univ3",
    "univ2",
    "sushi",
    "curve",
    "pancakeinf",
    "pancakev3",
    "pancakev2",
    "thenav3",
    "thenafusion",
    "thena",
    "biswap",
    "quickswapv3",
    "quickswapv2",
    "balancer",
    "cow",
  ];

  const pools = candidates
    .map((c) => c.info)
    .sort(
      (a, b) =>
        Number(a.untradeable) - Number(b.untradeable) ||
        (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1) ||
        (b.midUsd ?? -1) - (a.midUsd ?? -1),
    );

  return {
    chain: chainKey,
    chainName: cfg.name,
    contract,
    symbol,
    decimals,
    sizeUsd,
    refUsd,
    refSource,
    pools,
    cow,
    bestDex: best?.dex ?? null,
    bestPool: best?.pool ?? null,
    bestExecUsd: bestMid,
    bestMidUsd: bestMid,
    gapPct,
    vsCowPct,
    dexes: order.filter((d) => dexSet.has(d)),
    fetchedAt: Date.now(),
    warnings,
    partial: Boolean(disc?.partial) || (opts.detail !== true && unknownOthers.length > 0),
    lite: quick || undefined,
  };
}

// ---------- simulasi beli/jual (on-demand dari tooltip) ----------

/**
 * Simulasi per pool pakai base token pool itu sendiri:
 * Jual = token -> base pool, Beli = base pool -> token.
 * Ukuran jual USD = amountUsd / refUsd token; ukuran jual token = amount langsung (desimal token, tanpa konversi USD).
 * Beli selalu amountUsd dalam base pool. V3: QuoterV2 quoteExactInputSingle. V2: rumus constant-product
 * dari getReserves. Balancer: Vault.queryBatchSwap. Impact = quote penuh vs quote 1/100.
 * CoW: quote indikatif arah jual saja (Beli '–').
 */
export async function simulateDexPools(
  result: DexPoolsResult,
  side: DexSimSide,
  amountUsd: number,
  amountUnit: DexSimAmountUnit = "usd",
  amountStr?: string,
): Promise<DexSimResult> {
  const chainKey = result.chain;
  const cfg = getDexChainConfig(chainKey);
  if (!cfg) throw new Error(`Chain ${chainKey} belum didukung`);
  const rpcUrl = cfg.rpcEnv;
  if (!hasRpcEnv(cfg.rpcEnv)) throw new Error(`${cfg.rpcEnv} belum diisi di .env`);
  const contract = result.contract;
  const decimals = result.decimals;
  const unit: DexSimAmountUnit = side === "sell" && amountUnit === "token" ? "token" : "usd";
  const amount = amountUsd;
  const warnings: string[] = [];
  const rows: Record<string, DexSimRow> = {};
  const out: DexSimResult = {
    chain: chainKey,
    contract,
    side,
    amountUsd: unit === "usd" ? amountUsd : 0,
    amount,
    amountUnit: unit,
    resultUnit: side === "sell" && unit === "usd" ? "USD" : "TOKEN",
    rows,
    cow: null,
    bestKey: null,
    fetchedAt: Date.now(),
    warnings,
  };
  if (decimals == null) {
    warnings.push("Desimal token tidak diketahui");
    return out;
  }
  const baseByAddr = new Map([...cfg.bases, ...(cfg.native ? [cfg.native] : [])].map((b) => [b.address.toLowerCase(), b]));

  type Job = { key: string; p: DexPoolInfo; base: BaseToken; kind: PoolKind; fee?: number; feeBps?: number; quoter?: string };
  const jobs: Job[] = [];
  for (const p of result.pools) {
    if (p.untradeable) continue;
    const base = baseByAddr.get(p.quoteToken.toLowerCase());
    if (!base) continue;
    const key = dexPoolKey(p);
    const v3 = cfg.v3.find((d) => d.id === p.dex);
    const v2 = cfg.v2.find((d) => d.id === p.dex);
    const alg = cfg.algebra.find((d) => d.id === p.dex);
    if (v3 && p.feePct != null) jobs.push({ key, p, base, kind: "v3", fee: Math.round(p.feePct * 10_000), quoter: v3.quoter });
    else if (v2) jobs.push({ key, p, base, kind: "v2", feeBps: Math.round((p.feePct ?? v2.feePct) * 100) });
    else if (p.dex === "balancer" && p.poolId && cfg.balancerVault) jobs.push({ key, p, base, kind: "balancer" });
    else if (cfg.solidly.some((d) => d.id === p.dex)) jobs.push({ key, p, base, kind: "solidly" });
    else if (alg?.quoter) jobs.push({ key, p, base, kind: "algebra", quoter: alg.quoter });
    else if (alg) rows[key] = { execUsd: null, impactPct: null, result: null, note: `${p.dex === "thenav3" ? "THENA V3" : "Algebra"}: tanpa quoter resmi` };
    else if (p.v4Key && cfg.v4.some((d) => d.id === p.dex)) jobs.push({ key, p, base, kind: "v4", quoter: cfg.v4.find((d) => d.id === p.dex)!.quoter });
    else if (cfg.curve && p.dex === cfg.curve.id && p.curveIdx) jobs.push({ key, p, base, kind: "curve" });
  }

  // Ronde A: harga native terbaru + reserves V2 terbaru.
  const ra: Call[] = [];
  if (cfg.nativeUsdPool) ra.push({ target: cfg.nativeUsdPool.pool, data: enc.noArgs(SEL.slot0) });
  const v2Jobs = jobs.filter((j) => j.kind === "v2");
  for (const j of v2Jobs) ra.push({ target: j.p.pool, data: enc.noArgs(SEL.getReserves) });
  const resA = await multicall(rpcUrl, cfg, ra);
  let ethUsd: number | null = null;
  let ai = 0;
  if (cfg.nativeUsdPool) {
    const r = resA[ai++];
    if (r?.success) ethUsd = v3PriceInBase(readUint(r.data, 0), !cfg.nativeUsdPool.usdIsToken0, cfg.weth.decimals, cfg.nativeUsdPool.usdDecimals);
  }
  const baseUsd = (b: BaseToken): number | null =>
    b.stable ? 1 : b.address.toLowerCase() === cfg.weth.address.toLowerCase() || isNativeAddr(b.address) ? ethUsd : null;
  const reserves = new Map<Job, { rt: bigint; rb: bigint }>();
  for (const j of v2Jobs) {
    const r = resA[ai++];
    if (!r?.success) continue;
    const r0 = readUint(r.data, 0);
    const r1 = readUint(r.data, 1);
    const tokenIs0 = isLower(contract, j.base.address);
    reserves.set(j, { rt: tokenIs0 ? r0 : r1, rb: tokenIs0 ? r1 : r0 });
  }

  const refUsd = result.refUsd;
  if (side === "sell" && unit === "usd" && !refUsd) warnings.push("Harga referensi tidak ada; simulasi jual dilewati");
  const amountsFor = (j: Job): { full: bigint; small: bigint; inHuman: number } | null => {
    if (side === "sell" && unit === "token") {
      const full = tokenAmountToRaw(amountStr ?? amount, decimals);
      if (full === BigInt(0)) return null;
      return { full, small: full / BigInt(100), inHuman: amount };
    }
    const bu = baseUsd(j.base);
    if (bu == null) return null;
    if (side === "sell") {
      if (!refUsd) return null;
      const inHuman = amountUsd / refUsd;
      const full = fromHuman(inHuman, decimals);
      return { full, small: full / BigInt(100), inHuman };
    }
    const inHuman = amountUsd / bu;
    const full = fromHuman(inHuman, j.base.decimals);
    return { full, small: full / BigInt(100), inHuman };
  };
  const tokenIn = side === "sell" ? contract : null;

  // Ronde B: quote V3 + Balancer (penuh + 1/100).
  const rb: Call[] = [];
  const rbMap: Array<{ j: Job; small: boolean }> = [];
  const outs = new Map<Job, { full?: bigint; small?: bigint }>();
  for (const j of jobs) {
    const amts = amountsFor(j);
    if (!amts || amts.full === BigInt(0)) continue;
    const inAddr = tokenIn ?? j.base.address;
    const outAddr = side === "sell" ? j.base.address : contract;
    for (const small of [false, true]) {
      const amt = small ? amts.small : amts.full;
      if (amt === BigInt(0)) continue;
      if (j.kind === "v3" && j.quoter && j.fee != null) {
        rb.push({ target: j.quoter, data: enc.quoteExactInputSingle(inAddr, outAddr, amt, j.fee) });
        rbMap.push({ j, small });
      } else if (j.kind === "balancer" && cfg.balancerVault && j.p.poolId) {
        rb.push({ target: cfg.balancerVault, data: enc.queryBatchSwap(j.p.poolId, amt, inAddr, outAddr, cfg.multicall3) });
        rbMap.push({ j, small });
      } else if (j.kind === "solidly") {
        rb.push({ target: j.p.pool, data: enc.pairGetAmountOut(amt, inAddr) });
        rbMap.push({ j, small });
      } else if (j.kind === "algebra" && j.quoter) {
        rb.push({ target: j.quoter, data: enc.algebraQuote(inAddr, outAddr, amt) });
        rbMap.push({ j, small });
      } else if (j.kind === "v4" && j.quoter && j.p.v4Key) {
        const zeroForOne = j.p.v4Key.currency0.toLowerCase() === inAddr.toLowerCase();
        rb.push({ target: j.quoter, data: enc.v4Quote(j.p.v4Key, zeroForOne, amt) });
        rbMap.push({ j, small });
      } else if (j.kind === "curve" && j.p.curveIdx) {
        const { i, j: jj, uint } = j.p.curveIdx;
        const [ci, cj] = side === "sell" ? [i, jj] : [jj, i];
        rb.push({ target: j.p.pool, data: enc.getDy(uint, ci, cj, amt) });
        rbMap.push({ j, small });
      } else if (j.kind === "v2") {
        const rs = reserves.get(j);
        if (!rs || rs.rt === BigInt(0) || rs.rb === BigInt(0)) continue;
        const [rIn, rOut] = side === "sell" ? [rs.rt, rs.rb] : [rs.rb, rs.rt];
        const fee = BigInt(Math.max(0, Math.min(10_000, j.feeBps ?? 30)));
        const inWithFee = amt * (BigInt(10_000) - fee);
        const o = (inWithFee * rOut) / (rIn * BigInt(10_000) + inWithFee);
        const cur = outs.get(j) ?? {};
        cur[small ? "small" : "full"] = o;
        outs.set(j, cur);
      }
    }
  }
  const resB = await multicall(rpcUrl, cfg, rb);
  resB.forEach((r, i) => {
    const { j, small } = rbMap[i];
    if (!r.success || !r.data || r.data.length < 64) return;
    let o = BigInt(0);
    if (j.kind !== "balancer") o = readUint(r.data, 0);
    else {
      const deltas = readUintArrayAt(r.data, Number(readUint(r.data, 0)));
      const d1 = deltas[1] ?? BigInt(0);
      const signed = d1 >= BigInt(1) << BigInt(255) ? d1 - TWO_256 : d1;
      o = signed < BigInt(0) ? -signed : BigInt(0);
    }
    const cur = outs.get(j) ?? {};
    cur[small ? "small" : "full"] = o;
    outs.set(j, cur);
  });

  for (const j of jobs) {
    const amts = amountsFor(j);
    const bu = baseUsd(j.base);
    if (!amts) {
      rows[j.key] = {
        execUsd: null,
        impactPct: null,
        result: null,
        note: unit === "token" ? "jumlah token tidak valid" : bu == null ? `harga ${j.base.symbol} tidak ada` : "tanpa harga ref",
      };
      continue;
    }
    const o = outs.get(j);
    if (!o?.full || o.full === BigInt(0)) {
      rows[j.key] = { execUsd: null, impactPct: null, result: null, note: "quote gagal / likuiditas kurang" };
      continue;
    }
    const smallInHuman = amts.inHuman / 100;
    if (side === "sell") {
      const outHuman = toHuman(o.full, j.base.decimals);
      const usd = bu != null ? outHuman * bu : null;
      const exec = amts.inHuman > 0 && usd != null ? usd / amts.inHuman : null;
      const smallOut = o.small && o.small > BigInt(0) ? toHuman(o.small, j.base.decimals) : 0;
      const smallExec = smallOut > 0 && smallInHuman > 0 && bu != null ? (smallOut * bu) / smallInHuman : null;
      const impactFromOut = smallOut > 0 ? Math.max(0, ((smallOut * 100 - outHuman) / (smallOut * 100)) * 100) : null;
      rows[j.key] = {
        execUsd: exec,
        result: usd,
        outAmount: outHuman,
        outSymbol: j.base.symbol,
        outUsd: usd,
        impactPct: exec != null && smallExec ? Math.max(0, ((smallExec - exec) / smallExec) * 100) : impactFromOut,
      };
    } else {
      const tokens = toHuman(o.full, decimals);
      const exec = tokens > 0 ? amountUsd / tokens : null;
      const smallTokens = o.small ? toHuman(o.small, decimals) : 0;
      const smallExec = smallTokens > 0 ? amountUsd / 100 / smallTokens : null;
      rows[j.key] = {
        execUsd: exec,
        result: tokens,
        impactPct: exec != null && smallExec ? Math.max(0, ((exec - smallExec) / smallExec) * 100) : null,
      };
    }
  }

  // CoW: indikatif, arah jual saja.
  if (cfg.cowNetwork) {
    if (side === "buy") {
      out.cow = { execUsd: null, impactPct: null, result: null, note: "CoW: indikatif, simulasi beli tidak tersedia" };
    } else if (unit === "token" || refUsd) {
      const tokenLc = contract.toLowerCase();
      const buy = tokenLc === cfg.weth.address.toLowerCase() ? cfg.bases.find((b) => b.symbol === "USDC")! : cfg.weth;
      const inRaw = unit === "token" ? tokenAmountToRaw(amountStr ?? amount, decimals) : fromHuman(amountUsd / refUsd!, decimals);
      const inHuman = unit === "token" ? amount : amountUsd / refUsd!;
      const q = await cowQuote(cfg, contract, inRaw, buy);
      const bu = baseUsd(buy);
      if ("buyAmount" in q) {
        const outHuman = toHuman(q.buyAmount, buy.decimals);
        const usd = bu != null ? outHuman * bu : null;
        out.cow = {
          execUsd: inHuman > 0 && usd != null ? usd / inHuman : null,
          impactPct: null,
          result: usd,
          outAmount: outHuman,
          outSymbol: buy.symbol,
          outUsd: usd,
          note: "indikatif",
        };
      } else {
        out.cow = { execUsd: null, impactPct: null, result: null, note: "error" in q ? q.error : "tanpa harga" };
      }
    }
  }

  let bestVal = -1;
  for (const [key, row] of Object.entries(rows)) {
    const val = row.outUsd ?? row.result;
    if (val != null && val > bestVal) {
      bestVal = val;
      out.bestKey = key;
    }
  }
  if ((out.cow?.outUsd ?? out.cow?.result) != null && (out.cow!.outUsd ?? out.cow!.result)! > bestVal) out.bestKey = DEX_SIM_COW_KEY;
  return out;
}

// ---------- antrian + cache server ----------

export const DEX_CACHE_TTL_MS = 5 * 60_000;
const DEX_ERROR_TTL_MS = 60_000;
const DEX_RETRYABLE_TTL_MS = 4_000;
const DEX_PARTIAL_TTL_MS = 15_000;
const SERVER_CONCURRENCY = 12;
const JOB_GAP_MS = 40;
const REFINE_CONCURRENCY = 2;

type CacheEntry = { at: number; ttl: number; result?: DexPoolsResult; error?: string };
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<DexPoolsResult>>();
let active = 0;
let refineActive = 0;
let lastStart = 0;
const waiters: Array<() => void> = [];
const refineWaiters: Array<() => void> = [];

async function acquire(background = false): Promise<void> {
  if (background) {
    while (refineActive >= REFINE_CONCURRENCY) {
      await new Promise<void>((resolve) => refineWaiters.push(resolve));
    }
    refineActive += 1;
    return;
  }
  while (active >= SERVER_CONCURRENCY) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  active += 1;
  const wait = lastStart + JOB_GAP_MS - Date.now();
  lastStart = Math.max(Date.now(), lastStart + JOB_GAP_MS);
  if (wait > 0) await sleep(wait);
}

function release(background = false): void {
  if (background) {
    refineActive -= 1;
    refineWaiters.shift()?.();
    return;
  }
  active -= 1;
  waiters.shift()?.();
}

export function dexCacheKey(chain: string, contract: string, sizeUsd: number): string {
  // Mint Solana case-sensitive (base58); alamat EVM tidak.
  const addr = chain === "SOL" ? contract.trim() : contract.trim().toLowerCase();
  return `${chain}|${addr}|${Math.round(sizeUsd * 100) / 100}`;
}

function isRetryableDexMessage(message: string | undefined): boolean {
  return Boolean(message && /429|rate|limit|timeout|HTTP 5|paused|fetch failed/i.test(message));
}

function resultFailedEmpty(result: DexPoolsResult | undefined): boolean {
  if (!result) return false;
  if (result.pools.length > 0) return false;
  return result.warnings.some((w) => isRetryableDexMessage(w) || /^multicall=/.test(w) || /HTTP 429/.test(w));
}

function buildTrace(
  chain: string,
  contract: string,
  result: DexPoolsResult | undefined,
  opts: DetectOptions,
  totalMs: number,
  cached: boolean,
  errors: string[] = [],
): DexPoolTrace {
  const priced = result?.pools.filter((p) => p.midUsd != null).length;
  return {
    chain,
    contract,
    token: shortDexToken(contract, result?.symbol),
    cached,
    detail: opts.detail === true,
    partial: result?.partial,
    totalMs,
    sources: [...(opts.timings ?? [])],
    errors: [
      ...(result?.warnings?.filter((w) => /multicall=|gagal|belum diisi/i.test(w) && !/^discover=/.test(w)) ?? []),
      ...errors.filter((e) => !/^discover=/.test(e)),
    ],
    poolCount: result?.pools.length ?? 0,
    pricedCount: priced,
  };
}

function logTrace(trace: DexPoolTrace): void {
  console.log(formatDexTrace(trace));
}

const refineInflight = new Map<string, Promise<void>>();

function scheduleRefine(chain: string, contract: string, opts: DetectOptions & { force?: boolean }): void {
  const key = dexCacheKey(chain, contract, opts.sizeUsd);
  if (refineInflight.has(key)) return;
  const job = (async () => {
    try {
      await getDexPools(chain, contract, { ...opts, detail: true, force: false, background: true });
    } catch {
      // log sudah di getDexPools
    }
  })().finally(() => {
    refineInflight.delete(key);
  });
  refineInflight.set(key, job);
}

export async function getDexPools(
  chain: string,
  contract: string,
  opts: DetectOptions & { force?: boolean; fresh?: boolean; background?: boolean },
): Promise<{ result: DexPoolsResult; cached: boolean; trace: DexPoolTrace }> {
  const wantQuick = opts.quick === true && opts.detail !== true;
  // Level cache dipisah: hasil quick (tabel) tidak boleh dipakai modal, dan sebaliknya hasil detail boleh
  // memenuhi tabel. Tanpa pemisahan, job quick yang sedang jalan akan "menelan" permintaan detail.
  const level = wantQuick ? "q" : "d";
  const key = `${dexCacheKey(chain, contract, opts.sizeUsd)}|${level}`;
  const quickFallbackKey = `${dexCacheKey(chain, contract, opts.sizeUsd)}|d`;
  const now = Date.now();
  const t0 = Date.now();
  const timings: DexSourceTiming[] = opts.timings ?? [];
  if (!opts.timings) opts.timings = timings;
  const bypassCache = opts.force === true || opts.fresh === true;
  if (bypassCache) {
    cache.delete(key);
    cache.delete(quickFallbackKey);
  }
  const hit = cache.get(key) ?? (wantQuick ? cache.get(quickFallbackKey) : undefined);
  /**
   * Cache hanya memenuhi permintaan kalau level datanya cukup:
   * - modal (detail) wajib hasil non-lite dan tidak partial;
   * - tabel (quick) boleh pakai hasil detail yang sudah ada.
   */
  const hitUsable = (result: DexPoolsResult | undefined): boolean => {
    if (!result) return false;
    if (wantQuick) return true;
    return !(result.partial || result.lite === true);
  };
  if (hit && !bypassCache && now - hit.at < hit.ttl) {
    if (hit.result && hitUsable(hit.result)) {
      const trace = buildTrace(chain, contract, hit.result, opts, Date.now() - t0, true);
      logTrace(trace);
      return { result: hit.result, cached: true, trace };
    }
    if (hit.error && !(opts.detail === true && hit.result?.partial)) {
      const trace = buildTrace(chain, contract, hit.result, opts, Date.now() - t0, true, [hit.error]);
      logTrace(trace);
      throw new Error(hit.error);
    }
  }
  const running = inflight.get(key);
  if (running && !bypassCache) {
    const result = await running;
    const trace = buildTrace(chain, contract, result, opts, Date.now() - t0, false);
    return { result, cached: false, trace };
  }
  const background = opts.background === true;
  const job = (async () => {
    await acquire(background);
    try {
      return chain === "SOL" ? await detectSolanaPools(contract, opts) : await detectDexPools(chain, contract, opts);
    } finally {
      release(background);
    }
  })();
  if (!bypassCache) inflight.set(key, job);
  try {
    const result = await job;
    if (resultFailedEmpty(result)) {
      // Jangan simpan pools=0 karena error sebagai hasil normal (TTL panjang).
      cache.set(key, { at: Date.now(), ttl: DEX_RETRYABLE_TTL_MS, result });
    } else {
      const ttl = result.partial ? DEX_PARTIAL_TTL_MS : DEX_CACHE_TTL_MS;
      cache.set(key, { at: Date.now(), ttl, result });
    }
    if (cache.size > 2000) {
      const cutoff = Date.now() - DEX_CACHE_TTL_MS;
      for (const [k, v] of cache) if (v.at < cutoff) cache.delete(k);
    }
    const trace = buildTrace(chain, contract, result, opts, Date.now() - t0, false);
    logTrace(trace);
    if (result.partial && opts.detail !== true && opts.quick !== true) scheduleRefine(chain, contract, opts);
    return { result, cached: false, trace };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/belum diisi/.test(message)) {
      const ttl = isRetryableDexMessage(message) ? DEX_RETRYABLE_TTL_MS : DEX_ERROR_TTL_MS;
      cache.set(key, { at: Date.now(), ttl, error: message });
    }
    const trace = buildTrace(chain, contract, undefined, opts, Date.now() - t0, false, [message]);
    logTrace(trace);
    throw error;
  } finally {
    if (inflight.get(key) === job) inflight.delete(key);
  }
}

// ---------- simulasi: cache singkat ----------

const SIM_CACHE_TTL_MS = 30_000;
const simCache = new Map<string, { at: number; sim: DexSimResult }>();
const simInflight = new Map<string, Promise<DexSimResult>>();

export async function getDexSim(
  chain: string,
  contract: string,
  side: DexSimSide,
  amountUsd: number,
  opts: DetectOptions & { amountUnit?: DexSimAmountUnit; amountStr?: string },
): Promise<{ sim: DexSimResult; cached: boolean }> {
  const unit: DexSimAmountUnit = side === "sell" && opts.amountUnit === "token" ? "token" : "usd";
  const amtKey =
    unit === "token"
      ? `token|${(opts.amountStr ?? String(amountUsd)).trim()}`
      : `usd|${Math.round(amountUsd * 100) / 100}`;
  const key = `${dexCacheKey(chain, contract, opts.sizeUsd)}|${side}|${amtKey}`;
  const hit = simCache.get(key);
  if (hit && Date.now() - hit.at < SIM_CACHE_TTL_MS) return { sim: hit.sim, cached: true };
  const running = simInflight.get(key);
  if (running) return { sim: await running, cached: false };
  const job = (async () => {
    const { result } = await getDexPools(chain, contract, opts);
    await acquire();
    try {
      return chain === "SOL"
        ? await simulateSolanaPools(result, side, amountUsd, unit, opts.amountStr)
        : await simulateDexPools(result, side, amountUsd, unit, opts.amountStr);
    } finally {
      release();
    }
  })();
  simInflight.set(key, job);
  try {
    const sim = await job;
    simCache.set(key, { at: Date.now(), sim });
    if (simCache.size > 500) {
      const cutoff = Date.now() - SIM_CACHE_TTL_MS;
      for (const [k, v] of simCache) if (v.at < cutoff) simCache.delete(k);
    }
    return { sim, cached: false };
  } finally {
    simInflight.delete(key);
  }
}

// ---------- swap: quote + cek allowance/saldo + estimasi gas (read-only, RPC dari env) ----------

const SEL_ALLOWANCE = "dd62ed3e";
const SEL_APPROVE = "095ea7b3";
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;

async function rpcRaw(rpcEnv: string, method: string, params: unknown[]): Promise<unknown> {
  return rpcCall({ envName: rpcEnv, method, params, priority: "high" });
}

export async function getSwapQuote(req: SwapQuoteRequest): Promise<SwapQuote> {
  if (!req || typeof req !== "object" || typeof req.amount !== "string" || (req.side !== "buy" && req.side !== "sell")) {
    throw new Error("Permintaan swap tidak valid");
  }
  const cfg = getDexChainConfig(req.chain);
  const sw = getSwapDex(req.chain, req.dex);
  if (!cfg || !sw) throw new Error("DEX/chain ini belum didukung untuk swap");
  const rpcUrl = cfg.rpcEnv;
  if (!hasRpcEnv(cfg.rpcEnv)) throw new Error(`${cfg.rpcEnv} belum diisi di .env`);
  if (!EVM_ADDR.test(req.contract) || !EVM_ADDR.test(req.pool) || !EVM_ADDR.test(req.quoteToken)) throw new Error("Alamat tidak valid");
  const owner = req.owner && EVM_ADDR.test(req.owner) ? req.owner : null;
  const base = cfg.bases.find((b) => b.address.toLowerCase() === req.quoteToken.toLowerCase());
  if (!base) throw new Error("Base token pool tidak dikenal");
  const fee = sw.dex.kind === "v3" ? (req.feePct != null ? Math.round(req.feePct * 10_000) : null) : null;
  if (sw.dex.kind === "v3" && (fee == null || !(fee > 0))) throw new Error("Fee tier pool V3 tidak diketahui");
  const poolId = sw.dex.kind === "balancer" ? (req.poolId ?? "") : null;
  if (poolId != null && !/^0x[0-9a-fA-F]{64}$/.test(poolId)) throw new Error("poolId Balancer tidak valid");

  // Ronde 1: metadata token + verifikasi pool via factory.
  const r1: Call[] = [
    { target: req.contract, data: enc.noArgs(SEL.decimals) },
    { target: req.contract, data: enc.noArgs(SEL.symbol) },
    sw.dex.kind === "v2"
      ? { target: sw.dex.factory, data: enc.getPair(req.contract, base.address) }
      : sw.dex.kind === "v3"
        ? { target: sw.dex.factory, data: enc.getPool(req.contract, base.address, fee!) }
        : // Balancer: Vault.getPool(poolId) -> (address pool, specialization)
          { target: sw.dex.router, data: "0xf6c00927" + wordBytes32(poolId!) },
  ];
  if (cfg.nativeUsdPool) r1.push({ target: cfg.nativeUsdPool.pool, data: enc.noArgs(SEL.slot0) });
  const res1 = await multicall(rpcUrl, cfg, r1);
  if (!res1[0]?.success || res1[0].data.length < 64) throw new Error("decimals() token gagal");
  const decimals = Number(readUint(res1[0].data, 0));
  const symbol = (res1[1]?.success ? decodeString(res1[1].data) : null) ?? "TOKEN";
  const poolFromFactory = res1[2]?.success ? readAddr(res1[2].data, 0) : ZERO_ADDRESS;
  const poolVerified = poolFromFactory.toLowerCase() === req.pool.toLowerCase();
  let nativeUsd: number | null = null;
  if (cfg.nativeUsdPool && res1[3]?.success) {
    nativeUsd = v3PriceInBase(readUint(res1[3].data, 0), !cfg.nativeUsdPool.usdIsToken0, cfg.weth.decimals, cfg.nativeUsdPool.usdDecimals);
  }

  const token = { address: req.contract, symbol, decimals };
  const baseMeta = { address: base.address, symbol: base.symbol, decimals: base.decimals };
  const tokenIn = req.side === "sell" ? token : baseMeta;
  const tokenOut = req.side === "sell" ? baseMeta : token;
  const amountIn = parseUnitsStr(req.amount, tokenIn.decimals);
  if (amountIn == null || amountIn <= BigInt(0)) throw new Error("Jumlah tidak valid");

  // Ronde 2: quote + allowance + saldo.
  const r2: Call[] = [];
  if (sw.dex.kind === "v2") {
    r2.push({ target: sw.dex.router, data: enc.getAmountsOut(amountIn, [tokenIn.address, tokenOut.address]) });
  } else if (sw.dex.kind === "balancer") {
    // Vault.queryBatchSwap (GIVEN_IN, 1 langkah, pool ini saja) -> simulasi resmi Balancer untuk semua tipe pool.
    r2.push({ target: sw.dex.router, data: enc.queryBatchSwap(poolId!, amountIn, tokenIn.address, tokenOut.address, cfg.multicall3) });
  } else {
    const quoter = cfg.v3.find((d) => d.id === req.dex)?.quoter;
    if (!quoter) throw new Error("Quoter V3 tidak ada");
    r2.push({ target: quoter, data: enc.quoteExactInputSingle(tokenIn.address, tokenOut.address, amountIn, fee!) });
  }
  if (owner) {
    r2.push({ target: tokenIn.address, data: "0x" + SEL_ALLOWANCE + wordAddr(owner) + wordAddr(sw.dex.router) });
    r2.push({ target: tokenIn.address, data: enc.balanceOf(owner) });
  }
  const [res2, gasPrice, nativeBal] = await Promise.all([
    multicall(rpcUrl, cfg, r2),
    rpcRaw(rpcUrl, "eth_gasPrice", []).catch(() => null),
    owner ? rpcRaw(rpcUrl, "eth_getBalance", [owner, "latest"]).catch(() => null) : Promise.resolve(null),
  ]);
  let amountOut = BigInt(0);
  const q = res2[0];
  if (q?.success && q.data) {
    if (sw.dex.kind === "v3") amountOut = readUint(q.data, 0);
    else if (sw.dex.kind === "balancer") {
      const deltas = readUintArrayAt(q.data, Number(readUint(q.data, 0)));
      const d1 = deltas[1] ?? BigInt(0);
      const signed = d1 >= BigInt(1) << BigInt(255) ? d1 - TWO_256 : d1;
      amountOut = signed < BigInt(0) ? -signed : BigInt(0);
    } else {
      const amounts = readUintArrayAt(q.data, Number(readUint(q.data, 0)));
      amountOut = amounts[amounts.length - 1] ?? BigInt(0);
    }
  }
  if (amountOut <= BigInt(0)) throw new Error("Quote gagal (likuiditas kurang / pool tidak bisa dipakai)");
  const allowance = owner && res2[1]?.success ? readUint(res2[1].data, 0) : null;
  const balance = owner && res2[2]?.success ? readUint(res2[2].data, 0) : null;

  return {
    chain: req.chain,
    kind: sw.dex.kind,
    dex: req.dex,
    pool: req.pool,
    router: sw.dex.router,
    fee,
    poolId,
    tokenIn,
    tokenOut,
    amountInRaw: amountIn.toString(),
    amountOutRaw: amountOut.toString(),
    poolVerified,
    allowanceRaw: allowance != null ? allowance.toString() : null,
    balanceRaw: balance != null ? balance.toString() : null,
    nativeBalanceRaw: typeof nativeBal === "string" ? BigInt(nativeBal).toString() : null,
    gasPriceWei: typeof gasPrice === "string" ? BigInt(gasPrice).toString() : null,
    nativeUsd,
    fetchedAt: Date.now(),
  };
}

/** eth_estimateGas, dibatasi ke router swap yang dikenal atau approve() ke router itu. */
export async function estimateSwapGas(req: SwapGasRequest): Promise<{ gas: string; gasPriceWei: string | null }> {
  const chain = SWAP_CHAINS[req.chain as SwapChainKey];
  const cfg = getDexChainConfig(req.chain);
  if (!chain || !cfg) throw new Error("Chain tidak didukung");
  const rpcUrl = cfg.rpcEnv;
  if (!hasRpcEnv(cfg.rpcEnv)) throw new Error(`${cfg.rpcEnv} belum diisi di .env`);
  if (!EVM_ADDR.test(req.from) || !EVM_ADDR.test(req.to) || !/^0x[0-9a-fA-F]*$/.test(req.data)) throw new Error("Parameter tidak valid");
  // Allowlist: (a) panggil fungsi swap yang tepat di router/Vault yang dikenal, atau (b) approve() dengan spender router/Vault itu.
  const selectorsByTarget = new Map<string, string>();
  for (const d of Object.values(chain.dexes)) if (d) selectorsByTarget.set(d.router.toLowerCase(), SWAP_SELECTORS[d.kind]);
  const data = strip0x(req.data).toLowerCase();
  const isRouter = selectorsByTarget.get(req.to.toLowerCase()) === data.slice(0, 8);
  const isApprove = data.startsWith(SEL_APPROVE) && data.length === 8 + 128 && selectorsByTarget.has("0x" + data.slice(8 + 24, 8 + 64));
  if (!isRouter && !isApprove) throw new Error("Target transaksi tidak diizinkan");
  const [gas, gasPrice] = await Promise.all([
    rpcRaw(rpcUrl, "eth_estimateGas", [{ from: req.from, to: req.to, data: req.data }]),
    rpcRaw(rpcUrl, "eth_gasPrice", []).catch(() => null),
  ]);
  if (typeof gas !== "string") throw new Error("Estimasi gas gagal");
  return { gas: BigInt(gas).toString(), gasPriceWei: typeof gasPrice === "string" ? BigInt(gasPrice).toString() : null };
}
