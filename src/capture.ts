import type { APIResponse, Browser, BrowserContext, CDPSession, Frame, Page, Request, Route } from "playwright";
import { projectRootAX } from "./evidence.ts";
import type { Observation } from "./evidence.ts";
import { executeWorkflowSteps, observeRenderedText } from "./workflow.ts";
import type { WorkflowDeclaration, WorkflowResult } from "./workflow.ts";

const navigationTimeout = 10_000;
const captureTimeout = 20_000;
const cleanupWindow = 3_000;
const completedObservationCleanupWindow = 8_000;
const detachWindow = 500;
const contextCloseWindow = 1_000;

class DeadlineExceeded extends Error {
  readonly shared: boolean;

  constructor(shared = false) {
    super("Observation deadline exceeded");
    this.shared = shared;
  }
}

// Bounding the wait does not cancel the underlying operation. Acquisitions with
// no cancellation API keep a disposal handler even after the caller unwinds.
export function withinDeadline<T>(
  start: () => Promise<T>,
  end: number,
  signal?: AbortSignal,
  disposeLate?: (value: T) => Promise<void>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let waiting = true;
    const timer = setTimeout(expire, Math.max(0, Math.ceil(end - performance.now())));
    const abort = () => finish(() => reject(signal?.reason));
    function finish(settle: () => void) {
      if (!waiting) return;
      waiting = false;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      settle();
    }
    function expire() {
      finish(() => reject(new DeadlineExceeded()));
    }
    if (signal?.aborted) return abort();
    if (performance.now() >= end) return expire();
    signal?.addEventListener("abort", abort, { once: true });
    let pending: Promise<T>;
    try {
      pending = start();
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    void pending.then((value) => {
      if (signal?.aborted) abort();
      if (performance.now() >= end) expire();
      if (waiting) finish(() => resolve(value));
      else if (disposeLate) void Promise.resolve().then(() => disposeLate(value)).catch(() => undefined);
    }, (error) => {
      if (signal?.aborted) abort();
      if (performance.now() >= end) expire();
      finish(() => reject(error));
    });
  });
}

export async function closeWithin(start: () => Promise<void>, end: number): Promise<boolean> {
  // Always start cleanup, even if a delayed event loop already spent the budget.
  const pending = Promise.resolve().then(start);
  void pending.catch(() => undefined);
  try {
    await withinDeadline(() => pending, end);
    return true;
  } catch {
    return false;
  }
}

function workBudget(signal?: AbortSignal) {
  const end = performance.now() + captureTimeout;
  const workEnd = end - cleanupWindow;
  const workSignal = AbortSignal.timeout(captureTimeout - cleanupWindow);
  const active = signal ? AbortSignal.any([signal, workSignal]) : workSignal;
  const timedOut = () => workSignal.aborted && active.reason === workSignal.reason;
  return {
    signal: active,
    run: <T>(start: () => Promise<T>, disposeLate?: (value: T) => Promise<void>) =>
      withinDeadline(start, workEnd, active, disposeLate).catch((error: unknown) => {
        if (timedOut() || error instanceof DeadlineExceeded) {
          throw new DeadlineExceeded(true);
        }
        throw error;
      }),
    timeout(cap = captureTimeout) {
      if (timedOut()) throw new DeadlineExceeded(true);
      active.throwIfAborted();
      const remaining = workEnd - performance.now();
      if (remaining <= 0) throw new DeadlineExceeded(true);
      return Math.min(cap, Math.ceil(remaining));
    },
    cleanupEnd(observationReady = false) {
      const window = observationReady ? completedObservationCleanupWindow : cleanupWindow;
      return Math.min(end, performance.now() + window);
    },
  };
}

type WorkBudget = ReturnType<typeof workBudget>;

function send<M extends Parameters<CDPSession["send"]>[0]>(session: CDPSession, method: M, work: WorkBudget) {
  return work.run(() => session.send(method, undefined, { signal: work.signal, timeout: work.timeout() }));
}

function sameUrl(left: string, right: string): boolean {
  return new URL(left).href === new URL(right).href;
}

