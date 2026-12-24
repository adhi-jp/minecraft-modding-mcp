import assert from "node:assert/strict";
import test from "node:test";

import { parseAccessTransformer } from "../../src/access-transformer-parser.ts";
import { parseAccessWidener } from "../../src/access-widener-parser.ts";
import { validateParsedAccessTransformer, validateParsedAccessWidener } from "../../src/mixin/access-validators.ts";
import { makeTargetMembers } from "../helpers/mixin-validator-fixtures.ts";

test("an AW method entry missing its descriptor makes the file invalid, not valid:true/total:0", () => {
  const parsed = parseAccessWidener(
    ["accessWidener v2 intermediary", "accessible method net/minecraft/server/MinecraftServer tick"].join("\n")
  );
  assert.equal(parsed.entries.length, 0, "the malformed entry must still be dropped from entries");
  const result = validateParsedAccessWidener(parsed, new Map(), []);
  assert.equal(result.summary.total, 0);
  assert.equal(
    result.valid,
    false,
    "an entry the parser had to reject must force the verdict invalid, not silently pass as valid:true/total:0"
  );
  assert.ok(
    result.warnings.some((w) => /line 2/i.test(w) && /descriptor/i.test(w)),
    `expected a line+reason warning, got: ${JSON.stringify(result.warnings)}`
  );
});

test("an AT file whose only line is bare 'public' makes the file invalid, not valid:true/total:0", () => {
  const parsed = parseAccessTransformer("public");
  assert.equal(parsed.entries.length, 0, "the malformed entry must still be dropped from entries");
  const result = validateParsedAccessTransformer(parsed, new Map(), []);
  assert.equal(result.summary.total, 0);
  assert.equal(
    result.valid,
    false,
    "an entry the parser had to reject must force the verdict invalid, not silently pass as valid:true/total:0"
  );
  assert.ok(
    result.warnings.some((w) => /line 1/i.test(w)),
    `expected a line+reason warning, got: ${JSON.stringify(result.warnings)}`
  );
});

test("an AW file with a missing/malformed header makes the file invalid, naming line 1 and the rule", () => {
  const parsed = parseAccessWidener("accessible class example/Target");
  assert.equal(parsed.headerVersion, "", "the header must not be recognized when the first line isn't an accessWidener header");
  const result = validateParsedAccessWidener(parsed, new Map(), []);
  assert.equal(result.entries.length, 0);
  assert.equal(
    result.valid,
    false,
    "a missing/malformed accessWidener header must force the verdict invalid, not silently pass as valid:true/total:0"
  );
  assert.ok(
    result.warnings.some((w) => /line 1/i.test(w) && /header/i.test(w)),
    `expected a line+rule warning naming the header, got: ${JSON.stringify(result.warnings)}`
  );
});

test("validateAccessWidener reports a classTweaker file as an unsupported format, not an invalid accessWidener", async () => {
  const { validateAccessWidener } = await import("../../src/source/access-validate.ts");
  for (const header of ["classTweaker v1 official", "classTweaker v2 named"]) {
    await assert.rejects(
      validateAccessWidener({} as never, {
        version: "1.21.10",
        content: `# comment\n\n${header}\naccessible class net/minecraft/server/MinecraftServer\n`
      }),
      (error: { code?: string; message?: string; details?: Record<string, unknown> }) => {
        assert.equal(error.code, "ERR_INVALID_INPUT");
        assert.match(error.message ?? "", /classTweaker format is not supported/);
        assert.ok((error.message ?? "").includes(header), error.message);
        assert.doesNotMatch(error.message ?? "", /missing|expected accessWidener header/i);
        assert.equal(error.details?.unsupportedFormat, "classTweaker");
        return true;
      }
    );
  }
});

test("wideners and transformers suggest the target's longer field and method names", () => {
  const className = "example.Target";
  const targets = new Map([[className, makeTargetMembers(className, {
    methods: ["heal", "hurtServer"], fields: ["litTimeRemaining"]
  })]]);
  const aw = parseAccessWidener("accessWidener v2 named\naccessible field example/Target litTime I\naccessible method example/Target hurt ()V");
  const at = parseAccessTransformer("public example.Target litTime\npublic example.Target hurt()V");
  for (const result of [validateParsedAccessWidener(aw, targets, []), validateParsedAccessTransformer(at, targets, [])]) {
    assert.deepEqual(result.entries.map(entry => entry.suggestions), [["litTimeRemaining"], ["hurtServer", "heal"]]);
  }
});

test("a widener suggests only the longest field prefix for a typo", () => {
  const className = "example.Target";
  const targets = new Map([[className, makeTargetMembers(className, { fields: ["Entity", "EntityType"] })]]);
  const aw = parseAccessWidener("accessWidener v2 named\naccessible field example/Target EntityTypes I");
  assert.deepEqual(validateParsedAccessWidener(aw, targets, []).entries[0].suggestions, ["EntityType"]);
});

test("a widener suggests declared descriptors for wrong types and names for typos", () => {
  const className = "example.Target";
  const member = (name: string, jvmDescriptor: string) => ({
    name, jvmDescriptor, ownerFqn: className, javaSignature: "", accessFlags: 1, isSynthetic: false
  });
  const parsed = parseAccessWidener([
    "accessWidener v2 named",
    "accessible method example/Target tick (D)V",
    "accessible method example/Target <init> ()V",
    "accessible field example/Target count J",
    "accessible method example/Target tik ()V",
    "accessible field example/Target cont I"
  ].join("\n"));
  const result = validateParsedAccessWidener(parsed, new Map([[className, {
    className,
    constructors: [member("<init>", "(I)V")],
    methods: [member("tick", "()V"), member("tick", "(I)V")],
    fields: [member("count", "I")]
  }]]), [], { includeRuntimeEvidence: true });

  assert.equal(result.valid, false);
  assert.deepEqual(result.summary, { total: 5, valid: 0, invalid: 5 });
  assert.ok(result.entries.every(entry => !entry.valid && entry.resolvedInRuntime === false));
  assert.deepEqual(result.entries.map(entry => entry.suggestions), [["()V", "(I)V"], ["(I)V"], ["I"], ["tick", "tick"], ["count"]]);
  const [method, ctor, field, typo, fieldTypo] = result.entries;
  assert.match(method.issue!, /exists in "example.Target" but no overload matches descriptor \(D\)V \(available: \(\)V, \(I\)V\)/);
  assert.match(ctor.issue!, /<init>.*no overload matches descriptor \(\)V/);
  assert.match(field.issue!, /Field "count".*example.Target.*descriptor.*J.*I/);
  assert.doesNotMatch(field.issue!, /overload|not found/);
  assert.equal(typo.issue, 'Method "tik" not found in class "example.Target".');
  assert.equal(fieldTypo.issue, 'Field "cont" not found in class "example.Target".');
});
