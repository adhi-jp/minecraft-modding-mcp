import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { recordCallWarnings, shareWithinCall } from "../call-scope.js";
import { buildSuggestedCall } from "../build-suggested-call.js";
import { decompileBinaryJar } from "../decompiler/vineflower.js";
import { ERROR_CODES, createError, isAppError } from "../errors.js";
import { log } from "../logger.js";
import { resolveMojangTinyFile } from "../mojang-tiny-mapping-service.js";
import { detectShellJarInventory, shellClassEntries } from "./nested-jars.js";
import { binarySnapshotPath, DEFERRED_SOURCE_INDEX, withBinarySnapshot } from "./binary-snapshot.js";
import { iterateJavaEntriesAsUtf8 } from "../source-jar-reader.js";
import type { SourceService } from "../source-service.js";
import type { ArtifactIndexMetaRow } from "../storage/index-meta-repo.js";
import type { ArtifactRow, ResolvedSourceArtifact, SymbolRow } from "../types.js";
import { extractSymbolsFromSource } from "../symbols/symbol-extractor.js";
import { remapJar } from "../tiny-remapper-service.js";
import { resolveTinyRemapperJar } from "../tiny-remapper-resolver.js";
import { resolveVineflowerJar } from "../vineflower-resolver.js";
import {
  enforceCacheLimits,
  recordRemappedJarBytes,
  refreshCacheMetrics,
  releaseRemappedJarBytes,
  touchCacheMetrics,
  upsertCacheMetrics
} from "./cache-metrics.js";
import { normalizePathStyle } from "./shared-utils.js";

// Raising the first refreshes the symbols of an older index from its stored text.
// A change to the stored file rows must raise the second too: older text is then unusable.
export const INDEX_SCHEMA_VERSION = 4;
const OLDEST_VERSION_WITH_CURRENT_FILE_ROWS = 1;

/**
 * Injectable dependencies let remap-cache regression tests run without Java.
 * Production callers use `defaultBinaryRemapDeps`; this is not a public MCP
 * extension point.
 */
export type BinaryRemapDeps = {
  resolveTinyRemapperJar: typeof resolveTinyRemapperJar;
  resolveMojangTinyFile: typeof resolveMojangTinyFile;
  remapJar: typeof remapJar;
  now: () => number;
  randomSuffix: () => string;
};

const defaultBinaryRemapDeps: BinaryRemapDeps = {
  resolveTinyRemapperJar,
  resolveMojangTinyFile,
  remapJar,
  now: () => Date.now(),
  randomSuffix: () => Math.random().toString(36).slice(2, 8) || "0"
};

type IndexRebuildReason =
  | "force"
  | "missing_meta"
  | "schema_mismatch"
  | "signature_mismatch"
  | "already_current";

interface IndexedFileRecord {
  filePath: string;
  content: string;
  contentBytes: number;
  contentHash: string;
}

interface RebuiltArtifactData {
  files: IndexedFileRecord[];
  symbols: Array<{
    filePath: string;
    symbolKind: string;
    symbolName: string;
    qualifiedName: string | undefined;
    line: number;
  }>;
  indexedAt: string;
  indexDurationMs: number;
  totalContentBytes: number;
}

export type IndexArtifactInput = {
  artifactId: string;
  force?: boolean;
};

export type IndexArtifactOutput = {
  artifactId: string;
  reindexed: boolean;
  reason: IndexRebuildReason;
  counts: {
    files: number;
    symbols: number;
    ftsRows: number;
  };
  indexedAt: string;
  durationMs: number;
  mappingApplied: import("../types.js").SourceMapping;
};

export async function indexArtifact(svc: SourceService, input: IndexArtifactInput): Promise<IndexArtifactOutput> {
  const artifactId = input.artifactId?.trim();
  if (!artifactId) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "artifactId must be non-empty."
    });
  }

  const artifact = svc.getArtifact(artifactId);
  const force = input.force ?? false;
  let meta = svc.indexMetaRepo.get(artifact.artifactId);
  const shell = artifact.qualityFlags.includes("shell-jar");
  const own = shell && (force || !meta?.filesCount) ? await shellClassEntries(artifact) : undefined;
  const hasFiles = !!meta?.filesCount || (shell && !own?.size);
  const expectedSignature = artifact.artifactSignature ?? fallbackArtifactSignature(artifact.artifactId);
  const reason = resolveIndexRebuildReason({
    force,
    expectedSignature,
    hasFiles,
    meta
  });

  const deferred = artifact.qualityFlags.includes(DEFERRED_SOURCE_INDEX);
  const buildShell = own?.size && reason !== "already_current";
  const refreshed = reason === "schema_mismatch"
    ? refreshSymbolsFromStoredText(svc, artifact.artifactId, expectedSignature)
    : undefined;
  if (deferred || buildShell || refreshed || reason === "already_current") {
    if (deferred) {
      await getIndexedArtifact(svc, artifact.artifactId);
      meta = svc.indexMetaRepo.get(artifact.artifactId);
    } else if (buildShell) {
      await buildShellIndex(svc, artifact, reason);
      meta = svc.indexMetaRepo.get(artifact.artifactId);
    } else if (refreshed) {
      meta = refreshed;
      const touchedAt = new Date().toISOString();
      svc.artifactsRepo.touchArtifact(artifact.artifactId, touchedAt);
      touchCacheMetrics(svc, artifact.artifactId, touchedAt);
      svc.metrics.recordReindex();
    } else {
      svc.metrics.recordReindexSkip();
    }
    const currentMeta = meta as ArtifactIndexMetaRow;
    return {
      artifactId: artifact.artifactId,
      reindexed: deferred || !!buildShell || !!refreshed,
      reason,
      counts: {
        files: currentMeta.filesCount,
        symbols: currentMeta.symbolsCount,
        ftsRows: currentMeta.ftsRowsCount
      },
      indexedAt: currentMeta.indexedAt,
      durationMs: deferred || buildShell || refreshed ? currentMeta.indexDurationMs : 0,
      mappingApplied: svc.reportedArtifactNamespace(artifact)
    };
  }

  const resolved = toResolvedArtifact(artifact);
  const rebuilt = await rebuildAndPersistArtifactIndex(svc, resolved, reason);
  svc.metrics.recordReindex();
  return {
    artifactId: artifact.artifactId,
    reindexed: true,
    reason,
    counts: {
      files: rebuilt.files.length,
      symbols: rebuilt.symbols.length,
      ftsRows: rebuilt.files.length
    },
    indexedAt: rebuilt.indexedAt,
    durationMs: rebuilt.indexDurationMs,
    mappingApplied: svc.reportedArtifactNamespace(artifact)
  };
}

