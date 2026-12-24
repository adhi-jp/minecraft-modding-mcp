import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import fastGlob from "fast-glob";

import { getDecompileCompletionIdentity } from "../../src/decompiler/vineflower.ts";
import { javaRunner } from "../../src/java-process.ts";
import { ModDecompileService } from "../../src/mod-decompile-service.ts";
import { ModSearchService } from "../../src/mod-search-service.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

test("a deletion in another process after listing prevents completion of partial mod sources", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "decompile-completion-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jarPath = join(root, "demo.jar");
  const vineflowerJarPath = join(root, "vineflower.jar");
  await createJar(jarPath, { "Keep.class": Buffer.alloc(4), "Lost.class": Buffer.alloc(4) });
  await writeFile(vineflowerJarPath, "fixture");
  const config = buildTestConfig(root, { vineflowerJarPath });
  t.mock.method(javaRunner, "assertAvailable", async () => undefined);
  const generate = t.mock.method(javaRunner, "run", async ({ args }) => {
    const dir = args.at(-1)!;
    await writeFile(join(dir, "Keep.java"), "class Keep {}");
    await writeFile(join(dir, "Lost.java"), "class Lost { int token; }");
    return { exitCode: 0, stdoutTail: "", stderrTail: "" };
  });

  const glob = fastGlob.glob;
  let deleted = false;
  t.mock.method(fastGlob, "glob", async (pattern, options) => {
    const names = await glob(pattern, options);
    if (!deleted && names.includes("Lost.java")) {
      assert.equal(await getDecompileCompletionIdentity(options.cwd), undefined);
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
        `import { deleteDecompiledFile } from "./src/decompiler/vineflower.ts";
         await deleteDecompiledFile(process.argv[1], process.argv[2]);`,
        config.cacheDir, join(options.cwd, "Lost.java")]);
      deleted = true;
    }
    return names;
  });

  const service = new ModDecompileService(config);
  const first = await service.decompileModJar({ jarPath });
  assert.ok(deleted);
  assert.equal(await getDecompileCompletionIdentity(first.outputDir), undefined);
  for (const reader of [service, new ModDecompileService(config)]) {
    const result = await new ModSearchService(reader).searchModSource({ jarPath, query: "token", searchType: "content" });
    assert.deepEqual(result.hits.map((hit) => hit.file), ["Lost.java"]);
  }
  assert.equal(generate.mock.callCount(), 2);
});
