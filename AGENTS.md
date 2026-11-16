# AGENTS.md

## Purpose and Scope
- This file defines mandatory operating rules for agents working in this repository.
- When tradeoffs conflict, prioritize public API compatibility, verification evidence, and release safety.

## Core Release Policy
- From version 1.0.0 onward, the public MCP tool surface follows semantic versioning. Breaking changes require a major version bump.
- Do not bump any version unless explicitly instructed by the user. Version bump timing is decided by the user.

## Public MCP Contract (MUST)
- Treat the public contract as compatibility-bound: tool names, input parameter names/types/requiredness, and response envelope shape.
- Public MCP tool responses MUST use the standard envelope: `{ result?, error?, meta }`.
- Input validation failures MUST map to `ERR_INVALID_INPUT` and MUST NOT be reported as `ERR_INTERNAL`. This covers checks of the request itself; it does not call for filesystem or network preflight probes that turn a later operating-system failure into `ERR_INVALID_INPUT`.
- Do not add compatibility aliases for renamed public tools or parameters unless explicitly requested by the user and documented with a removal plan.
- Catalog tools (`src/tools/`) validate strictly: every control object (the top-level input, `target`, work items, `selector`) rejects unknown and misplaced keys with `ERR_INVALID_INPUT` and `fieldErrors` naming the key. Never ignore or auto-correct a key on a catalog tool. Only data documents that follow their own format (typed NBT JSON, JSON Patch operations) are validated by that format instead.
- The 41 8.x tool names are deprecated aliases, kept at the user's request: their 8.x handlers stay unchanged and take bug fixes only, they are registered only with `MCP_DEPRECATED_TOOLS=on` (a client that lists tools by name alone cannot show which are deprecated), `tools/list` then shows them with minimal entries, and every reply carries `meta.deprecated`. New capabilities go to catalog tools only. That bars a capability built for an alias alone; a change to a service that aliases and catalog tools share reaches both and is allowed.
- Alias removal plan: in 10.0.0 at the earliest, remove the aliases, the `MCP_DEPRECATED_TOOLS` switch, the alias half of `src/tools/inventory.ts` and `tests/aliases/` together, with a `**Breaking**` CHANGELOG entry.

## Tool Inventory and Test Layout (MUST)
- `src/tools/inventory.ts` is the only hand-written list of tool names: the catalog tools and the 8.x aliases, with their flags. Registration, the heavy-tool gate, the supervisor's long-running set and the tests read it. A test may keep a small oracle list for one property (such as the set of writer tools), never a second inventory.
- Catalog tests live in `tests/tools/`. Tests that exercise 8.x tool names through the MCP surface belong in `tests/aliases/`, so they leave together with the aliases. Both directories are part of the test-layout contract (`tests/contracts/test-layout.test.ts`).

## Change Coupling Rules (MUST)
- Any user-visible or public API change MUST update `CHANGELOG.md` and the relevant tests in the same change set.
- `README.md`, `docs/README-ja.md`, and `docs/tool-reference.md` MUST be updated in the same change set when the change touches something they already document — a tool, parameter, response field, error code, environment variable, or setup step. The Japanese overview needs an edit only where it already documents the item. All three are shipped in the package, so a stale statement there reaches users. A change with no counterpart in a file does not need an edit to it.
- Do not defer documentation or test updates to follow-up commits.

## Verification Gate (MUST)
- Before claiming completion for production changes, run the verification appropriate to what actually changed — not reflexively the full matrix below, and never less than what the change touches.
- Run the checks of every row the change touches. When unsure whether something reads a changed file, run the broader check.
  - `src/**`, `tsconfig.json`, `pnpm-lock.yaml`, or the `package.json` fields `type`, `dependencies`, `devDependencies`, or `packageManager`: `pnpm check` and `pnpm test`.
  - `tests/**`, `scripts/**`, or the `package.json` `scripts` field: `pnpm test`, the whole suite: contract tests scan all of `src/`, `tests/`, and `scripts/`, so an edit can fail a test other than the edited one. `pnpm check` does not cover these; it type-checks only `src/**/*.ts`. Also run each changed `scripts` entry once, with representative arguments where it needs them, and stop a long-running one such as `dev` once it has started.
  - `README.md`, `docs/**`, `CHANGELOG.md`, `.github/workflows/**`, and any file or `package.json` field no other row names: only the test files that read it, run with `pnpm test:file <path...>` (`pnpm test` takes no file argument). Find them with `grep -rlF '<base name>' tests --include='*.test.ts'` and run every match; some tests build the path, so search the base name, not the full path. Also run `pnpm check:changelog` when `CHANGELOG.md` or the `package.json` `version` changed.
  - `AGENTS.md`, or only `package.json` fields that no test, `src/` file, or script reads (`description`, `keywords`, `author`, `license`, `repository`, `bugs`, `homepage`): no `pnpm check` or test run; confirm that a changed `package.json` still parses with `node -e "require('./package.json')"`.
