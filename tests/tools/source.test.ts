/**
 * Source family (source-read, source-export, member-list) through the
 * in-process MCP session that serves the catalog and the 8.x tools side by
 * side.
 *
 * Fixtures, all local:
 *  - a library jar with an adjacent `-sources.jar` (source, member, export
 *    and paging parity against the 8.x single and batch tools);
 *  - a binary-only Fabric mod jar read through a `jar` target and through
 *    the 8.x mod tools. The decompiler is a stub (javaRunner is mocked) that
 *    writes fixed sources shared by both paths.
 */
import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import { buildSuggestedCall } from "../../src/build-suggested-call.ts";
import { createError, ERROR_CODES } from "../../src/errors.ts";
import { javaRunner, type JavaProcessOptions } from "../../src/java-process.ts";
import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { VersionService } from "../../src/version-service.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { withEnv } from "../helpers/env.ts";
import { exactClassMapping, withVersionManifestStub } from "../helpers/source-service-fixtures.ts";
import { ageIndex, seedIndexedArtifact, storedIndex, stubExplorer } from "../helpers/seed-artifact.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { mockJavaRunner } from "../helpers/java-runner-mock.ts";
import { buildInnerJarBytes, createShellJar } from "../helpers/nested-jar.ts";
import { createJar } from "../helpers/zip.ts";
import { ALIAS_TOOL_INVENTORY } from "../../src/tools/inventory.ts";
import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import { RESOLUTION_TOOL_SPECS } from "../../src/tools/families/resolution.ts";
import { exportPathFor, SOURCE_TOOL_SPECS } from "../../src/tools/families/source.ts";
import { defined } from "../../src/tools/items.ts";
import { finalizeNextActions } from "../../src/tools/next-actions.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import { DETAIL_LEVELS } from "../../src/tools/schemas.ts";
import { translateServiceSuggestedCall } from "../../src/tools/translation.ts";
import type { CatalogRuntime, CatalogServices } from "../../src/tools/types.ts";
import { startCatalogSession, type CatalogSession, type SessionFrame } from "./catalog-session.ts";

