import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { skipWithoutCapability } from "../helpers/runtime-capabilities.ts";
import { stopSupervisor } from "../helpers/stdio-child-lifecycle.ts";
import { startWireSession, waitFor, type WireFrame, type WireSession } from "../helpers/stdio-wire-session.ts";
import {
  DIRECTORY_MIME_TYPE,
  contentBytes,
  skillsOracle,
  type OracleFile,
  type OracleSkill,
  type SkillsOracle
} from "../helpers/bundled-skills-oracle.ts";

/**
 * The bundled agent skills over the MCP Skills extension, through the REAL
 * stdio supervisor and worker, in both protocol eras.
 *
 * Every expectation about skill content comes from the checkout's `skills/`
 * folder (tests/helpers/bundled-skills-oracle.ts): the file set is walked on
 * disk, digests are SHA-256 over the disk bytes and the frontmatter is parsed
 * independently of the SDK. Only the two SKILL.md URIs are fixed here.
 */

const SKILL_URIS = ["skill://minecraft-mod-development/SKILL.md", "skill://minecraft-nbt-editing/SKILL.md"];
const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const EXPECTED_CAPABILITIES = {
  resources: { listChanged: false },
  tools: { listChanged: false },
  extensions: { [SKILLS_EXTENSION]: { directoryRead: true } }
};
const SKILLS_SENTENCE =
  "Agent skills for working with these tools are served at `skill://minecraft-mod-development/SKILL.md` and `skill://minecraft-nbt-editing/SKILL.md`.";
const ALIAS_SENTENCE =
  "The 8.x tools listed after them are deprecated aliases, removed in 10.0.0; their replies name the catalog tools to use in `meta.deprecated.replacedBy`.";
const SKILLS_TTL_MS = 3_600_000;

const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const MODERN_META = { [PROTOCOL_VERSION_KEY]: "2026-07-28", [CLIENT_CAPABILITIES_KEY]: {} };
const LEGACY_VERSION = "2025-11-25";

type Era = "legacy" | "modern";

type Client = {
  session: WireSession;
  request(method: string, params?: Record<string, unknown>): Promise<WireFrame>;
};

type SkillEntry = {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: Array<{ uri: string; digest: string; size: number }>;
};

async function startClient(t: TestContext, era: Era, extraEnv: Record<string, string> = {}): Promise<Client> {
  const root = await mkdtemp(join(tmpdir(), "skills-extension-"));
  const session = startWireSession(root, {
    extraEnv: { MCP_SUPERVISOR_DEBUG: "1", MCP_DEPRECATED_TOOLS: "off", ...extraEnv },
    swallowStdinErrors: true
  });
  t.after(async () => {
    await stopSupervisor(session.child);
    await rm(root, { recursive: true, force: true });
  });
  await waitFor(session.workerReady, 90_000, "supervisor worker_ready adoption", session);
  let nextId = 1;
  return {
    session,
    async request(method, params = {}) {
      const id = nextId++;
      session.send({ jsonrpc: "2.0", id, method, params: era === "modern" ? { _meta: MODERN_META, ...params } : params });
      await waitFor(() => session.frames.some((frame) => frame.id === id), 30_000, `${era} ${method} reply`, session);
      return session.frames.find((frame) => frame.id === id)!;
    }
  };
}

/** Opens the era and returns the handshake result (initialize or server/discover). */
async function openEra(client: Client, era: Era): Promise<Record<string, unknown>> {
  const frame =
    era === "modern"
      ? await client.request("server/discover")
      : await client.request("initialize", {
          protocolVersion: LEGACY_VERSION,
          capabilities: {},
          clientInfo: { name: "skills-extension-test", version: "1.0.0" }
        });
  assert.equal(frame.error, undefined, `${era} handshake must succeed`);
  if (era === "legacy") {
    client.session.send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  }
  return frame.result as Record<string, unknown>;
}

function assertSkillsCapability(result: Record<string, unknown>, label: string): void {
  assert.deepEqual(result.capabilities, EXPECTED_CAPABILITIES, `${label}: capabilities`);
  assert.deepEqual(
    Object.keys(result.capabilities as Record<string, unknown>),
    ["resources", "tools", "extensions"],
    `${label}: capability key order`
  );
}

function resultOf(frame: WireFrame, label: string): Record<string, unknown> {
  assert.equal(frame.error, undefined, `${label}: must answer a result (${JSON.stringify(frame.error)})`);
  return frame.result as Record<string, unknown>;
}

