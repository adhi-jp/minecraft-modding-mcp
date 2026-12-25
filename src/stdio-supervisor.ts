import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import process from "node:process";

import type {
  JSONRPCMessage,
  JSONRPCNotification,
  JSONRPCRequest,
  JSONRPCResponse
} from "@modelcontextprotocol/server";

import {
  encodeJsonRpcMessage,
  isJsonRpcFramingFatalError,
  JsonRpcFrameReader,
  loadMaxFrameBytes,
  type ConcreteFramingMode
} from "./json-rpc-framing.js";
import { log } from "./logger.js";
import { buildSuggestedCall } from "./build-suggested-call.js";
import { getToolSchema, registeredToolCount } from "./tool-schema-registry.js";
import {
  buildEraConflictRejection,
  buildInvalidInitializeRejection,
  buildMethodNotFoundRejection,
  buildMissingMetaRejection,
  buildUnsupportedProtocolVersionRejection,
  classifyEraSignal,
  isCompleteInitializeRequest,
  stripModernEraClaimInPlace,
  MODERN_PROTOCOL_VERSION,
  PROTOCOL_VERSION_META_KEY,
  type Era,
  type EraSignal
} from "./era-classifier.js";
import { decorateSyntheticReply } from "./synthetic-decorator.js";
import {
  aliasDeprecation,
  isCatalogToolName,
  isLongRunningToolCall,
  type AliasDeprecation
} from "./tools/inventory.js";
import { finalizeNextActions } from "./tools/next-actions.js";

const DEFAULT_CLIENT_MODE: ConcreteFramingMode = "line";
const WORKER_MODE_ENV = "MCP_STDIO_WORKER_MODE";
const WORKER_READY_MARKER = "__MCP_STDIO_WORKER_READY__";
const SUPERVISOR_DEBUG_ENABLED = process.env.MCP_SUPERVISOR_DEBUG === "1";
const STRUCTURED_RESTART_DISABLED = process.env.SUPERVISOR_STRUCTURED_RESTART_OFF === "1";

const RESTART_WINDOW_MS = 60_000;
const RESTART_REPEAT_THRESHOLD = 3;
const REDACT_KEY_PATTERNS = [/secret/i, /token/i, /apikey/i, /password/i];
const PRESERVED_PATH_KEYS = new Set(["projectPath", "sourcePath", "mixinConfigPath"]);
const MAX_STRING_BYTES = 256;
const MAX_ARRAY_LENGTH = 8;
const MAX_OBJECT_KEYS = 16;
/**
 * Recursion ceiling for the argument redaction walk, and the sentinel that
 * replaces the sub-graph below it.
 *
 * `arguments` is client-controlled and arbitrarily nestable: a ~3 KB frame can
 * carry a container graph thousands of levels deep. The walk is recursive, so
 * without a bound such a frame overflowed the JS stack at admission. No tool
 * schema nests anywhere near this deep, so the bound never touches real calls.
 */
const MAX_REDACT_DEPTH = 32;
const MAX_DEPTH_SENTINEL = "<max-depth>";
const DEFAULT_VALIDATE_PROJECT_TIMEOUT_MS = 120_000;
const MIN_VALIDATE_PROJECT_TIMEOUT_MS = 10_000;
const MAX_VALIDATE_PROJECT_TIMEOUT_MS = 600_000;
const MAX_WORKER_STARTUP_WATCHDOG_MS = 30_000;
/**
 * Ceiling on the PENDING (not yet newline-terminated) worker stderr fragment.
 * Line reassembly is needed for the ready marker, but a worker or JVM that
 * emits one very long newline-less line must not grow supervisor memory
 * without bound. See handleWorkerStderr.
 */
const MAX_WORKER_STDERR_LINE_BYTES = 64 * 1024;
export const MAX_SUPERVISOR_QUEUE = 32;
/**
 * Hard ceiling on retained response-finality tombstones (see
 * syntheticTombstones). Retention is normally bounded per worker generation,
 * but a client can synthesize terminal outcomes (queue overflow, cancellation)
 * for unlimited fresh ids INSIDE one healthy generation, so the map also
 * evicts in insertion order once it reaches this size. Losing the oldest
 * tombstone can at worst let a very old late worker answer through, which is
 * strictly preferable to unbounded supervisor memory.
 */
const MAX_SYNTHETIC_TOMBSTONES = 1024;
/**
 * Methods the supervisor answers `-32601 Method not found` at admission in
 * every NON-legacy state. `subscriptions/listen` is auto-provided by the SDK
 * stdio entry with zero registration, so the worker would otherwise ACCEPT it
 * and answer with an id-less acknowledgment notification, never settling the
 * request id (see docs/tool-reference.md, "Absent modern surfaces"). The
 * legacy era needs no entry: nothing registers the method there, so the
 * worker's own registry answers -32601.
 */
const MODERN_UNSUPPORTED_METHODS = new Set(["subscriptions/listen"]);
const DEFAULT_TREE_CLEANUP_TIMEOUT_MS = 5_000;
/**
 * How long a fatal-error teardown may run before the process is ended anyway.
 *
 * Registering `uncaughtException`/`unhandledRejection` handlers suppresses
 * node's default abort, so the non-zero exit has to be performed explicitly.
 * Cleanup gets this long to reap the worker's process group first; a teardown
 * that stalls past it must not be allowed to keep a crashed supervisor alive.
 */
const FATAL_SHUTDOWN_WATCHDOG_MS = 10_000;
const DEFAULT_CLEANUP_TOKEN_RETRY_BASE_MS = 1_000;
const DEFAULT_CLEANUP_TOKEN_RETRY_CAP_MS = 30_000;

export function loadValidateProjectTimeoutMs(value = process.env.MCP_VALIDATE_PROJECT_TIMEOUT_MS): number {
  if (!/^[0-9]+$/.test(value ?? "")) {
    return DEFAULT_VALIDATE_PROJECT_TIMEOUT_MS;
  }
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_VALIDATE_PROJECT_TIMEOUT_MS ||
    parsed > MAX_VALIDATE_PROJECT_TIMEOUT_MS
  ) {
    return DEFAULT_VALIDATE_PROJECT_TIMEOUT_MS;
  }
  return parsed;
}

export function computeWorkerStartupWatchdogMs(validateProjectTimeoutMs: number): number {
  return Math.min(validateProjectTimeoutMs, MAX_WORKER_STARTUP_WATCHDOG_MS);
}

export function computeRestartBackoffMs(retryIndex: number): number {
  if (!Number.isFinite(retryIndex) || retryIndex <= 0) {
    return 100;
  }
  return Math.min(100 * (2 ** Math.floor(retryIndex)), MAX_WORKER_STARTUP_WATCHDOG_MS);
}

/**
 * How long an adopted worker must stay ready before a CLEAN voluntary
 * stand-down counts as the end of a generation that actually served.
 *
 * A worker stands down on stdin EOF. On a host that hands every spawned child
 * a stdin which closes immediately, that EOF arrives while the worker is still
 * starting: it writes its ready marker, is adopted (which clears the restart
 * backoff), and exits 0 in the same breath. Answering that with the 100 ms
 * restart floor respawns a ~125 MB process ten times a second forever, so a
 * stand-down inside this window escalates the backoff instead.
 *
 * A CRASH is deliberately not covered: it may be transient and keeps the
 * prompt replacement the restart suites pin, whereas a clean stand-down means
 * the host closed the pipe and will close the replacement's stdin the same way.
 */
export const MIN_HEALTHY_WORKER_READY_MS = 1_000;

export function terminatePosixProcessGroup(
  pid: number,
  kill: (pid: number, signal: NodeJS.Signals) => void = process.kill
): boolean {
  try {
    kill(-pid, "SIGKILL");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ESRCH") {
      return true;
    }
    return false;
  }
}

export function buildWindowsTreeKillArgs(pid: number): string[] {
  return ["/PID", String(pid), "/T", "/F"];
}

export function shouldRetainUnavailableNotification(method: string): boolean {
  return method === "notifications/initialized";
}

type RestartReservation = {
  notBefore: number;
  delayMs: number;
};

export class RestartBackoffState {
  private retryIndex = 0;

  reserve(now: number): RestartReservation {
    const delayMs = computeRestartBackoffMs(this.retryIndex);
    this.retryIndex += 1;
    return {
      notBefore: now + delayMs,
      delayMs
    };
  }

  reset(): void {
    this.retryIndex = 0;
  }

  /**
   * Raise the escalation level without reserving a restart.
   *
   * Adoption resets the index, so a generation that was adopted and then died
   * without ever serving arrives here with the level already cleared. This
   * restores the level that the repeated failure has earned, which is what
   * stops a self-cancelling adopt/reset cycle from pinning every restart to
   * the 100 ms floor.
   */
  escalateTo(level: number): void {
    if (!Number.isFinite(level) || level <= 0) return;
    this.retryIndex = Math.max(this.retryIndex, Math.floor(level));
  }
}

export function retryPosixTreeToken(
  pid: number,
  kill: (pid: number, signal: NodeJS.Signals) => void = process.kill
): boolean {
  return terminatePosixProcessGroup(pid, kill);
}

export async function settleTreeCleanupWithin(
  operation: Promise<boolean>,
  timeoutMs: number,
  onTimeout: () => void = () => {}
): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { onTimeout(); } catch { /* best effort */ }
      finish(false);
    }, timeoutMs);
    operation.then(finish, () => finish(false));
  });
}

type SupervisorOptions = {
  entryFile: string;
  validateProjectTimeoutMs?: number;
  clientWriter?: (message: JSONRPCMessage) => void;
  treeTokenRetrier?: (pid: number) => boolean | Promise<boolean>;
  treeCleanupTimeoutMs?: number;
  cleanupTokenRetryBaseMs?: number;
  cleanupTokenRetryCapMs?: number;
  eventWriter?: (
    level: "warn" | "error" | "info",
    event: string,
    details?: Record<string, unknown>
  ) => void;
  monotonicNow?: () => number;
  timerScheduler?: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  timerClearer?: (timer: NodeJS.Timeout) => void;
  workerSpawner?: () => ChildProcessWithoutNullStreams;
  treeTerminator?: (pid: number) => boolean | Promise<boolean>;
};

type RequestId = string | number;

export type ExitInfo = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

type RetryRecommendation = "narrow-query" | "clear-cache" | "report-bug" | "same-request";

export type RestartContext = {
  toolName: string | undefined;
  durationMs: number;
  lastStage: string | undefined;
  lastStageElapsedMs: number | undefined;
  lastStageMeta: unknown;
  exit: ExitInfo;
  toolArgsRedacted: Record<string, unknown> | undefined;
  /** `true` when redaction replaced any value with a sentinel placeholder; the synthetic envelope omits `suggestedCall` in that case. */
  toolArgsRedactedModified: boolean;
  retryRecommendation: RetryRecommendation;
};

export type PendingRequestSnapshot = {
  id: RequestId;
  method?: string;
  toolName?: string;
  toolArgsRedacted?: Record<string, unknown>;
  /** `true` when toolArgsRedacted contains sentinel placeholders (truncate/redact/overflow). */
  toolArgsRedactedModified?: boolean;
  startedAt: number;
  /**
   * Framing mode of the inbound frame that carried this request, captured at
   * admission. Every terminal client-bound write for this request (forwarded
   * worker response, timeout/queue-limit/restart synthesis) uses THIS mode —
   * never the connection's latest inbound mode. Retained for the pending
   * entry's whole lifetime (including client-cancelled tombstones) until the
   * entry is discarded.
   */
  mode?: ConcreteFramingMode;
  /**
   * The supervisor's era at this request's admission ("unselected" occurs
   * only for era-neutral server/discover admitted before any lock). Always
   * set at runtime by createPendingRequest, the sole constructor; optional at
   * the type level for tolerant synthetic-builder inputs and exported-type
   * compatibility — no reply BUILDER may read it. Carve-out: the terminal
   * synthetic-decoration step (writeSyntheticReply → decorateSyntheticReply)
   * reads `era` to gate modern-era decoration.
   */
  era?: Era;
  lastStage?: string;
  lastStageStartedAt?: number;
  lastStageMeta?: unknown;
};

type PendingRequest = PendingRequestSnapshot & {
  deadlineTimer?: NodeJS.Timeout;
  timeoutPhase?: "queue" | "running";
  /**
   * Whether this request gets the long-running deadline and exclusive
   * dispatch, decided once by createPendingRequest from the tool name and
   * arguments. Admission, dispatch, queue draining, the deadline and the
   * response's cleanup all read this one answer: a request that took the
   * barrier under one classification and was released under another would
   * leave the barrier standing.
   */
  readonly longRunning: boolean;
};

type QueuedRequest = {
  message: JSONRPCRequest;
  pending: PendingRequest;
};

type QueueByteLimit = {
  queuedCount: number;
  queuedBytes: number;
  incomingBytes: number;
  maxQueuedBytes: number;
};

type CleanupState = {
  pid: number;
  status: "pending" | "accepted" | "unresolved";
  parentExited: boolean;
};

/**
 * Describes a thrown value without being able to throw while doing it.
 *
 * The recovery paths in this file start by turning the thrown value into a
 * string for the client's error message. Written inline as
 * `error instanceof Error ? error.message : String(error)`, that conversion
 * runs BEFORE any guard the recovery installs — and it is not safe: `String`
 * calls `toString`, which a thrown object may define to throw, and `.message`
 * may be an accessor that throws (an `Error` subclass, or any object passed
 * through `Object.defineProperty`). A throw there escaped the recovery
 * entirely and reached the frame reader, which drops the frame as a parse
 * error: the request the recovery existed to answer was lost, with no reply,
 * no deadline and its queue still parked.
 *
 * Every step is inside the guard, `instanceof` included — a Proxy can throw
 * from its `getPrototypeOf` trap — and the fallback is a constant, so this
 * function has no throwing path of its own.
 */
function describeThrown(error: unknown): string {
  try {
    const described = error instanceof Error ? error.message : error;
    return typeof described === "string" ? described : String(described);
  } catch {
    return "<error description unavailable>";
  }
}

function isRequest(message: JSONRPCMessage): message is JSONRPCRequest {
  return "method" in message && "id" in message;
}

function isNotification(message: JSONRPCMessage): message is JSONRPCNotification {
  return "method" in message && !("id" in message);
}

function isResponse(message: JSONRPCMessage): message is JSONRPCResponse {
  return !("method" in message) && "id" in message;
}

function isToolArgumentsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getTrackedRequestId(message: { id?: unknown }): RequestId | undefined {
  return typeof message.id === "string" || typeof message.id === "number"
    ? message.id
    : undefined;
}

function requestKey(id: RequestId): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * Frozen premigration reply for a tools/call whose name is not registered
 * (typo OR flag-disabled tool — indistinguishable, exactly as the v1 SDK
 * answered): a SUCCESSFUL CallToolResult with isError:true and one text
 * content entry embedding the v1 error string. The v2 SDK throws a raw
 * -32602 instead, so the supervisor synthesizes this envelope for
 * LEGACY-era registry misses (see handleClientMessage) to keep the legacy
 * wire byte-identical to the premigration baseline
 * (tests/fixtures/premigration/error-code-inventory.json, disabled-tool
 * row). The modern era keeps the raw -32602 (sanctioned: tool absence is a
 * params problem on 2026-07-28, mirroring the SDK's own not-found mapping).
 */
export function buildUnknownToolNotFoundReply(id: RequestId, toolName: string): JSONRPCResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: `MCP error -32602: Tool ${toolName} not found` }],
      isError: true
    }
  } as JSONRPCResponse;
}

function buildLegacyMalformedToolArgumentsReply(
  id: RequestId,
  argumentsValue: unknown
): JSONRPCResponse {
  const received = argumentsValue === null
    ? "null"
    : Array.isArray(argumentsValue)
      ? "array"
      : typeof argumentsValue;
  const message = JSON.stringify([
    {
      code: "invalid_type",
      expected: "object",
      received,
      path: ["params", "arguments"],
      message: `Expected object, received ${received}`
    }
  ], null, 2);
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32603, message }
  } as JSONRPCResponse;
}

export function buildLegacyJsonRpcError(id: RequestId): JSONRPCResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32603,
      message: "MCP worker restarted while handling the request. Retry the request."
    }
  } as JSONRPCResponse;
}

function byteLengthUtf8(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function isRedactKey(key: string): boolean {
  return REDACT_KEY_PATTERNS.some((re) => re.test(key));
}

type RedactCounter = { modified: boolean };

function redactValue(
  value: unknown,
  counter: RedactCounter,
  keyName?: string,
  depth = 0
): unknown {
  if (keyName !== undefined && !PRESERVED_PATH_KEYS.has(keyName) && isRedactKey(keyName)) {
    counter.modified = true;
    return "<redacted>";
  }

  if (value === null || value === undefined) {
    return value;
  }

  const valueType = typeof value;

  if (valueType === "string") {
    const str = value as string;
    if (keyName !== undefined && PRESERVED_PATH_KEYS.has(keyName)) {
      return str;
    }
    const byteLen = byteLengthUtf8(str);
    if (byteLen > MAX_STRING_BYTES) {
      counter.modified = true;
      return `<truncated:${byteLen} bytes>`;
    }
    return str;
  }

  if (valueType === "number" || valueType === "boolean") {
    return value;
  }

  // Everything below recurses. Past the depth ceiling the sub-graph is
  // replaced wholesale, which also sets `modified` so no `suggestedCall` is
  // ever derived from a depth-truncated copy.
  if (depth >= MAX_REDACT_DEPTH) {
    counter.modified = true;
    return MAX_DEPTH_SENTINEL;
  }

  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_LENGTH) {
      counter.modified = true;
      const head = value
        .slice(0, MAX_ARRAY_LENGTH)
        .map((item) => redactValue(item, counter, undefined, depth + 1));
      head.push(`<+${value.length - MAX_ARRAY_LENGTH} more>`);
      return head;
    }
    return value.map((item) => redactValue(item, counter, undefined, depth + 1));
  }

  if (valueType === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const limited = entries.slice(0, MAX_OBJECT_KEYS);
    const result: Record<string, unknown> = {};
    for (const [key, child] of limited) {
      result[key] = redactValue(child, counter, key, depth + 1);
    }
    if (entries.length > MAX_OBJECT_KEYS) {
      counter.modified = true;
      result["<+more>"] = `<+${entries.length - MAX_OBJECT_KEYS} more keys>`;
    }
    return result;
  }

  return undefined;
}

type RedactedToolArgs = {
  args: Record<string, unknown>;
  /** `true` when redaction replaced any value with a sentinel; supervisor uses this to decide whether to surface `suggestedCall`. */
  modified: boolean;
};

