import assert from "node:assert/strict";
import fs, { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { ERROR_CODES } from "../../src/errors.ts";
import { stubClientJarWithMappings } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

test("SourceService validateMixin tags failedStage='resolve' when resolveVersionJar throws", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-stage-resolve-"));
  const service = new SourceService(buildTestConfig(root));

  (service as any).versionService = {
    async resolveVersionJar() {
      throw new Error("jar download failed");
    }
  };

  await assert.rejects(
    () => service.validateMixin({
      input: {
        mode: "inline",
        source: [
          "import net.minecraft.server.Main;",
          "import org.spongepowered.asm.mixin.Mixin;",
          "",
          "@Mixin(Main.class)",
          "public abstract class MainMixin {}"
        ].join("\n")
      },
      version: "1.21",
      mapping: "obfuscated"
    }),
    (err: unknown) => {
      const appError = err as { code?: string; message?: string; details?: Record<string, unknown> };
      assert.equal(appError.details?.failedStage, "resolve");
      assert.match(String(appError.message), /validate-mixin failed during stage "resolve"/);
      return true;
    }
  );
});

test("SourceService validateMixin tags failedStage='input-validation' across malformed-input triggers", async (t) => {
  const { SourceService } = await import("../../src/source-service.ts");

  type ValidateMixinArgs = Parameters<InstanceType<typeof SourceService>["validateMixin"]>[0];
  const cases: Array<{
    name: string;
    messageMatch?: RegExp;
    prepare: (root: string) => Promise<ValidateMixinArgs>;
  }> = [
    {
      name: "version is empty",
      prepare: async () => ({
        input: { mode: "inline", source: "@Mixin(Main.class) public class X {}" },
        version: "   ",
        mapping: "obfuscated"
      })
    },
    {
      name: "source is empty",
      prepare: async () => ({
        input: { mode: "inline", source: "   " },
        version: "1.21",
        mapping: "obfuscated"
      })
    },
    {
      name: "project mode finds no mixin configs",
      prepare: async (root) => ({
        input: { mode: "project", path: root },
        version: "1.21",
        mapping: "obfuscated"
      })
    },
    {
      name: "project mode cannot detect a version",
      messageMatch: /could not detect a minecraft version/i,
      prepare: async (root) => ({
        input: { mode: "project", path: root },
        mapping: "obfuscated"
      })
    },
    {
      name: "a mixin config JSON is malformed",
      prepare: async (root) => {
        const configPath = join(root, "broken.mixins.json");
        await writeFile(configPath, "{ this is not json", "utf8");
        return {
          input: { mode: "config", configPaths: [configPath] },
          version: "1.21",
          mapping: "obfuscated"
        };
      }
    }
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const root = await mkdtemp(join(tmpdir(), "validate-mixin-stage-input-"));
      const service = new SourceService(buildTestConfig(root));
      const args = await testCase.prepare(root);
      await assert.rejects(
        () => service.validateMixin(args),
        (err: unknown) => {
          const appError = err as { code?: string; message?: string; details?: Record<string, unknown> };
          assert.equal(appError.code, ERROR_CODES.INVALID_INPUT);
          assert.equal(appError.details?.failedStage, "input-validation");
          if (testCase.messageMatch) {
            assert.match(appError.message ?? "", testCase.messageMatch);
          }
          return true;
        }
      );
    });
  }
});

test("SourceService validateMixin preserves an existing nested failedStage rather than overwriting it", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const { createError, ERROR_CODES: Codes } = await import("../../src/errors.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-stage-preserve-"));
  const service = new SourceService(buildTestConfig(root));

  (service as any).versionService = {
    async resolveVersionJar() {
      throw createError({
        code: Codes.VERSION_NOT_FOUND,
        message: "unknown minecraft version",
        details: { failedStage: "version-manifest", mcVersion: "1.99" }
      });
    }
  };

  await assert.rejects(
    () => service.validateMixin({
      input: {
        mode: "inline",
        source: [
          "import net.minecraft.server.Main;",
          "import org.spongepowered.asm.mixin.Mixin;",
          "",
          "@Mixin(Main.class)",
          "public abstract class MainMixin {}"
        ].join("\n")
      },
      version: "1.99",
      mapping: "obfuscated"
    }),
    (err: unknown) => {
      const appError = err as { code?: string; details?: Record<string, unknown> };
      assert.equal(appError.code, ERROR_CODES.VERSION_NOT_FOUND);
      assert.equal(appError.details?.failedStage, "version-manifest");
      assert.equal(appError.details?.mcVersion, "1.99");
      return true;
    }
  );
});

