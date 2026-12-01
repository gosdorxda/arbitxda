/**
 * Client-only DEX Pools fetch queue (shared by TickersTable + Manifest).
 * Jobs are scoped to rows currently rendered in the table. When the page,
 * sort, or filter changes, queued work for rows that left the table is
 * dropped and in-flight requests are aborted.
 */
import type { DexPoolTrace, DexPoolsResponse, DexPoolsResult, DexSourceTiming } from "./dex-pools-types";

export type DexTarget = { chain: string; contract: string; hintUsd: number | null };

export type DexEntry =
  | { status: "ok"; at: number; result: DexPoolsResult }
  | { status: "error"; at: number; error: string };

export const DEX_FRESH_MS = 5 * 60_000;
export const DEX_ERROR_MS = 60_000;
export const DEX_NO_RPC_RECHECK_MS = 60_000;
export const DEX_CONCURRENCY = 8;
export const DEX_REFINE_CONCURRENCY = 2;
export const DEX_JOB_GAP_MS = 40;
export const DEX_PARTIAL_RETRY_MS = 2_000;
export const DEX_MAX_RETRIES = 3;
export const DEX_STORAGE_KEY = "arbit-dex-pools-cache-v2";
export const DEX_MAX_STORED = 150;
export const COMPARE_SETTINGS_KEY = "arbit.compare.settings.v4";

export function targetKey(chain: string, contract: string, sizeUsd: number): string {
  return `${chain}|${chain === "SOL" ? contract : contract.toLowerCase()}|${sizeUsd}`;
}

export const cache = new Map<string, DexEntry>();
export const loading = new Set<string>();
/** Key yang sedang loading quick lalu modal minta detail: diantrikan lagi setelah job selesai. */
const pendingDetail = new Set<string>();
type DexJob = {
  key: string;
  target: DexTarget;
  sizeUsd: number;
  attempt: number;
  detail?: boolean;
  /** Mode tabel: probe pool + harga mid saja (tanpa quote eksekusi / CoW / hop). */
  quick?: boolean;
  fresh?: boolean;
  background?: boolean;
};
export const queue: DexJob[] = [];
export const queuedKeys = new Set<string>();
export const visibleKeys = new Set<string>();
export const listeners = new Set<() => void>();
let running = 0;
let runningRefine = 0;
const inflightRefine = new Set<string>();
let lastStart = 0;

function releaseRunning(key: string): void {
  running = Math.max(0, running - 1);
  if (inflightRefine.delete(key)) runningRefine = Math.max(0, runningRefine - 1);
}


export type DexFetchLogEntry = {
  id: string;
  at: number;
  chain: string;
  contract: string;
  token?: string;
  status: "queued" | "loading" | "ok" | "error" | "no-rpc" | "cancelled";
  clientMs?: number;
  serverMs?: number;
  cached?: boolean;
  partial?: boolean;
  sources?: DexSourceTiming[];
  errors?: string[];
  startedAt?: number;
};
const fetchLogs: DexFetchLogEntry[] = [];
const MAX_FETCH_LOGS = 60;

const wantedScopes = new Map<number, Set<string>>();
let wantedScopeSeq = 0;
const pinnedKeys = new Set<string>();
const inflightAbort = new Map<string, AbortController>();
export const DEX_STUCK_MS = 20_000;
const pendingSince = new Map<string, number>();
const targetByKey = new Map<string, { target: DexTarget; sizeUsd: number }>();
let stuckTimer: ReturnType<typeof setTimeout> | undefined;

function markPending(key: string, reset = false): void {
  if (reset || !pendingSince.has(key)) pendingSince.set(key, Date.now());
  armStuckTimer();
}

function clearPending(key: string): void {
  pendingSince.delete(key);
}

export function isDexJobStuck(key: string, now = Date.now()): boolean {
  if (cache.get(key)?.status === "ok") return false;
  const at = pendingSince.get(key);
  if (at == null) return false;
  if (!queuedKeys.has(key) && !loading.has(key)) return false;
  return now - at >= DEX_STUCK_MS;
}

