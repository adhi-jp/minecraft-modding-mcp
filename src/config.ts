import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import type {
  ArtifactTargetKind,
  Config,
  MappingVariant
} from "./types.js";
import { log } from "./logger.js";
import { normalizePathForHost } from "./path-converter.js";

const DEFAULTS = {
  cacheDir: "~/.cache/minecraft-modding-mcp",
  sourceRepos: [
    "https://repo1.maven.org/maven2",
    "https://maven.fabricmc.net",
    "https://maven.minecraftforge.net",
    "https://maven.neoforged.net/releases"
  ],
  minecraftLibraryRepo: "https://libraries.minecraft.net",
  localM2Path: "~/.m2/repository",
  indexedSearchEnabled: true,
  mappingSourcePriority: "loom-first",
  maxContentBytes: 1_000_000,
  maxSearchHits: 200,
  maxArtifacts: 200,
  maxCacheBytes: 2_147_483_648,
  fetchTimeoutMs: 15000,
  fetchRetries: 2,
  searchScanPageSize: 250,
  searchScanMaxBytes: 67_108_864,
  maxMappingGraphCache: 16,
  maxSignatureCache: 2_000,
  maxVersionDetailCache: 256,
  maxNbtInputBytes: 4 * 1024 * 1024,
  maxNbtInflatedBytes: 16 * 1024 * 1024,
  maxNbtResponseBytes: 8 * 1024 * 1024,
  sqliteCacheKb: 8_000,
  sqliteMmapSize: 268_435_456,
  remapTimeoutMs: 600_000,
  remapMaxMemoryMb: 4096,
  decompileMaxMemoryMb: 4096
} as const;

const MAX_RETRIES_LOWER_BOUND = 0;
const MAX_RETRIES_UPPER_BOUND = 20;
const MAX_BYTES_LOWER_BOUND = 1;
const MAX_SEARCH_HITS_LOWER_BOUND = 1;
const MAX_SEARCH_HITS_UPPER_BOUND = 10_000;
const MAX_ARTIFACTS_LOWER_BOUND = 1;
const MAX_ARTIFACTS_UPPER_BOUND = 100_000;
const MAX_CACHE_BYTES_LOWER_BOUND = 1_024;
const TIMEOUT_LOWER_BOUND_MS = 500;
const SEARCH_SCAN_PAGE_SIZE_LOWER_BOUND = 1;
const SEARCH_SCAN_PAGE_SIZE_UPPER_BOUND = 10_000;
const SEARCH_SCAN_MAX_BYTES_LOWER_BOUND = 1_024;
const SEARCH_SCAN_MAX_BYTES_UPPER_BOUND = 4_294_967_296;
const CACHE_ENTRIES_LOWER_BOUND = 1;
const CACHE_ENTRIES_UPPER_BOUND = 100_000;

export function dependencyTargetsDisabled(): boolean {
  return process.env.DEPENDENCY_TARGET_OFF === "1";
}

function expandHome(pathValue: string): string {
  if (!pathValue.startsWith("~")) {
    return pathValue;
  }

  const withoutTilde = pathValue.startsWith("~/") ? pathValue.slice(2) : pathValue.slice(1);
  return resolve(homedir(), withoutTilde);
}

function normalizeOptionalPathEnvValue(pathValue: string | undefined): string | undefined {
  if (!pathValue) {
    return undefined;
  }

  const trimmed = pathValue.trim();
  if (!trimmed) {
    return undefined;
  }

  const normalized = trimmed.toLowerCase();
  return normalized === "undefined" || normalized === "null" ? undefined : trimmed;
}

function normalizePath(pathValue: string, field: string): string {
  const expanded = expandHome(pathValue.trim());
  const normalizedForHost = normalizePathForHost(expanded, undefined, field);
  if (isAbsolute(normalizedForHost)) {
    return normalizedForHost;
  }
  return resolve(process.cwd(), normalizedForHost);
}

function parseNumber(
  envValue: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!envValue) {
    return fallback;
  }

  const parsed = Number.parseInt(envValue, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }

  return parsed;
}

