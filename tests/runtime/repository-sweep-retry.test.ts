import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  clearRememberedRejections,
  isDownloadSidecarPath,
  resolveCachedDownload
} from "../../src/repo-downloader.ts";
import { loadConfig } from "../../src/config.ts";
import { resolveSourceTarget } from "../../src/source-resolver.ts";
import { withEnv, withGlobalFetch, withGradleUserHome } from "../helpers/env.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

/**
 * The whole point of this file is a module-level record set, so every test has
 * to start from an empty one: two tests in this process that name the same url
 * would otherwise read each other's verdicts.
 */
function isolateRememberedRejections(): void {
  clearRememberedRejections();
}

/** A counting fetch stub. `answer` returns the Response for one url. */
function countingFetch(answer: (url: string) => Response | Promise<Response>): {
  fetchFn: typeof fetch;
  urls: string[];
} {
  const urls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    return await answer(url);
  }) as typeof fetch;
  return { fetchFn, urls };
}

// ---------------------------------------------------------------------------
// The record itself.
// ---------------------------------------------------------------------------

test("resolveCachedDownload(immutable) answers a second call from the remembered 404 without a request", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-hit-"));
  const url = "https://repo.example.test/com/example/absent/1.0.0/absent-1.0.0-sources.jar";
  const destination = join(root, "absent-sources.jar");
  const { fetchFn, urls } = countingFetch(() => new Response("not found", { status: 404 }));

  const first = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });
  const second = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });

  assert.equal(urls.length, 1, "the second call must not reach the repository at all");
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.deepEqual(second, first, "the remembered answer must be the answer that was recorded");
});

test("resolveCachedDownload(immutable) asks again once the remembered 403 has expired", async (t) => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-expiry-"));
  const url = "https://repo.example.test/com/example/late/1.0.0/late-1.0.0-sources.jar";
  const destination = join(root, "late-sources.jar");
  const { fetchFn, urls } = countingFetch(() => new Response("forbidden", { status: 403 }));

  // Only Date is mocked: the abort timer inside the transfer stays real.
  t.mock.timers.enable({ apis: ["Date"] });

  await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    artifactKind: "sources",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });
  await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    artifactKind: "sources",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });
  assert.equal(urls.length, 1, "inside the window the record answers");

  // A 403 can be a temporary access restriction, so it keeps the five-minute window.
  t.mock.timers.tick(5 * 60_000 + 1);

  await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    artifactKind: "sources",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });
  assert.equal(urls.length, 2, "an expired record must not keep answering");
});

for (const status of [404, 410]) {
  test(`resolveCachedDownload(immutable) keeps answering a remembered ${status} for a sources jar after five minutes and asks again after six hours`, async (t) => {
    isolateRememberedRejections();
    const root = await mkdtemp(join(tmpdir(), `remembered-rejection-${status}-expiry-`));
    const url = "https://repo.example.test/com/example/gone/1.0.0/gone-1.0.0-sources.jar";
    const destination = join(root, "gone-sources.jar");
    const { fetchFn, urls } = countingFetch(() => new Response("gone", { status }));
    const options = { freshness: "immutable", artifactKind: "sources", retries: 0, timeoutMs: 1_000, fetchFn } as const;
    const sixHoursMs = 6 * 60 * 60_000;

    // Only Date is mocked: the abort timer inside the transfer stays real.
    t.mock.timers.enable({ apis: ["Date"] });

    await resolveCachedDownload(url, destination, options);

    t.mock.timers.tick(5 * 60_000 + 1);
    await resolveCachedDownload(url, destination, options);
    assert.equal(urls.length, 1, `a ${status} must still be answered from the record after five minutes`);

    // One millisecond short of six hours since the record was made.
    t.mock.timers.tick(sixHoursMs - (5 * 60_000 + 1) - 1);
    await resolveCachedDownload(url, destination, options);
    assert.equal(urls.length, 1, `a ${status} must still be answered from the record just inside six hours`);

    t.mock.timers.tick(2);
    await resolveCachedDownload(url, destination, options);
    assert.equal(urls.length, 2, `a ${status} record must expire after six hours`);
  });
}

