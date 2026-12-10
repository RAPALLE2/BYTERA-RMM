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

async function handle(event) {
  await scramjet.loadConfig();
  if (scramjet.route(event)) return scramjet.fetch(event);
  return fetch(event.request);
}

// Ours: the proxied pages (/browserhost/go/…) and Scramjet's rewriter, which the
// pages load as a script (the worker wraps the .wasm into JavaScript).
const OURS = [self.location.origin + "/browserhost/go/", self.location.origin + "/js/vendor/scramjet/dist/scramjet.wasm.wasm"];

self.addEventListener("fetch", (event) => {
  const u = event.request.url;
  if (!OURS.some((p) => u.startsWith(p))) return;          // not ours: browser default
  event.respondWith(handle(event));
});
