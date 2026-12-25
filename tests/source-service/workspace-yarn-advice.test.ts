import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { javaRunner, type JavaProcessOptions } from "../../src/java-process.ts";
import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { registerToolSchema } from "../../src/tool-schema-registry.ts";
import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import type { CatalogNextAction } from "../../src/tools/types.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { withGlobalFetch } from "../helpers/env.ts";
import { exactClassMapping } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

for (const spec of CATALOG_TOOL_SPECS) registerToolSchema(spec.name, spec.inputSchema);

for (const [version, mapping] of [
  ["19w14a", "obfuscated"], ["25w45a", "mojang"],
  ["1.21.10", "mojang"], ["1.14.4", "mojang"], ["1.14.4-pre7", "obfuscated"], ["1.14.3", "obfuscated"]
] as const) {
  test(`Yarn workspace and version targets offer an executable ${mapping} resolve for ${version}`, async t => {
    const root = await mkdtemp(join(tmpdir(), "workspace-yarn-advice-"));
    const projectPath = join(root, "project");
    await mkdir(projectPath);
    await writeFile(join(projectPath, "gradle.properties"), `minecraft_version=${version}\n`);
    await writeFile(join(projectPath, "build.gradle"), `dependencies { mappings "net.fabricmc:yarn:${version}+build.1:v2" }\n`);
    const client = join(root, "client.jar");
    await createJar(client, {
      "example/Level.class": buildClassFile({
        internalName: "example/Level", fields: [{ name: "isClientSide", descriptor: "Z", accessFlags: 1 }]
      })
    });
    const tinyRemapperJarPath = join(root, "remapper.jar");
    const vineflowerJarPath = join(root, "vineflower.jar");
    await writeFile(tinyRemapperJarPath, "stub");
    await writeFile(vineflowerJarPath, "stub");
    const config = buildTestConfig(root, { tinyRemapperJarPath, vineflowerJarPath });
    const services = new SourceService(config);
    await mkdir(join(config.cacheDir, "mappings"), { recursive: true });
    await writeFile(join(config.cacheDir, "mappings", version + "-mojang-merged.tiny"), "tiny\t2\t0\tobfuscated\tmojang\n");
    t.mock.method(services.versionService, "resolveVersionJar", async (requested: string) => {
      assert.equal(requested, version);
      return { version, jarPath: client, source: "downloaded", clientJarUrl: "cache:index" };
    });
    t.mock.method(services.versionService, "resolveVersionMappings", async () => ({
      version, clientMappingsUrl: mapping === "mojang" ? "cache:mappings" : undefined
    }));
    t.mock.method(services.mappingService, "checkMappingHealth", async () => ({ mojangMappingsAvailable: mapping === "mojang" }));
    t.mock.method(services.mappingService, "findMapping", async ({ kind, name, sourceMapping, targetMapping }) => {
      if (sourceMapping === "yarn" && targetMapping === "mojang" && kind === "class" && name === "example.World") {
        return exactClassMapping("example.Level");
      }
      if (sourceMapping === "mojang" && targetMapping === "yarn") {
        if (kind === "class" && name === "example.Level") return exactClassMapping("example.World");
        if (kind === "field" && name === "isClientSide") {
          return { resolved: true, resolvedSymbol: { owner: "example.World", name: "isClient" } };
        }
      }
      return { resolved: false };
    });
    t.mock.method(javaRunner, "assertAvailable", async () => {});
    t.mock.method(javaRunner, "run", async ({ jarPath, args }: JavaProcessOptions) => {
      if (jarPath === tinyRemapperJarPath) {
        await copyFile(client, args[1]!);
      } else {
        const dir = join(args.at(-1)!, "example");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "Level.java"), "package example;\npublic class Level { public boolean isClientSide; }\n");
      }
      return { exitCode: 0, stdoutTail: "", stderrTail: "" };
    });
    const run = async (tool: string, params: Record<string, unknown>) => {
      const spec = CATALOG_TOOL_SPECS.find(entry => entry.name === tool)!;
      const reply = await runCatalogTool(spec, params, {
        services, sqlitePath: config.sqlitePath, heavyGate: heavyToolExecutionGate, isHeavy: () => false, recordToolCall: () => {}
      });
      return reply.structuredContent as {
        result?: {
          artifact: { artifactId: string; mappingApplied: string };
          items?: { status: string; members?: { fields: { name: string }[] }; sourceText?: string }[];
        };
        error?: { code: string; hints: string[] };
        meta: { nextActions?: CatalogNextAction[] };
      };
    };
    const inputs: Record<string, Record<string, unknown>> = {
      "artifact-resolve": { detail: "full" },
      "file-list": { prefix: "example/" },
      "file-read": { filePath: "example/Level.java" },
      "source-read": { classes: ["example.World"], mode: "full" },
      "member-list": { classes: ["example.World"], memberPattern: "isClient", access: "all" }
    };
    await withGlobalFetch(async () => new Response(null, { status: 404 }), async () => {
      for (const request of [
        { target: { kind: "workspace", projectPath } },
        { target: { kind: "version", version }, mapping: "yarn" }
      ]) {
        for (const [tool, params] of Object.entries(inputs)) {
          if (request.mapping && tool.startsWith("file-")) continue;
          const reply = await run(tool, { ...request, ...params });
          assert.equal(reply.error?.code, "ERR_MAPPING_NOT_APPLIED", JSON.stringify(reply));
          const hint = reply.error.hints.join(" ");
          assert.ok(hint.includes(`Minecraft ${version}`), hint);
          assert.doesNotMatch(hint, /genSources|Retry with target.kind="workspace"|Retry with mapping=obfuscated/);
          if (mapping === "mojang") {
            assert.match(hint, /only in Mojang names.*artifactId.*Yarn.*mapping: "yarn".*source text.*Mojang/i);
          } else {
            assert.match(hint, /obfuscated/);
            assert.doesNotMatch(hint, /mapping: "yarn"/);
          }
          const action = reply.meta.nextActions?.[0];
          assert.deepEqual(action, { tool: "artifact-resolve", params: { target: { kind: "version", version }, mapping } });
          const retried = await run(action.tool, action.params);
          assert.equal(retried.result?.artifact.mappingApplied, mapping, JSON.stringify(retried));
          if (mapping !== "mojang" || !params.classes) continue;
          const target = { kind: "artifact", artifactId: retried.result.artifact.artifactId };
          const read = await run(tool, { target, mapping: "yarn", ...params });
          const item = read.result?.items?.[0];
          assert.equal(item?.status, "ok", JSON.stringify(read));
          if (tool === "member-list") assert.deepEqual(item.members!.fields.map(field => field.name), ["isClient"]);
          else assert.match(item.sourceText!, /class Level .*boolean isClientSide/);
        }
      }
    });
  });
}
