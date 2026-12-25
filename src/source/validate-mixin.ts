import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, dirname, resolve as resolvePath } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";

import fastGlob from "fast-glob";

import { withCallScope } from "../call-scope.js";
import { type AppError, ERROR_CODES, createError, isAppError } from "../errors.js";
import { normalizeOptionalProjectPath } from "../gradle-paths.js";
import {
  type IssueConfidence,
  type MixinValidationProvenance,
  type MixinValidationResult,
  type MixinStageBudgets,
  loadMixinStageBudgets,
  refreshMixinValidationOutcome,
  validateParsedMixin
} from "../mixin-validator.js";
import { selectNestedMixin } from "../mixin-parser.js";
import type { MissingMixinMember } from "../mixin/types.js";
import { isSkippedForOutsideTarget } from "../mixin/parsed-validator.js";
import { normalizePathForHost } from "../path-converter.js";
import type { SourceService } from "../source-service.js";
import type {
  ValidateMixinBatchResult,
  ValidateMixinInput,
  ValidateMixinOptions,
  ValidateMixinOutput,
  ValidateMixinResultSource
} from "../source-service.js";
import { NOOP_STAGE_EMITTER, type StageEmitter } from "../stage-emitter.js";
import type { ArtifactScope, MappingSourcePriority } from "../types.js";
import type { FindMappingOutput as MappingFindMappingOutput } from "../mapping-service.js";
import { reportedNamespace } from "../mapping-pipeline-service.js";
import { isUnobfuscatedVersion } from "../version-service.js";
import type { SymbolHierarchyCache } from "./lifecycle/inherited-symbol.js";
import {
  type MixinPipelineSeed,
  type MutableMixinPipelineContext,
  type ValidateMixinStage,
  createMixinPipelineContext
} from "./validate-mixin/pipeline-context.js";
import { checkInjectors, createInjectionCaches } from "./validate-mixin/pipeline/injections.js";
import { runResolveStage } from "./validate-mixin/pipeline/resolve.js";
import { runMappingHealthStage } from "./validate-mixin/pipeline/mapping-health.js";
import { runParseStage } from "./validate-mixin/pipeline/parse.js";
import { explainInheritedMembers, runTargetLookupStage } from "./validate-mixin/pipeline/target-lookup.js";
import {
  PROJECT_TREE_GLOB_OPTIONS,
  checkContainedProjectFile,
  isInsideDirectory,
  normalizePathStyle,
  readContainedProjectFile
} from "./shared-utils.js";
/* remapSignatureMembers reached via svc.remapSignatureMembers so tests can monkey-patch */

function createMixinCaches() {
  const hierarchy: SymbolHierarchyCache = new Map();
  return { classMappings: new Map<string, Promise<MappingFindMappingOutput>>(), hierarchy, injections: createInjectionCaches() };
}

export type MixinCaches = ReturnType<typeof createMixinCaches>;

export type ValidateMixinSingleInput = Omit<ValidateMixinInput, "input" | "version"> & {
  version: string;
  source?: string;
  sourcePath?: string;
  /** Boundary for a source path derived from a mixin config. */
  sourceProjectRoot?: string;
  /** Without a project path: the source root a config-derived source path was found under, which bounds its read. */
  configSourceRoot?: ConfigSourceRoot;
  /**
   * Validate only the `@Mixin` class at this simple-name path from the source's top-level class
   * down (`["Outer"]` for a config entry `Outer`, `["Outer", "Inner"]` for `Outer$Inner`).
   */
  nestedClassPath?: string[];
  /** Shared between the sources of one call. Caches left out are created. */
  batchCaches?: Pick<MixinCaches, "classMappings"> & Partial<MixinCaches>;
  retryState?: {
    attempted: boolean;
    initialSourcePriority: MappingSourcePriority;
    validationStartedAt?: number;
  };
  stageEmitter?: StageEmitter;
  __stageBudgets?: Partial<MixinStageBudgets>;
  __testHooks?: ValidateMixinOptions["__testHooks"];
};

/**
 * A source root that a config's entries are looked up under when the request has no project
 * path. Its real path is resolved once and bounds both the lookup and the read of a source found
 * under it.
 */
export type ConfigSourceRoot = {
  path: string;
  /** The root's real path; its own path when it did not exist when the entries were looked up. */
  realPath: string;
  /** A root the server inferred whose real path leaves the directory it was inferred from. */
  leavesAnchor: boolean;
};

type ValidateMixinConfigSource = {
  sourcePath: string;
  configPath: string;
  /** The class the config entry names, as a path inside its source file; unset when no file was found. */
  nestedClassPath?: string[];
  entry: string;
  /** Without a project path: the root `sourcePath` was found under, or the fallback root. */
  sourceRoot?: ConfigSourceRoot;
};

type ResolvedValidateMixinConfigSources = {
  sources: ValidateMixinConfigSource[];
  warnings: string[];
};

const COMMON_SOURCE_ROOTS = [
  "src/main/java",
  "src/client/java",
  "common/src/main/java",
  "common/src/client/java",
  "fabric/src/main/java",
  "fabric/src/client/java",
  "neoforge/src/main/java",
  "neoforge/src/client/java",
  "forge/src/main/java",
  "forge/src/client/java",
  "quilt/src/main/java",
  "quilt/src/client/java"
] as const;

const MIXIN_PROJECT_DISCOVERY_IGNORES = [
  "**/.git/**",
  "**/.gradle/**",
  "**/build/**",
  "**/out/**",
  "**/node_modules/**"
] as const;

/**
 * The `java` directory beside the nearest `resources` directory above a config file: its own
 * source set's classes (`src/gametest/java` for `src/gametest/resources/x.mixins.json`).
 * Undefined when no ancestor is named `resources`.
 */
function configOwnSourceRoot(configPath: string): string | undefined {
  let dir = dirname(configPath);
  while (dirname(dir) !== dir) {
    if (basename(dir) === "resources") {
      return resolvePath(dirname(dir), "java");
    }
    dir = dirname(dir);
  }
  return undefined;
}

