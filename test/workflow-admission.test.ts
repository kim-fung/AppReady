import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { link, mkdir, mkdtemp, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runCli } from "../src/cli.ts";
import { parseWorkflowDeclaration, readWorkflowDeclaration } from "../src/workflow.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const exec = promisify(execFile);
const windowsTest = process.platform === "win32" ? test : test.skip;
const sentinels = {
  path: "SYNTHETIC_FILE",
  url: "SYNTHETIC_URL",
  name: "SYNTHETIC_NAME",
  value: "SYNTHETIC_VALUE",
  text: "SYNTHETIC_CONFIRMATION",
  exception: "SYNTHETIC_RUNTIME_ERROR",
};
const fill = { action: "fill", name: sentinels.name, value: sentinels.value };
const click = { action: "click", name: sentinels.name };
const confirmation = { action: "assertText", text: sentinels.text };
const source = (steps: unknown, version: unknown = 1) => JSON.stringify({ version, steps });
const valid = source([fill, click, confirmation]);
const invalidDeclarations = [
  ["malformed JSON", "{"],
  ["non-object root", "[]"],
  ["unsupported version", source([confirmation], 2)],
  ["coerced version", source([confirmation], "1")],
  ["empty steps", source([])],
  ["too many steps", source(Array(13).fill(confirmation))],
  ["non-array steps", source(confirmation)],
  ["non-object step", source([null, confirmation])],
  ["incorrect name type", source([{ ...fill, name: true }, confirmation])],
  ["incorrect value type", source([{ ...fill, value: 7 }, confirmation])],
  ["incorrect confirmation type", source([{ ...confirmation, text: [sentinels.text] }])],
  ["oversized name", source([{ ...click, name: "a".repeat(129) }, confirmation])],
  ["oversized value", source([{ ...fill, value: "a".repeat(513) }, confirmation])],
  ["oversized text", source([{ ...confirmation, text: "a".repeat(513) }])],
  ["blank name", source([{ ...click, name: "  " }, confirmation])],
  ["blank confirmation", source([{ ...confirmation, text: "\t" }])],
  ["unknown root field", JSON.stringify({ version: 1, steps: [confirmation], note: sentinels.value })],
  ["unknown step field", source([{ ...click, note: sentinels.value }, confirmation])],
  ["unknown action", source([{ action: "observe", text: sentinels.text }, confirmation])],
  ["no final assertion", source([confirmation, click])],
  ["invalid late step", source([fill, click, { action: "assertText", text: false }])],
  ["duplicate decoded root key", `{"version":1,"\\u0076ersion":1,"steps":[${JSON.stringify(confirmation)}]}`],
  ["duplicate decoded step key", '{"version":1,"steps":[{"action":"assertText","text":"First","te\\u0078t":"Second"}]}'],
  ["duplicate literal step key", '{"version":1,"steps":[{"action":"assertText","text":"First","text":"Second"}]}'],
] as const;

const untargeted = "workflow: configuration error; supply one authorized HTTP(S) URL and one relative local declaration path.\n";
const unreadable = "workflow: configuration error; use a relative path to a readable UTF-8 file of at most 16 KiB beneath the current directory on a verified Windows local drive.\n";
const badSchema = "workflow: configuration error; correct the version-1 declaration and step schema.\n";
const unavailable = "workflow: runner error; browser operation, scope, or cleanup unavailable.\n";

test("the parser rejects malformed, mistyped, duplicate and late invalid declarations", () => {
  for (const [label, input] of invalidDeclarations) {
    assert.throws(() => parseWorkflowDeclaration(input), label);
  }
});

