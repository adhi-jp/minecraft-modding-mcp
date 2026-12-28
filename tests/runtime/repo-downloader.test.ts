import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createError, ERROR_CODES, isAppError } from "../../src/errors.ts";
import {
  defaultDownloadPath,
  discardCachedDownload,
  downloadSidecarPath,
  downloadToCache,
  isDownloadSidecarPath,
  loadMaxDownloadBytes,
  resolveCachedDownload,
  resolveRetryAfterMs
} from "../../src/repo-downloader.ts";
import { CURRENT_SIDECAR_VERSION, sha256Of, writeSidecarFor } from "../helpers/download-sidecar.ts";

/**
 * The production cap on a honoured `Retry-After`, pinned here rather than read
 * from source so a regression toward trusting the header whole fails loudly.
 */
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * The conditional validators in `headers`, matched the way HTTP matches header
 * names: case-insensitively.
 *
 * Asserting on one exact spelling is how a validator sneaks through - a caller
 * writes `if-none-match`, the assertion looks for `If-None-Match`, and a request
 * that is still conditional reads as unconditional. The full RFC 9110 set is
 * listed here rather than just the two this module sends, because the property
 * under test is "no validator from any source", not "not the one we know about".
 */
function conditionalHeadersIn(headers: Record<string, string>): Record<string, string> {
  const conditional = new Set([
    "if-match",
    "if-none-match",
    "if-modified-since",
    "if-unmodified-since",
    "if-range"
  ]);
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => conditional.has(name.toLowerCase()))
  );
}

/** A fetch stub that fails the test if it is ever called. */
function forbiddenFetch(seen: { calls: number }): typeof fetch {
  return (async () => {
    seen.calls += 1;
    return new Response("network-should-not-be-reached", { status: 200 });
  }) as typeof fetch;
}

test("downloadToCache rejects non-http schemes", async () => {
  await assert.rejects(
    () => downloadToCache("ftp://example.com/file.jar", "/tmp/ignored.jar"),
    /Unsupported scheme/
  );
});

test("downloadToCache retries 429 and then succeeds", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-retry-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("", { status: 429, headers: { "retry-after": "0" } });
    }
    return new Response(Buffer.from("jar-bytes"), {
      status: 200,
      headers: {
        etag: "etag-1",
        "last-modified": "Mon, 01 Jan 2024 00:00:00 GMT"
      }
    });
  }) as typeof fetch;

  const result = await downloadToCache("https://repo.example.com/a.jar", destination, {
    retries: 1,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
  assert.equal(result.path, destination);
  assert.equal(result.etag, "etag-1");
  const bytes = await readFile(destination, "utf8");
  assert.equal(bytes, "jar-bytes");
});

test("downloadToCache returns not-found metadata for 404", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-404-"));
  const destination = join(root, "missing.jar");
  const fetchFn: typeof fetch = (async () => new Response("", { status: 404 })) as typeof fetch;

  const result = await downloadToCache("https://repo.example.com/missing.jar", destination, {
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, false);
  assert.equal(result.statusCode, 404);
});

test("downloadToCache publishes bytes matching the expected SHA-256", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "downloader-checksum-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, "checked.jar");
  const bytes = "verified bytes";

  const result = await downloadToCache("https://repo.example.com/checked.jar", destination, {
    fetchFn: async () => new Response(bytes),
    expectedSha256: sha256Of(bytes)
  });

  assert.equal(result.ok, true);
  assert.equal(result.path, destination);
  assert.equal(await readFile(destination, "utf8"), bytes);
});

test("downloadToCache discards a checksum mismatch without overwriting or retrying", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "downloader-invalid-checksum-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, "checked.jar");
  await writeFile(destination, "prior bytes");
  let requests = 0;

  const result = await downloadToCache("https://repo.example.com/checked.jar", destination, {
    fetchFn: async () => {
      requests += 1;
      return new Response("incorrect bytes");
    },
    expectedSha256: sha256Of("verified bytes")
  });

  assert.equal(result.ok, false);
  assert.equal(result.checksumMismatch, true);
  assert.equal(result.path, undefined);
  assert.equal(requests, 1);
  assert.equal(await readFile(destination, "utf8"), "prior bytes");
  assert.deepEqual(await readdir(root), ["checked.jar"]);
});

test("downloadToCache checks SHA-1 before publishing the response", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "downloader-invalid-sha1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, "checked.jar");
  const expected = "verified fixture bytes";
  const delivered = "other fixture bytes";
  await writeFile(destination, expected);

  const result = await downloadToCache("https://repo.example.com/checked.jar", destination, {
    fetchFn: async () => new Response(delivered),
    expectedSha1: createHash("sha1").update(expected).digest("hex")
  });

  assert.equal(result.ok, false);
  assert.equal(result.actualSha1, createHash("sha1").update(delivered).digest("hex"));
  assert.equal(await readFile(destination, "utf8"), expected);
  assert.deepEqual(await readdir(root), ["checked.jar"]);
});

test("defaultDownloadPath is deterministic for the same URL", () => {
  const left = defaultDownloadPath("/tmp/cache", "https://repo.example.com/a.jar");
  const right = defaultDownloadPath("/tmp/cache", "https://repo.example.com/a.jar");
  assert.equal(left, right);
});

test("downloadToCache retries a 503 and then succeeds", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-5xx-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("", { status: 503 });
    }
    return new Response(Buffer.from("jar-bytes"), {
      status: 200,
      headers: { etag: "etag-5xx" }
    });
  }) as typeof fetch;

  const result = await downloadToCache("https://repo.example.com/a.jar", destination, {
    retries: 1,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
  assert.equal(result.etag, "etag-5xx");
  assert.equal(await readFile(destination, "utf8"), "jar-bytes");
});

test("downloadToCache gives up with ok:false after exhausting retries on a persistent 503", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-5xx-exhaust-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    return new Response("", { status: 503 });
  }) as typeof fetch;

  const result = await downloadToCache("https://repo.example.com/a.jar", destination, {
    retries: 1,
    timeoutMs: 2_000,
    fetchFn
  });

  // initial attempt + one retry, then give up rather than loop forever
  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.statusCode, 503);
});

test("downloadToCache returns metadata without retrying on a non-retryable 403", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-403-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    return new Response("", {
      status: 403,
      headers: {
        etag: "etag-403",
        "last-modified": "Tue, 02 Jan 2024 00:00:00 GMT",
        "content-length": "123"
      }
    });
  }) as typeof fetch;

  const result = await downloadToCache("https://repo.example.com/secret.jar", destination, {
    retries: 3,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.statusCode, 403);
  assert.equal(result.etag, "etag-403");
  assert.equal(result.lastModified, "Tue, 02 Jan 2024 00:00:00 GMT");
  assert.equal(result.contentLength, 123);
});

test("downloadToCache honors a positive retry-after header delay", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-retry-after-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("", { status: 429, headers: { "retry-after": "1" } });
    }
    return new Response(Buffer.from("ok-bytes"), { status: 200 });
  }) as typeof fetch;

  // performance.now() is monotonic. Date.now() is the wall clock, which jumps
  // backwards under load on WSL2 and made this assertion read ~100ms for a sleep
  // that genuinely took a second.
  const startedAt = performance.now();
  const result = await downloadToCache("https://repo.example.com/a.jar", destination, {
    retries: 1,
    timeoutMs: 5_000,
    fetchFn
  });
  const elapsed = performance.now() - startedAt;

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
  // A 1s retry-after must dominate the ~200ms exponential backoff, proving the
  // positive retry-after was honored rather than the default delay.
  assert.ok(elapsed >= 900, `expected >= ~1s retry-after delay, got ${elapsed}ms`);
});

test("downloadToCache caps an unreasonable retry-after instead of honoring it whole", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const root = await mkdtemp(join(tmpdir(), "downloader-retry-after-cap-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      // Far past any reasonable retry pace - proves the header is capped,
      // not trusted whole, per the "Retry-After can suspend a tool call far
      // beyond its configured timeout" review finding.
      return new Response("", { status: 429, headers: { "retry-after": "10000" } });
    }
    return new Response(Buffer.from("ok-bytes"), { status: 200 });
  }) as typeof fetch;

  const resultPromise = downloadToCache("https://repo.example.com/a.jar", destination, {
    retries: 1,
    timeoutMs: 60_000,
    fetchFn
  });

  // Real setImmediate (not mocked) flushes the microtasks between the first
  // fetch resolving and the retry's `sleep()` actually scheduling its
  // (mocked) setTimeout, so the tick below lands after that timer exists.
  await new Promise((resolve) => setImmediate(resolve));

  t.mock.timers.tick(MAX_RETRY_AFTER_MS - 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, "must not retry before the capped delay elapses");

  t.mock.timers.tick(2);
  const result = await resultPromise;

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
});

test("downloadToCache types a network error as a repository fetch failure once retries are exhausted", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-neterr-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    throw new Error("network down");
  }) as typeof fetch;

  await assert.rejects(
    () =>
      downloadToCache("https://repo.example.com/a.jar", destination, {
        retries: 1,
        timeoutMs: 2_000,
        fetchFn
      }),
    (error: unknown) => {
      // Raw, this reached the tool boundary as ERR_INTERNAL: a server bug,
      // when what failed was the network.
      assert.ok(isAppError(error), "a transport failure must not escape untyped");
      assert.equal(error.code, "ERR_REPO_FETCH_FAILED");
      assert.equal(error.message, 'Download failed for "https://repo.example.com/a.jar".');
      assert.equal(error.details?.url, "https://repo.example.com/a.jar");
      assert.equal(error.details?.cause, "network down");
      assert.equal(error.details?.timeoutMs, undefined);
      assert.equal(error.details?.nextAction, undefined);
      return true;
    }
  );
  assert.equal(calls, 2, "the failure is typed only after every retry has run");
});

/**
 * A fetch that answers only once its signal aborts, the way a request stalled
 * on a dead connection does. It rejects with the signal's reason, or with
 * `abortError` when given.
 */
function fetchThatWaitsForAbort(abortError?: unknown): typeof fetch {
  return ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      assert.ok(signal, "the download must pass its timeout signal to fetch");
      signal.addEventListener("abort", () => reject(abortError ?? signal.reason), { once: true });
    })) as typeof fetch;
}

/** A 200 whose body sends one chunk and then never ends. */
function fetchWithEndlessBody(): typeof fetch {
  return (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        }
      }),
      { status: 200 }
    )) as typeof fetch;
}

test("downloadToCache reports its own timeout with the limit, whether the request or the body stalls", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-timeout-"));
  const url = "https://repo.example.com/slow.jar";
  const timeoutMs = 50;

  const stalls: Array<{ label: string; fetchFn: typeof fetch }> = [
    { label: "request", fetchFn: fetchThatWaitsForAbort() },
    { label: "body", fetchFn: fetchWithEndlessBody() },
    // The timer fired, so this is a timeout even though the error that ended
    // the request carries a syscall.
    {
      label: "system-error",
      fetchFn: fetchThatWaitsForAbort(
        Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" })
      )
    }
  ];

  for (const { label, fetchFn } of stalls) {
    await assert.rejects(
      () =>
        downloadToCache(url, join(root, `${label}.jar`), {
          retries: 0,
          timeoutMs,
          fetchFn
        }),
      (error: unknown) => {
        assert.ok(isAppError(error), `a ${label} timeout must not escape untyped`);
        assert.equal(error.code, "ERR_REPO_FETCH_FAILED");
        assert.equal(
          error.message,
          `Download timed out for "${url}": no response or data for ${timeoutMs} ms.`
        );
        assert.equal(error.details?.url, url);
        assert.equal(error.details?.timeoutMs, timeoutMs, `a ${label} timeout must report the limit it hit`);
        assert.equal(typeof error.details?.cause, "string");
        assert.equal(
          error.details?.nextAction,
          undefined,
          `a ${label} timeout names no setting when the caller passed none`
        );
        return true;
      }
    );
  }

  // An already-typed error says more than the timeout does, even when the
  // timer fired first.
  const typedError = createError({ code: ERROR_CODES.REPO_FETCH_FAILED, message: "already typed" });
  await assert.rejects(
    () =>
      downloadToCache(url, join(root, "typed.jar"), {
        retries: 0,
        timeoutMs,
        fetchFn: fetchThatWaitsForAbort(typedError)
      }),
    (error: unknown) => {
      assert.equal(error, typedError, "an already-typed error must not be rewritten as a timeout");
      return true;
    }
  );

  assert.deepEqual(await readdir(root), [], "a timed-out transfer must leave no file behind");
});

