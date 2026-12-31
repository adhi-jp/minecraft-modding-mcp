import assert from "node:assert/strict";
import { expectAppErrorCode } from "../helpers/expect-app-error.ts";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import test from "node:test";

import { CallScope, runInCallScope } from "../../src/call-scope.ts";
import { ERROR_CODES } from "../../src/errors.ts";
import { parseCoordinate } from "../../src/maven-resolver.ts";
import { OptionalLookup } from "../../src/optional-lookup.ts";
import { SourceService } from "../../src/source-service.ts";
import { isDependencyDriveRoot } from "../../src/workspace-mapping-service.ts";
import { createWorkspaceContextCache } from "../../src/workspace-context-cache.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { withEnv, withGradleUserHome } from "../helpers/env.ts";
import { seedIndexedArtifact } from "../helpers/seed-artifact.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

type AnySourceService = SourceService & {
  synthesizeDependencyTarget: (
    input: Record<string, unknown>,
    dep: Record<string, unknown>
  ) => Promise<unknown>;
  workspaceContextCache: ReturnType<typeof createWorkspaceContextCache>;
};

async function makeHost(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dep-target-host-"));
  await mkdir(join(root, "cache"), { recursive: true });
  return root;
}

test("drive roots include WSL mounts only in WSL", () => {
  assert.equal(isDependencyDriveRoot(parse(tmpdir()).root, false), true);
  assert.equal(isDependencyDriveRoot("/mnt/c", false), false);
  assert.equal(isDependencyDriveRoot("/mnt/c", true), true);
  assert.equal(isDependencyDriveRoot("/mnt/Z", true), true);
  assert.equal(isDependencyDriveRoot("/mnt/c/project", true), false);
});

test("dependency inference skips unrelated home projects through a directory alias and explains recovery", async (t) => {
  const host = await makeHost();
  t.after(() => rm(host, { recursive: true, force: true }));
  const home = join(host, "home");
  const alias = join(host, "alias");
  const gradle = join(host, "gradle");
  await mkdir(join(home, "other"), { recursive: true });
  await symlink(home, alias, "junction");
  await writeFile(join(home, "other/build.gradle"), 'dependencies { implementation "org.demo:lib:9" }');
  await withEnv({ HOME: home, USERPROFILE: home, GRADLE_USER_HOME: gradle }, async () => {
    const service = new SourceService(buildTestConfig(host)) as unknown as AnySourceService;
    const target = { kind: "dependency", group: "org.demo", name: "lib" };
    const lookup = (projectPath = alias) => service.synthesizeDependencyTarget({ target, projectPath }, target);
    const cwd = t.mock.method(process, "cwd", () => home);
    try {
      await assert.rejects(lookup("."), /absolute projectPath/);
    } finally {
      cwd.mock.restore();
    }
    await assert.rejects(lookup(), (error: any) => {
      assert.equal(error.code, ERROR_CODES.DEPENDENCY_VERSION_UNRESOLVED);
      assert.ok(error.message.includes(alias));
      assert.match(error.message, /absolute projectPath/);
      return true;
    });
    await mkdir(join(gradle, "caches/modules-2/files-2.1/org.demo/lib/1"), { recursive: true });
    for (const path of [home, alias]) {
      const found = await lookup(path);
      assert.equal(found.target.value, "org.demo:lib:1");
      assert.match(found.warnings.join(" "), /absolute projectPath/);
    }
    await writeFile(join(home, "build.gradle"), 'dependencies { implementation "org.demo:lib:2" }');
    assert.equal((await lookup()).target.value, "org.demo:lib:2");
    await rm(join(home, "build.gradle"));
    await writeFile(join(home, "settings.gradle.kts"), 'include("other")');
    assert.equal((await lookup()).target.value, "org.demo:lib:9");
    await rm(join(home, "settings.gradle.kts"));
    assert.equal((await lookup()).target.value, "org.demo:lib:1");
  });
});

test("synthesizeDependencyTarget resolves explicit version directly", async () => {
  const host = await makeHost();
  const service = new SourceService(buildTestConfig(host)) as unknown as AnySourceService;

  const synthesized = (await service.synthesizeDependencyTarget(
    { target: { kind: "dependency" } },
    { kind: "dependency", group: "dev.architectury", name: "architectury", version: "13.0.0" }
  )) as {
    target: { kind: string; value: string };
    provenance: { resolvedVersion: string; source: string; cacheHit: boolean };
  };

  assert.equal(synthesized.target.kind, "coordinate");
  assert.equal(synthesized.target.value, "dev.architectury:architectury:13.0.0");
  assert.equal(synthesized.provenance.resolvedVersion, "13.0.0");
  assert.equal(synthesized.provenance.source, "explicit");
});

test("synthesizeDependencyTarget reads architectury_version from gradle.properties", async () => {
  const project = await mkdtemp(join(tmpdir(), "dep-target-arch-"));
  await writeFile(join(project, "gradle.properties"), "architectury_version=13.0.0\n", "utf8");
  const host = await makeHost();
  const service = new SourceService(
    buildTestConfig(host),
    undefined,
    { workspaceContextCache: createWorkspaceContextCache() }
  ) as unknown as AnySourceService;

  const synthesized = (await service.synthesizeDependencyTarget(
    { target: { kind: "dependency" }, projectPath: project },
    { kind: "dependency", group: "dev.architectury", name: "architectury" }
  )) as {
    target: { value: string };
    provenance: { resolvedVersion: string; source: string };
  };

  assert.equal(synthesized.target.value, "dev.architectury:architectury:13.0.0");
  assert.match(synthesized.provenance.source, /architectury_version/);
});

test("a dependency-only lookup notices a replaced gradle.properties even at identical size and mtime", async (t) => {
  const projectPath = await makeHost();
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const service = new SourceService(buildTestConfig(projectPath)) as unknown as AnySourceService;
  const target = { kind: "dependency", group: "g.example", name: "lib" };
  const lookup = () => service.synthesizeDependencyTarget({ target, projectPath }, target);
  const writeVersion = async (version: string) => {
    const temp = join(projectPath, "replacement");
    await writeFile(temp, `lib_version=${version}\n`);
    await utimes(temp, 1700000000, 1700000000);
    await rename(temp, join(projectPath, "gradle.properties"));
  };
  await writeVersion("1.0.0");
  assert.equal((await lookup()).target.value, "g.example:lib:1.0.0");
  assert.equal((await lookup()).provenance.cacheHit, true);
  await writeVersion("2.0.0");
  assert.equal((await lookup()).target.value, "g.example:lib:2.0.0");
});

test("a dependency inferred from modules-2 notices a new project property or a second cached version", async (t) => {
  const projectPath = await makeHost();
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const gradleHome = join(projectPath, "gradle");
  const service = new SourceService(buildTestConfig(projectPath)) as unknown as AnySourceService;
  const target = { kind: "dependency", group: "g.example", name: "lib" };
  const lookup = () => service.synthesizeDependencyTarget({ target, projectPath }, target);
  const modules = join(gradleHome, "caches/modules-2/files-2.1/g.example/lib");
  await withGradleUserHome(gradleHome, async () => {
    await mkdir(join(modules, "1.0.0"), { recursive: true });
    assert.equal((await lookup()).target.value, "g.example:lib:1.0.0");
    const props = join(projectPath, "gradle.properties");
    await writeFile(props, "lib_version=1.1.0\n");
    assert.equal((await lookup()).target.value, "g.example:lib:1.1.0");
    await rm(props);
    assert.equal((await lookup()).target.value, "g.example:lib:1.0.0");
    await mkdir(join(modules, "2.0.0"));
    await utimes(modules, 1700000000, 1700000000);
    await assert.rejects(lookup, expectAppErrorCode(ERROR_CODES.DEPENDENCY_VERSION_UNRESOLVED));
  });
});

