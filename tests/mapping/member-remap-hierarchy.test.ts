import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { createLoomService, installGradleUserHomeIsolation } from "../helpers/mapping-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

installGradleUserHomeIsolation();

const version = "1.21.10";
const tiny = [
  "tiny\t2\t0\tofficial\tintermediary",
  "c\te\tnet/minecraft/Player",
  "c\ta\tnet/minecraft/Child",
  "\tm\t()V\tz\town",
  "\tm\t()V\t<init>\t<init>",
  "c\tb\tnet/minecraft/Parent",
  "c\tp/c\tnet/minecraft/Base",
  "\tm\t()V\tg\ttick",
  "\tm\t(La;)Lb;\tm\tmove",
  "\tm\t()Lb;\tv\tcreate",
  "\tm\t()V\ts\tshared",
  "\tm\t()V\th\thidden",
  "\tm\t()V\tk\tlocal",
  "\tm\t()V\td\tfirst",
  "\tm\t()D\tx\tgetX",
  "\tm\t()V\ty\tupdate",
  "\tf\tI\tf\tcount",
  "c\tq\tnet/minecraft/Leaf",
  "c\ti\tnet/minecraft/Face",
  "\tm\t()V\td\tsecond",
  "\tm\t()V\tr\trun",
  "c\tu\tnet/minecraft/Other",
  "\tm\t()V\tg\totherTick",
  "\tm\t(La;)Lb;\tm\totherMove",
  "\tm\t()La;\tv\totherCreate",
  "\tm\t()V\tr\totherRun",
  "\tm\t()V\tw\tforeign"
].join("\n");

function method(name: string, descriptor = "()V", accessFlags = 1) {
  return { name, descriptor, accessFlags };
}

async function fixture(t: TestContext) {
  const { root, service: mappingService } = await createLoomService("override-", tiny);
  const jarPath = join(root, "client.jar");
  const fields = [{ name: "f", descriptor: "I", accessFlags: 1 }];
  await createJar(jarPath, {
    "e.class": buildClassFile({
      internalName: "e", superInternalName: "b", methods: [method("g"), method("m", "(La;)Lb;", 0x1041)]
    }),
    "a.class": buildClassFile({
      internalName: "a", superInternalName: "b", interfaceInternalNames: ["i"], fields,
      methods: [
        method("g"), method("m", "(La;)Lb;", 0x1041), method("r"), method("v", "()La;"),
        method("s"), method("h"), method("k"), method("d"), method("w"), method("z"),
        method("privateMethod", "()V", 2), method("staticMethod", "()V", 9),
        method("<init>", "(Lb;)V"), method("<init>", "()V"), method("<clinit>", "()V", 8),
        method("close"), method("close", "(J)V"), method("compareTo", "(La;)I")
      ]
    }),
    "b.class": buildClassFile({ internalName: "b", superInternalName: "p/c", methods: [method("g"), method("y")] }),
    "p/c.class": buildClassFile({
      internalName: "p/c", fields,
      methods: [
        method("g"), method("m", "(La;)Lb;"), method("v", "()Lb;"), method("s", "()V", 9),
        method("h", "()V", 2), method("k", "()V", 0), method("d"), method("x", "()D"), method("y"), method("close")
      ]
    }),
    "q.class": buildClassFile({ internalName: "q", superInternalName: "n" }),
    "n.class": buildClassFile({ internalName: "n", superInternalName: "p/c", methods: [method("y"), method("<init>"), method("<clinit>", "()V", 8)] }),
    "i.class": buildClassFile({ internalName: "i", accessFlags: 0x0601, methods: [method("r"), method("d")] }),
    "closing.class": buildClassFile({
      internalName: "closing", interfaceInternalNames: ["java/lang/AutoCloseable"], methods: [method("w")]
    }),
    "broken.class": buildClassFile({ internalName: "broken", superInternalName: "missing", methods: [method("w")] })
  });
  const service = new SourceService(buildTestConfig(root));
  t.after(() => service.db.close());
  Object.assign(service, { mappingService });
  t.mock.method(service.versionService, "resolveVersionJar", async () => ({ version, jarPath }));
  const signature = t.mock.method(service.explorerService, "getSignature");
  const reads = () => signature.mock.calls.filter(c => c.arguments[0].includeInherited);
  const warnings: string[] = [];
  const remap = async (names: string[], fqn = "a") => {
    const sig = await service.explorerService.getSignature({ jarPath, fqn, access: "all", includeSynthetic: true });
    return service.remapSignatureMembers(
      [...sig.methods, ...sig.constructors].filter(m => names.includes(m.name)),
      "method", version, "obfuscated", "intermediary", undefined, warnings, root, root, jarPath
    );
  };
  return { service, root, remap, reads, warnings, jarPath };
}

test("overrides use the superclass or interface row, including bridges and projected descriptors", async t => {
  const { remap, reads, warnings, jarPath } = await fixture(t);
  const { members } = await remap(["g", "m", "r"]);
  assert.deepEqual(members.map(m => [m.ownerFqn, m.name, m.jvmDescriptor]), [
    ["net.minecraft.Child", "tick", "()V"],
    ["net.minecraft.Child", "move", "(Lnet/minecraft/Child;)Lnet/minecraft/Parent;"],
    ["net.minecraft.Child", "run", "()V"]
  ]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(reads().map(c => c.arguments[0].jarPath), [jarPath]);
});

test("constructors and class initializers have the same name in every namespace", async t => {
  const { service, remap, warnings } = await fixture(t);
  const lookup = t.mock.method(service.mappingService, "lookupMethodStrict");
  const { members, failedNames } = await remap(["<init>", "<clinit>"]);
  assert.deepEqual(members.map(m => [m.ownerFqn, m.name, m.jvmDescriptor]).sort(), [
    ["net.minecraft.Child", "<clinit>", "()V"],
    ["net.minecraft.Child", "<init>", "()V"],
    ["net.minecraft.Child", "<init>", "(Lnet/minecraft/Parent;)V"]
  ]);
  assert.equal(failedNames.size, 0);
  assert.deepEqual(warnings, []);
  assert.equal(lookup.mock.callCount(), 0);
});

test("a different return type, static, private, foreign package, conflicting or unrelated methods give no name", async t => {
  const { remap, reads } = await fixture(t);
  const names = ["v", "s", "h", "k", "d", "w"];
  const { members, failedNames } = await remap(names);
  assert.deepEqual(members.map(m => m.name), names);
  assert.deepEqual(failedNames, new Set(names));
  assert.equal(reads().length, 1);
});

test("only unmapped virtual methods need a hierarchy and incomplete or failed reads preserve fallback", async t => {
  const { service, remap, reads, warnings } = await fixture(t);
  await remap(["z", "privateMethod", "staticMethod", "<init>", "<clinit>"]);
  assert.equal(reads().length, 0);
  warnings.length = 0;
  // A JDK supertype is never in the client jar and has no Minecraft names to give.
  assert.equal((await remap(["w"], "closing")).members[0].name, "w");
  warnings.length = 0;
  assert.equal((await remap(["w"], "broken")).members[0].name, "foreign");
  assert.equal(reads().length, 2);
  const original = service.explorerService.getSignature;
  t.mock.method(service.explorerService, "getSignature", async input => {
    if (input.includeInherited) throw new Error("broken jar");
    return original.call(service.explorerService, input);
  });
  assert.equal((await remap(["w"])).members[0].name, "foreign");
  assert.deepEqual(warnings, []);
});
