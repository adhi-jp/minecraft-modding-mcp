import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { openDatabase } from "../../src/storage/db.ts";
import { LATEST_SCHEMA_VERSION } from "../../src/storage/migrations.ts";

const silent = { warn() {}, info() {}, error() {} };

/** Another connection takes the lock with `begin` and holds it for `holdMs`. */
async function whileLocked(path: string, begin: string, holdMs: number, run: () => void): Promise<void> {
  const worker = new Worker(
    `const { DatabaseSync } = require("node:sqlite");
     const { parentPort, workerData } = require("node:worker_threads");
     const db = new DatabaseSync(workerData.path);
     db.exec(workerData.begin);
     parentPort.postMessage("locked");
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
     db.exec("COMMIT");
     db.close();`,
    { eval: true, workerData: { path, begin, holdMs } }
  );
  const ended = new Promise<number>(resolve => worker.once("exit", resolve));
  try {
    await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    run();
  } finally {
    assert.equal(await ended, 0);
  }
}

for (const { name, begin } of [
  { name: "waits for another server that has locked the whole cache", begin: "BEGIN EXCLUSIVE" },
  { name: "waits for another server that is setting up the same new cache", begin: "BEGIN IMMEDIATE" }
]) {
  test(`opening ${name}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "db-open-concurrent-"));
    const sqlitePath = join(root, "source-cache.db");
    try {
      const first = new DatabaseSync(sqlitePath);
      first.exec("CREATE TABLE cache_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      first.close();

      await whileLocked(sqlitePath, begin, 200, () => {
        const { db, schemaVersion } = openDatabase({ sqlitePath }, silent);
        db.close();
        assert.equal(schemaVersion, LATEST_SCHEMA_VERSION);
      });

      const { db } = openDatabase({ sqlitePath }, silent);
      assert.equal((db.pragma("journal_mode") as Array<{ journal_mode: string }>)[0].journal_mode, "wal");
      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("opening an up-to-date cache does not wait for another server's write", async () => {
  const root = mkdtempSync(join(tmpdir(), "db-open-concurrent-"));
  const sqlitePath = join(root, "source-cache.db");
  try {
    openDatabase({ sqlitePath }, silent).db.close();
    let elapsedMs = Number.POSITIVE_INFINITY;
    await whileLocked(sqlitePath, "BEGIN IMMEDIATE", 1_500, () => {
      const startedAt = performance.now();
      openDatabase({ sqlitePath }, silent).db.close();
      elapsedMs = performance.now() - startedAt;
    });
    assert.ok(elapsedMs < 1_000, `opened in ${Math.round(elapsedMs)} ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a cache of a newer server is refused by its version while that server writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "db-open-concurrent-"));
  const sqlitePath = join(root, "source-cache.db");
  try {
    const { db } = openDatabase({ sqlitePath }, silent);
    db.prepare("UPDATE cache_meta SET value = ? WHERE key = 'schema_version'").run(String(LATEST_SCHEMA_VERSION + 1));
    db.close();
    let elapsedMs = Number.POSITIVE_INFINITY;
    await whileLocked(sqlitePath, "BEGIN IMMEDIATE", 1_500, () => {
      const startedAt = performance.now();
      assert.throws(() => openDatabase({ sqlitePath }, silent), { details: {
        reason: "schema_version_unsupported",
        schemaVersion: LATEST_SCHEMA_VERSION + 1,
        latestSchemaVersion: LATEST_SCHEMA_VERSION
      } });
      elapsedMs = performance.now() - startedAt;
    });
    assert.ok(elapsedMs < 1_000, `refused in ${Math.round(elapsedMs)} ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
