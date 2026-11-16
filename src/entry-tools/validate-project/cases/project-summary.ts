import { constants, type Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { mapWithConcurrencyLimit } from "../../../concurrency.js";
import { buildEntryToolResult, createSummarySubject, type DetailLevel } from "../../response-contract.js";
import { ERROR_CODES, createError, isAppError, type AppError } from "../../../errors.js";
import type { StageEmitter } from "../../../stage-emitter.js";
import type { ValidateProjectInput } from "../../validate-project-service.js";
import { buildEarlyTasksForBlocked, buildFullTaskStatusReport, type ValidateProjectDeps } from "../internal.js";

type ProjectSummaryOptions = {
  stageEmitter?: StageEmitter;
};

// Telemetry failures must not change validation outcomes; swallow rejections
// so a broken emitter does not abort the summary or count as a validation error.
async function safeEmit(
  emitter: StageEmitter | undefined,
  stage: string,
  payload?: Record<string, unknown>
): Promise<void> {
  if (!emitter) return;
  try {
    await emitter(stage, payload);
  } catch {
    // swallow telemetry failure
  }
}

/** Largest access widener or transformer a project's descriptors may name; real ones are a few KiB. */
const DISCOVERED_FILE_MAX_BYTES = 1024 * 1024;

type DiscoveredFileKind = "access widener" | "access transformer";

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot === "" || (!fromRoot.startsWith("..") && !isAbsolute(fromRoot));
}

function refusal(kind: DiscoveredFileKind, filePath: string, reason: string): AppError {
  return createError({
    code: ERROR_CODES.INVALID_INPUT,
    message: `The ${kind} "${filePath}" was not read because ${reason}.`
  });
}

/**
 * Checks an access file a project's descriptors or build scripts name before
 * it is read. The project is untrusted: its descriptors can name any path, and
 * the parsers quote the lines they reject, so a file may be read only when,
 * with symbolic links resolved, it is a regular file inside the project
 * directory and no larger than the cap. A file that fails throws an
 * INVALID_INPUT error whose message is the one sentence saying why; a file
 * that cannot be resolved throws the file system's error. Nothing is opened.
 */
export async function checkDiscoveredProjectFile(
  projectPath: string,
  filePath: string,
  kind: DiscoveredFileKind
): Promise<{ realFile: string; stats: Stats }> {
  const root = resolve(projectPath);
  // Checked before any file system call, so the answer for a path outside the
  // project does not depend on whether something exists there.
  if (!isInside(root, resolve(filePath))) throw refusal(kind, filePath, "it is outside the project directory");
  const realRoot = await realpath(root).catch(() => root);
  const realFile = await realpath(filePath);
  if (!isInside(realRoot, realFile)) throw refusal(kind, filePath, "it is outside the project directory");
  const stats = await stat(realFile);
  if (!stats.isFile()) throw refusal(kind, filePath, "it is not a regular file");
  if (stats.size > DISCOVERED_FILE_MAX_BYTES) throw refusal(kind, filePath, "it is larger than 1 MiB");
  return { realFile, stats };
}

