import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { MappingService } from "../../src/mapping-service.ts";
import { getSimpleLookup } from "../../src/mapping/parsers/symbol-records.ts";
import { SourceService, type CheckSymbolExistsInput } from "../../src/source-service.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { createVersionServiceStub, writeFabricLoomTinyCache } from "../helpers/mapping-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

const version = "1.21.10";
const mappings = `example.Child -> a:
    int own -> z
    void tick() -> t
    void act() -> t2
    void act(int) -> u
    void play(int) -> k
    void play(example.Child) -> l
example.Parent -> b:
    double getX() -> x
    void tick() -> t
    void act() -> t2
    void move(int) -> m
    void move(example.Child) -> n
    void move(long) -> p
    void secret() -> s
    void make() -> q
    void <init>() -> <init>
    int value -> f
    int hidden -> h
example.Base -> c:
    int value -> g
example.Other -> e:
    void tick() -> t
    double getX() -> x
    void unrelated() -> j
example.Face -> d:
    void run() -> r`;

async function fixture(t: TestContext, layered = false) {
  const root = await mkdtemp(join(tmpdir(), "symbol-inherited-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {
    "a.class": buildClassFile({
      internalName: "a", superInternalName: "b", interfaceInternalNames: ["d"],
      methods: [
        { name: "t", descriptor: "()V", accessFlags: 1 },
        { name: "t2", descriptor: "()V", accessFlags: 1 },
        { name: "k", descriptor: "(I)V", accessFlags: 1 },
        { name: "l", descriptor: "(La;)V", accessFlags: 1 },
        { name: "u", descriptor: "(I)V", accessFlags: 1 }
      ],
      fields: [{ name: "z", descriptor: "I", accessFlags: 1 }]
    }),
    "b.class": buildClassFile({
      internalName: "b", superInternalName: "c",
      fields: [{ name: "f", descriptor: "I", accessFlags: 9 }, { name: "h", descriptor: "I", accessFlags: 2 }],
      methods: [
        { name: "t", descriptor: "()V", accessFlags: 1 },
        { name: "t2", descriptor: "()V", accessFlags: 1 },
        { name: "x", descriptor: "()D", accessFlags: 1 },
        { name: "m", descriptor: "(I)V", accessFlags: 1 },
        { name: "n", descriptor: "(La;)V", accessFlags: 1 },
        { name: "p", descriptor: "(J)V", accessFlags: 2 },
        { name: "s", descriptor: "()V", accessFlags: 2 },
        { name: "q", descriptor: "()V", accessFlags: 9 },
        { name: "<init>", descriptor: "()V", accessFlags: 1 }
      ]
    }),
    "c.class": buildClassFile({ internalName: "c", fields: [{ name: "g", descriptor: "I", accessFlags: 1 }] }),
    "d.class": buildClassFile({ internalName: "d", accessFlags: 0x0601, methods: [{ name: "r", descriptor: "()V", accessFlags: 0x0401 }] })
  });
  const loom = join(root, ".gradle", "loom-cache", version);
  await mkdir(loom, { recursive: true });
  await writeFile(join(loom, "mappings.tiny"), [
    "tiny\t2\t0\tofficial\tintermediary",
    "c\ta\tinter/A",
    "\tm\t(I)V\tu\tmethod_5",
    "\tm\t(I)V\tk\tmethod_6",
    "\tm\t(La;)V\tl\tmethod_7",
    "c\te\tinter/E",
    "\tm\t()V\tt\totherTick",
    "c\tb\tinter/B",
    "\tm\t()V\tt\tmethod_3",
    "\tm\t()V\tt2\tmethod_4",
    "\tm\t()D\tx\tmethod_1",
    "\tm\t(La;)V\tn\tmethod_2",
    "\tm\t()V\tq\tmethod_8",
    "\tm\t\tw\tmethod_9",
    "\tf\tI\tf\tfield_1"
  ].join("\n"));
  await writeFile(join(loom, "yarn-mappings.tiny"), [
    "tiny\t2\t0\tintermediary\tnamed",
    "c\tinter/A\tyarn/Kid",
    "\tm\t(I)V\tmethod_6\tplay",
    "\tm\t(Linter/A;)V\tmethod_7\tplay",
    "c\tinter/B\tyarn/Adult",
    "\tm\t()V\tmethod_3\ttick",
    "\tm\t()D\tmethod_1\tposition",
    "\tm\t(Linter/A;)V\tmethod_2\tmove",
    "\tf\tI\tfield_1\tcount"
  ].join("\n"));
  if (layered) await writeFabricLoomTinyCache(root, [
    "tiny\t2\t0\tofficial\tmojang\tintermediary\tnamed",
    "c\ta\texample/Child\tinter/A\tyarn/Kid",
    "\tm\t(I)V\tk\tplay\tmethod_6\tplay",
    "\tm\t(La;)V\tl\tplay\tmethod_7\tplay",
    "c\tb\texample/Parent\tinter/B\tyarn/Adult",
    "\tm\t(La;)V\tn\tmove\tmethod_2\tmove"
  ].join("\n"), version, "mappings-mojang.tiny");
  const config = buildTestConfig(root, { sourceRepos: [] });
  const service = new SourceService(config);
  t.after(() => service.db.close());
  const url = "https://fixture.test/mappings.txt";
  const mappingService = new MappingService(config, createVersionServiceStub(url),
    async (input) => String(input) === url ? new Response(mappings) : new Response(null, { status: 404 }));
  Object.assign(service, { mappingService });
  const jar = t.mock.method(service.versionService, "resolveVersionJar", async () => ({ jarPath, version }));
  const signature = t.mock.method(service.explorerService, "getSignature");
  const query: CheckSymbolExistsInput = {
    version, projectPath: root, gradleUserHome: root, kind: "method", name: "getX", owner: "example.Child", sourceMapping: "mojang"
  };
  return { service, jar, signature, query };
}

