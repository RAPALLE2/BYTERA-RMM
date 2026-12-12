// taskbar.js
// ----------
// Renders the bottom taskbar: one button for every open window.
// - colour dot = client identity (every device has its own colour)
// - click on a button: bring the window to the front or restore it,
//   if it is already active -> minimize (one click is enough, no hover menu).
// - With MANY open windows the bar switches to icon mode automatically:
//   only the symbol, the title appears on hover.
// - With even more windows (or when the symbols no longer fit) windows of
//   the SAME app are combined into one "folder" button with a counter;
//   a click lists them (bring to front, minimize all, close all).

import { runWindowsHooks } from "./styles.js";
import { state } from "./state.js";
import { focusWindow, toggleMinimize, toggleMaximize, togglePin, closeWindow, minimizeAll, openWindow, snapWindowTo } from "./windowmanager.js";
import { bindContextMenu, showContextMenu } from "./contextmenu.js";
import { esc } from "./utils.js";

// Symbol per app. The keys match the appId values from openWindow()
// and cover the complete start menu catalogue so that the replacement
// character "◻" never shows up in the bar.
export const APP_ICON = {
  // client tools
  terminal: "⌨️",
  explorer: "📁",
  vnc: "🖥️",
  guacamole: "🖥️",
  taskmanager: "📋",
  clientlogins: "🔐",
  clienteventlog: "📜",
  clientservices: "🛎️",
  clientmessage: "💬",
<<<<<<< HEAD
  clienttempadmin: "🛡️",
  clientusage: "📊",
=======
>>>>>>> 934a4f6a1e016d2bc946dd4a0ed95579f5d8a61d
  clientprocwatch: "🐕",
  clientlogtail: "📃",
  panelpart: "🧩",
  fleetwidget: "📈",
  // administration
  clients: "📊",
  manage: "🏢",
  "edit-client": "✏️",
  "add-client": "➕",
  permissions: "🔐",
  orgchart: "🏛️",
  calendar: "🗓️",
  settings: "⚙️",
  profile: "👤",
  audit: "📝",
  // automation & scripts
  scripts: "📜",
  bulk: "⚡",
  automation: "🔁",
  // network
  network: "📡",
  speedtest: "🚀",
  portscan: "🎯",
  "relay-manager": "🔌",
  vpn: "🔐",
  webbrowser: "🌐",
  webapp: "🌐",
  // communication & media
  chat: "💬",
  tickets: "🎫",
  aichat: "🤖",
  audioplayer: "🎵",
  recordings: "🎥",
  notifycenter: "🔔",
  // games
  gaminghub: "🎮",
  towerdefense: "🏰",
};

export const appIcon = (appId) => APP_ICON[appId] || "◻";

// From this many windows on only symbols are shown. Additionally it
// switches when the buttons would mathematically be wider than the bar -
// so the bar stays usable on narrow screens too.
const ICON_ONLY_FROM = 7;
const MIN_LABEL_WIDTH = 108;   // px a button with text needs at least
// Stage 2: group windows by app type from this many windows on - or as soon
// as the square icon buttons would not fit side by side either.
const GROUP_FROM = 12;
const ICON_BTN_WIDTH = 40;     // 34 px button + 6 px gap

// Buttons already built: window key -> button element.
// So the bar is NOT rebuilt completely on every click. Previously
// container.innerHTML was emptied and everything was created anew - so
// the bar flickered on every click (the slide-in animation ran again, the tooltip
// vanished and the button under the mouse was a different element for a moment).
// Now existing buttons are reused and only the things
// that really changed are touched.
const _btnCache = new Map();

