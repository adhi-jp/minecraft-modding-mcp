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

test("NeoForge dependency types override mandatory and retain conflict and unknown words", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "mod-types-")), "neo.jar");
  const types = ["optional", "required", "incompatible", "discouraged", "future"];
  await createJar(path, {
    "META-INF/neoforge.mods.toml": [
      '[[mods]]', 'modId="example"',
      ...types.map((type) => `[[dependencies.example]]\nmodId="${type}"\ntype="${type}"\nmandatory=${type === "optional"}`),
      '[[dependencies.example]]', 'modId="default"',
      '[[dependencies.example]]', 'modId="legacy"', 'mandatory=false'
    ].join("\n")
  });
  const result = await analyzeModJar(path);
  assert.deepEqual(result.dependencies?.map(({ versionRange: _, ...dep }) => dep), [
    { modId: "optional", kind: "optional" },
    { modId: "required", kind: "required" },
    { modId: "incompatible", kind: "conflicts", declaredType: "incompatible" },
    { modId: "discouraged", kind: "conflicts", declaredType: "discouraged" },
    { modId: "future", kind: "required", declaredType: "future" },
    { modId: "default", kind: "required" },
    { modId: "legacy", kind: "optional" }
  ]);
});

async function inspectMetadata(file: string, content: unknown, entries: Record<string, string> = {}) {
  const path = join(await mkdtemp(join(tmpdir(), "mod-metadata-")), "demo.jar");
  await createJar(path, { [file]: typeof content === "string" ? content : JSON.stringify(content), ...entries });
  return analyzeModJar(path);
}

test("Quilt single string and object entrypoints each give one class", async () => {
  const result = await inspectMetadata("quilt.mod.json", {
    quilt_loader: { id: "demo", entrypoints: { init: "demo.Init", client: { value: "demo.Client" } } }
  });
  assert.equal(result.modId, "demo");
  assert.deepEqual(result.entrypoints, { init: ["demo.Init"], client: ["demo.Client"] });
  assert.equal(result.warnings, undefined);
});

test("Quilt access_widener lists give the first file", async () => {
  const result = await inspectMetadata("quilt.mod.json", {
    quilt_loader: { id: "demo" }, access_widener: ["one.aw", "two.aw"]
  });
  assert.equal(result.modId, "demo");
  assert.equal(result.accessWidener, "one.aw");
  assert.equal(result.warnings, undefined);
});

test("Quilt any and all version ranges join alternatives and constraints", async () => {
  const result = await inspectMetadata("quilt.mod.json", {
    quilt_loader: {
      id: "demo", depends: [{ id: "lib", versions: { any: ["1.0", "2.0"] } }],
      breaks: [{ id: "old", versions: { all: [">=1", "<2"] } }]
    }
  });
  assert.deepEqual(result.dependencies, [
    { modId: "lib", versionRange: "1.0 || 2.0", kind: "required" },
    { modId: "old", versionRange: ">=1 <2", kind: "conflicts", declaredType: "breaks" }
  ]);
  assert.equal(result.warnings, undefined);
});

test("Quilt skips nested ranges and unusable ids but keeps usable dependency fields", async () => {
  const result = await inspectMetadata("quilt.mod.json", {
    quilt_loader: { depends: [
      { versions: "*" }, { id: " " },
      { id: "lib", versions: { any: ["1", { all: ["2"] }, "3"] }, optional: true },
      { id: "other", versions: 42 }
    ] }
  });
  assert.deepEqual(result.dependencies, [
    { modId: "lib", versionRange: "1 || 3", kind: "optional" },
    { modId: "other", kind: "required" }
  ]);
  assert.equal(result.warnings?.length, 1);
  assert.match(result.warnings[0], /depends\.0.*depends\.1.*depends\.2\.versions\.any\.1.*depends\.3\.versions/);
});

