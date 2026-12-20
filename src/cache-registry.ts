import { existsSync } from "node:fs";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { mapWithConcurrencyLimit } from "./concurrency.js";
import { deleteDecompiledFile } from "./decompiler/vineflower.js";
import { createError, ERROR_CODES } from "./errors.js";
import { normalizeOptionalPathForHost, type PathRuntimeInfo } from "./path-converter.js";
import { discardCachedDownload, downloadSidecarPath, isDownloadSidecarPath } from "./repo-downloader.js";
import { openDatabase } from "./storage/db.js";
import { binarySnapshotPath, BinarySnapshotRemovalBlockedError, removeBinarySnapshot } from "./source/binary-snapshot.js";
import type Database from "./storage/sqlite.js";
import {
  getProcessWorkspaceContextCache,
  type WorkspaceContextCache
} from "./workspace-context-cache.js";

export const PUBLIC_CACHE_KINDS = [
  "artifact-index",
  "downloads",
  "mapping",
  "registry",
  "decompiled-source",
  "mod-remap",
  "binary-remap",
  "nested-jar",
  "workspace"
] as const;

type PublicCacheKind = (typeof PUBLIC_CACHE_KINDS)[number];

const CACHE_HEALTH_STATES = [
  "healthy",
  "partial",
  "stale",
  "orphaned",
  "corrupt",
  "in_use"
] as const;

type CacheHealthState = (typeof CACHE_HEALTH_STATES)[number];

type CacheSelector = {
  artifactId?: string;
  version?: string;
  jarPath?: string;
  entryId?: string;
  status?: CacheHealthState;
  olderThan?: string;
  mapping?: string;
  scope?: string;
  projectPath?: string;
};

type CacheKindSummary = {
  cacheKind: PublicCacheKind;
  entryCount: number;
  totalBytes: number;
  status: CacheHealthState;
};

export type CacheEntry = {
  cacheKind: PublicCacheKind;
  entryId: string;
  path: string;
  sizeBytes: number;
  status: CacheHealthState;
  owner?: string;
  meta?: Record<string, unknown>;
};

type CacheEntryPage = {
  entries: CacheEntry[];
  nextCursor?: string;
};

type PreparedSelector = CacheSelector & {
  olderThanMs?: number;
  normalizedJarPath?: string;
  normalizedProjectPath?: string;
};

type ArtifactIndexRow = {
  artifact_id: string;
  updated_at: string;
  total_content_bytes: number;
  version: string | null;
  binary_jar_path: string | null;
  original_binary_jar_path: string | null;
  source_jar_path: string | null;
  requested_mapping: string | null;
  mapping_applied: string | null;
  quality_flags_json: string | null;
};

const STALE_ENTRY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CURSOR_VERSION = 1;
const CACHE_STAT_CONCURRENCY = 8;
const STATUS_PRIORITY: CacheHealthState[] = ["in_use", "corrupt", "orphaned", "stale", "partial", "healthy"];

function kindRoot(config: CacheRegistryConfig, cacheKind: PublicCacheKind): string {
  switch (cacheKind) {
    case "artifact-index":
      return resolve(config.sqlitePath);
    case "downloads":
      return join(config.cacheDir, "downloads");
    case "mapping":
      return join(config.cacheDir, "mappings");
    case "registry":
      return join(config.cacheDir, "registries");
    case "decompiled-source":
      return join(config.cacheDir, "decompiled");
    case "mod-remap":
      return join(config.cacheDir, "remapped-mods");
    case "binary-remap":
      return join(config.cacheDir, "remapped");
    case "nested-jar":
      return join(config.cacheDir, "nested-jars");
    case "workspace":
      return "<in-memory:workspace-context-cache>";
  }
}

// A writer may rename a temporary file or evict an entry during inventory.
function ignoreVanished(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  return undefined;
}

async function listFilesRecursive(root: string): Promise<string[]> {
  if (!existsSync(root)) {
    return [];
  }

  const output: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = await readdir(current, { withFileTypes: true }).catch(ignoreVanished);
    if (!entries) continue;
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(fullPath);
        continue;
      }
      if (entry.isFile()) {
        output.push(fullPath);
      }
    }
  }
  return output.sort((left, right) => left.localeCompare(right));
}

function normalizePathKey(pathValue: string | undefined, runtimeInfo?: PathRuntimeInfo): string | undefined {
  const normalized = normalizeOptionalPathForHost(pathValue, runtimeInfo, "jarPath");
  if (!normalized) {
    return undefined;
  }
  return normalized.replace(/\\/g, "/").replace(/\/+$/, "");
}