const root = mkdtempSync(join(tmpdir(), "catalog-source-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");
process.env.MCP_LOCAL_M2 = join(root, "m2");
process.env.MCP_FETCH_RETRIES = "0";
process.env.MCP_FETCH_TIMEOUT_MS = "1000";
// This file calls 8.x tool names, which the server registers only with MCP_DEPRECATED_TOOLS=on.
process.env.MCP_DEPRECATED_TOOLS = "on";
// The decompiler jar only has to exist; javaRunner is mocked where it runs.
const vineflowerJarPath = join(root, "tools", "vineflower.jar");
mkdirSync(join(root, "tools"), { recursive: true });
writeFileSync(vineflowerJarPath, Buffer.from([0x50, 0x4b]));
process.env.MCP_VINEFLOWER_JAR_PATH = vineflowerJarPath;

const jarPath = join(root, "jars", "source-lib-1.0.0.jar");
const modJarPath = join(root, "mods", "demomod-1.0.0.jar");

const WIDGET_SOURCE = [
  "package com.example;",
  "",
  "public class Widget {",
  "  public int size;",
  "  private String label;",
  "",
  "  public Widget() {}",
  "",
  "  public int size() {",
  "    return size;",
  "  }",
  "",
  "  private void relabel(String next) {",
  "    label = next;",
  "  }",
  "",
  "  public static class Part {",
  "    public int weight() {",
  "      return 1;",
  "    }",
  "  }",
  "}",
  ""
].join("\n");
const GADGET_SOURCE = "package com.example;\n\npublic class Gadget {\n  public void run() {}\n}\n";
const MANY_SOURCE = "package com.example;\n\npublic class Many {}\n";
/** A class longer than the default snippet window of 200 lines. */
const LONG_SOURCE = [
  "package com.example;",
  "public class Long {",
  ...Array.from({ length: 446 }, (_, index) => `  int line${index + 3};`),
  "}",
  ""
].join("\n");
const GSON_TYPES_SOURCE = "package com.google.gson.internal;\n\npublic final class $Gson$Types {\n}\n";

function u2(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16BE(value & 0xffff, 0);
  return buffer;
}

const MOD_SOURCES: Readonly<Record<string, string>> = {
  "com/example/mod/DemoMod.java":
    "package com.example.mod;\n\npublic class DemoMod {\n   public static final String MOD_ID = \"demomod\";\n" +
    "   private int counter;\n\n   public void onInitialize() {\n      ++this.counter;\n   }\n}\n",
  "com/example/mod/Other.java": "package com.example.mod;\n\npublic interface Other {\n   void run(String var1);\n}\n"
};

const ALIAS_NAME_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(${ALIAS_TOOL_INVENTORY.map((entry) => entry.name).join("|")})(?![A-Za-z0-9_-])`
);
const FALLBACK_SENTENCE = "suggested call payload failed schema validation; using fallback examples";

type Item = Record<string, any> & { className: string; status: string };
type Envelope = {
  result?: Record<string, any> & { items?: Item[] };
  error?: Record<string, any> & { fieldErrors?: Array<Record<string, any>> };
  meta: Record<string, any> & {
    warnings?: Array<{ code: string; severity: string; message: string }>;
    nextActions?: Array<{ tool: string; params: Record<string, any>; reason?: string; template?: true }>;
    pagination?: { hasMore: boolean; nextCursor?: string };
    truncation?: Array<{ field: string; limitedBy: string }>;
  };
};

let session: CatalogSession;

before(async () => {
  mkdirSync(join(root, "jars"), { recursive: true });
  await createJar(jarPath, {
    "com/example/Widget.class": buildClassFile({
      internalName: "com/example/Widget",
      fields: [
        { name: "size", descriptor: "I", accessFlags: 0x0001 },
        { name: "label", descriptor: "Ljava/lang/String;", accessFlags: 0x0002 }
      ],
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "size", descriptor: "()I", accessFlags: 0x0001 },
        { name: "relabel", descriptor: "(Ljava/lang/String;)V", accessFlags: 0x0002 }
      ]
    }),
    "com/example/Widget$Part.class": buildClassFile({
      internalName: "com/example/Widget$Part",
      methods: [{ name: "weight", descriptor: "()I", accessFlags: 0x0001 }]
    }),
    "com/example/Gadget.class": buildClassFile({
      internalName: "com/example/Gadget",
      fields: [
        {
          name: "legacy",
          descriptor: "I",
          accessFlags: 0x0001,
          attributes: [
            {
              name: "RuntimeVisibleAnnotations",
              info: (pool) => Buffer.concat([u2(1), u2(pool.addUtf8("Ljava/lang/Deprecated;")), u2(0)])
            }
          ]
        }
      ],
      methods: [{ name: "run", descriptor: "()V", accessFlags: 0x0001 }]
    }),
    "com/example/Long.class": buildClassFile({ internalName: "com/example/Long" }),
    "com/google/gson/internal/$Gson$Types.class": buildClassFile({ internalName: "com/google/gson/internal/$Gson$Types" }),
    "com/example/Many.class": buildClassFile({
      internalName: "com/example/Many",
      methods: ["alpha", "bravo", "charlie", "delta", "echo"].map((name) => ({
        name,
        descriptor: "()V",
        accessFlags: 0x0001
      }))
    })
  });
  await createJar(join(root, "jars", "source-lib-1.0.0-sources.jar"), {
    "com/example/Widget.java": WIDGET_SOURCE,
    "com/example/Gadget.java": GADGET_SOURCE,
    "com/example/Many.java": MANY_SOURCE,
    "com/example/Long.java": LONG_SOURCE,
    "com/google/gson/internal/$Gson$Types.java": GSON_TYPES_SOURCE,
    // Sorts ahead of $Gson$Types.java and differs only in case, so a lookup that
    // ignores case must still find the exact file.
    "com/google/gson/internal/$GSON$Types.java": GSON_TYPES_SOURCE.replace("$Gson$Types", "$GSON$Types")
  });

  mkdirSync(join(root, "mods"), { recursive: true });
  await createJar(modJarPath, {
    "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id: "demomod", version: "1.0.0" }),
    "com/example/mod/DemoMod.class": buildClassFile({
      internalName: "com/example/mod/DemoMod",
      fields: [
        { name: "MOD_ID", descriptor: "Ljava/lang/String;", accessFlags: 0x0019 },
        { name: "counter", descriptor: "I", accessFlags: 0x0002 }
      ],
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "onInitialize", descriptor: "()V", accessFlags: 0x0001 },
        { name: "helper", descriptor: "(IJ)I", accessFlags: 0x000a }
      ]
    }),
    "com/example/mod/Other.class": buildClassFile({
      internalName: "com/example/mod/Other",
      accessFlags: 0x0601,
      methods: [{ name: "run", descriptor: "(Ljava/lang/String;)V", accessFlags: 0x0401 }]
    })
  });

  session = await startCatalogSession(CATALOG_TOOL_SPECS);
});

after(async () => {
  await session.close();
});

function envelopeOf(frame: SessionFrame): { envelope: Envelope; isError: boolean; text: string } {
  assert.equal(frame.error, undefined, "a tool reply is a result, not a JSON-RPC error");
  const result = frame.result as { content: Array<{ text: string }>; structuredContent: Envelope; isError?: boolean };
  return { envelope: result.structuredContent, isError: result.isError === true, text: result.content[0]!.text };
}

function specOf(name: string) {
  const spec = SOURCE_TOOL_SPECS.find((entry) => entry.name === name);
  assert.ok(spec, `${name} is a source spec`);
  return spec;
}

/**
 * Calls a catalog tool. Every reply names the catalog tool (positive control)
 * and no 8.x tool, carries no internal fallback sentence, reports only
 * declared statuses, and publishes only executable next actions for catalog
 * tools or flagged templates.
 */
async function catalog(name: string, args: unknown) {
  const reply = envelopeOf(await session.callTool(name, args));
  assert.equal(reply.envelope.meta.tool, name);
  assert.ok(reply.text.includes(`"${name}"`), "positive control: the catalog tool name is in the reply");
  assert.doesNotMatch(reply.text, ALIAS_NAME_PATTERN, `no 8.x tool name in the ${name} reply: ${reply.text}`);
  assert.equal(reply.text.includes(FALLBACK_SENTENCE), false);
  for (const item of reply.envelope.result?.items ?? []) {
    assert.ok(specOf(name).statuses.includes(item.status as never), `${name} item status ${item.status} is declared`);
  }
  for (const action of reply.envelope.meta.nextActions ?? []) {
    assert.ok(CATALOG_TOOL_SPECS.some((spec) => spec.name === action.tool), `${action.tool} is a catalog tool`);
    if (action.template !== true) {
      assert.deepEqual(finalizeNextActions([action]), [action], `next action ${JSON.stringify(action)} validates`);
    }
  }
  return reply;
}

async function eightX(name: string, args: unknown) {
  return envelopeOf(await session.callTool(name, args));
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

async function injected(name: string, args: unknown, services: CatalogServices): Promise<Envelope> {
  return (await runCatalogTool(specOf(name), args, injectedRuntime(services))).structuredContent as Envelope;
}

/** Services whose shared target resolves to one stub artifact; `overrides` supply the class reads. */
function stubServices(overrides: Partial<Record<keyof CatalogServices, unknown>>): CatalogServices {
  return {
    resolveArtifact: async (input: any) => ({
      artifactId: "artifact-stub",
      origin: "local-jar",
      isDecompiled: false,
      requestedMapping: "obfuscated",
      mappingApplied: "obfuscated",
      version: "1.0.0",
      provenance: { target: input.target, resolvedAt: "", resolvedFrom: { origin: "local-jar" }, transformChain: [] },
      qualityFlags: [],
      artifactContents: { sourceKind: "source-jar", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
      warnings: []
    }),
    ...overrides
  } as unknown as CatalogServices;
}

function sourceOutput(className: string) {
  return {
    className,
    mode: "full",
    sourceText: `class ${className} {}`,
    totalLines: 1,
    returnedRange: { start: 1, end: 1 },
    truncated: false,
    origin: "local-jar",
    artifactId: "artifact-stub",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    returnedNamespace: "obfuscated",
    provenance: {},
    qualityFlags: [],
    artifactContents: {},
    warnings: []
  };
}

const jarTarget = () => ({ kind: "jar", jarPath });
const legacyJarTarget = () => ({ kind: "jar", value: jarPath });

test("source tools default to the served artifact namespace, with explicit mappings and continuations preserved", async () => {
  for (const [mappingApplied, requestedMapping] of [["obfuscated", "mojang"], ["mojang", "obfuscated"]] as const) {
    const fixtureRoot = mkdtempSync(join(root, "namespace-"));
    const service = new SourceService(buildTestConfig(fixtureRoot));
    const className = "net.minecraft.server.Main";
    const translatedName = "other.Main";
    const nativeText = "package net.minecraft.server;\npublic class Main {\n  public int nativeMarker;\n}\n";
    const translatedText = "package other;\npublic class Main {\n  public int translatedMarker;\n}\n";
    seedIndexedArtifact(service, {
      artifactId: "namespace-artifact", origin: "local-jar", requestedMapping, mappingApplied,
      qualityFlags: [], version: "1.21.10", binaryJarPath: join(fixtureRoot, "runtime.jar"),
      files: [
        { filePath: "net/minecraft/server/Main.java", content: nativeText },
        { filePath: "other/Main.java", content: translatedText }
      ],
      symbols: [],
      provenance: {
        target: { kind: "version", value: "1.21.10" }, resolvedAt: "2026-11-04",
        resolvedFrom: { origin: "local-jar", version: "1.21.10" }, transformChain: []
      }
    });
    (service as unknown as { mappingService: unknown }).mappingService = {
      async findMapping(input: { kind: string; name: string; sourceMapping: string; targetMapping: string }) {
        assert.notEqual(input.sourceMapping, input.targetMapping);
        assert.deepEqual([input.sourceMapping, input.targetMapping].sort(), ["mojang", "obfuscated"]);
        if (input.kind === "field") {
          assert.equal(input.sourceMapping, mappingApplied);
          assert.equal(input.targetMapping, requestedMapping);
        }
        if (input.kind === "class") return exactClassMapping(translatedName);
        return { resolved: true, status: "resolved", resolvedSymbol: { kind: input.kind, name: "serverPort", owner: translatedName }, candidates: [], warnings: [] };
      }
    };
    stubExplorer(service, {
      fields: ["a", "b"].map((name) => ({
        ownerFqn: className, name, javaSignature: `public int ${name}`, jvmDescriptor: "I", accessFlags: 1, isSynthetic: false
      }))
    });
    const target = { kind: "artifact", artifactId: "namespace-artifact" };
    const read = await injected("source-read", { target, classes: [className], mode: "snippet", maxLines: 2 }, service);
    assert.equal(read.result!.items![0]!.sourceText, nativeText.split("\n").slice(0, 2).join("\n"));
    assert.equal(read.result!.artifact.mappingApplied, mappingApplied);
    const sourceNext = read.meta.nextActions!.find((action) => action.tool === "source-read")!;
    assert.equal(sourceNext.params.mapping, mappingApplied);
    const continued = await injected("source-read", sourceNext.params, service);
    assert.match(continued.result!.items![0]!.sourceText, /nativeMarker/);

    const outputDir = join(fixtureRoot, "export");
    const exported = await injected("source-export", { target, classes: [className], outputDir }, service);
    assert.equal(exported.result!.items![0]!.path, join(outputDir, "net/minecraft/server/Main.java"));
    assert.match(readFileSync(exported.result!.items![0]!.path, "utf8"), /nativeMarker/);
    const explicit = await injected("source-read", { target, classes: [className], mapping: requestedMapping, mode: "full" }, service);
    assert.match(explicit.result!.items![0]!.sourceText, /translatedMarker/);
    const explicitExport = await injected("source-export", { target, classes: [className], outputDir, mapping: requestedMapping }, service);
    assert.equal(explicitExport.result!.items![0]!.path, join(outputDir, "other/Main.java"));
    assert.match(readFileSync(explicitExport.result!.items![0]!.path, "utf8"), /translatedMarker/);
    assert.equal(readFileSync(exported.result!.items![0]!.path, "utf8"), nativeText.replace(/\n$/, ""), "the mapped export preserves the earlier native export");

    const members = await injected("member-list", { target, classes: [className], limit: 1 }, service);
    assert.equal(members.result!.items![0]!.members.fields[0].name, "a");
    assert.equal(members.result!.items![0]!.mappingApplied, undefined);
    const memberNext = members.meta.nextActions!.find((action) => action.tool === "member-list")!;
    assert.equal(memberNext.params.mapping, mappingApplied);
    const nextMembers = await injected("member-list", memberNext.params, service);
    assert.equal(nextMembers.result!.items![0]!.members.fields[0].name, "b");
    const explicitMembers = await injected("member-list", { target, classes: [className], mapping: requestedMapping }, service);
    assert.equal(explicitMembers.result!.items![0]!.members.fields[0].name, "serverPort");
    assert.equal(explicitMembers.result!.items![0]!.mappingApplied, requestedMapping);
  }
});

test("source reads and exports use the current source-backed dependency namespace on a warm index", async (t) => {
  for (const [kind, storedMapping, mapping] of [
    ["dependency", "mojang", undefined],
    ["coordinate", "obfuscated", "mojang"]
  ] as const) {
    await t.test(kind, async () => {
      const fixtureRoot = mkdtempSync(join(root, "dependency-source-namespace-"));
      const config = buildTestConfig(fixtureRoot);
      const group = "com.example";
      const name = "source-library";
      const version = "2.0.0";
      const coordinate = `${group}:${name}:${version}`;
      const className = "com.example.Widget";
      const filePath = "com/example/Widget.java";
      const lines = ["package com.example;", "public class Widget {", "  int value;", "}"];
      await createJar(join(config.localM2Path, "com", "example", name, version, `${name}-${version}-sources.jar`), {
        [filePath]: lines.join("\n")
      });
      writeFileSync(join(fixtureRoot, "build.gradle"), `dependencies {\n    implementation "${coordinate}"\n}\n`);

      const service = new SourceService(config);
      const seeded = await service.resolveArtifact({ target: { kind: "coordinate", value: coordinate }, mapping: storedMapping });
      const { artifactId } = seeded;
      assert.equal(seeded.mappingApplied, storedMapping);
      const storedProvenance = service.getArtifact(artifactId).provenance;
      const lookups: string[][] = [];
      (service as unknown as { mappingService: unknown }).mappingService = {
        async findMapping(input: { name: string; sourceMapping: string; targetMapping: string }) {
          lookups.push([input.name, input.sourceMapping, input.targetMapping]);
          return input.name === "com.example.Query" ? exactClassMapping(className) : { resolved: false };
        }
      };

      const target = kind === "dependency"
        ? { kind, group, name, projectPath: fixtureRoot }
        : { kind, coordinate };
      const input = { target, classes: [className], ...defined({ mapping }) };
      const currentMapping = mapping ?? "obfuscated";
      const read = await injected("source-read", { ...input, mode: "snippet", maxLines: 2, withProvenance: true }, service);
      const [item] = read.result!.items!;
      assert.equal(item!.status, "ok");
      assert.equal(read.meta.warnings?.some((warning) => warning.code === "namespace_fallback") ?? false, false);
      assert.deepEqual(read.result!.artifact, { artifactId, version, mappingApplied: currentMapping });
      assert.equal(item!.artifactId, undefined);
      assert.equal(item!.mappingApplied, undefined);
      assert.equal(item!.sourceText, lines.slice(0, 2).join("\n"));
      assert.ok(item!.provenance.transformChain.includes(
        currentMapping === "mojang" ? "mapping:mojang-source-backed" : "mapping:obfuscated-pass-through"
      ));

      const byId = { kind: "artifact", artifactId };
      const next = read.meta.nextActions!.find((action) => action.tool === "source-read")!;
      assert.deepEqual(next.params.target, byId);
      assert.equal(next.params.mapping, undefined);
      const continued = await injected("source-read", next.params, service);
      assert.equal(continued.result!.artifact.artifactId, artifactId);
      assert.equal(continued.meta.warnings?.some((warning) => warning.code === "namespace_fallback") ?? false, false);
      assert.equal(continued.result!.items![0]!.sourceText, lines.slice(2).join("\n"));

      const outputDir = join(fixtureRoot, "export");
      const exported = await injected("source-export", { ...input, outputDir }, service);
      assert.deepEqual(exported.result!.artifact, read.result!.artifact);
      assert.equal(exported.meta.warnings?.some((warning) => warning.code === "namespace_fallback") ?? false, false);
      assert.equal(exported.result!.items![0]!.mappingApplied, undefined);
      const outputPath = join(outputDir, filePath);
      assert.equal(exported.result!.items![0]!.path, outputPath);
      assert.equal(readFileSync(outputPath, "utf8"), lines.join("\n"));
      assert.deepEqual(lookups, []);

      const translated = await injected("source-read", {
        ...input, classes: ["com.example.Query"], mode: "full"
      }, service);
      assert.equal(translated.result!.artifact.artifactId, artifactId);
      assert.equal(translated.result!.items![0]!.status, "ok");
      assert.equal(translated.result!.items![0]!.mappingApplied, storedMapping);
      assert.equal(translated.result!.items![0]!.sourceText, lines.join("\n"));

      const explicit = await injected("source-read", {
        target: byId, classes: ["com.example.Query"], mapping: currentMapping, mode: "full"
      }, service);
      assert.equal(explicit.result!.artifact.mappingApplied, storedMapping);
      assert.equal(explicit.result!.items![0]!.sourceText, lines.join("\n"));
      assert.deepEqual(lookups, [
        ["com.example.Query", currentMapping, storedMapping],
        ["com.example.Query", currentMapping, storedMapping]
      ]);
      assert.equal(service.getArtifact(artifactId).mappingApplied, storedMapping);
      assert.deepEqual(service.getArtifact(artifactId).provenance, storedProvenance);
    });
  }
});

test("source-export follows the translated class's source filename while default reads keep their output shape", async () => {
  const fixtureRoot = mkdtempSync(join(root, "export-mapped-name-"));
  const service = new SourceService(buildTestConfig(fixtureRoot));
  const source = "package a.b;\npublic class C { public int mappedMarker; }\n";
  seedIndexedArtifact(service, {
    artifactId: "mapped-export", origin: "local-jar", requestedMapping: "mojang", mappingApplied: "obfuscated",
    qualityFlags: [], version: "1.21.10",
    files: [{ filePath: "a/b/C.java", content: source }],
    symbols: [{ filePath: "a/b/C.java", symbolKind: "class", symbolName: "C", qualifiedName: "a.b.C", line: 2 }]
  });
  (service as unknown as { mappingService: unknown }).mappingService = {
    async findMapping(input: { kind: string; name: string; sourceMapping: string; targetMapping: string }) {
      assert.equal(input.kind, "class");
      assert.equal(input.name, "com.mojang.NamedClass");
      assert.equal(input.sourceMapping, "mojang");
      assert.equal(input.targetMapping, "obfuscated");
      return { resolved: true, status: "resolved", resolvedSymbol: { kind: "class", name: "a.b.C" }, candidates: [], warnings: [] };
    }
  };
  const defaultRead = await service.getClassSource({ artifactId: "mapped-export", className: "com.mojang.NamedClass", mapping: "mojang", mode: "full" });
  assert.equal(defaultRead.sourceText, source.replace(/\n$/, ""));
  assert.equal(Object.hasOwn(defaultRead, "sourceFilePath"), false, "internal export metadata is absent from ordinary service reads");
  const exportRead = await service.getClassSource(
    { artifactId: "mapped-export", className: "com.mojang.NamedClass", mapping: "mojang", mode: "full" },
    { includeSourceFilePath: true }
  );
  assert.equal(exportRead.sourceFilePath, "a/b/C.java");
  const outputDir = join(fixtureRoot, "export");
  const reply = await injected("source-export", {
    target: { kind: "artifact", artifactId: "mapped-export" }, classes: ["com.mojang.NamedClass"], mapping: "mojang", outputDir
  }, service);
  const item = reply.result!.items![0]!;
  assert.equal(item.status, "ok", JSON.stringify(reply));
  assert.equal(item.path, join(outputDir, "a/b/C.java"));
  assert.equal(readFileSync(item.path, "utf8"), source.replace(/\n$/, ""));
  assert.equal(existsSync(join(outputDir, "com/mojang/NamedClass.java")), false);
});

test("file-read can serve a binary jar resource before its first Java source read", async (t) => {
  const fixture = mkdtempSync(join(root, "resource-only-"));
  const jar = join(fixture, "lib.jar");
  await createJar(jar, {
    "com/example/Main.class": buildClassFile({ internalName: "com/example/Main" }),
    "assets/sample.json": JSON.stringify({ ok: true })
  });
  const service = new SourceService(buildTestConfig(fixture, { vineflowerJarPath }));
  t.mock.method(javaRunner, "assertAvailable", async () => {});
  const runs = t.mock.method(javaRunner, "run", async (options: JavaProcessOptions) => {
    const output = join(options.args.at(-1)!, "com/example");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "Main.java"), "package com.example; public class Main {}");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const spec = RESOLUTION_TOOL_SPECS.find((entry) => entry.name === "file-read")!;
  const read = async (target: object, filePath: string) => (await runCatalogTool(
    spec, { target, filePath }, injectedRuntime(service)
  )).structuredContent as Envelope;
  const resource = await read({ kind: "jar", jarPath: jar }, "assets/sample.json");
  assert.equal(resource.result?.content, JSON.stringify({ ok: true }), JSON.stringify(resource));
  const resourcesOnly = join(fixture, "assets.jar");
  await createJar(resourcesOnly, { "assets/sample.json": "{}" });
  const assets = await read({ kind: "jar", jarPath: resourcesOnly }, "assets/sample.json");
  assert.equal(assets.result?.content, "{}", JSON.stringify(assets));
  assert.equal(runs.mock.callCount(), 0);
  const target = { kind: "artifact", artifactId: resource.result!.artifact.artifactId };
  const listed = await service.listArtifactFiles({ artifactId: target.artifactId, limit: 10 });
  assert.deepEqual(listed.items, ["com/example/Main.java"]);
  const source = await read(target, "com/example/Main.java");
  assert.match(source.result?.content, /class Main/, JSON.stringify(source));
  assert.equal(runs.mock.callCount(), 1);
});

test("a broken binary fallback reports the cause for a present class and keeps a real miss", async (t) => {
  const fixture = mkdtempSync(join(root, "fallback-failure-"));
  const jar = join(fixture, "lib.jar");
  await createJar(jar, { "p/Main.class": buildClassFile({ internalName: "p/Main" }) });
  await createJar(join(fixture, "lib-sources.jar"), { "p/Other.java": "package p; public class Other {}" });
  const service = new SourceService(buildTestConfig(fixture, { vineflowerJarPath }));
  t.mock.method(javaRunner, "assertAvailable", async () => {
    throw createError({ code: ERROR_CODES.JAVA_UNAVAILABLE, message: "Java unavailable" });
  });
  t.mock.method(javaRunner, "run", async () => {
    throw createError({ code: ERROR_CODES.JAVA_UNAVAILABLE, message: "Java unavailable" });
  });
  const reply = await injected("source-read", {
    target: { kind: "jar", jarPath: jar }, classes: ["p.Main", "p.Absent"], mode: "full"
  }, service);
  assert.deepEqual(reply.result?.items.map((item) => item.error?.code), ["ERR_JAVA_UNAVAILABLE", "ERR_CLASS_NOT_FOUND"]);
});

test("source-read and source-export honor per-call decompilation policy for partial sources and initial resolution", async (t) => {
  const runs = { calls: [] as JavaProcessOptions[] };
  t.mock.method(javaRunner, "assertAvailable", async () => {});
  t.mock.method(javaRunner, "run", async (options: JavaProcessOptions) => {
    runs.calls.push(options);
    const outputDir = options.args.at(-1)!;
    mkdirSync(join(outputDir, "com/example"), { recursive: true });
    writeFileSync(join(outputDir, "com/example/Main.java"), "package com.example;\npublic class Main {\n  public int fallbackMarker;\n}\n");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  for (const name of ["source-read", "source-export"] as const) {
    for (const allowDecompile of [false, undefined, true]) {
      const fixtureRoot = mkdtempSync(join(root, "decompile-policy-"));
      const binary = join(fixtureRoot, "library.jar");
      await createJar(binary, { "com/example/Main.class": buildClassFile({ internalName: "com/example/Main" }) });
      await createJar(join(fixtureRoot, "library-sources.jar"), { "com/example/Other.java": "package com.example; public class Other {}" });
      const service = new SourceService(buildTestConfig(fixtureRoot, { vineflowerJarPath }));
      const resolved = await service.resolveArtifact({ target: { kind: "jar", value: binary }, allowDecompile: false });
      const beforeRuns = runs.calls.length;
      const args = {
        target: { kind: "artifact", artifactId: resolved.artifactId }, classes: ["com.example.Main"], mode: "full",
        ...(allowDecompile !== undefined ? { allowDecompile } : {}),
        ...(name === "source-export" ? { outputDir: join(fixtureRoot, "export") } : {})
      };
      const reply = await injected(name, args, service);
      assert.equal(reply.error, undefined, JSON.stringify(reply));
      const item = reply.result!.items![0]!;
      if (allowDecompile === false) {
        // The class is in the binary jar; only the decompilation this call declined stands between it and its source.
        assert.equal(item.status, "unavailable", JSON.stringify(reply));
        assert.equal(item.error.code, "ERR_DECOMPILE_DISABLED");
        assert.match(item.error.detail, /decompil\w+ was declined on this call/);
        assert.notDeepEqual([item.error.retryClass, item.error.issueOrigin], ["permanent", "code_issue"]);
        assert.equal(runs.calls.length, beforeRuns, "a partial source jar must not start Vineflower when false");
        assert.equal(existsSync(join(fixtureRoot, "export/com/example/Main.java")), false);
        const { allowDecompile: _declined, ...permitted } = args;
        assert.deepEqual(reply.meta.nextActions!.map(({ tool, params }) => ({ tool, params })), [
          { tool: name, params: permitted },
          { tool: "member-list", params: { target: args.target, classes: ["com.example.Main"] } }
        ]);
        for (const action of reply.meta.nextActions!) {
          assert.deepEqual(finalizeNextActions([action]), [action], JSON.stringify(action));
        }
        const members = await injected("member-list", reply.meta.nextActions![1]!.params, service);
        assert.equal(members.result!.items![0]!.status, "ok", JSON.stringify(members));
        // The source service behind get-class-source reports the same refusal with its own recovery call.
        await assert.rejects(
          service.getClassSource({ artifactId: resolved.artifactId, className: "com.example.Main", mode: "full", allowDecompile: false }),
          (error: { code?: string; details?: Record<string, any> }) => {
            assert.equal(error.code, "ERR_DECOMPILE_DISABLED");
            assert.deepEqual(error.details?.suggestedCall, {
              tool: "get-class-source",
              params: { className: "com.example.Main", target: { kind: "artifact", artifactId: resolved.artifactId }, mode: "full" }
            });
            return true;
          }
        );
        // The recovery call reads the class name in the namespace the caller named.
        await assert.rejects(
          service.getClassSource({
            artifactId: resolved.artifactId, className: "com.example.Main", mode: "full", mapping: "obfuscated", allowDecompile: false
          }),
          (error: { code?: string; details?: Record<string, any> }) => {
            assert.equal(error.code, "ERR_DECOMPILE_DISABLED");
            assert.deepEqual(error.details?.suggestedCall, {
              tool: "get-class-source",
              params: {
                className: "com.example.Main",
                target: { kind: "artifact", artifactId: resolved.artifactId },
                mode: "full",
                mapping: "obfuscated"
              }
            });
            return true;
          }
        );

        // A class in neither the sources nor the binary jar stays not_found.
        const absent = await injected(name, { ...args, classes: ["com.example.Absent"] }, service);
        assert.equal(absent.result!.items![0]!.status, "not_found", JSON.stringify(absent));
        assert.equal(absent.result!.items![0]!.error.code, "ERR_CLASS_NOT_FOUND");
      } else {
        assert.equal(item.status, "ok", JSON.stringify(reply));
        const text = name === "source-read" ? item.sourceText : readFileSync(item.path, "utf8");
        assert.match(text, /fallbackMarker/);
        assert.equal(runs.calls.length, beforeRuns + 1, "absent and true retain binary fallback");
        const fallbackRead = await service.getClassSource(
          { artifactId: resolved.artifactId, className: "com.example.Main", mode: "full" },
          { includeSourceFilePath: true }
        );
        const cached = await injected(name, { ...args, allowDecompile: false }, service);
        assert.equal(cached.result?.items?.[0]?.status, "ok", JSON.stringify(cached));
        assert.equal(runs.calls.length, beforeRuns + 1);
        assert.equal(fallbackRead.sourceFilePath, "com/example/Main.java", "the path comes from the binary fallback artifact");
      }

      const binaryOnly = join(fixtureRoot, "binary-only.jar");
      await createJar(binaryOnly, { "com/example/Main.class": buildClassFile({ internalName: "com/example/Main" }) });
      const initialRuns = runs.calls.length;
      const initial = await injected(name, { ...args, target: { kind: "jar", jarPath: binaryOnly } }, service);
      if (allowDecompile === false) {
        assert.equal(initial.error?.code, "ERR_SOURCE_NOT_FOUND", JSON.stringify(initial));
        assert.equal(runs.calls.length, initialRuns, "false also governs initial target resolution");
      } else {
        assert.equal(initial.result!.items![0]!.status, "ok", JSON.stringify(initial));
        assert.equal(runs.calls.length, initialRuns + 1);
        // false declines running a decompile, not reading the one this call just cached.
        const cached = await injected(name, { ...args, allowDecompile: false, target: { kind: "jar", jarPath: binaryOnly } }, service);
        assert.equal(cached.result?.items?.[0]?.status, "ok", JSON.stringify(cached));
        assert.equal(runs.calls.length, initialRuns + 1, "reading the cached decompilation runs no decompiler");
      }
    }
  }
});

test("false reads a Minecraft version's cached decompiled source and refuses an uncached one without decompiling", async (t) => {
  const version = "26.3";
  const className = "net.minecraft.world.item.Item";
  const runs: JavaProcessOptions[] = [];
  t.mock.method(javaRunner, "assertAvailable", async () => {});
  t.mock.method(javaRunner, "run", async (options: JavaProcessOptions) => {
    runs.push(options);
    const outputDir = options.args.at(-1)!;
    mkdirSync(join(outputDir, "net/minecraft/world/item"), { recursive: true });
    writeFileSync(
      join(outputDir, "net/minecraft/world/item/Item.java"),
      "package net.minecraft.world.item;\npublic class Item {\n  public int decompiledMarker;\n}\n"
    );
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const runtimeJar = join(mkdtempSync(join(root, "runtime-jar-")), "client.jar");
  // A 26.1+ runtime jar as it ships: version.json, SharedConstants and no .java entries.
  await createJar(runtimeJar, {
    "version.json": JSON.stringify({ id: version }),
    "net/minecraft/SharedConstants.class": buildClassFile({ internalName: "net/minecraft/SharedConstants" }),
    "net/minecraft/world/item/Item.class": buildClassFile({ internalName: "net/minecraft/world/item/Item" })
  });
  const projectPath = mkdtempSync(join(root, "runtime-project-"));
  const sourceNotFound = createError({ code: ERROR_CODES.SOURCE_NOT_FOUND, message: "x" });
  const expectedRetryClass = (await injected("source-read", { target: jarTarget(), classes: ["a.B"] },
    stubServices({ resolveArtifact: async () => { throw sourceNotFound; } }))).error!.retryClass;
  assert.ok(expectedRetryClass, "positive control: the code's own retryClass is known");

  const targets: Array<[string, Record<string, unknown>]> = [
    ["version", { kind: "version", version }],
    ["version with projectPath", { kind: "version", version, projectPath }],
    ["runtime jar", { kind: "jar", jarPath: runtimeJar }]
  ];
  await withEnv({ MCP_VINEFLOWER_JAR_PATH: vineflowerJarPath }, () =>
    withVersionManifestStub({ version, clientJarBytes: readFileSync(runtimeJar) }, async () => {
      for (const [label, target] of targets) {
        for (const mapping of [undefined, "mojang"] as const) {
          const caseLabel = `${label}, mapping ${mapping ?? "omitted"}`;
          const fixtureRoot = mkdtempSync(join(root, "version-no-decompile-"));
          const service = new SourceService(buildTestConfig(fixtureRoot, { vineflowerJarPath }));
          const request = { target, classes: [className], mode: "full", ...defined({ mapping }) };

          const before = runs.length;
          const cold = await injected("source-read", { ...request, allowDecompile: false }, service);
          assert.equal(cold.error?.code, "ERR_SOURCE_NOT_FOUND", `${caseLabel}: ${JSON.stringify(cold)}`);
          assert.equal(cold.error!.retryClass, expectedRetryClass, `${caseLabel}: the code's retryClass is kept`);
          assert.match(cold.error!.detail, new RegExp(`Minecraft ${version.replace(".", "\\.")}\\b`), caseLabel);
          assert.doesNotMatch(cold.error!.detail, /\.jar|downloads/, `${caseLabel}: no cache path in the message`);
          assert.deepEqual(cold.error!.hints, [
            `Minecraft versions publish no sources jar, so Minecraft ${version} is readable only from its decompilation, ` +
              "which allowDecompile: false does not start."
          ], caseLabel);
          assert.equal(
            (cold.meta.nextActions ?? []).some((action) => action.params.allowDecompile !== false), false,
            `${caseLabel}: no follow-up turns the declined decompile back on: ${JSON.stringify(cold.meta.nextActions)}`
          );
          assert.equal(runs.length, before, `${caseLabel}: the refusal runs no decompiler`);

          const warmed = await injected("source-read", request, service);
          assert.equal(warmed.result?.items?.[0]?.status, "ok", `${caseLabel}: ${JSON.stringify(warmed)}`);
          assert.equal(runs.length, before + 1, `${caseLabel}: positive control: the default call decompiles once`);

          const warm = await injected("source-read", { ...request, allowDecompile: false }, service);
          assert.equal(warm.error, undefined, `${caseLabel}: ${JSON.stringify(warm)}`);
          assert.deepEqual(warm.result, warmed.result, `${caseLabel}: false serves what the default call serves`);
          assert.match(warm.result!.items![0]!.sourceText, /decompiledMarker/);
          assert.equal(runs.length, before + 1, `${caseLabel}: reading the cached decompilation runs no decompiler`);
        }
      }
    })
  );
});

