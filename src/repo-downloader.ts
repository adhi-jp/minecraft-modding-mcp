import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createError, ERROR_CODES, isAppError } from "./errors.js";
import { computeFileSha1 } from "./hash.js";

/**
 * Identity versus freshness.
 *
 * Everything {@link resolveCachedDownload} parks in the URL-keyed downloads
 * cache is identified by a sha256 of its bytes, recorded in the `.cache.json`
 * sidecar beside the file. HTTP validators (ETag / Last-Modified) are
 * *freshness* data only: a CDN swap or a repository migration rotates them
 * while the bytes stay byte-identical, so a validator must never leak into an
 * artifact id.
 *
 * That claim is scoped to this entry point, not to the `downloads/` directory.
 * Callers that reach for raw {@link downloadToCache} - the version service's
 * Mojang jars, the mapping service's mapping archives - park files under the
 * same root and write no sidecar: a Mojang artifact already carries an upstream
 * SHA-1 contract. They are a different cache layer, not a migration this module
 * is waiting on.
 *
 * Every artifactId `src/artifact-identity.ts` composes, in both of its id
 * spaces, is built on a sha256 of the bytes of the file it names - see
 * `contentSignature` there, which reuses {@link digestFile} to get it. That
 * covers artifacts on local disk outside the cache entirely (`~/.m2`, the
 * Gradle module cache) and a jar or a Minecraft version the caller names
 * directly.
 */

export interface DownloadResult {
  ok: boolean;
  statusCode?: number;
  /**
   * True only for an HTTP 304 answer to a conditional request. `ok` stays false
   * because no bytes were written; callers that send no validators can never
   * observe it.
   */
  notModified?: boolean;
  /** True when a nonempty response failed checksum verification. No bytes were published. */
  checksumMismatch?: boolean;
  /** The temporary file's digest when it failed verification against an upstream SHA-1. */
  actualSha1?: string;
  etag?: string;
  lastModified?: string;
  contentLength?: number;
  path?: string;
}

interface DownloadOptions {
  /**
   * Longest wait, in milliseconds, for the response and then for each next
   * chunk of the body. A transfer that keeps delivering data has no overall
   * time limit.
   */
  timeoutMs?: number;
  /**
   * The environment setting that governs `timeoutMs` for this caller. A
   * timeout reply names it in `details.nextAction`; a caller with a fixed
   * timeout leaves it unset, so the reply names nothing a user cannot change.
   */
  timeoutSetting?: string;
  /** Makes `timeoutMs` limit each attempt as a whole, so that a body that trickles without end still stops. */
  limitWholeAttempt?: boolean;
  retries?: number;
  /**
   * No further attempt starts once this much time has passed since the first
   * one, and a pause that would end later ends the call at once.
   */
  retryWindowMs?: number;
  fetchFn?: typeof fetch;
  /**
   * Extra request headers, e.g. the conditional validators of a revalidation.
   * {@link downloadToCache} sends them exactly as given.
   */
  requestHeaders?: Record<string, string>;
  /**
   * Ceiling on the bytes a single transfer may write, defaulting to
   * {@link loadMaxDownloadBytes}. Exceeding it throws `ERR_LIMIT_EXCEEDED`
   * rather than returning a failed result, because a breach is a refusal to
   * transfer rather than an answer from the repository - and it is never
   * retried.
   */
  maxBytes?: number;
  /** Verify the temporary file against this SHA-256 before replacing the cache entry. */
  expectedSha256?: string;
  /** Verify the temporary file against the SHA-1 declared in Mojang version metadata. */
  expectedSha1?: string;
}

/**
 * How a cached download may be reused.
 *
 * - `"immutable"`: the bytes behind the URL can never change, so a cached file
 *   is authoritative and no request is made.
 * - `"revalidate"`: the bytes may change, so a cached file is confirmed with a
 *   conditional request before it is reused.
 */
export type CacheFreshness = "immutable" | "revalidate";

/**
 * Where the bytes of a successful {@link resolveCachedDownload} came from.
 *
 * - `"downloaded"`: written by this call.
 * - `"hit"`: served from cache with no request at all (an immutable url).
 * - `"revalidated"`: the repository confirmed the cached bytes with a 304.
 * - `"stale"`: revalidation failed *transiently* - the request threw, the
 *   repository answered 5xx, or we were rate limited - and the cached bytes
 *   were served anyway. Byte for byte they are as good as a `"hit"`, but
 *   nothing confirmed them on this call, which is exactly the difference a
 *   caller reporting freshness (or a test pinning the fallback) needs to see.
 *   A *definitive* rejection never lands here: see
 *   {@link DEFINITIVE_REJECTION_STATUS_CODES}.
 */
type DownloadCacheStatus = "downloaded" | "hit" | "revalidated" | "stale";

interface CachedDownloadSuccess {
  ok: true;
  cacheStatus: DownloadCacheStatus;
  statusCode?: number;
  /** The cached file. Always present on success, cache hit or not. */
  path: string;
  /** The real on-disk byte count. Never a Content-Length header value. */
  contentLength: number;
  /** sha256 of the bytes on disk. The identity of this artifact. */
  contentSha256: string;
  /** Freshness data only. Never feed this into an identity hash. */
  etag?: string;
  /** Freshness data only. Never feed this into an identity hash. */
  lastModified?: string;
}

interface CachedDownloadFailure {
  ok: false;
  statusCode?: number;
  etag?: string;
  lastModified?: string;
  contentLength?: number;
}

/**
 * The result of a cache-aware download. The success arm carries `path`,
 * `contentLength` and `contentSha256` no matter which leg produced it, so a
 * caller cannot accidentally derive a different identity for a cache hit than
 * for a fresh download.
 */
export type CachedDownloadResult = CachedDownloadSuccess | CachedDownloadFailure;

/**
 * Sidecar schema generation.
 *
 * v1 recorded only `contentLength` beside the digest, which bound the record to
 * the *size* of the bytes rather than to the bytes: a jar replaced by a
 * different jar of the same length kept reporting the old digest, so the
 * artifact id described content nobody would read. v2 adds `contentMtimeMs`.
 * Bumping rather than tolerating the older shape is the point - a v1 record is
 * read as absent (re-hash), never as this file's identity.
 */
const DOWNLOAD_SIDECAR_VERSION = 2;
const DOWNLOAD_SIDECAR_SUFFIX = ".cache.json";

/**
 * Statuses that are a repository's definitive answer about this artifact rather
 * than a passing failure.
 *
 * - 404: it is not here.
 * - 410: it was here and is deliberately gone.
 * - 403: it is refused - the routine answer of an object-store-backed Maven
 *   mirror for an object that is missing when listing is denied.
 *
 * None of them get the stale-if-error fallback. Serving the cached copy would
 * hide the withdrawal for as long as the file survives and, because the caller
 * reads success, would stop the repository loop from ever asking the next
 * repository - which may still publish the artifact.
 *
 * Everything else keeps the fallback, including 401 and 400: those say something
 * about our *request* (an expired credential, a proxy mangling it), not about
 * whether this artifact exists, and dropping bytes we already hold over one
 * would be a self-inflicted outage. 408/425/429 and 5xx are transient by
 * definition, as is a thrown network error.
 */
const DEFINITIVE_REJECTION_STATUS_CODES: ReadonlySet<number> = new Set([403, 404, 410]);

export function isDefinitiveRejection(statusCode: number | undefined): boolean {
  return statusCode !== undefined && DEFINITIVE_REJECTION_STATUS_CODES.has(statusCode);
}

/**
 * How long a definitive rejection is remembered, and how many such records are
 * kept at once.
 *
 * Nothing about a FAILED download is recorded anywhere else: only bytes land in
 * the download cache, so a coordinate whose sources jar does not exist re-issues
 * the same request to every configured repository on every resolve. That is what
 * makes a repeated `target`-addressed resolve expensive - the artifact index it
 * built is reused, but the repository sweep that preceded it is paid again - and
 * a caller whose first call timed out pays the identical sweep on its retry.
 *
 * Only {@link DEFINITIVE_REJECTION_STATUS_CODES} are eligible, because those are
 * the statuses this module already treats as an answer about the artifact rather
 * than about the repository's health; the doc comment there is the reasoning.
 * A 5xx, a 429, a 401, a timeout and a thrown network error are all ineligible,
 * so a passing fault costs one extra request on the next call rather than
 * locking the artifact out of reach.
 *
 * The window bounds even the eligible ones, and it depends on what was asked
 * for. A 404 or 410 for a sources jar says the file is not there, and a release
 * coordinate that never published sources rarely starts to, so it is remembered
 * for six hours: a long-lived session otherwise re-pays the whole sweep after
 * every short pause. Every other answer keeps five minutes. A binary jar that
 * 404s may simply not have reached the repository yet (a sync delay), and a 403
 * can be a temporary access restriction that later lifts. Only a release
 * sources absence at a default Maven repository can outlive the worker.
 */
