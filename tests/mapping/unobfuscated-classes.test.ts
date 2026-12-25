import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { MappingService } from "../../src/mapping-service.ts";
import { withEnv } from "../helpers/env.ts";
import { buildTestConfig, createVersionServiceStub, writeFabricLoomTinyCache } from "../helpers/mapping-service-fixtures.ts";

const version = "1.21.10";
const owner = "com.mojang.blaze3d.systems.RenderSystem";
const namespaces = ["intermediary", "yarn", "mojang", "obfuscated"] as const;
const child = { mojang: "example.Child", obfuscated: "a", intermediary: "inter.A", yarn: "yarn.Kid" };
const mappings = `${owner} -> ${owner}:
    void assertOnRenderThread() -> assertOnRenderThread
    void draw(example.Child) -> draw
    void draw(int) -> draw
    int state -> state
example.Child -> a:
example.Missing -> b:
    int unchanged -> unchanged
example.Main -> example.Main:
    void run() -> r
    int call -> call
    int count -> size
    int size() -> size
    void hidden() -> h
    void part(int) -> part
    void part(long) -> part
    void keep() -> keep
    void call(int) -> call
    void call(long) -> call
example.Main$Factor -> example.Main$Factor:
    example.Main$Factor ONE -> ONE
example.Moved -> example.Moved:
example.Own -> example.Own:
    int one -> one
    void bind() -> bind
example.Gl -> example.Gl:
    void _map() -> _map`;

async function fixture(t: TestContext, layout: "merged" | "split", failed = false) {
  const gradleUserHome = await mkdtemp(join(tmpdir(), "unobfuscated-"));
  t.after(() => rm(gradleUserHome, { recursive: true, force: true }));
  const rows = [
    ["tiny\t2\t0", "official", "intermediary", "named"],
    ["c", "a", "inter/A", "yarn/Kid"],
    ["c", "example/Main$Factor", "example/Main$class_7", "example/Main$Kind"],
    ["c", "example/Moved", "inter/Moved", "yarn/Moved"],
    ["c", "example/Main", "example/Main", "example/Main"],
    ["\tm\t()V", "r", "method_1", "start"],
    ["\tm\t(I)V", "call", "method_2", "invoke"]
  ];
  if (layout === "split") {
    const yarn = rows.map(([prefix, , inter, named]) => [prefix, inter, named].join("\t"));
    const internal = owner.replaceAll(".", "/");
    yarn.push("\tm\t(I)V\tpart\tpart", `c\t${internal}\t${internal}`, "\tf\tI\tstate\tstate");
    yarn.push("c\texample/Own\tyarn/Own", "c\texample/Gl\texample/Gl", "\tm\t()V\t_map\tmap");
    await writeFabricLoomTinyCache(gradleUserHome, yarn.join("\n"), version, "yarn-mappings.tiny");
  }
  // Only Yarn renames these, so a separate intermediary file leaves them out.
  if (layout === "merged") {
    rows.push(["c", "example/Own", "example/Own", "yarn/Own"], ["c", "example/Gl", "example/Gl", "example/Gl"], ["\tm\t()V", "_map", "_map", "map"]);
  }
  const official = rows.map(row => (layout === "split" ? row.slice(0, 3) : row).join("\t"));
  await writeFabricLoomTinyCache(gradleUserHome, official.join("\n"), version);
  const url = "https://fixture.test/mappings.txt";
  const service = new MappingService(buildTestConfig(gradleUserHome, { sourceRepos: [] }), createVersionServiceStub(url),
    async input => String(input) === url && !failed ? new Response(mappings) : new Response(null, { status: 503 }));
  return { service, query: { version, gradleUserHome } };
}

