// apps/guacamole.js
// -----------------
// Full Apache Guacamole client in the browser (RDP / VNC / SSH / Telnet).
// Uses guacamole-common-js (included via CDN in index.html -> global
// "Guacamole" object) and connects through the backend's WebSocket tunnel
// (/guac/tunnel) to guacd, which in turn speaks RDP/VNC/SSH to the target machine.
//
// Flow:
//   1. Small connection dialog (protocol, host, port, credentials).
//   2. Get a backend token (credentials stay on the server).
//   3. Connect Guacamole.Client with the WebSocketTunnel, display + mouse/keyboard.

import { api } from "/js/app/api.js";
import { attachLongPress, attachPinchZoom } from "/js/app/touchgestures.js";
import { esc, mapKeyboardText, uiConfirm, uiPrompt } from "/js/app/utils.js";
import { t } from "/js/app/i18n.js";

const DEFAULT_PORTS = { rdp: "3389", vnc: "5900", ssh: "22", telnet: "23" };

export function renderGuacamole(body, win) {
  const p = win.props || {};
  const clientId = p.clientId || null;
  const host = p.host || p.ip || "";
  const presetProtocol = p.protocol || (p.platform === "windows" ? "rdp" : "ssh");

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%;background:#000">
      <div id="guac-bar-${win.key}" style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--panel-2);font-size:12px;flex-wrap:wrap">
        <button class="btn bar-opts-toggle" title="Show/hide options">⚙️</button>
        <span id="guac-status-${win.key}" style="color:var(--subtext)">Not connected</span>
        <button class="btn" id="guac-fs-${win.key}" title="Browser full screen on/off (Esc ends it too)">Full screen</button>
        <span style="flex:1"></span>
        <span class="bar-opts">
        <span class="guac-tools-${win.key}" style="display:none;align-items:center;gap:6px;flex-wrap:wrap">
          <button class="btn" id="guac-mod-ctrl-${win.key}" title="${t("guac_ctrl")}">Strg</button>
          <button class="btn" id="guac-mod-alt-${win.key}" title="${t("guac_alt")}">Alt</button>
          <button class="btn" id="guac-mod-win-${win.key}" title="${t("guac_win")}">Win</button>
          <button class="btn" id="guac-key-tab-${win.key}" title="Send Tab">Tab</button>
          <button class="btn" id="guac-key-esc-${win.key}" title="Send Esc">Esc</button>
        </span>
        <button class="btn" id="guac-cad-${win.key}" style="display:none">Strg+Alt+Entf</button>
        <span class="guac-tools-${win.key}" style="display:none;align-items:center;gap:6px;flex-wrap:wrap">
          <button class="btn" id="guac-clip-send-${win.key}" title="${t("guac_clip_send")}">📋→</button>
          <button class="btn" id="guac-clip-get-${win.key}" title="${t("guac_clip_take")}">→📋</button>
        </span>
        <button class="btn" id="guac-disc-${win.key}" style="display:none">Disconnect</button>
        </span>
      </div>

      <div id="guac-form-${win.key}" style="padding:14px;overflow:auto;color:var(--text)">
        <div style="display:grid;grid-template-columns:120px 1fr;gap:8px 10px;max-width:460px">
          ${clientId ? `
          <label style="align-self:center;color:var(--subtext)">Login</label>
          <div style="display:flex;gap:6px">
            <select id="gf-profile-${win.key}" title="${t("guac_login_pick")}"
              style="flex:1">
              <option value="">— Choose a login —</option>
            </select>
            <button class="btn btn-danger" id="gf-profile-del-${win.key}" title="${t("guac_login_del")}">🗑️</button>
          </div>` : ""}
          <label style="align-self:center;color:var(--subtext)">Protocol</label>
          <select id="gf-proto-${win.key}">
            <option value="rdp">RDP (Windows-Desktop)</option>
            <option value="vnc">VNC</option>
            <option value="ssh">SSH (Shell)</option>
            <option value="telnet">Telnet</option>
          </select>
          <label style="align-self:center;color:var(--subtext)">Host / IP</label>
          <input type="text" id="gf-host-${win.key}" value="${esc(host)}" placeholder="192.168.1.50"
             />
          <label style="align-self:center;color:var(--subtext)">Port</label>
          <input type="text" id="gf-port-${win.key}" value="${DEFAULT_PORTS[presetProtocol] || ""}"
             />
          <label style="align-self:center;color:var(--subtext)">${t("username")}</label>
          <input type="text" id="gf-user-${win.key}" autocomplete="off"
             />
          <label style="align-self:center;color:var(--subtext)">${t("password")}</label>
          <input type="password" id="gf-pass-${win.key}" autocomplete="new-password"
             />
          <label style="align-self:center;color:var(--subtext)" id="gf-dom-label-${win.key}">${t("gc_domain")}</label>
          <input type="text" id="gf-domain-${win.key}" placeholder="(optional)"
             />
          <label style="align-self:center;color:var(--subtext)" id="gf-res-label-${win.key}">${t("gc_resolution")}</label>
          <select id="gf-res-${win.key}">
            <option value="1024x768">1024 × 768 (${t("gc_res_small")})</option>
            <option value="1280x720" selected>1280 × 720 (${t("gc_res_default")})</option>
            <option value="1366x768">1366 × 768</option>
            <option value="1600x900">1600 × 900</option>
            <option value="1920x1080">1920 × 1080 (${t("gc_res_sharp")})</option>
          </select>
          <label style="align-self:center;color:var(--subtext)" id="gf-qual-label-${win.key}">${t("gc_quality")}</label>
          <select id="gf-qual-${win.key}">
            <option value="low" selected>${t("gc_q_low")}</option>
            <option value="balanced">${t("gc_q_balanced")}</option>
            <option value="high">${t("gc_q_high")}</option>
          </select>
        </div>
        <div id="guac-form-msg-${win.key}" style="margin-top:10px;font-size:12px;color:var(--subtext)"></div>
        <div style="display:flex;gap:8px;margin-top:12px">
          <button class="btn-primary" id="gf-connect-${win.key}">🔌 Connect</button>
          ${clientId ? `<button class="action-btn" id="gf-save-${win.key}" title="${t("guac_login_save")}">${t("guac_login_save_btn")}</button>` : ""}
        </div>
      </div>

      <div id="guac-display-${win.key}" tabindex="0"
        style="flex:1;display:none;align-items:center;justify-content:center;overflow:hidden;position:relative;outline:none"></div>

      <div id="guac-sendbar-${win.key}" class="bar-optrow" style="flex:none;display:none;align-items:center;gap:6px;padding:6px 10px;background:var(--panel-2);font-size:12px;border-top:1px solid var(--border);flex-wrap:wrap">
        <span style="color:var(--subtext)">Send text:</span>
        <select id="guac-layout-${win.key}" title="${t("guac_layout_full")}"