function fallbackArtifactSignature(artifactId: string): string {
  return createHash("sha256").update(artifactId).digest("hex");
}

export function resolveIndexRebuildReason(input: {
  force: boolean;
  expectedSignature: string;
  hasFiles: boolean;
  meta: ArtifactIndexMetaRow | undefined;
}): IndexRebuildReason {
  if (input.force) {
    return "force";
  }
  if (!input.hasFiles || !input.meta) {
    return "missing_meta";
  }
  if (input.meta.indexSchemaVersion !== INDEX_SCHEMA_VERSION) {
    return "schema_mismatch";
  }
  if (input.meta.artifactSignature !== input.expectedSignature) {
    return "signature_mismatch";
  }
  return "already_current";
}

/** The same text for the same symbol rows, whatever their order. */
function symbolRowsKey(symbols: Array<Omit<SymbolRow, "artifactId" | "filePath">>): string {
  return symbols
    .map(({ symbolKind, symbolName, qualifiedName, line }) => JSON.stringify([symbolKind, symbolName, qualifiedName, line]))
    .sort()
    .join("\n");
}

/**
 * Brings an older index up to date without its jar or a decompiler. Returns the
 * current metadata, or undefined with nothing changed when the stored text cannot be used.
 */
function refreshSymbolsFromStoredText(
  svc: SourceService,
  artifactId: string,
  expectedSignature: string
): ArtifactIndexMetaRow | undefined {
  return svc.db.transaction(() => {
    const startedAt = performance.now();
    const artifact = svc.artifactsRepo.getArtifact(artifactId);
    const meta = svc.indexMetaRepo.get(artifactId);
    if (
      !artifact || artifact.qualityFlags.includes(DEFERRED_SOURCE_INDEX) ||
      !meta || meta.artifactSignature !== expectedSignature ||
      // Only a shell legitimately indexes no files.
      (meta.filesCount <= 0 && !artifact.qualityFlags.includes("shell-jar"))
    ) {
      return undefined;
    }
    // Another process may have refreshed or rebuilt the index since the caller read its version.
    if (meta.indexSchemaVersion === INDEX_SCHEMA_VERSION) return meta;
    if (
      meta.indexSchemaVersion > INDEX_SCHEMA_VERSION ||
      meta.indexSchemaVersion < OLDEST_VERSION_WITH_CURRENT_FILE_ROWS
    ) {
      return undefined;
    }

    let filesRead = 0;
    let symbolsCount = 0;
    // Writing only the files that differ keeps the write lock short for other processes.
    const changed: Array<{ filePath: string; symbols: RebuiltArtifactData["symbols"] }> = [];
    for (const { filePath, content } of svc.filesRepo.iterateFileContents(artifactId)) {
      filesRead += 1;
      const symbols = extractSymbolsFromSource(filePath, content).map((symbol) => ({ filePath, ...symbol }));
      symbolsCount += symbols.length;
      if (symbolRowsKey(symbols) !== symbolRowsKey(svc.symbolsRepo.listSymbolsForFile(artifactId, filePath))) {
        changed.push({ filePath, symbols });
      }
    }
    if (filesRead !== meta.filesCount) return undefined;

    for (const { filePath, symbols } of changed) {
      svc.symbolsRepo.clearSymbolsForFile(artifactId, filePath);
      svc.symbolsRepo.insertSymbolsForArtifact(artifactId, symbols);
    }
    svc.indexMetaRepo.upsert({
      ...meta,
      indexSchemaVersion: INDEX_SCHEMA_VERSION,
      symbolsCount,
      indexedAt: new Date().toISOString(),
      indexDurationMs: Math.round(performance.now() - startedAt)
    });
    return svc.indexMetaRepo.get(artifactId);
  }, "immediate")();
}

function toResolvedArtifact(artifact: ArtifactRow): ResolvedSourceArtifact {
  return {
    artifactId: artifact.artifactId,
    artifactAlias: artifact.alias,
    artifactSignature: artifact.artifactSignature ?? fallbackArtifactSignature(artifact.artifactId),
    origin: artifact.origin,
    binaryJarPath: artifact.binaryJarPath,
    sourceJarPath: artifact.sourceJarPath,
    coordinate: artifact.coordinate,
    version: artifact.version,
    requestedMapping: artifact.requestedMapping,
    mappingApplied: artifact.mappingApplied,
    repoUrl: artifact.repoUrl,
    provenance: artifact.provenance,
    qualityFlags: artifact.qualityFlags.map((flag) => flag === DEFERRED_SOURCE_INDEX ? "decompiled" : flag),
    isDecompiled: artifact.isDecompiled || artifact.qualityFlags.includes(DEFERRED_SOURCE_INDEX),
    resolvedAt: new Date().toISOString()
  };
}

