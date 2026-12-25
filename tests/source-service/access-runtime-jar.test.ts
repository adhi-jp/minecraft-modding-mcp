import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { SourceService, type ValidateAccessTransformerOutput, type ValidateAccessWidenerOutput } from "../../src/source-service.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { withTempDir } from "../helpers/temp-dir.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

const classes = {
  "a/b/C.class": buildClassFile({
    internalName: "a/b/C",
    fields: [{ name: "d", descriptor: "I", accessFlags: 0x0002 }]
  })
};
const widener = "accessWidener v2 official\naccessible field a/b/C d I\naccessible field a/b/C missing I\n";
const transformer = "public a.b.C d\npublic a.b.C missing\n";

function assertEntries(result: ValidateAccessWidenerOutput | ValidateAccessTransformerOutput) {
  assert.deepEqual(result.summary, { total: 2, valid: 1, invalid: 1 });
  assert.deepEqual(result.entries.map((entry) => [entry.valid, entry.resolvedInRuntime]), [[true, true], [false, false]]);
  const [good, bad] = result.entries;
  assert.equal(good?.resolvedRuntimeAccess, "private");
  assert.equal(good?.resolvedRuntimeJvmDescriptor, "I");
  assert.match(good?.resolvedRuntimeJavaSignature ?? "", /\bd\b/);
  assert.match(bad?.issue ?? "", /missing/);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.approximate, undefined);
  assert.equal(result.approximationReasons, undefined);
}

for (const scenario of [
  {
    name: "Fabric split jars beside an older merged jar", version: "26.3", descriptors: ["fabric.mod.json"],
    jars: ["26.3/minecraft-common.jar", "26.3/minecraft-client-only.jar", "1.21.10/minecraft-merged-intermediary.jar"]
  },
  {
    name: "Quilt split minecraftMaven jars", version: "1.21.1", descriptors: ["quilt.mod.json"], scope: "merged",
    jars: ["common", "clientonly"].map((part) =>
      `minecraftMaven/net/minecraft/minecraft-${part}-abc/1.21.1/minecraft-${part}-abc-1.21.1.jar`)
  },
  { name: "an obfuscated merged jar", version: "1.21.1", descriptors: [], jars: ["1.21.1/minecraft-merged.jar"] },
  { name: "an empty cache", version: "1.21.1", descriptors: ["fabric.mod.json"], jars: [] },
  {
    name: "conflicting loaders", version: "1.21.1", descriptors: ["fabric.mod.json", "META-INF/mods.toml"],
    jars: ["1.21.1/neoforge/21.1.1/minecraft-merged-mojang-at-patched.jar"]
  },
  {
    name: "a Forge jar without workspace context", version: "1.21.1", descriptors: undefined, scope: "loader",
    jars: ["1.21.1/forge/47.3.0/minecraft-merged-mojang-at-patched.jar"]
  }
] as const) {
  const { name, version, descriptors, jars } = scenario;
  const scope = "scope" in scenario ? scenario.scope : undefined;
  test(`widener uses the exact client for ${name}`, () => withTempDir("aw-client-", async (root) => {
    const service = new SourceService(buildTestConfig(root));
    const gradleUserHome = join(root, "home");
    const jarPath = join(root, "client.jar");
    await createJar(jarPath, classes);
    await mkdir(join(root, "META-INF"));
    for (const file of descriptors ?? []) {
      await writeFile(join(root, file), "{}");
    }
    for (const file of jars) {
      await createJar(join(gradleUserHome, "caches/fabric-loom", file), { "x.class": "" });
    }
    service.versionService.resolveVersionJar = async (requested) => {
      assert.equal(requested, version);
      return { version, jarPath, source: "downloaded", clientJarUrl: "https://example.test/unused" };
    };
    service.mappingService.findMapping = async () => assert.fail("the client uses the file's names");
    const result = await service.validateAccessWidener({
      version, content: version === "26.3" ? widener.replace("official", "mojang") : widener,
      projectPath: descriptors ? root : undefined, gradleUserHome, scope
    });
    assertEntries(result);
    const provenance = result.provenance!;
    assert.equal(provenance.jarPath, jarPath);
    assert.equal(provenance.version, version);
    assert.equal(provenance.requestedScope, scope ?? "loader");
    assert.equal(provenance.appliedScope, "vanilla");
    assert.equal(provenance.origin, "version-jar");
    assert.equal(provenance.mappingApplied, "obfuscated");
    assert.equal(provenance.versionApproximated, undefined);
    assert.equal(provenance.scopeFallback?.requested, scope ?? "loader");
    assert.equal(provenance.scopeFallback?.applied, "vanilla");
    assert.match(provenance.scopeFallback?.reason ?? "", /client/i);
    assert.deepEqual(provenance.resolutionNotes, [provenance.scopeFallback?.reason]);
  }));
}

