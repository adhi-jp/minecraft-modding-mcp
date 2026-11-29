import assert from "node:assert/strict";
import test from "node:test";

import { contentBytes, parseSkillFrontmatter } from "../helpers/bundled-skills-oracle.ts";

test("the skills oracle reads quoted, folded, literal, and continued frontmatter scalars", () => {
  const markdown = [
    "---",
    "# Metadata for the NBT audit skill",
    "name: nbt-audit",
    "description: >-",
    "  Inspect saved NBT",
    "  before writing changes.",
    "",
    "  Preserve unknown tags.",
    "",
    "license: 'The author''s permit'",
    "compatibility: Supports local saves",
    "  and extracted world folders. # Compatibility note",
    'title: "NBT \\u2192 \\"SNBT\\""',
    "notes: |",
    "  Open the world first.",
    "",
    "  Keep a backup.",
    "",
    "---",
    "# NBT audit",
    "name: this is part of the body",
    ""
  ].join("\r\n");

  assert.deepEqual(parseSkillFrontmatter(markdown), {
    name: "nbt-audit",
    description: "Inspect saved NBT before writing changes.\nPreserve unknown tags.",
    license: "The author's permit",
    compatibility: "Supports local saves and extracted world folders.",
    title: 'NBT → "SNBT"',
    notes: "Open the world first.\n\nKeep a backup.\n"
  });
});

for (const [label, markdown, reason] of [
  ["a missing opening delimiter", "# NBT audit\n---\nname: nbt-audit\n---\n", /does not begin with a --- line/],
  ["a missing closing delimiter", "---\nname: nbt-audit\n", /has no closing --- line/],
  ["a malformed mapping line", "---\nname nbt-audit\n---\n", /unsupported frontmatter line: name nbt-audit/],
  ["a duplicate key", "---\nname: nbt-audit\nname: other-skill\n---\n", /duplicate frontmatter key name/],
  ["an unterminated quote", "---\nname: 'nbt-audit\n---\n", /unterminated single-quoted value for name/],
  ["a nested mapping", "---\nmetadata:\n  author: Steve\n---\n", /frontmatter key metadata has no scalar value/],
  ["an inline sequence", "---\nmetadata: [nbt, snbt]\n---\n", /unsupported frontmatter value for metadata/],
  ["a keep-chomping block", "---\ndescription: |+\n  Inspect NBT.\n---\n", /unsupported keep-chomping block scalar for description/]
] as const) {
  test(`the skills oracle rejects ${label}`, () => {
    assert.throws(() => parseSkillFrontmatter(markdown), reason);
  });
}

test("the skills oracle extracts UTF-8 text and binary resource bytes", () => {
  assert.deepEqual(contentBytes({ text: "é" }), Buffer.from([0xc3, 0xa9]));
  assert.deepEqual(contentBytes({ blob: "AP8Q" }), Buffer.from([0x00, 0xff, 0x10]));
});

test("the skills oracle rejects a resource with no text or base64 blob", () => {
  assert.throws(() => contentBytes({ text: null, blob: 17 }), /resource content carries neither text nor blob/);
});
