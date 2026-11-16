import assert from "node:assert/strict";
import { expectAppErrorCode } from "../../helpers/expect-app-error.ts";
import test from "node:test";

import { createError, ERROR_CODES } from "../../../src/errors.ts";
import {
  BatchSymbolExistsService,
  type BatchSymbolExistsDeps,
  type BatchSymbolExistsInput
} from "../../../src/entry-tools/batch-symbol-exists-service.ts";
import type {
  CheckSymbolExistsInput,
  ResolveArtifactOutput
} from "../../../src/source-service.ts";
import "../../helpers/deprecated-tools-on.ts";
import "../../../src/index.ts";
import { buildOkExistence, buildResolved } from "../../helpers/batch-fixtures.ts";

function buildDeps(opts: {
  failName?: string;
  resolved?: ResolveArtifactOutput;
  resolveCallSpy?: { count: number };
  checkedNames?: string[];
}): BatchSymbolExistsDeps {
  return {
    resolveArtifact: async () => {
      if (opts.resolveCallSpy) opts.resolveCallSpy.count += 1;
      return opts.resolved ?? buildResolved();
    },
    checkSymbolExists: async (input) => {
      opts.checkedNames?.push(input.name);
      if (opts.failName && input.name === opts.failName) {
        throw createError({
          code: ERROR_CODES.CLASS_NOT_FOUND,
          message: `not found: ${input.name}`
        });
      }
      return buildOkExistence(input);
    }
  };
}

const baseInput: Omit<BatchSymbolExistsInput, "entries"> = {
  target: { kind: "version", value: "1.21.10" }
};

test("E1: 3 mixed-kind entries (class, method, field) return ok in input order", async () => {
  const service = new BatchSymbolExistsService(buildDeps({}));
  const out = await service.execute({
    ...baseInput,
    entries: [
      { kind: "class", name: "net.minecraft.world.entity.LivingEntity" },
      { kind: "method", owner: "net.minecraft.world.entity.LivingEntity", name: "tick", descriptor: "()V" },
      { kind: "field", owner: "net.minecraft.world.entity.LivingEntity", name: "airSupply" }
    ]
  });
  assert.equal(out.summary.ok, 3);
  for (let i = 0; i < 3; i++) assert.equal(out.results[i]!.index, i);
});

test("per-entry signatureMode override flows through to checkSymbolExists", async () => {
  const seen: CheckSymbolExistsInput[] = [];
  const deps: BatchSymbolExistsDeps = {
    resolveArtifact: async () => buildResolved(),
    checkSymbolExists: async (input) => {
      seen.push(input);
      return buildOkExistence(input);
    }
  };
  const service = new BatchSymbolExistsService(deps);
  await service.execute({
    ...baseInput,
    entries: [
      { kind: "method", owner: "Owner", name: "tick", signatureMode: "name-only" },
      { kind: "method", owner: "Owner", name: "tick", descriptor: "()V", signatureMode: "exact" }
    ]
  });
  assert.equal(seen[0]!.signatureMode, "name-only");
  assert.equal(seen[1]!.signatureMode, "exact");
});

test("E4: shared resolution runs exactly once and version is derived from version target", async () => {
  const seen: CheckSymbolExistsInput[] = [];
  const spy = { count: 0 };
  const deps: BatchSymbolExistsDeps = {
    resolveArtifact: async () => {
      spy.count += 1;
      return buildResolved();
    },
    checkSymbolExists: async (input) => {
      seen.push(input);
      return buildOkExistence(input);
    }
  };
  const service = new BatchSymbolExistsService(deps);
  await service.execute({
    ...baseInput,
    entries: [
      { kind: "class", name: "a.A" },
      { kind: "class", name: "b.B" }
    ]
  });
  assert.equal(spy.count, 1);
  assert.equal(seen[0]!.version, "1.21.10");
  assert.equal(seen[1]!.version, "1.21.10");
  // Source mapping derived from the resolved artifact.
  assert.equal(seen[0]!.sourceMapping, "obfuscated");
});

