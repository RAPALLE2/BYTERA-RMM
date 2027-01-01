// sidebar.js
// ----------
// Builds the left sidebar as an expandable tree:
//   tenant -> location -> (folder ->) client -> (VM/CT as child client)
//
// The data comes from state.hierarchy (tenants/locations/folders) and
// state.clients. A click on an entry sets state.selection and
// re-renders the main panel (renderMainContent from panel.js).

import { state } from "./state.js";
import { esc, uiPrompt } from "./utils.js";
import { showContextMenu, bindContextMenu } from "./contextmenu.js";
import { catalogEntry } from "./startmenu.js";
import { t } from "./i18n.js";
import { api } from "./api.js";
import { clientIconSvg, batteryHtml, displayName, osIcon, tagChips } from "./deviceicons.js";
import { initClientHover } from "./clienthover.js";

// Set by app.js to update the main panel on selection
let onSelectCallback = null;
export function setOnSelect(fn) {
  onSelectCallback = fn;
}

// Usable by other apps (e.g. dashboard favourites): select a client + show it in the tree.
export function selectClientExternal(id) {
  revealClient(id);
  select("client", id);
}

// Remembers which nodes are expanded (so that a re-render does not collapse them)
const expanded = new Set();

// -----------------------------------------------------------------
// Favourite system: clients AND tenants can be marked with ★.
// Stored per user in the browser (localStorage) so that the selection
// survives reloads. Format: { clients: [id,...], tenants: [id,...] }
// -----------------------------------------------------------------
let _favUser = "anon";
// Two dimensions per entry: s = sidebar, d = dashboard.
// clients/tenants: {id:{s,d}} ; websites: {id:{s,d,meta:{name,url,clientId,clientHostname}}}
//
// NEW: "pins" = freely pinnable entries that you create yourself via the ★ button in the
// favourites bar. This allows pinning things that previously
// had no star:
//   { id: { s, d, meta: {
//       kind: "app"      -> appId (+ optional props, e.g. {tab:"source"})
//            | "session" -> clientId + action (terminal/explorer/vnc/...)
//            | "website" -> url + open_mode
//            | "client" | "tenant"  -> selection in the sidebar
//            | "window"  -> any window: key + appId + props (+ link of the app)
//            | "link"    -> bytera:// address      | "music" -> targetId + type item/playlist
//       label, icon, ... } } }
const favorites = { clients: {}, tenants: {}, websites: {}, pins: {} };
let favExpanded = true;   // favourites section expanded?

function _favKey() { return `bytera-favs:${_favUser}`; }

export function initFavorites(username) {
  _favUser = username || "anon";
  favorites.clients = {}; favorites.tenants = {}; favorites.websites = {}; favorites.pins = {};
  try {
    const raw = localStorage.getItem(_favKey());
    if (raw) {
      const d = JSON.parse(raw);
      // Migration from the old format (arrays = sidebar only)
      if (Array.isArray(d.clients)) d.clients.forEach((id) => favorites.clients[id] = { s: true, d: false });
      else Object.assign(favorites.clients, d.clients || {});
      if (Array.isArray(d.tenants)) d.tenants.forEach((id) => favorites.tenants[id] = { s: true, d: false });
      else Object.assign(favorites.tenants, d.tenants || {});
      Object.assign(favorites.websites, d.websites || {});
      Object.assign(favorites.pins, d.pins || {});
      if (typeof d.expanded === "boolean") favExpanded = d.expanded;
    }
  } catch {}
}

function _saveFavorites() {
  try {
    localStorage.setItem(_favKey(), JSON.stringify({
      clients: favorites.clients, tenants: favorites.tenants,
      websites: favorites.websites, pins: favorites.pins, expanded: favExpanded,
    }));
    // Additionally store favourites on the server (the same in every browser).
    import("./persist.js").then((m) => m.syncToServerSoon()).catch(() => {});
  } catch {}
}

