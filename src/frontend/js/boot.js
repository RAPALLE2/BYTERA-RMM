/*
 * boot.js - SAFE LOADER for BYTERA RMM
 * =========================================
 * Only job: load everything else - and if something goes wrong, show an
 * understandable error message instead of paralysing the whole RMM.
 *
 * Why an own loader?
 *   The dashboard consists of many ES modules. If ONE file lacks an
 *   export (e.g. "does not provide an export named clientLinkPath") or has
 *   a syntax error, the browser does not start the WHOLE module tree:
 *   empty page, no login, no update, no hotfix.
 *
 * Therefore:
 *   * This file is a CLASSIC script (no module, no imports). It
 *     can never fail because of a broken module itself.
 *   * The actual UI is loaded via import() - each part on its
 *     own, with try/catch.
 *   * If the main part (app.js) fails, the EMERGENCY MODE appears: error in
 *     plain text, hints from the server (GET /api/frontend/health), "Clear cache
 *     & reload", login and - for admins - server update as well as
 *     installing a hotfix ZIP and restarting the backend. All without the normal
 *     UI.
 *   * The server adds missing exports as placeholders when delivering
 *     (app/frontend_guard.py). If the UI calls such a placeholder,
 *     this loader shows a hint bar (window.__rmmMissingExport)
 *     instead of something silently missing.
 *
 * Deliberately simple JavaScript without dependencies, so that it still
 * runs when nothing else works.
 */
