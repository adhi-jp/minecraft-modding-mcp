# Tool Routing and Reply Reading

Read this before shaping a non-trivial call or acting on a reply field. It adds
what the tool descriptions and input schemas do not say. Failures and retries
are in `references/failure-handling.md`.

## Contents

1. [Targets](#targets)
2. [Namespaces](#namespaces)
3. [Reading Replies](#reading-replies)
4. [Classes, Source, and Members](#classes-source-and-members)
5. [Search](#search)
6. [Symbols and Mappings](#symbols-and-mappings)
7. [Versions, Registries, Files, and Mod Jars](#versions-registries-files-and-mod-jars)
8. [Heavy and Long-Running Calls](#heavy-and-long-running-calls)

## Targets

| `kind` | Use it for | Notes |
| --- | --- | --- |
| `artifact` | Every read after the first resolve, on tools that take it | Reuses `result.artifact.artifactId`; ids are opaque, never built by hand. Replies report the served `version` but no `requestedVersion` or `versionApproximated`, so record those from the resolving reply. `artifact-resolve`, `mixin-verify-target`, `symbol-check`, and `symbol-map` do not take it; `class-find` takes no `mapping` with it. |
| `version` | Vanilla Minecraft | Before 26.1 without `projectPath`: Mojang names and `scope: "vanilla"` by default. With `projectPath`, an omitted `mapping` is `obfuscated`. |
| `workspace` | The project's own Minecraft artifact | Version read from `gradle.properties`; does not cover dependencies. |
| `dependency` | A loader API or library | `group`, `name`, and `dependencyVersion` or `projectPath` (version read from the project's Gradle files). |
| `jar` | A mod jar or one module jar on disk | Names are the jar's own. For the exact member signatures in a local JAR, pass its path directly to `member-list`. A source lookup on a JAR without sources can decompile the whole archive. For vanilla Minecraft source, use `version` or `artifact`. On 26.1 and later a `version` target serves the game's client jar, which also holds the client classes (such as `net.minecraft.client.Minecraft`) that Loom's `minecraft-common` jar lacks, and lacks only Fabric's injected interfaces. Before 26.1, with `mapping: "mojang"` and a scope other than `vanilla`, it may read a Loom sources jar instead; otherwise it reads the client jar. |
| `coordinate` | A Maven artifact by `group:artifact:version` | |

- `symbol-check` takes a `version` target with `version` only, or a
  `workspace` target with `projectPath` only. `symbol-map` takes a `version`
  target (optional `projectPath`; `toMapping` is then required) or a
  `workspace` target (without `toMapping`, it maps to the names the project
  compiles against). Only `project-validate`, `mixin-validate`, and
  `access-validate` take a top-level `projectPath`.
- `sourcePriority`, `gradleUserHome`, `preferProjectVersion`, and
  `strictVersion` are `artifact-resolve` inputs only: resolve with them, then
  read through the returned `artifactId`. `allowDecompile` is also a
  `source-read` and `source-export` input, and an `artifactId` does not keep
  it, so repeat `allowDecompile: false` on each call that needs it. With
  `false`, a `version` or `jar` target reads an available sources jar, including
  Loom sources, or an indexed decompilation. If neither is available the call
  fails with `ERR_SOURCE_NOT_FOUND` (a Mojang remap before 26.1 still decompiles). A `coordinate` or `dependency` target
  without a sources jar fails under `false` even when cached. A decompile
  writes only this server's cache, never the project, so read-only work does
  not need `false`.
- `scope` is `vanilla`, `merged`, or `loader`. Merged or loader indexes can
  omit client-only classes. When a `version` target with a non-vanilla scope
  read a Loom cache sources jar and misses a class, `source-read` (with
  decompilation allowed) and `member-list` offer a retry for that class with
  `scope: "vanilla"` in `meta.nextActions`; on 26.1 and later they never do.
  If an `artifact` target misses a known vanilla class, explicitly retry
  `source-read` or `member-list` with `target: { kind: "version", version,
  scope: "vanilla" }` and the class name's `mapping`.

## Namespaces

- `symbol-check`, `symbol-map`, `class-mappings`, `symbol-trace`,
  `class-diff`, `access-validate`, and `mixin-verify-target` require
  `mapping`: they assume no namespace, so send the one your names are in. A
  name sent in the wrong namespace reads as missing.
- Elsewhere an omitted `mapping` takes the artifact's namespace. Read
  `result.artifact.mappingApplied` before trusting names.
- `access-validate` requires `version` and `mapping`. `mixin-validate`
  requires both without `projectPath`. With `projectPath`, it reads omitted
  values from the project, reports inferred values with info warnings, and
  returns `validation.status: "blocked"` with a `template: true` next action
  if either value is still missing.
- On 26.1 and later, an omitted mapping can be taken as `mojang` for a
  build that declares none, with a `mapping-inferred` warning; the tool
  reference lists the conditions. When the call needs a mapping, it still
  blocks if two declarations disagree, the only mapping dependency is
  opaque (`mappings(libs.yarn)`), there is no readable
  `build.gradle(.kts)`, or any module's `gradle.properties` names an older
  or unrecognized version. `project-validate` that found only access
  wideners continues with
  `mapping-unresolved` instead.
- `project-validate` also reads omitted `version` and `mapping` from the
  project. A missing version blocks the call when discovery found any files.
  A missing mapping blocks it when discovery found mixin configs. A blocked
  reply has a `template: true` next action for the missing inputs. An `ok`
  reply with empty `project.items` means discovery found nothing to validate.
- `result.artifact.versionApproximated: true` with a `version-mismatch`
  warning means another version's sources were served: not an exact answer.
  `artifact-resolve` with `strictVersion: true` fails instead.
- On 26.1 and later, `symbol-check` and `symbol-map` items carry
  `unobfuscatedRuntime` and `runtimeValidated`; read those flags instead of
  matching warning text. `class-mappings` returns no rows there, with
  `unobfuscatedRuntime`, and offers `member-list` in `meta.nextActions`.
- A dependency, jar, or Jar-in-Jar shell miss is not evidence of obfuscated
  Minecraft names; do not retry it with another `mapping`. Dependency
  namespaces are in `references/dependency-jars.md`.

## Reading Replies

- Success is `{ result, meta }` and failure `{ error, meta }`, with
  `meta.requestId` and `meta.tool`. A server-synthesized timeout, restart, or
  queue reply carries `meta.timeout`, `meta.restart`, or `meta.queue` instead;
  match it to the call you sent.
- `status` sits where each tool puts it:
  - `result.status`: `class-find`, `source-search`, `symbol-trace`.
  - A primary block: `result.validation.status` (`mixin-validate`,
    `access-validate`), `result.project.status` (`project-validate`),
    `result.verdict.status` (`mixin-verify-target`), `result.diff.status`
    (`class-diff`), `result.comparison.status` (`version-compare`),
    `result.cache.status` (`cache-manage`).
  - `items[].status` with `counts`: `source-read`, `source-export`,
    `member-list`, `symbol-check`, `symbol-map`. A failed item fails only
    itself; read every item.
  - A tool that reports no `status` answers with the reply itself.
- `meta.warnings[]` entries are `{ code, severity, message }`; act on `code`.
- `meta.nextActions[]` entries are `{ tool, params, reason?, template? }`.
  Error replies put their recovery calls here.
- `meta.pagination.nextCursor` goes back as `cursor`; `meta.nextActions`
  usually holds the next-page call already filled in.
- `meta.truncation[]` entries are `{ field, limitedBy }`: that field was cut by
  that limit, not found empty.
- `detail` exists only on some tools, other optional blocks come from `with*`
  flags, and unknown keys are rejected. Every `detail` level keeps the primary
  result and its `status`.

## Classes, Source, and Members

For a presence check or a fully qualified name in a local binary JAR, call
`class-find` directly. Even with Java installed, a source lookup can decompile
the entire archive. This example reads class entries without starting Java.

```json
{"target":{"kind":"jar","jarPath":"/mods/a.jar"},"className":"Widget","namesOnly":true}
```

- Use `namesOnly: true` only with a `jar` target and omit `mapping`. The search
  includes readable bundled JARs in a shell. If you need the JAR's own class
  inventory, use `mod-inspect` with `withClasses: true` and read `result.mod.classes`.
- Read `result.classes[].className`. Each match has `binaryOnly: true`. For
  `ambiguous`, check the package before choosing a class. The reply has no
  `artifact`, so reuse the original `jar` target. For signatures, pass the
  chosen binary name in the `classes` array of `member-list`.
- For a source path or line number, omit `namesOnly` from the first lookup.
  Use the default lookup for a sources JAR or any other target kind.
- By default `class-find` returns binary names: a nested class is `a.b.Outer$Inner` with
  `nested: true` and `enclosingClass`, the spelling `source-read`,
  `source-export`, and `member-list` accept. `status` is `ok` for one class,
  `ambiguous` for several (even when `limit` shows one), else `not_found`.
- On an artifact whose sources omit `net.minecraft`
  (`partial-source-no-net-minecraft`), a vanilla class confirmed in the binary
  jar is `ok` with `binaryOnly: true` and a `binary-fallback` warning: it
  exists, without a source file there.
- `source-read` `mode`: `metadata` (member outline, the default without a
  window), `snippet` (a window, 200 lines unless `startLine`, `endLine`, or
  `maxLines` is set), or `full`. `startLine` and `endLine` take exactly one
  class. The outline folds the import block into one comment line and stops at
  40,000 characters unless `maxChars` is set; a cut outline offers
  `member-list`. A cut window is reported in `meta.truncation`, and
  `meta.nextActions` holds the call that continues from the next line. A
  nested class name returns its top-level class's file.
- `member-list` reads bytecode. It lists public members unless
  `access: "all"`, and pages at 150 members per class (`limit`, up to 5000): a
  cut class appears in `meta.truncation` with its next-page call in
  `meta.nextActions`. Read the shared owner from `members.ownerFqn`.
  Constructors and methods carry `jvmDescriptor` at the default
  `detail: "standard"`; fields carry it only with `withDescriptors: true`,
  which Mixin and access entries need. Annotation-type members carry
  `annotationDefault` when the bytecode has one, at `standard` and `full`;
  `detail: "summary"` drops it. An item is `partial` when names come only from
  decompiled source, and `unavailable` when bytecode could not be read.
- A missing class is a `not_found` item whose `error.didYouMean[]` entries are
  `{ className, matchReason, artifactId? }`. An `exact-simple-name` candidate
  usually means the class moved: read that name directly, after checking it.
  An entry with its own `artifactId` was found in that other artifact; query
  it there.

## Search

- `source-search` `intent`: `symbol` (declarations by simple name, the
  default), `text` (file contents, one hit per file), or `path`. `match`:
  `prefix` (the default; `text` treats it as `contains`), `contains`, `exact`
  (case-sensitive), `regex`. A fully qualified `symbol` query matches nothing
  unless `mapping` is given: declarations are indexed by simple name.
- Indexed text search (`queryMode` `auto` or `token`) picks candidate files by
  whole words; the index splits at every non-alphanumeric character, `.`, `_`,
  and `$` included, and does not split camelCase. A fragment inside a longer
  identifier (`FireTicks` in `remainingFireTicks`) finds no file. Before
  treating such a miss as absence, search the whole identifier or set
  `queryMode: "literal"`, which checks every file for the substring.
  `queryMode: "token"` with `match: "regex"` is rejected.
- Indexed searches check every candidate in scope before ranking a page.
  A scan that reaches its byte budget reports `status: "partial"` and
  `limitedBy: "scanBudget"`. Use the warning to narrow the scope and retry.
- A text hit's `matchCount` counts its matching lines; `matches[]` lists the
  first `matchesPerFile` (default 5, up to 50), and a shorter list is reported
  in `meta.truncation` as `hits[].matches`.
- A `packagePrefix` or `fileGlob` that matches no indexed path searches
  nothing. Only Java source is indexed: a resource glob gets a
  `resource_not_indexed` warning (read the file with `file-read`), and any
  other empty scope a `filter_matched_nothing` warning that points to the
  library's own `dependency` target. `*` and `?` do not cross `/`; use `**/`
  for any directory.
- A Jar-in-Jar shell indexes none of its bundled classes, so a search there
  finds only the shell's own classes and is `unavailable` without hits; use
  `class-find`, `source-read`, or `member-list` on the shell instead. To
  search Fabric API source, use a `dependency` target for one module. Fill
  `name` and `dependencyVersion` from the same pair in the umbrella's
  warning. See `references/dependency-jars.md`.

## Symbols and Mappings

- The symbol tools read mapping data, not a source artifact: they return
  `result.version` and `result.mapping`, and no `result.artifact`. A
  `workspace` target reads the version from `gradle.properties` and also the
  project's Loom tiny mappings; record the `result.version` it used.
- Item statuses: `ok`, `not_found`, `ambiguous` (with
  `ambiguityReasons[]`), `unavailable` (the mapping data cannot answer; a
  `mapping-fetch-failed` warning means its download failed and a later retry
  can work), `invalid`, `error`.
- `symbol-map` with `exact: true`, or with a `workspace` target and no
  `toMapping`, finds methods the class declares, including overrides.
  Pass the fully qualified `className`, `memberName` and full JVM
  `descriptor`. You can include classes and fields in the same call.
  Between namespaces, the server checks the client JAR only for classes
  listed in the mappings. An inherited method gives `not_found`, except on
  26.1 and later when both sides use the same names. A warning names the
  declaring class only if it is another Minecraft class.
  To include inherited methods, supply `toMapping` and omit `exact`.
- `symbol-trace` scans up to `maxVersions` (default 120, newest kept) from
  `fromVersion`, or from the oldest listed version without it. Bound the range
  you mean; a cut range is reported in `meta.truncation` on `lifecycle.range`.

## Versions, Registries, Files, and Mod Jars

- `version-compare` answers with counts at its default `detail: "summary"`;
  `meta.nextActions` offers the lowest level that adds a non-empty list.
  `result.comparison.status: "partial"` with `classes.mappingApplied:
  "obfuscated"` means the class lists do not line up the same classes.
- `class-diff` requires `mapping` as the namespace of `className` and of the
  returned members; a name in the wrong namespace reads as absent in both
  versions (`classChange: "absent_in_both"`).
- `registry-read` runs the vanilla data generator for one version and takes
  only `version`, `registry`, `withData`, and `limit`. It sees no project,
  loader, mod, dependency, or datapack, so its absence of an ID says nothing
  about modded content: check registration code and generated resources for
  that. Without `withData` it reports names and `entryCount` only; a `limit`
  cut is reported in `meta.truncation`. A tag is a data file: read
  `data/<namespace>/tags/<registry>/<name>.json` with `file-read`.
- `file-list` lists indexed Java source paths by default. With
  `entries: "jar"` it lists the files in the backing jar, without Java or
  decompilation; an artifact without a backing jar gives an empty list and a
  warning. `file-read` reads Java sources and exact `assets/**`, `data/**`,
  root, and `META-INF/**` entries from the backing jar
  (`deliveryMode: "jar-read-through"`), text capped at 512 KiB; a binary entry
  returns `contentOmittedReason` instead of content, and a miss names
  same-named entries elsewhere in the jar only in its hints.
- `mod-inspect` reads metadata without decompiling: loader, `modId`,
  entrypoints, `mixinConfigs`, `accessWidener`, `dependencies`, `nestedJars`.
  Start every mod-jar task there.
- `mod-search` has no cursor: a stop at `limit` (up to 200) is reported in
  `meta.truncation`; narrow `query` or `searchType`.
- `mod-remap` remaps only Fabric and Quilt jars. Its preview writes and
  downloads nothing and reports `outputJar` and `outputExists`; apply writes
  `outputJar`, replacing a file there, and never the input jar.
- `mixin-verify-target` translates names from `mapping` into the artifact's
  namespace (`autoRemap`, default `true`). A name it cannot translate fails
  with `ERR_NAMESPACE_MISMATCH`, never a `not_found` verdict. `ambiguous`
  (overloads) comes with a `template: true` next action that takes one of
  `verdict.matches[].descriptor`. Still check the Mixin member against the
  workspace's namespace before editing.

## Heavy and Long-Running Calls

- `symbol-trace`, `version-compare`, `class-diff`, and `registry-read` run one
  at a time behind a shared queue that holds up to 32 waiting calls; a call
  beyond that fails with `ERR_LIMIT_EXCEEDED`. Sending them in parallel saves
  no time.
- The server runs one Java process at a time (decompiler, remapper, registry
  generator): a second first-time decompile, remap, or registry generation
  waits for the first.
- `project-validate`, and `mixin-validate` with `discover: true`, run alone
  under a 120-second deadline that includes queue time. Up to 32 more wait,
  with a combined size of at most twice `MCP_MAX_FRAME_BYTES`. A call beyond
  either limit fails with `ERR_LIMIT_EXCEEDED` (`meta.queue`).
  `mixin-validate` with `source`, `paths`, or `configPaths` and
  `access-validate` have no deadline.
- Parallelize only independent read-only calls, after the profile's loader,
  version, mapping, and `projectPath` are known. Keep dependent chains
  sequential.