/** The valid entries of the caller's list; empty when there is none and the defaults apply. */
function parseRepos(envValue: string | undefined): string[] {
  const validated: string[] = [];
  (envValue ?? "").split(",").forEach((value, index) => {
    const entry = value.trim();
    if (!entry) {
      return;
    }
    const parsed = parseRepoUrl(entry);
    if ("url" in parsed) {
      validated.push(parsed.url);
      return;
    }
    // Names the entry's position and the reason only: the entry itself can carry a token.
    log("warn", "config.source_repos.entry_dropped", {
      position: index + 1,
      reason: parsed.reason
    });
  });

  return validated;
}

function parseBoolean(envValue: string | undefined, fallback: boolean): boolean {
  if (!envValue) {
    return fallback;
  }

  const normalized = envValue.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
    return false;
  }

  return fallback;
}

function parseRepoUrl(raw: string): { url: string } | { reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { reason: "is not an http(s) URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { reason: "is not an http(s) URL" };
  }
  if (parsed.username || parsed.password) {
    return { reason: "carries credentials" };
  }
  // `search` and `hash` are empty for a bare `?` or `#`, but the artifact path would still land after it.
  if (raw.includes("?")) {
    return { reason: "has a query string" };
  }
  if (raw.includes("#")) {
    return { reason: "has a fragment" };
  }
  return { url: raw };
}

function parseMappingSourcePriority(
  envValue: string | undefined
): Config["mappingSourcePriority"] {
  const normalized = envValue?.trim().toLowerCase();
  if (normalized === "maven-first") {
    return "maven-first";
  }
  if (normalized === "loom-first") {
    return "loom-first";
  }
  return DEFAULTS.mappingSourcePriority;
}

function parseOptionalJarPath(envValue: string | undefined, field: string): string | undefined {
  const trimmed = normalizeOptionalPathEnvValue(envValue);
  return trimmed ? normalizePath(trimmed, field) : undefined;
}

function parseRequiredPath(envValue: string | undefined, fallback: string, field: string): string {
  return normalizePath(normalizeOptionalPathEnvValue(envValue) ?? fallback, field);
}

function parseVineflowerPath(envValue: string | undefined): string | undefined {
  return parseOptionalJarPath(envValue, "MCP_VINEFLOWER_JAR_PATH");
}

function buildArtifactsDirectory(cacheDir: string): string {
  const input = `${cacheDir}/source-cache.db`;
  return normalizePath(input, "MCP_SQLITE_PATH");
}

/** The service configuration plus the server's own tool-surface switch. */
export type ServerConfig = Config & {
  /**
   * Registers the deprecated aliases of the 8.x tools only when
   * `MCP_DEPRECATED_TOOLS=on`; otherwise they are unlisted and uncallable,
   * because a client that lists tools by name alone cannot show which ones
   * are deprecated.
   */
  deprecatedToolsEnabled: boolean;
};

/** Custom repository settings opt out even if they name a public repository. */
export function usesDefaultSourceRepos(config: Config): boolean {
  return config.minecraftLibraryRepo === DEFAULTS.minecraftLibraryRepo &&
    config.sourceRepos.length === DEFAULTS.sourceRepos.length &&
    config.sourceRepos.every((repo, index) => repo === DEFAULTS.sourceRepos[index]);
}

