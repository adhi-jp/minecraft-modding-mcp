import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { ERROR_CODES, isAppError } from "../../src/errors.ts";
import {
  buildBinaryRemapTempPath,
  ingestIfNeeded,
  INDEX_SCHEMA_VERSION,
  isUsableJarFile,
  maybeRemapBinaryForMojang,
  resolveIndexRebuildReason,
  runBinaryRemapWithDeps,
  type BinaryRemapDeps
} from "../../src/source/indexer.ts";
import type { ArtifactIndexMetaRow } from "../../src/storage/index-meta-repo.ts";
import { binarySnapshotPath, DEFERRED_SOURCE_INDEX } from "../../src/source/binary-snapshot.ts";
import { SourceServiceState } from "../../src/source/state.ts";
import type { SourceService } from "../../src/source-service.ts";
import type { ResolvedSourceArtifact } from "../../src/types.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { mockJavaRunner } from "../helpers/java-runner-mock.ts";
import { ageIndex, atNextTransaction, storedIndex } from "../helpers/seed-artifact.ts";
import { withTempDir } from "../helpers/temp-dir.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

function createMinimalSourceService(cacheDir: string): SourceService {
  return {
    config: {
      cacheDir,
      remapTimeoutMs: 10_000,
      remapMaxMemoryMb: 512
    },
    state: new SourceServiceState(),
    metrics: {
      recordDuration() {},
      setCacheEntries() {},
      setCacheTotalContentBytes() {},
      setCacheArtifactByteAccountingRef() {}
    }
  } as unknown as SourceService;
}

function createFakeRemapDeps(
  remapJar: BinaryRemapDeps["remapJar"]
): BinaryRemapDeps {
  return {
    resolveTinyRemapperJar: async () => "/tmp/tiny-remapper.jar",
    resolveMojangTinyFile: async () => ({ path: "/tmp/mojang.tiny", warnings: [] }),
    remapJar,
    now: () => 1234567890,
    randomSuffix: () => "abcdef"
  };
}

test("ingestIfNeeded shares an in-flight rebuild for the same artifact", async () => {
  await withTempDir("source-ingest-inflight-", async (root) => {
    const sourceJarPath = join(root, "example-sources.jar");
    await createJar(sourceJarPath, {
      "com/example/A.java": [
        "package com.example;",
        "public class A {",
        "  public void tick() {}",
        "}"
      ].join("\n")
    });

    const storedFiles: unknown[] = [];
    const storedMeta = new Map<string, unknown>();
    let rebuildWrites = 0;

    const service = {
      config: {
        cacheDir: root,
        maxArtifacts: 100,
        maxCacheBytes: Number.MAX_SAFE_INTEGER,
        maxContentBytes: 1_000_000
      },
      state: new SourceServiceState(),
      db: {
        transaction(fn: () => void) {
          return fn;
        }
      },
      artifactsRepo: {
        getArtifact() {
          return undefined;
        },
        upsertArtifact() {
          rebuildWrites += 1;
        },
        touchArtifact() {},
        setAlias() {},
        deleteArtifact() {},
        countArtifacts() {
          return 0;
        },
        totalContentBytes() {
          return 0;
        },
        listArtifactsByLruWithContentBytes() {
          return [];
        }
      },
      filesRepo: {
        listFiles() {
          return { items: storedFiles.slice(0, 1) };
        },
        clearFilesForArtifact() {
          storedFiles.length = 0;
        },
        insertFilesForArtifact(_artifactId: string, files: unknown[]) {
          storedFiles.push(...files);
        }
      },
      symbolsRepo: {
        clearSymbolsForArtifact() {},
        insertSymbolsForArtifact() {}
      },
      indexMetaRepo: {
        get(artifactId: string) {
          return storedMeta.get(artifactId);
        },
        upsert(meta: { artifactId: string }) {
          storedMeta.set(meta.artifactId, meta);
        }
      },
      metrics: {
        recordArtifactCacheHit() {},
        recordArtifactCacheMiss() {},
        recordReindex() {},
        recordReindexSkip() {},
        recordCacheEviction() {},
        setCacheEntries() {},
        setCacheTotalContentBytes() {},
        setCacheArtifactByteAccountingRef() {}
      }
    } as unknown as SourceService;

    const artifact: ResolvedSourceArtifact = {
      artifactId: "artifact-inflight",
      artifactSignature: "sig-inflight",
      origin: "local-jar",
      sourceJarPath,
      requestedMapping: "mojang",
      mappingApplied: "mojang",
      qualityFlags: [],
      isDecompiled: false,
      resolvedAt: new Date().toISOString()
    };

    await Promise.all([
      ingestIfNeeded(service, artifact),
      ingestIfNeeded(service, artifact)
    ]);

    assert.equal(rebuildWrites, 1);
  });
});