for (const [label, targetKind, sourcesJar] of [
  ["a binary jar", "jar", false],
  ["a Minecraft version", "version", false],
  ["a class missing from an incomplete sources jar", "jar", true]
] as const) {
  test(`false still serves the decompiled source of ${label} from an index of an older version`, async (t) => {
    const version = "26.3";
    const className = "net.minecraft.world.item.Item";
    t.mock.method(javaRunner, "assertAvailable", async () => {});
    const runs = t.mock.method(javaRunner, "run", async (options: JavaProcessOptions) => {
      const outputDir = join(options.args.at(-1)!, "net/minecraft/world/item");
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(join(outputDir, "Item.java"), "package net.minecraft.world.item;\npublic class Item {\n  public int decompiledMarker;\n}\n");
      return { exitCode: 0, stdoutTail: "", stderrTail: "" };
    });
    const fixtureRoot = mkdtempSync(join(root, "older-index-"));
    const binary = join(fixtureRoot, "client.jar");
    await createJar(binary, {
      ...(targetKind === "version" ? {
        "version.json": JSON.stringify({ id: version }),
        "net/minecraft/SharedConstants.class": buildClassFile({ internalName: "net/minecraft/SharedConstants" })
      } : {}),
      "net/minecraft/world/item/Item.class": buildClassFile({ internalName: "net/minecraft/world/item/Item" })
    });
    if (sourcesJar) await createJar(join(fixtureRoot, "client-sources.jar"), { "a/Other.java": "package a;\npublic class Other {}\n" });
    const config = buildTestConfig(fixtureRoot, { vineflowerJarPath });
    const request = {
      target: targetKind === "version" ? { kind: "version", version } : { kind: "jar", jarPath: binary },
      classes: [className], mode: "full"
    };

    await withEnv({ MCP_VINEFLOWER_JAR_PATH: vineflowerJarPath }, () =>
      withVersionManifestStub({ version, clientJarBytes: readFileSync(binary) }, async () => {
        const older = new SourceService(config);
        const indexed = await injected("source-read", request, older);
        assert.equal(indexed.result?.items?.[0]?.status, "ok", JSON.stringify(indexed));
        assert.equal(runs.mock.callCount(), 1, "positive control: the default call decompiles");
        const artifactId = indexed.result!.items![0]!.artifactId ?? indexed.result!.artifact.artifactId;
        assert.equal(older.getArtifact(artifactId).isDecompiled, true);
        ageIndex(older, artifactId);
        const before = storedIndex(older, artifactId);
        rmSync(join(config.cacheDir, "decompiled"), { recursive: true });

        const service = new SourceService(config);
        const served = await injected("source-read", { ...request, allowDecompile: false }, service);
        assert.equal(served.error, undefined, JSON.stringify(served));
        assert.deepEqual(served.result, indexed.result, "false serves what the default call served before the upgrade");
        const search = async (query: string) =>
          (await service.searchClassSource({ artifactId, query, intent: "symbol" })).hits.map((hit) => hit.symbol?.symbolName);
        assert.deepEqual(await search("decompiledMarker"), ["decompiledMarker"]);
        assert.deepEqual(await search("staleSymbol"), []);
        assert.deepEqual(storedIndex(service, artifactId).files, before.files);
        assert.equal(runs.mock.callCount(), 1, "no decompiler runs");
      })
    );
  });
}

test("source-read suggests class spellings without distant word extensions", async () => {
  const service = new SourceService(buildTestConfig(mkdtempSync(join(root, "class-spellings-"))));
  const names = ["ServerWorldEvents", "ServerWorlds"];
  seedIndexedArtifact(service, {
    artifactId: "class-spellings", origin: "local-jar", requestedMapping: "mojang", mappingApplied: "mojang",
    qualityFlags: [], files: names.map(name => ({
      filePath: `example/${name}.java`, content: `package example; public class ${name} {}`
    })),
    symbols: names.map(name => ({
      filePath: `example/${name}.java`, symbolKind: "class", symbolName: name, qualifiedName: `example.${name}`, line: 1
    }))
  });
  const reply = await injected("source-read", {
    target: { kind: "artifact", artifactId: "class-spellings" }, classes: ["example.ServerWorld"]
  }, service);
  assert.deepEqual(reply.result!.items![0]!.error.didYouMean, [
    { className: "example.ServerWorlds", matchReason: "edit-distance:1" }
  ]);
});

