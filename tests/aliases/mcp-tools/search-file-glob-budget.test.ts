/**
 * search-class-source shares the search service with source-search, so a
 * fileGlob whose path tests exceed their time budget fails its call too, with
 * the reason, the budget and the recovery hint in the problem details.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { regexBudgetDefaults } from "../../../src/regex-budget.ts";
import { callTool } from "../../helpers/mcp-tools-harness.ts";
import { createJar } from "../../helpers/zip.ts";

/**
 * Sixteen `**\/` before a file name: `Match.java` at the root matches at once,
 * and every path of ten directories that does not end in that name makes the
 * compiled glob backtrack for about a tenth of a second.
 */
const BACKTRACKING_GLOB = `${"**/".repeat(16)}Match.java`;
const TEST_BUDGET_MS = 200;
const SLACK_MS = 2_000;

type Reply = {
  isError?: boolean;
  structuredContent?: {
    result?: { hits?: Array<{ filePath: string }> };
    error?: {
      code?: string;
      fieldErrors?: Array<{ path: string }>;
      hints?: string[];
      context?: Record<string, unknown>;
    };
  };
};

async function resolveFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "search-glob-budget-wire-"));
  const jarPath = join(root, "glob-sources.jar");
  const entries: Record<string, string> = { "Match.java": "class Match {\n  int globneedle;\n}\n" };
  for (let index = 0; index < 12; index += 1) {
    entries[`${"s/".repeat(10)}Slow${index}.java`] = `package s;\n\nclass Slow${index} {\n  int globneedle;\n}\n`;
  }
  await createJar(jarPath, entries);
  const resolved = await callTool("resolve-artifact", {
    target: { kind: "jar", value: jarPath }
  }) as { isError?: boolean; structuredContent?: { result?: { artifactId?: string } } };
  assert.notEqual(resolved.isError, true);
  const artifactId = resolved.structuredContent?.result?.artifactId;
  assert.ok(artifactId, "resolve-artifact must return an artifactId");
  return artifactId;
}

test("search-class-source fails a fileGlob that exceeds its time budget", async () => {
  const artifactId = await resolveFixture();
  // Positive control: a two-wildcard glob selects the root file.
  const control = await callTool("search-class-source", {
    artifactId,
    query: "globneedle",
    intent: "text",
    fileGlob: "**/**/Match.java"
  }) as Reply;
  assert.deepEqual(control.structuredContent?.result?.hits?.map((hit) => hit.filePath), ["Match.java"]);

  const saved = regexBudgetDefaults.totalMs;
  regexBudgetDefaults.totalMs = TEST_BUDGET_MS;
  try {
    const startedAt = performance.now();
    const reply = await callTool("search-class-source", {
      artifactId,
      query: "globneedle",
      intent: "text",
      fileGlob: BACKTRACKING_GLOB
    }) as Reply;
    const elapsedMs = performance.now() - startedAt;
    assert.equal(reply.isError, true, JSON.stringify(reply.structuredContent));
    const error = reply.structuredContent?.error;
    assert.equal(error?.code, "ERR_INVALID_INPUT");
    assert.equal(error?.context?.reason, "file-glob-budget-exceeded");
    assert.equal(error?.context?.budgetMs, TEST_BUDGET_MS);
    assert.deepEqual(error?.fieldErrors?.map((entry) => entry.path), ["fileGlob"]);
    assert.match(error?.hints?.join(" ") ?? "", /fewer wildcards/);
    assert.ok(elapsedMs < TEST_BUDGET_MS + SLACK_MS, `stopped after ${elapsedMs.toFixed(0)} ms`);
  } finally {
    regexBudgetDefaults.totalMs = saved;
  }
});
