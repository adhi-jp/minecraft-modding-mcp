import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { __getZipOpenCount, __resetZipOpenCount } from "../../src/source-jar-reader.ts";
import { SourceService } from "../../src/source-service.ts";
import { INDEX_SCHEMA_VERSION } from "../../src/source/indexer.ts";
import { createError, ERROR_CODES } from "../../src/errors.ts";
import { mockJavaRunner } from "../helpers/java-runner-mock.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { buildInnerJarBytes, createShellJar } from "../helpers/nested-jar.ts";
import { ageIndex, atNextTransaction, storedIndex } from "../helpers/seed-artifact.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createCraftedJar } from "../helpers/zip-crafted.ts";
import { createJar } from "../helpers/zip.ts";

test("resolveArtifact surfaces a shell jar's nested-jar inventory instead of dead-ending in decompilation", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-resolve-"));
  const inner = await buildInnerJarBytes({
    "net/fabricmc/fabric/api/screenhandler/v1/ScreenHandlerRegistry.class": buildClassFile({
      internalName: "net/fabricmc/fabric/api/screenhandler/v1/ScreenHandlerRegistry"
    })
  });
  const shellPath = join(root, "fabric-api-0.131.0.jar");
  await createShellJar(shellPath, { "META-INF/jars/fabric-screen-handler-api-v1-2.0.5.jar": inner });

  // A nonexistent decompiler path makes any decompile attempt fail, so the
  // successful resolve below proves the shell path never invokes it.
  const service = new SourceService(
    buildTestConfig(root, { vineflowerJarPath: join(root, "vineflower-missing.jar") })
  );
  const resolved = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });

  assert.ok(resolved.qualityFlags.includes("shell-jar"));
  assert.deepEqual(resolved.provenance.nestedJars, [
    "META-INF/jars/fabric-screen-handler-api-v1-2.0.5.jar"
  ]);

  // Re-resolving the same shell jar yields the same deterministic artifact id
  // and the warm-cache response carries the same flag and inventory.
  const again = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });
  assert.equal(again.artifactId, resolved.artifactId);
  assert.ok(again.qualityFlags.includes("shell-jar"));
  assert.deepEqual(again.provenance.nestedJars, [
    "META-INF/jars/fabric-screen-handler-api-v1-2.0.5.jar"
  ]);
});

test("resolveArtifact detects a shell via the META-INF/jars scan even without a fabric.mod.json declaration", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-scan-only-"));
  const inner = await buildInnerJarBytes({
    "com/example/inner/Api.class": buildClassFile({ internalName: "com/example/inner/Api" })
  });
  const shellPath = join(root, "scan-only-shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner }, { declareJars: false });

  const service = new SourceService(
    buildTestConfig(root, { vineflowerJarPath: join(root, "vineflower-missing.jar") })
  );
  const resolved = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });

  assert.ok(resolved.qualityFlags.includes("shell-jar"));
  assert.deepEqual(resolved.provenance.nestedJars, ["META-INF/jars/api.jar"]);
});

test("resolveArtifact still fails for a classless jar that is not a shell", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-negative-"));
  const jarPath = join(root, "not-a-shell.jar");
  // No classes, no nested jars, no sources: the decompiler path stays the
  // only option and its unavailability/failure must surface unchanged.
  await createJar(jarPath, { "README.txt": "just text" });

  const service = new SourceService(
    buildTestConfig(root, { vineflowerJarPath: join(root, "vineflower-missing.jar") })
  );
  await assert.rejects(
    () =>
      service.resolveArtifact({
        target: { kind: "jar", value: jarPath },
        mapping: "obfuscated"
      }),
    (error: Error & { code?: string }) =>
      error.code === "ERR_DECOMPILER_UNAVAILABLE" || error.code === "ERR_DECOMPILER_FAILED"
  );
});

test("resolveArtifact ignores jars above the shell class-count ceiling", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-classy-"));
  const inner = await buildInnerJarBytes({
    "com/example/inner/Api.class": buildClassFile({ internalName: "com/example/inner/Api" })
  });
  // A mod that carries both plenty of its own classes AND nested jars is a
  // regular mod jar, not a shell: it must keep the current decompile path.
  const ownClasses = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      `com/example/own/Class${index}.class`,
      buildClassFile({ internalName: `com/example/own/Class${index}` })
    ])
  );
  const jarPath = join(root, "classy-mod.jar");
  await createShellJar(jarPath, { "META-INF/jars/api.jar": inner }, { extraEntries: ownClasses });

  // With a nonexistent decompiler path, taking the regular decompile path is
  // observable as a deterministic decompiler error — proving the jar was NOT
  // short-circuited as a shell despite its nested jars.
  const service = new SourceService(
    buildTestConfig(root, { vineflowerJarPath: join(root, "vineflower-missing.jar") })
  );
  await assert.rejects(
    () =>
      service.resolveArtifact({
        target: { kind: "jar", value: jarPath },
        mapping: "obfuscated"
      }),
    (error: Error & { code?: string }) =>
      error.code === "ERR_DECOMPILER_UNAVAILABLE" || error.code === "ERR_DECOMPILER_FAILED"
  );
});

