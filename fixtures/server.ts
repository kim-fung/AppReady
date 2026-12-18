import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

export interface FixtureServer {
  origin: string;
  close(): Promise<void>;
}

export type FixtureVariant = "clear" | "impaired";

const stylesheet = "body { font: 1rem system-ui; margin: 2rem; }";
const script = `function createItem(event) {
  event.preventDefault();
  const input = document.getElementById("item-name");
  if (!input.value.trim()) return;
  const item = document.createElement("li");
  item.textContent = input.value;
  document.getElementById("items").append(item);
  event.currentTarget.reset();
}
document.querySelector("form").addEventListener("submit", createItem);`;

export function renderFixture(variant: FixtureVariant): string {
  const labelAttribute = variant === "impaired" ? ' aria-hidden="true"' : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>AppReady fixture</title>
  <link rel="stylesheet" href="/assets/styles.css">
  <script defer src="/assets/create-item.js"></script>
</head>
<body>
  <main>
    <h1>Items</h1>
    <form>
      <label for="item-name">Item name</label>
      <input id="item-name" name="item">
      <button type="submit"><span${labelAttribute}>Create</span></button>
    </form>
    <ul id="items"></ul>
  </main>
</body>
</html>`;
}

function handleFixtureRequest(request: IncomingMessage, response: ServerResponse, host: string): void {
  if (request.headers.host !== host) {
    response.writeHead(400).end();
    return;
  }
  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET" }).end();
    return;
  }
  switch (request.url) {
    case "/clear":
    case "/impaired":
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; form-action 'none'",
      }).end(renderFixture(request.url === "/clear" ? "clear" : "impaired"));
      break;
    case "/assets/styles.css":
      response.writeHead(200, { "Content-Type": "text/css; charset=utf-8" }).end(stylesheet);
      break;
    case "/assets/create-item.js":
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(script);
      break;
    default:
      response.writeHead(404).end();
  }
}

export async function startFixtureServer(
  observeRequest?: (method: string | undefined, url: string | undefined, host: string | undefined) => void,
): Promise<FixtureServer> {
  const server = createServer((request, response) => {
    observeRequest?.(request.method, request.url, request.headers.host);
    const address = server.address();
    if (!address || typeof address === "string") {
      response.writeHead(503).end();
      return;
    }
    handleFixtureRequest(request, response, `127.0.0.1:${address.port}`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Fixture server did not bind to loopback");
  }
  let closing: Promise<void> | undefined;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close() {
      return closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

if (import.meta.main) {
  try {
    const fixtures = await startFixtureServer();
    console.log(`${fixtures.origin}/clear`);
    console.log(`${fixtures.origin}/impaired`);
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void fixtures.close().catch(() => {
        process.stderr.write("fixture: shutdown failed\n");
        process.exitCode = 1;
      });
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch {
    process.stderr.write("fixture: could not start loopback server\n");
    process.exitCode = 1;
  }
}
