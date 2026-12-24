import { performance } from "node:perf_hooks";

import { ERROR_CODES, isAppError } from "../../../errors.js";
import { explainInheritedMember } from "../../../mixin/annotation-validators.js";
import type { MissingMixinMember } from "../../../mixin/types.js";
import type { ParsedMixinTarget } from "../../../mixin-parser.js";
import type { FindMappingOutput as MappingFindMappingOutput } from "../../../mapping-service.js";
import type { TargetOutcome as MixinTargetOutcome } from "../../../mixin-validator.js";
import { isOutsideMinecraftNamespace, qualifiedTargetName } from "../../../mixin/parsed-validator.js";
import type { SourceService } from "../../../source-service.js";
import type { MappingSourcePriority, SourceMapping } from "../../../types.js";
import { readSymbolHierarchy } from "../../lifecycle/inherited-symbol.js";
import { isUnobfuscatedIdentityPair } from "../../lifecycle/mapping-helpers.js";
import type { ValidateMixinSingleInput } from "../../validate-mixin.js";
import type { MutableMixinPipelineContext } from "../pipeline-context.js";

export function findValidateMixinClassMapping(svc: SourceService, input: {
  version: string;
  className: string;
  sourceMapping: SourceMapping;
  targetMapping: SourceMapping;
  sourcePriority: MappingSourcePriority;
  projectPath?: string;
  gradleUserHome?: string;
  batchCaches: NonNullable<ValidateMixinSingleInput["batchCaches"]>;
}): Promise<MappingFindMappingOutput> {
  const cache = input.batchCaches.classMappings;
  const cacheKey = [
    input.version,
    input.className,
    input.sourceMapping,
    input.targetMapping,
    input.sourcePriority,
    input.projectPath ?? "",
    input.gradleUserHome ?? ""
  ].join("\0");
  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const pending = svc.mappingService.findMapping({
    version: input.version,
    kind: "class",
    name: input.className,
    sourceMapping: input.sourceMapping,
    targetMapping: input.targetMapping,
    sourcePriority: input.sourcePriority,
    projectPath: input.projectPath,
    gradleUserHome: input.gradleUserHome
  }).catch((error) => {
    cache.delete(cacheKey);
    throw error;
  });
  cache.set(cacheKey, pending);
  return pending;
}

export async function explainInheritedMembers(
  svc: SourceService,
  ctx: MutableMixinPipelineContext,
  missing: MissingMixinMember[]
): Promise<void> {
  const { version, requestedMapping, signatureLookupMapping, input } = ctx;
  const read = (fqn: string) => readSymbolHierarchy(svc, input.batchCaches!.hierarchy, version, fqn, ctx.jarPath);
  const runtimeNames = requestedMapping === signatureLookupMapping ||
    isUnobfuscatedIdentityPair(version, requestedMapping, signatureLookupMapping);
  for (const miss of missing) {
    const fqn = ctx.targetMembers.get(miss.targetName)!.runtimeName;
    const owner = qualifiedTargetName(miss.targetName, ctx.parsed.imports) ?? miss.targetName;
    const kind = miss.issue.kind === "field-not-found" ? "field" : "method";
    for (const name of miss.names) {
      try {
        let declaredBy: string | undefined;
        if (runtimeNames) {
          const signature = await read(fqn);
          const members = kind === "field" ? signature.fields : signature.methods;
          declaredBy = members.find(m => m.name === name &&
            (!miss.descriptor || m.jvmDescriptor === miss.descriptor))?.ownerFqn;
          if (declaredBy === fqn) continue;
        } else {
          const result = await svc.mappingService.checkSymbolExists({
            version, kind, owner, name, descriptor: miss.descriptor,
            signatureMode: miss.descriptor ? "exact" : "name-only",
            sourceMapping: requestedMapping, sourcePriority: ctx.currentSourcePriority,
            projectPath: input.projectPath, gradleUserHome: input.gradleUserHome
          }, read, signatureLookupMapping);
          declaredBy = result.declaredBy;
        }
        if (declaredBy) {
          explainInheritedMember(miss, name, declaredBy, ctx.targetMembers.get(miss.targetName)!);
          break;
        }
      } catch {
        // An optional hint leaves the original issue intact on lookup failure.
      }
    }
  }
}