/** Modern results carry resultType and the skills cache row; legacy results carry neither. */
function assertEraFields(result: Record<string, unknown>, era: Era, label: string): void {
  if (era === "modern") {
    assert.equal(result.resultType, "complete", `${label}: resultType`);
    assert.equal(result.ttlMs, SKILLS_TTL_MS, `${label}: ttlMs`);
    assert.equal(result.cacheScope, "private", `${label}: cacheScope`);
  } else {
    for (const field of ["resultType", "ttlMs", "cacheScope"]) {
      assert.equal(field in result, false, `${label}: a legacy result carries no ${field}`);
    }
  }
}

function assertEntryMatchesOracle(entry: SkillEntry, oracle: SkillsOracle, label: string): void {
  const skill: OracleSkill | undefined = [...oracle.skills.values()].find((candidate) => candidate.uri === entry.uri);
  assert.ok(skill, `${label}: ${entry.uri} is a skill folder on disk`);
  assert.deepEqual(entry.frontmatter, skill.frontmatter, `${label}: ${entry.uri} frontmatter equals the SKILL.md frontmatter`);
  const listed = entry.resources.map((resource) => resource.uri);
  assert.equal(new Set(listed).size, listed.length, `${label}: ${entry.uri} lists each file once`);
  assert.deepEqual([...listed].sort(), [...skill.files.keys()].sort(), `${label}: ${entry.uri} lists every file of its folder`);
  for (const resource of entry.resources) {
    const file: OracleFile = skill.files.get(resource.uri)!;
    assert.equal(resource.size, file.size, `${label}: ${resource.uri} size`);
    assert.equal(resource.digest, file.digest, `${label}: ${resource.uri} digest`);
  }
}

async function assertSkillsServed(client: Client, era: Era): Promise<void> {
  const oracle = skillsOracle();
  assert.deepEqual([...oracle.skills.values()].map((skill) => skill.uri).sort(), SKILL_URIS, "the checkout holds the two skills");

  // skills/get on a fresh session, before any listing.
  const fetched = new Map<string, SkillEntry>();
  for (const uri of SKILL_URIS) {
    const result = resultOf(await client.request("skills/get", { uri }), `${era} skills/get ${uri}`);
    assertEraFields(result, era, `${era} skills/get ${uri}`);
    fetched.set(uri, result.skill as SkillEntry);
  }

  const listResult = resultOf(await client.request("skills/list"), `${era} skills/list`);
  assertEraFields(listResult, era, `${era} skills/list`);
  assert.equal(listResult.nextCursor, undefined, `${era} skills/list fits one page`);
  const skills = listResult.skills as SkillEntry[];
  assert.deepEqual(skills.map((skill) => skill.uri).sort(), SKILL_URIS, `${era} skills/list returns exactly the two skills`);
  for (const skill of skills) {
    assertEntryMatchesOracle(skill, oracle, `${era} skills/list`);
    assert.deepEqual(fetched.get(skill.uri), skill, `${era} skills/get ${skill.uri} returns the listed entry`);
  }

  for (const skill of skills) {
    for (const resource of skill.resources) {
      const read = resultOf(await client.request("resources/read", { uri: resource.uri }), `${era} resources/read ${resource.uri}`);
      assertEraFields(read, era, `${era} resources/read ${resource.uri}`);
      const contents = read.contents as Array<{ uri: string; text?: unknown; blob?: unknown }>;
      assert.equal(contents.length, 1, `${era} resources/read ${resource.uri}: one content entry`);
      assert.equal(contents[0]!.uri, resource.uri);
      assert.ok(
        contentBytes(contents[0]!).equals(oracle.files.get(resource.uri)!.bytes),
        `${era} resources/read ${resource.uri}: the served bytes equal the file on disk`
      );
    }
  }

  const directoryUris = [
    "skill://minecraft-mod-development",
    "skill://minecraft-nbt-editing",
    "skill://minecraft-mod-development/references"
  ];
  for (const uri of directoryUris) {
    const expected = oracle.directories.get(uri);
    assert.ok(expected, `${uri} is a directory on disk`);
    const result = resultOf(await client.request("resources/directory/read", { uri }), `${era} directory read ${uri}`);
    assertEraFields(result, era, `${era} resources/directory/read ${uri}`);
    const children = result.resources as Array<{ uri: string; mimeType?: string; size?: number }>;
    assert.deepEqual(
      children.map((child) => ({ uri: child.uri, directory: child.mimeType === DIRECTORY_MIME_TYPE })).sort((a, b) =>
        a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0
      ),
      expected,
      `${era} resources/directory/read ${uri} lists the direct children, subdirectories as ${DIRECTORY_MIME_TYPE}`
    );
    for (const child of children) {
      const file: OracleFile | undefined = oracle.files.get(child.uri);
      if (file !== undefined && child.size !== undefined) {
        assert.equal(child.size, file.size, `${era} directory child ${child.uri} size`);
      }
    }
  }

  const invalid: Array<[string, Record<string, unknown>]> = [
    ["skills/get", { uri: "skill://no-such-skill/SKILL.md" }],
    ["resources/read", { uri: "skill://minecraft-mod-development/no-such-file.md" }],
    ["resources/directory/read", { uri: "skill://minecraft-mod-development/no-such-directory" }],
    ["resources/directory/read", { uri: SKILL_URIS[0]! }]
  ];
  for (const [method, params] of invalid) {
    const frame = await client.request(method, params);
    assert.equal(frame.result, undefined, `${era} ${method} ${String(params.uri)}: no result`);
    assert.equal(
      (frame.error as { code?: number } | undefined)?.code,
      -32602,
      `${era} ${method} ${String(params.uri)} answers -32602 (${JSON.stringify(frame.error)})`
    );
  }
}