test("Fabric ignores a bad dependency range and keeps the mod and other ranges", async () => {
  const result = await inspectMetadata("fabric.mod.json", {
    id: "demo", version: "1", depends: { foo: 42, lib: ["1", false, "3"] }
  });
  assert.equal(result.modId, "demo");
  assert.equal(result.modVersion, "1");
  assert.deepEqual(result.dependencies, [{ modId: "lib", versionRange: "1 || 3", kind: "required" }]);
  assert.equal(result.warnings?.length, 1);
  assert.match(result.warnings[0], /^Ignored in "fabric\.mod\.json": depends\.foo \(expected string.*depends\.lib\.1/);
});

test("Fabric skips a jars entry missing file and keeps the other declared jar", async () => {
  const result = await inspectMetadata("fabric.mod.json", {
    id: "demo", jars: [{ file: "lib.jar" }, {}]
  }, { "lib.jar": "jar" });
  assert.equal(result.modId, "demo");
  assert.deepEqual(result.nestedJars, ["lib.jar"]);
  assert.match(result.warnings?.[0] ?? "", /jars\.1 \(.*file/);
});

test("Forge skips a mixin missing config", async () => {
  const result = await inspectMetadata("META-INF/mods.toml", [
    '[[mods]]', 'modId="demo"', '[[mixins]]', '[[mixins]]', 'config="demo.mixins.json"'
  ].join("\n"));
  assert.equal(result.modId, "demo");
  assert.deepEqual(result.mixinConfigs, ["demo.mixins.json"]);
  assert.match(result.warnings?.[0] ?? "", /mixins\.0 \(.*config/);
});

test("Forge reads a numeric version as text", async () => {
  const result = await inspectMetadata("META-INF/mods.toml", '[[mods]]\nmodId="demo"\nversion=1.0');
  assert.equal(result.modId, "demo");
  assert.equal(result.modVersion, "1");
  assert.equal(result.warnings, undefined);
});

test("NeoForge ignores a dependency table and keeps arrays for other mods", async () => {
  const result = await inspectMetadata("META-INF/neoforge.mods.toml", [
    '[[mods]]', 'modId="demo"', '[dependencies.demo]', 'modId="bad"', '[[dependencies.other]]', 'modId="good"'
  ].join("\n"));
  assert.equal(result.modId, "demo");
  assert.deepEqual(result.dependencies?.map((dep) => dep.modId), ["good"]);
  assert.match(result.warnings?.[0] ?? "", /dependencies\.demo \(expected array/);
});

test("legacy Forge ignores only the invalid field", async () => {
  const result = await inspectMetadata("mcmod.info", [[{ modid: "demo", name: false }]]);
  assert.equal(result.modId, "demo");
  assert.match(result.warnings?.[0] ?? "", /0\.name \(expected string/);
});

test("20 removals keep the file and name five original positions, 21 reject it", async () => {
  const jars = Array.from({ length: 20 }, () => ({}));
  const result = await inspectMetadata("fabric.mod.json", { id: "demo", jars });
  assert.equal(result.modId, "demo");
  assert.equal(result.warnings?.length, 1);
  assert.match(result.warnings[0], /jars\.0.*jars\.1.*jars\.2.*jars\.3.*jars\.4.*15 more/);
  assert.doesNotMatch(result.warnings[0], /jars\.5/);
  const rejected = await inspectMetadata("fabric.mod.json", { id: "demo", jars: [...jars, {}] });
  assert.equal(rejected.modId, undefined);
  assert.equal(rejected.warnings?.length, 1);
  assert.match(rejected.warnings[0], /^Could not parse "fabric\.mod\.json".*fields.*missing/);
});

test("an unusable required id costs one removal per dependency", async () => {
  const depends = Array.from({ length: 20 }, () => ({ id: 42 }));
  const result = await inspectMetadata("quilt.mod.json", {
    quilt_loader: { id: "demo", depends: [...depends, "lib"] }
  });
  assert.deepEqual(result.dependencies, [{ modId: "lib", kind: "required" }]);
  assert.match(result.warnings?.[0] ?? "", /depends\.0 \(.*id.*15 more/);
});

test("odd Forge dependency fields leave usable fields and the rest of the mod intact", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "mod-lenient-")), "forge.jar");
  await createJar(path, {
    "META-INF/mods.toml": [
      '[[mods]]', 'modId="demo"', 'version="1.0"',
      '[dependencies]', 'other=["lib"]',
      '[[dependencies.demo]]', 'mandatory=false',
      '[[dependencies.demo]]', 'modId=42',
      '[[dependencies.demo]]', 'modId="  "',
      '[[dependencies.demo]]', 'modId="first"', 'mandatory="true"', 'versionRange="[1,)"',
      '[[dependencies.demo]]', 'modId="second"', 'mandatory=false', 'type=42', 'versionRange=false',
      '[[dependencies.demo]]', 'modId="last"', 'mandatory=true'
    ].join("\n")
  });
  const result = await analyzeModJar(path);
  assert.equal(result.modId, "demo");
  assert.equal(result.modVersion, "1.0");
  assert.equal(result.warnings?.length, 1);
  assert.match(result.warnings[0], /dependencies\.other\.0.*demo\.0.*demo\.1.*demo\.2.*demo\.3\.mandatory.*2 more/);
  assert.deepEqual(result.dependencies?.map((d) => [d.modId, d.kind, d.versionRange, d.declaredType]), [
    ["first", "required", "[1,)", undefined],
    ["second", "optional", undefined, undefined],
    ["last", "required", undefined, undefined]
  ]);
});

test("NeoForge compares types case insensitively and preserves spelling only for extra information", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "mod-case-")), "neo.jar");
  const types = ["INCOMPATIBLE", "Discouraged", "OPTIONAL", "Required", "Future"];
  await createJar(path, {
    "META-INF/neoforge.mods.toml": [
      '[[mods]]', 'modId="demo"',
      ...types.map((type) => `[[dependencies.demo]]\nmodId="dep"\ntype="${type}"`)
    ].join("\n")
  });
  assert.deepEqual((await analyzeModJar(path)).dependencies?.map((d) => [d.kind, d.declaredType]), [
    ["conflicts", "INCOMPATIBLE"], ["conflicts", "Discouraged"],
    ["optional", undefined], ["required", undefined], ["required", "Future"]
  ]);
});