- An edit that changes only comments runs no `pnpm check` or test, whichever row its path falls under. This applies even after a run on the earlier bytes; a hook-requested comment rewording is no exception. Directive comments (`@ts-expect-error`, `@ts-ignore`, `/// <reference>`, lint or coverage pragmas) count as code, not comments. One exception: some `tests/contracts/` scanners also match comment text, such as `tests/contracts/no-sdk-private-request-handler-access.test.ts`. When a new comment contains a literal one of them forbids, run that scanner with `pnpm test:file`.
- A release commit is not covered by the narrower rows: Release Safety requires `pnpm test` on the Node major the publish workflow pins before the release commit is created.
- When MCP transport/tool registration or manual workflows change, also run `pnpm test:manual:stdio-smoke` when environment permits.
- For search, index, or performance-sensitive changes, also run `pnpm test:perf`.
- Keep a change when its concrete user or developer value outweighs implementation, verification, future maintenance, and compatibility costs. Pure cleanup that removes dead or duplicated code needs behavioral-equivalence evidence, not a minimum speed improvement. Do not add speculative complexity for an unproven benefit; when the balance is unclear, report a candidate rather than implement it.
- Support speed claims with representative before/after measurements proportionate to the claim and risk; record the workload, configuration, and results, including absolute as well as relative differences where useful. There is no fixed percentage threshold. Judge memory, timeout, and resource-correctness fixes against the actual failure or limit they address, not a latency percentage. Existing checks above remain required for the affected scope.
- Do not re-run a verification command solely to re-confirm a result already produced for the current, unchanged tree. If a later run — your own or a delegated worker's — reports an outcome that contradicts a fresh prior run with no tree change in between, diagnose the discrepancy before re-running the full suite again; a concurrent invocation sharing the same working tree is a common non-code cause.
- Do not claim "done", "fixed", or "passing" without fresh command output evidence.

## Test Maintenance (MUST)
- Do not freeze historical test names or pin repository-wide test counts. Test additions, deletions, and renames must not require inventory updates.
- Verify test discovery with independent temporary fixtures and preserve behavioral tests and public-contract fixtures.

## Release Safety (MUST)
- Release and publish workflows MUST use a clean build to prevent stale `dist` artifacts from being shipped.
- `package.json` release-facing contracts (`files`, `engines`, `bin`, and release scripts) MUST match implemented behavior and tests.
- Baseline runtime/tooling for this repository is Node.js 22.13.0+ and `pnpm`. `engines.node` and `packageManager` in `package.json` are the source of truth for both. The Node floor is not a preference: 22.0–22.12 fail at process start, because `node:sqlite` stayed behind `--experimental-sqlite` until 22.13.0 and the symbol index needs a statement API added in the same release.
- Before the release commit is created, `pnpm test` MUST pass on the Node.js major that `.github/workflows/publish.yml` pins as `node-version` (currently 22), not only on the local default `node`. The publish workflow runs the full suite on that major after the tag is pushed; 7.1.0 passed locally on Node 24 but failed on Node 22 before publishing. When the local default is another major, run `pnpm test` with a `node` of the pinned major first on `PATH` and confirm it with `node --version`. This applies even when the release commit changes only `CHANGELOG.md` and `package.json`.
- If the publish workflow fails and the version never reached npm, move the tag to the fixing commit on `main` only with explicit user approval: push `main` first, then the re-created tag. Once the version is on npm, never move or delete that tag; ship the fix as a new patch release.
- The release commit (`chore(release): {version}`) MUST be created on `main`. A release cut on a side branch leaves the tag pointing at a commit that `main` does not contain, and `main` then has to be fast-forwarded after the fact. When release work was done on a branch, first confirm the branch is a pure fast-forward of `origin/main` (`git rev-list --left-right --count origin/main...HEAD` shows `0` on the left), fast-forward `main` to it, and create the release commit there.
- Push `main` together with the release tag, as one release step: `git push origin main` and then `git push origin v{version}`. Pushing the tag alone publishes the package from a commit that no branch on `origin` reaches, which is exactly the state that treating `origin` release tags as the source of truth is meant to rule out. Before calling the release done, verify that `git branch -r --contains v{version}` lists `origin/main`.

