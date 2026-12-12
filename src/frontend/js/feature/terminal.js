// apps/terminal.js
// ----------------
// REAL interactive terminal. The agent keeps a permanent shell session
// (PTY) open; here it is connected to a full terminal emulator
// (terminalemu.js = xterm.js, bundled LOCALLY, no CDN -> also works
// in an isolated LAN without internet): all colours (truecolor),
// all keys (arrows, F keys, Ctrl/Alt combos) and mouse support
// (htop, mc, tmux, vim ...).
//
// Coherent session: 'cd' stays in effect, nano/vim & interactive
// programs run, history via arrow keys, colours. Windows: cmd/powershell
// selectable (the agent spawns the respective .exe directly).
//
// Login modes (Linux/macOS):
//   * Admin  -> as before: direct root shell in the PTY (the agent runs as root)
//   * User   -> the agent starts /bin/login in the PTY: real username/password
//               prompt via PAM, exactly like on an SSH/TTY console.
// On Windows there is only the system shell (a real user login is
// technically not cleanly possible there without an own SSH server).
//
// Single user / shared: a session is private to the user who opened it (the
// server sends its output only to that window). Via "👥" the owner can share it -
// read-only or with input - and other users with the terminal right join it
// from their own terminal window ("Shared sessions"). A joined window
// (props.joinSession) never starts or closes the shell, it only leaves.

import { esc, mapKeyboardText } from "../app/utils.js";
import { exportLogText } from "./source.js";
import { state } from "../app/state.js";
import { dashboardSocket } from "../app/socket.js";
import { registerCleanup, openWindow } from "../app/windowmanager.js";
import { getToken } from "../app/api.js";
import { Term } from "./terminalemu.js";
import { t } from "../app/i18n.js";

