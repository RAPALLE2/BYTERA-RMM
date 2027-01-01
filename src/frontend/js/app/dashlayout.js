// dashlayout.js
// -------------
// Customizable client detail view as a FIXED GRID. The default grid is
// 5 columns × 4 rows; it grows downwards automatically. Every panel occupies
// whole grid cells (gx,gy = start cell, gw,gh = span). While dragging a panel
// snaps to the next cell, while resizing to the next grid line.
// If a panel is dragged onto an occupied area, the panels there are
// stacked downwards. Empty cells can be filled with a click.
//
// Panel model: { id, type, gx, gy, gw, gh, ...type-specific }
// Everything is stored per user (persist.js).

import { t } from "./i18n.js";
import { esc, uiPrompt, uiConfirm, uiModal } from "./utils.js";
import {
  renderStatusPart, renderActionsPart, renderWebsitesPart, clientHasWebsites,
  renderOverviewSub, OVERVIEW_SUBS, renderChildrenPart, renderPatchesPart, PART_AREAS } from "./panel.js";
import { openWindow } from "./windowmanager.js";
import { clientPresetsByGroup, clientPresetById, renderClientMetric, presetAvailable, availableClientKinds, groupLabel } from "./clientmetrics.js";
import {
  getDashLayout, setDashLayout, getDashEdit, setDashEdit, scheduleSave,
  getOrgDefaultDash,
  getDashProfiles, getClientDashProfile, setClientDashProfile, getClientDashProfileMap,
  getOrgProfilePresets,
} from "./persist.js";

// Last rendered client (for resolving the layout in handlers that have
// no client parameter - e.g. placeNew/folderUnder).
let _activeClientId = null;
import { state, isAdmin, hasGlobalPerm, hasClientPerm } from "./state.js";
import { api } from "./api.js";
// SHARED grid engine (identical to the dashboard/fleetdash.js).
import {
  COLS, BASE_ROWS, ROW_H, GAP, clamp, overlap, compact, neededRows,
  findFreeSpot, cellSize, applyGridPos, growHostIfNeeded,
} from "./gridengine.js";
// Shared warranty calculation (remaining time + traffic-light colour) - identical to
// the warranty widget in the fleet dashboard.
import { warrantyInfo } from "./dashwidgets.js";
import { effectiveDeviceType } from "./deviceicons.js";
import { findClient as getClient } from "./state.js";

let _uid = 0;
const nid = () => `p-${Date.now().toString(36)}-${(_uid++).toString(36)}`;

// Grid constants come from gridengine.js (shared with the dashboard).

const LEAF_LABEL = {
  status: () => t("status"),
  actions: () => t("actions"),
  websites: () => t("dl_websites"),
  metrics: () => (OVERVIEW_SUBS.metrics ? OVERVIEW_SUBS.metrics() : "Metrics"),
  notes: () => (OVERVIEW_SUBS.notes ? OVERVIEW_SUBS.notes() : "Notes"),
  disk: () => (OVERVIEW_SUBS.disk ? OVERVIEW_SUBS.disk() : "Disk"),
  text: () => "Text",
  warranty: () => t("dl_warranty"),
  children: () => t("dl_children"),
  patches: () => t("dl_patches"),
};

// Default size (in grid cells) per panel type.
const DEFAULT_SIZE = {
  status: [1, 2], actions: [1, 2], websites: [1, 2],
  metrics: [3, 3], notes: [2, 2], disk: [2, 2],
  text: [1, 1], folder: [2, 3], cmetric: [2, 2], warranty: [1, 2], children: [1, 2],
};
function defaultSizeFor(panel) {
  if (panel.type === "cmetric") {
    const k = panel.kind;
    if (k === "number" || k === "gauge" || k === "donut") return [1, 2];
    return [2, 2];
  }
  return DEFAULT_SIZE[panel.type] || [1, 2];
}

// a function: labels are translated when the menu opens (not at module load,
// when the translations are not loaded yet - that showed raw keys)
const ADDABLE_FN = () => [
  [t("dl_overview"), [
    { type: "metrics", label: "Metrics (CPU/RAM/network)" },
    { type: "notes", label: "Notes" },
    { type: "disk", label: t("dl_disk") },
  ]],
  ["Client", [
    { type: "status", label: "Status" },
    { type: "actions", label: "Actions" },
    { type: "websites", label: "Websites" },
    { type: "warranty", label: t("dl_warranty") },
    { type: "children", label: t("dl_children_full") },
    { type: "patches", label: t("dl_patches") },
  ]],
  ["Container", [
    { type: "folder", label: "Folder (tabs)" },
    { type: "text", label: "Text-Panel" },
  ]],
];

function orgOrBuiltinDefault() {
  // Prefer the admin default (if set), otherwise the built-in default.
  const org = getOrgDefaultDash();
  if (org && Array.isArray(org.panels) && org.panels.length) {
    const clone = JSON.parse(JSON.stringify(org));
    for (const p of clone.panels) p.id = nid();   // fresh IDs per user
    return clone;
  }
  return builtinDefaultLayout();
}
function builtinDefaultLayout() {
  // General-purpose default: status/actions, overview, the most important live values
  // and one folder each for performance and system/hardware.
  return {
    grid: true, cols: COLS,
    panels: [
      { id: nid(), type: "status", gx: 0, gy: 0, gw: 1, gh: 2 },
      { id: nid(), type: "actions", gx: 1, gy: 0, gw: 1, gh: 2 },
      { id: nid(), type: "folder", title: t("overview"), gx: 2, gy: 0, gw: 3, gh: 3,
        children: [
          { id: nid(), type: "metrics" },
          { id: nid(), type: "disk" },
          { id: nid(), type: "notes" },
        ], activeChild: null },
      { id: nid(), type: "cmetric", metric: "c.cpuLoad", gx: 0, gy: 2, gw: 1, gh: 1 },
      { id: nid(), type: "cmetric", metric: "c.ramPct", gx: 1, gy: 2, gw: 1, gh: 1 },
      { id: nid(), type: "folder", title: "Performance", gx: 0, gy: 3, gw: 2, gh: 2,
        children: [
          { id: nid(), type: "cmetric", metric: "c.netBoth" },
          { id: nid(), type: "cmetric", metric: "c.cpuPerCore" },
          { id: nid(), type: "cmetric", metric: "c.diskIO" },
          { id: nid(), type: "cmetric", metric: "c.pingCf" },
        ], activeChild: null },
      { id: nid(), type: "folder", title: "System & Hardware", gx: 2, gy: 3, gw: 3, gh: 2,
        children: [
          { id: nid(), type: "cmetric", metric: "c.sysinfo" },
          { id: nid(), type: "cmetric", metric: "c.tempsAll" },
          { id: nid(), type: "cmetric", metric: "c.gpus" },
          { id: nid(), type: "cmetric", metric: "c.uptime" },
        ], activeChild: null },
      { id: nid(), type: "websites", gx: 0, gy: 5, gw: 2, gh: 2 },
    ],
  };
}

