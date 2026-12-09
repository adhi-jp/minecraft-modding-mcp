/**
 * The 8.x search tools share the search service with source-search, so a
 * regular expression that exceeds its time budget fails their call too, with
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

/** `(\w+\s*)+\(` backtracks exponentially over a run of word characters that no `(` follows. */
const CATASTROPHIC_REGEX = "(\\w+\\s*)+\\(";
const WORD_RUN = "a".repeat(26);
const TEST_BUDGET_MS = 200;
const SLACK_MS = 2_000;

type ProblemReply = {
  isError?: boolean;
  structuredContent?: {
    error?: {
      code?: string;
      fieldErrors?: Array<{ path: string }>;
      hints?: string[];
      context?: Record<string, unknown>;
    };
  };
};

let artifactIdPromise: Promise<string> | undefined;
function slowArtifactId(): Promise<string> {
  artifactIdPromise ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), "search-regex-budget-wire-"));
    const jarPath = join(root, "slow-sources.jar");
    await createJar(jarPath, { "budget/Slow.java": `package budget;\n\nclass Slow {\n  // ${WORD_RUN}\n}\n` });
    const resolved = await callTool("resolve-artifact", {
      target: { kind: "jar", value: jarPath }
    }) as { isError?: boolean; structuredContent?: { result?: { artifactId?: string } } };
    assert.notEqual(resolved.isError, true);
    const artifactId = resolved.structuredContent?.result?.artifactId;
    assert.ok(artifactId, "resolve-artifact must return an artifactId");
    return artifactId;
  })();
  return artifactIdPromise;
}

function assertBudgetProblem(reply: ProblemReply, elapsedMs: number, label: string): void {
  assert.equal(reply.isError, true, `${label}: ${JSON.stringify(reply.structuredContent)}`);
  const error = reply.structuredContent?.error;
  assert.equal(error?.code, "ERR_INVALID_INPUT", label);
  assert.equal(error?.context?.reason, "regex-budget-exceeded", label);
  assert.equal(error?.context?.budgetMs, TEST_BUDGET_MS, label);
  assert.deepEqual(error?.fieldErrors?.map((entry) => entry.path), ["query"], label);
  assert.match(error?.hints?.join(" ") ?? "", /packagePrefix/, label);
  assert.ok(elapsedMs < TEST_BUDGET_MS + SLACK_MS, `${label}: stopped after ${elapsedMs.toFixed(0)} ms`);
}

test("search-class-source and inspect-minecraft search fail a regex that exceeds its time budget", async () => {
  const artifactId = await slowArtifactId();
  const saved = regexBudgetDefaults.totalMs;
  regexBudgetDefaults.totalMs = TEST_BUDGET_MS;
  try {
    let startedAt = performance.now();
    const direct = await callTool("search-class-source", {
      artifactId,
      query: CATASTROPHIC_REGEX,
      intent: "text",
      match: "regex"
    }) as ProblemReply;
    assertBudgetProblem(direct, performance.now() - startedAt, "search-class-source");

    startedAt = performance.now();
    const inspect = await callTool("inspect-minecraft", {
      task: "search",
      subject: {
        kind: "search",
        query: CATASTROPHIC_REGEX,
        intent: "text",
        match: "regex",
        artifact: { type: "resolved-id", artifactId }
      }
    }) as ProblemReply;
    assertBudgetProblem(inspect, performance.now() - startedAt, "inspect-minecraft search");
  } finally {
    regexBudgetDefaults.totalMs = saved;
  }
});
