// feature/clientusage.js
// ----------------------
// Software usage analysis of ONE device: which programs were open and for
// about how long (sampled every few minutes, app/usage_track.py). Opt-in per
// device; only program names and minutes are kept.
// GET /api/clients/<id>/usage, PUT .../usage/config, POST .../usage/sample,
// DELETE .../usage - permission "c_usage". Texts are English, autotrans
// translates them.

import { api } from "../app/api.js";
import { esc, uiConfirm } from "../app/utils.js";

const tr = (s) => (window.__rmmTranslate ? window.__rmmTranslate(s) : s);

const RANGES = [[1, "Today"], [7, "7 days"], [30, "30 days"], [90, "90 days"]];

function fmtMin(m) {
  m = Math.round(m || 0);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${String(m % 60).padStart(2, "0")} min`;
}

function fmtWhen(ts) {
  return ts ? new Date(ts * 1000).toLocaleString() : "—";
}

export function renderClientUsage(body, win) {
  win.props = win.props || {};
  const { clientId } = win.props;
  let days = 7;
  let info = null;
  let filter = "";

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%;padding:12px 14px;gap:10px;overflow:auto">
      <div class="us-config"></div>
      <div class="us-msg" style="font-size:12px;min-height:14px"></div>
      <div class="us-main"></div>
    </div>`;
  const cfgEl = body.querySelector(".us-config");
  const msgEl = body.querySelector(".us-msg");
  const mainEl = body.querySelector(".us-main");

  function msg(text, bad = false) {
    msgEl.textContent = text || "";
    msgEl.style.color = bad ? "var(--danger)" : "var(--subtext)";
  }

  function drawConfig() {
    const c = info.config;
    cfgEl.innerHTML = `
      <div class="panel" style="display:flex;flex-direction:column;gap:8px">
        <label style="display:flex;gap:8px;align-items:center;font-weight:600">
          <input type="checkbox" class="us-on" ${c.enabled ? "checked" : ""} /> Record which programs are open on this device
        </label>
        <div style="font-size:12px;color:var(--subtext);line-height:1.5">
          Every few minutes the open programs of the signed-in users are read. Only the program name and the minutes per day are kept - no window titles, no content, no user names. Inform the users of the device before switching this on.
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;font-size:13px">
          <label>Check every <select class="us-int">${info.intervals.map((v) => `<option value="${v}" ${v === c.interval ? "selected" : ""}>${v} min</option>`).join("")}</select></label>
          <label>Keep data for <select class="us-ret">${info.retentions.map((v) => `<option value="${v}" ${v === c.retention ? "selected" : ""}>${v} days</option>`).join("")}</select></label>
          <button class="btn btn-sm btn-primary us-save">💾 Save</button>
          <button class="btn btn-sm us-now" ${c.enabled && info.online ? "" : "disabled"} title="Read the open programs now">🔄 Check now</button>
          <button class="btn btn-sm btn-danger us-clear">🗑️ Delete data</button>
        </div>
      </div>`;
    cfgEl.querySelector(".us-save").addEventListener("click", async (ev) => {
      ev.target.disabled = true;
      try {
        info = await api.setUsageConfig(clientId, {
          enabled: cfgEl.querySelector(".us-on").checked,
          interval: +cfgEl.querySelector(".us-int").value,
          retention: +cfgEl.querySelector(".us-ret").value,
        });
        msg("Saved.");
        await load();
      } catch (e) { msg(e.message, true); ev.target.disabled = false; }
    });
    cfgEl.querySelector(".us-now").addEventListener("click", async (ev) => {
      ev.target.disabled = true;
      msg("Reading the open programs…");
      try {
        await api.sampleUsage(clientId);
        msg("Done.");
        await load();
      } catch (e) { msg(e.message, true); ev.target.disabled = false; }
    });
    cfgEl.querySelector(".us-clear").addEventListener("click", async () => {
      if (!(await uiConfirm("Delete all recorded usage data of this device?", { okText: "Delete", danger: true }))) return;
      try {
        await api.clearUsage(clientId);
        msg("Usage data deleted.");
        await load();
      } catch (e) { msg(e.message, true); }
    });
  }

  function drawMain() {
    const progs = info.programs || [];
    const total = progs.reduce((s, p) => s + p.minutes, 0);
    const maxMin = Math.max(1, ...progs.map((p) => p.minutes));
    const maxDay = Math.max(1, ...(info.timeline || []).map((d) => d.minutes));
    const shown = filter ? progs.filter((p) => (p.prog + " " + (p.name || "")).toLowerCase().includes(filter)) : progs;
    const status = info.error
      ? `<span style="color:var(--danger)">Last check failed: <span data-no-i18n>${esc(info.error)}</span></span>`
      : `<span>Last check: ${fmtWhen(info.last_sample)}</span>`;
    mainEl.innerHTML = `
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
        ${RANGES.map(([d, l]) => `<button class="btn btn-sm us-range ${d === days ? "btn-primary" : ""}" data-d="${d}">${l}</button>`).join("")}
        <input class="us-filter" placeholder="${esc(tr("Filter…"))}" value="${esc(filter)}" style="flex:1;min-width:120px" data-no-i18n />
      </div>
      <div style="font-size:12px;color:var(--subtext);margin-bottom:8px">${status} · <span>${progs.length} programs</span> · <span>${fmtMin(total)} open in total</span></div>
      ${days > 1 ? `
        <div style="display:flex;align-items:flex-end;gap:2px;height:60px;margin-bottom:10px" title="Program minutes per day">
          ${info.timeline.map((d) => `<div title="${esc(d.day)}: ${fmtMin(d.minutes)}" style="flex:1;background:var(--accent);opacity:${d.minutes ? 0.85 : 0.15};height:${Math.max(2, d.minutes / maxDay * 100)}%;border-radius:2px 2px 0 0"></div>`).join("")}
        </div>` : ""}
      ${!progs.length
        ? `<div style="color:var(--subtext);font-size:13px">${info.config.enabled ? "No data in this period yet." : "Usage analysis is off for this device."}</div>`
        : `<table class="data-table" style="width:100%;font-size:13px">
            <thead><tr><th style="text-align:left">Program</th><th style="text-align:right">Time open</th><th style="width:30%"></th><th style="text-align:right">Days</th><th style="text-align:right">Last seen</th></tr></thead>
            <tbody>${shown.map((p) => `
              <tr>
                <td data-no-i18n><strong>${esc(p.name || p.prog)}</strong>${p.name ? `<div style="font-size:11px;color:var(--subtext)">${esc(p.prog)}</div>` : ""}</td>
                <td style="text-align:right;white-space:nowrap">${fmtMin(p.minutes)}</td>
                <td><div style="height:8px;background:var(--panel-2);border-radius:4px"><div style="height:8px;width:${p.minutes / maxMin * 100}%;background:var(--accent);border-radius:4px"></div></div></td>
                <td style="text-align:right">${p.days}</td>
                <td style="text-align:right;white-space:nowrap;font-size:12px">${fmtWhen(p.last)}</td>
              </tr>`).join("")}
            </tbody>
          </table>`}
      <div style="font-size:11px;color:var(--subtext);margin-top:8px">Times are approximate: each check counts as "open for the whole interval".</div>`;
    mainEl.querySelectorAll(".us-range").forEach((b) => b.addEventListener("click", () => { days = +b.dataset.d; load(); }));
    const f = mainEl.querySelector(".us-filter");
    f.addEventListener("input", () => {
      filter = f.value.trim().toLowerCase();
      const pos = f.selectionStart;
      drawMain();
      const nf = mainEl.querySelector(".us-filter");
      nf.focus();
      nf.setSelectionRange(pos, pos);
    });
  }

  async function load() {
    try {
      info = await api.getUsage(clientId, days);
      drawConfig();
      drawMain();
    } catch (e) {
      mainEl.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`;
    }
  }

  load();
}
