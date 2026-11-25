import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { findPackedTarball } from "../helpers/package-smoke.ts";
import { CHECKOUT_SKILLS_DIR, contentBytes, listFilesBelow, skillsOracle } from "../helpers/bundled-skills-oracle.ts";
import { stopSupervisor } from "../helpers/stdio-child-lifecycle.ts";
import { observeWireSession, waitFor, type WireFrame } from "../helpers/stdio-wire-session.ts";

const execFileAsync = promisify(execFile);
const STARTUP_STABILITY_MS = 2_000;
const WIRE_REPLY_TIMEOUT_MS = 60_000;
const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const SKILL_URIS = ["skill://minecraft-mod-development/SKILL.md", "skill://minecraft-nbt-editing/SKILL.md"];
const FORBIDDEN_PREFIXES = ["package/src/", "package/tests/", "package/.plans/", "package/.reference/", "package/.agents/"] as const;
const REQUIRED_DOC_ENTRIES = [
  "package/docs/README-ja.md",
  "package/docs/examples.md",
  "package/docs/tool-reference.md"
] as const;

type PackageJson = {
  name: string;
  version: string;
};

async function runNpm(args: string[], npmCache: string): Promise<void> {
  await execFileAsync("npm", args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NPM_CONFIG_CACHE: npmCache
    }
  });
}

async function canUseStdioPipeReliably(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "node",
      [
        "-e",
        [
          "process.stdin.resume();",
          "process.stdin.once('end', () => process.exit(42));",
          "setTimeout(() => process.exit(0), 150);"
        ].join("")
      ],
      {
        stdio: ["pipe", "ignore", "ignore"]
      }
    );

    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve(true);
        return;
      }
      if (code === 42) {
        resolve(false);
        return;
      }
      reject(new Error(`stdio preflight exited unexpectedly (code=${code}, signal=${signal}).`));
    });
  });
}

async function waitForStartupStability(child: ChildProcessWithoutNullStreams): Promise<void> {
  let output = "";
  let stderr = "";

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });

  await delay(STARTUP_STABILITY_MS);
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(
      `CLI exited during startup window (code=${child.exitCode}, signal=${child.signalCode}).\nstdout:\n${output}\nstderr:\n${stderr}`
    );
  }
}

type CliWire = {
  child: ChildProcessWithoutNullStreams;
  request(method: string, params?: Record<string, unknown>): Promise<WireFrame>;
  notify(method: string): void;
  stderr(): string;
};

/** Launches the packaged CLI from `cwd` and speaks newline-delimited JSON-RPC (legacy era) on its stdio. */
function launchCli(cliPath: string, cwd: string, env: NodeJS.ProcessEnv): CliWire {
  const child = spawn("node", [cliPath], { cwd, env, stdio: "pipe" });
  const session = observeWireSession(child, { swallowStdinErrors: true });
  let nextId = 1;
  return {
    child,
    stderr: session.stderr,
    notify(method) {
      session.send({ jsonrpc: "2.0", method, params: {} });
    },
    async request(method, params = {}) {
      const id = nextId++;
      session.send({ jsonrpc: "2.0", id, method, params });
      await waitFor(() => session.frames.some((frame) => frame.id === id), WIRE_REPLY_TIMEOUT_MS, `${method} reply`, session);
      return session.frames.find((frame) => frame.id === id)!;
    }
  };
}

async function initializeLegacy(wire: CliWire): Promise<Record<string, unknown>> {
  const init = await wire.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "package-distribution-smoke", version: "1.0.0" }
  });
  assert.equal(init.error, undefined, `initialize must succeed: ${JSON.stringify(init.error)}`);
  wire.notify("notifications/initialized");
  return init.result as Record<string, unknown>;
}

/** The `skills.*` events the CLI logged on stderr. */
function skillLogEvents(stderr: string): Array<Record<string, unknown>> {
  return stderr
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    })
    .filter((event) => String(event.event).startsWith("skills."));
}

/** The packaged server serves both skills; every manifest entry and every read matches the checkout's files. */
async function verifyPackagedSkills(wire: CliWire): Promise<void> {
  const init = await initializeLegacy(wire);
  const capabilities = init.capabilities as Record<string, unknown>;
  assert.deepEqual(
    capabilities.extensions,
    { [SKILLS_EXTENSION]: { directoryRead: true } },
    "the packaged server declares the skills extension"
  );
  const oracle = skillsOracle(CHECKOUT_SKILLS_DIR);
  const list = await wire.request("skills/list");
  assert.equal(list.error, undefined, `skills/list must succeed: ${JSON.stringify(list.error)}`);
  const skills = (list.result as { skills: Array<{ uri: string; frontmatter: unknown; resources: Array<{ uri: string; digest: string; size: number }> }> }).skills;
  assert.deepEqual(skills.map((skill) => skill.uri).sort(), SKILL_URIS, "the packaged server serves exactly the two skills");
  for (const skill of skills) {
    const expected = [...oracle.skills.values()].find((candidate) => candidate.uri === skill.uri)!;
    assert.deepEqual(skill.frontmatter, expected.frontmatter, `${skill.uri} frontmatter`);
    assert.deepEqual(skill.resources.map((resource) => resource.uri).sort(), [...expected.files.keys()].sort(), `${skill.uri} file set`);
    for (const resource of skill.resources) {
      const file = expected.files.get(resource.uri)!;
      assert.equal(resource.size, file.size, `${resource.uri} size`);
      assert.equal(resource.digest, file.digest, `${resource.uri} digest`);
      const read = await wire.request("resources/read", { uri: resource.uri });
      assert.equal(read.error, undefined, `resources/read ${resource.uri}: ${JSON.stringify(read.error)}`);
      const contents = (read.result as { contents: Array<{ text?: unknown; blob?: unknown }> }).contents;
      assert.ok(contentBytes(contents[0]!).equals(file.bytes), `${resource.uri}: the served bytes equal the checkout's file`);
    }
  }
  assert.deepEqual(skillLogEvents(wire.stderr()), [], "a package with its skills logs no skills warning");
}