test("only a mapped owner's member miss reads the hierarchy, once for concurrent symbols", async (t) => {
  const { service, jar, signature, query } = await fixture(t);
  const cache = new Map();
  const check = (overrides: Partial<CheckSymbolExistsInput>) => service.checkSymbolExists({ ...query, ...overrides }, cache);
  assert.equal((await service.checkSymbolExists(query)).status, "not_found");
  assert.equal((await check({ kind: "class", name: "example.Missing", owner: undefined })).status, "not_found");
  assert.equal((await check({ owner: "example.Missing" })).status, "not_found");
  assert.equal((await check({ kind: "field", name: "own" })).status, "resolved");
  assert.equal((await check({ name: "<init>" })).status, "not_found");
  assert.equal(jar.mock.callCount(), 0);
  const [method, field, iface, secret, hidden] = await Promise.all([
    check({}), check({ kind: "field", name: "value" }), check({ name: "run" }),
    check({ name: "secret" }), check({ kind: "field", name: "hidden" })
  ]);
  assert.equal(method.status, "resolved");
  assert.equal(method.declaredBy, "example.Parent");
  assert.equal(method.resolvedSymbol?.symbol, "example.Child.getX()D");
  assert.equal(field.declaredBy, "example.Parent");
  assert.equal(field.resolvedSymbol?.owner, query.owner);
  assert.equal(iface.declaredBy, "example.Face");
  assert.equal(secret.status, "not_found");
  assert.equal(hidden.status, "not_found");
  assert.equal(jar.mock.callCount(), 1);
  assert.equal(signature.mock.callCount(), 1);
  assert.equal(signature.mock.calls[0]?.arguments[0].fqn, "a");
});

test("inherited overloads exclude private descriptors before counting, truncation and exact selection", async (t) => {
  const { service, query } = await fixture(t);
  const move = { ...query, name: "move" };
  const result = await service.checkSymbolExists({ ...move, maxCandidates: 1 }, new Map());
  assert.equal(result.status, "ambiguous");
  assert.equal(result.declaredBy, "example.Parent");
  assert.equal(result.candidateCount, 2);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidatesTruncated, true);
  const exact = (descriptor: string) => service.checkSymbolExists({ ...move, signatureMode: "exact", descriptor }, new Map());
  assert.equal((await exact("(Lexample/Child;)V")).resolvedSymbol?.descriptor, "(Lexample/Child;)V");
  assert.equal((await exact("(J)V")).status, "not_found");
  assert.equal((await exact("(D)V")).status, "not_found");
});

