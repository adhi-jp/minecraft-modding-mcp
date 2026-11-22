import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { analyzeModJar } from "../../src/mod-analyzer.ts";
import { createJar } from "../helpers/zip.ts";

// ---------------------------------------------------------------------------
// 1. Fabric mod detection
// ---------------------------------------------------------------------------

test("analyzeModJar detects Fabric mod with full metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-fabric-"));
  const jarPath = join(root, "fabric-example.jar");
  await createJar(jarPath, {
    "fabric.mod.json": JSON.stringify({
      schemaVersion: 1,
      id: "example-mod",
      name: "Example Mod",
      version: "1.0.0",
      description: "A test mod",
      entrypoints: {
        main: ["com.example.ExampleMod"],
        client: [{ value: "com.example.ExampleClient" }]
      },
      mixins: ["example.mixins.json", { config: "example-extra.mixins.json" }],
      accessWidener: "example.accesswidener",
      depends: { fabricloader: ">=0.14.0", minecraft: "~1.20" },
      recommends: { fabric: "*" },
      conflicts: { badmod: "*" }
    }),
    "com/example/ExampleMod.class": Buffer.alloc(4),
    "com/example/ExampleClient.class": Buffer.alloc(4)
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "fabric");
  assert.equal(result.modId, "example-mod");
  assert.equal(result.modName, "Example Mod");
  assert.equal(result.modVersion, "1.0.0");
  assert.equal(result.description, "A test mod");
  assert.deepEqual(result.entrypoints, {
    main: ["com.example.ExampleMod"],
    client: ["com.example.ExampleClient"]
  });
  assert.deepEqual(result.mixinConfigs, ["example.mixins.json", "example-extra.mixins.json"]);
  assert.equal(result.accessWidener, "example.accesswidener");
  assert.equal(result.classCount, 2);
  assert.equal(result.classes, undefined);

  // Dependencies
  assert.ok(result.dependencies);
  const depFabricloader = result.dependencies.find((d) => d.modId === "fabricloader");
  assert.equal(depFabricloader?.kind, "required");
  assert.equal(depFabricloader?.versionRange, ">=0.14.0");

  const depFabric = result.dependencies.find((d) => d.modId === "fabric");
  assert.equal(depFabric?.kind, "recommends");

  const depBadmod = result.dependencies.find((d) => d.modId === "badmod");
  assert.equal(depBadmod?.kind, "conflicts");
});

// ---------------------------------------------------------------------------
// 2. Quilt mod detection
// ---------------------------------------------------------------------------

test("analyzeModJar detects Quilt mod with metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-quilt-"));
  const jarPath = join(root, "quilt-example.jar");
  await createJar(jarPath, {
    "quilt.mod.json": JSON.stringify({
      schema_version: 1,
      quilt_loader: {
        id: "quilt-mod",
        version: "2.0.0",
        metadata: {
          name: "Quilt Mod",
          description: "A quilt test mod"
        },
        entrypoints: {
          init: ["com.example.QuiltInit"]
        },
        depends: [
          { id: "quilt_loader", versions: ">=0.19.0" },
          "minecraft"
        ]
      },
      mixin: ["quilt.mixins.json"],
      access_widener: "quilt.accesswidener"
    }),
    "com/example/QuiltInit.class": Buffer.alloc(4)
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "quilt");
  assert.equal(result.modId, "quilt-mod");
  assert.equal(result.modName, "Quilt Mod");
  assert.equal(result.modVersion, "2.0.0");
  assert.deepEqual(result.entrypoints, { init: ["com.example.QuiltInit"] });
  assert.deepEqual(result.mixinConfigs, ["quilt.mixins.json"]);
  assert.equal(result.accessWidener, "quilt.accesswidener");
  assert.equal(result.classCount, 1);

  assert.ok(result.dependencies);
  assert.equal(result.dependencies.length, 2);
  const loaderDep = result.dependencies.find((d) => d.modId === "quilt_loader");
  assert.equal(loaderDep?.kind, "required");
  assert.equal(loaderDep?.versionRange, ">=0.19.0");
  const mcDep = result.dependencies.find((d) => d.modId === "minecraft");
  assert.equal(mcDep?.kind, "required");
});

