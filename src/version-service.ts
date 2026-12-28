import { statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { buildSuggestedCall } from "./build-suggested-call.js";
import { createError, ERROR_CODES, isAppError } from "./errors.js";
import { defaultDownloadPath, downloadToCache } from "./repo-downloader.js";
import type { Config } from "./types.js";

const DEFAULT_VERSION_MANIFEST_URL =
  "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const MANIFEST_CACHE_TTL_MS = 60 * 60 * 1000;
const VERSION_DETAIL_CACHE_TTL_MS = 60 * 60 * 1000;

interface VersionManifestEntry {
  id: string;
  type: string;
  url: string;
  time?: string;
  releaseTime?: string;
}

interface VersionManifest {
  latest?: {
    release?: string;
    snapshot?: string;
  };
  versions?: VersionManifestEntry[];
}

interface VersionDownloadRecord {
  url?: string;
  sha1?: string;
  size?: number;
}

interface VersionLibraryRecord {
  name?: unknown;
}

interface VersionDetails {
  id?: string;
  downloads?: {
    client?: VersionDownloadRecord;
    client_mappings?: VersionDownloadRecord;
    server_mappings?: VersionDownloadRecord;
    server?: VersionDownloadRecord;
  };
  libraries?: VersionLibraryRecord[];
}

type VersionCacheEntry = {
  version: string;
  jarPath: string;
  downloadedAt: string;
};

type VersionCacheIndex = {
  entries: VersionCacheEntry[];
};

export type ListVersionsInput = {
  includeSnapshots?: boolean;
  limit?: number;
};

type VersionEntry = {
  id: string;
  unobfuscated: boolean;
};

export type ListVersionsOutput = {
  latest: {
    release?: string;
    snapshot?: string;
  };
  releases: VersionEntry[];
  snapshots?: VersionEntry[];
  cached: string[];
  totalAvailable: number;
  warnings?: string[];
};

type ResolvedVersionJar = {
  version: string;
  jarPath: string;
  source: "downloaded";
  clientJarUrl: string;
};

type ResolvedServerJar = {
  version: string;
  jarPath: string;
  source: "downloaded";
  serverJarUrl: string;
};

export type ResolvedVersionMappings = {
  version: string;
  versionManifestUrl: string;
  versionDetailUrl: string;
  clientMappingsUrl?: string;
  serverMappingsUrl?: string;
};

type ListVersionIdsInput = {
  includeSnapshots?: boolean;
};

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(limit) || limit == null) {
    return fallback;
  }
  return Math.max(1, Math.min(max, Math.trunc(limit)));
}