export function renderTaskbar() {
  // Inform styles (e.g. Classic: tab bar) about the changed window list
  runWindowsHooks();
  const container = document.getElementById("taskbar-windows");
  if (!container) return;

  const activeKey = state.focusOrder[state.focusOrder.length - 1];
  // Parked windows (stored in the Work Bay) are hidden from the taskbar.
  const visible = state.windows.filter((w) => !w.parked);
  const count = visible.length;
  const avail = container.clientWidth || 0;
  const iconOnly = count >= ICON_ONLY_FROM
    || (avail > 0 && count * MIN_LABEL_WIDTH > avail);
  const modeChanged = container.classList.contains("icons-only") !== iconOnly;
  container.classList.toggle("icons-only", iconOnly);

  // Stage 2: combine windows of the same app ("folder" per type).
  const perApp = new Map();
  for (const w of visible) perApp.set(w.appId, (perApp.get(w.appId) || 0) + 1);
  const grouped = iconOnly
    && (count >= GROUP_FROM || (avail > 0 && count * ICON_BTN_WIDTH > avail))
    && [...perApp.values()].some((n) => n >= 2);
  container.classList.toggle("grouped", grouped);
  // Entries in display order: a group sits where its first window was.
  const entries = [];
  const seenGroups = new Set();
  for (const w of visible) {
    if (grouped && perApp.get(w.appId) >= 2) {
      if (seenGroups.has(w.appId)) continue;
      seenGroups.add(w.appId);
      entries.push({ group: w.appId, key: "grp:" + w.appId, wins: visible.filter((x) => x.appId === w.appId) });
    } else {
      entries.push({ win: w, key: w.key });
    }
  }

  // Remove buttons of windows/groups that no longer exist.
  const alive = new Set(entries.map((e) => e.key));
  for (const [key, btn] of [..._btnCache]) {
    if (!alive.has(key)) {
      btn.remove();
      _btnCache.delete(key);
    }
  }

  entries.forEach((entry, index) => {
    if (entry.group) { renderGroupButton(container, entry, index, activeKey, modeChanged); return; }
    const win = entry.win;
    const isActive = win.key === activeKey && !win.minimized;
    let btn = _btnCache.get(win.key);

    if (!btn) {
      btn = document.createElement("button");
      btn.className = "taskbar-window-btn";
      btn.dataset.winKey = win.key;
      // Bind the click logic ONCE. The current state is read fresh from state
      // in the handler - so the handler stays valid after changes too.
      btn.addEventListener("click", () => {
        const cur = state.windows.find((w) => w.key === win.key);
        if (!cur) return;
        const topKey = state.focusOrder[state.focusOrder.length - 1];
        if (cur.key === topKey && !cur.minimized) {
          toggleMinimize(cur.key);   // already in front -> fold away
        } else {
          if (cur.minimized) toggleMinimize(cur.key);
          focusWindow(cur.key);
        }
        renderTaskbar();
      });
      bindTaskbarTip(btn, win.title);
      bindContextMenu(btn, () => taskbarMenu(win.key));
      _btnCache.set(win.key, btn);
      // New buttons may slide in once.
      btn.classList.add("is-new");
      setTimeout(() => btn.classList.remove("is-new"), 250);
    }

    // --- only write content if it changed ---
    const dot = win.clientColor
      ? `<span class="client-dot" style="background:${esc(win.clientColor)}"></span>`
      : "";
    const icon = appIcon(win.appId);
    const html = iconOnly
      ? `${dot}<span class="tb-icon">${icon}</span>`
      : `${dot}<span class="tb-icon">${icon}</span><span class="tb-label">${esc(win.title)}</span>`;
    if (btn._html !== html || modeChanged) {
      btn.innerHTML = html;
      btn._html = html;
    }
    if (btn.title !== win.title) {
      btn.title = win.title;
      btn.setAttribute("aria-label", win.title);
      btn._tipText = win.title;
    }

    // --- state classes (cheap, only change colours) ---
    btn.classList.toggle("active", isActive);
    btn.classList.toggle("minimized", !!win.minimized);

    // --- make sure of the order without re-attaching everything ---
    const at = container.children[index];
    if (at !== btn) container.insertBefore(btn, at || null);
  });
}

// ------------------------------------------------------------------
// "Folder" button for several windows of the same app (stage 2).
// ------------------------------------------------------------------
function groupTitle(entry) {
  const name = (entry.wins[0]?.title || entry.group).split(" — ")[0];
  return `${name} (${entry.wins.length})`;
}

function groupMenu(appId) {
  const wins = state.windows.filter((w) => !w.parked && w.appId === appId);
  if (!wins.length) return null;
  const topKey = state.focusOrder[state.focusOrder.length - 1];
  const items = [{ header: groupTitle({ group: appId, wins }) }];
  for (const w of wins) {
    items.push({
      label: w.title + (w.minimized ? "  (minimized)" : ""),
      icon: w.key === topKey && !w.minimized ? "●" : appIcon(appId),
      onClick: () => { if (w.minimized) toggleMinimize(w.key); focusWindow(w.key); renderTaskbar(); },
    });
  }
  items.push({ separator: true });
  items.push({ label: "Show all", icon: "🔼", onClick: () => {
    for (const w of wins) { if (w.minimized) toggleMinimize(w.key); focusWindow(w.key); }
    renderTaskbar();
  } });
  items.push({ label: "Minimize all", icon: "🔽", onClick: () => {
    for (const w of wins) if (!w.minimized) toggleMinimize(w.key);
    renderTaskbar();
  } });
  items.push({ separator: true });
  items.push({ label: `Close all (${wins.length})`, icon: "✖️", danger: true, onClick: () => {
    for (const w of wins) closeWindow(w.key);
    renderTaskbar();
  } });
  return items;
}

