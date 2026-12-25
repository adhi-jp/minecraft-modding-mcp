import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import type { JSONRPCMessage, JSONRPCRequest } from "@modelcontextprotocol/server";

import { encodeJsonRpcMessage } from "../../src/json-rpc-framing.ts";
import { MAX_SUPERVISOR_QUEUE, StdioSupervisor } from "../../src/stdio-supervisor.ts";
import { skipWithoutCapability } from "../helpers/runtime-capabilities.ts";

type Harness = {
  child?: FakeChild;
  childReady: boolean;
  liveChildren: Set<FakeChild>;
  staleChildren: Set<FakeChild>;
  cleanupStates: Map<FakeChild, { pid: number; status: "pending" | "accepted" | "unresolved"; parentExited: boolean }>;
  unresolvedTreeTokens: Set<number>;
  queuedRequests: Array<{ message: JSONRPCRequest; pending: { id: string | number } }>;
  pendingRequests: Map<string, unknown>;
  queuedNotifications: JSONRPCMessage[];
  restartTimer?: NodeJS.Timeout;
  cleanupRetryTimer?: NodeJS.Timeout;
  startupWatchdog?: NodeJS.Timeout;
  retryPaused: boolean;
  validateBarrierKey?: string;
  runningValidateKey?: string;
  currentRetryReservation?: { notBefore: number; delayMs: number };
  clientInitialized?: boolean;
  spawnsProcessGroupLeaders: boolean;
  canDispatchImmediately(pending: unknown): boolean;
  handleClientData(chunk: Buffer): void;
  handleClientMessage(message: JSONRPCMessage): void;
  handleValidateProjectDeadline(key: string): void;
  handleWorkerMessage(child: FakeChild, message: JSONRPCMessage): void;
  handleWorkerReady(child: FakeChild): void;
  handleWorkerExit(child: FakeChild, code: number | null, signal: NodeJS.Signals | null): void;
  handleWorkerProcessError(child: FakeChild, error: Error): void;
  finishTreeTermination(child: FakeChild, success: boolean): void;
  scheduleRestart(): void;
  resumePausedRestart(): void;
  adoptActiveChild(): void;
  spawnWorker(): void;
  recoverTimedOutWorker(): void;
  liveCapOccupancy(): number;
  readonly unresolvedTreeTokenCount: number;
  shutdown(): Promise<void>;
};

function createLifecycleChild(pid: number, writes: string[]): FakeChild {
  const stdin = new EventEmitter() as EventEmitter & FakeChild["stdin"];
  stdin.destroyed = false;
  stdin.write = (payload: string) => {
    writes.push(payload);
    return true;
  };
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter() as EventEmitter & FakeChild;
  child.pid = pid;
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = () => true;
  return child;
}

type FakeScheduledTimer = NodeJS.Timeout & {
  at: number;
  callback: () => void;
  cleared: boolean;
};

function createRestartHarness() {
  let now = 0;
  const timers: FakeScheduledTimer[] = [];
  let spawns = 0;
  const instance = new StdioSupervisor({
    entryFile: "fixture.ts",
    monotonicNow: () => now,
    timerScheduler: (callback, delayMs) => {
      const timer = {
        at: now + delayMs,
        callback,
        cleared: false,
        unref() { return this; }
      } as unknown as FakeScheduledTimer;
      timers.push(timer);
      return timer;
    },
    timerClearer: (timer) => { (timer as FakeScheduledTimer).cleared = true; }
  } as never) as unknown as Harness;
  instance.spawnWorker = () => { spawns += 1; };
  return {
    supervisor: instance,
    timers,
    setNow(value: number) { now = value; },
    spawns() { return spawns; }
  };
}

type FakeChild = {
  pid: number;
  stdin: { destroyed: boolean; write(payload: string): boolean; removeAllListeners(): void };
  stdout: { removeAllListeners(): void };
  stderr: { removeAllListeners(): void };
  kill(): boolean;
};

function createHarness(): {
  supervisor: Harness;
  outbound: JSONRPCMessage[];
  workerWrites: string[];
} {
  const outbound: JSONRPCMessage[] = [];
  const workerWrites: string[] = [];
  const instance = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: (message: JSONRPCMessage) => outbound.push(message),
    validateProjectTimeoutMs: 10_000
  } as never) as unknown as Harness;
  const child: FakeChild = {
    pid: 123,
    stdin: {
      destroyed: false,
      write(payload) {
        workerWrites.push(payload);
        return true;
      },
      removeAllListeners() {}
    },
    stdout: { removeAllListeners() {} },
    stderr: { removeAllListeners() {} },
    kill: () => true
  };
  instance.child = child;
  instance.childReady = true;
  instance.liveChildren.add(child);
  return { supervisor: instance, outbound, workerWrites };
}

function clearHarnessTimers(supervisor: Harness): void {
  for (const pending of supervisor.pendingRequests.values()) {
    const timer = (pending as { deadlineTimer?: NodeJS.Timeout }).deadlineTimer;
    if (timer) clearTimeout(timer);
  }
  for (const entry of supervisor.queuedRequests) {
    const timer = (entry.pending as { deadlineTimer?: NodeJS.Timeout }).deadlineTimer;
    if (timer) clearTimeout(timer);
  }
}

function call(id: number, name: string): JSONRPCRequest {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: {} }
  } as JSONRPCRequest;
}

const ERA_PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const ERA_CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";

/** Shallow-valid modern-era `_meta` envelope (protocol revision 2026-07-28). */
function modernMeta(): Record<string, unknown> {
  return { [ERA_PROTOCOL_VERSION_KEY]: "2026-07-28", [ERA_CLIENT_CAPABILITIES_KEY]: {} };
}

/**
 * tools/call carrying the modern era signal. The mechanics under test in this
 * file (queueing, validate barrier, timeouts, cancellation, cleanup, watchdog)
 * are era-independent; driving them with a shallow-valid modern envelope
 * establishes/keeps the supervisor's modern era at admission so the tests do
 * not depend on unselected-state admission rules.
 */
function modernCall(id: number, name: string, args: Record<string, unknown> = {}): JSONRPCRequest {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { _meta: modernMeta(), name, arguments: args }
  } as JSONRPCRequest;
}

/** The request ids the worker received, in the order it received them. */
function forwardedIds(workerWrites: string[]): number[] {
  return workerWrites.flatMap((frame) => {
    const match = /"id":(\d+)/.exec(frame);
    return match ? [Number(match[1])] : [];
  });
}

const PROJECT_PATH = "/workspace/example-mod";

/**
 * The calls that get the deadline and run alone: the two project-wide
 * validations, and `mixin-validate` only in its project-wide form.
 */
const LONG_RUNNING_CALLS: ReadonlyArray<readonly [label: string, tool: string, args: Record<string, unknown>]> = [
  ["validate-project", "validate-project", {}],
  ["project-validate", "project-validate", { projectPath: PROJECT_PATH }],
  ["mixin-validate with discover: true", "mixin-validate", { discover: true, projectPath: PROJECT_PATH }]
];

/**
 * `mixin-validate` calls that validate named sources rather than a whole
 * project, and arguments whose `discover` is anything but the boolean `true`
 * (the worker rejects those; the supervisor does not judge them).
 */
const ORDINARY_MIXIN_VALIDATE_ARGS: ReadonlyArray<readonly [label: string, args: Record<string, unknown>]> = [
  ["source", { source: "@Mixin(Foo.class) class FooMixin {}", version: "1.21.10", mapping: "mojang" }],
  ["paths", { paths: [`${PROJECT_PATH}/src/main/java/FooMixin.java`], projectPath: PROJECT_PATH }],
  ["configPaths", { configPaths: [`${PROJECT_PATH}/src/main/resources/example.mixins.json`], projectPath: PROJECT_PATH }],
  ["discover: false", { discover: false, projectPath: PROJECT_PATH }],
  ['discover: "true"', { discover: "true", projectPath: PROJECT_PATH }],
  ["no input form", {}]
];

function fillQueue(supervisor: Harness): void {
  for (let i = supervisor.queuedRequests.length; i < MAX_SUPERVISOR_QUEUE; i++) {
    supervisor.handleClientMessage(modernCall(100 + i, "list-versions"));
  }
  assert.equal(supervisor.queuedRequests.length, MAX_SUPERVISOR_QUEUE);
}