export function loadConfig(): ServerConfig {
  const cacheDir = parseRequiredPath(process.env.MCP_CACHE_DIR, DEFAULTS.cacheDir, "MCP_CACHE_DIR");
  const localM2Path = parseRequiredPath(process.env.MCP_LOCAL_M2, DEFAULTS.localM2Path, "MCP_LOCAL_M2");

  const customRepos = parseRepos(process.env.MCP_SOURCE_REPOS);

  return {
    cacheDir,
    sqlitePath: parseRequiredPath(
      process.env.MCP_SQLITE_PATH,
      buildArtifactsDirectory(cacheDir),
      "MCP_SQLITE_PATH"
    ),
    ...(customRepos.length > 0
      ? { sourceRepos: customRepos }
      : { sourceRepos: [...DEFAULTS.sourceRepos], minecraftLibraryRepo: DEFAULTS.minecraftLibraryRepo }),
    localM2Path,
    vineflowerJarPath: parseVineflowerPath(process.env.MCP_VINEFLOWER_JAR_PATH),
    indexedSearchEnabled: parseBoolean(
      process.env.MCP_ENABLE_INDEXED_SEARCH,
      DEFAULTS.indexedSearchEnabled
    ),
    mappingSourcePriority: parseMappingSourcePriority(process.env.MCP_MAPPING_SOURCE_PRIORITY),
    maxContentBytes: parseNumber(
      process.env.MCP_MAX_CONTENT_BYTES,
      DEFAULTS.maxContentBytes,
      MAX_BYTES_LOWER_BOUND,
      Number.MAX_SAFE_INTEGER
    ),
    maxSearchHits: parseNumber(
      process.env.MCP_MAX_SEARCH_HITS,
      DEFAULTS.maxSearchHits,
      MAX_SEARCH_HITS_LOWER_BOUND,
      MAX_SEARCH_HITS_UPPER_BOUND
    ),
    maxArtifacts: parseNumber(
      process.env.MCP_MAX_ARTIFACTS,
      DEFAULTS.maxArtifacts,
      MAX_ARTIFACTS_LOWER_BOUND,
      MAX_ARTIFACTS_UPPER_BOUND
    ),
    maxCacheBytes: parseNumber(
      process.env.MCP_MAX_CACHE_BYTES,
      DEFAULTS.maxCacheBytes,
      MAX_CACHE_BYTES_LOWER_BOUND,
      Number.MAX_SAFE_INTEGER
    ),
    fetchTimeoutMs: parseNumber(
      process.env.MCP_FETCH_TIMEOUT_MS,
      DEFAULTS.fetchTimeoutMs,
      TIMEOUT_LOWER_BOUND_MS,
      Number.MAX_SAFE_INTEGER
    ),
    fetchRetries: parseNumber(
      process.env.MCP_FETCH_RETRIES,
      DEFAULTS.fetchRetries,
      MAX_RETRIES_LOWER_BOUND,
      MAX_RETRIES_UPPER_BOUND
    ),
    searchScanPageSize: parseNumber(
      process.env.MCP_SEARCH_SCAN_PAGE_SIZE,
      DEFAULTS.searchScanPageSize,
      SEARCH_SCAN_PAGE_SIZE_LOWER_BOUND,
      SEARCH_SCAN_PAGE_SIZE_UPPER_BOUND
    ),
    searchScanMaxBytes: parseNumber(
      process.env.MCP_SEARCH_SCAN_MAX_BYTES,
      DEFAULTS.searchScanMaxBytes,
      SEARCH_SCAN_MAX_BYTES_LOWER_BOUND,
      SEARCH_SCAN_MAX_BYTES_UPPER_BOUND
    ),
    maxMappingGraphCache: parseNumber(
      process.env.MCP_CACHE_GRAPH_MAX,
      DEFAULTS.maxMappingGraphCache,
      CACHE_ENTRIES_LOWER_BOUND,
      CACHE_ENTRIES_UPPER_BOUND
    ),
    maxSignatureCache: parseNumber(
      process.env.MCP_CACHE_SIGNATURE_MAX,
      DEFAULTS.maxSignatureCache,
      CACHE_ENTRIES_LOWER_BOUND,
      CACHE_ENTRIES_UPPER_BOUND
    ),
    maxVersionDetailCache: parseNumber(
      process.env.MCP_CACHE_VERSION_DETAIL_MAX,
      DEFAULTS.maxVersionDetailCache,
      CACHE_ENTRIES_LOWER_BOUND,
      CACHE_ENTRIES_UPPER_BOUND
    ),
    maxNbtInputBytes: parseNumber(
      process.env.MCP_MAX_NBT_INPUT_BYTES,
      DEFAULTS.maxNbtInputBytes,
      MAX_BYTES_LOWER_BOUND,
      Number.MAX_SAFE_INTEGER
    ),
    maxNbtInflatedBytes: parseNumber(
      process.env.MCP_MAX_NBT_INFLATED_BYTES,
      DEFAULTS.maxNbtInflatedBytes,
      MAX_BYTES_LOWER_BOUND,
      Number.MAX_SAFE_INTEGER
    ),
    maxNbtResponseBytes: parseNumber(
      process.env.MCP_MAX_NBT_RESPONSE_BYTES,
      DEFAULTS.maxNbtResponseBytes,
      MAX_BYTES_LOWER_BOUND,
      Number.MAX_SAFE_INTEGER
    ),
    sqliteCacheKb: parseNumber(
      process.env.MCP_SQLITE_CACHE_KB,
      DEFAULTS.sqliteCacheKb,
      1,
      Number.MAX_SAFE_INTEGER
    ),
    sqliteMmapSize: parseNumber(
      process.env.MCP_SQLITE_MMAP_SIZE,
      DEFAULTS.sqliteMmapSize,
      0,
      Number.MAX_SAFE_INTEGER
    ),
    tinyRemapperJarPath: parseOptionalJarPath(
      process.env.MCP_TINY_REMAPPER_JAR_PATH,
      "MCP_TINY_REMAPPER_JAR_PATH"
    ),
    remapTimeoutMs: parseNumber(
      process.env.MCP_REMAP_TIMEOUT_MS,
      DEFAULTS.remapTimeoutMs,
      TIMEOUT_LOWER_BOUND_MS,
      Number.MAX_SAFE_INTEGER
    ),
    remapMaxMemoryMb: parseNumber(
      process.env.MCP_REMAP_MAX_MEMORY_MB,
      DEFAULTS.remapMaxMemoryMb,
      64,
      Number.MAX_SAFE_INTEGER
    ),
    decompileMaxMemoryMb: parseNumber(
      process.env.MCP_DECOMPILE_MAX_MEMORY_MB,
      DEFAULTS.decompileMaxMemoryMb,
      64,
      Number.MAX_SAFE_INTEGER
    ),
    deprecatedToolsEnabled: parseBoolean(process.env.MCP_DEPRECATED_TOOLS, false)
  };
}