function annotateValidateMixinError(err: unknown, stage: ValidateMixinStage): AppError {
  if (isAppError(err)) {
    const existing = (err.details ?? {}) as Record<string, unknown>;
    if (typeof existing.failedStage === "string") {
      return err;
    }
    return createError({
      code: err.code,
      message: err.message,
      details: { ...existing, failedStage: stage }
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return createError({
    code: ERROR_CODES.INTERNAL,
    message: `validate-mixin failed during stage "${stage}": ${message}`,
    details: { failedStage: stage }
  });
}

function normalizeRequestedArtifactScope(scope: ArtifactScope | undefined): ArtifactScope {
  return scope ?? "vanilla";
}

function inferAppliedArtifactScope(input: {
  requestedScope: ArtifactScope;
  scopeFallback?: { applied: string };
  jarPath: string;
  resolvedSourceJarPath?: string;
}): ArtifactScope {
  if (input.scopeFallback?.applied === "vanilla") {
    return "vanilla";
  }
  if (input.requestedScope === "vanilla") {
    return "vanilla";
  }

  const joinedPath = `${normalizePathStyle(input.jarPath)} ${normalizePathStyle(input.resolvedSourceJarPath ?? "")}`.toLowerCase();
  if (joinedPath.includes("minecraft-merged")) {
    return "merged";
  }
  if (input.requestedScope === "loader" && joinedPath.includes("merged")) {
    return "merged";
  }
  return input.requestedScope;
}

function scopeToJarType(scope: ArtifactScope): "vanilla-client" | "merged" | "loader" {
  if (scope === "vanilla") {
    return "vanilla-client";
  }
  return scope;
}

function sameStringArray(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export async function validateMixin(
  svc: SourceService,
  input: ValidateMixinInput,
  options: ValidateMixinOptions = {}
): Promise<ValidateMixinOutput> {
  // Wrap the dispatcher so any untagged AppError coming out of path
  // normalization, preflight discovery, or config resolution surfaces with a
  // meaningful failedStage. annotateValidateMixinError preserves any
  // inner-pipeline tag (resolve/mapping-health/parse/target-lookup) so only
  // the dispatcher-level errors default to input-validation.
  try {
    return await withCallScope(() => runValidateMixinDispatcher(svc, input, options));
  } catch (err) {
    throw annotateValidateMixinError(err, "input-validation");
  }
}

/**
 * ValidateMixinInput after the dispatcher has resolved a concrete Minecraft
 * version (explicit, or detected from the project's gradle.properties).
 */
type VersionedValidateMixinInput = ValidateMixinInput & { version: string };

/**
 * Resolve the Minecraft version for a validate-mixin request. Uses the explicit
 * `version` when present; otherwise detects it from gradle.properties for
 * project mode or when preferProjectVersion is set with a projectPath. Throws an
 * actionable INVALID_INPUT error when no version can be determined.
 */
async function resolveRequestedMinecraftVersion(
  svc: SourceService,
  input: ValidateMixinInput
): Promise<string> {
  const explicit = input.version?.trim();
  if (explicit) {
    return explicit;
  }

  const projectPathCandidate =
    input.projectPath ?? (input.input.mode === "project" ? input.input.path : undefined);
  if (projectPathCandidate) {
    const normalizedProjectPath = resolveMixinInputPath(projectPathCandidate, "path");
    const detected = await svc.workspaceMappingService.detectProjectMinecraftVersion(normalizedProjectPath);
    if (detected?.trim()) {
      return detected.trim();
    }
  }

  throw createError({
    code: ERROR_CODES.INVALID_INPUT,
    message:
      "Could not detect a Minecraft version from the project. Pass version explicitly, or ensure gradle.properties declares minecraft_version.",
    details: {
      failedStage: "input-validation",
      nextAction:
        'Pass version (e.g. "1.21.10"), or set preferProjectVersion=true with a projectPath whose gradle.properties contains minecraft_version.'
    }
  });
}

async function runValidateMixinDispatcher(
  svc: SourceService,
  rawInput: ValidateMixinInput,
  options: ValidateMixinOptions = {}
): Promise<ValidateMixinOutput> {
  const requestedVersion = await resolveRequestedMinecraftVersion(svc, rawInput);
  // Service-level default so direct/internal/entry-tool callers (not just the MCP
  // wire boundary, where Zod applies it) get the lean summary-first report shape.
  const input: VersionedValidateMixinInput = {
    ...rawInput,
    projectPath: normalizeOptionalProjectPath(rawInput.projectPath),
    version: requestedVersion,
    reportMode: rawInput.reportMode ?? "summary-first"
  };
  const { input: sourceInput, ...sharedInput } = input;
  const mode = sourceInput.mode;
  const stageEmitter = options.stageEmitter ?? NOOP_STAGE_EMITTER;
  const sharedSingleOptions = {
    stageEmitter,
    __stageBudgets: options.__stageBudgets,
    __testHooks: options.__testHooks
  };

  if (mode === "inline") {
    const singleResult = await svc.validateMixinSingle({
      ...sharedInput,
      source: sourceInput.source,
      ...sharedSingleOptions
    });
    return applyValidateMixinOutputCompaction(buildValidateMixinOutput(mode, [
      {
        source: {
          kind: "inline",
          label: "<inline>"
        },
        result: singleResult
      }
    ]), input);
  }

  if (mode === "path") {
    const resolvedPath = resolveMixinInputPath(sourceInput.path, "path");
    const singleResult = await svc.validateMixinSingle({
      ...sharedInput,
      sourcePath: sourceInput.path,
      ...sharedSingleOptions
    });
    return applyValidateMixinOutputCompaction(buildValidateMixinOutput(mode, [
      {
        source: {
          kind: "path",
          label: resolvedPath,
          path: resolvedPath
        },
        result: singleResult
      }
    ]), input);
  }

  if (mode === "paths") {
    return validateMixinMany(
      svc,
      mode,
      sourceInput.paths.map((path) => ({
        source: {
          kind: "path" as const,
          label: resolveMixinInputPath(path, "path"),
          path: resolveMixinInputPath(path, "path")
        },
        sourcePath: path
      })),
      input,
      [],
      sharedSingleOptions
    );
  }

  const resolvedInput = mode === "project"
    ? await createProjectValidateMixinConfigInput(input)
    : input;
  const { sources: configSources, warnings: configWarnings } = await resolveMixinConfigSources(resolvedInput);
  if (configSources.length === 0) {
    const emptyOutput = buildValidateMixinOutput(mode, []);
    return applyValidateMixinOutputCompaction({
      ...emptyOutput,
      warnings: [...new Set([...emptyOutput.warnings, ...configWarnings])]
    }, input);
  }

  return validateMixinMany(
    svc,
    mode,
    configSources.map((entry) => ({
      source: {
        kind: "config" as const,
        label: (entry.nestedClassPath?.length ?? 0) > 1 ? `${entry.sourcePath} (${entry.entry})` : entry.sourcePath,
        path: entry.sourcePath,
        configPath: entry.configPath
      },
      sourcePath: entry.sourcePath,
      nestedClassPath: entry.nestedClassPath,
      sourceRoot: entry.sourceRoot
    })),
    resolvedInput,
    configWarnings,
    sharedSingleOptions
  );
}

async function createProjectValidateMixinConfigInput(
  input: VersionedValidateMixinInput
): Promise<VersionedValidateMixinInput> {
  if (input.input.mode !== "project") {
    return input;
  }

  const resolvedProjectPath = resolveMixinInputPath(input.input.path, "path");
  const configPaths = (await fastGlob.glob(["**/*.mixins.json"], {
    ...PROJECT_TREE_GLOB_OPTIONS,
    cwd: resolvedProjectPath,
    absolute: true,
    onlyFiles: true,
    ignore: [...MIXIN_PROJECT_DISCOVERY_IGNORES]
  })).sort((left, right) => left.localeCompare(right));

  if (configPaths.length === 0) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `No mixin config JSON files were found under project path "${input.input.path}".`,
      details: {
        failedStage: "input-validation",
        nextAction: "Use input.mode='config' with explicit configPaths[], or point input.path at the workspace root that contains *.mixins.json files."
      }
    });
  }

  return {
    ...input,
    projectPath: input.projectPath ?? resolvedProjectPath,
    input: {
      mode: "config",
      configPaths
    }
  };
}

function shouldRetryValidateMixinWithMavenFirst(
  svc: SourceService,
  { input, usedLoomMappings, validationDeadline }: MutableMixinPipelineContext,
  result: MixinValidationResult,
  eligibilityIssues: MixinValidationResult["issues"],
  eligibilityMembers: MixinValidationResult["resolvedMembers"]
): boolean {
  const initialPriority = input.retryState?.initialSourcePriority ?? input.sourcePriority ?? svc.config.mappingSourcePriority;
  if (input.retryState?.attempted || initialPriority !== "loom-first" || usedLoomMappings === false) {
    return false;
  }
  if (result.validationStatus !== "partial" || performance.now() >= validationDeadline) {
    return false;
  }
  // Budget-driven partials are the soft-deadline's final output; retrying
  // under maven-first would re-run the same expensive pipeline.
  if (
    result.summary.degradedReason !== undefined ||
    (result.summary.targetsDeferredBudget ?? 0) > 0
  ) {
    return false;
  }
  // A member skipped only because its target lies outside Minecraft's packages would be
  // skipped again from any other source of the same jar, so it alone is no reason to retry.
  const skippedOtherwise = eligibilityMembers
    ? eligibilityMembers.some((member) => member.status === "skipped" && !isSkippedForOutsideTarget(member))
    : result.summary.membersSkipped > 0;
  if (skippedOtherwise) {
    return true;
  }
  // eligibilityIssues is the pre-category-filter issue list: a display
  // filter (warningCategoryFilter) must not change whether a retry happens.
  return eligibilityIssues.some((issue) =>
    issue.resolutionPath === "source-signature-unavailable" ||
    issue.resolutionPath === "target-mapping-failed" ||
    issue.resolutionPath === "member-remap-failed"
  );
}

export async function validateMixinSingle(svc: SourceService, input: ValidateMixinSingleInput): Promise<MixinValidationResult> {
  // Start at input-validation so path normalization, file reads, and the
  // simple guard checks all land under that stage.
  let currentStage: ValidateMixinStage = "input-validation";
  const stageBudgets = loadMixinStageBudgets(input.__stageBudgets);
  const inputValidationStartedAt = performance.now();
  try {
    const version = input.version.trim();
    const requestedScope = normalizeRequestedArtifactScope(input.scope);
    const currentSourcePriority = input.sourcePriority ?? svc.config.mappingSourcePriority;
    const initialSourcePriority = input.retryState?.initialSourcePriority ?? currentSourcePriority;
    if (!version) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "version must be non-empty.",
        details: { failedStage: "input-validation" }
      });
    }

    let source: string;
    if (input.sourcePath) {
      const normalizedSourcePath = normalizePathForHost(input.sourcePath, undefined, "sourcePath");
      const resolvedSourcePath = isAbsolute(normalizedSourcePath)
        ? normalizedSourcePath
        : resolvePath(process.cwd(), normalizedSourcePath);
      try {
        source = input.configSourceRoot !== undefined
          ? await readRootedMixinSource(input.configSourceRoot, resolvedSourcePath)
          : input.sourceProjectRoot === undefined
            ? await readFile(resolvedSourcePath, "utf-8")
            : await readProjectMixinSource(input.sourceProjectRoot, resolvedSourcePath);
      } catch (err) {
        if (isAppError(err)) throw err;
        throw createError({
          code: ERROR_CODES.INVALID_INPUT,
          message:
            `Could not read sourcePath "${input.sourcePath}" (resolved to "${resolvedSourcePath}"):` +
            ` ${err instanceof Error ? err.message : String(err)}`,
          details: { failedStage: "input-validation" }
        });
      }
    } else {
      source = input.source ?? "";
    }
    if (!source.trim()) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "source must be non-empty.",
        details: { failedStage: "input-validation" }
      });
    }

    const inputElapsed = performance.now() - inputValidationStartedAt;
    if (inputElapsed > stageBudgets.inputValidation) {
      throw createError({
        code: ERROR_CODES.STAGE_BUDGET_PRE_PARSE,
        message: "Stage input-validation exhausted budget before parse completed.",
        details: {
          failedStage: "input-validation",
          stageBudgetExhausted: true,
          budgetMs: stageBudgets.inputValidation,
          elapsedMs: inputElapsed
        }
      });
    }

    return await runValidateMixinPipeline(svc, {
      input: { ...input, batchCaches: { ...createMixinCaches(), ...input.batchCaches } },
      validationStartedAt: input.retryState?.validationStartedAt ?? inputValidationStartedAt,
      version,
      source,
      requestedScope,
      currentSourcePriority,
      initialSourcePriority,
      stageEmitter: input.stageEmitter ?? NOOP_STAGE_EMITTER,
      stageBudgets,
      testHooks: input.__testHooks,
      onStage: (stage) => { currentStage = stage; }
    });
  } catch (err) {
    throw annotateValidateMixinError(err, currentStage);
  }
}

