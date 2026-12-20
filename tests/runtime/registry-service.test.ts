import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { ERROR_CODES, isAppError } from "../../src/errors.ts";
import { runJavaProcess } from "../../src/java-process.ts";
import { RegistryService } from "../../src/registry-service.ts";
import { mapErrorToProblem } from "../../src/tool-guidance.ts";
import { getRegistryDataSchema } from "../../src/tool-schemas.ts";
import { buildTestConfig } from "../helpers/test-config.ts";

async function installFakeJava(binDir: string, body: string): Promise<void> {
  const runnerPath = join(binDir, "java-runner.cjs");
  await writeFile(runnerPath, body, "utf8");

  if (process.platform === "win32") {
    await writeFile(
      join(binDir, "java.cmd"),
      `@echo off\r\n"${process.execPath}" "${runnerPath}" %*\r\n`,
      "utf8"
    );
    return;
  }

  const wrapperPath = join(binDir, "java");
  await writeFile(
    wrapperPath,
    `#!/bin/sh\nexec "${process.execPath}" "${runnerPath}" "$@"\n`,
    "utf8"
  );
  await chmod(wrapperPath, 0o755);
}

// A fake `java` body that writes a minimal valid registries.json into the
// `--output <dir>/reports/` location, mimicking a successful data generation run.
const REGISTRY_GEN_JAVA = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  "const args = process.argv.slice(2);",
  'const outputIndex = args.lastIndexOf("--output");',
  "const outputDir = outputIndex >= 0 ? args[outputIndex + 1] : process.cwd();",
  'const registryPath = path.join(outputDir, "reports", "registries.json");',
  'fs.mkdirSync(path.dirname(registryPath), { recursive: true });',
  'fs.writeFileSync(registryPath, JSON.stringify({ "minecraft:block": { entries: { "minecraft:stone": { protocol_id: 1 } } } }));'
].join("\n");

test("registry lookups validate a version before accessing its cache directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-version-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = buildTestConfig(root);
  const service = new RegistryService(config, {
    async resolveServerJar() { throw new Error("Unknown fixture version"); }
  } as never);
  for (const version of ["release/client", "release\\client"]) {
    await assert.rejects(service.getRegistryData({ version }), { code: ERROR_CODES.INVALID_INPUT });
  }
  await assert.rejects(service.getRegistryData({ version: "unknown-release" }), /Unknown fixture version/);
  assert.equal(existsSync(join(config.cacheDir, "registries")), false);

  const version = "1.14 Pre-Release 1";
  const registryDir = join(config.cacheDir, "registries", version);
  await mkdir(registryDir, { recursive: true });
  await writeFile(join(registryDir, "registries.json"), '{"minecraft:block":{"entries":{}}}');
  assert.deepEqual((await service.getRegistryData({ version })).registries, ["minecraft:block"]);
});

test("RegistryService discards corrupt cached registries and regenerates them", async () => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-recover-"));
  const config = buildTestConfig(root);
  const version = "1.20.1";
  const registryDir = join(config.cacheDir, "registries", version);
  const staleRegistryPath = join(registryDir, "registries.json");
  const reportsRegistryPath = join(registryDir, "reports", "registries.json");
  await mkdir(registryDir, { recursive: true });
  await writeFile(staleRegistryPath, "{not json", "utf8");

  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  await installFakeJava(
    binDir,
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const args = process.argv.slice(2);",
      'const outputIndex = args.lastIndexOf("--output");',
      "const outputDir = outputIndex >= 0 ? args[outputIndex + 1] : process.cwd();",
      'const registryPath = path.join(outputDir, "reports", "registries.json");',
      'fs.mkdirSync(path.dirname(registryPath), { recursive: true });',
      'fs.writeFileSync(registryPath, JSON.stringify({ "minecraft:block": { entries: { "minecraft:stone": { protocol_id: 1 } } } }));'
    ].join("\n")
  );

  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;

  try {
    const service = new RegistryService(
      config,
      {
        async resolveServerJar(requestedVersion: string) {
          assert.equal(requestedVersion, version);
          return {
            version: requestedVersion,
            jarPath: join(root, "fake-server.jar")
          };
        }
      } as any
    );
    await writeFile(join(root, "fake-server.jar"), "stub", "utf8");

    const result = await service.getRegistryData({ version });

    assert.deepEqual(result.registries, ["minecraft:block"]);
    assert.equal(result.entryCount, 1);
    assert.match(result.warnings.join("\n"), /corrupt cached registry snapshot/i);
    assert.equal(existsSync(staleRegistryPath), false);
    assert.equal(existsSync(reportsRegistryPath), true);

    const regenerated = JSON.parse(await readFile(reportsRegistryPath, "utf8")) as Record<string, unknown>;
    assert.ok("minecraft:block" in regenerated);
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
});

