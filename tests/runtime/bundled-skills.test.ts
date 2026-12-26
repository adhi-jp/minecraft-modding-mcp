import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, type TestContext } from "node:test";

import { Client, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer, type JSONRPCMessage, type McpRequestContext } from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import type { SkillCatalog, SkillWarning } from "@modelcontextprotocol/server/ext/skills";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { ALIAS_TOOL_NAMES, CATALOG_TOOL_NAMES } from "../../src/tools/inventory.ts";
import { CHECKOUT_SKILLS_DIR, listFilesBelow, skillsOracle } from "../helpers/bundled-skills-oracle.ts";
import { CATALOG_FAMILY_PREFIXES, checkSkillContent, type SkillContentProblem } from "../helpers/skill-content-checker.ts";

/**
 * The bundled skills folder and the server's no-skills path:
 *  - the checkout's `skills/` loads under the SDK's strict rules (names,
 *    frontmatter, limits) and passes the content checker;
 *  - the content checker catches each kind of problem on a small temporary
 *    fixture (one problem per fixture);
 *  - the loader reports rejected skills and read errors, and a server built
 *    without skills declares no extension and has no skills sentence in its
 *    primer.
 */

/**
 * Backticked tokens that look like catalog tool names but are not tools.
 * Each entry needs the reason it is not a tool name.
 */
const NON_TOOL_LITERALS: ReadonlyMap<string, string> = new Map<string, string>([
  ["access-widener", "an access-validate format value"],
  ["access-transformer", "an access-validate format value"],
  ["access-wideners", "a project-validate discover value"],
  ["access-transformers", "a project-validate discover value"],
  ["version-mismatch", "the warning code for a served version that differs from the requested one"],
  ["source-backed", "a qualityFlags value of dependency reads"]
]);

const SKILL_URIS = ["skill://minecraft-mod-development/SKILL.md", "skill://minecraft-nbt-editing/SKILL.md"];