test("E4 (workspace): version is derived from workspace provenance.detected.minecraftVersion", async () => {
  const seen: CheckSymbolExistsInput[] = [];
  const deps: BatchSymbolExistsDeps = {
    resolveArtifact: async () => buildResolved({ minecraftVersion: "1.20.4" }),
    checkSymbolExists: async (input) => {
      seen.push(input);
      return buildOkExistence(input);
    }
  };
  const service = new BatchSymbolExistsService(deps);
  await service.execute({
    target: { kind: "workspace" },
    projectPath: "/tmp/proj",
    entries: [{ kind: "class", name: "a.A" }]
  });
  assert.equal(seen[0]!.version, "1.20.4");
});

test("E7: per-entry suggestedCall proposes check-symbol-exists and validates", async () => {
  const { validateToolParams } = await import("../../../src/tool-schema-registry.ts");
  // The suggestedCall is synthesized from the entry, then validated against
  // the check-symbol-exists schema before publication. The schema rejects
  // bare names for kind=class (must be FQCN), so use a qualified name here.
  const service = new BatchSymbolExistsService(buildDeps({ failName: "boom.X" }));
  const out = await service.execute({
    ...baseInput,
    entries: [{ kind: "class", name: "boom.X" }]
  });
  const suggested = (out.results[0] as { error: { suggestedCall?: { tool: string; params: Record<string, unknown> } } }).error.suggestedCall;
  assert.ok(suggested);
  assert.equal(suggested!.tool, "check-symbol-exists");
  assert.equal(suggested!.params.version, "1.21.10");
  assert.equal(suggested!.params.sourceMapping, "obfuscated");
  assert.equal(validateToolParams(suggested!.tool, suggested!.params).valid, true);
});

test("E8: detail=summary strips empty arrays and applies mapping projection", async () => {
  const service = new BatchSymbolExistsService(buildDeps({}));
  const out = await service.execute({
    ...baseInput,
    detail: "summary",
    entries: [{ kind: "class", name: "a.A" }]
  });
  const result = (out.results[0] as { result: Record<string, unknown> }).result;
  assert.ok(!("warnings" in result));
  assert.ok(!("ambiguityReasons" in result));
});

test("ERR_WORKSPACE_VERSION_UNRESOLVED when shared artifact lacks Minecraft version", async () => {
  const deps: BatchSymbolExistsDeps = {
    resolveArtifact: async () => {
      const resolved = buildResolved();
      // Wipe both provenance.workspaceResolution and .version so no MC version
      // can be derived.
      const stripped: ResolveArtifactOutput = {
        ...resolved,
        version: undefined
      };
      return stripped;
    },
    checkSymbolExists: async (input) => buildOkExistence(input)
  };
  const service = new BatchSymbolExistsService(deps);
  await assert.rejects(
    service.execute({
      ...baseInput,
      entries: [{ kind: "class", name: "a.A" }]
    }),
    expectAppErrorCode(ERROR_CODES.WORKSPACE_VERSION_UNRESOLVED)
  );
});

test("E2: failFast=false (default) keeps running and preserves the entry's underlying code", async () => {
  const checkedNames: string[] = [];
  const service = new BatchSymbolExistsService(buildDeps({ failName: "example.Doom", checkedNames }));
  const out = await service.execute({
    ...baseInput,
    // Dispatch the second entry only after the first fails, so the default matters.
    concurrency: 1,
    entries: [
      { kind: "class", name: "example.Doom" },
      { kind: "class", name: "example.OkB" }
    ]
  });
  assert.equal((out.results[0] as { error: { code: string } }).error.code, ERROR_CODES.CLASS_NOT_FOUND);
  const second = out.results[1]!;
  assert.equal(second.status, "ok", "the default must dispatch the entry after a failure");
  assert.ok("result" in second);
  assert.equal(second.result.status, "resolved");
  assert.equal(out.summary.ok, 1);
  assert.equal(out.summary.error, 1);
  assert.deepEqual(checkedNames, ["example.Doom", "example.OkB"]);
});
