import { constants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { buildSuggestedCall } from "../build-suggested-call.js";
import { ERROR_CODES, createError } from "../errors.js";
import type { SourceMapping } from "../types.js";

/**
 * fast-glob options for every walk rooted at a user-supplied project or workspace directory:
 * never follow symbolic links (a link back into the tree makes the walk loop or repeat files)
 * and skip directories that cannot be read instead of throwing.
 */
export const PROJECT_TREE_GLOB_OPTIONS = { followSymbolicLinks: false, suppressErrors: true } as const;

type FileRefusal = (reason: string) => Error;
type FileSizeLimit = { bytes: number; reason: string };

export function isInsideDirectory(root: string, filePath: string): boolean {
  const fromRoot = relative(root, filePath);
  return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

/**
 * Check a project-controlled file name without opening the file. `knownRealRoot` is the root's
 * real path when the caller resolved it earlier, so the same value bounds the caller's own checks
 * and this one; the read then refuses the file if the root resolves elsewhere by then.
 */
export async function checkContainedProjectFile(
  projectPath: string,
  filePath: string,
  refuse: FileRefusal,
  limit?: FileSizeLimit,
  knownRealRoot?: string
) {
  const root = resolve(projectPath);
  if (!isInsideDirectory(root, resolve(filePath))) throw refuse("it is outside the project directory");
  const [realRoot, realFile] = await Promise.all([knownRealRoot ?? realpath(root), realpath(filePath)]);
  if (!isInsideDirectory(realRoot, realFile)) throw refuse("it is outside the project directory");
  const stats = await stat(realFile, { bigint: true });
  if (!stats.isFile()) throw refuse("it is not a regular file");
  if (limit && stats.size > BigInt(limit.bytes)) throw refuse(limit.reason);
  return { root, filePath, realRoot, realFile, stats, limit };
}

/** Read through the same handle whose type, identity and location were checked. */
export async function readContainedProjectFile(
  file: Awaited<ReturnType<typeof checkContainedProjectFile>>,
  refuse: FileRefusal
): Promise<string> {
  const { root, filePath, realRoot, realFile, stats, limit } = file;
  // Open the resolved target of an accepted in-project symlink. A substituted
  // leaf symlink is refused where supported, and a FIFO cannot block open.
  const handle = await open(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const currentRoot = await realpath(root);
    const currentFile = await realpath(filePath);
    if (currentRoot !== realRoot || currentFile !== realFile) {
      throw refuse("it changed while it was being checked");
    }
    const current = await stat(currentFile, { bigint: true });
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== stats.dev || opened.ino !== stats.ino
      || opened.dev !== current.dev || opened.ino !== current.ino) {
      throw refuse("it changed while it was being checked");
    }
    if (!limit) return await handle.readFile("utf8");
    if (opened.size > BigInt(limit.bytes)) throw refuse(limit.reason);

    // Read at most one byte beyond the cap to detect growth after the stat.
    const maxRead = limit.bytes + 1;
    let buffer = Buffer.allocUnsafe(Math.min(maxRead, Math.max(4096, Number(opened.size) + 1)));
    let length = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) return buffer.toString("utf8", 0, length);
      length += bytesRead;
      if (length > limit.bytes) throw refuse(limit.reason);
      if (length === buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(maxRead, buffer.length * 2));
        buffer.copy(next);
        buffer = next;
      }
    }
  } finally {
    await handle.close();
  }
}

/** Converts a `.java` source path (pkg/Outer.java) to its dotted class name (pkg.Outer). */
export function sourcePathToFqcn(filePath: string): string {
  return filePath.replace(/\.java$/, "").replaceAll("/", ".");
}

export function normalizePathStyle(path: string): string {
  return path.replaceAll("\\", "/");
}

export function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value == null) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizeMapping(mapping: SourceMapping | undefined): SourceMapping {
  if (mapping == null) {
    return "obfuscated";
  }
  if (
    mapping === "obfuscated" ||
    mapping === "mojang" ||
    mapping === "intermediary" ||
    mapping === "yarn"
  ) {
    return mapping;
  }
  throw createError({
    code: ERROR_CODES.MAPPING_UNAVAILABLE,
    message: `Unsupported mapping "${mapping}".`,
    details: {
      mapping,
      nextAction: "Try mapping=obfuscated which is always available.",
      ...buildSuggestedCall({ tool: "resolve-artifact", params: { mapping: "obfuscated" } })
    }
  });
}

/**
 * The mapping an artifact-targeted call runs in when the caller left `mapping`
 * out.
 *
 * A stored artifact already carries the namespace it was resolved into, so a
 * follow-up call that names it by `artifactId` must inherit that namespace
 * instead of falling back to the version-target default ("obfuscated").
 * Without this, `find-class` -> `get-class-source` -> `get-class-members`
 * split across two namespaces: source came back in mojang names while members
 * came back obfuscated (`ownerFqn: "dlp"`), for the same artifact and the same
 * absent `mapping` argument.
 *
 * `requestedMapping` wins over `mappingApplied` so the echoed request keeps
 * meaning "what was asked for" even on artifacts where the mapping could not
 * be applied; `mappingApplied` is the fallback for rows stored before the
 * requested namespace was persisted.
 */
export function inheritArtifactMapping(
  inputMapping: SourceMapping | undefined,
  artifact: { requestedMapping?: SourceMapping; mappingApplied?: SourceMapping }
): SourceMapping {
  if (inputMapping != null) {
    return normalizeMapping(inputMapping);
  }
  return artifact.requestedMapping ?? artifact.mappingApplied ?? normalizeMapping(undefined);
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function dedupeQualityFlags(qualityFlags: readonly string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const qualityFlag of qualityFlags) {
    if (seen.has(qualityFlag)) {
      continue;
    }
    seen.add(qualityFlag);
    deduped.push(qualityFlag);
  }
  return deduped;
}

const MAX_HELPER_REGEX_CACHE = 128;

/** Stores `regex` under `key`, evicting the oldest entry once the cache is full. */
export function rememberCachedRegex(cache: Map<string, RegExp>, key: string, regex: RegExp): RegExp {
  if (cache.size >= MAX_HELPER_REGEX_CACHE) {
    const oldestKey = cache.keys().next().value as string | undefined;
    if (oldestKey) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, regex);
  return regex;
}

/** Non-finite or missing limits fall back; anything else is truncated and clamped to 1..max. */
export function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(limit) || limit == null) {
    return fallback;
  }
  return Math.max(1, Math.min(max, Math.trunc(limit)));
}

export function hasPartialNetMinecraftCoverage(qualityFlags: string[]): boolean {
  return qualityFlags.includes("partial-source-no-net-minecraft");
}

const CONTEXT_LINES = 1;

/** The line at `lineIndex` (0-based) joined with up to one line before and after it. */
export function extractLineContext(lines: string[], lineIndex: number): string {
  const start = Math.max(0, lineIndex - CONTEXT_LINES);
  const end = Math.min(lines.length - 1, lineIndex + CONTEXT_LINES);
  return lines.slice(start, end + 1).join("\n");
}