async function processSingleMixinTarget(
  svc: SourceService,
  ctx: MutableMixinPipelineContext,
  target: ParsedMixinTarget,
  targetIndex: number
): Promise<MixinTargetOutcome> {
  const totalTargets = ctx.parsed.targets.length;
  await ctx.stageEmitter("target-lookup", {
    targetIndex,
    targetTotal: totalTargets,
    targetClass: target.className,
    memberCount:
      ctx.parsed.injections.length + ctx.parsed.shadows.length + ctx.parsed.accessors.length
  });
  const targetStartedAt = performance.now();
  if (ctx.testHooks?.beforeTargetIter) {
    await ctx.testHooks.beforeTargetIter(targetIndex);
  }
  const qualified = qualifiedTargetName(target.className, ctx.parsed.imports);
  const resolvedClassName = qualified ?? target.className;
  let obfuscatedName = resolvedClassName;

  // On a 26.1+ runtime Mojang and the as-shipped names are the same names.
  const needsTranslation = ctx.requestedMapping !== ctx.signatureLookupMapping &&
    !isUnobfuscatedIdentityPair(ctx.version, ctx.requestedMapping, ctx.signatureLookupMapping);
  if (needsTranslation) {
    try {
      const mapped = await findValidateMixinClassMapping(svc, {
        version: ctx.version,
        className: resolvedClassName,
        sourceMapping: ctx.requestedMapping,
        targetMapping: ctx.signatureLookupMapping,
        sourcePriority: ctx.currentSourcePriority,
        projectPath: ctx.input.projectPath,
        gradleUserHome: ctx.input.gradleUserHome,
        batchCaches: ctx.input.batchCaches!
      });
      if (mapped.resolved && mapped.resolvedSymbol) {
        obfuscatedName = mapped.resolvedSymbol.name;
        ctx.resolutionTrace?.push({ target: target.className, step: "mapping", input: resolvedClassName, output: obfuscatedName, success: true });
      } else {
        // The absence of an external class from the graph is expected. An ambiguous
        // or unavailable lookup can still be a mapping problem for that class.
        if (mapped.status !== "not_found" || !isOutsideMinecraftNamespace(qualified)) {
          ctx.warnings.push(
            `Could not map class "${resolvedClassName}" from ${ctx.requestedMapping} to ${ctx.signatureLookupMapping}; using "${obfuscatedName}" for lookup.`
          );
          ctx.mappingFailedTargets.add(target.className);
        }
        ctx.resolutionTrace?.push({
          target: target.className, step: "mapping", input: resolvedClassName,
          output: obfuscatedName, success: false, detail: mapped.status
        });
      }
    } catch (mapErr) {
      ctx.warnings.push(
        `Mapping lookup failed for class "${resolvedClassName}" while preparing ${ctx.signatureLookupMapping} lookup; using "${obfuscatedName}" for lookup.`
      );
      ctx.mappingFailedTargets.add(target.className);
      ctx.resolutionTrace?.push({ target: target.className, step: "mapping", input: resolvedClassName, output: obfuscatedName, success: false, detail: mapErr instanceof Error ? mapErr.message : String(mapErr) });
    }
  }

  try {
    // Mixin can target synthetic members (lambda bodies, bridges, $VALUES, this$0) and counts
    // synthetic methods in quantifiers.
    const sig = await svc.explorerService.getSignature({
      fqn: obfuscatedName,
      jarPath: ctx.jarPath,
      access: "all",
      includeSynthetic: true
    });
    ctx.warnings.push(...sig.warnings);
    ctx.resolutionTrace?.push({ target: target.className, step: "signature", input: obfuscatedName, output: `${sig.methods.length} methods, ${sig.fields.length} fields`, success: true });

    let constructors = sig.constructors;
    let methods = sig.methods;
    let fields = sig.fields;
    const uncertainNames = new Set<(typeof methods)[number]>();
    const uncertainDescriptors = new Set<(typeof methods)[number]>();

    if (ctx.requestedMapping !== ctx.signatureLookupMapping) {
      const remap = (members: typeof sig.methods, kind: "method" | "field", warnings: string[]) =>
        svc.remapSignatureMembers(
          members,
          kind,
          ctx.version,
          ctx.signatureLookupMapping,
          ctx.requestedMapping,
          ctx.currentSourcePriority,
          warnings,
          ctx.input.projectPath,
          ctx.input.gradleUserHome,
          ctx.jarPath,
          ctx.input.batchCaches!.hierarchy
        ).then(result => {
          if (kind === "method") {
            result.members.forEach((method, i) => {
              ctx.runtimeMethods.set(method, members[i]);
              if (result.failedNames.has(members[i].name)) uncertainNames.add(method);
              if (result.uncertainDescriptors?.has(method)) uncertainDescriptors.add(method);
            });
          }
          return result;
        });
      // Unnamed lambdas routinely have no mapping; a synthetic member that fails to remap
      // stays listed under its source name without degrading the target or the result.
      const syntheticWarnings: string[] = [];
      try {
        const [ctorResult, methodResult, fieldResult, syntheticMethodResult, syntheticFieldResult] = await Promise.all([
          remap(sig.constructors, "method", ctx.warnings),
          remap(sig.methods.filter((member) => !member.isSynthetic), "method", ctx.warnings),
          remap(sig.fields.filter((member) => !member.isSynthetic), "field", ctx.warnings),
          remap(sig.methods.filter((member) => member.isSynthetic), "method", syntheticWarnings),
          remap(sig.fields.filter((member) => member.isSynthetic), "field", syntheticWarnings)
        ]);
        constructors = ctorResult.members;
        methods = [...methodResult.members, ...syntheticMethodResult.members];
        fields = [...fieldResult.members, ...syntheticFieldResult.members];

        const targetFailed = new Set<string>();
        for (const n of ctorResult.failedNames) targetFailed.add(n);
        for (const n of methodResult.failedNames) targetFailed.add(n);
        for (const n of fieldResult.failedNames) targetFailed.add(n);
        if (targetFailed.size > 0) {
          ctx.remapFailedMembers.set(target.className, targetFailed);
          ctx.resolutionTrace?.push({ target: target.className, step: "remap", input: `${targetFailed.size} members`, output: "failed", success: false });
        } else {
          ctx.resolutionTrace?.push({ target: target.className, step: "remap", input: `${methods.length + fields.length} members`, output: "remapped", success: true });
        }
      } catch (remapErr) {
        ctx.warnings.push(
          `Member remapping failed for "${resolvedClassName}"; falling back to ${ctx.signatureLookupMapping} names. ` +
          `Member names shown may be in the ${ctx.signatureLookupMapping} runtime namespace.`
        );
        ctx.mappingApplied = ctx.signatureLookupMapping;
        ctx.wholeRemapFailedTargets.add(target.className);
        ctx.resolutionTrace?.push({
          target: target.className,
          step: "remap",
          input: resolvedClassName,
          output: `${ctx.signatureLookupMapping} fallback`,
          success: false,
          detail: remapErr instanceof Error ? remapErr.message : String(remapErr)
        });
      }
    }

    ctx.targetMembers.set(target.className, {
      className: target.className,
      runtimeName: obfuscatedName,
      classAccessFlags: sig.classAccessFlags,
      uncertainDescriptors,
      uncertainNames,
      constructors,
      methods,
      fields
    });
  } catch (sigErr) {
    const classMissing = isAppError(sigErr) && sigErr.code === ERROR_CODES.CLASS_NOT_FOUND &&
      sigErr.details?.classEntry === "absent";
    ctx.warnings.push(`Could not load signature for class "${resolvedClassName}" (obfuscated: "${obfuscatedName}").`);
    ctx.resolutionTrace?.push({
      target: target.className, step: "signature", input: obfuscatedName,
      output: classMissing ? "CLASS_NOT_FOUND" : "unavailable",
      success: false, detail: sigErr instanceof Error ? sigErr.message : String(sigErr)
    });

    try {
      const existenceCheck = await svc.mappingService.checkSymbolExists({
        version: ctx.version, kind: "class", name: resolvedClassName,
        sourceMapping: ctx.requestedMapping, nameMode: "auto", sourcePriority: ctx.currentSourcePriority,
        projectPath: ctx.input.projectPath, gradleUserHome: ctx.input.gradleUserHome
      });
      if (existenceCheck.status === "resolved") {
        ctx.symbolExistsButSignatureFailed.add(target.className);
        ctx.resolutionTrace?.push({ target: target.className, step: "fallback-check", input: resolvedClassName, output: "exists in mapping graph", success: true });
      } else {
        // No graph is required to look up names directly in the raw runtime.
        // This does not cover an ambiguous fallback or failed signature read.
        const graphNotNeeded = existenceCheck.status === "mapping_unavailable" && !needsTranslation &&
          (ctx.requestedMapping === "obfuscated" ||
            (ctx.requestedMapping === "mojang" && existenceCheck.mappingContext?.unobfuscatedRuntime === true));
        if (!classMissing || (existenceCheck.status !== "not_found" && !graphNotNeeded)) {
          ctx.signatureFailedTargets.add(target.className);
        }
        ctx.resolutionTrace?.push({
          target: target.className, step: "fallback-check", input: resolvedClassName,
          output: existenceCheck.status === "not_found" ? "not found" : existenceCheck.status,
          success: false
        });
      }
    } catch {
      ctx.signatureFailedTargets.add(target.className);
      ctx.resolutionTrace?.push({ target: target.className, step: "fallback-check", input: resolvedClassName, output: "check failed", success: false });
    }
  }

  const targetElapsed = performance.now() - targetStartedAt;
  const hadToolIssue =
    ctx.mappingFailedTargets.has(target.className) ||
    ctx.signatureFailedTargets.has(target.className) ||
    ctx.symbolExistsButSignatureFailed.has(target.className) ||
    ctx.remapFailedMembers.has(target.className) ||
    ctx.wholeRemapFailedTargets.has(target.className);
  const completedOutcome: MixinTargetOutcome = hadToolIssue
    ? {
        targetClass: target.className,
        status: "tool-issue",
        elapsedMs: targetElapsed,
        reason: ctx.signatureFailedTargets.has(target.className)
          ? "signature-load-failed"
          : ctx.symbolExistsButSignatureFailed.has(target.className)
            ? "signature-load-failed-symbol-exists"
            : ctx.mappingFailedTargets.has(target.className)
              ? "mapping-failed"
              : ctx.wholeRemapFailedTargets.has(target.className)
                ? "member-remap-failed-whole"
                : "member-remap-failed"
      }
    : {
        targetClass: target.className,
        status: "ok",
        elapsedMs: targetElapsed
      };
  if (targetElapsed > ctx.stageBudgets.perTarget) {
    completedOutcome.slowTarget = true;
    completedOutcome.budgetMs = ctx.stageBudgets.perTarget;
  }
  return completedOutcome;
}

