import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

async function readPublishWorkflow(): Promise<string> {
  return readFile(".github/workflows/publish.yml", "utf8");
}

async function readCiWorkflow(): Promise<string> {
  return readFile(".github/workflows/ci.yml", "utf8");
}

function extractJob(workflow: string, name: string): string {
  const jobs = workflow.split("\njobs:\n")[1] ?? "";
  const job = jobs.split(/^  (?=\w)/m).find((block) => block.startsWith(`${name}:\n`));
  assert.ok(job, `workflow must define the ${name} job`);
  return job;
}

/**
 * The `version:` each `pnpm/action-setup` step pins, in file order.
 *
 * Read from the step rather than from the file as a whole: a bare `/version:\s*x/` match
 * would be satisfied by any other action's pin and would keep passing after the pnpm step
 * drifted away from `packageManager`.
 */
function pnpmActionVersions(workflow: string): string[] {
  const lines = workflow.split("\n");
  const versions: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes("pnpm/action-setup")) continue;
    const pin = lines.slice(index + 1, index + 4).find((line) => /^\s*version:/.test(line)) ?? "";
    assert.notEqual(pin, "", "a pnpm/action-setup step must pin a version");
    versions.push(pin.trim().replace(/^version:\s*/, ""));
  }

  return versions;
}

/**
 * Lift one step's `run: |` block out of the real workflow, addressed by step name.
 *
 * The release-safety guarantees below live entirely in shell inside publish.yml, so
 * the assertions EXECUTE the committed snippet instead of restating its logic. A
 * hand-copied duplicate would keep passing after the workflow stopped enforcing the
 * rule, which is the exact failure these tests exist to prevent.
 */
function extractRunScript(workflow: string, stepName: string): string {
  const lines = workflow.split("\n");
  const stepIndex = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.ok(stepIndex >= 0, `publish.yml must contain a step named "${stepName}"`);
  const stepIndent = lines[stepIndex].search(/\S/);

  let runIndex = -1;
  for (let index = stepIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") continue;
    // A line indented no deeper than the `- ` marker has left this step.
    if (line.search(/\S/) <= stepIndent) break;
    if (/^run:\s*\|\s*$/.test(line.trim())) {
      runIndex = index;
      break;
    }
  }
  assert.ok(runIndex >= 0, `step "${stepName}" must carry a literal \`run: |\` block`);

  const body: string[] = [];
  let bodyIndent = -1;
  for (let index = runIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    const indent = line.search(/\S/);
    if (bodyIndent === -1) bodyIndent = indent;
    if (indent < bodyIndent) break;
    body.push(line.slice(bodyIndent));
  }
  const script = body.join("\n").trimEnd();
  assert.ok(script.length > 0, `step "${stepName}" must have a non-empty run body`);
  return script;
}

/**
 * Run an extracted snippet the way the runner does: GitHub Actions executes a
 * `shell: bash` block with errexit and pipefail enabled.
 */
function runWorkflowStep(
  script: string,
  options: { cwd: string; env?: Record<string, string | undefined> }
): { status: number; stderr: string } {
  const scriptPath = join(options.cwd, "workflow-step.sh");
  writeFileSync(scriptPath, `${script}\n`, "utf8");

  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
  }
  // The snippets shell out to `node`; guarantee the interpreter running this suite
  // is the one they find.
  env.PATH = `${dirname(process.execPath)}:${env.PATH ?? ""}`;

  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", scriptPath], {
    cwd: options.cwd,
    env,
    encoding: "utf8"
  });
  assert.equal(result.error, undefined, `could not execute the extracted step: ${String(result.error)}`);
  return { status: result.status ?? -1, stderr: result.stderr ?? "" };
}

function makeVersionFixture(version: string): string {
  const directory = mkdtempSync(join(tmpdir(), "publish-workflow-"));
  writeFileSync(
    join(directory, "package.json"),
    `${JSON.stringify({ name: "publish-workflow-fixture", version, private: true }, null, 2)}\n`,
    "utf8"
  );
  return directory;
}

