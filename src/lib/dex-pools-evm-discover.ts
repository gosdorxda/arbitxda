/**
 * Bounded EVM pool discovery from official factory events (eth_getLogs).
 * V2 PairCreated, V3/Pancake V3 PoolCreated, Solidly PairCreated, Uniswap V4 Initialize.
 * Algebra Pool events are not token-indexed, so they are not scanned here (whitelist poolByPair remains).
 * Results are cached under data/dex-event-cache/ (never writes data/arbit.db).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { keccak256 } from "ethers";
import type { DexId } from "./dex-pools-types";
import {
  discoveryPauseRemainingMs,
  isDiscoveryPaused,
  isDiscoveryUnsupported,
  isRetryableRpcError,
  isUnsupportedMethodError,
  noteDiscoveryUnsupported,
  rpcCall,
  type RpcPriority,
} from "./rpc-endpoints";

const ZERO = "0x0000000000000000000000000000000000000000";

export type FactoryKind = "v2" | "v3" | "solidly" | "v4";

export type FactoryWatch = {
  dex: DexId;
  kind: FactoryKind;
  address: string;
};

export type DiscoveredPool = {
  dex: DexId;
  kind: FactoryKind;
  pool: string;
  other: string;
  fee?: number;
  stable?: boolean;
  tickSpacing?: number;
  hooks?: string;
};

export type DiscoverResult = {
  pools: DiscoveredPool[];
  partial: boolean;
  scannedFrom: number;
  scannedTo: number;
  head: number;
  warning?: string;
};

type CacheFile = {
  token: string;
  chain: string;
  scannedFrom: number;
  scannedTo: number;
  head: number;
  targetFrom: number;
  partial: boolean;
  updatedAt: number;
  pools: DiscoveredPool[];
};

const TOPIC_V2 = keccak256(Buffer.from("PairCreated(address,address,address,uint256)"));
const TOPIC_V3 = keccak256(Buffer.from("PoolCreated(address,address,uint24,int24,address)"));
const TOPIC_SOLIDLY = keccak256(Buffer.from("PairCreated(address,address,bool,address,uint256)"));
// Uniswap v4-core PoolManager: Initialize(PoolId,Currency,Currency,uint24,int24,IHooks,uint160,int24)
const TOPIC_V4 = keccak256(Buffer.from("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)"));

const LOOKBACK: Record<string, number> = {
  ERC20: 800_000, // ~110 days at 12s
  BEP20: 2_000_000, // ~70 days at 3s
  POLYGON: 2_000_000,
};
const BUDGET_MS = 12_000;
const CHUNKS = [40_000, 10_000, 2_000, 500];
const LOG_PARALLEL = 1;

function topicAddr(topic: string): string {
  return ("0x" + topic.slice(-40)).toLowerCase();
}

function padAddr(addr: string): string {
  return "0x" + addr.slice(2).toLowerCase().padStart(64, "0");
}

function addrFromWord(word: string): string {
  return ("0x" + word.slice(-40)).toLowerCase();
}

function uintFromWord(word: string): bigint {
  return BigInt("0x" + (word || "0"));
}

type Log = { address: string; topics: string[]; data: string; blockNumber: string };

async function rpc<T>(envName: string, method: string, params: unknown[], priority: RpcPriority = "low"): Promise<T> {
  return rpcCall<T>({ envName, method, params, priority, timeoutMs: 20_000 });
}

function cacheDir(): string {
  return path.join(process.cwd(), "data", "dex-event-cache");
}

function cachePath(chain: string, token: string): string {
  return path.join(cacheDir(), `${chain}-${token.toLowerCase()}.json`);
}

async function loadCache(chain: string, token: string): Promise<CacheFile | null> {
  try {
    const raw = await readFile(cachePath(chain, token), "utf8");
    const parsed = JSON.parse(raw) as CacheFile;
    if (!parsed || !Array.isArray(parsed.pools)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function saveCache(data: CacheFile): Promise<void> {
  await mkdir(cacheDir(), { recursive: true });
  await writeFile(cachePath(data.chain, data.token), JSON.stringify(data), "utf8");
}

function decodeLog(watch: FactoryWatch, log: Log, tokenLc: string): DiscoveredPool | null {
  const topics = log.topics ?? [];
  const data = (log.data ?? "0x").slice(2);
  const word = (i: number) => data.slice(i * 64, (i + 1) * 64);
  if (watch.kind === "v2") {
    if (topics.length < 3) return null;
    const t0 = topicAddr(topics[1]);
    const t1 = topicAddr(topics[2]);
    const other = t0 === tokenLc ? t1 : t1 === tokenLc ? t0 : null;
    if (!other) return null;
    const pool = addrFromWord(word(0));
    if (!pool || pool === ZERO) return null;
    return { dex: watch.dex, kind: "v2", pool, other };
  }
  if (watch.kind === "solidly") {
    if (topics.length < 3) return null;
    const t0 = topicAddr(topics[1]);
    const t1 = topicAddr(topics[2]);
    const other = t0 === tokenLc ? t1 : t1 === tokenLc ? t0 : null;
    if (!other) return null;
    const stable = uintFromWord(word(0)) === BigInt(1);
    const pool = addrFromWord(word(1));
    if (!pool || pool === ZERO) return null;
    return { dex: watch.dex, kind: "solidly", pool, other, stable };
  }
  if (watch.kind === "v3") {
    if (topics.length < 4) return null;
    const t0 = topicAddr(topics[1]);
    const t1 = topicAddr(topics[2]);
    const other = t0 === tokenLc ? t1 : t1 === tokenLc ? t0 : null;
    if (!other) return null;
    const fee = Number(uintFromWord(topics[3]));
    const tickSpacing = Number(uintFromWord(word(0)));
    const pool = addrFromWord(word(1));
    if (!pool || pool === ZERO) return null;
    return { dex: watch.dex, kind: "v3", pool, other, fee, tickSpacing };
  }
  if (watch.kind === "v4") {
    if (topics.length < 4) return null;
    const poolId = topics[1];
    const t0 = topicAddr(topics[2]);
    const t1 = topicAddr(topics[3]);
    const other = t0 === tokenLc ? t1 : t1 === tokenLc ? t0 : null;
    if (!other || !poolId) return null;
    const fee = Number(uintFromWord(word(0)));
    const tickRaw = uintFromWord(word(1));
    const tickSpacing = tickRaw > BigInt(0x7fffffff) ? Number(tickRaw - (BigInt(1) << BigInt(256))) : Number(tickRaw);
    const hooks = addrFromWord(word(2));
    return { dex: watch.dex, kind: "v4", pool: poolId, other, fee, tickSpacing, hooks };
  }
  return null;
}

function topic0(kind: FactoryKind): string {
  if (kind === "v2") return TOPIC_V2;
  if (kind === "v3") return TOPIC_V3;
  if (kind === "solidly") return TOPIC_SOLIDLY;
  return TOPIC_V4;
}

function rangeTooBig(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /range|too many|timeout|limit|exceed|response size|-32005|-32602|-32600/i.test(msg);
}

function tokenTopicSlot(kind: FactoryKind, side: 0 | 1): number {
  // V2/V3/Solidly: token0=topic1, token1=topic2. Uniswap V4 Initialize: currency0=topic2, currency1=topic3 (topic1 = poolId).
  return kind === "v4" ? (side === 0 ? 2 : 3) : (side === 0 ? 1 : 2);
}

async function getLogsChunk(
  envName: string,
  watch: FactoryWatch,
  tokenLc: string,
  side: 0 | 1,
  fromBlock: number,
  toBlock: number,
): Promise<Log[]> {
  const slot = tokenTopicSlot(watch.kind, side);
  const topics: Array<string | null> = [topic0(watch.kind), null, null, null];
  topics[slot] = padAddr(tokenLc);
  return rpc<Log[]>(envName, "eth_getLogs", [
    { address: watch.address, fromBlock: "0x" + fromBlock.toString(16), toBlock: "0x" + toBlock.toString(16), topics },
  ]);
}

async function getLogsAdaptive(
  envName: string,
  watch: FactoryWatch,
  tokenLc: string,
  side: 0 | 1,
  fromBlock: number,
  toBlock: number,
  deadline: number,
): Promise<{ logs: Log[]; partial: boolean; stoppedAt?: number }> {
  const out: Log[] = [];
  let cursor = fromBlock;
  let size = CHUNKS[0];
  while (cursor <= toBlock) {
    if (Date.now() >= deadline) return { logs: out, partial: true, stoppedAt: cursor };
    const end = Math.min(cursor + size - 1, toBlock);
    try {
      const logs = await getLogsChunk(envName, watch, tokenLc, side, cursor, end);
      out.push(...(logs ?? []));
      cursor = end + 1;
      if (size < CHUNKS[0] && end - cursor + 1 >= 0) {
        // grow slowly after success
        const idx = CHUNKS.indexOf(size);
        if (idx > 0 && end === cursor - 1) size = CHUNKS[Math.max(0, idx - 1)];
      }
    } catch (e) {
      if (rangeTooBig(e) && size > CHUNKS[CHUNKS.length - 1] && !/HTTP 429/.test(e instanceof Error ? e.message : String(e))) {
        const idx = CHUNKS.findIndex((c) => c <= size);
        size = CHUNKS[Math.min(CHUNKS.length - 1, Math.max(idx, 0) + 1)] ?? Math.max(200, Math.floor(size / 4));
        continue;
      }
      if (isRetryableRpcError(e)) return { logs: out, partial: true, stoppedAt: cursor };
      throw e;
    }
  }
  return { logs: out, partial: false };
}

const discoverInflight = new Map<string, Promise<DiscoverResult>>();

function resultFromCache(cached: CacheFile, known: Set<string>, warning?: string): DiscoverResult {
  return {
    pools: cached.pools.filter((p) => !known.has(p.pool.toLowerCase())),
    partial: true,
    scannedFrom: cached.scannedFrom,
    scannedTo: cached.scannedTo,
    head: cached.head,
    warning: warning ?? "Scan event pabrik dari cache; update lanjut di latar belakang",
  };
}

function emptyDiscover(warning: string): DiscoverResult {
  return { pools: [], partial: true, scannedFrom: 0, scannedTo: 0, head: 0, warning };
}

export async function discoverEvmPools(opts: {
  chain: string;
  /** Nama env (ETH_RPC_URL / BSC_RPC_URL / POLYGON_RPC_URL), bukan URL. */
  envName: string;
  token: string;
  factories: FactoryWatch[];
  known: Set<string>; // lowercase addresses already discovered via getPair/getPool
  /** 0 = jangan tunggu scan (hanya cache); scan tetap di latar, prioritas rendah. */
  waitMs?: number;
}): Promise<DiscoverResult> {
  const tokenLc = opts.token.toLowerCase();
  const known = opts.known;
  try {
    const cached = await loadCache(opts.chain, tokenLc);
    if (isDiscoveryPaused(opts.envName)) {
      const warning = isDiscoveryUnsupported(opts.envName)
        ? "discover=off (provider RPC tidak mengizinkan eth_getLogs)"
        : `discover=429 paused ${Math.max(1, Math.ceil(discoveryPauseRemainingMs(opts.envName) / 60_000))}m`;
      return cached ? resultFromCache(cached, known, warning) : emptyDiscover(warning);
    }
    const key = `${opts.chain}:${tokenLc}`;
    let job = discoverInflight.get(key);
    if (!job) {
      job = runDiscoverScan(opts)
        .catch(async (error) => {
          const msg = error instanceof Error ? error.message : String(error);
          // Provider menolak metodenya (403 / -32002 / archive): hentikan discovery, jangan bilang 429.
          if (isUnsupportedMethodError(error)) {
            noteDiscoveryUnsupported(opts.envName);
            const stale = await loadCache(opts.chain, tokenLc);
            const warning = "discover=off (provider RPC tidak mengizinkan eth_getLogs)";
            return stale ? resultFromCache(stale, known, warning) : emptyDiscover(warning);
          }
          const stale = await loadCache(opts.chain, tokenLc);
          const warning = `discover=${/429/.test(msg) ? "429 skipped" : msg.slice(0, 120)}`;
          return stale ? resultFromCache(stale, known, warning) : emptyDiscover(warning);
        })
        .finally(() => {
          discoverInflight.delete(key);
        });
      discoverInflight.set(key, job);
    }
    if (cached) return resultFromCache(cached, known);
    const waitMs = opts.waitMs ?? 0;
    if (waitMs <= 0) {
      return emptyDiscover("discover=pending");
    }
    const out = await Promise.race([
      job,
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), waitMs);
      }),
    ]);
    if (out) return out;
    return emptyDiscover("discover=pending");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return emptyDiscover(`discover=${/429/.test(msg) ? "429 skipped" : msg.slice(0, 120)}`);
  }
}