// Built-in layouts of the three profile presets - matched to which
// metrics are available at all on the respective device type (see
// clientmetrics.js: VMs/LXCs without GPU/sensors/hardware etc.).
function builtinPresetLayout(name) {
  const P = (type, extra = {}) => ({ id: nid(), type, ...extra });
  const CM = (metric, extra = {}) => P("cmetric", { metric, ...extra });
  if (name === "Physisch") {   // stored preset key (German), shown as "Physical"
    return { grid: true, cols: COLS, panels: [
      P("status", { gx: 0, gy: 0, gw: 1, gh: 2 }),
      P("actions", { gx: 1, gy: 0, gw: 1, gh: 2 }),
      P("folder", { title: t("overview"), gx: 2, gy: 0, gw: 3, gh: 3, activeChild: null,
        children: [P("metrics"), P("disk"), P("notes")] }),
      CM("c.cpuLoad", { gx: 0, gy: 2, gw: 1, gh: 1 }),
      CM("c.cpuTemp", { gx: 1, gy: 2, gw: 1, gh: 1 }),
      P("folder", { title: "Sensors & power", gx: 0, gy: 3, gw: 2, gh: 2, activeChild: null,
        children: [CM("c.tempsAll"), CM("c.fansAll"), CM("c.power"), CM("c.battery")] }),
      P("folder", { title: "Performance", gx: 2, gy: 3, gw: 3, gh: 2, activeChild: null,
        children: [CM("c.cpuPerCore"), CM("c.netBoth"), CM("c.diskIO"), CM("c.pingCf")] }),
      P("folder", { title: "Hardware", gx: 0, gy: 5, gw: 2, gh: 2, activeChild: null,
        children: [CM("c.sysinfo"), CM("c.gpus"), CM("c.gpuModel"), CM("c.ramModules")] }),
      P("websites", { gx: 2, gy: 5, gw: 2, gh: 2 }),
    ] };
  }
  if (name === "VMs") {
    return { grid: true, cols: COLS, panels: [
      P("status", { gx: 0, gy: 0, gw: 1, gh: 2 }),
      P("actions", { gx: 1, gy: 0, gw: 1, gh: 2 }),
      P("folder", { title: t("overview"), gx: 2, gy: 0, gw: 3, gh: 3, activeChild: null,
        children: [P("metrics"), P("disk"), P("notes")] }),
      CM("c.cpuLoad", { gx: 0, gy: 2, gw: 1, gh: 1 }),
      CM("c.ramPct", { gx: 1, gy: 2, gw: 1, gh: 1 }),
      P("folder", { title: "Performance", gx: 0, gy: 3, gw: 2, gh: 2, activeChild: null,
        children: [CM("c.cpuPerCore"), CM("c.netBoth"), CM("c.diskIO"), CM("c.load")] }),
      P("folder", { title: "System", gx: 2, gy: 3, gw: 3, gh: 2, activeChild: null,
        children: [CM("c.procs"), CM("c.swap"), CM("c.uptime"), CM("c.pingCf")] }),
      P("websites", { gx: 0, gy: 5, gw: 2, gh: 2 }),
    ] };
  }
  if (name === "LXCs") {
    return { grid: true, cols: COLS, panels: [
      P("status", { gx: 0, gy: 0, gw: 1, gh: 2 }),
      P("actions", { gx: 1, gy: 0, gw: 1, gh: 2 }),
      P("folder", { title: t("overview"), gx: 2, gy: 0, gw: 3, gh: 2, activeChild: null,
        children: [P("metrics"), P("notes")] }),
      CM("c.cpuLoad", { gx: 0, gy: 2, gw: 1, gh: 1 }),
      CM("c.ramPct", { gx: 1, gy: 2, gw: 1, gh: 1 }),
      P("folder", { title: "Performance", gx: 2, gy: 2, gw: 3, gh: 2, activeChild: null,
        children: [CM("c.cpuPerCore"), CM("c.netBoth"), CM("c.load")] }),
      P("folder", { title: "System", gx: 0, gy: 3, gw: 2, gh: 2, activeChild: null,
        children: [CM("c.procs"), CM("c.swap"), CM("c.ramInfo"), CM("c.pingCf")] }),
      P("websites", { gx: 2, gy: 4, gw: 2, gh: 2 }),
    ] };
  }
  return null;
}

function migrateFolder(f) {
  if (!Array.isArray(f.children)) f.children = [];
  if (Array.isArray(f.subs) && f.subs.length) {
    for (const sub of f.subs) if (!f.children.some((c) => c.type === sub)) f.children.push({ id: nid(), type: sub });
    delete f.subs; delete f.activeSub;
  }
  for (const c of f.children) if (!c.id) c.id = nid();
  if (!f.activeChild && f.children.length) f.activeChild = f.children[0].id;
}

// Convert old (flow) layouts to grid coordinates.
function migrateToGrid(layout) {
  if (layout.grid && layout.panels.every((p) => p.gx != null)) return;
  layout.grid = true; layout.cols = COLS;
  let x = 0, y = 0, rowH = 0;
  for (const p of layout.panels) {
    if (p.type === "folder") migrateFolder(p);
    if (p.gx != null && p.gw != null) continue;
    const [dw, dh] = defaultSizeFor(p);
    const gw = clamp(p.gw || Math.round(((p.w || 4) / 12) * COLS) || dw, 1, COLS);
    const gh = p.gh || dh;
    if (x + gw > COLS) { x = 0; y += rowH; rowH = 0; }
    p.gx = x; p.gy = y; p.gw = gw; p.gh = gh;
    delete p.w; delete p.h;
    x += gw; rowH = Math.max(rowH, gh);
  }
}

// Built-in profile presets (overridable organisation-wide by the admin).
// User edits are only created as a local copy when EDITING -
// until then everybody sees the admin default (or the built-in default).
const PROFILE_PRESETS = ["Physisch", "VMs", "LXCs"];   // keys stay as stored; labels below
const PRESET_ORG_KIND = { "Physisch": "dash_profile_physical", "VMs": "dash_profile_vm", "LXCs": "dash_profile_lxc" };
const _presetSession = {};   // session cache of the (not persisted) default layouts
// Standard panels per device type: a client WITHOUT an assigned profile
// automatically shows the preset of its type (physical / VM / LXC).
// "__default" = explicitly the general layout of the user (old behaviour).
const TYPE_PRESET = { physical: "Physisch", vm: "VMs", lxc: "LXCs", ct: "LXCs" };
const DEFAULT_PROF = "__default";
function profOf(clientOrId) {
  const cid = typeof clientOrId === "object" && clientOrId ? clientOrId.id : clientOrId;
  if (!cid) return null;
  const stored = getClientDashProfile(cid);
  if (stored === DEFAULT_PROF) return null;
  if (stored) return stored;
  const c = (typeof clientOrId === "object" && clientOrId) || getClient(cid);
  return c ? TYPE_PRESET[effectiveDeviceType(c)] || null : null;
}

function _freshCopy(layout) {
  const copy = JSON.parse(JSON.stringify(layout));
  for (const p of copy.panels || []) p.id = nid();
  return copy;
}

function presetBaseLayout(name) {
  // Default of a preset: admin version (if set), otherwise the
  // built-in preset layout, otherwise the general default.
  const org = getOrgProfilePresets()[name];
  if (org && Array.isArray(org.panels) && org.panels.length) return _freshCopy(org);
  const builtin = builtinPresetLayout(name);
  if (builtin) return builtin;
  return orgOrBuiltinDefault();
}

function resolveProfileLayout(name, materialize) {
  // 1) The local (user-edited) version always wins.
  const profiles = getDashProfiles();
  if (profiles[name]) return profiles[name];
  // 2) Preset without a local copy: use the default. materialize=true (edit mode)
  //    creates the local copy so that changes affect ONLY this user.
  if (!PROFILE_PRESETS.includes(name)) return null;
  if (materialize) {
    profiles[name] = _presetSession[name] || presetBaseLayout(name);
    delete _presetSession[name];
    return profiles[name];
  }
  if (!_presetSession[name]) _presetSession[name] = presetBaseLayout(name);
  return _presetSession[name];
}

