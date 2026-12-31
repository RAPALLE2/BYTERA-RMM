// menukeys.js
// -----------
// Opens and closes the app menu (start menu) with the keyboard. Which keys do that is chosen
// in the profile ("App menu with the keyboard"); several can be on at the same time:
//   win       Windows key alone    - see below
//   winAlways Windows key also outside full screen
//   shiftWin  Shift + Windows key
//   ctrl2     Ctrl twice quickly
//   ctrlSpace Ctrl + Space
//   own       a recorded combination {code, ctrl, alt, shift, meta, label}
//
// The Windows key belongs to the operating system: Windows opens its OWN start menu and a web
// page cannot prevent that. The one exception is full screen in Chrome/Edge over HTTPS: there
// the Keyboard Lock API hands the key to the page. So "win" works in full screen only, unless
// "winAlways" is on (then Windows shows its menu as well; on Linux/macOS it depends on the desktop).
//
// Stored per user in localStorage "rmm_menu_keys" and synced to the server (persist.js).

const KEY = "rmm_menu_keys";
const DEFAULTS = { win: true, winAlways: false, shiftWin: false, ctrl2: false, ctrlSpace: false, own: null };
let recorder = null;                                     // set while the profile records a combination
const TAP_MS = 700, DOUBLE_MS = 400;

export function getMenuKeys() {
  try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) || "{}") || {}) }; }
  catch { return { ...DEFAULTS }; }
}
export function setMenuKeys(cfg) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...getMenuKeys(), ...cfg })); } catch { /* private window */ }
  import("./persist.js").then((m) => m.syncToServerSoon()).catch(() => {});
  lock();
}

const menu = () => document.getElementById("start-menu");
const fsRoot = () => document.fullscreenElement || document.webkitFullscreenElement || null;
/** Can this browser hand over the Windows key in full screen? (Chrome/Edge, HTTPS or localhost) */
export const canLockKeys = () => !!navigator.keyboard?.lock;
export const isMac = () => /mac/i.test(navigator.userAgentData?.platform || navigator.platform || "");

export function toggleFullscreen() {
  if (fsRoot()) return (document.exitFullscreen || document.webkitExitFullscreen)?.call(document);
  const el = document.documentElement;
  return (el.requestFullscreen || el.webkitRequestFullscreen)?.call(el, { navigationUI: "hide" });
}

// The whole page in full screen -> reserve the Windows key. A single window in full screen
// (terminal, remote screen) manages its keys itself.
let locked = false;
async function lock() {
  if (!canLockKeys()) return;
  const cfg = getMenuKeys(), fs = fsRoot(), want = !!(fs && fs.contains(menu()) && (cfg.win || cfg.winAlways || cfg.shiftWin));
  try {
    if (want) { await navigator.keyboard.lock(["MetaLeft", "MetaRight"]); locked = true; }
    else if (locked) { locked = false; if (!fs) navigator.keyboard.unlock(); }
  } catch { locked = false; }
}

function toggle() {
  const m = menu(), fs = fsRoot();
  if (!m || (fs && !fs.contains(m))) return false;       // would open invisibly behind the full-screen window
  if (document.getElementById("app")?.classList.contains("hidden")) return false;
  m.classList.toggle("hidden");
  return true;
}

// Key -> readable text ("Ctrl + Alt + M"), or null if it cannot be used
const RESERVED = ["KeyT", "KeyN", "KeyW", "KeyK"];       // tab/window keys of the browser, quick search
export function comboOf(e) {
  if (["Control", "Alt", "Shift", "Meta", "OS", "AltGraph", "CapsLock", "Dead", "Process", "Unidentified"].includes(e.key) || !e.code) return null;
  const fkey = /^F\d+$/.test(e.code), mod = e.ctrlKey || e.altKey || e.metaKey;
  if (!mod && !fkey) return null;                        // single letters are needed for typing
  if (e.key === "Escape" || e.key === "Tab" || e.getModifierState?.("AltGraph")) return null;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && RESERVED.includes(e.code)) return null;
  const name = e.code === "Space" ? "Space" : e.key.length === 1 ? e.key.toUpperCase() : e.key;
  const label = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && (isMac() ? "Cmd" : "Win"), name].filter(Boolean).join(" + ");
  return { code: e.code, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, label };
}
const matches = (c, e) => c && e.code === c.code && e.ctrlKey === !!c.ctrl && e.altKey === !!c.alt && e.shiftKey === !!c.shift && e.metaKey === !!c.meta;

