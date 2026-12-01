/**
 * Shared RPC access for DEX pools: comma-separated *_RPC_URL lists,
 * round-robin + failover, per-endpoint concurrency/pacing, 429 backoff,
 * and a discovery circuit breaker.
 * Never log or return raw URL values.
 */
import { sleep } from "./rate-limit";

export type RpcPriority = "high" | "low";

export class RpcHttpError extends Error {
  status?: number;
  retryable: boolean;
  constructor(message: string, status?: number, retryable?: boolean) {
    super(message);
    this.name = "RpcHttpError";
    this.status = status;
    this.retryable = retryable ?? (status === 429 || (status != null && status >= 500) || /timeout|aborted|paused|429|rate|limit/i.test(message));
  }
}

export function isRetryableRpcError(error: unknown): boolean {
  if (error instanceof RpcHttpError) return error.retryable;
  const msg = error instanceof Error ? error.message : String(error);
  return /HTTP 429|HTTP 5\d\d|rate|limit|too many|timeout|aborted|paused|ECONNRESET|fetch failed/i.test(msg);
}

export function parseRpcUrls(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const url = part.trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const key = url.replace(/\/+$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

export function getRpcUrlsFromEnv(envName: string): string[] {
  return parseRpcUrls(process.env[envName]);
}

export function hasRpcEnv(envName: string): boolean {
  return getRpcUrlsFromEnv(envName).length > 0;
}

export function firstRpcUrl(envName: string): string | null {
  return getRpcUrlsFromEnv(envName)[0] ?? null;
}

type Endpoint = {
  url: string;
  label: string;
  active: number;
  lastStart: number;
  pausedUntil: number;
  rateHits: number;
  waiters: Array<{ priority: RpcPriority; resolve: () => void }>;
};

const MAX_TOTAL = 2;
const MAX_LOW = 1;
const PACE_HIGH_MS = 40;
const PACE_LOW_MS = 220;
const CIRCUIT_AFTER = 3;
const CIRCUIT_MS = 3 * 60_000;
const RETRIES = 2;

const pools = new Map<string, Endpoint[]>();
const rr = new Map<string, number>();
const discoveryPauseUntil = new Map<string, number>();
const discoveryHits = new Map<string, number>();
const circuitLogged = new Set<string>();

function poolFor(envName: string): Endpoint[] {
  const urls = getRpcUrlsFromEnv(envName);
  const existing = pools.get(envName);
  if (existing && existing.length === urls.length && existing.every((ep, i) => ep.url === urls[i])) {
    return existing;
  }
  const next = urls.map((url, i) => {
    const prev = existing?.find((ep) => ep.url === url);
    return (
      prev ?? {
        url,
        label: `${envName}#${i + 1}`,
        active: 0,
        lastStart: 0,
        pausedUntil: 0,
        rateHits: 0,
        waiters: [],
      }
    );
  });
  pools.set(envName, next);
  return next;
}

function wake(ep: Endpoint): void {
  const high = ep.waiters.findIndex((w) => w.priority === "high");
  const idx = high >= 0 ? high : 0;
  const w = ep.waiters[idx];
  if (!w) return;
  ep.waiters.splice(idx, 1);
  w.resolve();
}

function canAcquire(ep: Endpoint, priority: RpcPriority, now: number): boolean {
  if (ep.pausedUntil > now) return false;
  if (ep.active >= MAX_TOTAL) return false;
  if (priority === "low") {
    if (ep.active >= MAX_LOW) return false;
    if (ep.waiters.some((w) => w.priority === "high")) return false;
  }
  return true;
}

async function acquire(ep: Endpoint, priority: RpcPriority): Promise<void> {
  for (;;) {
    const now = Date.now();
    if (canAcquire(ep, priority, now)) {
      const pace = priority === "low" ? PACE_LOW_MS : PACE_HIGH_MS;
      const wait = ep.lastStart + pace - now;
      ep.active += 1;
      ep.lastStart = Math.max(now, ep.lastStart + pace);
      if (wait > 0) await sleep(wait);
      return;
    }
    if (ep.pausedUntil > now && priority === "low") {
      throw new RpcHttpError("RPC discovery paused", 429, true);
    }
    await new Promise<void>((resolve) => {
      ep.waiters.push({ priority, resolve });
    });
  }
}

function release(ep: Endpoint): void {
  ep.active = Math.max(0, ep.active - 1);
  wake(ep);
}

function tripEndpoint(ep: Endpoint, envName: string): void {
  ep.rateHits += 1;
  if (ep.rateHits < CIRCUIT_AFTER) return;
  ep.pausedUntil = Date.now() + CIRCUIT_MS;
  ep.rateHits = 0;
  const key = `ep:${ep.label}`;
  if (!circuitLogged.has(key)) {
    circuitLogged.add(key);
    setTimeout(() => circuitLogged.delete(key), CIRCUIT_MS);
    console.log(`[dex-pools] ${ep.label} paused ${CIRCUIT_MS / 60000}m after repeated 429`);
  }
  void envName;
}

function noteDiscoveryLimit(envName: string): void {
  const hits = (discoveryHits.get(envName) ?? 0) + 1;
  discoveryHits.set(envName, hits);
  if (hits < CIRCUIT_AFTER) return;
  discoveryHits.set(envName, 0);
  discoveryPauseUntil.set(envName, Date.now() + CIRCUIT_MS);
  const key = `disc:${envName}`;
  if (!circuitLogged.has(key)) {
    circuitLogged.add(key);
    setTimeout(() => circuitLogged.delete(key), CIRCUIT_MS);
    console.log(`[dex-pools] ${envName} discovery paused ${CIRCUIT_MS / 60000}m after repeated 429`);
  }
}

export function isDiscoveryPaused(envName: string): boolean {
  const until = discoveryPauseUntil.get(envName) ?? 0;
  return until > Date.now();
}

export function discoveryPauseRemainingMs(envName: string): number {
  return Math.max(0, (discoveryPauseUntil.get(envName) ?? 0) - Date.now());
}

/** Test-only: reset limiter/circuit state. */
export function resetRpcStateForTests(): void {
  pools.clear();
  rr.clear();
  discoveryPauseUntil.clear();
  discoveryHits.clear();
  circuitLogged.clear();
}

async function postOnce(url: string, body: unknown, timeoutMs: number): Promise<{ status: number; json: unknown; retryAfterMs: number | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const retryAfterRaw = res.headers.get("retry-after");
  const retryAfterNum = retryAfterRaw ? Number(retryAfterRaw) : NaN;
  const retryAfterMs = Number.isFinite(retryAfterNum) && retryAfterNum > 0 ? Math.min(retryAfterNum * 1000, 15_000) : null;
  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      if (!res.ok) throw new RpcHttpError(`HTTP ${res.status}`, res.status);
      throw new RpcHttpError(`HTTP ${res.status}: respons bukan JSON`, res.status, false);
    }
  }
  return { status: res.status, json, retryAfterMs };
}

