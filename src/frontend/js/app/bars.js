// bars.js
// -------
// Auto-hide the header bar (top bar) and the taskbar - configurable per user
// (Profile -> "Bars"), separately for PC and phone:
//
//   PC     default: both visible. When hidden they appear as soon as the mouse
//          moves to the top or bottom screen edge, and disappear
//          again when the mouse leaves the bar (not while the
//          user menu / start menu is open).
//   Phone  default: both hidden (more space). Since there is no hover,
//          a small button group sits at the top left: ☰ sidebar,
//          ▔ header bar, ▁ taskbar. A tap shows the bar;
//          tapping outside (or choosing a window/app) hides
//          it again.
//
// Stored under localStorage "rmm_bars:<user>" - persist.js mirrors
// that (prefix "rmm_bars:") to the server, so it applies in every browser.
//
// Classes on <html> (CSS in mobile.css does the rest, section "AUTO-HIDE"):
//   bars-hide-top / bars-hide-task   bar is in auto mode (out of the flow)
//   bars-show-top / bars-show-task   bar is shown right now

const DEFAULTS = {
  desktop: { top: false, task: false },
  mobile: { top: true, task: true },
};
const HIDE_DELAY = 550;     // ms after leaving the bar (PC)

let _user = null;
let _prefs = clone(DEFAULTS);
let _wired = false;
const _timers = { top: null, task: null };

function clone(o) { return JSON.parse(JSON.stringify(o)); }
const root = () => document.documentElement;
const isMobile = () => root().classList.contains("is-mobile");
const isSolo = () => document.body.classList.contains("solo-mode");
const keyOf = (u) => `rmm_bars:${u}`;
const el = {
  get top() { return document.querySelector("#app .topbar"); },
  get task() { return document.querySelector("#app .taskbar"); },
  get userMenu() { return document.getElementById("user-menu"); },
  get startMenu() { return document.getElementById("start-menu"); },
};

// ------------------------------------------------------------------ settings
export function getBarPrefs() { return clone(_prefs); }

export function setBarPrefs(next) {
  for (const mode of ["desktop", "mobile"]) {
    for (const bar of ["top", "task"]) {
      if (next?.[mode] && typeof next[mode][bar] === "boolean") _prefs[mode][bar] = next[mode][bar];
    }
  }
  if (_user) {
    try { localStorage.setItem(keyOf(_user), JSON.stringify(_prefs)); } catch {}
    import("./persist.js").then((p) => p.syncToServerSoon()).catch(() => {});
  }
  apply();
}

function load(user) {
  _prefs = clone(DEFAULTS);
  try {
    const raw = localStorage.getItem(keyOf(user));
    if (raw) {
      const saved = JSON.parse(raw);
      for (const mode of ["desktop", "mobile"]) {
        for (const bar of ["top", "task"]) {
          if (typeof saved?.[mode]?.[bar] === "boolean") _prefs[mode][bar] = saved[mode][bar];
        }
      }
    }
  } catch {}
}

// Called after the login (after hydrateFromServer).
export function initBars(username) {
  _user = username || "anon";
  load(_user);
  if (!_wired) wire();
  apply();
}

// ------------------------------------------------------------------ apply
function hidden(bar) {
  if (isSolo()) return false;
  return !!_prefs[isMobile() ? "mobile" : "desktop"][bar];
}

function apply() {
  const r = root();
  for (const bar of ["top", "task"]) {
    const on = hidden(bar);
    if (r.classList.contains(`bars-hide-${bar}`) !== on) r.classList.toggle(`bars-hide-${bar}`, on);
    if (!on && r.classList.contains(`bars-show-${bar}`)) r.classList.remove(`bars-show-${bar}`);
  }
  drawFab();
}

function show(bar) {
  clearTimeout(_timers[bar]);
  if (!root().classList.contains(`bars-hide-${bar}`)) return;
  root().classList.add(`bars-show-${bar}`);
  syncFab();
}

function hide(bar) {
  clearTimeout(_timers[bar]);
  if (!root().classList.contains(`bars-show-${bar}`)) return;
  root().classList.remove(`bars-show-${bar}`);
  if (bar === "top") el.userMenu?.classList.add("hidden");
  syncFab();
}

function toggle(bar) {
  root().classList.contains(`bars-show-${bar}`) ? hide(bar) : show(bar);
}