const root = mkdtempSync(join(tmpdir(), "bundled-skills-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes a skills folder fixture from `{ "skill/path": content }` and returns its root. */
function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(root, "fixture-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

function skillMd(name: string, body: string): string {
  return `---\nname: ${name}\ndescription: Fixture skill for the content checker.\n---\n# Fixture\n\n${body}\n`;
}

test("the checkout's skills load under the strict rules and list every file on disk", async () => {
  const warnings: SkillWarning[] = [];
  const catalog = await loadSkills(CHECKOUT_SKILLS_DIR, { strict: true, onWarning: (warning) => warnings.push(warning) });
  assert.deepEqual(warnings, [], "a strict load reports no problem");
  assert.deepEqual(catalog.entries.map((skill) => skill.uri), SKILL_URIS);
  const oracle = skillsOracle();
  for (const skill of catalog.entries) {
    assert.ok(Array.isArray(skill.resources), `${skill.uri} has a file manifest`);
    const listed = (skill.resources as Array<{ uri: string }>).map((resource) => resource.uri).sort();
    const onDisk = [...oracle.skills.values()].find((candidate) => candidate.uri === skill.uri)!;
    assert.deepEqual(listed, [...onDisk.files.keys()].sort(), `${skill.uri} manifest equals its folder`);
  }
  assert.ok(
    listFilesBelow(join(CHECKOUT_SKILLS_DIR, "minecraft-mod-development")).some((path) => path.startsWith("references/")),
    "the development skill ships a references folder"
  );
});

test("the checkout's skills pass the content checker", () => {
  for (const [literal, reason] of NON_TOOL_LITERALS) {
    assert.ok(reason.trim().length > 0, `${literal} needs a reason`);
    assert.equal(CATALOG_TOOL_NAMES.has(literal), false, `${literal} is a catalog tool name, not a non-tool literal`);
  }
  assert.deepEqual(checkSkillContent(CHECKOUT_SKILLS_DIR, { nonToolLiterals: NON_TOOL_LITERALS.keys() }), []);
});

test("the content checker passes a clean fixture that uses every allowed form", () => {
  const catalogName = [...CATALOG_TOOL_NAMES][0]!;
  const dir = fixture({
    "clean-skill/SKILL.md": skillMd(
      "clean-skill",
      [
        "Open [the guide](references/guide.md#start) or `references/guide.md`.",
        "See [the spec](https://example.com/spec) and [below](#fixture).",
        `Call \`${catalogName}\`; a \`plain-word\` token is not family-prefixed.`
      ].join("\n")
    ),
    "clean-skill/references/guide.md": "# Guide\n\nBack to [the skill](SKILL.md).\n"
  });
  assert.deepEqual(checkSkillContent(dir), []);
});

const ALIAS_NAME = [...ALIAS_TOOL_NAMES][0]!;
const FAMILY = [...CATALOG_FAMILY_PREFIXES][0]!;
const UNKNOWN_TOOL = `${FAMILY}-no-such-tool`;

const NEGATIVE_FIXTURES: Array<{ kind: string; body: string; expected: SkillContentProblem }> = [
  {
    kind: "an 8.x alias name",
    body: `Use \`${ALIAS_NAME}\` here.`,
    expected: { kind: "alias-tool-name", file: "bad-skill/SKILL.md", token: ALIAS_NAME }
  },
  {
    kind: "an unknown family-prefixed tool name",
    body: `Use \`${UNKNOWN_TOOL}\` here.`,
    expected: { kind: "unknown-tool-name", file: "bad-skill/SKILL.md", token: UNKNOWN_TOOL }
  },
  {
    kind: "a broken Markdown link",
    body: "See [the guide](references/missing.md).",
    expected: { kind: "broken-link", file: "bad-skill/SKILL.md", token: "references/missing.md" }
  },
  {
    kind: "a broken references token",
    body: "Open `references/missing.md` when needed.",
    expected: { kind: "broken-reference", file: "bad-skill/SKILL.md", token: "references/missing.md" }
  },
  {
    kind: "a broken references token in a link label",
    body: "See [references/missing.md](SKILL.md).",
    expected: { kind: "broken-reference", file: "bad-skill/SKILL.md", token: "references/missing.md" }
  },
  {
    kind: "a broken references token written with a leading ./",
    body: "Open `./references/missing.md` when needed.",
    expected: { kind: "broken-reference", file: "bad-skill/SKILL.md", token: "./references/missing.md" }
  },
  {
    kind: "a link to a skill:// URI instead of a skill-relative path",
    body: "See [the guide](skill://bad-skill/references/missing.md).",
    expected: { kind: "broken-link", file: "bad-skill/SKILL.md", token: "skill://bad-skill/references/missing.md" }
  },
  {
    kind: "an absolute link to a file in the skill",
    body: "See [the skill](/SKILL.md).",
    expected: { kind: "broken-link", file: "bad-skill/SKILL.md", token: "/SKILL.md" }
  }
];

for (const { kind, body, expected } of NEGATIVE_FIXTURES) {
  test(`the content checker reports ${kind}`, () => {
    assert.equal(CATALOG_TOOL_NAMES.has(UNKNOWN_TOOL), false, "the unknown name is not a catalog tool");
    const dir = fixture({ "bad-skill/SKILL.md": skillMd("bad-skill", body) });
    assert.deepEqual(checkSkillContent(dir), [expected]);
  });
}

test("the content checker requires a percent sign in a link target to be escaped", () => {
  const dir = fixture({
    "percent-skill/SKILL.md": skillMd(
      "percent-skill",
      "See [the malformed link](references/guide%2G.md) and [the encoded link](references/guide%252G.md)."
    ),
    "percent-skill/references/guide%2G.md": "# Guide\n"
  });
  assert.deepEqual(checkSkillContent(dir), [
    { kind: "broken-link", file: "percent-skill/SKILL.md", token: "references/guide%2G.md" }
  ]);
});

test("the content checker reports a link that leaves the skill folder", () => {
  const dir = fixture({
    "bad-skill/SKILL.md": skillMd("bad-skill", "See [the other skill](../other-skill/SKILL.md)."),
    "other-skill/SKILL.md": skillMd("other-skill", "Body.")
  });
  assert.deepEqual(checkSkillContent(dir), [
    { kind: "broken-link", file: "bad-skill/SKILL.md", token: "../other-skill/SKILL.md" }
  ]);
});

test("a family-prefixed non-tool literal passes only when it is on the caller's list", () => {
  const dir = fixture({ "literal-skill/SKILL.md": skillMd("literal-skill", `The \`${UNKNOWN_TOOL}\` format.`) });
  assert.deepEqual(checkSkillContent(dir).map((problem) => problem.kind), ["unknown-tool-name"]);
  assert.deepEqual(checkSkillContent(dir, { nonToolLiterals: [UNKNOWN_TOOL] }), []);
});

/** Collects the `skills.*` log events written to stderr while `run` executes. */
async function skillLogEvents(t: TestContext, run: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  const spy = t.mock.method(process.stderr, "write", (chunk: unknown, ...rest: unknown[]) => {
    lines.push(String(chunk));
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  });
  try {
    await run();
  } finally {
    spy.mock.restore();
  }
  return lines
    .flatMap((line) => line.split("\n"))
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => String(event.event).startsWith("skills."));
}

test("the bundled loader yields the checkout's catalog from the package skills folder", async (t) => {
  const { BUNDLED_SKILLS_DIR, loadBundledSkills } = await import("../../src/skills.ts");
  assert.equal(join(BUNDLED_SKILLS_DIR), join(CHECKOUT_SKILLS_DIR));
  let catalog: SkillCatalog | undefined;
  const events = await skillLogEvents(t, async () => {
    catalog = await loadBundledSkills();
  });
  assert.deepEqual(events, [], "a clean load logs nothing");
  assert.deepEqual(catalog?.entries.map((skill) => skill.uri), SKILL_URIS);
});

for (const [label, makeDir] of [
  ["a missing folder", () => join(root, "no-such-skills-folder")],
  ["an empty folder", () => mkdtempSync(join(root, "empty-skills-"))]
] as const) {
  test(`the bundled loader turns ${label} into no catalog and exactly one warning`, async (t) => {
    const { loadBundledSkills } = await import("../../src/skills.ts");
    const dir = makeDir();
    let catalog: SkillCatalog | undefined = {} as SkillCatalog;
    const events = await skillLogEvents(t, async () => {
      catalog = await loadBundledSkills(dir);
    });
    assert.equal(catalog, undefined);
    assert.equal(events.length, 1, `one log line: ${JSON.stringify(events)}`);
    assert.equal(events[0]!.event, "skills.unavailable");
    assert.equal(events[0]!.level, "warn");
    assert.equal(events[0]!.root, dir);
  });
}

test("the bundled loader serves the valid skill and reports why it skipped the rejected skill", async (t) => {
  const { loadBundledSkills } = await import("../../src/skills.ts");
  const dir = fixture({
    "valid-skill/SKILL.md": skillMd("valid-skill", "Body."),
    "rejected-skill/SKILL.md": skillMd("different-name", "Body.")
  });

  let catalog: SkillCatalog | undefined;
  const events = await skillLogEvents(t, async () => {
    catalog = await loadBundledSkills(dir);
  });

  assert.deepEqual(catalog?.entries.map((skill) => skill.uri), ["skill://valid-skill/SKILL.md"]);
  assert.equal(events.length, 1);
  const [warning] = events;
  assert.equal(warning!.event, "skills.warning");
  assert.equal(warning!.level, "warn");
  assert.equal(warning!.path, "rejected-skill/SKILL.md");
  assert.match(String(warning!.message), /\bdifferent-name\b/);
  assert.match(String(warning!.message), /\brejected-skill\b/);
});

test("the bundled loader includes the rejection reason when no skill can be served", async (t) => {
  const { loadBundledSkills } = await import("../../src/skills.ts");
  const dir = fixture({ "rejected-skill/SKILL.md": skillMd("different-name", "Body.") });

  const events = await skillLogEvents(t, async () => {
    assert.equal(await loadBundledSkills(dir), undefined);
  });

  assert.equal(events.length, 1);
  const [warning] = events;
  assert.equal(warning!.event, "skills.unavailable");
  assert.equal(warning!.level, "warn");
  assert.equal(warning!.root, dir);
  assert.ok(Array.isArray(warning!.problems));
  const rejected = warning!.problems.find((problem) => problem.path === "rejected-skill/SKILL.md");
  assert.ok(rejected, "the warning names the rejected file");
  assert.match(rejected.message, /\bdifferent-name\b/);
  assert.match(rejected.message, /\brejected-skill\b/);
});

test("bundled skill reads use the files from their own catalog load", async (t) => {
  const { loadBundledSkills } = await import("../../src/skills.ts");
  const file = "valid-skill/SKILL.md";
  const uri = `skill://${file}`;
  const reference = "valid-skill/references/guide.md";
  const referenceUri = `skill://${reference}`;
  const markdown = skillMd("valid-skill", "Original body.");
  const updatedMarkdown = skillMd("valid-skill", "Modified body.");
  assert.equal(Buffer.byteLength(markdown), Buffer.byteLength(updatedMarkdown));
  const guide = "# Original guide\n";
  const dir = fixture({ [file]: markdown, [reference]: guide });

  async function connect(catalog: SkillCatalog | undefined): Promise<Client> {
    assert.ok(catalog);
    const identity = { name: "bundled-skills-test", version: "0.0.0" };
    const server = new McpServer(identity);
    const client = new Client(identity);
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    t.after(() => server.close());
    t.after(() => client.close());
    catalog.attach(server);
    await server.connect(serverEnd);
    await client.connect(clientEnd);
    return client;
  }

  const client = await connect(await loadBundledSkills(dir));
  writeFileSync(join(dir, file), updatedMarkdown);
  rmSync(join(dir, reference));
  const freshClient = await connect(await loadBundledSkills(dir));
  const events = await skillLogEvents(t, async () => {
    const { contents: [original] } = await client.readResource({ uri });
    assert.ok(original && "text" in original);
    assert.equal(original.text, markdown);

    const { contents: [originalGuide] } = await client.readResource({ uri: referenceUri });
    assert.ok(originalGuide && "text" in originalGuide);
    assert.equal(originalGuide.text, guide);
  });
  assert.deepEqual(events, []);

  const { contents: [updated] } = await freshClient.readResource({ uri });
  assert.ok(updated && "text" in updated);
  assert.equal(updated.text, updatedMarkdown);
  await assert.rejects(freshClient.readResource({ uri: referenceUri }), { code: ProtocolErrorCode.InvalidParams });
});

type Frame = { id?: unknown; result?: Record<string, unknown>; error?: { code?: number } };

/** Opens one in-process session over `buildServer(ctx, <default specs>, skills)` and returns its handshake. */
async function handshakeWith(
  skills: SkillCatalog | null,
  era: "legacy" | "modern"
): Promise<{ result: Record<string, unknown>; skillsList: Frame }> {
  const { buildServer } = await import("../../src/index.ts");
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  const frames: Frame[] = [];
  clientEnd.onmessage = (message) => {
    frames.push(message as Frame);
  };
  const handle = serveStdio((ctx: McpRequestContext) => buildServer(ctx, undefined, skills), { transport: serverEnd });
  await clientEnd.start();
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  const request = async (id: string, method: string, params: Record<string, unknown>): Promise<Frame> => {
    await clientEnd.send({
      jsonrpc: "2.0",
      id,
      method,
      params: era === "modern" ? { _meta: meta, ...params } : params
    } as JSONRPCMessage);
    const deadline = Date.now() + 30_000;
    for (;;) {
      const frame = frames.find((candidate) => candidate.id === id);
      if (frame !== undefined) return frame;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${method}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  try {
    const open =
      era === "modern"
        ? await request("open", "server/discover", {})
        : await request("open", "initialize", {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "bundled-skills-test", version: "0.0.0" }
          });
    assert.equal(open.error, undefined, `${era} handshake`);
    if (era === "legacy") {
      await clientEnd.send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} } as JSONRPCMessage);
    }
    const skillsList = await request("skills", "skills/list", {});
    return { result: open.result!, skillsList };
  } finally {
    await handle.close();
  }
}