// -----------------------------------------------------------------
// Pinned entries (pins)
// -----------------------------------------------------------------
function _pinId() {
  return "p_" + (window.crypto?.randomUUID?.().slice(0, 8)
    || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
}

// meta = {kind, label, icon, appId?, props?, clientId?, action?, url?, open_mode?, targetId?}
// dims = {s, d}  (sidebar / dashboard) - default: both.
export function addPin(meta, dims = { s: true, d: false }) {
  const id = _pinId();
  favorites.pins[id] = { s: !!dims.s, d: !!dims.d, meta: meta || {} };
  _saveFavorites();
  renderSidebar();
  window.dispatchEvent(new CustomEvent("favorites-changed", { detail: { kind: "pins", id } }));
  return id;
}

export function removePin(id) {
  delete favorites.pins[id];
  _saveFavorites();
  renderSidebar();
  window.dispatchEvent(new CustomEvent("favorites-changed", { detail: { kind: "pins", id } }));
}

// A window as favourite. Its state (props) is stored when it is plain data; a link the app
// provides itself (win.getLink: folder, device …) is more precise and goes first.
const _plain = (v) => { try { const j = JSON.stringify(v || {}); return j.length < 4000 ? JSON.parse(j) : {}; } catch { return {}; } };
const _baseKey = (k) => String(k || "").replace(/--\d+$/, "");
export function windowPin(win, link = "") {
  const own = typeof win.getLink === "function" ? link : "";
  return { kind: "window", key: _baseKey(win.key), appId: win.appId, props: _plain(win.props), link: own, label: String(win.title || win.appId),
           w: win.w, h: win.h, icon: /^\p{Extended_Pictographic}/u.exec(win.title || "")?.[0] || catalogEntry(win.appId)?.icon || "🗔", sub: link };
}
export function findWindowPin(win) {
  let own = "";
  try { own = typeof win.getLink === "function" ? win.getLink() || "" : ""; } catch { /* window still loading */ }
  const key = _baseKey(win.key);
  const e = Object.entries(favorites.pins).find(([, v]) => v.meta?.kind === "window" && v.meta.key === key && (v.meta.link || "") === own);
  return e ? { id: e[0], s: !!e[1].s, d: !!e[1].d, ...e[1].meta } : null;
}
export function updatePin(id, { dims, label } = {}) {
  const p = favorites.pins[id];
  if (!p) return;
  if (dims) { p.s = !!dims.s; p.d = !!dims.d; if (!p.s && !p.d) { removePin(id); return; } }
  if (label) p.meta = { ...p.meta, label };
  _saveFavorites(); renderSidebar();
  window.dispatchEvent(new CustomEvent("favorites-changed", { detail: { kind: "pins", id } }));
}
// Order inside the list: dir -1 = up, 1 = down (within the same place)
function movePin(id, dir, dim) {
  const all = Object.entries(favorites.pins), same = all.filter(([, v]) => v[dim]).map(([k]) => k), at = same.indexOf(id), other = same[at + dir];
  if (at < 0 || !other) return;
  const a = all.findIndex(([k]) => k === id), b = all.findIndex(([k]) => k === other);
  [all[a], all[b]] = [all[b], all[a]];
  favorites.pins = Object.fromEntries(all);
  updatePin(id, {});
}
export function pinMenu(x, y, id) {
  const p = favorites.pins[id];
  if (!p) return;
  const box = (on) => (on ? "☑️" : "⬜"), dim = p.s ? "s" : "d";
  showContextMenu(x, y, [
    { header: p.meta?.label || "Favourite" },
    { icon: box(p.s), label: "Show in the sidebar", onClick: () => updatePin(id, { dims: { s: !p.s, d: p.d } }) },
    { icon: box(p.d), label: "Show on the dashboard", onClick: () => updatePin(id, { dims: { s: p.s, d: !p.d } }) },
    { separator: true },
    { icon: "✏️", label: "Rename", onClick: async () => { const n = await uiPrompt("Rename favourite", { value: p.meta?.label || "" }); if (n?.trim()) updatePin(id, { label: n.trim() }); } },
    { icon: "↑", label: "Move up", onClick: () => movePin(id, -1, dim) },
    { icon: "↓", label: "Move down", onClick: () => movePin(id, 1, dim) },
    { icon: "✕", label: "Remove favourite", danger: true, onClick: () => removePin(id) },
  ]);
}

export function favPinList(dim) {
  return Object.entries(favorites.pins)
    .filter(([, v]) => v[dim])
    .map(([id, v]) => ({ id, s: !!v.s, d: !!v.d, ...(v.meta || {}) }));
}

// Run a pin (opens app / session / website or selects).
export async function openPin(pin) {
  if (!pin) return;
  try {
    if (pin.kind === "app") {
      const { openWindow } = await import("./windowmanager.js");
      const props = pin.props || {};
      if (pin.appId && Object.keys(props).length) {
        // App with sub-page (e.g. Settings -> Source): open directly
        // so that the props (tab) really arrive.
        openWindow({
          key: `${pin.appId}`, appId: pin.appId,
          title: pin.label || pin.appId, props,
          w: pin.w || 900, h: pin.h || 640,
        });
      } else if (window.openRmmApp) {
        window.openRmmApp(pin.appId);
      }
      return;
    }
    if (pin.kind === "session") {
      const client = state.clients.find((c) => c.id === pin.clientId);
      if (!client) { window.notify?.(`${t("sb_client_gone")}`, "warn", 4000); return; }
      const { handleAction } = await import("./panel.js");
      handleAction(pin.action || "terminal", client);
      return;
    }
    if (pin.kind === "website") {
      const m = await import("./modules.js");   // browser module, otherwise a new tab
      m.openWebsiteEntry({ url: pin.url, name: pin.label || pin.url, open_mode: pin.open_mode || "internal", network: pin.network || "" });
      return;
    }
    if (pin.kind === "link" || (pin.kind === "window" && pin.link)) {
      const { getModuleApi } = await import("./modules.js");
      const api = getModuleApi("url-scheme");
      if (api) { api.resolve(pin.url || pin.link); return; }
      if (pin.kind === "link") { window.notify?.("The module “URL-Schema” is needed for bytera:// links.", "warning", 6000); return; }
    }
    if (pin.kind === "window") {
      const { openWindow } = await import("./windowmanager.js");
      openWindow({ key: pin.key || pin.appId, appId: pin.appId, title: pin.label || pin.appId, props: _plain(pin.props), w: pin.w || 900, h: pin.h || 640 });
      return;
    }
    if (pin.kind === "music") {
      // The player picks the request up when it opens (audioplayer.js).
      sessionStorage.setItem("rmm-play-request", JSON.stringify({ type: pin.type === "playlist" ? "playlist" : "item", id: pin.targetId }));
      window.openRmmApp?.("audioplayer");
      return;
    }
    if (pin.kind === "client") { revealClient(pin.targetId); select("client", pin.targetId); return; }
    if (pin.kind === "tenant") { select("tenant", pin.targetId); return; }
  } catch (e) {
    window.notify?.(t("sb_fav_failed") + ": " + e.message, "error", 6000);
  }
}

// Icon suggestion depending on the pin kind (if none is set).
export function pinIcon(pin) {
  if (pin.icon) return pin.icon;
  if (pin.kind === "session") {
    return { terminal: "🖥️", explorer: "📁", vnc: "🖵", guacamole: "🪟", taskmanager: "📈" }[pin.action] || "🔧";
  }
  if (pin.kind === "website") return pin.open_mode === "internal" ? "🪟" : "🔗";
  if (pin.kind === "client") return "💻";
  if (pin.kind === "tenant") return "🏢";
  if (pin.kind === "music") return "🎵";
  if (pin.kind === "link") return "🔗";
  return "⭐";
}

// Current state: {s, d}
export function favState(kind, id) {
  const e = favorites[kind]?.[id];
  return { s: !!e?.s, d: !!e?.d };
}

// Cycle: none -> sidebar -> dashboard -> both -> none
export function cycleFav(kind, id, meta) {
  const cur = favState(kind, id);
  let next;
  if (!cur.s && !cur.d) next = { s: true, d: false };
  else if (cur.s && !cur.d) next = { s: false, d: true };
  else if (!cur.s && cur.d) next = { s: true, d: true };
  else next = { s: false, d: false };

  if (!next.s && !next.d) {
    delete favorites[kind][id];
  } else if (kind === "websites") {
    favorites[kind][id] = { ...next, meta: meta || favorites[kind][id]?.meta || {} };
  } else {
    favorites[kind][id] = next;
  }
  _saveFavorites();
  _refreshStars(kind, id);
  renderSidebar();
  window.dispatchEvent(new CustomEvent("favorites-changed", { detail: { kind, id } }));
}

function _favClass(kind, id) {
  const { s, d } = favState(kind, id);
  if (s && d) return "both";
  if (s) return "sb";
  if (d) return "db";
  return "";
}

function _escAttr(s) { return String(s).replace(/&/g, "&amp;").replace(/'/g, "&#39;").replace(/</g, "&lt;"); }

// Star HTML. For websites pass the display info as data-fav-meta.
export function favStarHtml(kind, id, meta) {
  const cls = _favClass(kind, id);
  const glyph = cls ? "★" : "☆";
  const metaAttr = (kind === "websites" && meta)
    ? ` data-fav-meta='${_escAttr(JSON.stringify(meta))}'` : "";
  return `<span class="fav-star ${cls}" data-fav="${kind}:${id}"${metaAttr} title="Cycle favourite: ☆ → sidebar → dashboard → both">${glyph}</span>`;
}

// Update all visible stars of an entry after toggling.
function _refreshStars(kind, id) {
  const cls = _favClass(kind, id);
  const glyph = cls ? "★" : "☆";
  document.querySelectorAll(`.fav-star[data-fav="${kind}:${id}"]`).forEach((el) => {
    el.className = `fav-star ${cls}`;
    el.textContent = glyph;
  });
}

// Lists for sidebar (dim="s") or dashboard (dim="d")
export function favClientIds(dim) { return Object.keys(favorites.clients).filter((id) => favorites.clients[id][dim]); }
export function favTenantIds(dim) { return Object.keys(favorites.tenants).filter((id) => favorites.tenants[id][dim]); }
export function favWebsiteList(dim) {
  return Object.entries(favorites.websites)
    .filter(([, v]) => v[dim])
    .map(([id, v]) => ({ id, ...(v.meta || {}) }));
}

// Backwards compatible helper for existing calls in the tree.
function favStar(kind, id) { return favStarHtml(kind, id); }

// For persistence (persist.js): read/set the current expand state.
export function getExpandedIds() { return [...expanded]; }
export function setExpandedIds(ids) {
  expanded.clear();
  for (const id of ids || []) expanded.add(id);
}

// Set by app.js so that changes to the expand state are saved.
let onTreeStateChanged = null;
export function setOnTreeStateChanged(fn) { onTreeStateChanged = fn; }

function toggleExpand(nodeId) {
  if (expanded.has(nodeId)) expanded.delete(nodeId);
  else expanded.add(nodeId);
  renderSidebar();
  if (onTreeStateChanged) onTreeStateChanged();
}

// Expands the path to a client (tenant + location + possibly host client),
// so that the selected client is always visible in the sidebar.
// Called e.g. when a client is opened from the device overview.
export function revealClient(clientId) {
  const client = state.clients.find((c) => c.id === clientId);
  if (!client) return;
  if (client.tenant_id) expanded.add(client.tenant_id);
  if (client.location_id) expanded.add(client.location_id);
  if (client.folder_id) expanded.add(client.folder_id);
  // If it is a VM/CT under a host, expand the host too
  // (or the pseudo folder if the host itself is not visible).
  if (client.parent_client_id) {
    expanded.add(client.parent_client_id);
    expanded.add(`hostgrp:${client.parent_client_id}`);
  }
  renderSidebar();
}

function select(type, id) {
  state.selection = { type, id };
  renderSidebar();
  if (onSelectCallback) onSelectCallback();
  if (onTreeStateChanged) onTreeStateChanged();
}

// Status of a client as the COLOUR of the device icon (no separate dot any more):
//   green  = online
//   orange = online, but a problem (CPU/RAM busy, disk full, battery empty)
//   red    = offline AND marked as "essential"
//   grey   = offline (not essential)
//   blue   = maintenance mode (status_override "maintenance")
function clientIssue(client) {
  const m = client.metrics;
  if (!m) return null;
  const cpu = m.cpuLoad ?? 0;
  const ram = m.memTotal ? ((m.memUsed || 0) / m.memTotal) * 100 : 0;
  let disk = 0;
  const disks = (m.disks && m.disks.length)
    ? m.disks
    : (m.diskTotal ? [{ used: m.diskUsed, total: m.diskTotal }] : []);
  for (const d of disks) {
    if (d && d.total) disk = Math.max(disk, ((d.used || 0) / d.total) * 100);
  }
  if (cpu >= 95) return `CPU busy (${Math.round(cpu)} %)`;
  if (ram >= 95) return `RAM full (${Math.round(ram)} %)`;
  if (disk >= 90) return `Disk almost full (${Math.round(disk)} %)`;
  const b = m.battery;
  if (b && !b.plugged && b.percent != null && b.percent <= 10) {
    return `Battery almost empty (${Math.round(b.percent)} %)`;
  }
  return null;
}

function clientStatusColor(client) {
  if (client.quarantine && String(client.quarantine).includes('"active": true')) {
    return { color: "var(--danger, #f87171)", title: `🛡️ ${t("In quarantine")} – ${t("only the RMM is reachable")}` };
  }
  if (client.status_override === "maintenance"
      && !(client.maintenance_until && client.maintenance_until <= Date.now())) {
    const until = client.maintenance_until
      ? ` until ${new Date(client.maintenance_until).toLocaleString()}` : " (until ended manually)";
    return { color: "var(--accent, #7aa2f7)", title: `🛠️ ${t("status_maintenance")}${until} - alarms off` };
  }
  if (!client.online) {
    return client.essential
      ? { color: "var(--danger, #f87171)", title: "OFFLINE - essential device!" }
      : { color: "var(--subtext, #6b7280)", title: "Offline" };
  }
  const issue = clientIssue(client);
  if (issue) return { color: "var(--warn, #fbbf24)", title: `Online - ${issue}` };
  return { color: "var(--online, #34d399)", title: "Online" };
}

// Device icon in status colour (replaces dot + icon). data-stclient allows
// re-colouring live on metric updates without a complete re-render.
function clientDot(client) {
  const st = clientStatusColor(client);
  return `<span class="cl-stico" data-stclient="${esc(client.id)}" title="${esc(st.title)}"
    style="display:inline-flex;align-items:center;color:${st.color};opacity:${client.online ? 1 : 0.55}">${clientIconSvg(client, 15)}</span>`;
}

// Metric ticks re-colour the icons in place (cheaper than renderSidebar()).
window.addEventListener("metrics-updated", (ev) => {
  const id = ev.detail?.id;
  if (!id) return;
  const client = state.clients?.find((c) => c.id === id);
  if (!client) return;
  const st = clientStatusColor(client);
  document.querySelectorAll(`.cl-stico[data-stclient="${CSS.escape(id)}"]`).forEach((el) => {
    el.style.color = st.color;
    el.title = st.title;
  });
});

// Renders the folder structure + clients inside a location recursively
// -----------------------------------------------------------------
// "Orphaned" VMs/LXCs: the user has permissions on the VM but NOT on
// the physical host - the host is then missing in state.clients. Such VMs
// would otherwise not appear anywhere (they are normally only rendered under their
// host). Instead they are shown at their position in a
// pseudo folder named like the physical host (the backend supplies
// parent_hostname).
// -----------------------------------------------------------------
function isOrphanVm(c) {
  return !!c.parent_client_id && !state.clients.some((p) => p.id === c.parent_client_id);
}

// Renders a client list; orphaned VMs are grouped by host
// and shown in an expandable pseudo folder (🖥 host name).
function renderClientList(clients) {
  let html = "";
  const orphanGroups = new Map();   // parent_client_id -> [vms]
  for (const c of clients) {
    if (isOrphanVm(c)) {
      if (!orphanGroups.has(c.parent_client_id)) orphanGroups.set(c.parent_client_id, []);
      orphanGroups.get(c.parent_client_id).push(c);
    } else {
      html += renderClientNode(c);
    }
  }
  for (const [pid, vms] of orphanGroups) {
    const key = `hostgrp:${pid}`;
    const isOpen = expanded.has(key);
    const name = vms[0].parent_hostname || "Host";
    html += `
      <div class="tree-node">
        <div class="tree-row" data-toggle="${esc(key)}" title="${t("u_physischer_host_kein_zugriff_entha")}">
          <span>${isOpen ? "▾" : "▸"}</span> 🖥️ ${esc(name)}
        </div>
        ${isOpen ? `<div class="tree-children">${vms.map(renderClientNode).join("")}</div>` : ""}
      </div>
    `;
  }
  return html;
}

function renderFolderChildren(locationId, parentFolderId) {
  const folders = state.hierarchy.folders.filter(
    (f) => f.location_id === locationId && f.parent_folder_id === parentFolderId
  );
  const clients = state.clients.filter(
    (c) => c.location_id === locationId && c.folder_id === parentFolderId &&
           (!c.parent_client_id || isOrphanVm(c))
  );

  let html = "";

  // Sub folders
  for (const folder of folders) {
    const isOpen = expanded.has(folder.id);
    html += `
      <div class="tree-node">
        <div class="tree-row" data-toggle="${folder.id}" data-drop-folder="${folder.id}">
          <span>${isOpen ? "▾" : "▸"}</span> 📁 ${esc(folder.name)}
        </div>
        ${isOpen ? `<div class="tree-children">${renderFolderChildren(locationId, folder.id)}</div>` : ""}
      </div>
    `;
  }

  // Clients in this folder (or directly in the location if parentFolderId is null)
  // - incl. orphaned VMs in the host pseudo folder.
  html += renderClientList(clients);

  return html;
}

// Renders a single client + its VM/CT children
function renderClientNode(client) {
  const children = state.clients.filter((c) => c.parent_client_id === client.id);
  const isOpen = expanded.has(client.id);
  const selected = state.selection?.type === "client" && state.selection.id === client.id;

  return `
    <div class="tree-node">
      <div class="tree-row row-anim ${selected ? "selected" : ""}" data-select-client="${client.id}" data-drag-client="${client.id}" draggable="true">
        ${children.length ? `<span data-toggle="${client.id}">${isOpen ? "▾" : "▸"}</span>` : `<span style="width:10px;display:inline-block"></span>`}
        ${clientDot(client)} <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis" title="${esc(client.hostname)}">${osIcon(client) ? osIcon(client) + " " : ""}${esc(displayName(client))}</span><span style="display:inline-flex;gap:3px;flex:none;max-width:40%;overflow:hidden">${tagChips(client, 2)}</span>
        ${batteryHtml(client)}
        ${favStar("clients", client.id)}
      </div>
      ${isOpen && children.length ? `<div class="tree-children">${children.map(renderClientNode).join("")}</div>` : ""}
    </div>
  `;
}

export function renderSidebar() {
  // Mark the dashboard entry like a selected client when the
  // dashboard is the active view (empty selection = dashboard too).
  const dashNav = document.getElementById("sidebar-dashboard");
  if (dashNav) dashNav.classList.toggle("selected",
    !state.selection || state.selection.type === "dashboard");
  document.getElementById("sidebar-home")?.classList.toggle("selected", state.selection?.type === "home");
  const tree = document.getElementById("sidebar-tree");
  if (!tree) return;

  let html = "";

  for (const tenant of state.hierarchy.tenants) {
    const isOpen = expanded.has(tenant.id);
    const selected = state.selection?.type === "tenant" && state.selection.id === tenant.id;
    const locations = state.hierarchy.locations.filter((l) => l.tenant_id === tenant.id);

    html += `
      <div class="tree-node">
        <div class="tree-row row-anim ${selected ? "selected" : ""}" data-drop-tenant="${tenant.id}">
          <span data-toggle="${tenant.id}">${isOpen ? "▾" : "▸"}</span>
          <span data-select-tenant="${tenant.id}" style="flex:1">
            <span class="dot" style="background:${esc(tenant.color)}"></span> ${esc(tenant.name)}
          </span>
          ${favStar("tenants", tenant.id)}
        </div>
    `;

    if (isOpen) {
      html += `<div class="tree-children">`;
      for (const location of locations) {
        const locOpen = expanded.has(location.id);
        const locSelected = state.selection?.type === "location" && state.selection.id === location.id;
        html += `
          <div class="tree-node">
            <div class="tree-row ${locSelected ? "selected" : ""}" data-drop-location="${location.id}">
              <span data-toggle="${location.id}">${locOpen ? "▾" : "▸"}</span>
              <span data-select-location="${location.id}" style="flex:1">📍 ${esc(location.name)}</span>
            </div>
            ${locOpen ? `<div class="tree-children">${renderFolderChildren(location.id, null)}</div>` : ""}
          </div>
        `;
      }
      // Clients that live directly in the tenant (tenant set but no location)
      // - e.g. after dragging onto a tenant. So that they stay visible.
      const tenantClients = state.clients.filter(
        (c) => c.tenant_id === tenant.id && !c.location_id &&
               (!c.parent_client_id || isOrphanVm(c))
      );
      html += renderClientList(tenantClients);
      html += `</div>`;
    }

    html += `</div>`;
  }

  // Clients that are not assigned to a tenant yet ("unassigned")
  const unassigned = state.clients.filter(
    (c) => !c.tenant_id && (!c.parent_client_id || isOrphanVm(c)));
  if (unassigned.length) {
    html += `
      <div class="tree-node">
        <div class="tree-row" style="color:var(--subtext)">${t("not_assigned")}</div>
        <div class="tree-children">${renderClientList(unassigned)}</div>
      </div>
    `;
  }

  // Tag filter (click on a tag chip): flat list of the clients with this tag
  // or in this client group, instead of the tree.
  if (state.tagFilter) {
    const f = state.tagFilter;
    const hits = state.clients.filter((c) => f.type === "group"
      ? (f.members || []).includes(c.id)
      : String(c.tags || "").split(",").map((x) => x.trim()).includes(f.name));
    html = `<div class="tree-row" style="gap:6px;background:var(--panel-2);border-radius:6px;margin-bottom:6px">
        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis">${f.type === "group" ? "👥" : "🏷️"} ${esc(f.name)}
          <span style="color:var(--subtext);font-size:11px">· ${hits.length} ${esc(t(hits.length === 1 ? "client" : "clients"))}</span></span>
        <button class="btn btn-sm" data-tagfilter-clear title="${esc(t("Show all clients again"))}">✕</button></div>`
      + (hits.length ? renderClientList(hits)
        : `<div style="color:var(--subtext);padding:10px;font-size:12px">${esc(t("No client has this tag (any more)."))}</div>`);
  }
  tree.innerHTML = html || `<div style="color:var(--subtext);padding:10px;font-size:12px">${t("no_devices_sidebar")}</div>`;
  const tfBtn = document.getElementById("btn-tag-filter");
  if (tfBtn && !tfBtn._wired) { tfBtn._wired = true; tfBtn.addEventListener("click", (e) => { e.stopPropagation(); openTagFilterMenu(tfBtn); }); }
  tfBtn?.classList.toggle("active", !!state.tagFilter);
  tree.querySelector("[data-tagfilter-clear]")?.addEventListener("click", (e) => { e.stopPropagation(); state.tagFilter = null; renderSidebar(); });
  tree.querySelectorAll(".tag-chip[data-tag]").forEach((el) => el.addEventListener("click", (e) => {
    e.stopPropagation();
    state.tagFilter = { type: "tag", name: el.dataset.tag };
    renderSidebar();
  }));

  // Attach event listeners (after the HTML is in the DOM)
  tree.querySelectorAll("[data-toggle]").forEach((el) =>
    el.addEventListener("click", (e) => { e.stopPropagation(); toggleExpand(el.dataset.toggle); })
  );
  tree.querySelectorAll("[data-select-tenant]").forEach((el) =>
    el.addEventListener("click", (e) => { e.stopPropagation(); select("tenant", el.dataset.selectTenant); })
  );
  tree.querySelectorAll("[data-select-location]").forEach((el) =>
    el.addEventListener("click", (e) => { e.stopPropagation(); select("location", el.dataset.selectLocation); })
  );
  tree.querySelectorAll("[data-select-client]").forEach((el) =>
    el.addEventListener("click", (e) => { e.stopPropagation(); select("client", el.dataset.selectClient); })
  );

  // Star clicks are handled globally via a delegated handler
  // (see initSidebarNav -> _wireGlobalStars).

  // --- Drag & drop: drag a client into another tenant / location / folder ---
  tree.querySelectorAll("[data-drag-client]").forEach((el) => {
    el.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/plain", el.dataset.dragClient);
      // Additional type: allows dropping on the desktop (window layer)
      // to drag the client out as an own window.
      e.dataTransfer.setData("text/x-rmm-client", el.dataset.dragClient);
      e.dataTransfer.effectAllowed = "copyMove";
      el.classList.add("dragging");
    });
    el.addEventListener("dragend", () => {
      el.classList.remove("dragging");
      tree.querySelectorAll(".drag-over").forEach((x) => x.classList.remove("drag-over"));
    });
  });

  const dropSel = "[data-drop-tenant],[data-drop-location],[data-drop-folder]";
  tree.querySelectorAll(dropSel).forEach((el) => {
    el.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.stopPropagation();               // only highlight the innermost target
      e.dataTransfer.dropEffect = "move";
      tree.querySelectorAll(".drag-over").forEach((x) => x.classList.remove("drag-over"));
      el.classList.add("drag-over");
    });
    el.addEventListener("dragleave", (e) => {
      if (!el.contains(e.relatedTarget)) el.classList.remove("drag-over");
    });
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove("drag-over");
      const clientId = e.dataTransfer.getData("text/plain");
      moveClient(clientId, {
        tenant: el.dataset.dropTenant,
        location: el.dataset.dropLocation,
        folder: el.dataset.dropFolder,
      });
    });
  });

  renderFavorites();
}

