// fleetdash.js
// ------------
// User-defined, modular area of the fleet dashboard. The user
// can add widgets (numbers, donuts, gauges, line charts, pies, bars, tables
// and free text blocks), re-order them by dragging, drag their width,
// detach them as an own window and - for text - edit them directly.
//
// Everything is stored per user (persist.js -> fleetWidgets). The edit mode
// is the same global switch as in the client view (profile).
//
// GRID: the complete grid code (host setup, empty cells, drag with
// snapping + drop preview, resize in whole cells snapping to the
// grid borders, collision resolution) is a 1:1 copy from the
// client view (dashlayout.js). The grid cells themselves are always exactly
// the same size (minmax(0,1fr)); widgets can span whole cells.

import { state, isAdmin } from "./state.js";
import { esc, uiConfirm, uiPrompt } from "./utils.js";
import {
  getFleetWidgets, setFleetWidgets, getDashEdit, setDashEdit, scheduleSave,
  getOrgDefaultFleet,
} from "./persist.js";
import { presetsByGroup, presetById, groupLabel } from "./metriccatalog.js";
import { renderWidgetBody, widgetTitle, pushWidgetHistory, availableKinds } from "./dashwidgets.js";
import { openWindow } from "./windowmanager.js";
import { api } from "./api.js";
import { t } from "./i18n.js";
// SHARED grid engine (identical to the client view/dashlayout.js).
import {
  COLS, BASE_ROWS, ROW_H, GAP, clamp, overlap, clampTile, compact, neededRows,
  findFreeSpot, cellSize, applyGridPos, growHostIfNeeded,
} from "./gridengine.js";

let _uid = 0;
const nid = () => `w-${Date.now().toString(36)}-${(_uid++).toString(36)}`;

// Grid constants come from gridengine.js (shared with dashlayout).

function defaults() {
  // Prefer the admin default (if set), otherwise the built-in default.
  const org = getOrgDefaultFleet();
  if (Array.isArray(org) && org.length) {
    const clone = JSON.parse(JSON.stringify(org));
    for (const wdg of clone) wdg.id = nid();   // fresh IDs per user
    return clone;
  }
  return builtinDefaults();
}
function builtinDefaults() {
  // Widths in GRID COLUMNS (1..5), heights in px snapped to height units.
  // The three fleet overview donuts each fit into ONE height unit.
  return [
    { id: nid(), preset: "fleet.statusDonut", kind: "fleetdonut", gx: 0, gy: 0, gw: 1, gh: 1 },
    { id: nid(), preset: "fleet.osDonut", kind: "fleetdonut", gx: 1, gy: 0, gw: 1, gh: 1 },
    { id: nid(), preset: "fleet.versionDonut", kind: "fleetdonut", gx: 2, gy: 0, gw: 1, gh: 1 },
    { id: nid(), preset: "fleet.online", kind: "donut", gx: 3, gy: 0, gw: 1, gh: 1 },
    { id: nid(), preset: "fleet.cpuLoadAvg", kind: "gauge", gx: 4, gy: 0, gw: 1, gh: 1 },
    { id: nid(), preset: "fleet.ramLoadAvg", kind: "gauge", gx: 0, gy: 1, gw: 1, gh: 1 },
    { id: nid(), preset: "fleet.gpuLoadAvg", kind: "gauge", gx: 1, gy: 1, gw: 1, gh: 1 },
    { id: nid(), preset: "fleet.power", kind: "number", gx: 2, gy: 1, gw: 1, gh: 1 },
    { id: nid(), preset: "host.cpuLoad", kind: "bar", gx: 3, gy: 1, gw: 1, gh: 1 },
    { id: nid(), preset: "fleet.osDist", kind: "pie", gx: 0, gy: 2, gw: 1, gh: 1 },
  ];
}

// One-time migration: the former FIXED "fleet overview" (three donuts
// at the bottom of the dashboard) is appended as normal widgets - after that they
// can be moved, edited, deleted freely and inserted again via "+ Widget".
const _OVERVIEW_MIGRATION_KEY = "rmm_fleet_overview_widgets_v1";

