# AppReady
Evidence-backed compatibility testing for AI agents using applications.

## Local use

Start with the [Windows quickstart](#windows-quickstart) for pinned setup,
read-only inspection, comparison, and the guarded fixture proof.

## Windows quickstart

### 1. Start clean

Work from the root of a fresh trusted checkout on a qualified local fixed
drive. This requires a clean checkout, not a fresh Windows installation. Use
the in-box Windows PowerShell under its existing execution policy, normal
temporary-directory permissions for the native helper, a trusted stable Node
`>=24.12.0 <25` (with `npm.cmd` supporting `ci`), and a host that can run the
pinned Windows x64 Chromium headless shell with its sandbox enabled. The x64
shell has been exercised on an ARM64 Windows host; this does not establish
support for every Windows host.

Start without `node_modules`, project `.npmrc`, AppReady configuration, or
inherited browser-cache selection or approval. Use an owner-provided clean
process environment. The guards refuse inherited `NODE_*` startup settings
and settings such as `OPENSSL_CONF`, `OPENSSL_CONF_INCLUDE`, `SSL_CERT_FILE`,
`SSL_CERT_DIR`, `UV_THREADPOOL_SIZE`, `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE`,
`DEBUG`, `DEBUG_FILE`, `PWDEBUG`, `PWDEBUGIMPL`, and `SELENIUM_REMOTE_URL`.
Do not inherit npm/feed/proxy/trust overrides or Playwright platform, download,
skip, remote, or cache settings, including the `npm_config_` and
`npm_package_config_` aliases for Playwright settings. `-NoProfile` does not
clear inherited variables. Stop if the environment is not approved; do not
change machine settings or relax a guard.

Have the setup owner supply two different new, empty cache directories and the
two existing trusted npm configuration files. All four must be canonical
absolute paths on a local fixed drive outside the checkout, with no links or
reparse points in the path. Do not copy config files into the repo or print
their contents, credentials, or credentialed URLs. **Before making a network
request**, have the owner confirm that this configuration resolves the locked
packages from the approved feed and that the pinned Playwright CLI will use its
official browser download route without overrides. Run each block in order in
the same PowerShell session; stop on the first error.

```powershell
$ErrorActionPreference = 'Stop'
$npmCache = Read-Host 'New empty npm cache path from setup owner'
$browserCache = Read-Host 'New empty browser cache path from setup owner'
$approvedUserConfig = Read-Host 'Existing approved npm user config path'
$approvedGlobalConfig = Read-Host 'Existing approved npm global config path'

function Assert-LocalPath([string]$path, [bool]$directory) {
    if ($path -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFullPath($path) -ne $path) {
        throw 'A canonical absolute Windows path is required.'
    }
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($path)).DriveType -ne 'Fixed') {
        throw 'A local fixed drive is required.'
    }
    $item = Get-Item -LiteralPath $path -Force
    if ($item.PSIsContainer -ne $directory -or $item.FullName -ne $path) {
        throw 'Unexpected path or item type.'
    }
    while ($null -ne $item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'Redirected paths are not supported.'
        }
        if ($item.PSIsContainer) { $item = $item.Parent } else { $item = $item.Directory }
    }
}

$checkout = (Get-Item -LiteralPath .).FullName
Assert-LocalPath $checkout $true
if ((Test-Path -LiteralPath .npmrc) -or (Test-Path -LiteralPath node_modules)) {
    throw 'Start without project npm configuration or installed modules.'
}
foreach ($directory in @($npmCache, $browserCache)) {
    Assert-LocalPath $directory $true
    if (@(Get-ChildItem -LiteralPath $directory -Force).Count) { throw 'Cache must be empty.' }
}
Assert-LocalPath $approvedUserConfig $false
Assert-LocalPath $approvedGlobalConfig $false
foreach ($path in @($npmCache, $browserCache, $approvedUserConfig, $approvedGlobalConfig)) {
    if ($path -eq $checkout -or $path.StartsWith("$checkout\", [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Keep provisioning paths outside the checkout.'
    }
}
if ($npmCache -eq $browserCache) { throw 'Use separate npm and browser caches.' }
```

### 2. Restore the reviewed packages and select the official shell

`npm ci` uses the lock's integrity pins without running package scripts.
Check the reviewed, LF-normalized lock digest before and after restoring, and
make sure the file bytes did not change.

```powershell
function Assert-ReviewedLock {
    $lock = Join-Path $checkout 'package-lock.json'
    Assert-LocalPath $lock $false
    $text = (Get-Content -LiteralPath $lock -Raw -Encoding UTF8).Replace("`r`n", "`n")
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-', '') }
    finally { $sha.Dispose() }
    if ($digest -ne 'e636fc2fbfa08179cfed4d5601be4a15fedb9780cc3208f083d024828401c91c') {
        throw 'The reviewed lockfile is required.'
    }
}
Assert-ReviewedLock
$lockBytes = (Get-FileHash -LiteralPath package-lock.json -Algorithm SHA256).Hash
npm.cmd ci --ignore-scripts --no-audit --no-fund --cache "$npmCache" --userconfig "$approvedUserConfig" --globalconfig "$approvedGlobalConfig"
if ($LASTEXITCODE -ne 0) { throw 'Locked npm restore failed; stop setup.' }
Assert-ReviewedLock
if ((Get-FileHash -LiteralPath package-lock.json -Algorithm SHA256).Hash -ne $lockBytes) {
    throw 'Lockfile bytes changed.'
}

