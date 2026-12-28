import assert from "node:assert/strict";
import { expectAppErrorCode } from "../helpers/expect-app-error.ts";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { ERROR_CODES } from "../../src/errors.ts";
import { defaultDownloadPath } from "../../src/repo-downloader.ts";
import { buildTestConfig as _buildTestConfig } from "../helpers/test-config.ts";
import { isUnobfuscatedVersion, VersionService } from "../../src/version-service.ts";

const buildTestConfig: typeof _buildTestConfig = (root, overrides = {}) =>
  _buildTestConfig(root, { fetchTimeoutMs: 2_000, ...overrides });

const DEFAULT_MANIFEST_URL = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";

type FetchRoute = (init?: RequestInit) => Response | Promise<Response>;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function createFetchStub(routes: Record<string, FetchRoute>): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push(url);
    const route = routes[url];
    if (!route) {
      return new Response("", { status: 404 });
    }
    return route(init);
  }) as typeof fetch & { calls: string[] };

  fetchFn.calls = calls;
  return fetchFn;
}

test("isUnobfuscatedVersion returns true for new YY.N format (>= 26)", () => {
  assert.equal(isUnobfuscatedVersion("26.1"), true);
  assert.equal(isUnobfuscatedVersion("26.1.2"), true);
  assert.equal(isUnobfuscatedVersion("27.3"), true);
});

test("isUnobfuscatedVersion returns false for legacy 1.x.y versions", () => {
  assert.equal(isUnobfuscatedVersion("1.21.4"), false);
  assert.equal(isUnobfuscatedVersion("1.20.1"), false);
});

test("isUnobfuscatedVersion handles snapshots by year prefix", () => {
  assert.equal(isUnobfuscatedVersion("26w01a"), true);
  assert.equal(isUnobfuscatedVersion("24w33a"), false);
  assert.equal(isUnobfuscatedVersion("25w50a"), false);
});

test("isUnobfuscatedVersion handles pre-release and rc tags in new format", () => {
  assert.equal(isUnobfuscatedVersion("26.1-pre1"), true);
  assert.equal(isUnobfuscatedVersion("26.1-rc1"), true);
  assert.equal(isUnobfuscatedVersion("25.9-pre1"), false);
  assert.equal(isUnobfuscatedVersion("25.9-rc1"), false);
});

test("isUnobfuscatedVersion returns false for empty or unknown formats", () => {
  assert.equal(isUnobfuscatedVersion(""), false);
  assert.equal(isUnobfuscatedVersion("foo"), false);
});

// Real Mojang version-manifest ids for 26.x, captured from Loom's cached
// mojang_versions_manifest.json. Mojang's actual pre-release/rc/snapshot
// format is hyphenated with a trailing number ("26.2-pre-6"), not the
// no-hyphen "26.2-pre6" shape the earlier regex assumed.
const REAL_MOJANG_26X_IDS = [
  "26.1",
  "26.1-pre-1",
  "26.1-pre-2",
  "26.1-pre-3",
  "26.1-rc-1",
  "26.1-rc-2",
  "26.1-rc-3",
  "26.1-snapshot-1",
  "26.1-snapshot-10",
  "26.1-snapshot-11",
  "26.1.1",
  "26.1.1-rc-1",
  "26.1.2",
  "26.1.2-rc-1",
  "26.2",
  "26.2-pre-1",
  "26.2-pre-6",
  "26.2-rc-1",
  "26.2-rc-2",
  "26.2-snapshot-1",
  "26.2-snapshot-8",
  "26.3-snapshot-1",
  "26.3-snapshot-6",
  "26w14a"
];

test("isUnobfuscatedVersion returns true for real Mojang 26.x pre-release ids", () => {
  for (const id of REAL_MOJANG_26X_IDS) {
    assert.equal(isUnobfuscatedVersion(id), true, `expected ${id} to be unobfuscated`);
  }
});

const LEGACY_IDS = [
  "1.21.10",
  "1.20.5",
  "25w14craftmine",
  "24w01a",
  "1.21.10-pre1",
  "1.21.10-rc1"
];