for (const [label, tool, args] of LONG_RUNNING_CALLS) {
  test(`running ${label} barrier queues requests to capacity, forwards notifications, and rejects overflow`, (t) => {
    const { supervisor, outbound, workerWrites } = createHarness();
    t.after(() => clearHarnessTimers(supervisor));
    supervisor.handleClientMessage(modernCall(1, tool, args));
    fillQueue(supervisor);
    const writesBeforeNotification = workerWrites.length;
    supervisor.handleClientMessage({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { _meta: modernMeta(), progressToken: "p", progress: 1 }
    } as JSONRPCMessage);
    assert.equal(workerWrites.length, writesBeforeNotification + 1);
    assert.equal(supervisor.queuedRequests.length, MAX_SUPERVISOR_QUEUE);

    supervisor.handleClientMessage(modernCall(4, "list-versions"));
    const overflow = outbound.at(-1) as { result?: { structuredContent?: { error?: { code?: string }; meta?: { queue?: { queuedCount?: number } } } } };
    assert.equal(overflow.result?.structuredContent?.error?.code, "ERR_LIMIT_EXCEEDED");
    assert.equal(overflow.result?.structuredContent?.meta?.queue?.queuedCount, MAX_SUPERVISOR_QUEUE);

    supervisor.handleClientMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "resources/read",
      params: { _meta: modernMeta(), uri: "mc://versions" }
    } as JSONRPCRequest);
    assert.deepEqual(outbound.at(-1), {
      jsonrpc: "2.0",
      id: 5,
      error: { code: -32000, message: "MCP supervisor request queue is full." }
    });
  });
}

for (const framing of ["line", "content-length"] as const) {
  test(`queued ${framing} requests use the original body bytes and release capacity on drain`, (t) => {
    const maxFrameBytes = 1024 * 1024;
    const previousLimit = process.env.MCP_MAX_FRAME_BYTES;
    const { supervisor, outbound, workerWrites } = (() => {
      process.env.MCP_MAX_FRAME_BYTES = String(maxFrameBytes);
      try {
        return createHarness();
      } finally {
        if (previousLimit === undefined) delete process.env.MCP_MAX_FRAME_BYTES;
        else process.env.MCP_MAX_FRAME_BYTES = previousLimit;
      }
    })();
    t.after(() => clearHarnessTimers(supervisor));
    const child = supervisor.child as FakeChild;
    const answer = (id: number) =>
      supervisor.handleWorkerMessage(child, { jsonrpc: "2.0", id, result: { content: [] } });
    const sendFullFrame = (id: number) => {
      const body = JSON.stringify(modernCall(id, "nbt-patch", { typedJson: "雪".repeat(300_000) }));
      const padding = " ".repeat(maxFrameBytes - Buffer.byteLength(body));
      supervisor.handleClientData(Buffer.from(framing === "line"
        ? `${body}${padding}\r\n`
        : `Content-Length: ${maxFrameBytes}\r\n\r\n${body}${padding}`));
    };

    supervisor.handleClientMessage(modernCall(1, "project-validate", { projectPath: PROJECT_PATH }));
    sendFullFrame(2);
    sendFullFrame(3);
    assert.deepEqual(supervisor.queuedRequests.map(entry => entry.pending.id), [2, 3]);
    supervisor.handleClientData(encodeJsonRpcMessage(modernCall(4, "version-list"), framing));
    supervisor.handleClientData(encodeJsonRpcMessage({
      jsonrpc: "2.0", id: 5, method: "tools/list", params: { _meta: modernMeta() }
    }, framing));
    assert.deepEqual(supervisor.queuedRequests.map(entry => entry.pending.id), [2, 3]);
    const overflow = outbound.find(entry => "id" in entry && entry.id === 4) as {
      result?: { structuredContent?: {
        error?: { code?: string; detail?: string; hints?: string[] };
        meta?: { queue?: { reason?: string; queuedCount?: number; maxQueued?: number } };
      } };
    } | undefined;
    const problem = overflow?.result?.structuredContent;
    assert.equal(problem?.error?.code, "ERR_LIMIT_EXCEEDED");
    assert.match(problem?.error?.detail ?? "", /queue.*2097152 bytes/i);
    assert.match(problem?.error?.hints?.[0] ?? "", /retry.*queue/i);
    assert.deepEqual(problem?.meta?.queue, {
      reason: "supervisor-request-queue", maxQueued: MAX_SUPERVISOR_QUEUE, queuedCount: 2
    });
    const plain = outbound.find(entry => "id" in entry && entry.id === 5) as { error?: { code?: number } } | undefined;
    assert.equal(plain?.error?.code, -32000);

    // A worker that becomes unavailable at dispatch must use the same budget.
    const canDispatch = supervisor.canDispatchImmediately;
    const scheduleRestart = supervisor.scheduleRestart;
    try {
      supervisor.canDispatchImmediately = () => true;
      supervisor.scheduleRestart = () => {};
      child.stdin.destroyed = true;
      supervisor.handleClientData(encodeJsonRpcMessage(modernCall(8, "version-list"), framing));
    } finally {
      child.stdin.destroyed = false;
      supervisor.scheduleRestart = scheduleRestart;
      supervisor.canDispatchImmediately = canDispatch;
    }
    const fallback = outbound.find(entry => "id" in entry && entry.id === 8) as typeof overflow;
    assert.equal(fallback?.result?.structuredContent?.error?.code, "ERR_LIMIT_EXCEEDED");
    assert.deepEqual(fallback?.result?.structuredContent?.meta?.queue, problem?.meta?.queue);
    assert.deepEqual(supervisor.queuedRequests.map(entry => entry.pending.id), [2, 3]);

    supervisor.handleClientData(encodeJsonRpcMessage({
      jsonrpc: "2.0", method: "notifications/cancelled",
      params: { _meta: modernMeta(), requestId: 3 }
    }, framing));
    sendFullFrame(9);
    assert.deepEqual(supervisor.queuedRequests.map(entry => entry.pending.id), [2, 9]);
    answer(1);
    assert.deepEqual(forwardedIds(workerWrites), [1, 2, 9]);
    answer(2);
    answer(9);
    supervisor.handleClientMessage(modernCall(6, "project-validate", { projectPath: PROJECT_PATH }));
    sendFullFrame(4);
    sendFullFrame(7);
    assert.deepEqual(supervisor.queuedRequests.map(entry => entry.pending.id), [4, 7]);
    answer(6);
    assert.deepEqual(forwardedIds(workerWrites), [1, 2, 9, 6, 4, 7]);
  });
}

for (const [label, args] of ORDINARY_MIXIN_VALIDATE_ARGS) {
  test(`mixin-validate with ${label} is forwarded beside other calls with no deadline and no barrier`, (t) => {
    const { supervisor, outbound, workerWrites } = createHarness();
    t.after(() => clearHarnessTimers(supervisor));

    supervisor.handleClientMessage(modernCall(1, "version-list"));
    supervisor.handleClientMessage(modernCall(2, "mixin-validate", args));
    for (const id of [3, 4, 5, 6]) supervisor.handleClientMessage(modernCall(id, "version-list"));
    supervisor.handleClientMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/list",
      params: { _meta: modernMeta() }
    } as JSONRPCRequest);

    const pending = supervisor.pendingRequests.get("number:2") as { deadlineTimer?: NodeJS.Timeout } | undefined;
    assert.ok(pending, "the call is in flight");
    assert.equal(pending.deadlineTimer, undefined, "no deadline is armed");
    assert.equal(supervisor.runningValidateKey, undefined);
    assert.equal(supervisor.validateBarrierKey, undefined);
    assert.deepEqual(forwardedIds(workerWrites), [1, 2, 3, 4, 5, 6, 7], "every call reaches the worker at once");
    assert.equal(supervisor.queuedRequests.length, 0, "nothing waits in the supervisor");
    assert.deepEqual(outbound, [], "nothing is refused");
  });
}

test("a deadline fired for the id of an ordinary mixin-validate call leaves the call running", (t) => {
  const { supervisor, outbound } = createHarness();
  let recoveries = 0;
  supervisor.recoverTimedOutWorker = () => { recoveries += 1; };
  t.after(() => clearHarnessTimers(supervisor));
  supervisor.handleClientMessage(modernCall(2, "mixin-validate", { source: "class FooMixin {}", version: "1.21.10", mapping: "mojang" }));

  supervisor.handleValidateProjectDeadline("number:2");

  assert.deepEqual(outbound, [], "no timeout reply");
  assert.equal(recoveries, 0, "the worker is not replaced");
  assert.ok(supervisor.pendingRequests.has("number:2"), "the call is still waiting for the worker's answer");
});

test("three class comparisons wait for mixin discovery and then dispatch in order", (t) => {
  const { supervisor, outbound, workerWrites } = createHarness();
  t.after(() => clearHarnessTimers(supervisor));
  supervisor.handleClientMessage(modernCall(1, "mixin-validate", { discover: true, projectPath: PROJECT_PATH }));
  for (const id of [2, 3, 4]) supervisor.handleClientMessage(modernCall(id, "class-diff"));
  assert.deepEqual(outbound, []);
  assert.deepEqual(forwardedIds(workerWrites), [1]);
  supervisor.handleWorkerMessage(supervisor.child as FakeChild, { jsonrpc: "2.0", id: 1, result: { content: [] } });
  assert.deepEqual(forwardedIds(workerWrites), [1, 2, 3, 4]);
});

