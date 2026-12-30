// apps/relaymanager.js
// --------------------
// Explorer relay management with two columns:
//   left  = clients with an INACTIVE relay
//   right = clients with an ACTIVE relay
// In the middle a "toggle" button: selected clients change sides
// (inactive -> active or active -> inactive).

import { api } from "/js/app/api.js";
import { esc, uiChoice } from "/js/app/utils.js";
import { isAdmin as userIsAdmin, state, hasGlobalPerm, hasClientPerm } from "/js/app/state.js";
// t() under an alias: in this file "t" is already taken as a local
// variable name (tenant/target/trigger/token etc.).
import { t as tr } from "/js/app/i18n.js";
import { publicBaseNow, loadPublicBase } from "/js/app/config.js";

// Options for closing a relay automatically.
const RELAY_AUTOCLOSE_BASE = [
  { label: "After 10 minutes", value: 10 },
  { label: "After 30 minutes", value: 30 },
  { label: "After 1 hour", value: 60 },
  { label: "After 2 hours", value: 120 },
];
const RELAY_UNLIMITED_OPTION = { label: "Never (stays open)", value: 0 };

// Offer "never" only if the user may set unlimited relays
// (global relay_unlimited OR c_relay_unlimited on ALL affected clients).
function relayOptionsFor(clientIds) {
  const mayUnlimited = hasGlobalPerm("relay_unlimited")
    || (clientIds.length > 0 && clientIds.every((id) => hasClientPerm(id, "c_relay_unlimited")));
  return mayUnlimited ? [...RELAY_AUTOCLOSE_BASE, RELAY_UNLIMITED_OPTION] : [...RELAY_AUTOCLOSE_BASE];
}

// Copy with a fallback (identical to the explorer): navigator.clipboard needs
// a secure context; otherwise via a temporary text field + execCommand.
function copyToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.focus(); ta.select();
    try { document.execCommand("copy") ? resolve() : reject(new Error(tr("exp_copy_fail"))); }
    catch (e) { reject(e); }
    finally { ta.remove(); }
  });
}

