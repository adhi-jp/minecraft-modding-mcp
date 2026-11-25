import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import test from "node:test";

import { observeWireSession, waitFor } from "../helpers/stdio-wire-session.ts";

function wireFixture() {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough()
  });
  return { child, session: observeWireSession(child) };
}

test("the stdio wire session decodes a UTF-8 character split between stdout chunks", () => {
  const { child, session } = wireFixture();
  const payload = Buffer.from('{"id":1,"text":"雪"}\n');
  const splitAt = payload.indexOf("雪") + 2;

  child.stdout.write(payload.subarray(0, splitAt));
  child.stdout.end(payload.subarray(splitAt));

  assert.deepEqual(session.frames, [{ id: 1, text: "雪" }]);
});

for (const exit of [{ code: 12, signal: null }, { code: null, signal: "SIGTERM" }] as const) {
  test(`a wire wait reports an early exit (${exit.signal ?? exit.code}) with stderr`, async () => {
    const { child, session } = wireFixture();
    const ready = waitFor(session.workerReady, 150, "worker readiness", session);
    child.stderr.end("worker-start diagnostic\n");
    child.emit("exit", exit.code, exit.signal);

    await assert.rejects(ready, {
      message: new RegExp(`code=${exit.code}, signal=${exit.signal}.*worker readiness[\\s\\S]*worker-start diagnostic`)
    });
  });
}
