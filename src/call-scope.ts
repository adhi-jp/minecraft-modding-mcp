import { AsyncLocalStorage } from "node:async_hooks";

import { createJarEntryReader, readJarEntryAsBuffer, type JarEntryReader } from "./source-jar-reader.js";

/** A service warning string or an already structured warning. */
export type CallScopeWarning = string | { code: string; severity: "info" | "warning"; message: string };

/**
 * Idle jar readers one call keeps open. Indexing a Minecraft-sized jar holds
 * about 21 MB, so four cost about 84 MB at most; four covers the per-item
 * concurrency of the batch tools and the three versions a lifecycle trace
 * reads at once.
 */
export const MAX_SCOPED_JAR_READERS = 4;

type PooledReader = {
  reader: Promise<JarEntryReader>;
  /** Reads using this reader that have not finished. */
  inFlight: number;
};

/**
 * The jar readers of one call, keyed by path and file identity. A reader is
 * opened once however many reads ask for it at the same moment, and only the
 * pool closes it: when the bound forces out the least recently used idle
 * reader, or when the call ends after every read in flight has finished.
 */
class JarReaderPool {
  /** In least- to most-recently-used order. */
  private readonly readers = new Map<string, PooledReader>();
  private readonly closing = new Set<Promise<void>>();
  private inFlight = 0;
  private onIdle: (() => void) | undefined;
  private closed = false;

  async use<T>(jarPath: string, identity: string, task: (reader: JarEntryReader) => Promise<T>): Promise<T> {
    if (this.closed) return useOwnReader(jarPath, task);
    const key = `${jarPath}\u0000${identity}`;
    let pooled = this.readers.get(key);
    if (pooled !== undefined) {
      this.readers.delete(key);
    } else {
      const created: PooledReader = { reader: createJarEntryReader(jarPath), inFlight: 0 };
      // A failed open is not remembered: the next read tries again.
      created.reader.catch(() => {
        if (this.readers.get(key) === created) this.readers.delete(key);
      });
      pooled = created;
    }
    this.readers.set(key, pooled);
    pooled.inFlight += 1;
    this.inFlight += 1;
    this.trim();
    try {
      return await task(await pooled.reader);
    } finally {
      pooled.inFlight -= 1;
      this.inFlight -= 1;
      this.trim();
      if (this.inFlight === 0) this.onIdle?.();
    }
  }

  /** Closes every reader once the reads in flight have finished; settles when their files are closed. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.inFlight > 0) {
      await new Promise<void>((resolve) => {
        this.onIdle = resolve;
      });
    }
    for (const pooled of this.readers.values()) this.closeReader(pooled);
    this.readers.clear();
    await Promise.all(this.closing);
  }

  private trim(): void {
    for (const [key, pooled] of this.readers) {
      if (this.readers.size <= MAX_SCOPED_JAR_READERS) return;
      if (pooled.inFlight > 0) continue;
      this.readers.delete(key);
      this.closeReader(pooled);
    }
  }

  private closeReader(pooled: PooledReader): void {
    const closing: Promise<void> = pooled.reader.then(
      (reader) => reader.close(),
      () => undefined
    );
    this.closing.add(closing);
    void closing.finally(() => this.closing.delete(closing));
  }
}

/** A reader used by one read alone, as outside any call. */
async function useOwnReader<T>(jarPath: string, task: (reader: JarEntryReader) => Promise<T>): Promise<T> {
  const reader = await createJarEntryReader(jarPath);
  try {
    return await task(reader);
  } finally {
    void reader.close();
  }
}

/** Longest time one call spends on all its waits for optional lookups together. */
const MAX_OPTIONAL_WAIT_MS = 5_000;

/** What is left of that time. Waits that overlap are counted once. */
class OptionalWaitBudget {
  private waiting = 0;
  private countedUntil = 0;

  constructor(private leftMs: number) {}

  async spend<T>(limitMs: number, wait: (ms: number) => Promise<T>): Promise<T> {
    this.count();
    this.waiting += 1;
    try {
      // A timer can fire a fraction of a millisecond early, and that rest is no time to wait.
      return await wait(Math.max(0, Math.floor(Math.min(limitMs, this.leftMs))));
    } finally {
      this.count();
      this.waiting -= 1;
    }
  }

