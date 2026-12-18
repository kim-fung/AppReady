import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readdir, rm, rmdir } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import type { Browser, CDPSession, Page, Route } from "playwright";
import { capturePage, observeRootAX, withinDeadline } from "../src/capture.ts";
import { parseInspectUrl } from "../src/cli.ts";
import { projectRootAX, quoteName, SCOPE_NOTE } from "../src/evidence.ts";
import { startFixtureServer } from "../fixtures/server.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function command(args: string[], cwd?: string, env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args], { cwd, env, encoding: "buffer", timeout: 25_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: error?.code ?? 0, stdout, stderr: stderr.toString("utf8") });
    });
  });
}

function html(response: ServerResponse, body: string): void {
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    .end(`<!doctype html><meta charset="utf-8">${body}`);
}

async function local(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (origin: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

async function sandboxed(run: (browser: Browser) => Promise<void>): Promise<void> {
  const browser = await chromium.launch({ chromiumSandbox: true, timeout: 10_000 });
  try {
    assert.equal(browser.version(), "159.0.8154.6");
    await run(browser);
  } finally {
    await browser.close();
  }
}

function scriptGate(timeoutMs = 4_000) {
  let arrived = false;
  let outcome: "witness" | "timeout" | undefined;
  const waiting = new Set<ServerResponse>();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  function release() {
    clearTimeout(timeout);
    timeout = undefined;
    for (const response of waiting) response.end("");
    waiting.clear();
  }
  function finish(reason: NonNullable<typeof outcome>) {
    outcome ??= reason;
    release();
  }
  return {
    wait(response: ServerResponse) {
      response.writeHead(200, { "Content-Type": "text/javascript" });
      waiting.add(response);
      if (outcome) release();
      else if (arrived) finish("witness");
      else timeout ??= setTimeout(() => finish("timeout"), timeoutMs);
    },
    signal() {
      arrived = true;
      if (waiting.size) finish("witness");
    },
    assertWitnessRelease() {
      assert.equal(outcome, "witness", "the witness must release the deferred script before its timeout");
    },
    reset() {
      release();
      outcome = undefined;
      arrived = false;
    },
  };
}

test("a late witness cannot claim it released a timed-out script", { timeout: 5_000 }, async () => {
  const gate = scriptGate(10);
  const released = Promise.withResolvers<void>();
  try {
    gate.wait({ writeHead() {}, end: () => released.resolve() } as unknown as ServerResponse);
    await released.promise;
    gate.signal();
    assert.throws(() => gate.assertWitnessRelease(), { actual: "timeout", expected: "witness" });
  } finally {
    gate.reset();
  }
});

function unavailable(result: Awaited<ReturnType<typeof command>>): void {
  assert.equal(result.code, 1);
  assert.equal(result.stdout.length, 0);
  assert.equal(result.stderr, "inspect: observation unavailable\n");
}

function captureStub() {
  const target = new URL("http://127.0.0.1:1/");
  let routeDocument: (route: Route) => Promise<void>;
  const tree = { nodes: [{ nodeId: "root", role: { value: "RootWebArea" }, ignored: false }] };
  const session = Object.assign(new EventEmitter(), {
    async send(method: string, _params?: unknown, _options?: { signal: AbortSignal; timeout: number }) {
      if (method === "Accessibility.getFullAXTree") return tree;
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{ url: target.href }] };
    },
    async detach() {},
  });
  const context = Object.assign(new EventEmitter(), {
    async route(_pattern: string, handler: typeof routeDocument) { routeDocument = handler; },
    async newPage() { context.emit("page", page); return page; },
    pages() { return [page]; },
    async newCDPSession() { return session; },
    async close() {},
  });
  const frame = { page: () => page, parentFrame: () => null };
  const page = {
    context: () => context,
    mainFrame: () => frame,
    url: () => target.href,
    isClosed: () => false,
    async close() {},
    async goto() {
      await routeDocument({
        request: () => ({
          method: () => "GET", postDataBuffer: () => null, isNavigationRequest: () => true,
          frame: () => frame, url: () => target.href,
        }),
        fetch: async () => ({ status: () => 200, dispose: async () => {} }),
        fulfill: async () => {},
      } as unknown as Route);
      session.emit("Page.frameNavigated", { frame: { id: "main", url: target.href, loaderId: "initial" } });
      return { ok: () => true };
    },
  };
  const browser = { async newContext() { return context; }, async close() {} };
  return { target, browser, context, page, session };
}

