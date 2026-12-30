// apps/taskmanager.js
// -------------------
// Full remote task manager. Fetches the structured process list from the
// agent (via psutil: PID, name, user, CPU%, RAM%) and shows it
// sortable. An "End" button ends the chosen process.
// Refreshes itself automatically every 3 seconds.

import { api } from "../app/api.js";
import { registerCleanup } from "../app/windowmanager.js";
import { esc, uiConfirm } from "../app/utils.js";
import { t } from "../app/i18n.js";

export function renderTaskManager(body, win) {
  const { clientId, clientName } = win.props;

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="explorer-toolbar" style="flex-wrap:wrap;gap:8px">
        <input type="text" id="tm-search-${win.key}" placeholder="🔍 Search process..."
          style="flex:1;min-width:140px" />
        <div style="display:flex;gap:4px;align-items:center">
          <span style="color:var(--subtext);font-size:12px">Sort:</span>
          <button class="btn tm-sort-btn" data-sortbtn="cpu" id="tm-sb-cpu-${win.key}">CPU</button>
          <button class="btn tm-sort-btn" data-sortbtn="mem" id="tm-sb-mem-${win.key}">RAM</button>
          <button class="btn tm-sort-btn" data-sortbtn="name" id="tm-sb-name-${win.key}">Name</button>
        </div>
        <label style="color:var(--subtext);font-size:12px;display:flex;align-items:center;gap:4px">
          <input type="checkbox" id="tm-auto-${win.key}" checked /> Auto
        </label>
        <button class="btn" id="tm-refresh-${win.key}" title="Reload the complete process list">🔄</button>
      </div>
      <div style="padding:6px 10px;font-size:12px;color:var(--subtext)" id="tm-summary-${win.key}"></div>
      <div style="flex:1;overflow:auto">
        <table class="data-table">
          <thead>
            <tr>
              <th data-sort="name" style="cursor:pointer">Process</th>
              <th data-sort="pid" style="width:80px;cursor:pointer">PID</th>
              <th data-sort="cpu" style="width:80px;cursor:pointer">CPU %</th>
              <th data-sort="mem" style="width:80px;cursor:pointer">RAM %</th>
              <th style="width:80px"></th>
            </tr>
          </thead>
          <tbody id="tm-body-${win.key}"><tr><td colspan="5" style="color:var(--subtext)">${t("loading")}</td></tr></tbody>
        </table>
      </div>
    </div>
  `;

  const tbody = body.querySelector(`#tm-body-${win.key}`);
  const summary = body.querySelector(`#tm-summary-${win.key}`);
  const refreshBtn = body.querySelector(`#tm-refresh-${win.key}`);
  const autoToggle = body.querySelector(`#tm-auto-${win.key}`);
  const searchInput = body.querySelector(`#tm-search-${win.key}`);

  let sortKey = "mem";
  let sortDesc = true;
  let processes = [];
  // Delta mode: the auto refresh only fetches what changed since the last call
  // (new/changed processes + removed PIDs). The 🔄 button fetches everything.
  const byPid = new Map();
  let lastChanges = null;      // number of changes of the last delta, null = full load

  function renderTable() {
    // Apply the search filter (process name, case-insensitive)
    const query = (searchInput.value || "").toLowerCase().trim();
    let filtered = processes;
    if (query) {
      filtered = processes.filter((p) =>
        (p.name || "").toLowerCase().includes(query) ||
        (p.username || "").toLowerCase().includes(query) ||
        String(p.pid).includes(query)
      );
    }

    const sorted = [...filtered].sort((a, b) => {
      let av = a[sortKey], bv = b[sortKey];
      // Name always alphabetical (ascending when sortDesc=false)
      if (typeof av === "string") { av = av.toLowerCase(); bv = (bv || "").toLowerCase(); }
      if (av < bv) return sortDesc ? 1 : -1;
      if (av > bv) return sortDesc ? -1 : 1;
      return 0;
    });

    tbody.innerHTML = sorted.map((p) => `
      <tr>
        <td title="${esc(p.username)}">${esc(p.name)}</td>
        <td>${p.pid}</td>
        <td>${p.cpu?.toFixed ? p.cpu.toFixed(1) : p.cpu}</td>
        <td>${p.mem}</td>
        <td><button class="btn btn-danger" data-kill="${p.pid}" data-name="${esc(p.name)}">End</button></td>
      </tr>
    `).join("") || (query
      ? `<tr><td colspan="5" style="color:var(--subtext);text-align:center;padding:18px">${esc(t("No process matches"))} „${esc(searchInput.value)}“.
          <button class="btn btn-sm" data-tm-reset style="margin-left:8px">${esc(t("Reset search"))}</button></td></tr>`
      : `<tr><td colspan="5" style="color:var(--subtext);text-align:center;padding:18px">${esc(t("The device reports no processes."))}</td></tr>`);
    tbody.querySelector("[data-tm-reset]")?.addEventListener("click", () => { searchInput.value = ""; renderTable(); searchInput.focus(); });

    summary.textContent = (query
      ? `${sorted.length} of ${rmmPlural(processes.length, "process", "processes")} (filtered)`
      : `${rmmPlural(processes.length, "process", "processes")} · sorted by ${sortKey.toUpperCase()} ${sortDesc ? "↓" : "↑"}`)
      + (lastChanges === null ? "" : ` · Δ ${lastChanges}`);

    // highlight the active sort button
    body.querySelectorAll(".tm-sort-btn").forEach((b) =>
      b.classList.toggle("active", b.dataset.sortbtn === sortKey)
    );

    tbody.querySelectorAll("[data-kill]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        if (!(await uiConfirm(`End process "${btn.dataset.name}" (PID ${btn.dataset.kill})?`, { okText: "End", danger: true }))) return;
        try {
          await api.killProcess(clientId, parseInt(btn.dataset.kill));
          load(true);
        } catch (e) { window.notify?.(t("u_fehler_2") + e.message, "error"); }
      })
    );
  }

  // full = true: complete list (first load, 🔄, after a kill); otherwise delta.
  async function load(full = true) {
    try {
      const res = await api.listProcesses(clientId, { view: win.key, delta: !full });
      if (res.delta) {
        for (const pid of res.removed || []) byPid.delete(pid);
        for (const p of res.processes || []) byPid.set(p.pid, p);
        lastChanges = (res.processes || []).length + (res.removed || []).length;
      } else {
        // Full answer (also from older agents that do not know delta).
        byPid.clear();
        for (const p of res.processes || []) byPid.set(p.pid, p);
        lastChanges = null;
      }
      processes = [...byPid.values()];
      renderTable();
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="5" style="color:var(--danger)">${esc(e.message)}</td></tr>`;
    }
  }

  // Column sorting via a click on the header row
  body.querySelectorAll("[data-sort]").forEach((th) =>
    th.addEventListener("click", () => {
      const key = th.dataset.sort;
      if (sortKey === key) sortDesc = !sortDesc;
      else { sortKey = key; sortDesc = key !== "name"; } // name A-Z by default
      renderTable();
    })
  );

  // Sort buttons in the toolbar (CPU / RAM / name)
  body.querySelectorAll(".tm-sort-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      const key = btn.dataset.sortbtn;
      if (sortKey === key) sortDesc = !sortDesc;
      else { sortKey = key; sortDesc = key !== "name"; }
      renderTable();
    })
  );

  // Search field: filters live (no reload needed, works on the loaded data)
  searchInput.addEventListener("input", renderTable);

  refreshBtn.addEventListener("click", () => load(true));

  // Automatic refresh every 3 seconds - only the changes (delta)
  const interval = setInterval(() => {
    if (autoToggle.checked) load(false);
  }, 3000);
  registerCleanup(win.key, () => clearInterval(interval));

  load();
}