function parseStringArray(value: string | null): string[] {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function inferVersion(...candidates: Array<string | null | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const match = candidate.match(/\b(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)\b/);
    if (match?.[1]) {
      return match[1];
    }
  }
  return undefined;
}

/**
 * Whether a cache entry path contains the selector version as a whole version
 * token. Used as a fallback when an entry has no structured meta.version. The
 * match is anchored so that a coarse selector like "1.2" does NOT match a "1.21"
 * path (which would cause destructive prune/delete to hit the wrong caches),
 * while still allowing major.minor sweeps where "1.21" matches "1.21.4".
 */
export function pathContainsVersion(path: string, version: string): boolean {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Preceding char must not be a digit or dot (avoid matching inside a longer
  // version like 1.21 -> 21); following char must not be a digit (block
  // 1.2 -> 1.21) but a dot is allowed so 1.21 sweeps 1.21.4.
  return new RegExp(`(?<![\\d.])${escaped}(?!\\d)`).test(path);
}

function inferMapping(...candidates: Array<string | null | undefined>): string | undefined {
  for (const candidate of candidates) {
    const normalized = candidate?.toLowerCase();
    if (!normalized) {
      continue;
    }
    if (normalized.includes("intermediary")) {
      return "intermediary";
    }
    if (normalized.includes("mojang")) {
      return "mojang";
    }
    if (normalized.includes("yarn")) {
      return "yarn";
    }
    if (normalized.includes("obfuscated")) {
      return "obfuscated";
    }
  }
  return undefined;
}

function inferScope(...candidates: Array<string | null | undefined>): string | undefined {
  for (const candidate of candidates) {
    const normalized = candidate?.toLowerCase();
    if (!normalized) {
      continue;
    }
    if (normalized.includes("loader")) {
      return "loader";
    }
    if (normalized.includes("merged")) {
      return "merged";
    }
    if (normalized.includes("vanilla")) {
      return "vanilla";
    }
  }
  return undefined;
}

function inferProjectPath(pathValue: string | undefined, runtimeInfo?: PathRuntimeInfo): string | undefined {
  const normalized = normalizePathKey(pathValue, runtimeInfo);
  if (!normalized) {
    return undefined;
  }
  for (const marker of ["/.gradle/", "/build/", "/src/"]) {
    const index = normalized.indexOf(marker);
    if (index > 0) {
      return normalized.slice(0, index);
    }
  }
  return undefined;
}

async function isCorruptRegistryJson(filePath: string): Promise<boolean> {
  if (!filePath.endsWith(".json")) {
    return false;
  }
  try {
    JSON.parse(await readFile(filePath, "utf8"));
    return false;
  } catch {
    return true;
  }
}

function parseOlderThan(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  const match = trimmed.match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!match) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `olderThan must be an ISO-8601 duration like "P30D" or "PT12H".`
    });
  }
  const weeks = Number(match[1] ?? 0);
  const days = Number(match[2] ?? 0);
  const hours = Number(match[3] ?? 0);
  const minutes = Number(match[4] ?? 0);
  const seconds = Number(match[5] ?? 0);
  const totalMs =
    (((weeks * 7 + days) * 24 + hours) * 60 * 60 + minutes * 60 + seconds) * 1000;
  if (totalMs <= 0) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "olderThan must be greater than zero."
    });
  }
  return totalMs;
}

function prepareSelector(selector: CacheSelector | undefined, runtimeInfo?: PathRuntimeInfo): PreparedSelector | undefined {
  if (!selector) {
    return undefined;
  }
  // Every caller must retain every supplied filter. A root collapses to
  // an empty key, which matchesSelector would treat as an absent filter.
  const pathKey = (field: "jarPath" | "projectPath") => {
    if (selector[field] === undefined) return undefined;
    const key = normalizePathKey(selector[field], runtimeInfo);
    if (!key) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: `"${field}" must name a path below the file system root.`,
        details: { field: `selector.${field}` }
      });
    }
    return key;
  };
  return {
    ...selector,
    olderThanMs: parseOlderThan(selector.olderThan),
    normalizedJarPath: pathKey("jarPath"),
    normalizedProjectPath: pathKey("projectPath")
  };
}

function openDb(config: CacheRegistryConfig): Database | undefined {
  if (!existsSync(config.sqlitePath)) {
    return undefined;
  }
  return openDatabase({
    sqlitePath: config.sqlitePath,
    sqliteCacheKb: config.sqliteCacheKb,
    sqliteMmapSize: config.sqliteMmapSize
  }).db;
}