function widgets() {
  let w = getFleetWidgets();
  if (!Array.isArray(w)) { w = defaults(); setFleetWidgets(w); }
  let migrated = false;
  try { migrated = !!localStorage.getItem(_OVERVIEW_MIGRATION_KEY); } catch {}
  if (!migrated) {
    try { localStorage.setItem(_OVERVIEW_MIGRATION_KEY, "1"); } catch {}
    if (!w.some((x) => x.preset === "fleet.statusDonut")) {
      w.push(
        { id: nid(), preset: "fleet.statusDonut", kind: "fleetdonut", w: 4 },
        { id: nid(), preset: "fleet.osDonut", kind: "fleetdonut", w: 4 },
        { id: nid(), preset: "fleet.versionDonut", kind: "fleetdonut", w: 4 },
      );
      setFleetWidgets(w);
      save();
    }
  }
  // One-time migration to the grid model of the client panel
  // (gx/gy/gw/gh, 5 columns). Old pixel/12-column fields (w/h) are
  // discarded: every widget gets ONE grid cell as default size and
  // is placed again without gaps. After that the dashboard grid is exactly
  // like in the client view.
  let gridV2 = false;
  try { gridV2 = !!localStorage.getItem("rmm_fleet_grid_cells_v2"); } catch {}
  if (!gridV2) {
    try { localStorage.setItem("rmm_fleet_grid_cells_v2", "1"); } catch {}
    for (const x of w) {
      delete x.w; delete x.h;                     // remove old fields
      delete x.gx; delete x.gy;                   // position is assigned anew
      x.gw = 1; x.gh = 1;                         // default: one grid cell
    }
    setFleetWidgets(w); save();
  }
  // The former FREELY configurable warranty widget (own date in the widget)
  // no longer exists: in the dashboard the warranties of the CLIENTS count.
  // Already created widgets are therefore switched once to the warranty
  // overview (the position is kept).
  let convertedWarranty = false;
  for (const x of w) {
    if (x.kind === "warranty") {
      x.preset = "fleet.warrantyOverview";
      x.kind = "warrantylist";
      delete x.until; delete x.since; delete x.label;
      if ((x.gw || 1) < 2) x.gw = 2;
      if ((x.gh || 1) < 2) x.gh = 2;
      convertedWarranty = true;
    }
  }
  if (convertedWarranty) { setFleetWidgets(w); save(); }

  for (const x of w) {
    if (!x.id) x.id = nid();
  }
  return w;
}
function save() { scheduleSave(state); }

// ---- grid geometry/collision ----
// Resolve collisions via the shared engine - EXACTLY like in the
// client view (dashlayout.js), incl. the folder special case (the dashboard
// has no folders, so the predicate simply never applies).
function compactPanels(panels, active) {
  compact(panels, active, (p) => p.type === "folder");
}

// ---- Widget STORE: which list the grid shows and where it is saved.
// The fleet dashboard uses FLEET_STORE; "My home" (feature/home.js) passes its
// own store - same grid, same drag/resize, same edit mode, own widget list.
//   { id, get(), set(list), defaults(), orgDefault?, renderBody?(body, wdg),
//     picker?: [{ kind, label, hint, gw, gh }]  (extra entries in the add dialog) }
const FLEET_STORE = { id: "fleet", get: () => widgets(), set: (w) => setFleetWidgets(w),
                      defaults: () => defaults(), orgDefault: true };
const S = (host) => (host && host._rmmStore) || FLEET_STORE;
const R = (host) => S(host).renderBody || renderWidgetBody;

