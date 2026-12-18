import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
}

const exec = promisify(execFile);

async function proveFixtures(): Promise<void> {
  const file = join(root, declaration);
  const before = await readFile(file);
  const { startFixtureServer } = await import("../../fixtures/server.ts");
  const fixture = await startFixtureServer();
  try {
    for (const name of ["clear", "impaired"] as const) {
      const result = await exec(process.execPath, ["src/cli.ts", "workflow", "--json", `${fixture.origin}/${name}`, declaration], {
        cwd: root, encoding: "utf8", timeout: 35_000, maxBuffer: 32 * 1024, windowsHide: true,
      }).then(
        ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
        (error: Omit<NodeJS.ErrnoException, "code"> &
          { code?: string | number; signal?: string; killed?: boolean; stdout: string; stderr: string }) =>
          ({ status: error.code, stdout: error.stdout, stderr: error.stderr, signal: error.signal, killed: error.killed }),
      );
      verifyFixtureResult(name, result);
    }
  } finally {
    await fixture.close();
  }
  requireProof(before.equals(await readFile(file)));
}

async function main(args: string[]): Promise<void> {
  requireProof(args.length === 0 || (args.length === 1 && args[0] === "--preflight-only"));
  verifyRuntime(root, {
    platform: process.platform, nodeVersion: process.versions.node, env: process.env, home: homedir,
    realpath: realpathSync.native, isDirectory: (path) => statSync(path).isDirectory(), isFile: (path) => statSync(path).isFile(),
    readText: (path) => readFileSync(path, "utf8"),
    resolvePackage: (owner, name) => createRequire(owner).resolve(name),
  });
  if (args.length === 1) {
    process.stdout.write("Approved local runtime metadata match\n");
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