test("shell detection adds no zip opens to source-backed jar resolution", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-cost-neutral-"));
  const binaryJarPath = join(root, "lib.jar");
  const sourcesJarPath = join(root, "lib-sources.jar");
  await createJar(binaryJarPath, {
    "com/example/Lib.class": buildClassFile({ internalName: "com/example/Lib" })
  });
  await createJar(sourcesJarPath, {
    "com/example/Lib.java": "package com.example;\npublic class Lib {}\n"
  });

  const service = new SourceService(buildTestConfig(root));
  __resetZipOpenCount();
  await service.resolveArtifact({
    target: { kind: "jar", value: binaryJarPath },
    mapping: "obfuscated"
  });

  // Source-backed jars never reach the binary-branch shell detection, so the
  // resolution stays at its pre-nested-jar open count: source probe on the
  // binary jar, adjacent sources probe, and the indexing pass.
  assert.equal(__getZipOpenCount(), 3);
});

test("concurrent nested-jar extractions of the same entry all succeed", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-concurrent-extract-"));
  const { extractNestedJar } = await import("../../src/source/nested-jars.ts");
  const { readFile } = await import("node:fs/promises");
  const inner = await buildInnerJarBytes({
    "com/example/inner/Api.class": buildClassFile({ internalName: "com/example/inner/Api" })
  });
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const cacheDir = join(root, "cache");
  const paths = await Promise.all(
    Array.from({ length: 8 }, () =>
      extractNestedJar(cacheDir, shellPath, "test-signature", "META-INF/jars/api.jar")
    )
  );

  assert.equal(new Set(paths).size, 1);
  const extracted = await readFile(paths[0] as string);
  assert.equal(extracted.length, inner.length);

  // A later sequential call reuses the content-addressed file instead of
  // re-extracting: the archive is not opened again.
  __resetZipOpenCount();
  const reused = await extractNestedJar(cacheDir, shellPath, "test-signature", "META-INF/jars/api.jar");
  assert.equal(reused, paths[0]);
  assert.equal(__getZipOpenCount(), 0);
});

test("reindexing a shell artifact without force reports it as already current", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-reindex-"));
  const inner = await buildInnerJarBytes({
    "com/example/inner/Api.class": buildClassFile({ internalName: "com/example/inner/Api" })
  });
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  const resolved = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });

  const reindexed = await service.indexArtifact({ artifactId: resolved.artifactId });
  assert.equal(reindexed.reindexed, false);
  assert.equal(reindexed.reason, "already_current");
});

// Extraction materializes a whole nested entry in the server process, so a
// shell jar declaring a huge inner jar used to be an unbounded allocation the
// caller could trigger by naming that jar.
test("extractNestedJar refuses an oversized nested entry with ERR_LIMIT_EXCEEDED and writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-entry-cap-"));
  const { extractNestedJar, NESTED_JAR_CACHE_DIRNAME } = await import(
    "../../src/source/nested-jars.ts"
  );
  const shellPath = join(root, "oversized-shell.jar");
  // A few hundred bytes on disk; the headers declare 100 MiB.
  await createCraftedJar(shellPath, [
    {
      name: "fabric.mod.json",
      data: JSON.stringify({ schemaVersion: 1, id: "oversized", version: "1.0.0" })
    },
    {
      name: "META-INF/jars/huge.jar",
      data: Buffer.alloc(1024, 0x41),
      method: "deflate",
      declaredUncompressedSize: 100 * 1024 * 1024
    }
  ]);
  const cacheDir = join(root, "cache");

  const rejection = await extractNestedJar(
    cacheDir,
    shellPath,
    "test-signature",
    "META-INF/jars/huge.jar"
  ).then(
    () => undefined,
    (error: unknown) => error
  );
  const failure = rejection as Error & {
    code?: string;
    details?: {
      entryName?: string;
      actual?: number;
      limit?: number;
      sizeSource?: string;
      nextAction?: string;
    };
  };
  assert.equal(failure.code, "ERR_LIMIT_EXCEEDED");
  assert.equal(failure.details?.entryName, "META-INF/jars/huge.jar");
  assert.equal(failure.details?.actual, 100 * 1024 * 1024);
  assert.equal(failure.details?.limit, 64 * 1024 * 1024);
  assert.equal(failure.details?.sizeSource, "declared");
  assert.match(failure.message, /META-INF\/jars\/huge\.jar/);
  assert.match(failure.message, /104857600 uncompressed bytes/);
  assert.match(failure.message, /67108864-byte extraction limit/);
  assert.match(String(failure.details?.nextAction), /MCP_MAX_NESTED_JAR_ENTRY_BYTES/);

  // Refusal leaves no partial extraction behind.
  await assert.rejects(
    () => stat(join(cacheDir, NESTED_JAR_CACHE_DIRNAME)),
    /ENOENT/,
    "a refused extraction must not create the nested-jar cache directory"
  );
});

