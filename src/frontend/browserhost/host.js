// host.js - BYTERA web browser, host page of ONE tab
// ----------------------------------------------------------------------------
// Runs inside an <iframe> of the dashboard's browser window (modules/browser/
// frontend/sjbrowser.js). It hosts the actual page in a Scramjet frame:
//
//   dashboard (tabs, address bar, bookmarks …)
//     └─ iframe  /browserhost/index.html#t=<ticket>&w=<wisp url>&p=<parent origin>
//          └─ Scramjet frame  /browserhost/go/<encoded url>   (service worker sw.js)
//                └─ epoxy transport ── Wisp ──> backend ──> TCP direct / through an agent
//
// Rendering, input, cookies (IndexedDB of this origin) and TLS all stay in the
// user's browser; the backend only passes TCP bytes through.
//
// Messages (postMessage, always with sjb: 1)
//   parent -> host  {cmd: "go", url} | back | forward | reload | stop | find {text, back}
//                   | find-clear | zoom {level} | clear-data | focus
//   host -> parent  {type: "ready"} | state {url, title, icon, loading} | open {url}
//                   | key {key, ctrl, meta, alt, shift} | find {found} | error {text}
(function () {
  "use strict";

  var params = new URLSearchParams(location.hash.slice(1));
  var TICKET_WISP = params.get("w") || "";
  var PARENT = params.get("p") || "";
  var START = params.get("u") || "";
  var NET = params.get("n") || "direct";
  // keep the ticket out of the address (pages could read the parent location)
  try { history.replaceState(null, "", location.pathname); } catch (e) { /* ignore */ }

  var msgEl = document.getElementById("msg");
  var frame = null;          // ScramjetFrame
  var sj = null;             // ScramjetController
  var lastState = {};
  var titleObs = null;

  function post(m) {
    m.sjb = 1;
    try { parent.postMessage(m, PARENT || "*"); } catch (e) { /* ignore */ }
  }
  function showMsg(html) { msgEl.innerHTML = html; msgEl.hidden = false; }
  function fail(text) {
    showMsg("<b>The browser could not start</b><div>" + String(text).replace(/[<&]/g, function (c) { return c === "<" ? "&lt;" : "&amp;"; }) + "</div>");
    post({ type: "error", text: String(text) });
  }

  function wispUrl() {
    var w = TICKET_WISP;
    if (w.indexOf("/") === 0) w = location.origin.replace(/^http/, "ws") + w;   // same-origin mode
    return w;
  }

  // ------------------------------------------------------------------ start
  async function start() {
    if (!window.isSecureContext || !("serviceWorker" in navigator)) {
      fail("The browser needs HTTPS (or localhost): service workers are not available on this address.");
      return;
    }
    if (typeof $scramjetLoadController !== "function" || typeof BareMux === "undefined") {
      fail("Browser libraries are missing (js/vendor/scramjet, js/vendor/bare-mux).");
      return;
    }
    if (!TICKET_WISP) { fail("No access ticket – please reopen the tab."); return; }
    try {
      var C = $scramjetLoadController();
      sj = new C.ScramjetController({
        prefix: "/browserhost/go/",
        files: {
          wasm: "/js/vendor/scramjet/dist/scramjet.wasm.wasm",
          all: "/js/vendor/scramjet/dist/scramjet.all.js",
          sync: "/js/vendor/scramjet/dist/scramjet.sync.js",
        },
      });
      await sj.init();
      await navigator.serviceWorker.register("/browserhost/sw.js", { scope: "/browserhost/" });
      await navigator.serviceWorker.ready;
      await ensureTransport();
    } catch (e) {
      fail((e && e.message) || e);
      return;
    }
    frame = sj.createFrame();
    frame.frame.id = "sj";
    frame.frame.setAttribute("allow", "clipboard-read; clipboard-write; fullscreen; camera; microphone; geolocation; autoplay");
    frame.frame.setAttribute("allowfullscreen", "");
    document.body.appendChild(frame.frame);
    frame.addEventListener("urlchange", function (e) { sendState({ url: e.url || safeUrl(), loading: true }); });
    frame.frame.addEventListener("load", onFrameLoad);
    msgEl.hidden = true;
    post({ type: "ready" });
    if (START) go(START);
  }

  // One transport per origin (bare-mux shared worker). Only replace it when the
  // network/ticket changed or is about to expire - replacing interrupts running
  // requests of the other tabs on this origin.
  async function ensureTransport() {
    var conn = new BareMux.BareMuxConnection("/js/vendor/bare-mux/dist/worker.js");
    var url = wispUrl();
    var key = "bytera-sj-transport";
    var cur = null;
    try { cur = JSON.parse(localStorage.getItem(key) || "null"); } catch (e) { cur = null; }
    var have = "";
    try { have = await conn.getTransport(); } catch (e) { have = ""; }
    var fresh = cur && cur.net === NET && cur.exp > Date.now() + 3600 * 1000;
    if (have && fresh) return;
    await conn.setTransport("/js/vendor/epoxy-transport/dist/index.mjs", [{ wisp: url }]);
    try { localStorage.setItem(key, JSON.stringify({ net: NET, exp: Date.now() + 11 * 3600 * 1000 })); } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ navigation
  function go(url) {
    if (!frame) return;
    sendState({ url: url, loading: true });
    try { frame.go(url); } catch (e) { post({ type: "error", text: String(e && e.message || e) }); }
  }

  function safeUrl() {
    try { return String(frame.url && frame.url.href || frame.url || ""); } catch (e) { return ""; }
  }

  function sendState(st) {
    var changed = false;
    for (var k in st) if (st[k] !== undefined && lastState[k] !== st[k]) { lastState[k] = st[k]; changed = true; }
    if (changed) post({ type: "state", url: lastState.url, title: lastState.title, icon: lastState.icon, loading: lastState.loading });
  }

  function cw() { try { return frame.frame.contentWindow; } catch (e) { return null; } }
  function cdoc() { try { return frame.frame.contentDocument; } catch (e) { return null; } }

  function onFrameLoad() {
    var doc = cdoc();
    var url = safeUrl();
    sendState({ url: url, title: (doc && doc.title) || "", loading: false });
    if (!doc) return;
    // title changes (single page apps)
    try {
      if (titleObs) titleObs.disconnect();
      var head = doc.head || doc.documentElement;
      titleObs = new MutationObserver(function () { sendState({ title: doc.title || "" }); });
      titleObs.observe(head, { subtree: true, childList: true, characterData: true });
    } catch (e) { /* ignore */ }
    hookDocument(doc);
    favicon(doc, url);
  }

  // links that want a new tab, keyboard shortcuts, loading indicator
  function hookDocument(doc) {
    var win = cw();
    if (!win || win.__bxHooked) return;
    win.__bxHooked = true;
    doc.addEventListener("click", function (e) {
      if (e.defaultPrevented || e.button !== 0) return;
      var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!a) return;
      var tgt = (a.getAttribute("target") || "").toLowerCase();
      var newTab = tgt === "_blank" || tgt === "_new" || e.ctrlKey || e.metaKey;
      if (!newTab) return;
      var href = a.getAttribute("href") || "";
      var abs = "";
      try { abs = new URL(href, safeUrl()).href; } catch (x) { return; }
      if (!/^https?:/i.test(abs)) return;
      e.preventDefault();
      e.stopPropagation();
      post({ type: "open", url: abs });
    }, true);
    doc.addEventListener("keydown", function (e) {
      var k = (e.key || "").toLowerCase();
      var mod = e.ctrlKey || e.metaKey;
      var ours = (mod && ["t", "w", "l", "r", "f", "d", "+", "-", "=", "0"].indexOf(k) >= 0) || k === "f5"
        || (e.altKey && (k === "arrowleft" || k === "arrowright"));
      if (!ours) return;
      e.preventDefault();
      post({ type: "key", key: e.key, ctrl: e.ctrlKey, meta: e.metaKey, alt: e.altKey, shift: e.shiftKey });
    }, true);
    try {
      win.addEventListener("beforeunload", function () { sendState({ loading: true }); });
    } catch (e) { /* ignore */ }
  }

  async function favicon(doc, pageUrl) {
    try {
      var link = doc.querySelector('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]');
      var href = link ? link.getAttribute("href") : "/favicon.ico";
      var abs = new URL(href || "/favicon.ico", pageUrl).href;
      if (!/^https?:/i.test(abs)) { sendState({ icon: "" }); return; }
      var res = await cw().fetch(abs);           // goes through Scramjet (same transport)
      if (!res.ok) { sendState({ icon: "" }); return; }
      var blob = await res.blob();
      if (!blob.size || blob.size > 150 * 1024 || !/^image\//.test(blob.type || "image/x-icon")) { sendState({ icon: "" }); return; }
      var data = await new Promise(function (ok, bad) {
        var r = new FileReader();
        r.onload = function () { ok(String(r.result)); };
        r.onerror = bad;
        r.readAsDataURL(blob);
      });
      if (safeUrl() === pageUrl) sendState({ icon: data });
    } catch (e) {
      sendState({ icon: "" });
    }
  }

  // ------------------------------------------------------------------ commands from the dashboard
  window.addEventListener("message", function (e) {
    if (e.source !== parent) return;
    if (PARENT && e.origin !== PARENT) return;
    var d = e.data;
    if (!d || d.sjb !== 1 || !frame) return;
    var w = cw();
    switch (d.cmd) {
      case "go": go(d.url); break;
      case "back": try { frame.back(); } catch (x) { /* ignore */ } break;
      case "forward": try { frame.forward(); } catch (x) { /* ignore */ } break;
      case "reload": sendState({ loading: true }); try { frame.reload(); } catch (x) { /* ignore */ } break;
      case "stop": try { w && w.stop(); } catch (x) { /* ignore */ } sendState({ loading: false }); break;
      case "find": {
        var found = false;
        try { found = !!(w && w.find(String(d.text || ""), false, !!d.back, true, false, false, false)); } catch (x) { found = false; }
        post({ type: "find", found: found });
        break;
      }
      case "find-clear": try { w && w.getSelection().removeAllRanges(); } catch (x) { /* ignore */ } break;
      case "zoom": frame.frame.style.zoom = String(Math.min(3, Math.max(0.3, Number(d.level) || 1))); break;
      case "focus": try { frame.frame.focus(); } catch (x) { /* ignore */ } break;
      case "clear-data": clearData(); break;
    }
  });

  // cookies + site storage of this browser origin (one network in isolated mode)
  async function clearData() {
    try {
      if (indexedDB.databases) {
        var dbs = await indexedDB.databases();
        await Promise.all(dbs.map(function (x) { return new Promise(function (ok) {
          var r = indexedDB.deleteDatabase(x.name); r.onsuccess = r.onerror = r.onblocked = function () { ok(); }; }); }));
      }
      var keep = localStorage.getItem("bytera-sj-transport");
      localStorage.clear();
      if (keep) localStorage.setItem("bytera-sj-transport", keep);
      if (window.caches) { var ks = await caches.keys(); await Promise.all(ks.map(function (k) { return caches.delete(k); })); }
    } catch (e) { /* ignore */ }
    post({ type: "cleared" });
    location.reload();
  }

  start();
})();
