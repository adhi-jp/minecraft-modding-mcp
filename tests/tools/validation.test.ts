/**
 * Validation family (project-validate, mixin-validate) through the in-process
 * MCP session that serves the catalog and the 8.x tools side by side. Every
 * 8.x counterpart runs on the same fixtures through the same session; only
 * the I/O boundaries are stubbed (every other URL is a 404; nothing reaches
 * the network and no Java process runs).
 *
 * Fixtures:
 *  - a stubbed Mojang manifest naming client jars built from class files:
 *    1.21.10 (obfuscated names, checked with `mapping: "obfuscated"`), 26.1
 *    (an unobfuscated runtime, so Mojang names need no mapping files) and
 *    1.21.9 (obfuscated names with the Mojang client mappings of the
 *    mapping-service tests, `com.mojang.NamedClass` for `a.b.C`); all hold
 *    `a.b.C` with field `d` and method `m()`;
 *  - temporary Loom projects with gradle.properties, build.gradle, a mixin
 *    config and mixin sources (one valid mixin, one with a missing method and
 *    field, one with a missing target class), some with a fabric.mod.json and
 *    an access widener; the projects differ in what they declare: version and
 *    mapping, only one of them, neither, or no files to validate; and 26.1
 *    projects without a mapping declaration, which take Mojang names unless
 *    their declarations conflict, a build script is missing or a module names
 *    an older version;
 *  - access wideners checked with `mapping: "intermediary"` on 1.21.10, whose
 *    mapping files cannot be downloaded here, so their class names cannot be
 *    mapped (the uncertain entries of access-validate);
 *  - for the outcomes the fixtures cannot produce (an uncertain error, the
 *    automatic retry, a budget note, a failed source), the tool runs on a
 *    stubbed validation service through `runCatalogTool`.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdir, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { after, before } from "node:test";

import fastGlob from "fast-glob";

import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import {
  catalogServiceText,
  mixinValidateSpec,
  projectValidateSpec,
  VALIDATION_TOOL_SPECS
} from "../../src/tools/families/validation.ts";
import { ALIAS_TOOL_INVENTORY } from "../../src/tools/inventory.ts";
import { finalizeNextActions } from "../../src/tools/next-actions.ts";
import { translateServiceSuggestedCall } from "../../src/tools/translation.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import { DETAIL_LEVELS } from "../../src/tools/schemas.ts";
import type { CatalogServices, CatalogToolSpec } from "../../src/tools/types.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { withEnv } from "../helpers/env.ts";
import { TEST_MOJANG_CLIENT_MAPPINGS } from "../helpers/mapping-service-fixtures.ts";
import { createJar } from "../helpers/zip.ts";
import { startCatalogSession, type CatalogSession, type SessionFrame } from "./catalog-session.ts";

const root = mkdtempSync(join(tmpdir(), "catalog-validation-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");
process.env.MCP_LOCAL_M2 = join(root, "m2");
process.env.MCP_FETCH_RETRIES = "0";
process.env.MCP_FETCH_TIMEOUT_MS = "1000";
process.env.GRADLE_USER_HOME = join(root, "gradle-home");
// This file calls 8.x tool names, which the server registers only with MCP_DEPRECATED_TOOLS=on.
process.env.MCP_DEPRECATED_TOOLS = "on";

const MANIFEST_URL = "https://manifest.test/version_manifest_v2.json";
process.env.MCP_VERSION_MANIFEST_URL = MANIFEST_URL;
const OBF_VERSION = "1.21.10";
const MOJ_VERSION = "26.1";
/** Obfuscated names with Mojang client mappings, so Mojang names map through the real mapping service. */
const MAPPED_VERSION = "1.21.9";
const VERSIONS = [OBF_VERSION, MOJ_VERSION, MAPPED_VERSION];
const clientJars = new Map<string, Buffer>();

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url === MANIFEST_URL) {
    return new Response(
      JSON.stringify({
        latest: { release: MOJ_VERSION, snapshot: MOJ_VERSION },
        versions: VERSIONS.map((id) => ({ id, type: "release", url: `https://manifest.test/versions/${id}.json` }))
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  const versionDocument = /^https:\/\/manifest\.test\/versions\/(.+)\.json$/.exec(url);
  if (versionDocument !== null && VERSIONS.includes(versionDocument[1]!)) {
    const id = versionDocument[1]!;
    const mappings = id === MAPPED_VERSION ? { client_mappings: { url: `https://manifest.test/mappings/${id}.txt` } } : {};
    return new Response(
      JSON.stringify({ id, downloads: { client: { url: `https://manifest.test/jars/${id}.jar` }, ...mappings }, libraries: [] }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  const jar = /^https:\/\/manifest\.test\/jars\/(.+)\.jar$/.exec(url);
  if (jar !== null && clientJars.has(jar[1]!)) {
    return new Response(clientJars.get(jar[1]!), { status: 200 });
  }
  if (url === `https://manifest.test/mappings/${MAPPED_VERSION}.txt`) {
    return new Response([
      TEST_MOJANG_CLIENT_MAPPINGS,
      "mob.Entity -> a.b.E:",
      "    void tick() -> x",
      "    void tick(int) -> y",
      "    boolean isBaby() -> b",
      "mob.Zombie -> a.b.Z:",
      "mob.Other -> a.b.O:",
      "    boolean isBaby() -> c"
    ].join("\n"), { status: 200 });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

const MIXIN_IMPORTS = [
  "package com.example.mixin;",
  "import org.spongepowered.asm.mixin.Mixin;",
  "import org.spongepowered.asm.mixin.Shadow;",
  "import org.spongepowered.asm.mixin.injection.Inject;",
  "import org.spongepowered.asm.mixin.injection.At;",
  "import a.b.C;"
];
const GOOD_MIXIN = [
  ...MIXIN_IMPORTS,
  "@Mixin(C.class)",
  "public abstract class GoodMixin {",
  "  @Shadow private int d;",
  '  @Inject(method = "m", at = @At("HEAD"))',
  "  private void onM() {}",
  "}",
  ""
].join("\n");
const BAD_MIXIN = [
  ...MIXIN_IMPORTS,
  "@Mixin(C.class)",
  "public abstract class BadMixin {",
  "  @Shadow private int nope;",
  '  @Inject(method = "missing", at = @At("HEAD"))',
  "  private void onMissing() {}",
  "}",
  ""
].join("\n");
const MISSING_TARGET_MIXIN = [
  "package com.example.mixin;",
  "import org.spongepowered.asm.mixin.Mixin;",
  '@Mixin(targets = "net.minecraft.Missing")',
  "public abstract class MissingMixin {}",
  ""
].join("\n");
/** An injector without `method`, which the parser warns about and the validator cannot check. */
const NO_METHOD_MIXIN = [
  ...MIXIN_IMPORTS,
  "@Mixin(C.class)",
  "public abstract class NoMethodMixin {",
  "  @Shadow private int d;",
  '  @Inject(at = @At("HEAD"))',
  "  private void onTick() {}",
  "}",
  ""
].join("\n");
/** A mixin whose `@Mixin` names no target, which the parser warns about without naming a member. */
const NO_TARGET_MIXIN = [
  "package com.example.mixin;",
  "import org.spongepowered.asm.mixin.Mixin;",
  "@Mixin({})",
  "public abstract class NoTargetMixin {}",
  ""
].join("\n");
const MIXIN_SOURCES: Record<string, string> = {
  GoodMixin: GOOD_MIXIN,
  BadMixin: BAD_MIXIN,
  MissingMixin: MISSING_TARGET_MIXIN,
  NoMethodMixin: NO_METHOD_MIXIN,
  NoTargetMixin: NO_TARGET_MIXIN,
  // The same warning in the same words from a second mixin.
  OtherNoTargetMixin: NO_TARGET_MIXIN.replace("class NoTargetMixin", "class OtherNoTargetMixin")
};

type ProjectSpec = {
  version?: string;
  mojangMappings?: boolean;
  mixins?: readonly string[];
  accessWidener?: "valid" | "invalid";
  /** The access widener's header namespace; default `official`, the jar's own names. */
  widenerHeader?: string;
  accessTransformer?: boolean;
};

const MIXIN_DIR = join("src", "main", "java", "com", "example", "mixin");
const RESOURCES = join("src", "main", "resources");

function writeProject(name: string, spec: ProjectSpec): string {
  const dir = join(root, "projects", name);
  mkdirSync(join(dir, MIXIN_DIR), { recursive: true });
  mkdirSync(join(dir, RESOURCES), { recursive: true });
  writeFileSync(
    join(dir, "gradle.properties"),
    spec.version !== undefined ? `minecraft_version=${spec.version}\n` : "org.gradle.jvmargs=-Xmx1G\n"
  );
  writeFileSync(
    join(dir, "build.gradle"),
    spec.mojangMappings === true ? "dependencies {\n  mappings loom.officialMojangMappings()\n}\n" : "dependencies {\n}\n"
  );
  const mixins = spec.mixins ?? [];
  for (const mixin of mixins) {
    writeFileSync(join(dir, MIXIN_DIR, `${mixin}.java`), MIXIN_SOURCES[mixin]!);
  }
  if (mixins.length > 0) {
    writeFileSync(
      join(dir, RESOURCES, "example.mixins.json"),
      JSON.stringify({ package: "com.example.mixin", mixins })
    );
  }
  if (spec.accessWidener !== undefined) {
    writeFileSync(
      join(dir, RESOURCES, "fabric.mod.json"),
      JSON.stringify({ schemaVersion: 1, id: "example", version: "1.0.0", accessWidener: "example.accesswidener" })
    );
    const field = spec.accessWidener === "valid" ? "d" : "nope";
    writeFileSync(
      join(dir, RESOURCES, "example.accesswidener"),
      `accessWidener v2 ${spec.widenerHeader ?? "official"}\naccessible class a/b/C\naccessible field a/b/C ${field} I\n`
    );
  }
  if (spec.accessTransformer === true) {
    mkdirSync(join(dir, RESOURCES, "META-INF"), { recursive: true });
    writeFileSync(join(dir, RESOURCES, "META-INF", "accesstransformer.cfg"), "public a.b.C\n");
  }
  return dir;
}

const ALL_MIXINS = ["GoodMixin", "BadMixin", "MissingMixin"] as const;
/**
 * 1.21.10, no mapping declaration (checked with an explicit `obfuscated`),
 * three mixins, an invalid widener, and an access transformer although the
 * build names no Forge or NeoForge loader.
 */
const OBF = writeProject("obf", {
  version: OBF_VERSION,
  mixins: ALL_MIXINS,
  accessWidener: "invalid",
  accessTransformer: true
});
/** 26.1 with Mojang mappings declared: version and mapping are read from the project. */
const MOJ = writeProject("mojang", { version: MOJ_VERSION, mojangMappings: true, mixins: ALL_MIXINS });
/** 26.1 with Mojang mappings and only the valid mixin. */
const GOOD = writeProject("good", { version: MOJ_VERSION, mojangMappings: true, mixins: ["GoodMixin"] });
/** Mojang mappings declared, no Minecraft version. */
const NO_VERSION = writeProject("no-version", { mojangMappings: true, mixins: ["GoodMixin"] });
/** Neither a version nor a mapping declared. */
const BARE = writeProject("bare", { mixins: ["GoodMixin"] });
/** A version but no mapping declared, and only a valid access widener. */
const WIDENER_ONLY = writeProject("widener-only", { version: OBF_VERSION, accessWidener: "valid" });
/** 1.21.10, no mapping declared, one mixin whose injector names no method. */
const NO_METHOD = writeProject("no-method", { version: OBF_VERSION, mixins: ["NoMethodMixin"] });
/** 1.21.10, no mapping declared, one mixin whose `@Mixin` names no target. */
const NO_TARGET = writeProject("no-target", { version: OBF_VERSION, mixins: ["NoTargetMixin"] });
/** As NO_TARGET, with a second mixin that draws the same warning. */
const TWO_NO_TARGET = writeProject("two-no-target", { version: OBF_VERSION, mixins: ["NoTargetMixin", "OtherNoTargetMixin"] });
/** Version and mapping declared, nothing to validate. */
const EMPTY = writeProject("empty", { version: MOJ_VERSION, mojangMappings: true });
/** 26.1, whose build declares no mapping (26.1 ships Mojang names), with the valid mixin. */
const UNDECLARED = writeProject("undeclared", { version: MOJ_VERSION, mixins: ["GoodMixin"] });
/** As UNDECLARED, with only a valid access widener under a `named` header. */
const UNDECLARED_NAMED = writeProject("undeclared-named", { version: MOJ_VERSION, accessWidener: "valid", widenerHeader: "named" });
/** 1.21.10, no mapping declared, the valid mixin. */
const UNDECLARED_LEGACY = writeProject("undeclared-legacy", { version: OBF_VERSION, mixins: ["GoodMixin"] });
const CATALOG_MAPPINGS = writeProject("catalog-mappings", { version: MOJ_VERSION, mixins: ["GoodMixin"] });
writeFileSync(join(CATALOG_MAPPINGS, "build.gradle"), "dependencies { mappings(libs.yarn) }\n");
const ADDED_MAPPINGS = writeProject("added-mappings", { version: MOJ_VERSION, mixins: ["GoodMixin"] });
writeFileSync(join(ADDED_MAPPINGS, "build.gradle"), 'dependencies { add /* convention */ ("mappings", libs.yarn) }\n');
const QUOTED_MAPPINGS = writeProject("quoted-mappings", { version: MOJ_VERSION, mixins: ["GoodMixin"] });
writeFileSync(join(QUOTED_MAPPINGS, "build.gradle.kts"), 'dependencies { "mappings"(libs.yarn) }\n');
/** 26.1 with Mojang mappings in the root build and Yarn in a module's. */
const CONFLICTING = writeProject("conflicting", { version: MOJ_VERSION, mojangMappings: true, mixins: ["GoodMixin"] });
mkdirSync(join(CONFLICTING, "module"), { recursive: true });
writeFileSync(join(CONFLICTING, "module", "build.gradle"), 'dependencies {\n  mappings "net.fabricmc:yarn:26.1+build.1:v2"\n}\n');
/** 26.1 and the valid mixin, but no build script. */
const NO_BUILD = writeProject("no-build", { version: MOJ_VERSION, mixins: ["GoodMixin"] });
unlinkSync(join(NO_BUILD, "build.gradle"));
/** 26.1 at the root, no mapping declared, and a module whose gradle.properties names 1.21.11. */
const MIXED_VERSIONS = writeProject("mixed-versions", { version: MOJ_VERSION, mixins: ["GoodMixin"] });
mkdirSync(join(MIXED_VERSIONS, "legacy"), { recursive: true });
writeFileSync(join(MIXED_VERSIONS, "legacy", "gradle.properties"), "minecraft_version=1.21.11\n");
/** As MIXED_VERSIONS, the module naming 1.21.11 with leading whitespace and a `:` separator. */
const MIXED_VERSIONS_COLON = writeProject("mixed-versions-colon", { version: MOJ_VERSION, mixins: ["GoodMixin"] });
mkdirSync(join(MIXED_VERSIONS_COLON, "legacy"), { recursive: true });
writeFileSync(join(MIXED_VERSIONS_COLON, "legacy", "gradle.properties"), "  minecraft_version: 1.21.11\n");

/** One project with three access wideners the service rejects without a failing entry, or with a legality issue. */
const WIDENER_CASES = join(root, "projects", "widener-cases");
const WIDENER_FILES: Record<string, string> = {
  header: "accessWidener v99 official\naccessible class a/b/C\n",
  kind: "accessWidener v2 official\naccessible class a/b/C\nbogus field a/b/C d I\n",
  legality: "accessWidener v2 official\naccessible class a/b/C\nextendable field a/b/C d I\n"
};
mkdirSync(WIDENER_CASES, { recursive: true });
writeFileSync(join(WIDENER_CASES, "gradle.properties"), `minecraft_version=${OBF_VERSION}\n`);
writeFileSync(join(WIDENER_CASES, "build.gradle"), "dependencies {\n}\n");
for (const [name, content] of Object.entries(WIDENER_FILES)) {
  const resources = join(WIDENER_CASES, name, RESOURCES);
  mkdirSync(resources, { recursive: true });
  writeFileSync(
    join(resources, "fabric.mod.json"),
    JSON.stringify({ schemaVersion: 1, id: name, version: "1.0.0", accessWidener: `${name}.accesswidener` })
  );
  writeFileSync(join(resources, `${name}.accesswidener`), content);
}
/**
 * One project with two access wideners checked as intermediary names: one
 * whose only failures are classes that cannot be mapped, one that adds a rule
 * violation, a rejected line and a `named` header, which the mapping overrides.
 */
const UNMAPPED_CASES = join(root, "projects", "unmapped-cases");
const UNMAPPED_FILES: Record<string, string> = {
  uncertain: "accessWidener v2 intermediary\naccessible class net/minecraft/class_9999\naccessible field a/b/C nope I\n",
  mixed: "accessWidener v2 named\naccessible class net/minecraft/class_9999\nextendable field a/b/C d I\nbogus field a/b/C d I\n"
};
mkdirSync(UNMAPPED_CASES, { recursive: true });
writeFileSync(join(UNMAPPED_CASES, "gradle.properties"), `minecraft_version=${OBF_VERSION}\n`);
writeFileSync(join(UNMAPPED_CASES, "build.gradle"), "dependencies {\n}\n");
for (const [name, content] of Object.entries(UNMAPPED_FILES)) {
  const resources = join(UNMAPPED_CASES, name, RESOURCES);
  mkdirSync(resources, { recursive: true });
  writeFileSync(
    join(resources, "fabric.mod.json"),
    JSON.stringify({ schemaVersion: 1, id: name, version: "1.0.0", accessWidener: `${name}.accesswidener` })
  );
  writeFileSync(join(resources, `${name}.accesswidener`), content);
}
const unmappedFile = (name: string) => join(UNMAPPED_CASES, name, RESOURCES, `${name}.accesswidener`);
/**
 * A 1.21.9 project declaring Mojang mappings with two access wideners that
 * name the same Mojang class and field: one under a `named` header (the
 * project's development names), one under an `intermediary` header; and a
 * third under an `official` header naming that class and field as the jar does.
 */
const HEADER_CASES = join(root, "projects", "header-cases");
const MOJANG_ENTRIES = "accessible class com/mojang/NamedClass\naccessible field com/mojang/NamedClass namedField I\n";
const HEADER_FILES: Record<string, string> = {
  named: `accessWidener v2 named\n${MOJANG_ENTRIES}`,
  intermediary: `accessWidener v2 intermediary\n${MOJANG_ENTRIES}`,
  official: "accessWidener v2 official\naccessible class a/b/C\naccessible field a/b/C d I\n"
};
mkdirSync(HEADER_CASES, { recursive: true });
writeFileSync(join(HEADER_CASES, "gradle.properties"), `minecraft_version=${MAPPED_VERSION}\n`);
writeFileSync(join(HEADER_CASES, "build.gradle"), "dependencies {\n  mappings loom.officialMojangMappings()\n}\n");
for (const [name, content] of Object.entries(HEADER_FILES)) {
  const resources = join(HEADER_CASES, name, RESOURCES);
  mkdirSync(resources, { recursive: true });
  writeFileSync(
    join(resources, "fabric.mod.json"),
    JSON.stringify({ schemaVersion: 1, id: name, version: "1.0.0", accessWidener: `${name}.accesswidener` })
  );
  writeFileSync(join(resources, `${name}.accesswidener`), content);
}
/**
 * One project whose descriptors name access files that must not be read: a
 * file outside the project reached with `..` (by a widener and by a
 * transformer), an in-tree symbolic link to that file, a widener over the size
 * limit, and a directory; beside them an ordinary widener. The outside file
 * and the oversized widener hold a marker that the parsers would quote back
 * if they read them.
 */
const SECRET = "TOP-SECRET-MARKER-7f3a";
const OUTSIDE_FILE = join(root, "outside", "credentials");
mkdirSync(dirname(OUTSIDE_FILE), { recursive: true });
writeFileSync(OUTSIDE_FILE, `[default]\nsecret = ${SECRET}\n`);
const CONFINED = join(root, "projects", "confined");
mkdirSync(CONFINED, { recursive: true });
writeFileSync(join(CONFINED, "gradle.properties"), `minecraft_version=${OBF_VERSION}\n`);
writeFileSync(join(CONFINED, "build.gradle"), "dependencies {\n}\n");
const confinedResources = (name: string) => join(CONFINED, name, RESOURCES);
const CONFINED_WIDENERS: Record<string, string> = {
  dotdot: relative(confinedResources("dotdot"), OUTSIDE_FILE),
  link: "link.accesswidener",
  large: "large.accesswidener",
  directory: ".",
  control: "control.accesswidener"
};
for (const [name, accessWidener] of Object.entries(CONFINED_WIDENERS)) {
  mkdirSync(confinedResources(name), { recursive: true });
  writeFileSync(
    join(confinedResources(name), "fabric.mod.json"),
    JSON.stringify({ schemaVersion: 1, id: name, version: "1.0.0", accessWidener })
  );
}
symlinkSync(OUTSIDE_FILE, join(confinedResources("link"), "link.accesswidener"));
writeFileSync(
  join(confinedResources("large"), "large.accesswidener"),
  `accessWidener v2 official\nbogus ${SECRET}\n# ${"x".repeat(1024 * 1024)}\n`
);
writeFileSync(join(confinedResources("control"), "control.accesswidener"), "accessWidener v2 official\naccessible class a/b/C\n");
const confinedTransformerDir = join(CONFINED, "transformer", RESOURCES, "META-INF");
mkdirSync(confinedTransformerDir, { recursive: true });
writeFileSync(
  join(confinedTransformerDir, "mods.toml"),
  `[[accessTransformers]]\nfile = "${relative(confinedTransformerDir, OUTSIDE_FILE)}"\n`
);

/**
 * A project whose mixin configs name sources that must not be read: a file
 * outside the project reached by an absolute `package`, by a class entry that
 * starts with `..`, and through an in-tree directory link; an in-tree file
 * link to a file outside that is not Java; and a directory with a `.java`
 * name. Beside them an ordinary mixin. The outside files hold markers that
 * the validator would quote back if it read them.
 */
const MIXIN_SECRET = "MIXIN-SECRET-MARKER-41c9";
const OUTSIDE_MIXINS = join(root, "outside-mixins");
mkdirSync(OUTSIDE_MIXINS, { recursive: true });
writeFileSync(
  join(OUTSIDE_MIXINS, "Escaped.java"),
  GOOD_MIXIN.replace("class GoodMixin", "class Escaped").replace("private int d;", `private int field_${MIXIN_SECRET.replaceAll("-", "_")};`)
);
writeFileSync(join(OUTSIDE_MIXINS, "notes"), `secret = ${MIXIN_SECRET}\n@Mixin(${MIXIN_SECRET.replaceAll("-", "_")}.class)\n`);
const MIXIN_CONFINED = join(root, "projects", "mixin-confined");
const confinedMixinDir = join(MIXIN_CONFINED, MIXIN_DIR);
mkdirSync(confinedMixinDir, { recursive: true });
mkdirSync(join(MIXIN_CONFINED, RESOURCES), { recursive: true });
writeFileSync(join(MIXIN_CONFINED, "gradle.properties"), `minecraft_version=${MOJ_VERSION}\n`);
writeFileSync(join(MIXIN_CONFINED, "build.gradle"), "dependencies {\n  mappings loom.officialMojangMappings()\n}\n");
writeFileSync(join(confinedMixinDir, "GoodMixin.java"), GOOD_MIXIN);
symlinkSync(join(OUTSIDE_MIXINS, "notes"), join(confinedMixinDir, "LinkedNotes.java"));
mkdirSync(join(confinedMixinDir, "Folder.java"));
// A link whose target has no path but can still be opened: an open descriptor of a deleted file.
// (A link to /proc/self/fd/0 is the same shape and would read the server's own input.) Where
// /proc is absent the link dangles, which is refused the same way.
writeFileSync(
  join(OUTSIDE_MIXINS, "deleted"),
  GOOD_MIXIN.replace("class GoodMixin", "class Unresolvable").replace("private int d;", `private int field_${MIXIN_SECRET.replaceAll("-", "_")};`)
);
const deletedMixinDescriptor = openSync(join(OUTSIDE_MIXINS, "deleted"), "r");
unlinkSync(join(OUTSIDE_MIXINS, "deleted"));
symlinkSync(`/proc/self/fd/${deletedMixinDescriptor}`, join(confinedMixinDir, "Unresolvable.java"));
symlinkSync(OUTSIDE_MIXINS, join(MIXIN_CONFINED, "src", "main", "java", "com", "example", "linked"));
const CONFINED_MIXIN_CONFIGS: Record<string, { package?: string; mixins: string[] }> = {
  local: { package: "com.example.mixin", mixins: ["GoodMixin", "LinkedNotes", "Folder", "Unresolvable"] },
  absolute: { package: OUTSIDE_MIXINS, mixins: ["Escaped"] },
  // Dots become separators, so a leading `..` turns the entry into an absolute path.
  climb: { mixins: [`..${OUTSIDE_MIXINS.slice(1).replaceAll("/", ".")}.Escaped`] },
  linkdir: { package: "com.example.linked", mixins: ["Escaped"] }
};
for (const [name, config] of Object.entries(CONFINED_MIXIN_CONFIGS)) {
  writeFileSync(join(MIXIN_CONFINED, RESOURCES, `${name}.mixins.json`), JSON.stringify(config));
}

/**
 * Mixin configs validated without a project path, so each source is held to
 * the source root it is looked up in. Every refused layout leads to a mixin
 * outside its root whose `@Shadow` field is OUTSIDE_MARKER: an absolute
 * `package`, a class entry that starts with `..`, an in-tree link to a file, a
 * nested-class entry whose outer file is such a link, a config's own `java`
 * directory that is a link, a common source root that is a link, and an entry
 * found nowhere whose path is a link without a real path to a deleted file.
 * Each has a control: the same mixin inside its root, with field ROOTED_MARKER,
 * which the validator quotes back as a missing field.
 */
const OUTSIDE_MARKER = "outsideMarker4e7a";
const ROOTED_MARKER = "rootedMarker4e7a";
const markedMixin = (marker: string) =>
  GOOD_MIXIN.replace("class GoodMixin", "class Marked").replace("private int d;", `private int ${marker};`);
const markedOuterMixin = (marker: string) =>
  [
    ...MIXIN_IMPORTS,
    "public abstract class Outer {",
    "  @Mixin(C.class)",
    "  public abstract static class Inner {",
    `    @Shadow private int ${marker};`,
    "  }",
    "}",
    ""
  ].join("\n");
const ROOTED_OUTSIDE = join(root, "rooted-outside");
const rootedPackageDir = (base: string, pkg: string) => join(base, ...pkg.split("."));
mkdirSync(rootedPackageDir(join(ROOTED_OUTSIDE, "java"), "com.example.mixin"), { recursive: true });
writeFileSync(join(ROOTED_OUTSIDE, "Marked.java"), markedMixin(OUTSIDE_MARKER));
writeFileSync(join(ROOTED_OUTSIDE, "Outer.java"), markedOuterMixin(OUTSIDE_MARKER));
writeFileSync(join(rootedPackageDir(join(ROOTED_OUTSIDE, "java"), "com.example.mixin"), "Marked.java"), markedMixin(OUTSIDE_MARKER));
writeFileSync(join(ROOTED_OUTSIDE, "deleted"), markedMixin(OUTSIDE_MARKER));
const rootedDeletedDescriptor = openSync(join(ROOTED_OUTSIDE, "deleted"), "r");
unlinkSync(join(ROOTED_OUTSIDE, "deleted"));
const ROOTED = join(root, "projects", "rooted");
const rootedConfig = (dir: string, name: string, config: { package?: string; mixins: string[] }): string => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.mixins.json`), JSON.stringify(config));
  return join(dir, `${name}.mixins.json`);
};
const markedConfig = { package: "com.example.mixin", mixins: ["Marked"] };

/** A source set: configs in its `resources`, their classes in the `java` directory beside them. */
const ROOTED_SET = join(ROOTED, "set", "src", "main");
const rootedSetJava = (pkg: string) => rootedPackageDir(join(ROOTED_SET, "java"), pkg);
for (const pkg of ["com.example.control", "com.example.mixin", "com.example.inside", "com.example.later"]) {
  mkdirSync(rootedSetJava(pkg), { recursive: true });
}
writeFileSync(join(rootedSetJava("com.example.control"), "Marked.java"), markedMixin(ROOTED_MARKER));
writeFileSync(join(rootedSetJava("com.example.control"), "Outer.java"), markedOuterMixin(ROOTED_MARKER));
symlinkSync(join(ROOTED_OUTSIDE, "Marked.java"), join(rootedSetJava("com.example.mixin"), "Marked.java"));
symlinkSync(join(ROOTED_OUTSIDE, "Outer.java"), join(rootedSetJava("com.example.mixin"), "Outer.java"));
symlinkSync(join(rootedSetJava("com.example.control"), "Marked.java"), join(rootedSetJava("com.example.inside"), "Marked.java"));
const rootedSetResources = join(ROOTED_SET, "resources");
// The same class twice: first in the source set's own root as a link out of it, then inside a
// common root below the config's directory, which is looked up after the source set's.
symlinkSync(join(ROOTED_OUTSIDE, "Marked.java"), join(rootedSetJava("com.example.later"), "Marked.java"));
const ROOTED_LATER = join(rootedPackageDir(join(rootedSetResources, "src", "main", "java"), "com.example.later"), "Marked.java");
mkdirSync(dirname(ROOTED_LATER), { recursive: true });
writeFileSync(ROOTED_LATER, markedMixin(ROOTED_MARKER));
const ROOTED_CONFIGS = {
  control: rootedConfig(rootedSetResources, "control", { package: "com.example.control", mixins: ["Marked", "Outer$Inner"] }),
  absolute: rootedConfig(rootedSetResources, "absolute", { package: ROOTED_OUTSIDE, mixins: ["Marked"] }),
  /** The outer file exists outside; the entry's own file does not. */
  absoluteNested: rootedConfig(rootedSetResources, "absolute-nested", { package: ROOTED_OUTSIDE, mixins: ["Outer$Inner"] }),
  later: rootedConfig(rootedSetResources, "later", { package: "com.example.later", mixins: ["Marked"] }),
  // Dots become separators, so a leading `..` turns the entry into an absolute path.
  climb: rootedConfig(rootedSetResources, "climb", { mixins: [`..${ROOTED_OUTSIDE.slice(1).replaceAll("/", ".")}.Marked`] }),
  fileLink: rootedConfig(rootedSetResources, "file-link", markedConfig),
  insideLink: rootedConfig(rootedSetResources, "inside-link", { package: "com.example.inside", mixins: ["Marked"] }),
  outerLink: rootedConfig(rootedSetResources, "outer-link", { package: "com.example.mixin", mixins: ["Outer$Inner"] }),
  /** A source set whose `java` directory links out of the source set. */
  ownRootLink: rootedConfig(join(ROOTED, "own-root-link", "src", "main", "resources"), "x", markedConfig),
  /** A source set whose `java` directory links to a directory inside the source set. */
  ownRootLinkControl: rootedConfig(join(ROOTED, "own-root-link-control", "src", "main", "resources"), "x", markedConfig),
  /** A config whose common source root `src/main/java` links out of the config's directory. */
  commonRootLink: rootedConfig(join(ROOTED, "common-root-link"), "x", markedConfig),
  /** A config whose common source root `src/main/java` links to a directory beside the config. */
  commonRootLinkControl: rootedConfig(join(ROOTED, "common-root-link-control"), "x", markedConfig),
  /** A config whose module root `common/src/main/java`, not the default root, links out of the config's directory. */
  moduleRootLink: rootedConfig(join(ROOTED, "module-root-link"), "x", markedConfig),
  /** A config whose module root `common/src/main/java` links to a directory beside the config. */
  moduleRootLinkControl: rootedConfig(join(ROOTED, "module-root-link-control"), "x", markedConfig),
  /** A config whose only candidate is a link without a real path, so no lookup finds it. */
  fallback: rootedConfig(join(ROOTED, "fallback"), "x", markedConfig),
  fallbackControl: rootedConfig(join(ROOTED, "fallback-control"), "x", markedConfig),
  /** A config whose classes are under a source root the caller names, outside the config's directory. */
  callerRoots: rootedConfig(join(ROOTED, "caller-roots"), "x", markedConfig)
};
symlinkSync(join(ROOTED_OUTSIDE, "java"), join(ROOTED, "own-root-link", "src", "main", "java"));
const ownRootLinkTarget = join(ROOTED, "own-root-link-control", "src", "main", "generated", "java");
mkdirSync(rootedPackageDir(ownRootLinkTarget, "com.example.mixin"), { recursive: true });
writeFileSync(join(rootedPackageDir(ownRootLinkTarget, "com.example.mixin"), "Marked.java"), markedMixin(ROOTED_MARKER));
symlinkSync(ownRootLinkTarget, join(ROOTED, "own-root-link-control", "src", "main", "java"));
for (const [dir, root, target] of [
  [join(ROOTED, "common-root-link"), join("src", "main", "java"), join(ROOTED_OUTSIDE, "java")],
  [join(ROOTED, "common-root-link-control"), join("src", "main", "java"), join(ROOTED, "common-root-link-control", "generated", "java")],
  [join(ROOTED, "module-root-link"), join("common", "src", "main", "java"), join(ROOTED_OUTSIDE, "java")],
  [join(ROOTED, "module-root-link-control"), join("common", "src", "main", "java"), join(ROOTED, "module-root-link-control", "generated", "java")]
] as const) {
  mkdirSync(dirname(join(dir, root)), { recursive: true });
  symlinkSync(target, join(dir, root));
}
for (const dir of ["common-root-link-control", "module-root-link-control"]) {
  mkdirSync(rootedPackageDir(join(ROOTED, dir, "generated", "java"), "com.example.mixin"), { recursive: true });
  writeFileSync(join(rootedPackageDir(join(ROOTED, dir, "generated", "java"), "com.example.mixin"), "Marked.java"), markedMixin(ROOTED_MARKER));
}
for (const dir of ["fallback", "fallback-control"]) {
  mkdirSync(rootedPackageDir(join(ROOTED, dir, "src", "main", "java"), "com.example.mixin"), { recursive: true });
}
symlinkSync(
  `/proc/self/fd/${rootedDeletedDescriptor}`,
  join(rootedPackageDir(join(ROOTED, "fallback", "src", "main", "java"), "com.example.mixin"), "Marked.java")
);
writeFileSync(join(rootedPackageDir(join(ROOTED, "fallback-control", "src", "main", "java"), "com.example.mixin"), "Marked.java"), markedMixin(ROOTED_MARKER));
const ROOTED_CALLER_ROOT = join(ROOTED, "caller-source", "java");
mkdirSync(rootedPackageDir(ROOTED_CALLER_ROOT, "com.example.mixin"), { recursive: true });
writeFileSync(join(rootedPackageDir(ROOTED_CALLER_ROOT, "com.example.mixin"), "Marked.java"), markedMixin(ROOTED_MARKER));

/** A config that lists a mixin whose source file does not exist. */
const ABSENT = join(root, "projects", "absent");
mkdirSync(join(ABSENT, RESOURCES), { recursive: true });
writeFileSync(join(ABSENT, "gradle.properties"), `minecraft_version=${OBF_VERSION}\n`);
writeFileSync(join(ABSENT, "build.gradle"), "dependencies {\n}\n");
writeFileSync(join(ABSENT, RESOURCES, "example.mixins.json"), JSON.stringify({ package: "com.example.mixin", mixins: ["AbsentMixin"] }));

const configOf = (project: string) => join(project, RESOURCES, "example.mixins.json");
const mixinPath = (project: string, mixin: string) => join(project, MIXIN_DIR, `${mixin}.java`);

const ALIAS_NAME_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(${ALIAS_TOOL_INVENTORY.map((entry) => entry.name).join("|")})(?![A-Za-z0-9_-])`
);
const FALLBACK_SENTENCE = "suggested call payload failed schema validation; using fallback examples";

type NextAction = { tool: string; params: Record<string, any>; reason?: string; template?: true };
type Envelope = {
  result?: Record<string, any>;
  error?: Record<string, any> & { fieldErrors?: Array<Record<string, any>> };
  meta: Record<string, any> & {
    warnings?: Array<{ code: string; severity: string; message: string }>;
    nextActions?: NextAction[];
  };
};

let session: CatalogSession;

before(async () => {
  const ticks = [
    { name: "x", descriptor: "()V", accessFlags: 1 },
    { name: "y", descriptor: "(I)V", accessFlags: 1 }
  ];
  for (const version of VERSIONS) {
    const path = join(root, `client-${version}.jar`);
    await createJar(path, {
      ...(version === MOJ_VERSION
        ? {
            "version.json": JSON.stringify({ id: version, name: version }),
            "net/minecraft/SharedConstants.class": buildClassFile({
              internalName: "net/minecraft/SharedConstants",
              accessFlags: 0x0001
            })
          }
        : {}),
      "a/b/E.class": buildClassFile({
        internalName: "a/b/E", methods: [...ticks, { name: "b", descriptor: "()Z", accessFlags: 1 }]
      }),
      "a/b/Z.class": buildClassFile({ internalName: "a/b/Z", superInternalName: "a/b/E", methods: ticks }),
      "a/b/Furnace.class": buildClassFile({
        internalName: "a/b/Furnace", fields: [{ name: "litTimeRemaining", descriptor: "I", accessFlags: 2 }]
      }),
      "a/b/Entity.class": buildClassFile({
        internalName: "a/b/Entity", methods: [{ name: "hurt", descriptor: "()V", accessFlags: 1 }]
      }),
      "a/b/LivingEntity.class": buildClassFile({
        internalName: "a/b/LivingEntity", superInternalName: "a/b/Entity",
        methods: [{ name: "hurtServer", descriptor: "()V", accessFlags: 1 }]
      }),
      "a/b/Child.class": buildClassFile({ internalName: "a/b/Child", superInternalName: "a/b/C" }),
      "a/b/C.class": buildClassFile({
        internalName: "a/b/C",
        fields: [{ name: "d", descriptor: "I", accessFlags: 0x0002 }],
        methods: [
          { name: "m", descriptor: "()V", accessFlags: 0x0001 },
          { name: "e", descriptor: "(I)V", accessFlags: 0x0001 }
        ]
      })
    });
    clientJars.set(version, readFileSync(path));
  }
  session = await startCatalogSession(CATALOG_TOOL_SPECS);
});

after(async () => {
  await session.close();
  globalThis.fetch = originalFetch;
});

function envelopeOf(frame: SessionFrame): { envelope: Envelope; isError: boolean; text: string } {
  assert.equal(frame.error, undefined, "a tool reply is a result, not a JSON-RPC error");
  const result = frame.result as { content: Array<{ text: string }>; structuredContent: Envelope; isError?: boolean };
  return { envelope: result.structuredContent, isError: result.isError === true, text: result.content[0]!.text };
}

function specOf(name: string): CatalogToolSpec {
  const spec = VALIDATION_TOOL_SPECS.find((entry) => entry.name === name);
  assert.ok(spec, `${name} is a validation spec`);
  return spec;
}

/** The validation block a reply carries: `validation` of mixin-validate, `project` of project-validate. */
function blockOf(name: string, envelope: Envelope): Record<string, any> | undefined {
  return name === "mixin-validate" ? envelope.result?.validation : envelope.result?.project;
}

/**
 * Checks one reply: it names the catalog tool (positive control) and no 8.x
 * tool, carries no internal fallback sentence, reports declared statuses
 * only, and publishes only executable next actions for catalog tools or
 * flagged templates.
 */
function checkReply(name: string, reply: { envelope: Envelope; text: string }): void {
  assert.equal(reply.envelope.meta.tool, name);
  assert.ok(reply.text.includes(`"${name}"`), "positive control: the catalog tool name is in the reply");
  assert.doesNotMatch(reply.text, ALIAS_NAME_PATTERN, `no 8.x tool name in the ${name} reply: ${reply.text}`);
  assert.equal(reply.text.includes(FALLBACK_SENTENCE), false);
  const block = blockOf(name, reply.envelope);
  if (block !== undefined) {
    const declared = specOf(name).statuses as readonly string[];
    assert.ok(declared.includes(block.status), `${name} status ${block.status} is declared`);
    for (const item of block.items as Array<{ status: string }>) {
      assert.ok(declared.includes(item.status), `${name} item status ${item.status} is declared`);
    }
  }
  for (const action of reply.envelope.meta.nextActions ?? []) {
    assert.ok(CATALOG_TOOL_SPECS.some((spec) => spec.name === action.tool), `${action.tool} is a catalog tool`);
    if (action.template !== true) {
      assert.deepEqual(finalizeNextActions([action]), [action], `next action ${JSON.stringify(action)} validates`);
    }
  }
}

async function catalog(name: string, args: unknown) {
  const reply = envelopeOf(await session.callTool(name, args));
  checkReply(name, reply);
  return reply;
}

async function eightX(name: string, args: unknown) {
  return envelopeOf(await session.callTool(name, args));
}

test("both mixin target tools find overrides mapped only on the parent and report runtime names", async t => {
  t.mock.method(SourceService.prototype, "resolveArtifact", async () => ({
    artifactId: "client", mappingApplied: "obfuscated", version: MAPPED_VERSION,
    binaryJarPath: join(root, `client-${MAPPED_VERSION}.jar`), provenance: {}, warnings: [], qualityFlags: []
  }));
  const request = {
    target: { kind: "version", version: MAPPED_VERSION }, className: "mob.Zombie",
    kind: "method", memberName: "tick", mapping: "mojang"
  };
  const { envelope } = await catalog("mixin-verify-target", request);
  assert.equal(envelope.error, undefined, JSON.stringify(envelope.error));
  const { verdict } = envelope.result!;
  assert.equal(verdict.status, "ambiguous");
  assert.equal(verdict.memberName, "x");
  assert.deepEqual(verdict.matches.map(({ name, descriptor }: { name: string; descriptor: string }) =>
    [name, descriptor]), [["x", "()V"], ["y", "(I)V"]]);
  const retry = envelope.meta.nextActions![0].params;
  assert.equal(retry.memberName, "<memberName>");
  const selected = await catalog("mixin-verify-target", { ...retry, memberName: "y", descriptor: "(I)V" });
  assert.deepEqual(selected.envelope.result!.verdict.matches, [verdict.matches[1]]);
  const legacy = await eightX("verify-mixin-target", {
    target: { kind: "version", value: MAPPED_VERSION }, owner: request.className,
    member: { kind: "method", name: "tick" }, mapping: "mojang", autoRemap: true
  });
  assert.deepEqual(legacy.envelope.result?.matches, verdict.matches);
  const inherited = await catalog("mixin-verify-target", { ...request, memberName: "isBaby" });
  assert.equal(inherited.envelope.result!.verdict.status, "not_found");
  assert.equal(inherited.envelope.result!.verdict.memberName, "b");
  assert.match(inherited.envelope.result!.verdict.candidates[0].reason, /Inherited from "a\.b\.E"/);
});

function assertSameFailure(actual: Envelope["error"], expected: Envelope["error"], label: string): void {
  assert.ok(expected, `${label}: the 8.x tool fails`);
  for (const key of ["code", "retryClass", "issueOrigin"]) {
    assert.equal(actual?.[key], expected?.[key], `${label}: ${key}`);
  }
}

/** A value without the timings that differ between two runs. */
function withoutTimings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimings);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "elapsedMs" && key !== "durationMs")
      .map(([key, entry]) => [key, withoutTimings(entry)])
  );
}

/** The catalog item status of one 8.x per-source result. */
function expectedStatus(result: { valid: boolean; validationStatus: string }): string {
  if (result.validationStatus === "full") return "ok";
  return result.valid ? "partial" : "invalid";
}

/**
 * A mixin-validate `validation` block at `summary` holds the same per-source
 * results as the 8.x validate-mixin result: the same sources in the same
 * order, each result unchanged except for the verdict flags (reported as
 * `status`) and its warnings (reported in `meta.warnings`), a passing result
 * reduced to its class name, the same provenance, counts that agree with
 * the item statuses, and the service's issue totals beside them.
 */
function assertSameValidation(validation: Record<string, any>, legacy: Record<string, any>, label: string): void {
  const statuses: string[] = validation.items.map((item: Record<string, any>) => item.status);
  const count = (status: string) => statuses.filter((entry) => entry === status).length;
  assert.deepEqual(
    validation.counts,
    {
      total: legacy.summary.total,
      ok: count("ok"),
      partial: count("partial"),
      invalid: count("invalid"),
      blocked: 0,
      error: legacy.summary.processingErrors
    },
    `${label}: counts`
  );
  assert.deepEqual(
    validation.issueCounts,
    { errors: legacy.summary.totalValidationErrors, warnings: legacy.summary.totalValidationWarnings },
    `${label}: issueCounts`
  );
  assert.deepEqual(withoutTimings(validation.provenance), withoutTimings(legacy.provenance), `${label}: provenance`);
  assert.equal(validation.items.length, legacy.results.length, `${label}: one item per source`);
  validation.items.forEach((item: Record<string, any>, index: number) => {
    const entry = legacy.results[index];
    const { source, status, ...rest } = item;
    assert.deepEqual(source, entry.source, `${label}: source ${index}`);
    if (entry.result === undefined) {
      assert.equal(status, "error", `${label}: a failed source is an error item`);
      return;
    }
    const { valid: _valid, validationStatus: _validationStatus, warnings: _warnings, ...legacyRest } = entry.result;
    assert.equal(status, expectedStatus(entry.result), `${label}: status of ${entry.result.className}`);
    if (status === "ok") {
      assert.deepEqual(rest, {
        className: entry.result.className,
        ...(entry.result.unchecked ? { unchecked: entry.result.unchecked } : {})
      }, `${label}: a passing summary retains the class and any unchecked counts`);
      return;
    }
    assert.deepEqual(withoutTimings(rest), withoutTimings(legacyRest), `${label}: result of ${entry.result.className}`);
  });
}

// ---------------------------------------------------------------------------
// mixin-validate
// ---------------------------------------------------------------------------

test("mixin-validate matches validate-mixin for inline source, files, configs and discovery", async () => {
  const cases: Array<{ label: string; catalog: Record<string, unknown>; legacy: Record<string, unknown> }> = [
    {
      label: "source",
      catalog: { source: BAD_MIXIN, version: OBF_VERSION, mapping: "obfuscated" },
      legacy: { input: { mode: "inline", source: BAD_MIXIN }, version: OBF_VERSION, mapping: "obfuscated" }
    },
    {
      label: "source after blank lines",
      catalog: { source: `\n\n\n${BAD_MIXIN}`, version: OBF_VERSION, mapping: "obfuscated" },
      legacy: { input: { mode: "inline", source: `\n\n\n${BAD_MIXIN}` }, version: OBF_VERSION, mapping: "obfuscated" }
    },
    {
      label: "paths",
      catalog: { paths: [mixinPath(OBF, "GoodMixin"), mixinPath(OBF, "BadMixin")], version: OBF_VERSION, mapping: "obfuscated" },
      legacy: {
        input: { mode: "paths", paths: [mixinPath(OBF, "GoodMixin"), mixinPath(OBF, "BadMixin")] },
        version: OBF_VERSION,
        mapping: "obfuscated"
      }
    },
    {
      label: "configPaths",
      catalog: { configPaths: [configOf(OBF)], projectPath: OBF, version: OBF_VERSION, mapping: "obfuscated" },
      legacy: { input: { mode: "config", configPaths: [configOf(OBF)] }, projectPath: OBF, version: OBF_VERSION, mapping: "obfuscated" }
    },
    {
      label: "discover",
      catalog: { discover: true, projectPath: MOJ },
      legacy: { input: { mode: "project", path: MOJ }, version: MOJ_VERSION, mapping: "mojang" }
    }
  ];
  for (const { label, catalog: request, legacy: legacyRequest } of cases) {
    const legacy = await eightX("validate-mixin", legacyRequest);
    assert.equal(legacy.isError, false, `${label}: ${JSON.stringify(legacy.envelope.error)}`);
    const reply = await catalog("mixin-validate", request);
    assert.equal(reply.isError, false, `${label}: ${JSON.stringify(reply.envelope.error)}`);
    assertSameValidation(reply.envelope.result!.validation, legacy.envelope.result!, label);
    assert.equal(reply.envelope.result!.validation.status, "invalid", `${label}: a definite error makes the call invalid`);
    for (const warning of legacy.envelope.meta.warnings ?? []) {
      assert.ok(
        reply.envelope.meta.warnings?.some((entry) => entry.message === warning),
        `${label}: the service warning "${warning}" is kept`
      );
    }
  }

  const lines = async (label: string) =>
    (await catalog("mixin-validate", cases.find((entry) => entry.label === label)!.catalog)).envelope.result!.validation.items[0]
      .issues.map((issue: Record<string, any>) => issue.line);
  assert.deepEqual(await lines("source after blank lines"), await lines("source"), "leading blank lines are trimmed, as validate-mixin trims them");
  assert.deepEqual(await lines("source"), [10, 9], "positive control: the issues carry their source lines");

  const configs = (await catalog("mixin-validate", cases.find((entry) => entry.label === "configPaths")!.catalog)).envelope.result!.validation;
  assert.deepEqual(
    configs.items.map((item: Record<string, any>) => [item.className, item.status]),
    [["GoodMixin", "ok"], ["BadMixin", "invalid"], ["MissingMixin", "invalid"]],
    "positive control: one source per config entry, each with its status"
  );
  assert.deepEqual(
    configs.items[1].issues.map((issue: Record<string, any>) => issue.kind).sort(),
    ["field-not-found", "method-not-found"]
  );
});

test("each mixin's warning in a batch names its mixin, so the same line from two mixins stays two warnings", async () => {
  const warning = "No @Mixin annotation target found.";
  const forms: Array<[string, string, Record<string, unknown>]> = [
    ["paths", "mixin-validate", { paths: ["NoTargetMixin", "OtherNoTargetMixin"].map((name) => mixinPath(TWO_NO_TARGET, name)) }],
    ["configPaths", "mixin-validate", { configPaths: [configOf(TWO_NO_TARGET)], projectPath: TWO_NO_TARGET }],
    ["project", "project-validate", { projectPath: TWO_NO_TARGET, scope: "vanilla" }]
  ];
  for (const detail of DETAIL_LEVELS) {
    for (const [label, tool, form] of forms) {
      const { envelope } = await catalog(tool, { ...form, version: OBF_VERSION, mapping: "obfuscated", detail });
      assert.equal(envelope.error, undefined, `${label} ${detail}: ${JSON.stringify(envelope.error)}`);
      const messages = envelope.meta.warnings?.map((entry) => entry.message) ?? [];
      for (const mixin of ["NoTargetMixin", "OtherNoTargetMixin"]) {
        assert.ok(messages.includes(`${mixin}: ${warning}`), `${label} ${detail}: ${mixin}'s warning; got ${JSON.stringify(messages)}`);
      }
      assert.equal(messages.includes(warning), false, `${label} ${detail}: no warning without its mixin`);
    }
  }
});

test("a mixin's own warnings reach meta.warnings in every input form and at every detail level", async () => {
  const warning = "No @Mixin annotation target found.";
  const forms: Array<[string, string, Record<string, unknown>]> = [
    ["source", "mixin-validate", { source: NO_TARGET_MIXIN }],
    ["paths", "mixin-validate", { paths: [mixinPath(NO_TARGET, "NoTargetMixin")] }],
    ["configPaths", "mixin-validate", { configPaths: [configOf(NO_TARGET)], projectPath: NO_TARGET }],
    ["discover", "mixin-validate", { discover: true, projectPath: NO_TARGET }],
    ["project", "project-validate", { projectPath: NO_TARGET, scope: "vanilla" }]
  ];
  for (const detail of DETAIL_LEVELS) {
    for (const [label, tool, form] of forms) {
      const { envelope } = await catalog(tool, { ...form, version: OBF_VERSION, mapping: "obfuscated", detail });
      assert.equal(envelope.error, undefined, `${label} ${detail}: ${JSON.stringify(envelope.error)}`);
      // A batch names the mixin a warning belongs to; the one inline source needs no name.
      const expected = label === "source" ? warning : `NoTargetMixin: ${warning}`;
      assert.ok(
        envelope.meta.warnings?.some((entry) => entry.message === expected),
        `${label} ${detail}: the parser's warning is in meta.warnings; got ${JSON.stringify(envelope.meta.warnings?.map((entry) => entry.message))}`
      );
    }
  }
});

test("mixin-validate reads an omitted version and mapping from projectPath, and an explicit one wins", async () => {
  const read = await catalog("mixin-validate", { configPaths: [configOf(MOJ)], projectPath: MOJ });
  assert.equal(read.envelope.result!.validation.provenance.version, MOJ_VERSION);
  assert.equal(read.envelope.result!.validation.provenance.requestedMapping, "mojang");
  assert.deepEqual(
    read.envelope.meta.warnings?.filter((warning) => warning.code.endsWith("-from-project")).map((warning) => warning.message),
    [`Read Minecraft version ${MOJ_VERSION} from ${join(MOJ, "gradle.properties")}.`, "Read mapping mojang from the project's build script."]
  );

  const explicit = await catalog("mixin-validate", {
    configPaths: [configOf(MOJ)],
    projectPath: MOJ,
    version: OBF_VERSION,
    mapping: "obfuscated"
  });
  assert.equal(explicit.envelope.result!.validation.provenance.version, OBF_VERSION, "the explicit version wins");
  assert.equal(explicit.envelope.result!.validation.provenance.requestedMapping, "obfuscated", "the explicit mapping wins");
  assert.equal(
    explicit.envelope.meta.warnings?.some((warning) => warning.code.endsWith("-from-project")) ?? false,
    false,
    "nothing is read from the project when both are given"
  );
});

test("mixin-validate is blocked with a template when the project declares no version or no mapping", async () => {
  const both = await catalog("mixin-validate", { configPaths: [configOf(BARE)], projectPath: BARE });
  assert.equal(both.isError, false);
  assert.deepEqual(both.envelope.result!.validation, {
    status: "blocked",
    counts: { total: 0, ok: 0, partial: 0, invalid: 0, blocked: 0, error: 0 },
    issueCounts: { errors: 0, warnings: 0 },
    items: []
  });
  assert.deepEqual(
    both.envelope.meta.warnings?.map((warning) => [warning.code, warning.severity]),
    [["version-unresolved", "warning"], ["mapping-unresolved", "warning"]]
  );
  assert.deepEqual(both.envelope.meta.nextActions, [
    {
      tool: "mixin-validate",
      params: {
        configPaths: [configOf(BARE)],
        projectPath: BARE,
        detail: "summary",
        version: "<minecraft-version>",
        mapping: "<mapping>"
      },
      reason: "Validate with version and mapping set: replace <minecraft-version> and <mapping>.",
      template: true
    }
  ]);

  const mappingOnly = await catalog("mixin-validate", { configPaths: [configOf(BARE)], projectPath: BARE, version: OBF_VERSION });
  assert.equal(mappingOnly.envelope.result!.validation.status, "blocked");
  assert.deepEqual(mappingOnly.envelope.meta.nextActions?.map((action) => [action.params.version, action.params.mapping, action.template]), [
    [OBF_VERSION, "<mapping>", true]
  ]);
  assert.match(mappingOnly.envelope.meta.warnings![0]!.message, /No compile-time mapping declaration was detected/);

  const versionOnly = await catalog("mixin-validate", { discover: true, projectPath: NO_VERSION });
  assert.equal(versionOnly.envelope.result!.validation.status, "blocked");
  assert.deepEqual(versionOnly.envelope.meta.nextActions?.map((action) => [action.params.version, action.params.mapping, action.template]), [
    ["<minecraft-version>", undefined, true]
  ]);

  const filled = await catalog("mixin-validate", {
    ...mappingOnly.envelope.meta.nextActions![0]!.params,
    mapping: "obfuscated"
  });
  assert.equal(filled.envelope.result!.validation.status, "ok", "the template with its placeholder filled in validates");
});

const inferredMessage = (version: string) =>
  `No mapping was given and the build scripts declare none; Minecraft ${version} ships Mojang names, so mapping mojang is used.`;
const warningsOf = (envelope: Envelope, code: string) => (envelope.meta.warnings ?? []).filter((warning) => warning.code === code);

test("mixin-validate uses mojang for a 26.1+ build that declares no mapping, as if mapping mojang were given", async () => {
  const request = { configPaths: [configOf(UNDECLARED)], projectPath: UNDECLARED };
  const inferred = await catalog("mixin-validate", request);
  assert.equal(inferred.envelope.result!.validation.status, "ok");
  assert.equal(inferred.envelope.result!.validation.provenance.requestedMapping, "mojang");
  assert.deepEqual(warningsOf(inferred.envelope, "mapping-inferred"), [
    { code: "mapping-inferred", severity: "info", message: inferredMessage(MOJ_VERSION) }
  ]);
  assert.deepEqual(warningsOf(inferred.envelope, "mapping-unresolved"), []);
  assert.deepEqual(inferred.envelope.meta.nextActions ?? [], []);

  const explicit = await catalog("mixin-validate", { ...request, mapping: "mojang" });
  assert.deepEqual(withoutTimings(inferred.envelope.result), withoutTimings(explicit.envelope.result), "the same result as mapping mojang");
  assert.deepEqual(
    inferred.envelope.meta.warnings?.filter((warning) => warning.code !== "mapping-inferred"),
    explicit.envelope.meta.warnings,
    "the same warnings besides the inference"
  );

  const given = await catalog("mixin-validate", { ...request, mapping: "obfuscated" });
  assert.equal(given.envelope.result!.validation.provenance.requestedMapping, "obfuscated", "an explicit mapping is used as given");
  assert.deepEqual(warningsOf(given.envelope, "mapping-inferred"), []);

  const versionGiven = await catalog("mixin-validate", { configPaths: [configOf(BARE)], projectPath: BARE, version: MOJ_VERSION });
  assert.equal(versionGiven.envelope.result!.validation.status, "ok", "a given 26.1 version counts as the project's");
  assert.deepEqual(warningsOf(versionGiven.envelope, "mapping-inferred").map((warning) => warning.message), [inferredMessage(MOJ_VERSION)]);
});

/** Projects without a mapping declaration that must still block: what each lacks for the inference. */
const STILL_BLOCKED: ReadonlyArray<[string, string]> = [
  ["a version before 26.1", UNDECLARED_LEGACY],
  ["no version", BARE],
  ["conflicting mapping declarations", CONFLICTING],
  ["a mapping declared through a version catalog", CATALOG_MAPPINGS],
  ["a mapping added to the configuration by name", ADDED_MAPPINGS],
  ["a quoted Kotlin configuration invocation", QUOTED_MAPPINGS],
  ["no build script", NO_BUILD],
  ["a module whose gradle.properties names a version before 26.1", MIXED_VERSIONS],
  ["a module naming a version before 26.1 as `  key: value`", MIXED_VERSIONS_COLON]
];

/**
 * A project without a mapping declaration whose root gradle.properties is a
 * symbolic link to an in-tree file naming 1.21.11; undefined where links cannot be made.
 */
function linkedRootProject(): string | undefined {
  const dir = writeProject("linked-root", { mixins: ["GoodMixin"] });
  unlinkSync(join(dir, "gradle.properties"));
  writeFileSync(join(dir, "versions.properties"), "minecraft_version=1.21.11\n");
  try {
    symlinkSync(join(dir, "versions.properties"), join(dir, "gradle.properties"));
  } catch {
    return undefined;
  }
  return dir;
}

test("both validators stay blocked when a linked root gradle.properties names a version before 26.1", async (t) => {
  const projectPath = linkedRootProject();
  if (projectPath === undefined) {
    t.skip("symbolic links cannot be created here");
    return;
  }
  const mixin = await catalog("mixin-validate", { discover: true, projectPath, version: MOJ_VERSION });
  assert.equal(mixin.envelope.result!.validation.status, "blocked", "mixin-validate");
  assert.deepEqual(warningsOf(mixin.envelope, "mapping-inferred"), []);
  const project = await catalog("project-validate", { projectPath, version: MOJ_VERSION });
  assert.equal(project.envelope.result!.project.status, "blocked", "project-validate");
  assert.deepEqual(warningsOf(project.envelope, "mapping-inferred"), []);
});

test("mixin-validate stays blocked without a mapping unless the inference's every condition holds", async () => {
  for (const [label, projectPath] of STILL_BLOCKED) {
    const { envelope } = await catalog("mixin-validate", { discover: true, projectPath });
    assert.equal(envelope.result!.validation.status, "blocked", label);
    assert.deepEqual(warningsOf(envelope, "mapping-inferred"), [], `${label}: no inference`);
    assert.equal(warningsOf(envelope, "mapping-unresolved").length, 1, `${label}: the mapping is reported missing`);
  }
});

test("mixin-validate requires exactly one input form and the inputs that form needs", async () => {
  const cases: Array<{ request: Record<string, unknown>; paths: string[]; message: RegExp }> = [
    { request: { version: OBF_VERSION, mapping: "obfuscated" }, paths: ["$"], message: /exactly one of source, paths, configPaths, discover/ },
    {
      request: { source: GOOD_MIXIN, paths: [mixinPath(OBF, "GoodMixin")], version: OBF_VERSION, mapping: "obfuscated" },
      paths: ["source", "paths"],
      message: /this request has source, paths/
    },
    { request: { discover: true, version: OBF_VERSION, mapping: "obfuscated" }, paths: ["projectPath"], message: /needs projectPath/ },
    { request: { source: GOOD_MIXIN, mapping: "obfuscated" }, paths: ["version"], message: /required without projectPath/ },
    { request: { source: GOOD_MIXIN, version: OBF_VERSION }, paths: ["mapping"], message: /required without projectPath/ },
    {
      request: { source: GOOD_MIXIN, version: OBF_VERSION, mapping: "obfuscated", scope: "loader" },
      paths: ["scope"],
      message: /needs projectPath/
    },
    { request: { source: "   ", version: OBF_VERSION, mapping: "obfuscated" }, paths: ["source"], message: /blank/ }
  ];
  for (const { request, paths, message } of cases) {
    const { envelope, isError } = await catalog("mixin-validate", request);
    assert.equal(isError, true, JSON.stringify(request));
    assert.equal(envelope.error?.code, "ERR_INVALID_INPUT");
    assert.deepEqual(envelope.error?.fieldErrors?.map((entry) => entry.path), paths, JSON.stringify(request));
    for (const fieldError of envelope.error!.fieldErrors!) assert.match(fieldError.message, message);
  }
  const none = await catalog("mixin-validate", { version: OBF_VERSION, mapping: "obfuscated" });
  assert.match(none.envelope.error!.fieldErrors![0]!.message, /source, paths, configPaths, discover/, "the message names the fields");
});

test("the validation tools reject unknown keys, suggest near misses and accept their examples", async () => {
  for (const spec of VALIDATION_TOOL_SPECS) {
    for (const example of spec.examples) {
      assert.equal(spec.inputSchema.safeParse(example).success, true, `${spec.name} example ${JSON.stringify(example)}`);
    }
    const example = spec.examples[0]!;
    const unknown = await catalog(spec.name, { ...example, bogusKey: 1 });
    assert.equal(unknown.envelope.error?.code, "ERR_INVALID_INPUT");
    assert.deepEqual(unknown.envelope.error?.fieldErrors?.map((entry) => entry.path), ["bogusKey"]);
  }
  const nearMisses: Array<[string, Record<string, unknown>, string, string]> = [
    ["mixin-validate", { configPath: [configOf(MOJ)], projectPath: MOJ }, "configPath", "configPaths"],
    ["mixin-validate", { discover: true, projectPth: MOJ }, "projectPth", "projectPath"],
    ["project-validate", { projectPath: MOJ, mappings: "mojang" }, "mappings", "mapping"],
    ["project-validate", { projectPath: MOJ, discovr: ["mixins"] }, "discovr", "discover"]
  ];
  for (const [name, request, key, suggestion] of nearMisses) {
    const { envelope } = await catalog(name, request);
    assert.equal(envelope.error?.code, "ERR_INVALID_INPUT", `${name} ${key}`);
    const fieldError = envelope.error?.fieldErrors?.find((entry) => entry.path === key);
    assert.ok(fieldError, `${name}: ${key} is named`);
    assert.ok(fieldError.suggestions?.includes(suggestion), `${name}: ${key} suggests ${suggestion}`);
  }
  const misplaced = await catalog("project-validate", { projectPath: MOJ, discover: [] });
  assert.deepEqual(misplaced.envelope.error?.fieldErrors?.map((entry) => entry.path), ["discover"], "discover lists at least one kind");
});

test("every mixin-validate detail level keeps the validation block and each item's status", async () => {
  const request = { configPaths: [configOf(MOJ)], projectPath: MOJ };
  for (const detail of DETAIL_LEVELS) {
    const validation = (await catalog("mixin-validate", { ...request, detail })).envelope.result!.validation;
    assert.equal(validation.status, "invalid", detail);
    assert.deepEqual(validation.items.map((item: Record<string, any>) => item.status), ["ok", "invalid", "invalid"], detail);
    assert.ok(validation.counts, detail);
  }
  const summary = (await catalog("mixin-validate", { ...request, detail: "summary" })).envelope.result!.validation;
  const full = (await catalog("mixin-validate", { ...request, detail: "full" })).envelope.result!.validation;
  assert.equal(summary.items[1].issues[0].explanation, undefined, "summary leaves out the explanations");
  assert.equal(summary.items[1].resolvedMembers, undefined);
  assert.ok(full.items[1].resolvedMembers, "full adds each source's resolved members");
  assert.ok(full.items[1].issues[0].explanation, "full explains each issue");
  assert.ok(full.toolHealth, "full adds the mapping health");
});

test("mixin-validate standard turns the in-result suggestions into symbol-check and source-read next actions", async () => {
  const request = { configPaths: [configOf(OBF)], projectPath: OBF, version: OBF_VERSION, mapping: "obfuscated" };
  const legacy = await eightX("validate-mixin", {
    input: { mode: "config", configPaths: [configOf(OBF)] },
    projectPath: OBF,
    version: OBF_VERSION,
    mapping: "obfuscated",
    explain: true,
    reportMode: "compact"
  });
  const legacyCalls = legacy.envelope.result!.results.flatMap((entry: Record<string, any>) =>
    (entry.result?.issues ?? []).map((issue: Record<string, any>) => issue.suggestedCall?.tool).filter(Boolean)
  );
  assert.deepEqual([...new Set(legacyCalls)].sort(), ["check-symbol-exists", "get-class-source"], "positive control: 8.x issues carry suggestions");

  const { envelope, text } = await catalog("mixin-validate", { ...request, detail: "standard" });
  assert.equal(text.includes("suggestedCall"), false, "no issue keeps its suggested call");
  const actions = envelope.meta.nextActions ?? [];
  assert.deepEqual([...new Set(actions.map((action) => action.tool))].sort(), ["source-read", "symbol-check"]);
  assert.ok(actions.every((action) => action.template === undefined), "the suggestions are executable");
  assert.ok(
    actions.some(
      (action) =>
        action.tool === "symbol-check" &&
        action.params.symbols[0].kind === "class" &&
        action.params.symbols[0].className === "net.minecraft.Missing" &&
        action.params.target.version === OBF_VERSION &&
        action.params.mapping === "obfuscated"
    ),
    "the missing target class is checked in the request's version and namespace"
  );
  assert.ok(
    actions.some((action) => action.tool === "source-read" && action.params.classes[0] === "a.b.C" && action.params.mode === "metadata"),
    "the class of a missing method is outlined by the name the mixin imports"
  );
  const fieldChecks = actions.filter((action) => action.tool === "symbol-check" && action.params.symbols[0].kind === "field");
  assert.deepEqual(
    fieldChecks.map((action) => [action.params.symbols[0].className, action.params.symbols[0].memberName]),
    [["a.b.C", "nope"]],
    "the missing field is checked in the class the mixin imports"
  );
  const issues = envelope.result!.validation.items[1].issues;
  assert.ok(issues.every((issue: Record<string, unknown>) => typeof issue.explanation === "string"), "standard explains each issue");
});

test("the symbol-check offered for a missing Mojang field names the imported class and finds a field that exists", async () => {
  const named = [
    "package com.example.mixin;",
    "import org.spongepowered.asm.mixin.Mixin;",
    "import org.spongepowered.asm.mixin.Shadow;",
    "import com.mojang.NamedClass;",
    "@Mixin(NamedClass.class)",
    "public abstract class NamedMixin {",
    "  @Shadow private int namedField;",
    "  @Shadow private int namedFieldTypo;",
    "}",
    ""
  ].join("\n");
  const { envelope } = await catalog("mixin-validate", { source: named, version: MAPPED_VERSION, mapping: "mojang", detail: "standard" });
  const checks = (envelope.meta.nextActions ?? []).filter((action) => action.tool === "symbol-check");
  assert.deepEqual(
    checks.map((action) => [action.params.symbols[0].className, action.params.symbols[0].memberName]),
    [["com.mojang.NamedClass", "namedFieldTypo"]]
  );
  const existing = await catalog("symbol-check", {
    ...checks[0]!.params,
    symbols: [{ ...checks[0]!.params.symbols[0], memberName: "namedField" }]
  });
  assert.equal(existing.envelope.result!.items[0].status, "ok", "the offered call, asked about a field that exists, finds it");
});

test("mixin-validate offers no lookup for a target class its source does not qualify", async () => {
  const unqualified = [
    "package com.example.mixin;",
    "import org.spongepowered.asm.mixin.Mixin;",
    "import org.spongepowered.asm.mixin.Shadow;",
    "@Mixin(C.class)",
    "public abstract class UnqualifiedMixin {",
    "  @Shadow private int nope;",
    "}",
    ""
  ].join("\n");
  const { envelope } = await catalog("mixin-validate", { source: unqualified, version: OBF_VERSION, mapping: "obfuscated", detail: "standard" });
  const item = envelope.result!.validation.items[0];
  assert.deepEqual(item.issues.map((issue: Record<string, any>) => [issue.kind, issue.target]), [["target-not-found", "C"]]);
  assert.equal(envelope.meta.nextActions, undefined, "no lookup by the simple name C, which answers not found whatever exists");
});

test("mixin-validate reports an injector whose method it could not read as a parse issue, so the item is partial", async () => {
  const unreadable = [
    ...MIXIN_IMPORTS,
    "@Mixin(C.class)",
    "public abstract class UnreadMixin {",
    "  private static final String PREFIX = \"m\";",
    "  @Inject(method = Other.NAME, at = @At(\"HEAD\"))",
    "  private void onA() {}",
    "  @Inject(method = PREFIX + \"x\", at = @At(\"HEAD\"))",
    "  private void onB() {}",
    "}",
    ""
  ].join("\n");
  const { envelope } = await catalog("mixin-validate", { source: unreadable, version: OBF_VERSION, mapping: "obfuscated" });
  const validation = envelope.result!.validation;
  const item = validation.items[0];
  assert.equal(item.status, "partial", `an unread injector leaves the verdict open: ${JSON.stringify(item)}`);
  assert.equal(validation.status, "partial", "a batch holding it is not ok");
  assert.deepEqual(
    item.issues.map((issue: Record<string, any>) => [issue.severity, issue.annotation, issue.category, issue.confidence, issue.issueOrigin, issue.message]),
    [
      ["warning", "@Inject", "parse", "uncertain", "parser_limitation", "Line 10: @Inject could not parse method attribute (not a string literal)."],
      ["warning", "@Inject", "parse", "uncertain", "parser_limitation", "Line 12: @Inject could not parse method attribute (not a string literal)."]
    ]
  );
  assert.equal(item.summary.parseWarnings, 2);

  const config = await catalog("mixin-validate", { configPaths: [configOf(NO_METHOD)], projectPath: NO_METHOD, version: OBF_VERSION, mapping: "obfuscated" });
  assert.deepEqual(
    config.envelope.result!.validation.items.map((entry: Record<string, any>) => [entry.className, entry.status, entry.issues.map((issue: Record<string, any>) => issue.message)]),
    [["NoMethodMixin", "partial", ["Line 10: @Inject missing method attribute."]]]
  );
  assert.equal(config.envelope.result!.validation.status, "partial");
  const project = await catalog("project-validate", { projectPath: NO_METHOD, scope: "vanilla", version: OBF_VERSION, mapping: "obfuscated" });
  assert.equal(project.envelope.result!.project.status, "partial", "project-validate counts the config partial too");
});

test("mixin-validate lowers the confidence score once when a member declaration or selector could not be read", async () => {
  const scored = (body: string[], target = "C", imports: string[] = []) =>
    [...MIXIN_IMPORTS, ...imports, `@Mixin(${target}.class)`, "public abstract class ScoredMixin {", ...body, "}", ""].join("\n");
  const unreadInjector = ['  @Inject(method = ScoredMixin.NAME, at = @At("HEAD"))', "  private void onM() {}"];
  const readInjector = ['  @Inject(method = "m", at = @At("HEAD"))', "  private void onM() {}"];
  const skipped = [{ reason: "members-skipped", points: 25 }];
  const cases: Array<{ label: string; source: string; score: number; penalties: unknown[]; membersSkipped: number; parseIssues: string[] }> = [
    {
      label: "an injector whose method could not be read",
      source: scored(["  @Shadow private int d;", ...unreadInjector]),
      score: 75,
      penalties: skipped,
      membersSkipped: 0,
      parseIssues: ["@Inject"]
    },
    {
      label: "a @Shadow declaration that could not be read",
      source: scored(["  @Shadow", "  private int d", "  ;", ...readInjector]),
      score: 75,
      penalties: skipped,
      membersSkipped: 0,
      parseIssues: ["@Shadow"]
    },
    {
      label: "an unread injector beside members skipped for a target outside Minecraft",
      source: scored(["  @Shadow private int ticks;", ...unreadInjector], "Widget", ["import com.example.other.Widget;"]),
      score: 75,
      penalties: skipped,
      membersSkipped: 1,
      parseIssues: ["@Inject"]
    },
    { label: "every member read", source: GOOD_MIXIN, score: 100, penalties: [], membersSkipped: 0, parseIssues: [] },
    { label: "a parser warning that names no member", source: NO_TARGET_MIXIN, score: 100, penalties: [], membersSkipped: 0, parseIssues: [] }
  ];
  for (const testCase of cases) {
    const { envelope } = await catalog("mixin-validate", { source: testCase.source, version: OBF_VERSION, mapping: "obfuscated", detail: "full" });
    const item = envelope.result!.validation.items[0];
    assert.deepEqual(
      item.issues.filter((issue: Record<string, any>) => issue.category === "parse").map((issue: Record<string, any>) => issue.annotation),
      testCase.parseIssues,
      `${testCase.label}: ${JSON.stringify(item.issues)}`
    );
    assert.deepEqual(
      [item.confidenceScore, item.confidenceBreakdown, item.summary.membersSkipped],
      [testCase.score, { baseScore: 100, score: testCase.score, penalties: testCase.penalties }, testCase.membersSkipped],
      testCase.label
    );
  }
});

test("mixin-validate leaves a target outside Minecraft's packages unverified, offers it no lookup, and still fails a missing Minecraft class", async () => {
  const targeting = (name: string, imported: string) => [
    "package com.example.mixin;",
    "import org.spongepowered.asm.mixin.Mixin;",
    "import org.spongepowered.asm.mixin.Shadow;",
    "import org.spongepowered.asm.mixin.injection.Inject;",
    "import org.spongepowered.asm.mixin.injection.At;",
    `import ${imported};`,
    `@Mixin(value = ${name}.class, remap = false)`,
    "public abstract class TargetMixin {",
    "  @Shadow private int ticks;",
    '  @Inject(method = "tick", at = @At("HEAD"))',
    "  private void onTick() {}",
    "}",
    ""
  ].join("\n");
  for (const imported of ["com.example.client.diagnostics.ModWidget", "net.minecarft.world.ModWidget"]) {
    const { envelope } = await catalog("mixin-validate", {
      source: targeting("ModWidget", imported),
      version: OBF_VERSION,
      mapping: "obfuscated",
      detail: "standard"
    });
    const item = envelope.result!.validation.items[0];
    assert.equal(item.status, "partial", `${imported}: not invalid; ${JSON.stringify(item)}`);
    assert.deepEqual(
      item.issues.map((issue: Record<string, any>) => [issue.severity, issue.confidence, issue.issueOrigin, issue.falsePositiveRisk, issue.message]),
      [[
        "warning",
        "uncertain",
        "tool_issue",
        "high",
        `Could not find "${imported}" in the Minecraft jar. Check the import or spelling; a target outside Minecraft (another mod, a library, or this mod's own class) cannot be verified here. Member checks were skipped.`
      ]],
      imported
    );
    assert.deepEqual([item.summary.membersSkipped, item.summary.membersValidated], [2, 0], `${imported}: its members are skipped`);
    assert.equal(envelope.meta.nextActions, undefined, `${imported}: no lookup against the Minecraft artifact`);
  }

  for (const [version, mapping] of [[OBF_VERSION, "obfuscated"], [MOJ_VERSION, "mojang"]] as const) {
    const minecraft = await catalog("mixin-validate", {
      source: targeting("Gone", "net.minecraft.world.Gone"),
      version,
      mapping,
      detail: "standard"
    });
    const failed = minecraft.envelope.result!.validation.items[0];
    assert.equal(failed.status, "invalid", "a missing class in Minecraft's packages is a definite error");
    assert.deepEqual(
      failed.issues.map((issue: Record<string, any>) => [issue.severity, issue.kind, issue.message]),
      [["error", "target-not-found", 'Target class "Gone" not found in game jar.']]
    );
    assert.ok(
      minecraft.envelope.meta.nextActions?.some((action) => action.tool === "symbol-check" && action.params.symbols[0].className === "net.minecraft.world.Gone"),
      "positive control: a missing Minecraft class is offered a lookup"
    );
  }
});

test("mixin-validate reduces a passing item at summary to what names it and its status", async () => {
  const request = { configPaths: [configOf(MOJ)], projectPath: MOJ };
  const summary = (await catalog("mixin-validate", request)).envelope.result!.validation;
  const passing = summary.items[0];
  assert.deepEqual(Object.keys(passing).sort(), ["className", "source", "status", "unchecked"]);
  assert.deepEqual(passing.unchecked, { handlerParameters: 1 });
  assert.deepEqual([passing.className, passing.status, passing.source.path], ["GoodMixin", "ok", mixinPath(MOJ, "GoodMixin")]);
  for (const item of summary.items.slice(1)) {
    assert.equal(item.status, "invalid", "positive control: the failing items");
    assert.ok(item.issues.length > 0 && item.summary && item.quickSummary, `a failing item keeps its issues and summary: ${JSON.stringify(item)}`);
  }
  const standard = (await catalog("mixin-validate", { ...request, detail: "standard" })).envelope.result!.validation;
  assert.ok(standard.items[0].summary && standard.items[0].targets, "standard keeps a passing item's detail");
});

test("mixin-validate offers the explained call once at summary when an item is invalid, and nothing when all pass", async () => {
  const invalid = await catalog("mixin-validate", { configPaths: [configOf(MOJ)], projectPath: MOJ });
  assert.deepEqual(invalid.envelope.meta.nextActions, [
    {
      tool: "mixin-validate",
      params: { configPaths: [configOf(MOJ)], projectPath: MOJ, detail: "standard" },
      reason: "Explain each issue and suggest the lookups that check it."
    }
  ]);
  const passing = await catalog("mixin-validate", { configPaths: [configOf(GOOD)], projectPath: GOOD });
  assert.equal(passing.envelope.result!.validation.status, "ok");
  assert.equal(passing.envelope.meta.nextActions, undefined);
  const standard = await catalog("mixin-validate", { configPaths: [configOf(GOOD)], projectPath: GOOD, detail: "standard" });
  assert.equal(standard.envelope.meta.nextActions, undefined, "a passing call has nothing to follow up");
});

test("mixin-validate fails like validate-mixin when discovery finds no config, with the hint in catalog inputs", async () => {
  const legacy = await eightX("validate-mixin", { input: { mode: "project", path: EMPTY }, version: MOJ_VERSION, mapping: "mojang" });
  const { envelope, isError } = await catalog("mixin-validate", { discover: true, projectPath: EMPTY });
  assert.equal(isError, true);
  assertSameFailure(envelope.error, legacy.envelope.error, "no mixin config");
  assert.equal(envelope.error?.detail, legacy.envelope.error?.detail);
  assert.ok(legacy.envelope.error?.hints?.some((hint: string) => hint.includes("input.mode")), "positive control: the 8.x hint names input.mode");
  assert.deepEqual(envelope.error?.hints, [
    "Pass configPaths with the mixin config files, or point projectPath at the workspace root that contains *.mixins.json files."
  ]);
});

// ---------------------------------------------------------------------------
// mixin-validate on a stubbed validation service
// ---------------------------------------------------------------------------

const STUB_SUMMARY = {
  injections: 1,
  shadows: 0,
  accessors: 0,
  total: 1,
  membersValidated: 0,
  membersSkipped: 0,
  membersMissing: 1,
  errors: 1,
  warnings: 0,
  definiteErrors: 0,
  uncertainErrors: 1,
  resolutionErrors: 1,
  parseWarnings: 0
};

const EMPTY_COUNTS = { total: 0, valid: 0, partial: 0, invalid: 0, processingErrors: 0, totalValidationErrors: 0, totalValidationWarnings: 0 };

function stubRuntime(output: Record<string, unknown>) {
  const services = {
    validateMixin: async () => output,
    workspaceMappingService: {
      detectProjectMinecraftVersion: async () => undefined,
      inspectCompileMapping: async () => ({ detection: { resolved: false, evidence: [], warnings: [] }, undeclared: false })
    }
  } as unknown as CatalogServices;
  return {
    heavyGate: heavyToolExecutionGate,
    isHeavy: () => false,
    recordToolCall: () => {},
    sqlitePath: process.env.MCP_SQLITE_PATH!,
    services
  };
}

test("an uncertain error is partial, a failed source is an error item, and service text names no 8.x input", async () => {
  const retried = 'Retrying validate-mixin with sourcePriority="maven-first" after partial validation using "loom-first".';
  const output = {
    mode: "paths",
    results: [
      {
        source: { kind: "path", label: "/m/Uncertain.java", path: "/m/Uncertain.java" },
        result: {
          className: "Uncertain",
          targets: ["a.b.C"],
          valid: true,
          validationStatus: "invalid",
          issues: [
            {
              severity: "error",
              kind: "target-mapping-failed",
              annotation: "@Mixin",
              target: "a.b.C",
              message: 'Could not map target class "a.b.C" to obfuscated namespace; class may still exist under a different mapping.',
              confidence: "uncertain"
            }
          ],
          summary: STUB_SUMMARY,
          quickSummary:
            "0 error(s), 1 uncertain, 0 warning(s). 0 validated, 0 member(s) skipped, 1 member(s) missing. " +
            "3 target(s) deferred by stage budget — narrow mixinConfigPath or split the run.",
          warnings: [retried]
        }
      },
      {
        source: { kind: "path", label: "/m/Broken.java", path: "/m/Broken.java" },
        error: 'validate-mixin failed during stage "parse": boom',
        errorCode: "ERR_INTERNAL",
        errorDetails: { failedStage: "parse" }
      }
    ],
    summary: { total: 2, valid: 1, partial: 0, invalid: 0, processingErrors: 1, totalValidationErrors: 1, totalValidationWarnings: 0 },
    warnings: [retried, `${retried} Retry failed: offline`]
  };
  const reply = await runCatalogTool(
    mixinValidateSpec,
    { paths: ["/m/Uncertain.java", "/m/Broken.java"], version: OBF_VERSION, mapping: "mojang", detail: "full" },
    stubRuntime(output)
  );
  const envelope = reply.structuredContent as Envelope;
  const text = (reply.content as Array<{ text: string }>)[0]!.text;
  checkReply("mixin-validate", { envelope, text });
  const validation = envelope.result!.validation;
  assert.deepEqual(validation.items.map((item: Record<string, any>) => item.status), ["partial", "error"]);
  assert.equal(validation.status, "partial", "an uncertain error and a failed source make the call partial, not invalid");
  assert.equal(validation.items[0].issues[0].confidence, "uncertain", "the service's uncertainty marker stays");
  assert.equal(
    validation.items[0].quickSummary,
    "0 error(s), 1 uncertain, 0 warning(s). 0 validated, 0 member(s) skipped, 1 member(s) missing. " +
      "3 target(s) deferred by stage budget — validate fewer mixin files per call."
  );
  assert.deepEqual(validation.items[1].error, {
    code: "ERR_INTERNAL",
    detail: 'mixin-validate failed during stage "parse": boom',
    retryClass: "server",
    issueOrigin: "tool_issue"
  });
  const rewritten = 'Retried the validation with Maven mapping sources first after a partial result from "loom-first" sources.';
  assert.deepEqual(validation.items[0].warnings, [rewritten], "full keeps each source's warnings, rewritten");
  assert.deepEqual(envelope.meta.warnings?.map((warning) => warning.message), [`${rewritten} Retry failed: offline`, `Uncertain: ${rewritten}`]);
  assert.doesNotMatch(text, /sourcePriority=|mixinConfigPath/);
});

test("a project-validate mixin config lists only definite failures under errors", async () => {
  const classResult = (className: string, confidence: "uncertain" | undefined) => ({
    className,
    targets: ["a.b.C"],
    valid: confidence === "uncertain",
    validationStatus: "invalid",
    issues: [
      {
        severity: "error",
        kind: "method-not-found",
        annotation: "@Inject",
        target: "a.b.C#tick",
        message: `Method "tick" not found in target class "a.b.C".`,
        ...(confidence !== undefined ? { confidence, confidenceReason: 'Mapping fallback: requested "mojang" but applied "obfuscated".' } : {})
      }
    ],
    summary: { ...STUB_SUMMARY, definiteErrors: confidence === "uncertain" ? 0 : 1, uncertainErrors: confidence === "uncertain" ? 1 : 0 },
    warnings: []
  });
  const run = async (classes: Array<ReturnType<typeof classResult>>, detail: string) => {
    const services = {
      validateMixin: async () => ({
        mode: "config",
        results: classes.map((result) => ({ source: { kind: "config", label: result.className, path: `/m/${result.className}.java` }, result })),
        summary: { ...EMPTY_COUNTS, total: classes.length },
        warnings: []
      }),
      probeMinecraftArtifact: async () => ({ artifactId: "stub", mappingApplied: "mojang", warnings: [] }),
      workspaceMappingService: {
        detectProjectMinecraftVersion: async () => MOJ_VERSION,
        inspectCompileMapping: async () => ({ detection: { resolved: true, mappingApplied: "mojang", evidence: [], warnings: [] }, undeclared: false })
      }
    } as unknown as CatalogServices;
    const reply = await runCatalogTool(projectValidateSpec, { projectPath: GOOD, discover: ["mixins"], detail }, { ...stubRuntime({}), services });
    const envelope = reply.structuredContent as Envelope;
    checkReply("project-validate", { envelope, text: (reply.content as Array<{ text: string }>)[0]!.text });
    return envelope.result!.project.items[0] as Record<string, any>;
  };

  const uncertain = await run([classResult("Uncertain", "uncertain")], "summary");
  assert.equal(uncertain.status, "partial");
  assert.equal(uncertain.errors, undefined, "an uncertain method-not-found is not a failure");

  const both = await run([classResult("Uncertain", "uncertain"), classResult("Definite", undefined)], "summary");
  assert.equal(both.status, "invalid");
  assert.deepEqual(both.errors, ['Definite: Method "tick" not found in target class "a.b.C".'], "positive control: a definite failure is listed");

  const standard = await run([classResult("Uncertain", "uncertain"), classResult("Definite", undefined)], "standard");
  assert.deepEqual(
    standard.issues.map((issue: Record<string, any>) => [issue.className, issue.confidence]),
    [["Uncertain", "uncertain"], ["Definite", undefined]],
    "the uncertain issue stays visible in issues"
  );
});

test("mixin-validate hands its call's stage emitter to the validation service", async () => {
  const stages: string[] = [];
  const runtime = stubRuntime({});
  const services = {
    ...runtime.services,
    validateMixin: async (_input: unknown, options?: { stageEmitter?: (stage: string) => Promise<void> }) => {
      await options?.stageEmitter?.("resolve");
      return { mode: "inline", results: [], summary: { ...EMPTY_COUNTS }, warnings: [] };
    }
  } as unknown as CatalogServices;
  const reply = await runCatalogTool(
    mixinValidateSpec,
    { source: GOOD_MIXIN, version: OBF_VERSION, mapping: "obfuscated" },
    { ...runtime, services, stageEmitterFor: () => async (stage: string) => { stages.push(stage); } }
  );
  assert.equal((reply.structuredContent as Envelope).result!.validation.status, "ok");
  assert.deepEqual(stages, ["resolve"], "the supervisor sees the validation's stages, as for validate-mixin");
});

test("validate-project suggestions become project-validate and mixin-validate calls", () => {
  assert.deepEqual(
    translateServiceSuggestedCall({
      tool: "validate-project",
      params: {
        task: "project-summary",
        subject: { kind: "workspace", projectPath: "/p", discover: ["mixins"] },
        version: "<minecraft-version>",
        preferProjectVersion: true
      }
    }),
    { tool: "project-validate", params: { projectPath: "/p", discover: ["mixins"], version: "<minecraft-version>" } }
  );
  assert.deepEqual(
    translateServiceSuggestedCall({
      tool: "validate-project",
      params: { task: "mixin", subject: { kind: "mixin", input: { mode: "path", path: "/p/A.java" } }, version: "<your-mc-version>" }
    }),
    { tool: "mixin-validate", params: { paths: ["/p/A.java"], version: "<your-mc-version>", mapping: "<mapping>" } },
    "a mixin call without projectPath needs a mapping, so it gets a placeholder"
  );
  assert.deepEqual(
    translateServiceSuggestedCall({
      tool: "validate-project",
      params: { task: "mixin", subject: { kind: "mixin", input: { mode: "project", path: "/p" } }, version: "1.21.10" }
    }),
    { tool: "mixin-validate", params: { discover: true, projectPath: "/p", version: "1.21.10" } }
  );
  assert.equal(
    translateServiceSuggestedCall({
      tool: "validate-project",
      params: { task: "access-widener", subject: { kind: "access-widener", input: { mode: "path", path: "/p/a.aw" } } }
    }),
    undefined,
    "the access tasks have no catalog form here"
  );
});

test("catalogServiceText rewrites only the known service sentences", () => {
  const sentences: Array<[string, string]> = [
    [
      'Retrying validate-mixin with sourcePriority="maven-first" after partial validation using "loom-first".',
      'Retried the validation with Maven mapping sources first after a partial result from "loom-first" sources.'
    ],
    [
      "Budget exhausted before any target processed — increase budget or split mixinConfigPath.",
      "Budget exhausted before any target processed — validate fewer mixin files per call."
    ],
    [
      "Use input.mode='config' with explicit configPaths[], or point input.path at the workspace root that contains *.mixins.json files.",
      "Pass configPaths with the mixin config files, or point projectPath at the workspace root that contains *.mixins.json files."
    ],
    [
      'Nothing was validated. Access Transformer files are searched only when subject.discover includes "access-transformers".',
      'Nothing was validated. Access Transformer files are searched only when discover includes "access-transformers".'
    ],
    ["Could not infer atNamespace from the workspace.", "Could not infer the access transformer namespace from the workspace."],
    [
      "atNamespace=srg requires projectPath and scope=loader so a Forge runtime jar can be resolved.",
      'An SRG access transformer needs scope "loader" so a Forge runtime jar can be resolved.'
    ]
  ];
  for (const [service, catalogText] of sentences) {
    assert.equal(catalogServiceText(service), catalogText);
  }
  const unrelated = "Pass input.mode and sourcePriority as you like; validate-mixin stays.";
  assert.equal(catalogServiceText(unrelated), unrelated, "text that is not a known sentence is kept");
});

// ---------------------------------------------------------------------------
// project-validate
// ---------------------------------------------------------------------------

test("project-validate skips a directory it cannot read instead of failing with ERR_INTERNAL", { skip: process.getuid?.() === 0 }, async () => {
  const project = writeProject("unreadable-subdirectory", { version: OBF_VERSION, mixins: ["GoodMixin"] });
  const locked = join(project, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  try {
    const { envelope, isError } = await catalog("project-validate", { projectPath: project, mapping: "obfuscated", scope: "vanilla" });
    assert.equal(isError, false, JSON.stringify(envelope.error));
    assert.notEqual(envelope.error?.code, "ERR_INTERNAL");
    assert.deepEqual(
      envelope.result!.project.items.map((item: Record<string, any>) => [item.path, item.kind]),
      [[configOf(project), "mixin-config"]]
    );
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("project-validate matches validate-project project-summary and names each discovered file", async () => {
  const request = { projectPath: OBF, mapping: "obfuscated", scope: "vanilla" };
  const legacy = await eightX("validate-project", {
    task: "project-summary",
    subject: { kind: "workspace", projectPath: OBF },
    mapping: "obfuscated",
    scope: "vanilla",
    detail: "standard"
  });
  assert.equal(legacy.isError, false, JSON.stringify(legacy.envelope.error));
  const legacyResult = legacy.envelope.result!;
  assert.equal(legacyResult.summary.counts.invalid, 3, "positive control: two mixins and the widener are invalid");

  const { envelope } = await catalog("project-validate", { ...request, detail: "standard" });
  const project = envelope.result!.project;
  assert.equal(project.status, legacyResult.summary.status);
  assert.deepEqual(project.workspace, legacyResult.workspace, "the same files are discovered");
  assert.deepEqual(
    project.items.map((item: Record<string, any>) => [item.path, item.kind, item.status]),
    [
      [configOf(OBF), "mixin-config", "invalid"],
      [join(OBF, RESOURCES, "example.accesswidener"), "access-widener", "invalid"]
    ]
  );
  assert.deepEqual(project.counts, { total: 2, ok: 0, partial: 0, invalid: 2, error: 0, blocked: 0 });
  for (const [key, task] of Object.entries(legacyResult.tasks as Record<string, Record<string, unknown>>)) {
    assert.equal(project.tasks[key].status, task.status, `task ${key}`);
    assert.deepEqual(project.tasks[key].error, task.error, `task ${key} error`);
  }
  for (const warning of legacy.envelope.meta.warnings ?? []) {
    assert.ok(envelope.meta.warnings?.some((entry) => entry.message === warning), `the warning "${warning}" is kept`);
  }

  // Each file's outcome is the one its own validation gives.
  const perConfig = (await eightX("validate-mixin", {
    input: { mode: "config", configPaths: [configOf(OBF)] },
    projectPath: OBF,
    version: OBF_VERSION,
    mapping: "obfuscated"
  })).envelope.result!;
  const expectedErrors = perConfig.results.flatMap((entry: Record<string, any>) =>
    entry.result.issues
      .filter((issue: Record<string, any>) => issue.severity === "error" && issue.confidence !== "uncertain")
      .map((issue: Record<string, any>) => `${entry.result.className}: ${issue.message}`)
  );
  assert.deepEqual(project.items[0].errors, expectedErrors);
  assert.deepEqual(
    project.items[0].issues.map((issue: Record<string, any>) => [issue.className, issue.kind]),
    perConfig.results.flatMap((entry: Record<string, any>) =>
      entry.result.issues.map((issue: Record<string, any>) => [entry.result.className, issue.kind])
    )
  );
  assert.deepEqual(project.items[1].errors, ['line 3: Field "nope" not found in class "a.b.C".']);
  assert.equal(project.items[1].issues[0].name, "nope");
});

test("every project-validate detail level names each file and its status", async () => {
  const request = { projectPath: OBF, mapping: "obfuscated", scope: "vanilla" };
  for (const detail of DETAIL_LEVELS) {
    const project = (await catalog("project-validate", { ...request, detail })).envelope.result!.project;
    assert.equal(project.status, "invalid", detail);
    assert.deepEqual(project.items.map((item: Record<string, any>) => item.status), ["invalid", "invalid"], detail);
    assert.ok(project.items.every((item: Record<string, any>) => typeof item.path === "string" && item.errors.length > 0), detail);
    assert.equal(project.items[0].issues === undefined, detail === "summary", `${detail}: issues from standard`);
    assert.equal(project.workspace === undefined, detail === "summary", `${detail}: the file lists from standard`);
    assert.equal(project.items[0].provenance === undefined, detail !== "full", `${detail}: provenance at full`);
    assert.equal(project.tasks["workspace.detected"].evidence === undefined, detail !== "full", `${detail}: task evidence at full`);
  }
});

test("project-validate offers the standard call once at summary when a file is not ok", async () => {
  const request = { projectPath: OBF, mapping: "obfuscated", scope: "vanilla" };
  const failing = await catalog("project-validate", request);
  assert.deepEqual(failing.envelope.meta.nextActions, [
    {
      tool: "project-validate",
      params: { ...request, discover: ["mixins", "access-wideners"], detail: "standard" },
      reason: "List each file's issues."
    }
  ]);
  const passing = await catalog("project-validate", { projectPath: GOOD });
  assert.equal(passing.envelope.result!.project.status, "ok");
  assert.deepEqual(passing.envelope.result!.project.items.map((item: Record<string, any>) => item.status), ["ok"]);
  assert.equal(passing.envelope.meta.nextActions, undefined, "nothing to follow up when every file passes");
  const standard = await catalog("project-validate", { ...request, detail: "standard" });
  assert.equal(
    standard.envelope.meta.nextActions?.some((action) => action.tool === "project-validate") ?? false,
    false,
    "standard does not offer itself again"
  );
});

test("project-validate reads the version and mapping from the project, and an explicit mapping wins", async () => {
  const read = await catalog("project-validate", { projectPath: MOJ, detail: "full" });
  const project = read.envelope.result!.project;
  assert.equal(project.items[0].provenance.version, MOJ_VERSION);
  assert.equal(project.items[0].provenance.requestedMapping, "mojang");
  assert.ok(read.envelope.meta.warnings?.some((warning) => warning.message === "Read mapping mojang from the project's build script."));
  assert.ok(
    read.envelope.meta.warnings?.some((warning) => warning.message.startsWith(`version was inferred from the workspace: ${MOJ_VERSION}`)),
    "the project service's version notice is kept"
  );
  const explicit = await catalog("project-validate", { projectPath: MOJ, mapping: "obfuscated", version: MOJ_VERSION, detail: "full" });
  assert.equal(explicit.envelope.result!.project.items[0].provenance.requestedMapping, "obfuscated");
});

test("project-validate is blocked with a template when a mixin's version or mapping cannot be read", async () => {
  const both = await catalog("project-validate", { projectPath: BARE });
  const project = both.envelope.result!.project;
  assert.equal(project.status, "blocked");
  assert.deepEqual(project.items, [{ path: configOf(BARE), kind: "mixin-config", status: "blocked" }]);
  assert.deepEqual(project.counts, { total: 1, ok: 0, partial: 0, invalid: 0, error: 0, blocked: 1 });
  assert.equal(project.tasks["minecraft.artifact.resolved"].status, "skipped");
  assert.deepEqual(both.envelope.meta.nextActions, [
    {
      tool: "project-validate",
      params: {
        projectPath: BARE,
        discover: ["mixins", "access-wideners"],
        detail: "summary",
        version: "<minecraft-version>",
        mapping: "<mapping>"
      },
      reason: "Validate with version and mapping set: replace <minecraft-version> and <mapping>.",
      template: true
    }
  ]);

  const version = await catalog("project-validate", { projectPath: NO_VERSION });
  assert.equal(version.envelope.result!.project.status, "blocked", "the project service blocks without a version");
  assert.deepEqual(version.envelope.result!.project.items.map((item: Record<string, any>) => item.status), ["blocked"]);
  assert.deepEqual(version.envelope.meta.nextActions, [
    {
      tool: "project-validate",
      params: { projectPath: NO_VERSION, discover: ["mixins", "access-wideners"], detail: "summary", version: "<minecraft-version>" },
      reason: "Validate with the project's Minecraft version in place of <minecraft-version>.",
      template: true
    }
  ]);
  const legacy = await eightX("validate-project", { task: "project-summary", subject: { kind: "workspace", projectPath: NO_VERSION } });
  assert.equal(legacy.envelope.result!.summary.status, "blocked", "positive control: validate-project blocks the same way");

  const filled = await catalog("project-validate", { ...version.envelope.meta.nextActions![0]!.params, version: MOJ_VERSION });
  assert.equal(filled.envelope.result!.project.status, "ok", "the template with its placeholder filled in validates");
});

test("access-validate and project-validate show a longer field name on the failed entry", async () => {
  const projectPath = writeProject("field-extension", { version: MOJ_VERSION, mojangMappings: true, accessWidener: "invalid" });
  const path = join(projectPath, RESOURCES, "example.accesswidener");
  writeFileSync(path, "accessWidener v2 named\naccessible field a/b/Furnace litTime I\n");
  const single = await catalog("access-validate", {
    format: "access-widener", path, version: MOJ_VERSION, mapping: "mojang", scope: "vanilla"
  });
  const project = await catalog("project-validate", { projectPath, scope: "vanilla", detail: "standard" });
  assert.deepEqual(single.envelope.result!.validation.entries[0].suggestions, ["litTimeRemaining"]);
  assert.deepEqual(project.envelope.result!.project.items[0].issues[0].suggestions, ["litTimeRemaining"]);
});

test("project-validate identifies the obfuscated jar even when the build uses named mappings", async () => {
  const projectPath = writeProject("artifact-check", { version: MAPPED_VERSION, mojangMappings: true });
  for (const mapping of [undefined, "yarn", "intermediary"]) {
    const { envelope } = await catalog("project-validate", { projectPath, mapping, detail: "full" });
    const task = envelope.result!.project.tasks["minecraft.artifact.resolved"];
    assert.equal(task.status, "ok", JSON.stringify(task));
    assert.equal(task.error, undefined);
    assert.equal(task.mapping, "obfuscated");
    assert.ok(task.artifactId);
  }
  const unknown = await catalog("project-validate", { projectPath, version: "1.20.5", detail: "full" });
  assert.equal(unknown.envelope.result!.project.tasks["minecraft.artifact.resolved"].status, "error");
});

test("project-validate uses mojang for a 26.1+ build that declares no mapping, as if mapping mojang were given", async () => {
  const inferred = await catalog("project-validate", { projectPath: UNDECLARED, detail: "full" });
  const project = inferred.envelope.result!.project;
  assert.equal(project.status, "ok");
  assert.deepEqual(project.items.map((item: Record<string, any>) => [item.kind, item.status]), [["mixin-config", "ok"]]);
  assert.equal(project.items[0].provenance.requestedMapping, "mojang");
  assert.notEqual(project.tasks["minecraft.artifact.resolved"].status, "skipped", "the artifact check runs");
  assert.deepEqual(warningsOf(inferred.envelope, "mapping-inferred"), [
    { code: "mapping-inferred", severity: "info", message: inferredMessage(MOJ_VERSION) }
  ]);
  assert.deepEqual(warningsOf(inferred.envelope, "mapping-unresolved"), []);

  const explicit = await catalog("project-validate", { projectPath: UNDECLARED, mapping: "mojang", detail: "full" });
  assert.deepEqual(
    project.items.map((item: Record<string, any>) => [item.status, item.provenance]),
    explicit.envelope.result!.project.items.map((item: Record<string, any>) => [item.status, item.provenance]),
    "the same items as mapping mojang"
  );
  assert.equal(project.tasks["minecraft.artifact.resolved"].status, explicit.envelope.result!.project.tasks["minecraft.artifact.resolved"].status);

  const given = await catalog("project-validate", { projectPath: UNDECLARED, mapping: "obfuscated", detail: "full" });
  assert.equal(given.envelope.result!.project.items[0].provenance.requestedMapping, "obfuscated", "an explicit mapping is used as given");
  assert.deepEqual(warningsOf(given.envelope, "mapping-inferred"), []);
});

test("project-validate reads a named widener of a 26.1+ build that declares no mapping as Mojang names", async () => {
  const request = { projectPath: UNDECLARED_NAMED, scope: "vanilla", detail: "full" };
  const { envelope } = await catalog("project-validate", request);
  const project = envelope.result!.project;
  assert.deepEqual(project.items.map((item: Record<string, any>) => [item.kind, item.status]), [["access-widener", "ok"]]);
  assert.equal(project.items[0].provenance.requestedMapping, "mojang", "a named header takes the inferred mapping");
  assert.deepEqual(warningsOf(envelope, "namespace_fallback"), [], "no name is translated from Yarn");
  assert.notEqual(project.tasks["minecraft.artifact.resolved"].status, "skipped", "the artifact check runs");
  assert.deepEqual(warningsOf(envelope, "mapping-inferred").map((warning) => warning.message), [inferredMessage(MOJ_VERSION)]);

  const yarn = await catalog("project-validate", { ...request, mapping: "yarn" });
  assert.ok(warningsOf(yarn.envelope, "namespace_fallback").length > 0, "positive control: read as Yarn names, the widener's names are translated");
});

test("project-validate stays blocked without a mapping unless the inference's every condition holds", async () => {
  for (const [label, projectPath] of STILL_BLOCKED) {
    const { envelope } = await catalog("project-validate", { projectPath });
    assert.equal(envelope.result!.project.status, "blocked", label);
    assert.deepEqual(warningsOf(envelope, "mapping-inferred"), [], `${label}: no inference`);
    assert.equal(warningsOf(envelope, "mapping-unresolved").length, 1, `${label}: the mapping is reported missing`);
  }
});

test("project-validate reports an access transformer it cannot read as an error item in catalog terms", async () => {
  const legacy = await eightX("validate-project", {
    task: "project-summary",
    subject: { kind: "workspace", projectPath: OBF, discover: ["access-transformers"] },
    mapping: "obfuscated",
    scope: "vanilla"
  });
  assert.ok(
    legacy.envelope.meta.warnings?.includes("Could not infer atNamespace from the workspace."),
    "positive control: the 8.x warning names atNamespace"
  );
  const { envelope, text } = await catalog("project-validate", {
    projectPath: OBF,
    mapping: "obfuscated",
    scope: "vanilla",
    discover: ["access-transformers"]
  });
  const project = envelope.result!.project;
  assert.deepEqual(project.items, [
    {
      path: join(OBF, RESOURCES, "META-INF", "accesstransformer.cfg"),
      kind: "access-transformer",
      status: "error",
      errors: ["Could not infer the access transformer namespace from the workspace."]
    }
  ]);
  assert.equal(project.status, "partial", "a file that could not be validated makes the call partial");
  assert.equal(text.includes("atNamespace"), false);
});

test("an invalid access widener says why, also when no entry fails", async () => {
  for (const detail of ["summary", "standard"] as const) {
    const { envelope } = await catalog("project-validate", { projectPath: WIDENER_CASES, scope: "vanilla", detail });
    const items = Object.fromEntries(
      envelope.result!.project.items.map((item: Record<string, any>) => [item.path.split("/").at(-1), item])
    );
    assert.deepEqual(
      Object.fromEntries(Object.entries(items).map(([name, item]) => [name, [item.status, item.errors]])),
      {
        "header.accesswidener": ["invalid", ['Line 1: Unsupported accessWidener header version "v99" (expected v1 or v2).']],
        "kind.accesswidener": ["invalid", ['Line 3: Unknown access kind "bogus".']],
        "legality.accesswidener": ["invalid", ['Line 3: "extendable" does not apply to field (only class and method).']]
      },
      `${detail}: each file says why, with its line once`
    );
    if (detail === "standard") {
      assert.deepEqual(items["header.accesswidener"].issues, [
        { issue: 'Line 1: Unsupported accessWidener header version "v99" (expected v1 or v2).' }
      ]);
      assert.deepEqual(items["kind.accesswidener"].issues, [{ issue: 'Line 3: Unknown access kind "bogus".' }]);
      assert.deepEqual(
        items["legality.accesswidener"].issues.map((entry: Record<string, unknown>) => [entry.name, entry.issue]),
        [["d", 'Line 3: "extendable" does not apply to field (only class and method).']]
      );
    } else {
      assert.equal(items["kind.accesswidener"].issues, undefined, "summary leaves the issues out");
    }
  }
});

test("mixin validation reads no mixin source outside the project, behind a link out of it, or not a file", async () => {
  assert.equal(OUTSIDE_MIXINS.includes("."), false, "the fixture's absolute package needs a path without dots");
  const leaked = (text: string) => text.includes(MIXIN_SECRET) || text.includes(MIXIN_SECRET.replaceAll("-", "_"));
  const outsideEscaped = join(OUTSIDE_MIXINS, "Escaped.java");
  const outside = "it is outside the project directory";
  const refused: Array<[string, string]> = [
    [outsideEscaped, outside],
    [join(MIXIN_CONFINED, "src", "main", "java", "com", "example", "linked", "Escaped.java"), outside],
    [join(confinedMixinDir, "LinkedNotes.java"), outside],
    [join(confinedMixinDir, "Folder.java"), "it is not a regular file"],
    [join(confinedMixinDir, "Unresolvable.java"), "it does not resolve to a file inside the project directory"]
  ];
  const sentence = (path: string, reason: string) => `The mixin source "${path}" was not read because ${reason}.`;

  for (const detail of DETAIL_LEVELS) {
    const { envelope, text } = await catalog("mixin-validate", { discover: true, projectPath: MIXIN_CONFINED, detail });
    assert.equal(leaked(text), false, `${detail}: nothing of the refused files is in the reply`);
    const items = envelope.result!.validation.items as Array<Record<string, any>>;
    for (const [path, reason] of refused) {
      const matching = items.filter((item) => item.source?.path === path);
      assert.ok(matching.length > 0, `${detail}: ${path} is reported; items: ${items.map((item) => item.source?.path).join(", ")}`);
      for (const item of matching) {
        assert.equal(item.status, "error", `${detail}: ${path}`);
        assert.equal(item.error.code, "ERR_INVALID_INPUT", `${detail}: ${path}`);
        assert.equal(item.error.detail, sentence(path, reason), `${detail}: ${path}`);
      }
    }
    assert.equal(items.filter((item) => item.source?.path === outsideEscaped).length, 2, `${detail}: the absolute package and the climbing entry`);
    const control = items.find((item) => item.source?.path === join(confinedMixinDir, "GoodMixin.java"));
    assert.equal(control?.status, "ok", `${detail}: positive control: an ordinary mixin validates`);
  }

  const project = await catalog("project-validate", { projectPath: MIXIN_CONFINED, discover: ["mixins"], detail: "full" });
  assert.equal(leaked(project.text), false, "project-validate reads none of the refused files either");
  const errors = (project.envelope.result!.project.items as Array<Record<string, any>>).flatMap((item) => item.errors ?? []);
  for (const [path, reason] of refused) {
    assert.ok(errors.some((error: string) => error.includes(sentence(path, reason))), `project-validate says why for ${path}: ${JSON.stringify(errors)}`);
  }

  const legacy = await eightX("validate-mixin", { input: { mode: "project", path: MIXIN_CONFINED }, reportMode: "full", explain: true });
  assert.equal(legacy.isError, false, JSON.stringify(legacy.envelope.error));
  assert.equal(leaked(legacy.text), false, "validate-mixin reads none of the refused files either");
});

test("mixin validation without a project path reads a config's mixin source only inside the source root it is found under", async (t) => {
  assert.equal(ROOTED_OUTSIDE.includes("."), false, "the fixture's absolute package needs a path without dots");
  const outside = "it is outside the project directory";
  const sentence = (path: string, reason: string) => `The mixin source "${path}" was not read because ${reason}.`;
  const markedIn = (dir: string) => join(rootedPackageDir(join(dir, "src", "main", "java"), "com.example.mixin"), "Marked.java");
  const layouts: Array<{ label: string; config: string; path: string; reason: string; control: string }> = [
    { label: "an absolute package", config: ROOTED_CONFIGS.absolute, path: join(ROOTED_OUTSIDE, "Marked.java"), reason: outside, control: ROOTED_CONFIGS.control },
    { label: "a class entry starting with ..", config: ROOTED_CONFIGS.climb, path: join(ROOTED_OUTSIDE, "Marked.java"), reason: outside, control: ROOTED_CONFIGS.control },
    {
      // The entry's own path is refused without looking outside, so the outer file there is not found.
      label: "a nested entry under an absolute package",
      config: ROOTED_CONFIGS.absoluteNested,
      path: join(ROOTED_OUTSIDE, "Outer$Inner.java"),
      reason: outside,
      control: ROOTED_CONFIGS.control
    },
    {
      label: "a link to a file outside the root",
      config: ROOTED_CONFIGS.fileLink,
      path: join(rootedSetJava("com.example.mixin"), "Marked.java"),
      reason: outside,
      control: ROOTED_CONFIGS.insideLink
    },
    {
      label: "a nested entry whose outer file links outside the root",
      config: ROOTED_CONFIGS.outerLink,
      path: join(rootedSetJava("com.example.mixin"), "Outer.java"),
      reason: outside,
      control: ROOTED_CONFIGS.control
    },
    {
      label: "a source set's java directory linked out of the source set",
      config: ROOTED_CONFIGS.ownRootLink,
      path: markedIn(join(ROOTED, "own-root-link")),
      reason: outside,
      control: ROOTED_CONFIGS.ownRootLinkControl
    },
    {
      label: "a common source root linked out of the config's directory",
      config: ROOTED_CONFIGS.commonRootLink,
      path: markedIn(join(ROOTED, "common-root-link")),
      reason: outside,
      control: ROOTED_CONFIGS.commonRootLinkControl
    },
    {
      // The default root holds nothing, so the refusal seen while the roots are detected names the class.
      label: "a module source root linked out of the config's directory",
      config: ROOTED_CONFIGS.moduleRootLink,
      path: markedIn(join(ROOTED, "module-root-link", "common")),
      reason: outside,
      control: ROOTED_CONFIGS.moduleRootLinkControl
    },
    {
      label: "an entry found nowhere whose path is a link without a real path",
      config: ROOTED_CONFIGS.fallback,
      path: markedIn(join(ROOTED, "fallback")),
      reason: "it does not resolve to a file inside the project directory",
      control: ROOTED_CONFIGS.fallbackControl
    }
  ];

  for (const layout of layouts) {
    await t.test(layout.label, async () => {
      for (const detail of DETAIL_LEVELS) {
        const { envelope, text } = await catalog("mixin-validate", {
          configPaths: [layout.config, layout.control],
          version: OBF_VERSION,
          mapping: "obfuscated",
          detail
        });
        assert.equal(text.includes(OUTSIDE_MARKER), false, `${detail}: nothing of the outside file is in the reply`);
        assert.ok(text.includes(ROOTED_MARKER), `${detail}: positive control: the same mixin inside its root is read and quoted`);
        const items = envelope.result!.validation.items as Array<Record<string, any>>;
        assert.deepEqual(
          items.filter((item) => item.source?.configPath === layout.config).map((item) => [item.source.path, item.status, item.error?.code, item.error?.detail]),
          [[layout.path, "error", "ERR_INVALID_INPUT", sentence(layout.path, layout.reason)]],
          detail
        );
        const controls = items.filter((item) => item.source?.configPath === layout.control);
        assert.ok(
          controls.length > 0 && controls.every((item) => item.status === "invalid"),
          `${detail}: the control is validated: ${JSON.stringify(controls)}`
        );
      }
    });
  }

  await t.test("the 8.x tools that validate configs", async () => {
    const configPaths = [...new Set(layouts.flatMap((layout) => [layout.config, layout.control]))];
    const legacy = await eightX("validate-mixin", {
      input: { mode: "config", configPaths },
      version: OBF_VERSION,
      mapping: "obfuscated",
      reportMode: "full",
      explain: true
    });
    assert.equal(legacy.isError, false, JSON.stringify(legacy.envelope.error));
    assert.equal(legacy.text.includes(OUTSIDE_MARKER), false, "validate-mixin reads none of the outside files either");
    assert.ok(legacy.text.includes(ROOTED_MARKER), "positive control: validate-mixin reads the controls");
    const task = await eightX("validate-project", {
      task: "mixin",
      subject: { kind: "mixin", input: { mode: "config", configPaths } },
      version: OBF_VERSION,
      mapping: "obfuscated",
      detail: "full"
    });
    assert.equal(task.isError, false, JSON.stringify(task.envelope.error));
    assert.equal(task.text.includes(OUTSIDE_MARKER), false, "validate-project reads none of the outside files either");
    assert.ok(task.text.includes(ROOTED_MARKER), "positive control: validate-project reads the controls");
  });
});

test("mixin validation without a project path reads a class from a later source root when an earlier one only links out", async () => {
  const { envelope, text } = await catalog("mixin-validate", {
    configPaths: [ROOTED_CONFIGS.later],
    version: OBF_VERSION,
    mapping: "obfuscated"
  });
  assert.equal(text.includes(OUTSIDE_MARKER), false, "the link out of the source set is not read");
  assert.deepEqual(
    envelope.result!.validation.items.map((item: Record<string, any>) => [item.source.path, item.status]),
    [[ROOTED_LATER, "invalid"]],
    "the class inside the later root is the one validated"
  );
  assert.ok(text.includes(ROOTED_MARKER));
});

test("mixin validation without a project path still reads a config's classes under a source root the caller names", async () => {
  const { envelope, isError, text } = await eightX("validate-mixin", {
    input: { mode: "config", configPaths: [ROOTED_CONFIGS.callerRoots] },
    sourceRoots: [ROOTED_CALLER_ROOT],
    version: OBF_VERSION,
    mapping: "obfuscated",
    reportMode: "full"
  });
  assert.equal(isError, false, JSON.stringify(envelope.error));
  assert.deepEqual(
    envelope.result!.results.map((entry: Record<string, any>) => [entry.source.path, entry.error, entry.result?.valid]),
    [[join(rootedPackageDir(ROOTED_CALLER_ROOT, "com.example.mixin"), "Marked.java"), undefined, false]]
  );
  assert.ok(text.includes(ROOTED_MARKER), "the mixin under the caller's root is validated");
});

test("project-validate reads no access file outside the project, behind a link out of it, oversized or not a file", async () => {
  const link = join(confinedResources("link"), "link.accesswidener");
  const large = join(confinedResources("large"), "large.accesswidener");
  const control = join(confinedResources("control"), "control.accesswidener");
  for (const detail of DETAIL_LEVELS) {
    const { envelope, text } = await catalog("project-validate", {
      projectPath: CONFINED,
      discover: ["access-wideners", "access-transformers"],
      scope: "vanilla",
      detail
    });
    assert.equal(text.includes(SECRET), false, `${detail}: nothing of the refused files is in the reply`);
    const items = new Map(
      envelope.result!.project.items.map((item: Record<string, any>) => [`${item.kind} ${item.path}`, item])
    );
    const refused: Array<[string, RegExp]> = [
      [`access-widener ${OUTSIDE_FILE}`, /^The access widener ".+" was not read because it is outside the project directory\.$/],
      [`access-widener ${link}`, /^The access widener ".+" was not read because it is outside the project directory\.$/],
      [`access-widener ${large}`, /^The access widener ".+" was not read because it is larger than 1 MiB\.$/],
      [`access-widener ${confinedResources("directory")}`, /^The access widener ".+" was not read because it is not a regular file\.$/],
      [`access-transformer ${OUTSIDE_FILE}`, /^The access transformer ".+" was not read because it is outside the project directory\.$/]
    ];
    for (const [key, reason] of refused) {
      const item = items.get(key) as Record<string, any> | undefined;
      assert.ok(item, `${detail}: ${key} is reported as its own item; items: ${[...items.keys()].join(", ")}`);
      assert.equal(item.status, "error", `${detail}: ${key}`);
      assert.equal(item.errors.length, 1, `${detail}: ${key} says why in one sentence`);
      assert.match(item.errors[0], reason, `${detail}: ${key}`);
    }
    assert.equal((items.get(`access-widener ${control}`) as Record<string, any>)?.status, "ok", `${detail}: positive control: an ordinary widener validates`);
  }

  const legacy = await eightX("validate-project", {
    task: "project-summary",
    subject: { kind: "workspace", projectPath: CONFINED, discover: ["access-wideners", "access-transformers"] },
    scope: "vanilla",
    detail: "full"
  });
  assert.equal(legacy.isError, false, JSON.stringify(legacy.envelope.error));
  assert.equal(legacy.text.includes(SECRET), false, "validate-project reads none of the refused files either");
  assert.ok(
    legacy.envelope.meta.warnings?.includes(
      `The access widener "${OUTSIDE_FILE}" was not read because it is outside the project directory.`
    ),
    `validate-project says why: ${JSON.stringify(legacy.envelope.meta.warnings)}`
  );
});

test("project-validate marks access entries, statuses and errors as access-validate does", async () => {
  const { envelope } = await catalog("project-validate", {
    projectPath: UNMAPPED_CASES,
    mapping: "intermediary",
    scope: "vanilla",
    detail: "standard"
  });
  const project = envelope.result!.project;
  const items = Object.fromEntries(
    project.items.map((item: Record<string, any>) => [item.path.split("/").at(-1), item])
  );
  const uncertain = items["uncertain.accesswidener"];
  assert.equal(uncertain.status, "partial", "failures behind unmapped class names leave the file's verdict open");
  assert.equal(uncertain.errors, undefined);
  assert.deepEqual(
    uncertain.issues.map((entry: Record<string, any>) => [entry.line, entry.valid, entry.confidence]),
    [[2, false, "uncertain"], [3, false, "uncertain"]]
  );
  for (const entry of uncertain.issues) {
    assert.match(entry.confidenceReason, /^(Could not map class|Mapping lookup failed for class) "/);
  }

  const mixed = items["mixed.accesswidener"];
  assert.equal(mixed.status, "invalid", "positive control: a rule violation beside uncertain entries is invalid");
  assert.deepEqual(mixed.errors, [
    'Line 3: "extendable" does not apply to field (only class and method).',
    'Line 4: Unknown access kind "bogus".'
  ]);
  assert.deepEqual(
    mixed.issues.map((entry: Record<string, any>) =>
      entry.line !== undefined ? `entry on line ${entry.line}: ${entry.confidence ?? "definite"}` : entry.issue
    ),
    ["entry on line 2: uncertain", "entry on line 3: definite", 'Line 4: Unknown access kind "bogus".'],
    "the issues are the failed entries and the rejected lines, nothing else"
  );
  assert.deepEqual(project.counts, { total: 2, ok: 0, partial: 1, invalid: 1, error: 0, blocked: 0 }, "counts follow the item statuses");
  assert.equal(project.status, "invalid");
  const warnings = envelope.meta.warnings!.map((warning) => warning.message);
  assert.ok(warnings.includes('Using mapping override "intermediary" instead of header namespace "named".'), "other warnings stay in meta.warnings");
  assert.ok(warnings.some((warning) => /^(Could not map class|Mapping lookup failed for class) "net\.minecraft\.class_9999"/.test(warning)));

  for (const name of ["uncertain", "mixed"]) {
    const single = (await catalog("access-validate", {
      format: "access-widener",
      path: unmappedFile(name),
      version: OBF_VERSION,
      mapping: "intermediary",
      scope: "vanilla"
    })).envelope.result!.validation;
    const item = items[`${name}.accesswidener`];
    assert.equal(item.status, single.status, `${name}: the same status as access-validate`);
    assert.deepEqual(item.errors, single.errors, `${name}: the same errors as access-validate`);
    assert.deepEqual(
      item.issues.filter((entry: Record<string, any>) => entry.line !== undefined),
      single.entries.filter((entry: Record<string, any>) => entry.valid === false),
      `${name}: the same marked entries as access-validate`
    );
  }
});

for (const [layout, version, files] of [
  ["modern merged", MOJ_VERSION, ["26.1/minecraft-merged-mojang.jar"]],
  ["modern split", MOJ_VERSION, ["26.1/minecraft-common.jar", "26.1/minecraft-client-only.jar", "1.21.10/minecraft-merged-intermediary.jar"]],
  ["legacy split", OBF_VERSION, ["1.21.10/minecraft-common.jar", "1.21.10/minecraft-client-only.jar"]],
  ["unknown namespace", OBF_VERSION, ["1.21.10/minecraft-merged.jar"]],
  ["empty", OBF_VERSION, []],
  ["intermediary", OBF_VERSION, ["1.21.10/minecraft-merged-intermediary.jar", "1.21.10/aaa/neoforge/minecraft-merged-intermediary.jar"]]
] as const) {
  test(`project-validate and access-validate agree on widener entries for the ${layout} layout`, async () => {
    const merged = layout === "intermediary" || layout === "modern merged";
    const mapping = layout === "intermediary" ? "intermediary" : "obfuscated";
    const projectPath = writeProject(`widener-cache-${layout}`, {
      version, accessWidener: "invalid", widenerHeader: mapping === "intermediary" ? mapping : "official"
    });
    for (const file of files) {
      const jarPath = join(projectPath, ".gradle/loom-cache", file);
      if (merged && !file.includes("neoforge")) {
        mkdirSync(join(jarPath, ".."), { recursive: true });
        writeFileSync(jarPath, clientJars.get(version)!);
      } else {
        await createJar(jarPath, { "other.class": "" });
      }
    }
    const path = join(projectPath, RESOURCES, "example.accesswidener");
    const request = { projectPath, version, mapping };
    const single = await catalog("access-validate", { ...request, path, format: "access-widener" });
    const batch = await catalog("project-validate", { ...request, discover: ["access-wideners"], detail: "full" });
    assert.equal(single.isError, false, single.text);
    assert.equal(batch.isError, false, batch.text);
    const validation = single.envelope.result!.validation;
    const [item] = batch.envelope.result!.project.items;
    for (const output of [validation, item]) {
      assert.equal(output.status, "invalid");
      assert.deepEqual(output.errors, ['line 3: Field "nope" not found in class "a.b.C".']);
      assert.deepEqual(output.summary, { total: 2, valid: 1, invalid: 1 });
      assert.equal(output.approximate, undefined);
      assert.equal(output.provenance.version, version);
      assert.equal(output.provenance.requestedScope, "loader");
      assert.equal(output.provenance.appliedScope, merged ? "merged" : "vanilla");
      assert.equal(output.provenance.origin, merged ? "loom-cache" : "version-jar");
      assert.equal(output.provenance.mappingApplied, mapping);
      assert.deepEqual(output.provenance.resolutionNotes, [output.provenance.scopeFallback.reason]);
    }
    assert.deepEqual(validation.entries.map((entry: Record<string, any>) => entry.resolvedInRuntime), [true, false]);
    assert.deepEqual(item.issues, [validation.entries[1]]);
    assert.deepEqual(single.envelope.meta.warnings ?? [], []);
    assert.ok(!batch.envelope.meta.warnings?.some((warning) =>
      warning.code === "version-mismatch" || warning.message.includes(item.provenance.scopeFallback.reason)));
  });
}

for (const [file, builtFor] of [
  ["neoforge-21.10.64.jar", "1.21.10"],
  ["neoforge-21.11.64-client-extra.jar", "1.21.11"],
  ["minecraft-resources-1.21.11.jar", "1.21.11"]
]) {
  test(`project-validate and access-validate explain why ${file} cannot validate transformers`, async () => {
    const version = "1.21.11";
    const projectPath = writeProject(file, { version, accessTransformer: true });
    writeFileSync(join(projectPath, "build.gradle"), "plugins { id 'net.neoforged.moddev' version '2.0.140' }");
    const path = join(projectPath, RESOURCES, "META-INF/accesstransformer.cfg");
    writeFileSync(path, "public a.b.C d\npublic a.b.C missing\n");
    const dir = join(projectPath, "build/moddev/artifacts");
    await createJar(join(dir, file), { "assets/data": "" });
    const request = { projectPath, version, mapping: "mojang" };
    const single = () => catalog("access-validate", { ...request, path, format: "access-transformer" });
    const batch = () => catalog("project-validate", { ...request, discover: ["access-transformers"], detail: "full" });
    const failure = (await single()).envelope.error;
    const [item] = (await batch()).envelope.result!.project.items;
    assert.equal(failure?.code, "ERR_CONTEXT_UNRESOLVED");
    assert.equal(item.status, "error");
    for (const reason of [failure!.detail, item.errors[0]]) {
      assert.ok(reason.includes(file), reason);
      assert.ok(reason.includes(builtFor), reason);
      assert.match(reason, /Gradle build.*1\.21\.11/);
    }
    await createJar(join(dir, "neoforge-21.11.65.jar"), {
      "a/b/C.class": buildClassFile({
        internalName: "a/b/C",
        fields: [{ name: "d", descriptor: "I", accessFlags: 0x0002 }]
      })
    });
    const validation = (await single()).envelope.result!.validation;
    const [checked] = (await batch()).envelope.result!.project.items;
    assert.deepEqual(validation.entries.map((entry: Record<string, any>) => entry.valid), [true, false]);
    assert.deepEqual(checked.issues, [validation.entries[1]]);
    assert.deepEqual(checked.errors, validation.errors);
    assert.equal(checked.errors.length, 1);
    assert.match(checked.errors[0], /missing/);
  });
}

test("project-validate reports an error until the upgraded project has an exact transformer runtime", async () => {
  const projectPath = writeProject("upgraded-neoforge", { version: "26.2", accessTransformer: true });
  writeFileSync(join(projectPath, "build.gradle"), "plugins { id 'net.neoforged.moddev' version '2.0.140' }");
  const dir = join(projectPath, "build/moddev/artifacts");
  const classes = { "a/b/C.class": buildClassFile({ internalName: "a/b/C" }) };
  await createJar(join(dir, "neoforge-26.1.0.5.jar"), classes);
  const validate = () => catalog("project-validate", { projectPath, discover: ["access-transformers"], detail: "full" });
  const stale = (await validate()).envelope.result!.project;
  assert.equal(stale.status, "partial");
  assert.equal(stale.items[0].status, "error");
  assert.match(stale.items[0].errors[0], /neoforge-26\.1\.0\.5\.jar.*Minecraft 26\.1.*Gradle build.*26\.2/);
  const jarPath = join(dir, "neoforge-26.2.0.95.jar");
  await createJar(jarPath, classes);
  const { envelope } = await validate();
  const project = envelope.result!.project;
  assert.equal(project.status, "ok");
  const [item] = project.items;
  assert.equal(item.status, "ok");
  assert.equal(item.provenance.jarPath, jarPath);
  assert.equal(item.provenance.version, "26.2");
  assert.equal(item.approximate, undefined);
  assert.equal(item.approximationReasons, undefined);
  assert.ok(!envelope.meta.warnings?.some((warning) => warning.code === "version-mismatch"));
});

test("a mixin file that cannot be read is named as a mixin file by both tools", async () => {
  const missing = join(root, "missing", "AbsentMixin.java");
  const mixins = await catalog("mixin-validate", { paths: [missing], version: OBF_VERSION, mapping: "obfuscated" });
  const item = mixins.envelope.result!.validation.items[0];
  assert.equal(item.status, "error");
  assert.ok(item.error.detail.startsWith(`Could not read the mixin file "${missing}" (resolved to "${missing}"): ENOENT`), item.error.detail);
  assert.equal(mixins.text.includes("sourcePath"), false);
  const legacy = await eightX("validate-mixin", { input: { mode: "paths", paths: [missing] }, version: OBF_VERSION, mapping: "obfuscated" });
  assert.match(legacy.envelope.result!.results[0].error, /^Could not read sourcePath/, "positive control: the service names sourcePath");

  const project = await catalog("project-validate", { projectPath: ABSENT, mapping: "obfuscated" });
  const config = project.envelope.result!.project.items[0];
  assert.equal(config.status, "partial", "a config with a source that could not be validated is partial");
  assert.equal(config.errors.length, 1);
  assert.match(config.errors[0], /: Could not read the mixin file "/);
  assert.equal(project.text.includes("sourcePath"), false);
});

test("project-validate hands its stages to the call's stage emitter", async () => {
  const stages: string[] = [];
  const services = {
    workspaceMappingService: {
      detectProjectMinecraftVersion: async () => MOJ_VERSION,
      inspectCompileMapping: async () => ({ detection: { resolved: true, mappingApplied: "mojang", evidence: [], warnings: [] }, undeclared: false })
    },
    validateMixin: async (_input: unknown, options?: { stageEmitter?: (stage: string) => Promise<void> }) => {
      await options?.stageEmitter?.("target-lookup");
      return { mode: "config", results: [], summary: { ...EMPTY_COUNTS }, warnings: [] };
    },
    probeMinecraftArtifact: async () => ({ artifactId: "stub", mappingApplied: "mojang", warnings: [] })
  } as unknown as CatalogServices;
  const reply = await runCatalogTool(
    projectValidateSpec,
    { projectPath: GOOD },
    { ...stubRuntime({}), services, stageEmitterFor: () => async (stage: string) => { stages.push(stage); } }
  );
  assert.equal((reply.structuredContent as Envelope).result!.project.status, "ok");
  for (const stage of ["validate-project:workspace-discovery", "validate-project:mixin-validation", "target-lookup", "validate-project:task-report"]) {
    assert.ok(stages.includes(stage), `the supervisor sees ${stage}; saw ${stages.join(", ")}`);
  }
});

test("project-validate discovers an unmapped workspace once per request and sees later files", async (t) => {
  const projectPath = writeProject("discovery-reuse", {
    version: OBF_VERSION,
    accessWidener: "valid",
    accessTransformer: true
  });
  const glob = fastGlob.glob;
  let directoryReads = 0;
  t.mock.method(fastGlob, "glob", (patterns, options) => glob(patterns, {
    ...options,
    fs: {
      readdir: (path, ...args) => {
        // Build-script-only searches infer mapping independently of file discovery.
        const mappingSearch = patterns.every((pattern) => /(?:^|\/)build\.gradle(?:\.kts)?$/.test(pattern));
        if (String(path) === projectPath && !mappingSearch) directoryReads++;
        return readdir(path, ...args);
      }
    }
  }));

  for (const discover of [
    ["mixins", "access-wideners", "access-transformers"],
    ["access-wideners"],
    ["access-transformers"],
    ["mixins"]
  ]) {
    const request = { projectPath, discover, scope: "vanilla", detail: "standard" };
    directoryReads = 0;
    const mapped = await catalog("project-validate", { ...request, mapping: "obfuscated" });
    const oneDiscoveryReads = directoryReads;
    assert.ok(oneDiscoveryReads > 0, "the control performs real directory reads");
    directoryReads = 0;
    const unmapped = await catalog("project-validate", request);
    assert.deepEqual(unmapped.envelope.result!.project.workspace, mapped.envelope.result!.project.workspace,
      `${discover}: mapping detection preserves the selected discovered paths`);
    assert.deepEqual(unmapped.envelope.result!.project.items.map((item) => [item.path, item.kind, item.status]),
      mapped.envelope.result!.project.items.map((item) => [item.path, item.kind, item.status]),
      `${discover}: the same files receive the same validation outcomes`);
    assert.equal(directoryReads, oneDiscoveryReads,
      `${discover}: unresolved mapping must not double the directory scan workload`);
  }

  const addedResources = join(projectPath, "added", RESOURCES);
  mkdirSync(addedResources, { recursive: true });
  writeFileSync(join(addedResources, "fabric.mod.json"), JSON.stringify({ accessWidener: "added.accesswidener" }));
  const addedWidener = join(addedResources, "added.accesswidener");
  writeFileSync(addedWidener, "accessWidener v2 official\naccessible class a/b/C\n");
  const later = await catalog("project-validate", { projectPath, discover: ["access-wideners"], scope: "vanilla", detail: "standard" });
  assert.deepEqual(later.envelope.result!.project.workspace.accessWideners,
    [addedWidener, join(projectPath, RESOURCES, "example.accesswidener")],
    "a later request discovers files added after the first request");
});

test("project-validate validates wideners without a mapping when no mixin needs one", async () => {
  const { envelope } = await catalog("project-validate", { projectPath: WIDENER_ONLY, scope: "vanilla" });
  const project = envelope.result!.project;
  assert.equal(project.status, "ok");
  assert.deepEqual(project.items.map((item: Record<string, any>) => [item.kind, item.status]), [["access-widener", "ok"]]);
  assert.equal(project.tasks["minecraft.artifact.resolved"].status, "skipped", "no namespace is assumed for the artifact check");
  assert.ok(envelope.meta.warnings?.some((warning) => warning.code === "mapping-unresolved" && warning.severity === "info"));
});

test("project-validate reads a named widener in the project's mapping and keeps the namespace of an intermediary header", async () => {
  const fileName = (item: Record<string, any>) => item.path.split("/").at(-1);
  const { envelope } = await catalog("project-validate", { projectPath: HEADER_CASES, scope: "vanilla", detail: "standard" });
  const project = envelope.result!.project;
  const items = Object.fromEntries(project.items.map((item: Record<string, any>) => [fileName(item), item]));
  assert.ok(envelope.meta.warnings?.some((warning) => warning.code === "mapping-from-project"), "the mapping is read from the build");
  assert.equal(items["named.accesswidener"].status, "ok", "a named header is read as the project's Mojang names");

  const intermediary = items["intermediary.accesswidener"];
  assert.equal(intermediary.status, "partial", "positive control: an intermediary header keeps its own namespace");
  assert.ok(intermediary.issues.length > 0);
  for (const entry of intermediary.issues) {
    assert.match(entry.confidenceReason, /^(Could not map class "com\.mojang\.NamedClass" from intermediary |Mapping lookup failed for class "com\.mojang\.NamedClass")/);
  }

  const explicit = await catalog("project-validate", { projectPath: HEADER_CASES, mapping: "intermediary", scope: "vanilla" });
  const explicitItems = Object.fromEntries(
    explicit.envelope.result!.project.items.map((item: Record<string, any>) => [fileName(item), item])
  );
  assert.equal(explicitItems["named.accesswidener"].status, "partial", "an explicit mapping still overrides a named header");
});

test("project-validate applies a given mapping to wideners as it applies the mapping read from the build", async () => {
  const outcomes = async (request: Record<string, unknown>) => {
    const { envelope } = await catalog("project-validate", { projectPath: HEADER_CASES, scope: "vanilla", detail: "standard", ...request });
    return Object.fromEntries(
      envelope.result!.project.items.map((item: Record<string, any>) => [item.path.split("/").at(-1), [item.status, item.errors]])
    );
  };
  const read = await outcomes({});
  assert.deepEqual(read["official.accesswidener"], ["ok", undefined], "positive control: an official header is read as the jar's names");
  assert.deepEqual(read["named.accesswidener"], ["ok", undefined], "positive control: a named header is read in the build's mapping");
  assert.deepEqual(await outcomes({ mapping: "mojang" }), read, "passing the build's own mapping changes no verdict");
});

test("project-validate reports nothing to validate in catalog terms", async () => {
  const legacy = await eightX("validate-project", { task: "project-summary", subject: { kind: "workspace", projectPath: EMPTY } });
  assert.ok(
    legacy.envelope.meta.warnings?.some((warning: string) => warning.includes("subject.discover")),
    "positive control: the 8.x notice names subject.discover"
  );
  const { envelope, text } = await catalog("project-validate", { projectPath: EMPTY });
  assert.equal(envelope.result!.project.status, "ok");
  assert.deepEqual(envelope.result!.project.items, []);
  assert.ok(envelope.meta.warnings?.some((warning) => warning.message.startsWith("Nothing was validated")));
  assert.ok(text.includes('only when discover includes \\"access-transformers\\"'));
  assert.equal(text.includes("subject.discover"), false);
});

test("the validation tools read a project given as a \\\\wsl.localhost or drive path on a WSL host", { skip: process.platform === "linux" ? false : "UNC/WSL spellings only resolve on a Linux host" }, async () => {
  const distro = "validation-distro";
  const unc = `\\\\wsl.localhost\\${distro}\\${MOJ.replace(/^\//, "").replace(/\//g, "\\")}`;
  await withEnv({ WSL_DISTRO_NAME: distro }, async () => {
    const plain = (await catalog("project-validate", { projectPath: MOJ })).envelope.result!.project;
    const project = (await catalog("project-validate", { projectPath: unc })).envelope.result!.project;
    assert.equal(project.items.length, 1, `the UNC spelling ${unc} finds the mixin config`);
    assert.deepEqual(project.items, plain.items, "the same files and outcomes as the host path");

    const discovered = (await catalog("mixin-validate", { discover: true, projectPath: unc })).envelope.result!.validation;
    assert.equal(discovered.provenance.version, MOJ_VERSION, "the version is read through the normalized path");
    assert.deepEqual(discovered.items.map((item: Record<string, any>) => item.status), ["ok", "invalid", "invalid"]);

    const drive = await catalog("project-validate", { projectPath: "C:\\checks\\missing-project" });
    assert.equal(drive.envelope.result!.project.tasks["workspace.detected"].status, "missing");
    assert.match(
      drive.envelope.meta.warnings!.map((warning) => warning.message).join("\n"),
      /\/mnt\/c\/checks\/missing-project/,
      "the drive path is read as its /mnt path"
    );
  });
});

test("mixin-validate names the target's longer method alongside the inherited method's owner", async () => {
  const source = GOOD_MIXIN.replace("a.b.C;", "a.b.LivingEntity;").replace("C.class", "LivingEntity.class")
    .replace("  @Shadow private int d;", "").replace('method = "m"', 'method = "hurt"');
  const { envelope } = await catalog("mixin-validate", { version: MOJ_VERSION, mapping: "mojang", source });
  const item = envelope.result!.validation.items[0];
  assert.equal(item.status, "invalid");
  assert.match(item.issues[0].message, /must target "a\.b\.Entity".*If you meant one of its own methods, check hurtServer/);
  assert.deepEqual(item.issues[0].suggestions, ["hurtServer"]);
});

test("mixin-validate keeps the inherited method error and the declaring class from validate-mixin", async () => {
  const source = GOOD_MIXIN.replace("a.b.C;", "a.b.Child;").replace("C.class", "Child.class").replace("  @Shadow private int d;", "");
  const args = { version: OBF_VERSION, mapping: "obfuscated" };
  const reply = await catalog("mixin-validate", { ...args, source });
  const item = reply.envelope.result!.validation.items[0];
  assert.equal(item.status, "invalid");
  assert.equal(item.issues[0].kind, "method-not-found");
  assert.match(item.issues[0].message, /must target "a\.b\.C"/i);
  const legacy = await eightX("validate-mixin", { ...args, input: { mode: "inline", source } });
  assert.equal(item.issues[0].message, legacy.envelope.result!.results[0].result.issues[0].message);
});