test("extractNestedJar honors a caller-supplied ceiling below the default", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-entry-cap-injected-"));
  const { extractNestedJar } = await import("../../src/source/nested-jars.ts");
  const inner = await buildInnerJarBytes({
    "com/example/inner/Api.class": buildClassFile({ internalName: "com/example/inner/Api" })
  });
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });
  const cacheDir = join(root, "cache");

  // The same entry extracts fine under the default ceiling.
  const extracted = await extractNestedJar(
    cacheDir,
    shellPath,
    "test-signature",
    "META-INF/jars/api.jar"
  );
  assert.match(extracted, /\.jar$/);

  const rejection = await extractNestedJar(
    join(root, "cache-capped"),
    shellPath,
    "test-signature",
    "META-INF/jars/api.jar",
    16
  ).then(
    () => undefined,
    (error: unknown) => error
  );
  const failure = rejection as Error & { code?: string; details?: { limit?: number } };
  assert.equal(failure.code, "ERR_LIMIT_EXCEEDED");
  assert.equal(failure.details?.limit, 16);
});

// extractNestedJar removes its temp file on every rename failure, not only when a
// concurrent extraction won the race: an EBUSY/EPERM/ENOSPC with the destination
// still absent must not leave the temp file under the cache directory.
// `deps.rename` injects the failure (mirroring JarReaderOpenDeps in
// source-jar-reader.ts), since a real non-race rename failure cannot be
// provoked on a plain filesystem.
test("extractNestedJar removes its temp file on a non-race rename failure", async () => {
  const { readdir } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "shell-rename-fail-"));
  const { extractNestedJar, NESTED_JAR_CACHE_DIRNAME } = await import("../../src/source/nested-jars.ts");
  const inner = await buildInnerJarBytes({
    "com/example/inner/Api.class": buildClassFile({ internalName: "com/example/inner/Api" })
  });
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });
  const cacheDir = join(root, "cache");

  const simulatedError = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  const rejection = await extractNestedJar(
    cacheDir,
    shellPath,
    "test-signature",
    "META-INF/jars/api.jar",
    undefined,
    {
      rename: async () => {
        throw simulatedError;
      }
    }
  ).then(
    () => undefined,
    (error: unknown) => error
  );

  assert.equal(rejection, simulatedError, "the original rename error must propagate unchanged");

  const nestedJarCacheDir = join(cacheDir, NESTED_JAR_CACHE_DIRNAME);
  const leftoverEntries = await readdir(nestedJarCacheDir);
  const leakedTempFiles = leftoverEntries.filter((name) => name.includes(".tmp."));
  assert.deepEqual(leakedTempFiles, [], `expected no orphaned temp files, found: ${leakedTempFiles.join(", ")}`);

  const diskFull = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  await assert.rejects(
    extractNestedJar(cacheDir, shellPath, "test-signature", "META-INF/jars/api.jar", undefined, {
      writeFile: async (path) => {
        await writeFile(path, inner.subarray(0, 8));
        throw diskFull;
      }
    }),
    (error) => error === diskFull
  );
  assert.deepEqual(await readdir(nestedJarCacheDir), []);
});

// The per-entry cap must not become a denial of service of its own: one
// oversized inner jar is skipped, and every other nested jar in the shell's
// inventory still answers.
test("a shell jar with one oversized nested jar still resolves classes from its other nested jars", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-degrade-"));
  const inner = await buildInnerJarBytes({
    "com/example/inner/Api.class": buildClassFile({ internalName: "com/example/inner/Api" }),
    "com/example/inner/Api.java": [
      "package com.example.inner;",
      "public class Api {",
      "  public static final String MARKER = \"nested-jar-marker\";",
      "}"
    ].join("\n")
  });
  const shellPath = join(root, "mixed-shell.jar");
  // "aaa-oversized" sorts ahead of "api" in the inventory, so the refusal
  // happens BEFORE the usable nested jar is reached.
  await createCraftedJar(shellPath, [
    {
      name: "fabric.mod.json",
      data: JSON.stringify({
        schemaVersion: 1,
        id: "mixed-shell",
        version: "1.0.0",
        jars: [{ file: "META-INF/jars/aaa-oversized.jar" }, { file: "META-INF/jars/api.jar" }]
      })
    },
    {
      name: "META-INF/jars/aaa-oversized.jar",
      data: Buffer.alloc(1024, 0x41),
      method: "deflate",
      declaredUncompressedSize: 100 * 1024 * 1024
    },
    { name: "META-INF/jars/api.jar", data: inner }
  ]);

  const service = new SourceService(buildTestConfig(root));
  const resolved = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });
  assert.ok(resolved.qualityFlags.includes("shell-jar"));
  // The oversized entry stays in the published inventory: only its extraction
  // is refused, and the caller can still target it as its own artifact.
  assert.deepEqual(resolved.provenance.nestedJars, [
    "META-INF/jars/aaa-oversized.jar",
    "META-INF/jars/api.jar"
  ]);

  const result = await service.getClassSource({
    className: "com.example.inner.Api",
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated",
    mode: "full"
  });
  assert.match(result.sourceText, /nested-jar-marker/);
  assert.equal(result.provenance?.nestedJar?.entryName, "META-INF/jars/api.jar");
});