test("SourceService validateMixin tags failedStage='input-validation' when a path mode input fails host normalization", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-stage-pathnorm-"));
  const service = new SourceService(buildTestConfig(root));

  const previousDistro = process.env.WSL_DISTRO_NAME;
  const previousInterop = process.env.WSL_INTEROP;
  process.env.WSL_DISTRO_NAME = "UnitTestDistro";
  process.env.WSL_INTEROP = "/tmp/unit-test-interop";
  try {
    // `\\wsl$\OtherDistro\...` (different distro name) triggers
    // normalizePathForHost to throw ERR_INVALID_INPUT BEFORE validateMixin
    // reaches the read try/catch. The outer validate-mixin dispatcher must
    // still tag it with failedStage="input-validation".
    await assert.rejects(
      () => service.validateMixin({
        input: {
          mode: "path",
          path: "\\\\wsl$\\OtherDistro\\home\\user\\Mixin.java"
        },
        version: "1.21",
        mapping: "obfuscated"
      } as never),
      (err: unknown) => {
        const appError = err as { code?: string; details?: Record<string, unknown> };
        assert.equal(appError.code, ERROR_CODES.INVALID_INPUT);
        assert.equal(appError.details?.failedStage, "input-validation");
        return true;
      }
    );
  } finally {
    if (previousDistro == null) {
      delete process.env.WSL_DISTRO_NAME;
    } else {
      process.env.WSL_DISTRO_NAME = previousDistro;
    }
    if (previousInterop == null) {
      delete process.env.WSL_INTEROP;
    } else {
      process.env.WSL_INTEROP = previousInterop;
    }
  }
});

test("SourceService validateMixin quickSummary surfaces mapping-health probe failure as degradation", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-qs-probefail-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {});
  const service = new SourceService(buildTestConfig(root));

  (service as any).versionService = {
    async resolveVersionJar(version: string) {
      return { version, jarPath };
    }
  };
  (service as any).workspaceMappingService = {
    async detectCompileMapping() {
      return { resolved: false, evidence: [], warnings: [] };
    },
    async detectProjectMinecraftVersion() {
      return undefined;
    }
  };
  (service as any).mappingService = {
    async checkMappingHealth() {
      throw new Error("mapping graph download timed out");
    }
  };
  (service as any).explorerService = {
    async getSignature() {
      return {
        className: "net.minecraft.server.Main",
        constructors: [],
        methods: [],
        fields: [],
        warnings: []
      };
    }
  };

  const result = await service.validateMixin({
    input: {
      mode: "inline",
      source: [
        "import net.minecraft.server.Main;",
        "import org.spongepowered.asm.mixin.Mixin;",
        "",
        "@Mixin(Main.class)",
        "public abstract class MainMixin {}"
      ].join("\n")
    },
    version: "1.21",
    mapping: "obfuscated",
    reportMode: "full"
  });

  const single = result.results[0]?.result;
  assert.ok(single?.toolHealth);
  assert.equal(single!.toolHealth!.overallHealthy, false);
  assert.ok(single!.toolHealth!.degradations.some((d) => d.includes("Mapping health probe failed")));
  assert.ok(single?.quickSummary);
  assert.match(single!.quickSummary!, /Mapping health degraded/);
  assert.match(single!.quickSummary!, /mapping graph download timed out/);
});