function currentLayout(client) {
  // Layout resolution: if THIS client has a profile assigned, the
  // profile layout is used (and edited there too). Otherwise the normal
  // default layout of the user (or org/built-in default).
  const cid = (client && client.id) || _activeClientId;
  _activeClientId = cid || _activeClientId;
  const profName = cid ? profOf(client && client.id === cid ? client : cid) : null;
  const profLayout = profName ? resolveProfileLayout(profName, getDashEdit()) : null;
  const usingProfile = !!profLayout;
  let l = usingProfile ? profLayout : getDashLayout();
  if (!l || !Array.isArray(l.panels) || !l.panels.length) {
    l = orgOrBuiltinDefault();
    if (usingProfile) getDashProfiles()[profName] = l;
    else setDashLayout(l);
  }
  for (const p of l.panels) { if (!p.id) p.id = nid(); if (p.type === "folder") migrateFolder(p); }
  migrateToGrid(l);
  // One-time adjustment: bring existing status panels to 2 grid rows
  // (afterwards the user can enlarge them freely again).
  if (!l._statusFix2) {
    let changed = false;
    for (const p of l.panels) if (p.type === "status" && p.gh > 2) { p.gh = 2; changed = true; }
    l._statusFix2 = true;
    if (changed) compact(l.panels, null);
  }
  return l;
}

function saveLayout() { scheduleSave(state); }

function panelTitle(p) {
  if (p.type === "folder") return p.title || t("overview");
  if (p.type === "text") return p.title || "Text";
  if (p.type === "cmetric") { const pr = clientPresetById(p.metric); return p.title || (pr ? pr.label : "Metric"); }
  return (LEAF_LABEL[p.type] || (() => p.type))();
}

// ---- grid geometry/collision ----
// Resolve collisions via the shared engine. Folders additionally stay
// fixed so that they do not "flee" when something is dragged onto them (client specialty).
function compactPanels(panels, active) {
  compact(panels, active, (p) => p.type === "folder");
}

// =================================================================
// Main renderer
// =================================================================
export function renderClientLayout(host, toolbarHost, client) {
  if (!host) return;
  _activeClientId = client?.id || null;
  const layout = currentLayout(client);
  const edit = getDashEdit();

  if (toolbarHost) {
    // ---- Profile selection (always visible): presets (Physical/VMs/LXCs) plus
    // own profiles. "(Default)" = the normal layout of the user.
    const profiles = getDashProfiles();
    const customNames = Object.keys(profiles).filter((n) => !PROFILE_PRESETS.includes(n)).sort((a, b) => a.localeCompare(b));
    const storedProf = getClientDashProfile(client.id) || "";
    const activeProf = profOf(client) || "";
    const autoLabel = TYPE_PRESET[effectiveDeviceType(client)];
    const isPreset = PROFILE_PRESETS.includes(activeProf);
    const profSelect = `<select data-prof-select title="${t("dl_prof_select")}" style="max-width:150px">
        <option value="" ${!storedProf ? "selected" : ""}>${esc(t("Automatic"))} (${esc(autoLabel === "Physisch" ? "Physical" : autoLabel)})</option>
        <option value="${DEFAULT_PROF}" ${storedProf === DEFAULT_PROF ? "selected" : ""}>${esc(t("General layout"))}</option>
        ${PROFILE_PRESETS.map((n) => `<option value="${esc(n)}" ${n === storedProf ? "selected" : ""}>${esc(n === "Physisch" ? "Physical" : n)}${profiles[n] ? " (customized)" : ""}</option>`).join("")}
        ${customNames.map((n) => `<option value="${esc(n)}" ${n === storedProf ? "selected" : ""}>${esc(n)}</option>`).join("")}
      </select>`;

    toolbarHost.innerHTML = edit ? `<span class="dash-edit-tools">
          ${profSelect}
          <button class="btn" data-prof-new title="${t("dl_prof_new")}">${t("dl_prof_new_btn")}</button>
          ${activeProf && !isPreset ? `<button class="btn" data-prof-rename title="${t("dl_prof_rename")}">✏️</button>` : ""}
          ${activeProf ? `<button class="btn btn-danger" data-prof-delete title="${isPreset ? t("dl_preset_discard") : t("dl_prof_delete")}">🗑</button>` : ""}
          ${activeProf && isPreset && isAdmin() ? `<button class="btn" data-prof-org title="${t("dl_prof_org")}">${t("dl_prof_org_btn")}</button>` : ""}
          <button class="btn" data-add-panel>+ Panel</button>
          <button class="btn" data-reset title="${t("dl_reset")}">${t("dl_reset_btn")}</button>
          ${isAdmin() ? `<button class="btn" data-set-default title="${t("dl_setdefault")}">${t("dl_setdefault_btn")}</button>` : ""}
          <button data-end-edit class="btn-primary" title="${t("dl_end_edit")}">${t("dl_end_edit_btn")}</button>
        </span>` : `<span class="dash-edit-tools" style="opacity:0.9">${hasGlobalPerm("customize_dashboard") ? profSelect : ""}</span>`;

    // Switch the profile for this client
    toolbarHost.querySelector("[data-prof-select]")?.addEventListener("change", (e) => {
      setClientDashProfile(client.id, e.target.value || null);
      saveLayout();
      renderClientLayout(host, toolbarHost, client);
    });
    // New profile = copy of the currently shown layout, assigned directly
    toolbarHost.querySelector("[data-prof-new]")?.addEventListener("click", async () => {
      const name = (await uiPrompt(t("dl_new_prof"), {
        description: t("dl_new_prof_desc"),
        placeholder: "Profilname" }))?.trim();
      if (!name) return;
      if (getDashProfiles()[name] && !(await uiConfirm(t("dl_overwrite_q", { name }), { okText: t("dl_overwrite"), danger: true }))) return;
      const copy = JSON.parse(JSON.stringify(layout));
      for (const p of copy.panels) p.id = nid();
      getDashProfiles()[name] = copy;
      setClientDashProfile(client.id, name);
      saveLayout();
      window.notify?.(t("dl_profile_created", { name }), "success");
      renderClientLayout(host, toolbarHost, client);
    });
    // Rename the active profile
    toolbarHost.querySelector("[data-prof-rename]")?.addEventListener("click", async () => {
      const oldName = getClientDashProfile(client.id);
      if (oldName === DEFAULT_PROF) return;
      if (!oldName) return;
      const name = (await uiPrompt("Rename profile", { value: oldName }))?.trim();
      if (!name || name === oldName) return;
      const profs = getDashProfiles();
      if (profs[name] && !(await uiConfirm(t("dl_overwrite_q", { name }), { okText: t("dl_overwrite"), danger: true }))) return;
      profs[name] = profs[oldName]; delete profs[oldName];
      // Move all client assignments to the new name
      const map = getClientDashProfileMap();
      for (const cid of Object.keys(map)) if (map[cid] === oldName) map[cid] = name;
      saveLayout(); renderClientLayout(host, toolbarHost, client);
    });
    // Delete the active profile. For PRESETS only the own customizations are
    // discarded - the preset itself stays (the default applies again).
    toolbarHost.querySelector("[data-prof-delete]")?.addEventListener("click", async () => {
      const name = profOf(client);
      if (!name) return;
      const preset = PROFILE_PRESETS.includes(name);
      if (!(await uiConfirm(preset ? t("dl_discard_q", { name }) : t("dl_delete_q", { name }), {
        description: preset
          ? "The preset then shows the default again (admin version or standard)."
          : t("dl_delete_desc"),
        okText: preset ? t("dl_discard") : t("delete"), danger: true }))) return;
      delete getDashProfiles()[name];
      delete _presetSession[name];
      if (!preset) {
        const map = getClientDashProfileMap();
        for (const cid of Object.keys(map)) if (map[cid] === name) delete map[cid];
      }
      saveLayout(); renderClientLayout(host, toolbarHost, client);
    });
    // Admin: overwrite the active preset with the current layout for ALL users
    toolbarHost.querySelector("[data-prof-org]")?.addEventListener("click", async () => {
      const name = profOf(client);
      const kind = PRESET_ORG_KIND[name];
      if (!kind) return;
      if (!(await uiConfirm(t("dl_preset_all_q", { name }), {
        description: t("u_nutzer_ohne_eigene_anpassungen_die"),
        okText: t("dl_save_all") }))) return;
      try {
        await api.setDefaultLayout(kind, layout);
        getOrgProfilePresets()[name] = JSON.parse(JSON.stringify(layout));
        window.notify?.(t("dl_preset_saved", { name }), "success");
      } catch (e) { window.notify?.(t("u_speichern_fehlgeschlagen") + e.message, "error"); }
    });

    toolbarHost.querySelector("[data-add-panel]")?.addEventListener("click", () => openAddPicker(host, toolbarHost, client, null));
    toolbarHost.querySelector("[data-reset]")?.addEventListener("click", async () => {
      const prof = profOf(client);
      if (!(await uiConfirm(prof ? t("dl_reset_prof_q", { name: prof }) : t("dl_reset_q"), { okText: t("dl_reset_ok"), danger: true }))) return;
      if (prof) getDashProfiles()[prof] = PROFILE_PRESETS.includes(prof) ? presetBaseLayout(prof) : orgOrBuiltinDefault();
      else setDashLayout(orgOrBuiltinDefault());
      saveLayout(); renderClientLayout(host, toolbarHost, client);
    });
    toolbarHost.querySelector("[data-end-edit]")?.addEventListener("click", () => {
      setDashEdit(false);
      scheduleSave(state);
      // app.js listens to this event and re-renders the view (no direct
      // panel.js import here -> avoids an import cycle).
      try { window.dispatchEvent(new CustomEvent("dashedit-changed")); } catch {}
    });
    toolbarHost.querySelector("[data-set-default]")?.addEventListener("click", async () => {
      if (!(await uiConfirm(t("dl_default_all_q"), {
        description: t("dl_default_all_desc"),
        okText: "Save as default" }))) return;
      try {
        await api.setDefaultLayout("dash", currentLayout());
        window.notify?.("Saved as organisation-wide default.", "success");
      } catch (e) { window.notify?.(t("u_speichern_fehlgeschlagen") + e.message, "error"); }
    });
  }

  const rows = neededRows(layout.panels);
  host.className = "dash-grid-layout" + (edit ? " editing" : "");
  // For targeted live updates (updateClientLayouts): mark the host and remember
  // the render context - so with new agent metrics ONLY the
  // values/SVGs can be overwritten instead of inserting the whole panel again.
  host.dataset.clientId = client.id;
  // minmax(0, 1fr) instead of 1fr: "1fr" is internally minmax(auto, 1fr), i.e. wide
  // content could stretch its column and push the grid beyond the screen.
  // With minmax(0, 1fr) ALL 5 columns are ALWAYS visible and
  // grow/shrink exactly with the screen width (like in the dashboard).
  host.style.gridTemplateColumns = `repeat(${COLS}, minmax(0, 1fr))`;
  host.style.gridAutoRows = `${ROW_H}px`;
  host.style.gap = `${GAP}px`;
  host.style.minHeight = `${rows * ROW_H + (rows - 1) * GAP}px`;
  host.innerHTML = "";

  const ctx = { host, toolbarHost, edit, layout, client };
  host._rmmCtx = ctx;

  // Empty cells as an occupiable grid (edit only).
  if (edit) renderEmptyCells(host, layout, rows, ctx);

  layout.panels.forEach((panel) => host.appendChild(buildPanel(panel, client, ctx)));

  // Outside the edit mode the grid is only as high as the VISIBLE panels: hidden
  // panels (no websites, no permission, …) and the base height of 4 rows used to
  // leave a large empty area below that could still be scrolled.
  const fitHeight = () => {
    if (edit || !host.isConnected) return;
    let bottom = 0;
    for (const p of layout.panels) {
      const card = host.querySelector(`:scope > [data-panel="${CSS.escape(String(p.id))}"]`);
      if (!card || card.style.display === "none" || card.hidden || !card.offsetHeight) continue;
      bottom = Math.max(bottom, (p.gy || 0) + (p.gh || 1));
    }
    host.style.minHeight = bottom ? `${bottom * ROW_H + (bottom - 1) * GAP}px` : "0px";
  };
  if (!edit) requestAnimationFrame(fitHeight);

  const wsPanel = layout.panels.find((p) => p.type === "websites");
  if (wsPanel) clientHasWebsites(client.id).then((has) => {
    const c = host.querySelector(`[data-panel="${wsPanel.id}"]`);
    if (c && !has && !edit) c.style.display = "none";
    fitHeight();
  });
}