export function renderTerminal(body, win) {
  const { clientId, clientName } = win.props;
  const client = state.clients?.find((c) => c.id === clientId);
  const isWindows = (client?.platform || "").toLowerCase().includes("win");

  // The session id is kept in the window props: after a page reload (or a
  // lost connection, or the window being restored after login) the backend
  // re-attaches to the still running shell and sends its output back,
  // instead of starting a new one. Closing the window ends the session.
<<<<<<< HEAD
  const joined = !!win.props?.joinSession;
  const sessionId = joined ? win.props.joinSession : (win.props?.termSession || (window.crypto?.randomUUID?.() ||
    `term-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  if (win.props && !joined) win.props.termSession = sessionId;
  let canWrite = !joined;        // participants only with "with input" sharing
  const T = (s) => window.__rmmTranslate?.(s) || s;
=======
  const sessionId = win.props?.termSession || (window.crypto?.randomUUID?.() ||
    `term-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  if (win.props) win.props.termSession = sessionId;
>>>>>>> 934a4f6a1e016d2bc946dd4a0ed95579f5d8a61d

  let shellMode = isWindows ? "cmd" : "auto";
  let loginMode = "admin";       // "admin" = direct root/system shell, "user" = login prompt
  let term = null;
  // Diagnostics timers of the current session. openSession() may run several
  // times (restart, login-mode switch); without tracking, each call stacked a
  // new 12 s + 25 s timer that fired against an already-replaced session.
  let diagTimer = null;
  let recheckTimer = null;
  function clearDiagTimers() { clearTimeout(diagTimer); clearTimeout(recheckTimer); diagTimer = null; recheckTimer = null; }

  // Choice of the login mode (on Windows admin only, see above).
  const modeSel = `
        <select id="term-mode-${win.key}" title="Admin = direct root shell (as before). User login = username/password prompt like with SSH.">
          <option value="admin">🔐 Admin (Root-Shell)</option>
          <option value="user"${isWindows ? ` disabled title="Not available on Windows"` : ""}>👤 User login (like SSH)</option>
        </select>`;

  const shellBar = isWindows ? `
      <div style="display:flex;gap:6px;padding:6px 8px;border-bottom:1px solid var(--border);align-items:center;flex-wrap:wrap">
        <button class="btn bar-opts-toggle" title="${t("bar_opts_toggle")}">⚙️</button>
        <button class="btn term-fs-btn" title="${t("vnc_fs_title")}">${t("vnc_fullscreen")}</button>
        <span class="bar-opts">
        <span style="font-size:11px;color:var(--subtext)">${t("term_shell_label")}</span>
        <select id="term-shell-${win.key}">
          <option value="cmd">CMD</option>
          <option value="powershell">PowerShell</option>
        </select>
        ${modeSel}
        <span style="font-size:11px;color:var(--subtext)">applies on (re)start</span>
        <span style="flex:1"></span>
        <span style="position:relative;display:inline-flex">
          <button class="btn" id="term-script-${win.key}" title="${t("term_pick_script")}" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${t("term_script_btn")}</button>
          <div id="term-script-menu-${win.key}" class="hidden" style="position:absolute;top:calc(100% + 4px);right:0;z-index:60;width:280px;max-height:320px;display:flex;flex-direction:column;background:var(--panel);border:1px solid var(--border);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,0.4)">
            <input type="text" id="term-script-search-${win.key}" placeholder="${t("term_script_search")}" style="margin:8px" />
            <div id="term-script-list-${win.key}" style="overflow-y:auto;padding:0 6px 8px"></div>
          </div>
        </span>
        <button class="btn" id="term-script-run-${win.key}" title="${t("term_run_script")}">▶</button>
        <button class="btn" id="term-agentcon-${win.key}" title="${t("term_toggle")}">${t("term_agentcon_btn")}</button>
        <select class="input-sm" id="term-fmt-${win.key}" title="${t("term_export_format")}">
          <option value="json">JSON</option><option value="xml">XML</option><option value="txt">TXT</option>
        </select>
        <button class="btn" id="term-export-${win.key}" title="${t("term_export")}">⬇ Export</button>
        <button class="btn" id="term-clear-${win.key}" title="${t("term_clear_title")}">🧹 Clear</button>
        <button class="btn" id="term-restart-${win.key}">🔄 Restart</button>
        </span>
      </div>` : `
      <div style="display:flex;gap:6px;padding:6px 8px;border-bottom:1px solid var(--border);align-items:center;flex-wrap:wrap">
        <button class="btn bar-opts-toggle" title="${t("bar_opts_toggle")}">⚙️</button>
        <button class="btn term-fs-btn" title="${t("vnc_fs_title")}">${t("vnc_fullscreen")}</button>
        <span class="bar-opts">
        <span style="font-size:11px;color:var(--subtext)">${t("term_shell_on", { host: esc(clientName || "Client") })}</span>
        ${modeSel}
        <span style="flex:1"></span>
        <span style="position:relative;display:inline-flex">
          <button class="btn" id="term-script-${win.key}" title="${t("term_pick_script")}" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${t("term_script_btn")}</button>
          <div id="term-script-menu-${win.key}" class="hidden" style="position:absolute;top:calc(100% + 4px);right:0;z-index:60;width:280px;max-height:320px;display:flex;flex-direction:column;background:var(--panel);border:1px solid var(--border);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,0.4)">
            <input type="text" id="term-script-search-${win.key}" placeholder="${t("term_script_search")}" style="margin:8px" />
            <div id="term-script-list-${win.key}" style="overflow-y:auto;padding:0 6px 8px"></div>
          </div>
        </span>
        <button class="btn" id="term-script-run-${win.key}" title="${t("term_run_script")}">▶</button>
        <button class="btn" id="term-agentcon-${win.key}" title="${t("term_toggle")}">${t("term_agentcon_btn")}</button>
        <select class="input-sm" id="term-fmt-${win.key}" title="${t("term_export_format")}">
          <option value="json">JSON</option><option value="xml">XML</option><option value="txt">TXT</option>
        </select>
        <button class="btn" id="term-export-${win.key}" title="${t("term_export")}">⬇ Export</button>
        <button class="btn" id="term-clear-${win.key}" title="${t("term_clear_title")}">🧹 Clear</button>
        <button class="btn" id="term-restart-${win.key}">🔄 Restart</button>
        </span>
      </div>`;

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%;background:#0b0f14">
      ${shellBar}
      <div id="term-host-${win.key}" style="flex:1 1 0;min-height:0;overflow:hidden;position:relative"></div>
      <div id="term-agenthost-${win.key}" style="flex:1 1 0;min-height:0;overflow:hidden;position:relative;display:none"></div>
      <div id="term-status-${win.key}" style="flex:none;font-size:11px;color:var(--subtext);padding:2px 8px;border-top:1px solid var(--border)">${t("vnc_connecting")}</div>
      <div class="bar-optrow" style="flex:none;display:flex;align-items:center;gap:6px;padding:6px 8px;background:var(--panel-2);font-size:12px;border-top:1px solid var(--border);flex-wrap:wrap">
        <span style="color:var(--subtext)">${t("vnc_send_text")}</span>
        <select id="term-layout-${win.key}" title="${t("term_layout_full")}"
>
          <option value="raw">1:1 (recommended)</option>
          <option value="us">US-Layout</option>
          <option value="de">DE-Layout</option>
        </select>
        <input type="text" id="term-text-${win.key}" placeholder="${t("guac_text_ph")}"
          style="flex:1" />
        <label style="color:var(--subtext);display:flex;align-items:center;gap:4px" title="${t("guac_send_enter")}">
          <input type="checkbox" id="term-enter-${win.key}" /> +Enter
        </label>
        <button class="btn" id="term-send-${win.key}">${t("send")}</button>
      </div>
    </div>
  `;

  // ---- sharing (owner) / shared sessions (join) / participants -------------
  const fsBtnEl = body.querySelector(".term-fs-btn");
  const shareBox = document.createElement("span");
  shareBox.style.cssText = "display:inline-flex;gap:6px;align-items:center;position:relative";
  shareBox.innerHTML = `
    ${joined ? "" : `<select class="input-sm" data-share title="${esc(T("Share this terminal session with other users"))}">
      <option value="off">🔒 ${esc(T("Only me"))}</option>
      <option value="read">👥 ${esc(T("Shared: read only"))}</option>
      <option value="write">👥 ${esc(T("Shared: with input"))}</option></select>`}
    <button class="btn" data-joinlist title="${esc(T("Shared sessions of this device"))}">👥 ${esc(T("Shared sessions"))}</button>
    <div data-joinmenu class="hidden" style="position:absolute;top:calc(100% + 4px);left:0;z-index:60;min-width:260px;padding:6px;background:var(--panel);border:1px solid var(--border);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,0.4);font-size:12px"></div>
    <span data-peers style="font-size:11px;color:var(--subtext)"></span>`;
  fsBtnEl?.after(shareBox);
  const peersEl = shareBox.querySelector("[data-peers]");
  const joinMenu = shareBox.querySelector("[data-joinmenu]");
  if (joined) {
    // a participant never changes the shell itself
    body.querySelectorAll(`#term-mode-${win.key}, #term-shell-${win.key}, #term-restart-${win.key}`).forEach((el) => { el.style.display = "none"; });
  }
  shareBox.querySelector("[data-share]")?.addEventListener("change", (e) => {
    const v = e.target.value;
    dashboardSocket.emit("term-share", { clientId, session: sessionId, shared: v !== "off", write: v === "write" });
  });
  shareBox.querySelector("[data-joinlist]").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!joinMenu.classList.contains("hidden")) { joinMenu.classList.add("hidden"); return; }
    joinMenu.textContent = T("Loading …");
    joinMenu.classList.remove("hidden");
    dashboardSocket.emit("term-list", { clientId, token: getToken() });
  });
  const closeJoinMenu = (e) => {
    if (!document.body.contains(shareBox)) { document.removeEventListener("click", closeJoinMenu); return; }
    if (!shareBox.contains(e.target)) joinMenu.classList.add("hidden");
  };
  document.addEventListener("click", closeJoinMenu);
  function onTermList(p) {
    if (p.clientId !== clientId || joinMenu.classList.contains("hidden")) return;
    const list = (p.sessions || []).filter((x) => x.session !== sessionId);
    if (!list.length) { joinMenu.textContent = T("No shared sessions on this device."); return; }
    joinMenu.innerHTML = list.map((x) => `
      <div style="display:flex;gap:8px;align-items:center;padding:4px 2px">
        <div style="flex:1"><b>${esc(x.owner)}</b> <span style="color:var(--subtext)">${esc(x.shell || "")}</span>
          <div style="color:var(--subtext)">${esc(T(x.write ? "with input" : "read only"))} · ${x.peers} ${esc(T("participants"))}</div></div>
        <button class="btn btn-sm" data-join="${esc(x.session)}" data-owner="${esc(x.owner)}">${esc(T("Join"))}</button></div>`).join("");
    joinMenu.querySelectorAll("[data-join]").forEach((b) => b.addEventListener("click", () => {
      joinMenu.classList.add("hidden");
      openWindow({ key: `terminal-join-${b.dataset.join}`, appId: "terminal", newInstance: false,
        title: `${t("terminal")} — ${clientName || "Client"} (${b.dataset.owner})`,
        props: { clientId, clientName, platform: win.props?.platform, joinSession: b.dataset.join, joinOwner: b.dataset.owner } });
    }));
  }
  function onPeers(p) {
    if (p.session !== sessionId) return;
    const names = (p.peers || []).filter((n) => n !== state.user?.username);
    if (joined) {
      canWrite = !!p.write && p.shared;
      peersEl.textContent = `${T("Shared by")} ${p.owner} · ${T(canWrite ? "with input" : "read only")}`
        + (names.length ? ` · ${names.join(", ")}` : "");
    } else {
      const sel = shareBox.querySelector("[data-share]");
      if (sel) sel.value = !p.shared ? "off" : (p.write ? "write" : "read");
      peersEl.textContent = p.shared ? (names.length ? `${T("Watching:")} ${names.join(", ")}` : T("Nobody joined yet")) : "";
    }
  }
  function onKicked(p) {
    if (p.session !== sessionId || !joined || !term) return;
    canWrite = false;
    term.write("\r\n\x1b[33m[" + T("The owner stopped sharing this session") + "]\x1b[0m\r\n");
    statusEl.textContent = T("The owner stopped sharing this session");
    peersEl.textContent = "";
  }
  function onJoinDenied(p) {
    if (p.session !== sessionId || !joined || !term) return;
    term.write("\r\n\x1b[31m[" + T("This session is not shared (any more) or you lack the terminal right.") + "]\x1b[0m\r\n");
    statusEl.textContent = T("Joining not possible");
  }
  dashboardSocket.on("term-list", onTermList);
  dashboardSocket.on("term-peers", onPeers);
  dashboardSocket.on("term-kicked", onKicked);
  dashboardSocket.on("term-join-denied", onJoinDenied);

  // ---- browser full screen (like remote screen / Guacamole): button toggles ----
  const fsBtnT = body.querySelector(".term-fs-btn");
  if (fsBtnT) {
    const fsRoot = () => body.closest(".rmm-window") || body;
    const fsLabel = () => { fsBtnT.textContent = document.fullscreenElement ? t("vnc_fullscreen_exit") : t("vnc_fullscreen"); };
    fsBtnT.addEventListener("click", () => {
      if (document.fullscreenElement) { document.exitFullscreen?.(); return; }
      const el = fsRoot();
      (el.requestFullscreen?.() || el.webkitRequestFullscreen?.());
    });
    const onFsChange = () => {
      if (!document.body.contains(fsBtnT)) { document.removeEventListener("fullscreenchange", onFsChange); return; }
      fsLabel();
      // In full screen the browser hands Ctrl+W/T/N, Esc, Alt+... to the page
      // when the keyboard is locked (Chromium/Edge) - so nano/vim/mc get every
      // key. Holding Esc for a moment still leaves full screen.
      try {
        if (document.fullscreenElement && document.fullscreenElement.contains(body)) navigator.keyboard?.lock?.().catch(() => {});
        else navigator.keyboard?.unlock?.();
      } catch { /* not supported (Firefox/Safari) */ }
      setTimeout(() => { try { term?.fit(); term?.focus(); } catch { /* never mind */ } }, 60);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    fsLabel();
  }

  const host = body.querySelector(`#term-host-${win.key}`);
  const statusEl = body.querySelector(`#term-status-${win.key}`);
  const shellSel = body.querySelector(`#term-shell-${win.key}`);
  if (shellSel) shellSel.addEventListener("change", () => { shellMode = shellSel.value; });

  // Login mode: switching restarts the session at once so that the
  // login prompt (or the root shell) appears directly.
  const modeSelEl = body.querySelector(`#term-mode-${win.key}`);
  if (modeSelEl) modeSelEl.addEventListener("change", () => {
    loginMode = modeSelEl.value === "user" ? "user" : "admin";
    dashboardSocket.emit("term-close", { clientId, session: sessionId });
    statusEl.textContent = loginMode === "user"
      ? "Starting user login …" : "Starting admin shell …";
    setTimeout(openSession, 150);
    term?.focus();
  });

  // --- socket events (filtered by session) ---
  let gotOutput = false;
  let gotAck = false;
  let agentOnline = false;
  let termLogBuffer = "";   // complete raw log of this session (for the export)
  // "Command on open" (Profile -> Terminal, per OS): typed in once as soon as
  // the shell answers for the first time. Not in "user login" mode - there the
  // first output is the login prompt, the command would land in the user name.
  let onOpenSent = false;
  function sendOnOpenCommand() {
    if (onOpenSent || loginMode === "user" || joined) return;
    onOpenSent = true;
    let cmd = "";
    try { cmd = localStorage.getItem(isWindows ? "rmm_term_onopen_windows" : "rmm_term_onopen_linux") || ""; } catch { /* ignore */ }
    cmd = cmd.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join("\r");
    if (!cmd) return;
    // short pause: the prompt is usually printed in several chunks
    setTimeout(() => dashboardSocket.emit("term-input", { clientId, session: sessionId, data: cmd + "\r" }), 400);
  }
  function onOutput(p) {
    if (p.session !== sessionId || !term) return;
    gotOutput = true;
    termLogBuffer += p.data || "";
    term.write(p.data || "");
    sendOnOpenCommand();
  }
  function onExit(p) {
    if (p.session !== sessionId || !term) return;
    term.write("\r\n\x1b[33m[Session ended]\x1b[0m\r\n");
    statusEl.textContent = t("term_session_ended");
  }
  function onAck(p) {
    if (p.session !== sessionId) return;
    gotAck = true;
    agentOnline = !!p.agent_online;
  }
  // Re-attached to a running session: the backend sends the kept output.
  function onHistory(p) {
    if (p.session !== sessionId || !term) return;
    gotOutput = true;
    onOpenSent = true;                       // the shell ran the command already
    termLogBuffer = p.data || "";
    term.write("\x1b[2J\x1b[3J\x1b[H" + (p.data || ""));
    term.write("\r\n\x1b[2m[" + t("term_reattached") + "]\x1b[0m\r\n");
<<<<<<< HEAD
    if (!joined) dashboardSocket.emit("term-input", { clientId, session: sessionId, data: "" });
    statusEl.textContent = joined ? `${T("Joined the session of")} ${win.props?.joinOwner || ""}` : t("term_reattached");
  }
  dashboardSocket.on("term-history", onHistory);
  // After a lost connection to the server: attach again (same session id).
  function onReconnect() { if (term && gotAck) { if (joined) joinSession(); else openSession(); } }
=======
    dashboardSocket.emit("term-input", { clientId, session: sessionId, data: "" });
    statusEl.textContent = t("term_reattached");
  }
  dashboardSocket.on("term-history", onHistory);
  // After a lost connection to the server: attach again (same session id).
  function onReconnect() { if (term && gotAck) openSession(); }