function candidatePathsForEntry(entry: CacheEntry): string[] {
  const paths = new Set<string>();
  const maybeMeta = entry.meta ?? {};
  for (const candidate of [
    entry.path,
    typeof maybeMeta.jarPath === "string" ? maybeMeta.jarPath : undefined,
    typeof maybeMeta.binaryJarPath === "string" ? maybeMeta.binaryJarPath : undefined,
    typeof maybeMeta.sourceJarPath === "string" ? maybeMeta.sourceJarPath : undefined,
    typeof maybeMeta.projectPath === "string" ? maybeMeta.projectPath : undefined
  ]) {
    if (candidate) {
      paths.add(candidate);
    }
  }
  return [...paths];
}

function entryUpdatedAt(entry: CacheEntry): string | undefined {
  return typeof entry.meta?.updatedAt === "string" ? entry.meta.updatedAt as string : undefined;
}

function deriveEntryStatus(
  entry: CacheEntry,
  config: CacheRegistryConfig,
  now: number,
  { entryPathExists = false, ownedSnapshotPath }: { entryPathExists?: boolean; ownedSnapshotPath?: string } = {}
): CacheHealthState {
  const maybeMeta = entry.meta ?? {};
  if (maybeMeta.inUse === true) {
    return "in_use";
  }
  if (maybeMeta.corrupt === true) {
    return "corrupt";
  }

  const candidatePaths = ownedSnapshotPath === undefined ? candidatePathsForEntry(entry) : [ownedSnapshotPath];
  const existingPaths = candidatePaths.filter(
    (candidate) => (entryPathExists && candidate === entry.path) || existsSync(candidate)
  );
  if (entry.cacheKind === "artifact-index" && !existsSync(config.sqlitePath)) {
    return "orphaned";
  }
  if (candidatePaths.length > 0 && existingPaths.length === 0) {
    return "orphaned";
  }
  if (candidatePaths.length > 1 && existingPaths.length > 0 && existingPaths.length < candidatePaths.length) {
    return "partial";
  }
  if (maybeMeta.partial === true) {
    return "partial";
  }

  const updatedAt = entryUpdatedAt(entry);
  if (updatedAt) {
    const updatedAtMs = Date.parse(updatedAt);
    if (Number.isFinite(updatedAtMs) && now - updatedAtMs >= STALE_ENTRY_AGE_MS) {
      return "stale";
    }
  }

  return "healthy";
}

