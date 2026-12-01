/**
 * Counting a tool call does not open the cache database: the NBT tools and
 * cache-manage limited to file-backed kinds leave a database file they do not
 * need untouched, even one the server would back up and recreate on open.
 * `server-metrics` counts those calls and, while nothing has needed the
 * source service yet, answers without opening the database either.
 *
 * Fixture: a cache database file holding bytes that are not SQLite, which
 * opening it would rename to `source-cache.db.corrupted.<timestamp>` and
 * replace, and one cached download beside it. Each test file runs in its own
 * process, so nothing has opened the database before these calls.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import { startCatalogSession, type CatalogSession, type SessionFrame } from "./catalog-session.ts";

const root = mkdtempSync(join(tmpdir(), "catalog-metrics-no-db-"));
const cacheDir = join(root, "cache");
const sqlitePath = join(cacheDir, "source-cache.db");
process.env.MCP_CACHE_DIR = cacheDir;
process.env.MCP_SQLITE_PATH = sqlitePath;
process.env.MCP_FETCH_RETRIES = "0";

const NOT_SQLITE = "this is not a SQLite database file";
/** Compound "R" holding the int `answer` = 42. */
const PAYLOAD_BASE64 = Buffer.from("0a000152030006616e737765720000002a00", "hex").toString("base64");

type Envelope = { result?: Record<string, any>; error?: Record<string, any>; meta: Record<string, any> };

let session: CatalogSession;

before(async () => {
  mkdirSync(join(cacheDir, "downloads"), { recursive: true });
  writeFileSync(join(cacheDir, "downloads", "client-1.21.1.jar"), "jar-bytes");
  writeFileSync(sqlitePath, NOT_SQLITE);
  session = await startCatalogSession(CATALOG_TOOL_SPECS);
});

after(async () => {
  await session.close();
});

async function call(name: string, args: unknown): Promise<Envelope> {
  const frame: SessionFrame = await session.callTool(name, args);
  assert.equal(frame.error, undefined);
  return (frame.result as { structuredContent: Envelope }).structuredContent;
}

test("NBT, file-backed cache-manage and server-metrics calls leave the cache database unopened while the calls are counted", async () => {
  const decoded = await call("nbt-decode", { nbtBase64: PAYLOAD_BASE64 });
  assert.equal(decoded.error, undefined, JSON.stringify(decoded.error));
  const encoded = await call("nbt-encode", { typedJson: decoded.result!.typedJson });
  assert.equal(encoded.result?.nbtBase64, PAYLOAD_BASE64, JSON.stringify(encoded.error));
  const summary = await call("cache-manage", { action: "summary", cacheKinds: ["downloads"] });
  assert.equal(summary.result?.cache.entryCount, 1, JSON.stringify(summary.error));

  assert.equal(readFileSync(sqlitePath, "utf8"), NOT_SQLITE, "the database file is untouched");
  assert.deepEqual(readdirSync(cacheDir).filter((name) => name.startsWith("source-cache.db")), ["source-cache.db"], "no backup was made");

  const metrics = await call("server-metrics", {});
  assert.equal(metrics.error, undefined, JSON.stringify(metrics.error));
  const counts = metrics.result!.metrics.tool_call_counts;
  for (const tool of ["nbt-decode", "nbt-encode", "cache-manage"]) {
    assert.equal(counts[tool], 1, `${tool} was counted before the service existed: ${JSON.stringify(counts)}`);
  }

  // server-metrics reads the process-wide counters, not the source service.
  assert.equal(readFileSync(sqlitePath, "utf8"), NOT_SQLITE, "the database file is still untouched");
  assert.deepEqual(
    readdirSync(cacheDir).filter((name) => name.startsWith("source-cache.db")),
    ["source-cache.db"],
    "server-metrics made no backup and recreated nothing"
  );

  mkdirSync(join(cacheDir, "remapped"), { recursive: true });
  writeFileSync(join(cacheDir, "remapped", "example.jar"), "remap bytes");
  const deleted = await call("cache-manage", {
    action: "delete", cacheKinds: ["binary-remap"], selector: { artifactId: "example" }, apply: true
  });
  assert.equal(deleted.result?.cache.deletedEntries, 1, JSON.stringify(deleted.error));
  assert.equal(readFileSync(sqlitePath, "utf8"), NOT_SQLITE, "remap deletion left the unopened database untouched");
});
