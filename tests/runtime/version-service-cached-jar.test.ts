import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { VersionService } from "../../src/version-service.ts";
import { buildTestConfig } from "../helpers/test-config.ts";

for (const side of ["client", "server"] as const) {
  test(`a zero-byte cached ${side} jar is replaced and the replacement is reused`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "version-empty-jar-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const version = "1.21.10";
    const detailUrl = "https://example.invalid/detail.json";
    const url = `https://example.invalid/${side}.jar`;
    const bytes = Buffer.from(`${side} jar`);
    const sha1 = createHash("sha1").update(bytes).digest("hex");
    let transfers = 0;
    const service = new VersionService(buildTestConfig(root), async (input) => {
      if (String(input) === url) {
        transfers++;
        return new Response(bytes);
      }
      if (String(input) === detailUrl) return Response.json({ downloads: { [side]: { url, sha1 } } });
      return Response.json({ versions: [{ id: version, type: "release", url: detailUrl }] });
    });
    const resolve = () => side === "client" ? service.resolveVersionJar(version) : service.resolveServerJar(version);
    const { jarPath } = await resolve();
    assert.equal(transfers, 1);
    await truncate(jarPath, 0);
    assert.equal((await resolve()).jarPath, jarPath);
    assert.equal(transfers, 2);
    assert.deepEqual(await readFile(jarPath), bytes);
    assert.equal((await resolve()).jarPath, jarPath);
    assert.equal(transfers, 2);
  });
}
