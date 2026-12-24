import { consumeFieldType, isValidMethodDescriptor } from "./mapping/lookup.js";

export type MemberInstruction = {
  kind: "method" | "field";
  opcode?: number;
  owner: string;
  name: string;
  descriptor: string;
};

export type ReadInstructions = (name: string, descriptor: string) => MemberInstruction[] | undefined;

const widths = new Uint8Array(0xca).fill(1);
for (const op of [0x10, 0x12, 0xa9, 0xbc]) widths[op] = 2;
widths.fill(2, 0x15, 0x1a).fill(2, 0x36, 0x3b);
for (const op of [0x11, 0x13, 0x14, 0x84, 0xbb, 0xbd, 0xc0, 0xc1, 0xc6, 0xc7]) widths[op] = 3;
widths.fill(3, 0x99, 0xa9).fill(3, 0xb2, 0xb9);
widths[0xc5] = 4;
for (const op of [0xb9, 0xba, 0xc8, 0xc9]) widths[op] = 5;

function instructionEnd(code: Buffer, pc: number): number {
  const op = code[pc];
  if (op === 0xc4) {
    const wide = code[pc + 1];
    if (wide === 0x84) return pc + 6;
    if ((wide >= 0x15 && wide <= 0x19) || (wide >= 0x36 && wide <= 0x3a) || wide === 0xa9) return pc + 4;
    return -1;
  }
  if (op === 0xaa || op === 0xab) {
    // Padding aligns the default offset relative to the start of the instruction stream.
    const aligned = (pc + 4) & ~3;
    const first = code.readInt32BE(aligned + 4);
    if (op === 0xab) return first < 0 ? -1 : aligned + 8 + 8 * first;
    const high = code.readInt32BE(aligned + 8);
    return high < first ? -1 : aligned + 12 + 4 * (high - first + 1);
  }
  return op >= widths.length ? -1 : pc + widths[op];
}

/** A malformed Code attribute gives no evidence of absence, even after a valid prefix. */
export function decodeInstructions(
  body: Buffer,
  resolve: (index: number, opcode: number) => MemberInstruction | undefined
): MemberInstruction[] | undefined {
  try {
    const length = body.readUInt32BE(4);
    if (length === 0 || length > 65535 || length + 12 > body.length) return;
    const code = body.subarray(8, 8 + length);
    let offset = 10 + length + 8 * body.readUInt16BE(8 + length);
    const attributes = body.readUInt16BE(offset);
    offset += 2;
    for (let i = 0; i < attributes; i++) offset += 6 + body.readUInt32BE(offset + 2);
    if (offset !== body.length) return;

    const result: MemberInstruction[] = [];
    for (let pc = 0; pc < length;) {
      const next = instructionEnd(code, pc);
      if (next <= pc || next > length) return;
      const op = code[pc];
      if (op >= 0xb2 && op <= 0xb9) {
        const ref = resolve(code.readUInt16BE(pc + 1), op);
        if (!ref?.owner || !ref.name) return;
        if (ref.kind === "method" ? !isValidMethodDescriptor(ref.descriptor)
          : consumeFieldType(ref.descriptor, 0, false) !== ref.descriptor.length) return;
        result.push(ref);
      }
      pc = next;
    }
    return result;
  } catch {
    return;
  }
}
