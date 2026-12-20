import { realpathSync, statSync, type Stats } from "node:fs";
import { extname, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { JarStatStamp } from "./types.js";
import { normalizePathForHost } from "./path-converter.js";
import { createError, ERROR_CODES, isAppError } from "./errors.js";

const INVALID_ENTRY = /(^|\/|\\)\.\.(\/|\\|$)/;

/** Minecraft version IDs can contain spaces and Unicode, but must name one cache directory. */
export function assertVersionPathSegment(version: string): void {
  if (!version.trim() || /^\.+$/.test(version.trim()) || /[\/\\:\0]/.test(version)) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "Minecraft version must be a single directory name.",
      details: { fieldErrors: [{ path: "version", code: "invalid_value", message: "Expected a Minecraft version ID." }] }
    });
  }
}

export function normalizeJarPath(jarPath: string): string {
  const normalizedInput = normalizePathForHost(jarPath, undefined, "jarPath");
  const absolute = resolve(normalizedInput);
  let stats: ReturnType<typeof statSync> | undefined;
  try {
    stats = statSync(absolute, { throwIfNoEntry: false });
  } catch (cause) {
    if (isAppError(cause)) {
      throw cause;
    }
    throw createError({
      code: ERROR_CODES.JAR_NOT_FOUND,
      message: `Could not access jar "${normalizedInput}".`,
      details: {
        jarPath: normalizedInput,
        reason: cause instanceof Error ? cause.message : String(cause)
      }
    });
  }

  if (!stats) {
    throw createError({
      code: ERROR_CODES.JAR_NOT_FOUND,
      message: `Jar not found: "${normalizedInput}".`,
      details: { jarPath: normalizedInput }
    });
  }

  if (!stats.isFile()) {
    throw createError({
      code: ERROR_CODES.JAR_NOT_FOUND,
      message: `Expected a file path for jar, got "${normalizedInput}".`,
      details: { jarPath: normalizedInput }
    });
  }

  if (extname(absolute).toLowerCase() !== ".jar") {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Expected a .jar file, got "${normalizedInput}".`,
      details: { jarPath: normalizedInput }
    });
  }

  try {
    return realpathSync(absolute);
  } catch (cause) {
    if (isAppError(cause)) {
      throw cause;
    }
    throw createError({
      code: ERROR_CODES.JAR_NOT_FOUND,
      message: `Could not resolve jar "${normalizedInput}".`,
      details: {
        jarPath: normalizedInput,
        reason: cause instanceof Error ? cause.message : String(cause)
      }
    });
  }
}

export function buildJarSignature(stats: { mtimeMs: number; size: number }): string {
  return `${Math.trunc(stats.mtimeMs)}:${stats.size}`;
}

/** Internal cache key for a file at a known path, including same-mtime replacements. */
export function buildJarCacheIdentity(stats: Pick<Stats, "size" | "mtimeMs" | "ino" | "ctimeMs">): string {
  return `${stats.size}:${stats.mtimeMs}:${stats.ino}:${stats.ctimeMs}`;
}

/**
 * Read a jar's stat stamp: it stats the file, it does not read a byte of it.
 *
 * The name says stat because a stat is all this is. Artifact identity is
 * derived and composed in `src/artifact-identity.ts`; nothing this returns is
 * an artifactId, and nothing keys an artifact by it.
 *
 * The public jarSignature stays path/mtime/size based. The internal cache
 * also tracks replacement and writes that preserve modification time, just
 * like the local content digest cache.
 */
export function readJarStatStamp(jarPath: string): JarStatStamp & { cacheIdentity: string } {
  const resolvedPath = normalizeJarPath(jarPath);
  const stats = statSync(resolvedPath);
  return {
    sourcePath: resolvedPath,
    cacheIdentity: buildJarCacheIdentity(stats),
    sourceArtifactId: createHash("sha256").update(`jar|${resolvedPath}|${buildJarSignature(stats)}`).digest("hex"),
    signature: buildJarSignature(stats),
    signatureParts: {
      mtimeMs: stats.mtimeMs,
      size: stats.size
    }
  };
}

export function isSecureJarEntryPath(entryPath: string): boolean {
  return !INVALID_ENTRY.test(entryPath.replaceAll("\\", "/"));
}

/**
 * Validate and normalize a user-supplied jar path input.
 * Trims whitespace, validates non-empty, resolves symlinks, and wraps
 * any filesystem error as ERR_INVALID_INPUT.
 */
export function validateAndNormalizeJarPath(jarPathInput: string): string {
  const jarPath = jarPathInput.trim();
  if (!jarPath) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "jarPath must be non-empty."
    });
  }

  try {
    return normalizeJarPath(jarPath);
  } catch (cause) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: cause instanceof Error ? cause.message : `Invalid jar path: "${jarPath}".`,
      details: { jarPath }
    });
  }
}
