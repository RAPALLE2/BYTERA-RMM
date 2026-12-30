// feature/clientlogins.js
// ----------------------
// Login history of ONE client: who signed in at the device, when, how
// (console, unlock, remote/RDP/SSH, cached) and from where - plus failed
// sign-ins. Data comes from GET /api/clients/<id>/logins:
//   Windows: Security event log (4624/4625), Linux: last/lastb.
// Read-only; permission "c_logins_view".
// Texts are English in the source and translated by autotrans.js.

import { api } from "../app/api.js";
import { esc } from "../app/utils.js";

const KIND_LABEL = {
  console: "🖥️ Local",
  unlock: "🔓 Unlock",
  remote: "🌐 Remote",
  cached: "💾 Cached",
};

function fmtTime(iso) {
  if (!iso) {
    return "–";
  } else {
    const d = new Date(iso);
    return isNaN(d) ? esc(iso) : esc(d.toLocaleString());
  }
}

export function renderClientLogins(body, win) {
  const { clientId } = win.props || {};
  let entries = [];
  let onlyFailed = false;
  let search = "";

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="explorer-toolbar" style="flex-wrap:wrap;gap:8px">
        <input type="text" class="cl-search" placeholder="🔍 Filter: user, source …" style="flex:1;min-width:140px" />
        <label style="color:var(--subtext);font-size:12px;display:flex;align-items:center;gap:4px">
          <input type="checkbox" class="cl-failed" /> Only failed sign-ins
        </label>
        <button class="btn cl-reload" title="Read the login history from the device again">🔄 Reload</button>
      </div>
      <div style="flex:1;overflow:auto;min-height:0">
        <table class="cl-table" style="width:100%;border-collapse:collapse;font-size:13px"></table>
      </div>
      <div class="cl-foot" style="padding:6px 10px;border-top:1px solid var(--border);font-size:12px;color:var(--subtext)"></div>
    </div>`;

  const $ = (s) => body.querySelector(s);
  const tableEl = $(".cl-table"), footEl = $(".cl-foot");

  function visible() {
    const q = search.toLowerCase();
    return entries.filter((e) => (!onlyFailed || !e.ok)
      && (!q || `${e.user} ${e.source} ${e.kind} ${e.tty || ""}`.toLowerCase().includes(q)));
  }

  function draw() {
    const list = visible();
    const th = (label) => `<th style="text-align:left;padding:8px;position:sticky;top:0;background:var(--panel);
      border-bottom:1px solid var(--border);font-weight:600;font-size:12px;color:var(--subtext);white-space:nowrap">${label}</th>`;
    let html = `<thead><tr>${th("Time")}${th("User")}${th("Result")}${th("Kind")}${th("Source")}${th("Until")}</tr></thead><tbody>`;
    if (!list.length) {
      html += `<tr><td colspan="6" style="padding:30px;text-align:center;color:var(--subtext)">
        <span>${entries.length ? "No sign-ins for this filter." : "No sign-ins recorded on this device."}</span></td></tr>`;
    } else {
      for (const e of list) {
        const until = e.end === "active" ? `<span style="color:var(--success,#3fb950)">still signed in</span>` : fmtTime(e.end);
        html += `<tr style="border-bottom:1px solid var(--border)">
          <td style="padding:6px 8px;white-space:nowrap">${fmtTime(e.time)}</td>
          <td style="padding:6px 8px;font-weight:600" data-no-i18n>${esc(e.user)}</td>
          <td style="padding:6px 8px">${e.ok ? "✅ <span>Success</span>" : `<span style="color:var(--danger)">❌ Failed</span>`}</td>
          <td style="padding:6px 8px;white-space:nowrap">${esc(KIND_LABEL[e.kind] || e.kind || "–")}</td>
          <td style="padding:6px 8px;font-family:monospace;font-size:12px" data-no-i18n>${esc(e.source || "–")}${e.tty ? ` <span style="color:var(--subtext)">(${esc(e.tty)})</span>` : ""}</td>
          <td style="padding:6px 8px;white-space:nowrap">${until}</td></tr>`;
      }
    }
    tableEl.innerHTML = html + "</tbody>";
    const failed = entries.filter((e) => !e.ok).length;
    footEl.innerHTML = `<span>${list.length} of ${rmmPlural(entries.length, "entry", "entries")}</span> · <span>${failed} failed</span>`;
  }

  async function load() {
    tableEl.innerHTML = `<tr><td style="padding:20px;color:var(--subtext)"><span>Reading the login history from the device …</span></td></tr>`;
    footEl.textContent = "";
    try {
      const res = await api.getClientLogins(clientId);
      entries = Array.isArray(res?.entries) ? res.entries : [];
      draw();
    } catch (err) {
      entries = [];
      tableEl.innerHTML = `<tr><td style="padding:20px;color:var(--danger)"><span>${esc(err.message)}</span></td></tr>`;
    }
  }

  $(".cl-search").addEventListener("input", (e) => { search = e.target.value.trim(); draw(); });
  $(".cl-failed").addEventListener("change", (e) => { onlyFailed = e.target.checked; draw(); });
  $(".cl-reload").addEventListener("click", load);

  if (clientId) {
    load();
  } else {
    tableEl.innerHTML = `<tr><td style="padding:20px;color:var(--danger)"><span>No client selected.</span></td></tr>`;
  }
}
