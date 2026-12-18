import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import type { Browser, BrowserContext } from "playwright";
import { startFixtureServer } from "../fixtures/server.ts";
import { capturePage } from "../src/capture.ts";
import { renderCompare, runCli } from "../src/cli.ts";
import { compareFixtures, compareObservations } from "../src/compare.ts";
import type { CompareOptions } from "../src/compare.ts";
import type { Observation } from "../src/evidence.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const knownReport = [
  "Difference: the Create button has no accessible name in impaired.",
  'Clear: button name="Create"',
  "Impaired: button no accessible name",
  "Scope: main document only; embedded frames not inspected.",
  "Workflow not run.",
  "",
].join("\n");

function command(args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args], { encoding: "buffer", timeout: 25_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: error?.code ?? 0, stdout, stderr: stderr.toString("utf8") });
    });
  });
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

test("compare prints the exact live Create contrast first", { timeout: 30_000 }, async () => {
  const result = await command(["compare"]);
  assert.deepEqual(result.stdout, Buffer.from(knownReport), "compare should display the live Create name contrast");
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  const fixture = await startFixtureServer();
  try {
    await sandboxed(async (browser) => {
      for (const [variant, expected] of [["clear", "Create"], ["impaired", ""]]) {
        const page = await browser.newPage();
        try {
          await page.goto(`${fixture.origin}/${variant}`);
          const cdp = await page.context().newCDPSession(page);
          const { nodes } = await cdp.send("Accessibility.getFullAXTree");
          const buttons = nodes.filter((node) => !node.ignored && node.role?.value === "button");
          assert.equal(buttons.length, 1);
          assert.equal(buttons[0].name?.value, expected);
          await cdp.detach();
        } finally { await page.close(); }
      }
    });
  } finally { await fixture.close(); }
});

test("paired forms create and reset with the same visible confirmation", { timeout: 30_000 }, async () => {
  const fixture = await startFixtureServer();
  try {
    const clear = await fetch(`${fixture.origin}/clear`);
    const impaired = await fetch(`${fixture.origin}/impaired`);
    assert.equal(clear.status, 200);
    assert.equal(impaired.status, 200);
    const [clearMarkup, impairedMarkup] = await Promise.all([clear.text(), impaired.text()]);
    assert.equal(impairedMarkup, clearMarkup.replace("<span>Create", '<span aria-hidden="true">Create'));
    for (const path of ["/assets/styles.css", "/assets/create-item.js"]) {
      const downloads = await Promise.all(["clear", "impaired"].map((variant) =>
        fetch(fixture.origin + path, { headers: { Referer: `${fixture.origin}/${variant}` } })));
      assert.ok(downloads.every((response) => response.ok));
      const [left, right] = await Promise.all(downloads.map((response) => response.text()));
      assert.equal(left, right);
    }
    await sandboxed(async (browser) => {
      for (const variant of ["clear", "impaired"]) {
        const page = await browser.newPage();
        try {
          const url = `${fixture.origin}/${variant}`;
          await page.goto(url);
          const input = page.locator("#item-name");
          const button = page.locator('button[type="submit"]');
          const items = page.locator("#items > li");
          assert.equal(await button.innerText(), "Create");
          assert.equal(await button.isVisible(), true);
          assert.equal(await items.count(), 0);

          const exact = `<${variant} synthetic item>`;
          await input.fill(exact);
          await button.click();
          assert.equal(await items.innerText(), exact);
          assert.equal(await items.isVisible(), true);
          assert.equal(await items.locator("*").count(), 0);
          assert.equal(await input.inputValue(), "");
          assert.equal(page.url(), url);

          await page.reload();
          assert.equal(await items.count(), 0);
          await input.fill(`Keyboard ${variant}`);
          await input.press("Tab");
          assert.equal(await button.evaluate((element) => element === document.activeElement), true);
          await page.keyboard.press("Space");
          assert.equal(await items.innerText(), `Keyboard ${variant}`);
          assert.equal(page.url(), url);
          await page.reload();
          assert.equal(await items.count(), 0);
        } finally { await page.close(); }
      }
    });
  } finally { await fixture.close(); }
});

function buttons(...names: string[]): Observation {
  return { nodes: names.map((name) => ({ role: "button", name, states: {} })) };
}

async function cliResult(args: string[], options: { compare?: typeof compareFixtures; signal?: AbortSignal } = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, {
    ...options,
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
  });
  return { code, stdout, stderr };
}

