import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { startFixtureServer } from "../fixtures/server.ts";
import * as capture from "../src/capture.ts";
import type { WorkflowDeclaration } from "../src/workflow.ts";

const exec = promisify(execFile);
const windowsTest = process.platform === "win32" ? test : test.skip;
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sample = fileURLToPath(new URL("../fixtures/create-and-confirm.json", import.meta.url));
const item = "Synthetic workflow item";
const absent = "Different synthetic confirmation";
const declaration: WorkflowDeclaration = {
  version: 1,
  steps: [
    { action: "fill", name: "Item name", value: item },
    { action: "click", name: "Create" },
    { action: "assertText", text: item },
  ],
};

async function cliWorkflow(target: string, file: string) {
  const command = exec(process.execPath, [cli, "workflow", target, relative(process.cwd(), file)], { timeout: 23_000 });
  const result = await command.then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: NodeJS.ErrnoException & { stdout: string; stderr: string }) => {
      if (error.code !== 1) throw error;
      return { code: 1, stdout: error.stdout, stderr: error.stderr };
    },
  );
  assert.ok(![target, file, item, absent, "Create", "Item name"].some(
    (sentinel) => (result.stdout + result.stderr).includes(sentinel),
  ));
  return result;
}

windowsTest("the same declaration confirms clear and stops at the impaired click", { timeout: 60_000 }, async (t) => {
  const fixture = await startFixtureServer();
  t.after(() => fixture.close());
  const before = await readFile(sample);
  const clear = await cliWorkflow(`${fixture.origin}/clear`, sample);
  assert.match(clear.stdout, /confirmation observed/i, "clear CLI must report the explicit confirmation");
  assert.equal(clear.code, 0);
  assert.equal(clear.stderr, "");
  const impaired = await cliWorkflow(`${fixture.origin}/impaired`, sample);
  assert.equal(impaired.code, 1);
  assert.equal(impaired.stderr, "");
  assert.match(impaired.stdout, /step 2.*button.*zero exact matches/i);
  assert.match(impaired.stdout, /expose.*visible label.*accessibility/i);
  assert.doesNotMatch(impaired.stdout, /confirmation observed/i);
  assert.deepEqual(await readFile(sample), before);
  assert.deepEqual(JSON.parse(before.toString("utf8")), declaration);
});

