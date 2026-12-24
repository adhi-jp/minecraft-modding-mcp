import { ERROR_CODES, createError } from "../errors.js";
import { normalizeOptionalProjectPath } from "../gradle-paths.js";
import type { MappingSourcePriority, SourceMapping } from "../types.js";
import type {
  CandidateAccumulator,
  DirectionIndex,
  ExactRecordIndex,
  GraphLoadMode,
  LoadedGraph,
  LookupTargets,
  MappingLookupSource,
  MappingSymbolRecord,
  MatchRankKey,
  PairKey,
  PairRecord
} from "./internal-types.js";
import {
  DESCRIPTOR_FALLBACK_CONFIDENCE,
  MATCH_RANK,
  MAX_CANDIDATES
} from "./internal-types.js";
import type {
  ClassApiMatrixKind,
  DescriptorProjection,
  MappingLookupCandidate,
  ResolutionCandidate,
  SymbolQueryInput,
  SymbolReference
} from "./types.js";
import {
  createClassSymbolRecord,
  createFieldSymbolRecord,
  createMethodSymbolRecord,
  getSimpleLookup,
  normalizeLookupKey,
  normalizeMappedSymbolOutput
} from "./parsers/symbol-records.js";
import { pairKey } from "./parsers/normalize.js";
import { yarnMember } from "./unnamed-members.js";

// Re-export descriptor-related types and constants for downstream consumers.
export type { DescriptorProjection };
export { MAX_CANDIDATES };

function addCandidates(
  target: Map<string, CandidateAccumulator>,
  index: DirectionIndex,
  symbols: LookupTargets | undefined,
  kind: MatchRankKey,
  confidence: number
): void {
  if (!symbols) {
    return;
  }

  const rank = MATCH_RANK[kind];
  for (const key of symbols) {
    const record = index.records.get(key);
    if (!record) {
      continue;
    }
    const current = target.get(key);
    if (!current || rank > current.rank || (rank === current.rank && confidence > current.confidence)) {
      target.set(key, {
        key,
        record,
        matchKind: kind,
        confidence,
        rank
      });
    }
  }
}

export function lookupCandidates(
  index: DirectionIndex,
  query: MappingSymbolRecord,
  qualifiedOnly = false,
  simpleCache?: Map<string, CandidateAccumulator[]>,
  diagnosticFilter?: (record: MappingSymbolRecord) => boolean
): MappingLookupCandidate[] {
  const trimmedQuery = query.symbol.trim();
  const collected = new Map<string, CandidateAccumulator>();

  addCandidates(collected, index, index.exact.get(trimmedQuery), "exact", 1);

  const normalized = normalizeLookupKey(trimmedQuery);
  if (normalized !== trimmedQuery) {
    addCandidates(collected, index, index.exact.get(normalized), "normalized", 0.9);
  }

  if (query.kind === "method" && query.owner && query.descriptor) {
    const descriptorlessKey = normalizeMappedSymbolOutput(`${query.owner}.${query.name}`);
    addCandidates(
      collected,
      index,
      index.exact.get(descriptorlessKey),
      "normalized",
      DESCRIPTOR_FALLBACK_CONFIDENCE
    );
  }

  const matches = rankedCandidates(collected, query.kind);
  if (!qualifiedOnly && matches.length < MAX_CANDIDATES) {
    const cacheKey = `${query.kind} ${query.name}`;
    let simple = simpleCache?.get(cacheKey);
    if (!simple) {
      const bucket = new Map<string, CandidateAccumulator>();
      addCandidates(bucket, index, getSimpleLookup(index).get(query.name), "simple-name", 0.75);
      simple = rankedCandidates(bucket, query.kind, diagnosticFilter);
      simpleCache?.set(cacheKey, simple);
    }

    // Every skipped duplicate already occupies a higher-ranked slot, so the
    // first MAX_CANDIDATES simple matches suffice for every owner.
    for (const candidate of simple) {
      if (!collected.has(candidate.key)) matches.push(candidate);
      if (matches.length === MAX_CANDIDATES) break;
    }
  }

  return matches.map(({ record, matchKind, confidence }) => ({
    symbol: record.symbol,
    matchKind,
    confidence,
    kind: record.kind,
    owner: record.owner,
    name: record.name,
    descriptor: record.descriptor
  }));
}