export function initMenuKeys() {
  let tap = null;                                        // key that is held down on its own {key, at, shift}
  let lastCtrl = 0;
  const cancel = () => { tap = null; lastCtrl = 0; };
  const isWin = (e) => e.key === "Meta" || e.key === "OS";

  window.addEventListener("keydown", (e) => {
    if (recorder) { cancel(); recorder(e); return; }     // recording in the profile
    if (e.repeat) return;
    const cfg = getMenuKeys();
    if (isWin(e)) {
      tap = e.ctrlKey || e.altKey ? null : { key: "win", at: Date.now(), shift: e.shiftKey };
      if (locked) e.preventDefault();
      return;
    }
    if (e.key === "Shift" && tap?.key === "win") { tap.shift = true; return; }
    if (e.key === "Control") { tap = e.shiftKey || e.altKey || e.metaKey ? null : { key: "ctrl", at: Date.now() }; return; }
    if (e.key !== "Shift") cancel();                     // Win+E, Ctrl+C ...: not a single key
    const space = cfg.ctrlSpace && matches({ code: "Space", ctrl: true }, e);
    if (!space && !matches(cfg.own, e)) return;
    // Remote screens and terminals need their combinations themselves (like Ctrl+K).
    if (document.activeElement?.closest?.(".rmm-window img[tabindex], .xterm, .term-host, [data-capture-keys]")) return;
    if (toggle()) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  window.addEventListener("keyup", (e) => {
    const hit = tap;
    if (isWin(e)) {
      tap = null;
      if (!hit || hit.key !== "win" || Date.now() - hit.at > TAP_MS) return;
      const cfg = getMenuKeys(), full = !!fsRoot() && locked;
      if (hit.shift || e.shiftKey ? cfg.shiftWin : (cfg.win && full) || cfg.winAlways) { e.preventDefault(); toggle(); }
    } else if (e.key === "Control") {
      tap = null;
      if (!hit || hit.key !== "ctrl" || Date.now() - hit.at > TAP_MS || !getMenuKeys().ctrl2) { lastCtrl = 0; return; }
      if (Date.now() - lastCtrl < DOUBLE_MS) { lastCtrl = 0; toggle(); } else lastCtrl = Date.now();
    }
  }, true);
  window.addEventListener("pointerdown", cancel, true);  // Ctrl+click, Win+click
  window.addEventListener("wheel", cancel, { capture: true, passive: true });   // Ctrl+wheel = zoom
  window.addEventListener("blur", cancel);

  // "Full screen" in the user menu - the Windows key only works there.
  const um = document.getElementById("user-menu"), hr = um?.querySelector("hr");
  if (hr && (document.fullscreenEnabled || document.webkitFullscreenEnabled)) {
    const b = document.createElement("button");
    b.id = "btn-page-fs";
    const text = () => { b.textContent = fsRoot() ? "⛶ Exit full screen" : "⛶ Full screen"; };
    text(); um.insertBefore(b, hr);
    b.addEventListener("click", () => { um.classList.add("hidden"); Promise.resolve(toggleFullscreen()).catch(() => {}); });
    document.addEventListener("fullscreenchange", text); document.addEventListener("webkitfullscreenchange", text);
  }

  // Slightly later: windows with their own full screen release the keyboard in the same event.
  const later = () => setTimeout(lock, 60);
  document.addEventListener("fullscreenchange", later);
  document.addEventListener("webkitfullscreenchange", later);
}

// ------------------------------------------------------------------ section in the profile
export function menuKeysHtml() {
  const c = getMenuKeys(), cmd = isMac();
  const row = (id, text, hint = "") => `<label style="display:flex;align-items:flex-start;gap:8px;cursor:pointer;font-size:13px;margin:7px 0;max-width:520px">
    <input type="checkbox" data-mk="${id}" ${c[id] ? "checked" : ""} style="margin-top:2px">
    <span>${text}${hint ? `<br><span style="font-size:11.5px;color:var(--subtext)">${hint}</span>` : ""}</span></label>`;
  return `<h3 style="margin-top:26px">App menu with the keyboard</h3>
    ${row("win", cmd ? "Cmd key in full screen" : "Windows key in full screen", canLockKeys()
      ? "Outside full screen Windows keeps this key for its own start menu."
      : "This browser cannot do that. It works in Chrome and Edge over HTTPS.")}
    ${row("winAlways", cmd ? "Cmd key also outside full screen" : "Windows key also outside full screen", "The start menu of Windows opens as well then - a web page cannot prevent that.")}
    ${row("shiftWin", cmd ? "Shift + Cmd key" : "Shift + Windows key", "Outside full screen it depends on the system whether its own menu opens too.")}
    ${row("ctrl2", "Press Ctrl twice quickly", "Works without full screen too.")}
    ${row("ctrlSpace", "Ctrl + Space")}
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0;font-size:13px">
      <span>Own combination:</span>
      <button type="button" class="btn btn-sm" data-mk-rec data-no-i18n></button>
      <button type="button" class="btn btn-sm" data-mk-clear title="Remove">✕</button></div>
    <button type="button" class="btn btn-sm" data-mk-fs>⛶ Full screen on / off</button>`;
}
export function bindMenuKeys(box, tr = (s) => s) {
  const rec = box.querySelector("[data-mk-rec]"), clear = box.querySelector("[data-mk-clear]");
  const show = () => {
    const o = getMenuKeys().own, on = recorder === record;
    rec.textContent = on ? tr("Press the keys …") : o?.label || tr("Record");
    rec.classList.toggle("btn-primary", on); clear.style.display = o && !on ? "" : "none";
  };
  const stop = () => { if (recorder === record) recorder = null; window.removeEventListener("pointerdown", outside, true); show(); };
  const outside = (e) => { if (e.target !== rec) stop(); };
  function record(e) {
    if (!rec.isConnected) { stop(); return; }            // window closed meanwhile
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.key === "Escape") { stop(); return; }
    if (["Control", "Alt", "Shift", "Meta", "OS", "AltGraph"].includes(e.key)) return;    // still waiting for the real key
    const c = comboOf(e);
    if (!c) { window.notify?.(tr("This combination is not possible - use Ctrl, Alt or an F key, not one of the browser."), "warning", 5000); return; }
    setMenuKeys({ own: c }); stop();
  }
  box.querySelectorAll("[data-mk]").forEach((i) => i.addEventListener("change", () => setMenuKeys({ [i.dataset.mk]: i.checked })));
  rec.addEventListener("click", () => {
    if (recorder === record) { stop(); return; }
    recorder = record; window.addEventListener("pointerdown", outside, true); show();
  });
  clear.addEventListener("click", () => { setMenuKeys({ own: null }); show(); });
  const fs = box.querySelector("[data-mk-fs]");
  fs.style.display = document.fullscreenEnabled || document.webkitFullscreenEnabled ? "" : "none";
  fs.addEventListener("click", () => { Promise.resolve(toggleFullscreen()).catch(() => {}); });
  show();
}