// May the bar NOT disappear right now?
function keepOpen(bar) {
  const b = el[bar];
  if (!b) return false;
  if (bar === "top" && el.userMenu && !el.userMenu.classList.contains("hidden")) return true;
  if (bar === "task" && el.startMenu && !el.startMenu.classList.contains("hidden")) return true;
  if (isMobile()) return false;
  if (b.matches(":hover")) return true;
  const a = document.activeElement;
  return !!(a && a !== document.body && b.contains(a) && a.matches("input, select, textarea"));
}

function scheduleHide(bar, delay = HIDE_DELAY) {
  clearTimeout(_timers[bar]);
  _timers[bar] = setTimeout(() => {
    if (!root().classList.contains(`bars-show-${bar}`)) return;
    if (keepOpen(bar)) { scheduleHide(bar, 400); return; }
    hide(bar);
  }, delay);
}

// ------------------------------------------------------------------ PC: Hover
function makeHotZone(bar) {
  const id = `bars-hot-${bar}`;
  if (document.getElementById(id)) return;
  const z = document.createElement("div");
  z.id = id;
  z.className = `bars-hot bars-hot-${bar}`;
  z.setAttribute("aria-hidden", "true");
  // After showing, a hide timer always runs; as long as the mouse is on the
  // bar (:hover), it extends itself (see keepOpen) - so it also works
  // when the mouse is pulled away quickly and no mouseleave comes.
  z.addEventListener("mouseenter", () => { if (!isMobile()) { show(bar); scheduleHide(bar, 1000); } });
  // Slow "nudging" at the edge with a pen/touch laptop: a tap shows the bar
  z.addEventListener("pointerdown", (e) => { if (!isMobile()) { e.preventDefault(); show(bar); scheduleHide(bar, 2500); } });
  document.getElementById("app")?.appendChild(z);
}

// ------------------------------------------------------------------ Handy: Knopfgruppe
// On the phone ALWAYS four buttons, in a fixed order:
//   taskbar | sidebar (devices) | header bar | menu (applications)
// Every button toggles exactly its element; active = accent colour.
const _svg = (inner) => `<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">${inner}</svg>`;
const _frame = `<rect x="2.5" y="3" width="15" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/>`;
const ICON = {
  task: _svg(_frame + `<rect x="2.5" y="12.5" width="15" height="4.5" rx="2" fill="currentColor"/>`),
  side: _svg(_frame + `<rect x="2.5" y="3" width="5.5" height="14" rx="2" fill="currentColor"/>`),
  top: _svg(_frame + `<rect x="2.5" y="3" width="15" height="4.5" rx="2" fill="currentColor"/>`),
  menu: _svg(`<rect x="3" y="3" width="5.5" height="5.5" rx="1.3" fill="currentColor"/><rect x="11.5" y="3" width="5.5" height="5.5" rx="1.3" fill="currentColor"/><rect x="3" y="11.5" width="5.5" height="5.5" rx="1.3" fill="currentColor"/><rect x="11.5" y="11.5" width="5.5" height="5.5" rx="1.3" fill="currentColor"/>`),
};
const FAB_BUTTONS = [
  ["task", "Show/hide the taskbar"],
  ["side", "Show/hide the devices (sidebar)"],
  ["top", "Show/hide the header bar"],
  ["menu", "Open/close the menu (applications)"],
];

function barVisible(bar) {
  return !hidden(bar) || root().classList.contains(`bars-show-${bar}`);
}

function fabToggleBar(bar) {
  if (hidden(bar)) { toggle(bar); return; }
  // The bar is set to be permanently visible: the button hides it
  // (switches to "hidden" on the phone) - afterwards the same button shows it again.
  setBarPrefs({ mobile: { [bar]: true } });
}