async function rebuildAndPersistArtifactIndex(
  svc: SourceService,
  resolved: ResolvedSourceArtifact,
  reason: Exclude<IndexRebuildReason, "already_current">
): Promise<RebuiltArtifactData> {
  const snapshot = binarySnapshotPath(svc.config.sqlitePath, resolved.artifactId);
  const indexingSnapshot = snapshot !== undefined && resolved.binaryJarPath === snapshot;
  const rebuilt = await buildRebuiltArtifactData(svc, resolved);
  const timestamp = new Date().toISOString();

  const tx = svc.db.transaction(() => {
    const existing = svc.artifactsRepo.getArtifact(resolved.artifactId);
    if (indexingSnapshot && existing?.binaryJarPath !== snapshot) {
      // Eviction and cache-manage remove the row and its binary together.
      // Source computed from that binary cannot republish the deleted handle.
      refreshCacheMetrics(svc);
      throw createError({
        code: ERROR_CODES.SOURCE_NOT_FOUND,
        message: "The cached binary artifact was removed while its source was being indexed. Resolve the original target again.",
        details: { artifactId: resolved.artifactId }
      });
    }
    if (snapshot && existing?.binaryJarPath === snapshot) {
      resolved.binaryJarPath = existing.binaryJarPath;
    }
    svc.artifactsRepo.upsertArtifact({ ...resolved, alias: resolved.artifactAlias, timestamp });
    svc.filesRepo.clearFilesForArtifact(resolved.artifactId);
    svc.filesRepo.insertFilesForArtifact(resolved.artifactId, rebuilt.files);
    svc.symbolsRepo.clearSymbolsForArtifact(resolved.artifactId);
    svc.symbolsRepo.insertSymbolsForArtifact(resolved.artifactId, rebuilt.symbols);
    svc.indexMetaRepo.upsert({
      artifactId: resolved.artifactId,
      artifactSignature: resolved.artifactSignature,
      indexSchemaVersion: INDEX_SCHEMA_VERSION,
      filesCount: rebuilt.files.length,
      symbolsCount: rebuilt.symbols.length,
      ftsRowsCount: rebuilt.files.length,
      indexedAt: rebuilt.indexedAt,
      indexDurationMs: rebuilt.indexDurationMs
    });
  }, "immediate");
  tx();
  const ownsSnapshot = snapshot !== undefined && resolved.binaryJarPath === snapshot;
  const cacheBytes = ownsSnapshot ? svc.artifactsRepo.contentBytes(resolved.artifactId) : rebuilt.totalContentBytes;
  upsertCacheMetrics(svc, resolved.artifactId, cacheBytes, timestamp);

  log("info", "index.rebuild.done", {
    artifactId: resolved.artifactId,
    reason,
    files: rebuilt.files.length,
    symbols: rebuilt.symbols.length,
    indexDurationMs: rebuilt.indexDurationMs
  });

  return rebuilt;
}

