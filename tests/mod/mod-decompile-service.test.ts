import assert from "node:assert/strict";
import { expectAppErrorCode } from "../helpers/expect-app-error.ts";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { DECOMPILE_SIGNATURE_QUALIFIER, jarArtifactIdentity } from "../../src/artifact-identity.ts";
import { ERROR_CODES } from "../../src/errors.ts";
import { createCacheRegistry } from "../../src/cache-registry.ts";
import { javaRunner } from "../../src/java-process.ts";
import { ModDecompileService } from "../../src/mod-decompile-service.ts";
import { ModSearchService } from "../../src/mod-search-service.ts";
import { SourceService } from "../../src/source-service.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

test("decompileModJar normalizes jarPath before decompile pipeline", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-decompile-normalize-"));
  const jarPath = join(root, "demo.jar");
  const symlinkPath = join(root, "demo-link.jar");
  await createJar(jarPath, {
    "com/example/Demo.class": Buffer.alloc(4)
  });
  await symlink(jarPath, symlinkPath);

  const outputDir = join(root, "decompiled");
  await mkdir(outputDir, { recursive: true });

  const service = new ModDecompileService(buildTestConfig(root));
  const calls: string[] = [];
  (
    service as unknown as {
      ensureDecompiled: (
        jarPath: string,
        warnings: string[]
      ) => Promise<{
        outputDir: string;
        files: string[];
        analysis: {
          loader: "fabric" | "quilt" | "forge" | "neoforge" | "unknown";
          modId?: string;
          classCount: number;
        };
      }>;
    }
  ).ensureDecompiled = async (normalizedJarPath: string) => {
    calls.push(normalizedJarPath);
    return {
      outputDir,
      files: ["com/example/Demo.java"],
      analysis: {
        loader: "fabric",
        modId: "demo-mod",
        classCount: 1
      }
    };
  };

  const result = await service.decompileModJar({ jarPath: symlinkPath });
  assert.equal(result.modId, "demo-mod");
  assert.equal(result.fileCount, 1);
  assert.deepEqual(calls, [realpathSync(jarPath)]);
});

test("getModClassSource normalizes jarPath before class lookup", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-source-normalize-"));
  const jarPath = join(root, "demo.jar");
  const symlinkPath = join(root, "demo-link.jar");
  await createJar(jarPath, {
    "com/example/Demo.class": Buffer.alloc(4)
  });
  await symlink(jarPath, symlinkPath);

  const outputDir = join(root, "decompiled");
  const sourceFilePath = join(outputDir, "com/example/Demo.java");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await writeFile(
    sourceFilePath,
    [
      "package com.example;",
      "public class Demo {}"
    ].join("\n"),
    "utf8"
  );

  const service = new ModDecompileService(buildTestConfig(root));
  const calls: string[] = [];
  (
    service as unknown as {
      ensureDecompiled: (
        jarPath: string,
        warnings: string[]
      ) => Promise<{
        outputDir: string;
        files: string[];
        analysis: {
          loader: "fabric" | "quilt" | "forge" | "neoforge" | "unknown";
          modId?: string;
          classCount: number;
        };
      }>;
    }
  ).ensureDecompiled = async (normalizedJarPath: string) => {
    calls.push(normalizedJarPath);
    return {
      outputDir,
      files: ["com/example/Demo.java"],
      analysis: {
        loader: "fabric",
        modId: "demo-mod",
        classCount: 1
      }
    };
  };

  const result = await service.getModClassSource({
    jarPath: symlinkPath,
    className: "com.example.Demo"
  });

  assert.equal(result.className, "com.example.Demo");
  assert.match(result.content, /class Demo/);
  assert.deepEqual(calls, [realpathSync(jarPath)]);
});

test("decompileModJar can omit the class list for compact responses", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-decompile-compact-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, {
    "com/example/Demo.class": Buffer.alloc(4)
  });

  const outputDir = join(root, "decompiled");
  await mkdir(outputDir, { recursive: true });

  const service = new ModDecompileService(buildTestConfig(root));
  (
    service as unknown as {
      ensureDecompiled: (
        jarPath: string,
        warnings: string[]
      ) => Promise<{
        outputDir: string;
        files: string[];
        analysis: {
          loader: "fabric" | "quilt" | "forge" | "neoforge" | "unknown";
          modId?: string;
          classCount: number;
        };
      }>;
    }
  ).ensureDecompiled = async () => ({
    outputDir,
    files: ["com/example/Demo.java", "com/example/Other.java"],
    analysis: {
      loader: "fabric",
      modId: "demo-mod",
      classCount: 2
    }
  });

  const result = await service.decompileModJar({
    jarPath,
    includeFiles: false
  } as never) as unknown as {
    files?: string[];
    filesOmitted?: boolean;
    returnedFileCount?: number;
    fileCount: number;
  };

  assert.equal(result.fileCount, 2);
  assert.equal(result.returnedFileCount, 0);
  assert.equal(result.filesOmitted, true);
  assert.equal(result.files, undefined);
});

