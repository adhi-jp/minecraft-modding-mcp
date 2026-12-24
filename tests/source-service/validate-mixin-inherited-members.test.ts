import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { stubClientJarWithMappings } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

const source = [
  "import net.minecraft.server.level.ServerPlayer;",
  "@Mixin(ServerPlayer.class)",
  "abstract class PlayerMixin {",
  '  @Inject(method = "getX()D", at = @At("HEAD"))',
  "  private void onGetX() {}",
  "  @Shadow protected int age;",
  "}"
].join("\n");

async function setup(fail = false, base = "b", unmapped?: string) {
  const root = await mkdtemp(join(tmpdir(), "service-inherited-mixin-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {});
  const service = new SourceService(buildTestConfig(root));
  const reads: string[] = [];
  await stubClientJarWithMappings(service, "1.21", jarPath, [
    "net.minecraft.server.level.ServerPlayer -> a:",
    "    void tick() -> t",
    `net.minecraft.world.entity.Entity -> ${base}:`,
    ...(unmapped === "x" ? [] : ["    double getX() -> x"]),
    "    int age -> y"
  ].join("\n"));
  Object.assign(service, {
    explorerService: {
      async getSignature({ fqn, includeInherited }: { fqn: string; includeInherited?: boolean }) {
        if (includeInherited) {
          reads.push(fqn);
          if (fail) throw new Error("hierarchy unavailable");
        }
        const member = (ownerFqn: string, name: string, jvmDescriptor: string) => ({
          ownerFqn, name, jvmDescriptor, javaSignature: "", accessFlags: 1, isSynthetic: false
        });
        return {
          constructors: [],
          methods: [member("a", "t", "()V"), ...(includeInherited ? [member(base, "x", "()D")] : [])],
          fields: includeInherited ? [member(base, "y", "I")] : [],
          warnings: includeInherited ? ["extra read"] : []
        };
      }
    }
  });
  return { service, root, reads };
}

const options = { version: "1.21", mapping: "mojang", reportMode: "full" } as const;

test("only misses read the hierarchy, once for a shared target, with names remapped to the mixin", async () => {
  const { service, root, reads } = await setup();
  const hit = await service.validateMixin({
    ...options, input: { mode: "inline", source: source.replace("getX()D", "tick").replace("  @Shadow protected int age;", "") }
  });
  assert.equal(hit.results[0].result?.valid, true);
  assert.deepEqual(reads, []);

  const paths = [join(root, "PlayerMixin.java"), join(root, "OtherMixin.java")];
  await writeFile(paths[0], source);
  await writeFile(paths[1], source.replace("PlayerMixin", "OtherMixin"));
  const batch = await service.validateMixin({ ...options, input: { mode: "paths", paths } });
  assert.deepEqual(reads, ["a"]);
  for (const { result } of batch.results) {
    assert.ok(result);
    assert.equal(result.validationStatus, "invalid");
    assert.equal(result.summary.definiteErrors, 2);
    assert.match(result.issues[0].message, /getX.*must target "net\.minecraft\.world\.entity\.Entity"/);
    assert.match(result.issues[1].message, /age.*net\.minecraft\.world\.entity\.Entity.*superclass/);
    assert.ok(!result.warnings.includes("extra read"));
  }
});

test("a failed hierarchy read leaves the original errors and target outcome intact", async () => {
  const { service, reads } = await setup(true);
  const batch = await service.validateMixin({ ...options, input: { mode: "inline", source } });
  const result = batch.results[0].result!;
  assert.deepEqual(reads, ["a"]);
  assert.equal(result.targetOutcomes?.[0].status, "ok");
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.issues.map(i => i.message), [
    'Method "getX" not found in target class "ServerPlayer". (descriptor: ()D)',
    'Field "age" not found in target class "ServerPlayer" (0 field(s) available).'
  ]);
});

test("injectors, shadows, accessors and invokers explain inherited members without changing verdicts", async () => {
  const root = await mkdtemp(join(tmpdir(), "service-inherited-annotations-"));
  const jarPath = join(root, "client.jar");
  const { buildClassFile } = await import("../helpers/classfile.ts");
  await createJar(jarPath, {
    "example/Child.class": buildClassFile({
      internalName: "example/Child", superInternalName: "example/Base", interfaceInternalNames: ["example/Actions"],
      methods: [{ name: "move", descriptor: "(I)V", accessFlags: 1 }]
    }),
    "example/Base.class": buildClassFile({
      internalName: "example/Base",
      fields: [{ name: "age", descriptor: "I", accessFlags: 4 }, { name: "hidden", descriptor: "I", accessFlags: 2 }],
      methods: [
        { name: "move", descriptor: "()V", accessFlags: 1 },
        { name: "getX", descriptor: "()D", accessFlags: 1 },
        { name: "<init>", descriptor: "()V", accessFlags: 1 }
      ]
    }),
    "example/Actions.class": buildClassFile({
      internalName: "example/Actions", accessFlags: 0x0601,
      methods: [{ name: "act", descriptor: "()V", accessFlags: 1 }]
    })
  });
  const service = new SourceService(buildTestConfig(root));
  await stubClientJarWithMappings(service, "1.21", jarPath);
  const batch = await service.validateMixin({
    ...options, mapping: "obfuscated",
    input: { mode: "inline", source: [
      "import example.Child;",
      "@Mixin(Child.class)",
      "abstract class ChildMixin {",
      '  @Inject(method = "move()V", at = @At("HEAD"))',
      "  private void onMove() {}",
      '  @Redirect(method = "act", at = @At("INVOKE"))',
      "  private void onAct() {}",
      '  @Inject(method = "getX()I", at = @At("HEAD"))',
      "  private void wrongDescriptor() {}",
      '  @Inject(method = "<init>()V", at = @At("RETURN"))',
      "  private void onInit() {}",
      "  @Shadow protected abstract double shadow$getX();",
      "  @Shadow private int hidden;",
      "  @Accessor public abstract int getAge();",
      "  @Invoker public abstract double invokeGetX();",
      "}"
    ].join("\n") }
  });
  const result = batch.results[0].result!;
  const issues = result.issues;
  assert.equal(result.summary.membersMissing, 8, JSON.stringify(issues));
  assert.ok(issues.every(i => i.severity === "error" && i.confidence === "definite"));
  assert.deepEqual(issues.map(i => i.kind), [
    "descriptor-mismatch", "method-not-found", "method-not-found", "method-not-found",
    "method-not-found", "field-not-found", "field-not-found", "method-not-found"
  ]);
  assert.match(issues[0].message, /move.*must target "example\.Base"/);
  assert.match(issues[1].message, /act.*must target "example\.Actions"/);
  assert.match(issues[4].message, /does not declare.*getX.*example\.Base.*[Ss]hadow.*superclass/);
  assert.match(issues[6].message, /age.*must target "example\.Base"/);
  assert.match(issues[7].message, /getX.*must target "example\.Base"/);
  for (const index of [2, 3, 5]) assert.doesNotMatch(issues[index].message, /example\.Base/);
});

test("a declaring class can keep its name across namespaces when its members change names", async () => {
  const { service } = await setup(false, "net.minecraft.world.entity.Entity");
  const batch = await service.validateMixin({ ...options, input: { mode: "inline", source } });
  const result = batch.results[0].result!;
  assert.match(result.issues[0].message, /getX.*must target "net\.minecraft\.world\.entity\.Entity"/);
  assert.match(result.issues[1].message, /age.*net\.minecraft\.world\.entity\.Entity.*superclass/);
});

test("an inherited member whose name has no translation is not offered under its runtime name", async () => {
  const { service, reads } = await setup(false, "b", "x");
  const batch = await service.validateMixin({
    ...options, input: { mode: "inline", source: source.replace("getX()D", "x()D") }
  });
  const result = batch.results[0].result!;
  assert.deepEqual(reads, ["a"]);
  assert.equal(result.issues[0].message, 'Method "x" not found in target class "ServerPlayer". (descriptor: ()D)');
  assert.match(result.issues[1].message, /age.*net\.minecraft\.world\.entity\.Entity.*superclass/);
});

test("a merged intermediary jar supplies synthetic inherited methods with Tiny descriptors in runtime names", async t => {
  const { buildClassFile } = await import("../helpers/classfile.ts");
  const { createLoomService } = await import("../helpers/mapping-service-fixtures.ts");
  const { root, service: mappingService } = await createLoomService("inherited-merged-", [
    "tiny\t2\t0\tofficial\tintermediary\tnamed",
    "c\ta\tinter/A\tnet/minecraft/Player",
    "c\tb\tinter/B\tnet/minecraft/Base",
    "\tm\t(La;)V\tg\tmethod_1\tmove"
  ].join("\n"));
  const jarPath = join(root, "merged.jar");
  await createJar(jarPath, {
    "inter/A.class": buildClassFile({ internalName: "inter/A", superInternalName: "inter/B" }),
    "inter/B.class": buildClassFile({
      internalName: "inter/B", methods: [{ name: "method_1", descriptor: "(Linter/A;)V", accessFlags: 0x1041 }]
    })
  });
  const service = new SourceService(buildTestConfig(root));
  t.after(() => service.db.close());
  Object.assign(service, {
    mappingService,
    resolveArtifact: async () => ({ binaryJarPath: jarPath, mappingApplied: "intermediary", warnings: [] })
  });
  const batch = await service.validateMixin({
    ...options, version: "1.21.10", scope: "merged", mapping: "yarn", projectPath: root, gradleUserHome: root,
    input: { mode: "inline", source: [
      "import net.minecraft.Player;",
      "@Mixin(Player.class)",
      "abstract class PlayerMixin {",
      '  @Inject(method = "move(Lnet/minecraft/Player;)V", at = @At("HEAD"))',
      "  private void onMove() {}",
      "}"
    ].join("\n") }
  });
  assert.match(batch.results[0].result!.issues[0].message, /must target "net.minecraft.Base"/);
});
