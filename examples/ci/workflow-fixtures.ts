import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const failure = "AppReady fixture proof failed.";
const declaration = "fixtures/create-and-confirm.json";
const packageVersion = "1.65.2";
const revision = "1255";
const browserVersion = "159.0.8154.6";
const reviewedLock = "e636fc2fbfa08179cfed4d5601be4a15fedb9780cc3208f083d024828401c91c";
const refusedByPresence = new Set([
  "OPENSSL_CONF", "OPENSSL_CONF_INCLUDE", "SSL_CERT_FILE", "SSL_CERT_DIR", "UV_THREADPOOL_SIZE",
  "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE", "NPM_CONFIG_PLAYWRIGHT_BROWSERS_PATH", "NPM_PACKAGE_CONFIG_PLAYWRIGHT_BROWSERS_PATH",
]);
const refusedWhenSet = new Set([
  "DEBUG", "DEBUG_FILE", "SELENIUM_REMOTE_URL",
  ...["PWDEBUG", "PWDEBUGIMPL"].flatMap((key) => [key, `NPM_CONFIG_${key}`, `NPM_PACKAGE_CONFIG_${key}`]),
]);

interface RuntimeMetadata {
  platform: string;
  nodeVersion: string;
  env: NodeJS.ProcessEnv;
  home(): string;
  realpath(path: string): string;
  isDirectory(path: string): boolean;
  isFile(path: string): boolean;
  readText(path: string): string;
  resolvePackage(owner: string, name: string): string;
}

function requireProof(condition: unknown): asserts condition {
  if (!condition) throw new Error(failure);
}

function driveAbsolute(path: unknown): path is string {
  return typeof path === "string" && /^[a-z]:/i.test(path) && isAbsolute(path);
}

export function verifyRuntime(directory: string, runtime: RuntimeMetadata): void {
  const { platform, nodeVersion, env } = runtime;
  const version = /^24\.(\d+)\.\d+$/.exec(nodeVersion);
  requireProof(platform === "win32" && version && Number(version[1]) >= 12);
  for (const [rawKey, value] of Object.entries(env)) {
    const key = rawKey.toUpperCase();
    const allowedTestMarker = key === "NODE_TEST_CONTEXT" && value === "child-v8";
    requireProof((!key.startsWith("NODE_") || allowedTestMarker) &&
      !refusedByPresence.has(key) && !(value && refusedWhenSet.has(key)));
  }
  // Match pinned Playwright: the first defined value wins, even if empty.
  const skipHostValidation = env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS ??
    env.npm_config_playwright_skip_validate_host_requirements ??
    env.npm_package_config_playwright_skip_validate_host_requirements;
  requireProof(!skipHostValidation || skipHostValidation === "false" || skipHostValidation === "0");

  const approved = env.APPREADY_APPROVED_BROWSER_CACHE;
  const selected = env.PLAYWRIGHT_BROWSERS_PATH ??
    join(env.LOCALAPPDATA || join(runtime.home(), "AppData", "Local"), "ms-playwright");
  requireProof(driveAbsolute(approved) && driveAbsolute(selected));
  const cache = runtime.realpath(approved);
  requireProof(driveAbsolute(cache) && runtime.isDirectory(cache) && runtime.realpath(selected) === cache);
  const executable = join(cache, `chromium_headless_shell-${revision}`, "chrome-headless-shell-win64", "chrome-headless-shell.exe");
  requireProof(runtime.realpath(executable) === executable && runtime.isFile(executable));

  const lock = runtime.readText(join(directory, "package-lock.json")).replace(/\r\n/g, "\n");
  requireProof(createHash("sha256").update(lock).digest("hex") === reviewedLock);
  const playwright = runtime.resolvePackage(join(directory, "src", "capture.ts"), "playwright/package.json");
  const core = runtime.resolvePackage(playwright, "playwright-core/package.json");
  for (const [manifest, name] of [[playwright, "playwright"], [core, "playwright-core"]]) {
    requireProof(runtime.realpath(manifest) === runtime.realpath(join(directory, "node_modules", name, "package.json")));
    requireProof(JSON.parse(runtime.readText(manifest)).version === packageVersion);
  }
  const registry = JSON.parse(runtime.readText(join(core, "..", "browsers.json")));
  const browser = registry.browsers.find((entry: { name: string }) => entry.name === "chromium-headless-shell");
  // Pinned Playwright uses the win64 override for a different directory, even at the same revision.
  requireProof(browser?.revision === revision && browser.browserVersion === browserVersion &&
    !browser.revisionOverrides?.win64);
}

