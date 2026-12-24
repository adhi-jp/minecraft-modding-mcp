# Validator Fallbacks

Use this file when `project-validate`, `mixin-validate`, or `access-validate`
restarts, times out, cannot answer, refuses for runtime-jar context, or
returns an approximate verdict.

## General Rule

Whether to call a validator again after a worker restart or `ERR_TOOL_TIMEOUT`
is decided by this skill's Validators hard rule (Hard Rule 2). This file holds
what to do once that rule sends you here. Do not report validator success when
only the manual checks below ran.

Validator replies default to `detail: "summary"`. Missing per-file or
per-class detail there is not proof that the validator has none. When exact
detail matters, ask for it once before the manual checks:

- `mixin-validate` `detail: "standard"` explains each issue, adds the
  resolution trace in each source's `provenance`, and offers the lookups that
  check each issue as `meta.nextActions`; `detail: "full"` also returns
  `resolvedMembers`, `toolHealth`, and `confidenceBreakdown`.
- `project-validate` `detail: "standard"` adds each file's `issues`;
  `detail: "full"` adds each file's `summary` and `provenance`.
- `access-validate` takes no `detail`: each failed entry carries its `issue`
  and any `suggestions` at every call.

An item is `partial` when its only failures are uncertain
(`confidence: "uncertain"`: a class name could not be mapped, so the target may
still exist). Check the class name before editing the entry.

## Runtime-Jar Refusals and Approximate Verdicts

- `access-validate` refuses to judge entries against another loader's runtime
  jar: `ERR_CONTEXT_UNRESOLVED` whose hints say to point the server's
  `GRADLE_USER_HOME` at the Gradle home holding the workspace's own loader
  runtime jars. It is a context problem, not a defect in the entries: do not
  edit entries for it. Fix the server's `GRADLE_USER_HOME` (or run the Gradle
  task that generates those jars) and re-run once, or use the manual checks.
- When no runtime jar is found at all, `ERR_CONTEXT_UNRESOLVED` hints to run
  the Gradle tasks that generate the runtime jars; the same call fails the same
  way until they have run.
- `project-validate` reports such a refusal as an `error` item, not an
  `invalid` one, with the reason in `errors`. Read the item before blaming the
  entries.
- A verdict checked against another Minecraft version of the same loader is at
  best `partial`, with `approximate: true`, `approximationReasons`, and a
  `version-mismatch` warning. Report it as approximate, not as validation of
  the requested version. On `access-validate` these fields sit on
  `result.validation`; on `project-validate` items they appear only at
  `detail: "full"`.
- Checked against a runtime jar, `access-validate`'s
  `result.validation.provenance` names the jar actually served: its `version`,
  `jarPath`, `requestedVersion` and `versionApproximated` when another version
  was served, `servedLoader`, `expectedLoader` when the workspace implies one,
  and the requested and applied scope and namespace.

## Mixin Fallback

Record these facts before editing:

- target owner FQCN
- method or field name
- JVM descriptor
- mapping namespace
- side: common, client, or server
- target Minecraft version
- mixin config path and array (`mixins`, `client`, or `server`)

Manual checks:

- Use `mixin-verify-target` for a single owner/member existence and
  accessor/invoker probe, unless it also failed for this fact.
- Read the target class source or bytecode for the same Minecraft version.
- Confirm the method or field exists with the recorded descriptor.
- Treat `didYouMean[]` candidates from class lookups as hints; verify the
  selected owner before editing.
- Even on `ok`, read `unchecked.injectionPoints` and `unchecked.handlerParameters`.
  They count injectors left unchecked in that class or config. The checks cover
  members, readable `@Inject` parameters and callbacks, and actual `INVOKE`,
  `INVOKE_ASSIGN` and `FIELD` instructions. For `injection-point-not-found`,
  check the `@At` owner, name, descriptor and field opcode. If the message
  identifies another method or a lambda body, select it in `method`.
  For `handler-parameters-mismatch`, compare the current arguments and use
  `CallbackInfo` for void or `CallbackInfoReturnable` for a value.
  Verify other handlers, local capture, inherited member types, `NEW`,
  `CONSTANT`, `LOAD`, `STORE`, point arguments, slices and ordinals manually.
  Check loader patches before acting on uncertain warnings, including in
  mixed workspaces and for Forge, NeoForge or Fabric types in `@At`.
- Prefer accessor or invoker Mixins when access is the only goal.
- Keep client-only targets out of server-reachable mixin arrays.
- Run the narrowest compile task, then the root build when module wiring
  changed.
- Use a runtime launch or GameTest when the failure would only appear when the
  Mixin is applied.

## Access Widener Fallback

- Confirm the file path declared in `fabric.mod.json`.
- Confirm the header namespace matches the names the entries use.
- Confirm the target owner, member name, and descriptor from same-version source
  or bytecode.
- Check that common resources are visible to the runtime source set that uses
  the access widener.
- Run compile and the relevant Fabric run or GameTest task when the access is
  only exercised at runtime.

## Access Transformer Fallback

- Confirm the file is declared in `META-INF/neoforge.mods.toml` or the
  workspace's equivalent metadata.
- Confirm the entries' namespace, which is the `access-validate` `mapping`:
  usually `mojang` on modern NeoForge, `srg` on legacy Forge projects. An `srg`
  file needs a Forge runtime jar, so keep `projectPath` and the default
  `loader` scope.
- Confirm the target owner, field, method, and descriptor from same-version
  source or bytecode.
- Re-run compile after editing entries, then launch or test the path that needs
  the transformed access.

## Project Summary Fallback

Read:

- `gradle.properties`
- root and module build files
- `settings.gradle`
- loader metadata files
- mixin configs
- access widener and access transformer declarations
- run configuration names or documented Gradle tasks

Run narrow checks first:

```text
./gradlew :common:compileJava
./gradlew :common:test
./gradlew build
```

Use the actual module names from the workspace. Do not report validator success
when only these fallback checks ran.
