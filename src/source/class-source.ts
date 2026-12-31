import { jarArtifactIdentity } from "../artifact-identity.js";
import { shareWithinCall } from "../call-scope.js";
import { buildSuggestedCall } from "../build-suggested-call.js";
import { type AppError, ERROR_CODES, createError, isAppError } from "../errors.js";
import {
  hasPublicVisibility,
  type ResponseContext as ExplorerResponseContext,
  type SignatureMember
} from "../minecraft-explorer-service.js";
import type { SourceService } from "../source-service.js";
import type {
  DecompiledFallback,
  DecompiledMember,
  FindClassInput,
  FindClassMatch,
  FindClassOutput,
  GetClassMembersInput,
  GetClassMembersOutput,
  GetClassMembersStatus,
  GetClassSourceInput,
  GetClassSourceOptions,
  GetClassSourceOutput,
  SourceMode
} from "../source-service.js";
import { reportedNamespace } from "../mapping-pipeline-service.js";
import type {
  ArtifactProvenance,
  ArtifactRow,
  ArtifactScope,
  FileRow,
  MappingSourcePriority,
  ResolvedSourceArtifact,
  SourceMapping,
  SourceTargetInput
} from "../types.js";
import * as artifactResolver from "./artifact-resolver.js";
import { isUnobfuscatedIdentityPair } from "./lifecycle/mapping-helpers.js";
import * as classSourceHelpers from "./class-source-helpers.js";
import { buildClassSourceSnippet } from "./class-source/snippet-builder.js";
import { remapAndCountMembers, sliceMembersWithLimit, projectMembersForWire, projectMembersByLevel, type MemberProjection } from "./class-source/members-builder.js";
import { collectDidYouMeanCandidates, fqnOfRow, TYPE_SYMBOL_KINDS, type DidYouMeanCandidate } from "./did-you-mean.js";
import { matchesMemberPattern } from "./member-pattern.js";
import { binarySnapshotPath, DEFERRED_SOURCE_INDEX } from "./binary-snapshot.js";
import { buildShellIndex, getIndexedArtifact } from "./indexer.js";
import { binaryClassEntries, detectShellJarInventory, findNestedJarClasses, resolveUniqueNestedJarForClass, shellClassEntries } from "./nested-jars.js";
import { stripJavaNoise } from "../symbols/java-lexer.js";
import { extractSymbolsFromCode, extractSymbolsFromSource } from "../symbols/symbol-extractor.js";
import { buildPageContextKey, encodeOffsetCursor, resolveCursorOffset } from "../page-cursor.js";
import {
  dedupeQualityFlags,
  hasPartialNetMinecraftCoverage,
  inheritArtifactMapping,
  normalizeMapping,
  normalizeOptionalString,
  normalizePathStyle
} from "./shared-utils.js";
import { writeSourceToOutputFile } from "../text-truncate.js";
import { isUnobfuscatedVersion } from "../version-service.js";

const MEMBERS_STATUS_LEGACY = process.env.MEMBERS_STATUS_LEGACY === "1";

/**
 * Unobfuscated Minecraft versions (26.1+) ship their runtime and decompiled source
 * in deobfuscated (mojang) names directly — there is no real obfuscated namespace to
 * map to. An artifact whose stored namespace label is "obfuscated" is therefore a
 * mislabel for a mojang request: the bytes already carry mojang names.
 *
 * Without this reconciliation, requestedMapping="mojang" !== mappingApplied="obfuscated"
 * triggers a cascade of doomed work: resolveClassNameForLookup attempts a mojang->obfuscated
 * class remap, remapSignatureMembers tries to remap every member obfuscated->mojang and drops
 * them all (counts.total===0), which forces a spurious decompiledFallback, disables
 * memberPattern, and floods the response with one "Could not remap ..." warning per member.
 *
 * Collapsing mappingApplied to the requested mojang namespace makes the whole pipeline an
 * identity no-op: members are returned from bytecode with correct mojang names, memberPattern
 * applies, and the per-member warning flood disappears. This is the single highest-impact
 * token-efficiency fix for unobfuscated versions.
 */
export function reconcileUnobfuscatedNamespace(
  version: string | undefined,
  requestedMapping: SourceMapping,
  mappingApplied: SourceMapping
): SourceMapping {
  if (
    version &&
    requestedMapping === "mojang" &&
    mappingApplied === "obfuscated" &&
    isUnobfuscatedVersion(version)
  ) {
    return "mojang";
  }
  return mappingApplied;
}

type MemberAccess = "public" | "all";

function normalizeStrictPositiveInt(
  value: number | undefined,
  field: string
): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `${field} must be a positive integer.`,
      details: { field, value }
    });
  }
  return value;
}

function normalizeMemberAccess(access: MemberAccess | undefined): MemberAccess {
  if (access == null) {
    return "public";
  }
  if (access === "public" || access === "all") {
    return access;
  }
  throw createError({
    code: ERROR_CODES.INVALID_INPUT,
    message: `access must be "public" or "all".`,
    details: { access }
  });
}

/** A package-qualified name outside Minecraft's packages. Outer.Inner alone may be a nested type. */
export function isQualifiedNonVanillaClassName(className: string): boolean {
  return /^[a-z_][\w$]*\./.test(className) && !className.startsWith("net.minecraft.") && !className.startsWith("com.mojang.");
}

function looksLikeDeobfuscatedClassName(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed.startsWith("net.minecraft.") || trimmed.startsWith("com.mojang.")) {
    return true;
  }
  const simpleName = trimmed.split(/[.$]/).at(-1) ?? trimmed;
  return /^[A-Z][A-Za-z0-9_$]{2,}$/.test(simpleName);
}

function obfuscatedNamespaceHint(className: string): string {
  return `Artifact is indexed in obfuscated runtime names. Deobfuscated names like "${className}" usually require mapping="mojang" or a find-mapping lookup to obfuscated names.`;
}

/**
 * The artifact's Minecraft version when its runtime ships unobfuscated (26.1+)
 * names, else undefined. A native dependency's version is its own release number,
 * not a Minecraft version, so it is never put to `isUnobfuscatedVersion` (the same
 * rule as the `reconcileUnobfuscatedNamespace` call sites).
 */
function unobfuscatedMinecraftVersion(input: {
  version: string | undefined;
  nativeDependency: boolean;
}): string | undefined {
  if (input.nativeDependency || !input.version || !isUnobfuscatedVersion(input.version)) {
    return undefined;
  }
  return input.version;
}

/**
 * Said where the obfuscated namespace hint would otherwise have been: on 26.1+
 * the as-shipped names are the Mojang names, so no mapping choice finds another class.
 */
function unobfuscatedRuntimeNamesNote(version: string): string {
  return `Minecraft ${version} ships Mojang names at runtime, so retrying with a different mapping will not change the class names.`;
}

/**
 * Whether a miss has the shape "this artifact is indexed in obfuscated names, ask
 * for mapping=mojang" answers, from the pieces of the artifact the caller sees.
 * The claim can still be false on Minecraft 26.1+; `isObfuscatedNamespaceHintTrue`
 * adds that gate.
 *
 * Two artifact kinds report `mappingApplied: "obfuscated"` without being an
 * obfuscated Minecraft index, and the hint is simply false for them:
 *  - a native dependency artifact, where the resolver SUBSTITUTES "obfuscated"
 *    after the mapping pipeline declines (its class names are already the
 *    library's own, so no mapping exists to ask for), and
 *  - a shell jar, which bundles classes from other modules in the
 *    nested jars, and no mapping choice can change that.
 *
 * `looksLikeDeobfuscatedClassName` matches any capitalized simple name, so
 * without these exclusions an ordinary library class such as "GameTest"
 * qualifies and the caller is told to remap a jar that was never obfuscated.
 */
function isObfuscatedLabelMiss(input: {
  mappingApplied: SourceMapping | undefined;
  qualityFlags: readonly string[];
  nativeDependency: boolean;
  className: string;
}): boolean {
  return (
    input.mappingApplied === "obfuscated" &&
    !input.nativeDependency &&
    !input.qualityFlags.includes("shell-jar") &&
    looksLikeDeobfuscatedClassName(input.className)
  );
}

/**
 * `isObfuscatedLabelMiss` is the shape of the miss the hint answers; this adds
 * the one fact that makes its claim false even then. A Minecraft 26.1+ artifact
 * labelled "obfuscated" is indexed in the as-shipped names, which ARE Mojang
 * names: telling the caller to ask for mapping="mojang" sends them round a
 * retry that returns the same names.
 */
function isObfuscatedNamespaceHintTrue(input: {
  mappingApplied: SourceMapping | undefined;
  qualityFlags: readonly string[];
  nativeDependency: boolean;
  className: string;
  minecraftVersion: string | undefined;
}): boolean {
  return (
    isObfuscatedLabelMiss(input) &&
    unobfuscatedMinecraftVersion({
      version: input.minecraftVersion,
      nativeDependency: input.nativeDependency
    }) === undefined
  );
}

function describeArtifactForNamespaceHint(
  artifact: ReturnType<SourceService["getArtifact"]>,
  className: string
): Parameters<typeof isObfuscatedNamespaceHintTrue>[0] {
  return {
    mappingApplied: artifact.mappingApplied,
    qualityFlags: artifact.qualityFlags,
    nativeDependency: artifactResolver.isDependencyLikeArtifact({
      provenance: artifact.provenance,
      coordinate: artifact.coordinate
    }),
    className,
    minecraftVersion: artifactResolver.inferVersionFromContext({
      version: artifact.version,
      provenance: artifact.provenance,
      coordinate: artifact.coordinate
    })
  };
}

function classNameToClassPath(className: string): string {
  const normalized = normalizePathStyle(className.trim()).replace(/\//g, ".");
  const segments = normalized.split(".").filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return "";
  }

  const firstTypeSegment = segments.findIndex((segment) => /^[A-Z_$]/.test(segment));
  if (firstTypeSegment < 0) {
    return segments.join("/");
  }

  const packagePath = segments.slice(0, firstTypeSegment).join("/");
  const typePath = segments.slice(firstTypeSegment).join("$");
  return packagePath ? `${packagePath}/${typePath}` : typePath;
}

function classFilePackagePrefix(filePath: string): string {
  return filePath.slice(0, filePath.lastIndexOf("/") + 1).replaceAll("/", ".");
}

function resolveClassFilePath(
  svc: SourceService, artifactId: string, className: string, classPath: string
): string | undefined {
  const normalizedClassName = className.trim();
  if (!classPath) {
    return undefined;
  }
  const candidates = new Set<string>([`${classPath}.java`]);
  const innerIndex = classPath.indexOf("$");
  if (innerIndex > 0) {
    candidates.add(`${classPath.slice(0, innerIndex)}.java`);
  }

  const simpleName = normalizedClassName.split(/[.$]/).at(-1);
  if (!simpleName) {
    return undefined;
  }
  const lastSlash = classPath.lastIndexOf("/");
  const expectedPrefix = lastSlash < 0 ? "" : classPath.slice(0, lastSlash + 1);
  return svc.filesRepo.findBestClassLookupPath(
    artifactId,
    [...candidates],
    normalizedClassName,
    simpleName,
    expectedPrefix
  );
}

function* exactDollarClassFiles(svc: SourceService, artifactId: string, classPath: string): Generator<FileRow, void> {
  const typeStart = classPath.lastIndexOf("/") + 1;

  // Check the full file name first, then each possible enclosing class.
  // A dollar may be literal, so a shorter prefix also needs its own lookup.
  for (let end = classPath.length; end > typeStart; end = classPath.lastIndexOf("$", end - 1)) {
    const row = svc.filesRepo.getFileContent(artifactId, `${classPath.slice(0, end)}.java`);
    if (row) yield row;
  }
}

