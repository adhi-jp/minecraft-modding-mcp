# Dependency JAR and Source Lookup

Use this file when checking API surfaces from Architectury API, Fabric API,
NeoForge, or another mod or library dependency.

## Preferred Flow

1. Use the tools first.
   - Read a dependency class with `source-read`, `member-list`, `class-find`,
     `source-search`, `file-read`, or `file-list` and
     `target: { kind: "dependency", group, name, projectPath }`; the version is
     read from the project's Gradle files. Pass `dependencyVersion` instead of
     `projectPath` when the version is known. Otherwise use the absolute
     project root to avoid scanning an unrelated directory on the server.
   - For repeated lookups against one dependency, call `artifact-resolve` once
     and reuse the returned `artifactId` as an `artifact` target, in this task
     and in subagent prompts.
   - Copy `group` and `name` exactly from the Gradle dependency. Some libraries
     publish one artifact per loader and Minecraft version, so the name carries
     those suffixes (GeckoLib's Fabric build for 26.3 is
     `com.geckolib:geckolib-fabric-26.3`).
   - A `workspace` target is the project's Minecraft artifact and does not
     search dependencies: look up a loader or library class with its own
     `dependency` target.
   - Use `mod-inspect` for a dependency jar's metadata, `mod-search` to search
     its source, and `source-read` or `member-list` with
     `target: { kind: "jar", jarPath }` for one class.
   - For Minecraft classes a dependency API references, use `symbol-check`
     with `target: { kind: "workspace", projectPath }` and an explicit
     `mapping`; record the `result.version` it used.
2. If the tools cannot answer, inspect the Gradle dependency declarations.
   - Check root and module `build.gradle` or `build.gradle.kts`.
   - Check `gradle.properties` for version variables.
   - Confirm which module sees the dependency at compile time.
3. Locate the dependency in Gradle caches.
   - Typical path:
     `~/.gradle/caches/modules-2/files-2.1/<group>/<artifact>/<version>/`
   - Prefer `*-sources.jar` over bytecode; use the binary jar only when source
     is absent.
   - A jar found there can also be read with the tools through a `jar` target.
4. Confirm the exact class, method, or resource.
   - A `not_found` item's `error.didYouMean[]` entries are candidate hints;
     verify the chosen class before editing imports or descriptors. An entry
     that carries its own `artifactId` was found in that other artifact, so
     query it there.
   - Without the tools: `jar tf <jar>` checks whether a class or resource
     exists, and `javap -classpath <jar> -p <fqcn>` checks signatures when
     source is not available. If decompilation is required, keep it to one
     class.

## Dependency Namespaces

- A dependency jar is not remapped. A non-obfuscated `mapping` is honored
  only for a source-backed jar (`qualityFlags` includes `source-backed`).
  Otherwise the reply reports `result.artifact.mappingApplied: "obfuscated"`,
  the `dependency-mapping-unverified` flag, and a warning, and the names are
  the jar's compiled names: do not present them as remapped.
- On 26.1 and later a dependency read without `mapping` reports
  `mappingApplied: "obfuscated"` even when its names are Mojang names; pass
  `mapping: "mojang"` to have a source-backed jar reported as `mojang`.
- `context.minecraftVersion: "unknown"` on a `member-list` item at
  `detail: "full"` is expected for a dependency artifact.

## Fabric API and Other Jar-in-Jar Shells

- Fabric API publishes each module as its own artifact and bundles the
  modules as nested jars in the `fabric-api` umbrella jar. `artifact-resolve`
  reports the umbrella with `qualityFlags: ["shell-jar"]`, and lists its
  bundled jars in `provenance.nestedJars` at `detail: "full"`.
- `class-find` on the shell searches the nested `.class` inventories by simple
  or qualified name. `source-read` and `member-list` redirect when exactly one
  nested jar holds a top-level class; a `source-read` item read from a nested
  jar carries that jar's own `artifactId`.
- To inspect signatures in the umbrella, omit `mapping` and batch the class
  names in `member-list`. A successful redirect names the nested jar in
  `meta.warnings`. If you also need the published source, confirm the module
  name and version from that jar and use them as `name` and
  `dependencyVersion` on a module `dependency` target. This can avoid
  decompiling a whole nested jar. To inspect the exact bundled code, keep
  the umbrella target and omit `mapping` on `source-read`. An explicit
  `mojang` request can fail with `ERR_MAPPING_NOT_APPLIED` on a binary jar.