async function openOnlyPage(context: BrowserContext, work: WorkBudget, onViolation?: () => void) {
  const duringSetup = new Set<Page>();
  const closing = new WeakSet<Page>();
  let owned: Page | undefined;
  let changed = false;
  function observePage(page: Page) {
    if (!owned) {
      duringSetup.add(page);
      return;
    }
    if (page === owned) return;
    changed = true;
    onViolation?.();
    if (closing.has(page)) return;
    closing.add(page);
    // The context remains the cleanup owner if an individual close stalls.
    void Promise.resolve().then(() => page.close()).catch(() => undefined);
  }
  context.on("page", observePage);
  const page = await work.run(() => context.newPage(), (late) => late.close());
  owned = page;
  for (const seen of duringSetup) observePage(seen);
  duringSetup.clear();
  function assertNoUnexpectedPage(): void {
    if (changed) throw new Error("Main-document observation unavailable");
  }
  return {
    page,
    assertNoUnexpectedPage,
    assertOnlyPage() {
      const pages = context.pages();
      for (const seen of pages) observePage(seen);
      assertNoUnexpectedPage();
      if (pages.length !== 1 || pages[0] !== page || page.isClosed()) {
        throw new Error("Main-document observation unavailable");
      }
    },
  };
}

interface ReplayGuard {
  mainFrame: Frame;
  fail(reason: BrowserFault): void;
  sessionCloseExpected(): boolean;
}

type BrowserFault = "scope" | "transport" | "action" | "deadline" | "credentials" | "response";

class WorkflowFault extends Error {
  readonly diagnostic: BrowserFault | "unavailable" | "cleanup";

  constructor(diagnostic: BrowserFault | "unavailable" | "cleanup") {
    super("Workflow operation unavailable");
    this.diagnostic = diagnostic;
  }
}

class CleanupUnconfirmed extends Error {
  constructor(cause: unknown) {
    super("Browser cleanup could not be confirmed", { cause });
  }
}