>>>>>>> 934a4f6a1e016d2bc946dd4a0ed95579f5d8a61d
  dashboardSocket.on("connect", onReconnect);
  dashboardSocket.on("term-output", onOutput);
  dashboardSocket.on("term-exit", onExit);
  dashboardSocket.on("term-ack", onAck);

  function joinSession() {
    gotAck = false;
    dashboardSocket.emit("term-join", { clientId, session: sessionId, token: getToken() });
    statusEl.textContent = T("Joining …");
  }

  function openSession() {
    if (joined) { joinSession(); return; }
    clearDiagTimers();   // drop timers from a previous session (restart / mode switch)
    gotOutput = false; gotAck = false; agentOnline = false;
    onOpenSent = false;  // every new session runs the "command on open" again
    dashboardSocket.emit("term-open", {
      clientId, session: sessionId, shell: shellMode,
      mode: loginMode,
      cols: term.cols, rows: term.rows,
      token: getToken(),
    });
    const modeLabel = loginMode === "user" ? "user login" : (isWindows ? shellMode : "root shell");
    statusEl.textContent = `${t("vnc_connected")} (${modeLabel}). ${t("term_click_hint")}`;
    // Precise diagnosis in case no output came.
    //
    // The window was 3 seconds. That is enough on a LAN, but not on
    // the way browser -> Cloudflare -> backend -> agent -> shell start ->
    // back. A PowerShell alone often needs several seconds on its first start.
    // The result: the terminal reported "Connection failed",
    // although the session started right after - the error message then stood
    // in the middle of the running shell.
    //
    // Therefore: wait 12 seconds, and only write the message if
    // REALLY nothing came until then. A second look after 25 s clears the
    // hint in case the session starts after all.
    diagTimer = setTimeout(() => {
      if (gotOutput || !term) return;
      if (!gotAck) {
        term.write(t("term_no_backend") + t("term_no_backend2") + t("term_restart_hint"));
        statusEl.textContent = t("term_backend_old");
      } else if (!agentOnline) {
        term.write("\x1b[31m[Client is offline]\x1b[0m\r\n" +
          t("term_agent_off"));
        statusEl.textContent = t("term_client_offline");
      } else {
        term.write(t("term_no_shell") + t("term_no_shell2") + t("term_no_shell3")
          + t("term_no_shell4") + t("term_no_shell5"));
        statusEl.textContent = t("term_agent_nosupport");
      }
    }, 12000);
    win._termDiagTimer = diagTimer;

    // Follow-up check: if the output came after all (slow shell, short
    // network outage), the status should say so instead of staying on an
    // outdated error message.
    recheckTimer = setTimeout(() => {
      if (!term || !gotOutput) return;
      statusEl.textContent = `${t("vnc_connected")} (${modeLabel}). ${t("term_click_hint")}`;
    }, 25000);
  }

  // Build the terminal emulator (xterm.js, bundled locally - see terminalemu.js).
  // Windows build number (e.g. "10.0.26200") lets xterm.js pick the right
  // ConPTY reflow behaviour; without it a safe default is used.
  const winBuild = (() => {
    try { const m = JSON.stringify(client || {}).match(/10\.0\.(\d{5})/); return m ? m[1] : ""; }
    catch { return ""; }
  })();
  term = new Term(host, {
    windows: isWindows,
    winBuild,
<<<<<<< HEAD
    onData: (data) => { if (canWrite) dashboardSocket.emit("term-input", { clientId, session: sessionId, data }); },
    onResize: (cols, rows) => { if (!joined) dashboardSocket.emit("term-resize", { clientId, session: sessionId, cols, rows }); },
=======
    onData: (data) => dashboardSocket.emit("term-input", { clientId, session: sessionId, data }),
    onResize: (cols, rows) => dashboardSocket.emit("term-resize", { clientId, session: sessionId, cols, rows }),
>>>>>>> 934a4f6a1e016d2bc946dd4a0ed95579f5d8a61d
  });

  // Fit again when the window size changes.
  const ro = new ResizeObserver(() => { try { term.fit(); } catch {} });
  ro.observe(host);
  win._termRo = ro;

  openSession();
  setTimeout(() => term.focus(), 50);

  // --- agent console: log of the agent (history + live) instead of the shell ---
  const agentHost = body.querySelector(`#term-agenthost-${win.key}`);
  const agentBtn = body.querySelector(`#term-agentcon-${win.key}`);
  let agentTerm = null;          // own (read-only) MiniTerm for the agent log
  let agentView = false;         // agent console visible right now?
  let agentConLogBuffer = "";    // buffer for the export

  function onAgentConsoleHistory(p) {
    if (!p || p.id !== clientId || !agentTerm) return;
    agentConLogBuffer = p.data || "";
    agentTerm.write("\x1b[2J\x1b[H");   // clear the view, then write the history
    agentTerm.write(p.data || "");
  }
  function onAgentConsoleLine(p) {
    if (!p || p.id !== clientId || !agentTerm) return;
    agentConLogBuffer += p.data || "";
    agentTerm.write(p.data || "");
  }
  function onAgentConsoleAck(p) {
    if (!p || p.id !== clientId || !agentTerm) return;
    if (!p.agent_online) {
      agentTerm.write(t("term_offline"));
    }
  }
  dashboardSocket.on("agent-console-history", onAgentConsoleHistory);
  dashboardSocket.on("agent-console", onAgentConsoleLine);
  dashboardSocket.on("agent-console-ack", onAgentConsoleAck);

  function setAgentView(on) {
    agentView = on;
    host.style.display = on ? "none" : "";
    agentHost.style.display = on ? "" : "none";
    if (agentBtn) {
      agentBtn.textContent = on ? "⌨ Shell" : "🤖 " + t("term_agent_console");
      agentBtn.title = on ? t("term_back_to_shell") : t("term_toggle_console");
    }
    if (on) {
      if (!agentTerm) {
        // Display only - input is ignored (the agent log is read-only).
        agentTerm = new Term(agentHost, { onData: () => {}, onResize: () => {} });
      }
      statusEl.textContent = "Agent console (read-only) - log of the agent on this client.";
      dashboardSocket.emit("agent-console-open", { clientId, username: state.user?.username || "unknown" });
      setTimeout(() => { try { agentTerm.fit(); } catch {} }, 30);
    } else {
      dashboardSocket.emit("agent-console-close", { clientId });
      statusEl.textContent = t("term_shell_active");
      setTimeout(() => { try { term.fit(); term.focus(); } catch {} }, 30);
    }
  }
  agentBtn?.addEventListener("click", () => setAgentView(!agentView));
  // Fit size changes for the agent console too
  const roAgent = new ResizeObserver(() => { try { agentTerm?.fit(); } catch {} });
  roAgent.observe(agentHost);

  // --- clear button: sends the matching command to the shell ---
  // Windows shells (cmd/powershell) know 'cls', Unix shells 'clear'.
  // --- export of the complete terminal log (JSON / XML / TXT) ---
  body.querySelector(`#term-export-${win.key}`)?.addEventListener("click", () => {
    const fmt = body.querySelector(`#term-fmt-${win.key}`)?.value || "json";
    const base = agentView ? `agent-console-${(clientName || clientId || "client")}` : `terminal-${(clientName || clientId || "client")}`;
    exportLogText(agentView ? agentConLogBuffer : termLogBuffer, base, fmt);
  });

  body.querySelector(`#term-clear-${win.key}`)?.addEventListener("click", () => {
    const cmd = isWindows ? "cls" : "clear";
    dashboardSocket.emit("term-input", { clientId, session: sessionId, data: cmd + "\r" });
    term.focus();
  });

  // --- Run script: load saved scripts (filtered to the client's OS)
  //     and type the command directly into the running shell.
  //     Selection via a searchable menu WITH folder structure.
  //     Multi-line scripts are sent line by line with Enter. ---
  const scriptBtn = body.querySelector(`#term-script-${win.key}`);
  const scriptMenu = body.querySelector(`#term-script-menu-${win.key}`);
  const scriptSearch = body.querySelector(`#term-script-search-${win.key}`);
  const scriptList = body.querySelector(`#term-script-list-${win.key}`);
  let termScripts = [];
  let selectedScript = null;

  function renderScriptMenu() {
    const q = (scriptSearch?.value || "").trim().toLowerCase();
    const match = (sc) => !q ||
      sc.name.toLowerCase().includes(q) ||
      (sc.folder || "").toLowerCase().includes(q) ||
      (sc.command || "").toLowerCase().includes(q);
    const filtered = termScripts.filter(match);
    if (!filtered.length) {
      scriptList.innerHTML = `<div style="color:var(--subtext);font-size:12px;padding:6px">${t("term_no_scripts")}</div>`;
      return;
    }
    // Group by folders (folders alphabetically, "without folder" last)
    const groups = new Map();
    for (const sc of filtered) {
      const f = (sc.folder || "").trim();
      if (!groups.has(f)) groups.set(f, []);
      groups.get(f).push(sc);
    }
    const keys = [...groups.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
    const item = (sc, indent) => `
      <div data-pick="${esc(sc.id)}" style="padding:5px 8px 5px ${indent}px;border-radius:6px;cursor:pointer;font-size:12px;display:flex;gap:6px;align-items:center${selectedScript?.id === sc.id ? ";background:var(--panel-2)" : ""}"
           onmouseover="this.style.background='var(--panel-2)'" onmouseout="this.style.background='${selectedScript?.id === sc.id ? "var(--panel-2)" : ""}'">
        <span>📜</span><span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(sc.name)}</span>
        <span style="font-size:10px;color:var(--subtext);text-transform:uppercase">${esc(sc.os)}</span>
      </div>`;
    scriptList.innerHTML = keys.map((f) => f === ""
      ? groups.get(f).map((sc) => item(sc, 8)).join("")
      : `<div style="font-size:11px;color:var(--subtext);font-weight:600;padding:6px 4px 2px">📁 ${esc(f)}</div>` +
        groups.get(f).map((sc) => item(sc, 20)).join("")
    ).join("");
    scriptList.querySelectorAll("[data-pick]").forEach((el) =>
      el.addEventListener("click", () => {
        selectedScript = termScripts.find((x) => x.id === el.dataset.pick) || null;
        if (selectedScript) scriptBtn.textContent = `📜 ${selectedScript.name}`;
        scriptMenu.classList.add("hidden");
        term.focus();
      })
    );
  }

  import("../app/api.js").then(({ api }) => api.getScripts()).then((scripts) => {
    termScripts = (scripts || []).filter((sc) =>
      sc.os === "any" || (isWindows ? sc.os === "windows" : sc.os === "linux"));
  }).catch(() => {});

  scriptBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const show = scriptMenu.classList.contains("hidden");
    if (!show) { scriptMenu.classList.add("hidden"); return; }
    // IMPORTANT: attach the menu to <body> and position it FIXED - otherwise
    // it is cut off by the window (overflow) and "disappears" at the edge.
    if (scriptMenu.parentElement !== document.body) document.body.appendChild(scriptMenu);
    scriptMenu.style.position = "fixed";
    scriptMenu.style.zIndex = "9200";
    const r = scriptBtn.getBoundingClientRect();
    const W = 280;
    let left = Math.min(r.left, window.innerWidth - W - 8);   // not out on the right
    left = Math.max(8, left);                                  // not out on the left
    scriptMenu.style.left = `${left}px`;
    scriptMenu.style.right = "auto";
    // Below the button, but never beyond the bottom edge.
    const maxH = Math.max(140, Math.min(320, window.innerHeight - r.bottom - 16));
    scriptMenu.style.top = `${r.bottom + 4}px`;
    scriptMenu.style.maxHeight = `${maxH}px`;
    scriptMenu.classList.remove("hidden");
    renderScriptMenu(); scriptSearch.value = ""; renderScriptMenu(); scriptSearch.focus();
  });
  scriptSearch?.addEventListener("input", renderScriptMenu);
  scriptSearch?.addEventListener("keydown", (e) => e.stopPropagation());
  scriptMenu?.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", function closeMenu(e) {
    // Terminal window closed -> also clean up the menu (it lives in <body> now).
    if (!document.body.contains(scriptBtn)) {
      document.removeEventListener("click", closeMenu);
      scriptMenu?.remove();
      return;
    }
    if (!scriptMenu.classList.contains("hidden") && !scriptMenu.contains(e.target) && e.target !== scriptBtn) {
      scriptMenu.classList.add("hidden");
    }
  });

  async function runSelectedScript() {
    const sc = selectedScript;
    if (!sc) { scriptBtn?.click(); return; }   // nothing chosen yet -> open the menu
    let cmd = String(sc.command || "");
    if (cmd.includes("{{")) {
      // Script variables: asked here; secrets go straight into the shell (typed input anyway).
      const sv = await import("../app/scriptvars.js");
      const prep = await sv.askScriptVars(cmd, { title: sc.name, clientId, inlineSecrets: true });
      if (!prep) return;
      cmd = prep.command;
      if (/\{\{\s*client\s*[:.]/i.test(cmd)) {
        try {
          const { api } = await import("../app/api.js");
          cmd = sv.fillClientVars(cmd, (await api.getClientScriptVars(clientId)).values);
        } catch { /* placeholders stay visible in the shell */ }
      }
    }
    const lines = cmd.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim() !== "");
    for (const line of lines) {
      dashboardSocket.emit("term-input", { clientId, session: sessionId, data: line + "\r" });
    }
    term.focus();
  }
  body.querySelector(`#term-script-run-${win.key}`)?.addEventListener("click", runSelectedScript);
  // Deliberately NO running when choosing in the dropdown - only the ▶ button
  // sends the script to the shell.

  // --- Text send box (like remote screen): send the complete text to the
  //     shell at once. The text goes 1:1 as characters into the PTY -
  //     a keyboard layout technically plays no role there, the choice
  //     exists for consistency with the remote screen. ---
  const termTextInput = body.querySelector(`#term-text-${win.key}`);
  const termSendBtn = body.querySelector(`#term-send-${win.key}`);
  const termEnterChk = body.querySelector(`#term-enter-${win.key}`);
  const termLayoutSel = body.querySelector(`#term-layout-${win.key}`);
  function sendTermText() {
    const text = termTextInput.value;
    if (!text) return;
    // Layout compensation (the other way round, at user request): "us" chosen ->
    // characters are replaced via the position table before sending
    // (reverse effect); "de"/"raw" = send 1:1.
    const mapped = mapKeyboardText(text, termLayoutSel?.value || "raw");
    dashboardSocket.emit("term-input", {
      clientId, session: sessionId,
      data: mapped + (termEnterChk?.checked ? "\r" : ""),
    });
    termTextInput.value = "";
    termTextInput.focus();
  }
  termSendBtn?.addEventListener("click", sendTermText);
  termTextInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); sendTermText(); }
  });

  // Restart (also for switching the shell on Windows)
  body.querySelector(`#term-restart-${win.key}`)?.addEventListener("click", () => {
    dashboardSocket.emit("term-close", { clientId, session: sessionId });
    statusEl.textContent = "Restarting…";
    setTimeout(openSession, 150);
    term.focus();
  });

  // Clean up on close
  registerCleanup(win.key, () => {
    clearDiagTimers();
    try { scriptMenu?.remove(); } catch {}   // script selection menu (lives in <body>)
    dashboardSocket.off("term-output", onOutput);
    dashboardSocket.off("term-exit", onExit);
    dashboardSocket.off("term-ack", onAck);
    dashboardSocket.off("term-history", onHistory);
    dashboardSocket.off("connect", onReconnect);
<<<<<<< HEAD
    dashboardSocket.off("term-list", onTermList);
    dashboardSocket.off("term-peers", onPeers);
    dashboardSocket.off("term-kicked", onKicked);
    dashboardSocket.off("term-join-denied", onJoinDenied);
    document.removeEventListener("click", closeJoinMenu);
=======
>>>>>>> 934a4f6a1e016d2bc946dd4a0ed95579f5d8a61d
    dashboardSocket.off("agent-console-history", onAgentConsoleHistory);
    dashboardSocket.off("agent-console", onAgentConsoleLine);
    dashboardSocket.off("agent-console-ack", onAgentConsoleAck);
    if (agentView) dashboardSocket.emit("agent-console-close", { clientId });
    try { roAgent.disconnect(); } catch {}
    try { agentTerm?.dispose(); } catch {}
    if (joined) dashboardSocket.emit("term-leave", { clientId, session: sessionId });
    else dashboardSocket.emit("term-close", { clientId, session: sessionId });
    try { win._termRo?.disconnect(); } catch {}
    try { term?.dispose(); } catch {}
  });
}