test("decompileModJar supports maxFiles for compact class listings", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-decompile-maxfiles-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, {
    "com/example/Demo.class": Buffer.alloc(4)
  });

  const outputDir = join(root, "decompiled");
  await mkdir(outputDir, { recursive: true });

  const service = new ModDecompileService(buildTestConfig(root));
  (
    service as unknown as {
      ensureDecompiled: (
        jarPath: string,
        warnings: string[]
      ) => Promise<{
        outputDir: string;
        files: string[];
        analysis: {
          loader: "fabric" | "quilt" | "forge" | "neoforge" | "unknown";
          modId?: string;
          classCount: number;
        };
      }>;
    }
  ).ensureDecompiled = async () => ({
    outputDir,
    files: ["com/example/A.java", "com/example/B.java", "com/example/C.java"],
    analysis: {
      loader: "fabric",
      modId: "demo-mod",
      classCount: 3
    }
  });

  const result = await service.decompileModJar({
    jarPath,
    maxFiles: 1
  } as never) as unknown as {
    files?: string[];
    filesTruncated?: boolean;
    returnedFileCount?: number;
    fileCount: number;
  };

  assert.equal(result.fileCount, 3);
  assert.equal(result.returnedFileCount, 1);
  assert.equal(result.filesTruncated, true);
  assert.deepEqual(result.files, ["com.example.A"]);
});

// ---------------------------------------------------------------------------
// getModClassSource truncation params
// ---------------------------------------------------------------------------
function buildMockService(
  root: string,
  outputDir: string,
  files: string[],
  modId = "test-mod"
): ModDecompileService {
  const service = new ModDecompileService(buildTestConfig(root));
  (
    service as unknown as {
      ensureDecompiled: (
        jarPath: string,
        warnings: string[]
      ) => Promise<{
        outputDir: string;
        files: string[];
        analysis: {
          loader: "fabric" | "quilt" | "forge" | "neoforge" | "unknown";
          modId?: string;
          classCount: number;
        };
      }>;
    }
  ).ensureDecompiled = async () => ({
    outputDir,
    files,
    analysis: { loader: "fabric" as const, modId, classCount: files.length }
  });
  return service;
}

test("getModClassSource maxLines truncates output", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-f04-maxlines-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, { "com/example/Demo.class": Buffer.alloc(4) });

  const outputDir = join(root, "decompiled");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
  await writeFile(join(outputDir, "com/example/Demo.java"), lines.join("\n"), "utf8");

  const service = buildMockService(root, outputDir, ["com/example/Demo.java"]);
  const result = await service.getModClassSource({
    jarPath,
    className: "com.example.Demo",
    maxLines: 10
  });

  assert.equal(result.totalLines, 100);
  assert.equal(result.content.split("\n").length, 10);
  assert.equal(result.truncated, true);
});

test("getModClassSource maxChars truncates output", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-f04-maxchars-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, { "com/example/Demo.class": Buffer.alloc(4) });

  const outputDir = join(root, "decompiled");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  const content = "x".repeat(500);
  await writeFile(join(outputDir, "com/example/Demo.java"), content, "utf8");

  const service = buildMockService(root, outputDir, ["com/example/Demo.java"]);
  const result = await service.getModClassSource({
    jarPath,
    className: "com.example.Demo",
    maxChars: 100
  });

  assert.ok(result.content.length <= 100);
  assert.equal(result.charsTruncated, true);
  assert.equal(result.truncated, true);
});

test("getModClassSource outputFile writes to file and returns placeholder", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-f04-outfile-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, { "com/example/Demo.class": Buffer.alloc(4) });

  const outputDir = join(root, "decompiled");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await writeFile(join(outputDir, "com/example/Demo.java"), "package com.example;\npublic class Demo {}", "utf8");

  const service = buildMockService(root, outputDir, ["com/example/Demo.java"]);
  const outPath = join(root, "output.java");
  const result = await service.getModClassSource({
    jarPath,
    className: "com.example.Demo",
    outputFile: outPath
  });

  assert.ok(result.content.includes("[Written to"));
  assert.equal(result.outputFilePath, outPath);
  const { readFileSync } = await import("node:fs");
  const written = readFileSync(outPath, "utf8");
  assert.ok(written.includes("class Demo"));
});

