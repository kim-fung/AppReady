import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startFixtureServer } from "../fixtures/server.ts";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const declaration = "fixtures/create-and-confirm.json";
const passRecord = '{"schemaVersion":1,"outcome":{"kind":"pass","evidence":{"criterion":"exact-visible-text"}}}\n';
const impairedRecord = '{"schemaVersion":1,"outcome":{"kind":"readiness","reason":"missing-control","remedy":"name-button","evidence":{"step":2,"action":"click","role":"button","criterion":"exact-accessible-name","observed":"zero","oneUnnamedButton":true}}}\n';
const runnerErrorRecord = '{"schemaVersion":1,"outcome":{"kind":"runner-error","reason":"scope"}}\n';
const proofEntry = "./examples/ci/workflow-fixtures.ps1";
const tsEntry = "./examples/ci/workflow-fixtures.ts";
const parentArgs = ["-NoProfile", "-NonInteractive", "-File", proofEntry];
const proofCommand = `powershell.exe ${parentArgs.join(" ")}`;
const drillFlag = "--check-runner-error";
const drillCommand = `${proofCommand} ${drillFlag}`;
const proofLine = "AppReady fixture proof: clear pass (0); impaired readiness (1).\n";
const metadataLine = "Approved local runtime metadata match\n";
const refusal = "AppReady fixture proof failed.\n";

async function child(file: string, args: string[], settings?: NodeJS.ProcessEnv, timeout = 15_000) {
  const env = { ...process.env };
  // Node also injects a worker ID in isolated test files. It belongs to this
  // harness, not the approved parent. Pass only the allowed test marker on.
  if (env.NODE_TEST_CONTEXT === "child-v8") delete env.NODE_TEST_WORKER_ID;
  return exec(file, args, { cwd: root, env: { ...env, ...settings }, timeout, maxBuffer: 32 * 1024 }).then(
    ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
    (error: NodeJS.ErrnoException & { stdout: string; stderr: string }) => {
      assert.equal(typeof error.code, "number", "the child must exit normally");
      return { status: Number(error.code), stdout: error.stdout, stderr: error.stderr };
    },
  );
}

test("clear workflow emits one versioned report", { timeout: 40_000 }, async () => {
  const before = await readFile(new URL(`../${declaration}`, import.meta.url));
  const fixture = await startFixtureServer();
  try {
    const result = await child(process.execPath,
      ["src/cli.ts", "workflow", "--json", `${fixture.origin}/clear`, declaration], undefined, 35_000);
    assert.deepEqual(result, { status: 0, stdout: passRecord, stderr: "" });
    assert.deepEqual(await readFile(new URL(`../${declaration}`, import.meta.url)), before);
  } finally {
    await fixture.close();
  }
});

test("public Windows example proves the bundled pair", { timeout: 85_000 }, async () => {
  assert.deepEqual(await child("powershell.exe", parentArgs, undefined, 80_000),
    { status: 0, stdout: proofLine, stderr: "" });
  assert.deepEqual(await child("powershell.exe", [...parentArgs, "--preflight-only"]),
    { status: 0, stdout: metadataLine, stderr: "" });
});