test("binary remap temp output paths keep a jar suffix without the legacy jar.tmp shape", () => {
  const tempPath = buildBinaryRemapTempPath("/cache/remapped/alpha.jar", {
    pid: 42,
    now: 1234567890,
    randomSuffix: "abcdef"
  });

  assert.equal(tempPath, "/cache/remapped/alpha.tmp.42.1234567890.abcdef.jar");
  assert.equal(tempPath.endsWith(".jar"), true);
  assert.equal(tempPath.includes(".jar.tmp."), false);
});

test("runBinaryRemapWithDeps rejects directory temp output and removes it recursively", async () => {
  await withTempDir("source-remap-temp-dir-", async (root) => {
    const service = createMinimalSourceService(root);
    const inputJar = join(root, "client.jar");
    const remappedDir = join(root, "remapped");
    const remappedJarPath = join(remappedDir, "artifact.jar");
    await writeFile(inputJar, "input");

    let observedTempPath = "";
    const deps = createFakeRemapDeps(async (_tinyRemapperJarPath, options) => {
      observedTempPath = options.outputJar;
      await mkdir(join(options.outputJar, "nested"), { recursive: true });
      await writeFile(join(options.outputJar, "nested", "leftover.txt"), "not a jar");
      return { outputJar: options.outputJar, durationMs: 1 };
    });

    await assert.rejects(
      () =>
        runBinaryRemapWithDeps(service, {
          version: "1.21.10",
          inputJar,
          remappedDir,
          remappedJarPath
        }, deps),
      (error) => isAppError(error) && error.code === ERROR_CODES.REMAP_FAILED
    );

    assert.equal(observedTempPath, join(remappedDir, `artifact.tmp.${process.pid}.1234567890.abcdef.jar`));
    assert.equal(existsSync(observedTempPath), false);
    assert.equal(existsSync(remappedJarPath), false);
  });
});

test("runBinaryRemapWithDeps maps final-path rename races to ERR_REMAP_FAILED and cleans temp", async () => {
  await withTempDir("source-remap-final-race-", async (root) => {
    const service = createMinimalSourceService(root);
    const inputJar = join(root, "client.jar");
    const remappedDir = join(root, "remapped");
    const remappedJarPath = join(remappedDir, "artifact.jar");
    await writeFile(inputJar, "input");

    let observedTempPath = "";
    const deps = createFakeRemapDeps(async (_tinyRemapperJarPath, options) => {
      observedTempPath = options.outputJar;
      await createJar(options.outputJar, {
        "net/minecraft/client/Main.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
      });
      await mkdir(join(remappedJarPath, "nested"), { recursive: true });
      await writeFile(join(remappedJarPath, "nested", "poison.txt"), "late final directory");
      return { outputJar: options.outputJar, durationMs: 1 };
    });

    await assert.rejects(
      () =>
        runBinaryRemapWithDeps(service, {
          version: "1.21.10",
          inputJar,
          remappedDir,
          remappedJarPath
        }, deps),
      (error) => isAppError(error) && error.code === ERROR_CODES.REMAP_FAILED
    );

    assert.equal(existsSync(observedTempPath), false);
  });
});

