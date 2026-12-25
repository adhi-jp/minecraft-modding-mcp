import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { buildClassFile, code } from "../helpers/classfile.ts";
import { stubClientJarWithMappings } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "service-mixin-injections-"));
  const jarPath = join(root, "client.jar");
  const service = new SourceService(buildTestConfig(root));
  t.after(async () => {
    service.db.close();
    await rm(root, { recursive: true, force: true });
  });
  await createJar(jarPath, {
    "a.class": buildClassFile({ internalName: "a", superInternalName: "b", methods: [
      { name: "t", descriptor: "(Lc;)Z", attributes: [code(({ member }) => [
        ...member(0xb6, "a", "e", "(Lc;I)Z"), ...member(0xb6, "a", "e", "(Lc;I)Z"),
        ...member(0xb4, "a", "f", "Lc;"), 0xac
      ])] },
      { name: "p", descriptor: "(Lc;)V", attributes: [code(({ member }) => [
        ...member(0xb7, "b", "e", "(Lc;I)Z"), 0xb1
      ])] },
      { name: "d", descriptor: "(ZLs;Lx;)V", attributes: [code(() => [0xb1])] },
      { name: "lambda$t$0", descriptor: "()V", accessFlags: 0x100a, attributes: [code(({ member }) => [
        ...member(0xb9, "java/lang/Runnable", "run", "()V"), 0xb1
      ])] },
      { name: "lambda$t$1", descriptor: "()V", accessFlags: 0x100a, attributes: [code(({ member }) => [
        ...member(0xb8, "java/lang/System", "gc", "()V"), 0xb1
      ])] },
      { name: "u", descriptor: "(Lz;)V", attributes: [code(({ member }) => [
        ...member(0xb8, "a", "unknown", "()V"), ...member(0xb8, "z", "missing", "(Lz;)Z"), 0xb1
      ])] }
    ] }),
    "b.class": buildClassFile({ internalName: "b",
      fields: [{ name: "f", descriptor: "Lc;", accessFlags: 1 }],
      methods: [{ name: "e", descriptor: "(Lc;I)Z", accessFlags: 1 }] })
  });
  await stubClientJarWithMappings(service, "1.21", jarPath, [
    "net.minecraft.HopperBlockEntity -> a:",
    "    boolean tryMoveItems(net.minecraft.Level) -> t",
    "    void parent(net.minecraft.Level) -> p",
    "    void checkFallDamage(boolean,net.minecraft.BlockState,net.minecraft.BlockPos) -> d",
    "    void incomplete(z) -> u",
    "    void mappedBody() -> lambda$t$0",
    "net.minecraft.Base -> b:",
    "    boolean ejectItems(net.minecraft.Level,int) -> e",
    "    net.minecraft.Level level -> f",
    "net.minecraft.Level -> c:",
    "net.minecraft.BlockState -> s:",
    "net.minecraft.BlockPos -> x:"
  ].join("\n"));
  const reads = t.mock.method(service.explorerService, "getInstructionReader");
  const lookups = t.mock.method(service.mappingService, "lookupMethodStrict");
  const run = async (method: string, at: string,
    parameters = method === selector ? "CallbackInfoReturnable<Boolean> ci" : "CallbackInfo ci",
    loader?: string, annotation = "Inject") => {
    if (loader) {
      await mkdir(join(root, "META-INF"), { recursive: true });
      if (loader.includes("fabric")) await writeFile(join(root, "fabric.mod.json"), "{}");
      if (loader.includes("forge")) {
        await writeFile(join(root, "META-INF", loader.includes("neoforge") ? "neoforge.mods.toml" : "mods.toml"), "");
      }
    }
    const source = `import net.minecraft.HopperBlockEntity;
import net.minecraft.Level;
@Mixin(HopperBlockEntity.class)
class M {
  @${annotation}(method = "${method}", at = @At(${at}))
  void onMove(${parameters}) {}
}`;
    reads.mock.resetCalls();
    lookups.mock.resetCalls();
    const output = await service.validateMixin({
      version: "1.21", mapping: "mojang", input: { mode: "inline", source },
      ...(loader ? { projectPath: root } : {})
    });
    assert.ok(output.results[0].result, output.results[0].error);
    assert.equal(reads.mock.callCount(), at === '"HEAD"' ? 0 : 1);
    const calleeLookups = lookups.mock.calls.filter(({ arguments: [query] }) => query.name === "e" && query.owner === "b");
    assert.ok(calleeLookups.length <= 1, "repeated references share the inherited name lookup");
    return output.results[0].result!;
  };
  return Object.assign(run, { service, jarPath, root, reads });
}