test("an expired acquisition retains ownership of a late result", { timeout: 5_000 }, async () => {
  const pending = Promise.withResolvers<string>();
  const disposed = Promise.withResolvers<string>();
  try {
    await assert.rejects(withinDeadline(() => pending.promise, performance.now() + 30, undefined, async (value) => {
      disposed.resolve(value);
    }), { message: "Observation deadline exceeded" });
    pending.resolve("synthetic resource");
    assert.equal(await disposed.promise, "synthetic resource");
  } finally {
    pending.resolve("synthetic resource");
  }
});

test("capture cleans up acquisitions that succeed after interruption", { timeout: 10_000 }, async (t) => {
  for (const stage of ["browser", "context", "page", "session"] as const) {
    await t.test(stage, async (t) => {
      const { target, browser, context, page, session } = captureStub();
      const entered = Promise.withResolvers<void>();
      const disposed = Promise.withResolvers<void>();
      const allow = Promise.withResolvers<void>();
      const controller = new AbortController();
      const late = async <T>(value: T) => {
        entered.resolve();
        await allow.promise;
        return value;
      };
      t.mock.method(chromium, "launch", async () =>
        (stage === "browser" ? await late(browser) : browser) as unknown as Browser);
      const closed = t.mock.method(browser, "close", async () => { if (stage === "browser") disposed.resolve(); });
      if (stage === "context") {
        t.mock.method(browser, "newContext", () => late(context));
        t.mock.method(context, "close", async () => { disposed.resolve(); });
      } else if (stage === "page") {
        t.mock.method(context, "newPage", () => late(page));
        t.mock.method(page, "close", async () => { disposed.resolve(); });
      } else if (stage === "session") {
        t.mock.method(context, "newCDPSession", () => late(session));
        t.mock.method(session, "detach", async () => { disposed.resolve(); });
      }
      const result = assert.rejects(capturePage(target, { signal: controller.signal }), { name: "AbortError" });
      try {
        await entered.promise;
        controller.abort();
        await result;
        assert.equal(closed.mock.callCount(), stage === "browser" ? 0 : 1);
        allow.resolve();
        await disposed.promise;
      } finally {
        controller.abort();
        allow.resolve();
      }
    });
  }
});

test("capture and standalone AX bound an unanswered AX wait", { timeout: 8_000 }, async (t) => {
  for (const mode of ["capture", "standalone", "caller-owned session"] as const) {
    await t.test(mode, async (t) => {
      const { target, browser, context, page, session } = captureStub();
      const started = Promise.withResolvers<void>();
      const stalled = Promise.withResolvers<never>();
      const controller = new AbortController();
      t.mock.method(chromium, "launch", async () => browser as unknown as Browser);
      const send = session.send.bind(session);
      t.mock.method(session, "send", async (method, params, options) => {
        if (method !== "Accessibility.getFullAXTree") return send(method, params, options);
        assert.ok(options?.signal && options.timeout > 0);
        started.resolve();
        // Model a call that accepts the API options but never settles, even on abort.
        return stalled.promise;
      });
      const detached = t.mock.method(session, "detach");
      const contextClosed = t.mock.method(context, "close");
      const browserClosed = t.mock.method(browser, "close");
      const capture = mode === "capture" ? capturePage(target, { signal: controller.signal }) :
        observeRootAX(page as unknown as Page, controller.signal,
          mode === "caller-owned session" ? session as unknown as CDPSession : undefined);
      const result = assert.rejects(capture, { name: "AbortError" });
      try {
        await started.promise;
        controller.abort();
        await result;
        assert.equal(detached.mock.callCount(), mode === "standalone" ? 1 : 0);
        assert.equal(contextClosed.mock.callCount(), mode === "capture" ? 1 : 0);
        assert.equal(browserClosed.mock.callCount(), mode === "capture" ? 1 : 0);
      } finally {
        controller.abort();
        stalled.reject(new Error("synthetic transport shutdown"));
      }
    });
  }
});

