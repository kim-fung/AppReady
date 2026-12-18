import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { startPilotServer } from "./server.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const declaration = "examples/pilot/workflow.json";
const declaredNote = "Demo checklist complete; ready for review.";
const waiting = "Waiting for a handoff note.";
const ready = "Ready to queue";
const prompt = "Add a short synthetic note before queueing. Use up to 160 characters.";
const invalid = "Enter a handoff note before queueing this release.";
const confirmation = "Release queued for review.";
const variants = [
  {
    route: "/before", row: confirmation, matches: 2, exit: 1,
    report: '{"schemaVersion":1,"outcome":{"kind":"readiness","reason":"unavailable-confirmation","remedy":"show-confirmation","evidence":{"step":3,"action":"assertText","criterion":"exact-visible-text","observed":"multiple"}}}',
  },
  {
    route: "/after", row: "In review queue", matches: 1, exit: 0,
    report: '{"schemaVersion":1,"outcome":{"kind":"pass","evidence":{"criterion":"exact-visible-text"}}}',
  },
] as const;
type Variant = (typeof variants)[number];
const exec = promisify(execFile);

// The walkthrough requires the existing guarded metadata preflight as well.
async function assertApprovedShell() {
  const cache = process.env.APPREADY_APPROVED_BROWSER_CACHE;
  assert.ok(process.platform === "win32" && cache && /^[a-z]:\\/i.test(cache) &&
    cache === process.env.PLAYWRIGHT_BROWSERS_PATH, "use the verified Windows cache and session");
  assert.equal(await realpath(cache), cache);
  const shell = join(cache, "chromium_headless_shell-1255", "chrome-headless-shell-win64", "chrome-headless-shell.exe");
  assert.equal(await realpath(shell), shell);
  assert.ok((await stat(shell)).isFile());
  assert.equal(createHash("sha256").update(await readFile(shell)).digest("hex"),
    "b23921f57bcff971495917b208b63df393788525120c6ce23a79c1e3e1583114");
}

test("pilot CLI replay", { timeout: 80_000 }, async () => {
  const original = await readFile(join(root, declaration));
  const pilot = await startPilotServer();
  try {
    for (const variant of variants) {
      await assertApprovedShell();
      const result = await exec(process.execPath, ["src/cli.ts", "workflow", "--json", pilot.origin + variant.route, declaration], {
        cwd: root, encoding: "utf8", timeout: 35_000, maxBuffer: 32 * 1024, windowsHide: true,
      }).then(
        ({ stdout, stderr }) => ({ status: 0, stdout, stderr, signal: null, killed: false }),
        (error) => ({ status: error.code, stdout: error.stdout, stderr: error.stderr, signal: error.signal, killed: error.killed }),
      );
      assert.equal(result.killed, false);
      assert.equal(result.signal, null);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, `${variant.report}\n`, `${variant.route}: exact compact workflow report`);
      assert.equal(result.status, variant.exit, `${variant.route}: normal numeric workflow exit`);
    }
  } finally {
    await pilot.close();
    assert.deepEqual(await readFile(join(root, declaration)), original);
  }
});

function controls(page: Page) {
  return {
    note: page.getByRole("textbox", { name: "Handoff note", exact: true }),
    button: page.getByRole("button", { name: "Queue for review", exact: true }),
    banner: page.getByRole("status"),
    row: page.locator("dd [data-row-status]"),
    error: page.locator("#note-error"),
    matches: page.getByText(confirmation, { exact: true }).filter({ visible: true }),
  };
}

async function status(page: Page, banner: string, row: string, matches: number) {
  const view = controls(page);
  assert.ok(await view.banner.isVisible());
  assert.ok(await view.row.isVisible());
  assert.equal(await view.banner.textContent(), banner);
  assert.equal(await view.row.textContent(), row);
  assert.equal(await view.matches.count(), matches);
}

async function baseline(page: Page) {
  const { note, button, error } = controls(page);
  assert.equal(await page.locator("main h1").textContent(), "Release handoff");
  assert.equal(await page.locator("dl").count(), 1);
  assert.deepEqual(await page.locator("dl dt").allTextContents(), ["Release", "Status"]);
  assert.equal(await page.locator("dl dd").first().textContent(), "Demo release R-105");
  assert.equal(await page.locator("#note-help").textContent(), prompt);
  assert.equal(await note.getAttribute("aria-describedby"), "note-help note-error");
  assert.equal(await note.inputValue(), "");
  assert.ok(await note.isEditable());
  assert.ok(await button.isEnabled());
  assert.equal(await error.textContent(), "");
  assert.equal(await note.getAttribute("aria-invalid"), null);
  assert.ok(await page.evaluate(() => document.activeElement === document.body));
  await status(page, waiting, ready, 0);
}

