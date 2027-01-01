// racks.js (module "topology") - 3D view of the topology window and app "Racks 3D"
// --------------------------------------------------------------------------------
// The app "Racks 3D" shows only the network closets. The 3D view of the topology has both, chosen in the first box of the toolbar:
//   * the whole network or one map of the topology in 3D (net3d.js) - fills itself
//   * network closets, entered by hand (this file):
// Racks with switches, patch panels, routers and servers. Point at a port and see where the
// cable goes - through patch panels to the other end. Drawn with CSS 3D, no library needed.
//
//  * drag = turn, right button or Shift + drag = move, wheel / pinch = zoom
//  * front and rear view (patch panels have ports on both sides that belong together)
//  * edit mode: devices, racks, labels, cables, photos; everybody sees changes at once
//  * devices can be linked with an agent -> live status and one click to the client
// Backend: backend/racks.py (data model is described there).

import { getToken } from "/js/app/api.js";
import { esc, uiConfirm, uiPrompt, uiModal } from "/js/app/utils.js";
import { openWindow, registerCleanup } from "/js/app/windowmanager.js";
import { findClient } from "/js/app/state.js";
import { dashboardSocket } from "/js/app/socket.js";
import { createNet3d } from "./net3d.js";
import { translateText } from "/js/app/autotrans.js";

const U = 46, W = 620, D = 250, GAP = 150, PERSP = 2600;      // px: unit height, rack width, depth, distance
const NAME_W = 128;                                            // name area left of the ports
const COLORS = ["#38bdf8", "#22c55e", "#f59e0b", "#ef4444", "#a855f7", "#eab308", "#ec4899", "#94a3b8", "#f8fafc"];
// kind: label, icon, defaults (height, ports, sfp), colour of the front
const KINDS = {
  switch: ["Switch", "🔀", 1, 24, 4, "#1e293b"], patch: ["Patch panel", "🎛️", 1, 24, 0, "#27272a"],
  router: ["Router / firewall", "🛡️", 1, 8, 2, "#312e4a"], server: ["Server", "🖥️", 2, 4, 0, "#1f2937"],
  nas: ["NAS / storage", "💾", 2, 2, 0, "#17324a"], ups: ["UPS", "🔋", 2, 1, 0, "#1c1917"],
  pdu: ["Power strip", "🔌", 1, 8, 0, "#292524"], shelf: ["Shelf", "🗄️", 1, 0, 0, "#3f3f46"],
  blank: ["Blank panel", "▬", 1, 0, 0, "#18181b"], other: ["Other", "📦", 1, 0, 0, "#334155"],
};
const tr = (s) => translateText(s) ?? s;                        // texts that the automatic translation does not see
const rid = () => Math.random().toString(36).slice(2, 12).padEnd(10, "0");
const flip = (e) => ({ ...e, s: e.s === "r" ? "f" : "r" });
const key = (e) => `${e.i}|${e.p}|${e.s}`;

async function rq(path, { method = "GET", body, form, blob } = {}) {
  const headers = { Authorization: "Bearer " + (getToken() || "") };
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch("/api/topology/racks" + path, { method, headers, body: form || (body ? JSON.stringify(body) : undefined) });
  if (res.ok) return blob ? res.blob() : res.json();
  const err = new Error((await res.json().catch(() => ({}))).detail || `Error ${res.status}`);
  err.status = res.status;
  throw err;
}

const CSS = `
.rk{display:flex;flex-direction:column;height:100%;min-height:0;position:relative}
.rk-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--border)}
.rk-bar select,.rk-bar input{max-width:210px}
.rk-main{flex:1;min-height:0;display:flex;position:relative}
.rk-stage{flex:1;min-width:0;position:relative;overflow:hidden;perspective:${PERSP}px;perspective-origin:50% 50%;touch-action:none;cursor:grab;user-select:none;
  background:radial-gradient(ellipse at 50% 35%,#26334a,#0b1220 75%);outline:none}
.rk-stage.turn{cursor:grabbing}.rk-stage.link{cursor:crosshair}
.rk-world{position:absolute;left:50%;top:50%;width:0;height:0;transform-style:preserve-3d}
.rk-world div{position:absolute;box-sizing:border-box}
.rk-3d{transform-style:preserve-3d}
.rk-face{backface-visibility:hidden}
.rk-front{border-radius:3px;border:1px solid rgba(255,255,255,.14);box-shadow:inset 0 1px 0 rgba(255,255,255,.1);color:#e5e7eb;cursor:pointer;overflow:hidden}
.rk-front:hover{border-color:rgba(255,255,255,.45)}
.rk-front.sel{border-color:var(--accent,#38bdf8);box-shadow:0 0 0 2px var(--accent,#38bdf8)}
.rk-name{left:8px;top:0;bottom:0;width:${NAME_W - 14}px;display:flex;align-items:center;gap:5px;font-size:12px;font-weight:600;line-height:1.15;pointer-events:none}
.rk-name span{overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
.rk-dot{position:static!important;width:7px;height:7px;border-radius:50%;background:#6b7280;flex:none}
.rk-dot.on{background:#22c55e;box-shadow:0 0 6px #22c55e}
.rk-port{background:#05070b;border:1px solid #64748b;border-radius:2px;font-size:7.5px;line-height:1;color:#94a3b8;display:flex;align-items:center;justify-content:center;cursor:pointer}
.rk-port.sfp{border-color:#a1a1aa;border-radius:1px;background:#111827}
.rk-port.used{background:var(--c);border-color:#fff8;color:#000;font-weight:700}
.rk-port.lab{border-bottom:2px solid #fbbf24}
.rk-port:hover,.rk-port.hot{outline:2px solid #fff;z-index:2}
.rk-port.hot{box-shadow:0 0 10px 3px var(--c,#fff)}
.rk-port.dim,.rk-front.dim{opacity:.45}
.rk-post{background:linear-gradient(90deg,#475569,#64748b,#475569);color:#e2e8f0;font-size:9px}
.rk-post i{position:absolute;left:0;right:0;text-align:center;font-style:normal;opacity:.8;backface-visibility:hidden}
.rk-title{color:#e2e8f0;font-weight:700;font-size:20px;text-align:center;cursor:pointer;white-space:nowrap}
.rk-svg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.rk-svg path{fill:none;stroke-linecap:round}
.rk-svg .hit{stroke:transparent;stroke-width:11;pointer-events:stroke;cursor:pointer}
.rk-tip{position:absolute;z-index:5;pointer-events:none;max-width:340px;background:var(--panel);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-size:12px;box-shadow:0 8px 28px rgba(0,0,0,.45)}
.rk-side{width:310px;flex:none;border-left:1px solid var(--border);overflow:auto;padding:12px;font-size:12.5px;display:flex;flex-direction:column;gap:10px;background:var(--panel)}
.rk-side h4{margin:0;font-size:14px;overflow-wrap:anywhere}
.rk-side label{display:flex;flex-direction:column;gap:3px;font-size:11.5px;color:var(--subtext)}
.rk-side input,.rk-side select,.rk-side textarea{width:100%}
.rk-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.rk-chain{display:flex;flex-direction:column;gap:0}
.rk-hop{border:1px solid var(--border);border-radius:7px;padding:6px 9px;cursor:pointer;overflow-wrap:anywhere}
.rk-hop:hover{border-color:var(--accent)}.rk-hop.cur{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 12%,transparent)}
.rk-wire{margin-left:16px;border-left:4px solid var(--c);padding:5px 9px;font-size:11px;color:var(--subtext);min-height:16px}
.rk-colors{display:flex;gap:5px;flex-wrap:wrap}
.rk-colors button{width:22px;height:22px;min-width:0;padding:0;border-radius:50%;border:2px solid var(--border);background:var(--c);cursor:pointer}
.rk-colors button.on{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent)}
.rk-photos{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.rk-photos div{aspect-ratio:1;border-radius:6px;background:var(--panel-2,#0002) center/cover;border:1px solid var(--border);cursor:pointer}
.rk-hint{position:absolute;left:50%;top:10px;transform:translateX(-50%);z-index:4;background:var(--panel);color:var(--text);border:1px solid var(--accent);border-radius:8px;padding:7px 12px;font-size:12.5px;display:flex;gap:10px;align-items:center}
.rk-start{position:absolute;inset:0;display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;text-align:center;padding:20px;z-index:3;color:#e2e8f0}
.rk [hidden]{display:none!important}
.rk-help{position:absolute;left:10px;bottom:8px;font-size:11px;color:#cbd5e1;opacity:.75;pointer-events:none}
@media (max-width:760px){.rk-side{position:absolute;left:0;right:0;bottom:0;width:auto;max-height:52%;border-left:0;border-top:1px solid var(--border);z-index:4}.rk-help{display:none}}
`;