test("RegistryService treats a cached registry value missing entries as corrupt and regenerates", async () => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-no-entries-"));
  const config = buildTestConfig(root);
  const version = "1.20.1";
  const registryDir = join(config.cacheDir, "registries", version);
  const staleRegistryPath = join(registryDir, "registries.json");
  await mkdir(registryDir, { recursive: true });
  // Valid JSON object, but the registry value has no `entries` object. Previously
  // this slipped past validation and later threw a raw TypeError on .entries.
  await writeFile(staleRegistryPath, JSON.stringify({ "minecraft:block": { default: "minecraft:air" } }), "utf8");

  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  await installFakeJava(
    binDir,
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const args = process.argv.slice(2);",
      'const outputIndex = args.lastIndexOf("--output");',
      "const outputDir = outputIndex >= 0 ? args[outputIndex + 1] : process.cwd();",
      'const registryPath = path.join(outputDir, "reports", "registries.json");',
      'fs.mkdirSync(path.dirname(registryPath), { recursive: true });',
      'fs.writeFileSync(registryPath, JSON.stringify({ "minecraft:block": { entries: { "minecraft:stone": { protocol_id: 1 } } } }));'
    ].join("\n")
  );

  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;

  try {
    const service = new RegistryService(
      config,
      {
        async resolveServerJar(requestedVersion: string) {
          return { version: requestedVersion, jarPath: join(root, "fake-server.jar") };
        }
      } as any
    );
    await writeFile(join(root, "fake-server.jar"), "stub", "utf8");

    const result = await service.getRegistryData({ version });

    assert.deepEqual(result.registries, ["minecraft:block"]);
    assert.equal(result.entryCount, 1);
    assert.match(result.warnings.join("\n"), /corrupt cached registry snapshot/i);
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
});

test("RegistryService maps invalid regenerated registry snapshots to ERR_REGISTRY_GENERATION_FAILED", async () => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-invalid-"));
  const config = buildTestConfig(root);
  const version = "1.20.1";
  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  await installFakeJava(
    binDir,
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const args = process.argv.slice(2);",
      'const outputIndex = args.lastIndexOf("--output");',
      "const outputDir = outputIndex >= 0 ? args[outputIndex + 1] : process.cwd();",
      'const registryPath = path.join(outputDir, "reports", "registries.json");',
      'fs.mkdirSync(path.dirname(registryPath), { recursive: true });',
      'fs.writeFileSync(registryPath, "{not json");'
    ].join("\n")
  );

  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;

  try {
    const service = new RegistryService(
      config,
      {
        async resolveServerJar(requestedVersion: string) {
          return {
            version: requestedVersion,
            jarPath: join(root, "fake-server.jar")
          };
        }
      } as any
    );
    await writeFile(join(root, "fake-server.jar"), "stub", "utf8");

    await assert.rejects(
      () => service.getRegistryData({ version }),
      (error: unknown) => {
        assert.equal(
          (error as { code?: string }).code,
          ERROR_CODES.REGISTRY_GENERATION_FAILED
        );
        assert.match(
          String((error as { message?: string }).message),
          /invalid json|invalid structure|failed to parse/i
        );
        return true;
      }
    );
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
});