function rankedCandidates(
  collected: Map<string, CandidateAccumulator>,
  kind: MappingSymbolRecord["kind"],
  filter?: (record: MappingSymbolRecord) => boolean
): CandidateAccumulator[] {
  return [...collected.values()]
    // A lookup answers only with candidates of the query's own kind. The index buckets
    // deliberately mix kinds: `addLookupEntries` registers every method a second time
    // under the descriptorless `owner.name` key that a FIELD's symbol also uses, and
    // `getSimpleLookup` files classes, fields and methods under the same bare name. So
    // a field query could be answered with a same-named method's target name at
    // exact/confidence 1, or with a class that merely shares its simple name. Filtering
    // here — before the MAX_CANDIDATES slice — also keeps wrong-kind rows from crowding
    // the right one out of a busy name's bucket.
    .filter(({ record }) => record.kind === kind && (!filter || filter(record)))
    .sort((left, right) => {
      if (right.confidence !== left.confidence) {
        return right.confidence - left.confidence;
      }
      if (right.rank !== left.rank) {
        return right.rank - left.rank;
      }
      return left.record.symbol.localeCompare(right.record.symbol);
    })
    .slice(0, MAX_CANDIDATES);
}

export function mappingPriorityFromInput(
  configPriority: MappingSourcePriority,
  override: MappingSourcePriority | undefined
): MappingSourcePriority {
  if (override === "loom-first" || override === "maven-first") {
    return override;
  }
  return configPriority;
}

export function mappingSourceOrder(priority: MappingSourcePriority): Array<"loom-cache" | "maven"> {
  if (priority === "maven-first") {
    return ["maven", "loom-cache"];
  }
  return ["loom-cache", "maven"];
}

export function graphModeForMappings(
  sourceMapping: SourceMapping,
  targetMapping?: SourceMapping
): GraphLoadMode | "with-yarn" {
  if (sourceMapping === "yarn" || targetMapping === "yarn") return "with-yarn";
  if (sourceMapping === "intermediary" || targetMapping === "intermediary") return "full";
  return "obfuscated-mojang-only";
}

export function namespacePath(
  graph: LoadedGraph,
  sourceMapping: SourceMapping,
  targetMapping: SourceMapping
): SourceMapping[] | undefined {
  if (sourceMapping === targetMapping) {
    return [sourceMapping];
  }

  const key = pairKey(sourceMapping, targetMapping);
  if (graph.pathCache.has(key)) {
    return graph.pathCache.get(key);
  }

  const { adjacency } = graph;
  const queue: SourceMapping[] = [sourceMapping];
  let queueIndex = 0;
  const parent = new Map<SourceMapping, SourceMapping | undefined>([[sourceMapping, undefined]]);

  while (queueIndex < queue.length) {
    const current = queue[queueIndex] as SourceMapping;
    queueIndex += 1;
    if (current === targetMapping) {
      break;
    }

    const neighbors = adjacency.get(current);
    if (!neighbors) {
      continue;
    }
    for (const neighbor of neighbors) {
      if (parent.has(neighbor)) {
        continue;
      }
      parent.set(neighbor, current);
      queue.push(neighbor);
    }
  }

  if (!parent.has(targetMapping)) {
    graph.pathCache.set(key, undefined);
    return undefined;
  }

  const reversedPath: SourceMapping[] = [];
  let cursor: SourceMapping | undefined = targetMapping;
  while (cursor) {
    reversedPath.push(cursor);
    cursor = parent.get(cursor);
  }
  const path = reversedPath.reverse();
  graph.pathCache.set(key, path);
  return path;
}

export function pathUsesSource(
  pairs: Map<PairKey, PairRecord>,
  path: SourceMapping[],
  source: MappingLookupSource
): boolean {
  for (let index = 0; index < path.length - 1; index += 1) {
    const hop = pairs.get(pairKey(path[index], path[index + 1]));
    if (hop?.source === source) {
      return true;
    }
  }
  return false;
}

export function pathToTransformChain(path: SourceMapping[]): string[] {
  if (path.length <= 1) {
    return [];
  }
  const transform: string[] = [];
  for (let index = 0; index < path.length - 1; index += 1) {
    transform.push(`mapping:${path[index]}->${path[index + 1]}`);
  }
  return transform;
}

export function toLookupCandidate(record: MappingSymbolRecord): MappingLookupCandidate {
  return {
    symbol: record.symbol,
    matchKind: "exact",
    confidence: 1,
    kind: record.kind,
    owner: record.owner,
    name: record.name,
    descriptor: record.descriptor
  };
}