// ------------------------------------------------------------------
// Targeted live update: when the agent sends new metrics, ONLY
// the values/SVGs of the affected panels are overwritten - the client panel
// (grid, cards, tabs, buttons) stays in the DOM. No flicker, no
// lost hover/edit states, no scroll jumps.
// Returns: number of updated layout hosts (0 = the view does not use
// this layout -> the caller can re-render classically).
// ------------------------------------------------------------------
export function updateClientLayouts(clientId) {
  let touched = 0;
  document.querySelectorAll(`.dash-grid-layout[data-client-id="${CSS.escape(String(clientId))}"]`).forEach((host) => {
    const ctx = host._rmmCtx;
    if (!ctx || !document.body.contains(host)) return;
    touched++;
    // IMPORTANT: ALWAYS take the client fresh from the state. After clients:changed
    // (refreshAll) state.clients is replaced by NEW objects - the old
    // ctx.client reference then got no metrics any more and the panels
    // looked "frozen". ctx.client is only a fallback now.
    ctx.client = (state.clients || []).find((c) => c.id === ctx.client?.id) || ctx.client;
    // Panel types with live metrics. notes/text/actions/websites are NEVER
    // re-rendered (the notes textarea would otherwise be destroyed while typing when
    // the agent sends new metrics).
    const LIVE_TYPES = new Set(["cmetric", "status", "metrics", "disk"]);
    // If an area currently holds the input focus (textarea/input), it is
    // skipped in this tick - never render something away under the fingers.
    const hasFocusIn = (el) => el && el.contains(document.activeElement) &&
      /^(TEXTAREA|INPUT|SELECT)$/.test(document.activeElement.tagName);
    host.querySelectorAll(":scope > .dash-lp").forEach((card) => {
      const panel = ctx.layout.panels.find((p) => String(p.id) === String(card.dataset.panel));
      if (!panel) return;
      const body = card.querySelector(":scope > .dash-lp-body");
      // Focus OR hover: replace nothing under fingers/cursor (hover flicker).
      if (!body || hasFocusIn(body) || body.matches(":hover")) return;
      if (panel.type === "cmetric") {
        // Only replace the chart content (the kind switcher stays).
        const holder = body.querySelector(".cmetric-holder");
        if (holder) renderClientMetric(holder, ctx.client, panel);
      } else if (panel.type === "folder") {
        // Only replace the content of the active tab (the tab bar stays)
        // - and ONLY if the active tab shows live data at all.
        const child = panel.children.find((c) => c.id === panel.activeChild) || panel.children[0];
        if (!child || !LIVE_TYPES.has(child.type)) return;
        const activeBody = body.querySelector(":scope > .folder-active");
        if (activeBody && !hasFocusIn(activeBody)) renderActiveChild(activeBody, panel, ctx.client, ctx);
      } else if (LIVE_TYPES.has(panel.type)) {
        // Status/metrics/disk: only refill the body of this one card.
        fillPanelBody(body, panel, ctx.client, ctx);
      }
    });
  });
  return touched;
}

