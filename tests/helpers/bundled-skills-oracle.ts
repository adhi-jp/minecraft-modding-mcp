import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Independent oracle for the skills a server serves from a skills folder
 * (helper module, not a test file). Everything here is computed from the
 * files on disk, never from the server or the SDK: the file set is walked
 * with `fs`, digests are SHA-256 over the original bytes, and the SKILL.md
 * frontmatter is parsed by the small reader below. A served manifest, file or
 * listing is then compared against this oracle, so a wiring or loader defect
 * that serves different bytes or a different file set fails.
 */

/** The checkout's bundled skills folder. */
export const CHECKOUT_SKILLS_DIR = fileURLToPath(new URL("../../skills/", import.meta.url));

export const DIRECTORY_MIME_TYPE = "inode/directory";

export type OracleFile = {
  uri: string;
  /** Path below the skills folder, `/`-separated. */
  path: string;
  bytes: Buffer;
  size: number;
  digest: string;
};

export type OracleSkill = {
  name: string;
  uri: string;
  frontmatter: Record<string, unknown>;
  files: Map<string, OracleFile>;
};

export type SkillsOracle = {
  skills: Map<string, OracleSkill>;
  /** Every file under the skills folder, by URI. */
  files: Map<string, OracleFile>;
  /** Every directory under each skill (the skill root included), by URI, with its direct children. */
  directories: Map<string, Array<{ uri: string; directory: boolean }>>;
};

function uriOf(path: string): string {
  return `skill://${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Every regular file below `root`, as sorted `/`-separated relative paths. */
export function listFilesBelow(root: string, prefix = ""): string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...listFilesBelow(root, path));
    else if (entry.isFile()) paths.push(path);
    else throw new Error(`${path} below ${root} is neither a file nor a directory`);
  }
  return paths.sort();
}

export function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Builds the oracle for a folder of skill folders. */
export function skillsOracle(root: string = CHECKOUT_SKILLS_DIR): SkillsOracle {
  const skills = new Map<string, OracleSkill>();
  const files = new Map<string, OracleFile>();
  const directories = new Map<string, Array<{ uri: string; directory: boolean }>>();

  const walkDirectory = (path: string): void => {
    const children: Array<{ uri: string; directory: boolean }> = [];
    for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
      const childPath = `${path}/${entry.name}`;
      children.push({ uri: uriOf(childPath), directory: entry.isDirectory() });
      if (entry.isDirectory()) walkDirectory(childPath);
    }
    directories.set(uriOf(path), children.sort((left, right) => (left.uri < right.uri ? -1 : left.uri > right.uri ? 1 : 0)));
  };

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const skillMd = readFileSync(join(root, name, "SKILL.md"));
    const skillFiles = new Map<string, OracleFile>();
    for (const relative of listFilesBelow(join(root, name))) {
      const path = `${name}/${relative}`;
      const bytes = readFileSync(join(root, name, relative));
      const file: OracleFile = { uri: uriOf(path), path, bytes, size: bytes.length, digest: sha256Digest(bytes) };
      skillFiles.set(file.uri, file);
      files.set(file.uri, file);
    }
    walkDirectory(name);
    skills.set(name, {
      name,
      uri: uriOf(`${name}/SKILL.md`),
      frontmatter: parseSkillFrontmatter(skillMd.toString("utf8")),
      files: skillFiles
    });
  }
  return { skills, files, directories };
}

/** The bytes a `resources/read` content entry carries: UTF-8 `text` or base64 `blob`. */
export function contentBytes(content: { text?: unknown; blob?: unknown }): Buffer {
  if (typeof content.text === "string") return Buffer.from(content.text, "utf8");
  if (typeof content.blob === "string") return Buffer.from(content.blob, "base64");
  throw new Error(`resource content carries neither text nor blob: ${JSON.stringify(content)}`);
}

/**
 * Reads the YAML frontmatter of a SKILL.md: the block between a first `---`
 * line and the next `---` line, as a mapping of top-level keys to strings.
 * Supported values: plain scalars (continued on more-indented lines),
 * single- and double-quoted scalars on one line, and `|` / `>` block scalars
 * with an optional `-` chomping indicator. Anything else (nested
 * mappings, sequences, anchors) throws, so a skill that starts using such a
 * construct makes this oracle fail loudly instead of reading it differently.
 */
export function parseSkillFrontmatter(markdown: string): Record<string, string> {
  const lines = markdown.split(/\r?\n/);
  if (lines[0] !== "---") throw new Error("SKILL.md does not begin with a --- line");
  const close = lines.indexOf("---", 1);
  if (close < 0) throw new Error("SKILL.md frontmatter has no closing --- line");
  const yaml = lines.slice(1, close);
  const result: Record<string, string> = {};
  let index = 0;
  const continuation = (): string[] => {
    const taken: string[] = [];
    while (index < yaml.length && (yaml[index]!.trim() === "" || /^\s/.test(yaml[index]!))) {
      taken.push(yaml[index]!);
      index += 1;
    }
    while (taken.length > 0 && taken[taken.length - 1]!.trim() === "") taken.pop();
    return taken;
  };
  while (index < yaml.length) {
    const line = yaml[index]!;
    index += 1;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(line);
    if (!match) throw new Error(`unsupported frontmatter line: ${line}`);
    const key = match[1]!;
    const raw = (match[2] ?? "").trim();
    if (key in result) throw new Error(`duplicate frontmatter key ${key}`);
    const block = /^([|>])([+-]?)$/.exec(raw);
    if (block) {
      if (block[2] === "+") throw new Error(`unsupported keep-chomping block scalar for ${key}`);
      const body = continuation();
      const indent = Math.min(...body.filter((text) => text.trim() !== "").map((text) => /^\s*/.exec(text)![0].length));
      const stripped = body.map((text) => (text.trim() === "" ? "" : text.slice(indent)));
      let text: string;
      if (block[1] === "|") {
        text = stripped.join("\n");
      } else {
        text = "";
        for (const [position, part] of stripped.entries()) {
          if (position === 0) text = part;
          else if (part === "") text += "\n";
          else text += text.endsWith("\n") || text === "" ? part : ` ${part}`;
        }
      }
      result[key] = block[2] === "-" ? text : `${text}\n`;
      continue;
    }
    if (raw.startsWith("\"")) {
      result[key] = JSON.parse(raw) as string;
      continue;
    }
    if (raw.startsWith("'")) {
      if (!raw.endsWith("'") || raw.length < 2) throw new Error(`unterminated single-quoted value for ${key}`);
      result[key] = raw.slice(1, -1).replace(/''/g, "'");
      continue;
    }
    if (raw === "") throw new Error(`frontmatter key ${key} has no scalar value`);
    if (/^[&*!%@`|>[\]{}]/.test(raw) || raw.startsWith("- ")) {
      throw new Error(`unsupported frontmatter value for ${key}: ${raw}`);
    }
    const parts = [raw, ...continuation().map((text) => text.trim())].map((part) => part.replace(/\s+#.*$/, ""));
    result[key] = parts.join(" ");
  }
  return result;
}