function toSymbolReference(record: MappingSymbolRecord): SymbolReference {
  return {
    kind: record.kind,
    name: record.kind === "class" ? record.symbol : record.name,
    owner: record.kind === "class" ? undefined : record.owner,
    descriptor: record.kind === "method" ? record.descriptor : undefined,
    symbol: record.symbol
  };
}

export function toResolutionCandidate(
  candidate: MappingLookupCandidate
): SymbolReference & Pick<MappingLookupCandidate, "matchKind" | "confidence"> {
  return {
    kind: candidate.kind,
    name: candidate.kind === "class" ? candidate.symbol : candidate.name,
    owner: candidate.kind === "class" ? undefined : candidate.owner,
    descriptor: candidate.kind === "method" ? candidate.descriptor : undefined,
    symbol: candidate.symbol,
    matchKind: candidate.matchKind,
    confidence: candidate.confidence
  };
}

export function invalidInputError(message: string, details: Record<string, unknown>) {
  return createError({
    code: ERROR_CODES.INVALID_INPUT,
    message,
    details
  });
}

function normalizeMemberName(name: string): string {
  const normalized = name.trim();
  if (!normalized || /[\s./()]/.test(normalized)) {
    throw invalidInputError(
      "name must be a simple member name without separators when kind is field or method.",
      {
        name
      }
    );
  }
  return normalized;
}

/**
 * Validate a JVM method descriptor such as `(I)V`, `()Lfoo/Bar;`, `(Lfoo/Bar;[I)V`.
 * Rejects empty strings, missing/mis-positioned parens, empty return type, and invalid base
 * type tokens so "(" or "()" style half-descriptors surface as ERR_INVALID_INPUT instead of
 * being silently accepted.
 */
export function normalizeMethodDescriptor(
  descriptor: string | undefined,
  extraDetails?: Record<string, unknown>
): string {
  const normalized = descriptor?.trim() ?? "";
  if (!normalized || !isValidMethodDescriptor(normalized)) {
    throw invalidInputError("descriptor must be a valid JVM descriptor when kind=method.", {
      descriptor,
      ...extraDetails
    });
  }
  return normalized;
}

const NAME_ONLY_DESCRIPTOR_NEXT_ACTION =
  'Pass the method\'s JVM descriptor, for example "(I)V", or set signatureMode to "name-only" and omit descriptor to match by owner and name.';

export function isValidMethodDescriptor(descriptor: string): boolean {
  if (!descriptor.startsWith("(")) return false;
  const closingIndex = descriptor.indexOf(")");
  if (closingIndex < 0) return false;
  const argsSection = descriptor.slice(1, closingIndex);
  const returnSection = descriptor.slice(closingIndex + 1);
  if (returnSection.length === 0) return false;
  let cursor = 0;
  while (cursor < argsSection.length) {
    const next = consumeFieldType(argsSection, cursor, /*allowVoid*/ false);
    if (next < 0) return false;
    cursor = next;
  }
  const returnEnd = consumeFieldType(returnSection, 0, /*allowVoid*/ true);
  return returnEnd === returnSection.length;
}

/**
 * JVM specification §4.3.2: "An array type descriptor is valid only if it represents a type
 * with 255 or fewer dimensions." Matches the `multianewarray` / field-signature limit.
 */
const JVM_MAX_ARRAY_DIMENSIONS = 255;

export function consumeFieldType(descriptor: string, position: number, allowVoid: boolean): number {
  // Arrays are handled iteratively so pathological inputs such as `(` + "[".repeat(20000) + `I)V`
  // cannot blow the call stack. After consuming every leading `[`, only the element type token
  // is dispatched through the switch below. Dimensions above the JVM limit are rejected rather
  // than merely accepted as "syntactically valid but semantically absurd" — clients must not be
  // able to push a 20000-dimension descriptor through cache-key construction.
  let cursor = position;
  let arrayDimensions = 0;
  while (cursor < descriptor.length && descriptor[cursor] === "[") {
    cursor += 1;
    arrayDimensions += 1;
    if (arrayDimensions > JVM_MAX_ARRAY_DIMENSIONS) return -1;
  }
  if (cursor >= descriptor.length) return -1;
  // Void is only valid at the outermost position — inside an array element it is illegal.
  const elementAllowsVoid = cursor === position && allowVoid;
  const token = descriptor[cursor];
  switch (token) {
    case "B":
    case "C":
    case "D":
    case "F":
    case "I":
    case "J":
    case "S":
    case "Z":
      return cursor + 1;
    case "V":
      return elementAllowsVoid ? cursor + 1 : -1;
    case "L": {
      const end = descriptor.indexOf(";", cursor);
      // Reject empty class names like L; and unterminated references.
      if (end < 0 || end === cursor + 1) return -1;
      return end + 1;
    }
    default:
      return -1;
  }
}

