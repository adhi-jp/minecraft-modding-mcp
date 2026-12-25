import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseMixinSource } from "../../src/mixin-parser.ts";
import { validateParsedMixin } from "../../src/mixin-validator.ts";
import { checkPoints } from "../../src/mixin/injection-points.ts";
import { SourceService } from "../../src/source-service.ts";
import { buildClassFile, code } from "../helpers/classfile.ts";
import { stubClientJarWithMappings } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "mixin-points-"));
  const service = new SourceService(buildTestConfig(root));
  t.after(async () => {
    service.db.close();
    await rm(root, { recursive: true, force: true });
  });
  const jarPath = join(root, "game.jar");
  const call = code(({ member }) => [...member(0xb6, "pkg/Child", "run", "(I)V"),
    ...member(0xb6, "pkg/Child", "read", "()I"),
    ...member(0xb2, "pkg/Child", "flag", "Z"), 0xb1]);
  const empty = code(() => [0xb1]);
  await createJar(jarPath, Object.fromEntries(["A", "B", "pkg/ui/Outer$Panel$1"].map(name => [name + ".class", buildClassFile({
    internalName: name, methods: [
      { name: "one", descriptor: name === "A" ? "(I)V" : "(J)V", attributes: [name === "A" ? empty : call] },
      { name: "two", descriptor: "(J)V", attributes: [call] },
      ...["first", "second", "third", "fourth", "fifth"].map((caller, i) => ({
        name: caller, descriptor: "()V", attributes: [code(({ member }) => [
          ...member(0xb6, "pkg/Child", "shared", "()V"), ...member(0xb6, "pkg/Child", "shared", "()V"),
          ...(i < 2 ? member(0xb4, "pkg/Child", "sharedField", "I") : []), 0xb1
        ])]
      })),
      { name: "fields", descriptor: "(J)V", attributes: [code(({ member }) => [
        ...[178, 179, 180, 181].flatMap(op => member(op, "pkg/Owner", "field" + op, "I")), 0xb1
      ])] },
      { name: "create", descriptor: "(J)V", attributes: [code(({ member }) => [
        ...Array.from({ length: 10 }, (_, i) => member(0xb7, "pkg/Other" + i, "<init>", "()V")).flat(),
        ...Array.from({ length: 8 }, (_, i) => member(0xb7, "pkg/Child", "<init>", `(${"I".repeat(i)})V`)).flat(),
        0xb1
      ])] },
      { name: "broken", descriptor: "()V", attributes: [code(() => [0xb8])] },
      { name: "lambda$one$0", descriptor: "()V", accessFlags: 0x1000,
        attributes: [code(({ member }) => [...member(0xb8, "pkg/Other", "inside", "()V"), 0xb1])] }
    ]
  })])));
  await stubClientJarWithMappings(service, "1.21", jarPath);
  return async (at: string, method = '"two"', options = "", annotation = "Inject", prefix = "",
    targets = "A.class", parameters = "long v, CallbackInfo ci") => {
    const source = `@Mixin(${targets})
class M {
  ${prefix}
  @${annotation}(method = ${method}, at = ${at}${options})
  void handler(${parameters}) {}
}`;
    const output = await service.validateMixin({
      version: "1.21", mapping: "obfuscated", input: { mode: "inline", source }
    });
    assert.ok(output.results[0].result, output.results[0].error);
    return output.results[0].result!;
  };
}

const point = (target: string, value = "INVOKE", extra = "") =>
  `@At(value = "${value}", target = "${target}"${extra})`;

for (const [opcode, name] of [[178, "GETSTATIC"], [179, "PUTSTATIC"], [180, "GETFIELD"], [181, "PUTFIELD"]] as const) {
  test(`FIELD can require ${name} by constant or number`, async t => {
    const run = await fixture(t);
    for (const value of [`Opcodes.${name}`, `org.objectweb.asm.Opcodes.${name}`, String(opcode)]) {
      const field = (n: number) => run(point(`Lpkg/Owner;field${n}:I`, "FIELD", `, opcode = ${value}`), '"fields"');
      const match = await field(opcode);
      assert.deepEqual(match.issues, []);
      assert.equal(match.unchecked, undefined);
      const miss = await field(opcode ^ 1);
      assert.equal(miss.issues[0]?.kind, "injection-point-not-found", value);
      assert.match(miss.issues[0].message, /opcode/i);
      assert.equal(miss.unchecked, undefined);
    }
  });
}

