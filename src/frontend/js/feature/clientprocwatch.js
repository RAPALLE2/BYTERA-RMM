// feature/clientprocwatch.js
// --------------------------
// Process watchdog of ONE device: rules "process X over CPU % / RAM MB for
// N minutes -> end it or only report it". The backend checks every minute
// (app/proc_watch.py); this window edits the rules and shows the last
// measured values and the action log.
// GET/PUT /api/clients/<id>/procwatch, POST .../procwatch/check,
// permission "c_proc_watch". Texts are English, autotrans translates them.

import { api } from "../app/api.js";
import { esc } from "../app/utils.js";

const EMPTY = { name: "", cpu: 90, mem_mb: 0, minutes: 5, action: "alert" };

export function renderClientProcWatch(body, win) {
  win.props = win.props || {};
  const { clientId } = win.props;
  let info = null;
  let rules = [];
  let dirty = false;

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%;padding:12px 14px;gap:10px;overflow:auto">
      <div style="font-size:12px;color:var(--subtext);line-height:1.5">
        A rule fires when a process stays above the CPU or RAM limit for the set time.
        CPU 100 % = all cores busy. 0 = limit not used. Names may use * and ? (e.g. java*).
      </div>
      <div class="pw-rules"></div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <button class="btn btn-sm pw-add">➕ Add rule</button>
        <button class="btn-primary pw-save" disabled>💾 Save</button>
        <button class="btn btn-sm pw-check">🔄 Measure now</button>
        <span class="pw-msg" style="font-size:12px"></span>
      </div>
      <div class="pw-matches"></div>
      <div class="pw-log"></div>
      <details style="font-size:12px;color:var(--subtext)"><summary>Protected processes (only reported, never ended)</summary>
        <div class="pw-prot" data-no-i18n style="margin-top:5px;line-height:1.6"></div></details>
    </div>`;

  const $ = (s) => body.querySelector(s);
  const msg = (html) => { $(".pw-msg").innerHTML = html; };
  const cell = "padding:4px 6px;border-bottom:1px solid var(--border)";

  function setDirty(v) {
    dirty = v;
    $(".pw-save").disabled = !v;
  }

  function drawRules() {
    if (!rules.length) {
      $(".pw-rules").innerHTML = `<div style="font-size:13px;color:var(--subtext)">No rules yet – the device is not watched.</div>`;
      return;
    }
    $(".pw-rules").innerHTML = `
      <table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead><tr style="text-align:left;color:var(--subtext)">
          <th style="${cell}">Process</th><th style="${cell}">CPU ≥ %</th><th style="${cell}">RAM ≥ MB</th>
          <th style="${cell}">for min</th><th style="${cell}">Action</th><th style="${cell}"></th></tr></thead>
        <tbody>${rules.map((r, i) => `
          <tr data-i="${i}">
            <td style="${cell}"><input data-f="name" value="${esc(r.name)}" placeholder="chrome" maxlength="80" style="width:100%" data-no-i18n /></td>
            <td style="${cell}"><input data-f="cpu" type="number" min="0" max="100" value="${r.cpu}" style="width:64px" /></td>
            <td style="${cell}"><input data-f="mem_mb" type="number" min="0" step="100" value="${r.mem_mb}" style="width:84px" /></td>
            <td style="${cell}"><input data-f="minutes" type="number" min="1" max="1440" value="${r.minutes}" style="width:58px" /></td>
            <td style="${cell}"><select data-f="action">
              <option value="alert" ${r.action === "alert" ? "selected" : ""}>🔔 Report only</option>
              <option value="kill" ${r.action === "kill" ? "selected" : ""}>🛑 End process</option></select></td>
            <td style="${cell}"><button class="btn btn-sm" data-del="${i}" title="Remove">✕</button></td>
          </tr>`).join("")}</tbody>
      </table>`;
    body.querySelectorAll(".pw-rules [data-f]").forEach((el) => el.addEventListener("input", () => {
      const r = rules[+el.closest("tr").dataset.i];
      const f = el.dataset.f;
      r[f] = (f === "name" || f === "action") ? el.value : (parseInt(el.value, 10) || 0);
      setDirty(true);
    }));
    body.querySelectorAll(".pw-rules [data-del]").forEach((b) => b.addEventListener("click", () => {
      rules.splice(+b.dataset.del, 1);
      setDirty(true);
      drawRules();
    }));
  }

  function fmtCpu(v) {
    return v == null ? "–" : `${v} %`;
  }

  function drawInfo() {
    if (!info) return;
    const m = info.matches || {};
    const blocks = (info.rules || []).map((r) => {
      const hits = m[r.id] || [];
      const rows = hits.length ? hits.map((h) => {
        const over = h.over_s > 0;
        return `<div style="display:flex;gap:10px;padding:2px 0;${over ? "color:var(--danger)" : ""}">
          <span data-no-i18n style="min-width:150px">${esc(h.name)} <span style="color:var(--subtext)">#${h.pid}</span></span>
          <span data-no-i18n style="min-width:70px">${fmtCpu(h.cpu)}</span>
          <span data-no-i18n style="min-width:80px">${h.mem_mb} MB</span>
          ${over ? `<span>over the limit for ${Math.round(h.over_s / 60)} min</span>` : ""}</div>`;
      }).join("") : `<div style="color:var(--subtext)">No matching process running.</div>`;
      return `<div style="margin-bottom:8px"><strong data-no-i18n>${esc(r.name)}</strong>${rows}</div>`;
    }).join("");
    $(".pw-matches").innerHTML = info.rules && info.rules.length ? `
      <div style="font-size:12px;color:var(--subtext);margin-bottom:5px;border-top:1px solid var(--border);padding-top:8px">
        Last measurement${info.online ? "" : " (device offline)"}</div>
      <div style="font-size:12px">${Object.keys(m).length ? blocks : `<span style="color:var(--subtext)">Not measured yet – click “Measure now” or wait a minute.</span>`}</div>` : "";
    const log = info.log || [];
    $(".pw-log").innerHTML = `
      <div style="font-size:12px;color:var(--subtext);margin-bottom:5px;border-top:1px solid var(--border);padding-top:8px">Actions of the watchdog</div>
      ${log.length ? log.map((e) => `<div style="font-size:12px;padding:3px 0;border-bottom:1px solid var(--border)">
          <span data-no-i18n style="color:var(--subtext)">${esc(new Date(e.ts * 1000).toLocaleString())}</span>
          ${e.action === "kill" ? (e.ok ? "🛑 Ended" : "❌ Could not end") : "🔔 Reported"}
          <strong data-no-i18n>${esc(e.name)}</strong> <span data-no-i18n style="color:var(--subtext)">#${e.pid} · ${fmtCpu(e.cpu)} · ${e.mem_mb} MB</span>
          ${e.error ? `<span data-no-i18n style="color:var(--subtext)">– ${esc(e.error)}</span>` : ""}</div>`).join("")
        : `<div style="font-size:12px;color:var(--subtext)">Nothing happened yet.</div>`}`;
    $(".pw-prot").textContent = (info.protected || []).join(", ");
    $(".pw-check").disabled = !info.online;
  }

  function apply(data, keepRules) {
    info = data || {};
    if (!keepRules) {
      rules = (info.rules || []).map((r) => ({ ...r }));
      setDirty(false);
      drawRules();
    }
    drawInfo();
  }

  $(".pw-add").addEventListener("click", () => {
    rules.push({ ...EMPTY });
    setDirty(true);
    drawRules();
    const inputs = body.querySelectorAll('.pw-rules [data-f="name"]');
    if (inputs.length) inputs[inputs.length - 1].focus();
  });

  $(".pw-save").addEventListener("click", async () => {
    const bad = rules.find((r) => !r.name.trim() || (!r.cpu && !r.mem_mb));
    if (bad) { msg(`<span style="color:var(--danger)">Every rule needs a process name and a CPU or RAM limit.</span>`); return; }
    $(".pw-save").disabled = true;
    try {
      const sent = rules.length;
      const data = await api.setProcWatch(clientId, rules);
      apply(data, false);
      const kept = (data.rules || []).length;
      msg(kept < sent
        ? `<span style="color:var(--warning,#d29922)">Saved – ${sent - kept} invalid rule(s) were dropped.</span>`
        : `<span style="color:var(--success,#3fb950)">✅ Saved</span>`);
    } catch (e) {
      $(".pw-save").disabled = false;
      msg(`<span style="color:var(--danger)">❌ ${esc(e.message)}</span>`);
    }
  });

  $(".pw-check").addEventListener("click", async () => {
    if (dirty) { msg(`<span style="color:var(--warning,#d29922)">Save the rules first.</span>`); return; }
    $(".pw-check").disabled = true;
    msg(`<span style="color:var(--subtext)">Measuring …</span>`);
    try {
      apply(await api.checkProcWatch(clientId), true);
      msg("");
    } catch (e) {
      msg(`<span style="color:var(--danger)">❌ ${esc(e.message)}</span>`);
    } finally {
      $(".pw-check").disabled = !(info && info.online);
    }
  });

  async function load() {
    try {
      apply(await api.getProcWatch(clientId), false);
    } catch (e) {
      $(".pw-rules").innerHTML = `<div style="color:var(--danger);font-size:13px">❌ ${esc(e.message)}</div>`;
    }
  }

  // Refresh the measured values while the window is open (rules stay as edited).
  const timer = setInterval(async () => {
    if (!body.isConnected) { clearInterval(timer); return; }
    try { apply(await api.getProcWatch(clientId), true); } catch { /* keep the last view */ }
  }, 30000);

  load();
}