test("an ordinary mixin-validate call queued behind a long-running call is drained beside the call after it", (t) => {
  const { supervisor, workerWrites } = createHarness();
  const child = supervisor.child as FakeChild;
  t.after(() => clearHarnessTimers(supervisor));
  supervisor.handleClientMessage(modernCall(1, "project-validate", { projectPath: PROJECT_PATH }));
  supervisor.handleClientMessage(modernCall(2, "mixin-validate", { configPaths: [`${PROJECT_PATH}/example.mixins.json`] }));
  supervisor.handleClientMessage(modernCall(3, "version-list"));
  assert.equal(supervisor.queuedRequests.length, 2, "both wait while project-validate runs");

  supervisor.handleWorkerMessage(child, { jsonrpc: "2.0", id: 1, result: { content: [] } } as JSONRPCMessage);

  assert.deepEqual(forwardedIds(workerWrites), [1, 2, 3], "the queue drains in one pass");
  assert.equal(supervisor.runningValidateKey, undefined);
  assert.equal(supervisor.validateBarrierKey, undefined);
  const drained = supervisor.pendingRequests.get("number:2") as { deadlineTimer?: NodeJS.Timeout } | undefined;
  assert.equal(drained?.deadlineTimer, undefined, "the drained call has no deadline");
});

test("a project-wide mixin-validate queued behind another call takes the barrier when drained and lifts it when answered", (t) => {
  const { supervisor, workerWrites } = createHarness();
  const child = supervisor.child as FakeChild;
  t.after(() => clearHarnessTimers(supervisor));
  supervisor.handleClientMessage(modernCall(1, "version-list"));
  supervisor.handleClientMessage(modernCall(2, "mixin-validate", { discover: true, projectPath: PROJECT_PATH }));
  supervisor.handleClientMessage(modernCall(3, "version-list"));
  assert.deepEqual(forwardedIds(workerWrites), [1]);
  assert.equal(supervisor.validateBarrierKey, "number:2", "the queued call raises the barrier");
  const queued = supervisor.queuedRequests[0]?.pending as { id?: number; deadlineTimer?: NodeJS.Timeout } | undefined;
  assert.equal(queued?.id, 2);
  assert.ok(queued?.deadlineTimer, "its deadline runs while it waits");

  supervisor.handleWorkerMessage(child, { jsonrpc: "2.0", id: 1, result: { content: [] } } as JSONRPCMessage);
  assert.deepEqual(forwardedIds(workerWrites), [1, 2], "it then runs alone");
  assert.equal(supervisor.runningValidateKey, "number:2");

  supervisor.handleWorkerMessage(child, { jsonrpc: "2.0", id: 2, result: { content: [] } } as JSONRPCMessage);
  assert.equal(supervisor.runningValidateKey, undefined);
  assert.equal(supervisor.validateBarrierKey, undefined);
  assert.deepEqual(forwardedIds(workerWrites), [1, 2, 3], "its answer releases the call behind it");
});

test("overflowing validate-project never acquires a deadline timer or barrier", () => {
  const outbound: JSONRPCMessage[] = [];
  const workerWrites: string[] = [];
  let scheduled = 0;
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    validateProjectTimeoutMs: 10_000,
    clientWriter: (message) => outbound.push(message),
    timerScheduler: () => {
      scheduled += 1;
      return { unref() { return this; } } as unknown as NodeJS.Timeout;
    },
    timerClearer: () => {}
  } as never) as unknown as Harness;
  const child = createLifecycleChild(99_999_967, workerWrites);
  supervisor.child = child;
  supervisor.childReady = true;
  supervisor.liveChildren.add(child);

  supervisor.handleClientMessage(modernCall(7, "validate-project"));
  fillQueue(supervisor);
  assert.equal(scheduled, 1);
  supervisor.handleClientMessage(modernCall(10, "validate-project"));

  assert.equal(scheduled, 1);
  assert.equal(supervisor.validateBarrierKey, "number:7");
  assert.equal(supervisor.queuedRequests.length, MAX_SUPERVISOR_QUEUE);
  assert.equal((outbound.at(-1) as { result?: { structuredContent?: { error?: { code?: string } } } }).result?.structuredContent?.error?.code, "ERR_LIMIT_EXCEEDED");
});

test("queued validate barrier counts as one FIFO slot and cancellation releases later work", (t) => {
  const { supervisor, outbound, workerWrites } = createHarness();
  t.after(() => clearHarnessTimers(supervisor));
  supervisor.handleClientMessage(modernCall(10, "list-versions"));
  supervisor.handleClientMessage(modernCall(11, "validate-project"));
  assert.equal(supervisor.queuedRequests.length, 1);
  fillQueue(supervisor);
  supervisor.handleClientMessage(modernCall(13, "list-versions"));
  assert.equal(supervisor.queuedRequests.length, MAX_SUPERVISOR_QUEUE);
  assert.equal((outbound.at(-1) as { result?: { structuredContent?: { error?: { code?: string } } } }).result?.structuredContent?.error?.code, "ERR_LIMIT_EXCEEDED");

  const writesBeforeCancel = workerWrites.length;
  supervisor.handleClientMessage({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 11 }
  } as JSONRPCMessage);
  assert.equal(supervisor.queuedRequests.length, 0);
  assert.equal(workerWrites.length, writesBeforeCancel + MAX_SUPERVISOR_QUEUE - 1);
  assert.equal(outbound.some((entry) => "id" in entry && entry.id === 11), false);
});

test("a queued project-validate deadline explains why the worker never started the call", (t) => {
  const { supervisor, outbound, workerWrites } = createHarness();
  t.after(() => clearHarnessTimers(supervisor));
  supervisor.handleClientMessage(modernCall(20, "list-versions"));
  supervisor.handleClientMessage(modernCall(21, "project-validate", { projectPath: PROJECT_PATH }));
  supervisor.handleValidateProjectDeadline("number:21");
  const response = outbound.at(-1) as { result: { structuredContent: { error: { detail: string; hints: string[] } } } };
  const { error } = response.result.structuredContent;
  assert.deepEqual(forwardedIds(workerWrites), [20]);
  assert.equal(error.detail, "project-validate waited behind other calls until its 10000 ms deadline and did not start.");
  assert.deepEqual(error.hints, ["Retry after the earlier calls have answered."]);
});

test("queue deadline returns phase queue without worker recovery", (t) => {
  const { supervisor, outbound } = createHarness();
  t.after(() => clearHarnessTimers(supervisor));
  supervisor.handleClientMessage(modernCall(20, "list-versions"));
  supervisor.handleClientMessage(modernCall(21, "validate-project"));
  supervisor.handleValidateProjectDeadline("number:21");
  const response = outbound.at(-1) as { result?: { structuredContent?: { error?: { code?: string }; meta?: { timeout?: { phase?: string; workerRestartInitiated?: boolean } } } } };
  assert.equal(response.result?.structuredContent?.error?.code, "ERR_TOOL_TIMEOUT");
  assert.equal(response.result?.structuredContent?.meta?.timeout?.phase, "queue");
  assert.equal(response.result?.structuredContent?.meta?.timeout?.workerRestartInitiated, false);
  assert.equal(supervisor.childReady, true);
});

for (const [label, tool, args] of LONG_RUNNING_CALLS) {
  test(`a running ${label} call holds the barrier, keeps later calls queued and times out under its own name`, (t) => {
    const { supervisor, outbound, workerWrites } = createHarness();
    let recoveries = 0;
    supervisor.recoverTimedOutWorker = () => { recoveries += 1; };
    t.after(() => clearHarnessTimers(supervisor));

    supervisor.handleClientMessage(modernCall(90, tool, args));
    const pending = supervisor.pendingRequests.get("number:90") as { deadlineTimer?: NodeJS.Timeout } | undefined;
    assert.ok(pending?.deadlineTimer, `${tool} gets a deadline`);
    assert.equal(supervisor.runningValidateKey, "number:90");
    const writesAfterDispatch = workerWrites.length;
    supervisor.handleClientMessage(modernCall(91, "list-versions"));
    assert.equal(supervisor.queuedRequests.length, 1, `a later call waits behind ${tool}`);
    assert.equal(workerWrites.length, writesAfterDispatch, "nothing else reaches the worker meanwhile");

    supervisor.handleValidateProjectDeadline("number:90");
    const reply = outbound.find((message) => "id" in message && message.id === 90) as
      | { result?: { structuredContent?: { error?: { code?: string; detail?: string }; meta?: { timeout?: { tool?: string; phase?: string } } } } }
      | undefined;
    assert.equal(reply?.result?.structuredContent?.error?.code, "ERR_TOOL_TIMEOUT");
    assert.equal(reply?.result?.structuredContent?.error?.detail, `${tool} exceeded its 10000 ms deadline.`);
    assert.equal(reply?.result?.structuredContent?.meta?.timeout?.tool, tool);
    assert.equal(reply?.result?.structuredContent?.meta?.timeout?.phase, "running");
    assert.equal(recoveries, 1, "a running timeout replaces the worker");
    assert.equal(supervisor.runningValidateKey, undefined);
  });
}

