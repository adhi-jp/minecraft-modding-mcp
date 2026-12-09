/**
 * The time budget for running a caller's regular expression. A budget runs
 * batches of exec/test calls inside a `node:vm` timeout, so a pattern that
 * backtracks catastrophically fails the call with ERR_INVALID_INPUT instead of
 * blocking the event loop.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { ERROR_CODES, isAppError, type AppError } from "../../src/errors.ts";
import { REGEX_BUDGET_MS, RegexBudget, regexBudgetExceededError } from "../../src/regex-budget.ts";

const NARROWING = "Narrow the search with packagePrefix or fileGlob.";
/**
 * A run of word characters with no `(`: `(\w+\s*)+\(` backtracks over it
 * exponentially, for seconds unaided over 26 of them. Short enough that a
 * broken budget fails these in-process tests instead of hanging them; the
 * child-process test below uses inputs that never finish unaided.
 */
const CATASTROPHIC_LINE = "a".repeat(26);
/** Generous slack over the budget for a loaded test machine. */
const SLACK_MS = 1_500;

function catastrophicJob(): () => boolean {
  const pattern = /(\w+\s*)+\(/i;
  return () => pattern.test(CATASTROPHIC_LINE);
}

function assertBudgetError(error: unknown, budgetMs: number): AppError {
  assert.ok(isAppError(error), `an AppError, got ${String(error)}`);
  assert.equal(error.code, ERROR_CODES.INVALID_INPUT);
  const details = error.details as Record<string, unknown>;
  assert.equal(details.reason, "regex-budget-exceeded");
  assert.equal(details.budgetMs, budgetMs);
  assert.deepEqual(
    (details.fieldErrors as Array<{ path: string }>).map((entry) => entry.path),
    ["query"]
  );
  assert.match(String(details.nextAction), /\(\\w\+\\s\*\)\+/, "the hint names a nested quantifier");
  assert.match(String(details.nextAction), /\.\*/, "the hint names a leading .*");
  assert.ok(String(details.nextAction).includes(NARROWING), "the hint carries the tool's narrowing advice");
  return error;
}

test("the regex budget is five seconds per search call", () => {
  assert.equal(REGEX_BUDGET_MS, 5_000);
  assert.equal(new RegexBudget(NARROWING).totalMs, REGEX_BUDGET_MS);
  const error = regexBudgetExceededError(REGEX_BUDGET_MS, NARROWING);
  assert.match(error.message, /5-second budget/);
  assertBudgetError(error, REGEX_BUDGET_MS);
});

test("a budget run returns the value of its batch", () => {
  const budget = new RegexBudget(NARROWING, 1_000);
  const pattern = /register\w*/i;
  const indices = budget.run(() => ["void registerItems()", "int count", "REGISTER"].map((line) => {
    pattern.lastIndex = 0;
    return pattern.exec(line)?.index ?? -1;
  }));
  assert.deepEqual(indices, [5, -1, 0]);
});

// The in-process tests assert outcomes, not timings; how promptly the watchdog
// interrupts a regex is checked only by the child-process test below.
test("a catastrophic pattern fails the run with the budget error and leaves the pattern reusable", () => {
  const budget = new RegexBudget(NARROWING, 200);
  const pattern = /(\w+\s*)+\(/i;
  assert.throws(() => budget.run(() => pattern.test(CATASTROPHIC_LINE)), (error) => {
    assertBudgetError(error, 200);
    return true;
  });
  assert.equal(pattern.test("call(x)"), true, "the interrupted RegExp still matches afterwards");
});

test("an exhausted budget fails the next run without calling its batch", () => {
  const budget = new RegexBudget(NARROWING, 100);
  assert.throws(() => budget.run(catastrophicJob()), (error) => assertBudgetError(error, 100) !== undefined);
  let called = false;
  assert.throws(() => budget.run(() => { called = true; }), (error) => assertBudgetError(error, 100) !== undefined);
  assert.equal(called, false);
});

test("the time of earlier runs is deducted from the budget of later runs", () => {
  // Each run alone fits the budget with a wide margin (300 of 1,000 ms); only
  // their sum exceeds it, so a budget that did not deduct would never fail here.
  const budget = new RegexBudget(NARROWING, 1_000);
  const spend = (): void => {
    const until = performance.now() + 300;
    while (performance.now() < until) { /* spend part of the budget */ }
  };
  budget.run(spend);
  let failedAt: number | undefined;
  for (let run = 2; run <= 4 && failedAt === undefined; run++) {
    try {
      budget.run(spend);
    } catch (error) {
      assertBudgetError(error, 1_000);
      failedAt = run;
    }
  }
  assert.ok(failedAt !== undefined, "the fourth 300 ms run at the latest exceeds the 1,000 ms budget");
});

test("an error thrown by the batch itself passes through unchanged", () => {
  const budget = new RegexBudget(NARROWING, 1_000);
  const thrown = new Error("batch failed");
  assert.throws(() => budget.run(() => { throw thrown; }), (error) => error === thrown);
  assert.equal(budget.run(() => 7), 7, "the budget stays usable");
});

/**
 * The vm timeout interrupting irregexp backtracking is engine behaviour no API
 * documents. The child runs the budgeted evaluator on patterns that never
 * finish unaided, so if a Node or V8 upgrade stops the watchdog from
 * interrupting a regex, this test fails on the external timeout instead of
 * hanging the test run.
 */
test("the vm watchdog still interrupts a catastrophic regex (child process)", () => {
  const script = `
    import { RegexBudget } from "./src/regex-budget.ts";
    const cases = [
      { source: "(\\\\w+\\\\s*)+\\\\(", text: "a".repeat(100) },
      { source: "(a+)+$", text: "a".repeat(100) + "!" }
    ];
    const results = [];
    for (const { source, text } of cases) {
      const pattern = new RegExp(source, "i");
      const budget = new RegexBudget("narrow", 200);
      const startedAt = performance.now();
      try {
        budget.run(() => pattern.test(text));
        results.push({ source, outcome: "finished" });
      } catch (error) {
        results.push({ source, outcome: error?.details?.reason ?? String(error), elapsedMs: performance.now() - startedAt });
      }
    }
    console.log(JSON.stringify(results));
  `;
  const startedAt = performance.now();
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL"
  });
  const wallMs = performance.now() - startedAt;
  assert.equal(child.error, undefined, `the child finished before the external timeout (${wallMs.toFixed(0)} ms)`);
  assert.equal(child.status, 0, child.stderr);
  const results = JSON.parse(child.stdout.trim()) as Array<{ source: string; outcome: string; elapsedMs?: number }>;
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.outcome, "regex-budget-exceeded", `${result.source} was interrupted`);
    assert.ok(result.elapsedMs! < 200 + SLACK_MS, `${result.source} stopped after ${result.elapsedMs!.toFixed(0)} ms`);
  }
});