// Moves a client into a tenant/location/folder via drag & drop.
// Works like editing the properties (tenant_id/location_id/folder_id).
async function moveClient(clientId, target) {
  const c = state.clients.find((x) => x.id === clientId);
  if (!c) return;

  let fields = null;
  if (target.folder) {
    const folder = state.hierarchy.folders.find((f) => f.id === target.folder);
    if (!folder) return;
    const loc = state.hierarchy.locations.find((l) => l.id === folder.location_id);
    fields = { tenant_id: loc ? loc.tenant_id : c.tenant_id, location_id: folder.location_id, folder_id: folder.id };
  } else if (target.location) {
    const loc = state.hierarchy.locations.find((l) => l.id === target.location);
    if (!loc) return;
    fields = { tenant_id: loc.tenant_id, location_id: loc.id, folder_id: null };
  } else if (target.tenant) {
    fields = { tenant_id: target.tenant, location_id: null, folder_id: null };
  }
  if (!fields) return;

  // No change? -> do nothing.
  if (c.tenant_id === fields.tenant_id &&
      (c.location_id || null) === (fields.location_id || null) &&
      (c.folder_id || null) === (fields.folder_id || null)) {
    return;
  }

  try {
    await api.updateClient(clientId, fields);
    Object.assign(c, fields);            // update the local state at once
    // Expand the target path so that the client stays visible.
    if (fields.tenant_id) expanded.add(fields.tenant_id);
    if (fields.location_id) expanded.add(fields.location_id);
    if (fields.folder_id) expanded.add(fields.folder_id);
    renderSidebar();
    if (onSelectCallback) onSelectCallback();   // update the main panel if needed
    window.notify?.(`${c.hostname} moved.`, "success", 2500);
  } catch (e) {
    window.notify?.("Moving failed: " + e.message, "error", 6000);
  }
}

