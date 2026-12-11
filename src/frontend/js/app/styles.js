// styles.js (core) - docking points for user interface styles
// -----------------------------------------------------------
// The core brings exactly ONE style: "futuristic" (desktop with windows).
// All further styles (Classic, Classic Hard, own ones) come from the module
// "styles" (src/modules/styles, see its README.md). So that a style can rebuild
// the user interface without the core knowing it, there are three
// Andockstellen:
//
//   setMainContentRenderer(fn)  fn(el) draws the main area (dashboard /
//                               selection) itself; return false = the core draws
//   onMetrics(fn)               fn(clientId) on new live values of a client,
//                               return > 0 = "I updated"
//   onWindowsChanged(fn)        fn() when the window list changes
//
// applyBaseStyle(id) sets body[data-style] and the class design-futuristic.
// Errors in a hook are swallowed (console) - a broken style must not
// paralyse the user interface.

let _mainRenderer = null;
const _metrics = new Set();
const _windows = new Set();

export function applyBaseStyle(id) {
  const style = id || "futuristic";
  document.body.dataset.style = style;
  document.body.classList.toggle("design-futuristic", style === "futuristic");
}

export function setMainContentRenderer(fn) { _mainRenderer = typeof fn === "function" ? fn : null; }
export function onMetrics(fn) { if (typeof fn === "function") _metrics.add(fn); }
export function onWindowsChanged(fn) { if (typeof fn === "function") _windows.add(fn); }

/** true = a style has drawn the main area */
export function renderMainByStyle(el) {
  if (!_mainRenderer) return false;
  try { return _mainRenderer(el) !== false; }
  catch (e) { console.error("[styles] Hauptbereich:", e); return false; }
}

export function runMetricsHooks(clientId) {
  let n = 0;
  for (const fn of _metrics) {
    try { n += Number(fn(clientId)) || 0; } catch (e) { console.error("[styles] metrics:", e); }
  }
  return n;
}

export function runWindowsHooks() {
  for (const fn of _windows) {
    try { fn(); } catch (e) { console.error("[styles] windows:", e); }
  }
}

// ---------------------------------------------------------------- selection
const CORE_STYLE = { id: "futuristic", name: "Futuristic", description: "Default: desktop with windows" };

/** All selectable styles. Without module "styles" only the core default. */
export async function listStyles() {
  try {
    const tok = localStorage.getItem("rmm_token") || "";
    const r = await fetch("/api/styles", { headers: tok ? { Authorization: `Bearer ${tok}` } : {}, cache: "no-store" });
    if (!r.ok) return [CORE_STYLE];
    const d = await r.json();
    const list = (d.styles || []).filter((s) => s && s.id);
    return list.some((s) => s.id === "futuristic") ? list : [CORE_STYLE, ...list];
  } catch {
    return [CORE_STYLE];
  }
}

/** Fill a <select> with all styles.
 *  opts.current    = chosen ID ("" = default of the installation)
 *  opts.withDefault = prepend the entry "Default of the installation (<name>)"
 *  opts.defaultId   = ID of the installation default (for its name) */
export async function fillStyleSelect(sel, { current = "", withDefault = false, defaultId = "futuristic" } = {}) {
  if (!sel) return;
  const list = await listStyles();
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const name = (id) => list.find((s) => s.id === id)?.name || "Futuristic";
  let html = withDefault ? `<option value="">Default of the installation (${esc(name(defaultId))})</option>` : "";
  html += list.map((s) => `<option value="${esc(s.id)}" title="${esc(s.description || "")}">${esc(s.name)}${s.description ? " – " + esc(s.description) : ""}</option>`).join("");
  // keep a stored but currently unavailable choice visible
  if (current && !list.some((s) => s.id === current)) {
    html += `<option value="${esc(current)}">${esc(current)} (not available – module “Styles” off?)</option>`;
  }
  sel.innerHTML = html;
  sel.value = current || (withDefault ? "" : "futuristic");
}
