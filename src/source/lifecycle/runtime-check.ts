import { ERROR_CODES, isAppError } from "../../errors.js";
import { ambiguousClasses, NESTED_CLASS_HINT } from "../../mapping/lookup.js";
import { createClassSymbolRecord } from "../../mapping/parsers/symbol-records.js";
import type { GetSignatureOutput } from "../../minecraft-explorer-service.js";
import { binaryClassEntries } from "../nested-jars.js";
import { readSymbolHierarchy, type SymbolHierarchyCache } from "./inherited-symbol.js";
import type { SymbolResolutionOutput as MappingSymbolResolutionOutput } from "../../mapping-service.js";
import type {
  CheckSymbolExistsInput,
  CheckSymbolExistsOutput,
  SourceService
} from "../../source-service.js";

/** An absent or ambiguous class is a verified answer. A failed read is not. */
interface UnobfuscatedRuntimeCheck {
  verified: boolean;
  result: CheckSymbolExistsOutput;
}

export async function checkSymbolExistsInUnobfuscatedRuntime(
  svc: SourceService,
  input: CheckSymbolExistsInput,
  fallbackBase: CheckSymbolExistsOutput,
  hierarchy?: SymbolHierarchyCache
): Promise<CheckSymbolExistsOutput | undefined> {
  return (await runUnobfuscatedRuntimeCheck(svc, input, fallbackBase, hierarchy))?.result;
}

function runtimeClassNames(entries: Set<string>, name: string): string[] {
  const file = `${name}.class`;
  if (entries.has(file)) return [name];
  const matches: string[] = [];
  for (const entry of entries) {
    if (entry.endsWith(`/${file}`) && !entry.startsWith("META-INF/")) {
      matches.push(entry.slice(0, -".class".length).replaceAll("/", "."));
    }
  }
  return matches;
}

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

  let targetClass = input.kind === "class" ? name : owner;
  if (!targetClass) {
    return { verified: false, result: fallbackBase };
  }

  const missingClass = (warning: string): UnobfuscatedRuntimeCheck => ({
    verified: true,
    result: {
      ...fallbackBase,
      querySymbol,
      resolved: false,
      status: "not_found",
      resolvedSymbol: undefined,
      candidates: [],
      candidateCount: 0,
      warnings: [...fallbackBase.warnings, warning]
    }
  });

  const memberCache = input.kind === "class" || name === "<init>" || name === "<clinit>" ? undefined : hierarchy;
  const auto = input.kind === "class" ? input.nameMode !== "fqcn" : input.nameMode === "auto";
  const short = auto && !/[./]/.test(targetClass);
  const jar = short || !memberCache
    ? await svc.versionService.resolveVersionJar(version).catch(() => undefined)
    : undefined;
  if (short) {
    const entries = jar && await binaryClassEntries(jar.jarPath);
    if (!entries) {
      return {
        verified: false,
        result: {
          ...fallbackBase,
          querySymbol,
          status: "mapping_unavailable",
          warnings: [
            ...fallbackBase.warnings,
            `The class list of the Minecraft ${version} runtime JAR could not be read.`
          ]
        }
      };
    }
    const matches = runtimeClassNames(entries, targetClass);
    if (!matches.length) {
      return missingClass(`No top-level class in the Minecraft ${version} runtime JAR has the simple name "${targetClass}". ${NESTED_CLASS_HINT}`);
    }
    if (matches.length > 1) {
      return {
        verified: true,
        result: {
          ...fallbackBase, querySymbol,
          ...ambiguousClasses(querySymbol, matches.map(createClassSymbolRecord), fallbackBase.warnings, input.maxCandidates)
        }
      };
    }
    targetClass = matches[0]!;
  }
  let signature: GetSignatureOutput;
  try {
    if (memberCache) {
      signature = await readSymbolHierarchy(svc, memberCache, version, targetClass, jar?.jarPath, false);
    } else {
      if (!jar) return undefined;
      // Workspace and mapping lookups include methods only.
      signature = await svc.explorerService.getSignature({
        fqn: targetClass,
        jarPath: jar.jarPath,
        access: "all",
        includeInherited: input.kind === "method" && !hierarchy
      });
    }
  } catch (error) {
    // Only a class entry the jar does not list is an answer. A listed entry that could not
    // be read or parsed, and any other failure, mean the lookup never completed.
    if (isAppError(error) && error.code === ERROR_CODES.CLASS_NOT_FOUND && error.details?.classEntry === "absent") {
      return missingClass(`Class "${targetClass}" was not found in the Minecraft ${version} runtime jar; it does not exist (or is not in this jar).`);
    }
    return {
      verified: false,
      result: {
        ...fallbackBase,
        querySymbol,
        warnings: [
          ...fallbackBase.warnings,
          memberCache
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
      ...(memberCache && declaringClass && declaringClass !== targetClass ? { declaredBy: declaringClass } : {}),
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
      name: targetClass,
      symbol: targetClass
    });
  }

  if (input.kind === "field") {
    const matches = signature.fields.filter((field) => field.name === name);
    const nearest = matches[0]?.ownerFqn;
    const matched = matches.filter((field) => field.ownerFqn === nearest);
    if (matched.length !== 1) {
      return buildUnresolved(matched.length > 1 ? "ambiguous" : "not_found");
    }
    return buildResolved({ kind: "field", owner: targetClass, name, symbol: `${targetClass}.${name}` }, nearest);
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
    owner: targetClass,
    name,
    descriptor: matched.jvmDescriptor,
    symbol: `${targetClass}.${name}${matched.jvmDescriptor ?? ""}`
  }, matched.ownerFqn);
}