export async function buildRebuiltArtifactData(svc: SourceService, resolved: ResolvedSourceArtifact): Promise<RebuiltArtifactData> {
  const indexStartedAt = performance.now();
  let files: IndexedFileRecord[] = [];
  if (resolved.sourceJarPath) {
    files = await loadFromSourceJar(svc, resolved.sourceJarPath);
    // Loom split-source pairs (common/clientOnly) publish the version across
    // two sources jars; index the companion half too so neither side's
    // classes go missing. The primary jar wins on duplicate paths. Note the
    // artifact signature derives from the primary jar only: a regenerated
    // companion lands at a new hash-addressed path, so persisted provenance
    // can point at a deleted companion — that must degrade to a primary-only
    // index, never fail the primary rebuild.
    for (const companion of resolved.provenance?.companionSourceJars ?? []) {
      let extra: IndexedFileRecord[];
      try {
        extra = await loadFromSourceJar(svc, companion);
      } catch (companionError) {
        log("warn", "index.companion_source_skipped", {
          artifactId: resolved.artifactId,
          companion,
          reason: companionError instanceof Error ? companionError.message : String(companionError)
        });
        continue;
      }
      const seenPaths = new Set(files.map((file) => file.filePath));
      files.push(...extra.filter((file) => !seenPaths.has(file.filePath)));
    }
  } else if (resolved.binaryJarPath) {
    // Resolution records the inventory. Only a source request indexes a known shell.
    const shell = resolved.qualityFlags?.includes("shell-jar");
    if (shell ? !resolved.isDecompiled : await registerShell(resolved)) {
      return {
        files: [],
        symbols: [],
        totalContentBytes: 0,
        indexedAt: new Date().toISOString(),
        indexDurationMs: Math.round(performance.now() - indexStartedAt)
      };
    }
    const decompileInputJarPath = await maybeRemapBinaryForMojang(svc, resolved);
    // When the binary jar was remapped from obfuscated to mojang, swap the resolved
    // artifact's binaryJarPath to the remapped jar so downstream bytecode consumers
    // (getClassMembers, validateMixin) look up mojang names in the mojang jar — not
    // the original obfuscated jar. Persistence in upsertArtifact happens after this
    // function returns, so the swap reaches both the database row and the
    // resolveArtifact response.
    resolved.binaryJarPath = decompileInputJarPath;
    const vineflowerPath = await resolveVineflowerJar(
      svc.config.cacheDir,
      svc.config.vineflowerJarPath
    );
    // A shell rebuild must run Vineflower even if a previous run left completed output.
    if (shell) await mkdir(svc.config.cacheDir, { recursive: true });
    const scratch = shell ? await mkdtemp(join(svc.config.cacheDir, "shell-")) : undefined;
    const decompileStartedAt = performance.now();
    try {
      const decompileResult = await decompileBinaryJar(decompileInputJarPath, scratch ?? svc.config.cacheDir, {
        vineflowerJarPath: vineflowerPath,
        artifactIdCandidate: resolved.artifactId,
        timeoutMs: 120_000,
        maxMemoryMb: svc.config.decompileMaxMemoryMb,
        cacheKeyPath: decompileInputJarPath === binarySnapshotPath(svc.config.sqlitePath, resolved.artifactId)
          ? resolved.provenance?.resolvedFrom?.binaryJarPath
          : undefined,
        signature: resolved.artifactId
      });
      files = decompileResult.javaFiles.map((entry) => ({
        filePath: normalizePathStyle(entry.filePath),
        content: entry.content,
        contentBytes: Buffer.byteLength(entry.content, "utf8"),
        contentHash: createHash("sha256").update(entry.content).digest("hex")
      }));
    } catch (caughtError) {
      if (!shell && isAppError(caughtError) && caughtError.code === ERROR_CODES.DECOMPILER_FAILED) {
        // Initial resolution has no queryable ID on failure. A bytecode listing
        // has already published an ID that remains usable if its source index fails.
        const hasBytecode = svc.artifactsRepo.getArtifact(resolved.artifactId)?.qualityFlags.includes(DEFERRED_SOURCE_INDEX);
        const priorDetails = { ...(caughtError.details as Record<string, unknown> | undefined ?? {}) };
        delete priorDetails.artifactId;
        throw createError({
          code: ERROR_CODES.DECOMPILER_FAILED,
          message: caughtError.message,
          details: {
            ...priorDetails,
            ...(hasBytecode ? { artifactId: resolved.artifactId } : {}),
            binaryJarPath: resolved.binaryJarPath,
            producedJavaCount:
              typeof priorDetails.producedJavaCount === "number" ? priorDetails.producedJavaCount : 0,
            nextAction: hasBytecode
              ? "The bytecode artifact remains available. Verify Java and Vineflower, then retry indexing its source."
              : "Decompilation failed, so no artifact was created. Verify Java runtime and Vineflower availability, then retry; prefer source-backed artifacts when available.",
            recommendedCommand: "echo $MCP_VINEFLOWER_JAR_PATH"
          }
        });
      }
      throw caughtError;
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
      svc.metrics.recordDuration("decompile_duration_ms", Math.round(performance.now() - decompileStartedAt));
    }
  } else {
    throw createError({
      code: ERROR_CODES.SOURCE_NOT_FOUND,
      message: "No source artifact available.",
      details: {
        artifactId: resolved.artifactId,
        nextAction: "Use list-artifact-files to inspect the artifact's contents.",
        ...buildSuggestedCall({
          tool: "list-artifact-files",
          params: { artifactId: resolved.artifactId }
        })
      }
    });
  }

  const symbols: RebuiltArtifactData["symbols"] = [];
  for (const file of files) {
    const extracted = extractSymbolsFromSource(file.filePath, file.content);
    for (const symbol of extracted) {
      symbols.push({
        filePath: file.filePath,
        ...symbol
      });
    }
  }

  return {
    files,
    symbols,
    indexedAt: new Date().toISOString(),
    indexDurationMs: Math.round(performance.now() - indexStartedAt),
    totalContentBytes: files.reduce((sum, file) => sum + file.contentBytes, 0)
  };
}

export function getArtifact(svc: SourceService, artifactId: string): ArtifactRow {
  if (artifactId.includes("..") || artifactId.includes("/")) {
    // intentionally reject suspicious IDs that are not artifact hashes
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "artifactId contains invalid characters.",
      details: { artifactId }
    });
  }
  const artifact = svc.artifactsRepo.getArtifact(artifactId);
  if (!artifact) {
    throw createError({
      code: ERROR_CODES.SOURCE_NOT_FOUND,
      message: "Artifact not found. Resolve context first.",
      details: {
        artifactId,
        nextAction: "Use resolve-artifact to resolve a source artifact first.",
        ...buildSuggestedCall({
          tool: "resolve-artifact",
          params: { target: { kind: "version", value: "latest" } }
        })
      }
    });
  }

  return artifact;
}

async function registerShell(resolved: ResolvedSourceArtifact): Promise<boolean> {
  if (!resolved.binaryJarPath) return false;
  const inventory = await detectShellJarInventory(resolved.binaryJarPath);
  if (!inventory) return false;
  resolved.qualityFlags = [...(resolved.qualityFlags ?? []), "shell-jar"];
  if (resolved.provenance) resolved.provenance.nestedJars = inventory;
  resolved.isDecompiled = false;
  return true;
}

/** Reflect the indexed shell state in this caller's resolver result. */
function reconcileShellState(resolved: ResolvedSourceArtifact, stored: ArtifactRow): void {
  if (!stored.qualityFlags.includes("shell-jar")) return;

  const qualityFlags = resolved.qualityFlags ?? [];
  if (!qualityFlags.includes("shell-jar")) {
    resolved.qualityFlags = [...qualityFlags, "shell-jar"];
  }
  const persistedInventory = stored.provenance?.nestedJars;
  if (resolved.provenance && persistedInventory && !resolved.provenance.nestedJars) {
    resolved.provenance.nestedJars = persistedInventory;
  }
  resolved.isDecompiled = stored.isDecompiled;
}