for (const layout of ["merged", "split"] as const) {
  test(`${layout} Tiny maps unchanged classes and members in every direction`, async t => {
    const { service, query } = await fixture(t, layout);
    const descriptor = (mapping: keyof typeof child) => `(L${child[mapping].replaceAll(".", "/")};)V`;
    for (const sourceMapping of namespaces) {
      for (const targetMapping of namespaces) {
        if (sourceMapping === targetMapping) continue;
        const input = { ...query, sourceMapping, targetMapping };
        for (const [symbol, expected] of [
          [{ kind: "class", name: owner }, owner],
          [{ kind: "field", owner, name: "state" }, `${owner}.state`],
          [{ kind: "method", owner, name: "assertOnRenderThread" }, `${owner}.assertOnRenderThread()V`],
          [{ kind: "method", owner, name: "draw", signatureMode: "exact", descriptor: descriptor(sourceMapping) },
            `${owner}.draw${descriptor(targetMapping)}`]
        ] as const) {
          const mapped = await service.findMapping({ ...input, ...symbol });
          assert.equal(mapped.resolvedSymbol?.symbol, expected, `${sourceMapping} -> ${targetMapping}: ${expected}`);
        }
      }
    }
  });

  test(`${layout} Tiny checks own and inherited members of unchanged classes`, async t => {
    const { service, query } = await fixture(t, layout);
    const name = "assertOnRenderThread";
    const hierarchy = async () => ({
      fields: [], constructors: [], warnings: [],
      methods: [{ ownerFqn: owner, name, jvmDescriptor: "()V", javaSignature: "void assertOnRenderThread()", accessFlags: 1, isSynthetic: false }],
      context: { minecraftVersion: version, mappingNamespace: "obfuscated" as const, mappingType: "obfuscated", jarSignature: "", generatedAt: "" }
    });
    for (const sourceMapping of namespaces) {
      const input = { ...query, sourceMapping, owner, kind: "method", name } as const;
      assert.equal((await service.checkSymbolExists(input)).status, "resolved", sourceMapping);
      const inherited = { ...input, owner: child[sourceMapping] };
      assert.equal((await service.checkSymbolExists(inherited, hierarchy)).declaredBy, owner, sourceMapping);
      for (const targetMapping of namespaces) {
        if (sourceMapping === targetMapping) continue;
        const mapped = await service.findMapping({ ...inherited, targetMapping }, hierarchy);
        assert.equal(mapped.resolvedSymbol?.symbol, `${owner}.${name}()V`);
        assert.equal(mapped.resolvedSymbol?.confidence, 1);
      }
    }
  });

  test(`${layout} Tiny lists all unchanged members including both omitted overloads`, async t => {
    const { service, query } = await fixture(t, layout);
    for (const classNameMapping of namespaces) {
      const table = await service.getClassApiMatrix({ ...query, classNameMapping, className: owner });
      assert.equal(table.rowCount, 5, classNameMapping);
      assert.ok(table.rows.every(row => row.completeness), classNameMapping);
    }
  });

  test(`${layout} Tiny keeps explicit renames and fills only missing unchanged names`, async t => {
    const { service, query } = await fixture(t, layout);
    const input = { ...query, sourceMapping: "mojang", targetMapping: "yarn" } as const;
    assert.equal((await service.findMapping({ ...input, kind: "class", name: "example.Missing" })).status, "not_found");
    assert.equal((await service.findMapping({ ...input, kind: "field", owner: "example.Missing", name: "unchanged" })).status, "not_found");
    const table = await service.getClassApiMatrix({ ...query, classNameMapping: "mojang", className: "example.Main", includeKinds: ["method"] });
    assert.deepEqual(table.rows.map(row => [row.mojang?.symbol, row.intermediary?.name, row.yarn?.name]).sort(), [
      ["example.Main.call(I)V", "method_2", "invoke"],
      ["example.Main.call(J)V", undefined, undefined],
      ["example.Main.hidden()V", undefined, undefined],
      ["example.Main.keep()V", "keep", "keep"],
      ["example.Main.part(I)V", "part", "part"],
      ["example.Main.part(J)V", "part", layout === "split" ? undefined : "part"],
      ["example.Main.run()V", "method_1", "start"],
      ["example.Main.size()I", "size", "size"]
    ]);
  });
}

