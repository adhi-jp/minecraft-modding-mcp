import { checkHandler } from "./handler-parameters.js";
import { needsPointCheck, targetsLoaderClass } from "./injection-points.js";
import type { ParsedMixin } from "../mixin-parser.js";
import { buildSuggestedCall } from "../build-suggested-call.js";
import { isQualifiedNonVanillaClassName } from "../source/class-source.js";
import type {
  AggregatedWarningGroup,
  InjectorCheck,
  IssueCategory,
  IssueConfidence,
  MappingHealthReport,
  MissingMixinMember,
  MixinValidationProvenance,
  MixinValidationResult,
  ResolvedMember,
  ResolvedTargetMembers,
  StructuredWarning,
  ValidationIssue,
  ValidationSummary
} from "./types.js";
import {
  TOOL_RESOLUTION_PATHS,
  addSkippedMembers,
  buildQuickSummary,
  classifyStructuredWarning,
  computeConfidenceBreakdown,
  computeValidationStatus,
  summarizeResolvedMembers,
  uncheckedCounts
} from "./helpers.js";
import {
  selectInjectors,
  type InjectorSelection,
  validateAccessor,
  validateInjection,
  validateShadow
} from "./annotation-validators.js";

/**
 * The fully qualified name of a target class as the mixin wrote it, resolved
 * through the file's imports as the target lookup resolves it; undefined when
 * the source does not establish it (a simple name, or a nested class of an
 * outer class, that nothing imports). A lookup offered by that unqualified name
 * would answer not found even for a class that exists.
 */
export function qualifiedTargetName(written: string, imports: ReadonlyMap<string, string> | undefined): string | undefined {
  if (!written.includes(".")) return imports?.get(written);
  const [first, ...rest] = written.split(".");
  if (first !== undefined && /^[A-Z]/.test(first)) {
    const outer = imports?.get(first);
    return outer !== undefined ? `${outer}$${rest.join("$")}` : undefined;
  }
  return written;
}

// The parser's wording for an injector whose `method` it could not read; the annotation is group 1.
const UNREAD_INJECTOR_WARNING_RE =
  /@(\w+) (?:could not parse method attribute|could not parse method array element|missing method attribute|method array is empty)/;

/**
 * Whether a target's qualified name is known and lies outside Minecraft's packages. A name
 * the source does not qualify may still be a Minecraft class, so it does not count.
 */
export function isOutsideMinecraftNamespace(qualified: string | undefined): boolean {
  return qualified !== undefined && isQualifiedNonVanillaClassName(qualified);
}

// The skipped members whose only reason is a target outside Minecraft's packages. Another
// source of the same Minecraft jar cannot supply such a target, so these alone warrant no
// retry with other sources; the mark stays off the reply.
const outsideTargetSkips = new WeakSet<ResolvedMember>();

export function isSkippedForOutsideTarget(member: ResolvedMember): boolean {
  return outsideTargetSkips.has(member);
}

export type InjectorChecks = {
  results: Array<InjectorSelection & { handler: InjectorCheck; point: InjectorCheck }>;
  loader?: string;
};

export function prepareInjectorChecks(
  parsed: ParsedMixin,
  targetMembers: Map<string, ResolvedTargetMembers>,
  mappingFailedTargets?: Set<string>,
  remapFailedMembers?: Map<string, Set<string>>
): InjectorChecks {
  const selections = selectInjectors(parsed, targetMembers, mappingFailedTargets, remapFailedMembers);
  return {
    results: selections.map(selection => ({
      ...selection,
      handler: checkHandler(selection, parsed.imports),
      point: selection.injector.points.some(needsPointCheck) ? "unchecked" : "ok"
    }))
  };
}

