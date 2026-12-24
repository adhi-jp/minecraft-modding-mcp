/**
 * Internal types shared between the MappingService class and the parser
 * modules under `src/mapping/parsers/`. Public mapping API types live in
 * `src/mapping-service.ts`; this file is intentionally limited to types
 * the parsers need to operate on indexes.
 */

import type { SourceMapping } from "../types.js";

export type PairKey = `${SourceMapping}->${SourceMapping}`;

export type MappingSymbolKind = "class" | "field" | "method";

export type MappingSymbolRecord = {
  kind: MappingSymbolKind;
  symbol: string;
  owner?: string;
  name: string;
  descriptor?: string;
};

// A lookup usually has one target. A one-element tuple preserves iteration
// order without allocating a Set until a second distinct target appears.
export type LookupTargets = readonly [string] | Set<string>;

export type DirectionIndex = {
  /** A partial Tiny load can supply rows but cannot prove omissions. */
  incomplete?: boolean;
  exact: Map<string, LookupTargets>;
  /** Bare names, built by `getSimpleLookup` when a lookup first needs them. */
  simple?: Map<string, LookupTargets>;
  records: Map<string, MappingSymbolRecord>;
};

/**
 * O(1) exact-lookup index over a single target namespace's records, used by
 * existence checks. `byKey` is keyed by `kind|owner|name` (owner empty for
 * classes, which key on their FQCN symbol); `classBySimpleName` resolves the
 * auto-class short-name path. Values are arrays so callers can still tell a
 * unique match (resolved) from multiple (ambiguous).
 */
export type ExactRecordIndex = {
  byKey: Map<string, MappingSymbolRecord[]>;
  classBySimpleName: Map<string, MappingSymbolRecord[]>;
  membersByOwner: Map<string, MappingSymbolRecord[]>;
  unnamedMembers?: (owner: string, kind?: "field" | "method", name?: string) => MappingSymbolRecord[];
};

export type MappingLookupSource = "loom-cache" | "maven" | "mojang-client-mappings";

export type PairRecord = {
  index: DirectionIndex;
  source: MappingLookupSource;
  mappingArtifact: string;
};

export const MATCH_RANK = {
  exact: 3,
  normalized: 2,
  "simple-name": 1
} as const;
export const DESCRIPTOR_FALLBACK_CONFIDENCE = 0.85;
export const MAX_CANDIDATES = 200;

export type MatchRankKey = keyof typeof MATCH_RANK;

export type GraphLoadMode = "full" | "obfuscated-mojang-only";

export type CandidateAccumulator = {
  key: string;
  record: MappingSymbolRecord;
  matchKind: import("./types.js").MappingMatchKind;
  confidence: number;
  rank: number;
};

export type LoadedGraph = {
  /** Intermediary declarations omitted from Yarn, grouped by Yarn owner. */
  unnamedYarnMembers?: Map<string, MappingSymbolRecord[]>;
  mojangNamed?: boolean;
  /** A truncated supplement affects only requests that use its Yarn rows. */
  yarnWarnings?: string[];
  /** Remaining work for Yarn callers sharing this graph. */
  yarnSupplement?: {
    next?: "loom-cache" | "maven";
    retryMaven?: boolean;
    pending?: Promise<void>;
  };
  /** A shared Tiny graph may still be usable when the client mapping download failed. */
  mojangFailure?: import("../errors.js").AppError;
  version: string;
  /**
   * True when the runtime already uses deobfuscated names, so the graph is
   * deliberately empty. Surfaces on outputs as
   * mappingContext.unobfuscatedRuntime instead of a per-response warning
   * sentence.
   */
  unobfuscatedRuntime?: boolean;
  priority: import("../types.js").MappingSourcePriority;
  pairs: Map<PairKey, PairRecord>;
  adjacency: Map<import("../types.js").SourceMapping, import("../types.js").SourceMapping[]>;
  pathCache: Map<PairKey, import("../types.js").SourceMapping[] | undefined>;
  recordsByTarget: Map<import("../types.js").SourceMapping, MappingSymbolRecord[]>;
  /**
   * Graph-scoped, lazily-built exact-lookup indexes keyed by target namespace.
   * Populated on first existence check for a namespace; dies with graph eviction.
   */
  exactRecordIndex: Map<import("../types.js").SourceMapping, ExactRecordIndex>;
  /**
   * Graph-scoped cache of class-to-class descriptor projections, keyed by
   * `path.join(">") + NUL + internalName`. Value is the projected internal name,
   * or `null` to memoize an unmapped/ambiguous class. Shared across all member
   * lookups on this graph; dies with graph eviction.
   */
  classProjectionCache: Map<string, string | null>;
  warnings: string[];
  /**
   * True when a mapping source failed transiently while this graph was built.
   * The graph is still returned to its callers but is not cached, so the next
   * lookup builds it again.
   */
  transient?: boolean;
};