test("a catalog tool outside the long-running set gets no deadline and no barrier", (t) => {
  const { supervisor, workerWrites } = createHarness();
  t.after(() => clearHarnessTimers(supervisor));
  supervisor.handleClientMessage(modernCall(95, "mod-inspect"));
  supervisor.handleClientMessage(modernCall(96, "list-versions"));
  const pending = supervisor.pendingRequests.get("number:95") as { deadlineTimer?: NodeJS.Timeout } | undefined;
  assert.equal(pending?.deadlineTimer, undefined);
  assert.equal(supervisor.runningValidateKey, undefined);
  assert.equal(supervisor.queuedRequests.length, 0, "the next call is dispatched at once");
  assert.equal(workerWrites.length, 2);
});

test("cap-blocked degraded admission fails requests immediately and drops notifications", () => {
  const outbound: JSONRPCMessage[] = [];
  const events: Array<{ level: string; event: string; details?: Record<string, unknown> }> = [];
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: (message) => outbound.push(message),
    eventWriter: (level, event, details) => events.push({ level, event, details })
  } as never) as unknown as Harness;
  supervisor.child = undefined;
  supervisor.unresolvedTreeTokens.add(1001);
  supervisor.unresolvedTreeTokens.add(1002);
  supervisor.handleClientMessage(modernCall(30, "list-versions"));
  assert.equal(supervisor.queuedRequests.length, 0);
  assert.equal((outbound.at(-1) as { result?: { structuredContent?: { error?: { code?: string } } } }).result?.structuredContent?.error?.code, "ERR_WORKER_RESTART");

  supervisor.handleClientMessage({ jsonrpc: "2.0", method: "notifications/progress", params: { _meta: modernMeta() } } as JSONRPCMessage);
  assert.equal(supervisor.queuedRequests.length, 0);
  assert.equal(supervisor.queuedNotifications.length, 0);
  assert.deepEqual(events.at(-1), {
    level: "warn",
    event: "supervisor.notification_dropped",
    details: { method: "notifications/progress", reason: "live-cap-blocked" }
  });
});

test("cap-blocked initialize is terminalized instead of retained indefinitely", () => {
  const outbound: JSONRPCMessage[] = [];
  const workerWrites: string[] = [];
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: (message) => outbound.push(message)
  } as never) as unknown as Harness;
  supervisor.unresolvedTreeTokens.add(1001);
  supervisor.unresolvedTreeTokens.add(1002);

  supervisor.handleClientMessage({
    jsonrpc: "2.0",
    id: 31,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "supervisor-state-test", version: "1.0.0" } }
  } as JSONRPCRequest);

  assert.equal(supervisor.queuedNotifications.length, 0);
  assert.deepEqual(outbound, [{
    jsonrpc: "2.0",
    id: 31,
    error: {
      code: -32603,
      message: "MCP worker restarted while handling the request. Retry the request."
    }
  }]);

  supervisor.unresolvedTreeTokens.clear();
  const replacement = createLifecycleChild(99_999_990, workerWrites);
  supervisor.child = replacement;
  supervisor.liveChildren.add(replacement);
  supervisor.handleWorkerReady(replacement);
  assert.equal(workerWrites.length, 0);
  assert.equal(outbound.length, 1);
});

test("outbound failure cannot prevent queue timeout from draining later work", (t) => {
  const workerWrites: string[] = [];
  const events: string[] = [];
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    validateProjectTimeoutMs: 10_000,
    clientWriter: () => { throw new Error("closed"); },
    eventWriter: (_level, event) => events.push(event)
  } as never) as unknown as Harness;
  const child = createLifecycleChild(99_999_989, workerWrites);
  supervisor.child = child;
  supervisor.childReady = true;
  supervisor.liveChildren.add(child);
  t.after(() => clearHarnessTimers(supervisor));

  supervisor.handleClientMessage(modernCall(32, "list-versions"));
  supervisor.handleClientMessage(modernCall(33, "validate-project"));
  supervisor.handleClientMessage(modernCall(34, "list-versions"));
  supervisor.handleValidateProjectDeadline("number:33");

  assert.equal(supervisor.queuedRequests.length, 0);
  assert.equal(workerWrites.length, 2);
  assert.equal(events.includes("supervisor.client_write_error"), true);
});

test("outbound failure cannot prevent one running-timeout recovery", (t) => {
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    validateProjectTimeoutMs: 10_000,
    clientWriter: () => { throw new Error("closed"); },
    eventWriter: () => {}
  } as never) as unknown as Harness;
  const child = createLifecycleChild(99_999_988, []);
  supervisor.child = child;
  supervisor.childReady = true;
  supervisor.liveChildren.add(child);
  let recoveries = 0;
  supervisor.recoverTimedOutWorker = () => { recoveries += 1; };
  t.after(() => clearHarnessTimers(supervisor));

  supervisor.handleClientMessage(modernCall(35, "validate-project"));
  supervisor.handleValidateProjectDeadline("number:35");

  assert.equal(recoveries, 1);
  assert.equal(supervisor.runningValidateKey, undefined);
  assert.equal(supervisor.validateBarrierKey, undefined);
  assert.equal(supervisor.pendingRequests.size, 0);
});

test("unavailable worker queue enforces the same overflow bound", () => {
  const outbound: JSONRPCMessage[] = [];
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: (message) => outbound.push(message)
  } as never) as unknown as Harness;
  supervisor.scheduleRestart = () => {};

  fillQueue(supervisor);
  supervisor.handleClientMessage(modernCall(38, "list-versions"));

  assert.equal(supervisor.queuedRequests.length, MAX_SUPERVISOR_QUEUE);
  assert.equal((outbound[0] as { result?: { structuredContent?: { error?: { code?: string } } } }).result?.structuredContent?.error?.code, "ERR_LIMIT_EXCEEDED");
  assert.deepEqual(
    (outbound[0] as { result?: { structuredContent?: { meta?: { deprecated?: unknown } } } }).result?.structuredContent?.meta?.deprecated,
    { replacedBy: ["version-list"], removeIn: "10.0.0" },
    "the overflowing call is identified, so its alias reply names the replacement"
  );
});

test("worker exit and deadline races each produce one terminal response", (t) => {
  const first = createHarness();
  const firstChild = first.supervisor.child as FakeChild;
  first.supervisor.handleClientMessage(modernCall(39, "validate-project"));
  first.supervisor.handleWorkerExit(firstChild, 1, null);
  first.supervisor.handleValidateProjectDeadline("number:39");
  const firstResponses = first.outbound.filter((message) => "id" in message && message.id === 39);
  assert.equal(firstResponses.length, 1);
  // Pinned semantics: exit-first must terminalize via the worker-restart
  // synthesis, not any admission-time rejection.
  assert.equal(
    (firstResponses[0] as { result?: { structuredContent?: { error?: { code?: string } } } }).result?.structuredContent?.error?.code,
    "ERR_WORKER_RESTART"
  );

  const second = createHarness();
  const secondChild = second.supervisor.child as FakeChild;
  second.supervisor.recoverTimedOutWorker = () => {};
  second.supervisor.handleClientMessage(modernCall(40, "validate-project"));
  second.supervisor.handleValidateProjectDeadline("number:40");
  second.supervisor.handleWorkerExit(secondChild, 1, null);
  const secondResponses = second.outbound.filter((message) => "id" in message && message.id === 40);
  assert.equal(secondResponses.length, 1);
  // Pinned semantics: deadline-first must terminalize via the timeout
  // synthesis, not any admission-time rejection.
  assert.equal(
    (secondResponses[0] as { result?: { structuredContent?: { error?: { code?: string } } } }).result?.structuredContent?.error?.code,
    "ERR_TOOL_TIMEOUT"
  );
  t.after(() => {
    clearHarnessTimers(first.supervisor);
    clearHarnessTimers(second.supervisor);
    if (first.supervisor.restartTimer) clearTimeout(first.supervisor.restartTimer);
    if (second.supervisor.restartTimer) clearTimeout(second.supervisor.restartTimer);
  });
});

