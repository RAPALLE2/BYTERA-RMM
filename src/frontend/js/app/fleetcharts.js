// fleetcharts.js
// --------------
// Shared building blocks for the fleet overview: the interactive
// donut chart (hover highlight + tooltip with client list) and the
// groupBy helper. Used by the dashboard (dashboard.js) AND by the
// fleet widgets (dashwidgets.js, kind "fleetdonut") - so the
// fleet overview is available as a freely movable/editable/deletable widget.

import { esc } from "./utils.js";
import { t } from "./i18n.js";

export const FLEET_PALETTE = [
  "#4da6ff", "#3ecf8e", "#f5a524", "#ff4d6d", "#a78bfa",
  "#22d3ee", "#fb923c", "#e879f9", "#84cc16", "#f43f5e",
  "#2dd4bf", "#facc15", "#60a5fa", "#c084fc", "#34d399",
];

// A single tooltip element for all donuts (follows the mouse).
let _tip = null;
function tipEl() {
  if (_tip) return _tip;
  // Global catch rules against "hanging" tooltips: if during the hover
  // the user clicked + dragged away (mouseleave then never fires) or the view
  // changed, the tooltip stayed. Now it disappears on EVERY
  // mousedown, drag start, scroll and window blur - and on client/
  // view change (hideFleetTip in app.js renderMainContent).
  document.addEventListener("mousedown", hideFleetTip, true);
  document.addEventListener("dragstart", hideFleetTip, true);
  document.addEventListener("scroll", hideFleetTip, true);
  window.addEventListener("blur", hideFleetTip);
  _tip = document.createElement("div");
  _tip.style.cssText = `
    position: fixed; z-index: 6000; pointer-events: none; display: none;
    background: var(--panel, #131c2b); color: var(--text, #e8eef7);
    border: 1px solid var(--border, #2a3550); border-radius: 10px;
    padding: 8px 12px; font-size: 12px; line-height: 1.5; max-width: 320px;
    box-shadow: 0 10px 30px rgba(0,0,0,0.5);`;
  document.body.appendChild(_tip);
  return _tip;
}
export function showFleetTip(html, x, y) {
  const el = tipEl();
  el.innerHTML = html;
  el.style.display = "block";
  const pad = 14;
  let left = x + pad, top = y + pad;
  const r = el.getBoundingClientRect();
  if (left + r.width > window.innerWidth - 8) left = x - r.width - pad;
  if (top + r.height > window.innerHeight - 8) top = y - r.height - pad;
  el.style.left = left + "px";
  el.style.top = top + "px";
}
export function hideFleetTip() { if (_tip) _tip.style.display = "none"; }

// Groups clients by a key function -> [{label,count,items,color}]
export function groupBy(clients, keyFn, colorFn) {
  const map = new Map();
  for (const c of clients) {
    const key = keyFn(c) || "unknown";
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(c.hostname || c.id);
  }
  const entries = [...map.entries()].sort((a, b) => b[1].length - a[1].length);
  return entries.map(([label, items], i) => ({
    label, count: items.length, items,
    color: colorFn ? colorFn(label, i) : FLEET_PALETTE[i % FLEET_PALETTE.length],
  }));
}