// ---------------------------------------------------------------------------
// 3. Forge mod detection (mods.toml)
// ---------------------------------------------------------------------------

test("analyzeModJar detects Forge mod from META-INF/mods.toml", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-forge-"));
  const jarPath = join(root, "forge-example.jar");
  const modsToml = `
# Loader settings
# A version range is required for the loader.
modLoader = "javafml"
loaderVersion = "[40,)"

[[mods]]
modId = "forgemod"
displayName = "Forge Mod"
version = "3.0.0"
description = "A forge mod"

[[dependencies.forgemod]]
modId = "forge"
mandatory = true
versionRange = "[40,)"

[[dependencies.forgemod]]
modId = "optionallib"
mandatory = false # The mod still loads without this library.
versionRange = "[1.0,)"
`;
  await createJar(jarPath, {
    "META-INF/mods.toml": modsToml,
    "META-INF/accesstransformer.cfg": "public net.minecraft.server.MinecraftServer\n",
    "com/example/ForgeMod.class": Buffer.alloc(4),
    "com/example/util/Helper.class": Buffer.alloc(4),
    "com/example/util/Other.class": Buffer.alloc(4)
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "forge");
  assert.equal(result.modId, "forgemod");
  assert.equal(result.modName, "Forge Mod");
  assert.equal(result.modVersion, "3.0.0");
  assert.equal(result.description, "A forge mod");
  assert.equal(result.classCount, 3);
  assert.deepEqual(result.accessTransformers, ["META-INF/accesstransformer.cfg"]);

  assert.ok(result.dependencies);
  const forgeDep = result.dependencies.find((d) => d.modId === "forge");
  assert.equal(forgeDep?.kind, "required");
  const optDep = result.dependencies.find((d) => d.modId === "optionallib");
  assert.equal(optDep?.kind, "optional");
});

// ---------------------------------------------------------------------------
// 4. NeoForge detection via neoforge.mods.toml
// ---------------------------------------------------------------------------

test("analyzeModJar detects NeoForge from META-INF/neoforge.mods.toml", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-neoforge-"));
  const jarPath = join(root, "neoforge-example.jar");
  const toml = `
modLoader = "javafml"
loaderVersion = "[1,)"

[[mods]]
modId = "neomod"
displayName = "Neo Mod"
version = "1.0.0"

[[accessTransformers]]
file = "META-INF/accesstransformer.cfg"

[[accessTransformers]]
file = "accesstransformer_extra.cfg"
`;
  await createJar(jarPath, {
    "META-INF/neoforge.mods.toml": toml,
    "META-INF/accesstransformer.cfg": "public net.minecraft.server.MinecraftServer\n",
    "accesstransformer_extra.cfg": "protected net.minecraft.server.MinecraftServer field_1234\n",
    "com/example/NeoMod.class": Buffer.alloc(4)
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "neoforge");
  assert.equal(result.modId, "neomod");
  assert.equal(result.modName, "Neo Mod");
  assert.equal(result.classCount, 1);
  assert.deepEqual(result.accessTransformers, [
    "META-INF/accesstransformer.cfg",
    "accesstransformer_extra.cfg"
  ]);
});

// ---------------------------------------------------------------------------
// 5. lowcodefml is shared by Forge and NeoForge
// ---------------------------------------------------------------------------

test("analyzeModJar keeps Forge lowcodefml mods as Forge", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-forge-lowcode-"));
  const jarPath = join(root, "forge-lowcode-example.jar");
  const toml = `
modLoader = "lowcodefml"
loaderVersion = "[1,)"

[[mods]]
modId = "forgedata"
version = "2.0.0"
`;
  await createJar(jarPath, {
    "META-INF/mods.toml": toml,
    "data/forgedata/tags/items/example.json": "{\"values\":[]}"
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "forge");
  assert.equal(result.modId, "forgedata");
});

