import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { buildTestConfig, createLoomService, installGradleUserHomeIsolation, TEST_TINY, withCwd } from "../helpers/mapping-service-fixtures.ts";

installGradleUserHomeIsolation();

const tiny = [
  TEST_TINY,
  "c\ta/b/D\tother/Other\tother/Other",
  "\tm\t(I)V\te\tinterMethod\tnamedMethod",
  "c\tx\tfirst/Twin\tfirst/Twin",
  "\tf\tI\ta\tvalue\tvalue",
  "\tm\t()V\tb\tread\tread",
  "\tm\t()V\tc\tshared\tshared",
  "c\tp/x\tsecond/Twin\tsecond/Twin",
  "\tm\t()V\tc\tshared\tshared",
  "c\tp/E\tp/Outer$Part\tp/Outer$Part",
  "\tf\tI\tf\tpart\tpart"
].join("\n");

async function fixture(t: TestContext) {
  const { service, root } = await createLoomService("short-class-", tiny);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { service, root };
}

const base = { version: "1.21.10", sourceMapping: "intermediary", targetMapping: "yarn", nameMode: "auto" } as const;
const method = { ...base, kind: "method", owner: "InterClass", name: "interMethod", descriptor: "(I)V", signatureMode: "exact" } as const;

test("a unique short owner gives the qualified method result and keeps the original query", async t => {
  const { service, root } = await fixture(t);
  const query = { ...method, projectPath: root };
  const qualified = { ...query, owner: "intermediary.pkg.InterClass" };
  for (const lookup of [
    (input: typeof qualified) => service.checkSymbolExists(input),
    (input: typeof qualified) => service.findMapping(input),
    (input: typeof qualified) => service.resolveMethodMappingExact(input)
  ]) {
    const full = await lookup(qualified);
    assert.equal(full.status, "resolved");
    const short = await lookup(query);
    assert.equal(short.querySymbol.symbol, "InterClass.interMethod(I)V");
    assert.deepEqual({ ...short, querySymbol: full.querySymbol }, full);
  }
  assert.equal((await service.checkSymbolExists({ ...query, nameMode: "fqcn" })).status, "not_found");
  assert.equal((await service.resolveMethodMappingExact({ ...query, nameMode: "fqcn" })).status, "not_found");
  assert.equal((await service.findMapping({ ...query, nameMode: "fqcn" })).status, "ambiguous");
  assert.equal((await service.findMapping(query)).status, "resolved");
});

test("ambiguous owners return classes before member filters and limits unless findMapping has an owner hint", async t => {
  const { service, root } = await fixture(t);
  const query = { ...method, projectPath: root, owner: "Twin", name: "read", descriptor: "()V", maxCandidates: 1 };
  const results = [
    await service.checkSymbolExists(query),
    await service.findMapping(query),
    await service.resolveMethodMappingExact(query)
  ];
  for (const result of results) {
    assert.equal(result.status, "ambiguous");
    assert.equal(result.candidateCount, 2);
    assert.equal(result.candidatesTruncated, true);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0]?.kind, "class");
    assert.match(result.candidates[0]!.name, /^(first|second)\.Twin$/);
    assert.ok(result.warnings.some(w => w.includes("first.Twin") && w.includes("second.Twin")));
  }
  const hinted = await service.findMapping({ ...query, name: "shared", disambiguation: { ownerHint: "first.Twin" } });
  assert.equal(hinted.status, "resolved");
  assert.equal(hinted.resolvedSymbol?.symbol, "first.Twin.shared()V");
  assert.equal(hinted.candidateCount, 1);
  assert.ok(hinted.warnings.some(w => w.includes("narrowed candidates from 2 to 1")));
});

test("mapping misses explain how to name nested classes in existing warnings only", async t => {
  const { service, root } = await fixture(t);
  const query = { ...method, projectPath: root, owner: "Part" };
  for (const result of [
    await service.findMapping(query),
    await service.findMapping({ ...base, projectPath: root, kind: "class", name: "Part" }),
    await service.resolveMethodMappingExact(query)
  ]) {
    assert.equal(result.status, "not_found");
    assert.ok(result.warnings.some(w => w.includes("Outer$Inner")));
  }
  const checked = await service.checkSymbolExists(query);
  assert.equal(checked.status, "not_found");
  assert.ok(!checked.warnings.some(w => w.includes("Outer$Inner")));
});

test("member lookup prefers exact default-package owners and matches the full binary simple name", async t => {
  const { service, root } = await fixture(t);
  const field = { ...base, projectPath: root, kind: "field", name: "part", owner: "Outer$Part" } as const;
  assert.equal((await service.checkSymbolExists(field)).resolvedSymbol?.symbol, "p.Outer$Part.part");
  assert.equal((await service.findMapping({ ...field, owner: "Part" })).status, "not_found");
  assert.equal((await service.findMapping({ ...method, projectPath: root, owner: "Missing" })).candidateCount, 0);
  const exact = { ...field, owner: "x", name: "a", sourceMapping: "obfuscated" } as const;
  assert.equal((await service.checkSymbolExists(exact)).resolvedSymbol?.symbol, "x.a");
  assert.equal((await service.findMapping(exact)).resolvedSymbol?.symbol, "first.Twin.value");
});

test("the class matrix uses a unique full identity and leaves competing classes unselected", async t => {
  const { service, root } = await fixture(t);
  const matrix = (className: string) => withCwd(root, () =>
    service.getClassApiMatrix({ version: base.version, classNameMapping: base.sourceMapping, className }));
  const full = await matrix("intermediary.pkg.InterClass");
  assert.ok(full.rowCount > 0);
  assert.deepEqual(await matrix("InterClass"), full);
  const ambiguous = await matrix("Twin");
  assert.equal(ambiguous.rowCount, 0);
  assert.deepEqual(ambiguous.rows, []);
  assert.ok(ambiguous.warnings.some(w => w.includes("first.Twin") && w.includes("second.Twin")));
});

test("workspace field mapping preserves ambiguous classes even with room for one candidate", async t => {
  const { SourceService } = await import("../../src/source-service.ts");
  const { service, root } = await fixture(t);
  await writeFile(join(root, "build.gradle"), 'dependencies { mappings "net.fabricmc:yarn:1.21.10+build.1:v2" }');
  const source = new SourceService(buildTestConfig(root, { sourceRepos: [] }));
  t.mock.method(source.mappingService, "findMapping", service.findMapping.bind(service));
  try {
    const result = await source.resolveWorkspaceSymbol({
      ...base, projectPath: root, kind: "field", owner: "Twin", name: "value", maxCandidates: 1
    });
    assert.equal(result.status, "ambiguous");
    assert.equal(result.candidateCount, 2);
    assert.equal(result.candidates[0]?.kind, "class");
  } finally {
    source.db.close();
  }
});