async function runValidateMixinPipeline(svc: SourceService, seed: MixinPipelineSeed): Promise<MixinValidationResult> {
  const ctx = createMixinPipelineContext(seed);
  await runResolveStage(svc, ctx);
  await runMappingHealthStage(svc, ctx);
  await runParseStage(ctx);
  const nestedClassPath = ctx.input.nestedClassPath;
  if (nestedClassPath) {
    const nested = selectNestedMixin(ctx.parsed, nestedClassPath);
    // A top-level entry whose file has no located @Mixin class keeps the whole-file result.
    const wholeFile = nestedClassPath.length === 1 && (ctx.parsed.mixins ?? []).length === 0;
    if (!nested && !wholeFile) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message:
          `No @Mixin class "${nestedClassPath.join("$")}" is declared in "${ctx.input.sourcePath ?? "<source>"}".`,
        details: { failedStage: "parse" }
      });
    }
    ctx.parsed = nested ?? ctx.parsed;
  }
  await runTargetLookupStage(svc, ctx);
  return finalizeValidateMixinPipeline(svc, ctx);
}

async function finalizeValidateMixinPipeline(svc: SourceService, ctx: MutableMixinPipelineContext): Promise<MixinValidationResult> {
  const { input, source, requestedScope, currentSourcePriority, initialSourcePriority } = ctx;

  const resolutionNotes: string[] = [];
  if (ctx.requestedMapping !== ctx.mappingApplied) {
    resolutionNotes.push(
      `Mapping fallback: requested "${ctx.requestedMapping}" but applied "${ctx.mappingApplied}" due to remapping failure.`
    );
  }
  const appliedScope = inferAppliedArtifactScope({
    requestedScope,
    scopeFallback: ctx.scopeFallback,
    jarPath: ctx.jarPath,
    resolvedSourceJarPath: ctx.resolvedArtifact?.resolvedSourceJarPath
  });
  if (!ctx.scopeFallback && requestedScope !== appliedScope) {
    resolutionNotes.push(
      `Scope adjusted during validation: requested "${requestedScope}" but resolved artifact looks like "${appliedScope}".`
    );
  }

  const REMAP_WARNING_RE = /^(?:Could not remap|Remap failed for)\b/;
  const remapFailures = ctx.warnings.filter((w) => REMAP_WARNING_RE.test(w)).length;

  let confidence: IssueConfidence = "definite";
  if (ctx.requestedMapping !== ctx.mappingApplied) {
    confidence = "uncertain";
  } else if (remapFailures > 0) {
    confidence = "likely";
  }

  const mappingChain: string[] = [];
  if (ctx.requestedMapping !== ctx.signatureLookupMapping) {
    mappingChain.push(`${ctx.requestedMapping} → ${ctx.signatureLookupMapping}`);
  }
  if (ctx.mappingApplied !== ctx.signatureLookupMapping) {
    mappingChain.push(`fallback to ${ctx.mappingApplied}`);
  }

  const provenance: MixinValidationProvenance = {
    version: ctx.version,
    jarPath: ctx.jarPath,
    requestedMapping: ctx.requestedMapping,
    mappingApplied: ctx.mappingApplied,
    requestedScope,
    appliedScope,
    requestedSourcePriority: initialSourcePriority,
    appliedSourcePriority: currentSourcePriority,
    resolutionNotes: resolutionNotes.length > 0 ? resolutionNotes : undefined,
    jarType: scopeToJarType(appliedScope),
    mappingChain: mappingChain.length > 0 ? mappingChain : undefined,
    remapFailures: remapFailures > 0 ? remapFailures : undefined,
    mappingAutoDetected: ctx.mappingAutoDetected || undefined,
    scopeFallback: ctx.scopeFallback,
    resolutionTrace: ctx.resolutionTrace && ctx.resolutionTrace.length > 0 ? ctx.resolutionTrace : undefined
  };

  const missing: MissingMixinMember[] = [];
  const baseResult = validateParsedMixin(
    ctx.parsed, ctx.targetMembers, ctx.warnings, provenance, confidence, ctx.mappingFailedTargets, input.explain,
    ctx.remapFailedMembers, ctx.signatureFailedTargets,
    input.explain ? { scope: requestedScope, sourcePriority: currentSourcePriority, projectPath: input.projectPath, mapping: ctx.requestedMapping } : undefined,
    input.warningMode,
    ctx.healthReport,
    ctx.symbolExistsButSignatureFailed.size > 0 ? ctx.symbolExistsButSignatureFailed : undefined,
    ctx.skippedForValidator.size > 0 ? ctx.skippedForValidator : undefined,
    missing,
    await checkInjectors(svc, ctx)
  );
  if (ctx.targetOutcomes.length > 0) {
    // A target looked up and definitely not found completed its lookup ("ok"); the reason says
    // what the lookup established. A miss of lower confidence is left as it is.
    const definitelyMissing = new Set(
      baseResult.issues
        .filter((issue) => issue.kind === "target-not-found" && issue.confidence === "definite")
        .map((issue) => issue.target)
    );
    baseResult.targetOutcomes = ctx.targetOutcomes.map((outcome) =>
      outcome.status === "ok" && definitelyMissing.has(outcome.targetClass)
        ? { ...outcome, reason: "target-not-found" }
        : outcome
    );
  }
  if (ctx.degradedReason !== undefined) {
    baseResult.summary = { ...baseResult.summary, degradedReason: ctx.degradedReason };
  }
  if (ctx.deferredTargetClasses.size > 0) {
    baseResult.summary = {
      ...baseResult.summary,
      targetsDeferredBudget: ctx.deferredTargetClasses.size
    };
  }
  const result = refreshMixinValidationOutcome(baseResult);

  const minSeverity = input.minSeverity ?? "all";
  const hideUncertain = input.hideUncertain ?? false;

  if (minSeverity !== "all" || hideUncertain) {
    const unfilteredSummary = { ...result.summary };
    let filtered = result.issues;

    if (minSeverity === "error") {
      filtered = filtered.filter((i) => i.severity === "error");
    } else if (minSeverity === "warning") {
      filtered = filtered.filter((i) => i.severity === "error" || i.severity === "warning");
    }

    if (hideUncertain) {
      filtered = filtered.filter((i) => i.confidence !== "uncertain");
    }

    const filteredErrors = filtered.filter((i) => i.severity === "error").length;
    const filteredWarnings = filtered.filter((i) => i.severity === "warning").length;
    const filteredDefiniteErrors = filtered.filter((i) => i.severity === "error" && i.confidence !== "uncertain").length;
    const filteredUncertainErrors = filtered.filter((i) => i.severity === "error" && i.confidence === "uncertain").length;
    const filteredResolutionErrors = filtered.filter((i) => i.resolutionPath != null).length;
    const filteredParseWarnings = filtered.filter((i) => i.category === "parse").length;

    result.issues = filtered;
    result.summary = {
      ...result.summary,
      errors: filteredErrors,
      warnings: filteredWarnings,
      definiteErrors: filteredDefiniteErrors,
      uncertainErrors: filteredUncertainErrors,
      resolutionErrors: filteredResolutionErrors,
      parseWarnings: filteredParseWarnings
    };
    result.unfilteredSummary = unfilteredSummary;
  }

  // Recompute the outcome as the severity/uncertainty filters above leave it
  // (a no-op when neither minSeverity nor hideUncertain was set), BEFORE any
  // category filtering narrows things further. This is the baseline a
  // warningCategoryFilter must reproduce exactly: valid, validationStatus and
  // quickSummary must come out identical with or without the category
  // filter, and retry eligibility must be decided from this same
  // pre-category-filter issue list (see work items: warningCategoryFilter
  // must not report a target-not-found mixin as valid:true, and must not
  // change maven-first retry eligibility).
  refreshMixinValidationOutcome(result);
  const issuesForRetryEligibility = result.issues;
  // Captured before a compact report drops them.
  const membersForRetryEligibility = result.resolvedMembers;
  const preCategoryFilterValid = result.valid;
  const preCategoryFilterValidationStatus = result.validationStatus;
  const preCategoryFilterQuickSummary = result.quickSummary;

  const categoryFilterApplied = !!(input.warningCategoryFilter && input.warningCategoryFilter.length > 0);

  if (categoryFilterApplied) {
    if (!result.unfilteredSummary) {
      result.unfilteredSummary = { ...result.summary };
    }
    const allowedCategories = new Set(input.warningCategoryFilter);
    result.issues = result.issues.filter((i) => i.category && allowedCategories.has(i.category));
    if (result.structuredWarnings) {
      result.structuredWarnings = result.structuredWarnings.filter((sw) => sw.category && allowedCategories.has(sw.category));
      if (result.structuredWarnings.length === 0) result.structuredWarnings = undefined;
    }
    const catErrors = result.issues.filter((i) => i.severity === "error").length;
    const catWarnings = result.issues.filter((i) => i.severity === "warning").length;
    const catDefiniteErrors = result.issues.filter((i) => i.severity === "error" && i.confidence !== "uncertain").length;
    result.summary = {
      ...result.summary,
      errors: catErrors,
      warnings: catWarnings,
      definiteErrors: catDefiniteErrors,
      uncertainErrors: result.issues.filter((i) => i.severity === "error" && i.confidence === "uncertain").length,
      resolutionErrors: result.issues.filter((i) => i.resolutionPath != null).length,
      parseWarnings: result.issues.filter((i) => i.category === "parse").length
    };
  }

  if (input.treatInfoAsWarning === false && result.structuredWarnings) {
    result.structuredWarnings = result.structuredWarnings.filter((sw) => sw.severity !== "info");
    if (result.structuredWarnings.length === 0) result.structuredWarnings = undefined;
  }

  if (input.reportMode === "compact") {
    refreshMixinValidationOutcome(result);
    result.resolvedMembers = undefined;
    result.structuredWarnings = undefined;
    result.aggregatedWarnings = undefined;
    result.toolHealth = undefined;
    result.confidenceBreakdown = undefined;
    // resolutionTrace only exists when explain=true; keep it then so explain still
    // delivers the per-issue trace even under the compact report shape.
    if (result.provenance && input.explain !== true) {
      result.provenance.resolutionTrace = undefined;
    }
  } else {
    refreshMixinValidationOutcome(result);
  }

  if (categoryFilterApplied) {
    // refreshMixinValidationOutcome above recomputed valid/validationStatus/
    // quickSummary from the category-filtered summary; restore the true
    // (pre-category-filter) verdict now that member-count bookkeeping is done.
    result.valid = preCategoryFilterValid;
    result.validationStatus = preCategoryFilterValidationStatus;
    result.quickSummary = preCategoryFilterQuickSummary;
  }

  // Relabelled on the returned copy only, after every score and verdict above
  // has been computed: confidence scoring reads requestedMapping vs
  // mappingApplied, and on a 26.1+ runtime "obfuscated" and "mojang" name the
  // same names, so relabelling earlier would cost a false mapping-fallback penalty.
  if (result.provenance) {
    result.provenance = {
      ...result.provenance,
      mappingApplied: reportedNamespace(result.provenance.mappingApplied, isUnobfuscatedVersion(ctx.version))
    };
  }

  if (shouldRetryValidateMixinWithMavenFirst(svc, ctx, result, issuesForRetryEligibility, membersForRetryEligibility)) {
    const retryWarning =
      `Retrying validate-mixin with sourcePriority="maven-first" after partial validation using "${currentSourcePriority}".`;
    try {
      const retried = await svc.validateMixinSingle({
        ...input,
        source,
        sourcePath: undefined,
        sourceProjectRoot: undefined,
        configSourceRoot: undefined,
        sourcePriority: "maven-first",
        retryState: {
          attempted: true,
          validationStartedAt: ctx.validationStartedAt,
          initialSourcePriority
        }
      });
      if (retried.summary.degradedReason !== undefined) {
        result.warnings.unshift(`${retryWarning} Retry failed: validation ran out of time.`);
        return result;
      }
      retried.warnings = [retryWarning, ...retried.warnings];
      if (retried.provenance) {
        retried.provenance.requestedSourcePriority = initialSourcePriority;
        retried.provenance.appliedSourcePriority = "maven-first";
        retried.provenance.resolutionNotes = [
          ...(retried.provenance.resolutionNotes ?? []),
          `Validation retried with sourcePriority "maven-first" after partial result from "${currentSourcePriority}".`
        ];
      }
      return retried;
    } catch (retryErr) {
      result.warnings.unshift(
        `${retryWarning} Retry failed: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`
      );
      return result;
    }
  }

  await explainInheritedMembers(svc, ctx, missing);
  return result;
}

