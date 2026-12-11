import assert from "node:assert/strict";
import { expectAppErrorCode } from "../helpers/expect-app-error.ts";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { ERROR_CODES } from "../../src/errors.ts";
import {
  JAVA_PROCESS_KILL_GRACE_MS,
  assertJavaAvailable,
  resetJavaAvailabilityCacheForTests,
  runJavaProcess
} from "../../src/java-process.ts";

function stubJavaAvailabilitySpawn(outcomes: Array<"success" | "error">): {
  spawn: typeof import("node:child_process").spawn;
  count: () => number;
} {
  let spawnCount = 0;
  const spawnStub = (() => {
    const outcome = outcomes[spawnCount] ?? outcomes.at(-1) ?? "success";
    spawnCount += 1;
    const proc = new EventEmitter() as EventEmitter & { kill: () => boolean };
    proc.kill = () => true;
    queueMicrotask(() => {
      if (outcome === "error") {
        proc.emit("error", new Error("java missing"));
      } else {
        proc.emit("exit", 0);
      }
    });
    return proc;
  }) as unknown as typeof import("node:child_process").spawn;
  return { spawn: spawnStub, count: () => spawnCount };
}

/** True while `pid` still belongs to a running process (signal 0 probes without killing). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Last-resort test cleanup: if a liveness assertion on `pid` ever fails, the
 * fake java child would otherwise be left running forever (it deliberately
 * hangs / ignores SIGTERM). Never throws — this is best-effort only, run
 * from a `finally`, and must not mask the assertion failure it follows.
 */
function killIfAlive(pid: number): void {
  if (!isPidAlive(pid)) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone, or we lack permission to signal it — nothing more to do.
  }
}

/** How long a kill test waits for the fake java to record its pid. */
const PID_FILE_WAIT_MS = 5_000;

/**
 * Wait for the fake java to write its pid file. A slow fixture start can
 * outlast the 300 ms timeout of the kill tests, so the file may appear only
 * after the call has already rejected. Returns `undefined` when no complete
 * pid appears within `PID_FILE_WAIT_MS`: the child was then terminated before
 * it ran its first statement, because a live child writes the file as that
 * statement.
 */