function sortEntries(entries: CacheEntry[]): CacheEntry[] {
  return [...entries].sort((left, right) => {
    const leftKey = entrySortKey(left);
    const rightKey = entrySortKey(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

function entrySortKey(entry: CacheEntry): string {
  return `${entry.cacheKind}\u0000${entry.entryId}`;
}

function encodeCursor(entry: CacheEntry): string {
  return Buffer.from(JSON.stringify({ version: CURSOR_VERSION, key: entrySortKey(entry) }), "utf8").toString("base64");
}

function decodeCursor(cursor: string | undefined): string | undefined {
  if (!cursor) {
    return undefined;
  }
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64").toString("utf8")) as { version?: number; key?: string };
    if (decoded.version !== CURSOR_VERSION || typeof decoded.key !== "string" || !decoded.key) {
      throw new Error("invalid");
    }
    return decoded.key;
  } catch {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "Invalid pagination cursor."
    });
  }
}

function paginateEntries(entries: CacheEntry[], limit: number, cursor: string | undefined): CacheEntryPage {
  const cursorKey = decodeCursor(cursor);
  const pageSource = cursorKey
    ? entries.filter((entry) => entrySortKey(entry) > cursorKey)
    : entries;
  const pageEntries = pageSource.slice(0, limit);
  return {
    entries: pageEntries,
    nextCursor: pageSource.length > limit && pageEntries.length > 0 ? encodeCursor(pageEntries[pageEntries.length - 1]!) : undefined
  };
}

function rollupStatus(entries: CacheEntry[], rootExists: boolean): CacheHealthState {
  if (!rootExists || entries.length === 0) {
    return "partial";
  }
  for (const status of STATUS_PRIORITY) {
    if (entries.some((entry) => entry.status === status)) {
      return status;
    }
  }
  return "healthy";
}

// External artifacts retain their original paths. For managed files, exclude
// parent directories shared by every entry from version and mapping inference.
function artifactIdentityPath(path: string | null | undefined, cacheDir: string): string | undefined {
  if (!path) return undefined;
  const suffix = relative(cacheDir, path);
  return suffix === ".." || suffix.startsWith(".." + sep) || isAbsolute(suffix) ? path : suffix;
}

function matchesSelector(entry: CacheEntry, selector: PreparedSelector | undefined, config: CacheRegistryConfig): boolean {
  const runtimeInfo = config.pathRuntimeInfo;
  if (!selector) {
    return true;
  }
  const maybeMeta = entry.meta ?? {};
  if (selector.entryId && selector.entryId !== entry.entryId) {
    return false;
  }
  if (selector.artifactId && maybeMeta.artifactId !== selector.artifactId) {
    return false;
  }
  if (selector.status && selector.status !== entry.status) {
    return false;
  }
  if (selector.version) {
    const version = entry.cacheKind === "workspace" ? maybeMeta.minecraftVersion : maybeMeta.version;
    // A version in the shared cache root says nothing about the entry.
    const versionPath = entry.cacheKind === "artifact-index"
      ? artifactIdentityPath(entry.path, config.cacheDir) ?? ""
      : entry.entryId;
    if (version !== selector.version && !pathContainsVersion(versionPath, selector.version)) {
      return false;
    }
  }
  if (selector.mapping) {
    const mappings = new Set(
      [maybeMeta.mapping, maybeMeta.requestedMapping, maybeMeta.mappingApplied, maybeMeta.compileMapping]
        .filter((value): value is string => typeof value === "string")
    );
    if (!mappings.has(selector.mapping)) {
      return false;
    }
  }
  if (selector.scope) {
    const scope = typeof maybeMeta.scope === "string" ? maybeMeta.scope : undefined;
    if (scope !== selector.scope) {
      return false;
    }
  }
  if (selector.olderThanMs != null) {
    const updatedAt = entryUpdatedAt(entry);
    const updatedAtMs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
    if (!Number.isFinite(updatedAtMs) || Date.now() - updatedAtMs < selector.olderThanMs) {
      return false;
    }
  }
  if (selector.normalizedJarPath || selector.normalizedProjectPath) {
    const normalizedPaths = candidatePathsForEntry(entry)
      .map((candidate) => normalizePathKey(candidate, runtimeInfo))
      .filter((candidate): candidate is string => Boolean(candidate));
    if (selector.normalizedJarPath && !normalizedPaths.includes(selector.normalizedJarPath)) {
      return false;
    }
    if (selector.normalizedProjectPath) {
      const projectMatch = normalizedPaths.some((candidate) =>
        candidate === selector.normalizedProjectPath || candidate.startsWith(`${selector.normalizedProjectPath}/`)
      );
      if (!projectMatch) {
        return false;
      }
    }
  }
  return true;
}

async function artifactIndexEntries(config: CacheRegistryConfig, now: number): Promise<CacheEntry[]> {
  const db = openDb(config);
  if (!db) {
    return [];
  }

  try {
    const rows = db.prepare<ArtifactIndexRow>(`
      SELECT
        artifacts.artifact_id,
        artifacts.updated_at,
        COALESCE(artifact_content_bytes.total_content_bytes, 0) AS total_content_bytes,
        artifacts.version,
        artifacts.binary_jar_path,
        CASE WHEN json_valid(artifacts.provenance_json) THEN
          json_extract(artifacts.provenance_json, '$.resolvedFrom.binaryJarPath')
        END AS original_binary_jar_path,
        artifacts.source_jar_path,
        artifacts.requested_mapping,
        artifacts.mapping_applied,
        artifacts.quality_flags_json
      FROM artifacts
      LEFT JOIN artifact_content_bytes
        ON artifact_content_bytes.artifact_id = artifacts.artifact_id
      ORDER BY artifacts.updated_at DESC
    `).all();

    return rows.map((row) => {
      const qualityFlags = parseStringArray(row.quality_flags_json);
      const snapshotPath = binarySnapshotPath(config.sqlitePath, row.artifact_id);
      const ownsSnapshot = snapshotPath !== undefined && row.binary_jar_path === snapshotPath;
      const binaryJarPath = ownsSnapshot
        ? row.original_binary_jar_path ?? row.binary_jar_path
        : row.binary_jar_path ?? undefined;
      const sourceJarPath = row.source_jar_path ?? undefined;
      const binaryPath = artifactIdentityPath(binaryJarPath, config.cacheDir);
      const sourcePath = artifactIdentityPath(sourceJarPath, config.cacheDir);
      const entry: CacheEntry = {
        cacheKind: "artifact-index",
        entryId: row.artifact_id,
        path: binaryJarPath ?? sourceJarPath ?? config.sqlitePath,
        sizeBytes: Math.max(0, row.total_content_bytes),
        status: "healthy",
        meta: {
          artifactId: row.artifact_id,
          updatedAt: row.updated_at,
          version: row.version ?? inferVersion(binaryPath, sourcePath),
          requestedMapping: row.requested_mapping ?? undefined,
          mappingApplied: row.mapping_applied ?? undefined,
          mapping: row.mapping_applied ?? row.requested_mapping ?? inferMapping(binaryPath, sourcePath, ...qualityFlags),
          binaryJarPath,
          sourceJarPath,
          projectPath: inferProjectPath(binaryJarPath ?? sourceJarPath, config.pathRuntimeInfo),
          scope: inferScope(binaryPath, sourcePath, ...qualityFlags) ?? "vanilla",
          partial: qualityFlags.some((flag) => flag.includes("partial")),
          // A WAL file only shows that a connection (usually ours) has the database open.
          // SQLite transactions already serialize row deletes; it says nothing about this entry.
          inUse: false
        }
      };
      // The original path identifies the artifact for display and selectors.
      // Its snapshot is the file the cache serves, even if the original is gone.
      entry.status = deriveEntryStatus(entry, config, now, { ownedSnapshotPath: ownsSnapshot ? snapshotPath : undefined });
      return entry;
    });
  } finally {
    db.close();
  }
}

function workspaceCacheEntries(workspaceCache: WorkspaceContextCache): CacheEntry[] {
  const contexts = workspaceCache.list();
  return contexts.map((ctx) => ({
    cacheKind: "workspace" as const,
    entryId: ctx.projectPath,
    path: ctx.projectPath,
    sizeBytes: 0,
    status: "healthy" as const,
    meta: {
      projectPath: ctx.projectPath,
      minecraftVersion: ctx.minecraftVersion,
      compileMapping: ctx.compileMapping,
      loader: ctx.loader,
      detectedAt: new Date(ctx.detectedAt).toISOString(),
      updatedAt: new Date(ctx.detectedAt).toISOString(),
      partial: ctx.partial === true,
      dependencyVersionCount: ctx.dependencyVersions.size
    }
  }));
}

async function fileBackedEntries(
  config: CacheRegistryConfig,
  cacheKind: Exclude<PublicCacheKind, "artifact-index" | "workspace">,
  detectCorruption: boolean
): Promise<CacheEntry[]> {
  if (cacheKind === "binary-remap") {
    return binaryRemapEntries(config);
  }

  const root = kindRoot(config, cacheKind);
  const files = await listFilesRecursive(root);
  // A download sidecar (`<jar>.cache.json`, or the `.<hex>.tmp` leftover of an
  // interrupted write) is the identity record of the jar beside it, not a cached
  // artifact in its own right. Listing one would report a `downloads` entry whose
  // jarPath is a JSON file and would let a jarPath selector delete a description
  // instead of the thing described. The finished record's bytes are folded into
  // the jar's entry below, so a listed entry weighs everything that belongs to
  // it; bytes that describe nothing - an orphan record, a half-written one - are
  // deliberately unaccounted, because there is no entry for them to belong to.
  // Only this kind names files that way; every other kind keeps every file.
  const entryFiles = cacheKind === "downloads"
    ? files.filter((filePath) => !isDownloadSidecarPath(filePath))
    : files;
  const entries = await mapWithConcurrencyLimit(entryFiles, CACHE_STAT_CONCURRENCY, async (filePath): Promise<CacheEntry | undefined> => {
    const fileStat = await stat(filePath).catch(ignoreVanished);
    if (!fileStat) return undefined;
    const sidecarBytes = cacheKind === "downloads" ? await downloadSidecarSizeBytes(filePath) : 0;
    const normalizedEntryId = filePath.slice(root.length + 1);
    const inferredScope = inferScope(normalizedEntryId) ?? (cacheKind === "decompiled-source" ? "vanilla" : undefined);
    return {
      cacheKind,
      entryId: normalizedEntryId,
      path: filePath,
      sizeBytes: fileStat.size + sidecarBytes,
      status: "healthy",
      meta: {
        updatedAt: fileStat.mtime.toISOString(),
        version: inferVersion(normalizedEntryId),
        mapping: inferMapping(normalizedEntryId),
        scope: inferredScope,
        projectPath: inferProjectPath(filePath, config.pathRuntimeInfo),
        // Health follows the cached artifact's own bytes: a zero-byte jar stays
        // partial no matter how much its sidecar weighs.
        partial: fileStat.size === 0,
        corrupt: cacheKind === "registry" && detectCorruption ? await isCorruptRegistryJson(filePath) : false,
        inUse:
          filePath.endsWith(".lock") ||
          filePath.endsWith(".wal") ||
          filePath.endsWith(".journal"),
        ...(cacheKind === "downloads" || cacheKind === "mod-remap"
          ? { jarPath: filePath }
          : {})
      }
    };
  });
  return entries.filter((entry) => entry !== undefined);
}

/**
 * Bytes of the sidecar describing `downloadPath`, or 0 when there is none.
 * A download cached before sidecars existed, or one whose sidecar write failed,
 * is a normal state and must not fail the inventory.
 */
async function downloadSidecarSizeBytes(downloadPath: string): Promise<number> {
  try {
    return (await stat(downloadSidecarPath(downloadPath))).size;
  } catch {
    return 0;
  }
}

/**
 * The identity `deleteEntries` captures for a downloads-cache jar at listing
 * time, so a prune that only ever looked at the file once cannot destroy a
 * concurrent resolve's freshly-written replacement at the same path.
 *
 * A missing, unreadable, or malformed sidecar answers with no identity to
 * prove - {@link discardCachedDownload} already treats that as licence to
 * evict unconditionally, the "cannot prove otherwise" rule this module's own
 * sidecar-less entries already rely on elsewhere.
 *
 * Exported for direct testing, the same way {@link pathContainsVersion} is.
 */
export async function readDownloadEntryIdentity(
  jarPath: string
): Promise<{ url: string; contentSha256: string } | undefined> {
  try {
    const parsed = JSON.parse(await readFile(downloadSidecarPath(jarPath), "utf8")) as {
      url?: unknown;
      contentSha256?: unknown;
    };
    if (
      typeof parsed.url === "string" &&
      typeof parsed.contentSha256 === "string" &&
      parsed.contentSha256.length > 0
    ) {
      return { url: parsed.url, contentSha256: parsed.contentSha256 };
    }
  } catch {
    // Missing, unreadable, or malformed sidecar: nothing to identify these
    // bytes with.
  }
  return undefined;
}

/**
 * Binary-remap cache entries are keyed by the final artifact id even when the
 * on-disk entry is a corrupt final directory or a leftover temp path.
 */
function parseBinaryRemapEntryName(name: string): { artifactId: string; corrupt: boolean } | undefined {
  const legacyTempMatch = /^(.+)\.jar\.tmp\..+$/.exec(name);
  if (legacyTempMatch?.[1]) {
    return { artifactId: legacyTempMatch[1], corrupt: true };
  }

  const tempMatch = /^(.+)\.tmp\.\d+\.\d+\.[A-Za-z0-9_-]+\.jar$/.exec(name);
  if (tempMatch?.[1]) {
    return { artifactId: tempMatch[1], corrupt: true };
  }

  const finalJarMatch = /^(.+)\.jar$/.exec(name);
  if (finalJarMatch?.[1]) {
    return { artifactId: finalJarMatch[1], corrupt: false };
  }

  return undefined;
}

async function binaryRemapEntries(config: CacheRegistryConfig): Promise<CacheEntry[]> {
  const root = kindRoot(config, "binary-remap");
  if (!existsSync(root)) {
    return [];
  }

  const entries: CacheEntry[] = [];
  // Do not recurse here: a corrupt `<artifactId>.jar` directory must remain one
  // selectable cache entry so `selector.artifactId` can remove it recursively.
  const dirents = await readdir(root, { withFileTypes: true }).catch(ignoreVanished);
  if (!dirents) return [];
  for (const entry of dirents.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isFile() && !entry.isDirectory()) {
      continue;
    }
    const parsed = parseBinaryRemapEntryName(entry.name);
    if (!parsed) {
      continue;
    }

    const filePath = join(root, entry.name);
    const fileStat = await stat(filePath).catch(ignoreVanished);
    if (!fileStat) continue;
    const corrupt = parsed.corrupt || fileStat.isDirectory();
    const sizeBytes = fileStat.isDirectory()
      ? await directoryFileSizeBytes(filePath).catch((error: NodeJS.ErrnoException) => {
          // A concurrent repair replaced this corrupt directory with a jar.
          if (error.code === "ENOTDIR") return undefined;
          throw error;
        })
      : fileStat.size;
    if (sizeBytes === undefined) continue;
    entries.push({
      cacheKind: "binary-remap",
      entryId: entry.name,
      path: filePath,
      sizeBytes,
      status: corrupt ? "corrupt" : "healthy",
      meta: {
        updatedAt: fileStat.mtime.toISOString(),
        version: inferVersion(entry.name),
        mapping: inferMapping(entry.name),
        scope: inferScope(entry.name),
        projectPath: inferProjectPath(filePath, config.pathRuntimeInfo),
        partial: fileStat.isFile() && fileStat.size === 0,
        corrupt,
        inUse: false,
        jarPath: filePath,
        artifactId: parsed.artifactId
      }
    });
  }
  return entries;
}