const selector = "tryMoveItems(Lnet/minecraft/Level;)Z";
const current = "Lnet/minecraft/HopperBlockEntity;ejectItems(Lnet/minecraft/Level;I)Z";
const previous = current.replace("I)", "Lnet/minecraft/BlockPos;Lnet/minecraft/BlockState;Lnet/minecraft/HopperBlockEntity;)");
const invoke = (target: string) => `value="INVOKE", target="${target}"`;

test("an ownerless call can identify an exact caller but never lists other overloads", async t => {
  const run = await setup(t);
  const [miss] = (await run("checkFallDamage", invoke("ejectItems(I)V"))).issues;
  assert.equal(miss.kind, "injection-point-not-found");
  assert.doesNotMatch(miss.message, /Other calls|tryMoveItems|\.parent/);
  const [exact] = (await run("checkFallDamage", invoke("ejectItems(Lnet/minecraft/Level;I)Z"))).issues;
  assert.match(exact.message, /matching instruction.*tryMoveItems.*\.parent/);
});

test("an overload called in another method names the caller and descriptor in the requested mapping", async t => {
  const run = await setup(t);
  const [issue] = (await run("checkFallDamage", invoke(previous))).issues;
  assert.equal(issue.kind, "injection-point-not-found");
  assert.ok(issue.message.includes("." + selector.split("(")[0]), issue.message);
  assert.ok(issue.message.includes(current), issue.message);
  assert.doesNotMatch(issue.message, /\.parent|Select it/);
});

test("a removed overload absent from mappings suggests the actual inherited call on the bytecode owner", async t => {
  const run = await setup(t);
  const result = await run(selector, invoke(previous), "Level level, CallbackInfoReturnable<Boolean> ci");
  assert.equal(result.validationStatus, "invalid", JSON.stringify(result.issues));
  const [issue] = result.issues;
  assert.equal(issue.kind, "injection-point-not-found");
  assert.equal(issue.confidence, "definite");
  assert.ok(issue.message.includes(previous));
  assert.deepEqual(issue.suggestions, [current]);
  const base = current.replace("HopperBlockEntity", "Base");
  for (const good of [
    await run(selector, invoke(current)), await run("parent", invoke(base)),
    await run(selector, 'value="FIELD", target="Lnet/minecraft/HopperBlockEntity;level:Lnet/minecraft/Level;"')
  ]) {
    assert.deepEqual(good.issues, []);
    assert.equal(good.unchecked, undefined);
  }
  assert.equal((await run(selector, invoke(base))).issues[0]?.kind, "injection-point-not-found");
});

test("uncertain member and class translations only block findings they can affect", async t => {
  const run = await setup(t);
  const unknown = await run("incomplete", invoke("someMethod()V"), "Level level, CallbackInfo ci");
  assert.deepEqual(unknown.issues, []);
  assert.deepEqual(unknown.unchecked, { injectionPoints: 1, handlerParameters: 1 });
  const uncertainOwner = await run("incomplete", invoke("Lnet/minecraft/Level;test(Lnet/minecraft/BlockPos;)Z"));
  assert.equal(uncertainOwner.unchecked?.injectionPoints, 1);
  assert.deepEqual(uncertainOwner.issues, []);
  const otherOwner = await run("incomplete", invoke("Lnet/minecraft/Level;test()V"));
  assert.equal(otherOwner.issues[0]?.kind, "injection-point-not-found");
  const unrelated = await run("incomplete", invoke(previous));
  assert.equal(unrelated.issues[0]?.kind, "injection-point-not-found");
});

test("the current fall damage signature rejects a stale double in a real class file", async t => {
  const run = await setup(t);
  const result = await run("checkFallDamage", '"HEAD"', "double d, boolean b, BlockState s, BlockPos p, CallbackInfo ci");
  assert.equal(result.issues[0]?.kind, "handler-parameters-mismatch");
  assert.match(result.issues[0].message, /\(boolean, BlockState, BlockPos\)/);
  assert.equal(result.issues[0].severity, "error");
});

for (const loader of ["forge", "neoforge", "fabric + forge", "fabric + neoforge"]) {
  test(`${loader} patches leave both findings uncertain`, async t => {
    const run = await setup(t);
    const result = await run(selector, invoke(previous), "boolean b, CallbackInfo ci", loader);
    assert.equal(result.validationStatus, "partial");
    assert.deepEqual(result.issues.map(i => i.kind).sort(), ["handler-parameters-mismatch", "injection-point-not-found"]);
    for (const issue of result.issues) {
      assert.equal(issue.severity, "warning");
      assert.equal(issue.confidence, "uncertain");
      assert.match(issue.message, /patches.*not checked/i);
    }
  });
}