function armStuckTimer(): void {
  if (typeof window === "undefined") return;
  if (stuckTimer) clearTimeout(stuckTimer);
  const now = Date.now();
  let next = Infinity;
  let dueNow = false;
  for (const at of pendingSince.values()) {
    const due = at + DEX_STUCK_MS;
    if (due <= now) dueNow = true;
    else if (due < next) next = due;
  }
  if (dueNow) scheduleEmit();
  if (!Number.isFinite(next)) {
    stuckTimer = undefined;
    return;
  }
  stuckTimer = setTimeout(() => {
    stuckTimer = undefined;
    scheduleEmit();
    armStuckTimer();
  }, Math.max(50, next - Date.now()));
}

export function allocWantedScope(): number {
  wantedScopeSeq += 1;
  return wantedScopeSeq;
}

export function wantedUnion(): Set<string> {
  const out = new Set<string>(pinnedKeys);
  for (const keys of wantedScopes.values()) {
    for (const key of keys) out.add(key);
  }
  return out;
}

export function isDexQueueKeyCurrent(key: string): boolean {
  if (pinnedKeys.has(key)) return true;
  for (const keys of wantedScopes.values()) {
    if (keys.has(key)) return true;
  }
  return false;
}

function dropUnwantedQueued(): void {
  let dropped = 0;
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    const job = queue[i];
    if (isDexQueueKeyCurrent(job.key)) continue;
    queue.splice(i, 1);
    queuedKeys.delete(job.key);
    clearPending(job.key);
    dropped += 1;
    const log = fetchLogs.find((row) => row.id === job.key && (row.status === "queued" || row.status === "loading"));
    if (log) {
      log.status = "cancelled";
      log.at = Date.now();
    }
  }
  for (const [key, ac] of inflightAbort) {
    if (!isDexQueueKeyCurrent(key)) ac.abort();
  }
  for (const key of [...visibleKeys]) {
    if (!isDexQueueKeyCurrent(key)) visibleKeys.delete(key);
  }
  if (dropped) scheduleEmit();
}

export function setWantedScope(id: number, keys: Iterable<string>, enabled = true): void {
  if (!enabled) wantedScopes.delete(id);
  else wantedScopes.set(id, new Set(keys));
  dropUnwantedQueued();
}

export function clearWantedScope(id: number): void {
  wantedScopes.delete(id);
  dropUnwantedQueued();
}

export function pinWantedKey(key: string): void {
  pinnedKeys.add(key);
}

export function unpinWantedKey(key: string): void {
  if (!pinnedKeys.delete(key)) return;
  dropUnwantedQueued();
}

function queueSnapshot(): { running: number; queued: number; stuck: number } {
  const now = Date.now();
  let run = 0;
  let stuck = 0;
  for (const key of loading) {
    if (!isDexQueueKeyCurrent(key)) continue;
    run += 1;
    if (isDexJobStuck(key, now)) stuck += 1;
  }
  let queued = 0;
  for (const job of queue) {
    if (!isDexQueueKeyCurrent(job.key)) continue;
    queued += 1;
    if (isDexJobStuck(job.key, now)) stuck += 1;
  }
  return { running: run, queued, stuck };
}

function upsertFetchLog(entry: Omit<DexFetchLogEntry, "at"> & { at?: number }): void {
  const row: DexFetchLogEntry = { ...entry, at: entry.at ?? Date.now() };
  const idx = fetchLogs.findIndex((item) => item.id === row.id);
  if (idx >= 0) {
    const prev = fetchLogs[idx];
    const resetClock = prev.status === "ok" || prev.status === "error" || prev.status === "cancelled" || prev.status === "no-rpc";
    const startedAt = resetClock ? (row.startedAt ?? row.at) : (prev.startedAt ?? row.startedAt ?? prev.at);
    fetchLogs[idx] = { ...prev, ...row, startedAt };
  } else {
    if (row.startedAt == null) row.startedAt = row.at;
    fetchLogs.unshift(row);
  }
  if (fetchLogs.length > MAX_FETCH_LOGS) fetchLogs.length = MAX_FETCH_LOGS;
  scheduleEmit();
}