function resolveReadableClassFile(
  svc: SourceService, artifactId: string, className: string
): { filePath?: string; row?: FileRow } {
  const classPath = classNameToClassPath(className);
  const qualified = normalizePathStyle(className.trim()).replaceAll("/", ".");
  if (classPath.includes("$")) {
    let first: FileRow | undefined;
    for (const row of exactDollarClassFiles(svc, artifactId, classPath)) {
      first ??= row;
      if (matchQualifiedClassDeclaration(row, qualified, true)) return { filePath: row.filePath, row };
    }
    if (first) {
      // Local and anonymous classes have compiler-generated names. Preserve
      // direct binary file names even if a declaration cannot be parsed.
      if (/\$\d/.test(qualified) ||
          (first.filePath === classPath + ".java" && qualified === classPath.replaceAll("/", "."))) {
        return { filePath: first.filePath, row: first };
      }
      return {};
    }
  }

  const filePath = resolveClassFilePath(svc, artifactId, className, classPath);
  if (filePath === undefined) return {};
  const row = svc.filesRepo.getFileContent(artifactId, filePath);
  // A prefix search may have found a same-named file in a subpackage.
  if (row && filePath !== classPath + ".java" && qualified.includes(".") &&
      !matchQualifiedClassDeclaration(row, qualified, true)) return {};
  return { filePath, row };
}

type ClassNameLookupInput = {
  className: string;
  version?: string;
  sourceMapping: SourceMapping;
  targetMapping: SourceMapping;
  sourcePriority: MappingSourcePriority | undefined;
  gradleUserHome?: string;
  warnings: string[];
  context: string;
};

/**
 * The class-name translation behind `svc.resolveClassNameForLookup`, whose callers
 * (the lifecycle tools) pass a Minecraft version, so `version` also keys the 26.1+
 * identity shortcut.
 */
export async function resolveClassNameForLookup(svc: SourceService, input: ClassNameLookupInput): Promise<string> {
  return resolveArtifactClassNameForLookup(svc, { ...input, minecraftVersion: input.version });
}

/**
 * `resolveClassNameForLookup` for an artifact the caller named, whose `version`
 * need not be a Minecraft version: a dependency artifact's is its own release
 * number. `version` still drives the mapping lookup, exactly as before; only
 * `minecraftVersion`, which must be a proven Minecraft version, may take the 26.1+
 * identity shortcut.
 */
async function resolveArtifactClassNameForLookup(
  svc: SourceService,
  input: ClassNameLookupInput & { minecraftVersion: string | undefined }
): Promise<string> {
  if (input.sourceMapping === input.targetMapping) {
    return input.className;
  }
  // On 26.1+ the as-shipped ("obfuscated") names ARE the Mojang names and the
  // mapping graph between them is empty by design, so the lookup can only miss
  // and warn about a translation that is the identity.
  if (isUnobfuscatedIdentityPair(input.minecraftVersion, input.sourceMapping, input.targetMapping)) {
    return input.className;
  }
  if (!input.version) {
    input.warnings.push(
      `Could not map class "${input.className}" from ${input.sourceMapping} to ${input.targetMapping} for ${input.context} because version is unavailable.`
    );
    return input.className;
  }
  try {
    const mapped = await svc.mappingService.findMapping({
      version: input.version,
      kind: "class",
      name: input.className,
      sourceMapping: input.sourceMapping,
      targetMapping: input.targetMapping,
      sourcePriority: input.sourcePriority,
      gradleUserHome: input.gradleUserHome
    });
    if (mapped.resolved && mapped.resolvedSymbol) {
      return mapped.resolvedSymbol.name;
    }
    input.warnings.push(
      `Could not map class "${input.className}" from ${input.sourceMapping} to ${input.targetMapping} for ${input.context}.`
    );
  } catch {
    input.warnings.push(
      `Mapping lookup failed for class "${input.className}" while preparing ${input.context} in ${input.targetMapping}.`
    );
  }
  return input.className;
}

/**
 * The provenance as returned, carrying `unobfuscatedRuntime` whenever the artifact
 * it describes is a Minecraft 26.1+ runtime (`isProvenUnobfuscatedRuntime`). A row
 * with no provenance gets `buildFallbackProvenance` first.
 */
function withUnobfuscatedRuntimeFlag(provenance: ArtifactProvenance): ArtifactProvenance {
  if (
    provenance.unobfuscatedRuntime === true ||
    !artifactResolver.isProvenUnobfuscatedRuntime(provenance)
  ) {
    return provenance;
  }
  return { ...provenance, unobfuscatedRuntime: true };
}

/**
 * The namespace a tool response reports for a stored artifact row (see
 * `reportedNamespace`), judged exactly as get-class-source judges the same row:
 * its own provenance, or `buildFallbackProvenance` when it recorded none. The
 * row's stored label is never rewritten.
 */
export function reportedArtifactNamespace(svc: SourceService, artifact: ArtifactRow): SourceMapping {
  return reportedNamespace(artifact.mappingApplied ?? "obfuscated", isProvenUnobfuscatedArtifact(svc, artifact));
}

export function isProvenUnobfuscatedArtifact(svc: SourceService, artifact: ArtifactRow): boolean {
  const label = artifact.mappingApplied ?? "obfuscated";
  const provenance =
    artifact.provenance ??
    buildFallbackProvenance(svc, {
      artifactId: artifact.artifactId,
      origin: artifact.origin,
      requestedMapping: artifact.requestedMapping ?? label,
      mappingApplied: label
    });
  return artifactResolver.isProvenUnobfuscatedRuntime(provenance);
}

function buildFallbackProvenance(svc: SourceService, input: {
  artifactId: string;
  origin: ResolvedSourceArtifact["origin"];
  requestedMapping: SourceMapping;
  mappingApplied: SourceMapping;
}): ArtifactProvenance {
  const artifact = svc.getArtifact(input.artifactId);
  const fallbackTarget: SourceTargetInput = artifact.version
    ? { kind: "version", value: artifact.version }
    : artifact.coordinate
      ? { kind: "coordinate", value: artifact.coordinate }
      : { kind: "jar", value: artifact.sourceJarPath ?? artifact.binaryJarPath ?? input.artifactId };

  const transformChain =
    artifact.provenance?.transformChain && artifact.provenance.transformChain.length > 0
      ? artifact.provenance.transformChain
      : [`mapping:${input.requestedMapping}->${input.mappingApplied}`];

  return {
    target: fallbackTarget,
    resolvedAt: artifact.updatedAt,
    resolvedFrom: {
      origin: artifact.origin,
      sourceJarPath: artifact.sourceJarPath,
      binaryJarPath: artifact.binaryJarPath,
      coordinate: artifact.coordinate,
      version: artifact.version,
      repoUrl: artifact.repoUrl
    },
    transformChain
  };
}

/**
 * Near-miss candidates from the requested artifact's index followed by any the
 * lookup's final artifact contributes, deduplicated by FQN so a class present in
 * both is reported once, under the requested artifact.
 */
function unionDidYouMeanCandidates(
  svc: SourceService,
  requestedArtifactId: string,
  endedOnArtifactId: string,
  className: string
): DidYouMeanCandidate[] {
  const requested = collectDidYouMeanCandidates(svc, requestedArtifactId, className);
  if (endedOnArtifactId === requestedArtifactId) {
    return requested;
  }
  const seen = new Set(requested.map((candidate) => candidate.className));
  const fromFallback = collectDidYouMeanCandidates(
    svc,
    endedOnArtifactId,
    className,
    endedOnArtifactId
  ).filter((candidate) => !seen.has(candidate.className));
  return [...requested, ...fromFallback];
}

export function buildClassSourceNotFoundError(svc: SourceService, input: {
  className: string;
  lookupClassName: string;
  /**
   * Artifact the lookup ended on. TWO internal paths move it off the requested
   * artifact: the binary fallback, and the nested-jar redirect that follows a
   * shell jar's bundled inner jar.
   */
  artifactId: string;
  /**
   * Artifact the caller actually asked about. Both internal redirects swap the
   * active artifact mid-lookup, but the error must keep answering about the
   * requested one: reporting the redirect target sends the caller to an artifact
   * they never named. Defaults to `artifactId` for paths with no redirect.
   */
  requestedArtifactId?: string;
  /**
   * Mapping and quality flags OF THE REQUESTED ARTIFACT. `details.artifactId`
   * names the requested artifact, so `details.mapping` (which reaches
   * `error.context` through the allowlist) and `details.qualityFlags` have to
   * describe that same artifact. The nested-jar redirect REPLACES the active
   * values with the inner jar's, which would otherwise publish one artifact's
   * identity beside another's namespace and quality — and point the
   * `suggestedCall` at an index holding neither the class nor its siblings.
   */
  mappingApplied: SourceMapping;
  requestedMapping: SourceMapping;
  qualityFlags: string[];
  /**
   * The mapping the CALLER wrote in the request, undefined when they omitted it.
   * Distinct from `requestedMapping`, which falls back to the artifact's own
   * namespace: only the caller-supplied value can tell whether the obfuscated
   * namespace hint would be re-asking for an argument that is already present.
   */
  callerSuppliedMapping?: SourceMapping;
  /**
   * Whether the REQUESTED artifact is a native dependency, as decided by
   * `isDependencyLikeArtifact`. Such artifacts are handed
   * `mappingApplied: "obfuscated"` by substitution rather than by being an
   * obfuscated index, which the obfuscated namespace hint must not mistake for
   * a missing mapping argument.
   */
  nativeDependency?: boolean;
  attemptedBinaryFallback: boolean;
  filePath?: string;
  targetKind?: string;
  targetValue?: string;
  scope?: ArtifactScope;
  projectPath?: string;
  version?: string;
  nestedJars?: string[];
}): AppError {
  const simpleName = input.className.split(/[.$]/).at(-1) ?? input.className;
  const requestedArtifactId = input.requestedArtifactId ?? input.artifactId;
  const details: Record<string, unknown> = {
    artifactId: requestedArtifactId,
    ...(input.artifactId !== requestedArtifactId ? { fallbackArtifactId: input.artifactId } : {}),
    className: input.className,
    mapping: input.mappingApplied,
    qualityFlags: input.qualityFlags,
    ...(input.lookupClassName !== input.className ? { lookupClassName: input.lookupClassName } : {}),
    ...(input.filePath ? { filePath: input.filePath } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.targetKind ? { targetKind: input.targetKind } : {}),
    ...(input.targetValue ? { targetValue: input.targetValue } : {}),
    ...(input.attemptedBinaryFallback ? { binaryFallbackAttempted: true } : {}),
    ...(input.nestedJars && input.nestedJars.length > 0 ? { nestedJars: input.nestedJars } : {}),
    // Candidates are hints from the symbol index, never assertions that the
    // class exists at the suggested location; empty when nothing usable.
    //
    // Both indexes are consulted, requested artifact first. Collecting from the
    // requested artifact ALONE is empty by construction in the scenario the
    // partial-source fallback exists to serve: that artifact is the one without
    // net.minecraft symbols, which is why the fallback fired and indexed the other
    // jar. Candidates from the artifact the caller did not name carry its id.
    didYouMean: unionDidYouMeanCandidates(svc, requestedArtifactId, input.artifactId, input.className)
  };

  const unobfuscatedVersion = unobfuscatedMinecraftVersion({
    version: input.version,
    nativeDependency: input.nativeDependency === true
  });
  let nextAction = `Use find-class to resolve the correct fully-qualified name for "${simpleName}".`;
  // On 26.1+ there is no namespace to switch to, so the most useful thing to say
  // first is the nearest class the index does hold.
  const nearestCandidate = unobfuscatedVersion
    ? (details.didYouMean as DidYouMeanCandidate[])[0]
    : undefined;
  if (nearestCandidate) {
    nextAction =
      `Did you mean "${nearestCandidate.className}"? didYouMean lists near-miss classes from the index; ` +
      `otherwise use find-class to resolve the correct fully-qualified name for "${simpleName}".`;
  }
  let suggestionSpec: { tool: string; params: Record<string, unknown> } = {
    tool: "find-class",
    params: { className: simpleName, artifactId: requestedArtifactId }
  };

  if (input.targetKind === "version" && input.scope && input.scope !== "merged" && !input.projectPath) {
    nextAction +=
      ` If the class exists in a modded environment, retry with scope: "merged" and projectPath pointing to your mod project.`;
  } else if (input.targetKind === "version" && input.scope && input.scope !== "merged" && input.projectPath) {
    nextAction += ` The class may exist in merged sources; retry with scope: "merged".`;
  }

  if (hasPartialNetMinecraftCoverage(input.qualityFlags)) {
    nextAction =
      `Resolved source coverage does not include net.minecraft for "${input.className}",` +
      (input.attemptedBinaryFallback
        ? " and binary fallback did not produce source for that class."
        : " and a binary fallback has not produced source for that class.") +
      " Use get-class-api-matrix or find-mapping instead of find-class for vanilla API discovery.";
    if (input.version) {
      suggestionSpec = {
        tool: "get-class-api-matrix",
        params: {
          version: input.version,
          className: input.className,
          classNameMapping: input.requestedMapping
        }
      };
    } else {
      suggestionSpec = {
        tool: "find-class",
        params: { className: simpleName, artifactId: requestedArtifactId }
      };
    }
  }

  // Two gates, because the hint fails in two independent ways.
  //
  // `isObfuscatedNamespaceHintTrue` decides whether the claim is even true of
  // this artifact — a dependency jar or a shell jar reports "obfuscated"
  // without being an obfuscated index, and used to be told to remap itself.
  //
  // The second gate is about the ASK, not the claim: the hint ends in
  // `mapping="mojang"`, so firing it at a caller who already sent a
  // non-obfuscated mapping asks for the argument they just supplied and sends
  // them round the same call again. The generic backstop in
  // `dropSatisfiedParameterAsks` cannot rescue this one — it matches an
  // imperative "Provide/Pass mapping", and the sentence is concatenated into
  // the same `nextAction` string as the find-class guidance, which is published
  // as a single hint that no mid-string excision can repair.
  //
  // A third gate lives inside `isObfuscatedNamespaceHintTrue`: on Minecraft 26.1+
  // the claim is false, and the same miss gets a note that no mapping will help.
  const callerAskedForNonObfuscatedMapping =
    input.callerSuppliedMapping != null && input.callerSuppliedMapping !== "obfuscated";
  const namespaceHintInput = {
    mappingApplied: input.mappingApplied,
    qualityFlags: input.qualityFlags,
    nativeDependency: input.nativeDependency === true,
    className: input.className,
    minecraftVersion: input.version
  };
  if (!callerAskedForNonObfuscatedMapping && isObfuscatedNamespaceHintTrue(namespaceHintInput)) {
    nextAction += ` ${obfuscatedNamespaceHint(input.className)}`;
  } else if (
    !callerAskedForNonObfuscatedMapping &&
    unobfuscatedVersion &&
    !hasPartialNetMinecraftCoverage(input.qualityFlags) &&
    isObfuscatedLabelMiss(namespaceHintInput)
  ) {
    nextAction += ` ${unobfuscatedRuntimeNamesNote(unobfuscatedVersion)}`;
  }

  details.nextAction = nextAction;
  Object.assign(details, buildSuggestedCall(suggestionSpec));

  // Split-source workspaces can omit client-only classes from merged indexes;
  // the vanilla scope decompiles the client jar, which contains them. Offer
  // the retry as an example using existing scope enum values only.
  if (input.targetKind === "version" && input.version && input.scope !== "vanilla") {
    const scopeRetry = buildSuggestedCall({
      tool: "get-class-source",
      params: undefined,
      examples: [
        {
          params: {
            className: input.className,
            target: { kind: "version", value: input.version },
            scope: "vanilla"
          },
          reason:
            "Client-only classes can be missing from merged split-source indexes; scope \"vanilla\" decompiles the client jar, which contains them."
        }
      ]
    });
    if (scopeRetry.exampleCalls?.length) {
      const existing = Array.isArray(details.exampleCalls) ? details.exampleCalls : [];
      details.exampleCalls = [...existing, ...scopeRetry.exampleCalls];
    }
  }

  return createError({
    code: ERROR_CODES.CLASS_NOT_FOUND,
    message: `Source for class "${input.className}" was not found.`,
    details
  });
}

