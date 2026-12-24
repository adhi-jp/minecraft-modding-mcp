import { ERROR_CODES, isAppError } from "../../errors.js";
import type { GetSignatureOutput } from "../../minecraft-explorer-service.js";
import { readSymbolHierarchy, type SymbolHierarchyCache } from "./inherited-symbol.js";
import type { SymbolResolutionOutput as MappingSymbolResolutionOutput } from "../../mapping-service.js";
import type {
  CheckSymbolExistsInput,
  CheckSymbolExistsOutput,
  SourceService
} from "../../source-service.js";

/**
 * What a runtime-bytecode existence check established.
 *
 * `verified` is true when the runtime jar answered: the class loaded and the member
 * lookup ran to completion, or the jar does not list the class (CLASS_NOT_FOUND with
 * `classEntry: "absent"`), which makes the result `not_found`. It is false when the
 * check could not be performed - a short class name, a member query without an owner,
 * or a class that failed to load for any other reason (unreadable jar, a listed class
 * entry that could not be read or parsed) - and `result` is then the fallback base with
 * the explanatory warning appended, so it still carries the caller's own status.
 */
interface UnobfuscatedRuntimeCheck {
  verified: boolean;
  result: CheckSymbolExistsOutput;
}

/**
 * check-symbol-exists's runtime fallback: the result of `runUnobfuscatedRuntimeCheck`
 * alone. Its callers keep the fallback base's status whenever the check could not be
 * performed, so they need no `verified` flag.
 */
export async function checkSymbolExistsInUnobfuscatedRuntime(
  svc: SourceService,
  input: CheckSymbolExistsInput,
  fallbackBase: CheckSymbolExistsOutput,
  hierarchy?: SymbolHierarchyCache
): Promise<CheckSymbolExistsOutput | undefined> {
  return (await runUnobfuscatedRuntimeCheck(svc, input, fallbackBase, hierarchy))?.result;
}

/**
 * Checks a symbol against the Minecraft runtime jar of an unobfuscated version, whose
 * names are the Mojang names. Undefined when the version or name is empty or the
 * runtime jar cannot be resolved.
 */