function resolveMixinInputPath(rawPath: string, fieldName: string): string {
  const normalizedPath = normalizePathForHost(rawPath, undefined, fieldName);
  return isAbsolute(normalizedPath)
    ? normalizedPath
    : resolvePath(process.cwd(), normalizedPath);
}

async function resolveMixinConfigSources(input: ValidateMixinInput): Promise<ResolvedValidateMixinConfigSources> {
  if (input.input.mode !== "config") {
    return {
      sources: [],
      warnings: []
    };
  }

  const results: ValidateMixinConfigSource[] = [];
  const warnings: string[] = [];

  for (const rawConfigPath of input.input.configPaths) {
    const resolvedConfigPath = resolveMixinInputPath(rawConfigPath, "configPath");
    let parsedConfig: unknown;
    try {
      const raw = await readFile(resolvedConfigPath, "utf-8");
      parsedConfig = JSON.parse(raw);
    } catch (err) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: `Could not read/parse mixin config "${rawConfigPath}": ${err instanceof Error ? err.message : String(err)}`,
        details: { failedStage: "input-validation" }
      });
    }

    if (parsedConfig === null || typeof parsedConfig !== "object" || Array.isArray(parsedConfig)) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: `Mixin config "${rawConfigPath}" must contain a JSON object.`,
        details: { failedStage: "input-validation" }
      });
    }
    const configRecord = parsedConfig as Record<string, unknown>;
    for (const key of ["mixins", "client", "server"] as const) {
      const fieldValue = configRecord[key];
      if (fieldValue === undefined) {
        continue;
      }
      if (!Array.isArray(fieldValue)) {
        throw createError({
          code: ERROR_CODES.INVALID_INPUT,
          message: `Mixin config "${rawConfigPath}" field "${key}" must be an array of class names.`,
          details: { failedStage: "input-validation" }
        });
      }
      for (let i = 0; i < fieldValue.length; i++) {
        if (typeof fieldValue[i] !== "string") {
          throw createError({
            code: ERROR_CODES.INVALID_INPUT,
            message: `Mixin config "${rawConfigPath}" field "${key}" element at index ${i} must be a string.`,
            details: { failedStage: "input-validation" }
          });
        }
      }
    }
    if (configRecord.package !== undefined && typeof configRecord.package !== "string") {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: `Mixin config "${rawConfigPath}" field "package" must be a string.`,
        details: { failedStage: "input-validation" }
      });
    }
    const configJson = configRecord as { package?: string; mixins?: string[]; client?: string[]; server?: string[] };

    const pkg = configJson.package ?? "";
    const classNames = [
      ...(configJson.mixins ?? []),
      ...(configJson.client ?? []),
      ...(configJson.server ?? [])
    ];
    if (classNames.length === 0) {
      warnings.push(`Mixin config "${resolvedConfigPath}" contains no mixin class entries.`);
      continue;
    }

    const projectBase = input.projectPath ?? dirname(resolvedConfigPath);
    // A config's entries are project content, and a `package` or entry can name
    // any path (dots become separators, so a leading `..` makes it absolute).
    // With a project to hold them to, a path outside it is never probed.
    const confineTo = input.projectPath;
    const projectBoundary = confineTo === undefined ? undefined : await configSourceRoot(confineTo, undefined);
    // Without one, each source is held to the root it is looked up under, and a root
    // the server inferred to the directory it was inferred from.
    const confinedRoots = new Map<string, Promise<ConfigSourceRoot>>();
    const confinedRoot = (lookupRoot: ConfigLookupRoot): Promise<ConfigSourceRoot> => {
      const path = resolvePath(projectBase, lookupRoot.root);
      let pending = confinedRoots.get(path);
      if (pending === undefined) {
        pending = configSourceRoot(path, lookupRoot.anchor);
        confinedRoots.set(path, pending);
      }
      return pending;
    };
    const lookUp = async (lookupRoot: ConfigLookupRoot, sourcePath: string): Promise<ConfigEntryLookup> => {
      return lookUpInSourceRoot(projectBoundary ?? await confinedRoot(lookupRoot), sourcePath);
    };

    // The first path refused for each class while the common roots are detected. A root
    // where nothing is found is not looked up again, so this keeps the reason for a class
    // whose only file lies behind such a root.
    const refusedWhileDetecting = new Map<string, LocatedConfigSource>();
    let sourceRootCandidates: ConfigLookupRoot[];
    if (input.sourceRoots && input.sourceRoots.length > 0) {
      sourceRootCandidates = input.sourceRoots.map((root) => ({ root }));
    } else {
      const detected: ConfigLookupRoot[] = [];
      for (const candidateRoot of COMMON_SOURCE_ROOTS) {
        const lookupRoot = { root: candidateRoot, anchor: projectBase };
        let foundInRoot = false;
        for (const className of classNames) {
          for (const candidate of configEntrySourceCandidates(pkg, className)) {
            const candidatePath = resolvePath(projectBase, candidateRoot, candidate.relativePath);
            const lookup = await lookUp(lookupRoot, candidatePath);
            if (lookup === "found") {
              foundInRoot = true;
              break;
            }
            if (lookup === "refused" && !refusedWhileDetecting.has(className)) {
              refusedWhileDetecting.set(className, { sourcePath: candidatePath, nestedClassPath: candidate.nestedClassPath, lookupRoot });
            }
          }
          if (foundInRoot) {
            break;
          }
        }
        if (foundInRoot) {
          detected.push(lookupRoot);
        }
      }
      sourceRootCandidates = detected.length > 0 ? detected : [{ root: "src/main/java", anchor: projectBase }];
    }
    // A config's classes sit first in its own source set (a `gametest` or `client` set
    // beside `main`); a caller's explicit roots are used as given.
    const ownSourceRoot = input.sourceRoots && input.sourceRoots.length > 0
      ? undefined
      : configOwnSourceRoot(resolvedConfigPath);
    const ownRoot = ownSourceRoot === undefined ? undefined : { root: ownSourceRoot, anchor: dirname(ownSourceRoot) };

    for (const cls of classNames) {
      const candidates = configEntrySourceCandidates(pkg, cls);
      let refused: LocatedConfigSource | undefined;
      // Try both spellings in the config's own source set first. Across the
      // remaining roots the entry's own file still wins over an enclosing file.
      const findSource = async (roots: ConfigLookupRoot[]): Promise<LocatedConfigSource | undefined> => {
        for (const candidate of candidates) {
          for (const lookupRoot of roots) {
            const sourcePath = resolvePath(projectBase, lookupRoot.root, candidate.relativePath);
            const lookup = await lookUp(lookupRoot, sourcePath);
            if (lookup === "found") {
              return { sourcePath, nestedClassPath: candidate.nestedClassPath, lookupRoot };
            }
            if (lookup === "refused") {
              refused ??= { sourcePath, nestedClassPath: candidate.nestedClassPath, lookupRoot };
            }
          }
        }
        return undefined;
      };
      const fallbackRoot = ownRoot ?? sourceRootCandidates[0];
      const resolved = (ownRoot && await findSource([ownRoot])) ?? await findSource(sourceRootCandidates);
      const located = resolved ?? refused ?? refusedWhileDetecting.get(cls) ?? {
        sourcePath: resolvePath(projectBase, fallbackRoot.root, candidates[0].relativePath),
        lookupRoot: fallbackRoot
      };
      results.push({
        sourcePath: located.sourcePath,
        configPath: resolvedConfigPath,
        nestedClassPath: located.nestedClassPath,
        entry: cls,
        sourceRoot: confineTo === undefined ? await confinedRoot(located.lookupRoot) : undefined
      });
    }
  }

  return {
    sources: results,
    warnings
  };
}

