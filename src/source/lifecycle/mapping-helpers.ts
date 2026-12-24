import { buildSuggestedCall } from "../../build-suggested-call.js";
import { ERROR_CODES, createError } from "../../errors.js";
import type { SignatureMember } from "../../minecraft-explorer-service.js";
import type { SourceService } from "../../source-service.js";
import type { MappingSourcePriority, SourceMapping } from "../../types.js";
import { isUnobfuscatedVersion } from "../../version-service.js";
import { isExactAtEveryHop } from "../../mapping/lookup.js";
import type { FindMappingOutput, ResolveMethodMappingExactInput } from "../../mapping/types.js";
import { readSymbolHierarchy, type SymbolHierarchyCache } from "./inherited-symbol.js";
import { rebuildJavaSignature, remapJvmDescriptor } from "../descriptor-utils.js";

/**
 * On unobfuscated versions (26.1+) the as-shipped ("obfuscated") names are the Mojang
 * names, so obfuscated<->mojang is the identity. The mapping graph is empty there, so
 * asking it would only report every member as unmapped.
 *
 * `minecraftVersion` must be a proven Minecraft version. A dependency
 * artifact's version is its own release number (`annotations:26.0.2`), so callers
 * serving one pass undefined and keep the mapping lookup it always had.
 */
export function isUnobfuscatedIdentityPair(
  minecraftVersion: string | undefined,
  sourceMapping: SourceMapping,
  targetMapping: SourceMapping
): boolean {
  const pair = new Set([sourceMapping, targetMapping]);
  return (
    pair.size === 2 &&
    pair.has("obfuscated") &&
    pair.has("mojang") &&
    minecraftVersion !== undefined &&
    isUnobfuscatedVersion(minecraftVersion)
  );
}

function looksLikeClassSegment(name: string): boolean {
  const trimmed = name.trim();
  return /^[A-Z_$]/.test(trimmed);
}

/**
 * Collapse N per-member remap failures into a single warning line. Preserves the
 * original "Could not remap" / "Remap failed for" prefix so downstream classifiers
 * (e.g. REMAP_WARNING_RE in validate-mixin, warningDetails coding) still recognise it,
 * while bounding the per-member flood to one line plus a short sample of names.
 */
function pushAggregatedRemapWarning(
  warnings: string[],
  prefix: "Could not remap" | "Remap failed for",
  names: string[],
  kind: "field" | "method",
  sourceMapping: SourceMapping,
  targetMapping: SourceMapping
): void {
  if (names.length === 0) {
    return;
  }
  const unique = [...new Set(names)];
  const sample = unique.slice(0, 3).join(", ");
  const more = unique.length > 3 ? `, +${unique.length - 3} more` : "";
  const plural = names.length === 1 ? "" : "s";
  warnings.push(
    `${prefix} ${names.length} ${kind}${plural} from ${sourceMapping} to ${targetMapping} (${sample}${more}).`
  );
}

export function rejectLifecycleClassLikeInput(svc: SourceService, input: {
  symbol: string;
  className: string;
  methodName: string;
  mapping: SourceMapping;
  version?: string;
  sourcePriority?: MappingSourcePriority;
}): void {
  void svc;
  if (!looksLikeClassSegment(input.methodName)) {
    return;
  }

  const classLikeSymbol = `${input.className}.${input.methodName}`;
  throw createError({
    code: ERROR_CODES.INVALID_INPUT,
    message: `symbol must be in the form "fully.qualified.Class.method".`,
    details: {
      symbol: input.symbol,
      classLikeSymbol,
      nextAction: "Pass lifecycle input as Class.method and use the separate descriptor field for exact overload matching.",
      ...(input.version
        ? buildSuggestedCall({
            tool: "check-symbol-exists",
            params: {
              version: input.version,
              kind: "class",
              name: classLikeSymbol,
              sourceMapping: input.mapping
            }
          })
        : {})
    }
  });
}