export async function runUnobfuscatedRuntimeCheck(
  svc: SourceService,
  input: CheckSymbolExistsInput,
  fallbackBase: CheckSymbolExistsOutput,
  hierarchy?: SymbolHierarchyCache
): Promise<UnobfuscatedRuntimeCheck | undefined> {
  const version = input.version.trim();
  const name = input.name.trim();
  const owner = input.owner?.trim();
  if (!version || !name) {
    return undefined;
  }

  if (input.kind === "class" && input.nameMode !== "fqcn" && !name.includes(".")) {
    return {
      verified: false,
      result: {
        ...fallbackBase,
        warnings: [
          ...fallbackBase.warnings,
          `Version ${version} is unobfuscated, but short class name "${name}" could not be checked against runtime bytecode without a fully-qualified name.`
        ]
      }
    };
  }

  const querySymbol: MappingSymbolResolutionOutput["querySymbol"] =
    input.kind === "class"
      ? {
          kind: "class",
          name,
          symbol: name
        }
      : input.kind === "field"
        ? {
            kind: "field",
            owner,
            name,
            symbol: `${owner}.${name}`
          }
        : {
            kind: "method",
            owner,
            name,
            descriptor: input.descriptor?.trim(),
            symbol: `${owner}.${name}${input.descriptor?.trim() ?? ""}`
          };

  const targetClass = input.kind === "class" ? name : owner;
  if (!targetClass) {
    return { verified: false, result: fallbackBase };
  }

  const memberCache = input.kind === "class" || name === "<init>" || name === "<clinit>" ? undefined : hierarchy;
  let signature: GetSignatureOutput;
  try {
    if (memberCache) {
      signature = await readSymbolHierarchy(svc, memberCache, version, targetClass);
    } else {
      let jarPath: string;
      try {
        ({ jarPath } = await svc.versionService.resolveVersionJar(version));
      } catch {
        return undefined;
      }
      // Workspace and mapping lookups include methods only.
      signature = await svc.explorerService.getSignature({
        fqn: targetClass,
        jarPath,
        access: "all",
        includeInherited: input.kind === "method" && !hierarchy
      });
    }
  } catch (error) {
    // Only a class entry the jar does not list is an answer. A listed entry that could not
    // be read or parsed, and any other failure, mean the lookup never completed.
    const classMissing =
      isAppError(error) &&
      error.code === ERROR_CODES.CLASS_NOT_FOUND &&
      error.details?.classEntry === "absent";
    return {
      verified: classMissing,
      result: {
        ...fallbackBase,
        // The jar answered: a missing class (or a member's missing owner) does not exist.
        ...(classMissing
          ? { resolved: false, status: "not_found" as const, resolvedSymbol: undefined, candidates: [], candidateCount: 0 }
          : {}),
        querySymbol,
        warnings: [
          ...fallbackBase.warnings,
          classMissing
            ? `Class "${targetClass}" was not found in the Minecraft ${version} runtime jar; it does not exist (or is not in this jar).`
            : memberCache
              ? `Members of "${targetClass}" could not be checked: ${error instanceof Error ? error.message : String(error)}`
              : `Version ${version} is unobfuscated; runtime bytecode lookup could not load class "${targetClass}".`
        ]
      }
    };
  }

  const warnings = [...fallbackBase.warnings, ...signature.warnings];
  // Runtime validation is reported as the structured
  // mappingContext.runtimeValidated flag instead of a per-response sentence.
  const runtimeValidatedContext = {
    ...fallbackBase.mappingContext,
    runtimeValidated: true
  };

  // From here on the class loaded, so every answer below is a completed lookup.
  const buildResolved = (
    resolvedSymbol: MappingSymbolResolutionOutput["resolvedSymbol"],
    declaringClass?: string
  ): UnobfuscatedRuntimeCheck => ({
    verified: true,
    result: {
      ...fallbackBase,
      mappingContext: runtimeValidatedContext,
      querySymbol,
      resolved: true,
      status: "resolved",
      resolvedSymbol,
      ...(memberCache && declaringClass && declaringClass !== owner ? { declaredBy: declaringClass } : {}),
      candidates: resolvedSymbol
        ? [{
            ...resolvedSymbol,
            matchKind: "exact",
            confidence: 1
          }]
        : [],
      candidateCount: resolvedSymbol ? 1 : 0,
      warnings
    }
  });

  const buildUnresolved = (status: CheckSymbolExistsOutput["status"]): UnobfuscatedRuntimeCheck => ({
    verified: true,
    result: {
      ...fallbackBase,
      mappingContext: runtimeValidatedContext,
      querySymbol,
      resolved: false,
      status,
      resolvedSymbol: undefined,
      candidates: [],
      candidateCount: 0,
      warnings
    }
  });

  if (input.kind === "class") {
    return buildResolved({
      kind: "class",
      name,
      symbol: name
    });
  }

  if (input.kind === "field") {
    const matches = signature.fields.filter((field) => field.name === name);
    const nearest = matches[0]?.ownerFqn;
    const matched = matches.filter((field) => field.ownerFqn === nearest);
    if (matched.length !== 1) {
      return buildUnresolved(matched.length > 1 ? "ambiguous" : "not_found");
    }
    return buildResolved({ kind: "field", owner, name, symbol: `${owner}.${name}` }, nearest);
  }

  // The runtime check accepts any overload in name-only mode. In exact mode
  // the nearest declaration with the requested descriptor wins over overrides.
  const methods = name === "<init>" ? signature.constructors : signature.methods;
  const descriptor = input.descriptor?.trim();
  const matched = methods.find((method) =>
    method.name === name && (input.signatureMode !== "exact" || method.jvmDescriptor === descriptor)
  );
  if (!matched) return buildUnresolved("not_found");
  return buildResolved({
    kind: "method",
    owner,
    name,
    descriptor: matched.jvmDescriptor,
    symbol: `${owner}.${name}${matched.jvmDescriptor ?? ""}`
  }, matched.ownerFqn);
}