async function directoryFileSizeBytes(root: string): Promise<number> {
  const files = await listFilesRecursive(root);
  let totalBytes = 0;
  for (const filePath of files) {
    try {
      totalBytes += (await stat(filePath)).size;
    } catch {
      // The entry may disappear during cleanup or a concurrent cache write.
    }
  }
  return totalBytes;
}

export type CacheRegistryConfig = {
  cacheDir: string;
  sqlitePath: string;
  /**
   * SQLite page-cache and memory-map tuning for the artifact index, as
   * MCP_SQLITE_CACHE_KB and MCP_SQLITE_MMAP_SIZE resolve them. Optional because
   * a caller with no opinion should get the same defaults `applyPragmas` gives
   * every other reader of the index - but a caller that HAS one is the whole
   * point: without these the registry opened the index on the built-in defaults,
   * so the two variables tuned every consumer except manage-cache.
   */
  sqliteCacheKb?: number;
  sqliteMmapSize?: number;
  pathRuntimeInfo?: PathRuntimeInfo;
  workspaceContextCache?: WorkspaceContextCache;
  /** Refresh live source-cache accounting after an explicit artifact or binary-remap delete. */
  onArtifactStorageDeleted?: () => void;
};

type CacheDeleteResult = {
  deletedEntries: number;
  deletedBytes: number;
  undeletedEntries: number;
  warnings: string[];
};

