// net3d.js (module "topology") - the network map in 3D
// -----------------------------------------------------
// Draws the graph of netmodel.js on a canvas: every device is a body, every connection a cable
// that starts at a port of the device. VMs, LXCs and containers stand at their host.
//   * one map:     arranged like the 2D map, its boxes become floor areas
//   * everything:  steps - Internet at the back, then firewall/router, switches, servers, PCs
// Point at a device: its connections and the way to the Internet light up. Drag = turn,
// right button/Shift = move, wheel/pinch = zoom, double click = open the client.

import { esc } from "/js/app/utils.js";
import { openWindow } from "/js/app/windowmanager.js";
import { openModuleApp } from "/js/app/modules.js";
import { findClient } from "/js/app/state.js";
import { iconBody, TYPE_LABELS } from "./icons.js";
import { translateText } from "/js/app/autotrans.js";
import { loadNetwork } from "./netmodel.js";

const tr = (s) => translateText(s) ?? s;
const PERSP = 2600;
// type: [width, height, depth, colour, step]
const SHAPE = {
  www: [96, 34, 60, "#0ea5e9", 0], isp: [80, 30, 54, "#38bdf8", 0],
  firewall: [92, 28, 56, "#ef4444", 1], router: [88, 24, 54, "#f97316", 1],
  switch: [116, 20, 52, "#22c55e", 2], ap: [48, 14, 48, "#84cc16", 2], controller: [72, 24, 50, "#10b981", 2], subnet: [96, 10, 72, "#64748b", 2], management: [60, 40, 46, "#14b8a6", 2],
  hypervisor: [66, 96, 66, "#6366f1", 3], server: [56, 84, 60, "#3b82f6", 3], nas: [62, 58, 58, "#a855f7", 3], storage: [62, 66, 58, "#9333ea", 3], ups: [58, 60, 58, "#78716c", 3],
  ct: [34, 32, 34, "#14b8a6", 3], vm: [42, 42, 42, "#06b6d4", 3], lxc: [36, 36, 36, "#eab308", 3], docker: [30, 26, 30, "#0284c7", 3],
  pc: [40, 54, 44, "#94a3b8", 4], laptop: [50, 12, 38, "#94a3b8", 4], printer: [52, 30, 44, "#a8a29e", 4], phone: [22, 42, 10, "#cbd5e1", 4],
  tv: [66, 42, 12, "#a3a3a3", 4], camera: [30, 26, 40, "#f472b6", 4], iot: [30, 22, 30, "#fb7185", 4], device: [38, 32, 38, "#9ca3af", 4],
};
const shape = (t) => SHAPE[t] || SHAPE.device;
const label = (t) => tr(t === "ups" ? "UPS" : TYPE_LABELS[t] || TYPE_LABELS.device);
const ORDER = Object.keys(SHAPE);
const LINK_COLOR = { scan: "#5b8db8", line: "#35c26a", cable: "#38bdf8", guess: "#64748b" };

