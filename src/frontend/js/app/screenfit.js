// screenfit.js
// ------------
// Get as much space as possible out of a phone:
//   * "⛶ Full screen" in the user menu (Fullscreen API) + option "start in
//     full screen" (the browser only allows it after a tap, so it happens on
//     the first tap after loading).
//   * "🔍 Zoom out" 100 / 90 / 80 / 70 %: zooms the whole page OUT like the
//     browser would (viewport meta initial-scale) -> more columns, more
//     rows, everything a bit smaller. Only on phones/tablets (is-mobile).
//   * Web app manifest (index.html): "Add to home screen" opens BYTERA
//     without browser bars - the only real full screen on iPhones, which
//     have no Fullscreen API.
// Settings are DEVICE-bound (localStorage "bytera-screen"), not synced to the
// server: a zoom that fits the phone would be wrong on the PC.

const KEY = "bytera-screen";
const ZOOMS = [1, 0.9, 0.8, 0.7];

function load() {
  try { return { zoom: 1, autoFs: false, ...(JSON.parse(localStorage.getItem(KEY) || "{}")) }; }
  catch { return { zoom: 1, autoFs: false }; }
}
function save(cfg) { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch { /* ignore */ } }

const isMobile = () => document.documentElement.classList.contains("is-mobile")
  || window.matchMedia("(max-width: 900px), ((pointer: coarse) and (orientation: portrait))").matches;
const fsSupported = () => !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const inFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
const isStandalone = () => window.matchMedia("(display-mode: standalone), (display-mode: fullscreen)").matches
  || window.navigator.standalone === true;

async function enterFs() {
  const el = document.documentElement;
  try {
    if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: "hide" });
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
  } catch { /* refused (no tap, iframe, ...) */ }
}
async function exitFs() {
  try {
    if (document.exitFullscreen) await document.exitFullscreen();
    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
  } catch { /* ignore */ }
}

function applyZoom(z) {
  const meta = document.querySelector('meta[name="viewport"]');
  if (!meta) return;
  const zoom = isMobile() && ZOOMS.includes(z) ? z : 1;
  // initial-scale < 1 makes the layout viewport WIDER (device width / zoom):
  // the page gets more room and is shown smaller - exactly "zoom out".
  meta.setAttribute("content",
    `width=device-width, initial-scale=${zoom}, minimum-scale=${Math.min(zoom, 1)}, viewport-fit=cover`);
  document.documentElement.dataset.mzoom = String(Math.round(zoom * 100));
  // window sizes / layouts depend on the viewport
  setTimeout(() => window.dispatchEvent(new Event("resize")), 120);
}

function menuLabelFs() {
  if (inFs()) return "⛶ Exit full screen";
  return "⛶ Full screen";
}

export function initScreenFit() {
  const cfg = load();
  applyZoom(cfg.zoom);

  // "start in full screen": on the first tap (browsers require a gesture)
  if (cfg.autoFs && fsSupported() && isMobile() && !isStandalone()) {
    const once = () => {
      document.removeEventListener("pointerup", once, true);
      if (!inFs()) enterFs();
    };
    document.addEventListener("pointerup", once, true);
  }

  // ---- entries in the user menu ----
  const menu = document.getElementById("user-menu");
  const hr = menu?.querySelector("hr");
  if (!menu || !hr || menu.querySelector("#btn-screen-fs")) return;
  const mk = (id, text) => {
    const b = document.createElement("button");
    b.id = id; b.className = "screenfit-item"; b.textContent = text;
    menu.insertBefore(b, hr);
    return b;
  };
  const fsBtn = mk("btn-screen-fs", menuLabelFs());
  const autoBtn = mk("btn-screen-autofs", "");
  const zoomBtn = mk("btn-screen-zoom", "");

  const refresh = () => {
    const c = load();
    const mobile = isMobile();
    fsBtn.textContent = menuLabelFs();
    // no Fullscreen API (iPhone) -> the entry explains "Add to home screen"
    // style.display instead of [hidden]: the menu CSS sets display on its buttons
    fsBtn.style.display = !mobile || isStandalone() ? "none" : "";
    autoBtn.style.display = !mobile || !fsSupported() || isStandalone() ? "none" : "";
    autoBtn.textContent = `${c.autoFs ? "☑" : "☐"} Start in full screen`;
    zoomBtn.style.display = mobile ? "" : "none";
    zoomBtn.textContent = `🔍 Zoom: ${Math.round((mobile ? c.zoom : 1) * 100)} %`;
  };
  refresh();
  document.getElementById("user-menu-btn")?.addEventListener("click", refresh);
  document.addEventListener("fullscreenchange", refresh);
  document.addEventListener("webkitfullscreenchange", refresh);
  window.matchMedia("(max-width: 900px), ((pointer: coarse) and (orientation: portrait))")
    .addEventListener?.("change", () => { refresh(); applyZoom(load().zoom); });

  fsBtn.addEventListener("click", () => {
    if (!fsSupported()) {
      window.notify?.("This browser has no full screen mode for web pages (e.g. iPhone). "
        + "Use \"Share → Add to Home Screen\": BYTERA then opens without browser bars.", "info", 9000);
      return;
    }
    inFs() ? exitFs() : enterFs();
    menu.classList.add("hidden");
  });
  autoBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const c = load(); c.autoFs = !c.autoFs; save(c); refresh();
    if (c.autoFs && !inFs()) enterFs();
  });
  zoomBtn.addEventListener("click", (e) => {
    e.stopPropagation();             // keep the menu open: tap again for the next step
    const c = load();
    const i = ZOOMS.indexOf(c.zoom);
    c.zoom = ZOOMS[(i + 1) % ZOOMS.length];
    save(c); applyZoom(c.zoom); refresh();
  });
}