windowsTest("an actual clear click without the declared exact confirmation is not a pass", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixtureServer();
  t.after(() => fixture.close());
  const dir = await mkdtemp(join(process.cwd(), ".appready-workflow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "workflow.json");
  await writeFile(file, JSON.stringify({
    ...declaration, steps: [...declaration.steps.slice(0, 2), { action: "assertText", text: absent }],
  }));
  const result = await cliWorkflow(`${fixture.origin}/clear`, file);
  assert.match(result.stdout, /step 3.*confirmation.*unavailable/i);
  assert.equal(result.code, 1);
  assert.equal(result.stderr, "");
});

function witnessOwnedPage(t: TestContext, mockNonNative: boolean) {
  const launch = chromium.launch.bind(chromium);
  const initial: string[][] = [];
  const final: string[][] = [];
  const dispatch: string[] = [];
  const inputValues: string[] = [];
  const nativeCounts: number[] = [];
  const inputEvents: string[] = [];
  t.mock.method(chromium, "launch", async (...args: Parameters<typeof chromium.launch>) => {
    assert.equal(args[0]?.chromiumSandbox, true);
    const browser = await launch(...args);
    const newContext = browser.newContext.bind(browser);
    t.mock.method(browser, "newContext", async (...options: Parameters<typeof newContext>) => {
      const context = await newContext(...options);
      const newPage = context.newPage.bind(context);
      const newCDPSession = context.newCDPSession.bind(context);
      t.mock.method(context, "newCDPSession", async (...parameters: Parameters<typeof newCDPSession>) => {
        const session = await newCDPSession(...parameters);
        const send = session.send.bind(session);
        t.mock.method(session, "send", (...command: Parameters<typeof send>) => {
          const params = command[1];
          if (command[0] === "Page.createIsolatedWorld") {
            assert.partialDeepStrictEqual(params, { grantUniveralAccess: false });
          }
          if (command[0] === "Runtime.callFunctionOn") {
            assert.ok(params && "uniqueContextId" in params && params.uniqueContextId);
            assert.ok(!("executionContextId" in params));
            dispatch.push("assert");
          }
          return send(...command);
        });
        return session;
      });
      t.mock.method(context, "newPage", async () => {
        const page = await newPage();
        const goto = page.goto.bind(page);
        const frame = page.mainFrame();
        const getByRole = frame.getByRole.bind(frame);
        t.mock.method(frame, "getByRole", (...query: Parameters<typeof getByRole>) => {
          const locator = getByRole(...query);
          if (query[0] === "button") {
            const handles = locator.elementHandles.bind(locator);
            t.mock.method(locator, "elementHandles", async () => {
              const matches = await handles();
              for (const handle of matches) {
                const click = handle.click.bind(handle);
                t.mock.method(handle, "click", (...options: Parameters<typeof click>) => {
                  if (!options[0]?.trial) dispatch.push("click");
                  return click(...options);
                });
              }
              return matches;
            });
          }
          if (mockNonNative && query[0] === "textbox") {
            // Only a test double represents the non-native semantic match.
            // The real DOM remains the ordinary bundled form, unchanged.
            return {
              elementHandles: async () => [{
                dispose: async () => {},
                evaluate: async () => false,
                fill: async () => { dispatch.push("fill"); },
              }],
            };
          }
          return locator;
        });
        t.mock.method(page, "goto", async (...options: Parameters<typeof goto>) => {
          const response = await goto(...options);
          initial.push(await frame.locator("#items li").allTextContents());
          if (mockNonNative) {
            nativeCounts.push(await getByRole("textbox", { name: "Item name", exact: true }).count());
            await page.exposeFunction("recordFixtureInput", (event: string) => inputEvents.push(event));
            await frame.locator("#item-name").evaluate((input) => {
              const record = (event: Event) => {
                void (window as unknown as { recordFixtureInput(type: string): Promise<void> })
                  .recordFixtureInput(event.type);
              };
              input.addEventListener("input", record);
              input.addEventListener("change", record);
            });
          }
          return response;
        });
        const close = context.close.bind(context);
        t.mock.method(context, "close", async () => {
          try {
            final.push(await frame.locator("#items li").allTextContents());
            inputValues.push(await frame.locator("#item-name").inputValue({ timeout: 500 }));
          } finally {
            await close();
          }
        });
        return page;
      });
      return context;
    });
    return browser;
  });
  return { initial, final, dispatch, inputValues, nativeCounts, inputEvents };
}

test("the actual replay owner witnesses clear creation and no impaired dispatch", { timeout: 50_000 }, async (t) => {
  const fixture = await startFixtureServer();
  t.after(() => fixture.close());
  const witness = witnessOwnedPage(t, false);
  assert.equal(typeof capture.runWorkflow, "function", "the guarded workflow entry must be available");
  const clear = await capture.runWorkflow(new URL(`${fixture.origin}/clear`), declaration);
  const impaired = await capture.runWorkflow(new URL(`${fixture.origin}/impaired`), declaration);
  assert.equal(clear.kind, "pass");
  assert.equal(impaired.kind, "readiness");
  assert.deepEqual(witness.initial, [[], []]);
  assert.deepEqual(witness.final, [[item], []]);
  assert.deepEqual(witness.dispatch, ["click", "assert"]);
});

test("a mocked sole non-native textbox causes no fill or later dispatch", { timeout: 30_000 }, async (t) => {
  const fixture = await startFixtureServer();
  t.after(() => fixture.close());
  const witness = witnessOwnedPage(t, true);
  assert.equal(typeof capture.runWorkflow, "function", "the guarded workflow entry must be available");
  const result = await capture.runWorkflow(new URL(`${fixture.origin}/clear`), declaration);
  assert.equal(result.kind, "readiness");
  assert.equal(result.reason, "missing-control");
  assert.equal(result.step, 1);
  assert.equal(result.criterion, "supported-native-textbox");
  assert.deepEqual(witness.nativeCounts, [1]);
  assert.deepEqual(witness.inputValues, [""]);
  assert.deepEqual(witness.inputEvents, []);
  assert.deepEqual(witness.final, [[]]);
  assert.deepEqual(witness.dispatch, []);
});
