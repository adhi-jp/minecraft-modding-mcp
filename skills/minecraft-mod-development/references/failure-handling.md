# Failure Handling

Read this when a tool fails, times out, refuses, or returns data that looks
stale, or when a fact needs a local fallback. Validator-specific fallbacks are
in `references/validator-fallbacks.md`.

## Retry Budget

| Reply | Action |
| --- | --- |
| `ERR_INVALID_INPUT` | Correct the payload once from `error.fieldErrors[]` (`path`, `suggestions`) and retry the same tool. Inside `target`, the old locator `value` is answered with the field the kind takes (`artifactId`, `version`, `jarPath`, `coordinate`, `projectPath`, or `group` and `name`). An unknown key without `suggestions` has no near match: drop it or move it where it belongs. |
| `ERR_INVALID_INPUT` naming a path (`mod-inspect`, `mod-search`, `access-validate`) | A path problem: re-check the path from the workspace; if the file is missing, say so. |
| `ERR_WORKER_RESTART` or `ERR_TOOL_TIMEOUT` from `project-validate`, `mixin-validate`, or `access-validate` | Follow this skill's Validators hard rule (Hard Rule 2), which owns that decision; fallbacks are in `references/validator-fallbacks.md`. |
| `ERR_WORKER_RESTART` from another tool, a timeout, or a transport failure | One retry of the same tool with a narrower payload (keep the same `target` or `artifactId`). If that fails, stop using the tool for this task and use the fallback below. Read `meta.restart.retryRecommendation`: `same-request`, `narrow-query`, `clear-cache`, or `report-bug`. |
| `ERR_LIMIT_EXCEEDED` with `meta.queue` or a full heavy-tool queue | Wait for the replies to the calls already sent, or narrow the request; do not queue more. |
| `retryClass: "permanent"` | The identical call cannot succeed: change the request from verified evidence or record the fact as unverified. |
| `retryClass: "server"` (`ERR_INTERNAL`, `ERR_DB_FAILURE`) | A server fault: do not replay the identical call; record that the tools could not verify the fact and use the fallback. |
| `retryClass: "environment"` (`ERR_JAVA_UNAVAILABLE`, `ERR_DECOMPILER_UNAVAILABLE`, `ERR_DECOMPILER_FAILED`, `ERR_REMAPPER_UNAVAILABLE`, `ERR_REGISTRY_GENERATION_FAILED`) | A host capability is missing or failing: report the code to the user instead of replaying. |

A slow first reply is not a failure in these cases:

- The first resolve of a `version` target before 26.1 remaps and decompiles the
  client jar (about 40 seconds, then cached).
- A second first-time decompile, remap, or registry generation waits for the
  Java process already running.
- After a server upgrade that changes the index format, the first lookup of
  each cached artifact re-indexes it once. Keep the same `target` or
  `artifactId` for the budgeted retry; do not prune the cache for it.

## `retryClass` and `issueOrigin`

Read both on every failure, failed items included. They are independent:

- `retryClass` is the recovery posture, derived from the code: `input` (fix
  the request), `permanent`, `transient` (one retry is reasonable), `server`,
  `environment`.
- `issueOrigin` is whose failure it is: `code_issue` (the request is wrong or
  names something absent), `tool_issue` (the tool could not answer valid
  input), `environment`. It can differ between replies with the same code.
- A synthetic `ERR_WORKER_RESTART` reply carries neither; read
  `meta.restart.retryRecommendation`.
- `ERR_CONTEXT_UNRESOLVED` on an artifact without a binary jar reports
  `retryClass: "input"` with `issueOrigin: "tool_issue"` when the tool chose
  the artifact (any `member-list` or `mixin-verify-target` target except
  `jar`). Act on `issueOrigin`: replaying the same artifact cannot help. Check
  it with `cache-manage` `action: "list"`, `cacheKinds: ["artifact-index"]`,
  `selector: { artifactId }`, read `result.cache.entries[].meta.binaryJarPath`,
  or target the exact jar with a `jar` target.
- `ERR_CONTEXT_UNRESOLVED` whose hints tell you to point the server's
  `GRADLE_USER_HOME` at the workspace's own runtime jars is the access
  validation loader refusal; see `references/validator-fallbacks.md`.

## Common Recoveries

- `ERR_WORKSPACE_VERSION_UNRESOLVED`: the workspace's Minecraft version could
  not be read from `gradle.properties`. Use a `version` target with the version
  from workspace evidence, or record the version as missing.
- `ERR_DEPENDENCY_VERSION_UNRESOLVED`: no single local version was found for
  the dependency. For a library that Minecraft ships, such as LWJGL or Guava,
  `meta.nextActions` can offer the failed call with the shipped version. Send
  it as is if that version is what you need; Gradle can select a newer one for
  the project. Otherwise, check the module or artifact name first (a Fabric
  API module name the installed version does not have fails this way), then
  pass the module's own `dependencyVersion` if the build files specify it.
  If they specify only the Fabric API version, follow the `artifact-resolve`
  call in `meta.nextActions` that opens Fabric API instead.