/** Resolve after `ms` milliseconds on the real clock. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A 200 whose response arrives after `headersDelayMs` and whose body then
 * delivers `chunks.length` chunks, chunk `i` `chunks[i]` ms after the previous
 * one is asked for. With `stall`, the body never ends after its last chunk.
 * `state.lastDeliveredAt` is the `performance.now()` of the latest chunk.
 */
function fetchWithPacedBody(options: {
  headersDelayMs?: number;
  chunks: number[];
  stall?: boolean;
}): { fetchFn: typeof fetch; state: { delivered: number; lastDeliveredAt: number } } {
  const state = { delivered: 0, lastDeliveredAt: 0 };
  const fetchFn = (async () => {
    await delay(options.headersDelayMs ?? 0);
    let index = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (index >= options.chunks.length) {
            if (!options.stall) {
              controller.close();
            }
            return;
          }
          await delay(options.chunks[index]!);
          index += 1;
          state.delivered += 1;
          state.lastDeliveredAt = performance.now();
          controller.enqueue(new Uint8Array([index]));
        }
      },
      { highWaterMark: 0 }
    );
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  return { fetchFn, state };
}

// Real timers with wide margins: every gap stays at least 90 ms below the
// limit and every transfer runs at least three limits in total, so WSL timer
// jitter would have to exceed those margins to turn a live transfer into a
// timeout or a stalled one into a success.
const IDLE_TIMEOUT_MS = 200;

const liveTransfers: Array<{ label: string; headersDelayMs?: number; chunks: number[] }> = [
  // Sixteen chunks 40 ms apart: 640 ms in total, never 200 ms without data.
  { label: "chunked body", chunks: Array.from({ length: 16 }, () => 40) },
  // The response and the first chunk each arrive below the limit, but
  // together above it, so the wait for the first chunk starts at the response.
  {
    label: "delayed headers then a delayed first chunk",
    headersDelayMs: 110,
    chunks: [110, ...Array.from({ length: 8 }, () => 50)]
  }
];