test("maybeRemapBinaryForMojang removes a corrupt final directory before shared remap retry", async () => {
  await withTempDir("source-remap-final-dir-", async (root) => {
    const service = createMinimalSourceService(root);
    const inputJar = join(root, "client.jar");
    const remappedDir = join(root, "remapped");
    const remappedJarPath = join(remappedDir, "artifact.jar");
    await writeFile(inputJar, "input");
    await mkdir(join(remappedJarPath, "nested"), { recursive: true });
    await writeFile(join(remappedJarPath, "nested", "poison.txt"), "directory cache poison");

    const deps = createFakeRemapDeps(async (_tinyRemapperJarPath, options) => {
      await createJar(options.outputJar, {
        "net/minecraft/client/Main.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
      });
      return { outputJar: options.outputJar, durationMs: 1 };
    });

    const resolved: ResolvedSourceArtifact = {
      artifactId: "artifact",
      artifactSignature: "sig-artifact",
      origin: "local-jar",
      binaryJarPath: inputJar,
      version: "1.21.10",
      requestedMapping: "mojang",
      mappingApplied: "mojang",
      provenance: {
        transformChain: ["binary-remap:obf->mojang"]
      },
      qualityFlags: ["binary-remapped"],
      isDecompiled: true,
      resolvedAt: new Date().toISOString()
    };

    const outputPath = await maybeRemapBinaryForMojang(service, resolved, deps);

    assert.equal(outputPath, remappedJarPath);
    assert.equal((await stat(remappedJarPath)).isFile(), true);
    assert.deepEqual([...((await readFile(remappedJarPath)).subarray(0, 4))], [0x50, 0x4b, 0x03, 0x04]);
    assert.equal(service.state.remappedJarBytes.get("artifact"), (await stat(remappedJarPath)).size);
  });
});

test("maybeRemapBinaryForMojang re-resolves the client jar when binaryJarPath is the missing remap output", async () => {
  await withTempDir("source-remap-self-input-", async (root) => {
    const service = createMinimalSourceService(root);
    const remappedDir = join(root, "remapped");
    const remappedJarPath = join(remappedDir, "artifact.jar");
    const clientJar = join(root, "client.jar");
    await writeFile(clientJar, "obfuscated client");

    let resolveVersionJarCalls = 0;
    (service as unknown as { versionService: unknown }).versionService = {
      async resolveVersionJar(version: string) {
        resolveVersionJarCalls += 1;
        assert.equal(version, "1.21.10");
        return { version, jarPath: clientJar, source: "downloaded", clientJarUrl: "cache:test" };
      }
    };

    const inputJars: string[] = [];
    const deps = createFakeRemapDeps(async (_tinyRemapperJarPath, options) => {
      inputJars.push(options.inputJar);
      await createJar(options.outputJar, {
        "net/minecraft/client/Main.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
      });
      return { outputJar: options.outputJar, durationMs: 1 };
    });

    const resolved: ResolvedSourceArtifact = {
      artifactId: "artifact",
      artifactSignature: "sig-artifact",
      origin: "local-jar",
      binaryJarPath: remappedJarPath,
      version: "1.21.10",
      requestedMapping: "mojang",
      mappingApplied: "mojang",
      provenance: {
        transformChain: ["binary-remap:obf->mojang"]
      },
      qualityFlags: ["binary-remapped"],
      isDecompiled: true,
      resolvedAt: new Date().toISOString()
    };

    const outputPath = await maybeRemapBinaryForMojang(service, resolved, deps);

    assert.equal(outputPath, remappedJarPath);
    assert.equal(resolveVersionJarCalls, 1);
    assert.deepEqual(inputJars, [clientJar]);
    assert.equal((await stat(remappedJarPath)).isFile(), true);
  });
});

function metaRow(overrides: Partial<ArtifactIndexMetaRow> = {}): ArtifactIndexMetaRow {
  return {
    artifactId: "artifact",
    artifactSignature: "sig-current",
    indexSchemaVersion: INDEX_SCHEMA_VERSION,
    filesCount: 1,
    symbolsCount: 1,
    ftsRowsCount: 1,
    indexedAt: "2026-01-01T00:00:00.000Z",
    indexDurationMs: 1,
    ...overrides
  };
}