test("RegistryService supports summary-only and entry-capped registry responses", async () => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-compact-"));
  const config = buildTestConfig(root);
  const version = "1.21.1";
  const registryDir = join(config.cacheDir, "registries", version);
  await mkdir(registryDir, { recursive: true });
  await writeFile(
    join(registryDir, "registries.json"),
    JSON.stringify({
      "minecraft:block": {
        default: "minecraft:stone",
        entries: {
          "minecraft:dirt": { protocol_id: 2 },
          "minecraft:stone": { protocol_id: 1 },
          "minecraft:grass_block": { protocol_id: 3 }
        }
      },
      "minecraft:item": {
        entries: {
          "minecraft:apple": { protocol_id: 10 },
          "minecraft:stick": { protocol_id: 11 }
        }
      }
    }),
    "utf8"
  );

  const service = new RegistryService(config, {} as never);

  const summaryOnly = await service.getRegistryData({
    version,
    includeData: false
  } as never) as unknown as {
    data?: unknown;
    registries?: string[];
    entryCount: number;
    returnedEntryCount?: number;
    registryEntryCounts?: Record<string, number>;
  };

  assert.equal(summaryOnly.data, undefined);
  assert.deepEqual(summaryOnly.registries, ["minecraft:block", "minecraft:item"]);
  assert.equal(summaryOnly.entryCount, 5);
  assert.equal(summaryOnly.returnedEntryCount, 0);
  assert.deepEqual(summaryOnly.registryEntryCounts, {
    "minecraft:block": 3,
    "minecraft:item": 2
  });

  const capped = await service.getRegistryData({
    version,
    maxEntriesPerRegistry: 1
  } as never) as unknown as {
    data: Record<string, { entries: Record<string, { protocol_id: number }> }>;
    entryCount: number;
    returnedEntryCount?: number;
    dataTruncated?: boolean;
  };

  assert.equal(capped.entryCount, 5);
  assert.equal(capped.returnedEntryCount, 2);
  assert.equal(capped.dataTruncated, true);
  assert.equal(Object.keys(capped.data["minecraft:block"]!.entries).length, 1);
  assert.equal(Object.keys(capped.data["minecraft:item"]!.entries).length, 1);

  const singleRegistry = await service.getRegistryData({
    version,
    registry: "block",
    maxEntriesPerRegistry: 1
  } as never) as unknown as {
    data: { default?: string; entries: Record<string, { protocol_id: number }> };
    entryCount: number;
    returnedEntryCount?: number;
    dataTruncated?: boolean;
  };

  assert.equal(singleRegistry.entryCount, 3);
  assert.equal(singleRegistry.returnedEntryCount, 1);
  assert.equal(singleRegistry.dataTruncated, true);
  assert.equal(singleRegistry.data.default, "minecraft:stone");
  assert.equal(Object.keys(singleRegistry.data.entries).length, 1);
});

test("RegistryService dedups concurrent loads of the same version into one generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-inflight-"));
  const config = buildTestConfig(root);
  const version = "1.20.1";

  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  await installFakeJava(binDir, REGISTRY_GEN_JAVA);

  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;

  try {
    let resolveServerJarCalls = 0;
    const service = new RegistryService(
      config,
      {
        async resolveServerJar(requestedVersion: string) {
          resolveServerJarCalls += 1;
          return { version: requestedVersion, jarPath: join(root, "fake-server.jar") };
        }
      } as any
    );
    await writeFile(join(root, "fake-server.jar"), "stub", "utf8");

    // Two concurrent callers must share a single in-flight load (loadLocks),
    // so the underlying server jar is resolved (and data generated) only once.
    const [first, second] = await Promise.all([
      service.getRegistryData({ version }),
      service.getRegistryData({ version })
    ]);

    assert.equal(resolveServerJarCalls, 1);
    assert.deepEqual(first.registries, ["minecraft:block"]);
    assert.deepEqual(second.registries, ["minecraft:block"]);
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
});

