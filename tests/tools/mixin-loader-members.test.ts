import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { registerToolSchema } from "../../src/tool-schema-registry.ts";
import { mixinValidateSpec, projectValidateSpec } from "../../src/tools/families/validation.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import { DETAIL_LEVELS } from "../../src/tools/schemas.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { stubClientJarWithMappings } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

for (const spec of [mixinValidateSpec, projectValidateSpec]) registerToolSchema(spec.name, spec.inputSchema);

const source = `package example;
import net.minecraft.ui.*;
@Mixin(Panel.class)
class M {
  @Inject(method = "onCreate", at = @At("HEAD")) void onCreate(CallbackInfo ci) {}
  @Shadow int size;
  @Accessor int getOffset();
  @Invoker void callRedraw();
}`;

async function fixture(t: test.TestContext) {
  const projectPath = await mkdtemp(join(tmpdir(), "mixin-loader-"));
  const config = buildTestConfig(projectPath);
  const services = new SourceService(config);
  t.after(async () => {
    services.db.close();
    await rm(projectPath, { recursive: true, force: true });
  });
  const jarPath = join(projectPath, "client.jar");
  const patched = join(projectPath, "patched.jar");
  const panel = "net/minecraft/ui/Panel";
  await createJar(jarPath, {
    [panel + ".class"]: buildClassFile({
      internalName: panel, superInternalName: "net/minecraft/ui/Base", methods: [{ name: "draw", descriptor: "()V" }]
    }),
    "net/minecraft/ui/Base.class": buildClassFile({
      internalName: "net/minecraft/ui/Base", fields: [{ name: "size", descriptor: "I", accessFlags: 1 }]
    }),
    "example/External.class": buildClassFile({ internalName: "example/External" })
  });
  await createJar(patched, { [panel + ".class"]: buildClassFile({
    internalName: panel, methods: [{ name: "onCreate", descriptor: "()V" }]
  }) });
  await stubClientJarWithMappings(services, "1.21", jarPath);
  Object.assign(services, {
    probeMinecraftArtifact: async () => ({ artifactId: "a", mappingApplied: "obfuscated", warnings: [] }),
    resolveArtifact: async () => ({ binaryJarPath: patched, mappingApplied: "obfuscated", warnings: [] })
  });
  const resources = join(projectPath, "src/main/resources");
  const java = join(projectPath, "src/main/java/example");
  await mkdir(join(resources, "META-INF"), { recursive: true });
  await mkdir(java, { recursive: true });
  await writeFile(join(resources, "test.mixins.json"), JSON.stringify({ package: "example", mixins: ["M"] }));
  await writeFile(join(java, "M.java"), source);
  await writeFile(join(projectPath, "gradle.properties"), "minecraft_version=1.21");
  const runtime = { services, heavyGate: heavyToolExecutionGate, isHeavy: () => false, recordToolCall: () => {}, sqlitePath: config.sqlitePath };
  return { projectPath, resources, runtime };
}

type Issue = { kind: string; severity: string; confidence: string; message: string };
type Report = { status: string; items: { issues?: Issue[]; errors?: string[] }[] };
type Reply = {
  result: { validation: Report; project: Report };
  meta: { nextActions?: { tool: string; params: Record<string, unknown> }[] };
};

const version = { version: "1.21", mapping: "obfuscated" };

test("overload errors and optional or alternative warnings each offer a patched jar retry", async t => {
  const { projectPath, resources, runtime } = await fixture(t);
  await writeFile(join(resources, "META-INF/neoforge.mods.toml"), "");
  for (const [selector, status, kind] of [
    ['"draw(I)V"', "invalid", "descriptor-mismatch"],
    ['"draw(I)V", require=0', "partial", "descriptor-mismatch"],
    ['"missing", require=0', "partial", "method-not-found"],
    ['{"draw", "draw(I)V"}', "partial", "descriptor-mismatch"],
    ['{"oldDraw", "draw"}', "partial", "method-not-found"]
  ]) {
    const source = `@Mixin(net.minecraft.ui.Panel.class) class M {
      @Inject(method=${selector}, at=@At("HEAD")) void onDraw(CallbackInfo ci) {}
    }`;
    await writeFile(join(projectPath, "src/main/java/example/M.java"), source);
    const input = { ...version, projectPath, detail: "standard" };
    const inline = (await runCatalogTool(mixinValidateSpec, { ...input, source }, runtime)).structuredContent as Reply;
    const project = (await runCatalogTool(projectValidateSpec, { ...input, discover: ["mixins"] }, runtime)).structuredContent as Reply;
    for (const [reply, report] of [[inline, inline.result.validation], [project, project.result.project]] as const) {
      assert.equal(report.status, status, selector);
      const [item] = report.items;
      assert.deepEqual(item.issues?.map(i => [i.kind, i.severity, i.confidence]),
        [[kind, status === "invalid" ? "error" : "warning", "likely"]], selector);
      assert.match(item.issues![0].message, /NeoForge patches were not checked.*vanilla jar.*scope.*"loader"/);
      assert.equal(reply.meta.nextActions?.filter(action => action.params.scope === "loader").length, 1);
    }
  }
});

test("a filtered optional warning does not trigger a loader scan", async t => {
  const { projectPath, runtime } = await fixture(t);
  const detection = t.mock.method(runtime.services.workspaceMappingService, "detectProjectLoader");
  const source = `@Mixin(net.minecraft.ui.Panel.class) class M {
    @Inject(method="absent", require=0, at=@At("HEAD")) void h(CallbackInfo ci) {}
  }`;
  const output = await runtime.services.validateMixin({
    version: "1.21", mapping: "obfuscated", projectPath, minSeverity: "error", input: { mode: "inline", source }
  });
  assert.deepEqual(output.results[0].result?.issues, []);
  assert.equal(detection.mock.callCount(), 0);
});

