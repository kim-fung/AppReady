import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { chromium } from "playwright";
import type { Frame } from "playwright";
import { startFixtureServer } from "../fixtures/server.ts";
import { runCli } from "../src/cli.ts";
import { executeWorkflowSteps, observeRenderedText } from "../src/workflow.ts";
import type { WorkflowStep } from "../src/workflow.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const bundled = fileURLToPath(new URL("../fixtures/create-and-confirm.json", import.meta.url));
const exec = promisify(execFile);
const windowsTest = process.platform === "win32" ? test : test.skip;
const targetName = "Synthetic private control";
const value = "Synthetic private entry";
const expected = "Synthetic result marker";
const locationMark = "synthetic-private-location";
const later: WorkflowStep = { action: "click", name: "Later witness" };
const confirm: WorkflowStep = { action: "assertText", text: expected };

windowsTest("impaired standalone CLI distinguishes zero exact matches from one unnamed button", { timeout: 30_000 }, async (t) => {
  const server = await startFixtureServer();
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(), "appready-findings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "run.json");
  await copyFile(bundled, file);
  const target = `${server.origin}/impaired`;
  const { stdout, stderr, code } = await exec(process.execPath, [cli, "workflow", target, basename(file)],
    { cwd: dir, timeout: 23_000 }).then(
    (result) => ({ ...result, code: 0 }),
    (error: NodeJS.ErrnoException & { stdout: string; stderr: string }) => {
      if (error.code !== 1) throw error;
      return { stdout: error.stdout, stderr: error.stderr, code: 1 };
    },
  );
  assert.equal(code, 1);
  assert.equal(stderr, "");
  assert.match(stdout, /step 2 \(click\): button, exact accessible name; zero exact matches \(missing control\)/);
  assert.match(stdout, /Independently observed one unnamed main-document button/);
  assert.match(stdout, /Expose the visible label to accessibility APIs/);
  for (const sentinel of [target, file, "Create", "Item name", "Synthetic workflow item"]) {
    assert.ok(!(stdout + stderr).includes(sentinel));
  }
  assert.deepEqual(await readdir(dir), ["run.json"]);
});

