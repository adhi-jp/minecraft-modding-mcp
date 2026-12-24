import { createHash } from "node:crypto";
import { expectAppErrorCode } from "../helpers/expect-app-error.ts";
import assert from "node:assert/strict";
import fs, { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { ERROR_CODES } from "../../src/errors.ts";
import { remapModJar, type ModRemapInput } from "../../src/mod-remap-service.ts";
import { buildCatalogWarnings } from "../../src/tools/warnings.ts";
import type { Config } from "../../src/types.ts";
import { buildTestConfig } from "../helpers/test-config.ts";

function makeTempDir(): string {
  const dir = join(tmpdir(), `mcp-test-remap-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeTestConfig(cacheDir: string): Config {
  return buildTestConfig(cacheDir, {
    cacheDir,
    sqlitePath: join(cacheDir, "test.db"),
    localM2Path: join(cacheDir, ".m2"),
    sourceRepos: ["https://maven.fabricmc.net"],
    indexedSearchEnabled: false,
    fetchTimeoutMs: 15_000,
    fetchRetries: 2
  });
}

// Mirrors resolveOutputJarPath()'s "next to input" default in src/mod-remap-service.ts,
// used by tests that omit `outputJar` to assert where a fresh/cached run writes.
function defaultOutputPath(
  inputJar: string,
  modId: string | undefined,
  modVersion: string | undefined,
  targetMapping: "yarn" | "mojang"
): string {
  return join(dirname(inputJar), `${modId ?? "mod"}-${modVersion ?? "0"}-${targetMapping}.jar`);
}

function legacyCachePath(cacheDir: string, inputJar: string, targetMapping: "yarn" | "mojang"): string {
  const stat = statSync(inputJar, { throwIfNoEntry: false });
  const signature = stat ? `${stat.mtimeMs}:${stat.size}` : "unknown";
  const key = createHash("sha256")
    .update(`${inputJar}|${signature}|${targetMapping}`)
    .digest("hex");
  return join(cacheDir, "remapped-mods", `${key}.jar`);
}

// Must mirror buildCacheKey() in src/mod-remap-service.ts, including the
// REMAP_PIPELINE_VERSION prefix ("v3") and the mapping-identity token. For a
// mojang target the identity is the deterministic version-keyed tiny path
// string; for yarn it is the resolved build coordinate (pass it explicitly).
const REMAP_PIPELINE_VERSION = "v3";
function scopedCachePath(
  cacheDir: string,
  inputJar: string,
  fromNamespace: string,
  targetNamespace: string,
  mcVersion: string,
  mappingIdentity?: string
): string {
  const stat = statSync(inputJar, { throwIfNoEntry: false });
  const signature = stat ? `${stat.size}:${stat.mtimeMs}:${stat.ino}:${stat.ctimeMs}` : "unknown";
  const identity =
    mappingIdentity ??
    (targetNamespace === "mojang"
      ? `${mcVersion}-mojang-merged.tiny`
      : `copy:${targetNamespace}`);
  const key = createHash("sha256")
    .update(
      `${REMAP_PIPELINE_VERSION}|${inputJar}|${signature}|${fromNamespace}|${targetNamespace}|${mcVersion}|${identity}`
    )
    .digest("hex");
  return join(cacheDir, "remapped-mods", `${key}.jar`);
}

function fakeClassBytesForNamespace(namespace: "intermediary" | "mojang"): Buffer {
  if (namespace === "mojang") {
    return Buffer.from(
      [
        "CAFEBABE",
        "Lnet/minecraft/server/MinecraftServer;",
        "Lnet/minecraft/world/level/Level;",
        "method_3735"
      ].join("\0"),
      "latin1"
    );
  }

  return Buffer.from(
    [
      "CAFEBABE",
      "Lnet/minecraft/class_1132;",
      "Lnet/minecraft/class_1937;",
      "method_3735"
    ].join("\0"),
    "latin1"
  );
}

async function createMinimalFabricJar(
  path: string,
  namespace: "intermediary" | "mojang" = "intermediary",
  version = "1.0.0"
): Promise<void> {
  const { createJar } = await import("../helpers/zip.ts");
  await createJar(path, {
    "fabric.mod.json": JSON.stringify({
      schemaVersion: 1,
      id: "example-mod",
      version,
      depends: { minecraft: "1.21.1" }
    }),
    "com/example/ExampleMod.class": fakeClassBytesForNamespace(namespace)
  });
}

test("remapModJar does not copy a cached output from a same-size jar with the same mtime", async (t) => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = makeTestConfig(root);
  const inputJar = join(root, "mod.jar");
  const outputJar = join(root, "out.jar");
  const replacement = join(root, "replacement.jar");
  for (const version of ["1.0.0", "1.0.1"]) {
    await createMinimalFabricJar(replacement, "mojang", version);
    fs.utimesSync(replacement, 1700000000, 1700000000);
    fs.renameSync(replacement, inputJar);
    await remapModJar({ inputJar, outputJar, targetMapping: "mojang" }, config);
    assert.deepEqual(readFileSync(outputJar), readFileSync(inputJar), version);
  }
});

test("remapModJar rejects non-.jar input", async () => {
  const tempDir = makeTempDir();
  try {
    const config = makeTestConfig(tempDir);
    const input: ModRemapInput = {
      inputJar: "/tmp/not-a-jar.txt",
      targetMapping: "yarn"
    };

    await assert.rejects(
      () => remapModJar(input, config),
      expectAppErrorCode(ERROR_CODES.INVALID_INPUT)
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar rejects missing input jar", async () => {
  const tempDir = makeTempDir();
  try {
    const config = makeTestConfig(tempDir);
    const input: ModRemapInput = {
      inputJar: "/tmp/nonexistent-mod.jar",
      targetMapping: "yarn"
    };

    await assert.rejects(
      () => remapModJar(input, config),
      expectAppErrorCode(ERROR_CODES.JAR_NOT_FOUND)
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar rejects unknown loader", async () => {
  const tempDir = makeTempDir();
  try {
    // Create a minimal JAR (zip) with no mod metadata
    const { createJar } = await import("../helpers/zip.ts");
    const jarPath = join(tempDir, "empty-mod.jar");
    await createJar(jarPath, { "com/example/Main.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe]) });

    const config = makeTestConfig(tempDir);
    const input: ModRemapInput = {
      inputJar: jarPath,
      targetMapping: "yarn"
    };

    await assert.rejects(
      () => remapModJar(input, config),
      expectAppErrorCode(ERROR_CODES.REMAP_FAILED)
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar returns cached Mojang output with nonnegative duration across a wall-clock rollback", async (t) => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath);

    const cachedOutput = scopedCachePath(tempDir, jarPath, "intermediary", "mojang", "1.21.1");
    mkdirSync(dirname(cachedOutput), { recursive: true });
    writeFileSync(cachedOutput, "cached-remapped-jar");

    const config = makeTestConfig(tempDir);
    const input: ModRemapInput = {
      inputJar: jarPath,
      mcVersion: "1.21.1",
      targetMapping: "mojang"
    };

    let now = Date.now();
    t.mock.method(Date, "now", () => (now -= 1000));
    const result = await remapModJar(input, config);
    assert.ok(Number.isInteger(result.durationMs) && result.durationMs >= 0);
    // A cache hit with no explicit outputJar must land at the same
    // "next to input" default path a cold run would use, not inside the internal
    // cache directory.
    const expectedOutputJar = defaultOutputPath(jarPath, "example-mod", "1.0.0", "mojang");
    assert.equal(result.outputJar, expectedOutputJar);
    assert.equal(readFileSync(result.outputJar, "utf8"), "cached-remapped-jar");
    assert.equal(result.targetMapping, "mojang");
    assert.equal(result.mcVersion, "1.21.1");
    assert.equal(result.fromMapping, "intermediary");
    assert.equal(result.resolvedTargetNamespace, "mojang");
    assert.ok(result.warnings.some((warning) => warning.toLowerCase().includes("cache")));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar remaps an intermediary jar to mojang in two passes with valid namespaces", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath);

    // Write real tiny files with the headers the production resolvers emit.
    const intermediaryTiny = join(tempDir, "1.21.1-intermediary.tiny");
    writeFileSync(intermediaryTiny, "tiny\t2\t0\tofficial\tintermediary\n");
    const mojangTiny = join(tempDir, "1.21.1-mojang.tiny");
    writeFileSync(mojangTiny, "tiny\t2\t0\tobfuscated\tmojang\n");

    function namespacesIn(tinyPath: string): string[] {
      const header = readFileSync(tinyPath, "utf8").split("\n")[0] as string;
      return header.split("\t").slice(3);
    }

    const remapCalls: Array<{ mappingsFile: string; fromNamespace: string; toNamespace: string }> = [];
    const config = makeTestConfig(tempDir);

    const result = await remapModJar(
      { inputJar: jarPath, mcVersion: "1.21.1", targetMapping: "mojang" },
      config,
      {
        resolveTinyRemapperJar: async () => join(tempDir, "tiny-remapper.jar"),
        resolveTinyMappingFile: async (_v, mapping) => {
          assert.equal(mapping, "intermediary");
          return { path: intermediaryTiny };
        },
        resolveMojangTinyFile: async () => ({ path: mojangTiny, warnings: [] }),
        remapJar: async (_jar, opts) => {
          remapCalls.push({
            mappingsFile: opts.mappingsFile,
            fromNamespace: opts.fromNamespace,
            toNamespace: opts.toNamespace
          });
          // The fromNamespace MUST exist in the mapping file this pass uses, or
          // tiny-remapper finds no keys and silently no-ops (the original bug).
          const namespaces = namespacesIn(opts.mappingsFile);
          assert.ok(
            namespaces.includes(opts.fromNamespace),
            `fromNamespace "${opts.fromNamespace}" not in ${opts.mappingsFile} (${namespaces.join(",")})`
          );
          assert.ok(
            namespaces.includes(opts.toNamespace),
            `toNamespace "${opts.toNamespace}" not in ${opts.mappingsFile} (${namespaces.join(",")})`
          );
          writeFileSync(opts.outputJar, "remapped");
          return { outputJar: opts.outputJar, durationMs: 0 };
        }
      }
    );

    assert.equal(result.resolvedTargetNamespace, "mojang");
    assert.equal(remapCalls.length, 2, "intermediary->mojang must use two passes");
    assert.deepEqual(remapCalls[0], {
      mappingsFile: intermediaryTiny,
      fromNamespace: "intermediary",
      toNamespace: "official"
    });
    assert.deepEqual(remapCalls[1], {
      mappingsFile: mojangTiny,
      fromNamespace: "obfuscated",
      toNamespace: "mojang"
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar accepts mojang target with auto-detected version and returns cached output", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath);

    const cachedOutput = scopedCachePath(tempDir, jarPath, "intermediary", "mojang", "1.21.1");
    mkdirSync(dirname(cachedOutput), { recursive: true });
    writeFileSync(cachedOutput, "cached-remapped-jar");

    const config = makeTestConfig(tempDir);
    const input: ModRemapInput = {
      inputJar: jarPath,
      targetMapping: "mojang"
    };

    const result = await remapModJar(input, config);
    // Same default-path convention as the explicit-mcVersion case above.
    const expectedOutputJar = defaultOutputPath(jarPath, "example-mod", "1.0.0", "mojang");
    assert.equal(result.outputJar, expectedOutputJar);
    assert.equal(readFileSync(result.outputJar, "utf8"), "cached-remapped-jar");
    assert.equal(result.targetMapping, "mojang");
    assert.equal(result.mcVersion, "1.21.1");
    assert.equal(result.fromMapping, "intermediary");
    assert.equal(result.resolvedTargetNamespace, "mojang");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar detects mojang-mapped Fabric jars and returns a copied output for mojang target", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath, "mojang");

    const config = makeTestConfig(tempDir);
    const input: ModRemapInput = {
      inputJar: jarPath,
      targetMapping: "mojang"
    };

    const result = await remapModJar(input, config);
    assert.equal(result.targetMapping, "mojang");
    assert.equal(result.fromMapping, "mojang");
    assert.equal(result.resolvedTargetNamespace, "mojang");
    assert.ok(result.warnings.some((warning) => warning.includes("already uses mojang")));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar rejects mojang-mapped Fabric jars when targetMapping=yarn", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath, "mojang");

    const config = makeTestConfig(tempDir);

    await assert.rejects(
      () =>
        remapModJar(
          {
            inputJar: jarPath,
            targetMapping: "yarn"
          },
          config
        ),
      (error: unknown) => {
        const appError = error as { code?: string; details?: Record<string, unknown> };
        return (
          appError.code === ERROR_CODES.REMAP_FAILED &&
          appError.details?.fromMapping === "mojang"
        );
      }
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar ignores legacy cache entries that are not scoped by mapping context", async () => {
  const tempDir = makeTempDir();
  try {
    // Use a recognized Fabric jar so execution actually reaches the cache lookup.
    // (An unknown-loader jar bails out with REMAP_FAILED before the cache is ever
    // consulted, which would let this test pass for the wrong reason.)
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath);

    // Pre-seed a cache entry under the legacy (pre-v3) key format. The current
    // cache key is scoped by mapping context, so this stale entry must NOT be
    // served: the remap should run fresh and never read these bytes.
    const staleCache = legacyCachePath(tempDir, jarPath, "yarn");
    mkdirSync(dirname(staleCache), { recursive: true });
    writeFileSync(staleCache, "stale-legacy-bytes");

    const yarnTiny = join(tempDir, "build.11.tiny");
    writeFileSync(yarnTiny, "tiny\t2\t0\tintermediary\tnamed\n");

    const config = makeTestConfig(tempDir);
    const remapCalls: string[] = [];
    const deps = {
      resolveTinyRemapperJar: async () => join(tempDir, "tiny-remapper.jar"),
      resolveTinyMappingFile: async () => ({ path: yarnTiny, coordinate: "1.21.1+build.11" }),
      remapJar: async (_jar: string, opts: { outputJar: string; mappingsFile: string }) => {
        remapCalls.push(opts.mappingsFile);
        writeFileSync(opts.outputJar, "freshly-remapped-bytes");
        return { outputJar: opts.outputJar, durationMs: 0 };
      }
    };

    const result = await remapModJar(
      { inputJar: jarPath, mcVersion: "1.21.1", targetMapping: "yarn" },
      config,
      deps
    );

    // The remap pipeline actually ran (the legacy entry did not short-circuit it)...
    assert.equal(remapCalls.length, 1, "the stale legacy entry must not satisfy the scoped cache lookup");
    // ...and the result carries the fresh bytes, never the legacy "stale" bytes.
    assert.equal(readFileSync(result.outputJar, "utf8"), "freshly-remapped-bytes");
    assert.ok(
      !result.warnings.some((w) => w.toLowerCase().includes("cache")),
      "a fresh remap must not report a cache hit"
    );
    // The legacy entry is left untouched — it was ignored, not read or overwritten.
    assert.equal(readFileSync(staleCache, "utf8"), "stale-legacy-bytes");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// --- New high-priority coverage tests ---------------------------------------

async function createMinimalQuiltJar(path: string): Promise<void> {
  const { createJar } = await import("../helpers/zip.ts");
  await createJar(path, {
    "quilt.mod.json": JSON.stringify({
      schema_version: 1,
      quilt_loader: {
        group: "com.example",
        id: "example-mod",
        version: "1.0.0",
        depends: [{ id: "minecraft", versions: "1.21.1" }]
      }
    }),
    "com/example/ExampleMod.class": fakeClassBytesForNamespace("intermediary")
  });
}

async function createFabricJarWithoutMcDep(path: string): Promise<void> {
  const { createJar } = await import("../helpers/zip.ts");
  await createJar(path, {
    "fabric.mod.json": JSON.stringify({
      schemaVersion: 1,
      id: "no-mc-dep",
      version: "2.0.0"
      // depends omitted on purpose
    }),
    "com/example/Mod.class": fakeClassBytesForNamespace("intermediary")
  });
}

async function createForgeJar(path: string): Promise<void> {
  const { createJar } = await import("../helpers/zip.ts");
  await createJar(path, {
    "META-INF/mods.toml": [
      "modLoader=\"javafml\"",
      "loaderVersion=\"[40,)\"",
      "license=\"MIT\"",
      "[[mods]]",
      "modId=\"forge-test\"",
      "version=\"1.0\""
    ].join("\n"),
    "com/example/Mod.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
  });
}

test("remapModJar rejects forge loader with REMAP_FAILED (only fabric/quilt supported)", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "forge-mod.jar");
    await createForgeJar(jarPath);
    const config = makeTestConfig(tempDir);
    await assert.rejects(
      () => remapModJar({ inputJar: jarPath, targetMapping: "mojang" }, config),
      (err: any) => {
        assert.equal(err.code, ERROR_CODES.REMAP_FAILED);
        assert.equal(err.details?.loader, "forge");
        return true;
      }
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar throws INVALID_INPUT when mcVersion cannot be extracted from depends.minecraft", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "no-mc.jar");
    await createFabricJarWithoutMcDep(jarPath);
    const config = makeTestConfig(tempDir);
    await assert.rejects(
      () => remapModJar({ inputJar: jarPath, targetMapping: "mojang" }, config),
      (err: any) => {
        assert.equal(err.code, ERROR_CODES.INVALID_INPUT);
        assert.match(err.message ?? "", /determine Minecraft version|mcVersion/i);
        return true;
      }
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar auto-detects mcVersion from tilde / range / bracket version expressions", async () => {
  const tempDir = makeTempDir();
  try {
    const { createJar } = await import("../helpers/zip.ts");
    const cases = [
      { range: "~1.20.4", expected: "1.20.4" },
      { range: "^1.19.2", expected: "1.19.2" },
      { range: ">=1.21", expected: "1.21" },
      { range: "[1.21,)", expected: "1.21" }
    ];
    for (const { range, expected } of cases) {
      const jarPath = join(tempDir, `mod-${expected}.jar`);
      await createJar(jarPath, {
        "fabric.mod.json": JSON.stringify({
          schemaVersion: 1,
          id: "rng-mod",
          version: "1.0.0",
          depends: { minecraft: range }
        }),
        "com/example/Mod.class": fakeClassBytesForNamespace("intermediary")
      });
      const cachedOutput = scopedCachePath(tempDir, jarPath, "intermediary", "mojang", expected);
      mkdirSync(dirname(cachedOutput), { recursive: true });
      writeFileSync(cachedOutput, "cached");
      const result = await remapModJar(
        { inputJar: jarPath, targetMapping: "mojang" },
        makeTestConfig(tempDir)
      );
      assert.equal(result.mcVersion, expected, `expected ${range} → mcVersion ${expected}, got ${result.mcVersion}`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar copies cache hit to an explicit outputJar destination", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample.jar");
    await createMinimalFabricJar(jarPath);
    const cachedOutput = scopedCachePath(tempDir, jarPath, "intermediary", "mojang", "1.21.1");
    mkdirSync(dirname(cachedOutput), { recursive: true });
    writeFileSync(cachedOutput, "cached-bytes");

    const explicit = join(tempDir, "custom-name.jar");
    const result = await remapModJar(
      {
        inputJar: jarPath,
        mcVersion: "1.21.1",
        targetMapping: "mojang",
        outputJar: explicit
      },
      makeTestConfig(tempDir)
    );
    assert.equal(result.outputJar, explicit);
    const written = statSync(explicit);
    assert.ok(written.size > 0, "explicit outputJar must receive the cached bytes");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("two identical calls without outputJar return the same path for a cold run and a cache hit", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath);

    const mojangTiny = join(tempDir, "1.21.1-mojang.tiny");
    writeFileSync(mojangTiny, "tiny\t2\t0\tobfuscated\tmojang\n");
    const intermediaryTiny = join(tempDir, "1.21.1-intermediary.tiny");
    writeFileSync(intermediaryTiny, "tiny\t2\t0\tofficial\tintermediary\n");

    const config = makeTestConfig(tempDir);
    const deps = {
      resolveTinyRemapperJar: async () => join(tempDir, "tiny-remapper.jar"),
      resolveTinyMappingFile: async () => ({ path: intermediaryTiny }),
      resolveMojangTinyFile: async () => ({ path: mojangTiny, warnings: [] }),
      remapJar: async (_jar: string, opts: { outputJar: string }) => {
        writeFileSync(opts.outputJar, "freshly-remapped-bytes");
        return { outputJar: opts.outputJar, durationMs: 0 };
      }
    };

    const input: ModRemapInput = { inputJar: jarPath, mcVersion: "1.21.1", targetMapping: "mojang" };

    const cold = await remapModJar(input, config, deps);
    const warm = await remapModJar(input, config, deps);

    const expectedOutputJar = defaultOutputPath(jarPath, "example-mod", "1.0.0", "mojang");
    assert.equal(cold.outputJar, expectedOutputJar);
    assert.equal(warm.outputJar, expectedOutputJar, "a cache hit must return the same path convention as a cold run");
    assert.ok(warm.warnings.some((w) => w.toLowerCase().includes("cache")), "the second call must be a cache hit");
    assert.ok(statSync(expectedOutputJar).size > 0, "the file must exist at the shared default output path");
    assert.equal(readFileSync(expectedOutputJar, "utf8"), "freshly-remapped-bytes");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar accepts quilt loader and returns cached output for mojang target", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "quilt-mod.jar");
    await createMinimalQuiltJar(jarPath);
    const cachedOutput = scopedCachePath(tempDir, jarPath, "intermediary", "mojang", "1.21.1");
    mkdirSync(dirname(cachedOutput), { recursive: true });
    writeFileSync(cachedOutput, "cached");

    const result = await remapModJar(
      { inputJar: jarPath, mcVersion: "1.21.1", targetMapping: "mojang" },
      makeTestConfig(tempDir)
    );
    // Same default-path convention as the fabric cache-hit cases above.
    const expectedOutputJar = defaultOutputPath(jarPath, "example-mod", "1.0.0", "mojang");
    assert.equal(result.outputJar, expectedOutputJar);
    assert.equal(readFileSync(result.outputJar, "utf8"), "cached");
    assert.equal(result.targetMapping, "mojang");
    assert.equal(result.mcVersion, "1.21.1");
    assert.equal(result.fromMapping, "intermediary");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar re-remaps when a newer yarn build is published (cache key tracks coordinate)", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath);

    const yarnTinyA = join(tempDir, "build.10.tiny");
    const yarnTinyB = join(tempDir, "build.11.tiny");
    writeFileSync(yarnTinyA, "tiny\t2\t0\tintermediary\tnamed\n");
    writeFileSync(yarnTinyB, "tiny\t2\t0\tintermediary\tnamed\n");

    const config = makeTestConfig(tempDir);
    const remapCalls: string[] = [];
    let resolveCount = 0;
    const deps = {
      resolveTinyRemapperJar: async () => join(tempDir, "tiny-remapper.jar"),
      // Simulate Fabric publishing build.11 between the two remaps.
      resolveTinyMappingFile: async (_v: string, mapping: string) => {
        assert.equal(mapping, "yarn");
        resolveCount += 1;
        return resolveCount === 1
          ? { path: yarnTinyA, coordinate: "1.21.1+build.10" }
          : { path: yarnTinyB, coordinate: "1.21.1+build.11" };
      },
      remapJar: async (_jar: string, opts: { outputJar: string; mappingsFile: string }) => {
        remapCalls.push(opts.mappingsFile);
        writeFileSync(opts.outputJar, "remapped");
        return { outputJar: opts.outputJar, durationMs: 0 };
      }
    };

    const input: ModRemapInput = { inputJar: jarPath, mcVersion: "1.21.1", targetMapping: "yarn" };
    await remapModJar(input, config, deps);
    await remapModJar(input, config, deps);

    assert.equal(
      remapCalls.length,
      2,
      "a newer yarn coordinate must produce a new cache key and re-remap, not serve the stale jar"
    );
    assert.deepEqual(remapCalls, [yarnTinyA, yarnTinyB]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar serves the cache when the yarn coordinate is unchanged (no always-remap regression)", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath);

    const yarnTiny = join(tempDir, "build.11.tiny");
    writeFileSync(yarnTiny, "tiny\t2\t0\tintermediary\tnamed\n");

    const config = makeTestConfig(tempDir);
    const remapCalls: string[] = [];
    const deps = {
      resolveTinyRemapperJar: async () => join(tempDir, "tiny-remapper.jar"),
      resolveTinyMappingFile: async () => ({ path: yarnTiny, coordinate: "1.21.1+build.11" }),
      remapJar: async (_jar: string, opts: { outputJar: string; mappingsFile: string }) => {
        remapCalls.push(opts.mappingsFile);
        writeFileSync(opts.outputJar, "remapped");
        return { outputJar: opts.outputJar, durationMs: 0 };
      }
    };

    const input: ModRemapInput = { inputJar: jarPath, mcVersion: "1.21.1", targetMapping: "yarn" };
    await remapModJar(input, config, deps);
    const second = await remapModJar(input, config, deps);

    assert.equal(remapCalls.length, 1, "identical coordinate must serve the cache, not re-remap");
    assert.ok(second.warnings.some((w) => w.includes("cache")), "second call should report a cache hit");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar forceRemap bypasses the cache and re-resolves", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "sample-fabric-mod.jar");
    await createMinimalFabricJar(jarPath);

    const yarnTiny = join(tempDir, "build.11.tiny");
    writeFileSync(yarnTiny, "tiny\t2\t0\tintermediary\tnamed\n");

    const config = makeTestConfig(tempDir);
    const remapCalls: string[] = [];
    let sawForceRefresh = false;
    const deps = {
      resolveTinyRemapperJar: async () => join(tempDir, "tiny-remapper.jar"),
      resolveTinyMappingFile: async (
        _v: string,
        _m: string,
        _c: string,
        _f?: unknown,
        options?: { forceRefresh?: boolean }
      ) => {
        if (options?.forceRefresh) sawForceRefresh = true;
        return { path: yarnTiny, coordinate: "1.21.1+build.11" };
      },
      remapJar: async (_jar: string, opts: { outputJar: string; mappingsFile: string }) => {
        remapCalls.push(opts.mappingsFile);
        writeFileSync(opts.outputJar, "remapped");
        return { outputJar: opts.outputJar, durationMs: 0 };
      }
    };

    const base: ModRemapInput = { inputJar: jarPath, mcVersion: "1.21.1", targetMapping: "yarn" };
    await remapModJar(base, config, deps);
    await remapModJar({ ...base, forceRemap: true }, config, deps);

    assert.equal(remapCalls.length, 2, "forceRemap must bypass the cache-hit short-circuit and re-remap");
    assert.ok(sawForceRefresh, "forceRemap must request a yarn coordinate re-resolution (forceRefresh)");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

/** Remap dependencies whose remapJar runs `writePass` in place of tiny-remapper. */
function fakeRemapDeps(
  tempDir: string,
  writePass: (outputJar: string) => void
): Parameters<typeof remapModJar>[2] {
  const tiny = join(tempDir, "fake.tiny");
  writeFileSync(tiny, "tiny\t2\t0\tofficial\tintermediary\n");
  return {
    resolveTinyRemapperJar: async () => join(tempDir, "tiny-remapper.jar"),
    resolveTinyMappingFile: async () => ({ path: tiny }),
    resolveMojangTinyFile: async () => ({ path: tiny, warnings: [] }),
    remapJar: async (_jar, opts) => {
      writePass(opts.outputJar);
      return { outputJar: opts.outputJar, durationMs: 0 };
    }
  };
}

test("remapModJar warns once for mixins or a refmap on fresh and cached translations and stays silent on copies", async t => {
  const { createJar } = await import("../helpers/zip.ts");
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = makeTestConfig(root);
  const deps = fakeRemapDeps(root, output => writeFileSync(output, "remapped"));
  for (const fixture of ["config", "refmap", "both", "unlisted", "copy", "neither"]) {
    const inputJar = join(root, `${fixture}.jar`);
    const configName = "example.injections.json";
    const mixins = ["config", "both", "copy"].includes(fixture) ? [configName] : [];
    await createJar(inputJar, {
      "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id: "example", version: "1", mixins }),
      "example/Main.class": fakeClassBytesForNamespace(fixture === "copy" ? "mojang" : "intermediary"),
      ...(mixins.length ? { [configName]: "{}" } : {}),
      ...(fixture === "unlisted" ? { "example.mixins.json": "{}" } : {}),
      ...(["refmap", "both", "copy"].includes(fixture) ? { "example-refmap.json": "{}" } : {})
    });
    for (const cached of [false, true]) {
      const result = await remapModJar({
        inputJar, targetMapping: fixture === "refmap" ? "yarn" : "mojang", mcVersion: "1.21.1"
      }, config, deps);
      assert.equal(result.warnings.includes("Result served from cache."), cached);
      const warnings = result.warnings.filter(w => /mixin|refmap/i.test(w));
      const translatedMixins = fixture !== "copy" && fixture !== "neither";
      assert.equal(warnings.length, translatedMixins ? 1 : 0, fixture);
      if (translatedMixins) {
        assert.match(warnings[0], /Could not remap all names.*mixins.*@Shadow.*string targets in annotations.*refmap.*input jar.*find-mapping/i);
        const [warning] = buildCatalogWarnings(warnings, "mod-remap");
        assert.equal(warning.severity, "warning");
        assert.match(warning.message, /symbol-map/);
      }
    }
  }
});

test("remapModJar replaces a symbolic link at outputJar instead of writing through it", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "mod.jar");
    await createMinimalFabricJar(jarPath);
    const outDir = join(tempDir, "out");
    mkdirSync(outDir);
    const victim = join(tempDir, "victim.txt");
    writeFileSync(victim, "user data");
    const outputJar = join(outDir, "mod-mojang.jar");
    symlinkSync(victim, outputJar);

    await remapModJar(
      { inputJar: jarPath, outputJar, mcVersion: "1.21.1", targetMapping: "mojang" },
      makeTestConfig(join(tempDir, "cache")),
      fakeRemapDeps(tempDir, (passOutput) => writeFileSync(passOutput, "remapped"))
    );

    assert.equal(readFileSync(victim, "utf8"), "user data", "the link's target is untouched");
    assert.equal(lstatSync(outputJar).isSymbolicLink(), false, "the link was replaced");
    assert.equal(readFileSync(outputJar, "utf8"), "remapped");
    assert.deepEqual(readdirSync(outDir), ["mod-mojang.jar"], "no temporary file is left");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar leaves outputJar as it was and no temporary file when writing the result fails", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "mod.jar");
    await createMinimalFabricJar(jarPath);
    const outDir = join(tempDir, "out");
    mkdirSync(outDir);
    const existing = join(outDir, "existing.jar");
    writeFileSync(existing, "keep me");
    const absent = join(outDir, "absent.jar");
    // A pass result that cannot be copied as a file makes the final write fail.
    const deps = fakeRemapDeps(tempDir, (passOutput) => mkdirSync(passOutput));

    for (const outputJar of [existing, absent]) {
      await assert.rejects(
        () =>
          remapModJar(
            { inputJar: jarPath, outputJar, mcVersion: "1.21.1", targetMapping: "mojang", forceRemap: true },
            makeTestConfig(join(tempDir, "cache")),
            deps
          ),
        /EISDIR/
      );
    }

    assert.equal(readFileSync(existing, "utf8"), "keep me", "the existing output is untouched");
    assert.deepEqual(readdirSync(outDir), ["existing.jar"], "nothing is written for the absent output, no temporary file");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar removes its temporary file when the result cannot be moved onto outputJar", async () => {
  const tempDir = makeTempDir();
  try {
    const jarPath = join(tempDir, "mod.jar");
    await createMinimalFabricJar(jarPath);
    const outDir = join(tempDir, "out");
    // A non-empty directory at outputJar refuses the final rename.
    const outputJar = join(outDir, "occupied.jar");
    mkdirSync(join(outputJar, "inside"), { recursive: true });

    await assert.rejects(() =>
      remapModJar(
        { inputJar: jarPath, outputJar, mcVersion: "1.21.1", targetMapping: "mojang" },
        makeTestConfig(join(tempDir, "cache")),
        fakeRemapDeps(tempDir, (passOutput) => writeFileSync(passOutput, "remapped"))
      )
    );

    assert.deepEqual(readdirSync(outDir), ["occupied.jar"], "no temporary file is left");
    assert.deepEqual(readdirSync(outputJar), ["inside"]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("remapModJar writes its temporary file in the directory an outputJar through a symbolic link and .. resolves in", async () => {
  const tempDir = makeTempDir();
  const copies: string[] = [];
  const originalCopy = fs.copyFileSync;
  try {
    const jarPath = join(tempDir, "mod.jar");
    await createMinimalFabricJar(jarPath);
    const work = join(tempDir, "work");
    const elsewhere = join(tempDir, "elsewhere");
    mkdirSync(work);
    mkdirSync(join(elsewhere, "real"), { recursive: true });
    symlinkSync(join(elsewhere, "real"), join(work, "link"));
    // The file system resolves link/.. to `elsewhere`; folding the text gives `work`.
    const outputJar = `${join(work, "link")}${sep}..${sep}out.jar`;

    fs.copyFileSync = ((source: string, destination: string, mode?: number) => {
      copies.push(String(destination));
      return originalCopy(source, destination, mode);
    }) as typeof fs.copyFileSync;
    syncBuiltinESMExports();

    await remapModJar(
      { inputJar: jarPath, outputJar, mcVersion: "1.21.1", targetMapping: "mojang" },
      makeTestConfig(join(tempDir, "cache")),
      fakeRemapDeps(tempDir, (passOutput) => writeFileSync(passOutput, "remapped"))
    );

    const temporary = copies.filter((destination) => basename(destination).startsWith(".out.jar."));
    assert.equal(temporary.length, 1, JSON.stringify(copies));
    // The native realpath asks the file system; the JavaScript one folds `..` as text first.
    assert.equal(realpathSync.native(dirname(temporary[0]!)), realpathSync.native(elsewhere));
    assert.equal(readFileSync(join(elsewhere, "out.jar"), "utf8"), "remapped");
    assert.deepEqual(readdirSync(work), ["link"], "nothing is written beside the link");
  } finally {
    fs.copyFileSync = originalCopy;
    syncBuiltinESMExports();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