test("synthesizeDependencyTarget refuses to pick when modules-2 has multiple cached versions", async () => {
  const fakeGradleHome = await mkdtemp(join(tmpdir(), "fake-gradle-dep-"));
  const cacheDir = join(
    fakeGradleHome,
    "caches",
    "modules-2",
    "files-2.1",
    "dev.architectury",
    "architectury"
  );
  await mkdir(cacheDir, { recursive: true });
  for (const v of ["12.4.0", "13.0.0"]) {
    await mkdir(join(cacheDir, v), { recursive: true });
  }

  const project = await mkdtemp(join(tmpdir(), "dep-target-modules2-"));
  const host = await makeHost();

  await withGradleUserHome(fakeGradleHome, async () => {
    const service = new SourceService(
      buildTestConfig(host),
      undefined,
      { workspaceContextCache: createWorkspaceContextCache() }
    ) as unknown as AnySourceService;

    await assert.rejects(
      () =>
        service.synthesizeDependencyTarget(
          { target: { kind: "dependency" }, projectPath: project },
          { kind: "dependency", group: "dev.architectury", name: "architectury" }
        ),
      (err: Error & { code?: string; details?: { ambiguous?: boolean; candidatesSeen?: string[] } }) => {
        assert.equal(err.code, ERROR_CODES.DEPENDENCY_VERSION_UNRESOLVED);
        assert.equal(err.details?.ambiguous, true);
        assert.ok(err.details?.candidatesSeen?.includes("13.0.0"));
        assert.ok(err.details?.candidatesSeen?.includes("12.4.0"));
        return true;
      }
    );
  });
});

test("dependency errors explain how to resolve missing and ambiguous versions from the available sources", async (t) => {
  const projectPath = await makeHost();
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const home = join(projectPath, ".gradle");
  const service = new SourceService(buildTestConfig(projectPath));
  const target = { kind: "dependency", group: "org.demo", name: "lib" } as const;
  await withGradleUserHome(home, async () => {
    const checkError = () => assert.rejects(
      service.synthesizeDependencyTarget({ projectPath, target }, target),
      (error: Error & { details: { nextAction: string } }) => {
        for (const message of [error.message, error.details.nextAction]) {
          assert.match(message, /gradle\.properties/);
          assert.match(message, /build\.gradle/);
          assert.match(message, /modules-2/);
          assert.doesNotMatch(message, /detectDependencyVersion/);
        }
        return true;
      }
    );
    await checkError();
    for (const version of ["1.0", "2.0"]) {
      await mkdir(join(home, "caches/modules-2/files-2.1/org.demo/lib", version), { recursive: true });
    }
    await checkError();
  });
});

test("synthesizeDependencyTarget throws ERR_DEPENDENCY_VERSION_UNRESOLVED when no source has the dependency", async () => {
  const fakeGradleHome = await mkdtemp(join(tmpdir(), "fake-gradle-empty-dep-"));
  const project = await mkdtemp(join(tmpdir(), "dep-target-unresolved-"));
  const host = await makeHost();

  await withGradleUserHome(fakeGradleHome, async () => {
    const service = new SourceService(
      buildTestConfig(host),
      undefined,
      { workspaceContextCache: createWorkspaceContextCache() }
    ) as unknown as AnySourceService;

    await assert.rejects(
      () =>
        service.synthesizeDependencyTarget(
          { target: { kind: "dependency" }, projectPath: project },
          { kind: "dependency", group: "dev.architectury", name: "architectury" }
        ),
      (err: Error & {
        code?: string;
        details?: {
          suggestedCall?: unknown;
          exampleCalls?: Array<{ params?: { target?: { version?: string } } }>;
        };
      }) => {
        assert.equal(err.code, ERROR_CODES.DEPENDENCY_VERSION_UNRESOLVED);
        // The placeholder version is a fill-in template, not an executable call.
        assert.equal(err.details?.suggestedCall, undefined);
        assert.equal(err.details?.exampleCalls?.[0]?.params?.target?.version, "<your-version>");
        return true;
      }
    );
  });
});

test("a library version property alone leaves the ambiguous dependency error and probes unchanged", async (t) => {
  const projectPath = await makeHost();
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const home = join(projectPath, ".gradle");
  const service = new SourceService(buildTestConfig(projectPath));
  service.getVersionLibraries = async () => [];
  const group = "mezz.jei";
  const name = "jei-1.21.1-common-api";
  const target = { kind: "dependency", group, name } as const;
  const modules = join(home, "caches/modules-2/files-2.1", group);
  await writeFile(join(projectPath, "gradle.properties"), "jei_version=19.21.0.247\nminecraft_version=1.21.1\n");
  await writeFile(join(projectPath, "build.gradle"), 'compileOnly "mezz.jei:jei-${minecraft_version}-common-api:${jei_version}"');
  for (const version of ["19.21.0.246", "19.21.0.247"]) {
    await mkdir(join(modules, name, version), { recursive: true });
  }
  await withGradleUserHome(home, async () => {
    await assert.rejects(service.synthesizeDependencyTarget({ projectPath, target }, target),
      (error: Error & { code: string; details: { attempts: string[]; exampleCalls: { params: unknown }[]; nextAction: string } }) => {
        assert.equal(error.code, ERROR_CODES.DEPENDENCY_VERSION_UNRESOLVED);
        assert.equal(error.message, `Multiple cached versions for ${group}:${name} in the modules-2 cache (19.21.0.247, 19.21.0.246). Neither gradle.properties nor build.gradle(.kts) identified a single version.`);
        assert.match(error.details.nextAction, /^Pass an explicit version .*through its POM in modules-2\.$/);
        assert.deepEqual(error.details.exampleCalls.map((call) => call.params), [
          { target: { ...target, version: "<your-version>" }, projectPath }
        ]);
        assert.deepEqual(error.details.attempts.slice(-3), [
          `modules-2:${join(modules, name)}`,
          "umbrella-property:jei_version",
          `umbrella-pom:${join(modules, "jei", "19.21.0.247")}`
        ]);
        return true;
      });
  });
});

test("an ambiguous library that Minecraft ships offers the shipped version only when it is certain", async (t) => {
  const projectPath = await makeHost();
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const home = join(projectPath, ".gradle");
  const service = new SourceService(buildTestConfig(projectPath));
  const target = { kind: "dependency", group: "org.lwjgl", name: "lwjgl" } as const;
  for (const version of ["3.3.3", "3.4.1"]) {
    await mkdir(join(home, "caches/modules-2/files-2.1/org.lwjgl/lwjgl", version), { recursive: true });
  }
  const errorWith = async (properties: string, libraries: () => Promise<string[]>) => {
    await writeFile(join(projectPath, "gradle.properties"), properties);
    service.getVersionLibraries = libraries;
    const error = await service.synthesizeDependencyTarget({ projectPath, target }, target).then(
      () => assert.fail("the version stays unresolved"),
      (caught: Error & { code: string; details: { exampleCalls: unknown[] } }) => caught
    );
    return { code: error.code, message: error.message, details: error.details };
  };
  const withMinecraft = (libraries: () => Promise<string[]>) => errorWith("minecraft_version=1.21.1\n", libraries);
  await withGradleUserHome(home, async () => {
    const plain = await errorWith("# none\n", async () => ["org.lwjgl:lwjgl:3.3.3"]);
    assert.equal(plain.code, ERROR_CODES.DEPENDENCY_VERSION_UNRESOLVED);
    assert.equal(plain.details.exampleCalls.length, 1);

    const shipped = await withMinecraft(async () => [
      "org.lwjgl:lwjgl-glfw:3.3.2", "org.lwjgl:lwjgl:3.3.3", "org.lwjgl:lwjgl:3.3.3:natives-linux"
    ]);
    assert.deepEqual(shipped, {
      code: plain.code,
      message: `${plain.message} Minecraft 1.21.1 ships org.lwjgl:lwjgl:3.3.3.`,
      details: {
        ...plain.details,
        exampleCalls: [
          {
            tool: "resolve-artifact",
            params: { target: { ...target, version: "3.3.3" }, projectPath },
            reason: "Reads the version that Minecraft 1.21.1 ships. Gradle can select a newer one if another dependency asks for it. The project's resolved version was not checked.",
            valid: true
          },
          ...plain.details.exampleCalls
        ]
      }
    });

    assert.deepEqual(await withMinecraft(async () => ["org.lwjgl:lwjgl-glfw:3.3.3"]), plain, "not listed");
    assert.deepEqual(await withMinecraft(async () => ["org.lwjgl:lwjgl:3.3.3", "org.lwjgl:lwjgl:3.2.1"]), plain, "two versions");
    assert.deepEqual(await withMinecraft(async () => { throw new Error("offline"); }), plain, "failed lookup");
  });
});

