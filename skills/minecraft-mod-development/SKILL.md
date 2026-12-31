---
name: minecraft-mod-development
description: Build, debug, port, and inspect Minecraft Java Edition mods for Fabric, NeoForge, and Architectury, verifying Minecraft, loader, and dependency API facts with this MCP server's catalog tools before writing code. Use for Mixins, access wideners and access transformers, mappings and remapping, registries and resources, datagen, networking, GameTest, screens and HUD rendering, mod jar inspection, dependency API lookup, version migration, runtime logs and crash reports, and any answer that depends on a Minecraft API fact. Also use as a side reference while another planning, execution, or review skill is active, and load it before writing a prompt that hands Minecraft mod work or its review to another agent, such as a subagent or Codex.
---

# Minecraft Mod Development

Turn verified Minecraft facts into working mod code. This server's catalog
tools are the source of truth for vanilla source, mappings, loader and
dependency APIs, and Mixin/access validation; the workspace is the source of
truth for the project's loader, version, and conventions.

## Scope

- Loaders: Fabric, NeoForge, and Architectury (a `common` module plus
  `fabric`/`neoforge` platform modules).
- Do not treat Quilt or legacy Forge as one of these. For them, limit help to
  verified workspace facts, logs, and migration boundaries, and say that full
  guidance is outside this skill.
- NBT payloads (level.dat, playerdata, extracted chunk data, fixtures): use the
  minecraft-nbt-editing skill.
- Under another planning, execution, or review skill: apply the Output Contract
  and Hard Rules to Minecraft facts, and leave scope, approval, and commit
  decisions to that skill.

## Output Contract

For plans, debugging explanations, reviews, and handoffs that guide later
implementation, make provenance visible before version-sensitive advice:

- **Project profile** first: workspace root (`projectPath`), loader(s),
  Minecraft version, mapping namespace, Java version, mod id, base package,
  modules, and the resolved Minecraft `artifactId` once you have one. Mark each
  missing or assumed field instead of filling it from the prompt. Template:
  [project profile](references/project-profile-template.md).
- **Verification sources**: group facts under these four labels.
  - `Verified by MCP`: a tool reply in this task; name the tool and the
    artifact or version.
  - `Verified by workspace/source jar fallback`: workspace files, a sources
    jar, `javap` output, or Gradle files.
  - `Runtime/user-observed`: game logs, crash reports, what the user saw.
  - `Unverified`: memory, online examples, or another agent's claim that no
    tool reply backs.
  Write `none yet` for an empty category when leaving it out would blur the
  boundary.
- Keep reference routing internal unless the user asks for an audit or a
  fallback changes what a fact rests on.

Delivery rules:

- Produce runnable feature slices, not generic advice. When the user asks for
  implementation, deliver code.
- Infer loader, version, mappings, mod id, package, Java version, and
  conventions from the workspace before asking. Ask only the minimum blocking
  question when the workspace is absent or contradictory; with no project, ask
  only for loader, Minecraft version, mod id, and package.
- Match the project's naming, package layout, registration helpers, and
  client/server split. Reuse existing registries, tabs, packet patterns, and
  datagen providers instead of replacing them.
- Prefer a stable loader API or event over a Mixin when the loader exposes a
  clean hook; prefer accessor or invoker Mixins when access is the only goal.
- Keep renderers, screens, key bindings, HUD code, and other client-only code
  behind the client entrypoint or a client event.
- In Architectury, keep shared logic in `common` and loader-bound code in
  `fabric` or `neoforge`. Use `@ExpectPlatform`, Architectury abstractions, or
  a plain interface split only for real platform differences, and do not add
  no-op platform edits to mirror a shared change.
- Prefer datagen for repeated JSON or more than a couple of content entries.
- Prefer explicit TODOs or placeholder assets over stalling on art or balance.
- While debugging, find the concrete failure first, then patch its cause
  narrowly.
- Respond in the user's language.

## Workflow

1. Build the project profile from `gradle.properties`, `build.gradle(.kts)`,
   `settings.gradle`, `fabric.mod.json`, `META-INF/neoforge.mods.toml`, mixin
   configs, and nearby registration classes. Note whether the project uses
   datagen and whether it is single-loader or Architectury multi-module.
