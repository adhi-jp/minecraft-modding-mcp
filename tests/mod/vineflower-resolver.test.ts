import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveVineflowerJar } from "../../src/vineflower-resolver.ts";
import { withEnv } from "../helpers/env.ts";

test("resolveVineflowerJar returns override path directly", async () => {
  const result = await resolveVineflowerJar("/tmp/cache", "/custom/vineflower.jar");
  assert.equal(result, "/custom/vineflower.jar");
});

test("resolveVineflowerJar returns a cached nondefault JAR without download", async () => {
  const root = await mkdtemp(join(tmpdir(), "vf-cached-"));
  const resourcesDir = join(root, "resources");
  await mkdir(resourcesDir, { recursive: true });
  const cachedPath = join(resourcesDir, "vineflower-1.11.1.jar");
  await writeFile(cachedPath, "fake-vineflower");

  const result = await withEnv({ MCP_VINEFLOWER_VERSION: "1.11.1" }, () =>
    resolveVineflowerJar(root, undefined, async () => { throw new Error("unexpected download"); })
  );
  assert.equal(result, cachedPath);
});

test("resolveVineflowerJar downloads a nondefault JAR when not cached", async () => {
  const root = await mkdtemp(join(tmpdir(), "vf-download-"));
  const jarBytes = Buffer.from("vineflower-binary");

  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("vineflower")) {
      return new Response(jarBytes, { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;

  const result = await withEnv({ MCP_VINEFLOWER_VERSION: "1.11.1" }, () =>
    resolveVineflowerJar(root, undefined, fetchFn)
  );
  assert.ok(existsSync(result));
  assert.ok(result.endsWith("vineflower-1.11.1.jar"));
});

test("resolveVineflowerJar refuses to cache a default download with the wrong SHA-256", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vf-invalid-download-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fetchFn: typeof fetch = async () => new Response("wrong bytes");

  await withEnv({ MCP_VINEFLOWER_VERSION: undefined }, () =>
    assert.rejects(() => resolveVineflowerJar(root, undefined, fetchFn), {
      code: "ERR_DECOMPILER_UNAVAILABLE",
      message: /SHA-256/
    })
  );
  assert.equal(existsSync(join(root, "resources", "vineflower-1.11.2.jar")), false);
});

test("resolveVineflowerJar checks the cache for the explicitly selected default version", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vf-invalid-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourcesDir = join(root, "resources");
  const cached = join(resourcesDir, "vineflower-1.11.2.jar");
  await mkdir(resourcesDir);
  await writeFile(cached, "wrong cached bytes");
  let requests = 0;
  const fetchFn: typeof fetch = async () => {
    requests += 1;
    return new Response("wrong replacement bytes");
  };

  await withEnv({ MCP_VINEFLOWER_VERSION: "1.11.2" }, async () => {
    await Promise.all([1, 2].map(() =>
      assert.rejects(() => resolveVineflowerJar(root, undefined, fetchFn), {
        code: "ERR_DECOMPILER_UNAVAILABLE",
        message: /SHA-256/
      })
    ));
  });

  assert.equal(requests, 1);
  assert.equal(await readFile(cached, "utf8"), "wrong cached bytes");
});

test("resolveVineflowerJar throws DECOMPILER_UNAVAILABLE on download failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "vf-fail-"));

  const fetchFn = (async () => {
    return new Response("", { status: 404 });
  }) as typeof fetch;

  try {
    await resolveVineflowerJar(root, undefined, fetchFn);
    assert.fail("Expected error");
  } catch (err: any) {
    assert.equal(err.code, "ERR_DECOMPILER_UNAVAILABLE");
    assert.match(err.message, /Failed to download Vineflower/);
  }
});

test("resolveVineflowerJar concurrent calls trigger only one download", async () => {
  const root = await mkdtemp(join(tmpdir(), "vf-concurrent-"));
  let downloadCount = 0;

  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("vineflower")) {
      downloadCount += 1;
      return new Response(Buffer.from("vineflower-binary"), { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;

  const [a, b] = await withEnv({ MCP_VINEFLOWER_VERSION: "1.11.1" }, () =>
    Promise.all([
      resolveVineflowerJar(root, undefined, fetchFn),
      resolveVineflowerJar(root, undefined, fetchFn)
    ])
  );

  assert.equal(a, b);
  assert.equal(downloadCount, 1);
});

test("resolveVineflowerJar does not share in-flight download across cache directories", async () => {
  const rootA = await mkdtemp(join(tmpdir(), "vf-concurrent-a-"));
  const rootB = await mkdtemp(join(tmpdir(), "vf-concurrent-b-"));
  let downloadCount = 0;
  let releaseFetch: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });

  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("vineflower")) {
      downloadCount += 1;
      await gate;
      return new Response(Buffer.from("vineflower-binary"), { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;

  const [pathA, pathB] = await withEnv({ MCP_VINEFLOWER_VERSION: "1.11.1" }, async () => {
    const promiseA = resolveVineflowerJar(rootA, undefined, fetchFn);
    const promiseB = resolveVineflowerJar(rootB, undefined, fetchFn);
    releaseFetch?.();
    return Promise.all([promiseA, promiseB]);
  });
  assert.notEqual(pathA, pathB);
  assert.ok(pathA.startsWith(rootA));
  assert.ok(pathB.startsWith(rootB));
  assert.equal(downloadCount, 2);
});