function hasCachedJar(path: string): boolean {
  // A failed cache unlink can leave a zero-byte file for the next transfer to replace.
  return (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

function isVersionManifest(value: unknown): value is VersionManifest {
  const versions = (value as VersionManifest | null)?.versions;
  return Array.isArray(versions) && versions.every((entry: unknown) => typeof entry === "object" && entry !== null);
}

function listVersionsHintDetails(version: string): Record<string, unknown> {
  return {
    version,
    nextAction: "Use list-versions to see available Minecraft versions.",
    ...buildSuggestedCall({ tool: "list-versions", params: {} })
  };
}

/** Undefined when the details carry no library list, as no usable version document does. */
function libraryNames({ libraries }: VersionDetails): string[] | undefined {
  if (!Array.isArray(libraries)) return undefined;
  return libraries
    .map((lib) => lib?.name)
    .filter((name): name is string => typeof name === "string" && name.length > 0);
}

function ensureVersionDetail(value: unknown, version: string): VersionDetails {
  if (typeof value !== "object" || value == null) {
    throw createError({
      code: ERROR_CODES.VERSION_NOT_FOUND,
      message: `Version metadata for "${version}" is invalid.`,
      details: listVersionsHintDetails(version)
    });
  }
  return value as VersionDetails;
}

export class VersionService {
  private readonly config: Config;
  private readonly fetchFn: typeof fetch;
  private readonly manifestUrl: string;
  private manifestCache: {
    value: VersionManifest;
    expiresAt: number;
  } | undefined;
  private readonly versionDetailCache = new Map<
    string,
    {
      value: VersionDetails;
      expiresAt: number;
    }
  >();
  private readonly resolveLocks = new Map<string, Promise<ResolvedVersionJar>>();
  // Serializes index.json read-modify-write so parallel resolutions of different
  // versions can't clobber each other (resolveLocks only guards the same version).
  private indexWriteChain: Promise<void> = Promise.resolve();

  constructor(config: Config, fetchFn: typeof fetch = globalThis.fetch) {
    this.config = config;
    this.fetchFn = fetchFn;
    this.manifestUrl = process.env.MCP_VERSION_MANIFEST_URL ?? DEFAULT_VERSION_MANIFEST_URL;
  }

  async listVersions(input: ListVersionsInput = {}): Promise<ListVersionsOutput> {
    const manifest = await this.fetchManifest();
    const includeSnapshots = input.includeSnapshots ?? false;
    const limit = clampLimit(input.limit, 20, 200);
    const warnings: string[] = [];
    if (input.limit != null && Number.isFinite(input.limit) && input.limit > 200) {
      warnings.push(`limit was clamped to 200 from ${input.limit}.`);
    }
    const versions = manifest.versions ?? [];

    const releases = versions
      .filter((entry) => entry.type === "release")
      .map((entry) => ({ id: entry.id, unobfuscated: isUnobfuscatedVersion(entry.id) }))
      .slice(0, limit);
    const snapshots = versions
      .filter((entry) => entry.type === "snapshot")
      .map((entry) => ({ id: entry.id, unobfuscated: isUnobfuscatedVersion(entry.id) }))
      .slice(0, limit);
    const cached = (await this.loadCacheIndex()).entries.map((entry) => entry.version);

    return {
      latest: {
        release: manifest.latest?.release,
        snapshot: manifest.latest?.snapshot
      },
      releases,
      snapshots: includeSnapshots ? snapshots : undefined,
      cached: Array.from(new Set(cached)).sort((a, b) => a.localeCompare(b)),
      totalAvailable: versions.length,
      ...(warnings.length ? { warnings } : {})
    };
  }

  async listVersionIds(input: ListVersionIdsInput = {}): Promise<string[]> {
    const manifest = await this.fetchManifest();
    const includeSnapshots = input.includeSnapshots ?? false;
    return (manifest.versions ?? [])
      .filter((entry) => entry.type === "release" || (includeSnapshots && entry.type === "snapshot"))
      .map((entry) => entry.id);
  }

  async resolveVersionJar(version: string): Promise<ResolvedVersionJar> {
    const normalizedVersion = version.trim();
    if (!normalizedVersion) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version must be non-empty."
      });
    }

    const existingLock = this.resolveLocks.get(normalizedVersion);
    if (existingLock) {
      return existingLock;
    }

    const resolvePromise = this.resolveVersionJarInternal(normalizedVersion);
    this.resolveLocks.set(normalizedVersion, resolvePromise);

    try {
      return await resolvePromise;
    } finally {
      this.resolveLocks.delete(normalizedVersion);
    }
  }

  async resolveVersionMappings(version: string): Promise<ResolvedVersionMappings> {
    const normalizedVersion = version.trim();
    if (!normalizedVersion) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version must be non-empty."
      });
    }

    const { versionEntry, details } = await this.resolveVersionEntry(normalizedVersion);
    const clientMappingsUrl = details.downloads?.client_mappings?.url;
    return {
      version: normalizedVersion,
      versionManifestUrl: this.manifestUrl,
      versionDetailUrl: versionEntry.url,
      clientMappingsUrl,
      serverMappingsUrl: details.downloads?.server_mappings?.url
    };
  }

  /**
   * Raw `libraries[].name` coordinates (e.g. "org.lwjgl:lwjgl-glfw:3.4.1")
   * for one version's per-version JSON, in manifest order. Entries missing a
   * non-empty string `name` are dropped here at the JSON boundary; further
   * validation (does the name actually parse as a library coordinate) is the
   * caller's job — see diffLibraries in version-diff-service.ts.
   */
  async getVersionLibraries(version: string): Promise<string[]> {
    const normalizedVersion = version.trim();
    if (!normalizedVersion) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version must be non-empty."
      });
    }

    const { versionEntry, details } = await this.resolveVersionEntry(normalizedVersion);
    const names = libraryNames(details);
    if (names === undefined) {
      // Kept in the cache, this document would answer every later call for an hour.
      this.versionDetailCache.delete(versionEntry.url);
      throw createError({
        code: ERROR_CODES.REPO_FETCH_FAILED,
        message: `Response from "${versionEntry.url}" has no library list.`,
        details: { url: versionEntry.url }
      });
    }
    return names;
  }

  /**
   * What {@link getVersionLibraries} can tell from the metadata in memory,
   * without a request: undefined when it is not loaded or has no library list,
   * and an empty list for a version that the loaded manifest does not contain.
   */
  knownVersionLibraries(version: string): string[] | undefined {
    const now = Date.now();
    if (!this.manifestCache || this.manifestCache.expiresAt <= now) return undefined;
    const versionEntry = this.manifestCache.value.versions?.find((entry) => entry.id === version.trim());
    if (!versionEntry) return [];
    const details = this.versionDetailCache.get(versionEntry.url);
    return details && details.expiresAt > now ? libraryNames(details.value) : undefined;
  }

  async resolveServerJar(version: string): Promise<ResolvedServerJar> {
    const normalizedVersion = version.trim();
    if (!normalizedVersion) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version must be non-empty."
      });
    }

    const { details } = await this.resolveVersionEntry(normalizedVersion);
    const serverJarUrl = details.downloads?.server?.url;
    if (!serverJarUrl) {
      throw createError({
        code: ERROR_CODES.VERSION_NOT_FOUND,
        message: `Minecraft version "${normalizedVersion}" does not expose a server download URL.`,
        details: listVersionsHintDetails(normalizedVersion)
      });
    }

    const jarPath = await this.downloadVerifiedJar({
      url: serverJarUrl,
      sha1: details.downloads?.server?.sha1,
      version: normalizedVersion,
      label: "server"
    });

    return {
      version: normalizedVersion,
      jarPath,
      source: "downloaded",
      serverJarUrl
    };
  }

  private async fetchManifest(): Promise<VersionManifest> {
    const now = Date.now();
    if (this.manifestCache && this.manifestCache.expiresAt > now) {
      return this.manifestCache.value;
    }

    const manifest = await this.fetchJson(this.manifestUrl);
    if (!isVersionManifest(manifest)) {
      throw createError({
        code: ERROR_CODES.REPO_FETCH_FAILED,
        message: "Minecraft version manifest response is invalid.",
        details: { manifestUrl: this.manifestUrl }
      });
    }

    this.manifestCache = {
      value: manifest,
      expiresAt: now + MANIFEST_CACHE_TTL_MS
    };
    return manifest;
  }

  private async resolveVersionJarInternal(normalizedVersion: string): Promise<ResolvedVersionJar> {
    const cachedIndex = await this.loadCacheIndex();
    const cachedEntry = cachedIndex.entries.find((entry) => entry.version === normalizedVersion);
    if (cachedEntry && hasCachedJar(cachedEntry.jarPath)) {
      return {
        version: normalizedVersion,
        jarPath: cachedEntry.jarPath,
        source: "downloaded",
        clientJarUrl: "cache:index"
      };
    }

    const { details } = await this.resolveVersionEntry(normalizedVersion);
    const clientJarUrl = details.downloads?.client?.url;
    if (!clientJarUrl) {
      throw createError({
        code: ERROR_CODES.VERSION_NOT_FOUND,
        message: `Minecraft version "${normalizedVersion}" does not expose a client download URL.`,
        details: listVersionsHintDetails(normalizedVersion)
      });
    }

    const jarPath = await this.downloadVerifiedJar({
      url: clientJarUrl,
      sha1: details.downloads?.client?.sha1,
      version: normalizedVersion,
      label: "client"
    });
    await this.recordCacheEntry({
      version: normalizedVersion,
      jarPath,
      downloadedAt: new Date().toISOString()
    });

    return {
      version: normalizedVersion,
      jarPath,
      source: "downloaded",
      clientJarUrl
    };
  }

  private async resolveVersionEntry(
    normalizedVersion: string
  ): Promise<{ versionEntry: VersionManifestEntry; details: VersionDetails }> {
    const manifest = await this.fetchManifest();
    const versionEntry = (manifest.versions ?? []).find((entry) => entry.id === normalizedVersion);
    if (!versionEntry) {
      throw createError({
        code: ERROR_CODES.VERSION_NOT_FOUND,
        message: `Minecraft version "${normalizedVersion}" was not found in version manifest.`,
        details: listVersionsHintDetails(normalizedVersion)
      });
    }

    const details = await this.fetchVersionDetails(versionEntry.url, normalizedVersion);
    return { versionEntry, details };
  }

  private async downloadVerifiedJar(opts: {
    url: string;
    sha1: string | undefined;
    version: string;
    label: "client" | "server";
  }): Promise<string> {
    const destinationPath = defaultDownloadPath(this.config.cacheDir, opts.url);
    if (hasCachedJar(destinationPath)) {
      return destinationPath;
    }

    const downloaded = await downloadToCache(opts.url, destinationPath, {
      retries: this.config.fetchRetries,
      timeoutMs: this.config.fetchTimeoutMs,
      timeoutSetting: "MCP_FETCH_TIMEOUT_MS",
      fetchFn: this.fetchFn,
      expectedSha1: opts.sha1 || undefined
    });

    if (downloaded.actualSha1 !== undefined) {
      throw createError({
        code: ERROR_CODES.REPO_FETCH_FAILED,
        message: `SHA-1 mismatch for downloaded ${opts.label === "server" ? "server jar" : "jar"} of version "${opts.version}".`,
        details: {
          version: opts.version,
          url: opts.url,
          expected: opts.sha1,
          actual: downloaded.actualSha1
        }
      });
    }
    if (!downloaded.ok || !downloaded.path) {
      throw createError({
        code: ERROR_CODES.REPO_FETCH_FAILED,
        message: `Failed to download Minecraft ${opts.label} jar for version "${opts.version}".`,
        details: {
          version: opts.version,
          url: opts.url,
          statusCode: downloaded.statusCode
        }
      });
    }

    return downloaded.path;
  }

  private async fetchVersionDetails(versionUrl: string, version: string): Promise<VersionDetails> {
    const now = Date.now();
    const cached = this.versionDetailCache.get(versionUrl);
    if (cached && cached.expiresAt > now) {
      this.versionDetailCache.delete(versionUrl);
      this.versionDetailCache.set(versionUrl, cached);
      return cached.value;
    }

    const detailRaw = await this.fetchJson(versionUrl);
    const details = ensureVersionDetail(detailRaw, version);
    this.versionDetailCache.set(versionUrl, {
      value: details,
      expiresAt: now + VERSION_DETAIL_CACHE_TTL_MS
    });
    this.trimVersionDetailCache();
    return details;
  }

  private async fetchJson(url: string): Promise<unknown> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.config.fetchTimeoutMs);

    try {
      const response = await this.fetchFn(url, { signal: timeout.signal });
      if (!response.ok) {
        // Nothing reads an error body here, and an unread one pins its socket
        // until GC reaches it. Released best-effort, exactly as `releaseBody`
        // in repo-downloader.ts: a body that refuses to be cancelled is not a
        // reason to lose the status the caller actually needs.
        void response.body?.cancel().catch(() => {
          // best-effort release
        });
        throw createError({
          code: ERROR_CODES.REPO_FETCH_FAILED,
          message: `Request failed for "${url}" with status ${response.status}.`,
          details: {
            url,
            statusCode: response.status
          }
        });
      }

      try {
        return await response.json();
      } catch {
        throw createError({
          code: ERROR_CODES.REPO_FETCH_FAILED,
          message: `Response from "${url}" is not valid JSON.`,
          details: { url }
        });
      }
    } catch (error) {
      // A typed status/JSON error is more precise than anything this catch could
      // build, timeout mapping included — never rewrite it.
      if (isAppError(error)) {
        throw error;
      }

      if (timeout.signal.aborted) {
        throw createError({
          code: ERROR_CODES.REPO_FETCH_FAILED,
          message: `Request timed out for "${url}" after ${this.config.fetchTimeoutMs}ms.`,
          details: {
            url,
            timeoutMs: this.config.fetchTimeoutMs
          }
        });
      }

      // Everything left is a transport failure: DNS, a refused connection, a TLS
      // handshake, all of which arrive as a bare `TypeError: fetch failed`. That
      // is the same answer the status and JSON arms give — the repository could
      // not be read — and letting it escape raw had the tool boundary classify it
      // ERR_INTERNAL, telling the caller this server is broken when the network
      // is. The underlying message is kept in `cause` so the actual fault is
      // still legible.
      const cause = error instanceof Error ? error.message : String(error);
      throw createError({
        code: ERROR_CODES.REPO_FETCH_FAILED,
        message: `Request failed for "${url}": ${cause}`,
        details: { url, cause }
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private cacheIndexPath(): string {
    return join(this.config.cacheDir, "versions", "index.json");
  }

  private async loadCacheIndex(): Promise<VersionCacheIndex> {
    const indexPath = this.cacheIndexPath();
    try {
      const raw = await readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw) as VersionCacheIndex;
      if (!Array.isArray(parsed.entries)) {
        return { entries: [] };
      }

      return {
        entries: parsed.entries.filter(
          (entry) =>
            typeof entry === "object" &&
            entry != null &&
            typeof entry.version === "string" &&
            typeof entry.jarPath === "string" &&
            typeof entry.downloadedAt === "string"
        ) as VersionCacheEntry[]
      };
    } catch {
      return { entries: [] };
    }
  }

  private recordCacheEntry(entry: VersionCacheEntry): Promise<void> {
    // Chain onto the previous write so reads and writes never interleave. The
    // caller still awaits its own write's result, but the shared chain swallows
    // failures so one rejected write cannot poison subsequent writes.
    const next = this.indexWriteChain.then(() => this.recordCacheEntryInternal(entry));
    this.indexWriteChain = next.catch(() => undefined);
    return next;
  }

  private async recordCacheEntryInternal(entry: VersionCacheEntry): Promise<void> {
    const indexPath = this.cacheIndexPath();
    const existing = await this.loadCacheIndex();
    const deduped = existing.entries.filter((candidate) => candidate.version !== entry.version);
    deduped.push(entry);
    deduped.sort((left, right) => right.downloadedAt.localeCompare(left.downloadedAt));

    await mkdir(dirname(indexPath), { recursive: true });
    await writeFile(
      indexPath,
      `${JSON.stringify(
        {
          entries: deduped
        },
        null,
        2
      )}\n`,
      "utf8"
    );
  }

  private trimVersionDetailCache(): void {
    const maxEntries = Math.max(1, this.config.maxVersionDetailCache ?? 256);
    const overflow = this.versionDetailCache.size - maxEntries;
    if (overflow <= 0) {
      return;
    }

    const keyIterator = this.versionDetailCache.keys();
    for (let index = 0; index < overflow; index += 1) {
      const oldest = keyIterator.next().value as string | undefined;
      if (!oldest) {
        return;
      }
      this.versionDetailCache.delete(oldest);
    }
  }
}

/**
 * MC 26.1+ uses new YY.N version format and ships unobfuscated source.
 * Legacy 1.x.y versions remain obfuscated.
 * Snapshots: "26w01a" (year >= 26) → unobfuscated, "24w01a" → obfuscated.
 *
 * Pre-release / rc / snapshot suffixes: Mojang's real version-manifest ids
 * use a hyphenated "-pre-N" / "-rc-N" / "-snapshot-N" form (e.g.
 * "26.2-pre-6", "26.2-rc-2", "26.3-snapshot-6"). The older no-hyphen
 * "-preN"/"-rcN" form is also accepted for backwards compatibility, but an
 * arbitrary or numberless suffix (e.g. "26.1-foo", "26.1-snapshot") is not.
 */
export function isUnobfuscatedVersion(version: string): boolean {
  if (!version) return false;

  // Snapshot format: YYwNNa (e.g. "26w01a")
  const snapshotMatch = version.match(/^(\d{2})w\d{2}[a-z]$/);
  if (snapshotMatch) {
    return Number(snapshotMatch[1]) >= 26;
  }

  // New format: YY.N or YY.N.P, optionally with a pre-release/rc/snapshot
  // suffix in either the legacy no-hyphen form (-preN, -rcN) or Mojang's
  // real hyphenated form (-pre-N, -rc-N, -snapshot-N).
  // Examples: "26.1", "27.3.1", "26.1-pre1", "26.1-rc1", "26.2-pre-6",
  // "26.2-rc-2", "26.3-snapshot-6"
  const newFormatMatch = version.match(
    /^(\d{2,})\.\d+(?:\.\d+)?(?:-(?:pre|rc)\d+|-(?:pre|rc|snapshot)-\d+)?$/
  );
  if (newFormatMatch) {
    return Number(newFormatMatch[1]) >= 26;
  }

  // Legacy 1.x.y → obfuscated; unknown → false (safe default)
  return false;
}
