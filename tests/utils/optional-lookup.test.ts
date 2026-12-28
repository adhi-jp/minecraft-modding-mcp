import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { CallScope, runInCallScope } from "../../src/call-scope.ts";
import { OptionalLookup, type LookupAttempt } from "../../src/optional-lookup.ts";

/** A limit that a test lets run out. */
const SHORT_MS = 60;
/** How long a call would take that waits although it should not. */
const HOLD_MS = 10_000;
/** Below that by far, and far above what a call without a wait takes on a slow machine. */
const SOON_MS = 4_000;
/** Longer than any test here, so nothing is asked again. */
const NEVER_MS = 600_000;

const answer = <T>(value: T): LookupAttempt<T> => ({ value, answered: true });
const failure = <T>(value: T): LookupAttempt<T> => ({ value, answered: false });

/** An attempt that the test settles, and the number of times it was started. */
function controlled<T = string>() {
  const { promise, resolve, reject } = Promise.withResolvers<LookupAttempt<T>>();
  const state = { started: 0, resolve, reject, attempt: () => { state.started += 1; return promise; } };
  return state;
}

/** Runs a call that must not wait for the host, and returns what it got. */
async function soon<T>(run: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const value = await run();
  const ms = performance.now() - startedAt;
  assert.ok(ms < SOON_MS, `took ${ms} ms`);
  return value;
}

/** Whether the lookup is suspended, seen from outside: only then does a slow answer not reach its caller. */
async function isSuspended(lookup: OptionalLookup): Promise<boolean> {
  const probe = async () => { await delay(5); return answer("probe"); };
  return (await lookup.ask(`probe-${Math.random()}`, HOLD_MS, probe)) === undefined;
}

test("a call goes on without a host that hangs, and the next call neither waits nor asks", async () => {
  const lookup = new OptionalLookup(HOLD_MS, NEVER_MS);
  const hanging = controlled();
  const startedAt = performance.now();
  assert.equal(await soon(() => lookup.ask("a", SHORT_MS, hanging.attempt)), undefined);
  assert.ok(performance.now() - startedAt >= SHORT_MS - 2);

  const other = controlled();
  assert.equal(await soon(() => lookup.ask("a", HOLD_MS, hanging.attempt)), undefined);
  assert.equal(await soon(() => lookup.ask("b", HOLD_MS, other.attempt)), undefined);
  assert.deepEqual([hanging.started, other.started], [1, 0]);

  hanging.resolve(answer("late"));
  await lookup.idle();
  assert.equal(await lookup.ask("b", HOLD_MS, async () => answer("sources")), "sources", "the late answer ends the suspension");
});

test("no call waits again for an attempt that outlasted a wait, also after other answers of the host", async () => {
  const lookup = new OptionalLookup(HOLD_MS, NEVER_MS);
  const slow = controlled();
  assert.equal(await lookup.ask("a", SHORT_MS, slow.attempt), undefined);
  lookup.record(true);
  assert.equal(await soon(() => lookup.ask("a", HOLD_MS, slow.attempt)), undefined);
  assert.equal(await isSuspended(lookup), false, "the host answers other calls");

  slow.resolve(answer("late"));
  await lookup.idle();
  const next = controlled();
  const waiting = lookup.ask("a", HOLD_MS, next.attempt);
  next.resolve(answer("sources"));
  assert.equal(await waiting, "sources", "a new attempt is waited for as usual");
  assert.deepEqual([slow.started, next.started], [1, 1]);
});

test("a hanging attempt that fails later keeps the suspension and rejects nowhere", async (t) => {
  const unhandled = t.mock.fn();
  process.on("unhandledRejection", unhandled);
  t.after(() => process.off("unhandledRejection", unhandled));
  const lookup = new OptionalLookup(SHORT_MS, NEVER_MS);
  const hanging = controlled();
  assert.equal(await soon(() => lookup.ask("a", HOLD_MS, hanging.attempt)), undefined, "the lookup's own limit holds too");
  hanging.reject(new Error("connection reset"));
  await lookup.idle();
  await delay(10);
  assert.equal(unhandled.mock.callCount(), 0);
  assert.equal(await isSuspended(lookup), true);
});