test("RegistryService evicts the coldest version once the in-memory cache bound is exceeded", async () => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-lru-"));
  const config = buildTestConfig(root);

  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  await installFakeJava(binDir, REGISTRY_GEN_JAVA);

  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;

  try {
    const resolveCalls = new Map<string, number>();
    const service = new RegistryService(
      config,
      {
        async resolveServerJar(requestedVersion: string) {
          resolveCalls.set(requestedVersion, (resolveCalls.get(requestedVersion) ?? 0) + 1);
          return { version: requestedVersion, jarPath: join(root, "fake-server.jar") };
        }
      } as any
    );
    await writeFile(join(root, "fake-server.jar"), "stub", "utf8");

    // The registryCache caps at 8 entries; loading 9 distinct versions evicts
    // the coldest (first-inserted) one.
    const versions = Array.from({ length: 9 }, (_, i) => `9.0.${i}`);
    for (const version of versions) {
      await service.getRegistryData({ version });
    }
    for (const version of versions) {
      assert.equal(resolveCalls.get(version), 1, `first load generates ${version} once`);
    }

    const coldVersion = versions[0]!;
    const hotVersion = versions[versions.length - 1]!;

    // Remove the on-disk snapshots so a cache miss is forced to regenerate
    // (which calls resolveServerJar again). This distinguishes an in-memory
    // cache hit from a miss.
    await rm(join(config.cacheDir, "registries", coldVersion), { recursive: true, force: true });
    await rm(join(config.cacheDir, "registries", hotVersion), { recursive: true, force: true });

    // The hottest version is still cached in memory: no regeneration despite the
    // deleted disk snapshot.
    await service.getRegistryData({ version: hotVersion });
    assert.equal(resolveCalls.get(hotVersion), 1, "hot version served from in-memory cache");

    // The coldest version was evicted: with no cache entry and no disk snapshot,
    // it must regenerate.
    await service.getRegistryData({ version: coldVersion });
    assert.equal(resolveCalls.get(coldVersion), 2, "cold version was evicted and regenerated");
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
});

async function unknownRegistryError(registry: string): Promise<{ error: unknown; version: string }> {
  const root = await mkdtemp(join(tmpdir(), "registry-service-unknown-"));
  const config = buildTestConfig(root);
  const version = "1.20.1";
  const registryDir = join(config.cacheDir, "registries", version);
  await mkdir(registryDir, { recursive: true });
  await writeFile(
    join(registryDir, "registries.json"),
    JSON.stringify({ "minecraft:block": { entries: { "minecraft:stone": { protocol_id: 1 } } } }),
    "utf8"
  );
  const service = new RegistryService(config, {} as any);
  try {
    await service.getRegistryData({ version, registry });
  } catch (error) {
    return { error, version };
  }
  assert.fail("expected an unknown registry error");
}

test("unknown registry error keeps code, message and details and names the listing call", async () => {
  const { error, version } = await unknownRegistryError("minecraft:nope");
  assert.ok(isAppError(error));
  assert.equal(error.code, ERROR_CODES.SOURCE_NOT_FOUND);
  assert.equal(error.message, `Registry "minecraft:nope" not found for version "${version}".`);
  const details = error.details as Record<string, unknown>;
  assert.equal(details.version, version);
  assert.equal(details.registry, "minecraft:nope");
  assert.deepEqual(details.available, ["minecraft:block"]);
  assert.match(String(details.nextAction), /get-registry-data/);
  assert.match(String(details.nextAction), /includeData: false/);
  assert.doesNotMatch(String(details.nextAction), /tags are data files/i);
  assert.deepEqual(details.suggestedCall, {
    tool: "get-registry-data",
    params: { version, includeData: false }
  });

  const suggestedParams = (details.suggestedCall as { params: unknown }).params;
  const parsedCall = getRegistryDataSchema.parse(suggestedParams);
  assert.equal("registry" in parsedCall, false);
  assert.equal(parsedCall.includeData, false);
  assert.equal(parsedCall.version, version);

  const problem = mapErrorToProblem(error, "req-unknown-registry", { tool: "get-registry-data" });
  assert.equal(problem.code, ERROR_CODES.SOURCE_NOT_FOUND);
  assert.equal(problem.detail, `Registry "minecraft:nope" not found for version "${version}".`);
  assert.deepEqual(problem.hints, [details.nextAction]);
  assert.deepEqual(problem.suggestedCall, {
    tool: "get-registry-data",
    params: { version, includeData: false }
  });
});