for (const era of ["legacy", "modern"] as const) {
  test(`${era} era: the handshake declares the skills extension and the primer names both skills, then every skill file verifies`, { timeout: 180_000 }, async (t) => {
    if (await skipWithoutCapability(t, "native-stdio-pipes")) return;
    const client = await startClient(t, era);
    const handshake = await openEra(client, era);
    assertSkillsCapability(handshake, `${era} handshake`);
    assert.equal(typeof handshake.instructions, "string");
    assert.ok(
      String(handshake.instructions).endsWith(` ${SKILLS_SENTENCE}`),
      `${era} instructions end the catalog primer with the skills sentence: ${String(handshake.instructions)}`
    );
    await assertSkillsServed(client, era);

    // The app resources stay listed next to the SKILL.md entries.
    const list = resultOf(await client.request("resources/list"), `${era} resources/list`);
    const listed = (list.resources as Array<{ uri: string }>).map((resource) => resource.uri).sort();
    assert.deepEqual(listed, ["mc://metrics", "mc://versions/list", ...SKILL_URIS].sort(), `${era} resources/list`);
  });

  test(`${era} era with the 8.x aliases served: the skills sentence comes right before the alias sentence`, { timeout: 150_000 }, async (t) => {
    if (await skipWithoutCapability(t, "native-stdio-pipes")) return;
    const client = await startClient(t, era, { MCP_DEPRECATED_TOOLS: "on" });
    const handshake = await openEra(client, era);
    assertSkillsCapability(handshake, `${era} handshake with aliases`);
    assert.ok(
      String(handshake.instructions).endsWith(` ${SKILLS_SENTENCE} ${ALIAS_SENTENCE}`),
      `${era} instructions with aliases: ${String(handshake.instructions)}`
    );
  });
}

test("a modern probe followed by a legacy initialize on one connection still declares the extension and serves the skills", { timeout: 180_000 }, async (t) => {
  if (await skipWithoutCapability(t, "native-stdio-pipes")) return;
  // The probe and the legacy session share one process; requests after the
  // initialize are legacy-era (no _meta envelope).
  const client = await startClient(t, "legacy");
  client.session.send({ jsonrpc: "2.0", id: "probe", method: "server/discover", params: { _meta: MODERN_META } });
  await waitFor(() => client.session.frames.some((frame) => frame.id === "probe"), 30_000, "modern probe reply", client.session);
  const probe = client.session.frames.find((frame) => frame.id === "probe")!;
  assertSkillsCapability(resultOf(probe, "modern probe"), "modern probe");

  const handshake = await openEra(client, "legacy");
  assert.equal(handshake.protocolVersion, LEGACY_VERSION, "the legacy initialize negotiates after the probe");
  assertSkillsCapability(handshake, "legacy initialize after a modern probe");
  assert.ok(String(handshake.instructions).endsWith(` ${SKILLS_SENTENCE}`));

  const listResult = resultOf(await client.request("skills/list"), "legacy skills/list after a probe");
  assertEraFields(listResult, "legacy", "legacy skills/list after a probe");
  assert.deepEqual((listResult.skills as SkillEntry[]).map((skill) => skill.uri).sort(), SKILL_URIS);
});