test("SourceService validateMixin detects the version from gradle.properties in project mode without an explicit version", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-detect-gradle-"));
  await writeFile(join(root, "gradle.properties"), "minecraft_version=1.21\n", "utf8");
  const service = new SourceService(buildTestConfig(root));

  // With a detectable version, the dispatcher gets past version resolution and
  // fails later on the absent mixin configs — not on a missing version.
  await assert.rejects(
    () => service.validateMixin({
      input: { mode: "project", path: root },
      mapping: "obfuscated"
    }),
    (err: unknown) => {
      const appError = err as { code?: string; message?: string; details?: Record<string, unknown> };
      assert.equal(appError.code, ERROR_CODES.INVALID_INPUT);
      assert.equal(appError.details?.failedStage, "input-validation");
      assert.match(appError.message ?? "", /no mixin config json files/i);
      assert.doesNotMatch(appError.message ?? "", /could not detect a minecraft version/i);
      return true;
    }
  );
});

test("SourceService validateMixin preserves mapping-health quickSummary note through the maven-first retry path under reportMode='compact'", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-qs-retry-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {});
  const service = new SourceService(buildTestConfig(root, { mappingSourcePriority: "loom-first" }));

  (service as any).versionService = {
    async resolveVersionJar(version: string) {
      return { version, jarPath };
    }
  };
  (service as any).workspaceMappingService = {
    async detectCompileMapping() {
      return { resolved: false, evidence: [], warnings: [] };
    },
    async detectProjectMinecraftVersion() {
      return undefined;
    }
  };
  (service as any).mappingService = {
    async checkMappingHealth() {
      return {
        mojangMappingsAvailable: false,
        tinyMappingsAvailable: false,
        memberRemapAvailable: false,
        degradations: ["Mojang mappings unavailable after retry"]
      };
    },
    async findMapping(input: { sourcePriority?: string; kind?: string; sourceMapping?: string; targetMapping?: string; name?: string }) {
      if (input.sourcePriority === "maven-first") {
        const resolvedName =
          input.kind === "class" && input.sourceMapping === "mojang" && input.targetMapping === "obfuscated"
            ? "a"
            : input.kind === "class" && input.sourceMapping === "obfuscated" && input.targetMapping === "mojang"
              ? "net.minecraft.server.Main"
              : input.name ?? "tick";
        return {
          resolved: true,
          status: "resolved",
          resolvedSymbol: { name: resolvedName, descriptor: "()V" },
          candidates: [],
          warnings: []
        };
      }
      return { resolved: false, status: "not_found", candidates: [], warnings: [] };
    },
    async checkSymbolExists() {
      return { resolved: true, status: "resolved", candidates: [], warnings: [] };
    }
  };
  (service as any).explorerService = {
    async getSignature(input: { fqn: string }) {
      if (input.fqn !== "a") {
        throw new Error(`missing bytecode for ${input.fqn}`);
      }
      return {
        className: "a",
        constructors: [],
        methods: [
          { ownerFqn: "a", name: "tick", javaSignature: "void tick()", jvmDescriptor: "()V", accessFlags: 1, isSynthetic: false }
        ],
        fields: [],
        warnings: []
      };
    }
  };

  const result = await service.validateMixin({
    input: {
      mode: "inline",
      source: [
        "import net.minecraft.server.Main;",
        "import org.spongepowered.asm.mixin.Mixin;",
        "import org.spongepowered.asm.mixin.injection.Inject;",
        "import org.spongepowered.asm.mixin.injection.At;",
        "",
        "@Mixin(Main.class)",
        "public abstract class MainMixin {",
        "  @Inject(method = \"tick\", at = @At(\"HEAD\"))",
        "  private void onTick() {}",
        "}"
      ].join("\n")
    },
    version: "1.21",
    mapping: "mojang",
    reportMode: "compact"
  });

  const single = result.results[0]?.result;
  assert.ok(single?.warnings.some((w) => w.includes("Retrying validate-mixin with sourcePriority")));
  assert.equal(single?.toolHealth, undefined);
  assert.ok(single?.quickSummary);
  assert.match(single!.quickSummary!, /Mapping health degraded/);
  assert.match(single!.quickSummary!, /Mojang mappings unavailable after retry/);
});