function buildDecompiledFallback(svc: SourceService, artifactId: string, lookupClassName: string, memberPattern: string | undefined, maxMembers: number): { fallback: DecompiledFallback; counts: NonNullable<GetClassMembersOutput["decompiledMemberCounts"]>; truncated: boolean } | undefined {
  const { row } = resolveReadableClassFile(svc, artifactId, lookupClassName);
  if (!row) {
    return undefined;
  }
  // Use the resolved package, since it can include uppercase segments.
  // Sibling types can each have an Inner, and dollars can be literal.
  const qualified = normalizePathStyle(lookupClassName.trim()).replaceAll("/", ".");
  const prefix = classFilePackagePrefix(row.filePath);
  const typeName = qualified.startsWith(prefix) ? qualified.slice(prefix.length) : qualified;
  const binaryName = typeName.replaceAll(".", "$");
  const declarations = declarationClassNames(row.filePath, row.content, "");
  const type = declarations.find((entry) => entry.className === binaryName && TYPE_SYMBOL_KINDS.includes(entry.symbolKind));
  if (!type) return undefined;
  const extracted: DecompiledFallback = { constructors: [], fields: [], methods: [], origin: "source-extracted" };
  for (const entry of declarations) {
    if (entry.className !== binaryName) continue;
    const { symbolName: name, line, symbolKind: kind } = entry;
    if (kind === "field") extracted.fields.push({ name, line, kind });
    if (kind === "method") {
      if (name === type.symbolName) extracted.constructors.push({ name: "<init>", line, kind: "constructor" });
      else extracted.methods.push({ name, line, kind });
    }
  }
  const filterByPattern = (list: DecompiledMember[]): DecompiledMember[] => {
    if (!memberPattern) {
      return list;
    }
    return list.filter((entry) => matchesMemberPattern(entry.name, memberPattern));
  };
  let constructors = filterByPattern(extracted.constructors);
  let fields = filterByPattern(extracted.fields);
  let methods = filterByPattern(extracted.methods);
  const constructorsBefore = constructors.length;
  const fieldsBefore = fields.length;
  const methodsBefore = methods.length;
  const totalBefore = constructorsBefore + fieldsBefore + methodsBefore;
  if (totalBefore === 0) {
    return undefined;
  }
  let remaining = maxMembers;
  const takeWithinLimit = <T,>(list: T[]): T[] => {
    if (remaining <= 0) {
      return [];
    }
    const slice = list.slice(0, remaining);
    remaining -= slice.length;
    return slice;
  };
  constructors = takeWithinLimit(constructors);
  fields = takeWithinLimit(fields);
  methods = takeWithinLimit(methods);
  return {
    fallback: {
      constructors,
      fields,
      methods,
      origin: "source-extracted"
    },
    counts: {
      constructors: constructorsBefore,
      fields: fieldsBefore,
      methods: methodsBefore,
      total: totalBefore
    },
    truncated: totalBefore > maxMembers
  };
}

/**
 * Apply a member projection to the decompiled fallback so it honors the same
 * `projection` contract as the bytecode members block. The fallback only carries
 * names + source line + kind (no signatures), so any non-"full" level reduces to
 * the member name (the array it lives in already conveys the kind). Keeps the
 * full shape for the default "full" level.
 */
function projectDecompiledFallback(fallback: DecompiledFallback, level: MemberProjection): DecompiledFallback {
  if (level === "full") {
    return fallback;
  }
  const reduce = (member: DecompiledMember): DecompiledMember => ({ name: member.name });
  return {
    constructors: fallback.constructors.map(reduce),
    fields: fallback.fields.map(reduce),
    methods: fallback.methods.map(reduce),
    origin: fallback.origin
  };
}

/**
 * A `findClass` request. `classNameForm: "binary"` names every match by its
 * binary name (`a.b.Outer$Inner`), the form the bytecode tools accept, with
 * `enclosingClass` the top-level class; a nested type whose binary name the
 * source does not establish (a local or anonymous-body type) is left out. The
 * default keeps the dotted source form (`a.b.Outer.Inner`).
 */
export type FindClassRequest = FindClassInput & { classNameForm?: "binary" };

/**
 * The binary class name a declaration of a Java source file belongs to: a
 * type's own name, or the type that directly declares a field or method.
 * `topLevelClassName` is the file's top-level type that holds it. Both are
 * absent when the source does not establish them. When requested, `sourceClassName`
 * uses dots at declaration boundaries and keeps dollars in the declared identifiers.
 */
export type DeclarationClassName = {
  symbolKind: string;
  symbolName: string;
  line: number;
  className?: string;
  topLevelClassName?: string;
  sourceClassName?: string;
};

const IDENTIFIER_CHARACTER = /[\w$]/;

/** Column of `word` as a whole identifier in `text` at or after `from`, or -1. */
function identifierColumn(text: string, word: string, from: number): number {
  for (let at = text.indexOf(word, from); at >= 0; at = text.indexOf(word, at + 1)) {
    const before = at > 0 ? text[at - 1]! : " ";
    const after = text[at + word.length] ?? " ";
    if (!IDENTIFIER_CHARACTER.test(before) && !IDENTIFIER_CHARACTER.test(after)) return at;
  }
  return -1;
}

/**
 * Column of the type name `word` where it directly follows its declaration
 * keyword (`class`, `interface`, `enum`, `record`, or the `interface` of
 * `@interface`) in `text` at or after `from`, or -1. The same name earlier on
 * the line, such as `Inner.class` in an annotation argument, is not the
 * declaration.
 */
function typeNameColumn(text: string, word: string, from: number): number {
  const declaration = new RegExp(
    `(?<![\\w$])(?:class|interface|enum|record)\\s+${word.replaceAll("$", "\\$")}(?![\\w$])`,
    "g"
  );
  declaration.lastIndex = from;
  const match = declaration.exec(text);
  return match === null ? -1 : match.index + match[0].length - word.length;
}

/**
 * The binary class names the declarations of one Java source file establish,
 * one entry per declaration the symbol extractor emits, in its order.
 *
 * A type declared at top level is `<packagePrefix><Name>`; a type declared
 * directly in the body of a type with an established name is `<Outer>$<Name>`.
 * A type declared anywhere else (in a method body, an initializer, a lambda,
 * an anonymous class or an enum constant's body) gets a binary name the
 * compiler chooses (`Outer$1Local`), which the source does not state, so it
 * and everything inside it stay unnamed. A field or method belongs to the type
 * whose body directly holds it, and a record component to its record.
 *
 * Braces are followed on the noise-stripped text: a type's body is the first
 * "{" after its name outside parentheses opened since. When a declaration
 * cannot be placed on its line, or the next declaration at a type's own
 * nesting is reached before that type's body opened, nothing in the file is
 * named.
 */
export function declarationClassNames(
  filePath: string, content: string, packagePrefix: string, includeSourceClassName = false
): DeclarationClassName[] {
  const code = stripJavaNoise(content.split(/\r?\n/));
  const symbols = extractSymbolsFromCode(filePath, code);
  const unnamed = symbols.map(({ symbolKind, symbolName, line }) => ({ symbolKind, symbolName, line }));
  const symbolsByLine = new Map<number, typeof symbols>();
  for (const symbol of symbols) {
    const onLine = symbolsByLine.get(symbol.line);
    if (onLine) onLine.push(symbol);
    else symbolsByLine.set(symbol.line, [symbol]);
  }

  type Owner = Pick<DeclarationClassName, "className" | "topLevelClassName" | "sourceClassName">;
  // One entry per open "{": the type whose body it opens, or undefined for any other block.
  const frames: Array<Owner | undefined> = [];
  let parenDepth = 0;
  // A type whose name was read and whose body has not opened yet.
  let pendingType: { owner: Owner; parenDepth: number; frameDepth: number } | undefined;

  const follow = (text: string, from: number, to: number): void => {
    for (let column = from; column < to; column += 1) {
      switch (text[column]) {
        case "(":
          parenDepth += 1;
          break;
        case ")":
          parenDepth -= 1;
          break;
        case "{":
          if (pendingType && pendingType.parenDepth === parenDepth) {
            frames.push(pendingType.owner);
            pendingType = undefined;
          } else {
            frames.push(undefined);
          }
          break;
        case "}":
          frames.pop();
          break;
        case ";":
          if (pendingType && pendingType.parenDepth === parenDepth) pendingType = undefined;
          break;
      }
    }
  };
  /** The type whose body directly holds the current position; unnamed unless every enclosing block is a named type body. */
  const enclosingType = (): Owner => {
    if (frames.some((frame) => frame?.className === undefined)) return {};
    return frames.at(-1)!;
  };

  const named: DeclarationClassName[] = [];
  for (let index = 0; index < code.length; index += 1) {
    const text = code[index] ?? "";
    let column = 0;
    for (const symbol of symbolsByLine.get(index + 1) ?? []) {
      const isType = TYPE_SYMBOL_KINDS.includes(symbol.symbolKind);
      const at = isType
        ? typeNameColumn(text, symbol.symbolName, column)
        : identifierColumn(text, symbol.symbolName, column);
      if (at < 0) return unnamed;
      follow(text, column, at);
      column = at + symbol.symbolName.length;
      if (pendingType && pendingType.frameDepth === frames.length && parenDepth <= pendingType.parenDepth) {
        return unnamed;
      }
      let owner: Owner;
      if (isType) {
        if (frames.length === 0) {
          const className = `${packagePrefix}${symbol.symbolName}`;
          owner = { className, topLevelClassName: className };
          if (includeSourceClassName) owner.sourceClassName = className;
        } else {
          const outer = enclosingType();
          owner = outer.className !== undefined
            ? { className: `${outer.className}$${symbol.symbolName}`, topLevelClassName: outer.topLevelClassName }
            : {};
          if (includeSourceClassName && outer.sourceClassName !== undefined) {
            owner.sourceClassName = `${outer.sourceClassName}.${symbol.symbolName}`;
          }
        }
        pendingType = { owner, parenDepth, frameDepth: frames.length };
      } else {
        owner = pendingType?.owner ?? (frames.length > 0 ? enclosingType() : {});
      }
      named.push({
        symbolKind: symbol.symbolKind,
        symbolName: symbol.symbolName,
        line: symbol.line,
        ...owner
      });
    }
    follow(text, column, text.length);
  }
  return named;
}

