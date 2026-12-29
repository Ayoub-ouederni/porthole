/**
 * Serves the page, which is already compiled in `web/dist`. Needs nothing but Node.
 *
 *     npm start
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const folder = fileURLToPath(new URL("../web/dist/", import.meta.url));
const port = Number(process.env.PORT ?? 4104);
const types = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".mp4": "video/mp4",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

/**
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 */
async function serve(request, response) {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  const path = join(folder, normalize(decodeURIComponent(pathname)));
  const file = path.endsWith("/") ? `${path}index.html` : path;
  const found = file.startsWith(folder) ? await stat(file).catch(() => null) : null;
  if (!found?.isFile()) {
    response.writeHead(404).end("Not found");
    return;
  }
  const headers = { "Content-Type": types[extname(file)] ?? "application/octet-stream", "Accept-Ranges": "bytes" };
  // Safari only plays videos from servers that can send a part of a file.
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), found.size - 1) : found.size - 1;
  if (start > end) {
    response.writeHead(416, { "Content-Range": `bytes */${found.size}` }).end();
    return;
  }
  response.writeHead(range ? 206 : 200, {
    ...headers,
    "Content-Length": end - start + 1,
    ...(range ? { "Content-Range": `bytes ${start}-${end}/${found.size}` } : {}),
  });
  await pipeline(createReadStream(file, { start, end }), response);
}

// A browser that stops loading, or asks for nonsense, is no reason to stop.
const server = createServer((request, response) => void serve(request, response).catch(() => response.destroy()));

server.on("error", (error) => {
  const busy = /** @type {NodeJS.ErrnoException} */ (error).code === "EADDRINUSE";
  console.error(busy ? `Port ${port} is taken. Try another one: PORT=${port + 1} npm start` : error.message);
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => console.log(`Porthole is open at http://localhost:${port}`));