test("compact reports retain the first trace when a retry reaches the deadline before lookup", async t => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-compact-retry-"));
  const service = new SourceService(buildTestConfig(root));
  t.after(async () => {
    service.db.close();
    await rm(root, { recursive: true, force: true });
  });
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {});
  await stubClientJarWithMappings(service, "1.21", jarPath);
  t.mock.method(service.mappingService, "checkMappingHealth", async () => ({
    usedLoomMappings: true, tinyMappingsAvailable: true, memberRemapAvailable: true, degradations: []
  }));
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const output = await service.validateMixin({
    input: { mode: "inline", source: "@Mixin(net.minecraft.Missing.class) class M {}" },
    version: "1.21", mapping: "mojang", reportMode: "compact", explain: true
  }, {
    __testHooks: { beforeTargetLoop: async () => { elapsed += 47_500; } }
  });
  const single = output.results[0].result!;
  assert.equal(elapsed, 95_000);
  assert.equal(single.provenance?.resolutionTrace?.[0]?.input, "net.minecraft.Missing");
  assert.equal(single.resolvedMembers, undefined);
  assert.match(single.warnings[0], /Retry failed: .*ran out of time/i);
});

test("SourceService validateMixin reportMode='compact' keeps resolutionTrace when explain=true", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-compact-explain-trace-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {});
  const service = new SourceService(buildTestConfig(root));

  await stubClientJarWithMappings(service, "1.21", jarPath);
  (service as any).workspaceMappingService = {
    async detectCompileMapping() {
      return { resolved: false, evidence: [], warnings: [] };
    },
    async detectProjectMinecraftVersion() {
      return undefined;
    }
  };
  (service as any).explorerService = {
    async getSignature() {
      return {
        className: "net.minecraft.server.Main",
        constructors: [],
        methods: [],
        fields: [],
        warnings: []
      };
    }
  };

  const result = await service.validateMixin({
    input: {
      mode: "inline",
      source: [
        "import net.minecraft.server.Main;",
        "import org.spongepowered.asm.mixin.Mixin;",
        "",
        "@Mixin(Main.class)",
        "public abstract class MainMixin {}"
      ].join("\n")
    },
    version: "1.21",
    mapping: "obfuscated",
    reportMode: "compact",
    explain: true
  });

  const single = result.results[0]?.result;
  // compact strips the heavy arrays...
  assert.equal(single?.resolvedMembers, undefined);
  assert.equal(single?.toolHealth, undefined);
  // ...but explain=true keeps the resolutionTrace so the diagnostic opt-in still works.
  assert.ok((single?.provenance?.resolutionTrace?.length ?? 0) >= 1, "explain must preserve resolutionTrace under compact");
});

test("SourceService validateMixin quickSummary surfaces vanilla fallback after scope resolution failure", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-qs-fallback-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {});
  const service = new SourceService(buildTestConfig(root));

  (service as any).versionService = {
    async resolveVersionJar(version: string) {
      return { version, jarPath };
    }
  };
  (service as any).resolveArtifact = async () => {
    throw new Error("Loom cache empty");
  };
  (service as any).workspaceMappingService = {
    async detectCompileMapping() {
      return { resolved: false, evidence: [], warnings: [] };
    },
    async detectProjectMinecraftVersion() {
      return undefined;
    }
  };
  (service as any).mappingService = {
    async checkMappingHealth() {
      return {
        mojangMappingsAvailable: true,
        tinyMappingsAvailable: true,
        memberRemapAvailable: true,
        degradations: []
      };
    }
  };
  (service as any).explorerService = {
    async getSignature() {
      return {
        className: "net.minecraft.server.Main",
        constructors: [],
        methods: [],
        fields: [],
        warnings: []
      };
    }
  };

  const result = await service.validateMixin({
    input: {
      mode: "inline",
      source: [
        "import net.minecraft.server.Main;",
        "import org.spongepowered.asm.mixin.Mixin;",
        "",
        "@Mixin(Main.class)",
        "public abstract class MainMixin {}"
      ].join("\n")
    },
    version: "1.21",
    mapping: "obfuscated",
    scope: "merged",
    projectPath: root
  });

  const single = result.results[0]?.result;
  assert.ok(single?.quickSummary);
  assert.match(single!.quickSummary!, /Scope fell back from "merged" to "vanilla"/);
  assert.match(single!.quickSummary!, /Loom cache empty/);
});