async function runDiscoverScan(opts: {
  chain: string;
  envName: string;
  token: string;
  factories: FactoryWatch[];
  known: Set<string>;
}): Promise<DiscoverResult> {
  const tokenLc = opts.token.toLowerCase();
  const envName = opts.envName;
  let head = 0;
  const warnings: string[] = [];
  try {
    const headHex = await rpc<string>(envName, "eth_blockNumber", [], "low");
    head = Number.parseInt(headHex, 16);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const cached = await loadCache(opts.chain, tokenLc);
    const warning = `discover=${/429/.test(msg) ? "429 skipped" : msg.slice(0, 120)}`;
    if (cached) return resultFromCache(cached, opts.known, warning);
    return emptyDiscover(warning);
  }
  if (!Number.isFinite(head) || head <= 0) {
    const cached = await loadCache(opts.chain, tokenLc);
    return cached ? resultFromCache(cached, opts.known, "discover=blockNumber invalid") : emptyDiscover("discover=blockNumber invalid");
  }

  const lookback = LOOKBACK[opts.chain] ?? 800_000;
  const targetFrom = Math.max(0, head - lookback);
  const cached = await loadCache(opts.chain, tokenLc);
  const deadline = Date.now() + BUDGET_MS;

  let scannedFrom = cached?.scannedFrom ?? head;
  let scannedTo = cached?.scannedTo ?? head - 1;
  const poolMap = new Map<string, DiscoveredPool>();
  for (const p of cached?.pools ?? []) poolMap.set(`${p.dex}:${p.pool.toLowerCase()}`, p);

  let partial = false;

  type Job = { from: number; to: number; dir: "fwd" | "back" };
  const jobs: Job[] = [];
  if (scannedTo < head) jobs.push({ from: scannedTo + 1, to: head, dir: "fwd" });
  if (scannedFrom > targetFrom) jobs.push({ from: targetFrom, to: scannedFrom - 1, dir: "back" });

  for (const job of jobs) {
    if (isDiscoveryPaused(envName) || Date.now() >= deadline) {
      partial = true;
      break;
    }
    const sides: Array<0 | 1> = [0, 1];
    const tasks: Array<() => Promise<void>> = [];
    for (const watch of opts.factories) {
      for (const side of sides) {
        tasks.push(async () => {
          const res = await getLogsAdaptive(envName, watch, tokenLc, side, job.from, job.to, deadline);
          if (res.partial) partial = true;
          for (const log of res.logs) {
            const parsed = decodeLog(watch, log, tokenLc);
            if (!parsed) continue;
            const key = `${parsed.dex}:${parsed.pool.toLowerCase()}`;
            poolMap.set(key, parsed);
          }
        });
      }
    }
    // Sequential / tiny fan-out, low priority — jangan saingi multicall utama.
    for (let i = 0; i < tasks.length; i += LOG_PARALLEL) {
      if (isDiscoveryPaused(envName) || Date.now() >= deadline) {
        partial = true;
        break;
      }
      try {
        await Promise.all(tasks.slice(i, i + LOG_PARALLEL).map((fn) => fn()));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        warnings.push(`discover=${/429/.test(msg) ? "429 skipped" : msg.slice(0, 140)}`);
        partial = true;
      }
    }
    if (!partial) {
      if (job.dir === "fwd") scannedTo = job.to;
      else scannedFrom = job.from;
    }
  }

  const stillBehind = scannedFrom > targetFrom || scannedTo < head;
  if (stillBehind) partial = true;

  const pools = [...poolMap.values()].filter((p) => !opts.known.has(p.pool.toLowerCase()));
  const warning = warnings.length
    ? warnings.join(" · ")
    : partial
      ? `discover=partial blocks ${scannedFrom}–${scannedTo} (head ${head})`
      : undefined;

  const file: CacheFile = {
    token: tokenLc,
    chain: opts.chain,
    scannedFrom,
    scannedTo,
    head,
    targetFrom,
    partial,
    updatedAt: Date.now(),
    pools: [...poolMap.values()],
  };
  try {
    await saveCache(file);
  } catch (e) {
    warnings.push(`Cache event: ${e instanceof Error ? e.message : e}`);
  }

  return {
    pools,
    partial,
    scannedFrom,
    scannedTo,
    head,
    warning: [warning, ...warnings].filter(Boolean).join(" · ") || undefined,
  };
}

/** Official Uniswap v4 PoolManager (docs.uniswap.org/contracts/v4/deployments). */
export const UNI_V4_POOL_MANAGER: Record<string, string> = {
  ERC20: "0x000000000004444c5dc75cB358380D2e3dE08A90",
  BEP20: "0x28e2Ea090877bF75740558f6BFB36A5ffeE9e9dF",
};
