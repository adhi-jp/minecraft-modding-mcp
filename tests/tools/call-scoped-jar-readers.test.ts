/**
 * Bytecode reads inside one catalog call share one reader per jar: a call
 * that lists or checks many classes of one jar opens it once, and no jar file
 * handle outlives the call. Driven through the runner with a real
 * SourceService over local fixture jars.
 */
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

import { z } from "zod";

import { javaRunner } from "../../src/java-process.ts";
import { createCacheRegistry } from "../../src/cache-registry.ts";
import { __getOpenZipHandleCount, __getZipOpenCount, listJarEntries } from "../../src/source-jar-reader.ts";
import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { cacheManageSpec } from "../../src/tools/families/operations.ts";
import { memberListSpec, sourceExportSpec, sourceReadSpec } from "../../src/tools/families/source.ts";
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

test("a cold binary member listing defers decompilation and its artifact ID keeps the original jar for source reads", async (t) => {
  const fixture = mkdtempSync(join(root, "cold-members-"));
  const binary = join(fixture, "runtime.jar");
  const vineflowerJarPath = join(fixture, "vineflower.jar");
  writeFileSync(vineflowerJarPath, Buffer.from([0x50, 0x4b]));
  const config = buildTestConfig(fixture, { vineflowerJarPath });
  const className = "net.minecraft.gen.Gen0";
  await createJar(binary, {
    "version.json": JSON.stringify({ id: "26.3" }),
    "net/minecraft/SharedConstants.class": classFile(1),
    "net/minecraft/gen/Gen0.class": classFile(0),
    "net/minecraft/gen/Gen0$Middle$Inner.class": buildClassFile({ internalName: "net/minecraft/gen/Gen0$Middle$Inner" }),
    "original.txt": "original"
  });
  let decompilations = 0;
  t.mock.method(javaRunner, "assertAvailable", async () => {});
  t.mock.method(javaRunner, "run", async ({ args }: { args: string[] }) => {
    decompilations++;
    const entries = await listJarEntries(args.at(-2)!);
    const field = entries.includes("original.txt") ? "original" : "replacement";
    const output = join(args.at(-1)!, "net/minecraft/gen");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "Gen0.java"), `package net.minecraft.gen;\npublic class Gen0 {\n  public int ${field};\n}\n`);
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const service = new SourceService(config);
  const listing = { classes: [className], detail: "full", limit: 1 };
  const first = await run(memberListSpec, { target: { kind: "jar", jarPath: binary }, ...listing }, service);
  assert.equal(first.result?.items[0].status, "ok", JSON.stringify(first));
  assert.equal(decompilations, 0, "classfile members require no Vineflower invocation");
  assert.deepEqual(first.result!.items[0].artifactContents, {
    sourceKind: "decompiled-binary", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "partial"
  });
  const artifactId = first.result!.artifact.artifactId;
  const target = { kind: "artifact", artifactId };
  const cursor = first.meta.pagination.nextCursor;
  assert.ok(cursor);
  await createJar(binary, { "net/minecraft/gen/Gen0.class": classFile(0, "replacement") });
  const restarted = new SourceService(config);
  const next = await run(memberListSpec, { target, ...listing, cursor }, restarted);
  assert.equal(next.result?.items[0].members.fields[0].name, "field0", JSON.stringify(next));
  const classes = [className, `${className}.Middle.Inner`, `${className}$Middle$Inner`, `${className}.Missing`, "net.minecraft.gen.Missing"];
  const request = { target, classes, allowDecompile: false };
  const outputDir = join(fixture, "exported");
  for (const [spec, params] of [[sourceReadSpec, request], [sourceExportSpec, { ...request, outputDir }]] as const) {
    const declined = await run(spec, params, restarted);
    assert.deepEqual(declined.result?.items.map((item: any) => [item.className, item.status, item.error?.code]), [
      [classes[0], "unavailable", "ERR_DECOMPILE_DISABLED"],
      [classes[1], "unavailable", "ERR_DECOMPILE_DISABLED"],
      [classes[2], "unavailable", "ERR_DECOMPILE_DISABLED"],
      [classes[3], "not_found", "ERR_CLASS_NOT_FOUND"],
      [classes[4], "not_found", "ERR_CLASS_NOT_FOUND"]
    ], JSON.stringify(declined));
    assert.match(declined.result!.items[0].error.hints.join(" "), /may decompile when it needs source fallback/);
  }
  assert.equal(existsSync(outputDir), false);
  assert.equal(decompilations, 0);
  rmSync(binary);
  const filePath = "net/minecraft/gen/Gen0.java";
  const alias = restarted.getArtifact(artifactId).alias!;
  const [source, files, indexed] = await Promise.all([
    restarted.getArtifactFile({ artifactId, filePath }),
    restarted.listArtifactFiles({ artifactId: alias }),
    restarted.indexArtifact({ artifactId: alias, force: true })
  ]);
  assert.equal(decompilations, 1);
  assert.equal(indexed.counts.files, 1);
  assert.equal(indexed.reason, "force");
  assert.match(source.content, /int original/);
  assert.deepEqual(files.items, [filePath]);
  assert.equal((await run(sourceReadSpec, { target, classes: [className], allowDecompile: false }, restarted)).result?.items[0].status, "ok");
  const missing = await run(sourceReadSpec, { target, classes: ["net.minecraft.gen.Missing"] }, restarted);
  assert.equal(missing.result?.items[0].status, "not_found", JSON.stringify(missing));
  assert.equal(decompilations, 1, "the snapshot is the binary already indexed for this artifact");
});

