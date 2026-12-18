# Windows verification runbook

Agree with the operator and setup owner on the authorized host and provision
and the full approved source commit SHA before running. From the checkout root,
require `git rev-parse HEAD` to match that SHA and
`git status --porcelain --untracked-files=all` to be empty. Check for unexpected
ignored files as well; only the approved provision should be present.
For an uncommitted docs candidate, agree on the exact Git tree ID against the
approved base and replay only a clean materialization of that tree.

Use the [Windows quickstart](../../README.md#windows-quickstart) for host and
process requirements, reviewed pins, and the setup owner's independent
SHA-256 approval of the actual selected browser executable. Verify the match
before granting process-scoped cache approval. A cache selection alone is not
approval. Keep all manual browser runs in that verified PowerShell session.

Label the replay by what was actually observed:

- **Same-host local:** a fresh checkout on the same host is still local proof.
- **Separate-host manual:** requires explicit approval of the separate Windows
  host or runner and its provision. Manual execution there is not hosted CI.
- **Observed CI job:** claim this only for an authorized, observed job at the
  stated source revision. Use the equivalent job-scoped approved provision,
  run guarded preflight before the YAML steps, set an outer job timeout, and
  propagate each wrapper status immediately. The template runs pair then drill;
  it does not run preflight.

The published v1.1 proof ran on same-host Windows against bundled loopback
fixtures, not on a separate runner or in a CI job. These fixture checks do not
verify an external app. An external pilot needs separate explicit authority for
the exact URL and declared task, using synthetic records. Do not query external
targets as part of this runbook.

## Stop/go checks

After source and runtime approval, use the exact commands in the
[Windows CI example](../../README.md#windows-ci-example), in this order.
For each stage, capture the wrapper status immediately and require `0`, exactly
the single stdout line below, and empty stderr.

| Stage | Exact wrapper stdout | What the wrapper verifies |
|---|---|---|
| Guarded preflight | `Approved local runtime metadata match` | Metadata match only; no browser launch or readiness evidence. |
| Bundled pair | `AppReady fixture proof: clear pass (0); impaired readiness (1).` | Clear child `pass` (`0`), exact confirmation; impaired child `readiness` (`1`), step-2 missing button name, zero matches and the unnamed-button advisory. |
| Separate drill | `AppReady runner-error drill: expected runner-error (2), scope; not a readiness finding.` | Child `runner-error` (`2`), reason `scope`; not `config-error` (also `2`), a readiness finding, or a workflow pass. |

Wrapper `1` is refusal or failure, not a workflow finding. Stop at any failed
gate, unexpected status or output, timeout, or unconfirmed cleanup. Mark later
stages **not run** and diagnose locally with the setup owner. Do not bypass
guards or assume the browser process tree was cleaned up after a forced exit.

## Shareable record

Record only:

- UTC date; full source SHA or exact uncommitted candidate tree ID; provenance
  from the labels above; optional approved public CI job ID if actually observed.
- Host OS and architecture; runtime versions and pins; approval and executable
  digest-match status, not the digest.
- For each stage: `pass` / `fail` / `not run`, wrapper status if observed,
  and only the expected child kind/status if verified. For failure, choose
  one fixed category: `source`, `approval`, `runtime`, `status`, `output`,
  `timeout`, or `cleanup`.

Do not share private paths, hostnames, raw logs, credentials, URLs, payloads, or
uploads of traces or workflow records.
