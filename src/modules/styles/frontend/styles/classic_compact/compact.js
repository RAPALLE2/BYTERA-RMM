// compact.js - style "Classic Compact" (like Tactical RMM)
// ---------------------------------------------------------------------
// No sidebar. The main area is ONE table: tenants -> locations -> folders ->
// devices as a folder tree (like "tree /f"), every device row with status,
// OS, IP, CPU/RAM/disk, uptime, tags and action buttons. Clicking a device
// name opens its normal detail view ("← All devices" goes back).
import { state } from "/js/app/state.js";
import { setMainContentRenderer, onMetrics } from "/js/app/styles.js";
import { esc, formatUptime } from "/js/app/utils.js";
import { t } from "/js/app/i18n.js";
import { hasClientPerm } from "/js/app/state.js";
import { osIcon, displayName } from "/js/app/deviceicons.js";

const OPEN_KEY = "rmm_compact_closed";
let closed = new Set();
try { closed = new Set(JSON.parse(localStorage.getItem(OPEN_KEY) || "[]")); } catch { /* */ }
let query = "";
let statusFilter = "all";

const saveClosed = () => { try { localStorage.setItem(OPEN_KEY, JSON.stringify([...closed])); } catch { /* */ } };

function metricBar(p) {
  if (typeof p !== "number" || !Number.isFinite(p)) return `<span style="color:var(--subtext)">—</span>`;
  const cls = p >= 90 ? "crit" : p >= 75 ? "hi" : "";
  return `<span class="cc-bar-m"><i class="${cls}" style="width:${Math.max(2, Math.min(100, p))}%"></i></span>${Math.round(p)}%`;
}
function vals(c) {
  const m = c.metrics || {};
  const ram = m.memTotal ? (m.memUsed / m.memTotal) * 100 : null;
  const disks = Array.isArray(m.disks) ? m.disks.filter((d) => d && d.total) : [];
  const disk = disks.length ? Math.max(...disks.map((d) => (d.used / d.total) * 100)) : null;
  return { cpu: typeof m.cpuLoad === "number" ? m.cpuLoad : null, ram, disk, uptime: m.uptime };
}

function matches(c) {
  if (statusFilter === "online" && !c.online) return false;
  if (statusFilter === "offline" && c.online) return false;
  if (!query) return true;
  const q = query.toLowerCase();
  return `${c.hostname} ${displayName(c)} ${c.ip || ""} ${c.release || c.platform || ""} ${c.tags || ""}`.toLowerCase().includes(q);
}

// Builds the rows: [{kind, id, label, depth, last[], client?}]
function buildRows() {
  const H = state.hierarchy || { tenants: [], locations: [], folders: [] };
  const clients = (state.clients || []).filter(matches);
  const rows = [];
  const filtering = !!query || statusFilter !== "all";
  const push = (r) => rows.push(r);

  function clientRows(list, depth, prefix) {
    const top = list.filter((c) => !c.parent_client_id || !list.some((p) => p.id === c.parent_client_id));
    top.forEach((c, i) => {
      const last = i === top.length - 1;
      push({ kind: "client", client: c, depth, prefix, last });
      const kids = list.filter((k) => k.parent_client_id === c.id);
      kids.forEach((k, j) => push({ kind: "client", client: k, depth: depth + 1, prefix: prefix + (last ? "   " : "│  "), last: j === kids.length - 1 }));
    });
  }
  function folderRows(locId, parentId, depth, prefix) {
    const folders = H.folders.filter((f) => f.location_id === locId && (f.parent_folder_id || null) === (parentId || null));
    const direct = clients.filter((c) => c.location_id === locId && (c.folder_id || null) === (parentId || null));
    const items = [...folders.map((f) => ({ f })), ...(direct.length ? [{ clients: direct }] : [])];
    items.forEach((it, i) => {
      const last = i === items.length - 1;
      if (it.f) {
        const count = countIn(locId, it.f.id);
        if (filtering && !count) return;
        const key = "f:" + it.f.id;
        push({ kind: "group", icon: "📁", id: key, label: it.f.name, depth, prefix, last, count });
        if (!closed.has(key) || filtering) folderRows(locId, it.f.id, depth + 1, prefix + (last ? "   " : "│  "));
      } else {
        clientRows(it.clients, depth, prefix);
      }
    });
  }
  function countIn(locId, folderId) {
    const sub = (fid) => H.folders.filter((f) => f.parent_folder_id === fid).map((f) => f.id);
    const all = new Set([folderId]);
    const stack = [folderId];
    while (stack.length) for (const s of sub(stack.pop())) { all.add(s); stack.push(s); }
    return clients.filter((c) => c.location_id === locId && all.has(c.folder_id)).length;
  }

  H.tenants.forEach((tn) => {
    const tc = clients.filter((c) => c.tenant_id === tn.id).length;
    if (filtering && !tc) return;
    const key = "t:" + tn.id;
    push({ kind: "group", icon: "🏢", id: key, label: tn.name, depth: 0, prefix: "", last: true, count: tc, color: tn.color, top: true });
    if (closed.has(key) && !filtering) return;
    const locs = H.locations.filter((l) => l.tenant_id === tn.id);
    const loose = clients.filter((c) => c.tenant_id === tn.id && !c.location_id);
    const items = [...locs.map((l) => ({ l })), ...(loose.length ? [{ clients: loose }] : [])];
    items.forEach((it, i) => {
      const last = i === items.length - 1;
      if (it.l) {
        const lc = clients.filter((c) => c.location_id === it.l.id).length;
        if (filtering && !lc) return;
        const lk = "l:" + it.l.id;
        push({ kind: "group", icon: "📍", id: lk, label: it.l.name, depth: 1, prefix: "", last, count: lc });
        if (!closed.has(lk) || filtering) folderRows(it.l.id, null, 2, last ? "   " : "│  ");
      } else {
        clientRows(it.clients, 1, "");
      }
    });
  });
  const unassigned = clients.filter((c) => !c.tenant_id);
  if (unassigned.length) {
    const key = "t:-";
    push({ kind: "group", icon: "📦", id: key, label: t("not_assigned"), depth: 0, prefix: "", last: true, count: unassigned.length, top: true });
    if (!closed.has(key) || filtering) clientRows(unassigned, 1, "");
  }
  return rows;
}