test("resolveIndexRebuildReason classifies each rebuild branch", () => {
  // force wins even when the meta is otherwise current.
  assert.equal(
    resolveIndexRebuildReason({
      force: true,
      expectedSignature: "sig-current",
      hasFiles: true,
      meta: metaRow()
    }),
    "force"
  );

  // No indexed files => missing_meta, regardless of a present meta row.
  assert.equal(
    resolveIndexRebuildReason({
      force: false,
      expectedSignature: "sig-current",
      hasFiles: false,
      meta: metaRow()
    }),
    "missing_meta"
  );
  // Absent meta row => missing_meta even when files exist.
  assert.equal(
    resolveIndexRebuildReason({
      force: false,
      expectedSignature: "sig-current",
      hasFiles: true,
      meta: undefined
    }),
    "missing_meta"
  );

  // Stored schema version differs from the current one => schema_mismatch.
  assert.equal(
    resolveIndexRebuildReason({
      force: false,
      expectedSignature: "sig-current",
      hasFiles: true,
      meta: metaRow({ indexSchemaVersion: 3 })
    }),
    "schema_mismatch"
  );
  assert.equal(
    resolveIndexRebuildReason({
      force: false,
      expectedSignature: "sig-current",
      hasFiles: true,
      meta: metaRow({ indexSchemaVersion: INDEX_SCHEMA_VERSION + 1 })
    }),
    "schema_mismatch"
  );

  // Stored signature differs from the expected one => signature_mismatch.
  assert.equal(
    resolveIndexRebuildReason({
      force: false,
      expectedSignature: "sig-current",
      hasFiles: true,
      meta: metaRow({ artifactSignature: "sig-stale" })
    }),
    "signature_mismatch"
  );

  // Files present, schema and signature match => already_current.
  assert.equal(
    resolveIndexRebuildReason({
      force: false,
      expectedSignature: "sig-current",
      hasFiles: true,
      meta: metaRow()
    }),
    "already_current"
  );
});

test("an index stored at schema version 2 without annotation types is rebuilt by the next target-based resolve", async () => {
  await withTempDir("source-index-schema-rebuild-", async (root) => {
    const { SourceService: Service } = await import("../../src/source-service.ts");
    const binaryJarPath = join(root, "annotations.jar");
    await createJar(binaryJarPath, {
      "a/b/GameTest.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
    });
    await createJar(join(root, "annotations-sources.jar"), {
      "a/b/GameTest.java": [
        "package a.b;", //                    1
        "public @interface GameTest {", //    2
        "  int maxTicks() default 100;", //   3
        "  String name();", //                4
        "}" //                                5
      ].join("\n")
    });

    const service = new Service(buildTestConfig(root));
    const target = { kind: "jar", value: binaryJarPath } as const;
    const { artifactId } = await service.resolveArtifact({ target, mapping: "obfuscated" });

    // The state a cache written before annotation types were indexed is in: version 2 in
    // the index metadata and only the element without a default value as a stored row.
    const meta = service.indexMetaRepo.get(artifactId);
    assert.ok(meta, "the first resolve must store index metadata");
    service.symbolsRepo.replaceSymbolsForArtifact(artifactId, [
      { filePath: "a/b/GameTest.java", symbolKind: "method", symbolName: "name", qualifiedName: "a.b.GameTest", line: 4 }
    ]);
    service.indexMetaRepo.upsert({ ...meta, indexSchemaVersion: 2, symbolsCount: 1 });
    assert.equal(service.findClass({ className: "GameTest", artifactId }).total, 0);

    await service.resolveArtifact({ target, mapping: "obfuscated" });

    assert.equal(service.indexMetaRepo.get(artifactId)?.indexSchemaVersion, INDEX_SCHEMA_VERSION);
    const found = service.findClass({ className: "GameTest", artifactId });
    assert.equal(found.total, 1, `simple-name lookup should resolve, got ${JSON.stringify(found.matches)}`);
    assert.equal(found.matches[0]?.qualifiedName, "a.b.GameTest");
    assert.equal(found.matches[0]?.symbolKind, "interface");
    assert.equal(found.matches[0]?.line, 2);
  });
});