## Changelog and Tag Safety (MUST)
- Treat `origin` release tags (`vX.Y.Z`) as the source of truth for published versions.
- Do not record new changes under any CHANGELOG version heading whose tag already exists on `origin`.
- For all commits after the latest `origin` release tag, record changes only under `## [Unreleased]` until the next release is cut.
- Keep `## [Unreleased]` as a permanent heading: when the next release section is cut, insert `## [X.Y.Z] - YYYY-MM-DD` below it and leave `## [Unreleased]` in place, empty, so the next change always has a heading to land under.
- Cutting a release section is a rewrite for the end-user reader, not a copy of `## [Unreleased]`. See CHANGELOG Content Rules → Work-log detail and the release cut.
- Before editing CHANGELOG release sections, verify commit/tag boundaries (`git log --oneline --decorate` and `git tag` with remote-tracking tags) so entries map to the correct release window.
- Editing an already-tagged release section is allowed only with explicit user instruction and a documented history-rewrite/release-correction plan.
- Once that instruction is given, a FACTUALLY FALSE statement in a tagged release section MUST be corrected in place. Do not leave the wrong text standing and annotate it only from a later section; the reader meets the claim where it was published, so that is where it MUST be right.
- Mark each amended sentence with a trailing `(Corrected YYYY-MM-DD; see [Unreleased].)`, and record in `## [Unreleased]` which claim was wrong and what it now says.
- This permission covers correcting false statements only. A statement that is merely incomplete is NOT grounds to edit a tagged section. Information the release did not carry stays barred by the rule above against recording new changes under a tagged heading; it belongs in `## [Unreleased]`.
- Amended text lands inside a dated section and is bound by that section's content rules: end-user language, no repository-internal paths, no proof-of-work markers. See CHANGELOG Content Rules → Work-log detail and the release cut.
- The published npm tarball for an already-released version cannot be amended. The `## [Unreleased]` record MUST state that a reader of the copy installed from npm still sees the original wording.

## Release Changelog Consistency Gate (MUST)
- During release preparation, you MUST verify that every CHANGELOG bullet planned for the release exactly matches the current implementation state; treat this as a blocking gate.
- Required procedure before release tagging/publishing:
  - Build a checklist from the target CHANGELOG section (`Added`/`Changed`/`Fixed`/`Performance`/`Documentation`).
  - For each checklist item, collect concrete evidence from code/tests/docs (for example: symbol/parameter presence via `rg`, behavior validation via targeted tests, and contract text in README).
  - If any bullet is unverifiable, stale, or contradicted by code/tests, update CHANGELOG and/or implementation in the same change set until all items reconcile.
  - Do not proceed on assumption-only validation.
  - Restructure every promoted entry for the end-user reader, then run `pnpm check:changelog` and resolve every finding. Do not proceed while it fails.
- Never finalize a release with unresolved CHANGELOG-to-implementation drift.

## Platform and Path Safety (MUST)
- Preserve WSL/Windows path normalization behavior for filesystem and JAR paths.
- Any path-normalization fix MUST include regression tests for boundary cases.