test("widener chooses exact merged jars by project then path without resolving the client", () =>
  withTempDir("aw-local-", async (root) => {
    const projectPath = join(root, "workspace-1.21.1");
    const gradleUserHome = join(root, "shared");
    const local = join(projectPath, ".gradle/loom-cache");
    const selected = join(local, "1.21.1/b/minecraft-merged-intermediary-v2.jar");
    const other = join(local, "1.21.1/c/minecraft-merged-mojang.jar");
    const shared = join(gradleUserHome, "loom-cache/1.21.1/minecraft-merged-intermediary.jar");
    for (const path of [
      join(local, "1.21.1/a/minecraft-merged-intermediary-1.21.10.jar"),
      join(local, "1.21.10/minecraft-merged-intermediary.jar"),
      join(local, "merged-intermediary/1.21.1/minecraft-common.jar"),
      join(local, "1.21.1/forge/minecraft-merged-intermediary.jar"),
      join(local, "1.21.1/minecraft-merged-mojang-client-extra.jar"),
      other,
      shared
    ]) {
      await createJar(path, { "x.class": "" });
    }
    await createJar(selected, classes);
    const service = new SourceService(buildTestConfig(root));
    service.versionService.resolveVersionJar = async () => assert.fail("unnecessary client lookup");
    const input = { projectPath, gradleUserHome, version: "1.21.1" };
    const discovery = await service.discoverAccessWidenerRuntimeCandidates({ ...input, requestedScope: "loader" });
    assert.deepEqual(discovery.candidateArtifacts, [selected, other, shared]);
    assert.deepEqual(discovery.selected, {
      jarPath: selected, score: 1, appliedScope: "merged", origin: "loom-cache",
      namespaceHint: "intermediary", versionEvidence: "exact-token", loader: "fabric"
    });
    const result = await service.validateAccessWidener({ ...input, content: widener.replace("official", "intermediary") });
    assertEntries(result);
    assert.equal(result.provenance?.jarPath, selected);
    assert.equal(result.provenance.mappingApplied, "intermediary");
  }));

for (const loader of ["forge", "neoforge"]) {
  test(`${loader} widener requires its own patched jar of the requested version`, () =>
    withTempDir("aw-patched-", async (root) => {
      const service = new SourceService(buildTestConfig(root));
      service.versionService.resolveVersionJar = async () => assert.fail("patched runtime required");
      const plugin = loader === "forge" ? "net.minecraftforge.gradle" : "net.neoforged.moddev";
      await writeFile(join(root, "build.gradle"), `plugins { id '${plugin}' version '1.0' }`);
      const cache = join(root, ".gradle/loom-cache");
      const patched = loader === "forge" ? "minecraft-merged-patched.jar" : "neoforge-21.11.65-minecraft-merged-mojang.jar";
      await createJar(join(cache, "1.21.10", loader, patched), classes);
      const input = { projectPath: root, gradleUserHome: join(root, "home"), version: "1.21.11", content: widener.replace("official", "mojang") };
      await assert.rejects(service.validateAccessWidener(input), { code: "ERR_CONTEXT_UNRESOLVED" });
      await createJar(join(cache, "1.21.11/minecraft-merged-mojang.jar"), classes);
      await assert.rejects(service.validateAccessWidener(input), { code: "ERR_CONTEXT_UNRESOLVED" });
      const jarPath = join(cache, "1.21.11", loader, patched);
      await createJar(jarPath, {
        ...classes,
        "net/minecraft/world/item/Item.class": buildClassFile({ internalName: "net/minecraft/world/item/Item" })
      });
      service.mappingService.findMapping = async () => assert.fail("expected Mojang names");
      const result = await service.validateAccessWidener(input);
      assert.equal(result.provenance?.mappingApplied, "mojang");
      assertEntries(result);
      assert.equal(result.provenance?.jarPath, jarPath);
      assert.equal(result.provenance.servedLoader, loader);
    }));
}

for (const [file, builtFor] of [
  ["neoforge-21.10.64.jar", "1.21.10"],
  ["minecraft-joined-1.21.1.jar", "1.21.1"],
  ["neoforge-21.11.64-client-extra.jar", "1.21.11"],
  ["minecraft-resources-1.21.11.jar", "1.21.11"]
]) {
  test(`transformer rejects ${file} even in the project's build directory`, () =>
    withTempDir("at-build-", async (root) => {
      const service = new SourceService(buildTestConfig(root));
      const dir = join(root, "build/moddev/artifacts");
      await writeFile(join(root, "gradle.properties"), "minecraft_version=1.21.11\n");
      await writeFile(join(root, "build.gradle"), "plugins { id 'net.neoforged.moddev' version '2.0.140' }");
      await createJar(join(dir, file), builtFor === "1.21.11" ? { "assets/data": "" } : classes);
      const input = { content: transformer, version: "1.21.11", projectPath: root, gradleUserHome: join(root, "home") };
      await assert.rejects(service.validateAccessTransformer(input), (error: Error & { code?: string }) => {
        assert.equal(error.code, "ERR_CONTEXT_UNRESOLVED");
        assert.ok(error.message.includes(file));
        assert.ok(error.message.includes(builtFor));
        assert.match(error.message, /Gradle build.*1\.21\.11/);
        return true;
      });
      const jarPath = join(dir, "neoforge-21.11.65.jar");
      await createJar(jarPath, classes);
      const result = await service.validateAccessTransformer(input);
      assertEntries(result);
      assert.equal(result.provenance?.jarPath, jarPath);
    }));
}