/** A Minecraft runtime jar whose decompiled source was indexed, with the decompiler output gone from disk. */
async function indexedDecompile(root: string) {
  const vineflowerJarPath = join(root, "vineflower.jar");
  await writeFile(vineflowerJarPath, "PK");
  const runs = mockJavaRunner(async ({ args }) => {
    const directory = join(args.at(-1)!, "a");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "First.java"), "package a;\npublic class First {\n  int one;\n}\n");
    await writeFile(join(directory, "Second.java"), "package a;\npublic class Second {\n  int two;\n}\n");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });
  const value = join(root, "client.jar");
  await createJar(value, {
    "version.json": JSON.stringify({ id: "26.3" }),
    "net/minecraft/SharedConstants.class": buildClassFile({ internalName: "net/minecraft/SharedConstants" })
  });
  const { SourceService: Service } = await import("../../src/source-service.ts");
  const config = buildTestConfig(root, { vineflowerJarPath });
  const service = new Service(config);
  const target = { kind: "jar", value } as const;
  const { artifactId } = await service.resolveArtifact({ target });
  assert.equal(runs.calls.length, 1, "positive control: the default resolve decompiles");
  await rm(join(config.cacheDir, "decompiled"), { recursive: true });
  return { service, target, artifactId, runs, openSecond: () => new Service(config) };
}

const symbolNames = (service: SourceService, artifactId: string) =>
  storedIndex(service, artifactId).symbols.map((row) => row.symbol_name).sort();

const REFRESHED_SYMBOLS = ["First", "Second", "one", "two"];

for (const version of [1, 2, 3]) {
  test(`a decompiled index of version ${version} is served after its symbols are refreshed from the stored text`, async (t) => {
    await withTempDir("source-index-refresh-", async (root) => {
      const { service, target, artifactId, runs } = await indexedDecompile(root);
      ageIndex(service, artifactId, version);
      service.db.prepare("UPDATE artifacts SET alias = NULL").run();
      const before = storedIndex(service, artifactId);
      const hit = t.mock.method(service.metrics, "recordArtifactCacheHit");

      let resolved!: Awaited<ReturnType<typeof service.resolveArtifact>>;
      await assert.doesNotReject(async () => {
        resolved = await service.resolveArtifact({ target, allowDecompile: false });
      }, "declining decompilation still serves the source that is already indexed");

      assert.equal(resolved.artifactId, artifactId);
      assert.deepEqual(symbolNames(service, artifactId), REFRESHED_SYMBOLS);
      const after = storedIndex(service, artifactId);
      assert.deepEqual(after.files, before.files);
      assert.deepEqual(
        { ...after.meta, indexedAt: undefined, indexDurationMs: undefined },
        { ...before.meta, indexSchemaVersion: INDEX_SCHEMA_VERSION, symbolsCount: 4, indexedAt: undefined, indexDurationMs: undefined }
      );
      assert.equal(service.getArtifact(resolved.artifactAlias!).artifactId, artifactId);
      assert.equal(hit.mock.callCount(), 1);
      assert.equal(runs.calls.length, 1);
    });
  });
}

for (const [label, spoil] of [
  ["a newer version", (service, id) => ageIndex(service, id, INDEX_SCHEMA_VERSION + 1)],
  ["a version below the oldest reusable one", (service, id) => ageIndex(service, id, 0)],
  ["another signature", (service, id) =>
    service.indexMetaRepo.upsert({ ...service.indexMetaRepo.get(id)!, artifactSignature: "other" })],
  ["fewer file rows than it counted", (service, id) =>
    service.indexMetaRepo.upsert({ ...service.indexMetaRepo.get(id)!, filesCount: 3 })],
  ["a deferred source index", (service, id) =>
    service.artifactsRepo.upsertArtifact({
      ...service.getArtifact(id), qualityFlags: [DEFERRED_SOURCE_INDEX], timestamp: new Date().toISOString()
    })]
] as Array<[string, (service: SourceService, artifactId: string) => void]>) {
  test(`an older index with ${label} is left alone when decompilation is declined, then rebuilt by default`, async () => {
    await withTempDir("source-index-ineligible-", async (root) => {
      const { service, target, artifactId, runs } = await indexedDecompile(root);
      ageIndex(service, artifactId);
      spoil(service, artifactId);
      const before = storedIndex(service, artifactId);

      await assert.rejects(service.resolveArtifact({ target, allowDecompile: false }), {
        code: ERROR_CODES.SOURCE_NOT_FOUND,
        message: "No source jar was found for Minecraft 26.3, no usable source index is available, and decompile is disabled."
      });
      assert.deepEqual(storedIndex(service, artifactId), before);
      assert.equal(runs.calls.length, 1);

      await service.resolveArtifact({ target });
      assert.equal(runs.calls.length, 2);
      assert.deepEqual(symbolNames(service, artifactId), REFRESHED_SYMBOLS);
    });
  });
}