test("stale buffered response is ignored and the request ID can be reused on the replacement", (t) => {
  const { supervisor, outbound, workerWrites } = createHarness();
  const stale = supervisor.child as FakeChild;
  supervisor.handleClientMessage(modernCall(41, "list-versions"));
  supervisor.handleWorkerExit(stale, 1, null);
  const replacement = createLifecycleChild(99_999_986, workerWrites);
  supervisor.child = replacement;
  supervisor.childReady = true;
  supervisor.liveChildren.add(replacement);
  supervisor.handleClientMessage(modernCall(41, "list-versions"));

  supervisor.handleWorkerMessage(stale, { jsonrpc: "2.0", id: 41, result: { stale: true } } as JSONRPCMessage);
  supervisor.handleWorkerMessage(replacement, { jsonrpc: "2.0", id: 41, result: { fresh: true } } as JSONRPCMessage);

  assert.equal(outbound.filter((message) => "id" in message && message.id === 41).length, 2);
  assert.deepEqual(outbound.at(-1), { jsonrpc: "2.0", id: 41, result: { fresh: true } });
  t.after(() => {
    if (supervisor.restartTimer) clearTimeout(supervisor.restartTimer);
  });
});

test("worker exit and close cleanup is idempotent and releases one logical slot", () => {
  const { supervisor } = createHarness();
  const child = supervisor.child as FakeChild;
  supervisor.child = undefined;
  supervisor.staleChildren.add(child);
  supervisor.cleanupStates.set(child, {
    pid: child.pid,
    status: "accepted",
    parentExited: false
  });

  supervisor.handleWorkerExit(child, 0, null);
  supervisor.handleWorkerExit(child, 0, null);
  assert.equal(supervisor.liveChildren.size, 0);
  assert.equal(supervisor.staleChildren.size, 0);
  assert.equal(supervisor.cleanupStates.size, 0);
});

test("parent close before tree result keeps one token until success resolves it", () => {
  const { supervisor } = createHarness();
  const child = supervisor.child as FakeChild;
  supervisor.child = undefined;
  supervisor.staleChildren.add(child);
  supervisor.cleanupStates.set(child, {
    pid: child.pid,
    status: "pending",
    parentExited: false
  });
  supervisor.handleWorkerExit(child, null, null);
  assert.deepEqual([...supervisor.unresolvedTreeTokens], [child.pid]);
  supervisor.finishTreeTermination(child, true);
  assert.equal(supervisor.unresolvedTreeTokens.size, 0);
  assert.equal(supervisor.cleanupStates.size, 0);
});

test("failed tree cleanup retains one logical token in both event orders and resumes once on proof", (t) => {
  for (const resultFirst of [true, false]) {
    const { supervisor, workerWrites } = createHarness();
    const stale = supervisor.child as FakeChild;
    supervisor.child = undefined;
    supervisor.childReady = false;
    supervisor.staleChildren.add(stale);
    supervisor.cleanupStates.set(stale, {
      pid: stale.pid,
      status: "pending",
      parentExited: false
    });
    if (resultFirst) {
      supervisor.finishTreeTermination(stale, false);
      supervisor.handleWorkerExit(stale, null, null);
    } else {
      supervisor.handleWorkerExit(stale, null, null);
      supervisor.finishTreeTermination(stale, false);
    }
    assert.deepEqual([...supervisor.unresolvedTreeTokens], [stale.pid]);
    assert.equal(supervisor.liveCapOccupancy(), 1);

    const replacement = createLifecycleChild(99_999_980 + Number(resultFirst), workerWrites);
    supervisor.child = replacement;
    supervisor.childReady = true;
    supervisor.liveChildren.add(replacement);
    supervisor.handleClientMessage(modernCall(resultFirst ? 75 : 76, "validate-project"));
    assert.equal(supervisor.queuedRequests.length, 1);
    assert.equal(supervisor.liveCapOccupancy(), 2);

    supervisor.finishTreeTermination(stale, true);
    assert.equal(supervisor.unresolvedTreeTokens.size, 0);
    assert.equal(supervisor.queuedRequests.length, 0);
    assert.equal(workerWrites.length, 1);
    t.after(() => clearHarnessTimers(supervisor));
  }
});

test("old stale cleanup plus failed replacement stays at two logical slots until proven cleanup", () => {
  let now = 0;
  const timers: FakeScheduledTimer[] = [];
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    eventWriter: () => {},
    monotonicNow: () => now,
    treeTerminator: () => false,
    timerScheduler: (callback, delayMs) => {
      const timer = {
        at: now + delayMs,
        callback,
        cleared: false,
        unref() { return this; }
      } as unknown as FakeScheduledTimer;
      timers.push(timer);
      return timer;
    },
    timerClearer: (timer) => { (timer as FakeScheduledTimer).cleared = true; }
  } as never) as unknown as Harness;
  const oldStale = createLifecycleChild(99_999_968, []);
  const failedReplacement = createLifecycleChild(99_999_969, []);
  supervisor.liveChildren.add(oldStale);
  supervisor.staleChildren.add(oldStale);
  supervisor.cleanupStates.set(oldStale, {
    pid: oldStale.pid,
    status: "pending",
    parentExited: false
  });
  supervisor.child = failedReplacement;
  supervisor.liveChildren.add(failedReplacement);

  supervisor.handleWorkerProcessError(failedReplacement, new Error("pre-ready failure"));
  assert.equal(supervisor.liveCapOccupancy(), 2);
  assert.equal(supervisor.unresolvedTreeTokens.size, 0);
  assert.equal(supervisor.retryPaused, true);
  assert.equal(timers.length, 0);

  supervisor.handleWorkerExit(oldStale, null, null);
  assert.equal(supervisor.liveCapOccupancy(), 2);
  assert.deepEqual([...supervisor.unresolvedTreeTokens], [oldStale.pid]);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].at, 1_000);

  supervisor.finishTreeTermination(oldStale, true);
  assert.equal(supervisor.liveCapOccupancy(), 1);
  assert.equal(supervisor.retryPaused, false);
  assert.equal(timers[0].cleared, true);
  assert.equal(timers.length, 2);
  assert.equal(timers[1].at, 100);
  now = 100;
});

test("shutdown retries token-only tree cleanup without scheduling restart", async () => {
  const retried: number[] = [];
  const outbound: JSONRPCMessage[] = [];
  let cleanupTimerCleared = false;
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: (message) => outbound.push(message),
    cleanupTokenRetryBaseMs: 10,
    timerScheduler: (callback, delayMs) => ({
      callback,
      delayMs,
      unref() { return this; }
    }) as unknown as NodeJS.Timeout,
    timerClearer: () => { cleanupTimerCleared = true; },
    treeTokenRetrier: async (pid: number) => {
      retried.push(pid);
      return true;
    }
  } as never) as unknown as Harness;
  const stale = createLifecycleChild(444_444, []);
  supervisor.liveChildren.add(stale);
  supervisor.cleanupStates.set(stale, {
    pid: stale.pid,
    status: "pending",
    parentExited: false
  });
  supervisor.handleWorkerExit(stale, null, null);
  assert.ok(supervisor.cleanupRetryTimer);
  await supervisor.shutdown();
  assert.deepEqual(retried, [444_444]);
  assert.equal(supervisor.unresolvedTreeTokens.size, 0);
  assert.equal(cleanupTimerCleared, true);
  assert.equal(outbound.length, 0);
});