for (const layout of ["merged", "split"] as const) {
  test(`${layout} Tiny files that rename a class or member rule out its Mojang name`, async t => {
    const { service, query } = await fixture(t, layout);
    const map = async (sourceMapping: "mojang" | "intermediary" | "yarn", targetMapping: "intermediary" | "yarn", symbol: object) =>
      service.findMapping({ ...query, sourceMapping, targetMapping, ...symbol } as Parameters<typeof service.findMapping>[0]);
    const factor = "example.Main$Factor";
    assert.equal((await map("mojang", "yarn", { kind: "class", name: factor })).resolvedSymbol?.symbol, "example.Main$Kind");
    for (const [from, to] of [["intermediary", "yarn"], ["yarn", "intermediary"]] as const) {
      assert.equal((await map(from, to, { kind: "class", name: factor })).status, "not_found");
      // The lookup may still answer with the class of the same simple name.
      assert.equal((await map(from, to, { kind: "class", name: "example.Moved" })).resolvedSymbol?.symbol, to === "yarn" ? "yarn.Moved" : "inter.Moved");
      assert.equal((await map(from, to, { kind: "field", owner: factor, name: "ONE" })).status, "not_found");
      assert.equal((await map(from, to, { kind: "method", owner: "example.Main", name: "call" })).status, "not_found");
    }
    const hierarchy = async () => ({
      methods: [], constructors: [], warnings: [],
      fields: [{ ownerFqn: factor, name: "ONE", jvmDescriptor: "Lexample/Main$Factor;", javaSignature: "", accessFlags: 9, isSynthetic: false }],
      context: { minecraftVersion: version, mappingNamespace: "obfuscated" as const, mappingType: "obfuscated", jarSignature: "", generatedAt: "" }
    });
    for (const [to, owner] of [["intermediary", "example.Main$class_7"], ["yarn", "example.Main$Kind"]] as const) {
      const input = { ...query, sourceMapping: "mojang", targetMapping: to, kind: "field", owner: factor, name: "ONE" } as const;
      assert.equal((await service.findMapping(input)).status, "not_found");
      assert.equal((await service.findMapping(input, hierarchy)).resolvedSymbol?.symbol, `${owner}.ONE`);
    }
  });
}

for (const layout of ["merged", "split"] as const) {
  test(`${layout} Tiny files that rename only for Yarn keep the intermediary name`, async t => {
    const { service, query } = await fixture(t, layout);
    const all = ["obfuscated", "mojang", "intermediary", "yarn"] as const;
    const symbols = [
      ["class", "example.Own", "yarn.Own"], ["method", "example.Gl._map()V", "example.Gl.map()V"]
    ] as const;
    for (const [kind, kept, renamed] of symbols) {
      for (const sourceMapping of all) for (const targetMapping of all) {
        if (sourceMapping === targetMapping) continue;
        const symbol = sourceMapping === "yarn" ? renamed : kept;
        const [, owner, name] = /^(.*)\.(\w+)\(\)V$/.exec(symbol) ?? [];
        const result = await service.findMapping({
          ...query, sourceMapping, targetMapping,
          ...(kind === "class" ? { kind, name: symbol } : { kind, owner: owner!, name: name!, descriptor: "()V" })
        });
        assert.equal(result.resolvedSymbol?.symbol, targetMapping === "yarn" ? renamed : kept, `${sourceMapping}->${targetMapping} ${symbol}`);
      }
    }
    assert.equal((await service.findMapping({
      ...query, sourceMapping: "yarn", targetMapping: "intermediary", kind: "method", owner: "example.Gl", name: "_map", descriptor: "()V"
    })).status, "not_found");
    const member = { ...query, kind: "field", owner: "example.Own", name: "one", sourceMapping: "mojang" } as const;
    assert.equal((await service.findMapping({ ...member, targetMapping: "intermediary" })).resolvedSymbol?.symbol, "example.Own.one");
    assert.equal((await service.findMapping({ ...member, targetMapping: "yarn" })).status, "not_found");
  });
}

