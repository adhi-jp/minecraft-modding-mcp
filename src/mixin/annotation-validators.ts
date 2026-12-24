import type { SignatureMember } from "../minecraft-explorer-service.js";
import { accessorTarget, type ParsedAccessor, type ParsedInjection, type ParsedInjector, type ParsedMixin, type ParsedShadow } from "../mixin-parser.js";
import type {
  IssueConfidence,
  MappingHealthReport,
  MissingMixinMember,
  ResolutionPath,
  ResolvedMember,
  ResolvedTargetMembers,
  ValidationIssue
} from "./types.js";
import {
  allFieldNames,
  allMethodNames,
  computeFalsePositiveRisk,
  extendsMemberName,
  extractMethodDescriptor,
  extractMethodName,
  suggestSimilar
} from "./helpers.js";

// Mixin regex target selector: "/pattern/" or "owner=/…/ name=/…/ desc=/…/".
const DYNAMIC_SELECTOR_RE = /^(?:@(?:[\w$.]+\.)?Desc\b|(?:(?:owner|name|desc)\s*=\s*)?\/)/i;
// Trailing target-selector quantifier. For the brace form, group 1 is the minimum,
// group 2 the comma (open or explicit maximum) and group 3 the maximum.
const QUANTIFIER_RE = /(?:\*|\+|\{(\d*)(?:(,)(\d*))?\})$/;

/**
 * Confidence, resolution path and degraded flag for a member name that is missing from a
 * target: a failed member remap or unavailable signature means the miss may be a tooling
 * artifact rather than a true missing member.
 */
function notFoundDegradation(
  targetName: string,
  memberName: string,
  confidence: IssueConfidence | undefined,
  confidenceReason: string | undefined,
  remapFailedMembers: Map<string, Set<string>> | undefined,
  signatureFailedTargets: Set<string> | undefined,
  healthReport: MappingHealthReport | undefined
): {
  issueConfidence: IssueConfidence | undefined;
  issueConfidenceReason: string | undefined;
  resolutionPath: ResolutionPath | undefined;
  memberDegraded: boolean | undefined;
} {
  const isRemapFailed = remapFailedMembers?.get(targetName)?.has(memberName);
  const isSigFailed = signatureFailedTargets?.has(targetName);
  return {
    issueConfidence: isRemapFailed ? "uncertain" : confidence,
    issueConfidenceReason: isRemapFailed
      ? `Member remap from obfuscated→mapping failed; name mismatch may be a remap artifact, not a true missing member.`
      : confidenceReason,
    resolutionPath: isRemapFailed
      ? "member-remap-failed"
      : isSigFailed ? "source-signature-unavailable" : undefined,
    memberDegraded: isRemapFailed && healthReport?.memberRemapAvailable === false
  };
}

// Keep the parsed selector alongside the error so a later hierarchy lookup need not
// reconstruct it from the displayed target (which can include prefixes or quantifiers).
function reportMissingMember(
  issues: ValidationIssue[],
  missing: MissingMixinMember[] | undefined,
  targetName: string,
  names: string[],
  descriptor: string | undefined,
  issue: ValidationIssue,
  matchingTargets?: Set<string>
): void {
  issues.push(issue);
  missing?.push({ issue, targetName, names, descriptor, matchingTargets });
}

// Keep the retry signal off the wire. Other remapping problems also use "likely".
const loaderPatchIssues = new WeakSet<ValidationIssue>();

export function isLoaderPatchIssue(issue: ValidationIssue): boolean {
  return loaderPatchIssues.has(issue);
}

export function noteLoaderPatches(issue: ValidationIssue, loader: string): void {
  issue.confidence = "likely";
  issue.confidenceReason = `${loader} patches were not checked. Only the vanilla jar was read. Use scope: "loader" to check the patched jar.`;
  issue.message += " " + issue.confidenceReason;
  loaderPatchIssues.add(issue);
}