test("analyzeModJar recognizes NeoForge lowcodefml mods by neoforge.mods.toml", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-neoforge-lowcode-"));
  const jarPath = join(root, "neoforge-lowcode-example.jar");
  await createJar(jarPath, {
    "META-INF/neoforge.mods.toml": `
modLoader = "lowcodefml"
loaderVersion = "[1,)"

[[mods]]
modId = "neodata"
version = "2.0.0"
`,
    "data/neodata/tags/items/example.json": "{\"values\":[]}"
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "neoforge");
  assert.equal(result.modId, "neodata");
});

// ---------------------------------------------------------------------------
// 6. Legacy Forge detection (mcmod.info)
// ---------------------------------------------------------------------------

test("analyzeModJar detects Legacy Forge from mcmod.info", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-legacy-"));
  const jarPath = join(root, "legacy-forge.jar");
  await createJar(jarPath, {
    "mcmod.info": JSON.stringify([
      {
        modid: "legacymod",
        name: "Legacy Mod",
        version: "0.1",
        description: "An old forge mod"
      }
    ]),
    "com/example/LegacyMod.class": Buffer.alloc(4)
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "forge");
  assert.equal(result.modId, "legacymod");
  assert.equal(result.modName, "Legacy Mod");
  assert.equal(result.modVersion, "0.1");
  assert.equal(result.description, "An old forge mod");
  assert.equal(result.classCount, 1);
});

// ---------------------------------------------------------------------------
// 7. Unknown loader (no metadata files)
// ---------------------------------------------------------------------------

test("analyzeModJar returns unknown loader when no metadata present", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-unknown-"));
  const jarPath = join(root, "unknown.jar");
  await createJar(jarPath, {
    "com/example/Something.class": Buffer.alloc(4),
    "assets/textures/logo.png": Buffer.alloc(16)
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "unknown");
  assert.equal(result.modId, undefined);
  assert.equal(result.classCount, 1);
  assert.equal((result as { jarKind?: string }).jarKind, "binary");
});

test("analyzeModJar marks source-only jars with jarKind=source", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-source-jar-"));
  const jarPath = join(root, "source-only.jar");
  await createJar(jarPath, {
    "com/example/OnlySource.java": [
      "package com.example;",
      "public class OnlySource {}"
    ].join("\n")
  });

  const result = await analyzeModJar(jarPath);
  assert.equal(result.classCount, 0);
  assert.equal((result as { jarKind?: string }).jarKind, "source");
});

test("analyzeModJar marks jars with both .class and .java entries as jarKind=mixed", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-mixed-jar-"));
  const jarPath = join(root, "mixed.jar");
  await createJar(jarPath, {
    "com/example/Mixed.class": Buffer.alloc(4),
    "com/example/Mixed.java": [
      "package com.example;",
      "public class Mixed {}"
    ].join("\n")
  });

  const result = await analyzeModJar(jarPath);
  assert.equal(result.classCount, 1);
  assert.equal((result as { jarKind?: string }).jarKind, "mixed");
});

// ---------------------------------------------------------------------------
// 8. includeClasses=true returns class list
// ---------------------------------------------------------------------------

test("analyzeModJar includes class list when includeClasses=true", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-classes-"));
  const jarPath = join(root, "classes.jar");
  await createJar(jarPath, {
    "fabric.mod.json": JSON.stringify({ id: "classmod" }),
    "com/example/A.class": Buffer.alloc(4),
    "com/example/B.class": Buffer.alloc(4),
    "assets/data.json": "{}",
    "com/example/C.class": Buffer.alloc(4)
  });

  const result = await analyzeModJar(jarPath, { includeClasses: true });

  assert.equal(result.classCount, 3);
  assert.ok(result.classes);
  assert.equal(result.classes.length, 3);
  assert.ok(result.classes.includes("com/example/A.class"));
  assert.ok(result.classes.includes("com/example/B.class"));
  assert.ok(result.classes.includes("com/example/C.class"));
  // Non-class files should not be included
  assert.ok(!result.classes.includes("assets/data.json"));
});

// ---------------------------------------------------------------------------
// 9. Graceful fallback for invalid JSON
// ---------------------------------------------------------------------------