export function getDexFetchLogs(): DexFetchLogEntry[] {
  return fetchLogs;
}

export function getDexQueueSnapshot(): { running: number; queued: number; stuck: number } {
  return queueSnapshot();
}

export const noRpc = new Map<string, { error: string; at: number }>();
let hydrated = false;
let persistTimer: ReturnType<typeof setTimeout> | undefined;

export function emit(): void {
  for (const fn of listeners) fn();
}

let emitScheduled = false;
export function scheduleEmit(): void {
  if (emitScheduled) return;
  emitScheduled = true;
  queueMicrotask(() => {
    emitScheduled = false;
    emit();
  });
}

export function hydrate(): void {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  try {
    const raw = window.localStorage.getItem(DEX_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, DexEntry>;
    const now = Date.now();
    for (const [key, entry] of Object.entries(parsed ?? {})) {
      if (entry?.status === "ok" && now - entry.at < DEX_FRESH_MS && entry.result) cache.set(key, entry);
    }
  } catch {
    // abaikan cache rusak
  }
}

function persist(): void {
  if (typeof window === "undefined") return;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    try {
      const now = Date.now();
      const ok = [...cache.entries()]
        .filter(([, e]) => e.status === "ok" && now - e.at < DEX_FRESH_MS)
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, DEX_MAX_STORED);
      window.localStorage.setItem(DEX_STORAGE_KEY, JSON.stringify(Object.fromEntries(ok)));
    } catch {
      // storage penuh / diblokir
    }
  }, 300);
}

export function isFresh(entry: DexEntry | undefined, now = Date.now()): boolean {
  if (!entry) return false;
  return now - entry.at < (entry.status === "ok" ? DEX_FRESH_MS : DEX_ERROR_MS);
}

/** true jika job baru masuk antrian. */
export function enqueue(
  target: DexTarget,
  sizeUsd: number,
  force = false,
  detail = false,
  background = false,
  quick = false,
): boolean {
  const key = targetKey(target.chain, target.contract, sizeUsd);
  if (queuedKeys.has(key) || loading.has(key)) {
    if (detail) {
      // Job tabel (quick) yang masih antri di-upgrade jadi detail penuh.
      const job = queue.find((item) => item.key === key);
      if (job) {
        job.detail = true;
        job.quick = false;
      } else if (loading.has(key)) {
        pendingDetail.add(key);
      }
    }
    return false;
  }
  const entry = cache.get(key);
  // Cache quick tidak memenuhi permintaan modal, dan cache partial butuh refine.
  const needsDetail = detail && entry?.status === "ok" && (entry.result.partial || entry.result.lite === true);
  if (!force && !needsDetail && isFresh(entry)) return false;
  if (force) cache.delete(key);
  queue.push({
    key,
    target,
    sizeUsd,
    attempt: 0,
    detail,
    quick: detail ? false : quick,
    background: background || undefined,
  });
  queuedKeys.add(key);
  targetByKey.set(key, { target, sizeUsd });
  markPending(key, force);
  return true;
}

export function bumpJobToFront(key: string): void {
  const idx = queue.findIndex((item) => item.key === key);
  if (idx > 0) queue.unshift(...queue.splice(idx, 1));
}

/** Abort an in-flight fetch and drop a queued job so we can requeue immediately. */
function abortAndDrop(key: string): void {
  const ac = inflightAbort.get(key);
  if (ac) {
    inflightAbort.delete(key);
    ac.abort();
    if (loading.has(key)) {
      loading.delete(key);
      releaseRunning(key);
    }
  }
  const idx = queue.findIndex((item) => item.key === key);
  if (idx >= 0) {
    queue.splice(idx, 1);
    queuedKeys.delete(key);
  }
}

