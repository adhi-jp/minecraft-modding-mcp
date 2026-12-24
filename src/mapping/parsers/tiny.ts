/**
 * Tiny v2 mapping format parser. Pure; extracted from
 * `src/mapping-service.ts`.
 */

import type { SourceMapping } from "../../types.js";
import type {
  DirectionIndex,
  MappingSymbolRecord,
  PairKey
} from "../internal-types.js";
import {
  addLookupEntries,
  createClassSymbolRecord,
  createFieldSymbolRecord,
  createMethodSymbolRecord
} from "./symbol-records.js";
import { ensurePairIndex } from "./normalize.js";

function normalizeTinyNamespace(namespace: string): SourceMapping | undefined {
  if (namespace === "obfuscated" || namespace === "official") {
    return "obfuscated";
  }
  if (namespace === "mojang" || namespace === "intermediary" || namespace === "yarn") {
    return namespace;
  }
  if (namespace === "named") {
    return "yarn";
  }
  return undefined;
}

/**
 * Namespace layout of a tiny v2 file, derivable from the header line alone.
 *
 * `descriptorNamespace` identifies the FIRST namespace column, normalized when this
 * server recognizes it (so `official` and `obfuscated` compare equal) and otherwise
 * the raw lower-cased token. Tiny v2 stores every field/method descriptor in that
 * namespace's coordinates and never repeats it per namespace, so two files whose
 * first column differs describe the same members with mutually incompatible
 * descriptors. Callers that merge several files into one index must compare this
 * value — see `src/mapping/loaders/tiny-loom-selection.ts`.
 */
export type TinyHeader = {
  descriptorNamespace: SourceMapping | string;
  namedColumn?: number;
  /** Recognized namespaces paired with their data-column offset, in file order. */
  columns: Array<{ mapping: SourceMapping; columnIndex: number }>;
  /** Distinct recognized namespaces, in file order. */
  namespaces: SourceMapping[];
};

/**
 * Parse only the header line of a tiny v2 file. Returns `undefined` when the line
 * is not a tiny v2 header or declares fewer than two namespaces this server knows,
 * which is exactly when {@link parseTinyMappingsInto} would contribute nothing.
 * A Loom caller can drop a Mojang `named` column after sampling class rows.
 */
export function parseTinyHeader(headerLine: string, omitNamed = false): TinyHeader | undefined {
  const header = headerLine.split("\t");
  if (header.length < 5 || header[0] !== "tiny" || header[1] !== "2") {
    return undefined;
  }

  const tokens = header.slice(3).map(token => token.trim().toLowerCase());
  const columns = tokens
    .map((namespace, index) => ({
      mapping: omitNamed && namespace === "named" ? undefined : normalizeTinyNamespace(namespace),
      columnIndex: index + 1
    }))
    .filter(
      (entry): entry is { mapping: SourceMapping; columnIndex: number } => entry.mapping != null
    );
  if (columns.length < 2) {
    return undefined;
  }

  const namespaces: SourceMapping[] = [];
  for (const column of columns) {
    if (!namespaces.includes(column.mapping)) {
      namespaces.push(column.mapping);
    }
  }

  const rawDescriptorNamespace = tokens[0]!;
  return {
    descriptorNamespace: omitNamed && rawDescriptorNamespace === "named"
      ? "mojang"
      : normalizeTinyNamespace(rawDescriptorNamespace) ?? rawDescriptorNamespace,
    namedColumn: tokens.indexOf("named") + 1 || undefined,
    columns,
    namespaces
  };
}

export function addPairRecords(
  target: Map<PairKey, DirectionIndex>,
  records: Map<SourceMapping, MappingSymbolRecord>
): void {
  for (const [sourceMapping, sourceRecord] of records.entries()) {
    for (const [targetMapping, targetRecord] of records.entries()) {
      if (sourceMapping === targetMapping) {
        continue;
      }
      addLookupEntries(ensurePairIndex(target, sourceMapping, targetMapping), sourceRecord, targetRecord);
    }
  }
}

/** Total number of index slots held by a pair map; the unit the parse budget counts. */
export function countIndexEntries(pairs: Map<PairKey, DirectionIndex>): number {
  let total = 0;
  for (const index of pairs.values()) {
    total += index.exact.size + index.normalized.size + index.simple.size + index.records.size;
  }
  return total;
}

export type TinyRowSet = {
  namespaces: SourceMapping[];
  keys: Set<string>;
};

/**
 * Tiny columns cannot contain a literal tab or newline. Each key has a
 * kind/descriptor line and one line per namespace, with owner and name
 * separated by a tab. Joining copies the data out of input string slices.
 */
function repeatedRow(
  seen: TinyRowSet[],
  values: Map<SourceMapping, string>,
  kind: "c" | "f" | "m",
  descriptor?: string
): boolean {
  if (values.size < 2) return false;

  let rows = seen.find(
    ({ namespaces }) => namespaces.length === values.size && namespaces.every((ns) => values.has(ns))
  );
  if (!rows) {
    // Build a projection only when a row actually uses this subset, in its
    // first observed column order. Each key comes from one complete row.
    const namespaces = [...values.keys()];
    rows = { namespaces, keys: new Set() };
    for (const previous of seen) {
      const positions = namespaces.map((ns) => previous.namespaces.indexOf(ns));
      if (positions.includes(-1)) continue;
      for (const key of previous.keys) {
        const parts = key.split("\n");
        rows.keys.add([parts[0], ...positions.map((i) => parts[i + 1])].join("\n"));
      }
    }
    seen.push(rows);
  }

  const prefix = `${kind}\t${descriptor ?? ""}`;
  const keyFor = ({ namespaces }: TinyRowSet) =>
    [prefix, ...namespaces.map((ns) => values.get(ns))].join("\n");
  const key = keyFor(rows);
  if (rows.keys.has(key)) return true;
  rows.keys.add(key);
  for (const subset of seen) {
    if (subset.namespaces.length < values.size && subset.namespaces.every((ns) => values.has(ns))) {
      subset.keys.add(keyFor(subset));
    }
  }
  return false;
}