(function () {
  "use strict";

  var BOOT = (window.__rmmBoot = { errors: [], ready: false, started: Date.now() });
  var TOKEN_KEY = "rmm_token";

  // Main UI (critical) + extra parts that may fail one by one
  var PARTS = [
    { url: "/js/app/icons.js", name: "Symbols", critical: false },
    { url: "/js/app/mobilefiles.js", name: "Phone downloads", critical: false },
    { url: "/js/app/app.js", name: "User interface", critical: true },
    { url: "/js/app/mobile.js", name: "Phone view", critical: false },
  ];

  // ------------------------------------------------------------ helpers
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function el(html) {
    var d = document.createElement("div");
    d.innerHTML = html.trim();
    return d.firstChild;
  }
  function token() { try { return localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; } }
  function api(path, opts) {
    opts = opts || {};
    var headers = opts.headers || {};
    var t = token();
    if (t) headers.Authorization = "Bearer " + t;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(opts.json);
    }
    return fetch(path, { method: opts.method || "GET", headers: headers, body: opts.body, cache: "no-store" })
      .then(function (res) {
        return res.text().then(function (txt) {
          var data = null;
          try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = txt; }
          if (!res.ok) {
            var msg = data && data.detail ? (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail)) : ("HTTP " + res.status);
            var err = new Error(msg); err.status = res.status; throw err;
          }
          return data;
        });
      });
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function describe(err) {
    if (!err) return "Unknown error";
    var m = String(err.message || err);
    var ex = /does not provide an export named ['"]?([\w$]+)['"]?/.exec(m) || /export named ['"]?([\w$]+)/.exec(m);
    var mod = /module ['"]([^'"]+)['"]/.exec(m);
    if (ex) {
      return "The file " + (mod ? "“" + mod[1] + "”" : "?") + " does not provide the function “" + ex[1] +
        "”, but another file needs it. Usually files of different versions are mixed " +
        "(update/hotfix only partly installed) or the browser/proxy delivers old files from the cache.";
    }
    if (err.name === "SyntaxError") return "A file contains a syntax error: " + m;
    if (/Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(m)) {
      return "A file of the user interface could not be loaded (network, proxy throttling or missing file): " + m;
    }
    return m;
  }

  // ------------------------------------------------------------ hint bar (UI is running)
  var seenMissing = {};
  function banner(html, key) {
    if (key && document.getElementById("rmm-boot-banner-" + key)) return;
    var b = el('<div class="rmm-boot-banner"' + (key ? ' id="rmm-boot-banner-' + esc(key) + '"' : "") + ">" + html +
      ' <button data-a="reload">Clear cache &amp; reload</button><button data-a="x" title="Hide">×</button></div>');
    b.addEventListener("click", function (e) {
      var a = e.target && e.target.getAttribute && e.target.getAttribute("data-a");
      if (a === "x") b.remove();
      if (a === "reload") hardReload();
    });
    var host = document.getElementById("rmm-boot-banners");
    if (!host) { host = el('<div id="rmm-boot-banners"></div>'); document.body.appendChild(host); }
    host.appendChild(b);
  }

  // Called by the placeholders that the server inserts for missing exports
  window.__rmmMissingExport = function (file, name) {
    var k = file + "#" + name;
    if (seenMissing[k]) return;
    seenMissing[k] = true;
    try { console.warn("[BYTERA] missing function '" + name + "' from " + file + " called (placeholder)."); } catch (e) {}
    banner("⚠ A part of the user interface does not match the server version: function <b>" + esc(name) + "</b> is missing in <code>" +
      esc(file) + "</code>. This function has no effect for now.", "m" + Object.keys(seenMissing).length);
  };

  // ------------------------------------------------------------ clear cache + reload
  function hardReload() {
    var p = api("/api/frontend/health").catch(function () { return { files: [] }; }).then(function (h) {
      var files = (h && h.files) || [];
      files = files.concat(["/index.html", "/js/boot.js", "/css/style.css", "/css/ui.css", "/css/mobile.css"]);
      // Fetch every file fresh from the server once -> replaces old versions in the browser cache
      var jobs = files.map(function (u) { return fetch(u, { cache: "reload" }).catch(function () {}); });
      return Promise.all(jobs);
    });
    var clearCaches = (window.caches && caches.keys) ? caches.keys().then(function (ks) {
      return Promise.all(ks.map(function (k) { return caches.delete(k); }));
    }).catch(function () {}) : Promise.resolve();
    var sw = (navigator.serviceWorker && navigator.serviceWorker.getRegistrations)
      ? navigator.serviceWorker.getRegistrations().then(function (rs) { return Promise.all(rs.map(function (r) { return r.unregister(); })); }).catch(function () {})
      : Promise.resolve();
    Promise.all([p, clearCaches, sw]).then(function () { location.reload(); }, function () { location.reload(); });
  }
  window.__rmmHardReload = hardReload;

  // ------------------------------------------------------------ styles (standalone)
  function injectStyles() {
    if (document.getElementById("rmm-boot-style")) return;
    var css = [
      "#rmm-boot-fail{position:fixed;inset:0;z-index:2147483000;overflow:auto;background:#0f141b;color:#e3e7ec;",
      "font:14px/1.5 system-ui,'Segoe UI',sans-serif;display:flex;justify-content:center;padding:28px 14px}",
      "#rmm-boot-fail .bx{width:100%;max-width:760px}",
      "#rmm-boot-fail h1{font-size:20px;margin:0 0 4px}#rmm-boot-fail h2{font-size:15px;margin:22px 0 8px}",
      "#rmm-boot-fail .sub{color:#9aa6b2;margin:0 0 16px}",
      "#rmm-boot-fail .card{background:#18202b;border:1px solid #2b3747;border-radius:6px;padding:14px 16px;margin:10px 0}",
      "#rmm-boot-fail .err{border-color:#7a3a3a;background:#241819}",
      "#rmm-boot-fail pre{white-space:pre-wrap;word-break:break-word;background:#0b0f15;border:1px solid #2b3747;border-radius:4px;",
      "padding:8px 10px;font-size:12px;max-height:220px;overflow:auto;margin:8px 0 0}",
      "#rmm-boot-fail button,#rmm-boot-fail select,#rmm-boot-fail input{font:inherit;font-size:13px}",
      "#rmm-boot-fail button{background:#243041;color:#e3e7ec;border:1px solid #3a4a60;border-radius:4px;padding:6px 12px;cursor:pointer;margin:4px 6px 0 0}",
      "#rmm-boot-fail button.p{background:#2563eb;border-color:#2563eb;color:#fff}#rmm-boot-fail button:disabled{opacity:.5;cursor:default}",
      "#rmm-boot-fail input,#rmm-boot-fail select{background:#0b0f15;color:#e3e7ec;border:1px solid #3a4a60;border-radius:4px;padding:6px 8px;width:100%;box-sizing:border-box;margin:3px 0 8px}",
      "#rmm-boot-fail label{font-size:12px;color:#9aa6b2}#rmm-boot-fail .msg{font-size:13px;margin-top:8px}",
      "#rmm-boot-fail .ok{color:#4ade80}#rmm-boot-fail .bad{color:#f87171}#rmm-boot-fail code{background:#0b0f15;padding:1px 5px;border-radius:3px}",
      "#rmm-boot-fail li{margin:3px 0}",
      "#rmm-boot-banners{position:fixed;left:50%;transform:translateX(-50%);top:6px;z-index:2147482000;display:flex;flex-direction:column;gap:6px;width:min(900px,96vw)}",
      ".rmm-boot-banner{background:#3a2a0b;color:#fde7b0;border:1px solid #a16207;border-radius:6px;padding:8px 12px;",
      "font:13px/1.4 system-ui,'Segoe UI',sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.35)}",
      ".rmm-boot-banner code{background:rgba(0,0,0,.3);padding:0 4px;border-radius:3px}",
      ".rmm-boot-banner button{margin-left:8px;background:#a16207;color:#fff;border:0;border-radius:4px;padding:3px 9px;cursor:pointer;font:inherit}",
      ".rmm-boot-banner button[data-a=x]{background:transparent;color:#fde7b0;font-size:16px;padding:0 4px}",
    ].join("");
    var s = document.createElement("style");
    s.id = "rmm-boot-style";
    s.textContent = css;
    document.head.appendChild(s);
  }

  // ------------------------------------------------------------ emergency mode
  function emergency(part, err) {
    injectStyles();
    var old = document.getElementById("rmm-boot-fail");
    if (old) old.remove();
    var details = BOOT.errors.map(function (e) { return e.part + ": " + e.message + (e.stack ? "\n" + e.stack : ""); }).join("\n\n");
    var root = el(
      '<div id="rmm-boot-fail"><div class="bx">' +
      "<h1>⚠ BYTERA RMM could not load the user interface</h1>" +
      '<p class="sub">The page deliberately did not fail completely: here you can still sign in, ' +
      "install an update or a hotfix and restart.</p>" +
      '<div class="card err"><b>What happened?</b><div class="msg">' + esc(describe(err)) + "</div>" +
      "<pre>" + esc(details || String(err && err.stack || err)) + "</pre></div>" +
      '<div class="card" id="bf-health"><b>Check by the server</b><div class="msg">loading …</div></div>' +
      '<div class="card"><b>Quick help</b><div class="msg">Often it is enough to throw old files out of the browser cache.</div>' +
      '<button class="p" data-a="hard">Clear cache &amp; reload</button><button data-a="retry">Just reload</button></div>' +
      '<div class="card" id="bf-login"></div>' +
      '<div id="bf-tools"></div>' +
      "</div></div>");
    document.body.appendChild(root);
    root.querySelector('[data-a="hard"]').onclick = hardReload;
    root.querySelector('[data-a="retry"]').onclick = function () { location.reload(); };
    // Hide the normal UI (it is not usable anyway)
    try { ["login-screen", "app", "change-pw-screen"].forEach(function (id) { var x = document.getElementById(id); if (x) x.style.display = "none"; }); } catch (e) {}
    loadHealth();
    showLogin();
  }

  function loadHealth() {
    var box = document.querySelector("#bf-health .msg");
    api("/api/frontend/health").then(function (h) {
      if (!h || !h.missing || !h.missing.length) {
        box.innerHTML = '<span class="ok">✓</span> The server finds no missing functions between the files. ' +
          "Probably it is a syntax error, a missing file or the cache – see above. " +
          "A complete update or a hotfix with the affected files fixes it.";
        return;
      }
      box.innerHTML = "These files do not fit together (the server adds placeholders when delivering – after " +
        "“Clear cache &amp; reload” the UI usually starts again; a complete update helps for good):<ul>" +
        h.missing.map(function (m) {
          return "<li><code>" + esc(m.importers.join(", ")) + "</code> needs <b>" + esc(m.name) + "</b> from <code>" + esc(m.file) + "</code></li>";
        }).join("") + "</ul>";
    }).catch(function (e) {
      box.innerHTML = '<span class="bad">Server not reachable:</span> ' + esc(e.message) +
        " – is the backend running? (During restart/update wait briefly and reload.)";
    });
  }

  // ---- login (without the normal UI) ----
  function showLogin() {
    var box = document.getElementById("bf-login");
    if (token()) {
      api("/api/auth/me").then(function (u) { loggedIn(u); }, function () {
        try { localStorage.removeItem(TOKEN_KEY); } catch (e) {}
        drawLoginForm(box);
      });
      return;
    }
    drawLoginForm(box);
  }

  function drawLoginForm(box) {
    box.innerHTML = "<b>Emergency login</b>" +
      '<div class="msg">For update, hotfix and restart (administrators).</div>' +
      '<form id="bf-form" autocomplete="on" style="margin-top:8px">' +
      '<div id="bf-realm-row" style="display:none"><label>Sign in via</label><select id="bf-realm"><option value="local">Local</option></select></div>' +
      '<label>Username</label><input id="bf-user" autocomplete="username" required>' +
      '<label>Password</label><input id="bf-pass" type="password" autocomplete="current-password" required>' +
      '<div id="bf-code-row" style="display:none"><label>One-time code (authenticator) or recovery code</label>' +
      '<input id="bf-code" inputmode="numeric" autocomplete="one-time-code"></div>' +
      '<button class="p" type="submit">Sign in</button><div class="msg" id="bf-login-msg"></div></form>';
    api("/api/auth/realms").then(function (r) {
      var list = (r && (r.realms || r)) || [];
      if (!Array.isArray(list) || !list.length) return;
      var sel = box.querySelector("#bf-realm");
      list.forEach(function (x) {
        if (!x || x.id === "local") return;
        var o = document.createElement("option"); o.value = x.id; o.textContent = x.name || x.id; sel.appendChild(o);
      });
      if (sel.options.length > 1) box.querySelector("#bf-realm-row").style.display = "";
    }).catch(function () {});
    box.querySelector("#bf-form").onsubmit = function (e) {
      e.preventDefault();
      var msg = box.querySelector("#bf-login-msg");
      msg.textContent = "Signing in …";
      api("/api/auth/login", { method: "POST", json: {
        username: box.querySelector("#bf-user").value.trim(),
        password: box.querySelector("#bf-pass").value,
        realm: box.querySelector("#bf-realm").value || "local",
        code: box.querySelector("#bf-code").value.trim(),
      } }).then(function (r) {
        try { localStorage.setItem(TOKEN_KEY, r.token); } catch (err) {}
        loggedIn(r.user);
      }).catch(function (err) {
        if (/2fa_required/.test(err.message)) {
          box.querySelector("#bf-code-row").style.display = "";
          box.querySelector("#bf-code").focus();
          msg.innerHTML = "Please enter the one-time code.";
          return;
        }
        msg.innerHTML = '<span class="bad">' + esc(err.message) + "</span>";
      });
    };
  }

  function loggedIn(u) {
    var box = document.getElementById("bf-login");
    box.innerHTML = '<b>Signed in</b><div class="msg">as <b>' + esc(u.display_name || u.username) + "</b>" +
      (u.must_change_pw ? " – the password must be changed (after the repair in the normal UI)." : "") +
      '</div><button data-a="logout">Sign out</button>';
    box.querySelector('[data-a="logout"]').onclick = function () {
      try { localStorage.removeItem(TOKEN_KEY); } catch (e) {}
      document.getElementById("bf-tools").innerHTML = "";
      drawLoginForm(box);
    };
    drawTools();
  }

  // ---- tools: server update, hotfix ZIP, restart ----
  function drawTools() {
    var host = document.getElementById("bf-tools");
    host.innerHTML =
      '<div class="card"><b>Server update (from the repository)</b><div class="msg" id="bf-upd-info">Checking version …</div>' +
      '<label>What to install?</label><select id="bf-upd-target">' +
      '<option value="full">Newest stable version (release)</option>' +
      '<option value="commit">Newest development state (commit)</option>' +
      '<option value="any">Newest of both</option></select>' +
      '<button class="p" data-a="update">⬇ Install update</button><div class="msg" id="bf-upd-msg"></div></div>' +
      '<div class="card"><b>Install hotfix (ZIP)</b>' +
      '<div class="msg">ZIP with project files (e.g. <code>BYTERA-RMM-main/src/…</code>). Existing files are overwritten.</div>' +
      '<input type="file" id="bf-zip" accept=".zip,application/zip">' +
      '<button class="p" data-a="zip">⬆ Install hotfix</button><div class="msg" id="bf-zip-msg"></div></div>' +
      '<div class="card"><b>Restart backend</b><div class="msg">Needed when a hotfix changed server files (Python).</div>' +
      '<button data-a="restart">⟳ Restart backend</button><div class="msg" id="bf-rs-msg"></div></div>';

    api("/api/admin/update/info").then(function (i) {
      var latest = i.latest_release || i.latest_tag || i.latest || "";
      host.querySelector("#bf-upd-info").innerHTML = "Installed: <b>" + esc(i.current_version || "?") + "</b>" +
        (i.current_commit ? " (" + esc(String(i.current_commit).slice(0, 8)) + ")" : "") +
        (latest ? " · Newest: <b>" + esc(typeof latest === "string" ? latest : (latest.tag || latest.name || JSON.stringify(latest))) + "</b>" : "") +
        (i.repo_url ? "<br>Source: " + esc(i.repo_url) : "");
    }).catch(function (e) {
      host.querySelector("#bf-upd-info").innerHTML = '<span class="bad">' + esc(e.message) + "</span>" +
        (e.status === 403 ? " – administrator rights are needed for this." : "");
    });

    host.querySelector('[data-a="update"]').onclick = function () {
      var btn = this, msg = host.querySelector("#bf-upd-msg");
      btn.disabled = true;
      msg.textContent = "Starting update …";
      api("/api/admin/update/run?background=1", { method: "POST", json: { target: host.querySelector("#bf-upd-target").value } })
        .then(function (job) { return followJob(job, msg); })
        .then(function () { waitForServerAndReload(msg); })
        .catch(function (e) { btn.disabled = false; msg.innerHTML = '<span class="bad">' + esc(e.message) + "</span>"; });
    };

    host.querySelector('[data-a="zip"]').onclick = function () {
      var btn = this, msg = host.querySelector("#bf-zip-msg");
      var f = host.querySelector("#bf-zip").files[0];
      if (!f) { msg.innerHTML = '<span class="bad">Please choose a ZIP file first.</span>'; return; }
      var fd = new FormData();
      fd.append("path", "");
      fd.append("file", f);
      btn.disabled = true;
      msg.textContent = "Uploading and unpacking …";
      fetch("/api/source/upload-zip", { method: "POST", headers: { Authorization: "Bearer " + token() }, body: fd })
        .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d && d.detail || ("HTTP " + r.status)); return d; }); })
        .then(function (d) {
          var py = (d.extracted || []).some(function (x) { return /\.py$/i.test(x); });
          msg.innerHTML = '<span class="ok">✓</span> ' + esc(d.count) + " file(s) installed" +
            (d.skipped && d.skipped.length ? ", " + d.skipped.length + " skipped" : "") + ". " +
            (py ? "<b>Server files changed → please restart the backend.</b>" : "Only UI files → “Clear cache &amp; reload” is enough.") +
            '<br><button class="p" data-a="hard2">Clear cache &amp; reload</button>';
          msg.querySelector('[data-a="hard2"]').onclick = hardReload;
          btn.disabled = false;
        })
        .catch(function (e) { btn.disabled = false; msg.innerHTML = '<span class="bad">' + esc(e.message) + "</span>"; });
    };

    host.querySelector('[data-a="restart"]').onclick = function () {
      var btn = this, msg = host.querySelector("#bf-rs-msg");
      btn.disabled = true;
      msg.textContent = "Requesting restart …";
      api("/api/admin/restart", { method: "POST" })
        .then(function () { waitForServerAndReload(msg); })
        .catch(function (e) { btn.disabled = false; msg.innerHTML = '<span class="bad">' + esc(e.message) + "</span>"; });
    };
  }

  // Follow the backend job (server update) until it is done or restarts
  function followJob(job, msg) {
    if (!job || !job.id) return Promise.resolve();
    var id = job.id;
    function tick() {
      return api("/api/bgjobs/" + encodeURIComponent(id)).then(function (j) {
        msg.textContent = (j.detail || j.phase || "running") + (j.pct != null ? " (" + Math.round(j.pct) + " %)" : "");
        if (j.phase === "restart") return true;
        if (!j.running) {
          if (j.status === "error") throw new Error(j.error || "Update failed");
          if (j.status === "cancelled") throw new Error("Update cancelled");
          return true;
        }
        return sleep(2000).then(tick);
      }, function (e) {
        // The server is restarting right now -> expected during an update
        if (!e.status || e.status >= 500) return true;
        throw e;
      });
    }
    return tick();
  }

  function waitForServerAndReload(msg) {
    var started = Date.now();
    msg.textContent = "Backend is restarting – waiting until it is reachable again …";
    function poll() {
      return sleep(3000).then(function () {
        return fetch("/api/frontend/health", { cache: "no-store" }).then(function (r) {
          if (r.ok && Date.now() - started > 6000) { msg.textContent = "Reachable again – reloading …"; hardReload(); return; }
          return poll();
        }, function () {
          if (Date.now() - started > 5 * 60000) { msg.textContent = "The server has not answered for 5 minutes – please check the logs."; return; }
          return poll();
        });
      });
    }
    poll();
  }

  // ------------------------------------------------------------ Laden
  function record(part, err) {
    BOOT.errors.push({ part: part.name + " (" + part.url + ")", message: String(err && err.message || err), stack: err && err.stack || "" });
    try { console.error("[BYTERA boot] " + part.url + " could not be loaded:", err); } catch (e) {}
  }

  // ------------------------------------------------------------ always the newest version
  // The server reports its current frontend build (/_build, never cached).
  // If this page belongs to another build - or to none, because a cache in
  // between (browser, proxy, Cloudflare) delivered an old start page - load
  // it again under a new address (?v=<build>): a different address is a
  // different cache entry, so the fresh page comes straight from the server.
  function checkBuild() {
    var mine = window.__rmmBuild || "";
    var ctl = window.AbortController ? new AbortController() : null;
    if (ctl) setTimeout(function () { ctl.abort(); }, 4000);
    fetch("/_build?t=" + Date.now(), { cache: "no-store", signal: ctl ? ctl.signal : undefined })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        var cur = j && j.build;
        if (!cur || cur === mine) return;
        var key = "rmm_build_fix";
        var tried = "";
        try { tried = sessionStorage.getItem(key) || ""; } catch (e) {}
        if (tried === cur) {                       // already tried once: do not loop
          banner("⚠ This page is outdated (" + esc(mine || "unknown") + ", server " + esc(cur) +
                 "). Something between browser and server caches old files – clear the proxy/CDN cache.", "build");
          return;
        }
        try { sessionStorage.setItem(key, cur); } catch (e) {}
        try { console.info("[BYTERA boot] page build " + (mine || "?") + " != server " + cur + " - reloading fresh"); } catch (e) {}
        var u = new URL(location.href);
        u.searchParams.set("v", cur);
        location.replace(u.pathname + u.search + u.hash);
      })
      .catch(function () {});
  }

  function boot() {
    checkBuild();
    injectStyles();
    var chain = Promise.resolve();
    var failedCritical = null;
    PARTS.forEach(function (part) {
      chain = chain.then(function () {
        if (failedCritical) return;                 // after a total failure load nothing more
        return import(part.url).catch(function (err) {
          record(part, err);
          if (part.critical) failedCritical = { part: part, err: err };
          else banner("⚠ Part “" + esc(part.name) + "” could not be loaded: " + esc(describe(err)), "p" + part.name);
        });
      });
    });
    chain.then(function () {
      if (failedCritical) { emergency(failedCritical.part, failedCritical.err); return; }
      BOOT.ready = true;
    });
  }

  // If the UI loads but hangs on start (e.g. an
  // unhandled error before the login is shown): after 20 s without a
  // visible login or main screen offer the emergency access.
  function watchdog() {
    setTimeout(function () {
      if (document.getElementById("rmm-boot-fail")) return;
      var vis = function (id) { var x = document.getElementById(id); return x && !x.classList.contains("hidden") && x.style.display !== "none"; };
      if (vis("login-screen") || vis("app") || vis("change-pw-screen")) return;
      banner("⚠ The user interface does not start. <button data-a=\"emerg\" style=\"margin-left:6px\">Open emergency mode</button>", "wd");
      var b = document.querySelector('#rmm-boot-banner-wd [data-a="emerg"]');
      if (b) b.onclick = function () { emergency({ name: "User interface", url: "/js/app/app.js" }, new Error("Start hangs (no login screen after 20 s). " + (BOOT.errors[0] ? BOOT.errors[0].message : ""))); };
    }, 20000);
  }

  // Collect unhandled errors (for the details in emergency mode)
  window.addEventListener("error", function (e) {
    if (BOOT.errors.length < 30) BOOT.errors.push({ part: "Runtime", message: String(e.message || e.error || "Error"), stack: e.error && e.error.stack || "" });
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    if (BOOT.errors.length < 30) BOOT.errors.push({ part: "Runtime (promise)", message: String(r && r.message || r), stack: r && r.stack || "" });
  });

  // Emergency mode can be opened manually at any time: /?rescue=1 (old: /?notfall=1)
  if (/[?&](notfall|rescue)=1/.test(location.search)) {
    var start = function () { emergency({ name: "Manual", url: "-" }, new Error("Emergency mode opened manually (?rescue=1).")); };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
    return;
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { boot(); watchdog(); });
  else { boot(); watchdog(); }
})();