test("a completed observation waits for a slow but confirmed browser close", { timeout: 8_000 }, async (t) => {
  const { target, browser } = captureStub();
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(chromium, "launch", async () => browser as unknown as Browser);
  t.mock.method(browser, "close", () => {
    started.resolve();
    return closed.promise;
  });
  const observation = capturePage(target);
  // Keep the rejection observed while advancing past the former cleanup cap.
  void observation.catch(() => undefined);
  try {
    await started.promise;
    t.mock.timers.tick(5_000);
    await Promise.resolve();
    closed.resolve();
    assert.deepEqual(await observation, { nodes: [] });
  } finally {
    closed.resolve();
  }
});

test("capture escalates stalled teardown and never returns evidence for unconfirmed cleanup", { timeout: 8_000 }, async (t) => {
  const { target, browser, context, session } = captureStub();
  const detach = Promise.withResolvers<void>();
  const closeContext = Promise.withResolvers<void>();
  const closeBrowser = Promise.withResolvers<void>();
  const detaching = Promise.withResolvers<void>();
  const closingContext = Promise.withResolvers<void>();
  const closingBrowser = Promise.withResolvers<void>();
  const order: string[] = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(chromium, "launch", async () => browser as unknown as Browser);
  t.mock.method(session, "detach", () => { order.push("detach"); detaching.resolve(); return detach.promise; });
  t.mock.method(context, "close", () => { order.push("context"); closingContext.resolve(); return closeContext.promise; });
  t.mock.method(browser, "close", () => { order.push("browser"); closingBrowser.resolve(); return closeBrowser.promise; });
  const result = assert.rejects(capturePage(target), { message: "Observation cleanup unavailable" });
  try {
    await detaching.promise;
    t.mock.timers.tick(750);
    await closingContext.promise;
    t.mock.timers.tick(1_250);
    await closingBrowser.promise;
    t.mock.timers.tick(8_500);
    await result;
    assert.deepEqual(order, ["detach", "context", "browser"]);
  } finally {
    detach.resolve();
    closeContext.resolve();
    closeBrowser.resolve();
  }
});

test("capture rejects an additional page even when it disappears before the final count", async (t) => {
  const { target, browser, context, session } = captureStub();
  const closed = t.mock.fn(async () => {});
  const send = session.send.bind(session);
  t.mock.method(chromium, "launch", async () => browser as unknown as Browser);
  t.mock.method(session, "send", async (method, params, options) => {
    if (method === "Page.getNavigationHistory") context.emit("page", { close: closed });
    return send(method, params, options);
  });
  await assert.rejects(capturePage(target), { message: "Main-document observation unavailable" });
  assert.equal(closed.mock.callCount(), 1);
});

test("a page detected during teardown also invalidates the observation", async (t) => {
  const { target, browser, context, session } = captureStub();
  const closed = t.mock.fn(async () => {});
  const shutdown = t.mock.method(context, "close");
  t.mock.method(chromium, "launch", async () => browser as unknown as Browser);
  t.mock.method(session, "detach", async () => {
    context.emit("page", { close: closed });
  });
  await assert.rejects(capturePage(target), { message: "Main-document observation unavailable" });
  assert.equal(closed.mock.callCount(), 1);
  assert.equal(shutdown.mock.callCount(), 1);
});

