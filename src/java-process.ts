import { spawn } from "node:child_process";

import { createError, ERROR_CODES } from "./errors.js";
import { normalizePathForHost } from "./path-converter.js";

// Limit of ONE `java -version` attempt. A loaded machine can take several
// seconds to start a JVM, so a short limit reports installed Java as missing.
const JAVA_CHECK_TIMEOUT_MS = 10_000;
export const MAX_STDIO_SNAPSHOT = 6_240;
// How long to wait after SIGTERM before escalating to SIGKILL on a timed-out
// Java process. This is a single leaf process (not a process tree — the
// supervisor's tree-termination path is a separate concern), so a direct
// SIGKILL here is the sanctioned escalation, not a workaround.
export const JAVA_PROCESS_KILL_GRACE_MS = 3_000;

let javaAvailabilitySpawn: typeof spawn = spawn;
let javaAvailabilityPromise: Promise<void> | undefined;

// One Java subprocess runs at a time process-wide: a decompile of a Minecraft
// jar alone takes gigabytes of memory and most cores, so a second one at the
// same moment finishes no sooner and can exhaust the machine. Each request
// waits for the request queued before it to give the slot back.
let javaProcessSlot: Promise<void> = Promise.resolve();

/**
 * Waits for the process-wide Java slot and resolves with the function that
 * gives it back. A caller that spawns `java` itself, instead of through
 * {@link runJavaProcess}, takes it before spawning and gives it back once the
 * child has exited or never started; giving it back twice is harmless.
 */
export function takeJavaProcessSlot(): Promise<() => void> {
  const previousHolder = javaProcessSlot;
  let giveBack!: () => void;
  javaProcessSlot = new Promise<void>((resolve) => {
    giveBack = resolve;
  });
  return previousHolder.then(() => giveBack);
}

export interface JavaProcessOptions {
  jarPath: string;
  args: string[];
  timeoutMs?: number;
  maxMemoryMb?: number;
  normalizePathArgs?: boolean;
}

export interface JavaProcessResult {
  exitCode: number;
  stdoutTail: string;
  stderrTail: string;
}

export function limitStdio(text: string): string {
  if (text.length <= MAX_STDIO_SNAPSHOT) {
    return text;
  }
  return text.slice(-MAX_STDIO_SNAPSHOT);
}

export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

export function isOptionArg(value: string): boolean {
  return value.startsWith("-");
}

export function normalizeArgs(args: string[]): string[] {
  return args.map((arg) => {
    if (isOptionArg(arg)) {
      return arg;
    }
    if (isAbsolutePath(arg)) {
      return normalizePathForHost(arg);
    }
    return arg;
  });
}

function probeJavaAvailability(): Promise<void> {
  return new Promise((resolve, reject) => {
    const startAttempt = (isRetry: boolean): void => {
      const proc = javaAvailabilitySpawn("java", ["-version"], { stdio: "ignore" });
      // Set once this attempt has hit its limit, so a late event from the
      // killed process cannot settle or disturb the attempt that replaced it.
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        // The probe has no state to flush. End it even if it ignores SIGTERM.
        proc.kill("SIGKILL");
        if (!isRetry) {
          // A slow start is not proof that Java is missing: try once more.
          // This runs in a timer callback, so a synchronous spawn throw would
          // escape it instead of rejecting the call.
          try {
            startAttempt(true);
          } catch (error) {
            reject(error);
          }
          return;
        }
        reject(
          createError({
            code: ERROR_CODES.JAVA_UNAVAILABLE,
            message: "java was not available within timeout."
          })
        );
      }, JAVA_CHECK_TIMEOUT_MS);

      proc.once("error", () => {
        if (timedOut) {
          return;
        }
        clearTimeout(timer);
        reject(
          createError({
            code: ERROR_CODES.JAVA_UNAVAILABLE,
            message: "java command is not available."
          })
        );
      });

      proc.once("exit", (code) => {
        if (timedOut) {
          return;
        }
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            createError({
              code: ERROR_CODES.JAVA_UNAVAILABLE,
              message: "java -version failed."
            })
          );
          return;
        }
        resolve();
      });
    };
    startAttempt(false);
  });
}