test("getModClassSource outputFile creates missing parent directories before writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-outfile-mkdir-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, { "com/example/Demo.class": Buffer.alloc(4) });

  const outputDir = join(root, "decompiled");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await writeFile(join(outputDir, "com/example/Demo.java"), "package com.example;\npublic class Demo {}", "utf8");

  const service = buildMockService(root, outputDir, ["com/example/Demo.java"]);
  const outPath = join(root, "not", "yet", "there", "output.java");
  const result = await service.getModClassSource({
    jarPath,
    className: "com.example.Demo",
    outputFile: outPath
  });

  assert.equal(result.outputFilePath, outPath);
  assert.ok((await readFile(outPath, "utf8")).includes("class Demo"));
});

test("getModClassSource outputFile honors maxLines truncation", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-f04-outfile-maxlines-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, { "com/example/Demo.class": Buffer.alloc(4) });

  const outputDir = join(root, "decompiled");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  await writeFile(join(outputDir, "com/example/Demo.java"), lines.join("\n"), "utf8");

  const service = buildMockService(root, outputDir, ["com/example/Demo.java"]);
  const outPath = join(root, "output.java");
  const result = await service.getModClassSource({
    jarPath,
    className: "com.example.Demo",
    maxLines: 5,
    outputFile: outPath
  });

  const { readFileSync } = await import("node:fs");
  const written = readFileSync(outPath, "utf8");
  assert.equal(written.split("\n").length, 5);
  assert.equal(result.truncated, true);
});

test("getModClassSource with no truncation params returns full content", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-f04-full-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, { "com/example/Demo.class": Buffer.alloc(4) });

  const outputDir = join(root, "decompiled");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
  await writeFile(join(outputDir, "com/example/Demo.java"), lines.join("\n"), "utf8");

  const service = buildMockService(root, outputDir, ["com/example/Demo.java"]);
  const result = await service.getModClassSource({
    jarPath,
    className: "com.example.Demo"
  });

  assert.equal(result.totalLines, 50);
  assert.equal(result.content.split("\n").length, 50);
  assert.equal(result.truncated, undefined);
  assert.equal(result.charsTruncated, undefined);
});

// ---------------------------------------------------------------------------
// getModClassSource validation / lookup failures
// ---------------------------------------------------------------------------

test("getModClassSource throws CLASS_NOT_FOUND when the class is absent from decompiled output", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-class-not-found-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, { "com/example/Demo.class": Buffer.alloc(4) });
  const outputDir = join(root, "decompiled");
  await mkdir(outputDir, { recursive: true });

  const service = buildMockService(root, outputDir, ["com/example/Demo.java"]);
  await assert.rejects(
    () => service.getModClassSource({ jarPath, className: "com.example.Missing" }),
    (error: unknown) => {
      const appError = error as { code?: string; details?: { availableCount?: number } };
      assert.equal(appError.code, ERROR_CODES.CLASS_NOT_FOUND);
      assert.equal(appError.details?.availableCount, 1);
      return true;
    }
  );
});

test("getModClassSource rejects an empty className with INVALID_INPUT", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-empty-class-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, { "com/example/Demo.class": Buffer.alloc(4) });
  const outputDir = join(root, "decompiled");
  await mkdir(outputDir, { recursive: true });

  const service = buildMockService(root, outputDir, ["com/example/Demo.java"]);
  await assert.rejects(
    () => service.getModClassSource({ jarPath, className: "   " }),
    expectAppErrorCode(ERROR_CODES.INVALID_INPUT)
  );
});

// ---------------------------------------------------------------------------
// Real decompileAndCache: in-flight dedup + size>8 eviction
//
// These drive the real ensureDecompiled/decompileAndCache pipeline (no
// ensureDecompiled stub). The Vineflower decompile cache is pre-seeded so
// decompileBinaryJar short-circuits on its completion-marker cache hit instead
// of spawning Java, while the service-level LRU/in-flight logic runs for real.
// ---------------------------------------------------------------------------

async function createFabricBinaryJar(jarPath: string, modId: string): Promise<void> {
  await createJar(jarPath, {
    "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id: modId, version: "1.0.0" }),
    "com/example/Demo.class": Buffer.alloc(4)
  });
}

