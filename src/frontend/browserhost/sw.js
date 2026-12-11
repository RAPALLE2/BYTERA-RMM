// BYTERA web browser - service worker (scope /browserhost/)
// Every request of a proxied page (/browserhost/go/<encoded url>) is answered by
// Scramjet: it fetches the real resource through the transport (epoxy over Wisp,
// TLS end to end) and rewrites HTML/JS/CSS so the page stays inside the proxy.
// Everything else goes to the network unchanged.
importScripts("/js/vendor/scramjet/dist/scramjet.all.js");

const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// Scramjet bug: when a freshly started worker receives the "loadConfig" message
// of the page BEFORE it read its config from IndexedDB, it only stores the
// config on the object, not in its global state - every page then fails with
// "Cannot read properties of undefined (reading 'prefix')" until the browser
// stops the worker again. Chrome stops idle workers after ~30 s, so this hit
// at random. Fix: read the config from IndexedDB once per worker start.
let configFromDb = false;
async function ensureConfig() {
  if (configFromDb) return;
  scramjet.config = null;
  await scramjet.loadConfig();
  configFromDb = !!scramjet.config;
  if (!configFromDb) throw new Error("Browser not initialised yet (no Scramjet config) - press Restart browser");
}

async function handle(event) {
  try {
    await ensureConfig();
    if (scramjet.route(event)) return await scramjet.fetch(event);
    return await fetch(event.request);
  } catch (err) {
    // Without this the browser shows its own "page has problems" (white cloud)
    // page and the tab is stuck. Our page is recognised by host.js, which lets
    // the dashboard show the error with "Try again" / "Restart browser".
    if (event.request.mode !== "navigate" && event.request.destination !== "iframe" && event.request.destination !== "document") {
      return new Response("", { status: 502, statusText: "Browser transport error" });
    }
    return errorPage(event.request.url, err);
  }
}

function errorPage(proxied, err) {
  let target = "";
  try {
    const p = new URL(proxied).pathname;
    const i = p.indexOf("/browserhost/go/");
    if (i >= 0) target = decodeURIComponent(p.slice(i + "/browserhost/go/".length));
  } catch (e) { /* ignore */ }
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const text = String((err && (err.stack || err.message)) || err || "unknown error");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Error</title></head>
<body style="font:14px system-ui,sans-serif;color:#374151;background:#f7f8fa;padding:40px">
<div data-bytera-url="${esc(target)}"><b>The page could not be loaded</b></div>
<pre id="bytera-error" style="white-space:pre-wrap">${esc(text)}</pre></body></html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

// Ours: the proxied pages (/browserhost/go/…) and Scramjet's rewriter, which the
// pages load as a script (the worker wraps the .wasm into JavaScript).
const OURS = [self.location.origin + "/browserhost/go/", self.location.origin + "/js/vendor/scramjet/dist/scramjet.wasm.wasm"];

self.addEventListener("fetch", (event) => {
  const u = event.request.url;
  if (!OURS.some((p) => u.startsWith(p))) return;          // not ours: browser default
  event.respondWith(handle(event));
});
