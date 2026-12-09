import assert from "node:assert/strict";
import test from "node:test";

import type { SourceService } from "../../src/source-service.ts";
import { loadMixinStageBudgets } from "../../src/mixin-validator.ts";
import { createMixinPipelineContext } from "../../src/source/validate-mixin/pipeline-context.ts";
import { runMappingHealthStage } from "../../src/source/validate-mixin/pipeline/mapping-health.ts";

test("mixin mapping-health stage probes the mapping graph of the project its target lookups use", async () => {
  const probes: Array<{ projectPath?: string }> = [];
  const svc = {
    mappingService: {
      async checkMappingHealth(input: { projectPath?: string }) {
        probes.push(input);
        return {
          mojangMappingsAvailable: true,
          tinyMappingsAvailable: true,
          memberRemapAvailable: true,
          degradations: []
        };
      }
    }
  } as unknown as SourceService;
  const ctx = createMixinPipelineContext({
    input: { version: "1.21.10", projectPath: "/work/my-mod", gradleUserHome: "/work/gradle-home" },
    version: "1.21.10",
    source: "",
    requestedScope: "vanilla",
    currentSourcePriority: "loom-first",
    initialSourcePriority: "loom-first",
    stageEmitter: async () => {},
    stageBudgets: loadMixinStageBudgets(),
    testHooks: undefined,
    onStage: () => {}
  });
  ctx.requestedMapping = "yarn";

  await runMappingHealthStage(svc, ctx);

  assert.equal(probes.length, 1);
  assert.equal(probes[0]!.projectPath, "/work/my-mod");
});
