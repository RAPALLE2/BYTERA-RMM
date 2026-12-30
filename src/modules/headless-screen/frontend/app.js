// app.js (module "headless-screen") - manage the virtual display per agent
// ---------------------------------------------------------------------------
// For headless Windows (server/VM without a monitor): installs a virtual
// display driver so there is a desktop to capture at all.
// The server holds the driver package; the installation runs on the
// respective agent (as SYSTEM). The multi-user choice itself lives in the
// remote screen window (appears automatically with several users).

import { getToken } from "/js/app/api.js";
import { state } from "/js/app/state.js";
import { esc, uiConfirm } from "/js/app/utils.js";
import { dashboardSocket } from "/js/app/socket.js";

async function hq(path) {
  const res = await fetch("/api/headless-screen" + path, {
    headers: { Authorization: "Bearer " + (getToken() || "") },
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || res.statusText);
  return res.json();
}

const winOnline = (c) => c.online && (c.platform || "").toLowerCase().includes("win");
// Windows: Virtual Display Driver (IDD) · Linux: Xorg dummy driver (X11)
const vdSupported = (c) => /win|linux/.test((c.platform || "").toLowerCase());

export function renderHeadless(body) {
  body.innerHTML = `
    <div style="padding:14px 16px;font-size:13px;display:flex;flex-direction:column;gap:12px;height:100%;overflow:auto">
      <div data-pkg></div>
      <div>
        <div style="font-weight:600;margin-bottom:4px">Choose an agent (Windows or Linux)</div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <select data-client style="min-width:260px"></select>
          <button class="btn" data-refresh>Get status</button>
        </div>
      </div>
      <div data-status style="border:1px solid var(--border);border-radius:10px;padding:12px;min-height:60px">
        <span style="color:var(--subtext)">Please choose an agent.</span>
      </div>
      <div style="color:var(--subtext);font-size:12px;line-height:1.6">
        The virtual display gives a device without a monitor a screen to capture. It can be installed
        at any time – also while somebody is signed in; signed-in users then see it as an additional monitor.
        Windows: open-source “Virtual Display Driver” (signed, Root\\MttVDD).
        Linux: Xorg “dummy” driver (X11 only, takes effect after restarting the display manager). If somebody is signed in
        (also via RDP), the remote screen works without a driver. If several users are signed in,
        the remote screen window asks automatically whose session to connect.
      </div>
    </div>`;

  const sel = body.querySelector("[data-client]");
  const statusBox = body.querySelector("[data-status]");

  const fill = () => {
    const prev = sel.value;
    const list = [...(state.clients || [])].sort((a, b) => (a.hostname || "").localeCompare(b.hostname || ""));
    sel.innerHTML = list.map((c) => {
      const win = vdSupported(c);
      const tag = win ? (c.online ? "" : " (offline)") : " (not supported)";
      return `<option value="${esc(c.id)}" ${win && c.online ? "" : "disabled"}>${esc(c.hostname)}${tag}</option>`;
    }).join("") || `<option value="">No agents</option>`;
    if (prev) sel.value = prev;
  };
  fill();

  drawPkg(body.querySelector("[data-pkg]"));

  const draw = (st) => {
    const cid = sel.value;
    const c = state.clients?.find((x) => x.id === cid);
    if (!cid || !c) { statusBox.innerHTML = `<span style="color:var(--subtext)">No agent chosen.</span>`; return; }
    if (!st) { statusBox.innerHTML = `<span style="color:var(--subtext)">⏳ Asking ${esc(c.hostname)} …</span>`; return; }
    if (st.supported === false) {
      statusBox.innerHTML = `<b>${esc(c.hostname)}</b><div style="color:var(--subtext);margin-top:4px">${esc(st.error || "The virtual display is only supported on Windows and Linux (X11).")}</div>`;
      return;
    }
    const working = st.active;
    const broken = st.present && !st.active;
    const staged = st.installed && !st.present;
    const badge = working
      ? `<span style="color:var(--online,#16a34a)">● active</span>`
      : broken
        ? `<span style="color:var(--danger,#dc2626)">● display device present, but not working</span>`
        : staged
          ? `<span style="color:var(--warn,#d97706)">● driver in the driver store, no display device</span>`
          : `<span style="color:var(--subtext)">○ not installed</span>`;
    const canRemove = st.installed || st.present;
    // New agents report "admin" (Windows) or "package" (Linux) - older ones guessed by name.
    const oldAgent = !("admin" in st) && !("package" in st);
    statusBox.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <b>${esc(c.hostname)}</b> ${badge}
        ${typeof st.monitors === "number" ? `<span style="color:var(--subtext);font-size:12px">Displays: ${st.monitors}</span>` : ""}
        <span style="flex:1"></span>
        <button class="btn-primary btn-sm" data-install>${canRemove ? "Repair / reinstall" : "Install virtual display"}</button>
        ${canRemove ? `<button class="btn btn-sm btn-danger" data-remove>Remove</button>` : ""}
      </div>
      ${oldAgent ? `<div style="color:var(--warn,#d97706);font-size:12px;margin-top:8px">⚠ ${esc("This agent is outdated - the status shown may be wrong. Update the agent of this device first (client panel → Update agent).")}</div>` : ""}
      ${st.error ? `<div style="color:var(--danger);font-size:12px;margin-top:8px">${esc(st.error)}</div>` : ""}
      ${Array.isArray(st.devices) && st.devices.length ? `<div style="color:var(--subtext);font-size:11px;margin-top:6px">${st.devices.map((d) => esc(`${d.id} · ${d.status || "?"}${d.code ? " · code " + d.code : ""}`)).join("<br>")}</div>` : ""}
      <div data-msg style="font-size:12px;margin-top:8px"></div>`;
    statusBox.querySelector("[data-install]")?.addEventListener("click", () => act("install", c));
    statusBox.querySelector("[data-remove]")?.addEventListener("click", async () => {
      if (!(await uiConfirm(`Remove the virtual display on ${c.hostname}?`, { okText: "Remove", danger: true }))) return;
      act("remove", c);
    });
  };

  const act = (action, c, force = false) => {
    const msg = statusBox.querySelector("[data-msg]");
    if (msg) msg.innerHTML = `<span style="color:var(--subtext)">⏳ ${action === "install" ? "Installing" : "Removing"} … this can take a moment.</span>`;
    statusBox.querySelectorAll("[data-install],[data-remove]").forEach((b) => { b.disabled = true; });
    dashboardSocket.emit(`vdisplay-${action}`, { clientId: c.id, username: state.user?.username || "", force });
  };

  const requestStatus = () => {
    const cid = sel.value;
    if (!cid) return;
    draw(null);
    dashboardSocket.emit("vdisplay-status", { clientId: cid, username: state.user?.username || "" });
  };

  const onStatus = (d) => { if (d?.id === sel.value) draw(d); };
  const onResult = (d) => {
    if (d?.id !== sel.value) return;
    const msg = statusBox.querySelector("[data-msg]");
    if (d.supported !== undefined) draw(d);             // the result carries the fresh state
    const box = statusBox.querySelector("[data-msg]");
    if (!box) return;
    box.innerHTML = d.ok
      ? `<span style="color:var(--online,#16a34a)">✓ ${esc(d.detail || "Done.")}</span>`
      : `<span style="color:var(--danger)">${esc(d.error || "Failed.")}</span>
         ${d.need_force ? `<div style="margin-top:6px"><button class="btn btn-sm" data-force>Install anyway</button></div>` : ""}`;
    box.querySelector("[data-force]")?.addEventListener("click", () => {
      const c = state.clients?.find((x) => x.id === sel.value);
      if (c) act("install", c, true);
    });
  };
  dashboardSocket.on("vdisplay-status", onStatus);
  dashboardSocket.on("vdisplay-result", onResult);

  sel.addEventListener("change", requestStatus);
  body.querySelector("[data-refresh]").addEventListener("click", requestStatus);
  if (sel.value) requestStatus();

  // Clean up when the window closes
  const mo = new MutationObserver(() => {
    if (!body.isConnected) {
      dashboardSocket.off("vdisplay-status", onStatus);
      dashboardSocket.off("vdisplay-result", onResult);
      mo.disconnect();
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });
}

async function drawPkg(host) {
  let st;
  try { st = await hq("/status"); } catch (e) { host.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
  const ok = st.custom_url || st.have_local;
  host.innerHTML = `<div style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;background:var(--panel-2)">
    ${ok
      ? `✅ Driver package ready${st.custom_url ? " (own source)" : st.mode === "pinned" ? ` (Virtual Display Driver ${esc(st.pinned_tag || "")}, x64 + ARM64)` : " (newest release of the Virtual Display Driver)"}.`
      : st.downloading
        ? `⏳ Downloading the display driver … (reload the status in a moment)`
        : st.auto_default
          ? `⏳ On enabling, the open-source, signed default driver is loaded automatically – nothing else needed. If it does not arrive (no internet?), you can give an own <code>driver_url</code> in the module settings.`
          : `⚠ No driver package on the server. Give a <code>driver_url</code> (signed ZIP with INF) in the module settings or put a <code>driver.zip</code> into <code>storage/headless-screen/</code>.`}
    ${st.error ? `<div style="color:var(--danger);font-size:12px;margin-top:4px">${esc(st.error)}</div>` : ""}
  </div>`;
}