test("the declaring class follows the requested obfuscated, intermediary or Yarn namespace", async (t) => {
  const { service, query } = await fixture(t);
  for (const [sourceMapping, owner, name, declaredBy] of [
    ["obfuscated", "a", "x", "b"],
    ["intermediary", "inter.A", "method_1", "inter.B"],
    ["intermediary", "inter.A", "method_2", "inter.B"],
    ["yarn", "yarn.Kid", "position", "yarn.Adult"]
  ] as const) {
    const result = await service.checkSymbolExists({ ...query, sourceMapping, owner, name }, new Map());
    assert.equal(result.declaredBy, declaredBy);
    assert.equal(result.candidateCount, 1);
    assert.equal(result.resolvedSymbol?.owner, owner);
  }
  const move = await service.checkSymbolExists({
    ...query, sourceMapping: "yarn", owner: "yarn.Kid", name: "move", signatureMode: "exact", descriptor: "(Lyarn/Kid;)V"
  }, new Map());
  assert.equal(move.declaredBy, "yarn.Adult");
  const count = await service.checkSymbolExists({
    ...query, sourceMapping: "yarn", owner: "yarn.Kid", kind: "field", name: "count"
  }, new Map());
  assert.equal(count.declaredBy, "yarn.Adult");
});

test("a failed download or unreadable client jar preserves the miss and explains the incomplete check", async (t) => {
  const { service, query, jar, signature } = await fixture(t);
  jar.mock.mockImplementationOnce(async () => { throw new Error("download refused"); });
  signature.mock.mockImplementationOnce(async () => { throw new Error("broken zip"); });
  for (const reason of ["download refused", "broken zip"]) {
    const result = await service.checkSymbolExists(query, new Map());
    assert.equal(result.status, "not_found");
    assert.ok(result.warnings.some((warning) => /inherited members/i.test(warning) && warning.includes(reason)), JSON.stringify(result.warnings));
  }
});

test("an unreadable unobfuscated jar prevents checking all members", async t => {
  const { service, query, jar } = await fixture(t);
  jar.mock.mockImplementationOnce(async () => { throw new Error("broken jar"); });
  const result = await service.checkSymbolExists({ ...query, version: "26.1" }, new Map());
  assert.ok(result.warnings.includes('Members of "example.Child" could not be checked: broken jar'), JSON.stringify(result.warnings));
});

test("symbol mapping follows overrides to the owner listed in each namespace without bare lookups", async t => {
  const { service, query, signature } = await fixture(t);
  const cache = new Map();
  const graph = await service.mappingService["loadGraph"](version, "loom-first", "full", query.projectPath, query.gradleUserHome);
  const lookups = [...graph.pairs.values()].map(pair => t.mock.method(getSimpleLookup(pair.index), "get"));
  for (const [sourceMapping, owner, name, targetMapping, expected] of [
    ["mojang", "example.Child", "tick", "intermediary", "inter.B.method_3()V"],
    ["mojang", "example.Child", "tick", "yarn", "yarn.Adult.tick()V"],
    ["intermediary", "inter.A", "method_3", "mojang", "example.Child.tick()V"],
    ["yarn", "yarn.Kid", "tick", "mojang", "example.Child.tick()V"]
  ] as const) {
    for (const descriptor of [undefined, "()V"]) {
      const result = await service.findMapping({
        ...query, sourceMapping, owner, name, targetMapping, descriptor, signatureMode: descriptor ? "exact" : "name-only"
      }, cache);
      assert.equal(result.resolvedSymbol?.symbol, expected);
      assert.equal(result.resolvedSymbol?.confidence, 1);
    }
  }
  assert.equal(signature.mock.callCount(), 1);
  assert.equal(lookups.reduce((count, lookup) => count + lookup.mock.callCount(), 0), 0);
});