- A class bundled in several nested jars is an `ambiguous` item
  (`ERR_NESTED_JAR_AMBIGUOUS`) with one `artifact-resolve` call per nested jar
  in `meta.nextActions`. Pick the entry whose target and reason match the
  intended module, resolve it, and query the returned `artifactId` instead of
  guessing.
- `source-search` on a shell finds only the shell's own classes. To search
  Fabric API source, search one module through a per-module `dependency`
  target. With dependency targets enabled, an umbrella resolved by
  `dependency` or `coordinate` lists recognized modules as `name:version`
  pairs and shows other entries as jar filenames. Use a listed pair for
  `name` and `dependencyVersion`. An umbrella request with a `dependency`
  target, `projectPath`, and no `dependencyVersion` can offer a
  `template: true` call that keeps `projectPath` and asks for both values
  from the same pair.
- A per-module `dependency` target (`group: "net.fabricmc.fabric-api"`,
  `name: "<module>"`) that gives only `projectPath` resolves only when that
  module's version is found locally; an explicit `dependencyVersion` is used
  as given. Confirm the module name against the workspace's Fabric API
  version: on 26.3 the menu helpers are in `fabric-menu-api-v1`, and a guessed
  `fabric-screen-handler-api-v1`, which 26.3 does not have, fails with
  `ERR_DEPENDENCY_VERSION_UNRESOLVED`. Confirm the module before filling a
  version into the `template: true` call that error offers; otherwise use the
  umbrella or a `jar` target on the module jar in the Loom or Gradle cache.
- A shell or dependency miss is not evidence that Minecraft names are
  obfuscated.

## Architectury API Notes

- Shared code can use Architectury abstractions only when the dependency is
  visible to the shared module.
- For creative tabs, events, registry helpers, and `@ExpectPlatform`, verify the
  exact package and method names in the workspace's configured Architectury API
  version.
- Do not assume a method from an online example exists in the configured
  `architectury_api_version`.

## Fabric API Notes

- Fabric API is modular. Verify that the module providing an event or helper is
  present and declared in `fabric.mod.json` dependencies when required.
- GameTest support is tied to Fabric API test configuration and entrypoints; see
  `references/gametest.md` before changing test wiring.
- Prefer Fabric events over Mixins when an event exists for the target behavior.

## NeoForge Notes

- Current NeoForge projects commonly use Mojang names. Verify the access
  transformer namespace before writing entries.
- Constructor-injected `IEventBus` registration is the current pattern for many
  1.21.x projects, but follow the workspace if it already uses a verified
  alternate pattern.
- For FOV or rendering hooks, check the NeoForge API source and vanilla source
  together; loader hooks can wrap vanilla behavior.

## Resource Files in Dependency or Mod Jars

`file-read` reads exact entries directly from a backing jar: `assets/**`,
`data/**`, root-level files, and `META-INF/**` entries such as
`fabric.mod.json`, `META-INF/MANIFEST.MF`, `<mod>.mixins.json`, and license
files. To find a path, call `file-list` with `entries: "jar"` and a `prefix`;
by default it lists only Java source paths. Treat
`deliveryMode: "jar-read-through"` as jar-backed evidence. Read-through text is
capped at 512 KiB and reported in `meta.truncation` (`field: "content"`) when
cut; binary entries return metadata with `contentOmittedReason`, not content;
traversal-shaped paths fail with `ERR_INVALID_INPUT`. A miss names same-named
entries elsewhere in the jar only in its hints text.

## Reporting

Report dependency facts with the artifact coordinates (group, artifact,
version) and the source:

```text
Verified by MCP:
- `PayloadTypeRegistry` is in fabric-networking-api-v1 <version>
  (source-read, dependency target, artifactId <id>)

Verified by dependency source jar fallback:
- `CreativeTabRegistry` exposes <method> in Architectury API <version>
  Source: <Gradle cache path>/architectury-<version>-sources.jar
```

If only bytecode was available, say `source unavailable; signature verified with
javap`.