test("normal operation retries unresolved cleanup tokens and unblocks restart and queued work", async () => {
  let now = 0;
  const timers: FakeScheduledTimer[] = [];
  const events: Array<{ level: string; event: string; details?: Record<string, unknown> }> = [];
  const attempts = new Map<number, number>();
  const workerWrites: string[] = [];
  const replacement = createLifecycleChild(444_445, workerWrites);
  let spawns = 0;
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    cleanupTokenRetryBaseMs: 10,
    cleanupTokenRetryCapMs: 20,
    eventWriter: (level, event, details) => events.push({ level, event, details }),
    monotonicNow: () => now,
    treeTokenRetrier: async (pid: number) => {
      const attempt = (attempts.get(pid) ?? 0) + 1;
      attempts.set(pid, attempt);
      return attempt > 1;
    },
    workerSpawner: () => {
      spawns += 1;
      return replacement as never;
    },
    timerScheduler: (callback, delayMs) => {
      const timer = {
        at: now + delayMs,
        callback,
        cleared: false,
        unref() { return this; }
      } as unknown as FakeScheduledTimer;
      timers.push(timer);
      return timer;
    },
    timerClearer: (timer) => { (timer as FakeScheduledTimer).cleared = true; }
  } as never) as unknown as Harness;

  for (const pid of [444_441, 444_442]) {
    const stale = createLifecycleChild(pid, []);
    supervisor.liveChildren.add(stale);
    supervisor.cleanupStates.set(stale, { pid, status: "pending", parentExited: false });
    supervisor.handleWorkerExit(stale, null, null);
  }
  supervisor.queuedRequests.push({
    message: call(90, "list-versions"),
    pending: { id: 90, method: "tools/call", toolName: "list-versions", startedAt: 0 }
  } as never);
  supervisor.scheduleRestart();

  assert.equal(supervisor.unresolvedTreeTokenCount, 2);
  assert.equal(supervisor.retryPaused, true);
  assert.equal(events.filter(({ event }) => event === "supervisor.live_cap.saturated").length, 1);
  const firstRetry = timers.find((timer) => timer.at === 10 && !timer.cleared);
  assert.ok(firstRetry);

  now = 10;
  firstRetry.callback();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual([...attempts.values()], [1, 1]);
  assert.equal(supervisor.unresolvedTreeTokenCount, 2);
  const secondRetry = timers.find((timer) => timer.at === 30 && !timer.cleared);
  assert.ok(secondRetry);

  now = 30;
  secondRetry.callback();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual([...attempts.values()], [2, 2]);
  assert.equal(supervisor.unresolvedTreeTokenCount, 0);
  assert.equal(supervisor.retryPaused, false);
  assert.equal(events.filter(({ event }) => event === "supervisor.cleanup_token.retry").length, 4);
  assert.equal(events.filter(({ event }) => event === "supervisor.cleanup_token.recovered").length, 2);

  const restart = timers.find((timer) => timer.at === 100 && !timer.cleared);
  assert.ok(restart);
  now = 100;
  restart.callback();
  supervisor.handleWorkerReady(replacement);
  assert.equal(spawns, 1);
  assert.equal(supervisor.queuedRequests.length, 0);
  assert.equal(workerWrites.length, 1);
});

test("shutdown bounds a never-settling token cleanup retry", async () => {
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    treeCleanupTimeoutMs: 20,
    treeTokenRetrier: () => new Promise<boolean>(() => {})
  } as never) as unknown as Harness;
  supervisor.unresolvedTreeTokens.add(555_555);

  await Promise.race([
    supervisor.shutdown(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("shutdown hung")), 250))
  ]);
  assert.deepEqual([...supervisor.unresolvedTreeTokens], [555_555]);
});

test("cap-paused restart preserves remaining backoff and resumes once", () => {
  const harness = createRestartHarness();
  const { supervisor, timers } = harness;
  supervisor.unresolvedTreeTokens.add(1);
  supervisor.unresolvedTreeTokens.add(2);

  supervisor.scheduleRestart();
  assert.equal(supervisor.retryPaused, true);
  assert.equal(timers.length, 0);
  harness.setNow(50);
  supervisor.unresolvedTreeTokens.clear();
  supervisor.resumePausedRestart();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].at, 100);

  harness.setNow(100);
  timers[0].callback();
  assert.equal(harness.spawns(), 1);
  assert.equal(supervisor.currentRetryReservation, undefined);
});

test("elapsed backoff resumes immediately after cap cleanup", () => {
  const harness = createRestartHarness();
  const { supervisor, timers } = harness;
  supervisor.scheduleRestart();
  assert.equal(timers[0].at, 100);
  supervisor.unresolvedTreeTokens.add(1);
  supervisor.unresolvedTreeTokens.add(2);
  harness.setNow(100);
  timers[0].callback();
  assert.equal(supervisor.retryPaused, true);
  assert.equal(harness.spawns(), 0);

  supervisor.unresolvedTreeTokens.clear();
  supervisor.resumePausedRestart();
  assert.equal(timers[1].at, 100);
  timers[1].callback();
  assert.equal(harness.spawns(), 1);
});

test("active adoption invalidates a stale retry epoch and resets backoff", () => {
  const harness = createRestartHarness();
  const { supervisor, timers } = harness;
  supervisor.scheduleRestart();
  const stale = timers[0];
  supervisor.adoptActiveChild();
  stale.callback();
  assert.equal(harness.spawns(), 0);

  supervisor.scheduleRestart();
  assert.equal(timers[1].at, 100);
});

test("startup watchdog terminalizes queued work and late ready cannot adopt the replacement", () => {
  let now = 0;
  const timers: FakeScheduledTimer[] = [];
  const outbound: JSONRPCMessage[] = [];
  const writes: string[] = [];
  const children = [
    createLifecycleChild(99_999_991, writes),
    createLifecycleChild(99_999_992, writes)
  ];
  let spawnIndex = 0;
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    validateProjectTimeoutMs: 10_000,
    clientWriter: (message) => outbound.push(message),
    eventWriter: () => {},
    monotonicNow: () => now,
    workerSpawner: () => children[spawnIndex++] as never,
    timerScheduler: (callback, delayMs) => {
      const timer = {
        at: now + delayMs,
        callback,
        cleared: false,
        unref() { return this; }
      } as unknown as FakeScheduledTimer;
      timers.push(timer);
      return timer;
    },
    timerClearer: (timer) => { (timer as FakeScheduledTimer).cleared = true; }
  } as never) as unknown as Harness;

  supervisor.spawnWorker();
  const stale = supervisor.child as FakeChild;
  supervisor.handleClientMessage(modernCall(70, "list-versions"));
  assert.equal(supervisor.queuedRequests.length, 1);
  now = 10_000;
  timers.find((timer) => timer.at === 10_000)?.callback();
  assert.equal(supervisor.queuedRequests.length, 0);
  assert.equal((outbound[0] as { result?: { structuredContent?: { error?: { code?: string } } } }).result?.structuredContent?.error?.code, "ERR_WORKER_RESTART");

  const retry = timers.find((timer) => timer.at === 10_100);
  assert.ok(retry);
  now = 10_100;
  retry.callback();
  assert.equal(supervisor.child, children[1]);
  assert.equal(supervisor.childReady, false);
  supervisor.handleWorkerReady(stale);
  assert.equal(supervisor.child, children[1]);
  assert.equal(supervisor.childReady, false);
});

test("initial initialization error terminalizes retained initialization exactly once", (t) => {
  const outbound: JSONRPCMessage[] = [];
  const writes: string[] = [];
  const child = createLifecycleChild(99_999_993, writes);
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: (message) => outbound.push(message),
    eventWriter: () => {},
    workerSpawner: () => child as never
  } as never) as unknown as Harness;
  t.after(() => {
    if (supervisor.startupWatchdog) clearTimeout(supervisor.startupWatchdog);
    if (supervisor.restartTimer) clearTimeout(supervisor.restartTimer);
  });
  supervisor.spawnWorker();
  supervisor.handleClientMessage({ jsonrpc: "2.0", id: 71, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "supervisor-state-test", version: "1.0.0" } } } as JSONRPCRequest);
  supervisor.handleWorkerReady(child);
  assert.equal(writes.length, 1);

  supervisor.handleWorkerMessage(child, {
    jsonrpc: "2.0",
    id: 71,
    error: { code: -32603, message: "replay failed" }
  } as JSONRPCMessage);
  assert.deepEqual(outbound, [{
    jsonrpc: "2.0",
    id: 71,
    error: {
      code: -32603,
      message: "MCP worker restarted while handling the request. Retry the request."
    }
  }]);

  const replacement = createLifecycleChild(99_999_987, writes);
  supervisor.child = replacement;
  supervisor.liveChildren.add(replacement);
  supervisor.handleWorkerReady(replacement);
  assert.equal(writes.length, 1);
  assert.equal(outbound.length, 1);

  supervisor.handleClientMessage({ jsonrpc: "2.0", id: 74, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "supervisor-state-test", version: "1.0.0" } } } as JSONRPCRequest);
  assert.equal(writes.length, 2);
  supervisor.handleWorkerMessage(replacement, {
    jsonrpc: "2.0",
    id: 74,
    result: { capabilities: {} }
  } as JSONRPCMessage);
  assert.equal(outbound.length, 2);
  assert.equal((outbound[1] as { id?: number }).id, 74);
});

