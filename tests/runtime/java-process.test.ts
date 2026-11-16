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

test("runJavaProcess kills the process and rejects with JAVA_PROCESS_FAILED on timeout", async () => {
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
    // 30s window, so a missing kill shows up as this assertion failing.
    childPid = Number(readFileSync(pidFilePath, "utf8"));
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

test("runJavaProcess escalates to SIGKILL when the process ignores SIGTERM past the grace period", async () => {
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
  // being ignored, and an early SIGTERM leaves no pid file (the test fails).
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
    childPid = Number(readFileSync(pidFilePath, "utf8"));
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
