// app.js (module "vdisplay") - virtual display for all agents
// ---------------------------------------------------------------------------
// Layout:  top bar   - driver package on the server (+ "Load again")
//          left      - table of all Windows/Linux agents with their live state
//          right     - details of the selected agent: state, facts, actions,
//                      progress of a running job and the full diagnosis
// "Install" / "Repair" is always offered (also while somebody is signed in).

import { getToken } from "/js/app/api.js";
import { withBackground, resolveJob } from "/js/app/bgjobs.js";
import { esc, uiConfirm } from "/js/app/utils.js";

async function call(path, opts = {}) {
  const headers = { Authorization: "Bearer " + (getToken() || "") };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts = { ...opts, body: JSON.stringify(opts.body) };
  }
  const res = await fetch(withBackground("/api/vdisplay" + path, opts.method), { ...opts, headers });
  if (!res.ok) {
    let m = res.statusText;
    try { const j = await res.json(); m = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail); } catch { /* ignore */ }
    throw new Error(m);
  }
  return resolveJob(await res.json(), opts.onJob);
}

const STATE = {
  active: { color: "#16a34a", label: "Working" },
  broken: { color: "#dc2626", label: "Defective" },
  staged: { color: "#d97706", label: "Driver only" },
  missing: { color: "#64748b", label: "Not installed" },
  unsupported: { color: "#64748b", label: "Not supported" },
};
const pill = (color, text) =>
  `<span class="vd-pill" style="--c:${color}"><i></i>${esc(text)}</span>`;

const CSS = `
.vd { display:grid; grid-template-rows:auto 1fr; height:100%; font-size:13px; }
.vd-top { display:flex; align-items:center; gap:12px; padding:10px 14px; border-bottom:1px solid var(--border); background:var(--panel-2,var(--panel)); flex-wrap:wrap; }
.vd-top .vd-title { font-weight:800; font-size:15px; }
.vd-main { display:grid; grid-template-columns:minmax(340px,1fr) minmax(360px,1.15fr); min-height:0; }
.vd-list { overflow:auto; border-right:1px solid var(--border); }
.vd-list table { width:100%; border-collapse:collapse; }
.vd-list th { position:sticky; top:0; background:var(--panel); text-align:left; font-size:11px; letter-spacing:.06em; text-transform:uppercase; color:var(--subtext); padding:8px 12px; border-bottom:1px solid var(--border); }
.vd-list td { padding:9px 12px; border-bottom:1px solid var(--border); }
.vd-list tr[data-id] { cursor:pointer; }
.vd-list tr[data-id]:hover { background:color-mix(in srgb,var(--accent) 8%,transparent); }
.vd-list tr.sel { background:color-mix(in srgb,var(--accent) 16%,transparent); }
.vd-list tr.off td { color:var(--subtext); }
.vd-pill { display:inline-flex; align-items:center; gap:6px; padding:2px 9px; border-radius:999px; font-size:12px; border:1px solid color-mix(in srgb,var(--c) 45%,transparent); background:color-mix(in srgb,var(--c) 14%,transparent); }
.vd-pill i { width:7px; height:7px; border-radius:50%; background:var(--c); }
.vd-side { overflow:auto; padding:16px 18px; display:flex; flex-direction:column; gap:12px; }
.vd-side h2 { margin:0; font-size:20px; }
.vd-facts { display:grid; grid-template-columns:auto 1fr; gap:4px 14px; font-size:12.5px; }
.vd-facts span:nth-child(odd) { color:var(--subtext); }
.vd-actions { display:flex; gap:8px; flex-wrap:wrap; }
.vd-note { padding:9px 12px; border-radius:9px; font-size:12.5px; border:1px solid var(--border); }
.vd-note.err { border-color:color-mix(in srgb,#dc2626 50%,transparent); background:color-mix(in srgb,#dc2626 10%,transparent); }
.vd-note.ok { border-color:color-mix(in srgb,#16a34a 50%,transparent); background:color-mix(in srgb,#16a34a 10%,transparent); }
.vd-note.warn { border-color:color-mix(in srgb,#d97706 50%,transparent); background:color-mix(in srgb,#d97706 10%,transparent); }
.vd-steps { margin:0; padding-left:18px; font-size:12px; line-height:1.7; }
.vd-log { white-space:pre-wrap; font:11px/1.5 ui-monospace,Consolas,monospace; max-height:240px; overflow:auto; padding:8px 10px; border-radius:8px; background:var(--panel); border:1px solid var(--border); margin:0; }
.vd-bar { height:6px; border-radius:3px; background:var(--border); overflow:hidden; }
.vd-bar b { display:block; height:100%; background:var(--accent); transition:width .3s; }
`;

