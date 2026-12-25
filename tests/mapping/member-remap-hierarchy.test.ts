import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { getSimpleLookup } from "../../src/mapping/parsers/symbol-records.ts";
import { SourceService } from "../../src/source-service.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { createLoomService, installGradleUserHomeIsolation, writeFabricLoomTinyCache } from "../helpers/mapping-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

installGradleUserHomeIsolation();

const version = "1.21.10";
const tiny = [
  "tiny\t2\t0\tofficial\tintermediary",
  "c\te\tnet/minecraft/Player",
  "c\ta\tnet/minecraft/Child",
  "\tm\t()V\tz\town",
  "\tm\t()V\tamb\tone",
  "\tm\t()V\tamb\ttwo",
  "\tm\t()V\t<init>\t<init>",
  "c\tb\tnet/minecraft/Parent",
  "c\tp/c\tnet/minecraft/Base",
  "\tm\t()V\tg\ttick",
  "\tm\t(Ljava/lang/String;)V\tprint\tshow",
  "\tm\t(La;)Lb;\tm\tmove",
  "\tm\t()Lb;\tv\tcreate",
  "\tm\t()V\ts\tshared",
  "\tm\t()V\th\thidden",
  "\tm\t()V\tk\tlocal",
  "\tm\t()V\td\tfirst",
  "\tm\t()D\tx\tgetX",
  "\tm\t()V\ty\tupdate",
  "\tm\t()V\tprivateMethod\tvirtualOne",
  "\tm\t()V\tstaticMethod\tvirtualTwo",
  "\tf\tI\tf\tcount",
  "c\tq\tnet/minecraft/Leaf",
  "c\ti\tnet/minecraft/Face",
  "\tm\t()V\td\tsecond",
  "\tm\t()V\tr\trun",
  "\tm\t()V\tconflict\tleft",
  "c\tj\tnet/minecraft/OtherFace",
  "\tm\t()V\tconflict\tright",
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
      internalName: "a", superInternalName: "b", interfaceInternalNames: ["i", "j"], fields,
      methods: [
        method("g"), method("m", "(La;)Lb;", 0x1041), method("r"), method("v", "()La;"), method("print", "(Ljava/lang/String;)V"),
        method("s"), method("h"), method("k"), method("d"), method("w"), method("z"),
        method("privateMethod", "()V", 2), method("staticMethod", "()V", 9), method("conflict"),
        method("<init>", "(Lb;)V"), method("<init>", "()V"), method("<clinit>", "()V", 8),
        method("close"), method("close", "(J)V"), method("compareTo", "(La;)I"), method("get", "()Lb;"),
        method("clone", "()La;"), method("clone", "()Ljava/lang/Object;", 0x1041)
      ]
    }),
    "b.class": buildClassFile({ internalName: "b", superInternalName: "p/c", methods: [method("g"), method("y")] }),
    "p/c.class": buildClassFile({
      internalName: "p/c", fields,
      methods: [
        method("g"), method("m", "(La;)Lb;"), method("v", "()Lb;"), method("s", "()V", 9),
        method("h", "()V", 2), method("k", "()V", 0), method("d"), method("x", "()D"), method("y"), method("close"),
        method("privateMethod"), method("staticMethod"), method("print", "(Ljava/lang/String;)V")
      ]
    }),
    "q.class": buildClassFile({ internalName: "q", superInternalName: "n" }),
    "n.class": buildClassFile({ internalName: "n", superInternalName: "p/c", methods: [method("y"), method("<init>"), method("<clinit>", "()V", 8)] }),
    "i.class": buildClassFile({
      internalName: "i", accessFlags: 0x0601, methods: [method("r"), method("d"), method("conflict"), method("get", "()Lb;")]
    }),
    "j.class": buildClassFile({ internalName: "j", accessFlags: 0x0601, methods: [method("conflict")] }),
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