export function explainInheritedMember(
  miss: MissingMixinMember, name: string, owner: string, target: ResolvedTargetMembers
): void {
  const { issue, descriptor, targetName } = miss;
  const field = issue.kind === "field-not-found";
  const member = `${field ? "field" : "method"} "${name}${descriptor ?? ""}"`;
  const names = field ? allFieldNames(target) : allMethodNames(target);
  const extensions = [...new Set(names.filter(candidate => extendsMemberName(candidate, name)))]
    .sort((a, b) => a.length - b.length).slice(0, 3);
  if (issue.annotation === "@Shadow") {
    issue.message = `Target class "${targetName}" does not declare ${member}. "${owner}" declares it. ` +
      `Shadow it in a mixin targeting "${owner}" or use the inherited member through a superclass of the mixin.`;
  } else {
    const detail = issue.kind === "descriptor-mismatch" ? `${issue.message} ` : "";
    issue.message = `${detail}Target class "${targetName}" inherits ${member} from "${owner}". ` +
      `The mixin must target "${owner}", which declares it.`;
  }
  if (extensions.length > 0) {
    issue.message += ` If you meant one of its own ${field ? "fields" : "methods"}, check ${extensions.join(", ")}` +
      (field ? "." : "; a method can be renamed or split between versions.");
  }
}

function injectionSelector(method: string) {
  if (DYNAMIC_SELECTOR_RE.test(method.trim())) return;
  const selector = method.replace(/\s+/g, "");
  const rawMethodName = extractMethodName(selector);
  const quantifierMatch = QUANTIFIER_RE.exec(rawMethodName);
  const quantifier = quantifierMatch?.[0];
  const methodName = quantifier
    ? rawMethodName.slice(0, rawMethodName.length - quantifier.length)
    : rawMethodName;
  return { selector, rawMethodName, methodName, quantifier, quantifierMatch };
}

export type InjectorSelection = {
  injector: ParsedInjector;
  targets: ResolvedTargetMembers[];
  methods?: SignatureMember[];
};

export function selectInjectors(
  parsed: ParsedMixin,
  members: Map<string, ResolvedTargetMembers>,
  failed?: Set<string>,
  remapFailures?: Map<string, Set<string>>
): InjectorSelection[] {
  return (parsed.injectors ?? []).map(injector => {
    const owner = injector.mixinIndex === undefined ? undefined : parsed.mixins?.[injector.mixinIndex];
    const names = owner?.targets ?? parsed.targets;
    const targets: ResolvedTargetMembers[] = [];
    const unknown = { injector, targets };
    if (injector.incomplete) return unknown;
    const selected = new Set<SignatureMember>();
    for (const { className } of names) {
      const target = members.get(className);
      if (!target || failed?.has(className)) return unknown;
      targets.push(target);
      for (const method of injector.selectors) {
        const selector = injectionSelector(method);
        if (!selector || !selector.methodName) return unknown;
        const descriptor = extractMethodDescriptor(selector.selector);
        if (remapFailures?.get(className)?.has(selector.methodName)) return unknown;
        const candidates = selector.methodName === "<init>" ? target.constructors : target.methods;
        for (const member of candidates) {
          const uncertain = target.uncertainDescriptors?.has(member);
          if (descriptor && descriptor !== member.jvmDescriptor && !uncertain) continue;
          // A synthetic lambda body is selected only by its own name.
          if (member.isSynthetic && member.name.startsWith("lambda$") && member.name !== selector.methodName) continue;
          if (target.uncertainNames?.has(member)) return unknown;
          if (member.name !== selector.methodName) continue;
          if (uncertain && descriptor) return unknown;
          selected.add(member);
        }
      }
    }
    return selected.size ? { injector, targets, methods: [...selected] } : unknown;
  });
}

