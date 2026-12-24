import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import { redactToolArgs } from "../../src/stdio-supervisor.ts";
import {
  ALIAS_REMOVAL_VERSION,
  ALIAS_TOOL_INVENTORY,
  CATALOG_TOOL_NAMES,
  aliasDeprecation
} from "../../src/tools/inventory.ts";
import { createVersionServiceStub, writeFabricLoomTinyCache } from "../helpers/mapping-service-fixtures.ts";
import {
  MODERN_META,
  legacyHandshake,
  startInProcessSession,
  type Frame,
  type InProcessSession
} from "../stdio/inprocess-era-serve.ts";
import { expectedDeprecation } from "./deprecation.ts";

/**
 * Every alias reply carries `meta.deprecated`: the catalog tools that
 * replace the alias — only the task's tool when a multiplexed alias is
 * called with one of its tasks — and the removal release, in the JSON text
 * and in `structuredContent` alike, on success and on error, while the rest
 * of the 8.x reply is unchanged.
 */

const root = mkdtempSync(join(tmpdir(), "alias-replies-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");
process.env.MCP_DEPRECATED_TOOLS = "on";

test("aliasDeprecation names an alias's replacements and the removal release, and nothing for other names", () => {
  assert.equal(ALIAS_REMOVAL_VERSION, "10.0.0");
  for (const entry of ALIAS_TOOL_INVENTORY) {
    assert.deepEqual(aliasDeprecation(entry.name), { replacedBy: [...entry.replacedBy], removeIn: "10.0.0" }, entry.name);
  }
  for (const name of [...CATALOG_TOOL_NAMES, "no-such-tool", undefined]) {
    assert.equal(aliasDeprecation(name), undefined, String(name));
  }
});

test("aliasDeprecation narrows a multiplexed alias to the tool of a known task and keeps the full list otherwise", () => {
  assert.deepEqual(aliasDeprecation("analyze-symbol", { task: "exact-map" }), { replacedBy: ["symbol-map"], removeIn: "10.0.0" });
  assert.deepEqual(aliasDeprecation("inspect-minecraft", { task: "class-overview", subject: {} }), {
    replacedBy: ["class-find"],
    removeIn: "10.0.0"
  });
  const multiplexed = ALIAS_TOOL_INVENTORY.filter((entry) => entry.tasks !== undefined);
  assert.equal(multiplexed.length, 5, "the five multiplexed tools");
  for (const entry of multiplexed) {
    for (const [task, tool] of Object.entries(entry.tasks!)) {
      assert.deepEqual(aliasDeprecation(entry.name, { task }), { replacedBy: [tool], removeIn: "10.0.0" }, `${entry.name} ${task}`);
      assert.deepEqual(aliasDeprecation(entry.name, { task }), expectedDeprecation(entry.name, { task }));
    }
    const full = { replacedBy: [...entry.replacedBy], removeIn: "10.0.0" };
    for (const args of [{ task: "auto" }, { task: "constructor" }, { task: "__proto__" }, { task: 3 }, {}, null, [], "versions", undefined]) {
      assert.deepEqual(aliasDeprecation(entry.name, args), full, `${entry.name} with ${JSON.stringify(args)}`);
    }
  }
  assert.deepEqual(aliasDeprecation("list-versions", { task: "versions" }), { replacedBy: ["version-list"], removeIn: "10.0.0" });
});

test("aliasDeprecation reads the task only as an own property of the arguments", () => {
  const full = expectedDeprecation("validate-project");
  assert.equal(full.replacedBy.length, 3);
  const wire = JSON.parse('{"__proto__":{"task":"mixin"},"projectPath":"/workspace/example-mod"}') as Record<string, unknown>;
  // The supervisor's redacted copy assigns the `__proto__` key, which makes
  // `{ task: "mixin" }` the copy's prototype; the handler sees the parsed
  // object, where `__proto__` is an own key. Both name every replacement.
  const redacted = redactToolArgs(wire).args;
  assert.equal((redacted as { task?: unknown }).task, "mixin", "the redacted copy inherits task");
  for (const args of [wire, redacted, Object.create({ task: "mixin" })]) {
    assert.deepEqual(aliasDeprecation("validate-project", args), full);
  }
  assert.deepEqual(aliasDeprecation("validate-project", { task: "mixin" }), { replacedBy: ["mixin-validate"], removeIn: "10.0.0" });
});

test("aliasDeprecation returns a fresh list each time", () => {
  const first = aliasDeprecation("get-class-source")!;
  first.replacedBy.push("mutated");
  assert.deepEqual(aliasDeprecation("get-class-source")!.replacedBy, ["source-read", "source-export"]);
});

let legacy: InProcessSession;
let modern: InProcessSession;
let nextId = 0;

before(async () => {
  legacy = await startInProcessSession();
  await legacyHandshake(legacy, "2025-06-18", "alias-replies-init");
  modern = await startInProcessSession();
});

after(async () => {
  await legacy?.close();
  await modern?.close();
});

type Envelope = { result?: unknown; error?: { code?: string }; meta: Record<string, unknown> & { tool?: string } };

async function call(era: "legacy" | "modern", name: string, args: Record<string, unknown>): Promise<{ frame: Frame; envelope: Envelope }> {
  nextId += 1;
  const session = era === "legacy" ? legacy : modern;
  const frame = await session.request({
    jsonrpc: "2.0",
    id: `alias-replies-${nextId}`,
    method: "tools/call",
    params: era === "legacy" ? { name, arguments: args } : { _meta: MODERN_META, name, arguments: args }
  });
  assert.equal(frame.error, undefined, `${name}: a tool result, not a protocol error`);
  const result = frame.result as { content: Array<{ type: string; text: string }>; structuredContent: Envelope };
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0]!.text, JSON.stringify(result.structuredContent), `${name}: the text is the structured reply`);
  return { frame, envelope: result.structuredContent };
}