test("symbol checks find methods whose names the mappings keep and do not list", async t => {
  const { service, root } = await fixture(t);
  const check = (name: string, descriptor?: string, owner = "net.minecraft.Child") => service.checkSymbolExists({
    version, owner, name, descriptor, kind: "method", signatureMode: descriptor ? "exact" : "name-only",
    sourceMapping: "intermediary", projectPath: root, gradleUserHome: root
  }, new Map());
  const own = await check("close", "()V");
  assert.equal(own.status, "resolved");
  assert.equal(own.declaredBy, undefined);
  assert.equal((await check("compareTo", "(Lnet/minecraft/Child;)I")).resolvedSymbol?.symbol,
    "net.minecraft.Child.compareTo(Lnet/minecraft/Child;)I");
  assert.equal((await check("close", "(I)V")).status, "not_found");
  const overloads = await check("close");
  assert.equal(overloads.status, "ambiguous");
  assert.equal(overloads.declaredBy, undefined);
  const inherited = await check("close", "()V", "net.minecraft.Leaf");
  assert.equal(inherited.resolvedSymbol?.symbol, "net.minecraft.Leaf.close()V");
  assert.equal(inherited.declaredBy, "net.minecraft.Base");
  // The override of a renamed method has that method's name, not its runtime name.
  assert.equal((await check("g", "()V")).status, "not_found");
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

test("an own override omits declaredBy and same-named fields stay distinct", async t => {
  const { service, root, reads } = await fixture(t);
  const cache = new Map();
  const check = (name: string, kind: "method" | "field" = "method") => service.checkSymbolExists({
    version, owner: "net.minecraft.Child", name, kind, sourceMapping: "intermediary", projectPath: root, gradleUserHome: root
  }, cache);
  const own = await check("tick");
  assert.equal(own.status, "resolved");
  assert.equal("declaredBy" in own, false);
  assert.equal((await check("getX")).declaredBy, "net.minecraft.Base");
  assert.equal((await check("count", "field")).declaredBy, "net.minecraft.Base");
  assert.equal(reads().length, 1);
});

test("symbol checks find constructors and class initializers that the mappings do not list", async t => {
  const { service, root, reads } = await fixture(t);
  const cache = new Map();
  const check = (name: string, descriptor?: string, owner = "net.minecraft.Child") => service.checkSymbolExists({
    version, owner, name, kind: "method", sourceMapping: "intermediary", projectPath: root, gradleUserHome: root,
    ...(descriptor ? { descriptor, signatureMode: "exact" } : { signatureMode: "name-only" })
  }, cache);
  const own = await check("<init>", "(Lnet/minecraft/Parent;)V");
  assert.equal(own.resolvedSymbol?.symbol, "net.minecraft.Child.<init>(Lnet/minecraft/Parent;)V");
  assert.equal(own.declaredBy, undefined);
  assert.equal((await check("<init>")).status, "ambiguous");
  assert.equal((await check("<init>", "(I)V")).status, "not_found");
  assert.equal((await check("<clinit>")).status, "resolved");
  assert.equal(reads().length, 1);
  // A listed descriptor needs no jar, and an unreadable jar leaves a missing one open.
  const jar = t.mock.method(service.versionService, "resolveVersionJar", async () => { throw new Error("offline"); });
  cache.clear();
  assert.equal((await check("<init>", "()V")).status, "resolved");
  assert.equal(jar.mock.callCount(), 0);
  const unread = await check("<init>", "(Lnet/minecraft/Parent;)V");
  assert.equal(unread.status, "mapping_unavailable");
  assert.ok(unread.warnings.some(w => /could not be checked: offline/.test(w)));
  jar.mock.restore();
  cache.clear();
  // Constructors and initializers of a superclass do not count.
  assert.equal((await check("<init>", undefined, "net.minecraft.Leaf")).status, "not_found");
  assert.equal((await check("<clinit>", undefined, "net.minecraft.Leaf")).status, "not_found");
});

test("a mapped method inherited through an intermediate override names the override", async t => {
  const { service, root } = await fixture(t);
  const check = (owner: string) => service.checkSymbolExists({
    version, owner, name: "update", kind: "method", sourceMapping: "intermediary",
    projectPath: root, gradleUserHome: root, descriptor: "()V", signatureMode: "exact"
  }, new Map());
  assert.equal((await check("net.minecraft.Child")).declaredBy, "net.minecraft.Parent");
  // The mappings have no name for the class between Leaf and Base.
  assert.equal((await check("net.minecraft.Leaf")).declaredBy, "net.minecraft.Base");
});

test("mixin validation finds the override, explains inheritance and shares one read with synthetic methods", async t => {
  const { service, root, reads } = await fixture(t);
  const remaps = t.mock.method(service, "remapSignatureMembers");
  const validate = async (selector: string) => (await service.validateMixin({
    version, mapping: "intermediary", projectPath: root, gradleUserHome: root, reportMode: "full",
    input: { mode: "inline", source: [
      "import net.minecraft.Player;",
      "@Mixin(Player.class)",
      "abstract class ChildMixin {",
      `  @Inject(method = "${selector}", at = @At("HEAD"))`,
      "  private void onTick() {}",
      "}"
    ].join("\n") }
  })).results[0].result!;
  const own = await validate("tick()V");
  assert.equal(own.validationStatus, "full", JSON.stringify(own.issues));
  assert.equal(reads().length, 1);
  const inherited = await validate("getX()D");
  assert.equal(inherited.validationStatus, "invalid");
  assert.match(inherited.issues[0].message, /must target "net.minecraft.Base"/);
  assert.equal(reads().length, 2);
  assert.equal(remaps.mock.calls.some(c => c.arguments[0].some(m => m.ownerFqn !== "e")), false);
  const intermediate = await validate("update()V");
  assert.match(intermediate.issues[0].message, /must target "net.minecraft.Parent"/);
});

test("a unique method on an unrelated class cannot override a checked hierarchy miss", async t => {
  const { service, root } = await fixture(t);
  const map = (owner: string) => service.findMapping({
    version, owner, name: "z", kind: "method", descriptor: "()V", signatureMode: "exact",
    sourceMapping: "obfuscated", targetMapping: "intermediary", projectPath: root, gradleUserHome: root
  }, new Map());
  assert.equal((await map("a")).resolvedSymbol?.symbol, "net.minecraft.Child.own()V");
  assert.equal((await map("e")).status, "not_found");

  t.mock.method(service.versionService, "resolveVersionJar", async () => { throw new Error("offline"); });
  const offline = await map("e");
  assert.equal(offline.status, "not_found");
  assert.ok(offline.warnings.some(w => w.includes("offline")));
  assert.equal((await map("a")).resolvedSymbol?.symbol, "net.minecraft.Child.own()V");
});

test("a missing mapped superclass cannot prove an override keeps its runtime name", async t => {
  const { service, root } = await fixture(t);
  const input = {
    version, kind: "method" as const, descriptor: "()V", signatureMode: "exact" as const,
    sourceMapping: "obfuscated" as const, targetMapping: "intermediary" as const,
    owner: "e", name: "g", projectPath: root, gradleUserHome: root
  };
  assert.equal((await service.findMapping(input, new Map())).resolvedSymbol?.symbol, "net.minecraft.Base.tick()V");
  const jarPath = join(root, "partial.jar");
  await createJar(jarPath, {
    "e.class": buildClassFile({
      internalName: "e", superInternalName: "b", methods: [method("g"), method("local", "()V", 9)]
    })
  });
  t.mock.method(service.versionService, "resolveVersionJar", async () => ({ version, jarPath }));
  const cache = new Map();
  assert.equal((await service.findMapping(input, cache)).status, "not_found");
  assert.equal((await service.findMapping({ ...input, name: "local" }, cache)).resolvedSymbol?.name, "local");
  const checked = await service.checkSymbolExists({
    ...input, sourceMapping: "intermediary", owner: "net.minecraft.Player"
  }, cache);
  assert.equal(checked.status, "not_found");

  // A library outside all mapping files cannot have supplied a rename.
  const external = join(root, "external.jar");
  await createJar(external, {
    "e.class": buildClassFile({ internalName: "e", superInternalName: "external/Library", methods: [method("close")] })
  });
  t.mock.method(service.versionService, "resolveVersionJar", async () => ({ version, jarPath: external }));
  const library = await service.findMapping({ ...input, name: "close" }, new Map());
  assert.equal(library.resolvedSymbol?.symbol, "net.minecraft.Player.close()V");
  assert.ok(library.warnings.some(w => w.includes("external.Library")));
});

test("a miss on a partial hierarchy preserves the unreadable parent warning", async t => {
  const { service, root } = await fixture(t);
  const jarPath = join(root, "partial.jar");
  await createJar(jarPath, { "e.class": buildClassFile({ internalName: "e", superInternalName: "b" }) });
  t.mock.method(service.versionService, "resolveVersionJar", async () => ({ version, jarPath }));
  const result = await service.findMapping({
    version, owner: "e", name: "z", kind: "method", descriptor: "()V", signatureMode: "exact",
    sourceMapping: "obfuscated", targetMapping: "intermediary", projectPath: root, gradleUserHome: root
  }, new Map());
  assert.equal(result.status, "not_found");
  assert.ok(result.warnings.some(w => w.includes('super class "b"')), result.warnings.join("\n"));
});

test("symbol mapping distinguishes conflicting parents and skips static and private ancestors", async t => {
  const { service, root } = await fixture(t);
  const cache = new Map();
  const map = (name: string) => service.findMapping({
    version, owner: "a", name, kind: "method", sourceMapping: "obfuscated", targetMapping: "intermediary",
    projectPath: root, gradleUserHome: root
  }, cache);
  const conflict = await map("d");
  assert.equal(conflict.status, "ambiguous");
  assert.deepEqual(conflict.candidates.map(c => [c.name, c.confidence]), [["first", 1], ["second", 1]]);
  for (const name of ["s", "h", "k", "w"]) {
    assert.equal((await map(name)).resolvedSymbol?.symbol, "net.minecraft.Child." + name + "()V");
  }
  const hidden = await service.findMapping({
    version, owner: "a", name: "f", kind: "field", sourceMapping: "obfuscated", targetMapping: "intermediary",
    projectPath: root, gradleUserHome: root
  }, cache);
  assert.equal(hidden.resolvedSymbol?.symbol, "net.minecraft.Child.f");
});

test("symbol mapping projects kept names and owner-only initializers", async t => {
  const { service, root } = await fixture(t);
  const cache = new Map();
  const map = (name: string, descriptor: string) => service.findMapping({
    version, owner: "a", name, kind: "method", sourceMapping: "obfuscated", targetMapping: "intermediary",
    descriptor, signatureMode: "exact", projectPath: root, gradleUserHome: root
  }, cache);
  for (const [name, descriptor, projected] of [
    ["<init>", "(Lb;)V", "(Lnet/minecraft/Parent;)V"],
    ["<clinit>", "()V", "()V"],
    ["compareTo", "(La;)I", "(Lnet/minecraft/Child;)I"]
  ] as const) {
    const result = await map(name, descriptor);
    assert.equal(result.resolvedSymbol?.symbol, "net.minecraft.Child." + name + projected);
    assert.equal(result.resolvedSymbol?.confidence, 1);
    assert.equal(result.resolvedSymbol?.matchKind, "exact");
  }
  const reverse = await service.findMapping({
    version, owner: "net.minecraft.Child", name: "close", kind: "method", sourceMapping: "intermediary",
    targetMapping: "obfuscated", projectPath: root, gradleUserHome: root
  }, cache);
  assert.deepEqual(reverse.candidates.map(c => c.symbol).sort(), ["a.close()V", "a.close(J)V"]);
});

test("Yarn renames an interface method kept and omitted by intermediary on a class that declares it", async t => {
  const { service, root } = await fixture(t);
  await writeFabricLoomTinyCache(root, [
    "tiny\t2\t0\tofficial\tmojang",
    "c\ta\tmojang/Child",
    "\tm\t()Lb;\tget\tget",
    "c\ti\tmojang/Face",
    "\tm\t()Lb;\tget\tget",
    "c\tb\tmojang/Parent"
  ].join("\n"));
  await writeFabricLoomTinyCache(root, [
    "tiny\t2\t0\tintermediary\tnamed",
    "c\tnet/minecraft/Child\tyarn/Child",
    "\tm\t()V\tr\tunrelated",
    "c\tnet/minecraft/Face\tyarn/Face",
    "\tm\t()Lnet/minecraft/Parent;\tget\tgetName",
    "c\tnet/minecraft/Parent\tyarn/Parent"
  ].join("\n"), version, "yarn-mappings.tiny");
  const cache = new Map();
  for (const [sourceMapping, owner, descriptor] of [
    ["obfuscated", "a", "()Lb;"], ["mojang", "mojang.Child", "()Lmojang/Parent;"]
  ] as const) {
    const query = {
      version, sourceMapping, targetMapping: "yarn", owner, name: "get", descriptor, projectPath: root, gradleUserHome: root
    } as const;
    for (const result of [
      await service.resolveMethodMappingExact(query, cache),
      await service.findMapping({ ...query, kind: "method", signatureMode: "exact" }, cache)
    ]) {
      assert.equal(result.resolvedSymbol?.symbol, "yarn.Face.getName()Lyarn/Parent;", sourceMapping);
    }
  }
  const renamed = await service.resolveMethodMappingExact({
    version, sourceMapping: "obfuscated", targetMapping: "yarn", owner: "a", name: "r", descriptor: "()V",
    projectPath: root, gradleUserHome: root
  }, cache);
  assert.equal(renamed.status, "not_found", "the interface renames r to run in intermediary");

  // Without the project's official-to-intermediary file, the runtime path goes through Mojang first.
  await writeFabricLoomTinyCache(root, [
    "tiny\t2\t0\tmojang\tintermediary",
    "c\tmojang/Child\tnet/minecraft/Child",
    "c\tmojang/Face\tnet/minecraft/Face",
    "c\tmojang/Parent\tnet/minecraft/Parent"
  ].join("\n"), version, "intermediary.tiny");
  const longer = await service.resolveMethodMappingExact({
    version, sourceMapping: "obfuscated", targetMapping: "yarn", owner: "a", name: "get", descriptor: "()Lb;",
    gradleUserHome: root, projectPath: join(root, "other")
  }, cache);
  assert.equal(longer.resolvedSymbol?.symbol, "yarn.Face.getName()Lyarn/Parent;");
});

test("symbol check finds a method that Tiny omits by its own obfuscated name", async t => {
  const { service, root } = await fixture(t);
  const check = (descriptor: string) => service.checkSymbolExists({
    version, owner: "a", name: "close", descriptor, signatureMode: "exact", kind: "method",
    sourceMapping: "obfuscated", projectPath: root, gradleUserHome: root
  }, new Map());
  assert.equal((await check("()V")).resolvedSymbol?.symbol, "a.close()V");
  assert.equal((await check("(D)V")).status, "not_found");
});

test("strict lookup checks only misses and maps declared overrides and unchanged names", async t => {
  const { service, root, reads } = await fixture(t);
  const cache = new Map();
  const map = (name: string, descriptor = "()V") => service.resolveMethodMappingExact({
    version, owner: "a", name, descriptor, sourceMapping: "obfuscated", targetMapping: "intermediary",
    projectPath: root, gradleUserHome: root
  }, cache);
  assert.equal((await map("z")).resolvedSymbol?.name, "own");
  assert.equal((await map("amb")).status, "ambiguous");
  assert.equal((await map("<init>", "(Lb;)V")).status, "not_found");
  assert.equal((await map("<clinit>")).status, "not_found");
  assert.equal(reads().length, 0);

  await service.findMapping({
    version, owner: "a", name: "f", kind: "field", sourceMapping: "obfuscated", targetMapping: "intermediary",
    projectPath: root, gradleUserHome: root
  }, cache);
  assert.equal((await map("g")).resolvedSymbol?.symbol, "net.minecraft.Base.tick()V");
  assert.equal((await map("r")).resolvedSymbol?.symbol, "net.minecraft.Face.run()V");
  assert.equal((await map("m", "(La;)Lb;")).resolvedSymbol?.symbol,
    "net.minecraft.Base.move(Lnet/minecraft/Child;)Lnet/minecraft/Parent;", "the bridge declares this descriptor");
  assert.equal((await map("print", "(Ljava/lang/String;)V")).resolvedSymbol?.symbol, "net.minecraft.Base.show(Ljava/lang/String;)V");
  const conflict = await map("conflict");
  assert.equal(conflict.status, "ambiguous");
  assert.deepEqual(conflict.candidates.map(c => c.name), ["left", "right"]);
  assert.ok(conflict.ambiguityReasons?.length);
  for (const name of ["s", "h", "privateMethod", "staticMethod", "k", "w", "close"]) {
    assert.equal((await map(name)).resolvedSymbol?.symbol, `net.minecraft.Child.${name}()V`, name);
  }
  assert.equal((await map("v", "()La;")).resolvedSymbol?.symbol, "net.minecraft.Child.v()Lnet/minecraft/Child;");
  const inherited = await map("v", "()Lb;");
  assert.equal(inherited.status, "not_found", "the child declares a different return type");
  assert.ok(inherited.warnings.some(w => w.includes('inherits v()Lb; from "p.c"')));
  assert.equal((await map("absent")).status, "not_found");
  assert.equal((await map("g", "(Lmissing/Type;)V")).status, "not_found");
  assert.equal(reads().length, 1);
});

test("a strict miss with a library type is conclusive only after reading the hierarchy", async t => {
  const { service, root } = await fixture(t);
  const query = {
    version, owner: "net.minecraft.Leaf", name: "show", descriptor: "(Ljava/lang/String;)V",
    sourceMapping: "intermediary", targetMapping: "obfuscated", projectPath: root, gradleUserHome: root
  } as const;
  const inherited = await service.resolveMethodMappingExact(query, new Map());
  assert.equal(inherited.status, "not_found");
  assert.ok(inherited.warnings.some(w => w.includes('inherits show(Ljava/lang/String;)V from "net.minecraft.Base"')));
  assert.ok(!inherited.warnings.some(w => w.includes("exact resolution is unavailable")));
  assert.ok(!inherited.warnings.some(w => w.includes("declares show")), "the child only inherits it");

  t.mock.method(service.versionService, "resolveVersionJar", async () => { throw new Error("offline"); });
  for (const cache of [new Map(), undefined]) {
    const unchecked = await service.resolveMethodMappingExact(query, cache);
    assert.equal(unchecked.status, "mapping_unavailable");
    assert.ok(unchecked.warnings.some(w => w.includes("exact resolution is unavailable")));
  }
});

test("strict and default mapping agree on every method the child declares", async t => {
  const { service, root, jarPath } = await fixture(t);
  const { methods } = await service.explorerService.getSignature({
    fqn: "a", jarPath, access: "all", includeSynthetic: true
  });
  const cache = new Map();
  for (const { name, jvmDescriptor: descriptor } of methods) {
    if (name === "<clinit>") continue;
    const query = {
      version, owner: "a", name, descriptor, sourceMapping: "obfuscated", targetMapping: "intermediary",
      projectPath: root, gradleUserHome: root
    } as const;
    const ordinary = await service.findMapping({ ...query, kind: "method", signatureMode: "exact" }, cache);
    const strict = await service.resolveMethodMappingExact(query, cache);
    assert.equal(strict.status, ["d", "conflict"].includes(name) ? "ambiguous" : "resolved", name + descriptor);
    assert.equal(strict.status, ordinary.status, name + descriptor);
    assert.deepEqual(strict.resolvedSymbol, ordinary.resolvedSymbol, name + descriptor);
    assert.deepEqual(strict.candidates, ordinary.candidates, name + descriptor);
    assert.deepEqual(strict.ambiguityReasons, ordinary.ambiguityReasons, name + descriptor);
  }
});

test("a strict bridge lookup and a name-only covariant method share one hierarchy without ambiguity", async t => {
  const { service, root, reads } = await fixture(t);
  const query = {
    version, owner: "a", name: "clone", sourceMapping: "obfuscated", targetMapping: "intermediary",
    projectPath: root, gradleUserHome: root
  } as const;
  const cache = new Map();
  const bridge = await service.resolveMethodMappingExact({ ...query, descriptor: "()Ljava/lang/Object;" }, cache);
  assert.equal(bridge.resolvedSymbol?.symbol, "net.minecraft.Child.clone()Ljava/lang/Object;");
  const ordinary = await service.findMapping({ ...query, kind: "method" }, cache);
  assert.equal(ordinary.status, "resolved");
  assert.equal(ordinary.resolvedSymbol?.symbol, "net.minecraft.Child.clone()Lnet/minecraft/Child;");
  assert.equal(reads().length, 1);
});

test("a resolved override skips the bare-name search used for diagnostic candidates", async t => {
  const { service, root } = await fixture(t);
  const graph = await service.mappingService["loadGraph"](version, "loom-first", "full", root, root);
  const simple = t.mock.method(getSimpleLookup(graph.pairs.get("obfuscated->intermediary")!.index), "get");
  const query = {
    version, owner: "a", name: "g", descriptor: "()V", sourceMapping: "obfuscated", targetMapping: "intermediary",
    projectPath: root, gradleUserHome: root
  } as const;
  assert.equal((await service.resolveMethodMappingExact(query, new Map())).resolvedSymbol?.symbol, "net.minecraft.Base.tick()V");
  assert.equal(simple.mock.callCount(), 0);
  const fileOnly = await service.resolveMethodMappingExact(query);
  assert.equal(fileOnly.status, "not_found");
  assert.ok(simple.mock.calls.some(call => call.arguments[0] === "g"));
});

test("strict diagnostics share the filtered bare-name bucket before truncation", async t => {
  const { root, service } = await createLoomService("mapping-diagnostics-", [
    "tiny\t2\t0\tofficial\tintermediary",
    "c\tsrc/Widget\tmid/First",
    "\tm\t()V\tp\tpaint",
    "c\tsrc/Widget\tmid/Second",
    "\tm\t()V\tp\tpaint"
  ].join("\n"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFabricLoomTinyCache(root, [
    "tiny\t2\t0\tintermediary\tnamed",
    ...Array.from({ length: 200 }, (_, i) => `c\tmid/A${i}\tout/A${i}\n\tm\t(I)V\tpaint\tscale`),
    "c\tmid/Z\tout/Z",
    "\tm\t()V\tpaint\tdraw"
  ].join("\n"));
  const graph = await service["loadGraph"](version, "loom-first", "with-yarn", root, root);
  const simple = t.mock.method(getSimpleLookup(graph.pairs.get("intermediary->yarn")!.index), "get");
  const result = await service.resolveMethodMappingExact({
    version, owner: "src.Widget", name: "p", descriptor: "()V", sourceMapping: "obfuscated", targetMapping: "yarn",
    projectPath: root, gradleUserHome: root
  }, async () => { throw new Error("unavailable jar"); });
  assert.equal(result.status, "not_found");
  assert.deepEqual(result.candidates.map(c => [c.symbol, c.matchKind, c.confidence]), [["out.Z.draw()V", "simple-name", 0.75]]);
  // One ordinary search and one retry restricted to related owners or descriptors.
  assert.equal(simple.mock.calls.filter(call => call.arguments[0] === "paint").length, 2);
});

test("strict lookup distinguishes an override from inheritance even when only a base has a source name", async t => {
  const { service, root } = await fixture(t);
  const query = {
    version, owner: "net.minecraft.Child", descriptor: "()V",
    sourceMapping: "intermediary" as const, targetMapping: "obfuscated" as const,
    projectPath: root, gradleUserHome: root
  };
  const cache = new Map();
  const own = await service.resolveMethodMappingExact({ ...query, name: "tick" }, cache);
  assert.equal(own.resolvedSymbol?.symbol, "a.g()V", "the runtime name belongs to the class itself");
  const ordinary = await service.findMapping({ ...query, kind: "method", name: "tick", signatureMode: "exact" }, cache);
  assert.deepEqual(own.resolvedSymbol, ordinary.resolvedSymbol);
  assert.equal((await service.resolveMethodMappingExact({ ...query, name: "g" }, cache)).status, "not_found");
  const inherited = await service.resolveMethodMappingExact({ ...query, name: "update" }, cache);
  assert.equal(inherited.status, "not_found");
  assert.ok(inherited.warnings.some(w => /net\.minecraft\.Parent/.test(w) && /exact/.test(w)), inherited.warnings.join("\n"));
  for (const name of ["close", "privateMethod", "staticMethod"]) {
    assert.equal((await service.resolveMethodMappingExact({ ...query, name }, cache)).resolvedSymbol?.symbol, `a.${name}()V`);
  }
});

test("strict lookup keeps the file verdict and the ordinary hierarchy warning on a failed read", async t => {
  const { service, root } = await fixture(t);
  const jar = t.mock.method(service.versionService, "resolveVersionJar", async () => { throw new Error("offline"); });
  const query = {
    version, owner: "a", name: "g", descriptor: "()V",
    sourceMapping: "obfuscated" as const, targetMapping: "intermediary" as const,
    projectPath: root, gradleUserHome: root
  };
  const cache = new Map();
  const strict = await service.resolveMethodMappingExact(query, cache);
  assert.equal(strict.status, "not_found");
  const warning = 'Inherited members of "a" could not be checked: offline';
  assert.ok(strict.warnings.includes(warning));
  const ordinary = await service.findMapping({ ...query, kind: "method", signatureMode: "exact" }, cache);
  assert.ok(ordinary.warnings.includes(warning));
  assert.equal(jar.mock.callCount(), 1);
});