test("loadMaxNestedJarEntryBytes takes ASCII-decimal overrides, floors them, and ignores junk", async () => {
  const { loadMaxNestedJarEntryBytes } = await import("../../src/source/nested-jars.ts");
  const defaultBytes = 64 * 1024 * 1024;

  assert.equal(loadMaxNestedJarEntryBytes("134217728"), 134217728);
  // Below the 1 MiB floor an override would start refusing real nested jars.
  assert.equal(loadMaxNestedJarEntryBytes("500"), 1024 * 1024);
  assert.equal(loadMaxNestedJarEntryBytes("0"), 1024 * 1024);

  for (const junk of [undefined, "", " 1024 ", "1e9", "12.5", "-5", "0x10", "9".repeat(30)]) {
    assert.equal(
      loadMaxNestedJarEntryBytes(junk),
      defaultBytes,
      `expected the default for ${JSON.stringify(junk)}`
    );
  }
});

test("shell detection costs exactly two zip opens on the decompile-path probe", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-detect-cost-"));
  const { detectShellJarInventory } = await import("../../src/source/nested-jars.ts");
  // A regular Fabric mod jar (fabric.mod.json present, no nested jars): the
  // detection reads the entry list and the fabric.mod.json body, nothing else.
  // This bounds the overhead added before the (orders slower) decompile step.
  const jarPath = join(root, "plain-mod.jar");
  await createJar(jarPath, {
    "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id: "plain" }),
    "com/example/Plain.class": buildClassFile({ internalName: "com/example/Plain" })
  });

  __resetZipOpenCount();
  const inventory = await detectShellJarInventory(jarPath);
  assert.equal(inventory, undefined);
  assert.equal(__getZipOpenCount(), 2);
});

test("shell detection does not read a fabric.mod.json above the metadata limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "shell-detect-oversized-"));
  const { detectShellJarInventory } = await import("../../src/source/nested-jars.ts");
  // The declared nested jar lies outside META-INF/jars, so only the
  // fabric.mod.json body could name it; that body is one byte past 1 MiB.
  const declaration = JSON.stringify({ schemaVersion: 1, id: "big", jars: [{ file: "custom/lib.jar" }] });
  const jarPath = join(root, "oversized-shell.jar");
  await createJar(jarPath, {
    "fabric.mod.json": declaration + " ".repeat(1024 * 1024 + 1 - declaration.length),
    "custom/lib.jar": await buildInnerJarBytes({ "com/example/Lib.class": buildClassFile({ internalName: "com/example/Lib" }) })
  });

  assert.equal(await detectShellJarInventory(jarPath), undefined);

  const withinLimit = join(root, "shell.jar");
  await createJar(withinLimit, {
    "fabric.mod.json": declaration,
    "custom/lib.jar": await buildInnerJarBytes({ "com/example/Lib.class": buildClassFile({ internalName: "com/example/Lib" }) })
  });
  assert.deepEqual(await detectShellJarInventory(withinLimit), ["custom/lib.jar"], "positive control");
});

async function smallMod(count = 1) {
  const root = await mkdtemp(join(tmpdir(), "small-shell-"));
  const value = join(root, "small.jar");
  const vineflowerJarPath = join(root, "vineflower.jar");
  const own = Object.fromEntries(Array.from({ length: count }, (_, i) => [
    `own/Api${i}.class`, buildClassFile({ internalName: `own/Api${i}` })
  ]));
  const nested = await buildInnerJarBytes({
    "own/Api0.class": own["own/Api0.class"]!,
    "own/Api0.java": "package own;\npublic class Api0 { int shadow; }",
    "lib/Api0.class": buildClassFile({ internalName: "lib/Api0" }),
    "lib/Api0.java": "package lib;\npublic class Api0 { int bundled; }"
  });
  await createShellJar(value, { "META-INF/jars/lib.jar": nested }, { extraEntries: own });
  const service = new SourceService(buildTestConfig(root, { vineflowerJarPath }));
  const request = { target: { kind: "jar" as const, value }, mapping: "obfuscated" as const };
  const install = () => writeFile(vineflowerJarPath, "PK");
  let failure = "";
  const runs = mockJavaRunner(async ({ args }) => {
    if (failure === "timeout") throw createError({ code: ERROR_CODES.JAVA_PROCESS_FAILED, message: "Java process timed out." });
    if (failure === "process") return { exitCode: 1, stdoutTail: "", stderrTail: "failed" };
    const directory = join(args.at(-1)!, "own");
    await mkdir(directory, { recursive: true });
    for (let i = failure === "partial" ? 1 : 0; i < count; i++) {
      await writeFile(join(directory, `Api${i}.java`), `package own;\npublic class Api${i} { int outerMarker; }`);
    }
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  }, async () => {
    if (failure === "java") throw createError({ code: ERROR_CODES.JAVA_UNAVAILABLE, message: "No Java" });
  });
  return { root, service, request, install, runs, fail: (mode: string) => { failure = mode; } };
}

