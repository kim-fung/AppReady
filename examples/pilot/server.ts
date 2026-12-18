import { createServer } from "node:http";

const loopback = "127.0.0.1";
const confirmation = "Release queued for review.";
const rowCopy = { "/before": confirmation, "/after": "In review queue" } as const;
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; form-action 'none'";

function render(completedRow: (typeof rowCopy)[keyof typeof rowCopy]): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Release handoff</title>
  <link rel="stylesheet" href="/pilot.css">
  <script defer src="/pilot.js"></script>
</head>
<body>
  <main>
    <p class="metadata">Synthetic pilot · Local only</p>
    <h1>Release handoff</h1>
    <p class="metadata">This sample release is not deployed. Changes stay on this page.</p>
    <p id="banner" role="status" aria-live="polite" aria-atomic="true">Waiting for a handoff note.</p>
    <section aria-labelledby="sample">
      <h2 id="sample">Sample release</h2>
      <dl>
        <div><dt>Release</dt><dd>Demo release R-105</dd></div>
        <div><dt>Status</dt><dd><span data-row-status="${completedRow}">Ready to queue</span></dd></div>
      </dl>
      <form novalidate autocomplete="off">
        <label for="note">Handoff note</label>
        <p id="note-help" class="metadata">Add a short synthetic note before queueing. Use up to 160 characters.</p>
        <input id="note" type="text" required maxlength="160" aria-describedby="note-help note-error">
        <p id="note-error" aria-live="polite" aria-atomic="true"></p>
        <button id="queue" type="submit">Queue for review</button>
      </form>
    </section>
  </main>
</body>
</html>`;
}

const stylesheet = `
* { box-sizing: border-box; }
:root {
  --background: #f1f5f9; --surface: #fff; --accent: #1e40af;
  --ink: #172033; --secondary: #475569; --divider: #cbd5e1;
}
body {
  margin: 0; background: var(--background); color: var(--ink);
  font: 400 1rem/1.5 system-ui, sans-serif;
}
main { inline-size: calc(100% - 32px); max-inline-size: 672px; margin-inline: auto; padding-block: 32px; }
p, h1, h2, dl, dd { margin: 0; }
h1 { margin-block: 4px; font: 600 1.75rem/1.2 system-ui, sans-serif; }
h2 { font: 600 1.25rem/1.2 system-ui, sans-serif; }
.metadata { color: var(--secondary); font-size: .875rem; }
#banner, section {
  background: var(--surface); border: 1px solid var(--divider); border-radius: 8px;
}
#banner { margin-block-start: 16px; padding: 16px; font-weight: 600; }
#banner[data-complete] { border-inline-start: 4px solid var(--accent); }
section { margin-block-start: 24px; padding: 24px; }
dl {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px;
  margin-block-start: 16px; padding-block-end: 16px; border-block-end: 1px solid var(--divider);
}
dt, label { font-size: .875rem; font-weight: 600; }
dd { margin-block-start: 8px; }
[data-row-status] {
  display: inline-block; max-inline-size: 100%; padding: 8px;
  border-radius: 8px; background: var(--background); font-weight: 600;
}
form { margin-block-start: 24px; }
label { display: block; margin-block-end: 4px; }
input, button {
  min-block-size: 48px; border-radius: 8px; padding: 8px; font: inherit;
}
input {
  display: block; inline-size: 100%; margin-block-start: 8px; color: var(--ink);
  background: var(--surface); border: 1px solid var(--secondary);
}
#note-error { margin-block-start: 4px; font-weight: 600; }
button {
  margin-block-start: 16px; padding-inline: 16px; font-weight: 600;
  border: 1px solid var(--accent); background: var(--accent); color: var(--surface);
}
button[aria-disabled=true] {
  background: var(--background); color: var(--secondary); border-color: var(--divider);
}
input:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
@media (width < 480px) {
  section { padding: 16px; }
  dl { grid-template-columns: minmax(0, 1fr); }
  button { inline-size: 100%; }
}
`;

const script = `
const form = document.querySelector("form");
const note = document.querySelector("#note");
const button = document.querySelector("#queue");
const banner = document.querySelector("#banner");
const row = document.querySelector("[data-row-status]");
const error = document.querySelector("#note-error");
let submitted = false;

function clearError() {
  if (note.hasAttribute("aria-invalid")) {
    note.removeAttribute("aria-invalid");
    error.textContent = "";
  }
}

form.reset();
note.addEventListener("input", () => {
  if (note.value.trim()) clearError();
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (submitted) return;
  if (!note.value.trim()) {
    note.setAttribute("aria-invalid", "true");
    error.textContent = "Enter a handoff note before queueing this release.";
    note.focus();
    return;
  }
  clearError();
  submitted = true;
  banner.textContent = "${confirmation}";
  banner.setAttribute("data-complete", "");
  row.textContent = row.dataset.rowStatus;
  note.readOnly = true;
  button.setAttribute("aria-disabled", "true");
});
`;

export async function startPilotServer(): Promise<{ origin: string; close(): Promise<void> }> {
  let host: string;
  const server = createServer((request, response) => {
    const { headers, method, url } = request;
    if (request.headersDistinct.host?.length !== 1 || headers.host !== host ||
      headers["transfer-encoding"] !== undefined ||
      (headers["content-length"] !== undefined && headers["content-length"] !== "0")) {
      response.writeHead(400).end();
    } else if (method !== "GET") {
      response.writeHead(405, { Allow: "GET" }).end();
    } else if (url === "/before" || url === "/after") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": csp,
      }).end(render(rowCopy[url]));
    } else if (url === "/pilot.css") {
      response.writeHead(200, { "Content-Type": "text/css; charset=utf-8" }).end(stylesheet);
    } else if (url === "/pilot.js") {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(script);
    } else {
      response.writeHead(404).end();
    }
  });
  server.on("checkContinue", (_request, response) => response.writeHead(417).end());
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopback, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string" || address.family !== "IPv4" || address.address !== loopback || !address.port) {
    await close();
    throw new Error("Pilot did not bind to IPv4 loopback");
  }
  host = `${loopback}:${address.port}`;
  return { origin: `http://${host}`, close };
}

if (import.meta.main) {
  try {
    const pilot = await startPilotServer();
    const stop = () => {
      void pilot.close().catch(() => {
        process.stderr.write("pilot: shutdown failed\n");
        process.exitCode = 1;
      });
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    console.log(`${pilot.origin}/before`);
    console.log(`${pilot.origin}/after`);
  } catch {
    process.stderr.write("pilot: could not start loopback server\n");
    process.exitCode = 1;
  }
}
