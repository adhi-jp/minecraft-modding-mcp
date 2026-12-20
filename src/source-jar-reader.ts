import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";

import * as yauzl from "yauzl";
import { createError, ERROR_CODES } from "./errors.js";
import { log } from "./logger.js";
import { isSecureJarEntryPath } from "./path-resolver.js";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

// Test-only instrumentation: counts real jar opens at the single openZipFile
// chokepoint so perf tests can assert N-opens-per-call collapses to 1.
let zipOpenCount = 0;
export function __getZipOpenCount(): number {
  return zipOpenCount;
}
export function __resetZipOpenCount(): void {
  zipOpenCount = 0;
}
// Test-only instrumentation: jar file handles opened and not yet closed, so
// tests can assert that no handle outlives the call that opened it.
let openZipHandleCount = 0;
export function __getOpenZipHandleCount(): number {
  return openZipHandleCount;
}

interface ZipEntry {
  fileName: string;
  uncompressedSize: number;
}

export interface ZipFile {
  readEntry(): void;
  close(): void;
  once(event: "entry", listener: (entry: ZipEntry) => void): this;
  once(event: "end", listener: () => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "close", listener: () => void): this;
  removeListener(event: "entry", listener: (entry: ZipEntry) => void): this;
  removeListener(event: "end", listener: () => void): this;
  removeListener(event: "error", listener: (error: Error) => void): this;
  removeListener(event: "close", listener: () => void): this;
  openReadStream(
    entry: ZipEntry,
    callback: (error: Error | null, stream: Readable | null) => void
  ): void;
}

interface JavaEntryText {
  filePath: string;
  content: string;
}

interface JarEntryText {
  filePath: string;
  content: string;
}

interface CollectMatchedJarEntriesOptions {
  maxBytes?: number;
  maxEntries?: number;
  continueOnError?: boolean;
}

function toErrorMessage(value: unknown): string {
  if (value instanceof Error) {
    return value.message;
  }
  return String(value);
}

export function hasJavaSourceExtension(entryPath: string): boolean {
  const suffix = ".java";
  if (entryPath.length < suffix.length) {
    return false;
  }

  for (let index = 0; index < suffix.length; index += 1) {
    const charCode = entryPath.charCodeAt(entryPath.length - suffix.length + index);
    const normalizedCharCode = charCode >= 65 && charCode <= 90 ? charCode + 32 : charCode;
    if (normalizedCharCode !== suffix.charCodeAt(index)) {
      return false;
    }
  }

  return true;
}

export function openZipFile(jarPath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      jarPath,
      {
        lazyEntries: true,
        autoClose: false
      },
      (error, zipFile) => {
        if (error || !zipFile) {
          reject(new Error(`Failed to read jar "${jarPath}": ${toErrorMessage(error)}`));
          return;
        }
        zipOpenCount += 1;
        openZipHandleCount += 1;
        // yauzl emits "close" once the descriptor itself has been closed.
        zipFile.once("close", () => {
          openZipHandleCount -= 1;
        });
        void bufferCentralDirectory(zipFile).then(() => resolve(zipFile as unknown as ZipFile));
      }
    );
  });
}

/** Largest central directory {@link bufferCentralDirectory} holds in memory; a larger one is walked from the file. */
const MAX_BUFFERED_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;

type PositionalRead = (
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
  callback: (error: Error | null, bytesRead?: number, buffer?: Buffer) => void
) => void;

/**
 * yauzl's lazy walk reads each central directory record with two small
 * positional reads, one thread-pool round trip each: about 68k round trips and
 * 4 s for a 34k-entry client jar. This reads the range from the central
 * directory's start to the end of the file once, through the archive's own
 * reader, and answers every later read that lies wholly inside that range from
 * memory. Local headers and entry data, and any read outside the range, still
 * go to the file through the same reader.
 *
 * yauzl has already located the central directory (EOCD scan, comment-length
 * check and zip64 record included) by the time this runs, so the range start is
 * its own walk cursor. The buffer is a copy of that file range read from the
 * same descriptor, so a read it answers returns the bytes the file holds there;
 * a wrong range could only cost speed. Whenever the range cannot be taken from
 * the archive, exceeds the cap, or the bulk read fails or comes up short, the
 * archive is left exactly as yauzl opened it. The reader keeps owning the
 * descriptor, so `close()` and entry streams behave as before.
 *
 * The copy is held only while it can still serve the walk: when the walk ends,
 * or when the archive closes before it does, the reader gets its own `read`
 * back and the copy is dropped, even if the caller keeps the archive handle.
 */
