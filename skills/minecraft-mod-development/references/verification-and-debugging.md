# Verification and Fast Debugging

Read this reference before closing an implementation slice or when the task
matches a Mixin, access, registry, resource-codec, dependency, HUD/rendering,
cache, model, side-only, or porting failure category.

## Verification Loop

Run verification as part of the default workflow, not as an optional extra.

1. Run `./gradlew build` after structural code changes.
2. Run the loader's datagen task when datagen was added or updated, or when
   generated resources are the project's normal asset path.
   - Fabric: `./gradlew runDatagen`
   - NeoForge: run the project's configured datagen task or run configuration.
   - Architectury: run the root build and the relevant platform datagen task
     when the workspace defines one.
3. Treat resource-heavy and runtime-heavy changes as more than compile checks.
   - For worldgen, loot tables, item model definitions, biome modifiers, recipe
     serializers, registry resources, access wideners, and access transformers,
     do not mark the work as working from `build` alone.
   - Use `project-validate` for Mixins, access wideners, and access
     transformers; it does not validate resources. For resources, compare
     against at least one vanilla resource from the same Minecraft version
     (`file-read` and `registry-read` supply it), then prove resource and codec
     behavior with the lightest resource-load path available: a focused
     GameTest, configured datagen or resource validation, a platform run task,
     or `runClient`.
4. Run a client launch when the change touches rendering, menus, screens,
   entity models, HUD overlays, or runtime-only behavior and the environment
   allows it.
   - Use the project's existing `runClient` task or equivalent.
   - In Architectury workspaces, prefer the platform-specific client run task
     that exercises the changed module.
   - For HUD and projection work, capture runtime evidence when possible and
     check center, edge, behind-camera, close and far target, GUI scale, and
     bow/FOV states.
5. Run or extend automated tests when the project already has them or when the
   new logic is isolated enough to justify them.
   - Prefer existing GameTests, loader test harnesses, or integration tests for
     gameplay behavior.
   - Add focused unit tests for pure Java helpers, codecs, serializers, or data
     transforms.
6. If a command cannot run in the current environment, say so explicitly and
   still check statically with the tools and code inspection.
   - In sandboxed environments, retry Gradle with a writable
     `GRADLE_USER_HOME` before treating home-directory lock or cache failures
     as project issues.

At minimum, leave the project in a state that passes `build` or has a concrete,
localized reason why it cannot.

## Fast Debugging Order

- Mixin crash: start with `project-validate`, then `mixin-verify-target` for
  one owner/member probe, or `mixin-validate` when source or config validation
  is needed. Raise `detail` to `"standard"` or `"full"` before deciding that
  validator detail is unavailable. Confirm the owner, method name, descriptor,
  and mapping namespace before patching code.
- Access widener failure (Fabric): start with `project-validate`, then
  `access-validate` with `format: "access-widener"`, an explicit `version`,
  and `mapping`. Confirm that the header namespace matches the entry names,
  and pass the namespace the entries are written in as `mapping` (for a
  `named` header, the project's mapping, such as `mojang` or `yarn`). If
  Fabric GameTests fail before discovery because a common access widener is
  not found, treat it as test runtime wiring first: record the loader runtime,
  GameTest source set, `fabric-gametest` entrypoint and discovery path, Loom
  `mods` sourceSet grouping, and common resource visibility before changing
  feature code.
- Access transformer failure (NeoForge): start with `project-validate` with
  `discover: ["access-transformers"]`, then `access-validate` with
  `format: "access-transformer"`, an explicit `version`, and `mapping`.
  Confirm that the file's entry namespace matches what the workspace expects
  (usually `mojang` on modern NeoForge, `srg` on legacy projects).
- Registry or missing-content issue: inspect the existing registration flow,
  confirm registry IDs, then check required resource files. `registry-read`
  with `withData: true` returns the vanilla entry list for one version only;
  absence from it says nothing about a modded, dependency, or datapack entry,
  so check workspace registration code, dependency metadata, and datagen
  output for those. For exact `assets/**`, `data/**`, root-level, or
  `META-INF/**` files inside vanilla or mod artifacts, use `file-read`;
  `file-list` with `entries: "jar"` finds their paths.
- Registry loading error: treat `Failed to parse either`, `No key ...`, and
  `Unknown registry key ...` as resource codec or schema mismatches until
  proven otherwise. For worldgen JSON, compare against one same-version vanilla
  configured feature and one same-version vanilla placed feature even when the
  log names only `configured_feature`, then record which fields were
  intentionally changed before broad edits or replacement JSON examples.
- Dependency API uncertainty: use a `dependency` target on `class-find`,
  `source-read`, or `member-list` before any manual cache scan, and follow
  `references/dependency-jars.md`. Fabric API umbrella jars and other
  Jar-in-Jar shells resolve with `qualityFlags: ["shell-jar"]` and list their
  nested jars in `provenance.nestedJars` at `detail: "full"`; resolve an
  `ambiguous` item through the `artifact-resolve` calls in `meta.nextActions`
  instead of guessing.
- HUD, screen, or projection bug: read `references/rendering-hud.md` before
  changing math or render registration.
- NBT payload corruption or schema drift: follow the minecraft-nbt-editing
  skill.
- Cache or index anomalies: follow the cache diagnosis steps in
  `references/failure-handling.md` (`server-metrics`, then `cache-manage`
  `action: "verify"`, then a delete preview before any apply).
- Texture or model issue: verify resource location casing, JSON paths,
  generated assets, and item-block model linkage.
- Side-only crash: inspect client init, renderer registration, and
  `level.isClientSide()` or equivalent boundaries.
- Porting failure: start with `version-compare`, then `class-diff` for the
  affected classes, then update mappings and loader-specific APIs.

When one of these categories matches, read the matching section of
`references/task-checklists.md` and the loader reference's `Common Pitfalls`
section before broad rewrites.
