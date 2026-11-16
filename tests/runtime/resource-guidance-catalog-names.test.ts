import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import type { McpServer } from "@modelcontextprotocol/server";

import { objectResource } from "../../src/mcp-helpers.ts";
import { ALIAS_TOOL_NAMES } from "../../src/tools/inventory.ts";
import { seedIndexedArtifact } from "../helpers/seed-artifact.ts";
import { legacyHandshake, startInProcessSession, type InProcessSession } from "../stdio/inprocess-era-serve.ts";

/**
 * The resource templates and successful structured resource reads of a
 * server that does not serve the 8.x aliases (the default:
 * `MCP_DEPRECATED_TOOLS` unset) name no 8.x tool. The template descriptions
 * point member lookups at `symbol-map`, and the guidance the shared services
 * write into a result for 8.x callers (warnings, a suggested follow-up call)
 * names the catalog tool, while the data of the result stays as the service
 * returned it. With the aliases served, the same reads are unchanged. The
 * server reads the switch when it loads, so the variable is removed here
 * before the first import of the server module; the served-aliases reads go
 * through registerResources with the switch passed explicitly.
 */

delete process.env.MCP_DEPRECATED_TOOLS;
const root = mkdtempSync(join(tmpdir(), "resource-guidance-catalog-names-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");
process.env.MCP_FETCH_RETRIES = "0";
process.env.MCP_FETCH_TIMEOUT_MS = "1000";

const DECOMPILED_ARTIFACT = "decompiled-guidance";
const DECOMPILED_CLASS = "com.example.Foo";
const DECOMPILED_URI = `mc://source-json/${DECOMPILED_ARTIFACT}/${DECOMPILED_CLASS}`;

let session: InProcessSession;
let nextId = 0;

before(async () => {
  const { sourceService } = await import("../../src/index.ts");
  seedIndexedArtifact(sourceService, {
    artifactId: DECOMPILED_ARTIFACT,
    origin: "decompiled",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    qualityFlags: ["decompiled"],
    isDecompiled: true,
    files: [
      {
        filePath: "com/example/Foo.java",
        content: ["package com.example;", "public class Foo {", "  public void bar() {}", "}"].join("\n")
      }
    ],
    symbols: [
      { filePath: "com/example/Foo.java", symbolKind: "class", symbolName: "Foo", qualifiedName: DECOMPILED_CLASS, line: 2 }
    ]
  });
  session = await startInProcessSession();
  await legacyHandshake(session, "2025-06-18", "resource-guidance-init");
});

after(async () => {
  await session?.close();
});

/** Every 8.x tool name that appears as a whole name in `text`. */
function aliasNamesIn(text: string): string[] {
  return [...ALIAS_TOOL_NAMES].filter((name) => new RegExp(`(?<![A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`).test(text));
}

async function request(method: string, params: Record<string, unknown>) {
  nextId += 1;
  const frame = await session.request({ jsonrpc: "2.0", id: `resource-guidance-${nextId}`, method, params });
  assert.equal(frame.error, undefined, `${method} succeeds`);
  return frame.result!;
}

/** The handlers registerResources installs over `sourceService`, with the alias switch given. */
async function capturedResources(sourceService: unknown, deprecatedToolsEnabled: boolean) {
  const { registerResources } = await import("../../src/resources.ts");
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  const server = {
    registerResource(name: string, _target: unknown, _metadata: unknown, handler: (...args: any[]) => Promise<any>) {
      handlers.set(name, handler);
    }
  } as unknown as McpServer;
  registerResources(server, sourceService as never, { deprecatedToolsEnabled });
  return handlers;
}

test("the resource template descriptions name no 8.x tool and point member lookups at symbol-map", async () => {
  const templates = (await request("resources/templates/list", {})).resourceTemplates as Array<Record<string, unknown>>;
  for (const { name, ...rest } of templates) {
    assert.deepEqual(aliasNamesIn(JSON.stringify(rest)), [], `${String(name)} names no 8.x tool`);
  }
  const description = (name: string) => String(templates.find((template) => template.name === name)?.description);
  assert.match(description("find-mapping"), /find-member-mapping resource or the symbol-map tool/);
  assert.match(description("find-member-mapping"), /symbol-map tool/);
});

test("a decompiled class read through mc://source-json names member-list where the service names get-class-members", async () => {
  const { sourceService } = await import("../../src/index.ts");
  const read = (await request("resources/read", { uri: DECOMPILED_URI })) as { contents: Array<{ text: string }> };
  const catalog = JSON.parse(read.contents[0]!.text).result as Record<string, unknown> & { warnings: string[] };
  assert.ok(
    catalog.warnings.some((warning) => warning.includes("Confirm signatures with member-list (bytecode-derived)")),
    "the decompiled-source warning names member-list"
  );
  assert.deepEqual(aliasNamesIn(JSON.stringify(catalog.warnings)), [], "no warning names an 8.x tool");

  const served = await (await capturedResources(sourceService, true)).get("class-source-json")!(
    new URL(DECOMPILED_URI),
    { artifactId: DECOMPILED_ARTIFACT, className: DECOMPILED_CLASS }
  );
  const direct = await sourceService.getClassSource({ artifactId: DECOMPILED_ARTIFACT, className: DECOMPILED_CLASS, mode: "full" });
  assert.equal(
    served.contents[0].text,
    objectResource(DECOMPILED_URI, direct as unknown as Record<string, unknown>).contents[0]!.text,
    "with the aliases served the result is the service's, unchanged"
  );
  const aliasResult = JSON.parse(served.contents[0].text).result as Record<string, unknown> & { warnings: string[] };
  assert.ok(aliasResult.warnings.some((warning) => warning.includes("get-class-members")));

  const { warnings: _catalogWarnings, ...catalogData } = catalog;
  const { warnings: _aliasWarnings, ...aliasData } = aliasResult;
  assert.deepEqual(catalogData, aliasData, "the data of the result is the same in both modes");
  assert.equal(catalog.warnings.length, aliasResult.warnings.length);
});

const MEMBERS_URI = "mc://artifact/members-guidance/members/a.B";

function membersOutput(suggestedCall: Record<string, unknown>) {
  return {
    className: "a.B",
    members: { constructors: [], fields: [], methods: [] },
    counts: { constructors: 0, fields: 0, methods: 0, total: 0 },
    truncated: false,
    artifactId: "members-guidance",
    warnings: [
      "Bytecode member enumeration returned zero; populated decompiledFallback from decompiled source. " +
        "Descriptors and access modifiers are unavailable — use get-class-source for full details."
    ],
    status: "members_unavailable",
    unavailableReason: 'binary extraction failed for "a.B".',
    suggestedCall
  };
}

async function readMembers(output: Record<string, unknown>, deprecatedToolsEnabled: boolean) {
  const handlers = await capturedResources({ getClassMembers: async () => output }, deprecatedToolsEnabled);
  const result = await handlers.get("class-members")!(new URL(MEMBERS_URI), {
    artifactId: "members-guidance",
    className: "a.B"
  });
  return result.contents[0].text as string;
}

test("a class-members result carries its warning and its suggested call in catalog form", async () => {
  const output = membersOutput({
    tool: "get-class-source",
    params: { target: { kind: "artifact", artifactId: "members-guidance" }, className: "a.B", mode: "snippet", mapping: "obfuscated" }
  });
  const text = await readMembers(output, false);
  assert.deepEqual(aliasNamesIn(text), [], "no 8.x tool is named");
  const result = JSON.parse(text).result as Record<string, unknown>;
  assert.deepEqual(result.warnings, [
    "Bytecode member enumeration returned zero; populated decompiledFallback from decompiled source. " +
      "Descriptors and access modifiers are unavailable — use source-read for full details."
  ]);
  assert.deepEqual(result.suggestedCall, {
    tool: "source-read",
    params: { target: { kind: "artifact", artifactId: "members-guidance" }, classes: ["a.B"], mode: "snippet", mapping: "obfuscated" }
  });
  const { warnings: _w, suggestedCall: _s, ...data } = result;
  const { warnings: _ow, suggestedCall: _os, ...serviceData } = output;
  assert.deepEqual(data, serviceData, "the data fields, unavailableReason included, are the service's");

  assert.equal(
    await readMembers(output, true),
    objectResource(MEMBERS_URI, output).contents[0]!.text,
    "with the aliases served the result is the service's, unchanged"
  );
});

test("a class-members suggested call with no catalog form is left out", async () => {
  const text = await readMembers(membersOutput({ tool: "manage-cache", params: { action: "inspect" } }), false);
  const result = JSON.parse(text).result as Record<string, unknown>;
  assert.equal("suggestedCall" in result, false);
  assert.deepEqual(aliasNamesIn(text), []);
});
