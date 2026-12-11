// remote.js (module "client") - open RDP / VNC / SSH / terminal from the dashboard externally
// ----------------------------------------------------------------------------------------
// If the dashboard runs in the window of the client app (from 1.4: "#client-app=<version>" or the
// Android bridge window.RMM.launch), this module takes over the panel buttons
//   "Terminal"       -> SSH client OR RMM terminal in its own app window
//   "Remote screen"  -> Remote Desktop (RDP) OR VNC viewer
// and lets the app start the matching software locally (stable, secure connection).
// In the normal browser everything stays as it is (web variant).
//
// Target: local IP + default port | own address/port | via RMM (Cloudflare tunnel ->
// backend -> agent; lifetime: until end of use / minutes / permanent) | RMM gateway.
// Flow: POST /api/client/launch -> launch ticket -> bytera-rmm://launch?s=…&t=…
//         (the app redeems the ticket with ITS login: foreign pages cannot start anything)
// Profile: "external by default / in the browser / ask every time" (GET/PUT /api/client/prefs).

import { getToken } from "/js/app/api.js";
import { withBackground, resolveJob } from "/js/app/bgjobs.js";
import { esc, uiConfirm, modalFromHtml } from "/js/app/utils.js";

const PROTO = {
  rdp: { label: "Remotedesktop (RDP)", port: 3389 },
  vnc: { label: "VNC", port: 5900 },
  ssh: { label: "SSH-Client", port: 22 },
  shell: { label: "RMM terminal in its own window" },
};
const LIFE = [["session", "Until end of use"], ["10", "10 minutes"], ["30", "30 minutes"], ["60", "1 hour"],
              ["120", "2 hours"], ["0", "Permanent"]];
let _mode = null;          // web | external | ask (profile)

async function creq(path, opts = {}) {
  const headers = { Authorization: "Bearer " + (getToken() || "") };
  if (opts.body !== undefined) { headers["Content-Type"] = "application/json"; opts = { ...opts, body: JSON.stringify(opts.body) }; }
  const res = await fetch(withBackground("/api/client" + path, opts.method), { ...opts, headers });   // Backend-Job, s. bgjobs.js
  if (!res.ok) {
    let msg = res.statusText;
    try { const j = await res.json(); msg = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail); } catch { /* never mind */ }
    throw new Error(msg);
  }
  return resolveJob(await res.json());
}

// ------------------------------------------------------------------ environment
export function clientAppKind() {
  if (window.RMM && typeof window.RMM.launch === "function") return "android";
  try { if (localStorage.getItem("rmm_client_app")) return "desktop"; } catch { /* never mind */ }
  return null;
}

// New Android app (from tunnel support on) reports itself with RMM.features().
function androidTunnel() {
  try { return typeof window.RMM?.features === "function" && (window.RMM.features() & 1) === 1; } catch { return false; }
}

// In the NORMAL browser: is the PC app installed on this computer? (Marker after the first
// successful start or via the checkbox in the profile.) Then RDP/SSH/VNC open the app directly here too –
// the link bytera-rmm:// is registered system-wide.
export function hasPcApp() {
  try { return localStorage.getItem("rmm_has_pc_app") === "1"; } catch { return false; }
}
export function setPcApp(on) {
  try { on ? localStorage.setItem("rmm_has_pc_app", "1") : localStorage.removeItem("rmm_has_pc_app"); } catch { /* never mind */ }
}
const isMobile = () => /Android|iPhone|iPad/i.test(navigator.userAgent);

export async function loadOpenMode() {
  try { _mode = (await creq("/prefs")).open_mode; } catch { _mode = _mode || "external"; }
  return _mode;
}

// ------------------------------------------------------------------ panel takeover
// Returns true = done (no browser window). Shift/Alt click always opens the selection.
export function actionHandler(action, client, ev) {
  if (action !== "terminal" && action !== "vnc") return false;
  if (!clientAppKind() && !hasPcApp()) return false;
  if (_mode === null) loadOpenMode();
  const mode = _mode || "external";
  const force = ev && (ev.shiftKey || ev.altKey);
  if (mode === "web" && !force) return false;
  openExternal(action, client, { ask: mode === "ask" || force });
  return true;
}

const kindKey = (cid, action) => `rmm_ext_kind:${cid}:${action}`;

export async function openInPcApp(client) {
  // own panel button: always show the RDP/VNC or SSH selection
  dialog("all", client, null);
}