function treePrefix(r) {
  if (r.top) return "";
  return r.prefix + (r.last ? "└─ " : "├─ ");
}

function actionButtons(c) {
  const on = c.online;
  const b = (act, icon, title, perm, needOnline = true) =>
    hasClientPerm(c.id, perm) ? `<button class="btn btn-sm" data-cc-act="${act}" data-id="${esc(c.id)}" title="${esc(title)}" ${needOnline && !on ? "disabled" : ""}>${icon}</button>` : "";
  return `<div class="cc-act">
    ${b("terminal", "⌨️", t("terminal"), "c_terminal_console")}
    ${b("explorer", "📁", t("file_explorer"), "c_explorer_view")}
    ${b("vnc", "🖥️", t("remote_screen"), "c_screen_view")}
    ${b("taskmanager", "📋", t("task_manager"), "c_taskmanager_view")}
    <button class="btn btn-sm" data-cc-open="${esc(c.id)}" title="${esc(t("Details"))}">⋯</button></div>`;
}

function render(el) {
  if (state.selection?.type === "client" || state.selection?.type === "dashboard") {
    // detail view of the core + a way back to the list
    queueMicrotask(() => {
      if (el.querySelector(".cc-back")) return;
      const bar = document.createElement("div");
      bar.className = "cc-back";
      bar.innerHTML = `<button class="btn btn-sm">← ${esc(t("All devices"))}</button>`;
      bar.firstElementChild.onclick = () => { state.selection = null; import("/js/app/panel.js").then((p) => p.renderMainContent()); };
      el.prepend(bar);
    });
    return false;
  }
  const rows = buildRows();
  const all = state.clients || [];
  const online = all.filter((c) => c.online).length;
  el.innerHTML = `<div class="cc">
    <div class="cc-bar">
      <input type="search" data-cc-q placeholder="${esc(t("Search name, IP, OS, tag …"))}" value="${esc(query)}" style="width:260px">
      <select data-cc-status>
        <option value="all" ${statusFilter === "all" ? "selected" : ""}>${esc(t("All"))} (${all.length})</option>
        <option value="online" ${statusFilter === "online" ? "selected" : ""}>● ${esc(t("Online"))} (${online})</option>
        <option value="offline" ${statusFilter === "offline" ? "selected" : ""}>○ ${esc(t("Offline"))} (${all.length - online})</option>
      </select>
      <button class="btn btn-sm" data-cc-expand title="${esc(t("Expand all"))}">⊞</button>
      <button class="btn btn-sm" data-cc-collapse title="${esc(t("Collapse all"))}">⊟</button>
      <span style="flex:1"></span>
      <button class="btn btn-sm" data-cc-dash>📊 ${esc(t("Dashboard"))}</button>
      <button class="btn btn-sm btn-primary" data-cc-add>＋ ${esc(t("Add client"))}</button>
    </div>
    <div class="cc-wrap"><table class="cc-t">
      <colgroup><col style="width:34%"><col style="width:84px"><col style="width:13%"><col style="width:120px"><col style="width:96px"><col style="width:96px"><col style="width:96px"><col style="width:90px"><col><col style="width:150px"></colgroup>
      <thead><tr><th>${esc(t("Name"))}</th><th>${esc(t("Status"))}</th><th>${esc(t("OS"))}</th><th>IP</th><th>CPU</th><th>RAM</th><th>${esc(t("Disk"))}</th><th>${esc(t("Uptime"))}</th><th>${esc(t("Tags"))}</th><th style="text-align:right">${esc(t("Actions"))}</th></tr></thead>
      <tbody>${rows.length ? rows.map(rowHtml).join("") : `<tr><td colspan="10" style="text-align:center;padding:30px;color:var(--subtext)">
        ${query || statusFilter !== "all" ? `${esc(t("No device matches the filter."))} <button class="btn btn-sm" data-cc-reset>${esc(t("Reset filter"))}</button>` : esc(t("no_devices_sidebar"))}</td></tr>`}</tbody>
    </table></div></div>`;
  wire(el);
  return true;
}