test("capture rejects a closed CDP guard even if history returns the expected URL", async (t) => {
  const { target, browser, session } = captureStub();
  const send = session.send.bind(session);
  t.mock.method(chromium, "launch", async () => browser as unknown as Browser);
  t.mock.method(session, "send", async (method, params, options) => {
    const reply = await send(method, params, options);
    if (method === "Page.getNavigationHistory") session.emit("close", session);
    return reply;
  });
  await assert.rejects(capturePage(target), { message: "Main-document observation unavailable" });
});

test("a locally witnessed blank popup invalidates the CLI observation without a document request", {
  timeout: 30_000,
}, async () => {
  let requests = 0;
  await local((_request, response) => {
    requests++;
    html(response, '<script>window.open("about:blank")</script><button>Popup test</button>');
  }, async (origin) => {
    await sandboxed(async (browser) => {
      const page = await browser.newPage();
      const popup = page.context().waitForEvent("page", { timeout: 5_000 });
      await page.goto(origin, { timeout: 5_000 });
      assert.equal((await popup).url(), "about:blank");
    });
    requests = 0;
    unavailable(await command(["inspect", origin]));
    assert.equal(requests, 1);
  });
});

test("input and empty observation are distinct", { timeout: 30_000 }, async () => {
  let requests = 0;
  await local((_request, response) => { requests++; html(response, ""); }, async (origin) => {
    for (const args of [
      [], ["inspect"], ["inspect", ""], ["inspect", "not-a-url"], ["inspect", "file:///test"],
      ["inspect", origin.replace("://", "://test:user@")], ["inspect", origin, "extra"],
      ["inspect", origin.replace("://", "://@")], ["inspect", origin.replace("://", ":///")],
      ["inspect", origin.replace("://", "://\\")], ["inspect", `${origin}\\`], ["inspect", `${origin}/path\\tail`],
      ["inspect", origin.replace("127.", "127.\t")], ["inspect", origin.replace("127.", "127.\r\n")],
      ["inspect", `${origin}/control\u007f`], ["inspect", "http://?authority-missing"],
    ]) {
      const result = await command(args);
      assert.equal(result.code, 1);
      assert.equal(result.stdout.length, 0);
      assert.equal(result.stderr, "inspect: invalid target\n");
    }
    assert.equal(requests, 0);
    assert.throws(() => parseInspectUrl(null));
    assert.throws(() => parseInspectUrl(`${origin}/nul\u0000`));
    assert.equal(parseInspectUrl("HTtP://127.0.0.1:80/a/../b?name=x#part").href, "http://127.0.0.1/b?name=x#part");
    for (const value of [undefined, null, {}, { nodes: [] }, { nodes: [{ nodeId: "1", ignored: false }] }]) {
      assert.throws(() => projectRootAX(value));
    }
    const result = await command(["inspect", origin]);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.toString(), `No selected main-document semantics observed\n${SCOPE_NOTE}\n`);
  });
});

test("AX projection rejects missing main-document nodes without walking a linked frame root", () => {
  const root = { nodeId: "root", ignored: false, role: { value: "RootWebArea" } };
  const iframe = { nodeId: "frame", ignored: false, role: { value: "Iframe" } };
  assert.deepEqual(projectRootAX({ nodes: [root] }), { nodes: [] });
  assert.throws(() => projectRootAX({ nodes: [{ ...root, childIds: ["missing"] }] }), /Incomplete/);
  for (const intermediary of [iframe, { nodeId: "frame", ignored: true }]) {
    assert.throws(() => projectRootAX({ nodes: [
      { ...root, childIds: ["frame"] }, { ...intermediary, childIds: ["missing"] },
    ] }), /Incomplete/);
  }
  assert.deepEqual(projectRootAX({ nodes: [
    { ...root, childIds: ["frame", "button"] },
    { ...iframe, childIds: ["child-root"] },
    { nodeId: "child-root", parentId: "frame", ignored: false, role: { value: "RootWebArea" }, childIds: ["out-of-scope"] },
    { nodeId: "button", ignored: false, role: { value: "button" }, name: { value: "Main button" } },
  ] }), { nodes: [{ role: "button", name: "Main button", states: {} }] });
});

