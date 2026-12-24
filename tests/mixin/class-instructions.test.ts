import assert from "node:assert/strict";
import test from "node:test";

import * as explorer from "../../src/minecraft-explorer-service.ts";
import { buildClassFile, code } from "../helpers/classfile.ts";

test("only member instructions at opcode boundaries in the selected body count", () => {
  const bytes = buildClassFile({
    internalName: "Thing",
    methods: [
      { name: "first", descriptor: "()V", attributes: [code(({ member }) => [
        0x11, 0xb6, 0xb2, 0xc4, 0x15, 0x01, 0xb8, 0xc4, 0x84, 0x01, 0xb4, 0, 1,
        0xaa, 0, 0, ...Array(16).fill(0),
        0xab, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, ...Array(8).fill(0),
        ...member(0xb9, "pkg/Base", "run", "()V"),
        ...member(0xb5, "pkg/Thing", "n", "I"), 0xb1
      ])] },
      { name: "first", descriptor: "(I)V", attributes: [code(({ member }) => [
        ...member(0xb8, "pkg/Base", "other", "()V"), 0xb1
      ])] }
    ]
  });
  const read = explorer.readClassInstructions(bytes);
  assert.deepEqual(read("first", "()V"), [
    { kind: "method", owner: "pkg/Base", name: "run", descriptor: "()V" },
    { kind: "field", opcode: 0xb5, owner: "pkg/Thing", name: "n", descriptor: "I" }
  ]);
  assert.equal(read("first", "(J)V"), undefined);
});

test("damaged instructions or code lengths leave a body unknown without losing its neighbors", () => {
  const bad = [[0xff], [0xc4, 0], [0xb8, 0, 0], [0xb2], [0xaa, 0], [0xab, 0, 0, 0, ...Array(8).fill(255)], [0x11, 1]];
  const read = explorer.readClassInstructions(buildClassFile({
    internalName: "Thing",
    methods: [
      ...bad.map((bytes, i) => ({ name: "bad" + i, descriptor: "()V", attributes: [code(() => bytes)] })),
      { name: "badRef", descriptor: "()V", attributes: [code(({ member }) => [
        ...member(0xb6, "pkg/Base", "run", "(Lbad)Z"), 0xb1
      ])] },
      { name: "short", descriptor: "()V", attributes: [{ name: "Code", info: Buffer.from([0,0,0,0,0,0,0,20]) }] },
      { name: "ok", descriptor: "()V", attributes: [code(() => [0xb1])] }
    ]
  }));
  for (const name of ["short", "badRef", ...bad.map((_, i) => "bad" + i)]) assert.equal(read(name, "()V"), undefined);
  assert.deepEqual(read("ok", "()V"), []);
});
