import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import type { McpServer } from "@modelcontextprotocol/server";

import { createError, ERROR_CODES } from "../../src/errors.ts";
import { ALIAS_TOOL_NAMES, CATALOG_TOOL_NAMES } from "../../src/tools/inventory.ts";
import {
  legacyHandshake,
  parseResourceEnvelope,
  startInProcessSession,
  type InProcessSession
} from "../stdio/inprocess-era-serve.ts";

/**
 * Resource errors of a server that does not serve the 8.x aliases (the
 * default: `MCP_DEPRECATED_TOOLS` unset) name no 8.x tool. The services
 * shared with the aliases suggest follow-up calls and write hint sentences
 * under 8.x names; a resource error carries them in the same catalog form a
 * catalog tool reply uses, and leaves out a suggestion that has no catalog
 * form. The server reads the switch when it loads, so the variable is
 * removed here before the first import of the server module.
 */

delete process.env.MCP_DEPRECATED_TOOLS;
const root = mkdtempSync(join(tmpdir(), "resource-error-catalog-names-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");

let session: InProcessSession;

before(async () => {
  session = await startInProcessSession();
  await legacyHandshake(session, "2025-06-18", "resource-error-init");
});

after(async () => {
  await session?.close();
});

/** Every 8.x tool name that appears as a whole name in `text`. */
function aliasNamesIn(text: string): string[] {
  return [...ALIAS_TOOL_NAMES].filter((name) => new RegExp(`(?<![A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`).test(text));
}

test("the server serves no 8.x alias", async () => {
  const { config } = await import("../../src/index.ts");
  assert.equal(config.deprecatedToolsEnabled, false);
});

test("an unknown artifact's resource error points at artifact-resolve instead of resolve-artifact", async () => {
  const frame = await session.request({
    jsonrpc: "2.0",
    id: "resource-error-unknown-artifact",
    method: "resources/read",
    params: { uri: "mc://artifact/0123456789abcdef" }
  });
  const text = (frame.result?.contents as Array<{ text: string }>)[0]!.text;
  assert.deepEqual(aliasNamesIn(text), [], "no 8.x tool is named");

  const error = parseResourceEnvelope(frame).error as Record<string, unknown>;
  assert.equal(error.code, ERROR_CODES.SOURCE_NOT_FOUND);
  assert.deepEqual(error.hints, ["Use artifact-resolve to resolve a source artifact first."]);
  // The service suggests a "latest" version target, which names no real
  // version, so the catalog call is a template rather than a call to run.
  assert.equal(error.suggestedCall, undefined);
  assert.deepEqual(error.exampleCalls, [
    {
      tool: "artifact-resolve",
      params: { target: { kind: "version", version: "<version>" } },
      reason: "Pick a Minecraft version from version-list and put it in place of <version>."
    }
  ]);
});

/** The handlers registerResources installs, over a stub source service whose every method throws `error`. */
async function failingResources(error: unknown) {
  const { registerResources } = await import("../../src/resources.ts");
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  const server = {
    registerResource(name: string, _target: unknown, _metadata: unknown, handler: (...args: any[]) => Promise<any>) {
      handlers.set(name, handler);
    }
  } as unknown as McpServer;
  const fail = () => {
    throw error;
  };
  registerResources(
    server,
    { getClassSource: async () => fail(), reportedArtifactNamespace: () => undefined } as never,
    { deprecatedToolsEnabled: false }
  );
  return handlers;
}

test("a resource error translates an executable suggestion, its examples and its sentences, and drops a suggestion with no catalog form", async () => {
  const handlers = await failingResources(
    createError({
      code: ERROR_CODES.CLASS_NOT_FOUND,
      message: "Class not found. Try get-class-source with another mapping.",
      details: {
        nextAction: "Call find-class to locate the class, then get-class-source.",
        suggestedCall: {
          tool: "get-class-source",
          params: { target: { kind: "version", value: "1.21.10" }, className: "net.minecraft.Foo" }
        },
        exampleCalls: [
          {
            tool: "find-class",
            params: { className: "Foo", target: { kind: "version", value: "1.21.10" } },
            reason: "Locate Foo with find-class."
          },
          { tool: "manage-cache", params: { action: "inspect" }, reason: "Inspect the cache with manage-cache." }
        ]
      }
    })
  );
  const result = await handlers.get("class-source-json")!(
    new URL("mc://source-json/0123456789abcdef/net.minecraft.Foo"),
    { artifactId: "0123456789abcdef", className: "net.minecraft.Foo" }
  );
  const text = result.contents[0].text as string;
  assert.deepEqual(aliasNamesIn(text), [], "no 8.x tool is named");
  const error = JSON.parse(text).error as Record<string, unknown>;
  assert.equal(error.detail, "Class not found. Try source-read with another mapping.");
  assert.deepEqual(error.hints, ["Call class-find to locate the class, then source-read."]);
  assert.deepEqual(error.suggestedCall, {
    tool: "source-read",
    params: { target: { kind: "version", version: "1.21.10" }, classes: ["net.minecraft.Foo"] }
  });
  assert.deepEqual(error.exampleCalls, [
    {
      tool: "class-find",
      params: { target: { kind: "version", version: "1.21.10" }, className: "Foo" },
      reason: "Locate Foo with class-find."
    }
  ]);
  for (const call of [error.suggestedCall, ...(error.exampleCalls as unknown[])] as Array<{ tool: string }>) {
    assert.ok(CATALOG_TOOL_NAMES.has(call.tool), `${call.tool} is a listed catalog tool`);
  }
});

test("a resource error whose only suggestion has no catalog form carries no suggestion", async () => {
  const handlers = await failingResources(
    createError({
      code: ERROR_CODES.CLASS_NOT_FOUND,
      message: "no class",
      details: { suggestedCall: { tool: "manage-cache", params: { action: "inspect" } } }
    })
  );
  const result = await handlers.get("class-source-json")!(
    new URL("mc://source-json/0123456789abcdef/a.B"),
    { artifactId: "0123456789abcdef", className: "a.B" }
  );
  const error = JSON.parse(result.contents[0].text).error as Record<string, unknown>;
  assert.equal(error.suggestedCall, undefined);
  assert.equal(error.exampleCalls, undefined);
  assert.deepEqual(aliasNamesIn(result.contents[0].text), []);
});