async function feedbackLayout(page: Page, narrow: boolean, focused: boolean, magnified = false) {
  const geometry = await page.evaluate(() => {
    const element = (selector: string) => document.querySelector<HTMLElement>(selector)!;
    const rect = (selector: string) => element(selector).getBoundingClientRect();
    const form = rect("form");
    const input = rect("input");
    const button = rect("button");
    const viewport = window.visualViewport!;
    const active = document.activeElement as HTMLElement;
    const activeBox = active.getBoundingClientRect();
    const style = getComputedStyle(active);
    const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    const visibleInZoom = (box: DOMRect, inset = 0) =>
      box.left - inset >= viewport.offsetLeft - 1 && box.top - inset >= viewport.offsetTop - 1 &&
      box.right + inset <= viewport.offsetLeft + viewport.width + 1 &&
      box.bottom + inset <= viewport.offsetTop + viewport.height + 1;
    const textFits = (node: HTMLElement) => {
      if (!node.textContent) return true;
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = node.getBoundingClientRect();
      // Font bounds can extend past a short line box without being clipped.
      const clipsVertically = getComputedStyle(node).overflowY !== "visible";
      return [...range.getClientRects()].every((text) =>
        text.left >= box.left - 1 && text.right <= box.right + 1 &&
        (!clipsVertically || (text.top >= box.top - 1 && text.bottom <= box.bottom + 1)) &&
        (viewport.scale === 1 || visibleInZoom(text)));
    };
    const release = rect("dl > div:first-child");
    const row = rect("dl > div:last-child");
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth ||
        document.body.scrollWidth > document.documentElement.clientWidth,
      clipped: [...document.querySelectorAll<HTMLElement>(
        "h1,h2,.metadata,#note-error,[role=status],dt,dd,[data-row-status],label,button",
      )].filter((node) => !textFits(node)).map((node) => node.id || node.tagName),
      stacked: row.top > release.bottom && row.left === release.left,
      sideBySide: row.top === release.top && row.left > release.right,
      aligned: button.left === form.left && input.left === form.left && input.width === form.width,
      fullButton: button.width === form.width,
      height: Math.min(input.height, button.height),
      scale: viewport.scale,
      focusFits: visibleInZoom(activeBox, ring) &&
        active.contains(document.elementFromPoint(activeBox.left + activeBox.width / 2, activeBox.top + activeBox.height / 2)),
      ring: [style.outlineStyle, style.outlineWidth, style.outlineOffset, style.outlineColor],
    };
  });
  assert.equal(geometry.overflow, false, "no page-level horizontal overflow");
  assert.deepEqual(geometry.clipped, [], `feedback and control texts fit without clipping (scale ${geometry.scale})`);
  assert.ok(narrow ? geometry.stacked : geometry.sideBySide, "row groups follow the responsive breakpoint");
  assert.ok(geometry.aligned);
  assert.equal(geometry.fullButton, narrow);
  assert.ok(geometry.height >= 48);
  assert.equal(geometry.scale, magnified ? 1.25 : 1);
  if (focused) {
    assert.ok(geometry.focusFits, "the focused control and outline fit unobscured in the visual viewport");
    assert.deepEqual(geometry.ring, ["solid", "2px", "4px", "rgb(30, 64, 175)"]);
  }
}

async function active(page: Page, id: string) {
  assert.equal(await page.evaluate(() => document.activeElement?.id), id);
}

async function completed(page: Page, variant: Variant, noteValue: string, focus: string) {
  await status(page, confirmation, variant.row, variant.matches);
  await active(page, focus);
  const { note, button, error } = controls(page);
  assert.equal(await note.inputValue(), noteValue);
  assert.equal(await note.getAttribute("readonly"), "");
  assert.equal(await button.getAttribute("aria-disabled"), "true");
  assert.equal(await button.getAttribute("disabled"), null);
  assert.equal(await error.textContent(), "");
  assert.equal((await page.locator("main").textContent())!.includes(noteValue), false);
}

const paths = new Set(["/before", "/after", "/pilot.css", "/pilot.js"]);