function bufferCentralDirectory(zipFile: yauzl.ZipFile): Promise<void> {
  const internals = zipFile as unknown as {
    reader?: { read?: unknown };
    readEntryCursor?: unknown;
    fileSize?: unknown;
  };
  const reader = internals.reader;
  const rangeStart = internals.readEntryCursor;
  const fileSize = internals.fileSize;
  if (
    !reader ||
    typeof reader.read !== "function" ||
    typeof rangeStart !== "number" ||
    typeof fileSize !== "number" ||
    !Number.isSafeInteger(rangeStart) ||
    !Number.isSafeInteger(fileSize) ||
    rangeStart < 0 ||
    rangeStart >= fileSize ||
    fileSize - rangeStart > MAX_BUFFERED_CENTRAL_DIRECTORY_BYTES
  ) {
    return Promise.resolve();
  }

  const fileRead = reader.read as PositionalRead;
  const rangeLength = fileSize - rangeStart;
  return new Promise((resolve) => {
    // The only reference to the copy; clearing it releases the memory.
    let buffered: Buffer | undefined;
    const bufferedRead: PositionalRead = function (this: unknown, buffer, offset, length, position, callback) {
      const start = position - rangeStart;
      if (buffered && start >= 0 && start + length <= buffered.length) {
        buffered.copy(buffer, offset, start, start + length);
        // Stay asynchronous, as the file read this replaces is.
        process.nextTick(callback, null, length, buffer);
        return;
      }
      fileRead.call(this, buffer, offset, length, position, callback);
    };
    const release = (): void => {
      buffered = undefined;
      if (reader.read === bufferedRead) {
        reader.read = fileRead;
      }
    };
    const onBulkRead = (error: Error | null, bytesRead?: number): void => {
      if (error || bytesRead !== rangeLength) {
        buffered = undefined;
        resolve();
        return;
      }
      reader.read = bufferedRead;
      zipFile.once("end", release);
      zipFile.once("close", release);
      resolve();
    };
    // An allocation or argument failure only leaves the archive unbuffered; it must never fail or strand the open.
    try {
      // Zero-filled, so even a short read that slipped past the check could not expose stale memory.
      buffered = Buffer.alloc(rangeLength);
      fileRead.call(reader, buffered, 0, rangeLength, rangeStart, onBulkRead);
    } catch {
      buffered = undefined;
      resolve();
    }
  });
}

async function withZipFile<T>(
  jarPath: string,
  action: (zipFile: ZipFile) => Promise<T>,
  deps: JarReaderOpenDeps = {}
): Promise<T> {
  const zipFile = await (deps.openZipFile ?? openZipFile)(jarPath);
  try {
    return await action(zipFile);
  } finally {
    zipFile.close();
  }
}

function readNextEntry(zipFile: ZipFile): Promise<ZipEntry | undefined> {
  return new Promise((resolve, reject) => {
    const onEntry = (entry: ZipEntry): void => {
      cleanup();
      resolve(entry);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(undefined);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      zipFile.removeListener("entry", onEntry);
      zipFile.removeListener("end", onEnd);
      zipFile.removeListener("error", onError);
    };

    zipFile.once("entry", onEntry);
    zipFile.once("end", onEnd);
    zipFile.once("error", onError);
    zipFile.readEntry();
  });
}

/**
 * Which guard refused an oversized entry, and the size it saw:
 * - `declared`: the zip metadata's `uncompressedSize`, read before any byte of
 *   the entry was streamed, so nothing was inflated or buffered.
 * - `observed`: the running total of bytes actually received, i.e. the entry
 *   ran past the budget mid-stream (its declared size was absent or a lie).
 */
type EntryTooLargeSize = {
  bytes: number;
  source: "declared" | "observed";
};

export class EntryTooLargeError extends Error {
  readonly entryPath: string;
  readonly jarPath: string;
  readonly maxBytes: number;
  /** Size that tripped the limit, when the throwing guard knew one. */
  readonly size?: EntryTooLargeSize;

