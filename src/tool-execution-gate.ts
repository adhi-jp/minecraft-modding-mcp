import { createError, ERROR_CODES } from "./errors.js";

type GateOptions = {
  maxConcurrent: number;
  /** Waiting calls behind which an 8.x heavy tool is still admitted. */
  maxQueue: number;
  /** Waiting calls behind which a catalog heavy tool is still admitted. */
  catalogMaxQueue: number;
};

/**
 * Who asks for admission. The 8.x heavy tools keep their historical short
 * queue and refuse beyond it; catalog calls wait in the same queue up to a
 * much longer limit, so a burst of parallel calls is served instead of failed.
 */
export type GateCaller = "alias" | "catalog";

export type GateRunOptions = {
  caller?: GateCaller;
  /** Aborting it removes a waiting call from the queue; the call never runs. */
  signal?: AbortSignal;
};

type PendingEntry = {
  tool: string;
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  stopListening: () => void;
};

const DEFAULT_OPTIONS: GateOptions = {
  maxConcurrent: 1,
  maxQueue: 2,
  catalogMaxQueue: 32
};

// Heavy tools that have a batch equivalent able to collapse many same-kind
// queries into one call. The batch-* tools are NOT in the heavy set, so that
// one call bypasses this gate entirely. Used to point overflow guidance at the
// right batch-* tool instead of just telling the caller to retry serially.
const BATCH_EQUIVALENTS: Record<string, string> = {
  "find-mapping": "batch-mappings",
  "resolve-method-mapping-exact": "batch-mappings"
};

export class ToolExecutionGate {
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;
  private readonly catalogMaxQueue: number;
  private activeCount = 0;
  private readonly queue: PendingEntry[] = [];

  constructor(options: Partial<GateOptions> = {}) {
    this.maxConcurrent = Math.max(1, Math.trunc(options.maxConcurrent ?? DEFAULT_OPTIONS.maxConcurrent));
    this.maxQueue = Math.max(0, Math.trunc(options.maxQueue ?? DEFAULT_OPTIONS.maxQueue));
    this.catalogMaxQueue = Math.max(0, Math.trunc(options.catalogMaxQueue ?? DEFAULT_OPTIONS.catalogMaxQueue));
  }

  run<T>(tool: string, task: () => Promise<T>, options: GateRunOptions = {}): Promise<T> {
    if (this.activeCount < this.maxConcurrent) {
      return this.execute({ tool, task: task as () => Promise<unknown> }) as Promise<T>;
    }

    const catalog = options.caller === "catalog";
    const maxQueue = catalog ? this.catalogMaxQueue : this.maxQueue;
    if (this.queue.length >= maxQueue) {
      return Promise.reject(this.overflowError(tool, maxQueue, catalog));
    }

    const signal = options.signal;
    if (signal?.aborted === true) {
      return Promise.reject(cancelledError(tool));
    }

    return new Promise<T>((resolve, reject) => {
      const entry: PendingEntry = {
        tool,
        task: task as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        stopListening: () => signal?.removeEventListener("abort", onAbort)
      };
      // A cancelled request's reply is discarded, so its call leaves the
      // queue instead of taking a turn from the calls behind it.
      const onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) {
          this.queue.splice(index, 1);
          reject(cancelledError(tool));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  private overflowError(tool: string, maxQueue: number, catalog: boolean): Error {
    let nextAction: string;
    if (catalog) {
      nextAction =
        `${maxQueue} heavy calls are already waiting. Wait for the replies to the heavy calls you have already sent ` +
        `before sending more; up to ${maxQueue} wait their turn instead of failing.`;
    } else {
      const batchTool = BATCH_EQUIVALENTS[tool];
      nextAction = batchTool
        ? `Retry after the current heavy analysis request completes. To run many ${tool} queries efficiently, collapse them into a single ${batchTool} call instead of issuing them in parallel.`
        : "Retry after the current heavy analysis request completes. Avoid sending multiple heavy mapping/version analysis tools in parallel.";
    }
    return createError({
      code: ERROR_CODES.LIMIT_EXCEEDED,
      message: `Heavy tool queue is full; "${tool}" was not started.`,
      details: {
        tool,
        activeCount: this.activeCount,
        queuedCount: this.queue.length,
        maxConcurrent: this.maxConcurrent,
        maxQueue,
        nextAction
      }
    });
  }

  private execute(entry: { tool: string; task: () => Promise<unknown> }): Promise<unknown> {
    this.activeCount += 1;
    return Promise.resolve()
      .then(entry.task)
      .finally(() => {
        this.activeCount = Math.max(0, this.activeCount - 1);
        this.drain();
      });
  }

  private drain(): void {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift() as PendingEntry;
      next.stopListening();
      this.execute(next).then(next.resolve, next.reject);
    }
  }
}

function cancelledError(tool: string): Error {
  return createError({
    code: ERROR_CODES.LIMIT_EXCEEDED,
    message: `"${tool}" was not started: its request was cancelled while it waited for the heavy tool queue.`,
    details: { tool, reason: "cancelled" }
  });
}

/**
 * The process-wide heavy-tool gate: the 8.x heavy tools and the heavy catalog
 * tools queue on this one instance, so one queue protects one machine.
 */
export const heavyToolExecutionGate = new ToolExecutionGate({ maxConcurrent: 1, maxQueue: 2 });