async function installNavigationGuard(
  page: Page, target: URL, session: CDPSession, work: WorkBudget, replay?: ReplayGuard,
) {
  let rootFrameId: string | undefined;
  let initialRequest = false;
  let changed = false;
  const requestUrl = new URL(target);
  requestUrl.hash = "";
  let forwarding = true;
  let buffering = false;
  let replayQueue = Promise.resolve();

  function invalidate(): void {
    changed = true;
    replay?.fail("scope");
  }
  session.on("Page.frameNavigated", ({ frame }) => {
    if (frame.parentId) {
      replay?.fail("scope");
      return;
    }
    const url = frame.url + (frame.url.includes("#") ? "" : frame.urlFragment ?? "");
    if (!rootFrameId && !initialRequest && url === "about:blank") return;
    if (rootFrameId || !initialRequest || !sameUrl(url, target.href) || !frame.loaderId) {
      invalidate();
      return;
    }
    rootFrameId = frame.id;
  });
  session.on("Page.navigatedWithinDocument", ({ frameId, url }) => {
    if (frameId === rootFrameId && !sameUrl(url, target.href)) invalidate();
  });
  if (replay) session.on("Page.frameAttached", invalidate);
  session.once("close", () => {
    if (replay) {
      if (!replay.sessionCloseExpected()) replay.fail("transport");
    } else {
      invalidate();
    }
  });
  await send(session, "Page.enable", work);

  async function fetchWithoutRedirects(route: Route): Promise<void> {
    let fetched: APIResponse | undefined;
    try {
      fetched = await work.run(
        () => route.fetch({
          maxRedirects: 0, maxRetries: 0, signal: work.signal, timeout: work.timeout(navigationTimeout),
        }),
        (response) => response.dispose(),
      );
      work.signal.throwIfAborted();
      if (fetched.status() >= 300 && fetched.status() < 400) {
        invalidate();
        await route.abort();
      } else {
        await route.fulfill({ response: fetched });
      }
    } catch (error) {
      if (!replay) invalidate();
      else if (!work.signal.aborted) {
        replay.fail(error instanceof DeadlineExceeded && error.shared ? "deadline" : "action");
      }
      if (!page.isClosed()) await route.abort().catch(() => undefined);
    } finally {
      if (fetched) {
        const response = fetched;
        await closeWithin(() => response.dispose(), performance.now() + detachWindow);
      }
    }
  }

  async function replayRequest(route: Route, guard: ReplayGuard): Promise<void> {
    let fetched: APIResponse | undefined;
    let fault: BrowserFault = "credentials";
    try {
      if (!forwarding || work.signal.aborted) {
        await route.abort().catch(() => undefined);
        return;
      }
      // Chromium's pinned interception implementation publishes the paused
      // request headers before dispatching the route. Do not use provisional
      // headers or reconstruct credentials from the browser cookie jar.
      const actual = await work.run(() => route.request().headersArray());
      const headers: Record<string, string> = Object.create(null);
      for (const { name, value } of actual) {
        const key = name.toLowerCase();
        if (key === "proxy-authorization" || Object.hasOwn(headers, key)) {
          throw new WorkflowFault("credentials");
        }
        headers[key] = value;
      }
      // The pinned API client consults its cookie jar only when Cookie is
      // absent. An explicit empty value preserves anonymity, not wire absence.
      headers.cookie ??= "";
      if (!forwarding) {
        await route.abort().catch(() => undefined);
        return;
      }
      fault = "response";
      const timeout = work.timeout(navigationTimeout);
      buffering = true;
      fetched = await work.run(
        () => route.fetch({ headers, maxRedirects: 0, maxRetries: 0, signal: work.signal, timeout }),
        (response) => response.dispose(),
      );
      // The pinned Node transport does not follow redirects with this option.
      // It returns the status only after buffering the body, even for a 3xx.
      if ([301, 302, 303, 307, 308].includes(fetched.status())) throw new WorkflowFault("scope");
      // The context API client can already have applied Set-Cookie, even
      // when Chromium would ignore it. Do not fulfill or forward a subsequent
      // request under that potentially changed credential policy.
      if (Object.hasOwn(fetched.headers(), "set-cookie")) throw new WorkflowFault("credentials");
      if (fetched.status() >= 300 && fetched.status() < 400) throw new WorkflowFault("response");
      buffering = false;
      work.timeout();
      if (forwarding) await route.fulfill({ response: fetched });
      else await route.abort().catch(() => undefined);
    } catch (error) {
      if (error instanceof WorkflowFault) guard.fail(error.diagnostic as BrowserFault);
      else if (error instanceof DeadlineExceeded && error.shared) guard.fail("deadline");
      else if (!work.signal.aborted && forwarding) guard.fail(fault);
      if (!page.isClosed()) await route.abort().catch(() => undefined);
    } finally {
      buffering = false;
      if (fetched) {
        const response = fetched;
        await closeWithin(() => response.dispose(), performance.now() + detachWindow);
      }
    }
  }

  function replayAllowed(request: Request, guard: ReplayGuard): boolean {
    try {
      const frame = request.frame();
      const url = new URL(request.url());
      return frame === guard.mainFrame && frame.page() === page &&
        request.method() === "GET" && request.postDataBuffer() === null &&
        url.protocol === target.protocol && !url.username && !url.password &&
        (request.isNavigationRequest()
          ? !initialRequest && url.href === requestUrl.href
          : initialRequest && url.origin === target.origin);
    } catch {
      return false;
    }
  }

  const context = page.context();
  if (replay) {
    // Playwright stops dispatching context routes as soon as close() starts.
    // Its passive request events can still expose an intercepted HTTP(S)
    // request during that gap. Observe them without forwarding anything.
    context.on("request", (request) => {
      if ((!forwarding || work.signal.aborted) && /^https?:/iu.test(request.url()) &&
          !replayAllowed(request, replay)) invalidate();
    });
  }
  await work.run(() => context.route("**/*", async (route: Route) => {
    if (replay) {
      try {
        const request = route.request();
        if (!replayAllowed(request, replay)) {
          invalidate();
          await route.abort().catch(() => undefined);
          return;
        }
        if (!forwarding || work.signal.aborted) {
          await route.abort().catch(() => undefined);
          return;
        }
        if (request.isNavigationRequest()) initialRequest = true;
        // Keep the existing transport. Serialize replay so no later request
        // can use the cookie jar before the prior response is checked.
        const queued = replayQueue.then(() => replayRequest(route, replay));
        replayQueue = queued.catch(() => undefined);
        await queued;
      } catch {
        invalidate();
        await route.abort().catch(() => undefined);
      }
      return;
    }

    // Keep Phase 1's read-only observation and subresource handling unchanged.
    if (work.signal.aborted) {
      await route.abort().catch(() => undefined);
      return;
    }
    const request = route.request();
    let frame;
    try {
      frame = request.frame();
    } catch {
      if (request.isNavigationRequest()) invalidate();
      await route.abort();
      return;
    }
    if (frame.page() !== page) {
      invalidate();
      await route.abort();
      return;
    }
    const canForward = request.method() === "GET" && request.postDataBuffer() === null;
    if (!request.isNavigationRequest() || frame.parentFrame()) {
      if (canForward) await route.continue();
      else await route.abort();
      return;
    }
    if (frame !== page.mainFrame() || initialRequest || !canForward || !sameUrl(request.url(), requestUrl.href)) {
      invalidate();
      await route.abort();
      return;
    }
    initialRequest = true;
    await fetchWithoutRedirects(route);
  }));

  return {
    assertCurrent() {
      if (changed || !rootFrameId || !sameUrl(page.url(), target.href)) {
        replay?.fail("scope");
        throw new Error("Main-document observation unavailable");
      }
      return rootFrameId;
    },
    stopForwarding(candidateReady: boolean) {
      forwarding = false;
      // No verdict can outrun validation of a response that might change
      // the context's credentials.
      if (candidateReady && buffering) replay?.fail("response");
    },
  };
}