export function releaseLifecycleMappingGraph(svc: SourceService, version: string, sourcePriority: MappingSourcePriority | undefined): void {
  if (
    "releaseGraphCacheEntry" in svc.mappingService &&
    typeof svc.mappingService.releaseGraphCacheEntry === "function"
  ) {
    svc.mappingService.releaseGraphCacheEntry(version, sourcePriority);
  }
}

export async function resolveToObfuscatedClassName(
  svc: SourceService,
  className: string,
  version: string,
  mapping: SourceMapping,
  sourcePriority: MappingSourcePriority | undefined,
  warnings: string[],
  gradleUserHome?: string
): Promise<string> {
  return svc.resolveClassNameForLookup({
    className,
    version,
    sourceMapping: mapping,
    targetMapping: "obfuscated",
    sourcePriority,
    gradleUserHome,
    warnings,
    context: "bytecode lookup"
  });
}

export async function resolveToObfuscatedMemberName(
  svc: SourceService,
  name: string,
  ownerInSourceMapping: string,
  descriptor: string | undefined,
  kind: "field" | "method",
  version: string,
  mapping: SourceMapping,
  sourcePriority: MappingSourcePriority | undefined,
  warnings: string[],
  gradleUserHome?: string
): Promise<{ name: string; descriptor?: string }> {
  if (mapping === "obfuscated" || isUnobfuscatedIdentityPair(version, mapping, "obfuscated")) {
    return {
      name,
      descriptor: kind === "method" ? descriptor : undefined
    };
  }
  try {
    const canResolveMethodExactly =
      kind === "method" &&
      descriptor &&
      "resolveMethodMappingExact" in svc.mappingService &&
      typeof svc.mappingService.resolveMethodMappingExact === "function";
    const mapped = canResolveMethodExactly
      ? await svc.mappingService.resolveMethodMappingExact({
          version,
          owner: ownerInSourceMapping,
          name,
          descriptor,
          sourceMapping: mapping,
          targetMapping: "obfuscated",
          sourcePriority,
          gradleUserHome
        })
      : await svc.mappingService.findMapping({
          version,
          kind,
          name,
          owner: ownerInSourceMapping,
          descriptor,
          // When we do have a descriptor this path is an exact lookup (the resolveMethodMappingExact
          // fast path is chosen instead whenever possible). findMapping's service-layer default is
          // "name-only" to match the public tool schema, so we must opt in to strict semantics here
          // to preserve the descriptor-aware overload selection this caller relies on.
          signatureMode:
            kind === "method"
              ? descriptor
                ? "exact"
                : "name-only"
              : undefined,
          sourceMapping: mapping,
          targetMapping: "obfuscated",
          sourcePriority,
          gradleUserHome
        });
    warnings.push(...mapped.warnings);
    if (mapped.resolved && mapped.resolvedSymbol) {
      return {
        name: mapped.resolvedSymbol.name,
        descriptor: kind === "method" ? mapped.resolvedSymbol.descriptor ?? descriptor : undefined
      };
    }
    if (canResolveMethodExactly && (mapped.status === "not_found" || mapped.status === "mapping_unavailable")) {
      const fallbackMapped = await svc.mappingService.findMapping({
        version,
        kind,
        name,
        owner: ownerInSourceMapping,
        descriptor,
        signatureMode: "exact",
        sourceMapping: mapping,
        targetMapping: "obfuscated",
        sourcePriority,
        gradleUserHome
      });
      warnings.push(...fallbackMapped.warnings);
      if (fallbackMapped.resolved && fallbackMapped.resolvedSymbol) {
        return {
          name: fallbackMapped.resolvedSymbol.name,
          descriptor: kind === "method" ? fallbackMapped.resolvedSymbol.descriptor ?? descriptor : undefined
        };
      }
    }
    warnings.push(`Could not map ${kind} "${name}" from ${mapping} to obfuscated.`);
  } catch (caughtError) {
    warnings.push(
      `Mapping lookup failed for ${kind} "${name}": ${caughtError instanceof Error ? caughtError.message : String(caughtError)}`
    );
  }
  return {
    name,
    descriptor: kind === "method" ? descriptor : undefined
  };
}