// Builds ONE interactive donut chart as a DOM element.
//   segments: [{label, count, items, color}]
//   opts.title: optional title (dashboard card); widgets leave it out
//               because the widget itself already has a header with title.
//   opts.card:  true = with "dash-card" frame (dashboard), false = bare (widget)
export function buildFleetDonut(segments, opts = {}) {
  const { title = null, card = false, size = 168 } = opts;
  const total = segments.reduce((s, x) => s + x.count, 0);
  // Compact mode (small widgets, e.g. one height unit): thinner ring,
  // but the legend texts deliberately stay as big as in the readable pie.
  const compact = size <= 110;
  const legendFs = compact ? (segments.length <= 3 ? 15 : 13.5) : 13;
  const legendPad = compact ? (segments.length <= 3 ? "3px 3px" : "1px 3px") : "3px 4px";
  const legendGap = compact ? 6 : 8;
  const totalFs = compact ? (String(total).length > 2 ? 18 : 22) : 30;
  const totalLabelFs = compact ? 8.5 : 11;
  const totalLabelOffset = compact ? 11 : 16;
  const stroke = compact ? 16 : 26, hoverGrow = compact ? 4 : 6;
  // Choose the radius so that the ring, thickened on hover, also fits completely into
  // the SVG area and is not cut off at the edge.
  const r = (size - stroke - hoverGrow) / 2 - 2, cx = size / 2, cy = size / 2;
  const C = 2 * Math.PI * r;

  const wrap = document.createElement("div");
  if (card) wrap.className = "dash-card";

  let circles = "";
  if (total === 0) {
    circles = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--border)" stroke-width="${stroke}"/>`;
  } else {
    let offset = 0;
    segments.forEach((s, i) => {
      const frac = s.count / total;
      const len = frac * C;
      circles += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none"
        stroke="${s.color}" stroke-width="${stroke}"
        stroke-dasharray="${len.toFixed(3)} ${(C - len).toFixed(3)}"
        stroke-dashoffset="${(-offset).toFixed(3)}"
        transform="rotate(-90 ${cx} ${cy})"
        class="dash-seg" data-seg="${i}" style="cursor:pointer;transition:stroke-width .12s,opacity .12s"/>`;
      offset += len;
    });
  }

  const legend = segments.map((s, i) => `
    <div class="dash-legend-row" data-seg="${i}" style="display:flex;align-items:center;gap:${legendGap}px;padding:${legendPad};border-radius:6px;cursor:pointer;font-size:${legendFs}px">
      <span style="width:${compact ? 9 : 11}px;height:${compact ? 9 : 11}px;border-radius:3px;background:${s.color};flex-shrink:0"></span>
      <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.label)}</span>
      <span style="color:var(--subtext);font-variant-numeric:tabular-nums">${s.count}</span>
    </div>`).join("") || `<div style="color:var(--subtext);font-size:12px;padding:4px">No data</div>`;

  wrap.innerHTML = `
    ${title ? `<div class="dash-card-title">${esc(title)}</div>` : ""}
    <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap">
      <div style="position:relative;width:${size}px;height:${size}px;flex-shrink:0">
        <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" style="overflow:visible">${circles}</svg>
        <div style="position:absolute;inset:0;pointer-events:none;text-align:center">
          <div style="position:absolute;left:0;right:0;top:50%;transform:translateY(-50%);font-size:${totalFs}px;font-weight:700;line-height:1">${total}</div>
          <div style="position:absolute;left:0;right:0;top:calc(50% + ${totalLabelOffset}px);font-size:${totalLabelFs}px;line-height:1;color:var(--subtext);white-space:nowrap">total</div>
        </div>
      </div>
      <div style="flex:1;min-width:${compact ? 90 : 150}px;${compact ? `max-height:${size}px;overflow:auto` : ""}">${legend}</div>
    </div>
  `;

  // Hover logic (segment + legend share the same highlight/tooltip).
  const segEls = wrap.querySelectorAll(".dash-seg");
  const rowEls = wrap.querySelectorAll(".dash-legend-row");

  function tipHtml(s) {
    const pct = total ? Math.round((s.count / total) * 100) : 0;
    const list = (s.items || []).slice(0, 12).map((h) => `• ${esc(h)}`).join("<br>");
    const more = (s.items || []).length > 12 ? `<br><span style="color:var(--subtext)">… ${t("app_and_more", { n: s.items.length - 12 })}</span>` : "";
    return `<b>${esc(s.label)}</b> — ${s.count} (${pct}%)<br><span style="color:var(--subtext)">${list}${more}</span>`;
  }
  function highlight(i, on) {
    const seg = wrap.querySelector(`.dash-seg[data-seg="${i}"]`);
    if (seg) { seg.style.strokeWidth = on ? (stroke + hoverGrow) : stroke; seg.setAttribute("opacity", on ? "1" : ""); }
    segEls.forEach((e) => { if (e !== seg) e.setAttribute("opacity", on ? "0.45" : ""); });
    const row = wrap.querySelector(`.dash-legend-row[data-seg="${i}"]`);
    if (row) row.style.background = on ? "var(--panel-2, #1b2740)" : "";
  }
  // Hover COOLDOWN (0.2 s): the enlargement/highlight may change its state at most every
  // 200 ms. Without that the ring flickered "big-small-
  // big-small" when the cursor stood at the segment edge or the content under
  // the cursor was updated.
  let hoverActive = -1;        // currently highlighted segment (-1 = none)
  let hoverTimer = null;
  let hoverLastChange = 0;
  function requestHover(i, on) {
    const want = on ? i : -1;
    if (want === hoverActive) { clearTimeout(hoverTimer); hoverTimer = null; return; }
    const apply = () => {
      hoverTimer = null;
      if (want === hoverActive) return;
      if (hoverActive >= 0) highlight(hoverActive, false);
      if (want >= 0) highlight(want, true);
      hoverActive = want;
      hoverLastChange = Date.now();
      if (want < 0) hideFleetTip();
    };
    const wait = 200 - (Date.now() - hoverLastChange);
    clearTimeout(hoverTimer);
    if (wait <= 0) apply();
    else hoverTimer = setTimeout(apply, wait);
  }
  function bind(el) {
    const i = +el.dataset.seg;
    const s = segments[i];
    el.addEventListener("mouseenter", (e) => { requestHover(i, true); showFleetTip(tipHtml(s), e.clientX, e.clientY); });
    el.addEventListener("mousemove", (e) => showFleetTip(tipHtml(s), e.clientX, e.clientY));
    el.addEventListener("mouseleave", () => requestHover(i, false));
  }
  segEls.forEach(bind);
  rowEls.forEach(bind);

  return wrap;
}

// Attaches the fleet overview hover (tooltip follows the mouse) generically to an
// element. htmlFn is evaluated fresh on every show (live values).
// If htmlFn returns nothing (null/empty), NO tooltip is shown - so a
// hover attached once can be switched on/off per render (e.g. when a
// widget changes its view and finer per-element hovers take over).
export function attachHoverTip(el, htmlFn) {
  if (!el) return;
  el.style.cursor = el.style.cursor || "default";
  const show = (e) => {
    const html = htmlFn();
    if (!html) return;   // disabled: do not disturb the per-element hovers of the children
    showFleetTip(html, e.clientX, e.clientY);
  };
  el.addEventListener("mouseenter", show);
  el.addEventListener("mousemove", show);
  el.addEventListener("mouseleave", () => hideFleetTip());
}

// ------------------------------------------------------------------
// Responsive scale: scales a (fixed-size) chart content so that it
// always fits completely into its container - e.g. when a 2x1 widget is
// shrunk to 1x1. The inner content keeps its aspect ratio and
// is shrunk proportionally via CSS transform (never enlarged).
// Call AFTER inserting the content into `holder`.
// ------------------------------------------------------------------
export function fitToContainer(holder) {
  if (!holder || !holder.firstElementChild) return;
  const inner = holder.firstElementChild;
  const apply = () => {
    if (!holder.isConnected) { ro.disconnect(); return; }
    // Reset the transform to measure the natural size.
    inner.style.transform = "";
    inner.style.transformOrigin = "center center";
    const availW = holder.clientWidth, availH = holder.clientHeight;
    const needW = inner.scrollWidth, needH = inner.scrollHeight;
    if (!availW || !availH || !needW || !needH) return;
    const scale = Math.min(1, availW / needW, availH / needH);
    if (scale < 0.999) inner.style.transform = `scale(${scale.toFixed(3)})`;
  };
  const ro = new ResizeObserver(apply);
  ro.observe(holder);
  // Measure initially after the layout.
  requestAnimationFrame(apply);
}

// ------------------------------------------------------------------
// Responsive scale V2: scales a content with a FIXED natural size
// (optimized for 1x1 cells) proportionally into its container - DOWN
// (always fits) and UP (2x2 cell => content ~twice as big, exactly
// the same proportions). Call AFTER inserting the content into `holder`.
// ------------------------------------------------------------------
export function scaleToContainer(holder) {
  if (!holder || !holder.firstElementChild) return;
  const inner = holder.firstElementChild;
  if (inner.dataset && inner.dataset.stretch === "fill") {
    inner.style.transform = "";
    inner.style.transformOrigin = "";
    inner.style.width = "100%";
    inner.style.height = "100%";
    inner.style.maxWidth = "100%";
    inner.style.maxHeight = "100%";
    inner.style.minWidth = "0";
    inner.style.minHeight = "0";
    inner.style.boxSizing = "border-box";
    return;
  }
  inner.style.flex = "none";
  const apply = () => {
    if (!holder.isConnected) { ro.disconnect(); return; }
    inner.style.transform = "";
    inner.style.transformOrigin = "center center";
    const availW = holder.clientWidth, availH = holder.clientHeight;
    const needW = inner.scrollWidth, needH = inner.scrollHeight;
    if (!availW || !availH || !needW || !needH) return;
    // IMPORTANT: when detaching into an app the container is MUCH bigger
    // than the native widget size (240x88). Previously it was scaled up
    // without limit -> the content (big number + nowrap label) grew beyond the
    // edge, because a scaled ellipsis width no longer limits anything.
    // Solution: cap upscaling at max. 2.4x so that text always stays in the
    // visible area; downscaling (cell smaller than native)
    // stays unlimited so that nothing is cut off in small tiles.
    const raw = Math.min(availW / needW, availH / needH);
    const scale = raw > 1 ? Math.min(raw, 2.4) : raw;
    if (Math.abs(scale - 1) > 0.005) inner.style.transform = `scale(${scale.toFixed(3)})`;
    // Scaling happens around the centre of the CONTENT. If the content was
    // wider/taller than the cell it started at the left/top edge, so after
    // shrinking it sat off-centre and was cut off on the right (narrow
    // panels: gauges, donuts). Move it into the middle of the cell.
    const hr = holder.getBoundingClientRect(), ir = inner.getBoundingClientRect();
    const dx = (hr.left + hr.width / 2) - (ir.left + ir.width / 2);
    const dy = (hr.top + hr.height / 2) - (ir.top + ir.height / 2);
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
      inner.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)` +
        (Math.abs(scale - 1) > 0.005 ? ` scale(${scale.toFixed(3)})` : "");
    }
  };
  const ro = new ResizeObserver(apply);
  ro.observe(holder);
  requestAnimationFrame(apply);
}

