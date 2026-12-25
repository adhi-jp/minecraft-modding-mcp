import { randomUUID } from "node:crypto";
import { constants, renameSync, rmSync } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { DECOMPILE_SIGNATURE_QUALIFIER } from "../artifact-identity.js";
import { createError, ERROR_CODES } from "../errors.js";
import { digestFile } from "../repo-downloader.js";

export const DEFERRED_SOURCE_INDEX = "source-index-deferred";

/** The OS refused to unlink this snapshot; its owning cache row must survive. */
export class BinarySnapshotRemovalBlockedError extends Error {}

export function binarySnapshotPath(sqlitePath: string, artifactId: string): string | undefined {
  return /^[0-9a-f]{64}$/.test(artifactId) ? join(resolve(sqlitePath) + ".artifact-inputs", `${artifactId}.jar`) : undefined;
}

export function removeBinarySnapshot(sqlitePath: string, artifactId: string): void {
  const path = binarySnapshotPath(sqlitePath, artifactId);
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
      throw new BinarySnapshotRemovalBlockedError(`The binary snapshot is in use or cannot be removed: ${path}`, { cause: error });
    }
    throw error;
  }
}

/** The caller publishes the verified bytes together with their owning cache row. */
export async function withBinarySnapshot(
  sqlitePath: string, artifactId: string, jarPath: string, signature: string,
  register: (path: string, bytes: number, publish: () => void) => void
): Promise<void> {
  const path = binarySnapshotPath(sqlitePath, artifactId);
  if (!path) throw new Error("Expected a content-addressed jar artifact ID.");
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await copyFile(jarPath, temporary, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    const { contentSha256, contentLength } = await digestFile(temporary);
    // Maven coordinates carry the bare digest. Direct jar paths qualify it for decompilation.
    if (signature !== contentSha256 && signature !== `${contentSha256}:${DECOMPILE_SIGNATURE_QUALIFIER}`) {
      throw createError({
        code: ERROR_CODES.ARTIFACT_RESOLUTION_FAILED,
        message: "The binary jar changed during resolution. Retry with the current jar.",
        details: { jarPath }
      });
    }
    register(path, contentLength, () => renameSync(temporary, path));
  } finally {
    await rm(temporary, { force: true });
  }
}
