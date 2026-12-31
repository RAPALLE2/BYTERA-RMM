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
//                   | find-clear | zoom {level} | clear-data | focus | restart
//   host -> parent  {type: "ready"} | state {url, title, icon, loading} | open {url}
//                   | key {key, ctrl, meta, alt, shift} | find {found} | error {text}
//                   | certerror {url, host, text}   (TLS certificate not trusted)
//                   | pageerror {url, text}        (page could not be loaded at all)
//                   | download {id, name, size, state: "start"|"progress"|"done"|"failed", got, blob, text}
//
// Hash parameters: w (Wisp url), p (parent origin), u (start url), n (network),
//   x (comma list of host:port with accepted certificate exceptions),
//   r=1 (recreate the transport, "Restart browser")
(function () {
  "use strict";

  var params = new URLSearchParams(location.hash.slice(1));
  var TICKET_WISP = params.get("w") || "";
  var PARENT = params.get("p") || "";
  var START = params.get("u") || "";
  var NET = params.get("n") || "direct";
  var EXC = (params.get("x") || "").split(",").map(function (h) { return h.trim().toLowerCase(); }).filter(Boolean).sort();
  var FORCE = params.get("r") === "1" || params.get("r") === "2";
  var HARD = params.get("r") === "2";        // full restart: service worker too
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
        // Downloads come to us (event "download") instead of the browser's own download
        // folder. Needs streams that can be handed over between worker and page.
        flags: { interceptDownloads: canStream() },
      });
      await repairDb(HARD);
      await sj.init();
      if (HARD) {
        try {
          var regs = await navigator.serviceWorker.getRegistrations();
          for (var i = 0; i < regs.length; i++) {
            if (regs[i].scope.indexOf(location.origin + "/browserhost/") === 0) await regs[i].unregister();
          }
        } catch (e) { /* ignore */ }
        try { localStorage.removeItem("bytera-sj-transport"); } catch (e) { /* ignore */ }
      }
      await navigator.serviceWorker.register("/browserhost/sw.js", { scope: "/browserhost/" });
      await navigator.serviceWorker.ready;
      await ensureTransport(FORCE);
    } catch (e) {
      fail((e && e.message) || e);
      return;
    }
    sj.addEventListener("download", function (e) { onDownload(e.download); });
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

  function canStream() {
    try { var c = new MessageChannel(), s = new ReadableStream(); c.port1.postMessage(s, [s]); c.port1.close(); return true; }
    catch (e) { return false; }                // Safari: downloads stay with the browser
  }

  // One download: collect the data and hand it to the dashboard as a file.
  var dlSeq = 0;
  async function onDownload(d) {
    var id = Date.now().toString(36) + "-" + (++dlSeq);
    var name = "";
    try { name = d.filename ? decodeURIComponent(d.filename) : ""; } catch (e) { name = d.filename || ""; }
    if (!name) { try { name = decodeURIComponent(new URL(d.url).pathname.split("/").pop() || ""); } catch (e) { name = ""; } }
    name = (name || "download").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 180);
    var size = Number(d.length) || 0;
    // The page itself does not change - stop its loading indicator.
    sendState({ loading: false });
    post({ type: "download", id: id, name: name, size: size, state: "start" });
    try {
      var reader = d.body.getReader(), parts = [], got = 0, last = 0;
      for (;;) {
        var r = await reader.read();
        if (r.done) break;
        parts.push(r.value); got += r.value.byteLength;
        if (Date.now() - last > 400) { last = Date.now(); post({ type: "download", id: id, name: name, size: size, got: got, state: "progress" }); }
      }
      if (size && got < size) throw new Error("connection lost");
      post({ type: "download", id: id, name: name, size: got, state: "done", blob: new Blob(parts, { type: d.type || "application/octet-stream" }) });
    } catch (e) {
      post({ type: "download", id: id, name: name, state: "failed", text: String((e && e.message) || e) });
    }
  }

  // Scramjet's IndexedDB "$scramjet" must contain its object stores. If the
  // service worker opened it first (e.g. right after "Clear site data"), it is
  // empty and Scramjet can never store its config -> delete it, init recreates it.
  // On a full restart the cached config is dropped as well.
  function repairDb(hard) {
    return new Promise(function (done) {
      var finish = function () { done(); };
      var del = function () {
        try { var d = indexedDB.deleteDatabase("$scramjet"); d.onsuccess = d.onerror = d.onblocked = finish; }
        catch (e) { finish(); }
      };
      try {
        var r = indexedDB.open("$scramjet");
        r.onupgradeneeded = function () { /* did not exist: let Scramjet create it */ r.transaction.abort(); };
        r.onerror = finish;
        r.onsuccess = function () {
          var db = r.result;
          var broken = !db.objectStoreNames.contains("config") || !db.objectStoreNames.contains("cookies");
          if (broken) { db.close(); del(); return; }
          if (!hard) { db.close(); finish(); return; }
          try {
            var tx = db.transaction("config", "readwrite");
            tx.objectStore("config").delete("config");
            tx.oncomplete = tx.onerror = tx.onabort = function () { db.close(); finish(); };
          } catch (e) { db.close(); finish(); }
        };
      } catch (e) { finish(); }
    });
  }

  // One transport per origin (bare-mux shared worker). Only replace it when the
  // network/ticket changed or is about to expire - replacing interrupts running
  // requests of the other tabs on this origin.
  // bump when transport.mjs changes: the shared worker caches imported modules
  var TRANSPORT_V = 3;
  async function ensureTransport(force) {
    var conn = new BareMux.BareMuxConnection("/js/vendor/bare-mux/dist/worker.js");
    var url = wispUrl();
    var key = "bytera-sj-transport";
    var cur = null;
    try { cur = JSON.parse(localStorage.getItem(key) || "null"); } catch (e) { cur = null; }
    var have = "";
    try { have = await conn.getTransport(); } catch (e) { have = ""; }
    var exc = EXC.join(",");
    var fresh = cur && cur.net === NET && (cur.x || "") === exc && cur.v === TRANSPORT_V && cur.exp > Date.now() + 3600 * 1000;
    if (have && fresh && !force) return;
    // our wrapper around epoxy: strict TLS, except for hosts the user accepted
    await conn.setTransport("/browserhost/transport.mjs?v=" + TRANSPORT_V, [{ wisp: url, cert_exceptions: EXC }]);
    try { localStorage.setItem(key, JSON.stringify({ net: NET, x: exc, v: TRANSPORT_V, exp: Date.now() + 11 * 3600 * 1000 })); } catch (e) { /* ignore */ }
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
    if (checkError(doc, url)) return;
    hookDocument(doc);
    favicon(doc, url);
    watchLogin(doc);
  }

  // ------------------------------------------------------------------ password autofill
  // The dashboard (password manager, when unlocked) fills login forms. This page
  // only REPORTS that a password field exists ("loginform") and fills on the
  // command "fill" - the host must still match, so a page that navigated away in
  // between never receives the credentials.
  var loginObs = null, loginSent = "";
  function visible(el) {
    try { var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.disabled && !el.readOnly; } catch (e) { return false; }
  }
  function pwFields(doc) {
    return Array.prototype.filter.call(doc.querySelectorAll('input[type="password"]'), visible);
  }
  function watchLogin(doc) {
    loginSent = "";
    if (loginObs) { try { loginObs.disconnect(); } catch (e) { /* ignore */ } loginObs = null; }
    var check = function () {
      var url = safeUrl();
      if (loginSent === url) return;
      if (pwFields(doc).length) { loginSent = url; post({ type: "loginform", url: url }); }
    };
    check();
    var t = null;
    try {
      loginObs = new MutationObserver(function () { clearTimeout(t); t = setTimeout(check, 400); });
      loginObs.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["type", "style", "class", "hidden"] });
      setTimeout(function () { if (loginObs) loginObs.disconnect(); }, 60000);   // SPAs: watch the first minute
    } catch (e) { /* ignore */ }
  }
  function setVal(el, v) {
    var proto = Object.getPrototypeOf(el);
    var desc = Object.getOwnPropertyDescriptor(proto, "value") || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    try { desc && desc.set ? desc.set.call(el, v) : (el.value = v); } catch (e) { el.value = v; }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function userFieldFor(pw, doc) {
    var scope = pw.form || doc;
    var cands = Array.prototype.filter.call(scope.querySelectorAll('input'), function (i) {
      var ty = (i.type || "text").toLowerCase();
      return (ty === "text" || ty === "email" || ty === "tel" || ty === "") && visible(i);
    });
    var pref = cands.filter(function (i) {
      var k = ((i.autocomplete || "") + " " + (i.name || "") + " " + (i.id || "")).toLowerCase();
      return /user|mail|login|account|benutzer|name/.test(k);
    });
    var before = function (list) {
      var hit = null;
      list.forEach(function (i) { if (i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING) hit = i; });
      return hit;
    };
    return before(pref) || before(cands) || pref[0] || null;
  }
  function fillLogin(d) {
    var doc = cdoc(); if (!doc) return post({ type: "filled", ok: false });
    var host = "";
    try { host = new URL(safeUrl()).host.toLowerCase(); } catch (e) { host = ""; }
    if (!d.host || host !== String(d.host).toLowerCase()) return post({ type: "filled", ok: false, reason: "host" });
    var pws = pwFields(doc);
    if (!pws.length) return post({ type: "filled", ok: false, reason: "nofield" });
    var pw = pws[0];
    var uf = userFieldFor(pw, doc);
    if (uf && d.username != null && d.username !== "") setVal(uf, String(d.username));
    setVal(pw, String(d.password || ""));
    // "new password + repeat" forms: fill only the first field
    post({ type: "filled", ok: true });
  }

  // Scramjet's error page ("Uh oh!") and our own page from sw.js: tell the
  // dashboard, which shows a proper warning (certificate) or error page.
  function checkError(doc, url) {
    var text = "", el = null;
    try {
      el = doc.getElementById("errorTrace") || doc.getElementById("bytera-error");
      if (!el || !doc.getElementById("fetchedURL") && el.id === "errorTrace") return false;
      text = String(el.value || el.textContent || "");
    } catch (e) { return false; }
    var target = url;
    try {
      var h = doc.querySelector("[data-bytera-url]");
      var f = doc.getElementById("fetchedURL");
      if (h) target = h.getAttribute("data-bytera-url") || url;
      else if (f && /^https?:/i.test(f.textContent || "")) target = f.textContent.trim();
    } catch (e) { /* ignore */ }
    var cert = /InvalidCertificate\(([A-Za-z]+)|invalid peer certificate: ([A-Za-z]+)/.exec(text);
    var host = "";
    try { var u = new URL(target); host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "") + ":" + (u.port || (u.protocol === "https:" ? "443" : "80")); } catch (e) { host = ""; }
    var first = text.split("\n").filter(function (l) { return l.trim(); }).slice(0, 3).join(" ").slice(0, 600);
    if (cert && host) post({ type: "certerror", url: target, host: host, text: cert[1] || cert[2] || "UnknownIssuer" });
    else post({ type: "pageerror", url: target, text: first });
    return true;
  }

  // "Restart browser": new transport (new Wisp connection), then reload the page
  async function restart() {
    try { localStorage.removeItem("bytera-sj-transport"); } catch (e) { /* ignore */ }
    try { await ensureTransport(true); } catch (e) { fail((e && e.message) || e); return; }
    sendState({ loading: true });
    try { frame.reload(); } catch (x) { /* ignore */ }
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
      case "fill": fillLogin(d); break;
      case "clear-data": clearData(); break;
      case "restart": restart(); break;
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
