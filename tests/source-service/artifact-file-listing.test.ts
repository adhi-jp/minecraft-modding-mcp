import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { __getZipOpenCount, __resetZipOpenCount } from "../../src/source-jar-reader.ts";
import { SourceService } from "../../src/source-service.ts";
import { createCraftedJar } from "../helpers/zip-crafted.ts";
import { seedIndexedArtifact } from "../helpers/seed-artifact.ts";
import { buildTestConfig } from "../helpers/test-config.ts";

test("SourceService listArtifactFiles explains that indexed artifacts do not include resources", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "service-list-files-diagnostics-"));
  const service = new SourceService(buildTestConfig(root));

  seedIndexedArtifact(service, {
    artifactId: "source-only-artifact",
    origin: "local-jar",
    requestedMapping: "mojang",
    mappingApplied: "mojang",
    qualityFlags: ["source-backed"],
    files: [
      {
        filePath: "net/minecraft/world/item/Item.java",
        content: "package net.minecraft.world.item;\npublic class Item {}"
      }
    ],
    symbols: [
      {
        filePath: "net/minecraft/world/item/Item.java",
        symbolKind: "class",
        symbolName: "Item",
        qualifiedName: "net.minecraft.world.item.Item",
        line: 2
      }
    ],
    sourceJarPath: join(root, "minecraft-sources.jar"),
    binaryJarPath: join(root, "minecraft.jar"),
    provenance: {
      target: { kind: "version", value: "1.21.10" },
      resolvedAt: new Date().toISOString(),
      resolvedFrom: {
        origin: "local-jar",
        sourceJarPath: join(root, "minecraft-sources.jar"),
        binaryJarPath: join(root, "minecraft.jar"),
        version: "1.21.10"
      },
      transformChain: ["mapping:mojang-source-backed"]
    }
  });

  const result = await service.listArtifactFiles({
    artifactId: "source-only-artifact",
    prefix: "assets/minecraft/"
  });

  assert.deepEqual(result.items, []);
  assert.equal(result.mappingApplied, "mojang");
  assert.equal(result.artifactContents.resourcesIncluded, false);
  assert.equal(result.artifactContents.sourceKind, "source-jar");
  assert.equal(result.artifactContents.sourceCoverage, "full");
  assert.ok(result.artifactContents.indexedContentKinds.includes("java-source"));
  assert.ok(result.warnings.some((warning) => warning.includes("resources") && warning.includes("not indexed")));
});

async function listingFixture(names?: string[], artifactId = "listing") {
  const root = await mkdtemp(join(tmpdir(), "file-list-"));
  const binaryJarPath = names && join(root, "files.jar");
  if (names && binaryJarPath) {
    await createCraftedJar(binaryJarPath, names.map((name) => ({ name, data: "" })));
  }
  const service = new SourceService(buildTestConfig(root));
  seedIndexedArtifact(service, {
    artifactId, origin: "local-jar", requestedMapping: "mojang", mappingApplied: "mojang",
    qualityFlags: ["source-backed"], sourceJarPath: join(root, "sources.jar"), binaryJarPath,
    files: ["a/A.java", "a/B.java", "b/C.java"].map((filePath) => ({ filePath, content: "" })),
    symbols: []
  });
  return { service, artifactId, binaryJarPath };
}

test("jar pages include only safe files, sorted by literal prefix, through an exact or short final page", async () => {
  const { service, artifactId } = await listingFixture([
    "data/z", "assets/", "assets/b", "assets/a", "assets2/c", "META-INF/x", "A.class", "bad\0name"
  ]);
  const list = (prefix: string, limit: number, cursor?: string) =>
    service.listArtifactFiles({ artifactId, entries: "jar", prefix, limit, cursor });
  const all = await list("", 10);
  assert.deepEqual(all.items, ["A.class", "META-INF/x", "assets/a", "assets/b", "assets2/c", "data/z"]);
  assert.equal(all.nextCursor, undefined);
  const exact = await list("assets/", 2);
  assert.deepEqual(exact.items, ["assets/a", "assets/b"]);
  assert.equal(exact.nextCursor, undefined);
  const first = await list("assets", 2);
  assert.deepEqual(first.items, exact.items);
  assert.ok(first.nextCursor);
  const last = await list("assets", 2, first.nextCursor);
  assert.deepEqual(last.items, ["assets2/c"]);
  assert.equal(last.nextCursor, undefined);
  assert.deepEqual((await list("absent", 2)).items, []);
});

test("jar listing propagates an archive error when yauzl rejects a path", async () => {
  for (const name of ["../escape", "/absolute", "C:/bad"]) {
    const { service, artifactId } = await listingFixture([name]);
    await assert.rejects(service.listArtifactFiles({ artifactId, entries: "jar" }), /invalid relative path|absolute path/);
  }
});

test("source cursors retain the repository sort key and jar cursors are bound to mode, prefix and artifact", async () => {
  const { service, artifactId } = await listingFixture(["a/A", "a/B", "b/C"]);
  const input = { artifactId, prefix: "a/", limit: 1 };
  const source = await service.listArtifactFiles(input);
  assert.ok(source.nextCursor);
  await assert.rejects(service.listArtifactFiles({ ...input, cursor: "foreign" }), { code: "ERR_INVALID_INPUT" });
  const legacyCursor = Buffer.from(JSON.stringify({ sortKey: "a/A.java" })).toString("base64");
  assert.equal(source.nextCursor, legacyCursor);
  const continued = await service.listArtifactFiles({ ...input, entries: "source", prefix: "b/", cursor: legacyCursor });
  assert.deepEqual(continued.items, ["b/C.java"]);
  const jar = await service.listArtifactFiles({ ...input, entries: "jar" });
  assert.ok(jar.nextCursor);
  assert.notEqual(jar.nextCursor, source.nextCursor);
  const other = await listingFixture(["a/A", "a/B"], "other");
  await assert.rejects(
    other.service.listArtifactFiles({ ...input, artifactId: other.artifactId, entries: "jar", cursor: jar.nextCursor }),
    { code: "ERR_INVALID_INPUT" }
  );
  for (const [entries, prefix, cursor] of [
    ["source", "a/", jar.nextCursor], ["jar", "a/", source.nextCursor], ["jar", "b/", jar.nextCursor]
  ] as const) {
    await assert.rejects(service.listArtifactFiles({ artifactId, entries, prefix, cursor }), { code: "ERR_INVALID_INPUT" });
  }
});

test("a source-only artifact gives an empty jar listing with a reason", async () => {
  const { service, artifactId } = await listingFixture();
  const result = await service.listArtifactFiles({ artifactId, entries: "jar" });
  assert.deepEqual(result.items, []);
  assert.match(result.warnings.join(" "), /no backing .*jar/i);
  assert.equal(result.nextCursor, undefined);
});

test("paging a large jar walks the central directory once per call and notices a replacement", async () => {
  const names = Array.from({ length: 35000 }, (_, i) => `data/${String(i).padStart(5, "0")}`);
  const { service, artifactId, binaryJarPath } = await listingFixture(names);
  __resetZipOpenCount();
  const input = { artifactId, entries: "jar", limit: 2000 } as const;
  let cursor: string | undefined;
  let count = 0;
  do {
    const before = __getZipOpenCount();
    const page = await service.listArtifactFiles({ ...input, cursor });
    assert.equal(__getZipOpenCount() - before, 1);
    assert.equal(page.items[0], names[count]);
    count += page.items.length;
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(count, names.length);
  await createCraftedJar(binaryJarPath!, [{ name: "new", data: "" }]);
  assert.deepEqual((await service.listArtifactFiles(input)).items, ["new"]);
});