async function openExternal(action, client, { ask }) {
  const remembered = (() => { try { return localStorage.getItem(kindKey(client.id, action)); } catch { return null; } })();
  if (!ask && remembered === "shell") return launch(client, { protocol: "shell" });
  if (!ask && remembered && remembered !== "shell") {
    try {
      const info = await creq(`/targets/${encodeURIComponent(client.id)}?protocol=${remembered}`);
      if (info.has_saved_default) {
        window.notify?.(`Opening ${PROTO[remembered].label} for ${client.hostname} … (change target: Shift+click)`, "info", 4500);
        return launch(client, { protocol: remembered, ...info.default });
      }
    } catch { /* -> selection */ }
  }
  dialog(action, client, remembered);
}

// Open a bytera-rmm:// link. In the normal browser check whether the app really started
// (the window then loses the focus); otherwise a hint with download.
export function openAppLink(url, ticket) {
  if (clientAppKind() === "android") { window.RMM.launch(ticket); return; }
  let left = false;
  const onBlur = () => { left = true; };
  window.addEventListener("blur", onBlur, { once: true });
  const a = document.createElement("a");
  a.href = url;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 1000);
  if (clientAppKind()) return;                        // in the app window itself: no test needed
  setTimeout(() => {
    window.removeEventListener("blur", onBlur);
    if (left || document.hidden) { setPcApp(true); return; }
    window.notify?.("The PC app did not report back. Is it installed and signed in? "
      + "Download: Profile → Client app & devices. (The first time, the browser asks whether it may open the link.)", "warn", 15000);
  }, 2500);
}

async function launch(client, params, remember = false) {
  const res = await creq("/launch", { method: "POST", body: { client_id: client.id, remember, ...params } });
  openAppLink(res.url, res.ticket);
}

// VPN: get your own remote access tunnel (user + agent); the app sets it up before connecting
async function vpnQuick(client) {
  const res = await fetch("/api/vpn/quick", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (getToken() || "") },
    body: JSON.stringify({ client_id: client.id }) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.detail || `VPN: error ${res.status}`);
  return d;
}
const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip || "");