test("a shell indexes its own source, prefers it to duplicates and still searches and redirects to libraries", async () => {
  const { service, request, install, runs } = await smallMod();
  await install();
  const resolved = await service.resolveArtifact(request);
  const { artifactId } = resolved;
  assert.equal(resolved.isDecompiled, false);
  assert.ok(resolved.qualityFlags.includes("shell-jar"));
  assert.deepEqual(resolved.provenance.nestedJars, ["META-INF/jars/lib.jar"]);
  const lookup = { artifactId, className: "Api0" };
  const before = await service.findClassIncludingNested(lookup);
  assert.equal(runs.calls.length, 0);
  const read = { artifactId, className: "own.Api0", mode: "full" as const };
  const own = await service.getClassSource(read);
  assert.ok(own.qualityFlags.includes("decompiled-source-signatures-unverified"));
  assert.equal((await service.getClassSource({ ...read, allowDecompile: false })).sourceText, own.sourceText);
  assert.match(own.sourceText, /outerMarker/);
  assert.equal(own.artifactId, artifactId);
  assert.equal(own.provenance?.nestedJar, undefined);
  const found = await service.findClassIncludingNested(lookup);
  assert.deepEqual(found, before);
  assert.deepEqual(found.matches.map((m) => m.qualifiedName), ["own.Api0", "lib.Api0"]);
  assert.equal(found.total, 2);
  assert.equal((await service.findClassIncludingNested({ artifactId, className: "Api0", limit: 1 })).total, 1);
  const bundled = await service.getClassSource({ artifactId, className: "lib.Api0", mode: "full" });
  assert.match(bundled.sourceText, /bundled/);
  assert.equal(bundled.provenance?.nestedJar?.shellArtifactId, artifactId);
  const search = await service.searchClassSource({ artifactId, query: "outerMarker", intent: "text" });
  assert.equal(search.hits.length, 1);
  assert.equal((await service.searchClassSource({ artifactId, query: "bundled", intent: "text" })).hits.length, 0);
  assert.equal((await service.resolveArtifact(request)).isDecompiled, true);
  assert.equal(runs.calls.length, 1);
});

for (const [failure, code] of [
  ["missing", "ERR_DECOMPILER_UNAVAILABLE"],
  ["process", "ERR_DECOMPILER_FAILED"],
  ["java", "ERR_JAVA_UNAVAILABLE"],
  ["timeout", "ERR_JAVA_PROCESS_FAILED"],
  ["declined", "ERR_DECOMPILE_DISABLED"]
] as const) {
  test(`a shell survives ${failure} decompilation and retries on a later own-class read`, async () => {
    const { service, request, install, fail, runs } = await smallMod();
    fail(failure);
    if (failure !== "missing") await install();
    const allowDecompile = failure !== "declined";
    const resolved = await service.resolveArtifact({ ...request, allowDecompile });
    const { artifactId } = resolved;
    assert.ok(resolved.qualityFlags.includes("shell-jar"));
    assert.equal(resolved.isDecompiled, false);
    assert.equal(service.indexMetaRepo.get(artifactId)?.filesCount, 0);
    const read = { artifactId, mode: "full" as const, allowDecompile };
    await assert.rejects(service.getClassSource({ ...read, className: "own.Api0" }), { code });
    await assert.rejects(service.getClassSource({ ...request, allowDecompile, className: "own.Api0" }), { code });
    assert.match((await service.getClassSource({ ...read, className: "lib.Api0" })).sourceText, /bundled/);
    await assert.rejects(service.getClassSource({ ...read, className: "absent.Other" }), { code: "ERR_CLASS_NOT_FOUND" });
    if (!allowDecompile) assert.equal(runs.calls.length, 0);
    fail("");
    if (failure === "missing") await install();
    const own = await service.getClassSource({ artifactId, className: "own.Api0", mode: "full" });
    assert.match(own.sourceText, /outerMarker/);
  });
}

