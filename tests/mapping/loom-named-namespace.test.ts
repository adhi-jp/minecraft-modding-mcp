import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { CallScope, runInCallScope } from "../../src/call-scope.ts";
import { MappingService } from "../../src/mapping-service.ts";
import type { LoadedGraph } from "../../src/mapping/internal-types.ts";
import { namespacePath } from "../../src/mapping/lookup.ts";
import { loadTinyPairsFromLoom } from "../../src/mapping/loaders/tiny-loom.ts";
import {
  buildTestConfig, createVersionServiceStub, writeFabricLoomTinyCache, writeLoomTinyCache
} from "../helpers/mapping-service-fixtures.ts";
import { createJar } from "../helpers/zip.ts";

const version = "1.21.8";
const client = "https://example.test/client.txt";
const mappings = [
  "game.Launcher -> a:",
  "    game.Launcher instance() -> b",
  "game.Region -> c:",
  "game.User -> d:",
  "game.Shared -> game.Shared:",
  "game.Moved -> game.Moved:",
  "game.Kept -> game.Kept:"
].join("\n");
const loom = [
  "tiny\t2\t0\tofficial\tintermediary\tnamed",
  "c\tgame/Kept\tgame/Kept\tgame/Kept",
  "c\td\tinter/D\tlayer/Player",
  "c\ta\tinter/A\tgame/Launcher",
  "\tm\t()La;\tb\tmethod_1\tinstance",
  "c\tc\tinter/C\tgame/Region",
  "c\tgame/Moved\tinter/Relocated\tgame/Moved"
].join("\n");
const yarn = [
  "tiny\t2\t0\tintermediary\tnamed",
  "c\tinter/A\tcustom/Client",
  "\tm\t()Linter/A;\tmethod_1\tgetClient",
  "c\tinter/Relocated\tcustom/Relocated",
  "c\tgame/Shared\tcustom/Shared"
].join("\n");
const intermediary = "tiny\t2\t0\tofficial\tintermediary\nc\ta\tinter/A\nc\tc\tinter/Preferred";
const fromMojang = { kind: "class", name: "game.Launcher", sourceMapping: "mojang" } as const;
const checkYarn = { kind: "class", name: "custom.Client", sourceMapping: "yarn" } as const;
const method = {
  owner: "game.Launcher", name: "instance", descriptor: "()Lgame/Launcher;",
  sourceMapping: "mojang", targetMapping: "yarn"
} as const;

