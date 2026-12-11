import { t } from "./i18n.js";
// paneltiling.js
// --------------
// Shared, completely modular resize engine for tile layouts (dashboard
// widgets AND the customizable client view). It works purely on the
// rendered geometry and is therefore independent of the concrete grid.
//
// Behaviour like a Windows window manager:
//   • LEFT CLICK on an edge grip  -> all tiles that touch this border
//     are adjusted together (some grow, the others
//     shrink).
//   • RIGHT CLICK on an edge grip -> ONLY the two tiles lying directly at the border
//     (closest to the cursor) are adjusted.
//
// Width is measured in grid columns (1..cols), height freely in pixels.
//
// Integration: call attachEdgeResizers(card, host, opts) per tile element.
//   opts = {
//     cols,                 number of grid columns (default 12)
//     minW,                 minimum width in columns (default 2)
//     panelOf(cardEl)       -> record with {w, h}; mutated directly
//     commit()              save when finished
//   }
// Every tile MUST carry the attribute data-tile so that neighbours can be found.

const TOL = 10;   // pixel tolerance to recognize "the same border"
const midY = (r) => r.top + r.height / 2;
const midX = (r) => r.left + r.width / 2;

export function attachEdgeResizers(card, host, opts = {}) {
  const cols = opts.cols || 12;
  const minW = opts.minW || 2;
  const panelOf = opts.panelOf || ((c) => c._panel);
  const commit = opts.commit || (() => {});

  // Restore the stored height.
  const p0 = panelOf(card);
  if (p0 && p0.h) card.style.height = `${p0.h}px`;

  const gx = document.createElement("div");
  gx.className = "tile-grip tile-grip-x";
  gx.title = t("u_ziehen_breite_andern_linksklick_al");
  gx.addEventListener("contextmenu", (e) => e.preventDefault());
  gx.addEventListener("mousedown", (e) => startWidth(e));
  card.appendChild(gx);

  const gy = document.createElement("div");
  gy.className = "tile-grip tile-grip-y";
  gy.title = t("u_ziehen_hohe_andern_linksklick_alle");
  gy.addEventListener("contextmenu", (e) => e.preventDefault());
  gy.addEventListener("mousedown", (e) => startHeight(e));
  card.appendChild(gy);

  function siblings() { return [...host.querySelectorAll("[data-tile]")]; }

  // ---------------- width (vertical border) ----------------
  function startWidth(e) {
    e.preventDefault(); e.stopPropagation();
    const rightClick = e.button === 2;
    const all = siblings();
    const rects = new Map(all.map((c) => [c, c.getBoundingClientRect()]));
    const X = rects.get(card).right;

    // All whose RIGHT edge lies on this border (grow/shrink with +d),
    // and all whose LEFT edge lies there (opposite).
    let leftSet = all.filter((c) => Math.abs(rects.get(c).right - X) < TOL);
    let rightSet = all.filter((c) => Math.abs(rects.get(c).left - X) < TOL);

    if (rightClick) {
      // Only the grabbed panel + the vertically nearest right neighbour.
      leftSet = [card];
      rightSet = rightSet
        .sort((a, b) => Math.abs(midY(rects.get(a)) - e.clientY) - Math.abs(midY(rects.get(b)) - e.clientY))
        .slice(0, 1);
    }

    const colW = host.getBoundingClientRect().width / cols;
    const startCX = e.clientX;
    const startW = new Map(all.map((c) => [c, panelOf(c).w]));
    document.body.style.userSelect = "none";
    document.body.style.cursor = "ew-resize";
    card.classList.add("tile-resizing");

    function move(ev) {
      let d = Math.round((ev.clientX - startCX) / colW);
      // Limit d so that no affected tile falls below minW / above cols.
      for (const c of leftSet) {
        d = Math.max(d, minW - startW.get(c));
        d = Math.min(d, cols - startW.get(c));
      }
      for (const c of rightSet) {
        d = Math.min(d, startW.get(c) - minW);
        d = Math.max(d, startW.get(c) - cols);
      }
      for (const c of leftSet) {
        const p = panelOf(c); p.w = clamp(startW.get(c) + d, minW, cols);
        c.style.gridColumn = `span ${p.w}`;
      }
      for (const c of rightSet) {
        const p = panelOf(c); p.w = clamp(startW.get(c) - d, minW, cols);
        c.style.gridColumn = `span ${p.w}`;
      }
    }
    function up() {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.style.userSelect = ""; document.body.style.cursor = "";
      card.classList.remove("tile-resizing");
      commit();
    }
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  }

  // ---------------- height (horizontal border) ----------------
  function startHeight(e) {
    e.preventDefault(); e.stopPropagation();
    const rightClick = e.button === 2;
    const all = siblings();
    const rects = new Map(all.map((c) => [c, c.getBoundingClientRect()]));
    const Y = rects.get(card).bottom;

    let topSet = all.filter((c) => Math.abs(rects.get(c).bottom - Y) < TOL);
    let botSet = all.filter((c) => Math.abs(rects.get(c).top - Y) < TOL);

    if (rightClick) {
      topSet = [card];
      botSet = botSet
        .sort((a, b) => Math.abs(midX(rects.get(a)) - e.clientX) - Math.abs(midX(rects.get(b)) - e.clientX))
        .slice(0, 1);
    }
    // If no tile lies below, at least adjust this one.
    if (!topSet.length) topSet = [card];

    const startCY = e.clientY;
    const startH = new Map(all.map((c) => [c, rects.get(c).height]));
    document.body.style.userSelect = "none";
    document.body.style.cursor = "ns-resize";
    card.classList.add("tile-resizing");

    function move(ev) {
      const d = ev.clientY - startCY;
      for (const c of topSet) {
        const h = Math.max(90, startH.get(c) + d);
        c.style.height = `${h}px`; panelOf(c).h = h;
      }
      for (const c of botSet) {
        const h = Math.max(90, startH.get(c) - d);
        c.style.height = `${h}px`; panelOf(c).h = h;
      }
    }
    function up() {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.style.userSelect = ""; document.body.style.cursor = "";
      card.classList.remove("tile-resizing");
      commit();
    }
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  }
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
