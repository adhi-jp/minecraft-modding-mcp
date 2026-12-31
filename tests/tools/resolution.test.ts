/**
 * Resolution family (version-list, artifact-resolve, artifact-index,
 * file-list, file-read, class-find) through the in-process MCP session that
 * serves the catalog and the 8.x tools side by side.
 *
 * Fixtures, all local:
 *  - a jar with an adjacent `-sources.jar` (artifact, file and class parity);
 *  - a Maven-local dependency read from a workspace's gradle.properties;
 *  - a stubbed Mojang manifest and client jar plus a Loom cache holding only
 *    1.21.10 sources, so a 1.21.11 request is served as an approximation
 *    (the scenario of the service-level version-approximation tests);
 *  - injected services for the binary-backed class fallback of a workspace
 *    whose sources omit net.minecraft (the scenario of the inspect-minecraft
 *    workspace fallback tests).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import { buildClassFile } from "../helpers/classfile.ts";
import { withEnv, withGlobalFetch } from "../helpers/env.ts";
import { mockJavaRunner } from "../helpers/java-runner-mock.ts";
import { buildInnerJarBytes, createShellJar } from "../helpers/nested-jar.ts";
import { seedIndexedArtifact } from "../helpers/seed-artifact.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";
import { createError, ERROR_CODES } from "../../src/errors.ts";
import { minecraftLibraryLookup } from "../../src/source-resolver.ts";
import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { ALIAS_TOOL_INVENTORY } from "../../src/tools/inventory.ts";
import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import { RESOLUTION_TOOL_SPECS } from "../../src/tools/families/resolution.ts";
import { finalizeNextActions } from "../../src/tools/next-actions.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import { DETAIL_LEVELS } from "../../src/tools/schemas.ts";
import { translateServiceSuggestedCall } from "../../src/tools/translation.ts";
import { buildCatalogWarnings } from "../../src/tools/warnings.ts";
import type { CatalogRuntime, CatalogServices } from "../../src/tools/types.ts";
import { startCatalogSession, type CatalogSession, type SessionFrame } from "./catalog-session.ts";

const root = mkdtempSync(join(tmpdir(), "catalog-resolution-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");
process.env.MCP_LOCAL_M2 = join(root, "m2");
process.env.MCP_FETCH_RETRIES = "0";
process.env.MCP_FETCH_TIMEOUT_MS = "1000";
process.env.GRADLE_USER_HOME = join(root, "gradle-home");
// This file calls 8.x tool names, which the server registers only with MCP_DEPRECATED_TOOLS=on.
process.env.MCP_DEPRECATED_TOOLS = "on";

const MANIFEST_URL = "https://manifest.test/version_manifest_v2.json";
process.env.MCP_VERSION_MANIFEST_URL = MANIFEST_URL;
const APPROX_VERSION = "1.21.11";
const LOOM_VERSION = "1.21.10";
const VERSION_JSON_URL = `https://manifest.test/versions/${APPROX_VERSION}.json`;
const CLIENT_JAR_URL = `https://manifest.test/downloads/client-${APPROX_VERSION}.jar`;
const clientJarPath = join(root, "client.jar");
let clientJarBytes: Buffer = Buffer.alloc(0);
const LOOM_VERSION_JSON_URL = `https://manifest.test/versions/${LOOM_VERSION}.json`;
const LOOM_CLIENT_JAR_URL = `https://manifest.test/downloads/client-${LOOM_VERSION}.jar`;
/** The exact-version test turns this on; every other test sees 1.21.10's metadata as a 404. */
let serveLoomVersion = false;