test("the only cached version of an undeclared library warns on every call when Minecraft ships another", async (t) => {
  const projectPath = await makeHost();
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const home = join(projectPath, ".gradle");
  const service = new SourceService(buildTestConfig(projectPath));
  const target = { kind: "dependency", group: "com.mojang", name: "brigadier" } as const;
  await mkdir(join(home, "caches/modules-2/files-2.1/com.mojang/brigadier/1.3.11"), { recursive: true });
  let lookups = 0;
  let shipped = "1.3.10";
  service.getVersionLibraries = async () => {
    lookups += 1;
    return [`com.mojang:brigadier:${shipped}`];
  };
  const resolve = async () => {
    const { target: resolved, warnings } = await service.synthesizeDependencyTarget({ projectPath, target }, target);
    return { value: resolved.value, warnings };
  };
  await withGradleUserHome(home, async () => {
    const properties = join(projectPath, "gradle.properties");
    await writeFile(properties, "minecraft_version=1.21.10\nbrigadier_version=1.3.11\n");
    assert.deepEqual(await resolve(), { value: "com.mojang:brigadier:1.3.11", warnings: [] });
    assert.equal(lookups, 0, "a declared version needs no lookup");

    await writeFile(properties, "minecraft_version=1.21.10\n");
    const mismatch = {
      value: "com.mojang:brigadier:1.3.11",
      warnings: [
        "com.mojang:brigadier resolved to 1.3.11, the only version in Gradle's module cache, but Minecraft 1.21.10 ships 1.3.10. " +
          "To read that one, name its version explicitly in the target."
      ]
    };
    assert.deepEqual(await resolve(), mismatch);
    assert.deepEqual(await resolve(), mismatch, "a repeated call warns again");

    shipped = "1.3.11";
    lookups = 0;
    const same = { value: "com.mojang:brigadier:1.3.11", warnings: [] };
    assert.deepEqual(await resolve(), same);
    assert.deepEqual(await resolve(), same);
    assert.equal(lookups, 1, "a version that needs no warning is cached");
  });
});

/** How long a call would take that waits for a silent host although it should not. */
const METADATA_HOLD_MS = 10_000;
/** Below that by far, and far above what a call without a wait takes on a slow machine. */
const METADATA_SOON_MS = 4_000;

/**
 * A project on Minecraft 1.21.10, which ships Brigadier 1.3.10, with the
 * `cached` versions in Gradle's module cache, and Mojang's metadata host on a real socket.
 * `respond` handles each request to it; `answer` gives the good reply.
 * `resolve` can lower the time that its call may wait.
 */