export async function observeRootAX(page: Page, signal?: AbortSignal, session?: CDPSession): Promise<Observation> {
  const work = workBudget(signal);
  const cdp = session ?? await work.run(() => page.context().newCDPSession(page), (late) => late.detach());
  let observation: Observation | undefined;
  try {
    observation = projectRootAX(await send(cdp, "Accessibility.getFullAXTree", work));
  } finally {
    if (!session) {
      const detached = await closeWithin(() => cdp.detach(), work.cleanupEnd());
      if (observation && !detached) throw new Error("Observation cleanup unavailable");
    }
  }
  signal?.throwIfAborted();
  return observation;
}

interface GuardedPage {
  frame: Frame;
  session: CDPSession;
  work: WorkBudget;
  assertScope(): string;
}

async function withGuardedPage<T>(
  target: URL, active: AbortSignal | undefined,
  collect: (owner: GuardedPage) => Promise<T>,
  violation?: AbortController,
): Promise<T> {
  assertLocalBrowserEnvironment();
  const latch = (diagnostic: BrowserFault) => violation?.abort(new WorkflowFault(diagnostic));
  const fail = violation ? () => latch("scope") : undefined;
  const lost = () => latch("transport");
  const work = workBudget(active);
  // The direct CLI checks inherited diagnostics before reaching this runtime import.
  const { chromium } = await work.run(() => import("playwright")).catch((error: unknown) => {
    if (violation && !work.signal.aborted && !(error instanceof DeadlineExceeded)) {
      throw new WorkflowFault("unavailable");
    }
    throw error;
  });
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let session: CDPSession | undefined;
  let result: T | undefined;
  let operationError: unknown;
  let assertNoUnexpectedPage: (() => void) | undefined;
  let stopForwarding: ((candidateReady: boolean) => void) | undefined;
  let detaching = false;
  let closingContext = false;
  let closingBrowser = false;
  const contextCloseExpected = () => closingContext || closingBrowser;
  try {
    const launched = browser = await work.run(() => {
      assertLocalBrowserEnvironment();
      return chromium.launch({
        chromiumSandbox: true, timeout: work.timeout(navigationTimeout),
        handleSIGINT: false, handleSIGTERM: false,
      });
    }, (late) => late.close()).catch((error: unknown) => {
      if (violation && !work.signal.aborted && !(error instanceof DeadlineExceeded)) {
        throw new WorkflowFault("transport");
      }
      throw error;
    });
    if (fail) launched.on("disconnected", () => { if (!closingBrowser) lost(); });
    const opened = context = await work.run(
      () => launched.newContext({ serviceWorkers: "block", acceptDownloads: false }),
      (late) => late.close(),
    );
    if (fail) opened.on("close", () => { if (!contextCloseExpected()) lost(); });
    const pageGuard = await openOnlyPage(opened, work, fail);
    const { page, assertOnlyPage } = pageGuard;
    assertNoUnexpectedPage = pageGuard.assertNoUnexpectedPage;
    assertOnlyPage();
    const frame = page.mainFrame();
    if (fail) {
      let navigated = false;
      page.on("frameattached", fail);
      // Keep observing page-level navigation even after the CDP guard detaches.
      page.on("framenavigated", (seen) => {
        try {
          if (seen !== frame || navigated || !sameUrl(seen.url(), target.href)) fail();
          navigated = true;
        } catch {
          fail();
        }
      });
      page.on("crash", lost);
      page.on("close", () => { if (!contextCloseExpected()) lost(); });
      if (page.frames().length !== 1) fail();
    }
    const cdp = session = await work.run(() => opened.newCDPSession(page), (late) => late.detach());
    const { assertCurrent, stopForwarding: stopReplay } = await installNavigationGuard(
      page, target, cdp, work, fail && {
        mainFrame: frame, fail: latch, sessionCloseExpected: () => detaching || contextCloseExpected(),
      },
    );
    if (fail) stopForwarding = stopReplay;
    function assertScope(): string {
      work.timeout();
      const frameId = assertCurrent();
      assertOnlyPage();
      if (fail && (page.mainFrame() !== frame || page.frames().length !== 1)) {
        fail();
        work.timeout();
      }
      return frameId;
    }
    const response = await work.run(() => page.goto(target.href, {
      waitUntil: "domcontentloaded", signal: work.signal, timeout: work.timeout(navigationTimeout),
    }));
    if (!response?.ok()) throw new Error("Main-document response unavailable");
    assertOnlyPage();
    assertCurrent();
    if (fail) assertScope();
    const candidate = await collect({ frame, session: cdp, work, assertScope });
    if (fail) assertScope();
    const history = await send(cdp, "Page.getNavigationHistory", work);
    const current = history.entries[history.currentIndex];
    if (!current || !sameUrl(current.url, target.href)) {
      fail?.();
      throw new Error("Main-document history changed");
    }
    assertCurrent();
    assertOnlyPage();
    if (fail) assertScope();
    work.timeout();
    result = candidate;
  } catch (error) {
    if (violation && !active?.aborted) {
      // Teardown can produce its own scope or transport notifications.
      // Keep the work fault first, including untyped action/read failures.
      violation.abort(error instanceof WorkflowFault ? error :
        new WorkflowFault(error instanceof DeadlineExceeded && error.shared ? "deadline" : "action"));
    }
    operationError = error;
    throw error;
  } finally {
    stopForwarding?.(result !== undefined);
    const end = work.cleanupEnd(result !== undefined && !work.signal.aborted);
    const cdp = session;
    const opened = context;
    const launched = browser;
    const detached = !cdp || result === undefined || work.signal.aborted ||
      await closeWithin(() => {
        detaching = true;
        return cdp.detach();
      }, Math.min(end, performance.now() + detachWindow));
    const contextClosed = !opened ||
      await closeWithin(() => {
        closingContext = true;
        return opened.close();
      }, Math.min(end, performance.now() + contextCloseWindow));
    // Escalate to the owned browser even when context shutdown never responds.
    const browserClosed = !launched || await closeWithin(() => {
      closingBrowser = true;
      return launched.close();
    }, end);
    if (!detached || !contextClosed || !browserClosed) {
      if (violation) throw new CleanupUnconfirmed(operationError);
      if (result !== undefined) throw new Error("Observation cleanup unavailable");
    }
  }
  assertNoUnexpectedPage?.();
  active?.throwIfAborted();
  if (result === undefined) throw new Error("Main-document result unavailable");
  return result;
}