test("a remembered sources probe does not delay a binary request for the same URL beyond five minutes", async (t) => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-shared-url-"));
  const url = "https://repo.example.test/com/example/shared/1.0/shared-1.0-api-sources.jar";
  const destination = join(root, "shared.jar");
  let published = false;
  const { fetchFn, urls } = countingFetch(() => published
    ? new Response("artifact bytes")
    : new Response("not found", { status: 404 }));
  const options = { freshness: "immutable", retries: 0, timeoutMs: 1_000, fetchFn } as const;
  const sourceOptions = { ...options, artifactKind: "sources" } as const;

  t.mock.timers.enable({ apis: ["Date"] });
  assert.equal((await resolveCachedDownload(url, destination, sourceOptions)).ok, false);
  assert.equal((await resolveCachedDownload(url, destination, options)).ok, false);
  assert.equal(urls.length, 1, "both probes reuse the rejection within five minutes");

  t.mock.timers.tick(5 * 60_000 + 1);
  published = true;
  assert.equal((await resolveCachedDownload(url, destination, sourceOptions)).ok, false);
  assert.equal(urls.length, 1, "the sources probe is still cached");
  assert.equal((await resolveCachedDownload(url, destination, options)).ok, true);
  assert.equal(urls.length, 2, "the binary probe asks the repository again");
});

test("a release ending in -sources can resolve its newly published binary after five minutes", async (t) => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-binary-version-"));
  const jarPath = join(root, "fixture.jar");
  await createJar(jarPath, { "com/example/Late.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe]) });
  const jar = new Uint8Array(await readFile(jarPath));
  const repo = "https://repo.example.test";
  const sourceUrl = `${repo}/com/example/late/1.0-sources/late-1.0-sources-sources.jar`;
  const binaryUrl = `${repo}/com/example/late/1.0-sources/late-1.0-sources.jar`;
  let published = false;
  const { fetchFn, urls } = countingFetch((url) => published && url === binaryUrl
    ? new Response(jar)
    : new Response("not found", { status: 404 }));
  const config = buildTestConfig(root, { sourceRepos: [repo] });
  const target = { kind: "coordinate", value: "com.example:late:1.0-sources" } as const;
  const options = { allowDecompile: true };

  t.mock.timers.enable({ apis: ["Date"] });
  await withGradleUserHome(join(root, "gradle-home"), async () => {
    await withGlobalFetch(fetchFn, async () => {
      await assert.rejects(resolveSourceTarget(target, options, config), { code: "ERR_SOURCE_NOT_FOUND" });
      assert.deepEqual(urls, [sourceUrl, binaryUrl]);

      t.mock.timers.tick(5 * 60_000 + 1);
      published = true;
      const resolved = await resolveSourceTarget(target, options, config);
      assert.equal(resolved.repoUrl, binaryUrl);
      assert.equal(resolved.isDecompiled, true);
      assert.deepEqual(urls, [sourceUrl, binaryUrl, binaryUrl], "only the binary is fetched again");
    });
  });
});

test("resolveCachedDownload(immutable) never remembers a repository that answered 5xx", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-5xx-"));
  const url = "https://repo.example.test/com/example/flaky/1.0.0/flaky-1.0.0-sources.jar";
  const destination = join(root, "flaky-sources.jar");
  const payload = Buffer.from("real-bytes");
  let answered = 0;
  const { fetchFn, urls } = countingFetch(() => {
    answered += 1;
    return answered === 1
      ? new Response("upstream is unwell", { status: 503 })
      : new Response(payload, { status: 200 });
  });

  const first = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });
  const second = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });

  assert.equal(first.ok, false);
  assert.equal(urls.length, 2, "a transient failure must cost one more request, not a lockout");
  assert.equal(second.ok, true, "the artifact must be reachable on the very next call");
});