  constructor(entryPath: string, jarPath: string, maxBytes: number, size?: EntryTooLargeSize) {
    super(
      `Entry "${entryPath}" in "${jarPath}" exceeds size limit of ${maxBytes} bytes` +
        (size ? ` (${size.source} size ${size.bytes} bytes)` : "")
    );
    this.name = "EntryTooLargeError";
    this.entryPath = entryPath;
    this.jarPath = jarPath;
    this.maxBytes = maxBytes;
    this.size = size;
  }
}

function readEntryStream(
  zipFile: ZipFile, entry: ZipEntry, jarPath: string, maxBytes?: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(
          new Error(
            `Failed to read entry "${entry.fileName}" from "${jarPath}": ${toErrorMessage(error)}`
          )
        );
        return;
      }

      let settled = false;
      let totalBytes = 0;
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (maxBytes !== undefined && totalBytes > maxBytes) {
          settled = true;
          stream.destroy();
          reject(
            new EntryTooLargeError(entry.fileName, jarPath, maxBytes, {
              bytes: totalBytes,
              source: "observed"
            })
          );
          return;
        }
        chunks.push(buf);
      });
      stream.once("error", (streamError: Error) => {
        // A failed inflate leaves the raw read of the entry paused and holding
        // its reference to the jar's descriptor, which then never closes.
        stream.destroy();
        if (settled) return;
        settled = true;
        reject(
          new Error(
            `Failed to read entry "${entry.fileName}" from "${jarPath}": ${toErrorMessage(streamError)}`
          )
        );
      });
      stream.once("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks));
      });
    });
  });
}

/** Normalizes `entryPath` to forward slashes, rejecting traversal-shaped or absolute paths. */
function normalizeEntryPathOrThrow(jarPath: string, entryPath: string): string {
  const normalizedTargetPath = entryPath.replaceAll("\\", "/");
  if (!isSecureJarEntryPath(normalizedTargetPath)) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Entry path "${normalizedTargetPath}" is not allowed.`,
      details: { jarPath, entryPath: normalizedTargetPath }
    });
  }
  return normalizedTargetPath;
}

function entryNotFoundError(jarPath: string, normalizedTargetPath: string): Error {
  return createError({
    code: ERROR_CODES.SOURCE_NOT_FOUND,
    message: `Entry "${normalizedTargetPath}" was not found in "${jarPath}".`,
    details: { jarPath, entryPath: normalizedTargetPath }
  });
}

export function decodeUtf8OrThrow(contentBuffer: Buffer, jarPath: string, entryPath: string, truncated = false): string {
  try {
    // A streaming decoder holds back an incomplete final character but
    // rejects malformed bytes in the prefix. Never reuse that decoder.
    if (truncated) return new TextDecoder("utf-8", { fatal: true }).decode(contentBuffer, { stream: true });
    return UTF8_DECODER.decode(contentBuffer);
  } catch {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Entry "${entryPath.replaceAll("\\", "/")}" in "${jarPath}" is not valid UTF-8. Only UTF-8 source files are supported.`,
      details: { jarPath, entryPath: entryPath.replaceAll("\\", "/") }
    });
  }
}

export async function listJarEntries(jarPath: string): Promise<string[]> {
  return withZipFile(jarPath, async (zipFile) => {
    const entries: string[] = [];
    while (true) {
      const entry = await readNextEntry(zipFile);
      if (!entry) {
        break;
      }
      entries.push(entry.fileName);
    }
    return entries;
  });
}

export async function listJavaEntries(jarPath: string): Promise<string[]> {
  const entries = await listJarEntries(jarPath);
  return entries.filter((entry) => hasJavaSourceExtension(entry) && isSecureJarEntryPath(entry));
}

export async function hasAnyJarEntry(
  jarPath: string,
  predicate: (entryPath: string) => boolean
): Promise<boolean> {
  return withZipFile(jarPath, async (zipFile) => {
    while (true) {
      const entry = await readNextEntry(zipFile);
      if (!entry) {
        return false;
      }
      if (!isSecureJarEntryPath(entry.fileName)) {
        continue;
      }
      if (predicate(entry.fileName)) {
        return true;
      }
    }
  });
}

/** Root entry in which a Minecraft runtime jar names its own release (`"id": "26.2"`). */
const MINECRAFT_VERSION_JSON_ENTRY = "version.json";
/** Class every Minecraft runtime jar ships, under its Mojang name, from 26.1 on. */
const MINECRAFT_SHARED_CONSTANTS_ENTRY = "net/minecraft/SharedConstants.class";
/** The real file is under 1 KiB; anything far larger is not the file this looks for. */
const MAX_VERSION_JSON_BYTES = 64 * 1024;