test("example rejects setup and unexpected child results", { timeout: 30_000 }, async () => {
  const expectedRefusal = { status: 1, stdout: "", stderr: refusal };
  for (const settings of [
    { NODE_OPTIONS: "--appready-unused-option" },
    { NODE_DEBUG: "appready-unused-category" },
    { NODE_TEST_WORKER_ID: "unused" },
    { PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: "win64" },
  ]) {
    assert.deepEqual(await child("powershell.exe", [...parentArgs, "--preflight-only"], settings), expectedRefusal);
  }
  for (const flags of [
    ["--preflight-only", drillFlag], [drillFlag, drillFlag], ["--CHECK-RUNNER-ERROR"], ["--unknown"],
  ]) {
    assert.deepEqual(await child("powershell.exe", [...parentArgs, ...flags]), expectedRefusal);
    assert.deepEqual(await child(process.execPath, [tsEntry, ...flags]), expectedRefusal);
  }
  assert.deepEqual(await child("powershell.exe", [...parentArgs, drillFlag],
    { NODE_OPTIONS: "--appready-unused-option" }), expectedRefusal);
  assert.deepEqual(await child(process.execPath, [tsEntry, "--preflight-only"],
    { PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: "win64" }), expectedRefusal);
  assert.deepEqual(await child("powershell.exe", [...parentArgs, "--preflight-only"],
    { npm_package_config_playwright_skip_validate_host_requirements: "1" }), expectedRefusal);

  const source = await readFile(join(root, proofEntry), "utf8");
  assert.ok(source.indexOf("GetEnvironmentVariables") >= 0);
  assert.ok(source.indexOf("GetEnvironmentVariables") < source.indexOf("Get-Command"));
  const { verifyFixtureResult } = await import("../examples/ci/workflow-fixtures.ts");
  const clear = { status: 0, stdout: passRecord, stderr: "" };
  const impaired = { status: 1, stdout: impairedRecord, stderr: "" };
  const runnerError = { status: 2, stdout: runnerErrorRecord, stderr: "" };
  assert.doesNotThrow(() => verifyFixtureResult("runnerError", runnerError),
    "the exact status-2 scope report must satisfy the drill expectation");
  for (const ordinary of ["clear", "impaired"] as const) {
    assert.throws(() => verifyFixtureResult(ordinary, runnerError), { message: refusal.trimEnd() });
  }
  for (const result of [
    { ...runnerError, status: 1 },
    { ...runnerError, status: "2" },
    { ...runnerError, status: null, signal: "SIGTERM" },
    { ...runnerError, killed: true },
    { ...runnerError, stderr: "unexpected" },
    { ...runnerError, stdout: '{"schemaVersion":1,"outcome":{"kind":"config-error","reason":"invalid-declaration"}}\n' },
    { ...runnerError, stdout: runnerErrorRecord.replace('"scope"', '"unavailable"') },
    { ...runnerError, stdout: impairedRecord },
    { ...runnerError, stdout: passRecord },
    { ...runnerError, stdout: '{"outcome":{"reason":"scope","kind":"runner-error"},"schemaVersion":1}\n' },
    { ...runnerError, stdout: runnerErrorRecord.replace(":1", ": 1") },
    { ...runnerError, stdout: runnerErrorRecord + runnerErrorRecord },
    { ...runnerError, stdout: runnerErrorRecord.replace("\n", "\r\n") },
    { ...runnerError, stdout: runnerErrorRecord.trimEnd() },
    ...['"evidence":{}', '"remedy":"name-button"', '"cleanupUnconfirmed":true'].map((field) =>
      ({ ...runnerError, stdout: runnerErrorRecord.replace('"scope"', `"scope",${field}`) })),
  ]) assert.throws(() => verifyFixtureResult("runnerError", result), { message: refusal.trimEnd() });
  verifyFixtureResult("clear", clear);
  verifyFixtureResult("impaired", impaired);
  for (const result of [
    { ...impaired, status: 2 },
    { ...impaired, status: "ENOENT" },
    { ...impaired, status: null, signal: "SIGTERM" },
    { ...impaired, killed: true },
    { ...impaired, status: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
    { ...impaired, stderr: "unexpected" },
    { ...impaired, stdout: impairedRecord.replace('"zero"', '"multiple"') },
    { ...impaired, stdout: "" },
    { ...impaired, stdout: "{\n" },
    { ...impaired, stdout: impairedRecord + impairedRecord },
    { ...impaired, stdout: impairedRecord.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1') },
    { ...impaired, stdout: impairedRecord.replace('"schemaVersion":1', '"schemaVersion":1,"extra":false') },
    { ...impaired, stdout: impairedRecord.replace("\n", "\r\n") },
    { ...impaired, stdout: ` ${impairedRecord}` },
    { ...impaired, stdout: impairedRecord.trimEnd() },
    { ...clear, status: 1 },
  ]) assert.throws(() => verifyFixtureResult("impaired", result), { message: refusal.trimEnd() });
  assert.throws(() => verifyFixtureResult("clear", impaired), { message: refusal.trimEnd() });
});

test("preflight-only never binds a fixture or spawns a CLI child", async () => {
  const hook = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    import childProcess from "node:child_process";
    import { Server } from "node:net";
    const unexpected = () => { throw new Error("Preflight attempted fixture or child work"); };
    Server.prototype.listen = unexpected;
    childProcess.execFile = childProcess.spawn = unexpected;
    syncBuiltinESMExports();
    registerHooks({ resolve(specifier, context, next) {
      if (specifier.includes("fixtures/server.ts") || specifier === "playwright") unexpected();
      return next(specifier, context);
    } });
  `)}`;
  assert.deepEqual(await child(process.execPath, ["--import", hook, tsEntry, "--preflight-only"]),
    { status: 0, stdout: metadataLine, stderr: "" });
});

test("example metadata requires the approved runtime and accepts either verified module layout", async () => {
  const { verifyRuntime } = await import("../examples/ci/workflow-fixtures.ts");
  const sample = join(root, "synthetic-root");
  const cache = join(sample, "approved");
  const exe = join(cache, "chromium_headless_shell-1255", "chrome-headless-shell-win64", "chrome-headless-shell.exe");
  const playwright = join(sample, "node_modules", "playwright", "package.json");
  const core = join(sample, "node_modules", "playwright-core", "package.json");
  const registry = join(sample, "node_modules", "playwright-core", "browsers.json");
  const lock = join(sample, "package-lock.json");
  const lockBytes = await readFile(join(root, "package-lock.json"), "utf8");
  const files: Record<string, string> = {
    [lock]: lockBytes,
    [playwright]: '{"version":"1.65.2"}',
    [core]: '{"version":"1.65.2"}',
    [registry]: '{"browsers":[{"name":"chromium-headless-shell","revision":"1255","browserVersion":"159.0.8154.6"}]}',
  };
  const approved = { APPREADY_APPROVED_BROWSER_CACHE: cache, PLAYWRIGHT_BROWSERS_PATH: cache };
  const readText = (path: string) => {
    assert.ok(Object.hasOwn(files, path), "metadata may only read pins");
    return files[path];
  };
  const runtime = {
    platform: "win32", nodeVersion: "24.12.0", env: approved, home: () => sample,
    readText, realpath: (path: string) => path,
    isDirectory: (path: string) => path === cache, isFile: (path: string) => path === exe,
    resolvePackage(owner: string, name: string) {
      if (name === "playwright/package.json") {
        assert.equal(owner, join(sample, "src", "capture.ts"));
        return playwright;
      }
      assert.equal(owner, playwright);
      assert.equal(name, "playwright-core/package.json");
      return core;
    },
  };
  verifyRuntime(sample, runtime);
  const junction = join(sample, "offline-modules");
  verifyRuntime(sample, {
    ...runtime,
    realpath: (path) => path.replace(join(sample, "node_modules"), junction),
  });
  verifyRuntime(sample, {
    ...runtime, env: { LOCALAPPDATA: sample, APPREADY_APPROVED_BROWSER_CACHE: cache },
    realpath: (path) => path === join(sample, "ms-playwright") ? cache : path,
  });
  const withRevisionOverrides = (revisionOverrides: Record<string, string>) => ({
    ...runtime,
    readText(path: string) {
      if (path !== registry) return readText(path);
      const { browsers } = JSON.parse(readText(path));
      return JSON.stringify({ browsers: [{ ...browsers[0], revisionOverrides }] });
    },
  });
  verifyRuntime(sample, withRevisionOverrides({ "ubuntu24.04-x64": "9999", win64: "" }));
  for (const win64 of ["9999", "1255"]) {
    assert.throws(() => verifyRuntime(sample, withRevisionOverrides({ win64 })), { message: refusal.trimEnd() });
  }
  for (const settings of [
    { PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: "", npm_config_playwright_skip_validate_host_requirements: "1" },
    { PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: "false", npm_config_playwright_skip_validate_host_requirements: "1" },
    { npm_config_playwright_skip_validate_host_requirements: "0", npm_package_config_playwright_skip_validate_host_requirements: "1" },
  ]) verifyRuntime(sample, { ...runtime, env: { ...approved, ...settings } });
  for (const env of [
    {}, { ...approved, APPREADY_APPROVED_BROWSER_CACHE: "" },
    ...["", "0", "relative", join(sample, "other")].map((path) => ({ ...approved, PLAYWRIGHT_BROWSERS_PATH: path })),
    ...["DEBUG", "DEBUG_FILE", "PWDEBUG", "PWDEBUGIMPL", "npm_config_pwdebugimpl", "npm_package_config_pwdebug",
      "SELENIUM_REMOTE_URL", "npm_config_playwright_browsers_path", "NPM_PACKAGE_CONFIG_PLAYWRIGHT_BROWSERS_PATH",
      "NODE_DEBUG_NATIVE", "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE"].map((key) => ({ ...approved, [key]: "unused" })),
    { ...approved, PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: "1", npm_config_playwright_skip_validate_host_requirements: "0" },
    { ...approved, npm_config_playwright_skip_validate_host_requirements: "TRUE", npm_package_config_playwright_skip_validate_host_requirements: "false" },
    { ...approved, npm_package_config_playwright_skip_validate_host_requirements: "enabled" },
    { ...approved, NODE_TEST_CONTEXT: "unexpected" },
  ]) assert.throws(() => verifyRuntime(sample, { ...runtime, env }));
  for (const overrides of [
    { platform: "linux" }, { nodeVersion: "24.11.0" }, { nodeVersion: "25.0.0" }, { nodeVersion: "24.12.0-rc.1" },
    { isFile: () => false },
    { realpath: (path: string) => path === exe ? join(sample, "other.exe") : path },
    { resolvePackage: () => join(sample, "other", "package.json") },
    ...[lock, playwright, core, registry].map((bad) => ({
      readText: (path: string) => path === bad ? '{"version":"0","browsers":[]}' : readText(path),
    })),
  ]) assert.throws(() => verifyRuntime(sample, { ...runtime, ...overrides }));
});

test("documentation and Windows template specify the exact contract", async () => {
  const readme = await readFile(join(root, "README.md"), "utf8");
  assert.ok(readme.includes("## Workflow JSON and exit status"), "README must describe the public workflow JSON contract");
  assert.ok(readme.includes("## Windows CI example"));
  for (const required of [
    "workflow <url> <file>", "workflow --json <url> <file>",
    "| Outcome | Exit | JSON output | Text output |",
    "| `pass` | 0 | stdout only | stdout only |",
    "| `readiness` | 1 | stdout only | stdout only |",
    "| `config-error` | 2 | stdout only | stderr only |",
    "| `runner-error` | 2 | stdout only | stderr only |",
    "- template: examples/ci/workflow-fixtures.yml",
    "AppReady evidence is limited to the declared task, observed semantics, and tested environment. It does not predict arbitrary agent behavior, assign a readiness score, or certify accessibility.",
  ]) assert.ok(readme.includes(required), `README is missing the contract: ${required}`);
  const windowsCi = readme.replace(/\r\n/g, "\n").split("## Windows CI example\n")[1]?.split("\n## ")[0];
  assert.ok(windowsCi);
  assert.ok(windowsCi.trimStart().startsWith("This recipe was verified on an approved same-host local Windows provision only."));
  for (const required of [
    "not run in hosted CI, in Azure Pipelines, or on a separate runner",
    proofLine.trimEnd(), "exact managed `runner-error` report (`scope`, child exit 2)",
    "error also exits 2 but cannot satisfy this check", "produces no\nreadiness evidence",
    "AppReady runner-error drill: expected runner-error (2), scope; not a readiness finding.",
    "That wrapper exit 0 confirms the drill, not a workflow pass.",
    "pair rejects the runner-error result", refusal.trimEnd(), "require a valid pass",
    [`${proofCommand} --preflight-only`, "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
      proofCommand, "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
      drillCommand, "exit $LASTEXITCODE"].join("\n"),
  ]) assert.ok(windowsCi.includes(required), `Windows CI example is missing the contract: ${required}`);
  const template = await readFile(join(root, "examples/ci/workflow-fixtures.yml"), "utf8");
  assert.equal(template.replace(/\r\n/g, "\n"), [
    "steps:",
    "  - powershell: |",
    `      ${proofCommand}`,
    "      exit $LASTEXITCODE",
    "    workingDirectory: $(Build.SourcesDirectory)",
    "    displayName: Verify AppReady's bundled workflow contrast",
    "  - powershell: |",
    `      ${drillCommand}`,
    "      exit $LASTEXITCODE",
    "    workingDirectory: $(Build.SourcesDirectory)",
    "    displayName: Verify AppReady's guarded runner-error drill",
    "",
  ].join("\n"));
  assert.doesNotMatch(readme + template, /tracer\.test|npm\s+(?:--prefix\s+\.\s+)?test|test\/\*|continueOnError|ExecutionPolicy/);
});