test("resolveCachedDownload(immutable) never remembers a request that threw", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-throw-"));
  const url = "https://repo.example.test/com/example/blip/1.0.0/blip-1.0.0-sources.jar";
  const destination = join(root, "blip-sources.jar");
  const payload = Buffer.from("real-bytes");
  let answered = 0;
  const { fetchFn, urls } = countingFetch(() => {
    answered += 1;
    if (answered === 1) {
      throw new Error("ECONNRESET");
    }
    return new Response(payload, { status: 200 });
  });

  await assert.rejects(
    resolveCachedDownload(url, destination, {
      freshness: "immutable",
      retries: 0,
      timeoutMs: 1_000,
      fetchFn
    })
  );
  const second = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });

  assert.equal(urls.length, 2, "a network blip must be retried on the next call");
  assert.equal(second.ok, true);
});

test("resolveCachedDownload(revalidate) never remembers a rejection, because a -SNAPSHOT is republished", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-snapshot-"));
  const url =
    "https://repo.example.test/com/example/mod/1.0.0-SNAPSHOT/mod-1.0.0-SNAPSHOT-sources.jar";
  const destination = join(root, "snapshot-sources.jar");
  const payload = Buffer.from("published-at-last");
  let answered = 0;
  const { fetchFn, urls } = countingFetch(() => {
    answered += 1;
    return answered === 1
      ? new Response("not found", { status: 404 })
      : new Response(payload, { status: 200 });
  });

  const first = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });
  const second = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });

  assert.equal(first.ok, false);
  assert.equal(urls.length, 2, "a mutable coordinate must be asked about every time");
  assert.equal(second.ok, true);
});

test("resolveCachedDownload keeps a remembered rejection to the cache slot that earned it", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-slot-"));
  const url = "https://repo.example.test/com/example/shared/1.0.0/shared-1.0.0-sources.jar";
  const { fetchFn, urls } = countingFetch(() => new Response("not found", { status: 404 }));

  await resolveCachedDownload(url, join(root, "cache-a", "shared-sources.jar"), {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });
  await resolveCachedDownload(url, join(root, "cache-b", "shared-sources.jar"), {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });

  assert.equal(urls.length, 2, "a second cache directory must not inherit the first's verdict");
});

// ---------------------------------------------------------------------------
// What it buys the repository sweep.
// ---------------------------------------------------------------------------

for (const status of [404, 410]) {
  test(`a fresh worker reuses only default repository source ${status} until the original expiry`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "sweep-persist-"));
    const target = { kind: "coordinate", value: "com.example:api:1" } as const;
    await createJar(join(root, "m2/com/example/api/1/api-1.jar"), { "pkg/T.class": Buffer.from([1]) });
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { fetchFn, urls } = countingFetch((url) => new Response(null, {
      status: url.includes("fabricmc") ? status : 403
    }));
    await withEnv({ GRADLE_USER_HOME: join(root, "gradle"), MCP_SOURCE_REPOS: undefined }, async () => {
      const { sourceRepos, minecraftLibraryRepo } = loadConfig();
      const config = buildTestConfig(root, { sourceRepos, minecraftLibraryRepo });
      const lookup = async () => {
        clearRememberedRejections();
        urls.length = 0;
        return resolveSourceTarget(target, { allowDecompile: true }, config);
      };
      await withGlobalFetch(fetchFn, async () => {
        const first = await lookup();
        assert.equal(urls.length, sourceRepos.length);
        const retry = urls.filter((url) => !url.includes("fabricmc"));
        assert.equal(retry.length, sourceRepos.length - 1);
        now += 6 * 60 * 60_000 - 1;
        assert.equal((await lookup()).artifactId, first.artifactId);
        assert.deepEqual(urls, retry);
        now++;
        await lookup();
        assert.equal(urls.length, sourceRepos.length);
        config.sourceRepos = ["https://private.example.test"];
        await lookup();
        await lookup();
        assert.equal(urls.length, 1);
      });
    });
  });
}