test("a field and a method of one name are completed separately", async t => {
  const { service, query } = await fixture(t, "merged");
  const field = (name: string, sourceMapping: "mojang" | "obfuscated") => service.findMapping({
    ...query, kind: "field", owner: "example.Main", name, sourceMapping, targetMapping: "yarn"
  });
  // The files rename the method call(int), and the method size() keeps its name.
  assert.equal((await field("call", "mojang")).resolvedSymbol?.symbol, "example.Main.call");
  assert.equal((await field("size", "obfuscated")).status, "not_found");
});

test("an unchanged name survives a Yarn file that lists another overload of it", async t => {
  const { service, query } = await fixture(t, "split");
  const owner = "example.Main";
  const hierarchy = async () => ({
    fields: [], constructors: [], warnings: [],
    methods: ["(I)V", "(J)V"].map(jvmDescriptor => (
      { ownerFqn: owner, name: "part", jvmDescriptor, javaSignature: "", accessFlags: 1, isSynthetic: false })),
    context: { minecraftVersion: version, mappingNamespace: "obfuscated" as const, mappingType: "obfuscated", jarSignature: "", generatedAt: "" }
  });
  const mapped = await service.findMapping({
    ...query, sourceMapping: "mojang", targetMapping: "yarn", kind: "method", owner, name: "part"
  }, hierarchy);
  assert.deepEqual(mapped.candidates.map(c => c.symbol), ["example.Main.part(I)V", "example.Main.part(J)V"]);
});

test("only a successful Mojang download supplies omitted names alongside Tiny rows", async t => {
  for (const failed of [false, true]) {
    const { service, query } = await fixture(t, "merged", failed);
    const input = { ...query, sourceMapping: "intermediary", targetMapping: "yarn", kind: "class" } as const;
    assert.equal((await service.findMapping({ ...input, name: owner })).status, failed ? "not_found" : "resolved");
    assert.equal((await service.findMapping({ ...input, name: child.intermediary })).resolvedSymbol?.symbol, child.yarn);
  }
});

test("a truncated Tiny file supplies explicit names but cannot establish unchanged names", async t => {
  const tiny = [
    "tiny\t2\t0\tofficial\tintermediary\tyarn",
    "c\ta\tinter/A\tyarn/Kid",
    "c\texample/Gl\texample/Gl\texample/Gl",
    ...Array.from({ length: 512 }, (_, i) => `\tm\t()V\tfiller${i}\tfiller${i}\tfiller${i}`),
    "\tm\t()V\t_map\t_map\tmap"
  ].join("\n");
  const gl = "example.Gl";
  const hierarchy = async () => ({
    fields: [], constructors: [], warnings: [],
    methods: [{ ownerFqn: gl, name: "_map", jvmDescriptor: "()V", javaSignature: "void _map()", accessFlags: 1, isSynthetic: false }],
    context: { minecraftVersion: version, mappingNamespace: "obfuscated" as const, mappingType: "obfuscated", jarSignature: "", generatedAt: "" }
  });

  for (const budget of ["1000000", "1"]) {
    await withEnv({ MCP_LOOM_TINY_MAX_INDEX_ENTRIES: budget }, async () => {
      const { service, query } = await fixture(t, "merged");
      await writeFabricLoomTinyCache(query.gradleUserHome, tiny, version);
      const names = { ...query, sourceMapping: "mojang", targetMapping: "yarn" } as const;
      const explicit = await service.findMapping({ ...names, kind: "class", name: child.mojang });
      assert.equal(explicit.resolvedSymbol?.symbol, child.yarn);
      assert.equal(explicit.warnings.some(warning => warning.includes("index budget")), budget === "1");

      const method = { kind: "method", name: "_map", owner: gl, signatureMode: "exact", descriptor: "()V" } as const;
      for (const readHierarchy of [undefined, hierarchy]) {
        const result = await service.findMapping({ ...names, ...method }, readHierarchy);
        assert.equal(result.status, budget === "1" ? "not_found" : "resolved");
        assert.equal(result.resolvedSymbol?.symbol, budget === "1" ? undefined : `${gl}.map()V`);
      }
      const exists = await service.checkSymbolExists({ ...query, ...method, sourceMapping: "yarn" }, hierarchy);
      assert.equal(exists.status, "not_found");
    });
  }
});