export function normalizeQuerySymbol(
  input: SymbolQueryInput,
  signatureMode?: "exact" | "name-only",
  options?: {
    allowShortClassName?: boolean;
    /**
     * Set by callers whose tool lets the caller choose `signatureMode`: the method
     * descriptor error then also names the name-only alternative, in either mode.
     */
    hintNameOnlyOnDescriptorError?: boolean;
  }
): {
  record: MappingSymbolRecord;
  querySymbol: SymbolReference;
} {
  if (input.kind !== "class" && input.kind !== "field" && input.kind !== "method") {
    throw invalidInputError('kind must be one of "class", "field", or "method".', {
      kind: input.kind
    });
  }

  const normalizedName = input.name?.trim() ?? "";
  if (!normalizedName) {
    throw invalidInputError("name must be a non-empty string.", {
      name: input.name
    });
  }

  if (input.kind === "class") {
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

    const className = normalizeMappedSymbolOutput(normalizedName);
    if (!className.includes(".") && !options?.allowShortClassName) {
      throw invalidInputError("name must be a fully qualified class name when kind=class.", {
        name: input.name
      });
    }
    const record = createClassSymbolRecord(className);
    return {
      record,
      querySymbol: toSymbolReference(record)
    };
  }

  const owner = normalizeMappedSymbolOutput(input.owner?.trim() ?? "");
  if (!owner) {
    throw invalidInputError("owner is required when kind is field or method.", {
      owner: input.owner,
      kind: input.kind
    });
  }

  if (input.kind === "field") {
    if (input.descriptor?.trim()) {
      throw invalidInputError("descriptor is not allowed when kind=field.", {
        descriptor: input.descriptor
      });
    }
    const record = createFieldSymbolRecord(owner, normalizeMemberName(normalizedName));
    return {
      record,
      querySymbol: toSymbolReference(record)
    };
  }

  let descriptor: string;
  if (signatureMode === "name-only") {
    // name-only matches by owner+name only; a supplied descriptor is validated (so malformed
    // input still surfaces as ERR_INVALID_INPUT) but discarded afterwards so downstream
    // projection / filtering treats the query as "no descriptor".
    if (input.descriptor?.trim()) {
      normalizeMethodDescriptor(
        input.descriptor,
        options?.hintNameOnlyOnDescriptorError
          ? { nextAction: NAME_ONLY_DESCRIPTOR_NEXT_ACTION }
          : undefined
      );
    }
    descriptor = "";
  } else {
    descriptor = normalizeMethodDescriptor(
      input.descriptor,
      options?.hintNameOnlyOnDescriptorError
        ? { nextAction: NAME_ONLY_DESCRIPTOR_NEXT_ACTION }
        : undefined
    );
  }
  const record = createMethodSymbolRecord(
    owner,
    normalizeMemberName(normalizedName),
    descriptor
  );
  return {
    record,
    querySymbol: toSymbolReference(record)
  };
}

function normalizeOwnerHint(ownerHint: string | undefined): string | undefined {
  const normalized = ownerHint?.trim();
  if (!normalized) {
    return undefined;
  }
  return normalizeMappedSymbolOutput(normalized);
}

function normalizeDescriptorHint(descriptorHint: string | undefined): string | undefined {
  const normalized = descriptorHint?.trim();
  return normalized || undefined;
}

