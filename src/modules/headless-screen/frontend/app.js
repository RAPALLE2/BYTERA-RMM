// app.js (module "headless-screen", version 2) - virtual display per agent
// ---------------------------------------------------------------------------
// Top:    the driver package on the server (source, state, load again).
// Below:  choose an agent -> its real state (from the agent itself) and the
//         actions. Install / reinstall is ALWAYS offered (also while somebody
//         is signed in and also when the display already works = repair);
//         remove only when something is there. Every result shows the steps
//         and - on errors - the diagnosis (device code, signature, Windows log).

import { getToken } from "/js/app/api.js";
import { withBackground, resolveJob } from "/js/app/bgjobs.js";
import { state } from "/js/app/state.js";
import { esc, uiConfirm } from "/js/app/utils.js";

async function req(path, opts = {}) {
  const headers = { Authorization: "Bearer " + (getToken() || "") };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts = { ...opts, body: JSON.stringify(opts.body) };
  }
  const res = await fetch(withBackground("/api/headless-screen" + path, opts.method), { ...opts, headers });
  if (!res.ok) {
    let m = res.statusText;
    try { const j = await res.json(); m = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail); } catch { /* ignore */ }
    throw new Error(m);
  }
  return resolveJob(await res.json(), opts.onJob);
}

const supported = (c) => /win|linux/.test((c.platform || "").toLowerCase());
const box = "border:1px solid var(--border);border-radius:10px;padding:12px 14px;background:var(--panel-2)";
const STATES = {
  active: { dot: "var(--online,#16a34a)", text: "Active – the virtual display works" },
  broken: { dot: "var(--danger,#dc2626)", text: "Display device present, but not working" },
  staged: { dot: "var(--warn,#d97706)", text: "Driver in the driver store, no display device" },
  missing: { dot: "var(--subtext)", text: "Not installed" },
  unsupported: { dot: "var(--subtext)", text: "Not supported on this system" },
};