export function renderVdisplay(body) {
  body.innerHTML = `<style>${CSS}</style>
    <div class="vd">
      <div class="vd-top">
        <span class="vd-title">🖵 ${esc("Virtual display")}</span>
        <span data-pkg style="color:var(--subtext)">…</span>
        <span style="flex:1"></span>
        <button class="btn btn-sm" data-reload-pkg>${esc("Load driver again")}</button>
        <button class="btn btn-sm" data-refresh>${esc("Refresh all")}</button>
      </div>
      <div class="vd-main">
        <div class="vd-list" data-list><div style="padding:16px;color:var(--subtext)">${esc("Asking the agents …")}</div></div>
        <div class="vd-side" data-side><div style="color:var(--subtext)">${esc("Choose an agent on the left.")}</div></div>
      </div>
    </div>`;
  const $ = (s) => body.querySelector(s);
  let agents = [];
  let pick = null;
  const results = {};      // client id -> last install/remove result
  const running = {};      // client id -> {action, pct, detail}

  const drawPkg = (p) => {
    if (!p) return;
    const what = p.mode === "pinned" ? `Virtual Display Driver ${p.release}`
      : p.mode === "latest" ? "Virtual Display Driver (newest release)" : `own URL`;
    $("[data-pkg]").innerHTML = p.ready
      ? `${pill("#16a34a", "Driver package ready")} <span style="margin-left:6px">${esc(what)} · ${Math.max(1, Math.round(p.bytes / 1024))} KB · ${esc((p.files || []).filter((f) => f.toLowerCase().endsWith(".inf")).map((f) => f.split("/")[0]).join(" + ") || "")}</span>`
      : p.busy ? `${pill("#d97706", "Loading driver package …")} <span style="margin-left:6px">${esc(what)}</span>`
        : `${pill("#dc2626", "No driver package")} <span style="margin-left:6px;color:var(--danger)">${esc(p.error || "")}</span>`;
    if (p.busy) setTimeout(async () => { if (body.isConnected) { try { drawPkg(await call("/package")); } catch { /* ignore */ } } }, 2500);
  };

  const rowState = (a) => {
    if (running[a.id]) return pill("#2563eb", running[a.id].action === "install" ? "Installing …" : "Removing …");
    if (!a.online) return pill("#64748b", "Offline");
    if (a.problem) return pill("#d97706", a.outdated ? "Agent outdated" : "Agent not answering");
    const s = STATE[a.status?.state];
    return s ? pill(s.color, s.label) : pill("#64748b", "?");
  };

  const drawList = () => {
    if (!agents.length) { $("[data-list]").innerHTML = `<div style="padding:16px;color:var(--subtext)">${esc("No Windows or Linux agents.")}</div>`; return; }
    $("[data-list]").innerHTML = `<table><thead><tr><th>${esc("Agent")}</th><th>${esc("System")}</th><th>${esc("State")}</th><th>${esc("Displays")}</th></tr></thead><tbody>
      ${agents.map((a) => `<tr data-id="${esc(a.id)}" class="${a.id === pick ? "sel" : ""} ${a.online ? "" : "off"}">
        <td><b>${esc(a.hostname)}</b></td>
        <td>${esc(a.kind === "windows" ? "Windows" : "Linux")}</td>
        <td>${rowState(a)}</td>
        <td>${a.status && a.status.monitors >= 0 ? a.status.monitors : "–"}</td></tr>`).join("")}
      </tbody></table>`;
    $("[data-list]").querySelectorAll("tr[data-id]").forEach((tr) => tr.addEventListener("click", () => { pick = tr.dataset.id; drawList(); drawSide(); }));
  };

  const diagHtml = (d) => {
    if (!d) return "";
    let h = "";
    if (d.steps?.length) h += `<div><b>${esc("Steps")}</b><ol class="vd-steps">${d.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></div>`;
    const lines = [];
    if (d.signature) lines.push(`Signature: ${d.signature}`);
    if (d.bind) lines.push(`Binding: ${d.bind}`);
    (d.status?.devices || []).forEach((x) => lines.push(`Device ${x.id}: ${x.present ? "present" : "left-over"}, ${x.status || "?"}${x.code ? ", code " + x.code : ""}`));
    if (d.status?.os) lines.push(`Windows ${d.status.os}, session ${d.status.session ?? "?"}, admin ${d.status.admin ? "yes" : "NO"}`);
    if (lines.length) h += `<div><b>${esc("Diagnosis")}</b><pre class="vd-log">${esc(lines.join("\n"))}</pre></div>`;
    if (d.setupapi) h += `<div><b>${esc("Windows installation log (setupapi.dev.log)")}</b><pre class="vd-log">${esc(d.setupapi)}</pre></div>`;
    return h;
  };

  const drawSide = () => {
    const a = agents.find((x) => x.id === pick);
    if (!a) { $("[data-side]").innerHTML = `<div style="color:var(--subtext)">${esc("Choose an agent on the left.")}</div>`; return; }
    const st = a.status;
    const run = running[a.id];
    const res = results[a.id];
    const there = st && ["active", "broken", "staged"].includes(st.state);
    const facts = [];
    if (st) {
      facts.push(["State", st.detail || ""]);
      if (st.os) facts.push([a.kind === "windows" ? "Windows" : "Kernel", st.os]);
      if (st.monitors >= 0) facts.push(["Displays", String(st.monitors)]);
      if (a.kind === "windows") facts.push(["Admin rights", st.admin ? "yes" : "NO"]);
      if (st.packages?.length) facts.push(["Driver store", st.packages.join(", ")]);
      if (st.devices?.length) facts.push(["Devices", st.devices.map((d) => `${d.id}${d.code ? " (code " + d.code + ")" : ""}`).join(", ")]);
    }
    $("[data-side]").innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap"><h2>${esc(a.hostname)}</h2>${rowState(a)}</div>
      ${!a.online ? `<div class="vd-note">${esc("The agent is offline.")}</div>` : ""}
      ${a.problem ? `<div class="vd-note warn">${esc(a.problem)}</div>` : ""}
      ${st?.warning ? `<div class="vd-note warn">${esc(st.warning)}</div>` : ""}
      ${facts.length ? `<div class="vd-facts">${facts.map(([k, v]) => `<span>${esc(k)}</span><span>${esc(v)}</span>`).join("")}</div>` : ""}
      ${a.online && !a.outdated ? `<div class="vd-actions">
        <button class="btn-primary btn-sm" data-act="install" ${run ? "disabled" : ""}>${esc(there ? "Repair / install again" : "Install")}</button>
        ${there ? `<button class="btn btn-sm btn-danger" data-act="remove" ${run ? "disabled" : ""}>${esc("Remove")}</button>` : ""}
        <button class="btn btn-sm" data-act="refresh" ${run ? "disabled" : ""}>${esc("Check again")}</button>
      </div>` : ""}
      ${run ? `<div><div style="font-size:12px;margin-bottom:4px">⏳ ${esc(run.detail || "working …")}</div><div class="vd-bar"><b style="width:${Math.max(4, run.pct || 0)}%"></b></div></div>` : ""}
      ${res ? `<div class="vd-note ${res.ok ? "ok" : "err"}">${res.ok ? "✓ " : "✗ "}${esc(res.ok ? (res.detail || "Done.") : (res.error || "Failed."))}
        ${res.need_force ? `<div style="margin-top:6px"><button class="btn btn-sm" data-act="force">${esc("Install anyway")}</button></div>` : ""}</div>
        ${diagHtml(res.diagnosis)}` : ""}
      <div style="color:var(--subtext);font-size:12px;line-height:1.6;margin-top:auto">
        ${esc("Windows: the signed open-source Virtual Display Driver (Root\\MttVDD). Linux: Xorg dummy driver (X11). Installing works at any time – signed-in users then see an additional monitor.")}
      </div>`;
    $("[data-side]").querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => act(a, b.dataset.act)));
  };

  const refreshOne = async (a) => {
    try { a.status = await call(`/agents/${encodeURIComponent(a.id)}`); a.problem = ""; a.outdated = false; } catch (e) { a.problem = e.message; a.outdated = /too old/.test(e.message); }
    drawList(); drawSide();
  };

  const act = async (a, what) => {
    if (what === "refresh") return refreshOne(a);
    if (what === "remove" && !(await uiConfirm(`Remove the virtual display on ${a.hostname}?`, { okText: "Remove", danger: true }))) return;
    const action = what === "remove" ? "remove" : "install";
    running[a.id] = { action, pct: 0, detail: "" };
    delete results[a.id];
    drawList(); drawSide();
    try {
      const r = await call(`/agents/${encodeURIComponent(a.id)}/${action}`, {
        method: "POST", body: action === "install" ? { force: what === "force" } : {},
        onJob: (j) => { running[a.id] = { action, pct: j?.pct || 0, detail: j?.detail || "" }; if (pick === a.id) drawSide(); },
      });
      results[a.id] = r;
      if (r?.state) a.status = r.state;
    } catch (e) {
      results[a.id] = { ok: false, error: e.message };
    }
    delete running[a.id];
    drawList(); drawSide();
    if (!results[a.id]?.state) refreshOne(a);
  };

  const loadAll = async () => {
    $("[data-list]").innerHTML = `<div style="padding:16px;color:var(--subtext)">${esc("Asking the agents …")}</div>`;
    try {
      const d = await call("/fleet");
      agents = d.agents || [];
      drawPkg(d.package);
      if (!pick || !agents.some((a) => a.id === pick)) pick = (agents.find((a) => a.online) || agents[0])?.id || null;
      drawList(); drawSide();
    } catch (e) {
      $("[data-list]").innerHTML = `<div style="padding:16px;color:var(--danger)">${esc(e.message)}</div>`;
    }
  };

  $("[data-refresh]").addEventListener("click", loadAll);
  $("[data-reload-pkg]").addEventListener("click", async (ev) => {
    ev.target.disabled = true;
    try { drawPkg(await call("/package/reload", { method: "POST" })); } catch (e) { window.notify?.(e.message, "error"); }
    ev.target.disabled = false;
  });
  loadAll();
}