// -----------------------------------------------------------------
// Render the favourites section at the top of the sidebar
// -----------------------------------------------------------------
function renderFavorites() {
  const box = document.getElementById("sidebar-fav-list");
  const header = document.getElementById("fav-header");
  if (!box || !header) return;

  // Expand state of the favourites section
  const caret = header.querySelector(".fav-caret");
  if (caret) caret.textContent = favExpanded ? "▾" : "▸";
  box.style.display = favExpanded ? "block" : "none";

  const favTenants = state.hierarchy.tenants.filter((tn) => favTenantIds("s").includes(tn.id));
  const sClientIds = favClientIds("s");
  const favClients = state.clients.filter((c) => sClientIds.includes(c.id));
  const favSites = favWebsiteList("s");
  const pins = favPinList("s");

  if (!favTenants.length && !favClients.length && !favSites.length && !pins.length) {
    box.innerHTML = `<div class="fav-empty">${t("sb_no_favs")}</div>`;
  } else {
    let h = "";
    // Self-pinned entries first (apps, sessions, links).
    for (const p of pins) {
      h += `
        <div class="tree-row row-anim fav-row fav-pin" data-fav-pin="${esc(p.id)}" title="${esc(p.sub || p.label || "")}">
          <span class="fav-pin-ico">${esc(pinIcon(p))}</span>
          <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.label || "Favourite")}</span>
          <span class="fav-star both fav-pin-del" data-pin-del="${esc(p.id)}" title="Remove favourite">★</span>
        </div>`;
    }
    for (const tn of favTenants) {
      h += `
        <div class="tree-row row-anim fav-row" data-fav-select="tenant:${tn.id}">
          <span class="dot" style="background:${esc(tn.color)}"></span>
          <span style="flex:1">${esc(tn.name)}</span>
          ${favStarHtml("tenants", tn.id)}
        </div>`;
    }
    for (const c of favClients) {
      h += `
        <div class="tree-row row-anim fav-row" data-fav-select="client:${c.id}">
          ${clientDot(c)} <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis" title="${esc(c.hostname)}">${osIcon(c) ? osIcon(c) + " " : ""}${esc(displayName(c))}</span>
          ${batteryHtml(c)}
          ${favStarHtml("clients", c.id)}
        </div>`;
    }
    for (const w of favSites) {
      const meta = { name: w.name, url: w.url, clientId: w.clientId,
                     clientHostname: w.clientHostname, open_mode: w.open_mode };
      h += `
        <div class="tree-row row-anim fav-row" data-fav-web="${esc(w.url || "")}"
             data-fav-mode="${esc(w.open_mode || "external")}" data-fav-name="${esc(w.name || "")}"
             data-fav-client="${esc(w.clientId || w.client_id || "")}"
             title="${esc(w.url || "")}">
          <span>${w.open_mode === "internal" ? "🪟" : "🔗"}</span> <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(w.name || w.url || "")}</span>
          ${favStarHtml("websites", w.id, meta)}
        </div>`;
    }
    box.innerHTML = h;
  }

  // Pinned entries: a click opens, a click on the star removes, right click = options.
  box.querySelectorAll("[data-fav-pin]").forEach((el) => bindContextMenu(el, (e) => { pinMenu(e.clientX, e.clientY, el.dataset.favPin); return null; }));
  box.querySelectorAll("[data-fav-pin]").forEach((el) =>
    el.addEventListener("click", (e) => {
      const del = e.target.closest("[data-pin-del]");
      if (del) { e.stopPropagation(); removePin(del.dataset.pinDel); return; }
      const p = favPinList("s").find((x) => x.id === el.dataset.favPin);
      openPin(p);
    })
  );

  // Click on a favourite -> select (+ expand the path for clients)
  box.querySelectorAll("[data-fav-select]").forEach((el) =>
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-fav]")) return;  // star click separately
      const [type, id] = el.dataset.favSelect.split(":");
      if (type === "client") revealClient(id);
      select(type, id);
    })
  );
  // Click on a website favourite -> depending on open_mode in the internal browser window
  // or as an external tab.
  box.querySelectorAll("[data-fav-web]").forEach((el) =>
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-fav]")) return;
      const url = el.dataset.favWeb;
      if (!url) return;
      import("./modules.js").then((m) => m.openWebsiteEntry({
        url, name: el.dataset.favName || url, open_mode: el.dataset.favMode, client_id: el.dataset.favClient || "",
      })).catch(() => window.open(url, "_blank", "noopener"));
    })
  );
}