// Called by dashboard.js. host = grid container, toolbar = header actions.
export function renderFleetWidgets(host, toolbar, store = FLEET_STORE) {
  if (!host) return;
  host._rmmStore = store;
  const list = store.get();
  const edit = getDashEdit();

  // Make sure coordinates (gx/gy/gw/gh) exist - identical to the client panel.
  ensureCoords(list);

  if (toolbar) {
    // Same tools/wording as the client view (dashlayout).
    toolbar.innerHTML = edit ? `<span class="dash-edit-tools">
          <button class="btn" data-add-panel>+ ${t("fd_panel")}</button>
          <button class="btn" data-reset title="${t("dl_reset")}">↺ ${t("fd_default")}</button>
          ${isAdmin() && store.orgDefault ? `<button class="btn" data-set-default title="${t("u_aktuelle_dashboard_widgets_als_sta")}">💾 ${t("fd_set_default")}</button>` : ""}
          <button data-end-edit class="btn-primary" title="${t("fd_end_edit_tip")}">✓ ${t("fd_end_edit")}</button>
        </span>` : "";
    toolbar.querySelector("[data-add-panel]")?.addEventListener("click", () => openAddDialog(host, toolbar, null));
    toolbar.querySelector("[data-reset]")?.addEventListener("click", async () => {
      const ok = await uiConfirm(t("dl_reset_q"), { okText: t("dl_reset_ok"), danger: true });
      if (!ok) return;
      S(host).set(S(host).defaults()); save(); renderFleetWidgets(host, toolbar, S(host));
    });
    toolbar.querySelector("[data-end-edit]")?.addEventListener("click", () => {
      setDashEdit(false);
      scheduleSave(state);
      try { window.dispatchEvent(new CustomEvent("dashedit-changed")); } catch {}
    });
    toolbar.querySelector("[data-set-default]")?.addEventListener("click", async () => {
      if (!(await uiConfirm(t("u_aktuelle_dashboard_widgets_als_sta_2"), {
        description: t("u_neue_nutzer_und_alle_die_auf_stand"),
        okText: "Save as default" }))) return;
      try {
        await api.setDefaultLayout("fleet", S(host).get());
        window.notify?.("Saved as organisation-wide default.", "success");
      } catch (e) { window.notify?.(t("u_speichern_fehlgeschlagen") + e.message, "error"); }
    });
  }

  // Host setup: taken 1:1 from the client view (dashlayout.js).
  const rows = neededRows(list);
  host.className = "dash-grid-layout" + (edit ? " editing" : "");
  // IMPORTANT: minmax(0, 1fr) instead of 1fr! "1fr" is internally minmax(auto, 1fr),
  // i.e. wide widget content (header with dropdowns/buttons) could
  // stretch its column -> occupied cells became wider than empty ones.
  // With minmax(0, 1fr) ALL columns are exactly equally wide at all times.
  host.style.gridTemplateColumns = `repeat(${COLS}, minmax(0, 1fr))`;
  host.style.gridAutoRows = `${ROW_H}px`;
  host.style.gap = `${GAP}px`;
  // outside the edit mode only as high as the widgets (no base height of 4 empty rows)
  const used = list.length ? Math.max(...list.map((p) => (p.gy || 0) + (p.gh || 1))) : 0;
  const hRows = edit ? rows : used;
  host.style.minHeight = hRows ? `${hRows * ROW_H + (hRows - 1) * GAP}px` : "0px";
  host.innerHTML = "";

  const ctx = { host, toolbar, edit, list };
  host._rmmCtx = ctx;

  // Empty cells as an occupiable grid (edit only) - like for the client.
  if (edit) renderEmptyCells(host, list, rows, ctx);

  list.forEach((wdg) => host.appendChild(buildWidget(wdg, ctx)));
}