test("an older index of a sources jar is refreshed without rewriting its file rows", async () => {
  await withTempDir("source-index-refresh-sources-", async (root) => {
    const { SourceService: Service } = await import("../../src/source-service.ts");
    const value = join(root, "lib.jar");
    await createJar(value, { "a/Lib.class": buildClassFile({ internalName: "a/Lib" }) });
    await createJar(join(root, "lib-sources.jar"), { "a/Lib.java": "package a;\npublic class Lib {\n  int size;\n}\n" });
    const service = new Service(buildTestConfig(root));
    const target = { kind: "jar", value } as const;
    const { artifactId, isDecompiled } = await service.resolveArtifact({ target });
    assert.equal(isDecompiled, false);
    ageIndex(service, artifactId);
    const before = storedIndex(service, artifactId);

    await service.resolveArtifact({ target });

    assert.deepEqual(storedIndex(service, artifactId).files, before.files);
    assert.deepEqual(symbolNames(service, artifactId), ["Lib", "size"]);
    assert.equal(service.indexMetaRepo.get(artifactId)?.indexSchemaVersion, INDEX_SCHEMA_VERSION);
  });
});

test("refreshing an older index writes only the symbol rows of files whose symbols differ", async () => {
  await withTempDir("source-index-refresh-partial-", async (root) => {
    const { SourceService: Service } = await import("../../src/source-service.ts");
    const value = join(root, "lib.jar");
    await createJar(value, { "a/Same.class": buildClassFile({ internalName: "a/Same" }) });
    const names = ["Same", "Added", "Removed", "Kind", "Name", "Owner", "Line"];
    await createJar(join(root, "lib-sources.jar"), Object.fromEntries(names.map((name) => [
      `a/${name}.java`, `package a;\npublic class ${name} {\n  int zeta;\n  int alpha;\n}\n`
    ])));
    const service = new Service(buildTestConfig(root));
    const target = { kind: "jar", value } as const;
    const { artifactId } = await service.resolveArtifact({ target });
    const symbols = () => service.db.prepare(`SELECT file_path, symbol_kind, symbol_name, qualified_name, line
      FROM symbols WHERE artifact_id = ? ORDER BY file_path, symbol_kind, symbol_name, line`).all([artifactId]);
    const current = symbols();
    assert.equal(current.length, names.length * 3);

    const alter = (sql: string) => service.db.prepare(sql).run();
    alter("DELETE FROM symbols WHERE file_path = 'a/Added.java' AND symbol_name = 'zeta'");
    alter(`INSERT INTO symbols SELECT artifact_id, file_path, symbol_kind, 'local', qualified_name, 9
      FROM symbols WHERE file_path = 'a/Removed.java' AND symbol_name = 'zeta'`);
    alter("UPDATE symbols SET symbol_kind = 'method' WHERE file_path = 'a/Kind.java' AND symbol_name = 'zeta'");
    alter("UPDATE symbols SET symbol_name = 'eta' WHERE file_path = 'a/Name.java' AND symbol_name = 'zeta'");
    alter("UPDATE symbols SET qualified_name = NULL WHERE file_path = 'a/Owner.java' AND symbol_name = 'zeta'");
    alter("UPDATE symbols SET line = 9 WHERE file_path = 'a/Line.java' AND symbol_name = 'zeta'");
    service.indexMetaRepo.upsert({ ...service.indexMetaRepo.get(artifactId)!, indexSchemaVersion: 3 });
    // Without this index SQLite reads a file's rows by name, not in the order they are extracted.
    alter("DROP INDEX idx_symbols_file_line");
    alter("CREATE TEMP TABLE written (file_path TEXT)");
    for (const [event, row] of [["INSERT", "NEW"], ["DELETE", "OLD"], ["UPDATE", "OLD"]]) {
      alter(`CREATE TEMP TRIGGER written_${event} AFTER ${event} ON symbols
        BEGIN INSERT INTO written VALUES (${row}.file_path); END`);
    }

    await service.resolveArtifact({ target });

    assert.deepEqual(
      service.db.prepare("SELECT DISTINCT file_path FROM written ORDER BY file_path").all().map((row) => row.file_path),
      ["Added", "Kind", "Line", "Name", "Owner", "Removed"].map((name) => `a/${name}.java`),
      "the unchanged file keeps its rows"
    );
    assert.deepEqual(symbols(), current);
    assert.equal(service.indexMetaRepo.get(artifactId)?.symbolsCount, current.length);
  });
});