test("equivalent and near-match names are not the known contrast", () => {
  for (const exact of ["Create", ""]) {
    const equal = compareObservations(buttons(exact), buttons(exact));
    assert.equal(equal.kind, "equal");
    const formatted = exact ? 'name="Create"' : "no accessible name";
    assert.deepEqual(renderCompare(equal).split("\n").slice(0, 3), [
      "No Create name contrast observed.", `Clear: button ${formatted}`, `Impaired: button ${formatted}`,
    ]);
  }
  for (const impaired of ["Create", ""]) {
    const nearMatch = compareObservations(buttons("Create "), buttons(impaired));
    assert.equal(nearMatch.kind, "different");
    assert.deepEqual(renderCompare(nearMatch).split("\n").slice(0, 3), [
      "Difference: observed button names differ outside the expected Create contrast.",
      'Clear: button name="Create "',
      impaired ? 'Impaired: button name="Create"' : "Impaired: button no accessible name",
    ]);
  }
});

test("missing ambiguous and unavailable evidence are distinct", async () => {
  for (const side of ["clear", "impaired"] as const) {
    for (const [failure, diagnostic] of [
      [buttons(), "button missing"], [buttons("Create", "other"), "button ambiguous"],
      [null, "observation unavailable"],
    ] as const) {
      let closed = 0;
      const observed: string[] = [];
      const result = await cliResult(["compare"], {
        compare: (options) => compareFixtures({
          ...options,
          openFixtures: async () => ({ origin: "http://127.0.0.1:1", close: async () => { closed++; } }),
          observe: async (target) => {
            observed.push(target.pathname);
            if (target.pathname !== `/${side}`) return buttons("Create");
            if (!failure) throw new Error("private diagnostic sentinel");
            return failure;
          },
        }),
      });
      assert.deepEqual(result, { code: 1, stdout: "", stderr: `compare: ${side} ${diagnostic}\n` });
      assert.equal(closed, 1);
      assert.equal(observed[0], "/clear");
    }
  }
  let called = false;
  const result = await cliResult(["compare", "extra"], {
    compare: async () => { called = true; throw new Error("Must not start comparison"); },
  });
  assert.equal(called, false);
  assert.deepEqual(result, { code: 1, stdout: "", stderr: "compare: invalid arguments\n" });
});

test("interruption during fixture setup closes a late listener without observing", { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const operation = cliResult(["compare"], {
    signal: controller.signal,
    compare: (options) => compareFixtures({
      ...options,
      openFixtures: async () => {
        entered.resolve();
        await allow.promise;
        return { origin: "http://127.0.0.1:1", close: async () => { closed.resolve(); } };
      },
      observe: async () => assert.fail("interrupted comparison must not start capture"),
    }),
  });
  try {
    await entered.promise;
    controller.abort();
    assert.deepEqual(await operation, { code: 1, stdout: "", stderr: "compare: interrupted\n" });
    allow.resolve();
    await closed.promise;
  } finally {
    controller.abort();
    allow.resolve();
  }
});

async function fixtureResponses() {
  const fixture = await startFixtureServer();
  try {
    const paths = ["/clear", "/impaired", "/assets/styles.css", "/assets/create-item.js"];
    return new Map(await Promise.all(paths.map(async (path) => {
      const response = await fetch(fixture.origin + path);
      assert.ok(response.ok);
      const body = await response.text();
      if (path === "/clear" || path === "/impaired") assert.match(body, /<ul id="items"><\/ul>/);
      return [path, { headers: Object.fromEntries(response.headers), body }] as const;
    })));
  } finally { await fixture.close(); }
}