/**
 * The target-namespace name of a class lookup, or undefined when the class did not map.
 * Only the one candidate that matched exactly at every hop is the class itself. A lone
 * candidate reached by simple name still answers `resolved` (`java.nio.file.Path` ->
 * Minecraft's pathfinding `Path`), and a class whose simple name is shared by another
 * class (player `Input` and dialog `Input`) answers `ambiguous`, with the twin reached by
 * simple name.
 */
export function remappedClassName(mapped: FindMappingOutput): string | undefined {
  if (mapped.status !== "resolved" && mapped.status !== "ambiguous") {
    return undefined;
  }
  const exact = mapped.candidates.filter(isExactAtEveryHop);
  return exact.length === 1 ? exact[0]!.name : undefined;
}

/** Undefined when the hierarchy could not be read completely and gave no name: the name-based fallback then applies. */
async function overrideNames(
  svc: SourceService,
  query: ResolveMethodMappingExactInput,
  jarPath: string,
  hierarchy: SymbolHierarchyCache
): Promise<Set<string> | undefined> {
  const signature = await readSymbolHierarchy(svc, hierarchy, query.version, query.owner, jarPath).catch(() => undefined);
  if (!signature) return undefined;

  const names = new Set<string>();
  for (const parent of signature.methods) {
    if (parent.ownerFqn === query.owner || (parent.accessFlags & 0x0008) !== 0 ||
        parent.name !== query.name || parent.jvmDescriptor !== query.descriptor) continue;
    const match = await svc.mappingService.lookupMethodStrict({ ...query, owner: parent.ownerFqn });
    if (match.status === "one") names.add(match.candidate.name);
  }
  return names.size === 0 && signature.warnings.length > 0 ? undefined : names;
}

export function platformClass(name: string): boolean {
  return /^(?:java|javax|jdk|sun)\./.test(name);
}