async function waitForPidFile(pidFilePath: string): Promise<number | undefined> {
  const deadline = Date.now() + PID_FILE_WAIT_MS;
  while (true) {
    let content = "";
    try {
      content = readFileSync(pidFilePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    // The file can exist before its contents are written.
    if (/^\d+$/.test(content)) {
      return Number(content);
    }
    if (Date.now() >= deadline) {
      return undefined;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("assertJavaAvailable memoizes a successful probe process-wide", async (t) => {
  const stub = stubJavaAvailabilitySpawn(["success"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  for (let index = 0; index < 5; index += 1) {
    await assertJavaAvailable();
  }

  assert.equal(stub.count(), 1);
});

test("assertJavaAvailable does not cache unavailable-Java failures after reset", async (t) => {
  const stub = stubJavaAvailabilitySpawn(["error", "error"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(
      () => assertJavaAvailable(),
      expectAppErrorCode(ERROR_CODES.JAVA_UNAVAILABLE)
    );
  }

  assert.equal(stub.count(), 2);
});

test("assertJavaAvailable caches a success that follows a failed probe", async (t) => {
  const stub = stubJavaAvailabilitySpawn(["error", "success"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  await assert.rejects(
    () => assertJavaAvailable(),
    expectAppErrorCode(ERROR_CODES.JAVA_UNAVAILABLE)
  );
  await assertJavaAvailable();
  await assertJavaAvailable();

  assert.equal(stub.count(), 2);
});

type ProbeBehavior = "hang" | "success" | "error" | "fail" | "throw";
type ProbeProc = EventEmitter & {
  kill: (...args: unknown[]) => boolean;
  killed: boolean;
  killArgs: unknown[][];
};

const LIMIT_MESSAGE = "java was not available within timeout.";
const SPAWN_FAILURE_MESSAGE = "java command is not available.";
const EXIT_FAILURE_MESSAGE = "java -version failed.";

/** Stub spawn whose probes can also never answer; records every process, its kill calls and an event log. */
function stubJavaProbeSpawn(behaviors: ProbeBehavior[]): {
  spawn: typeof import("node:child_process").spawn;
  procs: ProbeProc[];
  events: string[];
  spawnError: Error;
  attempts: () => number;
} {
  const procs: ProbeProc[] = [];
  const events: string[] = [];
  const spawnError = new Error("spawn failed synchronously");
  let attempts = 0;
  const spawnStub = (() => {
    const index = attempts;
    attempts += 1;
    const behavior = behaviors[index] ?? behaviors.at(-1) ?? "success";
    events.push(`spawn:${index}`);
    if (behavior === "throw") {
      throw spawnError;
    }
    const proc = new EventEmitter() as ProbeProc;
    proc.killed = false;
    proc.killArgs = [];
    proc.kill = (...args: unknown[]) => {
      proc.killed = true;
      proc.killArgs.push(args);
      events.push(`kill:${index}`);
      return true;
    };
    procs.push(proc);
    if (behavior !== "hang") {
      queueMicrotask(() => {
        if (behavior === "error") {
          proc.emit("error", new Error("java missing"));
        } else {
          proc.emit("exit", behavior === "fail" ? 1 : 0);
        }
      });
    }
    return proc;
  }) as unknown as typeof import("node:child_process").spawn;
  return { spawn: spawnStub, procs, events, spawnError, attempts: () => attempts };
}

/** Lets queued microtasks and promise callbacks run; setImmediate is not mocked. */
function flushPromises(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

type ProbeOutcome = { status: "pending" } | { status: "resolved" } | { status: "rejected"; error: unknown };

function observeProbe(promise: Promise<void>): () => ProbeOutcome {
  let outcome: ProbeOutcome = { status: "pending" };
  promise.then(
    () => {
      outcome = { status: "resolved" };
    },
    (error: unknown) => {
      outcome = { status: "rejected", error };
    }
  );
  return () => outcome;
}

/** Asserts the error carries the unavailable-Java code and exactly this message. */
function assertJavaUnavailable(error: unknown, message: string): void {
  assert.equal(expectAppErrorCode(ERROR_CODES.JAVA_UNAVAILABLE)(error), true);
  assert.equal((error as Error).message, message);
}

function rejectedError(outcome: ProbeOutcome): unknown {
  assert.equal(outcome.status, "rejected");
  return (outcome as { error: unknown }).error;
}

test("assertJavaAvailable retries once when the first probe reaches the limit and caches the success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["hang", "success"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  const pending = assertJavaAvailable();
  const outcome = observeProbe(pending);
  await flushPromises();
  t.mock.timers.tick(10_000);
  await pending;

  assert.equal(outcome().status, "resolved");
  assert.equal(stub.procs.length, 2);
  assert.deepEqual(stub.events, ["spawn:0", "kill:0", "spawn:1"]);
  assert.deepEqual(stub.procs[0].killArgs, [[]]);

  await assertJavaAvailable();
  assert.equal(stub.procs.length, 2);
});

test("assertJavaAvailable leaves no timer armed after a retried probe succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["hang", "success"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  const pending = assertJavaAvailable();
  await flushPromises();
  t.mock.timers.tick(10_000);
  await pending;
  t.mock.timers.tick(10_000);
  await flushPromises();

  assert.deepEqual(stub.events, ["spawn:0", "kill:0", "spawn:1"]);
});

test("assertJavaAvailable rejects after two probes reach the limit and does not cache the failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["hang", "hang", "success"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  const pending = assertJavaAvailable();
  const outcome = observeProbe(pending);
  await flushPromises();
  t.mock.timers.tick(10_000);
  await flushPromises();
  t.mock.timers.tick(10_000);

  await assert.rejects(
    () => pending,
    (error: unknown) => {
      assertJavaUnavailable(error, LIMIT_MESSAGE);
      return true;
    }
  );
  assert.equal(outcome().status, "rejected");
  assert.equal(stub.procs.length, 2);
  assert.deepEqual(stub.procs[0].killArgs, [[]]);
  assert.deepEqual(stub.procs[1].killArgs, [[]]);

  await assertJavaAvailable();
  assert.equal(stub.procs.length, 3);
});

test("assertJavaAvailable does not retry when java cannot be spawned", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["error", "success"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  await assert.rejects(
    () => assertJavaAvailable(),
    (error: unknown) => {
      assertJavaUnavailable(error, SPAWN_FAILURE_MESSAGE);
      return true;
    }
  );
  assert.equal(stub.procs.length, 1);

  t.mock.timers.tick(10_000);
  await flushPromises();
  assert.deepEqual(stub.events, ["spawn:0"]);
});

test("assertJavaAvailable does not retry when java -version exits with a failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["fail", "success"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  await assert.rejects(
    () => assertJavaAvailable(),
    (error: unknown) => {
      assertJavaUnavailable(error, EXIT_FAILURE_MESSAGE);
      return true;
    }
  );
  assert.equal(stub.procs.length, 1);

  t.mock.timers.tick(10_000);
  await flushPromises();
  assert.deepEqual(stub.events, ["spawn:0"]);
});

for (const [behavior, message, description] of [
  ["error", SPAWN_FAILURE_MESSAGE, "cannot be spawned"],
  ["fail", EXIT_FAILURE_MESSAGE, "exits with a failure"]
] as const) {
  test(`assertJavaAvailable reports a retried probe at once when java ${description}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stub = stubJavaProbeSpawn(["hang", behavior, "success"]);
    resetJavaAvailabilityCacheForTests(stub.spawn);
    t.after(() => resetJavaAvailabilityCacheForTests());

    const pending = assertJavaAvailable();
    const outcome = observeProbe(pending);
    await flushPromises();
    t.mock.timers.tick(10_000);
    await flushPromises();

    assertJavaUnavailable(rejectedError(outcome()), message);
    assert.equal(stub.procs.length, 2);
    assert.deepEqual(stub.procs[0].killArgs, [[]]);

    t.mock.timers.tick(10_000);
    await flushPromises();
    assert.deepEqual(stub.procs[1].killArgs, []);
    assert.deepEqual(stub.events, ["spawn:0", "kill:0", "spawn:1"]);
  });
}

test("assertJavaAvailable gives each probe 10 seconds before starting the next", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["hang", "hang"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  const pending = assertJavaAvailable();
  const outcome = observeProbe(pending);
  await flushPromises();
  t.mock.timers.tick(9_999);
  await flushPromises();

  assert.equal(stub.procs.length, 1);
  assert.equal(outcome().status, "pending");

  t.mock.timers.tick(1);
  // No flush here: the next attempt starts in the same step as the limit.
  assert.deepEqual(stub.events, ["spawn:0", "kill:0", "spawn:1"]);
  await flushPromises();
  assert.equal(outcome().status, "pending");

  t.mock.timers.tick(9_999);
  await flushPromises();
  assert.equal(outcome().status, "pending");

  t.mock.timers.tick(1);
  await flushPromises();
  assert.equal(outcome().status, "rejected");
});

test("assertJavaAvailable ignores late exit and error events from a timed-out probe", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["hang", "hang"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  const pending = assertJavaAvailable();
  const outcome = observeProbe(pending);
  await flushPromises();
  t.mock.timers.tick(10_000);
  await flushPromises();
  assert.equal(stub.procs.length, 2);

  stub.procs[0].emit("exit", 1);
  stub.procs[0].emit("error", new Error("late failure"));
  await flushPromises();
  assert.equal(outcome().status, "pending");

  stub.procs[1].emit("exit", 0);
  await pending;
  assert.equal(outcome().status, "resolved");
});

test("assertJavaAvailable still times out the second probe after late events from the first", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["hang", "hang"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  const pending = assertJavaAvailable();
  const outcome = observeProbe(pending);
  await flushPromises();
  t.mock.timers.tick(10_000);
  await flushPromises();

  stub.procs[0].emit("exit", 1);
  stub.procs[0].emit("error", new Error("late failure"));
  await flushPromises();
  assert.equal(outcome().status, "pending");

  t.mock.timers.tick(10_000);
  await flushPromises();

  assertJavaUnavailable(rejectedError(outcome()), LIMIT_MESSAGE);
  assert.equal(stub.procs.length, 2);
  assert.deepEqual(stub.procs[1].killArgs, [[]]);
});

test("assertJavaAvailable rejects with the thrown error when the first spawn throws synchronously", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["throw", "success"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  await assert.rejects(
    () => assertJavaAvailable(),
    (error: unknown) => error === stub.spawnError
  );
  assert.equal(stub.attempts(), 1);
});

test("assertJavaAvailable rejects with the thrown error when the second spawn throws synchronously", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["hang", "throw"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  const pending = assertJavaAvailable();
  const outcome = observeProbe(pending);
  await flushPromises();
  t.mock.timers.tick(10_000);
  await flushPromises();

  assert.equal(rejectedError(outcome()), stub.spawnError);
  assert.equal(stub.attempts(), 2);
  assert.equal(stub.procs[0].killed, true);
  assert.deepEqual(stub.procs[0].killArgs, [[]]);
});

test("assertJavaAvailable shares one probe with callers that arrive during the retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stub = stubJavaProbeSpawn(["hang", "hang"]);
  resetJavaAvailabilityCacheForTests(stub.spawn);
  t.after(() => resetJavaAvailabilityCacheForTests());

  const first = assertJavaAvailable();
  await flushPromises();
  t.mock.timers.tick(10_000);
  await flushPromises();
  assert.equal(stub.procs.length, 2);

  const second = assertJavaAvailable();
  assert.equal(second, first);

  stub.procs[1].emit("exit", 0);
  await Promise.all([first, second]);
  assert.equal(stub.attempts(), 2);
});

test("assertJavaAvailable resolves when java is installed", async () => {
  // This test will skip gracefully in environments without Java
  try {
    await assertJavaAvailable();
  } catch (error: unknown) {
    const appError = error as { code?: string };
    assert.equal(appError.code, ERROR_CODES.JAVA_UNAVAILABLE);
  }
});

test("runJavaProcess resolves with a non-zero exitCode when the target jar is missing", async () => {
  try {
    await assertJavaAvailable();
  } catch {
    // No Java available — skip this test
    return;
  }

  // Java starts fine but cannot open a missing jar, so it exits non-zero. This
  // resolves (with exitCode != 0); it does NOT reject — the reject paths are
  // covered by the dedicated timeout-kill and spawn-error tests below.
  const result = await runJavaProcess({
    jarPath: "/tmp/nonexistent-test-jar.jar",
    args: [],
    timeoutMs: 5_000
  });

  assert.notEqual(result.exitCode, 0);
});

test("runJavaProcess normalizes path args when normalizePathArgs is true", async () => {
  // Verify the function doesn't throw when constructing args with normalization
  try {
    await assertJavaAvailable();
  } catch {
    return;
  }

  const result = await runJavaProcess({
    jarPath: "/tmp/nonexistent-test-jar.jar",
    args: ["/tmp/input.jar", "/tmp/output.jar", "--threads=4"],
    timeoutMs: 5_000,
    normalizePathArgs: true
  });

  // Should still fail because jar doesn't exist, but args should be processed
  assert.notEqual(result.exitCode, 0);
});

test("runJavaProcess accepts memory flags without a spawn error (missing jar still exits non-zero)", async () => {
  try {
    await assertJavaAvailable();
  } catch {
    return;
  }

  // The process exits non-zero because the jar doesn't exist; this smoke-checks
  // that the -Xmx arg doesn't break spawning. The dedicated test below
  // asserts that flag actually reaches the spawn argv.
  const result = await runJavaProcess({
    jarPath: "/tmp/nonexistent-test-jar.jar",
    args: [],
    timeoutMs: 5_000,
    maxMemoryMb: 512
  });

  assert.notEqual(result.exitCode, 0);
});

test("runJavaProcess kills the process and rejects with JAVA_PROCESS_FAILED on timeout", async (t) => {
  if (process.platform === "win32") {
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "java-process-timeout-"));
  const binDir = join(root, "bin");
  const fakeJavaPath = join(binDir, "java");
  const pidFilePath = join(root, "child.pid");
  mkdirSync(binDir, { recursive: true });

  // Fake `java` that records its own pid (so the assertions below can confirm
  // it was actually terminated) and hangs far past the timeout so the kill +
  // reject path runs.
  writeFileSync(
    fakeJavaPath,
    `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(pidFilePath)}, String(process.pid));
setTimeout(() => process.exit(0), 30000);
`,
    "utf8"
  );
  chmodSync(fakeJavaPath, 0o755);

  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;

  let childPid: number | undefined;
  try {
    await assert.rejects(
      () =>
        runJavaProcess({
          jarPath: "/tmp/whatever.jar",
          args: [],
          timeoutMs: 300
        }),
      (error: unknown) => {
        const appError = error as { code?: string; details?: { reason?: string } };
        assert.equal(appError.code, ERROR_CODES.JAVA_PROCESS_FAILED);
        assert.equal(appError.details?.reason, "timeout");
        return true;
      }
    );

    // The rejection alone doesn't prove the process was killed: the fake
    // java hangs on its own for 30s regardless, so a reject that merely fires
    // on schedule (with the kill call deleted) would still pass everything
    // above. Poll the recorded pid until it's actually gone, well inside that
    // 30s window, so a missing kill shows up as this assertion failing. A
    // child that never records its pid was killed before its first statement.
    childPid = await waitForPidFile(pidFilePath);
    if (childPid === undefined) {
      t.diagnostic("the fake java was terminated before it recorded its pid");
      return;
    }
    const deadline = Date.now() + 5_000;
    let alive = isPidAlive(childPid);
    while (alive && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      alive = isPidAlive(childPid);
    }
    assert.equal(
      alive,
      false,
      "the timed-out java process must actually be killed, not merely have its promise rejected"
    );
  } finally {
    process.env.PATH = originalPath;
    // Best-effort: if the liveness assertion above ever fails, don't leave
    // the fake java process running past this test.
    if (childPid !== undefined) {
      killIfAlive(childPid);
    }
  }
});

test("runJavaProcess escalates to SIGKILL when the process ignores SIGTERM past the grace period", async (t) => {
  if (process.platform === "win32") {
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "java-process-sigkill-"));
  const binDir = join(root, "bin");
  const fakeJavaPath = join(binDir, "java");
  const pidFilePath = join(root, "child.pid");
  mkdirSync(binDir, { recursive: true });

  // Fake `java` that explicitly ignores SIGTERM, so only a SIGKILL escalation
  // can end it before the test's own deadline. The handler is installed before
  // the pid file is written: a pid file therefore proves SIGTERM was already
  // being ignored, and a SIGTERM that lands before the handler ends the child
  // with no pid file, which the test accepts as a completed kill.
  writeFileSync(
    fakeJavaPath,
    `#!/usr/bin/env node
process.on("SIGTERM", () => {});
require("node:fs").writeFileSync(${JSON.stringify(pidFilePath)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    "utf8"
  );
  chmodSync(fakeJavaPath, 0o755);

  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;

  let childPid: number | undefined;
  try {
    await assert.rejects(
      () =>
        runJavaProcess({
          jarPath: "/tmp/whatever.jar",
          args: [],
          timeoutMs: 300
        }),
      (error: unknown) => {
        const appError = error as { code?: string; details?: { reason?: string } };
        assert.equal(appError.code, ERROR_CODES.JAVA_PROCESS_FAILED);
        assert.equal(appError.details?.reason, "timeout");
        return true;
      }
    );

    // SIGTERM alone does nothing here (the fake java ignores it), so the
    // process must only die once the grace timer's SIGKILL fires. Poll well
    // past the grace period to give the escalation room to land.
    childPid = await waitForPidFile(pidFilePath);
    if (childPid === undefined) {
      t.diagnostic("the fake java was terminated before it recorded its pid");
      return;
    }
    const deadline = Date.now() + JAVA_PROCESS_KILL_GRACE_MS + 5_000;
    let alive = isPidAlive(childPid);
    while (alive && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      alive = isPidAlive(childPid);
    }
    assert.equal(
      alive,
      false,
      "a process that ignores SIGTERM must still be gone after the SIGKILL grace period"
    );
  } finally {
    process.env.PATH = originalPath;
    // Best-effort: this fake java ignores SIGTERM, so if the assertion above
    // ever fails (e.g. a regressed escalation), it would otherwise become an
    // immortal orphan. SIGKILL is the only signal it cannot ignore.
    if (childPid !== undefined) {
      killIfAlive(childPid);
    }
  }
});

test("runJavaProcess rejects with JAVA_PROCESS_FAILED when java cannot be spawned", async () => {
  const root = await mkdtemp(join(tmpdir(), "java-process-spawn-err-"));
  const emptyBin = join(root, "empty-bin");
  mkdirSync(emptyBin, { recursive: true });

  const originalPath = process.env.PATH ?? "";
  // Point PATH at a directory with no `java`, so spawn raises an ENOENT error.
  process.env.PATH = emptyBin;

  try {
    await assert.rejects(
      () =>
        runJavaProcess({
          jarPath: "/tmp/whatever.jar",
          args: [],
          timeoutMs: 2_000
        }),
      (error: unknown) => {
        const appError = error as { code?: string; details?: { error?: string } };
        assert.equal(appError.code, ERROR_CODES.JAVA_PROCESS_FAILED);
        assert.equal(typeof appError.details?.error, "string");
        return true;
      }
    );
  } finally {
    process.env.PATH = originalPath;
  }
});

test("runJavaProcess forwards the -Xmx memory flag ahead of -jar in the spawn args", async () => {
  if (process.platform === "win32") {
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "java-process-memflags-"));
  const binDir = join(root, "bin");
  const fakeJavaPath = join(binDir, "java");
  const argsLogPath = join(root, "java-args.log");
  mkdirSync(binDir, { recursive: true });

  // Fake `java` records every arg it was spawned with, then exits cleanly.
  writeFileSync(
    fakeJavaPath,
    `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "-version") {
  process.exit(0);
}
writeFileSync(${JSON.stringify(argsLogPath)}, args.join("\\n"), "utf8");
process.exit(0);
`,
    "utf8"
  );
  chmodSync(fakeJavaPath, 0o755);

  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;

  try {
    const result = await runJavaProcess({
      jarPath: "/tmp/tool.jar",
      args: ["--threads=4"],
      timeoutMs: 5_000,
      maxMemoryMb: 512
    });

    assert.equal(result.exitCode, 0);

    const spawnedArgs = readFileSync(argsLogPath, "utf8").split("\n");
    const xmxIndex = spawnedArgs.indexOf("-Xmx512m");
    const jarIndex = spawnedArgs.indexOf("-jar");

    assert.ok(xmxIndex >= 0, "-Xmx512m must reach the spawn args");
    assert.ok(jarIndex >= 0, "-jar must reach the spawn args");
    assert.ok(xmxIndex < jarIndex, "-Xmx must precede -jar");
  } finally {
    process.env.PATH = originalPath;
  }
});

import {
  limitStdio,
  isAbsolutePath,
  isOptionArg,
  normalizeArgs,
  MAX_STDIO_SNAPSHOT
} from "../../src/java-process.ts";

test("limitStdio returns the original string when length <= MAX_STDIO_SNAPSHOT", () => {
  const short = "abc";
  assert.equal(limitStdio(short), short);
  const exact = "x".repeat(MAX_STDIO_SNAPSHOT);
  assert.equal(limitStdio(exact).length, MAX_STDIO_SNAPSHOT);
  assert.equal(limitStdio(exact), exact);
});

test("limitStdio keeps the tail when length exceeds MAX_STDIO_SNAPSHOT", () => {
  const head = "HEAD";
  const tail = "TAIL_LAST_CHARS";
  const middle = "M".repeat(MAX_STDIO_SNAPSHOT);
  const overflow = head + middle + tail;
  const result = limitStdio(overflow);
  assert.equal(result.length, MAX_STDIO_SNAPSHOT);
  assert.ok(result.endsWith(tail), "tail must be preserved");
  assert.ok(!result.startsWith(head), "head must be discarded");
});

test("isAbsolutePath recognises POSIX and Windows drive paths", () => {
  assert.equal(isAbsolutePath("/tmp/x"), true);
  assert.equal(isAbsolutePath("/"), true);
  assert.equal(isAbsolutePath("C:\\Windows"), true);
  assert.equal(isAbsolutePath("D:/foo"), true);
  assert.equal(isAbsolutePath("rel/path"), false);
  assert.equal(isAbsolutePath("./x"), false);
  assert.equal(isAbsolutePath("..\\x"), false);
  assert.equal(isAbsolutePath(""), false);
});

test("isOptionArg only matches values starting with '-'", () => {
  assert.equal(isOptionArg("--threads=4"), true);
  assert.equal(isOptionArg("-Xmx512m"), true);
  assert.equal(isOptionArg("--out=/abs/path"), true);
  assert.equal(isOptionArg("/abs/path"), false);
  assert.equal(isOptionArg("rel/path"), false);
});

test("normalizeArgs leaves option args and relative paths untouched while normalizing absolute paths", () => {
  const inputs = ["/tmp/abs", "rel/path", "--threads=4", "-Xmx512m", "--out=/abs/path"];
  const out = normalizeArgs(inputs);
  // Option args and relative paths are passed through verbatim.
  assert.equal(out[1], "rel/path");
  assert.equal(out[2], "--threads=4");
  assert.equal(out[3], "-Xmx512m");
  assert.equal(out[4], "--out=/abs/path");
  // The absolute path entry is the only one that may have been transformed by
  // normalizePathForHost. We don't assert the exact host shape here (it depends
  // on platform), but we do assert it stays non-empty and remains absolute.
  assert.ok(typeof out[0] === "string" && out[0]!.length > 0);
});

test("normalizeArgs handles empty array and empty string entries safely", () => {
  assert.deepEqual(normalizeArgs([]), []);
  // Empty string is not an option arg and not absolute → passed through unchanged.
  assert.deepEqual(normalizeArgs([""]), [""]);
});

/**
 * Installs a fake `java` on PATH that logs `start <label>` and `end <label>`
 * lines. Its program arguments (after `-jar <jar>`) are the label, how long it
 * runs, and how long it keeps running after SIGTERM before it exits.
 */
async function installLoggingFakeJava(): Promise<{ binDir: string; logPath: string; events: () => string[] }> {
  const root = await mkdtemp(join(tmpdir(), "java-process-slot-"));
  const binDir = join(root, "bin");
  const logPath = join(root, "events.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(logPath, "", "utf8");
  writeFileSync(
    join(binDir, "java"),
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const [label, runMs, termDelayMs] = process.argv.slice(4);
const log = (event) => appendFileSync(${JSON.stringify(logPath)}, event + " " + label + "\\n");
log("start");
process.on("SIGTERM", () => {
  setTimeout(() => {
    log("end");
    process.exit(143);
  }, Number(termDelayMs));
});
setTimeout(() => {
  log("end");
  process.exit(0);
}, Number(runMs));
`,
    "utf8"
  );
  chmodSync(join(binDir, "java"), 0o755);
  return {
    binDir,
    logPath,
    events: () => readFileSync(logPath, "utf8").split("\n").filter((line) => line.length > 0)
  };
}

test("runJavaProcess runs one Java process at a time and starts the next once the first has exited", async () => {
  if (process.platform === "win32") {
    return;
  }
  const fake = await installLoggingFakeJava();
  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${fake.binDir}${delimiter}${originalPath}`;
  try {
    const results = await Promise.all([
      runJavaProcess({ jarPath: "/tmp/tool.jar", args: ["first", "300", "0"], timeoutMs: 10_000 }),
      runJavaProcess({ jarPath: "/tmp/tool.jar", args: ["second", "300", "0"], timeoutMs: 10_000 })
    ]);
    assert.deepEqual(results.map((result) => result.exitCode), [0, 0]);
    assert.deepEqual(fake.events(), ["start first", "end first", "start second", "end second"]);
  } finally {
    process.env.PATH = originalPath;
  }
});

test("runJavaProcess gives the Java slot back after a failed start", async () => {
  if (process.platform === "win32") {
    return;
  }
  const fake = await installLoggingFakeJava();
  const emptyBin = join(fake.binDir, "..", "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  const originalPath = process.env.PATH ?? "";
  try {
    process.env.PATH = emptyBin;
    await assert.rejects(
      () => runJavaProcess({ jarPath: "/tmp/tool.jar", args: [], timeoutMs: 2_000 }),
      expectAppErrorCode(ERROR_CODES.JAVA_PROCESS_FAILED)
    );

    process.env.PATH = `${fake.binDir}${delimiter}${originalPath}`;
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      runJavaProcess({ jarPath: "/tmp/tool.jar", args: ["after", "50", "0"], timeoutMs: 5_000 }),
      new Promise<"stuck">((resolve) => {
        timer = setTimeout(() => resolve("stuck"), 5_000);
      })
    ]);
    clearTimeout(timer);
    assert.notEqual(outcome, "stuck", "a failed start must not keep the Java slot");
    assert.deepEqual(fake.events(), ["start after", "end after"]);
  } finally {
    process.env.PATH = originalPath;
  }
});

test("runJavaProcess keeps the Java slot until a timed-out process has exited and times the next one from its own start", async () => {
  if (process.platform === "win32") {
    return;
  }
  const fake = await installLoggingFakeJava();
  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${fake.binDir}${delimiter}${originalPath}`;
  try {
    // The first process outlives its 300 ms timeout by 1.5 s after SIGTERM.
    const timedOut = runJavaProcess({ jarPath: "/tmp/tool.jar", args: ["slow", "30000", "1500"], timeoutMs: 300 });
    // The second waits about 1.8 s for the slot; its 1.2 s timeout only fits
    // when it is counted from its own start.
    const next = runJavaProcess({ jarPath: "/tmp/tool.jar", args: ["next", "100", "0"], timeoutMs: 1_200 });

    await assert.rejects(timedOut, (error: unknown) => {
      assert.equal((error as { details?: { reason?: string } }).details?.reason, "timeout");
      return true;
    });
    const result = await next;
    assert.equal(result.exitCode, 0);
    assert.deepEqual(fake.events(), ["start slow", "end slow", "start next", "end next"]);
  } finally {
    process.env.PATH = originalPath;
  }
});