test("isUnobfuscatedVersion returns false for legacy ids in hyphenated-suffix probe", () => {
  for (const id of LEGACY_IDS) {
    assert.equal(isUnobfuscatedVersion(id), false, `expected ${id} to stay obfuscated`);
  }
});

const MALFORMED_26X_IDS = [
  "26.1-foo",
  "26.1-snapshot",
  "26.1-snapshot-",
  "26.1-pre-",
  "26.1-rc-",
  "26.1-rc-abc",
  "26.1-snapshot-abc",
  "26.1-bogus-1"
];

test("isUnobfuscatedVersion rejects malformed 26.x suffix variants", () => {
  for (const id of MALFORMED_26X_IDS) {
    assert.equal(isUnobfuscatedVersion(id), false, `expected ${id} to be rejected`);
  }
});

// --- SHA-1 verification tests ---

function makeManifestFetchFn(
  jarBytes: Buffer,
  sha1: string | undefined
): typeof fetch {
  const jarUrl = "https://piston-data.mojang.com/v1/objects/client.jar";
  const versionDetailUrl = "https://piston-meta.mojang.com/v1/packages/detail.json";
  const manifest = {
    latest: { release: "1.21.4" },
    versions: [{ id: "1.21.4", type: "release", url: versionDetailUrl }]
  };
  const detail = {
    id: "1.21.4",
    downloads: {
      client: { url: jarUrl, ...(sha1 != null ? { sha1 } : {}) }
    }
  };

  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("version_manifest")) {
      return new Response(JSON.stringify(manifest), { status: 200 });
    }
    if (url === versionDetailUrl) {
      return new Response(JSON.stringify(detail), { status: 200 });
    }
    if (url === jarUrl) {
      return new Response(jarBytes, { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
}

test("resolveVersionJar succeeds when SHA-1 matches", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-sha1-ok-"));
  const jarBytes = Buffer.from("fake-jar-content");
  const sha1 = createHash("sha1").update(jarBytes).digest("hex");
  const config = buildTestConfig(root);
  const svc = new VersionService(config, makeManifestFetchFn(jarBytes, sha1));

  const result = await svc.resolveVersionJar("1.21.4");
  assert.equal(result.version, "1.21.4");
  assert.equal(result.source, "downloaded");
  assert.ok(existsSync(result.jarPath));
});

test("resolveVersionJar rejects a SHA-1 mismatch without publishing a JAR", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-sha1-bad-"));
  const jarBytes = Buffer.from("fake-jar-content");
  const config = buildTestConfig(root);
  const svc = new VersionService(config, makeManifestFetchFn(jarBytes, "0000000000000000000000000000000000000000"));

  try {
    await svc.resolveVersionJar("1.21.4");
    assert.fail("Expected error");
  } catch (err: any) {
    assert.equal(err.code, ERROR_CODES.REPO_FETCH_FAILED);
    assert.match(err.message, /SHA-1 mismatch/);
    assert.ok(err.details?.expected);
    assert.ok(err.details?.actual);
  }
  const destination = defaultDownloadPath(config.cacheDir, "https://piston-data.mojang.com/v1/objects/client.jar");
  assert.equal(existsSync(destination), false);
});

test("resolveVersionJar skips SHA-1 check when sha1 is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-sha1-skip-"));
  const jarBytes = Buffer.from("fake-jar-no-hash");
  const config = buildTestConfig(root);
  const svc = new VersionService(config, makeManifestFetchFn(jarBytes, undefined));

  const result = await svc.resolveVersionJar("1.21.4");
  assert.equal(result.version, "1.21.4");
  assert.ok(existsSync(result.jarPath));
});