async function withMetadataHost(
  respond: (response: ServerResponse, answer: () => void, request: number) => void,
  body: (host: {
    resolve: (waitMs?: number) => Promise<{ warnings: string[]; cacheHit: boolean }>;
    lookup: OptionalLookup;
    requests: () => number;
  }) => Promise<void>,
  { cached = ["1.3.11"], listed = "1.21.10", shipped = "1.3.10" } = {}
): Promise<void> {
  const projectPath = await makeHost();
  const home = join(projectPath, ".gradle");
  const target = { kind: "dependency", group: "com.mojang", name: "brigadier" } as const;
  for (const version of cached) {
    await mkdir(join(home, "caches/modules-2/files-2.1/com.mojang/brigadier", version), { recursive: true });
  }
  await writeFile(join(projectPath, "gradle.properties"), "minecraft_version=1.21.10\n");
  let requests = 0;
  const server = createHttpServer((request, response) => {
    requests += 1;
    respond(response, () => response.end(JSON.stringify(
      request.url === "/manifest"
        ? { versions: [{ id: listed, type: "release", url: `${origin}/version` }] }
        : { libraries: [{ name: `com.mojang:brigadier:${shipped}` }] }
    )), requests);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const lookup = new OptionalLookup(METADATA_HOLD_MS);
  try {
    await withEnv({ MCP_VERSION_MANIFEST_URL: `${origin}/manifest` }, () => withGradleUserHome(home, async () => {
      const service = new SourceService(buildTestConfig(projectPath, { fetchTimeoutMs: METADATA_HOLD_MS }), undefined, {
        workspaceContextCache: createWorkspaceContextCache(),
        shippedLibraryLookup: lookup
      });
      await body({
        resolve: (waitMs = METADATA_HOLD_MS) => runInCallScope(new CallScope(waitMs), async () => {
          const { warnings, provenance } = await service.synthesizeDependencyTarget({ projectPath, target }, target);
          return { warnings, cacheHit: provenance.cacheHit };
        }),
        lookup,
        requests: () => requests
      });
    }));
  } finally {
    server.close();
    server.closeAllConnections();
    await lookup.idle();
    await rm(projectPath, { recursive: true, force: true });
  }
}

/** Runs a call against a host that would hold it for METADATA_HOLD_MS. */
async function notHeld<T>(name: string, run: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const value = await run();
  const ms = performance.now() - startedAt;
  assert.ok(ms < METADATA_SOON_MS, `the ${name} call took ${ms} ms`);
  return value;
}

test("silent version metadata delays a dependency once, and the advice appears after it answers", async () => {
  const held: Array<() => void> = [];
  let silent = true;
  await withMetadataHost((_response, answer) => (silent ? held.push(answer) : answer()), async ({ resolve, lookup, requests }) => {
    const first = await notHeld("first", () => resolve(300));
    const second = await notHeld("second", () => resolve());
    assert.equal(requests(), 1);
    assert.deepEqual([first.warnings, second.warnings, second.cacheHit], [[], [], false], "a missing warning is not remembered");

    silent = false;
    for (const answer of held) answer();
    await lookup.idle();
    const { warnings } = await resolve();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /resolved to 1\.3\.11, .* but Minecraft 1\.21\.10 ships 1\.3\.10\./);
    assert.equal(requests(), 2, "metadata in memory is used without a request");
  });
});

test("silent version metadata delays the error for an unresolved version once", async () => {
  await withMetadataHost(() => {}, async ({ resolve, requests }) => {
    const unresolved = expectAppErrorCode(ERROR_CODES.DEPENDENCY_VERSION_UNRESOLVED);
    await notHeld("first", () => assert.rejects(resolve(300), unresolved));
    await notHeld("second", () => assert.rejects(resolve(), unresolved));
    assert.equal(requests(), 1);
  }, { cached: ["1.3.10", "1.3.11"] });
});

test("version metadata is asked again at once after a quick failure, and only once", async () => {
  await withMetadataHost((response, answer, request) => (request === 1 ? response.destroy() : answer()), async ({ resolve, requests }) => {
    assert.equal((await resolve()).warnings.length, 1);
    assert.equal(requests(), 3, "the failed request, its repetition and the version's details");
  });

  await withMetadataHost((response) => response.writeHead(503).end(), async ({ resolve, requests }) => {
    const { warnings, cacheHit } = await resolve();
    assert.deepEqual([warnings, cacheHit], [[], false]);
    assert.equal((await resolve()).cacheHit, false);
    assert.equal(requests(), 2, "the second call asks nothing");
  });
});

test("malformed version metadata neither fails a call nor hides the warning that good metadata gives", async () => {
  const [manifest, details] = [1, 2];
  for (const [malformed, body] of [
    [manifest, "{}"], [manifest, '{"versions":[null]}'], [details, '{"libraries":{}}'], [details, "{}"], [details, "null"]
  ] as const) {
    let broken = true;
    await withMetadataHost((response, answer, request) => (
      broken && request >= malformed ? response.end(body) : answer()
    ), async ({ resolve, lookup }) => {
      for (const call of ["first", "second"]) {
        assert.deepEqual(await resolve(), { warnings: [], cacheHit: false }, `${body}, ${call} call`);
      }
      assert.equal(await lookup.ask("other", METADATA_HOLD_MS, async () => ({ value: "asked", answered: true })), undefined, "suspended");
      broken = false;
      lookup.reset();
      assert.equal((await resolve()).warnings.length, 1, body);
    });
  }
});

test("an answer without advice lets the version be cached, also when Mojang does not list the Minecraft version", async () => {
  for (const variant of [{ listed: "1.21.9" }, { shipped: "1.3.11" }]) {
    await withMetadataHost((_response, answer) => answer(), async ({ resolve, lookup }) => {
      assert.deepEqual((await resolve()).warnings, []);
      assert.equal((await resolve()).cacheHit, true, JSON.stringify(variant));
      assert.equal(await lookup.ask("next", METADATA_HOLD_MS, async () => ({ value: "asked", answered: true })), "asked");
    }, variant);
  }
});

test("a known umbrella property guides ambiguous module resolution without supplying its version", async (t) => {
  const projectPath = await makeHost();
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const home = join(projectPath, ".gradle");
  const service = new SourceService(buildTestConfig(projectPath));
  const target = { kind: "dependency", group: "org.demo.api-pack", name: "part" } as const;
  await writeFile(join(projectPath, "gradle.properties"), "api_pack_version=5.0\n");
  const pom = join(home, "caches/modules-2/files-2.1", target.group, "api-pack/5.0/hash");
  await mkdir(pom, { recursive: true });
  await writeFile(join(pom, "api-pack-5.0.pom"),
    "<dependency><groupId>org.demo.api-pack</groupId><artifactId>part</artifactId><version>3.0</version></dependency>");
  for (const version of ["1.0", "2.0"]) {
    await mkdir(join(home, "caches/modules-2/files-2.1", target.group, target.name, version), { recursive: true });
  }
  await withGradleUserHome(home, async () => {
    await assert.rejects(service.synthesizeDependencyTarget({ projectPath, target }, target),
      (error: Error & { code: string; details: { exampleCalls: { params: unknown }[]; nextAction: string } }) => {
        assert.equal(error.code, ERROR_CODES.DEPENDENCY_VERSION_UNRESOLVED);
        assert.match(error.message, /org\.demo\.api-pack:api-pack:5\.0/);
        assert.match(error.details.nextAction, /can bundle/);
        assert.deepEqual(error.details.exampleCalls.map((call) => call.params), [
          { target: { ...target, name: "api-pack" }, projectPath },
          { target: { ...target, version: "<your-version>" }, projectPath }
        ]);
        return true;
      });
  });
});

test("synthesizeDependencyTarget rejects unsafe explicit version tokens", async () => {
  const host = await makeHost();
  const service = new SourceService(buildTestConfig(host)) as unknown as AnySourceService;

  for (const badVersion of ["../1.0", "1.0/etc", "1.0\\bad", "..", "1\\0bad"]) {
    await assert.rejects(
      () =>
        service.synthesizeDependencyTarget(
          { target: { kind: "dependency" } },
          { kind: "dependency", group: "g.example", name: "lib", version: badVersion }
        ),
      (err: Error & { code?: string; details?: { fieldErrors?: Array<{ path?: string }> } }) => {
        assert.equal(err.code, ERROR_CODES.INVALID_INPUT);
        assert.equal(err.details?.fieldErrors?.[0]?.path, "target.version");
        return true;
      }
    );
  }
});

test("synthesizeDependencyTarget rejects path traversal characters in group/name", async () => {
  const host = await makeHost();
  const service = new SourceService(buildTestConfig(host)) as unknown as AnySourceService;

  await assert.rejects(
    () =>
      service.synthesizeDependencyTarget(
        { target: { kind: "dependency" } },
        { kind: "dependency", group: "../etc", name: "passwd", version: "1.0.0" }
      ),
    expectAppErrorCode(ERROR_CODES.INVALID_INPUT)
  );
});

test("synthesizeDependencyTarget rejects empty group or name with INVALID_INPUT", async () => {
  const host = await makeHost();
  const service = new SourceService(buildTestConfig(host)) as unknown as AnySourceService;

  // group/name emptiness is checked before the version safety check, so a valid
  // version still surfaces the missing-coordinate field error.
  const cases: Array<{ group: string; name: string; expectedPath: string }> = [
    { group: "", name: "architectury", expectedPath: "target.group" },
    { group: "   ", name: "architectury", expectedPath: "target.group" },
    { group: "dev.architectury", name: "", expectedPath: "target.name" }
  ];

  for (const { group, name, expectedPath } of cases) {
    await assert.rejects(
      () =>
        service.synthesizeDependencyTarget(
          { target: { kind: "dependency" } },
          { kind: "dependency", group, name, version: "1.0.0" }
        ),
      (err: Error & { code?: string; details?: { fieldErrors?: Array<{ path?: string }> } }) => {
        assert.equal(err.code, ERROR_CODES.INVALID_INPUT);
        assert.equal(err.details?.fieldErrors?.[0]?.path, expectedPath);
        return true;
      }
    );
  }
});

test("synthesizeDependencyTarget rejects when versionFromProject=false and no version is given", async () => {
  const host = await makeHost();
  const service = new SourceService(buildTestConfig(host)) as unknown as AnySourceService;

  await assert.rejects(
    () =>
      service.synthesizeDependencyTarget(
        { target: { kind: "dependency" } },
        {
          kind: "dependency",
          group: "dev.architectury",
          name: "architectury",
          versionFromProject: false
        }
      ),
    (err: Error & { code?: string; details?: { fieldErrors?: Array<{ path?: string }> } }) => {
      assert.equal(err.code, ERROR_CODES.INVALID_INPUT);
      assert.equal(err.details?.fieldErrors?.[0]?.path, "target.version");
      return true;
    }
  );
});

test("synthesizeDependencyTarget reuses WorkspaceContextCache on subsequent calls", async () => {
  const fakeGradleHome = await mkdtemp(join(tmpdir(), "fake-gradle-cached-"));
  const cacheDir = join(
    fakeGradleHome,
    "caches",
    "modules-2",
    "files-2.1",
    "g.example",
    "lib"
  );
  await mkdir(cacheDir, { recursive: true });
  await mkdir(join(cacheDir, "1.0.0"), { recursive: true });

  const project = await mkdtemp(join(tmpdir(), "dep-target-cache-"));
  const host = await makeHost();

  await withGradleUserHome(fakeGradleHome, async () => {
    const cache = createWorkspaceContextCache();
    const service = new SourceService(
      buildTestConfig(host),
      undefined,
      { workspaceContextCache: cache }
    ) as unknown as AnySourceService;

    const first = (await service.synthesizeDependencyTarget(
      { target: { kind: "dependency" }, projectPath: project },
      { kind: "dependency", group: "g.example", name: "lib" }
    )) as { provenance: { cacheHit: boolean } };
    const second = (await service.synthesizeDependencyTarget(
      { target: { kind: "dependency" }, projectPath: project },
      { kind: "dependency", group: "g.example", name: "lib" }
    )) as { provenance: { cacheHit: boolean } };

    assert.equal(first.provenance.cacheHit, false);
    assert.equal(second.provenance.cacheHit, true);
  });
});

test("synthesizeDependencyTarget rejects target.kind=dependency when DEPENDENCY_TARGET_OFF is set", async () => {
  await withEnv({ DEPENDENCY_TARGET_OFF: "1" }, async () => {
    const host = await makeHost();
    const service = new SourceService(buildTestConfig(host)) as unknown as AnySourceService;

    await assert.rejects(
      () =>
        service.synthesizeDependencyTarget(
          { target: { kind: "dependency" } },
          { kind: "dependency", group: "g", name: "n", version: "1.0.0" }
        ),
      expectAppErrorCode(ERROR_CODES.INVALID_INPUT)
    );
  });
});

test("synthesizeDependencyTarget tries the de-duplicated property keys for a hyphen-less name", async () => {
  const project = await mkdtemp(join(tmpdir(), "dep-target-keys-"));
  const fakeGradleHome = await mkdtemp(join(tmpdir(), "fake-gradle-keys-"));
  await writeFile(join(project, "gradle.properties"), "# none\n", "utf8");
  const host = await makeHost();

  await withGradleUserHome(fakeGradleHome, async () => {
    const service = new SourceService(
      buildTestConfig(host),
      undefined,
      { workspaceContextCache: createWorkspaceContextCache() }
    ) as unknown as AnySourceService;

    await assert.rejects(
      () =>
        service.synthesizeDependencyTarget(
          { target: { kind: "dependency" }, projectPath: project },
          { kind: "dependency", group: "dev.architectury", name: "architectury" }
        ),
      (err: Error & { details?: { attempts?: string[] } }) => {
        const props = (err.details?.attempts ?? []).filter((entry) => entry.startsWith("gradle.properties:"));
        assert.deepEqual(props, [
          "gradle.properties:architectury_version",
          "gradle.properties:architecturyVersion",
          "gradle.properties:architectury_architectury_version",
          "gradle.properties:architecturyArchitecturyVersion"
        ]);
        return true;
      }
    );
  });
});

test("synthesizeDependencyTarget carries umbrella POM adoption provenance to the coordinate target", async () => {
  const project = await mkdtemp(join(tmpdir(), "dep-target-pom-adopt-"));
  await writeFile(join(project, "gradle.properties"), "fabric_api_version=0.131.0\n", "utf8");
  const fakeGradleHome = await mkdtemp(join(tmpdir(), "fake-gradle-target-pom-"));
  const modulesRoot = join(fakeGradleHome, "caches", "modules-2", "files-2.1", "net.fabricmc.fabric-api");
  for (const version of ["2.0.5+06488ac19c", "2.0.5+06488ac19e"]) {
    await mkdir(join(modulesRoot, "fabric-screen-handler-api-v1", version), { recursive: true });
  }
  const pomDir = join(modulesRoot, "fabric-api", "0.131.0", "0f148680b920d01cbdca2111");
  await mkdir(pomDir, { recursive: true });
  await writeFile(
    join(pomDir, "fabric-api-0.131.0.pom"),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<project>",
      "  <dependencies>",
      "    <dependency>",
      "      <groupId>net.fabricmc.fabric-api</groupId>",
      "      <artifactId>fabric-screen-handler-api-v1</artifactId>",
      "      <version>2.0.5+06488ac19e</version>",
      "    </dependency>",
      "  </dependencies>",
      "</project>",
      ""
    ].join("\n"),
    "utf8"
  );
  const host = await makeHost();

  await withGradleUserHome(fakeGradleHome, async () => {
    const service = new SourceService(
      buildTestConfig(host),
      undefined,
      { workspaceContextCache: createWorkspaceContextCache() }
    ) as unknown as AnySourceService;

    const synthesized = (await service.synthesizeDependencyTarget(
      { target: { kind: "dependency" }, projectPath: project },
      { kind: "dependency", group: "net.fabricmc.fabric-api", name: "fabric-screen-handler-api-v1" }
    )) as {
      target: { kind: string; value: string };
      provenance: {
        resolvedVersion: string;
        source: string;
        submoduleVersionSource?: string;
        candidatesSeen?: string[];
      };
    };

    assert.equal(synthesized.target.kind, "coordinate");
    assert.equal(
      synthesized.target.value,
      "net.fabricmc.fabric-api:fabric-screen-handler-api-v1:2.0.5+06488ac19e"
    );
    assert.equal(synthesized.provenance.submoduleVersionSource, "umbrella-pom");
    assert.match(synthesized.provenance.source, /^umbrella-pom:/);

    // Upgrading a dependency-only cache entry to a full workspace context
    // must retain the POM as an input to the cached submodule version.
    await service.loadOrDetectWorkspaceContext(project);
    const target = { kind: "dependency", group: "net.fabricmc.fabric-api", name: "fabric-screen-handler-api-v1" };
    const lookup = () => service.synthesizeDependencyTarget({ target, projectPath: project }, target);
    assert.equal((await lookup()).provenance.cacheHit, true);
    const pom = join(pomDir, "fabric-api-0.131.0.pom");
    await writeFile(pom, (await readFile(pom, "utf8")).replace("06488ac19e", "06488ac19c"));
    await utimes(pom, 1700000000, 1700000000);
    assert.equal((await lookup()).target.value, "net.fabricmc.fabric-api:fabric-screen-handler-api-v1:2.0.5+06488ac19c");
  });
});