/** Drop client cache, abort in-flight work, dan requeue. `detail` = ambil data lengkap (bukan quick). */
export function reloadOne(target: DexTarget, sizeUsd: number, opts?: { pump?: boolean; detail?: boolean }): void {
  const key = targetKey(target.chain, target.contract, sizeUsd);
  pinWantedKey(key);
  cache.delete(key);
  noRpc.delete(target.chain);
  abortAndDrop(key);
  queue.unshift({
    key,
    target,
    sizeUsd,
    attempt: 0,
    fresh: true,
    detail: opts?.detail === true,
    quick: opts?.detail !== true,
  });
  queuedKeys.add(key);
  targetByKey.set(key, { target, sizeUsd });
  markPending(key, true);
  if (opts?.pump !== false) pump();
  scheduleEmit();
}

/** Reload every row currently shown in the table (union of wanted scopes). */
export function reloadWantedFresh(): number {
  const recs: Array<{ target: DexTarget; sizeUsd: number }> = [];
  const seen = new Set<string>();
  for (const key of wantedUnion()) {
    if (seen.has(key)) continue;
    const rec = targetByKey.get(key);
    if (!rec) continue;
    seen.add(key);
    recs.push(rec);
  }
  for (const rec of recs) reloadOne(rec.target, rec.sizeUsd, { pump: false });
  if (recs.length) pump();
  else scheduleEmit();
  return recs.length;
}

export function prioritize(target: DexTarget, sizeUsd: number, visible: boolean): void {
  const key = targetKey(target.chain, target.contract, sizeUsd);
  if (visible) visibleKeys.add(key);
  else visibleKeys.delete(key);
  if (visible && queuedKeys.has(key)) bumpJobToFront(key);
}

/** true jika ada job yang baru dijalankan. */
export function pump(): boolean {
  dropUnwantedQueued();
  const now = Date.now();
  const isRefine = (job: DexJob) => job.background === true || (job.detail === true && job.fresh !== true);
  const canStart = (job: DexJob) => {
    if (running >= DEX_CONCURRENCY) return false;
    if (isRefine(job)) return runningRefine < DEX_REFINE_CONCURRENCY;
    return running - runningRefine < DEX_CONCURRENCY - Math.min(runningRefine, DEX_REFINE_CONCURRENCY);
  };
  let started = 0;
  let i = 0;
  while (running < DEX_CONCURRENCY && i < queue.length) {
    const vis = queue.findIndex((job, idx) => {
      if (idx < i) return false;
      if (!isDexQueueKeyCurrent(job.key)) return false;
      const nr = noRpc.get(job.target.chain);
      if (nr && now - nr.at < DEX_NO_RPC_RECHECK_MS) return false;
      if (!canStart(job)) return false;
      return visibleKeys.has(job.key);
    });
    if (vis >= 0) i = vis;
    const job = queue[i];
    if (job && !canStart(job)) {
      i += 1;
      continue;
    }
    if (!job) break;
    if (!isDexQueueKeyCurrent(job.key)) {
      queue.splice(i, 1);
      queuedKeys.delete(job.key);
      continue;
    }
    const nr = noRpc.get(job.target.chain);
    if (nr && now - nr.at < DEX_NO_RPC_RECHECK_MS) {
      i += 1;
      continue;
    }
    queue.splice(i, 1);
    queuedKeys.delete(job.key);
    running += 1;
    if (isRefine(job)) {
      runningRefine += 1;
      inflightRefine.add(job.key);
    }
    loading.add(job.key);
    started += 1;
    void runJob(job);
  }
  if (started > 0) scheduleEmit();
  return started > 0;
}