test("listVersions includes snapshots, clamps limit, and returns sorted unique cached versions", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-list-versions-"));
  const config = buildTestConfig(root);
  const cacheIndexPath = join(config.cacheDir, "versions", "index.json");

  await mkdir(dirname(cacheIndexPath), { recursive: true });
  await writeFile(
    cacheIndexPath,
    JSON.stringify({
      entries: [
        { version: "1.21.4", jarPath: "/tmp/a.jar", downloadedAt: "2026-03-01T00:00:00.000Z" },
        { version: "1.20.1", jarPath: "/tmp/b.jar", downloadedAt: "2026-03-02T00:00:00.000Z" },
        { version: "1.21.4", jarPath: "/tmp/c.jar", downloadedAt: "2026-03-03T00:00:00.000Z" },
        { version: 123 }
      ]
    }),
    "utf8"
  );

  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({
        latest: { release: "26.1", snapshot: "26w10a" },
        versions: [
          { id: "26.1", type: "release", url: "https://example.invalid/release.json" },
          { id: "1.21.4", type: "release", url: "https://example.invalid/release-legacy.json" },
          { id: "26w10a", type: "snapshot", url: "https://example.invalid/snapshot.json" },
          { id: "25w05a", type: "snapshot", url: "https://example.invalid/old-snapshot.json" }
        ]
      })
  });

  const svc = new VersionService(config, fetchFn);
  const result = await svc.listVersions({ includeSnapshots: true, limit: 0 });

  assert.deepEqual(result, {
    latest: { release: "26.1", snapshot: "26w10a" },
    releases: [{ id: "26.1", unobfuscated: true }],
    snapshots: [{ id: "26w10a", unobfuscated: true }],
    cached: ["1.20.1", "1.21.4"],
    totalAvailable: 4
  });
});

test("listVersions warns when limit is clamped above 200 and omits warnings otherwise", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-list-versions-clamp-"));
  const config = buildTestConfig(root);
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({
        latest: { release: "1.21.4" },
        versions: [{ id: "1.21.4", type: "release", url: "https://example.invalid/detail.json" }]
      })
  });
  const svc = new VersionService(config, fetchFn);

  const clamped = await svc.listVersions({ limit: 100000 });
  assert.ok(
    (clamped.warnings ?? []).some((w) => /limit was clamped to 200 from 100000\./.test(w)),
    "expected an input-clamp warning for an over-cap limit"
  );

  // In-range and below-min limits emit no clamp warning (field omitted).
  assert.equal((await svc.listVersions({ limit: 50 })).warnings, undefined);
  assert.equal((await svc.listVersions({ limit: 0 })).warnings, undefined);
});

test("version manifest fetch is cached across list operations", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-manifest-cache-"));
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({
        latest: { release: "1.21.4" },
        versions: [{ id: "1.21.4", type: "release", url: "https://example.invalid/detail.json" }]
      })
  });
  const svc = new VersionService(buildTestConfig(root), fetchFn);

  const versionIds = await svc.listVersionIds();
  const versions = await svc.listVersions();

  assert.deepEqual(versionIds, ["1.21.4"]);
  assert.deepEqual(versions.releases, [{ id: "1.21.4", unobfuscated: false }]);
  assert.equal(fetchFn.calls.filter((url) => url === DEFAULT_MANIFEST_URL).length, 1);
});

test("VersionService trims version detail cache without iterative single-entry eviction", async () => {
  const source = await readFile("src/version-service.ts", "utf8");
  const block =
    source.match(/private trimVersionDetailCache\(\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";

  assert.match(block, /const overflow = this\.versionDetailCache\.size - maxEntries/);
  assert.doesNotMatch(block, /while \(this\.versionDetailCache\.size > maxEntries\)/);
});

test("resolveVersionMappings returns mapping URLs and reuses cached version details", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-mappings-"));
  const detailUrl = "https://example.invalid/detail.json";
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({
        latest: { release: "1.21.4" },
        versions: [{ id: "1.21.4", type: "release", url: detailUrl }]
      }),
    [detailUrl]: () =>
      jsonResponse({
        downloads: {
          client_mappings: { url: "https://example.invalid/client.txt" },
          server_mappings: { url: "https://example.invalid/server.txt" }
        }
      })
  });
  const svc = new VersionService(buildTestConfig(root), fetchFn);

  const first = await svc.resolveVersionMappings("1.21.4");
  const second = await svc.resolveVersionMappings("1.21.4");

  assert.deepEqual(first, {
    version: "1.21.4",
    versionManifestUrl: DEFAULT_MANIFEST_URL,
    versionDetailUrl: detailUrl,
    clientMappingsUrl: "https://example.invalid/client.txt",
    serverMappingsUrl: "https://example.invalid/server.txt"
  });
  assert.deepEqual(second, first);
  assert.equal(fetchFn.calls.filter((url) => url === detailUrl).length, 1);
});