export function validateInjection(
  inj: ParsedInjection,
  targetMembers: Map<string, ResolvedTargetMembers>,
  targetNames: string[],
  issues: ValidationIssue[],
  resolvedMembers: ResolvedMember[],
  confidence?: IssueConfidence,
  confidenceReason?: string,
  remapFailedMembers?: Map<string, Set<string>>,
  signatureFailedTargets?: Set<string>,
  healthReport?: MappingHealthReport,
  missing?: MissingMixinMember[],
  matchingTargets?: Set<string>
): void {
  for (const targetName of targetNames) {
    const members = targetMembers.get(targetName);
    if (!members) continue;

    const methodNames = allMethodNames(members);
    const parsed = injectionSelector(inj.method);
    const optionalNote = !inj.optional ? "" : inj.grouped
      ? " With require = 0, the injector does nothing if no method matches. The group still needs at least one match."
      : " With require = 0, the injector does nothing if no method matches and the mixin does not fail.";
    if (!parsed) {
      resolvedMembers.push({
        annotation: `@${inj.annotation}`,
        name: inj.method,
        line: inj.line,
        status: "skipped"
      });
      continue;
    }
    // A quantifier bounds the number of exact matches, never a prefix glob.
    const { selector, rawMethodName, methodName, quantifier, quantifierMatch } = parsed;
    let minMatches = quantifier === "+" ? 1 : 0;
    if (quantifierMatch && quantifier !== "*" && quantifier !== "+") {
      minMatches = quantifierMatch[1] ? Number.parseInt(quantifierMatch[1], 10) : 0;
      const maxMatches = quantifierMatch[2] === undefined
        ? minMatches
        : quantifierMatch[3]
          ? Number.parseInt(quantifierMatch[3], 10)
          : Number.POSITIVE_INFINITY;
      // Mixin clamps a max below the min up to the min ("{3,1}" acts as "{3}"), so only a
      // quantifier whose clamped max is 0 ("{}", "{0}") allows no match; Mixin rejects it.
      if (Math.max(minMatches, maxMatches) === 0) {
        issues.push({
          severity: "warning",
          kind: "method-not-found",
          annotation: `@${inj.annotation}`,
          target: `${targetName}#${inj.method}`,
          message: `Selector "${rawMethodName}" has a malformed quantifier "${quantifier}" (it allows no match); Mixin rejects it.`,
          line: inj.line,
          confidence: "likely"
        });
        resolvedMembers.push({
          annotation: `@${inj.annotation}`,
          name: rawMethodName,
          line: inj.line,
          status: "not-found"
        });
        continue;
      }
    }
    const anyName = quantifier !== undefined && methodName === "";
    if (anyName && minMatches === 0 && !extractMethodDescriptor(selector)) {
      // A bare "*" matches any method, or none at all; there is nothing to check.
      resolvedMembers.push({
        annotation: `@${inj.annotation}`,
        name: rawMethodName,
        line: inj.line,
        status: "skipped"
      });
      continue;
    }
    // An empty name with a quantifier ("*(I)V", "+", "{2}") matches any method name; its
    // descriptor and count still apply below.
    const matched = anyName || methodNames.includes(methodName);
    if (!matched) {
      const suggestions = suggestSimilar(methodName, methodNames);
      const descriptor = extractMethodDescriptor(selector);
      const descriptorHint = descriptor ? ` (descriptor: ${descriptor})` : "";

      // Determine if this is a remap artifact or signature unavailability
      const { issueConfidence, issueConfidenceReason, resolutionPath, memberDegraded } = notFoundDegradation(
        targetName,
        methodName,
        confidence,
        confidenceReason,
        remapFailedMembers,
        signatureFailedTargets,
        healthReport
      );

      reportMissingMember(issues, missing, targetName, [methodName], descriptor, {
        severity: inj.optional || memberDegraded ? "warning" : "error",
        kind: "method-not-found",
        annotation: `@${inj.annotation}`,
        target: `${targetName}#${inj.method}`,
        message: `Method "${methodName}" not found in target class "${targetName}".${descriptorHint}${memberDegraded ? " (infrastructure degraded; may be false positive)" : ""}${optionalNote}`,
        suggestions: suggestions.length > 0 ? suggestions : undefined,
        line: inj.line,
        confidence: issueConfidence,
        confidenceReason: issueConfidenceReason,
        resolutionPath,
        falsePositiveRisk: computeFalsePositiveRisk(healthReport, resolutionPath, issueConfidence)
      }, matchingTargets);
      resolvedMembers.push({
        annotation: `@${inj.annotation}`,
        name: methodName,
        line: inj.line,
        status: "not-found"
      });
    } else {
      // Name matched. If the reference carries a JVM descriptor, require an
      // overload to match it; otherwise a wrong-signature target (e.g. tick(D)V
      // when only tick(I)V exists) is silently reported as resolved.
      const refDescriptor = extractMethodDescriptor(selector);
      const sameNameMembers = anyName
        ? members.methods
        : [...members.constructors, ...members.methods].filter((member) => member.name === methodName);
      const displayName = anyName ? rawMethodName : methodName;
      const matchCount = refDescriptor
        ? sameNameMembers.filter((member) => member.jvmDescriptor === refDescriptor).length
        : sameNameMembers.length;
      const isRemapFailed = remapFailedMembers?.get(targetName)?.has(methodName);
      const isSigFailed = signatureFailedTargets?.has(targetName);
      // Only a healthy mapping lets us trust that the user-written descriptor (and the
      // overload count) is byte-equal to the runtime one; otherwise downgrade to a warning.
      const mappingDegraded =
        Boolean(isRemapFailed) || Boolean(isSigFailed) || healthReport?.overallHealthy === false;
      const resolutionPath: ResolutionPath | undefined = isRemapFailed
        ? "member-remap-failed"
        : isSigFailed
          ? "source-signature-unavailable"
          : undefined;
      const issueConfidence: IssueConfidence = mappingDegraded
        ? "uncertain"
        : confidence ?? "definite";
      if (refDescriptor && matchCount === 0 && (anyName || sameNameMembers.length > 0)) {
        const available = anyName
          ? []
          : [...new Set(sameNameMembers.map((member) => member.jvmDescriptor))];
        reportMissingMember(issues, missing, targetName, anyName ? [] : [methodName], refDescriptor, {
          severity: inj.optional || mappingDegraded ? "warning" : "error",
          kind: "descriptor-mismatch",
          annotation: `@${inj.annotation}`,
          target: `${targetName}#${inj.method}`,
          message: `${anyName
            ? `No method in "${targetName}" matches descriptor ${refDescriptor}.`
            : `Method "${methodName}" exists in "${targetName}" but no overload matches descriptor ${refDescriptor} (available: ${available.join(", ")}).`}${mappingDegraded ? " (mapping degraded; may be a remap artifact)" : ""}${optionalNote}`,
          suggestions: available.length > 0 ? available : undefined,
          line: inj.line,
          confidence: issueConfidence,
          confidenceReason: mappingDegraded
            ? `Member remap/signature degraded; descriptor mismatch may be a tooling artifact, not a true signature error.`
            : confidenceReason,
          resolutionPath,
          falsePositiveRisk: computeFalsePositiveRisk(healthReport, resolutionPath, issueConfidence)
        }, matchingTargets);
        resolvedMembers.push({
          annotation: `@${inj.annotation}`,
          name: displayName,
          line: inj.line,
          status: "not-found"
        });
      } else if (matchCount < minMatches) {
        // "+" and "{n}"/"{n,}"/"{n,m}" demand at least n matching members. A shortfall stays
        // uncertain: if a remap ran, a member whose name could not be remapped may not be counted.
        issues.push({
          severity: "warning",
          kind: "method-not-found",
          annotation: `@${inj.annotation}`,
          target: `${targetName}#${inj.method}`,
          message: `Selector "${rawMethodName}" requires at least ${minMatches} matching method(s)${anyName ? "" : ` named "${methodName}"`} in target class "${targetName}" but found ${matchCount}.${mappingDegraded ? " (mapping degraded; may be a remap artifact)" : ""}`,
          line: inj.line,
          confidence: "uncertain",
          confidenceReason: mappingDegraded
            ? `Member remap/signature degraded; the overload count may be a tooling artifact.`
            : `Counted from the listed members; a member whose name could not be remapped, if any, is not counted.`,
          resolutionPath,
          falsePositiveRisk: computeFalsePositiveRisk(healthReport, resolutionPath, "uncertain")
        });
        resolvedMembers.push({
          annotation: `@${inj.annotation}`,
          name: displayName,
          line: inj.line,
          status: "not-found"
        });
      } else {
        matchingTargets?.add(targetName);
        resolvedMembers.push({
          annotation: `@${inj.annotation}`,
          name: displayName,
          line: inj.line,
          resolvedTo: `${targetName}#${displayName}`,
          status: "resolved"
        });
      }
    }
  }
}