for (const [at, options = ""] of [
  [point("flag", "FIELD", ", opcode = UNKNOWN")],
  [point("run(I)V", "INVOKE_ASSIGN")],
  [point("run", "INVOKE", ', args = {"log=true"}')],
  [point("flag", "FIELD", ', args = "array=get"')],
  ...["RETURN", "TAIL", "INVOKE"].flatMap(value => [
    [`@At(value="${value}", ordinal=1)`],
    [`@At(value="${value}", slice="body")`],
    [`@At("${value}")`, ', slice=@Slice(from=@At("HEAD"))']
  ])
]) {
  test(`one unchecked point for ${at}${options}`, async t => {
    const run = await fixture(t);
    const result = await run(at, undefined, options);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.unchecked, { injectionPoints: 1 });
  });
}

test("constructor suggestions prefer the requested owner and keep the message short", async t => {
  const run = await fixture(t);
  const issue = (await run(point("Lpkg/Child;<init>(Z)V"), '"create"')).issues[0];
  const choices = Array.from({ length: 5 }, (_, i) => `Lpkg/Child;<init>(${"I".repeat(i)})V`);
  assert.deepEqual(issue.suggestions, choices);
  for (const [index, choice] of choices.entries()) {
    assert.equal(issue.message.split(choice).length - 1, index < 3 ? 1 : 0);
  }
  assert.doesNotMatch(issue.message, /pkg\/Other/);
  const fallback = (await run(point("Lpkg/Missing;<init>(Z)V"), '"create"')).issues[0];
  assert.deepEqual(fallback.suggestions, choices.map((_, i) => `Lpkg/Other${i};<init>()V`));
});