test("unknown registry error for a tags path says tags are data files read with get-artifact-file", async () => {
  const { error } = await unknownRegistryError("minecraft:tags/damage_type");
  assert.ok(isAppError(error));
  assert.equal(error.code, ERROR_CODES.SOURCE_NOT_FOUND);
  const nextAction = String((error.details as Record<string, unknown>).nextAction);
  assert.match(nextAction, /includeData: false/);
  assert.match(nextAction, /Tags are data files, not registries/);
  assert.match(nextAction, /get-artifact-file/);
  assert.match(nextAction, /data\/<namespace>\/tags\/<registry>\/<name>\.json/);
  const problem = mapErrorToProblem(error, "req-unknown-tags", { tool: "get-registry-data" });
  assert.match(String(problem.hints?.[0]), /Tags are data files/);
});

test("unknown registry error with a name merely containing tags gets no tags sentence", async () => {
  const { error } = await unknownRegistryError("minecraft:block_tags/x");
  assert.ok(isAppError(error));
  assert.doesNotMatch(String((error.details as Record<string, unknown>).nextAction), /tags are data files/i);
});

/**
 * A fake `java` (POSIX only) that logs "start <label>" and "end <label>" lines.
 * Run as the data generator (it is given `--output`), it is labelled
 * "registry", runs FAKE_REGISTRY_RUN_MS, writes a valid registries.json and
 * exits; on SIGTERM it exits after FAKE_REGISTRY_TERM_MS. Run through
 * runJavaProcess, its arguments after `-jar <jar>` are the label and how long
 * it runs.
 */
