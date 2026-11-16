/**
 * Bytecode reads inside one catalog call share one reader per jar: a call
 * that lists or checks many classes of one jar opens it once, and no jar file
 * handle outlives the call. Driven through the runner with a real
 * SourceService over local fixture jars.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { z } from "zod";

import { __getOpenZipHandleCount, __getZipOpenCount } from "../../src/source-jar-reader.ts";
import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { memberListSpec, sourceReadSpec } from "../../src/tools/families/source.ts";
import { symbolCheckSpec } from "../../src/tools/families/symbol.ts";
import { mixinValidateSpec } from "../../src/tools/families/validation.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import type { CatalogRuntime, CatalogServices, CatalogToolSpec } from "../../src/tools/types.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { seedIndexedArtifact } from "../helpers/seed-artifact.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

const root = mkdtempSync(join(tmpdir(), "call-scoped-readers-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");
after(() => rmSync(root, { recursive: true, force: true }));

const CLASS_COUNT = 6;

function internalName(index: number): string {
  return `net/minecraft/gen/Gen${index}`;
}

function fqnOf(index: number): string {
  return internalName(index).replaceAll("/", ".");
}

function classFile(index: number, fieldName = "field0"): Buffer {
  return buildClassFile({
    internalName: internalName(index),
    fields: [{ name: fieldName, descriptor: "I", accessFlags: 0x0001 }],
    methods: [
      { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
      { name: "method3", descriptor: "(I)I", accessFlags: 0x0001 }
    ]
  });
}

async function buildRuntimeJar(path: string, fieldName = "field0"): Promise<void> {
  mkdirSync(join(path, ".."), { recursive: true });
  const entries: Record<string, Buffer | string> = {};
  for (let index = 0; index < CLASS_COUNT; index += 1) entries[`${internalName(index)}.class`] = classFile(index, fieldName);
  entries["assets/minecraft/lang/en_us.json"] = "{}";
  await createJar(path, entries);
}

function runtimeFor(service: SourceService): CatalogRuntime {
  return {
    heavyGate: heavyToolExecutionGate,
    isHeavy: () => false,
    recordToolCall: () => {},
    sqlitePath: service.config.sqlitePath,
    services: service as unknown as CatalogServices,
    config: service.config
  };
}

let serial = 0;

/** A fresh service (empty signature cache) over an artifact whose binary jar is `jarPath`. */
function artifactService(jarPath: string): { service: SourceService; artifactId: string } {
  serial += 1;
  const serviceRoot = join(root, `artifact-${serial}`);
  mkdirSync(serviceRoot, { recursive: true });
  const service = new SourceService(buildTestConfig(serviceRoot));
  const artifactId = `mc-1.21.10-fixture-${serial}`;
  const files = Array.from({ length: CLASS_COUNT }, (_, index) => ({
    filePath: `${internalName(index)}.java`,
    content: `package net.minecraft.gen;\n\npublic class Gen${index} {\n  public int field0;\n}\n`
  }));
  seedIndexedArtifact(service, {
    artifactId,
    origin: "local-jar",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    qualityFlags: [],
    version: "1.21.10",
    binaryJarPath: jarPath,
    files,
    symbols: files.map((file, index) => ({
      filePath: file.filePath,
      symbolKind: "class",
      symbolName: `Gen${index}`,
      qualifiedName: fqnOf(index),
      line: 3
    })),
    provenance: {
      target: { kind: "version", value: "1.21.10" },
      resolvedAt: "2026-11-16",
      resolvedFrom: { origin: "local-jar", version: "1.21.10" },
      transformChain: []
    }
  });
  return { service, artifactId };
}

/** A fresh service whose version index serves `jarPath` as unobfuscated Minecraft 26.1. */
function unobfuscatedVersionService(jarPath: string): SourceService {
  serial += 1;
  const serviceRoot = join(root, `version-${serial}`);
  mkdirSync(join(serviceRoot, "cache", "versions"), { recursive: true });
  writeFileSync(
    join(serviceRoot, "cache", "versions", "index.json"),
    JSON.stringify({ entries: [{ version: "26.1", jarPath, downloadedAt: "2026-11-16T00:00:00Z" }] })
  );
  return new SourceService(buildTestConfig(serviceRoot));
}

type Envelope = {
  result?: Record<string, any>;
  error?: Record<string, any>;
  meta: Record<string, any>;
};

async function run(spec: CatalogToolSpec, input: unknown, service: SourceService): Promise<Envelope> {
  return (await runCatalogTool(spec, input, runtimeFor(service))).structuredContent as Envelope;
}

