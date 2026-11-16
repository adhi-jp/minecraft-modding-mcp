import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve as resolvePath, sep } from "node:path";

import { createError, ERROR_CODES } from "./errors.js";

/**
 * Slice `text` to at most `maxChars` UTF-16 code units without splitting a
 * surrogate pair. A naive `text.slice(0, maxChars)` can leave a lone high
 * surrogate at the boundary (e.g. when an emoji straddles the cut), producing
 * an invalid string; this drops that dangling half so callers never emit one.
 */
export function sliceToMaxCharsSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  let cut = text.slice(0, maxChars);
  const lastUnit = cut.charCodeAt(cut.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut;
}

/**
 * Writes `text` to a new file beside `outputPath` and renames it over
 * `outputPath`. The rename replaces whatever entry is at the destination, so a
 * symbolic link planted there is replaced rather than followed to the file it
 * points at, and a write that fails part way leaves the destination as it was.
 * The temporary file is removed on failure.
 */
async function writeReplacing(outputPath: string, text: string): Promise<void> {
  const directory = dirname(outputPath);
  // Appended, not joined: `join` folds `dir/link/..` to `dir` as text, while
  // the rename goes where the file system resolves it, beyond the link, and a
  // rename across file systems fails.
  const separator = directory.endsWith("/") || directory.endsWith(sep) ? "" : sep;
  const temporary = `${directory}${separator}.${basename(outputPath)}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    // "wx" creates the file and refuses any existing entry, a link included.
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
    await rename(temporary, outputPath);
  } catch (caught) {
    await rm(temporary, { force: true });
    throw caught;
  }
}

/**
 * Writes `text` to the caller-supplied `outputFile` (resolved against the
 * working directory when relative) and returns the resolved path. The write
 * replaces the destination entry instead of writing through it (see
 * `writeReplacing`). It is attempted first; only when it fails with ENOENT are
 * the parent directories created recursively and the write retried once, so a
 * path whose parent exists never reaches `mkdir`, which refuses to create a
 * Windows drive root recursively. Any other write failure, and a failure of
 * the directory creation or the retry, is reported as INVALID_INPUT carrying
 * the OS error code.
 */
export async function writeSourceToOutputFile(outputFile: string, text: string): Promise<string> {
  const outputPath = isAbsolute(outputFile)
    ? outputFile
    : resolvePath(outputFile);
  try {
    try {
      await writeReplacing(outputPath, text);
    } catch (firstError) {
      if ((firstError as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw firstError;
      }
      await mkdir(dirname(outputPath), { recursive: true });
      await writeReplacing(outputPath, text);
    }
  } catch (writeError) {
    const errno = (writeError as NodeJS.ErrnoException | undefined)?.code;
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `outputFile "${outputPath}" could not be written (${errno ?? "unknown error"}).`,
      details: { field: "outputFile", value: outputPath, osErrorCode: errno }
    });
  }
  return outputPath;
}
