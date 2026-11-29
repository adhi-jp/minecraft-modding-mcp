# Subagent Tool Contract

Use this as a handoff checklist when delegating Minecraft modding
investigation, implementation, or review to another agent.

## Required Context

Provide:

- workspace root as `projectPath`
- loader(s)
- Minecraft version
- mapping namespace (`mojang` on 26.1 and later)
- Java version
- changed modules or files
- the Minecraft `result.artifact.artifactId` and `mappingApplied` from a
  lookup you ran before delegating, and the `artifactId` of every dependency
  already resolved (for example a Fabric API module)
- which references of this skill to read, by path, such as
  `references/dependency-jars.md`

Parallel subagents that each resolve the same version and re-read the same
classes repeat that work; one resolve in the parent, handed down, avoids it.

## Tool Contract

Tell the subagent:

- Load the minecraft-mod-development skill, and call the one catalog tool that
  answers each fact, preferring a read-only one.
- Only when the originating task allows this server's tools: a no-network rule
  in the prompt does not exclude them, and they are the way to check vanilla,
  loader, and dependency facts instead of answering from memory. Write that
  exception into any "no network" or "stay in the repository" rule you give;
  without it, reviewers decompile cached jars with `javap` or leave vanilla
  claims unverified. They can reach the network themselves (an artifact not
  yet cached is downloaded, and a cached `-SNAPSHOT` coordinate is re-checked
  against its repositories). When the originating task does not allow that
  traffic, say so, and have such facts labelled `Unverified`.
- Reuse the given `artifactId` as `target: { "kind": "artifact", "artifactId": ... }`
  on the tools that take an `artifact` target, such as `source-read`,
  `member-list`, `source-search`, `class-find` (no `mapping` with that
  target), and `file-read`. `symbol-check` and `symbol-map` take only
  `version` or `workspace` targets, and `mixin-verify-target` takes no
  `artifact` target. Keep a `workspace` target for facts that need workspace
  resolution, and a `dependency` target for loader or library classes.
- Pass `projectPath` for workspace-aware facts: inside a `workspace` or
  `dependency` target on lookup tools, top-level on the validators.
- Follow the skill's Hard Rules for invalid input, validators, retries, and
  writing tools (Hard Rules 1, 2, 3, 5, and 8), and treat `meta.nextActions`
  entries as suggestions that need the task's authorization for their effect.
- For dependency API facts, follow `references/dependency-jars.md`.

In the handoff, and in any plan or contract the subagent reads, give tool
targets for Minecraft and dependency facts, not jar paths. Do not prescribe
`javap`, `jar tf`, unzipping jars, or reading Gradle caches as the way to
verify a fact the tools can answer; name a local jar only for a fact the tools
could not answer, under `references/failure-handling.md`. Never point the
subagent at the server's own cache directories. The tools read the user's
Gradle cache, so do not send the subagent to a repository-local `.gradle`
either: it can hold another version's modules.

Pass on only facts with a source. A claim an earlier agent made from memory
goes into the next prompt as `Unverified`, or is checked with a tool first.

## Required Output

Ask for facts in this shape, labelled per fact rather than per section:

```text
Verified by MCP:
- ... (tool, artifactId or version)

Verified by workspace/source jar fallback:
- ...

Runtime/user-observed:
- ...

Unverified:
- ...
```

If the subagent falls back, it must say `MCP not authoritative for this fact`
for each fallback-derived API or descriptor claim.

## Review Context Template

When handing Minecraft code to a review workflow, include:

- loader split and changed modules
- mapping namespace and Minecraft version
- the Minecraft `artifactId` to read vanilla code through
- Mixin target owner, name, and descriptor
- access widener or transformer namespace
- client/server boundary concerns
- resource codec or registry load risks
- runtime-only behavior that compile and tests do not exercise
- manual verification gaps