/** Reads a discovered access file that passes {@link checkDiscoveredProjectFile}. */
export async function readDiscoveredProjectFile(
  projectPath: string,
  filePath: string,
  kind: DiscoveredFileKind
): Promise<string> {
  const { realFile, stats: before } = await checkDiscoveredProjectFile(projectPath, filePath, kind);
  // The checks are repeated on the opened handle so a file swapped after
  // them is not read; O_NONBLOCK keeps a swapped-in FIFO from blocking open.
  const handle = await open(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw refusal(kind, filePath, "it changed while it was being checked");
    }
    if (opened.size > DISCOVERED_FILE_MAX_BYTES) throw refusal(kind, filePath, "it is larger than 1 MiB");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

const DISCOVER_KIND_LABELS = [
  ["mixins", "mixin configs"],
  ["access-wideners", "access wideners"],
  ["access-transformers", "access transformers"]
] as const;

function joinWithOr(items: readonly string[]): string {
  if (items.length <= 2) {
    return items.join(" or ");
  }
  return `${items.slice(0, -1).join(", ")}, or ${items[items.length - 1]}`;
}

// A run that discovered no files keeps status "ok" (nothing failed), so the
// headline and a warning must say that nothing was checked; otherwise the
// result reads as a pass. Only the kinds subject.discover searched are named.
function describeNothingToValidate(
  discover: readonly string[],
  projectPath: string
): { headline: string; warning: string } {
  const searched = DISCOVER_KIND_LABELS
    .filter(([kind]) => discover.includes(kind))
    .map(([, label]) => label);
  const notOk = "so status \"ok\" does not mean any file passed validation.";
  const accessTransformerHint = discover.includes("access-transformers")
    ? ""
    : " Access Transformer files are searched only when subject.discover includes \"access-transformers\".";
  if (searched.length === 0) {
    return {
      headline: "Nothing to validate: subject.discover selected no file kinds to search.",
      warning: `Nothing was validated: subject.discover selected no file kinds to search, ${notOk}${accessTransformerHint}`
    };
  }
  const list = joinWithOr(searched);
  return {
    headline: `Nothing to validate: no ${list} were found.`,
    warning: `Nothing was validated: no ${list} were found under ${projectPath}, ${notOk}${accessTransformerHint}`
  };
}

export async function handleProjectSummary(
  deps: ValidateProjectDeps,
  input: ValidateProjectInput,
  detail: DetailLevel,
  include: string[],
  options: ProjectSummaryOptions = {}
) {
// Forwarded emitter for nested validators and probes; same swallow contract
// as safeEmit so a rejecting raw emitter cannot leak into their outcomes.
const wrappedEmitter: StageEmitter | undefined = options.stageEmitter
  ? (stage, meta) => safeEmit(options.stageEmitter, stage, meta)
  : undefined;
if (input.subject.kind !== "workspace") {
  throw createError({
    code: ERROR_CODES.INVALID_INPUT,
    message: "task=project-summary requires subject.kind=workspace."
  });
}
// An omitted version is inferred from the project below; only an explicit
// preferProjectVersion=false opts out of that inference.
if (!input.version && input.preferProjectVersion === false) {
  const baseResult = buildEntryToolResult({
    task: "project-summary",
    detail,
    include,
    summary: {
      status: "blocked",
      headline: "project-summary requires version or preferProjectVersion=true.",
      subject: createSummarySubject({
        task: "project-summary",
        kind: input.subject.kind,
        projectPath: input.subject.projectPath,
        discover: input.subject.discover
      }),
      nextActions: [
        {
          tool: "validate-project",
          params: {
            task: "project-summary",
            subject: input.subject,
            preferProjectVersion: true
          }
        }
      ],
      notes: [
        "Version inference was suppressed by preferProjectVersion=false. Pass version explicitly, or retry without preferProjectVersion=false to infer it from gradle.properties. The suggested retry sets preferProjectVersion=true for you."
      ]
    },
    blocks: {
      workspace: {
        projectPath: input.subject.projectPath
      }
    }
  });
  await safeEmit(options.stageEmitter,"validate-project:task-report", {
    projectPath: input.subject.projectPath,
    reason: "missing-version"
  });
  const tasks = await buildEarlyTasksForBlocked(
    input.subject.projectPath,
    detail,
    include,
    input.subject.gradleUserHome
  );
  return {
    ...baseResult,
    tasks,
    warnings: []
  };
}

const projectPath = input.subject.projectPath;
const gradleUserHome = input.subject.gradleUserHome;
const discover = input.subject.discover ?? ["mixins", "access-wideners"];
await safeEmit(options.stageEmitter,"validate-project:workspace-discovery", {
  projectPath,
  discover
});
// preferProjectVersion=true overrides an explicit version; an omitted version is
// inferred (the explicit-false opt-out returned above).
const detectedProjectVersion = input.preferProjectVersion === true || !input.version
  ? await deps.detectProjectMinecraftVersion?.(projectPath)
  : undefined;
const resolvedVersion = detectedProjectVersion ?? input.version;
const versionInferred = !input.version && Boolean(detectedProjectVersion);
// An inferred version is a project-version resolution: sub-validators and the
// artifact probe see exactly what an explicit preferProjectVersion=true run sees.
const effectivePreferProjectVersion = versionInferred ? true : input.preferProjectVersion;
const versionInferenceWarnings = versionInferred
  ? [
      `version was inferred from the workspace: ${detectedProjectVersion} (source: projectPath:gradle.properties (${projectPath})).`
    ]
  : [];
const [mixinConfigs, accessWideners, accessTransformers] = await Promise.all([
  discover.includes("mixins")
    ? deps.discoverMixins(projectPath, input.configPaths)
    : Promise.resolve([]),
  discover.includes("access-wideners")
    ? deps.discoverAccessWideners(projectPath)
    : Promise.resolve([]),
  discover.includes("access-transformers")
    ? deps.discoverAccessTransformers?.(projectPath) ?? Promise.resolve([])
    : Promise.resolve([])
]);

if (!resolvedVersion && (mixinConfigs.length > 0 || accessWideners.length > 0 || accessTransformers.length > 0)) {
  const baseResult = buildEntryToolResult({
    task: "project-summary",
    detail,
    include,
    summary: {
      status: "blocked",
      headline: "Could not resolve Minecraft version for discovered workspace validators.",
      subject: createSummarySubject({
        task: "project-summary",
        kind: input.subject.kind,
        projectPath,
        discover: input.subject.discover,
        mapping: input.mapping,
        sourcePriority: input.sourcePriority,
        scope: input.scope
      }),
      // Retrying without a version would infer, fail, and block again, so the
      // recovery asks for an explicit version instead.
      nextActions: [
        {
          tool: "validate-project",
          params: {
            task: "project-summary",
            subject: input.subject,
            version: "<minecraft-version>"
          }
        }
      ],
      notes: [
        "The Minecraft version could not be inferred from gradle.properties (minecraft_version, mc_version, or minecraftVersion). Retry with version set explicitly: replace \"<minecraft-version>\" in the suggested call with the project's Minecraft version, or declare it in gradle.properties."
      ]
    },
    blocks: {
      workspace: {
        projectPath
      }
    }
  });
  await safeEmit(options.stageEmitter,"validate-project:task-report", {
    projectPath,
    reason: "version-unresolved",
    mixinDiscoveryCount: mixinConfigs.length,
    awDiscoveryCount: accessWideners.length,
    atDiscoveryCount: accessTransformers.length
  });
  const tasks = await buildEarlyTasksForBlocked(projectPath, detail, include, gradleUserHome);
  return {
    ...baseResult,
    tasks,
    warnings: [
      "Could not resolve Minecraft version from gradle.properties for discovered workspace validators."
    ]
  };
}

// Reached only when discovery found nothing (the branch above handles found files).
if (!resolvedVersion) {
  const nothingToValidate = describeNothingToValidate(discover, projectPath);
  const baseResult = buildEntryToolResult({
    task: "project-summary",
    detail,
    include,
    summary: {
      status: "ok",
      headline: nothingToValidate.headline,
      subject: createSummarySubject({
        task: "project-summary",
        kind: input.subject.kind,
        projectPath,
        discover: input.subject.discover,
        mapping: input.mapping,
        sourcePriority: input.sourcePriority,
        scope: input.scope
      }),
      counts: {
        valid: 0,
        partial: 0,
        invalid: 0
      }
    },
    blocks: {
      workspace: {
        projectPath
      }
    }
  });
  await safeEmit(options.stageEmitter,"validate-project:task-report", {
    projectPath,
    reason: "version-not-required"
  });
  const tasks = await buildEarlyTasksForBlocked(projectPath, detail, include, gradleUserHome);
  return {
    ...baseResult,
    tasks,
    warnings: [nothingToValidate.warning]
  };
}

const validationVersion = resolvedVersion;
const warnings: string[] = [...versionInferenceWarnings];
const mixinDurationStart = Date.now();
let validMixins = 0;
let partialMixins = 0;
let invalidMixins = 0;
let mixinProcessingErrors = 0;
let mixinCaughtErrors = 0;
await safeEmit(options.stageEmitter,"validate-project:mixin-validation", {
  targetTotal: mixinConfigs.length
});
// Validate mixin configs with bounded concurrency (default 4, matching the
// batch tools). Each unit returns its own counts/warnings; aggregation happens
// afterward in input order so totals and warning order are identical to a
// sequential run. Concurrent validateMixin against one SourceService is already
// exercised by the batch-class-* tools (shared artifact resolution, idempotent
// caches, synchronous SQLite), so this adds no new shared-state hazard.
const MIXIN_VALIDATION_CONCURRENCY = 4;
type MixinUnitResult = {
  valid: number;
  partial: number;
  invalid: number;
  processingErrors: number;
  caught: number;
  warnings: string[];
};
const mixinResults = await mapWithConcurrencyLimit(
  mixinConfigs,
  MIXIN_VALIDATION_CONCURRENCY,
  async (configPath, mixinIndex): Promise<MixinUnitResult> => {
    try {
      await safeEmit(options.stageEmitter, "validate-project:mixin-validation", {
        targetIndex: mixinIndex + 1,
        targetTotal: mixinConfigs.length,
        configPath
      });
      const mixinResult = await deps.validateMixin({
        input: {
          mode: "config",
          configPaths: [configPath]
        },
        version: validationVersion,
        mapping: input.mapping,
        sourcePriority: input.sourcePriority,
        scope: input.scope,
        projectPath,
        gradleUserHome,
        preferProjectVersion: false,
        preferProjectMapping: input.preferProjectMapping,
        sourceRoots: input.sourceRoots,
        minSeverity: input.minSeverity,
        hideUncertain: input.hideUncertain,
        explain: input.explain,
        warningMode: input.warningMode,
        warningCategoryFilter: input.warningCategoryFilter,
        treatInfoAsWarning: input.treatInfoAsWarning,
        includeIssues: input.includeIssues,
        reportMode: input.reportMode
      }, {
        stageEmitter: wrappedEmitter
      });
      const summary = mixinResult.summary as {
        valid?: number;
        partial?: number;
        invalid?: number;
        processingErrors?: number;
      } | undefined;
      return {
        valid: summary?.valid ?? 0,
        partial: summary?.partial ?? 0,
        invalid: summary?.invalid ?? 0,
        // Mixin sources that failed to load count in none of valid/partial/invalid.
        processingErrors: summary?.processingErrors ?? 0,
        caught: 0,
        warnings: Array.isArray(mixinResult.warnings) ? [...mixinResult.warnings] : []
      };
    } catch (error) {
      return {
        valid: 0,
        partial: 0,
        invalid: 1,
        processingErrors: 0,
        caught: 1,
        warnings: error instanceof Error ? [`${configPath}: ${error.message}`] : []
      };
    }
  }
);
for (const result of mixinResults) {
  validMixins += result.valid;
  partialMixins += result.partial;
  invalidMixins += result.invalid;
  mixinProcessingErrors += result.processingErrors;
  mixinCaughtErrors += result.caught;
  warnings.push(...result.warnings);
}
const mixinDurationMs = Date.now() - mixinDurationStart;

const awDurationStart = Date.now();
let validAw = 0;
let invalidAw = 0;
let awCaughtErrors = 0;
let awProcessingErrors = 0;
await safeEmit(options.stageEmitter,"validate-project:access-widener-validation", {
  targetTotal: accessWideners.length
});
for (const [awIndex, awPath] of accessWideners.entries()) {
  try {
    await safeEmit(options.stageEmitter,"validate-project:access-widener-validation", {
      targetIndex: awIndex + 1,
      targetTotal: accessWideners.length,
      filePath: awPath
    });
    const output = await deps.validateAccessWidener({
      content: await readDiscoveredProjectFile(projectPath, awPath, "access widener"),
      version: validationVersion,
      mapping: input.mapping,
      sourcePriority: input.sourcePriority,
      projectPath,
      gradleUserHome,
      scope: input.scope,
      preferProjectVersion: effectivePreferProjectVersion
    });
    if (output.valid) {
      validAw += 1;
    } else {
      invalidAw += 1;
    }
    if (Array.isArray(output.warnings)) {
      warnings.push(...output.warnings);
    }
  } catch (error) {
    if (isAppError(error) && error.details?.unsupportedFormat === "classTweaker") {
      // A format this server does not read is not a verdict on the file.
      awProcessingErrors += 1;
      warnings.push(`${awPath}: ${error.message}`);
      continue;
    }
    invalidAw += 1;
    awCaughtErrors += 1;
    if (error instanceof Error) {
      warnings.push(error.message);
    }
  }
}
const awDurationMs = Date.now() - awDurationStart;

const atDurationStart = Date.now();
let validAt = 0;
let invalidAt = 0;
let atCaughtErrors = 0;
await safeEmit(options.stageEmitter,"validate-project:access-transformer-validation", {
  targetTotal: accessTransformers.length
});
for (const [atIndex, atPath] of accessTransformers.entries()) {
  try {
    await safeEmit(options.stageEmitter,"validate-project:access-transformer-validation", {
      targetIndex: atIndex + 1,
      targetTotal: accessTransformers.length,
      filePath: atPath
    });
    if (!deps.validateAccessTransformer) {
      throw createError({
        code: ERROR_CODES.CONTEXT_UNRESOLVED,
        message: "Access Transformer validation is not configured."
      });
    }
    const output = await deps.validateAccessTransformer({
      content: await readDiscoveredProjectFile(projectPath, atPath, "access transformer"),
      version: validationVersion,
      atNamespace: input.atNamespace,
      sourcePriority: input.sourcePriority,
      projectPath,
      gradleUserHome,
      scope: input.scope,
      preferProjectVersion: effectivePreferProjectVersion
    });
    if (output.valid) {
      validAt += 1;
    } else {
      invalidAt += 1;
    }
    if (Array.isArray(output.warnings)) {
      warnings.push(...output.warnings);
    }
  } catch (error) {
    invalidAt += 1;
    atCaughtErrors += 1;
    if (error instanceof Error) {
      warnings.push(error.message);
    }
  }
}
const atDurationMs = Date.now() - atDurationStart;

const invalidCount = invalidMixins + invalidAw + invalidAt;
const partialCount = partialMixins;
const processingErrors = mixinProcessingErrors + awProcessingErrors;
const status = invalidCount > 0
  ? "invalid"
  : partialCount > 0 || processingErrors > 0
    ? "partial"
    : "ok";
const nothingToValidate =
  mixinConfigs.length === 0 && accessWideners.length === 0 && accessTransformers.length === 0
    ? describeNothingToValidate(discover, projectPath)
    : undefined;
if (nothingToValidate) {
  warnings.push(nothingToValidate.warning);
}

const baseResult = buildEntryToolResult({
  task: "project-summary",
  detail,
  include,
  summary: {
    status,
    headline:
      nothingToValidate?.headline ??
      `Validated ${mixinConfigs.length} mixin config(s), ${accessWideners.length} access widener(s), and ${accessTransformers.length} access transformer(s)${
        mixinProcessingErrors > 0 ? `; ${mixinProcessingErrors} mixin input(s) could not be processed` : ""
      }${awProcessingErrors > 0 ? `; ${awProcessingErrors} access widener(s) could not be processed` : ""}.`,
    subject: createSummarySubject({
      task: "project-summary",
      kind: input.subject.kind,
      projectPath,
      discover: input.subject.discover,
      version: resolvedVersion,
      mapping: input.mapping,
      sourcePriority: input.sourcePriority,
      scope: input.scope
    }),
    counts: {
      valid: validMixins + validAw + validAt,
      partial: partialCount,
      invalid: invalidCount,
      processingErrors
    }
  },
  blocks: {
    project: {
      summary: {
        valid: validMixins + validAw + validAt,
        partial: partialCount,
        invalid: invalidCount,
        processingErrors
      }
    },
    workspace: {
      projectPath,
      mixinConfigs,
      accessWideners,
      accessTransformers
    }
  },
  alwaysBlocks: ["project"]
});
await safeEmit(options.stageEmitter,"validate-project:task-report", {
  projectPath,
  mixinDiscoveryCount: mixinConfigs.length,
  awDiscoveryCount: accessWideners.length,
  atDiscoveryCount: accessTransformers.length
});
const tasks = await buildFullTaskStatusReport(deps, {
  projectPath,
  detail,
  include,
  resolvedVersion: validationVersion,
  mapping: input.mapping,
  sourcePriority: input.sourcePriority,
  gradleUserHome,
  scope: input.scope,
  preferProjectVersion: effectivePreferProjectVersion,
  mixinDiscoveryCount: mixinConfigs.length,
  mixinCaughtErrors,
  mixinCounts: { ok: validMixins, partial: partialMixins, invalid: invalidMixins },
  mixinDurationMs,
  awDiscoveryCount: accessWideners.length,
  awCaughtErrors,
  awCounts: { ok: validAw, invalid: invalidAw },
  awDurationMs,
  atDiscoveryCount: accessTransformers.length,
  atCaughtErrors,
  atCounts: { ok: validAt, invalid: invalidAt },
  atDurationMs,
  stageEmitter: wrappedEmitter
});
return {
  ...baseResult,
  tasks,
  warnings
};
}