// The source service captures `fetch` when it is first built, which happens
// on the first tool call of this file; everything outside the stub is a 404.
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url === MANIFEST_URL) {
    return new Response(
      JSON.stringify({
        latest: { release: APPROX_VERSION, snapshot: "25w40a" },
        versions: [
          { id: "25w40a", type: "snapshot", url: "https://manifest.test/versions/25w40a.json" },
          { id: APPROX_VERSION, type: "release", url: VERSION_JSON_URL },
          { id: LOOM_VERSION, type: "release", url: LOOM_VERSION_JSON_URL },
          { id: "1.21.9", type: "release", url: "https://manifest.test/versions/1.21.9.json" }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  if (url === VERSION_JSON_URL) {
    return new Response(JSON.stringify({
      id: APPROX_VERSION,
      downloads: { client: { url: CLIENT_JAR_URL } },
      libraries: [{ name: "org.example.shipped:gfx:3.3.3" }, { name: "org.example.shipped:solo:1.0" }]
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }
  if (url === CLIENT_JAR_URL) {
    return new Response(clientJarBytes, { status: 200 });
  }
  if (serveLoomVersion && url === LOOM_VERSION_JSON_URL) {
    return new Response(JSON.stringify({ id: LOOM_VERSION, downloads: { client: { url: LOOM_CLIENT_JAR_URL } } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }
  if (serveLoomVersion && url === LOOM_CLIENT_JAR_URL) {
    return new Response(clientJarBytes, { status: 200 });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

const jarPath = join(root, "jars", "fixture-lib-1.0.0.jar");
const approxProject = join(root, "approx-workspace");
const dependencyProject = join(root, "dependency-workspace");

const ALIAS_NAME_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(${ALIAS_TOOL_INVENTORY.map((entry) => entry.name).join("|")})(?![A-Za-z0-9_-])`
);
const FALLBACK_SENTENCE = "suggested call payload failed schema validation; using fallback examples";

type Envelope = {
  result?: Record<string, any>;
  error?: Record<string, any> & { fieldErrors?: Array<Record<string, any>> };
  meta: Record<string, any> & {
    warnings?: Array<{ code: string; severity: string; message: string }>;
    nextActions?: Array<{ tool: string; params: Record<string, unknown>; reason?: string; template?: true }>;
    pagination?: { hasMore: boolean; nextCursor?: string };
    truncation?: Array<{ field: string; limitedBy: string }>;
  };
};

let session: CatalogSession;

before(async () => {
  mkdirSync(join(root, "jars"), { recursive: true });
  await createJar(jarPath, {
    "com/example/FixtureWidget.class": buildClassFile({ internalName: "com/example/FixtureWidget" }),
    "com/example/FixtureGadget.class": buildClassFile({ internalName: "com/example/FixtureGadget" }),
    "com/example/other/FixtureWidget.class": buildClassFile({ internalName: "com/example/other/FixtureWidget" })
  });
  await createJar(join(root, "jars", "fixture-lib-1.0.0-sources.jar"), {
    "com/example/FixtureWidget.java": "package com.example;\npublic class FixtureWidget {\n  int size;\n}\n",
    "com/example/FixtureGadget.java": "package com.example;\npublic class FixtureGadget {}\n",
    "com/example/other/FixtureWidget.java": "package com.example.other;\npublic class FixtureWidget {}\n"
  });

  const m2Version = join(root, "m2", "com", "example", "dep-lib", "1.0.0");
  mkdirSync(m2Version, { recursive: true });
  await createJar(join(m2Version, "dep-lib-1.0.0.jar"), {
    "com/example/dep/DepWidget.class": buildClassFile({ internalName: "com/example/dep/DepWidget" })
  });
  await createJar(join(m2Version, "dep-lib-1.0.0-sources.jar"), {
    "com/example/dep/DepWidget.java": "package com.example.dep;\npublic class DepWidget {}\n"
  });
  mkdirSync(dependencyProject, { recursive: true });
  writeFileSync(join(dependencyProject, "gradle.properties"), "dep_lib_version=1.0.0\n", "utf8");

  const loomCache = join(approxProject, ".gradle", "loom-cache");
  mkdirSync(loomCache, { recursive: true });
  await createJar(join(loomCache, `minecraft-${LOOM_VERSION}-merged-sources.jar`), {
    "net/minecraft/world/level/block/Blocks.java": "package net.minecraft.world.level.block;\npublic class Blocks {}"
  });
  await createJar(clientJarPath, {
    "net/minecraft/world/level/block/Blocks.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
  });
  clientJarBytes = readFileSync(clientJarPath);

  session = await startCatalogSession(CATALOG_TOOL_SPECS);
});

after(async () => {
  await session.close();
  globalThis.fetch = originalFetch;
});

function envelopeOf(frame: SessionFrame): { envelope: Envelope; isError: boolean; text: string } {
  assert.equal(frame.error, undefined, "a tool reply is a result, not a JSON-RPC error");
  const result = frame.result as { content: Array<{ text: string }>; structuredContent: Envelope; isError?: boolean };
  return { envelope: result.structuredContent, isError: result.isError === true, text: result.content[0]!.text };
}

/**
 * Calls a catalog tool. Every reply names the catalog tool (positive control)
 * and no 8.x tool, carries no internal fallback sentence, and publishes only
 * executable next actions for catalog tools or flagged templates.
 */
async function catalog(name: string, args: unknown) {
  const reply = envelopeOf(await session.callTool(name, args));
  assert.equal(reply.envelope.meta.tool, name);
  assert.ok(reply.text.includes(`"${name}"`), "positive control: the catalog tool name is in the reply");
  assert.doesNotMatch(reply.text, ALIAS_NAME_PATTERN, `no 8.x tool name in the ${name} reply: ${reply.text}`);
  assert.equal(reply.text.includes(FALLBACK_SENTENCE), false);
  for (const action of reply.envelope.meta.nextActions ?? []) {
    assert.ok(RESOLUTION_TOOL_SPECS.some((spec) => spec.name === action.tool), `${action.tool} is a catalog tool`);
    if (action.template !== true) {
      assert.deepEqual(finalizeNextActions([action]), [action], `next action ${JSON.stringify(action)} validates`);
    }
  }
  return reply;
}

async function eightX(name: string, args: unknown) {
  return envelopeOf(await session.callTool(name, args));
}

function specOf(name: string) {
  const spec = RESOLUTION_TOOL_SPECS.find((entry) => entry.name === name);
  assert.ok(spec, `${name} is a resolution spec`);
  return spec;
}

/** Checks the reply status against the tool's declared subset, when the reply carries one. */
function assertDeclaredStatus(name: string, result: Record<string, any> | undefined): void {
  if (result?.status !== undefined) {
    assert.ok(specOf(name).statuses.includes(result.status), `${name} status ${result.status} is declared`);
  }
}

let jarArtifactId = "";

test("version-list matches list-versions on the same manifest", async () => {
  const args = { includeSnapshots: true, limit: 2 };
  const { envelope } = await catalog("version-list", args);
  const legacy = (await eightX("list-versions", args)).envelope.result!;
  const entry = (type: string) => (version: { id: string; unobfuscated: boolean }) => ({
    version: version.id,
    type,
    unobfuscated: version.unobfuscated,
    cached: legacy.cached.includes(version.id)
  });
  // Releases first, then snapshots, each in manifest (newest-first) order.
  assert.deepEqual(envelope.result!.versions, [
    ...legacy.releases.map(entry("release")),
    ...legacy.snapshots.map(entry("snapshot"))
  ]);
  assert.ok(legacy.releases.length > 0 && legacy.snapshots.length > 0, "positive control: both types are listed");
  assert.deepEqual(envelope.result!.latest, legacy.latest);
  assert.deepEqual(envelope.result!.cached, legacy.cached);
  assert.equal(envelope.result!.totalAvailable, legacy.totalAvailable);
});

test("artifact-resolve matches resolve-artifact and every detail level keeps the artifact", async () => {
  const levels: Record<string, Record<string, any>> = {};
  for (const detail of DETAIL_LEVELS) {
    const { envelope } = await catalog("artifact-resolve", { target: { kind: "jar", jarPath }, detail });
    assert.ok(envelope.result?.artifact, `detail ${detail} keeps result.artifact`);
    assertDeclaredStatus("artifact-resolve", envelope.result);
    levels[detail] = envelope.result!.artifact;
  }
  const legacy = (await eightX("resolve-artifact", { target: { kind: "jar", value: jarPath }, detail: "full" }))
    .envelope.result!;
  jarArtifactId = legacy.artifactId;
  for (const key of ["artifactId", "version", "mappingApplied", "origin", "isDecompiled", "qualityFlags"]) {
    assert.deepEqual(levels.summary![key], legacy[key], `summary ${key}`);
  }
  assert.deepEqual(levels.standard!.artifactContents, legacy.artifactContents);
  assert.deepEqual(levels.full!.sampleEntries, legacy.sampleEntries);
  assert.equal(levels.full!.provenance?.resolvedFrom?.origin, legacy.provenance.resolvedFrom.origin);
  assert.equal("artifactContents" in levels.summary!, false, "summary leaves out the contents summary");
  assert.equal("provenance" in levels.standard!, false, "provenance is kept only at full");
  assert.equal("provenance" in levels.summary!, false);
});

test("artifact-index matches index-artifact for a reused artifact", async () => {
  const { envelope } = await catalog("artifact-index", {
    target: { kind: "artifact", artifactId: jarArtifactId },
    force: true
  });
  const legacy = (await eightX("index-artifact", { artifactId: jarArtifactId, force: true })).envelope.result!;
  const artifact = envelope.result!.artifact;
  assert.equal(artifact.artifactId, legacy.artifactId);
  assert.equal(artifact.reindexed, legacy.reindexed);
  assert.equal(artifact.reason, legacy.reason);
  assert.deepEqual(artifact.counts, legacy.counts);
  assert.equal(artifact.mappingApplied, legacy.mappingApplied);
  assert.equal("versionApproximated" in artifact, false, "an exact artifact is reused as plain success");
  assert.equal(envelope.meta.warnings?.some((warning) => warning.code === "version-mismatch") ?? false, false);
});

test("file-list matches list-artifact-files page by page and its next page is a valid file-list call", async () => {
  const first = await catalog("file-list", {
    target: { kind: "artifact", artifactId: jarArtifactId },
    prefix: "com/example/",
    limit: 2
  });
  const legacyFirst = (await eightX("list-artifact-files", { artifactId: jarArtifactId, prefix: "com/example/", limit: 2 }))
    .envelope.result!;
  assert.deepEqual(first.envelope.result!.files, legacyFirst.items);
  assert.deepEqual(first.envelope.meta.pagination, { hasMore: true, nextCursor: legacyFirst.nextCursor });
  assert.equal(first.envelope.result!.artifact.artifactId, jarArtifactId);

  const next = first.envelope.meta.nextActions?.find((action) => action.tool === "file-list");
  assert.ok(next, "a next-page action is offered");
  assert.equal(next.params.cursor, legacyFirst.nextCursor);
  const second = await catalog("file-list", next.params);
  const legacySecond = (await eightX("list-artifact-files", {
    artifactId: jarArtifactId,
    prefix: "com/example/",
    limit: 2,
    cursor: legacyFirst.nextCursor
  })).envelope.result!;
  assert.deepEqual(second.envelope.result!.files, legacySecond.items);
  assert.equal(second.envelope.meta.pagination?.hasMore, legacySecond.nextCursor !== undefined);

  const full = await catalog("file-list", {
    target: { kind: "artifact", artifactId: jarArtifactId },
    prefix: "com/example/",
    limit: 3
  });
  assert.equal(full.envelope.result!.files.length, 3);
  assert.deepEqual(full.envelope.meta.pagination, { hasMore: false });
  assert.equal(full.envelope.meta.nextActions?.some((action) => action.tool === "file-list") ?? false, false);
});

test("file-read matches get-artifact-file and reports a maxBytes cut in meta.truncation", async () => {
  const filePath = "com/example/FixtureWidget.java";
  const { envelope } = await catalog("file-read", { target: { kind: "jar", jarPath }, filePath });
  const legacy = (await eightX("get-artifact-file", { target: { kind: "jar", value: jarPath }, filePath })).envelope.result!;
  assert.equal(envelope.result!.content, legacy.content);
  assert.equal(envelope.result!.contentBytes, legacy.contentBytes);
  assert.equal(envelope.result!.artifact.artifactId, jarArtifactId);
  assert.equal(envelope.meta.truncation, undefined);

  const cut = await catalog("file-read", { target: { kind: "artifact", artifactId: jarArtifactId }, filePath, maxBytes: 10 });
  const legacyCut = (await eightX("get-artifact-file", { artifactId: jarArtifactId, filePath, maxBytes: 10 })).envelope.result!;
  assert.equal(legacyCut.truncated, true);
  assert.equal(cut.envelope.result!.content, legacyCut.content);
  assert.deepEqual(cut.envelope.meta.truncation, [{ field: "content", limitedBy: "maxBytes" }]);
  assert.equal("truncated" in cut.envelope.result!, false, "no truncation flag inside result");
});

test("target locators are trimmed, and a whitespace-only locator fails naming its path", async () => {
  const padded = await catalog("file-read", {
    target: { kind: "artifact", artifactId: `  ${jarArtifactId}  ` },
    filePath: " com/example/FixtureWidget.java "
  });
  assert.equal(padded.envelope.error, undefined, JSON.stringify(padded.envelope.error));
  assert.equal(padded.envelope.result!.artifact.artifactId, jarArtifactId);
  assert.match(padded.envelope.result!.content, /class FixtureWidget/);

  const blank = await catalog("file-list", { target: { kind: "jar", jarPath: "   " } });
  assert.equal(blank.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.ok(blank.envelope.error?.fieldErrors?.some((entry) => entry.path === "target.jarPath"));
});

test("class-find namesOnly reads the selected binary jar and bundled classes without resolving sources", async () => {
  const dir = mkdtempSync(join(root, "names-only-"));
  const jarPath = join(dir, "shell.jar");
  const target = { kind: "jar", jarPath };
  const entry = "META-INF/jars/lib.jar";
  await createShellJar(jarPath, { "META-INF/jars/broken.jar": Buffer.from([1]), [entry]: await buildInnerJarBytes({
    "lib/Api.class": Buffer.from([1]),
    "own/Api.class": Buffer.from([1]),
    "lib/Outer$Inner.class": Buffer.from([1]),
    "lib/Outer$1Local.class": Buffer.from([1]),
    "META-INF/versions/17/other/Api.class": Buffer.from([1]),
    "lib/$Types.class": Buffer.from([1]),
    "a$b/C.class": Buffer.from([1]),
    "BOOT-INF/classes/lib/Boot.class": Buffer.from([1]),
    "WEB-INF/classes/lib/Web.class": Buffer.from([1]),
    "lib/Outer/Inner.class": Buffer.from([1]),
    "module-info.class": Buffer.from([1])
  }) }, { extraEntries: { "own/Api.class": Buffer.from([1]) } });
  await createJar(join(dir, "shell-sources.jar"), { "other/Api.java": "package other; public class Api {}" });
  const runtime = {
    ...injectedRuntime({ resolveArtifact: () => assert.fail("should bypass artifact resolution") } as unknown as CatalogServices),
    config: buildTestConfig(dir)
  };
  const find = async (className: string, limit = 20) => (await runCatalogTool(specOf("class-find"), {
    target, className, namesOnly: true, limit
  }, runtime)).structuredContent as Envelope;
  const found = await find("Api");
  assert.deepEqual(found.result, {
    status: "ambiguous", classes: [
      { className: "own.Api", binaryOnly: true },
      { className: "lib.Api", binaryOnly: true }
    ]
  });
  assert.equal(found.meta.truncation, undefined);
  const cut = await find("Api", 1);
  assert.equal(cut.result!.status, "ambiguous");
  assert.equal(cut.result!.classes.length, 1);
  assert.deepEqual(cut.meta.truncation, [{ field: "classes", limitedBy: "limit" }]);
  for (const query of ["Outer$Inner", "lib.Outer$Inner"]) {
    assert.deepEqual((await find(query)).result, {
      status: "ok", classes: [{ className: "lib.Outer$Inner", binaryOnly: true }]
    });
  }
  assert.equal((await find("$Types")).result!.classes[0].className, "lib.$Types");
  assert.equal((await find("a$b.C")).result!.status, "ok");
  for (const query of ["Inner", "lib.Outer.Inner"]) {
    assert.deepEqual((await find(query)).result!.classes.map((c: { className: string }) => c.className).sort(),
      ["lib.Outer$Inner", "lib.Outer.Inner"]);
  }
  for (const query of ["Boot", "Web", "Types", "a.b.C", "1Local", "module-info", "other.Api"]) {
    assert.equal((await find(query)).result!.status, "not_found");
  }
});

test("member-list follows namesOnly into a rebuilt shell with unchanged sibling sources", async () => {
  const dir = mkdtempSync(join(root, "shell-members-"));
  const target = { kind: "jar", jarPath: join(dir, "shell.jar") };
  await createJar(join(dir, "shell-sources.jar"), { "own/Main.java": "package own;\npublic class Main {}" });
  const bytecode = (internalName: string, name: string) => buildClassFile({
    internalName, fields: [{ name, descriptor: "I", accessFlags: 1 }]
  });
  for (const field of ["first", "replacement"]) {
    const inner = await buildInnerJarBytes({
      "lib/Api.class": bytecode("lib/Api", field),
      "own/Main.class": bytecode("own/Main", "shadow")
    });
    await createShellJar(target.jarPath, { "META-INF/jars/lib.jar": inner }, {
      extraEntries: { "own/Main.class": bytecode("own/Main", "outer") }
    });
    const found = await catalog("class-find", { target, className: "Api", namesOnly: true });
    assert.equal(found.envelope.result?.classes[0].className, "lib.Api");
    const { envelope } = await catalog("member-list", { target, classes: ["lib.Api", "own.Main", "lib.Missing"] });
    const [api, main, missing] = envelope.result!.items;
    assert.equal(api.status, "ok");
    assert.equal(api.members.fields[0].name, field);
    assert.equal(main.members.fields[0].name, "outer");
    assert.equal(missing.status, "not_found");
  }
});

test("member-list distinguishes exact bundled binary names from dotted alternatives", async () => {
  const dir = mkdtempSync(join(root, "shell-binary-names-"));
  const target = { kind: "jar", jarPath: join(dir, "shell.jar") };
  await createJar(join(dir, "shell-sources.jar"), { "own/Main.java": "package own;\npublic class Main {}" });
  const inner = (internalName: string) => buildInnerJarBytes({
    [internalName + ".class"]: buildClassFile({ internalName }),
    "lib/Duplicate.class": buildClassFile({ internalName: "lib/Duplicate" })
  });
  await createShellJar(target.jarPath, {
    "META-INF/jars/a.jar": await inner("lib/Outer/Inner"),
    "META-INF/jars/b.jar": await inner("lib/Outer$Inner")
  });
  const { envelope } = await catalog("member-list", {
    target, classes: ["lib.Outer$Inner", "lib.Outer.Inner", "lib.Duplicate"], detail: "full"
  });
  const [nested, top, duplicate] = envelope.result!.items;
  assert.equal(duplicate.status, "ambiguous");
  assert.equal(nested.status, "ok");
  assert.equal(nested.provenance.nestedJar.entryName, "META-INF/jars/b.jar");
  assert.equal(top.provenance.nestedJar.entryName, "META-INF/jars/a.jar");
});

test("class-find namesOnly is a strict local jar option without mapping", async () => {
  const target = { kind: "artifact", artifactId: "unused" };
  for (const [args, field] of [
    [{ target, namesOnly: true }, "namesOnly"],
    [{ target, namesOnly: "true" }, "namesOnly"],
    [{ target: { kind: "jar", jarPath: "unused.jar" }, namesOnly: true, mapping: "mojang" }, "mapping"]
  ] as const) {
    const { envelope } = await catalog("class-find", { ...args, className: "FixtureGadget" });
    assert.equal(envelope.error?.code, ERROR_CODES.INVALID_INPUT);
    assert.ok(envelope.error?.fieldErrors?.some((item) => item.path === field));
  }
  const { envelope } = await catalog("class-find", {
    target: { kind: "jar", jarPath }, className: "FixtureGadget", namesOnly: false
  });
  assert.ok(envelope.result!.artifact.artifactId);
  assert.ok(envelope.result!.classes[0].filePath);
});

test("class-find namesOnly skips Java on a cold ordinary jar and reports exact truncation at the cap", async () => {
  const dir = mkdtempSync(join(root, "names-cold-"));
  const jarPath = join(dir, "many.jar");
  const target = { kind: "jar", jarPath };
  const runs = mockJavaRunner(async () => assert.fail("Java should not run"));
  const entries = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`pkg${i}/Item.class`, Buffer.from([1])]));
  await createJar(jarPath, entries);
  const find = async () => (await catalog("class-find", { target, className: "Item", namesOnly: true, limit: 200 })).envelope;
  const full = await find();
  assert.equal(full.result?.classes.length, 200);
  assert.equal(full.meta.truncation, undefined);
  await createJar(jarPath, { ...entries, "extra/Item.class": Buffer.from([1]) });
  const cut = await find();
  assert.equal(cut.result?.classes.length, 200);
  assert.deepEqual(cut.meta.truncation, [{ field: "classes", limitedBy: "limit" }]);
  assert.equal(runs.calls.length, 0);
  writeFileSync(jarPath, "invalid archive");
  assert.equal((await find()).error?.code, ERROR_CODES.JAR_NOT_FOUND);
});

test("class-find matches find-class and reports ok, ambiguous and not_found", async () => {
  const target = { kind: "artifact", artifactId: jarArtifactId };
  const cases: Array<[string, string]> = [
    ["FixtureGadget", "ok"],
    ["FixtureWidget", "ambiguous"],
    ["NoSuchFixtureClass", "not_found"]
  ];
  for (const [className, status] of cases) {
    const { envelope } = await catalog("class-find", { target, className });
    const legacy = (await eightX("find-class", { artifactId: jarArtifactId, className })).envelope.result!;
    assert.equal(envelope.result!.status, status, className);
    assertDeclaredStatus("class-find", envelope.result);
    assert.deepEqual(
      envelope.result!.classes.map((entry: { className: string }) => entry.className),
      legacy.matches.map((match: { qualifiedName: string }) => match.qualifiedName)
    );
    assert.equal(envelope.meta.truncation, undefined, `${className}: nothing was cut`);
  }

  // Two matches with limit 1: one class is returned, the name stays ambiguous and the cut is reported.
  const cut = await catalog("class-find", { target, className: "FixtureWidget", limit: 1 });
  const legacyCut = (await eightX("find-class", { artifactId: jarArtifactId, className: "FixtureWidget", limit: 1 }))
    .envelope.result!;
  assert.equal(cut.envelope.result!.status, "ambiguous");
  assert.deepEqual(
    cut.envelope.result!.classes.map((entry: { className: string }) => entry.className),
    legacyCut.matches.map((match: { qualifiedName: string }) => match.qualifiedName)
  );
  assert.deepEqual(cut.envelope.meta.truncation, [{ field: "classes", limitedBy: "limit" }]);

  // A limit that holds every match cuts nothing.
  const both = await catalog("class-find", { target, className: "FixtureWidget", limit: 2 });
  assert.equal(both.envelope.result!.status, "ambiguous");
  assert.equal(both.envelope.result!.classes.length, 2);
  assert.equal(both.envelope.meta.truncation, undefined);
  const single = await catalog("class-find", { target, className: "FixtureGadget", limit: 1 });
  assert.equal(single.envelope.result!.status, "ok");
  assert.equal(single.envelope.meta.truncation, undefined);
});

test("class-find at the service's 200-match cap reports a full page as possibly cut", async () => {
  const servicesWith = (available: number): CatalogServices =>
    ({
      resolveArtifact: async (input: any) => ({
        artifactId: "artifact-many",
        origin: "local-jar",
        isDecompiled: false,
        requestedMapping: "obfuscated",
        mappingApplied: "obfuscated",
        version: "1.21.10",
        provenance: { target: input.target, resolvedAt: "", resolvedFrom: { origin: "local-jar" }, transformChain: [] },
        qualityFlags: [],
        artifactContents: { sourceKind: "source-jar", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
        warnings: []
      }),
      // Like the service: at most min(limit, 200) matches, `total` counting the returned ones.
      findClassIncludingNested: async (input: { limit?: number }) => {
        const count = Math.min(available, input.limit ?? 20, 200);
        const matches = Array.from({ length: count }, (_, index) => ({
          qualifiedName: `p${index}.Widget`,
          filePath: `p${index}/Widget.java`,
          line: 1,
          symbolKind: "class"
        }));
        return { matches, total: matches.length, warnings: [] };
      }
    }) as unknown as CatalogServices;
  const request = { target: { kind: "version", version: "1.21.10" }, className: "Widget", limit: 200 };

  const full = (await runCatalogTool(specOf("class-find"), request, injectedRuntime(servicesWith(200))))
    .structuredContent as Envelope;
  assert.equal(full.result!.classes.length, 200);
  assert.deepEqual(full.meta.truncation, [{ field: "classes", limitedBy: "limit" }]);

  const partial = (await runCatalogTool(specOf("class-find"), request, injectedRuntime(servicesWith(150))))
    .structuredContent as Envelope;
  assert.equal(partial.result!.classes.length, 150);
  assert.equal(partial.result!.status, "ambiguous");
  assert.equal(partial.meta.truncation, undefined);
});

test("file-read retains the restricted Gradle scan warning when the inferred jar is missing", async () => {
  const home = join(root, "restricted-home");
  mkdirSync(home);
  mkdirSync(join(root, "gradle-home/caches/modules-2/files-2.1/org.demo/missing/1"), { recursive: true });
  await withEnv({ HOME: home, USERPROFILE: home }, async () => {
    const target = { kind: "dependency", group: "org.demo", name: "missing", projectPath: home };
    const { envelope } = await catalog("file-read", { target, filePath: "fabric.mod.json" });
    assert.equal(envelope.error?.code, ERROR_CODES.SOURCE_NOT_FOUND);
    assert.ok(envelope.meta.warnings?.some(({ message }) => message.includes(home) && message.includes("projectPath")));
  });
});

test("a dependency target reads its version from target.projectPath or takes dependencyVersion", async () => {
  const fromProject = await catalog("file-read", {
    target: { kind: "dependency", group: "com.example", name: "dep-lib", projectPath: dependencyProject },
    filePath: "com/example/dep/DepWidget.java"
  });
  const legacy = await eightX("get-artifact-file", {
    target: { kind: "dependency", group: "com.example", name: "dep-lib", versionFromProject: true },
    projectPath: dependencyProject,
    filePath: "com/example/dep/DepWidget.java"
  });
  assert.equal(fromProject.isError, false);
  assert.equal(fromProject.envelope.result!.content, legacy.envelope.result!.content);

  const explicit = await catalog("class-find", {
    target: { kind: "dependency", group: "com.example", name: "dep-lib", dependencyVersion: "1.0.0" },
    className: "DepWidget"
  });
  assert.deepEqual(explicit.envelope.result!.classes.map((entry: { className: string }) => entry.className), [
    "com.example.dep.DepWidget"
  ]);
  assert.equal(explicit.envelope.result!.artifact.artifactId, fromProject.envelope.result!.artifact.artifactId);

  const neither = await catalog("class-find", {
    target: { kind: "dependency", group: "com.example", name: "dep-lib" },
    className: "DepWidget"
  });
  assert.equal(neither.envelope.error?.code, "ERR_INVALID_INPUT");
  const fieldError = neither.envelope.error?.fieldErrors?.find((entry) => entry.path === "target.dependencyVersion");
  assert.ok(fieldError, "the missing version is named by its path");
  assert.match(fieldError.message, /dependencyVersion/);
  assert.match(fieldError.message, /projectPath/);

  // The resolver's own check of the version is reported under the catalog name.
  const unsafe = await catalog("class-find", {
    target: { kind: "dependency", group: "com.example", name: "dep-lib", dependencyVersion: "../bad" },
    className: "DepWidget"
  });
  assert.equal(unsafe.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.deepEqual(unsafe.envelope.error?.fieldErrors?.map((entry) => entry.path), ["target.dependencyVersion"]);
});

test("the Fabric API retry opens the declared version even when the project property is only a prefix", async () => {
  const projectPath = join(root, "fabric-project");
  const group = "net.fabricmc.fabric-api";
  const module = { kind: "dependency", group, name: "fabric-screen-api-v1" };
  const name = "fabric-api";
  const version = "0.116.0+1.21.1";
  mkdirSync(projectPath);
  writeFileSync(join(projectPath, "gradle.properties"), "fabric_api_version=0.116.0\n");
  writeFileSync(join(projectPath, "build.gradle"), `modImplementation "${group}:${name}:${version}"`);
  const dir = join(root, "m2", "net", "fabricmc", name, name, version);
  mkdirSync(dir, { recursive: true });
  await createShellJar(join(dir, `${name}-${version}.jar`), {
    "META-INF/jars/fabric-screen-api-v1-1.0.jar": await buildInnerJarBytes({
      "demo/Screen.class": buildClassFile({ internalName: "demo/Screen" })
    })
  });

  const { envelope } = await catalog("artifact-resolve", { target: { ...module, projectPath } });
  assert.equal(envelope.error?.code, "ERR_DEPENDENCY_VERSION_UNRESOLVED");
  assert.ok(envelope.error.detail.includes(`${group}:${name}:${version}`), envelope.error.detail);
  const [retry] = envelope.meta.nextActions!;
  assert.deepEqual(retry.params, { target: { kind: "dependency", group, name, dependencyVersion: version } });
  assert.equal((await catalog(retry.tool, retry.params)).isError, false);
  const finding = await catalog("class-find", { target: { ...module, projectPath }, className: "Screen" });
  assert.equal(finding.envelope.meta.nextActions![0]!.tool, "artifact-resolve");
  assert.deepEqual(finding.envelope.meta.nextActions![0]!.params, retry.params, "another artifact is not the failed call's target");
  const legacy = await eightX("resolve-artifact", { target: module, projectPath });
  const [first] = legacy.envelope.error!.exampleCalls;
  assert.deepEqual(first.params, { target: { kind: "dependency", group, name, version }, projectPath });
  assert.equal((await eightX(first.tool, first.params)).isError, false);
});

test("an uncached module points first to a runnable umbrella target for listing, finding and reading", async () => {
  const projectPath = join(root, "bundle-project");
  const group = "org.example.bundle";
  const name = "bundle";
  const version = "4.2+game";
  const module = { kind: "dependency", group, name: "widget-api" };
  const target = { kind: "dependency", group, name };
  mkdirSync(projectPath);
  writeFileSync(join(projectPath, "build.gradle"), `implementation "${group}:${name}:${version}"`);
  const pom = join(root, "gradle-home/caches/modules-2/files-2.1", group, name, version, "hash");
  mkdirSync(pom, { recursive: true });
  writeFileSync(join(pom, `${name}-${version}.pom`),
    `<dependency><groupId>${group}</groupId><artifactId>${module.name}</artifactId><version>1.7</version></dependency>`);
  const dir = join(root, "m2", "org", "example", name, name, version);
  mkdirSync(dir, { recursive: true });
  const entry = "META-INF/jars/widget-api-1.7.jar";
  await createShellJar(join(dir, `${name}-${version}.jar`), {
    [entry]: await buildInnerJarBytes({
      "demo/Widget.class": buildClassFile({ internalName: "demo/Widget" }),
      "demo/Widget.java": "package demo;\npublic class Widget { int bundled; }"
    })
  });

  const { envelope } = await catalog("artifact-resolve", { target: { ...module, projectPath } });
  assert.equal(envelope.error?.code, "ERR_DEPENDENCY_VERSION_UNRESOLVED");
  assert.ok(envelope.error.detail.includes(`${group}:${name}:${version}`), envelope.error.detail);
  const actions = envelope.meta.nextActions!;
  assert.deepEqual(actions.map(({ tool, params, template }) => ({ tool, params, template })), [
    { tool: "artifact-resolve", params: { target: { ...target, projectPath } }, template: undefined },
    { tool: "artifact-resolve", params: { target: { ...module, dependencyVersion: "<your-version>" } }, template: true }
  ]);
  const [retry] = actions;
  assert.match(retry.reason!, /can bundle.*widget-api/);
  assert.match(retry.reason!, /class-find.*source-read.*file-list.*entries: "jar"/);
  assert.match(retry.reason!, /META-INF\/jars\/.*version/);
  assert.equal((await catalog(retry.tool, retry.params)).isError, false);
  const finding = await catalog("class-find", { target: { ...module, projectPath }, className: "Widget" });
  assert.deepEqual(finding.envelope.meta.nextActions!.map(({ tool, params, template }) => ({ tool, params, template })), [
    { tool: "artifact-resolve", params: retry.params, template: undefined },
    {
      tool: "class-find",
      params: { target: { ...module, projectPath, dependencyVersion: "<your-version>" }, className: "Widget" },
      template: true
    }
  ]);
  const listed = await catalog("file-list", { ...retry.params, entries: "jar" });
  assert.ok(listed.envelope.result?.files.includes(entry));
  const found = await catalog("class-find", { ...retry.params, className: "Widget" });
  assert.equal(found.envelope.result?.classes[0].className, "demo.Widget");
  const read = envelopeOf(await session.callTool("source-read", { ...retry.params, classes: ["demo.Widget"], mode: "full" }));
  assert.match(read.envelope.result?.items[0].sourceText, /bundled/);

  const legacy = await eightX("resolve-artifact", { target: module, projectPath });
  assert.equal(legacy.envelope.error?.code, "ERR_DEPENDENCY_VERSION_UNRESOLVED");
  const [first, second] = legacy.envelope.error!.exampleCalls;
  assert.equal(first.tool, "resolve-artifact");
  assert.deepEqual(first.params, { target, projectPath });
  assert.match(first.reason, /find-class.*get-class-source.*provenance\.nestedJars/);
  assert.deepEqual(second.params, { target: { ...module, version: "<your-version>" }, projectPath });
  assert.equal((await eightX(first.tool, first.params)).isError, false);
  assert.ok(first.reason.includes('include: ["provenance"]'));
  const resolved = await eightX(first.tool, { ...first.params, include: ["provenance"] });
  assert.deepEqual(resolved.envelope.result?.provenance.nestedJars, [entry]);
  const legacyFind = await eightX("find-class", { ...first.params, className: "Widget" });
  assert.equal(legacyFind.envelope.result?.matches[0].qualifiedName, "demo.Widget");
  const legacyRead = await eightX("get-class-source", { ...first.params, className: "demo.Widget", mode: "full" });
  assert.equal(legacyRead.envelope.result?.sourceText, read.envelope.result?.items[0].sourceText);
});

test("a failed call on an ambiguous library that Minecraft ships is offered again with the shipped version", async () => {
  const projectPath = join(root, "shipped-library-project");
  const group = "org.example.shipped";
  const name = "gfx";
  const target = { kind: "dependency", group, name, projectPath };
  mkdirSync(projectPath);
  writeFileSync(join(projectPath, "gradle.properties"), `minecraft_version=${APPROX_VERSION}\n`);
  for (const version of ["3.3.3", "3.4.1"]) {
    mkdirSync(join(root, "gradle-home/caches/modules-2/files-2.1", group, name, version), { recursive: true });
  }
  const dir = join(root, "m2", "org", "example", "shipped", name, "3.3.3");
  mkdirSync(dir, { recursive: true });
  await createJar(join(dir, `${name}-3.3.3.jar`), {
    "demo/Gfx.class": buildClassFile({ internalName: "demo/Gfx" })
  });
  await createJar(join(dir, `${name}-3.3.3-sources.jar`), {
    "demo/Gfx.java": "package demo;\npublic class Gfx { java.util.List<Gfx> parts; }\n"
  });

  // The query's own angle brackets are not a placeholder.
  for (const [tool, request] of [
    ["class-find", { target, className: "Gfx", limit: 5 }],
    ["source-search", { target, query: "List<Gfx>", intent: "text" }]
  ] as const) {
    const failed = envelopeOf(await session.callTool(tool, request)).envelope;
    assert.equal(failed.error?.code, "ERR_DEPENDENCY_VERSION_UNRESOLVED", JSON.stringify(failed));
    assert.ok(failed.error.detail.endsWith(` Minecraft ${APPROX_VERSION} ships ${group}:${name}:3.3.3.`), failed.error.detail);
    const actions = failed.meta.nextActions!;
    assert.deepEqual(actions.map((action) => ({ tool: action.tool, params: action.params, template: action.template })), [
      { tool, params: { ...request, target: { ...target, dependencyVersion: "3.3.3" } }, template: undefined },
      { tool, params: { ...request, target: { ...target, dependencyVersion: "<your-version>" } }, template: true }
    ]);
    const retried = envelopeOf(await session.callTool(actions[0]!.tool, actions[0]!.params));
    assert.equal(retried.isError, false, retried.text);
    assert.match(JSON.stringify(retried.envelope.result), /demo[./]Gfx/);
  }
});

test("a library read at the only cached version warns that Minecraft ships another one", async () => {
  const projectPath = join(root, "solo-library-project");
  const group = "org.example.shipped";
  const name = "solo";
  mkdirSync(projectPath);
  writeFileSync(join(projectPath, "gradle.properties"), `minecraft_version=${APPROX_VERSION}\n`);
  mkdirSync(join(root, "gradle-home/caches/modules-2/files-2.1", group, name, "2.0"), { recursive: true });
  const dir = join(root, "m2", "org", "example", "shipped", name, "2.0");
  mkdirSync(dir, { recursive: true });
  await createJar(join(dir, `${name}-2.0-sources.jar`), { "demo/Solo.java": "package demo;\npublic class Solo {}\n" });

  const { envelope } = await catalog("class-find", {
    target: { kind: "dependency", group, name, projectPath },
    className: "Solo"
  });
  assert.equal(envelope.result?.classes[0].className, "demo.Solo", JSON.stringify(envelope));
  assert.deepEqual(envelope.meta.warnings, [{
    code: "dependency_version_mismatch",
    severity: "warning",
    message: `${group}:${name} resolved to 2.0, the only version in Gradle's module cache, but Minecraft ${APPROX_VERSION} ships 1.0. ` +
      "To read that one, name its version explicitly in the target."
  }]);
});

const PROJECT_VERSION_HINT_OPENING = "If you want the version this project uses, omit dependencyVersion";
const PROJECT_VERSION_HINT_CLOSING =
  ": the version is then read from the project. A library module can have its own version, different from its umbrella artifact's.";

test("a dependency version the caller wrote that is not found says how to use the project's version", async () => {
  const withoutProject = await catalog("class-find", {
    target: { kind: "dependency", group: "com.example", name: "dep-lib", dependencyVersion: "9.9.9" },
    className: "DepWidget"
  });
  assert.equal(withoutProject.envelope.error?.code, "ERR_SOURCE_NOT_FOUND", JSON.stringify(withoutProject.envelope));
  assert.ok(
    withoutProject.envelope.error!.hints!.join(" ").endsWith(
      `${PROJECT_VERSION_HINT_OPENING} and pass projectPath${PROJECT_VERSION_HINT_CLOSING}`
    ),
    JSON.stringify(withoutProject.envelope.error)
  );

  const withProject = await catalog("class-find", {
    target: { kind: "dependency", group: "com.example", name: "dep-lib", dependencyVersion: "9.9.9", projectPath: dependencyProject },
    className: "DepWidget"
  });
  assert.equal(withProject.envelope.error?.code, "ERR_SOURCE_NOT_FOUND", JSON.stringify(withProject.envelope));
  const hint = withProject.envelope.error!.hints!.join(" ");
  assert.ok(hint.endsWith(`${PROJECT_VERSION_HINT_OPENING}${PROJECT_VERSION_HINT_CLOSING}`), hint);
  assert.doesNotMatch(hint, /pass projectPath/, "the target already carries projectPath");
});

test("a library that Mojang's failing repository leaves without original sources says so, and an error names that repository", async (t) => {
  t.after(() => minecraftLibraryLookup.reset());
  const dir = mkdtempSync(join(root, "failing-library-host-"));
  const vineflowerJarPath = join(dir, "vineflower.jar");
  writeFileSync(vineflowerJarPath, "PK");
  await createJar(join(dir, "m2/com/mojang/demo-lib/1.0/demo-lib-1.0.jar"), {
    "demo/Demo.class": buildClassFile({ internalName: "demo/Demo" })
  });
  mockJavaRunner(async ({ args }) => {
    mkdirSync(join(args.at(-1)!, "demo"), { recursive: true });
    writeFileSync(join(args.at(-1)!, "demo/Demo.java"), "package demo;\npublic class Demo {}");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const service = new SourceService(buildTestConfig(dir, {
    vineflowerJarPath, minecraftLibraryRepo: "https://libraries.minecraft.net", sourceRepos: ["https://repo.example.test"]
  }));
  const runtime = { ...injectedRuntime(service), config: service.config };
  const call = async (tool: string, params: Record<string, unknown>) =>
    (await runCatalogTool(CATALOG_TOOL_SPECS.find((entry) => entry.name === tool)!, params, runtime)).structuredContent as Envelope;
  const target = { kind: "coordinate", coordinate: "com.mojang:demo-lib:1.0" };
  const failing = (async (input: string | URL | Request) =>
    new Response("", { status: String(input).startsWith("https://libraries.minecraft.net/") ? 503 : 404 })) as typeof fetch;

  await withGlobalFetch(failing, async () => {
    for (const [tool, params] of [["member-list", { classes: ["demo.Demo"] }], ["source-read", { classes: ["demo.Demo"] }]] as const) {
      const reply = await call(tool, { target, ...params });
      assert.equal(reply.result?.items[0].status, "ok", JSON.stringify(reply));
      assert.deepEqual(reply.meta.warnings, [{
        code: "original-sources-unavailable",
        severity: "info",
        message:
          "The original sources of com.mojang:demo-lib:1.0 could not be fetched from Mojang's repository, so its local JAR is used instead. " +
          "The same target can later return the original sources, under another artifactId and with other line numbers. " +
          "To keep reading the local JAR, target this reply's artifactId."
      }], tool);
    }

    const declined = (await call("artifact-resolve", { target, allowDecompile: false })).error!;
    assert.equal(declined.code, "ERR_REPO_FETCH_FAILED");
    assert.deepEqual(declined.hints, [
      "Mojang's repository (https://libraries.minecraft.net) is currently unavailable. " +
        "Repeat the call in about a minute to get the original sources, or allow decompilation to read the local JAR."
    ]);

    const missing = (await call("class-find", {
      target: { kind: "dependency", group: "com.mojang", name: "demo-lib", dependencyVersion: "2.0" },
      className: "Demo"
    })).error!;
    assert.equal(missing.code, "ERR_REPO_FETCH_FAILED");
    assert.deepEqual(missing.hints, [
      "Mojang's repository (https://libraries.minecraft.net) answered with HTTP status 503. Repeat the call later."
    ], "no advice about the version, which may well exist");
  });
});

test("a binary-only dependency with decompilation disabled gets source recovery advice for the requested version", async () => {
  const dir = join(root, "m2", "com", "example", "binary-dep", "1.0");
  mkdirSync(dir, { recursive: true });
  await createJar(join(dir, "binary-dep-1.0.jar"), {
    "example/Dep.class": buildClassFile({ internalName: "example/Dep" })
  });
  const { envelope } = await catalog("artifact-resolve", {
    target: { kind: "dependency", group: "com.example", name: "binary-dep", dependencyVersion: "1.0" },
    allowDecompile: false
  });
  assert.equal(envelope.error?.code, "ERR_SOURCE_NOT_FOUND");
  const hints = envelope.error.hints.join(" ");
  assert.match(hints, /decompil/i);
  assert.doesNotMatch(hints, /omit dependencyVersion/);
});

test("the project-version hint follows an existing hint and is left out for other targets and errors", async () => {
  const notFound = (nextAction?: string) =>
    createError({
      code: ERROR_CODES.SOURCE_NOT_FOUND,
      message: 'No source or binary artifact was found for "com.example:dep-lib:9.9.9".',
      details: { coordinate: "com.example:dep-lib:9.9.9", reason: "coordinate-artifact-not-found", ...(nextAction !== undefined ? { nextAction } : {}) }
    });
  const failingWith = (error: Error) =>
    injectedRuntime({
      resolveArtifact: async () => {
        throw error;
      }
    } as unknown as CatalogServices);
  const errorOf = async (target: Record<string, unknown>, error: Error) =>
    ((await runCatalogTool(specOf("class-find"), { target, className: "DepWidget" }, failingWith(error))).structuredContent as Envelope)
      .error!;
  const explicit = { kind: "dependency", group: "com.example", name: "dep-lib", dependencyVersion: "9.9.9" };

  const kept = await errorOf(explicit, notFound("Check the repository configuration."));
  assert.deepEqual(kept.hints, [
    `Check the repository configuration. ${PROJECT_VERSION_HINT_OPENING} and pass projectPath${PROJECT_VERSION_HINT_CLOSING}`
  ]);

  const fromProject = await errorOf({ kind: "dependency", group: "com.example", name: "dep-lib", projectPath: "/project" }, notFound());
  assert.equal(fromProject.code, "ERR_SOURCE_NOT_FOUND");
  assert.equal(fromProject.hints, undefined, "no version was written, so the version already came from the project");

  const coordinate = await errorOf({ kind: "coordinate", coordinate: "com.example:dep-lib:9.9.9" }, notFound());
  assert.equal(coordinate.hints, undefined, "a coordinate target has no dependencyVersion to omit");

  const unstable = await errorOf(
    explicit,
    createError({ code: ERROR_CODES.REPO_FETCH_FAILED, message: "No source or binary artifact was found due to unstable repository responses." })
  );
  assert.equal(unstable.code, "ERR_REPO_FETCH_FAILED");
  assert.equal(unstable.hints, undefined, "a repository failure does not show that the version is wrong");
});

test("a strict version request fails like resolve-artifact and offers the non-strict artifact-resolve call", async () => {
  const request = {
    target: { kind: "version", version: APPROX_VERSION, projectPath: approxProject },
    mapping: "mojang",
    strictVersion: true
  };
  const { envelope, isError } = await catalog("artifact-resolve", request);
  const legacy = (await eightX("resolve-artifact", {
    target: { kind: "version", value: APPROX_VERSION },
    projectPath: approxProject,
    mapping: "mojang",
    strictVersion: true
  })).envelope.error!;
  assert.equal(isError, true);
  assert.equal(legacy.suggestedCall?.tool, "resolve-artifact", "positive control: the service suggestion exists");
  for (const key of ["code", "retryClass", "issueOrigin"]) {
    assert.equal(envelope.error?.[key], legacy[key], key);
  }
  assert.equal("suggestedCall" in envelope.error!, false);
  // The retry keeps the request's mapping and projectPath: without the mapping
  // it would resolve another artifact than the approximated Mojang source.
  assert.deepEqual(envelope.meta.nextActions, [
    {
      tool: "artifact-resolve",
      params: { target: { kind: "version", version: APPROX_VERSION, projectPath: approxProject }, mapping: "mojang", strictVersion: false }
    }
  ]);
  const retried = await catalog("artifact-resolve", envelope.meta.nextActions![0]!.params);
  assert.equal(retried.isError, false, JSON.stringify(retried.envelope.error));
  assert.equal(retried.envelope.result!.artifact.versionApproximated, true);
  assert.equal(retried.envelope.result!.artifact.mappingApplied, "mojang");
});

test("a version served by approximation is never plain success", async () => {
  const target = { kind: "version", version: APPROX_VERSION, projectPath: approxProject };
  const resolved = await catalog("artifact-resolve", { target, mapping: "mojang" });
  assert.equal(resolved.envelope.error, undefined, JSON.stringify(resolved.envelope.error));
  const artifact = resolved.envelope.result!.artifact;
  assert.equal(artifact.versionApproximated, true);
  assert.equal(artifact.requestedVersion, APPROX_VERSION);
  assert.equal(artifact.version, LOOM_VERSION);
  const mismatch = resolved.envelope.meta.warnings?.filter((warning) => warning.code === "version-mismatch") ?? [];
  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0]!.severity, "warning");
  assert.match(mismatch[0]!.message, new RegExp(`Minecraft ${LOOM_VERSION.replace(/\./g, "\\.")}`));
  assert.equal(
    resolved.envelope.meta.warnings?.some((warning) => warning.message.includes("does not contain exact version string")),
    false,
    "the resolver's own approximation sentence is replaced by the structured warning"
  );
  assert.equal(
    resolved.envelope.meta.warnings?.some((warning) =>
      warning.message.startsWith("Resolved source-backed artifact from Loom cache candidate:")
    ),
    false,
    "the routine Loom resolution notice is left out"
  );

  // Reusing the returned artifactId names no version, so it reports the
  // served version and no approximation.
  const reused = await catalog("file-read", {
    target: { kind: "artifact", artifactId: artifact.artifactId },
    filePath: "net/minecraft/world/level/block/Blocks.java"
  });
  assert.equal(reused.envelope.error, undefined, JSON.stringify(reused.envelope.error));
  assert.deepEqual(reused.envelope.result!.artifact, {
    artifactId: artifact.artifactId,
    version: LOOM_VERSION,
    mappingApplied: artifact.mappingApplied
  });
  assert.equal(reused.envelope.meta.warnings?.some((warning) => warning.code === "version-mismatch") ?? false, false);

  const misplaced = await catalog("artifact-resolve", { target, version: LOOM_VERSION });
  assert.equal(misplaced.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.equal(misplaced.envelope.error?.fieldErrors?.[0]?.path, "version");
});

test("an artifactId shared by an approximated and an exact version reports the served version on reuse, in either order", async (t) => {
  const blocksPath = "net/minecraft/world/level/block/Blocks.java";
  const orders: Array<[string, string[]]> = [
    ["approx-first", [APPROX_VERSION, LOOM_VERSION]],
    ["exact-first", [LOOM_VERSION, APPROX_VERSION]]
  ];
  const idsByOrder: string[] = [];
  serveLoomVersion = true;
  try {
    for (const [order, versions] of orders) {
      // A subtest per order, so one order failing still runs the other.
      await t.test(order, async () => {
        // Each order gets its own Loom cache, so its first resolve stores a fresh artifact.
        const project = join(root, `shared-artifact-${order}`);
        const loomCache = join(project, ".gradle", "loom-cache");
        mkdirSync(loomCache, { recursive: true });
        await createJar(join(loomCache, `minecraft-${LOOM_VERSION}-merged-sources.jar`), {
          [blocksPath]: `package net.minecraft.world.level.block;\n// ${order}\npublic class Blocks {}`
        });
        const ids: string[] = [];
        for (const version of versions) {
          const resolved = await catalog("artifact-resolve", {
            target: { kind: "version", version, projectPath: project },
            mapping: "mojang"
          });
          assert.equal(resolved.envelope.error, undefined, `${order} ${version}: ${JSON.stringify(resolved.envelope.error)}`);
          const fresh = resolved.envelope.result!.artifact;
          // Positive control: artifact-resolve still discloses its own request.
          assert.equal(fresh.versionApproximated === true, version === APPROX_VERSION, `${order} ${version}: artifact-resolve`);
          ids.push(fresh.artifactId);

          const reused = await catalog("file-read", {
            target: { kind: "artifact", artifactId: fresh.artifactId },
            filePath: blocksPath
          });
          assert.equal(reused.envelope.error, undefined, `${order} ${version}: ${JSON.stringify(reused.envelope.error)}`);
          const artifact = reused.envelope.result!.artifact;
          assert.equal(artifact.version, LOOM_VERSION, `${order} after ${version}: the served version`);
          assert.equal("requestedVersion" in artifact, false, `${order} after ${version}: no requestedVersion`);
          assert.equal("versionApproximated" in artifact, false, `${order} after ${version}: no versionApproximated`);
          assert.equal(
            reused.envelope.meta.warnings?.some((warning) => warning.code === "version-mismatch") ?? false,
            false,
            `${order} after ${version}: no version-mismatch warning`
          );
        }
        assert.equal(ids[0], ids[1], `${order}: both versions share one artifactId`);
        idsByOrder.push(ids[0]!);
      });
    }
  } finally {
    serveLoomVersion = false;
  }
  assert.notEqual(idsByOrder[0], idsByOrder[1], "each order resolved its own artifact");
});

test("every resolution tool validates its examples and rejects unknown and misspelled keys", async () => {
  for (const spec of RESOLUTION_TOOL_SPECS) {
    for (const example of spec.examples) {
      const reply = await catalog(spec.name, example);
      assert.notEqual(reply.envelope.error?.code, "ERR_INVALID_INPUT", `${spec.name} example ${JSON.stringify(example)}`);
      for (const action of reply.envelope.meta.nextActions ?? []) {
        if (action.template !== true) {
          assert.equal(JSON.stringify(action.params).includes('"version":"latest"'), false, `${spec.name}: no "latest" call`);
        }
      }
    }
    const example = spec.examples[0]!;

    const unknownTop = await catalog(spec.name, { ...example, bogusKey: 1 });
    assert.equal(unknownTop.envelope.error?.code, "ERR_INVALID_INPUT");
    assert.ok(unknownTop.envelope.error?.fieldErrors?.some((entry) => entry.path === "bogusKey"), spec.name);

    if (example.target !== undefined) {
      const unknownTarget = await catalog(spec.name, {
        ...example,
        target: { ...(example.target as Record<string, unknown>), bogusKey: 1 }
      });
      assert.equal(unknownTarget.envelope.error?.code, "ERR_INVALID_INPUT");
      assert.ok(
        unknownTarget.envelope.error?.fieldErrors?.some((entry) => entry.path === "target.bogusKey"),
        `${spec.name} names target.bogusKey`
      );
    }

    const shape = (spec.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    const key = Object.keys(shape)[0]!;
    const nearMiss = key.slice(0, 1) + key.slice(2);
    const { [key]: original, ...rest } = example as Record<string, unknown>;
    const misspelled = await catalog(spec.name, { ...rest, [nearMiss]: original ?? 1 });
    assert.equal(misspelled.envelope.error?.code, "ERR_INVALID_INPUT");
    const suggestion = misspelled.envelope.error?.fieldErrors?.find((entry) => entry.path === nearMiss);
    assert.ok(suggestion?.suggestions?.includes(key), `${spec.name}: "${nearMiss}" suggests "${key}"`);
  }
});

test("an unknown artifactId fails with the code get-artifact-file reports and offers an artifact-resolve template with a version placeholder", async () => {
  const request = { target: { kind: "artifact", artifactId: "artifact-id" }, filePath: "a/B.java" };
  const { envelope } = await catalog("file-read", request);
  const legacy = (await eightX("get-artifact-file", { artifactId: "artifact-id", filePath: "a/B.java" })).envelope.error!;
  assert.equal(envelope.error?.code, legacy.code);
  assert.equal(legacy.suggestedCall?.params?.target?.value, "latest", "positive control: the service suggests \"latest\"");
  const template = envelope.meta.nextActions?.find((action) => action.tool === "artifact-resolve");
  assert.deepEqual(template, {
    tool: "artifact-resolve",
    params: { target: { kind: "version", version: "<version>" } },
    reason: "Pick a Minecraft version from version-list and put it in place of <version>.",
    template: true
  });
});

test("the Loom resolution notice is routine and left out, while an actionable warning stays", () => {
  const warnings = buildCatalogWarnings(
    [
      "Resolved source-backed artifact from Loom cache candidate: /home/user/mod/.gradle/loom-cache/minecraft-1.21.10-merged-sources.jar.",
      "Source coverage does not include net.minecraft for /x/sources.jar; class lookups may fall back to the binary artifact."
    ],
    "artifact-resolve"
  );
  assert.deepEqual(
    warnings.map((warning) => warning.message),
    ["Source coverage does not include net.minecraft for /x/sources.jar; class lookups may fall back to the binary artifact."]
  );
});

test("artifact-resolve forwards its resolution options to the resolver", async () => {
  let received: Record<string, unknown> | undefined;
  const services = {
    resolveArtifact: async (input: Record<string, unknown>) => {
      received = input;
      return {
        artifactId: "artifact-options",
        origin: "local-jar",
        isDecompiled: false,
        requestedMapping: "mojang",
        mappingApplied: "mojang",
        version: "1.21.10",
        provenance: { target: { kind: "version", value: "1.21.10" }, resolvedAt: "", resolvedFrom: { origin: "local-jar" }, transformChain: [] },
        qualityFlags: [],
        artifactContents: { sourceKind: "source-jar", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
        warnings: []
      };
    }
  } as unknown as CatalogServices;
  const reply = await runCatalogTool(
    specOf("artifact-resolve"),
    {
      target: { kind: "version", version: "1.21.10", projectPath: "/w", scope: "merged" },
      mapping: "mojang",
      sourcePriority: "maven-first",
      allowDecompile: false,
      gradleUserHome: "/g",
      preferProjectVersion: true,
      strictVersion: false
    },
    injectedRuntime(services)
  );
  assert.equal((reply.structuredContent as Envelope).result?.artifact?.artifactId, "artifact-options");
  assert.deepEqual(received, {
    target: { kind: "version", value: "1.21.10" },
    projectPath: "/w",
    scope: "merged",
    mapping: "mojang",
    sourcePriority: "maven-first",
    allowDecompile: false,
    gradleUserHome: "/g",
    preferProjectVersion: true,
    strictVersion: false,
    includeSampleEntries: false
  });
});

test("service suggestions naming the replaced 8.x tools become valid catalog calls", () => {
  const cases: Array<[{ tool: string; params: Record<string, unknown> }, { tool: string; params: Record<string, unknown> }]> = [
    [{ tool: "list-versions", params: {} }, { tool: "version-list", params: {} }],
    [
      { tool: "resolve-artifact", params: { target: { kind: "workspace" }, projectPath: "/w", mapping: "mojang" } },
      { tool: "artifact-resolve", params: { target: { kind: "workspace", projectPath: "/w" }, mapping: "mojang" } }
    ],
    [
      { tool: "resolve-artifact", params: { target: { kind: "jar", value: "/j.jar" }, mapping: "mojang", scope: "merged", projectPath: "/w" } },
      { tool: "artifact-resolve", params: { target: { kind: "jar", jarPath: "/j.jar" }, mapping: "mojang" } }
    ],
    [
      {
        tool: "resolve-artifact",
        params: { target: { kind: "dependency", group: "g", name: "n", versionFromProject: true }, projectPath: "/w" }
      },
      { tool: "artifact-resolve", params: { target: { kind: "dependency", group: "g", name: "n", projectPath: "/w" } } }
    ],
    [
      { tool: "list-artifact-files", params: { artifactId: "a1", limit: 50 } },
      { tool: "file-list", params: { target: { kind: "artifact", artifactId: "a1" }, limit: 50 } }
    ],
    [
      { tool: "get-artifact-file", params: { artifactId: "a1", filePath: "a/B.java" } },
      { tool: "file-read", params: { target: { kind: "artifact", artifactId: "a1" }, filePath: "a/B.java" } }
    ],
    [
      { tool: "find-class", params: { className: "Blocks", artifactId: "a1" } },
      { tool: "class-find", params: { target: { kind: "artifact", artifactId: "a1" }, className: "Blocks" } }
    ]
  ];
  for (const [service, expected] of cases) {
    const translated = translateServiceSuggestedCall(service);
    assert.deepEqual(translated, expected, service.tool);
    assert.deepEqual(finalizeNextActions([translated!]), [expected], `${expected.tool} call validates`);
  }
  assert.deepEqual(
    translateServiceSuggestedCall({ tool: "resolve-artifact", params: { target: { kind: "version", value: "latest" } } }),
    {
      tool: "artifact-resolve",
      params: { target: { kind: "version", version: "<version>" } },
      reason: "Pick a Minecraft version from version-list and put it in place of <version>.",
      template: true
    },
    "\"latest\" names no version, so the call is a template"
  );
  assert.equal(
    translateServiceSuggestedCall({ tool: "resolve-artifact", params: { mapping: "obfuscated" } }),
    undefined,
    "a suggestion without a target has no catalog form"
  );
});

test("every target-taking tool reports an approximated version in result.artifact", async () => {
  const services = {
    resolveArtifact: async (input: any) => ({
      artifactId: "artifact-approx",
      origin: "local-jar",
      isDecompiled: false,
      requestedMapping: "obfuscated",
      mappingApplied: "obfuscated",
      version: APPROX_VERSION,
      provenance: {
        target: input.target,
        resolvedAt: "",
        resolvedFrom: { origin: "local-jar" },
        transformChain: [],
        versionApproximation: { requestedVersion: APPROX_VERSION, sourceJarPath: "/loom/minecraft-sources.jar" }
      },
      qualityFlags: ["version-approximated"],
      artifactContents: { sourceKind: "source-jar", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
      warnings: []
    }),
    indexArtifact: async () => ({
      artifactId: "artifact-approx",
      reindexed: false,
      reason: "already_current",
      counts: { files: 0, symbols: 0, ftsRows: 0 },
      indexedAt: "",
      durationMs: 0,
      mappingApplied: "obfuscated"
    }),
    listArtifactFiles: async () => ({ items: [], mappingApplied: "obfuscated", warnings: [] }),
    getArtifactFile: async () => ({ filePath: "a/B.java", content: "", contentBytes: 0, truncated: false, mappingApplied: "obfuscated" }),
    findClassIncludingNested: async () => ({ matches: [], total: 0, warnings: [] })
  } as unknown as CatalogServices;
  const runtime = injectedRuntime(services);
  const target = { kind: "version", version: APPROX_VERSION };
  const requests: Array<[string, Record<string, unknown>]> = [
    ["artifact-resolve", { target }],
    ["artifact-index", { target }],
    ["file-list", { target }],
    ["file-read", { target, filePath: "a/B.java" }],
    ["class-find", { target, className: "B" }]
  ];
  for (const [name, args] of requests) {
    const envelope = (await runCatalogTool(specOf(name), args, runtime)).structuredContent as Envelope;
    const artifact = envelope.result?.artifact;
    assert.equal(artifact?.versionApproximated, true, name);
    assert.equal(artifact?.requestedVersion, APPROX_VERSION, name);
    assert.equal("version" in artifact, false, `${name}: an unknown served version is not reported as the requested one`);
    const mismatch = envelope.meta.warnings?.find((warning) => warning.code === "version-mismatch");
    assert.equal(mismatch?.severity, "warning", name);
    assert.match(mismatch!.message, /another version/);
  }
});

/** Injected services for a workspace whose sources omit net.minecraft. */
function partialWorkspaceServices(calls: { checkSymbolExists: number }): CatalogServices {
  return {
    resolveArtifact: async (input: any) => ({
      artifactId: "artifact-partial",
      artifactAlias: "partial",
      origin: "local-jar",
      isDecompiled: false,
      requestedMapping: "mojang",
      mappingApplied: "mojang",
      version: "1.21.10",
      binaryJarPath: "/cache/minecraft-merged-1.21.10.jar",
      provenance: { target: input.target, resolvedAt: "", resolvedFrom: { origin: "local-jar" }, transformChain: [] },
      qualityFlags: ["source-backed", "partial-source-no-net-minecraft"],
      artifactContents: {
        sourceKind: "source-jar",
        indexedContentKinds: ["java-source"],
        resourcesIncluded: false,
        sourceCoverage: "partial"
      },
      warnings: ["Source coverage does not include net.minecraft."]
    }),
    getArtifact: (artifactId: string) => ({
      artifactId,
      origin: "local-jar",
      isDecompiled: false,
      requestedMapping: "mojang",
      mappingApplied: "mojang",
      version: "1.21.10",
      binaryJarPath: "/cache/minecraft-merged-1.21.10.jar",
      qualityFlags: ["source-backed", "partial-source-no-net-minecraft"]
    }),
    reportedArtifactNamespace: () => "mojang",
    findClassIncludingNested: async () => ({
      matches: [],
      total: 0,
      warnings: [
        "Artifact source coverage is partial and excludes net.minecraft; returning non-vanilla matches would be misleading."
      ],
      suggestedCall: { tool: "find-class", params: { className: "Item", artifactId: "artifact-partial" } }
    }),
    checkSymbolExists: async (input: any) => {
      calls.checkSymbolExists += 1;
      assert.equal(input.kind, "class");
      assert.equal(input.name, "net.minecraft.world.item.Item");
      assert.equal(input.sourceMapping, "mojang");
      assert.equal(input.version, "1.21.10");
      return {
        resolved: true,
        status: "resolved",
        querySymbol: { kind: "class", name: input.name, symbol: input.name },
        resolvedSymbol: { kind: "class", name: input.name, symbol: input.name },
        candidates: [],
        candidateCount: 1,
        warnings: []
      };
    }
  } as unknown as CatalogServices;
}

function injectedRuntime(services: CatalogServices): CatalogRuntime {
  return {
    heavyGate: heavyToolExecutionGate,
    isHeavy: () => false,
    recordToolCall: () => {},
    sqlitePath: process.env.MCP_SQLITE_PATH!,
    services
  };
}

test("class-find confirms a vanilla class in the binary jar for every target whose sources omit net.minecraft", async () => {
  const calls = { checkSymbolExists: 0 };
  const services = partialWorkspaceServices(calls);
  const readArtifact = services.getArtifact;
  let targetReads = 0;
  const runtime = injectedRuntime({
    ...services,
    getArtifact: (artifactId) => {
      targetReads += 1;
      return readArtifact(artifactId);
    }
  });
  const targets = [
    { kind: "workspace", projectPath: "/workspace/demo-mod" },
    { kind: "version", version: "1.21.10" },
    { kind: "artifact", artifactId: "artifact-partial" }
  ];
  for (const target of targets) {
    const reply = await runCatalogTool(specOf("class-find"), { target, className: "net.minecraft.world.item.Item" }, runtime);
    const envelope = reply.structuredContent as Envelope;
    const label = target.kind;
    assert.equal(envelope.result!.status, "ok", label);
    assert.deepEqual(envelope.result!.classes, [{ className: "net.minecraft.world.item.Item", binaryOnly: true }], label);
    assert.equal(envelope.result!.artifact.artifactId, "artifact-partial", label);
    assert.ok(envelope.meta.warnings?.some((warning) => warning.code === "binary-fallback"), label);
    assert.equal(envelope.meta.nextActions, undefined, `${label}: the source suggestion is dropped once the class is confirmed`);
  }
  assert.equal(calls.checkSymbolExists, targets.length);
  assert.equal(targetReads, 1);
});

test("class-find offers no source-read follow-up that names a class by its simple name", async () => {
  const services = {
    ...partialWorkspaceServices({ checkSymbolExists: 0 }),
    findClassIncludingNested: async (input: any) => ({
      matches: [],
      total: 0,
      warnings: ["Artifact source coverage is partial and excludes net.minecraft."],
      suggestedCall: {
        tool: "get-class-source",
        params: { className: input.className, target: { kind: "artifact", artifactId: "artifact-partial" }, mode: "metadata" }
      }
    }),
    checkSymbolExists: async (input: any) => ({
      resolved: false,
      status: "not_found",
      querySymbol: { kind: "class", name: input.name, symbol: input.name },
      candidates: [],
      candidateCount: 0,
      warnings: []
    })
  } as unknown as CatalogServices;
  const runtime = injectedRuntime(services);
  for (const className of ["Blocks", "net.minecraft.world.level.block.Blocks"]) {
    const reply = await runCatalogTool(specOf("class-find"), { target: { kind: "version", version: "1.21.10" }, className }, runtime);
    const envelope = reply.structuredContent as Envelope;
    assert.equal(envelope.result!.status, "not_found", className);
    const reads = (envelope.meta.nextActions ?? []).filter((action) => action.tool === "source-read");
    if (className.includes(".")) {
      assert.deepEqual(reads.map((action) => action.params.classes), [[className]], "a qualified name keeps its follow-up");
    } else {
      assert.deepEqual(reads, [], `no follow-up with the simple name: ${JSON.stringify(envelope.meta.nextActions)}`);
    }
  }
});

test("class-find points a qualified loader or library class missing from a Minecraft artifact to its dependency target", async () => {
  const runtime = injectedRuntime({
    resolveArtifact: async (input: any) => ({
      artifactId: "artifact-26-3", origin: "decompiled", isDecompiled: true, requestedMapping: "obfuscated",
      mappingApplied: "obfuscated", version: "26.3",
      provenance: {
        target: input.target, resolvedAt: "", resolvedFrom: { origin: "decompiled", version: "26.3" }, transformChain: [],
        unobfuscatedRuntime: true
      },
      qualityFlags: ["decompiled"],
      artifactContents: { sourceKind: "decompiled", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
      warnings: []
    }),
    findClassIncludingNested: async () => ({ matches: [], total: 0, warnings: [] })
  } as unknown as CatalogServices);
  const find = async (className: string, projectPath?: string) => (await runCatalogTool(specOf("class-find"), {
    target: { kind: "version", version: "26.3", ...(projectPath !== undefined ? { projectPath } : {}) }, className
  }, runtime)).structuredContent as Envelope;
  const fabricClass = "net.fabricmc.fabric.api.event.lifecycle.v1.ServerChunkEvents";

  for (const projectPath of ["/ws", undefined]) {
    const envelope = await find(fabricClass, projectPath);
    assert.equal(envelope.result!.status, "not_found");
    const warning = envelope.meta.warnings?.find((entry) => entry.code === "library-class");
    assert.match(warning?.message ?? "", /group "net\.fabricmc\.fabric-api" and name "fabric-api"/, JSON.stringify(envelope.meta));
    const action = { tool: "class-find", params: {
      target: { kind: "dependency", group: "net.fabricmc.fabric-api", name: "fabric-api", projectPath: projectPath ?? "<project-path>" },
      className: fabricClass,
      limit: 20
    } };
    assert.deepEqual(envelope.meta.nextActions!.map(({ tool, params, template }) => ({ tool, params, ...(template ? { template } : {}) })), [
      projectPath === undefined ? { ...action, template: true } : action
    ]);
    if (projectPath !== undefined) assert.deepEqual(finalizeNextActions(envelope.meta.nextActions!), envelope.meta.nextActions);
  }

  // javax.annotation (JSR-305) and com.sun.jna (JNA) are Maven libraries, not the Java platform.
  for (const className of ["org.example.lib.Widget", "javax.annotation.Nullable", "com.sun.jna.Native"]) {
    const library = await find(className, "/ws");
    assert.equal(library.meta.nextActions?.[0]?.template, true, `${className}: ${JSON.stringify(library.meta)}`);
    assert.deepEqual(library.meta.nextActions![0]!.params.target, { kind: "dependency", group: "<group>", name: "<name>", projectPath: "/ws" }, className);
  }

  // A simple name, which could be any package's, Minecraft's own packages and
  // the Java platform's packages, which no Maven dependency holds, keep today's reply.
  for (const className of [
    "ServerChunkEvents", "net.minecraft.world.level.storage.Missing", "com.mojang.Missing",
    "java.lang.String", "jdk.internal.misc.Unsafe", "sun.misc.Unsafe"
  ]) {
    const envelope = await find(className, "/ws");
    assert.equal(envelope.result!.status, "not_found", className);
    assert.equal(envelope.meta.warnings?.some((entry) => entry.code === "library-class") ?? false, false, className);
    assert.equal(envelope.meta.nextActions, undefined, className);
  }
});

test("class-find routes a library class to its dependency with the caller's limit and drops the service's read of the same artifact", async () => {
  const runtime = injectedRuntime({
    resolveArtifact: async (input: any) => ({
      artifactId: "artifact-26-3", origin: "decompiled", isDecompiled: true, requestedMapping: "obfuscated",
      mappingApplied: "obfuscated", version: "26.3",
      provenance: {
        target: input.target, resolvedAt: "", resolvedFrom: { origin: "decompiled", version: "26.3" }, transformChain: [],
        unobfuscatedRuntime: true
      },
      qualityFlags: ["decompiled"],
      artifactContents: { sourceKind: "decompiled", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
      warnings: []
    }),
    // The service's own advice for a miss: read the class from the same artifact.
    findClassIncludingNested: async (input: any) => ({
      matches: [], total: 0, warnings: [],
      suggestedCall: {
        tool: "get-class-source",
        params: { className: input.className, target: { kind: "artifact", artifactId: "artifact-26-3" }, mode: "metadata" }
      }
    })
  } as unknown as CatalogServices);
  const find = async (className: string) => (await runCatalogTool(specOf("class-find"), {
    target: { kind: "version", version: "26.3", projectPath: "/ws" }, className, limit: 5
  }, runtime)).structuredContent as Envelope;

  const fabricClass = "net.fabricmc.fabric.api.event.lifecycle.v1.ServerChunkEvents";
  const routed = await find(fabricClass);
  assert.deepEqual(routed.meta.nextActions!.map(({ tool, params }) => ({ tool, params })), [{
    tool: "class-find",
    params: {
      target: { kind: "dependency", group: "net.fabricmc.fabric-api", name: "fabric-api", projectPath: "/ws" },
      className: fabricClass,
      limit: 5
    }
  }], `only the dependency call, keeping limit: ${JSON.stringify(routed.meta.nextActions)}`);
  assert.deepEqual(finalizeNextActions(routed.meta.nextActions!), routed.meta.nextActions);

  // Positive control: a miss with no library route keeps the service's suggestion.
  const minecraft = await find("net.minecraft.world.level.storage.Missing");
  assert.deepEqual(minecraft.meta.nextActions!.map((action) => action.tool), ["source-read"], JSON.stringify(minecraft.meta.nextActions));
});

test("class-find keeps qualified loader matches in partial Loom indexes and skips vanilla advice on a miss", async () => {
  const service = new SourceService(buildTestConfig(mkdtempSync(join(root, "class-find-library-"))));
  const artifactId = "partial-loom";
  const indexedClass = "net.neoforged.neoforge.items.Item";
  const filePath = "net/neoforged/neoforge/items/Item.java";
  seedIndexedArtifact(service, {
    artifactId, origin: "local-jar", requestedMapping: "obfuscated", mappingApplied: "obfuscated",
    version: "1.21.10", qualityFlags: ["source-backed", "partial-source-no-net-minecraft"],
    files: [{ filePath, content: "package net.neoforged.neoforge.items;\npublic class Item {}\n" }],
    symbols: [{ filePath, symbolKind: "class", symbolName: "Item", qualifiedName: indexedClass, line: 2 }]
  });
  let binaryLookups = 0;
  service.checkSymbolExists = async (input) => {
    binaryLookups += 1;
    return {
      resolved: false, status: "not_found", querySymbol: { kind: "class", name: input.name, symbol: input.name },
      candidates: [], candidateCount: 0, warnings: []
    };
  };
  const runtime = injectedRuntime(service);
  const find = async (className: string) => (await runCatalogTool(specOf("class-find"), {
    target: { kind: "artifact", artifactId }, className
  }, runtime)).structuredContent as Envelope;
  const indexed = await find(indexedClass);
  assert.equal(indexed.result?.status, "ok", JSON.stringify(indexed));
  assert.deepEqual(indexed.result?.classes?.map((match: { className: string }) => match.className), [indexedClass]);

  const missing = await find("net.fabricmc.fabric.api.event.Event");
  assert.equal(missing.result?.status, "not_found");
  assert.equal(binaryLookups, 0);
  assert.ok(missing.meta.warnings?.some((warning) => warning.code === "library-class"));
  assert.ok(missing.meta.warnings?.every((warning) => !["partial_coverage", "namespace_fallback"].includes(warning.code)));

  const nested = await find("Entity.RemovalReason");
  assert.equal(nested.result?.status, "not_found");
  assert.equal(nested.meta.warnings?.some((warning) => warning.code === "library-class"), false);
  assert.equal(binaryLookups, 1, "a dotted nested name alone does not establish a library package");
});

test("class-find on a Jar-in-Jar shell that finds nothing describes the own and bundled classes searched and offers the module's own target", async () => {
  const dir = mkdtempSync(join(root, "class-find-shell-"));
  const nestedPath = "META-INF/jars/fabric-api-base-2.0.6.jar";
  const inner = await buildInnerJarBytes({
    "net/fabricmc/fabric/api/base/Base.class": buildClassFile({ internalName: "net/fabricmc/fabric/api/base/Base" })
  });
  const shellJar = join(dir, "shell.jar");
  await createShellJar(shellJar, { [nestedPath]: inner });
  const plainJar = join(dir, "plain.jar");
  await createJar(plainJar, { "com/example/Plain.class": buildClassFile({ internalName: "com/example/Plain" }) });

  const service = new SourceService(buildTestConfig(join(dir, "cache")));
  const seedShell = (artifactId: string, coordinate: string | undefined) => seedIndexedArtifact(service, {
    artifactId, origin: "local-jar", requestedMapping: "obfuscated", mappingApplied: "obfuscated",
    binaryJarPath: shellJar, qualityFlags: ["shell-jar"], ...(coordinate !== undefined ? { coordinate } : {}),
    provenance: {
      target: { kind: "jar", value: shellJar }, resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-jar", binaryJarPath: shellJar }, transformChain: [], nestedJars: [nestedPath]
    },
    files: [], symbols: []
  });
  seedShell("find-shell-umbrella", "net.fabricmc.fabric-api:fabric-api:0.100.0");
  seedShell("find-shell-generic", undefined);
  seedIndexedArtifact(service, {
    artifactId: "find-plain", origin: "local-jar", requestedMapping: "obfuscated", mappingApplied: "obfuscated",
    binaryJarPath: plainJar, qualityFlags: [],
    files: [{ filePath: "com/example/Plain.java", content: "package com.example;\npublic class Plain {}\n" }],
    symbols: [{ filePath: "com/example/Plain.java", symbolKind: "class", symbolName: "Plain", qualifiedName: "com.example.Plain", line: 2 }]
  });
  const runtime = injectedRuntime(service);
  const find = async (artifactId: string, className: string, limit = 20) => (await runCatalogTool(specOf("class-find"), {
    target: { kind: "artifact", artifactId }, className, limit
  }, runtime)).structuredContent as Envelope;
  const shellWarning = (envelope: Envelope) => envelope.meta.warnings?.find((entry) => entry.code === "bundled-modules-only");
  const missing = "ServerChunkEvents";

  // The miss names what was searched and offers the module's own target as a template.
  const umbrella = await find("find-shell-umbrella", missing, 7);
  assert.equal(umbrella.result!.status, "not_found", JSON.stringify(umbrella));
  assert.equal(shellWarning(umbrella)?.severity, "info");
  assert.ok(!umbrella.meta.warnings?.some((w) => w.code === "shell-index-failed"));
  assert.equal(
    shellWarning(umbrella)?.message,
    "This artifact is a Jar-in-Jar shell: the search covered its own classes and the class inventories of the bundled jars it could read " +
      `and found no class named "${missing}". ` +
      "A class of a module that ships outside this artifact has to be searched through that module's own target."
  );
  assert.deepEqual(umbrella.meta.nextActions, [{
    tool: "class-find",
    params: {
      target: { kind: "dependency", group: "net.fabricmc.fabric-api", name: "<fabric-module>", dependencyVersion: "<module-version>" },
      className: missing,
      limit: 7
    },
    reason: "Replace <fabric-module> and <module-version> with the module that supplies the class and its version.",
    template: true
  }]);

  // The same shell recorded without the umbrella's Maven coordinate: the warning, and no template.
  const generic = await find("find-shell-generic", missing);
  assert.equal(generic.result!.status, "not_found");
  assert.ok(shellWarning(generic), JSON.stringify(generic.meta));
  assert.equal((generic.meta.nextActions ?? []).some((action) => action.template === true), false, JSON.stringify(generic.meta));

  const previous = process.env.DEPENDENCY_TARGET_OFF;
  process.env.DEPENDENCY_TARGET_OFF = "1";
  try {
    const off = await find("find-shell-umbrella", missing);
    assert.ok(shellWarning(off), JSON.stringify(off.meta));
    assert.deepEqual(off.meta.nextActions?.map(({ params, template }) => ({ target: params.target, template })), [{
      target: { kind: "coordinate", coordinate: "net.fabricmc.fabric-api:<fabric-module>:<module-version>" },
      template: true
    }]);
  } finally {
    if (previous === undefined) delete process.env.DEPENDENCY_TARGET_OFF;
    else process.env.DEPENDENCY_TARGET_OFF = previous;
  }

  // A class the bundled jars hold is found as before: no warning, no template.
  const found = await find("find-shell-umbrella", "Base");
  assert.equal(found.result!.status, "ok", JSON.stringify(found));
  assert.deepEqual(found.result!.classes.map((match: { className: string }) => match.className), ["net.fabricmc.fabric.api.base.Base"]);
  assert.equal(shellWarning(found), undefined);
  assert.equal((found.meta.nextActions ?? []).some((action) => action.template === true), false, JSON.stringify(found.meta));

  // An ordinary jar's miss carries neither.
  const plain = await find("find-plain", missing);
  assert.equal(plain.result!.status, "not_found");
  assert.equal(shellWarning(plain), undefined);
  assert.equal((plain.meta.nextActions ?? []).some((action) => action.template === true), false, JSON.stringify(plain.meta));
});

test("concurrent cold class-find misses on the same Fabric API shell both describe the bundled search", { timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(root, "class-find-concurrent-shell-"));
  const config = buildTestConfig(dir);
  const version = "0.100.0";
  const localVersion = join(config.localM2Path, "net", "fabricmc", "fabric-api", "fabric-api", version);
  mkdirSync(localVersion, { recursive: true });
  const inner = await buildInnerJarBytes({
    "net/fabricmc/fabric/api/base/Base.class": buildClassFile({ internalName: "net/fabricmc/fabric/api/base/Base" })
  });
  await createShellJar(join(localVersion, `fabric-api-${version}.jar`), { "META-INF/jars/fabric-api-base.jar": inner });

  const service = new SourceService(config);
  const ingest = service.ingestIfNeeded.bind(service);
  const bothReady = Promise.withResolvers<void>();
  let ready = 0;
  let joined = 0;
  t.mock.method(service, "ingestIfNeeded", async (...args: Parameters<typeof ingest>) => {
    // Start both real ingests in adjacent turns so the second joins the first.
    ready += 1;
    if (ready === 2) bothReady.resolve();
    await bothReady.promise;
    if (service.state.inflightArtifactIngests.has(args[0].artifactId)) joined += 1;
    return ingest(...args);
  });

  const runtime = injectedRuntime(service);
  const find = async () => (await runCatalogTool(specOf("class-find"), {
    target: { kind: "coordinate", coordinate: `net.fabricmc.fabric-api:fabric-api:${version}` },
    className: "MissingNestedClass"
  }, runtime)).structuredContent as Envelope;
  const replies = await Promise.all([find(), find()]);

  assert.equal(joined, 1, "the second request must share the first ingest");
  for (const reply of replies) {
    assert.equal(reply.result?.status, "not_found", JSON.stringify(reply));
    assert.ok(reply.meta.warnings?.some((warning) => warning.code === "bundled-modules-only"), JSON.stringify(reply.meta));
    assert.ok(reply.meta.nextActions?.some((action) => action.tool === "class-find" && action.template), JSON.stringify(reply.meta));
  }
});

test("a mapping refusal under allowDecompile false offers recovery calls that keep allowDecompile false", async () => {
  const jarDir = mkdtempSync(join(root, "mapping-recovery-no-decompile-"));
  const binaryOnly = join(jarDir, "binary-only.jar");
  await createJar(binaryOnly, { "com/example/Main.class": buildClassFile({ internalName: "com/example/Main" }) });
  for (const mapping of ["yarn", "intermediary"]) {
    const { envelope } = await catalog("artifact-resolve", {
      target: { kind: "jar", jarPath: binaryOnly }, mapping, allowDecompile: false
    });
    assert.equal(envelope.error?.code, "ERR_MAPPING_NOT_APPLIED", `${mapping}: ${JSON.stringify(envelope)}`);
    const recoveries = (envelope.meta.nextActions ?? []).filter((action) => action.tool === "artifact-resolve");
    assert.ok(recoveries.length > 0, `${mapping}: a recovery call is offered: ${JSON.stringify(envelope.meta)}`);
    for (const action of recoveries) {
      assert.equal(action.params.allowDecompile, false, `${mapping}: replaying it must not decompile: ${JSON.stringify(action)}`);
    }

    // The 8.x alias, served by the same service, keeps the flag in its suggestion too.
    const legacy = (await eightX("resolve-artifact", { target: { kind: "jar", value: binaryOnly }, mapping, allowDecompile: false })).envelope;
    const suggested = (legacy.error as { suggestedCall?: { params: Record<string, unknown> } } | undefined)?.suggestedCall;
    assert.equal(suggested?.params.allowDecompile, false, `${mapping}: ${JSON.stringify(legacy.error)}`);
  }

  // Positive control: without the flag the recovery call carries none.
  const { envelope } = await catalog("artifact-resolve", { target: { kind: "jar", jarPath: binaryOnly }, mapping: "yarn" });
  assert.equal(envelope.error?.code, "ERR_MAPPING_NOT_APPLIED");
  assert.ok((envelope.meta.nextActions ?? []).every((action) => !("allowDecompile" in action.params)), JSON.stringify(envelope.meta));
});

/** Services that record every resolver request and serve one artifact in the namespace asked for. */
function recordingServices(requests: Array<Record<string, unknown>>): CatalogServices {
  return {
    resolveArtifact: async (input: any) => {
      requests.push(input);
      const mapping = input.mapping ?? "obfuscated";
      return {
        artifactId: "artifact-recorded",
        origin: "decompiled",
        isDecompiled: true,
        requestedMapping: mapping,
        mappingApplied: mapping,
        version: input.target.value,
        provenance: { target: input.target, resolvedAt: "", resolvedFrom: { origin: "decompiled" }, transformChain: [] },
        qualityFlags: [],
        artifactContents: { sourceKind: "decompiled-binary", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
        warnings: []
      };
    },
    indexArtifact: async () => ({
      artifactId: "artifact-recorded",
      reindexed: false,
      reason: "already_current",
      counts: { files: 0, symbols: 0, ftsRows: 0 },
      indexedAt: "",
      durationMs: 0
    }),
    listArtifactFiles: async () => ({ items: [], warnings: [] }),
    getArtifactFile: async () => ({ filePath: "a/B.java", content: "", contentBytes: 0, truncated: false }),
    findClassIncludingNested: async () => ({ matches: [], total: 0, warnings: [] }),
    getClassSource: async () => {
      throw new Error("not read in this test");
    },
    getClassMembers: async () => {
      throw new Error("not read in this test");
    },
    searchClassSource: async () => ({ hits: [], warnings: [] })
  } as unknown as CatalogServices;
}

/** Every target-taking tool whose version target is resolved by the catalog, with a request beside the target. */
const VERSION_TARGET_TOOLS: Array<[string, Record<string, unknown>]> = [
  ["artifact-resolve", {}],
  ["artifact-index", {}],
  ["file-list", {}],
  ["file-read", { filePath: "a/B.java" }],
  ["class-find", { className: "B" }],
  ["source-read", { classes: ["a.B"] }],
  ["source-export", { classes: ["a.B"], outputDir: join(root, "default-namespace-export") }],
  ["member-list", { classes: ["a.B"] }],
  ["source-search", { query: "B" }]
];

function catalogSpecOf(name: string) {
  const spec = CATALOG_TOOL_SPECS.find((entry) => entry.name === name);
  assert.ok(spec, `${name} is a catalog spec`);
  return spec;
}

/** The resolver request each tool sends for `target` plus `extra`. */
async function resolverRequests(target: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const requests: Array<Record<string, unknown>> = [];
  const runtime = injectedRuntime(recordingServices(requests));
  const byTool: Record<string, Record<string, unknown>> = {};
  for (const [name, args] of VERSION_TARGET_TOOLS) {
    // A tool without a mapping input takes no explicit mapping.
    if (extra.mapping !== undefined && !("mapping" in shapeOf(name))) continue;
    const before = requests.length;
    await runCatalogTool(catalogSpecOf(name), { target, ...args, ...extra }, runtime);
    assert.equal(requests.length, before + 1, `${name} resolves its target once`);
    const { target: serviceTarget, mapping, scope, projectPath } = requests.at(-1)!;
    byTool[name] = { target: serviceTarget, ...defined({ mapping, scope, projectPath }) };
  }
  return byTool;
}

function shapeOf(name: string): Record<string, unknown> {
  return (catalogSpecOf(name).inputSchema as unknown as { shape: Record<string, unknown> }).shape;
}

function defined(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

test("a plain version target on a release before 26.1 resolves as vanilla Minecraft in Mojang names", async () => {
  const requests = await resolverRequests({ kind: "version", version: "1.21.10" });
  for (const [name] of VERSION_TARGET_TOOLS) {
    assert.deepEqual(
      requests[name],
      { target: { kind: "version", value: "1.21.10" }, mapping: "mojang", scope: "vanilla" },
      name
    );
  }
});

test("each default of a version target applies on its own, and projectPath or a release from 26.1 keeps the resolver's own", async () => {
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]> = [
    ["explicit mojang mapping", { kind: "version", version: "1.21.10" }, { mapping: "mojang" }, { mapping: "mojang", scope: "vanilla" }],
    ["explicit obfuscated mapping", { kind: "version", version: "1.21.10" }, { mapping: "obfuscated" }, { mapping: "obfuscated", scope: "vanilla" }],
    ["explicit scope", { kind: "version", version: "1.21.10", scope: "merged" }, {}, { mapping: "mojang", scope: "merged" }],
    [
      "explicit mapping and scope",
      { kind: "version", version: "1.21.10", scope: "merged" },
      { mapping: "obfuscated" },
      { mapping: "obfuscated", scope: "merged" }
    ],
    ["projectPath", { kind: "version", version: "1.21.10", projectPath: "/w" }, {}, { projectPath: "/w" }],
    [
      "projectPath with a mapping",
      { kind: "version", version: "1.21.10", projectPath: "/w" },
      { mapping: "mojang" },
      { mapping: "mojang", projectPath: "/w" }
    ],
    ["unobfuscated release", { kind: "version", version: "26.1" }, {}, {}],
    ["unobfuscated release with a mapping", { kind: "version", version: "26.1" }, { mapping: "mojang" }, { mapping: "mojang" }]
  ];
  for (const [label, target, extra, expected] of cases) {
    const requests = await resolverRequests(target, extra);
    assert.ok(Object.keys(requests).length >= 6, `${label}: positive control: the tools ran`);
    for (const name of Object.keys(requests)) {
      assert.deepEqual(
        requests[name],
        { target: { kind: "version", value: target.version }, ...expected },
        `${label}: ${name}`
      );
    }
  }
});

test("class-find takes the namespace of its class name as mapping", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const reply = await runCatalogTool(
    specOf("class-find"),
    { target: { kind: "version", version: "1.21.10" }, className: "a", mapping: "obfuscated" },
    injectedRuntime(recordingServices(requests))
  );
  const envelope = reply.structuredContent as Envelope;
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error));
  assert.equal(requests[0]?.mapping, "obfuscated");
  assert.equal(envelope.result!.artifact.mappingApplied, "obfuscated");

  // A stored artifact keeps the namespace it was resolved in, and class-find translates no name.
  const stored = await catalog("class-find", {
    target: { kind: "artifact", artifactId: jarArtifactId },
    className: "FixtureGadget",
    mapping: "mojang"
  });
  assert.equal(stored.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.deepEqual(stored.envelope.error?.fieldErrors?.map((entry) => entry.path), ["mapping"]);
});

test("a version in Yarn or intermediary names offers the vanilla Mojang artifact in both tool families", async () => {
  const target = { kind: "version", version: APPROX_VERSION };
  const legacyTarget = { kind: "version", value: APPROX_VERSION };
  for (const mapping of ["yarn", "intermediary"]) {
    const { envelope } = await catalog("artifact-resolve", { target, mapping });
    assert.equal(envelope.error?.code, "ERR_MAPPING_NOT_APPLIED");
    assert.deepEqual(envelope.meta.nextActions, [{ tool: "artifact-resolve", params: { target, mapping: "mojang" } }]);
    const hints = envelope.error.hints!.join(" ");
    assert.ok(hints.includes(`mapping: "${mapping}"`), hints);
    assert.doesNotMatch(hints, /genSources|mapping=obfuscated/);
    const legacy = await eightX("resolve-artifact", { target: legacyTarget, mapping });
    assert.deepEqual(legacy.envelope.error?.suggestedCall, {
      tool: "resolve-artifact", params: { target: legacyTarget, mapping: "mojang", scope: "vanilla" }
    });
  }
});

test("a plain version target that cannot be remapped fails instead of serving obfuscated names", async () => {
  const target = { kind: "version", version: APPROX_VERSION };
  const resolved = await catalog("artifact-resolve", { target });
  assert.equal(resolved.envelope.error?.code, "ERR_MAPPING_NOT_APPLIED", JSON.stringify(resolved.envelope));
  assert.deepEqual(resolved.envelope.meta.nextActions, [{ tool: "artifact-resolve", params: { target, mapping: "obfuscated" } }]);
  assert.match(resolved.envelope.error!.hints!.join(" "), /mapping: "obfuscated"/);

  const listed = await catalog("file-list", { target });
  assert.equal(listed.envelope.error?.code, "ERR_MAPPING_NOT_APPLIED");
  assert.deepEqual(
    listed.envelope.meta.nextActions?.map((action) => [action.tool, action.params]),
    [["artifact-resolve", { target, mapping: "obfuscated" }]],
    "a tool without a mapping input offers the obfuscated artifact"
  );

  // A class name in the request is a Mojang name, so an obfuscated retry would not find it.
  const found = await catalog("class-find", { target, className: "Blocks" });
  assert.equal(found.envelope.error?.code, "ERR_MAPPING_NOT_APPLIED");
  assert.equal(
    (found.envelope.meta.nextActions ?? []).some((action) => action.params.mapping === "obfuscated"),
    false,
    JSON.stringify(found.envelope.meta.nextActions)
  );
  assert.match(found.envelope.error!.hints!.join(" "), /symbol-map/);

  // The 8.x tool keeps the obfuscated default: it never asks for Mojang names.
  const legacy = await eightX("resolve-artifact", { target: { kind: "version", value: APPROX_VERSION } });
  assert.notEqual(legacy.envelope.error?.code, "ERR_MAPPING_NOT_APPLIED", JSON.stringify(legacy.envelope));
});

/** Services whose resolver refuses Mojang names the way the shared resolver does for a vanilla version it cannot remap. */
function remapRefusingServices(requests: Array<Record<string, unknown>>): CatalogServices {
  return {
    ...recordingServices(requests),
    resolveArtifact: async (input: any) => {
      requests.push(input);
      throw createError({
        code: ERROR_CODES.MAPPING_NOT_APPLIED,
        message: "Requested mojang mapping could not be applied.",
        details: {
          nextAction:
            "scope=vanilla blocks Loom cache discovery needed for mojang mapping. " +
            "Without a projectPath, use mapping=obfuscated to read vanilla runtime names directly.",
          suggestedCall: {
            tool: "resolve-artifact",
            params: { target: { kind: "version", value: input.target.value }, mapping: "obfuscated", scope: "vanilla" }
          }
        }
      });
    }
  } as unknown as CatalogServices;
}

test("a version target with mapping mojang that cannot be remapped offers the same call on the merged scope", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const runtime = injectedRuntime(remapRefusingServices(requests));
  const target = { kind: "version", version: "1.21.10" };
  let checked = 0;
  for (const [name, args] of VERSION_TARGET_TOOLS) {
    if (!("mapping" in shapeOf(name))) continue;
    const request: Record<string, unknown> = { target, ...args, mapping: "mojang" };
    const envelope = (await runCatalogTool(catalogSpecOf(name), request, runtime)).structuredContent as Envelope;
    assert.equal(envelope.error?.code, "ERR_MAPPING_NOT_APPLIED", `${name}: ${JSON.stringify(envelope)}`);
    assert.equal(requests.at(-1)?.scope, "vanilla", `${name}: positive control: the vanilla scope was the default`);
    const actions = envelope.meta.nextActions ?? [];
    assert.equal(actions.length, 1, `${name}: ${JSON.stringify(actions)}`);
    const action = actions[0]!;
    assert.equal(action.tool, name);
    assert.deepEqual(action.params.target, { ...target, scope: "merged" }, name);
    for (const [key, value] of Object.entries(request)) {
      if (key !== "target") assert.deepEqual(action.params[key], value, `${name}: ${key} is kept`);
    }
    assert.match(action.reason ?? "", /Gradle Loom caches/, name);
    assert.match(action.reason ?? "", /incomplete/, name);
    assert.equal(action.template, undefined, `${name}: the call is ready to send`);
    assert.deepEqual(finalizeNextActions([action]), [action], `${name}: the call validates`);
    const hints = envelope.error!.hints!.join(" ");
    assert.match(hints, /target\.scope: "merged"/, name);
    assert.doesNotMatch(hints, /scope=vanilla|mapping=obfuscated/, `${name}: the resolver's advice about a scope the caller never sent is replaced`);
    checked += 1;
  }
  assert.equal(checked, 6, "every tool that takes mapping was checked");

  // The real resolver, on a version whose Mojang names it cannot produce.
  const approx = { kind: "version", version: APPROX_VERSION };
  const resolved = await catalog("artifact-resolve", { target: approx, mapping: "mojang" });
  assert.equal(resolved.envelope.error?.code, "ERR_MAPPING_NOT_APPLIED", JSON.stringify(resolved.envelope));
  assert.deepEqual(
    resolved.envelope.meta.nextActions?.map(({ tool, params }) => ({ tool, params })),
    [{ tool: "artifact-resolve", params: { target: { ...approx, scope: "merged" }, mapping: "mojang" } }]
  );
});

for (const kind of ["coordinate", "dependency"] as const) {
  test(`file-read opens a resource-only Maven jar by ${kind} before any listing`, async () => {
    const name = `resources-${kind}`;
    const dir = join(root, "m2", "example", name, "1.0");
    mkdirSync(dir, { recursive: true });
    const filePath = "fabric.mod.json";
    const content = JSON.stringify({ id: name });
    await createJar(join(dir, `${name}-1.0.jar`), { [filePath]: content });
    const target = kind === "coordinate"
      ? { kind, coordinate: `example:${name}:1.0` }
      : { kind, group: "example", name, dependencyVersion: "1.0" };
    const { envelope } = await catalog("file-read", { target, filePath });
    assert.equal(envelope.result?.content, content, JSON.stringify(envelope.error));
    assert.equal(envelope.result!.deliveryMode, "jar-read-through");
    const stored = { kind: "artifact", artifactId: envelope.result!.artifact.artifactId };
    assert.equal((await catalog("file-read", { target: stored, filePath })).envelope.result?.content, content);
    const miss = await catalog("file-read", { target, filePath: "missing.json" });
    assert.equal(miss.envelope.error?.code, "ERR_FILE_NOT_FOUND");
  });
}

test("file-list opens a binary-only Maven artifact by coordinate and dependency without Java", async () => {
  for (const kind of ["coordinate", "dependency"] as const) {
    const dir = join(root, "m2", "example", kind, "1.0");
    mkdirSync(dir, { recursive: true });
    await createJar(join(dir, `${kind}-1.0.jar`), {
      "example/Main.class": buildClassFile({ internalName: "example/Main" }),
      "assets/example.txt": "resource"
    });
    const target = kind === "coordinate"
      ? { kind, coordinate: `example:${kind}:1.0` }
      : { kind, group: "example", name: kind, dependencyVersion: "1.0" };
    const ids = new Set<string>();
    for (const prefix of ["assets/", "example/"]) {
      const { envelope } = await catalog("file-list", { target, entries: "jar", prefix });
      assert.deepEqual(envelope.result?.files,
        [prefix === "assets/" ? "assets/example.txt" : "example/Main.class"], JSON.stringify(envelope.error));
      assert.match(envelope.result!.artifact.artifactId, /^[a-f0-9]{64}$/);
      ids.add(envelope.result!.artifact.artifactId);
    }
    assert.equal(ids.size, 1);
  }
});

test("file-list pages a cold binary jar without Java when the prefix is omitted", async () => {
  const binary = join(root, "cold.jar");
  await createJar(binary, { "assets/b": "", "a/A.class": buildClassFile({ internalName: "a/A" }), "assets/a": "" });
  const target = { kind: "jar", jarPath: binary };
  const { envelope } = await catalog("file-list", { target, entries: "jar", limit: 1 });
  assert.deepEqual(envelope.result?.files, ["a/A.class"], JSON.stringify(envelope.error));
  const next = envelope.meta.nextActions![0]!;
  assert.equal(next.params.entries, "jar");
  assert.equal(next.params.limit, 1);
  assert.deepEqual((await catalog("file-list", next.params)).envelope.result?.files, ["assets/a"]);
  const invalid = await catalog("file-list", { target, entries: "resources" });
  assert.equal(invalid.envelope.error?.code, "ERR_INVALID_INPUT");
  for (const entries of ["source", "jar"]) {
    const blank = await catalog("file-list", { target, entries, prefix: "" });
    assert.equal(blank.envelope.error?.code, "ERR_INVALID_INPUT");
  }
});

test("file-list offers a jar retry only for a real prefix match and leaves the alias unchanged", async () => {
  const binary = join(root, "assets.jar");
  await createJar(binary, { "assets/a": "", "assets/b": "" });
  await createJar(join(root, "assets-sources.jar"), { "x/A.java": "package x; public class A {}" });
  const target = { kind: "jar", jarPath: binary };
  const { envelope } = await catalog("file-list", { target, prefix: "assets/", limit: 1 });
  assert.deepEqual(envelope.result?.files, []);
  const retry = envelope.meta.nextActions?.[0];
  assert.equal(retry?.params.entries, "jar");
  assert.equal(retry!.params.prefix, "assets/");
  assert.equal(retry!.params.limit, 1);
  assert.match(JSON.stringify(envelope.meta.warnings), /entries.*jar/);
  assert.deepEqual((await catalog("file-list", retry!.params)).envelope.result?.files, ["assets/a"]);
  const miss = await catalog("file-list", { target, prefix: "data/", entries: "source" });
  assert.equal(miss.envelope.meta.nextActions, undefined);
  const alias = await eightX("list-artifact-files", { artifactId: envelope.result!.artifact.artifactId, prefix: "assets/" });
  assert.deepEqual(alias.envelope.result?.items, []);
  assert.deepEqual(alias.envelope.meta.deprecated.replacedBy, ["file-list"]);
  assert.equal(alias.envelope.meta.nextActions, undefined);
  assert.deepEqual(alias.envelope.meta.warnings, [
    "Indexed artifacts currently include Java source only; non-Java resources are not indexed. Any text entry of the backing jar — including archive-root files such as fabric.mod.json and META-INF/** — is served directly by exact path with get-artifact-file (read-through delivery)."
  ]);
});

test("file-list reads the vanilla client jar on a cold version target without a remapper or decompiler", async () => {
  const reply = await catalog("file-list", { target: { kind: "version", version: APPROX_VERSION }, entries: "jar" });
  assert.deepEqual(reply.envelope.result?.files, ["net/minecraft/world/level/block/Blocks.class"], reply.text);
  assert.equal(reply.envelope.result?.artifact.mappingApplied, "obfuscated");
});

test("workspace file misses explain where to look for mod files and preserve existing hints", async () => {
  const services = recordingServices([]);
  const runtime = injectedRuntime({
    ...services,
    getArtifactFile: async (input) => {
      if (input.filePath === "found") return services.getArtifactFile(input);
      throw createError({
        code: input.filePath === "invalid" ? ERROR_CODES.INVALID_INPUT : ERROR_CODES.FILE_NOT_FOUND,
        message: "File unavailable", details: { nextAction: "Check nearby paths." }
      });
    }
  });
  const run = async (name: string, params: object) =>
    (await runCatalogTool(specOf(name), params, runtime)).structuredContent as Envelope;
  const advice = /Minecraft.*mod.*project folder.*target: \{ kind: "jar" \}/i;
  const target = { kind: "workspace", projectPath: "/mod" };
  const missing = await run("file-read", { target, filePath: "x.accesswidener" });
  assert.equal(missing.error?.code, "ERR_FILE_NOT_FOUND");
  assert.match(missing.error!.hints.join(" "), advice);
  assert.match(missing.error!.hints.join(" "), /Check nearby paths/);
  const empty = await run("file-list", { target });
  assert.equal(empty.meta.warnings?.[0]?.severity, "info");
  assert.match(empty.meta.warnings![0]!.message, advice);
  const found = await run("file-read", { target, filePath: "found" });
  assert.ok(found.result);
  assert.equal(found.meta.warnings, undefined);
  const version = { kind: "version", version: "26.1" };
  assert.equal((await run("file-list", { target: version })).meta.warnings, undefined);
  for (const args of [{ target: version, filePath: "missing" }, { target, filePath: "invalid" }]) {
    assert.deepEqual((await run("file-read", args)).error?.hints, ["Check nearby paths."]);
  }
  const hit = injectedRuntime({ ...services, listArtifactFiles: async (input) => ({
    ...await services.listArtifactFiles(input), items: ["minecraft/A.java"]
  }) });
  const listed = (await runCatalogTool(specOf("file-list"), { target }, hit)).structuredContent as Envelope;
  assert.deepEqual(listed.result?.files, ["minecraft/A.java"]);
  assert.equal(listed.meta.warnings, undefined);
});

test("file-read distinguishes a server cap from the caller's maxBytes and keeps the truncation entry", async () => {
  const binary = join(root, "large.jar");
  const cap = 512 * 1024;
  await createJar(binary, { "large.txt": "x".repeat(cap + 1), "small.txt": "small", "large.png": Buffer.alloc(cap + 1) });
  const target = { kind: "jar", jarPath: binary };
  for (const maxBytes of [undefined, cap + 1, cap, 10]) {
    const { envelope } = await catalog("file-read", { target, filePath: "large.txt", maxBytes });
    assert.deepEqual(envelope.meta.truncation, [{ field: "content", limitedBy: "maxBytes" }]);
    const warning = envelope.meta.warnings?.find((w) => /512 KiB/.test(w.message));
    if (maxBytes === undefined || maxBytes >= cap) {
      assert.match(warning?.message ?? "", /server.*512 KiB.*larger maxBytes.*no more/i);
    } else {
      assert.equal(warning, undefined);
    }
  }
  for (const filePath of ["small.txt", "large.png"]) {
    const { envelope } = await catalog("file-read", { target, filePath });
    assert.equal(envelope.meta.truncation, undefined);
    assert.equal(envelope.meta.warnings?.some((w) => /512 KiB/.test(w.message)) ?? false, false);
  }
});

test("class-find includes a shell's own class entries alongside its bundled classes and describes both on a miss", async () => {
  const dir = mkdtempSync(join(root, "class-find-own-"));
  const binaryJarPath = join(dir, "shell.jar");
  const entry = "META-INF/jars/lib.jar";
  await createShellJar(binaryJarPath, { [entry]: await buildInnerJarBytes({
    "lib/Api.class": buildClassFile({ internalName: "lib/Api" }),
    "own/Api.class": buildClassFile({ internalName: "own/Api" })
  }) }, { extraEntries: { "own/Api.class": buildClassFile({ internalName: "own/Api" }) } });
  const service = new SourceService(buildTestConfig(dir));
  const artifactId = "find-own";
  seedIndexedArtifact(service, {
    artifactId, origin: "local-jar", requestedMapping: "obfuscated", mappingApplied: "obfuscated",
    binaryJarPath, qualityFlags: ["shell-jar"], isDecompiled: true,
    provenance: {
      target: { kind: "jar", value: binaryJarPath }, resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-jar", binaryJarPath }, transformChain: [], nestedJars: [entry]
    },
    files: [{ filePath: "own/Api.java", content: "package own;\npublic class Api {}" }],
    symbols: [{ filePath: "own/Api.java", symbolKind: "class", symbolName: "Api", qualifiedName: "own.Api", line: 2 }]
  });
  const find = async (className: string) => (await runCatalogTool(specOf("class-find"), {
    target: { kind: "artifact", artifactId }, className
  }, injectedRuntime(service))).structuredContent as Envelope;
  const found = await find("Api");
  assert.equal(found.result!.status, "ambiguous");
  assert.equal(found.result!.classes[0].line, 1);
  assert.deepEqual(found.result!.classes.map((item: { className: string }) => item.className), ["own.Api", "lib.Api"]);
  const missing = await find("Missing");
  assert.equal(missing.result?.status, "not_found", JSON.stringify(missing));
  assert.match(missing.meta.warnings!.find((w) => w.code === "bundled-modules-only")!.message, /own.*bundled/);
});

async function shellTools(decompiler: "local" | "missing" | "download" = "local") {
  const dir = mkdtempSync(join(root, "shell-index-"));
  const jarPath = join(dir, "shell.jar");
  const vineflowerJarPath = join(dir, "vineflower.jar");
  if (decompiler === "local") writeFileSync(vineflowerJarPath, "PK");
  const nested = await buildInnerJarBytes({
    "lib/Main.class": buildClassFile({ internalName: "lib/Main" }),
    "lib/Main.java": "package lib;\npublic class Main { int bundled; }"
  });
  await createShellJar(jarPath, { "META-INF/jars/lib.jar": nested }, {
    extraEntries: { "own/Main.class": buildClassFile({ internalName: "own/Main" }) }
  });
  const service = new SourceService(buildTestConfig(dir, { vineflowerJarPath: decompiler === "download" ? undefined : vineflowerJarPath }));
  const runtime = { ...injectedRuntime(service), config: service.config };
  const target = { kind: "jar", jarPath };
  const call = async (tool: string, params: Record<string, unknown>) => {
    const spec = CATALOG_TOOL_SPECS.find((entry) => entry.name === tool)!;
    const reply = (await runCatalogTool(spec, { target, ...params }, runtime)).structuredContent as Envelope;
    return reply;
  };
  const resolve = async () => ({ jarPath, artifactId: (await service.resolveArtifact({ target: { kind: "jar", value: jarPath } })).artifactId });
  return Object.assign(call, { resolve });
}

test("class-find lists both simple-name matches even if Java fails, and only source reads retry", async () => {
  const call = await shellTools();
  const runs = mockJavaRunner(async () => ({ exitCode: 1, stdoutTail: "", stderrTail: "failed" }));
  const find = async () => {
    const reply = await call("class-find", { className: "Main" });
    assert.equal(reply.result!.status, "ambiguous");
    assert.deepEqual(reply.result!.classes.map((c: { className: string }) => c.className), ["own.Main", "lib.Main"]);
    assert.ok(!reply.meta.warnings?.some((w) => w.code === "shell-index-failed"));
  };
  await find();
  const declined = await call("source-read", { classes: ["own.Main"], allowDecompile: false });
  assert.equal(declined.result!.items[0].error.code, "ERR_DECOMPILE_DISABLED");
  assert.ok(!declined.meta.warnings?.some((w) => w.code === "shell-index-failed"));
  assert.equal(runs.calls.length, 0);
  for (const attempts of [1, 2]) {
    const read = await call("source-read", { classes: ["own.Main"] });
    assert.equal(read.result!.items[0].error.code, "ERR_DECOMPILER_FAILED");
    assert.doesNotMatch(JSON.stringify(read), /no artifact was created/);
    await find();
    assert.equal(runs.calls.filter(({ args }) => args.includes("-rbr=1")).length, attempts);
  }
});

test("bundled classes that were read once stay readable after the outer jar moved", async () => {
  const call = await shellTools();
  const { artifactId, jarPath } = await call.resolve();
  const target = { kind: "artifact", artifactId };
  const read = async (name: string) => {
    const found = await call("class-find", { target, className: name });
    const source = await call("source-read", { target, classes: [name] });
    return [found.error?.code ?? found.result!.status, source.result!.items[0].error?.code ?? source.result!.items[0].status];
  };
  assert.deepEqual(await read("lib.Main"), ["ok", "ok"]);
  renameSync(jarPath, `${jarPath}.moved`);
  assert.deepEqual(await read("lib.Main"), ["ok", "ok"]);
  assert.deepEqual(await read("own.Main"), ["ERR_JAR_NOT_FOUND", "ERR_JAR_NOT_FOUND"]);
});

test("reading bytecode and files of a shell leaves its source index to the first call that needs it", async () => {
  const call = await shellTools();
  const runs = mockJavaRunner(async ({ args }) => {
    const dir = join(args.at(-1)!, "own");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Main.java"), "package own;\npublic class Main {}");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  for (let round = 0; round < 2; round++) {
    assert.equal((await call("member-list", { classes: ["own.Main"] })).result!.items[0].status, "ok");
    assert.equal((await call("member-list", { classes: ["own.Wrong"] })).result!.items[0].status, "not_found");
    assert.equal((await call("file-read", { filePath: "fabric.mod.json" })).result!.deliveryMode, "jar-read-through");
    assert.equal((await call("file-read", { filePath: "lib/Main.java" })).error?.code, "ERR_FILE_NOT_FOUND");
    assert.deepEqual((await call("file-list", { entries: "jar", prefix: "own/" })).result!.files, ["own/Main.class"]);
  }
  assert.equal(runs.calls.length, 0);
  assert.equal((await call("source-read", { classes: ["own.Main"] })).result!.items[0].status, "ok");
  assert.equal(runs.calls.length, 1);
});

test("class-find searches both inventories by stored artifact ID without indexing", async () => {
  const call = await shellTools();
  const resolved = await call("artifact-resolve", { allowDecompile: false });
  const target = { kind: "artifact", artifactId: resolved.result!.artifact.artifactId };
  const runs = mockJavaRunner(async ({ args }) => {
    const dir = join(args.at(-1)!, "own");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Main.java"), "package own;\npublic class Main {}");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const missing = await call("class-find", { target, className: "Missing" });
  assert.match(missing.meta.warnings!.find((w) => w.code === "bundled-modules-only")!.message, /own.*bundled/);
  assert.equal((await call("class-find", { target, className: "own.Main" })).result!.status, "ok");
  assert.equal(runs.calls.length, 0);
  assert.equal((await call("artifact-index", { target })).result!.artifact.counts.files, 1);
  assert.equal(runs.calls.length, 1);
});

for (const [tool, params, cause] of [
  ["file-list", {}, /Decompilation failed/i],
  ["source-search", { query: "Main" }, /No Java/]
] as const) {
  test(`${tool} reports why a shell's own classes could not be indexed and when it retries`, async () => {
    const call = await shellTools();
    let failing = true;
    const runs = mockJavaRunner(async ({ args }) => {
      if (failing) return { exitCode: 1, stdoutTail: "", stderrTail: "failed" };
      const dir = join(args.at(-1)!, "own");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "Main.java"), "package own;\npublic class Main {}");
      return { exitCode: 0, stdoutTail: "", stderrTail: "" };
    }, async () => {
      if (failing && tool === "source-search") throw createError({ code: ERROR_CODES.JAVA_UNAVAILABLE, message: "No Java" });
    });
    const reply = await call(tool, params);
    const warnings = reply.meta.warnings?.filter((w) => w.code === "shell-index-failed") ?? [];
    assert.equal(warnings.length, 1, JSON.stringify(reply.meta.warnings));
    assert.equal(warnings[0].severity, "warning");
    assert.match(warnings[0].message, /own classes/i);
    assert.match(warnings[0].message, cause);
    assert.match(warnings[0].message, /later call.*(retry|try again)/i);
    if (tool === "source-search") assert.equal(reply.result!.status, "unavailable");
    else assert.deepEqual(reply.result!.files, []);
    const attempts = runs.calls.length;
    failing = false;
    const retry = await call(tool, { ...params, target: { kind: "artifact", artifactId: reply.result!.artifact.artifactId } });
    assert.ok(!retry.meta.warnings?.some((w) => w.code === "shell-index-failed"));
    if (tool === "source-search") assert.equal(retry.result!.status, "ok");
    else assert.deepEqual(retry.result!.files, ["own/Main.java"]);
    assert.equal(runs.calls.length, attempts + 1);
  });
}

test("artifact-index returns a missing decompiler error for a shell by path or ID", async () => {
  const call = await shellTools("missing");
  const resolved = await call("artifact-resolve", {});
  const target = { kind: "artifact", artifactId: resolved.result!.artifact.artifactId };
  for (const args of [{}, { target }]) {
    const reply = await call("artifact-index", args);
    assert.equal(reply.error?.code, "ERR_DECOMPILER_UNAVAILABLE");
    assert.match(reply.error!.detail, /Vineflower jar is not available/i);
  }
});

test("file-read propagates a shell build failure and reads the indexed Java path on retry", async () => {
  const call = await shellTools();
  const runs = mockJavaRunner(async ({ args }) => {
    if (runs.calls.length === 1) throw createError({ code: ERROR_CODES.JAVA_PROCESS_FAILED, message: "timeout" });
    const dir = join(args.at(-1)!, "own");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Main.java"), "package own;\npublic class Main {}");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const params = { filePath: "own/Main.java" };
  assert.equal((await call("file-read", params)).error?.code, "ERR_JAVA_PROCESS_FAILED");
  assert.match((await call("file-read", params)).result!.content, /class Main/);
  assert.equal(runs.calls.length, 2);
});

test("a refused Vineflower download affects only calls for the shell's own source", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("download refused"); });
  const call = await shellTools("download");
  const check = async () => {
    assert.equal((await call("artifact-resolve", {})).result!.artifact.isDecompiled, false);
    assert.equal((await call("class-find", { className: "Main" })).result!.status, "ambiguous");
    assert.deepEqual((await call("file-list", { entries: "jar", prefix: "own/" })).result!.files, ["own/Main.class"]);
    const read = await call("source-read", { classes: ["lib.Main"], mode: "full" });
    assert.match(read.result!.items[0].sourceText, /bundled/);
  };
  await check();
  assert.equal(fetch.mock.callCount(), 0);
  const own = await call("source-read", { classes: ["own.Main"] });
  assert.equal(own.result!.items[0].error.code, "ERR_REPO_FETCH_FAILED");
  const requests = fetch.mock.callCount();
  assert.ok(requests > 0);
  await check();
  assert.equal(fetch.mock.callCount(), requests);
});
