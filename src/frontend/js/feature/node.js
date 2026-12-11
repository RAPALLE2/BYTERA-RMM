// node.js (feature) - node management (core)
// -------------------------------------------
// A NODE is an own process next to the agent on a client. It checks Docker
// and runs node MODULES (e.g. VPN, proxy, network drives). This window exists
//   * per client  (props.clientId)  - enable/disable, Docker, modules, log
//   * as overview (without props)   - all nodes at a glance

import { api } from "../app/api.js";
import { esc, uiConfirm } from "../app/utils.js";
import { dashboardSocket } from "../app/socket.js";
import { openWindow } from "../app/windowmanager.js";

const STATE = {
  off:        { label: "not active",           color: "var(--subtext)" },
  installing: { label: "installing …",         color: "#f5a524" },
  installed:  { label: "installed",            color: "#3ecf8e" },
  removing:   { label: "removing …",           color: "#f5a524" },
  error:      { label: "Error",                color: "#ff4d6d" },
};
const MOD_STATE = { running: "active", stopped: "off", partial: "partly", "no-docker": "Docker missing", error: "Error", unknown: "?" };
const ago = (ms) => { if (!ms) return "–"; const s = Math.round((Date.now() - ms) / 1000); return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`; };
const chip = (text, color) => `<span style="font-size:11px;padding:2px 8px;border-radius:99px;border:1px solid ${color};color:${color}">${esc(text)}</span>`;

export function renderNode(body, win) {
  const clientId = win?.props?.clientId;
  if (!clientId) return renderOverview(body);
  renderDetail(body, win, clientId);
}

// ------------------------------------------------------------------ overview
async function renderOverview(body) {
  body.innerHTML = `<div style="padding:16px;height:100%;overflow:auto;box-sizing:border-box">
    <h2 style="margin:0 0 6px;font-size:18px">🧱 Nodes</h2>
    <p style="margin:0 0 14px;color:var(--subtext);font-size:12px;line-height:1.5">
      A node is an own process next to the agent. Enable it: <b>client panel → update button → “Manage node”</b>.</p>
    <div id="nv-list" style="color:var(--subtext)">Lade …</div></div>`;
  const list = body.querySelector("#nv-list");
  const draw = async () => {
    if (!body.isConnected) return;
    try {
      const { nodes } = await api.listNodes();
      list.innerHTML = nodes.length ? nodes.map((n) => {
        const s = STATE[n.state] || STATE.off;
        const dk = n.docker?.daemon ? "🐳 running" : n.docker?.installed ? "🐳 service off" : "🐳 missing";
        return `<div data-open="${esc(n.client_id)}" style="cursor:pointer;display:flex;gap:12px;align-items:center;padding:10px 12px;border:1px solid var(--border);border-radius:10px;margin-bottom:8px;background:var(--panel)">
          <span style="font-size:18px">${n.online ? "🟢" : "⚪"}</span>
          <div style="flex:1;min-width:0"><div style="color:var(--text)">${esc(n.hostname || n.client_id)}</div>
            <div style="font-size:11px;color:var(--subtext)">${esc(n.os || "")} · v${esc(n.version || "?")} · ${dk} · ${Object.keys(n.modules || {}).length} Modul(e)</div></div>
          ${chip(n.online ? "online" : s.label, n.online ? "#3ecf8e" : s.color)}</div>`;
      }).join("") : `<div>No node enabled yet.</div>`;
      list.querySelectorAll("[data-open]").forEach((el) => el.onclick = () => {
        const id = el.dataset.open, n = nodes.find((x) => x.client_id === id);
        openWindow({ key: `node-${id}`, appId: "node", title: `Node – ${n?.hostname || id}`, props: { clientId: id, clientName: n?.hostname }, w: 820, h: 680 });
      });
    } catch (e) { list.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
  };
  draw();
  const h = () => { if (!body.isConnected) dashboardSocket.off("node:update", h); else draw(); };
  dashboardSocket.on("node:update", h);
}

// ------------------------------------------------------------------ Detail
function renderDetail(body, win, clientId) {
  let st = null, avail = [], busy = false;
  body.innerHTML = `<div class="nd-root" style="padding:14px 16px;height:100%;overflow:auto;box-sizing:border-box"></div>`;
  const root = body.querySelector(".nd-root");

  async function load() {
    try {
      [st, avail] = await Promise.all([api.nodeState(clientId), api.nodeModules().then((r) => r.modules).catch(() => [])]);
    } catch (e) { root.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    draw();
    loadLog();
  }
  async function loadLog() {
    const pre = root.querySelector("#nd-log"); if (!pre) return;
    try { const { lines } = await api.nodeLogs(clientId); pre.textContent = lines.slice(-60).join("\n") || "(no entries yet)"; pre.scrollTop = pre.scrollHeight; } catch { /* never mind */ }
  }
  async function act(label, fn, okMsg) {
    if (busy) return; busy = true;
    window.notify?.(`${label} …`, "info", 4000, { tag: `node:${clientId}` });
    try { await fn(); if (okMsg) window.notify?.(okMsg, "success", 5000, { tag: `node:${clientId}` }); }
    catch (e) { window.notify?.(`${label}: ${e.message}`, "error", 12000, { tag: `node:${clientId}` }); }
    busy = false; await load();
  }

  function dockerCard() {
    const d = st.docker || {};
    if (!st.online) return `<div style="color:var(--subtext);font-size:13px">The node is offline – Docker state unknown.</div>`;
    const row = (ok, text) => `<span style="margin-right:14px;color:${ok ? "#3ecf8e" : "#ff4d6d"}">${ok ? "●" : "○"} ${text}</span>`;
    return `<div>${row(d.installed, "installed")}${row(d.daemon, `service running${d.version ? " (" + esc(d.version) + ")" : ""}`)}${row(d.compose, `Compose${d.compose_version ? " " + esc(d.compose_version) : ""}`)}</div>
      ${d.hint ? `<div style="margin-top:8px;font-size:12px;color:var(--warn,#f5a524);line-height:1.5">⚠ ${esc(d.hint)}</div>` : ""}
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
        ${d.can_install ? `<button class="btn-primary" id="nd-docker-install">🐳 Install Docker</button>` : ""}
        <button class="btn" id="nd-refresh">⟳ Check again</button></div>`;
  }

  function paramForm(m) {
    return (m.params || []).map((p) => `<label style="font-size:12px;color:var(--subtext);margin-right:10px">${esc(p.label || p.key)}
      <input data-param="${esc(p.key)}" type="${p.type === "number" ? "number" : "text"}" value="${esc(p.default ?? "")}" style="width:110px"></label>`).join("");
  }

  function modulesCard() {
    const inst = st.modules || {};
    const ids = Object.keys(inst);
    const installed = ids.length ? ids.map((id) => {
      const m = inst[id], ms = MOD_STATE[m.state] || m.state;
      const color = m.state === "running" ? "#3ecf8e" : m.state === "error" || m.state === "no-docker" ? "#ff4d6d" : "var(--subtext)";
      const acts = (avail.find((a) => a.id === id)?.actions || ["up", "down", "restart", "logs"]).filter((a) => a !== "status");
      const label = { up: "▶ Enable", down: "■ Disable", restart: "↻ Restart", logs: "📜 Log" };
      // Since node 0.3.0: OFF after installation - enable every module individually.
      const isOn = m.state === "running" || m.state === "partial";
      return `<div style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-bottom:8px;background:var(--panel)">
        <div style="display:flex;align-items:center;gap:10px"><b style="flex:1">${esc(id)} <span style="font-weight:400;color:var(--subtext);font-size:12px">v${esc(m.version || "?")}</span></b>${chip(ms, color)}</div>
        ${(m.containers || []).map((c) => `<div style="font-size:11px;color:var(--subtext);margin-top:3px">${esc(c.name || c.service)} · ${esc(c.status || c.state || "")}</div>`).join("")}
        ${!isOn ? `<div style="font-size:12px;color:#f5a524;margin-top:4px">Off – only usable on this node after “Enable”.</div>` : ""}
        <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">${acts.filter((a) => !(a === "up" && isOn) && !(a === "down" && !isOn) && !(a === "restart" && !isOn)).map((a) => `<button class="btn" data-mact="${a}" data-mid="${esc(id)}">${label[a] || a}</button>`).join("")}
          <button class="btn btn-danger" data-mrem="${esc(id)}" style="margin-left:auto">🗑 Remove</button></div>
        <pre class="nd-mlog" data-mlog="${esc(id)}" style="display:none;margin:8px 0 0;max-height:200px;overflow:auto;font-size:11px;background:var(--panel-2);padding:8px;border-radius:6px;white-space:pre-wrap"></pre></div>`;
    }).join("") : `<div style="color:var(--subtext);font-size:13px;margin-bottom:8px">No node modules installed.</div>`;
    const deployable = avail.filter((a) => !inst[a.id]);
    const add = deployable.length ? `<div style="border-top:1px solid var(--border);padding-top:10px;margin-top:6px">
      <div style="font-size:12px;color:var(--subtext);margin-bottom:6px">Install a module on this node (then enable it individually)</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end">
        <select id="nd-newmod">${deployable.map((a) => `<option value="${esc(a.id)}" ${a.active ? "" : "disabled"}>${esc(a.icon)} ${esc(a.name)}${a.active ? "" : " (module not active)"}</option>`).join("")}</select>
        <span id="nd-params"></span><button class="btn-primary" id="nd-deploy">Install</button></div></div>` : "";
    return installed + add;
  }

  function draw() {
    const s = STATE[st.state] || STATE.off;
    const on = st.state !== "off";
    root.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px">
        <h2 style="margin:0;font-size:18px">🧱 Node – ${esc(win.props.clientName || st.hostname || clientId)}</h2>
        ${chip(st.online ? "online" : s.label, st.online ? "#3ecf8e" : s.color)}
        ${st.version ? `<span style="font-size:12px;color:var(--subtext)">v${esc(st.version)}${st.update_available ? " · <b style='color:#f5a524'>Update available</b> <button class='btn btn-sm' id='nd-update' style='margin-left:6px'>Update now</button>" : ""}</span>` : ""}
        <span style="flex:1"></span>
        ${on ? `<button class="btn" id="nd-disable">Disable</button>` : `<button class="btn-primary" id="nd-enable">Enable node</button>`}
      </div>
      ${st.error ? `<div style="background:rgba(255,77,109,.1);border:1px solid #ff4d6d;border-radius:8px;padding:8px 10px;margin-bottom:12px;font-size:13px">⚠ ${esc(st.error)}</div>` : ""}
      ${!on ? `<p style="color:var(--subtext);font-size:13px;line-height:1.55;max-width:620px">The node is an own process next to the agent. When enabling, the agent loads it from the server, sets it up as a service and starts it.
        It then checks Docker (or reports that it has to be installed) and runs node modules – e.g. VPN or proxy as Docker containers.</p>` : `
      <h3 style="margin:14px 0 6px;font-size:13px">🐳 Docker</h3>${dockerCard()}
      <h3 style="margin:18px 0 6px;font-size:13px">📦 Node modules</h3>${st.online ? modulesCard() : `<div style="color:var(--subtext);font-size:13px">The node is offline.</div>`}
      <h3 style="margin:18px 0 6px;font-size:13px">📜 Log</h3>
      <pre id="nd-log" style="margin:0;max-height:180px;overflow:auto;font-size:11px;background:var(--panel-2);padding:8px;border-radius:6px;white-space:pre-wrap"></pre>`}`;
    const q = (s) => root.querySelector(s);
    q("#nd-enable")?.addEventListener("click", () => act("Enable node", () => api.nodeEnable(clientId), "Installation started"));
    q("#nd-disable")?.addEventListener("click", async () => {
      if (await uiConfirm("Disable node?", { description: "All node modules are stopped, the node process and its files are removed from the client.", okText: "Disable", danger: true }))
        act("Disable node", () => api.nodeDisable(clientId), "Node is being removed");
    });
    q("#nd-update")?.addEventListener("click", () => act("Update node", () => api.nodeUpdate(clientId), "Update requested"));
    q("#nd-refresh")?.addEventListener("click", () => act("Check again", () => api.nodeRefresh(clientId)));
    q("#nd-docker-install")?.addEventListener("click", async () => {
      if (await uiConfirm("Install Docker on the client?", { description: "The official installation script from get.docker.com is run on the client (can take a few minutes).", okText: "Install" }))
        act("Install Docker", () => api.nodeDockerInstall(clientId), "Docker installed");
    });
    root.querySelectorAll("[data-mact]").forEach((b) => b.onclick = async () => {
      const id = b.dataset.mid, a = b.dataset.mact;
      if (a === "logs") {
        try { const r = await api.nodeModuleAction(clientId, id, "logs", { lines: 100 }); const pre = root.querySelector(`[data-mlog="${id}"]`); pre.style.display = ""; pre.textContent = r.result?.log || "(empty)"; }
        catch (e) { window.notify?.(e.message, "error", 9000); }
        return;
      }
      act(`${id}: ${a}`, () => api.nodeModuleAction(clientId, id, a));
    });
    root.querySelectorAll("[data-mrem]").forEach((b) => b.onclick = async () => {
      const id = b.dataset.mrem;
      if (await uiConfirm(`Remove module “${id}” from the node?`, { okText: "Remove", danger: true })) act(`Remove ${id}`, () => api.nodeRemoveModule(clientId, id), "Removed");
    });
    const sel = q("#nd-newmod"), params = q("#nd-params");
    const showParams = () => { const m = avail.find((a) => a.id === sel.value); params.innerHTML = m ? paramForm(m) : ""; };
    if (sel) { sel.onchange = showParams; showParams(); }
    q("#nd-deploy")?.addEventListener("click", () => {
      const p = {}; root.querySelectorAll("[data-param]").forEach((i) => { p[i.dataset.param] = i.type === "number" ? Number(i.value) : i.value; });
      act(`Deploy ${sel.value}`, () => api.nodeDeploy(clientId, sel.value, p), "Deployed");
    });
  }

  const onUpdate = (p) => {
    if (!body.isConnected) { dashboardSocket.off("node:update", onUpdate); return; }
    if (p?.client_id === clientId && !busy) { st = p; draw(); loadLog(); }
  };
  dashboardSocket.on("node:update", onUpdate);
  load();
}