export function redactToolArgs(args: unknown): RedactedToolArgs {
  if (args === null || args === undefined || typeof args !== "object" || Array.isArray(args)) {
    return { args: {}, modified: false };
  }
  const counter: RedactCounter = { modified: false };
  const redacted = redactValue(args, counter);
  if (redacted && typeof redacted === "object" && !Array.isArray(redacted)) {
    return { args: redacted as Record<string, unknown>, modified: counter.modified };
  }
  return { args: {}, modified: counter.modified };
}

function redactDiagnosticValue(value: unknown): unknown {
  const counter: RedactCounter = { modified: false };
  return redactValue(value, counter) ?? null;
}

function buildSyntheticToolResult(
  id: RequestId,
  structuredContent: Record<string, unknown>
): JSONRPCResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      isError: true,
      structuredContent
    }
  } as unknown as JSONRPCResponse;
}

/**
 * Whether the server serves a tool of this name. The tool schema registry is
 * authoritative: src/cli.ts loads the server module before the supervisor
 * starts, under the same environment as the worker, so a deprecated alias
 * not switched on with MCP_DEPRECATED_TOOLS=on is absent from it, exactly like
 * an unknown name. An empty registry (a supervisor constructed without the
 * server module) treats every name as served — the same population gate as
 * the legacy unknown-tool intercept.
 */
function isServedToolName(name: string | undefined): boolean {
  return name !== undefined && (registeredToolCount() === 0 || getToolSchema(name) !== undefined);
}

/**
 * Whether a call of a served tool gets the long-running deadline and exclusive
 * dispatch. Asked only at admission; see PendingRequest.longRunning.
 */
function isServedLongRunningCall(name: string | undefined, args: unknown): boolean {
  return isLongRunningToolCall(name, args) && isServedToolName(name);
}

/**
 * The `meta.deprecated` entry of a synthetic reply to a served alias call
 * (the alias's replacements, narrowed to the task's tool when the arguments
 * name one); nothing for a catalog tool or for a name the server does not
 * serve.
 */
function aliasDeprecationMeta(
  toolName: string | undefined,
  toolArgs: unknown
): { deprecated?: AliasDeprecation } {
  const deprecated = isServedToolName(toolName) ? aliasDeprecation(toolName, toolArgs) : undefined;
  return deprecated !== undefined ? { deprecated } : {};
}

/**
 * Queue-overflow reply. For `tools/call`, `toolName` and `toolArgs` (the
 * redacted arguments) identify the call when known, so an alias call's reply
 * carries `meta.deprecated`.
 */
export function buildSupervisorQueueLimitReply(
  id: RequestId,
  method: string,
  toolName?: string,
  toolArgs?: Record<string, unknown>,
  byteLimit?: QueueByteLimit
): JSONRPCResponse {
  const byteDetail = byteLimit === undefined ? undefined
    : `The MCP supervisor request queue holds ${byteLimit.queuedBytes} bytes. ` +
      `Adding this ${byteLimit.incomingBytes}-byte request would exceed the queue limit of ${byteLimit.maxQueuedBytes} bytes.`;
  if (method !== "tools/call") {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message: byteDetail === undefined
          ? "MCP supervisor request queue is full."
          : `${byteDetail} Retry after the supervisor queue drains.`
      }
    } as JSONRPCResponse;
  }

  return buildSyntheticToolResult(id, {
    error: {
      type: "about:blank/mcp/limit-exceeded",
      title: "Supervisor queue limit exceeded",
      detail: byteDetail ?? "The MCP supervisor request queue is full.",
      status: 413,
      code: "ERR_LIMIT_EXCEEDED",
      instance: `urn:mcp:request:${String(id)}`,
      retryClass: "transient",
      issueOrigin: "tool_issue",
      hints: ["Retry after the supervisor queue drains."]
    },
    meta: {
      synthetic: true,
      syntheticSource: "supervisor",
      queue: {
        reason: "supervisor-request-queue",
        maxQueued: MAX_SUPERVISOR_QUEUE,
        queuedCount: byteLimit?.queuedCount ?? MAX_SUPERVISOR_QUEUE
      },
      ...aliasDeprecationMeta(toolName, toolArgs)
    }
  });
}

type BuildValidateProjectTimeoutReplyInput = {
  request: PendingRequestSnapshot;
  phase: "queue" | "running";
  deadlineMs: number;
  now: number;
  workerRestartInitiated: boolean;
};

export function buildValidateProjectTimeoutReply(
  input: BuildValidateProjectTimeoutReplyInput
): JSONRPCResponse {
  const { request, phase, deadlineMs, now, workerRestartInitiated } = input;
  // A catalog tool names itself and offers the retry as validated
  // meta.nextActions; the 8.x reply keeps its frozen shape.
  const catalogTool = isCatalogToolName(request.toolName) ? request.toolName : undefined;
  const timedOutTool = catalogTool ?? "validate-project";
  const queuedCatalogCall = catalogTool !== undefined && phase === "queue";
  const retryRecommendation = decideRetryRecommendation(
    {
      lastStage: request.lastStage,
      lastStageMeta: request.lastStageMeta,
      exit: { code: null, signal: null }
    },
    []
  );
  const error: Record<string, unknown> = {
    type: "about:blank/mcp/tool-timeout",
    title: "MCP tool timed out",
    detail: queuedCatalogCall
      ? `${timedOutTool} waited behind other calls until its ${deadlineMs} ms deadline and did not start.`
      : `${timedOutTool} exceeded its ${deadlineMs} ms deadline.`,
    status: 408,
    code: "ERR_TOOL_TIMEOUT",
    instance: `urn:mcp:request:${String(request.id)}`,
    retryClass: "transient",
    issueOrigin: "tool_issue",
    hints: [queuedCatalogCall
      ? "Retry after the earlier calls have answered."
      : "Retry the request or narrow the validation scope."]
  };
  const toolName = request.toolName;
  // Only a request that held a deadline reaches this reply, so the 8.x retry
  // is offered for the one 8.x tool it names as timed out, without asking
  // again whether the call was long-running.
  if (
    catalogTool === undefined &&
    toolName === timedOutTool &&
    request.toolArgsRedacted !== undefined &&
    !request.toolArgsRedactedModified &&
    getToolSchema(toolName) !== undefined
  ) {
    const gated = buildSuggestedCall({
      tool: toolName,
      params: request.toolArgsRedacted
    });
    if (gated.suggestedCall) {
      error.suggestedCall = gated.suggestedCall;
    }
  }
  const nextActions = catalogTool !== undefined
    ? catalogRetryNextActions(catalogTool, request.toolArgsRedacted, request.toolArgsRedactedModified)
    : [];

  return buildSyntheticToolResult(request.id, {
    error,
    meta: {
      synthetic: true,
      syntheticSource: "supervisor",
      timeout: {
        tool: timedOutTool,
        phase,
        durationMs: Math.max(0, now - request.startedAt),
        deadlineMs,
        lastStage: request.lastStage ?? null,
        lastStageElapsedMs:
          request.lastStageStartedAt === undefined
            ? null
            : Math.max(0, now - request.lastStageStartedAt),
        lastStageMeta: redactDiagnosticValue(request.lastStageMeta),
        redactedToolArgs: request.toolArgsRedacted ?? {},
        redactedToolArgsModified: request.toolArgsRedactedModified ?? false,
        retryRecommendation,
        workerRestartInitiated
      },
      ...(nextActions.length > 0 ? { nextActions } : {}),
      ...aliasDeprecationMeta(request.toolName, request.toolArgsRedacted)
    }
  });
}

/**
 * Recovery for a catalog tool's synthetic reply: the same call again, as a
 * validated `meta.nextActions` entry. Redaction-modified arguments carry
 * placeholders that are not safe to replay, so they yield none.
 */
function catalogRetryNextActions(
  tool: string,
  redactedArgs: Record<string, unknown> | undefined,
  redactedArgsModified: boolean | undefined
): ReturnType<typeof finalizeNextActions> {
  if (redactedArgs === undefined || redactedArgsModified) {
    return [];
  }
  return finalizeNextActions([{ tool, params: redactedArgs }]);
}

export function decideRetryRecommendation(
  ctx: Pick<RestartContext, "lastStage" | "lastStageMeta" | "exit">,
  recentRestartTimestamps: number[]
): RetryRecommendation {
  if (ctx.lastStage === "target-lookup") {
    const meta = ctx.lastStageMeta as { targetTotal?: unknown } | undefined;
    const targetTotal = typeof meta?.targetTotal === "number" ? meta.targetTotal : undefined;
    if (targetTotal !== undefined && targetTotal > 5) {
      return "narrow-query";
    }
  }

  if (ctx.exit.signal === "SIGABRT" || ctx.exit.signal === "SIGSEGV" || ctx.exit.signal === "SIGKILL") {
    return "clear-cache";
  }

  if (recentRestartTimestamps.length >= RESTART_REPEAT_THRESHOLD) {
    return "report-bug";
  }

  return "same-request";
}

export function buildSyntheticCallToolResult(
  id: RequestId,
  ctx: RestartContext
): JSONRPCResponse {
  const tool = ctx.toolName ?? "unknown";
  const catalogTool = isCatalogToolName(ctx.toolName) ? ctx.toolName : undefined;
  const hints: string[] = [];
  if (ctx.lastStage) {
    const indexNote = (() => {
      const meta = ctx.lastStageMeta as
        | { targetIndex?: unknown; targetTotal?: unknown }
        | undefined;
      if (
        meta &&
        typeof meta.targetIndex === "number" &&
        typeof meta.targetTotal === "number"
      ) {
        return `at index ${meta.targetIndex}/${meta.targetTotal}`;
      }
      return "";
    })();
    const recommendation = (() => {
      switch (ctx.retryRecommendation) {
        case "narrow-query":
          // mixinConfigPath is an 8.x input; a catalog call narrows its own way.
          if (catalogTool === "project-validate") {
            return "validate its mixin configs one at a time with mixin-validate configPaths and retry";
          }
          if (catalogTool !== undefined) {
            return "validate fewer mixin classes per call and retry";
          }
          return "narrow mixinConfigPath to one file and retry";
        case "clear-cache":
          return "clear cache and retry";
        case "report-bug":
          return "report a bug — repeated worker exits";
        case "same-request":
        default:
          return "retry the same request";
      }
    })();
    hints.push(
      `lastStage=${ctx.lastStage}${indexNote ? ` ${indexNote}` : ""} — ${recommendation}`
    );
  } else {
    hints.push("worker exited before stage tracking began");
  }

  const error: Record<string, unknown> = {
    type: "about:blank/mcp/worker-restart",
    title: "MCP worker restarted",
    detail: `The worker process exited while handling tools/call (${tool}).`,
    status: 503,
    code: "ERR_WORKER_RESTART",
    instance: `urn:mcp:request:${String(id)}`,
    hints
  };
  // Mutated args carry sentinel placeholders (`<truncated:…>`, `<redacted>`)
  // that are not safe to retry. Surface them on `meta.restart.redactedToolArgs`
  // for diagnostics instead.
  if (catalogTool === undefined && ctx.toolArgsRedacted !== undefined && !ctx.toolArgsRedactedModified) {
    // Only emit `suggestedCall` when the resolved tool name is a
    // currently-registered public tool. The "unknown" fallback above and
    // unregistered names (typo, disabled tool, version-skewed) cannot
    // produce a re-callable payload; buildSuggestedCall fails open for
    // unregistered names so the registration check belongs here. The
    // diagnostic `restart.redactedToolArgs` field below still surfaces the
    // args.
    if (
      ctx.toolName !== undefined &&
      ctx.toolName.length > 0 &&
      getToolSchema(ctx.toolName) !== undefined
    ) {
      const gated = buildSuggestedCall({
        tool: ctx.toolName,
        params: ctx.toolArgsRedacted as Record<string, unknown>
      });
      if (gated.suggestedCall) {
        error.suggestedCall = gated.suggestedCall;
      }
    }
  }
  if (ctx.lastStage !== undefined) {
    error.failedStage = ctx.lastStage;
  }

  const restart: Record<string, unknown> = {
    tool,
    durationMs: ctx.durationMs,
    lastStage: ctx.lastStage ?? null,
    lastStageElapsedMs: ctx.lastStageElapsedMs ?? null,
    lastStageMeta: ctx.lastStageMeta ?? null,
    exit: {
      code: ctx.exit.code,
      signal: ctx.exit.signal
    },
    retryRecommendation: ctx.retryRecommendation
  };
  // Diagnostic echo (paired with the modified flag); not retryable.
  if (ctx.toolArgsRedacted !== undefined) {
    restart.redactedToolArgs = ctx.toolArgsRedacted;
    restart.redactedToolArgsModified = ctx.toolArgsRedactedModified;
  }
  const meta: Record<string, unknown> = {
    synthetic: true,
    syntheticSource: "supervisor",
    restart
  };
  if (catalogTool !== undefined && ctx.retryRecommendation === "same-request") {
    // A catalog tool offers the retry as validated meta.nextActions instead
    // of error.suggestedCall, and only when the advice is to send the same
    // request: after repeated exits, a crash signal or an over-wide lookup,
    // replaying the call that ended the worker would contradict the hint.
    const nextActions = catalogRetryNextActions(
      catalogTool,
      ctx.toolArgsRedacted,
      ctx.toolArgsRedactedModified
    );
    if (nextActions.length > 0) {
      meta.nextActions = nextActions;
    }
  }
  Object.assign(meta, aliasDeprecationMeta(ctx.toolName, ctx.toolArgsRedacted));

  return buildSyntheticToolResult(id, { error, meta });
}

export function pruneRestartTimestamps(
  timestamps: number[],
  now: number,
  windowMs = RESTART_WINDOW_MS
): number[] {
  const cutoff = now - windowMs;
  return timestamps.filter((t) => t >= cutoff);
}

/**
 * Group a worker-exit batch by toolName and produce the per-tool pruned
 * timestamp set plus the post-exit snapshot. Grouping ensures one exit
 * counts as one death per tool regardless of how many concurrent pending
 * requests it killed. `prunedByTool` feeds `buildWorkerRestartReply`;
 * `updatedByTool` is what the caller writes back to `recentRestarts`.
 */
export function buildExitTimestampGroups(
  pendingToolNames: Iterable<string | undefined>,
  recentRestarts: Map<string, number[]>,
  now: number
): { prunedByTool: Map<string, number[]>; updatedByTool: Map<string, number[]> } {
  const prunedByTool = new Map<string, number[]>();
  const updatedByTool = new Map<string, number[]>();
  for (const raw of pendingToolNames) {
    const toolName = raw ?? "unknown";
    if (prunedByTool.has(toolName)) continue;
    const pruned = pruneRestartTimestamps(recentRestarts.get(toolName) ?? [], now);
    prunedByTool.set(toolName, pruned);
    updatedByTool.set(toolName, [...pruned, now]);
  }
  return { prunedByTool, updatedByTool };
}

type BuildWorkerRestartReplyOptions = {
  structuredRestartDisabled?: boolean;
};

export function buildWorkerRestartReply(
  req: PendingRequestSnapshot,
  exit: ExitInfo,
  now: number,
  recentRestartTimestamps: number[],
  options: BuildWorkerRestartReplyOptions = {}
): JSONRPCResponse {
  if (options.structuredRestartDisabled || req.method !== "tools/call") {
    return buildLegacyJsonRpcError(req.id);
  }

  const pruned = pruneRestartTimestamps(recentRestartTimestamps, now);
  // Include the current restart in the count so "3 deaths in 60s →
  // report-bug" fires on the third event, not the fourth.
  const updatedTimestamps = [...pruned, now];
  const recommendation = decideRetryRecommendation(
    {
      lastStage: req.lastStage,
      lastStageMeta: req.lastStageMeta,
      exit
    },
    updatedTimestamps
  );

  const ctx: RestartContext = {
    toolName: req.toolName,
    durationMs: Math.max(0, now - req.startedAt),
    lastStage: req.lastStage,
    lastStageElapsedMs:
      req.lastStageStartedAt !== undefined
        ? Math.max(0, now - req.lastStageStartedAt)
        : undefined,
    lastStageMeta: req.lastStageMeta,
    exit,
    toolArgsRedacted: req.toolArgsRedacted,
    toolArgsRedactedModified: req.toolArgsRedactedModified ?? false,
    retryRecommendation: recommendation
  };
  return buildSyntheticCallToolResult(req.id, ctx);
}

function debugSupervisor(event: string, details?: Record<string, unknown>): void {
  if (!SUPERVISOR_DEBUG_ENABLED) {
    return;
  }
  log("info", `supervisor.debug.${event}`, details);
}

export class StdioSupervisor {
  private readonly entryFile: string;
  private readonly validateProjectTimeoutMs: number;
  private readonly workerStartupWatchdogMs: number;
  private readonly clientWriter: ((message: JSONRPCMessage) => void) | undefined;
  private readonly treeTokenRetrier: ((pid: number) => boolean | Promise<boolean>) | undefined;
  private readonly treeCleanupTimeoutMs: number;
  private readonly cleanupTokenRetryBaseMs: number;
  private readonly cleanupTokenRetryCapMs: number;
  private readonly eventWriter: NonNullable<SupervisorOptions["eventWriter"]>;
  private readonly monotonicNow: () => number;
  private readonly timerScheduler: NonNullable<SupervisorOptions["timerScheduler"]>;
  private readonly timerClearer: NonNullable<SupervisorOptions["timerClearer"]>;
  private readonly workerSpawner: () => ChildProcessWithoutNullStreams;
  private readonly treeTerminator: ((pid: number) => boolean | Promise<boolean>) | undefined;
  private readonly clientMaxFrameBytes = loadMaxFrameBytes();
  private readonly clientReader = new JsonRpcFrameReader({ maxFrameBytes: this.clientMaxFrameBytes });
  private readonly workerReaders = new Map<ChildProcessWithoutNullStreams, JsonRpcFrameReader>();
  private readonly queuedRequests: QueuedRequest[] = [];
  private readonly queuedNotifications: JSONRPCMessage[] = [];
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly recentRestarts = new Map<string, number[]>();
  private readonly liveChildren = new Set<ChildProcessWithoutNullStreams>();
  private readonly staleChildren = new Set<ChildProcessWithoutNullStreams>();
  private readonly cleanupStates = new Map<ChildProcessWithoutNullStreams, CleanupState>();
  private readonly unresolvedTreeTokens = new Set<number>();
  private readonly restartBackoff = new RestartBackoffState();
  private readonly terminalChildren = new WeakSet<ChildProcessWithoutNullStreams>();
  /**
   * Workers started by the DEFAULT spawner on POSIX, which spawns them
   * detached — so each one leads its own process group and `-pid` names
   * exactly that group. Only these are group-signalled after an unexpected
   * exit: a child handed in by an injected spawner carries no such guarantee,
   * and its pid may not be a group id this supervisor owns.
   */
  private readonly processGroupLeaders = new WeakSet<ChildProcessWithoutNullStreams>();
  private readonly spawnsProcessGroupLeaders: boolean;
  /**
   * Monotonic worker-generation counter (incremented per successful spawn).
   * Recorded into finality tombstones so retention can be bounded per
   * generation; hand-injected children in tests that bypass spawnWorker run
   * as generation 0.
   */
  private workerGeneration = 0;
  /**
   * Response-finality tombstones: request key → {originating worker
   * generation, originating framing mode}, recorded by writeSyntheticReply
   * the moment a synthetic response is written. While a tombstone exists, any
   * worker RESPONSE for that id is discarded (with a logged
   * `supervisor.late_response_discarded` event) instead of being forwarded —
   * the synthesized response was terminal, and exactly one response per id
   * must reach the client. A tombstone is cleared when its id is re-forwarded
   * to a worker (forwardRequest), because a client may legally retry with the
   * same id; finality is per request INSTANCE, not per id forever.
   *
   * `mode` is retained deliberately even though discard writes nothing today:
   * a tombstoned id keeps its originating framing mode until discard, so any
   * future terminal write for that id — should the discard policy ever gain
   * one — answers in the originating framing.
   *
   * Retention bound: entries with generation ≤ G are dropped when the
   * generation-G child emits "close" (process ended AND its stdio streams
   * closed — Node's guarantee for that event). This is safe: worker frames
   * only enter handleWorkerMessage from the CURRENT child, the supervisor
   * only forwards ids with live pending entries, and forwarding clears the
   * id's tombstone — so once every generation that could have seen a
   * tombstoned id is gone with streams closed, no current child can ever
   * deliver a frame for it. Also cleared wholesale on shutdown.
   */
  private readonly syntheticTombstones = new Map<
    string,
    { generation: number; mode?: ConcreteFramingMode }
  >();

