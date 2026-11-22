import { existsSync } from "node:fs";
import { join } from "node:path";

import { createError, ERROR_CODES } from "./errors.js";
import { log } from "./logger.js";
import { cachedFileMatchesSha256, downloadToCache } from "./repo-downloader.js";

const DEFAULT_VERSION = "0.10.3";
const DEFAULT_SHA256 = "95cd1d91d13535d9a8fddfe81d07f19246ab7589fd39e55227441f8475a6713c";
const DOWNLOAD_TIMEOUT_MS = 120_000;

const inflightDownloads = new Map<string, Promise<string>>();

function tinyRemapperCachePath(cacheDir: string, version: string): string {
  return join(cacheDir, "resources", `tiny-remapper-${version}-fat.jar`);
}

function tinyRemapperDownloadUrl(version: string): string {
  return `https://maven.fabricmc.net/net/fabricmc/tiny-remapper/${version}/tiny-remapper-${version}-fat.jar`;
}

export async function resolveTinyRemapperJar(
  cacheDir: string,
  overridePath: string | undefined,
  fetchFn?: typeof fetch
): Promise<string> {
  // 1. Environment / config override
  if (overridePath) {
    if (!existsSync(overridePath)) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: `Configured tiny-remapper jar does not exist: ${overridePath}`,
        details: {
          path: overridePath,
          nextAction:
            "Point tinyRemapperJarPath / MCP_TINY_REMAPPER_JAR_PATH at an existing fat jar, or unset it to download automatically."
        }
      });
    }
    return overridePath;
  }

  const version = process.env.MCP_TINY_REMAPPER_VERSION ?? DEFAULT_VERSION;
  const cached = tinyRemapperCachePath(cacheDir, version);

  // Verify the cache and any replacement once for callers sharing this path.
  const inflight = inflightDownloads.get(cached);
  if (inflight) {
    return inflight;
  }

  const resolution = resolveCachedTinyRemapper(version, cached, fetchFn);
  inflightDownloads.set(cached, resolution);
  try {
    return await resolution;
  } finally {
    inflightDownloads.delete(cached);
  }
}

async function resolveCachedTinyRemapper(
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

  const url = tinyRemapperDownloadUrl(version);

  log("info", "tiny-remapper.download.start", { version, url });

  const result = await downloadToCache(url, destination, {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    retries: 2,
    expectedSha256,
    ...(fetchFn ? { fetchFn } : {})
  });

  if (!result.ok || !result.path) {
    throw createError({
      code: ERROR_CODES.REMAPPER_UNAVAILABLE,
      message: result.checksumMismatch
        ? `tiny-remapper ${version} download failed SHA-256 verification.`
        : `Failed to download tiny-remapper ${version} from Fabric Maven.`,
      details: { version, url, statusCode: result.statusCode }
    });
  }

  log("info", "tiny-remapper.download.done", {
    version,
    path: result.path,
    contentLength: result.contentLength
  });

  return result.path;
}