// toolHealth.overallHealthy must be gated on what the requested mapping
// actually needs, not unconditionally on Mojang mappings. Mojang mappings
// are only on the resolution path for `mapping: "mojang"`; yarn/intermediary
// resolve through Tiny mappings, and obfuscated needs neither.
async function runMappingHealthGateCase(root: string, jarPath: string, requestedMapping: "obfuscated" | "yarn" | "mojang") {
  const { SourceService } = await import("../../src/source-service.ts");
  const service = new SourceService(buildTestConfig(root));

  (service as any).versionService = {
    async resolveVersionJar(version: string) {
      return { version, jarPath };
    }
  };
  (service as any).workspaceMappingService = {
    async detectCompileMapping() {
      return { resolved: false, evidence: [], warnings: [] };
    },
    async detectProjectMinecraftVersion() {
      return undefined;
    }
  };
  (service as any).mappingService = {
    async checkMappingHealth() {
      return {
        mojangMappingsAvailable: false,
        tinyMappingsAvailable: true,
        memberRemapAvailable: true,
        degradations: ["Mojang client mappings are not available for this version."]
      };
    },
    async findMapping() {
      return {
        resolved: true,
        status: "resolved",
        resolvedSymbol: { name: "net.minecraft.server.Main" },
        candidates: [],
        warnings: []
      };
    },
    async checkSymbolExists() {
      return { resolved: true, status: "resolved", candidates: [], warnings: [] };
    }
  };
  (service as any).explorerService = {
    async getSignature() {
      return {
        className: "net.minecraft.server.Main",
        constructors: [],
        methods: [],
        fields: [],
        warnings: []
      };
    }
  };

  const result = await service.validateMixin({
    input: {
      mode: "inline",
      source: [
        "import net.minecraft.server.Main;",
        "import org.spongepowered.asm.mixin.Mixin;",
        "",
        "@Mixin(Main.class)",
        "public abstract class MainMixin {}"
      ].join("\n")
    },
    version: "1.21",
    mapping: requestedMapping,
    reportMode: "full"
  });

  return result.results[0]?.result;
}

test("SourceService validateMixin toolHealth.overallHealthy is true for requestedMapping='obfuscated' when only Mojang mappings are missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-health-gate-obf-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {});

  const single = await runMappingHealthGateCase(root, jarPath, "obfuscated");
  assert.ok(single?.toolHealth);
  assert.equal(single!.toolHealth!.overallHealthy, true);
});

test("SourceService validateMixin toolHealth.overallHealthy is true for requestedMapping='yarn' when only Mojang mappings are missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-health-gate-yarn-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {});

  const single = await runMappingHealthGateCase(root, jarPath, "yarn");
  assert.ok(single?.toolHealth);
  assert.equal(single!.toolHealth!.overallHealthy, true);
});

test("SourceService validateMixin toolHealth.overallHealthy is false for requestedMapping='mojang' when Mojang mappings are missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-health-gate-mojang-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {});

  const single = await runMappingHealthGateCase(root, jarPath, "mojang");
  assert.ok(single?.toolHealth);
  assert.equal(single!.toolHealth!.overallHealthy, false);
});