// Position of all ports on the front of a device: port number -> {x, y, w, h, sfp}
function portLayout(it) {
  const out = new Map(), H = it.h * U, n = it.ports, m = it.sfp;
  if (!n && !m) return out;
  const maxRows = Math.max(1, it.h * 2);
  let rows = it.kind === "patch" ? Math.ceil(n / 24) : n > 12 ? 2 : 1;
  rows = Math.min(maxRows, Math.max(rows, Math.ceil(n / 24), 1));
  const cols = Math.ceil(n / rows), sr = Math.min(2, Math.max(1, m)), sc = Math.ceil(m / sr);
  const area = W - NAME_W - 14;
  const cw = Math.min(21, area / (cols + sc + (m ? 0.6 : 0))), ch = Math.min(20, (H - 8) / Math.max(rows, m ? sr : 1));
  const top = (r) => (H - r * ch) / 2;
  for (let p = 1; p <= n; p++) {
    // Switch: odd numbers above, even below. Patch panel: simply row by row.
    const pair = it.kind !== "patch" && rows === 2;
    const c = pair ? (p - 1) >> 1 : (p - 1) % cols, r = pair ? (p - 1) % 2 : Math.floor((p - 1) / cols);
    out.set(p, { x: NAME_W + c * cw + 1, y: top(rows) + r * ch + 1, w: cw - 2, h: ch - 2 });
  }
  for (let q = 0; q < m; q++) {
    out.set(n + q + 1, { x: NAME_W + (cols + (n ? 0.6 : 0) + Math.floor(q / sr)) * cw + 1, y: top(sr) + (q % sr) * ch + 1, w: cw - 2, h: ch - 2, sfp: true });
  }
  return out;
}

// Own app "Racks 3D": only the network closets (racks, patch panels, cables), without the network itself
export const renderRacksApp = (body, win) => renderRacks(body, win, null, true);