/**
 * What an archive walk saw that bears on "is this the Minecraft runtime jar?".
 * Raw observations only: judging them is the resolver's job.
 */
interface MinecraftRuntimeJarSignals {
  hasSharedConstantsClass: boolean;
  /**
   * Text of the root `version.json`; absent when the entry is missing, larger
   * than the bound, unreadable, or not UTF-8.
   */
  versionJsonText?: string;
  /**
   * Set when `version.json` was present and within the bound but reading it
   * failed. The signal is then unknown rather than absent, so the observation
   * is incomplete and must not be kept as the jar's answer.
   */
  versionJsonReadFailed?: true;
}

export interface JavaSourceScan {
  hasJavaSources: boolean;
  /** Set only when the walk reached the end without meeting a `.java` entry. */
  minecraftRuntimeSignals?: MinecraftRuntimeJarSignals;
}

/**
 * `hasAnyJarEntry(jarPath, hasJavaSourceExtension)` that also collects the
 * Minecraft runtime signals on the same walk.
 *
 * A jar without sources is already walked to its last entry to prove it has none,
 * so noting two entry names on the way costs no extra open and no extra pass. The
 * one entry read, `version.json`, uses the handle that is already open. A failure
 * to read it only withholds the signal: it is evidence for a mapping decision, not
 * the archive's verdict, so it never fails the scan. Errors opening or walking the
 * archive propagate exactly as they do from `hasAnyJarEntry`.
 */
export async function scanJarForJavaSources(jarPath: string): Promise<JavaSourceScan> {
  return withZipFile(jarPath, async (zipFile) => {
    let hasSharedConstantsClass = false;
    let versionJsonEntry: ZipEntry | undefined;
    while (true) {
      const entry = await readNextEntry(zipFile);
      if (!entry) {
        break;
      }
      if (!isSecureJarEntryPath(entry.fileName)) {
        continue;
      }
      if (hasJavaSourceExtension(entry.fileName)) {
        return { hasJavaSources: true };
      }
      if (entry.fileName === MINECRAFT_SHARED_CONSTANTS_ENTRY) {
        hasSharedConstantsClass = true;
      } else if (entry.fileName === MINECRAFT_VERSION_JSON_ENTRY) {
        versionJsonEntry = entry;
      }
    }

    let versionJsonText: string | undefined;
    let versionJsonReadFailed = false;
    if (versionJsonEntry && versionJsonEntry.uncompressedSize <= MAX_VERSION_JSON_BYTES) {
      let buffer: Buffer | undefined;
      try {
        buffer = await readEntryStream(zipFile, versionJsonEntry, jarPath, MAX_VERSION_JSON_BYTES);
      } catch {
        versionJsonReadFailed = true;
      }
      if (buffer !== undefined) {
        try {
          versionJsonText = UTF8_DECODER.decode(buffer);
        } catch {
          // Bytes that are not UTF-8 are what the file holds, not a failed read.
          versionJsonText = undefined;
        }
      }
    }
    return {
      hasJavaSources: false,
      minecraftRuntimeSignals: {
        hasSharedConstantsClass,
        ...(versionJsonText !== undefined ? { versionJsonText } : {}),
        ...(versionJsonReadFailed ? { versionJsonReadFailed: true as const } : {})
      }
    };
  });
}

export async function readJarEntryAsUtf8(jarPath: string, entryPath: string): Promise<string> {
  const contentBuffer = await readJarEntryAsBuffer(jarPath, entryPath);
  return decodeUtf8OrThrow(contentBuffer, jarPath, entryPath);
}

/**
 * Reads one entry fully into memory. `maxBytes` bounds that materialization and
 * is enforced TWICE, because the two guards catch different lies:
 *  - before `openReadStream` is reached at all, against the zip metadata's
 *    declared `uncompressedSize` — an accurately-declared huge entry is refused
 *    without inflating or buffering a single byte of it;
 *  - while streaming, by {@link readEntryStream}'s running counter — the
 *    backstop for an entry whose declared size understates what it actually
 *    produces.
 * Both reject with {@link EntryTooLargeError}. Omitting `maxBytes` keeps the
 * historical unbounded behavior for callers that have their own bound.
 */
