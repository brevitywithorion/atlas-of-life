import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
/**
 * The shell a visit needs without a network: page, hashed assets, fonts,
 * sprites, glyph ranges and icons. Tiles are never precached; a saved archive
 * is served by range from its own cache.
 */
const inShell = (file: string) =>
  !file.endsWith(".txt") &&
  (file.startsWith("assets/") ||
    file.startsWith("fonts/") ||
    file.startsWith("sprites/") ||
    file.startsWith("glyphs/Noto Sans Regular/") ||
    // The home label and journey stop numbers use the Latin range of these faces.
    file === "glyphs/Noto Sans Italic/0-255.pbf" ||
    file === "glyphs/Noto Sans Medium/0-255.pbf" ||
    file.startsWith("icons/") ||
    file === "favicon.svg" ||
    file === "manifest.webmanifest");
/**
 * The worker for a built site. Its version covers the contents of everything
 * it precaches: a font or an icon keeps its name when it changes, and a browser
 * that sees the same worker keeps answering from its old cache.
 */
export function serviceWorkerFor(directory: string): string {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split("\\").join("/"))
    .filter(inShell)
    .sort();
  const version = createHash("sha256");
  for (const file of ["index.html", ...files]) {
    const contents = readFileSync(join(directory, file));
    version.update(`${file}\n${contents.length}\n`).update(contents);
  }
  return serviceWorkerSource(["./", ...files], version.digest("hex").slice(0, 12));
}
/**
 * Emits dist/sw.js: precache of the app shell, cache-first for hashed assets,
 * navigation fallback to the cached page, and 206 answers for a saved archive.
 * The worker source is a template string so the build stays dependency-free.
 */
export function serviceWorkerSource(precache: string[], version: string): string {
  return `/* Atlas of a Life service worker ${version} */
const VERSION = ${JSON.stringify(version)};
const SHELL = "atlas-shell-" + VERSION;
const ARCHIVE = "atlas-archive";
const PRECACHE = ${JSON.stringify(precache)};
const scopeUrl = new URL(self.registration.scope);
const shellUrl = (path) => new URL(path, scopeUrl).href;
// A new worker waits until no page runs the previous build: activating early
// would delete files an open page still loads, which the deploy removed too.
// The shell is read past the HTTP cache so a stale page never enters it.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL).then((cache) =>
      cache.addAll(PRECACHE.map((path) => new Request(shellUrl(path), { cache: "reload" }))),
    ),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key.startsWith("atlas-shell-") && key !== SHELL).map((key) => caches.delete(key))),
    ).then(() => self.clients.claim()),
  );
});
async function rangeFromArchive(request) {
  const cache = await caches.open(ARCHIVE);
  const full = await cache.match(request.url, { ignoreSearch: false, ignoreVary: true });
  if (!full) return undefined;
  const blob = await full.blob();
  const range = request.headers.get("range");
  if (!range) return new Response(blob, { headers: { "Content-Type": "application/vnd.pmtiles", "Accept-Ranges": "bytes" } });
  const match = /bytes=(\\d*)-(\\d*)/.exec(range);
  if (!match) return new Response(null, { status: 416 });
  const size = blob.size;
  let start = match[1] === "" ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  let end = match[1] === "" || match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start > end || start >= size) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Type": "application/vnd.pmtiles",
      "Content-Range": "bytes " + start + "-" + end + "/" + size,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
    },
  });
}
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== scopeUrl.origin) {
    // WebKit drops the Range header when a request the worker leaves alone is
    // redirected to another host, and the whole archive comes back. Answering
    // the request here keeps the header.
    if (url.pathname.endsWith(".pmtiles")) event.respondWith(fetch(request));
    return;
  }
  // Only a same-origin archive can be saved.
  if (url.pathname.endsWith(".pmtiles")) {
    event.respondWith(rangeFromArchive(request).then((response) => response ?? fetch(request)));
    return;
  }
  if (request.mode === "navigate") {
    // Revalidate the page: a host may cache HTML for minutes after a deploy.
    event.respondWith(
      fetch(request, { cache: "no-cache" }).catch(() =>
        caches.match(shellUrl("./")).then((cached) => cached ?? Response.error()),
      ),
    );
    return;
  }
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => cached ?? fetch(request)),
  );
});
`;
}