test("get-class-members accepts and dispatches a dependency target", async () => {
  // Schema-level: the source-lookup tools accept a dependency target verbatim.
  const { getClassMembersSchema } = await import("../../src/tool-schemas.ts");
  const parsed = getClassMembersSchema.parse({
    className: "net.fabricmc.fabric.api.event.player.UseEntityCallback",
    target: {
      kind: "dependency",
      group: "net.fabricmc.fabric-api",
      name: "fabric-api",
      versionFromProject: true
    }
  });
  assert.deepEqual(parsed.target, {
    kind: "dependency",
    group: "net.fabricmc.fabric-api",
    name: "fabric-api",
    versionFromProject: true
  });

  // Dispatch-level: getClassMembers forwards the dependency target to resolveArtifact.
  const root = await mkdtemp(join(tmpdir(), "dep-target-dispatch-"));
  const service = new SourceService(buildTestConfig(root));
  let seenTarget: unknown;
  (service as unknown as { resolveArtifact: unknown }).resolveArtifact = async (
    input: { target: unknown }
  ) => {
    seenTarget = input.target;
    throw new Error("stop-after-resolve");
  };

  await assert.rejects(
    service.getClassMembers({
      className: "net.fabricmc.fabric.api.event.player.UseEntityCallback",
      target: {
        kind: "dependency",
        group: "net.fabricmc.fabric-api",
        name: "fabric-api",
        versionFromProject: true
      }
    }),
    /stop-after-resolve/
  );
  assert.deepEqual(seenTarget, {
    kind: "dependency",
    group: "net.fabricmc.fabric-api",
    name: "fabric-api",
    versionFromProject: true
  });
});

test("get-class-members reports unknown minecraftVersion for a dependency artifact", async () => {
  // Regression: the response context used to carry a plausible-but-wrong
  // Minecraft version for dependency artifacts. Two independent sources were
  // wrong - the jar path heuristic (which greps the Gradle cache constant
  // "2.1" out of ".../files-2.1/...") and the resolver's `version` (which for
  // a dependency is the artifact's OWN coordinate version). Both must yield
  // the "unknown" sentinel instead.
  const root = await mkdtemp(join(tmpdir(), "dep-target-context-"));
  const cacheDir = join(
    root,
    "modules-2",
    "files-2.1",
    "net.fabricmc.fabric-api",
    "fabric-gametest-api-v1",
    "4.0.21+4a7fa0819e",
    "0123456789abcdef"
  );
  await mkdir(cacheDir, { recursive: true });
  const jarPath = join(cacheDir, "fabric-gametest-api-v1-4.0.21+4a7fa0819e.jar");
  await createJar(jarPath, {
    "net/fabricmc/fabric/api/gametest/v1/FabricGameTest.class": buildClassFile({
      internalName: "net/fabricmc/fabric/api/gametest/v1/FabricGameTest",
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "invokeTestMethod", descriptor: "()V", accessFlags: 0x0001 }
      ]
    })
  });

  const service = new SourceService(buildTestConfig(root));
  (service as unknown as { resolveArtifact: unknown }).resolveArtifact = async () => ({
    artifactId: "dep-artifact",
    artifactAlias: "fabric-gametest-api-v1",
    origin: "local-m2" as const,
    isDecompiled: false,
    binaryJarPath: jarPath,
    coordinate: "net.fabricmc.fabric-api:fabric-gametest-api-v1:4.0.21+4a7fa0819e",
    version: "4.0.21+4a7fa0819e",
    requestedMapping: "obfuscated" as const,
    mappingApplied: "obfuscated" as const,
    provenance: {
      dependencyResolution: {
        group: "net.fabricmc.fabric-api",
        name: "fabric-gametest-api-v1",
        resolvedVersion: "4.0.21+4a7fa0819e",
        source: "gradle-cache",
        cacheHit: true
      }
    },
    qualityFlags: [],
    artifactContents: { hasSources: false, hasBinary: true },
    warnings: []
  });

  const result = await service.getClassMembers({
    className: "net.fabricmc.fabric.api.gametest.v1.FabricGameTest",
    mapping: "obfuscated",
    target: {
      kind: "dependency",
      group: "net.fabricmc.fabric-api",
      name: "fabric-gametest-api-v1",
      versionFromProject: true
    }
  });

  assert.equal(result.context.minecraftVersion, "unknown");
  // The dependency's own coordinate version must not leak in as a substitute.
  assert.notEqual(result.context.minecraftVersion, "4.0.21+4a7fa0819e");
  assert.notEqual(result.context.minecraftVersion, "2.1");
  assert.ok(result.counts.total > 0, "expected members to be read from the dependency jar");
});