test("member-list builds the deferred source index for a pattern found only in source and for dotted nested names", async (t) => {
  const fixture = mkdtempSync(join(root, "member-fallback-"));
  const binary = join(fixture, "example.jar");
  const vineflowerJarPath = join(fixture, "vineflower.jar");
  writeFileSync(vineflowerJarPath, Buffer.from([0x50, 0x4b]));
  const service = new SourceService(buildTestConfig(fixture, { vineflowerJarPath }));
  await createJar(binary, {
    "demo/Outer.class": buildClassFile({ internalName: "demo/Outer" }),
    "demo/Outer$Inner.class": buildClassFile({
      internalName: "demo/Outer$Inner", methods: [{ name: "fromBinary", descriptor: "()V", accessFlags: 1 }]
    })
  });
  let decompilations = 0;
  t.mock.method(javaRunner, "assertAvailable", async () => {});
  t.mock.method(javaRunner, "run", async ({ args }: { args: string[] }) => {
    decompilations++;
    const output = join(args.at(-1)!, "demo");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "Outer.java"), "package demo;\npublic class Outer {\n  public int fromSource;\n  public static class Inner {}\n}\n");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const target = { kind: "jar", jarPath: binary };
  const response = await run(memberListSpec, {
    target, classes: ["demo.Outer", "demo.Outer.Inner"], memberPattern: "fromSource|fromBinary"
  }, service);
  assert.equal(decompilations, 1);
  const [outer, inner] = response.result!.items;
  assert.equal(outer.status, "partial", JSON.stringify(response));
  assert.equal(outer.decompiledFallback.fields[0].name, "fromSource");
  assert.equal(inner.status, "ok", JSON.stringify(response));
  assert.equal(inner.members.methods[0].name, "fromBinary");
});