test("indexArtifact marks an artifact as just used when it refreshes an older index", async () => {
  await withTempDir("source-index-refresh-used-", async (root) => {
    const { service, artifactId } = await indexedDecompile(root);
    ageIndex(service, artifactId);
    const longAgo = "2026-01-01T00:00:00.000Z";
    service.artifactsRepo.touchArtifact(artifactId, longAgo);

    assert.equal((await service.indexArtifact({ artifactId })).reason, "schema_mismatch");

    const { updatedAt } = service.getArtifact(artifactId);
    assert.ok(updatedAt > longAgo, updatedAt);
    assert.equal(service.state.lru.toArray().at(-1)?.value.updatedAt, updatedAt, "the eviction order follows the row");
  });
});

test("indexArtifact refreshes an older index from its stored text, and rebuilds the file rows only when forced", async (t) => {
  await withTempDir("source-index-artifact-refresh-", async (root) => {
    const { service, artifactId, runs } = await indexedDecompile(root);
    ageIndex(service, artifactId);
    const before = storedIndex(service, artifactId);
    const reindexed = t.mock.method(service.metrics, "recordReindex");

    const refreshed = await service.indexArtifact({ artifactId });

    assert.equal(runs.calls.length, 1);
    const after = storedIndex(service, artifactId);
    assert.deepEqual(after.files, before.files);
    assert.deepEqual(symbolNames(service, artifactId), REFRESHED_SYMBOLS);
    assert.deepEqual(refreshed, {
      artifactId,
      reindexed: true,
      reason: "schema_mismatch",
      counts: { files: 2, symbols: 4, ftsRows: 2 },
      indexedAt: after.meta!.indexedAt,
      durationMs: after.meta!.indexDurationMs,
      mappingApplied: service.reportedArtifactNamespace(service.getArtifact(artifactId))
    });
    assert.equal(reindexed.mock.callCount(), 1);

    ageIndex(service, artifactId);
    const forced = await service.indexArtifact({ artifactId, force: true });
    assert.equal(forced.reason, "force");
    assert.equal(runs.calls.length, 2);
    assert.ok(storedIndex(service, artifactId).files.every((row) => row.content_hash !== "stored-before"));
    assert.deepEqual(symbolNames(service, artifactId), REFRESHED_SYMBOLS);
  });
});

test("a second connection uses the index that the first one has just refreshed", async (t) => {
  await withTempDir("source-index-refresh-race-", async (root) => {
    const { service, target, artifactId, runs, openSecond } = await indexedDecompile(root);
    ageIndex(service, artifactId);
    const second = openSecond();
    let first: Promise<unknown> | undefined;
    atNextTransaction(t, second, "before", () => {
      first = service.indexArtifact({ artifactId });
      assert.equal(service.indexMetaRepo.get(artifactId)!.indexSchemaVersion, INDEX_SCHEMA_VERSION);
      service.indexMetaRepo.upsert({ ...service.indexMetaRepo.get(artifactId)!, indexedAt: "refreshed-by-first" });
    });

    await second.resolveArtifact({ target, allowDecompile: false });
    await first;

    assert.ok(first, "positive control: the first connection refreshed in between");
    assert.equal(second.indexMetaRepo.get(artifactId)!.indexedAt, "refreshed-by-first");
    assert.deepEqual(symbolNames(second, artifactId), REFRESHED_SYMBOLS);
    assert.equal(runs.calls.length, 1);
  });
});