// The three tests below pin the ROUTE-INVARIANCE of that "is this a dependency?"
// decision. The signal it originally used, `provenance.dependencyResolution`, is
// written only when the same resolveArtifact call handled a `kind:"dependency"`
// target -- yet synthesizeDependencyTarget rewrites such a target into a
// `kind:"coordinate"` one before provenance is built, so the artifact a dependency
// target persists is indistinguishable from one reached by naming the same Maven
// coordinate directly. Reaching the same jar by coordinate, or reusing an already
// resolved one by artifactId, therefore got the vanilla answer and the vanilla
// garbage version with it.
test("get-class-members reports unknown minecraftVersion for a dependency reached by a coordinate target", async () => {
  const root = await mkdtemp(join(tmpdir(), "dep-target-coordinate-context-"));
  const cacheDir = join(
    root,
    "modules-2",
    "files-2.1",
    "net.fabricmc.fabric-api",
    "fabric-gametest-api-v1",
    "4.0.21+4a7fa0819e",
    "0123456789abcdef"
  );
  await mkdir(cacheDir, { recursive: true });
  const jarPath = join(cacheDir, "fabric-gametest-api-v1-4.0.21+4a7fa0819e.jar");
  const className = "net.fabricmc.fabric.api.gametest.v1.FabricGameTest";
  await createJar(jarPath, {
    "net/fabricmc/fabric/api/gametest/v1/FabricGameTest.class": buildClassFile({
      internalName: "net/fabricmc/fabric/api/gametest/v1/FabricGameTest",
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "invokeTestMethod", descriptor: "()V", accessFlags: 0x0001 }
      ]
    })
  });

  const service = new SourceService(buildTestConfig(root));

  // The path read declines this Gradle-cache path outright, so the coordinate is
  // what the assertions below actually exercise: with no path-derived version to
  // report, the resolver's own `version` is substituted unless the artifact is
  // recognized as a dependency, and the response then carries the library's
  // release number.
  const unguarded = await service.explorerService.getSignature({ jarPath, fqn: className });
  assert.equal(unguarded.context.minecraftVersion, "unknown");

  const coordinate = "net.fabricmc.fabric-api:fabric-gametest-api-v1:4.0.21+4a7fa0819e";
  (service as unknown as { resolveArtifact: unknown }).resolveArtifact = async () => ({
    artifactId: "dep-artifact-by-coordinate",
    artifactAlias: "fabric-gametest-api-v1",
    origin: "local-m2" as const,
    isDecompiled: false,
    binaryJarPath: jarPath,
    coordinate,
    version: "4.0.21+4a7fa0819e",
    requestedMapping: "obfuscated" as const,
    mappingApplied: "obfuscated" as const,
    // A coordinate target carries NO dependencyResolution -- this is exactly the
    // provenance a dependency target persists once its target has been rewritten.
    provenance: {
      target: { kind: "coordinate", value: coordinate },
      resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-m2", binaryJarPath: jarPath, coordinate },
      transformChain: []
    },
    qualityFlags: [],
    artifactContents: { hasSources: false, hasBinary: true },
    warnings: []
  });

  const result = await service.getClassMembers({
    className,
    mapping: "obfuscated",
    target: { kind: "coordinate", value: coordinate }
  });

  assert.equal(result.context.minecraftVersion, "unknown");
  assert.notEqual(result.context.minecraftVersion, "2.1");
  assert.notEqual(result.context.minecraftVersion, "4.0.21+4a7fa0819e");
  assert.ok(result.counts.total > 0, "expected members to be read from the dependency jar");
});

test("get-class-members reports unknown minecraftVersion when a dependency artifact is reused by artifactId", async () => {
  const root = await mkdtemp(join(tmpdir(), "dep-target-reuse-context-"));
  const cacheDir = join(
    root,
    "modules-2",
    "files-2.1",
    "net.fabricmc.fabric-api",
    "fabric-gametest-api-v1",
    "4.0.21+4a7fa0819e",
    "0123456789abcdef"
  );
  await mkdir(cacheDir, { recursive: true });
  const jarPath = join(cacheDir, "fabric-gametest-api-v1-4.0.21+4a7fa0819e.jar");
  const className = "net.fabricmc.fabric.api.gametest.v1.FabricGameTest";
  await createJar(jarPath, {
    "net/fabricmc/fabric/api/gametest/v1/FabricGameTest.class": buildClassFile({
      internalName: "net/fabricmc/fabric/api/gametest/v1/FabricGameTest",
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "invokeTestMethod", descriptor: "()V", accessFlags: 0x0001 }
      ]
    })
  });

  const service = new SourceService(buildTestConfig(root));

  const unguarded = await service.explorerService.getSignature({ jarPath, fqn: className });
  assert.equal(unguarded.context.minecraftVersion, "unknown");

  const coordinate = "net.fabricmc.fabric-api:fabric-gametest-api-v1:4.0.21+4a7fa0819e";
  seedIndexedArtifact(service, {
    artifactId: "dep-artifact-reused",
    origin: "local-m2",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    qualityFlags: [],
    files: [],
    symbols: [],
    version: "4.0.21+4a7fa0819e",
    binaryJarPath: jarPath,
    provenance: {
      target: { kind: "coordinate", value: coordinate },
      resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-m2", binaryJarPath: jarPath, coordinate },
      transformChain: []
    }
  });

  const result = await service.getClassMembers({
    className,
    mapping: "obfuscated",
    artifactId: "dep-artifact-reused"
  });

  assert.equal(result.context.minecraftVersion, "unknown");
  assert.notEqual(result.context.minecraftVersion, "2.1");
  assert.notEqual(result.context.minecraftVersion, "4.0.21+4a7fa0819e");
  assert.ok(result.counts.total > 0, "expected members to be read from the dependency jar");
});

test("get-class-members still reports a Minecraft version for a vanilla artifact with no coordinate", async () => {
  // Negative control for the two tests above: a vanilla artifact carries no
  // coordinate at all, so the coordinate-based test must leave its path-derived
  // Minecraft version alone rather than blanking every artifact to "unknown".
  const root = await mkdtemp(join(tmpdir(), "dep-target-vanilla-context-"));
  const versionDir = join(root, "versions", "1.21.10");
  await mkdir(versionDir, { recursive: true });
  const jarPath = join(versionDir, "1.21.10.jar");
  const className = "net.minecraft.client.Minecraft";
  await createJar(jarPath, {
    "net/minecraft/client/Minecraft.class": buildClassFile({
      internalName: "net/minecraft/client/Minecraft",
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "tick", descriptor: "()V", accessFlags: 0x0001 }
      ]
    })
  });

  const service = new SourceService(buildTestConfig(root));
  seedIndexedArtifact(service, {
    artifactId: "vanilla-artifact",
    origin: "local-jar",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    qualityFlags: [],
    files: [],
    symbols: [],
    version: "1.21.10",
    binaryJarPath: jarPath,
    provenance: {
      target: { kind: "jar", value: jarPath },
      resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-jar", binaryJarPath: jarPath, version: "1.21.10" },
      transformChain: []
    }
  });

  const result = await service.getClassMembers({
    className,
    mapping: "obfuscated",
    artifactId: "vanilla-artifact"
  });

  assert.equal(result.context.minecraftVersion, "1.21.10");
  assert.ok(result.counts.total > 0, "expected members to be read from the vanilla jar");
});

