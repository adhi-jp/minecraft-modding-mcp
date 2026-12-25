import { performance } from "node:perf_hooks";

import type { MemberInstruction, ReadInstructions } from "../../../class-instructions.js";
import { isExactAtEveryHop } from "../../../mapping/lookup.js";
import { checkHandler } from "../../../mixin/handler-parameters.js";
import { isOutsideMinecraftNamespace, mayBeExternalImport, qualifiedMixinTarget } from "../../../mixin/imports.js";
import { checkPoints, type InstructionLookup } from "../../../mixin/injection-points.js";
import { prepareInjectorChecks, type InjectorChecks } from "../../../mixin/parsed-validator.js";
import type { SourceService } from "../../../source-service.js";
import { readSymbolHierarchy } from "../../lifecycle/inherited-symbol.js";
import { isUnobfuscatedIdentityPair, platformClass, remappedClassName } from "../../lifecycle/mapping-helpers.js";
import type { MutableMixinPipelineContext } from "../pipeline-context.js";
import { findValidateMixinClassMapping, projectPatchSource } from "./target-lookup.js";

export function createInjectionCaches() {
  return {
    readers: new Map<string, Promise<ReadInstructions | undefined>>(),
    classes: new Map<string, Promise<Set<string> | undefined>>(),
    names: new Map<string, Promise<string | undefined>>(),
    loaders: new Map<string, Promise<string | undefined>>()
  };
}

function instructionLookup(svc: SourceService, ctx: MutableMixinPipelineContext): InstructionLookup {
  const { input, version, jarPath, signatureLookupMapping: sourceMapping, requestedMapping: targetMapping } = ctx;
  const batchCaches = input.batchCaches!;
  const { readers, names } = batchCaches.injections;
  const mapping = {
    version, sourceMapping, targetMapping, sourcePriority: ctx.currentSourcePriority,
    projectPath: input.projectPath, gradleUserHome: input.gradleUserHome
  };
  const identity = sourceMapping === targetMapping || isUnobfuscatedIdentityPair(version, sourceMapping, targetMapping);
  const namespace = [jarPath, version, sourceMapping, targetMapping, ctx.currentSourcePriority].join("\0");
  const outOfTime = () => performance.now() >= ctx.validationDeadline;

  async function className(internal: string): Promise<string | undefined> {
    if (outOfTime()) return;
    const fqn = internal.replaceAll("/", ".");
    if (platformClass(fqn)) return internal;
    try {
      const mapped = await findValidateMixinClassMapping(svc, { ...mapping, className: fqn, batchCaches });
      return remappedClassName(mapped)?.replaceAll(".", "/");
    } catch {
      return;
    }
  }

  async function descriptor(raw: string): Promise<string | undefined> {
    let result = "";
    let start = 0;
    for (const match of raw.matchAll(/L([^;]+);/g)) {
      const mapped = await className(match[1]);
      if (!mapped) return;
      result += raw.slice(start, match.index) + "L" + mapped + ";";
      start = match.index + match[0].length;
    }
    return result + raw.slice(start);
  }

  // The same declaration can occur as an inherited call and a direct call in another body.
  const declarations = new Map<string, string>();
  async function declaration(owner: string, ref: MemberInstruction): Promise<string | undefined> {
    if (outOfTime()) return;
    const { name, kind, descriptor } = ref;
    if (kind === "method") {
      const key = owner + "\0" + name + descriptor;
      const cached = declarations.get(key);
      if (cached) return cached;
      const match = await svc.mappingService.lookupMethodStrict({ ...mapping, owner, name, descriptor });
      if (match.status !== "one") return;
      declarations.set(key, match.candidate.name);
      return match.candidate.name;
    }
    const result = await svc.mappingService.findMapping({ ...mapping, owner, name, kind });
    const exact = result.candidates.filter(isExactAtEveryHop);
    return exact.length === 1 ? exact[0].name : undefined;
  }

  async function resolveName(ref: MemberInstruction): Promise<string | undefined> {
    const owner = ref.owner.replaceAll("/", ".");
    if (platformClass(owner) || ref.name === "<init>") return ref.name;
    const direct = await declaration(owner, ref);
    if (direct) return direct;
    // An override or inherited member may be mapped only on its declaration.
    // Keep the instruction owner, even when this search supplies the name.
    if (outOfTime()) return;
    const signature = await readSymbolHierarchy(svc, batchCaches.hierarchy, version, owner, jarPath);
    const members = ref.kind === "method" ? signature.methods : signature.fields;
    const inherited = new Set<string>();
    for (const member of members) {
      if (member.name !== ref.name || member.jvmDescriptor !== ref.descriptor) continue;
      if (member.ownerFqn === owner) {
        if (ref.kind === "field" || (member.accessFlags & 0x000a) !== 0) return;
        continue;
      }
      const mapped = await declaration(member.ownerFqn, ref);
      if (outOfTime()) return;
      if (mapped) inherited.add(mapped);
    }
    if (inherited.size === 1) return [...inherited][0];
  }

  return {
    outOfTime,
    runtimeName(method) {
      return ctx.runtimeMethods.get(method)?.name ?? method.name;
    },
    async read(method) {
      const runtime = ctx.runtimeMethods.get(method) ?? method;
      const key = jarPath + "\0" + runtime.ownerFqn;
      let pending = readers.get(key);
      if (!pending) {
        pending = svc.explorerService.getInstructionReader(jarPath, runtime.ownerFqn).catch(() => undefined);
        readers.set(key, pending);
      }
      const read = await pending;
      return read?.(runtime.name, runtime.jvmDescriptor);
    },
    async translate(ref, wanted) {
      if (outOfTime()) return {};
      if (identity) return ref;
      const mapped: Partial<MemberInstruction> = {};
      if (!wanted || wanted.owner) {
        mapped.owner = await className(ref.owner);
        if (wanted && mapped.owner && mapped.owner !== wanted.owner) return mapped;
      }
      if (!wanted || wanted.descriptor) {
        mapped.descriptor = await descriptor(ref.descriptor);
        if (wanted && mapped.descriptor && mapped.descriptor !== wanted.descriptor) return mapped;
      }
      if (!wanted || wanted.name) {
        if (outOfTime()) return mapped;
        const key = [namespace, ref.kind, ref.owner, ref.name, ref.descriptor].join("\0");
        let pending = names.get(key);
        if (!pending) {
          pending = resolveName(ref).catch(() => undefined).then(name => {
            if (name === undefined && outOfTime() && names.get(key) === pending) names.delete(key);
            return name;
          });
          names.set(key, pending);
        }
        mapped.name = await pending;
      }
      return mapped;
    }
  };
}

