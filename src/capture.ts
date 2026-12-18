import type { Browser, BrowserContext, CDPSession, Page, Route } from "playwright";
import { projectRootAX } from "./evidence.ts";
import type { Observation } from "./evidence.ts";

const navigationTimeout = 10_000;
const captureTimeout = 20_000;
const cleanupWindow = 3_000;
const completedObservationCleanupWindow = 8_000;
const detachWindow = 500;
const contextCloseWindow = 1_000;

function deadlineError(): Error {
  return new Error("Observation deadline exceeded");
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
      finish(() => reject(deadlineError()));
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
    }, (error) => finish(() => reject(error)));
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
  return {
    signal: active,
    run: <T>(start: () => Promise<T>, disposeLate?: (value: T) => Promise<void>) =>
      withinDeadline(start, workEnd, active, disposeLate),
    timeout(cap = captureTimeout) {
      active.throwIfAborted();
      const remaining = workEnd - performance.now();
      if (remaining <= 0) throw deadlineError();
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

async function openOnlyPage(context: BrowserContext, work: WorkBudget) {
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

async function installNavigationGuard(page: Page, target: URL, session: CDPSession, work: WorkBudget) {
  let rootFrameId: string | undefined;
  let initialRequest = false;
  let changed = false;
  const requestUrl = new URL(target);
  requestUrl.hash = "";

  session.on("Page.frameNavigated", ({ frame }) => {
    if (frame.parentId) return;
    const url = frame.url + (frame.url.includes("#") ? "" : frame.urlFragment ?? "");
    if (!rootFrameId && !initialRequest && url === "about:blank") return;
    if (rootFrameId || !initialRequest || !sameUrl(url, target.href) || !frame.loaderId) {
      changed = true;
      return;
    }
    rootFrameId = frame.id;
  });
  session.on("Page.navigatedWithinDocument", ({ frameId, url }) => {
    if (frameId === rootFrameId && !sameUrl(url, target.href)) changed = true;
  });
  session.once("close", () => { changed = true; });
  await send(session, "Page.enable", work);
  await work.run(() => page.context().route("**/*", async (route: Route) => {
    const request = route.request();
    if (work.signal.aborted) {
      await route.abort().catch(() => undefined);
      return;
    }
    let frame;
    try {
      frame = request.frame();
    } catch {
      if (request.isNavigationRequest()) changed = true;
      await route.abort();
      return;
    }
    if (frame.page() !== page) {
      changed = true;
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
      changed = true;
      await route.abort();
      return;
    }
    initialRequest = true;
    let fetched;
    try {
      fetched = await work.run(
        () => route.fetch({
          maxRedirects: 0, maxRetries: 0, signal: work.signal, timeout: work.timeout(navigationTimeout),
        }),
        (response) => response.dispose(),
      );
      work.signal.throwIfAborted();
      if (fetched.status() >= 300 && fetched.status() < 400) {
        changed = true;
        await route.abort();
      } else {
        await route.fulfill({ response: fetched });
      }
    } catch {
      changed = true;
      if (!page.isClosed()) await route.abort().catch(() => undefined);
    } finally {
      if (fetched) {
        const response = fetched;
        await closeWithin(() => response.dispose(), performance.now() + detachWindow);
      }
    }
  }));

  return function assertCurrent(): void {
    if (changed || !rootFrameId || !sameUrl(page.url(), target.href)) {
      throw new Error("Main-document observation unavailable");
    }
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

export async function capturePage(target: URL, options: { signal?: AbortSignal } = {}): Promise<Observation> {
  assertLocalBrowserEnvironment();
  const work = workBudget(options.signal);
  // The direct CLI checks inherited diagnostics before reaching this runtime import.
  const { chromium } = await work.run(() => import("playwright"));
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let session: CDPSession | undefined;
  let observation: Observation | undefined;
  let assertNoUnexpectedPage: (() => void) | undefined;
  try {
    const launched = browser = await work.run(() => {
      assertLocalBrowserEnvironment();
      return chromium.launch({
        chromiumSandbox: true, timeout: work.timeout(navigationTimeout),
        handleSIGINT: false, handleSIGTERM: false,
      });
    }, (late) => late.close());
    const opened = context = await work.run(
      () => launched.newContext({ serviceWorkers: "block", acceptDownloads: false }),
      (late) => late.close(),
    );
    const pageGuard = await openOnlyPage(opened, work);
    const { page, assertOnlyPage } = pageGuard;
    assertNoUnexpectedPage = pageGuard.assertNoUnexpectedPage;
    assertOnlyPage();
    const cdp = session = await work.run(() => opened.newCDPSession(page), (late) => late.detach());
    const assertCurrent = await installNavigationGuard(page, target, cdp, work);
    const response = await work.run(() => page.goto(target.href, {
      waitUntil: "domcontentloaded", signal: work.signal, timeout: work.timeout(navigationTimeout),
    }));
    if (!response?.ok()) throw new Error("Main-document response unavailable");
    assertOnlyPage();
    assertCurrent();
    const projected = projectRootAX(await send(cdp, "Accessibility.getFullAXTree", work));
    const history = await send(cdp, "Page.getNavigationHistory", work);
    const current = history.entries[history.currentIndex];
    if (!current || !sameUrl(current.url, target.href)) throw new Error("Main-document history changed");
    assertCurrent();
    assertOnlyPage();
    work.timeout();
    observation = projected;
  } finally {
    const end = work.cleanupEnd(observation !== undefined && !work.signal.aborted);
    const cdp = session;
    const opened = context;
    const launched = browser;
    const detached = !cdp || !observation || work.signal.aborted ||
      await closeWithin(() => cdp.detach(), Math.min(end, performance.now() + detachWindow));
    const contextClosed = !opened ||
      await closeWithin(() => opened.close(), Math.min(end, performance.now() + contextCloseWindow));
    // Escalate to the owned browser even when context shutdown never responds.
    const browserClosed = !launched || await closeWithin(() => launched.close(), end);
    if (observation && (!detached || !contextClosed || !browserClosed)) {
      throw new Error("Observation cleanup unavailable");
    }
  }
  assertNoUnexpectedPage?.();
  options.signal?.throwIfAborted();
  return observation;
}

function assertLocalBrowserEnvironment(): void {
  if (process.env.SELENIUM_REMOTE_URL) throw new Error("Remote Chromium is not supported");
}