export function validateParsedMixin(
  parsed: ParsedMixin,
  targetMembers: Map<string, ResolvedTargetMembers>,
  warnings: string[],
  provenance?: MixinValidationProvenance,
  confidence?: IssueConfidence,
  mappingFailedTargets?: Set<string>,
  explain?: boolean,
  remapFailedMembers?: Map<string, Set<string>>,
  signatureFailedTargets?: Set<string>,
  suggestedCallContext?: { scope?: string; sourcePriority?: string; projectPath?: string; mapping?: string },
  warningMode?: "full" | "aggregated",
  healthReport?: MappingHealthReport,
  symbolExistsButSignatureFailed?: Set<string>,
  deferredBudgetTargets?: Set<string>,
  missing?: MissingMixinMember[],
  checks?: InjectorChecks
): MixinValidationResult {
  const issues: ValidationIssue[] = [];
  const targetNames = parsed.targets.map((t) => t.className);

  // A member is checked only against the targets of the @Mixin class that owns it; a member
  // without an owner is checked against every target.
  const ownerTargets = (parsed.mixins ?? []).map((mixin) => new Set(mixin.targets.map((t) => t.className)));
  const targetsOf = (member: { mixinIndex?: number }, names: string[]): string[] => {
    const owned = member.mixinIndex === undefined ? undefined : ownerTargets[member.mixinIndex];
    return owned ? names.filter((name) => owned.has(name)) : names;
  };
  // The members that a failed target leaves unvalidated: those whose owner targets it.
  const membersOf = (targetName: string): ParsedMixin => ({
    ...parsed,
    injections: parsed.injections.filter((member) => targetsOf(member, [targetName]).length > 0),
    shadows: parsed.shadows.filter((member) => targetsOf(member, [targetName]).length > 0),
    accessors: parsed.accessors.filter((member) => targetsOf(member, [targetName]).length > 0)
  });

  const confidenceReason = confidence === "uncertain"
    ? `Mapping fallback: requested "${provenance?.requestedMapping}" but applied "${provenance?.mappingApplied}".`
    : confidence === "likely"
      ? "Some members could not be remapped."
      : undefined;

  const resolvedMembers: ResolvedMember[] = [];
  // Issues about a target that may lie outside the Minecraft jar: a lookup against that jar
  // could not settle them, so none is offered.
  const noLookupIssues = new Set<ValidationIssue>();

  // Check target classes exist
  for (const target of parsed.targets) {
    if (!targetMembers.has(target.className)) {
      const qualified = qualifiedTargetName(target.className, parsed.imports);
      if (mappingFailedTargets?.has(target.className)) {
        // Mapping failure — report as warning with distinct kind
        issues.push({
          severity: "warning",
          kind: "target-mapping-failed",
          annotation: "@Mixin",
          target: target.className,
          message: `Could not map target class "${target.className}" to obfuscated namespace; class may still exist under a different mapping.`,
          confidence: "uncertain",
          confidenceReason: `Mapping from "${provenance?.requestedMapping}" to obfuscated failed for this class.`,
          category: "mapping",
          resolutionPath: "target-mapping-failed",
          falsePositiveRisk: healthReport?.overallHealthy === false ? "high" : "medium"
        });
        addSkippedMembers(membersOf(target.className), resolvedMembers);
      } else if (symbolExistsButSignatureFailed?.has(target.className)) {
        // Symbol exists in mapping graph but getSignature failed — tool limitation, not code issue
        issues.push({
          severity: "warning",
          kind: "validation-incomplete",
          annotation: "@Mixin",
          target: target.className,
          message: `Target class "${target.className}" exists in mapping data but could not be loaded from game jar (tool limitation). Members not validated.`,
          confidence: "uncertain",
          confidenceReason: "Class exists in mapping graph but bytecode signature extraction failed.",
          category: "resolution",
          resolutionPath: "source-signature-unavailable",
          issueOrigin: "tool_issue",
          falsePositiveRisk: "high"
        });
        addSkippedMembers(membersOf(target.className), resolvedMembers);
      } else if (deferredBudgetTargets?.has(target.className)) {
        // Deferred by stage budget; the targetOutcomes entry already records
        // this, so skip member validation rather than emit a not-found error.
        addSkippedMembers(membersOf(target.className), resolvedMembers);
      } else if (signatureFailedTargets?.has(target.className)) {
        issues.push({
          severity: "warning",
          kind: "validation-incomplete",
          annotation: "@Mixin",
          target: target.className,
          message: `Target class "${target.className}" could not load enough target metadata for reliable validation. Members were not validated.`,
          confidence: "uncertain",
          confidenceReason: "The bytecode lookup and fallback existence check could not establish that the class is absent.",
          category: "resolution",
          resolutionPath: "source-signature-unavailable",
          issueOrigin: "tool_issue",
          falsePositiveRisk: "high"
        });
        addSkippedMembers(membersOf(target.className), resolvedMembers);
      } else if (qualified !== undefined && isOutsideMinecraftNamespace(qualified)) {
        // Only the Minecraft jar is searched, so a class from another mod, a library or this
        // mod itself is absent from it as surely as a misspelled one; neither can be told here.
        const issue: ValidationIssue = {
          severity: "warning",
          kind: "validation-incomplete",
          annotation: "@Mixin",
          target: target.className,
          message: `Could not find "${qualified}" in the Minecraft jar. Check the import or spelling; a target outside Minecraft (another mod, a library, or this mod's own class) cannot be verified here. Member checks were skipped.`,
          confidence: "uncertain",
          confidenceReason: "The target's package is outside Minecraft's, and only the Minecraft jar is searched.",
          category: "resolution",
          resolutionPath: "target-class-missing",
          issueOrigin: "tool_issue",
          falsePositiveRisk: "high"
        };
        issues.push(issue);
        noLookupIssues.add(issue);
        const firstSkipped = resolvedMembers.length;
        addSkippedMembers(membersOf(target.className), resolvedMembers);
        for (const member of resolvedMembers.slice(firstSkipped)) {
          outsideTargetSkips.add(member);
        }
      } else {
        issues.push({
          severity: "error",
          kind: "target-not-found",
          annotation: "@Mixin",
          target: target.className,
          message: `Target class "${target.className}" not found in game jar.`,
          confidence,
          confidenceReason,
          category: "validation",
          resolutionPath: "target-class-missing"
        });
      }
    }
  }

  // Only validate members against targets that were resolved
  const resolvedTargetNames = targetNames.filter((t) => targetMembers.has(t));

  for (const inj of parsed.injections) {
    validateInjection(inj, targetMembers, targetsOf(inj, resolvedTargetNames), issues, resolvedMembers, confidence, confidenceReason, remapFailedMembers, signatureFailedTargets, healthReport, missing);
  }

  let injectionPoints = 0;
  let handlerParameters = 0;
  const { loader, results } = checks ?? prepareInjectorChecks(parsed, targetMembers, mappingFailedTargets, remapFailedMembers);
  const patchSource = loader === "forge" ? "Forge" : loader === "neoforge" ? "NeoForge" : undefined;
  for (const { injector, targets, handler, point } of results) {
    if (handler === "unchecked") handlerParameters++;
    if (point === "unchecked") injectionPoints++;
    if (typeof handler === "string" && typeof point === "string") continue;
    const patched = patchSource ?? (injector.points.some(targetsLoaderClass) ? "Loader" : undefined);
    const note = patched ? `${patched} patches were not checked.` : undefined;
    const report = (kind: ValidationIssue["kind"], finding: InjectorCheck) => {
      if (typeof finding === "string") return;
      issues.push({
        kind,
        severity: patched ? "warning" : "error",
        confidence: patched ? "uncertain" : confidence,
        confidenceReason: note ?? confidenceReason,
        annotation: "@" + injector.annotation,
        line: injector.line,
        target: `${targets.map(t => t.className).join(", ")}#${injector.selectors.join(", ")}`,
        ...finding,
        message: note ? `${finding.message} ${note}` : finding.message
      });
    };
    report("handler-parameters-mismatch", handler);
    report("injection-point-not-found", point);
  }

  for (const shadow of parsed.shadows) {
    validateShadow(shadow, targetMembers, targetsOf(shadow, resolvedTargetNames), issues, resolvedMembers, confidence, confidenceReason, remapFailedMembers, signatureFailedTargets, healthReport, missing);
  }

  for (const accessor of parsed.accessors) {
    validateAccessor(accessor, targetMembers, targetsOf(accessor, resolvedTargetNames), issues, resolvedMembers, confidence, confidenceReason, remapFailedMembers, signatureFailedTargets, healthReport, missing);
  }

  // Add parse warnings — escalate @Accessor/@Invoker/@Shadow parse failures, and injectors
  // whose method could not be read, to issues: each is a member that was not checked.
  let unreadMemberCount = 0;
  for (const pw of parsed.parseWarnings) {
    const unreadInjector = UNREAD_INJECTOR_WARNING_RE.exec(pw);
    if (unreadInjector) {
      unreadMemberCount++;
      issues.push({
        severity: "warning",
        kind: "unknown-annotation",
        annotation: `@${unreadInjector[1]}`,
        target: parsed.className,
        message: pw,
        confidence: "uncertain",
        confidenceReason: "Parser could not read the injector's method selector; the annotation may be valid.",
        category: "parse",
        issueOrigin: "parser_limitation",
        falsePositiveRisk: "high"
      });
    } else if (/@(Accessor|Invoker|Shadow)\b/.test(pw)) {
      unreadMemberCount++;
      const annotation = pw.includes("@Accessor") ? "@Accessor"
        : pw.includes("@Invoker") ? "@Invoker" : "@Shadow";
      issues.push({
        severity: "warning",
        kind: "unknown-annotation",
        annotation,
        target: parsed.className,
        message: pw,
        confidence: "uncertain",
        confidenceReason: "Parser could not extract member declaration; the annotation may be valid.",
        category: "parse",
        issueOrigin: "parser_limitation",
        falsePositiveRisk: "high"
      });
    } else {
      warnings.push(pw);
    }
  }

  // Contradiction detection: if some same-annotation members resolved OK but parse failed for others, note it
  const resolvedAnnotations = new Set<string>();
  for (const member of resolvedMembers) {
    if (member.status === "resolved") {
      resolvedAnnotations.add(member.annotation);
    }
  }

  let errorCount = 0;
  let warningCount = 0;
  let definiteErrors = 0;
  let uncertainErrors = 0;
  let resolutionErrors = 0;
  let parseWarningCount = 0;
  for (const issue of issues) {
    if (issue.category === "parse" && resolvedAnnotations.has(issue.annotation)) {
      issue.message += " (Note: other members with the same annotation resolved successfully.)";
    }

    if (!issue.category) {
      issue.category = issue.resolutionPath ? "resolution" : "validation";
    }
    if (!issue.issueOrigin) {
      if (issue.category === "parse") {
        issue.issueOrigin = "parser_limitation";
      } else {
        issue.issueOrigin = issue.resolutionPath && TOOL_RESOLUTION_PATHS.includes(issue.resolutionPath)
          ? "tool_issue"
          : "code_issue";
      }
    }

    if (issue.severity === "error") {
      errorCount++;
      if (issue.confidence === "uncertain") {
        uncertainErrors++;
      } else {
        definiteErrors++;
      }
    } else {
      warningCount++;
    }
    if (issue.resolutionPath != null) {
      resolutionErrors++;
    }
    if (issue.category === "parse") {
      parseWarningCount++;
    }
  }

  // Enrich issues with explanations and suggested calls when explain=true
  if (explain) {
    const version = provenance?.version;
    const mapping = provenance?.requestedMapping;
    const symbolLookupContext: Record<string, unknown> = {};
    if (suggestedCallContext?.sourcePriority) {
      symbolLookupContext.sourcePriority = suggestedCallContext.sourcePriority;
    }
    const classSourceContext: Record<string, unknown> = {};
    if (suggestedCallContext?.scope) classSourceContext.scope = suggestedCallContext.scope;
    if (suggestedCallContext?.sourcePriority) classSourceContext.sourcePriority = suggestedCallContext.sourcePriority;
    if (suggestedCallContext?.projectPath) classSourceContext.projectPath = suggestedCallContext.projectPath;
    if (suggestedCallContext?.mapping) classSourceContext.mapping = suggestedCallContext.mapping;

    const assignSuggested = (
      issue: ValidationIssue,
      tool: string,
      params: Record<string, unknown>
    ): void => {
      // Result-level suggestions go through the same schema gate as
      // error-side suggestedCall payloads; a payload that does not parse
      // stays unset rather than reaching the agent in broken form.
      const gated = buildSuggestedCall({ tool, params });
      if (gated.suggestedCall) {
        issue.suggestedCall = gated.suggestedCall;
      }
    };

    for (const issue of issues) {
      if (noLookupIssues.has(issue)) {
        issue.explanation = `"${qualifiedTargetName(issue.target, parsed.imports) ?? issue.target}" is not in the Minecraft jar, which is the only place this check looks. A misspelled import and a class from another mod, a library or this mod read the same here, so the target and its members were not verified.`;
        continue;
      }
      // Every lookup names the class by its qualified name, or is not offered.
      const targetClass = qualifiedTargetName(issue.target.split("#")[0] ?? issue.target, parsed.imports);
      switch (issue.kind) {
        case "target-not-found":
          issue.explanation = `The class "${issue.target}" was not found in the game jar. It may be misspelled, from a different version, or use a different mapping namespace.`;
          if (version && mapping && targetClass) {
            assignSuggested(issue, "check-symbol-exists", {
              kind: "class",
              name: targetClass,
              version,
              sourceMapping: mapping,
              nameMode: "auto",
              ...symbolLookupContext
            });
          }
          break;
        case "validation-incomplete":
          issue.explanation = `Target metadata for "${issue.target}" could not be loaded reliably, so validation was only partial. This usually indicates a tool or environment limitation rather than a confirmed code error.`;
          if (version && targetClass) {
            assignSuggested(issue, "get-class-source", {
              className: targetClass,
              target: { kind: "version" as const, value: version },
              ...(mapping ? { mapping } : {}),
              mode: "metadata",
              ...classSourceContext
            });
          }
          break;
        case "target-mapping-failed":
          issue.explanation = `Mapping lookup failed for "${issue.target}". The class may exist under a different name in the target namespace.`;
          if (version && mapping && targetClass) {
            assignSuggested(issue, "check-symbol-exists", {
              kind: "class",
              name: targetClass,
              version,
              sourceMapping: mapping,
              nameMode: "auto",
              ...symbolLookupContext
            });
          }
          break;
        case "handler-parameters-mismatch":
          issue.explanation = "An @Inject handler must use CallbackInfo for void methods and CallbackInfoReturnable for value-returning methods. Any parameters before the callback must match the selected method's full argument list in order.";
          break;
        case "injection-point-not-found":
          issue.explanation = "An @At target must match an instruction in a method selected by the injector. Check the owner, name, descriptor and any FIELD opcode against the bytecode for this version.";
          break;
        case "method-not-found": {
          issue.explanation = `The method was not found in the target class. It may be named differently in the current mapping, or might not exist in this version.`;
          if (version && targetClass) {
            assignSuggested(issue, "get-class-source", {
              className: targetClass,
              target: { kind: "version" as const, value: version },
              ...(mapping ? { mapping } : {}),
              mode: "metadata",
              ...classSourceContext
            });
          }
          break;
        }
        case "field-not-found": {
          const fieldName = issue.target.split("#")[1] ?? issue.target;
          issue.explanation = `The field "${fieldName}" was not found in the target class. Verify the field name matches the expected mapping namespace.`;
          if (version && mapping && targetClass) {
            assignSuggested(issue, "check-symbol-exists", {
              kind: "field",
              owner: targetClass,
              name: fieldName,
              version,
              sourceMapping: mapping,
              ...symbolLookupContext
            });
          }
          break;
        }
      }
    }
  }

  const structuredWarnings: StructuredWarning[] = warnings.map(classifyStructuredWarning);

  // Warning aggregation mode
  let aggregatedWarnings: AggregatedWarningGroup[] | undefined;
  let outputWarnings = warnings;
  let outputStructuredWarnings = structuredWarnings.length > 0 ? structuredWarnings : undefined;

  if (warningMode === "aggregated" && structuredWarnings.length > 0) {
    const groupMap = new Map<IssueCategory, { count: number; samples: string[] }>();
    for (const sw of structuredWarnings) {
      const cat = sw.category ?? "validation";
      const existing = groupMap.get(cat);
      if (existing) {
        existing.count++;
        if (existing.samples.length < 2) {
          existing.samples.push(sw.message);
        }
      } else {
        groupMap.set(cat, { count: 1, samples: [sw.message] });
      }
    }
    aggregatedWarnings = [...groupMap.entries()].map(([category, { count, samples }]) => ({
      category,
      count,
      samples
    }));
    outputWarnings = [];
    outputStructuredWarnings = undefined;
  }

  // Compute confidence score
  const remapFailureCount = provenance?.remapFailures ?? 0;
  const memberSummary = summarizeResolvedMembers(resolvedMembers);
  const confidenceBreakdown = healthReport
    ? computeConfidenceBreakdown(healthReport, provenance, remapFailureCount, memberSummary.membersSkipped, unreadMemberCount)
    : undefined;
  const confidenceScore = confidenceBreakdown?.score;
  const total = parsed.injections.length + parsed.shadows.length + parsed.accessors.length;
  const summary: ValidationSummary = {
    injections: parsed.injections.length,
    shadows: parsed.shadows.length,
    accessors: parsed.accessors.length,
    total,
    ...memberSummary,
    errors: errorCount,
    warnings: warningCount,
    definiteErrors,
    uncertainErrors,
    resolutionErrors,
    parseWarnings: parseWarningCount
  };
  const validationStatus = computeValidationStatus(summary);
  const quickSummary = buildQuickSummary(validationStatus, summary, { provenance, healthReport });

  return {
    className: parsed.className,
    ...uncheckedCounts(injectionPoints, handlerParameters),
    targets: targetNames,
    priority: parsed.priority,
    valid: definiteErrors === 0,
    validationStatus,
    issues,
    summary,
    provenance,
    warnings: outputWarnings,
    structuredWarnings: outputStructuredWarnings,
    aggregatedWarnings,
    resolvedMembers: resolvedMembers.length > 0 ? resolvedMembers : undefined,
    toolHealth: healthReport,
    confidenceScore,
    confidenceBreakdown,
    quickSummary
  };
}