export function renderRacks(body, win, open2d = null, racksOnly = false) {
  const ORIGIN = rid();
  let closets = [], agents = [], cur = null;            // cur = closet on screen
  let edit = false, sel = null, hover = null;           // sel: {t:"item",i} | {t:"port",i,p,s} | {t:"rack",r}
  let link = null;                                      // port that waits for its other end
  let cam = { rx: -8, ry: -24, z: 0.6, x: 0, y: 0 }, center = { x: 0, y: 0 };
  let items = new Map(), plugs = new Map(), layouts = new Map(), chain = null;
  let dirty = 0, saving = null, timer = null, closed = false, reloadLater = false;
  const photoUrls = new Map();

  body.innerHTML = `<div class="rk"><style>${CSS}</style>
    <div class="rk-bar explorer-toolbar">
      <select data-closet title="What to show" data-no-i18n></select>
      <button class="btn btn-sm" data-newcloset title="New network closet">＋</button>
      <input type="search" data-q placeholder="Search: port 12, room, device …">
      <button class="btn btn-sm" data-view="f">Front</button><button class="btn btn-sm" data-view="r">Rear</button>
      <button class="btn btn-sm" data-view="top" hidden>From above</button>
      <button class="btn btn-sm" data-view="fit" title="Show everything">⤢</button>
      <button class="btn btn-sm" data-reload title="Reload" hidden>⟳</button>
      <button class="btn btn-sm" data-edit>✏️ Edit</button>
      <span class="rk-row" data-tools hidden>
        <button class="btn btn-sm" data-additem>＋ Device</button><button class="btn btn-sm" data-addrack>＋ Rack</button>
        <button class="btn btn-sm" data-closetdlg>Closet …</button></span>
      <span data-state style="margin-left:auto;font-size:11.5px;color:var(--subtext)"></span>
    </div>
    <div class="rk-main">
      <div class="rk-stage" data-net hidden><div class="rk-help">Drag = turn · right button = move · wheel = zoom · double click = open client</div></div>
      <div class="rk-stage" data-rackstage tabindex="0"><div class="rk-world"></div><svg class="rk-svg"></svg>
        <div class="rk-tip" hidden data-no-i18n></div><div class="rk-hint" hidden></div><div class="rk-start" hidden></div>
        <div class="rk-help">Drag = turn · right button = move · wheel = zoom</div></div>
      <div class="rk-side" hidden></div>
    </div></div>`;
  // Only inside our own frame: when the window is drawn again, an old instance must not touch it.
  const root = body.querySelector(".rk"), $ = (s) => root.querySelector(s);
  const stage = $("[data-rackstage]"), world = $(".rk-world"), svg = $(".rk-svg"), tip = $(".rk-tip"), side = $(".rk-side"), hint = $(".rk-hint");
  const note = (t, k = "error") => window.notify?.(t, k);

  // ---------------------------------------------------------------- the network itself (net3d.js)
  let net = null;                                        // "" = everything, "backend"/"map:…" = one map, null = a closet
  const net3d = createNet3d($("[data-net]"), side, () => { $("[data-q]").value = ""; }, open2d);
  const forgetful = { get: () => { try { return localStorage.getItem("rmm_net3d"); } catch { return null; } }, set: (v) => { if (racksOnly) return; try { localStorage.setItem("rmm_net3d", v); } catch { /* private window */ } } };
  function chooser() {
    const s = $("[data-closet]"), maps = net3d.sources;
    const opt = (v, t, on) => `<option value="${esc(v)}" ${on ? "selected" : ""}>${esc(t)}</option>`;
    const list = closets.map((x) => opt(x.id, `🗄️ ${x.name}`, net === null && x === cur)).join("");
    const html = racksOnly ? list || opt("+", `🗄️ ${tr("No network closet yet")}`, true) : opt("*", `🌐 ${tr("Whole network")}`, net === "")
      + (maps.length ? `<optgroup label="${esc(tr("Topology maps"))}">${maps.map((m) => opt(`m:${m.source}`, `🗺️ ${m.label || tr("Network map")}`, net === m.source)).join("")}</optgroup>` : "")
      + `<optgroup label="${esc(tr("Network closets"))}">${list}${closets.length ? "" : opt("+", `🗄️ ${tr("Racks (enter by hand)")}`, net === null)}</optgroup>`;
    if (s.dataset.html !== html) { s.innerHTML = html; s.dataset.html = html; }          // do not close an open list
    s.value = net === null ? cur?.id || "+" : net ? `m:${net}` : "*";
  }
  async function showNet(src) {
    setEdit(false); net = src; forgetful.set(`m:${src}`); mode(); chooser();
    $("[data-state]").textContent = "";
    try { await net3d.load(src); } catch (e) { $("[data-state]").textContent = e.message; }
    if (net !== null && src && !net3d.sources.some((m) => m.source === src)) { showNet(""); return; }   // map deleted
    chooser();
  }
  function mode() {
    const on = net !== null;
    $("[data-net]").hidden = !on; stage.hidden = on; net3d.show(on);
    for (const [q, h] of [["[data-newcloset]", false], ["[data-edit]", on], ["[data-view=top]", !on], ["[data-reload]", !on]]) $(q).hidden = h;
    $("[data-q]").placeholder = on ? "Search: name, IP, LXC, switch …" : "Search: port 12, room, device …";
    if (on) $("[data-q]").disabled = false;
  }
  let netTimer = null;
  const netSoon = (ms = 800) => { if (net === null) return; clearTimeout(netTimer); netTimer = setTimeout(() => { if (!closed && net !== null) net3d.load(net).then(chooser).catch(() => {}); }, ms); };
  const onMap = () => netSoon();
  const netPoll = setInterval(() => { if (!root.isConnected) end(); else if (!document.hidden && root.offsetParent) netSoon(0); }, 60000);   // Proxmox and Docker have no events

  // ---------------------------------------------------------------- data
  async function load(id) {
    let d;
    try { d = await rq(""); } catch (e) { $("[data-state]").textContent = e.message; return; }
    if (closed) return;
    closets = d.closets; agents = d.agents;
    let want = id || cur?.id;
    if (!want) { try { want = localStorage.getItem("rmm_racks_closet"); } catch { /* private window */ } }
    const before = cur?.id;
    use(closets.find((c) => c.id === want) || closets[0] || null, before !== want);
  }

  function use(c, fit) {
    cur = c;
    if (c) { try { localStorage.setItem("rmm_racks_closet", c.id); } catch { /* private window */ } }
    index();
    if (sel && ((sel.i && !items.has(sel.i)) || (sel.r && !cur.racks.some((r) => r.id === sel.r)))) sel = null;
    chooser();
    if (net !== null) return;
    start(); build(); if (fit) fitView(); panel();
  }

  function index() {
    items = new Map((cur?.items || []).map((i) => [i.id, i]));
    layouts = new Map([...items.values()].map((i) => [i.id, portLayout(i)]));
    plugs = new Map();
    for (const c of cur?.cables || []) for (const e of [c.a, c.b]) if (e.i) plugs.set(key(e), c);
  }

  function changed() {                                   // call after every change to "cur"
    index(); build(); dirty++;
    $("[data-state]").textContent = "Saving …";
    clearTimeout(timer); timer = setTimeout(save, 500);
  }

  async function save() {
    clearTimeout(timer);
    if (saving) { await saving; }
    if (!dirty || !cur) return;
    const c = cur, n = dirty;
    saving = (async () => {
      try {
        const r = await rq(`/${c.id}`, { method: "PUT", body: { ...c, origin: ORIGIN } });
        c.rev = r.rev; dirty -= n;                        // keep our objects: open forms refer to them
        if (dirty) timer = setTimeout(save, 200);
        $("[data-state]").textContent = dirty ? "Saving …" : "Saved";
      } catch (e) {
        $("[data-state]").textContent = "";
        note(e.message);
        dirty = 0;
        if (e.status === 409 || e.status === 404) load();
      }
    })();
    await saving; saving = null;
    if (!dirty && reloadLater) { reloadLater = false; load(); }
  }

  const onRemote = (m) => {
    if (!root.isConnected) { end(); return; }
    netSoon();
    if (m.by === ORIGIN) return;
    const c = closets.find((x) => x.id === m.id);
    if (c && c.rev === m.rev) return;
    if (dirty || saving) { reloadLater = true; return; }  // own changes first
    load();
  };
  const onStatus = () => { net3d.status(); world.querySelectorAll("[data-live]").forEach((d) => d.classList.toggle("on", online(d.dataset.live))); };
  const online = (id) => { const c = findClient(id); return c ? !!c.online : !!agents.find((a) => a.id === id)?.online; };

  // ---------------------------------------------------------------- where does it go?
  const itemName = (it) => it.name || tr(KINDS[it.kind][0]);
  const endName = (e) => (e.i ? `${itemName(items.get(e.i))} · Port ${e.p}` : e.text);
  const endLabel = (e) => (e.i ? items.get(e.i).labels[e.p]?.label || "" : "");
  const other = (c, e) => (c.a.i === e.i && c.a.p === e.p && c.a.s === e.s ? c.b : c.a);

  // From a port to the end of the line; a patch panel passes front <-> rear through.
  function walk(e) {
    const out = [], seen = new Set();
    let at = e;
    while (at && !seen.has(key(at))) {
      seen.add(key(at));
      const c = plugs.get(key(at));
      if (!c) break;
      const o = other(c, at);
      out.push({ cable: c, end: o });
      at = o.i && items.get(o.i)?.kind === "patch" ? flip(o) : null;
    }
    return out;
  }
  // Whole line as [{end, cable}] - cable = the one that leads to the NEXT entry
  function trace(e) {
    if (!e || !items.has(e.i)) return null;
    const back = items.get(e.i).kind === "patch" ? walk(flip(e)) : [];
    const list = [];
    for (let n = back.length - 1; n >= 0; n--) list.push({ end: back[n].end, cable: back[n].cable });
    const fwd = walk(e);
    list.push({ end: e, cable: fwd[0]?.cable || null, start: true });
    fwd.forEach((f, n) => list.push({ end: f.end, cable: fwd[n + 1]?.cable || null }));
    return list;
  }

  // ---------------------------------------------------------------- 3D scene
  const rackX = (id) => cur.racks.findIndex((r) => r.id === id) * (W + GAP);
  const itemTop = (it) => -(it.u - 1 + it.h) * U - 14;
  // World position of a port (y grows downwards, floor = 0, front = +D/2)
  function portPos(e) {
    const it = items.get(e.i), p = layouts.get(e.i)?.get(e.p);
    if (!it || !p) return null;
    const x = p.x + p.w / 2, rear = e.s === "r";
    return { x: rackX(it.rack) + (rear ? W - x - 1 : x + 1), y: itemTop(it) + p.y + p.h / 2 + 1,    // +1: border
              z: (rear ? -1 : 1) * D / 2 };
  }

  function plate(x, y, w, h, tf, style, cls = "", html = "") {
    return `<div class="${cls}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;transform:${tf};${style}">${html}</div>`;
  }

  function ports(it, s) {
    let h = "";
    for (const [n, p] of layouts.get(it.id)) {
      const c = plugs.get(`${it.id}|${n}|${s}`), l = it.labels[n];
      h += `<div class="rk-port${p.sfp ? " sfp" : ""}${c ? " used" : ""}${l ? " lab" : ""}" data-p="${n}" data-s="${s}" data-i="${it.id}"
        style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px;${c ? `--c:${c.color}` : ""}">${p.w > 9 ? n : ""}</div>`;
    }
    return h;
  }

  function build() {
    if (!cur) { world.innerHTML = ""; svg.innerHTML = ""; return; }
    let h = "";
    for (const r of cur.racks) {
      const H = r.units * U, x = rackX(r.id), half = D / 2;
      const marks = Array.from({ length: r.units }, (_, n) => `<i style="top:${(r.units - n - 1) * U + U / 2 - 6}px">${n + 1}</i>`).join("");
      const post = (px, z) => plate(px, -H - 14, 22, H, `translateZ(${z}px)${z < 0 ? " rotateY(180deg)" : ""}`, "", "rk-post rk-3d", marks);
      h += `<div class="rk-3d" style="left:${x}px;top:0;width:0;height:0">
        ${post(-24, half - 2)}${post(W + 2, half - 2)}${post(-24, -half + 2)}${post(W + 2, -half + 2)}
        ${plate(-24, -H - 14 - half, W + 48, D, `rotateX(90deg)`, "background:#334155")}
        ${plate(-24, -14 - half, W + 48, D, `rotateX(90deg)`, "background:#1e293b")}
        ${plate(-24 - half, -H - 14, D, H, `rotateY(90deg)`, "background:rgba(51,65,85,.35);border:1px solid rgba(148,163,184,.25)")}
        ${plate(W + 24 - half, -H - 14, D, H, `rotateY(90deg)`, "background:rgba(51,65,85,.35);border:1px solid rgba(148,163,184,.25)")}
        <div class="rk-title rk-face" data-rack="${r.id}" data-no-i18n style="left:-24px;top:${-H - 50}px;width:${W + 48}px;transform:translateZ(${half}px)">${esc(r.name)}</div>
      </div>`;
    }
    for (const it of items.values()) {
      const H = it.h * U - 2, col = it.color || KINDS[it.kind][5], dp = it.kind === "patch" || it.kind === "blank" ? (it.kind === "patch" ? D : 24) : D, back = D / 2 - dp;
      const head = `<div class="rk-name">${it.agent_id ? `<div class="rk-dot ${online(it.agent_id) ? "on" : ""}" data-live="${esc(it.agent_id)}"></div>` : ""}<span data-no-i18n>${KINDS[it.kind][1]} ${esc(itemName(it))}</span></div>`;
      const mid = (D / 2 + back) / 2;
      h += `<div class="rk-3d" data-box="${it.id}" style="left:${rackX(it.rack)}px;top:${itemTop(it)}px;width:0;height:0">
        ${plate(0, -dp / 2, W, dp, `translateZ(${mid}px) rotateX(90deg)`, `background:${col};filter:brightness(1.35)`)}
        ${plate(0, H - dp / 2, W, dp, `translateZ(${mid}px) rotateX(90deg)`, `background:${col};filter:brightness(.6)`)}
        ${plate(-dp / 2, 0, dp, H, `translateZ(${mid}px) rotateY(90deg)`, `background:${col};filter:brightness(.8)`)}
        ${plate(W - dp / 2, 0, dp, H, `translateZ(${mid}px) rotateY(90deg)`, `background:${col};filter:brightness(.8)`)}
        ${plate(0, 0, W, H, `translateZ(${D / 2}px)`, `background:linear-gradient(#ffffff14,#00000026),${col}`, "rk-front rk-face", head + ports(it, "f"))}
        ${plate(0, 0, W, H, `translateZ(${back}px) rotateY(180deg)`, `background:linear-gradient(#ffffff0a,#00000040),${col}`, "rk-front rk-face", head + (it.kind === "patch" ? ports(it, "r") : ""))}
      </div>`;
    }
    world.innerHTML = h;
    const maxH = Math.max(4, ...cur.racks.map((r) => r.units)) * U;
    center = { x: (cur.racks.length * (W + GAP) - GAP) / 2, y: -maxH / 2 - 20 };
    paint();
  }

  const size = () => ({ w: stage.clientWidth || 800, h: stage.clientHeight || 500 });
  function fitView(ry = cam.ry) {
    if (!cur) return;
    const s = size(), maxH = Math.max(4, ...cur.racks.map((r) => r.units)) * U + 110, w = Math.max(1, cur.racks.length) * (W + GAP);
    cam = { rx: -8, ry, x: 0, y: 0, z: Math.max(0.12, Math.min(1.3, 0.94 * Math.min(s.w / (w + 60), s.h / maxH) * (Math.abs(Math.sin((ry * Math.PI) / 180)) > 0.1 ? 0.9 : 1))) };
    place();
  }

  let matrix = null;
  function place() {                                     // apply the camera, then draw the cables
    const tf = `translate3d(${cam.x}px,${cam.y}px,0) scale3d(${cam.z},${cam.z},${cam.z}) rotateX(${cam.rx}deg) rotateY(${cam.ry}deg) translate3d(${-center.x}px,${-center.y}px,0)`;
    world.style.transform = tf; matrix = new DOMMatrix(tf);
    cables();
  }
  const project = (p) => {                               // the same sums the browser does for CSS 3D
    const q = matrix.transformPoint(new DOMPoint(p.x, p.y, p.z)), f = PERSP / Math.max(200, PERSP - q.z), s = size();
    return `${(s.w / 2 + q.x * f).toFixed(1)} ${(s.h / 2 + q.y * f).toFixed(1)}`;
  };
  const isRear = () => Math.cos((cam.ry * Math.PI) / 180) < 0;

  function cables() {
    if (!cur || !matrix) return;
    const rear = isRear(), hot = new Set((chain || []).map((x) => x.cable?.id).filter(Boolean));
    let h = "", top = "";
    for (const c of cur.cables) {
      const a = portPos(c.a), b = c.b.i ? portPos(c.b) : null;
      if (!a || (c.b.i && !b)) continue;
      const on = hot.has(c.id);
      if ((a.z < 0) !== rear && (!b || (b.z < 0) !== rear)) continue;       // behind the racks
      const sg = a.z < 0 ? -1 : 1;
      let d;
      if (b) {
        const len = Math.hypot(a.x - b.x, a.y - b.y), out = 45 + len * 0.16, sag = 25 + Math.abs(a.x - b.x) * 0.14, sb = b.z < 0 ? -1 : 1;
        d = `M${project(a)}C${project({ x: a.x, y: a.y + sag, z: a.z + sg * out })} ${project({ x: b.x, y: b.y + sag, z: b.z + sb * out })} ${project(b)}`;
      } else {                                            // leaves the closet: short end that hangs out
        d = `M${project(a)}C${project({ x: a.x, y: a.y, z: a.z + sg * 45 })} ${project({ x: a.x, y: a.y + 10, z: a.z + sg * 75 })} ${project({ x: a.x, y: a.y + 60, z: a.z + sg * 85 })}`;
      }
      const wd = Math.max(1.6, 5 * cam.z), op = on ? 1 : hot.size ? 0.13 : 0.8;
      const s = `<path d="${d}" stroke="#000" stroke-opacity="${op * 0.5}" stroke-width="${wd + 2}"/><path d="${d}" stroke="${c.color}" stroke-opacity="${op}" stroke-width="${on ? wd + 1.5 : wd}"/><path class="hit" data-c="${c.id}" d="${d}"/>`;
      if (on) top += s; else h += s;
    }
    svg.innerHTML = h + top;
  }

  function paint() {                                     // highlight the line of the hovered / selected port
    const e = hover || (sel?.t === "port" ? sel : null);
    chain = e ? trace(e) : null;
    if (chain && chain.length < 2) chain = null;
    const hot = new Set();
    for (const x of chain || []) if (x.end.i) { hot.add(key(x.end)); if (items.get(x.end.i).kind === "patch") hot.add(key(flip(x.end))); }
    if (e) hot.add(key(e));
    world.querySelectorAll(".rk-port").forEach((p) => {
      const k = `${p.dataset.i}|${p.dataset.p}|${p.dataset.s}`;
      p.classList.toggle("hot", hot.has(k)); p.classList.toggle("dim", !!chain && !hot.has(k));
    });
    world.querySelectorAll("[data-box]").forEach((b) => b.querySelectorAll(".rk-front").forEach((f) => f.classList.toggle("sel", sel?.t === "item" && sel.i === b.dataset.box)));
    place();
  }

  // ---------------------------------------------------------------- mouse / touch
  const fingers = new Map();
  let grab = null;
  const portOf = (t) => { const p = t?.closest?.(".rk-port"); return p ? { i: p.dataset.i, p: +p.dataset.p, s: p.dataset.s } : null; };

  stage.addEventListener("contextmenu", (e) => e.preventDefault());
  stage.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".rk-hint,.rk-start")) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const box = e.target.closest("[data-box]");
    grab = { x: e.clientX, y: e.clientY, target: e.target, cam: { ...cam }, moved: false, pan: e.button !== 0 || e.shiftKey,
             item: edit && !link && e.button === 0 && box && !portOf(e.target) ? items.get(box.dataset.box) : null, two: null };
    if (fingers.size === 2) { const [a, b] = [...fingers.values()]; grab.two = { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; grab.item = null; }
    stage.setPointerCapture(e.pointerId); stage.focus({ preventScroll: true });
  });
  stage.addEventListener("pointermove", (e) => {
    if (!grab) { hoverAt(e); return; }
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const dx = e.clientX - grab.x, dy = e.clientY - grab.y;
    if (!grab.moved && Math.hypot(dx, dy) < 5) return;
    grab.moved = true; tip.hidden = true; stage.classList.add("turn");
    if (grab.two && fingers.size === 2) {
      const [a, b] = [...fingers.values()];
      cam.z = clampZoom(grab.cam.z * Math.hypot(a.x - b.x, a.y - b.y) / grab.two.d);
      cam.x = grab.cam.x + (a.x + b.x) / 2 - grab.two.x; cam.y = grab.cam.y + (a.y + b.y) / 2 - grab.two.y;
    } else if (grab.item) {                               // edit mode: move the device up / down
      grab.du = -Math.round(dy / (U * cam.z));
      const b = world.querySelector(`[data-box="${grab.item.id}"]`), ok = fits(grab.item, grab.item.rack, grab.item.u + grab.du);
      b.style.top = `${itemTop(grab.item) - grab.du * U}px`; b.style.opacity = ok ? "" : ".45";
      return;
    } else if (grab.pan) { cam.x = grab.cam.x + dx; cam.y = grab.cam.y + dy; }
    else { cam.ry = grab.cam.ry + dx * 0.4; cam.rx = Math.max(-75, Math.min(30, grab.cam.rx - dy * 0.3)); }
    place();
  });
  const release = (e) => {
    fingers.delete(e.pointerId);
    const g = grab;
    if (fingers.size) { return; }
    grab = null; stage.classList.remove("turn");
    if (!g || e.type === "pointercancel") { build(); return; }
    if (g.item && g.moved) {
      if (g.du && fits(g.item, g.item.rack, g.item.u + g.du)) { g.item.u += g.du; changed(); panel(); } else build();
    } else if (!g.moved) click(g.target);
  };
  stage.addEventListener("pointerup", release);
  stage.addEventListener("pointercancel", release);
  stage.addEventListener("pointerleave", () => { if (!grab && hover) { hover = null; tip.hidden = true; paint(); } });
  const clampZoom = (z) => Math.max(0.1, Math.min(3, z));
  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = stage.getBoundingClientRect(), mx = e.clientX - r.left - r.width / 2, my = e.clientY - r.top - r.height / 2;
    const z = clampZoom(cam.z * Math.exp(-e.deltaY * 0.0014)), f = z / cam.z;
    cam.x = mx - (mx - cam.x) * f; cam.y = my - (my - cam.y) * f; cam.z = z; place();
  }, { passive: false });
  stage.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { if (link) setLink(null); else if (sel) { sel = null; paint(); panel(); } else return; e.stopPropagation(); }
    else if (e.key === "Delete" && edit && sel?.t === "item") removeItem(items.get(sel.i));
  });

  function hoverAt(e) {
    let p = portOf(e.target);
    const c = !p && e.target.dataset?.c ? cur.cables.find((x) => x.id === e.target.dataset.c) : null;
    if (c) p = c.a;
    if ((p && key(p)) !== (hover && key(hover))) { hover = p; paint(); }
    if (!p) { tip.hidden = true; return; }
    const l = trace(p), lab = items.get(p.i).labels[p.p] || {};
    tip.innerHTML = l.length > 1
      ? l.map((x) => `<div style="${x.start && !c ? "font-weight:700" : ""}">${esc(endName(x.end))}${endLabel(x.end) ? ` <span style="color:var(--subtext)">(${esc(endLabel(x.end))})</span>` : ""}</div>${x.cable ? `<div style="border-left:3px solid ${x.cable.color};margin-left:5px;padding-left:7px;min-height:9px;font-size:10.5px;color:var(--subtext)">${esc([x.cable.label, x.cable.type].filter(Boolean).join(" · "))}</div>` : ""}`).join("")
      : `<b>${esc(endName(p))}</b>${lab.label ? `<div>${esc(lab.label)}</div>` : ""}<div style="color:var(--subtext)">${esc(tr("not connected"))}</div>`;
    if (lab.vlan) tip.insertAdjacentHTML("beforeend", `<div style="color:var(--subtext)">VLAN ${esc(lab.vlan)}</div>`);
    tip.hidden = false;
    const r = stage.getBoundingClientRect(), s = size();
    tip.style.left = `${Math.max(4, Math.min(s.w - tip.offsetWidth - 8, e.clientX - r.left + 16))}px`;
    tip.style.top = `${Math.max(4, Math.min(s.h - tip.offsetHeight - 8, e.clientY - r.top + 16))}px`;
  }

  function click(t) {
    const p = portOf(t), rack = t.closest?.("[data-rack]"), box = t.closest?.("[data-box]"), c = t.dataset?.c;
    if (link) { if (p) connect(link, p); return; }
    if (p) sel = { t: "port", ...p };
    else if (c) sel = { t: "port", ...cur.cables.find((x) => x.id === c).a };
    else if (box) sel = { t: "item", i: box.dataset.box };
    else if (rack && edit) { rackDialog(cur.racks.find((r) => r.id === rack.dataset.rack)); return; }
    else sel = null;
    $("[data-q]").value = "";
    paint(); panel();
  }

  // ---------------------------------------------------------------- changes
  const fits = (it, rack, u, h = it.h) => {
    const r = cur.racks.find((x) => x.id === rack);
    return !!r && u >= 1 && u + h - 1 <= r.units && !cur.items.some((o) => o.id !== it.id && o.rack === rack && u < o.u + o.h && o.u < u + h);
  };
  const freeUnit = (it, rack, h) => { const r = cur.racks.find((x) => x.id === rack); for (let u = r.units - h + 1; u >= 1; u--) if (fits(it, rack, u, h)) return u; return 0; };

  function setLink(e) {
    link = e;
    stage.classList.toggle("link", !!e); hint.hidden = !e;
    if (e) {
      hint.innerHTML = `<span>Click the port at the other end</span><button class="btn btn-sm">Cancel</button>`;
      hint.querySelector("button").onclick = () => setLink(null);
    }
  }
  function unplug(e) { const c = plugs.get(key(e)); if (c) { cur.cables = cur.cables.filter((x) => x !== c); plugs.delete(key(e)); } }
  async function connect(a, b) {
    if (key(a) === key(b)) return;
    if (plugs.has(key(b)) && !(await uiConfirm("This port is already used", { description: "Replace the cable that is plugged in there?", okText: "Replace" }))) return;
    if (closed || !items.has(a.i) || !items.has(b.i)) return;
    unplug(a); unplug(b);
    const last = cur.cables[cur.cables.length - 1];
    cur.cables.push({ id: rid(), a: { i: a.i, p: a.p, s: a.s }, b: { i: b.i, p: b.p, s: b.s }, color: last?.color || COLORS[0], label: "", type: last?.type || "" });
    setLink(null); changed(); panel();
  }

  async function removeItem(it) {
    if (!(await uiConfirm(`Remove “${itemName(it)}”?`, { description: "Its cables and labels are removed too.", okText: "Remove", danger: true }))) return;
    cur.items = cur.items.filter((x) => x.id !== it.id);
    cur.cables = cur.cables.filter((c) => c.a.i !== it.id && c.b.i !== it.id);
    sel = null; changed(); panel();
  }

  // ---------------------------------------------------------------- dialogs
  function itemDialog(it) {
    if (!cur.racks.length) { rackDialog(null); return; }
    const isNew = !it;
    it = it || { id: rid(), rack: cur.racks[0].id, kind: "switch", name: "", h: 1, ports: 24, sfp: 4, u: 0, agent_id: "", note: "", color: "", labels: {} };
    const f = (label, html) => `<label>${label}</label>${html}`;
    const m = uiModal(isNew ? "New device" : "Edit device", `<div class="form-grid" style="display:grid;grid-template-columns:130px 1fr;gap:9px;align-items:center">
      ${f("Type", `<select data-f="kind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}" ${k === it.kind ? "selected" : ""}>${v[0]}</option>`).join("")}</select>`)}
      ${f("Name", `<input data-f="name" maxlength="80" value="${esc(it.name)}">`)}
      ${f("Rack", `<select data-f="rack" data-no-i18n>${cur.racks.map((r) => `<option value="${r.id}" ${r.id === it.rack ? "selected" : ""}>${esc(r.name)}</option>`).join("")}</select>`)}
      ${f("Lowest unit", `<input data-f="u" type="number" min="1" max="52" value="${it.u || ""}" placeholder="next free one">`)}
      ${f("Height (units)", `<input data-f="h" type="number" min="1" max="20" value="${it.h}">`)}
      ${f("Ports", `<input data-f="ports" type="number" min="0" max="96" value="${it.ports}">`)}
      ${f("SFP ports", `<input data-f="sfp" type="number" min="0" max="32" value="${it.sfp}">`)}
      ${f("Agent", `<select data-f="agent_id"><option value="">none</option>${agents.map((a) => `<option data-no-i18n value="${esc(a.id)}" ${a.id === it.agent_id ? "selected" : ""}>${esc(a.name)}${a.ip ? ` (${esc(a.ip)})` : ""}</option>`).join("")}${it.agent_id && !agents.some((a) => a.id === it.agent_id) ? `<option value="${esc(it.agent_id)}" selected data-no-i18n>${esc(it.agent_id)}</option>` : ""}</select>`)}
      ${f("Colour", `<input data-f="color" type="color" value="${it.color || KINDS[it.kind][5]}">`)}
      ${f("Note", `<textarea data-f="note" rows="3" maxlength="2000">${esc(it.note)}</textarea>`)}</div>
      <div class="form-actions" style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px"><button class="btn" data-cancel>Cancel</button><button class="btn-primary" data-ok>Save</button></div>`, { width: 460 });
    const g = (k) => m.el.querySelector(`[data-f="${k}"]`);
    let colorSet = !!it.color;
    g("color").addEventListener("input", () => { colorSet = true; });
    g("kind").addEventListener("change", () => {
      const k = KINDS[g("kind").value];
      if (isNew) { g("h").value = k[2]; g("ports").value = k[3]; g("sfp").value = k[4]; }
      if (!colorSet) g("color").value = k[5];
    });
    g("agent_id").addEventListener("change", () => { const a = agents.find((x) => x.id === g("agent_id").value); if (a && !g("name").value) g("name").value = a.name; });
    m.el.querySelector("[data-ok]").addEventListener("click", async () => {
      const num = (k, lo, hi) => Math.max(lo, Math.min(hi, parseInt(g(k).value, 10) || lo));
      const n = { kind: g("kind").value, name: g("name").value.trim(), rack: g("rack").value, h: num("h", 1, 20), ports: num("ports", 0, 96), sfp: num("sfp", 0, 32),
                  agent_id: g("agent_id").value, note: g("note").value, color: colorSet ? g("color").value : "" };
      n.u = parseInt(g("u").value, 10) || freeUnit(it, n.rack, n.h);
      if (!n.u) { note("No free space in this rack"); return; }
      if (!fits(it, n.rack, n.u, n.h)) { note("This place in the rack is taken or too small"); return; }
      const gone = cur.cables.filter((c) => [c.a, c.b].some((e) => e.i === it.id && (e.p > n.ports + n.sfp || (e.s === "r" && n.kind !== "patch"))));
      if (gone.length && !(await uiConfirm("Remove cables?", { description: `${gone.length} cable(s) are plugged into ports that no longer exist then.`, okText: "Remove", danger: true }))) return;
      cur.cables = cur.cables.filter((c) => !gone.includes(c));
      if (isNew) cur.items.push(it);
      Object.assign(it, n); m.close();
      sel = { t: "item", i: it.id }; changed(); panel();
    });
  }

  function rackDialog(r) {
    const m = uiModal(r ? "Edit rack" : "New rack", `<div style="display:grid;grid-template-columns:130px 1fr;gap:9px;align-items:center">
      <label>Name</label><input data-n maxlength="80" value="${esc(r ? r.name : `Rack ${cur.racks.length + 1}`)}"><label>Height (units)</label><input data-u type="number" min="2" max="52" value="${r ? r.units : 12}"></div>
      <div style="display:flex;gap:8px;margin-top:14px">${r ? `<button class="btn btn-danger" data-rm>Remove</button>` : ""}<span style="flex:1"></span><button class="btn" data-cancel>Cancel</button><button class="btn-primary" data-ok>Save</button></div>`, { width: 400 });
    m.el.querySelector("[data-ok]").onclick = () => {
      const units = Math.max(2, Math.min(52, parseInt(m.el.querySelector("[data-u]").value, 10) || 12)), name = m.el.querySelector("[data-n]").value.trim() || "Rack";
      if (r && cur.items.some((i) => i.rack === r.id && i.u + i.h - 1 > units)) { note("There are still devices above this height"); return; }
      if (r) Object.assign(r, { name, units }); else cur.racks.push({ id: rid(), name, units });
      m.close(); changed(); fitView();
    };
    const rm = m.el.querySelector("[data-rm]");
    if (rm) rm.onclick = async () => {
      const inside = new Set(cur.items.filter((i) => i.rack === r.id).map((i) => i.id));
      if (inside.size && !(await uiConfirm(`Remove “${r.name}”?`, { description: "All devices and cables in it are removed too.", okText: "Remove", danger: true }))) return;
      cur.racks = cur.racks.filter((x) => x !== r); cur.items = cur.items.filter((i) => !inside.has(i.id));
      cur.cables = cur.cables.filter((c) => !inside.has(c.a.i) && !inside.has(c.b.i));
      sel = null; m.close(); changed(); fitView(); panel();
    };
  }

  function closetDialog() {
    const m = uiModal("Network closet", `<div style="display:grid;grid-template-columns:130px 1fr;gap:9px;align-items:center">
      <label>Name</label><input data-n maxlength="80" value="${esc(cur.name)}"><label>Location</label><input data-l maxlength="160" value="${esc(cur.location)}">
      <label>Note</label><textarea data-t rows="4" maxlength="2000">${esc(cur.note)}</textarea></div>
      <div style="display:flex;gap:8px;margin-top:14px"><button class="btn btn-danger" data-rm>Delete closet</button><span style="flex:1"></span><button class="btn" data-cancel>Cancel</button><button class="btn-primary" data-ok>Save</button></div>`, { width: 440 });
    const v = (s) => m.el.querySelector(s).value.trim();
    m.el.querySelector("[data-ok]").onclick = async () => { Object.assign(cur, { name: v("[data-n]") || cur.name, location: v("[data-l]"), note: v("[data-t]") }); m.close(); changed(); use(cur, false); };
    m.el.querySelector("[data-rm]").onclick = async () => {
      if (!(await uiConfirm(`Delete “${cur.name}”?`, { description: "Racks, cables and photos of this closet are deleted permanently.", okText: "Delete", danger: true }))) return;
      const id = cur.id;
      m.close(); clearTimeout(timer); if (saving) await saving; dirty = 0;
      try { await rq(`/${id}`, { method: "DELETE" }); } catch (e) { note(e.message); }
      cur = null; sel = null; load();
    };
  }

  async function newCloset(example) {
    const name = example ? tr("Example") : await uiPrompt("New network closet", { placeholder: "e.g. Basement" });
    if (!name || !name.trim()) return;
    await save();
    try {
      const c = await rq("", { method: "POST", body: { name: name.trim() } });
      net = null; forgetful.set("closet"); mode();
      setEdit(!example); sel = null;
      await load(c.id);
      if (example && cur?.id === c.id) { Object.assign(cur, exampleData(cur.racks[0].id)); changed(); fitView(-24); panel(); }
    } catch (e) { note(e.message); }
  }

  function exampleData(rack) {
    const it = (id, kind, u, name, more = {}) => ({ id, rack, kind, name, u, h: KINDS[kind][2], ports: KINDS[kind][3], sfp: KINDS[kind][4], agent_id: "", note: "", color: "", labels: {}, ...more });
    const items = [it("patch1", "patch", 12, "Patch A"), it("sw1", "switch", 11, "Switch 1"), it("patch2", "patch", 10, "Patch B"), it("sw2", "switch", 9, "Switch 2"),
      it("fw", "router", 7, "Firewall"), it("srv", "server", 4, "Server"), it("ups", "ups", 1, "UPS")];
    const cables = [], add = (a, b, color, label = "") => cables.push({ id: rid(), a, b, color, label, type: "Cat 6" });
    const P = (i, p, s = "f") => ({ i, p, s });
    for (let n = 1; n <= 20; n++) {
      add(P("patch1", n), P("sw1", n), n > 14 ? COLORS[2] : COLORS[0]); add(P("patch1", n, "r"), { text: `${tr("Room")} 1.${String(Math.ceil(n / 2)).padStart(2, "0")} · ${n % 2 ? "A" : "B"}` }, COLORS[7]);
      if (n <= 12) { add(P("patch2", n), P("sw2", n + 4), COLORS[1]); add(P("patch2", n, "r"), { text: `${tr("Room")} 2.${String(n).padStart(2, "0")}` }, COLORS[7]); }
    }
    add(P("sw1", 25), P("sw2", 25), COLORS[4], "Uplink"); add(P("sw1", 24), P("fw", 1), COLORS[3], "LAN"); add(P("srv", 1), P("sw1", 23), COLORS[5]); add(P("srv", 2), P("sw2", 23), COLORS[5]); add(P("fw", 8), { text: "Internet" }, COLORS[3], "WAN");
    return { items, cables };
  }

  // ---------------------------------------------------------------- panel on the right
  function photosHtml(item) {
    const list = (cur.photos || []).filter((p) => (p.item || "") === (item || ""));
    return `<div class="rk-row"><b>Photos</b>${edit ? `<button class="btn btn-sm" data-photo>＋ Photo</button>` : ""}</div>
      ${list.length ? `<div class="rk-photos">${list.map((p) => `<div data-ph="${p.id}" title="${esc(p.name)}" data-no-i18n></div>`).join("")}</div>` : `<div style="color:var(--subtext)">No photos yet</div>`}`;
  }
  async function photoUrl(pid) {
    if (!photoUrls.has(pid)) photoUrls.set(pid, rq(`/${cur.id}/photos/${pid}`, { blob: true }).then((b) => URL.createObjectURL(b)));
    return photoUrls.get(pid);
  }
  function wirePhotos(item) {
    side.querySelectorAll("[data-ph]").forEach((d) => {
      photoUrl(d.dataset.ph).then((u) => { d.style.backgroundImage = `url("${u}")`; }).catch(() => { photoUrls.delete(d.dataset.ph); });
      d.onclick = async () => {
        const u = await photoUrl(d.dataset.ph).catch(() => null);
        if (!u) return;
        const m = uiModal(esc(d.title), `<img src="${u}" alt="" style="display:block;max-width:100%;max-height:72vh;margin:0 auto;border-radius:6px">${edit ? `<div style="margin-top:12px"><button class="btn btn-danger btn-sm" data-rm>Delete photo</button></div>` : ""}`, { width: "min(1100px,94vw)" });
        const rm = m.el.querySelector("[data-rm]");
        if (rm) rm.onclick = async () => { m.close(); await photoCall(`/${cur.id}/photos/${d.dataset.ph}`, { method: "DELETE" }); };
      };
    });
    const add = side.querySelector("[data-photo]");
    if (add) add.onclick = () => {
      const inp = document.createElement("input");
      inp.type = "file"; inp.accept = "image/jpeg,image/png,image/webp"; inp.multiple = true;
      inp.onchange = async () => {
        for (const file of inp.files) { const form = new FormData(); form.append("item", item || ""); form.append("file", file); if (!(await photoCall(`/${cur.id}/photos`, { method: "POST", form }))) break; }
      };
      inp.click();
    };
  }
  async function photoCall(path, opt) {
    await save();
    try { const r = await rq(path, opt); if (r.id === cur?.id) { cur.rev = r.rev; cur.photos = r.photos; panel(); } return true; }
    catch (e) { note(e.message); return false; }
  }

  function chainHtml(list) {
    return `<div class="rk-chain" data-no-i18n>${list.map((x, n) => {
      const it = x.end.i ? items.get(x.end.i) : null;
      return `<div class="rk-hop ${x.start ? "cur" : ""}" data-hop="${n}">${it ? KINDS[it.kind][1] : "📍"} ${esc(endName(x.end))}${endLabel(x.end) ? `<div style="font-size:11px;color:var(--subtext)">${esc(endLabel(x.end))}</div>` : ""}</div>
        ${x.cable ? `<div class="rk-wire" style="--c:${x.cable.color}">${esc([x.cable.label, x.cable.type].filter(Boolean).join(" · "))}</div>` : ""}`;
    }).join("")}</div>`;
  }
  const agentButton = (it) => (it.agent_id ? `<button class="btn btn-sm" data-agent="${esc(it.agent_id)}">🖥️ Open client</button>` : "");
  function select(e) { sel = { t: "port", ...e }; const r = e.s === "r"; if (r !== isRear()) cam.ry = r ? 156 : -24; paint(); panel(); }

  function panel() {
    if (net !== null) { net3d.search($("[data-q]").value.trim()); return; }
    const q = $("[data-q]").value.trim();
    if (!cur) { side.hidden = true; return; }
    if (q) { results(q); return; }
    if (sel?.t === "port") portPanel(); else if (sel?.t === "item") itemPanel(); else closetPanel();
    side.hidden = false;
    side.querySelectorAll("[data-agent]").forEach((b) => { b.onclick = () => {
      const c = findClient(b.dataset.agent) || agents.find((a) => a.id === b.dataset.agent) || {};
      openWindow({ singleton: true, key: `panelpart-${b.dataset.agent}-client-x`, appId: "panelpart", title: c.hostname || c.name || b.dataset.agent,
                   props: { clientId: b.dataset.agent, part: "client" }, clientColor: c.color, w: 900, h: 620 });
    }; });
  }

  function closetPanel() {
    const used = [...plugs.keys()].filter((k) => k.endsWith("|f")).length, all = cur.items.reduce((n, i) => n + i.ports + i.sfp, 0);
    side.innerHTML = `<h4 data-no-i18n>${esc(cur.name)}</h4>${cur.location ? `<div data-no-i18n>📍 ${esc(cur.location)}</div>` : ""}
      <div style="color:var(--subtext)">${cur.items.length} devices · ${cur.cables.length} cables · ${used} of ${all} ports in use</div>
      ${cur.note ? `<div data-no-i18n style="white-space:pre-wrap">${esc(cur.note)}</div>` : ""}
      <div style="color:var(--subtext)">${edit ? "Click a port to label it or to plug in a cable. Drag devices up or down to move them." : "Point at a port to see where its cable goes."}</div>${photosHtml("")}`;
    wirePhotos("");
  }

  function itemPanel() {
    const it = items.get(sel.i), rows = [];
    for (const n of layouts.get(it.id).keys()) {
      const l = trace({ i: it.id, p: n, s: "f" }), lab = it.labels[n];
      if (l.length < 2 && !lab) continue;
      const me = l.findIndex((x) => x.start), a = me > 0 ? l[0].end : null, b = me < l.length - 1 ? l[l.length - 1].end : null;
      rows.push(`<tr data-port="${n}" style="cursor:pointer"><td style="padding:3px 6px 3px 0;font-weight:700;vertical-align:top">${n}</td><td style="overflow-wrap:anywhere">${lab?.label ? `<b>${esc(lab.label)}</b> ` : ""}${esc([a, b].filter(Boolean).map(endName).join(" ↔ "))}</td></tr>`);
    }
    side.innerHTML = `<h4 data-no-i18n>${KINDS[it.kind][1]} ${esc(itemName(it))}</h4>
      <div class="rk-row" style="color:var(--subtext)"><span>${KINDS[it.kind][0]}</span><span>${it.h > 1 ? `Units ${it.u}–${it.u + it.h - 1}` : `Unit ${it.u}`}</span></div>
      ${it.note ? `<div data-no-i18n style="white-space:pre-wrap">${esc(it.note)}</div>` : ""}
      <div class="rk-row">${agentButton(it)}${edit ? `<button class="btn btn-sm" data-ed>✏️ Edit device</button><button class="btn btn-sm btn-danger" data-rm>Remove</button>` : ""}</div>
      ${rows.length ? `<table data-no-i18n style="width:100%;border-collapse:collapse;font-size:12px">${rows.join("")}</table>` : `<div style="color:var(--subtext)">No cables yet</div>`}${photosHtml(it.id)}`;
    side.querySelectorAll("[data-port]").forEach((r) => { r.onclick = () => select({ i: it.id, p: +r.dataset.port, s: "f" }); });
    if (edit) { side.querySelector("[data-ed]").onclick = () => itemDialog(it); side.querySelector("[data-rm]").onclick = () => removeItem(it); }
    wirePhotos(it.id);
  }

  function portPanel() {
    const e = { i: sel.i, p: sel.p, s: sel.s }, it = items.get(e.i), lab = it.labels[e.p] || {}, c = plugs.get(key(e)), list = trace(e);
    if (!layouts.get(e.i).has(e.p)) { sel = null; closetPanel(); return; }
    const last = [list[0], list[list.length - 1]].map((x) => x.end.i && !x.start && items.get(x.end.i)).filter((x) => x && x.agent_id);
    side.innerHTML = `<h4 data-no-i18n>${KINDS[it.kind][1]} ${esc(endName(e))}</h4>
      ${it.kind === "patch" ? `<div class="rk-row"><button class="btn btn-sm ${e.s === "f" ? "btn-primary" : ""}" data-side="f">Front side</button><button class="btn btn-sm ${e.s === "r" ? "btn-primary" : ""}" data-side="r">Rear side</button></div>` : ""}
      ${list.length > 1 ? chainHtml(list) : `<div style="color:var(--subtext)">No cable plugged in</div>`}
      <div class="rk-row">${[...new Set(last)].map(agentButton).join("")}</div>
      ${edit ? `<label><span>Label</span><input data-l="label" maxlength="80" value="${esc(lab.label || "")}"></label>
        <label><span>VLAN</span><input data-l="vlan" maxlength="40" value="${esc(lab.vlan || "")}"></label>
        <label><span>Note</span><textarea data-l="note" rows="2" maxlength="500">${esc(lab.note || "")}</textarea></label><hr style="width:100%;border:0;border-top:1px solid var(--border);margin:0">
        <div class="rk-row"><button class="btn btn-sm btn-primary" data-plug>🔌 Connect with a port …</button>${c ? `<button class="btn btn-sm btn-danger" data-unplug>Remove cable</button>` : ""}</div>
        ${!c || c.b.text !== undefined ? `<label><span>or goes to (room, socket, device …)</span><input data-text maxlength="160" value="${esc(c?.b.text || "")}"></label>` : ""}
        ${c ? `<div class="rk-colors">${COLORS.map((x) => `<button style="--c:${x}" data-col="${x}" class="${x === c.color ? "on" : ""}" title="${x}" data-no-i18n></button>`).join("")}</div>
          <label><span>Cable label</span><input data-k="label" maxlength="80" value="${esc(c.label)}"></label><label><span>Cable type</span><input data-k="type" maxlength="40" value="${esc(c.type)}" placeholder="Cat 6, fibre …"></label>` : ""}`
        : `${lab.label ? `<div data-no-i18n><b>${esc(lab.label)}</b></div>` : ""}${lab.vlan ? `<div data-no-i18n>VLAN ${esc(lab.vlan)}</div>` : ""}${lab.note ? `<div data-no-i18n style="white-space:pre-wrap">${esc(lab.note)}</div>` : ""}`}`;
    side.querySelectorAll("[data-side]").forEach((b) => { b.onclick = () => select({ ...e, s: b.dataset.side }); });
    side.querySelectorAll("[data-hop]").forEach((h) => { h.onclick = () => { const x = list[+h.dataset.hop].end; if (x.i) select(x); }; });
    side.querySelectorAll("[data-l]").forEach((i) => { i.onchange = () => {
      const l = { label: "", vlan: "", note: "", ...it.labels[e.p], [i.dataset.l]: i.value.trim() };
      if (l.label || l.vlan || l.note) it.labels[e.p] = l; else delete it.labels[e.p];
      changed();
    }; });
    side.querySelectorAll("[data-k]").forEach((i) => { i.onchange = () => { c[i.dataset.k] = i.value.trim(); changed(); }; });
    side.querySelectorAll("[data-col]").forEach((b) => { b.onclick = () => { c.color = b.dataset.col; changed(); panel(); }; });
    const on = (s, fn) => { const x = side.querySelector(s); if (x) fn(x); };
    on("[data-plug]", (b) => { b.onclick = () => setLink(e); });
    on("[data-unplug]", (b) => { b.onclick = () => { unplug(e); changed(); panel(); }; });
    on("[data-text]", (i) => { i.onchange = () => {
      const t = i.value.trim();
      if (c && t) c.b = { text: t };
      else if (c) unplug(e);
      else if (t) cur.cables.push({ id: rid(), a: e, b: { text: t }, color: COLORS[7], label: "", type: "" });
      changed(); panel();
    }; });
  }

  // "port 12", "12", "room 1.04", device, VLAN, cable label ...
  function results(q) {
    const words = q.toLowerCase().split(/\s+/).filter((w) => w !== "port"), hits = [];
    const num = words.find((w) => /^\d+$/.test(w)), rest = words.filter((w) => w !== num);
    for (const it of items.values()) {
      const nm = `${itemName(it)} ${KINDS[it.kind][0]}`.toLowerCase();
      if (words.length && words.every((w) => nm.includes(w))) hits.push({ it, rank: 0 });
      for (const n of layouts.get(it.id).keys()) {
        const e = { i: it.id, p: n, s: "f" }, l = trace(e), lab = it.labels[n] || {};
        const own = `${nm} ${lab.label || ""} ${lab.note || ""} ${lab.vlan ? `vlan ${lab.vlan}` : ""} ${l.map((x) => `${x.end.text || ""} ${x.cable ? `${x.cable.label} ${x.cable.type}` : ""}`).join(" ")}`.toLowerCase();
        if (num ? (String(n) === num || own.replace(nm, "").includes(num)) && rest.every((w) => own.includes(w)) : words.some((w) => !nm.includes(w)) && words.every((w) => own.includes(w))) hits.push({ it, e, l, rank: l.length > 1 || lab.label ? 1 : 2 });
      }
    }
    hits.sort((a, b) => a.rank - b.rank);
    side.hidden = false;
    side.innerHTML = `<h4>Search results</h4>${hits.length ? "" : `<div style="color:var(--subtext)">Nothing found</div>`}
      ${hits.slice(0, 80).map((h, n) => `<div class="rk-hop" data-hit="${n}" data-no-i18n>${KINDS[h.it.kind][1]} <b>${esc(h.e ? endName(h.e) : itemName(h.it))}</b>${h.e && h.l.length > 1 ? `<div style="font-size:11px;color:var(--subtext)">${esc(h.l.filter((x) => !x.start).map((x) => endName(x.end)).join(" → "))}</div>` : ""}</div>`).join("")}`;
    side.querySelectorAll("[data-hit]").forEach((d) => {
      const h = hits[+d.dataset.hit];
      d.onmouseenter = () => { hover = h.e || null; paint(); };
      d.onmouseleave = () => { hover = null; paint(); };
      d.onclick = () => { hover = null; $("[data-q]").value = ""; if (h.e) select(h.e); else { sel = { t: "item", i: h.it.id }; paint(); panel(); } };
    });
  }

  function start() {                                     // nothing there yet
    const s = $(".rk-start");
    s.hidden = !!cur;
    for (const b of ["[data-edit]", "[data-q]"]) $(b).disabled = !cur;
    if (cur) return;
    s.innerHTML = `<div style="font-size:44px">🗄️</div><div style="font-size:16px;font-weight:700">Your network closet in 3D</div>
      <div style="max-width:420px">Enter racks, switches, patch panels and cables once - afterwards point at a port and see where it goes.</div>
      <div class="rk-row"><button class="btn-primary" data-a>Create network closet</button><button class="btn" data-b>Insert example</button></div>`;
    s.querySelector("[data-a]").onclick = () => newCloset(false);
    s.querySelector("[data-b]").onclick = () => newCloset(true);
  }
  function setEdit(on) {
    edit = on; $("[data-edit]").classList.toggle("btn-primary", on); $("[data-tools]").hidden = !on;
    if (!on) setLink(null);
  }

  // ---------------------------------------------------------------- toolbar
  $("[data-closet]").onchange = async (e) => {
    const id = e.target.value; await save(); sel = null; $("[data-q]").value = "";
    if (id === "*" || id.startsWith("m:")) { net3d.search(""); showNet(id === "*" ? "" : id.slice(2)); return; }
    net = null; forgetful.set("closet"); mode(); side.innerHTML = ""; use(closets.find((c) => c.id === id) || null, true); panel();
  };
  $("[data-reload]").onclick = () => showNet(net);
  $("[data-newcloset]").onclick = () => newCloset(false);
  $("[data-q]").oninput = () => panel();
  $("[data-edit]").onclick = () => { setEdit(!edit); panel(); };
  $("[data-additem]").onclick = () => itemDialog(null);
  $("[data-addrack]").onclick = () => rackDialog(null);
  $("[data-closetdlg]").onclick = closetDialog;
  root.querySelectorAll("[data-view]").forEach((b) => { b.onclick = () => (net !== null) ? net3d.view(b.dataset.view) : fitView(b.dataset.view === "f" ? 0 : b.dataset.view === "r" ? 180 : cam.ry); });

  // ---------------------------------------------------------------- start / end
  const ro = new ResizeObserver(() => { if (matrix) cables(); });
  ro.observe(stage);
  dashboardSocket.on("topology:racks", onRemote);
  dashboardSocket.on("topology:changed", onMap);
  for (const ev of ["client:online", "client:offline", "client:state"]) dashboardSocket.on(ev, onStatus);
  window.addEventListener("clients-refreshed", onStatus);
  function end() {
    if (closed) return;
    save();                                              // do not lose the last change
    closed = true; ro.disconnect(); net3d.destroy(); clearInterval(netPoll); clearTimeout(netTimer);
    dashboardSocket.off("topology:racks", onRemote);
    dashboardSocket.off("topology:changed", onMap);
    for (const ev of ["client:online", "client:offline", "client:state"]) dashboardSocket.off(ev, onStatus);
    window.removeEventListener("clients-refreshed", onStatus);
    for (const u of photoUrls.values()) u.then(URL.revokeObjectURL).catch(() => {});
  }
  const last = racksOnly ? "closet" : forgetful.get();
  net = last === "closet" ? null : last?.startsWith("m:") ? last.slice(2) : "";
  mode(); load();
  if (net !== null) showNet(net);
  if (win?.key) registerCleanup(win.key, end);
  // For the common window of 2D map and 3D view (app.js)
  return {
    end,
    get source() { return net; },                        // "" = whole network, null = a closet
    show(src) { if (src !== net) showNet(src); },
    unfold: () => net3d.unfold(),
    visible(on) { net3d.show(on && net !== null); if (on) onStatus(); },
  };
}