test("SourceService validateMixin refuses a config source replaced between its file check and open", async (t) => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "validate-mixin-replaced-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "src", "main", "java");
  const configPath = join(root, "mod.mixins.json");
  const sourcePath = join(sourceRoot, "Example.java");
  const replacementPath = join(sourceRoot, "Example.replacement");
  await mkdir(sourceRoot, { recursive: true });
  await writeFile(configPath, JSON.stringify({ mixins: ["Example"] }));
  // Both files are blank so this test only exercises the input-validation stage.
  await writeFile(sourcePath, " ");
  await writeFile(replacementPath, "\n");

  const originalOpen = fs.open;
  const openMock = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    if (args[0] === sourcePath) await rename(replacementPath, sourcePath);
    return originalOpen(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    openMock.mock.restore();
    syncBuiltinESMExports();
  });

  const service = new SourceService(buildTestConfig(root));
  const output = await service.validateMixin({
    input: { mode: "config", configPaths: [configPath] },
    projectPath: root,
    version: "1.21",
    mapping: "obfuscated"
  });
  assert.equal(output.results[0]?.errorCode, ERROR_CODES.INVALID_INPUT);
  assert.equal(output.results[0]?.errorDetails?.failedStage, "input-validation");
  assert.match(output.results[0]?.error ?? "", /changed while it was being checked/);
});

test("SourceService validateMixin checks source identity when validation starts and accepts in-project symlinks", async (t) => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "validate-mixin-editor-save-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "src", "main", "java");
  const configPath = join(root, "mod.mixins.json");
  const sourcePath = join(sourceRoot, "Example.java");
  const replacementPath = join(sourceRoot, "Example.replacement");
  await mkdir(sourceRoot, { recursive: true });
  await writeFile(configPath, JSON.stringify({ mixins: ["Example", "Linked", "Missing"] }));
  await writeFile(sourcePath, " ");
  await writeFile(replacementPath, "\n");
  const generatedRoot = join(root, "..generated");
  await mkdir(generatedRoot);
  const generatedSource = join(generatedRoot, "Generated.java");
  await writeFile(generatedSource, " ");
  await symlink(generatedSource, join(sourceRoot, "Linked.java"), "file");

  const service = new SourceService(buildTestConfig(root));
  const validateSingle = service.validateMixinSingle.bind(service);
  t.mock.method(service, "validateMixinSingle", async (input: Parameters<typeof validateSingle>[0]) => {
    if (input.sourcePath === sourcePath) await rename(replacementPath, sourcePath);
    return validateSingle(input);
  });
  const output = await service.validateMixin({
    input: { mode: "config", configPaths: [configPath] },
    projectPath: root,
    version: "1.21",
    mapping: "obfuscated"
  });

  assert.deepEqual(output.results.slice(0, 2).map((result) => result.error), [
    "source must be non-empty.",
    "source must be non-empty."
  ]);
  assert.match(output.results[2]?.error ?? "", /^Could not read sourcePath .*Missing\.java.*ENOENT/);
});

test("config lookup reports a broken link in its own source set and tries a usable project fallback", async (t) => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "validate-mixin-source-sets-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const set = join(project, "src", "gametest");
  const resources = join(set, "resources");
  const java = join(set, "java");
  const main = join(project, "src", "main", "java");
  await Promise.all([resources, java, main].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(root, "Other.java"), " ");
  await symlink(join(root, "Other.java"), join(java, "Example.java"), "file");
  await symlink(join(java, "absent"), join(java, "Broken.java"), "file");
  await writeFile(join(main, "Example.java"), " ");
  const config = join(resources, "example.mixins.json");
  await writeFile(config, JSON.stringify({ mixins: ["Example", "Broken"] }));
  const service = new SourceService(buildTestConfig(root));
  const validate = (projectPath?: string) => service.validateMixin({
    input: { mode: "config", configPaths: [config] }, projectPath, version: "1.21", mapping: "obfuscated"
  });
  const withProject = await validate(project);
  assert.equal(withProject.results[0]?.source.path, join(main, "Example.java"));
  assert.equal(withProject.results[0]?.error, "source must be non-empty.");
  const withoutProject = await validate();
  const broken = withoutProject.results[1];
  assert.equal(broken?.source.path, join(java, "Broken.java"));
  assert.match(broken?.error ?? "", /does not resolve to a file/);
});

