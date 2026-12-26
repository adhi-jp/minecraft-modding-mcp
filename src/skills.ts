import { fileURLToPath } from "node:url";

import { SkillsExtension, type SkillCatalog, type SkillWarning } from "@modelcontextprotocol/server/ext/skills";
import { nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";

import { SKILLS_CACHE_HINT } from "./cache-policy.js";
import { log } from "./logger.js";

/**
 * The agent skills bundled with the package: one folder per skill under
 * `skills/` at the package root, served over the MCP Skills extension
 * (`io.modelcontextprotocol/skills`) by the SDK's folder catalog. The folder
 * is resolved from this module's own location, so the same path holds for
 * `src/` under tsx and for `dist/` in the installed package, whatever the
 * process's working directory.
 */
export const BUNDLED_SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

function warningDetails(warning: SkillWarning): { path: string; message: string } {
  return { path: warning.path, message: warning.message };
}

/**
 * Loads the skill catalog once. Never throws and never rejects: the worker
 * awaits it while starting, so a missing or unreadable folder must not stop
 * the server from starting. A failed load and a catalog without any skill both log
 * one `skills.unavailable` warning (carrying the loader's own problems) and
 * return `undefined`; the server then serves its tools without the extension.
 *
 * Problems the loader reports for a catalog that does load (a skipped skill,
 * for example) are logged one by one as `skills.warning`, as are the problems
 * the catalog reports later while serving reads.
 */
export async function loadBundledSkills(root: string = BUNDLED_SKILLS_DIR): Promise<SkillCatalog | undefined> {
  let loading = true;
  const loadWarnings: SkillWarning[] = [];
  const onWarning = (warning: SkillWarning): void => {
    if (loading) {
      loadWarnings.push(warning);
      return;
    }
    log("warn", "skills.warning", warningDetails(warning));
  };
  try {
    const files = nodeSkillFiles(root);
    const startupBytes = new Map<string, Uint8Array>();
    // Serve the bytes the SDK used to build the manifest for this worker's lifetime.
    // Bundled catalogs do not support reload(); a new worker loads a new catalog.
    const catalog = await SkillsExtension.load(
      {
        list: files.list,
        async read(path) {
          const cached = startupBytes.get(path);
          if (cached !== undefined) return cached;
          if (!loading) throw new Error(`Skill file was not captured at startup: ${path}`);
          const bytes = await files.read(path);
          startupBytes.set(path, bytes);
          return bytes;
        }
      },
      { strict: false, cacheHint: SKILLS_CACHE_HINT, onWarning }
    );
    loading = false;
    if (catalog.entries.length === 0) {
      log("warn", "skills.unavailable", {
        root,
        reason: "no skills found",
        problems: loadWarnings.map(warningDetails)
      });
      return undefined;
    }
    for (const warning of loadWarnings) {
      log("warn", "skills.warning", warningDetails(warning));
    }
    return catalog;
  } catch (error) {
    loading = false;
    const problems = (error as { problems?: unknown }).problems;
    log("warn", "skills.unavailable", {
      root,
      reason: error instanceof Error ? error.message : String(error),
      problems: [
        ...loadWarnings.map(warningDetails),
        ...(Array.isArray(problems) ? (problems as SkillWarning[]).map(warningDetails) : [])
      ]
    });
    return undefined;
  }
}

/** Whether a catalog has skills to serve; an empty one is treated as no catalog. */
export function hasSkills(catalog: SkillCatalog | null | undefined): catalog is SkillCatalog {
  return catalog !== null && catalog !== undefined && catalog.entries.length > 0;
}

/**
 * The `instructions` sentence that points agents at the served skills by
 * their `SKILL.md` URIs, or `undefined` when no skill is served. It is kept
 * short because it opens the primer, whose first characters are all some
 * clients show.
 */
export function skillsInstructionsSentence(catalog: SkillCatalog | null | undefined): string | undefined {
  if (!hasSkills(catalog)) return undefined;
  return `Agent skills: ${catalog.entries.map((skill) => `\`${skill.uri}\``).join(", ")}.`;
}