- `ERR_MAPPING_NOT_APPLIED`: the server cannot serve that namespace for that
  target. For Yarn or intermediary names of a Minecraft version, follow the
  `artifact-resolve` call in `meta.nextActions`. If it resolves the version in
  Mojang names, pass the returned `artifactId` as the target and keep your
  `mapping` on tools that accept it; source text stays in Mojang names.
  Otherwise follow the call in `meta.nextActions`, or the error hints when it
  offers none.
- `ERR_VERSION_NOT_FOUND`: the manifest does not list that version;
  `meta.nextActions` offers `version-list`.
- `ERR_NESTED_JAR_AMBIGUOUS` (an `ambiguous` item): several nested jars hold
  the class; resolve the intended one through the `artifact-resolve` calls in
  `meta.nextActions` instead of guessing.
- `ERR_CLASS_NOT_FOUND` from `mixin-verify-target`: the jar lacks the class;
  the `class-find` next action searches for its simple name.

## Size Caps

- `ERR_LIMIT_EXCEEDED` whose hints name `MCP_MAX_DOWNLOAD_BYTES` is the
  per-download size cap. It is not retried and no cached copy substitutes;
  `ERR_REPO_FETCH_FAILED` with `error.context.repoFailureCode:
  "ERR_LIMIT_EXCEEDED"` is the same cause after every repository refused.
  Waiting or narrowing does not help: ask the user to raise
  `MCP_MAX_DOWNLOAD_BYTES` in the server's environment and restart it, and use
  the local fallback meanwhile.
- Nested Jar-in-Jar entries have their own cap,
  `MCP_MAX_NESTED_JAR_ENTRY_BYTES`. Class lookups skip a nested jar that cannot
  be read or exceeds it without a warning, so a missing nested class can mean
  an oversized or unreadable inner jar, or no match. Ask the user to raise the
  cap only with evidence the entry is oversized; otherwise inspect that inner
  jar locally.

## Cache and Index Diagnosis

When data looks stale or an index looks wrong:

1. Read `server-metrics` (it takes no input) before changing anything. While
   no call has needed the cache database, it answers without opening it, and
   it never backs up or recreates it.
2. Run `cache-manage` `action: "verify"`; list unhealthy entries with
   `action: "list"` and `selector.status`. Any `cache-manage` call that reads
   the `artifact-index` kind (every call without `cacheKinds` included) opens
   the cache database, as every index-reading tool does, and that open backs
   up and recreates a database that is corrupt. In a task that must not
   change server state, limit `cacheKinds` to other kinds or ask first.
3. Preview a delete: `action: "delete"` with a `selector` that has at least
   one field (`artifactId`, `version`, `jarPath`, `olderThan` as an ISO 8601
   duration such as `P30D`, and others) and no `apply`. The preview counts
   `deletedEntries` and `deletedBytes`, and `meta.nextActions` holds the same
   call with `apply: true` when it found any. That entry is a suggestion.
4. Apply only when the task authorizes deleting cache entries and the
   preview's counts and `selector` scope match what you meant; a deleted entry
   is rebuilt by the next call that needs it. After apply, read
   `meta.warnings`: a cached download it could not remove makes
   `cache.status` `partial`.
5. Keep deletes and `artifact-index` rebuilds serial with every call that reads
   the same artifact, jar, or project.

## Local Fallback

Use this only for a fact the tools could not answer. Read the project files
first (`gradle.properties`, root and module build files, `settings.gradle`,
`fabric.mod.json`, `META-INF/neoforge.mods.toml`, run configurations), and
label a value you cannot find as unknown.

Use the narrowest reliable local source:

1. Workspace source and generated sources.
2. Runtime or crash logs that name the class, method, registry key, or
   resource path.
3. Dependency declarations and lockfiles.
4. Gradle caches under `~/.gradle/caches/modules-2/files-2.1/`.
5. Loom or loader caches holding same-version Minecraft jars or sources.
6. A `*-sources.jar` for dependency source.
7. `jar tf` to confirm a class or resource exists.
8. `javap -classpath <jar> -p <class>` for signatures when source is missing.

Search the workspace with `rg`, and inspect only the jar, class, or resource
the current fact needs. Check a local jar's version against the project before
citing it: a repository-local `.gradle/caches` can hold another version's
modules, and `mod-inspect` on the `fabric-api` jar lists the module jars, with
their versions, that the installed Fabric API bundles. For data-driven
changes (configured and placed features, loot tables, item model definitions,
recipe inputs, tags), compare against one same-version vanilla file and record
the field differences; a successful compile is not evidence that runtime codec
loading accepts the JSON.

## Fact Record Template

Use this in plans, reviews, and summaries when a fallback was used:

```text
Why the tools could not answer: <tool, code or reason>
Minecraft version:
Loader(s):
Mapping/source:
Runtime validation:

Verified by workspace/source jar fallback:
- <claim> -- <file, jar, sources jar, javap output, or log>

Runtime/user-observed:
- <observed behavior or crash line>
```

Never mix fallback facts into a `Verified by MCP` section.