foreach ($name in @('playwright', 'playwright-core')) {
    $manifest = Join-Path $checkout "node_modules\$name\package.json"
    Assert-LocalPath $manifest $false
    $package = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
    if ($package.name -cne $name -or $package.version -cne '1.65.2') {
        throw 'Unexpected Playwright package.'
    }
}
$registry = Join-Path $checkout 'node_modules\playwright-core\browsers.json'
Assert-LocalPath $registry $false
$metadata = Get-Content -LiteralPath $registry -Raw | ConvertFrom-Json
$shell = @($metadata.browsers | Where-Object { $_.name -ceq 'chromium-headless-shell' })
if ($shell.Count -ne 1 -or $shell[0].revision -cne '1255' -or
    $shell[0].browserVersion -cne '159.0.8154.6' -or $shell[0].revisionOverrides.win64) {
    throw 'Unexpected Chromium headless shell pin or Windows x64 revision override.'
}
Assert-LocalPath (Join-Path $checkout 'node_modules\playwright\cli.js') $false
$env:PLAYWRIGHT_BROWSERS_PATH = $browserCache
node .\node_modules\playwright\cli.js install chromium --only-shell
if ($LASTEXITCODE -ne 0) { throw 'Official Chromium install failed; stop setup.' }
```

Stop on missing, malformed, redirected, or mismatched inputs. Do not fall back
to a global package, another feed or CDN, a different browser or channel, or
an existing cache. Download and cache selection are not approval.

### 3. Verify the actual executable, then run metadata preflight

The setup owner must supply the independently approved SHA-256 for the exact
Windows x64 file. Do not use the digest of the downloaded file itself as the
expected value. The owner must confirm the match before you grant process-only
approval to the same selected cache.

```powershell
$approvedSha256 = Read-Host 'Independently approved SHA-256 for the Windows x64 executable'
if ($approvedSha256 -notmatch '\A[0-9A-Fa-f]{64}\z') { throw 'Approved browser digest required.' }
$exe = Join-Path $browserCache 'chromium_headless_shell-1255\chrome-headless-shell-win64\chrome-headless-shell.exe'
Assert-LocalPath $exe $false
$actualSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256 -ErrorAction Stop).Hash
if ($actualSha256 -ne $approvedSha256) { throw 'Selected executable digest does not match approval.' }
$env:APPREADY_APPROVED_BROWSER_CACHE = $env:PLAYWRIGHT_BROWSERS_PATH

powershell.exe -NoProfile -NonInteractive -File ./examples/ci/workflow-fixtures.ps1 --preflight-only
if ($LASTEXITCODE -ne 0) { throw 'Metadata preflight refused this setup.' }
```

Require `Approved local runtime metadata match`. If it is absent, stop even
at exit `0`. Preflight does not launch a browser or prove browser readiness.
Keep the approved cache unchanged; if it is replaced, provision and approve it
again. Keep this verified PowerShell session open for every browser-running
command below. The cache variables are process-scoped; a separately opened
terminal does not inherit them.

### 4. Inspect, compare, and prove the bundled workflow

Open a second terminal at the same checkout root and use it only for the
fixture server. It needs the trusted Node runtime but no browser cache
variables because it does not launch Chromium:

```powershell
node fixtures/server.ts
if ($LASTEXITCODE -ne 0) { throw 'Fixture server failed.' }
```

While it runs, require the printed `/clear` and `/impaired` URLs on the same
`http://127.0.0.1:<port>` origin. Stop if the server exits before readiness,
the URLs are missing, or the origin is wrong. Back in the verified PowerShell
session, use the actual printed clear URL:

```powershell
$clearUrl = Read-Host 'Paste the printed clear loopback URL'
if ($clearUrl -notmatch '\Ahttp://127\.0\.0\.1:[1-9][0-9]{0,4}/clear\z' -or ([Uri]$clearUrl).Port -gt 65535) {
    throw 'Use the actual printed clear loopback URL.'
}
node src/cli.ts inspect "$clearUrl"
if ($LASTEXITCODE -ne 0) { throw 'Read-only inspection failed.' }
```

Require `Observed main-document semantics`, `textbox name="Item name"`, and
`button name="Create"`. Press Ctrl+C in the fixture terminal and confirm the
server exits, also on failure. Only after a successful inspection and teardown,
run the comparison, which owns its own loopback listener:

```powershell
node src/cli.ts compare
if ($LASTEXITCODE -ne 0) { throw 'Fixture comparison failed.' }
```

Require the leading `Difference: the Create button has no accessible name in impaired.`,
then `Clear: button name="Create"`, `Impaired: button no accessible name`, and
`Workflow not run.` If any expected evidence is missing, stop. Finally, run the
existing guarded proof without redirecting raw output:

```powershell
powershell.exe -NoProfile -NonInteractive -File ./examples/ci/workflow-fixtures.ps1
if ($LASTEXITCODE -ne 0) { throw 'Guarded fixture proof failed.' }
```

Require `AppReady fixture proof: clear pass (0); impaired readiness (1).` The
wrapper uses the same unchanged `fixtures/create-and-confirm.json` on both
fixtures. Clear must observe the exact visible `Synthetic workflow item`
confirmation. Impaired must report a missing exact button name at step 2
(`click`), with zero matches and one unnamed button as an advisory, not a
fallback. The wrapper checks both reports and teardown before printing success.

| Result | What it means |
|---|---|
| Restore or install fails, digest cannot be approved, or metadata preflight refuses | Setup stop. Ask the setup owner to check the prerequisites and approved inputs. |
| Metadata passes | Metadata only, not a sandboxed browser launch or a readiness result. |
| Inspect or compare fails or lacks the expected evidence | Operational failure, not a workflow finding. |
| Standalone schema-version-1 `pass` / exit `0`, or `readiness` / exit `1` | Clear must have exact confirmation; only the expected step-2 evidence counts as the impaired finding. |
| Standalone `config-error` / exit `2` or `runner-error` / exit `2` | Invalid inputs or an operational error, with no readiness evidence. An early OS or Node failure may have no managed report. |
| Wrapper exit `1` or missing success line | The proof failed. This is not the impaired child's exit `1`. |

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

In text mode, configuration errors (target, file, declaration) and operational
errors go to stderr, not into a readiness verdict. Operational diagnostics distinguish
startup unavailability, scope, browser/transport, action/observation,
interruption, work deadline, and unconfirmed cleanup. If work and cleanup both
fail, the operational diagnostic includes both. Teardown never forwards
additional requests and still monitors observed scope changes. A pass or finding
is emitted only after the owner has confirmed teardown. Repeatability is from
fresh contexts; it does not make arbitrary application actions idempotent.

## Workflow JSON and exit status

```shell
node src/cli.ts workflow <url> <file>
node src/cli.ts workflow --json <url> <file>
```

Replace `<url>` and `<file>` with the authorized URL and relative declaration
path (quote operands as needed). Only `--json` immediately after `workflow`
opts in. These statuses apply to `workflow`, not `inspect` or `compare`.

| Outcome | Exit | JSON output | Text output |
|---|---|---|---|
| `pass` | 0 | stdout only | stdout only |
| `readiness` | 1 | stdout only | stdout only |
| `config-error` | 2 | stdout only | stderr only |
| `runner-error` | 2 | stdout only | stderr only |

JSON mode emits exactly one compact record followed by LF and no CLI stderr for
an AppReady-managed invocation. This contract starts when AppReady runs; it
cannot cover failed OS/Node startup, forced exit, or a broken output pipe. The
top-level keys are `schemaVersion` (the number `1`) and `outcome`. The report's
`schemaVersion` is separate from the input declaration's `version`.

| `outcome.kind` | Other fields |
|---|---|
| `pass` | `evidence` contains only `criterion: "exact-visible-text"` for the completed confirmation. |
| `readiness` | `reason`, `remedy`, and `evidence` with one-based `step`, `action`, `criterion`, and `observed` (`zero` or `multiple`). `fill` and `click` also have `role` (`textbox` and `button`, respectively). Only a zero-match click can carry the independently observed advisory `oneUnnamedButton: true`. `assertText` has no `role` or advisory. |
| `config-error` | `reason`: `target` (invalid invocation or URL), `file` (declaration admission or read failed), or `schema` (invalid declaration). No evidence. |
| `runner-error` | `reason`: `interrupted`, `unavailable` (managed startup/runtime refusal), `scope`, `transport`, `action` (action or observation unavailable), `deadline`, `cleanup`, `credentials` (policy could not be preserved), or `response` (buffered response unavailable/unsupported). No evidence. Optional `cleanupUnconfirmed: true` means cleanup also failed after a primary fault. |