test("binary member snapshots count toward the cache limit and can be deleted by the original jar path", async () => {
  const fixture = mkdtempSync(join(root, "member-cache-"));
  const project = join(fixture, "project");
  const firstJar = join(project, "one.jar");
  const secondJar = join(project, "two.jar");
  await buildRuntimeJar(firstJar);
  await buildRuntimeJar(secondJar);
  const config = buildTestConfig(fixture, { maxCacheBytes: statSync(firstJar).size + 10 });
  const registry = createCacheRegistry(config);
  const service = new SourceService(config);
  const listing = async (jarPath: string) => {
    const result = await run(memberListSpec, { target: { kind: "jar", jarPath }, classes: [fqnOf(0)] }, service);
    assert.equal(result.result?.items[0].status, "ok", JSON.stringify(result));
    return service.getArtifact(result.result!.artifact.artifactId).binaryJarPath!;
  };
  const firstCopy = await listing(firstJar);
  const separate = new SourceService({ ...config, sqlitePath: join(config.cacheDir, "other.db") });
  const parallel = await run(memberListSpec, { target: { kind: "jar", jarPath: firstJar }, classes: [fqnOf(0)] }, separate);
  const separateId = parallel.result!.artifact.artifactId;
  const secondCopy = await listing(secondJar);
  assert.equal(existsSync(firstCopy), false);
  assert.equal(existsSync(firstJar), true);
  rmSync(firstJar);
  const preserved = await run(memberListSpec, { target: { kind: "artifact", artifactId: separateId }, classes: [fqnOf(0)] }, separate);
  assert.equal(preserved.result?.items[0].status, "ok", JSON.stringify(preserved));
  const entries = await registry.listEntries({ cacheKinds: ["artifact-index"], selector: { projectPath: project }, limit: 20 });
  assert.deepEqual(entries.entries.map((entry) => entry.path), [secondJar]);
  assert.equal(entries.entries[0].sizeBytes, statSync(secondJar).size);
  const deleted = await registry.deleteEntries({ cacheKinds: ["artifact-index"], selector: { jarPath: secondJar }, executionMode: "apply" });
  assert.equal(deleted.deletedEntries, 1);
  assert.equal(existsSync(secondCopy), false);
  assert.equal(existsSync(secondJar), true);
});

test("a failed deferred index keeps the bytecode artifact usable under the same ID", async (t) => {
  const fixture = mkdtempSync(join(root, "member-index-failure-"));
  const binary = join(fixture, "example.jar");
  const vineflowerJarPath = join(fixture, "vineflower.jar");
  writeFileSync(vineflowerJarPath, Buffer.from([0x50, 0x4b]));
  await buildRuntimeJar(binary);
  const service = new SourceService(buildTestConfig(fixture, { vineflowerJarPath }));
  t.mock.method(javaRunner, "assertAvailable", async () => {});
  t.mock.method(javaRunner, "run", async () => ({ exitCode: 1, stdoutTail: "", stderrTail: "fixture failure" }));
  const classes = [fqnOf(0)];
  const first = await run(memberListSpec, { target: { kind: "jar", jarPath: binary }, classes }, service);
  const artifactId = first.result!.artifact.artifactId;
  await assert.rejects(service.indexArtifact({ artifactId }), (error: any) => {
    assert.equal(error.code, "ERR_DECOMPILER_FAILED");
    assert.equal(error.details.artifactId, artifactId, "recovery must identify the usable bytecode artifact");
    return true;
  });
  const again = await run(memberListSpec, { target: { kind: "artifact", artifactId }, classes }, service);
  assert.equal(again.result?.items[0].status, "ok");
});