test("loader detection waits for a finding that can depend on patches", async t => {
  const { projectPath, runtime } = await fixture(t);
  const detection = t.mock.method(runtime.services.workspaceMappingService, "detectProjectLoader");
  const check = async (target: string, body: string) => {
    const source = `@Mixin(${target}.class) class M {
      ${body}
    }`;
    const output = await runtime.services.validateMixin({
      version: "1.21", mapping: "obfuscated", projectPath, input: { mode: "inline", source }
    });
    assert.ok(output.results[0].result, output.results[0].error);
    return output.results[0].result!;
  };
  const panel = "net.minecraft.ui.Panel";
  assert.equal((await check(panel, '@Inject(method="draw", at=@At("HEAD")) void h(CallbackInfo ci) {}')).validationStatus, "full");
  assert.equal((await check(panel, '@Inject(method=UNKNOWN, at=@At("HEAD")) void h() {}')).issues[0].category, "parse");
  assert.equal((await check("example.External", "@Shadow int missing;")).issues[0].kind, "field-not-found");
  assert.equal((await check("example.Missing", "")).issues[0].kind, "validation-incomplete");
  assert.equal((await check(panel, '@Inject(method="draw{}", at=@At("HEAD")) void h(CallbackInfo ci) {}')).issues[0].severity, "warning");
  assert.equal(detection.mock.callCount(), 0);
  await check(panel, "@Shadow int missing;");
  assert.equal(detection.mock.callCount(), 1);
});

for (const detail of DETAIL_LEVELS) {
  test(`both tools offer one patched-jar retry for missing members at ${detail} in a multi-loader project`, async t => {
    const { projectPath, resources, runtime } = await fixture(t);
    await writeFile(join(resources, "META-INF/neoforge.mods.toml"), "");
    await writeFile(join(resources, "fabric.mod.json"), "{}");
    const input = { ...version, projectPath, detail };
    const inline = { ...input, source };
    const discover = { ...input, discover: ["mixins"], scope: "vanilla" };
    const mixin = (await runCatalogTool(mixinValidateSpec, inline, runtime)).structuredContent as Reply;
    const project = (await runCatalogTool(projectValidateSpec, discover, runtime)).structuredContent as Reply;
    for (const [reply, report, tool, params] of [
      [mixin, mixin.result.validation, "mixin-validate", inline],
      [project, project.result.project, "project-validate", discover]
    ] as const) {
      assert.equal(report.status, "invalid");
      const [item] = report.items;
      if (tool === "project-validate") {
        assert.equal(item.errors?.length, 4);
        for (const error of item.errors!) assert.match(error, /NeoForge.*vanilla jar.*scope.*"loader"/i);
      }
      if (tool === "mixin-validate" || detail !== "summary") {
        assert.deepEqual(item.issues?.map(i => i.kind), ["method-not-found", "field-not-found", "field-not-found", "method-not-found"]);
        assert.match(item.issues![1].message, /net\.minecraft\.ui\.Base/);
        for (const issue of item.issues!) {
          assert.equal(issue.severity, "error");
          assert.equal(issue.confidence, "likely");
          assert.match(issue.message, /NeoForge.*vanilla jar.*scope.*"loader".*patched/i);
        }
      }
      const retries = reply.meta.nextActions?.filter(action => action.params.scope === "loader");
      assert.equal(retries?.length, 1);
      assert.equal(retries[0].tool, tool);
      assert.deepEqual(retries[0].params, { ...params, scope: "loader" });
    }
  });
}

test("only a Forge project checked against vanilla gets patch advice for a missing Minecraft class", async t => {
  const { projectPath, resources, runtime } = await fixture(t);
  const missing = "@Mixin(net.minecraft.ui.Missing.class) class M {}";
  const check = async (input: object) =>
    (await runCatalogTool(mixinValidateSpec, { ...version, detail: "standard", source: missing, ...input }, runtime)).structuredContent as Reply;
  await writeFile(join(resources, "fabric.mod.json"), "{}");
  const fabric = await check({ projectPath });
  await rm(join(resources, "fabric.mod.json"));
  await writeFile(join(resources, "META-INF/mods.toml"), "");
  const forge = await check({ projectPath });
  assert.equal(forge.result.validation.status, "invalid");
  const [issue] = forge.result.validation.items[0].issues!;
  assert.equal(issue.kind, "target-not-found");
  assert.equal(issue.confidence, "likely");
  assert.match(issue.message, /Forge.*vanilla jar.*scope.*"loader"/i);
  assert.ok(forge.meta.nextActions?.some(action => action.params.scope === "loader"));

  const patched = await check({ projectPath, source, scope: "loader" });
  assert.equal(patched.result.validation.items[0].issues?.length, 3);
  const outside = await check({ projectPath, source: source.replace("Panel.class", "example.External.class") });
  for (const reply of [fabric, await check({}), patched, outside, await check({ projectPath, scope: "loader" })]) {
    for (const error of reply.result.validation.items[0].issues!) {
      assert.equal(error.confidence, "definite");
      assert.doesNotMatch(error.message, /patches|vanilla jar/i);
    }
    assert.ok(!reply.meta.nextActions?.some(action => action.params.scope === "loader"));
  }
});