export async function ingestIfNeeded(
  svc: SourceService,
  resolved: ResolvedSourceArtifact,
  decompileDeclined?: () => Error,
  deferSourceIndex = false
): Promise<void> {
  let existing = svc.artifactsRepo.getArtifact(resolved.artifactId);
  const meta = svc.indexMetaRepo.get(resolved.artifactId);
  // Derive hasFiles from meta instead of a separate listFiles probe: when meta is
  // absent the reason is "missing_meta" regardless of hasFiles, and when present
  // meta.filesCount is the authoritative count written alongside the file rows.
  // Shell jars legitimately index zero files (their content lives in nested
  // jars), so their empty index counts as current instead of forcing a
  // re-detection rebuild on every warm resolve.
  const existingIsShell = existing?.qualityFlags.includes("shell-jar") ?? false;
  const hasFiles = meta ? meta.filesCount > 0 || existingIsShell : false;
  const reason = resolveIndexRebuildReason({
    force: false,
    expectedSignature: resolved.artifactSignature,
    hasFiles,
    meta
  });
  let current = reason === "already_current";
  if (reason === "schema_mismatch" && refreshSymbolsFromStoredText(svc, resolved.artifactId, resolved.artifactSignature)) {
    current = true;
    // Another process may have rebuilt the artifact while the refresh waited for its lock.
    existing = svc.artifactsRepo.getArtifact(resolved.artifactId);
  }
  if (existing?.binaryJarPath && existing.binaryJarPath === binarySnapshotPath(svc.config.sqlitePath, resolved.artifactId)) {
    resolved.binaryJarPath = existing.binaryJarPath;
  }
  if (existing && current) {
    reconcileShellState(resolved, existing);
    await reconcileMojangBinaryJar(svc, resolved);
    // The row's binary_jar_path tracks whatever the resolver just proved usable.
    // Every warm resolve re-walks the filesystem cascade from scratch, so a
    // binary companion that only landed on disk after this row was written is
    // found again here - as is the remapped jar the call above just reconciled
    // - and both reach the resolveArtifact response while the persisted column
    // keeps whatever it had. That is the contradiction this write prevents:
    // resolve-artifact reporting a binaryJarPath, and get-class-members on the
    // same artifactId reading the column and failing ERR_CONTEXT_UNRESOLVED
    // because the row says the artifact has no binary jar. One comparison covers
    // both cases. It never clears a value: a resolve that found nothing is not
    // evidence the persisted jar is gone, only that this cascade did not reach it.
    if (resolved.binaryJarPath && existing.binaryJarPath !== resolved.binaryJarPath) {
      svc.artifactsRepo.updateBinaryJarPath(resolved.artifactId, resolved.binaryJarPath);
    }
    // Backfill / rotate alias on the warm-cache path. Without this, schema-v4
    // migrated rows (alias=NULL) and rows whose alias parameters changed since
    // the last upsert would return an artifactAlias from resolveArtifact that
    // does not resolve back via getArtifact(alias), breaking the 3.1b lookup
    // contract. UNIQUE conflicts here are caller bugs (two distinct artifactIds
    // colliding on alias) and surface as DB errors rather than silent drift.
    if (resolved.artifactAlias && existing.alias !== resolved.artifactAlias) {
      svc.artifactsRepo.setAlias(resolved.artifactId, resolved.artifactAlias);
    }
    const touchedAt = new Date().toISOString();
    if (!existing.version) {
      backfillResolvedVersion(svc, resolved, touchedAt);
    }
    svc.metrics.recordArtifactCacheHit();
    svc.artifactsRepo.touchArtifact(resolved.artifactId, touchedAt);
    touchCacheMetrics(svc, resolved.artifactId, touchedAt);
    return;
  }

  // A cold shell can be registered without decompiling anything.
  if (decompileDeclined && !await registerShell(resolved)) {
    throw decompileDeclined();
  }

  if (deferSourceIndex && existing?.qualityFlags.includes(DEFERRED_SOURCE_INDEX)) {
    markSourceIndexDeferred(resolved);
    const timestamp = new Date().toISOString();
    svc.artifactsRepo.touchArtifact(resolved.artifactId, timestamp);
    touchCacheMetrics(svc, resolved.artifactId, timestamp);
    return;
  }

  const inflight = svc.state.inflightArtifactIngests.get(resolved.artifactId);
  if (inflight) {
    await inflight;
    const stored = svc.artifactsRepo.getArtifact(resolved.artifactId);
    if (stored?.qualityFlags.includes(DEFERRED_SOURCE_INDEX)) {
      return ingestIfNeeded(svc, resolved, decompileDeclined, deferSourceIndex);
    }
    if (stored) {
      if (stored.binaryJarPath && stored.binaryJarPath === binarySnapshotPath(svc.config.sqlitePath, resolved.artifactId)) {
        resolved.binaryJarPath = stored.binaryJarPath;
      }
      reconcileShellState(resolved, stored);
    }
    await reconcileMojangBinaryJar(svc, resolved);
    return;
  }

  const ingestPromise = !existing && deferSourceIndex && resolved.binaryJarPath
    ? registerBinaryMembers(svc, resolved, resolved.binaryJarPath)
    : rebuildMissingArtifactIndex(svc, resolved, reason);
  await trackIngest(svc, resolved.artifactId, ingestPromise);
}

async function trackIngest(svc: SourceService, artifactId: string, ingestPromise: Promise<void>): Promise<void> {
  svc.state.inflightArtifactIngests.set(artifactId, ingestPromise);
  try {
    await ingestPromise;
  } finally {
    if (svc.state.inflightArtifactIngests.get(artifactId) === ingestPromise) {
      svc.state.inflightArtifactIngests.delete(artifactId);
    }
  }
}