function drawFab() {
  let fab = document.getElementById("bars-fab");
  const need = isMobile() && !isSolo();
  if (root().classList.contains("bars-fab-on") !== need) root().classList.toggle("bars-fab-on", need);
  if (!need) { fab?.remove(); return; }
  if (!fab) {
    fab = document.createElement("div");
    fab.id = "bars-fab";
    fab.className = "bars-fab";
    document.getElementById("app")?.appendChild(fab);
    fab.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-bar]");
      if (!b) return;
      e.stopPropagation();
      const which = b.dataset.bar;
      if (which === "side") document.getElementById("mobile-sidebar-btn")?.click();
      else if (which === "menu") {
        // The menu lives in the taskbar: switch nothing else when opening it.
        document.getElementById("mobile-menu-btn")?.click();
      } else fabToggleBar(which);
      setTimeout(syncFab, 30);
      setTimeout(syncFab, 350);
    });
    fab.innerHTML = FAB_BUTTONS.map(([id, label]) =>
      `<button type="button" data-bar="${id}" title="${label}" aria-label="${label}">${ICON[id]}</button>`).join("");
    // The state of sidebar/menu also changes from outside (swiping,
    // tapping beside it, Esc) -> keep the buttons in step.
    try {
      const mo = new MutationObserver(() => syncFab());
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
      mo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
      const sm = document.getElementById("start-menu");
      if (sm) mo.observe(sm, { attributes: true, attributeFilter: ["class"] });
      const sb = document.querySelector("#app .sidebar, #sidebar, aside");
      if (sb) mo.observe(sb, { attributes: true, attributeFilter: ["class"] });
    } catch { /* never mind */ }
  }
  // Width for CSS (logo/window title move right by that much)
  const n = FAB_BUTTONS.length;
  root().style.setProperty("--bars-fab-w", `${n * 34 + (n - 1) * 4 + 10}px`);
  syncFab();
}

function syncFab() {
  const fab = document.getElementById("bars-fab");
  if (!fab) return;
  const on = {
    top: barVisible("top"),
    task: barVisible("task"),
    menu: !!el.startMenu && !el.startMenu.classList.contains("hidden"),
    side: !!document.querySelector(".mobile-open"),
  };
  for (const [id] of FAB_BUTTONS) {
    const b = fab.querySelector(`[data-bar="${id}"]`);
    if (!b) continue;
    if (b.classList.contains("active") !== on[id]) b.classList.toggle("active", on[id]);
    b.setAttribute("aria-pressed", on[id] ? "true" : "false");
  }
}

// ------------------------------------------------------------------ wiring
function wire() {
  _wired = true;
  makeHotZone("top");
  makeHotZone("task");

  for (const bar of ["top", "task"]) {
    const b = el[bar];
    if (!b) continue;
    b.addEventListener("mouseenter", () => { if (!isMobile()) clearTimeout(_timers[bar]); });
    b.addEventListener("mouseleave", () => { if (!isMobile()) scheduleHide(bar); });
  }

  // Phone: tapping outside hides shown bars again
  document.addEventListener("pointerdown", (e) => {
    if (!isMobile()) return;
    const t = e.target;
    if (t.closest?.("#bars-fab")) return;
    for (const bar of ["top", "task"]) {
      if (!root().classList.contains(`bars-show-${bar}`)) continue;
      if (t.closest?.(bar === "top" ? ".topbar" : ".taskbar")) continue;
      if (bar === "top" && t.closest?.("#user-menu")) continue;
      if (bar === "task" && t.closest?.("#start-menu, .taskbar-tip")) continue;
      scheduleHide(bar, 0);
    }
  }, true);

  // Phone: window/app chosen -> taskbar gone again; menu item -> header bar gone
  document.addEventListener("click", (e) => {
    if (!isMobile()) return;
    const t = e.target;
    if (t.closest?.(".taskbar-window-btn, #taskbar-minimize-all-btn")) scheduleHide("task", 250);
    if (t.closest?.("#start-menu button, #start-menu [data-app]")) scheduleHide("task", 250);
    if (t.closest?.("#user-menu button")) scheduleHide("top", 200);
  });

  // Start menu/user menu closed -> the bar may go again (PC: when not hovered)
  const mo = new MutationObserver(() => {
    if (!isMobile()) {
      if (root().classList.contains("bars-show-task") && !el.task?.matches(":hover")) scheduleHide("task");
      if (root().classList.contains("bars-show-top") && !el.top?.matches(":hover")) scheduleHide("top");
    }
  });
  if (el.startMenu) mo.observe(el.startMenu, { attributes: true, attributeFilter: ["class"] });
  if (el.userMenu) mo.observe(el.userMenu, { attributes: true, attributeFilter: ["class"] });

  // Switch PC <-> phone (rotation, window size) and single window mode
  // Only react when the mode/single window really changes (apply() sets classes
  // on <html> itself - otherwise there would be an endless loop).
  let sig = `${isMobile()}|${isSolo()}`;
  const onModeChange = () => {
    const now = `${isMobile()}|${isSolo()}`;
    if (now === sig) return;
    sig = now;
    hide("top"); hide("task");
    apply();
  };
  new MutationObserver(onModeChange).observe(root(), { attributes: true, attributeFilter: ["class"] });
  new MutationObserver(onModeChange).observe(document.body, { attributes: true, attributeFilter: ["class"] });
}