export async function remapSignatureMembers(
  svc: SourceService,
  members: SignatureMember[],
  kind: "field" | "method",
  version: string,
  sourceMapping: SourceMapping,
  targetMapping: SourceMapping,
  sourcePriority: MappingSourcePriority | undefined,
  warnings: string[],
  projectPath?: string,
  gradleUserHome?: string,
  /**
   * The Minecraft version the obfuscated<->mojang identity shortcut may trust.
   * Defaults to `version`, which the lifecycle, validate-mixin and access-widener
   * callers pass as a Minecraft version; get-class-members passes undefined for a
   * dependency artifact, whose `version` is the library's own.
   */
  context: { minecraftVersion: string | undefined; jarPath?: string; hierarchy?: SymbolHierarchyCache } = {
    minecraftVersion: version
  }
): Promise<{ members: SignatureMember[]; failedNames: Set<string>; uncertainDescriptors?: Set<SignatureMember> }> {
  const failedNames = new Set<string>();
  if (
    sourceMapping === targetMapping ||
    isUnobfuscatedIdentityPair(context.minecraftVersion, sourceMapping, targetMapping)
  ) {
    return { members, failedNames };
  }

  const uniqueMembers = new Map<string, SignatureMember>();
  const memberKeyToRemapped = new Map<string, string>();
  const memberDescriptorRemapped = new Map<string, string>();
  const ownerToRemapped = new Map<string, string>();
  const translatedClasses = new Set<string>();

  for (const member of members) {
    const memberKey = `${member.ownerFqn}\0${member.name}\0${member.jvmDescriptor}`;
    uniqueMembers.set(memberKey, member);
    if (!ownerToRemapped.has(member.ownerFqn)) {
      ownerToRemapped.set(member.ownerFqn, member.ownerFqn);
    }
  }

  const ownerEntries = [...ownerToRemapped.entries()];
  await Promise.all(
    ownerEntries.map(async ([obfuscatedFqn]) => {
      try {
        const mapped = await svc.mappingService.findMapping({
          version,
          kind: "class",
          name: obfuscatedFqn,
          sourceMapping,
          targetMapping,
          sourcePriority,
          projectPath,
          gradleUserHome
        });
        const remappedOwner = remappedClassName(mapped);
        if (remappedOwner) {
          ownerToRemapped.set(obfuscatedFqn, remappedOwner);
          translatedClasses.add(obfuscatedFqn);
        }
      } catch {
        // keep source FQN as fallback
      }
    })
  );

  const descriptorClassRefs = new Set<string>();
  for (const member of members) {
    for (const match of member.jvmDescriptor.matchAll(/L([^;]+);/g)) {
      const dotFqn = match[1]!.replace(/\//g, ".");
      if (!ownerToRemapped.has(dotFqn)) {
        descriptorClassRefs.add(dotFqn);
      }
    }
  }
  if (descriptorClassRefs.size > 0) {
    const refs = [...descriptorClassRefs];
    for (const ref of refs) {
      ownerToRemapped.set(ref, ref);
    }
    await Promise.all(
      refs.map(async (dotFqn) => {
        try {
          const mapped = await svc.mappingService.findMapping({
            version,
            kind: "class",
            name: dotFqn,
            sourceMapping,
            targetMapping,
            sourcePriority,
            projectPath,
            gradleUserHome
          });
          const remappedClass = remappedClassName(mapped);
          if (remappedClass) {
            ownerToRemapped.set(dotFqn, remappedClass);
            translatedClasses.add(dotFqn);
          }
        } catch {
          // keep source name as fallback
        }
      })
    );
  }

  const classMap = new Map<string, string>();
  for (const [src, tgt] of ownerToRemapped) {
    if (src !== tgt) {
      classMap.set(src, tgt);
    }
  }

  const canResolveMethodExactly =
    kind === "method" &&
    "resolveMethodMappingExact" in svc.mappingService &&
    typeof svc.mappingService.resolveMethodMappingExact === "function";

  const { jarPath, hierarchy = new Map() } = context;
  const memberEntries = [...uniqueMembers.entries()];
  // Collect per-member remap failures and emit a SINGLE aggregated warning each
  // after the loop instead of one line per member. On namespace mismatches a large
  // class can fail to remap every one of its ~150 members, which previously flooded
  // both warnings[] and the 1:1 warningDetails[] with hundreds of near-identical
  // lines (the dominant token sink for these responses).
  const unremappedNames: string[] = [];
  const remapErrorNames: string[] = [];
  await Promise.all(
    memberEntries.map(async ([key, member]) => {
      const { ownerFqn, name, jvmDescriptor: descriptor } = member;
      // These names are the same in every namespace; only the descriptor is translated.
      if (name === "<init>" || name === "<clinit>") return;
      try {
        const targetOwner = ownerToRemapped.get(ownerFqn) ?? ownerFqn;

        const mayOverride = kind === "method" && (member.accessFlags & (0x0002 | 0x0008)) === 0;
        if (canResolveMethodExactly && descriptor) {
          const query = {
            version, owner: ownerFqn, name, descriptor, sourceMapping, targetMapping, sourcePriority, projectPath, gradleUserHome
          };
          try {
            const exact = typeof svc.mappingService.lookupMethodStrict === "function"
              ? await svc.mappingService.lookupMethodStrict(query)
              : undefined;
            const own = exact
              ? exact.candidate
              : (await svc.mappingService.resolveMethodMappingExact(query)).resolvedSymbol;
            if (own) {
              memberKeyToRemapped.set(key, own.name);
              if (own.descriptor) memberDescriptorRemapped.set(key, own.descriptor);
              return;
            }
            if (exact?.status === "none" && mayOverride && jarPath) {
              const names = await overrideNames(svc, query, jarPath, hierarchy);
              if (names) {
                if (names.size === 1) {
                  memberKeyToRemapped.set(key, [...names][0]!);
                } else {
                  unremappedNames.push(name);
                  failedNames.add(name);
                }
                return;
              }
            }
          } catch (exactError) {
            warnings.push(
              `Exact method resolution failed for "${name}" (falling back to name-based lookup): ${exactError instanceof Error ? exactError.message : String(exactError)}`
            );
          }
        }

        const remappedDescriptorHint = kind === "method" && descriptor
          ? remapJvmDescriptor(descriptor, classMap)
          : undefined;

        const mapped = await svc.mappingService.findMapping({
          version,
          kind,
          name,
          owner: ownerFqn,
          descriptor: kind === "method" ? descriptor : undefined,
          signatureMode: kind === "method" && descriptor ? "exact" : undefined,
          sourceMapping,
          targetMapping,
          sourcePriority,
          projectPath,
          gradleUserHome,
          disambiguation: {
            ownerHint: targetOwner,
            descriptorHint: remappedDescriptorHint
          }
        });
        if (mapped.resolved && mapped.resolvedSymbol && (mapped.resolvedSymbol.owner === targetOwner || mayOverride)) {
          memberKeyToRemapped.set(key, mapped.resolvedSymbol.name);
          if (kind === "method" && mapped.resolvedSymbol.descriptor) {
            memberDescriptorRemapped.set(key, mapped.resolvedSymbol.descriptor);
          }
        } else if (mapped.status === "ambiguous" && mapped.candidates && mapped.candidates.length > 0) {
          // Simple-name candidates can belong to any class. Only a candidate on the
          // member's own (remapped) owner is a mapping of this member; taking another
          // class's name would report a selector that does not exist on the target.
          const best = mapped.candidates.filter(
            (c) => c.owner === targetOwner
          );
          if (best.length > 0) {
            memberKeyToRemapped.set(key, best[0]!.name);
            if (best[0]!.confidence < 0.9) {
              failedNames.add(name);
            }
          } else {
            unremappedNames.push(name);
            failedNames.add(name);
          }
        } else {
          unremappedNames.push(name);
          failedNames.add(name);
        }
      } catch {
        remapErrorNames.push(name);
        failedNames.add(name);
      }
    })
  );

  pushAggregatedRemapWarning(warnings, "Could not remap", unremappedNames, kind, sourceMapping, targetMapping);
  pushAggregatedRemapWarning(warnings, "Remap failed for", remapErrorNames, kind, sourceMapping, targetMapping);

  const isField = kind === "field";
  const uncertainDescriptors = new Set<SignatureMember>();
  return {
    members: members.map((member) => {
      const memberKey = `${member.ownerFqn}\0${member.name}\0${member.jvmDescriptor}`;
      const remappedName = memberKeyToRemapped.get(memberKey) ?? member.name;
      const remappedOwner = ownerToRemapped.get(member.ownerFqn) ?? member.ownerFqn;
      const remappedDescriptor = memberDescriptorRemapped.get(memberKey)
        ?? remapJvmDescriptor(member.jvmDescriptor, classMap);
      const mapped = {
        ...member,
        name: remappedName,
        ownerFqn: remappedOwner,
        jvmDescriptor: remappedDescriptor,
        javaSignature: rebuildJavaSignature(
          { name: remappedName, ownerFqn: remappedOwner, accessFlags: member.accessFlags },
          remappedDescriptor,
          isField
        )
      };
      // A retained runtime spelling alone cannot disprove a Java parameter type.
      if (!isField) {
        for (const match of member.jvmDescriptor.matchAll(/L([^;]+);/g)) {
          const type = match[1].replaceAll("/", ".");
          if (!platformClass(type) && !translatedClasses.has(type)) uncertainDescriptors.add(mapped);
        }
      }
      return mapped;
    }),
    uncertainDescriptors,
    failedNames
  };
}