test("a call found elsewhere identifies the containing method or lambda as a method selector", async t => {
  const run = await fixture(t);
  const [moved] = (await run(point("run"), '"one"', "", "Redirect")).issues;
  assert.match(moved.message, /two.*contains.*call/i);
  assert.match(moved.message, /method\s*=\s*"two\(J\)V"/);
  const [inside] = (await run(point("inside"), '"one"', "", "Redirect")).issues;
  assert.match(inside.message, /call.*moved.*lambda/i);
  assert.match(inside.message, /no mapped name/i);
  assert.match(inside.message, /method\s*=\s*"lambda\$one\$0/);
});

test("multiple callers are listed once per method with up to three selectors and the remaining count", async t => {
  const run = await fixture(t);
  const [call] = (await run(point("shared"))).issues;
  assert.equal(call.kind, "injection-point-not-found");
  assert.match(call.message, /first\(\)V.*second\(\)V.*third\(\)V.*2 more/);
  assert.doesNotMatch(call.message, /fourth|fifth|Select it/);
  const [field] = (await run(point("sharedField", "FIELD"))).issues;
  assert.match(field.message, /first\(\)V.*second\(\)V/);
  assert.doesNotMatch(field.message, /third|more|Select it/);
});

test("a selected caller suggests its own descriptor and searches elsewhere only for an exact match", async () => {
  const methods = ["first", "second"].map(name => ({
    ownerFqn: "A", name, jvmDescriptor: "()V", javaSignature: `void ${name}()`, accessFlags: 1, isSynthetic: false
  }));
  const run = (otherDescriptor: string) => checkPoints({
    injector: {
      annotation: "Inject", line: 1, selectors: ["first"], incomplete: false, optionalPoint: false,
      points: [{ value: "INVOKE", target: "Lpkg/Child;shared(I)V" }]
    },
    methods: [methods[0]],
    targets: [{ className: "A", methods, constructors: [], fields: [] }]
  }, {
    runtimeName: method => method.name,
    read: async method => [{
      kind: "method", owner: "pkg/Child", name: "shared", descriptor: method === methods[0] ? "()V" : otherDescriptor
    }],
    async translate(ref) {
      assert.notEqual(ref.descriptor, "(J)V", "a different overload in another method needs no translation");
      return ref;
    }
  });
  const local = await run("(J)V");
  assert.ok(typeof local === "object");
  assert.deepEqual(local.suggestions, ["Lpkg/Child;shared()V"]);
  assert.match(local.message, /Check Lpkg\/Child;shared\(\)V\.$/);
  const exact = await run("(I)V");
  assert.ok(typeof exact === "object");
  assert.match(exact.message, /Method A\.second contains this call\. Select it with method = "second\(\)V"\.$/);
});

test("other callers of a different overload are limited to three and give way to an exact match", async t => {
  const run = await fixture(t);
  const stale = point("Lpkg/Child;shared(I)V");
  const [miss] = (await run(stale)).issues;
  assert.match(miss.message, /first\(\)V.*shared\(\)V.*second\(\)V.*third\(\)V.*2 more/);
  assert.doesNotMatch(miss.message, /fourth|fifth|Select it/);
  const [exact] = (await run(`{${stale}, ${point("Lpkg/Other;inside()V")}}`)).issues;
  assert.match(exact.message, /moved into the lambda body/);
  assert.doesNotMatch(exact.message, /first|shared\(\)V/);
  for (const target of ["Lpkg/Other;shared(I)V", "Lpkg/Child;(Z)V", "Lpkg/Child;absent"]) {
    const [issue] = (await run(point(target))).issues;
    assert.doesNotMatch(issue.message, /first|shared\(\)V/);
  }
});

test("a method selector with a dotted owner still checks its descriptor, handler and instruction targets", async t => {
  const run = await fixture(t);
  const target = 'targets = "pkg.ui.Outer$Panel$1"';
  for (const method of ['"pkg/ui/Outer$Panel$1.two(J)V"', '"pkg.ui.Outer$Panel$1.two(J)V"', '"Lpkg/ui/Outer$Panel$1;two(J)V"']) {
    for (const at of [point("pkg/Child.run(I)V"), point("pkg.Child.flag:Z", "FIELD")]) {
      const result = await run(at, method, "", "Inject", "", target);
      assert.deepEqual(result.issues, []);
      assert.equal(result.unchecked, undefined);
    }
  }
  const wrong = await run(point("run"), '"pkg/ui/Outer$Panel$1.two(I)V"', "", "Inject", "", target);
  assert.deepEqual(wrong.issues.map(issue => issue.kind), ["descriptor-mismatch"]);
});

test("only an explicit zero requirement makes an absent injector method or overload optional", async t => {
  const run = await fixture(t);
  const optional = await run('@At("HEAD")', '{"absent", "two(Z)V"}', ", require = 0");
  assert.equal(optional.validationStatus, "partial");
  assert.equal(optional.valid, true);
  assert.deepEqual(optional.issues.map(issue => [issue.kind, issue.severity]), [
    ["method-not-found", "warning"], ["descriptor-mismatch", "warning"]
  ]);
  for (const issue of optional.issues) {
    assert.match(issue.message, /require\s*=\s*0.*(?:does nothing|skipped|no effect)/i);
  }
  for (const options of ["", ", require = 1", ", remap = false"]) {
    const required = await run('@At("HEAD")', '"absent"', options, "Redirect", '@Group(name="g")');
    assert.equal(required.issues[0]?.severity, "error");
  }
});

test("partial member references compare only stated parts including the instruction owner", async t => {
  const run = await fixture(t);
  for (const [target, kind] of [["run", "INVOKE"], ["read()I", "INVOKE_ASSIGN"], ["Lpkg/Child;", "INVOKE_ASSIGN"], ["(I)V", "INVOKE"],
    ["Lpkg/Child;run", "INVOKE"], ["Lpkg/Child;flag:Z", "FIELD"], ["flag", "FIELD"], [":Z", "FIELD"]]) {
    const result = await run(point(target, kind));
    assert.deepEqual(result.issues, [], target);
    assert.equal(result.unchecked, undefined, target);
  }
  for (const [target, kind] of [["run()V", "INVOKE_ASSIGN"], ["Lpkg/Base;run(I)V", "INVOKE"],
    ["flag:I", "FIELD"], ["Lpkg/Base;flag:Z", "FIELD"], ["flag", "INVOKE"]]) {
    const result = await run(point(target, kind), undefined, "", "WrapOperation");
    assert.equal(result.issues[0]?.kind, "injection-point-not-found", target);
    assert.deepEqual(result.unchecked, { handlerParameters: 1 });
  }
});

test("arrays and multiple owners accept a match anywhere, but a lambda is a separate method", async t => {
  const run = await fixture(t);
  const moved = await run(point("run"), '"one"', "", "Redirect");
  assert.match(moved.issues[0].message, /method = "two\(J\)V"/);
  assert.equal(moved.issues[0].suggestions, undefined);
  const inside = await run(point("inside"), '"one"');
  const miss = inside.issues.find(issue => issue.kind === "injection-point-not-found");
  assert.ok(miss);
  assert.equal(miss.suggestions, undefined);
  for (const result of [
    await run(point("run"), '{"one", "two"}'),
    await run(`{${point("none")}, ${point("run")}}`),
    await run(`{${point("none")}, @At("HEAD")}`)
  ]) {
    assert.deepEqual(result.issues, []);
    assert.equal(result.unchecked, undefined);
  }
  const both = await run(point("run"), '"one"', "", "Inject", "", "{A.class, B.class}");
  assert.deepEqual(both.issues, []);
  assert.equal(both.unchecked, undefined);
  const neither = await run(point("absent"), '"one"', "", "Inject", "", "{A.class, B.class}");
  assert.deepEqual(neither.issues.map(issue => issue.kind), ["injection-point-not-found"]);
  const lambda = await run(point("inside"), '"lambda$one$0"', "", "Redirect");
  assert.deepEqual(lambda.issues, []);
  const absent = await run(`{${point("missing")}, ${point("other")}}`);
  assert.equal(absent.issues[0]?.kind, "injection-point-not-found");
});

test("a required injection needs one method that accepts both its handler and its point", async t => {
  const run = await fixture(t);
  const check = (at: string, options: string, parameters: string) =>
    run(at, '{"one(I)V", "two(J)V"}', options, "Inject", "", "A.class", parameters);
  for (const at of [point("run(I)V"), point("flag:Z", "FIELD")]) {
    const disjoint = await check(at, ", require = 1", "int v, CallbackInfo ci");
    assert.deepEqual(disjoint.issues.map(issue => issue.kind), ["handler-parameters-mismatch"]);
    assert.match(disjoint.issues[0].message, /No selected method.*handler.*injection point/i);
    assert.equal(disjoint.unchecked, undefined);

    const match = await check(at, ", require = 1", "long v, CallbackInfo ci");
    assert.deepEqual(match.issues, []);
    assert.equal(match.unchecked, undefined);

    const unknownRequirement = await check(at, "", "int v, CallbackInfo ci");
    assert.deepEqual(unknownRequirement.issues, []);
    assert.deepEqual(unknownRequirement.unchecked, { injectionPoints: 1 });
  }
  const restricted = await check(point("run(I)V", "INVOKE", ", ordinal = 0"), ", require = 1", "int v, CallbackInfo ci");
  assert.deepEqual(restricted.issues, []);
  assert.deepEqual(restricted.unchecked, { injectionPoints: 1 });
});

test("optional, ambiguous, restricted and unreadable points cannot prove a missing injection", async t => {
  const run = await fixture(t);
  for (const result of [
    await run(point("gone"), undefined, ", require = 0"),
    await run(point("gone"), undefined, "", "Inject", '@Group(name="g")'),
    await run(point("gone"), undefined, ", remap = false"),
    await run(point("gone"), undefined, "", "Inject", "", "value=A.class, remap=false"),
    await run(point("gone", "INVOKE", ", remap = false")),
    await run(point("/run.*/")), await run(point("@Desc(id)")), await run(point("run(III")),
    await run('@At(value="INVOKE", target=UNKNOWN)'),
    await run('@At(value="INVOKE", desc=@Desc("target"))'),
    await run(point("run", "INVOKE", ", ordinal = 0")),
    await run(point("run"), undefined, ', slice = @Slice(from = @At("HEAD"))'),
    await run(`{${point("gone")}, @At("NEW")}`),
    await run(point("gone"), '{"broken", "two"}')
  ]) {
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.unchecked, { injectionPoints: 1 });
  }
  for (const method of ['"name=/run.*/"', '"@Desc(id)"']) {
    const dynamic = await run(point("gone"), method);
    assert.deepEqual(dynamic.issues, []);
    assert.deepEqual(dynamic.unchecked, { injectionPoints: 1, handlerParameters: 1 });
  }
  const absent = await run(point("gone", "INVOKE", ", ordinal = 2"));
  assert.equal(absent.issues[0]?.kind, "injection-point-not-found");
});

test("unreadable selectors and unsupported point arrays count once per injector", () => {
  const parsed = parseMixinSource(`@Mixin(A.class)
class M {
  @Inject(method = Other.NAME, at = @At(value="INVOKE", target="x"))
  void h(CallbackInfo ci) {}
  @Inject(target = @Desc("tick"), at = @At("HEAD"))
  void i(CallbackInfo ci) {}
  @ModifyExpressionValue(method = {"one", "two"}, at = {@At("NEW"), @At("LOAD")})
  int j(int x) { return x; }
}`);
  assert.deepEqual(validateParsedMixin(parsed, new Map(), []).unchecked, { injectionPoints: 2, handlerParameters: 3 });
});