// Derive gx/gy/gw/gh from old fields (w/h) and place without gaps.
function ensureCoords(list) {
  let changed = false;
  for (const p of list) {
    // Default size: ONE grid cell; can be enlarged in whole cells via the resize grip
    // (snaps to the grid borders, like in the client panel).
    if (typeof p.gw !== "number") { p.gw = 1; changed = true; }
    if (typeof p.gh !== "number") { p.gh = 1; changed = true; }
  }
  // Insert all without a valid position without gaps (keep the order).
  const placed = list.filter((p) => typeof p.gx === "number" && typeof p.gy === "number");
  const missing = list.filter((p) => typeof p.gx !== "number" || typeof p.gy !== "number");
  for (const p of missing) { placeAt(placed, p); placed.push(p); changed = true; }

  // Enforce hard grid limits: no tile may be wider than the grid
  // or stick out on the right. Then resolve overlaps (stack).
  for (const p of list) {
    const before = `${p.gx},${p.gy},${p.gw},${p.gh}`;
    clampTile(p);
    if (`${p.gx},${p.gy},${p.gw},${p.gh}` !== before) changed = true;
  }
  const snap = list.map((p) => `${p.gx},${p.gy}`).join("|");
  compactPanels(list, null);
  if (list.map((p) => `${p.gx},${p.gy}`).join("|") !== snap) changed = true;

  if (changed) save();
}

// Find the first free position (shared engine).
function placeAt(existing, p) {
  const spot = findFreeSpot(existing, p.gw, p.gh);
  p.gx = spot.gx; p.gy = spot.gy;
}

// Render occupiable empty cells (a click opens the picker at this position).
// Copied 1:1 from the client view (dashlayout.js).
function renderEmptyCells(host, list, rows, ctx) {
  const occ = Array.from({ length: rows }, () => Array(COLS).fill(false));
  for (const p of list)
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
      cell.addEventListener("click", () => openAddDialog(host, ctx.toolbar, { gx: x, gy: y }));
      host.appendChild(cell);
    }
  }
}

// Live refresh (on new metrics): redraw values/charts without disturbing
// the interaction - only the bodies are updated.
export function refreshFleetWidgets(host) {
  if (!host) return;
  for (const wdg of S(host).get()) {
    if (["line", "area", "spark", "stat"].includes(wdg.kind)) pushWidgetHistory(wdg);
    const card = host.querySelector(`[data-widget="${wdg.id}"] .dash-w-body`);
    // Skip cards under the cursor: re-rendering on hover caused
    // the fast big/small flicker (element is replaced -> mouseleave/
    // mouseenter loop). The tooltip still shows the live values up to date.
    if (card && !card._editingText && !card.matches(":hover")) R(host)(card, wdg);
  }
}

