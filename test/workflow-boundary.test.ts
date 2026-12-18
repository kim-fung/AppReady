import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import type { Route } from "playwright";
import { startFixtureServer } from "../fixtures/server.ts";
import { runCli } from "../src/cli.ts";

const start = "Synthetic first button";
const later = "Synthetic later button";
const confirmation = "Synthetic confirmation";
const destination = "synthetic-unused-destination";
const target = `http://127.0.0.1:1/${destination}`;
const scopeError = "workflow: runner error; page or intercepted request left the declared scope.\n";
const windowsTest = process.platform === "win32" ? test : test.skip;
type Boundary = "reload" | "transient URL" | "later document" | "transient child" | "blank page"
  | "wrong method" | "body on GET" | "unknown frame" | "foreign frame" | "other origin"
  | "initial redirect" | "initial buffering failure" | "resource redirect" | "scope then transport" | "action rejection"
  | "304" | "unavailable headers" | "buffering failure" | "response cookies";

function installBoundaryDouble(t: TestContext, scenario: Boundary) {
  const browser = Object.assign(new EventEmitter(), { close: async () => { browser.emit("disconnected"); } });
  const context = Object.assign(new EventEmitter(), {
    newPage: async () => page,
    pages: () => [page],
    newCDPSession: async () => cdp,
    close: async () => { page.emit("close"); context.emit("close"); },
    route: async (_pattern: string, handler: (route: Route) => Promise<void>) => { router = handler; },
  });
  const cdp = Object.assign(new EventEmitter(), {
    send: async (method: string) => {
      if (method === "Page.createIsolatedWorld") {
        dispatch.push("assert");
        throw new Error("Unexpected assertion");
      }
      return method === "Page.getNavigationHistory" ? { entries: [{ url: target }], currentIndex: 0 } : {};
    },
    detach: async () => { cdp.emit("close"); },
  });
  let router: (route: Route) => Promise<void>;
  const dispatch: string[] = [];
  const routes: string[][] = [];
  const forwardedCookies: string[] = [];
  let extraPageClosed = false;
  const currentDocument = { id: "main", url: target, loaderId: "initial" };
  const frame = {
    page: () => page,
    url: () => target,
    getByRole: (_role: string, { name }: { name: string }) => ({
      evaluateAll: async () => "click",
      elementHandles: async () => [{ dispose: async () => {}, click: async ({ trial }: { trial?: boolean }) => {
        if (trial) return;
        dispatch.push(name);
        if (name !== start) return;
        switch (scenario) {
          case "reload":
            cdp.emit("Page.frameNavigated", { frame: { ...currentDocument, loaderId: "second" } });
            break;
          case "transient URL":
            cdp.emit("Page.navigatedWithinDocument", { frameId: "main", url: `${target}#synthetic` });
            cdp.emit("Page.navigatedWithinDocument", { frameId: "main", url: target });
            break;
          case "later document": await route({ navigation: true, url: `${target}/next` }); break;
          case "transient child":
            cdp.emit("Page.frameAttached", { frameId: "test-child", parentFrameId: "main" });
            cdp.emit("Page.frameDetached", { frameId: "test-child" });
            break;
          case "blank page":
            context.emit("page", { close: async () => { extraPageClosed = true; } });
            break;
          case "wrong method": await route({ method: "POST" }); break;
          case "body on GET": await route({ body: Buffer.from("synthetic note") }); break;
          case "unknown frame": await route({ ownership: "unknown" }); break;
          case "foreign frame": await route({ ownership: "foreign" }); break;
          case "other origin": await route({ url: "http://127.0.0.1:2/synthetic-unused-destination" }); break;
          case "resource redirect": await route({ redirect: true }); break;
          case "304": await route({ status: 304, cookie: "color=blue" }); break;
          case "unavailable headers": await route({ headerFailure: true }); break;
          case "buffering failure": await route({ bufferFailure: true }); break;
          case "response cookies":
            await Promise.all([route({ responseCookie: true }), route({ cookie: "color=blue" })]);
            break;
          case "scope then transport":
            cdp.emit("Page.frameAttached", { frameId: "test-child", parentFrameId: "main" });
            browser.emit("disconnected");
            break;
          case "action rejection": throw new Error(destination);
        }
      } }],
    }),
  };
  const page = Object.assign(new EventEmitter(), {
    context: () => context,
    url: () => target,
    mainFrame: () => frame,
    frames: () => [frame],
    isClosed: () => false,
    goto: async () => {
      const redirect = scenario === "initial redirect";
      const bufferFailure = scenario === "initial buffering failure";
      await route({ navigation: true, url: target, redirect, bufferFailure });
      if (!redirect && !bufferFailure) cdp.emit("Page.frameNavigated", { frame: currentDocument });
      return { ok: () => !redirect && !bufferFailure };
    },
  });
  async function route(options: {
    method?: string; body?: Buffer; ownership?: "unknown" | "foreign";
    navigation?: boolean; url?: string; redirect?: boolean;
    status?: number; cookie?: string; headerFailure?: boolean; bufferFailure?: boolean; responseCookie?: boolean;
  }) {
    const trace: string[] = [];
    routes.push(trace);
    const request = {
      frame() {
        if (options.ownership === "unknown") throw new Error(destination);
        return options.ownership === "foreign" ? { page: () => ({}) } : frame;
      },
      isNavigationRequest: () => !!options.navigation,
      method: () => options.method ?? "GET",
      postDataBuffer: () => options.body ?? null,
      url: () => options.url ?? `${target}/resource`,
      headersArray: async () => {
        if (options.headerFailure) throw new Error(destination);
        return options.cookie ? [{ name: "Cookie", value: options.cookie }] : [];
      },
    };
    // No routing double does I/O. Only the installed callback may elect to
    // invoke these witnesses; a synthetic redirect cannot follow anything.
    await router({
      request: () => request,
      abort: async () => { trace.push("abort"); },
      continue: async () => { trace.push("continue"); },
      fulfill: async () => { trace.push("fulfill"); },
      fetch: async ({ headers, maxRedirects, maxRetries }: {
        headers: Record<string, string>; maxRedirects: number; maxRetries: number;
      }) => {
        assert.equal(maxRetries, 0);
        assert.ok(Object.hasOwn(headers, "cookie"));
        forwardedCookies.push(headers.cookie);
        trace.push(`fetch:${maxRedirects}`);
        if (options.bufferFailure) throw new Error(destination);
        return {
          status: () => options.redirect ? 302 : options.status ?? 200,
          headers: () => options.responseCookie ? { "set-cookie": "color=blue" } : {},
          dispose: async () => { trace.push("dispose"); },
        };
      },
    } as unknown as Route);
  }
  t.mock.method(chromium, "launch", async () => Object.assign(browser, { newContext: async () => context }));
  return { dispatch, routes, forwardedCookies, extraPageClosed: () => extraPageClosed };
}