test("invalid Fabric breaks do not hide other declarations", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "mod-breaks-")), "fabric.jar");
  for (const breaks of [false, { bad: 42, valid: "*" }]) {
    await createJar(path, {
      "fabric.mod.json": JSON.stringify({ id: "demo", depends: { lib: "1" }, breaks })
    });
    const result = await analyzeModJar(path);
    assert.equal(result.modId, "demo");
    assert.equal(result.warnings?.length, 1);
    assert.match(result.warnings[0], breaks ? /breaks\.bad / : /breaks /);
    assert.deepEqual(result.dependencies?.map((dep) => dep.modId), breaks ? ["lib", "valid"] : ["lib"]);
  }
});

test("Quilt breaks report string and object conflicts alongside depends", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "quilt-breaks-")), "quilt.jar");
  await createJar(path, {
    "quilt.mod.json": JSON.stringify({ quilt_loader: {
      id: "demo", depends: ["lib"], breaks: ["a", { id: "b", versions: "<2" }, { id: "c", versions: ["1", "2"] }]
    } })
  });
  assert.deepEqual((await analyzeModJar(path)).dependencies, [
    { modId: "lib", kind: "required" },
    { modId: "a", kind: "conflicts", declaredType: "breaks" },
    { modId: "b", versionRange: "<2", kind: "conflicts", declaredType: "breaks" },
    { modId: "c", versionRange: "1 || 2", kind: "conflicts", declaredType: "breaks" }
  ]);
});

test("Fabric breaks keep their ranges and remain distinguishable from conflicts", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "mod-breaks-")), "fabric.jar");
  await createJar(path, {
    "fabric.mod.json": JSON.stringify({ id: "demo", conflicts: { soft: "*" }, breaks: { hard: ["1", "2"] } })
  });
  assert.deepEqual((await analyzeModJar(path)).dependencies, [
    { modId: "soft", kind: "conflicts", versionRange: "*" },
    { modId: "hard", kind: "conflicts", declaredType: "breaks", versionRange: "1 || 2" }
  ]);
});