export async function readJarEntryAsBuffer(
  jarPath: string,
  entryPath: string,
  maxBytes?: number,
  deps: JarReaderOpenDeps = {}
): Promise<Buffer> {
  const normalizedTargetPath = normalizeEntryPathOrThrow(jarPath, entryPath);

  return withZipFile(jarPath, async (zipFile) => {
    while (true) {
      const entry = await readNextEntry(zipFile);
      if (!entry) {
        throw entryNotFoundError(jarPath, normalizedTargetPath);
      }
      if (!isSecureJarEntryPath(entry.fileName)) {
        continue;
      }
      if (entry.fileName !== normalizedTargetPath) {
        continue;
      }
      return readCheckedEntry(zipFile, entry, jarPath, maxBytes);
    }
  }, deps);
}

function readCheckedEntry(zipFile: ZipFile, entry: ZipEntry, jarPath: string, maxBytes?: number): Promise<Buffer> {
  if (maxBytes !== undefined && entry.uncompressedSize > maxBytes) {
    throw new EntryTooLargeError(entry.fileName, jarPath, maxBytes, {
      bytes: entry.uncompressedSize,
      source: "declared"
    });
  }
  return readEntryStream(zipFile, entry, jarPath, maxBytes);
}

export interface CappedJarEntry {
  /** At most the requested byte budget of the entry (empty when maxBytes<=0). */
  buffer: Buffer;
  /** Full uncompressed size from the zip metadata, independent of the cap. */
  entrySize: number;
}

/**
 * Reads at most maxBytes of one entry, reporting the full uncompressed size
 * from the zip metadata. Unlike readJarEntryAsBuffer, an oversized entry is
 * never fully materialized: the stream is destroyed once the budget is
 * exceeded and the collected prefix is returned. maxBytes<=0 skips the read
 * entirely (metadata-only probe).
 */
export async function readJarEntryCapped(
  jarPath: string,
  entryPath: string,
  maxBytes: number
): Promise<CappedJarEntry> {
  const normalizedTargetPath = normalizeEntryPathOrThrow(jarPath, entryPath);

  return withZipFile(jarPath, async (zipFile) => {
    while (true) {
      const entry = await readNextEntry(zipFile);
      if (!entry) {
        throw entryNotFoundError(jarPath, normalizedTargetPath);
      }
      if (!isSecureJarEntryPath(entry.fileName)) {
        continue;
      }
      if (entry.fileName !== normalizedTargetPath) {
        continue;
      }
      const entrySize = entry.uncompressedSize;
      if (maxBytes <= 0) {
        return { buffer: Buffer.alloc(0), entrySize };
      }
      const buffer = await readEntryStreamPrefix(zipFile, entry, jarPath, maxBytes);
      return { buffer: buffer.length > maxBytes ? buffer.slice(0, maxBytes) : buffer, entrySize };
    }
  });
}

/** Like readEntryStream, but resolves with the collected prefix instead of rejecting when the budget is exceeded. */
function readEntryStreamPrefix(
  zipFile: ZipFile,
  entry: ZipEntry,
  jarPath: string,
  maxBytes: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(
          new Error(
            `Failed to read entry "${entry.fileName}" from "${jarPath}": ${toErrorMessage(error)}`
          )
        );
        return;
      }
      let settled = false;
      let totalBytes = 0;
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        chunks.push(buf);
        if (totalBytes >= maxBytes) {
          settled = true;
          stream.destroy();
          resolve(Buffer.concat(chunks));
        }
      });
      stream.once("error", (streamError: Error) => {
        stream.destroy();
        if (settled) return;
        settled = true;
        reject(
          new Error(
            `Failed to read entry "${entry.fileName}" from "${jarPath}": ${toErrorMessage(streamError)}`
          )
        );
      });
      stream.once("end", () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks));
      });
    });
  });
}

export interface JarEntryReader {
  getEntryBuffer(entryPath: string, maxBytes?: number): Promise<Buffer>;
  /**
   * Releases the jar. The descriptor itself closes only once every entry
   * stream has ended, and asynchronously; the promise settles when it has.
   */
  close(): Promise<void>;
}