async function runJob(job: DexJob) {
  const ac = new AbortController();
  inflightAbort.set(job.key, ac);
  const wait = lastStart + DEX_JOB_GAP_MS - Date.now();
  lastStart = Math.max(Date.now(), lastStart + DEX_JOB_GAP_MS);
  if (wait > 0) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, wait);
      ac.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }

  const finish = (requeue: boolean) => {
    if (inflightAbort.get(job.key) !== ac) return;
    inflightAbort.delete(job.key);
    if (ac.signal.aborted || !isDexQueueKeyCurrent(job.key)) {
      if (loading.has(job.key)) {
        loading.delete(job.key);
        releaseRunning(job.key);
      }
      unpinWantedKey(job.key);
      const log = fetchLogs.find((row) => row.id === job.key);
      if (log && (log.status === "loading" || log.status === "queued")) {
        upsertFetchLog({ id: job.key, chain: job.target.chain, contract: job.target.contract, status: "cancelled" });
      }
      pump();
      scheduleEmit();
      return;
    }
    if (loading.has(job.key)) {
      loading.delete(job.key);
      releaseRunning(job.key);
    }
    if (!requeue) clearPending(job.key);
    unpinWantedKey(job.key);
    // Modal dibuka saat job quick masih jalan: sekarang ambil detail penuh untuk key ini.
    if (pendingDetail.delete(job.key) && isDexQueueKeyCurrent(job.key) && !queuedKeys.has(job.key) && !loading.has(job.key)) {
      const rec = targetByKey.get(job.key);
      if (rec) {
        queue.unshift({ key: job.key, target: rec.target, sizeUsd: rec.sizeUsd, attempt: 0, detail: true });
        queuedKeys.add(job.key);
      }
    }
    if (requeue && isDexQueueKeyCurrent(job.key) && !queuedKeys.has(job.key) && !loading.has(job.key)) {
      queue.push({ ...job, attempt: 0 });
      queuedKeys.add(job.key);
      setTimeout(pump, DEX_NO_RPC_RECHECK_MS + 50);
    }
    pump();
    scheduleEmit();
  };

  if (ac.signal.aborted || !isDexQueueKeyCurrent(job.key)) {
    finish(false);
    return;
  }

  let requeue = false;
  const started = Date.now();
  upsertFetchLog({
    id: job.key,
    chain: job.target.chain,
    contract: job.target.contract,
    status: "loading",
    startedAt: pendingSince.get(job.key),
  });
  const applyTrace = (data: DexPoolsResponse | null, status: DexFetchLogEntry["status"], error?: string) => {
    const trace = data && "trace" in data ? (data as { trace?: DexPoolTrace }).trace : undefined;
    upsertFetchLog({
      id: job.key,
      chain: job.target.chain,
      contract: job.target.contract,
      token: trace?.token,
      status,
      clientMs: Date.now() - started,
      serverMs: trace?.totalMs,
      cached: trace?.cached,
      partial: trace?.partial ?? (data && "result" in data ? data.result?.partial : undefined),
      sources: trace?.sources,
      errors: error ? [error, ...(trace?.errors ?? [])] : trace?.errors,
    });
  };
  try {
    const timeoutMs = job.detail === true ? 16_000 : 10_000;
    const response = await fetch("/api/dex-pools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      signal: AbortSignal.any([ac.signal, AbortSignal.timeout(timeoutMs)]),
      body: JSON.stringify({
        chain: job.target.chain,
        contract: job.target.contract,
        sizeUsd: job.sizeUsd,
        hintUsd: job.target.hintUsd,
        detail: job.detail === true,
        quick: job.quick === true,
        fresh: job.fresh === true,
        background: job.background === true,
      }),
    });
    if (ac.signal.aborted || !isDexQueueKeyCurrent(job.key)) {
      finish(false);
      return;
    }
    if (response.status === 429 || response.status >= 500) {
      throw Object.assign(new Error(`HTTP ${response.status}`), { retryable: true });
    }
    const data = (await response.json().catch(() => null)) as DexPoolsResponse | null;
    if (ac.signal.aborted || !isDexQueueKeyCurrent(job.key)) {
      finish(false);
      return;
    }
    if (!data) throw Object.assign(new Error("Respons kosong"), { retryable: true });
    if (data.ok) {
      noRpc.delete(job.target.chain);
      cache.set(job.key, { status: "ok", at: Date.now(), result: data.result });
      persist();
      applyTrace(data, "ok");
      if (data.result.partial && job.detail !== true && job.quick !== true && isDexQueueKeyCurrent(job.key)) {
        setTimeout(() => {
          if (!isDexQueueKeyCurrent(job.key)) return;
          if (enqueue(job.target, job.sizeUsd, false, true, true)) pump();
        }, DEX_PARTIAL_RETRY_MS);
      }
    } else if (data.code === "no-rpc") {
      noRpc.set(job.target.chain, { error: data.error, at: Date.now() });
      applyTrace(data, "no-rpc", data.error);
      requeue = true;
    } else {
      const retryable = /429|rate|limit|timeout|HTTP 5/i.test(data.error);
      if (retryable && job.attempt < DEX_MAX_RETRIES) throw Object.assign(new Error(data.error), { retryable: true });
      cache.set(job.key, { status: "error", at: Date.now(), error: data.error });
      applyTrace(data, "error", data.error);
    }
  } catch (error) {
    if (ac.signal.aborted || (error instanceof DOMException && error.name === "AbortError") || (error instanceof Error && error.name === "AbortError")) {
      finish(false);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const retryable = (error as { retryable?: boolean }).retryable || error instanceof TypeError;
    if (retryable && job.attempt < DEX_MAX_RETRIES && isDexQueueKeyCurrent(job.key)) {
      const backoff = 1000 * 2 ** job.attempt;
      job.attempt += 1;
      inflightAbort.delete(job.key);
      if (loading.has(job.key)) {
        loading.delete(job.key);
        releaseRunning(job.key);
      }
      scheduleEmit();
      setTimeout(() => {
        if (!isDexQueueKeyCurrent(job.key)) return;
        if (!queuedKeys.has(job.key) && !loading.has(job.key)) {
          queue.unshift(job);
          queuedKeys.add(job.key);
        }
        pump();
      }, backoff);
      return;
    }
    cache.set(job.key, { status: "error", at: Date.now(), error: message });
    upsertFetchLog({
      id: job.key,
      chain: job.target.chain,
      contract: job.target.contract,
      status: "error",
      clientMs: Date.now() - started,
      errors: [message],
    });
  }
  finish(requeue);
}