test("a successful alias reply keeps its 8.x envelope and adds meta.deprecated in both eras", async () => {
  for (const era of ["legacy", "modern"] as const) {
    const { frame, envelope } = await call(era, "get-runtime-metrics", {});
    assert.equal(frame.result?.isError, undefined, `${era}: success`);
    assert.ok(envelope.result, `${era}: result`);
    assert.equal(envelope.meta.tool, "get-runtime-metrics", `${era}: the 8.x meta is kept`);
    assert.equal(typeof envelope.meta.requestId, "string");
    assert.deepEqual(envelope.meta.deprecated, { replacedBy: ["server-metrics"], removeIn: "10.0.0" });
  }
});

test("8.x symbol aliases retain file-only misses, unrelated candidates and unannotated matrix rows", async t => {
  const { sourceService } = await import("../../src/index.ts");
  const version = "1.21.10";
  await writeFabricLoomTinyCache(root, [
    "tiny\t2\t0\tofficial\tintermediary\tnamed",
    "c\ta/C\ti/Child\ty/Child",
    "\tm\t(I)V\tx\tmethod_1",
    "c\ta/B\ti/Base\ty/Base",
    "\tm\t(I)V\tx\tmethod_1\trun",
    "c\ta/D\ti/Other\ty/Other",
    "\tm\t(J)V\tx\tmethod_2\tother"
  ].join("\n"), version);
  t.mock.method(sourceService.versionService, "resolveVersionMappings", createVersionServiceStub().resolveVersionMappings);
  const jar = t.mock.method(sourceService.versionService, "resolveVersionJar", async () => { throw new Error("unexpected read"); });
  t.mock.method(sourceService.workspaceMappingService, "detectCompileMapping", async () => ({
    resolved: true, mappingApplied: "yarn", evidence: [], warnings: []
  }));
  const common = { version, gradleUserHome: root, sourceMapping: "obfuscated" };
  const method = { owner: "a.C", name: "x", descriptor: "(I)V" };
  const invoke = async (tool: string, args: Record<string, unknown>) => {
    const { envelope } = await call("legacy", tool, args);
    assert.equal(envelope.error, undefined);
    return envelope as { result: Record<string, any>; meta: Record<string, any> };
  };
  const exact = await invoke("resolve-method-mapping-exact", { ...common, ...method, targetMapping: "yarn" });
  const workspace = await invoke("resolve-workspace-symbol", { ...common, ...method, projectPath: root, kind: "method" });
  const analysis = await invoke("analyze-symbol", {
    ...common, targetMapping: "yarn", task: "exact-map", subject: { kind: "method", ...method }
  });
  for (const reply of [exact, workspace]) {
    assert.equal(reply.result.status, "not_found");
    assert.equal(reply.result.candidateCount, 2);
    assert.deepEqual(reply.result.candidates.map(c => c.symbol), ["y.Base.run(I)V", "y.Other.other(J)V"]);
  }
  assert.equal(analysis.result.summary.status, "not_found");
  assert.deepEqual(analysis.result.summary.counts, { candidates: 2 });
  assert.deepEqual(analysis.meta.warnings, exact.meta.warnings);
  assert.deepEqual(workspace.meta.warnings, exact.meta.warnings);
  assert.ok(exact.meta.warnings.some(w => w.includes("use find-mapping")));
  const matrix = await invoke("get-class-api-matrix", {
    version, gradleUserHome: root, className: "a.C", classNameMapping: "obfuscated", includeKinds: "method"
  });
  assert.deepEqual(matrix.result.rows, [{
    kind: "method", descriptor: "(I)V", completeness: false,
    obfuscated: { symbol: "a.C.x(I)V", owner: "a.C", name: "x", descriptor: "(I)V" },
    intermediary: { symbol: "i.Child.method_1(I)V", owner: "i.Child", name: "method_1", descriptor: "(I)V" }
  }]);
  assert.deepEqual(matrix.meta.warnings, ['Minecraft version "1.21.10" does not expose client mappings URL.']);
  assert.equal(matrix.meta.nextActions, undefined);
  assert.equal(jar.mock.callCount(), 0);
});