export function assertJavaAvailable(): Promise<void> {
  if (javaAvailabilityPromise) {
    return javaAvailabilityPromise;
  }

  const probePromise = Promise.resolve().then(() => probeJavaAvailability());
  const cachedPromise = probePromise.catch((error: unknown) => {
    if (javaAvailabilityPromise === cachedPromise) {
      javaAvailabilityPromise = undefined;
    }
    throw error;
  });
  javaAvailabilityPromise = cachedPromise;
  return cachedPromise;
}

export function resetJavaAvailabilityCacheForTests(
  spawnHook: typeof spawn = spawn
): void {
  javaAvailabilityPromise = undefined;
  javaAvailabilitySpawn = spawnHook;
}

export async function runJavaProcess(options: JavaProcessOptions): Promise<JavaProcessResult> {
  const giveSlotBack = await takeJavaProcessSlot();
  try {
    return startJavaProcess(options, giveSlotBack);
  } catch (error) {
    giveSlotBack();
    throw error;
  }
}

/**
 * Spawns the process that holds the Java slot. The slot is given back when
 * the child has exited (`close`), or when it never started (`error` without
 * a pid) — not when the timeout rejects, because a timed-out JVM is still
 * running until the kill lands.
 */
function startJavaProcess(options: JavaProcessOptions, giveSlotBack: () => void): Promise<JavaProcessResult> {
  const {
    jarPath,
    args,
    timeoutMs = 120_000,
    maxMemoryMb,
    normalizePathArgs = false
  } = options;

  const jvmArgs: string[] = [];
  if (maxMemoryMb) {
    jvmArgs.push(`-Xmx${maxMemoryMb}m`);
  }

  const normalizedJar = normalizePathArgs ? normalizePathForHost(jarPath) : jarPath;
  const processedArgs = normalizePathArgs ? normalizeArgs(args) : args;

  const spawnArgs = [...jvmArgs, "-jar", normalizedJar, ...processedArgs];

  return new Promise((resolve, reject) => {
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn("java", spawnArgs, {
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      giveSlotBack();
      throw error;
    }

    let stdout = "";
    let stderr = "";
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      proc.kill();
      killTimer = setTimeout(() => {
        // The process ignored SIGTERM past the grace period; escalate to
        // SIGKILL so a hung JVM cannot outlive the timeout indefinitely.
        proc.kill("SIGKILL");
      }, JAVA_PROCESS_KILL_GRACE_MS);
      killTimer.unref();
      reject(
        createError({
          code: ERROR_CODES.JAVA_PROCESS_FAILED,
          message: "Java process timed out.",
          details: {
            jarPath: normalizedJar,
            reason: "timeout",
            timeoutMs,
            stderrTail: limitStdio(stderr)
          }
        })
      );
    }, timeoutMs);

    proc.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      stdout = limitStdio(stdout);
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      stderr = limitStdio(stderr);
    });

    proc.once("error", (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (proc.pid === undefined) {
        giveSlotBack();
      }
      reject(
        createError({
          code: ERROR_CODES.JAVA_PROCESS_FAILED,
          message: "Java process failed to start.",
          details: {
            jarPath: normalizedJar,
            error: error instanceof Error ? error.message : String(error)
          }
        })
      );
    });

    proc.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      giveSlotBack();
      resolve({
        exitCode: code ?? -1,
        stdoutTail: limitStdio(stdout),
        stderrTail: limitStdio(stderr)
      });
    });
  });
}

// Mutable container that lets tests stub the Java subprocess boundary via
// `mock.method(javaRunner, "run", ...)` without rewriting ESM named imports.
export const javaRunner: {
  run: (options: JavaProcessOptions) => Promise<JavaProcessResult>;
  assertAvailable: () => Promise<void>;
} = {
  run: runJavaProcess,
  assertAvailable: assertJavaAvailable
};
