// feature/clienteventlog.js
// -------------------------
// Event log of ONE client: Windows event viewer (System, Application,
// Security, Setup) or the Linux systemd journal (whole system, kernel only,
// auth). Data comes from GET /api/clients/<id>/eventlog - read on demand by
// the agent's normal command execution, so no agent update is needed.
// Read-only; permission "c_eventlog_view".
// Texts are English in the source and translated by autotrans.js.

import { api } from "../app/api.js";
import { esc } from "../app/utils.js";
import { registerCleanup } from "../app/windowmanager.js";

const LEVEL_STYLE = {
  critical: ["⛔", "var(--danger)", "Critical"],
  error: ["❌", "var(--danger)", "Error"],
  warning: ["⚠️", "var(--warning,#d29922)", "Warning"],
  info: ["ℹ️", "var(--subtext)", "Information"],
  verbose: ["·", "var(--subtext)", "Verbose"],
};
const LOG_LABEL = {
  System: "System", Application: "Application", Security: "Security", Setup: "Setup",
  system: "Whole system", kernel: "Kernel", auth: "Authentication",
};

function fmtTime(iso) {
  if (!iso) {
    return "–";
  } else {
    const d = new Date(iso);
    return isNaN(d) ? esc(iso) : esc(d.toLocaleString());
  }
}