test("an alias error reply adds meta.deprecated, narrowed to the task's tool when the call names a known task", async () => {
  const exists = await call("legacy", "analyze-symbol", { task: "exists" });
  assert.equal(exists.frame.result?.isError, true);
  assert.equal(exists.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.deepEqual(exists.envelope.meta.deprecated, { replacedBy: ["symbol-check"], removeIn: "10.0.0" });

  const unknownTask = await call("legacy", "inspect-minecraft", { task: "no-such-task" });
  assert.equal(unknownTask.frame.result?.isError, true);
  assert.equal(unknownTask.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.deepEqual(unknownTask.envelope.meta.deprecated, expectedDeprecation("inspect-minecraft"));
  assert.equal((unknownTask.envelope.meta.deprecated as { replacedBy: string[] }).replacedBy.length, 8);
});

test("a resource error keeps the 8.x suggestions of the shared services while the aliases are served", async () => {
  const uri = "mc://artifact/0123456789abcdef";
  const frame = await legacy.request({ jsonrpc: "2.0", id: "alias-replies-resource-error", method: "resources/read", params: { uri } });
  assert.deepEqual(frame.result?.contents, [
    {
      uri,
      mimeType: "application/json",
      text: JSON.stringify({
        error: {
          type: "https://minecraft-modding-mcp.dev/problems/resource",
          title: "Resource read failed",
          detail: "Artifact not found. Resolve context first.",
          status: 404,
          code: "ERR_SOURCE_NOT_FOUND",
          instance: uri,
          retryClass: "permanent",
          issueOrigin: "code_issue",
          hints: ["Use resolve-artifact to resolve a source artifact first."],
          suggestedCall: { tool: "resolve-artifact", params: { target: { kind: "version", value: "latest" } } },
          context: { artifactId: "0123456789abcdef" }
        },
        meta: { uri }
      })
    }
  ]);
});

test("the mapping resource templates keep recommending the 8.x find-mapping tool while the aliases are served", async () => {
  const frame = await legacy.request({ jsonrpc: "2.0", id: "alias-replies-templates", method: "resources/templates/list", params: {} });
  const templates = frame.result?.resourceTemplates as Array<{ name: string; description?: string }>;
  const description = (name: string) => templates.find((template) => template.name === name)?.description;
  assert.equal(
    description("find-mapping"),
    "Look up a CLASS mapping between two naming namespaces. This URI carries no owner, so field/method lookups (which need an owner) must use the find-member-mapping resource or the find-mapping tool."
  );
  assert.equal(
    description("find-member-mapping"),
    "Look up a FIELD or METHOD mapping between two naming namespaces, including the owner class the member belongs to (required for member lookups). For exact method overload resolution, use the find-mapping tool with a descriptor."
  );
});