test("resolveVersionMappings rejects invalid detail payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-invalid-detail-"));
  const detailUrl = "https://example.invalid/detail.json";
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({
        latest: { release: "1.21.4" },
        versions: [{ id: "1.21.4", type: "release", url: detailUrl }]
      }),
    [detailUrl]: () => jsonResponse(null)
  });
  const svc = new VersionService(buildTestConfig(root), fetchFn);

  await assert.rejects(
    () => svc.resolveVersionMappings("1.21.4"),
    expectAppErrorCode(ERROR_CODES.VERSION_NOT_FOUND)
  );
});

test("listVersions wraps invalid JSON manifest responses as repository fetch errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-invalid-json-"));
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      new Response("{not-valid-json", {
        status: 200,
        headers: { "content-type": "application/json" }
      })
  });
  const svc = new VersionService(buildTestConfig(root), fetchFn);

  await assert.rejects(
    () => svc.listVersions(),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, ERROR_CODES.REPO_FETCH_FAILED);
      assert.match((error as { message?: string }).message ?? "", /not valid JSON/);
      return true;
    }
  );
});

test("listVersions aborts a hung manifest fetch after the configured timeout", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-fetch-timeout-"));
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: (init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            const error = new Error("The operation was aborted");
            error.name = "AbortError";
            reject(error);
          },
          { once: true }
        );
      })
  });
  const svc = new VersionService(buildTestConfig(root, { fetchTimeoutMs: 50 }), fetchFn);
  const startedAt = Date.now();
  let guardTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    await assert.rejects(
      Promise.race([
        svc.listVersions(),
        new Promise<never>((_resolve, reject) => {
          guardTimer = setTimeout(() => reject(new Error("Timed out waiting for fetchJson")), 500);
        })
      ]),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, ERROR_CODES.REPO_FETCH_FAILED);
        assert.equal((error as { details?: { timeoutMs?: number } }).details?.timeoutMs, 50);
        return true;
      }
    );
  } finally {
    clearTimeout(guardTimer);
  }
  assert.ok(Date.now() - startedAt < 500, "expected the fetch timeout to resolve promptly");
});

test("resolveServerJar reuses an existing cached download without fetching the jar again", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-server-cache-"));
  const detailUrl = "https://example.invalid/server-detail.json";
  const serverJarUrl = "https://example.invalid/server.jar";
  const config = buildTestConfig(root);
  const destinationPath = defaultDownloadPath(config.cacheDir, serverJarUrl);

  await mkdir(dirname(destinationPath), { recursive: true });
  await writeFile(destinationPath, "cached-server-jar", "utf8");

  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({
        latest: { release: "1.21.4" },
        versions: [{ id: "1.21.4", type: "release", url: detailUrl }]
      }),
    [detailUrl]: () =>
      jsonResponse({
        downloads: {
          server: { url: serverJarUrl }
        }
      }),
    [serverJarUrl]: () => new Response("unexpected", { status: 200 })
  });
  const svc = new VersionService(config, fetchFn);

  const result = await svc.resolveServerJar("1.21.4");

  assert.deepEqual(result, {
    version: "1.21.4",
    jarPath: destinationPath,
    source: "downloaded",
    serverJarUrl
  });
  assert.equal(fetchFn.calls.filter((url) => url === serverJarUrl).length, 0);
});

test("resolveServerJar rejects versions without a server download URL", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-server-missing-"));
  const detailUrl = "https://example.invalid/server-detail.json";
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({
        latest: { release: "1.21.4" },
        versions: [{ id: "1.21.4", type: "release", url: detailUrl }]
      }),
    [detailUrl]: () =>
      jsonResponse({
        downloads: {}
      })
  });
  const svc = new VersionService(buildTestConfig(root), fetchFn);

  await assert.rejects(
    () => svc.resolveServerJar("1.21.4"),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, ERROR_CODES.VERSION_NOT_FOUND);
      assert.match((error as { message?: string }).message ?? "", /does not expose a server download URL/);
      return true;
    }
  );
});