function rowHtml(r) {
  if (r.kind === "group") {
    const open = !closed.has(r.id) || !!query || statusFilter !== "all";
    return `<tr class="cc-grp" data-cc-grp="${esc(r.id)}"><td colspan="10"><span class="cc-tree">${esc(treePrefix(r))}</span><span class="cc-tog">${open ? "▾" : "▸"}</span>
      ${r.color ? `<span class="cc-dot" style="background:${esc(r.color)}"></span>` : ""}${r.icon} ${esc(r.label)}
      <span style="color:var(--subtext);font-weight:400;font-size:11px">· ${r.count}</span></td></tr>`;
  }
  const c = r.client;
  const v = vals(c);
  const sel = state.selection?.type === "client" && state.selection.id === c.id;
  return `<tr class="cc-row ${sel ? "cc-sel" : ""}" data-cc-id="${esc(c.id)}">
    <td title="${esc(c.hostname)}"><span class="cc-tree">${esc(treePrefix(r))}</span><span class="cc-name" data-cc-open="${esc(c.id)}">${osIcon(c) ? osIcon(c) + " " : ""}<b>${esc(displayName(c))}</b></span></td>
    <td><span class="cc-dot" style="background:${c.online ? "var(--online,#3ecf8e)" : "var(--subtext)"}"></span>${esc(c.online ? t("Online") : t("Offline"))}</td>
    <td title="${esc(c.release || c.platform || "")}">${esc(c.release || c.platform || "—")}</td>
    <td>${esc(c.ip || "—")}</td>
    <td data-cc-cpu>${metricBar(v.cpu)}</td><td data-cc-ram>${metricBar(v.ram)}</td><td data-cc-disk>${metricBar(v.disk)}</td>
    <td data-cc-up>${v.uptime ? esc(formatUptime(v.uptime)) : "—"}</td>
    <td title="${esc(c.tags || "")}">${esc(c.tags || "")}</td>
    <td>${actionButtons(c)}</td></tr>`;
}

function wire(el) {
  const q = el.querySelector("[data-cc-q]");
  q.addEventListener("input", () => { query = q.value; const pos = q.selectionStart; render(el); const n = el.querySelector("[data-cc-q]"); n.focus(); n.setSelectionRange(pos, pos); });
  el.querySelector("[data-cc-status]").addEventListener("change", (e) => { statusFilter = e.target.value; render(el); });
  el.querySelector("[data-cc-reset]")?.addEventListener("click", () => { query = ""; statusFilter = "all"; render(el); });
  el.querySelector("[data-cc-expand]").addEventListener("click", () => { closed.clear(); saveClosed(); render(el); });
  el.querySelector("[data-cc-collapse]").addEventListener("click", () => {
    for (const tn of state.hierarchy?.tenants || []) closed.add("t:" + tn.id);
    closed.add("t:-"); saveClosed(); render(el);
  });
  el.querySelector("[data-cc-dash]").addEventListener("click", () => {
    state.selection = { type: "dashboard" };
    import("/js/app/panel.js").then((p) => p.renderMainContent());
  });
  el.querySelector("[data-cc-add]").addEventListener("click", () => window.openRmmApp?.("add-client"));
  el.querySelectorAll("[data-cc-grp]").forEach((tr) => tr.addEventListener("click", () => {
    const id = tr.dataset.ccGrp;
    if (closed.has(id)) closed.delete(id); else closed.add(id);
    saveClosed(); render(el);
  }));
  el.querySelectorAll("[data-cc-open]").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    state.selection = { type: "client", id: b.dataset.ccOpen };
    import("/js/app/panel.js").then((p) => p.renderMainContent());
  }));
  el.querySelectorAll("[data-cc-act]").forEach((b) => b.addEventListener("click", async (e) => {
    e.stopPropagation();
    const c = (state.clients || []).find((x) => x.id === b.dataset.id);
    if (!c) return;
    const p = await import("/js/app/panel.js");
    p.handleAction(b.dataset.ccAct, c, e);
  }));
}

export function apply() {
  setMainContentRenderer((el) => render(el));
  // live values: only update the cells of that row (no full redraw)
  onMetrics((id) => {
    const tr = document.querySelector(`.cc-t tr[data-cc-id="${CSS.escape(id)}"]`);
    const c = (state.clients || []).find((x) => x.id === id);
    if (!tr || !c) return 0;
    const v = vals(c);
    tr.querySelector("[data-cc-cpu]").innerHTML = metricBar(v.cpu);
    tr.querySelector("[data-cc-ram]").innerHTML = metricBar(v.ram);
    tr.querySelector("[data-cc-disk]").innerHTML = metricBar(v.disk);
    tr.querySelector("[data-cc-up]").textContent = v.uptime ? formatUptime(v.uptime) : "—";
    return 1;
  });
  import("/js/app/panel.js").then((p) => p.renderMainContent()).catch(() => {});
}