  private child: ChildProcessWithoutNullStreams | undefined;
  /**
   * The one response `handleWorkerMessage` is part-way through settling.
   *
   * It removes a response's pending entry BEFORE writing the reply, so between
   * those two statements the id is owed a response that NOTHING records: the
   * entry is gone, no deadline is armed for anything but validate-project, and
   * the worker considers the request answered. A fault in that window used to
   * be indistinguishable from an id already settled, and the request stayed
   * unanswered for the life of an otherwise healthy session.
   *
   * Set the moment the entry is deleted and cleared the moment the write
   * returns, so it is defined only inside that window and only ever names one
   * request. `answerFaultedWorkerResponse` is the sole reader, and it consumes
   * the marker rather than merely reading it.
   */
  private settlingWorkerResponse:
    | { key: string; snapshot: Pick<PendingRequestSnapshot, "id" | "era" | "mode"> }
    | undefined;

  private childReady = false;
  /**
   * Monotonic timestamp of the current generation's adoption, or undefined
   * while no generation is adopted. Read once at exit to tell a generation
   * that served from one that stood down the moment it came up.
   */
  private childReadyAt: number | undefined;
  /**
   * Consecutive adopted generations that stood down CLEANLY before they had
   * been ready for MIN_HEALTHY_WORKER_READY_MS. Any other outcome — a crash, a
   * signal, a generation that served — clears it.
   */
  private consecutiveImmediateStandDowns = 0;
  private shuttingDown = false;
  private restartTimer: NodeJS.Timeout | undefined;
  private cleanupRetryTimer: NodeJS.Timeout | undefined;
  private cleanupRetryIndex = 0;
  private readonly cleanupRetryAttempts = new Map<number, number>();
  private readonly cleanupRetriesInFlight = new Map<number, Promise<void>>();
  private startupWatchdog: NodeJS.Timeout | undefined;
  private validateBarrierKey: string | undefined;
  private runningValidateKey: string | undefined;
  private attemptToken = 0;
  private currentRetryReservation: RestartReservation | undefined;
  private retryPaused = false;
  private workerStderrBuffer = "";
  /**
   * `true` while the tail of an over-long stderr line is being discarded: the
   * held prefix was already flushed, and everything up to the next newline
   * belongs to that same line.
   */
  private workerStderrDroppingLine = false;
  /**
   * Framing mode of the most recently detected inbound client frame. NOT used
   * for request-correlated writes (those use the originating request's
   * captured mode); this is only the documented fallback for client-bound
   * writes that correlate to no request id (worker-originated notifications
   * and server->client requests forwarded at handleWorkerMessage, and
   * untracked-id responses with no finality tombstone — tombstoned ids are
   * discarded, never forwarded).
   */
  private lastInboundClientMode: ConcreteFramingMode = DEFAULT_CLIENT_MODE;
  /**
   * The original framing mode and body size follow the exact message through
   * admission, queue draining and initialize replay.
   */
  private readonly inboundFrames = new WeakMap<JSONRPCMessage, { mode: ConcreteFramingMode; bodyBytes: number }>();
  private initializeRequest: JSONRPCRequest | undefined;
  private initializedNotification: JSONRPCNotification | undefined;
  /**
   * Number of queued requests that arrived before an initial initialize while
   * the worker was unavailable. Only era-neutral modern discovers can occupy
   * this prefix; readiness forwards it before initialize, then keeps the queue
   * suffix gated until the initialization response. A RE-initialize (the era
   * is already legacy) has no prefix at all: nothing queued may overtake it.
   */
  private initializePredecessorCount = 0;
  private clientInitialized = false;
  private replayingInitialization = false;
  private initializeSentToWorker = false;
  /**
   * Process-lifetime era state. The supervisor is the SOLE era gatekeeper:
   * classification happens at admission (handleClientMessage), in stdin
   * order. The first valid NON-discover era signal locks the era (initialize
   * → legacy; shallow-valid modern `_meta` request → modern); the lock is
   * one-way and survives worker restarts.
   */
  private era: Era = "unselected";
  /**
   * Whether `start()` attached this instance to the real process stdio. Only
   * then may a teardown touch process-wide state (the framing-fatal exit
   * code); white-box suites construct supervisors without starting them and
   * must never have their own runner's exit status rewritten.
   */
  private ownsProcessStdio = false;
  /**
   * Whether a fatal fault has already armed the explicit process exit. A
   * second fault must not stack another watchdog or cut the first teardown
   * short.
   */
  private fatalExitScheduled = false;
  /** Memoized teardown; see shutdown(). */
  private shutdownRun: Promise<void> | undefined;

  constructor(options: SupervisorOptions) {
    this.entryFile = options.entryFile;
    this.validateProjectTimeoutMs = options.validateProjectTimeoutMs ?? loadValidateProjectTimeoutMs();
    this.workerStartupWatchdogMs = computeWorkerStartupWatchdogMs(this.validateProjectTimeoutMs);
    this.clientWriter = options.clientWriter;
    this.treeTokenRetrier = options.treeTokenRetrier;
    this.treeCleanupTimeoutMs = options.treeCleanupTimeoutMs ?? DEFAULT_TREE_CLEANUP_TIMEOUT_MS;
    this.cleanupTokenRetryBaseMs = Math.max(
      1,
      Math.floor(options.cleanupTokenRetryBaseMs ?? DEFAULT_CLEANUP_TOKEN_RETRY_BASE_MS)
    );
    this.cleanupTokenRetryCapMs = Math.max(
      this.cleanupTokenRetryBaseMs,
      Math.floor(options.cleanupTokenRetryCapMs ?? DEFAULT_CLEANUP_TOKEN_RETRY_CAP_MS)
    );
    this.eventWriter = options.eventWriter ?? log;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.timerScheduler = options.timerScheduler ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.timerClearer = options.timerClearer ?? ((timer) => clearTimeout(timer));
    this.spawnsProcessGroupLeaders = options.workerSpawner === undefined && process.platform !== "win32";
    this.workerSpawner = options.workerSpawner ?? (() => spawn(process.execPath, [...process.execArgv, this.entryFile], {
      env: {
        ...process.env,
        [WORKER_MODE_ENV]: "1"
      },
      stdio: ["pipe", "pipe", "pipe"],
      ...(process.platform === "win32" ? {} : { detached: true })
    }));
    this.treeTerminator = options.treeTerminator;
  }

  async start(): Promise<void> {
    this.ownsProcessStdio = true;
    process.stdin.on("data", this.handleClientData);
    process.stdin.on("error", this.handleClientError);
    process.stdin.on("end", this.handleClientClosed);
    process.stdin.on("close", this.handleClientClosed);
    process.stdin.resume();

    process.on("SIGINT", this.handleTerminateSignal);
    process.on("SIGTERM", this.handleTerminateSignal);
    // SIGHUP is what a terminating launcher or a vanishing session sends.
    // Left to the OS default it kills this process where it stands, and the
    // detached worker process group survives with nobody left to reap it.
    process.on("SIGHUP", this.handleTerminateSignal);
    // The supervisor OWNS this process's fatal handlers: it is the only party
    // that can reach shutdown() and terminate the worker's process group.
    // Node's default handler prints a stack and leaves the worker orphaned.
    process.on("uncaughtException", this.handleFatalError);
    process.on("unhandledRejection", this.handleFatalError);

    this.spawnWorker();
  }

  private readonly handleClientData = (chunk: Buffer): void => {
    this.clientReader.processChunk(chunk, {
      onFrame: ({ message, mode, bodyBytes }) => {
        this.inboundFrames.set(message, { mode, bodyBytes });
        this.lastInboundClientMode = mode;
        this.handleClientMessage(message);
      },
      onError: (error) => {
        if (isJsonRpcFramingFatalError(error)) {
          // The client stream can no longer be framed. Every later byte would
          // be guesswork, so the session ends with this diagnostic rather than
          // leaving a live process that silently answers nothing (the wedge
          // this repair removes).
          this.eventWriter("error", "supervisor.client_framing_fatal", {
            message: error.message
          });
          if (this.ownsProcessStdio) {
            // A client protocol violation ended the session — distinguishable
            // by a launcher from the code 0 of an ordinary stdin close. Set the
            // code rather than calling process.exit(), so the shutdown finishes
            // and the diagnostic is flushed.
            process.exitCode = 1;
          }
          void this.shutdown();
          return;
        }
        log("warn", "supervisor.client_parse_error", { message: error.message });
      }
    });
  };

  /** The captured per-frame mode of an inbound client message, if known. */
  private modeForMessage(message: JSONRPCMessage | undefined): ConcreteFramingMode | undefined {
    return message === undefined ? undefined : this.inboundFrames.get(message)?.mode;
  }

  private readonly handleClientError = (error: Error): void => {
    log("warn", "supervisor.client_stream_error", { message: error.message });
  };

  private readonly handleClientClosed = (): void => {
    void this.shutdown();
  };

  private readonly handleTerminateSignal = (): void => {
    void this.shutdown();
  };

  /**
   * Terminal fault in the supervisor process. Reported through the injected
   * event writer, then routed into the ordinary shutdown so the detached
   * worker group is reaped rather than orphaned by a crash.
   */
  private readonly handleFatalError = (reason: unknown): void => {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    this.eventWriter("error", "supervisor.fatal", {
      message: error.message,
      stack: error.stack
    });
    // Always the SAME teardown promise, so a second fault arriving mid-shutdown
    // waits for the worker group to be reaped instead of racing it to the exit.
    const teardown = this.shutdown();
    if (!this.ownsProcessStdio) {
      // Embedded or white-box supervisor: the host owns this process's fate.
      void teardown.catch(() => undefined);
      return;
    }
    process.exitCode = 1;
    if (this.fatalExitScheduled) return;
    this.fatalExitScheduled = true;
    // Registering fatal handlers suppressed node's default abort, so the exit
    // is no longer implied by the crash — it has to be performed. Cleanup
    // first, bounded, then leave with the non-zero status regardless of what
    // is still holding the event loop.
    const watchdog = setTimeout(() => {
      this.eventWriter("error", "supervisor.fatal_exit_forced", {
        timeoutMs: FATAL_SHUTDOWN_WATCHDOG_MS
      });
      process.exit(1);
    }, FATAL_SHUTDOWN_WATCHDOG_MS);
    void teardown.catch(() => undefined).then(() => {
      clearTimeout(watchdog);
      process.exit(1);
    });
  };

