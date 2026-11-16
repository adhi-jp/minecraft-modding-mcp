/**
 * Cold mapping-graph builds take turns: a build for one version waits until a
 * build for another version has finished, while a cache hit and a caller that
 * joins a build already running for its own key never wait behind an
 * unrelated build. The Mojang client-mappings download of each version is
 * held open by the test, so "running" means "its download was requested".
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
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

type HeldDownloads = {
  fetchFn: typeof fetch;
  /** Versions whose client-mappings download was requested, in order. */
  started: string[];
  release: (version: string) => void;
};

function heldDownloads(): HeldDownloads {
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  const gates = new Map<string, Promise<void>>();
  const gateFor = (version: string): Promise<void> => {
    let gate = gates.get(version);
    if (gate === undefined) {
      gate = new Promise<void>((resolve) => releases.set(version, resolve));
      gates.set(version, gate);
    }
    return gate;
  };
  const fetchFn = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const match = MAPPINGS_URL.exec(url);
    if (match === null) {
      return new Response("not found", { status: 404 });
    }
    const version = match[1]!;
    started.push(version);
    await gateFor(version);
    return new Response(TEST_MOJANG_CLIENT_MAPPINGS, { status: 200 });
  }) as typeof fetch;
  return {
    fetchFn,
    started,
    release: (version) => {
      void gateFor(version);
      releases.get(version)!();
    }
  };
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

function ensure(service: MappingService, version: string) {
  return service.ensureMappingAvailable({ version, sourceMapping: "obfuscated", targetMapping: "mojang" });
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Lets every pending promise chain and short timer run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

/** Resolves to true when `promise` settles within the settle window. */
async function settlesSoon(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  await settle();
  return settled;
}

async function withService(
  body: (service: MappingService, downloads: HeldDownloads) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "mapping-graph-build-turns-"));
  try {
    const downloads = heldDownloads();
    await body(new MappingService(buildTestConfig(root), versionService(), downloads.fetchFn), downloads);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("MappingService builds cold graphs for different versions one after another", async () => {
  await withService(async (service, downloads) => {
    const first = ensure(service, "1.21.10");
    const second = ensure(service, "1.21.9");
    await waitFor(() => downloads.started.includes("1.21.10"), "the first build to start");
    await settle();
    assert.deepEqual(downloads.started, ["1.21.10"], "the second build waits for the first to finish");

    downloads.release("1.21.10");
    await first;
    await waitFor(() => downloads.started.includes("1.21.9"), "the second build to start");
    downloads.release("1.21.9");
    await second;
    assert.deepEqual(downloads.started, ["1.21.10", "1.21.9"]);
  });
});

test("MappingService answers a cache hit and a joined build without waiting behind an unrelated build", async () => {
  await withService(async (service, downloads) => {
    downloads.release("1.21.10");
    await ensure(service, "1.21.10");

    const running = ensure(service, "1.21.9");
    await waitFor(() => downloads.started.includes("1.21.9"), "the 1.21.9 build to start");
    assert.equal(await settlesSoon(ensure(service, "1.21.10")), true, "a cache hit answers while another build runs");

    const waiting = ensure(service, "1.21.8");
    const joined = ensure(service, "1.21.9");
    downloads.release("1.21.9");
    await running;
    await waitFor(() => downloads.started.includes("1.21.8"), "the 1.21.8 build to take its turn");
    assert.equal(
      await settlesSoon(joined),
      true,
      "a caller that joined the 1.21.9 build answers with it, not after the 1.21.8 build"
    );
    assert.equal(await settlesSoon(waiting), false, "the 1.21.8 build is still held");
    downloads.release("1.21.8");
    await waiting;
    assert.deepEqual(downloads.started, ["1.21.10", "1.21.9", "1.21.8"], "each version was downloaded once");
  });
});

test("MappingService gives the build turn back when a build fails", async () => {
  await withService(async (service, downloads) => {
    let failFirst!: () => void;
    const failure = new Promise<void>((resolve) => {
      failFirst = resolve;
    });
    const internals = service as unknown as {
      buildGraph: (version: string, ...rest: unknown[]) => Promise<unknown>;
    };
    const realBuild = internals.buildGraph.bind(service);
    let failingStarted = false;
    internals.buildGraph = async (version, ...rest) => {
      if (version === "1.21.10") {
        failingStarted = true;
        await failure;
        throw new Error("graph build failed");
      }
      return realBuild(version, ...rest);
    };

    const failing = ensure(service, "1.21.10");
    const next = ensure(service, "1.21.9");
    await waitFor(() => failingStarted, "the failing build to start");
    await settle();
    assert.deepEqual(downloads.started, [], "the next build waits while the failing one runs");

    failFirst();
    await assert.rejects(failing, /graph build failed/);
    downloads.release("1.21.9");
    assert.equal(await settlesSoon(next), true, "the next build runs once the failed build gave its turn back");
    await next;
  });
});
