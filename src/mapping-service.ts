import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { getHeapStatistics } from "node:v8";

import { buildSuggestedCall } from "./build-suggested-call.js";
import { forgetWithinCall, shareWithinCall } from "./call-scope.js";
import { assertVersionPathSegment } from "./path-resolver.js";
import { createError, ERROR_CODES, isAppError } from "./errors.js";
import { buildPageContextKey, encodeOffsetCursor, resolveCursorOffset } from "./page-cursor.js";
import { resolveGradleUserHomePath } from "./gradle-paths.js";
import { defaultDownloadPath, downloadToCache } from "./repo-downloader.js";
import { collectMatchedJarEntriesAsUtf8 } from "./source-jar-reader.js";
import type { GetSignatureOutput, SignatureMember } from "./minecraft-explorer-service.js";
import type { Config, MappingSourcePriority, SourceMapping } from "./types.js";
import { VersionService, isUnobfuscatedVersion } from "./version-service.js";
import type {
  DirectionIndex,
  ExactRecordIndex,
  MappingLookupSource,
  MappingSymbolRecord,
  PairKey,
  PairRecord
} from "./mapping/internal-types.js";
import {
  addLookupEntries,
  buildSymbolKey,
  createClassSymbolRecord,
  createFieldSymbolRecord,
  createMethodSymbolRecord,
  mergeDirectionIndexes,
  normalizeMappedSymbolOutput
} from "./mapping/parsers/symbol-records.js";
import {
  buildAdjacency,
  buildTargetRecordIndex,
  pairKey
} from "./mapping/parsers/normalize.js";
import type {
  CandidateAccumulator,
  GraphLoadMode,
  LoadedGraph
} from "./mapping/internal-types.js";
import {
  MATCH_RANK,
  MAX_CANDIDATES
} from "./mapping/internal-types.js";
import {
  applyDisambiguationHints,
  clampRowLimit,
  collectExactRecordIndex,
  collectTargetRecords,
  effectiveLoomSearchProjectPath,
  graphModeForMappings,
  inferAmbiguityReasons,
  invalidInputError,
  isExactAtEveryHop,
  isValidMethodDescriptor,
  limitResolutionCandidates,
  lookupCandidates,
  lookupExactClassBySimpleName,
  lookupExactClassBySymbol,
  lookupExactMembers,
  lookupExactMembersByOwner,
  mappingPriorityFromInput,
  mappingSourceOrder,
  namespacePath,
  normalizeIncludedKinds,
  normalizeQuerySymbol,
  pathToTransformChain,
  pathUsesSource,
  projectLookupCandidateDescriptor,
  toLookupCandidate,
  toResolutionCandidate
} from "./mapping/lookup.js";
import { loadMojangPairs } from "./mapping/loaders/mojang.js";
import { completeUnnamedYarn, isUnnamedYarnMember, unnamedMemberTargets } from "./mapping/unnamed-members.js";
import { loadTinyPairsFromLoom } from "./mapping/loaders/tiny-loom.js";
import { fetchYarnCoordinates, loadTinyPairsFromMaven, parseTinyFromJar } from "./mapping/loaders/tiny-maven.js";
import type {
  MappingLoaderDeps,
  MappingLoaderResult,
  VersionMappingsResolver
} from "./mapping/loaders/types.js";
import type {
  ClassApiMatrixEntry,
  ClassApiMatrixInput,
  ClassApiMatrixKind,
  ClassApiMatrixOutput,
  ClassApiMatrixRow,
  DescriptorProjection,
  EnsureMappingAvailableInput,
  EnsureMappingAvailableOutput,
  FindMappingInput,
  FindMappingOutput,
  MappingLookupCandidate,
  MappingLookupProvenance,
  ResolveMethodMappingExactInput,
  ResolveMethodMappingExactOutput,
  SymbolExistenceInput,
  SymbolExistenceOutput,
  SymbolReference,
  SymbolResolutionStatus
} from "./mapping/types.js";

export type {
  ClassApiMatrixEntry,
  ClassApiMatrixInput,
  ClassApiMatrixKind,
  ClassApiMatrixOutput,
  ClassApiMatrixRow,
  EnsureMappingAvailableInput,
  EnsureMappingAvailableOutput,
  FindMappingInput,
  FindMappingOutput,
  MappingLookupCandidate,
  MappingLookupProvenance,
  MappingMatchKind,
  ResolveMethodMappingExactInput,
  ResolveMethodMappingExactOutput,
  SymbolExistenceInput,
  SymbolExistenceOutput,
  SymbolQueryInput,
  SymbolQueryKind,
  SymbolReference,
  SymbolResolutionOutput,
  SymbolResolutionStatus
} from "./mapping/types.js";

const SUPPORTED_MAPPINGS: ReadonlySet<SourceMapping> = new Set([
  "obfuscated",
  "mojang",
  "intermediary",
  "yarn"
]);

/**
 * Cap on the declaring classes named in the owner-strict not_found warning. A real
 * mapping can hold dozens of same-signature methods, and the warning is guidance, not
 * an inventory.
 */
const MAX_REPORTED_DECLARING_OWNERS = 5;

/**
 * Retained heap per mapping record of a built graph, counted over the records
 * of every namespace pair. Keep the pre-compaction allowance for graphs
 * with many aliases, ambiguous keys or extra indexes built during lookups.
 * With shared single-target tuples the 1.21.11 Mojang-only graph retains
 * about 920 bytes per record on Node 24, and parsed Yarn build 6 about 1410.
 */
const GRAPH_BYTES_PER_MAPPING_RECORD = 1400;

/**
 * Share of the V8 heap limit that cached mapping graphs may fill by estimate.
 * The rest leaves room for the server's other caches and for one graph build
 * in flight, whose peak exceeds the graph it leaves behind.
 */
const GRAPH_CACHE_HEAP_SHARE = 1 / 3;

type ReadHierarchy = (runtimeOwner: string) => Promise<GetSignatureOutput>;

type MemberHierarchy = {
  runtimeOwner: string;
  toRuntime: SourceMapping[];
  fromRuntime: SourceMapping[];
  members: SignatureMember[];
  warnings: string[];
};

type CachedGraph = {
  graph: LoadedGraph;
  /** Retained heap estimated whenever the graph gains pairs. */
  estimatedBytes: number;
};

export type MappingServiceOptions = {
  /** Test seam: replaces the V8 heap limit the graph-cache budget derives from. */
  heapSizeLimitBytes?: number;
};

function estimateGraphRetainedBytes(graph: LoadedGraph): number {
  let records = 0;
  for (const pair of graph.pairs.values()) {
    records += pair.index.records.size;
  }
  return records * GRAPH_BYTES_PER_MAPPING_RECORD;
}


/* parsers extracted to src/mapping/parsers/{symbol-records,normalize,proguard,tiny}.ts */


/** Tiny files leave out most classes and members that Minecraft ships without obfuscation. */
function completeTinyPairs(graph: LoadedGraph): void {
  const obfuscated = graph.pairs.get("mojang->obfuscated")?.index;
  const client = graph.pairs.get("obfuscated->mojang");
  if (!obfuscated || client?.source !== "mojang-client-mappings") return;
  const mojang = client.index;

  const sameName = (left: MappingSymbolRecord, right: MappingSymbolRecord) =>
    left.owner === right.owner && left.name === right.name;
  // A field and a method can share a key, so compare the kind as well.
  const targets = (index: DirectionIndex, key: string, kind: MappingSymbolRecord["kind"]) =>
    [...(index.exact.get(key) ?? [])].map((target) => index.records.get(target)!).filter((target) => target.kind === kind);

  // A member keeps its obfuscated descriptor, which can mention classes that are renamed.
  const unchanged = new Map<string, MappingSymbolRecord[]>();
  for (const record of obfuscated.records.values()) {
    if (!targets(mojang, record.symbol, record.kind).some((named) => sameName(named, record))) continue;
    const key = `${record.kind} ${record.owner}.${record.name}`;
    const group = unchanged.get(key);
    if (group) group.push(record);
    else unchanged.set(key, [record]);
  }

  const rows = (index: DirectionIndex, { kind, owner, name }: MappingSymbolRecord) =>
    targets(index, owner ? `${owner}.${name}` : name, kind);
  // Intermediary and Yarn each rename a few of these classes and members.
  const namespacesKeeping = (record: MappingSymbolRecord) => {
    const keeping: SourceMapping[] = ["obfuscated", "mojang"];
    for (const next of ["intermediary", "yarn"] as const) {
      const renamed = keeping.some((known) => {
        const index = graph.pairs.get(pairKey(known, next))?.index;
        return index && rows(index, record).some((target) => !sameName(target, record));
      });
      if (!renamed) keeping.push(next);
    }
    return keeping;
  };
  for (const records of unchanged.values()) {
    const first = records[0]!;
    const ofOwner = first.owner ? namespacesKeeping(createClassSymbolRecord(first.owner)) : undefined;
    const keeping = namespacesKeeping(first).filter((namespace) => !ofOwner || ofOwner.includes(namespace));
    for (const from of keeping) for (const to of keeping) {
      const pair = graph.pairs.get(pairKey(from, to));
      if (!pair || pair.source === "mojang-client-mappings" || rows(pair.index, first).length) continue;
      for (const record of records) addLookupEntries(pair.index, record, record);
    }
  }
}

function refreshGraph(graph: LoadedGraph): void {
  completeUnnamedYarn(graph);
  graph.adjacency = buildAdjacency(graph.pairs);
  graph.recordsByTarget = buildTargetRecordIndex(graph.pairs);
  graph.pathCache.clear();
  graph.exactRecordIndex.clear();
  graph.classProjectionCache.clear();
}

function suppliesYarn(pairs: Map<PairKey, DirectionIndex>): boolean {
  return [...pairs.keys()].some(key => key.endsWith("->yarn"));
}

function tinyFallbackWarning(version: string, source: "maven" | "loom-cache"): string {
  const label = source === "maven" ? "Maven" : "Loom cache";
  return `Used ${label} tiny mappings for "${version}" after an earlier source lookup returned no data.`;
}

function missingYarnWarning(graph: LoadedGraph): string | undefined {
  if (graph.recordsByTarget.has("yarn")) return undefined;
  if (graph.mojangNamed) {
    return `The local Loom cache for Minecraft ${graph.version} holds Mojang names. Yarn could not be loaded.`;
  }
  if (graph.recordsByTarget.has("intermediary")) return `Yarn could not be loaded for Minecraft ${graph.version}.`;
  return undefined;
}

function missingPathWarning(graph: LoadedGraph, source: SourceMapping, target: SourceMapping): string {
  const warning = source === "yarn" || target === "yarn" ? missingYarnWarning(graph) : undefined;
  return warning ?? `No mapping path is available for ${source} -> ${target} on version "${graph.version}".`;
}

function lookupWarnings(graph: LoadedGraph, source: SourceMapping, target?: SourceMapping): string[] {
  const warnings = [...graph.warnings];
  if (source === "yarn" || target === "yarn") {
    if (graph.yarnWarnings) warnings.push(...graph.yarnWarnings);
    const missing = missingYarnWarning(graph);
    if (missing) warnings.push(missing);
  }
  return warnings;
}

function requestedNamespacePath(graph: LoadedGraph, source: SourceMapping, target: SourceMapping) {
  if (graph.mojangFailure && (source === "mojang" || target === "mojang")) throw graph.mojangFailure;
  return namespacePath(graph, source, target);
}

/** Projection can give two differently stored descriptors the same target symbol.
 * Path candidates are already ordered by confidence, so keep the first one. */
function distinctTargetCandidates(candidates: MappingLookupCandidate[]): MappingLookupCandidate[] {
  const seen = new Set<string>();
  return candidates.filter(({ symbol }) => {
    if (seen.has(symbol)) return false;
    seen.add(symbol);
    return true;
  });
}

function sharesMethodMapping(member: SignatureMember, other: SignatureMember): boolean {
  // A private or static method has its own mapping even if an ancestor has the same signature.
  return member === other || (member.name === other.name && member.jvmDescriptor === other.jvmDescriptor &&
    ((member.accessFlags | other.accessFlags) & (0x0002 | 0x0008)) === 0);
}

export class MappingService {
  private readonly config: Config;
  private readonly versionService: VersionMappingsResolver;
  private readonly fetchFn: typeof fetch;
  // Least recently used first. Bounded by entry count and by the summed size
  // estimates against graphCacheBudgetBytes.
  private readonly graphCache = new Map<string, CachedGraph>();
  private readonly graphCacheBudgetBytes: number;
  private readonly buildLocks = new Map<string, Promise<LoadedGraph>>();
  // One cold graph build runs at a time across keys: a build holds every
  // mapping file of its version in memory while it parses. Each new build
  // waits for the one queued before it to settle.
  private graphBuildTurn: Promise<void> = Promise.resolve();
  private readonly resolutionCache = new Map<string, { result: FindMappingOutput; cachedAt: number }>();
  private static readonly RESOLUTION_CACHE_MAX = 512;
  private static readonly RESOLUTION_CACHE_TTL_MS = 5 * 60 * 1000;
  private resolutionCacheHits = 0;
  private resolutionCacheMisses = 0;
  private classProjectionComputes = 0;
  private apiMatrixRowMaps = 0;

  get resolutionCacheStats() {
    return {
      hits: this.resolutionCacheHits,
      misses: this.resolutionCacheMisses,
      size: this.resolutionCache.size
    };
  }

  /** Test seam: counts genuine class-projection computes (cache misses). */
  get classProjectionStats() {
    return { computes: this.classProjectionComputes };
  }

  /** Test seam: counts genuine per-row cross-namespace path walks in getClassApiMatrix. */
  get apiMatrixStats() {
    return { rowMaps: this.apiMatrixRowMaps };
  }