// ------------------------------------------------------------------ selection
async function dialog(action, client, remembered) {
  let vpnOn = false;
  try { vpnOn = (await import("/js/app/modules.js")).isModuleOn("vpn"); } catch { /* never mind */ }
  const kinds = action === "terminal" ? ["ssh", "shell"] : action === "all" ? ["rdp", "vnc", "ssh", "shell"] : ["rdp", "vnc"];
  let kind = kinds.includes(remembered) ? remembered : kinds[0];
  const ov = modalFromHtml(`<b style="font-size:15px">${action === "terminal" ? "Terminal" : action === "all" ? "Open in PC app" : "Remote screen"} – ${esc(client.hostname)}</b>
    <div style="color:var(--subtext);font-size:12px;margin:2px 0 10px">Opened locally with the client app.</div>
    <div class="tab-bar" style="margin-bottom:10px" data-kinds>
      ${kinds.map((k) => `<button class="tab-btn" data-kind="${k}">${PROTO[k].label}</button>`).join("")}</div>
    <div data-body></div>
    <label style="display:flex;gap:8px;align-items:center;margin-top:10px;cursor:pointer;font-size:12.5px;color:var(--subtext)">
      <input type="checkbox" data-remember> Remember for this device and open directly from now on</label>
    <div class="ui-modal-foot">
      <button class="btn" data-web style="margin-right:auto">Open in the browser</button>
      <button class="btn" data-x>Cancel</button><button class="btn-primary" data-ok>Open</button>
    </div>`, { width: 500 });
  const $ = (s) => ov.querySelector(s);
  const close = () => ov.remove();
  $("[data-x]").addEventListener("click", close);
  ov.addEventListener("click", (e) => { if (e.target === ov) close(); });
  $("[data-web]").addEventListener("click", async () => {
    close();
    const { handleAction } = await import("/js/app/panel.js");
    handleAction(action === "all" ? (kind === "ssh" || kind === "shell" ? "terminal" : "vnc") : action, client, null, { forceWeb: true });
  });
  let info = null;
  const drawBody = async () => {
    ov.querySelectorAll("[data-kind]").forEach((b) => b.classList.toggle("active", b.dataset.kind === kind));
    const body = $("[data-body]");
    if (kind === "shell") {
      info = null;
      body.innerHTML = `<div style="color:var(--subtext);font-size:12.5px">Opens the RMM terminal (via the agent, without an open port) in its own app window.</div>`;
      return;
    }
    body.innerHTML = `<div style="color:var(--subtext)">Lade …</div>`;
    try { info = await creq(`/targets/${encodeURIComponent(client.id)}?protocol=${kind}`); }
    catch (e) { body.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    const d = info.default || {};
    const std = PROTO[kind].port;
    const opt = (v, label, extra = "", dis = false, title = "") => `<label style="display:flex;gap:8px;align-items:center;margin:4px 0;cursor:${dis ? "not-allowed" : "pointer"};opacity:${dis ? 0.55 : 1}" title="${esc(title)}">
        <input type="radio" name="tgt" value="${v}" ${d.host_mode === v ? "checked" : ""} ${dis ? "disabled" : ""}>${label}${extra}</label>`;
    body.innerHTML = `
      <div style="font-weight:600;font-size:12.5px;margin-bottom:2px">Target</div>
      ${opt("local", `Local IP <code>${esc(info.local_ip || "–")}</code>`, "", !info.local_ip, info.local_ip ? "" : "The agent reported no local IP")}
      ${opt("custom", "Own address", ` <input data-host value="${esc(d.host_mode === "custom" ? d.host : "")}" placeholder="IP or name" style="width:170px;margin-left:6px">`)}
      ${opt("tunnel", "Via RMM (Cloudflare tunnel)", "", !info.tunnel?.ok || (clientAppKind() === "android" && !androidTunnel()),
            clientAppKind() === "android" && !androidTunnel() ? "Update the Android app – tunnels from the new app version on" : info.tunnel?.reason || "")}
      ${info.gateway_available ? opt("gateway", "RMM gateway (port on the server, only for this IP)") : ""}
      ${vpnOn ? opt("vpn", "Via VPN (WireGuard tunnel to this device)", isPrivate(info.local_ip) ? ` <span style="font-size:11px;color:#3ecf8e">recommended – the device is not publicly reachable</span>` : "",
                  clientAppKind() === "android", "On Android, import the VPN file into the WireGuard app via QR code") : ""}
      ${!info.tunnel?.ok ? `<div style="font-size:11.5px;color:var(--subtext);margin:0 0 4px 23px">Tunnel: ${esc(info.tunnel?.reason || "")}</div>` : ""}
      <div data-portrow style="display:flex;gap:8px;align-items:center;margin-top:8px">
        <span style="font-weight:600;font-size:12.5px;width:70px">Port</span>
        <select data-pm><option value="standard">Standard (${std})</option><option value="custom" ${d.port_mode === "custom" ? "selected" : ""}>Custom</option></select>
        <input data-port type="number" min="1" max="65535" value="${esc(d.port || "")}" style="width:100px"></div>
      <div data-liferow style="display:flex;gap:8px;align-items:center;margin-top:8px">
        <span style="font-weight:600;font-size:12.5px;width:70px">Open for</span>
        <select data-life>${LIFE.filter(([v]) => v !== "0" || info.may_unlimited).map(([v, l]) => `<option value="${v}" ${String(d.lifetime || "session") === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
      ${kind === "ssh" ? `<div style="display:flex;gap:8px;align-items:center;margin-top:8px">
        <span style="font-weight:600;font-size:12.5px;width:70px">User</span>
        <input data-user value="${esc(d.user || "")}" placeholder="e.g. root or administrator" style="width:200px"></div>
        <div style="font-size:11.5px;color:var(--subtext);margin-top:4px">An SSH server must run on the device.</div>` : ""}
      ${(info.tunnels || []).length ? `<div style="margin-top:10px;font-size:12px"><b>Open tunnels to this device</b>
        ${info.tunnels.map((t) => `<div style="display:flex;gap:8px;align-items:center;margin-top:4px"><code>${esc(t.proto?.toUpperCase())}</code>
          <span style="flex:1;color:var(--subtext)">${t.lifetime === 0 ? "permanent" : t.lifetime === "session" ? "until end of use" : "until " + new Date(t.expires * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}${t.active ? ` · ${t.active} verbunden` : ""}</span>
          <button class="btn btn-sm btn-danger" data-closet="${esc(t.route_id)}">Close</button></div>`).join("")}</div>` : ""}`;
    if (!body.querySelector('input[name="tgt"]:checked')) {
      // Agent not public (private IP) and no Cloudflare tunnel -> offer VPN right away
      const pref = vpnOn && isPrivate(info.local_ip) && !info.tunnel?.ok ? body.querySelector('input[value="vpn"]:not([disabled])') : null;
      const first = pref || body.querySelector('input[name="tgt"]:not([disabled])');
      if (first) first.checked = true;
    }
    const sync = () => {
      const tgt = body.querySelector('input[name="tgt"]:checked')?.value;
      body.querySelector("[data-portrow]").style.display = tgt === "gateway" ? "none" : "flex";
      body.querySelector("[data-port]").style.display = body.querySelector("[data-pm]").value === "custom" ? "" : "none";
      body.querySelector("[data-liferow]").style.display = tgt === "tunnel" ? "flex" : "none";
    };
    body.querySelectorAll("input, select").forEach((el) => el.addEventListener("change", sync));
    body.querySelector("[data-host]")?.addEventListener("focus", () => { body.querySelector('input[value="custom"]').checked = true; sync(); });
    body.querySelectorAll("[data-closet]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await uiConfirm("Close the tunnel?", { okText: "Close", danger: true }))) return;
      try { await creq(`/tunnels/${b.dataset.closet}/close`, { method: "POST" }); window.notify?.("Tunnel closed", "success"); drawBody(); }
      catch (e) { window.notify?.(e.message, "error"); }
    }));
    sync();
  };
  ov.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", () => { kind = b.dataset.kind; drawBody(); }));
  drawBody();
  $("[data-ok]").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    let remember = $("[data-remember]").checked;
    let params = { protocol: kind };
    if (kind !== "shell") {
      const body = $("[data-body]");
      const tgt = body.querySelector('input[name="tgt"]:checked')?.value;
      if (!tgt) { window.notify?.("Please choose a target", "warning"); return; }
      params = { protocol: kind, host_mode: tgt, host: body.querySelector("[data-host]")?.value.trim() || "",
                 port_mode: tgt === "gateway" ? "gateway" : body.querySelector("[data-pm]").value,
                 port: parseInt(body.querySelector("[data-port]").value, 10) || null,
                 lifetime: body.querySelector("[data-life]")?.value || "session",
                 user: body.querySelector("[data-user]")?.value.trim() || "" };
    }
    btn.disabled = true;
    try {
      if (params.host_mode === "vpn") {
        window.notify?.("Preparing the VPN tunnel …", "info", 4000);
        const q = await vpnQuick(client);
        params = { ...params, host_mode: "custom", host: q.agent_ip, vpn_tunnel: q.tunnel };
        remember = false;
      }
      if (remember) {
        try { localStorage.setItem(kindKey(client.id, action === "all" ? (kind === "ssh" || kind === "shell" ? "terminal" : "vnc") : action), kind); } catch { /* never mind */ }
      }
      await launch(client, params, remember && kind !== "shell");
      close();
      window.notify?.(`${PROTO[kind].label}: the client app opens …`, "success", 3500);
    } catch (err) { window.notify?.(err.message, "error", 8000); btn.disabled = false; }
  });
}

// ------------------------------------------------------------------ profile
export async function renderOpenModePref(host) {
  const mode = await loadOpenMode();
  host.innerHTML = `
    <div style="font-weight:600;font-size:13px;margin:0 0 4px">Remote access in the client app</div>
    <div style="color:var(--subtext);font-size:12px;margin-bottom:6px">Open the terminal and remote screen of an agent – in the window of the client app and (with the checkbox below)
      in the normal browser too. In addition the agent panel has the button “🖥 Open in PC app”. Shift+click shows the selection at any time.</div>
    <select data-openmode style="max-width:420px">
      <option value="external" ${mode === "external" ? "selected" : ""}>Externally with matching software (RDP, VNC, SSH) – default</option>
      <option value="ask" ${mode === "ask" ? "selected" : ""}>Ask every time</option>
      <option value="web" ${mode === "web" ? "selected" : ""}>In the browser window (as without the app)</option>
    </select>
    <label style="display:flex;gap:8px;align-items:center;margin-top:8px;font-size:12.5px;cursor:pointer">
      <input type="checkbox" data-haspc ${hasPcApp() ? "checked" : ""}> The PC app is installed on THIS computer – open terminal/remote screen directly with the app in the normal browser too</label>`;
  host.querySelector("[data-haspc]").addEventListener("change", (e) => setPcApp(e.target.checked));
  host.querySelector("[data-openmode]").addEventListener("change", async (e) => {
    try { await creq("/prefs", { method: "PUT", body: { open_mode: e.target.value } }); _mode = e.target.value; window.notify?.("Saved", "success", 2000); }
    catch (err) { window.notify?.(err.message, "error"); }
  });
}