>
          <option value="raw">1:1 (recommended)</option>
          <option value="us">US-Layout</option>
          <option value="de">DE-Layout</option>
        </select>
        <input type="text" id="guac-text-${win.key}" placeholder="${t("guac_text_ph")}"
          style="flex:1" />
        <label style="color:var(--subtext);display:flex;align-items:center;gap:4px" title="${t("guac_send_enter")}">
          <input type="checkbox" id="guac-enter-${win.key}" /> +Enter
        </label>
        <button class="btn" id="guac-send-${win.key}">Send</button>
      </div>
    </div>
  `;


  // ---- browser full screen (desktop + phone): button toggles, Esc ends ----
  const fsBtnG = body.querySelector(`#guac-fs-${win.key}`);
  if (fsBtnG) {
    const fsRoot = () => body.closest(".rmm-window") || body;
    const fsLabel = () => { fsBtnG.textContent = document.fullscreenElement ? "✕ Exit full screen" : "Full screen"; };
    fsBtnG.addEventListener("click", () => {
      if (document.fullscreenElement) { document.exitFullscreen?.(); return; }
      const el = fsRoot();
      (el.requestFullscreen?.() || el.webkitRequestFullscreen?.());
    });
    const onFsChange = () => {
      if (!document.body.contains(fsBtnG)) { document.removeEventListener("fullscreenchange", onFsChange); return; }
      fsLabel();
    };
    document.addEventListener("fullscreenchange", onFsChange);
    fsLabel();
  }
  const statusEl = body.querySelector(`#guac-status-${win.key}`);
  const formEl = body.querySelector(`#guac-form-${win.key}`);
  const formMsg = body.querySelector(`#guac-form-msg-${win.key}`);
  const displayEl = body.querySelector(`#guac-display-${win.key}`);

  // ---- touch: zoom/pan and hold = right click -------------------
  // Applies to all Guacamole connections, i.e. RDP and VNC as well as SSH and
  // Telnet. The zoom only changes the display; Guacamole computes its
  // coordinates itself from the size of the display area.
  let guacZoom = null;   // used by the mouse/touch handlers for converting
  setTimeout(() => {
    const inner = displayEl.querySelector("canvas, div") || displayEl;
    guacZoom = attachPinchZoom(displayEl, inner, { min: 1, max: 6 });
  }, 600);   // only once Guacamole has built its display area

  // No own long press anymore: Guacamole brings its own
  // touch binding for that (see further below, Guacamole.Mouse.Touchscreen).
  // Emulated mouse events would have fired twice with it.
  const protoSel = body.querySelector(`#gf-proto-${win.key}`);
  const portInput = body.querySelector(`#gf-port-${win.key}`);
  const connectBtn = body.querySelector(`#gf-connect-${win.key}`);
  const cadBtn = body.querySelector(`#guac-cad-${win.key}`);
  const discBtn = body.querySelector(`#guac-disc-${win.key}`);
  const domLabel = body.querySelector(`#gf-dom-label-${win.key}`);
  const domainInput = body.querySelector(`#gf-domain-${win.key}`);
  const resSel = body.querySelector(`#gf-res-${win.key}`);
  const qualSel = body.querySelector(`#gf-qual-${win.key}`);

  const qualLabel = body.querySelector(`#gf-qual-label-${win.key}`);
  const resLabel = body.querySelector(`#gf-res-label-${win.key}`);

  protoSel.value = presetProtocol;
  function syncProtoUI() {
    const proto = protoSel.value;
    if (!portInput.value || Object.values(DEFAULT_PORTS).includes(portInput.value)) {
      portInput.value = DEFAULT_PORTS[proto] || "";
    }
    const showDomain = proto === "rdp";
    domLabel.style.display = showDomain ? "" : "none";
    domainInput.style.display = showDomain ? "" : "none";
    // Quality and resolution are only relevant for image protocols (RDP/VNC).
    // With SSH/Telnet guacd renders a terminal - hide both (the
    // terminal size is determined automatically from the window size).
    const gfx = proto === "rdp" || proto === "vnc";
    if (qualLabel) qualLabel.style.display = gfx ? "" : "none";
    qualSel.style.display = gfx ? "" : "none";
    if (resLabel) resLabel.style.display = gfx ? "" : "none";
    resSel.style.display = gfx ? "" : "none";
  }
  protoSel.addEventListener("change", syncProtoUI);
  syncProtoUI();

  // ---------------------------------------------------------------
  // Additional tools (as in the remote screen): sticky modifiers, Tab/Esc,
  // clipboard sync, text send bar. Visible only once connected.
  // ---------------------------------------------------------------
  const KEYSYM = { Control: 0xFFE3, Alt: 0xFFE9, Meta: 0xFFEB,
                   Tab: 0xFF09, Escape: 0xFF1B, Delete: 0xFFFF, Enter: 0xFF0D };
  const toolSpans = body.querySelectorAll(`.guac-tools-${win.key}`);
  const sendBar = body.querySelector(`#guac-sendbar-${win.key}`);
  const guacTextInput = body.querySelector(`#guac-text-${win.key}`);
  const guacEnterChk = body.querySelector(`#guac-enter-${win.key}`);
  const guacModState = { Control: false, Alt: false, Meta: false };
  const guacModBtns = {
    Control: body.querySelector(`#guac-mod-ctrl-${win.key}`),
    Alt: body.querySelector(`#guac-mod-alt-${win.key}`),
    Meta: body.querySelector(`#guac-mod-win-${win.key}`),
  };
  let remoteClipboard = "";     // clipboard last received from the remote PC

  function showTools(show) {
    toolSpans.forEach((el) => { el.style.display = show ? "inline-flex" : "none"; });
    if (sendBar) sendBar.style.display = show ? "flex" : "none";
  }
  function updateGuacModBtn(name) {
    const b = guacModBtns[name];
    if (!b) return;
    b.style.background = guacModState[name] ? "var(--accent)" : "";
    b.style.color = guacModState[name] ? "#0b0f14" : "";
  }
  // Release all held modifiers (important on disconnect/window close,
  // so no key "sticks" on the remote PC).
  function releaseGuacMods(sendUp = true) {
    Object.keys(guacModState).forEach((name) => {
      if (guacModState[name] && sendUp) {
        try { client?.sendKeyEvent(0, KEYSYM[name]); } catch {}
      }
      guacModState[name] = false;
      updateGuacModBtn(name);
    });
  }
  Object.keys(guacModBtns).forEach((name) => {
    guacModBtns[name]?.addEventListener("click", () => {
      if (!client) return;
      guacModState[name] = !guacModState[name];
      try { client.sendKeyEvent(guacModState[name] ? 1 : 0, KEYSYM[name]); } catch {}
      updateGuacModBtn(name);
      displayEl.focus();
    });
    // Double click: tap the key once right away (e.g. Win -> start menu). The
    // two single clicks before pressed+released it - the state is cleanly "off"
    // afterwards, here only the tap remains.
    guacModBtns[name]?.addEventListener("dblclick", (e) => {
      e.preventDefault();
      if (!client) return;
      releaseGuacMods();
      try { client.sendKeyEvent(1, KEYSYM[name]); client.sendKeyEvent(0, KEYSYM[name]); } catch {}
      displayEl.focus();
    });
  });
  function guacTapKey(sym) {
    if (!client) return;
    try { client.sendKeyEvent(1, sym); client.sendKeyEvent(0, sym); } catch {}
    displayEl.focus();
  }
  body.querySelector(`#guac-key-tab-${win.key}`)?.addEventListener("click", () => guacTapKey(KEYSYM.Tab));
  body.querySelector(`#guac-key-esc-${win.key}`)?.addEventListener("click", () => guacTapKey(KEYSYM.Escape));

  // Character -> X11 keysym (layout independent): ASCII/Latin-1 directly,
  // all other Unicode characters via the 0x01000000 range.
  function keysymFromChar(ch) {
    const cp = ch.codePointAt(0);
    if (cp === 10 || cp === 13) return KEYSYM.Enter;
    if (cp === 9) return KEYSYM.Tab;
    return cp < 0x100 ? cp : (0x01000000 | cp);
  }
  function guacSendText() {
    if (!client || !guacTextInput) return;
    const text = guacTextInput.value;
    if (!text) return;
    // Layout compensation (reversed, by user request): with "us" selected
    // the characters are replaced via the position table before sending
    // (reverse effect); "de"/"raw" = 1:1 (keysyms unchanged).
    const layoutSel = body.querySelector(`#guac-layout-${win.key}`);
    const mapped = mapKeyboardText(text, layoutSel?.value || "raw");
    for (const ch of mapped) guacTapKey(keysymFromChar(ch));
    if (guacEnterChk?.checked) guacTapKey(KEYSYM.Enter);
    guacTextInput.value = "";
    guacTextInput.focus();
  }
  body.querySelector(`#guac-send-${win.key}`)?.addEventListener("click", guacSendText);
  guacTextInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); guacSendText(); }
  });

  // --- synchronize the clipboard ---
  // Send: read the local clipboard and send it as a Guacamole clipboard stream
  // to the remote PC (guacd sets it there in the session).
  body.querySelector(`#guac-clip-send-${win.key}`)?.addEventListener("click", async () => {
    if (!client) return;
    let text = "";
    try { text = await navigator.clipboard.readText(); } catch {}
    if (!text) {
      window.notify?.(t("guac_clip_empty"), "warn");
      return;
    }
    try {
      const stream = client.createClipboardStream("text/plain");
      const writer = new Guacamole.StringWriter(stream);
      writer.sendText(text);
      writer.sendEnd();
      window.notify?.(t("guac_clip_sent"), "success");
    } catch (e) {
      window.notify?.("Sending failed: " + e.message, "error");
    }
    displayEl.focus();
  });
  // Get: guacd pushes clipboard changes of the remote session automatically
  // (client.onclipboard, see connect()). The button takes over the last
  // received state into the local clipboard.
  body.querySelector(`#guac-clip-get-${win.key}`)?.addEventListener("click", async () => {
    if (!remoteClipboard) {
      window.notify?.("Nothing received from the remote PC yet - copy something there first.", "warn");
      return;
    }
    try {
      await navigator.clipboard.writeText(remoteClipboard);
      window.notify?.(t("guac_clip_taken", { n: remoteClipboard.length }), "success");
    } catch {
      // No native prompt(): own dialog with an input field for copying.
      uiPrompt(t("guac_clip_title"), {
        description: t("guac_copy_manual"),
        value: remoteClipboard, okText: t("guac_close") });
    }
  });

  let client = null;
  let keyboard = null;
  let mouse = null;
  let sizePoll = null;
  let lastCW = 0, lastCH = 0;
  let disconnected = false;
  let watchdogTimer = null;
  let lastBeat = Date.now();
  let lastScale = 0;
  let rescalePending = false;
  // 1:1 screen recording (exactly what the user sees) via MediaRecorder
  let mediaRecorder = null;
  let recChunks = [];
  let recStartedAt = 0;

  function stopSizePoll() {
    if (sizePoll) { clearInterval(sizePoll); sizePoll = null; }
  }

  function setStatus(text, color) {
    statusEl.textContent = text;
    statusEl.style.color = color || "var(--subtext)";
  }

  // Shows the form again, so you can reconnect with a click
  // (instead of leaving the window dead).
  function showReconnect(reason) {
    try {
      formEl.style.display = "";
      displayEl.style.display = "none";
      connectBtn.disabled = false;
      connectBtn.textContent = "🔄 Reconnect";
      discBtn.style.display = "none";
      cadBtn.style.display = "none";
      formMsg.innerHTML = `<span style="color:var(--warn)">${esc(reason || "Disconnected.")} — You can reconnect.</span>`;
    } catch {}
  }

  // Watchdog against freezing: measures how punctually a 1 s timer fires. A
  // main thread briefly blocked by high render load must NOT close the running
  // RDP session automatically anymore (that was a main reason for
  // "closes after a short time"). It only warns discreetly; real aborts are
  // handled by onerror / onstatechange(state 5).
  let _visHandler = null;
  let _stallStrikes = 0;
  function startWatchdog() {
    lastBeat = Date.now();
    _stallStrikes = 0;
    stopWatchdog();
    _visHandler = () => { if (!document.hidden) { lastBeat = Date.now(); _stallStrikes = 0; } };
    document.addEventListener("visibilitychange", _visHandler);
    watchdogTimer = setInterval(() => {
      const now = Date.now();
      const gap = now - lastBeat;
      lastBeat = now;
      if (document.hidden) { _stallStrikes = 0; return; }  // ignore background tabs
      if (gap > 10000) {
        _stallStrikes++;
        if (_stallStrikes >= 2) {
          console.warn("[guac] main thread briefly blocked several times (high render load) – the session stays.");
          try { setStatus("High load – the image may stutter briefly", "var(--warn)"); } catch {}
          _stallStrikes = 0;   // only warn, do NOT close
        }
      } else {
        _stallStrikes = 0;
      }
    }, 1000);
  }
  function stopWatchdog() {
    if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
    if (_visHandler) { document.removeEventListener("visibilitychange", _visHandler); _visHandler = null; }
  }

  // Clean disconnect + close the window. Only available manually/as an emergency exit
  // - the watchdog deliberately does NOT call it automatically anymore.
  function forceClose(reason) {
    try { setStatus(reason, "var(--danger)"); } catch {}
    cleanupClient();
    import("/js/app/windowmanager.js").then(({ closeWindow }) => {
      try { closeWindow(win.key); } catch {}
    });
  }

  function buildParams() {
    const proto = protoSel.value;
    const params = {
      hostname: body.querySelector(`#gf-host-${win.key}`).value.trim(),
      port: portInput.value.trim() || DEFAULT_PORTS[proto] || "",
      username: body.querySelector(`#gf-user-${win.key}`).value,
      password: body.querySelector(`#gf-pass-${win.key}`).value,
    };

    // Resolution (fixed size -> clean image build-up, scaled in the browser)
    const [rw, rh] = (resSel.value || "1280x720").split("x").map((n) => parseInt(n, 10) || 0);
    const width = rw || 1280, height = rh || 720;

    if (proto === "rdp") {
      params.domain = domainInput.value.trim();
      params["ignore-cert"] = "true";
      params.security = "any";
      params.width = String(width);
      params.height = String(height);
      params.dpi = "96";

      // Quality: determines color depth, effects and (only "high") lossless images.
      const q = qualSel.value;
      if (q === "high") {
        params["color-depth"] = "32";
        params["force-lossless"] = "true";
      } else if (q === "balanced") {
        params["color-depth"] = "24";
        params["enable-wallpaper"] = "false";
        params["enable-desktop-composition"] = "false";
      } else {
        // low / smooth: as little graphics load as possible.
        // color-depth 24 instead of 16: 16bpp produces visible banding/ghosting on modern
        // Windows RDP servers; 24bpp with effects switched off is
        // hardly more expensive but much cleaner.
        params["color-depth"] = "24";
        params["enable-wallpaper"] = "false";
        params["enable-theming"] = "false";
        params["enable-full-window-drag"] = "false";
        params["enable-desktop-composition"] = "false";
        params["enable-menu-animations"] = "false";
      }
      params["enable-font-smoothing"] = "true";

      // AGAINST FRAME LAYERING / GHOST IMAGES ("old frames stay"):
      // guacd otherwise reuses cached bitmaps, glyphs and offscreen
      // surfaces. If this cache and the actual screen content
      // drift apart, changed areas are NOT redrawn cleanly
      // -> old content "sticks" under/next to the new image. Switching off the
      // three RDP caches forces guacd to always send changed regions fresh.
      // Costs somewhat more bandwidth, but gives a fully updated,
      // artifact-free image.
      params["disable-bitmap-caching"] = "true";
      params["disable-offscreen-caching"] = "true";
      params["disable-glyph-caching"] = "true";

      // AGAINST THE BLOCK/LAYERING ARTIFACTS (blue blocks, stuck
      // regions, cursor leftovers) on modern Windows servers:
      // guacd 1.6.0 enables the RDP Graphics Pipeline Extension (GFX/RDPGFX)
      // BY DEFAULT. On Windows Server (2019/2022) however GFX produces exactly
      // these graphics errors - officially documented ("if you find it causing
      // problems, disable it") and in the Apache bug tracker (GUACAMOLE-1863) and
      // confirmed in current setups (guacd 1.6.0 + Windows Server): GFX off ->
      // guacd falls back to the stable basic graphics path, artifacts gone.
      // The parameter was renamed in guacd from "enable-gfx" to "disable-gfx";
      // we set both spellings - the handshake only sends the one the
      // installed guacd version actually requests, the other is ignored.
      params["disable-gfx"] = "true";        // ab GFX-Default (1.6.0)
      params["enable-gfx"] = "false";        // older/alternative spelling
      params["enable-gfx-h264"] = "false";   // H.264/AVC variant off as well
    } else if (proto === "vnc") {
      params.width = String(width);
      params.height = String(height);
      // Quality -> color depth (guacd VNC): fewer colors = less bandwidth.
      const q = qualSel.value;
      params["color-depth"] = q === "high" ? "32" : q === "balanced" ? "24" : "16";
      // Let the cursor render locally (smoother); servers that cannot do that
      // ignore the parameter.
      params.cursor = "local";
    }
    return { proto, params, width, height };
  }

  // Loads guacamole-common-js when needed. IMPORTANT: the npm package 1.5.0
  // contains NO classic browser bundle anymore - only:
  //   dist/esm/guacamole-common(.min).js  -> ES module (needs import())
  //   dist/cjs/guacamole-common(.min).js  -> CommonJS (needs a module shim,
  //                                          loaded as <script>: "module is
  //                                          not defined")
  // Order: local (offline) first, then CDN. As soon as window.Guacamole
  // exists, we are done.
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(t("guac_load_fail", { err: src })));
      document.head.appendChild(s);
    });
  }

  // Checks whether a candidate looks like the Guacamole API and makes it global.
  function adoptGuacamole(candidate) {
    const G = candidate?.default ?? candidate?.Guacamole ?? candidate;
    if (G && G.Client && G.WebSocketTunnel) { window.Guacamole = G; return true; }
    return !!(window.Guacamole && window.Guacamole.Client);
  }

  // Load the ESM build via dynamic import().
  async function loadEsm(src) {
    const mod = await import(/* @vite-ignore */ src);
    return adoptGuacamole(mod);
  }

  // Load the CJS build: fetch the source and run it with a module/exports shim
  // (included directly as <script> it throws "module is not defined").
  async function loadCjs(src) {
    const res = await fetch(src);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const code = await res.text();
    const module = { exports: {} };
    new Function("module", "exports", code)(module, module.exports);
    return adoptGuacamole(module.exports);
  }

  async function ensureGuacamoleLoaded() {
    if (window.Guacamole) return true;
    const attempts = [
      // 1) Self-hosted (works offline, recommended):
      //    UMD/classic script OR ESM - both variants are tried.
      () => loadScript("/js/vendor/guacamole-common.min.js").then(() => adoptGuacamole(window.Guacamole)),
      () => loadEsm("/js/vendor/guacamole-common.min.js"),
      () => loadCjs("/js/vendor/guacamole-common.min.js"),
      // 2) CDN, ESM build (really exists in 1.5.0 - dist/guacamole-common.min.js does NOT exist anymore!)
      () => loadEsm("https://cdn.jsdelivr.net/npm/guacamole-common-js@1.5.0/dist/esm/guacamole-common.min.js"),
      () => loadEsm("https://unpkg.com/guacamole-common-js@1.5.0/dist/esm/guacamole-common.min.js"),
      // 3) CDN, CJS build with shim (last fallback)
      () => loadCjs("https://cdn.jsdelivr.net/npm/guacamole-common-js@1.5.0/dist/cjs/guacamole-common.min.js"),
      () => loadCjs("https://unpkg.com/guacamole-common-js@1.5.0/dist/cjs/guacamole-common.min.js"),
    ];
    for (const attempt of attempts) {
      try {
        if (await attempt()) return true;
      } catch { /* try the next source */ }
      if (window.Guacamole && window.Guacamole.Client) return true;
    }
    return !!window.Guacamole;
  }

  async function connect() {
    const { proto, params, width, height } = buildParams();
    if (!params.hostname) { formMsg.textContent = t("guac_need_host"); return; }
    // ALWAYS clean up the old client/keyboard/mouse first (also on a reconnect
    // after a normal disconnect): otherwise the old Guacamole.Keyboard stays registered on
    // displayEl and fires (closure over "client") additionally at
    // the new client -> every key is sent twice, and the old
    // session/the old tunnel stay open unnoticed.
    cleanupClient();
    // Reset the state for (re)connecting
    disconnected = false;
    lastScale = 0;
    connectBtn.textContent = "🔌 Connect";

    formMsg.textContent = t("gc_loading_lib");
    if (!(await ensureGuacamoleLoaded())) {
      formMsg.innerHTML = `<span style="color:var(--danger)">${t("gc_lib_failed")}</span>`;
      console.error("[guac] guacamole-common-js could not be loaded. Offline fix: download from " +
        "https://cdn.jsdelivr.net/npm/guacamole-common-js@1.5.0/dist/esm/guacamole-common.min.js " +
        t("u_herunterladen_und_als_frontend_js_") +
        t("u_esm_wird_unterstutzt_alternativ_fu"));
      return;
    }
    formMsg.textContent = t("guac_token");
    connectBtn.disabled = true;

    let token;
    try {
      const res = await api.createGuacToken(proto, params, clientId, params.hostname || p.clientName || host);
      token = res.token;
    } catch (e) {
      formMsg.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
      connectBtn.disabled = false;
      return;
    }

    // Prepare the display
    formEl.style.display = "none";
    displayEl.style.display = "flex";
    cadBtn.style.display = "";     // Ctrl+Alt+Del available for all protocols
    discBtn.style.display = "";
    setStatus("Connecting...", "var(--subtext)");

    const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
    const tunnelUrl = `${wsProto}//${location.host}/guac/tunnel`;
    const tunnel = new Guacamole.WebSocketTunnel(tunnelUrl);
    // guacamole-common-js closes the tunnel by default after only 15 s without
    // received data (receiveTimeout) and reports "unstable" after 1.5 s. With
    // short buffer/network hangs (reverse proxy, Wi-Fi) that disconnects
    // too early -> set it more generously. guacd sends sync pings regularly
    // as long as the path is free, so a longer window is uncritical.
    try {
      tunnel.receiveTimeout = 30000;
      tunnel.unstableThreshold = 6000;
    } catch {}
    client = new Guacamole.Client(tunnel);

    // Receive and cache clipboard changes of the remote session
    // (taken into the local clipboard with the →📋 button, because browsers
    // only allow writing after a user action).
    client.onclipboard = (stream, mimetype) => {
      if (!/^text\//.test(mimetype)) { try { stream.sendAck("OK", 0); } catch {} return; }
      try {
        const reader = new Guacamole.StringReader(stream);
        let buf = "";
        reader.ontext = (chunk) => { buf += chunk; };
        reader.onend = () => { remoteClipboard = buf; };
      } catch {}
    };

    const displayElement = client.getDisplay().getElement();
    displayEl.innerHTML = "";
    displayEl.appendChild(displayElement);

    const display = client.getDisplay();

    // Fit-to-window scaling. Important: guard against feedback loops
    // (display.scale may otherwise trigger a resize again -> endless loop ->
    //  frozen GUI). Therefore decouple via requestAnimationFrame and only
    //  scale on a real change.
    function rescale() {
      if (rescalePending) return;
      rescalePending = true;
      requestAnimationFrame(() => {
        rescalePending = false;
        if (!client) return;
        const rw = display.getWidth(), rh = display.getHeight();
        if (!rw || !rh) return;
        const cw = displayEl.clientWidth, ch = displayEl.clientHeight;
        if (!cw || !ch) return;
        const scale = Math.min(cw / rw, ch / rh) || 1;
        if (Math.abs(scale - lastScale) < 0.005) return;   // no real change
        lastScale = scale;
        try { display.scale(scale); } catch {}
      });
    }
    display.onresize = rescale;
    // NO ResizeObserver (can build up with the window layout ->
    // frozen GUI). Instead light polling: only when the container
    // size really changes, it is rescaled (free of feedback).
    function startSizePoll() {
      stopSizePoll();
      lastCW = displayEl.clientWidth; lastCH = displayEl.clientHeight;
      sizePoll = setInterval(() => {
        const cw = displayEl.clientWidth, ch = displayEl.clientHeight;
        if (cw !== lastCW || ch !== lastCH) { lastCW = cw; lastCH = ch; rescale(); }
      }, 500);
    }
    startSizePoll();

    client.onstatechange = (st) => {
      // 0 IDLE,1 CONNECTING,2 WAITING,3 CONNECTED,4 DISCONNECTING,5 DISCONNECTED
      if (st === 3) {
        setStatus(`Connected (${proto.toUpperCase()})`, "var(--accent)");
        showTools(true);
        startWatchdog();   // only from here watch for freezing (not during setup)
        // Start the 1:1 recording (only if bound to a client, since the
        // recording is assigned to it and stored permission-checked).
        // Applies to ALL protocols: RDP, VNC and SSH/Telnet too - guacd
        // renders the terminal as an image on the canvas that is recorded
        // here. SSH/Telnet sessions are thus logged as a video replay
        // instead of individual commands/outputs.
        if (clientId) setTimeout(() => startScreenRecording(display), 600);
      } else if (st === 5 && !disconnected) {
        cleanupClient();
        setStatus(t("guac_disconnected"), "var(--danger)");
        showReconnect(t("guac_disconnected_msg"));
      }
    };
    client.onerror = (err) => {
      stopWatchdog();
      const msg = err && err.message ? err.message : "unknown";
      setStatus(t("guac_error", { err: msg }), "var(--danger)");
      cleanupClient();
      showReconnect(t("guac_error", { err: msg }));
    };

    // Pass the chosen resolution to the tunnel (guacd handshake).
    const connectData = `token=${encodeURIComponent(token)}&GUAC_WIDTH=${width}&GUAC_HEIGHT=${height}&GUAC_DPI=96`;
    try {
      client.connect(connectData);
    } catch (e) {
      setStatus(t("guac_conn_fail", { err: e.message }), "var(--danger)");
      showReconnect(t("guac_conn_fail", { err: e.message }));
      return;
    }

    // --- mouse (with scaling to the real resolution) ---
    mouse = new Guacamole.Mouse(displayElement);
    const sendMouse = (mouseState) => {
      try {
        // IMPORTANT: NEVER mutate mouseState! Guacamole.Mouse uses
        // internally ONE reused state object for all events. If it is
        // divided by the scaling directly here, every further
        // event (e.g. mouseup right after mousedown, without a move in between)
        // divides THE SAME value again -> coordinates shrink per click towards
        // (0,0): "the cursor wanders into the corner with every click, jumps back when
        // moving". Therefore: send a scaled COPY.
        // Two scalings: Guacamole's own AND our touch zoom.
        // Guacamole does not know the latter - it sits on top as a CSS transform.
        // Without the division, clicks in the zoomed state landed at
        // the wrong place (further off the stronger the zoom).
        const uiScale = (guacZoom && guacZoom.state().scale) || 1;
        const scale = (display.getScale() || 1) * uiScale;
        const scaled = new Guacamole.Mouse.State(
          mouseState.x / scale,
          mouseState.y / scale,
          mouseState.left,
          mouseState.middle,
          mouseState.right,
          mouseState.up,
          mouseState.down
        );
        client.sendMouseState(scaled);
      } catch { /* ignore the mouse event, never block the GUI */ }
    };
    mouse.onmousedown = mouse.onmouseup = mouse.onmousemove = sendMouse;

    // --- Touch (Handy/Tablet) ---
    // Guacamole.Mouse ONLY listens to mouse events - on a touch device
    // nothing arrived at all. The bundled touch class would be an option,
    // but its behaviour differs by Guacamole version. So that
    // RDP and VNC feel EXACTLY like the remote screen here, it is
    // deliberately done ourselves:
    //
    //   short tap             -> left click
    //   move                  -> drag with the left button held
    //                            (this lets you move windows)
    //   hold without moving   -> right click
    //
    // So one finger belongs to the remote side; the view is zoomed and panned
    // with two fingers.
    const T_HOLD_MS = 500;
    const T_MOVE_PX = 10;
    let tStart = null, tDrag = false, tHold = null;

    /** Screen point -> coordinate on the remote side. */
    const toRemote = (cx, cy) => {
      let px, py;
      if (guacZoom) {
        // Removes our own zoom (CSS transform).
        const p = guacZoom.toContent(cx, cy);
        px = p.x; py = p.y;
      } else {
        const r = displayElement.getBoundingClientRect();
        px = cx - r.left; py = cy - r.top;
      }
      const s = display.getScale() || 1;
      return { x: px / s, y: py / s };
    };

    const sendTouch = (cx, cy, left, right) => {
      try {
        const { x, y } = toRemote(cx, cy);
        client.sendMouseState(
          new Guacamole.Mouse.State(x, y, !!left, false, !!right, false, false));
      } catch { /* never block the UI */ }
    };

    displayEl.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse") return;
      displayEl.focus();
      tStart = { cx: e.clientX, cy: e.clientY };
      tDrag = false;
      clearTimeout(tHold);
      tHold = setTimeout(() => {
        if (!tStart || tDrag) return;
        try { navigator.vibrate?.(18); } catch {}
        const { cx, cy } = tStart;
        sendTouch(cx, cy, false, true);          // press the right button
        setTimeout(() => sendTouch(cx, cy, false, false), 60);   // release
        tStart = null;
      }, T_HOLD_MS);
    }, { passive: true });

    displayEl.addEventListener("pointermove", (e) => {
      if (e.pointerType === "mouse" || !tStart) return;
      const moved = Math.abs(e.clientX - tStart.cx) + Math.abs(e.clientY - tStart.cy);
      if (!tDrag && moved > T_MOVE_PX) {
        // Press the button at the TOUCH-DOWN POINT - otherwise the remote side does not
        // grab the window title where the finger started.
        clearTimeout(tHold);
        tDrag = true;
        sendTouch(tStart.cx, tStart.cy, true, false);
      }
      if (tDrag) {
        sendTouch(e.clientX, e.clientY, true, false);   // button stays pressed
        e.preventDefault();
      }
    }, { passive: false });

    displayEl.addEventListener("pointerup", (e) => {
      if (e.pointerType === "mouse" || !tStart) return;
      clearTimeout(tHold);
      if (tDrag) {
        sendTouch(e.clientX, e.clientY, false, false);  // release
      } else {
        const { cx, cy } = tStart;
        sendTouch(cx, cy, true, false);
        setTimeout(() => sendTouch(cx, cy, false, false), 40);
      }
      tStart = null;
      tDrag = false;
    });

    displayEl.addEventListener("pointercancel", () => {
      clearTimeout(tHold);
      if (tDrag && tStart) sendTouch(tStart.cx, tStart.cy, false, false);
      tStart = null;
      tDrag = false;
    }, { passive: true });

    // --- keyboard (only when the display area has the focus) ---
    keyboard = new Guacamole.Keyboard(displayEl);
    keyboard.onkeydown = (sym) => { try { client.sendKeyEvent(1, sym); } catch {} };
    keyboard.onkeyup = (sym) => { try { client.sendKeyEvent(0, sym); } catch {} };
    displayEl.addEventListener("mouseenter", () => displayEl.focus());
    displayEl.focus();
  }

  // -----------------------------------------------------------------
  // 1:1 screen recording: grabs the actually rendered Guacamole
  // canvas (what the user sees) with captureStream and records it with
  // MediaRecorder as WebM. On disconnect the video is uploaded.
  // -----------------------------------------------------------------
  function startScreenRecording(display) {
    if (mediaRecorder) return;
    try {
      if (!window.MediaRecorder || !display) return;
      const layer = display.getDefaultLayer && display.getDefaultLayer();
      const canvas = layer && layer.getCanvas && layer.getCanvas();
      if (!canvas || !canvas.captureStream) return;
      const stream = canvas.captureStream(12);   // 12 frames/s
      let mime = "video/webm;codecs=vp9";
      if (!MediaRecorder.isTypeSupported(mime)) mime = "video/webm;codecs=vp8";
      if (!MediaRecorder.isTypeSupported(mime)) mime = "video/webm";
      recChunks = [];
      mediaRecorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2500000 });
      mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
      recStartedAt = Date.now();
      mediaRecorder.start(2000);   // a data block every 2 s (robust for long sessions)
    } catch (e) {
      mediaRecorder = null;
      console.warn("[guac] recording could not start:", e);
    }
  }

  async function stopScreenRecording() {
    const mr = mediaRecorder;
    mediaRecorder = null;
    if (!mr) return;
    try {
      const stopped = new Promise((res) => { mr.onstop = res; });
      if (mr.state !== "inactive") mr.stop();
      await stopped;
      if (!recChunks.length) return;
      const blob = new Blob(recChunks, { type: "video/webm" });
      recChunks = [];
      const hostname = (body.querySelector(`#gf-host-${win.key}`)?.value || p.clientName || "").trim();
      await api.uploadRecordingVideo(clientId || "guac", hostname, recStartedAt, Date.now(), blob);
      window.notify?.("Recording saved", "success");
    } catch (e) {
      console.warn("[guac] recording upload failed:", e);
    }
  }

  function cleanupClient() {
    releaseGuacMods();       // cleanly release held Ctrl/Alt/Win keys
    showTools(false);
    disconnected = true;
    stopScreenRecording();   // flush + upload the recording (fire-and-forget)
    stopWatchdog();
    stopSizePoll();
    try { if (keyboard) { keyboard.onkeydown = null; keyboard.onkeyup = null; } } catch {}
    try { if (mouse) { mouse.onmousedown = mouse.onmouseup = mouse.onmousemove = null; } } catch {}
    try { if (client) client.disconnect(); } catch {}
    client = null;
  }

  connectBtn.addEventListener("click", connect);
  discBtn.addEventListener("click", () => { cleanupClient(); setStatus("Disconnected", "var(--subtext)"); });

  // --- saved logins (SEVERAL per client, WITH password) ---
  // Selection drop-down next to the save button: logins are named separately per
  // protocol (e.g. an own login for SSH/Telnet and one for RDP).
  const userInput = body.querySelector(`#gf-user-${win.key}`);
  const passInput = body.querySelector(`#gf-pass-${win.key}`);
  const hostInput = body.querySelector(`#gf-host-${win.key}`);
  const saveBtn = body.querySelector(`#gf-save-${win.key}`);
  const profileSel = body.querySelector(`#gf-profile-${win.key}`);
  const profileDelBtn = body.querySelector(`#gf-profile-del-${win.key}`);
  let savedProfiles = [];

  function applyProfile(prof) {
    if (!prof) return;
    if (prof.protocol) protoSel.value = prof.protocol;
    if (prof.host) hostInput.value = prof.host;
    if (prof.port) portInput.value = prof.port;
    userInput.value = prof.username || "";
    passInput.value = prof.password || "";
    domainInput.value = prof.domain || "";
    if (prof.resolution) resSel.value = prof.resolution;
    if (prof.quality) qualSel.value = prof.quality;
    syncProtoUI();
    formMsg.innerHTML = `<span style="color:var(--subtext)">${t("guac_login_loaded", { name: esc(prof.name || ""), pw: prof.password ? t("guac_with_pw") : t("guac_without_pw") })}</span>`;
  }

  function renderProfileOptions(selectedId) {
    if (!profileSel) return;
    profileSel.innerHTML = `<option value="">${t("gc_pick_login")}</option>` +
      savedProfiles.map((pr) =>
        `<option value="${esc(pr.id)}">${esc(pr.name || "?")} · ${esc((pr.protocol || "").toUpperCase())}</option>`
      ).join("");
    if (selectedId) profileSel.value = selectedId;
  }

  async function loadProfiles(preselectId) {
    if (!clientId || !profileSel) return;
    try {
      const res = await api.listGuacProfiles(clientId);
      savedProfiles = res.profiles || [];
      renderProfileOptions(preselectId);
      if (preselectId) {
        applyProfile(savedProfiles.find((pr) => pr.id === preselectId));
        return;
      }
      // Apply the matching login for the preset protocol automatically.
      const match = savedProfiles.find((pr) => pr.protocol === protoSel.value) || null;
      if (match) { profileSel.value = match.id; applyProfile(match); }
      else if (!savedProfiles.length) {
        // Backwards compatibility: load the old single profile (without password).
        api.getGuacProfile(clientId).then((r) => {
          if (r && r.profile) applyProfile({ ...r.profile, name: "Old profile" });
        }).catch(() => {});
      }
    } catch { /* list optional */ }
  }

  profileSel?.addEventListener("change", () => {
    applyProfile(savedProfiles.find((pr) => pr.id === profileSel.value));
  });

  profileDelBtn?.addEventListener("click", async () => {
    const id = profileSel?.value;
    if (!id) { window.notify?.(t("guac_no_login"), "warn"); return; }
    const prof = savedProfiles.find((pr) => pr.id === id);
    if (!(await uiConfirm(t("guac_login_del_q", { name: prof?.name || id }), { okText: t("delete"), danger: true }))) return;
    try {
      await api.deleteGuacProfile(clientId, id);
      window.notify?.(t("guac_login_deleted"), "success");
      loadProfiles();
    } catch (e) {
      window.notify?.(t("guac_del_fail", { err: e.message }), "error");
    }
  });

  if (clientId) loadProfiles();

  if (saveBtn) {
    saveBtn.addEventListener("click", async () => {
      const proto = protoSel.value;
      const defName = `${proto.toUpperCase()} ${userInput.value ? userInput.value + "@" : ""}${hostInput.value.trim()}`;
      const name = await uiPrompt(t("guac_login_save_title"), { description: t("guac_login_name"), value: defName });
      if (name === null) return;
      const profile = {
        name: (name || defName).trim(),
        protocol: proto,
        host: hostInput.value.trim(),
        port: portInput.value.trim(),
        username: userInput.value,
        password: passInput.value,          // saved WITH it
        domain: domainInput.value.trim(),
        resolution: resSel.value,
        quality: qualSel.value,
      };
      try {
        const res = await api.addGuacProfile(clientId, profile);
        window.notify?.(t("guac_login_saved"), "success");
        loadProfiles(res?.profile?.id);
      } catch (e) {
        window.notify?.(t("guac_save_fail", { err: e.message }), "error");
      }
    });
  }

  cadBtn.addEventListener("click", () => {
    if (!client) return;
    // Strg+Alt+Entf: Keysyms 0xFFE3 (Ctrl), 0xFFE9 (Alt), 0xFFFF (Delete)
    [0xFFE3, 0xFFE9, 0xFFFF].forEach((k) => client.sendKeyEvent(1, k));
    [0xFFFF, 0xFFE9, 0xFFE3].forEach((k) => client.sendKeyEvent(0, k));
  });

  // Clean up when the window is closed
  import("/js/app/windowmanager.js").then(({ registerCleanup }) => {
    registerCleanup(win.key, cleanupClient);
  });

  // Check guacd availability and show a hint if needed
  api.guacStatus().then((s) => {
    if (!s.available) {
      formMsg.innerHTML = `<span style="color:var(--warn)">${t("gc_guacd_down")}</span>`;
    }
  }).catch(() => {});
}