windowsTest("admission accepts exact byte, step and text boundaries and empty fill", async (t) => {
  const dir = await mkdtemp(join(process.cwd(), ".appready-admission-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "boundary.json");
  const name = "α".repeat(128);
  const value = "📗".repeat(256);
  const text = "a".repeat(512);
  const steps = [
    { action: "fill", name, value },
    { action: "fill", name, value: "" },
    ...Array(9).fill(click),
    { action: "assertText", text },
  ];
  const atLimit = source(steps);
  const padded = atLimit + " ".repeat(16 * 1024 - Buffer.byteLength(atLimit, "utf8"));
  assert.deepEqual(parseWorkflowDeclaration(padded), { version: 1, steps });
  assert.throws(() => parseWorkflowDeclaration(padded + " "));
  await writeFile(file, padded);
  assert.deepEqual(await readWorkflowDeclaration(relative(process.cwd(), file)), { version: 1, steps });
});

// Synchronous resolver hook runs before Playwright can load, marking import
// attempts independently of stderr. It only substitutes local unavailability.
const preload = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks, syncBuiltinESMExports } from "node:module";
  import childProcess from "node:child_process";
  import { writeFileSync } from "node:fs";
  if (process.env.APPREADY_TEST_ADMISSION_MARKER) {
    const spawn = childProcess.spawn;
    childProcess.spawn = (...args) => {
      writeFileSync(process.env.APPREADY_TEST_ADMISSION_MARKER, "attempted");
      return spawn(...args);
    };
    syncBuiltinESMExports();
  }
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "playwright") {
        writeFileSync(process.env.APPREADY_TEST_IMPORT_MARKER, "attempted");
        throw new Error(${JSON.stringify(sentinels.exception)});
      }
      return next(specifier, context);
    }
  });
`)}`;

async function invoke(args: string[], marker: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const promise = exec(process.execPath, ["--import", preload, cli, "workflow", ...args], {
    timeout: 8_000, cwd: dirname(marker),
    env: { ...process.env, APPREADY_TEST_IMPORT_MARKER: marker, ...extraEnv },
  });
  const result = await promise.then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: NodeJS.ErrnoException & { stdout: string; stderr: string }) => {
      if (typeof error.code !== "number") throw error;
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    },
  );
  assert.ok(Object.values(sentinels).every(
    (sentinel) => !(result.stdout + result.stderr).includes(sentinel),
  ));
  return result;
}

async function admissionProbe(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "appready-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let requests = 0;
  const receiver = createServer((_request, response) => {
    requests++;
    response.writeHead(204).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    receiver.close((error) => error ? reject(error) : resolve());
    receiver.closeAllConnections();
  }));
  const address = receiver.address();
  assert.ok(address && typeof address !== "string");
  const target = `http://127.0.0.1:${address.port}/?item=${sentinels.url}`;
  const path = join(dir, `${sentinels.path}.json`);
  const input = basename(path);
  const markerName = "runtime-import";
  const marker = join(dir, markerName);
  return { dir, target, path, input, markerName, marker, requestCount: () => requests };
}

windowsTest("standalone invalid workflow input gives fixed next actions before browser import", { timeout: 75_000 }, async (t) => {
  const { dir, target, path, input, marker, markerName, requestCount } = await admissionProbe(t);
  async function check(args: string[], stderr: string, label: string) {
    const result = await invoke(args, marker);
    assert.ok(!(await readdir(dir)).includes(markerName), label);
    assert.equal(requestCount(), 0, label);
    assert.deepEqual(result, { code: 2, stdout: "", stderr }, label);
  }

  await writeFile(path, valid);
  assert.deepEqual(await invoke([target, input], marker), { code: 2, stdout: "", stderr: unavailable });
  assert.ok((await readdir(dir)).includes(markerName), "valid admission must reach the runtime resolver hook");
  assert.equal(requestCount(), 0);
  await unlink(marker);

  await writeFile(path, source([fill, click, { action: "assertText", text: false }]));
  await check([target, input], badSchema, "invalid late step");
  await writeFile(path, valid);
  await check([], untargeted, "missing arguments");
  await check([target, input, "--extra"], untargeted, "trailing option");
  await check([target, input, "--json"], untargeted, "trailing-only JSON option stays text");
  await check([target.replace("http:", "ftp:"), input], untargeted, "not HTTP(S)");
  await check([target.replace("127.0.0.1", "demo-user@127.0.0.1"), input], untargeted, "credentialed URL");
  await check([target, path], unreadable, "absolute spelling of existing file");
  await check([target, `missing-${sentinels.path}.json`], unreadable, "unreadable file");
  await mkdir(join(dir, "folder"));
  await check([target, "folder"], unreadable, "non-regular file");
  await writeFile(path, valid + " ".repeat(16 * 1024));
  await check([target, input], unreadable, "oversized file");
  await writeFile(path, Buffer.concat([Buffer.from(valid), Buffer.from([255])]));
  await check([target, input], unreadable, "invalid UTF-8");
  // The parser test iterates the complete table; exercise representative
  // strict JSON failures through the native admission owner and CLI.
  for (const [label, malformed] of invalidDeclarations.filter(([label]) =>
    label === "malformed JSON" || label === "duplicate decoded root key" || label === "duplicate decoded step key")) {
    await writeFile(path, malformed);
    await check([target, input], badSchema, label);
  }
});