  constructor(
    config: Config,
    versionService: VersionMappingsResolver = new VersionService(config),
    fetchFn: typeof fetch = globalThis.fetch,
    options: MappingServiceOptions = {}
  ) {
    this.config = config;
    this.versionService = versionService;
    this.fetchFn = fetchFn;
    const heapSizeLimit = options.heapSizeLimitBytes ?? getHeapStatistics().heap_size_limit;
    this.graphCacheBudgetBytes = Math.floor(heapSizeLimit * GRAPH_CACHE_HEAP_SHARE);
  }

  async findMapping(input: FindMappingInput, readHierarchy?: ReadHierarchy): Promise<FindMappingOutput> {
    const version = input.version.trim();
    if (!version) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version must be non-empty.",
        details: {
          version: input.version
        }
      });
    }

    // Normalize the effective signatureMode exactly once so every downstream path — query
    // symbol normalization, the strict-overload filter, the cache key, and warning text —
    // sees the same value. The public tool schema defaults to "name-only", so an omitted
    // signatureMode reaching the service (e.g. internal callers, MCP resource handlers, the
    // resolution cache) must default to "name-only" too, otherwise the service contradicts
    // the advertised default and silently reverts to the old descriptor-required path.
    // Callers that genuinely need strict descriptor matching pass `signatureMode: "exact"`
    // explicitly.
    const effectiveSignatureMode: "exact" | "name-only" = input.signatureMode ?? "name-only";

    const { record: queryRecord, querySymbol } = normalizeQuerySymbol(input, effectiveSignatureMode, {
      allowShortClassName:
        input.kind === "class" && (input.sourceMapping === "obfuscated" || input.nameMode === "auto"),
      hintNameOnlyOnDescriptorError: true
    });

    // The same query can have a different answer without a jar, or after a failed read.
    const cacheKey = !readHierarchy || queryRecord.kind === "class"
      ? this.buildResolutionCacheKey(version, input, querySymbol, effectiveSignatureMode)
      : undefined;
    const cached = cacheKey && this.resolutionCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < MappingService.RESOLUTION_CACHE_TTL_MS) {
      this.resolutionCacheHits += 1;
      return cached.result;
    }
    this.resolutionCacheMisses += 1;

    const sourceMapping = input.sourceMapping;
    const targetMapping = input.targetMapping;
    if (!SUPPORTED_MAPPINGS.has(sourceMapping) || !SUPPORTED_MAPPINGS.has(targetMapping)) {
      throw createError({
        code: ERROR_CODES.MAPPING_UNAVAILABLE,
        message: "Unsupported mapping pair for lookup.",
        details: {
          version,
          sourceMapping,
          targetMapping
        }
      });
    }
    const priority = mappingPriorityFromInput(this.config.mappingSourcePriority, input.sourcePriority);
    const mappingContext: FindMappingOutput["mappingContext"] = {
      version,
      sourceMapping,
      targetMapping,
      sourcePriorityApplied: priority
    };

    if (sourceMapping === targetMapping) {
      const identity = toResolutionCandidate({
        ...toLookupCandidate(queryRecord),
        matchKind: "exact",
        confidence: 1
      });
      const limited = limitResolutionCandidates([identity], input.maxCandidates);
      return {
        querySymbol,
        mappingContext,
        resolved: true,
        status: "resolved",
        resolvedSymbol: querySymbol,
        candidates: limited.candidates,
        candidateCount: limited.candidateCount,
        candidatesTruncated: limited.candidatesTruncated,
        warnings: []
      };
    }

    const graph = await this.loadGraph(
      version,
      priority,
      graphModeForMappings(sourceMapping, targetMapping),
      input.projectPath,
      input.gradleUserHome
    );
    if (graph.unobfuscatedRuntime) {
      mappingContext.unobfuscatedRuntime = true;
    }
    const path = requestedNamespacePath(graph, sourceMapping, targetMapping);
    if (!path) {
      return {
        querySymbol,
        mappingContext,
        resolved: false,
        status: "mapping_unavailable",
        candidates: [],
        candidateCount: 0,
        warnings: [
          // A truncated Loom index (or a source that yielded nothing) is often WHY the
          // path is missing, so the loader's own warnings lead the no-path sentence
          // instead of being replaced by it.
          ...graph.warnings,
          missingPathWarning(graph, sourceMapping, targetMapping)
        ]
      };
    }

    const warnings = lookupWarnings(graph, sourceMapping, targetMapping);
    const { matches, open } = this.qualifiedCandidates(graph, path, queryRecord, Boolean(readHierarchy));
    let rawCandidates = matches;
    const inherited = readHierarchy && queryRecord.kind !== "class" && (open || !matches.length)
      ? await this.mapHierarchyMembers(graph, path, queryRecord, readHierarchy, warnings)
      : undefined;
    if (inherited) rawCandidates = distinctTargetCandidates([...matches, ...inherited]);
    // One mapped overload is no unique answer while others are open and no jar was read.
    if (!rawCandidates.length || (open && !inherited)) {
      rawCandidates = this.looseCandidates(graph, path, queryRecord, inherited !== undefined);
    }
    const disambiguatedCandidates = applyDisambiguationHints(rawCandidates, input.disambiguation, warnings);
    if (rawCandidates.length > disambiguatedCandidates.length) {
      warnings.push(
        `Disambiguation hints narrowed candidates from ${rawCandidates.length} to ${disambiguatedCandidates.length}.`
      );
    }
    const candidates = disambiguatedCandidates.map(toResolutionCandidate);
    const limitedCandidates = limitResolutionCandidates(candidates, input.maxCandidates);
    if (
      queryRecord.kind === "method" &&
      queryRecord.descriptor &&
      pathUsesSource(graph.pairs, path, "mojang-client-mappings") &&
      candidates.length !== 1
    ) {
      warnings.push(
        "Method descriptor could not be preserved through mojang-client-mappings and may have used name-based fallback."
      );
    }
    if (candidates.length === 0) {
      warnings.push("No mapping candidate matched the input symbol.");
    } else if (candidates.length > 1) {
      warnings.push(
        `Ambiguous mapping: ${candidates.length} candidates matched. Provide a stricter symbol input or disambiguation hints.`
      );
      if (queryRecord.kind === "method") {
        // find-mapping defaults to signatureMode="name-only", which discards any supplied
        // descriptor. Telling the caller to "add descriptor" would be ineffective unless they
        // also switch mode, so we point to the exact alternatives instead.
        warnings.push(
          "Retry with signatureMode=\"exact\" plus a JVM descriptor, or pass disambiguation.descriptorHint, or raise maxCandidates up to 200 to inspect the full candidate list."
        );
      } else {
        warnings.push(
          "Raise maxCandidates up to 200 to inspect the full candidate list, or use disambiguation.ownerHint to narrow the search."
        );
      }
    }

    const status: SymbolResolutionStatus =
      candidates.length === 0 ? "not_found" : candidates.length === 1 ? "resolved" : "ambiguous";

    const ambiguityReasons =
      candidates.length > 1
        ? inferAmbiguityReasons(candidates, pathUsesSource(graph.pairs, path, "mojang-client-mappings"))
        : undefined;

    const output: FindMappingOutput = {
      querySymbol,
      mappingContext,
      resolved: status === "resolved",
      status,
      resolvedSymbol: status === "resolved" ? candidates[0] : undefined,
      candidates: limitedCandidates.candidates,
      candidateCount: limitedCandidates.candidateCount,
      candidatesTruncated: limitedCandidates.candidatesTruncated,
      warnings,
      provenance: this.provenanceForPath(graph, path),
      ambiguityReasons
    };
    if (cacheKey) {
      this.resolutionCache.set(cacheKey, { result: output, cachedAt: Date.now() });
      this.trimResolutionCache();
    }
    return output;
  }

  /** `open`: the source lists an overload of the name that has no match in the target. */
  private qualifiedCandidates(
    graph: LoadedGraph, path: SourceMapping[], query: MappingSymbolRecord, hasHierarchy: boolean
  ): { matches: MappingLookupCandidate[]; open: boolean } {
    if (query.kind === "method" && query.owner) {
      // Mapping files write descriptors in different namespaces, so a name alone
      // loses overloads on the way. Follow each one with its own descriptor.
      const source = path[0]!;
      const rows = query.descriptor ? [query] : this.distinctMethods(graph, source,
        lookupExactMembers(collectExactRecordIndex(graph, source), "method", query.owner, query.name));
      if (rows.every((row) => row.descriptor)) {
        const queries = query.descriptor ? rows : rows.map(({ owner, name, descriptor }) => createMethodSymbolRecord(
          owner!, name, this.descriptorBetween(graph, "obfuscated", source, this.toObfuscatedDescriptor(graph, source, descriptor!))));
        const found = queries.map((overload) => this.methodMatches(graph, path, overload, "none", hasHierarchy).strictCandidates);
        return { matches: found.flat(), open: !query.descriptor && found.some((candidates) => !candidates.length) };
      }
    }
    return { matches: this.mapCandidatesAlongPath(graph, path, query, "none").filter(isExactAtEveryHop), open: false };
  }

  private renamedIn(graph: LoadedGraph, record: MappingSymbolRecord, mapping: "intermediary" | "mojang"): boolean {
    const path = namespacePath(graph, "obfuscated", mapping);
    return path !== undefined &&
      this.qualifiedCandidates(graph, path, record, true).matches.some((match) => match.name !== record.name);
  }

  private looseCandidates(graph: LoadedGraph, path: SourceMapping[], query: MappingSymbolRecord, hasHierarchy: boolean) {
    // Name-only queries have already discarded the descriptor. For an exact
    // signature the owner may be loose, but the overload must still match.
    if (!query.descriptor) return this.mapCandidatesAlongPath(graph, path, query);
    const source = query.descriptor;
    const projection = this.projectMethodDescriptorToTarget(graph, path, source);
    const target = projection.descriptor;
    const sourceForms = this.acceptedDescriptorForms(graph, path[0]!, source, target);
    const candidates = this.mapCandidatesAlongPath(graph, path, query, "all", sourceForms, hasHierarchy);
    const matches = candidates.filter(c => c.descriptor !== undefined && sourceForms.has(c.descriptor));
    if (!projection.hadClassReferences) return matches;
    return distinctTargetCandidates(matches.map(candidate => projectLookupCandidateDescriptor(candidate, {
      source, sourceForms, target, unprojected: projection.unprojected
    })));
  }

  async ensureMappingAvailable(input: EnsureMappingAvailableInput): Promise<EnsureMappingAvailableOutput> {
    const version = input.version.trim();
    if (!version) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version must be non-empty.",
        details: {
          version: input.version
        }
      });
    }

    const sourceMapping = input.sourceMapping;
    const targetMapping = input.targetMapping;
    if (!SUPPORTED_MAPPINGS.has(sourceMapping) || !SUPPORTED_MAPPINGS.has(targetMapping)) {
      throw createError({
        code: ERROR_CODES.MAPPING_UNAVAILABLE,
        message: "Unsupported mapping pair.",
        details: {
          version,
          sourceMapping,
          targetMapping
        }
      });
    }

    const priority = mappingPriorityFromInput(this.config.mappingSourcePriority, input.sourcePriority);
    if (sourceMapping === targetMapping) {
      return {
        transformChain: [`mapping:${sourceMapping}->${targetMapping}`],
        warnings: []
      };
    }

    const graph = await this.loadGraph(
      version,
      priority,
      graphModeForMappings(sourceMapping, targetMapping),
      input.projectPath,
      input.gradleUserHome
    );
    const path = requestedNamespacePath(graph, sourceMapping, targetMapping);
    if (!path) {
      throw createError({
        code: ERROR_CODES.MAPPING_UNAVAILABLE,
        message: missingPathWarning(graph, sourceMapping, targetMapping),
        details: {
          version,
          sourceMapping,
          targetMapping,
          sourcePriority: priority,
          nextAction: "Try mapping=obfuscated which is always available.",
          ...buildSuggestedCall({ tool: "resolve-artifact", params: { mapping: "obfuscated" } })
        }
      });
    }

    const provenance = this.provenanceForPath(graph, path);
    const transformChain = [
      provenance ? `mapping-source:${provenance.source}` : undefined,
      ...pathToTransformChain(path)
    ].filter((entry): entry is string => Boolean(entry));

    return {
      transformChain,
      warnings: lookupWarnings(graph, sourceMapping, targetMapping),
      provenance
    };
  }

  /** Bulk renaming needs only the qualified verdict, without diagnostic candidates. */
  async lookupMethodStrict(input: ResolveMethodMappingExactInput) {
    const { sourceMapping, targetMapping } = input;
    const { record } = normalizeQuerySymbol({ ...input, kind: "method" });
    const graph = await this.loadGraph(
      input.version.trim(), mappingPriorityFromInput(this.config.mappingSourcePriority, input.sourcePriority),
      graphModeForMappings(sourceMapping, targetMapping),
      input.projectPath, input.gradleUserHome
    );
    const path = requestedNamespacePath(graph, sourceMapping, targetMapping);
    if (!path) return { status: "none" as const };
    return this.methodMatches(graph, path, record, "none", false).verdict;
  }

  private methodMatches(
    graph: LoadedGraph, path: SourceMapping[], queryRecord: MappingSymbolRecord, simpleNames: "none" | "last", hasHierarchy: boolean
  ) {
    const sourceMapping = path[0]!;
    const owner = queryRecord.owner!;
    const descriptor = queryRecord.descriptor!;
    const descriptorProjection = this.projectMethodDescriptorToTarget(graph, path, descriptor);
    // A class without a mapping row keeps its name in the projection. That is right for
    // JDK types, and an unmapped Minecraft class matches no target row.
    const acceptedDescriptors = this.acceptedDescriptorForms(
      graph,
      sourceMapping,
      descriptor,
      descriptorProjection.descriptor
    );
    const storedCandidates = this
      .mapCandidatesAlongPath(graph, path, queryRecord, simpleNames, acceptedDescriptors, hasHierarchy)
      .filter((candidate) => candidate.kind === "method");
    const projection = {
      source: descriptor,
      sourceForms: acceptedDescriptors,
      target: descriptorProjection.hadClassReferences ? descriptorProjection.descriptor : undefined,
      unprojected: descriptorProjection.unprojected
    };
    const projectCandidate = (candidate: MappingLookupCandidate) => projectLookupCandidateDescriptor(candidate, projection);
    // A direct ProGuard row explicitly pairs the source and target method descriptors.
    // An exact match to its source triple needs no separate class row for a library type.
    const directProguard = path.length === 2 && pathUsesSource(graph.pairs, path, "mojang-client-mappings");
    const storedMatches = storedCandidates.filter((candidate) =>
      candidate.descriptor !== undefined &&
      (acceptedDescriptors.has(candidate.descriptor) || (directProguard && isExactAtEveryHop(candidate)))
    );
    const descriptorMatched = distinctTargetCandidates(storedMatches.map(projectCandidate));
    const acceptedOwners = this.acceptedOwnersAlongPath(graph, path, owner);
    const strictCandidates = descriptorMatched.filter(
      (candidate) => candidate.owner !== undefined && acceptedOwners.has(candidate.owner)
    );
    const verdict = strictCandidates.length === 1
      ? { status: "one" as const, candidate: strictCandidates[0]! }
      : { status: strictCandidates.length ? "several" as const : "none" as const };
    return {
      verdict, strictCandidates, acceptedOwners, acceptedDescriptors, storedCandidates, storedMatches,
      descriptorMatched, descriptorProjection, projectCandidate
    };
  }

  private qualifiedMatchIsConclusive(
    graph: LoadedGraph, path: SourceMapping[], owner: string, match: MappingLookupCandidate, acceptedOwners: Set<string>
  ): boolean {
    // Every method row is indexed under owner.name as well as its bare name.
    // Only the last hop admits bare names. A different owner can contribute
    // through a many-to-one class mapping or the accepted source-name alias.
    // Check the reverse class rows, which both parsers emit with the members.
    const last = path.length - 1;
    const reverse = graph.pairs.get(pairKey(path[last]!, path[last - 1]!))?.index;
    const beforeLast = this.hierarchyClassName(graph, path.slice(0, last), owner);
    if (!reverse || !beforeLast) return false;
    for (const accepted of acceptedOwners) {
      for (const key of reverse.exact.get(accepted) ?? []) {
        const record = reverse.records.get(key);
        if (record?.kind === "class" && record.symbol !== beforeLast) return false;
      }
    }
    // On a branched path a bare match can outrank a low-confidence product
    // and change which candidates survive the final limit.
    return match.confidence > 0.75;
  }

  async resolveMethodMappingExact(
    input: ResolveMethodMappingExactInput,
    readHierarchy?: ReadHierarchy
  ): Promise<ResolveMethodMappingExactOutput> {
    const version = input.version.trim();
    if (!version) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version must be non-empty.",
        details: {
          version: input.version
        }
      });
    }
    const { record: queryRecord, querySymbol } = normalizeQuerySymbol({
      ...input,
      kind: "method"
    });
    const owner = queryRecord.owner as string;
    const method = queryRecord.name;
    const descriptor = queryRecord.descriptor as string;

    const sourceMapping = input.sourceMapping;
    const targetMapping = input.targetMapping;
    if (!SUPPORTED_MAPPINGS.has(sourceMapping) || !SUPPORTED_MAPPINGS.has(targetMapping)) {
      throw createError({
        code: ERROR_CODES.MAPPING_UNAVAILABLE,
        message: "Unsupported mapping pair for exact method resolution.",
        details: {
          version,
          sourceMapping,
          targetMapping
        }
      });
    }
    const priority = mappingPriorityFromInput(this.config.mappingSourcePriority, input.sourcePriority);
    const mappingContext: ResolveMethodMappingExactOutput["mappingContext"] = {
      version,
      sourceMapping,
      targetMapping,
      sourcePriorityApplied: priority
    };

    if (sourceMapping === targetMapping) {
      const resolvedCandidate = toResolutionCandidate({
        ...toLookupCandidate(queryRecord),
        matchKind: "exact",
        confidence: 1
      });
      const limited = limitResolutionCandidates([resolvedCandidate], input.maxCandidates);
      return {
        querySymbol,
        mappingContext,
        resolved: true,
        status: "resolved",
        resolvedSymbol: resolvedCandidate,
        candidates: limited.candidates,
        candidateCount: limited.candidateCount,
        candidatesTruncated: limited.candidatesTruncated,
        warnings: []
      };
    }

    const graph = await this.loadGraph(
      version,
      priority,
      graphModeForMappings(sourceMapping, targetMapping),
      input.projectPath,
      input.gradleUserHome
    );
    if (graph.unobfuscatedRuntime) {
      mappingContext.unobfuscatedRuntime = true;
    }
    const path = requestedNamespacePath(graph, sourceMapping, targetMapping);

    if (!path) {
      return {
        querySymbol,
        mappingContext,
        resolved: false,
        status: "mapping_unavailable",
        candidates: [],
        candidateCount: 0,
        warnings: [
          // A truncated Loom index (or a source that yielded nothing) is often WHY the
          // path is missing, so the loader's own warnings lead the no-path sentence
          // instead of being replaced by it.
          ...graph.warnings,
          missingPathWarning(graph, sourceMapping, targetMapping)
        ]
      };
    }

    // Seeded from the graph so loader-level warnings (a truncated Loom index, a tiny
    // source that yielded nothing) reach the caller. ensureMappingAvailable,
    // getClassApiMatrix and checkSymbolExists already do this.
    const warnings = lookupWarnings(graph, sourceMapping, targetMapping);
    let hasHierarchy = Boolean(readHierarchy);
    const qualified = this.methodMatches(graph, path, queryRecord, "none", hasHierarchy);
    let declared: MappingLookupCandidate[] | undefined;
    if (readHierarchy && qualified.verdict.status === "none" && method !== "<init>" && method !== "<clinit>") {
      declared = await this.mapHierarchyMembers(graph, path, queryRecord, readHierarchy, warnings, true);
      hasHierarchy = declared !== undefined;
    }
    const single = qualified.verdict.candidate;
    const { strictCandidates: direct, storedCandidates, storedMatches, descriptorMatched, descriptorProjection, projectCandidate } =
      declared?.length || (single && this.qualifiedMatchIsConclusive(graph, path, owner, single, qualified.acceptedOwners))
        ? qualified
        : this.methodMatches(graph, path, queryRecord, "last", hasHierarchy);
    const strictCandidates = declared ?? direct;
    const rejectedByDescriptor = storedCandidates.length - storedMatches.length;
    const rejectedByOwner = descriptorMatched.length - direct.length;
    if (strictCandidates.length === 1) {
      const resolved = toResolutionCandidate(strictCandidates[0]!);
      // The verdict is computed from `strictCandidates`, so that is the set reported —
      // the same rule the ambiguous branch follows. Returning the raw name-matched list
      // here would publish candidates the strict filter had already rejected alongside
      // `status: "resolved"`, with nothing to tell them apart from the answer.
      const limitedStrictCandidates = limitResolutionCandidates([resolved], input.maxCandidates);
      return {
        querySymbol,
        mappingContext,
        resolved: true,
        status: "resolved",
        resolvedSymbol: resolved,
        candidates: limitedStrictCandidates.candidates,
        candidateCount: limitedStrictCandidates.candidateCount,
        candidatesTruncated: limitedStrictCandidates.candidatesTruncated,
        warnings,
        provenance: this.provenanceForPath(graph, path)
      };
    }

    if (strictCandidates.length > 1) {
      // The verdict is computed from `strictCandidates`, so that is the set reported.
      // Returning the raw name-matched list here put candidates the strict filter had
      // already rejected — including full-confidence exact matches on other owners —
      // next to `status: "ambiguous"`, with nothing to tell them apart from the two the
      // tool actually could not choose between.
      const strictResolutionCandidates = strictCandidates.map(toResolutionCandidate);
      const limitedStrictCandidates = limitResolutionCandidates(
        strictResolutionCandidates,
        input.maxCandidates
      );
      warnings.push("Exact method mapping is ambiguous for owner+method+descriptor.");
      if (limitedStrictCandidates.candidatesTruncated) {
        warnings.push(
          "Raise maxCandidates up to 200 to inspect the full candidate list, or narrow the lookup via find-mapping disambiguation hints."
        );
      }
      // Report the counts BY REASON. Most rejections here are by owner, not by
      // descriptor, so a warning that names descriptor as the cause would be wrong.
      const rejectedTotal = rejectedByOwner + rejectedByDescriptor;
      if (!declared && rejectedTotal > 0) {
        warnings.push(
          `${rejectedTotal} further name-matched candidate(s) were rejected before the verdict ` +
            `(${rejectedByOwner} by owner, ${rejectedByDescriptor} by descriptor) and are not reported.`
        );
      }
      return {
        querySymbol,
        mappingContext,
        resolved: false,
        status: "ambiguous",
        candidates: limitedStrictCandidates.candidates,
        candidateCount: limitedStrictCandidates.candidateCount,
        candidatesTruncated: limitedStrictCandidates.candidatesTruncated,
        warnings,
        provenance: this.provenanceForPath(graph, path),
        ambiguityReasons: inferAmbiguityReasons(
          strictResolutionCandidates,
          pathUsesSource(graph.pairs, path, "mojang-client-mappings")
        )
      };
    }

    // Without a hierarchy the mapping files can only suggest other owners.
    if (!declared && rejectedByOwner > 0) {
      const declaringOwners = [
        ...new Set(descriptorMatched.map((candidate) => candidate.owner).filter(Boolean))
      ] as string[];
      const shownOwners = declaringOwners.slice(0, MAX_REPORTED_DECLARING_OWNERS);
      const ownerList = shownOwners.join(", ") +
        (declaringOwners.length > shownOwners.length
          ? `, and ${declaringOwners.length - shownOwners.length} more`
          : "");
      warnings.push(
        `Exact method resolution is owner-strict: "${owner}" does not itself declare ` +
          `${method}${descriptor}. ${rejectedByOwner} candidate(s) with that name and descriptor ` +
          `are declared by other classes (${targetMapping}: ${ownerList}). An inherited or relocated ` +
          `member cannot resolve here — use find-mapping for an owner-agnostic lookup, or query the ` +
          `declaring class directly.` +
          // An owner with no package never projects along the mapping path (simple-name
          // class matches are deliberately excluded), so it is rejected for its shape
          // rather than for inheritance. Saying so stops the message misdirecting.
          (owner.includes(".")
            ? ""
            : ` "${owner}" is also not fully qualified: an unqualified owner cannot be projected ` +
              `into ${targetMapping} and can never match, so supply the fully-qualified owner.`)
      );
    }

    let diagnostics = storedCandidates;
    if (readHierarchy) {
      const related = (record: MappingSymbolRecord) =>
        (record.owner !== undefined && qualified.acceptedOwners.has(record.owner)) ||
        (record.descriptor !== undefined && qualified.acceptedDescriptors.has(record.descriptor));
      // A busy simple-name bucket can fill the internal limit before even one relevant row.
      diagnostics = storedCandidates.length === MAX_CANDIDATES
        ? this.mapCandidatesAlongPath(graph, path, queryRecord, "last", qualified.acceptedDescriptors, hasHierarchy, related)
        : storedCandidates.filter(related);
    }
    const candidates = distinctTargetCandidates(diagnostics.map(projectCandidate)).map(toResolutionCandidate);
    const limitedCandidates = limitResolutionCandidates(candidates, input.maxCandidates);
    if (declared === undefined && descriptorProjection.hadClassReferences && !descriptorProjection.complete) {
      warnings.push(
        pathUsesSource(graph.pairs, path, "mojang-client-mappings")
          ? "Method descriptor could not be preserved through mojang-client-mappings and exact resolution is unavailable."
          : "Method descriptor could not be fully remapped across the mapping path and exact resolution is unavailable."
      );
      return {
        querySymbol,
        mappingContext,
        resolved: false,
        status: "mapping_unavailable",
        candidates: limitedCandidates.candidates,
        candidateCount: limitedCandidates.candidateCount,
        candidatesTruncated: limitedCandidates.candidatesTruncated,
        warnings,
        provenance: this.provenanceForPath(graph, path)
      };
    }

    return {
      querySymbol,
      mappingContext,
      resolved: false,
      status: "not_found",
      candidates: limitedCandidates.candidates,
      candidateCount: limitedCandidates.candidateCount,
      candidatesTruncated: limitedCandidates.candidatesTruncated,
      warnings,
      provenance: this.provenanceForPath(graph, path)
    };
  }

  async getClassApiMatrix(
    input: ClassApiMatrixInput,
    sourceDescriptors?: Map<ClassApiMatrixRow, string>
  ): Promise<ClassApiMatrixOutput> {
    const version = input.version.trim();
    const className = normalizeMappedSymbolOutput(input.className.trim());
    if (!version || !className) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version and className must be non-empty strings.",
        details: {
          version: input.version,
          className: input.className
        }
      });
    }

    const classNameMapping = input.classNameMapping;
    if (!SUPPORTED_MAPPINGS.has(classNameMapping)) {
      throw createError({
        code: ERROR_CODES.MAPPING_UNAVAILABLE,
        message: "Unsupported classNameMapping.",
        details: {
          classNameMapping
        }
      });
    }

    const priority = mappingPriorityFromInput(this.config.mappingSourcePriority, input.sourcePriority);
    const graph = await this.loadGraph(version, priority, "with-yarn", undefined, input.gradleUserHome);
    if (graph.mojangFailure && classNameMapping === "mojang") throw graph.mojangFailure;
    const warnings = lookupWarnings(graph, classNameMapping, "yarn");
    const unobfuscatedRuntime = graph.unobfuscatedRuntime === true;
    const includeKinds = normalizeIncludedKinds(input.includeKinds);
    const classByMapping: Partial<Record<SourceMapping, MappingSymbolRecord>> = {
      [classNameMapping]: createClassSymbolRecord(className)
    };

    for (const mapping of SUPPORTED_MAPPINGS) {
      if (mapping === classNameMapping) {
        continue;
      }
      const mapped = this.mapRecordBetweenMappings(
        graph,
        classNameMapping,
        mapping,
        classByMapping[classNameMapping] as MappingSymbolRecord,
        namespacePath(graph, classNameMapping, mapping)
      );
      if (mapped.length > 1) {
        const competing = mapped.slice(0, 5).map((c) => c.symbol);
        warnings.push(`Class identity mapping to ${mapping} is ambiguous for "${className}": competing=[${competing.join(", ")}].`);
      }
      if (mapped.length > 0) {
        classByMapping[mapping] = mapped[0];
      }
    }

    const baseMapping: SourceMapping = classNameMapping;
    const baseClass = classByMapping[baseMapping];
    if (!baseClass) {
      return {
        version,
        className,
        classNameMapping,
        classIdentity: {
          obfuscated: classByMapping.obfuscated?.symbol,
          mojang: classByMapping.mojang?.symbol,
          intermediary: classByMapping.intermediary?.symbol,
          yarn: classByMapping.yarn?.symbol
        },
        rows: [],
        rowCount: 0,
        ...(unobfuscatedRuntime ? { unobfuscatedRuntime: true } : {}),
        warnings
      };
    }

    const exactIndex = collectExactRecordIndex(graph, baseMapping);
    const baseRecords: MappingSymbolRecord[] = [];
    if (includeKinds.has("class")) {
      for (const record of lookupExactClassBySymbol(exactIndex, baseClass.symbol)) {
        baseRecords.push(record);
      }
    }
    for (const record of this.distinctMethods(graph, baseMapping, lookupExactMembersByOwner(exactIndex, baseClass.symbol))) {
      if (record.kind === "field" ? includeKinds.has("field") : includeKinds.has("method")) {
        baseRecords.push(record);
      }
    }

    const rowKindOrder: Record<ClassApiMatrixKind, number> = {
      class: 0,
      field: 1,
      method: 2
    };
    const sortedBase = [...baseRecords].sort((left, right) => {
      const leftKind = rowKindOrder[left.kind];
      const rightKind = rowKindOrder[right.kind];
      if (leftKind !== rightKind) {
        return leftKind - rightKind;
      }
      if ((left.descriptor ?? "") !== (right.descriptor ?? "")) {
        return (left.descriptor ?? "").localeCompare(right.descriptor ?? "");
      }
      return left.symbol.localeCompare(right.symbol);
    });

    // Dedup up front using the base-only symbol key. The sort key and buildSymbolKey
    // read only base-namespace fields, so this stable first-occurrence-wins order is
    // fully determined WITHOUT any cross-namespace mapping. That lets rowCount /
    // nextCursor / row order stay byte-identical while we map only the requested page.
    const rowSeen = new Set<string>();
    const dedupedBase: typeof sortedBase = [];
    for (const baseRecord of sortedBase) {
      const key = buildSymbolKey(baseRecord);
      if (rowSeen.has(key)) {
        continue;
      }
      rowSeen.add(key);
      dedupedBase.push(baseRecord);
    }

    const rowCount = dedupedBase.length;
    const rowLimit = clampRowLimit(input.maxRows);
    if (input.maxRows != null && Number.isFinite(input.maxRows) && input.maxRows > 5000) {
      warnings.push(`maxRows was clamped to 5000 from ${input.maxRows}.`);
    }
    // Offset cursor over the stable row order; the context key ties a cursor to
    // this exact query so a stale cursor restarts from the first page.
    const rowCursorContext = buildPageContextKey([
      version,
      className,
      classNameMapping,
      (input.includeKinds ?? []).join(","),
      input.sourcePriority,
      resolveGradleUserHomePath(input.gradleUserHome)
    ]);
    const { offset: rowOffset, cursorIgnored: rowCursorIgnored } = resolveCursorOffset(
      input.cursor,
      rowCursorContext
    );
    const windowBase =
      rowLimit != null ? dedupedBase.slice(rowOffset, rowOffset + rowLimit) : dedupedBase.slice(rowOffset);
    const consumedRows = rowOffset + windowBase.length;
    const rowsTruncated = consumedRows < rowCount;
    const nextCursor = rowsTruncated ? encodeOffsetCursor(consumedRows, rowCursorContext) : undefined;

    // Map ONLY the requested window. Per-row mapping cost is therefore O(window),
    // not O(rowCount). warnings/ambiguousRowCount are accordingly page-scoped on
    // paginated calls and byte-identical to the old full-set values when
    // no maxRows/cursor narrows the window.
    const rows: ClassApiMatrixRow[] = [];
    const pair = graph.pairs.get(pairKey(baseMapping, baseMapping === "mojang" ? "obfuscated" : "mojang"));
    let ambiguousRowCount = 0;
    for (const baseRecord of windowBase) {
      let rowHadAmbiguity = false;

      const row: ClassApiMatrixRow = {
        kind: baseRecord.kind,
        descriptor: baseRecord.descriptor,
        completeness: false
      };

      for (const mapping of SUPPORTED_MAPPINGS) {
        const classIdentity = classByMapping[mapping];
        let resolved: MappingSymbolRecord | undefined;
        if (mapping === baseMapping) {
          resolved = baseRecord;
        } else {
          const mapped = this.mapRecordBetweenMappings(
            graph,
            baseMapping,
            mapping,
            baseRecord,
            namespacePath(graph, baseMapping, mapping)
          );
          let filtered = mapped;
          if (baseRecord.kind !== "class" && classIdentity) {
            filtered = filtered.filter((candidate) => candidate.owner === classIdentity.symbol);
          }
          if (filtered.length > 1) {
            const competing = filtered.slice(0, 5).map((c) => c.symbol);
            warnings.push(
              `Row mapping to ${mapping} is ambiguous for "${baseRecord.symbol}": competing=[${competing.join(", ")}]. Using highest-ranked candidate.`
            );
            rowHadAmbiguity = true;
          }
          resolved = filtered[0];
        }

        if (!resolved) {
          continue;
        }

        const entry: ClassApiMatrixEntry = {
          symbol: resolved.symbol,
          owner: resolved.owner,
          name: resolved.name,
          descriptor: resolved.descriptor
        };
        row[mapping] = entry;
      }

      row.completeness = Boolean(row.obfuscated && row.mojang && row.intermediary && row.yarn);
      // ProGuard pairs both descriptors explicitly, including unmapped library types.
      if (sourceDescriptors && classByMapping.intermediary && row.kind === "method" && !row.intermediary &&
          pair?.source === "mojang-client-mappings" && pair.index.exact.has(baseRecord.symbol) &&
          row.descriptor && isValidMethodDescriptor(row.descriptor)) {
        sourceDescriptors.set(row, row.descriptor);
      }
      rows.push(row);
      if (rowHadAmbiguity) {
        ambiguousRowCount += 1;
      }
    }

    return {
      version,
      className,
      classNameMapping,
      ...(unobfuscatedRuntime ? { unobfuscatedRuntime: true } : {}),
      classIdentity: {
        obfuscated: classByMapping.obfuscated?.symbol,
        mojang: classByMapping.mojang?.symbol,
        intermediary: classByMapping.intermediary?.symbol,
        yarn: classByMapping.yarn?.symbol
      },
      rows,
      rowCount,
      rowsTruncated: rowsTruncated ? true : undefined,
      ...(nextCursor ? { nextCursor } : {}),
      ...(rowCursorIgnored ? { cursorIgnored: true } : {}),
      warnings,
      ambiguousRowCount: ambiguousRowCount > 0 ? ambiguousRowCount : undefined
    };
  }

  /**
   * `projectPath`, when given, is a Loom project whose own `.gradle/loom-cache` is
   * searched for tiny mappings, as `findMapping` searches it.
   */
  async checkSymbolExists(
    input: SymbolExistenceInput,
    readHierarchy?: ReadHierarchy,
    runtimeMapping: SourceMapping = "obfuscated"
  ): Promise<SymbolExistenceOutput> {
    const version = input.version.trim();
    if (!version) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version must be non-empty.",
        details: {
          version: input.version
        }
      });
    }
    const sourceMapping = input.sourceMapping;
    if (!SUPPORTED_MAPPINGS.has(sourceMapping)) {
      throw createError({
        code: ERROR_CODES.MAPPING_UNAVAILABLE,
        message: "Unsupported mapping namespace for existence check.",
        details: {
          sourceMapping
        }
      });
    }

    const priority = mappingPriorityFromInput(this.config.mappingSourcePriority, input.sourcePriority);
    const mappingContext: SymbolExistenceOutput["mappingContext"] = {
      version,
      sourceMapping,
      sourcePriorityApplied: priority
    };

    const classNameMode = input.nameMode === "auto" ? "auto" : "fqcn";
    // Normalize the effective signatureMode exactly once (mirrors findMapping) so an omitted
    // signatureMode reaching the service — direct/internal callers, MCP resource handlers, and
    // batch-symbol-exists entries — defaults to name-only instead of taking the strict
    // descriptor-required path. Callers needing strict matching pass signatureMode: "exact".
    const effectiveSignatureMode: "exact" | "name-only" = input.signatureMode ?? "name-only";
    const normalizedQuery:
      | {
          mode: "auto-class";
          className: string;
          querySymbol: SymbolReference;
        }
      | {
          mode: "strict";
          queryRecord: MappingSymbolRecord;
          querySymbol: SymbolReference;
        } =
      input.kind === "class" && classNameMode === "auto"
        ? (() => {
            const owner = input.owner?.trim();
            if (owner) {
              throw invalidInputError("owner is not allowed when kind=class. Use name as FQCN.", {
                owner: input.owner,
                nextAction: 'Provide class as name, e.g. "net.minecraft.server.Main".'
              });
            }
            if (input.descriptor?.trim()) {
              throw invalidInputError("descriptor is not allowed when kind=class.", {
                descriptor: input.descriptor
              });
            }
            const autoClassName = normalizeMappedSymbolOutput(input.name.trim());
            if (!autoClassName) {
              throw invalidInputError("name must be a non-empty string.", {
                name: input.name
              });
            }
            return {
              mode: "auto-class",
              className: autoClassName,
              querySymbol: {
                kind: "class",
                name: autoClassName,
                symbol: autoClassName
              }
            };
          })()
        : (() => {
            const { record: queryRecord, querySymbol } = normalizeQuerySymbol(input, effectiveSignatureMode, {
              allowShortClassName: input.kind === "class" && sourceMapping === "obfuscated",
              hintNameOnlyOnDescriptorError: true
            });
            return {
              mode: "strict",
              queryRecord,
              querySymbol
            };
          })();

    const graph = await this.loadGraph(
      version,
      priority,
      sourceMapping === "yarn" || runtimeMapping === "yarn" ? "with-yarn" :
        sourceMapping === "mojang" && runtimeMapping === "obfuscated" ? "obfuscated-mojang-only" : "full",
      input.projectPath,
      input.gradleUserHome
    );
    if (graph.unobfuscatedRuntime) {
      mappingContext.unobfuscatedRuntime = true;
    }
    const warnings = lookupWarnings(graph, sourceMapping, runtimeMapping);
    const records = collectTargetRecords(graph, sourceMapping);
    if (records.length === 0) {
      return {
        querySymbol: normalizedQuery.querySymbol,
        mappingContext,
        resolved: false,
        status: "mapping_unavailable",
        candidates: [],
        candidateCount: 0,
        warnings
      };
    }
    const exactIndex = collectExactRecordIndex(graph, sourceMapping);

    const buildOutput = (
      querySymbol: SymbolReference,
      matched: MappingSymbolRecord[],
      status: SymbolResolutionStatus
    ): SymbolExistenceOutput => {
      const candidates = matched.map((record) => {
        // Tiny rows store obfuscated or intermediary descriptors, whichever namespace the method name is in.
        if ((sourceMapping === "intermediary" || sourceMapping === "yarn") && record.descriptor) {
          let descriptor = this.descriptorBetween(graph, "obfuscated", sourceMapping, record.descriptor);
          if (sourceMapping === "yarn") {
            // A file can list a class without its intermediary or without its Yarn name.
            descriptor = this.descriptorBetween(graph, "obfuscated", "intermediary", descriptor);
            descriptor = this.descriptorBetween(graph, "intermediary", "yarn", descriptor);
          }
          record = createMethodSymbolRecord(record.owner!, record.name, descriptor);
        }
        return toResolutionCandidate(toLookupCandidate(record));
      });
      const limitedCandidates = limitResolutionCandidates(candidates, input.maxCandidates);
      if (status === "ambiguous" && limitedCandidates.candidatesTruncated) {
        warnings.push(
          "Raise maxCandidates up to 200 to inspect the full candidate list."
        );
      }
      return {
        querySymbol,
        mappingContext,
        resolved: status === "resolved",
        status,
        resolvedSymbol: status === "resolved" ? candidates[0] : undefined,
        candidates: limitedCandidates.candidates,
        candidateCount: limitedCandidates.candidateCount,
        candidatesTruncated: limitedCandidates.candidatesTruncated,
        warnings
      };
    };

    if (normalizedQuery.mode === "auto-class") {
      const autoClassName = normalizedQuery.className;
      if (autoClassName.includes(".")) {
        const matched = lookupExactClassBySymbol(exactIndex, autoClassName);
        const status: SymbolResolutionStatus =
          matched.length === 1 ? "resolved" : matched.length > 1 ? "ambiguous" : "not_found";
        return buildOutput(normalizedQuery.querySymbol, matched, status);
      }

      const matched = lookupExactClassBySimpleName(exactIndex, autoClassName);
      const status: SymbolResolutionStatus =
        matched.length === 1 ? "resolved" : matched.length > 1 ? "ambiguous" : "not_found";
      if (status === "ambiguous") {
        warnings.push(
          `Multiple class symbols matched short name "${autoClassName}". Provide fully-qualified class name.`
        );
      }
      return buildOutput(normalizedQuery.querySymbol, matched, status);
    }

    const { queryRecord, querySymbol } = normalizedQuery;

    if (queryRecord.kind === "class") {
      const matched = lookupExactClassBySymbol(exactIndex, queryRecord.symbol);
      const status: SymbolResolutionStatus =
        matched.length === 1 ? "resolved" : matched.length > 1 ? "ambiguous" : "not_found";
      return buildOutput(querySymbol, matched, status);
    }

    const { kind, name, owner = "" } = queryRecord;
    const matchesDescriptor = this.memberDescriptorFilter(graph, sourceMapping, queryRecord);
    const matchMembers = (records: MappingSymbolRecord[], declaringClass: string): SymbolExistenceOutput => {
      const accepted = matchesDescriptor ? records.filter(matchesDescriptor) : records;
      const matched = this.distinctMethods(graph, sourceMapping, accepted);
      if (matchesDescriptor && !matched.length && records.some((record) => record.descriptor == null)) {
        warnings.push("Descriptor-level existence checks are unavailable for descriptorless mapping entries.");
        return buildOutput(querySymbol, records, "mapping_unavailable");
      }
      const status = matched.length === 1 ? "resolved" : matched.length > 1 ? "ambiguous" : "not_found";
      if (kind === "method" && !matchesDescriptor && status === "ambiguous") {
        warnings.push(
          `Multiple method overloads matched name "${name}" in owner "${declaringClass}". Retry with signatureMode="exact" plus a JVM descriptor to pick one overload.`
        );
      }
      return buildOutput(querySymbol, matched, status);
    };

    const direct = matchMembers(lookupExactMembers(exactIndex, kind, owner, name), owner);
    // Tiny files list few or no constructors and class initializers, so their rows
    // prove nothing about a missing one or about the number of overloads.
    const initializer = name === "<init>" || name === "<clinit>";
    if (
      !readHierarchy ||
      (initializer
        ? sourceMapping === "mojang" || (matchesDescriptor !== undefined && direct.status === "resolved")
        : direct.status !== "not_found") ||
      lookupExactClassBySymbol(exactIndex, owner).length === 0
    ) {
      return direct;
    }

    const hierarchy = await this.memberHierarchy(
      graph, sourceMapping, runtimeMapping, queryRecord, readHierarchy, warnings, initializer ? "Constructors" : "Inherited members"
    );
    if (!hierarchy) {
      return hierarchy === null && initializer && direct.status === "not_found"
        ? buildOutput(querySymbol, [], "mapping_unavailable") : direct;
    }
    if (!initializer) warnings.push(...hierarchy.warnings);
    // The jar itself lists every obfuscated name.
    const rows = sourceMapping === runtimeMapping ? undefined : exactIndex;
    for (const { declaredBy, visible } of this.hierarchyDeclarations(graph, queryRecord, hierarchy, rows)) {
      const inherited = matchMembers(visible.map(entry => entry.record), declaredBy);
      if (inherited.status === "not_found") continue;
      if (declaredBy === owner) return inherited;
      if (!inherited.resolvedSymbol) return { ...inherited, declaredBy };
      const { descriptor } = inherited.resolvedSymbol;
      inherited.resolvedSymbol = { ...inherited.resolvedSymbol, owner, symbol: `${owner}.${name}${descriptor ?? ""}` };
      if (kind === "field") return { ...inherited, declaredBy };

      // A Tiny row can name a method overridden closer to the target.
      const method = visible.find(entry => !matchesDescriptor || matchesDescriptor(entry.record))!.declaration;
      const nearest = hierarchy.members.find(m => m.name === method.name && m.jvmDescriptor === method.jvmDescriptor)!;
      if (nearest.ownerFqn === hierarchy.runtimeOwner) return inherited;
      return { ...inherited, declaredBy: this.hierarchyClassName(graph, hierarchy.fromRuntime, nearest.ownerFqn) ?? declaredBy };
    }
    return initializer ? matchMembers([], owner) : direct;
  }

  private memberDescriptorFilter(graph: LoadedGraph, source: SourceMapping, query: MappingSymbolRecord) {
    if (!query.descriptor) return undefined;
    // Tiny files can store descriptors in obfuscated or intermediary coordinates.
    const forms = this.acceptedDescriptorForms(graph, source, query.descriptor, query.descriptor);
    return (record: MappingSymbolRecord) => record.descriptor !== undefined && forms.has(record.descriptor);
  }

  private async memberHierarchy(
    graph: LoadedGraph, source: SourceMapping, runtime: SourceMapping, query: MappingSymbolRecord,
    readHierarchy: ReadHierarchy, warnings: string[], subject = "Inherited members"
  ): Promise<MemberHierarchy | undefined | null> {
    const toRuntime = namespacePath(graph, source, runtime);
    const fromRuntime = namespacePath(graph, runtime, source);
    if (!toRuntime || !fromRuntime) return undefined;
    const runtimeOwner = this.hierarchyClassName(graph, toRuntime, query.owner!);
    if (!runtimeOwner) return undefined;

    let signature: GetSignatureOutput;
    try {
      signature = await readHierarchy(runtimeOwner);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warnings.push(`${subject} of "${query.owner}" could not be checked: ${reason}`);
      return null;
    }
    const members = query.kind === "field" ? signature.fields
      : query.name === "<init>" || query.name === "<clinit>"
        ? [...signature.constructors, ...signature.methods].filter(m => m.ownerFqn === runtimeOwner && m.name === query.name)
        : signature.methods;
    return { runtimeOwner, toRuntime, fromRuntime, members, warnings: signature.warnings };
  }

  private *hierarchyDeclarations(
    graph: LoadedGraph, query: MappingSymbolRecord, hierarchy: MemberHierarchy, index?: ExactRecordIndex
  ) {
    const { kind, owner, name } = query;
    if (kind === "class" || !owner) return;
    const { runtimeOwner, toRuntime, fromRuntime, members } = hierarchy;
    const sourceMapping = toRuntime[0]!;
    const initializer = name === "<init>" || name === "<clinit>";
    const byOwner = new Map<string, SignatureMember[]>();
    for (const member of members) {
      const group = byOwner.get(member.ownerFqn);
      if (group) group.push(member);
      else byOwner.set(member.ownerFqn, [member]);
    }

    // Tiny can omit a kept name. A renamed override still takes the name
    // recorded on its ancestor, even when the override itself has no row.
    const keepsName = (member: SignatureMember) => {
      if (member.name !== name) return false;
      if (initializer || !index) return true;
      if (kind !== "method" || sourceMapping === "mojang") return false;
      return !members.some(other => {
        if (!sharesMethodMapping(member, other)) return false;
        const record = createMethodSymbolRecord(other.ownerFqn, name, other.jvmDescriptor);
        return this.methodMatches(graph, fromRuntime, record, "none", true).verdict.status !== "none"
          || this.renamedIn(graph, record, "intermediary");
      });
    };

    for (const [runtimeClass, declarations] of byOwner) {
      const isOwn = runtimeClass === runtimeOwner;
      const declaredBy: string | undefined = isOwn ? owner : this.hierarchyClassName(graph, fromRuntime, runtimeClass);
      if (!declaredBy || (!isOwn && declaredBy === owner)) continue;
      // Visibility is per overload, so pair each row with its bytecode declaration before counting.
      const visible: { record: MappingSymbolRecord; declaration: SignatureMember }[] = [];
      if (!initializer && index) {
        for (const record of lookupExactMembers(index, kind, declaredBy, name)) {
          const declaration = this.runtimeDeclaration(graph, toRuntime, record, runtimeClass, declarations);
          if (declaration) visible.push({ record, declaration });
        }
      }
      for (const declaration of declarations.filter(keepsName)) {
        const record = kind === "field" ? createFieldSymbolRecord(declaredBy, name) : createMethodSymbolRecord(
          owner, name, this.projectMethodDescriptorToTarget(graph, fromRuntime, declaration.jvmDescriptor).descriptor
        );
        visible.push({ record, declaration });
      }
      if (visible.length) yield { declaredBy, visible };
    }
  }

  private async mapHierarchyMembers(
    graph: LoadedGraph, path: SourceMapping[], query: MappingSymbolRecord, readHierarchy: ReadHierarchy, warnings: string[],
    declaredOnly = false
  ): Promise<MappingLookupCandidate[] | undefined> {
    if (!query.owner) return undefined;
    const source = path[0]!;
    const index = collectExactRecordIndex(graph, source);
    if (!lookupExactClassBySymbol(index, query.owner).length) return undefined;
    const target = path.at(-1)!;
    const targetPath = namespacePath(graph, "obfuscated", target);
    if (!targetPath) return undefined;
    const hierarchy = await this.memberHierarchy(graph, source, "obfuscated", query, readHierarchy, warnings);
    if (!hierarchy) return undefined;
    // A bridge is a distinct JVM signature, but not another overload for a name-only lookup.
    if (!query.descriptor || query.name === "<init>" || query.name === "<clinit>") {
      hierarchy.members = hierarchy.members.filter(member => !member.isSynthetic);
    }
    // A runtime name can be read straight from bytecode even when Tiny omits the row.
    const sourceIndex = source === "obfuscated" ? undefined : index;
    const matchesDescriptor = this.memberDescriptorFilter(graph, source, query);
    const runtimeDescriptor = declaredOnly
      ? this.projectMethodDescriptorToTarget(graph, hierarchy.toRuntime, query.descriptor!).descriptor
      : undefined;
    for (const { declaredBy, visible } of this.hierarchyDeclarations(graph, query, hierarchy, sourceIndex)) {
      const matches = visible.filter(({ record, declaration }) =>
        (!matchesDescriptor || matchesDescriptor(record)) && (!runtimeDescriptor || declaration.jvmDescriptor === runtimeDescriptor)
      );
      if (!matches.length) continue;
      const found: MappingLookupCandidate[] = [];
      let hasDeclaration = false;
      for (const { declaration } of matches) {
        if (declaredOnly && declaration.ownerFqn !== hierarchy.runtimeOwner) {
          // The source name itself can be listed only on a distant ancestor.
          const nearest = hierarchy.members.find(m => sharesMethodMapping(declaration, m))!;
          if (nearest.ownerFqn !== hierarchy.runtimeOwner) {
            const declaring = this.hierarchyClassName(graph, hierarchy.fromRuntime, nearest.ownerFqn) ?? declaredBy;
            warnings.push(
              `"${query.owner}" inherits ${query.name}${query.descriptor} from "${declaring}". ` +
              `Query "${declaring}" directly or specify toMapping and omit exact.`
            );
            continue;
          }
        }
        hasDeclaration = true;
        found.push(...this.mapRuntimeMember(graph, targetPath, query, hierarchy.members, declaration));
      }
      if (declaredOnly && hasDeclaration && !found.length) {
        warnings.push(
          `"${query.owner}" declares ${query.name}${query.descriptor}, but the ${target} mappings give no name for it.`
        );
      }
      if (found.length || declaredOnly) warnings.push(...hierarchy.warnings);
      return declaredOnly ? distinctTargetCandidates(found) : found;
    }
    return [];
  }

  private mapRuntimeMember(
    graph: LoadedGraph, path: SourceMapping[], query: MappingSymbolRecord, members: SignatureMember[], member: SignatureMember
  ): MappingLookupCandidate[] {
    const declarations = query.kind === "field" ? [member] : members.filter(other => sharesMethodMapping(member, other));
    // The nearest row wins for each name. Interfaces can disagree on that name.
    const names = new Map<string, MappingLookupCandidate>();
    const collect = (route: SourceMapping[], record: MappingSymbolRecord) => {
      for (const candidate of this.qualifiedCandidates(graph, route, record, true).matches) {
        // An omitted name is evidence for its own declaration only. An
        // override without an intermediary row needs an explicit ancestor name.
        if (record.owner !== member.ownerFqn && route.at(-1) === "yarn" && isUnnamedYarnMember(graph, candidate)) continue;
        if (!names.has(candidate.name)) names.set(candidate.name, toLookupCandidate(candidate));
      }
    };
    let mayKeepName = member.name === query.name;
    for (const { ownerFqn } of declarations) {
      const record = query.kind === "field" ? createFieldSymbolRecord(ownerFqn, member.name)
        : createMethodSymbolRecord(ownerFqn, member.name, member.jvmDescriptor);
      mayKeepName &&= !this.renamedIn(graph, record, "intermediary") && !this.renamedIn(graph, record, "mojang");
      collect(path, record);
    }
    if (names.size || !mayKeepName) return [...names.values()];

    // Intermediary can omit a name that Yarn renames. A later declaration can
    // rule out keeping the name, so retry only after checking all declarations.
    for (let start = 1; query.kind === "method" && start < path.length - 1; start++) {
      const prefix = path.slice(0, start + 1);
      const rest = path.slice(start);
      const descriptor = this.projectMethodDescriptorToTarget(graph, prefix, member.jvmDescriptor).descriptor;
      for (const { ownerFqn } of declarations) {
        const carried = this.hierarchyClassName(graph, prefix, ownerFqn);
        if (carried) collect(rest, createMethodSymbolRecord(carried, member.name, descriptor));
      }
      if (names.size) return [...names.values()];
    }

    const owner = this.hierarchyClassName(graph, path, member.ownerFqn);
    if (!owner) return [];
    const kept = query.kind === "field" ? createFieldSymbolRecord(owner, member.name) :
      createMethodSymbolRecord(owner, member.name, this.projectMethodDescriptorToTarget(graph, path, member.jvmDescriptor).descriptor);
    return [toLookupCandidate(kept)];
  }

  /**
   * Mapping files can list one method several times, with obfuscated, intermediary or
   * Mojang class names in its descriptor. Prefers a row with other than obfuscated names.
   */
  private distinctMethods(graph: LoadedGraph, source: SourceMapping, records: MappingSymbolRecord[]): MappingSymbolRecord[] {
    if (records.length < 2) return records;
    const distinct = new Map<string, MappingSymbolRecord>();
    for (const record of records) {
      const descriptor = record.descriptor && this.toObfuscatedDescriptor(graph, source, record.descriptor);
      const key = buildSymbolKey({ ...record, descriptor });
      if (!distinct.has(key) || descriptor !== record.descriptor) distinct.set(key, record);
    }
    return [...distinct.values()];
  }

  private toObfuscatedDescriptor(graph: LoadedGraph, source: SourceMapping, stored: string): string {
    return this.descriptorBetween(graph, "intermediary", "obfuscated",
      this.descriptorBetween(graph, source, "obfuscated", stored));
  }

  private descriptorBetween(graph: LoadedGraph, from: SourceMapping, to: SourceMapping, descriptor: string): string {
    const path = from === to ? undefined : namespacePath(graph, from, to);
    return path ? this.projectMethodDescriptorToTarget(graph, path, descriptor).descriptor : descriptor;
  }

  private hierarchyClassName(graph: LoadedGraph, path: SourceMapping[], fqn: string): string | undefined {
    // A short runtime name like "a" can share a simple-name bucket with thousands
    // of unrelated members. Only the exact class key can identify a supertype.
    let current = fqn;
    for (let i = 1; i < path.length; i++) {
      const index = graph.pairs.get(pairKey(path[i - 1]!, path[i]!))?.index;
      if (!index) return undefined;
      let next: string | undefined;
      for (const key of index.exact.get(current) ?? []) {
        const record = index.records.get(key);
        if (record?.kind !== "class") continue;
        if (next !== undefined) return undefined;
        next = record.symbol;
      }
      if (!next) return undefined;
      current = next;
    }
    return current;
  }

  private runtimeDeclaration(
    graph: LoadedGraph,
    toRuntime: SourceMapping[],
    record: MappingSymbolRecord,
    runtimeClass: string,
    declarations: SignatureMember[]
  ): SignatureMember | undefined {
    const runtime = toRuntime.at(-1)!;
    const mapped = this.mapCandidatesAlongPath(graph, toRuntime, record, "none");
    for (const candidate of mapped) {
      if (candidate.owner !== runtimeClass) continue;
      const declaration = declarations.find(member => {
        if (member.name !== candidate.name) return false;
        if (record.kind === "field" || member.jvmDescriptor === candidate.descriptor) return true;
        // A merged jar can use intermediary names while Tiny stores the
        // descriptor in the original obfuscated namespace.
        return runtime !== "obfuscated" && candidate.descriptor !== undefined &&
          this.acceptedDescriptorForms(graph, runtime, member.jvmDescriptor, member.jvmDescriptor).has(candidate.descriptor);
      });
      if (!declaration) continue;
      if (record.kind === "field" || isExactAtEveryHop(candidate)) return declaration;
      // Split Tiny files can change descriptor coordinates between hops. A
      // name-only hop must still identify this overload, even in name-only mode.
      const descriptor = declaration.jvmDescriptor;
      const sourceDescriptor = this.projectMethodDescriptorToTarget(graph, [...toRuntime].reverse(), descriptor).descriptor;
      if (record.descriptor && this.acceptedDescriptorForms(graph, runtime, descriptor, sourceDescriptor)
        .has(record.descriptor)) return declaration;
    }
    return undefined;
  }

  private mapRecordBetweenMappings(
    graph: LoadedGraph,
    sourceMapping: SourceMapping,
    targetMapping: SourceMapping,
    record: MappingSymbolRecord,
    resolvedPath?: SourceMapping[]
  ): MappingSymbolRecord[] {
    if (sourceMapping === targetMapping) {
      return [record];
    }
    // Count genuine cross-namespace path walks (the per-row cost getClassApiMatrix
    // now scopes to the requested window); test seam via apiMatrixStats.
    this.apiMatrixRowMaps += 1;
    const path = resolvedPath ?? namespacePath(graph, sourceMapping, targetMapping);
    if (!path) {
      return [];
    }

    // Members match by their qualified name, and a method also by its descriptor: many
    // unrelated members share a short obfuscated name.
    const accepted = record.kind === "method" && record.descriptor
      ? this.storedDescriptorForms(graph, path, record.descriptor)
      : undefined;
    let mapped = this.mapCandidatesAlongPath(graph, path, record, "none", accepted);
    if (record.kind === "class" && mapped.length === 0) mapped = this.mapCandidatesAlongPath(graph, path, record);
    mapped = mapped.filter((candidate) => candidate.kind === record.kind);
    if (accepted) {
      mapped = mapped.filter((candidate) => candidate.descriptor !== undefined && accepted.has(candidate.descriptor));
    }

    const deduped = new Map<string, MappingSymbolRecord>();
    for (const { kind, symbol, owner, name, descriptor } of mapped) {
      const mappedRecord = { kind, symbol, owner, name, descriptor };
      deduped.set(buildSymbolKey(mappedRecord), mappedRecord);
    }
    return [...deduped.values()];
  }

  private mapCandidatesAlongPath(
    graph: LoadedGraph,
    path: SourceMapping[],
    query: MappingSymbolRecord,
    simpleNames: "all" | "last" | "none" = "all",
    descriptors?: Set<string>,
    hasHierarchy = false,
    diagnosticFilter?: (record: MappingSymbolRecord) => boolean
  ): MappingLookupCandidate[] {
    const queryKey = buildSymbolKey(query);
    let current = new Map<string, CandidateAccumulator>([
      [
        queryKey,
        {
          key: queryKey,
          record: query,
          matchKind: "exact",
          confidence: 1,
          rank: MATCH_RANK.exact
        }
      ]
    ]);

    for (let index = 0; index < path.length - 1; index += 1) {
      const from = path[index];
      const to = path[index + 1];
      const record = graph.pairs.get(pairKey(from, to));
      if (!record) {
        return [];
      }

      const qualifiedOnly = simpleNames === "none" || (simpleNames === "last" && index < path.length - 2);
      const next = new Map<string, CandidateAccumulator>();
      for (const candidate of current.values()) {
        let lookup = record.index;
        if (diagnosticFilter && !qualifiedOnly) {
          const name = candidate.record.name;
          const keys = [...(lookup.simple.get(name) ?? [])].filter(key => diagnosticFilter(lookup.records.get(key)!));
          lookup = { ...lookup, simple: new Map([[name, new Set(keys)]]) };
        }
        let mapped = lookupCandidates(lookup, candidate.record, qualifiedOnly);
        for (const target of unnamedMemberTargets(graph, from, to, candidate.record)) {
          mapped.push(toLookupCandidate(target));
        }
        const row = mapped.find(item => item.matchKind === "exact");
        if (descriptors && row && candidate.record.descriptor && !descriptors.has(candidate.record.descriptor)) {
          // A bridge keeps the concrete method's name. Without a JAR, an overload can
          // still identify an omitted override unless the destination lists the bridge.
          if (hasHierarchy || [...descriptors].some(descriptor =>
            record.index.records.has(buildSymbolKey({ ...row, descriptor }))
          )) {
            mapped = mapped.filter(item =>
              item.name === row.name || item.owner !== row.owner || !item.descriptor || !descriptors.has(item.descriptor)
            );
          }
        }
        // An overload can have another name in the next namespace, where the wanted
        // descriptor belongs to an unrelated method. Callers check the last hop.
        const wanted = descriptors && qualifiedOnly && index < path.length - 2
          ? mapped.filter((item) => item.descriptor && descriptors.has(item.descriptor))
          : [];
        for (const item of wanted.length ? wanted : mapped) {
          if (diagnosticFilter && !qualifiedOnly && !diagnosticFilter(item)) continue;
          const mappedRecord: MappingSymbolRecord = {
            kind: item.kind,
            symbol: item.symbol,
            owner: item.owner,
            name: item.name,
            descriptor: item.descriptor
          };
          const mappedKey = buildSymbolKey(mappedRecord);
          const rank = MATCH_RANK[item.matchKind];
          const composedConfidence = candidate.confidence * item.confidence;
          const existing = next.get(mappedKey);
          if (
            !existing ||
            composedConfidence > existing.confidence ||
            (composedConfidence === existing.confidence && rank > existing.rank)
          ) {
            next.set(mappedKey, {
              key: mappedKey,
              record: mappedRecord,
              matchKind: item.matchKind,
              confidence: composedConfidence,
              rank
            });
          }
        }
      }

      current = next;
      if (current.size === 0) {
        return [];
      }
    }

    return [...current.values()]
      .sort((left, right) => {
        if (right.confidence !== left.confidence) {
          return right.confidence - left.confidence;
        }
        if (right.rank !== left.rank) {
          return right.rank - left.rank;
        }
        return left.record.symbol.localeCompare(right.record.symbol);
      })
      .slice(0, MAX_CANDIDATES)
      .map((item) => ({
        symbol: item.record.symbol,
        matchKind: item.matchKind,
        confidence: Number(item.confidence.toFixed(6)),
        kind: item.record.kind,
        owner: item.record.owner,
        name: item.record.name,
        descriptor: item.record.descriptor
      }));
  }

  /**
   * The owner names that a query owner is allowed to appear under once candidates have
   * been projected along `path`.
   *
   * The query owner arrives in the SOURCE namespace while `mapCandidatesAlongPath`
   * hands back records whose `owner` is the declaring class in the TARGET namespace
   * (both parsers build member records with `createMethodSymbolRecord(<owner in that
   * namespace>, ...)`), so the two are only comparable after the owner itself has been
   * carried along the same path. Projecting the owner as a class record through
   * `mapCandidatesAlongPath` is that carriage, and it is the same mechanism
   * `projectMethodDescriptorToTarget` already uses for class references inside a
   * descriptor.
   *
   * `simple-name` class matches are excluded on purpose: they mean "some other class
   * that happens to share this simple name", which is exactly the foreign-owner noise
   * the strict filter exists to remove. The source-namespace name is kept as an
   * accepted alias so an owner that the mapping does not rename still matches itself.
   */
  private acceptedOwnersAlongPath(
    graph: LoadedGraph,
    path: SourceMapping[],
    owner: string
  ): Set<string> {
    const accepted = new Set<string>([normalizeMappedSymbolOutput(owner)]);
    for (const candidate of this.mapCandidatesAlongPath(graph, path, createClassSymbolRecord(owner), "none")) {
      if (candidate.kind !== "class" || !isExactAtEveryHop(candidate)) {
        continue;
      }
      accepted.add(normalizeMappedSymbolOutput(candidate.symbol));
    }
    return accepted;
  }

  /**
   * The descriptor forms a stored record may legitimately carry for a query written
   * in `sourceMapping` coordinates: the caller's own descriptor, the target-space
   * projection, and the projection into each base namespace.
   *
   * Tiny v2 writes one descriptor per method row, in the file's FIRST namespace, and
   * shares it across every column. A merged Loom rendering puts that in obfuscated
   * coordinates, but a workspace whose `official intermediary` and `intermediary named`
   * mappings are SEPARATE files leaves the last hop's record carrying an
   * intermediary-coordinate descriptor, which an obfuscated-only accepted set rejected
   * as `not_found`. Projecting along every reachable base namespace is the same rule
   * `checkSymbolExists` applies.
   */
  private acceptedDescriptorForms(
    graph: LoadedGraph,
    sourceMapping: SourceMapping,
    descriptor: string,
    targetDescriptor: string
  ): Set<string> {
    const accepted = new Set<string>([descriptor, targetDescriptor]);
    for (const baseNamespace of ["obfuscated", "intermediary"] as const) {
      if (sourceMapping === baseNamespace) {
        continue;
      }
      const projectionPath = namespacePath(graph, sourceMapping, baseNamespace);
      if (!projectionPath) {
        continue;
      }
      accepted.add(
        this.projectMethodDescriptorToTarget(graph, projectionPath, descriptor).descriptor
      );
    }
    return accepted;
  }

  /** The forms in which mapping files can store a row's descriptor: Tiny rows use obfuscated or intermediary names. */
  private storedDescriptorForms(graph: LoadedGraph, path: SourceMapping[], stored: string): Set<string> {
    const forms = new Set([stored]);
    for (const from of [path[0]!, "obfuscated", "intermediary"] as const) {
      for (const to of ["obfuscated", "intermediary", path.at(-1)!] as const) {
        const projection = from === to ? undefined : namespacePath(graph, from, to);
        if (projection) forms.add(this.projectMethodDescriptorToTarget(graph, projection, stored).descriptor);
      }
    }
    return forms;
  }

  private projectMethodDescriptorToTarget(
    graph: LoadedGraph,
    path: SourceMapping[],
    descriptor: string
  ): DescriptorProjection & { unprojected: Set<string> } {
    let hadClassReferences = false;
    let complete = true;
    const unprojected = new Set<string>();
    // Class-to-class projection depends only on (graph, path, internalName) — not on
    // the descriptor — so memoize it on the graph and share it across every member
    // lookup on this graph instead of rebuilding a fresh cache per call. A `null`
    // entry memoizes an unmapped/ambiguous class so a repeat reference stays
    // `complete=false` without recomputing.
    const projectionKey = path.join(">");
    const classProjectionCache = graph.classProjectionCache;

    const projectedDescriptor = descriptor.replace(/L([^;]+);/g, (fullMatch, internalName: string) => {
      hadClassReferences = true;
      const cacheKey = `${projectionKey}\0${internalName}`;
      const cached = classProjectionCache.get(cacheKey);
      if (cached !== undefined) {
        if (cached === null) {
          complete = false;
          unprojected.add(internalName);
          return fullMatch;
        }
        return `L${cached};`;
      }

      this.classProjectionComputes += 1;
      // Only a qualified match at every hop translates a class. A simple-name match is
      // some other class that shares the name (`java/nio/file/Path` would become
      // Minecraft's pathfinding `Path`), so a class without a qualified match is left as
      // written — which is right for JDK and library types — and counts as unprojected.
      const projectedClassCandidates = this
        .mapCandidatesAlongPath(graph, path, createClassSymbolRecord(internalName.replace(/\//g, ".")), "none")
        .filter((candidate) => candidate.kind === "class" && isExactAtEveryHop(candidate));
      if (projectedClassCandidates.length !== 1) {
        complete = false;
        unprojected.add(internalName);
        classProjectionCache.set(cacheKey, null);
        return fullMatch;
      }

      const projectedInternalName = projectedClassCandidates[0]!.symbol.replace(/\./g, "/");
      classProjectionCache.set(cacheKey, projectedInternalName);
      return `L${projectedInternalName};`;
    });

    return {
      descriptor: projectedDescriptor,
      hadClassReferences,
      complete,
      unprojected
    };
  }

  private provenanceForPath(
    graph: LoadedGraph,
    path: SourceMapping[]
  ): MappingLookupProvenance | undefined {
    if (path.length <= 1) {
      return undefined;
    }
    const first = graph.pairs.get(pairKey(path[0], path[1]));
    if (!first) {
      return undefined;
    }
    return {
      source: first.source,
      mappingArtifact: first.mappingArtifact,
      version: graph.version,
      priority: graph.priority
    };
  }

  /**
   * Probe the mapping graph health for a given version.
   *
   * `tinyMappingsAvailable` reports whether Tiny is sufficient for the
   * request: `true` when Tiny is not required (obfuscated/mojang) or is
   * loaded, `false` only when intermediary/yarn was requested and Tiny is
   * unavailable.
   */
  async checkMappingHealth(input: {
    version: string;
    requestedMapping: SourceMapping;
    forMixinValidation?: boolean;
    sourcePriority?: MappingSourcePriority;
    gradleUserHome?: string;
    /**
     * The project the caller's later lookups pass, so the probe loads the graph
     * those lookups use instead of a second one keyed by the working directory.
     */
    projectPath?: string;
  }): Promise<{
    usedLoomMappings?: boolean;
    mojangMappingsAvailable: boolean;
    tinyMappingsAvailable: boolean;
    memberRemapAvailable: boolean;
    degradations: string[];
  }> {
    const priority = mappingPriorityFromInput(this.config.mappingSourcePriority, input.sourcePriority);
    const degradations: string[] = [];

    const needsTinyMappings = input.requestedMapping === "intermediary" || input.requestedMapping === "yarn";
    const noLoom = input.forMixinValidation ? { usedLoomMappings: false } : {};

    if (isUnobfuscatedVersion(input.version)) {
      const requestFulfillable =
        input.requestedMapping === "obfuscated" || input.requestedMapping === "mojang";
      if (!requestFulfillable) {
        degradations.push(
          `Version ${input.version} is unobfuscated; ${input.requestedMapping} mappings are not applicable.`
        );
      }
      return {
        ...noLoom,
        mojangMappingsAvailable: true,
        tinyMappingsAvailable: !needsTinyMappings,
        memberRemapAvailable: requestFulfillable,
        degradations
      };
    }

    let graph: LoadedGraph;
    try {
      graph = await this.loadGraph(
        input.version,
        priority,
        graphModeForMappings(input.requestedMapping),
        input.projectPath,
        input.gradleUserHome,
        input.forMixinValidation && needsTinyMappings
      );
    } catch {
      return {
        ...noLoom,
        mojangMappingsAvailable: false,
        tinyMappingsAvailable: !needsTinyMappings,
        // Obfuscated requests never need a remap path (the target is already
        // obfuscated), same as the loaded-graph branch below — a failed graph
        // load does not degrade an obfuscated request's remap availability.
        memberRemapAvailable: input.requestedMapping === "obfuscated",
        degradations: ["Mapping graph could not be loaded."]
      };
    }

    const mojangAvailable = graph.pairs.get("obfuscated->mojang")?.source === "mojang-client-mappings";
    const tinyAvailable = !needsTinyMappings || graph.recordsByTarget.has(input.requestedMapping);

    if (!mojangAvailable) {
      degradations.push("Mojang client mappings are not available for this version.");
    }
    if (!tinyAvailable) {
      const warning = input.requestedMapping === "yarn" ? missingYarnWarning(graph) : undefined;
      degradations.push(warning ?? `No ${input.requestedMapping} tiny mappings were found for this version.`);
    }

    // Check if member remap path exists (requestedMapping → obfuscated)
    let memberRemapAvailable = false;
    if (input.requestedMapping === "obfuscated") {
      memberRemapAvailable = true;
    } else {
      const path = namespacePath(graph, input.requestedMapping, "obfuscated");
      memberRemapAvailable = path != null && path.length > 1;
      if (tinyAvailable && !memberRemapAvailable) {
        degradations.push(`No mapping path from ${input.requestedMapping} to obfuscated; member remap will fail.`);
      }
    }

    return {
      ...(needsTinyMappings
        ? { usedLoomMappings: [...graph.pairs.values()].some(pair => pair.source === "loom-cache") }
        : noLoom),
      mojangMappingsAvailable: mojangAvailable,
      tinyMappingsAvailable: tinyAvailable,
      memberRemapAvailable,
      degradations
    };
  }

  private async loadGraph(
    version: string,
    priority: MappingSourcePriority,
    request: GraphLoadMode | "with-yarn",
    projectPath?: string,
    gradleUserHome?: string,
    retainForValidation = false
  ): Promise<LoadedGraph> {
    assertVersionPathSegment(version);
    // Yarn demand changes the work to do on the graph, never the cache key.
    const mode = request === "with-yarn" ? "full" : request;
    // Only full graphs read project or Gradle caches. Mojang's client
    // mappings are version-wide, including while a graph is being built.
    const effectiveProjectPath = mode === "full" ? effectiveLoomSearchProjectPath(projectPath) : undefined;
    const effectiveGradleUserHome = mode === "full" ? resolveGradleUserHomePath(gradleUserHome) : undefined;
    const cacheKey = `${version}|${priority}|${mode}|${effectiveProjectPath ?? ""}|${effectiveGradleUserHome ?? ""}`;
    const workKey = `mapping-graph\0${cacheKey}`;
    const { graph, cached, retained } = await shareWithinCall(workKey, async () => {
      const entry = this.graphCache.get(cacheKey);
      if (entry) {
        this.graphCache.delete(cacheKey);
        this.graphCache.set(cacheKey, entry);
        return { graph: entry.graph, cached: true, retained: retainForValidation };
      }
      let building = this.buildLocks.get(cacheKey);
      if (!building) {
        building = this.inGraphBuildTurn(() =>
          this.buildGraph(version, priority, mode, effectiveProjectPath, effectiveGradleUserHome)
        ).then(built => {
          if (!built.transient) {
            this.graphCache.set(cacheKey, { graph: built, estimatedBytes: estimateGraphRetainedBytes(built) });
            this.trimGraphCache(cacheKey);
          }
          return built;
        }).finally(() => this.buildLocks.delete(cacheKey));
        this.buildLocks.set(cacheKey, building);
      }
      return { graph: await building, cached: false, retained: retainForValidation };
    });

    const supplement = graph.yarnSupplement;
    // Remember a cold Maven failure even if the first item only needed intermediary.
    // A validation batch alternates between at most two Tiny graphs. Its
    // health probes keep those graphs usable even if one evicts the other.
    if (!retained && !graph.transient && (cached || !supplement?.retryMaven)) forgetWithinCall(workKey);
    if (request === "with-yarn" && supplement) {
      await shareWithinCall(supplement, async () => {
        const sources: Array<"loom-cache" | "maven"> = [];
        if (supplement.next) sources.push(supplement.next);
        if (cached && supplement.retryMaven) sources.push("maven");
        if (sources.length) {
          supplement.pending ??= this.supplementYarn(graph, cacheKey, sources, effectiveProjectPath, effectiveGradleUserHome)
            .finally(() => { supplement.pending = undefined; });
        }
        await supplement.pending;
      });
    }
    return graph;
  }

  private async supplementYarn(
    graph: LoadedGraph,
    cacheKey: string,
    sources: Array<"loom-cache" | "maven">,
    projectPath?: string,
    gradleUserHome?: string
  ): Promise<void> {
    const supplement = graph.yarnSupplement!;
    for (const source of sources) {
      const maven = source === "maven" ? await this.loadTinyPairsFromMaven(graph.version, graph) : undefined;
      await this.inGraphBuildTurn(async () => {
        if (graph.yarnSupplement !== supplement) return;
        const loaded = maven ?? await this.loadTinyPairsFromLoom(
          graph.version, projectPath, gradleUserHome, graph.pairs.get("obfuscated->mojang")?.index
        );
        supplement.next = undefined;
        if (loaded.mojangNamed) graph.mojangNamed = true;
        if (source === "maven") supplement.retryMaven = loaded.yarnTransient;
        if (!suppliesYarn(loaded.pairs)) return;

        this.mergePairs(graph.pairs, loaded.pairs, source, loaded.mappingArtifact);
        if (source === "maven") {
          graph.warnings = graph.warnings.filter(warning => warning !== tinyFallbackWarning(graph.version, "loom-cache"));
        }
        graph.yarnWarnings = loaded.warnings;
        completeTinyPairs(graph);
        refreshGraph(graph);
        graph.yarnSupplement = undefined;
        const cached = this.graphCache.get(cacheKey);
        if (cached?.graph === graph) {
          this.clearVersionResolutions(graph.version);
          cached.estimatedBytes = estimateGraphRetainedBytes(graph);
          this.trimGraphCache(cacheKey);
        }
      });
      if (graph.yarnSupplement !== supplement) return;
    }
    if (!supplement.retryMaven) graph.yarnSupplement = undefined;
  }

  private async inGraphBuildTurn<T>(build: () => Promise<T>): Promise<T> {
    const previousBuild = this.graphBuildTurn;
    let giveTurnBack!: () => void;
    this.graphBuildTurn = new Promise<void>((resolve) => {
      giveTurnBack = resolve;
    });
    await previousBuild;
    try {
      return await build();
    } finally {
      giveTurnBack();
    }
  }

  private async buildGraph(
    version: string,
    priority: MappingSourcePriority,
    mode: GraphLoadMode,
    projectPath?: string,
    gradleUserHome?: string
  ): Promise<LoadedGraph> {
    if (isUnobfuscatedVersion(version)) {
      return {
        version,
        priority,
        pairs: new Map(),
        adjacency: new Map(),
        pathCache: new Map(),
        recordsByTarget: new Map(),
        exactRecordIndex: new Map(),
        classProjectionCache: new Map(),
        // No warning sentence: consumers surface this as the structured
        // mappingContext.unobfuscatedRuntime flag instead.
        unobfuscatedRuntime: true,
        warnings: []
      };
    }

    const graph: LoadedGraph = {
      version,
      priority,
      pairs: new Map(),
      adjacency: new Map(),
      pathCache: new Map(),
      recordsByTarget: new Map(),
      exactRecordIndex: new Map(),
      classProjectionCache: new Map(),
      warnings: []
    };

    try {
      const mojangLoad = await this.loadMojangPairs(version);
      graph.warnings.push(...mojangLoad.warnings);
      if (mojangLoad.transient) graph.transient = true;
      this.mergePairs(graph.pairs, mojangLoad.pairs, "mojang-client-mappings", mojangLoad.mappingArtifact);
    } catch (error) {
      // A full graph can serve Tiny-only requests. Joined callers that do
      // need Mojang names still receive the original transport error.
      if (mode !== "full" || !isAppError(error) || error.code !== ERROR_CODES.REPO_FETCH_FAILED) throw error;
      graph.mojangFailure = error;
      graph.transient = true;
      graph.warnings.push("Failed to download Mojang client mappings. Only Tiny mappings are available for this lookup.");
    }

    if (mode === "full") {
      let tinyLoaded = false;
      // The graph is marked transient by the source that supplies pairs, or by
      // any attempted source when none does; a transient source that a later
      // source answers for leaves the graph cacheable.
      let attemptedTinyTransient = false;
      const deferredTinyWarnings: string[] = [];
      const sources = mappingSourceOrder(priority);
      let retryMaven = false;
      for (const [position, source] of sources.entries()) {
        const tinyLoad =
          source === "loom-cache"
            ? await this.loadTinyPairsFromLoom(version, projectPath, gradleUserHome, graph.pairs.get("obfuscated->mojang")?.index)
            : await this.loadTinyPairsFromMaven(version);
        if (tinyLoad.mojangNamed) graph.mojangNamed = true;
        if (tinyLoad.yarnTransient) retryMaven = true;
        if (tinyLoad.pairs.size === 0) {
          deferredTinyWarnings.push(...tinyLoad.warnings);
          if (tinyLoad.transient) {
            attemptedTinyTransient = true;
          }
          continue;
        }

        tinyLoaded = true;
        if (tinyLoad.transient) {
          graph.transient = true;
        }
        this.mergePairs(graph.pairs, tinyLoad.pairs, source, tinyLoad.mappingArtifact);
        completeTinyPairs(graph);
        if (!suppliesYarn(tinyLoad.pairs)) {
          const next = sources[position + 1];
          if (next || retryMaven) graph.yarnSupplement = { next, retryMaven };
        }
        graph.warnings.push(...tinyLoad.warnings);
        if (deferredTinyWarnings.length > 0) {
          graph.warnings.push(tinyFallbackWarning(version, source));
        }
        break;
      }

      if (!tinyLoaded) {
        if (graph.mojangFailure) throw graph.mojangFailure;
        graph.warnings.push(...deferredTinyWarnings);
        graph.warnings.push("No intermediary/yarn tiny mappings were found for this version.");
        if (attemptedTinyTransient) {
          graph.transient = true;
        }
      }
    }

    refreshGraph(graph);
    return graph;
  }

  private mergePairs(
    target: Map<PairKey, PairRecord>,
    source: Map<PairKey, DirectionIndex>,
    pairSource: MappingLookupSource,
    mappingArtifact: string
  ): void {
    for (const [key, incoming] of source.entries()) {
      const existing = target.get(key);
      if (!existing) {
        target.set(key, {
          index: incoming,
          source: pairSource,
          mappingArtifact
        });
        continue;
      }
      if (existing.source !== pairSource) {
        continue;
      }
      mergeDirectionIndexes(existing.index, incoming);
    }
  }

  private async loadMojangPairs(version: string): Promise<MappingLoaderResult> {
    return loadMojangPairs(this.loaderDeps(), version);
  }

  private async loadTinyPairsFromLoom(
    version: string,
    projectPath?: string,
    gradleUserHome?: string,
    official?: DirectionIndex
  ): Promise<MappingLoaderResult> {
    return loadTinyPairsFromLoom(version, projectPath, gradleUserHome, official);
  }

  private async loadTinyPairsFromMaven(version: string, supplementFor?: LoadedGraph): Promise<MappingLoaderResult> {
    // Cold builds already hold the turn. Supplements only take it to parse a downloaded jar.
    return loadTinyPairsFromMaven(
      this.loaderDeps(),
      version,
      supplementFor?.pairs.has("obfuscated->intermediary"),
      supplementFor ? path => this.inGraphBuildTurn(() => parseTinyFromJar(path)) : undefined
    );
  }

  private loaderDeps(): MappingLoaderDeps {
    return {
      config: this.config,
      fetchFn: this.fetchFn,
      versionService: this.versionService
    };
  }

  // Evicts least recently used graphs, never the one just inserted, until both
  // the entry-count cap and the size budget hold. The sum uses the estimates
  // recorded at build time, not the live heap: used_heap_size still counts the
  // garbage of graphs evicted a moment ago and would evict far too much.
  private trimGraphCache(insertedKey: string): void {
    const maxEntries = Math.max(1, this.config.maxMappingGraphCache ?? 16);
    let estimatedBytes = 0;
    for (const entry of this.graphCache.values()) {
      estimatedBytes += entry.estimatedBytes;
    }
    for (const [key, entry] of this.graphCache) {
      if (this.graphCache.size <= maxEntries && estimatedBytes <= this.graphCacheBudgetBytes) {
        return;
      }
      if (key === insertedKey) {
        continue;
      }
      this.graphCache.delete(key);
      estimatedBytes -= entry.estimatedBytes;
    }
  }

  // Note: in-flight buildLocks may re-populate graphCache after release.
  // Resolution cache entries created by concurrent findMapping() calls may also
  // survive this invalidation. Both are bounded by TTL (5 min) and will expire
  // naturally. A full epoch-based invalidation would add complexity for a rare
  // user-initiated operation (manage-cache).
  releaseGraphCacheEntry(version: string, sourcePriority?: MappingSourcePriority): void {
    const normalizedVersion = version.trim();
    if (!normalizedVersion) {
      return;
    }
    const priority = mappingPriorityFromInput(this.config.mappingSourcePriority, sourcePriority);
    const prefix = `${normalizedVersion}|${priority}|`;
    for (const key of this.graphCache.keys()) {
      if (key.startsWith(prefix)) {
        this.graphCache.delete(key);
      }
    }
    this.clearVersionResolutions(normalizedVersion);
  }

  private clearVersionResolutions(version: string): void {
    const resolutionPrefix = `${version}\0`;
    for (const key of this.resolutionCache.keys()) {
      if (key.startsWith(resolutionPrefix)) {
        this.resolutionCache.delete(key);
      }
    }
  }

  private buildResolutionCacheKey(
    version: string,
    input: FindMappingInput,
    querySymbol: SymbolReference,
    effectiveSignatureMode: "exact" | "name-only"
  ): string {
    return [
      version,
      input.kind,
      querySymbol.symbol,
      querySymbol.descriptor ?? "",
      input.sourceMapping,
      input.targetMapping,
      input.sourcePriority ?? "",
      effectiveLoomSearchProjectPath(input.projectPath) ?? "",
      resolveGradleUserHomePath(input.gradleUserHome),
      effectiveSignatureMode,
      String(input.maxCandidates ?? ""),
      JSON.stringify(input.disambiguation ?? "")
    ].join("\0");
  }

  private trimResolutionCache(): void {
    if (this.resolutionCache.size <= MappingService.RESOLUTION_CACHE_MAX) return;
    const now = Date.now();
    for (const [key, entry] of this.resolutionCache) {
      if (now - entry.cachedAt > MappingService.RESOLUTION_CACHE_TTL_MS) {
        this.resolutionCache.delete(key);
      }
    }
    while (this.resolutionCache.size > MappingService.RESOLUTION_CACHE_MAX) {
      const firstKey = this.resolutionCache.keys().next().value;
      if (firstKey !== undefined) this.resolutionCache.delete(firstKey);
    }
  }
}

// ---------------------------------------------------------------------------
// Standalone: Tiny v2 mapping file resolution for remapping
// ---------------------------------------------------------------------------

const FABRIC_MAVEN = "https://maven.fabricmc.net";

async function extractTinyFromJar(
  jarPath: string,
  outputPath: string
): Promise<boolean> {
  const matchedEntries = await collectMatchedJarEntriesAsUtf8(
    jarPath,
    (entry) => entry === "mappings/mappings.tiny" || entry.toLowerCase().endsWith(".tiny"),
    { maxEntries: 1 }
  );
  const tinyEntry = matchedEntries[0];
  if (!tinyEntry) {
    return false;
  }

  await mkdir(dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tempPath, tinyEntry.content, "utf8");
  await rename(tempPath, outputPath);
  return true;
}

/**
 * How long a resolved yarn build coordinate is trusted before re-checking the
 * Fabric Maven metadata for a newer build. Within this window, resolving a yarn
 * tiny is zero-network (it reuses the recorded coordinate); after it expires the
 * next resolve does ONE metadata fetch. This fence keeps the metadata fetch off
 * the remap cache-hit fast path while still picking up new yarn builds.
 */
const YARN_METADATA_TTL_MS = 24 * 60 * 60 * 1000;

type YarnCoordinateMeta = { coordinate: string; fetchedAt: number };

function yarnMetaPath(cacheDir: string, version: string): string {
  return join(cacheDir, "mappings", "yarn", `${version}.meta.json`);
}

function yarnCoordinateTinyPath(cacheDir: string, coordinate: string): string {
  return join(cacheDir, "mappings", "yarn", `${coordinate}.tiny`);
}

function readYarnCoordinateMeta(metaPath: string): YarnCoordinateMeta | undefined {
  if (!existsSync(metaPath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<YarnCoordinateMeta>;
    if (typeof parsed.coordinate === "string" && typeof parsed.fetchedAt === "number") {
      return { coordinate: parsed.coordinate, fetchedAt: parsed.fetchedAt };
    }
  } catch {
    // Corrupt marker -> treat as absent and re-resolve.
  }
  return undefined;
}

function writeYarnCoordinateMeta(metaPath: string, meta: YarnCoordinateMeta): void {
  mkdirSync(dirname(metaPath), { recursive: true });
  writeFileSync(metaPath, JSON.stringify(meta));
}

export type ResolvedTinyMapping = { path: string; coordinate?: string };

/**
 * Resolve and cache a Tiny v2 mapping file for the given Minecraft version.
 *
 * Intermediary is version-keyed (immutable per release). Yarn is coordinate-keyed:
 * Fabric publishes incrementing yarn builds for the same MC version, so the tiny
 * is cached at `mappings/yarn/${coordinate}.tiny` and the newest coordinate is
 * re-checked once per {@link YARN_METADATA_TTL_MS}. The resolved yarn coordinate
 * is returned so callers can key their own caches on the actual mappings used.
 *
 * @param version - Minecraft version (e.g. "1.20.4")
 * @param mapping - "intermediary" or "yarn"
 * @param cacheDir - The application cache directory
 * @param fetchFn - Optional fetch implementation for testing
 * @param options - forceRefresh bypasses the yarn metadata TTL; now overrides the clock (testing)
 * @returns The extracted Tiny v2 path and, for yarn, the resolved build coordinate
 */
export async function resolveTinyMappingFile(
  version: string,
  mapping: "intermediary" | "yarn",
  cacheDir: string,
  fetchFn?: typeof fetch,
  options?: { forceRefresh?: boolean; now?: () => number }
): Promise<ResolvedTinyMapping> {
  assertVersionPathSegment(version);
  const effectiveFetch = fetchFn ?? globalThis.fetch;

  if (mapping === "intermediary") {
    // Intermediary is immutable per MC release: version-keyed cache is correct.
    const cachedTiny = join(cacheDir, "mappings", `${version}-intermediary.tiny`);
    if (existsSync(cachedTiny)) {
      return { path: cachedTiny };
    }

    const url = `${FABRIC_MAVEN}/net/fabricmc/intermediary/${version}/intermediary-${version}-v2.jar`;
    const jarDest = defaultDownloadPath(cacheDir, url);
    const downloaded = await downloadToCache(url, jarDest, {
      fetchFn: effectiveFetch,
      retries: 2,
      timeoutMs: 30_000
    });

    if (!downloaded.ok || !downloaded.path) {
      throw createError({
        code: ERROR_CODES.MAPPING_UNAVAILABLE,
        message: `Failed to download intermediary mappings for ${version}.`,
        details: { version, url }
      });
    }

    const extracted = await extractTinyFromJar(downloaded.path, cachedTiny);
    if (!extracted) {
      throw createError({
        code: ERROR_CODES.MAPPING_UNAVAILABLE,
        message: `No tiny mapping found in intermediary JAR for ${version}.`,
        details: { version, jarPath: downloaded.path }
      });
    }

    return { path: cachedTiny };
  }

  // yarn: coordinate-keyed + metadata-TTL fenced.
  const nowFn = options?.now ?? Date.now;
  const metaPath = yarnMetaPath(cacheDir, version);
  const existingMeta = readYarnCoordinateMeta(metaPath);

  // Within-TTL fast path: reuse the recorded coordinate with zero network.
  if (!options?.forceRefresh && existingMeta && nowFn() - existingMeta.fetchedAt < YARN_METADATA_TTL_MS) {
    const cachedCoordTiny = yarnCoordinateTinyPath(cacheDir, existingMeta.coordinate);
    if (existsSync(cachedCoordTiny)) {
      return { path: cachedCoordTiny, coordinate: existingMeta.coordinate };
    }
  }

  const yarnCoordinates = await fetchYarnCoordinates(effectiveFetch, FABRIC_MAVEN, version, [], 30_000);

  // Network fallback: the metadata fetch failed/empty (fetchYarnCoordinates
  // swallows errors and returns the empty fallback). Serve the last-known-good
  // coordinate rather than failing, so a transient Fabric Maven outage after TTL
  // expiry does not break cache hits.
  if (yarnCoordinates.length === 0) {
    if (existingMeta) {
      const cachedCoordTiny = yarnCoordinateTinyPath(cacheDir, existingMeta.coordinate);
      if (existsSync(cachedCoordTiny)) {
        return { path: cachedCoordTiny, coordinate: existingMeta.coordinate };
      }
    }
    throw createError({
      code: ERROR_CODES.MAPPING_UNAVAILABLE,
      message: `No yarn builds found for Minecraft ${version}.`,
      details: { version }
    });
  }

  for (const coordinate of yarnCoordinates) {
    const coordTiny = yarnCoordinateTinyPath(cacheDir, coordinate);
    if (existsSync(coordTiny)) {
      // Already have this build's tiny; just refresh the TTL marker.
      writeYarnCoordinateMeta(metaPath, { coordinate, fetchedAt: nowFn() });
      return { path: coordTiny, coordinate };
    }

    const url = `${FABRIC_MAVEN}/net/fabricmc/yarn/${coordinate}/yarn-${coordinate}-v2.jar`;
    const jarDest = defaultDownloadPath(cacheDir, url);
    const downloaded = await downloadToCache(url, jarDest, {
      fetchFn: effectiveFetch,
      retries: 2,
      timeoutMs: 30_000
    });

    if (!downloaded.ok || !downloaded.path) {
      continue;
    }

    const extracted = await extractTinyFromJar(downloaded.path, coordTiny);
    if (extracted) {
      // Ordering matters: the tiny exists before the marker is written, so a
      // crash never leaves a TTL-valid marker pointing at a missing tiny.
      writeYarnCoordinateMeta(metaPath, { coordinate, fetchedAt: nowFn() });
      return { path: coordTiny, coordinate };
    }
  }

  throw createError({
    code: ERROR_CODES.MAPPING_UNAVAILABLE,
    message: `Failed to download yarn mappings for ${version}.`,
    details: { version, triedCoordinates: yarnCoordinates }
  });
}