test("a bundled copy never stands in for a shell's own class that the decompiler left out", async () => {
  const { service, request, install, fail, runs } = await smallMod(2);
  await install();
  fail("partial");
  const { artifactId } = await service.resolveArtifact(request);
  const read = (className: string) => service.getClassSource({ artifactId, className, mode: "full" });
  assert.match((await read("own.Api1")).sourceText, /outerMarker/);
  await assert.rejects(read("own.Api0"), { code: "ERR_CLASS_NOT_FOUND" });
  await assert.rejects(service.getClassSource({ artifactId, className: "own.Api0", allowDecompile: false }), {
    code: "ERR_CLASS_NOT_FOUND"
  });
  assert.equal(runs.calls.length, 1);
});

for (const route of ["target", "artifactId"]) {
  test(`an old empty shell index recovers once by ${route} at the eight-class ceiling`, async (t) => {
    const { root, service, request, install, runs } = await smallMod(8);
    const { resolveArtifact } = await import("../../src/source/artifact-resolver.ts");
    const { artifactId } = route === "target" ? await service.resolveArtifact(request)
      : await resolveArtifact(service, request, "members");
    const old = service.indexMetaRepo.get(artifactId)!;
    assert.equal(old.filesCount, 0);
    assert.equal(old.indexSchemaVersion, INDEX_SCHEMA_VERSION);
    await install();
    const other = join(root, "other-sources.jar");
    await createJar(other, { "plain/Other.java": "package plain;\npublic class Other {}" });
    const regular = { target: { kind: "jar" as const, value: other } };
    const regularId = (await service.resolveArtifact(regular)).artifactId;
    const rebuild = t.mock.method(service.metrics, "recordReindex");
    const read = () => service.getClassSource({
      ...(route === "target" ? request : { artifactId }), className: "own.Api7", mode: "full"
    });
    assert.match((await read()).sourceText, /outerMarker/);
    assert.equal(service.indexMetaRepo.get(artifactId)?.filesCount, 8);
    await read();
    assert.equal(runs.calls.length, 1);
    assert.equal((await service.indexArtifact({ artifactId })).reindexed, false);
    await service.resolveArtifact(regular);
    assert.equal((await service.findClassIncludingNested({ artifactId: regularId, className: "Other" })).total, 1);
    assert.equal(rebuild.mock.callCount(), 1);
  });
}

test("a shell's own indexed classes stay readable from an index of an older version without decompiling", async () => {
  const { service, request, install, runs } = await smallMod();
  await install();
  const { artifactId } = await service.resolveArtifact(request);
  const read = { ...request, className: "own.Api0", mode: "full" as const };
  const { sourceText } = await service.getClassSource(read);
  ageIndex(service, artifactId);
  const before = storedIndex(service, artifactId);
  const resolved = await service.resolveArtifact({ ...request, allowDecompile: false });
  assert.deepEqual(storedIndex(service, artifactId).files, before.files);
  assert.equal(resolved.isDecompiled, true);
  assert.ok(resolved.qualityFlags.includes("shell-jar"));
  assert.deepEqual(resolved.provenance.nestedJars, ["META-INF/jars/lib.jar"]);
  assert.equal(service.indexMetaRepo.get(artifactId)?.indexSchemaVersion, INDEX_SCHEMA_VERSION);
  assert.equal((await service.getClassSource({ ...read, allowDecompile: false })).sourceText, sourceText);
  const search = async (query: string) =>
    (await service.searchClassSource({ artifactId, query, intent: "symbol" })).hits.map((hit) => hit.symbol?.symbolName);
  assert.deepEqual(await search("Api0"), ["Api0"]);
  assert.deepEqual(await search("staleSymbol"), []);
  assert.equal(runs.calls.length, 1);
});

test("an empty shell index of an older version only gets the current version, and its own classes can be indexed later", async (t) => {
  const { service, request, install, runs } = await smallMod();
  await install();
  const { artifactId } = await service.resolveArtifact(request);
  ageIndex(service, artifactId);
  const rebuild = t.mock.method(service.metrics, "recordReindex");
  const resolved = await service.resolveArtifact({ ...request, allowDecompile: false });
  assert.equal(resolved.isDecompiled, false);
  assert.deepEqual(resolved.provenance.nestedJars, ["META-INF/jars/lib.jar"]);
  assert.equal(rebuild.mock.callCount(), 0, "the shell is not registered again");
  const meta = service.indexMetaRepo.get(artifactId)!;
  assert.deepEqual([meta.indexSchemaVersion, meta.filesCount], [INDEX_SCHEMA_VERSION, 0]);
  assert.equal(runs.calls.length, 0);
  const built = await service.indexArtifact({ artifactId });
  assert.deepEqual([built.reindexed, built.counts.files], [true, 1]);
  assert.equal(runs.calls.length, 1);
});