const machineError = (kind: string, reason: string) => ({
  code: 2, stdout: `${JSON.stringify({ schemaVersion: 1, outcome: { kind, reason } })}\n`, stderr: "",
});

windowsTest("machine workflow distinguishes malformed argv, file, schema and runtime errors", { timeout: 30_000 }, async (t) => {
  const { dir, target, path, input, marker, markerName, requestCount } = await admissionProbe(t);
  await writeFile(path, "{");
  for (const [args, reason] of [
    [[], "target"], [[target], "target"], [[target, input, "--json"], "target"],
    [[target.replace("http:", "ftp:"), input], "target"],
    [[target, `missing-${input}`], "file"], [[target, path], "file"], [[target, input], "schema"],
  ] as const) {
    assert.deepEqual(await invoke(["--json", ...args], marker), machineError("config-error", reason));
    assert.ok(!(await readdir(dir)).includes(markerName));
    assert.equal(requestCount(), 0);
  }
  await writeFile(path, valid);
  assert.deepEqual(await invoke(["--json", target, input], marker), machineError("runner-error", "unavailable"));
  assert.ok((await readdir(dir)).includes(markerName));
  assert.equal(requestCount(), 0);
});

windowsTest("managed workflow startup refusals are fixed and precede admission", { timeout: 30_000 }, async (t) => {
  const { dir, target, path, input, marker, requestCount } = await admissionProbe(t);
  await writeFile(path, valid);
  const diagnostic = "appready: inherited diagnostics are not supported\n";
  const remote = "appready: remote Chromium is not supported\n";
  const probe = "appready-unused-category";
  const cases: [NodeJS.ProcessEnv, string][] = [
    [{ DEBUG: probe }, diagnostic],
    [{ DEBUG_FILE: join(dir, "unused.log") }, diagnostic],
    [{ NODE_DEBUG: probe }, diagnostic],
    [{ PWDEBUG: "1" }, diagnostic],
    [{ PWDEBUGIMPL: "1" }, diagnostic],
    [{ npm_config_pwdebug: "1" }, diagnostic],
    [{ npm_package_config_pwdebugimpl: "1" }, diagnostic],
    [{ SELENIUM_REMOTE_URL: probe }, remote],
    [{ DEBUG: probe, SELENIUM_REMOTE_URL: probe }, diagnostic],
  ];
  for (const [settings, stderr] of cases) {
    const env = { ...settings, APPREADY_TEST_ADMISSION_MARKER: join(dir, "native-admission") };
    assert.deepEqual(await invoke([target, input], marker, env), { code: 2, stdout: "", stderr });
    assert.deepEqual(await invoke(["--json", target, input], marker, env), machineError("runner-error", "unavailable"));
    assert.deepEqual(await readdir(dir), [input]);
    assert.equal(requestCount(), 0);
  }
  assert.deepEqual(await invoke(["--json"], marker, { DEBUG: probe }), machineError("runner-error", "unavailable"));
});