test("SourceService validateMixin without a project path bounds a config source by its root as it was when found", async (t) => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await realpath(await mkdtemp(join(tmpdir(), "validate-mixin-root-swap-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, "project");
  const sourceRoot = join(configDir, "src", "main", "java");
  const outsideRoot = join(root, "outside");
  const configPath = join(configDir, "mod.mixins.json");
  await mkdir(sourceRoot, { recursive: true });
  await mkdir(outsideRoot);
  await writeFile(configPath, JSON.stringify({ mixins: ["Example", "Missing"] }));
  // Both files are blank: a read ends the item with "source must be non-empty."
  await writeFile(join(sourceRoot, "Example.java"), " ");
  await writeFile(join(outsideRoot, "Example.java"), " ");

  const validate = async (beforeRead: () => Promise<void>) => {
    const service = new SourceService(buildTestConfig(root));
    const validateSingle = service.validateMixinSingle.bind(service);
    t.mock.method(service, "validateMixinSingle", async (input: Parameters<typeof validateSingle>[0]) => {
      await beforeRead();
      return validateSingle(input);
    });
    const output = await service.validateMixin({
      input: { mode: "config", configPaths: [configPath] },
      version: "1.21",
      mapping: "obfuscated"
    });
    return output.results.map((result) => [result.source.path, result.errorCode, result.error]);
  };

  const [inside, missing] = await validate(async () => {});
  assert.deepEqual(
    inside,
    [join(sourceRoot, "Example.java"), ERROR_CODES.INVALID_INPUT, "source must be non-empty."],
    "positive control: the source inside its root is read"
  );
  assert.equal(missing?.[0], join(sourceRoot, "Missing.java"));
  assert.match(String(missing?.[2]), /^Could not read sourcePath .*Missing\.java.*ENOENT/, "a missing file keeps its own diagnostic");
  const [swapped] = await validate(async () => {
    // The root found by the lookup is replaced by a link out of the config's directory.
    if (!(await realpath(sourceRoot)).startsWith(outsideRoot)) {
      await rename(sourceRoot, join(configDir, "src", "main", "java-moved"));
      await symlink(outsideRoot, sourceRoot, "dir");
    }
  });
  assert.deepEqual(swapped, [
    join(sourceRoot, "Example.java"),
    ERROR_CODES.INVALID_INPUT,
    `The mixin source "${join(sourceRoot, "Example.java")}" was not read because it is outside the project directory.`
  ]);
});

test("SourceService validateMixin project mode does not follow symbolic links back into the project", { timeout: 15000 }, async (t) => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-project-symlinks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "a.mixins.json"), JSON.stringify({ package: "x.y", mixins: [] }), "utf8");
  await symlink(root, join(root, "l1"));
  await symlink(root, join(root, "l2"));

  const service = new SourceService(buildTestConfig(root));
  const output = await service.validateMixin({
    input: { mode: "project", path: root },
    version: "1.21",
    mapping: "obfuscated"
  });

  const configWarnings = output.warnings.filter((warning: string) => warning.includes("a.mixins.json"));
  assert.equal(configWarnings.length, 1, `one config is found once: ${JSON.stringify(output.warnings)}`);
  assert.ok(configWarnings[0]!.includes(join(root, "src", "a.mixins.json")));
});

test("SourceService validateMixin project mode skips a directory it cannot read", { timeout: 15000, skip: process.getuid?.() === 0 }, async (t) => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "validate-mixin-project-unreadable-"));
  const locked = join(root, "locked");
  t.after(async () => {
    await chmod(locked, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "a.mixins.json"), JSON.stringify({ package: "x.y", mixins: [] }), "utf8");
  await mkdir(locked);
  await chmod(locked, 0o000);

  const service = new SourceService(buildTestConfig(root));
  const output = await service.validateMixin({
    input: { mode: "project", path: root },
    version: "1.21",
    mapping: "obfuscated"
  });

  const configWarnings = output.warnings.filter((warning: string) => warning.includes("a.mixins.json"));
  assert.equal(configWarnings.length, 1, JSON.stringify(output.warnings));
});