const REMEMBERED_SOURCES_ABSENCE_TTL_MS = 6 * 60 * 60_000;
const REMEMBERED_REJECTION_TTL_MS = 5 * 60_000;
const REMEMBERED_REJECTION_MAX_ENTRIES = 1024;

type DownloadArtifactKind = "sources" | "binary";

type RememberedRejection = { recordedAt: number; expiresAt: number; result: CachedDownloadFailure };

/**
 * Definitive rejections, keyed by the cache slot AND the url that was refused.
 *
 * The slot is in the key because it names the cache directory: two configs
 * pointed at different cache directories are different caches and must not
 * inherit each other's verdicts. The url is in the key as well because
 * `destinationPath` is the caller's to choose, so nothing here may assume the
 * slot was derived from the url it is being asked about.
 */
const rememberedRejections = new Map<string, RememberedRejection>();

function rememberedRejectionKey(url: string, destinationPath: string): string {
  return `${destinationPath}\u0000${url}`;
}

// Fixed slots bound disk use. A collision loses a hit, never the identity check.
// Store no URL, coordinates, headers or paths in the record.
function absenceSlot(url: string, destinationPath: string) {
  const key = createHash("sha256").update(rememberedRejectionKey(url, destinationPath)).digest("hex");
  const slot = parseInt(key.slice(0, 8), 16) % REMEMBERED_REJECTION_MAX_ENTRIES;
  return { key, base: join(dirname(destinationPath), `.sources-absence-${slot}`) };
}

function readSourceAbsence(url: string, destinationPath: string): { recordedAt: number; statusCode: number } | undefined {
  try {
    const { key, base } = absenceSlot(url, destinationPath);
    const path = downloadSidecarPath(base);
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 512) return undefined;
    const record = JSON.parse(readFileSync(path, "utf8"));
    if (record.version !== 1 || record.key !== key || !Number.isSafeInteger(record.recordedAt) ||
        (record.statusCode !== 404 && record.statusCode !== 410)) return undefined;
    return { recordedAt: record.recordedAt, statusCode: record.statusCode };
  } catch {
    return undefined;
  }
}

function writeSourceAbsence(url: string, destinationPath: string, statusCode: number, recordedAt: number): void {
  const { key, base } = absenceSlot(url, destinationPath);
  const temp = downloadSidecarTempPath(base);
  let created = false;
  try {
    const fd = openSync(temp, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, key, statusCode, recordedAt }));
    } finally {
      closeSync(fd);
    }
    renameSync(temp, downloadSidecarPath(base));
  } catch {
    // Best effort only. The worker still has its in-memory record.
    if (created) {
      try { unlinkSync(temp); } catch { /* already gone or inaccessible */ }
    }
  }
}

function forgetSourceAbsence(url: string, destinationPath: string): void {
  if (readSourceAbsence(url, destinationPath)) {
    retireDownloadSidecar(absenceSlot(url, destinationPath).base);
  }
}

/** The unexpired rejection recorded for this url in this slot, if there is one. */
function readRememberedRejection(
  url: string,
  destinationPath: string,
  artifactKind: DownloadArtifactKind,
  now: number
): CachedDownloadFailure | undefined {
  const key = rememberedRejectionKey(url, destinationPath);
  const remembered = rememberedRejections.get(key);
  if (remembered === undefined) {
    return undefined;
  }
  if (remembered.expiresAt <= now) {
    rememberedRejections.delete(key);
    return undefined;
  }
  // A classified binary can share a URL with a sources probe. Give the binary
  // its shorter retry window without expiring the record for sources callers.
  if (artifactKind === "binary" && remembered.recordedAt + REMEMBERED_REJECTION_TTL_MS <= now) {
    return undefined;
  }
  // A copy, so a caller that mutates what it was handed cannot edit the record
  // every later call is answered from.
  return { ...remembered.result };
}

function rememberRejection(
  url: string,
  destinationPath: string,
  result: CachedDownloadFailure,
  artifactKind: DownloadArtifactKind,
  now: number
): void {
  const key = rememberedRejectionKey(url, destinationPath);
  const sourcesAbsent = artifactKind === "sources" && (result.statusCode === 404 || result.statusCode === 410);
  // Delete before set, so re-recording a key moves it to the back of the Map's
  // insertion order - which is the order the eviction below reads as recency.
  rememberedRejections.delete(key);
  rememberedRejections.set(key, {
    recordedAt: now,
    expiresAt: now + (sourcesAbsent ? REMEMBERED_SOURCES_ABSENCE_TTL_MS : REMEMBERED_REJECTION_TTL_MS),
    result: { ...result }
  });
  if (rememberedRejections.size <= REMEMBERED_REJECTION_MAX_ENTRIES) {
    return;
  }
  // Over the cap. Expired records first - they answer nothing anyway - and then
  // oldest-recorded first until the set fits. Deleting during iteration is
  // defined for a Map: the iterator skips what has already been removed.
  for (const [candidate, entry] of rememberedRejections) {
    if (entry.expiresAt <= now) {
      rememberedRejections.delete(candidate);
    }
  }
  for (const candidate of rememberedRejections.keys()) {
    if (rememberedRejections.size <= REMEMBERED_REJECTION_MAX_ENTRIES) {
      break;
    }
    rememberedRejections.delete(candidate);
  }
}

/**
 * Drop every remembered rejection.
 *
 * The records are process-local and expire on their own, so this exists for a
 * caller that wants the next resolve to ask the repositories again without
 * waiting out the remembered window - a test isolating itself from
 * the record another test left behind, above all.
 */
export function clearRememberedRejections(): void {
  rememberedRejections.clear();
}

/** The persisted identity and freshness record for one cached download. */
interface DownloadSidecar {
  version: number;
  url: string;
  contentSha256: string;
  contentLength: number;
  /**
   * `mtimeMs` of the described file when the record was written. Together with
   * `contentLength` this is what binds the digest to a specific set of bytes, so
   * a replacement - accidental or racing - retires the record instead of
   * outliving the bytes it describes.
   */
  contentMtimeMs: number;
  etag?: string;
  lastModified?: string;
}

/** Location of the sidecar describing `destinationPath`. Destination-adjacent. */
export function downloadSidecarPath(destinationPath: string): string {
  return `${destinationPath}${DOWNLOAD_SIDECAR_SUFFIX}`;
}

/** Suffix of the temp file an in-flight sidecar write holds before its rename. */
const DOWNLOAD_SIDECAR_TEMP_SUFFIX = ".tmp";

/** The temp path {@link writeDownloadSidecar} fills before renaming into place. */
function downloadSidecarTempPath(destinationPath: string): string {
  const unique = randomBytes(4).toString("hex");
  return `${downloadSidecarPath(destinationPath)}.${unique}${DOWNLOAD_SIDECAR_TEMP_SUFFIX}`;
}

/**
 * Whether `filePath` is a download sidecar - finished or half-written - rather
 * than a downloaded artifact.
 *
 * This module owns the sidecar naming scheme, so consumers that walk the
 * download cache (the cache registry inventory) ask here instead of matching
 * the suffix themselves. The in-flight form counts: a process killed inside
 * {@link writeDownloadSidecar} leaves `<jar>.cache.json.<hex>.tmp`, which is
 * still a description of a jar and must never be inventoried as a cached
 * artifact in its own right. Widening the predicate rather than renaming the
 * temp into the plain suffix is what also covers the leftovers already sitting
 * in caches written by earlier builds - the only leftovers that exist today.
 *
 * The jar temps {@link downloadToCache} writes (`<jar>.<hex>.tmp`, no sidecar
 * suffix) are deliberately not matched: those are truncated *artifacts*, and
 * the inventory has always listed them as such.
 */
