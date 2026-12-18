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

## Replay a local workflow

Start `node fixtures/server.ts` and keep it running. In another terminal, use
the actual `/clear` and `/impaired` URLs it printed with the same declaration:

```shell
node src/cli.ts workflow "<printed clear URL>" fixtures/create-and-confirm.json
node src/cli.ts workflow "<printed impaired URL>" fixtures/create-and-confirm.json
```

Supply one explicit, credential-free HTTP(S) URL for a page you control or
are authorized to operate, and a relative declaration path beneath the current
working directory. Absolute, drive-relative and parent-traversal spellings are
rejected. Use synthetic data.
The bundled declaration fills the item name, clicks Create, and checks for the
exact visible item text. Clear reports the observed confirmation; impaired stops
at the button and suggests how to expose its visible label to accessibility APIs.

Declaration admission is currently supported on Windows with the in-box
Windows PowerShell and permission to compile the runner's fixed `Add-Type`
helper using the account's normal temporary directory. The runner locates
PowerShell from the agreeing OS-loaded core DLL paths, not `SystemRoot` or
`PATH` from the environment. This relies on a trusted Windows installation
with its normal system-directory protections; it does not verify signatures
or ACLs itself. Missing or inconsistent installation information fails closed.
Locality is based on Windows' fixed-drive, disk-device, and opened-handle
classifications, not physical storage attestation. Admission rejects links,
reparse points, and paths whose locality cannot be verified. Other platforms
fail closed for `workflow` file admission; `inspect` and `compare` are unchanged. Admission
waits at most five seconds and requests termination of its file helper on
interruption or timeout. The entire declaration is validated before browser
work. It must be a regular
UTF-8 JSON file of at most 16 KiB, with exactly `version` (the number `1`) and
`steps` (1–12 entries, ending in `assertText`). The only step shapes are:

| `action` | Other fields | Rule |
|---|---|---|
| `fill` | `name`, `value` | One exact accessible textbox name; fill once. |
| `click` | `name` | One exact accessible button name; click once. |
| `assertText` | `text` | Observe one visible rendered-text match literally equal to `text`. |

Extra fields and duplicate JSON keys are rejected. Step fields are strings:
`name` must be nonblank and at most 128 UTF-16 code units; `value` can be empty
and is limited to 512; `text` must be nonblank and is limited to 512. Accessible
names match the entire name, case-sensitively, with Playwright's whitespace
normalization (leading and trailing whitespace is ignored and runs collapse).
Confirmation text uses a separate literal comparison. The runner rechecks the
full target set and bound identity just before dispatch. Fill requires an
editable native `textarea` or an `input` with no `type` or with type `text`,
`email`, `tel`, or `url` (case-insensitive). It sets the checked control's
native value and sends standard `input` and `change` events to that element,
without using focus or the keyboard. Apps that require trusted keystrokes or
trusted input events are unsupported. An ordinary label may name the native
textbox, but the runner never fills a label or follows an association to
another control. Playwright supplies a semantic snapshot to the fill callback;
the selector query and callback are not one browser transaction. The fill
callback uses the application's JavaScript world and is not an integrity
boundary against page-script instrumentation. The declaration cannot supply
selectors or scripts.

Click uses a real, non-forced Playwright click on the original element after
an actionability trial and a fresh exact semantic check. If that check finds
multiple matches or a stale element, replay stops without choosing a
replacement. The check and trusted pointer dispatch are not atomic: even the
same element's role or name can change in between. Run workflows only on
stable, developer-controlled fixtures or components. These checks are not a
security boundary or a guarantee of correct dispatch on untrusted or dynamic
pages.

Workflow replay uses one fresh local sandboxed Chromium context and the original
main frame. Intercepted HTTP(S) requests must be same-origin, main-frame,
bodyless GETs; the runner refuses intercepted redirects and does not permit
routed HTTP writes. A detected extra page, child frame, or later navigation
invalidates the run. This policy is not an egress sandbox or a rollback
guarantee: detection and actions are not atomic, and input already delivered
cannot be undone. The network and lifetime limitations below still apply.

Replay uses Playwright's Node HTTP(S) transport, not the original Chromium
connection. It uses the intercepted Chromium request headers, not cookies
looked up from the context; that does not make the wire behavior identical.
A missing Cookie header is sent as an explicitly empty Cookie
header to prevent the pinned transport from adding cookies. Services that
distinguish absence from an empty Cookie header are not supported. Responses that
set cookies are rejected because this transport cannot preserve the browser's
credential policy for them. Replay buffers each response before checking its
status and fulfilling it. A completed redirect is rejected without following
it, including on initial navigation. A response that cannot be buffered
(including an incomplete redirect) can fail as a response or deadline error
before its status is available. Incremental or open-ended streaming and non-redirect
3xx responses such as 304 are unsupported.

Each confirmation is sampled in a runner-owned isolated world in the guarded
main frame, using the host's 1.5-second cutoff within the shared run deadline.
Only a validated result bucket is accepted. A healthy window with no single literal
match produces a finding. If the run's budget, scope, or browser transport
fails, or a read fails, the result is an operational error instead. The
observation checks HTML elements in the main document body (not separate frames
or shadow trees) for a visible layout box and literal `innerText`. Nested
literal matches count at the deepest matching elements, and text that matches
only after normalization does not count. The DOM scan is capped at 4,096
element/text nodes and 128 Ki UTF-16 code units; exceeding a cap is an
operational error. This is not a pixel-level visibility proof. An already visible
confirmation may satisfy the assertion, so a pass is not proof that the action
caused it.

Workflow findings report the affected step, what was sought, a count bucket,
and a fix. Expose a missing visible label as the accessible
name; give ambiguous controls distinct names and declare the intended one;
render one exact visible confirmation after completion. For the impaired
fixture the separately observed unnamed button is advisory, never a fallback
target. The workflow report does not echo the target, file path, declared
strings, raw observed text, or engine diagnostics.

Configuration errors (target, file, declaration) and operational errors go to
stderr, not into a readiness verdict. Operational diagnostics distinguish
startup unavailability, scope, browser/transport, action/observation,
interruption, work deadline, and unconfirmed cleanup. If work and cleanup both
fail, the operational diagnostic includes both. Teardown never forwards
additional requests and still monitors observed scope changes. A pass or finding
is emitted only after the owner has confirmed teardown. Repeatability is from
fresh contexts; it does not make arbitrary application actions idempotent.
These results apply only to the declared task and tested environment; they
are not a readiness score, agent success prediction, or accessibility certification.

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
