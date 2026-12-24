import type { SourceMapping } from "../types.js";
import type { DirectionIndex, LoadedGraph, MappingSymbolRecord } from "./internal-types.js";
import { pairKey } from "./parsers/normalize.js";
import {
  addLookupEntries,
  createClassSymbolRecord,
  createFieldSymbolRecord,
  createMethodSymbolRecord
} from "./parsers/symbol-records.js";

function targets(index: DirectionIndex | undefined, symbol: string, kind: MappingSymbolRecord["kind"]) {
  const matches: MappingSymbolRecord[] = [];
  if (index) {
    for (const key of index.exact.get(symbol) ?? []) {
      const record = index.records.get(key);
      if (record?.kind === kind) matches.push(record);
    }
  }
  return matches;
}

function className(index: DirectionIndex, symbol: string): string | undefined {
  const rows = targets(index, symbol, "class");
  return rows.length === 1 ? rows[0]!.symbol : undefined;
}

function yarnClass(index: DirectionIndex, intermediary: string): string | undefined {
  for (let end = intermediary.lastIndexOf("$"); end > 0; end = intermediary.lastIndexOf("$", end - 1)) {
    const outer = intermediary.slice(0, end);
    if (!index.exact.has(outer)) continue;
    const name = className(index, outer);
    return name && name + intermediary.slice(end);
  }
  return intermediary;
}

function project(descriptor: string, index: DirectionIndex): string {
  return descriptor.replace(/L([^;]+);/g, (type, name: string) => {
    const mapped = className(index, name.replaceAll("/", "."));
    return mapped ? "L" + mapped.replaceAll(".", "/") + ";" : type;
  });
}

function hasMember(index: DirectionIndex, owner: string, member: MappingSymbolRecord, intermediary: DirectionIndex) {
  const rows = targets(index, owner + "." + member.name, member.kind);
  if (!rows.length) return false;
  const descriptor = member.descriptor;
  if (!descriptor || rows.some(row => !row.descriptor || row.descriptor === descriptor)) return true;
  // A separate Yarn file writes the same overload with intermediary class names.
  const projected = project(descriptor, intermediary);
  return rows.some(row => row.descriptor === projected);
}

/** Yarn omits whole classes and individual members that keep their intermediary names. */
export function completeUnnamedYarn(graph: LoadedGraph): void {
  for (const pair of graph.pairs.values()) {
    if (pair.index.incomplete) return;
  }
  const intermediary = graph.pairs.get("obfuscated->intermediary")?.index;
  const official = graph.pairs.get("intermediary->obfuscated")?.index;
  const yarn = graph.pairs.get("intermediary->yarn")?.index;
  const reverse = graph.pairs.get("yarn->intermediary")?.index;
  if (!intermediary || !official || !yarn || !reverse) return;

  const direct = graph.pairs.get("obfuscated->yarn")?.index;
  const back = graph.pairs.get("yarn->obfuscated")?.index;
  const client = graph.pairs.get("mojang->obfuscated")?.index;
  for (const record of intermediary.records.values()) {
    if (record.kind !== "class" || yarn.exact.has(record.symbol)) continue;
    const symbol = yarnClass(yarn, record.symbol);
    if (!symbol || reverse.exact.has(symbol)) continue;
    const runtime = targets(official, record.symbol, "class");
    if (runtime.some(row => direct?.exact.has(row.symbol))) continue;
    const named = createClassSymbolRecord(symbol);
    addLookupEntries(yarn, record, named);
    addLookupEntries(reverse, named, record);
    if (direct && back) {
      for (const row of runtime) {
        addLookupEntries(direct, row, named);
        addLookupEntries(back, named, row);
      }
    }
  }

  // Yarn can name an override while intermediary lists only the declaration.
  const renamed = { field: new Set<string>(), method: new Set<string>() };
  for (const row of reverse.records.values()) {
    if (row.kind !== "class" && targets(yarn, row.symbol, row.kind).some(named => named.name !== row.name)) {
      renamed[row.kind].add(row.name);
    }
  }

  // Keep only references to the intermediary rows. Indexing every spelling
  // again in both directions would duplicate the largest part of this gap.
  const members = new Map<string, MappingSymbolRecord[]>();
  for (const [key, record] of intermediary.records) {
    if (record.kind === "class" || !record.owner || renamed[record.kind].has(record.name)) continue;
    // Rows inferred from the client mappings are not evidence from Tiny.
    if (client?.records.get(key) === record) continue;
    if (hasMember(yarn, record.owner, record, intermediary)) continue;
    const owner = className(yarn, record.owner);
    if (!owner || hasMember(reverse, owner, record, intermediary)) continue;
    const bucket = members.get(owner);
    if (bucket) bucket.push(record);
    else members.set(owner, [record]);
  }
  graph.unnamedYarnMembers = members;
}

export function yarnMember(graph: LoadedGraph, owner: string, record: MappingSymbolRecord): MappingSymbolRecord {
  if (record.kind === "field") return createFieldSymbolRecord(owner, record.name);
  let descriptor = record.descriptor;
  if (descriptor) {
    descriptor = project(descriptor, graph.pairs.get("obfuscated->intermediary")!.index);
    descriptor = project(descriptor, graph.pairs.get("intermediary->yarn")!.index);
  }
  return createMethodSymbolRecord(owner, record.name, descriptor);
}

export function isUnnamedYarnMember(graph: LoadedGraph, candidate: MappingSymbolRecord): boolean {
  const owner = candidate.owner;
  if (!owner) return false;
  return graph.unnamedYarnMembers?.get(owner)?.some(record =>
    record.kind === candidate.kind && record.name === candidate.name &&
    yarnMember(graph, owner, record).descriptor === candidate.descriptor
  ) ?? false;
}

export function unnamedMemberTargets(
  graph: LoadedGraph, from: SourceMapping, to: SourceMapping, query: MappingSymbolRecord
): MappingSymbolRecord[] {
  const members = graph.unnamedYarnMembers;
  if (!members?.size || !query.owner || query.kind === "class" || (from !== "yarn" && to !== "yarn")) return [];
  const owner = from === "yarn" ? query.owner : className(graph.pairs.get(pairKey(from, to))!.index, query.owner);
  const rows = owner && members.get(owner);
  if (!rows) return [];

  const other = from === "yarn" ? to : from;
  const matches: MappingSymbolRecord[] = [];
  for (const record of rows) {
    if (record.kind !== query.kind) continue;
    // A three-column Tiny file also has a direct official <-> Yarn edge.
    const others = other === "intermediary" ? [record] :
      targets(graph.pairs.get(pairKey("intermediary", other))?.index, record.symbol, record.kind);
    for (const mapped of others) {
      const source = from === "yarn" ? record : mapped;
      if (source.name !== query.name || (from !== "yarn" && source.owner !== query.owner)) continue;
      matches.push(from === "yarn" ? mapped : yarnMember(graph, owner, record));
    }
  }
  return matches;
}