for (const scenario of [
  "reload", "transient URL", "later document", "transient child", "blank page",
  "wrong method", "body on GET", "unknown frame", "foreign frame", "other origin",
  "initial redirect", "initial buffering failure", "resource redirect", "scope then transport", "action rejection",
  "304", "unavailable headers", "buffering failure", "response cookies",
] as const) {
  windowsTest(`injected ${scenario} stops dispatch and emits only the fixed operational diagnostic`, async (t) => {
    const dir = await mkdtemp(join(process.cwd(), ".appready-boundary-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "run.json");
    await writeFile(file, JSON.stringify({
      version: 1, steps: [
        { action: "click", name: start },
        { action: "click", name: later },
        { action: "assertText", text: confirmation },
      ],
    }));
    const witness = installBoundaryDouble(t, scenario);
    let stdout = "";
    let stderr = "";
    const code = await runCli(["workflow", target, relative(process.cwd(), file)], {
      stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; },
    });
    assert.equal(code, 2);
    assert.equal(stdout, "");
    assert.deepEqual(witness.dispatch, scenario === "initial redirect" || scenario === "initial buffering failure" ? [] : [start]);
    if (scenario === "blank page") assert.equal(witness.extraPageClosed(), true);
    const forwarded = ["fetch:0", "fulfill", "dispose"];
    const rejected = ["abort"];
    const redirect = ["fetch:0", "abort", "dispose"];
    const traces = witness.routes;
    if (scenario === "initial redirect") assert.deepEqual(traces, [redirect]);
    else if (scenario === "initial buffering failure") assert.deepEqual(traces, [["fetch:0", "abort"]]);
    else if (scenario === "resource redirect" || scenario === "304") assert.deepEqual(traces, [forwarded, redirect]);
    else if (scenario === "response cookies") assert.deepEqual(traces, [forwarded, redirect, rejected]);
    else if (scenario === "buffering failure") assert.deepEqual(traces, [forwarded, ["fetch:0", "abort"]]);
    else if (scenario === "unavailable headers") assert.deepEqual(traces, [forwarded, rejected]);
    else if (["later document", "wrong method", "body on GET", "unknown frame", "foreign frame", "other origin"]
      .includes(scenario)) assert.deepEqual(traces, [forwarded, rejected]);
    else assert.deepEqual(traces, [forwarded]);
    assert.deepEqual(witness.forwardedCookies, scenario === "304" ? ["", "color=blue"]
      : traces.filter((trace) => trace.includes("fetch:0")).map(() => ""));
    assert.deepEqual(await readdir(dir), ["run.json"]);
    const diagnostics: Partial<Record<Boundary, string>> = {
      "action rejection": "action or observation unavailable.",
      "304": "buffered replay response unavailable or unsupported.",
      "initial buffering failure": "buffered replay response unavailable or unsupported.",
      "buffering failure": "buffered replay response unavailable or unsupported.",
      "unavailable headers": "browser credential policy could not be preserved.",
      "response cookies": "browser credential policy could not be preserved.",
    };
    const diagnostic = diagnostics[scenario];
    assert.equal(stderr, diagnostic ? `workflow: runner error; ${diagnostic}\n` : scopeError);
  });
}

windowsTest("the owned context performs only benign same-origin GETs and runs bundled assets", { timeout: 25_000 }, async (t) => {
  const requests: string[] = [];
  const fixture = await startFixtureServer((method, url, host) => {
    requests.push(`${method} ${host}${url}`);
  });
  t.after(() => fixture.close());
  const file = fileURLToPath(new URL("../fixtures/create-and-confirm.json", import.meta.url));
  let stdout = "";
  let stderr = "";
  const code = await runCli(["workflow", `${fixture.origin}/clear`, relative(process.cwd(), file)], {
    stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; },
  });
  assert.equal(code, 0);
  assert.match(stdout, /exact visible confirmation observed/);
  assert.equal(stderr, "");
  const host = new URL(fixture.origin).host;
  assert.deepEqual(requests.sort(), [
    `GET ${host}/assets/create-item.js`, `GET ${host}/assets/styles.css`, `GET ${host}/clear`,
  ]);
});
