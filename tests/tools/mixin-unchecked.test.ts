import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { mixinValidateSpec, projectValidateSpec } from "../../src/tools/families/validation.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import { DETAIL_LEVELS } from "../../src/tools/schemas.ts";
import { buildClassFile, code } from "../helpers/classfile.ts";
import { stubClientJarWithMappings } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

test("the mixin tool description gives exclusive input forms, version and mapping requirements and the blocked outcome", () => {
  const { description } = mixinValidateSpec;
  assert.ok(description.length <= 400);
  assert.match(description, /bytecode.*@Inject parameters.*INVOKE and FIELD targets.*unchecked/);
  assert.match(description, /exactly one of source, paths, configPaths or discover:true/);
  assert.match(description, /Without projectPath, version and mapping are required.*read from the project.*blocked/);
});

test("the project tool description covers access files, file status and unresolved project defaults", () => {
  const { description } = projectValidateSpec;
  assert.ok(description.length <= 400);
  assert.match(description, /Loom workspace.*access wideners.*access transformers on request.*each file's status/);
  assert.match(description, /unchecked.*version and mapping default to the project's.*blocked.*Long-running/);
});

test("the mixin reference explains patched targets, callback and opcode checks, restrictions and lambda selectors", async () => {
  const reference = await readFile("docs/tool-reference.md", "utf8");
  const section = reference.split("### `mixin-validate`")[1].split("\n### ")[0];
  for (const term of ["net/neoforged/", "net/minecraftforge/", "net/fabricmc/", "multiple loaders",
    "CallbackInfoReturnable", "void", "opcode", "args", "locals", "ordinal", "slice", "mapped name"]) {
    assert.ok(section.includes(term), term);
  }
});

async function fixture(t: test.TestContext) {
  const projectPath = await mkdtemp(join(tmpdir(), "catalog-mixin-unchecked-"));
  const config = buildTestConfig(projectPath);
  const services = new SourceService(config);
  t.after(async () => {
    services.db.close();
    await rm(projectPath, { recursive: true, force: true });
  });
  const jarPath = join(projectPath, "client.jar");
  await createJar(jarPath, { "A.class": buildClassFile({
    internalName: "A", methods: [{ name: "tick", descriptor: "()V", attributes: [code(() => [0xb1])] }]
  }) });
  await stubClientJarWithMappings(services, "1.21", jarPath);
  Object.assign(services, { probeMinecraftArtifact: async () => ({ artifactId: "a", mappingApplied: "obfuscated", warnings: [] }) });
  const runtime = { services, heavyGate: heavyToolExecutionGate, isHeavy: () => false, recordToolCall: () => {}, sqlitePath: config.sqlitePath };
  return { projectPath, runtime };
}

test("standard detail explains both injector findings", async t => {
  const { runtime } = await fixture(t);
  const source = `@Mixin(A.class) class Stale {
    @Inject(method="tick", at=@At(value="INVOKE", target="gone")) void onTick(int i, CallbackInfo ci) {}
  }`;
  const reply = await runCatalogTool(mixinValidateSpec, {
    source, version: "1.21", mapping: "obfuscated", detail: "standard"
  }, runtime);
  type Issue = { kind: string; explanation: string };
  const { items } = (reply.structuredContent as { result: { validation: { items: { issues: Issue[] }[] } } }).result.validation;
  const [handler, point] = items[0].issues;
  assert.equal(handler.kind, "handler-parameters-mismatch");
  assert.equal(point.kind, "injection-point-not-found");
  assert.match(handler.explanation, /callback/i);
  assert.match(point.explanation, /@At.*instruction/i);
});

for (const detail of DETAIL_LEVELS) {
  test(`both validation tools preserve unchecked counts at ${detail}, including passing items`, async t => {
    const { projectPath, runtime } = await fixture(t);
    const resources = join(projectPath, "src/main/resources");
    const sources = join(projectPath, "src/main/java/example");
    await mkdir(resources, { recursive: true });
    await mkdir(sources, { recursive: true });
    const configPath = join(resources, "test.mixins.json");
    await writeFile(configPath, JSON.stringify({ package: "example", mixins: ["First", "Second", "Checked"] }));
    await writeFile(join(projectPath, "gradle.properties"), "minecraft_version=1.21");
    for (const [name, declaration] of [
      ["First", '@Redirect(method="tick", at=@At("NEW")) void run() {}'],
      ["Second", '@Inject(method="tick", at=@At("LOAD")) void run() {}'],
      ["Checked", '@Inject(method="tick", at=@At("HEAD")) void run(CallbackInfo ci) {}']
    ]) {
      await writeFile(join(sources, name + ".java"), `@Mixin(A.class) class ${name} {\n  ${declaration}\n}`);
    }
    const failing = join(resources, "failing.mixins.json");
    await writeFile(failing, JSON.stringify({ package: "example", mixins: ["Stale"] }));
    await writeFile(join(sources, "Stale.java"), `@Mixin(A.class)
class Stale {
  @Inject(method="tick", at=@At("STORE")) void run(int x, CallbackInfo ci) {}
  @Redirect(method="tick", at=@At(value="INVOKE", target="gone")) void redirect() {}
}`);
    const input = { projectPath, version: "1.21", mapping: "obfuscated", detail };
    const mixins = await runCatalogTool(mixinValidateSpec, { ...input, configPaths: [configPath] }, runtime);
    const project = await runCatalogTool(projectValidateSpec, { ...input, discover: ["mixins"] }, runtime);
    type Item = { path: string; status: string; unchecked?: object; issues: { kind: string }[] };
    const items = (mixins.structuredContent as { result: { validation: { items: Item[] } } }).result.validation.items;
    const configs = (project.structuredContent as { result: { project: { items: Item[] } } }).result.project.items;
    assert.deepEqual(items.map(i => i.status), ["ok", "ok", "ok"]);
    assert.deepEqual(items.map(i => i.unchecked), [
      { injectionPoints: 1, handlerParameters: 1 }, { injectionPoints: 1, handlerParameters: 1 }, undefined
    ]);
    assert.ok(!("unchecked" in items[2]));
    const passing = configs.find(item => item.path === configPath)!;
    const invalid = configs.find(item => item.path === failing)!;
    assert.equal(passing.status, "ok");
    assert.deepEqual(passing.unchecked, { injectionPoints: 2, handlerParameters: 2 });
    assert.equal(invalid.status, "invalid");
    assert.deepEqual(invalid.unchecked, { injectionPoints: 1, handlerParameters: 1 });
    if (detail !== "summary") {
      assert.deepEqual(invalid.issues.map(i => i.kind), ["handler-parameters-mismatch", "injection-point-not-found"]);
    }
  });
}
