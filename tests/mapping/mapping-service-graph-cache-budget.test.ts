/**
 * The mapping-graph cache is bounded by an estimate of the heap its graphs
 * retain, not only by its entry count. Each test injects a small heap limit
 * (the budget is a third of it) sized from the estimate of the fixture graph,
 * so the budget holds a known number of graphs.
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { MappingService } from "../../src/mapping-service.ts";
import {
  buildTestConfig,
  installGradleUserHomeIsolation,
  TEST_MOJANG_CLIENT_MAPPINGS
} from "../helpers/mapping-service-fixtures.ts";

installGradleUserHomeIsolation();

const MAPPINGS_URL = /^https:\/\/example\.test\/(.+)\/client\.txt$/;

/** Several times the records of TEST_MOJANG_CLIENT_MAPPINGS. */
const LARGE_MOJANG_CLIENT_MAPPINGS = Array.from({ length: 8 }, (_, i) =>
  [
    `com.mojang.Large${i} -> l${i}:`,
    `    int fieldA${i} -> a`,
    `    int fieldB${i} -> b`,
    `    void methodA${i}(int) -> c`,
    `    void methodB${i}(java.lang.String) -> d`
  ].join("\n")
).join("\n");

type Downloads = {
  fetchFn: typeof fetch;
  /** Client-mappings downloads per version, counting every build. */
  calls: Map<string, number>;
};