// Render occupiable empty cells (a click opens the picker at this position).
function renderEmptyCells(host, layout, rows, ctx) {
  const occ = Array.from({ length: rows }, () => Array(COLS).fill(false));
  for (const p of layout.panels)
    for (let y = p.gy; y < p.gy + p.gh; y++)
      for (let x = p.gx; x < p.gx + p.gw; x++)
        if (occ[y]) occ[y][x] = true;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < COLS; x++) {
      if (occ[y][x]) continue;
      const cell = document.createElement("button");
      cell.className = "grid-empty-cell";
      cell.style.gridColumn = `${x + 1} / span 1`;
      cell.style.gridRow = `${y + 1} / span 1`;
      cell.title = t("dl_cell_hint");
      cell.innerHTML = "<span>+</span>";
      cell.addEventListener("click", () => openAddPicker(host, ctx.toolbarHost, ctx.client, { gx: x, gy: y }));
      host.appendChild(cell);
    }
  }
}

// =================================================================
// Panel card
// =================================================================
function buildPanel(panel, client, ctx) {
  const { host, toolbarHost, edit, layout } = ctx;
  const card = document.createElement("div");
  card.className = "panel dash-lp";
  card.dataset.panel = panel.id;
  applyGridPos(card, panel);

  const head = document.createElement("div");
  head.className = "dash-lp-head";
  const titleEl = document.createElement("span");
  titleEl.className = "dash-lp-title";
  titleEl.textContent = panelTitle(panel);
  head.appendChild(titleEl);

  const tools = document.createElement("span");
  tools.className = "dash-lp-tools";
  const popBtn = document.createElement("button");
  popBtn.className = "dash-lp-btn"; popBtn.title = t("dl_popout"); popBtn.textContent = "↗️";
  popBtn.addEventListener("click", (e) => { e.stopPropagation(); detachPanel(panel, client); });
  // Widgets with areas (Status, Actions): choose what they show. In a folder the gear
  // belongs to the open tab.
  if (hasGlobalPerm("customize_dashboard")) {
    const cfg = document.createElement("button");
    cfg.className = "dash-lp-btn"; cfg.title = "Choose what is shown"; cfg.textContent = "⚙️";
    const target = () => (panel.type === "folder" ? panel.children.find((c) => c.id === panel.activeChild) || panel.children[0] : panel);
    const sync = () => { cfg.style.display = PART_AREAS[target()?.type] ? "" : "none"; };
    cfg.addEventListener("click", (e) => {
      e.stopPropagation();
      const p = target();
      if (p) chooseAreas(p, ctx.client || client, () => fillPanelBody(card.querySelector(":scope > .dash-lp-body"), panel, ctx.client || client, ctx));
    });
    (ctx.gears = ctx.gears || {})[panel.id] = sync; sync();
    tools.appendChild(cfg);
  }
  tools.appendChild(popBtn);
  if (edit) {
    {
      // Own name for EVERY client widget (not only folder/text) - like
      // the fleet widgets in the dashboard. Empty = default title.
      const ren = document.createElement("button");
      ren.className = "dash-lp-btn"; ren.title = "Give it an own name"; ren.textContent = "✏️";
      ren.addEventListener("click", async (e) => {
        e.stopPropagation();
        const name = await uiPrompt(t("u_widget_namen_andern"), {
          description: "Leave empty = default title.", value: panel.title || "" });
        if (name !== null) { panel.title = name.trim() || null; saveLayout(); titleEl.textContent = panelTitle(panel); }
      });
      tools.appendChild(ren);
    }
    const del = document.createElement("button");
    del.className = "dash-lp-btn"; del.title = "Remove"; del.textContent = "✕";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      layout.panels = layout.panels.filter((p) => p.id !== panel.id);
      saveLayout(); renderClientLayout(host, toolbarHost, client);
    });
    tools.appendChild(del);
  }
  head.appendChild(tools);
  card.appendChild(head);

  const bodyEl = document.createElement("div");
  bodyEl.className = "dash-lp-body";
  card.appendChild(bodyEl);
  fillPanelBody(bodyEl, panel, client, ctx);

  attachGridDrag(card, head, panel, client, ctx);
  if (edit) attachGridResize(card, panel, client, ctx);
  return card;
}

// Dialog "what does this widget show?" - every area has its own switch and takes effect at once.
function chooseAreas(panel, client, redraw) {
  const m = uiModal(esc(panelTitle(panel)), `<div style="display:flex;flex-direction:column;gap:10px">
    ${PART_AREAS[panel.type].map(([id, name, hint]) => `<label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer">
      <input type="checkbox" data-area="${id}" style="margin-top:3px" ${panel.show?.[id] === false ? "" : "checked"}>
      <span><b>${name}</b><br><span style="color:var(--subtext);font-size:12px">${hint}</span></span></label>`).join("")}
    <div style="color:var(--subtext);font-size:12px">Applies to all devices that use this layout.</div></div>
    <div style="display:flex;justify-content:flex-end;margin-top:14px"><button class="btn-primary" data-x>Done</button></div>`, { width: 420 });
  m.el.querySelectorAll("[data-area]").forEach((c) => c.addEventListener("change", () => {
    const show = { ...(panel.show || {}) };
    if (c.checked) delete show[c.dataset.area]; else show[c.dataset.area] = false;
    if (Object.keys(show).length) panel.show = show; else delete panel.show;
    // A preset without own changes becomes the user's own copy (same object, so "panel" stays valid).
    const prof = profOf(client);
    if (prof) resolveProfileLayout(prof, true);
    saveLayout(); redraw();
  }));
}

// Reposition all cards (except the one being dragged).
function applyAllPositions(host, layout, exceptId) {
  for (const p of layout.panels) {
    if (p.id === exceptId) continue;
    const c = host.querySelector(`.dash-lp[data-panel="${p.id}"]`);
    if (c) applyGridPos(c, p);
  }
}

function fillPanelBody(bodyEl, panel, client, ctx) {
  bodyEl.innerHTML = ""; bodyEl.className = "dash-lp-body";
  if (panel.type === "status") return renderStatusPart(bodyEl, client, panel.show);
  if (panel.type === "actions") { bodyEl.classList.add("actions-panel"); return renderActionsPart(bodyEl, client, panel.show); }
  if (panel.type === "websites") { bodyEl.classList.add("actions-panel"); return renderWebsitesPart(bodyEl, client); }
  if (panel.type === "metrics" || panel.type === "notes" || panel.type === "disk") {
    bodyEl.classList.add("overview-content");
    return renderOverviewSub(bodyEl, client, panel.type, () => fillPanelBody(bodyEl, panel, client, ctx));
  }
  if (panel.type === "text") return renderTextPanel(bodyEl, panel, client, ctx);
  if (panel.type === "warranty") return renderWarrantyPart(bodyEl, panel, client, ctx);
  if (panel.type === "children") { bodyEl.classList.add("actions-panel"); return renderChildrenPart(bodyEl, client); }
  if (panel.type === "patches") { bodyEl.classList.add("actions-panel"); return renderPatchesPart(bodyEl, client); }
  if (panel.type === "cmetric") return renderCMetric(bodyEl, panel, client, ctx);
  if (panel.type === "folder") return renderFolder(bodyEl, panel, client, ctx);
}

// ---------------- TEXT ----------------
function renderTextPanel(bodyEl, panel, client, ctx) {
  const edit = !!(ctx && ctx.edit);
  const div = document.createElement("div");
  div.className = "widget-text";
  div.innerHTML = panel.text ? esc(panel.text).replace(/\n/g, "<br>")
    : `<span style="color:var(--subtext)">${edit ? "Double-click to edit." : "Empty."}</span>`;
  bodyEl.appendChild(div);
  if (edit) {
    div.addEventListener("dblclick", () => {
      const ta = document.createElement("textarea");
      ta.className = "widget-text-edit"; ta.value = panel.text || "";
      bodyEl.innerHTML = ""; bodyEl.appendChild(ta); ta.focus();
      const finish = () => { panel.text = ta.value; saveLayout(); fillPanelBody(bodyEl, panel, client, ctx); };
      ta.addEventListener("blur", finish);
      ta.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); ta.blur(); }
        if (e.key === "Escape") { e.preventDefault(); fillPanelBody(bodyEl, panel, client, ctx); }
      });
    });
  }
}

