// app.js (module "topology") - ONE window for the 2D map and the 3D view
// ----------------------------------------------------------------------
// The switch "2D | 3D" sits at the front of the toolbar. Both views keep running side by side
// (nothing is lost when switching) and stay on the same map: what is open in 2D becomes the
// figure in 3D and the other way round.
//   topology.js  2D map with editor and discovery      racks.js / net3d.js  3D view and network closets

import { registerCleanup } from "/js/app/windowmanager.js";
import { renderTopology } from "./topology.js";
import { renderRacks } from "./racks.js";

const KEY = "rmm_topology_mode";
const stored = () => { try { return localStorage.getItem(KEY); } catch { return null; } };

export const renderTopologyApp = (body, win) => mount(body, win, win?.props?.mode || stored() || "2d");
// Old app "Racks 3D" (favourites, open windows): the same window, started in 3D
export const renderRacksApp = (body, win) => mount(body, win, win?.props?.mode || "3d");

function mount(body, win, first) {
  body.innerHTML = `<div data-pane="2d" style="height:100%" hidden></div><div data-pane="3d" style="height:100%" hidden></div>`;
  const pane = { "2d": body.querySelector('[data-pane="2d"]'), "3d": body.querySelector('[data-pane="3d"]') };
  const view = {};
  let last = null;                                       // map both views had in common the last time

  const sw = document.createElement("div");
  sw.className = "seg";
  sw.style.cssText = "display:inline-flex;flex:none;gap:0;border:1px solid var(--border);border-radius:var(--ui-radius,7px);overflow:hidden";
  sw.setAttribute("role", "group");
  sw.innerHTML = [["2d", "🗺️ 2D", "Map (2D)"], ["3d", "🧊 3D", "Figure (3D)"]].map(([m, l, tip]) =>
    `<button type="button" class="btn btn-sm" data-mode="${m}" title="${tip}" style="border:0;border-radius:0;margin:0">${l}</button>`).join("");
  sw.addEventListener("click", (e) => { const b = e.target.closest("[data-mode]"); if (b) go(b.dataset.mode); });

  function go(mode, start = false) {
    if (view.mode === mode) return;
    const from = view.mode;
    view.mode = mode;
    if (win?.props) win.props.mode = mode;               // stays after a reload of the page
    if (!start) { try { localStorage.setItem(KEY, mode); } catch { /* private window */ } }
    for (const m of ["2d", "3d"]) pane[m].hidden = m !== mode;
    if (mode === "2d" && !view["2d"]) view["2d"] = renderTopology(pane["2d"], null);
    if (mode === "3d" && !view["3d"]) view["3d"] = renderRacks(pane["3d"], null, () => go("2d"));
    sw.querySelectorAll("[data-mode]").forEach((b) => { b.classList.toggle("btn-primary", b.dataset.mode === mode); b.setAttribute("aria-pressed", b.dataset.mode === mode); });
    pane[mode].querySelector(mode === "2d" ? ".tp-bar" : ".rk-bar").prepend(sw);
    view["3d"]?.visible(mode === "3d");
    if (!from) return;
    if (mode === "3d") {                                 // same map, unless something else was chosen in 3D meanwhile
      const src = view["2d"].source;
      if (src !== last) { last = src; view["3d"].show(src); }
      if (view["3d"].source === src) view["3d"].unfold();
    } else {
      const src = view["3d"].source;
      if (src) { last = src; view["2d"].show(src); }     // whole network / closet: 2D stays where it is
    }
  }
  go(first === "3d" ? "3d" : "2d", true);
  if (win?.key) registerCleanup(win.key, () => { view["2d"]?.end(); view["3d"]?.end(); });
}