test("analyzeModJar gracefully falls back on invalid fabric.mod.json", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-badjson-"));
  const jarPath = join(root, "badjson.jar");
  await createJar(jarPath, {
    "fabric.mod.json": "{ this is not valid json!!!",
    "com/example/Broken.class": Buffer.alloc(4)
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "fabric");
  assert.equal(result.modId, undefined);
  assert.equal(result.classCount, 1);
});

// ---------------------------------------------------------------------------
// 10. Priority: fabric > forge when both present
// ---------------------------------------------------------------------------

test("analyzeModJar prioritizes fabric.mod.json over META-INF/mods.toml", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-priority-"));
  const jarPath = join(root, "priority.jar");
  await createJar(jarPath, {
    "fabric.mod.json": JSON.stringify({ id: "fabric-wins" }),
    "META-INF/mods.toml": `
modLoader = "javafml"
[[mods]]
modId = "forge-loses"
`,
    "com/example/Mod.class": Buffer.alloc(4)
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "fabric");
  assert.equal(result.modId, "fabric-wins");
});

// ---------------------------------------------------------------------------
// 11. Non-existent path throws AppError
// ---------------------------------------------------------------------------

test("analyzeModJar throws AppError for non-existent path", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-missing-"));
  const missingJarPath = join(root, "does-not-exist-at-all.jar");

  await assert.rejects(
    () => analyzeModJar(missingJarPath),
    (error: Error) => {
      assert.equal(error.name, "AppError");
      assert.equal((error as { code: string }).code, "ERR_INVALID_INPUT");
      return true;
    }
  );
});

test("analyzeModJar throws AppError for invalid jar contents", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-invalid-jar-"));
  const jarPath = join(root, "invalid.jar");
  await writeFile(jarPath, "not a zip archive", "utf8");

  await assert.rejects(
    () => analyzeModJar(jarPath),
    (error: Error) => {
      assert.equal(error.name, "AppError");
      assert.equal((error as { code: string }).code, "ERR_SOURCE_NOT_FOUND");
      return true;
    }
  );
});

// ---------------------------------------------------------------------------
// Nested jars (Jar-in-Jar shells)
// ---------------------------------------------------------------------------

test("analyzeModJar surfaces the nested-jar inventory of a Jar-in-Jar shell", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-nested-inventory-"));
  const innerPath = join(root, "inner.jar");
  await createJar(innerPath, {
    "net/fabricmc/fabric/api/Inner.class": Buffer.alloc(4)
  });
  const { readFile } = await import("node:fs/promises");
  const innerBytes = await readFile(innerPath);

  const jarPath = join(root, "shell.jar");
  await createJar(jarPath, {
    "fabric.mod.json": JSON.stringify({
      schemaVersion: 1,
      id: "fabric-api",
      version: "0.131.0",
      jars: [{ file: "META-INF/jars/inner-a.jar" }, { file: "META-INF/jars/inner-b.jar" }]
    }),
    "META-INF/jars/inner-a.jar": innerBytes,
    "META-INF/jars/inner-b.jar": innerBytes
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.loader, "fabric");
  assert.deepEqual(result.nestedJars, [
    "META-INF/jars/inner-a.jar",
    "META-INF/jars/inner-b.jar"
  ]);
});

test("analyzeModJar excludes declared nested jars that are absent or escape the archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-nested-adversarial-"));
  const innerPath = join(root, "inner.jar");
  await createJar(innerPath, {
    "com/example/Inner.class": Buffer.alloc(4)
  });
  const { readFile } = await import("node:fs/promises");
  const innerBytes = await readFile(innerPath);

  const jarPath = join(root, "shell.jar");
  // The declared list contains a traversal path, an absolute path, and a
  // missing entry; only the really-present in-archive entry may survive.
  await createJar(jarPath, {
    "fabric.mod.json": JSON.stringify({
      schemaVersion: 1,
      id: "adversarial",
      jars: [
        { file: "../outside.jar" },
        { file: "/abs/evil.jar" },
        { file: "META-INF/jars/missing.jar" },
        { file: "META-INF/jars/real.jar" }
      ]
    }),
    "META-INF/jars/real.jar": innerBytes
  });

  const result = await analyzeModJar(jarPath);

  assert.deepEqual(result.nestedJars, ["META-INF/jars/real.jar"]);
});