export interface CacheRegistry {
  summarize(input: { cacheKinds?: PublicCacheKind[]; selector?: CacheSelector }): Promise<{
    kinds: Partial<Record<PublicCacheKind, CacheKindSummary>>;
  }>;
  listEntries(input: {
    cacheKinds?: PublicCacheKind[];
    selector?: CacheSelector;
    limit?: number;
    cursor?: string;
  }): Promise<CacheEntryPage>;
  inspectEntries(input: {
    cacheKinds?: PublicCacheKind[];
    selector?: CacheSelector;
    limit?: number;
  }): Promise<CacheEntry[]>;
  verifyEntries(input: {
    cacheKinds?: PublicCacheKind[];
    selector?: CacheSelector;
  }): Promise<{ checkedEntries: number; unhealthyEntries: number; warnings: string[] }>;
  deleteEntries(input: {
    cacheKinds?: PublicCacheKind[];
    selector?: CacheSelector;
    executionMode: "preview" | "apply";
  }): Promise<CacheDeleteResult>;
  pruneEntries(input: {
    cacheKinds?: PublicCacheKind[];
    selector?: CacheSelector;
    executionMode: "preview" | "apply";
  }): Promise<CacheDeleteResult>;
}

export function createCacheRegistry(config: CacheRegistryConfig): CacheRegistry {
  const workspaceCache = config.workspaceContextCache ?? getProcessWorkspaceContextCache();

  function selectKinds(kinds?: PublicCacheKind[]) {
    return kinds?.length ? [...new Set(kinds)] : PUBLIC_CACHE_KINDS;
  }

  async function collectEntries(
    selectedKinds: readonly PublicCacheKind[],
    selector: CacheSelector | undefined,
    detectCorruption = false
  ): Promise<CacheEntry[]> {
    const preparedSelector = prepareSelector(selector, config.pathRuntimeInfo);
    const detectCorruptionForKinds = detectCorruption || selector?.status === "corrupt";
    const now = Date.now();
    const entries = await Promise.all(
      selectedKinds.map((cacheKind) => {
        if (cacheKind === "artifact-index") {
          return artifactIndexEntries(config, now);
        }
        if (cacheKind === "workspace") {
          return Promise.resolve(workspaceCacheEntries(workspaceCache));
        }
        return fileBackedEntries(config, cacheKind, detectCorruptionForKinds);
      })
    );

    const enriched = entries
      .flat()
      .map((entry) => ({
        ...entry,
        status: entry.cacheKind === "workspace" || entry.cacheKind === "artifact-index"
          ? entry.status
          : deriveEntryStatus(entry, config, now, { entryPathExists: true })
      }));

    return sortEntries(enriched.filter((entry) => matchesSelector(entry, preparedSelector, config)));
  }

  return {
    async summarize(input) {
      const selectedKinds = selectKinds(input.cacheKinds);
      const entries = await collectEntries(selectedKinds, input.selector);
      const kinds: Partial<Record<PublicCacheKind, CacheKindSummary>> = {};

      for (const cacheKind of selectedKinds) {
        const rows = entries.filter((entry) => entry.cacheKind === cacheKind);
        if (cacheKind === "workspace") {
          kinds[cacheKind] = {
            cacheKind,
            entryCount: rows.length,
            totalBytes: 0,
            status: "healthy"
          };
          continue;
        }
        const root = kindRoot(config, cacheKind);
        kinds[cacheKind] = {
          cacheKind,
          entryCount: rows.length,
          totalBytes: rows.reduce((total, entry) => total + entry.sizeBytes, 0),
          status: rollupStatus(rows, existsSync(root))
        };
      }

      return { kinds };
    },

    async listEntries(input) {
      const entries = await collectEntries(selectKinds(input.cacheKinds), input.selector);
      const limit = Math.max(1, input.limit ?? 50);
      return paginateEntries(entries, limit, input.cursor);
    },

    async inspectEntries(input) {
      const entries = await collectEntries(selectKinds(input.cacheKinds), input.selector);
      const limit = Math.max(1, input.limit ?? 50);
      return entries.slice(0, limit);
    },

    async verifyEntries(input) {
      const entries = await collectEntries(selectKinds(input.cacheKinds), input.selector, true);
      const unhealthy = entries.filter((entry) => entry.status !== "healthy");
      const warningStatuses = [...new Set(unhealthy.map((entry) => entry.status))];
      return {
        checkedEntries: entries.length,
        unhealthyEntries: unhealthy.length,
        warnings: warningStatuses.length > 0
          ? [`Detected cache entries with health states: ${warningStatuses.join(", ")}.`]
          : []
      };
    },

    async deleteEntries(input) {
      const entries = await collectEntries(selectKinds(input.cacheKinds), input.selector);
      const selectedBytes = entries.reduce((total, entry) => total + entry.sizeBytes, 0);
      const warnings: string[] = [];
      const undeletedEntries: CacheEntry[] = [];

      if (input.executionMode === "apply") {
        let artifactStorageDeleted = false;
        // Captured now, against the listing this call just made, rather than
        // re-read right before each unlink below: the identity has to describe
        // what THIS call selected, not whatever a concurrent resolve may have
        // already replaced it with by the time the loop below reaches it.
        const downloadIdentities = new Map<string, { url: string; contentSha256: string } | undefined>();
        for (const entry of entries) {
          if (entry.cacheKind === "downloads") {
            downloadIdentities.set(entry.path, await readDownloadEntryIdentity(entry.path));
          }
        }

        // Opening the index can back up and rebuild a file that does not open,
        // so only open it when a row of it is actually going to be deleted.
        const db = entries.some((entry) => entry.cacheKind === "artifact-index")
          ? openDb(config)
          : undefined;
        try {
          for (const entry of entries) {
            if (entry.cacheKind === "artifact-index") {
              try {
                if (db) {
                  db.transaction(() => {
                    db.prepare("DELETE FROM artifacts WHERE artifact_id = ?").run([entry.entryId]);
                    removeBinarySnapshot(config.sqlitePath, entry.entryId);
                  })();
                  artifactStorageDeleted = true;
                }
              } catch (error) {
                if (!(error instanceof BinarySnapshotRemovalBlockedError)) throw error;
                warnings.push(`Could not delete artifact ${entry.entryId}. ${error.message}`);
                undeletedEntries.push(entry);
              }
              continue;
            }
            if (entry.cacheKind === "workspace") {
              workspaceCache.invalidate(entry.entryId);
              continue;
            }
            if (entry.cacheKind === "downloads") {
              // Route through the same sidecar-identity check every other
              // eviction of this shared cache goes through, instead of an
              // unconditional unlink that cannot tell a poisoned jar from a
              // concurrent resolve's good one sitting at the same path. This
              // also retires the sidecar, so it goes with the jar exactly as
              // before - but only when the check above says the jar is still
              // the one this call listed. See discardCachedDownload's doc
              // comment in repo-downloader.ts for what the check does and does
              // not close.
              const outcome = discardCachedDownload(entry.path, downloadIdentities.get(entry.path));
              if (outcome !== "removed") {
                undeletedEntries.push(entry);
                warnings.push(outcome === "replaced"
                  ? `Kept cached download replaced during deletion: ${entry.path}`
                  : `Could not delete cached download (it may be locked or read-only): ${entry.path}`);
              }
              continue;
            }
            if (existsSync(entry.path)) {
              if (entry.cacheKind === "decompiled-source") {
                await deleteDecompiledFile(config.cacheDir, entry.path);
                continue;
              }
              // Only binary-remap inventory can return directories as entries;
              // other file-backed kinds keep their existing file-only contract.
              await rm(entry.path, { recursive: entry.cacheKind === "binary-remap", force: true });
              if (entry.cacheKind === "binary-remap") artifactStorageDeleted = true;
            }
          }
        } finally {
          db?.close();
          if (artifactStorageDeleted) config.onArtifactStorageDeleted?.();
        }
      }

      const undeletedBytes = undeletedEntries.reduce((total, entry) => total + entry.sizeBytes, 0);
      return {
        deletedEntries: entries.length - undeletedEntries.length,
        deletedBytes: selectedBytes - undeletedBytes,
        undeletedEntries: undeletedEntries.length,
        warnings
      };
    },

    async pruneEntries(input) {
      return this.deleteEntries(input);
    }
  };
}
