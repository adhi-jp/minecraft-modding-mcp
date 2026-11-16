import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

import { ALIAS_ENTRY_TOOL_NAMES } from "../../src/tools/inventory.ts";

const here = dirname(fileURLToPath(import.meta.url));
const docPath = join(here, "..", "..", "docs", "tool-reference.md");

let cachedDoc: string | undefined;
async function loadDoc(): Promise<string> {
  if (!cachedDoc) {
    cachedDoc = await readFile(docPath, "utf8");
  }
  return cachedDoc;
}

test("tool-reference.md documents validate-mixin partial-success fields", async () => {
  const doc = await loadDoc();
  for (const field of [
    "targetOutcomes",
    "targetsDeferredBudget",
    "degradedReason"
  ]) {
    assert.ok(
      doc.includes(field),
      `tool-reference.md must mention validate-mixin field "${field}"`
    );
  }
});

test("tool-reference.md documents the new error codes", async () => {
  const doc = await loadDoc();
  for (const code of [
    "ERR_WORKER_RESTART",
    "ERR_MIXIN_PARSE_FAILED",
    "ERR_STAGE_BUDGET_PRE_PARSE",
    "ERR_WORKSPACE_VERSION_UNRESOLVED",
    "ERR_DEPENDENCY_VERSION_UNRESOLVED"
  ]) {
    assert.ok(doc.includes(code), `tool-reference.md must mention error code "${code}"`);
  }
});

test("tool-reference.md documents the workspace and dependency target shapes", async () => {
  const doc = await loadDoc();
  for (const token of [
    'kind: "workspace"',
    'kind: "dependency"',
    "provenance.workspaceResolution",
    "provenance.dependencyResolution"
  ]) {
    assert.ok(doc.includes(token), `tool-reference.md must mention "${token}"`);
  }
});

test("tool-reference.md documents inspect-minecraft workspace focus objects", async () => {
  const doc = await loadDoc();
  for (const token of [
    'focus: { kind: "class", className',
    'focus: { kind: "search", query',
    'focus: { kind: "file", filePath'
  ]) {
    assert.ok(doc.includes(token), `tool-reference.md must mention inspect focus shape "${token}"`);
  }
  assert.match(doc, /task="auto".*structured dispatch.*not a natural-language planner/is);
  assert.match(doc, /string `focus`.*ERR_INVALID_INPUT.*exampleCalls/is);
});

test("tool-reference.md documents meta.restart and meta.stageBudgetExhausted", async () => {
  const doc = await loadDoc();
  assert.ok(doc.includes("meta.restart"), "tool-reference.md must mention meta.restart");
  assert.ok(
    doc.includes("meta.stageBudgetExhausted"),
    "tool-reference.md must mention meta.stageBudgetExhausted"
  );
});

test("tool-reference.md documents the operational env toggles", async () => {
  const doc = await loadDoc();
  for (const toggle of [
    "MIXIN_STAGE_BUDGETS_OFF",
    "SUPERVISOR_STRUCTURED_RESTART_OFF",
    "MIXIN_STAGE_PROGRESS_OFF",
    "WORKSPACE_TARGET_OFF",
    "DEPENDENCY_TARGET_OFF",
    "WORKSPACE_FALLBACK_LEGACY",
    "MCP_DEPRECATED_TOOLS"
  ]) {
    assert.ok(doc.includes(toggle), `tool-reference.md must mention env toggle "${toggle}"`);
  }
});

/** One `## ` section of the document, heading included. */
function topSection(doc: string, heading: string): string {
  const start = doc.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `tool-reference.md has the section ${heading}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start + 1, end < 0 ? undefined : end);
}

test("tool-reference.md lists the tool catalog first and the deprecated 8.x tools under their own heading", async () => {
  const doc = await loadDoc();
  const topHeadings = doc.split("\n").filter((line) => line.startsWith("## "));
  assert.equal(topHeadings[0], "## Tool catalog", "the tool catalog is the first section");
  assert.equal(topHeadings[1], "## Deprecated 8.x tools", "the deprecated 8.x tools follow the tool catalog");

  const catalog = topSection(doc, "## Tool catalog");
  const catalogSubsections = catalog.split("\n").filter((line) => line.startsWith("### "));
  assert.equal(catalogSubsections.at(-1), "### Migration from 8.x", "the tool catalog ends with the migration table");

  const deprecated = topSection(doc, "## Deprecated 8.x tools");
  assert.match(deprecated, /deprecated aliases, removed in 10\.0\.0 at the earliest/);
  assert.match(deprecated, /still accepts its 8\.x inputs/);
  assert.match(deprecated, /only with `MCP_DEPRECATED_TOOLS=on`/);
  assert.doesNotMatch(doc, /`MCP_DEPRECATED_TOOLS=off` (leaves|to leave)/, "leaving the aliases out takes no setting");
  for (const heading of [
    "### Which Tool for Which Question",
    "### Essential Conventions",
    "### Inspection response controls",
    "### inspect-minecraft workspace focus",
    "### Workspace and dependency target shapes",
    "### Common Pitfalls",
    "### verify-mixin-target",
    "### Batch lookup contract",
    "### Migration Notes"
  ]) {
    assert.ok(deprecated.split("\n").includes(heading), `"${heading}" is a section of the deprecated 8.x tools`);
  }
  // The deprecated 8.x tools are never recommended as the starting point.
  assert.doesNotMatch(doc, /Start with the top-level workflow tools/);
  for (const name of ALIAS_ENTRY_TOOL_NAMES) {
    assert.ok(!doc.includes(`Start with \`${name}\``), `tool-reference.md must not recommend starting with ${name}`);
  }
});