for (const order of ["source first", "mod first", "concurrent", "listing first"] as const) {
  test(`source and mod searches share one decompilation of an unchanged local binary (${order})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "shared-decompile-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const jarPath = join(root, "demo.jar");
    const vineflowerJarPath = join(root, "vineflower.jar");
    await createFabricBinaryJar(jarPath, "shared-mod");
    await writeFile(vineflowerJarPath, "vineflower fixture");
    const config = buildTestConfig(root, { vineflowerJarPath });
    const source = new SourceService(config);
    const mod = new ModSearchService(new ModDecompileService(config));
    t.mock.method(javaRunner, "assertAvailable", async () => undefined);
    const generate = t.mock.method(javaRunner, "run", async ({ args }) => {
      const output = join(args.at(-1)!, "com/example");
      await mkdir(output, { recursive: true });
      await writeFile(join(output, "Demo.java"), "package com.example;\npublic class Demo {\n  int token;\n}");
      return { exitCode: 0, stdoutTail: "", stderrTail: "" };
    });
    const searchSource = async () => {
      const { artifactId } = await source.resolveArtifact({ target: { kind: "jar", value: jarPath }, mapping: "obfuscated" });
      const result = await source.searchClassSource({ artifactId, query: "token", intent: "text" });
      assert.deepEqual(result.hits.map((hit) => hit.filePath), ["com/example/Demo.java"]);
    };
    const searchMod = async () => {
      const result = await mod.searchModSource({ jarPath, query: "to.en", searchType: "content" });
      assert.deepEqual(result.hits.map((hit) => hit.file), ["com/example/Demo.java"]);
    };
    if (order === "listing first") {
      const listed = await source.resolveArtifact({ target: { kind: "jar", value: jarPath }, mapping: "obfuscated" }, "jar-entries");
      assert.ok(listed.qualityFlags.includes("source-index-deferred"));
      assert.equal(generate.mock.callCount(), 0);
      await searchSource();
      await searchMod();
      assert.equal(generate.mock.calls[0]?.arguments[0]?.args.at(-2), listed.binaryJarPath);
    } else if (order === "concurrent") {
      await Promise.all([searchSource(), searchMod()]);
    } else {
      await (order === "source first" ? searchSource() : searchMod());
      await utimes(jarPath, 1700000000, 1700000000);
      await (order === "source first" ? searchMod() : searchSource());
    }
    assert.equal(generate.mock.callCount(), 1);
  });
}

/**
 * Replicates the source indexer's choice of decompileOutputDir() so the on-disk
 * Vineflower cache can be pre-populated for a given jar, and returns the
 * service-level cache key so eviction can be asserted directly.
 */
async function seedDecompileCache(
  cacheDir: string,
  jarRealPath: string
): Promise<{ serviceCacheKey: string; outputDir: string }> {
  const { artifactId: serviceCacheKey } = await jarArtifactIdentity(jarRealPath, {
    signatureQualifier: DECOMPILE_SIGNATURE_QUALIFIER
  });
  const digest = createHash("sha256").update(jarRealPath).update(serviceCacheKey).digest("hex");
  const outputDir = join(cacheDir, "decompiled", digest);
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await writeFile(
    join(outputDir, "com/example/Demo.java"),
    "package com.example;\npublic class Demo {}",
    "utf8"
  );
  await writeFile(join(outputDir, ".decompile-complete"), "default", "utf8");
  return { serviceCacheKey, outputDir };
}

for (const repairFrom of ["the same service", "another service"] as const) {
  test(`decompileModJar refreshes a partially deleted output repaired by ${repairFrom}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "mod-decompile-delete-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const jarPath = join(root, "demo.jar");
    await createFabricBinaryJar(jarPath, "cache-delete-mod");
    const vineflowerJarPath = join(root, "vineflower.jar");
    await writeFile(vineflowerJarPath, "vineflower fixture");
    const config = buildTestConfig(root, { vineflowerJarPath });
    const { outputDir } = await seedDecompileCache(config.cacheDir, realpathSync(jarPath));
    await writeFile(join(outputDir, "com/example/Old.java"), "package com.example; class Old {}");

    t.mock.method(javaRunner, "assertAvailable", async () => undefined);
    const generate = t.mock.method(javaRunner, "run", async ({ args }) => {
      const packageDir = join(args.at(-1)!, "com/example");
      await mkdir(packageDir, { recursive: true });
      await writeFile(join(packageDir, "Demo.java"), "package com.example; class Demo { int regenerated; }");
      await writeFile(join(packageDir, "New.java"), "package com.example; class New {}");
      return { exitCode: 0, stdoutTail: "", stderrTail: "" };
    });
    const service = new ModDecompileService(config);
    assert.deepEqual((await service.decompileModJar({ jarPath })).files, ["com.example.Demo", "com.example.Old"]);

    const registry = createCacheRegistry(config);
    const selection = {
      cacheKinds: ["decompiled-source" as const],
      selector: { entryId: join(basename(outputDir), "com/example/Demo.java") }
    };
    const preview = await registry.deleteEntries({ ...selection, executionMode: "preview" });
    assert.equal(preview.deletedEntries, 1);
    assert.equal((await service.decompileModJar({ jarPath })).fileCount, 2);
    assert.equal(generate.mock.callCount(), 0);
    const applied = await registry.deleteEntries({ ...selection, executionMode: "apply" });
    assert.equal(applied.deletedEntries, 1);

    const repairService = repairFrom === "the same service" ? service : new ModDecompileService(config);
    const [source, listing] = await Promise.all([
      repairService.getModClassSource({ jarPath, className: "com.example.Demo" }),
      repairService.decompileModJar({ jarPath })
    ]);
    assert.match(source.content, /int regenerated/);
    assert.deepEqual(listing.files, ["com.example.Demo", "com.example.New"]);
    assert.deepEqual((await service.decompileModJar({ jarPath })).files, listing.files);
    assert.equal(generate.mock.callCount(), 1);
  });
}