test("a loader class in the instruction owner or descriptor signals patches without project detection", async t => {
  const run = await setup(t);
  const redirect = await run(selector, invoke("Lnet/neoforged/bus/api/IEventBus;post(Ljava/lang/Object;)V"),
    "Object event", undefined, "Redirect");
  assert.deepEqual(redirect.issues.map(i => [i.kind, i.severity, i.confidence]),
    [["injection-point-not-found", "warning", "uncertain"]]);
  for (const target of ["container()Lnet/minecraftforge/items/ContainerOrHandler;",
    "post([Lnet/fabricmc/api/Event;)V", "net.neoforged.bus.api.IEventBus.post()V"]) {
    const result = await run(selector, invoke(target), "boolean b, CallbackInfoReturnable<Boolean> ci");
    assert.equal(result.validationStatus, "partial", target);
    assert.deepEqual(result.issues.map(i => i.kind), ["handler-parameters-mismatch", "injection-point-not-found"]);
    for (const issue of result.issues) {
      assert.equal(issue.severity, "warning");
      assert.equal(issue.confidence, "uncertain");
      assert.match(issue.message, /patches.*not checked/i);
    }
  }
  const ordinary = await run(selector, invoke("Lother/net/fabricmc/api/Event;post()V"), undefined, "fabric");
  assert.equal(ordinary.issues[0]?.severity, "error");
});

test("a mapped lambda selector uses its mapped name and an unmapped lambda says so", async t => {
  const run = await setup(t);
  const [mapped] = (await run(selector, invoke("Ljava/lang/Runnable;run()V"))).issues;
  assert.match(mapped.message, /call.*moved.*lambda/i);
  assert.match(mapped.message, /method\s*=\s*"mappedBody"/);
  const [unmapped] = (await run(selector, invoke("Ljava/lang/System;gc()V"))).issues;
  assert.match(unmapped.message, /call.*moved.*lambda/i);
  assert.match(unmapped.message, /lambda\$t\$1/);
  assert.match(unmapped.message, /no mapped name/i);
  assert.match(unmapped.message, /method\s*=\s*"lambda\$t\$1"/);
});

test("a loader-scope injector warning states uncertainty about the finding", async t => {
  const { service, jarPath, root } = await setup(t);
  await mkdir(join(root, "META-INF"), { recursive: true });
  await writeFile(join(root, "META-INF", "neoforge.mods.toml"), "");
  Object.assign(service, {
    resolveArtifact: async () => ({ binaryJarPath: jarPath, mappingApplied: "obfuscated", warnings: [] })
  });
  const output = await service.validateMixin({
    version: "1.21", mapping: "mojang", scope: "loader", projectPath: root, reportMode: "full",
    input: { mode: "inline", source: `@Mixin(net.minecraft.HopperBlockEntity.class) class M {
      @Inject(method="checkFallDamage", at=@At("HEAD")) void wrong(CallbackInfoReturnable ci) {}
    }` }
  });
  const result = output.results[0].result!;
  assert.equal(result.provenance?.appliedScope, "loader");
  assert.deepEqual(result.issues.map(issue => [issue.kind, issue.severity, issue.confidence]),
    [["handler-parameters-mismatch", "warning", "uncertain"]]);
  assert.match(result.issues[0].confidenceReason ?? "", /whether NeoForge patches affect this finding/i);
});

test("a completed target at the source deadline does not start injector checks", async t => {
  const { service, reads } = await setup(t);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const output = await service.validateMixin({
    version: "1.21", mapping: "mojang",
    input: { mode: "inline", source: `@Mixin(net.minecraft.HopperBlockEntity.class) class M {
      @Inject(method="checkFallDamage", at=@At(value="INVOKE", target="absent()V")) void hook(CallbackInfo ci) {}
    }` }
  }, {
    __testHooks: { beforeTargetIter: async () => { elapsed = 95_000; } }
  });
  const result = output.results[0].result!;
  assert.equal(result.targetOutcomes?.[0].status, "ok");
  assert.equal(result.summary.degradedReason, undefined);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.unchecked, { injectionPoints: 1, handlerParameters: 1 });
  assert.equal(reads.mock.callCount(), 0);
});
