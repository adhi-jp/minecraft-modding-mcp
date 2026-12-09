import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { mapWithConcurrencyLimit } from "./concurrency.js";
import { createError, ERROR_CODES } from "./errors.js";
import { log } from "./logger.js";
import { ModDecompileService } from "./mod-decompile-service.js";
import { validateAndNormalizeJarPath } from "./path-resolver.js";
import { analyzeModJar } from "./mod-analyzer.js";
import { extractLineContext, sourcePathToFqcn } from "./source/shared-utils.js";
import { iterateJavaEntriesAsUtf8 } from "./source-jar-reader.js";

type SearchModSourceSearchType = "class" | "method" | "field" | "content" | "all";

export type SearchModSourceInput = {
  jarPath: string;
  query: string;
  searchType?: SearchModSourceSearchType;
  limit?: number;
};

type SearchModSourceHit = {
  type: "class" | "method" | "field" | "content";
  name: string;
  file: string;
  line?: number;
  context?: string;
};

export type SearchModSourceOutput = {
  query: string;
  searchType: SearchModSourceSearchType;
  hits: SearchModSourceHit[];
  totalHits: number;
  truncated: boolean;
  warnings: string[];
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_QUERY_LENGTH = 200;
const DECOMPILED_JAVA_READ_CONCURRENCY = 8;

const METHOD_PATTERN = /^\s*(public|private|protected)\s+.*\(/;
// A field declaration: a line that starts with an access modifier, then any
// number of the other modifiers, a qualified type with an optional generic
// argument list (spaces and commas allowed, no `(`, `)`, `;` or `=`) and `[]`
// pairs, then the name and `;` or `=`. Every quantified group is a fixed keyword
// or a single character class followed by a distinct delimiter, so no input
// backtracks catastrophically.
const FIELD_PATTERN =
  /^\s*(?:public|protected|private)\s+(?:(?:static|final|volatile|transient)\s+)*[\w.$]+(?:<[^();=]*>)?(?:\[\])*\s+\w+\s*[;=]/;

function buildRegex(query: string): RegExp {
  try {
    return new RegExp(query, "gi");
  } catch {
    // If the query is not valid regex, escape it and use as literal
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(escaped, "gi");
  }
}

function classifyLine(line: string): "method" | "field" | "content" {
  if (FIELD_PATTERN.test(line)) return "field";
  if (METHOD_PATTERN.test(line)) return "method";
  return "content";
}

/**
 * Scans `lines` for regex matches and builds line hits, stopping once
 * `maxHits` hits are collected. `stoppedEarly` is true when the scan stopped
 * with lines still left to inspect.
 */
function collectLineHits(
  lines: string[],
  className: string,
  filePath: string,
  searchType: SearchModSourceSearchType,
  regex: RegExp,
  maxHits: number
): { hits: SearchModSourceHit[]; stoppedEarly: boolean } {
  const hits: SearchModSourceHit[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (hits.length >= maxHits) {
      return { hits, stoppedEarly: true };
    }
    regex.lastIndex = 0;
    if (!regex.test(lines[i])) {
      continue;
    }

    const lineType = classifyLine(lines[i]);
    if (searchType !== "all" && searchType !== lineType) {
      continue;
    }

    hits.push({
      type: lineType,
      name: lineType === "content" ? className : extractSymbolName(lines[i], lineType),
      file: filePath,
      line: i + 1,
      context: extractLineContext(lines, i)
    });
  }
  return { hits, stoppedEarly: false };
}

function cloneRegex(regex: RegExp): RegExp {
  return new RegExp(regex.source, regex.flags);
}

type DecompiledFileSearchResult = {
  hits: SearchModSourceHit[];
};

export class ModSearchService {
  private readonly modDecompileService: ModDecompileService;

  constructor(modDecompileService: ModDecompileService) {
    this.modDecompileService = modDecompileService;
  }

  async searchModSource(input: SearchModSourceInput): Promise<SearchModSourceOutput> {
    const jarPath = validateAndNormalizeJarPath(input.jarPath);
    const query = input.query.trim();
    const searchType = input.searchType ?? "all";
    const requestedLimit = Math.max(1, Math.trunc(input.limit ?? DEFAULT_LIMIT));
    const limit = Math.min(requestedLimit, MAX_LIMIT);

    if (!query) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "query must be non-empty."
      });
    }
    if (query.length > MAX_QUERY_LENGTH) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: `query exceeds max length of ${MAX_QUERY_LENGTH} characters.`,
        details: { queryLength: query.length, maxLength: MAX_QUERY_LENGTH }
      });
    }

    const regex = buildRegex(query);

    const warnings: string[] = [];
    if (requestedLimit > MAX_LIMIT) {
      warnings.push(`limit was clamped to ${MAX_LIMIT} from ${requestedLimit}.`);
    }
    const startedAt = Date.now();

    const jarAnalysis = await analyzeModJar(jarPath);
    if (jarAnalysis.jarKind === "source") {
      warnings.push("Detected source jar; searching Java entries directly without decompilation.");
      const directResult = await this.searchSourceJarEntriesDirect({
        jarPath,
        query,
        searchType,
        limit,
        regex
      });
      log("info", "mod-search.done", {
        jarPath,
        query,
        searchType,
        hitCount: directResult.hits.length,
        durationMs: Date.now() - startedAt
      });
      return {
        query,
        searchType,
        hits: directResult.hits,
        totalHits: directResult.totalHits,
        truncated: directResult.truncated,
        warnings
      };
    }

    const decompileResult = await this.modDecompileService.decompileModJar({ jarPath });
    const outputDir = decompileResult.outputDir;
    warnings.push(...decompileResult.warnings);
    const classNames = decompileResult.files ?? [];

    const hits: SearchModSourceHit[] = [];
    let totalHits = 0;
    let reachedLimit = false;

    for (
      let batchStartIndex = 0;
      batchStartIndex < classNames.length;
      batchStartIndex += DECOMPILED_JAVA_READ_CONCURRENCY
    ) {
      if (hits.length >= limit) {
        reachedLimit = true;
        break;
      }

      const batchClassNames = classNames.slice(
        batchStartIndex,
        batchStartIndex + DECOMPILED_JAVA_READ_CONCURRENCY
      );
      const batchHitLimit = Math.max(1, limit - hits.length);
      const fileResults = await mapWithConcurrencyLimit(
        batchClassNames,
        DECOMPILED_JAVA_READ_CONCURRENCY,
        async (className) =>
          this.searchDecompiledClassFile({
            className,
            outputDir,
            searchType,
            regex: cloneRegex(regex),
            maxHits: batchHitLimit
          })
      );

      for (const fileResult of fileResults) {
        if (hits.length >= limit) {
          reachedLimit = true;
          break;
        }
        if (fileResult.hits.length === 0) {
          continue;
        }

        const remaining = limit - hits.length;
        const acceptedHits = fileResult.hits.slice(0, remaining);
        hits.push(...acceptedHits);
        totalHits += acceptedHits.length;

        if (hits.length >= limit || fileResult.hits.length > remaining) {
          reachedLimit = true;
          break;
        }
      }

      if (reachedLimit) {
        break;
      }
    }

    log("info", "mod-search.done", {
      jarPath,
      query,
      searchType,
      hitCount: hits.length,
      durationMs: Date.now() - startedAt
    });

    return {
      query,
      searchType,
      hits,
      totalHits,
      truncated: reachedLimit,
      warnings
    };
  }

  private async searchSourceJarEntriesDirect(input: {
    jarPath: string;
    query: string;
    searchType: SearchModSourceSearchType;
    limit: number;
    regex: RegExp;
  }): Promise<{ hits: SearchModSourceHit[]; totalHits: number; truncated: boolean }> {
    const hits: SearchModSourceHit[] = [];
    let reachedLimit = false;

    // An entry over the server's content limit is skipped, not inflated whole.
    const maxEntryBytes = this.modDecompileService.config.maxContentBytes;
    for await (const entry of iterateJavaEntriesAsUtf8(input.jarPath, maxEntryBytes)) {
      if (hits.length >= input.limit) {
        reachedLimit = true;
        break;
      }

      const filePath = entry.filePath;
      const className = sourcePathToFqcn(filePath);

      if (input.searchType === "class" || input.searchType === "all") {
        const simpleClassName = className.split(".").pop() ?? className;
        input.regex.lastIndex = 0;
        if (input.regex.test(simpleClassName)) {
          hits.push({
            type: "class",
            name: className,
            file: filePath
          });
          if (input.searchType === "class") {
            continue;
          }
        }
      }

      if (
        input.searchType === "method" ||
        input.searchType === "field" ||
        input.searchType === "content" ||
        input.searchType === "all"
      ) {
        const lines = entry.content.split("\n");
        const lineScan = collectLineHits(
          lines,
          className,
          filePath,
          input.searchType,
          input.regex,
          input.limit - hits.length
        );
        hits.push(...lineScan.hits);
        if (lineScan.stoppedEarly) {
          reachedLimit = true;
        }
      }
    }

    return {
      hits,
      totalHits: hits.length,
      truncated: reachedLimit
    };
  }

  private async searchDecompiledClassFile(input: {
    className: string;
    outputDir: string;
    searchType: SearchModSourceSearchType;
    regex: RegExp;
    maxHits: number;
  }): Promise<DecompiledFileSearchResult> {
    const hits: SearchModSourceHit[] = [];
    const filePath = input.className.replaceAll(".", "/") + ".java";

    if (input.searchType === "class" || input.searchType === "all") {
      const simpleClassName = input.className.split(".").pop() ?? input.className;
      input.regex.lastIndex = 0;
      if (input.regex.test(simpleClassName)) {
        hits.push({
          type: "class",
          name: input.className,
          file: filePath
        });
        if (input.searchType === "class" || hits.length >= input.maxHits) {
          return { hits };
        }
      }
    }

    if (
      input.searchType !== "method" &&
      input.searchType !== "field" &&
      input.searchType !== "content" &&
      input.searchType !== "all"
    ) {
      return { hits };
    }

    let content: string;
    try {
      content = await readFile(join(input.outputDir, filePath), "utf8");
    } catch {
      return { hits };
    }

    const lines = content.split("\n");
    const lineScan = collectLineHits(
      lines,
      input.className,
      filePath,
      input.searchType,
      input.regex,
      input.maxHits - hits.length
    );
    hits.push(...lineScan.hits);

    return { hits };
  }
}

function extractSymbolName(line: string, type: "method" | "field"): string {
  const trimmed = line.trim();
  if (type === "method") {
    // Extract method name: last identifier before '('
    const match = trimmed.match(/(\w+)\s*\(/);
    return match?.[1] ?? trimmed.slice(0, 60);
  }
  // Extract field name: last identifier before '=' or ';'
  const match = trimmed.match(/(\w+)\s*[;=]/);
  return match?.[1] ?? trimmed.slice(0, 60);
}
