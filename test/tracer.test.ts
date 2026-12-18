import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { startFixtureServer } from "../fixtures/server.ts";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("clear fixture is inspected end to end", { timeout: 30_000 }, async () => {
  const fixture = await startFixtureServer();
  try {
    const browser = await chromium.launch({ chromiumSandbox: true, timeout: 10_000 });
    try {
      assert.equal(browser.version(), "159.0.8154.6");
    } finally {
      await browser.close();
    }
    let exitCode = 0;
    const { stdout, stderr } = await run(process.execPath, [cli, "inspect", `${fixture.origin}/clear`], {
      timeout: 20_000,
    }).catch((error: NodeJS.ErrnoException & { stdout: string; stderr: string }) => {
      if (error.code !== 1) throw error;
      exitCode = 1;
      return { stdout: error.stdout, stderr: error.stderr };
    });
    const lines = stdout.split("\n");
    assert.ok(lines.includes('button name="Create"'), "inspect should report the computed Create button");
    assert.ok(lines.includes('textbox name="Item name" required=false'));
    assert.equal(lines.at(-2), "Scope: main document only; embedded frames not inspected.");
    assert.equal(exitCode, 0);
    assert.equal(stderr, "");
  } finally {
    await fixture.close();
  }
});