test("symbol mapping combines a direct overload with an unlisted override only when needed", async t => {
  const { service, query, jar } = await fixture(t);
  const input = { ...query, name: "act", targetMapping: "intermediary" } as const;
  const cache = new Map();
  const direct = await service.findMapping({ ...input, signatureMode: "exact", descriptor: "(I)V" }, cache);
  assert.equal(direct.resolvedSymbol?.symbol, "inter.A.method_5(I)V");
  assert.equal((await service.findMapping({ ...input, targetMapping: "obfuscated" }, cache)).candidateCount, 2);
  const unknown = { ...input, owner: "zz", name: "t", sourceMapping: "obfuscated" } as const;
  assert.deepEqual(await service.findMapping(unknown, cache), await service.findMapping(unknown));
  assert.equal(jar.mock.callCount(), 0);
  const both = await service.findMapping(input, cache);
  assert.equal(both.status, "ambiguous");
  assert.deepEqual(both.candidates.map(c => c.symbol), ["inter.A.method_5(I)V", "inter.B.method_4()V"]);
  assert.equal(jar.mock.callCount(), 1);
});

test("symbol mapping uses the nearest inherited field, static members and matching method descriptors", async t => {
  const { service, query, jar } = await fixture(t);
  const cache = new Map();
  const input = { ...query, targetMapping: "obfuscated" } as const;
  const loose = await service.findMapping(input);
  assert.equal(jar.mock.callCount(), 0);
  assert.equal(loose.status, "ambiguous");
  const method = await service.findMapping(input, cache);
  assert.equal(method.resolvedSymbol?.symbol, "b.x()D");
  const field = await service.findMapping({ ...input, kind: "field", name: "value" }, cache);
  assert.equal(field.resolvedSymbol?.symbol, "b.f");
  for (const [targetMapping, expected] of [["obfuscated", "b.q()V"], ["intermediary", "inter.B.method_8()V"]] as const) {
    const made = await service.findMapping({ ...input, name: "make", targetMapping }, cache);
    assert.deepEqual([made.resolvedSymbol?.symbol, made.resolvedSymbol?.confidence], [expected, 1]);
  }
  const move = await service.findMapping({
    ...input, name: "move", signatureMode: "exact", descriptor: "(Lexample/Child;)V", targetMapping: "yarn"
  }, cache);
  assert.equal(move.resolvedSymbol?.symbol, "yarn.Adult.move(Lyarn/Kid;)V");
  const unlisted = await service.findMapping({
    ...input, name: "move", signatureMode: "exact", descriptor: "(I)V", targetMapping: "intermediary"
  }, cache);
  assert.notEqual(unlisted.resolvedSymbol?.name, "m");
  assert.deepEqual(await service.findMapping(input), loose);
  assert.equal(jar.mock.callCount(), 1);
});

test("symbol mapping keeps loose suggestions on jar failure and rejects unrelated results after a successful retry", async t => {
  const { service, query, signature } = await fixture(t);
  const input = { ...query, targetMapping: "obfuscated" } as const;
  const loose = await service.findMapping(input);
  signature.mock.mockImplementationOnce(async () => { throw new Error("broken zip"); });
  const failed = await service.findMapping(input, new Map());
  assert.ok(failed.warnings.includes('Inherited members of "example.Child" could not be checked: broken zip'));
  assert.deepEqual(failed.candidates, loose.candidates);
  assert.equal(failed.status, "not_found");
  assert.equal(failed.resolvedSymbol, undefined);
  const cache = new Map();
  assert.equal((await service.findMapping(input, cache)).resolvedSymbol?.symbol, "b.x()D");
  const incomplete = await service.mappingService.findMapping(input, async owner => ({
    ...await cache.get(owner), warnings: ["missing interface"]
  }));
  assert.ok(incomplete.warnings.includes("missing interface"));
  for (const name of ["unrelated", "missing"]) {
    const miss = { ...input, name };
    const checked = await service.findMapping(miss, cache);
    assert.equal(checked.status, "not_found");
    assert.deepEqual(checked.candidates, []);
    if (name === "unrelated") assert.equal((await service.findMapping(miss)).resolvedSymbol?.symbol, "e.j()V");
  }
});

test("a name-only lookup lists each overload of a split Tiny mapping without the jar", async t => {
  const { service, query, jar } = await fixture(t);
  const input = { ...query, name: "play", targetMapping: "yarn" } as const;
  for (const cache of [undefined, new Map()]) {
    const result = await service.findMapping(input, cache);
    assert.deepEqual(result.candidates.map(c => c.symbol), ["yarn.Kid.play(I)V", "yarn.Kid.play(Lyarn/Kid;)V"]);
  }
  assert.equal(jar.mock.callCount(), 0);
});