export async function checkInjectors(svc: SourceService, ctx: MutableMixinPipelineContext): Promise<InjectorChecks> {
  const failed = new Set([...ctx.mappingFailedTargets, ...ctx.wholeRemapFailedTargets]);
  const checks = prepareInjectorChecks(
    ctx.parsed, ctx.targetMembers, failed, ctx.remapFailedMembers, performance.now() < ctx.validationDeadline
  );
  const lookup = instructionLookup(svc, ctx);
  for (const result of checks.results) {
    if (lookup.outOfTime?.()) break;
    if (result.point !== "unchecked") continue;
    const { methods, handler } = result;
    const handlers = methods && methods.length > 1 && handler === "ok"
      ? new Map(methods.map(method => [method, checkHandler({ ...result, methods: [method] }, ctx.parsed)] as const))
      : undefined;
    const point = await checkPoints(result, lookup, handlers);
    if (typeof point === "object" && "handlerMismatch" in point) {
      result.handler = { message: point.message };
      result.point = "ok";
    } else {
      result.point = point;
    }
  }

  // A target miss affects the reported lookup outcome. Member misses can wait
  // until the hierarchy check has the list of actual findings.
  const missingTarget = ctx.requestedScope === "vanilla" && ctx.requestedMapping === ctx.mappingApplied &&
    ctx.targetOutcomes.some(({ targetClass, status }) => status === "ok" && !ctx.targetMembers.has(targetClass) &&
      !ctx.parsed.ambiguousImports?.has(targetClass) && !mayBeExternalImport(ctx.parsed, targetClass) &&
      !isOutsideMinecraftNamespace(qualifiedMixinTarget(ctx.parsed, targetClass)));
  if (missingTarget || checks.results.some(r => typeof r.point === "object" || typeof r.handler === "object")) {
    checks.loader = await projectPatchSource(svc, ctx);
  }
  return checks;
}