for (const era of ["legacy", "modern"] as const) {
  test(`${era} era: a server built without skills or with an empty catalog declares no extension and has no skills sentence`, async () => {
    const { serverInstructions } = await import("../../src/index.ts");
    const emptyCatalog = await loadSkills(mkdtempSync(join(root, "empty-catalog-")), { onWarning: () => {} });
    assert.equal(emptyCatalog.entries.length, 0, "the SDK builds a catalog with no entries from an empty folder");

    for (const [label, skills] of [["no catalog", null], ["an empty catalog", emptyCatalog]] as const) {
      const { result, skillsList } = await handshakeWith(skills, era);
      assert.deepEqual(
        result.capabilities,
        { resources: { listChanged: false }, tools: { listChanged: false } },
        `${era} ${label}: capabilities`
      );
      assert.equal(String(result.instructions).includes("skill://"), false, `${era} ${label}: no skills sentence`);
      assert.equal(result.instructions, serverInstructions(false, null), `${era} ${label}: the primer without skills`);
      assert.equal(skillsList.error?.code, -32601, `${era} ${label}: skills/list is not served`);
    }

    // Positive control: the same seam with the checkout's catalog serves the extension.
    const catalog = await loadSkills(CHECKOUT_SKILLS_DIR, { onWarning: () => {} });
    const { result, skillsList } = await handshakeWith(catalog, era);
    assert.deepEqual(Object.keys(result.capabilities as Record<string, unknown>), ["resources", "tools", "extensions"]);
    assert.ok(String(result.instructions).includes(SKILL_URIS[0]!), `${era} with skills: the primer names them`);
    assert.equal(skillsList.error, undefined, `${era} with skills: skills/list is served`);
  });
}