test("a name-only lookup matches each overload once, whatever namespace its descriptor is stored in", async t => {
  const { service, query, jar } = await fixture(t);
  const lookup = async (sourceMapping: "intermediary" | "yarn", owner: string, name: string, targetMapping: "yarn" | "obfuscated" | "mojang") =>
    (await service.findMapping({ ...query, owner, name, sourceMapping, targetMapping }, new Map())).candidates.map(c => c.symbol).sort();
  assert.deepEqual(await lookup("intermediary", "inter.A", "method_7", "yarn"), ["yarn.Kid.play(Lyarn/Kid;)V"]);
  assert.deepEqual(await lookup("intermediary", "inter.A", "method_7", "obfuscated"), ["a.l(La;)V"]);
  assert.deepEqual(await lookup("yarn", "yarn.Kid", "play", "obfuscated"), ["a.k(I)V", "a.l(La;)V"]);
  assert.deepEqual(await lookup("yarn", "yarn.Kid", "play", "mojang"), ["example.Child.play(I)V", "example.Child.play(Lexample/Child;)V"]);
  // A row can lack a descriptor.
  assert.deepEqual((await service.findMapping({
    ...query, owner: "inter.B", name: "method_9", sourceMapping: "intermediary", targetMapping: "obfuscated"
  })).candidates.map(c => c.symbol), ["b.w"]);
  // An overload without a match would have sent the lookup to the jar.
  assert.equal(jar.mock.callCount(), 0);
});

test("a method listed with obfuscated and Mojang class names counts once", async t => {
  const { service, query, jar } = await fixture(t, true);
  for (const targetMapping of ["obfuscated", "intermediary", "yarn"] as const) {
    const result = await service.findMapping({ ...query, name: "play", targetMapping });
    const child = { obfuscated: "a", intermediary: "inter/A", yarn: "yarn/Kid" }[targetMapping];
    assert.deepEqual(result.candidates.map(c => c.descriptor).sort(), ["(I)V", `(L${child};)V`]);
  }
  const back = await service.findMapping({ ...query, owner: "yarn.Kid", name: "play", sourceMapping: "yarn", targetMapping: "obfuscated" });
  assert.deepEqual(back.candidates.map(c => c.symbol).sort(), ["a.k(I)V", "a.l(La;)V"]);
  const listed = { ...query, owner: "example.Child", name: "play" };
  assert.equal((await service.checkSymbolExists(listed)).candidateCount, 2);
  const table = await service.getClassApiMatrix({ ...query, className: "example.Child", classNameMapping: "mojang", includeKinds: ["method"] });
  assert.deepEqual(table.rows.filter(row => row.mojang?.name === "play").map(row => row.yarn?.name), ["play", "play"]);
  assert.equal(jar.mock.callCount(), 0);
});

test("an overload without a target name is no unique match unless the jar settles it", async t => {
  const { service, query, signature } = await fixture(t);
  const act = { ...query, name: "act", targetMapping: "intermediary" } as const;
  assert.equal((await service.findMapping(act)).status, "ambiguous");
  signature.mock.mockImplementationOnce(async () => { throw new Error("broken zip"); });
  assert.equal((await service.findMapping(act, new Map())).status, "ambiguous");
  // Of Parent's three overloads only one has an intermediary name.
  const move = await service.findMapping({ ...act, owner: "example.Parent", name: "move" }, new Map());
  assert.deepEqual(move.candidates.map(c => c.symbol), ["inter.B.method_2(Linter/A;)V"]);
});

test("a member that Yarn omits does not keep its obfuscated name", async t => {
  const { service, query } = await fixture(t);
  const cache = new Map();
  const mapped = await service.findMapping({
    ...query, owner: "b", name: "t2", sourceMapping: "obfuscated", targetMapping: "yarn"
  }, cache);
  assert.notEqual(mapped.resolvedSymbol?.name, "t2");
  const checked = await service.checkSymbolExists({ ...query, owner: "yarn.Adult", name: "t2", sourceMapping: "yarn" }, cache);
  assert.equal(checked.status, "not_found");
});