test("the CLI refuses inherited diagnostics before loading Playwright", { timeout: 30_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "appready-diagnostics-test-"));
  const debugFile = join(cwd, "synthetic-debug-sentinel.log");
  let requests = 0;
  const assertRefused = (result: Awaited<ReturnType<typeof command>>) => {
    assert.equal(result.code, 1);
    assert.equal(result.stdout.length, 0);
    assert.ok(result.stderr === "appready: inherited diagnostics are not supported\n", "expected only a fixed diagnostic");
  };
  try {
    await local((_request, response) => {
      requests++;
      html(response, "<button>Synthetic diagnostic sentinel</button>");
    }, async (origin) => {
      assertRefused(await command(["inspect", origin], cwd, { ...process.env, DEBUG: "pw:protocol" }));
      assertRefused(await command(["compare", "extra"], cwd, { ...process.env, DEBUG_FILE: debugFile }));
      assertRefused(await command(["inspect", origin], cwd, { ...process.env, npm_config_pwdebug: "1" }));
      assertRefused(await command(["inspect", origin], cwd, { ...process.env, NODE_DEBUG: "appready-test-sentinel" }));
    });
    assert.equal(requests, 0);
    assert.deepEqual(await readdir(cwd), []);
  } finally {
    await rm(debugFile, { force: true });
    await rmdir(cwd);
  }
});

test("capture refuses an inherited remote browser setting before launch", async (t) => {
  const setting = "SELENIUM_REMOTE_URL";
  const sentinel = "appready-test-sentinel";
  const result = await command(["compare"], undefined, { ...process.env, [setting]: sentinel });
  assert.equal(result.code, 1);
  assert.equal(result.stdout.length, 0);
  assert.equal(result.stderr, "appready: remote Chromium is not supported\n");

  const { target, browser } = captureStub();
  const launch = t.mock.method(chromium, "launch", async () => browser as unknown as Browser);
  const original = process.env[setting];
  process.env[setting] = sentinel;
  try {
    await assert.rejects(capturePage(target), { message: "Remote Chromium is not supported" });
    assert.equal(launch.mock.callCount(), 0);
  } finally {
    if (original === undefined) delete process.env[setting];
    else process.env[setting] = original;
  }
});

test("computed names and states survive projection", { timeout: 30_000 }, async () => {
  const composed = "Caf\u00e9 \u{1f9ea}";
  const decomposed = "Cafe\u0301 \u{1f9ea}";
  await local((_request, response) => html(response, `
    <button>${composed}</button><button>${decomposed}</button><button></button>
    <label for="x">Field</label><input id="x" disabled>
    <label><input type="checkbox" checked>Checked</label>
    <label><input type="checkbox">Unchecked</label>
    <label><input id="mixed" type="checkbox">Mixed</label>
    <script>document.getElementById('mixed').indeterminate = true;</script>`), async (origin) => {
    const { nodes } = await capturePage(new URL(origin));
    assert.deepEqual(nodes.filter(({ role }) => role === "button").map(({ name }) => name), [composed, decomposed, ""]);
    assert.equal(nodes.find(({ role, name }) => role === "textbox" && name === "Field")?.states.disabled, true);
    assert.deepEqual(nodes.filter(({ role }) => role === "checkbox").map(({ states }) => states.checked), [true, false, "mixed"]);
    const result = await command(["inspect", origin]);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    for (const line of ['button name="Caf\u00e9 \u{1f9ea}"\n', 'button name="Cafe\u0301 \u{1f9ea}"\n']) {
      assert.ok(result.stdout.includes(Buffer.from(line, "utf8")));
    }
  });
  const unsafe = "line\n\u001b\u007f\u0085\u202e\u2028";
  assert.equal(quoteName(unsafe), '"line\\n\\u001b\\u007f\\u0085\\u202e\\u2028"');
  const projected = projectRootAX({ nodes: [
    { nodeId: "root", ignored: false, role: { value: "RootWebArea" }, childIds: ["a", "b"] },
    { nodeId: "a", ignored: false, role: { value: "button" }, name: { value: unsafe },
      properties: [{ name: "disabled", value: { type: "boolean", value: false } }] },
    { nodeId: "b", ignored: false, role: { value: "button" } },
  ] });
  assert.equal(projected.nodes[0].name, unsafe);
  assert.deepEqual(projected.nodes.map(({ states }) => states), [{ disabled: false }, {}]);
});