export function isDownloadSidecarPath(filePath: string): boolean {
  if (filePath.endsWith(DOWNLOAD_SIDECAR_SUFFIX)) {
    return true;
  }
  if (!filePath.endsWith(DOWNLOAD_SIDECAR_TEMP_SUFFIX)) {
    return false;
  }
  const withoutTempSuffix = filePath.slice(0, -DOWNLOAD_SIDECAR_TEMP_SUFFIX.length);
  const uniqueStart = withoutTempSuffix.lastIndexOf(".");
  return uniqueStart > 0 && withoutTempSuffix.slice(0, uniqueStart).endsWith(DOWNLOAD_SIDECAR_SUFFIX);
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function requireHttpUrl(url: string): void {
  if (!isHttpUrl(url)) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Unsupported scheme for download URL: ${url}`,
      details: { url }
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function retryDelay(baseMs: number, attempt: number): number {
  return Math.floor(baseMs * 2 ** attempt + Math.random() * 128);
}

/**
 * Release a response body this call will never read.
 *
 * Every leg of {@link downloadToCache} that answers on headers alone - a 404, a
 * 304, a retried 5xx, a refused Content-Length, any other non-OK status - leaves
 * an unread body behind, and an unread body holds its connection open until GC
 * gets to it. On a pooled agent that is a socket the next repository in the
 * failover loop cannot have, and on the retry leg it stays pinned for the whole
 * backoff, competing with the very retry it is delaying.
 *
 * Best-effort by design: a body that is absent (a 304 usually carries none) or
 * already errored has nothing to release, and neither is a reason to fail a call
 * that has otherwise finished.
 */
function releaseBody(response: Response): void {
  void response.body?.cancel().catch(() => {
    // best-effort release
  });
}

/** Upper bound on how long a repository-supplied `Retry-After` may pause a retry. */
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * Strip only the whitespace RFC 9110 permits around a field value - ASCII space
 * and horizontal tab, the grammar's OWS.
 *
 * `String.prototype.trim` strips far more: CR, LF, form feed, and every Unicode
 * space separator, U+00A0 included. That is the wrong tool for a header, because
 * the strict digit guards below exist precisely to REFUSE a value no HTTP parser
 * would accept - and a JavaScript trim quietly repairs one into a value they
 * accept. `" 12"` reaching the seconds arm as `12` is the same class of
 * guess `Number.parseInt("12abc")` was.
 */
function trimOptionalWhitespace(value: string): string {
  return value.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
}

/**
 * A `Retry-After` header as milliseconds to wait, or undefined when the header
 * gives no usable pause and exponential backoff should decide instead.
 *
 * RFC 9110 permits two forms and this accepts both: `delay-seconds`, and an
 * HTTP-date. The date form used to parse as NaN here and fall through to the
 * ~200ms first backoff, so a repository that asked for a long pause got hammered
 * instead.
 *
 * ORDER IS LOAD-BEARING. `Date.parse` reads a bare digit string as a YEAR -
 * `Date.parse("120")` is year 0119, `Date.parse("0")` is year 1999 - so the
 * numeric arm must be tried first, and it must be STRICT. `Number.parseInt`
 * is not: it read `12abc` as 12 seconds, which is a guess about a malformed
 * header rather than a reading of it. The `/^\d+$/` guard here is the same
 * one `loadMaxFrameBytes` uses in json-rpc-framing.ts; anything the guard
 * rejects goes to `Date.parse`, and anything `Date.parse` rejects goes to
 * backoff. The surrounding whitespace is stripped by
 * {@link trimOptionalWhitespace} rather than `String.prototype.trim`, so a
 * non-OWS character cannot smuggle a value past the guard.
 *
 * A non-positive result is rejected in BOTH arms, so a date already in the past
 * behaves exactly like `Retry-After: 0` has always behaved: no honoured pause,
 * exponential backoff instead. The survivor is clamped by the same
 * {@link MAX_RETRY_AFTER_MS} the numeric form has always been clamped by, which
 * bounds clock skew in both directions - a date far in the future cannot stall
 * the caller past the cap.
 *
 * DELIBERATE OMISSION: the delta is measured against `nowMs` (the caller passes
 * `Date.now()`), not against the response's own `Date` header. A server whose
 * clock runs ahead of ours therefore buys at most the cap, which is the whole
 * damage the cap exists to bound; correlating two clocks to shave a bounded
 * wait is not worth the extra failure mode.
 */
export function resolveRetryAfterMs(
  headerValue: string | null,
  nowMs: number
): number | undefined {
  const raw = trimOptionalWhitespace(headerValue ?? "");
  if (raw === "") {
    return undefined;
  }

  // The OWS trim above is not enough on its own, because `Date.parse` strips
  // more than it does: a leading newline, a form feed, a U+00A0 all vanish
  // before it reads the date, so `"\nThu, 01 Jan 2026 00:00:10 GMT"` becomes an
  // honoured ten-second pause. That is the same repair-a-malformed-header guess
  // the strict digit guard exists to refuse, arriving through the other arm.
  // Everything RFC 9110 allows in a field value is printable ASCII (the OWS it
  // also allows is already gone), so anything outside that range means the value
  // is malformed, not padded.
  if (!/^[\u0020-\u007e]+$/.test(raw)) {
    return undefined;
  }

  let delayMs: number;
  if (/^\d+$/.test(raw)) {
    delayMs = Number(raw) * 1000;
  } else {
    const parsedDate = Date.parse(raw);
    if (Number.isNaN(parsedDate)) {
      return undefined;
    }
    delayMs = parsedDate - nowMs;
  }

  if (!Number.isFinite(delayMs) || delayMs <= 0) {
    return undefined;
  }
  return Math.min(delayMs, MAX_RETRY_AFTER_MS);
}

/**
 * Ceiling on the bytes a single transfer may write, before it is refused.
 *
 * 512 MiB. The largest artifact this project has ever downloaded is a 58.07 MB
 * Minecraft server jar, and the largest jar in a real Gradle cache measured
 * alongside it is 22.86 MB, so this is ~8.8x the largest observed artifact. The
 * generosity is the point: Minecraft server jars have grown steadily across
 * versions, and a ceiling that trips on a legitimate artifact is a self-inflicted
 * outage, while one that only trips on a runaway response costs nothing.
 */
const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

/**
 * Floor on a configured ceiling. A value below this is raised to it rather than
 * honoured.
 *
 * `MCP_MAX_DOWNLOAD_BYTES=0` would refuse every transfer, which disables this
 * server rather than tuning it - and nothing here could tell the operator that
 * is what they asked for, because the refusal names the same variable they
 * already set. An UNSET variable is not this case: it expands to nothing, fails
 * the digit guard, and takes the default. What reaches here as `"0"` is a value
 * something wrote deliberately - a config template with an unfilled numeric
 * slot, a shell arithmetic default, an orchestrator serializing "no value" as a
 * zero - none of which is a request to stop downloading. Raising it keeps the
 * server working, and an operator who genuinely wants no network has
 * repository configuration for that.
 */
const MIN_MAX_DOWNLOAD_BYTES = 1024 * 1024;

/**
 * The configured download ceiling, mirroring `loadMaxFrameBytes` in
 * json-rpc-framing.ts: strict ASCII digits, a safe integer, clamped to a floor,
 * and the default for anything else. Deliberately module-local rather than a
 * `Config` field - this module takes no `Config` object today, and threading one
 * through nine call sites to carry a single number would be the larger change.
 */
export function loadMaxDownloadBytes(value = process.env.MCP_MAX_DOWNLOAD_BYTES): number {
  if (!/^[0-9]+$/.test(value ?? "")) {
    return DEFAULT_MAX_DOWNLOAD_BYTES;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    return DEFAULT_MAX_DOWNLOAD_BYTES;
  }
  return Math.max(parsed, MIN_MAX_DOWNLOAD_BYTES);
}

/**
 * The body size a response declares, or undefined when it declares none this
 * module is willing to read.
 *
 * Strict for the reason `resolveRetryAfterMs` is strict: `Number.parseInt` reads
 * `"536870913abc"` as 536870913, so a garbled header could refuse a transfer
 * that never declared a size at all - a false refusal, which is the one failure
 * mode a generous ceiling exists to avoid. A header this cannot read is treated
 * as ABSENT rather than as a breach, which costs nothing: the streaming guard
 * counts the bytes that actually arrive and bounds the transfer either way.
 * A value past `Number.MAX_SAFE_INTEGER` takes the same route - it no longer
 * round-trips, so it is not a number the comparison below can trust.
 */
function declaredContentLength(headerValue: string | null): number | undefined {
  const raw = trimOptionalWhitespace(headerValue ?? "");
  if (!/^[0-9]+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Which of the two size checks refused the transfer. */
type DownloadLimitStage = "content-length" | "stream";

/**
 * Refuse an oversized transfer, in the shape `src/nbt/pipeline.ts` established
 * for a limit breach: `ERR_LIMIT_EXCEEDED` (already a 413-shaped status) with
 * the stage, the observed value, the limit, and a `nextAction` naming the
 * environment variable that raises it. Without the variable named here, a caller
 * who hits the ceiling has no route to it.
 */
function limitExceeded(
  stage: DownloadLimitStage,
  url: string,
  actual: number,
  limit: number
): never {
  throw createError({
    code: ERROR_CODES.LIMIT_EXCEEDED,
    message:
      stage === "content-length"
        ? `Download declares ${actual} bytes, above the ${limit}-byte download limit.`
        : `Download exceeded the ${limit}-byte download limit mid-stream.`,
    details: {
      stage,
      url,
      actual,
      limit,
      nextAction: `Raise MCP_MAX_DOWNLOAD_BYTES above ${actual} to allow this download.`
    }
  });
}

/**
 * Whether an error is this module's size refusal.
 *
 * The retry loop consults this: a breach is deterministic, so retrying it turns
 * one oversized transfer into three and wastes the bandwidth the ceiling exists
 * to save.
 */
function isDownloadLimitError(error: unknown): boolean {
  return isAppError(error) && error.code === ERROR_CODES.LIMIT_EXCEEDED;
}

/**
 * `url` without userinfo, query or fragment: the form a failed download may
 * name in its error. The message reaches clients and logs; the details do
 * not, but are kept to the same form. A repository URL can carry credentials
 * or a token, and the server must not repeat them.
 */
export function safeDownloadUrl(url: string): string {
  const parsed = new URL(url);
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

/**
 * The error a download throws once its last attempt has failed.
 *
 * An `AppError` (a size refusal, a typed error from `fetchFn`) already says
 * more than anything built here. A Node system error - it carries a string
 * `syscall` - such as a failed final rename or disk read stays raw, so callers
 * can still read its errno. Everything else failed on the way
 * to or from the repository: this call's own timer firing, or a transport
 * failure, which `fetch` reports as a bare `TypeError` with no `syscall`.
 * Escaping raw, those reached the tool boundary as an internal server error.
 *
 * The underlying message travels in `details.cause`, never in the message,
 * because `fetch` quotes the whole URL in some of its messages, credentials
 * included; it is kept with every copy of the URL replaced by the safe form.
 */
function downloadFailure(
  error: unknown,
  url: string,
  timedOut: boolean,
  timeoutMs: number,
  { timeoutSetting, limitWholeAttempt }: DownloadOptions
): Error {
  if (isAppError(error)) {
    return error;
  }
  if (!timedOut && typeof (error as NodeJS.ErrnoException | undefined)?.syscall === "string") {
    return error instanceof Error ? error : new Error(String(error));
  }

  const safeUrl = safeDownloadUrl(url);
  const rawUrls = [...new Set([url, new URL(url).href])].sort((a, b) => b.length - a.length);
  let cause = error instanceof Error ? error.message : String(error);
  for (const rawUrl of rawUrls) {
    cause = cause.split(rawUrl).join(safeUrl);
  }

  if (timedOut) {
    return createError({
      code: ERROR_CODES.REPO_FETCH_FAILED,
      message:
        `Download timed out for "${safeUrl}": ` +
        (limitWholeAttempt ? `not complete after ${timeoutMs} ms.` : `no response or data for ${timeoutMs} ms.`),
      details: {
        url: safeUrl,
        timeoutMs,
        cause,
        ...(timeoutSetting === undefined
          ? {}
          : {
              nextAction: `Raise ${timeoutSetting} above ${timeoutMs} if the repository is slow to respond.`
            })
      }
    });
  }
  return createError({
    code: ERROR_CODES.REPO_FETCH_FAILED,
    message: `Download failed for "${safeUrl}".`,
    details: { url: safeUrl, cause }
  });
}

/** Stream the file through sha256 so a multi-hundred-megabyte jar never lands in memory. */
export async function digestFile(filePath: string): Promise<{ contentSha256: string; contentLength: number }> {
  const hash = createHash("sha256");
  let contentLength = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buffer = chunk as Buffer;
    hash.update(buffer);
    contentLength += buffer.length;
  }
  return { contentSha256: hash.digest("hex"), contentLength };
}

/** Verify a cached file against a pinned SHA-256, treating an absent file as a cache miss. */
export async function cachedFileMatchesSha256(filePath: string, expectedSha256: string): Promise<boolean> {
  try {
    if (!(await stat(filePath)).isFile()) {
      return false;
    }
    return (await digestFile(filePath)).contentSha256 === expectedSha256;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** The identity of the bytes at `filePath`: their digest, and the stat that pins it to them. */
type FileIdentity = Pick<DownloadSidecar, "contentSha256" | "contentLength" | "contentMtimeMs">;

/**
 * Derive the identity of the file at `filePath`.
 *
 * The stat is taken *before* the digest on purpose. If the bytes are replaced
 * while we are hashing them, the mtime we recorded is the one they no longer
 * have, so the record we write is rejected on the next read and the digest is
 * re-derived - a wasted hash, never a wrong identity. Stamping afterwards would
 * pair a digest of mixed bytes with a stat that vouches for it.
 */
async function describeFile(filePath: string): Promise<FileIdentity> {
  const stats = statSync(filePath);
  const digest = await digestFile(filePath);
  return {
    contentSha256: digest.contentSha256,
    contentLength: stats.size,
    contentMtimeMs: stats.mtimeMs
  };
}

/**
 * Whether `error` says there is no file at the path, as opposed to saying the
 * file is there and could not be read.
 *
 * ENOENT is the path itself being gone; ENOTDIR is a parent component of it
 * having been replaced by a file, which is the same answer arriving one level
 * up. Nothing else belongs here: EACCES, EISDIR and EIO all describe bytes that
 * exist.
 */
function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The identity of the file at `filePath`, or undefined when there is no longer
 * a file there.
 *
 * The downloads cache is shared. Another resolve of the same coordinate, or a
 * cache prune, can delete these bytes between the stat that found them and the
 * hash that describes them - and either half of {@link describeFile} fails when
 * it does. That is a cache *miss*, not an error: the caller re-transfers instead
 * of turning a raced eviction into a failure whose reason ("ENOENT: no such file
 * or directory") names a cache path the caller can do nothing with.
 *
 * Only the not-found family is a miss (see {@link isMissingFileError}). A
 * persistent EACCES, EISDIR or EIO is a cache entry that is *there* and
 * unreadable: reporting it as a miss would make an immutable url transfer over
 * the network on every call, forever, while the one actionable error stayed
 * invisible behind whatever the network did next - so those propagate.
 *
 * That is a deliberate divergence from `serveCachedBytes` inside
 * {@link resolveCachedDownload}, which swallows everything. Its blanket catch is
 * right for a different reason: it runs only on a path that has already failed,
 * where a second failure must not replace the reason the call failed with a less
 * informative one. The two are not an inconsistency to reconcile - do not copy
 * either one onto the other.
 */
async function describeFileIfPresent(filePath: string): Promise<FileIdentity | undefined> {
  try {
    return await describeFile(filePath);
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Whether `sidecar`'s recorded identity still matches the bytes currently at
 * `destinationPath`. `sidecar` is always read before the network request that
 * motivated the caller to ask, so a concurrent resolve of the same mutable
 * coordinate can have replaced the file in between - this is a stat, not a
 * read, the same cross-check `readDownloadSidecar` applies on an ordinary hit.
 */
function sidecarStillCurrent(destinationPath: string, sidecar: DownloadSidecar | undefined): boolean {
  if (!sidecar) {
    return false;
  }
  try {
    const current = statSync(destinationPath);
    return current.size === sidecar.contentLength && current.mtimeMs === sidecar.contentMtimeMs;
  } catch {
    return false;
  }
}

/**
 * Read the sidecar defensively: a missing, corrupt, partial, foreign-URL,
 * older-schema or stat-mismatched record is reported as absent so the caller
 * re-derives the digest from the bytes instead of trusting a record that may
 * describe something else.
 */
function readDownloadSidecar(destinationPath: string, url: string): DownloadSidecar | undefined {
  const sidecarPath = downloadSidecarPath(destinationPath);
  if (!existsSync(sidecarPath)) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(readFileSync(sidecarPath, "utf8")) as Partial<DownloadSidecar>;
    if (parsed.version !== DOWNLOAD_SIDECAR_VERSION || parsed.url !== url) {
      return undefined;
    }
    if (typeof parsed.contentSha256 !== "string" || parsed.contentSha256.length === 0) {
      return undefined;
    }
    if (typeof parsed.contentLength !== "number" || !Number.isFinite(parsed.contentLength)) {
      return undefined;
    }
    if (typeof parsed.contentMtimeMs !== "number" || !Number.isFinite(parsed.contentMtimeMs)) {
      return undefined;
    }
    if (parsed.etag !== undefined && typeof parsed.etag !== "string") {
      return undefined;
    }
    if (parsed.lastModified !== undefined && typeof parsed.lastModified !== "string") {
      return undefined;
    }
    // Cross-check against the bytes the record claims to describe: a truncated
    // or externally replaced file makes the recorded digest a lie. Size alone
    // cannot see a same-length replacement - a different jar swapped in by hand,
    // or installed by a concurrent resolve inside this module's own
    // sidecar-less window - so the mtime has to match too. That is a stat, not a
    // read: a cache hit stays free, which is the entire reason the record exists.
    const stats = statSync(destinationPath);
    if (stats.size !== parsed.contentLength || stats.mtimeMs !== parsed.contentMtimeMs) {
      return undefined;
    }

    return {
      version: DOWNLOAD_SIDECAR_VERSION,
      url,
      contentSha256: parsed.contentSha256,
      contentLength: parsed.contentLength,
      contentMtimeMs: parsed.contentMtimeMs,
      etag: parsed.etag,
      lastModified: parsed.lastModified
    };
  } catch {
    // Corrupt record -> treat as absent and re-derive.
    return undefined;
  }
}

/**
 * Write the sidecar atomically (temp file + rename).
 *
 * Ordering matters, in both directions. Bytes are always written before the
 * sidecar that describes them, and a sidecar describing bytes that are about to
 * be replaced is retired first ({@link retireDownloadSidecar}). A crash can
 * therefore only ever leave a sidecar-less file - re-hashed on the next read -
 * never a sidecar describing a file that is not there. A failure to write is
 * swallowed on purpose: the cached bytes are still usable and the next call
 * simply re-derives the digest.
 */
function writeDownloadSidecar(destinationPath: string, sidecar: DownloadSidecar): void {
  const sidecarPath = downloadSidecarPath(destinationPath);
  const tempPath = downloadSidecarTempPath(destinationPath);
  try {
    mkdirSync(dirname(sidecarPath), { recursive: true });
    writeFileSync(tempPath, JSON.stringify(sidecar));
    renameSync(tempPath, sidecarPath);
  } catch {
    try {
      unlinkSync(tempPath);
    } catch {
      // best-effort cleanup
    }
  }
}

/**
 * Delete the record describing `destinationPath`, reporting whether one was
 * there to delete.
 *
 * This opens a deliberately sidecar-less window around a byte replacement: for
 * the length of the transfer the file has no identity record at all, a state the
 * read path handles by re-deriving the digest, instead of a record describing
 * bytes that no longer exist, which it can only catch when the sizes happen to
 * differ.
 */
function retireDownloadSidecar(destinationPath: string): boolean {
  try {
    unlinkSync(downloadSidecarPath(destinationPath));
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the bytes at `destinationPath` are still the ones `expected`
 * describes, as far as the record beside them can tell.
 *
 * An absent record answers yes, not no: see {@link discardCachedDownload}.
 * `readDownloadSidecar` only returns a record that still matches the file's
 * size and mtime, so a digest that comes back at all is a digest of the bytes
 * currently on disk - an existence check, a small JSON read and a stat of the
 * file itself, never a re-hash.
 */
function cachedBytesStillMatch(
  destinationPath: string,
  expected: { url: string; contentSha256: string }
): boolean {
  const sidecar = readDownloadSidecar(destinationPath, expected.url);
  return sidecar === undefined || sidecar.contentSha256 === expected.contentSha256;
}

/**
 * Evict a cached download and its identity record.
 *
 * For a caller that got its bytes and then found them unusable - a 200 carrying
 * an HTML error page instead of a jar, say. The transfer succeeded, so nothing
 * in here can tell it apart from a real artifact, and for an immutable url the
 * entry would otherwise be served straight back on every later run with no
 * request made at all: the poison would outlive the outage that produced it.
 *
 * `expected` identifies the bytes the caller is rejecting, and eviction is
 * skipped when the record on disk describes different ones. The downloads cache
 * is shared, and a caller can only find a body unusable by opening it as an
 * archive - the zip has to be opened and its central directory read before
 * anything can be said about it, not an instant check - so a concurrent resolve
 * of the same url has room to install a perfectly good jar at this path while
 * that check runs. Deleting unconditionally destroys the winner's bytes on the
 * strength of a verdict passed on somebody else's. The comparison narrows that
 * window from an archive open down to the record read
 * {@link cachedBytesStillMatch} makes; it does not close it, since another
 * process can still replace the file between the comparison and the unlink
 * below.
 *
 * Omitting `expected` keeps the unconditional eviction, and so does a caller
 * that supplies it when no record can be read: both mean the identity cannot be
 * proved, and refusing to delete what cannot be identified would pin every
 * sidecar-less entry - including the ones a build predating this eviction
 * poisoned - in the cache forever.
 *
 * Record first, bytes second, matching {@link writeDownloadSidecar}'s ordering
 * in reverse: no window ever holds a record describing bytes that are gone.
 * The result tells explicit cache deletion whether the path was removed or
 * already absent, a replacement was kept, or the unlink failed.
 */
export function discardCachedDownload(
  destinationPath: string,
  expected?: { url: string; contentSha256: string }
): "removed" | "replaced" | "unlink-failed" {
  if (expected !== undefined && !cachedBytesStillMatch(destinationPath, expected)) {
    return "replaced";
  }

  retireDownloadSidecar(destinationPath);
  try {
    unlinkSync(destinationPath);
    return "removed";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "removed";
    // The unlink lost - a read-only cache directory, a mode this process does
    // not satisfy, a lock. What survives is served straight back on the next
    // resolve of this immutable url and rejected there all over again, in
    // whichever of two shapes the failure leaves behind.
    //
    // The retire above may have succeeded, leaving a sidecar-less file, and that
    // is the one shape the read path *adopts*: the next resolve re-hashes it,
    // writes a fresh record and returns it as a hit. Or it may have failed for
    // the very reason the unlink did - a read-only directory refuses to remove
    // either name - leaving the record in place, still matching the file's size
    // and mtime, so the bytes come back as a hit with no re-hash at all.
    //
    // Either way the entry is handed back and re-rejected on every later
    // resolve, forever, because this module's own eviction failed.
    //
    // Truncating instead reuses the invariant {@link cachedByteCount} already
    // owns: a zero-byte file is reported exactly like a missing one, precisely
    // so the next transfer replaces it instead of pinning it. And it asks for
    // write permission on the FILE rather than on its directory, which is what
    // an unlink defeated by a directory mode still has.
    try {
      truncateSync(destinationPath, 0);
    } catch {
      // best-effort eviction, as everywhere else in this module
    }
    return "unlink-failed";
  }
}

function conditionalHeadersFor(sidecar: DownloadSidecar | undefined): Record<string, string> | undefined {
  if (!sidecar) {
    return undefined;
  }
  const headers: Record<string, string> = {};
  if (sidecar.etag) {
    headers["If-None-Match"] = sidecar.etag;
  }
  if (sidecar.lastModified) {
    headers["If-Modified-Since"] = sidecar.lastModified;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Reuse the bytes already on disk, deriving (and persisting) the digest if
 * needed.
 *
 * Undefined means the bytes were gone by the time they were read - a cache
 * miss for the caller to answer with a transfer, never a failure. See
 * {@link describeFileIfPresent}.
 */
async function cachedBytesResult(
  url: string,
  destinationPath: string,
  sidecar: DownloadSidecar | undefined,
  cacheStatus: DownloadCacheStatus
): Promise<CachedDownloadSuccess | undefined> {
  if (sidecar) {
    return {
      ok: true,
      cacheStatus,
      path: destinationPath,
      contentLength: sidecar.contentLength,
      contentSha256: sidecar.contentSha256,
      etag: sidecar.etag,
      lastModified: sidecar.lastModified
    };
  }

  // Migration path: a jar cached by an older build has no readable sidecar -
  // none at all, or one this build refuses. Hash it once and record the result
  // so every later hit is free. No freshness data is carried out of here: a
  // rejected record's validators are exactly as untrustworthy as its digest.
  const identity = await describeFileIfPresent(destinationPath);
  if (!identity) {
    return undefined;
  }
  writeDownloadSidecar(destinationPath, {
    version: DOWNLOAD_SIDECAR_VERSION,
    url,
    ...identity
  });
  return {
    ok: true,
    cacheStatus,
    path: destinationPath,
    contentLength: identity.contentLength,
    contentSha256: identity.contentSha256
  };
}

/**
 * Bytes of the file at `filePath`, or 0 when there is none.
 *
 * A zero-byte file is reported exactly like a missing one, on purpose: an empty
 * artifact is never a usable cache entry - it fails the moment a decompiler or
 * a zip reader opens it - so it must satisfy neither an immutable hit nor a
 * stale-if-error fallback. Treating it as absent lets the next transfer replace
 * it instead of pinning it forever.
 *
 * That equivalence stops at "missing", the same line {@link describeFileIfPresent}
 * draws: only {@link isMissingFileError} answers a cache miss. A present-but-
 * unreadable entry (EACCES from a locked-down cache directory, EISDIR, EIO)
 * propagates instead of collapsing to 0, because this is the first stat this
 * module makes on the path - collapsing it here would let `resolveCachedDownload`
 * read "no cached bytes" and fall through to a live transfer without ever
 * reaching the read path that already reports this failure correctly.
 */
function cachedByteCount(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch (error) {
    if (isMissingFileError(error)) {
      return 0;
    }
    throw error;
  }
}

/**
 * What is known about an immutable url without a request: the cached bytes, or
 * a rejection that is still remembered. Undefined when only the repository can
 * tell.
 */
export async function recallImmutableDownload(
  url: string,
  destinationPath: string,
  artifactKind: DownloadArtifactKind
): Promise<CachedDownloadResult | undefined> {
  if (cachedByteCount(destinationPath) > 0) {
    const hit = await cachedBytesResult(url, destinationPath, readDownloadSidecar(destinationPath, url), "hit");
    if (hit) {
      return hit;
    }
    // The bytes were pruned or replaced between the stat that found them and
    // the hash that would have described them. An entry that is not there is a
    // cache miss - failing here would hand the caller's repository loop an
    // ENOENT as its reason to fail over.
  }

  // A repository's definitive answer about this url, still inside its window.
  // Below the cached-bytes hit on purpose: bytes we hold outrank a remembered
  // refusal, and the 404 leg of `resolveCachedDownload` deliberately keeps the
  // bytes it found. Only immutable urls are ever recorded, so this can never
  // answer for a -SNAPSHOT.
  return readRememberedRejection(url, destinationPath, artifactKind, Date.now());
}

/**
 * Resolve a URL into a cached file, deciding here - inside the module that owns
 * the download cache - whether the network is needed at all.
 *
 * `freshness: "immutable"` never asks the network once the file exists.
 * `freshness: "revalidate"` confirms known validators with a conditional
 * request and keeps the cached bytes on a 304. When revalidation fails
 * *transiently* (offline repo, 5xx, rate limiting) the cached bytes are still
 * served - they are a byte-exact copy of what the repository handed out before,
 * and losing them to a passing failure would be a regression over the previous
 * unconditional "file exists -> reuse it" behaviour - but they are reported as
 * `cacheStatus: "stale"`, never as a confirmed hit. A definitive rejection
 * ({@link DEFINITIVE_REJECTION_STATUS_CODES}) is reported as the failure it is,
 * so the caller can fail over to another repository. A download refused by the
 * size ceiling propagates for the same reason: it is a verdict on the response,
 * not a passing fault, so standing the old bytes in for it would hide a
 * configuration problem behind permanent, silent staleness.
 *
 * A zero-byte answer is refused rather than cached: see {@link cachedByteCount}.
 *
 * The downloads cache is shared, so bytes can vanish under a call already in
 * flight. Cached bytes that do are the cache miss they look like and are
 * transferred again; bytes *this call* transferred and then lost before it could
 * identify them are reported as an ordinary failure, so no leg of this function
 * ever hands the caller a raw filesystem error naming a cache path.
 *
 * @param url - The artifact URL; also the identity the sidecar is bound to.
 * @param destinationPath - Where the bytes live; the sidecar sits next to it.
 * @param options - Download options plus the required freshness policy.
 * @returns A result whose success arm always carries `path`, the real on-disk
 *   `contentLength`, and `contentSha256`, regardless of which leg produced it.
 */
export async function resolveCachedDownload(
  url: string,
  destinationPath: string,
  options: Omit<DownloadOptions, "requestHeaders" | "expectedSha256" | "expectedSha1"> & {
    freshness: CacheFreshness;
    artifactKind?: DownloadArtifactKind;
    persistSourceAbsence?: boolean;
  }
): Promise<CachedDownloadResult> {
  requireHttpUrl(url);

  const { freshness, artifactKind = "binary", persistSourceAbsence, ...downloadOptions } = options;
  const persist = persistSourceAbsence && artifactKind === "sources" && freshness === "immutable";
  if (freshness === "immutable") {
    const known = await recallImmutableDownload(url, destinationPath, artifactKind);
    if (known !== undefined) {
      return known;
    }
    if (persist) {
      const absent = readSourceAbsence(url, destinationPath);
      if (absent) {
        const age = Date.now() - absent.recordedAt;
        if (age >= 0 && age < REMEMBERED_SOURCES_ABSENCE_TTL_MS) {
          return { ok: false, statusCode: absent.statusCode };
        }
      }
    }
  }
  const hasCachedBytes = cachedByteCount(destinationPath) > 0;
  const sidecar = hasCachedBytes ? readDownloadSidecar(destinationPath, url) : undefined;

  const conditionalHeaders = freshness === "revalidate" ? conditionalHeadersFor(sidecar) : undefined;

  /**
   * Run the transfer, carrying the cached copy's validators only when asked.
   *
   * `conditional: false` is not merely "no 304 wanted": it is the only honest
   * request once the cached bytes are gone, because a validator describes bytes
   * nobody holds any more and a 304 answering for one would confirm a cache
   * entry that no longer exists.
   */
  const performTransfer = async (conditional: boolean): Promise<DownloadResult> =>
    await downloadToCache(url, destinationPath, {
      ...downloadOptions,
      requestHeaders: conditional ? conditionalHeaders : undefined
    });

  // The 200 leg below renames replacement bytes over `destinationPath`, and
  // digesting a multi-hundred-megabyte jar afterwards is not instant. Retire the
  // record of the OLD bytes before the transfer starts, so that whole window
  // holds no sidecar at all rather than one describing bytes that are gone - the
  // size cross-check in readDownloadSidecar only catches the latter when the
  // sizes happen to differ. `sidecar` is already in memory, so it still supplies
  // the conditional validators, and every leg that keeps the old bytes puts the
  // record straight back.
  const retiredSidecar = hasCachedBytes ? retireDownloadSidecar(destinationPath) : false;

  /**
   * Put the retired record back - and report it - only while it still describes
   * the bytes on disk.
   *
   * Every leg that keeps the old bytes goes through here, the
   * definitive-rejection refusal below included. `sidecar` was read before the
   * request went out, so a concurrent resolve of the same mutable coordinate can
   * have replaced `destinationPath` while it was in flight; writing the
   * pre-request record back over the winner's would describe bytes nobody holds
   * any more. That `readDownloadSidecar` re-checks size and mtime and would
   * reject it on the next read is a safety net, not a licence to skip the check
   * on one branch: a single unchecked restore is how a future editor learns the
   * check is optional.
   *
   * The undefined return means "no record you may trust for these bytes", which
   * is a caller's cue to re-derive the identity from whatever is actually there.
   */
  const restoreRetiredSidecar = (): DownloadSidecar | undefined => {
    if (sidecar === undefined || !sidecarStillCurrent(destinationPath, sidecar)) {
      return undefined;
    }
    if (retiredSidecar) {
      writeDownloadSidecar(destinationPath, sidecar);
    }
    return sidecar;
  };

  /**
   * Reuse the bytes already on disk, restoring the retired record first.
   *
   * Returns undefined instead of throwing: every caller of this is already on a
   * failure path, and a second failure here (the file was pruned between the
   * stat and the read, the disk is unreadable) must not replace the reason the
   * call failed with a less informative one.
   */
  const serveCachedBytes = async (
    cacheStatus: DownloadCacheStatus
  ): Promise<CachedDownloadSuccess | undefined> => {
    if (!hasCachedBytes) {
      return undefined;
    }
    try {
      return await cachedBytesResult(url, destinationPath, restoreRetiredSidecar(), cacheStatus);
    } catch {
      return undefined;
    }
  };

  let downloaded: DownloadResult;
  try {
    downloaded = await performTransfer(freshness === "revalidate");
  } catch (caughtError) {
    // A size refusal is not a fault the stale copy can stand in for. Everything
    // else this catch answers is TRANSIENT - an outage, a reset, a timeout -
    // where the bytes on disk are the best available answer and the next call
    // may well confirm them. A breach is a deterministic, configuration-driven
    // verdict: the same response is refused at the same byte on every call, and
    // the only thing that changes it is the operator raising
    // MCP_MAX_DOWNLOAD_BYTES. Serving stale here would report success, hide the
    // reason, suppress failover to a repository that might serve a smaller
    // artifact, and leave a SNAPSHOT that outgrew the ceiling pinned to its old
    // bytes forever - invisibly, since nothing in the result says why. The old
    // bytes are still on disk and still valid; the record goes back with them,
    // exactly as on the legs below that keep them.
    if (isDownloadLimitError(caughtError)) {
      restoreRetiredSidecar();
      throw caughtError;
    }
    // Stale-if-error: a byte-exact copy of what the repository handed out before
    // beats failing outright, as long as the caller is told it is unconfirmed.
    const stale = await serveCachedBytes("stale");
    if (stale) {
      return stale;
    }
    throw caughtError;
  }

  if (downloaded.notModified && hasCachedBytes) {
    // `sidecar` was read before the conditional request went out, so a
    // concurrent resolve of the same mutable coordinate can have replaced - or
    // pruned - `destinationPath` while this request was in flight, and the 304
    // we just got answers for the OLD bytes. Trust `sidecar`'s identity only
    // while the file still matches it; otherwise re-derive from what's actually
    // there, the same stat-then-digest check readDownloadSidecar applies on read.
    let identity: DownloadSidecar | undefined = restoreRetiredSidecar();
    if (identity === undefined) {
      // Our record no longer describes the file, so a concurrent resolve replaced
      // it - and it may have left its own record beside the bytes it wrote.
      // readDownloadSidecar returns one only while it still matches the file, so
      // a record that comes back describes exactly what is on disk now, and its
      // validators were confirmed AFTER the ones this 304 answers for. Report it
      // whole and write nothing: rebuilding it from our own etag would replace
      // the winner's confirmed freshness with our stale copy of it, and nothing
      // in the digest would show the downgrade. No extra transfer either - the
      // bytes are here and their identity is known.
      const winner = readDownloadSidecar(destinationPath, url);
      if (winner !== undefined) {
        return {
          ok: true,
          cacheStatus: "revalidated",
          statusCode: downloaded.statusCode,
          path: destinationPath,
          contentLength: winner.contentLength,
          contentSha256: winner.contentSha256,
          etag: winner.etag,
          lastModified: winner.lastModified
        };
      }

      const current = await describeFileIfPresent(destinationPath);
      if (current !== undefined) {
        identity = { version: DOWNLOAD_SIDECAR_VERSION, url, ...current };
      }
    }

    if (identity === undefined) {
      // Nothing is left to revalidate: the bytes this 304 confirms are gone, so
      // the conditional request that earned it was answering for a cache entry
      // that no longer exists. Transfer again, and unconditionally - sending the
      // dead entry's validators would only earn another 304 for the same
      // nothing. Reporting a "revalidated" success over a missing file, or
      // failing the call outright, are both worse than simply fetching it.
      downloaded = await performTransfer(false);
    } else {
      const refreshed: DownloadSidecar = {
        ...identity,
        etag: downloaded.etag ?? identity.etag,
        lastModified: downloaded.lastModified ?? identity.lastModified
      };
      writeDownloadSidecar(destinationPath, refreshed);
      return {
        ok: true,
        cacheStatus: "revalidated",
        statusCode: downloaded.statusCode,
        path: destinationPath,
        contentLength: refreshed.contentLength,
        contentSha256: refreshed.contentSha256,
        etag: refreshed.etag,
        lastModified: refreshed.lastModified
      };
    }
  }

  if (!downloaded.ok || !downloaded.path) {
    if (isDefinitiveRejection(downloaded.statusCode)) {
      // The repository has answered about this artifact, not about its own
      // health, and it will answer the same way next time. Report the failure so
      // the caller's repository loop can move on; a cached copy standing in here
      // would look like success and end the search at a repository that has
      // nothing. The bytes stay on disk - evicting the last copy in reach is not
      // this module's call - and the record goes back with them, so a later
      // revalidation that finds the artifact restored still has its validators.
      restoreRetiredSidecar();
      const rejection: CachedDownloadFailure = {
        ok: false,
        statusCode: downloaded.statusCode,
        etag: downloaded.etag,
        lastModified: downloaded.lastModified,
        contentLength: downloaded.contentLength
      };
      // Remember it, so the next resolve of this url inside the window answers
      // from here instead of re-issuing the request. Immutable urls only: a
      // -SNAPSHOT is republished under the same name, so its 404 can be a
      // publish in progress rather than an answer that will hold.
      if (freshness === "immutable") {
        const now = Date.now();
        if (!persist || cachedByteCount(destinationPath) === 0) {
          rememberRejection(url, destinationPath, rejection, artifactKind, now);
          if (persist && (rejection.statusCode === 404 || rejection.statusCode === 410)) {
            writeSourceAbsence(url, destinationPath, rejection.statusCode, now);
          }
        }
      }
      return rejection;
    }

    // The same stale-if-error reuse, for a repository that answered rather than
    // failed to: a 5xx, a 429, an authentication hiccup. Nothing here says the
    // artifact is gone, so bytes we already hold beat failing outright.
    const stale = await serveCachedBytes("stale");
    if (stale) {
      return stale;
    }
    return {
      ok: false,
      statusCode: downloaded.statusCode,
      etag: downloaded.etag,
      lastModified: downloaded.lastModified,
      contentLength: downloaded.contentLength
    };
  }

  // Bytes first, sidecar second - see writeDownloadSidecar.
  const digest = await describeFileIfPresent(downloaded.path);
  if (digest === undefined) {
    // The bytes this call just wrote are already gone. `downloaded.path` is the
    // destination, not the temp path the transfer held privately, so a
    // concurrent resolve or a cache sweep can still reach them between the
    // rename and this hash - the same shared-cache race the legs above answer,
    // arriving on the one leg that has no cached copy to fall back on.
    //
    // Report it as the failed leg it is, exactly like the empty-body case
    // below: there is no identity to hand back and nothing on disk to hand it
    // back for, and the caller's repository loop fails over on a result it
    // understands instead of on a raw ENOENT naming a cache path it can do
    // nothing with. The next call finds no entry and transfers again.
    //
    // Deliberately not retried here: an artifact something is actively pruning
    // is as likely to be pruned on a second transfer as on the first, and the
    // retry would pay a multi-hundred-megabyte re-download to find that out.
    return {
      ok: false,
      statusCode: downloaded.statusCode,
      etag: downloaded.etag,
      lastModified: downloaded.lastModified,
      contentLength: downloaded.contentLength
    };
  }
  if (digest.contentLength === 0) {
    // A 200 with no body is a failed transfer that happened to answer success.
    // Recording it would park an empty artifact under this url - permanently, if
    // the url is immutable - and every later hit would hand back bytes that only
    // fail once something opens them. Drop the file and report the failure, so
    // the next call transfers again instead of inheriting the emptiness.
    try {
      unlinkSync(downloaded.path);
    } catch {
      // Best-effort: an empty file we could not remove is at least sidecar-less,
      // and cachedByteCount refuses to treat it as a cache hit either way.
    }
    return {
      ok: false,
      statusCode: downloaded.statusCode,
      etag: downloaded.etag,
      lastModified: downloaded.lastModified,
      contentLength: 0
    };
  }
  // A binary retry can succeed while a sources probe's rejection is still
  // cached for this URL. Forget that rejection so pruning cannot revive it.
  rememberedRejections.delete(rememberedRejectionKey(url, destinationPath));
  forgetSourceAbsence(url, destinationPath);
  writeDownloadSidecar(downloaded.path, {
    version: DOWNLOAD_SIDECAR_VERSION,
    url,
    ...digest,
    etag: downloaded.etag,
    lastModified: downloaded.lastModified
  });

  return {
    ok: true,
    cacheStatus: "downloaded",
    statusCode: downloaded.statusCode,
    path: downloaded.path,
    contentLength: digest.contentLength,
    contentSha256: digest.contentSha256,
    etag: downloaded.etag,
    lastModified: downloaded.lastModified
  };
}

/**
 * Fetch `url` unconditionally and stream it into `destinationPath`.
 *
 * This is the raw transfer: it knows nothing about what is already cached.
 * Prefer {@link resolveCachedDownload} for anything keyed by URL in the
 * downloads cache.
 */
export async function downloadToCache(
  url: string,
  destinationPath: string,
  opts: DownloadOptions = {}
): Promise<DownloadResult> {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const maxRetries = opts.retries ?? 2;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const maxBytes = opts.maxBytes ?? loadMaxDownloadBytes();

  requireHttpUrl(url);

  mkdirSync(dirname(destinationPath), { recursive: true });

  let attempt = 0;
  const startedAt = performance.now();
  const mayRetryAfter = (pauseMs: number): boolean =>
    attempt < maxRetries &&
    (opts.retryWindowMs === undefined || performance.now() - startedAt + pauseMs <= opts.retryWindowMs);
  while (true) {
    // Unless the caller limits the whole attempt, the timer bounds idle time:
    // it is re-armed when the response arrives and on every body chunk, so a
    // slow but live transfer runs to completion while a stalled request or
    // body aborts.
    const timeout = new AbortController();
    let timer = setTimeout(() => timeout.abort(), timeoutMs);
    const rearmTimeout = (): void => {
      if (opts.limitWholeAttempt) return;
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(), timeoutMs);
    };

    try {
      const request: RequestInit = { signal: timeout.signal };
      if (opts.requestHeaders && Object.keys(opts.requestHeaders).length > 0) {
        request.headers = opts.requestHeaders;
      }
      const response = await fetchFn(url, request);
      rearmTimeout();

      const status = response.status;
      if (status === 404) {
        releaseBody(response);
        return { ok: false, statusCode: status };
      }

      // A conditional request that the server answered with "unchanged". Not an
      // error: the caller already holds the bytes. `ok` stays false because this
      // call wrote none.
      if (status === 304) {
        releaseBody(response);
        return {
          ok: false,
          statusCode: status,
          notModified: true,
          etag: response.headers.get("etag") ?? undefined,
          lastModified: response.headers.get("last-modified") ?? undefined
        };
      }

      if (status === 429 || (status >= 500 && status < 600)) {
        // A repository-supplied Retry-After is a hint, not a mandate: an
        // unreasonable value (or a hostile one) must not stall the caller far
        // past what a retry is worth, so it is capped rather than trusted whole.
        // Both RFC 9110 forms are read; see resolveRetryAfterMs.
        const waitMs =
          resolveRetryAfterMs(response.headers.get("retry-after"), Date.now()) ??
          retryDelay(200, attempt);
        releaseBody(response);
        if (!mayRetryAfter(waitMs)) {
          return { ok: false, statusCode: status };
        }
        await sleep(waitMs);
        attempt += 1;
        continue;
      }

      if (!response.ok) {
        releaseBody(response);
        return {
          ok: false,
          statusCode: status,
          etag: response.headers.get("etag") ?? undefined,
          lastModified: response.headers.get("last-modified") ?? undefined,
          contentLength: Number.parseInt(response.headers.get("content-length") ?? "0", 10)
        };
      }

      // First of two size checks. A declared Content-Length above the ceiling is
      // refused before a single byte is transferred, so the common case costs no
      // bandwidth and no disk at all. It is only the FIRST check because the
      // header is optional (a chunked response carries none), unverified (a
      // wrong one is not a protocol violation the client can rely on catching),
      // and read strictly (see declaredContentLength: a header this cannot parse
      // is treated as absent, never as a breach); the streaming guard below is
      // what actually bounds the bytes written.
      const declaredLength = declaredContentLength(response.headers.get("content-length"));
      if (declaredLength !== undefined && declaredLength > maxBytes) {
        releaseBody(response);
        limitExceeded("content-length", url, declaredLength, maxBytes);
      }

      const tempPath = `${destinationPath}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        if (!response.body) {
          writeFileSync(tempPath, Buffer.alloc(0));
        } else {
          const readable = Readable.fromWeb(response.body as unknown as any);
          // Second size check, and the one that is load-bearing: it counts the
          // bytes actually delivered, so it holds when Content-Length is absent
          // or lies. Placed as a pipeline stage rather than a post-hoc stat so
          // the transfer is torn down at the breach instead of after the whole
          // oversized body has landed on disk. The catch below unlinks the temp
          // file, so the partial write does not survive the refusal.
          const limitBytes = async function* (
            source: AsyncIterable<Buffer>
          ): AsyncGenerator<Buffer> {
            let received = 0;
            for await (const chunk of source) {
              rearmTimeout();
              received += chunk.length;
              if (received > maxBytes) {
                limitExceeded("stream", url, received, maxBytes);
              }
              yield chunk;
            }
          };
          await pipeline(readable, limitBytes, createWriteStream(tempPath), {
            signal: timeout.signal
          });
        }

        const contentLength = statSync(tempPath).size;
        const actualSha1 = contentLength > 0 && opts.expectedSha1 !== undefined
          ? await computeFileSha1(tempPath)
          : undefined;
        const sha1Mismatch = actualSha1 !== undefined && actualSha1 !== opts.expectedSha1;
        const sha256Mismatch = contentLength > 0 &&
          opts.expectedSha256 !== undefined &&
          (await digestFile(tempPath)).contentSha256 !== opts.expectedSha256;
        const checksumMismatch = sha1Mismatch || sha256Mismatch;

        // Preserve any existing cache entry when an empty body or a checksum
        // mismatch makes the response unusable.
        if (contentLength === 0 || checksumMismatch) {
          try {
            unlinkSync(tempPath);
          } catch {
            // best-effort cleanup
          }
          return {
            ok: false,
            statusCode: status,
            etag: response.headers.get("etag") ?? undefined,
            lastModified: response.headers.get("last-modified") ?? undefined,
            contentLength,
            ...(checksumMismatch ? { checksumMismatch: true } : {}),
            ...(sha1Mismatch ? { actualSha1 } : {})
          };
        }

        renameSync(tempPath, destinationPath);

        return {
          ok: true,
          statusCode: status,
          etag: response.headers.get("etag") ?? undefined,
          lastModified: response.headers.get("last-modified") ?? undefined,
          contentLength,
          path: destinationPath
        };
      } catch (streamError) {
        try {
          unlinkSync(tempPath);
        } catch {
          // best-effort cleanup
        }
        throw streamError instanceof Error ? streamError : new Error(String(streamError));
      }
    } catch (caughtError) {
      // A size refusal is a verdict on the response, not a passing network
      // fault: the next attempt fetches the same oversized body and is refused
      // at the same byte. Retrying it would triple the bandwidth the ceiling
      // exists to save, so it leaves the loop immediately.
      const pauseMs = retryDelay(200, attempt);
      if (isDownloadLimitError(caughtError) || !mayRetryAfter(pauseMs)) {
        throw downloadFailure(
          caughtError,
          url,
          timeout.signal.aborted,
          timeoutMs,
          opts
        );
      }

      await sleep(pauseMs);
      attempt += 1;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function defaultDownloadPath(cacheDir: string, url: string): string {
  const filename = `${sha256(url)}.jar`;
  return `${cacheDir}/downloads/${filename}`;
}
