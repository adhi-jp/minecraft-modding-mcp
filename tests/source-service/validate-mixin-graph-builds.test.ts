import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test, { type TestContext } from "node:test";

import { CallScope, runInCallScope } from "../../src/call-scope.ts";
import { MappingService } from "../../src/mapping-service.ts";
import { SourceService } from "../../src/source-service.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { buildTestConfig, createVersionServiceStub, writeLoomTinyCache } from "../helpers/mapping-service-fixtures.ts";
import { createJar } from "../helpers/zip.ts";

const version = "1.21.8";

async function fixture(t: TestContext, loom: boolean) {
  const root = await mkdtemp(join(tmpdir(), "mixin-graphs-"));
  const config = buildTestConfig(root, { maxMappingGraphCache: 16 });
  const service = new SourceService(config);
  t.after(async () => {
    service.db.close();
    await rm(root, { recursive: true, force: true });
  });
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {
    "a.class": buildClassFile({ internalName: "a" }),
    "b.class": buildClassFile({ internalName: "b" })
  });
  t.mock.method(service.versionService, "resolveVersionJar", async () => ({ version, jarPath }));
  const intermediary = "tiny\t2\t0\tofficial\tintermediary\nc\ta\tinter/A\nc\tb\tinter/B";
  const yarn = "tiny\t2\t0\tintermediary\tnamed\nc\tinter/A\tnet/minecraft/Local\nc\tinter/B\tnet/minecraft/Remote";
  if (loom) await writeLoomTinyCache(root, [
    "tiny\t2\t0\tofficial\tintermediary\tnamed",
    "c\ta\tinter/A\tnet/minecraft/Local"
  ].join("\n"), version);
  const jar = async (name: string, content: string) => {
    const path = join(root, name);
    await createJar(path, { "mappings/mappings.tiny": content });
    return readFile(path);
  };
  const officialJar = await jar("intermediary.jar", intermediary);
  const namedJar = await jar("yarn.jar", yarn);
  const metadata = createVersionServiceStub();
  const builds = t.mock.method(metadata, "resolveVersionMappings");
  const mappings = new MappingService(config, metadata, async input => {
    const url = String(input);
    if (url.endsWith(".xml")) return new Response(`<version>${version}+build.1</version>`);
    return new Response(url.includes("/intermediary/") ? officialJar : namedJar);
  }, { heapSizeLimitBytes: 1 });
  Object.assign(service, { mappingService: mappings });
  const validate = async (names: string[]) => {
    const paths = await Promise.all(names.map(async (name, i) => {
      const path = join(root, `${name}${i}.java`);
      await writeFile(path, `@Mixin(targets = "net.minecraft.${name}")\nclass ${name}Mixin {}`);
      return path;
    }));
    return service.validateMixin({
      input: { mode: "paths", paths }, version, projectPath: root, gradleUserHome: root,
      mapping: "yarn", sourcePriority: "loom-first", reportMode: "full"
    });
  };
  return { builds, validate, service, root };
}

for (const [mapping, release] of [["mojang", version], ["obfuscated", version], ["mojang", "26.1"]] as const) {
  test(`a partial ${mapping} check on ${release} uses one pass without Loom mappings`, async t => {
    const { service, builds, root } = await fixture(t, true);
    const passes = t.mock.method(service, "validateMixinSingle");
    const output = await service.validateMixin({
      input: { mode: "inline", source: [
        '@Mixin(targets = "a")',
        "class ProbeMixin {",
        '  @Inject(method = "/ti.*/", at = @At("HEAD"))',
        "  private void before() {}",
        "}"
      ].join("\n") },
      version: release, mapping, projectPath: root, gradleUserHome: root, reportMode: "full"
    });
    const single = output.results[0]?.result;
    assert.equal(single?.validationStatus, "partial");
    assert.equal(passes.mock.callCount(), 1);
    assert.equal(builds.mock.callCount(), release === version ? 1 : 0);
    assert.equal(single.provenance?.appliedSourcePriority, "loom-first");
    assert.ok(single.warnings.every(w => !w.includes("Retrying validate-mixin")));
  });
}