test("only the loaded main document is observed", { timeout: 35_000 }, async () => {
  const gate = scriptGate();
  let childHits = 0;
  let witnesses = 0;
  await local((request, response) => {
    switch (request.url) {
      case "/":
        html(response, '<button>Main sentinel</button><iframe src="/child"></iframe><script defer src="/wait.js"></script>');
        break;
      case "/child":
        childHits++;
        html(response, `<button>Child sentinel</button><script>
          history.replaceState(null, '', '#child-ready');
          fetch('/child-witness?' + encodeURIComponent(location.hash));
        </script>`);
        break;
      case "/child-witness?%23child-ready": witnesses++; gate.signal(); response.writeHead(204).end(); break;
      case "/wait.js": gate.wait(response); break;
      default: response.writeHead(404).end();
    }
  }, async (origin) => {
    try {
      await sandboxed(async (browser) => {
        const page = await browser.newPage();
        await page.goto(origin, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: "Main sentinel" }).waitFor();
        await page.frameLocator("iframe").getByRole("button", { name: "Child sentinel" }).waitFor();
      });
      gate.assertWitnessRelease();
      assert.ok(childHits && witnesses);
      childHits = witnesses = 0;
      gate.reset();
      const result = await command(["inspect", origin]);
      gate.assertWitnessRelease();
      assert.equal(result.code, 0);
      assert.ok(childHits && witnesses, "the actual inspection loaded the child and witnessed its new fragment");
      assert.match(result.stdout.toString(), /Main sentinel/);
      assert.doesNotMatch(result.stdout.toString(), /Child sentinel/);
      assert.ok(result.stdout.includes(SCOPE_NOTE));
    } finally { gate.reset(); }
  });
});