test("tool-reference.md documents the batch lookup contract of the deprecated batch tools", async () => {
  const doc = await loadDoc();
  const deprecated = topSection(doc, "## Deprecated 8.x tools").split("\n");
  for (const heading of [
    "### Batch lookup contract",
    "#### batch-class-source",
    "#### batch-class-members",
    "#### batch-symbol-exists",
    "#### batch-mappings"
  ]) {
    assert.ok(deprecated.includes(heading), `the deprecated 8.x tools section has "${heading}"`);
  }
  for (const token of ["ERR_BATCH_ABORTED", "failFast", "sharedArtifactId"]) {
    assert.ok(doc.includes(token), `tool-reference.md must mention batch-contract token "${token}"`);
  }
});

test("tool-reference.md documents the suggestedCall schema gate and exampleCalls fallback", async () => {
  const doc = await loadDoc();
  for (const token of [
    "schema validation gate",
    "exampleCalls",
    "suggested call payload failed schema validation; using fallback examples",
    "byte-identical"
  ]) {
    assert.ok(doc.includes(token), `tool-reference.md must mention suggestedCall gate token "${token}"`);
  }
});

test("tool-reference.md documents the validate-project per-task probe keys", async () => {
  const doc = await loadDoc();
  for (const probe of [
    "tasks",
    "workspace.detected",
    "gradle.readable",
    "loom.cache.found",
    "minecraft.artifact.resolved",
    "mixins.validated",
    "accessWideners.validated",
    "accessTransformers.validated"
  ]) {
    assert.ok(doc.includes(probe), `tool-reference.md must mention validate-project tasks key "${probe}"`);
  }
});

test("tool-reference.md documents the get-class-members status enum", async () => {
  const doc = await loadDoc();
  for (const value of ["\"ok\"", "\"members_unavailable\"", "\"partial\"", "unavailableReason", "MEMBERS_STATUS_LEGACY"]) {
    assert.ok(doc.includes(value), `tool-reference.md must mention get-class-members status token "${value}"`);
  }
});

test("tool-reference.md uses the real compare-minecraft class-diff task name", async () => {
  const doc = await loadDoc();
  // The schema enum is class-diff, not class.
  assert.ok(doc.includes('task="class-diff"'), 'tool-reference.md must reference task="class-diff"');
  assert.doesNotMatch(
    doc,
    /task="class"/,
    'tool-reference.md must not present the invalid task="class" (the enum value is "class-diff")'
  );
});

test("tool-reference.md batch-class-members status mirrors the real enum, not available/unavailable", async () => {
  const doc = await loadDoc();
  // Batch members mirror get-class-members status: ok | members_unavailable | partial.
  assert.doesNotMatch(
    doc,
    /"available"\s*\/\s*"unavailable"/,
    'batch-class-members must not claim "available"/"unavailable" status values'
  );
});

test("tool-reference.md tells callers to inspect analyze-mod metadata via detail=\"standard\"", async () => {
  const doc = await loadDoc();
  // The metadata block is surfaced by detail="standard", not include:["metadata"].
  assert.doesNotMatch(
    doc,
    /include:\s*\[\s*"metadata"\s*\]/,
    'analyze-mod metadata is not an include group; use detail="standard"'
  );
});

test("tool-reference.md documents the verify-mixin-target tool and accessorAdvice", async () => {
  const doc = await loadDoc();
  for (const token of [
    "verify-mixin-target",
    "accessorAdvice",
    "@Inject-only",
    "@Accessor",
    "@Invoker"
  ]) {
    assert.ok(doc.includes(token), `tool-reference.md must mention verify-mixin-target token "${token}"`);
  }
});

test("tool-reference.md preserves migration guidance for removed legacy tokens", async () => {
  const doc = await loadDoc();
  // Anchor on the removal context, not on the bare substring. If `official`
  // or `targetKind` is ever re-introduced as an active token (without the
  // removal phrase nearby), this test fails.
  assert.match(
    doc,
    /(removed|rejects?|fail|deprecated|legacy)[^\n]{0,120}`?official`?|`?official`?[^\n]{0,120}(removed|rejected?|fail|deprecat|legacy)/i,
    "tool-reference.md must keep the `official` migration note tied to a removal phrase"
  );
  assert.match(
    doc,
    /(removed|replace|migrat|deprecat|rename)[^\n]{0,120}`?targetKind`?|`?targetKind`?[^\n]{0,120}(removed|replace|migrat|deprecat|rename)/i,
    "tool-reference.md must keep the `targetKind` migration note tied to a removal/rename phrase"
  );
});
