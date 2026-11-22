import { existsSync } from "node:fs";
import { join } from "node:path";

import { createError, ERROR_CODES } from "./errors.js";
import { log } from "./logger.js";
import { cachedFileMatchesSha256, downloadToCache } from "./repo-downloader.js";

const DEFAULT_VERSION = "1.11.2";
const DEFAULT_SHA256 = "e1e2415e7f78b34960402c4beddfc88e033d7842a23ecd132a8ec2eadd54f6bf";
const DOWNLOAD_TIMEOUT_MS = 120_000;

const inflightDownloads = new Map<string, Promise<string>>();

function vineflowerCachePath(cacheDir: string, version: string): string {
  return join(cacheDir, "resources", `vineflower-${version}.jar`);
}

function vineflowerDownloadUrl(version: string): string {
  return `https://github.com/Vineflower/vineflower/releases/download/${version}/vineflower-${version}.jar`;
}

export async function resolveVineflowerJar(
  cacheDir: string,
  overridePath: string | undefined,
  fetchFn?: typeof fetch
): Promise<string> {
  // 1. Environment / config override
  if (overridePath) {
    return overridePath;
  }

  const version = process.env.MCP_VINEFLOWER_VERSION ?? DEFAULT_VERSION;
  const cached = vineflowerCachePath(cacheDir, version);

  // Verify the cache and any replacement once for callers sharing this path.
  const inflight = inflightDownloads.get(cached);
  if (inflight) {
    return inflight;
  }

  const resolution = resolveCachedVineflower(version, cached, fetchFn);
  inflightDownloads.set(cached, resolution);
  try {
    return await resolution;
  } finally {
    inflightDownloads.delete(cached);
  }
}

async function resolveCachedVineflower(
  version: string,
  destination: string,
  fetchFn?: typeof fetch
): Promise<string> {
  const expectedSha256 = version === DEFAULT_VERSION ? DEFAULT_SHA256 : undefined;
  const cacheHit = expectedSha256 === undefined
    ? existsSync(destination)
    : await cachedFileMatchesSha256(destination, expectedSha256);
  if (cacheHit) {
    return destination;
  }

  const url = vineflowerDownloadUrl(version);

  log("info", "vineflower.download.start", { version, url });

  const result = await downloadToCache(url, destination, {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    retries: 2,
    expectedSha256,
    ...(fetchFn ? { fetchFn } : {})
  });

  if (!result.ok || !result.path) {
    throw createError({
      code: ERROR_CODES.DECOMPILER_UNAVAILABLE,
      message: result.checksumMismatch
        ? `Vineflower ${version} download failed SHA-256 verification.`
        : `Failed to download Vineflower ${version} from GitHub.`,
      details: { version, url, statusCode: result.statusCode }
    });
  }

  log("info", "vineflower.download.done", {
    version,
    path: result.path,
    contentLength: result.contentLength
  });

  return result.path;
}