async function fixture(t: TestContext, options: {
  local?: string | null;
  offline?: boolean;
  yarnDownload?: () => Promise<void>;
  noClient?: boolean;
  priority?: "loom-first" | "maven-first";
  yarnStatus?: number;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "loom-named-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const query = { version, gradleUserHome: root };
  if (options.local !== null) await writeFabricLoomTinyCache(root, options.local ?? loom, version);
  const jar = async (name: string, content: string) => {
    const path = join(root, name);
    await createJar(path, { "mappings/mappings.tiny": content });
    return readFile(path);
  };
  const intermediaryJar = await jar("intermediary.jar", intermediary);
  const yarnJar = await jar("yarn.jar", yarn);
  const calls: string[] = [];
  const metadata = createVersionServiceStub(options.noClient ? undefined : client);
  const builds = t.mock.method(metadata, "resolveVersionMappings");
  const service = new MappingService(buildTestConfig(root, {
    mappingSourcePriority: options.priority ?? "loom-first"
  }), metadata, async input => {
    const url = String(input);
    if (url === client) return new Response(mappings);
    calls.push(url);
    if (options.offline) throw new Error("Maven is offline");
    if (url.includes("/intermediary/")) return new Response(intermediaryJar);
    if (url.endsWith(".xml")) return new Response(`<version>${version}+build.2</version>`);
    await options.yarnDownload?.();
    if (options.yarnStatus) return new Response(null, { status: options.yarnStatus });
    return new Response(yarnJar);
  });
  const graphCache = (service as unknown as {
    graphCache: Map<string, { graph: LoadedGraph; estimatedBytes: number }>
  }).graphCache;
  return { query, service, calls, builds, cacheEntry: () => [...graphCache.values()][0]! };
}

test("a layered Mojang file keeps intermediary lookups local and concurrent Yarn requests complete that graph once", async t => {
  const { service, query, calls, builds, cacheEntry } = await fixture(t);
  const local = await service.findMapping({ ...query, ...fromMojang, targetMapping: "intermediary" });
  assert.equal(local.resolvedSymbol?.symbol, "inter.A");
  assert.deepEqual(local.warnings, []);
  assert.deepEqual(calls, []);
  const { graph, estimatedBytes } = cacheEntry();
  assert.equal(namespacePath(graph, "mojang", "yarn"), undefined);
  const [checked, exact, mapped, matrix, health] = await Promise.all([
    service.checkSymbolExists({ ...query, ...checkYarn }),
    service.resolveMethodMappingExact({ ...query, ...method }),
    service.findMapping({ ...query, ...checkYarn, targetMapping: "mojang" }),
    service.getClassApiMatrix({ ...query, classNameMapping: "mojang", className: fromMojang.name }),
    service.checkMappingHealth({ ...query, requestedMapping: "yarn" })
  ]);
  assert.equal(checked.status, "resolved");
  assert.equal(exact.resolvedSymbol?.symbol, "custom.Client.getClient()Lcustom/Client;");
  assert.equal(mapped.resolvedSymbol?.symbol, "game.Launcher");
  assert.equal(matrix.rows[0]?.yarn?.symbol, "custom.Client");
  assert.equal(matrix.rows[0]?.completeness, true);
  assert.equal(health.tinyMappingsAvailable, true);
  assert.equal(calls.filter(url => url.endsWith(".xml")).length, 1);
  assert.equal(calls.filter(url => url.includes("/intermediary/")).length, 0);
  assert.equal(builds.mock.callCount(), 1);
  assert.equal(cacheEntry().graph, graph);
  assert.ok(cacheEntry().estimatedBytes > estimatedBytes);
  const preferred = await service.findMapping({ ...query, ...fromMojang, name: "game.Region", targetMapping: "intermediary" });
  assert.equal(preferred.resolvedSymbol?.symbol, "inter.C");
});

for (const local of [loom, null]) {
  test(`one Maven attempt per call during an outage ${local ? "beside Mojang Loom" : "without Loom"}`, async t => {
    const { service, query, calls, builds } = await fixture(t, { local, offline: true });
    const batch = () => runInCallScope(new CallScope(), async () => {
      for (let round = 0; round < 3; round++) {
        const replies = await Promise.all(Array.from({ length: 4 }, () =>
          service.checkSymbolExists({ ...query, ...checkYarn })));
        for (const reply of replies) assert.equal(reply.status, "mapping_unavailable");
      }
      const matrix = await service.getClassApiMatrix({ ...query, classNameMapping: "yarn", className: checkYarn.name });
      assert.deepEqual(matrix.rows, []);
      assert.equal(matrix.classIdentity.yarn, checkYarn.name);
      assert.ok(matrix.warnings.length > 0);
    });
    for (let call = 1; call <= 2; call++) {
      await batch();
      assert.equal(calls.filter(url => url.endsWith(".xml")).length, call);
      // Metadata and both Yarn jar URLs, plus both intermediary jars without Loom.
      assert.equal(calls.length, call * (local ? 3 : 5));
      assert.equal(builds.mock.callCount(), local ? 1 : call);
    }
  });
}

test("a local graph can finish and evict the graph waiting for its Yarn jar", async t => {
  const started = Promise.withResolvers<void>();
  const download = Promise.withResolvers<void>();
  const { service, query, cacheEntry } = await fixture(t, {
    yarnDownload: () => {
      started.resolve();
      return download.promise;
    }
  });
  const pending = service.checkSymbolExists({ ...query, ...checkYarn });
  await started.promise;
  const original = cacheEntry().graph;
  const local = service.checkSymbolExists({
    ...query, projectPath: query.gradleUserHome, kind: "class", name: "inter.A", sourceMapping: "intermediary"
  });
  const timer = setTimeout(() => download.resolve(), 2000);
  try {
    assert.equal((await Promise.race([local, download.promise]))?.status, "resolved");
    assert.notEqual(cacheEntry().graph, original);
  } finally {
    clearTimeout(timer);
    download.resolve();
    await Promise.all([local, pending]);
  }
  assert.equal((await pending).status, "resolved");
  assert.equal(cacheEntry().graph.recordsByTarget.has("yarn"), false);
});

test("intermediary existence checks return intermediary descriptors before and after loading Yarn", async t => {
  const { service, query } = await fixture(t);
  const check = (signatureMode: "exact" | "name-only") => service.checkSymbolExists({
    ...query, kind: "method", owner: "inter.A", name: "method_1", sourceMapping: "intermediary",
    signatureMode, descriptor: signatureMode === "exact" ? "()Linter/A;" : undefined
  });
  const before = [await check("exact"), await check("name-only")];
  assert.equal((await service.checkSymbolExists({ ...query, ...checkYarn })).status, "resolved");
  const after = [await check("exact"), await check("name-only")];
  for (const result of [...before, ...after]) {
    assert.equal(result.resolvedSymbol?.descriptor, "()Linter/A;");
    assert.deepEqual(result.candidates.map(c => c.symbol), ["inter.A.method_1()Linter/A;"]);
  }
});

test("Yarn existence checks return Yarn descriptors", async t => {
  const { service, query } = await fixture(t);
  for (const descriptor of [undefined, "()Lcustom/Client;"]) {
    const result = await service.checkSymbolExists({
      ...query, kind: "method", owner: "custom.Client", name: "getClient", sourceMapping: "yarn",
      descriptor, signatureMode: descriptor ? "exact" : "name-only"
    });
    assert.equal(result.resolvedSymbol?.descriptor, "()Lcustom/Client;");
  }
});

test("a Maven-first fallback is shared until the next call and its warning clears when Yarn recovers", async t => {
  const options = { priority: "maven-first" as const, offline: true };
  const { service, query, calls } = await fixture(t, options);
  const check = () => service.checkSymbolExists({ ...query, ...checkYarn });
  await runInCallScope(new CallScope(), async () => {
    const local = await service.checkSymbolExists({ ...query, kind: "class", name: "inter.A", sourceMapping: "intermediary" });
    assert.equal(local.status, "resolved");
    assert.match(local.warnings.join(" "), /Used Loom cache/);
    assert.equal((await check()).status, "mapping_unavailable");
  });
  const attempts = calls.filter(url => url.endsWith(".xml")).length;
  options.offline = false;
  const recovered = await runInCallScope(new CallScope(), check);
  assert.equal(recovered.status, "resolved");
  assert.deepEqual(recovered.warnings, []);
  assert.equal(attempts, 1);
});

test("unchanged names are completed using renames from both sources", async t => {
  const { service, query } = await fixture(t);
  const exists = async (sourceMapping: "intermediary" | "yarn", name: string) =>
    (await service.checkSymbolExists({ ...query, kind: "class", name, sourceMapping })).status;
  assert.equal(await exists("yarn", "custom.Shared"), "resolved");
  assert.equal(await exists("intermediary", "game.Moved"), "not_found");
  assert.equal(await exists("yarn", "game.Moved"), "not_found");
  assert.equal(await exists("yarn", "game.Shared"), "not_found");
  assert.equal(await exists("intermediary", "game.Shared"), "resolved");
  assert.equal(await exists("yarn", "game.Kept"), "resolved");
});

test("a transient Yarn outage is retried only on Yarn demand without rebuilding Loom or retaining a failed path", async t => {
  const options = { yarnStatus: 503 };
  const { service, query, calls, builds, cacheEntry } = await fixture(t, options);
  const lookup = () => service.findMapping({ ...query, ...fromMojang, targetMapping: "yarn" });
  const results = await Promise.all([lookup(), lookup(), service.checkSymbolExists({ ...query, ...checkYarn })]);
  for (const result of results) assert.equal(result.status, "mapping_unavailable");
  const { graph } = cacheEntry();
  const attempts = () => calls.filter(url => url.endsWith(".xml")).length;
  assert.equal(attempts(), 1);
  const local = await service.ensureMappingAvailable({ ...query, sourceMapping: "mojang", targetMapping: "intermediary" });
  assert.deepEqual(local.warnings, []);
  assert.equal(attempts(), 1);
  const stillOffline = await service.checkMappingHealth({ ...query, requestedMapping: "yarn" });
  assert.equal(stillOffline.tinyMappingsAvailable, false);
  assert.equal(attempts(), 2);
  assert.equal(cacheEntry().graph, graph);
  options.yarnStatus = 0;
  const recovered = await lookup();
  assert.equal(recovered.resolvedSymbol?.symbol, "custom.Client");
  assert.deepEqual(recovered.warnings, []);
  assert.equal(attempts(), 3);
  assert.equal(builds.mock.callCount(), 1);
  assert.equal(cacheEntry().graph, graph);
});

test("missing Yarn leaves an incomplete matrix and a single actionable warning only on requests that need it", async t => {
  const { service, query, calls, builds } = await fixture(t, { yarnStatus: 404 });
  const matrix = await service.getClassApiMatrix({ ...query, classNameMapping: "mojang", className: fromMojang.name });
  assert.equal(matrix.rows[0]?.completeness, false);
  assert.equal(matrix.rows[0]?.intermediary?.symbol, "inter.A");
  assert.equal(matrix.rows[0]?.yarn, undefined);
  assert.equal(matrix.warnings.length, 1);
  const warning = matrix.warnings[0]!;
  assert.ok(warning.includes(version));
  assert.match(warning, /Loom.*Mojang.*Yarn could not be loaded/);
  const attempted = calls.length;
  assert.ok(attempted > 0);
  for (const result of [
    await service.findMapping({ ...query, ...checkYarn, targetMapping: "mojang" }),
    await service.resolveMethodMappingExact({ ...query, ...method }),
    await service.checkSymbolExists({ ...query, ...checkYarn })
  ]) {
    assert.equal(result.status, "mapping_unavailable");
    assert.deepEqual(result.warnings, [warning]);
  }
  await assert.rejects(service.ensureMappingAvailable({ ...query, sourceMapping: "intermediary", targetMapping: "yarn" }),
    { code: "ERR_MAPPING_UNAVAILABLE", message: warning });
  const health = await service.checkMappingHealth({ ...query, requestedMapping: "yarn" });
  assert.equal(health.tinyMappingsAvailable, false);
  assert.equal(health.memberRemapAvailable, false);
  assert.deepEqual(health.degradations, [warning]);
  const local = await service.checkMappingHealth({ ...query, requestedMapping: "intermediary" });
  assert.equal(local.tinyMappingsAvailable, true);
  assert.deepEqual(local.degradations, []);
  assert.equal(calls.length, attempted);
  assert.equal(builds.mock.callCount(), 1);
});

test("Maven-first keeps Maven intermediary pairs and uses a local Yarn file after Maven supplies only intermediary", async t => {
  const local = [
    "tiny\t2\t0\tofficial\tintermediary\tnamed",
    "c\ta\tinter/A\tcustom/Client",
    "c\tc\tinter/C\tcustom/World",
    "c\td\tinter/D\tcustom/Player"
  ].join("\n");
  const { service, query, calls, builds } = await fixture(t, { local, priority: "maven-first", yarnStatus: 404 });
  const preferred = await service.findMapping({ ...query, ...fromMojang, name: "game.Region", targetMapping: "intermediary" });
  assert.equal(preferred.resolvedSymbol?.symbol, "inter.Preferred");
  const later = { ...query, kind: "class", name: "inter.D", sourceMapping: "intermediary" } as const;
  assert.equal((await service.checkSymbolExists(later)).status, "not_found");
  const attempted = calls.length;
  assert.equal((await service.checkSymbolExists({ ...query, ...checkYarn })).status, "resolved");
  assert.equal((await service.checkSymbolExists(later)).status, "resolved");
  const retained = await service.findMapping({
    ...query, kind: "class", sourceMapping: "obfuscated", targetMapping: "intermediary", name: "c"
  });
  assert.deepEqual(retained.candidates.map(c => c.symbol), ["inter.Preferred"]);
  assert.equal((await service.ensureMappingAvailable({
    ...query, sourceMapping: "obfuscated", targetMapping: "intermediary"
  })).provenance?.source, "maven");
  assert.equal(calls.length, attempted);
  assert.equal(builds.mock.callCount(), 1);
});

test("without client mappings, a distinctive class late in a rotated file identifies Mojang while preserving descriptor coordinates", async t => {
  const local = [
    "tiny\t2\t0\tintermediary\tnamed\tofficial",
    "c\tinter/A\tgame/Launcher\ta",
    "\tm\t()Linter/A;\tmethod_1\tinstance\tb",
    "\t\tc\tpadding\n".repeat(7000),
    "c\tinter/B\tnet/minecraft/client/Minecraft\tc"
  ].join("\n");
  const { query, service, calls } = await fixture(t, { noClient: true, local });
  const result = await service.resolveMethodMappingExact({
    ...query, sourceMapping: "intermediary", targetMapping: "obfuscated",
    owner: "inter.A", name: "method_1", descriptor: "()Linter/A;"
  });
  assert.equal(result.resolvedSymbol?.symbol, "a.b()La;");
  assert.deepEqual(calls, []);
  assert.equal((await service.checkSymbolExists({ ...query, ...checkYarn })).status, "resolved");
  assert.equal((await service.checkSymbolExists({ ...query, ...checkYarn, name: "game.Launcher" })).status, "not_found");
});

test("an explicit Mojang column identifies a layered named column even without client mappings", async t => {
  const local = [
    "tiny\t2\t0\tofficial\tmojang\tintermediary\tnamed",
    "c\ta\tgame/Launcher\tinter/A\tgame/Launcher",
    "c\tc\tgame/Region\tinter/C\tgame/Region",
    "c\td\tgame/User\tinter/D\tlayer/Player"
  ].join("\n");
  const { query } = await fixture(t, { noClient: true, local });
  const { pairs } = await loadTinyPairsFromLoom(version, undefined, query.gradleUserHome);
  assert.equal(pairs.has("intermediary->yarn"), false);
  assert.ok(pairs.get("mojang->intermediary")?.exact.has("game.User"));
  assert.ok(pairs.get("obfuscated->intermediary")?.exact.has("a"));
});

test("a Tiny file with only official and Yarn names does not make intermediary healthy", async t => {
  const { service, query, calls } = await fixture(t, {
    local: "tiny\t2\t0\tofficial\tyarn\nc\ta\tcustom/Client"
  });
  const health = await service.checkMappingHealth({ ...query, requestedMapping: "intermediary" });
  assert.equal(health.tinyMappingsAvailable, false);
  assert.equal(health.memberRemapAvailable, false);
  assert.deepEqual(calls, []);
});

test("unchanged classes do not outvote a Yarn rename beside an official-first Mojang file", async t => {
  const { service, query, calls } = await fixture(t);
  await writeFabricLoomTinyCache(query.gradleUserHome, [
    "tiny\t2\t0\tofficial\tintermediary\tnamed",
    "c\tgame/Kept\tgame/Kept\tgame/Kept",
    "c\tgame/Shared\tgame/Shared\tgame/Shared",
    "c\ta\tinter/A\tcustom/Client"
  ].join("\n"), version, "more.tiny");
  const result = await service.findMapping({ ...query, ...fromMojang, targetMapping: "yarn" });
  assert.deepEqual(result.candidates.map(c => c.symbol), ["custom.Client"]);
  assert.deepEqual(calls, []);
});

for (const order of ["mojang first", "yarn first", "different roots"]) {
  test(`local Yarn survives a competing Mojang rendering with intermediary first (${order})`, async t => {
    const rotated = [
      "tiny\t2\t0\tintermediary\tnamed\tofficial",
      "c\tinter/A\tcustom/Client\ta",
      "\tm\t()Linter/A;\tmethod_1\tgetClient\tb"
    ].join("\n");
    const { service, query, calls } = await fixture(t, { local: order === "yarn first" ? rotated : loom });
    if (order === "different roots") await writeLoomTinyCache(query.gradleUserHome, rotated, version);
    else await writeFabricLoomTinyCache(query.gradleUserHome, order === "yarn first" ? loom : rotated, version, "other.tiny");
    const input = { ...query, projectPath: query.gradleUserHome };
    const answer = await service.findMapping({ ...input, ...fromMojang, targetMapping: "yarn" });
    assert.deepEqual(answer.candidates.map(c => c.symbol), ["custom.Client"]);
    const exact = await service.resolveMethodMappingExact({ ...input, ...method });
    assert.equal(exact.resolvedSymbol?.symbol, "custom.Client.getClient()Lcustom/Client;");
    assert.deepEqual(calls, []);
  });
}