async function registerBinaryMembers(svc: SourceService, resolved: ResolvedSourceArtifact, binaryJarPath: string): Promise<void> {
  if (await registerShell(resolved)) {
    return rebuildMissingArtifactIndex(svc, resolved, "missing_meta");
  }
  const timestamp = new Date().toISOString();
  await withBinarySnapshot(svc.config.sqlitePath, resolved.artifactId, binaryJarPath, resolved.artifactSignature,
    (path, bytes, publish) => {
      svc.db.transaction(() => {
        // Another server sharing this cache may have indexed it while we copied.
        const stored = svc.artifactsRepo.getArtifact(resolved.artifactId);
        if (stored) {
          resolved.binaryJarPath = stored.binaryJarPath;
          if (stored.qualityFlags.includes(DEFERRED_SOURCE_INDEX)) markSourceIndexDeferred(resolved);
          return;
        }
        markSourceIndexDeferred(resolved);
        resolved.binaryJarPath = path;
        svc.artifactsRepo.upsertArtifact({ ...resolved, alias: resolved.artifactAlias, timestamp });
        // File insert/delete triggers add the index's bytes to this base when it is built.
        svc.db.prepare("INSERT INTO artifact_content_bytes(artifact_id, total_content_bytes) VALUES (?, ?)").run([resolved.artifactId, bytes]);
        publish();
      }, "immediate")();
      // Account for the row before asynchronous temporary-file cleanup yields
      // to a cache eviction or deletion.
      upsertCacheMetrics(svc, resolved.artifactId, svc.artifactsRepo.contentBytes(resolved.artifactId), timestamp);
      enforceCacheLimits(svc);
    });
}

function markSourceIndexDeferred(resolved: ResolvedSourceArtifact): void {
  resolved.isDecompiled = false;
  resolved.qualityFlags = (resolved.qualityFlags ?? []).map((flag) => flag === "decompiled" ? DEFERRED_SOURCE_INDEX : flag);
}

/** Source consumers enter the same single-flight ingest as an eager target resolution. */
export async function getIndexedArtifact(svc: SourceService, artifactId: string, decompileDeclined?: () => Error): Promise<ArtifactRow> {
  const artifact = svc.getArtifact(artifactId);
  if (!artifact.qualityFlags.includes(DEFERRED_SOURCE_INDEX)) return artifact;
  await ingestIfNeeded(svc, toResolvedArtifact(artifact), decompileDeclined);
  return svc.getArtifact(artifact.artifactId);
}

export function hasIndexedFiles(svc: SourceService, artifactId: string): boolean {
  return (svc.indexMetaRepo.get(artifactId)?.filesCount ?? svc.filesRepo.listFiles(artifactId, { limit: 1 }).items.length) > 0;
}

/** Callers check the jar directory for eligible classes before requesting source. */
export async function buildShellIndex(
  svc: SourceService, artifact: ArtifactRow, reason: IndexRebuildReason = "missing_meta"
): Promise<ArtifactRow> {
  const { artifactId } = artifact;
  await shareWithinCall(`shell-index\u0000${artifactId}`, async () => {
    // A pending ingest can be another build or only the registration of the shell.
    for (let pending; (pending = svc.state.inflightArtifactIngests.get(artifactId)) !== undefined;) {
      await pending;
      if (hasIndexedFiles(svc, artifactId)) return;
    }
    if (reason === "missing_meta" && hasIndexedFiles(svc, artifactId)) return;
    const resolved = toResolvedArtifact(svc.getArtifact(artifactId));
    resolved.isDecompiled = true;
    await trackIngest(svc, artifactId, rebuildMissingArtifactIndex(svc, resolved, reason));
  });
  return svc.getArtifact(artifactId);
}

/** Searches and source listings can still explain the bundled jars after a failed build. */
export async function getBrowsableArtifact(svc: SourceService, artifactId: string): Promise<ArtifactRow> {
  const artifact = await getIndexedArtifact(svc, artifactId);
  if (!artifact.qualityFlags.includes("shell-jar") || hasIndexedFiles(svc, artifact.artifactId)) return artifact;
  try {
    return (await shellClassEntries(artifact)).size ? await buildShellIndex(svc, artifact) : artifact;
  } catch (error) {
    recordCallWarnings([{
      code: "shell-index-failed",
      severity: "warning",
      message: `Could not index the shell's own classes. ${error instanceof Error ? error.message : String(error)} A later call will try again.`
    }]);
    return artifact;
  }
}

/**
 * Mojang binary-remap reconciliation for resolves that skip the rebuild (warm
 * cache hit, or waiting on another caller's in-flight ingest):
 * resolveSourceTargetInternal always returns the original binary jar
 * (resolver does not know about prior remap output), so without this
 * step such a resolve would return mappingApplied="mojang"
 * alongside binaryJarPath pointing at the obfuscated client jar.
 * maybeRemapBinaryForMojang returns the input jar when no remap is promised,
 * short-circuits on a healthy cache hit (existsSync + ZIP magic) and
 * re-remaps when the cache is missing or corrupted, so this also recovers
 * from out-of-band cache loss.
 */
async function reconcileMojangBinaryJar(svc: SourceService, resolved: ResolvedSourceArtifact): Promise<void> {
  if (resolved.binaryJarPath) {
    resolved.binaryJarPath = await maybeRemapBinaryForMojang(svc, resolved);
  }
}

/**
 * Writes the version a warm resolve derived onto a stored row that records none,
 * with the two provenance fields that follow from it.
 *
 * The artifactId is a content hash, so a row indexed before its version could be
 * derived - a Minecraft 26.1+ runtime jar indexed before the in-jar proof existed -
 * is served warm by every later resolve and never rewritten. resolve-artifact then
 * reports the version while the row lacks it, and every lookup by artifactId reads
 * the row: get-class-members refuses mapping "mojang" for want of a version, and a
 * miss still gets the legacy "use mapping=mojang" hint.
 *
 * Only gaps are filled. A stored version is never replaced, and the row keeps the
 * label, chain and target it was indexed under. Only a version the fresh provenance
 * records as resolved from is written: resolve-artifact records the version the
 * target itself names (version target, coordinate or in-jar proof), which describes
 * these bytes, while the binary fallback of get-class-source re-ingests with a
 * caller version that may come from the project's gradle.properties, under the
 * stored provenance, so it never qualifies. The row is re-read in the same
 * synchronous turn as the write, so a concurrent writer since `existing` was read
 * is not overwritten.
 * `upsertArtifact` is the repo's only writer for these columns; on an existing row
 * it updates in place and leaves `created_at` and the file index alone.
 */
