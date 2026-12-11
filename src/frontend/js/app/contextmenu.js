// contextmenu.js - uniform right-click/context menu for the whole dashboard.
// -------------------------------------------------------------------------------
// showContextMenu(x, y, items)  shows a menu at the position (x,y).
//   items: array of
//     { label, icon?, onClick, disabled?, danger?, submenu?, preview? }  or
//     { separator: true }  or
//     { header: "Text" }   (non-clickable heading)
//   - submenu: array of further items (opens to the side)
//   - preview: HTMLElement embedded as a preview instead of a label
//             (e.g. a small app preview in the taskbar menu)
// bindContextMenu(el, builder)  attaches a right-click menu to an element; builder(ev)
//   returns the items (or null to show nothing). A long tap (touch) opens
//   it as well. Returns an unsubscribe function.
//
// The menu closes on a click beside it, Escape, scrolling or a window change. It always
// stays in the visible area (folds to the left/top if needed).

import { esc } from "./utils.js";

let _open = null;        // currently open root menu (element)

export function closeContextMenu() {
  if (_open) { _open.remove(); _open = null; }
  document.removeEventListener("pointerdown", _outside, true);
  document.removeEventListener("keydown", _onKey, true);
  window.removeEventListener("blur", closeContextMenu);
  window.removeEventListener("resize", closeContextMenu);
  document.removeEventListener("scroll", closeContextMenu, true);
}

function _outside(e) { if (_open && !_open.contains(e.target) && !e.target.closest(".ctx-menu")) closeContextMenu(); }
function _onKey(e) { if (e.key === "Escape") closeContextMenu(); }

function buildMenu(items, depth = 0) {
  const menu = document.createElement("div");
  menu.className = "ctx-menu";
  menu.setAttribute("role", "menu");
  for (const it of items) {
    if (!it) continue;
    if (it.separator) { const s = document.createElement("div"); s.className = "ctx-sep"; menu.appendChild(s); continue; }
    if (it.header) { const h = document.createElement("div"); h.className = "ctx-header"; h.textContent = it.header; menu.appendChild(h); continue; }
    if (it.preview instanceof HTMLElement) {
      const wrap = document.createElement("div"); wrap.className = "ctx-preview"; wrap.appendChild(it.preview); menu.appendChild(wrap); continue;
    }
    const row = document.createElement("div");
    row.className = "ctx-item" + (it.disabled ? " disabled" : "") + (it.danger ? " danger" : "") + (it.submenu ? " has-sub" : "");
    row.setAttribute("role", "menuitem");
    row.innerHTML = `<span class="ctx-ic">${it.icon || ""}</span><span class="ctx-label">${esc(it.label || "")}</span>${it.submenu ? '<span class="ctx-arrow">▸</span>' : ""}`;
    if (!it.disabled) {
      if (it.submenu) {
        let sub = null;
        const openSub = () => {
          if (sub) return;
          sub = buildMenu(it.submenu, depth + 1);
          sub.classList.add("ctx-sub");
          document.body.appendChild(sub);
          const r = row.getBoundingClientRect();
          place(sub, r.right - 3, r.top, r);
        };
        const closeSub = () => { if (sub) { sub.remove(); sub = null; } };
        row.addEventListener("mouseenter", openSub);
        row.addEventListener("mouseleave", (e) => { if (!e.relatedTarget || !sub || !sub.contains(e.relatedTarget)) setTimeout(() => { if (sub && !sub.matches(":hover") && !row.matches(":hover")) closeSub(); }, 160); });
        row.addEventListener("click", (e) => { e.stopPropagation(); openSub(); });
      } else {
        row.addEventListener("click", (e) => { e.stopPropagation(); closeContextMenu(); try { it.onClick?.(e); } catch (err) { console.error(err); } });
      }
    }
    menu.appendChild(row);
  }
  return menu;
}

// Positions a menu at (x,y) if possible, but folds over when there is not enough room.
function place(menu, x, y, avoidRect = null) {
  menu.style.visibility = "hidden";
  menu.style.left = "0px"; menu.style.top = "0px";
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight;
  let nx = x, ny = y;
  if (nx + mw > vw - 6) nx = (avoidRect ? avoidRect.left - mw + 3 : x - mw);
  if (nx < 6) nx = 6;
  if (ny + mh > vh - 6) ny = Math.max(6, vh - mh - 6);
  if (ny < 6) ny = 6;
  menu.style.left = nx + "px"; menu.style.top = ny + "px";
  menu.style.visibility = "visible";
}

export function showContextMenu(x, y, items) {
  closeContextMenu();
  if (!items || !items.length) return;
  const menu = buildMenu(items);
  document.body.appendChild(menu);
  place(menu, x, y);
  _open = menu;
  // Only listen in the next tick so that the triggering click does not close it at once.
  setTimeout(() => {
    document.addEventListener("pointerdown", _outside, true);
    document.addEventListener("keydown", _onKey, true);
    window.addEventListener("blur", closeContextMenu);
    window.addEventListener("resize", closeContextMenu);
    document.addEventListener("scroll", closeContextMenu, true);
  }, 0);
  return menu;
}

export function bindContextMenu(el, builder) {
  const onCtx = (e) => {
    const items = builder(e);
    if (!items) return;
    e.preventDefault();
    e.stopPropagation();
    showContextMenu(e.clientX, e.clientY, items);
  };
  el.addEventListener("contextmenu", onCtx);

  // Touch: a long press opens the menu
  let touchTimer = null, startXY = null;
  const clearT = () => { if (touchTimer) { clearTimeout(touchTimer); touchTimer = null; } };
  const onStart = (e) => {
    if (e.pointerType !== "touch") return;
    const t = e;
    startXY = { x: t.clientX, y: t.clientY };
    clearT();
    touchTimer = setTimeout(() => {
      const items = builder({ clientX: startXY.x, clientY: startXY.y, target: e.target, preventDefault() {}, stopPropagation() {} });
      if (items) { if (navigator.vibrate) try { navigator.vibrate(12); } catch { /* never mind */ } showContextMenu(startXY.x, startXY.y, items); }
    }, 480);
  };
  const onMove = (e) => { if (startXY && Math.hypot(e.clientX - startXY.x, e.clientY - startXY.y) > 10) clearT(); };
  el.addEventListener("pointerdown", onStart);
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerup", clearT);
  el.addEventListener("pointercancel", clearT);

  return () => {
    el.removeEventListener("contextmenu", onCtx);
    el.removeEventListener("pointerdown", onStart);
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", clearT);
    el.removeEventListener("pointercancel", clearT);
  };
}


// ---------------------------------------------------------------------------
// Global right-click guard: suppress the NATIVE browser menu everywhere.
// Elements with an own menu (bindContextMenu) call preventDefault()+stop and
// are excluded that way. Exceptions where the native menu makes sense:
//   * input fields / editable areas (copy/paste/spelling)
//   * selected text (copy)
//   * elements with [data-native-menu] (deliberate opt-outs)
let _guardOn = false;
export function installGlobalContextGuard() {
  if (_guardOn) return;
  _guardOn = true;
  document.addEventListener("contextmenu", (e) => {
    if (e.defaultPrevented) return;                 // an own menu has already taken over
    const el = e.target;
    if (el && el.closest && el.closest("input, textarea, [contenteditable=''], [contenteditable=true], [data-native-menu]")) return;
    const sel = window.getSelection && window.getSelection();
    if (sel && !sel.isCollapsed && String(sel).trim()) return;   // text selected -> allow the native menu
    e.preventDefault();
  }, false);   // NOT capture: bindContextMenu handlers (bubbling too) run first and set defaultPrevented
}