// ---------------- WARRANTY (per client) ----------------
// Shows the remaining warranty time of THIS client. The date comes from
// client.warranty_until (stored on the server, so the same for all users)
// and can be set right here in edit mode - without the
// detour via "Edit client".
function renderWarrantyPart(bodyEl, panel, client, ctx) {
  const edit = !!(ctx && ctx.edit);
  // Changing the warranty needs the OWN client permission 'set_warranty'
  // (manage_clients automatically covers it on the server).
  const mayEdit = isAdmin() || hasClientPerm(client.id, "set_warranty");
  const info = warrantyInfo(client.warranty_until);

  const wrap = document.createElement("div");
  wrap.style.cssText = "display:flex;flex-direction:column;justify-content:center;gap:6px;padding:6px 10px;height:100%;box-sizing:border-box";
  wrap.innerHTML = `
    <div style="font-size:20px;font-weight:800;color:${info.color};line-height:1.15;overflow-wrap:anywhere">${esc(info.text)}</div>
    <div style="font-size:12px;color:var(--subtext)">${esc(info.sub)}</div>`;

  if (edit && mayEdit) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:6px;align-items:center;margin-top:2px";
    const inp = document.createElement("input");
    inp.type = "date";
    inp.style.cssText = "flex:1;min-width:0";
    if (client.warranty_until) inp.value = new Date(client.warranty_until).toISOString().slice(0, 10);
    inp.addEventListener("mousedown", (e) => e.stopPropagation());   // prevent dragging the panel
    inp.addEventListener("change", async () => {
      const until = inp.value ? new Date(inp.value + "T23:59:59").getTime() : null;
      try {
        await api.updateClient(client.id, { warranty_until: until });
        client.warranty_until = until;                 // keep the local state in step
        const inState = (state.clients || []).find((c) => c.id === client.id);
        if (inState) inState.warranty_until = until;
        window.notify?.("Warranty date saved", "success");
        fillPanelBody(bodyEl, panel, client, ctx);
      } catch (e) { window.notify?.(t("u_speichern_fehlgeschlagen") + e.message, "error"); }
    });
    row.appendChild(inp);
    wrap.appendChild(row);
  } else if (!client.warranty_until) {
    const hint = document.createElement("div");
    hint.style.cssText = "font-size:11.5px;color:var(--subtext)";
    hint.textContent = mayEdit
      ? "Set it in the edit mode of this dashboard."
      : "No warranty date stored (permission “Set warranty date” is missing).";
    wrap.appendChild(hint);
  }
  bodyEl.appendChild(wrap);
}

// ---------------- cmetric ----------------
function renderCMetric(bodyEl, panel, client, ctx) {
  const edit = !!(ctx && ctx.edit);
  const preset = clientPresetById(panel.metric);
  bodyEl.className = "dash-lp-body cmetric-body";
  // IMPORTANT: always empty the body first. Previously, when switching the
  // chart type, the new content was only APPENDED - the widget "acted up"
  // until the agent sent metrics the next time and everything was rebuilt
  // fresh. Now the view switches cleanly at once.
  bodyEl.innerHTML = "";
  if (preset && !presetAvailable(preset, client.device_type)) {
    const card = bodyEl.closest(".dash-lp");
    // IMPORTANT: if the widget lives in a FOLDER, the surrounding card is the
    // folder itself - it must NOT be hidden, otherwise the whole folder
    // including its tabs disappears and nothing can be changed any more. In the folder
    // the hint is shown instead.
    const inFolder = !!bodyEl.closest(".folder-active");
    if (!edit && !inFolder) { if (card) card.style.display = "none"; return; }
    bodyEl.innerHTML = `<div class="cmetric-na">${t("dl_na_on", { kind: { lxc: "LXC", ct: "CT" }[client.device_type] || "VM" })}</div>`;
    return;
  }
  const kindsAvail = preset ? availableClientKinds(preset) : [];
  if (edit && preset && kindsAvail.length > 1) {
    const bar = document.createElement("div"); bar.className = "cmetric-kinds";
    const KIND_ICON = { number: "🔢", gauge: "🎯", donut: "🍩", line: "📈", bars: "📊", info: "🏷️",
      area: "⛰️", spark: "〰️", progress: "▶️", ring: "⭕", stat: "🔺", columns: "📶" };
    bar.innerHTML = kindsAvail.map((k) =>
      `<button class="cmetric-kind ${((panel.kind || preset.charts[0]) === k) ? "active" : ""}" data-kind="${k}" title="${k}">${KIND_ICON[k] || k}</button>`).join("");
    bodyEl.appendChild(bar);
    bar.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", (e) => {
      e.stopPropagation(); panel.kind = b.dataset.kind; saveLayout(); renderCMetric(bodyEl, panel, client, ctx);
    }));
  }
  const holder = document.createElement("div"); holder.className = "cmetric-holder";
  bodyEl.appendChild(holder);
  renderClientMetric(holder, client, panel);
}

// ---------------- FOLDER (tabs) ----------------
function renderFolder(bodyEl, folder, client, ctx) {
  migrateFolder(folder);
  const edit = !!(ctx && ctx.edit);
  bodyEl.classList.add("folder-panel");
  const tabbar = document.createElement("div"); tabbar.className = "tab-bar dash-folder-tabs";
  const activeBody = document.createElement("div"); activeBody.className = "folder-active overview-content";
  if (!folder.children.length) {
    tabbar.innerHTML = `<span style="color:var(--subtext);font-size:12px">empty folder</span>`;
    if (edit) activeBody.innerHTML = `<div class="folder-drop-hint">Drag a panel here</div>`;
  }
  folder.children.forEach((child) => {
    if (!folder.activeChild) folder.activeChild = child.id;
    const tab = document.createElement("button");
    tab.className = "tab-btn dash-folder-tab" + (folder.activeChild === child.id ? " active" : "");
    tab.textContent = panelTitle(child); tab.dataset.child = child.id;
    attachTabInteraction(tab, folder, child, client, ctx);
    tabbar.appendChild(tab);
  });
  bodyEl.appendChild(tabbar); bodyEl.appendChild(activeBody);
  renderActiveChild(activeBody, folder, client, ctx);
}
function renderActiveChild(activeBody, folder, client, ctx) {
  activeBody.innerHTML = "";
  const child = folder.children.find((c) => c.id === folder.activeChild) || folder.children[0];
  if (!child) return;
  folder.activeChild = child.id;
  ctx?.gears?.[folder.id]?.();
  const inner = document.createElement("div"); activeBody.appendChild(inner);
  fillPanelBody(inner, child, client, ctx);
}

