import { access, constants, lstat, mkdir, open, readFile, rm, type FileHandle } from "node:fs/promises";
import { mkdirSync, rmSync, type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join, relative, resolve, sep } from "node:path";

import fastGlob from "fast-glob";

import { mapWithConcurrencyLimit } from "../concurrency.js";
import { createError, ERROR_CODES, isAppError } from "../errors.js";
import { javaRunner } from "../java-process.js";
import { log } from "../logger.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_MEMORY_MB = 4_096;
const DECOMPILED_JAVA_READ_CONCURRENCY = 8;
const DECOMPILE_COMPLETE_MARKER = ".decompile-complete";

const VINEFLOWER_FLAG_PROFILES: ReadonlyArray<{ label: string; flags: string[] }> = [
  { label: "default", flags: ["-din=1", "-rbr=1", "-dgs=1"] },
  { label: "relaxed", flags: ["-din=1", "-rbr=0", "-dgs=0"] },
  { label: "safe",    flags: ["-din=0", "-rbr=0", "-dgs=0"] },
];

interface DecompileResult<T = { filePath: string; content: string }> {
  outputDir: string;
  completionIdentity: string;
  javaFiles: T[];
  decompileProfile?: string;
}

interface DecompileBinaryOptions {
  vineflowerJarPath?: string;
  timeoutMs?: number;
  maxMemoryMb?: number;
  signature?: string;
  /** Original binary path for a verified snapshot of the same artifact. */
  cacheKeyPath?: string;
  artifactIdCandidate?: string;
}

function emitDecompileLog(event: string, details: Record<string, unknown>): void {
  log(event === "decompile.error" ? "error" : "info", event, details);
}

function extractStderrTail(error: unknown): string | undefined {
  if (!isAppError(error)) {
    return undefined;
  }

  const tail = error.details?.stderrTail;
  return typeof tail === "string" ? tail : undefined;
}

function normalizeBinaryJarPath(binaryJarPath: string): string {
  const normalized = binaryJarPath.trim();
  if (!normalized.toLowerCase().endsWith(".jar")) {
    throw createError({
      code: ERROR_CODES.DECOMPILER_UNAVAILABLE,
      message: "binaryJarPath must point to a .jar file.",
      details: { binaryJarPath }
    });
  }
  return normalized;
}

function normalizeOutputPath(root: string, childPath: string): string {
  return relative(root, childPath).split(sep).join("/");
}

async function assertVineflowerAvailable(vineflowerJarPath: string): Promise<void> {
  try {
    await access(vineflowerJarPath, constants.F_OK | constants.R_OK);
  } catch {
    throw createError({
      code: ERROR_CODES.DECOMPILER_UNAVAILABLE,
      message: "Vineflower jar is not available.",
      details: { vineflowerJarPath }
    });
  }
}

async function collectJavaFiles(baseDir: string): Promise<string[]> {
  return (await fastGlob.glob("**/*.java", { cwd: baseDir, onlyFiles: true }))
    .sort((left, right) => left.localeCompare(right));
}

async function readJavaFiles(
  outputDir: string,
  javaFileNames: string[]
): Promise<DecompileResult["javaFiles"]> {
  return mapWithConcurrencyLimit(
    javaFileNames,
    DECOMPILED_JAVA_READ_CONCURRENCY,
    async (candidate) => {
      const abs = join(outputDir, candidate);
      return {
        filePath: normalizeOutputPath(outputDir, abs),
        content: await readFile(abs, "utf8")
      };
    }
  );
}

function decompileOutputDir(cacheDir: string, binaryJarPath: string, signature: string): string {
  const digest = createHash("sha256").update(binaryJarPath).update(signature).digest("hex");
  return join(cacheDir, "decompiled", digest);
}

function completionMarkerPath(outputDir: string): string {
  return join(outputDir, DECOMPILE_COMPLETE_MARKER);
}

