import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  describeServedRuntimeJar,
  inferRuntimeJarLoader,
  inferRuntimeJarMinecraftVersion
} from "../../src/source/artifact-resolver.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { withTempDir } from "../helpers/temp-dir.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

/**
 * Regression: a `scope:"merged"` fallback could serve a NeoForge 1.21.10
 * AT-patched jar to a Fabric 1.21.11 workspace while provenance still reported
 * version 1.21.11 and no loader at all — and validate-access-widener then
 * answered `valid: true`. A verdict computed against another loader's bytecode
 * is not evidence, and provenance must never name a version or loader that was
 * not served.
 */

const NEOFORGE_LOOM_JAR =
  "/home/u/.gradle/caches/fabric-loom/1.21.10/neoforge/21.10.50-beta/minecraft-merged-mojang-at-patched.jar";
const FABRIC_LOOM_JAR =
  "/home/u/.gradle/caches/fabric-loom/1.21.11/minecraft-merged-mojang.jar";

test("inferRuntimeJarMinecraftVersion reads the version a Loom cache path encodes", () => {
  assert.equal(inferRuntimeJarMinecraftVersion(NEOFORGE_LOOM_JAR), "1.21.10");
  assert.equal(inferRuntimeJarMinecraftVersion(FABRIC_LOOM_JAR), "1.21.11");
  // The loader version 21.10.50 must never be mistaken for a Minecraft version.
  assert.equal(inferRuntimeJarMinecraftVersion("/x/neoforge-21.10.50-beta.jar"), undefined);
  assert.equal(inferRuntimeJarMinecraftVersion("/x/no-version-here.jar"), undefined);
});

test("inferRuntimeJarLoader distinguishes a NeoForge jar inside the Loom cache", () => {
  assert.equal(inferRuntimeJarLoader(NEOFORGE_LOOM_JAR), "neoforge");
  assert.equal(inferRuntimeJarLoader(FABRIC_LOOM_JAR), "fabric");
  assert.equal(inferRuntimeJarLoader("/x/build/moddev/artifacts/neoforge-21.11.38-beta.jar"), "neoforge");
  assert.equal(inferRuntimeJarLoader("/x/plain.jar"), "unknown");
});

test("describeServedRuntimeJar reports the served version and flags a loader substitution", () => {
  const served = describeServedRuntimeJar({
    jarPath: NEOFORGE_LOOM_JAR,
    requestedVersion: "1.21.11",
    expectedLoader: "fabric"
  });

  // Pre-fix provenance echoed the REQUESTED version here.
  assert.equal(served.version, "1.21.10");
  assert.equal(served.requestedVersion, "1.21.11");
  assert.equal(served.versionApproximated, true);
  assert.equal(served.servedLoader, "neoforge");
  assert.equal(served.loaderMismatch, true);
  assert.equal(served.notes.length, 2);
});

test("describeServedRuntimeJar asserts no mismatch when the expected loader is unknown", () => {
  const served = describeServedRuntimeJar({
    jarPath: NEOFORGE_LOOM_JAR,
    requestedVersion: "1.21.10",
    expectedLoader: "unknown"
  });

  assert.equal(served.version, "1.21.10");
  assert.equal(served.versionApproximated, undefined);
  assert.equal(served.loaderMismatch, undefined);
  assert.deepEqual(served.notes, []);
});

/** A Fabric workspace whose only reachable runtime jar is a NeoForge one. */
async function buildCrossLoaderWorkspace(): Promise<{ root: string; gradleUserHome: string }> {
  const root = await mkdtemp(join(tmpdir(), "aw-cross-loader-"));
  await writeFile(
    join(root, "build.gradle"),
    [
      "plugins {",
      "  id 'fabric-loom' version '1.11-SNAPSHOT'",
      "}",
      "dependencies {",
      "  mappings loom.officialMojangMappings()",
      "  modImplementation 'net.fabricmc:fabric-loader:0.18.2'",
      "}"
    ].join("\n"),
    "utf8"
  );
  await writeFile(join(root, "gradle.properties"), "minecraft_version=1.21.11\n", "utf8");

  const gradleUserHome = join(root, "gradle-home");
  const loomDir = join(gradleUserHome, "caches", "fabric-loom", "1.21.10", "neoforge", "21.10.50-beta");
  await mkdir(loomDir, { recursive: true });
  await createJar(join(loomDir, "minecraft-merged-mojang-at-patched.jar"), {
    "net/minecraft/world/item/Item.class": buildClassFile({
      internalName: "net/minecraft/world/item/Item",
      accessFlags: 0x0001,
      fields: [],
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "getDescriptionId", descriptor: "()Ljava/lang/String;", accessFlags: 0x0001 }
      ]
    })
  });
  return { root, gradleUserHome };
}

test("validateAccessWidener checks a Fabric widener against the exact client when only a NeoForge jar exists", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const { root, gradleUserHome } = await buildCrossLoaderWorkspace();
  const service = new SourceService(buildTestConfig(root));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {
    "a/b/C.class": buildClassFile({
      internalName: "a/b/C",
      methods: [{ name: "m", descriptor: "()V", accessFlags: 0x0002 }]
    })
  });
  service.versionService.resolveVersionJar = async (version) => {
    assert.equal(version, "1.21.11");
    return { version, jarPath, source: "downloaded", clientJarUrl: "https://example.test/unused" };
  };
  const result = await service.validateAccessWidener({
    content: "accessWidener v2 official\naccessible method a/b/C m ()V\naccessible method a/b/C missing ()V",
    version: "1.21.11",
    projectPath: root,
    gradleUserHome
  });
  assert.deepEqual(result.entries.map((entry) => entry.valid), [true, false]);
  assert.equal(result.entries[0]?.resolvedRuntimeAccess, "private");
  assert.equal(result.provenance?.jarPath, jarPath);
  assert.equal(result.provenance.version, "1.21.11");
  assert.equal(result.provenance.appliedScope, "vanilla");
  assert.equal(result.provenance.loaderMismatch, undefined);
  assert.equal(result.approximate, undefined);
  assert.deepEqual(result.warnings, []);
});

test("NeoFormRuntime client and server downloads cannot stand in for a Mojang-named loader runtime", () =>
  withTempDir("at-neoform-", async (root) => {
    const { SourceService } = await import("../../src/source-service.ts");
    const service = new SourceService(buildTestConfig(root));
    const gradleUserHome = join(root, "home");
    for (const side of ["client", "server"]) {
      await createJar(join(gradleUserHome, "caches/neoformruntime/artifacts", `minecraft_1.21.11_${side}.jar`), {
        "a/b/C.class": buildClassFile({ internalName: "a/b/C" })
      });
    }
    const result = await service.discoverAccessTransformerRuntimeCandidates({
      version: "1.21.11", gradleUserHome, requestedScope: "loader", atNamespace: "mojang", loader: "neoforge"
    });
    assert.deepEqual(result.candidateArtifacts, []);
    assert.equal(result.selected, undefined);
  }));