function downloads(options: { large?: Set<string>; unavailableOnce?: Set<string> } = {}): Downloads {
  const calls = new Map<string, number>();
  const fetchFn = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const match = MAPPINGS_URL.exec(url);
    if (match === null) {
      return new Response("not found", { status: 404 });
    }
    const version = match[1]!;
    calls.set(version, (calls.get(version) ?? 0) + 1);
    if (options.unavailableOnce?.delete(version)) {
      return new Response("unavailable", { status: 503 });
    }
    const body = options.large?.has(version) ? LARGE_MOJANG_CLIENT_MAPPINGS : TEST_MOJANG_CLIENT_MAPPINGS;
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

function versionService() {
  return {
    async resolveVersionMappings(version: string) {
      return {
        version,
        versionManifestUrl: "https://example.test/version_manifest_v2.json",
        versionDetailUrl: `https://example.test/versions/${version}.json`,
        clientMappingsUrl: `https://example.test/${version}/client.txt`
      };
    }
  };
}

function cachedVersions(service: MappingService): string[] {
  const graphCache = (service as unknown as { graphCache: Map<string, unknown> }).graphCache;
  return [...graphCache.keys()].map((key) => key.split("|")[0]!);
}

async function load(service: MappingService, version: string): Promise<void> {
  // Every caller here uses the same lookup, so each version has one cache key.
  await service.ensureMappingAvailable({ version, sourceMapping: "obfuscated", targetMapping: "mojang" });
}

async function withRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mapping-graph-cache-budget-"));
  try {
    await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Builds the small fixture graph once under an ample heap limit and returns
 * the size estimate the cache recorded for it.
 */
async function smallGraphEstimate(root: string): Promise<number> {
  const probe = new MappingService(
    buildTestConfig(join(root, "probe"), { maxMappingGraphCache: 16 }),
    versionService(),
    downloads().fetchFn,
    { heapSizeLimitBytes: Number.MAX_SAFE_INTEGER }
  );
  await load(probe, "1.0.0");
  const graphCache = (probe as unknown as { graphCache: Map<string, { estimatedBytes?: number }> }).graphCache;
  const [entry] = [...graphCache.values()];
  const estimate = entry?.estimatedBytes;
  assert.ok(typeof estimate === "number" && estimate > 0, "the cached entry records a positive size estimate");
  return estimate;
}

/** A service whose graph-cache budget holds `graphs` small fixture graphs. */
function serviceWithBudget(
  root: string,
  estimate: number,
  graphs: number,
  fetch: Downloads,
  maxMappingGraphCache = 16
): MappingService {
  return new MappingService(
    buildTestConfig(join(root, "service"), { maxMappingGraphCache }),
    versionService(),
    fetch.fetchFn,
    { heapSizeLimitBytes: Math.floor(3 * estimate * graphs) }
  );
}

test("MappingService evicts the least recently used graph once the estimated sizes exceed the budget", async () => {
  await withRoot(async (root) => {
    const estimate = await smallGraphEstimate(root);
    const service = serviceWithBudget(root, estimate, 2.5, downloads());

    await load(service, "1.0.0");
    await load(service, "1.0.1");
    assert.deepEqual(cachedVersions(service), ["1.0.0", "1.0.1"]);

    await load(service, "1.0.2");
    assert.deepEqual(cachedVersions(service), ["1.0.1", "1.0.2"]);
  });
});

test("MappingService keeps a graph larger than the whole budget as the only cached entry", async () => {
  await withRoot(async (root) => {
    const estimate = await smallGraphEstimate(root);
    const fetch = downloads();
    const service = serviceWithBudget(root, estimate, 0.5, fetch);

    await load(service, "1.0.0");
    assert.deepEqual(cachedVersions(service), ["1.0.0"]);

    await load(service, "1.0.1");
    assert.deepEqual(cachedVersions(service), ["1.0.1"]);

    await load(service, "1.0.1");
    assert.equal(fetch.calls.get("1.0.1"), 1, "the over-budget graph still answers the next lookup from the cache");
  });
});

test("MappingService sizes the estimate by the graph's mapping records", async () => {
  await withRoot(async (root) => {
    const estimate = await smallGraphEstimate(root);
    const service = serviceWithBudget(root, estimate, 2.5, downloads({ large: new Set(["2.0.0"]) }));

    await load(service, "1.0.0");
    await load(service, "2.0.0");
    assert.deepEqual(cachedVersions(service), ["2.0.0"], "the large graph alone exceeds the budget");
  });
});

test("MappingService still applies the graph count cap when the budget has room", async () => {
  await withRoot(async (root) => {
    const estimate = await smallGraphEstimate(root);
    const service = serviceWithBudget(root, estimate, 100, downloads(), 2);

    await load(service, "1.0.0");
    await load(service, "1.0.1");
    await load(service, "1.0.2");
    assert.deepEqual(cachedVersions(service), ["1.0.1", "1.0.2"]);
  });
});

test("MappingService keeps a graph that a cache hit made most recent", async () => {
  await withRoot(async (root) => {
    const estimate = await smallGraphEstimate(root);
    const fetch = downloads();
    const service = serviceWithBudget(root, estimate, 2.5, fetch);

    await load(service, "1.0.0");
    await load(service, "1.0.1");
    await load(service, "1.0.0");
    await load(service, "1.0.2");
    assert.deepEqual(cachedVersions(service), ["1.0.0", "1.0.2"]);

    await load(service, "1.0.0");
    assert.equal(fetch.calls.get("1.0.0"), 1, "the refreshed graph was never rebuilt");
  });
});

test("MappingService builds one graph when health probes and lookups of a project alternate under a one-graph budget", async () => {
  await withRoot(async (root) => {
    const estimate = await smallGraphEstimate(root);
    // A project other than the server's working directory, which a lookup
    // without projectPath falls back to for its cache key.
    const projectPath = join(root, "my-mod");
    await mkdir(projectPath);
    let builds = 0;
    const service = new MappingService(
      buildTestConfig(join(root, "service"), { maxMappingGraphCache: 16 }),
      {
        // Each graph build resolves the version's client-mappings metadata once.
        async resolveVersionMappings(version: string) {
          builds += 1;
          return versionService().resolveVersionMappings(version);
        }
      },
      downloads().fetchFn,
      { heapSizeLimitBytes: Math.floor(3 * estimate * 1.5) }
    );

    for (let round = 0; round < 3; round += 1) {
      await service.checkMappingHealth({ version: "1.0.0", requestedMapping: "mojang", projectPath });
      await service.ensureMappingAvailable({
        version: "1.0.0",
        sourceMapping: "mojang",
        targetMapping: "obfuscated",
        projectPath
      });
    }

    assert.equal(builds, 1);
  });
});

test("Mojang-only lookups from different workspaces share the same graph build", async () => {
  await withRoot(async (root) => {
    let builds = 0;
    const service = new MappingService(buildTestConfig(root), {
      async resolveVersionMappings(version: string) {
        builds += 1;
        return versionService().resolveVersionMappings(version);
      }
    }, downloads().fetchFn);
    await Promise.all(["a", "b"].map((dir) => service.ensureMappingAvailable({
      version: "1.0.0", sourceMapping: "obfuscated", targetMapping: "mojang",
      projectPath: join(root, dir), gradleUserHome: join(root, dir, "gradle")
    })));
    assert.equal(builds, 1);
  });
});

test("MappingService neither caches nor counts a graph built around a transient download failure", async () => {
  await withRoot(async (root) => {
    const estimate = await smallGraphEstimate(root);
    const fetch = downloads({ unavailableOnce: new Set(["1.0.1"]) });
    const service = serviceWithBudget(root, estimate, 2.5, fetch);

    await load(service, "1.0.0");
    await assert.rejects(load(service, "1.0.1"));
    assert.deepEqual(cachedVersions(service), ["1.0.0"]);

    await load(service, "1.0.2");
    assert.deepEqual(cachedVersions(service), ["1.0.0", "1.0.2"]);

    await load(service, "1.0.1");
    assert.equal(fetch.calls.get("1.0.1"), 2, "the transient graph was built again on the next lookup");
    assert.deepEqual(cachedVersions(service), ["1.0.2", "1.0.1"]);
  });
});