async function monitoredFixture(
  responses: Awaited<ReturnType<typeof fixtureResponses>>,
  intercept?: (request: IncomingMessage, response: ServerResponse) => boolean,
) {
  const requests: Array<{ method: string | undefined; path: string | undefined; bytes: number }> = [];
  const server = createServer((request, response) => {
    const entry = { method: request.method, path: request.url, bytes: 0 };
    requests.push(entry);
    request.on("data", (chunk: Buffer) => { entry.bytes += chunk.length; });
    if (intercept?.(request, response)) return;
    const fixture = responses.get(request.url ?? "");
    if (!fixture) response.writeHead(404).end();
    else response.writeHead(200, fixture.headers).end(fixture.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const requestsDone = once(server, "close").then(() => undefined);
  return {
    requests,
    origin: `http://127.0.0.1:${address.port}`,
    close() {
      if (server.listening) {
        server.close();
        server.closeAllConnections();
      }
      return requestsDone;
    },
  };
}

test("comparison repeats with identical bytes", { timeout: 40_000 }, async () => {
  for (let iteration = 0; iteration < 2; iteration++) {
    const result = await command(["compare"]);
    assert.deepEqual(result, { code: 0, stdout: Buffer.from(knownReport), stderr: "" });
  }
  const responses = await fixtureResponses();
  const fixture = await monitoredFixture(responses);
  const observed: string[] = [];
  try {
    const result = await cliResult(["compare"], {
      compare: (options) => compareFixtures({
        ...options,
        openFixtures: async () => fixture,
        observe: async (target, captureOptions) => {
          observed.push(target.pathname);
          const observation = await capturePage(target, captureOptions);
          assert.equal(observation.nodes.some(({ role }) => role === "listitem"), false);
          return observation;
        },
      }),
    });
    assert.deepEqual(result, { code: 0, stdout: knownReport, stderr: "" });
    assert.deepEqual(observed, ["/clear", "/impaired"]);
    assert.deepEqual(fixture.requests.filter(({ path }) => path === "/clear" || path === "/impaired")
      .map(({ path }) => path), ["/clear", "/impaired"]);
    for (const { method, path, bytes } of fixture.requests) {
      assert.equal(method, "GET");
      assert.equal(bytes, 0);
      assert.ok(path && responses.has(path), `Unexpected comparison request: ${path}`);
    }
  } finally {
    await fixture.close();
  }
});

async function before<T>(promise: Promise<T>, deadline: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("Capture did not settle within the interruption proof window")),
          Math.max(0, deadline - performance.now()));
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

test("the compare subprocess owns catchable termination signals", {
  skip: process.platform === "win32" && "Windows child.kill does not deliver catchable POSIX signals",
  timeout: 25_000,
}, async () => {
  // Hold a real compare context open until it closes. IPC is only a readiness
  // witness; the actual interrupt is delivered by the OS to the direct CLI.
  const preload = `
    const { chromium } = await import(${JSON.stringify(import.meta.resolve("playwright"))});
    const launch = chromium.launch.bind(chromium);
    chromium.launch = async (...args) => {
      const browser = await launch(...args);
      const open = browser.newContext.bind(browser);
      browser.newContext = async (...options) => {
        const context = await open(...options);
        context.newPage = () => new Promise((_resolve, reject) => {
          context.once("close", () => reject(new Error("synthetic context closed")));
          process.send("context-ready");
        });
        return context;
      };
      return browser;
    };`;
  const execArgv = ["--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`];
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const child = fork(cli, ["compare"], { execArgv, silent: true });
    const finished = once(child, "close");
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    try {
      const deadline = performance.now() + 10_000;
      const witness = await before(Promise.race([once(child, "message"), finished]), deadline);
      assert.deepEqual(witness, ["context-ready"]);
      assert.equal(child.kill(signal), true);
      assert.deepEqual(await before(finished, deadline), [1, null]);
      assert.equal(stdout.length, 0);
      assert.ok(stderr === "compare: interrupted\n", "expected only the interruption diagnostic");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await before(finished, performance.now() + 2_000);
    }
  }
});

test("concurrent comparisons and interruption are isolated", { timeout: 55_000 }, async (t) => {
  const subprocesses = await Promise.all([command(["compare"]), command(["compare"])]);
  for (const result of subprocesses) {
    assert.deepEqual(result, { code: 0, stdout: Buffer.from(knownReport), stderr: "" });
  }

  const responses = await fixtureResponses();
  const held = Promise.withResolvers<ServerResponse>();
  const recordedContext = Promise.withResolvers<BrowserContext>();
  const actualClosure = Promise.withResolvers<void>();
  const actualSettlement = Promise.withResolvers<void>();
  const independentStarted = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const controller = new AbortController();
  let releaseCalled = false;
  const releaseHold = () => {
    releaseCalled = true;
    released.resolve();
  };
  const interruptedFixture = await monitoredFixture(responses, (request, response) => {
    if (request.url !== "/impaired" || request.method !== "GET") return false;
    held.resolve(response);
    void released.promise.then(() => {
      if (!response.destroyed) response.end("");
    });
    return true;
  });
  t.after(async () => {
    controller.abort();
    releaseHold();
    await before(interruptedFixture.close(), performance.now() + 3_000);
  });
  const independentFixture = await monitoredFixture(responses);
  t.after(async () => {
    await before(independentFixture.close(), performance.now() + 3_000);
  });
  assert.notEqual(interruptedFixture.origin, independentFixture.origin);
  const contexts = new Set<BrowserContext>();
  const closed = new Set<BrowserContext>();
  const launch = chromium.launch.bind(chromium);
  t.mock.method(chromium, "launch", async (...args: Parameters<typeof chromium.launch>) => {
    assert.equal(args[0]?.handleSIGINT, false);
    assert.equal(args[0]?.handleSIGTERM, false);
    const browser = await launch(...args);
    const openContext = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async (...contextArgs: Parameters<typeof browser.newContext>) => {
      const context = await openContext(...contextArgs);
      let interrupted = false;
      let second = false;
      context.on("request", (request) => {
        if (!request.url().startsWith(`${interruptedFixture.origin}/`)) return;
        interrupted = true;
        contexts.add(context);
        if (request.url() === `${interruptedFixture.origin}/impaired`) {
          second = true;
          recordedContext.resolve(context);
        }
      });
      context.on("close", () => {
        if (interrupted) closed.add(context);
        if (second) actualClosure.resolve();
      });
      return context;
    });
    return browser;
  });
  let firstSucceeded = false;
  let secondSettled = false;
  let secondSucceeded = false;
  let independentFinished = false;
  const secondStarted = Promise.withResolvers<number>();
  const possibleRuns: Promise<Awaited<ReturnType<typeof cliResult>>>[] = [];
  const execute = (options: CompareOptions) => cliResult(["compare"], {
    signal: options.signal,
    compare: (incoming) => compareFixtures({ ...options, signal: incoming?.signal }),
  });
  try {
    const aborted = execute({
      signal: controller.signal,
      openFixtures: async () => ({
        origin: interruptedFixture.origin,
        close: async () => { await released.promise; await interruptedFixture.close(); },
      }),
      observe: async (url, options) => {
        if (url.pathname === "/clear") {
          const observed = await capturePage(url, options);
          assert.equal(observed.nodes.some(({ role }) => role === "listitem"), false);
          firstSucceeded = true;
          return observed;
        }
        secondStarted.resolve(performance.now());
        try {
          const observed = await capturePage(url, options);
          secondSucceeded = true;
          return observed;
        } finally {
          secondSettled = true;
          actualSettlement.resolve();
        }
      },
    });
    possibleRuns.push(aborted);
    // Both navigation and the initial routed fetch cap their waits at 10 s,
    // within the capture's 17 s work window; the live witness must precede 7 s.
    const deadline = await before(secondStarted.promise, performance.now() + 8_000) + 7_000;
    const [context, response] = await before(Promise.all([recordedContext.promise, held.promise]), deadline);
    assert.ok(firstSucceeded);
    assert.equal(secondSettled, false);
    assert.equal(closed.has(context), false);
    assert.equal(response.headersSent, false);
    const independent = execute({
      openFixtures: async () => independentFixture,
      observe: async (url, options) => {
        independentStarted.resolve();
        const observed = await capturePage(url, options);
        assert.equal(observed.nodes.some(({ role }) => role === "listitem"), false);
        return observed;
      },
    }).then((result) => { independentFinished = true; return result; });
    possibleRuns.push(independent);
    await before(independentStarted.promise, deadline);
    assert.equal(independentFinished, false);
    controller.abort();
    await before(Promise.all([actualClosure.promise, actualSettlement.promise]), deadline);
    assert.ok(performance.now() < deadline);
    assert.equal(releaseCalled, false);
    assert.equal(response.headersSent, false);
    assert.equal(secondSucceeded, false);
    assert.deepEqual(closed, contexts);
    assert.equal(contexts.size, 2);
    releaseHold();
    const end = performance.now() + 18_000;
    assert.deepEqual(await before(aborted, end), { code: 1, stdout: "", stderr: "compare: interrupted\n" });
    await assert.rejects(fetch(`${interruptedFixture.origin}/clear`));
    assert.deepEqual(await before(independent, end), { code: 0, stdout: knownReport, stderr: "" });
  } finally {
    controller.abort();
    releaseHold();
    await before(Promise.all([interruptedFixture.close(), independentFixture.close()]), performance.now() + 3_000);
    await before(Promise.allSettled(possibleRuns), performance.now() + 22_000);
  }
});