function lockSnapshot(t: TestContext, snapshot: string, code: string): () => void {
  const remove = fs.rmSync;
  let locked = true;
  const stub = t.mock.method(fs, "rmSync", (...args: Parameters<typeof remove>) => {
    if (locked && args[0] === snapshot) throw Object.assign(new Error("fixture: snapshot locked"), { code });
    return remove(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return () => { locked = false; };
}

async function registerMemberJar(service: SourceService, binary: string): Promise<{ artifactId: string; snapshot: string }> {
  await buildRuntimeJar(binary);
  const listing = await run(memberListSpec, { target: { kind: "jar", jarPath: binary }, classes: [fqnOf(0)] }, service);
  assert.equal(listing.result?.items[0].status, "ok", JSON.stringify(listing));
  const artifactId = listing.result!.artifact.artifactId;
  return { artifactId, snapshot: service.getArtifact(artifactId).binaryJarPath! };
}

test("cache-manage keeps a binary artifact healthy and selectable after its original jar is removed", async () => {
  const fixture = mkdtempSync(join(root, "member-cache-original-removed-"));
  const binary = join(fixture, "example.jar");
  const service = new SourceService(buildTestConfig(fixture));
  const { artifactId, snapshot } = await registerMemberJar(service, binary);
  rmSync(binary);
  const scope = { cacheKinds: ["artifact-index"], selector: { jarPath: binary } };
  const listed = await run(cacheManageSpec, { action: "list", ...scope }, service);
  assert.equal(listed.result?.cache.entries[0]?.path, binary);
  assert.equal(listed.result?.cache.entries[0]?.meta.binaryJarPath, binary);
  assert.equal(listed.result?.cache.entries[0]?.status, "healthy");
  const verified = await run(cacheManageSpec, { action: "verify", ...scope }, service);
  assert.deepEqual(verified.result?.cache, { action: "verify", status: "ok", checkedEntries: 1, unhealthyEntries: 0 });

  const deleted = await run(cacheManageSpec, { action: "delete", ...scope, selector: { jarPath: binary, status: "orphaned" }, apply: true }, service);
  assert.equal(deleted.result?.cache.deletedEntries, 0);
  assert.equal(existsSync(snapshot), true);
  assert.equal(service.getArtifact(artifactId).binaryJarPath, snapshot);
});

test("cache-manage flags a missing binary snapshot even when the original jar exists", async () => {
  const fixture = mkdtempSync(join(root, "member-cache-snapshot-removed-"));
  const binary = join(fixture, "example.jar");
  const service = new SourceService(buildTestConfig(fixture));
  const { snapshot } = await registerMemberJar(service, binary);
  rmSync(snapshot);
  const scope = { cacheKinds: ["artifact-index"], selector: { jarPath: binary } };
  const listed = await run(cacheManageSpec, { action: "list", ...scope }, service);
  assert.equal(listed.result?.cache.entries[0]?.path, binary);
  assert.equal(listed.result?.cache.entries[0]?.status, "orphaned");
  const verified = await run(cacheManageSpec, { action: "verify", ...scope }, service);
  assert.deepEqual(verified.result?.cache, { action: "verify", status: "partial", checkedEntries: 1, unhealthyEntries: 1 });
});

for (const code of ["EBUSY", "EPERM", "EACCES"]) {
  test(`a snapshot that rejects eviction with ${code} keeps its bytes and allows the new listing`, async (t) => {
    const fixture = mkdtempSync(join(root, "busy-member-"));
    const service = new SourceService(buildTestConfig(fixture, { maxArtifacts: 1 }));
    const first = await registerMemberJar(service, join(fixture, "first.jar"));
    const unlock = lockSnapshot(t, first.snapshot, code);
    const second = await registerMemberJar(service, join(fixture, "second.jar"));
    assert.equal(service.artifactsRepo.countArtifacts(), 2);
    assert.equal(service.state.cacheTotalContentBytes, statSync(first.snapshot).size + statSync(second.snapshot).size);
    unlock();
    const third = await registerMemberJar(service, join(fixture, "third.jar"));
    assert.equal(existsSync(first.snapshot), false);
    assert.equal(existsSync(second.snapshot), false);
    assert.equal(service.artifactsRepo.countArtifacts(), 1);
    assert.equal(service.state.cacheTotalContentBytes, statSync(third.snapshot).size);
  });
}

test("cache-manage deletion reports partial when a binary snapshot is locked", async (t) => {
  const fixture = mkdtempSync(join(root, "delete-busy-member-"));
  const config = buildTestConfig(fixture);
  const service = new SourceService(config);
  const first = await registerMemberJar(service, join(fixture, "first.jar"));
  const second = await registerMemberJar(service, join(fixture, "second.jar"));
  const firstBytes = statSync(first.snapshot).size;
  const secondBytes = statSync(second.snapshot).size;
  const unlock = lockSnapshot(t, first.snapshot, "EBUSY");
  const deleteSelected = () => run(cacheManageSpec, {
    action: "delete", cacheKinds: ["artifact-index"], selector: { projectPath: fixture }, apply: true
  }, service);
  const partial = await deleteSelected();
  assert.deepEqual(partial.result?.cache, {
    action: "delete", status: "partial", applied: true, deletedEntries: 1, deletedBytes: secondBytes
  });
  assert.ok(partial.meta.warnings?.some((warning: { message: string }) => warning.message.includes(first.artifactId)));
  assert.equal(service.artifactsRepo.totalContentBytes(), firstBytes);
  assert.equal(existsSync(first.snapshot), true);
  assert.equal(existsSync(second.snapshot), false);
  const blocked = await deleteSelected();
  assert.deepEqual(blocked.result?.cache, {
    action: "delete", status: "partial", applied: true, deletedEntries: 0, deletedBytes: 0
  });
  unlock();
  const retried = await deleteSelected();
  assert.deepEqual(retried.result?.cache, {
    action: "delete", status: "ok", applied: true, deletedEntries: 1, deletedBytes: firstBytes
  });
  assert.equal(existsSync(first.snapshot), false);
});

for (const force of [false, true]) {
  test(`deleting a member artifact during ${force ? "forced reindexing" : "its first source index"} keeps it deleted`, async (t) => {
    const fixture = mkdtempSync(join(root, "delete-during-index-"));
    const binary = join(fixture, "example.jar");
    const vineflowerJarPath = join(fixture, "vineflower.jar");
    writeFileSync(vineflowerJarPath, Buffer.from([0x50, 0x4b]));
    await buildRuntimeJar(binary);
    const config = buildTestConfig(fixture, { vineflowerJarPath });
    const service = new SourceService(config);
    const registry = createCacheRegistry(config);
    const listing = await run(memberListSpec, { target: { kind: "jar", jarPath: binary }, classes: [fqnOf(0)] }, service);
    const artifactId = listing.result!.artifact.artifactId;
    const snapshot = service.getArtifact(artifactId).binaryJarPath!;
    let deleteWhileRunning = false;
    t.mock.method(javaRunner, "assertAvailable", async () => {});
    t.mock.method(javaRunner, "run", async ({ args }: { args: string[] }) => {
      const output = join(args.at(-1)!, "net/minecraft/gen");
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, "Gen0.java"), "package net.minecraft.gen;\npublic class Gen0 {}");
      if (deleteWhileRunning) {
        const deleted = await registry.deleteEntries({ cacheKinds: ["artifact-index"], selector: { artifactId }, executionMode: "apply" });
        assert.equal(deleted.deletedEntries, 1);
      }
      return { exitCode: 0, stdoutTail: "", stderrTail: "" };
    });
    if (force) {
      await service.indexArtifact({ artifactId });
      // Force a fresh decompiler invocation on the already indexed artifact.
      rmSync(join(config.cacheDir, "decompiled"), { recursive: true });
    }
    deleteWhileRunning = true;
    await assert.rejects(service.indexArtifact({ artifactId, force }), { code: "ERR_SOURCE_NOT_FOUND" });
    assert.equal(existsSync(snapshot), false);
    assert.equal(service.artifactsRepo.getArtifact(artifactId), undefined);
    assert.equal(service.indexMetaRepo.get(artifactId), undefined);
    assert.equal(service.state.lru.size, 0);
  });
}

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
  service.versionService.getVersionLibraries = async () => [];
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

test("a missed source in an indexed decompile skips the Java scan only while the binary identity matches", async (t) => {
  const fixture = mkdtempSync(join(root, "same-binary-fallback-"));
  const binary = join(fixture, "example.jar");
  const vineflowerJarPath = join(fixture, "vineflower.jar");
  writeFileSync(vineflowerJarPath, Buffer.from([0x50, 0x4b]));
  await buildRuntimeJar(binary);
  t.mock.method(javaRunner, "assertAvailable", async () => {});
  const decompile = t.mock.method(javaRunner, "run", async ({ args }: { args: string[] }) => {
    const output = join(args.at(-1)!, "net/minecraft/gen");
    mkdirSync(output, { recursive: true });
    // Gen1 is present in bytecode but missing from the decompiler output.
    writeFileSync(join(output, "Gen0.java"), "package net.minecraft.gen;\npublic class Gen0 {}\n");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const service = new SourceService(buildTestConfig(fixture, { vineflowerJarPath }));
  const resolved = await service.resolveArtifact({ target: { kind: "jar", value: binary }, mapping: "obfuscated" });
  assert.equal(resolved.isDecompiled, true);
  assert.equal(decompile.mock.callCount(), 1);
  const { artifactId } = resolved;
  const target = { kind: "artifact", artifactId };
  const read = (classes: string[], allowDecompile?: boolean) =>
    run(sourceReadSpec, { target, classes, mode: "full", ...(allowDecompile !== undefined ? { allowDecompile } : {}) }, service);

  // Invalidate the process-local archive inspections without changing its bytes.
  utimesSync(binary, new Date(), new Date(Date.now() + 5_000));
  const ingest = t.mock.method(service, "ingestIfNeeded");
  const before = __getZipOpenCount();
  const missed = await read([fqnOf(0), fqnOf(1), fqnOf(99)], false);
  assert.deepEqual(missed.result?.items.map((item: any) => [item.status, item.error?.code]), [
    ["ok", undefined], ["not_found", "ERR_CLASS_NOT_FOUND"], ["not_found", "ERR_CLASS_NOT_FOUND"]
  ], JSON.stringify(missed));
  assert.equal(ingest.mock.callCount(), 1, "the fallback still checks the index and records a hit");
  assert.equal(__getZipOpenCount() - before, 1, "only the binary shape inspection opens the unchanged jar");
  assert.equal(decompile.mock.callCount(), 1);

  // An index of a newer version cannot serve the fallback under false, but a real
  // bytecode miss in the same batch must keep its ordinary not-found status.
  const meta = service.indexMetaRepo.get(artifactId)!;
  service.indexMetaRepo.upsert({ ...meta, indexSchemaVersion: meta.indexSchemaVersion + 1 });
  const declined = await read([fqnOf(1), fqnOf(99)], false);
  assert.deepEqual(declined.result?.items.map((item: any) => [item.status, item.error?.code]), [
    ["unavailable", "ERR_DECOMPILE_DISABLED"], ["not_found", "ERR_CLASS_NOT_FOUND"]
  ], JSON.stringify(declined));
  assert.equal(decompile.mock.callCount(), 1);

  // A new binary at the original path may now hold Java sources. The resolver
  // must still inspect the subject and take the embedded-source route.
  await createJar(binary, {
    [`${internalName(1)}.class`]: classFile(1),
    [`${internalName(1)}.java`]: "package net.minecraft.gen;\npublic class Gen1 { int fromEmbeddedSource; }\n"
  });
  const changed = await read([fqnOf(1)], false);
  assert.equal(changed.result?.items[0].status, "ok", JSON.stringify(changed));
  assert.notEqual(changed.result?.items[0].artifactId, artifactId);
  assert.match(changed.result!.items[0].sourceText, /fromEmbeddedSource/);
  assert.equal(decompile.mock.callCount(), 1);
  // Source ingestion closes its archive in a finally block, but the asynchronous
  // descriptor close may settle after the index and response are complete.
  const deadline = Date.now() + 5_000;
  while (__getOpenZipHandleCount() !== 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(__getOpenZipHandleCount(), 0);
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