/** An empty shell index of an older version, and the commit by which another connection indexes the shell's own class. */
async function emptyShellAndIndexer() {
  const { service, request, install, runs } = await smallMod();
  await install();
  const { artifactId } = await service.resolveArtifact(request);
  const other = new SourceService(service.config);
  const timestamp = new Date().toISOString();
  const state = () => ({
    row: { ...other.getArtifact(artifactId), timestamp },
    files: other.filesRepo.getFileContentsByPaths(artifactId, ["own/Api0.java"]),
    symbols: [...other.symbolsRepo.iterateSymbolsForArtifact(artifactId)],
    meta: other.indexMetaRepo.get(artifactId)!
  });
  const store = ({ row, files, symbols, meta }: ReturnType<typeof state>) => other.db.transaction(() => {
    other.artifactsRepo.upsertArtifact(row);
    other.filesRepo.replaceFilesForArtifact(artifactId, files);
    other.symbolsRepo.replaceSymbolsForArtifact(artifactId, symbols);
    other.indexMetaRepo.upsert(meta);
  }, "immediate")();
  const empty = state();
  await other.getClassSource({ artifactId, className: "own.Api0", mode: "full" });
  const indexed = state();
  assert.equal(indexed.files.length, 1);
  store(empty);
  ageIndex(service, artifactId);
  assert.equal(service.getArtifact(artifactId).isDecompiled, false);
  assert.equal(runs.calls.length, 1);
  return { service, request, artifactId, runs, indexOwnClass: () => store(indexed) };
}

test("resolving an empty shell index of an older version keeps the own classes another connection indexes meanwhile", async (t) => {
  const { service, request, artifactId, runs, indexOwnClass } = await emptyShellAndIndexer();
  atNextTransaction(t, service, "after", indexOwnClass);
  await service.resolveArtifact({ ...request, allowDecompile: false });
  assert.deepEqual(storedIndex(service, artifactId).files.map((row) => row.file_path), ["own/Api0.java"]);
  assert.equal(service.getArtifact(artifactId).isDecompiled, true);
  assert.equal(runs.calls.length, 1);
});

test("a resolve that found a shell index refreshed by another connection reports the state it left", async (t) => {
  const { service, request, runs, indexOwnClass } = await emptyShellAndIndexer();
  atNextTransaction(t, service, "before", indexOwnClass);
  const resolved = await service.resolveArtifact({ ...request, allowDecompile: false });
  assert.equal(resolved.isDecompiled, true);
  assert.equal(runs.calls.length, 1);
});

test("jarjar alone never makes a shell and a classless shell never invokes Java", async () => {
  const { detectShellJarInventory } = await import("../../src/source/nested-jars.ts");
  const root = await mkdtemp(join(tmpdir(), "shell-zero-"));
  const path = join(root, "zero.jar");
  const inner = await buildInnerJarBytes({ "lib/Api.class": buildClassFile({ internalName: "lib/Api" }) });
  await createJar(path, { "META-INF/jarjar/lib.jar": inner });
  assert.equal(await detectShellJarInventory(path), undefined);
  await createShellJar(path, { "META-INF/jars/lib.jar": inner });
  const vineflowerJarPath = join(root, "vineflower.jar");
  await writeFile(vineflowerJarPath, "PK");
  let checks = 0;
  const runs = mockJavaRunner(async () => {
    throw createError({ code: ERROR_CODES.JAVA_PROCESS_FAILED, message: "test failure" });
  }, async () => { checks++; });
  const service = new SourceService(buildTestConfig(root, { vineflowerJarPath }));
  const target = { kind: "jar" as const, value: path };
  const { artifactId, isDecompiled } = await service.resolveArtifact({ target });
  assert.equal(isDecompiled, false);
  assert.equal((await service.resolveArtifact({ target, allowDecompile: false })).artifactId, artifactId);
  assert.equal((await service.findClassIncludingNested({ artifactId, className: "Api" })).total, 1);
  assert.equal(runs.calls.length, 0);
  for (const entry of ["META-INF/versions/9/module-info", "module-info", "own/package-info", "META-INF/versions/9/own/Api"]) {
    const value = join(root, entry.replaceAll("/", "-") + ".jar");
    await createShellJar(value, { "META-INF/jars/lib.jar": inner }, {
      extraEntries: { [entry + ".class"]: buildClassFile({ internalName: entry }) }
    });
    const { artifactId } = await service.resolveArtifact({ target: { ...target, value } });
    assert.equal((await service.findClassIncludingNested({ artifactId, className: entry })).total, 0);
    assert.deepEqual((await service.listArtifactFiles({ artifactId })).items, []);
    assert.equal((await service.searchClassSource({ artifactId, query: "Api" })).hits.length, 0);
    assert.equal((await service.indexArtifact({ artifactId })).reindexed, false);
    assert.equal((await service.indexArtifact({ artifactId, force: true })).counts.files, 0);
  }
  assert.equal(checks, 0);
  assert.equal(runs.calls.length, 0);
  const value = join(root, "own.jar");
  await createShellJar(value, { "META-INF/jars/lib.jar": inner }, {
    extraEntries: { "own/Api.class": buildClassFile({ internalName: "own/Api" }) }
  });
  const control = await service.resolveArtifact({ target: { ...target, value } });
  await assert.rejects(service.indexArtifact({ artifactId: control.artifactId }), { code: "ERR_JAVA_PROCESS_FAILED" });
  assert.equal(checks, 1);
  assert.equal(runs.calls.length, 1);
});