test("persistent source absences ignore invalid records, prefer bytes and forget successful binary retries", async () => {
  const root = await mkdtemp(join(tmpdir(), "absence-"));
  const path = join(root, "a.jar");
  const url = "https://repo.example.test/a.jar";
  let status = 404;
  const { fetchFn, urls } = countingFetch(() => new Response("body", { status }));
  const lookup = (artifactKind: "sources" | "binary" = "sources", freshness: "immutable" | "revalidate" = "immutable") => {
    clearRememberedRejections();
    return resolveCachedDownload(url, path, { artifactKind, freshness, persistSourceAbsence: true, fetchFn, retries: 0 });
  };
  await writeFile(path, "");
  await lookup();
  await lookup();
  assert.equal(urls.length, 1);
  await unlink(path);
  const files = await readdir(root);
  assert.equal(files.length, 1);
  assert.ok(isDownloadSidecarPath(files[0]));
  const slot = join(root, files[0]);
  const record = JSON.parse(await readFile(slot, "utf8"));
  assert.deepEqual(Object.keys(record).sort(), ["key", "recordedAt", "statusCode", "version"]);
  for (const data of ["{", JSON.stringify({ ...record, key: "other" }),
    JSON.stringify({ ...record, recordedAt: Date.now() + 60000 }), JSON.stringify({ ...record, statusCode: 503 })]) {
    await writeFile(slot, data);
    const count = urls.length;
    await lookup();
    assert.equal(urls.length, count + 1);
  }
  await writeFile(path, "local");
  assert.equal((await lookup()).ok, true);
  await unlink(path);
  await lookup();
  const count = urls.length;
  await lookup("sources", "revalidate");
  assert.equal(urls.length, count + 1);
  // A clock rollback makes the record temporarily unreadable. A successful
  // binary transfer must retire it before the clock catches up.
  await writeFile(slot, JSON.stringify({ ...record, recordedAt: Date.now() + 60000 }));
  status = 200;
  assert.equal((await lookup("binary")).ok, true);
  assert.ok(!(await readdir(root)).includes(files[0]));
  await unlink(path);
  assert.equal((await lookup()).ok, true);
});

test("resolveSourceTarget(targetKind=coordinate) repeats a binary-only resolve without re-sweeping the repositories", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "sweep-retry-binary-only-"));
  const localBinaryJarPath = join(
    root,
    "m2",
    "com",
    "example",
    "binary-only",
    "1.0.0",
    "binary-only-1.0.0.jar"
  );
  await createJar(localBinaryJarPath, {
    "com/example/BinaryOnly.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
  });

  const { fetchFn, urls } = countingFetch(() => new Response("not found", { status: 404 }));
  const config = buildTestConfig(root, {
    sourceRepos: ["https://repo-one.example.test", "https://repo-two.example.test"]
  });
  const target = { kind: "coordinate", value: "com.example:binary-only:1.0.0" } as const;

  await withGradleUserHome(join(root, "gradle-home"), async () => {
    await withGlobalFetch(fetchFn, async () => {
      const first = await resolveSourceTarget(target, { allowDecompile: true }, config);
      const sweptOnFirstCall = urls.length;
      const second = await resolveSourceTarget(target, { allowDecompile: true }, config);

      assert.equal(
        sweptOnFirstCall,
        2,
        "the first call asks both repositories for the sources jar that does not exist"
      );
      assert.equal(
        urls.length,
        sweptOnFirstCall,
        "the repeat call must not re-ask a repository that already said no"
      );

      // The repeat still resolves to the same artifact, which is what lets the
      // ingest that follows it recognise the index it already built.
      assert.equal(first.origin, "local-m2");
      assert.equal(first.isDecompiled, true);
      assert.equal(first.binaryJarPath, localBinaryJarPath);
      assert.equal(second.artifactId, first.artifactId);
      assert.equal(second.artifactSignature, first.artifactSignature);
      assert.equal(second.binaryJarPath, first.binaryJarPath);
      assert.equal(second.origin, first.origin);
      assert.equal(second.isDecompiled, first.isDecompiled);
    });
  });
});