// Wire the favourites header (expand/collapse) + dashboard tab. Called once
// by app.js.
export function initSidebarNav() {
  // Hover card (OS, IP, CPU, RAM, disks, notes) for client rows.
  try { initClientHover(); } catch { /* never block the sidebar */ }
  // Global, delegated handler for ALL favourite stars (bind only once).
  if (!window.__favStarBound) {
    window.__favStarBound = true;
    document.addEventListener("click", (e) => {
      const star = e.target.closest(".fav-star[data-fav]");
      if (!star) return;
      e.stopPropagation();
      e.preventDefault();
      const [kind, id] = star.dataset.fav.split(":");
      let meta;
      if (star.dataset.favMeta) { try { meta = JSON.parse(star.dataset.favMeta); } catch {} }
      star.classList.add("fav-pop");
      setTimeout(() => cycleFav(kind, id, meta), 120);
    }, true);
  }

  const header = document.getElementById("fav-header");
  if (header) header.addEventListener("click", (e) => {
    if (e.target.closest("#fav-add-btn")) return;   // ★ button: own handler
    favExpanded = !favExpanded;
    _saveFavorites();
    renderFavorites();
  });

  // ★ button next to "Favorites": create an own favourite (app, app with
  // sub-page, client session, website, client/tenant).
  const addBtn = document.getElementById("fav-add-btn");
  if (addBtn) addBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!favExpanded) { favExpanded = true; _saveFavorites(); renderFavorites(); }
    const m = await import("./favadd.js");
    m.openAddFavoriteDialog();
  });
  const home = document.getElementById("sidebar-home");
  if (home) home.addEventListener("click", () => {
    home.classList.add("nav-pulse");
    setTimeout(() => home.classList.remove("nav-pulse"), 400);
    state.selection = { type: "home" };
    renderSidebar();
    if (onSelectCallback) onSelectCallback();
    if (onTreeStateChanged) onTreeStateChanged();
  });
  const dash = document.getElementById("sidebar-dashboard");
  if (dash) dash.addEventListener("click", () => {
    dash.classList.add("nav-pulse");
    setTimeout(() => dash.classList.remove("nav-pulse"), 400);
    state.selection = { type: "dashboard" };
    renderSidebar();
    if (onSelectCallback) onSelectCallback();
    if (onTreeStateChanged) onTreeStateChanged();
  });
}