test("concurrent shell source reads share a build, and a failed forced rebuild preserves it", async () => {
  const { service, request, install, runs, fail } = await smallMod(2);
  await install();
  const { artifactId } = await service.resolveArtifact(request);
  const sources = await Promise.all(["own.Api0", "own.Api1"].map((className) =>
    service.getClassSource({ artifactId, className, mode: "full" })));
  for (const source of sources) assert.match(source.sourceText, /outerMarker/);
  assert.equal(runs.calls.length, 1);
  const good = service.indexMetaRepo.get(artifactId);
  fail("timeout");
  await assert.rejects(service.indexArtifact({ artifactId, force: true }), { code: "ERR_JAVA_PROCESS_FAILED" });
  assert.equal(runs.calls.length, 2);
  assert.deepEqual(service.indexMetaRepo.get(artifactId), good);
  assert.match((await service.getClassSource({ ...request, className: "own.Api0", mode: "full" })).sourceText, /outerMarker/);
  assert.equal(runs.calls.length, 2);
  fail("");
  const rebuilt = await service.indexArtifact({ artifactId, force: true });
  assert.equal(rebuilt.counts.files, 2);
  assert.equal(rebuilt.reason, "force");
  assert.equal(runs.calls.length, 3);
  assert.deepEqual((await readdir(service.config.cacheDir)).filter((name) => name.startsWith("shell-")), []);
});

test("an unavailable shell jar leaves its index alone, whether empty or built", async () => {
  const { service, request, install, runs } = await smallMod();
  await install();
  const { artifactId } = await service.resolveArtifact(request);
  const path = request.target.value;
  const missing = { code: "ERR_JAR_NOT_FOUND" };
  const read = () => service.getClassSource({ artifactId, className: "own.Api0", mode: "full" });
  await rename(path, path + ".away");
  assert.deepEqual((await service.listArtifactFiles({ artifactId })).items, []);
  await assert.rejects(service.findClassIncludingNested({ artifactId, className: "own.Api0" }), missing);
  await assert.rejects(read(), missing);
  await assert.rejects(service.indexArtifact({ artifactId, force: true }), missing);
  assert.equal(service.indexMetaRepo.get(artifactId)?.filesCount, 0);
  assert.equal(runs.calls.length, 0);
  await rename(path + ".away", path);
  assert.equal((await service.indexArtifact({ artifactId })).counts.files, 1);
  assert.equal(runs.calls.length, 1);
  await rename(path, path + ".away");
  await assert.rejects(service.indexArtifact({ artifactId, force: true }), missing);
  assert.match((await read()).sourceText, /outerMarker/);
  assert.equal(runs.calls.length, 1);
});

test("a shell inside a shell reads its own classes from the inner jar", async () => {
  const { service, request, install, runs } = await smallMod();
  await install();
  const outer = join(request.target.value, "..", "outer.jar");
  await createShellJar(outer, { "META-INF/jars/small.jar": await readFile(request.target.value) });
  const { artifactId } = await service.resolveArtifact({ target: { ...request.target, value: outer } });
  const read = (allowDecompile: boolean) =>
    service.getClassSource({ artifactId, className: "own.Api0", mode: "full", allowDecompile });
  await assert.rejects(read(false), { code: "ERR_DECOMPILE_DISABLED" });
  assert.equal(runs.calls.length, 0);
  const source = await read(true);
  assert.match(source.sourceText, /outerMarker/);
  assert.equal(source.provenance?.nestedJar?.entryName, "META-INF/jars/small.jar");
  assert.equal(runs.calls.length, 1);
  assert.equal((await read(false)).sourceText, source.sourceText);
});

test("source reads waiting for a shell's registration build its index once, also in a missing cache folder", async () => {
  const { buildShellIndex } = await import("../../src/source/indexer.ts");
  const { service, request, install, runs } = await smallMod(2);
  await install();
  const { artifactId } = await service.resolveArtifact(request);
  await rm(service.config.cacheDir, { recursive: true, force: true });
  const ingests = service.state.inflightArtifactIngests;
  let register!: () => void;
  ingests.set(artifactId, new Promise<void>((resolve) => { register = resolve; }).then(() => { ingests.delete(artifactId); }));
  const builds = [1, 2].map(() => buildShellIndex(service, service.getArtifact(artifactId)));
  assert.equal(runs.calls.length, 0);
  register();
  await Promise.all(builds);
  assert.equal(service.indexMetaRepo.get(artifactId)?.filesCount, 2);
  assert.equal(runs.calls.length, 1);
});