for (const { label, headersDelayMs, chunks } of liveTransfers) {
  test(`downloadToCache keeps a download that runs past its timeout alive while data keeps arriving: ${label}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "downloader-idle-"));
    const { fetchFn, state } = fetchWithPacedBody({ headersDelayMs, chunks });
    const startedAt = performance.now();
    const result = await downloadToCache("https://repo.example.com/slow-but-live.jar", join(root, "a.jar"), {
      retries: 0,
      timeoutMs: IDLE_TIMEOUT_MS,
      fetchFn
    });
    const elapsed = performance.now() - startedAt;

    assert.equal(result.ok, true, "a download that never idles for the limit must succeed");
    assert.equal(state.delivered, chunks.length, "every chunk must be read");
    assert.equal(result.contentLength, chunks.length);
    assert.ok(
      elapsed >= 3 * IDLE_TIMEOUT_MS,
      `the transfer must run well past the limit in total, took ${elapsed} ms`
    );
  });
}

test("downloadToCache times out a body that stalls after several chunks, measured from the last chunk", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-idle-stall-"));
  const url = "https://repo.example.com/stalls.jar";
  const chunks = Array.from({ length: 10 }, () => 40);
  const { fetchFn, state } = fetchWithPacedBody({ chunks, stall: true });

  const startedAt = performance.now();
  await assert.rejects(
    () =>
      downloadToCache(url, join(root, "stalls.jar"), {
        retries: 0,
        timeoutMs: IDLE_TIMEOUT_MS,
        fetchFn
      }),
    (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, "ERR_REPO_FETCH_FAILED");
      assert.equal(
        error.message,
        `Download timed out for "${url}": no response or data for ${IDLE_TIMEOUT_MS} ms.`
      );
      assert.equal(error.details?.timeoutMs, IDLE_TIMEOUT_MS);
      return true;
    }
  );
  const rejectedAt = performance.now();
  const elapsed = rejectedAt - startedAt;

  assert.equal(state.delivered, chunks.length, "the timeout must not fire while chunks still arrive");
  assert.ok(
    elapsed >= 400 + IDLE_TIMEOUT_MS - 20,
    `the stall is measured from the last chunk (about 400 ms in), took ${elapsed} ms`
  );
  // Below two limits: the wait after the last chunk is one limit plus jitter,
  // never a longer one.
  const stalledFor = rejectedAt - state.lastDeliveredAt;
  assert.ok(
    stalledFor < 2 * IDLE_TIMEOUT_MS,
    `the timeout must fire one limit after the last chunk, fired after ${stalledFor} ms`
  );
  assert.deepEqual(await readdir(root), [], "a timed-out transfer must leave no file behind");
});

test("downloadToCache names the governing setting in a timeout reply only", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-timeout-setting-"));
  const url = "https://repo.example.com/a.jar";
  const timeoutMs = 50;

  await assert.rejects(
    () =>
      downloadToCache(url, join(root, "timeout.jar"), {
        retries: 0,
        timeoutMs,
        timeoutSetting: "MCP_FETCH_TIMEOUT_MS",
        fetchFn: fetchThatWaitsForAbort()
      }),
    (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, "ERR_REPO_FETCH_FAILED");
      assert.equal(
        error.details?.nextAction,
        `Raise MCP_FETCH_TIMEOUT_MS above ${timeoutMs} if the repository is slow to respond.`
      );
      return true;
    }
  );

  // A failure the timer did not cause gives the setting no say.
  await assert.rejects(
    () =>
      downloadToCache(url, join(root, "network.jar"), {
        retries: 0,
        timeoutMs: 2_000,
        timeoutSetting: "MCP_FETCH_TIMEOUT_MS",
        fetchFn: (async () => {
          throw new TypeError("fetch failed");
        }) as typeof fetch
      }),
    (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, "ERR_REPO_FETCH_FAILED");
      assert.equal(error.message, `Download failed for "${url}".`);
      assert.equal(error.details?.nextAction, undefined);
      return true;
    }
  );
});

test("downloadToCache types transport failures but passes system and typed errors through unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-classify-"));
  const url = "https://repo.example.com/a.jar";

  const transportErrorWithCode = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
    code: "ECONNREFUSED"
  });
  const readError = Object.assign(new Error("EIO: i/o error, read"), {
    code: "EIO",
    errno: -5,
    syscall: "read"
  });
  const typedError = createError({ code: ERROR_CODES.INVALID_INPUT, message: "already typed" });

  /** A 200 whose body fails after one chunk with `error`. */
  const failingBody = (error: Error): typeof fetch =>
    (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.error(error);
          }
        }),
        { status: 200 }
      )) as typeof fetch;
  const throwing = (error: unknown): typeof fetch =>
    (async () => {
      throw error;
    }) as typeof fetch;

  // A directory with an entry in it sits where the file should land, so the
  // body arrives in full and only the final rename fails.
  const blockedDestination = join(root, "blocked.jar");
  await mkdir(join(blockedDestination, "occupied"), { recursive: true });

  const expectTransport = (expectedCause: string) => (error: unknown) => {
    assert.ok(isAppError(error));
    assert.equal(error.code, "ERR_REPO_FETCH_FAILED");
    assert.equal(error.message, `Download failed for "${url}".`);
    assert.equal(error.details?.cause, expectedCause);
    assert.equal(error.details?.timeoutMs, undefined, "only this call's own timer is a timeout");
  };

  const rows: Array<{
    label: string;
    fetchFn: typeof fetch;
    destination?: string;
    check: (error: unknown) => void;
  }> = [
    {
      label: "a body-stream error without a syscall",
      fetchFn: failingBody(new Error("terminated")),
      check: expectTransport("terminated")
    },
    {
      label: "a fetch error that carries a code but no syscall",
      fetchFn: throwing(transportErrorWithCode),
      check: expectTransport("connect ECONNREFUSED 127.0.0.1:443")
    },
    {
      label: "an AbortError thrown before the timer fires",
      fetchFn: throwing(new DOMException("This operation was aborted", "AbortError")),
      check: expectTransport("This operation was aborted")
    },
    {
      label: "a body-stream error that carries a syscall",
      fetchFn: failingBody(readError),
      check: (error) => {
        assert.ok(!isAppError(error), "a system error must stay raw");
        const errno = error as NodeJS.ErrnoException;
        assert.equal(errno.code, "EIO");
        assert.equal(errno.syscall, "read");
        assert.equal(errno.message, readError.message);
      }
    },
    {
      label: "a final rename onto a non-empty directory",
      fetchFn: (async () => new Response(Buffer.from("jar-bytes"), { status: 200 })) as typeof fetch,
      destination: blockedDestination,
      check: (error) => {
        assert.ok(!isAppError(error), "a file-system error must stay raw");
        const errno = error as NodeJS.ErrnoException;
        assert.equal(errno.syscall, "rename");
        assert.equal(typeof errno.code, "string");
      }
    },
    {
      label: "a typed error thrown by fetch",
      fetchFn: throwing(typedError),
      check: (error) => {
        assert.equal(error, typedError, "an already-typed error must not be rewritten");
      }
    }
  ];

  // Every row runs before anything is reported, so one wrong arm does not hide
  // the state of the others.
  const failures: string[] = [];
  for (const { label, fetchFn, destination, check } of rows) {
    try {
      await assert.rejects(
        () =>
          downloadToCache(url, destination ?? join(root, "file.jar"), {
            retries: 0,
            timeoutMs: 2_000,
            fetchFn
          }),
        (error: unknown) => {
          check(error);
          return true;
        }
      );
    } catch (assertion) {
      failures.push(`${label}: ${(assertion as Error).message}`);
    }
  }
  assert.deepEqual(failures, []);
});

test("downloadToCache keeps credentials, query and fragment out of a failed download's error", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-safe-url-"));

  // The real fetch, which refuses a URL with credentials before it connects
  // and quotes the whole URL, secrets included, in its own message.
  await assert.rejects(
    () =>
      downloadToCache("https://user:secret@repo.example.com/a.jar?token=abc#frag", join(root, "a.jar"), {
        retries: 0,
        timeoutMs: 2_000
      }),
    (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, "ERR_REPO_FETCH_FAILED");
      const published = JSON.stringify({ message: error.message, details: error.details });
      for (const secret of ["user:secret", "secret@", "token=abc", "#frag"]) {
        assert.ok(!published.includes(secret), `"${secret}" must not appear in ${published}`);
      }
      assert.ok(
        error.message.includes("repo.example.com/a.jar"),
        `the message must still name the host and path: ${error.message}`
      );
      return true;
    }
  );
});

test("a downloadToCache retry window ends the call at once when no attempt can start inside it", async () => {
  const root = await mkdtemp(join(tmpdir(), "download-retry-window-"));
  const attempts = async (respond: () => Promise<Response>, options: { retryWindowMs: number; timeoutMs?: number }) => {
    let requests = 0;
    const startedAt = performance.now();
    const outcome = await downloadToCache("https://repo.example.test/demo.jar", join(root, "demo.jar"), {
      retries: 2,
      ...options,
      fetchFn: (async (_input: unknown, init?: RequestInit) => {
        requests += 1;
        return await Promise.race([
          respond(),
          new Promise<never>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))))
        ]);
      }) as typeof fetch
    }).catch((error: { code?: string }) => error);
    return { requests, outcome, ms: performance.now() - startedAt };
  };

  const pausing = await attempts(
    async () => new Response("busy", { status: 503, headers: { "retry-after": "20" } }),
    { retryWindowMs: 10_000 }
  );
  assert.deepEqual([pausing.requests, pausing.outcome], [1, { ok: false, statusCode: 503 }]);
  assert.ok(pausing.ms < 10_000, `took ${pausing.ms} ms, although the pause asked for is 20 s`);

  const silent = await attempts(() => new Promise<never>(() => {}), { retryWindowMs: 50, timeoutMs: 150 });
  assert.equal(silent.requests, 1, "the first attempt outlasted the window");
  assert.equal((silent.outcome as { code?: string }).code, ERROR_CODES.REPO_FETCH_FAILED);

  const refused = await attempts(async () => { throw new TypeError("fetch failed"); }, { retryWindowMs: 10_000 });
  assert.equal(refused.requests, 3, "quick failures are still retried");
});

test("downloadToCache can limit a whole attempt, so that a body that trickles without end stops", async () => {
  const root = await mkdtemp(join(tmpdir(), "download-whole-attempt-"));
  let requests = 0;
  let chunks = 0;
  const fetchFn = (async (_input: unknown, init?: RequestInit) => {
    requests += 1;
    return new Response(new ReadableStream({
      start(controller) {
        const trickle = setInterval(() => {
          chunks += 1;
          controller.enqueue(new Uint8Array(1));
        }, 10);
        // Without a limit on the whole attempt the download then succeeds, and the test fails instead of hanging.
        const end = setTimeout(() => {
          clearInterval(trickle);
          controller.close();
        }, 6_000);
        init!.signal!.addEventListener("abort", () => {
          clearInterval(trickle);
          clearTimeout(end);
        });
      }
    }));
  }) as typeof fetch;
  await assert.rejects(
    downloadToCache("https://repo.example.test/endless.jar", join(root, "endless.jar"), {
      retries: 0, timeoutMs: 1_000, limitWholeAttempt: true, fetchFn
    }),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, ERROR_CODES.REPO_FETCH_FAILED);
      assert.match(error.message, /not complete after 1000 ms\.$/);
      return true;
    }
  );
  assert.equal(requests, 1);
  assert.ok(chunks >= 5, `data kept arriving: ${chunks} chunks`);
  assert.deepEqual(await readdir(root), [], "no partial file stays");
});

test("resolveCachedDownload(immutable) adopts an already-cached jar that has no sidecar without touching the network", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-immutable-legacy-"));
  const destination = join(root, "legacy.jar");
  await writeFile(destination, "legacy-cached-bytes");
  const seen = { calls: 0 };

  const result = await resolveCachedDownload("https://repo.example.com/legacy.jar", destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn: forbiddenFetch(seen)
  });

  assert.equal(seen.calls, 0, "an immutable cache hit must never reach the network");
  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "hit");
  assert.equal(result.path, destination);
  assert.equal(result.contentLength, "legacy-cached-bytes".length);
  assert.equal(result.contentSha256, sha256Of("legacy-cached-bytes"));

  // The migration path must leave a sidecar behind so the next hit is free.
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.url, "https://repo.example.com/legacy.jar");
  assert.equal(sidecar.contentSha256, sha256Of("legacy-cached-bytes"));
  assert.equal(sidecar.contentLength, "legacy-cached-bytes".length);
});

test("resolveCachedDownload(immutable) serves the digest from a valid sidecar without rehashing or fetching", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-immutable-sidecar-"));
  const destination = join(root, "pinned.jar");
  const url = "https://repo.example.com/pinned.jar";
  await writeFile(destination, "pinned");
  // The record is a truthful description of the bytes beside it - anything else
  // would be a record the reader is supposed to reject. What proves the hit was
  // free is the *freshness* data: only the record carries `etag`, so a call that
  // discarded the record and re-derived the digest could not return one, and
  // would have overwritten the record with an etag-less one on the way out.
  await writeSidecarFor(destination, {
    url,
    contentSha256: sha256Of("pinned"),
    etag: "etag-pinned"
  });
  const recordBeforeHit = await readFile(downloadSidecarPath(destination), "utf8");
  const seen = { calls: 0 };

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn: forbiddenFetch(seen)
  });

  assert.equal(seen.calls, 0, "an immutable cache hit must never reach the network");
  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "hit");
  assert.equal(result.contentSha256, sha256Of("pinned"));
  assert.equal(result.contentLength, "pinned".length);
  assert.equal(result.etag, "etag-pinned", "a rehashing hit could not have produced this");
  assert.equal(
    await readFile(downloadSidecarPath(destination), "utf8"),
    recordBeforeHit,
    "a hit that re-derived the digest would have rewritten the record"
  );
});

test("resolveCachedDownload(immutable) treats a corrupt sidecar as absent and recovers", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-immutable-corrupt-"));
  const destination = join(root, "corrupt-meta.jar");
  const url = "https://repo.example.com/corrupt-meta.jar";
  await writeFile(destination, "still-good-bytes");
  await writeFile(downloadSidecarPath(destination), "{ this is not json");
  const seen = { calls: 0 };

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn: forbiddenFetch(seen)
  });

  assert.equal(seen.calls, 0);
  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "hit");
  assert.equal(result.contentSha256, sha256Of("still-good-bytes"));

  const rewritten = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(rewritten.contentSha256, sha256Of("still-good-bytes"));
});

test("resolveCachedDownload(revalidate) sends If-None-Match and keeps the cached bytes on 304", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-revalidate-304-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await writeFile(destination, "snapshot-bytes-v1");
  await writeSidecarFor(destination, {
    url,
    contentSha256: sha256Of("snapshot-bytes-v1"),
    etag: "etag-v1",
    lastModified: "Mon, 01 Jan 2024 00:00:00 GMT"
  });

  const sentHeaders: Array<Record<string, string>> = [];
  const fetchFn: typeof fetch = (async (_input: unknown, init?: RequestInit) => {
    sentHeaders.push({ ...((init?.headers ?? {}) as Record<string, string>) });
    return new Response(null, { status: 304, headers: { etag: "etag-v1" } });
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(sentHeaders.length, 1);
  assert.equal(sentHeaders[0]["If-None-Match"], "etag-v1");
  assert.equal(sentHeaders[0]["If-Modified-Since"], "Mon, 01 Jan 2024 00:00:00 GMT");
  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "revalidated");
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v1"));
  assert.equal(await readFile(destination, "utf8"), "snapshot-bytes-v1");
});

test("resolveCachedDownload(revalidate) re-derives the digest instead of trusting a sidecar the bytes on disk no longer match", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-revalidate-race-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await writeFile(destination, "snapshot-bytes-v1");
  await writeSidecarFor(destination, {
    url,
    contentSha256: sha256Of("snapshot-bytes-v1"),
    etag: "etag-v1",
    lastModified: "Mon, 01 Jan 2024 00:00:00 GMT"
  });

  // Simulates a concurrent resolve of the same mutable coordinate landing
  // its own (newer) bytes while this request's conditional check is still in
  // flight - this call's own sidecar read happened before this write.
  const fetchFn: typeof fetch = (async () => {
    await writeFile(destination, "snapshot-bytes-v2-concurrent-write");
    return new Response(null, { status: 304, headers: { etag: "etag-v1" } });
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "revalidated");
  // Must describe the bytes actually on disk (v2), not the pre-request
  // sidecar snapshot (v1) - a stale-but-trusted digest would report v1's hash
  // here while the file the caller reads back holds v2's bytes.
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v2-concurrent-write"));
  assert.notEqual(result.contentSha256, sha256Of("snapshot-bytes-v1"));
});

test("resolveCachedDownload(revalidate) replaces the bytes and the digest on a 200", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-revalidate-200-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await writeFile(destination, "snapshot-bytes-v1");
  await writeSidecarFor(destination, {
    url,
    contentSha256: sha256Of("snapshot-bytes-v1"),
    etag: "etag-v1"
  });

  const fetchFn: typeof fetch = (async () =>
    new Response(Buffer.from("snapshot-bytes-v2"), {
      status: 200,
      headers: { etag: "etag-v2" }
    })) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "downloaded");
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v2"));
  assert.equal(result.etag, "etag-v2");
  assert.equal(await readFile(destination, "utf8"), "snapshot-bytes-v2");

  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.contentSha256, sha256Of("snapshot-bytes-v2"));
  assert.equal(sidecar.etag, "etag-v2");
});

test("resolveCachedDownload returns the same result shape whether the bytes came from the network or the cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-uniform-shape-"));
  const destination = join(root, "uniform.jar");
  const url = "https://repo.example.com/uniform.jar";

  let calls = 0;
  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    return new Response(Buffer.from("uniform-bytes"), {
      status: 200,
      headers: { etag: "etag-uniform" }
    });
  }) as typeof fetch;

  const downloaded = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });
  const cached = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(calls, 1);
  assert.equal(downloaded.cacheStatus, "downloaded");
  assert.equal(cached.cacheStatus, "hit");

  for (const field of ["path", "contentLength", "contentSha256"] as const) {
    assert.notEqual(downloaded[field], undefined, `download result must carry ${field}`);
    assert.notEqual(cached[field], undefined, `cache-hit result must carry ${field}`);
    assert.deepEqual(cached[field], downloaded[field], `${field} must not drift between legs`);
  }
});

// ---------------------------------------------------------------------------
// Stale-if-error, and the line it must not cross.
//
// A revalidation that fails *transiently* keeps serving the cached bytes on
// purpose: they are a byte-exact copy of what the repository handed out before,
// and losing them to an outage would be worse than using them. The request
// throwing, a 5xx, a 429 - all of those land on that reuse, reported as
// `"stale"` rather than as a clean `"hit"`, because nothing confirmed these
// bytes on this call and a caller (or a freshness report) is entitled to know.
//
// A *definitive* rejection is the opposite case. When the repository answers
// 403/404/410 it is telling us, authoritatively and repeatably, that it will not
// serve this artifact. Answering that with the cached copy hides the withdrawal
// for as long as the file survives, and - worse - it looks like success to the
// repository loop in src/source-resolver.ts, which then never tries the next
// repository that may well have the artifact. Those statuses must surface as an
// ordinary failure so failover can happen.
// ---------------------------------------------------------------------------

/** Seed a cached jar plus the valid sidecar a previous download would have left. */
async function seedCachedDownload(
  destination: string,
  url: string,
  bytes: string,
  freshness: { etag?: string; lastModified?: string } = {}
): Promise<void> {
  await writeFile(destination, bytes);
  await writeSidecarFor(destination, { url, contentSha256: sha256Of(bytes), ...freshness });
}

test("resolveCachedDownload(revalidate) serves the cached bytes as stale when the revalidation request throws", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-stale-throw-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  const fetchFn: typeof fetch = (async () => {
    throw new Error("getaddrinfo ENOTFOUND repo.example.com");
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "stale", "an unconfirmed reuse must not look like a clean hit");
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v1"));
  assert.equal(await readFile(destination, "utf8"), "snapshot-bytes-v1");
  // The identity record must survive the failed round trip: an outage is no
  // reason to make the next call re-hash the jar.
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.contentSha256, sha256Of("snapshot-bytes-v1"));
  assert.equal(sidecar.etag, "etag-v1");
});

test("resolveCachedDownload(revalidate) re-derives the digest instead of trusting a stale sidecar when the revalidation request throws", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-stale-throw-race-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  // Simulates a concurrent resolve of the same mutable coordinate landing its
  // own (newer) bytes while this request is in flight - this call's own
  // sidecar read happened before this write, so serving "the cached bytes"
  // must describe what is actually on disk now, not the pre-request identity.
  const fetchFn: typeof fetch = (async () => {
    await writeFile(destination, "snapshot-bytes-v2-concurrent-write");
    throw new Error("getaddrinfo ENOTFOUND repo.example.com");
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "stale");
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v2-concurrent-write"));
  assert.notEqual(result.contentSha256, sha256Of("snapshot-bytes-v1"));
  // The stale-if-error path must not overwrite the concurrent winner's sidecar
  // with the pre-request (now wrong) identity it retired.
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.contentSha256, sha256Of("snapshot-bytes-v2-concurrent-write"));
});

test("resolveCachedDownload(revalidate) surfaces the original error instead of a stale-but-vanished digest when a concurrent resolve deletes the bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-stale-throw-vanish-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  // Typed, so the transfer passes it through unchanged and its identity proves
  // which failure was rethrown.
  const originalError = createError({
    code: ERROR_CODES.REPO_FETCH_FAILED,
    message: "getaddrinfo ENOTFOUND repo.example.com"
  });
  const fetchFn: typeof fetch = (async () => {
    // Simulates a concurrent eviction (e.g. discardCachedDownload) removing
    // the file this call's sidecar was read against.
    await rm(destination);
    throw originalError;
  }) as typeof fetch;

  await assert.rejects(
    resolveCachedDownload(url, destination, {
      freshness: "revalidate",
      retries: 0,
      timeoutMs: 2_000,
      fetchFn
    }),
    (error: Error) => error === originalError
  );
});

test("resolveCachedDownload(revalidate) serves the cached bytes as stale when the repository answers 5xx", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-stale-5xx-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  const fetchFn: typeof fetch = (async () => new Response("upstream exploded", { status: 503 })) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "stale");
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v1"));
  assert.equal(await readFile(destination, "utf8"), "snapshot-bytes-v1");
});

test("resolveCachedDownload(revalidate) refuses to serve the cached bytes when the artifact has been withdrawn", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-stale-404-"));
  const destination = join(root, "withdrawn.jar");
  const url = "https://repo.example.com/withdrawn.jar";
  await seedCachedDownload(destination, url, "withdrawn-bytes", { etag: "etag-withdrawn" });

  const fetchFn: typeof fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  // A withdrawn artifact is the sharpest case, and it cuts the other way: the
  // repository is emphatically telling us this is gone, and answering that with
  // the cached copy makes an artifact that was pulled from repository A stay
  // resolvable forever - and, because the caller reads it as success, stops the
  // repository loop from ever asking repository B, which may still publish it.
  assert.equal(result.ok, false, "a definitive rejection must not be laundered into a stale success");
  assert.equal(result.statusCode, 404);

  // The bytes stay put. They are no longer allowed to answer for this url, but
  // deleting the only copy on disk is not this module's call to make - and the
  // identity record must survive with them, so a later revalidation that finds
  // the artifact back can still send its validators instead of re-hashing.
  assert.equal(await readFile(destination, "utf8"), "withdrawn-bytes");
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.contentSha256, sha256Of("withdrawn-bytes"));
  assert.equal(sidecar.etag, "etag-withdrawn");
});

test("resolveCachedDownload(revalidate) refuses the stale fallback for every definitive repository rejection", async () => {
  for (const statusCode of [403, 404, 410]) {
    const root = await mkdtemp(join(tmpdir(), `downloader-definitive-${statusCode}-`));
    const destination = join(root, "gone.jar");
    const url = "https://repo.example.com/gone.jar";
    await seedCachedDownload(destination, url, "gone-bytes", { etag: "etag-gone" });

    const fetchFn: typeof fetch = (async () =>
      new Response("refused", { status: statusCode })) as typeof fetch;

    const result = await resolveCachedDownload(url, destination, {
      freshness: "revalidate",
      // Retries must not paper over it either: none of these are retryable.
      retries: 2,
      timeoutMs: 2_000,
      fetchFn
    });

    assert.equal(result.ok, false, `${statusCode} must surface as a failure the caller can fail over on`);
    assert.equal(result.statusCode, statusCode);
    assert.equal(existsSync(destination), true, `${statusCode} must not delete the cached bytes`);
  }
});

test("resolveCachedDownload(revalidate) serves the cached bytes as stale when the repository answers 429", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-stale-429-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  // Rate limiting is the definition of transient: the artifact is fine, we are
  // simply being asked to come back later. Dropping bytes we already hold over
  // it would be a self-inflicted outage.
  const fetchFn: typeof fetch = (async () =>
    new Response("slow down", { status: 429, headers: { "retry-after": "0" } })) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "stale");
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v1"));
});

test("resolveCachedDownload surfaces the original network error when the stale fallback cannot read the cached bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-stale-vanished-"));
  const destination = join(root, "racing.jar");
  const url = "https://repo.example.com/racing.jar";
  // No sidecar: the fallback has to hash the file, which is what fails below.
  await writeFile(destination, "bytes-about-to-vanish");

  const fetchFn: typeof fetch = (async () => {
    // A concurrent prune between the existence check and the fallback read.
    await rm(destination);
    throw new Error("network down");
  }) as typeof fetch;

  await assert.rejects(
    () =>
      resolveCachedDownload(url, destination, {
        freshness: "revalidate",
        retries: 0,
        timeoutMs: 2_000,
        fetchFn
      }),
    (error: unknown) => {
      assert.ok(
        isAppError(error) && error.details?.cause === "network down",
        "a second failure inside the fallback must not replace the reason the call failed"
      );
      return true;
    }
  );
});

test("resolveCachedDownload(revalidate) retires the stale sidecar before the replacement bytes land", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-sidecar-ordering-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  let sidecarPresentDuringTransfer: boolean | undefined;
  const fetchFn: typeof fetch = (async () => {
    // Observed at the moment the transfer starts, i.e. inside the window where
    // a kill would otherwise leave a record describing bytes that are gone.
    sidecarPresentDuringTransfer = existsSync(downloadSidecarPath(destination));
    return new Response(Buffer.from("snapshot-bytes-v2"), { status: 200, headers: { etag: "etag-v2" } });
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(
    sidecarPresentDuringTransfer,
    false,
    "the record of the old bytes must be gone before the new bytes can replace them"
  );
  assert.equal(result.cacheStatus, "downloaded");
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.contentSha256, sha256Of("snapshot-bytes-v2"), "and the new record lands afterwards");
});

// ---------------------------------------------------------------------------
// Sidecar rejection rules. A record that may describe something other than the
// bytes beside it is worse than no record at all: it is trusted without a read.
// ---------------------------------------------------------------------------

test("resolveCachedDownload treats a sidecar whose recorded size no longer matches the file as absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-sidecar-size-"));
  const destination = join(root, "truncated.jar");
  const url = "https://repo.example.com/truncated.jar";
  await seedCachedDownload(destination, url, "full-length-bytes", { etag: "etag-full" });
  // Something outside this module replaced the bytes (an interrupted copy, a
  // manual edit). The recorded digest now describes a file that is not there.
  await writeFile(destination, "truncated");
  const seen = { calls: 0 };

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn: forbiddenFetch(seen)
  });

  assert.equal(seen.calls, 0);
  assert.equal(result.ok, true);
  assert.equal(
    result.contentSha256,
    sha256Of("truncated"),
    "the digest must be re-derived from the bytes actually on disk"
  );
  assert.equal(result.contentLength, "truncated".length);
  assert.equal(result.etag, undefined, "a rejected record carries no freshness data forward either");

  const rewritten = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(rewritten.contentSha256, sha256Of("truncated"));
  assert.equal(rewritten.contentLength, "truncated".length);
});

test("resolveCachedDownload treats a sidecar recorded for a different url as absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-sidecar-url-"));
  const destination = join(root, "shared-path.jar");
  const url = "https://repo.example.com/shared-path.jar";
  // Same path, different origin: a cache key collision or a rewritten repo list.
  await seedCachedDownload(destination, "https://mirror.example.com/shared-path.jar", "shared-bytes", {
    etag: "etag-mirror"
  });
  const seen = { calls: 0 };

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn: forbiddenFetch(seen)
  });

  assert.equal(seen.calls, 0);
  assert.equal(result.ok, true);
  assert.equal(result.contentSha256, sha256Of("shared-bytes"));
  assert.equal(result.etag, undefined, "a foreign url's validator must never be replayed for this url");

  const rewritten = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(rewritten.url, url, "the record is rebound to the url that owns this path");
});

test("resolveCachedDownload treats a sidecar written by another sidecar version as absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-sidecar-version-"));
  const destination = join(root, "future.jar");
  const url = "https://repo.example.com/future.jar";
  await writeFile(destination, "future-bytes");
  await writeFile(
    downloadSidecarPath(destination),
    JSON.stringify({
      version: 99,
      url,
      contentSha256: "digest-from-a-schema-this-build-does-not-know",
      contentLength: "future-bytes".length
    })
  );
  const seen = { calls: 0 };

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn: forbiddenFetch(seen)
  });

  assert.equal(seen.calls, 0);
  assert.equal(result.ok, true);
  assert.equal(result.contentSha256, sha256Of("future-bytes"));

  const rewritten = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(
    rewritten.version,
    CURRENT_SIDECAR_VERSION,
    "the record is rewritten in the schema this build understands"
  );
});

test("resolveCachedDownload re-derives the digest from a record written by an older sidecar schema", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-sidecar-legacy-"));
  const destination = join(root, "legacy-schema.jar");
  const url = "https://repo.example.com/legacy-schema.jar";
  await writeFile(destination, "legacy-schema-bytes");
  // A v1 record: url, digest and size, and nothing tying the digest to the bytes
  // currently on disk. Its digest is stale here precisely because that binding
  // did not exist - which is the whole reason the schema moved on. The upgrade
  // must degrade it to "absent" (re-hash), never read it as this file's identity.
  await writeFile(
    downloadSidecarPath(destination),
    JSON.stringify({
      version: 1,
      url,
      contentSha256: sha256Of("bytes-this-file-no-longer-holds"),
      contentLength: "legacy-schema-bytes".length
    })
  );
  const seen = { calls: 0 };

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn: forbiddenFetch(seen)
  });

  assert.equal(seen.calls, 0, "an unreadable record is a re-hash, not a re-download");
  assert.equal(result.ok, true);
  assert.equal(
    result.contentSha256,
    sha256Of("legacy-schema-bytes"),
    "an older record must never supply the identity of bytes it was not bound to"
  );

  const rewritten = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(rewritten.version, CURRENT_SIDECAR_VERSION);
  assert.equal(rewritten.contentSha256, sha256Of("legacy-schema-bytes"));
});

test("resolveCachedDownload treats a sidecar as absent once the file it describes has been rewritten", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-sidecar-mtime-"));
  const destination = join(root, "swapped.jar");
  const url = "https://repo.example.com/swapped.jar";
  await seedCachedDownload(destination, url, "aaaaaaaaaaaaaaaa", { etag: "etag-aaaa" });

  // The replacement a size cross-check alone cannot see: a different jar that
  // happens to be exactly as long as the one it displaced. Without an mtime in
  // the record the resolver keeps publishing the OLD digest as this file's
  // identity, so the artifactId describes content nobody will ever read.
  const stampBefore = (await stat(destination)).mtimeMs;
  await writeFile(destination, "bbbbbbbbbbbbbbbb");
  // A real replacement always moves mtime; pin it explicitly so a coarse
  // filesystem clock cannot turn this into a flaky test.
  await utimes(destination, new Date(), new Date(stampBefore + 2_000));
  const seen = { calls: 0 };

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn: forbiddenFetch(seen)
  });

  assert.equal(seen.calls, 0);
  assert.equal(result.ok, true);
  assert.equal(result.contentLength, "bbbbbbbbbbbbbbbb".length, "same length as the record claims");
  assert.equal(
    result.contentSha256,
    sha256Of("bbbbbbbbbbbbbbbb"),
    "the digest must be re-derived from the bytes actually on disk"
  );
  assert.equal(result.etag, undefined, "a rejected record carries no freshness data forward either");

  const rewritten = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(rewritten.contentSha256, sha256Of("bbbbbbbbbbbbbbbb"));
  assert.equal(
    rewritten.contentMtimeMs,
    (await stat(destination)).mtimeMs,
    "and the fresh record is bound to the file it just described"
  );
});

// ---------------------------------------------------------------------------
// Revalidation legs that only appear once the retry loop is involved, or once
// the validator is not a plain strong ETag.
// ---------------------------------------------------------------------------

test("resolveCachedDownload(revalidate) reuses the cached bytes on a 304 that arrives after a 503 retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-503-then-304-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  const sentHeaders: Array<Record<string, string>> = [];
  let calls = 0;
  const fetchFn: typeof fetch = (async (_input: unknown, init?: RequestInit) => {
    calls += 1;
    sentHeaders.push({ ...((init?.headers ?? {}) as Record<string, string>) });
    if (calls === 1) {
      return new Response("try again", { status: 503, headers: { "retry-after": "0" } });
    }
    return new Response(null, { status: 304, headers: { etag: "etag-v1" } });
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 2,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(calls, 2);
  assert.equal(
    sentHeaders[1]?.["If-None-Match"],
    "etag-v1",
    "the retry must still carry the conditional validators, or the retry re-downloads the jar"
  );
  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "revalidated", "a 304 is a confirmation no matter which attempt carried it");
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v1"));
  assert.equal(await readFile(destination, "utf8"), "snapshot-bytes-v1");
});

test("resolveCachedDownload(revalidate) round-trips a weak ETag through the sidecar", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-weak-etag-"));
  const destination = join(root, "weak.jar");
  const url = "https://repo.example.com/weak.jar";

  const sentHeaders: Array<Record<string, string>> = [];
  let calls = 0;
  const fetchFn: typeof fetch = (async (_input: unknown, init?: RequestInit) => {
    calls += 1;
    sentHeaders.push({ ...((init?.headers ?? {}) as Record<string, string>) });
    if (calls === 1) {
      return new Response(Buffer.from("weak-bytes"), {
        status: 200,
        headers: { etag: 'W/"weak-validator"' }
      });
    }
    return new Response(null, { status: 304, headers: { etag: 'W/"weak-validator"' } });
  }) as typeof fetch;

  const downloaded = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });
  assert.equal(downloaded.cacheStatus, "downloaded");
  assert.equal(downloaded.etag, 'W/"weak-validator"');

  const revalidated = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(
    sentHeaders[1]?.["If-None-Match"],
    'W/"weak-validator"',
    "the weak form must go back out verbatim; stripping W/ would make it a strong comparison"
  );
  assert.equal(revalidated.ok, true);
  assert.equal(revalidated.cacheStatus, "revalidated");
  assert.equal(revalidated.contentSha256, sha256Of("weak-bytes"));
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.etag, 'W/"weak-validator"');
});

// ---------------------------------------------------------------------------
// Empty artifacts. A zero-byte jar is not an artifact - it is a failed transfer
// that happened to answer 200 - and recording one under an immutable url would
// hand every later caller bytes that only fail when the decompiler opens them.
// ---------------------------------------------------------------------------

test("resolveCachedDownload refuses to cache a 200 that carried no body", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-empty-200-"));
  const destination = join(root, "empty.jar");
  const url = "https://repo.example.com/empty.jar";

  const fetchFn: typeof fetch = (async () =>
    new Response(null, { status: 200, headers: { etag: "etag-empty" } })) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, false, "an empty body is a failed transfer, not a cached artifact");
  assert.equal(result.contentLength, 0);
  assert.equal(existsSync(destination), false, "and it must not be left behind as a permanent cache entry");
  assert.equal(existsSync(downloadSidecarPath(destination)), false, "nor given an identity record");
});

test("resolveCachedDownload(immutable) re-downloads instead of serving a zero-byte cached file", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-empty-cached-"));
  const destination = join(root, "stale-empty.jar");
  const url = "https://repo.example.com/stale-empty.jar";
  // Left by an older build, an interrupted copy, or a full disk.
  await writeFile(destination, "");

  let calls = 0;
  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    return new Response(Buffer.from("real-bytes"), { status: 200 });
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(calls, 1, "an empty file is not a cache hit, immutable url or not");
  assert.equal(result.ok, true);
  assert.equal(result.cacheStatus, "downloaded");
  assert.equal(await readFile(destination, "utf8"), "real-bytes");
});

test("resolveCachedDownload(revalidate) serves the cached bytes as stale instead of destroying them when the repository answers 200 with no body", async () => {
  // Regression: `downloadToCache` used to rename the (empty) temp file onto
  // `destination` unconditionally for any `response.ok` status, before the
  // caller could ever learn the body was empty. That destroyed the previously
  // good cached bytes on disk, and only afterwards reported failure - unlike
  // every sibling failure leg (5xx/429/thrown-error/withdrawn-artifact), none
  // of which lose the cached copy.
  const root = await mkdtemp(join(tmpdir(), "downloader-stale-empty-body-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  const fetchFn: typeof fetch = (async () => new Response(null, { status: 200 })) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, true, "a good cached copy beats failing outright on a transient empty response");
  assert.equal(result.cacheStatus, "stale");
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v1"));
  assert.equal(
    await readFile(destination, "utf8"),
    "snapshot-bytes-v1",
    "the previously cached bytes must survive an empty-body response, not be overwritten by it"
  );
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.contentSha256, sha256Of("snapshot-bytes-v1"));
});

// ---------------------------------------------------------------------------
// Bytes that disappear under a call already in flight. The downloads cache is
// shared, so a prune or a concurrent resolve of the same coordinate can delete
// or replace a file between the stat that found it and the read that describes
// it - on the cache hit, on the 304, and on the transfer's own bytes. None of it
// reaches the caller as a filesystem error: an entry that is not there is a
// cache miss and the answer to a miss is a transfer, and where there is nothing
// left to transfer into, the answer is an ordinary failure result.
//
// Bytes that are *there* and unreadable are the opposite case and are reported,
// not swallowed - the last test in this section pins that boundary.
// ---------------------------------------------------------------------------

test("resolveCachedDownload(immutable) answers vanished bytes with a transfer or a failure, whichever half of the read finds them gone", async () => {
  // --- The read half, on the cache hit. ---
  const root = await mkdtemp(join(tmpdir(), "downloader-hit-vanished-"));
  const destination = join(root, "vanishing.jar");
  const url = "https://repo.example.com/vanishing.jar";
  // No sidecar, so the immutable hit has to hash the file - and that hash is the
  // window a concurrent eviction lands in.
  await writeFile(destination, "bytes-about-to-vanish");

  let calls = 0;
  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    return new Response(Buffer.from("re-downloaded-bytes"), {
      status: 200,
      headers: { etag: "etag-fresh" }
    });
  }) as typeof fetch;

  // Stages the cross-process race deterministically: the resolver stats the file
  // synchronously and only opens its read stream on the next tick, so a deletion
  // queued here runs first and the *open* is the half that fails. A guard around
  // the stat alone would let this one through.
  process.nextTick(() => {
    rmSync(destination);
  });

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(calls, 1, "bytes that are gone are a cache miss, and a miss is answered by transferring");
  assert.equal(result.ok, true, "a raced eviction must not surface as a raw ENOENT the caller cannot act on");
  assert.equal(result.cacheStatus, "downloaded");
  assert.equal(result.contentSha256, sha256Of("re-downloaded-bytes"));
  assert.equal(await readFile(destination, "utf8"), "re-downloaded-bytes");
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.contentSha256, sha256Of("re-downloaded-bytes"), "and the replacement gets its own record");

  // --- The stat half, on the transfer. ---
  //
  // The cache hit above cannot reach this half: nothing runs between the stat
  // that decides there are cached bytes and the stat inside the hash, they are
  // one synchronous block, so no deletion can land between them in-process. The
  // transfer leg can - and it is the leg that matters, because `downloaded.path`
  // is the destination, not the private temp the transfer streamed into, so a
  // prune reaches the bytes this call has just written. A guard that covers only
  // the stream open fails right here, with the raw ENOENT this whole section
  // exists to keep out of the caller's hands.
  const prunedRoot = await mkdtemp(join(tmpdir(), "downloader-transfer-pruned-"));
  const prunedDestination = join(prunedRoot, "pruned.jar");
  const prunedUrl = "https://repo.example.com/pruned.jar";
  const prunedBytes = "bytes-pruned-before-hashing";

  let prunedCalls = 0;
  const pruningFetch: typeof fetch = (async () => {
    prunedCalls += 1;
    const response = new Response(Buffer.from(prunedBytes), {
      status: 200,
      headers: { etag: "etag-doomed" }
    });
    // The etag read is the first thing the transfer does after renaming the
    // bytes into place, and the resolver hashes them immediately after that.
    // Pruning from inside that specific read therefore lands squarely in the
    // rename-to-hash window. Trapping the FIRST header read of any name would
    // not: the size cap reads content-length before a byte is transferred, so
    // the prune would fire before the destination file exists.
    const headerValue = response.headers.get.bind(response.headers);
    let pruned = false;
    Object.defineProperty(response.headers, "get", {
      configurable: true,
      value: (name: string): string | null => {
        if (!pruned && name.toLowerCase() === "etag") {
          pruned = true;
          rmSync(prunedDestination);
        }
        return headerValue(name);
      }
    });
    return response;
  }) as typeof fetch;

  const prunedResult = await resolveCachedDownload(prunedUrl, prunedDestination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn: pruningFetch
  });

  assert.equal(existsSync(prunedDestination), false, "the prune landed: there are no bytes left to identify");
  assert.equal(
    prunedResult.ok,
    false,
    "no identity to report and nothing on disk to report it for - a failed leg, not a thrown ENOENT"
  );
  assert.equal(prunedResult.statusCode, 200, "the repository answered; it is the bytes that did not survive");
  assert.equal(
    prunedResult.contentLength,
    prunedBytes.length,
    "and the failure still reports what the exchange achieved"
  );
  assert.equal(
    prunedCalls,
    1,
    "one transfer only: re-fetching an artifact something is actively pruning buys another prune"
  );
  assert.equal(
    existsSync(downloadSidecarPath(prunedDestination)),
    false,
    "and no record is left behind describing bytes nobody holds"
  );
});

test("resolveCachedDownload(revalidate) re-downloads when a 304 answers for bytes a concurrent resolve deleted", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-304-vanished-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  const sentHeaders: Array<Record<string, string>> = [];
  let calls = 0;
  const fetchFn: typeof fetch = (async (_input: unknown, init?: RequestInit) => {
    calls += 1;
    sentHeaders.push({ ...((init?.headers ?? {}) as Record<string, string>) });
    if (calls === 1) {
      // A concurrent eviction (a cache prune, discardCachedDownload) removes the
      // bytes this conditional request is asking about while it is in flight.
      await rm(destination);
      return new Response(null, { status: 304, headers: { etag: "etag-v1" } });
    }
    return new Response(Buffer.from("snapshot-bytes-v2"), {
      status: 200,
      headers: { etag: "etag-v2" }
    });
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(calls, 2, "a 304 confirming bytes that are gone confirms nothing - the transfer still has to happen");
  assert.deepEqual(
    conditionalHeadersIn(sentHeaders[0] ?? {}),
    { "If-None-Match": "etag-v1" },
    "the revalidation asks about the bytes this module actually holds"
  );
  assert.deepEqual(
    conditionalHeadersIn(sentHeaders[1] ?? {}),
    {},
    "and the retry carries no validator: it would describe bytes nobody holds any more"
  );
  assert.equal(result.ok, true, "a raced eviction must not surface as a raw ENOENT the caller cannot act on");
  assert.equal(result.cacheStatus, "downloaded");
  assert.equal(result.contentSha256, sha256Of("snapshot-bytes-v2"));
  assert.equal(await readFile(destination, "utf8"), "snapshot-bytes-v2");
});

test("resolveCachedDownload(revalidate) leaves a concurrent winner's record alone when the repository refuses the artifact", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-definitive-race-"));
  const destination = join(root, "gone.jar");
  const url = "https://repo.example.com/gone.jar";
  // Byte-identical before and after, deliberately. A winner that changes the
  // bytes is caught by any currency check at all - even one comparing sizes, or
  // digests - so it proves only that *some* check runs. What has to be pinned is
  // the harder case: the winner re-fetched the same bytes and got fresher
  // validators for them (a CDN swap, a snapshot republished unchanged), so the
  // only thing our retired record gets wrong is the freshness data. Restoring it
  // there is a silent downgrade, and nothing in the digest would show it.
  const bytes = "snapshot-bytes-v1";
  await seedCachedDownload(destination, url, bytes, { etag: "etag-v1" });

  const fetchFn: typeof fetch = (async () => {
    // A concurrent resolve of the same mutable coordinate revalidates this url
    // while our request is in flight, and lands its own record. This call
    // retired the v1 record before its own request went out, so what sits on
    // disk now is the winner's, not ours.
    await writeFile(destination, bytes);
    // Pin the mtime instead of trusting two writes to land in different
    // filesystem ticks: mtime is half of what binds a record to a set of bytes,
    // and a race the test cannot reproduce on demand proves nothing.
    const rewrittenAt = new Date(Date.now() + 5_000);
    await utimes(destination, rewrittenAt, rewrittenAt);
    await writeSidecarFor(destination, { url, contentSha256: sha256Of(bytes), etag: "etag-v2" });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "revalidate",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(result.ok, false, "a definitive rejection is still the failure the caller fails over on");
  assert.equal(result.statusCode, 404);
  // The same property the stale-if-error path already pins, for the branch that
  // was skipping the check: the pre-request record describes a moment that has
  // passed, and putting it back over the winner's replaces confirmed freshness
  // with our own stale copy of it.
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(sidecar.etag, "etag-v2", "the winner's fresher validator survives our refusal");
  assert.equal(
    sidecar.contentMtimeMs,
    (await stat(destination)).mtimeMs,
    "and the record on disk still describes the bytes on disk, not the ones we found there"
  );
  assert.equal(sidecar.contentSha256, sha256Of(bytes));
  assert.equal(await readFile(destination, "utf8"), bytes, "the bytes themselves stay put either way");
});

test("resolveCachedDownload(immutable) surfaces an unreadable cache entry instead of transferring around it", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-unreadable-"));
  // A directory where the cached jar should be. Whatever put it there - a
  // half-finished manual cleanup, another tool writing into the cache - the read
  // fails with EISDIR, and it will fail that way on every later call too.
  const destination = join(root, "unreadable.jar");
  await mkdir(destination);
  const url = "https://repo.example.com/unreadable.jar";

  const seen = { calls: 0 };
  await assert.rejects(
    resolveCachedDownload(url, destination, {
      freshness: "immutable",
      retries: 0,
      timeoutMs: 2_000,
      fetchFn: forbiddenFetch(seen)
    }),
    (error: NodeJS.ErrnoException) => error.code === "EISDIR",
    "an entry that is there and unreadable is an error to report, not a digest to shrug off"
  );
  assert.equal(
    seen.calls,
    0,
    "and never a cache miss: reported as one, this url would transfer on every call forever while the one actionable error stayed hidden behind whatever the network did next"
  );
});

test("discardCachedDownload keeps bytes whose record says a concurrent resolve replaced them", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-discard-winner-"));
  const destination = join(root, "contested.jar");
  const url = "https://repo.example.com/contested.jar";
  // The slot now holds the winner's bytes and the winner's record. What the
  // evicting caller holds is the identity of the body IT downloaded and then
  // found unusable - bytes that are no longer here.
  await writeFile(destination, "winner-bytes");
  await writeSidecarFor(destination, { url, contentSha256: sha256Of("winner-bytes") });

  discardCachedDownload(destination, { url, contentSha256: sha256Of("rejected-bytes") });

  assert.equal(
    existsSync(destination),
    true,
    "a verdict passed on one body must not delete a different one"
  );
  assert.equal(await readFile(destination, "utf8"), "winner-bytes");
  assert.equal(
    existsSync(downloadSidecarPath(destination)),
    true,
    "and the winner's record has to survive with the bytes it describes"
  );
});

test("discardCachedDownload evicts an entry no record can identify", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-discard-unidentified-"));
  const destination = join(root, "legacy-poison.jar");
  const url = "https://repo.example.com/legacy-poison.jar";
  // No sidecar: written by a build that predates the record, or by one whose
  // sidecar write failed. The identity cannot be proved either way, and refusing
  // to delete what cannot be proved would pin every already-poisoned entry in
  // the cache forever - an immutable url never asks the network again.
  await writeFile(destination, "<html>502 Bad Gateway</html>");

  discardCachedDownload(destination, { url, contentSha256: sha256Of("anything-at-all") });

  assert.equal(
    existsSync(destination),
    false,
    "an unidentifiable entry is exactly the one a poisoned cache heals by dropping"
  );
});

test("discardCachedDownload evicts an entry whose record is present but says nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-discard-unreadable-record-"));
  const destination = join(root, "corrupt-record.jar");
  const url = "https://repo.example.com/corrupt-record.jar";
  // The other half of "cannot be identified", and the half a guard is likely to
  // get wrong: the record is right there, it just cannot be believed - a sidecar
  // write killed partway, a schema this build no longer reads, a truncated JSON
  // object. `readDownloadSidecar` reports every one of those as absent, and
  // absent evicts. What calls the eviction off is a record that PARSES and names
  // other bytes; a file merely being present next to the jar proves nothing and
  // must not be allowed to vouch for it.
  await writeFile(destination, "<html>502 Bad Gateway</html>");
  await writeFile(downloadSidecarPath(destination), '{"version": 2, "url": "https://re');

  discardCachedDownload(destination, { url, contentSha256: sha256Of("anything-at-all") });

  assert.equal(
    existsSync(destination),
    false,
    "an unreadable record cannot identify these bytes, and sparing what cannot be identified pins every entry an older build poisoned in the cache forever"
  );
  assert.equal(
    existsSync(downloadSidecarPath(destination)),
    false,
    "and the unreadable record goes with the bytes it failed to describe"
  );
});

test("discardCachedDownload empties an entry it cannot unlink so the next resolve transfers instead of adopting it", {
  // A directory mode is what makes the unlink fail here, and root is not subject
  // to one - nor is Windows, where these bits do not mean this. Neither can
  // stage the failure, so neither can test the recovery from it.
  skip:
    process.platform === "win32"
      ? "directory permission bits do not gate unlink here"
      : process.getuid?.() === 0
        ? "root is not subject to the directory mode this stages"
        : false
}, async () => {
  // Regression: the unlink was best-effort and nothing followed it. A failed
  // unlink left a non-zero file behind, and the read path hands that straight
  // back on every later resolve of an immutable url. Under this fixture's mode
  // the record survives too - a read-only directory refuses to remove the
  // sidecar's name for exactly the reason it refuses the jar's - so the entry
  // came back as a hit on the strength of a record that still matched it. Where
  // the retire does succeed the survivor is sidecar-less instead, which the read
  // path *adopts*: re-hash, fresh record, hit. Either shape is a hit the caller
  // rejects again, and a failover, on every resolve forever, because this
  // module's own eviction lost.
  const root = await mkdtemp(join(tmpdir(), "downloader-discard-undeletable-"));
  const cacheDir = join(root, "downloads");
  await mkdir(cacheDir);
  const destination = join(cacheDir, "undeletable.jar");
  const url = "https://repo.example.com/undeletable.jar";
  await writeFile(destination, "<html>502 Bad Gateway</html>");
  await writeSidecarFor(destination, {
    url,
    contentSha256: sha256Of("<html>502 Bad Gateway</html>")
  });

  // Removing a name needs write permission on the DIRECTORY; emptying the file
  // needs it on the file. This mode is the difference between them, and it is
  // the one an eviction actually loses to.
  await chmod(cacheDir, 0o555);
  try {
    discardCachedDownload(destination, {
      url,
      contentSha256: sha256Of("<html>502 Bad Gateway</html>")
    });

    assert.equal(existsSync(destination), true, "the unlink was supposed to lose here");
    assert.equal(
      (await stat(destination)).size,
      0,
      "an entry that could not be removed has to stop being an entry: a zero-byte file is not a cache hit"
    );
  } finally {
    await chmod(cacheDir, 0o755);
  }

  let calls = 0;
  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    return new Response(Buffer.from("the real jar"), { status: 200 });
  }) as typeof fetch;

  const result = await resolveCachedDownload(url, destination, {
    freshness: "immutable",
    retries: 0,
    timeoutMs: 2_000,
    fetchFn
  });

  assert.equal(calls, 1, "the poison must not be adopted back as a cache hit, immutable url or not");
  assert.equal(result.ok, true);
  assert.equal(await readFile(destination, "utf8"), "the real jar");
});

test("discardCachedDownload gives up quietly when it can neither unlink nor empty an entry", {
  // Same staging constraint as the case above, plus a file mode this time: root
  // is subject to neither, and Windows is not a platform this project's CI runs,
  // so nothing here can say what these calls do there.
  skip:
    process.platform === "win32"
      ? "unverified on Windows: this project's CI does not run there"
      : process.getuid?.() === 0
        ? "root is subject to neither mode this stages"
        : false
}, async () => {
  // The truncation is a fallback, not a promise. Eviction is best-effort at
  // every step in this module, and the caller reaching it is already in the
  // middle of failing over to another repository - letting an EACCES out of here
  // would convert a cache this process happens not to own into the resolve's own
  // error, and lose a perfectly good failover to it.
  const root = await mkdtemp(join(tmpdir(), "downloader-discard-sealed-"));
  const cacheDir = join(root, "downloads");
  await mkdir(cacheDir);
  const destination = join(cacheDir, "sealed.jar");
  const url = "https://repo.example.com/sealed.jar";
  const poison = "<html>502 Bad Gateway</html>";
  await writeFile(destination, poison);
  await writeSidecarFor(destination, { url, contentSha256: sha256Of(poison) });

  // Two modes, because the two steps answer to different ones: removing a name
  // needs write permission on the DIRECTORY, and emptying a file needs it on the
  // FILE - truncation has to open for writing, and 0o444 refuses. The case above
  // denies only the first, which is why it can never reach this catch.
  await chmod(destination, 0o444);
  await chmod(cacheDir, 0o555);
  try {
    assert.doesNotThrow(
      () => {
        discardCachedDownload(destination, { url, contentSha256: sha256Of(poison) });
      },
      "an eviction that cannot touch the cache is still an eviction that returns"
    );

    assert.equal(
      (await stat(destination)).size,
      poison.length,
      "both steps were supposed to lose here - a survivor that got emptied would prove nothing about the catch around the truncation"
    );
  } finally {
    await chmod(cacheDir, 0o755);
    await chmod(destination, 0o644);
  }
});

test("resolveCachedDownload(immutable) surfaces a stat failure on the cached entry instead of a silent live re-download", {
  // Denying execute on the containing directory is what makes `statSync` on the
  // file itself fail with EACCES rather than ENOENT - the file is there, the
  // permission bit that gates traversal to it is not. Root bypasses that bit
  // entirely, and this project's CI does not run on Windows, where directory
  // permission bits do not gate traversal the same way.
  skip:
    process.platform === "win32"
      ? "directory permission bits do not gate stat the same way on Windows"
      : process.getuid?.() === 0
        ? "root is not subject to the directory mode this stages"
        : false
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-stat-eacces-"));
  const cacheDir = join(root, "downloads");
  await mkdir(cacheDir);
  const destination = join(cacheDir, "sealed.jar");
  const url = "https://repo.example.com/sealed.jar";
  await writeFile(destination, "cached-bytes");
  await writeSidecarFor(destination, { url, contentSha256: sha256Of("cached-bytes") });

  await chmod(cacheDir, 0o000);
  const seen = { calls: 0 };
  try {
    await assert.rejects(
      resolveCachedDownload(url, destination, {
        freshness: "immutable",
        retries: 0,
        timeoutMs: 2_000,
        fetchFn: forbiddenFetch(seen)
      }),
      (error: NodeJS.ErrnoException) => error.code === "EACCES",
      "a cache entry this process cannot even stat is an actionable error, not a byte count of zero"
    );
  } finally {
    await chmod(cacheDir, 0o755);
  }
  assert.equal(
    seen.calls,
    0,
    "and never a live re-download either: reported as a miss, this immutable url would transfer on every call forever while the one actionable error stayed hidden behind whatever the network did next"
  );
});

test("resolveRetryAfterMs reads both RFC 9110 forms and refuses the Date.parse year trap", () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);

  // delay-seconds. Every bare digit string below is one Date.parse reads as a
  // YEAR - "12" is year 2001, "120" is year 0119, "10000" is year 9999, "0" is
  // year 1999. Three of the four are in the PAST relative to `now`, so a year
  // reading would return undefined for them; seconds is the only reading that
  // yields these numbers.
  assert.equal(resolveRetryAfterMs("12", now), 12_000);
  assert.equal(
    resolveRetryAfterMs("120", now),
    MAX_RETRY_AFTER_MS,
    "120 is 120 seconds clamped to the cap, not year 0119"
  );
  assert.equal(resolveRetryAfterMs("10000", now), MAX_RETRY_AFTER_MS);
  // Header values arrive without surrounding whitespace through fetch, but the
  // trim has to happen BEFORE the digit guard: " 120 " failing the guard would
  // hand the year-0119 reading a value the seconds arm owns.
  assert.equal(resolveRetryAfterMs(" 120 ", now), MAX_RETRY_AFTER_MS);

  // Retry-After: 0 has never bought a pause. It must not start now.
  assert.equal(resolveRetryAfterMs("0", now), undefined);

  // Number.parseInt read this as 12 seconds - a guess about a malformed header
  // rather than a reading of it. Date.parse says NaN, so it goes to backoff.
  assert.equal(
    resolveRetryAfterMs("12abc", now),
    undefined,
    "trailing garbage is a malformed header, not 12 seconds"
  );
  assert.equal(resolveRetryAfterMs("-5", now), undefined);
  assert.equal(resolveRetryAfterMs("soon", now), undefined);
  assert.equal(resolveRetryAfterMs("", now), undefined);
  assert.equal(resolveRetryAfterMs("   ", now), undefined);
  assert.equal(resolveRetryAfterMs(null, now), undefined);

  // Only the whitespace RFC 9110 allows around a field value - space and
  // horizontal tab - may be stripped. String.prototype.trim also eats CR, LF,
  // form feed and every Unicode space separator, which turned values no HTTP
  // parser accepts into honoured pauses: the strict digit guard is there to
  // REFUSE a malformed header, not to be handed a repaired one.
  assert.equal(resolveRetryAfterMs("\t12\t", now), 12_000, "a horizontal tab is OWS");
  assert.equal(
    resolveRetryAfterMs("\u00a012", now),
    undefined,
    "a non-breaking space is not OWS: the value stays malformed"
  );
  assert.equal(resolveRetryAfterMs("12\n", now), undefined, "a trailing newline is not OWS");
  assert.equal(resolveRetryAfterMs("\r\n12", now), undefined);
  assert.equal(resolveRetryAfterMs("\f12", now), undefined);
  assert.equal(resolveRetryAfterMs("\u200912", now), undefined);

  // HTTP-date - the form that used to parse as NaN and buy a ~200ms pause from
  // a server that had asked for far longer.
  assert.equal(resolveRetryAfterMs("Thu, 01 Jan 2026 00:00:10 GMT", now), 10_000);
  assert.equal(
    resolveRetryAfterMs("Fri, 28 Aug 2026 12:00:00 GMT", now),
    MAX_RETRY_AFTER_MS,
    "a far-future date is clamped by the same cap as a far-future delay-seconds"
  );
  // A date already gone behaves exactly like Retry-After: 0.
  assert.equal(resolveRetryAfterMs("Thu, 01 Jan 2026 00:00:00 GMT", now), undefined);
  assert.equal(resolveRetryAfterMs("Wed, 31 Dec 2025 23:59:50 GMT", now), undefined);
});

test("downloadToCache honors a retry-after given as an HTTP-date", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const root = await mkdtemp(join(tmpdir(), "downloader-retry-after-date-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  // Date.now() is NOT mocked (only setTimeout is), so the header is a real
  // wall-clock offset. HTTP-date has one-second granularity, so the honoured
  // delay lands somewhere in (4000, 5000].
  const retryAt = new Date(Date.now() + 5_000).toUTCString();

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("", { status: 429, headers: { "retry-after": retryAt } });
    }
    return new Response(Buffer.from("ok-bytes"), { status: 200 });
  }) as typeof fetch;

  const resultPromise = downloadToCache("https://repo.example.com/a.jar", destination, {
    retries: 1,
    timeoutMs: 60_000,
    fetchFn
  });

  await new Promise((resolve) => setImmediate(resolve));

  // The exponential backoff this header used to fall through to is ~200-328ms.
  // Still holding at 3.9s is what proves the date was read as a date.
  t.mock.timers.tick(3_900);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, "an HTTP-date retry-after must not collapse to the ~200ms backoff");

  t.mock.timers.tick(1_200);
  const result = await resultPromise;

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
});

test("downloadToCache caps a far-future HTTP-date retry-after at the same ceiling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const root = await mkdtemp(join(tmpdir(), "downloader-retry-after-date-cap-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  // Ten days out. A server clock running wildly ahead of ours is the realistic
  // shape of this, and it must not suspend the caller for ten days.
  const retryAt = new Date(Date.now() + 10 * 24 * 60 * 60 * 1_000).toUTCString();

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("", { status: 429, headers: { "retry-after": retryAt } });
    }
    return new Response(Buffer.from("ok-bytes"), { status: 200 });
  }) as typeof fetch;

  const resultPromise = downloadToCache("https://repo.example.com/a.jar", destination, {
    retries: 1,
    timeoutMs: 60_000,
    fetchFn
  });

  await new Promise((resolve) => setImmediate(resolve));

  t.mock.timers.tick(MAX_RETRY_AFTER_MS - 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, "must not retry before the capped delay elapses");

  t.mock.timers.tick(2);
  const result = await resultPromise;

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
});

test("downloadToCache falls back to exponential backoff for a retry-after date already past", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const root = await mkdtemp(join(tmpdir(), "downloader-retry-after-date-past-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  const retryAt = new Date(Date.now() - 60_000).toUTCString();

  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("", { status: 429, headers: { "retry-after": retryAt } });
    }
    return new Response(Buffer.from("ok-bytes"), { status: 200 });
  }) as typeof fetch;

  const resultPromise = downloadToCache("https://repo.example.com/a.jar", destination, {
    retries: 1,
    timeoutMs: 60_000,
    fetchFn
  });

  await new Promise((resolve) => setImmediate(resolve));

  // A past date must behave exactly like `Retry-After: 0`: no honoured pause,
  // backoff instead. Backoff's first delay is 200-328ms, so still holding at
  // 150ms is what separates "fell back to backoff" from "honoured a negative
  // delay", which would have retried on the very first tick.
  t.mock.timers.tick(150);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, "a past date must not be honoured as an immediate (negative) pause");

  t.mock.timers.tick(400);
  const result = await resultPromise;

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
});

test("loadMaxDownloadBytes accepts only a strict byte count and clamps to the floor", () => {
  const DEFAULT_MAX_DOWNLOAD_BYTES = 536_870_912;
  const MIN_MAX_DOWNLOAD_BYTES = 1_048_576;

  assert.equal(loadMaxDownloadBytes(undefined), DEFAULT_MAX_DOWNLOAD_BYTES);
  // An UNSET variable expands to the empty string, which is not a digit string
  // and takes the default - the floor has nothing to do with it. What arrives
  // as "0" was written deliberately by something (a config template with an
  // unfilled slot, a shell arithmetic default), and it would refuse every
  // download, so it is raised to the floor rather than honoured.
  assert.equal(loadMaxDownloadBytes(""), DEFAULT_MAX_DOWNLOAD_BYTES);
  assert.equal(loadMaxDownloadBytes("0"), MIN_MAX_DOWNLOAD_BYTES);
  assert.equal(loadMaxDownloadBytes("abc"), DEFAULT_MAX_DOWNLOAD_BYTES);
  // Number.parseInt would read this as 12. The strict guard does not.
  assert.equal(loadMaxDownloadBytes("12abc"), DEFAULT_MAX_DOWNLOAD_BYTES);
  assert.equal(loadMaxDownloadBytes("1073741824"), 1_073_741_824);
  // Past Number.MAX_SAFE_INTEGER the value no longer round-trips, so it is not
  // a limit anything can be compared against.
  assert.equal(loadMaxDownloadBytes("9007199254740993"), DEFAULT_MAX_DOWNLOAD_BYTES);
});

/**
 * A body whose bytes are only produced when something actually reads them, and
 * which records how many it produced.
 *
 * `highWaterMark: 0` is the point: with the default of 1 the stream pulls one
 * chunk eagerly at construction, and a "was the body read" assertion would be
 * answered by the stream's own pre-buffering rather than by production code.
 *
 * `bytesProduced` is what separates a guard that tears the transfer down AT the
 * breach from one that lets the whole body land and checks the size afterwards:
 * both end with an error and an empty directory, and only the byte count tells
 * them apart.
 */
function countingBody(chunks: Uint8Array[]): {
  body: ReadableStream<Uint8Array>;
  state: { pulls: number; bytesProduced: number; cancelled: boolean };
} {
  const state = { pulls: 0, bytesProduced: 0, cancelled: false };
  let index = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls += 1;
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        state.bytesProduced += chunks[index]!.byteLength;
        controller.enqueue(chunks[index]);
        index += 1;
      },
      cancel() {
        state.cancelled = true;
      }
    },
    { highWaterMark: 0 }
  );
  return { body, state };
}

test("downloadToCache refuses an over-cap Content-Length before reading the body", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-maxbytes-declared-"));
  const destination = join(root, "file.jar");
  const { body, state } = countingBody([new Uint8Array(64)]);

  const fetchFn: typeof fetch = (async () =>
    new Response(body, {
      status: 200,
      headers: { "content-length": "64" }
    })) as typeof fetch;

  await assert.rejects(
    () =>
      downloadToCache("https://repo.example.com/big.jar", destination, {
        retries: 0,
        timeoutMs: 5_000,
        maxBytes: 16,
        fetchFn
      }),
    (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, "ERR_LIMIT_EXCEEDED");
      assert.equal(error.details?.stage, "content-length");
      assert.equal(error.details?.actual, 64);
      assert.equal(error.details?.limit, 16);
      assert.match(String(error.details?.nextAction), /MCP_MAX_DOWNLOAD_BYTES/);
      return true;
    }
  );

  assert.equal(state.pulls, 0, "the declared size must be refused before a byte is transferred");
  assert.equal(state.cancelled, true, "the untouched body must be released, not left holding the socket");
  assert.deepEqual(await readdir(root), [], "no destination and no temp file may be left behind");
});

test("downloadToCache refuses a chunked body that outgrows the cap mid-stream", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-maxbytes-stream-"));
  const destination = join(root, "file.jar");
  // No content-length at all, exactly as a chunked response arrives: the
  // pre-check has nothing to look at and the counting guard is the only thing
  // standing between a runaway body and the disk.
  //
  // Sized so the body is far larger than the cap and the breach lands on a
  // known chunk: 64 KiB chunks against a 100 KiB cap breach on the SECOND one,
  // with 30 more behind it that must never be asked for.
  const CHUNK_BYTES = 64 * 1024;
  const CHUNK_COUNT = 32;
  const BODY_BYTES = CHUNK_BYTES * CHUNK_COUNT;
  const MAX_BYTES = 100 * 1024;
  const { body, state } = countingBody(
    Array.from({ length: CHUNK_COUNT }, () => new Uint8Array(CHUNK_BYTES))
  );

  const fetchFn: typeof fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;

  await assert.rejects(
    () =>
      downloadToCache("https://repo.example.com/chunked.jar", destination, {
        retries: 0,
        timeoutMs: 5_000,
        maxBytes: MAX_BYTES,
        fetchFn
      }),
    (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, "ERR_LIMIT_EXCEEDED");
      assert.equal(error.details?.stage, "stream");
      assert.equal(error.details?.limit, MAX_BYTES);
      assert.equal(
        error.details?.actual,
        2 * CHUNK_BYTES,
        "the reported count is the running total at the chunk that broke the cap"
      );
      assert.match(String(error.details?.nextAction), /MCP_MAX_DOWNLOAD_BYTES/);
      return true;
    }
  );

  // THE POINT OF THIS TEST. An implementation that transfers the whole body and
  // stats the file afterwards - then deletes it - ends in exactly the same
  // error with exactly the same empty directory, and would pass every other
  // assertion here. What it cannot do is stop pulling: it would have produced
  // all 2 MiB. The cap exists to save bandwidth, so "was the transfer torn down
  // at the breach" is the behaviour under test, and the body's own byte counter
  // is the only witness to it.
  assert.ok(
    state.bytesProduced < BODY_BYTES,
    `the body must not be drained after the breach: produced ${state.bytesProduced} of ${BODY_BYTES} bytes`
  );
  assert.ok(
    state.bytesProduced <= 4 * CHUNK_BYTES,
    `the breach is on chunk 2, so at most a chunk or two of stream read-ahead may follow it: produced ${state.bytesProduced} bytes`
  );

  assert.deepEqual(
    await readdir(root),
    [],
    "the partial write must not survive the refusal - no destination, no .tmp"
  );
});

test("downloadToCache does not retry a size refusal", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-maxbytes-noretry-"));

  // BOTH refusal stages, because they leave the loop by different routes: the
  // declared-length check throws before the body is touched, while the
  // streaming guard throws from inside a pipeline stage and is re-wrapped by
  // the temp-file cleanup on the way out. A no-retry rule that only covered the
  // first would still turn one runaway chunked transfer into three.
  const stages: Array<{
    label: string;
    stage: string;
    headers: Record<string, string>;
  }> = [
    { label: "declared", stage: "content-length", headers: { "content-length": "64" } },
    { label: "streamed", stage: "stream", headers: {} }
  ];

  for (const { label, stage, headers } of stages) {
    const destination = join(root, `${label}.jar`);
    let calls = 0;

    const fetchFn: typeof fetch = (async () => {
      calls += 1;
      return new Response(countingBody([new Uint8Array(64)]).body, { status: 200, headers });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        downloadToCache("https://repo.example.com/big.jar", destination, {
          // Retries deliberately ON. A breach is deterministic, so retrying it
          // turns one oversized transfer into three.
          retries: 2,
          timeoutMs: 5_000,
          maxBytes: 16,
          fetchFn
        }),
      (error: unknown) => {
        assert.ok(isAppError(error));
        assert.equal(error.code, "ERR_LIMIT_EXCEEDED");
        assert.equal(error.details?.stage, stage, `the ${label} refusal must come from the ${stage} check`);
        return true;
      }
    );

    assert.equal(
      calls,
      1,
      `a ${label} size refusal is a verdict, not a passing fault: it must not be retried`
    );
  }
});

test("downloadToCache still retries an ordinary failure when a size cap is configured", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-maxbytes-retry-others-"));
  const destination = join(root, "file.jar");
  let calls = 0;

  // The other direction of the no-retry rule, and the one a too-broad guard
  // breaks silently: suppressing retries for everything would also pass a test
  // that only proves a breach is not retried. A dropped connection is exactly
  // the passing fault the retry loop exists for, and configuring a cap must not
  // cost the caller that recovery.
  const fetchFn: typeof fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      throw new Error("socket hang up");
    }
    return new Response(Buffer.from("ok-bytes"), { status: 200 });
  }) as typeof fetch;

  const result = await downloadToCache("https://repo.example.com/a.jar", destination, {
    retries: 2,
    timeoutMs: 5_000,
    maxBytes: 1024,
    fetchFn
  });

  assert.equal(calls, 2, "a network fault under a configured cap must still be retried");
  assert.equal(result.ok, true);
  assert.equal(await readFile(destination, "utf8"), "ok-bytes");
});

test("downloadToCache refuses a body one byte over the cap", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-maxbytes-over-"));

  // The boundary from the other side. "Accepts exactly the cap" alone is passed
  // by a guard that never refuses anything at all; cap+1 is what proves the
  // comparison is `>` rather than absent, on both checks.
  const cases: Array<{ label: string; stage: string; headers: Record<string, string> }> = [
    { label: "declared", stage: "content-length", headers: { "content-length": "9" } },
    { label: "streamed", stage: "stream", headers: {} }
  ];

  for (const { label, stage, headers } of cases) {
    const destination = join(root, `${label}.jar`);
    const fetchFn: typeof fetch = (async () =>
      new Response(Buffer.from("123456789"), { status: 200, headers })) as typeof fetch;

    await assert.rejects(
      () =>
        downloadToCache("https://repo.example.com/over.jar", destination, {
          retries: 0,
          timeoutMs: 5_000,
          maxBytes: 8,
          fetchFn
        }),
      (error: unknown) => {
        assert.ok(isAppError(error));
        assert.equal(error.code, "ERR_LIMIT_EXCEEDED");
        assert.equal(error.details?.stage, stage);
        assert.equal(error.details?.actual, 9);
        assert.equal(error.details?.limit, 8);
        return true;
      }
    );

    assert.equal(existsSync(destination), false, `the ${label} refusal must leave no artifact`);
  }
});

test("downloadToCache treats a malformed Content-Length as absent rather than as a breach", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-maxbytes-malformed-cl-"));

  // Number.parseInt reads "536870913abc" as 536870913 and refuses a transfer
  // that declared nothing of the sort - a FALSE refusal, the one failure mode a
  // deliberately generous ceiling exists to avoid. A header this cannot read is
  // not evidence of size in either direction, so it is ignored and the transfer
  // proceeds under the streaming guard.
  const acceptedDestination = join(root, "small.jar");
  const acceptFetch: typeof fetch = (async () =>
    new Response(Buffer.from("ok-bytes"), {
      status: 200,
      headers: { "content-length": "536870913abc" }
    })) as typeof fetch;

  const result = await downloadToCache("https://repo.example.com/small.jar", acceptedDestination, {
    retries: 0,
    timeoutMs: 5_000,
    maxBytes: 16,
    fetchFn: acceptFetch
  });

  assert.equal(result.ok, true, "a garbled header must not refuse a body that is well under the cap");
  assert.equal(result.contentLength, 8);

  // And ignoring the header costs nothing, because the streaming guard still
  // counts what actually arrives.
  const refusedDestination = join(root, "big.jar");
  const refuseFetch: typeof fetch = (async () =>
    new Response(Buffer.from("123456789"), {
      status: 200,
      headers: { "content-length": "not-a-number" }
    })) as typeof fetch;

  await assert.rejects(
    () =>
      downloadToCache("https://repo.example.com/big.jar", refusedDestination, {
        retries: 0,
        timeoutMs: 5_000,
        maxBytes: 8,
        fetchFn: refuseFetch
      }),
    (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, "ERR_LIMIT_EXCEEDED");
      assert.equal(error.details?.stage, "stream", "an unreadable header leaves the verdict to the byte count");
      return true;
    }
  );
});

test("resolveCachedDownload(revalidate) refuses the stale fallback for a size breach instead of hiding it", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-maxbytes-stale-"));
  const destination = join(root, "snapshot.jar");
  const url = "https://repo.example.com/snapshot.jar";
  await seedCachedDownload(destination, url, "snapshot-bytes-v1", { etag: "etag-v1" });

  // A SNAPSHOT that grew past the ceiling. Stale-if-error exists for TRANSIENT
  // faults - an outage, a 5xx, a reset - where the cached bytes are the best
  // available answer and the next call may confirm them. A cap breach is none
  // of those: it is deterministic and configuration-driven, so absorbing it
  // reports success, hides the reason, suppresses failover, and pins the
  // coordinate to its old bytes on every future call, invisibly and forever.
  const fetchFn: typeof fetch = (async () =>
    new Response(Buffer.from("x"), {
      status: 200,
      headers: { "content-length": "4096", etag: "etag-v2" }
    })) as typeof fetch;

  await assert.rejects(
    () =>
      resolveCachedDownload(url, destination, {
        freshness: "revalidate",
        retries: 0,
        timeoutMs: 2_000,
        maxBytes: 1024,
        fetchFn
      }),
    (error: unknown) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, "ERR_LIMIT_EXCEEDED");
      assert.equal(error.details?.stage, "content-length");
      assert.match(
        String(error.details?.nextAction),
        /MCP_MAX_DOWNLOAD_BYTES/,
        "the refusal has to keep carrying the variable that lifts it"
      );
      return true;
    }
  );

  // Refusing is not evicting: the bytes already held are still there, still
  // identified, and still the answer for any caller that asks with a ceiling
  // they can meet.
  assert.equal(await readFile(destination, "utf8"), "snapshot-bytes-v1");
  const sidecar = JSON.parse(await readFile(downloadSidecarPath(destination), "utf8"));
  assert.equal(
    sidecar.contentSha256,
    sha256Of("snapshot-bytes-v1"),
    "the retired record must go back with the bytes it describes, as on every other keep-the-bytes leg"
  );
  assert.equal(sidecar.etag, "etag-v1");
});

test("downloadToCache accepts a body exactly at the cap", async () => {
  const root = await mkdtemp(join(tmpdir(), "downloader-maxbytes-exact-"));
  const destination = join(root, "file.jar");
  const payload = Buffer.from("ok-bytes");
  assert.equal(payload.length, 8);

  const fetchFn: typeof fetch = (async () =>
    new Response(payload, { status: 200, headers: { "content-length": "8" } })) as typeof fetch;

  const result = await downloadToCache("https://repo.example.com/exact.jar", destination, {
    retries: 0,
    timeoutMs: 5_000,
    maxBytes: 8,
    fetchFn
  });

  // The ceiling is inclusive on both checks. An off-by-one here would refuse a
  // legitimate artifact that happens to land on the limit.
  assert.equal(result.ok, true);
  assert.equal(result.contentLength, 8);
  assert.equal(await readFile(destination, "utf8"), "ok-bytes");
});

test("isDownloadSidecarPath recognises the leftover of an interrupted sidecar write", async () => {
  const jarPath = "/cache/downloads/abc123.jar";
  const sidecarPath = downloadSidecarPath(jarPath);

  assert.equal(isDownloadSidecarPath(sidecarPath), true);
  // What a process killed inside the sidecar's temp-file-plus-rename leaves.
  assert.equal(isDownloadSidecarPath(`${sidecarPath}.1a2b3c4d.tmp`), true);
  // A jar temp is a truncated artifact, not a description of one: it has always
  // been inventoried as a downloads entry and stays that way.
  assert.equal(isDownloadSidecarPath(`${jarPath}.1a2b3c4d.tmp`), false);
  assert.equal(isDownloadSidecarPath(jarPath), false);
});
