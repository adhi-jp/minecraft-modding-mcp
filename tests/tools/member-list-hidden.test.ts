import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { memberListSpec } from "../../src/tools/families/source.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import { DETAIL_LEVELS } from "../../src/tools/schemas.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { seedIndexedArtifact } from "../helpers/seed-artifact.ts";
import { exactClassMapping } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

test("member-list translates hidden fields only for a translated pattern and warns only about visible fields", async t => {
  const root = await mkdtemp(join(tmpdir(), "member-list-hidden-"));
  const binaryJarPath = join(root, "members.jar");
  const className = "example.Target";
  await createJar(binaryJarPath, {
    "example/Target.class": buildClassFile({
      internalName: "example/Target",
      fields: [
        { name: "fuelVisible", descriptor: "I", accessFlags: 1 },
        { name: "secret", descriptor: "I", accessFlags: 2 },
        { name: "unmapped", descriptor: "I", accessFlags: 0 }
      ]
    })
  });
  const config = buildTestConfig(root);
  const services = new SourceService(config);
  const artifactId = "hidden";
  seedIndexedArtifact(services, {
    artifactId, binaryJarPath, origin: "local-jar", version: "1.21.10", mappingApplied: "mojang", requestedMapping: "mojang",
    qualityFlags: [], files: [{ filePath: "example/Target.java", content: "package example; class Target {}" }], symbols: []
  });
  const translated: string[] = [];
  t.mock.method(services.mappingService, "findMapping", async ({ kind, name }) => {
    if (kind === "class") return exactClassMapping(className);
    translated.push(name);
    return name === "secret"
      ? { resolved: true, resolvedSymbol: { owner: className, name: "fuelHidden" } }
      : { resolved: false };
  });
  for (const memberPattern of [undefined, "fuel"]) {
    translated.length = 0;
    const reply = await runCatalogTool(memberListSpec, {
      target: { kind: "artifact", artifactId }, classes: [className], mapping: "yarn", memberPattern
    }, { services, sqlitePath: config.sqlitePath, heavyGate: heavyToolExecutionGate, isHeavy: () => false, recordToolCall: () => {} });
    const envelope = reply.structuredContent as {
      result?: { items: { counts: Record<string, number> }[] };
      meta: { warnings: { message: string }[] };
    };
    assert.equal(envelope.result?.items[0].counts.hiddenByAccess, memberPattern ? 1 : 2, JSON.stringify(envelope));
    const warnings = envelope.meta.warnings.map(w => w.message).join(" ");
    assert.match(warnings, /Could not remap 1 field .*\(fuelVisible\)/);
    assert.doesNotMatch(warnings, /secret|unmapped/);
    assert.deepEqual(translated.sort(), memberPattern ? ["fuelVisible", "secret", "unmapped"] : ["fuelVisible"]);
  }
});

test("member-list counts only matching hidden members before paging at every detail level", async () => {
  const root = await mkdtemp(join(tmpdir(), "member-list-hidden-"));
  const jarPath = join(root, "members.jar");
  await createJar(jarPath, {
    "example/Target.class": buildClassFile({
      internalName: "example/Target",
      fields: [
        { name: "fuel", descriptor: "I", accessFlags: 2 },
        { name: "fuelSynthetic", descriptor: "I", accessFlags: 0x1002 },
        { name: "other", descriptor: "I", accessFlags: 2 }
      ],
      methods: [
        { name: "fuelLeft", descriptor: "()I", accessFlags: 0 },
        { name: "fuelLimit", descriptor: "()I", accessFlags: 4 },
        { name: "fuelUsed", descriptor: "()I", accessFlags: 1 }
      ]
    })
  });
  const config = buildTestConfig(root);
  const services = new SourceService(config);
  const list = async (options: Record<string, unknown>) => {
    const reply = await runCatalogTool(memberListSpec, {
      target: { kind: "jar", jarPath }, classes: ["example.Target"], memberPattern: "fuel", limit: 1, ...options
    }, { services, sqlitePath: config.sqlitePath, heavyGate: heavyToolExecutionGate, isHeavy: () => false, recordToolCall: () => {} });
    const envelope = reply.structuredContent as { result?: { items: { counts: Record<string, number> }[] } };
    assert.ok(envelope.result, JSON.stringify(envelope));
    return envelope.result.items[0]!.counts;
  };
  for (const detail of DETAIL_LEVELS) {
    assert.deepEqual(await list({ detail }), { constructors: 0, fields: 0, methods: 2, total: 2, hiddenByAccess: 2 });
  }
  assert.equal((await list({ includeSynthetic: true })).hiddenByAccess, 3);
  assert.deepEqual(await list({ access: "all" }), { constructors: 0, fields: 1, methods: 3, total: 4 });
  assert.equal("hiddenByAccess" in await list({ memberPattern: "fuelUsed" }), false);
  assert.deepEqual(await list({ memberPattern: "other" }), { constructors: 0, fields: 0, methods: 0, total: 0, hiddenByAccess: 1 });
});