// `net.minecraft` is not a Minecraft-only group. Mojang publishes ordinary
// libraries under it - `net.minecraft:launchwrapper:1.12` has been on
// libraries.minecraft.net for years - so judging "is this the Minecraft runtime?"
// by the group alone read such a library as the runtime: its own release number
// was reported as a Minecraft version, and a class miss inside it was answered
// with a "retry with mapping=mojang" hint that could not help. The artifactId has
// to be read too, and by ONE shared rule: the same question is asked in opposite
// polarity by the dependency check and by the resolver's obfuscation gate, and
// answering it differently in the two places is how the two drifted apart.
test("coordinateNamesMinecraftRuntime accepts the runtime artifacts and rejects libraries sharing the group", async () => {
  const { coordinateNamesMinecraftRuntime } = await import("../../src/source/artifact-resolver.ts");

  // The published runtime jars, and the Loom-staged jars named elsewhere in the
  // resolver - all of the latter start with "minecraft".
  for (const coordinate of [
    "net.minecraft:client:1.21.10",
    "net.minecraft:server:1.21.10",
    "net.minecraft:minecraft-merged:1.21.10",
    "net.minecraft:minecraft-common:1.21.10",
    "net.minecraft:minecraft-clientonly:1.21.10",
    "net.minecraft:minecraft-client:1.21.10",
    "net.minecraft:minecraft-server:1.21.10"
  ]) {
    assert.equal(coordinateNamesMinecraftRuntime(coordinate), true, coordinate);
  }

  for (const coordinate of [
    // A real library Mojang publishes under Minecraft's own group.
    "net.minecraft:launchwrapper:1.12",
    // Right group, unrelated artifact.
    "net.minecraft:realms:1.10.22",
    // Right artifact name, different group.
    "com.example:client:1.21.10",
    "org.jetbrains:annotations:26.0.2",
    // Unparseable: cannot be SHOWN to name the runtime, so it does not.
    "not-a-coordinate",
    ""
  ]) {
    assert.equal(coordinateNamesMinecraftRuntime(coordinate), false, coordinate);
  }
});

test("get-class-members reports unknown minecraftVersion for a library published under the net.minecraft group", async () => {
  const root = await mkdtemp(join(tmpdir(), "dep-target-mc-group-library-"));
  // The launcher's own library layout, which is where this jar really lives -
  // deliberately NOT a dependency cache, so the coordinate is the only thing
  // that can tell this apart from the Minecraft runtime.
  const libDir = join(root, "libraries", "net", "minecraft", "launchwrapper", "1.12");
  await mkdir(libDir, { recursive: true });
  const jarPath = join(libDir, "launchwrapper-1.12.jar");
  const className = "net.minecraft.launchwrapper.Launch";
  await createJar(jarPath, {
    "net/minecraft/launchwrapper/Launch.class": buildClassFile({
      internalName: "net/minecraft/launchwrapper/Launch",
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "launch", descriptor: "()V", accessFlags: 0x0001 }
      ]
    })
  });

  const service = new SourceService(buildTestConfig(root));
  const coordinate = "net.minecraft:launchwrapper:1.12";
  (service as unknown as { resolveArtifact: unknown }).resolveArtifact = async () => ({
    artifactId: "launchwrapper-artifact",
    artifactAlias: "launchwrapper",
    origin: "local-m2" as const,
    isDecompiled: false,
    binaryJarPath: jarPath,
    coordinate,
    version: "1.12",
    requestedMapping: "obfuscated" as const,
    mappingApplied: "obfuscated" as const,
    provenance: {
      target: { kind: "coordinate", value: coordinate },
      resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-m2", binaryJarPath: jarPath, coordinate },
      transformChain: []
    },
    qualityFlags: [],
    artifactContents: { hasSources: false, hasBinary: true },
    warnings: []
  });

  const result = await service.getClassMembers({
    className,
    mapping: "obfuscated",
    target: { kind: "coordinate", value: coordinate }
  });

  assert.equal(result.context.minecraftVersion, "unknown");
  assert.notEqual(result.context.minecraftVersion, "1.12", "1.12 is launchwrapper's release, not Minecraft's");
  assert.ok(result.counts.total > 0, "expected members to be read from the library jar");
});

test("get-class-members still reports a Minecraft version for the net.minecraft runtime coordinate", async () => {
  // The control that keeps the fix above from over-applying: net.minecraft:client
  // really is the Minecraft runtime, so its version segment really is Minecraft's
  // and the response must keep reporting it.
  const root = await mkdtemp(join(tmpdir(), "dep-target-mc-group-runtime-"));
  const versionDir = join(root, "versions", "1.21.10");
  await mkdir(versionDir, { recursive: true });
  const jarPath = join(versionDir, "client-1.21.10.jar");
  const className = "net.minecraft.client.Minecraft";
  await createJar(jarPath, {
    "net/minecraft/client/Minecraft.class": buildClassFile({
      internalName: "net/minecraft/client/Minecraft",
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "tick", descriptor: "()V", accessFlags: 0x0001 }
      ]
    })
  });

  const service = new SourceService(buildTestConfig(root));
  const coordinate = "net.minecraft:client:1.21.10";
  (service as unknown as { resolveArtifact: unknown }).resolveArtifact = async () => ({
    artifactId: "minecraft-client-artifact",
    artifactAlias: "client",
    origin: "local-m2" as const,
    isDecompiled: false,
    binaryJarPath: jarPath,
    coordinate,
    version: "1.21.10",
    requestedMapping: "obfuscated" as const,
    mappingApplied: "obfuscated" as const,
    provenance: {
      target: { kind: "coordinate", value: coordinate },
      resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-m2", binaryJarPath: jarPath, coordinate },
      transformChain: []
    },
    qualityFlags: [],
    artifactContents: { hasSources: false, hasBinary: true },
    warnings: []
  });

  const result = await service.getClassMembers({
    className,
    mapping: "obfuscated",
    target: { kind: "coordinate", value: coordinate }
  });

  assert.equal(result.context.minecraftVersion, "1.21.10");
  assert.ok(result.counts.total > 0, "expected members to be read from the runtime jar");
});

test("resolveArtifact does not read a net.minecraft library's own version as an unobfuscated Minecraft runtime", async () => {
  // The other half of the same rule, on the resolver's obfuscation gate. The
  // version here is chosen to make the difference observable: only a version that
  // parses as a modern (unobfuscated) Minecraft release reaches the pass-through
  // this gate protects, and reading a library's release number as one reports
  // mappingApplied="mojang" for a remap that never happened.
  const root = await mkdtemp(join(tmpdir(), "dep-target-mc-group-unobf-"));
  const binaryJarPath = join(
    root,
    "m2",
    "net",
    "minecraft",
    "launchwrapper",
    "26.1",
    "launchwrapper-26.1.jar"
  );
  await createJar(binaryJarPath, {
    "net/minecraft/launchwrapper/Launch.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
  });

  const service = new SourceService(buildTestConfig(root));
  (service as unknown as { ingestIfNeeded: (resolved: unknown) => Promise<void> }).ingestIfNeeded =
    async () => {};

  await assert.rejects(
    service.resolveArtifact({
      target: { kind: "coordinate", value: "net.minecraft:launchwrapper:26.1" },
      mapping: "mojang"
    }),
    expectAppErrorCode(ERROR_CODES.MAPPING_NOT_APPLIED)
  );
});

test("get-class-members reports unknown minecraftVersion for a dependency jar named directly by its cache path", async () => {
  // A jar target carries no coordinate and no dependency marker, so the path is
  // the only evidence there is - and a Gradle cache path's leading number belongs
  // to the cache layout ("files-2.1"), not to Minecraft.
  const root = await mkdtemp(join(tmpdir(), "dep-target-jar-path-"));
  const cacheDir = join(
    root,
    "caches",
    "modules-2",
    "files-2.1",
    "net.fabricmc.fabric-api",
    "fabric-gametest-api-v1",
    "4.0.21+4a7fa0819e",
    "0123456789abcdef"
  );
  await mkdir(cacheDir, { recursive: true });
  const jarPath = join(cacheDir, "fabric-gametest-api-v1-4.0.21+4a7fa0819e.jar");
  const className = "net.fabricmc.fabric.api.gametest.v1.FabricGameTest";
  await createJar(jarPath, {
    "net/fabricmc/fabric/api/gametest/v1/FabricGameTest.class": buildClassFile({
      internalName: "net/fabricmc/fabric/api/gametest/v1/FabricGameTest",
      methods: [
        { name: "<init>", descriptor: "()V", accessFlags: 0x0001 },
        { name: "invokeTestMethod", descriptor: "()V", accessFlags: 0x0001 }
      ]
    })
  });

  const service = new SourceService(buildTestConfig(root));
  // Exactly what the jar branch of source resolution records for this target:
  // a binary jar path, and no coordinate, version or dependency marker to judge by.
  (service as unknown as { resolveArtifact: unknown }).resolveArtifact = async () => ({
    artifactId: "jar-target-artifact",
    origin: "local-jar" as const,
    isDecompiled: false,
    binaryJarPath: jarPath,
    requestedMapping: "obfuscated" as const,
    mappingApplied: "obfuscated" as const,
    provenance: {
      target: { kind: "jar", value: jarPath },
      resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-jar", binaryJarPath: jarPath },
      transformChain: []
    },
    qualityFlags: [],
    artifactContents: { hasSources: false, hasBinary: true },
    warnings: []
  });

  const result = await service.getClassMembers({
    className,
    mapping: "obfuscated",
    target: { kind: "jar", value: jarPath }
  });

  assert.equal(result.context.minecraftVersion, "unknown");
  assert.notEqual(result.context.minecraftVersion, "2.1");
  assert.ok(result.counts.total > 0, "expected members to be read from the dependency jar");
});