test("a failure suspends the lookup, an answer ends it, and a failure on this side does neither", async () => {
  const lookup = new OptionalLookup(HOLD_MS, NEVER_MS);
  assert.equal(await lookup.ask("a", HOLD_MS, async () => ({ value: "too large", answered: undefined })), "too large");
  assert.equal(await isSuspended(lookup), false);

  assert.equal(await lookup.ask("a", HOLD_MS, async () => failure("HTTP 503")), "HTTP 503", "the caller still learns why");
  assert.equal(await isSuspended(lookup), true);
  lookup.record(undefined);
  assert.equal(await isSuspended(lookup), true);
  lookup.record(true);
  assert.equal(await isSuspended(lookup), false, "an answer to a request made elsewhere counts");

  assert.equal(await lookup.ask("a", HOLD_MS, async () => { throw new Error("refused"); }), undefined);
  assert.equal(await isSuspended(lookup), true);
  lookup.reset();
  assert.equal(await isSuspended(lookup), false);
});

test("while suspended, a call starts one attempt per pause in the background, also beside one that never ends", async (t) => {
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  const lookup = new OptionalLookup(HOLD_MS, 100);
  await lookup.ask("a", HOLD_MS, async () => failure(""));
  const attempts = { endless: controlled(), b: controlled(), c: controlled() };
  const ask = async (key: keyof typeof attempts) => {
    assert.equal(await lookup.ask(key, HOLD_MS, attempts[key].attempt), undefined);
    return Object.values(attempts).map(({ started }) => started);
  };

  now += 99;
  assert.deepEqual(await ask("endless"), [0, 0, 0], "the pause counts from the end of the failed attempt");
  now += 1;
  assert.deepEqual(await ask("endless"), [1, 0, 0]);
  now += 99;
  assert.deepEqual(await ask("b"), [1, 0, 0], "the pause counts from the start of the running attempt");
  now += 1;
  assert.deepEqual(await ask("endless"), [1, 0, 0], "the same thing is not asked twice at a time");
  assert.deepEqual(await ask("b"), [1, 1, 0]);

  now += 60;
  attempts.b.resolve(failure(""));
  await delay(0);
  now += 99;
  assert.deepEqual(await ask("c"), [1, 1, 0], "the pause counts again from the end of an attempt");
  now += 1;
  assert.deepEqual(await ask("c"), [1, 1, 1]);
  attempts.c.resolve(answer(""));
  await delay(0);
  assert.equal(await lookup.ask("d", HOLD_MS, async () => answer("sources")), "sources", "the answer ends the suspension");
});

test("parallel calls for the same thing share one attempt, and a suspension releases every waiting call", async () => {
  const lookup = new OptionalLookup(HOLD_MS, NEVER_MS);
  const shared = controlled();
  const calls = [lookup.ask("a", HOLD_MS, shared.attempt), lookup.ask("a", HOLD_MS, shared.attempt)];
  shared.resolve(answer("sources"));
  assert.deepEqual(await Promise.all(calls), ["sources", "sources"]);
  assert.equal(shared.started, 1);

  const waiting = soon(() => lookup.ask("b", HOLD_MS, controlled().attempt));
  await lookup.ask("c", HOLD_MS, async () => failure(""));
  assert.equal(await waiting, undefined);
});

test("all lookups of one tool call share its waiting time, and one that finds none left is not suspended", async () => {
  const [slow, healthy] = [new OptionalLookup(HOLD_MS, NEVER_MS), new OptionalLookup(HOLD_MS, NEVER_MS)];
  const late = controlled();
  await runInCallScope(new CallScope(SHORT_MS), async () => {
    assert.equal(await soon(() => slow.ask("a", HOLD_MS, controlled().attempt)), undefined);
    assert.equal(await soon(() => healthy.ask("a", HOLD_MS, late.attempt)), undefined);
    assert.equal(await healthy.ask("b", HOLD_MS, async () => answer("at once")), "at once", "no time is needed for it");
  });
  assert.equal(await isSuspended(slow), true);
  assert.equal(late.started, 1);
  const joined = healthy.ask("a", HOLD_MS, late.attempt);
  late.resolve(answer("sources"));
  assert.equal(await joined, "sources", "another call still waits for the attempt");
});