// ---------------------------------------------------------------------------
// 403 and 410 are the other two members of DEFINITIVE_REJECTION_STATUS_CODES
// (src/repo-downloader.ts): the module documents all three as a repository's
// definitive answer about the artifact, not about its own health, so they must
// be remembered and must drive the repository sweep exactly like a 404.
// ---------------------------------------------------------------------------

test("resolveCachedDownload(immutable) answers a second call from the remembered 403 without a request", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-403-hit-"));
  const url = "https://repo.example.test/com/example/refused/1.0.0/refused-1.0.0-sources.jar";
  const destination = join(root, "refused-sources.jar");
  const { fetchFn, urls } = countingFetch(() => new Response("forbidden", { status: 403 }));

  const first = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });
  const second = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });

  assert.equal(urls.length, 1, "the second call must not reach the repository at all");
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.deepEqual(second, first, "the remembered answer must be the answer that was recorded");
});

test("resolveCachedDownload(immutable) answers a second call from the remembered 410 without a request", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "remembered-rejection-410-hit-"));
  const url = "https://repo.example.test/com/example/gone/1.0.0/gone-1.0.0-sources.jar";
  const destination = join(root, "gone-sources.jar");
  const { fetchFn, urls } = countingFetch(() => new Response("gone", { status: 410 }));

  const first = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });
  const second = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 1_000,
    fetchFn
  });

  assert.equal(urls.length, 1, "the second call must not reach the repository at all");
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.deepEqual(second, first, "the remembered answer must be the answer that was recorded");
});

test("resolveSourceTarget(targetKind=coordinate) repeats a binary-only resolve without re-sweeping the repositories after a 403", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "sweep-retry-403-binary-only-"));
  const localBinaryJarPath = join(
    root,
    "m2",
    "com",
    "example",
    "refused-binary",
    "1.0.0",
    "refused-binary-1.0.0.jar"
  );
  await createJar(localBinaryJarPath, {
    "com/example/RefusedBinary.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
  });

  const { fetchFn, urls } = countingFetch(() => new Response("forbidden", { status: 403 }));
  const config = buildTestConfig(root, {
    sourceRepos: ["https://repo-one.example.test", "https://repo-two.example.test"]
  });
  const target = { kind: "coordinate", value: "com.example:refused-binary:1.0.0" } as const;

  await withGradleUserHome(join(root, "gradle-home"), async () => {
    await withGlobalFetch(fetchFn, async () => {
      const first = await resolveSourceTarget(target, { allowDecompile: true }, config);
      const sweptOnFirstCall = urls.length;
      const second = await resolveSourceTarget(target, { allowDecompile: true }, config);

      assert.equal(
        sweptOnFirstCall,
        2,
        "the first call asks both repositories for the sources jar that does not exist"
      );
      assert.equal(
        urls.length,
        sweptOnFirstCall,
        "the repeat call must not re-ask a repository that already refused"
      );

      assert.equal(first.origin, "local-m2");
      assert.equal(first.isDecompiled, true);
      assert.equal(first.binaryJarPath, localBinaryJarPath);
      assert.equal(second.artifactId, first.artifactId);
      assert.equal(second.artifactSignature, first.artifactSignature);
      assert.equal(second.binaryJarPath, first.binaryJarPath);
      assert.equal(second.origin, first.origin);
      assert.equal(second.isDecompiled, first.isDecompiled);
    });
  });
});