windowsTest("JSON startup refuses effective host-validation skips before admission", { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "appready-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = join(dir, "runtime-import");
  const env = { APPREADY_TEST_ADMISSION_MARKER: join(dir, "native-admission") };
  for (const settings of [
    { PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: "1", npm_config_playwright_skip_validate_host_requirements: "0" },
    { npm_config_playwright_skip_validate_host_requirements: "TRUE", npm_package_config_playwright_skip_validate_host_requirements: "false" },
    { npm_package_config_playwright_skip_validate_host_requirements: "enabled" },
  ]) {
    assert.deepEqual(
      await invoke(["--json", "http://127.0.0.1:1/", `${sentinels.path}.json`], marker, { ...env, ...settings }),
      machineError("runner-error", "unavailable"),
    );
    assert.deepEqual(await readdir(dir), []);
  }
  for (const settings of [
    { PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: "", npm_config_playwright_skip_validate_host_requirements: "1" },
    { PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: "false", npm_config_playwright_skip_validate_host_requirements: "1" },
    { npm_config_playwright_skip_validate_host_requirements: "0", npm_package_config_playwright_skip_validate_host_requirements: "1" },
  ]) {
    assert.deepEqual(await invoke(["--json"], marker, settings), machineError("config-error", "target"));
  }
  assert.deepEqual(await invoke([], marker, { PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: "1" }),
    { code: 2, stdout: "", stderr: untargeted });
  assert.deepEqual(await readdir(dir), []);
});

windowsTest("native admission rejects local junction and hard-link indirection within a temporary cwd subtree", async (t) => {
  const dir = await mkdtemp(join(process.cwd(), ".appready-local-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = join(dir, "plain");
  await mkdir(folder);
  const file = join(folder, "run.json");
  await writeFile(file, valid);
  const fromCwd = (path: string) => relative(process.cwd(), path);
  assert.deepEqual(await readWorkflowDeclaration(fromCwd(file)), { version: 1, steps: [fill, click, confirmation] });
  const alias = join(dir, "alias");
  await symlink(folder, alias, "junction");
  await assert.rejects(readWorkflowDeclaration(fromCwd(join(alias, "run.json"))), { reason: "file" });
  await assert.rejects(readWorkflowDeclaration(fromCwd(alias)), { reason: "file" });
  const hard = join(dir, "hard.json");
  await link(file, hard);
  await assert.rejects(readWorkflowDeclaration(fromCwd(hard)), { reason: "file" });
  await assert.rejects(readWorkflowDeclaration(fromCwd(file)), { reason: "file" });
});

function installAdmissionDouble(t: TestContext) {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    kill: t.mock.fn(() => true),
    unref: t.mock.fn(() => undefined),
  });
  const spawn = t.mock.method(childProcess, "spawn",
    (_file: string, _args: string[], _options: childProcess.SpawnOptions) => child);
  return { child, stdout, spawn };
}

windowsTest("admission derives the helper only from the OS-loaded system directory", async (t) => {
  const mock = installAdmissionDouble(t);
  const system = "C:\\Synthetic OS\\System32";
  t.mock.method(process.report, "getReport", () => ({
    sharedObjects: [`${system}\\KERNEL32.DLL`, `${system}\\ntdll.dll`],
  }));
  const admission = readWorkflowDeclaration("./direct/run.json");
  mock.stdout.write(Buffer.from(valid).toString("base64"));
  mock.child.emit("close", 0);
  assert.deepEqual(await admission, { version: 1, steps: [fill, click, confirmation] });
  assert.equal(mock.spawn.mock.callCount(), 1);
  const [file, , options] = mock.spawn.mock.calls[0].arguments;
  assert.equal(file, win32.join(system, "WindowsPowerShell/v1.0/powershell.exe"));
  assert.equal(options.cwd, system);
  assert.equal(options.env?.SystemRoot, win32.dirname(system));
  assert.equal(options.env?.APPREADY_DECLARATION_RELATIVE, "direct\\run.json");
});