test("navigation cannot widen the observation", { timeout: 85_000 }, async (t) => {
  const gate = scriptGate();
  const destinations = new Map<string, number>();
  const witnesses: string[][] = [];
  await local((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    switch (url.pathname) {
      case "/": html(response, "<button>Direct</button>"); break;
      case "/redirect": response.writeHead(302, { Location: "/destination" }).end(); break;
      case "/cross": html(response, "<script>location.replace('/destination')</script><button>Cross</button>"); break;
      case "/change": html(response, "<script>history.pushState(null, '', '/destination')</script><button>Changed</button>"); break;
      case "/pushState":
      case "/replaceState": {
        const method = url.pathname.slice(1);
        html(response, `<script>
          const original = location.href;
          history.${method}(null, '', '/destination');
          const changed = location.pathname;
          history.${method}(null, '', original);
          fetch('/route-witness?' + new URLSearchParams({ changed, restored: location.pathname }));
        </script><script defer src="/wait.js"></script><button>Restored</button>`);
        break;
      }
      case "/route-witness":
        witnesses.push([url.searchParams.get("changed") ?? "", url.searchParams.get("restored") ?? ""]);
        gate.signal();
        response.writeHead(204).end();
        break;
      case "/wait.js": gate.wait(response); break;
      case "/actions": html(response, `<a href="/link-hit">Link</a>
        <button onclick="fetch('/button-hit')">Action</button>
        <button onclick="window.open('/popup-hit')">Popup</button>`); break;
      case "/destination":
      case "/link-hit":
      case "/button-hit":
      case "/popup-hit":
        destinations.set(url.pathname, (destinations.get(url.pathname) ?? 0) + 1);
        html(response, "<button>Unexpected destination</button>");
        break;
      default: response.writeHead(404).end();
    }
  }, async (origin) => {
    try {
      assert.equal((await command(["inspect", `${origin}/?value=1#test`])).code, 0);
      for (const path of ["/redirect", "/cross", "/change"]) {
        unavailable(await command(["inspect", origin + path]));
      }
      await sandboxed(async (browser) => {
        for (const method of ["pushState", "replaceState"]) {
          const path = `/${method}`;
          gate.reset();
          const page = await browser.newPage();
          const cdp = await page.context().newCDPSession(page);
          const seen: string[] = [];
          let root: string | undefined;
          cdp.on("Page.frameNavigated", ({ frame }) => { if (!frame.parentId) root = frame.id; });
          cdp.on("Page.navigatedWithinDocument", ({ frameId, url }) => { if (frameId === root) seen.push(url); });
          await cdp.send("Page.enable");
          await page.goto(origin + path, { waitUntil: "domcontentloaded" });
          gate.assertWitnessRelease();
          await cdp.send("Page.getNavigationHistory");
          assert.deepEqual(seen, [origin + "/destination", origin + path]);
          assert.deepEqual(witnesses.at(-1), ["/destination", path]);
          await page.close();
          gate.reset();
          witnesses.length = 0;
          unavailable(await command(["inspect", origin + path]));
          gate.assertWitnessRelease();
          assert.deepEqual(witnesses, [["/destination", path]]);
          assert.equal(destinations.get("/destination") ?? 0, 0);
        }
        const page = await browser.newPage();
        await page.goto(`${origin}/actions`);
        const clicked = page.waitForResponse((response) => response.url().endsWith("/button-hit"));
        await page.getByRole("button", { name: "Action" }).click();
        await clicked;
        const popup = page.waitForEvent("popup");
        await page.getByRole("button", { name: "Popup" }).click();
        await (await popup).waitForLoadState();
        await page.getByRole("link", { name: "Link" }).click();
        for (const path of ["/button-hit", "/popup-hit", "/link-hit"]) assert.equal(destinations.get(path), 1);
        destinations.clear();
        assert.equal((await command(["inspect", `${origin}/actions`])).code, 0);
        assert.equal(destinations.size, 0);
        const cdp = await page.context().newCDPSession(page);
        const send = t.mock.method(cdp, "send");
        const detach = t.mock.method(cdp, "detach");
        const attach = t.mock.method(page.context(), "newCDPSession", async () => cdp);
        await observeRootAX(page);
        assert.equal(send.mock.callCount(), 1);
        const [method, parameters, options] = send.mock.calls[0].arguments;
        assert.equal(method, "Accessibility.getFullAXTree");
        assert.equal(parameters, undefined);
        assert.ok(options?.signal && options.timeout > 0);
        assert.equal(attach.mock.callCount(), 1);
        assert.equal(detach.mock.callCount(), 1);
      });
    } finally { gate.reset(); }
  });
});

