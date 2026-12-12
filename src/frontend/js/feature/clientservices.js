// feature/clientservices.js
// -------------------------
// System services of ONE client (Windows services / systemd units) with a
// watch list: services ticked with 👁 are checked by the backend every minute;
// if one stops or fails, the notification trigger "Watched service stopped or
// failed" fires (rules in the notifications app).
// Data: GET /api/clients/<id>/services (read on demand by the agent's normal
// command execution, no agent update needed) and GET/PUT .../services/watch.
// Permissions: "c_services_view" to see, "c_services_watch" to change the list.
// Texts are English in the source and translated by autotrans.js.

import { api } from "../app/api.js";
import { esc } from "../app/utils.js";
import { registerCleanup } from "../app/windowmanager.js";

const STATE_STYLE = {
  running: ["🟢", "Running"],
  stopped: ["⚪", "Stopped"],
  failed: ["🔴", "Failed"],
  missing: ["🔴", "Not found"],
  other: ["🟡", "Changing"],
};
const START_LABEL = {
  automatic: "Automatic", manual: "Manual", disabled: "Disabled", boot: "Boot", system: "System",
  enabled: "Enabled", static: "Static", masked: "Masked", indirect: "Indirect", generated: "Generated",
  "enabled-runtime": "Enabled", alias: "Alias",
};

function stateCell(state) {
  const [dot, label] = STATE_STYLE[state] || STATE_STYLE.other;
  return `${dot} <span>${label}</span>`;
}

function since(ts) {
  if (!ts) {
    return "";
  } else {
    return new Date(ts * 1000).toLocaleString();
  }
}