test("replacement initialization replay failure terminalizes queued work without duplicating initialize", () => {
  let now = 0;
  const timers: FakeScheduledTimer[] = [];
  const outbound: JSONRPCMessage[] = [];
  const writes: string[] = [];
  const children = [
    createLifecycleChild(99_999_994, writes),
    createLifecycleChild(99_999_995, writes)
  ];
  let spawnIndex = 0;
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: (message) => outbound.push(message),
    eventWriter: () => {},
    monotonicNow: () => now,
    workerSpawner: () => children[spawnIndex++] as never,
    timerScheduler: (callback, delayMs) => {
      const timer = {
        at: now + delayMs,
        callback,
        cleared: false,
        unref() { return this; }
      } as unknown as FakeScheduledTimer;
      timers.push(timer);
      return timer;
    },
    timerClearer: (timer) => { (timer as FakeScheduledTimer).cleared = true; }
  } as never) as unknown as Harness;

  supervisor.spawnWorker();
  supervisor.handleClientMessage({ jsonrpc: "2.0", id: 72, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "supervisor-state-test", version: "1.0.0" } } } as JSONRPCRequest);
  supervisor.handleWorkerReady(children[0]);
  supervisor.handleWorkerMessage(children[0], { jsonrpc: "2.0", id: 72, result: { capabilities: {} } } as JSONRPCMessage);
  assert.equal(outbound.length, 1);

  supervisor.handleWorkerExit(children[0], 1, null);
  supervisor.handleClientMessage(call(73, "list-versions"));
  now = 100;
  const retry = timers.find((timer) => timer.at === 100 && !timer.cleared);
  assert.ok(retry);
  retry.callback();
  supervisor.handleWorkerReady(children[1]);
  supervisor.handleWorkerMessage(children[1], {
    jsonrpc: "2.0",
    id: 72,
    error: { code: -32603, message: "replay failed" }
  } as JSONRPCMessage);

  assert.equal(outbound.filter((message) => "id" in message && message.id === 72).length, 1);
  assert.equal((outbound.at(-1) as { result?: { structuredContent?: { error?: { code?: string } } } }).result?.structuredContent?.error?.code, "ERR_WORKER_RESTART");
  assert.equal((outbound.at(-1) as { id?: number }).id, 73);
  const countAfterFailure = outbound.length;
  supervisor.handleWorkerMessage(children[1], {
    jsonrpc: "2.0",
    id: 72,
    result: { capabilities: {} }
  } as JSONRPCMessage);
  assert.equal(outbound.length, countAfterFailure);
});

test("consecutive replay failures use one exponential retry owner and adoption resets it", () => {
  let now = 0;
  const timers: FakeScheduledTimer[] = [];
  const outbound: JSONRPCMessage[] = [];
  const writes: string[] = [];
  const children = Array.from({ length: 5 }, (_, index) =>
    createLifecycleChild(99_999_970 + index, writes)
  );
  let spawnIndex = 0;
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: (message) => outbound.push(message),
    eventWriter: () => {},
    monotonicNow: () => now,
    workerSpawner: () => children[spawnIndex++] as never,
    treeTerminator: () => true,
    timerScheduler: (callback, delayMs) => {
      const timer = {
        at: now + delayMs,
        callback,
        cleared: false,
        unref() { return this; }
      } as unknown as FakeScheduledTimer;
      timers.push(timer);
      return timer;
    },
    timerClearer: (timer) => { (timer as FakeScheduledTimer).cleared = true; }
  } as never) as unknown as Harness;

  supervisor.spawnWorker();
  supervisor.handleClientMessage({ jsonrpc: "2.0", id: 77, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "supervisor-state-test", version: "1.0.0" } } } as JSONRPCRequest);
  supervisor.handleWorkerReady(children[0]);
  supervisor.handleWorkerMessage(children[0], { jsonrpc: "2.0", id: 77, result: { capabilities: {} } } as JSONRPCMessage);
  supervisor.handleWorkerExit(children[0], 1, null);

  for (const [index, at] of [100, 300, 700].entries()) {
    const retry = timers.find((timer) => timer.at === at && !timer.cleared);
    assert.ok(retry, `missing retry at ${at}`);
    now = at;
    retry.callback();
    const child = children[index + 1];
    supervisor.handleWorkerReady(child);
    supervisor.handleWorkerMessage(child, {
      jsonrpc: "2.0",
      id: 77,
      error: { code: -32603, message: "replay failed" }
    } as JSONRPCMessage);
    supervisor.handleWorkerExit(child, 1, null);
  }

  const fourthRetry = timers.find((timer) => timer.at === 1_500 && !timer.cleared);
  assert.ok(fourthRetry);
  now = 1_500;
  fourthRetry.callback();
  supervisor.handleWorkerReady(children[4]);
  supervisor.handleWorkerMessage(children[4], {
    jsonrpc: "2.0",
    id: 77,
    result: { capabilities: {} }
  } as JSONRPCMessage);
  supervisor.handleWorkerExit(children[4], 1, null);

  const resetRetry = timers.find((timer) => timer.at === 1_600 && !timer.cleared);
  assert.ok(resetRetry);
  assert.equal(supervisor.currentRetryReservation?.delayMs, 100);
});

test("running cancellation suppresses a worker response and drains queued work", (t) => {
  const { supervisor, outbound, workerWrites } = createHarness();
  t.after(() => clearHarnessTimers(supervisor));
  const child = supervisor.child as FakeChild;
  supervisor.handleClientMessage(modernCall(40, "validate-project"));
  supervisor.handleClientMessage(modernCall(41, "list-versions"));
  const writesBeforeCancel = workerWrites.length;
  supervisor.handleClientMessage({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 40 }
  } as JSONRPCMessage);
  // The cancellation itself drains the queue: it terminally settles id 40, so
  // the validate barrier and the pendingRequests slot are released right here
  // rather than waiting for a worker answer that MCP cancellation semantics
  // say may never arrive (the pre-repair build drained only if and when the
  // worker happened to answer, and never at all otherwise).
  assert.equal(supervisor.pendingRequests.has("number:40"), false, "the cancelled request is settled at once");
  assert.equal(
    workerWrites.length,
    writesBeforeCancel + 2,
    "the cancellation is forwarded and the queued list-versions is released behind it"
  );
  assert.equal(workerWrites.at(-1)?.includes('"id":41'), true, "the queued request reaches the worker");

  const writesBeforeResponse = workerWrites.length;
  supervisor.handleWorkerMessage(child, {
    jsonrpc: "2.0",
    id: 40,
    result: { content: [{ type: "text", text: "late" }] }
  } as JSONRPCMessage);
  assert.equal(outbound.some((message) => "id" in message && message.id === 40), false);
  assert.equal(workerWrites.length, writesBeforeResponse, "a suppressed late answer changes nothing further");
});

test("running cancellation followed by shutdown emits no terminal response or replacement", async () => {
  const { supervisor, outbound } = createHarness();
  supervisor.handleClientMessage(modernCall(42, "validate-project"));
  supervisor.handleClientMessage({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 42 }
  } as JSONRPCMessage);

  await supervisor.shutdown();

  assert.equal(outbound.some((message) => "id" in message && message.id === 42), false);
  assert.equal(supervisor.pendingRequests.size, 0);
  assert.equal(supervisor.restartTimer, undefined);
});

test("cancel-first deadline performs cleanup without ERR_TOOL_TIMEOUT", (t) => {
  const { supervisor, outbound } = createHarness();
  t.after(() => {
    clearHarnessTimers(supervisor);
    if (supervisor.restartTimer) clearTimeout(supervisor.restartTimer);
  });
  supervisor.handleClientMessage(modernCall(50, "validate-project"));
  supervisor.handleClientMessage({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 50 }
  } as JSONRPCMessage);
  supervisor.child = undefined;
  supervisor.liveChildren.clear();
  supervisor.handleValidateProjectDeadline("number:50");
  assert.equal(outbound.some((message) => "id" in message && message.id === 50), false);
});

test("timeout-first cancellation does not create a second terminal response", (t) => {
  const { supervisor, outbound } = createHarness();
  t.after(() => {
    clearHarnessTimers(supervisor);
    if (supervisor.restartTimer) clearTimeout(supervisor.restartTimer);
  });
  supervisor.handleClientMessage(modernCall(60, "validate-project"));
  supervisor.child = undefined;
  supervisor.liveChildren.clear();
  supervisor.handleValidateProjectDeadline("number:60");
  supervisor.handleClientMessage({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 60 }
  } as JSONRPCMessage);
  const responses = outbound.filter((message) => "id" in message && message.id === 60);
  assert.equal(responses.length, 1);
  // Pinned semantics: the single terminal response must be the timeout
  // synthesis, not any admission-time rejection.
  assert.equal(
    (responses[0] as { result?: { structuredContent?: { error?: { code?: string } } } }).result?.structuredContent?.error?.code,
    "ERR_TOOL_TIMEOUT"
  );
});

/**
 * Runs `body` with `process.kill` replaced by a recorder that never signals
 * anything, so the production POSIX group-reap branch can be driven against
 * fake pids. The replacement is installed and restored around a synchronous
 * body, so no other test can observe it.
 */