export function validateShadow(
  shadow: ParsedShadow,
  targetMembers: Map<string, ResolvedTargetMembers>,
  targetNames: string[],
  issues: ValidationIssue[],
  resolvedMembers: ResolvedMember[],
  confidence?: IssueConfidence,
  confidenceReason?: string,
  remapFailedMembers?: Map<string, Set<string>>,
  signatureFailedTargets?: Set<string>,
  healthReport?: MappingHealthReport,
  missing?: MissingMixinMember[]
): void {
  // A @Shadow method declared as `<prefix>name` refers to `name` in the target; a
  // @Shadow field's targetName is its declared name unchanged, since fields are not
  // prefixed. `aliases` adds fallback names. Messages keep the declared name so they
  // stay recognisable in the mixin source.
  const effectiveName = shadow.targetName ?? shadow.name;
  const candidateNames = [effectiveName, ...(shadow.aliases ?? [])];
  const prefixHint = effectiveName !== shadow.name
    ? ` (resolved to "${effectiveName}" after @Shadow prefix removal)`
    : "";

  for (const targetName of targetNames) {
    const members = targetMembers.get(targetName);
    if (!members) continue;

    const isField = shadow.kind === "field";
    const memberNames = isField ? allFieldNames(members) : allMethodNames(members);
    const matchedName = candidateNames.find((candidate) => memberNames.includes(candidate));
    if (matchedName === undefined) {
      const { issueConfidence, issueConfidenceReason, resolutionPath, memberDegraded } = notFoundDegradation(
        targetName,
        effectiveName,
        confidence,
        confidenceReason,
        remapFailedMembers,
        signatureFailedTargets,
        healthReport
      );
      const suggestions = suggestSimilar(effectiveName, memberNames);
      reportMissingMember(issues, missing, targetName, candidateNames, undefined, {
        severity: memberDegraded ? "warning" : "error",
        kind: isField ? "field-not-found" : "method-not-found",
        annotation: "@Shadow",
        target: `${targetName}#${effectiveName}`,
        message: `${isField ? "Field" : "Method"} "${shadow.name}" not found in target class "${targetName}" (${memberNames.length} ${isField ? "field(s)" : "method(s)"} available).${prefixHint}${memberDegraded ? " (infrastructure degraded; may be false positive)" : ""}`,
        suggestions: suggestions.length > 0 ? suggestions : undefined,
        line: shadow.line,
        confidence: issueConfidence,
        confidenceReason: issueConfidenceReason,
        resolutionPath,
        falsePositiveRisk: computeFalsePositiveRisk(healthReport, resolutionPath, issueConfidence)
      });
      resolvedMembers.push({ annotation: "@Shadow", name: shadow.name, line: shadow.line, status: "not-found" });
    } else {
      resolvedMembers.push({ annotation: "@Shadow", name: shadow.name, line: shadow.line, resolvedTo: `${targetName}#${matchedName}`, status: "resolved" });
    }
  }
}