const expected = {
  clear: {
    status: 0,
    report: { schemaVersion: 1, outcome: { kind: "pass", evidence: { criterion: "exact-visible-text" } } },
  },
  impaired: {
    status: 1,
    report: {
      schemaVersion: 1,
      outcome: {
        kind: "readiness", reason: "missing-control", remedy: "name-button",
        evidence: { step: 2, action: "click", role: "button", criterion: "exact-accessible-name",
          observed: "zero", oneUnnamedButton: true },
      },
    },
  },
  runnerError: {
    status: 2,
    report: { schemaVersion: 1, outcome: { kind: "runner-error", reason: "scope" } },
  },
} as const;

interface ChildResult {
  status?: number | string | null;
  killed?: boolean;
  signal?: string | null;
  stdout: string;
  stderr: string;
}

export function verifyFixtureResult(fixture: keyof typeof expected, result: ChildResult): void {
  const { status, report } = expected[fixture];
  requireProof(!result.killed && !result.signal && result.status === status && result.stderr === "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(failure);
  }
  requireProof(`${JSON.stringify(parsed)}\n` === result.stdout && isDeepStrictEqual(parsed, report));
  if (fixture === "runnerError") requireProof(result.stdout === `${JSON.stringify(report)}\n`);
}

const exec = promisify(execFile);

async function runWorkflowChild(target: string): Promise<ChildResult> {
  return exec(process.execPath, ["src/cli.ts", "workflow", "--json", target, declaration], {
    cwd: root, encoding: "utf8", timeout: 35_000, maxBuffer: 32 * 1024, windowsHide: true,
  }).then(
    ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
    (error: Omit<NodeJS.ErrnoException, "code"> &
      { code?: string | number; signal?: string; killed?: boolean; stdout: string; stderr: string }) =>
      ({ status: error.code, stdout: error.stdout, stderr: error.stderr, signal: error.signal, killed: error.killed }),
  );
}

async function proveFixtures(): Promise<void> {
  const file = join(root, declaration);
  const before = await readFile(file);
  const { startFixtureServer } = await import("../../fixtures/server.ts");
  const fixture = await startFixtureServer();
  try {
    for (const name of ["clear", "impaired"] as const) {
      verifyFixtureResult(name, await runWorkflowChild(`${fixture.origin}/${name}`));
    }
  } finally {
    await fixture.close();
  }
  requireProof(before.equals(await readFile(file)));
}

async function proveRunnerError(): Promise<void> {
  const file = join(root, declaration);
  const before = await readFile(file);
  let host: string | undefined;
  let requests = 0;
  let completedRedirects = 0;
  const server = createServer((request, response) => {
    requests++;
    if (!host || request.headers.host !== host) {
      response.writeHead(400).end();
    } else if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" }).end();
    } else if (request.url === "/start") {
      response.once("finish", () => { completedRedirects++; });
      response.writeHead(302, { Location: "/maintenance" }).end();
    } else if (request.url === "/maintenance") {
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("Maintenance");
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    const address = server.address();
    requireProof(address && typeof address !== "string" && address.family === "IPv4" &&
      address.address === "127.0.0.1" && Number.isInteger(address.port) && address.port > 0 && address.port <= 65535);
    host = `127.0.0.1:${address.port}`;
    verifyFixtureResult("runnerError", await runWorkflowChild(`http://${host}/start`));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
  // Any follow, retry or other request would make the total greater than one.
  requireProof(requests === 1 && completedRedirects === 1 && before.equals(await readFile(file)));
}

async function main(args: string[]): Promise<void> {
  const mode = args[0];
  requireProof(args.length === 0 || (args.length === 1 && (mode === "--preflight-only" || mode === "--check-runner-error")));
  verifyRuntime(root, {
    platform: process.platform, nodeVersion: process.versions.node, env: process.env, home: homedir,
    realpath: realpathSync.native, isDirectory: (path) => statSync(path).isDirectory(), isFile: (path) => statSync(path).isFile(),
    readText: (path) => readFileSync(path, "utf8"),
    resolvePackage: (owner, name) => createRequire(owner).resolve(name),
  });
  if (mode === "--preflight-only") {
    process.stdout.write("Approved local runtime metadata match\n");
    return;
  }
  if (mode === "--check-runner-error") {
    await proveRunnerError();
    process.stdout.write("AppReady runner-error drill: expected runner-error (2), scope; not a readiness finding.\n");
    return;
  }
  await proveFixtures();
  process.stdout.write("AppReady fixture proof: clear pass (0); impaired readiness (1).\n");
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch {
    process.stderr.write(`${failure}\n`);
    process.exitCode = 1;
  }
}