2. Resolve the Minecraft artifact once with `artifact-resolve` (a `workspace`
   target, or a `version` target with `mapping`). Record the served `version`,
   `mappingApplied`, and any `versionApproximated` from that reply: a later
   read through the `artifactId` reports the served version but not the
   approximation. Reuse `result.artifact.artifactId` as
   `target: { kind: "artifact", artifactId }` on every tool that takes an
   `artifact` target, in this task and in subagent prompts. Keep a `version`
   or `workspace` target for `symbol-check` and `symbol-map`, and the original
   target for `mixin-verify-target`; neither takes an `artifact` target.
3. Read the existing code before writing new code.
4. Find the closest vanilla or dependency code that already solves the problem
   (see Task Routing) and translate it into the project's loader, module
   boundary, and namespace.
5. Before editing a Mixin, access widener, or access transformer, record the
   owner, member name, descriptor, namespace, config declaration, and side.
6. Implement the whole slice in one pass: registrations, client wiring, JSON
   resources or datagen, lang keys, loot tables, blockstates, models, tags,
   recipes, and screen wiring as the feature needs. For a near-empty template,
   add only the minimum skeleton
   ([bootstrap](references/bootstrap-from-template.md)).
7. Verify: `./gradlew build` after structural changes, the datagen task when
   providers changed, `project-validate` for Mixins and access files (its
   default `discover` is `["mixins", "access-wideners"]`, so pass a `discover`
   list that adds `"access-transformers"` on NeoForge or Forge and leaves out
   kinds the loader does not use), and a runtime path (GameTest, a run task, `runClient`) for resources, codecs,
   rendering, and other runtime-only behavior. A green build is not runtime
   proof. Details:
   [verification and debugging](references/verification-and-debugging.md).
8. Report assumptions, placeholders, follow-ups, and verification sources
   briefly.

## Task Routing

Call the one catalog tool that answers the fact, prefer a read-only one, and
add a call only when the reply leaves the implementation ambiguous. For a
shortlist on one target, send one `classes` list (`source-read`,
`member-list`) or one `symbols` list (`symbol-check`, `symbol-map`) of 1-50
entries instead of repeated single calls.

For each `source-read` batch, check every item's `status` before using or
saving `sourceText`. Only `ok` items contain it. Keep successful reads and
inspect failed items' `error` (including `didYouMean`) and `meta.nextActions`.
If an exact `class-find` lookup misses and a `source-search` template is
offered, replace `<class-name-prefix>` with a shorter simple name (such as
`GameTestBatch` for `GameTestBatchRunner`) and narrow with `packagePrefix` if
known. Verify candidates before using them. Retry only unresolved classes
with verified names, or report which classes remain missing in the artifact.

| Need | Start with | Then, only if needed |
| --- | --- | --- |
| Class present or full name needed in a local binary JAR | `class-find` with `namesOnly: true` on the `jar` target | For the JAR's own class list, use `mod-inspect` with `withClasses: true` |
| Source location on any target, or FQCN outside a local binary JAR | `class-find` | `source-search` (`intent: "symbol"`) |
| A class's code | `source-read` (outline, then a line window) | `source-search` `intent: "text"` to locate lines |
| Members, descriptors, access | `member-list` (`access: "all"` for non-public members, `withDescriptors: true` for field descriptors) | `source-read` window |
| Does a name exist in a version | `symbol-check` | `symbol-map`, `class-mappings` |
| Names in another namespace | `symbol-map` | `class-mappings` |
| When a method appeared or vanished | `symbol-trace` (bounded range) | `class-diff` |
| Porting between versions | `version-compare` | `class-diff` for the class that broke |
| Vanilla registry IDs | `registry-read` with `registry` and `withData: true` (without it, names and counts only) | a tag: `file-read` of `data/<namespace>/tags/<registry>/<name>.json` |
| Vanilla resource or data JSON | `file-read` by exact path; find it with `file-list` and `entries: "jar"` (`source-search` indexes Java source only) | on a miss, the hints name same-named entries elsewhere in the jar |
| Loader or library API | `class-find`, `source-read`, `member-list` with a `dependency` target | [dependency jars](references/dependency-jars.md) |
| Mod JAR metadata | `mod-inspect` | `mod-search`; `source-read` or `member-list` with a `jar` target; `mod-remap` preview |
| One Mixin target member | `mixin-verify-target` | `mixin-validate` |
| Workspace Mixins, wideners, transformers | `project-validate` with `discover` naming every kind the loader uses | `mixin-validate`, `access-validate` |
| Stale cache or index | `server-metrics`, then `cache-manage` `action: "verify"` (it can back up and recreate a corrupt cache database) | [failure handling](references/failure-handling.md) |
| Binary NBT (level.dat, playerdata, extracted chunk data) | the minecraft-nbt-editing skill | |