function buildWidget(wdg, ctx) {
  const { host, toolbar, edit } = ctx;
  const card = document.createElement("div");
  card.className = "panel dash-w";
  card.dataset.widget = wdg.id;
  // Grid position via the shared engine (identical to the client).
  applyGridPos(card, wdg);
  // Clamp the card HARD to the cell size: it must never enlarge/shrink
  // the grid cell - content that does not fit is cut off.
  card.style.minWidth = "0";
  card.style.maxWidth = "100%";
  card.style.minHeight = "0";
  card.style.maxHeight = "100%";
  card.style.overflow = "hidden";

  // Header
  const head = document.createElement("div");
  head.className = "dash-w-head";
  const titleOf = (w) => (!w.title && S(host).titleOf?.(w)) || widgetTitle(w);
  head.innerHTML = `<span class="dash-w-title">${esc(titleOf(wdg))}</span>`;
  const tools = document.createElement("span");
  tools.className = "dash-w-tools";

  if (edit && wdg.kind !== "text" && wdg.kind !== "media-fav" && presetById(wdg.preset)) {
    // Switch the chart type
    const p = presetById(wdg.preset);
    const sel = document.createElement("select");
    sel.className = "dash-w-kind";
    sel.innerHTML = availableKinds(p).map((k) => `<option value="${k}" ${k === wdg.kind ? "selected" : ""}>${k}</option>`).join("");
    sel.addEventListener("change", () => { wdg.kind = sel.value; save(); renderWidgetBody(body, wdg); });
    tools.appendChild(sel);

    // Per widget: count all devices, only physical ones or only VMs & LXCs
    // (replaces the former global profile setting). Only affects
    // fleet aggregates.
    const scopeSel = document.createElement("select");
    scopeSel.className = "dash-w-kind";
    scopeSel.title = t("u_welche_gerate_zahlt_dieses_widget");
    scopeSel.innerHTML = `
      <option value="all" ${(wdg.scope || "all") === "all" ? "selected" : ""}>${t("fd_scope_all")}</option>
      <option value="physical" ${wdg.scope === "physical" ? "selected" : ""}>${t("fd_scope_phys")}</option>
      <option value="virtual" ${wdg.scope === "virtual" ? "selected" : ""}>${t("fd_scope_virt")}</option>`;
    scopeSel.addEventListener("change", () => { wdg.scope = scopeSel.value; save(); renderWidgetBody(body, wdg); });
    tools.appendChild(scopeSel);
  }


  if (!String(wdg.kind || "").startsWith("home:")) {
    const pop = document.createElement("button");
    pop.className = "dash-w-btn"; pop.title = t("u_als_fenster_herauslosen"); pop.textContent = "↗️";
    pop.addEventListener("click", (e) => { e.stopPropagation(); detachWidget(wdg); });
    tools.appendChild(pop);
  }

  if (edit) {
    const ren = document.createElement("button");
    ren.className = "dash-w-btn"; ren.title = t("u_titel_andern"); ren.textContent = "✏️";
    ren.addEventListener("click", async (e) => {
      e.stopPropagation();
      const name = await uiPrompt(t("u_widget_titel_andern"), {
        description: "Leave empty = default title of the preset.", value: wdg.title || "" });
      if (name !== null) { wdg.title = name.trim() || null; save(); head.querySelector(".dash-w-title").textContent = titleOf(wdg); }
    });
    tools.appendChild(ren);
    const del = document.createElement("button");
    del.className = "dash-w-btn"; del.title = "Remove"; del.textContent = "✕";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      const arr = S(host).get().filter((x) => x.id !== wdg.id);
      S(host).set(arr); save(); renderFleetWidgets(host, toolbar, S(host));
    });
    tools.appendChild(del);
  }
  head.appendChild(tools);
  card.appendChild(head);

  // Body
  const body = document.createElement("div");
  body.className = "dash-w-body";
  body.style.minWidth = "0"; body.style.minHeight = "0";
  card.appendChild(body);
  R(host)(body, wdg);

  // Text widget directly editable in edit mode (click -> textarea).
  if (wdg.kind === "text" && edit) {
    body.style.cursor = "text";
    body.addEventListener("dblclick", () => startTextEdit(body, wdg));
    // Hint for first use
    body.title = "Double-click to edit";
  }

  attachGridDrag(card, head, wdg, ctx);
  if (edit) attachGridResize(card, wdg, ctx);
  return card;
}

// Reposition all cards (except the one being dragged).
// Copied 1:1 from the client view (dashlayout.js).
function applyAllPositions(host, list, exceptId) {
  for (const p of list) {
    if (p.id === exceptId) continue;
    const c = host.querySelector(`.dash-w[data-widget="${p.id}"]`);
    if (c) applyGridPos(c, p);
  }
}

function startTextEdit(body, wdg) {
  body._editingText = true;
  const ta = document.createElement("textarea");
  ta.className = "widget-text-edit";
  ta.value = wdg.text || "";
  body.innerHTML = "";
  body.appendChild(ta);
  ta.focus();
  const finish = () => {
    wdg.text = ta.value;
    body._editingText = false;
    save();
    renderWidgetBody(body, wdg);
  };
  ta.addEventListener("blur", finish);
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); ta.blur(); }
    if (e.key === "Escape") { e.preventDefault(); body._editingText = false; renderWidgetBody(body, wdg); }
  });
}

// -------------------- detach widget --------------------
export function detachWidget(wdg) {
  openWindow({
    singleton: true,
    key: `fleetwidget-${wdg.id}`, appId: "fleetwidget",
    title: widgetTitle(wdg),
    props: { widget: JSON.parse(JSON.stringify(wdg)) },
    w: wdg.kind === "table" || wdg.kind === "bar" ? 520 : 360,
    h: wdg.kind === "table" || wdg.kind === "bar" ? 480 : 320,
  });
}

