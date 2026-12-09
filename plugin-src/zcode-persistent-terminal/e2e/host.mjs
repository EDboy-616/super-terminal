import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const e2eRoot = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(e2eRoot, "../../..");
const panelPath = resolve(repoRoot, "plugins/zcode-persistent-terminal/ui/panel.html");
const port = Number(process.env.E2E_PORT || 4173);
const hostname = "127.0.0.1";

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || `${hostname}:${port}`}`);

  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end("Method not allowed");
    return;
  }

  try {
    if (url.pathname === "/health") {
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("ok");
      return;
    }

    let filePath;
    if (url.pathname === "/" || url.pathname === "/host.html") {
      filePath = resolve(e2eRoot, "host.html");
    } else if (url.pathname === "/host.js") {
      filePath = resolve(e2eRoot, "host.js");
    } else if (url.pathname === "/panel.html") {
      filePath = panelPath;
    } else if (url.pathname === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    } else {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }

    const body = await readFile(filePath);
    response.writeHead(200, {
      "Content-Type": contentTypes[extname(filePath)] || "application/octet-stream",
      "Content-Length": body.byteLength,
      "Cache-Control": "no-store",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    response.end(`Failed to serve ${url.pathname}: ${message}`);
  }
});

server.listen(port, hostname, () => {
  console.log(`Persistent terminal E2E host listening on http://${hostname}:${port}`);
  console.log(`Serving real panel from ${panelPath}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
