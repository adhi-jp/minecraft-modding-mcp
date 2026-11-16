import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { ALIAS_TOOL_INVENTORY, CATALOG_TOOL_INVENTORY } from "../../src/tools/inventory.ts";
import { skipWithoutCapability } from "../helpers/runtime-capabilities.ts";
import { stopSupervisor } from "../helpers/stdio-child-lifecycle.ts";
import { startWireSession, waitFor, type WireFrame, type WireSession } from "../helpers/stdio-wire-session.ts";
import { MODERN_META } from "../stdio/inprocess-era-serve.ts";

/**
 * The default of `MCP_DEPRECATED_TOOLS`, end to end: the real entry point
 * (supervisor plus worker) started without the variable serves only the
 * catalog tools in both protocol eras and answers a call to an 8.x name as
 * an unknown tool; started with `on` it lists the catalog tools followed by
 * the 8.x aliases. The variable is removed from this process's environment
 * so the spawned server inherits no value from the shell.
 */

delete process.env.MCP_DEPRECATED_TOOLS;

const ALIAS_PROBE = "get-runtime-metrics";

const byCodeUnit = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const catalogOrder = CATALOG_TOOL_INVENTORY.map((entry) => entry.name);
const aliasOrder = ALIAS_TOOL_INVENTORY.map((entry) => entry.name);

type Era = "legacy" | "modern";

async function startServer(t: TestContext, extraEnv: Record<string, string>): Promise<WireSession> {
  const root = await mkdtemp(join(tmpdir(), "alias-default-"));
  const session = startWireSession(root, { extraEnv: { MCP_SUPERVISOR_DEBUG: "1", ...extraEnv } });
  t.after(async () => {
    await stopSupervisor(session.child);
    await rm(root, { recursive: true, force: true });
  });
  await waitFor(session.workerReady, 90_000, "supervisor worker_ready adoption");
  return session;
}

async function request(session: WireSession, era: Era, id: number, method: string, params: Record<string, unknown> = {}): Promise<WireFrame> {
  session.send({ jsonrpc: "2.0", id, method, params: era === "modern" ? { _meta: MODERN_META, ...params } : params });
  await waitFor(() => session.frames.some((frame) => frame.id === id), 30_000, `${era} ${method} reply`);
  return session.frames.find((frame) => frame.id === id)!;
}

/** Opens the era and returns the `instructions` primer it sends. */
async function openEra(session: WireSession, era: Era): Promise<string> {
  if (era === "modern") {
    const discover = await request(session, era, 1, "server/discover");
    return String((discover.result as { instructions?: unknown }).instructions);
  }
  const init = await request(session, era, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "alias-default-test", version: "1.0.0" }
  });
  assert.equal(init.error, undefined, "initialize succeeds");
  session.send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  return String((init.result as { instructions?: unknown }).instructions);
}

async function listedNames(session: WireSession, era: Era): Promise<string[]> {
  const frame = await request(session, era, 2, "tools/list");
  assert.equal(frame.error, undefined, `${era} tools/list succeeds`);
  return ((frame.result as { tools: Array<{ name: string }> }).tools).map((tool) => tool.name);
}

for (const era of ["legacy", "modern"] as const) {
  const catalogListing = era === "legacy" ? catalogOrder : [...catalogOrder].sort(byCodeUnit);
  const aliasListing = era === "legacy" ? aliasOrder : [...aliasOrder].sort(byCodeUnit);

  test(`${era} era: without MCP_DEPRECATED_TOOLS only the catalog tools are listed and an 8.x name is an unknown tool`, { timeout: 150_000 }, async (t) => {
    if (await skipWithoutCapability(t, "native-stdio-pipes")) return;
    const session = await startServer(t, {});
    assert.doesNotMatch(await openEra(session, era), /deprecated|8\.x/, "the primer names no alias");

    assert.deepEqual(await listedNames(session, era), catalogListing);

    const call = await request(session, era, 3, "tools/call", { name: ALIAS_PROBE, arguments: {} });
    if (era === "legacy") {
      assert.deepEqual(call.result, {
        content: [{ type: "text", text: `MCP error -32602: Tool ${ALIAS_PROBE} not found` }],
        isError: true
      });
    } else {
      assert.equal(call.result, undefined, "no tool result");
      assert.deepEqual(call.error, { code: -32602, message: `Tool ${ALIAS_PROBE} not found` });
    }
  });

  test(`${era} era: MCP_DEPRECATED_TOOLS=on lists the catalog tools followed by the 8.x aliases`, { timeout: 150_000 }, async (t) => {
    if (await skipWithoutCapability(t, "native-stdio-pipes")) return;
    const session = await startServer(t, { MCP_DEPRECATED_TOOLS: "on" });
    assert.match(await openEra(session, era), /The 8\.x tools listed after them are deprecated aliases/);

    assert.deepEqual(await listedNames(session, era), [...catalogListing, ...aliasListing]);

    const call = await request(session, era, 3, "tools/call", { name: ALIAS_PROBE, arguments: {} });
    assert.equal(call.error, undefined, "the alias answers");
    const envelope = (call.result as { structuredContent?: { meta?: Record<string, unknown> } }).structuredContent;
    assert.ok(envelope?.meta?.deprecated, "the alias reply carries its deprecation block");
  });
}
