# AppReady
Evidence-backed compatibility testing for AI agents using applications.

## Local use

Use Node `>=24.12.0 <25`, the reviewed `playwright@1.65.2` lockfile, and
Playwright's pinned Chromium headless build `159.0.8154.6` (revision `1255`).
Have the setup owner verify and provision these exact dependencies before running
the commands. If the browser cache is outside the default location, set
`PLAYWRIGHT_BROWSERS_PATH` to the approved cache. Chromium must be able to launch
with its sandbox enabled.

```shell
node fixtures/server.ts
node src/cli.ts inspect "<printed clear URL>"
node src/cli.ts compare
npm --prefix . test
```

Keep the fixture server running in one terminal while inspecting its URL from
another. `compare` starts and stops its own loopback server and leads with the
observed Create button name difference.

## Scope and evidence

Use AppReady only with applications you control or have permission to inspect.
AppReady takes one Chromium accessibility observation of the main document
after waiting for `DOMContentLoaded`. Neither that event nor the observation
guarantees that the application is ready. AppReady reports selected roles,
computed accessible names, and applicable control states; it does not inspect
embedded frames or follow links.
An observed main-document navigation or URL change invalidates the observation,
even if the page restores the original URL. AppReady also discards the
observation and closes unexpected pages it detects, including blank popups.
Detecting a new page is not a guarantee of preventing network contact.

The initial document redirect is rejected before following it. Routed HTTP(S)
requests must be bodyless GETs, and service workers are blocked. Other redirect
hops are not guaranteed separate routing callbacks, and WebSockets and browser
traffic such as DNS are outside this method gate. Network requests and even GETs
can have side effects; AppReady is not a network sandbox.

Each capture reserves part of its 20-second wait budget for cleanup. If a
context cannot be closed promptly, AppReady also requests shutdown of its
owned browser. It suppresses evidence if cleanup cannot be confirmed in time.
After a successful observation, cleanup may use more of the remaining budget
to allow for a slower browser shutdown.
The deadline bounds AppReady's waits, not Chromium's lifetime: Playwright can
still be shutting down after the deadline, and a wedged transport or forced
process termination cannot be guaranteed to clean up by then.

Use synthetic data when possible. Accessible names can contain sensitive text,
and shell redirection or CI logs may retain the output. AppReady emits only the
selected evidence locally; it does not save raw diagnostics or upload evidence.
The direct CLI rejects nonempty inherited `DEBUG`, `DEBUG_FILE`, `NODE_DEBUG`,
`PWDEBUG`, and `PWDEBUGIMPL` settings (including Playwright's npm aliases for
the last two) before starting browser or fixture work. It also rejects
`SELENIUM_REMOTE_URL`; captures require local Chromium. This cannot suppress
diagnostics Node emits during its own startup. This release supports only the
standalone CLI. In-process embedding is unsupported: AppReady cannot undo
diagnostic hooks or control environment changes made by other code in a shared
Node process.
An observation is not a workflow run, an agent success prediction, a readiness
score, or an accessibility compliance certification.

## Manual fixture check

1. Start the fixture server and open both printed URLs in local Chromium. On
   each fresh page, check that the visible Create button is present and the list
   is empty. Enter a synthetic item, click Create, and verify that the exact
   text appears in the list.
2. Reload each page and confirm the list is empty. Enter a different synthetic
   item, Tab to Create, activate it with Space or Enter, and confirm the exact
   text appears again.
3. In Chromium DevTools, inspect the native button's computed accessibility
   properties. Both roles should be `button`; the name should be `Create` on
   clear and empty on impaired. Run `node src/cli.ts compare` and check that the
   difference comes first, followed by clear, impaired, scope, and `Workflow not
   run.` Record only a terse pass or fail, not screenshots or browser traces.