export function applyDisambiguationHints(
  candidates: MappingLookupCandidate[],
  disambiguation: { ownerHint?: string; descriptorHint?: string } | undefined,
  warnings?: string[]
): MappingLookupCandidate[] {
  if (!disambiguation || candidates.length <= 1) {
    return candidates;
  }

  let filtered = [...candidates];
  const ownerHint = normalizeOwnerHint(disambiguation.ownerHint);
  if (ownerHint) {
    const ownerMatched = filtered.filter((candidate) => {
      if (candidate.owner) {
        return normalizeMappedSymbolOutput(candidate.owner) === ownerHint;
      }
      const normalizedSymbol = normalizeMappedSymbolOutput(candidate.symbol);
      return normalizedSymbol.startsWith(`${ownerHint}.`);
    });
    if (ownerMatched.length > 0) {
      filtered = ownerMatched;
    }
  }

  const descriptorHint = normalizeDescriptorHint(disambiguation.descriptorHint);
  if (descriptorHint) {
    const descriptorMatched = filtered.filter((candidate) =>
      candidate.descriptor != null && candidate.descriptor === descriptorHint
    );
    if (descriptorMatched.length > 0) {
      filtered = descriptorMatched;
    } else {
      // Candidate descriptors are projected toward the target namespace, so a hint
      // written in another namespace silently matches nothing. Surface that instead
      // of leaving the ambiguity unexplained.
      warnings?.push(
        `descriptorHint "${descriptorHint}" matched none of the ${filtered.length} candidate descriptor(s); it may be in a different mapping namespace. Hint ignored.`
      );
    }
  }

  return filtered;
}

/**
 * What a method lookup knows about its query descriptor, used to restate a candidate's
 * stored descriptor in the target namespace.
 */
export type CandidateDescriptorProjection = {
  /** The query descriptor as written, in source-namespace coordinates. */
  source: string;
  /**
   * The query descriptor and its projections into the other namespaces a stored record
   * may carry its descriptor in (see `acceptedDescriptorForms`).
   */
  sourceForms: ReadonlySet<string>;
  /** The query descriptor projected into the target namespace, when one is available. */
  target: string | undefined;
  /** Source-namespace internal names the target projection could not map and left as written. */
  unprojected: ReadonlySet<string>;
};

/**
 * Whether a candidate carried along a mapping path matched its query exactly at EVERY hop.
 *
 * `matchKind` names only the last hop, so a class reached through a simple-name match on
 * an earlier hop (`java.nio.file.Path` -> Minecraft's pathfinding `Path`) still reads
 * `exact`. `confidence` is the product of the per-hop confidences and only an exact match
 * scores 1, so a confidence of 1 means no hop fell back to a looser match.
 */
export function isExactAtEveryHop(candidate: Pick<MappingLookupCandidate, "matchKind" | "confidence">): boolean {
  return candidate.matchKind === "exact" && candidate.confidence === 1;
}

function descriptorClassReferences(descriptor: string): string[] {
  return [...descriptor.matchAll(/L([^;]+);/g)].map((match) => match[1]!);
}

export function projectLookupCandidateDescriptor(
  candidate: MappingLookupCandidate,
  projection: CandidateDescriptorProjection
): MappingLookupCandidate {
  // Tiny v2 writes one descriptor per method row, in the file's FIRST namespace, and
  // shares it across every column; that form rides along every hop. So a candidate whose
  // owner and name are already in the target namespace can still carry the source
  // descriptor (single-hop tiny) or an obfuscated / intermediary form picked up on a
  // multi-hop path. Any of those forms is the query's own descriptor in another
  // namespace, so it is restated as the target projection.
  const target = projection.target;
  if (
    candidate.kind !== "method" ||
    !candidate.owner ||
    !candidate.descriptor ||
    !target ||
    candidate.descriptor === target ||
    !projection.sourceForms.has(candidate.descriptor)
  ) {
    return candidate;
  }
  // A class the target projection could not map stays in its source-namespace name.
  // That is right for a class no mapping renames (JDK and library types), but when the
  // stored form names the same class differently, the class IS renamed and the source
  // name would be wrong in the target namespace. Keep the stored form then rather than
  // mix namespaces inside one descriptor.
  if (projection.unprojected.size > 0) {
    const sourceReferences = descriptorClassReferences(projection.source);
    const storedReferences = descriptorClassReferences(candidate.descriptor);
    if (storedReferences.length !== sourceReferences.length) {
      return candidate;
    }
    for (let index = 0; index < sourceReferences.length; index += 1) {
      const sourceReference = sourceReferences[index]!;
      if (projection.unprojected.has(sourceReference) && storedReferences[index] !== sourceReference) {
        return candidate;
      }
    }
  }
  // `symbol` embeds the descriptor, so replacing only the `descriptor` field left the
  // SOURCE-namespace descriptor inside an otherwise target-namespace symbol — one
  // SymbolReference advertising two namespaces at once. Rebuild it from the target
  // owner + name + descriptor with the same helper the parsers use.
  return {
    ...candidate,
    descriptor: target,
    symbol: createMethodSymbolRecord(candidate.owner, candidate.name, target).symbol
  };
}