export async function capturePage(target: URL, options: { signal?: AbortSignal } = {}): Promise<Observation> {
  return withGuardedPage(target, options.signal, async ({ session, work }) =>
    projectRootAX(await send(session, "Accessibility.getFullAXTree", work)));
}

export async function runWorkflow(
  target: URL, declaration: WorkflowDeclaration, { signal }: { signal?: AbortSignal } = {},
): Promise<WorkflowResult> {
  const violation = new AbortController();
  const active = signal ? AbortSignal.any([signal, violation.signal]) : violation.signal;
  try {
    return await withGuardedPage(target, active, ({ frame, session, work, assertScope }) => {
      async function guardedRead<T>(
        start: () => Promise<T>, disposeLate?: (value: T) => Promise<void>,
      ): Promise<T> {
        assertScope();
        const value = await work.run(start, disposeLate);
        try {
          assertScope();
        } catch (error) {
          if (disposeLate) void disposeLate(value).catch(() => undefined);
          throw error;
        }
        return value;
      }
      const options = () => ({ signal: work.signal, timeout: work.timeout() });
      let confirmationWorld: string | undefined;
      async function openConfirmationWorld(): Promise<string> {
        const frameId = assertScope();
        const worldName = "AppReady confirmation";
        const contexts = new Map<number, string>();
        const observeContext: Parameters<typeof session.on<"Runtime.executionContextCreated">>[1] =
          ({ context }) => {
            if (context.name === worldName && context.auxData?.frameId === frameId &&
                context.auxData?.type === "isolated" && typeof context.uniqueId === "string" && context.uniqueId) {
              contexts.set(context.id, context.uniqueId);
            }
          };
        session.on("Runtime.executionContextCreated", observeContext);
        try {
          await guardedRead(() => session.send("Runtime.enable", undefined, options()));
          const { executionContextId } = await guardedRead(() =>
            session.send("Page.createIsolatedWorld", { frameId, worldName, grantUniveralAccess: false }, options()));
          const uniqueId = contexts.get(executionContextId);
          if (!uniqueId) throw new Error("Confirmation world unavailable");
          return uniqueId;
        } finally {
          session.off("Runtime.executionContextCreated", observeContext);
        }
      }
      return executeWorkflowSteps(frame, declaration, {
        signal: work.signal,
        timeout: () => work.timeout(),
        run: guardedRead,
        async observeConfirmation(text) {
          const now = () => performance.timeOrigin + performance.now();
          const cutoff = now() + 1_500;
          const world = confirmationWorld ??= await openConfirmationWorld();
          if (now() >= cutoff) throw new Error("Confirmation observation expired before dispatch");
          const { result, exceptionDetails } = await guardedRead(() => session.send("Runtime.callFunctionOn", {
            uniqueContextId: world,
            functionDeclaration: observeRenderedText.toString(),
            arguments: [{ value: { text, cutoff } }],
            awaitPromise: true, returnByValue: true, silent: true,
          }, options()));
          const bucket: unknown = result?.value;
          if (exceptionDetails || result?.type !== "string" ||
              (bucket !== "confirmed" && bucket !== "zero" && bucket !== "multiple") ||
              (bucket === "confirmed" ? now() >= cutoff : now() < cutoff)) {
            throw new Error("Confirmation observation unavailable");
          }
          return bucket;
        },
        async oneUnnamedButton() {
          const response = await guardedRead(() => send(session, "Accessibility.getFullAXTree", work));
          try {
            const { nodes } = projectRootAX(response);
            return nodes.filter(({ role, name }) => role === "button" && name === "").length === 1
              ? true : undefined;
          } catch {
            // A response without a clean projected root contributes no advisory.
            return undefined;
          }
        },
      });
    }, violation);
  } catch (error) {
    const cleanupUnconfirmed = error instanceof CleanupUnconfirmed;
    const cleanup = cleanupUnconfirmed ? { cleanupUnconfirmed: true } as const : {};
    if (signal?.aborted && active.reason === signal.reason) {
      return { kind: "runner-error", reason: "interrupted", ...cleanup };
    }
    const fault = active.aborted ? active.reason : cleanupUnconfirmed ? error.cause : error;
    if (cleanupUnconfirmed && !active.aborted && fault === undefined) {
      return { kind: "runner-error", reason: "cleanup" };
    }
    return {
      kind: "runner-error",
      reason: fault instanceof WorkflowFault ? fault.diagnostic
        : fault instanceof DeadlineExceeded && fault.shared ? "deadline" : "action",
      ...cleanup,
    };
  }
}

function assertLocalBrowserEnvironment(): void {
  if (process.env.SELENIUM_REMOTE_URL) throw new Error("Remote Chromium is not supported");
}
