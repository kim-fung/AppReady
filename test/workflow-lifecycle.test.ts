import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { join, relative } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import type { BrowserContext, Route } from "playwright";
import { startFixtureServer } from "../fixtures/server.ts";
import { runCli } from "../src/cli.ts";
import type { WorkflowStep } from "../src/workflow.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const bundled = fileURLToPath(new URL("../fixtures/create-and-confirm.json", import.meta.url));
const exec = promisify(execFile);
const windowsTest = process.platform === "win32" ? test : test.skip;
const confirmation = "Synthetic completed item";
const first: WorkflowStep = { action: "click", name: "Begin" };
const later: WorkflowStep = { action: "click", name: "Later witness" };
const confirm: WorkflowStep = { action: "assertText", text: confirmation };
const faultSentinel = "synthetic-private-transport-detail";
const passReport = "Workflow passed: exact visible confirmation observed for this declaration and environment.\n";
const transportError = "workflow: runner error; browser or transport unavailable.\n";
const cleanupError = "workflow: runner error; browser cleanup could not be confirmed.\n";
const deadlineError = "workflow: runner error; work deadline exceeded.\n";
const interrupted = "workflow: runner error; interrupted.\n";
const pending = () => Promise.withResolvers<void>();

function run(url: string, file: string, signal?: AbortSignal, machine = false) {
  const streams = { stdout: "", stderr: "" };
  const result = runCli(["workflow", ...(machine ? ["--json"] : []), url, relative(process.cwd(), file)], {
    signal,
    stdout: (text) => { streams.stdout += text; },
    stderr: (text) => { streams.stderr += text; },
  }).then((code) => ({ code, ...streams }));
  return { streams, result };
}

function machineError(reason: string, cleanupUnconfirmed?: true) {
  const outcome = { kind: "runner-error", reason, ...(cleanupUnconfirmed ? { cleanupUnconfirmed } : {}) };
  return { code: 2, stdout: `${JSON.stringify({ schemaVersion: 1, outcome })}\n`, stderr: "" };
}

async function declaration(t: TestContext, steps: WorkflowStep[]) {
  const dir = await mkdtemp(join(process.cwd(), ".appready-lifecycle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "run.json");
  await writeFile(path, JSON.stringify({ version: 1, steps }));
  return path;
}

async function before<T>(promise: Promise<T>, wait = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Synthetic lifecycle witness timed out")), wait);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function observeContexts(t: TestContext, observe: (context: BrowserContext) => void) {
  const launch = chromium.launch.bind(chromium);
  t.mock.method(chromium, "launch", async (...args: Parameters<typeof launch>) => {
    assert.equal(args[0]?.chromiumSandbox, true);
    const browser = await launch(...args);
    const open = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async (...options: Parameters<typeof open>) => {
      const context = await open(...options);
      observe(context);
      return context;
    });
    return browser;
  });
}

windowsTest("the unchanged paired declaration repeats through standalone CLI and fresh real page state", { timeout: 50_000 }, async (t) => {
  const server = await startFixtureServer();
  t.after(() => server.close());
  const bytes = await readFile(bundled);
  const item: string = JSON.parse(bytes.toString()).steps[0].value;
  const dom: { context: BrowserContext; initial: string[]; final?: string[] }[] = [];
  observeContexts(t, (context) => {
    const open = context.newPage.bind(context);
    t.mock.method(context, "newPage", async () => {
      const page = await open();
      const goto = page.goto.bind(page);
      let witness: (typeof dom)[number];
      t.mock.method(page, "goto", async (...args: Parameters<typeof goto>) => {
        const response = await goto(...args);
        witness = { context, initial: await page.locator("#items li").allTextContents() };
        dom.push(witness);
        return response;
      });
      const close = context.close.bind(context);
      t.mock.method(context, "close", async () => {
        try {
          witness.final = await page.locator("#items li").allTextContents();
        } finally {
          await close();
        }
      });
      return page;
    });
  });
  for (const [fixture, expectedCode] of [["clear", 0], ["impaired", 1]] as const) {
    const url = `${server.origin}/${fixture}`;
    const reports = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const subprocess = await exec(process.execPath, [cli, "workflow", url, relative(process.cwd(), bundled)],
        { timeout: 23_000 }).then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
        (error: NodeJS.ErrnoException & { stdout: string; stderr: string }) => {
          if (error.code !== 1) throw error;
          return { code: 1, stdout: error.stdout, stderr: error.stderr };
        },
      );
      assert.equal(subprocess.code, expectedCode);
      assert.equal(subprocess.stderr, "");
      assert.deepEqual(await run(url, bundled).result, subprocess);
      reports.push(subprocess.stdout);
    }
    assert.equal(reports[0], reports[1]);
    if (fixture === "clear") assert.equal(reports[0], passReport);
    else assert.match(reports[0], /step 2.*zero exact matches.*one unnamed main-document button/i);
  }
  assert.equal(new Set(dom.map(({ context }) => context)).size, 4);
  assert.deepEqual(dom.map(({ initial, final }) => [initial, final]), [[[], [item]], [[], [item]], [[], []], [[], []]]);
  assert.deepEqual(await readFile(bundled), bytes);
});

