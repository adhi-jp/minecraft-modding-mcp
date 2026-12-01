import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import type { RuntimeMetricSnapshot } from "../../src/observability.ts";
import { recordRemappedJarBytes } from "../../src/source/cache-metrics.ts";
import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { createJar } from "../helpers/zip.ts";
import { startCatalogSession, type CatalogSession } from "./catalog-session.ts";

const root = mkdtempSync(join(tmpdir(), "cache-deletion-accounting-"));
const cacheDir = join(root, "cache");
process.env.MCP_CACHE_DIR = cacheDir;
process.env.MCP_SQLITE_PATH = join(cacheDir, "source-cache.db");
process.env.MCP_MAX_ARTIFACTS = "2";

let session: CatalogSession;
before(async () => { session = await startCatalogSession(CATALOG_TOOL_SPECS); });
after(async () => {
  await session.close();
  const { sourceService } = await import("../../src/index.ts");
  sourceService.db.close();
  rmSync(root, { recursive: true, force: true });
});

async function call<T>(name: string, input: unknown): Promise<T> {
  const frame = await session.callTool(name, input);
  assert.equal(frame.error, undefined);
  const envelope = (frame.result as { structuredContent: { result: T; error?: unknown } }).structuredContent;
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error));
  return envelope.result;
}

async function memberArtifact(name: string): Promise<{ artifactId: string; jarPath: string; bytes: number }> {
  const jarPath = join(root, `${name}.jar`);
  await createJar(jarPath, {
    "demo/Probe.class": buildClassFile({
      internalName: "demo/Probe",
      methods: [{ name: "probe", descriptor: "()V", accessFlags: 1 }]
    })
  });
  const result = await call<{ artifact: { artifactId: string }; items: Array<{ status: string }> }>("member-list", {
    target: { kind: "jar", jarPath }, classes: ["demo.Probe"]
  });
  assert.equal(result.items[0]?.status, "ok");
  return { artifactId: result.artifact.artifactId, jarPath, bytes: statSync(jarPath).size };
}

async function deleteArtifact(artifactId: string) {
  return call<{ cache: { deletedEntries: number; deletedBytes: number } }>("cache-manage", {
    action: "delete", apply: true, cacheKinds: ["artifact-index"], selector: { artifactId }
  });
}

async function metrics(): Promise<RuntimeMetricSnapshot> {
  return (await call<{ metrics: RuntimeMetricSnapshot }>("server-metrics", {})).metrics;
}

test("deleting the newest artifact with cache-manage frees its LRU slot before the next registration", async (t) => {
  const oldest = await memberArtifact("keep-oldest");
  const newest = await memberArtifact("delete-newest");
  t.after(async () => {
    await deleteArtifact(oldest.artifactId);
    await deleteArtifact(newest.artifactId);
  });
  const deleted = await deleteArtifact(newest.artifactId);
  assert.equal(deleted.cache.deletedEntries, 1);
  assert.equal(deleted.cache.deletedBytes, newest.bytes);

  const next = await memberArtifact("next");
  t.after(async () => { await deleteArtifact(next.artifactId); });
  const state = await metrics();
  assert.equal(state.cache_entries, 2);
  assert.equal(state.cache_total_content_bytes, oldest.bytes + next.bytes);
  assert.deepEqual(state.cache_artifact_bytes_lru.map((entry) => entry.artifact_id), [oldest.artifactId, next.artifactId]);
});

test("deleting a binary remap releases its bytes while leaving the artifact in the LRU", async (t) => {
  const artifact = await memberArtifact("binary-remap-delete");
  t.after(async () => { await deleteArtifact(artifact.artifactId); });
  const { sourceService } = await import("../../src/index.ts");
  const remappedPath = join(cacheDir, "remapped", `${artifact.artifactId}.jar`);
  mkdirSync(join(cacheDir, "remapped"), { recursive: true });
  copyFileSync(artifact.jarPath, remappedPath);
  recordRemappedJarBytes(sourceService, artifact.artifactId, artifact.bytes);
  const beforeDelete = await metrics();

  const deleted = await call<{ cache: { deletedEntries: number; deletedBytes: number } }>("cache-manage", {
    action: "delete", apply: true, cacheKinds: ["binary-remap"], selector: { artifactId: artifact.artifactId }
  });
  assert.equal(deleted.cache.deletedEntries, 1);
  assert.equal(deleted.cache.deletedBytes, artifact.bytes);
  assert.equal(existsSync(remappedPath), false);
  const afterDelete = await metrics();
  assert.equal(afterDelete.cache_entries, beforeDelete.cache_entries);
  assert.equal(afterDelete.cache_total_content_bytes, beforeDelete.cache_total_content_bytes - artifact.bytes);
  assert.ok(afterDelete.cache_artifact_bytes_lru.some((entry) => entry.artifact_id === artifact.artifactId));
});