export function renderHeadless(body) {
  body.innerHTML = `
    <div class="hs2" style="padding:14px 16px;font-size:13px;display:flex;flex-direction:column;gap:12px;height:100%;overflow:auto;box-sizing:border-box">
      <div data-pkg style="${box}">…</div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <b>${esc("Agent")}</b>
        <select data-client style="min-width:260px"></select>
        <button class="btn btn-sm" data-refresh>${esc("Get status")}</button>
      </div>
      <div data-dev style="${box};min-height:70px"><span style="color:var(--subtext)">${esc("Please choose an agent.")}</span></div>
      <div style="color:var(--subtext);font-size:12px;line-height:1.6">
        <div>${esc("The virtual display gives a device without a monitor a screen that the remote screen can capture. It can be installed at any time – also while somebody is signed in; signed-in users then see it as an additional monitor.")}</div>
        <div>${esc("Windows: open-source, signed “Virtual Display Driver” (IddCx, Root\\MttVDD). Linux: Xorg “dummy” driver (X11, active after restarting the display manager).")}</div>
      </div>
    </div>`;
  const pkgBox = body.querySelector("[data-pkg]");
  const sel = body.querySelector("[data-client]");
  const dev = body.querySelector("[data-dev]");
  let last = null;          // last state of the chosen agent
  let lastResult = null;    // last install/remove result (stays visible)
  let busy = false;

  // ---------------------------------------------------------------- package
  const drawPkg = async () => {
    let st;
    try { st = await req("/package"); } catch (e) { pkgBox.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; return; }
    const src = st.source === "pinned" ? `Virtual Display Driver ${st.tag} (${esc("standard")})`
      : st.source === "latest" ? esc("newest release of the Virtual Display Driver") : esc("own URL");
    const head = st.ready ? `✅ ${esc("Driver package ready")}`
      : st.busy ? `⏳ ${esc("Loading the driver package …")}`
        : `⚠ ${esc("No driver package on the server")}`;
    pkgBox.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <b>${head}</b>
        <span style="color:var(--subtext)">${src}${st.size ? ` · ${Math.max(1, Math.round(st.size / 1024))} KB` : ""}</span>
        <span style="flex:1"></span>
        <button class="btn btn-sm" data-refetch ${st.busy ? "disabled" : ""}>${esc("Load again")}</button>
      </div>
      ${st.files?.length ? `<div style="color:var(--subtext);font-size:11px;margin-top:6px">${st.files.map(esc).join(" · ")}</div>` : ""}
      ${st.error ? `<div style="color:var(--danger);font-size:12px;margin-top:6px">${esc(st.error)}</div>` : ""}
      <div style="color:var(--subtext);font-size:11px;margin-top:4px">${esc("Source and own URL: module settings of “Headless screen”.")}</div>`;
    pkgBox.querySelector("[data-refetch]")?.addEventListener("click", async (ev) => {
      ev.target.disabled = true;
      try { await req("/package/refetch", { method: "POST" }); } catch (e) { window.notify?.(e.message, "error"); }
      drawPkg();
    });
    if (st.busy) setTimeout(() => { if (body.isConnected) drawPkg(); }, 2500);
  };

  // ---------------------------------------------------------------- agents
  const fill = () => {
    const prev = sel.value;
    const list = [...(state.clients || [])].filter(supported)
      .sort((a, b) => (a.hostname || "").localeCompare(b.hostname || ""));
    sel.innerHTML = list.map((c) => `<option value="${esc(c.id)}" ${c.online ? "" : "disabled"}>${esc(c.hostname || c.id)}${c.online ? "" : " (offline)"}</option>`).join("")
      || `<option value="">${esc("No Windows/Linux agents")}</option>`;
    if (prev && list.some((c) => c.id === prev && c.online)) sel.value = prev;
    else { const first = list.find((c) => c.online); if (first) sel.value = first.id; }
  };

  const diag = (d) => {
    if (!d) return "";
    const parts = [];
    if (d.steps?.length) parts.push(`${esc("Steps")}:\n` + d.steps.map((s) => "• " + s).join("\n"));
    if (d.signature) parts.push(`${esc("Signature")}: ${d.signature}`);
    if (d.bind) parts.push(`${esc("Binding")}: ${d.bind}`);
    if (d.status?.devices?.length) parts.push(`${esc("Devices")}:\n` + d.status.devices.map((x) => `• ${x.id} · ${x.present ? "present" : "left-over"} · ${x.status || "?"}${x.code ? " · code " + x.code : ""}`).join("\n"));
    if (d.status?.os) parts.push(`Windows ${d.status.os}`);
    if (d.setupapi) parts.push(`setupapi.dev.log:\n${d.setupapi}`);
    if (!parts.length) return "";
    return `<details style="margin-top:8px" ${d.setupapi ? "open" : ""}><summary style="cursor:pointer;color:var(--subtext);font-size:12px">${esc("Details / diagnosis")}</summary>
      <pre style="white-space:pre-wrap;font-size:11px;max-height:260px;overflow:auto;margin:6px 0 0;padding:8px;border-radius:8px;background:var(--panel);border:1px solid var(--border)">${esc(parts.join("\n\n"))}</pre></details>`;
  };

  const drawDev = (msg) => {
    const c = state.clients?.find((x) => x.id === sel.value);
    if (!c) { dev.innerHTML = `<span style="color:var(--subtext)">${esc("Please choose an agent.")}</span>`; return; }
    const st = last;
    const s = STATES[st?.state] || null;
    const canRemove = st && ["active", "broken", "staged"].includes(st.state);
    const installLabel = st && st.state !== "missing" ? "Reinstall / repair" : "Install virtual display";
    const facts = [];
    if (st?.monitors >= 0) facts.push(`${esc("Displays")}: ${st.monitors}`);
    if (st?.os) facts.push(esc(st.platform === "linux" ? `Linux ${st.os}` : `Windows ${st.os}`));
    if (st?.platform === "windows") facts.push(st.admin ? esc("agent with admin rights") : `<span style="color:var(--danger)">${esc("agent WITHOUT admin rights")}</span>`);
    dev.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <b>${esc(c.hostname || c.id)}</b>
        ${s ? `<span style="color:${s.dot}">● ${esc(s.text)}</span>` : st === null ? `<span style="color:var(--subtext)">${esc("State unknown")}</span>` : ""}
        <span style="flex:1"></span>
        ${st?.state !== "unsupported" ? `<button class="btn-primary btn-sm" data-install ${busy ? "disabled" : ""}>${esc(installLabel)}</button>` : ""}
        ${canRemove ? `<button class="btn btn-sm btn-danger" data-remove ${busy ? "disabled" : ""}>${esc("Remove")}</button>` : ""}
      </div>
      ${facts.length ? `<div style="color:var(--subtext);font-size:12px;margin-top:6px">${facts.join(" · ")}</div>` : ""}
      ${st?.detail ? `<div style="font-size:12px;margin-top:6px">${esc(st.detail)}</div>` : ""}
      ${st?.warning ? `<div style="color:var(--warn,#d97706);font-size:12px;margin-top:6px">⚠ ${esc(st.warning)}</div>` : ""}
      ${msg ? `<div style="font-size:12px;margin-top:8px">${msg}</div>` : ""}
      ${lastResult ? `<div style="font-size:12px;margin-top:8px;color:${lastResult.ok ? "var(--online,#16a34a)" : "var(--danger)"}">${lastResult.ok ? "✓ " : "✗ "}${esc(lastResult.ok ? (lastResult.detail || "Done.") : (lastResult.error || "Failed."))}</div>
        ${lastResult.need_force ? `<button class="btn btn-sm" data-force style="margin-top:6px">${esc("Install anyway")}</button>` : ""}
        ${diag(lastResult.diagnosis)}` : ""}`;
    dev.querySelector("[data-install]")?.addEventListener("click", () => run("install", false));
    dev.querySelector("[data-force]")?.addEventListener("click", () => run("install", true));
    dev.querySelector("[data-remove]")?.addEventListener("click", async () => {
      if (!(await uiConfirm(`Remove the virtual display on ${c.hostname || c.id}?`, { okText: "Remove", danger: true }))) return;
      run("remove", false);
    });
  };

  const load = async () => {
    if (!sel.value) { last = null; drawDev(); return; }
    last = null;
    drawDev(`<span style="color:var(--subtext)">⏳ ${esc("asking the agent …")}</span>`);
    try { last = await req(`/device/${encodeURIComponent(sel.value)}`); drawDev(); } catch (e) { last = null; drawDev(`<span style="color:var(--danger)">${esc(e.message)}</span>`); }
  };

  const run = async (action, force) => {
    if (busy || !sel.value) return;
    busy = true;
    lastResult = null;
    drawDev(`<span style="color:var(--subtext)">⏳ ${esc(action === "install" ? "Installing … this can take a minute." : "Removing …")}</span>`);
    const onJob = (j) => {
      const d = j?.detail;
      if (!d) return;
      const pct = typeof j.pct === "number" && j.pct > 0 ? ` (${Math.round(j.pct)} %)` : "";
      const m = dev.querySelector("[data-run]");
      if (m) m.textContent = `⏳ ${d}${pct}`;
      else drawDev(`<span data-run style="color:var(--subtext)">⏳ ${esc(d)}${pct}</span>`);
    };
    try {
      lastResult = await req(`/device/${encodeURIComponent(sel.value)}/${action}`,
        { method: "POST", body: action === "install" ? { force } : {}, onJob });
      if (lastResult?.state) last = lastResult.state;
    } catch (e) {
      lastResult = { ok: false, error: e.message };
    }
    busy = false;
    drawDev();
    if (!lastResult?.state) load();
  };

  sel.addEventListener("change", () => { lastResult = null; load(); });
  body.querySelector("[data-refresh]").addEventListener("click", () => { lastResult = null; load(); });
  fill();
  drawPkg();
  load();
}