/** The package prefix (`a.b.`, or empty) of a top-level class name. */
function packagePrefixOf(topLevelClassName: string): string {
  return topLevelClassName.slice(0, topLevelClassName.lastIndexOf(".") + 1);
}

/** The binary name the source establishes for the type declared on `line` of an indexed file. */
function establishedTypeName(
  svc: SourceService,
  artifactId: string,
  filePath: string,
  packagePrefix: string,
  type: { symbolName: string; line: number },
  namesByFile: Map<string, DeclarationClassName[] | undefined>
): DeclarationClassName | undefined {
  if (!namesByFile.has(filePath)) {
    const row = svc.filesRepo.getFileContent(artifactId, filePath);
    namesByFile.set(filePath, row ? declarationClassNames(filePath, row.content, packagePrefix) : undefined);
  }
  return namesByFile.get(filePath)?.find((entry) =>
    entry.line === type.line &&
    entry.symbolName === type.symbolName &&
    TYPE_SYMBOL_KINDS.includes(entry.symbolKind) &&
    entry.className !== undefined
  );
}

/**
 * A Jar-in-Jar match under its binary name. Its dotted name was made from the
 * jar entry's binary name by turning each `$` into `.` after the top-level
 * class, so turning those back restores the entry's name exactly.
 */
function nestedJarMatchBinaryName(match: FindClassMatch): FindClassMatch {
  const enclosing = match.enclosingClass;
  if (match.nested !== true || enclosing === undefined || !match.qualifiedName.startsWith(`${enclosing}.`)) {
    return match;
  }
  const innerNames = match.qualifiedName.slice(enclosing.length + 1).split(".");
  return { ...match, qualifiedName: [enclosing, ...innerNames].join("$") };
}

/**
 * Reconstruct the full nesting chain between a file's top-level type and a
 * type declared two or more levels deeper inside it. The extractor stores
 * only ONE qualifiedName per FILE (the top-level type), so naively
 * concatenating `<topLevelFQN>.<symbolName>` is only correct for exactly one
 * level of nesting — it silently drops every intermediate enclosing type.
 *
 * Walks the file's own type declarations from the top-level type downward,
 * using brace-range containment to find which declaration directly encloses
 * `targetLine` at each level, collecting each intermediate simple name.
 *
 * Returns the intermediate simple names (outermost first, target excluded)
 * or undefined when the chain cannot be reconstructed — e.g. the file's
 * content is unavailable — in which case the caller falls back to the
 * single-level formula.
 */
function resolveNestedTypeChain(
  svc: SourceService,
  artifactId: string,
  filePath: string,
  topSimpleName: string,
  targetLine: number
): string[] | undefined {
  const fileRow = svc.filesRepo.getFileContent(artifactId, filePath);
  if (!fileRow) return undefined;
  const lines = fileRow.content.split(/\r?\n/);
  const code = stripJavaNoise(lines);
  const fileSymbols = extractSymbolsFromCode(filePath, code);
  let currentBody = classSourceHelpers.computeBraceRange(lines, fileSymbols, topSimpleName, code);
  if (!currentBody) return undefined;

  const chain: string[] = [];
  // Bounded by the number of type symbols in the file; guards against ever
  // looping on a malformed structure.
  for (let step = 0; step <= fileSymbols.length; step += 1) {
    const childRanges = classSourceHelpers.computeNestedTypeRanges(lines, fileSymbols, currentBody, code);
    if (childRanges.some((range) => range.declarationLine === targetLine)) {
      return chain;
    }
    const containingChild = childRanges.find(
      (range) => range.declarationLine < targetLine && targetLine <= range.endLine
    );
    if (!containingChild) return undefined;
    const childSymbol = fileSymbols.find((symbol) => symbol.line === containingChild.declarationLine);
    if (!childSymbol) return undefined;
    chain.push(childSymbol.symbolName);
    currentBody = containingChild;
  }
  return undefined;
}

function findQualifiedClassMatch(
  svc: SourceService,
  artifactId: string,
  className: string,
  binaryNames: boolean
): FindClassMatch | undefined {
  const classPath = classNameToClassPath(className);
  let checkedPaths: Set<string> | undefined;
  if (binaryNames && classPath.includes("$")) {
    for (const row of exactDollarClassFiles(svc, artifactId, classPath)) {
      const match = matchQualifiedClassDeclaration(row, className, binaryNames);
      if (match) return match;
      (checkedPaths ??= new Set()).add(row.filePath);
    }
  }
  const filePath = resolveClassFilePath(svc, artifactId, className, classPath);
  if (!filePath || checkedPaths?.has(filePath)) return undefined;
  const row = svc.filesRepo.getFileContent(artifactId, filePath);
  return row && matchQualifiedClassDeclaration(row, className, binaryNames);
}

function matchQualifiedClassDeclaration(row: FileRow, className: string, binaryNames: boolean): FindClassMatch | undefined {
  const { filePath } = row;

  // File lookup can fall back to another same-named type. Verify its package
  // and declaration chain before assigning the caller's qualified name to it.
  const packagePrefix = classFilePackagePrefix(filePath);
  const normalizedClassName = binaryNames ? className : className.replaceAll("$", ".");
  if (!normalizedClassName.startsWith(packagePrefix)) return undefined;
  const typeName = normalizedClassName.slice(packagePrefix.length);
  if (binaryNames && /[.$]/.test(typeName)) {
    const binaryName = `${packagePrefix}${typeName.replaceAll(".", "$")}`;
    // Each dot in the type name has to separate two declarations. A dollar
    // in the binary name can also belong to a declared identifier.
    const dotPositions = [...typeName.matchAll(/\./g)].map(({ index }) => packagePrefix.length + index);
    const declared = declarationClassNames(filePath, row.content, packagePrefix, dotPositions.length > 0)
      .find((entry) => entry.className === binaryName && TYPE_SYMBOL_KINDS.includes(entry.symbolKind) &&
        dotPositions.every((position) => entry.sourceClassName?.[position] === "."));
    if (!declared) return undefined;
    return {
      qualifiedName: binaryName,
      filePath,
      line: declared.line,
      symbolKind: declared.symbolKind,
      ...(binaryName !== declared.topLevelClassName ? { nested: true, enclosingClass: declared.topLevelClassName } : {})
    };
  }

  const typeNames = typeName.split(".");
  const typeSymbols = extractSymbolsFromSource(filePath, row.content)
    .filter((symbol) => TYPE_SYMBOL_KINDS.includes(symbol.symbolKind));

  // The first type declaration is top-level. Ordinary top-level lookups need
  // no brace scans; only another top-level type or a nested lookup needs ranges.
  let rootSymbol = typeSymbols[0]?.symbolName === typeNames[0] ? typeSymbols[0] : undefined;
  let lines: string[] | undefined;
  let strippedLines: string[] | undefined;
  if (!rootSymbol) {
    lines = row.content.split(/\r?\n/);
    strippedLines = stripJavaNoise(lines);
    const rootRanges = classSourceHelpers.computeNestedTypeRanges(
      lines, typeSymbols, { declarationLine: 0, endLine: lines.length }, strippedLines
    );
    rootSymbol = typeSymbols.find((symbol) =>
      symbol.symbolName === typeNames[0] && rootRanges.some((range) => range.declarationLine === symbol.line)
    );
  }
  if (!rootSymbol) return undefined;

  let selectedSymbol = rootSymbol;
  if (typeNames.length > 1) {
    lines ??= row.content.split(/\r?\n/);
    strippedLines ??= stripJavaNoise(lines);
    let body = classSourceHelpers.scanBraceRange(lines, rootSymbol.line, strippedLines);
    for (const typeName of typeNames.slice(1)) {
      const children = classSourceHelpers.computeNestedTypeRanges(lines, typeSymbols, body, strippedLines);
      const child = typeSymbols.find((symbol) =>
        symbol.symbolName === typeName && children.some((range) => range.declarationLine === symbol.line)
      );
      if (!child) return undefined;
      selectedSymbol = child;
      body = children.find((range) => range.declarationLine === child.line)!;
    }
  }

  return {
    qualifiedName: className,
    filePath,
    line: selectedSymbol.line,
    symbolKind: selectedSymbol.symbolKind,
    ...(typeNames.length > 1
      ? { nested: true, enclosingClass: `${packagePrefix}${rootSymbol.symbolName}` }
      : {})
  };
}

export function findClass(svc: SourceService, input: FindClassRequest): FindClassOutput {
  const className = input.className.trim();
  if (!className) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "className must be non-empty."
    });
  }
  const inputArtifactId = input.artifactId.trim();
  if (!inputArtifactId) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "artifactId must be non-empty."
    });
  }
  const artifact = svc.getArtifact(inputArtifactId);
  const artifactId = artifact.artifactId;

  const limit = Math.max(1, Math.min(input.limit ?? 20, 200));
  const warnings: string[] = [];
  const isQualified = className.includes(".");
  const binaryNames = input.classNameForm === "binary";

  if (isQualified) {
    const match = findQualifiedClassMatch(svc, artifactId, className, binaryNames);
    return finishFindClass(svc, {
      artifact,
      artifactId,
      className,
      matches: match ? [match] : [],
      warnings
    });
  }

  const result = svc.symbolsRepo.findScopedSymbols({
    artifactId,
    query: className,
    match: "exact",
    symbolKinds: TYPE_SYMBOL_KINDS,
    limit: limit * 5
  });
  // The extractor stores ONE qualifiedName per FILE (the top-level type), so a
  // nested type's row carries its OUTER type's FQN. Reporting that verbatim
  // returned a qualifiedName that did not contain the searched token at all —
  // feeding match[0] into get-class-source then fetched the wrong class.
  const candidates: FindClassMatch[] = [];
  if (binaryNames && className.includes("$")) {
    // A default-package member has a binary name with no dots. Keep simple
    // symbol matches too, since a Java identifier can contain dollars.
    const declared = findQualifiedClassMatch(svc, artifactId, className, binaryNames);
    if (declared?.nested) candidates.push(declared);
  }
  const namesByFile = new Map<string, DeclarationClassName[] | undefined>();
  for (const row of result.items) {
    const enclosingQualifiedName = fqnOfRow(row);
    const enclosingSimpleName = enclosingQualifiedName.split(".").at(-1) ?? enclosingQualifiedName;
    const nested = enclosingSimpleName !== row.symbolName;
    if (binaryNames && nested) {
      const declared = establishedTypeName(
        svc, artifactId, row.filePath, packagePrefixOf(enclosingQualifiedName), row, namesByFile
      );
      if (!declared) continue;
      candidates.push({
        qualifiedName: declared.className!,
        filePath: row.filePath,
        line: row.line,
        symbolKind: row.symbolKind,
        ...(declared.className !== declared.topLevelClassName
          ? { nested: true, enclosingClass: declared.topLevelClassName }
          : {})
      });
      continue;
    }
    let qualifiedName = nested ? `${enclosingQualifiedName}.${row.symbolName}` : enclosingQualifiedName;
    if (nested) {
      // The formula above assumes exactly one level of nesting. When the type
      // is nested two or more levels deep, reconstruct the real chain so the
      // intermediate enclosing type(s) are not silently dropped.
      const intermediateChain = resolveNestedTypeChain(svc, artifactId, row.filePath, enclosingSimpleName, row.line);
      if (intermediateChain && intermediateChain.length > 0) {
        qualifiedName = `${enclosingQualifiedName}.${[...intermediateChain, row.symbolName].join(".")}`;
      }
    }
    candidates.push({
      qualifiedName,
      filePath: row.filePath,
      line: row.line,
      symbolKind: row.symbolKind,
      ...(nested ? { nested: true, enclosingClass: enclosingQualifiedName } : {})
    });
  }
  // A top-level type named exactly like the query is what the caller almost
  // always means; a nested type that merely shares the simple name comes after.
  candidates.sort((left, right) => {
    const leftNested = left.nested === true ? 1 : 0;
    const rightNested = right.nested === true ? 1 : 0;
    if (leftNested !== rightNested) return leftNested - rightNested;
    return left.qualifiedName.localeCompare(right.qualifiedName);
  });
  const matches = candidates.slice(0, limit);
  return finishFindClass(svc, {
    artifact,
    artifactId,
    className,
    matches,
    warnings
  });
}