function withRecordedProcessKill(
  t: import("node:test").TestContext,
  body: (signals: Array<[number, NodeJS.Signals | number | undefined]>) => void
): void {
  const signals: Array<[number, NodeJS.Signals | number | undefined]> = [];
  const killMock = t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    signals.push([pid, signal]);
    return true;
  });
  try {
    body(signals);
  } finally {
    killMock.mock.restore();
  }
}

/**
 * An unexpected worker exit (crash, external kill, OOM) must still reap the
 * worker's process group: a Java grandchild left in that group has no other
 * owner. The reap is fire-and-forget — it never becomes an in-flight cleanup
 * that holds a live-generation slot or delays the replacement.
 */
test("unexpected worker exit reaps the exited worker's process group without delaying restart", async (t) => {
  if (await skipWithoutCapability(t, "posix-process-groups")) return;
  let now = 0;
  const timers: FakeScheduledTimer[] = [];
  const writes: string[] = [];
  const events: Array<{ event: string; details?: Record<string, unknown> }> = [];
  const children = Array.from({ length: 3 }, (_, index) =>
    createLifecycleChild(99_999_900 + index, writes)
  );
  let spawnIndex = 0;
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: () => {},
    eventWriter: (_level, event, details) => { events.push({ event, details }); },
    monotonicNow: () => now,
    workerSpawner: () => children[spawnIndex++] as never,
    timerScheduler: (callback, delayMs) => {
      const timer = {
        at: now + delayMs,
        callback,
        cleared: false,
        unref() { return this; }
      } as unknown as FakeScheduledTimer;
      timers.push(timer);
      return timer;
    },
    timerClearer: (timer) => { (timer as FakeScheduledTimer).cleared = true; }
  } as never) as unknown as Harness;
  // The fakes stand in for workers of the default spawner, which lead their
  // own process group.
  supervisor.spawnsProcessGroupLeaders = true;

  withRecordedProcessKill(t, (signals) => {
    // A READY generation crashes.
    supervisor.spawnWorker();
    supervisor.handleWorkerReady(children[0]);
    supervisor.adoptActiveChild();
    supervisor.handleWorkerExit(children[0], 1, null);

    assert.deepEqual(signals, [[-children[0].pid, "SIGKILL"]], "the crashed worker's group must be signalled once");
    assert.ok(
      events.some((entry) =>
        entry.event === "supervisor.worker_exit_group_cleanup" &&
        entry.details?.pid === children[0].pid &&
        entry.details?.result === "signalled"
      ),
      "the reap outcome must be logged"
    );
    // Restart behavior is unchanged: nothing is left holding a cleanup slot and
    // the ordinary 100 ms replacement is reserved.
    assert.equal(supervisor.cleanupStates.has(children[0]), false);
    assert.equal(supervisor.unresolvedTreeTokenCount, 0);
    assert.equal(supervisor.liveCapOccupancy(), 0);
    const retry = timers.find((timer) => timer.at === 100 && !timer.cleared);
    assert.ok(retry, "the replacement must be scheduled at the ordinary backoff");
    now = 100;
    retry.callback();
    assert.equal(supervisor.child, children[1]);

    // A generation that dies BEFORE it was ever ready is reaped the same way.
    supervisor.handleWorkerExit(children[1], null, "SIGSEGV");
    assert.deepEqual(signals, [[-children[0].pid, "SIGKILL"], [-children[1].pid, "SIGKILL"]]);

    // A supervisor-initiated termination already signalled the group; its exit
    // must not signal it a second time.
    const nextRetry = timers.find((timer) => !timer.cleared && timer.at > 100);
    assert.ok(nextRetry);
    now = nextRetry.at;
    nextRetry.callback();
    assert.equal(supervisor.child, children[2]);
    supervisor.handleWorkerReady(children[2]);
    supervisor.adoptActiveChild();
    supervisor.handleWorkerProcessError(children[2], new Error("stream fault"));
    const afterTermination = [
      [-children[0].pid, "SIGKILL"],
      [-children[1].pid, "SIGKILL"],
      [-children[2].pid, "SIGKILL"]
    ];
    assert.deepEqual(signals, afterTermination);
    supervisor.handleWorkerExit(children[2], null, "SIGKILL");
    assert.deepEqual(
      signals,
      afterTermination,
      "a supervisor-initiated termination must not be followed by a second group signal"
    );
  });
});

test("a worker's exit followed by its close signals the exited worker's group exactly once", async (t) => {
  if (await skipWithoutCapability(t, "posix-process-groups")) return;
  const child = createLifecycleChild(99_999_910, []);
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: () => {},
    eventWriter: () => {},
    workerSpawner: () => child as never,
    timerScheduler: () => ({ unref() { return this; } }) as unknown as NodeJS.Timeout,
    timerClearer: () => {}
  } as never) as unknown as Harness;
  supervisor.spawnsProcessGroupLeaders = true;

  withRecordedProcessKill(t, (signals) => {
    supervisor.spawnWorker();
    supervisor.handleWorkerReady(child);
    // Node emits both for one process: "exit" when it ends, "close" once its
    // stdio streams have closed too. Both are bound to the exit handler.
    (child as unknown as EventEmitter).emit("exit", 1, null);
    (child as unknown as EventEmitter).emit("close", 1, null);
    assert.deepEqual(signals, [[-child.pid, "SIGKILL"]]);
  });
});

function legacyInitialize(id: number): JSONRPCRequest {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "supervisor-state-test", version: "1.0.0" }
    }
  } as JSONRPCRequest;
}

function legacyInitializeResult(id: number): JSONRPCMessage {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "supervisor-state-fixture", version: "1.0.0" }
    }
  } as JSONRPCMessage;
}

/**
 * Only the era-neutral discover prefix of an INITIAL initialize may be released
 * ahead of the handshake. A re-initialize after a completed handshake must
 * overtake nothing: the queue behind it stays gated until the initialization
 * response, so no ordinary request reaches an un-handshaken worker first.
 */
test("re-initialize after a completed handshake is forwarded before the requests queued behind it", () => {
  let now = 0;
  const timers: FakeScheduledTimer[] = [];
  const childWrites: string[][] = [[], []];
  const children = childWrites.map((writes, index) => createLifecycleChild(99_200_000 + index, writes));
  let spawnIndex = 0;
  const supervisor = new StdioSupervisor({
    entryFile: "fixture.ts",
    clientWriter: () => {},
    eventWriter: () => {},
    monotonicNow: () => now,
    workerSpawner: () => children[spawnIndex++] as never,
    treeTerminator: () => true,
    timerScheduler: (callback, delayMs) => {
      const timer = {
        at: now + delayMs,
        callback,
        cleared: false,
        unref() { return this; }
      } as unknown as FakeScheduledTimer;
      timers.push(timer);
      return timer;
    },
    timerClearer: (timer) => { (timer as FakeScheduledTimer).cleared = true; }
  } as never) as unknown as Harness;
  const methodsOf = (writes: string[]) =>
    writes.map((frame) => /"method":"([^"]+)"/.exec(frame)?.[1] ?? "response");

  supervisor.spawnWorker();
  supervisor.handleClientMessage(legacyInitialize(1));
  supervisor.handleWorkerReady(children[0]);
  supervisor.handleWorkerMessage(children[0], legacyInitializeResult(1));
  supervisor.handleClientMessage({ jsonrpc: "2.0", method: "notifications/initialized" } as JSONRPCMessage);
  assert.equal(supervisor.clientInitialized, true, "the first handshake must complete");

  // The worker dies; ordinary calls queue, and only THEN does the client
  // re-send initialize for the replacement generation.
  supervisor.handleWorkerExit(children[0], 1, null);
  supervisor.handleClientMessage(call(2, "list-versions"));
  supervisor.handleClientMessage(call(3, "list-versions"));
  assert.equal(supervisor.queuedRequests.length, 2, "both calls must queue while the worker is down");
  supervisor.handleClientMessage(legacyInitialize(9));

  const retry = timers.find((timer) => timer.at === 100 && !timer.cleared);
  assert.ok(retry, "restart retry timer must be armed");
  now = 100;
  retry.callback();
  assert.equal(supervisor.child, children[1]);
  supervisor.handleWorkerReady(children[1]);

  assert.deepEqual(
    methodsOf(childWrites[1]),
    ["initialize"],
    "nothing queued may overtake a re-initialize on the replacement worker"
  );

  supervisor.handleWorkerMessage(children[1], legacyInitializeResult(9));
  assert.deepEqual(
    methodsOf(childWrites[1]),
    ["initialize", "tools/call", "tools/call"],
    "the initialization response releases the queued calls"
  );
  assert.equal(childWrites[1][1]?.includes('"id":2'), true, "client arrival order is preserved after the handshake");
  assert.equal(childWrites[1][2]?.includes('"id":3'), true);
});
