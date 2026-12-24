import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { stubClientJarWithMappings } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

async function fixture(t: test.TestContext, mapped = false) {
  const root = await mkdtemp(join(tmpdir(), "mixin-imports-"));
  const jarPath = join(root, "client.jar");
  const service = new SourceService(buildTestConfig(root));
  t.after(async () => {
    service.db.close();
    await rm(root, { recursive: true, force: true });
  });
  const classes = ["net/minecraft/ui/Panel", "net/minecraft/ui/Panel$Row",
    "net/minecraft/ui/Panel$Row$Cell", "net/minecraft/ui/Item", "com/mojang/data/Item",
    "net/minecraft/ui/collection$Entry", "net/minecraft/ui/value", "example/widget/Panel$Row", "Local"];
  await createJar(jarPath, mapped ? {
    "a.class": buildClassFile({ internalName: "a", fields: [{ name: "b", descriptor: "I" }] })
  } : Object.fromEntries(classes.map(internalName => [internalName + ".class", buildClassFile({
    internalName, methods: [
      { name: "draw", descriptor: "([Lcom/mojang/data/Item;)V" },
      { name: "accept", descriptor: "(Lcom/mojang/data/value;)V" }
    ],
    fields: [{ name: "height", descriptor: "I" }]
  })])));
  await stubClientJarWithMappings(service, "1.21", jarPath, [
    "net.minecraft.ui.Panel$Row -> a:", "    int height -> b"
  ].join("\n"));
  return async (imports: string, target: string, member = "@Shadow int height;") => {
    const source = `${imports}
@Mixin(${target.startsWith("targets =") ? target : target + ".class"})
class M {
  ${member}
}`;
    const output = await service.validateMixin({
      version: "1.21", mapping: mapped ? "mojang" : "obfuscated", explain: true,
      input: { mode: "inline", source }, reportMode: "full"
    });
    const result = output.results[0].result!;
    assert.ok(result, output.results[0].error);
    return result;
  };
}

test("platform and mixin wildcard imports do not make missing targets uncertain", async t => {
  const run = await fixture(t);
  for (const pkg of ["java.util", "javax.annotation", "org.spongepowered.asm.mixin", "com.llamalad7.mixinextras.injector"]) {
    const result = await run(`import ${pkg}.*;`, "Pannell");
    assert.deepEqual(result.issues.map(i => [i.kind, i.confidence]), [["target-not-found", "definite"]], pkg);
  }
});

test("string targets bypass explicit, package and wildcard imports", async t => {
  const run = await fixture(t);
  const imports = "package net.minecraft.ui; import example.mod.*; import net.minecraft.ui.Panel; import com.mojang.data.*;";
  for (const name of ["net/minecraft/ui/Pannell", "Panel", "Item"]) {
    const result = await run(imports, `targets = "${name}"`);
    assert.deepEqual(result.issues.map(i => [i.kind, i.confidence]), [["target-not-found", "definite"]], name);
    assert.equal(result.issues[0].suggestedCall?.params.name, name.includes("/") ? name.replaceAll("/", ".") : undefined);
  }
  const found = await run(imports, 'targets = "net/minecraft/ui/Panel"');
  assert.equal(found.validationStatus, "full");
});

test("the local package wins before wildcard imports for targets and handler types", async t => {
  const run = await fixture(t);
  const imports = "package net.minecraft.ui; import com.mojang.data.*;";
  const local = await run(imports, "Item");
  assert.equal(local.validationStatus, "full");
  assert.equal(local.provenance?.resolutionTrace?.[0].input, "net.minecraft.ui.Item");
  const handler = '@Inject(method="draw", at=@At("HEAD")) void before(Item[] items, CallbackInfo ci) {}';
  assert.equal((await run(imports, "Panel", handler)).issues[0]?.kind, "handler-parameters-mismatch");
  const explicit = await run(imports + " import com.mojang.data.Item;", "Panel", handler);
  assert.equal(explicit.unchecked, undefined);
  assert.deepEqual(explicit.issues, []);
});

test("qualified Minecraft member classes use binary names in the jar", async t => {
  const run = await fixture(t);
  const result = await run("", "net.minecraft.ui.Panel.Row.Cell");
  assert.equal(result.validationStatus, "full");
  assert.equal(result.provenance?.resolutionTrace?.[0].input, "net.minecraft.ui.Panel$Row$Cell");
});

test("external nested targets resolve through either the member or the enclosing import", async t => {
  const run = await fixture(t);
  for (const [imports, target] of [
    ["import example.widget.Panel.Row;", "Row"],
    ["import example.widget.Panel;", "Panel.Row"]
  ]) {
    const result = await run(imports, target);
    assert.equal(result.validationStatus, "full", JSON.stringify(result.issues));
    assert.deepEqual(result.targets, [target]);
    assert.equal(result.summary.membersValidated, 1);
    assert.equal(result.provenance?.resolutionTrace?.[0].input, "example.widget.Panel$Row");
  }
  const missing = await run("import example.widget.Panel;", "Panel.Cell");
  assert.match(missing.issues[0].message, /example\.widget\.Panel\.Cell/);
});