/**
 * Shared tail for both findClass branches: drops non-vanilla-only matches for a
 * vanilla-looking name on a partial-coverage artifact, then adds
 * coverage/namespace warnings plus a machine-usable recovery route.
 *
 * An empty result on an artifact whose index excludes net.minecraft is
 * internally consistent but externally contradictory — get-class-source answers
 * the SAME class from the binary fallback. The caller therefore gets both the
 * reason and the exact call that works.
 */
function finishFindClass(
  svc: SourceService,
  input: {
    artifact: ReturnType<SourceService["getArtifact"]>;
    artifactId: string;
    className: string;
    matches: FindClassMatch[];
    warnings: string[];
  }
): FindClassOutput {
  const { artifact, artifactId, className, warnings } = input;
  const mayNameVanilla = !isQualifiedNonVanillaClassName(className);
  const partialVanillaLookup =
    mayNameVanilla && hasPartialNetMinecraftCoverage(artifact.qualityFlags) && looksLikeDeobfuscatedClassName(className);
  const matches =
    partialVanillaLookup && !className.includes(".") && input.matches.every((match) =>
      !match.qualifiedName.startsWith("net.minecraft.") && !match.qualifiedName.startsWith("com.mojang.")
    )
      ? []
      : input.matches;
  let suggestedCall: FindClassOutput["suggestedCall"];
  if (matches.length === 0 && partialVanillaLookup) {
    warnings.push(
      `Artifact source coverage is partial and excludes net.minecraft; returning non-vanilla matches for "${className}" would be misleading. Use get-class-source/get-class-members for binary fallback or get-class-api-matrix for mapped API inspection.`
    );
    suggestedCall = buildSuggestedCall({
      tool: "get-class-source",
      params: {
        className,
        target: { kind: "artifact", artifactId },
        mode: "metadata"
      }
    }).suggestedCall;
  }
  if (matches.length === 0) {
    const hintInput = describeArtifactForNamespaceHint(artifact, className);
    const unobfuscatedVersion = unobfuscatedMinecraftVersion({
      version: hintInput.minecraftVersion,
      nativeDependency: hintInput.nativeDependency
    });
    if (mayNameVanilla && isObfuscatedNamespaceHintTrue(hintInput)) {
      warnings.push(`No exact class symbol matched "${className}". ${obfuscatedNamespaceHint(className)}`);
    } else if (unobfuscatedVersion && isObfuscatedLabelMiss(hintInput)) {
      const nearest = collectDidYouMeanCandidates(svc, artifactId, className)
        .slice(0, 3)
        .map((candidate) => `"${candidate.className}"`);
      if (mayNameVanilla || nearest.length > 0) {
        warnings.push(
          `No exact class symbol matched "${className}".` +
            (nearest.length > 0 ? ` Did you mean ${nearest.join(", ")}?` : "") +
            (mayNameVanilla ? ` ${unobfuscatedRuntimeNamesNote(unobfuscatedVersion)}` : "")
        );
      }
    }
  }
  return {
    matches,
    total: matches.length,
    warnings,
    ...(suggestedCall ? { suggestedCall } : {})
  };
}

export async function findClassIncludingNested(
  svc: SourceService,
  input: FindClassRequest
): Promise<FindClassOutput> {
  const artifact = await getIndexedArtifact(svc, input.artifactId.trim());
  if (!artifact.qualityFlags.includes("shell-jar")) return findClass(svc, input);
  const className = input.className.trim();
  if (!className) {
    throw createError({ code: ERROR_CODES.INVALID_INPUT, message: "className must be non-empty." });
  }
  const matches = await findNestedJarClasses({
    cacheDir: svc.config.cacheDir,
    artifact,
    className,
    limit: Math.max(1, Math.min(input.limit ?? 20, 200))
  });
  if (!matches.length) {
    return finishFindClass(svc, { artifact, artifactId: artifact.artifactId, className, matches, warnings: [] });
  }
  return {
    matches: input.classNameForm === "binary" ? matches.map(nestedJarMatchBinaryName) : matches,
    total: matches.length,
    warnings: []
  };
}

/** Attribute a shared binary fallback failure only to a class that jar actually contains. */
function binaryContainsClass(entries: Set<string> | undefined, lookupName: string): boolean {
  if (!entries) return false;
  let binaryName = lookupName.replaceAll(".", "/");
  while (!entries.has(`${binaryName}.class`)) {
    // A dotted nested name can have several inner parts. Try moving each
    // trailing segment from the package into the binary name in turn.
    const separator = binaryName.lastIndexOf("/");
    if (separator < 0 || lookupName.includes("$") || lookupName.includes("/")) return false;
    binaryName = `${binaryName.slice(0, separator)}$${binaryName.slice(separator + 1)}`;
  }
  return true;
}

function buildClassDecompileDeclinedError(input: {
  artifactId: string;
  className: string;
  lookupClassName: string;
  mode: SourceMode;
  mapping?: SourceMapping;
  nestedJarEntry?: string;
}): AppError {
  const location = input.nestedJarEntry === undefined ? "the artifact's binary jar" : `nested jar "${input.nestedJarEntry}"`;
  return createError({
    code: ERROR_CODES.DECOMPILE_DISABLED,
    message:
      `Source for class "${input.className}" exists only as bytecode in ${location}, and ` +
      "decompilation was declined on this call (allowDecompile: false).",
    details: {
      artifactId: input.artifactId,
      className: input.className,
      ...(input.lookupClassName !== input.className ? { lookupClassName: input.lookupClassName } : {}),
      nextAction:
        "Read the class again with allowDecompile enabled to obtain its source, or use get-class-members for its signatures. " +
        "The member lookup may decompile when it needs source fallback.",
      ...buildSuggestedCall({
        tool: "get-class-source",
        params: {
          className: input.className,
          target: { kind: "artifact", artifactId: input.artifactId },
          mode: input.mode,
          // On a reused artifact the name is read in the artifact's namespace unless the call names one.
          ...(input.mapping !== undefined ? { mapping: input.mapping } : {})
        }
      })
    }
  });
}