test("a Loom mapping miss on the last target cannot start a retry at the source deadline", async t => {
  const { service, builds, root } = await fixture(t, true);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const passes = t.mock.method(service, "validateMixinSingle");
  const output = await service.validateMixin({
    input: { mode: "inline", source: '@Mixin(targets = "net.minecraft.Remote")\nclass RemoteMixin {}' },
    version, mapping: "yarn", projectPath: root, gradleUserHome: root, reportMode: "full"
  }, {
    __testHooks: {
      afterResolve: async () => { elapsed += 90_000; },
      beforeTargetIter: async () => { elapsed += 5_000; }
    }
  });
  const single = output.results[0]?.result;
  assert.equal(single?.validationStatus, "partial");
  assert.equal(single.summary.degradedReason, undefined);
  assert.equal(passes.mock.callCount(), 1);
  assert.equal(builds.mock.callCount(), 1);
  assert.ok(single.warnings.every(w => !w.includes("Retrying validate-mixin")));
});

test("a Maven graph built at the deadline leaves the Loom mapping issue intact", async t => {
  const { service, builds, root } = await fixture(t, true);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const output = await service.validateMixin({
    input: { mode: "inline", source: '@Mixin(targets = "net.minecraft.Remote")\nclass RemoteMixin {}' },
    version, mapping: "yarn", projectPath: root, gradleUserHome: root, reportMode: "full"
  }, {
    __testHooks: { afterMappingHealth: async () => { elapsed += 47_500; } }
  });
  const single = output.results[0].result!;
  assert.equal(builds.mock.callCount(), 2);
  assert.equal(single.provenance?.appliedSourcePriority, "loom-first");
  assert.deepEqual(single.issues.map(issue => issue.kind), ["target-mapping-failed"]);
  assert.equal(single.summary.degradedReason, undefined);
  assert.match(single.warnings[0], /Retry failed: .*ran out of time/i);
});

test("a missing Yarn target with only Maven mappings needs one pass", async t => {
  const { builds, validate } = await fixture(t, false);
  const result = await runInCallScope(new CallScope(), () => validate(["Missing", "Local", "Absent"]));
  assert.equal(builds.mock.callCount(), 1);
  assert.deepEqual(result.results.map(r => r.result?.validationStatus), ["partial", "full", "partial"]);
  assert.ok(result.results.every(r => r.result?.provenance?.appliedSourcePriority === "loom-first"));
  assert.ok(result.warnings.every(w => !w.includes("Retrying validate-mixin")));
});

test("a call builds each graph once across Yarn retries, even when only one graph fits", async t => {
  const { builds, validate } = await fixture(t, true);
  const scope = new CallScope();
  await runInCallScope(scope, async () => {
    const output = await validate(["Remote", "Local", "Missing", "Remote"]);
    assert.equal(builds.mock.callCount(), 2);
    assert.deepEqual(output.results.map(r => [
      r.result?.className, r.result?.validationStatus, r.result?.provenance?.appliedSourcePriority,
      r.result?.warnings.filter(w => w.includes("Retrying validate-mixin")).length
    ]), [
      ["RemoteMixin", "full", "maven-first", 1],
      ["LocalMixin", "full", "loom-first", 0],
      ["MissingMixin", "partial", "maven-first", 1],
      ["RemoteMixin", "full", "maven-first", 1]
    ]);
    await Promise.all([validate(["Absent"]), validate(["Other"])]);
    assert.equal(builds.mock.callCount(), 2);
  });
  assert.equal(scope.sharedWork.size, 0);
  await validate(["Remote", "Remote", "Remote"]);
  assert.equal(builds.mock.callCount(), 4, "a direct service batch gets its own call lifetime");
});

test("validateMixinSingle fills in the caches that a direct caller leaves out", async t => {
  const { service, root } = await fixture(t, true);
  const classMappings = new Map();
  const result = await service.validateMixinSingle({
    version, mapping: "yarn", projectPath: root, gradleUserHome: root, batchCaches: { classMappings },
    source: '@Mixin(targets = "net.minecraft.Local")\nclass LocalMixin {}'
  });
  assert.equal(result.validationStatus, "full");
  assert.equal(classMappings.size, 1);
});