test("refreshing an older index does not recreate an artifact that another connection deleted", async (t) => {
  await withTempDir("source-index-refresh-deleted-", async (root) => {
    const { service, target, artifactId, runs, openSecond } = await indexedDecompile(root);
    ageIndex(service, artifactId);
    const second = openSecond();
    atNextTransaction(t, second, "before", () => service.artifactsRepo.deleteArtifact(artifactId));

    await assert.rejects(second.resolveArtifact({ target, allowDecompile: false }), { code: ERROR_CODES.SOURCE_NOT_FOUND });

    assert.equal(service.artifactsRepo.getArtifact(artifactId), undefined);
    assert.deepEqual(storedIndex(service, artifactId), { files: [], symbols: [], meta: undefined });
    assert.equal(runs.calls.length, 1);
  });
});

test("a resolve that refreshed an index reports and keeps the binary jar another connection stored meanwhile", async (t) => {
  await withTempDir("source-index-refresh-row-", async (root) => {
    const { service, target, artifactId, openSecond } = await indexedDecompile(root);
    ageIndex(service, artifactId);
    const second = openSecond();
    const snapshot = binarySnapshotPath(service.config.sqlitePath, artifactId)!;
    assert.notEqual(service.getArtifact(artifactId).binaryJarPath, snapshot);
    atNextTransaction(t, second, "before", () => service.artifactsRepo.updateBinaryJarPath(artifactId, snapshot));

    const resolved = await second.resolveArtifact({ target, allowDecompile: false });

    assert.equal(resolved.binaryJarPath, snapshot);
    assert.equal(service.getArtifact(artifactId).binaryJarPath, snapshot);
  });
});

test("an index that lost its files to another connection is not taken for an empty shell", async (t) => {
  await withTempDir("source-index-refresh-emptied-", async (root) => {
    const { service, target, artifactId, openSecond } = await indexedDecompile(root);
    ageIndex(service, artifactId);
    const second = openSecond();
    atNextTransaction(t, second, "before", () => {
      service.filesRepo.clearFilesForArtifact(artifactId);
      service.indexMetaRepo.upsert({ ...service.indexMetaRepo.get(artifactId)!, filesCount: 0, symbolsCount: 0 });
    });

    await assert.rejects(second.resolveArtifact({ target, allowDecompile: false }), { code: ERROR_CODES.SOURCE_NOT_FOUND });
    assert.equal(service.indexMetaRepo.get(artifactId)!.indexSchemaVersion, 3);
  });
});

test("a failed symbol insert leaves the older index as it was", async () => {
  await withTempDir("source-index-refresh-failure-", async (root) => {
    const { service, target, artifactId } = await indexedDecompile(root);
    ageIndex(service, artifactId);
    const before = storedIndex(service, artifactId);
    service.db.prepare(`CREATE TRIGGER refuse_symbol BEFORE INSERT ON symbols WHEN NEW.symbol_name = 'two'
      BEGIN SELECT RAISE(ABORT, 'symbol refused'); END`).run();

    await assert.rejects(service.resolveArtifact({ target, allowDecompile: false }), (error) =>
      isAppError(error) && error.details?.reason === "symbol refused");

    assert.deepEqual(storedIndex(service, artifactId), before);
  });
});

test("isUsableJarFile accepts real jars and rejects non-files, short files, bad magic, and missing paths", async () => {
  await withTempDir("source-usable-jar-", async (root) => {
    // A real ZIP/JAR (local file header starts with PK\x03\x04) is usable.
    const goodJar = join(root, "good.jar");
    await createJar(goodJar, {
      "com/example/A.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
    });
    assert.equal(await isUsableJarFile(goodJar), true);

    // A directory is not a regular file.
    const dirPath = join(root, "a-directory");
    await mkdir(dirPath, { recursive: true });
    assert.equal(await isUsableJarFile(dirPath), false);

    // A file shorter than the 4-byte magic header.
    const tinyJar = join(root, "tiny.jar");
    await writeFile(tinyJar, "PK");
    assert.equal(await isUsableJarFile(tinyJar), false);

    // A long-enough file whose first four bytes are not the ZIP magic.
    const notZip = join(root, "not-zip.jar");
    await writeFile(notZip, "this is plainly not a zip archive");
    assert.equal(await isUsableJarFile(notZip), false);

    // A missing path: stat throws and is swallowed into a false result.
    assert.equal(await isUsableJarFile(join(root, "does-not-exist.jar")), false);
  });
});