function markerIdentity(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

function isMissingOutput(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function getDecompileCompletionIdentity(outputDir: string): Promise<string | undefined> {
  try {
    const stats = await lstat(completionMarkerPath(outputDir), { bigint: true });
    return stats.isFile() && stats.size > 0n ? markerIdentity(stats) : undefined;
  } catch (error) {
    if (isMissingOutput(error)) return undefined;
    throw error;
  }
}

/** Remove one selected file and invalidate the completed output it belonged to. */
export async function deleteDecompiledFile(cacheDir: string, filePath: string): Promise<void> {
  const cacheRoot = join(cacheDir, "decompiled");
  const [digest, ...sourcePath] = relative(cacheRoot, filePath).split(sep);
  if (digest && /^[a-f0-9]{64}$/.test(digest) && sourcePath.length > 0 && filePath.endsWith(".java")) {
    const marker = completionMarkerPath(join(cacheRoot, digest));
    // Invalidate before deleting in case the source is writable but its
    // marker is not. Invalidate again if a worker completed in the meantime.
    await rm(marker, { force: true });
    await rm(filePath, { force: true });
    await rm(marker, { force: true });
    return;
  }
  await rm(filePath, { force: true });
}

function clearOutputDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

async function runVineflower(
  vineflowerJarPath: string,
  binaryJarPath: string,
  outputDir: string,
  timeoutMs: number,
  maxMemoryMb: number,
  flags: string[] = VINEFLOWER_FLAG_PROFILES[0].flags
): Promise<void> {
  const result = await javaRunner.run({
    jarPath: vineflowerJarPath,
    args: [...flags, binaryJarPath, outputDir],
    timeoutMs,
    maxMemoryMb,
    normalizePathArgs: true
  });

  if (result.exitCode !== 0) {
    throw createError({
      code: ERROR_CODES.DECOMPILER_FAILED,
      message: `Vineflower exited with code ${result.exitCode}.`,
      details: {
        binaryJarPath,
        outputDir,
        exitCode: result.exitCode,
        stdoutTail: result.stdoutTail,
        stderrTail: result.stderrTail
      }
    });
  }
}

export function decompileBinaryJar(
  binaryJarPath: string,
  cacheDir: string,
  options?: DecompileBinaryOptions
): Promise<DecompileResult> {
  return decompileWithReader(binaryJarPath, cacheDir, options, readJavaFiles);
}

/** Mod tools select the files they need and read those bodies themselves. */
export function listDecompiledJavaFiles(
  binaryJarPath: string,
  cacheDir: string,
  options: DecompileBinaryOptions
): Promise<DecompileResult<string>> {
  return decompileWithReader(binaryJarPath, cacheDir, options, async (_dir, names) => names);
}

// Indexing and mod searches can reach the same directory concurrently.
// A second caller must check the completion marker after the first finishes
// so it cannot clear an active writer's output. Each keeps its own reader,
// timeout and retry policy, including after a failed attempt.
const pendingOutputs = new Map<string, Promise<unknown>>();

async function decompileWithReader<T>(
  binaryJarPath: string,
  cacheDir: string,
  options: DecompileBinaryOptions | undefined,
  readFiles: (dir: string, names: string[]) => Promise<T[]>
): Promise<DecompileResult<T>> {
  const normalized = normalizeBinaryJarPath(binaryJarPath);
  const outputDir = decompileOutputDir(cacheDir, options?.cacheKeyPath ?? normalized, options?.signature ?? basename(normalized));
  const key = resolve(outputDir);
  const previous = pendingOutputs.get(key);
  const run = () => prepareDecompiledFiles(normalized, outputDir, options, readFiles);
  const pending = previous ? previous.then(run, run) : run();
  pendingOutputs.set(key, pending);
  try {
    return await pending;
  } finally {
    if (pendingOutputs.get(key) === pending) pendingOutputs.delete(key);
  }
}

async function prepareDecompiledFiles<T>(
  normalizedBinaryJarPath: string,
  outputDir: string,
  options: DecompileBinaryOptions | undefined,
  readFiles: (dir: string, names: string[]) => Promise<T[]>
): Promise<DecompileResult<T>> {
  if (!options?.vineflowerJarPath) {
    throw createError({
      code: ERROR_CODES.DECOMPILER_UNAVAILABLE,
      message: "Vineflower JAR path was not resolved. Set MCP_VINEFLOWER_JAR_PATH or ensure auto-download can reach GitHub."
    });
  }

  const startedAt = performance.now();
  emitDecompileLog("decompile.start", {
    binaryJarPath: normalizedBinaryJarPath,
    artifactIdCandidate: options.artifactIdCandidate
  });

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxMemoryMb = options.maxMemoryMb ?? DEFAULT_MAX_MEMORY_MB;

  try {
    await mkdir(outputDir, { recursive: true });

    const completionIdentity = await getDecompileCompletionIdentity(outputDir);
    if (completionIdentity !== undefined) {
      try {
        const existingJavaFiles = await collectJavaFiles(outputDir);
        if (existingJavaFiles.length > 0) {
          const results = await readFiles(outputDir, existingJavaFiles);
          if (await getDecompileCompletionIdentity(outputDir) === completionIdentity) {
            emitDecompileLog("decompile.done", {
              durationMs: Math.round(performance.now() - startedAt),
              artifactIdCandidate: options.artifactIdCandidate,
              javaFileCount: results.length
            });
            return { outputDir, completionIdentity, javaFiles: results };
          }
        }
      } catch (error) {
        if (!isMissingOutput(error)) throw error;
      }
    }

    await assertVineflowerAvailable(options.vineflowerJarPath);
    await javaRunner.assertAvailable();

    const profilesAttempted: string[] = [];
    let lastDecompileError: unknown;

    for (const profile of VINEFLOWER_FLAG_PROFILES) {
      profilesAttempted.push(profile.label);
      let marker: FileHandle | undefined;
      try {
        if (profilesAttempted.length > 1) {
          emitDecompileLog("decompile.retry", {
            binaryJarPath: normalizedBinaryJarPath,
            profile: profile.label,
            attempt: profilesAttempted.length
          });
        }

        clearOutputDir(outputDir);
        // An empty marker is never a cache hit. If a deleter unlinks it
        // during this run, writing through the handle cannot recreate it.
        marker = await open(completionMarkerPath(outputDir), "wx");
        await runVineflower(
          options.vineflowerJarPath,
          normalizedBinaryJarPath,
          outputDir,
          timeoutMs,
          maxMemoryMb,
          profile.flags
        );
        const javaFileNames = await collectJavaFiles(outputDir);
        if (javaFileNames.length === 0) {
          throw createError({
            code: ERROR_CODES.DECOMPILER_FAILED,
            message: "No Java files were produced by decompilation.",
            details: {
              binaryJarPath: normalizedBinaryJarPath,
              outputDir,
              producedJavaCount: 0,
              profile: profile.label
            }
          });
        }

        const javaFiles = await readFiles(outputDir, javaFileNames);

        await marker.writeFile(profile.label, "utf8");
        const completionIdentity = markerIdentity(await marker.stat({ bigint: true }));

        emitDecompileLog("decompile.done", {
          durationMs: Math.round(performance.now() - startedAt),
          artifactIdCandidate: options.artifactIdCandidate,
          javaFileCount: javaFiles.length,
          profile: profile.label
        });

        return {
          outputDir,
          completionIdentity,
          javaFiles,
          decompileProfile: profile.label
        };
      } catch (retryError) {
        if (isAppError(retryError) && retryError.code !== ERROR_CODES.DECOMPILER_FAILED) {
          throw retryError;
        }
        lastDecompileError = retryError;
      } finally {
        await marker?.close();
      }
    }

    throw isAppError(lastDecompileError)
      ? createError({
          code: ERROR_CODES.DECOMPILER_FAILED,
          message: `Decompilation failed after trying all flag profiles.`,
          details: {
            binaryJarPath: normalizedBinaryJarPath,
            outputDir,
            profilesAttempted,
            stderrTail: extractStderrTail(lastDecompileError)
          }
        })
      : lastDecompileError;
  } catch (error) {
    emitDecompileLog("decompile.error", {
      durationMs: Math.round(performance.now() - startedAt),
      binaryJarPath: normalizedBinaryJarPath,
      artifactIdCandidate: options.artifactIdCandidate,
      code: isAppError(error) ? error.code : ERROR_CODES.DECOMPILER_FAILED,
      stderrTail: extractStderrTail(error)
    });
    throw error;
  }
}