const runtimeJar = join(root, "jars", "runtime.jar");

test("member-list for several classes of one jar opens the jar once and leaves no handle open", async () => {
  await buildRuntimeJar(runtimeJar);
  const { service, artifactId } = artifactService(runtimeJar);
  const before = __getZipOpenCount();
  const envelope = await run(
    memberListSpec,
    { target: { kind: "artifact", artifactId }, classes: Array.from({ length: CLASS_COUNT }, (_, index) => fqnOf(index)) },
    service
  );
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error));
  assert.deepEqual(envelope.result!.items.map((item: { status: string }) => item.status), Array(CLASS_COUNT).fill("ok"));
  assert.equal(__getZipOpenCount() - before, 1);
  assert.equal(__getOpenZipHandleCount(), 0);
});

test("symbol-check on an unobfuscated version opens the runtime jar once for several classes", async () => {
  await buildRuntimeJar(runtimeJar);
  const service = unobfuscatedVersionService(runtimeJar);
  const before = __getZipOpenCount();
  const envelope = await run(
    symbolCheckSpec,
    {
      target: { kind: "version", version: "26.1" },
      mapping: "mojang",
      symbols: Array.from({ length: CLASS_COUNT }, (_, index) => ({ kind: "method", className: fqnOf(index), memberName: "method3" }))
    },
    service
  );
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error));
  assert.deepEqual(envelope.result!.items.map((item: { status: string }) => item.status), Array(CLASS_COUNT).fill("ok"));
  assert.equal(__getZipOpenCount() - before, 1);
  assert.equal(__getOpenZipHandleCount(), 0);
});

test("mixin-validate with several mixins of one runtime jar opens the jar once", async () => {
  await buildRuntimeJar(runtimeJar);
  const service = unobfuscatedVersionService(runtimeJar);
  const mixinDir = join(root, `mixins-${serial}`);
  mkdirSync(mixinDir, { recursive: true });
  const paths = Array.from({ length: 3 }, (_, index) => {
    const path = join(mixinDir, `Gen${index}Mixin.java`);
    writeFileSync(
      path,
      "package com.example.mixin;\n\nimport org.spongepowered.asm.mixin.Mixin;\nimport org.spongepowered.asm.mixin.Shadow;\n"
        + `import ${fqnOf(index)};\n\n@Mixin(Gen${index}.class)\npublic abstract class Gen${index}Mixin {\n`
        + "    @Shadow public int field0;\n    @Shadow public abstract int method3(int value);\n}\n"
    );
    return path;
  });
  const before = __getZipOpenCount();
  const envelope = await run(mixinValidateSpec, { paths, version: "26.1", mapping: "mojang" }, service);
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error));
  assert.equal(envelope.result!.validation.counts.ok, 3, JSON.stringify(envelope.result!.validation.counts));
  assert.equal(__getZipOpenCount() - before, 1);
  assert.equal(__getOpenZipHandleCount(), 0);
});

test("a call that fails while a sibling read is in flight lets the read finish and leaves no handle open", async () => {
  await buildRuntimeJar(runtimeJar);
  const { service } = artifactService(runtimeJar);
  let sibling!: Promise<{ fields: Array<{ name: string }> }>;
  const failingSpec: CatalogToolSpec = {
    name: "probe-failing-reads",
    description: "Test-only tool: reads two classes, then fails while a third read is in flight.",
    annotations: { readOnlyHint: true },
    inputSchema: z.strictObject({}),
    examples: [{}],
    statuses: ["ok"],
    handler: async (_input, call) => {
      await call.services.explorerService.getSignature({ fqn: fqnOf(0), jarPath: runtimeJar });
      sibling = call.services.explorerService.getSignature({ fqn: fqnOf(1), jarPath: runtimeJar });
      throw new Error("an item failed");
    }
  };
  const envelope = await run(failingSpec, {}, service);
  assert.equal(envelope.error?.code, "ERR_INTERNAL");
  assert.equal(__getOpenZipHandleCount(), 0);
  assert.deepEqual((await sibling).fields.map((field) => field.name), ["field0"]);
});

/**
 * A service whose artifact holds the sources of Gen0..Gen5 only, and whose
 * binary fallback (counted) resolves to a decompiled artifact that also holds
 * Gen10 and Gen11. The fallback answers after a pause, so classes read at the
 * same time overlap while it is pending.
 */