test("analyzeModJar leaves nestedJars absent for a mod without nested jars", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-nested-none-"));
  const jarPath = join(root, "plain.jar");
  await createJar(jarPath, {
    "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id: "plain" }),
    "com/example/Plain.class": Buffer.alloc(4)
  });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.nestedJars, undefined);
});

test("analyzeModJar includes declared nested jars outside META-INF/jars when present and safe", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-nested-custom-dir-"));
  const innerPath = join(root, "inner.jar");
  await createJar(innerPath, {
    "com/example/Inner.class": Buffer.alloc(4)
  });
  const { readFile } = await import("node:fs/promises");
  const innerBytes = await readFile(innerPath);

  const jarPath = join(root, "custom-dir-shell.jar");
  await createJar(jarPath, {
    "fabric.mod.json": JSON.stringify({
      schemaVersion: 1,
      id: "custom-dir",
      jars: [{ file: "custom/dir/lib.jar" }]
    }),
    "custom/dir/lib.jar": innerBytes
  });

  const result = await analyzeModJar(jarPath);

  assert.deepEqual(result.nestedJars, ["custom/dir/lib.jar"]);
});

// ---------------------------------------------------------------------------
// Oversized metadata entries
// ---------------------------------------------------------------------------

/** One byte past the 1 MiB metadata limit, as trailing whitespace the parsers accept. */
const PAST_METADATA_LIMIT = 1024 * 1024 + 1;

function padded(content: string): string {
  return content + " ".repeat(PAST_METADATA_LIMIT - Buffer.byteLength(content));
}

for (const { entry, loader, content } of [
  { entry: "fabric.mod.json", loader: "fabric", content: JSON.stringify({ id: "big-fabric", version: "1.0.0" }) },
  {
    entry: "quilt.mod.json",
    loader: "quilt",
    content: JSON.stringify({ quilt_loader: { id: "big-quilt", version: "1.0.0" } })
  },
  {
    entry: "META-INF/neoforge.mods.toml",
    loader: "neoforge",
    content: '[[mods]]\nmodId="big-neoforge"\nversion="1.0.0"\n'
  },
  {
    entry: "META-INF/mods.toml",
    loader: "forge",
    content: 'modLoader="javafml"\n[[mods]]\nmodId="big-forge"\nversion="1.0.0"\n'
  },
  { entry: "mcmod.info", loader: "forge", content: JSON.stringify([{ modid: "big-legacy", version: "1.0.0" }]) }
]) {
  test(`analyzeModJar does not read a ${entry} above the metadata limit and warns naming it`, async () => {
    const root = await mkdtemp(join(tmpdir(), "mod-oversized-metadata-"));
    const jarPath = join(root, "oversized.jar");
    await createJar(jarPath, { [entry]: padded(content), "com/example/Mod.class": Buffer.alloc(4) });

    const result = await analyzeModJar(jarPath);

    assert.equal(result.loader, loader, "the loader still comes from the entry's presence");
    assert.equal(result.modId, undefined, "nothing past the limit is parsed");
    assert.equal(result.classCount, 1);
    assert.equal(result.warnings?.length, 1);
    assert.match(result.warnings![0]!, new RegExp(`"${entry.replaceAll(".", "\\.")}"`));
    assert.match(result.warnings![0]!, /1048576-byte limit/);
  });
}

test("analyzeModJar reads metadata exactly at the limit and adds no warning", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-metadata-at-limit-"));
  const jarPath = join(root, "at-limit.jar");
  const content = JSON.stringify({ id: "at-limit" });
  await createJar(jarPath, { "fabric.mod.json": content + " ".repeat(1024 * 1024 - content.length) });

  const result = await analyzeModJar(jarPath);

  assert.equal(result.modId, "at-limit");
  assert.equal("warnings" in result, false);
});