  private count(): void {
    const now = performance.now();
    if (this.waiting > 0) this.leftMs -= now - this.countedUntil;
    this.countedUntil = now;
  }
}

/**
 * What one catalog tool call shares across everything it runs: the warnings
 * collected so far, so a failure can still report them, the jar readers its
 * bytecode reads share, and the time it may spend waiting for optional
 * lookups. Code running outside any scope (the 8.x tools,
 * direct service calls) sees no scope and behaves as if this module did not
 * exist.
 */
export class CallScope {
  private readonly collected: CallScopeWarning[] = [];
  readonly jarReaders = new JarReaderPool();
  /** Work started once per call and awaited by every part of it that asks, by key. */
  readonly sharedWork = new Map<string | object, Promise<unknown>>();
  readonly optionalWait: OptionalWaitBudget;

  constructor(optionalWaitMs = MAX_OPTIONAL_WAIT_MS) {
    this.optionalWait = new OptionalWaitBudget(optionalWaitMs);
  }

  /** Warnings registered so far, in registration order. */
  get warnings(): readonly CallScopeWarning[] {
    return this.collected;
  }

  addWarnings(warnings: ReadonlyArray<CallScopeWarning>): void {
    this.collected.push(...warnings);
  }
}

const storage = new AsyncLocalStorage<CallScope>();

/**
 * Runs `task` inside `scope`, then closes the scope's jar readers: after the
 * reads still in flight have finished, on success and on failure. It settles
 * only once every jar file the scope opened is closed, so no handle outlives
 * the call (an open handle blocks deleting the cache on Windows).
 *
 * Entering replaces whatever scope the caller's async context carries, so a
 * task started from another call's completion chain (a queued heavy call)
 * never runs in that call's scope.
 */
export function runInCallScope<T>(scope: CallScope, task: () => Promise<T>): Promise<T> {
  return storage.run(scope, async () => {
    try {
      return await task();
    } finally {
      scope.sharedWork.clear();
      await scope.jarReaders.close();
    }
  });
}

/** Direct service batches have no catalog call to own their shared work. */
export function withCallScope<T>(task: () => Promise<T>): Promise<T> {
  return storage.getStore() ? task() : runInCallScope(new CallScope(), task);
}

/** Registers warnings with the current call; does nothing outside a scope. */
export function recordCallWarnings(warnings: ReadonlyArray<CallScopeWarning>): void {
  if (warnings.length > 0) storage.getStore()?.addWarnings(warnings);
}

/**
 * Runs `wait` with the time it may take: `limitMs`, or what the current call
 * has left for such waits when that is less.
 */
export function waitWithinCall<T>(limitMs: number, wait: (ms: number) => Promise<T>): Promise<T> {
  const scope = storage.getStore();
  return scope !== undefined ? scope.optionalWait.spend(limitMs, wait) : wait(limitMs);
}

/**
 * Runs `task` with a reader of `jarPath`. Inside a call the reader is shared
 * with every other read of the same jar identity (`identity` names the file's
 * stat fields, so a rewritten jar gets a new reader) and the call closes
 * it; outside a call the reader is opened for this task and closed after it.
 * The task must not keep the reader after it settles.
 */
export function withJarEntryReader<T>(
  jarPath: string,
  identity: string,
  task: (reader: JarEntryReader) => Promise<T>
): Promise<T> {
  const scope = storage.getStore();
  return scope !== undefined ? scope.jarReaders.use(jarPath, identity, task) : useOwnReader(jarPath, task);
}

/** Share an index for repeated reads, but keep the single-entry walk outside a call. */
export function readJarEntryWithinCall(
  jarPath: string, identity: string, entryPath: string, maxBytes: number
): Promise<Buffer> {
  const scope = storage.getStore();
  return scope
    ? scope.jarReaders.use(jarPath, identity, (reader) => reader.getEntryBuffer(entryPath, maxBytes))
    : readJarEntryAsBuffer(jarPath, entryPath, maxBytes);
}

/**
 * Inside a call, the outcome of the first `task` started under `key`, which
 * every later request for the same key in that call awaits instead of
 * starting its own; outside a call, `task` itself. The key must name
 * everything the outcome depends on, and the outcome is shared as it is, so
 * nobody may change it.
 */
export function shareWithinCall<T>(key: string | object, task: () => Promise<T>): Promise<T> {
  const scope = storage.getStore();
  if (scope === undefined) return task();
  let shared = scope.sharedWork.get(key) as Promise<T> | undefined;
  if (shared === undefined) {
    shared = task();
    scope.sharedWork.set(key, shared);
  }
  return shared;
}

/** A successful build can move to a bounded cache without the call pinning it there. */
export function forgetWithinCall(key: string): void {
  storage.getStore()?.sharedWork.delete(key);
}