// -------------------- selection dialog --------------------
function openAddDialog(host, toolbar, atCell) {
  const back = document.createElement("div");
  back.className = "widget-picker-back";
  const groups = presetsByGroup();
  back.innerHTML = `
    <div class="widget-picker">
      <div class="wp-head">
        <strong>${t("fd_add_widget")}</strong>
        <button class="dash-w-btn" data-close>✕</button>
      </div>
      <div class="wp-body">
        ${(S(host).picker || []).length ? `<div class="wp-group-title">${esc(S(host).pickerTitle || "")}</div>
        <div class="wp-grid">${S(host).picker.map((x) => `
          <button class="wp-item" data-store-kind="${esc(x.kind)}">
            <span class="wp-item-label">${esc(x.label)}</span>
            <span class="wp-item-kinds">${esc(x.hint || "")}</span>
          </button>`).join("")}</div>` : ""}
        <div class="wp-group-title">Other</div>
        <div class="wp-grid">
          <button class="wp-item" data-text-widget="1">
            <span class="wp-item-label">Text / note</span>
            <span class="wp-item-kinds">free text</span>
          </button>
          <button class="wp-item" data-media-widget="1">
            <span class="wp-item-label">Music favourites</span>
            <span class="wp-item-kinds">Stations · tracks · lists</span>
          </button>
        </div>
        ${groups.map(([group, presets]) => `
          <div class="wp-group-title">${esc(groupLabel(group))}</div>
          <div class="wp-grid">
            ${presets.map((p) => `
              <button class="wp-item" data-preset="${esc(p.id)}" data-kind="${esc((p.charts || ["number"])[0])}">
                <span class="wp-item-label">${esc(p.label)}</span>
                <span class="wp-item-kinds">${(p.charts || []).join(" · ")}</span>
              </button>`).join("")}
          </div>`).join("")}
      </div>
    </div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  back.querySelector("[data-close]").addEventListener("click", close);
  back.querySelectorAll(".wp-item").forEach((b) =>
    b.addEventListener("click", () => {
      const arr = S(host).get();
      const extra = b.dataset.storeKind ? (S(host).picker || []).find((x) => x.kind === b.dataset.storeKind) : null;
      const w = extra
        ? { id: nid(), kind: extra.kind, gw: extra.gw || 1, gh: extra.gh || 2 }
        : b.dataset.textWidget
        ? { id: nid(), kind: "text", text: t("u_neuer_text_im_bearbeiten_modus_ank"), gw: 1, gh: 1 }
        // Music favourites: list from the audio player, needs some height.
        : b.dataset.mediaWidget
        ? { id: nid(), kind: "media-fav", gw: 1, gh: 2 }
        : { id: nid(), preset: b.dataset.preset, kind: b.dataset.kind,
            // List/table-like views need more space from the start,
            // otherwise you only see two rows.
            gw: b.dataset.kind === "warrantylist" ? 2 : 1,
            gh: b.dataset.kind === "warrantylist" ? 2 : 1 };
      // Place EXACTLY like in the client panel (placeNew in dashlayout.js):
      // insert at the clicked grid cell (hard clamped into the grid),
      // otherwise the first free spot; stack existing ones downwards if needed.
      if (atCell) {
        w.gx = clamp(atCell.gx, 0, COLS - w.gw); w.gy = Math.max(0, atCell.gy);
      } else {
        const spot = findFreeSpot(arr, w.gw, w.gh);
        w.gx = spot.gx; w.gy = spot.gy;
      }
      arr.push(w);
      compactPanels(arr, w);
      S(host).set(arr); save(); close(); renderFleetWidgets(host, toolbar, S(host));
    }));
}

// =================================================================
// Grid drag (move with snapping + stacking downwards)
// Copied 1:1 from the client view (dashlayout.js).
// =================================================================
function cellFromPoint(host, cx, cy, gw = 1) {
  const { rect, cw } = cellSize(host);
  let gx = Math.floor((cx - rect.left) / (cw + GAP));
  let gy = Math.floor((cy - rect.top) / (ROW_H + GAP));
  gx = clamp(gx, 0, COLS - gw); gy = Math.max(0, gy);
  return { gx, gy };
}

function attachGridDrag(card, head, panel, ctx) {
  const { host, toolbar, edit, list } = ctx;
  head.addEventListener("mousedown", (e) => {
    // (Selects in the widget header are a dashboard specialty and must
    // not start the drag - corresponds to the button guard of the client.)
    if (e.target.closest("button") || e.target.closest("select")) return;
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX, startY = e.clientY;
    const rect0 = card.getBoundingClientRect();
    const grabX = e.clientX - rect0.left, grabY = e.clientY - rect0.top;
    // Remember the start positions of ALL panels so that everything jumps back
    // to its place when moving away (instead of "falling down" for good).
    const snap = list.map((p) => ({ p, gx: p.gx, gy: p.gy }));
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
      // the widget was, the bigger the offset while dragging.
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
      const fp = list.find((p) => p !== panel && p.type === "folder" && overlap(cand, p));
      host.querySelectorAll(".dash-w.folder-hover").forEach((c) => c.classList.remove("folder-hover"));
      if (fp) {
        overFolder = host.querySelector(`.dash-w[data-widget="${fp.id}"]`);
        if (overFolder) overFolder.classList.add("folder-hover");
        if (preview) preview.style.display = "none";
        applyAllPositions(host, list, panel.id);   // leave everything on the snapshot
      } else {
        overFolder = null;
        if (preview) preview.style.display = "";
        panel.gx = cell.gx; panel.gy = cell.gy;
        if (preview) { preview.style.gridColumn = `${panel.gx + 1} / span ${panel.gw}`; preview.style.gridRow = `${panel.gy + 1} / span ${panel.gh}`; }
        compactPanels(list, panel);
        applyAllPositions(host, list, panel.id);
        growHostIfNeeded(host, list);
      }
    }
    function onUp(ev) {
      document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp);
      document.body.classList.remove("dash-dragging");
      if (preview) preview.remove();
      host.querySelectorAll(".dash-w.folder-hover").forEach((c) => c.classList.remove("folder-hover"));
      if (mode === "drag") {
        for (const p of ["position", "margin", "width", "height", "left", "top", "zIndex", "pointerEvents", "willChange", "transform"]) card.style[p] = "";
        card.classList.remove("dragging");
        compactPanels(list, panel);
        S(host).set(list); save(); renderFleetWidgets(host, toolbar, S(host));
      } else if (mode === "detach") {
        card.classList.remove("detach-hint"); detachWidget(panel);
      }
    }
    document.addEventListener("mousemove", onMove); document.addEventListener("mouseup", onUp);
  });
}

// =================================================================
// Grid resize (width/height in whole cells, with snapping)
// Copied 1:1 from the client view (dashlayout.js).
// =================================================================
function attachGridResize(card, panel, ctx) {
  const { host, toolbar, list } = ctx;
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
      const snap = list.map((p) => ({ p, gx: p.gx, gy: p.gy }));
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
        compactPanels(list, panel);
        applyAllPositions(host, list, panel.id);
        growHostIfNeeded(host, list);
      }
      function up() {
        document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up);
        document.body.classList.remove("dash-dragging");
        if (panel.gw !== startGW || panel.gh !== startGH) { compactPanels(list, panel); S(host).set(list); save(); renderFleetWidgets(host, toolbar, S(host)); }
      }
      document.addEventListener("mousemove", move); document.addEventListener("mouseup", up);
    };
  }
  gx.addEventListener("mousedown", startResize("x"));
  gy.addEventListener("mousedown", startResize("y"));
  gc.addEventListener("mousedown", startResize("xy"));
}