const shades = new Map();
function shade(hex, f) {                                 // f < 1 darker, > 1 lighter
  const k = hex + f;
  if (!shades.has(k)) {
    const n = parseInt(hex.slice(1), 16), c = [n >> 16, (n >> 8) & 255, n & 255].map((v) => Math.round(f <= 1 ? v * f : v + (255 - v) * (f - 1)));
    shades.set(k, `rgb(${c})`);
  }
  return shades.get(k);
}
const icons = new Map();
function icon(type, done) {
  if (!icons.has(type)) {
    const im = new Image();
    im.src = "data:image/svg+xml;utf8," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="96" height="96" color="#fff">${iconBody(type === "ups" ? "storage" : type)}</svg>`);
    im.addEventListener("load", () => done()); icons.set(type, im);
  }
  return icons.get(type);
}

// Put blocks {w, d} into rows; sets x/z (left back corner) and returns the total size.
function pack(blocks, width, gap) {
  let x = 0, z = 0, rowD = 0, W = 0;
  const rows = [[]];
  for (const b of blocks) {
    if (x && x + b.w > width) { z += rowD + gap; x = 0; rowD = 0; rows.push([]); }
    b.x = x; b.z = z; rows[rows.length - 1].push(b); x += b.w + gap; rowD = Math.max(rowD, b.d); W = Math.max(W, x - gap);
  }
  for (const r of rows) { const l = r[r.length - 1]; if (l) { const o = (W - l.x - l.w) / 2; r.forEach((b) => { b.x += o; }); } }
  return { w: W, d: z + rowD };
}

export function createNet3d(holder, side, onPick = () => {}, open2d = null) {
  const cv = document.createElement("canvas");
  cv.tabIndex = 0; cv.style.cssText = "position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:grab;outline:none";
  holder.appendChild(cv);
  const g = cv.getContext("2d");
  let model = null, source = "", bodies = [], plates = [], near = new Map(), hidden = new Set(), query = "";
  let cam = { rx: -34, ry: -28, z: 0.7, x: 0, y: 0 }, mid = { x: 0, y: 0, z: 0 }, M = null, sel = "", hover = "", route = null, alive = true, frame = 0, seq = 0, shown = false;

  const bodyOf = (id) => near.get(id);
  const visible = (n) => { for (let x = n, i = 0; x && i < 20; x = model.nodes.get(x.parent), i++) if (hidden.has(x.type)) return false; return true; };
  const kids = (id) => [...model.nodes.values()].filter((n) => n.parent === id);

  // ---------------------------------------------------------------- arrangement
  function arrange() {
    bodies = []; plates = []; near = new Map();
    const children = new Map(), list = [...model.nodes.values()].filter(visible);
    for (const n of list) if (n.parent) { if (!children.has(n.parent)) children.set(n.parent, []); children.get(n.parent).push(n); }
    const order = (a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type) || a.label.localeCompare(b.label, undefined, { numeric: true });
    const body = (n, x, y, z, scale = 1) => { const s = shape(n.type), b = { n, x, y, z, w: s[0] * scale, h: s[1] * scale, d: s[2] * scale, color: s[3] }; bodies.push(b); near.set(n.id, b); return b; };

    // A block = device with everything that runs on it: host at the back, guests in front of it.
    const block = (n) => {
      const s = shape(n.type), c = (children.get(n.id) || []).sort(order).map(block), own = { w: Math.max(s[0] + 22, n.parent ? 78 : 104), d: s[2] + 34 };
      if (!c.length) return { n, own, w: own.w, d: own.d, inner: null };
      const area = c.reduce((a, b) => a + (b.w + 12) * (b.d + 12), 0), p = pack(c, Math.max(own.w, Math.sqrt(area) * 1.35), 12);
      return { n, own, inner: c, size: p, w: Math.max(p.w, own.w) + 32, d: own.d + p.d + 38 };
    };
    const put = (b, x, y, z) => {
      body(b.n, x + b.w / 2, y, z + b.own.d / 2 + (b.inner ? 8 : 0));
      if (!b.inner) return;
      plates.push({ x, y, z, w: b.w, d: b.d, h: 5, color: shape(b.n.type)[3] });
      const ox = x + (b.w - b.size.w) / 2, oz = z + b.own.d + 16;
      for (const c of b.inner) put(c, ox + c.x, y - 5, oz + c.z);
    };

    if (source) {                                          // like the 2D map
      for (const a of model.boxes || []) plates.push({ x: a.x, y: 0, z: a.y, w: a.w, d: a.h, h: 4, color: a.color, title: a.label });
      const spot = (n) => n.pos;
      for (const n of list) if (spot(n)) {
        body(n, n.pos.x, -4, n.pos.y);
      }
      // guests that are not on the map themselves: stacked on their host
      const stack = (host) => {
        const h = bodyOf(host.id), c = (children.get(host.id) || []).filter((n) => !n.pos).sort(order);
        const per = 9;
        c.forEach((n, i) => { const k = Math.floor(i / per), q = i % per; body(n, h.x + (q % 3 - 1) * 30, h.y - h.h - 10 - k * 32, h.z + (Math.floor(q / 3) - 1) * 30, 0.62); });
        c.forEach(stack);
      };
      [...bodies].forEach((b) => stack(b.n));
    } else {
      const steps = [[], [], [], [], []];
      for (const n of list) if (!n.parent) steps[children.has(n.id) ? 3 : shape(n.type)[4]].push(n);
      let z = 0, y = 0;
      for (const [i, st] of steps.entries()) {
        if (!st.length) continue;
        const bl = st.map(block).sort((a, b) => (b.inner ? b.w * b.d : 0) - (a.inner ? a.w * a.d : 0) || order(a.n, b.n));
        const area = bl.reduce((a, b) => a + (b.w + 26) * (b.d + 26), 0), p = pack(bl, Math.max(700, Math.sqrt(area) * 1.9), 26);
        const w = p.w + 60, d = p.d + 50;
        plates.push({ x: -w / 2, y, z, w, d, h: 12, color: "#334155", title: tr(["Internet", "Firewall and router", "Network", "Servers", "Devices"][i]), base: true });
        for (const b of bl) put(b, -p.w / 2 + b.x, y - 0.5, z + 25 + b.z);
        z += d + 46; y += 74;
      }
    }
    const pts = [...plates.flatMap((p) => [[p.x, p.y, p.z], [p.x + p.w, p.y, p.z + p.d]]), ...bodies.map((b) => [b.x, b.y - b.h, b.z])];
    const lo = [0, 1, 2].map((k) => Math.min(...pts.map((p) => p[k]))), hi = [0, 1, 2].map((k) => Math.max(...pts.map((p) => p[k])));
    mid = pts.length ? { x: (lo[0] + hi[0]) / 2, y: (lo[1] + hi[1]) / 2, z: (lo[2] + hi[2]) / 2, r: Math.max(300, Math.hypot(hi[0] - lo[0], hi[2] - lo[2])) } : { x: 0, y: 0, z: 0, r: 300 };
    jacks();
  }

  // Every connection gets its own port on the device (front side, as many per row as fit).
  function jacks() {
    for (const b of bodies) b.jacks = [];
    model.shown = model.links.filter((l) => bodyOf(l.a) && bodyOf(l.b));
    for (const l of model.links) l.ja = l.jb = null;
    for (const l of model.shown) { bodyOf(l.a).jacks.push({ l, port: l.la, to: l.b }); bodyOf(l.b).jacks.push({ l, port: l.lb, to: l.a }); }
    for (const b of bodies) {
      b.jacks.sort((p, q) => String(p.port || "~").localeCompare(String(q.port || "~"), undefined, { numeric: true }));
      const per = Math.max(1, Math.floor((b.w - 6) / 8)), rows = Math.ceil(b.jacks.length / per), step = Math.min(8, (b.h - 4) / Math.max(1, rows));
      b.jacks.forEach((j, i) => {
        const r = Math.floor(i / per), n = Math.min(per, b.jacks.length - r * per);
        j.x = b.x + (i % per - (n - 1) / 2) * 8; j.y = b.y - 4 - r * step; j.z = b.z + b.d / 2; j.s = Math.min(5.5, step * 0.8);
        j.l[j.l.a === b.n.id ? "ja" : "jb"] = j;
      });
    }
  }

  // ---------------------------------------------------------------- camera
  let vw = 0, vh = 0, dpr = 1;
  function camera() {
    const a = (cam.ry * Math.PI) / 180, e = (cam.rx * Math.PI) / 180;
    M = { ca: Math.cos(a), sa: Math.sin(a), ce: Math.cos(e), se: Math.sin(e) };
  }
  function P(x, y, z) {
    x -= mid.x; y -= mid.y; z -= mid.z;
    const X = x * M.ca + z * M.sa, Z = -x * M.sa + z * M.ca, Y = y * M.ce - Z * M.se, Q = (y * M.se + Z * M.ce) * cam.z;
    const f = (PERSP / Math.max(300, PERSP - Q)) * cam.z;
    return [vw / 2 + cam.x + X * f, vh / 2 + cam.y + Y * f, Q, f];
  }
  function fit(reset = true) {
    if (reset) cam = { rx: -34, ry: -28, z: 1, x: 0, y: 0 };
    camera(); measure();
    cam.z = 1; cam.x = cam.y = 0;
    for (let i = 0; i < 4; i++) {
      const p = [...bodies.flatMap((b) => [P(b.x - b.w, b.y - b.h, b.z), P(b.x + b.w, b.y + 16, b.z)]), ...plates.flatMap((q) => [P(q.x, q.y, q.z), P(q.x + q.w, q.y, q.z), P(q.x, q.y, q.z + q.d), P(q.x + q.w, q.y, q.z + q.d)])];
      if (!p.length) break;
      const x0 = Math.min(...p.map((q) => q[0])), x1 = Math.max(...p.map((q) => q[0])), y0 = Math.min(...p.map((q) => q[1])), y1 = Math.max(...p.map((q) => q[1]));
      const f = Math.min((vw - 50) / Math.max(1, x1 - x0), (vh - 70) / Math.max(1, y1 - y0));
      cam.x = (cam.x + vw / 2 - (x0 + x1) / 2) * f; cam.y = (cam.y + vh / 2 - (y0 + y1) / 2) * f; cam.z = Math.max(0.05, Math.min(2.2, cam.z * f));
    }
    draw();
  }
  function measure() {
    vw = holder.clientWidth || 800; vh = holder.clientHeight || 500; dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.width !== Math.round(vw * dpr) || cv.height !== Math.round(vh * dpr)) { cv.width = Math.round(vw * dpr); cv.height = Math.round(vh * dpr); }
  }

  // ---------------------------------------------------------------- draw
  const draw = () => { if (!frame && alive) frame = requestAnimationFrame(() => { frame = 0; if (alive && shown && model) paint(); }); };
  function poly(p, fill, stroke) {
    g.beginPath(); g.moveTo(p[0][0], p[0][1]); for (let i = 1; i < p.length; i++) g.lineTo(p[i][0], p[i][1]); g.closePath();
    if (fill) { g.fillStyle = fill; g.fill(); }
    if (stroke) { g.strokeStyle = stroke; g.stroke(); }
  }
  function box(x0, y0, z0, x1, y1, z1, color, line) {      // y0 = top; only the sides that face us
    const c = (x, y, z) => P(x, y, z), out = [];
    const faces = [[M.sa < 0 ? [[x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0]] : [[x0, y0, z1], [x0, y0, z0], [x0, y1, z0], [x0, y1, z1]], 0.62],
      [M.ca > 0 ? [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]] : [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]], 0.85],
      [M.se < 0 ? [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]] : [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], 1.18]];
    for (const [f, l] of faces) { const p = f.map((q) => c(...q)); poly(p, shade(color, l), line); out.push(p); }
    return out;
  }
  function cable(l, on, dim) {
    const a = l.ja, b = l.jb;
    if (!a || !b) return;
    const len = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z), out = 26 + len * 0.16, up = 10 + len * 0.1;
    const p = P(a.x, a.y, a.z + 1), q = P(b.x, b.y, b.z + 1), c1 = P(a.x, a.y - up, a.z + out), c2 = P(b.x, b.y - up, b.z + out);
    g.beginPath(); g.moveTo(p[0], p[1]); g.bezierCurveTo(c1[0], c1[1], c2[0], c2[1], q[0], q[1]);
    g.setLineDash(l.kind === "guess" ? [5, 5] : []);
    g.globalAlpha = on ? 1 : dim ? 0.07 : l.kind === "guess" ? 0.35 : 0.72;
    const w = Math.max(1, (l.kind === "line" || l.kind === "cable" ? 3.2 : 2.2) * cam.z);
    if (on) { g.strokeStyle = "#fff"; g.lineWidth = w + 3; g.stroke(); }
    g.strokeStyle = l.color || LINK_COLOR[l.kind]; g.lineWidth = on ? w + 1 : w; g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
    l.path = [p, c1, c2, q];
    if (on || (cam.z > 0.75 && !dim)) {
      const at = (t) => [0, 1].map((k) => (1 - t) ** 3 * p[k] + 3 * (1 - t) ** 2 * t * c1[k] + 3 * (1 - t) * t * t * c2[k] + t ** 3 * q[k]);
      if (l.label) tags.push([at(0.5), l.label, on]);
      if (l.la) tags.push([at(0.12), l.la, on]);
      if (l.lb) tags.push([at(0.88), l.lb, on]);
    }
  }
  let tags = [];

  function paint() {
    measure(); camera(); tags = [];
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, vw, vh); g.lineJoin = "round"; g.lineCap = "round";
    const focus = route, match = query ? new Set(model.hits) : null;
    const lit = (id) => (focus ? focus.nodes.has(id) : !match || match.has(id));
    // floor: big plates first, small ones on top
    for (const p of plates.slice().sort((a, b) => (b.base ? 1 : 0) - (a.base ? 1 : 0) || b.w * b.d - a.w * a.d)) {
      g.globalAlpha = p.base ? 0.9 : 0.55; g.lineWidth = 1;
      box(p.x, p.y, p.z, p.x + p.w, p.y + p.h, p.z + p.d, p.base ? "#1b2638" : /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : "#475569", "rgba(148,163,184,.35)");
      g.globalAlpha = 1;
      if (p.title && M.ca > 0) {
        const a = P(p.x + 14, p.y, p.z + p.d - 6);
        const px = Math.max(10, Math.min(20, 15 * a[3]));
        g.font = `700 ${px}px system-ui,sans-serif`; g.textAlign = "left"; g.textBaseline = "bottom"; g.fillStyle = "rgba(203,213,225,.75)"; g.fillText(p.title, a[0], a[1]);
      }
    }
    const byDepth = bodies.map((b) => { b.c = P(b.x, b.y - b.h / 2, b.z); return b; }).sort((a, b) => a.c[2] - b.c[2]);
    const cables = model.shown, dimAll = !!(focus || match);
    if (M.ca <= 0) cables.forEach((l) => { if (!focus?.links.has(l)) cable(l, false, dimAll); });    // seen from behind
    for (const b of byDepth) {
      const n = b.n, on = lit(n.id), off = n.online === false;
      g.globalAlpha = on ? 1 : 0.2; g.lineWidth = n.id === sel ? 2.5 : 0.8;
      const col = off ? "#4b5563" : b.color;
      b.faces = box(b.x - b.w / 2, b.y - b.h, b.z - b.d / 2, b.x + b.w / 2, b.y, b.z + b.d / 2, col, n.id === sel ? "#fff" : n.id === hover ? "#e2e8f0" : "rgba(2,6,23,.55)");
      const f = b.c[3];
      if (M.ca > 0) for (const j of b.jacks) {              // ports
        const p = P(j.x, j.y, j.z + 0.5), s = j.s * f;
        if (s < 1.2) break;
        g.fillStyle = "#05070b"; g.fillRect(p[0] - s / 2 - 0.6, p[1] - s / 2 - 0.6, s + 1.2, s + 1.2); g.fillStyle = j.l.color || LINK_COLOR[j.l.kind]; g.fillRect(p[0] - s / 2, p[1] - s / 2, s, s);
      }
      // status light on top + icon
      const t = P(b.x, b.y - b.h, b.z), is = Math.min(30, Math.max(b.w, 30) * 0.62) * f;
      if (is > 6) { const im = icon(n.type, draw); if (im.complete && im.naturalWidth) g.drawImage(im, t[0] - is / 2, t[1] - is * 0.56, is, is); }
      if (n.online !== null) {
        const l = P(b.x + b.w / 2 - 4, b.y - b.h, b.z + b.d / 2 - 4); g.beginPath(); g.arc(l[0], l[1], Math.max(1.8, 3 * f), 0, 7); g.fillStyle = off ? "#ef4444" : "#22c55e"; g.fill();
      }
      g.globalAlpha = 1;
    }
    if (M.ca > 0) cables.forEach((l) => { if (!focus?.links.has(l)) cable(l, false, dimAll); });
    if (focus) for (const l of focus.links) cable(l, true, false);
    names(byDepth, lit, dimAll);
  }

  // Labels: the important ones first, none on top of another one.
  function names(list, lit, dimAll) {
    const taken = [], free = (r) => !taken.some((t) => r[0] < t[2] && r[2] > t[0] && r[1] < t[3] && r[3] > t[1]);
    g.textAlign = "center"; g.textBaseline = "middle";
    const rank = (b) => (b.n.id === hover || b.n.id === sel ? -2 : dimAll && lit(b.n.id) ? -1 : ["vm", "lxc", "ct", "docker"].includes(b.n.type) ? 5 + (b.n.type === "docker") : shape(b.n.type)[4]);
    for (const b of list.slice().sort((a, c) => rank(a) - rank(c) || c.c[2] - a.c[2])) {
      const r = rank(b);
      if (dimAll && !lit(b.n.id)) continue;
      const f = b.c[3], p = M.ca > 0 ? P(b.x, b.y, b.z + b.d / 2) : P(b.x, b.y, b.z - b.d / 2), px = r < 0 ? 12.5 : Math.max(9, Math.min(13, 12 * f));
      if (r >= 5 && f < 0.42) continue;
      g.font = `${r < 0 ? 700 : 600} ${px}px system-ui,sans-serif`;
      const max = r < 0 ? 40 : Math.max(9, Math.round((Math.max(b.w, 86) * f) / (px * 0.52)));
      const text = b.n.label.length > max ? b.n.label.slice(0, max - 1) + "…" : b.n.label, w = g.measureText(text).width + 8;
      const y = p[1] + px * 0.95, box4 = [p[0] - w / 2, y - px * 0.7, p[0] + w / 2, y + px * 0.7];
      if (!free(box4)) continue;
      taken.push(box4);
      g.fillStyle = r === -2 ? "rgba(2,132,199,.95)" : "rgba(8,13,24,.78)"; g.beginPath(); g.roundRect(box4[0], box4[1], w, px * 1.4, 4); g.fill();
      g.fillStyle = b.n.online === false ? "#9ca3af" : "#f1f5f9"; g.fillText(text, p[0], y + 0.5);
    }
    for (const [p, text, on] of tags.sort((a, b) => b[2] - a[2])) {      // cable names and ports
      g.font = `600 ${on ? 11 : 9.5}px system-ui,sans-serif`;
      const w = g.measureText(text).width + 8, r = [p[0] - w / 2, p[1] - 8, p[0] + w / 2, p[1] + 8];
      if (!free(r)) continue;
      taken.push(r); g.fillStyle = "rgba(250,204,21,.92)"; g.beginPath(); g.roundRect(r[0], r[1], w, 16, 4); g.fill(); g.fillStyle = "#111827"; g.fillText(text, p[0], p[1] + 0.5);
    }
  }

  // ---------------------------------------------------------------- what is under the mouse?
  function at(x, y) {
    const list = bodies.slice().sort((a, b) => b.c[2] - a.c[2]);
    for (const b of list) for (const f of b.faces || []) {
      let hit = false;
      for (let i = 0, j = f.length - 1; i < f.length; j = i++) if (f[i][1] > y !== f[j][1] > y && x < ((f[j][0] - f[i][0]) * (y - f[i][1])) / (f[j][1] - f[i][1]) + f[i][0]) hit = !hit;
      if (hit) return b.n.id;
    }
    return "";
  }
  // Own connections, plus the shortest way to the Internet
  function setRoute() {
    const id = hover || sel;
    route = null;
    if (!id || !bodyOf(id)) return;
    const nodes = new Set([id]), links = new Set();
    let start = id;
    for (let n = model.nodes.get(id), i = 0; n && i < 20; n = model.nodes.get(n.parent), i++) { nodes.add(n.id); start = n.id; }
    kids(id).forEach((k) => nodes.add(k.id));
    for (const l of model.shown) if (l.a === id || l.b === id) { links.add(l); nodes.add(l.a); nodes.add(l.b); }
    const next = new Map();
    for (const l of model.shown) for (const [a, b] of [[l.a, l.b], [l.b, l.a]]) { if (!next.has(a)) next.set(a, []); next.get(a).push([b, l]); }
    const from = new Map([[start, null]]), queue = [start];
    while (queue.length && !from.has("www")) { const x = queue.shift(); for (const [b, l] of next.get(x) || []) if (!from.has(b)) { from.set(b, [x, l]); queue.push(b); } }
    for (let x = from.has("www") ? "www" : null; x && from.get(x); x = from.get(x)[0]) { nodes.add(x); links.add(from.get(x)[1]); }
    route = { nodes, links };
  }

  const fingers = new Map();
  let grab = null;
  cv.addEventListener("contextmenu", (e) => e.preventDefault());
  cv.addEventListener("pointerdown", (e) => {
    fingers.set(e.pointerId, [e.clientX, e.clientY]); cv.setPointerCapture(e.pointerId); cv.focus({ preventScroll: true });
    grab = { x: e.clientX, y: e.clientY, cam: { ...cam }, pan: e.button !== 0 || e.shiftKey, moved: false };
    if (fingers.size === 2) { const [a, b] = [...fingers.values()]; grab.two = [Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; }
  });
  cv.addEventListener("pointermove", (e) => {
    if (!model) return;
    if (!grab) {
      const r = cv.getBoundingClientRect(), h = at(e.clientX - r.left, e.clientY - r.top);
      if (h !== hover) { hover = h; cv.style.cursor = h ? "pointer" : "grab"; setRoute(); draw(); }
      return;
    }
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, [e.clientX, e.clientY]);
    const dx = e.clientX - grab.x, dy = e.clientY - grab.y;
    if (!grab.moved && Math.hypot(dx, dy) < 5) return;
    grab.moved = true; touched = true;
    if (grab.two && fingers.size === 2) {
      const [a, b] = [...fingers.values()]; cam.z = zoom(grab.cam.z * Math.hypot(a[0] - b[0], a[1] - b[1]) / grab.two[0]);
      cam.x = grab.cam.x + (a[0] + b[0]) / 2 - grab.two[1]; cam.y = grab.cam.y + (a[1] + b[1]) / 2 - grab.two[2];
    } else if (grab.pan) { cam.x = grab.cam.x + dx; cam.y = grab.cam.y + dy; }
    else { cam.ry = grab.cam.ry + dx * 0.35; cam.rx = Math.max(-89, Math.min(5, grab.cam.rx - dy * 0.3)); }
    draw();
  });
  const up = (e) => {
    fingers.delete(e.pointerId);
    if (fingers.size) return;
    const q = grab; grab = null;
    if (!q || q.moved || e.type === "pointercancel" || !model) return;
    const r = cv.getBoundingClientRect(); select(at(e.clientX - r.left, e.clientY - r.top));
  };
  cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);
  cv.addEventListener("pointerleave", () => { if (hover && !grab) { hover = ""; setRoute(); draw(); } });
  cv.addEventListener("dblclick", () => { const n = model?.nodes.get(sel); if (n?.agent) openClient(n.agent); });
  cv.addEventListener("keydown", (e) => { if (e.key === "Escape" && sel) { e.stopPropagation(); select(""); } });
  const zoom = (z) => Math.max(0.05, Math.min(5, z));
  cv.addEventListener("wheel", (e) => {
    e.preventDefault(); touched = true;
    const r = cv.getBoundingClientRect(), mx = e.clientX - r.left - vw / 2, my = e.clientY - r.top - vh / 2, z = zoom(cam.z * Math.exp(-e.deltaY * 0.0014)), f = z / cam.z;
    cam.x = mx - (mx - cam.x) * f; cam.y = my - (my - cam.y) * f; cam.z = z; draw();
  }, { passive: false });

  // ---------------------------------------------------------------- panel on the right
  function select(id, look = false) {
    if (query) { query = ""; model.hits = []; onPick(); }
    sel = id; hover = ""; setRoute();
    if (look && bodyOf(id)) { const b = bodyOf(id); camera(); cam.z = Math.max(cam.z, 0.9); const p = P(b.x, b.y - b.h / 2, b.z); cam.x += vw / 2 - p[0]; cam.y += vh / 2 - p[1]; }
    draw(); panel();
  }
  function openClient(cid) {
    const c = findClient(cid) || {};
    openWindow({ singleton: true, key: `panelpart-${cid}-client-x`, appId: "panelpart", title: c.hostname || cid, props: { clientId: cid, part: "client" }, clientColor: c.color, w: 900, h: 620 });
  }
  const dot = (n) => `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:${n.online === false ? "#ef4444" : n.online ? "#22c55e" : "#6b7280"}"></span>`;
  const row = (n, more = "") => `<div class="rk-hop" data-go="${esc(n.id)}" data-no-i18n>${dot(n)}<b>${esc(n.label)}</b> <span style="font-size:11px;color:var(--subtext)">${esc(label(n.type))}${more}</span></div>`;

  function panel() {
    if (!shown) return;
    side.hidden = false;
    if (!model) { side.innerHTML = `<div style="color:var(--subtext)">Loading …</div>`; return; }
    const n = model.nodes.get(sel);
    if (query) searchPanel(); else if (n) nodePanel(n); else overview();
    side.querySelectorAll("[data-go]").forEach((d) => { d.onclick = () => select(d.dataset.go, true); });
  }
  function nodePanel(n) {
    const b = bodyOf(n.id), i = n.info, facts = [["IP", n.ip], ["MAC", i.mac], [tr("System"), n.os], [tr("Vendor"), i.vendor], ["VMID", i.vmid], ["CPU", i.cpu && `${i.cpu} vCPU`], ["RAM", i.mem && `${(i.mem / 1073741824).toFixed(1)} GB`],
      [tr("Rack"), i.rack], [tr("Open ports"), Array.isArray(i.ports) && i.ports.length ? i.ports.join(", ") : ""], [tr("Note"), i.note]].filter((x) => x[1]);
    const host = model.nodes.get(n.parent), c = kids(n.id);
    side.innerHTML = `<h4 data-no-i18n>${dot(n)}${esc(n.label)}</h4><div style="color:var(--subtext)" data-no-i18n>${esc(label(n.type))}${n.online === null ? "" : ` · ${esc(tr(n.online ? "online" : "offline"))}`}</div>
      ${n.agent ? `<div class="rk-row"><button class="btn btn-sm" data-open>🖥️ Open client</button></div>` : ""}
      ${facts.length ? `<table data-no-i18n style="width:100%;font-size:12px;border-collapse:collapse">${facts.map(([k, v]) => `<tr><td style="color:var(--subtext);padding:2px 8px 2px 0;vertical-align:top">${esc(k)}</td><td style="overflow-wrap:anywhere;user-select:text">${esc(String(v))}</td></tr>`).join("")}</table>` : ""}
      ${host ? `<b>Runs on</b>${row(host)}` : ""}
      ${b?.jacks.length ? `<b>Connections</b>${b.jacks.map((j) => { const o = model.nodes.get(j.to), other = j.l.a === n.id ? j.l.lb : j.l.la;
        return `<div class="rk-hop" data-go="${esc(o.id)}" data-no-i18n style="border-left:4px solid ${esc(j.l.color || LINK_COLOR[j.l.kind])}">${j.port ? `<b>${esc(j.port)}</b> → ` : ""}${esc(o.label)}${other ? ` · ${esc(other)}` : ""}${j.l.label ? `<div style="font-size:11px;color:var(--subtext)">${esc(j.l.label)}</div>` : ""}${j.l.kind === "guess" ? `<div style="font-size:11px;color:var(--subtext)">${esc(tr("same network (derived from the IP)"))}</div>` : ""}</div>`; }).join("")}` : ""}
      ${c.length ? `<b>Runs here</b>${c.map((x) => row(x)).join("")}` : ""}`;
    const o = side.querySelector("[data-open]"); if (o) o.onclick = () => openClient(n.agent);
  }
  function overview() {
    const count = new Map();
    for (const n of model.nodes.values()) { const c = count.get(n.type) || [0, 0]; c[0]++; if (n.online === false) c[1]++; count.set(n.type, c); }
    const types = [...count.keys()].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    side.innerHTML = `<h4>Devices</h4><div style="color:var(--subtext)">${model.nodes.size} devices · ${model.links.length} connections</div>
      <div style="color:var(--subtext)">Click a type to hide or show it.</div>
      <div style="display:flex;flex-direction:column;gap:4px" data-no-i18n>${types.map((t) => `<button class="btn btn-sm" data-type="${t}" style="justify-content:flex-start;text-align:left;${hidden.has(t) ? "opacity:.4;text-decoration:line-through" : ""}">
        <svg viewBox="0 0 48 48" width="18" height="18" style="flex:none;color:${shape(t)[3]};margin-right:7px">${iconBody(t === "ups" ? "storage" : t)}</svg><span style="flex:1">${esc(label(t))}</span><b>${count.get(t)[0]}</b>${count.get(t)[1] ? `<span style="color:#f59e0b;margin-left:6px;font-size:11px">${count.get(t)[1]} ${esc(tr("offline"))}</span>` : ""}</button>`).join("")}</div>
      ${model.scanned ? "" : `<div style="color:var(--subtext)">No network scan yet - switches, printers and other devices without an agent appear after a discovery.</div>`}
      <div class="rk-row"><button class="btn btn-sm" data-map>🗺️ Open 2D map</button></div>
      ${model.errors.length ? `<div style="color:var(--subtext);font-size:11.5px" data-no-i18n>⚠️ ${model.errors.map(esc).join("<br>")}</div>` : ""}`;
    side.querySelector("[data-map]").onclick = () => (open2d ? open2d() : openModuleApp("topology"));
    side.querySelectorAll("[data-type]").forEach((b) => { b.onclick = () => { const t = b.dataset.type; if (!hidden.delete(t)) hidden.add(t); arrange(); setRoute(); touched = true; fit(false); panel(); }; });
  }
  function searchPanel() {
    const list = model.hits.map((id) => model.nodes.get(id));
    side.innerHTML = `<h4>Search results</h4>${list.length ? list.slice(0, 100).map((n) => row(n, n.ip ? ` · ${esc(n.ip)}` : "")).join("") : `<div style="color:var(--subtext)">Nothing found</div>`}`;
  }

  // ---------------------------------------------------------------- outside
  let tilt = 0, loading = false, unfoldNext = false;
  let touched = false;                                   // the user has turned/moved the view: leave it alone
  function apply(m, src) {
    if (src !== source) { sel = ""; hover = ""; hidden = new Set(); touched = false; }
    source = src; model = m; model.hits = [];
    if (!model.nodes.has(sel)) sel = "";
    if (!model.nodes.has(hover)) hover = "";
    arrange(); setRoute();
    if (query) api.search(query);
    if (!touched && !sel) fit(true); else draw();
    if (!side.contains(document.activeElement)) panel();
    return m;
  }
  const ro = new ResizeObserver(draw);
  ro.observe(holder);
  const api = {
    async load(src = source) {
      const my = ++seq;
      if (!model || src !== source) {
        loading = true;
        const first = await loadNetwork(src, true);
        if (!alive || my !== seq) return null;
        apply(first, src);
        loading = false;
        if (unfoldNext) { unfoldNext = false; api.unfold(); }
      }
      const m = await loadNetwork(src);
      if (!alive || my !== seq) return null;
      return apply(m, src);
    },
    show(on) { shown = on; cv.style.display = on ? "" : "none"; if (on) { panel(); draw(); } },
    // From the flat map to the figure: start exactly from above, then tilt.
    unfold() {
      if (loading) { unfoldNext = true; return; }          // the figure is not there yet
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
      const t0 = performance.now(), my = ++tilt;
      touched = true; cam.rx = -89; cam.ry = 0;
      const step = () => {
        if (!alive || my !== tilt || grab) return;
        const k = Math.min(1, (performance.now() - t0) / 900), e = k < 0.5 ? 2 * k * k : 1 - (2 - 2 * k) ** 2 / 2;
        cam.rx = -89 + 55 * e; cam.ry = -28 * e;
        if (model && shown) fit(false);
        if (k < 1) requestAnimationFrame(step); else touched = false;
      };
      step();
    },
    view(v) { if (!model) return; touched = true; cam.ry = v === "f" ? 0 : v === "r" ? 180 : cam.ry; if (v === "top") cam.rx = -89; else if (cam.rx < -80) cam.rx = -34; fit(false); },
    search(q) {
      query = q;
      if (!model) return;
      const w = q.toLowerCase().split(/\s+/).filter(Boolean);
      model.hits = !w.length ? [] : [...model.nodes.values()].filter((n) => {
        const l = model.links.filter((x) => x.a === n.id || x.b === n.id).map((x) => `${x.label || ""} ${x.a === n.id ? x.la || "" : x.lb || ""}`).join(" ");
        const s = `${n.label} ${n.ip} ${n.os} ${n.type} ${label(n.type)} ${n.info.mac || ""} ${n.info.vmid || ""} ${n.info.vendor || ""} ${l}`.toLowerCase();
        return w.every((x) => s.includes(x));
      }).map((n) => n.id);
      if (w.length) sel = "";
      setRoute(); panel(); draw();
    },
    status() {                                            // agent went online / offline
      if (!model) return;
      for (const n of model.nodes.values()) { const c = n.agent && findClient(n.agent); if (c && !n.src.has("proxmox")) n.online = !!c.online; }
      draw();
    },
    get sources() { return model?.sources || []; },
    get debug() { return { model, bodies, cam, at }; },
    destroy() { alive = false; ro.disconnect(); if (frame) cancelAnimationFrame(frame); },
  };
  return api;
}