export function renderClientServices(body, win) {
  const { clientId } = win.props || {};
  let services = [];
  let watched = [];
  let watchState = {};
  let canWatch = false;
  let interval = 60;
  let search = "";
  let filter = "all";
  let busy = false;
  let timer = null;

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="explorer-toolbar" style="flex-wrap:wrap;gap:8px;align-items:center">
        <select class="sv-filter" title="Which services to show">
          <option value="all">All services</option>
          <option value="running">Running</option>
          <option value="stopped">Stopped / failed</option>
          <option value="watched">👁 Watched</option>
        </select>
        <input type="search" class="sv-search" placeholder="🔍 Filter: name, display name …" style="flex:1;min-width:140px" />
        <button class="btn sv-reload" title="Read the services from the device again">⟳ Reload</button>
      </div>
      <div class="sv-hint" style="padding:6px 10px;font-size:12px;color:var(--subtext)"></div>
      <div class="sv-body" style="flex:1;overflow:auto"></div>
      <div class="sv-foot" style="padding:6px 10px;font-size:12px;color:var(--subtext);border-top:1px solid var(--border)"></div>
    </div>`;

  const $ = (s) => body.querySelector(s);
  const listEl = $(".sv-body");
  const hintEl = $(".sv-hint");
  const footEl = $(".sv-foot");

  function showHint() {
    hintEl.textContent = canWatch
      ? `Tick 👁 to watch a service: it is checked every ${Math.round(interval / 60)} min; if it stops or fails, the notification rule "Watched service stopped or failed" fires.`
      : "Watched services are checked every minute. You may not change the watch list.";
  }

  function visible() {
    const q = search.toLowerCase();
    return services.filter((s) => {
      if (filter === "running" && s.state !== "running") return false;
      if (filter === "stopped" && !["stopped", "failed", "missing"].includes(s.state)) return false;
      if (filter === "watched" && !watched.includes(s.name)) return false;
      if (q && !(`${s.name} ${s.display}`.toLowerCase().includes(q))) return false;
      return true;
    });
  }

  function render() {
    // Watched services that the device does not list (any more) still show up.
    const known = new Set(services.map((s) => s.name));
    for (const n of watched) {
      if (!known.has(n)) services.push({ name: n, display: "", state: watchState[n]?.state || "missing", detail: "", start: "" });
    }
    const rows = visible();
    if (!rows.length) {
      listEl.innerHTML = `<div style="padding:16px;color:var(--subtext)">${services.length ? "No services for this filter." : "No services."}</div>`;
    } else {
      listEl.innerHTML = `
        <table class="data-table" style="width:100%;font-size:12px">
          <thead><tr>
            <th style="width:34px" title="Watch: alarm if it stops">👁</th>
            <th style="width:110px">State</th><th>Name</th><th>Display name</th>
            <th style="width:100px">Start type</th><th style="width:170px">Watched state since</th>
          </tr></thead>
          <tbody>${rows.map((s) => {
            const w = watched.includes(s.name);
            const ws = watchState[s.name];
            return `<tr data-name="${esc(s.name)}" ${w ? 'style="background:var(--panel)"' : ""}>
              <td><input type="checkbox" class="sv-watch" ${w ? "checked" : ""} ${canWatch && !busy ? "" : "disabled"} /></td>
              <td title="${esc(s.detail || "")}">${stateCell(s.state)}</td>
              <td data-no-i18n style="font-family:monospace">${esc(s.name)}</td>
              <td data-no-i18n>${esc(s.display || "")}</td>
              <td>${esc(START_LABEL[s.start] || s.start || "")}</td>
              <td>${w && ws ? `${stateCell(ws.state)} <span data-no-i18n style="color:var(--subtext)">${esc(since(ws.since))}</span>` : (w ? "…" : "")}</td>
            </tr>`;
          }).join("")}</tbody>
        </table>`;
    }
    const down = watched.filter((n) => ["stopped", "failed", "missing"].includes(watchState[n]?.state)).length;
    footEl.innerHTML = `<span>${rows.length} of ${services.length} services</span> · <span>${watched.length} watched</span>`
      + (down ? ` · <span style="color:var(--danger)">⚠️ ${down} watched down</span>` : "");
  }

  function applyWatch(r) {
    watched = r.watched || [];
    watchState = r.state || {};
    canWatch = !!r.can_watch;
    interval = r.interval || 60;
  }

  async function load() {
    if (!clientId) { listEl.innerHTML = `<div style="padding:16px">No client selected.</div>`; return; }
    listEl.innerHTML = `<div style="padding:16px;color:var(--subtext)">Reading the services from the device …</div>`;
    try {
      const r = await api.getClientServices(clientId);
      services = r.services || [];
      applyWatch(r);
      showHint();
      render();
    } catch (e) {
      // The device may be offline: still show the watch list.
      try { applyWatch(await api.getClientServiceWatch(clientId)); showHint(); } catch { /* no rights or offline */ }
      services = [];
      render();
      listEl.insertAdjacentHTML("afterbegin", `<div style="padding:10px;color:var(--danger)">${esc(e.message)}</div>`);
    }
  }

  async function refreshWatch() {
    if (busy || !clientId) return;
    try { applyWatch(await api.getClientServiceWatch(clientId)); render(); } catch { /* keep the last state */ }
  }

  listEl.addEventListener("change", async (e) => {
    const cb = e.target.closest(".sv-watch");
    if (!cb || !canWatch) return;
    const name = cb.closest("tr")?.dataset.name;
    if (!name) return;
    const next = cb.checked ? [...watched, name] : watched.filter((n) => n !== name);
    busy = true;
    render();
    try {
      applyWatch(await api.setClientServiceWatch(clientId, next));
    } catch (err) {
      footEl.textContent = err.message;
    } finally {
      busy = false;
      render();
    }
  });
  $(".sv-filter").addEventListener("change", (e) => { filter = e.target.value; render(); });
  $(".sv-search").addEventListener("input", (e) => { search = e.target.value.trim(); render(); });
  $(".sv-reload").addEventListener("click", load);

  // The backend checks watched services every minute: show its result.
  timer = setInterval(refreshWatch, 30000);
  if (win?.key) registerCleanup(win.key, () => clearInterval(timer));
  load();
}
