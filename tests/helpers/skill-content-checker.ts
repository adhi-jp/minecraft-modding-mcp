import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { ALIAS_TOOL_NAMES, CATALOG_TOOL_NAMES } from "../../src/tools/inventory.ts";
import { listFilesBelow } from "./bundled-skills-oracle.ts";

/**
 * Content checker for a folder of skill folders (helper module, not a test
 * file). It enforces the rules that keep bundled skills consistent with the
 * files they ship and with the tool catalog:
 *
 *  - `broken-link`: every Markdown link target that is not a URL or an anchor
 *    resolves, against the skill's root folder, to a file of that skill;
 *  - `broken-reference`: every `references/<name>.md` token outside a link
 *    target names a file of that skill;
 *  - `alias-tool-name`: no backticked token is an 8.x alias tool name;
 *  - `unknown-tool-name`: every backticked token shaped like a catalog tool
 *    name (lowercase words joined by `-`) whose first word is a catalog
 *    family prefix (the first word of some catalog tool name) is a catalog
 *    tool name, or one of the caller's non-tool literals.
 *
 * Tool names come from src/tools/inventory.ts, never from a copy.
 */

export type SkillContentProblemKind = "broken-link" | "broken-reference" | "alias-tool-name" | "unknown-tool-name";

export type SkillContentProblem = {
  kind: SkillContentProblemKind;
  /** The Markdown file, relative to the skills folder. */
  file: string;
  token: string;
};

export type SkillContentOptions = {
  /** Family-prefixed tokens that are not tool names, such as a file format name. */
  nonToolLiterals?: Iterable<string>;
};

/** The first word of each catalog tool name. */
export const CATALOG_FAMILY_PREFIXES: ReadonlySet<string> = new Set(
  [...CATALOG_TOOL_NAMES].map((name) => name.split("-")[0]!)
);

const TOOL_NAME_SHAPE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;
const INLINE_LINK = /!?\[[^\]\n]*\]\(\s*<?([^)\s>]*)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/gd;
const LINK_DEFINITION = /^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*<?([^\s>]+)>?.*$/gmd;
const REFERENCE_TOKEN = /(?<![\w./-])(?:\.\/)?references\/[A-Za-z0-9._-]+\.md(?![\w/-])/g;
const INLINE_CODE = /`([^`\n]+)`/g;
const FENCE_LINE = /^[ \t]*(?:```|~~~).*$/gm;

// A `skill://` link is checked like a relative one, so it never resolves: bundled
// files are referenced by skill-relative paths only.
function isExternalTarget(target: string): boolean {
  if (/^skill:/i.test(target)) return false;
  return target === "" || target.startsWith("#") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target);
}

/** The skill-relative path a link target names, or undefined when it leaves the skill. */
function resolveInSkill(target: string): string | undefined {
  let path: string;
  try {
    path = decodeURIComponent(target.replace(/[?#].*$/, ""));
  } catch {
    return undefined;
  }
  if (path.startsWith("/")) return undefined;
  const normalized = posix.normalize(path);
  if (normalized === ".." || normalized.startsWith("../")) return undefined;
  return normalized;
}

function checkMarkdown(
  skillName: string,
  relative: string,
  text: string,
  skillFiles: ReadonlySet<string>,
  nonToolLiterals: ReadonlySet<string>
): SkillContentProblem[] {
  const file = `${skillName}/${relative}`;
  const problems: SkillContentProblem[] = [];

  const targetMask = new Uint8Array(text.length);
  for (const pattern of [INLINE_LINK, LINK_DEFINITION]) {
    for (const match of text.matchAll(pattern)) {
      const target = match[1]!;
      const [start, end] = match.indices![1]!;
      targetMask.fill(1, start, end);
      if (isExternalTarget(target)) continue;
      const resolved = resolveInSkill(target);
      if (resolved === undefined || !skillFiles.has(resolved)) {
        problems.push({ kind: "broken-link", file, token: target });
      }
    }
  }

  for (const match of text.matchAll(REFERENCE_TOKEN)) {
    if (!targetMask[match.index!] && !skillFiles.has(posix.normalize(match[0]))) {
      problems.push({ kind: "broken-reference", file, token: match[0] });
    }
  }

  for (const match of text.replace(FENCE_LINE, "").matchAll(INLINE_CODE)) {
    const token = match[1]!.trim();
    if (ALIAS_TOOL_NAMES.has(token)) {
      problems.push({ kind: "alias-tool-name", file, token });
      continue;
    }
    if (
      TOOL_NAME_SHAPE.test(token) &&
      CATALOG_FAMILY_PREFIXES.has(token.split("-")[0]!) &&
      !CATALOG_TOOL_NAMES.has(token) &&
      !nonToolLiterals.has(token)
    ) {
      problems.push({ kind: "unknown-tool-name", file, token });
    }
  }
  return problems;
}

/** Checks every Markdown file of every skill folder directly below `root`. */
export function checkSkillContent(root: string, options: SkillContentOptions = {}): SkillContentProblem[] {
  const nonToolLiterals = new Set(options.nonToolLiterals ?? []);
  const problems: SkillContentProblem[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillRoot = join(root, entry.name);
    const skillFiles = new Set(listFilesBelow(skillRoot));
    for (const relative of skillFiles) {
      if (!relative.endsWith(".md")) continue;
      const text = readFileSync(join(skillRoot, relative), "utf8");
      problems.push(...checkMarkdown(entry.name, relative, text, skillFiles, nonToolLiterals));
    }
  }
  return problems;
}