function renderGroupButton(container, entry, index, activeKey, modeChanged) {
  let btn = _btnCache.get(entry.key);
  if (!btn) {
    btn = document.createElement("button");
    btn.className = "taskbar-window-btn tb-group";
    btn.dataset.group = entry.group;
    btn.addEventListener("click", () => {
      const r = btn.getBoundingClientRect();
      hideTaskbarTip();
      const menu = showContextMenu(r.left, r.top, groupMenu(entry.group));
      if (menu) {
        // open ABOVE the taskbar (the generic placement would run off the bottom edge)
        const h = menu.offsetHeight, w = menu.offsetWidth;
        menu.style.top = `${Math.max(6, r.top - h - 6)}px`;
        menu.style.left = `${Math.max(6, Math.min(r.left, window.innerWidth - w - 6))}px`;
      }
    });
    bindTaskbarTip(btn, groupTitle(entry));
    bindContextMenu(btn, () => groupMenu(entry.group));
    _btnCache.set(entry.key, btn);
    btn.classList.add("is-new");
    setTimeout(() => btn.classList.remove("is-new"), 250);
  }
  const html = `<span class="tb-icon">${appIcon(entry.group)}</span><span class="tb-count">${entry.wins.length}</span>`;
  if (btn._html !== html || modeChanged) { btn.innerHTML = html; btn._html = html; }
  const title = groupTitle(entry);
  if (btn._tipText !== title) { btn.title = title; btn.setAttribute("aria-label", title); btn._tipText = title; }
  btn.classList.toggle("active", entry.wins.some((w) => w.key === activeKey && !w.minimized));
  btn.classList.toggle("minimized", entry.wins.every((w) => w.minimized));
  const at = container.children[index];
  if (at !== btn) container.insertBefore(btn, at || null);
}

// ------------------------------------------------------------------
// Right-click menu of a taskbar button: close, small preview,
// open in a new window, min/max, pin, dock.
// ------------------------------------------------------------------
function windowPreview(win) {
  const wrap = document.createElement("div");
  wrap.className = "ctx-win-preview";
  const src = win._el;
  if (!src) { wrap.textContent = "No preview"; return wrap; }
  // Scale so that the preview is ~240px wide.
  const rect = src.getBoundingClientRect();
  const w = rect.width || win.w || 640, h = rect.height || win.h || 460;
  const scale = Math.min(240 / w, 150 / h, 1);
  wrap.style.width = Math.round(w * scale) + "px";
  wrap.style.height = Math.round(h * scale) + "px";
  const clone = src.cloneNode(true);
  clone.style.cssText = `position:absolute;left:0;top:0;width:${w}px;height:${h}px;transform:scale(${scale});transform-origin:top left;pointer-events:none;margin:0;display:flex`;
  clone.classList.add("is-preview-clone");
  // Neutralize interactive/expensive content in the preview
  clone.querySelectorAll("canvas, video, iframe").forEach((el) => { el.style.visibility = "hidden"; });
  wrap.appendChild(clone);
  wrap.addEventListener("click", () => { focusWindow(win.key); });
  return wrap;
}

function taskbarMenu(key) {
  const win = state.windows.find((w) => w.key === key);
  if (!win) return null;
  const items = [{ header: win.title }];
  if (!win.minimized) items.push({ preview: windowPreview(win) });
  items.push({ separator: true });
  if (win.minimized) items.push({ label: "Show", icon: "🔼", onClick: () => { toggleMinimize(key); focusWindow(key); renderTaskbar(); } });
  else items.push({ label: "Bring to front", icon: "⬆️", onClick: () => { focusWindow(key); renderTaskbar(); } });
  items.push({ label: win.minimized ? "Stays minimized" : "Minimize", icon: "🔽", disabled: win.minimized, onClick: () => { toggleMinimize(key); renderTaskbar(); } });
  items.push({ label: win.maximized ? "Restore" : "Maximize", icon: win.maximized ? "🗗" : "🗖", onClick: () => { if (win.minimized) toggleMinimize(key); toggleMaximize(key); renderTaskbar(); } });
  items.push({
    label: "Dock", icon: "▦", submenu: [
      { label: "Left half", icon: "◧", onClick: () => { if (win.minimized) toggleMinimize(key); snapWindowTo(key, "left"); } },
      { label: "Right half", icon: "◨", onClick: () => { if (win.minimized) toggleMinimize(key); snapWindowTo(key, "right"); } },
      { label: "Top half", icon: "▀", onClick: () => { if (win.minimized) toggleMinimize(key); snapWindowTo(key, "top"); } },
      { label: "Bottom half", icon: "▄", onClick: () => { if (win.minimized) toggleMinimize(key); snapWindowTo(key, "bottom"); } },
    ],
  });
  items.push({ label: win.pinned ? "Unpin (no longer on top)" : "Always on top", icon: "📌", onClick: () => { togglePin(key); renderTaskbar(); } });
  items.push({ separator: true });
  items.push({
    label: "Open in new window", icon: "🗔", onClick: () => {
      openWindow({ key: win.appId + "-" + Math.random().toString(36).slice(2, 7), appId: win.appId,
                   title: win.title, props: { ...(win.props || {}) }, clientColor: win.clientColor,
                   w: win.w, h: win.h });
      renderTaskbar();
    },
  });
  items.push({ separator: true });
  items.push({ label: "Close", icon: "✖️", danger: true, onClick: () => { closeWindow(key); renderTaskbar(); } });
  return items;
}


