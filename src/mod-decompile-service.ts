import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { DECOMPILE_SIGNATURE_QUALIFIER, jarArtifactIdentity } from "./artifact-identity.js";
import { createError, ERROR_CODES } from "./errors.js";
import { log } from "./logger.js";
import { getDecompileCompletionIdentity, listDecompiledJavaFiles } from "./decompiler/vineflower.js";
import { resolveVineflowerJar } from "./vineflower-resolver.js";
import { analyzeModJar, type ModAnalysisResult } from "./mod-analyzer.js";
import { validateAndNormalizeJarPath } from "./path-resolver.js";
import { sliceToMaxCharsSafe, writeSourceToOutputFile } from "./text-truncate.js";
import { sourcePathToFqcn } from "./source/shared-utils.js";
import type { Config } from "./types.js";

export type DecompileModJarInput = {
  jarPath: string;
  className?: string;
  includeFiles?: boolean;
  maxFiles?: number;
};

export type DecompileModJarOutput = {
  modId: string;
  modName?: string;
  modVersion?: string;
  loader: string;
  outputDir: string;
  fileCount: number;
  files?: string[];
  returnedFileCount?: number;
  filesTruncated?: boolean;
  filesOmitted?: boolean;
  source?: {
    className: string;
    content: string;
    totalLines: number;
  };
  warnings: string[];
};

export type GetModClassSourceInput = {
  jarPath: string;
  className: string;
  maxLines?: number;
  maxChars?: number;
  outputFile?: string;
};

export type GetModClassSourceOutput = {
  className: string;
  content: string;
  totalLines: number;
  truncated?: boolean;
  charsTruncated?: boolean;
  outputFilePath?: string;
  modId?: string;
  warnings: string[];
};

const DECOMPILE_TIMEOUT_MS = 300_000;

type CachedDecompilation = {
  outputDir: string;
  files: string[];
  analysis: ModAnalysisResult;
  completionIdentity: string;
};

function classNameToFilePath(className: string): string {
  return className.replaceAll(".", "/") + ".java";
}

function clampPositiveInt(value: number | undefined): number | undefined {
  if (!Number.isFinite(value) || value == null) {
    return undefined;
  }
  return Math.max(1, Math.trunc(value));
}

export class ModDecompileService {
  /** Read by the mod search, which shares this service's content limit. */
  readonly config: Config;
  // Cache: unremapped binary artifact ID → decompiled output dir + file list
  private readonly decompileCache = new Map<string, CachedDecompilation>();
  private readonly inflightDecompiles = new Map<string, Promise<CachedDecompilation>>();

  constructor(config: Config) {
    this.config = config;
  }

  async decompileModJar(input: DecompileModJarInput): Promise<DecompileModJarOutput> {
    const jarPath = validateAndNormalizeJarPath(input.jarPath);

    const warnings: string[] = [];
    const { outputDir, files, analysis } = await this.ensureDecompiled(jarPath, warnings);
    const includeFiles = input.includeFiles ?? true;
    const maxFiles = clampPositiveInt(input.maxFiles);

    let sourceResult: DecompileModJarOutput["source"];
    if (input.className) {
      const targetFile = classNameToFilePath(input.className);
      const matched = files.find(
        (f) => f === targetFile || f.endsWith(`/${targetFile}`) || f === input.className
      );
      if (matched) {
        const content = await readFile(join(outputDir, matched), "utf8");
        sourceResult = {
          className: sourcePathToFqcn(matched),
          content,
          totalLines: content.split("\n").length
        };
      } else {
        warnings.push(
          `Class "${input.className}" not found in decompiled output. Use the files list to find available classes.`
        );
      }
    }

    let returnedFiles: string[] | undefined;
    let returnedFileCount: number | undefined;
    let filesTruncated: boolean | undefined;
    let filesOmitted: boolean | undefined;
    if (!input.className) {
      const classNames = files.map(sourcePathToFqcn);
      if (!includeFiles) {
        returnedFileCount = 0;
        filesOmitted = true;
      } else {
        const limitedFiles =
          maxFiles != null && classNames.length > maxFiles
            ? classNames.slice(0, maxFiles)
            : classNames;
        returnedFiles = limitedFiles;
        returnedFileCount = limitedFiles.length;
        filesTruncated = limitedFiles.length < classNames.length || undefined;
      }
    }

    return {
      modId: analysis.modId ?? "unknown",
      modName: analysis.modName,
      modVersion: analysis.modVersion,
      loader: analysis.loader,
      outputDir,
      fileCount: files.length,
      files: returnedFiles,
      returnedFileCount,
      filesTruncated,
      filesOmitted,
      source: sourceResult,
      warnings
    };
  }