/**
 * A root a config's entries are looked up under: relative to the config's base, and for a
 * root the server inferred, the directory it must stay inside (none for a caller's root).
 */
type ConfigLookupRoot = { root: string; anchor?: string };

type ConfigEntryLookup = "found" | "refused" | "missing";

/** Where a config entry was found or refused, and the root it was looked up under. */
type LocatedConfigSource = { sourcePath: string; nestedClassPath?: string[]; lookupRoot: ConfigLookupRoot };

async function configSourceRoot(path: string, anchor: string | undefined): Promise<ConfigSourceRoot> {
  const realPath = await realpath(path).catch(() => undefined);
  if (realPath === undefined) {
    // Nothing is found under a root that does not exist, and the read of a file
    // under it fails as a missing file does.
    return { path, realPath: path, leavesAnchor: false };
  }
  const realAnchor = anchor === undefined ? undefined : await realpath(anchor).catch(() => anchor);
  return { path, realPath, leavesAnchor: realAnchor !== undefined && !isInsideDirectory(realAnchor, realPath) };
}

/**
 * Whether a config-derived source exists inside the root it is looked up under, with links
 * resolved. A path that leaves the root, or any path under a root that leaves its anchor, is
 * refused without being probed; one whose real path is outside the root is refused unread.
 */