// Tag / client-group filter menu (🏷️ in the sidebar head): search, colours, counts.
async function openTagFilterMenu(anchor) {
  document.querySelector(".tp-filtermenu")?.remove();
  const { loadTargets } = await import("./tagpicker.js");
  const tg = await loadTargets(true);
  const box = document.createElement("div");
  box.className = "tp-filtermenu";
  const r = anchor.getBoundingClientRect();
  box.style.cssText = `position:fixed;z-index:9000;left:${Math.max(8, r.left - 220)}px;top:${r.bottom + 6}px;width:280px;max-height:420px;display:flex;flex-direction:column;
    background:var(--panel);border:1px solid var(--border);border-radius:10px;box-shadow:0 12px 32px rgba(0,0,0,.4);overflow:hidden`;
  const items = [...(tg.tags || []).map((x) => ({ type: "tag", name: x.name, color: x.color, n: x.clients.length, members: x.clients })),
                 ...(tg.groups || []).map((x) => ({ type: "group", name: x.name, color: x.color, n: x.clients.length, members: x.clients }))];
  box.innerHTML = `<div style="padding:8px;border-bottom:1px solid var(--border)"><input type="search" data-q placeholder="${esc(t("Search tags and groups …"))}" style="width:100%"></div>
    <div data-l style="overflow:auto;padding:4px"></div>
    ${state.tagFilter ? `<div style="padding:6px 8px;border-top:1px solid var(--border)"><button class="btn btn-sm" data-clear style="width:100%">✕ ${esc(t("Show all clients again"))}</button></div>` : ""}`;
  document.body.appendChild(box);
  const draw = (q = "") => {
    const list = items.filter((x) => !q || x.name.toLowerCase().includes(q));
    let last = "";
    box.querySelector("[data-l]").innerHTML = list.map((x, i) => {
      const head = x.type !== last ? `<div style="font-size:10.5px;text-transform:uppercase;letter-spacing:.06em;color:var(--subtext);padding:8px 6px 3px">${esc(x.type === "tag" ? t("Tags") : t("Client groups"))}</div>` : "";
      last = x.type;
      const on = state.tagFilter && state.tagFilter.type === x.type && state.tagFilter.name === x.name;
      return `${head}<div data-i="${items.indexOf(x)}" style="display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer;${on ? "background:color-mix(in srgb,var(--accent) 16%,transparent)" : ""}">
        <span style="width:9px;height:9px;border-radius:50%;background:${esc(x.color || "var(--subtext)")};flex:none"></span>
        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${x.type === "tag" ? "🏷️" : "👥"} ${esc(x.name)}</span>
        <small style="color:var(--subtext)">${x.n}</small></div>`;
    }).join("") || `<div style="color:var(--subtext);padding:10px;font-size:12.5px">${esc(t(items.length ? "Nothing found." : "No tags or client groups yet."))}</div>`;
    box.querySelectorAll("[data-i]").forEach((el) => {
      el.onmouseenter = () => { el.style.background = "color-mix(in srgb,var(--text) 7%,transparent)"; };
      el.onmouseleave = () => { el.style.background = ""; };
      el.onclick = () => {
        const x = items[+el.dataset.i];
        state.tagFilter = x.type === "group" ? { type: "group", name: x.name, members: x.members } : { type: "tag", name: x.name };
        close(); renderSidebar();
      };
    });
  };
  const close = () => { box.remove(); document.removeEventListener("mousedown", outside, true); };
  const outside = (e) => { if (!box.contains(e.target) && e.target !== anchor) close(); };
  setTimeout(() => document.addEventListener("mousedown", outside, true), 0);
  const q = box.querySelector("[data-q]");
  q.oninput = () => draw(q.value.trim().toLowerCase());
  q.onkeydown = (e) => { if (e.key === "Escape") close(); };
  box.querySelector("[data-clear]")?.addEventListener("click", () => { state.tagFilter = null; close(); renderSidebar(); });
  draw();
  setTimeout(() => q.focus(), 20);
}