test("resolveSourceTarget(targetKind=coordinate) repeats a binary-only resolve without re-sweeping the repositories after a 410", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "sweep-retry-410-binary-only-"));
  const localBinaryJarPath = join(
    root,
    "m2",
    "com",
    "example",
    "withdrawn-binary",
    "1.0.0",
    "withdrawn-binary-1.0.0.jar"
  );
  await createJar(localBinaryJarPath, {
    "com/example/WithdrawnBinary.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
  });

  const { fetchFn, urls } = countingFetch(() => new Response("gone", { status: 410 }));
  const config = buildTestConfig(root, {
    sourceRepos: ["https://repo-one.example.test", "https://repo-two.example.test"]
  });
  const target = { kind: "coordinate", value: "com.example:withdrawn-binary:1.0.0" } as const;

  await withGradleUserHome(join(root, "gradle-home"), async () => {
    await withGlobalFetch(fetchFn, async () => {
      const first = await resolveSourceTarget(target, { allowDecompile: true }, config);
      const sweptOnFirstCall = urls.length;
      const second = await resolveSourceTarget(target, { allowDecompile: true }, config);

      assert.equal(
        sweptOnFirstCall,
        2,
        "the first call asks both repositories for the sources jar that does not exist"
      );
      assert.equal(
        urls.length,
        sweptOnFirstCall,
        "the repeat call must not re-ask a repository that already said it is gone"
      );

      assert.equal(first.origin, "local-m2");
      assert.equal(first.isDecompiled, true);
      assert.equal(first.binaryJarPath, localBinaryJarPath);
      assert.equal(second.artifactId, first.artifactId);
      assert.equal(second.artifactSignature, first.artifactSignature);
      assert.equal(second.binaryJarPath, first.binaryJarPath);
      assert.equal(second.origin, first.origin);
      assert.equal(second.isDecompiled, first.isDecompiled);
    });
  });
});

test("resolveSourceTarget(targetKind=coordinate) still prefers published sources after a transient sources failure", async () => {
  isolateRememberedRejections();
  const root = await mkdtemp(join(tmpdir(), "sweep-retry-transient-"));
  const localBinaryJarPath = join(
    root,
    "m2",
    "com",
    "example",
    "flaky-sources",
    "2.0.0",
    "flaky-sources-2.0.0.jar"
  );
  await createJar(localBinaryJarPath, {
    "com/example/FlakySources.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe])
  });

  const sourcesFixture = join(root, "published-sources.jar");
  await createJar(sourcesFixture, {
    "com/example/FlakySources.java": ["package com.example;", "public class FlakySources {}"].join(
      "\n"
    )
  });
  const sourcesBytes = await readFile(sourcesFixture);

  let sourceRequests = 0;
  const { fetchFn } = countingFetch((url) => {
    if (!url.endsWith("-sources.jar")) {
      return new Response("not found", { status: 404 });
    }
    sourceRequests += 1;
    return sourceRequests === 1
      ? new Response("upstream is unwell", { status: 503 })
      : new Response(sourcesBytes, { status: 200 });
  });

  const config = buildTestConfig(root, { sourceRepos: ["https://repo-one.example.test"] });
  const target = { kind: "coordinate", value: "com.example:flaky-sources:2.0.0" } as const;

  await withGradleUserHome(join(root, "gradle-home"), async () => {
    await withGlobalFetch(fetchFn, async () => {
      const first = await resolveSourceTarget(target, { allowDecompile: true }, config);
      const second = await resolveSourceTarget(target, { allowDecompile: true }, config);

      // The transient failure sent the first call to the local binary, which is
      // the decompile fallback the cascade keeps behind the sources legs.
      assert.equal(first.origin, "local-m2");
      assert.equal(first.isDecompiled, true);

      // And the very next call gets the real published sources: a 503 is never
      // remembered, so the repository is asked again.
      assert.equal(sourceRequests, 2);
      assert.equal(second.origin, "remote-repo");
      assert.equal(second.isDecompiled, false);
      assert.ok(second.sourceJarPath);
    });
  });
});