// --- group/name validation runs before the version probe ---------------------

type ProbeSpyService = AnySourceService & {
  workspaceMappingService: {
    detectDependencyVersion: (projectPath: string, group: string, name: string) => Promise<unknown>;
  };
};

test("synthesizeDependencyTarget refuses an unsafe group/name BEFORE the version probe runs", async () => {
  // The finding this pins: a `dependency` target without an explicit version
  // reaches `detectDependencyVersion` - which builds
  // `<gradle-home>/caches/modules-2/files-2.1/<group>/<name>` and lists it -
  // BEFORE the coordinate it will synthesise is ever parsed. Rejecting the
  // coordinate afterwards cannot un-read a directory, and the entry names that
  // listing found travel back to the caller in `candidatesSeen`.
  //
  // So the assertion is not "an error was raised" but "the probe was never
  // called". The stub below is the only thing on this route that touches the
  // filesystem for the cache, so a call count of zero is the absence of the
  // read itself.
  const host = await makeHost();
  const project = await mkdtemp(join(tmpdir(), "dep-target-probe-order-"));
  const service = new SourceService(
    buildTestConfig(host),
    undefined,
    { workspaceContextCache: createWorkspaceContextCache() }
  ) as unknown as ProbeSpyService;

  let probes: Array<[string, string]> = [];
  service.workspaceMappingService = {
    detectDependencyVersion: async (_projectPath: string, group: string, name: string) => {
      probes.push([group, name]);
      return { resolved: true, version: "1.0.0", source: "stub", candidatesSeen: [], attempts: [] };
    }
  };

  // Control first: a well-formed dependency DOES reach the probe, so a count of
  // zero below means the guard stopped it and not that the route never probes.
  await service.synthesizeDependencyTarget(
    { target: { kind: "dependency" }, projectPath: project },
    { kind: "dependency", group: "dev.architectury", name: "architectury" }
  );
  assert.deepEqual(probes, [["dev.architectury", "architectury"]], "control: the probe must run for a valid dependency");

  probes = [];
  const hostile: ReadonlyArray<readonly [string, string]> = [
    // Neither of these carries '/', '\\', '..' or NUL - the exact characters
    // the old blocklist named - yet `path.resolve(root, ..., "D:", ".")` is
    // drive-relative on Windows and lands off the cache root.
    ["D:", "."],
    ["C:", "lib"],
    ["g.example", "."],
    [".hidden", "lib"],
    ["g.example", ".config"],
    // A colon would also break the `group:name:version` coordinate this route
    // synthesises, so it was never a usable input either way.
    ["g:x", "lib"],
    ["g example", "lib"],
    ["g.example", "lib name"],
    ["g\u0000x", "lib"],
    ["../etc", "passwd"]
  ];

  for (const [group, name] of hostile) {
    await assert.rejects(
      () =>
        service.synthesizeDependencyTarget(
          { target: { kind: "dependency" }, projectPath: project },
          { kind: "dependency", group, name }
        ),
      (err: Error & { code?: string; details?: { fieldErrors?: Array<{ path?: string }> } }) => {
        assert.equal(err.code, ERROR_CODES.INVALID_INPUT);
        assert.ok(
          ["target.group", "target.name"].includes(err.details?.fieldErrors?.[0]?.path ?? ""),
          `the error must name the offending field for ${JSON.stringify([group, name])}`
        );
        return true;
      },
      `expected reject for ${JSON.stringify([group, name])}`
    );
  }

  assert.deepEqual(probes, [], "no filesystem probe may run on behalf of a rejected group/name");
});

test("synthesizeDependencyTarget trims an explicit version before validating it", async () => {
  // The routes disagreed here: `parseCoordinate` trims each segment and then
  // checks it, while this route checked first, so `" 1.0 "` named the same
  // artifact on one route and was an error on the other.
  const host = await makeHost();
  const service = new SourceService(buildTestConfig(host)) as unknown as AnySourceService;

  const padded = (await service.synthesizeDependencyTarget(
    { target: { kind: "dependency" } },
    { kind: "dependency", group: "dev.architectury", name: "architectury", version: "  13.0.0  " }
  )) as { target: { value: string }; provenance: { resolvedVersion: string } };

  assert.equal(padded.target.value, "dev.architectury:architectury:13.0.0");
  assert.equal(padded.provenance.resolvedVersion, "13.0.0");

  // And the space allowance is shared with the coordinate route, so a published
  // Yarn pre-release build resolves from either direction.
  const spaced = (await service.synthesizeDependencyTarget(
    { target: { kind: "dependency" } },
    { kind: "dependency", group: "net.fabricmc", name: "yarn", version: "1.14 Pre-Release 1+build.10" }
  )) as { target: { value: string } };

  assert.equal(spaced.target.value, "net.fabricmc:yarn:1.14 Pre-Release 1+build.10");
  assert.equal(
    parseCoordinate(spaced.target.value).version,
    "1.14 Pre-Release 1+build.10",
    "the coordinate this route synthesises must survive the parser it is handed to"
  );
});

test("a cached property reference tracks overrides between the script and the root", async (t) => {
  const projectPath = await makeHost();
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const home = join(projectPath, ".gradle");
  const client = join(projectPath, "client");
  const nested = join(client, "nested");
  await mkdir(nested, { recursive: true });
  await mkdir(join(home, "caches/modules-2/files-2.1/org.demo/lib/3.0"), { recursive: true });
  await writeFile(join(projectPath, "gradle.properties"), "release=1.0\n");
  await writeFile(join(nested, "build.gradle.kts"), 'implementation("org.demo:lib:${release}")');
  const service = new SourceService(buildTestConfig(projectPath));
  const target = { kind: "dependency", group: "org.demo", name: "lib" } as const;
  const lookup = () => service.synthesizeDependencyTarget({ projectPath, target }, target);
  await withGradleUserHome(home, async () => {
    for (const dir of [client, nested]) {
      assert.equal((await lookup()).target.value, "org.demo:lib:1.0");
      assert.equal((await lookup()).provenance.cacheHit, true);
      const file = join(dir, "gradle.properties");
      await writeFile(file, "release=2.0\n");
      assert.equal((await lookup()).target.value, "org.demo:lib:3.0");
      await writeFile(file, "unrelated=2.0\n");
      assert.equal((await lookup()).target.value, "org.demo:lib:1.0");
    }
  });
});

test("a subproject repeating the root property still supplies the declared version", async (t) => {
  const projectPath = await makeHost();
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const client = join(projectPath, "client");
  await mkdir(client);
  await writeFile(join(projectPath, "gradle.properties"), "deps.lib=1.0\n");
  await writeFile(join(client, "gradle.properties"), "deps.lib: 1.0\n");
  await writeFile(join(client, "build.gradle.kts"), 'implementation("org.demo:lib:${property("deps.lib")}")');
  const service = new SourceService(buildTestConfig(projectPath));
  const target = { kind: "dependency", group: "org.demo", name: "lib" } as const;
  await withGradleUserHome(join(projectPath, ".gradle"), async () => {
    const result = await service.synthesizeDependencyTarget({ projectPath, target }, target);
    assert.equal(result.target.value, "org.demo:lib:1.0");
  });
});