test("resolveVersionJar deduplicates concurrent calls and releases the lock when all complete", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-lock-concurrent-"));
  const jarBytes = Buffer.from("fake-jar-content");
  const sha1 = createHash("sha1").update(jarBytes).digest("hex");
  const config = buildTestConfig(root);
  let jarFetchCount = 0;
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("version_manifest")) {
      return new Response(JSON.stringify({
        latest: { release: "1.21.4" },
        versions: [{ id: "1.21.4", type: "release", url: "https://example.test/detail.json" }]
      }), { status: 200 });
    }
    if (url === "https://example.test/detail.json") {
      return new Response(JSON.stringify({
        id: "1.21.4",
        downloads: { client: { url: "https://example.test/client.jar", sha1 } }
      }), { status: 200 });
    }
    if (url === "https://example.test/client.jar") {
      jarFetchCount += 1;
      return new Response(jarBytes, { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const svc = new VersionService(config, fetchFn);

  const [a, b, c] = await Promise.all([
    svc.resolveVersionJar("1.21.4"),
    svc.resolveVersionJar("1.21.4"),
    svc.resolveVersionJar("1.21.4")
  ]);
  assert.equal(a.jarPath, b.jarPath);
  assert.equal(b.jarPath, c.jarPath);
  assert.equal(jarFetchCount, 1, "single in-flight download must serve all 3 concurrent callers");

  // After all three promises settle the lock map must be empty so the next
  // call is not blocked on a stale promise reference.
  const lockMap = (svc as unknown as { resolveLocks: Map<string, unknown> }).resolveLocks;
  assert.equal(lockMap.size, 0, "resolveLocks map must be empty after all callers finish");
});

test("resolveVersionJar releases the lock when the resolution rejects", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-lock-reject-"));
  const config = buildTestConfig(root);
  const failingFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("version_manifest")) {
      return new Response(JSON.stringify({
        latest: { release: "9.9.9" },
        versions: [{ id: "9.9.9", type: "release", url: "https://example.test/detail.json" }]
      }), { status: 200 });
    }
    if (url === "https://example.test/detail.json") {
      return new Response("", { status: 500 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const svc = new VersionService(config, failingFetch);

  await assert.rejects(() => svc.resolveVersionJar("9.9.9"));

  const lockMap = (svc as unknown as { resolveLocks: Map<string, unknown> }).resolveLocks;
  assert.equal(lockMap.size, 0, "lock must be released even when the underlying resolution rejects");
});

test("recordCacheEntry serializes concurrent writes for different versions", async () => {
  const root = await mkdtemp(join(tmpdir(), "version-cache-race-"));
  const svc = new VersionService(buildTestConfig(root));
  const record = (entry: { version: string; jarPath: string; downloadedAt: string }) =>
    (svc as unknown as { recordCacheEntry: (e: typeof entry) => Promise<void> }).recordCacheEntry(entry);

  // Two different versions resolved in parallel. resolveLocks only guards the
  // SAME version, so without serialized index writes the read-modify-write of
  // index.json interleaves and the last writer clobbers the other entry.
  await Promise.all([
    record({ version: "1.20.1", jarPath: join(root, "a.jar"), downloadedAt: "2026-01-01T00:00:00.000Z" }),
    record({ version: "1.21.4", jarPath: join(root, "b.jar"), downloadedAt: "2026-01-02T00:00:00.000Z" })
  ]);

  const indexPath = (svc as unknown as { cacheIndexPath: () => string }).cacheIndexPath();
  const parsed = JSON.parse(await readFile(indexPath, "utf8")) as {
    entries: Array<{ version: string }>;
  };
  const versions = parsed.entries.map((entry) => entry.version).sort();
  assert.deepEqual(versions, ["1.20.1", "1.21.4"]);
});

test("getVersionLibraries returns library names from version details, dropping entries without a valid name", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-libraries-"));
  const detailUrl = "https://example.invalid/detail.json";
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({
        latest: { release: "26.2" },
        versions: [{ id: "26.2", type: "release", url: detailUrl }]
      }),
    [detailUrl]: () =>
      jsonResponse({
        libraries: [
          { name: "org.lwjgl:lwjgl-glfw:3.4.1" },
          { name: "org.lwjgl:lwjgl-glfw:3.4.1", downloads: {}, classifiers: { "natives-linux": {} } },
          { downloads: {} },
          { name: "" },
          { name: 42 }
        ]
      })
  });
  const svc = new VersionService(buildTestConfig(root), fetchFn);

  const libraries = await svc.getVersionLibraries("26.2");

  assert.deepEqual(libraries, ["org.lwjgl:lwjgl-glfw:3.4.1", "org.lwjgl:lwjgl-glfw:3.4.1"]);
});