function serviceWithBinaryFallback(): { service: SourceService; artifactId: string; fallbackCalls: () => number } {
  const { service, artifactId } = artifactService(runtimeJar);
  const fallbackId = `${artifactId}-decompiled`;
  const extraFiles = [10, 11].map((index) => ({
    filePath: `${internalName(index)}.java`,
    content: `package net.minecraft.gen;\n\npublic class Gen${index} {\n  public int decompiled;\n}\n`
  }));
  const provenance = {
    target: { kind: "jar", value: runtimeJar },
    resolvedAt: "2026-11-16",
    resolvedFrom: { origin: "decompiled", binaryJarPath: runtimeJar },
    transformChain: []
  };
  seedIndexedArtifact(service, {
    artifactId: fallbackId,
    origin: "decompiled",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    qualityFlags: ["decompiled"],
    version: "1.21.10",
    binaryJarPath: runtimeJar,
    isDecompiled: true,
    files: extraFiles,
    symbols: extraFiles.map((file, offset) => ({
      filePath: file.filePath,
      symbolKind: "class",
      symbolName: `Gen${10 + offset}`,
      qualifiedName: fqnOf(10 + offset),
      line: 3
    })),
    provenance
  });
  let calls = 0;
  (service as unknown as { resolveBinaryFallbackArtifact: unknown }).resolveBinaryFallbackArtifact = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return {
      artifactId: fallbackId,
      artifactSignature: "decompiled-signature",
      origin: "decompiled" as const,
      binaryJarPath: runtimeJar,
      version: "1.21.10",
      requestedMapping: "obfuscated" as const,
      mappingApplied: "obfuscated" as const,
      provenance,
      qualityFlags: ["decompiled", "binary-fallback"],
      isDecompiled: true,
      resolvedAt: "2026-11-16"
    };
  };
  return { service, artifactId, fallbackCalls: () => calls };
}

test("source-read resolves the binary fallback once for every class missing from the sources", async () => {
  await buildRuntimeJar(runtimeJar);
  const { service, artifactId, fallbackCalls } = serviceWithBinaryFallback();
  const classes = [fqnOf(10), fqnOf(0), "net.minecraft.gen.Absent", fqnOf(11), fqnOf(1)];
  const envelope = await run(
    sourceReadSpec,
    { target: { kind: "artifact", artifactId }, classes, mode: "full" },
    service
  );
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error));
  assert.equal(fallbackCalls(), 1);
  const items = envelope.result!.items as Array<{ className: string; status: string; sourceText?: string }>;
  assert.deepEqual(items.map((item) => item.status), ["ok", "ok", "not_found", "ok", "ok"]);
  // Each missing class reads the fallback; each present class still reads its own source.
  assert.match(items[0]!.sourceText!, /public int decompiled;/);
  assert.match(items[1]!.sourceText!, /public int field0;/);
  assert.match(items[3]!.sourceText!, /public int decompiled;/);
  assert.match(items[4]!.sourceText!, /public int field0;/);
  const warnings = JSON.stringify(envelope.meta.warnings ?? []);
  for (const className of [fqnOf(10), fqnOf(11)]) {
    assert.ok(warnings.includes(`source coverage for \\"${className}\\" was incomplete`), `${className} warns on its own: ${warnings}`);
  }
  assert.ok(!warnings.includes(`source coverage for \\"${fqnOf(0)}\\"`), warnings);
});

test("outside a catalog call every class resolves the binary fallback on its own", async () => {
  await buildRuntimeJar(runtimeJar);
  const { service, artifactId, fallbackCalls } = serviceWithBinaryFallback();
  for (const className of [fqnOf(10), fqnOf(11)]) {
    const output = await service.getClassSource({ artifactId, className, mode: "full" });
    assert.match(output.sourceText, /public int decompiled;/);
  }
  assert.equal(fallbackCalls(), 2);
});

test("a jar rewritten between two calls is read fresh by the second", async () => {
  const jarPath = join(root, "jars", "rewritten.jar");
  await buildRuntimeJar(jarPath, "before");
  const { service, artifactId } = artifactService(jarPath);
  const input = { target: { kind: "artifact", artifactId }, classes: [fqnOf(0)], detail: "full" };
  const fieldsOf = (envelope: Envelope) =>
    JSON.stringify(envelope.result!.items[0].members ?? envelope.result!.items[0]);

  const first = await run(memberListSpec, input, service);
  assert.match(fieldsOf(first), /"before"/);
  await buildRuntimeJar(jarPath, "afterwards");
  utimesSync(jarPath, new Date(), new Date(Date.now() + 5_000));
  const second = await run(memberListSpec, input, service);
  assert.match(fieldsOf(second), /"afterwards"/);
  assert.doesNotMatch(fieldsOf(second), /"before"/);
  assert.equal(__getOpenZipHandleCount(), 0);
});
