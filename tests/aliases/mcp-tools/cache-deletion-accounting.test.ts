import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { RuntimeMetricSnapshot } from "../../../src/observability.ts";
import { callTool } from "../../helpers/mcp-tools-harness.ts";
import { createJar } from "../../helpers/zip.ts";

async function resultOf<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const response = await callTool(name, args) as { structuredContent: { result: T; error?: unknown } };
  assert.equal(response.structuredContent.error, undefined, JSON.stringify(response.structuredContent.error));
  return response.structuredContent.result;
}

test("manage-cache deletion updates the running server's artifact count and bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "manage-cache-metrics-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jarPath = join(root, "demo-sources.jar");
  await createJar(jarPath, { "demo/Probe.java": "package demo; public class Probe {}" });
  const { artifactId } = await resultOf<{ artifactId: string }>("resolve-artifact", {
    target: { kind: "jar", value: jarPath }
  });
  const before = await resultOf<RuntimeMetricSnapshot>("get-runtime-metrics", {});
  const { summary } = await resultOf<{ summary: { counts: { deletedEntries: number; deletedBytes: number } } }>(
    "manage-cache", { action: "delete", executionMode: "apply", cacheKinds: ["artifact-index"], selector: { artifactId } }
  );
  const after = await resultOf<RuntimeMetricSnapshot>("get-runtime-metrics", {});
  assert.equal(summary.counts.deletedEntries, 1);
  assert.ok(summary.counts.deletedBytes > 0);
  assert.equal(after.cache_entries, before.cache_entries - 1);
  assert.equal(after.cache_total_content_bytes, before.cache_total_content_bytes - summary.counts.deletedBytes);
  assert.ok(after.cache_artifact_bytes_lru.every((entry) => entry.artifact_id !== artifactId));
});

test("manage-cache rejects a root selector before previewing a whole-cache deletion", async () => {
  for (const action of ["delete", "prune"]) {
    const response = await callTool("manage-cache", { action, selector: { jarPath: "/" } }) as {
      structuredContent: { error?: { code: string } }
    };
    assert.equal(response.structuredContent?.error?.code, "ERR_INVALID_INPUT");
  }
});