export function readSizeUsd(): number {
  if (typeof window === "undefined") return 100;
  try {
    const raw = window.localStorage.getItem(COMPARE_SETTINGS_KEY);
    const parsed = raw ? (JSON.parse(raw) as { modalUsd?: unknown }) : null;
    const value = Number(parsed?.modalUsd);
    return Number.isFinite(value) && value > 0 ? value : 100;
  } catch {
    return 100;
  }
}

/** Test helper: reset module state. Not used in the UI. */
export function resetDexQueueForTests(): void {
  queue.length = 0;
  queuedKeys.clear();
  visibleKeys.clear();
  loading.clear();
  cache.clear();
  noRpc.clear();
  wantedScopes.clear();
  pinnedKeys.clear();
  for (const ac of inflightAbort.values()) ac.abort();
  inflightAbort.clear();
  fetchLogs.length = 0;
  pendingSince.clear();
  targetByKey.clear();
  if (stuckTimer) clearTimeout(stuckTimer);
  stuckTimer = undefined;
  running = 0;
  runningRefine = 0;
  inflightRefine.clear();
  lastStart = 0;
  hydrated = true;
}

export function getDexQueueDebugSnapshot(): {
  queuedKeys: string[];
  loadingKeys: string[];
  wantedKeys: string[];
  running: number;
  queued: number;
  stuck: number;
} {
  const snap = queueSnapshot();
  return {
    queuedKeys: queue.map((job) => job.key),
    loadingKeys: [...loading],
    wantedKeys: [...wantedUnion()],
    running: snap.running,
    queued: snap.queued,
    stuck: snap.stuck,
  };
}