function closeIndexedZipFile(zipFile: ZipFile): Promise<void> {
  // yauzl forwards its reader's close event but suppresses subsequent error
  // events after a failed directory walk. Observe the reader's own events so
  // a close failure also settles the wait.
  const { reader } = zipFile as ZipFile & { reader?: Pick<EventEmitter, "once" | "removeListener"> };
  const events = reader ?? zipFile;
  return new Promise<void>((resolve) => {
    const onZipError = (): void => {};
    const finish = (): void => {
      events.removeListener("close", finish);
      events.removeListener("error", finish);
      zipFile.removeListener("error", onZipError);
      resolve();
    };
    zipFile.once("error", onZipError);
    events.once("close", finish);
    events.once("error", finish);
    zipFile.close();
  });
}

const JAR_INDEX_ENTRIES_PER_TURN = 512;

function readJarEntryIndex(zipFile: ZipFile): Promise<Map<string, ZipEntry>> {
  return new Promise((resolve, reject) => {
    const index = new Map<string, ZipEntry>();
    let entriesRead = 0;
    let scheduledRead: NodeJS.Immediate | undefined;

    const cleanup = (): void => {
      clearImmediate(scheduledRead);
      zipFile.removeListener("entry", onEntry);
      zipFile.removeListener("end", onEnd);
      zipFile.removeListener("error", onError);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(index);
    };
    const onError = (error: unknown): void => {
      cleanup();
      reject(error);
    };
    const readEntry = (): void => {
      scheduledRead = undefined;
      try {
        zipFile.readEntry();
      } catch (error) {
        onError(error);
      }
    };
    const onEntry = (entry: ZipEntry): void => {
      if (isSecureJarEntryPath(entry.fileName) && !index.has(entry.fileName)) {
        index.set(entry.fileName, entry);
      }
      entriesRead += 1;
      // Buffered reads resolve on nextTick, so yield regularly to let I/O run.
      if (entriesRead % JAR_INDEX_ENTRIES_PER_TURN === 0) {
        scheduledRead = setImmediate(readEntry);
      } else {
        readEntry();
      }
    };

    (zipFile as ZipFile & Pick<EventEmitter, "on">).on("entry", onEntry);
    zipFile.once("end", onEnd);
    zipFile.once("error", onError);
    readEntry();
  });
}

/**
 * Opens a jar ONCE, drains its central directory into a name->entry index, and
 * serves repeated entry reads via O(1) lookup + openReadStream. Use this when a
 * single logical operation reads many entries from the same jar (e.g. walking a
 * class hierarchy) instead of calling {@link readJarEntryAsBuffer} per entry,
 * which re-opens and re-scans the jar each time. Callers MUST close() the reader
 * (in a finally) to release the file descriptor; await it where the handle
 * must be gone before going on. getEntryBuffer throws the same
 * INVALID_INPUT (unsafe path) / SOURCE_NOT_FOUND (missing entry) errors as
 * readJarEntryAsBuffer; duplicate entry names resolve to the first occurrence.
 */
export async function createJarEntryReader(jarPath: string): Promise<JarEntryReader> {
  const zipFile = await openZipFile(jarPath);
  const index = await readJarEntryIndex(zipFile).catch(async (error: unknown) => {
    await closeIndexedZipFile(zipFile).catch(() => undefined);
    throw error;
  });
  let closing: Promise<void> | undefined;

  return {
    async getEntryBuffer(entryPath: string, maxBytes?: number): Promise<Buffer> {
      const normalizedTargetPath = normalizeEntryPathOrThrow(jarPath, entryPath);
      const entry = index.get(normalizedTargetPath);
      if (!entry) {
        throw entryNotFoundError(jarPath, normalizedTargetPath);
      }
      return readCheckedEntry(zipFile, entry, jarPath, maxBytes);
    },
    close(): Promise<void> {
      return closing ??= closeIndexedZipFile(zipFile);
    }
  };
}

export async function collectMatchedJarEntriesAsUtf8(
  jarPath: string,
  predicate: (entryPath: string) => boolean,
  options: CollectMatchedJarEntriesOptions = {}
): Promise<JarEntryText[]> {
  return collectMatchedJarEntries<JarEntryText>(
    jarPath,
    predicate,
    options,
    {},
    (filePath, buffer) => ({ filePath, content: decodeUtf8OrThrow(buffer, jarPath, filePath) })
  );
}

/**
 * Opens the jar once and walks it, reading and converting every safe entry the
 * predicate accepts. A read or conversion failure either aborts the walk or,
 * with `continueOnError`, skips the entry; `maxEntries` counts only successful
 * conversions and is checked before `stopWhen`.
 */