// ------------------------------------------------------------------
// Timestamped history chart (line / area / spark) with a hover like the
// network chart in the metrics panel: vertical hover line, point markers
// on the curve and a tooltip with TIME + exact values of all series at the
// nearest data point.
//   series: [{ label, color, values:[..], timestamps:[..] }]
//   opts:   { width, height, mode:"line"|"area"|"spark", axes, yMax,
//             formatValue(v) }
// ------------------------------------------------------------------
export function timeSeriesChart(series, opts = {}) {
  const {
    width = 240, height = 82, mode = "line",
    axes = mode !== "spark", yMax = null, formatValue = null,
  } = opts;
  const padL = axes ? 34 : 4, padR = 6, padT = 6, padB = axes ? 15 : 4;
  const plotW = width - padL - padR, plotH = height - padT - padB;
  const fmt = (v) => (formatValue ? formatValue(v) : String(Math.round(v)));
  const timeFmt = (ts) => new Date(ts).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  let max = yMax;
  if (max == null) { max = 1; for (const s of series) for (const v of (s.values || [])) if (v > max) max = v; }
  const min = Math.min(0, ...series.flatMap((s) => s.values || []));
  const span = (max - min) || 1;

  const ptsFor = (values) => (values || []).map((v, i) => ({
    x: padL + (values.length <= 1 ? 0 : (i / (values.length - 1)) * plotW),
    y: padT + plotH - ((v - min) / span) * plotH, v, i,
  }));

  // y axis (0 / middle / max) + subtle grid lines
  const yLabels = !axes ? "" : [0, 0.5, 1].map((f) => {
    const y = padT + plotH - f * plotH;
    return `<text x="${padL - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--subtext)" font-size="8.5">${esc(fmt(min + f * span))}</text>
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="1" opacity="0.45"/>`;
  }).join("");

  // x axis: time of the first/last data point (if timestamps exist)
  const ts0 = series[0]?.timestamps;
  const xLabels = axes && ts0 && ts0.length > 1
    ? `<text x="${padL}" y="${height - 3}" fill="var(--subtext)" font-size="8.5">${timeFmt(ts0[0])}</text>
       <text x="${width - padR}" y="${height - 3}" text-anchor="end" fill="var(--subtext)" font-size="8.5">${timeFmt(ts0[ts0.length - 1])}</text>`
    : "";

  const paths = series.map((s) => {
    const pts = ptsFor(s.values);
    if (!pts.length) return "";
    const d = pts.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const base = (padT + plotH).toFixed(1);
    const area = mode === "area"
      ? `<path d="${d} L ${pts[pts.length - 1].x.toFixed(1)},${base} L ${pts[0].x.toFixed(1)},${base} Z" fill="${s.color}" opacity="0.2"/>` : "";
    return `${area}<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  }).join("");

  const container = document.createElement("div");
  container.style.cssText = `position:relative;width:${width}px`;
  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="display:block;overflow:visible">
      ${yLabels}${xLabels}${paths}
      <line class="tsc-line" x1="0" x2="0" y1="${padT}" y2="${padT + plotH}" stroke="var(--accent)" stroke-width="1" opacity="0.85" style="display:none"/>
      ${series.map((s, si) => `<circle class="tsc-dot" data-s="${si}" r="3" fill="${s.color}" stroke="var(--panel, #131c2b)" stroke-width="1.5" style="display:none"/>`).join("")}
    </svg>`;

  const svg = container.querySelector("svg");
  const hoverLine = container.querySelector(".tsc-line");
  const dots = [...container.querySelectorAll(".tsc-dot")];
  const first = series.find((s) => s.values && s.values.length);

  svg.addEventListener("mousemove", (e) => {
    if (!first) return;
    const rect = svg.getBoundingClientRect();
    const mouseX = ((e.clientX - rect.left) / (rect.width || 1)) * width;
    const pts = ptsFor(first.values);
    let nearest = pts[0];
    for (const p of pts) if (Math.abs(p.x - mouseX) < Math.abs(nearest.x - mouseX)) nearest = p;
    if (!nearest) return;
    hoverLine.style.display = "";
    hoverLine.setAttribute("x1", nearest.x); hoverLine.setAttribute("x2", nearest.x);
    // Place the point marker of every series on its curve.
    series.forEach((s, si) => {
      const p = ptsFor(s.values)[nearest.i];
      const dot = dots[si];
      if (p && dot) { dot.style.display = ""; dot.setAttribute("cx", p.x); dot.setAttribute("cy", p.y); }
      else if (dot) dot.style.display = "none";
    });
    // Tooltip: time of the data point + value(s) of all series.
    const ts = first.timestamps && first.timestamps[nearest.i];
    const timeStr = ts ? `<span style="color:var(--subtext)">${timeFmt(ts)}</span><br>` : "";
    const lines = series.map((s) => {
      const v = (s.values || [])[nearest.i];
      return v === undefined ? "" : `<span style="color:${s.color}">●</span> ${esc(s.label)}: <b>${esc(fmt(v))}</b>`;
    }).filter(Boolean).join("<br>");
    showFleetTip(timeStr + lines, e.clientX, e.clientY);
  });
  svg.addEventListener("mouseleave", () => {
    hoverLine.style.display = "none";
    dots.forEach((d) => (d.style.display = "none"));
    hideFleetTip();
  });
  return container;
}
