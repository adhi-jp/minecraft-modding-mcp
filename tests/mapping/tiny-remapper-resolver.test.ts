import assert from "node:assert/strict";
import { expectAppErrorCode } from "../helpers/expect-app-error.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { ERROR_CODES } from "../../src/errors.ts";
import { resolveTinyRemapperJar } from "../../src/tiny-remapper-resolver.ts";
import { withEnv } from "../helpers/env.ts";

function makeTempDir(): string {
  const dir = join(tmpdir(), `mcp-test-remapper-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("resolveTinyRemapperJar returns override path when provided", async () => {
  const tempDir = makeTempDir();
  try {
    const overridePath = join(tempDir, "custom-remapper.jar");
    writeFileSync(overridePath, "fake jar");

    const result = await resolveTinyRemapperJar(tempDir, overridePath);
    assert.equal(result, overridePath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolveTinyRemapperJar throws INVALID_INPUT when the override path does not exist", async () => {
  const tempDir = makeTempDir();
  try {
    const missing = join(tempDir, "does-not-exist.jar");
    await assert.rejects(
      () => resolveTinyRemapperJar(tempDir, missing),
      (error: unknown) => {
        const appError = error as { code?: string; message?: string; details?: { nextAction?: string } };
        assert.equal(appError.code, ERROR_CODES.INVALID_INPUT);
        assert.match(appError.message ?? "", /does-not-exist\.jar/);
        assert.match(appError.details?.nextAction ?? "", /MCP_TINY_REMAPPER_JAR_PATH/);
        return true;
      }
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolveTinyRemapperJar returns a cached nondefault JAR without download", async () => {
  const tempDir = makeTempDir();
  try {
    const resourcesDir = join(tempDir, "resources");
    mkdirSync(resourcesDir, { recursive: true });

    const cachedPath = join(resourcesDir, "tiny-remapper-0.10.2-fat.jar");
    writeFileSync(cachedPath, "fake cached jar");

    const result = await withEnv({ MCP_TINY_REMAPPER_VERSION: "0.10.2" }, () =>
      resolveTinyRemapperJar(tempDir, undefined, async () => { throw new Error("unexpected download"); })
    );
    assert.equal(result, cachedPath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolveTinyRemapperJar refuses to cache a default download with the wrong SHA-256", async (t) => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fetchFn: typeof fetch = async () => new Response("wrong bytes");

  await withEnv({ MCP_TINY_REMAPPER_VERSION: undefined }, () =>
    assert.rejects(() => resolveTinyRemapperJar(root, undefined, fetchFn), {
      code: ERROR_CODES.REMAPPER_UNAVAILABLE,
      message: /SHA-256/
    })
  );
  assert.equal(existsSync(join(root, "resources", "tiny-remapper-0.10.3-fat.jar")), false);
});

test("resolveTinyRemapperJar checks the cache for the explicitly selected default version", async (t) => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resourcesDir = join(root, "resources");
  const cached = join(resourcesDir, "tiny-remapper-0.10.3-fat.jar");
  mkdirSync(resourcesDir);
  writeFileSync(cached, "wrong cached bytes");
  let requests = 0;
  const fetchFn: typeof fetch = async () => {
    requests += 1;
    return new Response("wrong replacement bytes");
  };

  await withEnv({ MCP_TINY_REMAPPER_VERSION: "0.10.3" }, async () => {
    await Promise.all([1, 2].map(() =>
      assert.rejects(() => resolveTinyRemapperJar(root, undefined, fetchFn), {
        code: ERROR_CODES.REMAPPER_UNAVAILABLE,
        message: /SHA-256/
      })
    ));
  });
  assert.equal(requests, 1);
  assert.equal(readFileSync(cached, "utf8"), "wrong cached bytes");
});

test("resolveTinyRemapperJar throws REMAPPER_UNAVAILABLE on download failure", async () => {
  const tempDir = makeTempDir();
  try {
    // Mock fetch that always returns 404
    const mockFetch = (async () =>
      new Response("Not found", { status: 404 })) as unknown as typeof fetch;

    await assert.rejects(
      () => resolveTinyRemapperJar(tempDir, undefined, mockFetch),
      expectAppErrorCode(ERROR_CODES.REMAPPER_UNAVAILABLE)
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolveTinyRemapperJar deduplicates concurrent downloads", async () => {
  const tempDir = makeTempDir();
  let fetchCount = 0;

  try {
    const resourcesDir = join(tempDir, "resources");
    mkdirSync(resourcesDir, { recursive: true });

    const expectedPath = join(resourcesDir, "tiny-remapper-0.10.2-fat.jar");

    const mockFetch = (async () => {
      fetchCount++;
      return new Response("jar content", {
        status: 200,
        headers: { "content-length": "11" }
      });
    }) as unknown as typeof fetch;

    // Launch two concurrent resolutions
    const [result1, result2] = await withEnv({ MCP_TINY_REMAPPER_VERSION: "0.10.2" }, () =>
      Promise.all([
        resolveTinyRemapperJar(tempDir, undefined, mockFetch),
        resolveTinyRemapperJar(tempDir, undefined, mockFetch)
      ])
    );

    // Both should succeed
    assert.ok(existsSync(result1));
    assert.ok(existsSync(result2));
    assert.equal(result1, expectedPath);
    assert.equal(result2, expectedPath);
    // The whole point of the in-flight lock: two concurrent resolutions must collapse
    // into a single network download rather than racing two downloads to the same path.
    assert.equal(fetchCount, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
