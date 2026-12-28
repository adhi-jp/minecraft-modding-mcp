import { waitWithinCall } from "./call-scope.js";

/** What one attempt learned. */
export interface LookupAttempt<T> {
  value: T;
  /**
   * Whether the host answered, with a usable result or a definite absence.
   * Undefined when the failure lies on this side and says nothing about it.
   */
  answered: boolean | undefined;
}

/**
 * Asks one remote host for something that only improves a reply the server can
 * give without it, so a host that fails must not slow calls down.
 *
 * A call waits a limited time. Once that time passes or an attempt fails, the
 * lookup is suspended: no call waits, and only now and then does one start an
 * attempt in the background. The next answer ends the suspension. An attempt
 * is never aborted, because its answer still helps later calls, but no call
 * waits for one that has already outlasted a wait.
 */
export class OptionalLookup {
  private readonly running = new Map<string, Promise<LookupAttempt<unknown>>>();
  /** The keys of running attempts that a call has waited for in vain. */
  private readonly overdue = new Set<string>();
  private readonly releases = new Set<() => void>();
  private suspended = false;
  private nextAttemptAt = 0;

  /**
   * @param waitMs - Longest time a call waits for one answer.
   * @param pauseMs - Shortest time, while suspended, from the start and from the end of one attempt to the next start.
   */
  constructor(
    readonly waitMs: number,
    private readonly pauseMs = 60_000
  ) {}

  /**
   * What `attempt` learned, or undefined when the call has to go on without
   * it. Calls with the same `key` share a running attempt. A rejected attempt
   * counts as one the host did not answer.
   *
   * What is known without a request has to be used before asking here.
   */
  async ask<T>(key: string, limitMs: number, attempt: () => Promise<LookupAttempt<T>>): Promise<T | undefined> {
    const waits = !this.suspended && !this.overdue.has(key);
    let running = this.running.get(key) as Promise<LookupAttempt<T>> | undefined;
    if (running === undefined && (waits || performance.now() >= this.nextAttemptAt)) {
      running = this.start(key, attempt);
    }
    if (!waits || running === undefined) return undefined;
    const awaited = running;
    return await waitWithinCall(Math.min(this.waitMs, limitMs), (ms) => this.settledWithin(key, awaited, ms));
  }

  /** Takes note of what a request told about the host. Only a request made outside `ask` has to be reported. */
  record(answered: boolean | undefined): void {
    this.nextAttemptAt = performance.now() + this.pauseMs;
    if (answered === true) this.suspended = false;
    if (answered === false) this.suspend();
  }

  /** Ends a suspension without an answer, for tests. */
  reset(): void {
    this.suspended = false;
  }

  /** Settles once no attempt is running, for tests. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled(this.running.values());
  }

  private start<T>(key: string, attempt: () => Promise<LookupAttempt<T>>): Promise<LookupAttempt<T>> {
    const running = attempt();
    this.running.set(key, running);
    this.nextAttemptAt = performance.now() + this.pauseMs;
    const end = (answered: boolean | undefined): void => {
      this.running.delete(key);
      this.overdue.delete(key);
      this.record(answered);
    };
    // Attached here and not by a waiting call: an unhandled rejection ends the process.
    void running.then(({ answered }) => end(answered), () => end(false));
    return running;
  }

  private suspend(): void {
    this.suspended = true;
    this.nextAttemptAt = performance.now() + this.pauseMs;
    for (const release of this.releases) release();
  }

  private async settledWithin<T>(
    key: string,
    running: Promise<LookupAttempt<T>>,
    ms: number
  ): Promise<T | undefined> {
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.releases.add(release);
    const giveUp = (): void => {
      this.overdue.add(key);
      this.suspend();
    };
    // A call without any time left has not seen the host fail to answer.
    const timer = ms > 0 ? setTimeout(giveUp, ms) : undefined;
    try {
      if (timer) await Promise.race([running, released]);
      // The attempt's own failure releases this wait too, and its value still counts.
      return (await Promise.race([running, undefined]))?.value;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      this.releases.delete(release);
    }
  }
}
