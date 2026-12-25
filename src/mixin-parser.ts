/**
 * Lightweight regex-based parser for Fabric Mixin Java sources.
 * No AST required — pattern-matches annotations and member declarations.
 */

export type ParsedMixinTarget = {
  className: string;
};

/**
 * One `@Mixin`-annotated class in the file. A file can hold several (nested or top-level),
 * and each member is validated only against the targets of the class that owns it.
 */
type ParsedMixinClass = {
  /** Simple name of the annotated class. */
  className: string;
  /** Targets named by this class's own `@Mixin` annotation. */
  targets: ParsedMixinTarget[];
  /** 1-based line of the `@Mixin` annotation. */
  startLine: number;
  /** 1-based line of the brace that closes the class body. */
  endLine: number;
  /**
   * Simple names from the file's top-level type down to this class (`["Outer", "Inner"]`, the
   * nesting a mixins-config entry `Outer$Inner` names). Absent for a class declared inside a
   * method, initializer or anonymous class body, which no such entry can name.
   */
  classPath?: string[];
  /** This class's own `@Mixin(priority = ...)`, when given. */
  priority?: number;
};

export type ParsedPoint = {
  value?: string;
  /** null means a target was supplied but could not be read. */
  target?: string | null;
  opcode?: number | null;
  hasArgs?: boolean;
  restricted?: boolean;
  remapDisabled?: boolean;
};

/** One annotation, including those whose method selectors could not all be read. */
export type ParsedInjector = {
  annotation: string;
  line: number;
  mixinIndex?: number;
  selectors: string[];
  incomplete: boolean;
  points: ParsedPoint[];
  optionalPoint: boolean;
  requiresInjection?: boolean;
  parameters?: string[];
  callback?: "CallbackInfo" | "CallbackInfoReturnable";
  locals?: boolean;
};

export type ParsedInjection = {
  annotation: string;
  method: string;
  line: number;
  optional?: boolean;
  grouped?: boolean;
  /** Source offset shared only by selectors from the same annotation. */
  selectorGroup?: number;
  /**
   * Index into `ParsedMixin.mixins` of the innermost `@Mixin` class enclosing this member
   * (a member of a nested non-mixin class belongs to the nearest enclosing `@Mixin` class).
   * Absent when no `@Mixin` class encloses it; such a member is checked against every target.
   */
  mixinIndex?: number;
};

export type ParsedShadow = {
  kind: "field" | "method";
  name: string;
  /**
   * The member looked up in the target: for a method, the declared name with the @Shadow
   * prefix removed; for a field, the declared name unchanged (fields are not prefixed).
   */
  targetName?: string;
  /** Alternative target names from `@Shadow(aliases = {...})`. */
  aliases?: string[];
  line: number;
  /** Owning `@Mixin` class; see `ParsedInjection.mixinIndex`. */
  mixinIndex?: number;
};

export type ParsedAccessor = {
  annotation: "Accessor" | "Invoker";
  name: string;
  targetName: string;
  constructorType?: string;
  line: number;
  /** Owning `@Mixin` class; see `ParsedInjection.mixinIndex`. */
  mixinIndex?: number;
};

export type ParsedMixin = {
  className: string;
  /** Every target named by any `@Mixin` annotation in the file, first occurrence first. */
  targets: ParsedMixinTarget[];
  /**
   * Each `@Mixin` class whose body could be located, in source order. Absent on a parse
   * result built without ownership, whose members are then checked against every target.
   */
  mixins?: ParsedMixinClass[];
  priority?: number;
  packageName?: string;
  /** The same spelling can be a class literal in one mixin and a string in another. */
  stringTargets?: Set<ParsedMixinTarget>;
  onDemandImports?: string[];
  ambiguousImports?: Map<string, string[]>;
  imports: Map<string, string>;
  injections: ParsedInjection[];
  injectors?: ParsedInjector[];
  shadows: ParsedShadow[];
  accessors: ParsedAccessor[];
  parseWarnings: string[];
};

/* ------------------------------------------------------------------ */
/*  Regex patterns                                                     */
/* ------------------------------------------------------------------ */

// A type declaration keyword and its name; `.class` literals and `@interface` are not declarations.
const TYPE_DECL_RE = /(?<![\w$.@])(?:class|interface|enum|record)\s+([\w$]+)/;
const CLASS_DECL_RE = /^\s*(?:@[\w$.]+(?:\([^)]*\))?\s+)*(?:public\s+|final\s+|abstract\s+|sealed\s+)*\b(?:class|interface)\s+(\w+)/;

// import statements for FQCN resolution
const PACKAGE_RE = /\bpackage\s+([\w.$]+)\s*;/;
const IMPORT_RE = /\bimport\s+(static\s+)?([\w$]+(?:\s*\.\s*[\w$]+)*)(\s*\.\s*\*)?\s*;/g;

// @Mixin(Foo.class)  or  @Mixin({Foo.class, Bar.class})  or  @Mixin(value = Foo.class)
// Also handles  @Mixin(value = {Foo.class, Bar.class}, priority = 900)
// A @Mixin annotation anywhere on a line; matched against comment- and literal-free text.
const MIXIN_ANNOTATION_ANYWHERE_RE = /@Mixin\s*\(/g;
// `$` is a legal Java identifier character (e.g. generated classes like My$Class);
// without it the capture would start mid-name and yield a wrong target.
const MIXIN_TARGET_RE = /([\w$][\w.$]*?)\.class/g;
const MIXIN_PRIORITY_RE = /priority\s*=\s*(\d+)/;

// String-form targets: @Mixin(targets = "pkg.Class") or @Mixin(targets = {"pkg.A", "pkg.B"})
const MIXIN_TARGETS_STRING_RE = /targets\s*=\s*(?:\{([^}]+)\}|"([^"]+)")/;
const MIXIN_TARGETS_STRING_ITEM_RE = /"([^"]+)"/g;

// Injection annotations: @Inject, @Redirect, @ModifyArg, @ModifyArgs, @ModifyVariable, @ModifyConstant
// Also MixinExtras: @ModifyExpressionValue, @ModifyReceiver, @ModifyReturnValue, @WrapOperation,
// @WrapWithCondition, @WrapMethod. Each names its target methods in `method`, as @Inject does.
// Search code with literals blanked so inline declarations are visible too.
const INJECTION_ANNOTATION_RE =
  /@(?:[\w$.]+\.)?(Inject|Redirect|ModifyArgs|ModifyArg|ModifyVariable|ModifyConstant|ModifyExpressionValue|ModifyReceiver|WrapOperation|WrapWithCondition|WrapMethod|ModifyReturnValue)\s*\(/;

// A selector field can have static, final and one access modifier. Bound the modifier
// count so each token can be scanned only a few times even when declarations wrap.
const STRING_CONSTANT_RE =
  /((?:(?:public|protected|private|static|final)\s+){2,3})String\s+([\w$]+)\s*=\s*"([^"\\\r\n]+)"\s*;/y;