/** Without its skills folder the packaged server still starts, warns, leaves the extension out and serves the tools. */
async function verifyPackageWithoutSkills(wire: CliWire, packagedSkillsDir: string): Promise<void> {
  const init = await initializeLegacy(wire);
  const capabilities = init.capabilities as Record<string, unknown>;
  assert.equal("extensions" in capabilities, false, `no extension is declared without skills: ${JSON.stringify(capabilities)}`);
  assert.equal(String(init.instructions).includes("skill://"), false, "the primer names no skill");
  const tools = await wire.request("tools/list");
  assert.equal(tools.error, undefined, `tools/list must succeed: ${JSON.stringify(tools.error)}`);
  assert.ok(((tools.result as { tools: unknown[] }).tools).length > 0, "tools/list lists the tools");
  const skillsList = await wire.request("skills/list");
  assert.equal((skillsList.error as { code?: number } | undefined)?.code, -32601, "skills/list is not served");
  // Only the serving worker loads the folder; the supervisor process never does.
  const events = skillLogEvents(wire.stderr());
  assert.equal(events.length, 1, `the missing skills folder is logged exactly once: ${wire.stderr()}`);
  assert.equal(events[0]!.event, "skills.unavailable");
  assert.equal(events[0]!.level, "warn");
  assert.equal(resolve(String(events[0]!.root)), resolve(packagedSkillsDir));
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "package-smoke-"));
  const npmCache = join(root, "npm-cache");
  const packDir = join(root, "pack");
  const extractDir = join(root, "extract");
  const packageJson = JSON.parse(await readFile("package.json", "utf8")) as PackageJson;
  let tarballPath = "";

  try {
    await mkdir(packDir, { recursive: true });
    await runNpm(["pack", "--dry-run", "--pack-destination", packDir], npmCache);
    await runNpm(["pack", "--pack-destination", packDir], npmCache);
    tarballPath = await findPackedTarball(packDir, packageJson);

    const { stdout: tarListRaw } = await execFileAsync("tar", ["-tf", tarballPath], {
      cwd: process.cwd()
    });
    const tarEntries = tarListRaw.split(/\r?\n/).filter((entry) => entry.trim().length > 0);
    const missingDocEntries = REQUIRED_DOC_ENTRIES.filter((entry) => !tarEntries.includes(entry));
    assert.deepEqual(
      missingDocEntries,
      [],
      `Packaged tarball is missing required docs: ${missingDocEntries.join(", ")}`
    );
    const forbiddenEntries = tarEntries.filter((entry) =>
      FORBIDDEN_PREFIXES.some((prefix) => entry.startsWith(prefix))
    );
    assert.deepEqual(
      forbiddenEntries,
      [],
      `Packaged tarball includes forbidden paths: ${forbiddenEntries.join(", ")}`
    );
    const packagedSkillPaths = tarEntries
      .filter((entry) => entry.startsWith("package/skills/") && !entry.endsWith("/"))
      .map((entry) => entry.slice("package/skills/".length))
      .sort();
    assert.deepEqual(
      packagedSkillPaths,
      listFilesBelow(CHECKOUT_SKILLS_DIR),
      "the packaged skills folder holds exactly the checkout's skill files"
    );

    await mkdir(extractDir, { recursive: true });
    await execFileAsync("tar", ["-xzf", tarballPath, "-C", extractDir], {
      cwd: process.cwd()
    });

    const packageRoot = join(extractDir, "package");
    const cliPath = join(packageRoot, "dist", "cli.js");
    const packageNodeModules = join(packageRoot, "node_modules");
    const workspaceNodeModules = resolve("node_modules");

    await lstat(workspaceNodeModules);
    await symlink(workspaceNodeModules, packageNodeModules, "dir");

    const stdioReady = await canUseStdioPipeReliably();
    if (!stdioReady) {
      console.log(
        "Package distribution smoke: tarball contents validated; CLI startup skipped because stdin pipe closes immediately in this runtime."
      );
      return;
    }

    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "production",
      PORT: "0",
      MCP_CACHE_DIR: join(root, "cache"),
      MCP_SQLITE_PATH: join(root, "cache", "source-cache.db")
    };
    const child = spawn("node", [cliPath], {
      cwd: packageRoot,
      env: cliEnv,
      stdio: ["pipe", "pipe", "pipe"]
    });

    try {
      await waitForStartupStability(child);
    } finally {
      await stopSupervisor(child);
    }

    // The skills are read relative to the installed package, never the working directory.
    const siblingCwd = join(root, "cwd");
    await mkdir(siblingCwd, { recursive: true });
    const withSkills = launchCli(cliPath, siblingCwd, cliEnv);
    try {
      await verifyPackagedSkills(withSkills);
    } finally {
      await stopSupervisor(withSkills.child);
    }

    const packagedSkillsDir = join(packageRoot, "skills");
    await rm(packagedSkillsDir, { recursive: true, force: true });
    const withoutSkills = launchCli(cliPath, siblingCwd, cliEnv);
    try {
      await verifyPackageWithoutSkills(withoutSkills, packagedSkillsDir);
    } finally {
      await stopSupervisor(withoutSkills.child);
    }

    console.log(
      "Package distribution smoke passed: tarball contents, CLI startup, the packaged skills and startup without them validated."
    );
  } finally {
    await unlink(tarballPath).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}

await main();