function backfillResolvedVersion(svc: SourceService, resolved: ResolvedSourceArtifact, timestamp: string): void {
  const version = resolved.version;
  if (!version || resolved.provenance?.resolvedFrom?.version !== version) {
    return;
  }
  // Only a proven Minecraft 26.1+ runtime qualifies. A library version recorded by a
  // dependency resolve must never land on a row whose stored provenance does not mark
  // it as a dependency, or later lookups would read that version as Minecraft's.
  if (resolved.provenance?.unobfuscatedRuntime !== true) {
    return;
  }
  const current = svc.artifactsRepo.getArtifact(resolved.artifactId);
  if (!current || current.version) {
    return;
  }
  svc.artifactsRepo.upsertArtifact({
    artifactId: current.artifactId,
    alias: current.alias,
    origin: current.origin,
    coordinate: current.coordinate,
    version,
    binaryJarPath: current.binaryJarPath,
    sourceJarPath: current.sourceJarPath,
    repoUrl: current.repoUrl,
    requestedMapping: current.requestedMapping,
    mappingApplied: current.mappingApplied,
    provenance: current.provenance
      ? {
          ...current.provenance,
          resolvedFrom: {
            ...current.provenance.resolvedFrom,
            version: current.provenance.resolvedFrom?.version ?? version
          },
          unobfuscatedRuntime: true
        }
      : undefined,
    qualityFlags: current.qualityFlags,
    artifactSignature: current.artifactSignature,
    isDecompiled: current.isDecompiled,
    timestamp
  });
}

async function rebuildMissingArtifactIndex(
  svc: SourceService,
  resolved: ResolvedSourceArtifact,
  reason: IndexRebuildReason
): Promise<void> {
  svc.metrics.recordArtifactCacheMiss();
  svc.metrics.recordReindex();
  log("info", "index.rebuild.start", {
    artifactId: resolved.artifactId,
    reason
  });

  await rebuildAndPersistArtifactIndex(
    svc,
    resolved,
    reason === "already_current" ? "missing_meta" : reason
  );
  enforceCacheLimits(svc);
}

/**
 * If the resolved artifact's transformChain promised an "obf -> mojang"
 * binary remap, run tiny-remapper now and return the remapped jar path.
 * Otherwise return the original binaryJarPath unchanged.
 *
 * Cache safety: writes to a per-attempt `.jar` temp path, validates ZIP magic,
 * then atomic-renames into <cacheDir>/remapped/<artifactId>.jar. A per-target
 * inflight Promise map collapses concurrent calls so simultaneous
 * resolveArtifact calls for the same artifactId share one tiny-remapper run.
 */
export async function maybeRemapBinaryForMojang(
  svc: SourceService,
  resolved: ResolvedSourceArtifact,
  deps: BinaryRemapDeps = defaultBinaryRemapDeps
): Promise<string> {
  const binaryJarPath = resolved.binaryJarPath;
  if (!binaryJarPath) {
    throw createError({
      code: ERROR_CODES.SOURCE_NOT_FOUND,
      message: "Cannot run binary remap: resolved artifact has no binary jar path.",
      details: { artifactId: resolved.artifactId }
    });
  }
  const transformChain = resolved.provenance?.transformChain ?? [];
  if (!transformChain.includes("binary-remap:obf->mojang")) {
    return binaryJarPath;
  }
  if (!resolved.version) {
    throw createError({
      code: ERROR_CODES.MAPPING_NOT_APPLIED,
      message: "Binary remap promised but artifact has no resolved Minecraft version.",
      details: {
        artifactId: resolved.artifactId,
        binaryJarPath,
        nextAction: "Use target.kind=\"version\" so the remap pipeline can locate Mojang mappings."
      }
    });
  }

  const remappedDir = join(svc.config.cacheDir, "remapped");
  const remappedJarPath = join(remappedDir, `${resolved.artifactId}.jar`);
  if (existsSync(remappedJarPath)) {
    // Validate the cached jar is at least structurally a ZIP (`PK\x03\x04`) and
    // non-empty before reusing. If a prior atomic-rename window was interrupted
    // or the cache file was hand-edited, drop it and re-remap rather than
    // silently feeding a corrupt jar into Vineflower.
    if (await isUsableJarFile(remappedJarPath)) {
      await recordRemappedJarBytesFromDisk(svc, resolved.artifactId, remappedJarPath);
      return remappedJarPath;
    }
    log("warn", "binary-remap.cache.evict-corrupt", {
      artifactId: resolved.artifactId,
      remappedJarPath
    });
    try {
      await rm(remappedJarPath, { recursive: true, force: true });
    } catch (caughtError) {
      releaseRemappedJarBytes(svc, resolved.artifactId);
      throw createError({
        code: ERROR_CODES.REMAP_FAILED,
        message: "Failed to remove corrupt binary remap cache entry.",
        details: {
          artifactId: resolved.artifactId,
          remappedJarPath,
          cause: caughtError instanceof Error ? caughtError.message : String(caughtError)
        }
      });
    }
    releaseRemappedJarBytes(svc, resolved.artifactId);
  }

  const inflight = svc.state.inflightRemaps.get(remappedJarPath);
  if (inflight) {
    return inflight;
  }

  // When a prior index-artifact persisted the remapped jar back into the
  // artifacts row, binaryJarPath already equals remappedJarPath. Remapping that
  // missing/corrupt path onto itself would fail permanently, so re-resolve the
  // original obfuscated client jar to recover from out-of-band cache loss.
  const inputJar =
    binaryJarPath === remappedJarPath
      ? (await svc.versionService.resolveVersionJar(resolved.version)).jarPath
      : binaryJarPath;

  const remapPromise = runBinaryRemapWithDeps(svc, {
    version: resolved.version,
    inputJar,
    remappedDir,
    remappedJarPath
  }, deps);
  svc.state.inflightRemaps.set(remappedJarPath, remapPromise);
  try {
    const path = await remapPromise;
    await recordRemappedJarBytesFromDisk(svc, resolved.artifactId, path);
    return path;
  } finally {
    svc.state.inflightRemaps.delete(remappedJarPath);
  }
}