export function effectiveLoomSearchProjectPath(projectPath: string | undefined): string | undefined {
  return normalizeOptionalProjectPath(projectPath) ?? normalizeOptionalProjectPath(process.cwd());
}

export function collectTargetRecords(graph: LoadedGraph, targetMapping: SourceMapping): MappingSymbolRecord[] {
  return graph.recordsByTarget.get(targetMapping) ?? [];
}

function exactRecordKey(kind: MappingSymbolRecord["kind"], owner: string, name: string): string {
  return `${kind}|${owner}|${name}`;
}

/**
 * Lazily build (and memoize on the graph) an O(1) exact-lookup index for a
 * target namespace. Classes key on their FQCN symbol (owner left empty) and are
 * additionally indexed by simple name for the auto-class short-name path;
 * fields/methods key on `kind|owner|name`.
 */
export function collectExactRecordIndex(graph: LoadedGraph, targetMapping: SourceMapping): ExactRecordIndex {
  const cached = graph.exactRecordIndex.get(targetMapping);
  if (cached) {
    return cached;
  }
  const byKey = new Map<string, MappingSymbolRecord[]>();
  const classBySimpleName = new Map<string, MappingSymbolRecord[]>();
  const membersByOwner = new Map<string, MappingSymbolRecord[]>();
  const push = (map: Map<string, MappingSymbolRecord[]>, key: string, record: MappingSymbolRecord): void => {
    const bucket = map.get(key);
    if (bucket) {
      bucket.push(record);
    } else {
      map.set(key, [record]);
    }
  };
  for (const record of collectTargetRecords(graph, targetMapping)) {
    if (record.kind === "class") {
      push(byKey, exactRecordKey("class", "", record.symbol), record);
      push(classBySimpleName, record.name, record);
    } else {
      push(byKey, exactRecordKey(record.kind, record.owner ?? "", record.name), record);
      push(membersByOwner, record.owner ?? "", record);
    }
  }
  const index: ExactRecordIndex = { byKey, classBySimpleName, membersByOwner };
  const unnamed = graph.unnamedYarnMembers;
  if (targetMapping === "yarn" && unnamed?.size) {
    index.unnamedMembers = (owner, kind, name) => (unnamed.get(owner) ?? [])
      .filter(record => !kind || (record.kind === kind && record.name === name))
      .map(record => yarnMember(graph, owner, record));
  }
  graph.exactRecordIndex.set(targetMapping, index);
  return index;
}

export function lookupExactClassBySymbol(index: ExactRecordIndex, symbol: string): MappingSymbolRecord[] {
  return index.byKey.get(exactRecordKey("class", "", symbol)) ?? [];
}

export function lookupExactMembersByOwner(index: ExactRecordIndex, owner: string): MappingSymbolRecord[] {
  const rows = index.membersByOwner.get(owner) ?? [];
  return index.unnamedMembers ? rows.concat(index.unnamedMembers(owner)) : rows;
}

export function lookupExactClassBySimpleName(index: ExactRecordIndex, name: string): MappingSymbolRecord[] {
  return index.classBySimpleName.get(name) ?? [];
}

export function resolveShortClass(
  graph: LoadedGraph, mapping: SourceMapping, record: MappingSymbolRecord, nameMode: "auto" | "fqcn" | undefined
): { record: MappingSymbolRecord; classes?: MappingSymbolRecord[] } {
  const name = record.kind === "class" ? record.symbol : record.owner!;
  if (nameMode !== "auto" || name.includes(".")) return { record };
  const index = collectExactRecordIndex(graph, mapping);
  const exact = lookupExactClassBySymbol(index, name);
  if (exact.length) return { record, classes: exact };

  const classes = lookupExactClassBySimpleName(index, name);
  if (classes.length !== 1) return { record, classes };
  const owner = classes[0]!.symbol;
  if (record.kind === "class") return { record: classes[0]!, classes };
  return {
    record: record.kind === "field"
      ? createFieldSymbolRecord(owner, record.name)
      : createMethodSymbolRecord(owner, record.name, record.descriptor),
    classes
  };
}

export const NESTED_CLASS_HINT = "For a nested class, use Outer$Inner.";