test("publish workflow publishes scoped package with explicit public access", async () => {
  const publish = extractJob(await readPublishWorkflow(), "publish");
  assert.match(publish, /registry-url:\s*"https:\/\/registry\.npmjs\.org"/);
  assert.match(publish, /npm publish --ignore-scripts --access public[^\n]+package\.tgz/);
});

test("only the isolated publish job can obtain the npm publishing credential", async () => {
  const workflow = await readPublishWorkflow();
  const prepare = extractJob(workflow, "prepare");
  const publish = extractJob(workflow, "publish");
  assert.match(prepare, /permissions:\s*\n\s*contents:\s*read/);
  assert.deepEqual(workflow.match(/id-token:\s*write/g), ["id-token: write"]);
  assert.match(publish, /permissions:\s*\n\s*id-token:\s*write/);
  assert.match(publish, /needs:\s*prepare/);
  assert.doesNotMatch(publish, /actions\/checkout|pnpm\/action-setup|(?:npm|pnpm) (?:exec|install|run|test|build|pack)\b/);
  assert.match(publish, /node-version:\s*["']?24\.\d+\.\d+/);
});

test("publish workflow does not reference NPM_TOKEN (trusted publishing uses OIDC)", async () => {
  const workflow = await readPublishWorkflow();
  assert.ok(!/NPM_TOKEN/i.test(workflow), "publish.yml must not reference NPM_TOKEN");
});

test("publish workflow triggers only on `v*` tag pushes (no branch trigger)", async () => {
  const workflow = await readPublishWorkflow();
  assert.match(workflow, /on:\s*\n\s*push:\s*\n\s*tags:\s*\n\s*-\s*"v\*"/);
  // Ensure no `branches:` key appears anywhere in the file. The `on:` section
  // is the only place that could legally introduce one in this workflow.
  assert.ok(
    !/^\s*branches:/m.test(workflow),
    "publish.yml must not include a `branches:` trigger anywhere"
  );
});

test("release preparation tests on Node 22 and neither release job restores a dependency cache", async () => {
  const workflow = await readPublishWorkflow();
  assert.match(extractJob(workflow, "prepare"), /node-version:\s*22\b/);
  for (const job of ["prepare", "publish"]) {
    const source = extractJob(workflow, job);
    assert.match(source, /package-manager-cache:\s*false/);
    assert.doesNotMatch(source, /^\s*cache:|actions\/cache/m);
  }
});

test("workflows that use pnpm pin the version package.json declares", async () => {
  // `packageManager` is the source of truth (AGENTS.md). A literal pin asserted only against
  // itself proves nothing: bump `packageManager` and both workflows would keep installing the
  // old pnpm with the suite still green.
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as { packageManager?: string };
  const expected = (/^pnpm@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager ?? "") ?? [])[1] ?? "";
  assert.notEqual(
    expected,
    "",
    `package.json packageManager must pin an exact pnpm version, got ${String(pkg.packageManager)}`
  );

  for (const [name, workflow] of [
    ["publish.yml", await readPublishWorkflow()],
    ["ci.yml", await readCiWorkflow()],
    ["codecov.yml", await readFile(".github/workflows/codecov.yml", "utf8")]
  ] as const) {
    assert.deepEqual(
      pnpmActionVersions(workflow),
      [expected],
      `${name} must set up pnpm ${expected}, the version package.json declares`
    );
  }
});

test("CI runs when the TypeScript compiler configuration changes", async () => {
  // `pnpm check` type-checks against tsconfig.json, so a change to it alone can break the
  // build. Without the path in both filters that change reaches main with no CI run at all.
  const filters = (await readCiWorkflow()).split("\n").filter((line) => line.trim().startsWith("paths:"));

  assert.equal(filters.length, 2, "ci.yml must filter both the push and the pull_request trigger");
  for (const filter of filters) {
    assert.ok(filter.includes("'tsconfig.json'"), `a compiler-config change must trigger CI: ${filter.trim()}`);
  }
});

test("CI runs when a document the test suite reads changes", async () => {
  // Contract tests read README.md, CHANGELOG.md and docs/ at runtime, so a docs-only change can
  // break `pnpm test`; without these paths in both filters it reaches main untested.
  const filters = (await readCiWorkflow()).split("\n").filter((line) => line.trim().startsWith("paths:"));

  assert.equal(filters.length, 2, "ci.yml must filter both the push and the pull_request trigger");
  for (const filter of filters) {
    for (const path of ["'README.md'", "'CHANGELOG.md'", "'docs/**'"]) {
      assert.ok(filter.includes(path), `a change to ${path} must trigger CI: ${filter.trim()}`);
    }
  }
});

test("workflows pin action code and keep the checkout credential out of subsequent steps", async () => {
  for (const name of ["publish.yml", "ci.yml", "codecov.yml", "changelog-gate.yml"]) {
    const workflow = await readFile(`.github/workflows/${name}`, "utf8");
    const actions = [...workflow.matchAll(/\buses:\s*(\S+)/g)].map((match) => match[1]);
    assert.ok(actions.length > 0, `no actions found in ${name}`);
    for (const action of actions) {
      assert.match(action, /@[a-f0-9]{40}$/, `${name} must pin ${action} to a commit`);
    }
    const checkoutSteps = workflow.split(/^      - /m).filter((step) => step.includes("uses: actions/checkout@"));
    assert.ok(checkoutSteps.length > 0, `no checkout found in ${name}`);
    for (const step of checkoutSteps) {
      assert.match(step, /^          persist-credentials: false\s*$/m, `${name} must discard each checkout credential`);
    }
  }
});

test("publish workflow runs install with --frozen-lockfile", async () => {
  const workflow = await readPublishWorkflow();
  assert.match(workflow, /pnpm install --frozen-lockfile/);
});

test("release preparation gates the checkout, runs the full checks and packs the clean build", async () => {
  const prepare = extractJob(await readPublishWorkflow(), "prepare");
  assert.match(prepare, /fetch-depth:\s*0\b/);
  let previous = -1;
  for (const step of [
    "Verify the tagged commit is on origin/main",
    "Verify the pushed tag matches the package version",
    "node scripts/check-changelog.mjs",
    "pnpm install --frozen-lockfile",
    "pnpm check",
    "pnpm test",
    "pnpm build",
    "npm pack --ignore-scripts",
    "actions/upload-artifact"
  ]) {
    const current = prepare.indexOf(step);
    assert.ok(current > previous, `expected ${step} after the previous release step`);
    previous = current;
  }
});

test("publication requires the prepared artifact from the same workflow run", async () => {
  const workflow = await readPublishWorkflow();
  const prepare = extractJob(workflow, "prepare");
  const publish = extractJob(workflow, "publish");
  assert.match(prepare, /if-no-files-found:\s*error/);
  assert.match(prepare, /archive:\s*false/);
  assert.match(prepare, /artifact-id:\s*\$\{\{ steps\.package\.outputs\.artifact-id \}\}/);
  assert.match(publish, /if:\s*\$\{\{ needs\.prepare\.outputs\.artifact-id != '' \}\}/);
  assert.match(publish, /actions\/download-artifact@[^\n]+\n\s+with:\n\s+artifact-ids:\s*\$\{\{ needs\.prepare\.outputs\.artifact-id \}\}/);
  assert.match(publish, /path:\s*\$\{\{ runner\.temp \}\}\/npm-release/);
  assert.match(publish, /skip-decompress:\s*true/);
  assert.match(publish, /digest-mismatch:\s*error/);
  assert.doesNotMatch(publish, /^\s*(?:github-token|run-id|repository):/m);
  const verify = publish.indexOf("Verify the package artifact and resolve the npm dist-tag");
  assert.ok(verify > publish.indexOf("actions/download-artifact"));
  assert.ok(verify < publish.indexOf("npm publish"));
});

test("Codecov receives only the coverage report in a job without project commands", async () => {
  const workflow = await readFile(".github/workflows/codecov.yml", "utf8");
  const coverage = extractJob(workflow, "test-and-coverage");
  const upload = extractJob(workflow, "upload");
  assert.match(workflow, /on:\n  push:\n    tags:\n      - "v\*"\n  workflow_dispatch:/);
  assert.doesNotMatch(coverage, /secrets\.|codecov\/codecov-action/);
  assert.match(coverage, /run: pnpm test:coverage:lcov/);
  assert.match(coverage, /artifact-id:\s*\$\{\{ steps\.report\.outputs\.artifact-id \}\}/);
  assert.match(coverage, /path:\s*coverage\/lcov\.info\n\s+archive:\s*false\n\s+if-no-files-found:\s*error/);
  assert.match(upload, /needs:\s*test-and-coverage/);
  assert.match(upload, /uses: actions\/checkout@/);
  assert.deepEqual(upload.match(/^\s*run:[^\n]+/gm)?.map((line) => line.trim()), ['run: test -n "$COVERAGE_ARTIFACT_ID"']);
  assert.doesNotMatch(upload, /^\s*(?:github-token|run-id|repository):|pnpm\/action-setup/m);
  assert.match(upload, /artifact-ids:\s*\$\{\{ needs\.test-and-coverage\.outputs\.artifact-id \}\}/);
  assert.match(upload, /path:\s*\$\{\{ runner\.temp \}\}\/codecov/);
  assert.match(upload, /skip-decompress:\s*true/);
  assert.match(upload, /digest-mismatch:\s*error/);
  assert.match(upload, /token:\s*\$\{\{ secrets\.CODECOV_TOKEN \}\}/);
  assert.match(upload, /files:\s*\$\{\{ runner\.temp \}\}\/codecov\/lcov\.info\n\s+disable_search:\s*true/);
  assert.match(upload, /plugins:\s*noop/);
  assert.match(upload, /override_branch:\s*main/);
});

/**
 * `## [Unreleased]` is a PERMANENT heading (AGENTS.md, "Changelog and Tag Safety"): it is
 * retained, empty, above each newly cut release section rather than being renamed into it.
 *
 * What this checks:
 *   1. `package.json`'s version has a matching `## [X.Y.Z]` section, so a version cannot
 *      ship with no release notes.
 *   2. `## [Unreleased]` is present, which catches a release cut that renames the heading away.
 */
test("package.json version is reflected in CHANGELOG and the permanent [Unreleased] heading is kept", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as { version: string };
  const changelog = await readFile("CHANGELOG.md", "utf8");
  const versionHeader = new RegExp(`^##\\s+\\[${pkg.version.replace(/\./g, "\\.")}\\]`, "m");
  assert.match(changelog, versionHeader);

  assert.match(
    changelog,
    /^##\s+\[Unreleased\]\s*$/m,
    "CHANGELOG must keep the permanent `## [Unreleased]` heading above the newest release section"
  );
});