// @Shadow field / method
const SHADOW_ANNOTATION_RE = /^@Shadow\b/;
// A @Shadow member declared as `<prefix>name` targets `name`; Mixin defaults the prefix
// to "shadow$" and lets `prefix = "..."` override it — including with "", which means
// strip nothing. `aliases` adds fallback names.
const SHADOW_DEFAULT_PREFIX = "shadow$";
const FIELD_DECL_RE =
  /(?:private|protected|public)?\s*(?:static\s+)?(?:final\s+)?(?:volatile\s+)?([\w.][\w<>,.\s?\[\]]*?)\s+([\w$]+)\s*[;=]/;
const METHOD_DECL_RE =
  /(?:private|protected|public)?\s*(?:default\s+)?(?:static\s+)?(?:synchronized\s+)?(?:abstract\s+)?(?:native\s+)?(?:<[\w<>,.\s?&\[\]]+>\s+)?([\w.][\w<>,.\s?\[\]]*?)\s+([\w$]+)\s*\(/;

// @Accessor / @Invoker
const ACCESSOR_ANNOTATION_RE = /^@(Accessor|Invoker)\s*(?:\(\s*\)|\(\s*(?:value\s*=\s*)?"([^"]+)"\s*(?:,\s*\w+\s*=\s*(?:\w+|"[^"]*")\s*)*\))?(?:\s|$)/;
const ACCESSOR_ANNOTATION_START_RE = /^@(Accessor|Invoker)\s*\(/;
const ACCESSOR_EXPLICIT_RE = /"([^"]+)"/;

// Naming conventions for accessor/invoker target inference
const ACCESSOR_NAME_RE = /^(?:get|is|set|invoke|call)([A-Z].*?)(?:_\$md.*)?$/;
const FACTORY_NAME_RE = /^(?:new|create)([A-Z].*?)(?:_\$md.*)?$/;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Blank out `/* *\/` block comments and `//` line comments (outside string and char
 * literals) while preserving line count and line numbers, so the annotation scans never
 * match inside commented-out code. A Java text block (`"""..."""`) spans lines, so its
 * body is blanked too, behind an empty `""` literal: the line-based scans would otherwise
 * read annotation-shaped text inside it as live code.
 */