test("transformer namespace ignores srg-test above the search root", () =>
  withTempDir("srg-test-", async (root) => {
    const service = new SourceService(buildTestConfig(root));
    await createJar(join(root, "build/moddev/artifacts/neoforge-21.11.65.jar"), classes);
    const result = await service.validateAccessTransformer({
      projectPath: root, gradleUserHome: join(root, "home"), atNamespace: "mojang", version: "1.21.11", content: transformer
    });
    assert.equal(result.provenance?.mappingApplied, "mojang");
    assertEntries(result);
  }));

test("transformer loader matching ignores my-forge-mods above the search root", () =>
  withTempDir("my-forge-mods-", async (root) => {
    const service = new SourceService(buildTestConfig(root));
    await createJar(join(root, "build/minecraft-1.21.11.jar"), classes);
    const discovery = await service.discoverAccessTransformerRuntimeCandidates({
      projectPath: root, gradleUserHome: join(root, "home"), loader: "forge", requestedScope: "loader",
      version: "1.21.11", atNamespace: "mojang"
    });
    assert.deepEqual(discovery.candidateArtifacts, []);
  }));

test("NeoForge widener accepts the patched merged jar in a versioned Loom directory", () =>
  withTempDir("aw-neoforge-", async (root) => {
    const service = new SourceService(buildTestConfig(root));
    await writeFile(join(root, "build.gradle"), "plugins { id 'net.neoforged.moddev' version '2.0.140' }");
    const jarPath = join(root, ".gradle/loom-cache/26.1/neoforge/26.1.0.5/minecraft-merged-patched.jar");
    await createJar(jarPath, classes);
    const result = await service.validateAccessWidener({
      projectPath: root, gradleUserHome: join(root, "home"), version: "26.1", content: widener
    });
    assertEntries(result);
    assert.equal(result.provenance?.jarPath, jarPath);
    assert.equal(result.provenance.mappingApplied, "obfuscated");
  }));

for (const file of ["neoforge-26.1.0.5.jar", "minecraft-patched-26.1.0.5.jar"]) {
  test(`transformer rejects stale ${file} after a project upgrade`, () =>
    withTempDir("at-upgrade-", async (root) => {
      const service = new SourceService(buildTestConfig(root));
      await writeFile(join(root, "gradle.properties"), "minecraft_version=26.2\n");
      await createJar(join(root, "build/moddev/artifacts", file), classes);
      await assert.rejects(service.validateAccessTransformer({
        projectPath: root, gradleUserHome: join(root, "home"), version: "26.2", content: transformer, atNamespace: "mojang"
      }), { code: "ERR_CONTEXT_UNRESOLVED", message: /Minecraft 26\.1.*Gradle build.*26\.2/ });
    }));
}

for (const [version, file] of [
  ["26.1", ".gradle/repositories/ng_dummy_ng/net/neoforged/neoforge/26.1.0.5/neoforge-26.1.0.5.jar"],
  ["25w45a", "build/moddev/artifacts/minecraft-patched-25w45a.jar"],
  ["25w45a", "build/moddev/artifacts/neoforge-21.11.0-alpha.25w45a.20251107.1.jar"],
  ["1.21-rc1", "build/moddev/artifacts/neoforge-21.0.0-alpha.1.21-rc1.20240612.1.jar"]
]) {
  test(`transformer uses ${file} for ${version}`, () =>
    withTempDir("at-exact-", async (root) => {
      const service = new SourceService(buildTestConfig(root));
      const jarPath = join(root, file);
      await createJar(jarPath, classes);
      const input = { projectPath: root, gradleUserHome: join(root, "home"), content: transformer, atNamespace: "mojang" as const };
      const result = await service.validateAccessTransformer({ ...input, version });
      assertEntries(result);
      assert.equal(result.provenance?.jarPath, jarPath);
      assert.equal(result.provenance.version, version);
      await writeFile(join(root, "gradle.properties"), "minecraft_version=1.21.11\n");
      const release = version === "25w45a" ? "1.21.11" : version === "1.21-rc1" ? "1.21" : "26.2";
      await assert.rejects(service.validateAccessTransformer({ ...input, version: release }), { code: "ERR_CONTEXT_UNRESOLVED" });
    }));
}

test("transformer reports the stale loader runtime ahead of an unrelated resources jar", () =>
  withTempDir("at-rejected-", async (root) => {
    const service = new SourceService(buildTestConfig(root));
    await createJar(join(root, "build/minecraft-resources-1.21.11.jar"), { "assets/data": "" });
    await createJar(join(root, ".gradle/neoforge-21.10.64.jar"), classes);
    await assert.rejects(service.validateAccessTransformer({
      projectPath: root, gradleUserHome: join(root, "home"), version: "1.21.11", content: transformer, atNamespace: "mojang"
    }), { code: "ERR_CONTEXT_UNRESOLVED", message: /neoforge-21\.10\.64\.jar for Minecraft 1\.21\.10/ });
  }));