export async function getClassSource(
  svc: SourceService,
  input: GetClassSourceInput,
  options: GetClassSourceOptions = {}
): Promise<GetClassSourceOutput> {
  const className = input.className.trim();
  if (!className) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "className must be non-empty."
    });
  }

  const mode: SourceMode = input.mode ?? "metadata";

  const startLine = normalizeStrictPositiveInt(input.startLine, "startLine");
  const endLine = normalizeStrictPositiveInt(input.endLine, "endLine");
  let maxLines = normalizeStrictPositiveInt(input.maxLines, "maxLines");
  const maxChars = normalizeStrictPositiveInt(input.maxChars, "maxChars");
  const outputFile = normalizeOptionalString(input.outputFile);

  if (mode === "snippet" && startLine == null && endLine == null && maxLines == null) {
    maxLines = 200;
  }

  if (startLine != null && endLine != null && startLine > endLine) {
    throw createError({
      code: ERROR_CODES.INVALID_LINE_RANGE,
      message: `Invalid line range: startLine (${startLine}) is greater than endLine (${endLine}).`,
      details: { startLine, endLine }
    });
  }

  const warnings: string[] = [];
  const {
    artifactId,
    origin,
    isDecompiled,
    requestedMapping,
    mappingApplied,
    provenance,
    qualityFlags,
    sourceJarPath,
    binaryJarPath,
    version,
    coordinate,
    minecraftVersion
  } = await resolveClassArtifactContext(svc, input, warnings, "source");

  const currentSource = options.resolvedDependencySource;
  // Library sources are indexed as written. A cache hit can keep an earlier label for the same bytes.
  const resolvedSource = currentSource?.artifactId === artifactId &&
    currentSource.mappingApplied === requestedMapping && currentSource.mappingApplied !== mappingApplied &&
    sourceJarPath && !isDecompiled && artifactResolver.isDependencyLikeArtifact({ provenance, coordinate })
    ? currentSource : undefined;
  const lookupClassName = (targetMapping: SourceMapping) => resolveArtifactClassNameForLookup(svc, {
    className,
    version,
    minecraftVersion,
    sourceMapping: requestedMapping,
    targetMapping,
    sourcePriority: input.sourcePriority,
    gradleUserHome: input.gradleUserHome,
    warnings,
    context: "source lookup"
  });
  let activeArtifactId = artifactId;
  let activeOrigin = origin;
  let activeIsDecompiled = isDecompiled;
  let activeProvenance = provenance;
  let activeQualityFlags = [...qualityFlags];
  let activeMappingApplied = mappingApplied;
  let activeSourceJarPath = sourceJarPath;
  let attemptedBinaryFallback = false;
  // The binary jar whose source would have needed the decompilation this call declined.
  let fallbackDeclined: string | undefined;
  const tryBinaryFallback = async (): Promise<boolean> => {
    if (attemptedBinaryFallback) {
      return false;
    }
    attemptedBinaryFallback = true;
    const normalizedBinaryJarPath = normalizeOptionalString(binaryJarPath);
    if (!normalizedBinaryJarPath) {
      return false;
    }
    // This exact copy supplies the index. On a declined read, a pending index
    // still lets us check whether the requested class exists in the binary.
    if (normalizedBinaryJarPath === binarySnapshotPath(svc.config.sqlitePath, artifactId)) {
      if (input.allowDecompile === false && qualityFlags.includes(DEFERRED_SOURCE_INDEX)) {
        fallbackDeclined = normalizedBinaryJarPath;
      }
      return false;
    }
    if (
      activeSourceJarPath &&
      normalizePathStyle(activeSourceJarPath) === normalizePathStyle(normalizedBinaryJarPath)
    ) {
      return false;
    }

    const fallbackInput = {
      binaryJarPath: normalizedBinaryJarPath,
      ...(activeIsDecompiled && activeArtifactId === artifactId && !activeSourceJarPath
        ? { knownDecompiledArtifactId: artifactId }
        : {}),
      version,
      coordinate,
      requestedMapping,
      mappingApplied,
      provenance: activeProvenance,
      qualityFlags: activeQualityFlags,
      // A caller who declined decompilation must not pay for one here: the
      // fallback used to hardcode allowDecompile:true and silently ran a full
      // Vineflower pass on the binary jar.
      allowDecompile: input.allowDecompile
    };
    // Every class of a batch read that misses its source asks for the same
    // resolution; within one call it runs once, and each class still applies
    // the outcome to its own state below.
    const fallbackResolved = await shareWithinCall(
      `binary-fallback\u0000${JSON.stringify(fallbackInput)}`,
      () => svc.resolveBinaryFallbackArtifact(fallbackInput)
    ).catch(async (caught: unknown) => {
      if (binaryContainsClass(await binaryClassEntries(normalizedBinaryJarPath), activeLookupClassName)) throw caught;
      return undefined;
    });
    if (!fallbackResolved && input.allowDecompile === false) {
      // A binary jar without source resolves only through the decompiler.
      fallbackDeclined = normalizedBinaryJarPath;
    }
    if (!fallbackResolved || fallbackResolved.artifactId === activeArtifactId) {
      return false;
    }

    activeArtifactId = fallbackResolved.artifactId;
    activeOrigin = fallbackResolved.origin;
    activeIsDecompiled = fallbackResolved.isDecompiled;
    activeMappingApplied = fallbackResolved.mappingApplied ?? activeMappingApplied;
    activeProvenance = fallbackResolved.provenance ?? activeProvenance;
    activeQualityFlags = dedupeQualityFlags([...(fallbackResolved.qualityFlags ?? []), "binary-fallback"]);
    activeSourceJarPath = fallbackResolved.sourceJarPath;
    warnings.push(
      `Falling back to binary artifact "${normalizedBinaryJarPath}" because source coverage for "${className}" was incomplete.`
    );
    if (activeMappingApplied !== requestedMapping) {
      warnings.push(
        `Fallback source text is indexed in ${activeMappingApplied} names; returned source is not remapped to ${requestedMapping}.`
      );
    }
    return true;
  };

  const tryNestedJarRedirect = async (lookupClassName: string): Promise<boolean> => {
    const inventory = activeProvenance?.nestedJars;
    const outerJarPath = normalizeOptionalString(binaryJarPath);
    if (!inventory || inventory.length === 0 || !outerJarPath) {
      return false;
    }
    const shellArtifactId = activeArtifactId;
    const match = await resolveUniqueNestedJarForClass({
      cacheDir: svc.config.cacheDir,
      outerJarPath,
      outerArtifactId: shellArtifactId,
      inventory,
      className: lookupClassName
    });
    if (!match) {
      return false;
    }
    const redirectResolved = await svc.resolveArtifact({
      target: { kind: "jar", value: match.extractedPath },
      mapping: input.mapping,
      sourcePriority: input.sourcePriority,
      allowDecompile: input.allowDecompile,
      projectPath: input.projectPath,
      gradleUserHome: input.gradleUserHome
    }).catch((caught: unknown) => {
      // The nested lookup already proved the class is present. A direct jar
      // resolve under false reports a missing sources jar when decompilation is declined.
      if (input.allowDecompile === false && isAppError(caught) && caught.code === ERROR_CODES.SOURCE_NOT_FOUND) {
        throw buildClassDecompileDeclinedError({
          artifactId: shellArtifactId,
          className,
          lookupClassName,
          mode,
          mapping: input.mapping,
          nestedJarEntry: match.entryName
        });
      }
      throw caught;
    });
    activeArtifactId = redirectResolved.artifactId;
    activeOrigin = redirectResolved.origin;
    // Only the inner jar describes the derivation of the redirected source.
    activeIsDecompiled = redirectResolved.isDecompiled;
    activeMappingApplied = redirectResolved.mappingApplied ?? activeMappingApplied;
    activeProvenance = redirectResolved.provenance
      ? {
          ...redirectResolved.provenance,
          nestedJar: { entryName: match.entryName, shellArtifactId }
        }
      : activeProvenance;
    activeQualityFlags = dedupeQualityFlags([
      ...redirectResolved.qualityFlags,
      "nested-jar-redirect"
    ]);
    activeSourceJarPath = redirectResolved.resolvedSourceJarPath;
    warnings.push(
      `Class "${className}" lives in nested jar "${match.entryName}" bundled by the shell jar; the lookup was redirected there automatically. The returned artifactId identifies only that nested jar, not the shell: searching it covers that jar's classes only. Use the shell artifact with find-class for the other bundled jars.`
    );
    return true;
  };

  const directSource = resolvedSource && resolveReadableClassFile(svc, artifactId, className);
  const usedResolvedDependencySource = resolvedSource !== undefined && directSource?.row !== undefined;
  let activeLookupClassName = usedResolvedDependencySource ? className : await lookupClassName(activeMappingApplied);
  let { filePath: matchedPath, row } = directSource && activeLookupClassName === className
    ? directSource
    : resolveReadableClassFile(svc, activeArtifactId, activeLookupClassName);
  if (usedResolvedDependencySource) {
    activeMappingApplied = resolvedSource.mappingApplied;
    activeProvenance = resolvedSource.provenance;
  }
  if (!row && !activeQualityFlags.includes("shell-jar") && await tryBinaryFallback()) {
    activeLookupClassName = await lookupClassName(activeMappingApplied);
    const fallback = resolveReadableClassFile(svc, activeArtifactId, activeLookupClassName);
    row = fallback.filePath === undefined && matchedPath !== undefined
      ? svc.filesRepo.getFileContent(activeArtifactId, matchedPath)
      : fallback.row;
    matchedPath = fallback.filePath ?? matchedPath;
  }
  const indexShellClass = async (): Promise<boolean> => {
    const shell = svc.getArtifact(activeArtifactId);
    if (!binaryContainsClass(await shellClassEntries(shell), activeLookupClassName)) return false;
    if (input.allowDecompile === false && !shell.isDecompiled) {
      throw buildClassDecompileDeclinedError({
        artifactId, className, lookupClassName: activeLookupClassName, mode, mapping: input.mapping,
        nestedJarEntry: activeProvenance?.nestedJar?.entryName
      });
    }
    activeIsDecompiled = (await buildShellIndex(svc, shell)).isDecompiled;
    return true;
  };
  if (!row && activeQualityFlags.includes("shell-jar")) {
    // Bundled jars that were extracted before stay readable when the outer jar is gone.
    let unreadable: unknown;
    const own = await indexShellClass().catch((error) => {
      if (!isAppError(error) || error.code !== ERROR_CODES.JAR_NOT_FOUND) throw error;
      unreadable = error;
    });
    if (!own) {
      const redirected = await tryNestedJarRedirect(activeLookupClassName);
      if (!redirected && unreadable) throw unreadable;
      if (redirected && activeQualityFlags.includes("shell-jar")) await indexShellClass();
    }
    const source = resolveReadableClassFile(svc, activeArtifactId, activeLookupClassName);
    matchedPath = source.filePath ?? matchedPath;
    row = source.row;
  }
  if (!row) {
    if (fallbackDeclined && binaryContainsClass(await binaryClassEntries(fallbackDeclined), activeLookupClassName)) {
      throw buildClassDecompileDeclinedError({
        artifactId, className, lookupClassName: activeLookupClassName, mode, mapping: input.mapping
      });
    }
    throw buildClassSourceNotFoundError(svc, {
      artifactId: activeArtifactId,
      requestedArtifactId: artifactId,
      className,
      lookupClassName: activeLookupClassName,
      // The REQUESTED artifact's namespace and quality, matching the artifactId this
      // error reports. The nested-jar redirect replaces the active values with the
      // inner jar's, which would otherwise describe an artifact the caller never named.
      mappingApplied,
      requestedMapping,
      qualityFlags,
      callerSuppliedMapping: input.mapping,
      nativeDependency: artifactResolver.isDependencyLikeArtifact({ provenance, coordinate }),
      attemptedBinaryFallback,
      filePath: matchedPath,
      targetKind: input.target?.kind,
      targetValue:
        input.target && "value" in input.target ? input.target.value : undefined,
      scope: input.scope,
      projectPath: input.projectPath,
      version,
      nestedJars: activeProvenance?.nestedJars
    });
  }

  const { filePath } = row;
  const snippet = buildClassSourceSnippet({
    filePath,
    content: row.content,
    mode,
    startLine,
    endLine,
    maxLines,
    maxChars
  });
  let sourceText = snippet.sourceText;
  const totalLines = snippet.totalLines;
  const returnedStart = snippet.returnedStart;
  const returnedEnd = snippet.returnedEnd;
  const truncated = snippet.truncated;
  const charsTruncated = snippet.charsTruncated;

  let resolvedOutputFile: string | undefined;
  if (outputFile) {
    const outputPath = await writeSourceToOutputFile(outputFile, sourceText);
    resolvedOutputFile = outputPath;
    sourceText = `[Written to ${outputPath}]`;
  }

  const normalizedProvenance = withUnobfuscatedRuntimeFlag(
    activeProvenance ??
      buildFallbackProvenance(svc, {
        artifactId: activeArtifactId,
        origin: activeOrigin,
        requestedMapping,
        mappingApplied: activeMappingApplied
      })
  );

  const reportedMapping = reportedNamespace(
    activeMappingApplied,
    artifactResolver.isProvenUnobfuscatedRuntime(normalizedProvenance)
  );

  const nextStartLine = snippet.nextStartLine;
  // Continuation guidance: when output was truncated and was not redirected to
  // a file, hand the caller the next line to read plus a replayable call that
  // re-reads from the already-resolved artifact (no re-resolution needed).
  // nextStartLine is only set for snippet/full mode, so `mode` here is never
  // "metadata". The caller's original endLine window is preserved so the
  // continuation never reads past the requested range.
  const continuation =
    nextStartLine != null && !resolvedOutputFile
      ? buildSuggestedCall({
          tool: "get-class-source",
          params: {
            className,
            target: { kind: "artifact", artifactId: activeArtifactId },
            mode,
            startLine: nextStartLine,
            ...(input.endLine != null ? { endLine: input.endLine } : {}),
            ...(maxLines != null ? { maxLines } : {}),
            ...(input.maxChars != null ? { maxChars: input.maxChars } : {})
          }
        })
      : undefined;

  // Decompiled source text can use different method/accessor names than the jar
  // the workspace actually compiles against (e.g. `getGameRenderState()` in the
  // decompiled source vs `gameRenderState()` in the runtime jar). Flag it so
  // callers verify names against get-class-members (bytecode-derived) before
  // copying signatures out of this source.
  //
  // The gate is the persisted `isDecompiled` flag, never `origin === "decompiled"`:
  // origin records WHERE the bytes came from, derivation records WHETHER the text
  // was decompiled, and the two disagree. A Jar-in-Jar shell keeps the origin the
  // resolver chose while ingest clears its derivation flag (src/source/indexer.ts),
  // so an origin-keyed gate warned about decompiled signatures for a jar that holds
  // no source at all. file-access, search, artifact-resolver and the mapping
  // pipeline all read the boolean; do not "restore consistency" by keying this
  // back on the origin.
  if (activeIsDecompiled) {
    activeQualityFlags = dedupeQualityFlags([
      ...activeQualityFlags,
      "decompiled-source-signatures-unverified"
    ]);
    warnings.push(
      "Source is decompiled: method/accessor names may differ from the jar the workspace "
      + "compiles against. Confirm signatures with get-class-members (bytecode-derived) "
      + "before copying names from this source."
    );
  }

  return {
    className,
    mode,
    sourceText,
    ...(options.includeSourceFilePath ? { sourceFilePath: filePath } : {}),
    ...(usedResolvedDependencySource ? { usedResolvedDependencySource: true } : {}),
    totalLines,
    ...(mode !== "metadata" ? { returnedRange: { start: returnedStart, end: returnedEnd } } : {}),
    truncated,
    ...(charsTruncated ? { charsTruncated } : {}),
    ...(snippet.outOfRange ? { outOfRange: true } : {}),
    ...(nextStartLine != null ? { nextStartLine } : {}),
    origin: activeOrigin,
    artifactId: activeArtifactId,
    requestedMapping,
    mappingApplied: reportedMapping,
    returnedNamespace: reportedMapping,
    provenance: normalizedProvenance,
    qualityFlags: activeQualityFlags,
    artifactContents: svc.buildArtifactContentsSummary({
      origin: activeOrigin,
      sourceJarPath: activeSourceJarPath,
      isDecompiled: activeIsDecompiled,
      qualityFlags: activeQualityFlags
    }),
    ...(continuation?.suggestedCall ? { suggestedCall: continuation.suggestedCall } : {}),
    ...(resolvedOutputFile ? { outputFile: resolvedOutputFile } : {}),
    warnings
  };
}

function isMissingBinaryClass(error: unknown): boolean {
  return isAppError(error) && error.code === ERROR_CODES.CLASS_NOT_FOUND &&
    error.details?.classEntry !== "unreadable";
}