export async function runTargetLookupStage(svc: SourceService, ctx: MutableMixinPipelineContext): Promise<void> {
  const targetLookupStartedAt = await ctx.enterStage("target-lookup");
  if (ctx.testHooks?.beforeTargetLoop) {
    await ctx.testHooks.beforeTargetLoop();
  }

  const totalTargets = ctx.parsed.targets.length;
  const deadline = Math.min(targetLookupStartedAt + ctx.stageBudgets.targetLookup, ctx.validationDeadline);
  for (let targetIndex = 0; targetIndex < totalTargets; targetIndex++) {
    if (performance.now() >= deadline) {
      ctx.stageBudgetExhausted = true;
      ctx.nextTargetIndex = targetIndex;
      break;
    }
    const target = ctx.parsed.targets[targetIndex];
    const outcome = await processSingleMixinTarget(svc, ctx, target, targetIndex);
    ctx.targetOutcomes.push(outcome);
    ctx.processedTargetCount += 1;
  }

  if (ctx.stageBudgetExhausted) {
    if (ctx.processedTargetCount === 0) {
      ctx.degradedReason = "stage-budget-pre-target";
      for (const remaining of ctx.parsed.targets) {
        ctx.skippedForValidator.add(remaining.className);
      }
    } else {
      ctx.degradedReason = "stage-budget";
      for (let j = ctx.nextTargetIndex; j < totalTargets; j++) {
        const remaining = ctx.parsed.targets[j];
        ctx.deferredTargetClasses.add(remaining.className);
        ctx.skippedForValidator.add(remaining.className);
        ctx.targetOutcomes.push({
          targetClass: remaining.className,
          status: "deferred-budget",
          reason: "stage-budget",
          budgetMs: ctx.stageBudgets.targetLookup
        });
      }
    }
  }

  if (ctx.healthReport) {
    const hasFailures =
      ctx.signatureFailedTargets.size > 0 ||
      ctx.mappingFailedTargets.size > 0 ||
      ctx.symbolExistsButSignatureFailed.size > 0;
    if (hasFailures && ctx.healthReport.overallHealthy) {
      ctx.healthReport.overallHealthy = false;
      ctx.healthReport.degradations.push(
        `${ctx.mappingFailedTargets.size} mapping failure(s), ${ctx.signatureFailedTargets.size} signature failure(s), ${ctx.symbolExistsButSignatureFailed.size} partial validation target(s).`
      );
    }
  }
}