`missing-control` with `exact-accessible-name` means zero exact matches:
`name-button` or `name-textbox` asks you to expose the declared accessible name.
`missing-control` with `supported-native-textbox` and `use-native-textbox`
asks for a supported native textbox. `ambiguous-control` with
`disambiguate-control` means multiple exact matches: name the intended control
uniquely. `unavailable-confirmation` with `exact-visible-text` and
`show-confirmation` asks for one visible exact match. These are scoped findings,
not diagnoses of what happened outside the recorded step.

## Windows CI example

This recipe was verified on an approved same-host local Windows provision only.
It was not run in hosted CI, in Azure Pipelines, or on a separate runner.
For local provisioning and executable approval, see the [Windows quickstart](#windows-quickstart).

For an independent replay and a shareable evidence record, use the
[Windows verification runbook](examples/ci/README.md).

Use an approved Windows worker with a qualifying local checkout on a fixed drive,
the in-box Windows PowerShell, and normal temporary-directory permissions for
the native file helper. Have the setup owner provision Node `>=24.12.0 <25`,
the reviewed lockfile and approved offline `playwright` and `playwright-core`
`1.65.2` in project `node_modules` (ordinary or junction-backed), and pinned
Chromium headless shell `159.0.8154.6` (revision `1255`). Chromium must launch
with its sandbox enabled. Trusted provisioning sets
`APPREADY_APPROVED_BROWSER_CACHE` to the independently approved absolute local
cache root. If using a non-default cache, set job-scoped
`PLAYWRIGHT_BROWSERS_PATH` to select that same approved root; selection does
not confer approval. Unsupported inherited settings block the proof.

After checkout and provisioning, include the Azure Pipelines steps template
in the approved Windows job. Set an outer job timeout (for example
`timeoutInMinutes: 5`) on that job.

```yaml
steps:
  - template: examples/ci/workflow-fixtures.yml
```

The template runs the bundled pair first and the runner-error drill as a
separate second step. Each step immediately returns its wrapper's status with
`exit $LASTEXITCODE`.

Run these three commands in order from the checkout root in a Windows
PowerShell script, with the existing PowerShell policy. Preflight checks
metadata only: it does not bind a listener or start a workflow child.

```powershell
powershell.exe -NoProfile -NonInteractive -File ./examples/ci/workflow-fixtures.ps1 --preflight-only
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
powershell.exe -NoProfile -NonInteractive -File ./examples/ci/workflow-fixtures.ps1
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
powershell.exe -NoProfile -NonInteractive -File ./examples/ci/workflow-fixtures.ps1 --check-runner-error
exit $LASTEXITCODE
```

The PowerShell entry rejects unsupported startup settings before Node starts.
A direct Node invocation does not provide that guarantee. The proof uses
the same declaration and separate guarded subprocesses on bundled loopback:
clear must exit 0 with exact confirmation evidence, and impaired must exit 1
with the step-2 missing button name finding and its unnamed-button advisory.
After both exact reports and listener close are confirmed it prints
`AppReady fixture proof: clear pass (0); impaired readiness (1).` and exits 0.
The separate drill uses the same declaration and one owned loopback maintenance
redirect. It requires the initial request and completed redirect, no follow,
and the exact managed `runner-error` report (`scope`, child exit 2). A config
error also exits 2 but cannot satisfy this check. The drill produces no
readiness evidence. Only after matching the report, closing the listener and
confirming unchanged declaration bytes does the wrapper exit 0 and print
`AppReady runner-error drill: expected runner-error (2), scope; not a readiness finding.`
That wrapper exit 0 confirms the drill, not a workflow pass. The bundled
pair rejects the runner-error result.

Any unexpected process status, stream, report, or teardown failure fails
the proof. On refusal the wrapper exits 1 with `AppReady fixture proof failed.`
on stderr. The wrapper bounds its wait for direct children; it does not
guarantee cleanup of the browser process tree on forced exit. For a regression
gate on your own authorized workflow, require a valid pass, not just a
parseable report.

## Scope and evidence

AppReady evidence is limited to the declared task, observed semantics, and tested environment. It does not predict arbitrary agent behavior, assign a readiness score, or certify accessibility.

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