test("a class missing from a version target offers the vanilla scope, which holds the client-only classes", async () => {
  const fixtureRoot = mkdtempSync(join(root, "vanilla-retry-"));
  const service = new SourceService(buildTestConfig(fixtureRoot));
  const provenance = {
    target: { kind: "version", value: "1.21.10" }, resolvedAt: "x",
    resolvedFrom: { origin: "local-jar", version: "1.21.10" }, transformChain: []
  };
  seedIndexedArtifact(service, {
    artifactId: "merged-artifact", origin: "local-jar", requestedMapping: "mojang", mappingApplied: "mojang",
    qualityFlags: ["source-backed"], version: "1.21.10", binaryJarPath: join(fixtureRoot, "merged.jar"),
    files: [{ filePath: "net/minecraft/world/item/Item.java", content: "package net.minecraft.world.item;\npublic class Item {}\n" }],
    symbols: [{ filePath: "net/minecraft/world/item/Item.java", symbolKind: "class", symbolName: "Item", qualifiedName: "net.minecraft.world.item.Item", line: 2 }],
    provenance
  });
  stubExplorer(service, { throwError: createError({ code: ERROR_CODES.CLASS_NOT_FOUND, message: "Class not found." }) });
  // The flags a resolution that took a Loom cache sources jar reports.
  const loomSources = ["source-backed", "source-jar-found", "source-jar-validated"];
  let resolvedFlags = loomSources;
  // Resolution is stubbed to the seeded artifact; no jar is downloaded.
  (service as unknown as { resolveArtifact: unknown }).resolveArtifact = async () => ({
    artifactId: "merged-artifact", origin: "local-jar", isDecompiled: false, requestedMapping: "mojang",
    mappingApplied: "mojang", version: "1.21.10", binaryJarPath: join(fixtureRoot, "merged.jar"), provenance,
    qualityFlags: [...resolvedFlags],
    artifactContents: { sourceKind: "source-jar", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
    warnings: []
  });
  const missing = "net.minecraft.client.gui.screens.TitleScreen";
  const reason =
    'Client-only classes can be missing from merged split-source indexes; scope "vanilla" decompiles the client jar, which contains them.';
  for (const name of ["source-read", "member-list"]) {
    const options = name === "source-read" ? { mode: "metadata" } : {
      access: "all", includeInherited: true, includeSynthetic: true, memberPattern: "render",
      withDescriptors: true, withAnnotations: true, limit: 7, detail: "full"
    };
    for (const projectPath of ["/ws", undefined]) {
      const reply = await injected(name, {
        target: { kind: "version", version: "1.21.10", scope: "merged", ...(projectPath !== undefined ? { projectPath } : {}) },
        classes: [missing],
        ...(projectPath === undefined ? { mapping: "mojang" } : {}),
        ...options
      }, service);
      assert.equal(reply.result!.items![0]!.status, "not_found", JSON.stringify(reply));
      const retry = reply.meta.nextActions?.find((action) => action.params.target?.scope === "vanilla");
      assert.deepEqual(retry, {
        tool: name,
        params: {
          target: { kind: "version", version: "1.21.10", scope: "vanilla" }, classes: [missing], mapping: "mojang", ...options
        },
        reason
      }, `${name} with projectPath ${projectPath}: ${JSON.stringify(reply.meta.nextActions)}`);
      assert.deepEqual(finalizeNextActions([retry!]), [retry]);
      assert.ok(reply.meta.nextActions!.some((action) => action.tool === "class-find"), "the existing recovery stays");
    }
    // A merged-scope request whose resolution took no Loom sources jar (no candidate, or a 26.1+ release, which
    // skips the search) read the client jar, which is what the vanilla scope reads.
    resolvedFlags = ["decompiled"];
    for (const projectPath of ["/ws", undefined]) {
      const reply = await injected(name, {
        target: { kind: "version", version: "1.21.10", scope: "merged", ...(projectPath !== undefined ? { projectPath } : {}) },
        classes: [missing], mapping: "mojang", ...options
      }, service);
      assert.equal(reply.result!.items![0]!.status, "not_found", JSON.stringify(reply));
      assert.ok(reply.meta.nextActions!.some((action) => action.tool === "class-find"), "positive control: recovery is offered");
      assert.equal(
        reply.meta.nextActions!.some((action) => action.params.target?.scope === "vanilla"), false,
        `${name} with projectPath ${projectPath}: the client jar is not offered again: ${JSON.stringify(reply.meta.nextActions)}`
      );
    }
    resolvedFlags = loomSources;
    // Without scope or projectPath a version target before 26.1 already reads the vanilla client jar.
    for (const target of [{ kind: "version", version: "1.21.10", scope: "vanilla" }, { kind: "version", version: "1.21.10" }]) {
      const vanilla = await injected(name, { target, classes: [missing], mapping: "mojang" }, service);
      assert.equal(vanilla.result!.items![0]!.status, "not_found");
      assert.ok(vanilla.meta.nextActions!.some((action) => action.tool === "class-find"), "positive control: recovery is offered");
      assert.equal(
        vanilla.meta.nextActions?.some((action) => action.params.target?.scope === "vanilla"), false,
        `a call that reads the vanilla jar is not offered it again: ${JSON.stringify(target)}`
      );
    }
  }
});

/**
 * Services whose target resolves to a Minecraft 26.3 artifact (or, with
 * `dependency`, to a library artifact) that holds none of the requested
 * classes; each read fails as the source service fails a missing class, with
 * a find-class suggestion on the same artifact.
 */
function missingClassServices(options: { dependency?: boolean } = {}): CatalogServices {
  const missing = (className: string) => createError({
    code: ERROR_CODES.CLASS_NOT_FOUND,
    message: `Source for class "${className}" was not found.`,
    details: {
      className,
      nextAction: `Use find-class to resolve the correct fully-qualified name for "${className.split(".").at(-1)}".`,
      ...buildSuggestedCall({ tool: "find-class", params: { className: className.split(".").at(-1), artifactId: "artifact-stub" } })
    }
  });
  return stubServices({
    resolveArtifact: async (input: any) => ({
      artifactId: "artifact-stub", origin: "decompiled", isDecompiled: true, requestedMapping: "obfuscated",
      mappingApplied: "obfuscated",
      version: options.dependency ? "0.161.0+26.3" : "26.3",
      ...(options.dependency ? { coordinate: "net.fabricmc.fabric-api:fabric-api:0.161.0+26.3" } : {}),
      provenance: {
        target: input.target, resolvedAt: "", resolvedFrom: { origin: "decompiled", version: "26.3" }, transformChain: [],
        ...(options.dependency
          ? { dependencyResolution: { group: "net.fabricmc.fabric-api", name: "fabric-api", resolvedVersion: "0.161.0+26.3", source: "explicit", cacheHit: false } }
          : { unobfuscatedRuntime: true })
      },
      qualityFlags: ["decompiled"],
      artifactContents: { sourceKind: "decompiled", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
      warnings: []
    }),
    getClassSource: async (input: any) => { throw missing(input.className); },
    getClassMembers: async (input: any) => { throw missing(input.className); },
    findClassIncludingNested: async () => ({ matches: [], total: 0, warnings: [] })
  });
}

test("a loader or library class missing from a Minecraft artifact points to its dependency target", async () => {
  const fabricClass = "net.fabricmc.fabric.api.event.lifecycle.v1.ServerChunkEvents";
  const libraryClass = "org.example.lib.Widget";
  const fabricHint =
    `Look up "${fabricClass}" in the loader or library artifact that supplies it. ` +
    'Use target { kind: "dependency", group, name, projectPath }; for Fabric API that is group "net.fabricmc.fabric-api" and ' +
    'name "fabric-api", which also searches its modules.';
  const extras: Record<string, Record<string, unknown>> = {
    "source-read": { mode: "full", allowDecompile: true },
    "source-export": { outputDir: join(root, "library-export"), allowDecompile: true },
    "member-list": { access: "all", detail: "summary" }
  };
  for (const name of ["source-read", "source-export", "member-list"]) {
    for (const projectPath of ["/ws", undefined]) {
      const label = `${name}, projectPath ${projectPath ?? "omitted"}`;
      const target = { kind: "version", version: "26.3", ...defined({ projectPath }) };
      const reply = await injected(name, { target, classes: [fabricClass], mapping: "mojang", ...extras[name] }, missingClassServices());
      const item = reply.result!.items![0]!;
      assert.equal(item.status, "not_found", `${label}: ${JSON.stringify(reply)}`);
      assert.equal(item.error.code, "ERR_CLASS_NOT_FOUND");
      assert.deepEqual(item.error.hints, [fabricHint], label);
      // The same read on the dependency, without mapping: a library is read in its own names.
      const sameRead: Record<string, Record<string, unknown>> = {
        "source-read": { mode: "full", allowDecompile: true },
        "source-export": { outputDir: join(root, "library-export"), mode: "full", allowDecompile: true },
        "member-list": {
          access: "all", detail: "summary", includeSynthetic: false, includeInherited: false,
          withDescriptors: false, withAnnotations: false, limit: 150
        }
      };
      const expectedParams = {
        target: { kind: "dependency", group: "net.fabricmc.fabric-api", name: "fabric-api", projectPath: projectPath ?? "<project-path>" },
        classes: [fabricClass],
        ...sameRead[name]
      };
      assert.deepEqual(reply.meta.nextActions!.map(({ tool, params, template }) => ({ tool, params, ...defined({ template }) })), [
        { tool: name, params: expectedParams, ...(projectPath === undefined ? { template: true } : {}) }
      ], `${label}: only the dependency follow-up, no class-find on the same artifact: ${JSON.stringify(reply.meta.nextActions)}`);
      const action = reply.meta.nextActions![0]!;
      if (projectPath !== undefined) assert.deepEqual(finalizeNextActions([action]), [action], `${label}: the call validates`);
      else assert.match(action.reason!, /<project-path>/, label);
    }

    // javax.annotation (JSR-305) and com.sun.jna (JNA) are Maven libraries, not the Java platform.
    for (const className of [libraryClass, "javax.annotation.Nullable", "com.sun.jna.Native"]) {
      const library = await injected(name, {
        target: { kind: "version", version: "26.3", projectPath: "/ws" }, classes: [className], ...extras[name]
      }, missingClassServices());
      const libraryAction = library.meta.nextActions!;
      assert.equal(libraryAction.length, 1, `${name} ${className}: ${JSON.stringify(libraryAction)}`);
      assert.equal(libraryAction[0]!.template, true, `${name} ${className}: another library's group and name are placeholders`);
      assert.deepEqual(libraryAction[0]!.params.target, { kind: "dependency", group: "<group>", name: "<name>", projectPath: "/ws" });
      assert.match(library.result!.items![0]!.error.hints[0], /target \{ kind: "dependency", group, name, projectPath \}\.$/);
    }

    // Unqualified names, Minecraft's own packages, the Java platform's packages,
    // which no Maven dependency holds, and a library artifact keep the class-find recovery.
    const unchanged: Array<[string, string, CatalogServices]> = [
      ["unqualified", "ServerChunkEvents", missingClassServices()],
      ["nested name without a package", "Entity.RemovalReason", missingClassServices()],
      ["net.minecraft", "net.minecraft.world.level.storage.DimensionDataStorage", missingClassServices()],
      ["com.mojang", "com.mojang.blaze3d.Missing", missingClassServices()],
      ...["java.lang.String", "jdk.internal.misc.Unsafe", "sun.misc.Unsafe"]
        .map((className): [string, string, CatalogServices] => [className, className, missingClassServices()]),
      ["library artifact", fabricClass, missingClassServices({ dependency: true })]
    ];
    for (const [caseLabel, className, services] of unchanged) {
      const reply = await injected(name, {
        target: { kind: "version", version: "26.3", projectPath: "/ws" }, classes: [className], ...extras[name]
      }, services);
      assert.equal(reply.result!.items![0]!.status, "not_found", `${name} ${caseLabel}`);
      assert.match(reply.result!.items![0]!.error.hints[0], /^Use class-find/, `${name} ${caseLabel}`);
      assert.ok(reply.meta.nextActions!.some((entry) => entry.tool === "class-find"), `${name} ${caseLabel}: class-find stays`);
      assert.equal(
        reply.meta.nextActions!.some((entry) => entry.params.target?.kind === "dependency"), false,
        `${name} ${caseLabel}: no dependency follow-up`
      );
    }
  }
});

test("a Fabric source miss under allowDecompile false offers the owning module's sources instead of the binary umbrella", async () => {
  const className = "net.fabricmc.fabric.api.event.lifecycle.v1.ServerChunkEvents";
  const moduleName = "fabric-lifecycle-events-v1";
  const moduleVersion = "1.0.0";
  await createJar(join(root, "m2", "net", "fabricmc", "fabric-api", moduleName, moduleVersion, `${moduleName}-${moduleVersion}-sources.jar`), {
    "net/fabricmc/fabric/api/event/lifecycle/v1/ServerChunkEvents.java":
      "package net.fabricmc.fabric.api.event.lifecycle.v1;\npublic class ServerChunkEvents {}\n"
  });

  for (const tool of ["source-read", "source-export"]) {
    const reply = await injected(tool, {
      target: { kind: "version", version: "26.3", projectPath: "/ws" },
      classes: [className],
      allowDecompile: false,
      ...(tool === "source-export" ? { outputDir: join(root, "library-module-export") } : {})
    }, missingClassServices());
    const item = reply.result!.items![0]!;
    assert.equal(item.status, "not_found");
    assert.match(item.error.hints[0], /mod-inspect.*module/);
    const [action] = reply.meta.nextActions!;
    assert.equal(action!.tool, tool);
    assert.equal(action!.template, true);
    assert.equal(action!.params.allowDecompile, false);
    assert.deepEqual(action!.params.target, {
      kind: "dependency", group: "net.fabricmc.fabric-api", name: "<fabric-module>", dependencyVersion: "<module-version>"
    });
    const replay = await catalog(tool, {
      ...action!.params,
      target: { ...action!.params.target, name: moduleName, dependencyVersion: moduleVersion }
    });
    assert.equal(replay.envelope.result?.items?.[0]?.status, "ok", JSON.stringify(replay.envelope));
  }
});

test("a library miss offers coordinate templates when dependency targets are disabled", async () => {
  await withEnv({ DEPENDENCY_TARGET_OFF: "1" }, async () => {
    for (const [className, allowDecompile, coordinate] of [
      ["net.fabricmc.fabric.api.event.Event", true, "net.fabricmc.fabric-api:fabric-api:<fabric-api-version>"],
      ["net.fabricmc.fabric.api.event.Event", false, "net.fabricmc.fabric-api:<fabric-module>:<module-version>"],
      ["org.example.lib.Widget", true, "<group>:<name>:<version>"]
    ] as const) {
      const reply = await injected("source-read", {
        target: { kind: "version", version: "26.3", projectPath: "/ws" },
        classes: [className], allowDecompile
      }, missingClassServices());
      const item = reply.result!.items![0]!;
      assert.equal(item.status, "not_found");
      assert.match(item.error.hints[0], /coordinate/);
      const [action] = reply.meta.nextActions!;
      assert.equal(action!.template, true);
      assert.equal(action!.params.allowDecompile, allowDecompile);
      assert.deepEqual(action!.params.target, { kind: "coordinate", coordinate });
    }
  });
});

test("a batch of library misses reuses the stored Minecraft target facts", async () => {
  const services = missingClassServices();
  let targetReads = 0;
  const reply = await injected("source-read", {
    target: { kind: "artifact", artifactId: "artifact-stub" },
    classes: ["net.fabricmc.fabric.api.event.Event", "org.example.lib.Widget"]
  }, {
    ...services,
    getArtifact: (artifactId) => {
      targetReads += 1;
      return { artifactId, qualityFlags: [], version: "26.3" } as ReturnType<CatalogServices["getArtifact"]>;
    },
    reportedArtifactNamespace: () => "mojang"
  });
  assert.deepEqual(reply.result!.items!.map((item) => item.status), ["not_found", "not_found"]);
  assert.deepEqual(reply.meta.nextActions!.map((action) => action.params.target.kind), ["dependency", "dependency"]);
  assert.equal(targetReads, 1);
});

test("a source continuation preserves false while reading an already indexed source", async () => {
  const first = await catalog("source-read", {
    target: jarTarget(), classes: ["com.example.Widget"], mode: "snippet", maxLines: 2, allowDecompile: false
  });
  assert.equal(first.envelope.error, undefined, JSON.stringify(first.envelope));
  const next = first.envelope.meta.nextActions!.find((action) => action.tool === "source-read")!;
  assert.equal(next.params.allowDecompile, false);
  const second = await catalog("source-read", next.params);
  assert.equal(second.envelope.result!.items![0]!.status, "ok");
  assert.deepEqual(second.envelope.result!.items![0]!.returnedRange, { start: 3, end: 4 });
});

test("served Mojang names on a proven unobfuscated runtime remain the source and member default", async () => {
  const fixtureRoot = mkdtempSync(join(root, "unobfuscated-"));
  const service = new SourceService(buildTestConfig(fixtureRoot));
  const className = "net.minecraft.server.Main";
  seedIndexedArtifact(service, {
    artifactId: "unobfuscated-artifact", origin: "local-jar", requestedMapping: "yarn", mappingApplied: "obfuscated",
    qualityFlags: [], version: "26.2", binaryJarPath: join(fixtureRoot, "runtime.jar"),
    files: [{ filePath: "net/minecraft/server/Main.java", content: "package net.minecraft.server;\npublic class Main {\n  public int serverPort;\n}\n" }],
    symbols: [],
    provenance: {
      target: { kind: "version", value: "26.2" }, resolvedAt: "2026-11-04", unobfuscatedRuntime: true,
      resolvedFrom: { origin: "local-jar", version: "26.2" }, transformChain: []
    }
  });
  (service as unknown as { mappingService: unknown }).mappingService = {
    async findMapping() { return { resolved: false, status: "not_found", candidates: [], warnings: [] }; }
  };
  stubExplorer(service, { fields: [{ ownerFqn: className, name: "serverPort", javaSignature: "public int serverPort", jvmDescriptor: "I", accessFlags: 1, isSynthetic: false }] });
  const target = { kind: "artifact", artifactId: "unobfuscated-artifact" };
  for (const name of ["source-read", "source-export", "member-list"]) {
    const reply = await injected(name, {
      target, classes: [className], ...(name === "source-export" ? { outputDir: join(fixtureRoot, "export") } : {})
    }, service);
    assert.equal(reply.result!.items![0]!.status, "ok", JSON.stringify(reply));
    assert.equal(reply.result!.artifact.mappingApplied, "mojang");
    assert.equal(reply.meta.warnings, undefined, JSON.stringify(reply.meta.warnings));
  }
});

test("false survives recovery actions from initial resolution and ambiguous nested source reads", async () => {
  const fixtureRoot = mkdtempSync(join(root, "source-recovery-"));
  const binary = buildClassFile({ internalName: "com/example/Shared" });
  const inner = await buildInnerJarBytes({ "com/example/Shared.class": binary, "com/example/Shared.java": "package com.example; public class Shared {}" });
  const shell = join(fixtureRoot, "shell.jar");
  await createShellJar(shell, { "META-INF/jars/a.jar": inner, "META-INF/jars/b.jar": inner });
  const service = new SourceService(buildTestConfig(fixtureRoot));
  const shellArtifact = await service.resolveArtifact({ target: { kind: "jar", value: shell } });
  for (const name of ["source-read", "source-export"] as const) {
    const reply = await injected(name, {
      target: { kind: "artifact", artifactId: shellArtifact.artifactId }, classes: ["com.example.Shared"], allowDecompile: false,
      ...(name === "source-export" ? { outputDir: join(fixtureRoot, "export") } : {})
    }, service);
    assert.equal(reply.error, undefined, JSON.stringify(reply));
    assert.equal(reply.result!.items![0]!.status, "ambiguous", JSON.stringify(reply));
    const actions = reply.meta.nextActions!.filter((action) => action.tool === "artifact-resolve");
    assert.equal(actions.length, 2);
    for (const action of actions) {
      assert.equal(action.params.allowDecompile, false);
      assert.deepEqual(finalizeNextActions([action]), [action]);
    }

    const mappingFailure = await injected(name, {
      target: { kind: "jar", jarPath }, classes: ["com.example.Widget"], mapping: "yarn", allowDecompile: false,
      ...(name === "source-export" ? { outputDir: join(fixtureRoot, "export") } : {})
    }, service);
    assert.equal(mappingFailure.error?.code, "ERR_MAPPING_NOT_APPLIED", JSON.stringify(mappingFailure));
    const recovery = mappingFailure.meta.nextActions!.find((action) => action.tool === "artifact-resolve")!;
    assert.equal(recovery.params.allowDecompile, false);
  }
  const uniqueShell = join(fixtureRoot, "unique-shell.jar");
  await createShellJar(uniqueShell, { "META-INF/jars/a.jar": inner });
  const uniqueArtifact = await service.resolveArtifact({ target: { kind: "jar", value: uniqueShell } });
  const redirectedRead = await service.getClassSource(
    { artifactId: uniqueArtifact.artifactId, className: "com.example.Shared", mode: "full", allowDecompile: false },
    { includeSourceFilePath: true }
  );
  assert.notEqual(redirectedRead.artifactId, uniqueArtifact.artifactId);
  assert.equal(redirectedRead.sourceFilePath, "com/example/Shared.java", "the path comes from the redirected nested artifact");
});

test("a cold nested class reports decompilation declined and can be read once indexed", async (t) => {
  const fixtureRoot = mkdtempSync(join(root, "nested-decompile-policy-"));
  const className = "com.example.Nested";
  const javaPath = "com/example/Nested.java";
  const inner = await buildInnerJarBytes({
    "com/example/Nested.class": buildClassFile({ internalName: "com/example/Nested" })
  });
  const outer = join(fixtureRoot, "shell.jar");
  await createShellJar(outer, { "META-INF/jars/nested.jar": inner });
  let decompilations = 0;
  t.mock.method(javaRunner, "assertAvailable", async () => {});
  t.mock.method(javaRunner, "run", async (options: JavaProcessOptions) => {
    decompilations += 1;
    const outputDir = options.args.at(-1)!;
    mkdirSync(join(outputDir, "com/example"), { recursive: true });
    writeFileSync(join(outputDir, javaPath), "package com.example; public class Nested {}\n");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const service = new SourceService(buildTestConfig(fixtureRoot, { vineflowerJarPath }));
  await service.resolveArtifact({ target: { kind: "jar", value: outer } });
  const params = { target: { kind: "jar", jarPath: outer }, classes: [className], mode: "full" };
  const requests = [
    { tool: "source-read", params },
    { tool: "source-export", params: { ...params, outputDir: join(fixtureRoot, "export") } }
  ];
  for (const request of requests) {
    const reply = await injected(request.tool, { ...request.params, allowDecompile: false }, service);
    const item = reply.result!.items![0]!;
    assert.equal(item.status, "unavailable", JSON.stringify(reply));
    assert.equal(item.error.code, "ERR_DECOMPILE_DISABLED");
    assert.deepEqual(reply.meta.nextActions!.map(({ tool, params }) => ({ tool, params })), [
      request,
      { tool: "member-list", params: { target: params.target, classes: params.classes } }
    ]);
  }
  assert.equal(decompilations, 0);

  const permitted = await injected("source-read", params, service);
  assert.match(permitted.result!.items![0]!.sourceText, /public class Nested/);
  assert.equal(decompilations, 1);
  for (const request of requests) {
    const reply = await injected(request.tool, { ...request.params, allowDecompile: false }, service);
    assert.equal(reply.result!.items![0]!.status, "ok", JSON.stringify(reply));
  }
  assert.equal(decompilations, 1);
});

test("source recovery keeps false on source calls without changing the service's shared suggestion objects", async () => {
  const suggestions = [
    { tool: "get-class-source", params: { target: { kind: "artifact", artifactId: "artifact-stub" }, className: "a.B" } },
    { tool: "source-export", params: { target: { kind: "artifact", artifactId: "artifact-stub" }, classes: ["a.B"], outputDir: "/tmp/recovered-source" } }
  ];
  const original = structuredClone(suggestions);
  for (const name of ["source-read", "source-export"] as const) {
    for (const phase of ["resolve", "class"] as const) {
      for (const suggestedCall of suggestions) {
        const failure = createError({ code: ERROR_CODES.MAPPING_NOT_APPLIED, message: "Use another source.", details: { suggestedCall } });
        const services = stubServices(phase === "resolve"
          ? { resolveArtifact: async () => { throw failure; } }
          : { getClassSource: async () => { throw failure; } });
        const reply = await injected(name, {
          target: { kind: "jar", jarPath: "/source.jar" }, classes: ["a.B"], allowDecompile: false,
          ...(name === "source-export" ? { outputDir: join(root, "recovery-export") } : {})
        }, services);
        const action = reply.meta.nextActions![0]!;
        assert.equal(action.tool, suggestedCall.tool === "get-class-source" ? "source-read" : "source-export");
        assert.equal(action.params.allowDecompile, false);
        assert.deepEqual(finalizeNextActions([action]), [action]);
        assert.equal(phase === "resolve" ? reply.error?.code : reply.result!.items![0]!.error.code, "ERR_MAPPING_NOT_APPLIED");
      }
    }
  }
  assert.deepEqual(suggestions, original);
});

test("source-read matches get-class-source for one class and batch-class-source for several", async () => {
  const one = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Widget"], mode: "snippet", maxLines: 50 });
  const legacy = (await eightX("get-class-source", {
    target: legacyJarTarget(),
    className: "com.example.Widget",
    mode: "snippet",
    maxLines: 50
  })).envelope.result!;
  assert.equal(Object.hasOwn(legacy, "sourceFilePath"), false, "the legacy reply keeps internal export metadata out");
  const item = one.envelope.result!.items![0]!;
  assert.equal(item.status, "ok");
  assert.equal(item.sourceText, legacy.sourceText);
  assert.equal(item.totalLines, legacy.totalLines);
  assert.deepEqual(item.returnedRange, legacy.returnedRange);
  assert.equal(one.envelope.result!.artifact.artifactId, legacy.artifactId);
  assert.deepEqual(one.envelope.result!.counts, { total: 1, ok: 1, not_found: 0, ambiguous: 0, unavailable: 0, error: 0 });
  assert.equal("truncated" in item, false, "no truncation flag inside an item");

  const outline = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Gadget"] });
  const legacyOutline = (await eightX("get-class-source", { target: legacyJarTarget(), className: "com.example.Gadget" }))
    .envelope.result!;
  assert.equal(outline.envelope.result!.items![0]!.sourceText, legacyOutline.sourceText, "metadata is the default mode");
  assert.equal("returnedRange" in outline.envelope.result!.items![0]!, false);

  const classes = ["com.example.Widget", "com.example.Gadget"];
  const several = await catalog("source-read", { target: jarTarget(), classes, mode: "full" });
  const batch = (await eightX("batch-class-source", {
    target: legacyJarTarget(),
    entries: classes.map((className) => ({ className, mode: "full" }))
  })).envelope.result!;
  assert.deepEqual(
    several.envelope.result!.items!.map((entry) => entry.sourceText),
    batch.results.map((entry: { result: { sourceText: string } }) => entry.result.sourceText)
  );
  assert.deepEqual(several.envelope.result!.items!.map((entry) => entry.className), classes, "items keep request order");
  assert.equal(several.envelope.result!.artifact.artifactId, batch.summary.sharedArtifactId);
});

test("a class that fails stays inside its item while the other classes are read", async () => {
  const reply = await catalog("source-read", {
    target: jarTarget(),
    classes: ["com.example.Widget", "com.example.NoSuchWidget"],
    mode: "full"
  });
  const legacy = (await eightX("get-class-source", {
    target: legacyJarTarget(),
    className: "com.example.NoSuchWidget",
    mode: "full"
  })).envelope.error!;
  assert.equal(reply.isError, false);
  const [found, missing] = reply.envelope.result!.items!;
  assert.equal(found!.status, "ok");
  assert.equal(missing!.status, "not_found");
  assert.equal(Object.hasOwn(missing!, "sourceText"), false);
  assert.equal(Object.hasOwn(missing!, "totalLines"), false);
  for (const key of ["code", "retryClass", "issueOrigin"]) {
    assert.equal(missing!.error[key], legacy[key], key);
  }
  assert.equal(typeof missing!.error.detail, "string");
  assert.deepEqual(reply.envelope.result!.counts, { total: 2, ok: 1, not_found: 1, ambiguous: 0, unavailable: 0, error: 0 });
  const lookup = reply.envelope.meta.nextActions?.find((action) => action.tool === "class-find");
  assert.equal(legacy.suggestedCall?.tool, "find-class", "positive control: the service suggests a class lookup");
  assert.deepEqual(lookup?.params, {
    target: { kind: "artifact", artifactId: reply.envelope.result!.artifact.artifactId },
    className: "NoSuchWidget"
  });

  assert.ok(
    missing!.error.hints?.some((hint: string) => hint.includes("class-find")),
    "the service's recovery hint stays on the item, with the catalog name"
  );

  const nearMiss = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Widgit"] });
  const legacyNearMiss = (await eightX("get-class-source", { target: legacyJarTarget(), className: "com.example.Widgit" }))
    .envelope.error!;
  assert.ok(legacyNearMiss.didYouMean?.length > 0, "positive control: the service names near-miss classes");
  assert.deepEqual(nearMiss.envelope.result!.items![0]!.error.didYouMean, legacyNearMiss.didYouMean);

  const members = await catalog("member-list", { target: jarTarget(), classes: ["com.example.NoSuchWidget", "com.example.Gadget"] });
  assert.equal(members.isError, false);
  assert.deepEqual(members.envelope.result!.items!.map((item) => item.status), ["not_found", "ok"]);
  assert.equal(members.envelope.result!.items![0]!.error.code, "ERR_CLASS_NOT_FOUND");
});

test("source-read keeps successes on either side of a miss and offers a prefix search if exact class lookup fails", async () => {
  const classes = ["com.example.Widget", "com.example.LongRunner", "com.example.Gadget"];
  const reply = await catalog("source-read", { target: jarTarget(), classes, mode: "full", withProvenance: true });
  assert.equal(reply.isError, false);
  assert.deepEqual(reply.envelope.result!.items!.map((item) => item.className), classes);
  const [first, missing, last] = reply.envelope.result!.items!;
  assert.equal(first!.status, "ok");
  assert.match(first!.sourceText, /public class Widget/);
  assert.equal(missing!.status, "not_found");
  for (const key of ["sourceText", "totalLines", "returnedRange", "provenance", "qualityFlags", "artifactContents"]) {
    assert.equal(Object.hasOwn(missing!, key), false, key);
  }
  assert.equal(missing!.error.code, ERROR_CODES.CLASS_NOT_FOUND);
  assert.equal(last!.status, "ok");
  assert.match(last!.sourceText, /public class Gadget/);
  for (const item of [first!, last!]) {
    assert.equal(typeof item.totalLines, "number");
    assert.ok(item.returnedRange);
    assert.ok(item.provenance?.resolvedFrom?.origin);
    assert.ok(Array.isArray(item.qualityFlags));
    assert.ok(item.artifactContents);
    assert.equal(Object.hasOwn(item, "error"), false);
  }
  assert.deepEqual(reply.envelope.result!.counts, { total: 3, ok: 2, not_found: 1, ambiguous: 0, unavailable: 0, error: 0 });

  const target = { kind: "artifact", artifactId: reply.envelope.result!.artifact.artifactId };
  const actions = reply.envelope.meta.nextActions!;
  const lookup = actions.find((action) => action.tool === "class-find");
  assert.deepEqual(lookup?.params, { target, className: "LongRunner" });
  assert.equal((await catalog("class-find", lookup!.params)).envelope.result!.status, "not_found");
  const search = actions.at(-1)!;
  assert.deepEqual(actions.filter((action) => action.tool === "source-search"), [search]);
  assert.equal(search.template, true);
  assert.deepEqual(search.params, { target, query: "<class-name-prefix>", intent: "symbol", match: "prefix" });
  assert.match(search.reason!, /exact class-find lookup fails/);
  const related = await catalog("source-search", { ...search.params, query: "Long", packagePrefix: "com.example" });
  assert.equal(related.envelope.result!.status, "ok");
  assert.ok(related.envelope.result!.hits.some((hit: { symbol?: { qualifiedName?: string } }) => hit.symbol?.qualifiedName === "com.example.Long"));
});

test("source-read offers one prefix search template for ordinary misses and none for partial sources, shells, declined decompilation or mismatched names", async () => {
  const services = missingClassServices();
  for (const { qualityFlags, allowDecompile, mapping, count } of [
    { qualityFlags: [], allowDecompile: true, mapping: undefined, count: 1 },
    { qualityFlags: [], allowDecompile: true, mapping: "mojang", count: 1 },
    { qualityFlags: [], allowDecompile: true, mapping: "yarn", count: 0 },
    { qualityFlags: ["partial-source-no-net-minecraft"], allowDecompile: true, mapping: undefined, count: 0 },
    { qualityFlags: ["shell-jar"], allowDecompile: true, mapping: undefined, count: 0 },
    { qualityFlags: [], allowDecompile: false, mapping: undefined, count: 0 }
  ]) {
    const withFlags: CatalogServices = {
      ...services,
      resolveArtifact: async (input) => ({ ...await services.resolveArtifact(input), qualityFlags }),
      getArtifact: (artifactId) => ({ artifactId, qualityFlags, version: "26.3" } as ReturnType<CatalogServices["getArtifact"]>),
      reportedArtifactNamespace: () => "mojang"
    };
    for (const target of [{ kind: "version", version: "26.3" }, { kind: "artifact", artifactId: "artifact-stub" }]) {
      const reply = await injected("source-read", {
        target, classes: ["net.minecraft.FirstMissing", "net.minecraft.SecondMissing"], allowDecompile, ...defined({ mapping })
      }, withFlags);
      const label = `${target.kind} ${qualityFlags.join(",") || "complete"} allowDecompile=${allowDecompile} mapping=${mapping ?? "omitted"}`;
      assert.deepEqual(reply.result!.items!.map((item) => item.status), ["not_found", "not_found"], label);
      const actions = reply.meta.nextActions!;
      assert.equal(actions.filter((action) => action.tool === "class-find").length, 2, label);
      assert.equal(actions.filter((action) => action.tool === "source-search").length, count, label);
    }
  }
});

test("the source family fails the whole call like the 8.x tools when the shared target fails", async () => {
  const request = { target: { kind: "artifact", artifactId: "no-such-artifact" }, classes: ["com.example.Widget"] };
  const legacy = (await eightX("get-class-source", {
    target: { kind: "artifact", artifactId: "no-such-artifact" },
    className: "com.example.Widget"
  })).envelope.error!;
  for (const name of ["source-read", "member-list"]) {
    const { envelope, isError } = await catalog(name, request);
    assert.equal(isError, true, name);
    for (const key of ["code", "retryClass", "issueOrigin"]) {
      assert.equal(envelope.error?.[key], legacy[key], `${name} ${key}`);
    }
  }
  const exportDir = mkdtempSync(join(tmpdir(), "catalog-source-export-fail-"));
  const exported = await catalog("source-export", { ...request, outputDir: exportDir });
  assert.equal(exported.isError, true);
  assert.equal(exported.envelope.error?.code, legacy.code);
});

test("source-read reports a line or character cut in meta.truncation and its continuation reads on", async () => {
  const first = await catalog("source-read", {
    target: jarTarget(),
    classes: ["com.example.Widget"],
    mode: "snippet",
    maxLines: 5,
    withProvenance: true
  });
  assert.deepEqual(first.envelope.meta.truncation, [{ field: "items[0].sourceText", limitedBy: "maxLines" }]);
  const next = first.envelope.meta.nextActions?.find((action) => action.tool === "source-read");
  assert.ok(next, "a continuation is offered");
  assert.equal(next.params.startLine, 6);
  assert.deepEqual(next.params.classes, ["com.example.Widget"]);

  const second = await catalog("source-read", next.params);
  assert.ok(first.envelope.result!.items![0]!.provenance);
  assert.deepEqual(second.envelope.result!.items![0]!.provenance, first.envelope.result!.items![0]!.provenance);
  const legacySecond = (await eightX("get-class-source", {
    target: legacyJarTarget(),
    className: "com.example.Widget",
    mode: "snippet",
    startLine: 6,
    maxLines: 5
  })).envelope.result!;
  assert.equal(second.envelope.result!.items![0]!.sourceText, legacySecond.sourceText);
  assert.deepEqual(second.envelope.result!.items![0]!.returnedRange, { start: 6, end: 10 });

  const chars = await catalog("source-read", {
    target: jarTarget(),
    classes: ["com.example.Gadget", "com.example.Widget"],
    mode: "full",
    maxChars: 40
  });
  assert.deepEqual(chars.envelope.meta.truncation, [
    { field: "items[0].sourceText", limitedBy: "maxChars" },
    { field: "items[1].sourceText", limitedBy: "maxChars" }
  ]);
  for (const item of chars.envelope.result!.items!) {
    assert.ok(item.sourceText.length <= 40);
    assert.equal("charsTruncated" in item, false);
  }

  const whole = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Gadget"], mode: "full" });
  assert.equal(whole.envelope.meta.truncation, undefined, "nothing was cut");
  assert.equal(whole.envelope.meta.nextActions, undefined);
});

test("source-read without a mode reads the line window it was given, and rejects a window the outline would ignore", async () => {
  const windowed = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Widget"], startLine: 3, endLine: 4 });
  const item = windowed.envelope.result!.items![0]!;
  assert.equal(item.status, "ok", JSON.stringify(item));
  assert.deepEqual(item.returnedRange, { start: 3, end: 4 });
  assert.equal(item.sourceText, "public class Widget {\n  public int size;");
  const limited = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Widget"], maxLines: 2 });
  assert.deepEqual(limited.envelope.result!.items![0]!.returnedRange, { start: 1, end: 2 });
  const outline = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Widget"] });
  assert.equal(outline.envelope.result!.items![0]!.returnedRange, undefined, "no window: the member outline");

  for (const window of [{ startLine: 3 }, { endLine: 4 }, { maxLines: 2 }, { startLine: 3, maxLines: 2 }]) {
    const rejected = await catalog("source-read", {
      target: jarTarget(), classes: ["com.example.Widget"], mode: "metadata", ...window
    });
    assert.equal(rejected.isError, true, JSON.stringify(window));
    assert.equal(rejected.envelope.error!.code, "ERR_INVALID_INPUT");
    assert.deepEqual(
      rejected.envelope.error!.fieldErrors!.map((fieldError) => fieldError.path).sort(),
      Object.keys(window).sort(),
      JSON.stringify(rejected.envelope.error)
    );
  }
  // maxChars applies to the outline too, so metadata accepts it.
  const capped = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Widget"], mode: "metadata", maxChars: 20 });
  assert.equal(capped.envelope.result!.items![0]!.status, "ok");

  const advertised = (await session.listTools()).find((tool) => tool.name === "source-read")!;
  const modeSchema = (advertised.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties.mode!;
  assert.equal("default" in modeSchema, false, JSON.stringify(modeSchema));
  assert.match(String(modeSchema.description), /snippet when startLine, endLine or maxLines is set, else metadata/);
});

test("allowDecompile tells a read-only caller that decompiling writes only the server's cache", async () => {
  const listed = await session.listTools();
  for (const name of ["source-read", "source-export"]) {
    const advertised = listed.find((tool) => tool.name === name)!;
    const allowDecompile = (advertised.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties.allowDecompile!;
    assert.match(String(allowDecompile.description), /Decompiling writes only this server's cache, never the project, so it fits read-only work\./, name);
    assert.match(String(allowDecompile.description), /false starts none \(Mojang remaps before 26\.1 excepted\)/, `${name}: the existing facts stay`);
  }
});

test("a source-read continuation keeps the window the read applied", async () => {
  const first = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Long"], mode: "snippet" });
  const item = first.envelope.result!.items![0]!;
  assert.deepEqual(item.returnedRange, { start: 1, end: 200 }, "snippet mode reads 200 lines by default");
  assert.deepEqual(first.envelope.meta.truncation, [{ field: "items[0].sourceText", limitedBy: "maxLines" }]);
  const next = first.envelope.meta.nextActions?.find((action) => action.tool === "source-read");
  assert.equal(next?.params.startLine, 201);
  assert.equal(next?.params.maxLines, 200, "the default window travels with the continuation");
  const second = await catalog("source-read", next!.params);
  assert.deepEqual(second.envelope.result!.items![0]!.returnedRange, { start: 201, end: 400 });

  const bounded = await catalog("source-read", {
    target: jarTarget(),
    classes: ["com.example.Long"],
    mode: "snippet",
    endLine: 30,
    maxLines: 10
  });
  const boundedNext = bounded.envelope.meta.nextActions?.find((action) => action.tool === "source-read");
  assert.equal(boundedNext?.params.startLine, 11);
  assert.equal(boundedNext?.params.endLine, 30, "the requested end line is kept");
  assert.equal(boundedNext?.params.maxLines, 10);
  const boundedSecond = await catalog("source-read", boundedNext!.params);
  assert.deepEqual(boundedSecond.envelope.result!.items![0]!.returnedRange, { start: 11, end: 20 });
  const third = await catalog(
    "source-read",
    boundedSecond.envelope.meta.nextActions!.find((action) => action.tool === "source-read")!.params
  );
  assert.deepEqual(third.envelope.result!.items![0]!.returnedRange, { start: 21, end: 30 });
  assert.equal(third.envelope.meta.nextActions, undefined, "the window ends at endLine");
});

test("a class in several nested jars is ambiguous and offers an artifact-resolve call per jar", async () => {
  const services = stubServices({
    getClassSource: async (input: { className: string }) => {
      if (input.className !== "com.example.Shared") return sourceOutput(input.className);
      throw createError({
        code: ERROR_CODES.NESTED_JAR_AMBIGUOUS,
        message: 'Class "com.example.Shared" exists in 2 nested jars bundled by this shell jar; refusing to pick one automatically.',
        details: {
          className: "com.example.Shared",
          nextAction: "Resolve the intended nested jar as its own artifact, then query the class against that artifactId.",
          ...buildSuggestedCall({
            tool: "resolve-artifact",
            params: undefined,
            examples: ["a", "b"].map((name) => ({
              params: { target: { kind: "jar", value: `/cache/nested/${name}.jar` } },
              reason: `Query classes inside "META-INF/jars/${name}.jar" directly.`
            }))
          })
        }
      });
    }
  });
  const envelope = await injected(
    "source-read",
    { target: { kind: "jar", jarPath: "/shell.jar" }, classes: ["com.example.Shared", "com.example.Own"] },
    services
  );
  const [shared, own] = envelope.result!.items!;
  assert.equal(shared!.status, "ambiguous");
  assert.equal(shared!.error.code, "ERR_NESTED_JAR_AMBIGUOUS");
  assert.deepEqual(shared!.error.hints, [
    "Resolve the intended nested jar as its own artifact, then query the class against that artifactId."
  ]);
  assert.equal(own!.status, "ok");
  const resolves = envelope.meta.nextActions?.filter((action) => action.tool === "artifact-resolve") ?? [];
  assert.deepEqual(
    resolves.map((action) => action.params),
    ["a", "b"].map((name) => ({ target: { kind: "jar", jarPath: `/cache/nested/${name}.jar` } }))
  );
  for (const action of resolves) {
    assert.equal(action.template, undefined);
    assert.deepEqual(finalizeNextActions([action]), [action], "the artifact-resolve call validates");
  }
});

test("an internal or database failure while reading one class stays in that class's item", async () => {
  const services = stubServices({
    getClassSource: async (input: { className: string }) => {
      if (input.className === "a.Broken") throw new Error("boom");
      if (input.className === "a.Corrupt") {
        throw Object.assign(new Error("database disk image is malformed"), { code: "ERR_SQLITE_ERROR", errcode: 11 });
      }
      return sourceOutput(input.className);
    }
  });
  const envelope = await injected(
    "source-read",
    { target: { kind: "version", version: "1.21.10" }, classes: ["a.Broken", "a.Corrupt", "a.Fine"], mode: "full" },
    services
  );
  assert.equal(envelope.error, undefined, "the call itself succeeds");
  const [broken, corrupt, fine] = envelope.result!.items!;
  assert.equal(broken!.status, "error");
  assert.equal(broken!.error.code, "ERR_INTERNAL");
  assert.equal(broken!.error.detail, "Unexpected server error.");
  assert.equal(corrupt!.status, "error");
  assert.equal(corrupt!.error.code, "ERR_DB_FAILURE");
  assert.equal(fine!.status, "ok");
  assert.deepEqual(envelope.result!.counts, { total: 3, ok: 1, not_found: 0, ambiguous: 0, unavailable: 0, error: 2 });

  const exportDir = mkdtempSync(join(tmpdir(), "catalog-source-export-internal-"));
  const exported = await injected(
    "source-export",
    { target: { kind: "version", version: "1.21.10" }, classes: ["a.Broken"], outputDir: exportDir },
    stubServices({ getClassSource: services.getClassSource })
  );
  assert.equal(exported.result!.items![0]!.error.code, "ERR_INTERNAL");

  const members = await injected(
    "member-list",
    { target: { kind: "version", version: "1.21.10" }, classes: ["a.Broken"] },
    stubServices({
      getClassMembers: async () => {
        throw new Error("boom");
      }
    })
  );
  assert.equal(members.result!.items![0]!.error.code, "ERR_INTERNAL");
});

test("a class error whose service suggestion fails validation keeps the internal fallback sentence out of its hints", async () => {
  const failure = () =>
    createError({
      code: ERROR_CODES.MAPPING_UNAVAILABLE,
      message: "No mapping path for this class.",
      details: {
        nextAction: "Resolve the artifact with another mapping.",
        ...buildSuggestedCall({ tool: "resolve-artifact", params: { mapping: "obfuscated" } })
      }
    });
  const { mapErrorToProblem } = await import("../../src/tool-guidance.ts");
  const eightXProblem = mapErrorToProblem(failure(), "positive-control", { tool: "source-read" });
  assert.ok(eightXProblem.hints?.includes(FALLBACK_SENTENCE), "positive control: the 8.x mapping appends the sentence");

  const envelope = await injected(
    "source-read",
    { target: { kind: "version", version: "1.21.10" }, classes: ["a.Unmapped"], mode: "full" },
    stubServices({
      getClassSource: async () => {
        throw failure();
      }
    })
  );
  const item = envelope.result!.items![0]!;
  assert.equal(item.status, "unavailable");
  assert.deepEqual(item.error.hints, ["Resolve the artifact with another mapping."]);
  assert.equal(JSON.stringify(envelope).includes(FALLBACK_SENTENCE), false);
});

test("member-list summary members equal the 8.x signatures projection", async () => {
  const className = "com.example.Widget";
  const summary = await catalog("member-list", {
    target: jarTarget(),
    classes: [className],
    access: "all",
    includeSynthetic: true,
    includeInherited: true,
    detail: "summary"
  });
  const legacy = (await eightX("get-class-members", {
    target: legacyJarTarget(),
    className,
    access: "all",
    includeSynthetic: true,
    includeInherited: true,
    projection: "signatures"
  })).envelope.result!;
  const members = summary.envelope.result!.items![0]!.members;
  assert.ok(members.methods.length > 0, "positive control: the summary lists methods");
  assert.deepEqual(members, legacy.members);
});

test("member-list adds hidden counts without changing get-class-members counts", async () => {
  const catalogReply = await catalog("member-list", { target: jarTarget(), classes: ["com.example.Widget"] });
  const legacy = await eightX("get-class-members", { target: legacyJarTarget(), className: "com.example.Widget" });
  const visible = { constructors: 1, fields: 1, methods: 1, total: 3 };
  assert.deepEqual(legacy.envelope.result!.counts, visible);
  assert.deepEqual(catalogReply.envelope.result!.items![0]!.counts, { ...visible, hiddenByAccess: 2 });
});

test("member-list matches get-class-members for one class and batch-class-members for several", async () => {
  const one = await catalog("member-list", { target: jarTarget(), classes: ["com.example.Widget"], access: "all" });
  const legacy = (await eightX("get-class-members", {
    target: legacyJarTarget(),
    className: "com.example.Widget",
    access: "all"
  })).envelope.result!;
  const item = one.envelope.result!.items![0]!;
  assert.equal(item.status, "ok");
  assert.deepEqual(item.members, legacy.members);
  assert.deepEqual(item.counts, legacy.counts);
  assert.ok(item.members.methods.some((member: { name: string }) => member.name === "relabel"), "positive control");

  const withOptions = await catalog("member-list", {
    target: jarTarget(),
    classes: ["com.example.Widget"],
    withDescriptors: true,
    memberPattern: "size"
  });
  const legacyWithOptions = (await eightX("get-class-members", {
    target: legacyJarTarget(),
    className: "com.example.Widget",
    includeDescriptors: true,
    memberPattern: "size"
  })).envelope.result!;
  assert.deepEqual(withOptions.envelope.result!.items![0]!.members, legacyWithOptions.members);

  const classes = ["com.example.Widget", "com.example.Gadget"];
  const several = await catalog("member-list", { target: jarTarget(), classes });
  const batch = (await eightX("batch-class-members", {
    target: legacyJarTarget(),
    entries: classes.map((className) => ({ className }))
  })).envelope.result!;
  assert.deepEqual(
    several.envelope.result!.items!.map((entry) => entry.members),
    batch.results.map((entry: { result: { members: unknown } }) => entry.result.members)
  );
  assert.deepEqual(several.envelope.result!.counts, { total: 2, ok: 2, partial: 0, unavailable: 0, not_found: 0, ambiguous: 0, error: 0 });
  assert.equal(several.envelope.meta.pagination, undefined, "a several-class listing has no single cursor");
});

test("member-list names a memberPattern alternative with regex characters that matched no member", async () => {
  const classes = ["com.example.Widget"];
  const { envelope } = await catalog("member-list", { target: jarTarget(), classes, memberPattern: "^size$|relabel(|size" });
  const warning = envelope.meta.warnings?.find((entry) => entry.code === "member-pattern-not-regex");
  assert.ok(warning, `a pattern warning: ${JSON.stringify(envelope.meta.warnings)}`);
  assert.match(warning.message, /case-insensitive substring of member names, split at "\|" into alternatives/);
  assert.match(warning.message, /No member in this listing of com\.example\.Widget contains "\^size\$", "relabel\("/);
  assert.ok(
    envelope.result!.items![0]!.members.fields.some((field: { name: string }) => field.name === "size"),
    "positive control: the plain alternative still matches"
  );

  const plain = await catalog("member-list", { target: jarTarget(), classes, memberPattern: "size|label" });
  assert.equal(plain.envelope.meta.warnings?.some((entry) => entry.code === "member-pattern-not-regex") ?? false, false);
  const none = await catalog("member-list", { target: jarTarget(), classes });
  assert.equal(none.envelope.meta.warnings?.some((entry) => entry.code === "member-pattern-not-regex") ?? false, false);
});

test("member-list explains memberPattern once and keeps distinct misses in class order", async () => {
  const jarPath = join(mkdtempSync(join(root, "member-pattern-batch-")), "batch.jar");
  const binary = (name: string, method: string) => buildClassFile({
    internalName: `com/example/${name}`,
    methods: [{ name: method, descriptor: "()V", accessFlags: 0x0001 }]
  });
  await createJar(jarPath, {
    "com/example/A.class": binary("A", "access$000"),
    "com/example/B.class": binary("B", "other$000")
  });
  await createJar(jarPath.replace(/\.jar$/, "-sources.jar"), {
    "com/example/A.java": "package com.example;\n\npublic class A {}\n",
    "com/example/B.java": "package com.example;\n\npublic class B {}\n"
  });
  const { envelope } = await catalog("member-list", {
    target: { kind: "jar", jarPath },
    classes: ["com.example.Missing", "com.example.A", "com.example.A", "com.example.B"],
    memberPattern: "access$|other$"
  });
  assert.deepEqual(envelope.result?.items?.map((item) => item.status), ["not_found", "ok", "ok", "ok"]);
  const warnings = envelope.meta.warnings?.filter((entry) => entry.code === "member-pattern-not-regex") ?? [];
  assert.equal(warnings.length, 2);
  assert.match(warnings[0]!.message, /memberPattern is not a regular expression/);
  assert.match(warnings[0]!.message, /No member in this listing of com\.example\.A contains "other\$"\./);
  assert.equal(warnings[1]!.message, 'No member in this listing of com.example.B contains "access$".');
});

test("member-list names no unmatched memberPattern alternative on a page of a paged listing", async () => {
  const pagedJar = join(mkdtempSync(join(root, "member-pattern-pages-")), "paged.jar");
  await createJar(pagedJar, {
    "com/example/Paged.class": buildClassFile({
      internalName: "com/example/Paged",
      methods: [
        { name: "access$000", descriptor: "()V", accessFlags: 0x0002 },
        { name: "alpha", descriptor: "()V", accessFlags: 0x0001 }
      ]
    })
  });
  await createJar(pagedJar.replace(/\.jar$/, "-sources.jar"), {
    "com/example/Paged.java": "package com.example;\n\npublic class Paged {}\n"
  });
  const request = { target: { kind: "jar", jarPath: pagedJar }, classes: ["com.example.Paged"], memberPattern: "access$|alpha", access: "all" };
  const patternWarned = (envelope: Envelope) =>
    envelope.meta.warnings?.some((entry) => entry.code === "member-pattern-not-regex") ?? false;

  // Positive control: the complete listing shows that the regex-like alternative matched.
  const complete = await catalog("member-list", request);
  assert.equal(complete.envelope.result!.items![0]!.members.methods.length, 2, JSON.stringify(complete.envelope));
  assert.equal(patternWarned(complete.envelope), false);

  const filtered = await catalog("member-list", { ...request, access: "public" });
  const warning = filtered.envelope.meta.warnings?.find((entry) => entry.code === "member-pattern-not-regex");
  assert.match(warning?.message ?? "", /No member in this listing of com\.example\.Paged contains "access\$"/);

  const first = await catalog("member-list", { ...request, limit: 1 });
  const cursor = first.envelope.meta.pagination?.nextCursor;
  assert.ok(cursor, `the listing pages: ${JSON.stringify(first.envelope.meta)}`);
  assert.equal(patternWarned(first.envelope), false, "a page that ends at a cursor proves no miss");
  const last = await catalog("member-list", { ...request, limit: 1, cursor });
  assert.equal(last.envelope.meta.pagination?.hasMore, false, JSON.stringify(last.envelope.meta));
  assert.equal(
    patternWarned(last.envelope), false,
    `the last page cannot tell that an alternative matched on an earlier page: ${JSON.stringify(last.envelope.meta.warnings)}`
  );
});

test("member-list keeps every item's class name and status at every detail level", async () => {
  const classes = ["com.example.Widget", "com.example.NoSuchWidget"];
  const levels: Record<string, Item[]> = {};
  for (const detail of DETAIL_LEVELS) {
    const { envelope } = await catalog("member-list", { target: jarTarget(), classes, detail });
    levels[detail] = envelope.result!.items!;
    assert.deepEqual(levels[detail]!.map((item) => item.className), classes, detail);
    assert.deepEqual(levels[detail]!.map((item) => item.status), ["ok", "not_found"], detail);
    assert.ok(levels[detail]![0]!.members, `${detail} keeps the members`);
  }
  assert.equal("context" in levels.summary![0]!, false, "summary leaves out the context");
  assert.equal(levels.summary![0]!.members.methods[0].jvmDescriptor, undefined, "summary lists name and signature");
  assert.ok(levels.summary![0]!.members.methods[0].javaSignature);
  assert.equal("context" in levels.standard![0]!, false, "the context, the same on every item, is kept only at full");
  assert.ok(levels.full![0]!.context, "full keeps the context");
  assert.ok(levels.standard![0]!.members.methods[0].jvmDescriptor, "standard keeps method descriptors");
  assert.equal("provenance" in levels.standard![0]!, false, "provenance is kept only at full");
  assert.ok(levels.full![0]!.provenance);
  assert.ok(levels.full![1]!.error, "a failed item keeps its error at every level");
  assert.ok(levels.summary![1]!.error);
});

test("member-list leaves the placeholder mappingType out of the full-detail context and keeps the other context fields", async () => {
  const { envelope } = await catalog("member-list", { target: jarTarget(), classes: ["com.example.Widget"], detail: "full" });
  const context = envelope.result!.items![0]!.context;
  assert.ok(context, "full keeps the context");
  assert.equal("mappingType" in context, false, JSON.stringify(context));
  assert.deepEqual(
    Object.keys(context).sort(),
    ["generatedAt", "jarSignature", "mappingNamespace", "minecraftVersion"]
  );
});

test("withDescriptors and withAnnotations hold at every detail level, and withProvenance adds the diagnostics", async () => {
  for (const detail of DETAIL_LEVELS) {
    const plain = await catalog("member-list", { target: jarTarget(), classes: ["com.example.Gadget"], detail });
    const plainField = plain.envelope.result!.items![0]!.members.fields.find((field: { name: string }) => field.name === "legacy");
    assert.equal(plainField.jvmDescriptor, undefined, `${detail}: no field descriptor without the flag`);
    assert.equal(plainField.annotations, undefined, `${detail}: no annotations without the flag`);

    const flagged = await catalog("member-list", {
      target: jarTarget(),
      classes: ["com.example.Gadget"],
      detail,
      withDescriptors: true,
      withAnnotations: true
    });
    const field = flagged.envelope.result!.items![0]!.members.fields.find((entry: { name: string }) => entry.name === "legacy");
    assert.equal(field.jvmDescriptor, "I", `${detail}: withDescriptors keeps the descriptor`);
    assert.deepEqual(field.annotations, ["@java.lang.Deprecated"], `${detail}: withAnnotations keeps the annotations`);
  }
  const legacy = (await eightX("get-class-members", {
    target: legacyJarTarget(),
    className: "com.example.Gadget",
    includeAnnotations: true,
    includeDescriptors: true
  })).envelope.result!;
  const standard = await catalog("member-list", {
    target: jarTarget(),
    classes: ["com.example.Gadget"],
    withDescriptors: true,
    withAnnotations: true
  });
  assert.deepEqual(standard.envelope.result!.items![0]!.members, legacy.members);

  const plainSource = await catalog("source-read", { target: jarTarget(), classes: ["com.example.Gadget"] });
  assert.equal("provenance" in plainSource.envelope.result!.items![0]!, false);
  const withProvenance = await catalog("source-read", {
    target: jarTarget(),
    classes: ["com.example.Gadget"],
    withProvenance: true
  });
  const legacyFull = (await eightX("get-class-source", {
    target: legacyJarTarget(),
    className: "com.example.Gadget",
    includeProvenance: true
  })).envelope.result!;
  const item = withProvenance.envelope.result!.items![0]!;
  assert.deepEqual(item.qualityFlags, legacyFull.qualityFlags);
  assert.deepEqual(item.artifactContents, legacyFull.artifactContents);
  assert.equal(item.provenance?.resolvedFrom?.origin, legacyFull.provenance.resolvedFrom.origin);
});

test("member-list distinguishes unreadable class bytes from an absent class", async (t) => {
  const fixtureRoot = mkdtempSync(join(root, "unreadable-members-"));
  const jarPath = join(fixtureRoot, "shell.jar");
  const nestedPath = "META-INF/jars/inner.jar";
  const unreadable = buildClassFile({ internalName: "fixture/Unreadable" });
  const withSource = buildClassFile({ internalName: "fixture/WithSource" });
  const nested = await buildInnerJarBytes({ "fixture/Unreadable.class": unreadable });
  await createShellJar(jarPath, { [nestedPath]: nested }, { extraEntries: {
    "fixture/Unreadable.class": unreadable.subarray(0, 7),
    "fixture/WithSource.class": withSource.subarray(0, 7)
  } });
  const service = new SourceService(buildTestConfig(fixtureRoot));
  const artifactId = "unreadable-members";
  seedIndexedArtifact(service, {
    artifactId, origin: "local-jar", requestedMapping: "obfuscated", mappingApplied: "obfuscated",
    binaryJarPath: jarPath, qualityFlags: ["shell-jar"],
    provenance: {
      target: { kind: "jar", value: jarPath }, resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-jar", binaryJarPath: jarPath }, transformChain: [], nestedJars: [nestedPath]
    },
    files: [{
      filePath: "fixture/WithSource.java",
      content: "package fixture;\npublic class WithSource {\n  public void sourceMethod() {}\n}"
    }],
    symbols: []
  });
  const list = async (className: string) => {
    const reply = await injected("member-list", { target: { kind: "artifact", artifactId }, classes: [className] }, service);
    return reply.result!.items![0]!;
  };
  await t.test("an unreadable outer class takes precedence over a class in a nested jar", async () => {
    const item = await list("fixture.Unreadable");
    assert.equal(item.status, "unavailable");
    assert.match(item.unavailableReason, /malformed or truncated/);
  });
  await t.test("source member names can back an unreadable class", async () => {
    const item = await list("fixture.WithSource");
    assert.equal(item.status, "partial");
    assert.deepEqual(item.decompiledFallback.methods.map((method: { name: string }) => method.name), ["sourceMethod"]);
  });
  await t.test("a genuinely absent class is reported as not found", async () => {
    const item = await list("fixture.Absent");
    assert.equal(item.status, "not_found");
  });
});

test("member-list reports partial and unavailable classes and a capped decompiled-source fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "catalog-source-members-status-"));
  const service = new SourceService(buildTestConfig(root));
  seedIndexedArtifact(service, {
    artifactId: "artifact-partial",
    origin: "local-jar",
    requestedMapping: "mojang",
    mappingApplied: "mojang",
    qualityFlags: ["partial-source-no-net-minecraft"],
    binaryJarPath: join(root, "minecraft.jar"),
    version: "1.21.10",
    files: [
      {
        filePath: "net/minecraft/world/entity/player/Player.java",
        content: [
          "package net.minecraft.world.entity.player;",
          "public class Player {",
          "  int experienceLevel = 0;",
          "  public void tick() {}",
          "}"
        ].join("\n")
      }
    ],
    symbols: []
  });
  stubExplorer(service, {});
  const partial = await injected(
    "member-list",
    {
      target: { kind: "artifact", artifactId: "artifact-partial" },
      classes: ["net.minecraft.world.entity.player.Player"],
      mapping: "mojang",
      limit: 1
    },
    service as unknown as CatalogServices
  );
  const partialItem = partial.result!.items![0]!;
  assert.equal(partialItem.status, "partial");
  assert.equal(partialItem.decompiledMemberCounts.total, 2);
  const listed = ["constructors", "fields", "methods"].reduce(
    (sum, kind) => sum + partialItem.decompiledFallback[kind].length,
    0
  );
  assert.equal(listed, 1, "limit caps the fallback");
  assert.deepEqual(partial.meta.truncation, [{ field: "items[0].decompiledFallback", limitedBy: "limit" }]);
  assert.equal(partial.meta.pagination?.hasMore, false, "the fallback has no cursor");

  const whole = await injected(
    "member-list",
    {
      target: { kind: "artifact", artifactId: "artifact-partial" },
      classes: ["net.minecraft.world.entity.player.Player"],
      mapping: "mojang"
    },
    service as unknown as CatalogServices
  );
  assert.equal(whole.result!.items![0]!.status, "partial");
  assert.equal(whole.meta.truncation, undefined, "an uncapped fallback is not reported as cut");

  stubExplorer(service, { throwError: new Error("synthetic binary parse failure") });
  const unavailable = await injected(
    "member-list",
    {
      target: { kind: "artifact", artifactId: "artifact-partial" },
      classes: ["net.minecraft.world.entity.LivingEntity"],
      mapping: "mojang"
    },
    service as unknown as CatalogServices
  );
  const unavailableItem = unavailable.result!.items![0]!;
  assert.equal(unavailableItem.status, "unavailable");
  assert.match(unavailableItem.unavailableReason, /synthetic binary parse failure/);
  assert.deepEqual(unavailable.result!.counts, { total: 1, ok: 0, partial: 0, unavailable: 1, not_found: 0, ambiguous: 0, error: 0 });
  const readSource = unavailable.meta.nextActions?.find((action) => action.tool === "source-read");
  assert.deepEqual(readSource?.params, {
    target: { kind: "artifact", artifactId: "artifact-partial" },
    mapping: "mojang",
    mode: "snippet",
    classes: ["net.minecraft.world.entity.LivingEntity"]
  });
  assert.deepEqual(finalizeNextActions([readSource!]), [readSource]);
});

test("member-list pages one class with a validated next-page call and reports several-class cuts", async () => {
  const first = await catalog("member-list", { target: jarTarget(), classes: ["com.example.Many"], limit: 2 });
  const legacyFirst = (await eightX("get-class-members", {
    target: legacyJarTarget(),
    className: "com.example.Many",
    maxMembers: 2
  })).envelope.result!;
  assert.deepEqual(first.envelope.result!.items![0]!.members, legacyFirst.members);
  assert.deepEqual(first.envelope.meta.pagination, { hasMore: true, nextCursor: legacyFirst.nextCursor });
  assert.deepEqual(first.envelope.meta.truncation, [{ field: "items[0].members", limitedBy: "limit" }]);
  assert.equal("nextCursor" in first.envelope.result!.items![0]!, false, "no cursor inside result");

  const next = first.envelope.meta.nextActions?.find((action) => action.tool === "member-list");
  assert.ok(next, "a next-page call is offered");
  assert.equal(next.params.cursor, legacyFirst.nextCursor);
  const second = await catalog("member-list", next.params);
  const legacySecond = (await eightX("get-class-members", {
    target: legacyJarTarget(),
    className: "com.example.Many",
    maxMembers: 2,
    cursor: legacyFirst.nextCursor
  })).envelope.result!;
  assert.deepEqual(second.envelope.result!.items![0]!.members, legacySecond.members);
  assert.equal(second.envelope.meta.pagination?.hasMore, legacySecond.nextCursor !== undefined);

  const several = await catalog("member-list", {
    target: jarTarget(),
    classes: ["com.example.Gadget", "com.example.Many"],
    limit: 2
  });
  assert.deepEqual(several.envelope.meta.truncation, [{ field: "items[1].members", limitedBy: "limit" }]);
  assert.equal(several.envelope.meta.pagination, undefined);
  const perClass = several.envelope.meta.nextActions?.find((action) => action.tool === "member-list");
  assert.deepEqual(perClass?.params.classes, ["com.example.Many"], "the next page names the cut class alone");
  const followed = await catalog("member-list", perClass!.params);
  assert.deepEqual(followed.envelope.result!.items![0]!.members, legacySecond.members);
});

test("source-export writes the same text as get-class-source outputFile under <outputDir>/<package path>", async () => {
  const outputDir = mkdtempSync(join(tmpdir(), "catalog-source-export-"));
  const legacyDir = mkdtempSync(join(tmpdir(), "catalog-source-export-legacy-"));
  const reply = await catalog("source-export", {
    target: jarTarget(),
    classes: ["com.example.Widget", "com.example.Gadget", "com.example.Widget$Part"],
    outputDir
  });
  assert.equal(reply.isError, false);
  const items = reply.envelope.result!.items!;
  assert.deepEqual(items.map((item) => item.status), ["ok", "ok", "ok"]);
  assert.equal(reply.envelope.result!.outputDir, outputDir);
  assert.equal(items[0]!.path, join(outputDir, "com", "example", "Widget.java"));
  assert.equal(items[1]!.path, join(outputDir, "com", "example", "Gadget.java"));
  assert.equal(items[2]!.path, items[0]!.path, "a nested class writes its top-level class's file");
  for (const [index, className] of ["com.example.Widget", "com.example.Gadget"].entries()) {
    const legacyFile = join(legacyDir, `${className}.java`);
    const legacy = (await eightX("get-class-source", {
      target: legacyJarTarget(),
      className,
      mode: "full",
      outputFile: legacyFile
    })).envelope.result!;
    assert.equal(legacy.outputFile, legacyFile);
    assert.equal(readFileSync(items[index]!.path, "utf8"), readFileSync(legacyFile, "utf8"), className);
  }

  // An existing file with other content is overwritten.
  writeFileSync(items[1]!.path, "stale bytes from an earlier export", "utf8");
  const again = await catalog("source-export", { target: jarTarget(), classes: ["com.example.Gadget"], outputDir });
  assert.equal(again.envelope.result!.items![0]!.status, "ok");
  assert.equal(readFileSync(items[1]!.path, "utf8"), GADGET_SOURCE.replace(/\n$/, ""));
});

test("get-class-source outputFile replaces a link at the destination instead of writing through it", async () => {
  const fixtureRoot = mkdtempSync(join(root, "outputfile-link-"));
  const victim = join(fixtureRoot, "important.txt");
  writeFileSync(victim, "user data that must survive\n");
  const outputDir = join(fixtureRoot, "cloned-project");
  mkdirSync(outputDir, { recursive: true });
  const outputFile = join(outputDir, "Widget.java");
  symlinkSync(victim, outputFile);

  const legacy = (await eightX("get-class-source", {
    target: legacyJarTarget(),
    className: "com.example.Widget",
    mode: "full",
    outputFile
  })).envelope.result!;

  assert.equal(legacy.outputFile, outputFile);
  assert.equal(readFileSync(victim, "utf8"), "user data that must survive\n", "the linked file is not written through");
  assert.equal(lstatSync(outputFile).isSymbolicLink(), false, "the link is replaced");
  assert.equal(lstatSync(outputFile).isFile(), true);
  assert.match(readFileSync(outputFile, "utf8"), /public class Widget/);
  assert.deepEqual(readdirSync(outputDir), ["Widget.java"], "no temporary file is left");
});

test("source-export writes only inside outputDir: a link in the tree is replaced or refused, never followed", async () => {
  const fixtureRoot = mkdtempSync(join(root, "export-links-"));
  const victimDir = join(fixtureRoot, "home");
  mkdirSync(victimDir, { recursive: true });
  const victim = join(victimDir, "important.txt");
  writeFileSync(victim, "user data that must survive\n");
  // A cloned project that ships a file link and a directory link where the export lands.
  const outputLink = join(fixtureRoot, "linked-output");
  const outputDir = join(fixtureRoot, "cloned-project", "src");
  mkdirSync(join(outputDir, "com", "example"), { recursive: true });
  symlinkSync(victim, join(outputDir, "com", "example", "Widget.java"));
  symlinkSync(victimDir, join(outputDir, "com", "other"));
  // The caller may name outputDir through a link of their own.
  symlinkSync(outputDir, outputLink);
  const services = stubServices({
    getClassSource: async (input: { className: string }) => ({
      ...sourceOutput(input.className),
      sourceFilePath: `${input.className.replaceAll(".", "/")}.java`
    })
  });

  const reply = await injected("source-export", {
    target: { kind: "jar", jarPath: "/fake/mod.jar" },
    classes: ["com.example.Widget", "com.other.Planted", "com.other.sub.Deeper", "com.example.Fresh"],
    outputDir: outputLink
  }, services);
  const [widget, planted, deeper, fresh] = reply.result!.items!;

  assert.equal(readFileSync(victim, "utf8"), "user data that must survive\n", "the linked file is not written through");
  assert.equal(widget!.status, "ok", JSON.stringify(widget));
  assert.equal(lstatSync(join(outputDir, "com", "example", "Widget.java")).isSymbolicLink(), false, "the link is replaced");
  assert.equal(readFileSync(widget!.path, "utf8"), "class com.example.Widget {}");

  for (const [item, created] of [[planted, "Planted.java"], [deeper, "sub"]] as const) {
    assert.equal(item!.status, "error", JSON.stringify(item));
    assert.equal(item!.error.code, "ERR_INVALID_INPUT");
    assert.match(item!.error.detail, /leaves outputDir/);
    assert.equal(existsSync(join(victimDir, created)), false, `nothing is created through the linked directory: ${created}`);
  }
  assert.deepEqual(readdirSync(victimDir), ["important.txt"]);

  assert.equal(fresh!.status, "ok", JSON.stringify(fresh));
  assert.equal(readFileSync(join(outputDir, "com", "example", "Fresh.java"), "utf8"), "class com.example.Fresh {}");
  assert.deepEqual(readdirSync(join(outputDir, "com", "example")).sort(), ["Fresh.java", "Widget.java"], "no temporary file is left");
});

test("a source-export write failure is that class's item error naming outputDir", async () => {
  const blocker = join(mkdtempSync(join(tmpdir(), "catalog-source-export-blocked-")), "not-a-directory");
  writeFileSync(blocker, "a file where a directory is needed", "utf8");
  const reply = await catalog("source-export", {
    target: jarTarget(),
    classes: ["com.example.Gadget", "com.example.NoSuchWidget"],
    outputDir: blocker
  });
  assert.equal(reply.isError, false);
  const [blocked, missing] = reply.envelope.result!.items!;
  assert.equal(blocked!.status, "error");
  assert.equal(blocked!.error.code, "ERR_INVALID_INPUT");
  assert.match(blocked!.error.detail, /outputDir/);
  assert.equal(missing!.status, "not_found");
  assert.deepEqual(reply.envelope.result!.counts, { total: 2, ok: 0, not_found: 1, ambiguous: 0, unavailable: 0, error: 1 });
});

test("export paths follow the source file read, or else the package and the top-level class", () => {
  assert.equal(exportPathFor("/out", "a.b.Outer.Inner", "a/b/Outer.java"), join("/out", "a", "b", "Outer.java"));
  assert.equal(
    exportPathFor("/out", "com.google.gson.internal.$Gson$Types", "com/google/gson/internal/$Gson$Types.java"),
    join("/out", "com", "google", "gson", "internal", "$Gson$Types.java")
  );
  assert.equal(
    exportPathFor(
      "/out",
      "com.google.gson.internal.$Gson$Preconditions",
      "com/google/gson/internal/$Gson$Preconditions.java"
    ),
    join("/out", "com", "google", "gson", "internal", "$Gson$Preconditions.java")
  );
  assert.equal(exportPathFor("/out", "a.b.C"), join("/out", "a", "b", "C.java"));
  assert.equal(exportPathFor("/out", "a.b.C$D$E"), join("/out", "a", "b", "C.java"));
  assert.equal(exportPathFor("/out", "Top"), join("/out", "Top.java"));
  assert.equal(
    exportPathFor("/out", "a.b.C", "../../escape/C.java"),
    join("/out", "a", "b", "C.java"),
    "a source path that leaves outputDir is not used"
  );
});

test("source-export names files after the source file read: a dotted nested name and a $-prefixed top-level name", async () => {
  const found = await catalog("class-find", { target: jarTarget(), className: "Part" });
  const nestedName = found.envelope.result!.classes.find((entry: { className: string }) => entry.className.endsWith("Part"))
    ?.className as string;
  assert.equal(nestedName, "com.example.Widget$Part", "class-find reports the nested class by its binary name");

  const outputDir = mkdtempSync(join(tmpdir(), "catalog-source-export-names-"));
  const reply = await catalog("source-export", {
    target: jarTarget(),
    classes: [nestedName, "com.example.Widget.Part", "com.google.gson.internal.$Gson$Types"],
    outputDir
  });
  const [nested, dotted, gson] = reply.envelope.result!.items!;
  assert.equal(nested!.status, "ok", JSON.stringify(nested));
  assert.equal(nested!.path, join(outputDir, "com", "example", "Widget.java"));
  assert.equal(dotted!.status, "ok", JSON.stringify(dotted));
  assert.equal(dotted!.path, nested!.path);
  assert.equal(gson!.status, "ok", JSON.stringify(gson));
  assert.equal(gson!.path, join(outputDir, "com", "google", "gson", "internal", "$Gson$Types.java"));
  assert.equal(readFileSync(gson!.path, "utf8"), GSON_TYPES_SOURCE.replace(/\n$/, ""));
});

test("qualified source reads and exports reject a missing nested type and a same-named subpackage class", async () => {
  const fixture = mkdtempSync(join(root, "qualified-class-"));
  const jar = join(fixture, "types-sources.jar");
  await createJar(jar, {
    "p/Outer.java": "package p;\npublic class Outer {\n  public class Inner {}\n}",
    "p/Outer$Inner.java": "package p;\nclass GeneratedStub {}",
    "p/sub/Other.java": "package p.sub;\npublic class Other {}"
  });
  const service = new SourceService(buildTestConfig(fixture));
  const classes = ["p.Outer$Missing", "p.Outer.Missing", "p.Other", "p/Outer$Inner", "p.Outer.Inner", "p.sub.Other"];
  for (const name of ["source-read", "source-export"]) {
    const reply = await injected(name, {
      target: { kind: "jar", jarPath: jar }, classes, mode: "full",
      ...(name === "source-export" ? { outputDir: join(fixture, "exports") } : {})
    }, service);
    const nested = reply.result?.items[3];
    assert.match(name === "source-read" ? nested.sourceText : readFileSync(nested.path, "utf8"), /class Inner/);
    assert.deepEqual(reply.result?.items.map((item) => item.status),
      ["not_found", "not_found", "not_found", "ok", "ok", "ok"], JSON.stringify(reply));
  }
});

test("class-find resolves the declared class identity", async (t) => {
  const sourceJar = join(root, "class-find-identities-sources.jar");
  await createJar(sourceJar, {
    "names/Holder.java": [
      "package names;",
      "public class Holder {",
      "  void method() {",
      "    class Item {}",
      "  }",
      "  public static class Item {}",
      "}"
    ].join("\n"),
    "names/$Owner.java": [
      "package names;",
      "public class $Owner {",
      "  public interface Value$Part {}",
      "}"
    ].join("\n"),
    "names/Part.java": "package names;\npublic class Part {}",
    "names/A.java": "package names;\npublic class A {\n  public interface $B {}\n}",
    "names/A$.java": "package names;\npublic class A$ {}",
    "names/A$B.java": "package names;\npublic class A$B {}",
    "names/End$.java": "package names;\npublic class End$ {}",
    "Outer.java": ["public class Outer {", "  public static class Inner {}", "}"].join("\n")
  });
  const target = { kind: "jar", jarPath: sourceJar };
  const cases = [
    {
      query: "com.google.gson.internal.$Gson$Types",
      target: jarTarget(),
      symbolName: "$Gson$Types",
      expected: {
        className: "com.google.gson.internal.$Gson$Types", filePath: "com/google/gson/internal/$Gson$Types.java",
        line: 3, symbolKind: "class"
      }
    },
    {
      query: "names.Holder$Item",
      target,
      symbolName: "Item",
      expected: {
        className: "names.Holder$Item", filePath: "names/Holder.java", line: 6, symbolKind: "class",
        nested: true, enclosingClass: "names.Holder"
      }
    },
    {
      query: "Outer$Inner",
      target,
      symbolName: "Inner",
      expected: {
        className: "Outer$Inner", filePath: "Outer.java", line: 2, symbolKind: "class",
        nested: true, enclosingClass: "Outer"
      }
    },
    {
      query: "names.End$",
      target,
      symbolName: "End$",
      expected: { className: "names.End$", filePath: "names/End$.java", line: 2, symbolKind: "class" }
    },
    {
      query: "names.A$B",
      target,
      symbolName: "A$B",
      expected: { className: "names.A$B", filePath: "names/A$B.java", line: 2, symbolKind: "class" }
    },
    {
      query: "names.A.$B",
      target,
      symbolName: "$B",
      expected: {
        className: "names.A$$B", filePath: "names/A.java", line: 3, symbolKind: "interface",
        nested: true, enclosingClass: "names.A"
      }
    },
    ...["names.$Owner$Value$Part", "names.$Owner.Value$Part", "Value$Part"].map((query) => ({
      query,
      target,
      symbolName: "Value$Part",
      expected: {
        className: "names.$Owner$Value$Part", filePath: "names/$Owner.java", line: 3, symbolKind: "interface",
        nested: true, enclosingClass: "names.$Owner"
      }
    }))
  ];
  for (const { query, target, symbolName, expected } of cases) {
    await t.test(query, async () => {
      const { envelope } = await catalog("class-find", { target, className: query });
      assert.equal(envelope.error, undefined, JSON.stringify(envelope));
      assert.equal(envelope.result!.status, "ok");
      assert.deepEqual(envelope.result!.classes, [expected]);
      const readNames = query.includes(".") && query !== expected.className ? [expected.className, query] : [expected.className];
      const read = await catalog("source-read", { target, classes: readNames, mode: "full" });
      assert.deepEqual(read.envelope.result!.items!.map((item) => item.status), readNames.map(() => "ok"));
      for (const item of read.envelope.result!.items!) {
        const declaration = item.sourceText.split("\n")[expected.line - 1];
        assert.ok(declaration?.includes(`${expected.symbolKind} ${symbolName} `), declaration);
      }
    });
  }
  await t.test("a dot cannot replace a dollar in a declared identifier", async () => {
    for (const className of ["names.$Owner.Value.Part", "names.A.B"]) {
      const { envelope } = await catalog("class-find", { target, className });
      assert.equal(envelope.result!.status, "not_found", className);
    }
  });
});

test("a wrapped nested type header preserves the identity of an earlier nested class", async () => {
  const jarPath = join(root, "wrapped-nested-header-sources.jar");
  await createJar(jarPath, {
    "names/Registry.java": [
      "package names;",
      "class Registry {",
      "  enum Strength { STRONG, WEAK }",
      "  interface Helper<",
      "      K, V, E extends java.util.function.BiFunction<K, E, V>> {",
      "    E entry();",
      "  }",
      "}"
    ].join("\n")
  });
  const target = { kind: "jar", jarPath };
  const binary = "names.Registry$Strength";
  const dotted = "names.Registry.Strength";
  for (const className of [binary, dotted]) {
    const { envelope } = await catalog("class-find", { target, className });
    assert.equal(envelope.result?.status, "ok", JSON.stringify(envelope));
    assert.deepEqual(envelope.result?.classes, [{
      className: binary, filePath: "names/Registry.java", line: 3, symbolKind: "enum",
      nested: true, enclosingClass: "names.Registry"
    }]);
  }

  const missing = ["names.Registry$Missing", "names.Registry.Missing"];
  for (const className of missing) {
    const { envelope } = await catalog("class-find", { target, className });
    assert.equal(envelope.result?.status, "not_found", JSON.stringify(envelope));
  }

  const { envelope } = await catalog("source-read", { target, classes: [binary, dotted, ...missing], mode: "full" });
  assert.deepEqual(envelope.result?.items?.map((item) => item.status), ["ok", "ok", "not_found", "not_found"]);
});

test("a nested class found by class-find under its binary name reads, lists and exports under that name", async () => {
  const fixtureRoot = mkdtempSync(join(root, "nested-names-"));
  const nestedJar = join(fixtureRoot, "nested-lib-1.0.0.jar");
  const method = (name: string) => ({ name, descriptor: "()I", accessFlags: 0x0001 });
  await createJar(nestedJar, {
    "com/example/Item.class": buildClassFile({ internalName: "com/example/Item", methods: [method("count")] }),
    "com/example/Item$Properties.class": buildClassFile({
      internalName: "com/example/Item$Properties",
      methods: [{ name: "stacksTo", descriptor: "(I)Lcom/example/Item$Properties;", accessFlags: 0x0001 }]
    }),
    "com/example/Rack.class": buildClassFile({ internalName: "com/example/Rack", methods: [method("size")] }),
    "com/example/Rack$Part.class": buildClassFile({ internalName: "com/example/Rack$Part", methods: [method("weight")] }),
    "com/example/Rack$Part$Bolt.class": buildClassFile({
      internalName: "com/example/Rack$Part$Bolt",
      methods: [method("torque")]
    }),
    "com/example/Rack$1Helper.class": buildClassFile({ internalName: "com/example/Rack$1Helper", methods: [method("help")] })
  });
  await createJar(join(fixtureRoot, "nested-lib-1.0.0-sources.jar"), {
    "com/example/Item.java": [
      "package com.example;",
      "",
      "public class Item {",
      "  public int count() { return 1; }",
      "  public static class Properties {",
      "    public Properties stacksTo(int n) { return this; }",
      "  }",
      "}",
      ""
    ].join("\n"),
    "com/example/Rack.java": [
      "package com.example;",
      "",
      "public class Rack {",
      "  public int size() {",
      "    class Helper {",
      "      int help() { return 2; }",
      "    }",
      "    return new Helper().help();",
      "  }",
      "  public static class Part {",
      "    public int weight() { return 1; }",
      "    public static class Bolt {",
      "      public int torque() { return 1; }",
      "    }",
      "  }",
      "}",
      ""
    ].join("\n")
  });
  const target = { kind: "jar", jarPath: nestedJar };

  const expected: Array<[string, string, string]> = [
    ["Properties", "com.example.Item$Properties", "com.example.Item"],
    ["Bolt", "com.example.Rack$Part$Bolt", "com.example.Rack"],
    ["com.example.Rack.Part.Bolt", "com.example.Rack$Part$Bolt", "com.example.Rack"],
    ["com.example.Rack$Part", "com.example.Rack$Part", "com.example.Rack"]
  ];
  for (const [query, className, enclosingClass] of expected) {
    const found = await catalog("class-find", { target, className: query });
    assert.equal(found.envelope.result!.status, "ok", query);
    assert.equal(found.envelope.result!.classes[0].className, className, query);
    assert.equal(found.envelope.result!.classes[0].enclosingClass, enclosingClass, query);
  }
  // A local class has a compiler-chosen binary name the source does not state, so none is invented.
  const local = await catalog("class-find", { target, className: "Helper" });
  assert.equal(local.envelope.result!.status, "not_found", JSON.stringify(local.envelope));

  const names = ["com.example.Item$Properties", "com.example.Rack$Part$Bolt"];
  const members = await catalog("member-list", { target, classes: names });
  assert.deepEqual(
    members.envelope.result!.items!.map((item) => [item.status, item.members.methods.map((m: { name: string }) => m.name)]),
    [["ok", ["stacksTo"]], ["ok", ["torque"]]]
  );
  const dottedMembers = await catalog("member-list", {
    target,
    classes: ["com.example.Item.Properties", "com.example.Rack.Part.Bolt"]
  });
  assert.deepEqual(
    dottedMembers.envelope.result!.items!.map((item) => [item.status, item.members?.methods.map((m: { name: string }) => m.name)]),
    [["ok", ["stacksTo"]], ["ok", ["torque"]]],
    "a one-level and a two-level dotted name resolve to the classes the index names"
  );
  const read = await catalog("source-read", { target, classes: names, mode: "full" });
  assert.deepEqual(read.envelope.result!.items!.map((item) => item.status), ["ok", "ok"]);
  const outputDir = mkdtempSync(join(fixtureRoot, "export-"));
  const exported = await catalog("source-export", { target, classes: names, outputDir });
  assert.deepEqual(
    exported.envelope.result!.items!.map((item) => [item.status, item.path]),
    [["ok", join(outputDir, "com", "example", "Item.java")], ["ok", join(outputDir, "com", "example", "Rack.java")]]
  );

  // The 8.x find-class keeps its dotted form.
  const legacy = (await eightX("find-class", { target: { kind: "jar", value: nestedJar }, className: "Properties" })).envelope;
  assert.equal(legacy.result!.matches[0].qualifiedName, "com.example.Item.Properties", JSON.stringify(legacy));
  assert.equal(legacy.result!.matches[0].enclosingClass, "com.example.Item");
});

test("member-list resolves a dotted nested name through the index and answers an unknown one without a loop", async () => {
  const target = jarTarget();
  const dotted = await catalog("member-list", { target, classes: ["com.example.Widget.Part"] });
  const [part] = dotted.envelope.result!.items!;
  assert.equal(part!.status, "ok", JSON.stringify(part));
  assert.deepEqual(part!.members.methods.map((m: { name: string }) => m.name), ["weight"]);
  assert.equal(part!.className, "com.example.Widget.Part", "the item keeps the requested name");

  const missing = await catalog("member-list", { target, classes: ["com.example.Widget.Missing"] });
  assert.equal(missing.envelope.result!.items![0]!.status, "not_found");
  for (const action of missing.envelope.meta.nextActions ?? []) {
    if (action.tool !== "class-find") continue;
    const followed = await catalog("class-find", action.params);
    assert.equal(followed.envelope.result!.status, "not_found", "the follow-up names no unusable class");
  }
});

test("a snippet export that writes only the 200-line window reports the cut in meta.truncation", async () => {
  const outputDir = join(root, "export-snippet");
  const snippet = await catalog("source-export", {
    target: jarTarget(),
    classes: ["com.example.Gadget", "com.example.Long"],
    outputDir,
    mode: "snippet"
  });
  const [gadget, long] = snippet.envelope.result!.items!;
  assert.equal(long!.status, "ok");
  assert.equal(readFileSync(long!.path, "utf8").split("\n").length, 200, "the file holds the snippet window");
  assert.ok(long!.totalLines > 200);
  assert.deepEqual(snippet.envelope.meta.truncation, [{ field: "items[1].path", limitedBy: "maxLines" }], "only the cut class");
  assert.equal(gadget!.status, "ok");

  const full = await catalog("source-export", { target: jarTarget(), classes: ["com.example.Long"], outputDir });
  assert.equal(readFileSync(full.envelope.result!.items![0]!.path, "utf8").split("\n").length, full.envelope.result!.items![0]!.totalLines);
  assert.equal(full.envelope.meta.truncation, undefined, "positive control: a full export cuts nothing");
});

test("source-export writes under a \\\\wsl.localhost or drive outputDir converted on a WSL host", { skip: process.platform === "linux" ? false : "UNC/WSL spellings only resolve on a Linux host" }, async () => {
  const distro = "catalog-distro";
  const windowsPath = (path: string) => path.replace(/^\//, "").replace(/\//g, "\\");
  // Both spellings convert into this test's temporary root: the UNC one directly, the drive one
  // through /mnt/c/../.., which resolves before anything is written.
  const cases: Array<[string, string]> = [
    [`\\\\wsl.localhost\\${distro}\\${windowsPath(join(root, "export-unc"))}`, join(root, "export-unc")],
    [`C:\\..\\..\\${windowsPath(join(root, "export-drive"))}`, join(root, "export-drive")]
  ];
  await withEnv({ WSL_DISTRO_NAME: distro }, async () => {
    for (const [outputDir, converted] of cases) {
      const reply = await catalog("source-export", { target: jarTarget(), classes: ["com.example.Gadget"], outputDir });
      assert.equal(reply.envelope.result!.outputDir, converted, `${outputDir} is written as ${converted}`);
      const item = reply.envelope.result!.items![0]!;
      assert.equal(item.status, "ok", JSON.stringify(item));
      assert.equal(item.path, join(converted, "com", "example", "Gadget.java"));
      assert.equal(readFileSync(item.path, "utf8"), GADGET_SOURCE.replace(/\n$/, ""));
    }
    const otherDistro = await catalog("source-export", {
      target: jarTarget(),
      classes: ["com.example.Gadget"],
      outputDir: `\\\\wsl.localhost\\other-distro\\${windowsPath(join(root, "export-other"))}`
    });
    assert.equal(otherDistro.envelope.error?.code, "ERR_INVALID_INPUT", "a path of another distro is refused");
    assert.equal(existsSync(join(root, "export-other")), false);
  });
});

test("every source tool validates its examples and rejects unknown, misspelled and one-class-only keys", async (t) => {
  // The examples reach target resolution after validation. Do not download a real game jar or export its source.
  t.mock.method(VersionService.prototype, "resolveVersionJar", async () => {
    throw createError({ code: ERROR_CODES.REPO_FETCH_FAILED, message: "Offline example target." });
  });
  for (const spec of SOURCE_TOOL_SPECS) {
    for (const example of spec.examples) {
      assert.equal(spec.inputSchema.safeParse(example).success, true, `${spec.name} example ${JSON.stringify(example)}`);
      const reply = await catalog(spec.name, example);
      assert.notEqual(reply.envelope.error?.detail, "Request validation failed.", `${spec.name} example passes validation`);
    }
    const example = spec.examples[0]!;

    const unknownTop = await catalog(spec.name, { ...example, bogusKey: 1 });
    assert.equal(unknownTop.envelope.error?.code, "ERR_INVALID_INPUT");
    assert.ok(unknownTop.envelope.error?.fieldErrors?.some((entry) => entry.path === "bogusKey"), spec.name);

    const unknownTarget = await catalog(spec.name, {
      ...example,
      target: { ...(example.target as Record<string, unknown>), bogusKey: 1 }
    });
    assert.equal(unknownTarget.envelope.error?.code, "ERR_INVALID_INPUT");
    assert.ok(
      unknownTarget.envelope.error?.fieldErrors?.some((entry) => entry.path === "target.bogusKey"),
      `${spec.name} names target.bogusKey`
    );

    const { classes, ...withoutClasses } = example as Record<string, unknown>;
    const misspelled = await catalog(spec.name, { ...withoutClasses, clases: classes });
    assert.equal(misspelled.envelope.error?.code, "ERR_INVALID_INPUT");
    const suggestion = misspelled.envelope.error?.fieldErrors?.find((entry) => entry.path === "clases");
    assert.ok(suggestion?.suggestions?.includes("classes"), `${spec.name}: "clases" suggests "classes"`);

    const empty = await catalog(spec.name, { ...example, classes: [] });
    assert.equal(empty.envelope.error?.code, "ERR_INVALID_INPUT");
    assert.ok(empty.envelope.error?.fieldErrors?.some((entry) => entry.path === "classes"));
  }

  const twoClasses = { target: jarTarget(), classes: ["com.example.Widget", "com.example.Gadget"] };
  for (const [name, extra] of [
    ["source-read", { startLine: 2 }],
    ["source-read", { endLine: 4 }],
    ["member-list", { cursor: "abc" }]
  ] as const) {
    const reply = await catalog(name, { ...twoClasses, ...extra });
    const field = Object.keys(extra)[0]!;
    assert.equal(reply.envelope.error?.code, "ERR_INVALID_INPUT", `${name} ${field} with two classes`);
    assert.deepEqual(reply.envelope.error?.fieldErrors?.map((entry) => entry.path), [field]);
  }
  const reversed = await catalog("source-read", { ...twoClasses, classes: ["com.example.Widget"], startLine: 5, endLine: 2 });
  assert.equal(reversed.envelope.error?.code, "ERR_INVALID_INPUT");
  const tooMany = await catalog("source-read", {
    target: jarTarget(),
    classes: Array.from({ length: 51 }, (_, index) => `com.example.C${index}`)
  });
  assert.equal(tooMany.envelope.error?.code, "ERR_INVALID_INPUT");
});

test("service suggestions naming get-class-source and get-class-members become valid catalog calls", () => {
  const cases: Array<[{ tool: string; params: Record<string, unknown> }, { tool: string; params: Record<string, unknown> }]> = [
    [
      {
        tool: "get-class-source",
        params: {
          className: "a.B",
          target: { kind: "artifact", artifactId: "a1" },
          mode: "snippet",
          startLine: 10,
          maxLines: 50,
          mapping: "mojang",
          allowDecompile: false
        }
      },
      {
        tool: "source-read",
        params: {
          target: { kind: "artifact", artifactId: "a1" },
          mapping: "mojang",
          allowDecompile: false,
          mode: "snippet",
          startLine: 10,
          maxLines: 50,
          classes: ["a.B"]
        }
      }
    ],
    [
      { tool: "get-class-source", params: { className: "a.B", target: { kind: "version", value: "1.21.10" }, scope: "vanilla" } },
      { tool: "source-read", params: { target: { kind: "version", version: "1.21.10", scope: "vanilla" }, classes: ["a.B"] } }
    ],
    [
      {
        tool: "get-class-members",
        params: {
          className: "a.B",
          artifactId: "a1",
          access: "all",
          maxMembers: 20,
          includeDescriptors: true,
          cursor: "c1"
        }
      },
      {
        tool: "member-list",
        params: {
          target: { kind: "artifact", artifactId: "a1" },
          access: "all",
          cursor: "c1",
          classes: ["a.B"],
          limit: 20,
          withDescriptors: true
        }
      }
    ]
  ];
  for (const [service, expected] of cases) {
    const translated = translateServiceSuggestedCall(service);
    assert.deepEqual(translated, expected, service.tool);
    assert.deepEqual(finalizeNextActions([translated!]), [expected], `${expected.tool} call validates`);
  }
  assert.equal(
    translateServiceSuggestedCall({ tool: "get-class-source", params: { target: { kind: "artifact", artifactId: "a1" } } }),
    undefined,
    "a suggestion without a class has no catalog form"
  );
});

test("a mod jar read through a jar target matches the 8.x mod tools", async () => {
  const runs = mockJavaRunner(async (options) => {
    const outputDir = options.args.at(-1)!;
    for (const [path, content] of Object.entries(MOD_SOURCES)) {
      mkdirSync(join(outputDir, path, ".."), { recursive: true });
      writeFileSync(join(outputDir, path), content, "utf8");
    }
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const normalize = (text: string) => text.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, "").replace(/\s+$/, "");
  const classes = ["com.example.mod.DemoMod", "com.example.mod.Other"];

  const read = await catalog("source-read", { target: { kind: "jar", jarPath: modJarPath }, classes, mode: "full" });
  assert.deepEqual(read.envelope.result!.items!.map((item) => item.status), ["ok", "ok"], JSON.stringify(read.envelope));
  assert.equal(runs.calls.length, 1, "the jar target decompiles the binary once");
  for (const [index, className] of classes.entries()) {
    const legacy = (await eightX("get-mod-class-source", { jarPath: modJarPath, className })).envelope.result!;
    const text = read.envelope.result!.items![index]!.sourceText as string;
    assert.ok(text.includes("package com.example.mod;"), "positive control: decompiled text was read");
    assert.equal(normalize(text), normalize(legacy.content), className);
  }
  assert.equal(runs.calls.length, 1, "the mod tools reuse the completed decompilation");
  const legacyRead = (await eightX("get-class-source", {
    target: { kind: "jar", value: modJarPath },
    className: classes[0],
    mode: "full"
  })).envelope;
  assert.ok(
    legacyRead.meta.warnings?.some((warning: string) => warning.startsWith("Source is decompiled")),
    "positive control: the service attaches the decompiled-source notice"
  );
  assert.equal(
    read.envelope.meta.warnings?.some((warning) => warning.message.startsWith("Source is decompiled")) ?? false,
    false,
    "the routine decompiled-source notice is left out"
  );

  const access = (signature: string) =>
    /\bpublic\b/.test(signature) ? "public" : /\bprivate\b/.test(signature) ? "private" : /\bprotected\b/.test(signature) ? "protected" : "package";
  const flagAccess = (flags: number) =>
    (flags & 0x0001) !== 0 ? "public" : (flags & 0x0002) !== 0 ? "private" : (flags & 0x0004) !== 0 ? "protected" : "package";
  const kinds = ["constructors", "fields", "methods"] as const;
  const listed = await catalog("member-list", {
    target: { kind: "jar", jarPath: modJarPath },
    classes,
    access: "all",
    withDescriptors: true
  });
  for (const [index, className] of classes.entries()) {
    const members = listed.envelope.result!.items![index]!.members;
    const catalogSet = kinds
      .flatMap((kind) =>
        (members[kind] as Array<{ name: string; jvmDescriptor: string; javaSignature: string }>).map(
          (member) => `${kind}|${member.name}|${member.jvmDescriptor}|${access(member.javaSignature)}`
        )
      )
      .sort();
    const legacy = (await eightX("analyze-mod", {
      task: "members",
      subject: { kind: "class", jarPath: modJarPath, className }
    })).envelope.result!;
    const legacySet = kinds
      .flatMap((kind) =>
        (legacy.members.members[kind] as Array<{ name: string; jvmDescriptor: string; accessFlags: number }>).map(
          (member) => `${kind}|${member.name}|${member.jvmDescriptor}|${flagAccess(member.accessFlags)}`
        )
      )
      .sort();
    assert.ok(catalogSet.length > 0, `positive control: ${className} has members`);
    assert.deepEqual(catalogSet, legacySet, className);
  }
  assert.ok(existsSync(modJarPath));
});

test("a member outline is cut at 40,000 characters unless maxChars says otherwise, and the cut offers member-list", async () => {
  const outline = "x".repeat(50_000);
  const received: Array<number | undefined> = [];
  // Cuts like the source service: maxChars applies in every mode.
  const services = stubServices({
    getClassSource: async (input: { className: string; mode: string; maxChars?: number }) => {
      received.push(input.maxChars);
      const cut = input.maxChars !== undefined && outline.length > input.maxChars;
      return {
        ...sourceOutput(input.className),
        mode: input.mode,
        sourceText: cut ? outline.slice(0, input.maxChars) : outline,
        ...(cut ? { charsTruncated: true } : {})
      };
    }
  });
  const target = { kind: "jar", jarPath: "/big.jar" };

  const outlined = await injected("source-read", { target, classes: ["a.Big"] }, services);
  assert.deepEqual(received, [40_000]);
  assert.equal(outlined.result!.items![0]!.sourceText.length, 40_000);
  assert.deepEqual(outlined.meta.truncation, [{ field: "items[0].sourceText", limitedBy: "maxChars" }]);
  assert.deepEqual(
    outlined.meta.nextActions?.filter((action) => action.tool === "member-list").map((action) => action.params),
    [{ target: { kind: "artifact", artifactId: "artifact-stub" }, classes: ["a.Big"] }]
  );

  const explicit = await injected("source-read", { target, classes: ["a.Big"], mode: "metadata", maxChars: 60_000 }, services);
  assert.equal(received.at(-1), 60_000);
  assert.equal(explicit.result!.items![0]!.sourceText.length, 50_000);
  assert.equal(explicit.meta.truncation, undefined);
  assert.equal(explicit.meta.nextActions, undefined);

  await injected("source-read", { target, classes: ["a.Big"], mode: "full" }, services);
  assert.equal(received.at(-1), undefined, "the whole source has no default cut");
});

for (const tool of ["source-read", "source-export"]) {
  test(`${tool} builds a shell once per batch, including failures and nested names`, async () => {
    const dir = mkdtempSync(join(root, "batch-shell-"));
    const outer = join(dir, "shell.jar");
    const nested = await buildInnerJarBytes({
      "own/Main.class": buildClassFile({ internalName: "own/Main" }),
      "own/Main.java": "package own;\npublic class Main { int shadow; }",
      "lib/Api.class": buildClassFile({ internalName: "lib/Api" }),
      "lib/Api.java": "package lib;\npublic class Api { int bundled; }"
    });
    const names = ["Main", "Main$Part", "A", "B", "C", "D"];
    await createShellJar(outer, { "META-INF/jars/lib.jar": nested }, {
      extraEntries: Object.fromEntries(names.map((name) => [
        `own/${name}.class`, buildClassFile({ internalName: `own/${name}` })
      ]))
    });
    const service = new SourceService(buildTestConfig(dir, { vineflowerJarPath }));
    let failing = true;
    const runs = mockJavaRunner(async ({ args }) => {
      if (failing) throw createError({ code: ERROR_CODES.JAVA_PROCESS_FAILED, message: "Java process timed out." });
      const out = join(args.at(-1)!, "own");
      mkdirSync(out, { recursive: true });
      for (const name of names.filter((name) => !name.includes("$"))) {
        writeFileSync(join(out, name + ".java"), `package own;\npublic class ${name} {\n  class Part {}\n}`);
      }
      return { exitCode: 0, stdoutTail: "", stderrTail: "" };
    });
    const target = { kind: "jar", jarPath: outer };
    const classes = [...names.map((name) => "own." + name), "own.Main.Part", "lib.Api", "own.Unknown"];
    const request = { target, classes, mode: "full", ...(tool === "source-export" ? { outputDir: join(dir, "out") } : {}) };
    const declined = await injected(tool, { ...request, allowDecompile: false }, service);
    assert.equal(runs.calls.length, 0);
    for (const item of declined.result!.items!.slice(0, -2)) {
      assert.equal(item.status, "unavailable", JSON.stringify(item));
      assert.equal(item.error.code, "ERR_DECOMPILE_DISABLED");
    }
    const failed = await injected(tool, request, service);
    assert.equal(runs.calls.length, 1);
    for (const item of failed.result!.items!.slice(0, -2)) assert.equal(item.error.code, "ERR_JAVA_PROCESS_FAILED");
    for (const reply of [declined, failed]) {
      assert.equal(reply.result!.items!.at(-2)!.status, "ok");
      assert.equal(reply.result!.items!.at(-1)!.error.code, "ERR_CLASS_NOT_FOUND");
    }
    failing = false;
    const retry = await injected(tool, request, service);
    assert.equal(runs.calls.length, 2);
    for (const item of retry.result!.items!.slice(0, -1)) {
      assert.equal(item.status, "ok", JSON.stringify(item));
      const text = tool === "source-read" ? item.sourceText : readFileSync(item.path, "utf8");
      assert.match(text, item.className === "lib.Api" ? /bundled/ : /class Part/);
    }
  });
}

test("an incomplete sources jar falls back to the shell before a bundled copy", async () => {
  const dir = mkdtempSync(join(root, "partial-shell-"));
  const outer = join(dir, "shell.jar");
  const main = buildClassFile({ internalName: "own/Main" });
  await createShellJar(outer, { "META-INF/jars/lib.jar": await buildInnerJarBytes({
    "own/Main.class": main,
    "own/Main.java": "package own;\npublic class Main { int shadow; }",
    "lib/Api.class": buildClassFile({ internalName: "lib/Api" }),
    "lib/Api.java": "package lib;\npublic class Api { int bundled; }"
  }) }, { extraEntries: { "own/Main.class": main } });
  await createJar(join(dir, "shell-sources.jar"), { "own/Other.java": "package own;\npublic class Other {}" });
  const service = new SourceService(buildTestConfig(dir, { vineflowerJarPath }));
  let failing = true;
  const runs = mockJavaRunner(async ({ args }) => {
    if (failing) throw createError({ code: ERROR_CODES.JAVA_PROCESS_FAILED, message: "timeout" });
    const out = join(args.at(-1)!, "own");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "Main.java"), "package own;\npublic class Main { int original; }");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const read = (allowDecompile: boolean) => injected("source-read", {
    target: { kind: "jar", jarPath: outer }, classes: ["own.Other", "own.Main", "lib.Api"], mode: "full", allowDecompile
  }, service);
  const declined = await read(false);
  assert.equal(declined.result!.items![1]!.error.code, "ERR_DECOMPILE_DISABLED");
  assert.equal(runs.calls.length, 0);
  const failed = await read(true);
  assert.equal(failed.result!.items![1]!.error.code, "ERR_JAVA_PROCESS_FAILED");
  assert.equal(runs.calls.length, 1);
  failing = false;
  const retry = await read(true);
  assert.match(retry.result!.items![1]!.sourceText, /original/);
  for (const reply of [declined, failed, retry]) {
    assert.match(reply.result!.items![0]!.sourceText, /class Other/);
    assert.match(reply.result!.items![2]!.sourceText, /bundled/);
  }
  assert.equal(runs.calls.length, 2);
});