function rpcErrorFromJson(json: unknown): { message: string; retryable: boolean; status?: number } | null {
  const err = (json as { error?: { code?: number; message?: string } } | null)?.error;
  if (!err) return null;
  const message = err.message ?? "RPC error";
  const retryable = err.code === 429 || /rate|limit|too many|timeout/i.test(message);
  return { message, retryable, status: retryable ? 429 : undefined };
}

export async function rpcPostJson(opts: {
  envName: string;
  body: unknown;
  priority?: RpcPriority;
  timeoutMs?: number;
}): Promise<unknown> {
  const envName = opts.envName;
  const priority = opts.priority ?? "high";
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const eps = poolFor(envName);
  if (eps.length === 0) throw new RpcHttpError(`${envName} belum diisi di .env`, undefined, false);

  const start = (rr.get(envName) ?? 0) % eps.length;
  rr.set(envName, start + 1);
  const ordered = [...eps.slice(start), ...eps.slice(0, start)];
  const now = Date.now();
  const usable = ordered.filter((ep) => ep.pausedUntil <= now);
  const queue = usable.length ? usable : ordered;
  let lastError: unknown = null;

  for (const ep of queue) {
    if (ep.pausedUntil > Date.now() && usable.length > 0) continue;
    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      try {
        await acquire(ep, priority);
        try {
          const { status, json, retryAfterMs } = await postOnce(ep.url, opts.body, timeoutMs);
          if (status === 429 || status >= 500) {
            lastError = new RpcHttpError(`HTTP ${status}`, status, true);
            if (status === 429) {
              tripEndpoint(ep, envName);
              if (priority === "low") noteDiscoveryLimit(envName);
            }
            const wait = retryAfterMs ?? 400 * 2 ** attempt;
            if (attempt < RETRIES && status !== 429) await sleep(Math.min(wait, 8_000));
            break; // failover to next endpoint on 429/5xx
          }
          if (status >= 400) {
            throw new RpcHttpError(`HTTP ${status}`, status, false);
          }
          const rpcErr = rpcErrorFromJson(json);
          if (rpcErr?.retryable) {
            lastError = new RpcHttpError(rpcErr.message, 429, true);
            tripEndpoint(ep, envName);
            if (priority === "low") noteDiscoveryLimit(envName);
            break;
          }
          if (rpcErr) throw new RpcHttpError(`RPC: ${rpcErr.message.slice(0, 160)}`, rpcErr.status, false);
          ep.rateHits = 0;
          return json;
        } finally {
          release(ep);
        }
      } catch (error) {
        lastError = error;
        const retryable = isRetryableRpcError(error);
        if (!retryable) throw error;
        if (error instanceof RpcHttpError && error.status === 429) {
          tripEndpoint(ep, envName);
          if (priority === "low") noteDiscoveryLimit(envName);
          break;
        }
        if (attempt < RETRIES) {
          await sleep(Math.min(400 * 2 ** attempt, 8_000));
          continue;
        }
        break;
      }
    }
  }
  const err = lastError instanceof Error ? lastError : new RpcHttpError(String(lastError));
  throw err;
}

let rpcId = 1;

export async function rpcCall<T>(opts: {
  envName: string;
  method: string;
  params: unknown[];
  priority?: RpcPriority;
  timeoutMs?: number;
}): Promise<T> {
  const json = (await rpcPostJson({
    envName: opts.envName,
    priority: opts.priority,
    timeoutMs: opts.timeoutMs,
    body: { jsonrpc: "2.0", id: rpcId++, method: opts.method, params: opts.params },
  })) as { result?: T };
  if (json == null || !("result" in json)) throw new RpcHttpError("RPC: respons tanpa result");
  return json.result as T;
}
