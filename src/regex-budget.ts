import vm from "node:vm";

import { createError, ERROR_CODES, type AppError } from "./errors.js";

/**
 * Total time one search call may spend running the caller's regular
 * expression. A search reads its data outside the budget; only the in-memory
 * exec/test loops over each batch of that data count against it.
 */
export const REGEX_BUDGET_MS = 5_000;

/**
 * What a new budget starts with. Only tests lower it, to reach an exhausted
 * budget without waiting five seconds; the server never writes it.
 */
export const regexBudgetDefaults: { totalMs: number } = { totalMs: REGEX_BUDGET_MS };

// One context and one compiled script for every budget. A run only calls the
// main-realm closure stored in `job`, so the pattern, the data and the result
// stay in this realm; the context exists for the `timeout` watchdog, which
// also interrupts irregexp backtracking. Runs are synchronous, so two calls
// never share `job` at the same time.
const sandbox = vm.createContext({ job: undefined as (() => unknown) | undefined });
const runJob = new vm.Script("job()", { filename: "regex-budget.vm" });

function describeBudget(totalMs: number): string {
  return totalMs % 1_000 === 0 ? `${totalMs / 1_000}-second` : `${totalMs} ms`;
}

/**
 * The error a search fails with when its regular expression used up the budget.
 * `narrowing` is the tool's own advice on searching less text.
 */
export function regexBudgetExceededError(totalMs: number, narrowing: string): AppError {
  const budget = describeBudget(totalMs);
  return createError({
    code: ERROR_CODES.INVALID_INPUT,
    message: `The regular expression in query took longer than the ${budget} budget a search may spend on it, so the search was stopped.`,
    details: {
      reason: "regex-budget-exceeded",
      budgetMs: totalMs,
      fieldErrors: [{ path: "query", message: `The regular expression did not finish within the ${budget} budget.` }],
      nextAction:
        "Simplify the pattern: nested or overlapping quantifiers such as `(\\w+\\s*)+` and a leading `.*` " +
        `make the engine retry the same text many times.${narrowing === "" ? "" : ` ${narrowing}`}`
    }
  });
}

/**
 * The regex time budget of one search call. `run` executes a synchronous batch
 * of exec/test calls with the remaining time as a vm timeout and deducts the
 * time it took. When the timeout fires, or no time remains, it throws
 * {@link regexBudgetExceededError}.
 */
export class RegexBudget {
  readonly totalMs: number;
  private remainingMs: number;
  private readonly narrowing: string;

  constructor(narrowing: string, totalMs: number = regexBudgetDefaults.totalMs) {
    this.narrowing = narrowing;
    this.totalMs = totalMs;
    this.remainingMs = totalMs;
  }

  run<T>(batch: () => T): T {
    if (this.remainingMs <= 0) {
      throw regexBudgetExceededError(this.totalMs, this.narrowing);
    }
    sandbox.job = batch;
    const startedAt = performance.now();
    try {
      return runJob.runInContext(sandbox, { timeout: Math.max(1, Math.ceil(this.remainingMs)) }) as T;
    } catch (caughtError) {
      if ((caughtError as { code?: unknown } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        this.remainingMs = 0;
        throw regexBudgetExceededError(this.totalMs, this.narrowing);
      }
      throw caughtError;
    } finally {
      this.remainingMs -= performance.now() - startedAt;
      sandbox.job = undefined;
    }
  }
}