test("routed HTTP requests admit only bodyless GET", { timeout: 40_000 }, async () => {
  const gate = scriptGate();
  let posts = 0;
  let css = 0;
  let script = 0;
  const witnesses: string[] = [];
  await local((request, response) => {
    switch (request.url) {
      case "/": html(response, `<link rel="stylesheet" href="/style.css"><script defer src="/run.js"></script>
        <script defer src="/wait.js"></script><button>Read-only sentinel</button>`); break;
      case "/style.css": css++; response.writeHead(200, { "Content-Type": "text/css" }).end("button { color: black; }"); break;
      case "/run.js":
        script++;
        response.writeHead(200, { "Content-Type": "text/javascript" }).end(`
          fetch('/post', { method: 'POST', body: 'synthetic' }).then(
            (result) => fetch('/witness-' + (result.status === 201 ? 'allowed' : 'unexpected')),
            () => fetch('/witness-blocked')
          );
        `);
        break;
      case "/post":
        if (request.method !== "POST") { response.writeHead(405).end(); break; }
        posts++;
        request.resume();
        response.writeHead(201).end();
        break;
      case "/witness-allowed":
      case "/witness-blocked":
      case "/witness-unexpected":
        witnesses.push(request.url);
        gate.signal();
        response.writeHead(204).end();
        break;
      case "/wait.js": gate.wait(response); break;
      default: response.writeHead(404).end();
    }
  }, async (origin) => {
    try {
      await sandboxed(async (browser) => {
        const page = await browser.newPage();
        await page.goto(origin, { waitUntil: "domcontentloaded" });
      });
      gate.assertWitnessRelease();
      assert.deepEqual(witnesses, ["/witness-allowed"]);
      assert.equal(posts, 1);
      gate.reset();
      witnesses.length = 0;
      posts = css = script = 0;
      const result = await command(["inspect", origin]);
      gate.assertWitnessRelease();
      assert.deepEqual(witnesses, ["/witness-blocked"]);
      assert.equal(posts, 0);
      assert.ok(css > 0 && script > 0);
      assert.equal(result.code, 0);
      assert.ok(result.stdout.includes('button name="Read-only sentinel"'));
    } finally { gate.reset(); }
  });
});

test("fixture server serves only its loopback allowlist", async () => {
  const fixture = await startFixtureServer();
  try {
    assert.equal(new URL(fixture.origin).hostname, "127.0.0.1");
    for (const [path, contentType] of [
      ["/clear", "text/html"], ["/assets/styles.css", "text/css"], ["/assets/create-item.js", "text/javascript"],
    ]) {
      const response = await fetch(fixture.origin + path);
      assert.equal(response.status, 200);
      assert.ok(response.headers.get("content-type")?.startsWith(contentType));
      assert.doesNotMatch(await response.text(), /https?:\/\//);
    }
    assert.equal((await fetch(fixture.origin + "/unknown")).status, 404);
    assert.equal((await fetch(fixture.origin + "/clear?query")).status, 404);
    assert.equal((await fetch(fixture.origin + "/clear", { method: "POST" })).status, 405);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request(fixture.origin + "/clear", { headers: { Host: "example.invalid" } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject).end();
    });
    assert.equal(status, 400);
    assert.match(await (await fetch(fixture.origin + "/clear")).text(), /<ul id="items"><\/ul>/);
  } finally {
    await fixture.close();
  }
});

test("evidence stays scoped to local output", { timeout: 30_000 }, async () => {
  const traffic: Array<[string | undefined, string | undefined, number]> = [];
  const cwd = await mkdtemp(join(tmpdir(), "appready-evidence-test-"));
  try {
    await local((request, response) => {
      let bytes = 0;
      request.on("data", (chunk: Buffer) => { bytes += chunk.length; });
      request.on("end", () => {
        traffic.push([request.method, request.url, bytes]);
        if (request.url === "/fail?private-url") response.writeHead(500).end("private-response");
        else html(response, `<button aria-describedby="hint">Allowed sentinel</button>
          <div id="hint" hidden>private-description</div>
          <p>private-static-text</p><textarea aria-label="Synthetic field">private-value</textarea>
          <a href="/private-link">Synthetic link</a><script>console.log('private-console')</script>`);
      });
    }, async (origin) => {
      const result = await command(["inspect", `${origin}/?private-query`], cwd);
      assert.equal(result.code, 0);
      assert.ok(result.stdout.includes("Allowed sentinel"));
      assert.equal(result.stderr, "");
      assert.doesNotMatch(result.stdout.toString(), /private-(?:description|static-text|value|link|console|query)/);
      unavailable(await command(["inspect", `${origin}/fail?private-url`], cwd));
      assert.deepEqual(traffic, [["GET", "/?private-query", 0], ["GET", "/fail?private-url", 0]]);
      assert.deepEqual(await readdir(cwd), []);
    });
  } finally {
    await rmdir(cwd);
  }
});