for (const sharedObjects of [
  [],
  ["C:\\Synthetic OS\\System32\\kernel32.dll", "D:\\Other OS\\System32\\ntdll.dll"],
]) {
  windowsTest(`admission fails before spawn with ${sharedObjects.length ? "inconsistent" : "missing"} OS module paths`, async (t) => {
    const mock = installAdmissionDouble(t);
    t.mock.method(process.report, "getReport", () => ({ sharedObjects }));
    await assert.rejects(readWorkflowDeclaration("run.json"), { reason: "file" });
    assert.equal(mock.spawn.mock.callCount(), 0);
  });
}

for (const [label, result] of [["unknown drive", 10], ["network drive", 14]] as const) {
  windowsTest(`admission fails closed for a mocked ${label} without any external filesystem access`, async (t) => {
    const mock = installAdmissionDouble(t);
    const admission = readWorkflowDeclaration("run.json");
    mock.stdout.write(Buffer.from(valid).toString("base64"));
    mock.child.emit("close", result);
    await assert.rejects(admission, { reason: "file" });
    assert.equal(mock.spawn.mock.callCount(), 1);
    assert.equal(mock.stdout.destroyed, true);
  });
}

windowsTest("absolute spellings and parent traversal never start the native reader", async (t) => {
  const mock = installAdmissionDouble(t);
  const cwd = process.cwd();
  const caseVariant = join(dirname(cwd), basename(cwd).toUpperCase() === basename(cwd)
    ? basename(cwd).toLowerCase() : basename(cwd).toUpperCase());
  for (const path of [
    "../unused.json", "plain/../unused.json", join(cwd, "run.json"), join(caseVariant, "run.json"),
    "\\run.json", `${cwd.slice(0, 2)}run.json`,
  ]) await assert.rejects(readWorkflowDeclaration(path), { reason: "file" });
  assert.equal(mock.spawn.mock.callCount(), 0);
});

for (const interrupted of [true, false]) {
  windowsTest(`in-flight native admission ${interrupted ? "interruption" : "timeout"} stops waiting and retires a late owner`, async (t) => {
    const mock = installAdmissionDouble(t);
    const controller = new AbortController();
    if (!interrupted) {
      t.mock.method(AbortSignal, "timeout", (ms: number) => {
        assert.equal(ms, 5_000);
        return controller.signal;
      });
    }
    let stdout = "";
    let stderr = "";
    const result = runCli(["workflow", "http://127.0.0.1:1/", "run.json"], {
      signal: interrupted ? controller.signal : undefined,
      stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; },
    });
    assert.equal(mock.spawn.mock.callCount(), 1);
    controller.abort(new Error(sentinels.exception));
    assert.equal(await result, 2);
    assert.equal(stdout, "");
    assert.equal(stderr, interrupted ? "workflow: runner error; interrupted.\n" : unreadable);
    assert.equal(mock.child.kill.mock.callCount(), 1);
    assert.equal(mock.child.unref.mock.callCount(), 1);
    assert.equal(mock.stdout.destroyed, true);
    mock.stdout.emit("data", Buffer.from(valid).toString("base64"));
    mock.child.emit("close", 0);
    assert.equal(mock.child.kill.mock.callCount(), 1);
    assert.equal(stdout, "");
  });
}

test("cancelled admission stays an interruption, never a configuration or readiness finding", async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const signal = AbortSignal.abort(new Error(sentinels.exception));
  assert.equal(await runCli(["workflow"], {
    signal, stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text),
  }), 2);
  assert.deepEqual(stdout, []);
  assert.deepEqual(stderr, ["workflow: runner error; interrupted.\n"]);
  stderr.length = 0;
  assert.equal(await runCli(["workflow", "--json"], {
    signal, stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text),
  }), 2);
  assert.deepEqual(stdout, [machineError("runner-error", "interrupted").stdout]);
  assert.deepEqual(stderr, []);
});