export function renderClientEventlog(body, win) {
  const { clientId } = win.props || {};
  let entries = [];
  let search = "";
  let loading = false;
  let openRow = -1;
  let timer = null;

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="explorer-toolbar" style="flex-wrap:wrap;gap:8px;align-items:center">
        <select class="ev-log" title="Which log"></select>
        <select class="ev-level" title="Minimum severity">
          <option value="error">❌ Errors</option>
          <option value="warning" selected>⚠️ Warnings and errors</option>
          <option value="all">ℹ️ Everything</option>
        </select>
        <select class="ev-hours" title="Time range">
          <option value="1">1 h</option>
          <option value="24" selected>24 h</option>
          <option value="168">7 days</option>
          <option value="720">30 days</option>
        </select>
        <input type="search" class="ev-search" placeholder="🔍 Filter: source, message, ID …" style="flex:1;min-width:140px" />
        <label style="color:var(--subtext);font-size:12px;display:flex;align-items:center;gap:4px" title="Read the log again every 30 seconds">
          <input type="checkbox" class="ev-live" /> Live
        </label>
        <button class="btn ev-reload" title="Read the log from the device again">🔄 Reload</button>
      </div>
      <div style="flex:1;overflow:auto;min-height:0">
        <table class="ev-table" style="width:100%;border-collapse:collapse;font-size:13px;table-layout:fixed"></table>
      </div>
      <div class="ev-foot" style="padding:6px 10px;border-top:1px solid var(--border);font-size:12px;color:var(--subtext)"></div>
    </div>`;

  const $ = (s) => body.querySelector(s);
  const tableEl = $(".ev-table"), footEl = $(".ev-foot"), logSel = $(".ev-log");

  function setLogs(list, current) {
    const have = [...logSel.options].map((o) => o.value).join(",");
    if (have !== list.join(",")) {
      logSel.innerHTML = list.map((l) => `<option value="${esc(l)}">${esc(LOG_LABEL[l] || l)}</option>`).join("");
    } else {
      // keep the options
    }
    if (current) logSel.value = current;
  }

  function visible() {
    const q = search.toLowerCase();
    return entries.filter((e) => !q || `${e.source} ${e.message} ${e.id ?? ""} ${e.level}`.toLowerCase().includes(q));
  }

  function draw() {
    const list = visible();
    const th = (label, w) => `<th style="text-align:left;padding:8px;position:sticky;top:0;background:var(--panel);
      border-bottom:1px solid var(--border);font-weight:600;font-size:12px;color:var(--subtext);white-space:nowrap;${w ? `width:${w}` : ""}">${label}</th>`;
    let html = `<thead><tr>${th("Level", "110px")}${th("Time", "170px")}${th("Source", "190px")}${th("ID", "70px")}${th("Message")}</tr></thead><tbody>`;
    if (!list.length) {
      html += `<tr><td colspan="5" style="padding:30px;text-align:center;color:var(--subtext)">
        <span>${entries.length ? "No entries for this filter." : "No entries in this time range."}</span></td></tr>`;
    } else {
      list.forEach((e, i) => {
        const [icon, color, label] = LEVEL_STYLE[e.level] || LEVEL_STYLE.info;
        const open = i === openRow;
        const msg = esc(e.message || "");
        html += `<tr class="ev-row" data-i="${i}" style="border-bottom:1px solid var(--border);cursor:pointer;vertical-align:top">
          <td style="padding:6px 8px;white-space:nowrap;color:${color}">${icon} <span>${label}</span></td>
          <td style="padding:6px 8px;white-space:nowrap">${fmtTime(e.time)}</td>
          <td style="padding:6px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" data-no-i18n title="${esc(e.source)}">${esc(e.source || "–")}</td>
          <td style="padding:6px 8px;font-family:monospace;font-size:12px" data-no-i18n>${esc(e.id ?? "")}</td>
          <td style="padding:6px 8px;${open ? "white-space:pre-wrap;word-break:break-word" : "overflow:hidden;text-overflow:ellipsis;white-space:nowrap"}" data-no-i18n>${msg}</td></tr>`;
      });
    }
    tableEl.innerHTML = html + "</tbody>";
    const errs = entries.filter((e) => e.level === "error" || e.level === "critical").length;
    footEl.innerHTML = `<span>${list.length} of ${rmmPlural(entries.length, "entry", "entries")}</span> · <span>${errs} errors</span> · <span>Click a row to show the whole message</span>`;
  }

  async function load(quiet = false) {
    if (loading || !clientId) return;
    loading = true;
    if (!quiet) {
      tableEl.innerHTML = `<tr><td style="padding:20px;color:var(--subtext)"><span>Reading the event log from the device …</span></td></tr>`;
      footEl.textContent = "";
    } else {
      // live refresh: keep the table while loading
    }
    try {
      const res = await api.getClientEventlog(clientId, {
        log: logSel.value || "", level: $(".ev-level").value, hours: $(".ev-hours").value, limit: 400,
      });
      entries = Array.isArray(res?.entries) ? res.entries : [];
      setLogs(Array.isArray(res?.logs) ? res.logs : [], res?.log);
      if (!quiet) openRow = -1;
      draw();
    } catch (err) {
      if (!quiet) {
        entries = [];
        tableEl.innerHTML = `<tr><td style="padding:20px;color:var(--danger)"><span>${esc(err.message)}</span></td></tr>`;
      } else {
        footEl.textContent = `⚠ ${err.message}`;
      }
    } finally {
      loading = false;
    }
  }

  tableEl.addEventListener("click", (ev) => {
    const row = ev.target.closest(".ev-row");
    if (!row || window.getSelection()?.toString()) return;   // allow selecting text
    const i = Number(row.dataset.i);
    openRow = openRow === i ? -1 : i;
    draw();
  });
  $(".ev-search").addEventListener("input", (e) => { search = e.target.value.trim(); openRow = -1; draw(); });
  for (const sel of [".ev-log", ".ev-level", ".ev-hours"]) $(sel).addEventListener("change", () => load());
  $(".ev-reload").addEventListener("click", () => load());
  $(".ev-live").addEventListener("change", (e) => {
    clearInterval(timer);
    timer = e.target.checked ? setInterval(() => { if (document.body.contains(body)) load(true); else clearInterval(timer); }, 30000) : null;
  });
  registerCleanup(win.key, () => clearInterval(timer));

  if (clientId) {
    load();
  } else {
    tableEl.innerHTML = `<tr><td style="padding:20px;color:var(--danger)"><span>No client selected.</span></td></tr>`;
  }
}