## Calling the Tools

- **Paths and replies.** Use the absolute project root for `projectPath`.
  The server resolves `.` in its own working directory. When a host returns
  a resource reply as a JSON string, parse it once before reading
  `contents[0].text`. Use an object reply directly.
- **Local binary JARs.** Even when Java is installed, prefer `namesOnly: true`
  for existence checks and full names. Call `class-find` directly with
  `target: { kind: "jar", jarPath }` and omit `mapping`. This skips decompilation.
  Skip `artifact-resolve` and reuse the JAR path for follow-ups.
  If you need a source file or line number, omit `namesOnly` on the first call.
- **Namespace exceptions.** Read the served namespace from
  `result.artifact.mappingApplied`, or an item's own `mappingApplied`, before
  trusting returned names. The first resolve of a pre-26.1 `version` target
  remaps and decompiles the client jar (about 40 seconds, then cached), which
  is not a hang. With `projectPath`, an omitted `mapping` is `obfuscated`;
  pass `mapping: "mojang"` to read Loom cache sources.
- **26.1 and later ship Mojang names.** For Minecraft classes, pass
  `mapping: "mojang"` at the top level on tools that take it. Omit it on
  `file-read` and `file-list`. For the game itself, `obfuscated`
  reads the same names there, and `requestedMapping: "obfuscated"` beside
  `mappingApplied: "mojang"` is an identity, not a fallback. Intermediary and
  Yarn names do not exist on these versions, and `class-mappings` returns no
  rows. Record the namespace in the project profile.
- **Resolve once and share the `artifactId`** (Workflow step 2): parallel
  subagents that each resolve the same version and re-read the same class
  repeat that work many times over.
- **A `workspace` target is the project's Minecraft artifact**, not its
  dependencies. `class-find` there does not find a Fabric API or library class,
  so follow `meta.nextActions` to the library's own artifact. For Fabric API,
  a `dependency` target with `projectPath` can resolve the umbrella. If a
  source read or export sets `allowDecompile: false`, use the module that
  supplies the class and its sources jar. The template needs the module's
  own name and version. A module's version is not the `fabric-api`
  umbrella's version, so omit `dependencyVersion` and pass `projectPath` to
  use the installed one.
- **Fabric API ships its modules as jars nested in the `fabric-api` umbrella
  jar.** A per-module `dependency` target (`name: "fabric-menu-api-v1"`) that
  gives only `projectPath` resolves only when that module's version is found
  locally (an explicit `dependencyVersion` is used as given); a module name
  the installed Fabric API does not have fails with
  `ERR_DEPENDENCY_VERSION_UNRESOLVED`, so confirm the module name before
  filling the version placeholder its `meta.nextActions` template offers.
  Otherwise target the umbrella (`name: "fabric-api"`): `class-find` searches
  its nested class inventories, and `source-read` and `member-list` redirect
  into the nested jar that holds the class. Omit `mapping` to read bundled
  classes in their own names. For signatures, start with `member-list`.
  For original source, prefer the owning module when known. See
  [dependency jars](references/dependency-jars.md). You can also pass the
  module jar in the Loom or Gradle cache as a `jar` target.
- **Dependency coordinates use the full artifact name.** Copy `group` and
  `name` from the Gradle dependency. Some libraries publish one artifact per
  loader and Minecraft version, such as GeckoLib's Fabric build for 26.3,
  `com.geckolib:geckolib-fabric-26.3`.
- **Search limits.** A `source-search` query with `match: "regex"` is at most
  200 characters; a longer one fails with `ERR_INVALID_INPUT` and no
  `fieldErrors`, so split a long alternation into several searches. Regex
  searches return at most 100 hits per page, and every `mod-search` query is
  at most 200 characters. A regex that runs longer than 5 seconds in one call
  fails with `ERR_INVALID_INPUT` (`reason: "regex-budget-exceeded"`): drop
  nested quantifiers such as `(\w+\s*)+` and a leading `.*`, or narrow the
  search, then retry. `fileGlob` reads exactly one `{a,b}` group as
  alternation, and only when the glob read literally matches no indexed path;
  a glob with two or more groups, a nested brace, or a group without a comma
  stays literal, so split it into separate searches or use `packagePrefix`.