test("knownVersionLibraries answers from loaded metadata alone and never sends a request", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-known-libraries-"));
  const detailUrl = "https://example.invalid/detail.json";
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({ versions: [
        { id: "26.2", type: "release", url: detailUrl },
        { id: "26.1", type: "release", url: "https://example.invalid/other.json" }
      ] }),
    [detailUrl]: () => jsonResponse({ libraries: [{ name: "com.mojang:brigadier:1.3.10" }] })
  });
  const svc = new VersionService(buildTestConfig(root), fetchFn);
  assert.equal(svc.knownVersionLibraries("26.2"), undefined);

  await svc.getVersionLibraries("26.2");
  const requests = fetchFn.calls.length;
  assert.deepEqual(svc.knownVersionLibraries("26.2"), ["com.mojang:brigadier:1.3.10"]);
  assert.equal(svc.knownVersionLibraries("26.1"), undefined, "listed, but its details are not loaded");
  assert.deepEqual(svc.knownVersionLibraries("99.99"), [], "the loaded manifest does not list it");
  assert.equal(fetchFn.calls.length, requests);
});

test("a version document without a library list is unavailable, asked for again, and still good for its other data", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-malformed-libraries-"));
  const detailUrl = "https://example.invalid/detail.json";
  const downloads = { client_mappings: { url: "https://example.invalid/client.txt" } };
  for (const libraries of [{}, undefined, null, "none"]) {
    let details: unknown = { downloads, libraries };
    const svc = new VersionService(buildTestConfig(root), createFetchStub({
      [DEFAULT_MANIFEST_URL]: () => jsonResponse({ versions: [{ id: "26.2", type: "release", url: detailUrl }] }),
      [detailUrl]: () => jsonResponse(details)
    }));
    assert.equal((await svc.resolveVersionMappings("26.2")).clientMappingsUrl, downloads.client_mappings.url);
    assert.equal(svc.knownVersionLibraries("26.2"), undefined, String(libraries));
    await assert.rejects(svc.getVersionLibraries("26.2"), expectAppErrorCode(ERROR_CODES.REPO_FETCH_FAILED));
    details = { libraries: [{ name: "com.mojang:brigadier:1.3.10" }] };
    assert.deepEqual(await svc.getVersionLibraries("26.2"), ["com.mojang:brigadier:1.3.10"]);
  }
});

test("a manifest without a usable version list is a failed fetch, not an unknown version, and is not kept", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-malformed-manifest-"));
  for (const malformed of [{}, { versions: {} }, { versions: [null] }]) {
    let served: unknown = malformed;
    const svc = new VersionService(buildTestConfig(root), createFetchStub({
      [DEFAULT_MANIFEST_URL]: () => jsonResponse(served)
    }));
    await assert.rejects(svc.getVersionLibraries("26.2"), expectAppErrorCode(ERROR_CODES.REPO_FETCH_FAILED), JSON.stringify(malformed));
    assert.equal(svc.knownVersionLibraries("26.2"), undefined);
    served = { versions: [{ id: "26.2", type: "release", url: "https://example.invalid/detail.json" }] };
    assert.deepEqual(await svc.listVersionIds(), ["26.2"]);
  }
});

test("getVersionLibraries rejects when the version is not found in the manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "vs-libraries-missing-"));
  const fetchFn = createFetchStub({
    [DEFAULT_MANIFEST_URL]: () =>
      jsonResponse({
        latest: { release: "26.2" },
        versions: [{ id: "26.2", type: "release", url: "https://example.invalid/detail.json" }]
      })
  });
  const svc = new VersionService(buildTestConfig(root), fetchFn);

  await assert.rejects(
    () => svc.getVersionLibraries("99.99"),
    expectAppErrorCode(ERROR_CODES.VERSION_NOT_FOUND)
  );
});