test("inspection lists only safe bundled jars from jarjar alongside Fabric entries", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "mod-jarjar-")), "mixed.jar");
  await createJar(path, {
    "META-INF/jarjar/metadata.json": "{}",
    "META-INF/jarjar/lib.jar": "jar",
    "META-INF/jarjar/sub/other.jar": "jar",
    "META-INF/jarjar/./bad.jar": "jar",
    "META-INF/jars/old.jar": "jar",
    "fabric.mod.json": JSON.stringify({ id: "demo", jars: [{ file: "META-INF/jarjar/lib.jar" }] })
  });
  assert.deepEqual((await analyzeModJar(path)).nestedJars, [
    "META-INF/jarjar/lib.jar", "META-INF/jarjar/sub/other.jar", "META-INF/jars/old.jar"
  ]);
});

for (const file of ["META-INF/mods.toml", "META-INF/neoforge.mods.toml"]) {
  test(`${file} resolves only the jarVersion placeholder from the bounded main manifest section`, async () => {
    const path = join(await mkdtemp(join(tmpdir(), "mod-version-")), "version.jar");
    const placeholder = "${file.jarVersion}";
    const inspect = async (manifest?: string, version = placeholder) => {
      await createJar(path, {
        [file]: `[[mods]]\nmodId="demo"\nversion="${version}"`,
        ...(manifest !== undefined ? { "META-INF/MANIFEST.MF": manifest } : {})
      });
      return analyzeModJar(path);
    };
    const main = "Manifest-Version: 1.0\r\niMplementation-VERSION: 1.\r\n 2.\r\n 3\r\n";
    const section = "\r\nName: demo/\r\nImplementation-Version: wrong\r\n";
    assert.equal((await inspect(main + section)).modVersion, "1.2.3");
    assert.equal((await inspect("Manifest-Version: 1.0\r\n" + section)).modVersion, placeholder);
    assert.equal((await inspect()).modVersion, placeholder);
    const oversized = await inspect(padded(main));
    assert.equal(oversized.modVersion, placeholder);
    assert.match(oversized.warnings?.[0] ?? "", /MANIFEST.MF.*1048576-byte limit/);
    const literal = await inspect(padded(main), "original");
    assert.equal(literal.modVersion, "original");
    assert.equal(literal.warnings, undefined);
  });
}

for (const [file, content, reason] of [
  ["quilt.mod.json", '{"quilt_loader":{"id":42}}', /quilt_loader\.id.*string/i],
  ["META-INF/neoforge.mods.toml", "mods=42", /mods.*array/i]
] as const) {
  test(`invalid field in ${file} names the ignored value and its expected type`, async () => {
    const result = await inspectMetadata(file, content, { "own/Api.class": "class" });
    const message = result.warnings?.[0] ?? "";
    assert.ok(message.startsWith(`Ignored in "${file}":`), message);
    assert.match(message, reason);
    assert.equal(result.classCount, 1);
  });
}

for (const [file, content, reason] of [
  ["fabric.mod.json", "{", /JSON|property name/i],
  ["META-INF/mods.toml", "[[mods", /toml|bracket|header/i],
  ["mcmod.info", "{}", /array/i]
] as const) {
  test(`invalid ${file} names the missing fields and gives the parsing reason`, async () => {
    const path = join(await mkdtemp(join(tmpdir(), "invalid-mod-")), "bad.jar");
    await createJar(path, { [file]: content, "own/Api.class": "class" });
    const result = await analyzeModJar(path);
    const message = result.warnings?.[0] ?? "";
    assert.ok(message.includes(file), message);
    assert.match(message, reason);
    assert.match(message, /fields.*missing/i);
    assert.equal(result.classCount, 1);
  });
}