export async function getClassMembers(svc: SourceService, input: GetClassMembersInput): Promise<GetClassMembersOutput> {
  const className = input.className.trim();
  if (!className) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "className must be non-empty."
    });
  }

  // An unsupported mapping is reported before any other option error.
  normalizeMapping(input.mapping);

  const access = normalizeMemberAccess(input.access);
  const countHidden = input.countHiddenByAccess && access === "public";
  const includeSynthetic = input.includeSynthetic ?? false;
  const includeInherited = input.includeInherited ?? false;
  const memberPattern = normalizeOptionalString(input.memberPattern);
  const parsedMaxMembers = normalizeStrictPositiveInt(input.maxMembers, "maxMembers");
  const maxMembers = parsedMaxMembers == null ? 150 : Math.min(parsedMaxMembers, 5000);

  const warnings: string[] = [];
  if (parsedMaxMembers != null && parsedMaxMembers > 5000) {
    warnings.push(`maxMembers was clamped to 5000 from ${parsedMaxMembers}.`);
  }

  const {
    artifactId,
    origin,
    isDecompiled,
    requestedMapping,
    mappingApplied,
    provenance,
    qualityFlags,
    sourceJarPath,
    binaryJarPath,
    version,
    coordinate,
    minecraftVersion
  } = await resolveClassArtifactContext(svc, input, warnings);

  if (requestedMapping !== "obfuscated" && !version) {
    throw createError({
      code: ERROR_CODES.MAPPING_NOT_APPLIED,
      message: `Non-obfuscated mapping "${requestedMapping}" requires a version, but none was resolved.`,
      details: {
        mapping: requestedMapping,
        nextAction:
          "Resolve with target: { kind: \"version\", value: ... } or specify a versioned coordinate.",
        ...buildSuggestedCall({ tool: "list-versions", params: {} })
      }
    });
  }

  if (!binaryJarPath) {
    // The override below applies whenever the TOOL, not the caller, is
    // answerable for this artifact carrying no binary jar.
    //
    // The inference reads ONLY what the wire request could express. A caller
    // who passed `target: { kind: "jar", ... }` named the exact jar, so its
    // lack of a binary companion is input they can change. No other target
    // kind gives them that: `version`, `coordinate`, `workspace` and
    // `dependency` leave the choice of artifact to this tool outright, and
    // `artifact` only looks like an exception - the caller does supply the id,
    // but supplying one is not vetting it (see below), so they still had no
    // way to choose differently.
    //
    // `artifactId` is deliberately NOT read here. It is not a wire field on
    // `get-class-members` at all: the schema offers `target: { kind:
    // "artifact", artifactId }`, and `normalizeSourceLookupTarget` flattens
    // that to a bare `artifactId` one function before this one runs. So the
    // presence of `artifactId` says only which request SHAPE was used, never
    // who chose the artifact - an artifactId is an opaque handle whose holder
    // cannot know whether it carries a binary jar, and `resolveArtifactTargetSchema`
    // does not even accept one, so they cannot re-resolve it either. Blaming
    // them for it invites an endless retry of an input that was never at
    // fault. `batch-class-members` proved the point: it publishes a failed
    // entry beside a `suggestedCall` naming the artifact IT resolved, whose
    // verbatim replay used to return the identical failure relabelled
    // `code_issue`.
    //
    // A caller that resolves an artifact on the user's behalf and then
    // dispatches by its id - `batch-class-members`, `inspect-minecraft`'s
    // class-members task - states the answer through `artifactSelectedBy`, and
    // when set it WINS over the inference in both directions.
    const artifactWasCallerNamed =
      input.artifactSelectedBy != null
        ? input.artifactSelectedBy === "caller"
        : input.target?.kind === "jar";
    throw createError({
      code: ERROR_CODES.CONTEXT_UNRESOLVED,
      message: `Class members require a binary jar, but artifact "${artifactId}" has no binaryJarPath.`,
      details: {
        artifactId,
        className,
        // `ERR_CONTEXT_UNRESOLVED` classifies as `code_issue` by code, which is
        // right for the sibling case (a caller naming a version no artifact
        // carries) and wrong when the artifact was resolved by the TOOL, since
        // whether it carries a binary jar is not something that request could
        // express. Published as caller-fixable it invites an endless retry of
        // an input that was never at fault, so this site overrides the default
        // for the tool-resolved case only.
        issueOrigin: artifactWasCallerNamed ? undefined : "tool_issue",
        nextAction:
          "Resolve with target: { kind: \"jar\" | \"version\", value: ... } or use an artifact that has a binary jar. " +
          "To tell whether an artifact carries one, call manage-cache with action=\"inspect\", selector: { artifactId: ... } and include: [\"cacheEntries\"]: " +
          "the cacheEntries block reports meta.binaryJarPath from the artifact's stored row - the same row this lookup reads - and omits it when the row has none. " +
          "The include is required: manage-cache defaults to detail: \"summary\", which drops the cacheEntries block entirely (detail: \"standard\" or \"full\" opts it back in too)."
      }
    });
  }

  const lookupClassName = await resolveArtifactClassNameForLookup(svc, {
    className,
    version,
    minecraftVersion,
    sourceMapping: requestedMapping,
    targetMapping: mappingApplied,
    sourcePriority: input.sourcePriority,
    gradleUserHome: input.gradleUserHome,
    warnings,
    context: "binary lookup"
  });

  let signatureContext: ExplorerResponseContext;
  let signatureConstructors: SignatureMember[];
  let signatureFields: SignatureMember[];
  let signatureMethods: SignatureMember[];
  let binaryExtractionFailed = false;
  let binaryExtractionFailureReason: string | undefined;
  let nestedJarRedirect: { entryName: string; shellArtifactId: string } | undefined;
  // A dependency (Maven/Gradle) artifact is served from its real cache path, in
  // which no number is a Minecraft version: the path yields a cache-layout
  // constant or the dependency's own coordinate version, and `version` here is
  // likewise that coordinate version. Every minecraftVersion source available on
  // this path is therefore wrong for such an artifact, so all of them are gated
  // below and the response reports the "unknown" sentinel instead.
  const dependencyOrigin = artifactResolver.isDependencyLikeArtifact({ provenance, coordinate });
  const readIndexedMembers = async () => {
    await getIndexedArtifact(svc, artifactId, input.allowDecompile === false
      ? () => createError({ code: ERROR_CODES.DECOMPILE_DISABLED, message: "The source index needed for member fallback requires decompilation." })
      : undefined);
    return getClassMembers(svc, input);
  };
  let signatureJarPath = binaryJarPath;
  const fetchSignature = (jarPath: string) =>
    svc.explorerService.getSignature({
      fqn: lookupClassName,
      jarPath,
      access: countHidden ? "all" : access,
      includeSynthetic,
      includeInherited,
      memberPattern: requestedMapping === mappingApplied ? memberPattern : undefined,
      dependencyOrigin,
      ...(jarPath === binarySnapshotPath(svc.config.sqlitePath, artifactId)
        ? { originalJarPath: provenance?.resolvedFrom?.binaryJarPath }
        : {})
    });
  try {
    let signature;
    try {
      signature = await fetchSignature(binaryJarPath);
    } catch (missError) {
      if (!isMissingBinaryClass(missError)) throw missError;
      let inventory = provenance?.nestedJars;
      let outerSignature = artifactId;
      if (!inventory && origin === "local-jar" && sourceJarPath) {
        // A source-backed index has no shell inventory. Its ID can stay
        // unchanged when a rebuild replaces the binary and its bundled jars.
        const shell = await shareWithinCall(`member-shell\u0000${binaryJarPath}`, async () => {
          const entries = await detectShellJarInventory(binaryJarPath);
          if (!entries) return undefined;
          const identity = await jarArtifactIdentity(binaryJarPath);
          return { entries, signature: identity.artifactId };
        });
        if (!shell) throw missError;
        inventory = shell.entries;
        outerSignature = shell.signature;
      }
      if (!inventory?.length) throw missError;
      const match = await resolveUniqueNestedJarForClass({
        cacheDir: svc.config.cacheDir,
        outerJarPath: binaryJarPath,
        outerArtifactId: artifactId,
        outerSignature,
        inventory,
        className: lookupClassName
      });
      if (!match) {
        throw missError;
      }
      nestedJarRedirect = { entryName: match.entryName, shellArtifactId: artifactId };
      signatureJarPath = match.extractedPath;
      signature = await fetchSignature(signatureJarPath);
      warnings.push(
        `Class "${className}" lives in nested jar "${match.entryName}" bundled by the shell jar; members were read from it.`
      );
    }
    warnings.push(...signature.warnings);
    signatureContext = signature.context;
    // Member annotations are opt-in: strip them unless requested. The
    // annotationDefault of annotation-type members is always kept. Cached
    // signature objects must not be mutated, so stripping copies.
    const stripAnnotations = (member: SignatureMember): SignatureMember => {
      if (!member.annotations) {
        return member;
      }
      const { annotations: _omitted, ...rest } = member;
      return rest;
    };
    const includeAnnotations = input.includeAnnotations ?? false;
    signatureConstructors = includeAnnotations
      ? signature.constructors
      : signature.constructors.map(stripAnnotations);
    signatureFields = includeAnnotations ? signature.fields : signature.fields.map(stripAnnotations);
    signatureMethods = includeAnnotations ? signature.methods : signature.methods.map(stripAnnotations);
  } catch (error) {
    if (isAppError(error) && error.code === ERROR_CODES.NESTED_JAR_AMBIGUOUS) {
      // A class living in several nested jars needs the caller's choice; the
      // candidates error must not degrade into a members_unavailable response.
      throw error;
    }
    if (isMissingBinaryClass(error)) {
      if (qualityFlags.includes(DEFERRED_SOURCE_INDEX)) return readIndexedMembers();
      // Re-raise with the shared recovery shape (find-class/api-matrix
      // suggestedCall, namespace + scope hints) instead of the sparse bytecode
      // error, so members and source agree on CLASS_NOT_FOUND guidance.
      throw buildClassSourceNotFoundError(svc, {
        artifactId,
        className,
        lookupClassName,
        mappingApplied,
        requestedMapping,
        qualityFlags,
        callerSuppliedMapping: input.mapping,
        nativeDependency: artifactResolver.isDependencyLikeArtifact({ provenance, coordinate }),
        attemptedBinaryFallback: true,
        targetKind: input.target?.kind,
        targetValue:
          input.target && "value" in input.target ? input.target.value : undefined,
        scope: input.scope,
        projectPath: input.projectPath,
        version,
        nestedJars: provenance?.nestedJars
      });
    }
    binaryExtractionFailed = true;
    binaryExtractionFailureReason = error instanceof Error ? error.message : String(error);
    signatureContext = {
      minecraftVersion: dependencyOrigin ? "unknown" : version ?? "unknown",
      mappingType: "unknown",
      mappingNamespace: mappingApplied === "intermediary" ? "obfuscated" : mappingApplied,
      jarSignature: "",
      generatedAt: new Date().toISOString()
    };
    signatureConstructors = [];
    signatureFields = [];
    signatureMethods = [];
  }

  const remapOptions = {
    jarPath: signatureJarPath,
    version,
    minecraftVersion,
    mappingApplied,
    requestedMapping,
    sourcePriority: input.sourcePriority,
    gradleUserHome: input.gradleUserHome,
    memberPattern
  };
  const remapped = await remapAndCountMembers(svc, {
    ...remapOptions,
    signatureConstructors: countHidden ? signatureConstructors.filter(hasPublicVisibility) : signatureConstructors,
    signatureFields: countHidden ? signatureFields.filter(hasPublicVisibility) : signatureFields,
    signatureMethods: countHidden ? signatureMethods.filter(hasPublicVisibility) : signatureMethods,
    warnings
  });
  const counts: GetClassMembersOutput["counts"] = remapped.counts;
  if (countHidden) {
    let hidden = signatureConstructors.length + signatureFields.length + signatureMethods.length - counts.total;
    if (memberPattern && requestedMapping !== mappingApplied) {
      // Only this pattern needs hidden names translated. Keep their warnings out of the listing.
      const isHidden = (member: SignatureMember) => !hasPublicVisibility(member);
      const matches = await remapAndCountMembers(svc, {
        ...remapOptions,
        signatureConstructors: signatureConstructors.filter(isHidden),
        signatureFields: signatureFields.filter(isHidden),
        signatureMethods: signatureMethods.filter(isHidden),
        warnings: []
      });
      hidden = matches.counts.total;
    }
    if (hidden > 0) counts.hiddenByAccess = hidden;
  }
  // Offset cursor over the flat [constructors, fields, methods] member sequence.
  // The context key ties a cursor to this exact query so a stale cursor restarts.
  const memberCursorContext = buildPageContextKey([
    artifactId,
    lookupClassName,
    requestedMapping,
    mappingApplied,
    access,
    includeSynthetic,
    includeInherited,
    memberPattern
  ]);
  const { offset: memberOffset, cursorIgnored: memberCursorIgnored } = resolveCursorOffset(
    input.cursor,
    memberCursorContext
  );
  const sliced = sliceMembersWithLimit(remapped, counts.total, maxMembers, warnings, memberOffset);
  const constructors = sliced.constructors;
  const fields = sliced.fields;
  const methods = sliced.methods;
  // Slim the wire member shape: hoist a shared ownerFqn, drop accessFlags, omit
  // isSynthetic:false, and drop FIELD jvmDescriptor unless includeDescriptors.
  // Internal SignatureMember arrays above stay intact.
  const projection = input.projection ?? "full";
  const projectedMembers = projectMembersByLevel(
    projectMembersForWire(
      { constructors, fields, methods },
      includeInherited,
      input.includeDescriptors ?? false
    ),
    projection
  );
  const truncated = sliced.truncated;
  const nextCursor =
    sliced.nextOffset != null ? encodeOffsetCursor(sliced.nextOffset, memberCursorContext) : undefined;

  const baseProvenance = withUnobfuscatedRuntimeFlag(
    provenance ??
      buildFallbackProvenance(svc, {
        artifactId,
        origin,
        requestedMapping,
        mappingApplied
      })
  );
  const normalizedProvenance = nestedJarRedirect
    ? { ...baseProvenance, nestedJar: nestedJarRedirect }
    : baseProvenance;

  let decompiledFallback: DecompiledFallback | undefined;
  let decompiledMemberCounts: GetClassMembersOutput["decompiledMemberCounts"];
  let fallbackQualityFlags = qualityFlags;

  if (counts.total === 0 && !counts.hiddenByAccess) {
    if (qualityFlags.includes(DEFERRED_SOURCE_INDEX)) return readIndexedMembers();
    const namespaceMismatch = requestedMapping !== mappingApplied;
    const fallbackPattern = namespaceMismatch ? undefined : memberPattern;
    const sourceFallback = buildDecompiledFallback(svc, artifactId, lookupClassName, fallbackPattern, maxMembers);
    if (sourceFallback) {
      decompiledFallback = projectDecompiledFallback(sourceFallback.fallback, projection);
      decompiledMemberCounts = sourceFallback.counts;
      fallbackQualityFlags = dedupeQualityFlags([
        ...qualityFlags,
        "members-from-decompiled-source"
      ]);
      const namespaceNote = namespaceMismatch
        ? ` Member names are in ${mappingApplied} (artifact namespace); the request asked for ${requestedMapping}.`
        : "";
      warnings.push(
        "Bytecode member enumeration returned zero; populated decompiledFallback from decompiled source. "
        + "Descriptors and access modifiers are unavailable — use get-class-source for full details."
        + namespaceNote
      );
      if (sourceFallback.truncated) {
        const returnedTotal =
          decompiledFallback.constructors.length
          + decompiledFallback.fields.length
          + decompiledFallback.methods.length;
        warnings.push(`Member list was truncated to ${returnedTotal} entries (from ${sourceFallback.counts.total}).`);
      }
      if (namespaceMismatch && memberPattern) {
        warnings.push(
          `memberPattern="${memberPattern}" was not applied to decompiledFallback because the artifact namespace (${mappingApplied}) differs from the requested namespace (${requestedMapping}); filter the response client-side after mapping.`
        );
      }
    }
  }

  const provenUnobfuscatedRuntime = artifactResolver.isProvenUnobfuscatedRuntime(normalizedProvenance);

  let statusFields: Pick<GetClassMembersOutput, "status" | "unavailableReason" | "suggestedCall"> = {};
  if (!MEMBERS_STATUS_LEGACY) {
    let status: GetClassMembersStatus;
    let unavailableReason: string | undefined;
    let suggestedCall: GetClassMembersOutput["suggestedCall"];
    if (counts.total > 0) {
      status = "ok";
    } else if (decompiledFallback) {
      status = "partial";
    } else if (binaryExtractionFailed) {
      status = "members_unavailable";
      unavailableReason =
        binaryExtractionFailureReason
        ?? `binary extraction failed for "${className}".`;
      suggestedCall = buildSuggestedCall({
        tool: "get-class-source",
        params: {
          target: { kind: "artifact", artifactId },
          className,
          mode: "snippet",
          mapping: requestedMapping
        }
      }).suggestedCall;
    } else {
      status = "ok";
    }
    statusFields = {
      status,
      ...(unavailableReason ? { unavailableReason } : {}),
      ...(suggestedCall ? { suggestedCall } : {})
    };
  }

  return {
    className,
    members: projectedMembers,
    counts,
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
    ...(memberCursorIgnored ? { cursorIgnored: true } : {}),
    context: {
      ...signatureContext,
      // The jar-derived context describes the BYTECODE the reader opened. The
      // members handed back have already been remapped into requestedMapping,
      // so echoing the jar namespace here contradicted `returnedNamespace` in
      // the same payload. Report what the response actually contains, and fill
      // the version the resolver established when the jar path yielded none —
      // except for a dependency artifact, whose resolver-side `version` is its
      // own coordinate version, not Minecraft's. Filling it here would only
      // swap one wrong value for another.
      ...(signatureContext.minecraftVersion === "unknown" && version && !dependencyOrigin
        ? { minecraftVersion: version }
        : {}),
      mappingNamespace: reportedNamespace(requestedMapping, provenUnobfuscatedRuntime)
    },
    origin,
    artifactId,
    requestedMapping,
    mappingApplied: reportedNamespace(mappingApplied, provenUnobfuscatedRuntime),
    returnedNamespace: reportedNamespace(requestedMapping, provenUnobfuscatedRuntime),
    provenance: normalizedProvenance,
    qualityFlags: fallbackQualityFlags,
    artifactContents: svc.buildArtifactContentsSummary({
      origin,
      sourceJarPath,
      isDecompiled,
      qualityFlags: fallbackQualityFlags
    }),
    ...(decompiledFallback ? { decompiledFallback } : {}),
    ...(decompiledMemberCounts ? { decompiledMemberCounts } : {}),
    ...statusFields,
    warnings
  };
}