async function installSlotLoggingJava(root: string): Promise<{ binDir: string; events: () => Promise<string[]> }> {
  const binDir = join(root, "bin");
  const logPath = join(root, "events.log");
  await mkdir(binDir, { recursive: true });
  await writeFile(logPath, "", "utf8");
  await writeFile(
    join(binDir, "java"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const outputIndex = args.lastIndexOf("--output");
const generator = outputIndex >= 0;
const label = generator ? "registry" : args[args.indexOf("-jar") + 2];
const runMs = Number(generator ? process.env.FAKE_REGISTRY_RUN_MS : args[args.indexOf("-jar") + 3]);
const log = (event) => fs.appendFileSync(${JSON.stringify(logPath)}, event + " " + label + "\\n");
process.on("SIGTERM", () => {
  setTimeout(() => { log("end"); process.exit(143); }, Number(process.env.FAKE_REGISTRY_TERM_MS ?? 0));
});
// The parent can deliver SIGTERM immediately after it sees this event.
log("start");
setTimeout(() => {
  if (generator) {
    const registryPath = path.join(args[outputIndex + 1], "reports", "registries.json");
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    fs.writeFileSync(registryPath, JSON.stringify({ "minecraft:block": { entries: { "minecraft:stone": { protocol_id: 1 } } } }));
  }
  log("end");
  process.exit(0);
}, runMs);
`,
    "utf8"
  );
  await chmod(join(binDir, "java"), 0o755);
  return {
    binDir,
    events: async () => (await readFile(logPath, "utf8")).split("\n").filter((line) => line.length > 0)
  };
}

function registryServiceFor(root: string): RegistryService {
  return new RegistryService(
    buildTestConfig(root),
    {
      async resolveServerJar(requestedVersion: string) {
        return { version: requestedVersion, jarPath: join(root, "fake-server.jar") };
      }
    } as any
  );
}

async function withEnv<T>(values: Record<string, string>, task: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await task();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Resolves with "stuck" when `pending` has not settled within `ms`. */
async function settlesWithin<T>(pending: Promise<T>, ms: number): Promise<T | "stuck"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([pending, new Promise<"stuck">((resolve) => { timer = setTimeout(() => resolve("stuck"), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

test("registry data generation and another Java process run one at a time", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-java-slot-"));
  const fake = await installSlotLoggingJava(root);
  await writeFile(join(root, "fake-server.jar"), "stub", "utf8");
  const service = registryServiceFor(root);
  await withEnv({ PATH: `${fake.binDir}${delimiter}${process.env.PATH ?? ""}`, FAKE_REGISTRY_RUN_MS: "400" }, async () => {
    const [registry, decompile] = await Promise.all([
      service.getRegistryData({ version: "1.20.1" }),
      runJavaProcess({ jarPath: join(root, "tool.jar"), args: ["decompile", "400"], timeoutMs: 10_000 })
    ]);
    assert.deepEqual(registry.registries, ["minecraft:block"]);
    assert.equal(decompile.exitCode, 0);
    const events = await fake.events();
    assert.equal(events.length, 4, JSON.stringify(events));
    // Whichever starts first ends before the other starts.
    assert.equal(events[1], events[0]!.replace("start", "end"), JSON.stringify(events));
    assert.equal(events[3], events[2]!.replace("start", "end"), JSON.stringify(events));

    // The generator gave the slot back when it exited.
    const after = await settlesWithin(
      runJavaProcess({ jarPath: join(root, "tool.jar"), args: ["after", "50"], timeoutMs: 5_000 }),
      5_000
    );
    assert.notEqual(after, "stuck");
  });
});

test("registry data generation that cannot start gives the Java slot back", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-java-slot-nostart-"));
  const fake = await installSlotLoggingJava(root);
  await writeFile(join(root, "fake-server.jar"), "stub", "utf8");
  const emptyBin = join(root, "empty-bin");
  await mkdir(emptyBin, { recursive: true });
  await withEnv({ PATH: emptyBin }, async () => {
    await assert.rejects(
      () => registryServiceFor(root).getRegistryData({ version: "1.20.1" }),
      (error: unknown) => isAppError(error) && error.code === ERROR_CODES.JAVA_UNAVAILABLE
    );
  });
  await withEnv({ PATH: `${fake.binDir}${delimiter}${process.env.PATH ?? ""}` }, async () => {
    const after = await settlesWithin(
      runJavaProcess({ jarPath: join(root, "tool.jar"), args: ["after", "50"], timeoutMs: 5_000 }),
      5_000
    );
    assert.notEqual(after, "stuck", "a generator that never started must not keep the Java slot");
  });
});

test("registry data generation that times out keeps the Java slot until its process has exited", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-java-slot-timeout-"));
  const fake = await installSlotLoggingJava(root);
  await writeFile(join(root, "fake-server.jar"), "stub", "utf8");
  await withEnv(
    { PATH: `${fake.binDir}${delimiter}${process.env.PATH ?? ""}`, FAKE_REGISTRY_RUN_MS: "60000", FAKE_REGISTRY_TERM_MS: "500" },
    async () => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const generation = registryServiceFor(root).getRegistryData({ version: "1.20.1" });
      const failed = assert.rejects(generation, (error: unknown) =>
        isAppError(error) && error.code === ERROR_CODES.REGISTRY_GENERATION_FAILED && /timed out/.test(error.message)
      );
      while (!(await fake.events()).includes("start registry")) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      // The generator's five-minute limit passes; it is asked to stop and takes 500 ms to exit.
      t.mock.timers.tick(5 * 60 * 1000);
      const next = runJavaProcess({ jarPath: join(root, "tool.jar"), args: ["next", "50"], timeoutMs: 10_000 });
      await failed;
      assert.equal((await next).exitCode, 0);
      assert.deepEqual(await fake.events(), ["start registry", "end registry", "start next", "end next"]);
    }
  );
});

test("registry data generation that ignores the stop request is killed and gives the Java slot back", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "registry-service-java-slot-kill-"));
  const fake = await installSlotLoggingJava(root);
  await writeFile(join(root, "fake-server.jar"), "stub", "utf8");
  await withEnv(
    { PATH: `${fake.binDir}${delimiter}${process.env.PATH ?? ""}`, FAKE_REGISTRY_RUN_MS: "60000", FAKE_REGISTRY_TERM_MS: "60000" },
    async () => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const failed = assert.rejects(registryServiceFor(root).getRegistryData({ version: "1.20.1" }));
      while (!(await fake.events()).includes("start registry")) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      t.mock.timers.tick(5 * 60 * 1000);
      const next = runJavaProcess({ jarPath: join(root, "tool.jar"), args: ["next", "50"], timeoutMs: 10_000 });
      await failed;
      // The grace period after the stop request passes; the generator is killed.
      t.mock.timers.tick(3_000);
      assert.equal((await next).exitCode, 0);
      assert.deepEqual(await fake.events(), ["start registry", "start next", "end next"]);
    }
  );
});