async function recordRemappedJarBytesFromDisk(svc: SourceService, artifactId: string, path: string): Promise<void> {
  try {
    const fileStat = await stat(path);
    if (!fileStat.isFile()) {
      return;
    }
    recordRemappedJarBytes(svc, artifactId, fileStat.size);
  } catch {
    // best-effort: accounting will be rebuilt on the next refreshCacheMetrics.
  }
}

/**
 * Best-effort structural check that `path` is a non-empty file beginning with
 * the ZIP local-file-header magic (`50 4B 03 04`). Used to drop partial /
 * corrupt remap-cache entries before they reach Vineflower. False positives
 * are acceptable (Vineflower will surface a clearer error); false negatives
 * are not (a corrupt cache hit must be evicted).
 */
export async function isUsableJarFile(path: string): Promise<boolean> {
  try {
    const stats = await stat(path);
    if (!stats.isFile() || stats.size < 4) {
      return false;
    }
  } catch {
    return false;
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    return bytesRead === 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function buildBinaryRemapTempPath(
  remappedJarPath: string,
  input: { pid: number; now: number; randomSuffix: string }
): string {
  // Keep the final extension as `.jar`; the remap output is rejected unless it
  // is a regular ZIP/JAR file, and manage-cache recognizes this temp shape.
  const fileName = basename(remappedJarPath);
  const artifactId = fileName.endsWith(".jar")
    ? fileName.slice(0, -".jar".length)
    : fileName;
  return join(
    dirname(remappedJarPath),
    `${artifactId}.tmp.${input.pid}.${input.now}.${input.randomSuffix}.jar`
  );
}

async function describePathKind(path: string): Promise<"missing" | "file" | "directory" | "other"> {
  try {
    const stats = await stat(path);
    if (stats.isFile()) {
      return "file";
    }
    if (stats.isDirectory()) {
      return "directory";
    }
    return "other";
  } catch {
    return "missing";
  }
}

export async function runBinaryRemapWithDeps(svc: SourceService, input: {
  version: string;
  inputJar: string;
  remappedDir: string;
  remappedJarPath: string;
}, deps: BinaryRemapDeps): Promise<string> {
  const tinyRemapperJarPath = await deps.resolveTinyRemapperJar(
    svc.config.cacheDir,
    svc.config.tinyRemapperJarPath
  );
  const mojangTiny = await deps.resolveMojangTinyFile(input.version, svc.config);

  await mkdir(input.remappedDir, { recursive: true });

  const tempPath = buildBinaryRemapTempPath(input.remappedJarPath, {
    pid: process.pid,
    now: deps.now(),
    randomSuffix: deps.randomSuffix()
  });
  const remapStartedAt = performance.now();
  try {
    await deps.remapJar(tinyRemapperJarPath, {
      inputJar: input.inputJar,
      outputJar: tempPath,
      mappingsFile: mojangTiny.path,
      fromNamespace: "obfuscated",
      toNamespace: "mojang",
      timeoutMs: svc.config.remapTimeoutMs,
      maxMemoryMb: svc.config.remapMaxMemoryMb
    });
    if (!(await isUsableJarFile(tempPath))) {
      throw createError({
        code: ERROR_CODES.REMAP_FAILED,
        message: "tiny-remapper produced an invalid output jar.",
        details: {
          inputJar: input.inputJar,
          tempPath,
          outputKind: await describePathKind(tempPath)
        }
      });
    }
    try {
      await rename(tempPath, input.remappedJarPath);
    } catch (caughtError) {
      throw createError({
        code: ERROR_CODES.REMAP_FAILED,
        message: "Failed to finalize binary remap cache entry.",
        details: {
          inputJar: input.inputJar,
          tempPath,
          remappedJarPath: input.remappedJarPath,
          outputKind: await describePathKind(input.remappedJarPath),
          cause: caughtError instanceof Error ? caughtError.message : String(caughtError)
        }
      });
    }
    return input.remappedJarPath;
  } catch (caughtError) {
    try {
      await rm(tempPath, { recursive: true, force: true });
    } catch {
      // tempPath may not exist if remapJar failed before writing anything; ignore.
    }
    throw caughtError;
  } finally {
    svc.metrics.recordDuration("binary_remap_duration_ms", Math.round(performance.now() - remapStartedAt));
  }
}

async function loadFromSourceJar(svc: SourceService, sourceJarPath: string): Promise<IndexedFileRecord[]> {
  const files: IndexedFileRecord[] = [];
  for await (const entry of iterateJavaEntriesAsUtf8(sourceJarPath, svc.config.maxContentBytes)) {
  files.push({
      filePath: normalizePathStyle(entry.filePath),
      content: entry.content,
      contentBytes: Buffer.byteLength(entry.content, "utf8"),
      contentHash: createHash("sha256").update(entry.content).digest("hex")
    });
  }

  return files;
}
