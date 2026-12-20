import { stripJavaNoise } from "../symbols/java-lexer.js";
import { extractSymbolsFromCode } from "../symbols/symbol-extractor.js";

export function extractClassMetadata(filePath: string, content: string): string {
  const lines = content.split(/\r?\n/);
  const code = stripJavaNoise(lines);
  const symbols = extractSymbolsFromCode(filePath, code);
  const outputParts: string[] = [];

  // Include the package line and blank lines before the first symbol declaration. The import
  // lines are folded into one comment line carrying their count and 1-based first/last line.
  const firstSymbolLine = symbols.length > 0 ? symbols[0]!.line : lines.length + 1;
  const headerEnd = Math.min(firstSymbolLine - 1, lines.length);
  let importCount = 0;
  let firstImportLine = 0;
  let lastImportLine = 0;
  // Imports are found on the comment-stripped lines, so an `import` inside a comment is not
  // one; line numbers stay those of the original file.
  for (let i = 0; i < headerEnd; i++) {
    if (/^import\s/.test(code[i]!.trim())) {
      importCount += 1;
      firstImportLine ||= i + 1;
      lastImportLine = i + 1;
    }
  }
  for (let i = 0; i < headerEnd; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (importCount > 0 && i + 1 === firstImportLine) {
      outputParts.push(`// import lines omitted: ${importCount} (lines ${firstImportLine}-${lastImportLine})`);
    } else if (trimmed.startsWith("package ")) {
      outputParts.push(line);
    } else if (trimmed === "" && !(i + 1 > firstImportLine && i + 1 < lastImportLine)) {
      outputParts.push(line);
    }
  }

  // Add each symbol's declaration line. Record components share the record's header line, so
  // a line already printed for an earlier symbol is not printed again.
  const printedLines = new Set<number>();
  for (const symbol of symbols) {
    const lineIndex = symbol.line - 1;
    if (lineIndex >= 0 && lineIndex < lines.length && !printedLines.has(symbol.line)) {
      printedLines.add(symbol.line);
      const prefix = symbol.symbolKind === "class" || symbol.symbolKind === "interface" ||
        symbol.symbolKind === "enum" || symbol.symbolKind === "record"
        ? `\n// [${symbol.symbolKind}] line ${symbol.line}`
        : `// [${symbol.symbolKind}] line ${symbol.line}`;
      outputParts.push(prefix);
      if (symbol.symbolKind === "method") {
        outputParts.push(methodHeadLine(lines, code, lineIndex));
      } else {
        outputParts.push(lines[lineIndex]!);
      }
    }
  }

  return outputParts.join("\n");
}

// Matches the extractor's limit on how far a wrapped declaration head is followed.
const MAX_JOINED_HEAD_LINES = 64;

/**
 * The declaration head of the method that starts at `startIndex`, as one line. A head that
 * completes on its line, or whose end is not found, is the source line itself. A head that
 * wraps (parameters, "throws" or the "{" on later lines) is joined, whitespace-normalized,
 * through the "{" or ";" after its parameter list and keeps the first line's indentation.
 * The joined head is built from `code`, the lexed lines, so a comment in it becomes a space
 * and a string or char literal becomes "" — neither can end the head early or swallow the
 * rest of the joined line.
 */
function methodHeadLine(lines: string[], code: string[], startIndex: number): string {
  const first = lines[startIndex]!;
  const pieces: string[] = [];
  let parenDepth = 0;
  let listClosed = false;
  const endIndex = Math.min(code.length, startIndex + MAX_JOINED_HEAD_LINES);
  for (let index = startIndex; index < endIndex; index += 1) {
    const line = code[index]!;
    for (let at = 0; at < line.length; at += 1) {
      const ch = line[at];
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        parenDepth -= 1;
        listClosed ||= parenDepth === 0;
      } else if (parenDepth === 0 && (ch === "{" || ch === ";" || ch === "}")) {
        if (index === startIndex || !listClosed || ch === "}") {
          return first;
        }
        pieces.push(line.slice(0, at + 1));
        return first.match(/^\s*/)![0] + joinHeadPieces(pieces);
      }
    }
    pieces.push(line);
  }
  return first;
}

function joinHeadPieces(pieces: string[]): string {
  let joined = "";
  for (const piece of pieces) {
    const text = piece.replace(/\s+/g, " ").trim();
    if (!text) {
      continue;
    }
    // "foo(" + "int a," reads as "foo(int a,", and "int b" + ") {" as "int b) {".
    joined += joined === "" || joined.endsWith("(") || text.startsWith(")") ? text : ` ${text}`;
  }
  return joined;
}

export function computeBraceRange(
  lines: string[],
  symbols: Array<{ symbolKind: string; symbolName: string; line: number }>,
  simpleName: string,
  strippedLines?: string[]
): { declarationLine: number; endLine: number } | undefined {
  const classSymbol = symbols.find((symbol) =>
    (symbol.symbolKind === "class" || symbol.symbolKind === "interface"
      || symbol.symbolKind === "enum" || symbol.symbolKind === "record")
    && symbol.symbolName === simpleName
  );
  if (!classSymbol) {
    return undefined;
  }
  return scanBraceRange(lines, classSymbol.line, strippedLines);
}

export function scanBraceRange(
  lines: string[],
  declarationLine: number,
  strippedLines?: string[]
): { declarationLine: number; endLine: number } {
  // Strip from the start of the file so multi-line block-comment state is correct
  // by the time we reach declarationLine; indices stay aligned with `lines`.
  const stripped = strippedLines ?? stripJavaNoise(lines);
  let depth = 0;
  let started = false;
  for (let i = declarationLine - 1; i < stripped.length; i += 1) {
    for (const char of stripped[i] ?? "") {
      if (char === "{") {
        depth += 1;
        started = true;
      } else if (char === "}") {
        depth -= 1;
        if (started && depth === 0) {
          return { declarationLine, endLine: i + 1 };
        }
      }
    }
  }
  return { declarationLine, endLine: lines.length };
}

export function computeNestedTypeRanges(
  lines: string[],
  symbols: Array<{ symbolKind: string; line: number }>,
  outerBody: { declarationLine: number; endLine: number },
  strippedLines?: string[]
): Array<{ declarationLine: number; endLine: number }> {
  const ranges: Array<{ declarationLine: number; endLine: number }> = [];
  for (const candidate of symbols) {
    if (candidate.symbolKind !== "class" && candidate.symbolKind !== "interface"
      && candidate.symbolKind !== "enum" && candidate.symbolKind !== "record") {
      continue;
    }
    if (candidate.line <= outerBody.declarationLine || candidate.line > outerBody.endLine) {
      continue;
    }
    if (ranges.some((range) => candidate.line >= range.declarationLine && candidate.line <= range.endLine)) {
      continue;
    }
    const nestedRange = scanBraceRange(lines, candidate.line, strippedLines);
    ranges.push(nestedRange);
  }
  return ranges;
}