function attachTabInteraction(tab, folder, child, client, ctx) {
  const { host, toolbarHost, edit } = ctx;
  tab.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY;
    let dragging = false; const tabbar = tab.parentElement;
    function move(ev) {
      if (!dragging && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 5) {
        if (!edit) return;
        dragging = true; document.body.classList.add("dash-dragging"); tab.classList.add("tab-dragging");
      }
      if (!dragging) return;
      const f = folderUnder(ev.clientX, ev.clientY, host, null, child);
      host.querySelectorAll(".dash-lp.folder-hover").forEach((c) => c.classList.remove("folder-hover"));
      if (f && f.dataset.panel !== folder.id) f.classList.add("folder-hover");
      else if (tabbar) {
        const sibs = [...tabbar.querySelectorAll(".dash-folder-tab")].filter((x) => x !== tab);
        let placed = false;
        for (const s of sibs) { const r = s.getBoundingClientRect(); if (ev.clientX < r.left + r.width / 2) { tabbar.insertBefore(tab, s); placed = true; break; } }
        if (!placed) tabbar.appendChild(tab);
      }
    }
    function up(ev) {
      document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up);
      document.body.classList.remove("dash-dragging");
      host.querySelectorAll(".dash-lp.folder-hover").forEach((c) => c.classList.remove("folder-hover"));
      tab.classList.remove("tab-dragging");
      if (!dragging) { folder.activeChild = child.id; saveLayout(); renderClientLayout(host, toolbarHost, client); return; }
      const layout = (host._rmmCtx && host._rmmCtx.layout) || currentLayout(client);
      const targetCard = folderUnder(ev.clientX, ev.clientY, host, null, child);
      if (targetCard && targetCard.dataset.panel !== folder.id) {
        const tf = layout.panels.find((p) => p.id === targetCard.dataset.panel);
        if (tf) {
          folder.children = folder.children.filter((c) => c.id !== child.id);
          if (folder.activeChild === child.id) folder.activeChild = folder.children[0]?.id || null;
          (tf.children ||= []).push(child); tf.activeChild = child.id;
          saveLayout(); renderClientLayout(host, toolbarHost, client); return;
        }
      }
      if (targetCard && targetCard.dataset.panel === folder.id) {
        const order = [...tabbar.querySelectorAll(".dash-folder-tab")].map((x) => x.dataset.child);
        folder.children.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        folder.activeChild = child.id; saveLayout(); renderClientLayout(host, toolbarHost, client); return;
      }
      // Drag out of the folder -> own panel at the grid cell.
      folder.children = folder.children.filter((c) => c.id !== child.id);
      if (folder.activeChild === child.id) folder.activeChild = folder.children[0]?.id || null;
      const [dw, dh] = defaultSizeFor(child);
      child.gw = dw; child.gh = dh;
      const cell = cellFromPoint(host, ev.clientX, ev.clientY, dw);
      child.gx = cell.gx; child.gy = cell.gy;
      layout.panels.push(child);
      compactPanels(layout.panels, child);
      saveLayout(); renderClientLayout(host, toolbarHost, client);
    }
    document.addEventListener("mousemove", move); document.addEventListener("mouseup", up);
  });
}