function stripComments(source: string): string {
  let out = "";
  let inBlock = false;
  let inString = false;
  let inTextBlock = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inBlock) {
      if (ch === "*" && next === "/") {
        out += "  ";
        i++;
        inBlock = false;
      } else {
        out += ch === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (inTextBlock) {
      if (ch === "\\" && next !== undefined) {
        // An escape (including `\"""`) never closes the block; `\<newline>` keeps its line.
        out += next === "\n" ? " \n" : "  ";
        i++;
      } else if (ch === '"' && next === '"' && source[i + 2] === '"') {
        out += "   ";
        i += 2;
        inTextBlock = false;
      } else {
        out += ch === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"' && next === '"' && source[i + 2] === '"') {
      out += '"" ';
      i += 2;
      inTextBlock = true;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "'") {
      // Copy a char literal through its closing quote, so '"' does not open a string.
      out += ch;
      i++;
      while (i < source.length && source[i] !== "'" && source[i] !== "\n") {
        if (source[i] === "\\" && i + 1 < source.length && source[i + 1] !== "\n") {
          out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        out += source[i];
        i++;
      }
      if (source[i] === "'") {
        out += "'";
      } else {
        i--; // unterminated on this line: let the newline be handled normally
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i++;
      inBlock = true;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        i++;
      }
      i--;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * `line` with the contents of its string and char literals blanked and its quotes kept, so a
 * brace, parenthesis or keyword inside a literal is never read as code. Positions are kept.
 * Applied to `stripComments` output, where no literal spans a line.
 */
function blankLiterals(line: string): string {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    out += ch;
    if (ch !== '"' && ch !== "'") {
      continue;
    }
    i++;
    while (i < line.length && line[i] !== ch) {
      const width = line[i] === "\\" && i + 1 < line.length ? 2 : 1;
      out += " ".repeat(width);
      i += width;
    }
    if (i < line.length) {
      out += ch;
    }
  }
  return out;
}

/**
 * The class decorated by the annotation whose `@` sits at `codeLines[startIndex][offset]`:
 * its simple name, the 0-based position of its declaration keyword and the 0-based line of
 * the brace closing its body, found by skipping the
 * annotation's argument list, then the declaration keyword, then balancing braces. `codeLines`
 * carry no comments or literal contents, so only code braces count. Null when no class body
 * follows the annotation.
 */
function findAnnotatedClassBody(
  codeLines: string[],
  startIndex: number,
  offset: number
): { className: string; declLine: number; declColumn: number; endIndex: number } | null {
  let lineIndex = startIndex;
  let col = offset;
  let depth = 0;
  let argsClosed = false;
  argsScan: for (; lineIndex < codeLines.length; lineIndex++, col = 0) {
    const text = codeLines[lineIndex];
    for (; col < text.length; col++) {
      if (text[col] === "(") {
        depth++;
      } else if (text[col] === ")" && depth > 0) {
        depth--;
        if (depth === 0) {
          col++;
          argsClosed = true;
          break argsScan;
        }
      }
    }
  }
  if (!argsClosed) {
    return null;
  }

  let className: string | undefined;
  let declColumn = 0;
  for (; lineIndex < codeLines.length; lineIndex++, col = 0) {
    const declMatch = TYPE_DECL_RE.exec(codeLines[lineIndex].slice(col));
    if (declMatch) {
      className = declMatch[1];
      declColumn = col + declMatch.index;
      col += declMatch.index + declMatch[0].length;
      break;
    }
  }
  if (className === undefined) {
    return null;
  }
  const declLine = lineIndex;

  // The body opens at the first `{` outside the header's parentheses (annotation arguments
  // such as `extends @Mark({1, 2}) Base`) and type-argument brackets.
  let parenDepth = 0;
  let angleDepth = 0;
  let bodyOpen = false;
  headerScan: for (; lineIndex < codeLines.length; lineIndex++, col = 0) {
    const text = codeLines[lineIndex];
    for (; col < text.length; col++) {
      const ch = text[col];
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")" && parenDepth > 0) {
        parenDepth--;
      } else if (parenDepth === 0 && ch === "<") {
        angleDepth++;
      } else if (parenDepth === 0 && ch === ">" && angleDepth > 0) {
        angleDepth--;
      } else if (parenDepth === 0 && angleDepth === 0 && ch === "{") {
        bodyOpen = true;
        break headerScan;
      }
    }
  }
  if (!bodyOpen) {
    return null;
  }

  depth = 0;
  for (; lineIndex < codeLines.length; lineIndex++, col = 0) {
    const text = codeLines[lineIndex];
    for (; col < text.length; col++) {
      if (text[col] === "{") {
        depth++;
      } else if (text[col] === "}" && depth > 0) {
        depth--;
        if (depth === 0) {
          return { className, declLine, declColumn, endIndex: lineIndex };
        }
      }
    }
  }
  return null;
}

/**
 * Skip past annotations (including multi-line ones) starting at `startIndex`.
 * Returns the index of the first non-annotation line.
 * Lines with inline annotation + declaration (e.g. `@Nullable private int x;`)
 * are treated as declaration lines (not skipped); `declText` then carries the text after
 * the annotations with arguments, which may end a wrapped argument list on that line.
 */
function skipAnnotations(lines: string[], startIndex: number): { index: number; declText?: string } {
  let idx = startIndex;
  while (idx < lines.length) {
    const current = lines[idx];
    // Comments were already blanked by stripComments upstream, so comment-only lines
    // between an annotation and the member declaration arrive here as blank lines.
    if (/^\s*$/.test(current)) {
      idx++;
      continue;
    }
    if (!/^\s*@/.test(current)) {
      break;
    }
    if (lines[idx].includes("(")) {
      const run = leadingAnnotationRun(lines, idx);
      if (run.rest !== "") {
        return { index: run.endIndex, declText: run.rest }; // declaration with inline annotation
      }
      idx = run.endIndex + 1;
    } else {
      // Simple annotation like `@Final` — check for trailing declaration
      const stripped = lines[idx].replace(/^\s*@[\w$.]+\s*/, "").trim();
      if (stripped === "") {
        idx++;
      } else {
        break; // e.g. `@Deprecated public abstract void foo();`
      }
    }
  }
  return { index: idx };
}

/** Strip inline annotations (e.g. `@Final @Nullable`) from a declaration line. */
const INLINE_ANNOTATION_RE = /\s*@[\w$.]+(?:\([^)]*\))?\s*/g;
function stripInlineAnnotations(line: string): string {
  return line.replace(INLINE_ANNOTATION_RE, " ").trim();
}

/**
 * Index just past the `)` closing the argument list that opens at `open`, or -1 when it
 * does not close on this line. String and char literals (with backslash escapes) are
 * skipped, so a parenthesis inside `@SuppressWarnings("(")` does not shift the balance.
 */
function skipAnnotationArgs(line: string, open: number, state = { depth: 0, quote: "" }): number {
  for (let i = open; i < line.length; i++) {
    const ch = line[i];
    if (state.quote) {
      if (ch === "\\") i++;
      else if (ch === state.quote) state.quote = "";
    } else if (ch === '"' || ch === "'") {
      state.quote = ch;
    } else if (ch === "(") {
      state.depth++;
    } else if (ch === ")") {
      if (--state.depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Offsets of the annotations that open `line` and of the declaration that follows them.
 * Argument lists are skipped as a unit, including nested parentheses and literals. When
 * an argument list does not close on this line there is no declaration offset.
 */
function scanLineAnnotations(line: string): { starts: number[]; declarationOffset?: number } {
  const starts: number[] = [];
  let i = 0;
  while (i < line.length && /\s/.test(line[i])) {
    i++;
  }
  while (line[i] === "@") {
    starts.push(i);
    i++;
    while (i < line.length && /[\w$.]/.test(line[i])) {
      i++;
    }
    let next = i;
    while (next < line.length && /\s/.test(line[next])) {
      next++;
    }
    if (line[next] === "(") {
      const close = skipAnnotationArgs(line, next);
      if (close < 0) {
        return { starts };
      }
      next = close;
      while (next < line.length && /\s/.test(line[next])) {
        next++;
      }
    }
    i = next;
  }
  return { starts, declarationOffset: i };
}

/**
 * Run an annotation pattern against every annotation that opens `line`, so a target
 * annotation preceded by others on the same line is still found. The offset comes back with
 * the match because the annotation's own arguments must be read from there, not from the
 * line start — a preceding `@Meta(method = "other")` would otherwise win.
 */
function matchLineAnnotation(
  line: string,
  pattern: RegExp
): { match: RegExpExecArray; offset: number } | null {
  for (const offset of scanLineAnnotations(line).starts) {
    const match = pattern.exec(line.slice(offset));
    if (match) {
      return { match, offset };
    }
  }
  return null;
}

/**
 * Argument list of the annotation that opens `annotationText` (the text between its
 * parentheses), or undefined when it has none. String and char literals are skipped while
 * looking for the closing parenthesis; an argument list that never closes yields the rest.
 */
function annotationArguments(annotationText: string): string | undefined {
  const open = /^@[\w$.]+\s*\(/.exec(annotationText);
  if (!open) {
    return undefined;
  }
  const start = open[0].length;
  const close = skipAnnotationArgs(annotationText, start - 1);
  return close < 0 ? annotationText.slice(start) : annotationText.slice(start, close - 1);
}

/**
 * Split `text` at its top-level commas. Commas inside string or char literals, `{...}`
 * arrays and nested `(...)` annotations do not split.
 */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i++;
      while (i < text.length && text[i] !== ch) {
        i += text[i] === "\\" ? 2 : 1;
      }
      continue;
    }
    if (ch === "(" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "}") {
      depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Top-level `name = value` pairs of an annotation argument list, so a selector such as
 * `"tick{2}"` or `"a)b"` stays inside its attribute. A bare value is keyed `value`.
 */
function annotationAttributes(args: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const part of splitTopLevel(args)) {
    const named = /^\s*([\w$]+)\s*=\s*([\s\S]*?)\s*$/.exec(part);
    if (named) {
      attributes.set(named[1], named[2]);
    } else if (part.trim() !== "") {
      attributes.set("value", part.trim());
    }
  }
  return attributes;
}

/** Contents of `text` when it is exactly one string literal (escapes left as written). */
function exactStringLiteral(text: string): string | undefined {
  return /^\s*"((?:[^"\\\n]|\\.)*)"\s*$/.exec(text)?.[1];
}

/**
 * Read an attribute value that is one string literal or an array of them. A bare name found
 * in `constants` reads as that constant's literal. Anything else — another constant, a
 * qualified name, a concatenation, a method call — cannot be read statically and is counted
 * in `unreadable` (per array element) instead of contributing a string.
 */
function readStringValues(
  value: string,
  constants?: ReadonlyMap<string, string>
): { isArray: boolean; values: string[]; unreadable: number } {
  const trimmed = value.trim();
  const isArray = trimmed.startsWith("{") && trimmed.endsWith("}");
  const elements = isArray
    ? splitTopLevel(trimmed.slice(1, -1)).filter((element) => element.trim() !== "")
    : [trimmed];
  const values: string[] = [];
  let unreadable = 0;
  for (const element of elements) {
    const literal = exactStringLiteral(element) ?? constants?.get(element.trim());
    if (literal === undefined) {
      unreadable++;
    } else {
      values.push(literal);
    }
  }
  return { isArray, values, unreadable };
}

/**
 * The `static final String` fields whose initializer is one string literal, per class body
 * (`lineBodies`, see `memberTypePaths`), by name. The declaration starts its line in the body,
 * optionally after annotations on that line. Whitespace between tokens can include newlines.
 * Escaped literals stay unread because their Java value may differ from their source text.
 * Empty literals (including the placeholder for a text block) are unusable as selectors.
 */
function stringConstants(
  source: string,
  lines: string[],
  lineBodies: ReadonlyArray<readonly string[] | undefined>
): Map<readonly string[], Map<string, string>> {
  const constants = new Map<readonly string[], Map<string, string>>();
  const ambiguous = new Map<readonly string[], Set<string>>();
  let lineStart = 0;
  lines.forEach((line, lineIndex) => {
    const start = lineStart;
    lineStart += line.length + 1;
    const body = lineBodies[lineIndex];
    if (body === undefined) {
      return;
    }
    const { declarationOffset } = scanLineAnnotations(line);
    if (declarationOffset === undefined || declarationOffset === line.length) {
      return;
    }
    STRING_CONSTANT_RE.lastIndex = start + declarationOffset;
    const match = STRING_CONSTANT_RE.exec(source);
    const modifiers = match?.[1].split(/\s+/);
    if (!match || !modifiers?.includes("static") || !modifiers.includes("final")) {
      return;
    }
    const [, , name, literal] = match;
    const own = constants.get(body) ?? new Map<string, string>();
    constants.set(body, own);
    if (own.has(name) && own.get(name) !== literal) {
      ambiguous.set(body, (ambiguous.get(body) ?? new Set<string>()).add(name));
    }
    own.set(name, literal);
  });
  for (const [body, names] of ambiguous) {
    for (const name of names) {
      constants.get(body)?.delete(name);
    }
  }
  return constants;
}

/**
 * The annotation that starts at `offset` on `lines[startIndex]`, extended over later lines
 * until its argument list closes; string and char literals are skipped while balancing the
 * parentheses. `close` indexes just past the closing `)` in `text`. An annotation without
 * an argument list, or one whose list never closes, spans only its own line (`close` -1).
 */
function collectAnnotationSpan(
  lines: string[],
  startIndex: number,
  offset: number
): { text: string; endIndex: number; close: number } {
  const first = lines[startIndex].slice(offset);
  const open = /^@[\w$.]+\s*\(/.exec(first);
  if (!open) {
    return { text: first, endIndex: startIndex, close: -1 };
  }
  // Carry the balance across lines. An unfinished annotation can run to EOF.
  const state = { depth: 0, quote: "" };
  for (let end = startIndex; end < lines.length; end++) {
    const line = end === startIndex ? first : lines[end];
    const close = skipAnnotationArgs(line, end === startIndex ? open[0].length - 1 : 0, state);
    if (close < 0) continue;
    if (end === startIndex) return { text: first, endIndex: end, close };
    const text = lines.slice(startIndex, end + 1).join("\n").slice(offset);
    return { text, endIndex: end, close: text.length - line.length + close };
  }
  return { text: first, endIndex: startIndex, close: -1 };
}

/**
 * The annotations that open `lines[startIndex]`, each extended over the lines its argument
 * list spans (literal-aware, as in `collectAnnotationSpan`): the 0-based line where the last
 * one ends and the trimmed text that follows it there. An argument list that never closes
 * runs to the end of the file, leaving no text behind it.
 */
function leadingAnnotationRun(lines: string[], startIndex: number): { endIndex: number; rest: string } {
  let lineIndex = startIndex;
  let pos = lines[startIndex].search(/\S/);
  while (pos >= 0 && lines[lineIndex][pos] === "@") {
    const span = collectAnnotationSpan(lines, lineIndex, pos);
    if (span.close >= 0) {
      pos = span.endIndex === lineIndex
        ? pos + span.close
        : span.close - (span.text.lastIndexOf("\n") + 1);
      lineIndex = span.endIndex;
    } else if (/^@[\w$.]+\s*\(/.test(span.text)) {
      return { endIndex: lines.length - 1, rest: "" };
    } else {
      pos += /^@[\w$.]*/.exec(span.text)![0].length;
    }
    while (pos < lines[lineIndex].length && /\s/.test(lines[lineIndex][pos])) {
      pos++;
    }
  }
  return { endIndex: lineIndex, rest: pos < 0 ? "" : lines[lineIndex].slice(pos).trim() };
}

/**
 * Build a @Shadow entry, resolving the member it targets: for a method, the declared name
 * with the annotation's prefix removed. A name that does not carry the prefix is left alone,
 * and a name that is *only* the prefix would leave nothing to look up, so it stays too.
 * Mixin strips the prefix from methods only (a prefixed field is rejected), so a field
 * keeps its declared name.
 */
function parseShadow(
  text: string,
  line: number,
  prefix: string,
  aliases: string[] | undefined
): ParsedShadow | undefined {
  const equals = text.indexOf("=");
  const declaration = equals < 0 ? text : text.slice(0, equals + 1);
  const method = declaration.includes("(") ? METHOD_DECL_RE.exec(declaration) : null;
  const name = (method ?? FIELD_DECL_RE.exec(declaration))?.[2];
  if (!name) return;
  const kind = method ? "method" : "field";
  const targetName = kind === "method" && prefix !== "" && name.length > prefix.length && name.startsWith(prefix)
    ? name.slice(prefix.length)
    : name;
  return { kind, name, targetName, aliases, line };
}

const FIELD_OPCODES = new Map([
  ["GETSTATIC", 178], ["PUTSTATIC", 179], ["GETFIELD", 180], ["PUTFIELD", 181]
]);

function fieldOpcode(value: string | undefined): number | null | undefined {
  if (value === undefined || value === "-1") return;
  if (/^(?:17[89]|18[01])$/.test(value)) return Number(value);
  const constant = /^(?:org\.objectweb\.asm\.)?Opcodes\.(\w+)$/.exec(value.replace(/\s*\.\s*/g, "."));
  return constant ? FIELD_OPCODES.get(constant[1]) ?? null : null;
}

function parsePoints(attrs: Map<string, string>, literals?: ReadonlyMap<string, string>): ParsedPoint[] {
  const at = attrs.get("at");
  if (at === undefined) return [];
  const entries = at.startsWith("{") && at.endsWith("}")
    ? splitTopLevel(at.slice(1, -1)).map(entry => entry.trim()).filter(Boolean)
    : [at];
  const literal = (value = "") => exactStringLiteral(value) ?? literals?.get(value);
  return entries.map(entry => {
    if (!/^@(?:[\w$.]+\.)?At\s*\(/.test(entry)) return {};
    const point = annotationAttributes(annotationArguments(entry) ?? "");
    const value = literal(point.get("value"));
    return {
      value,
      target: point.has("desc") ? null : point.has("target") ? literal(point.get("target")) ?? null : undefined,
      opcode: value === "FIELD" ? fieldOpcode(point.get("opcode")) : undefined,
      hasArgs: point.has("args"),
      restricted: attrs.has("slice") || point.has("slice") ||
        (point.has("ordinal") && point.get("ordinal") !== "-1"),
      remapDisabled: point.get("remap") === "false"
    };
  });
}

type HandlerDeclaration = { name: string; open: number; prefix: string; args: string };

function handlerDeclaration(code: string, start: number): HandlerDeclaration | undefined {
  // Skip annotation arguments before looking for the method's own parentheses.
  for (let i = start; i < code.length; i++) {
    const ch = code[i];
    if ("{};=".includes(ch)) return;
    if (ch === "@") {
      const annotation = /^@[\w$.]+\s*/.exec(code.slice(i));
      if (!annotation) return;
      i += annotation[0].length;
      if (code[i] === "(") {
        i = skipAnnotationArgs(code, i);
        if (i < 0) return;
      }
      i--;
    } else if (ch === "(") {
      const prefix = code.slice(start, i);
      const name = /([\w$]+)\s*$/.exec(prefix)?.[1];
      const end = skipAnnotationArgs(code, i);
      if (name && end >= 0) return { name, open: i, prefix, args: code.slice(i + 1, end - 1) };
      return;
    }
  }
}

function typeVariables(list: string): string[] {
  return list.split(",").map(part => part.trim().split(/\s/)[0]);
}

function handlerParameters(decl: HandlerDeclaration, variables: Set<string>): Pick<ParsedInjector, "parameters" | "callback"> | undefined {
  const generic = /<(.+)>\s*void\b/s.exec(decl.prefix);
  const methodVariables = generic ? typeVariables(generic[1]) : [];
  const parameters: string[] = [];
  let erased = "";
  let depth = 0;
  for (let i = 0; i <= decl.args.length; i++) {
    const ch = decl.args[i] ?? ",";
    if (ch === "@") {
      const annotation = /^@([\w$.]+)\s*/.exec(decl.args.slice(i));
      if (!annotation || !/^(?:Nullable|Nonnull|NotNull|CheckForNull|NullAllowed|NullPermitted)$/i.test(
        annotation[1].split(".").at(-1)!
      )) return;
      i += annotation[0].length;
      if (decl.args[i] === "(") {
        i = skipAnnotationArgs(decl.args, i);
        if (i < 0) return;
      }
      i--;
    } else if (ch === "<") {
      depth++;
    } else if (ch === ">") {
      if (--depth < 0) return;
    } else if (!depth && ch === ",") {
      const param = erased.trim().replace(/^final\s+/, "").replace(/\s*\.\s*/g, ".")
        .replace(/\s*\[\s*\]/g, "[]").replace("...", "[] ");
      const match = /^([\w$.]+)((?:\[\])*)\s+[\w$]+((?:\[\])*)$/.exec(param.replace(/\](?=[\w$])/, "] "));
      if (!match) return;
      const [, type, before, after] = match;
      const callback = type.split(".").at(-1);
      if ((callback === "CallbackInfo" || callback === "CallbackInfoReturnable") && !before && !after) {
        return { parameters, callback };
      }
      if (variables.has(type) || methodVariables.includes(type)) return;
      parameters.push(type + before + after);
      erased = "";
    } else if (!depth) {
      erased += ch;
    }
  }
}

function parseAccessor(
  annotation: ParsedAccessor["annotation"], name: string, line: number, explicit?: string
): ParsedAccessor {
  if (explicit) return { annotation, name, line, targetName: explicit };
  const constructorType = annotation === "Invoker" ? FACTORY_NAME_RE.exec(name)?.[1] : undefined;
  const stem = constructorType ?? ACCESSOR_NAME_RE.exec(name)?.[1];
  const targetName = !stem ? name : stem === stem.toUpperCase() ? stem : stem[0].toLowerCase() + stem.slice(1);
  return { annotation, name, line, targetName, ...(constructorType ? { constructorType } : {}) };
}

export function accessorTarget(accessor: ParsedAccessor, target: string): string {
  return accessor.constructorType && accessor.constructorType === target.split(/[.$/]/).at(-1)
    ? "<init>" : accessor.targetName;
}

/* ------------------------------------------------------------------ */
/*  Main parser                                                        */
/* ------------------------------------------------------------------ */

/**
 * Index of the innermost `@Mixin` class whose span holds `line`. Nested class spans nest, so
 * the containing span that starts last is the innermost.
 */
function innermostMixinIndex(mixins: readonly ParsedMixinClass[], line: number): number | undefined {
  let owner: number | undefined;
  mixins.forEach((mixin, index) => {
    if (
      mixin.startLine <= line &&
      line <= mixin.endLine &&
      (owner === undefined || mixin.startLine > mixins[owner].startLine)
    ) {
      owner = index;
    }
  });
  return owner;
}

export function parseMixinSource(source: string): ParsedMixin {
  const strippedSource = stripComments(source).replace(/\r\n/g, "\n");
  const lines = strippedSource.split("\n");
  const codeLines = lines.map(blankLiterals);
  const { paths: typePaths, lineBodies } = memberTypePaths(codeLines);
  const constants = stringConstants(strippedSource, lines, lineBodies);
  const parseWarnings: string[] = [];
  const targets: ParsedMixinTarget[] = [];
  const stringTargets = new Set<ParsedMixinTarget>();
  const mixins: ParsedMixinClass[] = [];
  const injections: ParsedInjection[] = [];
  const injectors: ParsedInjector[] = [];
  const noRemap = new Set<number>();
  const code = codeLines.join("\n");
  let offset = 0;
  const starts = codeLines.map(line => {
    const start = offset;
    offset += line.length + 1;
    return start;
  });
  const variables = new Set<string>();
  for (const match of code.matchAll(/\b(?:class|interface|record)\s+[\w$]+\s*<([^{};]+?)>\s*(?:extends|implements|permits|\{|\()/g)) {
    for (const name of typeVariables(match[1])) variables.add(name);
  }
  const shadows: ParsedShadow[] = [];
  const accessors: ParsedAccessor[] = [];
  const imports = new Map<string, string>();
  const onDemandImports: string[] = [];
  let className = "";
  let priority: number | undefined;

  // --- Pass 0: extract imports ---
  for (const match of code.matchAll(IMPORT_RE)) {
    const fqcn = match[2].replace(/\s+/g, "");
    if (match[3]) onDemandImports.push(fqcn);
    else if (!match[1]) imports.set(fqcn.substring(fqcn.lastIndexOf(".") + 1), fqcn);
  }

  // --- Pass 1: find @Mixin annotations and class name ---
  const recordMixin = (mixinText: string, lineIndex: number, offset: number): void => {
    // `value` (class literals) and `targets` (string names) are both contributed
    // when both are present, so the string form is collected alongside the class
    // literals rather than only as a fallback.
    const annotationTargets: string[] = [];
    // Class literals are read with string contents blanked, so `targets = "a.class_1"` adds no `a`.
    const mixinCode = mixinText.split("\n").map(blankLiterals).join("\n");
    MIXIN_TARGET_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MIXIN_TARGET_RE.exec(mixinCode)) !== null) {
      annotationTargets.push(match[1]);
    }
    // targets = "..." or targets = {"a", "b"} string form
    const literalCount = annotationTargets.length;
    const targetsStringMatch = MIXIN_TARGETS_STRING_RE.exec(mixinText);
    if (targetsStringMatch) {
      const arrayContent = targetsStringMatch[1]; // {..."..."...} content
      const singleTarget = targetsStringMatch[2]; // single "..." content
      if (arrayContent) {
        MIXIN_TARGETS_STRING_ITEM_RE.lastIndex = 0;
        let itemMatch: RegExpExecArray | null;
        while ((itemMatch = MIXIN_TARGETS_STRING_ITEM_RE.exec(arrayContent)) !== null) {
          annotationTargets.push(itemMatch[1]);
        }
      } else if (singleTarget) {
        annotationTargets.push(singleTarget);
      }
    }
    const ownTargets: ParsedMixinTarget[] = [];
    for (const [index, targetName] of annotationTargets.entries()) {
      if (ownTargets.some(entry => entry.className === targetName)) continue;
      const target = { className: targetName };
      ownTargets.push(target);
      if (index >= literalCount) stringTargets.add(target);
      if (!targets.some(entry => entry.className === targetName)) targets.push(target);
    }
    const priorityMatch = MIXIN_PRIORITY_RE.exec(mixinText);
    const ownPriority = priorityMatch ? parseInt(priorityMatch[1], 10) : undefined;
    if (ownPriority !== undefined) {
      priority = ownPriority;
    }
    const body = findAnnotatedClassBody(codeLines, lineIndex, offset);
    if (body) {
      const classPath = typePaths.get(`${body.declLine}:${body.declColumn}`);
      if (annotationAttributes(annotationArguments(mixinText) ?? "").get("remap") === "false") {
        noRemap.add(mixins.length);
      }
      mixins.push({
        className: body.className,
        targets: ownTargets,
        startLine: lineIndex + 1,
        endLine: body.endIndex + 1,
        ...(classPath ? { classPath } : {}),
        ...(ownPriority !== undefined ? { priority: ownPriority } : {})
      });
    }
  };

  // Every @Mixin is found in the comment- and literal-free text and read from its own offset
  // over the lines its argument list spans; the rest of the line where that list closes is
  // then scanned for another one (`@Mixin(A.class) class A {} @Mixin(B.class) class B {}`).
  let i = 0;
  let fromCol = 0;
  while (i < lines.length) {
    if (fromCol === 0) {
      const classMatch = CLASS_DECL_RE.exec(lines[i]);
      if (classMatch && !className) {
        className = classMatch[1];
      }
    }
    MIXIN_ANNOTATION_ANYWHERE_RE.lastIndex = fromCol;
    const inlineMixin = MIXIN_ANNOTATION_ANYWHERE_RE.exec(codeLines[i]);
    if (inlineMixin) {
      const span = collectAnnotationSpan(lines, i, inlineMixin.index);
      if (span.close >= 0) {
        recordMixin(span.text.slice(0, span.close), i, inlineMixin.index);
        fromCol = span.endIndex === i
          ? inlineMixin.index + span.close
          : span.close - (span.text.lastIndexOf("\n") + 1);
        i = span.endIndex;
      } else {
        recordMixin(span.text, i, inlineMixin.index);
        fromCol = 0;
        i++;
      }
      continue;
    }
    fromCol = 0;
    i++;
  }

  if (targets.length === 0) {
    parseWarnings.push("No @Mixin annotation target found.");
  }

  // A @Group can precede or follow the injector. A @Surrogate usually decorates
  // another overload, so identify it by method name within its own mixin.
  const grouped = new Set<number>();
  const coerced = new Set<number>();
  const surrogates = new Set<string>();
  codeLines.forEach((line, index) => {
    for (const marker of line.matchAll(/@(?:[\w$.]+\.)?(Group|Surrogate|Coerce)\b/g)) {
      const declaration = handlerDeclaration(code, starts[index] + marker.index);
      if (!declaration) continue;
      if (marker[1] === "Group") grouped.add(declaration.open);
      else if (marker[1] === "Coerce") coerced.add(declaration.open);
      else surrogates.add(`${innermostMixinIndex(mixins, index + 1)}:${declaration.name}`);
    }
  });

  // Scan injectors independently since a declaration can share a line with another member.
  fromCol = 0;
  i = 0;
  while (i < lines.length) {
    const lineNum = i + 1;

    // --- @Inject / @Redirect / @ModifyArg etc. ---
    const injection = INJECTION_ANNOTATION_RE.exec(codeLines[i].slice(fromCol));
    if (injection) {
      const annotation = injection[1];
      const column = fromCol + injection.index;
      // Read the attributes from this annotation's own span; a preceding annotation on the
      // same line may carry a `method` attribute of its own.
      const { text: fullAnnotation, endIndex, close } = collectAnnotationSpan(lines, i, column);
      const attrs = annotationAttributes(annotationArguments(fullAnnotation) ?? "");
      const methodValue = attrs.get("method");
      const optional = attrs.get("require") === "0";
      const body = lineBodies[i];
      const literals = body && constants.get(body);
      const { isArray, values, unreadable } = readStringValues(methodValue ?? "", literals);
      const selectors = values.filter((selector) => selector !== "");
      const start = starts[i] + column;
      const declaration = close < 0 ? undefined : handlerDeclaration(code, start + close);
      const owner = innermostMixinIndex(mixins, lineNum);
      const inGroup = declaration !== undefined && grouped.has(declaration.open);
      const handler = annotation === "Inject" && declaration &&
        !coerced.has(declaration.open) && !surrogates.has(`${owner}:${declaration.name}`)
        ? handlerParameters(declaration, variables)
        : undefined;
      injectors.push({
        annotation, line: lineNum, selectors, ...handler, locals: attrs.has("locals"),
        incomplete: unreadable > 0 || !selectors.length || attrs.has("target"),
        points: parsePoints(attrs, literals),
        requiresInjection: /^[1-9]\d*$/.test(attrs.get("require") ?? ""),
        optionalPoint: inGroup || optional ||
          attrs.get("remap") === "false" || (owner !== undefined && noRemap.has(owner))
      });
      if (methodValue === undefined) {
        parseWarnings.push(`Line ${lineNum}: @${annotation} missing method attribute.`);
      } else {
        for (const selector of selectors) {
          injections.push({
            annotation, method: selector, line: lineNum,
            ...(optional ? { optional, grouped: inGroup } : {}),
            ...(selectors.length > 1 ? { selectorGroup: start } : {})
          });
        }
        if (isArray) {
          for (let n = 0; n < unreadable; n++) {
            parseWarnings.push(
              `Line ${lineNum}: @${annotation} could not parse method array element (not a string literal).`
            );
          }
          if (selectors.length === 0 && unreadable === 0) {
            parseWarnings.push(`Line ${lineNum}: @${annotation} method array is empty.`);
          }
        } else if (unreadable > 0) {
          parseWarnings.push(
            `Line ${lineNum}: @${annotation} could not parse method attribute (not a string literal).`
          );
        } else if (selectors.length === 0) {
          parseWarnings.push(`Line ${lineNum}: @${annotation} missing method attribute.`);
        }
      }
      if (close >= 0) {
        i = endIndex;
        fromCol = start + close - starts[endIndex];
      } else {
        i++;
        fromCol = 0;
      }
      continue;
    }
    fromCol = 0;
    i++;
  }

  i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const lineNum = i + 1;

    // --- @Shadow ---
    const shadowMatched = matchLineAnnotation(line, SHADOW_ANNOTATION_RE);
    if (shadowMatched) {
      const { endIndex: annotationEnd, rest } = leadingAnnotationRun(lines, i);
      // prefix/aliases are read from the whole argument list, even when it wraps.
      const shadowText = collectAnnotationSpan(lines, i, shadowMatched.offset).text;
      // An explicit `prefix = ""` means strip nothing, so absent and empty must stay apart.
      const shadowAttributes = annotationAttributes(annotationArguments(shadowText) ?? "");
      const prefixValue = shadowAttributes.get("prefix");
      const prefix = prefixValue === undefined
        ? SHADOW_DEFAULT_PREFIX
        : exactStringLiteral(prefixValue) ?? SHADOW_DEFAULT_PREFIX;
      const aliasesValue = shadowAttributes.get("aliases");
      const aliasList = aliasesValue === undefined
        ? []
        : readStringValues(aliasesValue).values.filter((alias) => alias !== "");
      const aliases = aliasList.length > 0 ? aliasList : undefined;
      const inline = parseShadow(stripInlineAnnotations(rest), lineNum, prefix, aliases);
      if (inline) {
        shadows.push(inline);
        i = annotationEnd + 1;
        continue;
      }
      // Advance past the @Shadow annotation to find the declaration
      let declLine = annotationEnd + 1;
      // Skip additional annotations between @Shadow and declaration (including multi-line)
      const skipped = skipAnnotations(lines, declLine);
      declLine = skipped.index;
      if (declLine < lines.length) {
        const declText = stripInlineAnnotations(skipped.declText ?? lines[declLine]);
        const shadow = parseShadow(declText, lineNum, prefix, aliases);
        if (shadow) {
          shadows.push(shadow);
        } else {
          parseWarnings.push(`Line ${lineNum}: Could not parse @Shadow member declaration.`);
        }
      }
      i = declLine + 1;
      continue;
    }

    // --- @Accessor / @Invoker ---
    const accessorMatched = matchLineAnnotation(line, ACCESSOR_ANNOTATION_RE);
    const accessorStartMatched = !accessorMatched
      ? matchLineAnnotation(line, ACCESSOR_ANNOTATION_START_RE)
      : null;
    if (accessorMatched || accessorStartMatched) {
      const annotation = (accessorMatched?.match[1] ?? accessorStartMatched?.match[1]) as "Accessor" | "Invoker";
      let explicitTarget = accessorMatched?.match[2];
      // Declaration text sharing a line with the annotation (e.g. `@Accessor("x") int getX();`,
      // or `) int getX();` closing a wrapped `@Accessor(` argument list).
      let inlineDecl = stripInlineAnnotations(line);

      if (!explicitTarget && accessorStartMatched) {
        // Read from this annotation's own arguments so a string argument of a preceding
        // annotation on the same line is not mistaken for the explicit target.
        const span = collectAnnotationSpan(lines, i, accessorStartMatched.offset);
        const explicitMatch = ACCESSOR_EXPLICIT_RE.exec(annotationArguments(span.text) ?? "");
        if (explicitMatch) {
          explicitTarget = explicitMatch[1];
        }
        if (span.close >= 0) {
          inlineDecl = stripInlineAnnotations(span.text.slice(span.close));
        }
        i = span.endIndex;
      }

      // Try same-line declaration first
      const inlineMethodMatch = inlineDecl.includes("(") ? METHOD_DECL_RE.exec(inlineDecl) : null;
      if (inlineMethodMatch) {
        accessors.push(parseAccessor(annotation, inlineMethodMatch[2], lineNum, explicitTarget));
        i++;
        continue;
      }

      // Find the method declaration following the annotation (skip multi-line annotations)
      let methodLine = i + 1;
      const skipped = skipAnnotations(lines, methodLine);
      methodLine = skipped.index;
      if (methodLine < lines.length) {
        const methodDeclMatch = METHOD_DECL_RE.exec(stripInlineAnnotations(skipped.declText ?? lines[methodLine]));
        if (methodDeclMatch) {
          accessors.push(parseAccessor(annotation, methodDeclMatch[2], lineNum, explicitTarget));
        } else {
          parseWarnings.push(`Line ${lineNum}: Could not parse @${annotation} method declaration.`);
        }
      }
      i = methodLine + 1;
      continue;
    }

    i++;
  }

  // Ownership: the innermost @Mixin class whose span holds the member's annotation line.
  const assignOwner = (member: { line: number; mixinIndex?: number }): void => {
    const owner = innermostMixinIndex(mixins, member.line);
    if (owner !== undefined) {
      member.mixinIndex = owner;
    }
  };
  injections.forEach(assignOwner);
  injectors.forEach(assignOwner);
  shadows.forEach(assignOwner);
  for (const accessor of accessors) {
    assignOwner(accessor);
    const own = accessor.mixinIndex === undefined ? targets : mixins[accessor.mixinIndex].targets;
    if (own.length === 1) accessor.targetName = accessorTarget(accessor, own[0].className);
  }

  return {
    className,
    targets,
    mixins,
    priority,
    packageName: PACKAGE_RE.exec(code)?.[1],
    stringTargets,
    onDemandImports,
    imports,
    injections,
    injectors,
    shadows,
    accessors,
    parseWarnings
  };
}

/**
 * The nesting path of each type declared in `codeLines` (comment- and literal-free), keyed by
 * the `line:column` of its declaration keyword: the simple names from the top-level type down
 * to it. A type declared inside a method, initializer or anonymous class body has no such path
 * (its binary name is `Outer$1Local`) and is left out, as is every type nested in it.
 * `lineBodies[i]` is the path of the type whose body is the innermost block open at the start
 * of line `i` (the same array as in `paths`), undefined inside any other block or outside all.
 */
function memberTypePaths(codeLines: string[]): { paths: Map<string, string[]>; lineBodies: Array<string[] | undefined> } {
  // TYPE_DECL_RE, plus annotation-type declarations (`@interface Name`), which enclose member
  // types too; an annotation usage never has a declaration keyword after its `@`.
  const declRe = /(?<![\w$.@])(?:@\s*)?(?:class|interface|enum|record)\s+([\w$]+)/g;
  const paths = new Map<string, string[]>();
  // One entry per open brace: the path of the type whose body it opens, or null for any other
  // block (and for the body of a type that has no path).
  const braces: Array<string[] | null> = [];
  let parenDepth = 0;
  let pending: { key: string; name: string; parenDepth: number } | undefined;
  const lineBodies: Array<string[] | undefined> = [];
  codeLines.forEach((text, lineIndex) => {
    lineBodies.push(braces.at(-1) ?? undefined);
    const declStarts = new Map<number, RegExpExecArray>();
    for (const match of text.matchAll(declRe)) {
      declStarts.set(match.index, match);
    }
    for (let col = 0; col < text.length; col++) {
      const decl = declStarts.get(col);
      if (decl) {
        pending = { key: `${lineIndex}:${col}`, name: decl[1], parenDepth };
        col += decl[0].length - 1;
        continue;
      }
      const ch = text[col];
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")" && parenDepth > 0) {
        parenDepth--;
      } else if (ch === ";" && pending?.parenDepth === parenDepth) {
        pending = undefined;
      } else if (ch === "{") {
        let path: string[] | null = null;
        if (pending?.parenDepth === parenDepth) {
          if (braces.every((entry) => entry !== null)) {
            path = [...(braces.at(-1) ?? []), pending.name];
            paths.set(pending.key, path);
          }
          pending = undefined;
        }
        braces.push(path);
      } else if (ch === "}") {
        braces.pop();
      }
    }
  });
  return { paths, lineBodies };
}

/**
 * `parsed` narrowed to the nested `@Mixin` class at `classPath` (see `ParsedMixinClass.classPath`;
 * `["Outer", "Inner"]` for a config entry `Outer$Inner`): its own targets and priority, and only
 * the members and line-numbered parse warnings it owns. Undefined when no `@Mixin` class sits at
 * that path.
 */
export function selectNestedMixin(parsed: ParsedMixin, classPath: readonly string[]): ParsedMixin | undefined {
  const mixins = parsed.mixins ?? [];
  const index = mixins.findIndex((mixin) =>
    mixin.classPath?.length === classPath.length && mixin.classPath.every((name, n) => name === classPath[n])
  );
  if (index < 0) {
    return undefined;
  }
  const mixin = mixins[index];
  const own =<T extends { mixinIndex?: number }>(members: T[]): T[] =>
    members.filter((member) => member.mixinIndex === index).map((member) => ({ ...member, mixinIndex: 0 }));
  return {
    ...parsed,
    className: mixin.className,
    targets: mixin.targets,
    mixins: [mixin],
    priority: mixin.priority,
    injections: own(parsed.injections),
    injectors: own(parsed.injectors ?? []),
    shadows: own(parsed.shadows),
    accessors: own(parsed.accessors),
    parseWarnings: parsed.parseWarnings.filter((warning) => {
      const lineMatch = /^Line (\d+):/.exec(warning);
      return !lineMatch || innermostMixinIndex(mixins, Number.parseInt(lineMatch[1], 10)) === index;
    })
  };
}