  /**
   * Admission entry point, wrapped so a fault cannot silently drop a request.
   *
   * Anything thrown while classifying, queueing or forwarding a client frame
   * propagates out of the frame reader's `onFrame`, where the reader swallows
   * it as a parse error — the request then gets NO reply and the client waits
   * on that id forever (and on a modern-era request the one-way era lock has
   * already happened). The catch below answers the id with -32603 instead.
   *
   * The reply is conditional, and on exactly one thing: that nothing this
   * admission installed is still live at the id. A surviving instance is
   * already tracked and will be settled by an ordinary path, so answering
   * alongside it would make two terminal replies for one request; the catch
   * reports and stands down in that case rather than answering. Id-less frames
   * (notifications, malformed ids) have nothing to answer and are only logged.
   */
  private handleClientMessage(message: JSONRPCMessage): void {
    const admittedId = isRequest(message) ? getTrackedRequestId(message) : undefined;
    // Snapshot BEFORE routing: whatever is already live at this id belongs to an
    // EARLIER request instance and must survive a fault in this one.
    const preexisting =
      admittedId === undefined ? undefined : this.liveInstancesAt(requestKey(admittedId));
    try {
      this.routeClientMessage(message);
    } catch (error) {
      // `describeThrown`, not an inline conversion: this line runs BEFORE
      // every guard below, so a thrown value whose `toString` or `.message`
      // throws would escape the recovery here and cost the request its reply.
      const detail = describeThrown(error);
      // EVERY step below is individually guarded, because this whole block runs
      // inside the frame reader's `onFrame`: a throw escaping here is reported
      // as a parse error and the request is dropped — the exact loss this
      // handler exists to prevent, reintroduced by its own recovery. Guarding
      // per step rather than as a block is what keeps a faulting event writer
      // from costing the client its terminal reply, and a faulting reply from
      // costing the queue its drain.
      //
      // The two writers are separate channels, not one: in the DEFAULT
      // configuration `eventWriter` is `log`, which writes to stderr, while a
      // reply with no injected `clientWriter` goes to stdout. A failure of one
      // is therefore no evidence about the other, in either direction — which
      // is the reason each step carries its own guard rather than the block
      // carrying one.
      this.runRecoveryStep("admission.event", () => {
        this.eventWriter("error", "supervisor.admission_failed", {
          id: "id" in message ? (message as { id?: unknown }).id : undefined,
          method: "method" in message ? message.method : undefined,
          message: detail
        });
      });
      // Admission installs state before it can fault (see rollbackFailedAdmission),
      // and the -32603 below is terminal for the id — so anything half-installed
      // has to go before the reply, or it will answer the id a second time.
      let rolledBack = false;
      this.runRecoveryStep("admission.rollback", () => {
        rolledBack =
          admittedId !== undefined &&
          preexisting !== undefined &&
          this.rollbackFailedAdmission(requestKey(admittedId), preexisting);
      });
      // A rollback that FAULTED may have removed part of the state and left
      // the rest, and it reports neither — so the step above proves only that
      // it did not throw, never that the id is clear. Redo the removal through
      // the primitives themselves rather than through the method that may just
      // have thrown (a fallback that re-enters the failed step is not a
      // fallback), then read the id back. Both halves are idempotent: after a
      // rollback that succeeded they find nothing and change nothing.
      let admissionInstanceSurvives = false;
      if (admittedId !== undefined && preexisting !== undefined) {
        const admittedKey = requestKey(admittedId);
        const scope = preexisting;
        this.runRecoveryStep("admission.rollback_finality", () => {
          try {
            if (this.dropQueuedInstances(admittedKey, scope)) rolledBack = true;
            const live = this.pendingRequests.get(admittedKey);
            if (live && !scope.has(live) && this.releaseForwardedRequest(admittedKey, live)) {
              rolledBack = true;
            }
          } finally {
            // In a `finally` because the removal above may itself throw, and a
            // removal that threw part-way through is exactly the case the read
            // back has to cover. Should the read ITSELF throw, the step's guard
            // contains it and the flag stays false, so the reply goes out: a
            // request answered is the failure this handler exists to prevent,
            // and it is the safer of the two directions to fail in.
            admissionInstanceSurvives = this.hasInstanceOutside(admittedKey, scope);
          }
        });
      }
      if (!isRequest(message)) return;
      const id = getTrackedRequestId(message);
      if (id === undefined) return;
      if (admissionInstanceSurvives) {
        // Nothing could take the id away from this admission's own instance,
        // and that instance still owns it: it is tracked, so the worker's
        // answer, the worker-exit terminalization or an armed validate-project
        // deadline will settle it. Adding -32603 on top would be the second
        // terminal reply for one request, which is the one thing this handler
        // may never do. It is reported and left alone instead.
        //
        // Known limitation: a non-validate tool arms no deadline, so if the
        // fault also kept the request from reaching the worker, the id waits
        // for the worker's exit. That is the accepted cost of not adding a
        // universal per-request deadline; a blanket one would cut off the long
        // calls this server legitimately makes.
        this.runRecoveryStep("admission.rollback_incomplete", () => {
          this.eventWriter("error", "supervisor.admission_rollback_incomplete", {
            id,
            method: message.method
          });
        });
      } else {
        this.runRecoveryStep("admission.reply", () => {
          this.writeToClient(
            {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32603,
                message: `MCP supervisor failed to admit the request: ${detail}`
              }
            } as JSONRPCResponse,
            this.modeForMessage(message)
          );
        });
      }
      if (rolledBack) {
        // Something WAS removed — which is true on the stand-down branch too,
        // where a queued instance went but a forwarded one survived. The
        // released entry may have been the last occupant of a dispatch
        // barrier, and its cleared deadline was the timer that used to (much
        // later) unblock the queue behind it. Drain now instead — whether or
        // not the reply above got out, since a client channel that refused the
        // reply is no reason to leave the queue parked. A second fault must not
        // escape either: an escaping throw reaches the frame reader, which
        // swallows it as a parse error.
        this.runRecoveryStep("admission.drain", () => {
          try {
            this.drainQueue();
          } catch (drainError) {
            this.eventWriter("error", "supervisor.admission_failed", {
              id,
              method: message.method,
              message: describeThrown(drainError)
            });
          }
        });
      }
    }
  }

  /**
   * Runs one step of a fault-recovery path so that it cannot throw.
   *
   * The two frame-reader callers — the admission catch in handleClientMessage
   * and the worker-frame catch in handleWorkerData — execute inside a
   * {@link JsonRpcFrameReader}'s `onFrame`, where the reader deliberately
   * converts an escaping throw into a plain parse error: the frame is then
   * silently dropped, which for a recovery path means the request it was
   * rescuing is lost after all. `dispatchQueuedRequest` is the third caller,
   * and its exposure is wider rather than narrower: a drain is reached from
   * those two `onFrame` paths, but also from timer callbacks
   * (handleValidateProjectDeadline) and from process-event handlers
   * (handleWorkerExit), where nothing above it is prepared to contain a throw
   * at all.
   *
   * Reporting goes through `log` rather than the injected `eventWriter` so
   * that an INJECTED writer — the collaborator most likely to have thrown — is
   * not also the reporter. That NARROWS the failure; it does not remove it.
   * `eventWriter` defaults to `log` (see the constructor), so in the default
   * configuration, where nothing is injected, the reporter IS the writer that
   * just faulted. The report therefore carries its own try/catch whose handler
   * does nothing: past this point there is no reporting channel left, and a
   * throw here would drop the frame this method exists to save.
   */
  private runRecoveryStep(step: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      try {
        // describeThrown cannot throw, so the outer try/catch here guards only
        // the `log` call itself.
        log("error", "supervisor.recovery_step_failed", {
          step,
          message: describeThrown(error)
        });
      } catch {
        // Deliberately empty — see above. Nothing is left to report through.
      }
    }
  }

  /**
   * Every request INSTANCE live at `key` right now: the forwarded entry plus any
   * queued ones. Captured before admission runs so a rollback can tell the state
   * THIS admission installed from a pre-existing request that shares the id — a
   * client may legally retry an id after a terminal reply, and the supervisor
   * deliberately tolerates a client reusing a still-live one.
   */
  private liveInstancesAt(key: string): Set<PendingRequest> {
    const instances = new Set<PendingRequest>();
    const pending = this.pendingRequests.get(key);
    if (pending) instances.add(pending);
    for (const entry of this.queuedRequests) {
      if (requestKey(entry.pending.id) === key) instances.add(entry.pending);
    }
    return instances;
  }

  /**
   * Undoes the half-installed state a FAULTED admission left behind at `key`.
   *
   * Admission installs before it can fault: forwardRequest inserts the pending
   * entry, takes the validate slot/barrier and only THEN writes to the worker's
   * stdin, and its no-child fallback queues the request before scheduling a
   * restart. A synchronous write or encode failure therefore used to leave a
   * live entry whose armed deadline wrote a SECOND terminal reply for an id the
   * client had already been answered on, while every request behind its barrier
   * waited for that deadline.
   *
   * Only instances absent from `preexisting` are removed, so a request that was
   * already live at the same id keeps its own exactly-one-response guarantee.
   *
   * Returns whether anything was rolled back.
   */
  private rollbackFailedAdmission(key: string, preexisting: Set<PendingRequest>): boolean {
    let rolledBack = this.dropQueuedInstances(key, preexisting);
    const pending = this.pendingRequests.get(key);
    if (pending && !preexisting.has(pending) && this.releaseForwardedRequest(key, pending)) {
      rolledBack = true;
    }
    return rolledBack;
  }

  /**
   * Removes every QUEUED instance at `key` that is absent from `preexisting`.
   *
   * Split out of rollbackFailedAdmission so the admission catch's finality
   * check can repeat the removal without re-entering the method that may just
   * have thrown. Returns whether anything was removed; calling it twice is
   * harmless, because the second call finds nothing.
   */
  private dropQueuedInstances(key: string, preexisting: Set<PendingRequest>): boolean {
    let removed = false;
    for (let index = this.queuedRequests.length - 1; index >= 0; index -= 1) {
      const entry = this.queuedRequests[index];
      if (requestKey(entry.pending.id) !== key || preexisting.has(entry.pending)) continue;
      this.queuedRequests.splice(index, 1);
      if (index < this.initializePredecessorCount) this.initializePredecessorCount -= 1;
      if (entry.pending.deadlineTimer) this.timerClearer(entry.pending.deadlineTimer);
      entry.pending.deadlineTimer = undefined;
      // A queued entry never owns runningValidateKey; the barrier it may have
      // taken at admission is released exactly as a cancellation releases it.
      // No finality tombstone: a never-forwarded id has no worker answer to
      // discard (the same entitlement writeSyntheticReply applies).
      if (this.validateBarrierKey === key && this.runningValidateKey !== key) {
        this.validateBarrierKey = undefined;
      }
      removed = true;
    }
    return removed;
  }

  /**
   * Whether any request instance live at `key` is absent from `preexisting` —
   * that is, whether the admission being rolled back still owns its id.
   */
  private hasInstanceOutside(key: string, preexisting: Set<PendingRequest>): boolean {
    for (const instance of this.liveInstancesAt(key)) {
      if (!preexisting.has(instance)) return true;
    }
    return false;
  }

  private routeClientMessage(message: JSONRPCMessage): void {
    debugSupervisor("client_message", {
      hasMethod: "method" in message,
      method: "method" in message ? message.method : undefined,
      id: "id" in message ? message.id : undefined,
      childReady: this.childReady
    });
    if (isNotification(message)) {
      this.handleClientNotification(message);
      return;
    }

    if (!isRequest(message)) {
      return;
    }

    if (message.method === "initialize") {
      // initialize is the legacy era signal regardless of any _meta envelope
      // it carries: the envelope is ignored for era classification here.
      if (this.era === "modern") {
        // One-way era lock: a rejected initialize is NEVER captured into the
        // replay cache.
        this.writeToClient(
          buildEraConflictRejection(message.id as RequestId, "modern"),
          this.modeForMessage(message)
        );
        return;
      }
      if (!isCompleteInitializeRequest(message)) {
        // The legacy lock is ONE-WAY and lasts the process lifetime, so it may
        // only be committed on a frame that is actually a valid era opening.
        // Generic JSON-RPC parsing is not that check: `params: {}` reaches
        // here as a well-formed request and used to burn the lock, after which
        // the worker rejected the handshake, the supervisor replaced that with
        // a -32603 telling the client to RETRY, and the retry — or any modern
        // request — could never succeed in this process again. Rejecting here
        // leaves the era UNSELECTED, which makes that advice true.
        this.eventWriter("warn", "supervisor.invalid_initialize_rejected", {
          id: message.id
        });
        this.writeToClient(
          buildInvalidInitializeRejection(message.id as RequestId),
          this.modeForMessage(message)
        );
        return;
      }
      const eraBeforeInitialize = this.era;
      this.era = "legacy";
      // The SDK's opening classifier treats an initialize that carries a
      // valid modern era claim as MODERN, diverging from this admission rule
      // ("initialize is the legacy era signal; the envelope is ignored") and
      // failing the handshake on the worker. Strip the era-claim keys before
      // the frame is cached, queued, or forwarded (in place: the framing-mode
      // registry is keyed by this exact frame object).
      stripModernEraClaimInPlace(message.params);
      if (!this.child && this.liveCapOccupancy() >= 2) {
        // Capture-ordering fix: the cap-blocked rejection happens BEFORE
        // capture, so a rejected initialize can never enter (or corrupt) the
        // replay cache. clearInitialInitializationState() still discards any
        // NOT-yet-completed earlier handshake, exactly as before.
        this.clearInitialInitializationState();
        this.writeSyntheticReply(
          { id: message.id as RequestId, era: this.era, mode: this.modeForMessage(message) },
          buildLegacyJsonRpcError(message.id as RequestId)
        );
        return;
      }
      this.initializeRequest = message;
      this.clientInitialized = false;
      if (this.childReady) {
        this.initializePredecessorCount = 0;
        this.forwardRequest(message, this.createPendingRequest(message));
      } else {
        // Only an INITIAL initialize owns a releasable prefix: while the era
        // was unselected the sole request that can have queued is an
        // era-neutral discover. Once legacy is locked ordinary requests queue
        // too, and letting them overtake a RE-sent initialize would hand them
        // to an un-handshaken replacement worker.
        this.initializePredecessorCount =
          eraBeforeInitialize === "unselected" ? this.queuedRequests.length : 0;
        const existing = this.queuedNotifications.findIndex(
          (entry) => isRequest(entry) && entry.method === "initialize"
        );
        if (existing >= 0) this.queuedNotifications.splice(existing, 1);
        this.queuedNotifications.push(message);
      }
      return;
    }

    const eraSignal = this.admitEraRequest(message);
    if (!eraSignal) {
      return;
    }

    if (this.era !== "legacy" && MODERN_UNSUPPORTED_METHODS.has(message.method)) {
      // Admission-time method rejection, AFTER the envelope check and the era
      // lock admitEraRequest already applied, so the documented ordering holds:
      // a claim-less listen in a non-legacy state fails -32602 first, a
      // modern-signal listen still locks modern, and only then is the method
      // itself rejected. Rejected pre-queue: no pendingRequests entry is
      // created, so an unanswerable request can never occupy a dispatch
      // barrier or a queue slot.
      this.eventWriter("info", "supervisor.unsupported_method_rejected", {
        id: message.id,
        method: message.method,
        era: this.era
      });
      this.writeToClient(
        buildMethodNotFoundRejection(message.id as RequestId),
        this.modeForMessage(message)
      );
      return;
    }

    const pending = this.createPendingRequest(message);
    if (!this.child && this.liveCapOccupancy() >= 2) {
      const reply = buildWorkerRestartReply(
        pending,
        { code: null, signal: null },
        this.monotonicNow(),
        [],
        { structuredRestartDisabled: STRUCTURED_RESTART_DISABLED }
      );
      this.writeSyntheticReply(pending, reply);
      return;
    }
    const dispatchImmediately = this.canDispatchImmediately(pending);
    const overflow = dispatchImmediately ? undefined : this.queueLimitReply(message, pending);
    if (overflow) {
      this.writeSyntheticReply(pending, overflow);
      this.drainQueue();
      return;
    }

    if (
      this.era === "legacy" &&
      message.method === "tools/call" &&
      isToolArgumentsRecord(message.params) &&
      Object.prototype.hasOwnProperty.call(message.params, "arguments")
    ) {
      const argumentsValue = message.params.arguments;
      if (argumentsValue !== undefined && !isToolArgumentsRecord(argumentsValue)) {
        this.writeSyntheticReply(
          pending,
          buildLegacyMalformedToolArgumentsReply(pending.id, argumentsValue)
        );
        return;
      }
    }

    if (
      this.era === "legacy" &&
      message.method === "tools/call" &&
      typeof pending.toolName === "string" &&
      registeredToolCount() > 0 &&
      getToolSchema(pending.toolName) === undefined
    ) {
      // LEGACY-era registry miss (typo or flag-disabled tool): answer the
      // frozen premigration isError envelope. The registry is authoritative
      // in production (src/cli.ts imports ./index.js before the supervisor
      // starts, under the same env flags the worker inherits); the
      // populated-registry gate keeps white-box suites that construct the
      // supervisor without the app import on today's forwarding behavior.
      // Semantics: DEGRADED states answer first — the cap-blocked restart
      // and queue-overflow branches above take precedence exactly as before
      // the intercept existed — while in the normal state the miss is
      // answered immediately, pre-queue: it never enters pendingRequests or
      // queuedRequests, so writeSyntheticReply's forwarded-only entitlement
      // records no finality tombstone, and — unlike v1, which forwarded the
      // call — it consumes no queue slot and skips the worker round-trip
      // (identical per-request reply bytes, different queue occupancy and
      // latency). Modern-era misses pass through to the worker's raw -32602
      // (sanctioned modern contract); the unselected state never reaches
      // here (rule-5 rejection in admitEraRequest).
      this.eventWriter("info", "supervisor.unknown_tool_intercepted", {
        id: pending.id,
        toolName: pending.toolName
      });
      this.writeSyntheticReply(pending, buildUnknownToolNotFoundReply(pending.id, pending.toolName));
      return;
    }

    if (pending.longRunning) {
      pending.timeoutPhase = "queue";
      const elapsedAtAdmission = Math.max(0, this.monotonicNow() - pending.startedAt);
      pending.deadlineTimer = this.timerScheduler(
        // The captured instance — not just its id — is what this deadline
        // owns: a client may legally reuse a live id, and the timer must never
        // settle whichever OTHER request happens to share the key.
        () => this.handleValidateProjectDeadline(requestKey(pending.id), pending),
        Math.max(0, this.validateProjectTimeoutMs - elapsedAtAdmission)
      );
      pending.deadlineTimer.unref();
      if (!this.validateBarrierKey) {
        this.validateBarrierKey = requestKey(pending.id);
      }
    }

    if (dispatchImmediately) {
      this.forwardRequest(message, pending);
      return;
    }
    this.queuedRequests.push({ message, pending });
  }

  /**
   * Era-aware notification dispatch. notifications/cancelled stays
   * supervisor-side in ALL eras/states; notifications/initialized is captured
   * and forwarded only within a legacy flow; every other notification is
   * gated by the era rules before reaching the original forwarding path.
   * Dropped variants emit NO response and never affect subsequent traffic.
   */
  private handleClientNotification(message: JSONRPCNotification): void {
    if (message.method === "notifications/cancelled") {
      this.handleCancellation(message);
      return;
    }

    if (message.method === "notifications/initialized") {
      if (this.era !== "legacy") {
        // A stray initialized outside a legacy flow is dropped and NEVER
        // captured: forwarding (or later replaying) it would pin a worker
        // connection legacy.
        this.eventWriter("warn", "supervisor.notification_dropped", {
          method: message.method,
          reason: this.era === "modern" ? "era-conflict" : "era-unselected"
        });
        return;
      }
      if (this.initializeRequest === undefined) {
        // Legacy era but NO handshake in progress (e.g. after a cap-rejected
        // initialize): capturing here could later replay the stray frame
        // around an uninitialized worker. Drop, never capture.
        this.eventWriter("warn", "supervisor.notification_dropped", {
          method: message.method,
          reason: "no-active-handshake"
        });
        return;
      }
      this.initializedNotification = message;
    } else if (this.era === "unselected") {
      if (this.childReady) {
        // Consumed at the supervisor: forwarding any notification before an
        // era is selected would pin the worker connection legacy. The
        // worker-unavailable branch below keeps its original drop reasons.
        this.eventWriter("warn", "supervisor.notification_dropped", {
          method: message.method,
          reason: "era-unselected"
        });
        return;
      }
    } else {
      const signal = classifyEraSignal(message.params);
      if (this.era === "legacy" && signal.classification === "modern-signal") {
        // Only shallow-VALID modern signals conflict with the legacy lock;
        // claim-less and claim-shaped-invalid notifications forward as today
        // (the legacy era stays maximally permissive).
        this.eventWriter("warn", "supervisor.notification_dropped", {
          method: message.method,
          reason: "era-conflict"
        });
        return;
      }
      if (this.era === "modern" && signal.classification !== "modern-signal") {
        this.eventWriter("warn", "supervisor.notification_dropped", {
          method: message.method,
          reason: "missing-meta"
        });
        return;
      }
    }

    if (!this.childReady) {
      if (!shouldRetainUnavailableNotification(message.method)) {
        this.eventWriter("warn", "supervisor.notification_dropped", {
          method: message.method,
          reason: this.liveCapOccupancy() >= 2 ? "live-cap-blocked" : "worker-unavailable"
        });
      }
      return;
    }
    if (this.child && !this.child.stdin.destroyed) {
      this.writeToWorker(this.child, message);
    }
  }

  /**
   * Era rules for non-initialize requests, applied at admission in stdin
   * order. Returns undefined when the request was terminally rejected here (a
   * supervisor-produced response was written; nothing may be forwarded or
   * queued). On admission it returns the admission-time era signal, which the
   * caller treats as the admission decision; the caller then proceeds
   * through the original era-less admission path unchanged.
   */
  private admitEraRequest(message: JSONRPCRequest): EraSignal | undefined {
    const signal = classifyEraSignal(message.params);
    const mode = this.modeForMessage(message);
    const id = message.id as RequestId;

    if (message.method === "server/discover") {
      // server/discover is ERA-NEUTRAL: it forwards under the legacy lock
      // (the legacy-pinned worker answers -32601) and a modern-signal
      // discover forwards WITHOUT locking; only signal-less discovers in
      // non-legacy states are rejected.
      if (this.era === "legacy") {
        return signal;
      }
      if (signal.classification === "modern-signal") {
        if (this.rejectUnsupportedProtocolVersion(message, signal, mode)) {
          return undefined;
        }
        return signal;
      }
      this.writeToClient(
        buildMissingMetaRejection(id, signal, this.era === "modern" ? "modern" : "unselected"),
        mode
      );
      return undefined;
    }

    if (signal.classification === "modern-signal") {
      if (this.era === "legacy") {
        this.writeToClient(buildEraConflictRejection(id, "legacy"), mode);
        return undefined;
      }
      if (this.era === "unselected") {
        this.lockModernEra();
      }
      if (this.rejectUnsupportedProtocolVersion(message, signal, mode)) {
        return undefined;
      }
      return signal;
    }

    if (this.era === "legacy") {
      // Legacy-locked behavior is otherwise UNCHANGED: claim-less AND
      // claim-shaped-invalid traffic forwards exactly as before the era gate.
      return signal;
    }
    this.writeToClient(
      buildMissingMetaRejection(id, signal, this.era === "modern" ? "modern" : "unselected"),
      mode
    );
    return undefined;
  }

  /**
   * Deep validation of a shallow-valid modern claim's protocolVersion VALUE,
   * applied to EVERY modern request at admission. Returns whether the request
   * was terminally answered here.
   *
   * The version check used to be delegated entirely to the worker, and the SDK
   * only performs it while the connection is still OPENING: once an instance
   * is pinned, `processMessage` delivers straight to it without re-reading the
   * envelope. So the contract ("any unsupported version string answers -32022
   * with data.supported/data.requested") held for exactly one request per
   * process — and whether it held at all depended on which method the client
   * happened to send first, since the era-neutral `server/discover` does not
   * pin. Every later request with `"1999-12-31"` was SERVED, tool handlers
   * included.
   *
   * Ordering is deliberate and matches the SDK's own listen path: the envelope
   * shape is checked first (era gating above), the era lock is committed
   * BEFORE this check — an unsupported version still locks modern, exactly as
   * documented — and only then is the value judged, ahead of any method-level
   * rejection. The reply is built from the SDK's own
   * UnsupportedProtocolVersionError, so it stays byte-identical to the answer
   * the worker gives on the still-opening path.
   */
  private rejectUnsupportedProtocolVersion(
    message: JSONRPCRequest,
    signal: EraSignal,
    mode: ConcreteFramingMode | undefined
  ): boolean {
    if (signal.classification !== "modern-signal") {
      return false;
    }
    const meta = (message.params as { _meta: Record<string, unknown> })._meta;
    const requested = meta[PROTOCOL_VERSION_META_KEY] as string;
    if (requested === MODERN_PROTOCOL_VERSION) {
      return false;
    }
    this.eventWriter("warn", "supervisor.unsupported_protocol_version", {
      id: message.id,
      method: message.method,
      requested
    });
    this.writeToClient(
      buildUnsupportedProtocolVersionRejection(message.id as RequestId, requested),
      mode
    );
    return true;
  }

  /**
   * One-way modern lock. Purges the cached legacy lifecycle state so no
   * initialize/notifications/initialized can ever reach a worker in a
   * modern-locked process — across ALL later worker generations.
   */
  private lockModernEra(): void {
    this.era = "modern";
    this.initializeRequest = undefined;
    this.initializedNotification = undefined;
    this.initializePredecessorCount = 0;
    this.clientInitialized = false;
    this.replayingInitialization = false;
    this.initializeSentToWorker = false;
  }

  /**
   * this.era already reflects any lock admitEraRequest applied, so it IS the
   * era at admission on every path (an initialize snapshot is always era
   * "legacy", even when the initialize carries a _meta envelope).
   */
  private createPendingRequest(message: JSONRPCRequest): PendingRequest {
    const params = message.method === "tools/call"
      ? (message.params ?? {}) as { name?: unknown; arguments?: unknown }
      : undefined;
    const toolName = typeof params?.name === "string" ? params.name : undefined;
    const pending: PendingRequest = {
      id: message.id as RequestId,
      method: message.method,
      startedAt: this.monotonicNow(),
      mode: this.modeForMessage(message),
      era: this.era,
      // The arguments as sent, not their redacted copy: redaction can drop keys.
      longRunning: params !== undefined && isServedLongRunningCall(toolName, params.arguments)
    };
    if (params !== undefined) {
      if (toolName !== undefined) pending.toolName = toolName;
      const redacted = redactToolArgs(params.arguments);
      pending.toolArgsRedacted = redacted.args;
      pending.toolArgsRedactedModified = redacted.modified;
    }
    return pending;
  }

  private canDispatchImmediately(pending: PendingRequest): boolean {
    if (!this.childReady || !this.child || this.child.stdin.destroyed) return false;
    if (pending.longRunning) {
      return (
        this.pendingRequests.size === 0 &&
        this.runningValidateKey === undefined &&
        this.staleChildren.size === 0 &&
        this.unresolvedTreeTokens.size === 0 &&
        this.queuedRequests.length === 0
      );
    }
    return this.validateBarrierKey === undefined;
  }

  private queueLimitReply(message: JSONRPCRequest, pending: PendingRequest): JSONRPCResponse | undefined {
    const queuedCount = this.queuedRequests.length;
    let byteLimit: QueueByteLimit | undefined;
    if (queuedCount < MAX_SUPERVISOR_QUEUE) {
      // Sum the live FIFO on admission so cancellation, dispatch, and replay
      // release bytes without maintaining a second accounting state.
      const queuedBytes = this.queuedRequests.reduce((total, entry) =>
        total + (this.inboundFrames.get(entry.message)?.bodyBytes ?? 0), 0);
      const incomingBytes = this.inboundFrames.get(message)?.bodyBytes ?? 0;
      const maxQueuedBytes = 2 * this.clientMaxFrameBytes;
      if (queuedBytes + incomingBytes <= maxQueuedBytes) return undefined;
      byteLimit = { queuedCount, queuedBytes, incomingBytes, maxQueuedBytes };
    }
    return buildSupervisorQueueLimitReply(
      pending.id, pending.method ?? message.method, pending.toolName, pending.toolArgsRedacted, byteLimit
    );
  }

  private forwardRequest(message: JSONRPCRequest, pending: PendingRequest): void {
    const child = this.child;
    if (!child || child.stdin.destroyed) {
      const overflow = this.queueLimitReply(message, pending);
      if (!overflow) {
        this.queuedRequests.push({ message, pending });
      } else {
        if (pending.deadlineTimer) this.timerClearer(pending.deadlineTimer);
        // Unlike the admission-time queue-limit site, this one runs AFTER
        // admission may have raised the validate barrier for this very
        // request, and the terminal reply below is the last event the id will
        // ever produce — so the barrier has to come down here or nothing
        // behind it would ever dispatch again. Same guard as every other
        // release: the barrier may be held by a DIFFERENT, RUNNING request
        // that reuses this id, and releasing that one would admit concurrent
        // work alongside a live validate-project.
        const abandonedKey = requestKey(pending.id);
        if (this.validateBarrierKey === abandonedKey && this.runningValidateKey !== abandonedKey) {
          this.validateBarrierKey = undefined;
        }
        this.writeSyntheticReply(pending, overflow);
      }
      this.scheduleRestart();
      return;
    }

    // The id goes live on a worker: a finality tombstone from an EARLIER
    // request instance that reused this id no longer applies (a client may
    // legally retry with the same id after a synthetic terminal reply).
    this.syntheticTombstones.delete(requestKey(pending.id));
    this.pendingRequests.set(requestKey(pending.id), pending);
    if (pending.longRunning) {
      pending.timeoutPhase = "running";
      this.runningValidateKey = requestKey(pending.id);
      this.validateBarrierKey = requestKey(pending.id);
    }
    if (message.method === "initialize") this.initializeSentToWorker = true;

    debugSupervisor("forward_to_worker", {
      method: "method" in message ? message.method : undefined,
      id: "id" in message ? message.id : undefined
    });
    this.writeToWorker(child, message);
  }

  private writeToWorker(child: ChildProcessWithoutNullStreams, message: JSONRPCMessage): void {
    child.stdin.write(encodeJsonRpcMessage(message, "content-length"));
  }

  private handleCancellation(message: JSONRPCNotification): void {
    const params = (message.params ?? {}) as { requestId?: unknown };
    const targetId = params.requestId;
    if (typeof targetId !== "string" && typeof targetId !== "number") {
      return;
    }
    const key = requestKey(targetId);
    const queuedIndex = this.queuedRequests.findIndex(
      (entry) => requestKey(entry.pending.id) === key
    );
    if (queuedIndex >= 0) {
      if (queuedIndex < this.initializePredecessorCount) {
        this.initializePredecessorCount -= 1;
      }
      const [{ pending }] = this.queuedRequests.splice(queuedIndex, 1);
      if (pending.deadlineTimer) this.timerClearer(pending.deadlineTimer);
      // A queued entry never owns runningValidateKey. The barrier may be held
      // by a DIFFERENT, RUNNING request that reuses this id; releasing it here
      // would admit concurrent work alongside a live validate-project.
      if (this.validateBarrierKey === key && this.runningValidateKey !== key) {
        this.validateBarrierKey = undefined;
      }
      this.drainQueue();
      return;
    }

    const pending = this.pendingRequests.get(key);
    const released = pending !== undefined && this.releaseCancelledRequest(key, pending);
    if (this.shouldForwardCancellation(message, pending !== undefined)) {
      const child = this.child;
      if (child && !child.stdin.destroyed) {
        this.writeToWorker(child, message);
      }
    }
    if (released) {
      // The released entry may have been the last occupant of a dispatch
      // barrier, so queued work can move immediately.
      this.drainQueue();
    }
  }

  /**
   * Terminal release of a FORWARDED request the client cancelled.
   *
   * MCP cancellation semantics forbid a response for a cancelled id, so the
   * supervisor stops waiting on the worker the moment the cancellation is
   * admitted — and a worker is under no obligation to ever answer a cancelled
   * request. Keeping the entry in `pendingRequests` as a suppression marker
   * (the pre-repair behavior) therefore stranded EVERY dispatch barrier the
   * map gates — canDispatchImmediately's empty-map requirement, drainQueue's
   * validate release — for the life of the process whenever the worker never
   * answered, and let a client grow the map without bound by pairing fresh
   * ids with cancellations.
   *
   * Suppression is instead recorded as an ordinary response-finality
   * tombstone, which already carries exactly the needed semantics: a late
   * worker answer for the id is discarded with a logged event, and
   * re-forwarding the id (a legal retry) clears it. The result is one
   * mechanism for "this request instance is over" rather than two.
   *
   * Returns whether an entry was actually released.
   */
  private releaseCancelledRequest(key: string, pending: PendingRequest): boolean {
    if (!this.releaseForwardedRequest(key, pending)) {
      return false;
    }
    this.eventWriter("info", "supervisor.request_cancelled", {
      id: pending.id,
      method: pending.method,
      toolName: pending.toolName
    });
    return true;
  }

  /**
   * Terminal teardown of a forwarded pending entry, shared by cancellation and
   * by admission rollback: clear the deadline, drop the entry, release the
   * validate slot and barrier it owned, and record the finality tombstone that
   * discards a late worker answer for the id. Emits no event — WHY the entry is
   * going away belongs to the caller.
   *
   * Carve-out: an in-flight `initialize` is NOT released. Its pending entry is
   * owned by the legacy handshake lifecycle (replay correlation,
   * isInitializationResponse, the preserved-key rule in
   * failPendingRequestsOnWorkerExit), which has its own recovery paths
   * (startup watchdog, worker exit, clearInitialInitializationState) and never
   * consulted the cancellation marker anyway — so handshake behavior is
   * unchanged, byte for byte.
   *
   * Returns whether an entry was actually released.
   */
  private releaseForwardedRequest(key: string, pending: PendingRequest): boolean {
    if (pending.method === "initialize") {
      return false;
    }
    if (pending.deadlineTimer) this.timerClearer(pending.deadlineTimer);
    pending.deadlineTimer = undefined;
    this.pendingRequests.delete(key);
    if (this.runningValidateKey === key) this.runningValidateKey = undefined;
    if (this.validateBarrierKey === key) this.validateBarrierKey = undefined;
    this.recordFinalityTombstone(key, pending.mode);
    return true;
  }

  /**
   * Era gating for a cancellation notification. Extracted from
   * handleCancellation so supervisor-side bookkeeping (releasing the cancelled
   * request) stays independent of whether the frame may reach the worker — a
   * DROPPED cancellation still cancels, exactly as documented.
   */
  private shouldForwardCancellation(
    message: JSONRPCNotification,
    hasPendingTarget: boolean
  ): boolean {
    const cancellationSignal = classifyEraSignal(message.params).classification;
    if (this.era === "unselected") {
      if (!hasPendingTarget || cancellationSignal === "claim-shaped-invalid") {
        // Unknown cancellations could be the worker connection's first frame;
        // claim-shaped-invalid notifications are not protocol-valid. Drop both.
        // A known active claim-less target is different: that pending request
        // proves this current worker already received a modern discover.
        return false;
      }
    }
    if (this.era === "modern") {
      const activeClaimlessCancellation = cancellationSignal === "claim-less" && hasPendingTarget;
      if (cancellationSignal !== "modern-signal" && !activeClaimlessCancellation) {
        // A claim-less cancellation is safe only while its target is pending:
        // that proves this current worker already received a modern request.
        // Unknown claim-less and claim-shaped-invalid cancellations remain
        // dropped so they can never legacy-pin a fresh worker generation.
        this.eventWriter("warn", "supervisor.notification_dropped", {
          method: message.method,
          reason: "missing-meta"
        });
        return false;
      }
    }
    return true;
  }

  /**
   * Fires one armed validate-project deadline.
   *
   * `captured` is the exact `PendingRequest` the timer was armed for. It is
   * required for correctness whenever a client reuses a live id: keyed only by
   * id, a RUNNING validate-project's deadline matched an id-colliding QUEUED
   * duplicate first, terminalized that innocent duplicate with a queue-phase
   * timeout, and left the running request with no deadline and the validate
   * barrier permanently raised — so everything behind the barrier waited
   * forever whenever the worker never answered. The parameter stays optional
   * for the key-only white-box call sites, where no collision exists.
   */
  private handleValidateProjectDeadline(key: string, captured?: PendingRequest): void {
    const queuedIndex = this.queuedRequests.findIndex((entry) =>
      captured === undefined
        ? requestKey(entry.pending.id) === key
        : entry.pending === captured
    );
    if (queuedIndex >= 0) {
      const [{ pending }] = this.queuedRequests.splice(queuedIndex, 1);
      if (pending.deadlineTimer) this.timerClearer(pending.deadlineTimer);
      pending.deadlineTimer = undefined;
      // The barrier may be held by a DIFFERENT, running request that reuses
      // this id; releasing it here would strand that request's answer.
      if (this.validateBarrierKey === key && this.runningValidateKey !== key) {
        this.validateBarrierKey = undefined;
      }
      // A cancelled queued entry was spliced out of queuedRequests (and its
      // timer cleared) at cancellation, so anything still here is live.
      this.writeSyntheticReply(pending, buildValidateProjectTimeoutReply({
        request: pending,
        phase: "queue",
        deadlineMs: this.validateProjectTimeoutMs,
        now: this.monotonicNow(),
        workerRestartInitiated: false
      }));
      this.drainQueue();
      return;
    }

    const pending = this.pendingRequests.get(key);
    if (!pending || !pending.longRunning) return;
    // The live entry at this key may be a LATER request that reused the id
    // after this timer's request was already settled; only the captured
    // instance may be timed out here.
    if (captured !== undefined && pending !== captured) return;
    pending.deadlineTimer = undefined;
    this.runningValidateKey = undefined;
    this.validateBarrierKey = undefined;
    // The entry stays in pendingRequests until writeSyntheticReply settles it:
    // the FORWARDED pending is what entitles the id to a finality tombstone.
    // A cancelled request never reaches here: releaseCancelledRequest already
    // settled it and cleared this timer.
    this.writeSyntheticReply(pending, buildValidateProjectTimeoutReply({
      request: pending,
      phase: "running",
      deadlineMs: this.validateProjectTimeoutMs,
      now: this.monotonicNow(),
      workerRestartInitiated: true
    }));
    this.recoverTimedOutWorker();
  }

  private drainQueue(): void {
    if (!this.childReady || !this.child || this.child.stdin.destroyed) return;

    while (this.queuedRequests.length > 0) {
      if (this.runningValidateKey) return;
      const next = this.queuedRequests[0];
      const nextKey = requestKey(next.pending.id);
      if (next.pending.longRunning) {
        this.validateBarrierKey = nextKey;
        if (
          this.pendingRequests.size > 0 ||
          this.staleChildren.size > 0 ||
          this.unresolvedTreeTokens.size > 0
        ) {
          return;
        }
        this.queuedRequests.shift();
        // Return only when the dispatch actually happened: a validate-project
        // runs alone, but one that never reached the worker was settled
        // instead and released the barrier with it, so the queue behind it is
        // free to move in the same pass.
        if (this.dispatchQueuedRequest(next)) return;
        continue;
      }
      if (this.validateBarrierKey && this.validateBarrierKey !== nextKey) {
        const barrierIndex = this.queuedRequests.findIndex(
          (entry) => requestKey(entry.pending.id) === this.validateBarrierKey
        );
        if (barrierIndex === 0) return;
      }
      this.queuedRequests.shift();
      this.dispatchQueuedRequest(next);
    }
  }

  /**
   * Forwards one queued entry, containing a fault in the forward itself.
   *
   * `forwardRequest` installs the pending entry and takes the validate
   * slot/barrier BEFORE it writes to the worker's stdin, so a throw from the
   * encode or the write leaves the request holding an id it never reached the
   * worker on. Unguarded, that request is unreachable: it has been shifted out
   * of the queue, so no later drain can dispatch it, and no worker will answer
   * an id it never saw — and only validate-project arms a deadline, so nothing
   * else settles it either. The one containing guard above this
   * (`runRecoveryStep` around the recovery drain) contains the exception
   * without recovering the request, and stops the drain on top of that,
   * leaving everything behind it parked as well.
   *
   * Both are repaired here: the entry is released — which records the finality
   * tombstone, so a worker that did somehow see the bytes cannot answer over
   * the reply below — terminally answered, and the drain carries on to the
   * next entry. Containment is per-entry because the fault this catches is
   * per-message: an encode failure on one payload, or a stdin `write` that
   * throws. A stdin that is merely destroyed never reaches this catch at all —
   * `forwardRequest` tests for that first and takes its own no-child fallback,
   * which does not throw.
   *
   * The `initialize` carve-out in `releaseForwardedRequest` is honoured: if it
   * declines, nothing is answered here and the handshake lifecycle keeps the
   * entry. Admission parks `initialize` in `queuedNotifications` rather than in
   * `queuedRequests`, so the ordinary path never puts one in front of this
   * drain; `forwardRequest`'s own no-child fallback is the one way an
   * initialize can end up queued, and the carve-out is what covers it.
   *
   * Returns whether the entry reached the worker.
   */
  private dispatchQueuedRequest(entry: QueuedRequest): boolean {
    try {
      this.forwardRequest(entry.message, entry.pending);
      return true;
    } catch (error) {
      const detail = describeThrown(error);
      this.runRecoveryStep("queue.dispatch", () => {
        this.eventWriter("error", "supervisor.queued_dispatch_failed", {
          id: entry.pending.id,
          method: entry.pending.method,
          toolName: entry.pending.toolName,
          message: detail
        });
      });
      const key = requestKey(entry.pending.id);
      let released = false;
      let attemptedRelease = false;
      this.runRecoveryStep("queue.dispatch_settle", () => {
        // Only THIS instance may be settled here. A fault before forwardRequest
        // installed anything leaves the request re-queued by its own no-child
        // fallback (a later drain owns it) or already answered by the
        // queue-limit rejection; either way the id may meanwhile belong to a
        // different live request, which keeps its own guarantee.
        if (this.pendingRequests.get(key) !== entry.pending) return;
        attemptedRelease = true;
        released = this.releaseForwardedRequest(key, entry.pending);
      });
      if (attemptedRelease && !released) {
        // releaseForwardedRequest deletes the entry and records its tombstone
        // BEFORE it returns, so a throw part-way through (recordFinalityTombstone's
        // only throw site today is the debug-log call during tombstone
        // eviction) can still have taken the id away from its entry. `released`
        // cannot tell "declined" apart from "threw after mutating", so the id
        // is read back rather than assumed — mirrors
        // answerFaultedWorkerResponse's worker_message.release_verify.
        //
        // Gated on `attemptedRelease`, not merely `!released`: the identity
        // check above (`pendingRequests.get(key) !== entry.pending`) returns
        // early, WITHOUT calling releaseForwardedRequest, whenever this entry
        // was never installed into pendingRequests to begin with — which is
        // exactly what happens when forwardRequest's no-child fallback re-queues
        // this same entry (queue not full) or already answered it itself (queue
        // full) before throwing later in that same fallback (e.g. from
        // scheduleRestart). In either of those cases the id is either still
        // waiting for a real dispatch that will answer it for real later, or
        // already answered — and this verify step cannot distinguish "never
        // installed" from "installed, then removed by a throwing release" using
        // `pendingRequests.has(key)` alone. Running it anyway would record a
        // spurious tombstone and send a synthetic reply for a request that gets
        // (or already got) a real one, i.e. two replies for the same id.
        this.runRecoveryStep("queue.dispatch_settle_verify", () => {
          if (entry.pending.method === "initialize" || this.pendingRequests.has(key)) return;
          this.recordFinalityTombstone(key, entry.pending.mode);
          released = true;
        });
      }
      if (released) {
        this.runRecoveryStep("queue.dispatch_reply", () => {
          this.writeSyntheticReply(entry.pending, {
            jsonrpc: "2.0",
            id: entry.pending.id,
            error: {
              code: -32603,
              message: `MCP supervisor failed to dispatch the queued request: ${detail}`
            }
          } as JSONRPCResponse);
        });
      }
      return false;
    }
  }

  private spawnWorker(): void {
    if (this.shuttingDown || this.child || this.liveCapOccupancy() >= 2) {
      this.retryPaused = this.liveCapOccupancy() >= 2;
      return;
    }
    this.currentRetryReservation = undefined;
    this.retryPaused = false;
    const token = ++this.attemptToken;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.workerSpawner();
    } catch (error) {
      log("error", "supervisor.worker_spawn_throw", {
        message: describeThrown(error)
      });
      this.handleStartupFailure(token, { code: null, signal: null });
      return;
    }

    this.child = child;
    this.liveChildren.add(child);
    if (this.spawnsProcessGroupLeaders) this.processGroupLeaders.add(child);
    this.workerReaders.set(child, new JsonRpcFrameReader());
    const generation = ++this.workerGeneration;
    // "close" fires only once the process has ended AND its stdio streams are
    // closed — the tombstone retention bound (see syntheticTombstones).
    child.once("close", () => this.purgeTombstonesThroughGeneration(generation));
    this.childReady = false;
    this.childReadyAt = undefined;
    this.initializeSentToWorker = false;
    this.workerStderrBuffer = "";
    this.workerStderrDroppingLine = false;
    this.clearStartupWatchdog();
    this.startupWatchdog = this.timerScheduler(() => {
      if (token !== this.attemptToken || child !== this.child || this.childReady) return;
      log("warn", "supervisor.worker_startup_timeout", {
        pid: child.pid,
        timeoutMs: this.workerStartupWatchdogMs
      });
      this.invalidateCurrentChild(child);
      this.beginTreeTermination(child);
      this.handleStartupFailure(token, { code: null, signal: "SIGKILL" });
    }, this.workerStartupWatchdogMs);

    child.stdout.on("data", (chunk: Buffer) => this.handleWorkerData(child, chunk));
    child.stderr.on("data", (chunk: Buffer | string) => this.handleWorkerStderr(child, chunk));
    child.stdin.on("error", (error) => this.handleWorkerStdinError(child, error));
    child.once("error", (error) => this.handleWorkerProcessError(child, error));
    child.once("exit", (code, signal) => this.handleWorkerExit(child, code, signal));
    child.once("close", (code, signal) => this.handleWorkerExit(child, code, signal));

    log("info", "supervisor.worker_spawn", { pid: child.pid });
  }

  private handleWorkerData(child: ChildProcessWithoutNullStreams, chunk: Buffer): void {
    if (child !== this.child) return;
    const reader = this.workerReaders.get(child);
    if (!reader) return;
    reader.processChunk(chunk, {
      onFrame: ({ message }) => {
        try {
          this.handleWorkerMessage(child, message);
        } catch (error) {
          // Mirror of the client side's admission safety net (see
          // handleClientMessage): an unguarded throw here escapes into the
          // reader, which reports it as a parse error and drops the frame.
          this.recoverFaultedWorkerMessage(message, error);
        }
      },
      onError: (error) => {
        if (isJsonRpcFramingFatalError(error)) {
          // The worker's own output stream desynchronized: its reader is dead,
          // so this generation can never be read again. Recover the way any
          // other unusable worker is recovered — terminate it and restart.
          this.eventWriter("error", "supervisor.worker_framing_fatal", {
            pid: child.pid,
            message: error.message
          });
          this.handleWorkerProcessError(child, error);
          return;
        }
        log("warn", "supervisor.worker_parse_error", { message: error.message });
      }
    });
  }

  /**
   * Rescues the request a faulted worker frame was answering.
   *
   * `handleWorkerMessage` runs inside the worker reader's `onFrame`, where a
   * throw becomes a parse error and the frame is simply dropped. For a
   * RESPONSE frame that left the pending entry live with no reply and nothing
   * left to settle it — deadlines are armed for validate-project only, so any
   * other tool had no rescue at all and the client waited on that id for the
   * life of the session. The id is released and answered here instead.
   *
   * The queue drain is the OTHER half, and it is why the answering half lives
   * in its own method: `handleWorkerMessage` deletes a response's pending
   * entry before the `writeToClient` that can throw, and its `drainQueue()` is
   * the last statement of all. So the commonest fault arrives here with the
   * entry already gone AND the queue undrained, and every early return in the
   * answering path is a case where the drain is the only rescue left.
   *
   * What this recovery is worth, stated exactly. It answers the id when this
   * supervisor is the one entitled to (see `answerFaultedWorkerResponse`), and
   * every id it answers is tombstoned, so the worker's own answer for that id
   * cannot become a second reply. It does NOT make one-response-per-id a
   * property of the whole file: an id whose entry could not be released is
   * deliberately left unanswered here rather than answered twice, the
   * `initialize` carve-out is settled by the handshake lifecycle instead, and
   * tombstone retention is capped at {@link MAX_SYNTHETIC_TOMBSTONES} — past
   * 1024 live tombstones in one worker generation the oldest is evicted, and a
   * very old worker's late answer for an evicted id would pass through.
   *
   * What this deliberately does NOT do: tear the session down or touch framing
   * state. One frame the supervisor could not handle is not evidence that the
   * worker's stream desynchronized (that is `supervisor.worker_framing_fatal`,
   * reported by the reader itself), and the reader's own state already
   * describes the stream correctly. The one exception is an in-flight
   * `initialize`, whose generation cannot finish its handshake once its answer
   * has been lost — see `answerFaultedWorkerResponse`.
   */
  private recoverFaultedWorkerMessage(message: JSONRPCMessage, error: unknown): void {
    // `describeThrown`, not an inline conversion: this line runs BEFORE every
    // guard below, so a thrown value whose `toString` or `.message` throws
    // would escape into the reader and drop the frame this method exists to
    // rescue.
    const detail = describeThrown(error);
    this.runRecoveryStep("worker_message.event", () => {
      this.eventWriter("error", "supervisor.worker_message_failed", {
        id: "id" in message ? (message as { id?: unknown }).id : undefined,
        method: "method" in message ? message.method : undefined,
        message: detail
      });
    });

    this.answerFaultedWorkerResponse(message, detail);

    // Unconditional, and outside every early return above. Running it when the
    // ordinary tail-drain would not have is bounded rather than free-handed:
    // drainQueue returns at once unless the current child is ready with a live
    // stdin, and dispatches nothing at all while a validate-project is running.
    //
    // The guard here contains a drain fault; it does not recover one. What
    // recovers the request a faulting dispatch stranded is
    // `dispatchQueuedRequest`, one level down — a request shifted out of the
    // queue and installed at its id has left every path that could re-reach
    // it, so containment alone would strand it exactly as badly as the throw
    // this method exists to answer for.
    this.runRecoveryStep("worker_message.drain", () => {
      this.drainQueue();
    });
  }

  /**
   * Terminally answers the client request a faulted worker RESPONSE frame was
   * carrying the answer for, if this supervisor is still the one entitled to
   * answer it. Returns without replying otherwise; the caller's drain runs
   * either way.
   */
  private answerFaultedWorkerResponse(message: JSONRPCMessage, detail: string): void {
    if (!isResponse(message)) return;
    const id = getTrackedRequestId(message);
    if (id === undefined) return;
    const key = requestKey(id);
    const pending = this.pendingRequests.get(key);
    if (!pending) {
      // No entry at the id — which is NOT proof the id was answered.
      // handleWorkerMessage deletes a response's pending entry BEFORE it writes
      // the reply, so a write that faults arrives here with the entry already
      // gone and the client still owed a response. That window is the only
      // thing `settlingWorkerResponse` records, and it is the only case in
      // which an id with no entry may be answered here; anything else is an id
      // this supervisor already settled, or one it never tracked.
      this.answerUndeliveredWorkerResponse(key, detail);
      return;
    }

    let released = false;
    this.runRecoveryStep("worker_message.release", () => {
      // releaseForwardedRequest declines an in-flight `initialize` by design:
      // that entry belongs to the handshake lifecycle.
      released = this.releaseForwardedRequest(key, pending);
    });
    if (!released) {
      // `released` is false for three different reasons: the `initialize`
      // carve-out declined, the release threw before it removed anything, or
      // the release threw AFTER removing the entry. Only the first two leave
      // the entry owning its id, and the flag cannot tell them apart — the
      // step is guarded, so any throw leaves it false, and
      // releaseForwardedRequest deletes the entry and records its tombstone
      // before it returns. An entry that no longer owns its id has nothing
      // left that could ever answer it, so the id is read back rather than
      // assumed.
      this.runRecoveryStep("worker_message.release_verify", () => {
        if (pending.method === "initialize" || this.pendingRequests.has(key)) return;
        // Re-recording is idempotent (see recordFinalityTombstone), and covers
        // a release that threw before it got this far.
        this.recordFinalityTombstone(key, pending.mode);
        released = true;
      });
    }
    if (!released) {
      // Still live and still owning its id. The `initialize` carve-out leaves
      // the entry to the handshake lifecycle — but that lifecycle's recovery
      // paths are not all armed here. The startup watchdog in particular is
      // cleared by adoptActiveChild, so a client whose `initialize` reached an
      // ALREADY-READY worker has no watchdog behind it, and a worker that stays
      // alive triggers neither the exit nor the replay path. What is certain in
      // every one of those lifecycles is that THIS generation can no longer
      // finish the handshake: the frame that was lost was its answer. So the
      // generation is replaced: the current child is invalidated and
      // terminated, and a successor is spawned — now, or once the live-child
      // cap allows. That successor arms a fresh startup watchdog and, on
      // ready, re-forwards the retained initialize (handleWorkerReady), so the
      // handshake gets a second chance instead of stalling.
      //
      // Replacing the generation does not by itself terminalize any OTHER
      // request forwarded to the old child: when its `exit` eventually fires,
      // `handleWorkerExit` finds `this.child` already pointing at the
      // successor and takes its early-return branch, skipping
      // failPendingRequestsOnWorkerExit entirely. So that call runs here
      // first, mirroring the precedent at handleWorkerProcessError, and BEFORE
      // recoverTimedOutWorker replaces the generation. It does not touch the
      // retained `initialize` itself: failPendingRequestsOnWorkerExit carves
      // out `this.initializeRequest`'s key, which is exactly the entry this
      // lifecycle is about to continue on the successor.
      //
      // Split into two independent recovery steps, deliberately: these are two
      // unrelated effects (terminalizing OTHER stranded requests, and replacing
      // the generation so the retained initialize gets a second chance), and
      // they must not share a fault boundary. Before failPendingRequestsOnWorkerExit
      // existed here, recoverTimedOutWorker was the only statement in this step
      // and ran unconditionally on any path that reached it. Running both in one
      // `runRecoveryStep` would let a throw inside failPendingRequestsOnWorkerExit
      // (e.g. its own timerClearer call faulting for some OTHER pending
      // request's deadline timer) silently swallow the call to
      // recoverTimedOutWorker that follows it in the same callback — silently
      // skipping the one guarantee this whole branch exists to provide.
      if (pending.method === "initialize") {
        this.runRecoveryStep("worker_message.initialize_recovery_fail_pending", () => {
          this.failPendingRequestsOnWorkerExit({ code: null, signal: null });
        });
        this.runRecoveryStep("worker_message.initialize_recovery", () => {
          this.recoverTimedOutWorker();
        });
      }
      return;
    }

    this.runRecoveryStep("worker_message.reply", () => {
      this.writeSyntheticReply(pending, {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: `MCP supervisor failed to process the worker response: ${detail}`
        }
      } as JSONRPCResponse);
    });
  }

  /**
   * Answers a request whose pending entry `handleWorkerMessage` had already
   * removed when it faulted, and which therefore never reached the client.
   *
   * Consumed once: the marker is cleared before the reply is attempted, so a
   * fault in the reply cannot leave a stale claim on the id for a later,
   * unrelated fault to act on.
   */
  private answerUndeliveredWorkerResponse(key: string, detail: string): void {
    const settling = this.settlingWorkerResponse;
    this.settlingWorkerResponse = undefined;
    if (!settling || settling.key !== key) return;
    this.runRecoveryStep("worker_message.undelivered_reply", () => {
      // The entry is already gone, so writeSyntheticReply will not settle or
      // tombstone anything; the tombstone is recorded here so the worker
      // repeating its answer cannot become a second reply.
      this.recordFinalityTombstone(key, settling.snapshot.mode);
      this.writeSyntheticReply(settling.snapshot, {
        jsonrpc: "2.0",
        id: settling.snapshot.id,
        error: {
          code: -32603,
          message: `MCP supervisor failed to deliver the worker response: ${detail}`
        }
      } as JSONRPCResponse);
    });
  }

  private handleWorkerStdinError(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (child !== this.child) return;
    if ((error as NodeJS.ErrnoException).code === "EPIPE") {
      return;
    }
    log("warn", "supervisor.worker_stdin_error", { message: error.message });

    // This event fires only on child.stdin, which exists only once the child
    // has actually been spawned, but that does NOT collapse to a single
    // "always post-ready" case: handleWorkerReady's legacy-era replay of a
    // retained `initialize` (era === "legacy" with `this.initializeRequest`
    // set) forwards it to a freshly spawned successor WITHOUT calling
    // adoptActiveChild first — adoptActiveChild only runs once that
    // initialize's response actually comes back, or on the no-replay early
    // return. So a live child can have `child.stdin` while `this.childReady`
    // is still false, mirroring the fork handleWorkerProcessError already
    // makes on `wasReady`. Treating that window as post-ready would run
    // failPendingRequestsOnWorkerExit, which deliberately carves the retained
    // initialize's pending entry OUT of what it fails (so a later id reuse of
    // the completed initialize is not wrongly caught) — leaving the client's
    // `initialize` answered by nothing and re-replayed against every
    // successor forever if the stdin fault persists. Before this recovery
    // existed at all, a broken stdin left `this.child` pointing at a worker
    // nothing could ever write to again: scheduleRestart's own `this.child`
    // guard made every later restart attempt a permanent no-op, and any
    // request already forwarded to this child had nothing left that would
    // ever answer it.
    const wasReady = this.childReady;
    this.invalidateCurrentChild(child);
    this.beginTreeTermination(child);
    if (!wasReady) {
      this.handleStartupFailure(this.attemptToken, { code: null, signal: null });
    } else {
      this.consecutiveImmediateStandDowns = 0;
      this.failPendingRequestsOnWorkerExit({ code: null, signal: null });
      this.scheduleRestart();
    }
  }

  /**
   * Reassembles the worker's stderr into lines (the ready marker may be split
   * across reads) and passes them through, with a ceiling on the PENDING
   * fragment: a worker or JVM that emits one very long newline-less line would
   * otherwise grow supervisor memory without bound until the next spawn. Past
   * the ceiling the held prefix is flushed as one truncated line and the rest
   * of that line is discarded; line assembly resumes at the next newline, so
   * a later ready marker is still recognized.
   */
  private handleWorkerStderr(child: ChildProcessWithoutNullStreams, chunk: Buffer | string): void {
    if (child !== this.child) return;
    this.workerStderrBuffer += chunk.toString();
    const lines = this.workerStderrBuffer.split(/\r?\n/);
    this.workerStderrBuffer = lines.pop() ?? "";

    if (this.workerStderrDroppingLine) {
      if (lines.length === 0) {
        // Still inside the over-long line: the held fragment is more of it.
        this.workerStderrBuffer = "";
        return;
      }
      this.workerStderrDroppingLine = false;
      lines.shift();
    }

    for (const line of lines) {
      if (line === WORKER_READY_MARKER) {
        this.handleWorkerReady(child);
        continue;
      }
      process.stderr.write(`${line}\n`);
    }

    if (byteLengthUtf8(this.workerStderrBuffer) > MAX_WORKER_STDERR_LINE_BYTES) {
      this.eventWriter("warn", "supervisor.worker_stderr_line_truncated", {
        pid: child.pid,
        heldBytes: byteLengthUtf8(this.workerStderrBuffer),
        limitBytes: MAX_WORKER_STDERR_LINE_BYTES
      });
      process.stderr.write(`${this.workerStderrBuffer}\n`);
      this.workerStderrBuffer = "";
      this.workerStderrDroppingLine = true;
    }
  }

  private handleWorkerProcessError(child: ChildProcessWithoutNullStreams, error: Error): void {
    log("error", "supervisor.worker_process_error", { message: error.message });

    if (child !== this.child) {
      return;
    }
    const wasReady = this.childReady;
    this.invalidateCurrentChild(child);
    this.beginTreeTermination(child);
    if (!wasReady) {
      this.handleStartupFailure(this.attemptToken, { code: null, signal: null });
    } else {
      // A stream/process fault is never a clean stand-down, so it breaks any
      // run of them.
      this.consecutiveImmediateStandDowns = 0;
      this.failPendingRequestsOnWorkerExit({ code: null, signal: null });
      this.scheduleRestart();
    }
  }

  private handleWorkerExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    if (this.terminalChildren.has(child)) return;
    this.terminalChildren.add(child);
    const cleanup = this.cleanupStates.get(child);
    if (cleanup) {
      cleanup.parentExited = true;
      this.liveChildren.delete(child);
      this.workerReaders.delete(child);
      this.staleChildren.delete(child);
      if (cleanup.status === "pending" || cleanup.status === "unresolved") {
        this.unresolvedTreeTokens.add(cleanup.pid);
        this.scheduleCleanupTokenRetry();
      } else {
        this.cleanupStates.delete(child);
      }
      this.resumePausedRestart();
      this.drainQueue();
      return;
    }

    this.liveChildren.delete(child);
    this.workerReaders.delete(child);
    this.staleChildren.delete(child);

    if (child !== this.child) {
      this.resumePausedRestart();
      this.drainQueue();
      return;
    }

    const childPid = this.child?.pid;
    const wasReady = this.childReady;
    const readyAt = this.childReadyAt;
    this.detachCurrentChild();
    // The worker ended on its own (crash, OOM, an external kill of the worker
    // alone): no supervisor-initiated termination ran, so any descendant it
    // forked is still alive in its process group with no other owner.
    this.reapExitedWorkerGroup(child, childPid);

    if (this.shuttingDown) {
      return;
    }

    log("warn", "supervisor.worker_exit", {
      pid: childPid,
      code,
      signal,
      pendingRequests: this.pendingRequests.size
    });

    if (!wasReady) {
      this.handleStartupFailure(this.attemptToken, { code, signal });
      return;
    }
    this.accountForReadyGenerationExit(childPid, readyAt, code, signal);
    this.failPendingRequestsOnWorkerExit({ code, signal });
    this.scheduleRestart();
  }

  /**
   * Decide whether the generation that just ended counts as a start that
   * succeeded.
   *
   * A worker stands down on stdin EOF, and it replays an EOF that arrived
   * while it was still starting. On a host that closes a spawned child's stdin
   * immediately, every generation therefore signals ready, is adopted — which
   * clears the restart backoff — and exits 0 in the same breath. Left at the
   * 100 ms floor that is an unbounded hot respawn loop, so a clean stand-down
   * inside the healthy window re-escalates the backoff the adoption cleared.
   *
   * Only a CLEAN exit qualifies: a non-zero code or a signal is a crash, which
   * may be transient and keeps its prompt replacement.
   */
  private accountForReadyGenerationExit(
    pid: number | undefined,
    readyAt: number | undefined,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    const readyMs = readyAt === undefined ? 0 : this.monotonicNow() - readyAt;
    const stoodDownImmediately =
      code === 0 && signal === null && readyMs < MIN_HEALTHY_WORKER_READY_MS;
    if (!stoodDownImmediately) {
      this.consecutiveImmediateStandDowns = 0;
      return;
    }
    this.consecutiveImmediateStandDowns += 1;
    this.restartBackoff.escalateTo(this.consecutiveImmediateStandDowns);
    this.eventWriter("warn", "supervisor.worker_stood_down_immediately", {
      pid,
      readyMs,
      consecutive: this.consecutiveImmediateStandDowns,
      healthyReadyMs: MIN_HEALTHY_WORKER_READY_MS
    });
  }

  private handleWorkerMessage(child: ChildProcessWithoutNullStreams, message: JSONRPCMessage): void {
    if (child !== this.child) return;
    debugSupervisor("worker_message", {
      hasMethod: "method" in message,
      method: "method" in message ? message.method : undefined,
      id: "id" in message ? message.id : undefined,
      replayingInitialization: this.replayingInitialization
    });

    if (isNotification(message) && typeof message.method === "string" && message.method.startsWith("$/")) {
      if (message.method === "$/stageUpdate") {
        this.applyStageUpdate(message.params);
      }
      return;
    }

    if (this.isInitializationResponse(message)) {
      const id = getTrackedRequestId(message);
      let initializeMode: ConcreteFramingMode | undefined;
      let initializeKey: string | undefined;
      let initializePending: PendingRequest | undefined;
      if (id !== undefined) {
        initializeKey = requestKey(id);
        initializePending = this.pendingRequests.get(initializeKey);
        initializeMode = initializePending?.mode;
      }
      initializeMode ??= this.modeForMessage(this.initializeRequest);

      if ("error" in message) {
        if (initializeKey !== undefined) this.pendingRequests.delete(initializeKey);
        if (!this.replayingInitialization && id !== undefined) {
          this.writeSyntheticReply(
            { id, era: this.era, mode: initializeMode },
            buildLegacyJsonRpcError(id)
          );
          const retainedIndex = this.queuedNotifications.findIndex(
            (entry) => isRequest(entry) && requestKey(entry.id as RequestId) === requestKey(id)
          );
          if (retainedIndex >= 0) this.queuedNotifications.splice(retainedIndex, 1);
        }
        const active = this.child;
        if (active) {
          this.invalidateCurrentChild(active);
          this.beginTreeTermination(active);
        }
        this.handleStartupFailure(this.attemptToken, { code: null, signal: null });
        return;
      }

      if (this.replayingInitialization) {
        if (initializeKey !== undefined) this.pendingRequests.delete(initializeKey);
        this.replayingInitialization = false;
        if (this.initializedNotification) {
          this.writeToWorker(child, this.initializedNotification);
        }
        this.adoptActiveChild();
        this.flushQueue();
        return;
      }

      // Mark the entry as settling and remove it BEFORE writeToClient, so a
      // throw there (or in the diagnostic write reporting that throw) still
      // leaves `settlingWorkerResponse` for `answerUndeliveredWorkerResponse`
      // to answer this id from later — mirrors the non-initialize response
      // path below, which does the same for every other successful reply.
      // Without this, the entry was gone and no marker recorded it, so a
      // faulted client write here permanently lost the reply to `initialize`.
      if (initializeKey !== undefined && initializePending) {
        this.settlingWorkerResponse = { key: initializeKey, snapshot: initializePending };
      }
      if (initializeKey !== undefined) this.pendingRequests.delete(initializeKey);
      this.clientInitialized = true;
      this.adoptActiveChild();
      this.writeToClient(message, initializeMode);
      this.settlingWorkerResponse = undefined;
      this.flushQueue();
      return;
    }

    // Worker messages that correlate to no tracked request (server-originated
    // notifications/requests, untracked-id responses with no tombstone) fall
    // back to the last-detected inbound mode in writeToClient. A response for
    // a TOMBSTONED id is different: the supervisor already synthesized the
    // terminal response for that request instance, so the late answer is
    // discarded — exactly one response per id.
    let responseMode: ConcreteFramingMode | undefined;
    if (isResponse(message)) {
      const id = getTrackedRequestId(message);
      if (id !== undefined) {
        const key = requestKey(id);
        const tombstone = this.syntheticTombstones.get(key);
        if (tombstone) {
          this.eventWriter("warn", "supervisor.late_response_discarded", {
            id,
            tombstoneGeneration: tombstone.generation,
            currentGeneration: this.workerGeneration
          });
          return;
        }
        const pending = this.pendingRequests.get(key);
        responseMode = pending?.mode;
        this.pendingRequests.delete(key);
        if (pending && pending.method !== "initialize") {
          // The entry is gone and the client has not been answered yet. From
          // here until writeToClient returns, this marker is the only record
          // that the id is still owed a response (see settlingWorkerResponse).
          // An in-flight initialize is excluded: it is settled by the handshake
          // branch above, never here.
          this.settlingWorkerResponse = { key, snapshot: pending };
        }
        // These two clears run BEFORE timerClearer: a validate-project id must
        // not stay "running" if the timer clear below throws. answerUndelivered-
        // WorkerResponse (which later answers this id via settlingWorkerResponse
        // on a writeToClient/drainQueue fault) never touches these two fields,
        // so leaving them ordered after a throwing call would strand the
        // barrier and every validate-project admitted behind it, permanently.
        if (pending?.longRunning) {
          this.runningValidateKey = undefined;
          if (this.validateBarrierKey === key) this.validateBarrierKey = undefined;
        }
        if (pending?.deadlineTimer) this.timerClearer(pending.deadlineTimer);
      }
    }

    this.writeToClient(message, responseMode);
    // Past this point the reply has been handed to the client channel, so the
    // id is no longer owed one by the recovery. A fault in the drain below is
    // the drain's own problem, not an undelivered response.
    this.settlingWorkerResponse = undefined;
    this.drainQueue();
  }

  private applyStageUpdate(params: unknown): void {
    if (params === null || params === undefined || typeof params !== "object") {
      return;
    }
    const p = params as {
      stage?: unknown;
      meta?: unknown;
      requestId?: unknown;
    };
    const requestId =
      typeof p.requestId === "string" || typeof p.requestId === "number"
        ? p.requestId
        : undefined;
    if (requestId === undefined) return;
    const pending = this.pendingRequests.get(requestKey(requestId));
    if (!pending) return;
    // Refresh `lastStageStartedAt` only on stage transitions so
    // `lastStageElapsedMs` measures from stage entry, not from the latest
    // per-target emit. `lastStageMeta` still updates on every emit so
    // restart envelopes carry the latest progress payload.
    if (typeof p.stage === "string" && p.stage !== pending.lastStage) {
      pending.lastStage = p.stage;
      pending.lastStageStartedAt = this.monotonicNow();
    } else if (pending.lastStageStartedAt === undefined) {
      // First emit for this request; bootstrap the stage timer.
      pending.lastStageStartedAt = this.monotonicNow();
    }
    pending.lastStageMeta = p.meta;
  }

  private handleWorkerReady(child: ChildProcessWithoutNullStreams): void {
    if (child !== this.child) return;
    debugSupervisor("worker_ready", {
      hasInitializeRequest: this.initializeRequest !== undefined,
      clientInitialized: this.clientInitialized
    });

    // Era-gated replay: initialize replay fires ONLY in the legacy era. The
    // modern lock purges the cached lifecycle, so the era check is
    // belt-and-braces — no initialize may ever reach a modern-locked worker.
    if (this.era !== "legacy" || !this.initializeRequest) {
      this.adoptActiveChild();
      this.flushQueue();
      return;
    }

    while (this.initializePredecessorCount > 0 && this.queuedRequests.length > 0) {
      const predecessor = this.queuedRequests.shift()!;
      this.initializePredecessorCount -= 1;
      this.forwardRequest(predecessor.message, predecessor.pending);
    }
    this.initializePredecessorCount = 0;
    this.replayingInitialization = this.clientInitialized;
    this.forwardRequest(this.initializeRequest, this.createPendingRequest(this.initializeRequest));
  }

  private isInitializationResponse(message: JSONRPCMessage): message is JSONRPCResponse {
    const id = isResponse(message) ? getTrackedRequestId(message) : undefined;
    const initializeId = this.initializeRequest
      ? getTrackedRequestId(this.initializeRequest)
      : undefined;
    const initializePending = initializeId !== undefined
      ? this.pendingRequests.get(requestKey(initializeId))?.method === "initialize"
      : false;
    return (
      id !== undefined &&
      initializeId !== undefined &&
      initializePending &&
      requestKey(id) === requestKey(initializeId)
    );
  }

  private flushQueue(): void {
    if (!this.childReady || !this.child) {
      return;
    }

    const controls = this.queuedNotifications.splice(0, this.queuedNotifications.length);
    for (const message of controls) {
      if (
        this.initializeSentToWorker &&
        isRequest(message) &&
        message.method === "initialize" &&
        this.initializeRequest !== undefined &&
        getTrackedRequestId(message) === getTrackedRequestId(this.initializeRequest)
      ) {
        continue;
      }
      if (isRequest(message)) {
        this.forwardRequest(message, this.createPendingRequest(message));
      } else {
        this.writeToWorker(this.child, message);
      }
    }
    this.drainQueue();
  }

  private failPendingRequestsOnWorkerExit(exit: ExitInfo): void {
    const preservedInitializeKey = this.initializeRequest
      ? requestKey(this.initializeRequest.id)
      : undefined;

    const now = this.monotonicNow();

    // Record this exit once per toolName regardless of how many concurrent
    // pending requests it killed; per-request recording would inflate the
    // count to N and falsely escalate retryRecommendation to "report-bug".
    const pendingToolNames: Array<string | undefined> = [];
    for (const [key, pending] of this.pendingRequests.entries()) {
      // Identity, not just id: a client may legally reuse `initialize`'s id
      // for a later request once initialize has completed. `initializeRequest`
      // (and so `preservedInitializeKey`) is retained past that point, so a
      // bare key match would treat the REUSED entry as the still-pending
      // initialize and skip it here — leaving it answered by nothing.
      if (key === preservedInitializeKey && pending.method === "initialize") continue;
      pendingToolNames.push(pending.toolName);
    }
    const { prunedByTool, updatedByTool } = buildExitTimestampGroups(
      pendingToolNames,
      this.recentRestarts,
      now
    );
    for (const [toolName, updated] of updatedByTool) {
      this.recentRestarts.set(toolName, updated);
    }

    // Each entry's cleanup and its reply run as two SEPARATE recovery steps,
    // not one bundled try around the whole loop body. Fault containment must
    // be per-entry, not just per-function: a throw from `this.timerClearer`
    // (or anything else in the cleanup half) for entry N must not abort the
    // `for` loop, or every entry after N in Map iteration order is left
    // completely unprocessed — not answered, and not cleared from
    // runningValidateKey/validateBarrierKey either. Since the old worker's
    // own `exit`/`error` handling short-circuits once `this.child` already
    // points at a successor generation, a request stranded that way here is
    // stranded permanently, and a stranded validate-project holding the
    // barrier keys would jam every later validate-project request behind it
    // forever. Splitting into two steps also means a fault in ONE entry's
    // cleanup cannot suppress that SAME entry's own reply.
    for (const [key, pending] of [...this.pendingRequests.entries()]) {
      // See the identical guard above: a bare key match would also wrongly
      // skip a request that legally reused the completed initialize's id.
      if (key === preservedInitializeKey && pending.method === "initialize") continue;
      this.runRecoveryStep("worker_exit.fail_pending_cleanup", () => {
        if (this.runningValidateKey === key) this.runningValidateKey = undefined;
        if (this.validateBarrierKey === key) this.validateBarrierKey = undefined;
        // Nil the field immediately after clearing, matching the convention
        // releaseForwardedRequest already uses. writeSyntheticReply (below,
        // in the SEPARATE fail_pending_reply step) also does
        // `if (pending.deadlineTimer) this.timerClearer(...)` before it
        // deletes the entry from pendingRequests. If this step cleared the
        // timer but left the field set, that second check would still be
        // true and writeSyntheticReply would attempt a REDUNDANT second
        // clear of the SAME already-cleared timer. A timerClearer that
        // faults on a repeat invocation for the same timer would then throw
        // BEFORE writeSyntheticReply's delete/tombstone — unlike a fault
        // strictly after deletion (which only loses that one reply), this
        // would leave the entry live in pendingRequests forever, with
        // nothing left to remove or answer it. Nilling here makes
        // writeSyntheticReply's own check false, so it never attempts that
        // second clear at all.
        if (pending.deadlineTimer) {
          this.timerClearer(pending.deadlineTimer);
          pending.deadlineTimer = undefined;
        }
      });
      this.runRecoveryStep("worker_exit.fail_pending_reply", () => {
        // Forwarded entries stay in pendingRequests until writeSyntheticReply
        // settles them (the FORWARDED pending is what entitles the id to a
        // finality tombstone). Cancelled entries are already gone — the
        // cancellation settled them terminally at admission.
        const toolName = pending.toolName ?? "unknown";
        const pruned = prunedByTool.get(toolName) ?? [];
        const reply = buildWorkerRestartReply(
          pending,
          exit,
          now,
          pruned,
          { structuredRestartDisabled: STRUCTURED_RESTART_DISABLED }
        );
        this.writeSyntheticReply(pending, reply);
      });
    }
  }

  /**
   * The single terminal-synthesis writer: EVERY supervisor-synthesized
   * response (queue-limit, validate-project timeout, worker-restart in all
   * variants incl. the structured-restart toggle, startup-failure
   * terminalization, initialize-failure -32603) routes through here.
   * Responsibilities, in order:
   *  1. settle the pending entry,
   *  2. record the finality tombstone (id + originating worker generation +
   *     framing mode) so a late worker response for the id is discarded —
   *     ONLY when the id was actually FORWARDED to a worker (i.e. the entry
   *     in pendingRequests at the id IS the snapshot instance being
   *     answered; an id-colliding DIFFERENT live entry is left untouched).
   *     Never-forwarded
   *     rejections (queue-limit at admission and at the forward fallback,
   *     queue-phase validate timeout, cap-blocked replies, startup-failure
   *     terminalization of queued work, the retained-initialize error) record
   *     NO tombstone: no worker ever saw those ids, so no worker can answer
   *     them, and tombstoning them would let a client grow the map without
   *     bound inside a healthy generation,
   *  3. apply modern-era decoration — `snapshot.era` is the ONLY
   *     captured-context field read; raw error envelopes and non-modern eras
   *     pass through byte-identical — and
   *  4. write in the ORIGINATING request's framing.
   * Admission-time era rejections (era_conflict/missing_meta/-32601) do NOT
   * route through here: they reject before any forwarding could happen, so
   * no worker can ever answer those ids. The initialize-error synthesis also
   * records no tombstone: isInitializationResponse settles its pending entry
   * before synthesizing, the answering generation is terminated, and the
   * replay cache is cleared — no late-response channel remains.
   */
  private writeSyntheticReply(
    snapshot: Pick<PendingRequestSnapshot, "id" | "era" | "mode">,
    reply: JSONRPCResponse
  ): void {
    const key = requestKey(snapshot.id);
    const pending = this.pendingRequests.get(key);
    // Settle ONLY the exact forwarded instance this synthesis answers. A
    // never-forwarded snapshot (queue-limit, cap-blocked, intercept, queued
    // terminalization, ad-hoc literals) whose id collides with a DIFFERENT
    // live forwarded request must not delete or tombstone that live entry:
    // the tombstone would discard the worker's real answer and strand the
    // validate barrier (id reuse is a client-side JSON-RPC violation, but
    // the live request keeps its exactly-one-response guarantee).
    if (pending && pending === snapshot) {
      if (pending.deadlineTimer) this.timerClearer(pending.deadlineTimer);
      this.pendingRequests.delete(key);
      this.recordFinalityTombstone(key, snapshot.mode);
    }
    this.writeToClient(decorateSyntheticReply(reply, snapshot.era), snapshot.mode);
  }

  /**
   * Records a response-finality tombstone for a request instance the
   * supervisor has terminally settled (synthesized reply or client
   * cancellation). Insertion-order eviction at MAX_SYNTHETIC_TOMBSTONES keeps
   * the map bounded even inside one healthy worker generation, where the
   * per-generation purge cannot fire.
   */
  private recordFinalityTombstone(key: string, mode: ConcreteFramingMode | undefined): void {
    // Re-set moves an existing key to the end of the insertion order, so the
    // eviction victim is always the least recently recorded tombstone.
    this.syntheticTombstones.delete(key);
    this.syntheticTombstones.set(key, { generation: this.workerGeneration, mode });
    while (this.syntheticTombstones.size > MAX_SYNTHETIC_TOMBSTONES) {
      const oldest = this.syntheticTombstones.keys().next();
      if (oldest.done) break;
      this.syntheticTombstones.delete(oldest.value);
      debugSupervisor("tombstone_evicted", { key: oldest.value, cap: MAX_SYNTHETIC_TOMBSTONES });
    }
  }

  /**
   * Retention bound for finality tombstones: generation `generation` is gone
   * with streams closed, so every tombstone recorded at or before it is
   * unreachable (see syntheticTombstones doc) and may be dropped.
   */
  private purgeTombstonesThroughGeneration(generation: number): void {
    for (const [key, tombstone] of this.syntheticTombstones) {
      if (tombstone.generation <= generation) {
        this.syntheticTombstones.delete(key);
      }
    }
  }

  /**
   * Writes one client-bound message. `mode` is the ORIGINATING REQUEST's
   * captured framing; callers omit it only for writes that correlate to no
   * request id, which fall back to the last-detected inbound mode.
   */
  private writeToClient(message: JSONRPCMessage, mode?: ConcreteFramingMode): void {
    const effectiveMode = mode ?? this.lastInboundClientMode;
    debugSupervisor("write_to_client", {
      hasMethod: "method" in message,
      method: "method" in message ? message.method : undefined,
      id: "id" in message ? message.id : undefined,
      clientMode: effectiveMode
    });
    try {
      if (this.clientWriter) {
        this.clientWriter(message);
        return;
      }
      const frame = encodeJsonRpcMessage(message, effectiveMode);
      process.stdout.write(frame);
    } catch (error) {
      this.eventWriter("warn", "supervisor.client_write_error", {
        message: describeThrown(error)
      });
    }
  }

  private clearInitialInitializationState(): void {
    if (this.clientInitialized) return;
    if (this.initializeRequest) {
      // A preserved not-yet-answered initialize map entry (kept across worker
      // exit for replay correlation) is orphaned once the cached handshake is
      // discarded: no replay can ever answer it, and leaving it would block
      // validate-project dispatch forever and resurface at the next worker
      // exit as a duplicate reply. Drop it without a tombstone — its
      // generation is gone, so no late answer can arrive.
      const staleKey = requestKey(this.initializeRequest.id);
      const stale = this.pendingRequests.get(staleKey);
      if (stale?.method === "initialize") {
        if (stale.deadlineTimer) this.timerClearer(stale.deadlineTimer);
        this.pendingRequests.delete(staleKey);
      }
    }
    this.initializeRequest = undefined;
    this.initializedNotification = undefined;
    this.initializePredecessorCount = 0;
    this.replayingInitialization = false;
    this.initializeSentToWorker = false;
  }

  private liveCapOccupancy(): number {
    return this.liveChildren.size + this.unresolvedTreeTokens.size;
  }

  get unresolvedTreeTokenCount(): number {
    return this.unresolvedTreeTokens.size;
  }

  private clearStartupWatchdog(): void {
    if (this.startupWatchdog) {
      this.timerClearer(this.startupWatchdog);
      this.startupWatchdog = undefined;
    }
  }

  private adoptActiveChild(): void {
    this.clearStartupWatchdog();
    this.childReady = true;
    this.childReadyAt ??= this.monotonicNow();
    this.restartBackoff.reset();
    this.currentRetryReservation = undefined;
    this.retryPaused = false;
  }

  private invalidateCurrentChild(child: ChildProcessWithoutNullStreams): void {
    if (child !== this.child) return;
    this.clearStartupWatchdog();
    this.child = undefined;
    this.childReady = false;
    this.childReadyAt = undefined;
    this.replayingInitialization = false;
    this.initializeSentToWorker = false;
    this.staleChildren.add(child);
    this.attemptToken += 1;
    child.stdout.removeAllListeners("data");
    child.stderr.removeAllListeners("data");
    child.stdin.removeAllListeners("error");
  }

  private detachCurrentChild(): void {
    const child = this.child;
    this.clearStartupWatchdog();
    this.child = undefined;
    this.childReady = false;
    this.childReadyAt = undefined;
    this.replayingInitialization = false;
    this.initializeSentToWorker = false;
    if (child) {
      child.stdout.removeAllListeners("data");
      child.stderr.removeAllListeners("data");
      child.stdin.removeAllListeners("error");
    }
  }

  /**
   * Signals the process group of a worker that exited UNEXPECTEDLY, so the
   * descendants it leaves behind (a Java grandchild above all) are not
   * orphaned.
   *
   * PID reuse: this runs from the worker's `exit` event, after the worker
   * itself was reaped, so its pid is free again. The kernel still refuses to
   * hand that number out as a new pid or pgid while ANY member of the old
   * group is alive — so while there is something left to reap, `-pid` names
   * exactly that group. The residual race (the group already empty AND the
   * number reused by a new group leader in between) is accepted as negligible.
   * pidfd-based group signalling would close it but needs Linux 6.9+.
   *
   * Fire-and-forget by design: it is not recorded as an in-flight cleanup, so
   * it never occupies a live-generation slot or delays the replacement.
   *
   * Windows: `taskkill /T` walks the tree from its root, and the root has
   * already exited here, so there is nothing it can find. Descendants of a
   * crashed worker are not reaped on Windows (known limitation).
   *
   * Logged `result`: "signalled" (the group had members and was signalled),
   * "group-empty" (ESRCH — nothing was left), or "failed".
   */
  private reapExitedWorkerGroup(child: ChildProcessWithoutNullStreams, pid: number | undefined): void {
    if (pid === undefined) return;
    const report = (result: "signalled" | "group-empty" | "failed") => {
      this.eventWriter(result === "failed" ? "warn" : "info", "supervisor.worker_exit_group_cleanup", {
        pid,
        result
      });
    };
    if (process.platform === "win32") {
      debugSupervisor("worker_exit_group_unreachable", { pid });
      return;
    }
    if (!this.processGroupLeaders.has(child)) return;
    let groupEmpty = false;
    const signalled = terminatePosixProcessGroup(pid, (target, signal) => {
      try {
        process.kill(target, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ESRCH") groupEmpty = true;
        throw error;
      }
    });
    report(!signalled ? "failed" : groupEmpty ? "group-empty" : "signalled");
  }

  private recoverTimedOutWorker(): void {
    const child = this.child;
    if (!child) {
      this.scheduleRestart();
      return;
    }
    this.invalidateCurrentChild(child);
    this.beginTreeTermination(child);
    this.spawnWorker();
  }

  private beginTreeTermination(child: ChildProcessWithoutNullStreams): void {
    const pid = child.pid;
    if (pid === undefined) {
      try { child.kill("SIGKILL"); } catch { /* best effort */ }
      return;
    }
    if (!this.cleanupStates.has(child)) {
      this.cleanupStates.set(child, { pid, status: "pending", parentExited: false });
    }

    if (this.treeTerminator) {
      let operation: boolean | Promise<boolean>;
      try {
        operation = this.treeTerminator(pid);
      } catch {
        operation = false;
      }
      if (typeof operation === "boolean") {
        if (!operation) {
          try { child.kill("SIGKILL"); } catch { /* best effort */ }
        }
        this.finishTreeTermination(child, operation);
      } else {
        void settleTreeCleanupWithin(operation, this.treeCleanupTimeoutMs).then((success) => {
          if (!success) {
            try { child.kill("SIGKILL"); } catch { /* best effort */ }
          }
          this.finishTreeTermination(child, success);
        });
      }
      return;
    }

    if (process.platform !== "win32") {
      if (terminatePosixProcessGroup(pid)) {
        this.finishTreeTermination(child, true);
      } else {
        try { child.kill("SIGKILL"); } catch { /* best effort */ }
        this.finishTreeTermination(child, false);
      }
      return;
    }

    let taskkill;
    try {
      taskkill = spawn("taskkill", buildWindowsTreeKillArgs(pid), {
        stdio: "ignore",
        windowsHide: true
      });
    } catch {
      try { child.kill("SIGKILL"); } catch { /* best effort */ }
      this.finishTreeTermination(child, false);
      return;
    }
    const operation = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (success: boolean) => {
        if (settled) return;
        settled = true;
        resolve(success);
      };
      taskkill.once("error", () => finish(false));
      taskkill.once("exit", (code) => finish(code === 0));
    });
    void settleTreeCleanupWithin(operation, this.treeCleanupTimeoutMs, () => {
      try { taskkill.kill("SIGKILL"); } catch { /* best effort */ }
    }).then((success) => {
      if (!success) {
        try { child.kill("SIGKILL"); } catch { /* best effort */ }
      }
      this.finishTreeTermination(child, success);
    });
  }

  private finishTreeTermination(child: ChildProcessWithoutNullStreams, success: boolean): void {
    const cleanup = this.cleanupStates.get(child);
    if (!cleanup) return;
    cleanup.status = success ? "accepted" : "unresolved";
    if (!cleanup.parentExited) return;
    if (success) {
      this.unresolvedTreeTokens.delete(cleanup.pid);
      this.cleanupRetryAttempts.delete(cleanup.pid);
      this.cleanupStates.delete(child);
      this.stopCleanupTokenRetryIfIdle();
    } else {
      this.unresolvedTreeTokens.add(cleanup.pid);
      this.scheduleCleanupTokenRetry();
    }
    this.resumePausedRestart();
    this.drainQueue();
  }

  private scheduleCleanupTokenRetry(): void {
    if (this.shuttingDown || this.cleanupRetryTimer || this.unresolvedTreeTokens.size === 0) return;
    const delayMs = Math.min(
      this.cleanupTokenRetryBaseMs * (2 ** this.cleanupRetryIndex),
      this.cleanupTokenRetryCapMs
    );
    this.cleanupRetryIndex += 1;
    this.cleanupRetryTimer = this.timerScheduler(() => {
      this.cleanupRetryTimer = undefined;
      void this.runCleanupTokenRetries();
    }, delayMs);
    this.cleanupRetryTimer.unref();
  }

  private async runCleanupTokenRetries(): Promise<void> {
    await Promise.all(
      [...this.unresolvedTreeTokens].map((pid) => this.retryUnresolvedTreeToken(pid))
    );
    if (this.unresolvedTreeTokens.size === 0) {
      this.cleanupRetryIndex = 0;
      return;
    }
    this.scheduleCleanupTokenRetry();
  }

  private stopCleanupTokenRetryIfIdle(): void {
    if (this.unresolvedTreeTokens.size > 0) return;
    if (this.cleanupRetryTimer) {
      this.timerClearer(this.cleanupRetryTimer);
      this.cleanupRetryTimer = undefined;
    }
    this.cleanupRetryIndex = 0;
    this.cleanupRetryAttempts.clear();
  }

  private retryUnresolvedTreeToken(pid: number): Promise<void> {
    const existing = this.cleanupRetriesInFlight.get(pid);
    if (existing) return existing;
    const retry = this.performUnresolvedTreeTokenRetry(pid);
    this.cleanupRetriesInFlight.set(pid, retry);
    return retry.finally(() => {
      if (this.cleanupRetriesInFlight.get(pid) === retry) {
        this.cleanupRetriesInFlight.delete(pid);
      }
    });
  }

  private async performUnresolvedTreeTokenRetry(pid: number): Promise<void> {
    if (!this.unresolvedTreeTokens.has(pid)) return;
    const attempt = (this.cleanupRetryAttempts.get(pid) ?? 0) + 1;
    this.cleanupRetryAttempts.set(pid, attempt);
    this.eventWriter("warn", "supervisor.cleanup_token.retry", { pid, attempt });
    let success = false;
    if (this.treeTokenRetrier) {
      success = await settleTreeCleanupWithin(
        Promise.resolve().then(() => this.treeTokenRetrier!(pid)),
        this.treeCleanupTimeoutMs
      );
    } else if (process.platform !== "win32") {
      success = retryPosixTreeToken(pid);
    } else {
      let taskkill: ReturnType<typeof spawn> | undefined;
      const operation = new Promise<boolean>((resolve) => {
        try {
          taskkill = spawn("taskkill", buildWindowsTreeKillArgs(pid), {
            stdio: "ignore",
            windowsHide: true
          });
        } catch {
          resolve(false);
          return;
        }
        let settled = false;
        const finish = (value: boolean) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        taskkill.once("error", () => finish(false));
        taskkill.once("exit", (code) => finish(code === 0));
      });
      success = await settleTreeCleanupWithin(operation, this.treeCleanupTimeoutMs, () => {
        try { taskkill?.kill("SIGKILL"); } catch { /* best effort */ }
      });
    }
    if (!success || !this.unresolvedTreeTokens.has(pid)) return;
    this.unresolvedTreeTokens.delete(pid);
    this.cleanupRetryAttempts.delete(pid);
    for (const [child, cleanup] of this.cleanupStates) {
      if (cleanup.pid === pid && cleanup.parentExited) {
        this.cleanupStates.delete(child);
      }
    }
    this.eventWriter("info", "supervisor.cleanup_token.recovered", {
      pid,
      attempt,
      unresolvedTreeTokens: this.unresolvedTreeTokens.size
    });
    this.stopCleanupTokenRetryIfIdle();
    this.resumePausedRestart();
    this.drainQueue();
  }

  private handleStartupFailure(token: number, exit: ExitInfo): void {
    if (token !== this.attemptToken && this.child !== undefined) return;
    this.clearStartupWatchdog();
    this.failQueuedRequestsOnStartupFailure(exit);
    this.scheduleRestart();
  }

  private failQueuedRequestsOnStartupFailure(exit: ExitInfo): void {
    const now = this.monotonicNow();
    const queued = this.queuedRequests.splice(0, this.queuedRequests.length);
    for (const { pending } of queued) {
      if (pending.deadlineTimer) this.timerClearer(pending.deadlineTimer);
      const reply = buildWorkerRestartReply(pending, exit, now, [], {
        structuredRestartDisabled: STRUCTURED_RESTART_DISABLED
      });
      this.writeSyntheticReply(pending, reply);
    }
    const retainedInitialize = this.queuedNotifications.find(
      (message) => isRequest(message) && message.method === "initialize"
    );
    this.queuedNotifications.splice(0, this.queuedNotifications.length);
    if (retainedInitialize && isRequest(retainedInitialize)) {
      this.writeSyntheticReply(
        {
          id: retainedInitialize.id as RequestId,
          era: this.era,
          mode: this.modeForMessage(retainedInitialize)
        },
        buildLegacyJsonRpcError(retainedInitialize.id as RequestId)
      );
    }
    this.clearInitialInitializationState();
    this.validateBarrierKey = undefined;
    this.runningValidateKey = undefined;
  }

  private scheduleRestart(): void {
    if (this.restartTimer || this.shuttingDown || this.child || this.currentRetryReservation) {
      return;
    }
    const reservation = this.restartBackoff.reserve(this.monotonicNow());
    this.currentRetryReservation = reservation;
    if (this.liveCapOccupancy() >= 2) {
      this.retryPaused = true;
      this.eventWriter("warn", "supervisor.live_cap.saturated", {
        occupancy: this.liveCapOccupancy(),
        cap: 2,
        liveChildren: this.liveChildren.size,
        unresolvedTreeTokens: this.unresolvedTreeTokens.size,
        reason: "restart-blocked"
      });
      return;
    }
    this.armRestartReservation(reservation);
  }

  private armRestartReservation(reservation: RestartReservation): void {
    if (this.restartTimer || this.shuttingDown) return;
    const remaining = Math.max(0, reservation.notBefore - this.monotonicNow());
    this.restartTimer = this.timerScheduler(() => {
      this.restartTimer = undefined;
      if (
        this.shuttingDown ||
        reservation !== this.currentRetryReservation ||
        this.child ||
        this.liveCapOccupancy() >= 2
      ) {
        if (
          !this.shuttingDown &&
          reservation === this.currentRetryReservation &&
          this.liveCapOccupancy() >= 2
        ) {
          this.retryPaused = true;
        }
        return;
      }
      this.currentRetryReservation = undefined;
      this.spawnWorker();
    }, remaining);
  }

  private resumePausedRestart(): void {
    if (!this.retryPaused || this.shuttingDown || this.child || this.liveCapOccupancy() >= 2) return;
    this.retryPaused = false;
    const reservation = this.currentRetryReservation;
    if (!reservation) {
      this.scheduleRestart();
      return;
    }
    this.armRestartReservation(reservation);
  }

  /**
   * Idempotent teardown. Every caller receives the SAME promise, so a caller
   * that needs to know when cleanup is really finished — the fatal handler,
   * which then ends the process — cannot be handed an already-resolved promise
   * while another teardown is still collecting the worker's process group.
   */
  private shutdown(): Promise<void> {
    this.shutdownRun ??= this.runShutdown();
    return this.shutdownRun;
  }

  private async runShutdown(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }

    this.shuttingDown = true;
    if (this.cleanupRetryTimer) {
      this.timerClearer(this.cleanupRetryTimer);
      this.cleanupRetryTimer = undefined;
    }
    if (this.restartTimer) {
      this.timerClearer(this.restartTimer);
      this.restartTimer = undefined;
    }
    this.currentRetryReservation = undefined;
    this.retryPaused = false;
    this.clearStartupWatchdog();

    for (const pending of this.pendingRequests.values()) {
      if (pending.deadlineTimer) this.timerClearer(pending.deadlineTimer);
    }
    for (const { pending } of this.queuedRequests) {
      if (pending.deadlineTimer) this.timerClearer(pending.deadlineTimer);
    }
    this.pendingRequests.clear();
    this.queuedRequests.splice(0, this.queuedRequests.length);
    this.syntheticTombstones.clear();

    process.stdin.off("data", this.handleClientData);
    process.stdin.off("error", this.handleClientError);
    process.stdin.off("end", this.handleClientClosed);
    process.stdin.off("close", this.handleClientClosed);
    // Symmetric with start()'s resume(). Without this a shutdown triggered
    // while stdin is still OPEN (a framing-fatal teardown, a signal) leaves the
    // stdin handle referenced and the process alive with nothing left to serve;
    // the ordinary shutdown path never noticed because stdin had already ended.
    // pause() stops the flow, unref() releases the event-loop reference (absent
    // on a file-backed stdin, hence the guard).
    process.stdin.pause();
    const unrefStdin = (process.stdin as { unref?: () => void }).unref;
    if (typeof unrefStdin === "function") {
      unrefStdin.call(process.stdin);
    }
    process.off("SIGINT", this.handleTerminateSignal);
    process.off("SIGTERM", this.handleTerminateSignal);
    process.off("SIGHUP", this.handleTerminateSignal);

    this.detachCurrentChild();
    for (const child of this.liveChildren) {
      this.beginTreeTermination(child);
    }
    try {
      await Promise.all(
        [...this.unresolvedTreeTokens].map((pid) => this.retryUnresolvedTreeToken(pid))
      );
    } finally {
      // Deregistered only once the teardown TAIL is done. Dropping them before
      // the await left a rejection raised while the worker group was still
      // being collected with nowhere to go: node's default handler is
      // suppressed for the lifetime of a registration, and this one had
      // already been withdrawn.
      process.off("uncaughtException", this.handleFatalError);
      process.off("unhandledRejection", this.handleFatalError);
    }
  }
}

export const STDIO_WORKER_MODE_ENV = WORKER_MODE_ENV;
export const STDIO_WORKER_READY_MARKER = WORKER_READY_MARKER;