- **Annotation types.** `class-find` and `source-search` index an `@interface`
  as `symbolKind: "interface"`. If a lookup still misses a type you have
  reason to expect, read it by FQCN with `source-read` or search its
  declaration with `source-search` `intent: "text"` before calling it absent.
- **Read windows instead of exporting files.** Locate code with
  `source-search` `intent: "text"`, then pass a match's
  `enclosingSymbol.startLine` and `endLine` to `source-read` as `startLine` and
  `endLine`. Raise `matchesPerFile` (up to 50) instead of searching the same
  file again. Do not `source-export` classes to grep them on disk.
- **Annotations above a declaration** fall outside `enclosingSymbol` and the
  `metadata` outline: start the window a few lines earlier, or use
  `member-list` `withAnnotations: true` for runtime-visible ones.
- **`member-list` groups members by kind.** For a successful item, filter
  `item.members.methods`, `item.members.fields` or `item.members.constructors`.
  `memberPattern` matches literal name fragments separated by `|`. Use
  `set|move` for methods, without parentheses or regex escapes.
  `javaSignature` is rebuilt from the descriptor and access flags, so type
  arguments are erased and modifiers the source omits can appear. Check
  generics and source text with `source-read`
  before writing a regex for the source.
- **Scope searches.** Narrow a regex with `packagePrefix` or `fileGlob` and make
  it specific enough that a prefix does not also match longer identifiers;
  unscoped regexes return large replies.

Namespace rules, where each tool puts `status`, paging and truncation, and
heavy-call limits: [tool routing](references/tool-routing.md).

## Hard Rules

1. **Invalid input.** On `ERR_INVALID_INPUT`, read `error.fieldErrors[]`
   (`path`, `suggestions`), correct the payload once, and retry the same tool.
   It is not a sign that the tool is unavailable; do not switch tools for it.
2. **Validators.** This rule owns the retry decision for `project-validate`,
   `mixin-validate`, and `access-validate`.
   - After a worker restart (`ERR_WORKER_RESTART`), do not call that validator
     again for the task, even when `meta.nextActions` offers the same call.
     Record it as unavailable and use
     [validator fallbacks](references/validator-fallbacks.md).
   - After `ERR_TOOL_TIMEOUT` (only `project-validate`, and `mixin-validate`
     with `discover: true`), read `meta.timeout.phase`: `queue` means the call
     never ran, `running` means the worker is being replaced. Spend the one
     retry on narrower checks that have no deadline (`mixin-validate` with
     `configPaths` or `paths`, `access-validate` per file), or go to the
     fallback. Never report validation success from a timeout.
3. **Retry budget.** Any other tool's worker restart, timeout, or transport
   failure gets one narrower retry of the same tool, then the fallback. Never
   replay an identical call whose `error.retryClass` is `permanent`, `server`,
   or `environment`. Details: [failure handling](references/failure-handling.md).
4. **Absence needs proof.** `not_found`, an empty list, or a field named in
   `meta.truncation` does not prove absence. Check the namespace, version,
   owner FQCN, descriptor, and target kind; read `meta.warnings` and
   `error.didYouMean`; follow the next page. Report "not found in <artifact,
   version, namespace>", not "does not exist".
5. **Writing tools.** `source-export` writes files at once, with no preview.
   `mod-remap` and `cache-manage` `action: "delete"` write only with
   `apply: true`; run the preview first. `artifact-index` rebuilds a cached
   index. Use none of them in read-only work, and keep them serial with calls
   that read the same artifact, jar, or cache. Reading needs no
   `allowDecompile: false` in read-only work: a decompile writes only this
   server's cache, never the project.
6. **No invention.** Do not invent mapping names, descriptors, event names,
   registration order, or registry IDs. Verify them, or mark them
   `Unverified` and offer the closest verified alternative.
7. **Fallback labels.** Facts from workspace files, jars, `javap`, or logs are
   fallback-verified, never MCP-verified.