async function host(holdRoot: boolean) {
  const held = Promise.withResolvers<ServerResponse>();
  const release = pending();
  const html = `<!doctype html><meta charset="utf-8"><button id="begin">Begin</button>
    <button id="later">Later witness</button><p id="confirmation">${holdRoot ? confirmation : ""}</p>
    <output id="later-count">0</output><script>
      document.querySelector('#later').onclick = () => { document.querySelector('#later-count').value = '1'; };
      document.querySelector('#begin').onclick = async () => {
        const response = await fetch('/confirmation-data');
        document.querySelector('#confirmation').textContent = await response.text();
      };
    </script>`;
  const server = createServer((request, response) => {
    const root = request.method === "GET" && request.url === "/";
    const data = request.method === "GET" && request.url === "/confirmation-data";
    if (!root && !data) return response.writeHead(404).end();
    const send = () => {
      if (!response.destroyed) response.writeHead(200, {
        "content-type": root ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
      }).end(root ? html : confirmation);
    };
    if (root === holdRoot) {
      held.resolve(response);
      void release.promise.then(send);
    } else send();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}/`, held: held.promise, release: release.resolve,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

windowsTest("cancelling one held real replay closes only its context before release or deadline", { timeout: 30_000 }, async (t) => {
  const file = await declaration(t, [first, confirm, later, confirm]);
  const peerFile = await declaration(t, [confirm]);
  const cancelled = await host(false);
  const controller = new AbortController();
  let peer: Awaited<ReturnType<typeof host>> | undefined;
  const closed = new Set<BrowserContext>();
  const contexts = new Map<string, BrowserContext>();
  const cancelledClosed = pending();
  const dispatch: string[] = [];
  const lateCounters: string[] = [];
  const replays: ReturnType<typeof run>[] = [];
  try {
    peer = await host(true);
    observeContexts(t, (context) => {
      const open = context.newPage.bind(context);
      context.on("request", (request) => {
        const url = new URL(request.url());
        contexts.set(url.origin, context);
      });
      context.on("close", () => {
        closed.add(context);
        if (context === contexts.get(new URL(cancelled.url).origin)) cancelledClosed.resolve();
      });
      t.mock.method(context, "newPage", async () => {
        const page = await open();
        const frame = page.mainFrame();
        const query = frame.getByRole.bind(frame);
        t.mock.method(frame, "getByRole", (...args: Parameters<typeof query>) => {
          const locator = query(...args);
          const handles = locator.elementHandles.bind(locator);
          t.mock.method(locator, "elementHandles", async () => {
            const matches = await handles();
            for (const handle of matches) {
              const click = handle.click.bind(handle);
              t.mock.method(handle, "click", (...options: Parameters<typeof click>) => {
                if (!options[0]?.trial) dispatch.push(String(args[1]?.name));
                return click(...options);
              });
            }
            return matches;
          });
          return locator;
        });
        const close = context.close.bind(context);
        t.mock.method(context, "close", async () => {
          try {
            if (page.url() === cancelled.url) {
              lateCounters.push(await page.locator("#later-count").textContent({ timeout: 500 }) ?? "");
            }
          } finally {
            await close();
          }
        });
        return page;
      });
    });
    const started = performance.now();
    const other = run(peer.url, peerFile);
    const runToCancel = run(cancelled.url, file, controller.signal);
    replays.push(other, runToCancel);
    const [held, peerHeld] = await before(Promise.all([cancelled.held, peer.held]));
    const interruptedContext = contexts.get(new URL(cancelled.url).origin);
    const peerContext = contexts.get(new URL(peer.url).origin);
    assert.ok(interruptedContext && peerContext && interruptedContext !== peerContext);
    assert.equal(closed.size, 0);
    assert.deepEqual(runToCancel.streams, { stdout: "", stderr: "" });
    controller.abort();
    const [result] = await before(Promise.all([runToCancel.result, cancelledClosed.promise]), 4_000);
    assert.ok(performance.now() - started < 17_000);
    assert.equal(held.headersSent, false);
    assert.equal(peerHeld.headersSent, false);
    assert.deepEqual([...closed], [interruptedContext]);
    assert.deepEqual(lateCounters, ["0"]);
    assert.deepEqual(dispatch, ["Begin"]);
    assert.deepEqual(result, { code: 2, stdout: "", stderr: interrupted });
    assert.deepEqual(other.streams, { stdout: "", stderr: "" });
    peer.release();
    assert.deepEqual(await before(other.result), { code: 0, stdout: passReport, stderr: "" });
    assert.equal(closed.has(peerContext), true);
  } finally {
    controller.abort();
    cancelled.release();
    peer?.release();
    await Promise.allSettled(replays.map(({ result }) => result));
    await Promise.all([cancelled.close(), peer?.close()]);
  }
});

type MockOptions = {
  pendingClick?: boolean; gateBrowserClose?: boolean; lateContext?: boolean; missing?: boolean;
  stalledClose?: boolean; lateScope?: boolean; expireWork?: boolean; failRead?: boolean;
  disconnectDuringDetach?: boolean; gateContextClose?: boolean; failCleanup?: boolean; scopeDuringContextClose?: boolean;
  wrongWorld?: boolean; confirmationBucket?: string; lateConfirmation?: boolean;
};

function installLifecycleDouble(t: TestContext, options: MockOptions) {
  const url = "http://127.0.0.1:1/synthetic-lifecycle";
  const clickStarted = pending();
  const clickAborted = pending();
  const closingBrowser = pending();
  const releaseBrowser = pending();
  const contextRequested = pending();
  const releaseContext = pending();
  const contextClosing = pending();
  const finishClose = pending();
  const contextClosed = pending();
  const operations: string[] = [];
  let router: (route: Route) => Promise<void>;
  const browser = Object.assign(new EventEmitter(), {
    newContext: async () => {
      contextRequested.resolve();
      if (options.lateContext) await releaseContext.promise;
      return context;
    },
    close: async () => {
      operations.push("browser close");
      closingBrowser.resolve();
      if (options.gateBrowserClose) await releaseBrowser.promise;
      if (options.failCleanup) throw new Error(faultSentinel);
      browser.emit("disconnected");
    },
  });
  const context = Object.assign(new EventEmitter(), {
    newPage: async () => page,
    pages: () => [page],
    newCDPSession: async () => cdp,
    route: async (_pattern: string, handler: typeof router) => { router = handler; },
    close: async () => {
      operations.push("context close");
      contextClosing.resolve();
      if (options.gateContextClose) await finishClose.promise;
      if (options.scopeDuringContextClose) page.emit("frameattached", {});
      if (options.failCleanup) throw new Error(faultSentinel);
      if (options.stalledClose) await new Promise<never>(() => {});
      page.emit("close");
      context.emit("close");
      contextClosed.resolve();
    },
  });
  const cdp = Object.assign(new EventEmitter(), {
    send: async (method: string, params?: Record<string, unknown>) => {
      switch (method) {
        case "Page.getNavigationHistory": return { entries: [{ url }], currentIndex: 0 };
        case "Page.createIsolatedWorld":
          assert.equal(params?.frameId, "main");
          assert.equal(params?.grantUniveralAccess, false);
          cdp.emit("Runtime.executionContextCreated", {
            context: { id: 8, name: params?.worldName, uniqueId: "test-only-confirmation-context",
              auxData: { frameId: options.wrongWorld ? "other" : "main", type: "isolated" } },
          });
          return { executionContextId: 8 };
        case "Runtime.callFunctionOn":
          assert.equal(params?.uniqueContextId, "test-only-confirmation-context");
          operations.push("assert");
          if (options.failRead) throw new Error(faultSentinel);
          if (options.lateConfirmation) {
            const then = performance.now();
            t.mock.method(performance, "now", () => then + 1_600);
          }
          return { result: { type: "string", value: options.confirmationBucket ?? "confirmed" } };
        default: return {};
      }
    },
    detach: async () => {
      if (options.lateScope) page.emit("frameattached", {});
      if (options.disconnectDuringDetach) browser.emit("disconnected");
      cdp.emit("close");
    },
  });
  const frame = {
    page: () => page,
    url: () => url,
    getByRole: (_role: string, { name }: { name: string }) => ({
      evaluateAll: async () => "click",
      elementHandles: async () => options.missing ? [] : [{ dispose: async () => {},
        click: async ({ signal, trial }: { signal: AbortSignal; trial?: boolean }) => {
        if (trial) return;
        operations.push(name);
        clickStarted.resolve();
        if (options.expireWork) {
          const then = performance.now();
          t.mock.method(performance, "now", () => then + 18_000);
        }
        if (options.pendingClick) await new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => {
            clickAborted.resolve();
            reject(new Error(faultSentinel));
          }, { once: true });
        });
      } }],
    }),
  };
  const page = Object.assign(new EventEmitter(), {
    context: () => context,
    url: () => url,
    mainFrame: () => frame,
    frames: () => [frame],
    isClosed: () => false,
    goto: async () => {
      await router({
        request: () => ({
          frame: () => frame, isNavigationRequest: () => true, method: () => "GET",
          postDataBuffer: () => null, url: () => url, headersArray: async () => [],
        }),
        fetch: async () => ({ status: () => 200, headers: () => ({}), dispose: async () => {} }),
        fulfill: async () => {},
      } as unknown as Route);
      cdp.emit("Page.frameNavigated", { frame: { id: "main", url, loaderId: "initial" } });
      return { ok: () => true };
    },
  });
  t.mock.method(chromium, "launch", async () => browser);
  async function lateRequest(method: string, passive: boolean) {
    const request = {
      frame: () => frame, isNavigationRequest: () => false, method: () => method,
      postDataBuffer: () => null, url: () => url, headersArray: async () => [],
    };
    if (passive) {
      context.emit("request", request);
      return;
    }
    await router({
      request: () => request,
      fetch: async () => { operations.push("late forward"); },
      abort: async () => { operations.push("late abort"); },
    } as unknown as Route);
  }
  return {
    url, clickStarted, clickAborted, closingBrowser, releaseBrowser, contextRequested,
    releaseContext, contextClosing, finishClose, contextClosed, operations, lateRequest,
    disconnect: () => browser.emit("disconnected"),
  };
}

windowsTest("mock transport loss during a pending click is sticky and emits no provisional output", async (t) => {
  const file = await declaration(t, [first, later, confirm]);
  const mock = installLifecycleDouble(t, { pendingClick: true, gateBrowserClose: true });
  const replay = run(mock.url, file);
  try {
    await before(mock.clickStarted.promise);
    assert.deepEqual(mock.operations, ["Begin"]);
    mock.disconnect();
    await before(Promise.all([mock.clickAborted.promise, mock.closingBrowser.promise]));
    assert.deepEqual(mock.operations, ["Begin", "context close", "browser close"]);
    assert.deepEqual(replay.streams, { stdout: "", stderr: "" });
  } finally {
    mock.releaseBrowser.resolve();
  }
  assert.deepEqual(await before(replay.result), { code: 2, stdout: "", stderr: transportError });
});

windowsTest("mock expected close notifications allow success only after owner teardown", async (t) => {
  const file = await declaration(t, [first, later, confirm]);
  const mock = installLifecycleDouble(t, { gateBrowserClose: true });
  const replay = run(mock.url, file);
  try {
    await before(mock.closingBrowser.promise);
    assert.deepEqual(mock.operations, ["Begin", "Later witness", "assert", "context close", "browser close"]);
    assert.deepEqual(replay.streams, { stdout: "", stderr: "" });
  } finally {
    mock.releaseBrowser.resolve();
  }
  assert.deepEqual(await before(replay.result), { code: 0, stdout: passReport, stderr: "" });
});

windowsTest("mock late context acquired after cancellation is disposed after settlement", async (t) => {
  const file = await declaration(t, [first, later, confirm]);
  const mock = installLifecycleDouble(t, { lateContext: true });
  const controller = new AbortController();
  const replay = run(mock.url, file, controller.signal);
  try {
    await before(mock.contextRequested.promise);
    controller.abort();
    assert.deepEqual(await before(replay.result), { code: 2, stdout: "", stderr: interrupted });
    assert.deepEqual(mock.operations, ["browser close"]);
  } finally {
    mock.releaseContext.resolve();
  }
  await before(mock.contextClosed.promise);
  assert.deepEqual(mock.operations, ["browser close", "context close"]);
});

for (const missing of [false, true]) {
  windowsTest(`mock unconfirmed context cleanup suppresses a candidate ${missing ? "finding" : "pass"}`, async (t) => {
    const file = await declaration(t, [first, later, confirm]);
    const mock = installLifecycleDouble(t, { stalledClose: true, missing });
    const result = await before(run(mock.url, file).result);
    assert.deepEqual(mock.operations, missing ? ["context close", "browser close"]
      : ["Begin", "Later witness", "assert", "context close", "browser close"]);
    assert.deepEqual(result, { code: 2, stdout: "", stderr: cleanupError });
  });

  windowsTest(`machine workflow withholds candidate ${missing ? "finding" : "pass"} through unconfirmed cleanup`, async (t) => {
    const file = await declaration(t, [first, confirm]);
    const mock = installLifecycleDouble(t, { missing, failCleanup: true, gateBrowserClose: true });
    const replay = run(mock.url, file, undefined, true);
    try {
      await before(mock.closingBrowser.promise);
      assert.deepEqual(replay.streams, { stdout: "", stderr: "" });
    } finally {
      mock.releaseBrowser.resolve();
    }
    assert.deepEqual(await before(replay.result), machineError("cleanup"));
  });

  windowsTest(`expired work still classifies scope during held cleanup of a ${missing ? "finding" : "pass"}`, async (t) => {
    const file = await declaration(t, [first, confirm]);
    const mock = installLifecycleDouble(t, { gateContextClose: true, missing });
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 17_000 ? deadline.signal : timeout(ms));
    const replay = run(mock.url, file);
    try {
      await before(mock.contextClosing.promise);
      deadline.abort(new DOMException("Work expired", "TimeoutError"));
      await mock.lateRequest("GET", false);
      // The finding case uses Playwright's passive event surface exclusively,
      // as when context.close() prevents a callback from being dispatched.
      await mock.lateRequest("POST", missing);
      assert.equal(mock.operations.filter((event) => event === "late abort").length, missing ? 1 : 2);
      assert.ok(!mock.operations.includes("late forward"));
      assert.deepEqual(replay.streams, { stdout: "", stderr: "" });
    } finally {
      mock.finishClose.resolve();
    }
    assert.deepEqual(await before(replay.result), { code: 2, stdout: "",
      stderr: "workflow: runner error; page or intercepted request left the declared scope.\n" });
  });
}

windowsTest("mock operation failure retains its diagnostic when both owned closes fail", async (t) => {
  const file = await declaration(t, [first, confirm]);
  const mock = installLifecycleDouble(t, { failRead: true, failCleanup: true, scopeDuringContextClose: true });
  assert.deepEqual(await before(run(mock.url, file).result), { code: 2, stdout: "",
    stderr: "workflow: runner error; action or observation unavailable. Browser cleanup could not be confirmed.\n" });
  assert.deepEqual(mock.operations, ["Begin", "assert", "context close", "browser close"]);
});

windowsTest("machine workflow retains its first fault with only the secondary cleanup fact", async (t) => {
  const file = await declaration(t, [first, confirm]);
  const mock = installLifecycleDouble(t, { failRead: true, failCleanup: true, scopeDuringContextClose: true });
  assert.deepEqual(await before(run(mock.url, file, undefined, true).result), machineError("action", true));
  assert.deepEqual(mock.operations, ["Begin", "assert", "context close", "browser close"]);
});

windowsTest("mock expiry of the shared work deadline stops replay with the fixed deadline error", async (t) => {
  const file = await declaration(t, [first, later, confirm]);
  const mock = installLifecycleDouble(t, { expireWork: true });
  const result = await before(run(mock.url, file).result);
  assert.deepEqual(mock.operations, ["Begin", "context close", "browser close"]);
  assert.deepEqual(result, { code: 2, stdout: "", stderr: deadlineError });
});

windowsTest("a late mocked scope event during teardown suppresses a confirmed candidate", async (t) => {
  const file = await declaration(t, [first, later, confirm]);
  const mock = installLifecycleDouble(t, { lateScope: true });
  const result = await before(run(mock.url, file).result);
  assert.deepEqual(mock.operations, ["Begin", "Later witness", "assert", "context close", "browser close"]);
  assert.deepEqual(result, { code: 2, stdout: "",
    stderr: "workflow: runner error; page or intercepted request left the declared scope.\n" });
});

windowsTest("mock browser loss during session detach is still premature until owner browser close", async (t) => {
  const file = await declaration(t, [first, confirm]);
  const mock = installLifecycleDouble(t, { disconnectDuringDetach: true });
  assert.deepEqual(await before(run(mock.url, file).result), { code: 2, stdout: "", stderr: transportError });
  assert.deepEqual(mock.operations, ["Begin", "assert", "context close", "browser close"]);
});

windowsTest("a strict read rejection is operational, redacted, and prevents later dispatch", async (t) => {
  const file = await declaration(t, [first, confirm, later, confirm]);
  const mock = installLifecycleDouble(t, { failRead: true });
  assert.deepEqual(await before(run(mock.url, file).result), {
    code: 2, stdout: "", stderr: "workflow: runner error; action or observation unavailable.\n",
  });
  assert.deepEqual(mock.operations, ["Begin", "assert", "context close", "browser close"]);
});

for (const [label, options] of [
  ["wrong-frame world", { wrongWorld: true }],
  ["invalid bucket", { confirmationBucket: faultSentinel }],
  ["premature negative bucket", { confirmationBucket: "zero" }],
  ["confirmation received after the host cutoff", { lateConfirmation: true }],
] as const satisfies readonly [string, MockOptions][]) {
  windowsTest(`confirmation rejects a mocked ${label} without a verdict`, async (t) => {
    const file = await declaration(t, [first, confirm, later, confirm]);
    const mock = installLifecycleDouble(t, options);
    assert.deepEqual(await before(run(mock.url, file).result), { code: 2, stdout: "",
      stderr: "workflow: runner error; action or observation unavailable.\n" });
    assert.deepEqual(mock.operations, "wrongWorld" in options
      ? ["Begin", "context close", "browser close"] : ["Begin", "assert", "context close", "browser close"]);
  });
}
