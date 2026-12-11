import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ERROR_CODES } from "../../src/errors.ts";
import { MappingService, resolveTinyMappingFile } from "../../src/mapping-service.ts";
import { resolveMojangTinyFile } from "../../src/mojang-tiny-mapping-service.ts";
import { expectAppErrorCode } from "../helpers/expect-app-error.ts";
import { buildTestConfig } from "../helpers/mapping-service-fixtures.ts";

// A version id names one cache directory. One that holds a path separator must be
// refused before any cache path is built from it, so nothing is fetched or written.
const VERSION_IDS_WITH_SEPARATOR = ["1.21.10/../escape", "1.21.10\\..\\escape"];

/** A fetch and a version service that record every call and serve nothing. */
function recordingDeps() {
  const fetchedUrls: string[] = [];
  const resolvedVersions: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    fetchedUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const versionService = {
    async resolveVersionMappings(version: string) {
      resolvedVersions.push(version);
      return {
        version,
        versionManifestUrl: "https://example.test/version_manifest_v2.json",
        versionDetailUrl: `https://example.test/versions/${version}.json`,
        clientMappingsUrl: "https://example.test/mappings/client.txt"
      };
    }
  };
  return { fetchFn, versionService, fetchedUrls, resolvedVersions };
}

async function withCacheDir(action: (cacheDir: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mapping-version-guard-"));
  const cacheDir = join(root, "cache");
  try {
    await action(cacheDir);
    // Nothing was created under the cache root or beside it.
    assert.deepEqual(readdirSync(root), existsSync(cacheDir) ? ["cache"] : []);
    if (existsSync(cacheDir)) {
      assert.deepEqual(readdirSync(cacheDir), []);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a mapping lookup refuses a version id with a path separator before loading mapping data", async () => {
  for (const version of VERSION_IDS_WITH_SEPARATOR) {
    await withCacheDir(async (cacheDir) => {
      const deps = recordingDeps();
      const service = new MappingService(
        buildTestConfig(cacheDir, { cacheDir, sourceRepos: [] }),
        deps.versionService,
        deps.fetchFn
      );

      await assert.rejects(
        service.findMapping({
          version,
          kind: "class",
          name: "a",
          sourceMapping: "obfuscated",
          targetMapping: "mojang"
        }),
        expectAppErrorCode(ERROR_CODES.INVALID_INPUT),
        version
      );
      assert.deepEqual(deps.resolvedVersions, [], version);
      assert.deepEqual(deps.fetchedUrls, [], version);
    });
  }
});

test("resolving an Intermediary or Yarn mapping file refuses a version id with a path separator", async () => {
  for (const version of VERSION_IDS_WITH_SEPARATOR) {
    for (const mapping of ["intermediary", "yarn"] as const) {
      await withCacheDir(async (cacheDir) => {
        const deps = recordingDeps();

        await assert.rejects(
          resolveTinyMappingFile(version, mapping, cacheDir, deps.fetchFn),
          expectAppErrorCode(ERROR_CODES.INVALID_INPUT),
          `${mapping} ${version}`
        );
        assert.deepEqual(deps.fetchedUrls, [], `${mapping} ${version}`);
      });
    }
  }
});

test("building the merged Mojang Tiny file refuses a version id with a path separator", async () => {
  for (const version of VERSION_IDS_WITH_SEPARATOR) {
    await withCacheDir(async (cacheDir) => {
      const deps = recordingDeps();

      await assert.rejects(
        resolveMojangTinyFile(version, buildTestConfig(cacheDir, { cacheDir, sourceRepos: [] }), {
          fetchFn: deps.fetchFn,
          versionService: deps.versionService
        }),
        expectAppErrorCode(ERROR_CODES.INVALID_INPUT),
        version
      );
      assert.deepEqual(deps.resolvedVersions, [], version);
      assert.deepEqual(deps.fetchedUrls, [], version);
    });
  }
});
