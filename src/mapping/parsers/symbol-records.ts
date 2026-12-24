import type {
  DirectionIndex,
  LookupTargets,
  MappingSymbolRecord
} from "../internal-types.js";

export function createDirectionIndex(): DirectionIndex {
  return {
    exact: new Map<string, LookupTargets>(),
    records: new Map<string, MappingSymbolRecord>()
  };
}

function addTarget(map: Map<string, LookupTargets>, key: string, target: readonly [string]): void {
  const existing = map.get(key);
  if (!existing) {
    // Keys share this tuple. A second target replaces it for the affected key only.
    map.set(key, target);
  } else if (existing instanceof Set) {
    existing.add(target[0]);
  } else if (existing[0] !== target[0]) {
    map.set(key, new Set([existing[0], target[0]]));
  }
}

function addTargets(map: Map<string, LookupTargets>, key: string, targets: LookupTargets): void {
  if (targets instanceof Set) {
    for (const target of targets) addTarget(map, key, [target]);
  } else {
    addTarget(map, key, targets);
  }
}

export function getSimpleLookup(index: DirectionIndex): Map<string, LookupTargets> {
  if (index.simple) return index.simple;
  const simple = new Map<string, LookupTargets>();
  for (const [key, targets] of index.exact) {
    // Every overload is also filed under its owner and name.
    if (!key.includes("(")) addTargets(simple, key.slice(key.lastIndexOf(".") + 1), targets);
  }
  index.simple = simple;
  return simple;
}

export function normalizeLookupKey(symbol: string): string {
  const start = symbol.indexOf("(");
  if (start < 0) return normalizeMappedSymbolOutput(symbol);
  return normalizeMappedSymbolOutput(symbol.slice(0, start)) + symbol.slice(start).replaceAll(".", "/");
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

  const target = [registerRecord(index, toRecord)] as const;
  const key = fromRecord.symbol.trim();
  if (!key) return;
  index.simple = undefined;
  addTarget(index.exact, key, target);
  if (fromRecord.kind === "method" && fromRecord.descriptor) {
    addTarget(index.exact, `${fromRecord.owner}.${fromRecord.name}`, target);
  }
}

export function mergeDirectionIndexes(target: DirectionIndex, source: DirectionIndex): void {
  target.simple = undefined;
  for (const [key, targets] of source.exact) addTargets(target.exact, key, targets);
  for (const [key, value] of source.records.entries()) {
    if (!target.records.has(key)) {
      target.records.set(key, value);
    }
  }
}
