/**
 * A class referenced in a member descriptor takes a target-namespace name only
 * from a class lookup that matched it exactly at every hop. A JDK class has no
 * mapping of its own, so a lookup for `java.nio.file.Path` can reach
 * Minecraft's pathfinding `Path` only through its simple name and must leave
 * the JDK class as it is.
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { SignatureMember } from "../../src/minecraft-explorer-service.ts";
import { remapSignatureMembers } from "../../src/source/lifecycle.ts";
import {
  buildTestConfig,
  createVersionServiceStub,
  installGradleUserHomeIsolation,
  withCwd
} from "../helpers/mapping-service-fixtures.ts";

installGradleUserHomeIsolation();

const MAPPINGS_URL = "https://example.test/mappings/level-client.txt";
const LEVEL = "net.minecraft.world.level.Level";

const CLIENT_MAPPINGS = [
  "net.minecraft.core.BlockPos -> a:",
  "net.minecraft.world.level.pathfinder.Path -> g:",
  `${LEVEL} -> b:`,
  "    java.nio.file.Path levelDir -> i",
  "    8:8:void setDir(java.nio.file.Path,net.minecraft.core.BlockPos) -> j"
].join("\n");

// Loaded as two Loom tiny files, the layout of a real Fabric/Yarn Loom cache.
const OFFICIAL_INTERMEDIARY_TINY = [
  "tiny\t2\t0\tofficial\tintermediary",
  "c\ta\tnet/minecraft/class_2338",
  "c\tg\tnet/minecraft/class_11",
  "c\tb\tnet/minecraft/class_1937",
  "\tf\tLjava/nio/file/Path;\ti\tfield_1",
  "\tm\t(Ljava/nio/file/Path;La;)V\tj\tmethod_1729"
].join("\n");

// setDir has no Yarn name, so its descriptor comes from the class remaps alone.
const INTERMEDIARY_NAMED_TINY = [
  "tiny\t2\t0\tintermediary\tnamed",
  "c\tnet/minecraft/class_2338\tnet/minecraft/util/math/BlockPos",
  "c\tnet/minecraft/class_11\tnet/minecraft/entity/ai/pathing/Path",
  "c\tnet/minecraft/class_1937\tnet/minecraft/world/World",
  "\tf\tLjava/nio/file/Path;\tfield_1\tlevelDir"
].join("\n");

function member(name: string, jvmDescriptor: string): SignatureMember {
  return {
    ownerFqn: LEVEL,
    name,
    javaSignature: `public ${name}`,
    jvmDescriptor,
    accessFlags: 0x0001,
    isSynthetic: false
  };
}

async function remapMojangToYarn(members: SignatureMember[], kind: "field" | "method") {
  const { MappingService } = await import("../../src/mapping-service.ts");
  const root = await mkdtemp(join(tmpdir(), "member-remap-descriptor-classes-"));
  try {
    const loomDir = join(root, ".gradle", "loom-cache", "1.21.10");
    await mkdir(loomDir, { recursive: true });
    await writeFile(join(loomDir, "mappings.tiny"), `${OFFICIAL_INTERMEDIARY_TINY}\n`, "utf8");
    await writeFile(join(loomDir, "yarn-mappings.tiny"), `${INTERMEDIARY_NAMED_TINY}\n`, "utf8");
    const fetchStub = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return url === MAPPINGS_URL
        ? new Response(CLIENT_MAPPINGS, { status: 200 })
        : new Response("not found", { status: 404 });
    }) as typeof fetch;
    const mappingService = new MappingService(
      buildTestConfig(root, { sourceRepos: [] }),
      createVersionServiceStub(MAPPINGS_URL),
      fetchStub
    );
    const warnings: string[] = [];
    const result = await withCwd(root, () =>
      remapSignatureMembers(
        { mappingService } as never,
        members,
        kind,
        "1.21.10",
        "mojang",
        "yarn",
        undefined,
        warnings,
        root
      )
    );
    return { result, warnings };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a field typed with a JDK class keeps the JDK class when Minecraft has a class of the same simple name", async () => {
  const { result, warnings } = await remapMojangToYarn([member("levelDir", "Ljava/nio/file/Path;")], "field");

  assert.equal(result.members[0]!.ownerFqn, "net.minecraft.world.World", JSON.stringify(warnings));
  assert.equal(result.members[0]!.name, "levelDir", JSON.stringify(warnings));
  assert.equal(result.members[0]!.jvmDescriptor, "Ljava/nio/file/Path;");
  assert.equal(result.members[0]!.javaSignature, "public java.nio.file.Path levelDir");
});

test("a method descriptor keeps its JDK class and still remaps its Minecraft class", async () => {
  const { result, warnings } = await remapMojangToYarn(
    [member("setDir", "(Ljava/nio/file/Path;Lnet/minecraft/core/BlockPos;)V")],
    "method"
  );

  assert.equal(result.members[0]!.ownerFqn, "net.minecraft.world.World", JSON.stringify(warnings));
  assert.equal(
    result.members[0]!.jvmDescriptor,
    "(Ljava/nio/file/Path;Lnet/minecraft/util/math/BlockPos;)V",
    JSON.stringify(warnings)
  );
  assert.match(result.members[0]!.javaSignature, /\(java\.nio\.file\.Path, net\.minecraft\.util\.math\.BlockPos\)/);
});