async function collectMatchedJarEntries<T>(
  jarPath: string,
  predicate: (entryPath: string) => boolean,
  options: CollectMatchedJarEntriesOptions & { stopWhen?: (collected: readonly T[]) => boolean },
  deps: JarReaderOpenDeps,
  convert: (filePath: string, buffer: Buffer) => T
): Promise<T[]> {
  return withZipFile(jarPath, async (zipFile) => {
    const entries: T[] = [];
    const maxEntries =
      options.maxEntries == null ? undefined : Math.max(1, Math.trunc(options.maxEntries));
    while (true) {
      const entry = await readNextEntry(zipFile);
      if (!entry) {
        return entries;
      }
      if (!isSecureJarEntryPath(entry.fileName)) {
        continue;
      }
      if (!predicate(entry.fileName)) {
        continue;
      }

      try {
        const contentBuffer = await readEntryStream(zipFile, entry, jarPath, options.maxBytes);
        entries.push(convert(entry.fileName, contentBuffer));
        if (maxEntries != null && entries.length >= maxEntries) {
          return entries;
        }
        if (options.stopWhen?.(entries)) {
          return entries;
        }
      } catch (error) {
        if (!options.continueOnError) {
          throw error;
        }
      }
    }
  }, deps);
}

interface JarEntryBuffer {
  filePath: string;
  content: Buffer;
}

/**
 * Seam for injecting the jar-open primitive so callers/tests can count opens.
 * Defaults to the module-level {@link openZipFile}.
 */
export interface JarReaderOpenDeps {
  openZipFile?: (jarPath: string) => Promise<ZipFile>;
}

interface CollectMatchedJarEntriesAsBuffersOptions extends CollectMatchedJarEntriesOptions {
  /**
   * Checked only after an entry has been SUCCESSFULLY read and pushed onto the
   * result (the success path), with the result array so far; returning true
   * stops the walk immediately, alongside `maxEntries` (whichever triggers
   * first). Unlike a predicate — which runs before a read is even attempted —
   * this lets a caller implement a stop condition that depends on which reads
   * actually succeeded, e.g. "stop once every distinct wanted name has at
   * least one successful read", so one unreadable copy of a duplicate-named
   * entry (with `continueOnError: true`) does not block a later readable copy
   * of the same name from ever being tried.
   */
  stopWhen?: (collected: readonly JarEntryBuffer[]) => boolean;
}

/**
 * Raw-buffer counterpart of {@link collectMatchedJarEntriesAsUtf8}: opens the jar
 * ONCE and returns the matched entries as raw Buffers (no UTF-8 decode), so binary
 * inputs like `.class` bytes survive intact. Used to avoid re-opening the jar per
 * sampled entry. Mirrors the sibling's maxBytes/maxEntries/continueOnError semantics
 * and its finally-close, but takes an injectable open seam for open-count assertions.
 */
export async function collectMatchedJarEntriesAsBuffers(
  jarPath: string,
  predicate: (entryPath: string) => boolean,
  options: CollectMatchedJarEntriesAsBuffersOptions = {},
  deps: JarReaderOpenDeps = {}
): Promise<JarEntryBuffer[]> {
  return collectMatchedJarEntries<JarEntryBuffer>(
    jarPath,
    predicate,
    options,
    deps,
    (filePath, content) => ({ filePath, content })
  );
}

// Bound read-ahead by the actual streaming limit, never by sizes claimed in
// the ZIP directory. Unbounded or very large entries are read one at a time.
const MAX_JAVA_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_JAVA_BATCH_FILES = 8;

export async function* iterateJavaEntriesAsUtf8(
  jarPath: string, maxBytes?: number
): AsyncGenerator<JavaEntryText> {
  const batchSize = maxBytes !== undefined && maxBytes > 0
    ? Math.max(1, Math.min(MAX_JAVA_BATCH_FILES, Math.floor(MAX_JAVA_BATCH_BYTES / maxBytes)))
    : 1;
  const zipFile = await openZipFile(jarPath);
  try {
    while (true) {
      const batch: ZipEntry[] = [];
      let directoryError: unknown;
      try {
        while (batch.length < batchSize) {
          const entry = await readNextEntry(zipFile);
          if (!entry) break;
          if (hasJavaSourceExtension(entry.fileName) && isSecureJarEntryPath(entry.fileName)) {
            batch.push(entry);
          }
        }
      } catch (error) {
        directoryError = error;
      }

      // Settle all streams before yielding so an early return leaves no work
      // outstanding. Report failures in archive order, after any valid prefix.
      const reads = await Promise.allSettled(batch.map((entry) => readEntryStream(zipFile, entry, jarPath, maxBytes)));
      for (const [index, read] of reads.entries()) {
        const filePath = batch[index]!.fileName;
        if (read.status === "rejected") {
          if (!(read.reason instanceof EntryTooLargeError)) throw read.reason;
          log("warn", "source_jar.entry_too_large", { jarPath, entryPath: filePath, maxBytes });
          continue;
        }
        yield { filePath, content: decodeUtf8OrThrow(read.value, jarPath, filePath) };
      }
      if (directoryError) throw directoryError;
      if (batch.length < batchSize) break;
    }
  } finally {
    zipFile.close();
  }
}