export function renderRelayManager(body, win) {
  let clients = [];
  const selected = new Set();   // selected client IDs
  const isAdmin = (() => { try { return userIsAdmin(); } catch { return false; } })();
  // Fetch the canonical address in the background; until then location applies.
  loadPublicBase().catch(() => {});

  // Derive the connection data from the CANONICAL address of the installation -
  // not from location. Whoever opens the dashboard internally by IP should still
  // see the address under which the network drive is really reachable here
  // (setting "Full URL" or domain/host + port).
  // The values are read again on every build of the instructions, because
  // loadPublicBase() only answers shortly after opening.
  function conn() {
    const b = publicBaseNow();
    const https = b.scheme === "https";
    const port = String(b.port || (https ? 443 : 80));
    // Standard ports do not belong in a displayed address.
    const netloc = b.netloc || (port === (https ? "443" : "80")
      ? b.host : `${b.host}:${port}`);
    return {
      https, host: b.host, port, netloc,
      davUrl: `${b.scheme}://${netloc}/dav`,
      // WebDAV notation for Windows: host@port, NOT host:port
      // (with a colon Windows tries SMB -> error 67).
      winPath: https ? `\\\\${b.host}@SSL@${port}\\dav`
                     : `\\\\${b.host}@${port}\\dav`,
      linuxUrl: `${https ? "davs" : "dav"}://${netloc}/dav`,
    };
  }

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div style="padding:12px 14px;border-bottom:1px solid var(--border)">
        <div style="font-size:15px;font-weight:700">🔌 ${tr("rm_title")}</div>
        <div style="color:var(--subtext);font-size:12px;margin-top:2px">
          ${tr("rm_hint")}
          ${isAdmin ? "" : `<b style="color:var(--warn,#f5a524)"> ${tr("rm_admin_only")}</b>`}
        </div>

        <details style="margin-top:8px" id="rm-guide">
          <summary style="cursor:pointer;color:var(--accent);font-size:12.5px;user-select:none">
            📄 Show connection instructions
          </summary>
          <div id="rm-guide-body" style="margin-top:10px"></div>
        </details>
      </div>

      <div style="flex:1;display:grid;grid-template-columns:1fr auto 1fr;gap:0;min-height:0">
        <!-- left: inactive -->
        <div style="display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--border)">
          <div style="padding:8px 12px;font-weight:600;color:var(--danger,#ff4d6d)">
            ● Inactive<span id="rm-count-off" style="color:var(--subtext);font-weight:400"></span>
          </div>
          <div id="rm-list-off" style="flex:1;overflow:auto;padding:6px"></div>
        </div>

        <!-- middle: toggle -->
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:0 14px">
          <button id="rm-switch" class="btn-primary" style="white-space:nowrap"
                  ${isAdmin ? "" : "disabled"}>⇄ Toggle</button>
          <div id="rm-selinfo" style="color:var(--subtext);font-size:12px;text-align:center"></div>
        </div>

        <!-- right: active -->
        <div style="display:flex;flex-direction:column;min-height:0;border-left:1px solid var(--border)">
          <div style="padding:8px 12px;font-weight:600;color:var(--online,#3ecf8e)">
            ● Active<span id="rm-count-on" style="color:var(--subtext);font-weight:400"></span>
          </div>
          <div id="rm-list-on" style="flex:1;overflow:auto;padding:6px"></div>
        </div>
      </div>
    </div>
  `;

  const listOff = body.querySelector("#rm-list-off");
  const listOn = body.querySelector("#rm-list-on");
  const countOff = body.querySelector("#rm-count-off");
  const countOn = body.querySelector("#rm-count-on");
  const selInfo = body.querySelector("#rm-selinfo");
  const switchBtn = body.querySelector("#rm-switch");

  // ---- Connection instructions: exactly the card/copy-button look of the
  //      client explorer (address, net use, login, graphical instructions). ----
  const username = (() => { try { return state.user?.username || ""; } catch { return ""; } })();

  const guideCard = (inner) =>
    `<div class="panel" style="padding:14px;margin-bottom:12px">${inner}</div>`;
  const copyField = (label, value) => `
    <div style="color:var(--subtext);font-size:13px">${label}</div>
    <div style="display:flex;gap:6px">
      <input type="text" readonly value="${esc(value)}" onclick="this.select()" style="flex:1;font-family:monospace" />
      <button class="btn" data-copy="${esc(value)}">Copy</button>
    </div>`;

  function renderGuide() {
    const gb = body.querySelector("#rm-guide-body");
    if (!gb || gb.dataset.done) return;   // build only once
    gb.dataset.done = "1";
    // Resolve only here: loadPublicBase() answers shortly after opening,
    // but the instructions are only built when expanded - by then the
    // right value is available.
    const C = conn();
    const scheme = C.https ? "https" : "http";
    const httpRoot = C.davUrl;                  // proto://host[:port]/dav
    const uncRoot = C.winPath;                  // \\\\host@[SSL@]port\\dav

    const address = guideCard(`
      <div style="font-weight:700;margin-bottom:6px">📍 ${tr("rm_one_drive")}</div>
      <div style="color:var(--subtext);font-size:13px;margin-bottom:10px">
        ${tr("exp_relay_one_desc")}
      </div>
      <div style="display:grid;grid-template-columns:auto 1fr;gap:8px 12px;align-items:center">
        ${copyField("Windows / macOS / Linux", httpRoot)}
      </div>
      <div style="color:var(--subtext);font-size:12px;margin-top:8px">
        ${tr("rm_enter_addr")}
      </div>`);

    const netUse = username ? guideCard(`
      <div style="font-weight:700;margin-bottom:6px">💽 ${tr("rm_as_drive")}</div>
      <div style="color:var(--subtext);font-size:13px;margin-bottom:8px">
        ${tr("rm_drive_hint")} ${tr("exp_relay_cmd_hint")}
      </div>
      ${copyField(tr("exp_relay_cmd"), `net use Z: ${uncRoot} /persistent:yes /user:${username} `)}
      <div style="color:var(--subtext);font-size:12px;margin-top:8px">
        ${tr("rm_letter_hint")}
        <code>${esc(uncRoot)}</code> ${tr("exp_relay_unc_hint")}
        <b>${tr("not_upper")}</b> <code>:${esc(C.port)}</code> ${tr("exp_relay_colon_warn")}
      </div>
      <div style="color:var(--subtext);font-size:12px;margin-top:6px">
        ${tr("rm_disconnect")} <code>net use Z: /delete</code>
      </div>`) : "";

    const login = guideCard(`
      <div style="font-weight:700;margin-bottom:6px">🔑 ${tr("rm_login")}</div>
      <div style="color:var(--subtext);font-size:13px;line-height:1.7">
        ${tr("exp_relay_login_desc")}
        <ul style="margin:6px 0 0;padding-left:18px">
          <li>${tr("username")}: <b>${esc(username || tr("exp_relay_your_user"))}</b></li>
          <li>${tr("Password: your own <b>network drive password</b> (Profile → Network drive password) – not your account password")}</li>
        </ul>
      </div>`);

    const mac = guideCard(`
      <div style="font-weight:700;margin-bottom:6px">🍎 macOS (Finder)</div>
      <div style="color:var(--subtext);font-size:13px;margin-bottom:8px">
        ${tr("rm_mac_hint")}
      </div>
      ${copyField(tr("rm_server_addr"), httpRoot)}`);

    const linux = guideCard(`
      <div style="font-weight:700;margin-bottom:6px">🐧 Linux</div>
      <div style="color:var(--subtext);font-size:13px;margin-bottom:8px">
        ${tr("rm_linux_hint")}
      </div>
      <div style="display:grid;gap:8px">
        ${copyField(tr("rm_fm_addr"), C.linuxUrl)}
        ${copyField(tr("rm_mount_cmd"), `sudo mount -t davfs ${httpRoot} /mnt/rmm`)}
      </div>`);

    const guide = guideCard(`
      <div style="font-weight:700;margin-bottom:6px">🪟 ${tr("rm_win_gui")}</div>
      <ol style="margin:0;padding-left:18px;color:var(--subtext);font-size:13px;line-height:1.8">
        <li>${tr("exp_relay_step1")}</li>
        <li>${tr("exp_relay_step2")}</li>
        <li>${tr("exp_relay_step3")}</li>
        <li>${tr("exp_relay_step4")}</li>
      </ol>
      <div style="color:var(--subtext);font-size:12px;margin-top:8px">
        ${tr("exp_relay_warn_colon")}
      </div>
      ${C.https ? "" : `<div style="color:var(--warn,#f5a524);font-size:12px;margin-top:8px">
        ${tr("rm_https_note")}
      </div>`}`);

    gb.innerHTML = address + netUse + login + guide + mac + linux;

    gb.querySelectorAll("[data-copy]").forEach((b) =>
      b.addEventListener("click", () =>
        copyToClipboard(b.dataset.copy).then(
          () => window.notify?.("Copied", "success"),
          () => {
            const input = b.parentElement?.querySelector("input");
            if (input) { input.focus(); input.select(); }
            window.notify?.(tr("exp_copy_manual2"), "warning");
          })));
  }

  // When the instructions are expanded, build the cards (once).
  body.querySelector("#rm-guide")?.addEventListener("toggle", (e) => {
    if (e.target.open) renderGuide();
  });

  // Resolve tenant/location names for the subtitle (if present).
  function subtitle(c) {
    const parts = [];
    const tenants = state.hierarchy?.tenants || [];
    const locations = state.hierarchy?.locations || [];
    const t = tenants.find((x) => x.id === c.tenant_id);
    const l = locations.find((x) => x.id === c.location_id);
    if (t) parts.push(t.name);
    if (l) parts.push(l.name);
    if (c.ip) parts.push(c.ip);
    return parts.join(" · ");
  }

  function clientRow(c) {
    const isSel = selected.has(c.id);
    const dot = c.online ? "var(--online,#3ecf8e)" : "var(--subtext)";
    const sub = subtitle(c);
    return `
      <div class="rm-item" data-id="${esc(c.id)}"
           style="display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;cursor:pointer;margin-bottom:4px;
                  ${isSel ? "background:var(--accent,#38bdf8);color:#04222e" : "background:var(--panel-2,#0f1626)"}">
        <span style="color:${isSel ? "#04222e" : dot}">●</span>
        <div style="min-width:0;flex:1">
          <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.hostname || c.id)}</div>
          ${sub ? `<div style="font-size:11px;opacity:.8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(sub)}</div>` : ""}
        </div>
        ${isSel ? "<span>✓</span>" : ""}
      </div>`;
  }

  function draw() {
    const off = clients.filter((c) => !c.relay_enabled)
      .sort((a, b) => (a.hostname || "").localeCompare(b.hostname || ""));
    const on = clients.filter((c) => c.relay_enabled)
      .sort((a, b) => (a.hostname || "").localeCompare(b.hostname || ""));

    listOff.innerHTML = off.map(clientRow).join("") ||
      `<div style="color:var(--subtext);padding:10px;font-size:13px">No inactive clients.</div>`;
    listOn.innerHTML = on.map(clientRow).join("") ||
      `<div style="color:var(--subtext);padding:10px;font-size:13px">No active clients.</div>`;
    countOff.textContent = `(${off.length})`;
    countOn.textContent = `(${on.length})`;

    body.querySelectorAll(".rm-item").forEach((el) =>
      el.addEventListener("click", () => {
        const id = el.dataset.id;
        if (selected.has(id)) selected.delete(id); else selected.add(id);
        draw();
      }));

    const n = selected.size;
    selInfo.textContent = n ? tr("rm_selected", { n }) : tr("u_nichts_ausgewahlt");
    if (isAdmin) switchBtn.disabled = n === 0;
  }

  async function load() {
    listOff.innerHTML = listOn.innerHTML = `<div style="color:var(--subtext);padding:10px">${tr("loading")}</div>`;
    try {
      clients = await api.getClients();
      // Limit the selection to clients that still exist
      for (const id of [...selected]) if (!clients.find((c) => c.id === id)) selected.delete(id);
      draw();
    } catch (e) {
      listOff.innerHTML = `<div style="color:var(--danger);padding:10px">${esc(e.message)}</div>`;
    }
  }

  switchBtn.addEventListener("click", async () => {
    if (!isAdmin || selected.size === 0) return;
    const ids = [...selected];

    // Which of the selected clients are switched ON (currently inactive)?
    // Only then is automatic closing relevant.
    const enabling = ids.filter((id) => {
      const c = clients.find((x) => x.id === id);
      return c && !c.relay_enabled;
    });
    let autoCloseMin = 0;
    if (enabling.length) {
      const choice = await uiChoice(
        tr("exp_relay_close_q"),
        relayOptionsFor(enabling),
        { description: enabling.length === 1 ? tr("rm_close_q_one") : tr("rm_close_q_many", { n: enabling.length }) });
      if (choice === null) return;   // cancelled -> toggle nothing
      autoCloseMin = choice;
    }

    switchBtn.disabled = true;
    let ok = 0, fail = 0;
    for (const id of ids) {
      const c = clients.find((x) => x.id === id);
      const turningOn = c && !c.relay_enabled;
      try { await api.toggleRelay(id, turningOn ? autoCloseMin : 0); ok++; }
      catch { fail++; }
    }
    selected.clear();
    window.notify?.(`Toggled: ${ok}${fail ? `, failed: ${fail}` : ""}`, fail ? "warn" : "success");
    // take other open windows along (client explorer relay tab)
    window.dispatchEvent(new CustomEvent("relay-changed", { detail: { bulk: true } }));
    await load();
    try { state.clients = clients; } catch {}
  });

  // Take over external changes (toggling in the client explorer relay tab).
  function onRelayChanged() {
    if (!document.body.contains(body)) {
      window.removeEventListener("relay-changed", onRelayChanged);
      return;
    }
    load();
  }
  window.addEventListener("relay-changed", onRelayChanged);

  load();
}