## Commit Rules (MUST)
- Use Conventional Commits.
- A commit that INTRODUCES a breaking change MUST use `!` in its type/scope summary and include a `BREAKING CHANGE:` footer. Breaking means the public MCP tool surface (tool names, input parameters, response envelope shape) or the Node package surface (exports, types, `engines`) stops working for an existing caller.
- A release commit that only cuts a version and its CHANGELOG section is an aggregation, not an introduction, and carries neither marker. The breaking changes it releases are announced by the major version bump and the `**Breaking**` entries in the release section.
- Release commit subject: `chore(release): {version}`. No verb, no `v` prefix. Created on `main` and pushed with its tag; see Release Safety.
- Keep commits logically scoped; do not mix unrelated changes.
- Do not commit files under `docs/specs/`, `docs/plans/`, or `docs/reports/`; keep specifications, implementation plans, and session reports out of repository history. `.gitignore` enforces all three, so a document that genuinely needs to ship belongs at a tracked path rather than force-added from one of these.
- Do not force-add ignored files or otherwise commit files outside the agreed commit scope unless the user explicitly instructs you to include those extra files.
- If the user explicitly asks to commit ignored or otherwise out-of-scope files, first suggest reviewing `.gitignore` so repository policy matches the intended commit behavior.

## CHANGELOG Content Rules (MUST)
- `CHANGELOG.md` is an END-USER document. Its reader consumes the published npm package and the MCP tool surface; they have no access to this repository, its tests, or its history.
- CHANGELOG entries MUST describe user-facing changes only.
- Do NOT record CI/CD pipeline changes, internal refactoring notes, implementation memos, workflow tweaks, or other changes that are invisible to end users.
- Examples of entries to exclude: "Added a CHANGELOG gate workflow", "Moved internal scripts to pnpm", "Added a mandatory AGENTS release-prep step", internal build script changes.

### Work-log detail and the release cut (MUST)
- While work is in flight, `## [Unreleased]` MAY carry work-log-grade detail: root-cause narratives, measured internals, and the evidence that made the entry writable. Recording it there is allowed.
- That allowance ENDS AT THE RELEASE CUT. Promoting `## [Unreleased]` entries into `## [X.Y.Z] - YYYY-MM-DD` is a REWRITE, not a move: the release commit MUST restructure every promoted entry for the end-user reader.
- A dated release section MUST NOT contain:
  - repository-internal paths — `tests/**`, `src/**`, `scripts/**`, `.github/**`, `dist/**`, `coverage/**`, test fixtures, or golden files;
  - proof-of-work markers such as `Verification:`, `Pinned by`, `Guarded by`, or enumerations of test suites and test file names;
  - implementation narrative that explains how this repository is built rather than what the reader now observes.
- User-facing paths MAY appear when the entry is about them: `docs/**`, `README.md`, and release-facing `package.json` fields.
- Every entry in a dated release section MUST answer, for a reader with no repository access: what behaves differently now, what it did before when that is needed to recognize the change, and what the reader must do about it.
- Keep measured numbers the reader can observe (timings, response counts, memory, sizes). Drop measurements that only describe internal structures.
- Length is a symptom, not the rule. An entry that needs many sentences to state one observable contract delta has not been restructured yet.
- Do NOT skip the restructuring because the `## [Unreleased]` wording is already accurate. Accuracy is not the bar; audience is. An accurate work log promoted verbatim is a policy violation.

### Release CHANGELOG gate (MUST)
- `pnpm check:changelog` mechanically audits the dated section matching the current `package.json` version. It is fail-closed and MUST pass before a release commit is finalized and before a release tag is pushed.
- The gate runs in `.github/workflows/changelog-gate.yml` on any change to `CHANGELOG.md`, `package.json`, `AGENTS.md` or the gate scripts, and again fail-closed in `.github/workflows/publish.yml`. A release whose section fails the gate cannot be published.
- Pushing a git tag is not itself gated by CI. The publish workflow is the fail-closed boundary, so run `pnpm check:changelog` locally before tagging rather than relying on a tag push to surface the failure.
- The gate is a FLOOR, not a substitute for the restructuring above: it detects internal references and outlier-length entries. It cannot detect an accurate-but-internal narrative that avoids those markers, so passing the gate does not mean the section is end-user-ready.
- Do NOT weaken the gate, add exceptions to it, or skip it to make a release pass. Fix `CHANGELOG.md` instead.

## Prohibitions
- Do not introduce public naming changes (tool names or parameters) without explicit migration documentation.
- Do not ship temporary behavior toggles without documented removal criteria.
- Do not change repository policy in code without updating this file in the same change set.
