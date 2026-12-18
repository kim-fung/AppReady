# Release handoff: a before-and-after AppReady pilot

**Synthetic, local only.** Both pages let you queue the same sample release in
the browser. Nothing is deployed, persisted, or sent from the form.

## Replay from the repository root on Windows

Use the already provisioned [Windows quickstart runtime](../../README.md#windows-quickstart):
Node 24.12 through 24.x, in-box Windows PowerShell, Playwright and
Playwright Core `1.65.2`, and the approved Chromium headless shell
`159.0.8154.6` (revision `1255`, Windows x64).

Use one checkout that contains both `examples/pilot/` and its own provisioned
`node_modules`. Run the quickstart from that checkout if you provisioned a
different copy or an earlier revision. Selecting an approved browser cache
does not install the project packages or supply the pilot files.

In the PowerShell session that will run both CLI commands and the focused test,
follow the [executable approval checks](../../README.md#3-verify-the-actual-executable-then-run-metadata-preflight).
Hash the **actual** shell executable and match it to the setup owner's
independently approved SHA-256 before granting approval. Keep the two process
cache variables pointed at that same verified cache. Run:

```powershell
powershell.exe -NoProfile -NonInteractive -File ./examples/ci/workflow-fixtures.ps1 --preflight-only
if ($LASTEXITCODE -ne 0) { throw 'Metadata preflight refused this setup.' }
```

Require `Approved local runtime metadata match`. This checks metadata only; it
does not launch a browser or prove the pilot. Stop if the digest, cache, or
preflight does not match.

In a second terminal at the repository root, start the standalone server:

```powershell
node examples/pilot/server.ts
```

It prints `/before` and `/after` URLs in that order, both on
`http://127.0.0.1` with the same assigned port. Leave the server running.
In the verified PowerShell session, enter those actual URLs:

```powershell
$beforeUrl = Read-Host 'Paste the printed /before URL'
$afterUrl = Read-Host 'Paste the printed /after URL'
if ($beforeUrl -cnotmatch '\Ahttp://127\.0\.0\.1:[1-9][0-9]{0,4}/before\z' -or
    $afterUrl -cne ($beforeUrl -creplace '/before\z', '/after')) {
    throw 'Use the two URLs printed by the local pilot.'
}

node src/cli.ts workflow --json "$beforeUrl" examples/pilot/workflow.json
$beforeExit = $LASTEXITCODE
if ($beforeExit -ne 1) { throw "Expected readiness exit 1, got $beforeExit." }

node src/cli.ts workflow --json "$afterUrl" examples/pilot/workflow.json
$afterExit = $LASTEXITCODE
if ($afterExit -ne 0) { throw "Expected pass exit 0, got $afterExit." }
```

Only the URL changes; both commands use the same declaration.

| Page | Expected schema-version-1 result |
|---|---|
| Before | Exit `1`, `readiness`: step `3`, `assertText`, `exact-visible-text`, `unavailable-confirmation`, observed `multiple`, remedy `show-confirmation`. |
| After | Exit `0`, `pass`: `exact-visible-text`. |

Exit `2` means a configuration or runner failure, **not** a readiness
finding. Stop and diagnose the setup rather than counting it as the before result.

For a separate native check, open each printed URL and reload to start at
`Waiting for a handoff note.` / `Ready to queue`. Enter
`Demo checklist complete; ready for review.` and activate **Queue for review**.
Both pages show `Release queued for review.` in the banner. Before, the row
repeats that exact confirmation, so the declaration finds two matches. After,
the row says `In review queue`, leaving one exact match. The fix is the row
copy, not the queue action. Reload to reset the page; press **Ctrl+C** in the
server terminal to stop the listener.

In the same verified PowerShell session, run the focused replay and independent
browser checks (they own their own listeners):

```powershell
node --test --test-reporter=spec examples/pilot/pilot.test.ts
```

The pilot was replayed from a clean Windows 11 build 26200 (ARM64) candidate
containing the same pilot sources beside its restored project packages, with
Node `24.22.3` and the approved x64 shell. The comparison shows how a duplicate exact
confirmation can make this declaration ambiguous even when the native action
works. It does not show real-app readiness, prove action causation from a CLI
pass, certify accessibility, measure live-agent performance, or verify deployment.