async function lookUpInSourceRoot(root: ConfigSourceRoot, sourcePath: string): Promise<ConfigEntryLookup> {
  if (root.leavesAnchor || !isInsideDirectory(root.path, sourcePath)) {
    return "refused";
  }
  const realSourcePath = await realpath(sourcePath).catch(() => undefined);
  if (realSourcePath === undefined) {
    return "missing";
  }
  return isInsideDirectory(root.realPath, realSourcePath) ? "found" : "refused";
}

function mixinSourceRefusal(sourcePath: string, reason: string): AppError {
  return createError({
    code: ERROR_CODES.INVALID_INPUT,
    message: `The mixin source "${sourcePath}" was not read because ${reason}.`,
    details: { failedStage: "input-validation" }
  });
}

/** Reads a config-derived source found under `root` without a project path: only from inside that root. */
async function readRootedMixinSource(root: ConfigSourceRoot, sourcePath: string): Promise<string> {
  if (root.leavesAnchor) {
    throw mixinSourceRefusal(sourcePath, "it is outside the project directory");
  }
  return readProjectMixinSource(root.path, sourcePath, root.realPath);
}

async function readProjectMixinSource(projectRoot: string, sourcePath: string, realRoot?: string): Promise<string> {
  const refuse = (reason: string) => mixinSourceRefusal(sourcePath, reason);
  const file = await checkContainedProjectFile(projectRoot, sourcePath, refuse, undefined, realRoot).catch(async (error: unknown) => {
    if (isAppError(error)) throw error;
    // Keep the ordinary sourcePath diagnostic for missing files. A broken
    // symlink has a directory entry and gets the existing resolution error.
    if (await lstat(sourcePath).catch(() => undefined)) {
      throw refuse("it does not resolve to a file inside the project directory");
    }
    throw error;
  });
  return readContainedProjectFile(file, refuse);
}