export function stableArtifactId(parts: string[]): string {
  const normalizer = parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join("|");
  return createHash("sha256").update(normalizer).digest("hex");
}

interface ArtifactAliasInput {
  artifactId: string;
  kind: ArtifactTargetKind;
  value: string;
  // mappingVariant is the only request-derived field that appears in the
  // alias — and only because it is also baked into `artifactId` itself, so
  // the same artifactId always reproduces the same alias. `mapping` and
  // `scope` are intentionally NOT part of this contract: see the canonical-
  // alias rationale on `buildArtifactAlias`.
  mappingVariant?: MappingVariant;
  resolvedVersion?: string;
  coordinate?: string;
}

// 12 hex chars (48 bits) of artifactId entropy keeps alias collisions astronomically
// unlikely while staying short enough to copy/paste. A shorter prefix would let two
// distinct artifacts whose readable tokens (kind, version, mapping, scope, variant)
// happen to match share an alias and trip the schema-v4 UNIQUE constraint.
const ARTIFACT_ALIAS_HASH_LEN = 12;

function slugifyAliasPart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function aliasJarBase(jarPath: string): string {
  const base = basename(jarPath);
  return base.toLowerCase().endsWith(".jar") ? base.slice(0, -4) : base;
}

// Generates a deterministic, human-readable alias canonical to the artifact row.
// The alias is 1:1 with `artifactId`: only dimensions baked into `artifactId`
// itself (kind, value/version/coordinate, mappingVariant) appear in the alias,
// plus a 12-hex-char (48-bit) suffix taken from `artifactId`. Request-level
// dimensions like `mapping` and `scope` are intentionally excluded — including
// them would make resolveArtifact rotate the alias for the same row whenever
// a caller passed a different mapping/scope, breaking aliases already returned
// to earlier callers. Two distinct artifactIds whose readable tokens collide and
// whose first 48 hash bits also collide would trip the schema-v4 alias UNIQUE
// constraint at upsert time — a hard error, not silent drift.
// Currently display-only; a later change stores it for lookup.
export function buildArtifactAlias(input: ArtifactAliasInput): string {
  const tokens: string[] = [];
  if (input.kind === "version") {
    tokens.push("mc", input.resolvedVersion ?? input.value);
  } else if (input.kind === "coordinate") {
    tokens.push("coord", input.coordinate ?? input.value);
  } else {
    tokens.push("jar", aliasJarBase(input.value));
  }
  // mappingVariant is canonical — `composeArtifactId` in `src/artifact-identity.ts`
  // bakes "mojang-remapped" into the artifactId, so the same artifactId always
  // produces the same alias regardless of how many times resolveArtifact is
  // called. The token here is purely a human-readable hint; the 12-char hash
  // suffix would already separate remapped artifacts from pass-through ones.
  if (input.mappingVariant === "mojang-remapped") {
    tokens.push("remapped");
  }
  tokens.push(input.artifactId.slice(0, ARTIFACT_ALIAS_HASH_LEN));
  return tokens
    .map(slugifyAliasPart)
    .filter(Boolean)
    .join("-");
}

export { DEFAULTS };
