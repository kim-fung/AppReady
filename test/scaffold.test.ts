import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("private scaffold uses the reviewed dependency pin and local test command", async () => {
  const [manifest, lock] = await Promise.all(
    ["package.json", "package-lock.json"].map(async (name) =>
      JSON.parse(await readFile(new URL(`../${name}`, import.meta.url), "utf8"))),
  );
  assert.equal(manifest.name, "appready");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.private, true);
  assert.equal(manifest.type, "module");
  assert.equal(manifest.engines.node, ">=24.12.0 <25");
  assert.equal(manifest.scripts.test, 'node --test --test-reporter=spec "test/*.test.ts"');
  assert.deepEqual(manifest.dependencies, { playwright: "1.65.2" });
  assert.equal(lock.lockfileVersion, 3);
  const root = lock.packages[""];
  assert.equal(root.name, manifest.name);
  assert.equal(root.version, manifest.version);
  assert.deepEqual(root.dependencies, manifest.dependencies);
  assert.deepEqual(root.engines, manifest.engines);
  assert.deepEqual(Object.keys(lock.packages), ["", "node_modules/playwright", "node_modules/playwright-core"]);
  const expected = {
    playwright: "sha512-Bfg9lfUnqknFzjWrvz2GMckl656TWYwDHiR+T8MQK1V+Sp1D+ODuxpcsnMQ31BYH+LBiKs6kXRMInesqO8F41w==",
    "playwright-core": "sha512-aHu9F46Mx5ha9iiB+VLZMUUtex3PBw4am9MHptc0IXaJhz++6YXsH96eEyThwCwMkIUiB8TdZcwXqnb3xKDzmA==",
  };
  for (const [name, integrity] of Object.entries(expected)) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.equal(entry.version, "1.65.2");
    assert.equal(entry.integrity, integrity);
    assert.equal(entry.resolved, undefined);
    assert.equal(entry.hasInstallScript, undefined);
  }
  assert.deepEqual(lock.packages["node_modules/playwright"].dependencies, { "playwright-core": "1.65.2" });
});
