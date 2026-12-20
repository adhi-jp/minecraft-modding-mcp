import type {
  DirectionIndex,
  LookupTargets,
  MappingSymbolRecord
} from "../internal-types.js";

export function createDirectionIndex(): DirectionIndex {
  return {
    exact: new Map<string, LookupTargets>(),
    normalized: new Map<string, LookupTargets>(),
    simple: new Map<string, LookupTargets>(),
    records: new Map<string, MappingSymbolRecord>()
  };
}

function mergeLookupTargets(map: Map<string, LookupTargets>, key: string, targets: LookupTargets): void {
  const normalizedKey = key.trim();
  if (!normalizedKey) {
    return;
  }

  const existing = map.get(normalizedKey);
  if (targets instanceof Set) {
    // Merging a second file must not give the destination a mutable set
    // owned by the source. The single-target tuples can be shared.
    const merged = existing instanceof Set ? existing : new Set(existing);
    for (const value of targets) merged.add(value);
    map.set(normalizedKey, merged);
  } else if (!existing) {
    map.set(normalizedKey, targets);
  } else if (existing instanceof Set) {
    existing.add(targets[0]);
  } else if (existing[0] !== targets[0]) {
    map.set(normalizedKey, new Set([existing[0], targets[0]]));
  }
}

export function normalizedVariants(symbol: string): string[] {
  const variants = [symbol];
  let dotted: string | undefined;
  if (symbol.includes("/")) {
    dotted = symbol.replace(/\//g, ".");
    if (dotted !== symbol) {
      variants.push(dotted);
    }
  }

  if (symbol.includes(".")) {
    const slashed = symbol.replace(/\./g, "/");
    if (slashed !== symbol && slashed !== dotted) {
      variants.push(slashed);
    }
  }

  return variants;
}

export function simpleName(symbol: string): string | undefined {
  const trimmed = symbol.trim();
  if (!trimmed) {
    return undefined;
  }
  const withoutDescriptor = trimmed.includes("(") ? trimmed.slice(0, trimmed.indexOf("(")) : trimmed;
  const base = withoutDescriptor.split(/[./]/).at(-1)?.trim();
  return base || undefined;
}

export function normalizeMappedSymbolOutput(symbol: string): string {
  return symbol.replace(/\//g, ".");
}

export function stripLineInfo(input: string): string {
  let value = input.trim();
  while (/^\d+:\d+:/.test(value)) {
    value = value.replace(/^\d+:\d+:/, "");
  }
  return value.replace(/:\d+:\d+$/, "").trim();
}

export function parseFieldName(value: string): string | undefined {
  const match = /^(.+?)\s+([^\s]+)$/.exec(value);
  if (!match) {
    return undefined;
  }
  return match[2]?.trim() || undefined;
}

export function buildSymbolKey(record: MappingSymbolRecord): string {
  return `${record.kind}|${record.owner ?? ""}|${record.name}|${record.descriptor ?? ""}`;
}

function classNameParts(classFqn: string): { owner?: string; name: string } {
  const separatorIndex = classFqn.lastIndexOf(".");
  if (separatorIndex <= 0 || separatorIndex >= classFqn.length - 1) {
    return {
      owner: undefined,
      name: classFqn
    };
  }
  return {
    owner: classFqn.slice(0, separatorIndex),
    name: classFqn.slice(separatorIndex + 1)
  };
}

export function createClassSymbolRecord(className: string): MappingSymbolRecord {
  const symbol = normalizeMappedSymbolOutput(className.trim());
  const parts = classNameParts(symbol);
  return {
    kind: "class",
    symbol,
    owner: parts.owner,
    name: parts.name
  };
}

export function createFieldSymbolRecord(owner: string, fieldName: string): MappingSymbolRecord {
  const normalizedOwner = normalizeMappedSymbolOutput(owner.trim());
  const normalizedName = fieldName.trim();
  return {
    kind: "field",
    symbol: `${normalizedOwner}.${normalizedName}`,
    owner: normalizedOwner,
    name: normalizedName
  };
}

export function createMethodSymbolRecord(
  owner: string,
  methodName: string,
  descriptor: string | undefined
): MappingSymbolRecord {
  const normalizedOwner = normalizeMappedSymbolOutput(owner.trim());
  const normalizedName = methodName.trim();
  const normalizedDescriptor = descriptor?.trim() || undefined;
  return {
    kind: "method",
    symbol: `${normalizedOwner}.${normalizedName}${normalizedDescriptor ?? ""}`,
    owner: normalizedOwner,
    name: normalizedName,
    descriptor: normalizedDescriptor
  };
}

export function exactLookupKeys(record: MappingSymbolRecord): string[] {
  const keys = new Set<string>([record.symbol]);
  if (record.kind === "method" && record.owner && record.descriptor) {
    keys.add(`${record.owner}.${record.name}`);
  }
  return [...keys];
}

export function simpleLookupKeys(record: MappingSymbolRecord): string[] {
  if (record.kind === "class") {
    return [record.name];
  }
  if (record.kind === "field") {
    return [record.name];
  }
  if (record.descriptor) {
    return [record.name, `${record.name}${record.descriptor}`];
  }
  return [record.name];
}

function registerRecord(index: DirectionIndex, record: MappingSymbolRecord): string {
  const key = buildSymbolKey(record);
  if (!index.records.has(key)) {
    index.records.set(key, record);
  }
  return key;
}

export function addLookupEntries(index: DirectionIndex, fromRecord: MappingSymbolRecord, toRecord: MappingSymbolRecord): void {
  if (!fromRecord.symbol || !toRecord.symbol) {
    return;
  }

  // All spellings can use the same tuple. A collision replaces only
  // the affected key, leaving the other spellings unambiguous.
  const targets = [registerRecord(index, toRecord)] as const;
  for (const key of exactLookupKeys(fromRecord)) {
    mergeLookupTargets(index.exact, key, targets);
    for (const variant of normalizedVariants(key)) {
      if (variant !== key) {
        mergeLookupTargets(index.normalized, variant, targets);
      }
    }
  }

  for (const key of simpleLookupKeys(fromRecord)) {
    mergeLookupTargets(index.simple, key, targets);
  }
}

export function mergeDirectionIndexes(target: DirectionIndex, source: DirectionIndex): void {
  const mergeMap = (targetMap: Map<string, LookupTargets>, sourceMap: Map<string, LookupTargets>): void => {
    for (const [key, values] of sourceMap.entries()) {
      mergeLookupTargets(targetMap, key, values);
    }
  };

  mergeMap(target.exact, source.exact);
  mergeMap(target.normalized, source.normalized);
  mergeMap(target.simple, source.simple);
  for (const [key, value] of source.records.entries()) {
    if (!target.records.has(key)) {
      target.records.set(key, value);
    }
  }
}