type ClassArtifactContextInput = Pick<
  GetClassSourceInput & GetClassMembersInput,
  | "artifactId"
  | "target"
  | "mapping"
  | "sourcePriority"
  | "allowDecompile"
  | "projectPath"
  | "gradleUserHome"
  | "scope"
  | "preferProjectVersion"
  | "strictVersion"
>;

type ClassArtifactContext = {
  artifactId: string;
  origin: ResolvedSourceArtifact["origin"];
  isDecompiled: boolean;
  requestedMapping: SourceMapping;
  mappingApplied: SourceMapping;
  provenance: ArtifactProvenance | undefined;
  qualityFlags: string[];
  sourceJarPath: string | undefined;
  binaryJarPath: string | undefined;
  version: string | undefined;
  coordinate: string | undefined;
  /** `version` when it names Minecraft itself; undefined for a dependency artifact. */
  minecraftVersion: string | undefined;
};

/**
 * Shared front half of get-class-source and get-class-members: validates the
 * artifactId/target choice, loads or resolves the artifact, settles its
 * version and namespace, and appends resolution warnings to `warnings`.
 */
async function resolveClassArtifactContext(
  svc: SourceService,
  input: ClassArtifactContextInput,
  warnings: string[],
  requireIndex?: "source"
): Promise<ClassArtifactContext> {
  const normalizedArtifactId = normalizeOptionalString(input.artifactId);
  if (normalizedArtifactId && input.target) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "artifactId and target are mutually exclusive.",
      details: { artifactId: normalizedArtifactId, target: input.target }
    });
  }

  let artifactId: string;
  let origin: ResolvedSourceArtifact["origin"];
  // Derivation, tracked separately from origin: whether the indexed text was
  // produced by decompiling bytecode. Only the persisted flag answers that.
  let isDecompiled: boolean;
  let requestedMapping: SourceMapping = normalizeMapping(input.mapping);
  let mappingApplied: SourceMapping;
  let provenance: ArtifactProvenance | undefined;
  let qualityFlags: string[];
  let sourceJarPath: string | undefined;
  let binaryJarPath: string | undefined;
  let version: string | undefined;
  let coordinate: string | undefined;
  if (!normalizedArtifactId) {
    if (!input.target) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "Either artifactId or target must be provided."
      });
    }

    const resolved = await svc.resolveArtifact({
      target: input.target,
      mapping: input.mapping,
      sourcePriority: input.sourcePriority,
      allowDecompile: input.allowDecompile,
      projectPath: input.projectPath,
      gradleUserHome: input.gradleUserHome,
      scope: input.scope,
      preferProjectVersion: input.preferProjectVersion,
      strictVersion: input.strictVersion
    });
    artifactId = resolved.artifactId;
    origin = resolved.origin;
    isDecompiled = resolved.isDecompiled;
    warnings.push(...resolved.warnings);
    requestedMapping = resolved.requestedMapping;
    mappingApplied = resolved.mappingApplied;
    provenance = resolved.provenance;
    qualityFlags = [...resolved.qualityFlags];
    sourceJarPath = resolved.resolvedSourceJarPath;
    binaryJarPath = resolved.binaryJarPath;
    version = resolved.version;
    coordinate = resolved.coordinate;
  } else {
    const artifact = requireIndex === "source" && input.allowDecompile !== false
      ? await getIndexedArtifact(svc, normalizedArtifactId)
      : svc.getArtifact(normalizedArtifactId);
    artifactId = artifact.artifactId;
    origin = artifact.origin;
    isDecompiled = artifact.isDecompiled;
    requestedMapping = inheritArtifactMapping(input.mapping, artifact);
    mappingApplied = artifact.mappingApplied ?? requestedMapping;
    provenance = artifact.provenance;
    qualityFlags = artifact.qualityFlags;
    sourceJarPath = artifact.sourceJarPath;
    binaryJarPath = artifact.binaryJarPath;
    version = artifact.version;
    coordinate = artifact.coordinate;
  }

  version = await artifactResolver.resolveVersionContext(svc, {
    version,
    provenance,
    coordinate,
    projectPath: input.projectPath,
    preferProjectVersion: input.preferProjectVersion,
    warnings
  });

  // Only the Minecraft RUNTIME earns the unobfuscated relabel. `version` here
  // falls back to the coordinate's own version segment, and a library's release
  // number is not a Minecraft version: `org.jetbrains:annotations:26.0.2` parses
  // as a modern Minecraft release and is nothing of the sort. The resolver has
  // already ruled on such an artifact - it is served in its native namespace,
  // reported `mappingApplied: "obfuscated"`, flagged `dependency-mapping-unverified`
  // and warned about - so relabelling it here would contradict the flag and the
  // warning travelling in the same payload. The same rule covers the class- and
  // member-name lookups: their 26.1+ identity shortcut trusts only a Minecraft
  // version, so a library's 26.x-shaped release number keeps the lookup (and its
  // warnings) that any other library gets.
  const dependencyLike = artifactResolver.isDependencyLikeArtifact({ provenance, coordinate });
  if (!dependencyLike) {
    mappingApplied = reconcileUnobfuscatedNamespace(version, requestedMapping, mappingApplied);
  }
  const minecraftVersion = dependencyLike ? undefined : version;

  return {
    artifactId,
    origin,
    isDecompiled,
    requestedMapping,
    mappingApplied,
    provenance,
    qualityFlags,
    sourceJarPath,
    binaryJarPath,
    version,
    coordinate,
    minecraftVersion
  };
}