test("the package artifact gate checks npm identity and version before choosing the dist-tag", async () => {
  const script = extractRunScript(await readPublishWorkflow(), "Verify the package artifact and resolve the npm dist-tag");
  const packageName = "@adhisang/minecraft-modding-mcp";
  const publishConfig = { access: "public" };
  const cases = [
    { manifest: { name: packageName, version: "9.0.0-rc.3", publishConfig }, ref: "v9.0.0-rc.3", expected: "rc" },
    { manifest: { name: packageName, version: "9.0.0", publishConfig }, ref: "v9.0.0", expected: "latest" },
    { manifest: { name: packageName, version: "9.0.0+build-2", publishConfig }, ref: "v9.0.0+build-2", expected: "latest" },
    { manifest: { name: packageName, version: "9.0.0-rc.3", publishConfig }, ref: "v9.0.0" },
    { manifest: { name: "other-package", version: "9.0.0", publishConfig }, ref: "v9.0.0" },
    { manifest: { name: packageName, version: "9.0.0-rc.3", publishConfig, tag: "latest" }, ref: "v9.0.0-rc.3" },
    {
      manifest: { name: packageName, version: "9.0.0", publishConfig: { ...publishConfig, provenance: false } },
      ref: "v9.0.0"
    },
    { manifest: null, ref: "v9.0.0" }
  ];

  for (const { manifest, ref, expected } of cases) {
    const directory = mkdtempSync(join(tmpdir(), "release-artifact-"));
    try {
      const outputPath = join(directory, "github-output");
      writeFileSync(outputPath, "", "utf8");
      if (manifest) {
        mkdirSync(join(directory, "package"));
        mkdirSync(join(directory, "npm-release"));
        writeFileSync(join(directory, "package", "package.json"), JSON.stringify(manifest));
        const pack = spawnSync("tar", ["-czf", "npm-release/package.tgz", "package"], {
          cwd: directory,
          encoding: "utf8"
        });
        assert.equal(pack.status, 0, pack.stderr);
      }
      const run = runWorkflowStep(script, {
        cwd: directory,
        env: { GITHUB_OUTPUT: outputPath, GITHUB_REF_NAME: ref, RUNNER_TEMP: directory }
      });
      if (expected) {
        assert.equal(run.status, 0, run.stderr);
        assert.equal(readFileSync(outputPath, "utf8").trim(), `tag=${expected}`);
      } else {
        assert.notEqual(run.status, 0, `accepted ${JSON.stringify(manifest)} for ${ref}`);
        assert.equal(readFileSync(outputPath, "utf8"), "");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("the release ancestry gate allows a commit on origin/main and rejects detached work", async () => {
  const script = extractRunScript(await readPublishWorkflow(), "Verify the tagged commit is on origin/main");
  const directory = mkdtempSync(join(tmpdir(), "release-ancestry-"));
  function git(...args: string[]): void {
    const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  try {
    git("init", "--initial-branch=main");
    const commit = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty"];
    git(...commit, "-m", "release");
    git(...commit, "-m", "post-release");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "--detach", "HEAD^");
    assert.equal(runWorkflowStep(script, { cwd: directory }).status, 0);

    git(...commit, "-m", "off-main release");
    assert.notEqual(runWorkflowStep(script, { cwd: directory }).status, 0);

    git("update-ref", "-d", "refs/remotes/origin/main");
    assert.notEqual(runWorkflowStep(script, { cwd: directory }).status, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("publish workflow tag guard rejects a tag that disagrees with package.json and accepts one that matches", async () => {
  const script = extractRunScript(
    await readPublishWorkflow(),
    "Verify the pushed tag matches the package version"
  );
  const cases: Array<{ version: string; ref: string; accepted: boolean }> = [
    { version: "7.0.0-rc.0", ref: "v7.0.0-rc.0", accepted: true },
    { version: "6.3.0", ref: "v6.3.0", accepted: true },
    // The dangerous direction: a stable tag pushed over a prerelease package version.
    { version: "7.0.0-rc.0", ref: "v7.0.0", accepted: false },
    { version: "7.0.0", ref: "v6.3.0", accepted: false }
  ];

  for (const { version, ref, accepted } of cases) {
    const directory = makeVersionFixture(version);
    try {
      const run = runWorkflowStep(script, { cwd: directory, env: { GITHUB_REF_NAME: ref } });
      if (accepted) {
        assert.equal(run.status, 0, `tag ${ref} must be accepted for version ${version}: ${run.stderr}`);
      } else {
        assert.notEqual(run.status, 0, `tag ${ref} must be rejected for version ${version}`);
        assert.match(
          run.stderr,
          /does not match package\.json version/,
          "a rejected tag must say which pair disagreed"
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