export function shortClassWarning(name: string, classes: MappingSymbolRecord[]): string {
  const shown = classes.slice(0, 5).map(record => record.symbol);
  const matches = shown.join(", ") + (classes.length > shown.length ? `, and ${classes.length - shown.length} more` : "");
  return `Multiple class symbols matched short name "${name}" (${matches}). Provide a fully-qualified class name.`;
}

export function ambiguousClasses(
  querySymbol: SymbolReference, classes: MappingSymbolRecord[], warnings: string[], maxCandidates?: number
) {
  const candidates = classes.map(record => toResolutionCandidate(toLookupCandidate(record)));
  const limited = limitResolutionCandidates(candidates, maxCandidates);
  const messages = [...warnings, shortClassWarning(querySymbol.owner ?? querySymbol.name, classes)];
  if (limited.candidatesTruncated) messages.push("Raise maxCandidates up to 200 to inspect the full candidate list.");
  return {
    resolved: false,
    status: "ambiguous" as const,
    ...limited,
    warnings: messages
  };
}

export function lookupExactMembers(
  index: ExactRecordIndex,
  kind: "field" | "method",
  owner: string,
  name: string
): MappingSymbolRecord[] {
  const rows = index.byKey.get(exactRecordKey(kind, owner, name)) ?? [];
  return index.unnamedMembers ? rows.concat(index.unnamedMembers(owner, kind, name)) : rows;
}

export function normalizeIncludedKinds(inputKinds: ClassApiMatrixKind[] | undefined): Set<ClassApiMatrixKind> {
  const normalized = new Set<ClassApiMatrixKind>();
  const kinds = inputKinds ?? ["class", "field", "method"];
  for (const kind of kinds) {
    if (kind === "class" || kind === "field" || kind === "method") {
      normalized.add(kind);
    }
  }
  if (normalized.size === 0) {
    normalized.add("class");
    normalized.add("field");
    normalized.add("method");
  }
  return normalized;
}

export function inferAmbiguityReasons(
  candidates: ResolutionCandidate[],
  usedMojangClientMappings: boolean
): string[] {
  if (candidates.length <= 1) {
    return [];
  }
  const reasons: string[] = [];

  const owners = [...new Set(candidates.map((c) => c.owner).filter(Boolean))];
  if (owners.length > 1) {
    reasons.push(`Multiple owner classes matched: ${owners.join(", ")}`);
  }

  const matchKinds = [...new Set(candidates.map((c) => c.matchKind))];
  if (matchKinds.length > 1) {
    reasons.push(`Candidates matched at different precision levels: ${matchKinds.join(", ")}`);
  }

  if (usedMojangClientMappings) {
    const hasDescriptor = candidates.some((c) => c.descriptor);
    const missingDescriptor = candidates.some((c) => !c.descriptor);
    if (hasDescriptor && missingDescriptor) {
      reasons.push("Method descriptor was lost through mojang-client-mappings path, causing broader matching.");
    }
  }

  if (owners.length <= 1) {
    const descriptors = [...new Set(candidates.map((c) => c.descriptor).filter(Boolean))];
    if (descriptors.length > 1) {
      reasons.push(`Overloaded method: ${descriptors.length} variants`);
    }
  }

  if (reasons.length === 0) {
    reasons.push(`${candidates.length} candidates matched with similar confidence scores.`);
  }

  return reasons;
}

function clampCandidateLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit) || limit == null) {
    return MAX_CANDIDATES;
  }
  return Math.max(1, Math.min(MAX_CANDIDATES, Math.trunc(limit)));
}

export function limitResolutionCandidates(
  candidates: ResolutionCandidate[],
  requestedLimit: number | undefined
): {
  candidates: ResolutionCandidate[];
  candidateCount: number;
  candidatesTruncated?: boolean;
} {
  const candidateCount = candidates.length;
  const limit = clampCandidateLimit(requestedLimit);
  const limitedCandidates = candidateCount > limit ? candidates.slice(0, limit) : candidates;
  return {
    candidates: limitedCandidates,
    candidateCount,
    ...(limitedCandidates.length < candidateCount ? { candidatesTruncated: true } : {})
  };
}

export function clampRowLimit(limit: number | undefined): number | undefined {
  if (!Number.isFinite(limit) || limit == null) {
    return undefined;
  }
  return Math.max(1, Math.min(5000, Math.trunc(limit)));
}