async function fixture(t: TestContext, content: string) {
  // This script belongs only to the loopback fixture; the replay runs declared
  // actions and never supplies a script. Counters survive until owned teardown.
  const body = `<!doctype html><meta charset="utf-8">${content}
    <button id="later">Later witness</button><output id="events">0,0,0,0</output>
    <script>
      const counts = [0,0,0,0];
      function record(index) {
        counts[index]++;
        document.querySelector('#events').textContent = counts.join(',');
      }
      document.addEventListener('input', () => record(0));
      document.addEventListener('change', () => record(1));
      document.querySelectorAll('.candidate').forEach(button =>
        button.addEventListener('click', event => { if (event.isTrusted) record(2); }));
      document.querySelector('#later').addEventListener('click', () => record(3));
      document.querySelector('#reveal')?.addEventListener('click', () => {
        setTimeout(() => { document.querySelector('#delayed').hidden = false; }, 250);
      });
    </script>`;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}/${locationMark}?note=${locationMark}`;
}

async function exercise(t: TestContext, content: string, steps: WorkflowStep[],
  settleFirstControl?: "textarea" | "input", machine = false) {
  const url = await fixture(t, content);
  const dir = await mkdtemp(join(process.cwd(), ".appready-findings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "declaration.json");
  await writeFile(file, JSON.stringify({ version: 1, steps }));
  const launch = chromium.launch.bind(chromium);
  const witness: { events: string | null; value?: string; text?: string | null; otherValue?: string }[] = [];
  t.mock.method(chromium, "launch", async (...args: Parameters<typeof launch>) => {
    const browser = await launch(...args);
    const newContext = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async (...options: Parameters<typeof newContext>) => {
      const context = await newContext(...options);
      const close = context.close.bind(context);
      t.mock.method(context, "close", async () => {
        try {
          const page = context.pages()[0];
          const options = { timeout: 500 };
          witness.push({
            events: await page.locator("#events").textContent(options),
            value: settleFirstControl ? await page.locator(settleFirstControl).inputValue(options) : undefined,
            otherValue: await page.locator("#other").count() ? await page.locator("#other").inputValue(options) : undefined,
            text: await page.locator('[contenteditable="true"]').count()
              ? await page.locator('[contenteditable="true"]').textContent(options) : undefined,
          });
        } finally {
          await close();
        }
      });
      return context;
    });
    return browser;
  });
  let stdout = "";
  let stderr = "";
  const code = await runCli(["workflow", ...(machine ? ["--json"] : []), url, relative(process.cwd(), file)], {
    stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; },
  });
  for (const sentinel of [locationMark, targetName, targetName.toLowerCase(), value, expected, file]) {
    assert.ok(!(stdout + stderr).includes(sentinel));
  }
  assert.deepEqual(await readdir(dir), ["declaration.json"]);
  assert.equal(witness.length, 1);
  return { code, stdout, stderr, witness: witness[0] };
}

for (const [label, html, bucket, reason] of [
  ["case and substring variants", `<button class="candidate">${targetName.toLowerCase()}</button>
    <button class="candidate">${targetName} extra</button>`, "zero", "missing control"],
  ["duplicate buttons", `<button class="candidate">${targetName}</button>
    <button class="candidate">${targetName}</button>`, "multiple", "ambiguous control"],
]) {
  windowsTest(`exact button matching rejects ${label} without dispatch`, { timeout: 25_000 }, async (t) => {
    const result = await exercise(t, html, [{ action: "click", name: targetName }, later, confirm]);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.includes(`step 1 (click): button, exact accessible name; ${bucket} exact matches (${reason})`));
    if (bucket === "multiple") assert.match(result.stdout, /distinct accessible name and declare that name/);
    assert.equal(result.witness.events, "0,0,0,0");
  });
}

const textarea = `<textarea aria-label="${targetName}"></textarea>`;
const nonNative = `<div role="textbox" aria-label="${targetName}" contenteditable="true">Original text</div>`;
const fill: WorkflowStep = { action: "fill", name: targetName, value };

for (const scenario of ["late fill ambiguity", "click ambiguity during trial", "replacement", "detached"] as const) {
  test(`inert target identity check stops at ${scenario} before dispatch`, async () => {
    let actions = 0;
    let trials = 0;
    let disposed = 0;
    const original = {
      isConnected: scenario !== "detached",
      matches: () => false,
      dispose: async () => { disposed++; },
      evaluate: async () => true,
      isEditable: async () => true,
      click: async ({ trial }: { trial?: boolean }) => {
        if (trial) trials++;
        else actions++;
      },
      fill: async () => { throw new Error("Page-keyboard fill is not allowed"); },
    };
    const other = { ...original, isConnected: true };
    const current = () => scenario === "late fill ambiguity" || (scenario === "click ambiguity during trial" && trials === 1)
      ? [original, other] : scenario === "replacement" ? [other] : [original];
    const frame = {
      getByRole: () => ({
        elementHandles: async () => [original],
        evaluateAll: async (check: (nodes: ReturnType<typeof current>, options: unknown) => string, options: unknown) =>
          check(current(), options),
      }),
    } as unknown as Frame;
    const step: WorkflowStep = scenario === "click ambiguity during trial" ? { action: "click", name: targetName } : fill;
    const result = executeWorkflowSteps(frame, { version: 1, steps: [step, confirm] }, {
      signal: new AbortController().signal, timeout: () => 100, run: (start) => start(),
      oneUnnamedButton: async () => undefined,
      observeConfirmation: async () => { throw new Error("Unexpected assertion"); },
    });
    if (scenario === "late fill ambiguity" || scenario === "click ambiguity during trial") {
      assert.deepEqual(await result, {
        kind: "readiness", step: 1, action: step.action, role: step.action === "fill" ? "textbox" : "button",
        criterion: "exact-accessible-name",
        reason: "ambiguous-control", observed: "multiple", remedy: "disambiguate-control",
      });
    } else await assert.rejects(result, /Workflow action unavailable/);
    assert.equal(actions, 0);
    assert.equal(trials, step.action === "click" ? 1 : 0);
    assert.equal(disposed, 1);
  });
}

test("the fill callback rechecks native type and editability after the initial editable result", async () => {
  for (const lateState of ["disabled", "non-text"] as const) {
    let mutations = 0;
    class TextInput {
      isConnected = true;
      getBoundingClientRect() { return { width: 100, height: 20 }; }
      matches(selector: string) {
        return selector.startsWith(":disabled") ? lateState === "disabled" : lateState !== "non-text";
      }
      set value(_value: string) { mutations++; }
    }
    const bound = Object.assign(new TextInput(), {
      dispose: async () => {}, evaluate: async () => true, isEditable: async () => true,
    });
    const frame = {
      getByRole: () => ({
        elementHandles: async () => [bound],
        evaluateAll: async (check: (nodes: TextInput[], options: unknown) => string, options: unknown) =>
          runInNewContext(`(${check.toString()})([bound], options)`, {
            bound, options, HTMLInputElement: TextInput, HTMLTextAreaElement: class {},
          }),
      }),
    } as unknown as Frame;
    const result = executeWorkflowSteps(frame, { version: 1, steps: [fill, confirm] }, {
      signal: new AbortController().signal, timeout: () => 100, run: (start) => start(),
      oneUnnamedButton: async () => undefined,
      observeConfirmation: async () => { throw new Error("Unexpected assertion"); },
    });
    if (lateState === "disabled") await assert.rejects(result, /Workflow action unavailable/);
    else assert.equal((await result).kind, "readiness");
    assert.equal(mutations, 0);
  }
});

for (const [label, html, native, reason] of [
  ["duplicate native", `${textarea}<input aria-label="${targetName}">`, "textarea", "ambiguous control"],
  ["mixed duplicate", textarea + nonNative, "textarea", "ambiguous control"],
  ["sole non-native", nonNative, undefined, "missing control"],
] as const) {
  windowsTest(`textbox restriction rejects ${label} without mutation or later dispatch`, { timeout: 25_000 }, async (t) => {
    const result = await exercise(t, html, [fill, later, confirm], native);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.includes(reason));
    assert.match(result.stdout, native ? /multiple exact matches/ : /supported native textbox.*zero exact matches/);
    assert.equal(result.witness.events, "0,0,0,0");
    if (native) assert.equal(result.witness.value, "");
    if (html.includes(nonNative)) assert.equal(result.witness.text, "Original text");
  });
}

windowsTest("a uniquely named native textarea is filled before the exact confirmation", { timeout: 25_000 }, async (t) => {
  const result = await exercise(t, `${textarea}<p>${expected}</p>`, [fill, later, confirm], "textarea");
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /exact visible confirmation observed/);
  assert.equal(result.witness.value, value);
  assert.equal(result.witness.events, "1,1,0,1");
});

windowsTest("fill stays on the checked control when normal input handling moves focus", { timeout: 25_000 }, async (t) => {
  const result = await exercise(t, `${textarea}<input id="other" value="Original" aria-label="Other field">
    <p>${expected}</p><script>
      const box = document.querySelector('textarea');
      const other = document.querySelector('#other');
      box.focus();
      box.addEventListener('input', () => other.focus());
      other.addEventListener('input', () => { other.value = 'Unexpected event'; });
      other.addEventListener('change', () => { other.value = 'Unexpected event'; });
    </script>`, [fill, confirm], "textarea");
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.witness.value, value);
  assert.equal(result.witness.otherValue, "Original");
  assert.equal(result.witness.events, "1,1,0,0");
});

windowsTest("a sole non-actionable exact textbox is an operational error", { timeout: 25_000 }, async (t) => {
  const result = await exercise(t, `<input readonly aria-label="${targetName}">`, [fill, later, confirm], "input");
  assert.equal(result.code, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^workflow: runner error;/);
  assert.equal(result.witness.events, "0,0,0,0");
  assert.equal(result.witness.value, "");
});

for (const [label, html, step, outcome] of [
  ["missing control", "", { action: "click", name: targetName }, {
    kind: "readiness", reason: "missing-control", remedy: "name-button",
    evidence: { step: 1, action: "click", role: "button", criterion: "exact-accessible-name", observed: "zero" },
  }],
  ["ambiguous control", `<button>${targetName}</button><button>${targetName}</button>`,
    { action: "click", name: targetName }, {
      kind: "readiness", reason: "ambiguous-control", remedy: "disambiguate-control",
      evidence: { step: 1, action: "click", role: "button", criterion: "exact-accessible-name", observed: "multiple" },
    }],
  ["unsupported textbox", nonNative, fill, {
    kind: "readiness", reason: "missing-control", remedy: "use-native-textbox",
    evidence: { step: 1, action: "fill", role: "textbox", criterion: "supported-native-textbox", observed: "zero" },
  }],
  ["unavailable confirmation", `<p hidden>${expected}</p>`, confirm, {
    kind: "readiness", reason: "unavailable-confirmation", remedy: "show-confirmation",
    evidence: { step: 1, action: "assertText", criterion: "exact-visible-text", observed: "zero" },
  }],
] as const) {
  windowsTest(`machine workflow emits only scoped evidence for ${label}`, { timeout: 25_000 }, async (t) => {
    const result = await exercise(t, html, [step, later, confirm], undefined, true);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), { schemaVersion: 1, outcome });
    assert.equal(result.witness.events, "0,0,0,0");
  });
}

for (const [label, html, bucket] of [
  ["hidden", `<p hidden>${expected}</p>`, "zero exact matches"],
  ["case differs", `<p>${expected.toLowerCase()}</p>`, "zero exact matches"],
  ["normalized only", `<p style="white-space:pre">${expected.replace(" ", "  ")}</p>`, "zero exact matches"],
  ["duplicate visible matches", `<p>${expected}</p><p>${expected}</p>`, "multiple exact matches"],
]) {
  windowsTest(`confirmation rejects ${label} and stops at the intervening assertion`, { timeout: 25_000 }, async (t) => {
    const result = await exercise(t, html, [confirm, later, confirm]);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.includes(`step 1 (assertText): exact visible confirmation unavailable; ${bucket}`));
    assert.match(result.stdout, /one visible confirmation with the exact declared text/);
    assert.equal(result.witness.events, "0,0,0,0");
  });
}

for (const [label, html] of [
  ["a hidden descendant", `<p>${expected}<span hidden>Additional detail</span></p>`],
  ["a text transform", `<p style="text-transform:uppercase">${expected.toLowerCase()}</p>`],
  ["nested literal matches alongside a normalized-only element",
    `<section><p><span>${expected}</span></p></section><p style="white-space:pre">${expected.replace(" ", "  ")}</p>`],
]) {
  windowsTest(`confirmation accepts literal rendered text with ${label}`, { timeout: 25_000 }, async (t) => {
    const result = await exercise(t, html, [{ ...confirm, text: label === "a text transform" ? expected.toUpperCase() : expected }]);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /exact visible confirmation observed/);
    assert.equal(result.witness.events, "0,0,0,0");
  });
}

windowsTest("a benign click can reveal one exact confirmation inside the observation window", { timeout: 25_000 }, async (t) => {
  const result = await exercise(t, `<button class="candidate" id="reveal">${targetName}</button>
    <p hidden id="delayed">${expected}</p>`, [{ action: "click", name: targetName }, confirm, later, confirm]);
  assert.equal(result.witness.events.split(",")[2], "1", "the reveal click was dispatched");
  assert.equal(result.code, 0, "the delayed exact confirmation should be accepted");
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /exact visible confirmation observed/);
  assert.equal(result.witness.events, "0,0,1,1");
});

for (const state of [
  "late confirmation", "healthy exhaustion", "tail timer jitter", "stalled renderer", "stalled final read", "late dispatch",
] as const) {
  test(`fixed confirmation observation uses its last interval: ${state}`, async () => {
    let now = state === "late dispatch" ? 1_510 : 0;
    const samples: number[] = [];
    class VisibleText {
      checkVisibility() { return true; }
      getBoundingClientRect() { return { width: 100, height: 20 }; }
      get innerText() {
        samples.push(now);
        if (state === "stalled final read" && now >= 1_490) now += 80;
        return state === "late confirmation" && now >= 1_485 ? expected : "Not yet";
      }
    }
    const input = { text: expected, cutoff: 1_500 };
    const result = runInNewContext(`(${observeRenderedText.toString()})(input)`, {
      input, HTMLElement: VisibleText, Text: class {},
      NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
      document: { body: new VisibleText(), createTreeWalker: () => ({ nextNode: () => null }) },
      performance: { now: () => now, timeOrigin: 0 },
      setTimeout(callback: () => void, wait: number) {
        now += state === "stalled renderer" && now >= 1_450 ? 70
          : state === "tail timer jitter" && now >= 1_485 ? 12 : Math.max(4, wait);
        queueMicrotask(callback);
      },
    });
    if (state === "stalled renderer" || state === "late dispatch") {
      await assert.rejects(result, /Confirmation sampling was interrupted/);
    } else if (state === "stalled final read") {
      await assert.rejects(result, /Confirmation read exceeded its window/);
      assert.ok(samples.at(-2)! >= 1_480, "an older, otherwise fresh bucket must not be used");
      assert.ok(now > 1_550);
    } else if (state === "late confirmation") {
      assert.equal(await result, "confirmed");
    } else {
      assert.equal(await result, "zero");
      assert.ok(now >= 1_500);
    }
    if (state === "late dispatch") assert.deepEqual(samples, []);
    else if (state !== "stalled renderer") assert.ok(samples.at(-1)! >= 1_485);
    assert.ok(samples.every((sample) => sample < 1_500));
  });
}