function countMatches(input: string, pattern: RegExp): number {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);
  let count = 0;
  while (globalPattern.exec(input)) {
    count += 1;
  }
  return count;
}

export async function detectFabricLikeInputNamespace(
  inputJar: string,
  deps: JarReaderOpenDeps = {}
): Promise<{ fromNamespace: "intermediary" | "mojang"; warnings: string[] }> {
  const warnings: string[] = [];
  const classEntries = (await listJarEntries(inputJar))
    .filter((entry) => entry.endsWith(".class"))
    .slice(0, 24);

  if (classEntries.length === 0) {
    warnings.push("Could not inspect class entries to detect input mapping; assuming intermediary.");
    return {
      fromNamespace: "intermediary",
      warnings
    };
  }

  // Read all sampled class entries in a SINGLE jar open instead of re-opening the
  // jar once per entry. The sample set and latin1 decode are unchanged, so scores —
  // and therefore the detected namespace — are identical. The walk stops as soon
  // as every sampled entry has been found instead of always scanning the rest of
  // the jar.
  //
  // The predicate only checks name membership (not distinctness), so a readable
  // duplicate-named entry can still be pushed. Stopping is instead driven by
  // `stopWhen`, which runs only in the SUCCESS path (after a read has actually
  // completed) and tracks distinct COLLECTED names there — not in the predicate,
  // which runs before a read is attempted. A predicate-based dedup would mark a
  // name "collected" optimistically before knowing whether its read succeeds; if
  // the first copy of a duplicate name is unreadable (with `continueOnError:
  // true`), that would permanently block a later, readable copy of the same name
  // from ever being tried. The walk still stops once every distinct sampled name
  // has at least one successful read, or the jar is exhausted.
  const sampleSet = new Set(classEntries);
  const collectedNames = new Set<string>();
  const matched = await collectMatchedJarEntriesAsBuffers(
    inputJar,
    (name) => sampleSet.has(name),
    {
      continueOnError: true,
      stopWhen: (collected) => {
        collectedNames.add(collected[collected.length - 1]!.filePath);
        return collectedNames.size >= sampleSet.size;
      }
    },
    deps
  );

  // A readable duplicate of an already-collected name can still have been
  // pushed above (the predicate does not dedupe); keep only the first
  // successfully-read copy of each distinct name so each sampled class
  // contributes to the score exactly once.
  const seenForScoring = new Set<string>();
  let mojangScore = 0;
  let intermediaryScore = 0;
  for (const { filePath, content } of matched) {
    if (seenForScoring.has(filePath)) {
      continue;
    }
    seenForScoring.add(filePath);
    const text = content.toString("latin1");
    mojangScore += countMatches(
      text,
      /net\/minecraft\/(?:advancements|client|commands|core|data|gametest|nbt|network|recipe|resources|server|sounds|stats|tags|util|world)\//g
    ) * 3;
    intermediaryScore += countMatches(text, /net\/minecraft\/class_\d+/g) * 3;
    intermediaryScore += countMatches(text, /\b(?:method|field)_\d+\b/g);
  }

  if (mojangScore > intermediaryScore && mojangScore > 0) {
    return {
      fromNamespace: "mojang",
      warnings
    };
  }
  if (intermediaryScore > mojangScore && intermediaryScore > 0) {
    return {
      fromNamespace: "intermediary",
      warnings
    };
  }

  warnings.push(
    "Could not confidently detect whether the input jar uses intermediary or mojang names; assuming intermediary."
  );
  return {
    fromNamespace: "intermediary",
    warnings
  };
}
