import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import {
  CallScope,
  MAX_SCOPED_JAR_READERS,
  recordCallWarnings,
  runInCallScope,
  waitWithinCall,
  withJarEntryReader
} from "../../src/call-scope.ts";
import { __getOpenZipHandleCount, __getZipOpenCount } from "../../src/source-jar-reader.ts";
import { createJar } from "../helpers/zip.ts";

const root = mkdtempSync(join(tmpdir(), "call-scope-"));
after(() => rmSync(root, { recursive: true, force: true }));

let jarSerial = 0;
async function newJar(entries: Record<string, string> = { "a.txt": "alpha", "b.txt": "bravo" }): Promise<string> {
  jarSerial += 1;
  const path = join(root, `jar-${jarSerial}.jar`);
  mkdirSync(root, { recursive: true });
  await createJar(path, entries);
  return path;
}

/** The identity a caller derives from the file's size and mtime. */
function identityOf(path: string): string {
  const stat = statSync(path);
  return `${stat.size}|${stat.mtimeMs}`;
}

function readText(path: string, entry: string): Promise<string> {
  return withJarEntryReader(path, identityOf(path), async (reader) => (await reader.getEntryBuffer(entry)).toString("utf8"));
}

test("inside a scope, concurrent reads of one jar share one reader created once", async () => {
  const jar = await newJar();
  const before = __getZipOpenCount();
  const texts = await runInCallScope(new CallScope(), () =>
    Promise.all(Array.from({ length: 10 }, (_, index) => readText(jar, index % 2 === 0 ? "a.txt" : "b.txt")))
  );
  assert.equal(texts[0], "alpha");
  assert.equal(texts[1], "bravo");
  assert.equal(__getZipOpenCount() - before, 1);
});

test("outside a scope, every read opens and closes its own reader", async () => {
  const jar = await newJar();
  const before = __getZipOpenCount();
  assert.equal(await readText(jar, "a.txt"), "alpha");
  assert.equal(await readText(jar, "b.txt"), "bravo");
  assert.equal(__getZipOpenCount() - before, 2);
});

test("no jar file handle stays open once the scoped task has settled, on success and on failure", async () => {
  const jar = await newJar();
  await runInCallScope(new CallScope(), () => readText(jar, "a.txt"));
  assert.equal(__getOpenZipHandleCount(), 0, "after a success");

  await assert.rejects(
    runInCallScope(new CallScope(), async () => {
      await readText(jar, "a.txt");
      throw new Error("handler failed");
    }),
    /handler failed/
  );
  assert.equal(__getOpenZipHandleCount(), 0, "after a failure");
});

test("a read still in flight when the task returns finishes before its reader is closed", async () => {
  const jar = await newJar();
  let dangling!: Promise<string>;
  await assert.rejects(
    runInCallScope(new CallScope(), async () => {
      await readText(jar, "a.txt");
      dangling = withJarEntryReader(jar, identityOf(jar), async (reader) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return (await reader.getEntryBuffer("b.txt")).toString("utf8");
      });
      throw new Error("a sibling failed");
    }),
    /a sibling failed/
  );
  assert.equal(await dangling, "bravo", "the sibling's read completes on its shared reader");
  assert.equal(__getOpenZipHandleCount(), 0);
});

test("a jar rewritten during a call is read through a new reader", async () => {
  const jar = await newJar({ "a.txt": "first" });
  const opensBefore = __getZipOpenCount();
  const texts = await runInCallScope(new CallScope(), async () => {
    const first = await readText(jar, "a.txt");
    await createJar(jar, { "a.txt": "second, longer" });
    return [first, await readText(jar, "a.txt")];
  });
  assert.deepEqual(texts, ["first", "second, longer"]);
  assert.equal(__getZipOpenCount() - opensBefore, 2);
  assert.equal(__getOpenZipHandleCount(), 0);
});

test("a scope keeps at most the bound of idle readers and closes the least recently used first", async () => {
  const jars = await Promise.all(Array.from({ length: MAX_SCOPED_JAR_READERS + 1 }, () => newJar()));
  await runInCallScope(new CallScope(), async () => {
    let peak = 0;
    for (const jar of jars) {
      await readText(jar, "a.txt");
      peak = Math.max(peak, __getOpenZipHandleCount());
    }
    // Closing is asynchronous; one evicted handle may still be closing.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(__getOpenZipHandleCount(), MAX_SCOPED_JAR_READERS);
    assert.ok(peak <= MAX_SCOPED_JAR_READERS + 1, `peak ${peak}`);

    const opens = __getZipOpenCount();
    await readText(jars[jars.length - 1]!, "b.txt");
    assert.equal(__getZipOpenCount(), opens, "the most recently used reader is still open");
    await readText(jars[0]!, "b.txt");
    assert.equal(__getZipOpenCount(), opens + 1, "the least recently used reader was closed and is opened again");
  });
  assert.equal(__getOpenZipHandleCount(), 0);
});

test("a reader with a read in flight is not closed to make room, and the scope trims to the bound once it is idle", async () => {
  const jars = await Promise.all(Array.from({ length: MAX_SCOPED_JAR_READERS + 2 }, () => newJar()));
  await runInCallScope(new CallScope(), async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const busy = withJarEntryReader(jars[0]!, identityOf(jars[0]!), async (reader) => {
      await held;
      return (await reader.getEntryBuffer("a.txt")).toString("utf8");
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (const jar of jars.slice(1)) await readText(jar, "a.txt");
    release();
    assert.equal(await busy, "alpha", "the busy reader served its read after the others were opened");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(__getOpenZipHandleCount(), MAX_SCOPED_JAR_READERS);
  });
  assert.equal(__getOpenZipHandleCount(), 0);
});

test("a jar that cannot be opened is not remembered as failed within the scope", async () => {
  const path = join(root, "late.jar");
  await runInCallScope(new CallScope(), async () => {
    await assert.rejects(withJarEntryReader(path, "missing", async () => "never"));
    await createJar(path, { "a.txt": "late" });
    assert.equal(await withJarEntryReader(path, "missing", async (reader) => (await reader.getEntryBuffer("a.txt")).toString("utf8")), "late");
  });
  assert.equal(__getOpenZipHandleCount(), 0);
});

test("the waits of one call share its time: overlapping ones count once, and a rest below a millisecond is none", async (t) => {
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  const granted: number[] = [];
  /** A wait that starts now and lasts until the returned function is called. */
  const wait = (limitMs: number) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const ended = waitWithinCall(limitMs, async (ms) => {
      granted.push(ms);
      await promise;
    });
    return async () => {
      resolve();
      await ended;
    };
  };
  await runInCallScope(new CallScope(100), async () => {
    const overlapping = [wait(60), wait(70)];
    now += 60;
    for (const end of overlapping) await end();
    now += 500;
    const rest = wait(60);
    now += 39.5;
    await rest();
    await wait(60)();
  });
  await wait(60)();
  assert.deepEqual(granted, [60, 70, 40, 0, 60], "the last one ran outside any scope");
});

test("warnings recorded inside a scope stay in that scope, and recording outside any scope does nothing", async () => {
  const first = new CallScope();
  const second = new CallScope();
  recordCallWarnings(["outside"]);
  await Promise.all([
    runInCallScope(first, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      recordCallWarnings(["first"]);
    }),
    runInCallScope(second, async () => {
      recordCallWarnings(["second"]);
    })
  ]);
  assert.deepEqual(first.warnings, ["first"]);
  assert.deepEqual(second.warnings, ["second"]);
});