export function validateAccessor(
  accessor: ParsedAccessor,
  targetMembers: Map<string, ResolvedTargetMembers>,
  targetNames: string[],
  issues: ValidationIssue[],
  resolvedMembers: ResolvedMember[],
  confidence?: IssueConfidence,
  confidenceReason?: string,
  remapFailedMembers?: Map<string, Set<string>>,
  signatureFailedTargets?: Set<string>,
  healthReport?: MappingHealthReport,
  missing?: MissingMixinMember[]
): void {
  for (const targetName of targetNames) {
    const members = targetMembers.get(targetName);
    if (!members) continue;

    const candidateNames = accessor.annotation === "Invoker"
      ? allMethodNames(members)
      : allFieldNames(members);

    const name = accessorTarget(accessor, targetName);
    if (!candidateNames.includes(name)) {
      const { issueConfidence, issueConfidenceReason, resolutionPath, memberDegraded } = notFoundDegradation(
        targetName,
        name,
        confidence,
        confidenceReason,
        remapFailedMembers,
        signatureFailedTargets,
        healthReport
      );

      const suggestions = suggestSimilar(name, candidateNames);
      const inferenceHint = name !== accessor.name
        ? ` (inferred "${name}" from "${accessor.name}" via prefix removal)`
        : "";
      reportMissingMember(issues, missing, targetName, [name], undefined, {
        severity: memberDegraded ? "warning" : "error",
        kind: accessor.annotation === "Invoker" ? "method-not-found" : "field-not-found",
        annotation: `@${accessor.annotation}`,
        target: `${targetName}#${name}`,
        message: `Target "${name}" not found in class "${targetName}".${inferenceHint}${memberDegraded ? " (infrastructure degraded; may be false positive)" : ""}`,
        suggestions: suggestions.length > 0 ? suggestions : undefined,
        line: accessor.line,
        confidence: issueConfidence,
        confidenceReason: issueConfidenceReason,
        resolutionPath,
        falsePositiveRisk: computeFalsePositiveRisk(healthReport, resolutionPath, issueConfidence)
      });
      resolvedMembers.push({ annotation: `@${accessor.annotation}`, name, line: accessor.line, status: "not-found" });
    } else {
      resolvedMembers.push({ annotation: `@${accessor.annotation}`, name, line: accessor.line, resolvedTo: `${targetName}#${name}`, status: "resolved" });
    }
  }
}