test("uppercase package segments in external imports keep their dots", async t => {
  const run = await fixture(t);
  const result = await run("import com.Mod_A.widgets.Button;", "Button");
  assert.equal(result.issues[0].kind, "validation-incomplete");
  assert.match(result.issues[0].message, /com\.Mod_A\.widgets\.Button/);
  assert.equal(result.provenance?.resolutionTrace?.[0].input, "com.Mod_A.widgets.Button");
});

test("package, enclosing class and local package resolve nested targets to binary names in the jar", async t => {
  const run = await fixture(t);
  for (const [imports, target] of [
    ["import net.minecraft.other.*; import net.minecraft.ui.*;", "Panel.Row.Cell"],
    ["import net.minecraft.ui.Panel.*;", "Row.Cell"],
    ["import static net.minecraft.ui.Panel.Row.*;", "Cell"],
    ["package net.minecraft.ui;", "Panel.Row.Cell"],
    ["import net.minecraft.ui.Panel.Row.Cell; import com.mojang.data.*;", "Cell"]
  ]) {
    const result = await run(imports, target);
    assert.equal(result.validationStatus, "full", JSON.stringify(result.issues));
    assert.deepEqual(result.targets, [target]);
    assert.equal(result.summary.membersValidated, 1);
    assert.equal(result.provenance?.resolutionTrace?.find(step => step.step === "signature")?.input,
      "net.minecraft.ui.Panel$Row$Cell");
  }
});

test("an on-demand target in the source mappings supplies the owner for follow-up calls", async t => {
  const run = await fixture(t, true);
  const imports = "package example; import java.util.*; import net.minecraft.ui.Panel.*;";
  const result = await run(imports, "Row", "@Shadow int absent;");
  assert.equal(result.issues[0]?.kind, "field-not-found");
  assert.equal(result.issues[0]?.suggestedCall?.params.owner, "net.minecraft.ui.Panel$Row");
  assert.deepEqual(result.warnings, []);
  assert.equal((await run(imports, "Row")).validationStatus, "full");
});

test("ambiguous Minecraft imports list both targets in source order unless a single import wins", async t => {
  const run = await fixture(t);
  const imports = "import net.minecraft.ui.*; import com.mojang.data.*; import net.minecraft.ui.*;";
  const result = await run(imports, "Item");
  assert.equal(result.validationStatus, "partial");
  assert.equal(result.summary.membersSkipped, 1);
  const [issue] = result.issues;
  assert.equal(issue.severity, "warning");
  assert.equal(issue.confidence, "uncertain");
  assert.match(issue.message, /net\.minecraft\.ui\.Item.*com\.mojang\.data\.Item/);
  assert.equal(issue.suggestedCall, undefined);
  const explicit = await run(imports + " import com.mojang.data.Item;", "Item");
  assert.equal(explicit.validationStatus, "full");
  assert.equal(explicit.provenance?.resolutionTrace?.[0].input, "com.mojang.data.Item");
});

test("an unmatched external wildcard leaves a possible mod target unverified without hiding Minecraft misses", async t => {
  const run = await fixture(t);
  const imports = "import net.minecraft.ui.*; import example.widget.*;";
  const result = await run(imports, "Other.Inner");
  assert.equal(result.validationStatus, "partial");
  assert.equal(result.summary.membersSkipped, 1);
  const [issue] = result.issues;
  assert.equal(issue.kind, "validation-incomplete");
  assert.equal(issue.severity, "warning");
  assert.equal(issue.confidence, "uncertain");
  assert.match(issue.message, /outside Minecraft/);
  assert.equal(issue.suggestedCall, undefined);
  assert.equal(result.provenance?.appliedSourcePriority, "loom-first");
  for (const source of ["package example; import net.minecraft.ui.*;", imports + " import net.minecraft.ui.Other;"]) {
    assert.equal((await run(source, "Other.Inner")).issues[0]?.kind, "target-not-found");
  }
  assert.equal((await run(imports, "Panel")).validationStatus, "full");
});

test("on-demand imports use class entries even for lowercase names and preserve a bare runtime target", async t => {
  const run = await fixture(t);
  const member = await run("import net.minecraft.ui.collection.*;", "Entry");
  assert.equal(member.validationStatus, "full");
  const handler = '@Inject(method="accept", at=@At("HEAD")) void before(value v, CallbackInfo ci) {}';
  const wrong = await run("import net.minecraft.ui.*;", "Panel", handler);
  assert.equal(wrong.issues[0]?.kind, "handler-parameters-mismatch");
  assert.equal((await run("import java.util.*;", "Local")).validationStatus, "full");
});

test("handler arrays compare the type resolved through on-demand imports and leave ambiguous types unchecked", async t => {
  const run = await fixture(t);
  const handler = '@Inject(method="draw", at=@At("HEAD")) void before(Item[] items, CallbackInfo ci) {}';
  const imports = "import net.minecraft.ui.Panel; import net.minecraft.ui.*;";
  const wrong = await run(imports, "Panel", handler);
  assert.equal(wrong.issues[0]?.kind, "handler-parameters-mismatch");
  const ambiguous = await run(imports + " import com.mojang.data.*;", "Panel", handler);
  assert.deepEqual(ambiguous.issues, []);
  assert.deepEqual(ambiguous.unchecked, { handlerParameters: 1 });
  const right = await run(imports + " import com.mojang.data.Item;", "Panel", handler);
  assert.deepEqual(right.issues, []);
  assert.equal(right.unchecked, undefined);
});
