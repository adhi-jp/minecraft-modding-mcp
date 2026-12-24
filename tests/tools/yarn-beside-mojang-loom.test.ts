import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { withEnv, withGlobalFetch } from "../helpers/env.ts";
import { buildTestConfig, writeFabricLoomTinyCache } from "../helpers/mapping-service-fixtures.ts";
import { createJar } from "../helpers/zip.ts";

const version = "1.21.7";
const base = "https://fixture.test";
const mojang = "net.minecraft.client.Minecraft";
const yarn = "net.minecraft.client.MinecraftClient";
const source = [
  "import org.spongepowered.asm.mixin.Mixin;",
  "import org.spongepowered.asm.mixin.Shadow;",
  `import ${yarn};`,
  "@Mixin(MinecraftClient.class)",
  "public abstract class ClientMixin {",
  "  @Shadow private int ticks;",
  "}"
].join("\n");

for (const available of [true, false]) {
  test(`Yarn symbols and mixins beside Mojang Loom mappings when Maven ${available ? "serves Yarn" : "has no Yarn"}`, async t => {
    const root = await mkdtemp(join(tmpdir(), "catalog-loom-yarn-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFabricLoomTinyCache(root, [
      "tiny\t2\t0\tofficial\tintermediary\tnamed",
      "c\tab\tinter/Client\tnet/minecraft/client/Minecraft",
      "\tf\tI\tx\tfield_1\ttickCount"
    ].join("\n"), version);
    const jar = join(root, "client.jar");
    await createJar(jar, {
      "ab.class": buildClassFile({
        internalName: "ab", fields: [{ name: "x", descriptor: "I", accessFlags: 1 }]
      })
    });
    const yarnJar = join(root, "yarn.jar");
    await createJar(yarnJar, {
      "mappings/mappings.tiny": [
        "tiny\t2\t0\tintermediary\tnamed",
        "c\tinter/Client\tnet/minecraft/client/MinecraftClient",
        "\tf\tI\tfield_1\tticks"
      ].join("\n")
    });
    const fetchFn: typeof fetch = async input => {
      const url = String(input);
      if (url === base + "/manifest.json") return Response.json({
        latest: { release: version, snapshot: version },
        versions: [{ id: version, type: "release", url: base + "/version.json" }]
      });
      if (url === base + "/version.json") return Response.json({
        id: version, libraries: [],
        downloads: { client: { url: base + "/client.jar" }, client_mappings: { url: base + "/client.txt" } }
      });
      if (url === base + "/client.jar") return new Response(await readFile(jar));
      if (url === base + "/client.txt") return new Response(`${mojang} -> ab:\n    int tickCount -> x\n`);
      if (available && url.endsWith(".xml")) return new Response(`<version>${version}+build.1</version>`);
      if (available && url.includes("/yarn/")) return new Response(await readFile(yarnJar));
      return new Response(null, { status: 404 });
    };
    await withEnv({ GRADLE_USER_HOME: root, MCP_VERSION_MANIFEST_URL: base + "/manifest.json" }, () =>
      withGlobalFetch(fetchFn, async () => {
        const services = new SourceService(buildTestConfig(root));
        const call = async (name: string, args: object) => {
          const spec = CATALOG_TOOL_SPECS.find(tool => tool.name === name)!;
          const response = await runCatalogTool(spec, args, {
            services, heavyGate: heavyToolExecutionGate, isHeavy: () => false,
            recordToolCall: () => {}, sqlitePath: services.config.sqlitePath
          });
          const envelope = response.structuredContent as {
            result: Record<string, any>; error?: unknown; meta: { warnings?: { message: string }[] }
          };
          assert.equal(envelope.error, undefined);
          return envelope;
        };
        try {
          const target = { kind: "version", version };
          const checked = await call("symbol-check", {
            target, mapping: "yarn", symbols: [
              { kind: "class", className: yarn },
              { kind: "field", className: yarn, memberName: "ticks" }
            ]
          });
          const mapped = await call("symbol-map", {
            target, mapping: "mojang", toMapping: "yarn", symbols: [{ kind: "class", className: mojang }]
          });
          const matrix = await call("class-mappings", { version, mapping: "mojang", className: mojang });
          const mixin = await call("mixin-validate", { version, mapping: "yarn", source, detail: "full" });
          const item = mixin.result.validation.items[0];
          const status = available ? "ok" : "unavailable";
          assert.deepEqual(checked.result.items.map((entry: { status: string }) => entry.status), [status, status]);
          assert.equal(mapped.result.items[0].status, status);
          assert.equal(mapped.result.items[0].match?.className, available ? yarn : undefined);
          assert.equal(matrix.result.rows[0].yarn?.symbol, available ? yarn : undefined);
          assert.equal(matrix.result.rows[0].completeness, available);
          assert.equal(matrix.result.rows[1].yarn?.name, available ? "ticks" : undefined);
          if (available) {
            assert.equal(item.status, "ok", JSON.stringify(item));
          } else {
            for (const output of [checked, mapped, matrix]) {
              const warnings = output.meta.warnings ?? [];
              assert.equal(warnings.length, 1);
              assert.match(warnings[0]!.message, /Loom.*Mojang.*Yarn could not be loaded/);
              assert.ok(warnings[0]!.message.includes(version));
            }
            assert.notEqual(item.status, "invalid");
            assert.equal(item.issues[0].confidence, "uncertain");
            assert.equal(item.issues[0].kind, "target-mapping-failed");
            const health = mixin.result.validation.toolHealth;
            assert.equal(health.tinyMappingsAvailable, false);
            assert.ok(health.degradations.includes(checked.meta.warnings![0]!.message));
          }
        } finally {
          services.db.close();
        }
      })
    );
  });
}
