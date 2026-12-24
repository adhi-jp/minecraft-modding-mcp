import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { MappingService } from "../../src/mapping-service.ts";
import { SourceService } from "../../src/source-service.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { buildTestConfig, createVersionServiceStub, writeFabricLoomTinyCache } from "../helpers/mapping-service-fixtures.ts";
import { createJar } from "../helpers/zip.ts";

const version = "1.21.8";
const outer = "net.minecraft.Container";
const inner = outer + "$2";
const rows = [
  ["c", "a", "net/minecraft/class_10", "net/minecraft/Container"],
  ["\tm\t(La;)V", "m", "method_20", ""],
  ["\tm\t(I)V", "n", "method_23", "resize"],
  ["\tm\t(J)V", "s", "method_23", ""],
  ["\tm\t(La;)V", "o", "method_21", "move"],
  ["\tf\tI", "p", "field_30", "width"],
  ["c", "a$2", "net/minecraft/class_10$2", ""],
  ["\tf\tI", "q", "field_31", ""],
  ["\tm\t()V", "r", "method_22", ""],
  ["c", "a$3", "net/minecraft/class_10$3", "net/minecraft/Container$Slot"],
  ["c", "b", "net/minecraft/class_11", ""]
];

async function fixture(t: TestContext, layout: "split" | "merged" | "intermediary") {
  const root = await mkdtemp(join(tmpdir(), "unnamed-yarn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = buildTestConfig(root, { sourceRepos: [] });
  const official = layout === "merged"
    ? ["tiny\t2\t0\tofficial\tintermediary\tnamed", ...rows.map(row => row.join("\t"))]
    : ["tiny\t2\t0\tofficial\tintermediary", ...rows.map(row => row.slice(0, 3).join("\t"))];
  await writeFabricLoomTinyCache(root, official.join("\n"), version);
  if (layout === "split") {
    const named = rows.filter(row => row[3]).map(([prefix, , inter, yarn]) =>
      [prefix!.replace("La;", "Lnet/minecraft/class_10;"), inter, yarn].join("\t"));
    await writeFabricLoomTinyCache(root, ["tiny\t2\t0\tintermediary\tnamed", ...named].join("\n"), version, "yarn.tiny");
  }
  const service = new MappingService(config, createVersionServiceStub());
  const query = { version, projectPath: root, gradleUserHome: root };
  return { root, config, query, service };
}

for (const layout of ["split", "merged"] as const) {
  test(`${layout} Tiny projects unnamed classes and their captured fields in both directions`, async t => {
    const { service, query } = await fixture(t, layout);
    const yarn = { ...query, sourceMapping: "yarn" } as const;
    for (const name of [inner, "net.minecraft.class_11"]) {
      assert.equal((await service.checkSymbolExists({ ...yarn, kind: "class", name })).status, "resolved");
    }
    const field = { kind: "field", owner: inner, name: "field_31" } as const;
    assert.equal((await service.checkSymbolExists({ ...yarn, ...field })).status, "resolved");
    for (const [mapping, owner, name] of [
      ["obfuscated", "a$2", "q"], ["intermediary", "net.minecraft.class_10$2", "field_31"]
    ] as const) {
      const from = { ...query, sourceMapping: mapping, targetMapping: "yarn" } as const;
      const to = { ...yarn, targetMapping: mapping };
      assert.equal((await service.findMapping({ ...from, kind: "class", name: owner })).resolvedSymbol?.symbol, inner);
      assert.equal((await service.findMapping({ ...to, kind: "class", name: inner })).resolvedSymbol?.symbol, owner);
      assert.equal((await service.findMapping({ ...from, kind: "field", owner, name })).resolvedSymbol?.symbol, inner + ".field_31");
      assert.equal((await service.findMapping({ ...to, ...field })).resolvedSymbol?.symbol, owner + "." + name);
    }
    assert.equal((await service.checkSymbolExists({ ...yarn, ...field, owner: outer })).status, "not_found");
    assert.equal((await service.checkSymbolExists({ ...yarn, kind: "class", name: outer + "$3" })).status, "not_found");
    assert.equal((await service.checkSymbolExists({ ...yarn, kind: "class", name: outer + "$4" })).status, "not_found");
  });

  test(`${layout} Tiny fills only unnamed members and preserves explicit Yarn names`, async t => {
    const { service, query } = await fixture(t, layout);
    const from = { ...query, sourceMapping: "obfuscated", targetMapping: "yarn", owner: "a" } as const;
    const method = { ...query, owner: outer, name: "method_20", sourceMapping: "yarn", descriptor: "(Lnet/minecraft/Container;)V" } as const;
    const mapped = await service.resolveMethodMappingExact({ ...from, name: "m", descriptor: "(La;)V" });
    assert.equal(mapped.resolvedSymbol?.symbol, outer + ".method_20" + method.descriptor);
    const reverse = { ...method, targetMapping: "obfuscated" } as const;
    assert.equal((await service.resolveMethodMappingExact(reverse)).resolvedSymbol?.symbol, "a.m(La;)V");
    assert.equal((await service.findMapping({ ...reverse, kind: "method" })).resolvedSymbol?.symbol, "a.m(La;)V");
    const check = { ...method, kind: "method", signatureMode: "exact" } as const;
    assert.equal((await service.checkSymbolExists(check)).resolvedSymbol?.symbol, mapped.resolvedSymbol?.symbol);
    assert.equal((await service.checkSymbolExists({ ...check, descriptor: "(I)V" })).status, "not_found");
    assert.equal((await service.checkSymbolExists({ ...check, name: "method_23", descriptor: "(I)V" })).status, "not_found");
    assert.equal((await service.checkSymbolExists({ ...check, name: "method_23", descriptor: "(J)V" })).status, "not_found");
    assert.equal((await service.checkSymbolExists({ ...check, name: "method_21" })).status, "not_found");
    assert.equal((await service.checkSymbolExists({ ...check, name: "move" })).status, "resolved");
    assert.equal((await service.resolveMethodMappingExact({ ...from, name: "n", descriptor: "(I)V" })).resolvedSymbol?.name, "resize");
    assert.equal((await service.resolveMethodMappingExact({ ...from, name: "o", descriptor: "(La;)V" })).resolvedSymbol?.name, "move");
    const field = { ...query, sourceMapping: "yarn", kind: "field", owner: outer } as const;
    assert.equal((await service.checkSymbolExists({ ...field, name: "field_30" })).status, "not_found");
    assert.equal((await service.checkSymbolExists({ ...field, name: "width" })).status, "resolved");
  });
}

test("Yarn renames on another owner exclude only the same kind of intermediary member", async t => {
  const { root, service, query } = await fixture(t, "intermediary");
  await writeFabricLoomTinyCache(root, [
    "tiny\t2\t0\tintermediary\tnamed",
    "c\tnet/minecraft/class_10\tnet/minecraft/Container",
    "c\tnet/minecraft/class_11\tnet/minecraft/Child",
    "\tm\t(I)V\tmethod_20\tresize",
    "\tf\tI\tfield_30\twidth",
    "\tf\tI\tmethod_21\tposition",
    "\tm\t()V\tfield_31\tread"
  ].join("\n"), version, "yarn.tiny");
  const yarn = { ...query, sourceMapping: "yarn", owner: outer } as const;
  for (const [kind, name, named] of [["method", "method_20", "resize"], ["field", "field_30", "width"]] as const) {
    assert.equal((await service.checkSymbolExists({ ...yarn, kind, name })).status, "not_found");
    assert.equal((await service.checkSymbolExists({ ...yarn, kind, name: named, owner: "net.minecraft.Child" })).status, "resolved");
  }
  assert.equal((await service.checkSymbolExists({ ...yarn, kind: "method", name: "method_21" })).status, "resolved");
  assert.equal((await service.checkSymbolExists({ ...yarn, kind: "field", name: "field_31", owner: inner })).status, "resolved");
});

test("a Yarn supplement indexes only missing classes and reuses the intermediary member records", async t => {
  const root = await mkdtemp(join(tmpdir(), "yarn-supplement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const official = ["tiny\t2\t0\tofficial\tintermediary"];
  const named = ["tiny\t2\t0\tintermediary\tnamed"];
  const classes = 100;
  for (let i = 0; i < classes; i++) {
    const name = `net/minecraft/class_${i}`;
    official.push(`c\tx${i}\t${name}`);
    named.push(`c\t${name}\tnet/minecraft/Block${i}`);
    for (let j = 0; j < 20; j++) {
      const member = `method_${20 * i + j}`;
      official.push(`\tm\t()V\tm${j}\t${member}`);
      if (j < 16) named.push(`\tm\t()V\t${member}\tnamed${j}`);
    }
    if (i % 10 === 0) official.push(`c\tx${i}$1\t${name}$1`, `\tf\tI\tf\tfield_${i}`);
  }
  await writeFabricLoomTinyCache(root, official.join("\n"), version);
  const path = join(root, "named.jar");
  await createJar(path, { "mappings/mappings.tiny": named.join("\n") });
  const jar = await readFile(path);
  const service = new MappingService(buildTestConfig(root), createVersionServiceStub(), async input =>
    new Response(String(input).endsWith(".xml") ? `<version>${version}+build.1</version>` : jar));
  const graph = await service["loadGraph"](version, "loom-first", "full", root, root);
  assert.equal(graph.recordsByTarget.has("yarn"), false);
  const result = await service.checkSymbolExists({
    version, projectPath: root, gradleUserHome: root, sourceMapping: "yarn",
    kind: "field", owner: "net.minecraft.Block0$1", name: "field_0"
  });
  assert.equal(result.status, "resolved");
  const records = [...graph.pairs.values()].reduce((sum, pair) => sum + pair.index.records.size, 0);
  const original = 2 * (official.length + named.length - 2);
  assert.equal(records - original, 2 * classes / 10);
  const members = [...graph.unnamedYarnMembers!.values()].flat();
  assert.equal(members.length, classes * 4 + classes / 10);
  const intermediary = new Set(graph.recordsByTarget.get("intermediary"));
  assert.ok(members.every(record => intermediary.has(record)));
});

test("a mixin targeting an anonymous class sees its synthetic method and field only with Yarn loaded", async t => {
  for (const layout of ["intermediary", "split"] as const) {
    const { config, query, service, root } = await fixture(t, layout);
    const jarPath = join(root, "client.jar");
    await createJar(jarPath, {
      "a$2.class": buildClassFile({
        internalName: "a$2",
        fields: [{ name: "q", descriptor: "I", accessFlags: 0x1002 }],
        methods: [{ name: "r", descriptor: "()V", accessFlags: 0x1002 }]
      })
    });
    const source = new SourceService(config);
    t.after(() => source.db.close());
    Object.assign(source, { mappingService: service });
    t.mock.method(source.versionService, "resolveVersionJar", async () => ({ version, jarPath }));
    const result = await source.validateMixin({
      ...query, mapping: "yarn", reportMode: "full",
      input: { mode: "inline", source: [
        '@Mixin(targets = "net.minecraft.Container$2")',
        "abstract class NestedMixin {",
        "  @Shadow private int field_31;",
        '  @Inject(method = "method_22()V", at = @At("HEAD"))',
        "  private void before() {}",
        "}"
      ].join("\n") }
    });
    const single = result.results[0]?.result;
    if (layout === "intermediary") {
      assert.equal(single?.validationStatus, "partial");
      const check = await service.checkSymbolExists({ ...query, kind: "class", sourceMapping: "yarn", name: inner });
      assert.equal(check.status, "mapping_unavailable");
    } else {
      assert.deepEqual(single?.issues, []);
      assert.equal(single?.validationStatus, "full");
      assert.equal(single?.summary.membersValidated, 2);
    }
  }
});