// =================================================================
// Picker
// =================================================================
function openAddPicker(host, toolbarHost, client, atCell) {
  _activeClientId = client?.id || _activeClientId;
  const back = document.createElement("div");
  back.className = "widget-picker-back";
  back.innerHTML = `
    <div class="widget-picker">
      <div class="wp-head"><strong>${t("dl_add_panel")}${atCell ? ` (${t("dl_cell")} ${atCell.gx + 1},${atCell.gy + 1})` : ""}</strong><button class="dash-lp-btn" data-close>✕</button></div>
      <div class="wp-body">
        ${ADDABLE_FN().map(([group, items]) => `
          <div class="wp-group-title">${esc(groupLabel(group))}</div>
          <div class="wp-grid">
            ${items.map((it) => `<button class="wp-item" data-type="${esc(it.type)}"><span class="wp-item-label">${esc(it.label)}</span></button>`).join("")}
          </div>`).join("")}
        <div class="wp-group-title" style="margin-top:20px;color:var(--accent)">📡 Telemetry metrics</div>
        ${clientPresetsByGroup(client.device_type).map(([group, presets]) => `
          <div class="wp-group-title">${esc(groupLabel(group))}</div>
          <div class="wp-grid">
            ${presets.map((pr) => `<button class="wp-item" data-metric="${esc(pr.id)}"><span class="wp-item-label">${esc(pr.label)}</span><span class="wp-item-kinds">${pr.charts.join(" · ")}</span></button>`).join("")}
          </div>`).join("")}
      </div>
    </div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  back.querySelector("[data-close]").addEventListener("click", close);
  back.querySelectorAll(".wp-item").forEach((b) => b.addEventListener("click", async () => {
    // Close the picker AT ONCE: for a folder an input dialog opens
    // afterwards - it used to lie BEHIND the "Add panel" window
    // (picker z-index 8000 > dialog 6000) and nothing could be entered.
    close();
    if (b.dataset.metric) addMetricPanel(b.dataset.metric, atCell);
    else await addPanelType(b.dataset.type, atCell);   // waits for the folder name dialog if needed
    renderClientLayout(host, toolbarHost, client);
  }));
}

function placeNew(panel, atCell) {
  const layout = currentLayout();
  const [dw, dh] = defaultSizeFor(panel);
  panel.gw = clamp(dw, 1, COLS); panel.gh = dh;
  if (atCell) {
    panel.gx = clamp(atCell.gx, 0, COLS - panel.gw); panel.gy = Math.max(0, atCell.gy);
  } else {
    const spot = findFreeSpot(layout.panels, panel.gw, panel.gh);
    panel.gx = spot.gx; panel.gy = spot.gy;
  }
  layout.panels.push(panel);
  compactPanels(layout.panels, panel);   // stack existing ones downwards if needed
  saveLayout();
}
async function addPanelType(type, atCell) {
  if (type === "folder") {
    const name = await uiPrompt("Create new folder", { description: "Name of the folder:", value: "New folder" });
    if (name === null) return;
    placeNew({ id: nid(), type: "folder", title: name.trim() || "Folder", children: [], activeChild: null }, atCell);
  } else if (type === "text") {
    placeNew({ id: nid(), type: "text", title: "Text", text: "" }, atCell);
  } else {
    placeNew({ id: nid(), type }, atCell);
  }
}
function addMetricPanel(metricId, atCell) {
  const preset = clientPresetById(metricId); if (!preset) return;
  placeNew({ id: nid(), type: "cmetric", metric: metricId, kind: preset.charts[0] }, atCell);
}

// =================================================================
// Detach
// =================================================================
export function detachPanel(panel, client) {
  if (panel.type === "cmetric") {
    openWindow({ singleton: true, key: `panelpart-${client.id}-cmetric-${panel.id}`, appId: "panelpart",
      title: `${panelTitle(panel)} — ${client.hostname}`,
      props: { clientId: client.id, part: "cmetric", metric: panel.metric, kind: panel.kind, partTitle: panelTitle(panel) },
      clientColor: client.color, w: 420, h: 320 });
    return;
  }
  const isFolder = panel.type === "folder";
  // BUGFIX "always cmetrics instead of the actual one": previously only the
  // TYPES of the children were passed for folders (children.map(c => c.type)). Self-
  // added metric widgets (type "cmetric") lost metric/kind that way
  // and were rendered generically/wrongly in the detached window. Now
  // the COMPLETE panel definitions (incl. metric, kind, title)
  // are passed; "subs" stays for old persisted windows.
  const childClones = isFolder
    ? panel.children.map((c) => {
        const clone = JSON.parse(JSON.stringify(c));
        clone._label = panelTitle(c);
        return clone;
      })
    : null;
  openWindow({
    singleton: true,
    key: `panelpart-${client.id}-${panel.type}-${panel.id}`, appId: "panelpart",
    title: `${panelTitle(panel)} — ${client.hostname}`,
    props: { clientId: client.id, part: isFolder ? "folder" : panel.type,
      panels: childClones,
      activePanelId: isFolder ? (panel.activeChild || null) : null,
      subs: isFolder ? panel.children.map((c) => c.type) : null,
      activeSub: isFolder ? (panel.children.find((c) => c.id === panel.activeChild)?.type || null) : null,
      show: panel.show || null, partTitle: panelTitle(panel) },
    clientColor: client.color, w: isFolder ? 720 : 380, h: isFolder ? 520 : 420,
  });
}

// =================================================================
// Grid drag (move with snapping + stacking downwards)
// =================================================================
function cellFromPoint(host, cx, cy, gw = 1) {
  const { rect, cw } = cellSize(host);
  let gx = Math.floor((cx - rect.left) / (cw + GAP));
  let gy = Math.floor((cy - rect.top) / (ROW_H + GAP));
  gx = clamp(gx, 0, COLS - gw); gy = Math.max(0, gy);
  return { gx, gy };
}

function attachGridDrag(card, head, panel, client, ctx) {
  const { host, toolbarHost, edit, layout } = ctx;
  head.addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) return;
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX, startY = e.clientY;
    const rect0 = card.getBoundingClientRect();
    const grabX = e.clientX - rect0.left, grabY = e.clientY - rect0.top;
    // Remember the start positions of ALL panels so that everything jumps back
    // to its place when moving away (instead of "falling down" for good).
    const snap = layout.panels.map((p) => ({ p, gx: p.gx, gy: p.gy }));
    const restoreSnap = () => { for (const s of snap) { s.p.gx = s.gx; s.p.gy = s.gy; } };
    let mode = null, preview = null, overFolder = null;

    function begin() {
      mode = "drag";
      document.body.classList.add("dash-dragging");
      card.classList.add("dragging");
      card.style.position = "fixed"; card.style.margin = "0";
      // IMPORTANT: set left/top explicitly to 0! Without it a
      // fixed card stays at its "static" position (= old grid cell)
      // and translate() adds on top -> the further down/right
      // the panel was, the bigger the offset while dragging.
      card.style.left = "0"; card.style.top = "0";
      card.style.width = `${rect0.width}px`; card.style.height = `${rect0.height}px`;
      card.style.zIndex = "9999"; card.style.pointerEvents = "none"; card.style.willChange = "transform";
      preview = document.createElement("div"); preview.className = "grid-drop-preview"; host.appendChild(preview);
      moveTo(e.clientX, e.clientY);
    }
    function moveTo(cx, cy) { card.style.transform = `translate(${cx - grabX}px, ${cy - grabY}px) scale(1.01)`; }

    function onMove(ev) {
      const dist = Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY);
      if (!mode && dist > 5) {
        const r = host.getBoundingClientRect();
        const outside = ev.clientX < r.left - 30 || ev.clientX > r.right + 30 || ev.clientY < r.top - 50 || ev.clientY > r.bottom + 120;
        if (edit && !outside) begin(); else { mode = "detach"; card.classList.add("detach-hint"); }
      }
      if (mode !== "drag") return;
      moveTo(ev.clientX, ev.clientY);
      restoreSnap();                             // always from stable positions
      const cell = cellFromPoint(host, ev.clientX, ev.clientY, panel.gw);
      const cand = { gx: cell.gx, gy: cell.gy, gw: panel.gw, gh: panel.gh };
      // Does the target cell overlap a folder? -> drop into the folder, do NOT
      // re-sort (the folder stays exactly in place).
      const fp = layout.panels.find((p) => p !== panel && p.type === "folder" && overlap(cand, p));
      host.querySelectorAll(".dash-lp.folder-hover").forEach((c) => c.classList.remove("folder-hover"));
      if (fp) {
        overFolder = host.querySelector(`.dash-lp[data-panel="${fp.id}"]`);
        if (overFolder) overFolder.classList.add("folder-hover");
        if (preview) preview.style.display = "none";
        applyAllPositions(host, layout, panel.id);   // leave everything on the snapshot
      } else {
        overFolder = null;
        if (preview) preview.style.display = "";
        panel.gx = cell.gx; panel.gy = cell.gy;
        if (preview) { preview.style.gridColumn = `${panel.gx + 1} / span ${panel.gw}`; preview.style.gridRow = `${panel.gy + 1} / span ${panel.gh}`; }
        compactPanels(layout.panels, panel);
        applyAllPositions(host, layout, panel.id);
        growHostIfNeeded(host, layout.panels);
      }
    }
    function onUp(ev) {
      document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp);
      document.body.classList.remove("dash-dragging");
      if (preview) preview.remove();
      host.querySelectorAll(".dash-lp.folder-hover").forEach((c) => c.classList.remove("folder-hover"));
      if (mode === "drag") {
        for (const p of ["position", "margin", "width", "height", "left", "top", "zIndex", "pointerEvents", "willChange", "transform"]) card.style[p] = "";
        card.classList.remove("dragging");
        if (overFolder && overFolder.dataset.panel !== panel.id) {
          const folder = layout.panels.find((p) => p.id === overFolder.dataset.panel);
          if (folder) {
            layout.panels = layout.panels.filter((p) => p.id !== panel.id);
            (folder.children ||= []).push(panel); folder.activeChild = panel.id;
            saveLayout(); renderClientLayout(host, toolbarHost, client); return;
          }
        }
        compactPanels(layout.panels, panel);
        saveLayout(); renderClientLayout(host, toolbarHost, client);
      } else if (mode === "detach") {
        card.classList.remove("detach-hint"); detachPanel(panel, client);
      }
    }
    document.addEventListener("mousemove", onMove); document.addEventListener("mouseup", onUp);
  });
}


// =================================================================
// Grid resize (width/height in whole cells, with snapping)
// =================================================================
function attachGridResize(card, panel, client, ctx) {
  const { host, toolbarHost, layout } = ctx;
  const gx = document.createElement("div"); gx.className = "tile-grip tile-grip-x";
  const gy = document.createElement("div"); gy.className = "tile-grip tile-grip-y";
  const gc = document.createElement("div"); gc.className = "tile-grip tile-grip-xy";
  card.appendChild(gx); card.appendChild(gy); card.appendChild(gc);

  function startResize(axis) {
    return (e) => {
      e.preventDefault(); e.stopPropagation();
      document.body.classList.add("dash-dragging");
      const { cw } = cellSize(host);
      const rect0 = card.getBoundingClientRect();
      const startGW = panel.gw, startGH = panel.gh;
      const snap = layout.panels.map((p) => ({ p, gx: p.gx, gy: p.gy }));
      const restoreSnap = () => { for (const s of snap) { s.p.gx = s.gx; s.p.gy = s.gy; } };
      function move(ev) {
        if (axis !== "y") {
          const px = ev.clientX - rect0.left;
          panel.gw = clamp(Math.round(px / (cw + GAP)) || 1, 1, COLS - panel.gx);
        }
        if (axis !== "x") {
          const py = ev.clientY - rect0.top;
          panel.gh = clamp(Math.round(py / (ROW_H + GAP)) || 1, 1, 20);
        }
        restoreSnap();
        applyGridPos(card, panel);
        compactPanels(layout.panels, panel);
        applyAllPositions(host, layout, panel.id);
        growHostIfNeeded(host, layout.panels);
      }
      function up() {
        document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up);
        document.body.classList.remove("dash-dragging");
        if (panel.gw !== startGW || panel.gh !== startGH) { compactPanels(layout.panels, panel); saveLayout(); renderClientLayout(host, toolbarHost, client); }
      }
      document.addEventListener("mousemove", move); document.addEventListener("mouseup", up);
    };
  }
  gx.addEventListener("mousedown", startResize("x"));
  gy.addEventListener("mousedown", startResize("y"));
  gc.addEventListener("mousedown", startResize("xy"));
}

// =================================================================
// Helpers
// =================================================================
function folderUnder(x, y, host, exclude, draggedPanel) {
  if (draggedPanel && draggedPanel.type === "folder") return null;
  const cards = [...host.querySelectorAll(".dash-lp")].filter((c) => c !== exclude);
  const _lay = (host._rmmCtx && host._rmmCtx.layout) || currentLayout();
  for (const c of cards) {
    const p = _lay.panels.find((pp) => pp.id === c.dataset.panel);
    if (!p || p.type !== "folder") continue;
    const r = c.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return c;
  }
  return null;
}
