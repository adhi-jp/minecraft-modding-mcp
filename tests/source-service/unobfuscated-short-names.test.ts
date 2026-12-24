import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

const base = { version: "26.2", sourceMapping: "mojang", nameMode: "auto" } as const;
const method = { ...base, kind: "method", owner: "Stone", name: "roll", descriptor: "()V", signatureMode: "exact" } as const;

async function runtime(t: TestContext, readable = true) {
  const projectPath = await mkdtemp(join(tmpdir(), "short-runtime-"));
  const jarPath = join(projectPath, "client.jar");
  const service = new SourceService(buildTestConfig(projectPath));
  t.after(async () => {
    service.db.close();
    await rm(projectPath, { recursive: true, force: true });
  });
  t.mock.method(service.versionService, "resolveVersionJar", async () => ({ jarPath }));
  if (readable) {
    const stone = (internalName: string) => buildClassFile({
      internalName, methods: [{ name: "roll", descriptor: "()V", accessFlags: 1 }]
    });
    await createJar(jarPath, {
      ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`pkg${i}/package-info.class`, stone(`pkg${i}/package-info`)])),
      "example/Stone.class": stone("example/Stone"),
      "example/Stone$Part.class": stone("example/Stone$Part"),
      "META-INF/versions/21/example/Stone.class": stone("example/Stone"),
      "one/Twin.class": stone("one/Twin"),
      "two/Twin.class": buildClassFile({ internalName: "two/Twin" }),
      "Root.class": stone("Root"),
      "example/Root.class": stone("example/Root")
    });
  }
  return { service, projectPath };
}

test("runtime class and member checks keep the query and load the unique binary name", async t => {
  const { service } = await runtime(t);
  const found = await service.checkSymbolExists({ ...base, kind: "class", name: "Stone" });
  assert.equal(found.querySymbol.name, "Stone");
  assert.equal(found.resolvedSymbol?.name, "example.Stone");
  const hierarchy = new Map();
  for (const owner of ["Stone", "Stone$Part", "Root"]) {
    const result = await service.checkSymbolExists({ ...method, owner }, hierarchy);
    assert.equal(result.querySymbol.owner, owner);
    assert.equal(result.resolvedSymbol?.owner, owner === "Root" ? "Root" : `example.${owner}`);
    assert.equal(result.candidates[0]?.symbol, result.resolvedSymbol?.symbol);
    assert.equal(result.declaredBy, undefined);
    assert.equal(result.mappingContext.runtimeValidated, true);
  }
  assert.equal((await service.checkSymbolExists({ ...method, nameMode: "fqcn" })).status, "not_found");
});

test("runtime ambiguity lists classes even when only one declares the method", async t => {
  const { service } = await runtime(t);
  for (const query of [{ ...base, kind: "class", name: "Twin" } as const, { ...method, owner: "Twin" }]) {
    const result = await service.checkSymbolExists({ ...query, maxCandidates: 1 });
    assert.equal(result.status, "ambiguous");
    assert.equal(result.candidateCount, 2);
    assert.equal(result.candidatesTruncated, true);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0]?.kind, "class");
    assert.ok(result.warnings.some(w => w.includes("one.Twin") && w.includes("two.Twin")));
  }
});

test("runtime ambiguity warnings name at most five classes and count the rest", async t => {
  const { service } = await runtime(t);
  const result = await service.checkSymbolExists({ ...base, kind: "class", name: "package-info", maxCandidates: 7 });
  assert.equal(result.status, "ambiguous");
  assert.equal(result.candidateCount, 7);
  assert.equal(result.candidates.length, 7);
  const warning = result.warnings.find(w => w.includes("package-info"))!;
  assert.equal(warning.match(/pkg\d+\.package-info/g)?.length, 5);
  assert.match(warning, /and 2 more/);
});

test("runtime checks distinguish an absent simple name from an unreadable class list", async t => {
  const { service } = await runtime(t);
  const unreadable = await runtime(t, false);
  for (const query of [{ ...base, kind: "class", name: "Part" } as const, { ...method, owner: "Part" }]) {
    const missing = await service.checkSymbolExists(query);
    assert.equal(missing.status, "not_found");
    assert.match(missing.warnings.join(" "), /no top-level class .*simple name "Part".*Outer\$Inner/i);
    const unavailable = await unreadable.service.checkSymbolExists(query);
    assert.equal(unavailable.status, "mapping_unavailable");
    assert.match(unavailable.warnings.join(" "), /class list of the Minecraft 26\.2 runtime JAR could not be read/);
  }
});

test("a workspace without a mappings declaration resolves short owners against the runtime", async t => {
  const { service, projectPath } = await runtime(t);
  await writeFile(join(projectPath, "build.gradle"), "dependencies {}");
  const input = { version: base.version, projectPath, sourceMapping: base.sourceMapping };
  const result = await service.resolveWorkspaceSymbol({ ...input, kind: "class", name: "Stone" });
  assert.equal(result.resolvedSymbol?.name, "example.Stone");
  const member = await service.resolveWorkspaceSymbol({ ...method, projectPath });
  assert.equal(member.resolvedSymbol?.owner, "example.Stone");
  const ambiguous = await service.resolveWorkspaceSymbol({ ...method, projectPath, owner: "Twin", maxCandidates: 1 });
  assert.equal(ambiguous.status, "ambiguous");
  assert.equal(ambiguous.candidatesTruncated, true);
});

test("workspace class queries keep simple-name lookup in fqcn mode on unobfuscated versions", async t => {
  const { service, projectPath } = await runtime(t);
  await writeFile(join(projectPath, "build.gradle"), "dependencies {}");
  const result = await service.resolveWorkspaceSymbol({
    ...base, projectPath, kind: "class", name: "Stone", nameMode: "fqcn"
  });
  assert.equal(result.resolvedSymbol?.name, "example.Stone");
});