type TinyParseOptions = {
  /** A layered Loom column that repeats Mojang names cannot supply Yarn. */
  omitNamed?: boolean;
  /**
   * Stop parsing once the target holds this many index slots (see
   * {@link countIndexEntries}). Guards a single unbounded accumulator against
   * caches large enough to exhaust the V8 heap. Omit for no bound.
   */
  maxIndexEntries?: number;
  /** Shared only by files being merged into the same Loom index. */
  seenRows?: TinyRowSet[];
};

type TinyParseResult = {
  /** False when the header was not usable, so nothing was added. */
  parsed: boolean;
  /** True when `maxIndexEntries` stopped the parse before the last line. */
  truncated: boolean;
  /** Index slots held by the target after this parse. */
  indexEntries: number;
};

/** How often the running index size is re-measured while parsing. */
const BUDGET_CHECK_INTERVAL = 512;

/**
 * Parse `text` directly into `target`.
 *
 * Writing into the caller's accumulator rather than into a private map and
 * merging afterwards is what keeps multi-file loads inside the heap: a
 * parse-then-merge loop holds the whole per-file index AND the accumulated index
 * at the same time, roughly doubling peak usage on the largest file. Merging is
 * not lost — `ensurePairIndex` + `addLookupEntries` union into whatever is
 * already present, which is precisely what `mergeDirectionIndexes` did.
 */
export function parseTinyMappingsInto(
  target: Map<PairKey, DirectionIndex>,
  text: string,
  options?: TinyParseOptions
): TinyParseResult {
  const budget = options?.maxIndexEntries;
  const lines = text.split(/\r?\n/);
  let headerIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.trim().length > 0) {
      headerIndex = index;
      break;
    }
  }
  if (headerIndex < 0) {
    return { parsed: false, truncated: false, indexEntries: countIndexEntries(target) };
  }

  const header = parseTinyHeader(lines[headerIndex]!, options?.omitNamed);
  if (!header) {
    return { parsed: false, truncated: false, indexEntries: countIndexEntries(target) };
  }

  let entries = countIndexEntries(target);
  if (budget != null && entries >= budget) {
    return { parsed: true, truncated: true, indexEntries: entries };
  }

  const currentClassNames = new Map<SourceMapping, string>();
  const seenRows = options?.seenRows;
  const row = seenRows ? new Map<SourceMapping, string>() : undefined;
  let sinceBudgetCheck = 0;

  for (let lineIndex = headerIndex + 1; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    if (line.trim().length === 0) {
      continue;
    }

    if (budget != null) {
      sinceBudgetCheck += 1;
      if (sinceBudgetCheck >= BUDGET_CHECK_INTERVAL) {
        sinceBudgetCheck = 0;
        entries = countIndexEntries(target);
        if (entries >= budget) {
          return { parsed: true, truncated: true, indexEntries: entries };
        }
      }
    }

    const columns = line.split("\t");
    if (columns[0] === "c") {
      row?.clear();
      const classRecords = new Map<SourceMapping, MappingSymbolRecord>();
      for (const namespace of header.columns) {
        const value = columns[namespace.columnIndex]?.trim() ?? "";
        if (!value) {
          // A class row that omits this namespace ends the previous class's name
          // for it. Leaving the stale entry made the following field/method rows
          // register under the PREVIOUS class as owner, at confidence 1.
          currentClassNames.delete(namespace.mapping);
          continue;
        }
        currentClassNames.set(namespace.mapping, value);
        row?.set(namespace.mapping, value);
        classRecords.set(namespace.mapping, createClassSymbolRecord(value));
      }
      if (seenRows && repeatedRow(seenRows, row!, "c")) continue;
      addPairRecords(target, classRecords);
      continue;
    }

    const kind = columns[1];
    if (columns[0] === "" && (kind === "f" || kind === "m")) {
      const descriptor = kind === "m" ? columns[2]?.trim() || undefined : undefined;
      row?.clear();
      const memberRecords = new Map<SourceMapping, MappingSymbolRecord>();
      for (const namespace of header.columns) {
        const owner = currentClassNames.get(namespace.mapping);
        const value = columns[namespace.columnIndex + 2]?.trim() ?? "";
        if (!owner || !value) {
          continue;
        }
        row?.set(namespace.mapping, `${owner}\t${value}`);
        memberRecords.set(
          namespace.mapping,
          kind === "f" ? createFieldSymbolRecord(owner, value) : createMethodSymbolRecord(owner, value, descriptor)
        );
      }
      if (seenRows && repeatedRow(seenRows, row!, kind, descriptor)) continue;
      addPairRecords(target, memberRecords);
    }
  }

  return { parsed: true, truncated: false, indexEntries: countIndexEntries(target) };
}

export function parseTinyMappings(text: string): Map<PairKey, DirectionIndex> {
  const result = new Map<PairKey, DirectionIndex>();
  parseTinyMappingsInto(result, text);
  return result;
}