  async getModClassSource(input: GetModClassSourceInput): Promise<GetModClassSourceOutput> {
    const jarPath = validateAndNormalizeJarPath(input.jarPath);
    const className = input.className.trim();
    if (!className) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "className must be non-empty."
      });
    }

    const warnings: string[] = [];
    const { outputDir, files, analysis } = await this.ensureDecompiled(jarPath, warnings);

    const targetFile = classNameToFilePath(className);
    const matched = files.find(
      (f) => f === targetFile || f.endsWith(`/${targetFile}`)
    );

    if (!matched) {
      throw createError({
        code: ERROR_CODES.CLASS_NOT_FOUND,
        message: `Class "${className}" not found in decompiled mod JAR.`,
        details: { className, jarPath, availableCount: files.length }
      });
    }

    const fullContent = await readFile(join(outputDir, matched), "utf8");
    const totalLines = fullContent.split("\n").length;
    let content = fullContent;
    let truncated: boolean | undefined;
    let charsTruncated: boolean | undefined;
    let outputFilePath: string | undefined;

    // Apply maxLines truncation
    if (input.maxLines != null && input.maxLines > 0) {
      const lines = content.split("\n");
      if (lines.length > input.maxLines) {
        content = lines.slice(0, input.maxLines).join("\n");
        truncated = true;
      }
    }

    // Apply maxChars truncation
    if (input.maxChars != null && input.maxChars > 0 && content.length > input.maxChars) {
      content = sliceToMaxCharsSafe(content, input.maxChars);
      charsTruncated = true;
      truncated = true;
    }

    // Write to outputFile if specified (after maxLines/maxChars truncation, if any)
    if (input.outputFile) {
      const outPath = await writeSourceToOutputFile(input.outputFile, content);
      outputFilePath = outPath;
      content = `[Written to ${outPath}]`;
    }

    return {
      className: sourcePathToFqcn(matched),
      content,
      totalLines,
      truncated,
      charsTruncated,
      outputFilePath,
      modId: analysis.modId,
      warnings
    };
  }

  private async ensureDecompiled(
    jarPath: string,
    warnings: string[]
  ): Promise<CachedDecompilation> {
    // Share the source indexer's output for the very same unremapped bytes.
    // Companion sources and remapped binaries have separate identities.
    const { artifactId: cacheKey } = await jarArtifactIdentity(jarPath, {
      signatureQualifier: DECOMPILE_SIGNATURE_QUALIFIER
    });
    const existingDecompile = this.inflightDecompiles.get(cacheKey);
    if (existingDecompile) {
      return existingDecompile;
    }

    const decompilePromise = this.decompileAndCache(jarPath, cacheKey, warnings);
    this.inflightDecompiles.set(cacheKey, decompilePromise);

    try {
      return await decompilePromise;
    } finally {
      this.inflightDecompiles.delete(cacheKey);
    }
  }

  private async decompileAndCache(
    jarPath: string,
    cacheKey: string,
    warnings: string[]
  ): Promise<CachedDecompilation> {
    const cached = this.decompileCache.get(cacheKey);
    if (cached) {
      if (await getDecompileCompletionIdentity(cached.outputDir) === cached.completionIdentity) {
        // Another jar may have pushed this entry out while the stat was in flight.
        if (this.decompileCache.delete(cacheKey)) this.decompileCache.set(cacheKey, cached);
        return cached;
      }
      this.decompileCache.delete(cacheKey);
    }

    log("info", "mod-decompile.start", { jarPath });
    const startedAt = performance.now();

    // Analyze mod metadata
    let analysis: ModAnalysisResult;
    try {
      analysis = await analyzeModJar(jarPath, { includeClasses: false });
    } catch {
      analysis = {
        loader: "unknown",
        jarKind: "binary",
        classCount: 0
      };
      warnings.push("Could not extract mod metadata from JAR.");
    }

    // Resolve Vineflower
    const vineflowerPath = await resolveVineflowerJar(
      this.config.cacheDir,
      this.config.vineflowerJarPath
    );

    // Decompile
    const decompileResult = await listDecompiledJavaFiles(jarPath, this.config.cacheDir, {
      vineflowerJarPath: vineflowerPath,
      timeoutMs: DECOMPILE_TIMEOUT_MS,
      maxMemoryMb: this.config.decompileMaxMemoryMb,
      signature: cacheKey
    });

    const files = decompileResult.javaFiles;
    const result = {
      outputDir: decompileResult.outputDir,
      completionIdentity: decompileResult.completionIdentity,
      files,
      analysis
    };

    this.decompileCache.set(cacheKey, result);

    // Trim cache
    while (this.decompileCache.size > 8) {
      const oldest = this.decompileCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.decompileCache.delete(oldest);
    }

    log("info", "mod-decompile.done", {
      jarPath,
      fileCount: files.length,
      durationMs: Math.round(performance.now() - startedAt)
    });

    return result;
  }
}