test("decompileModJar refreshes memory and disk results when a replacement preserves size and mtime", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mod-decompile-replace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jarPath = join(root, "demo.jar");
  const replacement = join(root, "replacement.jar");
  const config = buildTestConfig(root, { vineflowerJarPath: join(root, "vineflower.jar") });
  const service = new ModDecompileService(config);
  const install = async (id: string) => {
    await createFabricBinaryJar(replacement, id);
    await utimes(replacement, 1700000000, 1700000000);
    await rename(replacement, jarPath);
    await seedDecompileCache(config.cacheDir, realpathSync(jarPath));
  };
  await install("first");
  const old = await service.decompileModJar({ jarPath });
  assert.equal(old.modId, "first");
  await install("other");
  const current = await service.decompileModJar({ jarPath });
  assert.equal(current.modId, "other");
  assert.notEqual(current.outputDir, old.outputDir);
});

test("decompileModJar dedups concurrent requests for the same jar via the in-flight map", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-decompile-inflight-"));
  const jarPath = join(root, "demo.jar");
  await createFabricBinaryJar(jarPath, "inflight-mod");
  const jarRealPath = realpathSync(jarPath);

  const config = buildTestConfig(root, { vineflowerJarPath: join(root, "vineflower.jar") });
  await seedDecompileCache(config.cacheDir, jarRealPath);

  const service = new ModDecompileService(config);
  const realDecompileAndCache = (
    service as unknown as { decompileAndCache: (...args: unknown[]) => Promise<unknown> }
  ).decompileAndCache.bind(service);
  let decompileAndCacheCalls = 0;
  (service as unknown as { decompileAndCache: (...args: unknown[]) => Promise<unknown> }).decompileAndCache =
    (...args: unknown[]) => {
      decompileAndCacheCalls += 1;
      return realDecompileAndCache(...args);
    };

  const [first, second] = await Promise.all([
    service.decompileModJar({ jarPath }),
    service.decompileModJar({ jarPath })
  ]);

  assert.equal(decompileAndCacheCalls, 1, "two concurrent requests must share a single decompile");
  assert.equal(first.fileCount, 1);
  assert.equal(second.fileCount, 1);
  assert.equal(first.modId, "inflight-mod");
  assert.equal(second.modId, "inflight-mod");
});

test("ModDecompileService keeps a recently read JAR when evicting its ninth cached entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-decompile-evict-"));
  const config = buildTestConfig(root, { vineflowerJarPath: join(root, "vineflower.jar") });
  const service = new ModDecompileService(config);

  const cacheKeys: string[] = [];
  for (let index = 0; index < 9; index += 1) {
    if (index === 8) await service.decompileModJar({ jarPath: join(root, "mod-0.jar") });
    const jarPath = join(root, `mod-${index}.jar`);
    await createFabricBinaryJar(jarPath, `evict-mod-${index}`);
    const jarRealPath = realpathSync(jarPath);
    const { serviceCacheKey } = await seedDecompileCache(config.cacheDir, jarRealPath);
    cacheKeys.push(serviceCacheKey);
    await service.decompileModJar({ jarPath });
  }

  const decompileCache = (service as unknown as { decompileCache: Map<string, unknown> }).decompileCache;
  assert.equal(decompileCache.size, 8, "the LRU must stay capped at 8 resident jars");
  assert.equal(decompileCache.has(cacheKeys[0]!), true, "the recently read jar must stay resident");
  assert.equal(decompileCache.has(cacheKeys[1]!), false, "the least recently read jar must be evicted");
  assert.equal(decompileCache.has(cacheKeys.at(-1)!), true, "the most recent jar must stay resident");
});