/**
 * Source files a mixins-config entry may live in, in lookup order, each with the simple-name path
 * of the entry's class inside it: the entry's own file (a one-element path, so nested mixins in
 * that file are left to their own entries), then for a nested entry (`Outer$Inner`,
 * `Outer$Mid$Inner`) the outer class's file.
 */
function configEntrySourceCandidates(
  pkg: string,
  cls: string
): Array<{ relativePath: string; nestedClassPath?: string[] }> {
  const fqcn = pkg ? `${pkg}.${cls}` : cls;
  const lastDot = fqcn.lastIndexOf(".");
  const candidates: Array<{ relativePath: string; nestedClassPath?: string[] }> = [
    { relativePath: fqcn.replace(/\./g, "/") + ".java", nestedClassPath: [fqcn.slice(lastDot + 1)] }
  ];
  const classPath = fqcn.slice(lastDot + 1).split("$");
  if (classPath.length > 1 && classPath.every((name) => name !== "")) {
    candidates.push({
      relativePath: `${fqcn.slice(0, lastDot + 1).replace(/\./g, "/")}${classPath[0]}.java`,
      nestedClassPath: classPath
    });
  }
  return candidates;
}

async function validateMixinMany(
  svc: SourceService,
  mode: "paths" | "config" | "project",
  entries: Array<{
    source: ValidateMixinResultSource;
    sourcePath: string;
    nestedClassPath?: string[];
    sourceRoot?: ConfigSourceRoot;
  }>,
  input: VersionedValidateMixinInput,
  additionalWarnings: string[],
  extras: {
    stageEmitter?: StageEmitter;
    __stageBudgets?: Partial<MixinStageBudgets>;
    __testHooks?: ValidateMixinOptions["__testHooks"];
  } = {}
): Promise<ValidateMixinOutput> {
  const results: ValidateMixinBatchResult[] = [];
  const batchWarningMode = input.warningMode ?? "aggregated";
  const { input: _discardedInput, ...sharedInput } = input;
  const batchCaches = createMixinCaches();
  const stageEmitter = extras.stageEmitter ?? NOOP_STAGE_EMITTER;
  const sourceProjectRoot = mode === "paths" ? undefined : input.projectPath;

  for (const entry of entries) {
    try {
      const singleResult = await svc.validateMixinSingle({
        ...sharedInput,
        sourcePath: entry.sourcePath,
        sourceProjectRoot,
        configSourceRoot: entry.sourceRoot,
        nestedClassPath: entry.nestedClassPath,
        warningMode: batchWarningMode,
        batchCaches,
        stageEmitter,
        __stageBudgets: extras.__stageBudgets,
        __testHooks: extras.__testHooks
      });
      results.push({
        source: entry.source,
        result: singleResult
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const entryResult: ValidateMixinBatchResult = {
        source: entry.source,
        error: message
      };
      if (isAppError(err)) {
        entryResult.errorCode = err.code;
        if (err.details) {
          entryResult.errorDetails = { ...err.details };
        }
      }
      results.push(entryResult);
    }
  }

  const output = buildValidateMixinOutput(mode, results);
  return applyValidateMixinOutputCompaction({
    ...output,
    warnings: additionalWarnings.length === 0
      ? output.warnings
      : [...new Set([...output.warnings, ...additionalWarnings])]
  }, input);
}

function applyValidateMixinOutputCompaction(
  output: ValidateMixinOutput,
  input: ValidateMixinInput
): ValidateMixinOutput {
  let nextOutput = output;
  const canHoistProvenance = nextOutput.provenance != null;
  const warningCandidates = nextOutput.results
    .map((entry) => entry.result?.warnings)
    .filter((entry): entry is string[] => entry != null);
  const canHoistWarnings = warningCandidates.length === 0
    ? true
    : warningCandidates.every((entry) => sameStringArray(entry, warningCandidates[0]));

  if (input.reportMode === "summary-first") {
    // explain=true keeps the per-result heavy detail (resolvedMembers/toolHealth)
    // even under summary-first, so the diagnostic opt-in still works.
    const keepHeavyDetail = input.explain === true;
    nextOutput = {
      ...nextOutput,
      results: nextOutput.results.map((entry) => (
        entry.result
          ? {
              ...entry,
              result: {
                ...entry.result,
                warnings: canHoistWarnings ? [] : entry.result.warnings,
                structuredWarnings: undefined,
                aggregatedWarnings: undefined,
                resolvedMembers: keepHeavyDetail ? entry.result.resolvedMembers : undefined,
                toolHealth: keepHeavyDetail ? entry.result.toolHealth : undefined,
                confidenceBreakdown: undefined,
                provenance: canHoistProvenance ? undefined : entry.result.provenance
              }
            }
          : entry
      ))
    };
  }

  if (input.includeIssues !== false) {
    return nextOutput;
  }

  return {
    ...nextOutput,
    results: nextOutput.results.map((entry) => (
      entry.result
        ? {
            ...entry,
            result: {
              ...entry.result,
              issues: []
            }
          }
        : entry
    ))
  };
}

function buildValidateMixinOutput(
  mode: ValidateMixinOutput["mode"],
  results: ValidateMixinBatchResult[]
): ValidateMixinOutput {
  let valid = 0;
  let partial = 0;
  let invalid = 0;
  let processingErrors = 0;
  let totalValidationErrors = 0;
  let totalValidationWarnings = 0;
  const warningSet = new Set<string>();
  const incompleteReasonSet = new Set<string>();
  const issueGroupMap = new Map<string, { kind: string; confidence: string; category: string; count: number; sampleTargets: string[] }>();

  for (const entry of results) {
    if (!entry.result) {
      processingErrors++;
      continue;
    }

    if (entry.result.valid) {
      valid++;
    } else {
      invalid++;
    }
    if (entry.result.validationStatus === "partial") {
      partial++;
    }

    totalValidationErrors += entry.result.summary.errors;
    totalValidationWarnings += entry.result.summary.warnings;

    for (const warning of entry.result.warnings) {
      warningSet.add(warning);
    }

    for (const issue of entry.result.issues) {
      if (issue.kind === "validation-incomplete") {
        incompleteReasonSet.add(`validation-incomplete: ${issue.message}`);
      }
      const key = `${issue.kind}\0${issue.confidence ?? "unknown"}\0${issue.category ?? "validation"}`;
      const existing = issueGroupMap.get(key);
      if (existing) {
        existing.count++;
        if (existing.sampleTargets.length < 3) {
          existing.sampleTargets.push(issue.target);
        }
      } else {
        issueGroupMap.set(key, {
          kind: issue.kind,
          confidence: issue.confidence ?? "unknown",
          category: issue.category ?? "validation",
          count: 1,
          sampleTargets: [issue.target]
        });
      }
    }
  }

  const issueSummary = issueGroupMap.size > 0 ? [...issueGroupMap.values()] : undefined;
  const provenanceCandidates = results
    .map((entry) => entry.result?.provenance)
    .filter((entry): entry is MixinValidationProvenance => entry != null);
  const provenance = provenanceCandidates.length === 0
    ? undefined
    : provenanceCandidates.every((entry) => isDeepStrictEqual(entry, provenanceCandidates[0]))
      ? provenanceCandidates[0]
      : undefined;
  const toolHealth = results.find((entry) => entry.result?.toolHealth)?.result?.toolHealth;
  const confidenceScores = results
    .map((entry) => entry.result?.confidenceScore)
    .filter((score): score is number => score != null);

  return {
    mode,
    results,
    summary: {
      total: results.length,
      valid,
      partial,
      invalid,
      processingErrors,
      totalValidationErrors,
      totalValidationWarnings
    },
    issueSummary,
    provenance,
    incompleteReasons: incompleteReasonSet.size > 0 ? [...incompleteReasonSet] : undefined,
    toolHealth,
    confidenceScore: confidenceScores.length > 0 ? Math.min(...confidenceScores) : undefined,
    warnings: [...warningSet]
  };
}