async function withPage(
  browser: Browser, origin: string, variant: Variant, narrow: boolean,
  exercise: (page: Page, quiet: () => void, reload: () => Promise<void>) => Promise<void>,
) {
  const context = await browser.newContext({
    viewport: narrow ? { width: 320, height: 900 } : { width: 1600, height: 1050 },
    deviceScaleFactor: narrow ? 2 : 1, serviceWorkers: "block", acceptDownloads: false,
  });
  try {
    const unexpected: string[] = [];
    let requests = 0;
    let navigations = 0;
    context.on("request", () => requests++);
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const headers = request.headers();
      if (request.method() !== "GET" || url.origin !== origin || !paths.has(url.pathname) ||
        url.href !== origin + url.pathname || request.postData() !== null ||
        headers["transfer-encoding"] !== undefined ||
        (headers["content-length"] !== undefined && headers["content-length"] !== "0")) {
        unexpected.push("unexpected request");
        return route.abort();
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(4_000);
    page.setDefaultNavigationTimeout(8_000);
    page.on("download", () => unexpected.push("unexpected download"));
    page.on("framenavigated", () => navigations++);
    const url = origin + variant.route;
    assert.equal((await page.goto(url))?.status(), 200);
    let baselineRequests = requests;
    let baselineNavigations = navigations;
    assert.equal(baselineNavigations, 1);
    const quiet = () => {
      assert.deepEqual(unexpected, []);
      assert.equal(requests, baselineRequests, "form interaction must not request anything");
      assert.equal(navigations, baselineNavigations, "form interaction must not navigate");
      assert.equal(page.url(), url);
    };
    const reload = async () => {
      quiet();
      assert.equal((await page.reload())?.status(), 200);
      assert.equal(navigations, baselineNavigations + 1);
      baselineNavigations = navigations;
      baselineRequests = requests;
      await baseline(page);
    };
    await baseline(page);
    await exercise(page, quiet, reload);
    quiet();
  } finally {
    await context.close();
  }
}

test("pilot native UI", { timeout: 100_000 }, async () => {
  await assertApprovedShell();
  const pilot = await startPilotServer();
  try {
    const browser = await chromium.launch({ chromiumSandbox: true, headless: true, timeout: 15_000 });
    try {
      for (const variant of variants) {
        await withPage(browser, pilot.origin, variant, true, async (page, quiet, reload) => {
          const { note, button, error } = controls(page);
          assert.deepEqual(await page.evaluate(() => [innerWidth, devicePixelRatio]), [320, 2]);
          await page.keyboard.press("Tab");
          await active(page, "note");
          await page.keyboard.press("Tab");
          await active(page, "queue");
          await page.keyboard.press("Shift+Tab");
          await active(page, "note");
          for (const value of ["", "   "]) {
            await note.fill(value);
            await button.click();
            await active(page, "note");
            assert.ok(await error.isVisible());
            assert.equal(await error.textContent(), invalid);
            assert.equal(await note.getAttribute("aria-invalid"), "true");
            await status(page, waiting, ready, 0);
            await feedbackLayout(page, true, false);
            quiet();
          }
          const width = (await note.boundingBox())!.width;
          await note.press("End");
          await note.pressSequentially("a".repeat(165));
          assert.equal(await note.inputValue(), `   ${"a".repeat(157)}`);
          assert.equal(await note.evaluate((field: HTMLInputElement) => field.selectionStart), 160);
          assert.equal((await note.boundingBox())!.width, width);
          assert.equal((await page.locator("main").textContent())!.includes("a".repeat(157)), false);
          assert.equal(await error.textContent(), "");
          assert.equal(await note.getAttribute("aria-invalid"), null);
          await active(page, "note");
          await status(page, waiting, ready, 0);
          await page.keyboard.press("Tab");
          await active(page, "queue");
          await feedbackLayout(page, true, true);
          await page.keyboard.press("Shift+Tab");
          await active(page, "note");
          await note.fill(declaredNote);
          await button.click();
          await completed(page, variant, declaredNote, "queue");
          await page.keyboard.press("Enter");
          await completed(page, variant, declaredNote, "queue");
          await feedbackLayout(page, true, false);
          await reload();
          await note.fill(declaredNote);
          await note.press("Enter");
          await completed(page, variant, declaredNote, "note");
          await reload();
        });
        await withPage(browser, pilot.origin, variant, false, async (page, quiet, reload) => {
          const { note, error } = controls(page);
          await feedbackLayout(page, false, false);
          const session = await page.context().newCDPSession(page);
          try {
            await session.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.25 });
            await page.waitForFunction(() => visualViewport?.scale === 1.25);
            await page.keyboard.press("Tab");
            await active(page, "note");
            await page.keyboard.press("Enter");
            assert.equal(await error.textContent(), invalid);
            await feedbackLayout(page, false, true, true);
            await note.fill(declaredNote);
            await page.keyboard.press("Tab");
            await active(page, "queue");
            await feedbackLayout(page, false, true, true);
            await page.keyboard.press("Space");
            await completed(page, variant, declaredNote, "queue");
            await feedbackLayout(page, false, true, true);
            await page.keyboard.press("Space");
            await completed(page, variant, declaredNote, "queue");
            quiet();
            await reload();
          } finally {
            await session.detach();
          }
        });
      }
    } finally {
      await browser.close();
    }
  } finally {
    await pilot.close();
  }
});