// ------------------------------------------------------------------
// Own hover tooltip: appears at once and is shown ABOVE the bar
// (the native title tooltip would come late and partly outside).
// ------------------------------------------------------------------
let tipEl = null;
function taskbarTip() {
  if (!tipEl) {
    tipEl = document.createElement("div");
    tipEl.className = "taskbar-tip";
    tipEl.style.cssText = `position:fixed;z-index:99999;pointer-events:none;display:none;
      background:var(--panel-2,#1b2740);color:var(--text,#e6edf7);
      border:1px solid var(--border,#2b3a56);border-radius:7px;
      padding:4px 9px;font-size:12px;white-space:nowrap;
      box-shadow:0 6px 18px rgba(0,0,0,.4)`;
    document.body.appendChild(tipEl);
  }
  return tipEl;
}
function bindTaskbarTip(btn, text) {
  btn._tipText = text;
  btn.addEventListener("mouseenter", () => {
    // Only needed in icon mode - with a label the title is already there.
    if (!btn.closest(".taskbar-windows")?.classList.contains("icons-only")) return;
    const tip = taskbarTip();
    tip.textContent = btn._tipText || text;
    tip.style.display = "block";
    const r = btn.getBoundingClientRect();
    // Show first, then measure (otherwise the width is 0) and place it centred
    // above the button without leaving the screen edge.
    const w = tip.offsetWidth;
    let left = r.left + r.width / 2 - w / 2;
    left = Math.max(6, Math.min(left, window.innerWidth - w - 6));
    tip.style.left = left + "px";
    tip.style.top = (r.top - tip.offsetHeight - 7) + "px";
  });
  btn.addEventListener("mouseleave", hideTaskbarTip);
  btn.addEventListener("click", hideTaskbarTip);
}
function hideTaskbarTip() {
  if (tipEl) tipEl.style.display = "none";
}

// Marker for the "clean restart": set by the reload button and evaluated
// ONCE on the next start in app.js (and deleted at once). If it is set,
// open windows/apps and the client selection are NOT restored.
export const FRESH_START_KEY = "bytera-ui:fresh-start";

export function requestFreshReload() {
  try { sessionStorage.setItem(FRESH_START_KEY, "1"); } catch {}
  window.location.reload();
}

/** True if this start is a "clean restart". Consumes the marker. */
export function consumeFreshStart() {
  try {
    const on = sessionStorage.getItem(FRESH_START_KEY) === "1";
    sessionStorage.removeItem(FRESH_START_KEY);
    return on;
  } catch {
    return false;
  }
}

export function initTaskbar() {
  document.getElementById("taskbar-minimize-all-btn").addEventListener("click", () => {
    minimizeAll();
    renderTaskbar();
  });

  // Reload without restoring open windows/apps.
  document.getElementById("taskbar-reload-btn")?.addEventListener("click", () => {
    requestFreshReload();
  });

  // The window width changes -> switch between text and icon mode if needed.
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(renderTaskbar, 120);
  });

  // Tasks (background jobs of the backend) - live, the same for everybody
  import("./jobtray.js").then((m) => m.initJobTray()).catch((e) => console.error("[jobtray]", e));

  // update the clock
  const clock = document.getElementById("taskbar-clock");
  function tick() {
    const now = new Date();
    clock.textContent =
      now.toLocaleDateString("de-DE") + " · " +
      now.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  }
  tick();
  setInterval(tick, 30000);
}