8. **Follow-ups are suggestions.** Send a `meta.nextActions` entry only when
   the task authorizes its effect. A `mod-remap` or `cache-manage` `delete`
   preview offers the same call with `apply: true`; before sending it, check
   the preview: `outputJar` and `outputExists` for a remap (apply replaces an
   existing file there), and `deletedEntries`, `deletedBytes`, and the
   `selector` scope for a delete.

## Delegating to Subagents

When a prompt hands Minecraft work to another agent:

- Give the project profile, the Minecraft `artifactId` with its served
  version and `mappingApplied`, and every dependency `artifactId` already
  resolved, and tell the agent to load this skill.
- A subagent that cannot read MCP resources (Claude Code subagents cannot)
  never sees this skill: paste the rules it needs into the prompt instead,
  such as which target reads vanilla classes and which reads loader or
  library classes, `mapping: "mojang"` on 26.1 and later, and the search
  limits.
- When the originating task allows this server's tools, say in the prompt that
  a no-network rule does not exclude them, and name them as the way to check
  vanilla, loader, and dependency facts (Fabric API and other loader or
  library classes through a `dependency` target). They can reach the network
  themselves: resolving an artifact not yet cached downloads it, and a cached
  `-SNAPSHOT` coordinate is re-checked against its repositories. When the
  originating task does not allow that traffic, say so, and have the agent
  label such facts `Unverified`.
- Do not prescribe `javap`, `jar tf`, unzipping jars, or reading Gradle caches
  as the verification method while the tools can answer. Name a local jar only
  for a fact the tools could not answer.
- Do not pass a claim an earlier agent made from memory into the next prompt
  as a fact; mark it `Unverified` or verify it first.
- Ask for findings per fact under the four verification-source labels.
- Checklist and review context:
  [subagent contract](references/subagent-mcp-contract.md).

## Contradictions and Gaps

- If workspace files contradict the prompt, say so and resolve it from the
  checked files before coding.
- If a symbol, event, registry entry, or vanilla hook cannot be verified, say
  that it is unverified or unsupported instead of inventing it.
- If the task needs an external generator or template that is not present, say
  so instead of fabricating its output.
- If the tools cannot answer a fact (size cap, missing Java, repeated failure),
  follow [failure handling](references/failure-handling.md) and keep any fix
  narrow.

## References

Open a reference only when its condition matches; do not load the bundle.

| Reference | Open when |
| --- | --- |
| [task-checklists](references/task-checklists.md) | The task shape is known: read only its section (block/item, container, entity, Mixin/access, worldgen, HUD, projectile, GameTest, porting, mod jar). |
| [fabric](references/fabric.md) | Fabric structure, registration, Fabric API modules, entrypoints, datagen, networking, Mixins, pitfalls. |
| [neoforge](references/neoforge.md) | NeoForge DeferredRegister, event buses, capabilities, access transformers, datagen, networking, sided access. |
| [architectury](references/architectury.md) | Code placement across `common` and platform modules, `@ExpectPlatform`, multi-loader registration. |
| [bootstrap-from-template](references/bootstrap-from-template.md) | The project is still close to the loader template. |
| [verification-and-debugging](references/verification-and-debugging.md) | Closing a slice, or diagnosing a Mixin, access, registry, codec, dependency, rendering, cache, model, side-only, or porting failure. |
| [tool-routing](references/tool-routing.md) | Shaping a non-trivial call, reading `status`, paging, truncation, owner-strict mappings, search misses, or heavy-call limits. |
| [failure-handling](references/failure-handling.md) | A tool failed, timed out, refused, or returned stale-looking data, or a fact needs a local fallback. |
| [validator-fallbacks](references/validator-fallbacks.md) | A validator restarted, timed out, or refused for runtime-jar context. |
| [dependency-jars](references/dependency-jars.md) | Checking an Architectury API, Fabric API, NeoForge, or library API surface. |
| [gametest](references/gametest.md) | Adding, debugging, or reviewing GameTests or a runtime test harness. |
| [rendering-hud](references/rendering-hud.md) | HUD overlays, screens, world-to-screen projection, GUI scale, FOV, client rendering. |
| [project-profile-template](references/project-profile-template.md) | A durable profile would save rediscovery in a long session. |
| [subagent-mcp-contract](references/subagent-mcp-contract.md) | Delegating Minecraft investigation, implementation, or review. |

For current migration guidance, consult the official Fabric, NeoForge, and
Architectury documentation or release notes for the target loader and
Minecraft version.
