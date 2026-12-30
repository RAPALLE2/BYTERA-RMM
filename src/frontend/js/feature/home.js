// feature/home.js
// ---------------
// "My home": personal start page. It uses the SAME widget grid as the fleet
// dashboard and the client panel (app/fleetdash.js + app/gridengine.js):
// same cells, drag, resize, empty cells with "+", same edit mode. There is no
// own edit button - the layout edit mode is switched on in the user menu
// ("✎ Edit layout"), exactly like for the dashboard and the client panel.
//
// Widgets: the personal ones below (kind "home:<id>") plus everything the
// dashboard offers (fleet metrics, text, music favourites).
// Data of the personal widgets: GET /api/home (router/home_routes.py),
// notifications from the notification centre of this browser.
// Layout per user: localStorage "rmm_home_grid" (persist.js syncs it).

import { getToken } from "../app/api.js";
import { BACKEND_URL } from "../app/config.js";
import { esc } from "../app/utils.js";
import { t } from "../app/i18n.js";
import { state } from "../app/state.js";
import { listNotifications } from "../app/notifycenter.js";
import { renderFleetWidgets } from "../app/fleetdash.js";
import { renderWidgetBody } from "../app/dashwidgets.js";
import { getDashEdit } from "../app/persist.js";
import { dashboardSocket } from "../app/socket.js";

const KEY = "rmm_home_grid";
const LV_IC = { error: "⛔", danger: "⛔", warn: "⚠️", warning: "⚠️" };

// ------------------------------------------------------------ personal widgets
const HOME = {
  notes:   { ic: "🔔", label: "Important notifications", hint: "unread warnings and errors" },
  tickets: { ic: "🎫", label: "My open tickets", hint: "assigned to me or my groups" },
  clients: { ic: "🖥️", label: "My devices", hint: "devices linked to me" },
  fleet:   { ic: "📊", label: "Fleet status", hint: "online / offline" },
  finance: { ic: "💶", label: "Finance", hint: "balance and due bookings" },
  chat:    { ic: "💬", label: "Unread messages", hint: "chat" },
};
const DEFAULTS = [
  { k: "notes", gx: 0, gy: 0, gw: 2, gh: 2 },
  { k: "tickets", gx: 2, gy: 0, gw: 2, gh: 2 },
  { k: "fleet", gx: 4, gy: 0, gw: 1, gh: 1 },
  { k: "clients", gx: 4, gy: 1, gw: 1, gh: 2 },
  { k: "finance", gx: 0, gy: 2, gw: 2, gh: 2 },
  { k: "chat", gx: 2, gy: 2, gw: 2, gh: 2 },
];
let _uid = 0;
const nid = () => `h-${Date.now().toString(36)}-${(_uid++).toString(36)}`;
const freshDefaults = () => DEFAULTS.map((d) => ({ id: nid(), kind: "home:" + d.k, gx: d.gx, gy: d.gy, gw: d.gw, gh: d.gh }));

let _list = null;
function getList() {
  if (_list) return _list;
  try {
    const l = JSON.parse(localStorage.getItem(KEY) || "null");
    if (Array.isArray(l)) _list = l.filter((w) => !String(w.kind || "").startsWith("home:") || HOME[w.kind.slice(5)]);
  } catch { /* broken -> default */ }
  if (!_list) _list = freshDefaults();
  return _list;
}
function setList(l) {
  _list = l;
  try { localStorage.setItem(KEY, JSON.stringify(l)); } catch { /* ignore */ }
  import("../app/persist.js").then((p) => p.syncToServerSoon?.()).catch(() => {});
}

// ------------------------------------------------------------ data
let _data = null;
let _err = "";
let _loading = null;
const _hosts = new Set();

async function load() {
  if (_loading) return _loading;
  _loading = (async () => {
    try {
      const r = await fetch(`${BACKEND_URL}/api/home`, { headers: { Authorization: `Bearer ${getToken() || ""}` } });
      if (!r.ok) { let m = `${r.status}`; try { m = (await r.json()).detail || m; } catch { /* */ } throw new Error(m); }
      _data = await r.json();
      _err = "";
    } catch (e) {
      _err = e.message;
    } finally {
      _loading = null;
    }
    refreshAll();
  })();
  return _loading;
}

// Live: new chat messages / read state / DM changes reload the data at once
// (instead of only every 60 s or on reload). Debounced, only while My home is shown.
let _liveT = null;
function liveReload() {
  if (![..._hosts].some((h) => h.isConnected)) return;
  clearTimeout(_liveT);
  _liveT = setTimeout(() => load(), 600);
}
for (const ev of ["chat:message", "chat:dms", "chat:thread", "chat:server"]) dashboardSocket.on(ev, liveReload);
window.addEventListener("rmm:chat-read", liveReload);

function refreshAll() {
  for (const host of [..._hosts]) {
    if (!host.isConnected) { _hosts.delete(host); continue; }
    for (const w of getList()) {
      if (!String(w.kind).startsWith("home:")) continue;
      const b = host.querySelector(`[data-widget="${w.id}"] .dash-w-body`);
      if (b) renderBody(b, w);
    }
    const hi = host.closest(".home-root")?.querySelector("[data-hi]");
    if (hi && _data?.user?.name) hi.textContent = `${t("Hello")}, ${_data.user.name}`;
  }
}

// ------------------------------------------------------------ rendering
const money = (cents, cur) => {
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency: cur || "EUR" }).format((cents || 0) / 100); }
  catch { return `${((cents || 0) / 100).toFixed(2)} ${cur || ""}`; }
};
const ago = (sec) => {
  if (!sec) return "—";
  const ms = sec > 1e12 ? sec : sec * 1000;
  const d = (Date.now() - ms) / 1000;
  if (d < 60) return t("just now");
  if (d < 3600) return `${Math.round(d / 60)} min`;
  if (d < 86400) return `${Math.round(d / 3600)} h`;
  return new Date(ms).toLocaleDateString();
};
const empty = (ic, title, text) => `<div class="home-empty"><div>${ic}</div><b>${esc(t(title))}</b><span>${esc(t(text))}</span></div>`;
const wrap = (inner, { count, open } = {}) => `<div class="home-wbody">
  ${count != null || open ? `<div class="home-wtop">${count != null ? `<span class="home-count">${count}</span>` : ""}<span style="flex:1"></span>
    ${open ? `<button class="home-more" data-open="${esc(open)}" title="${esc(t("Open"))}">↗</button>` : ""}</div>` : ""}
  ${inner}</div>`;

function sectionProblem(sec, hint) {
  if (!_data) return _err ? `<div class="home-err">⚠ ${esc(_err)}<button class="btn" data-retry>↻ ${esc(t("Try again"))}</button></div>`
    : `<div class="home-w-skel"><i></i><i></i><i></i></div>`;
  if (!sec || sec.state === "ok") return "";
  if (sec.state === "off") return empty("🧩", "Module not active", hint);
  if (sec.state === "denied") return empty("🔒", "No permission", "Ask an administrator for access.");
  return `<div class="home-err">⚠ ${esc(sec.error || t("Could not be loaded"))}<button class="btn" data-retry>↻ ${esc(t("Try again"))}</button></div>`;
}

const RENDER = {
  notes() {
    let list = [];
    try { list = listNotifications(); } catch { list = []; }
    const imp = list.filter((n) => !n.read && ["error", "danger", "warn", "warning"].includes(n.level)).slice(0, 8);
    return wrap(imp.length
      ? `<ul class="home-list">${imp.map((n) => `<li><span>${LV_IC[n.level] || "•"}</span><span class="home-t" title="${esc(n.message)}">${esc(n.message)}</span><small>${esc(ago(n.ts))}</small></li>`).join("")}</ul>`
      : empty("✅", "All caught up", "No unread warnings or errors."), { count: imp.length || null, open: "notifycenter" });
  },
  tickets() {
    const p = sectionProblem(_data?.tickets, "Activate the module “Tickets” for this widget.");
    if (p) return wrap(p);
    const it = _data.tickets.items || [];
    return wrap(it.length
      ? `<ul class="home-list">${it.slice(0, 10).map((x) => `<li data-ticket="${esc(x.id)}" class="home-click">
          <span class="home-prio p-${esc(x.priority || "normal")}">${x.priority === "critical" ? "‼" : x.priority === "high" ? "!" : "•"}</span>
          <span class="home-t">${esc(x.title || "—")}</span><small>${esc(x.status === "in_progress" ? t("in progress") : t("open"))}</small></li>`).join("")}</ul>`
      : empty("🎉", "No open tickets", "Nothing assigned to you or your groups."), { count: _data.tickets.total || null, open: "tickets" });
  },
  clients() {
    const p = sectionProblem(_data?.clients, "");
    if (p) return wrap(p);
    const it = _data.clients.items || [];
    const on = it.filter((c) => c.online).length;
    return wrap(it.length
      ? `<div class="home-sub">${on} online · ${it.length - on} offline</div>
         <ul class="home-list">${it.slice(0, 10).map((c) => `<li data-client="${esc(c.id)}" class="home-click">
           <span style="opacity:${c.online ? 1 : .5}">${c.online ? "🟢" : "⚪"}</span>
           <span class="home-t">${esc(c.name)}</span><small>${c.from_ticket ? "🎫" : ""}</small></li>`).join("")}</ul>`
      : empty("🗂️", "No devices assigned", "Devices appear here when a ticket or a permission links them to you."), { count: it.length || null });
  },
  fleet() {
    const cl = state.clients || [];
    const on = cl.filter((c) => c.online).length;
    const pct = cl.length ? Math.round(on / cl.length * 100) : 0;
    return wrap(cl.length
      ? `<div class="home-money"><b>${on}<span style="font-size:14px;color:var(--subtext);font-weight:600"> / ${cl.length}</span></b><small>${esc(t("devices online"))}</small></div>
         <div style="height:8px;border-radius:6px;background:color-mix(in srgb,var(--subtext) 22%,transparent);overflow:hidden;margin:6px 0 4px"><div style="height:100%;width:${pct}%;background:var(--online,#22c55e)"></div></div>`
      : empty("🖥️", "No devices yet", "Add a client to see the fleet here."), { open: "clients" });
  },
  finance() {
    const p = sectionProblem(_data?.finance, "Activate the module “Finance” for this widget.");
    if (p) return wrap(p);
    const tot = Object.entries(_data.finance.totals || {});
    const up = _data.finance.upcoming || [];
    return wrap(tot.length || up.length
      ? `${tot.map(([cur, s]) => `<div class="home-money"><b class="${s.balance < 0 ? "neg" : "pos"}">${esc(money(s.balance, cur))}</b>
            <small>↑ ${esc(money(s.income, cur))} · ↓ ${esc(money(s.expense, cur))}</small></div>`).join("")}
         ${up.length ? `<div class="home-sub">${esc(t("Due soon"))}</div><ul class="home-list">${up.map((e) => `<li><span>${e.kind === "income" ? "↑" : "↓"}</span>
           <span class="home-t">${esc(e.title || e.note || "—")}</span><small>${esc(e.next_due || "")} · ${esc(money(e.amount_cents, e.currency))}</small></li>`).join("")}</ul>` : ""}`
      : empty("🪙", "No bookings yet", "Add a wallet and entries in the finance app."), { open: "finance" });
  },
  chat() {
    const p = sectionProblem(_data?.chat, "Activate the module “Chat” for this widget.");
    if (p) return wrap(p);
    const it = _data.chat.items || [];
    return wrap(it.length
      ? `<ul class="home-list">${it.slice(0, 10).map((c) => `<li class="home-click" data-chat="${esc(c.target || "")}"><span>${c.mention ? "@" : "💬"}</span>
          <span class="home-t">${esc(c.name || "—")}</span><small class="home-badge">${Number(c.unread) || 0}</small></li>`).join("")}</ul>`
      : empty("📭", "No unread messages", "You are up to date."), { count: _data.chat.total || null, open: "chat" });
  },
};

async function openApp(appId, extra = {}) {
  const w = await import("../app/windowmanager.js");
  w.openWindow({ key: extra.key || appId, appId, title: extra.title || appId, props: extra.props || {}, w: extra.w, h: extra.h });
}

function bind(body) {
  body.querySelectorAll("[data-open]").forEach((b) => b.onclick = () => {
    const a = b.dataset.open;
    if (a === "notifycenter") openApp("notifycenter", { title: t("Notifications"), w: 520, h: 600 });
    else if (a === "clients") window.openRmmApp?.("clients");
    else if (window.openRmmApp) window.openRmmApp(a);
    else openApp(a, { title: t(a) });
  });
  body.querySelectorAll("[data-retry]").forEach((b) => b.onclick = () => load());
  body.querySelectorAll("[data-ticket]").forEach((li) => li.onclick = () => openApp("tickets", { title: t("Tickets"), props: { ticketId: li.dataset.ticket } }));
  body.querySelectorAll("[data-client]").forEach((li) => li.onclick = () => import("../app/sidebar.js").then((m) => m.selectClientExternal(li.dataset.client)));
  body.querySelectorAll("[data-chat]").forEach((li) => li.onclick = () => openApp("chat", { title: t("Chat"), props: { target: li.dataset.chat } }));
}

function renderBody(body, wdg) {
  const k = String(wdg.kind || "");
  if (!k.startsWith("home:")) return renderWidgetBody(body, wdg);
  const fn = RENDER[k.slice(5)];
  body.innerHTML = fn ? fn() : "";
  bind(body);
}

export const HOME_STORE = {
  id: "home",
  get: getList,
  set: setList,
  defaults: freshDefaults,
  renderBody,
  titleOf: (w) => {
    const h = HOME[String(w.kind || "").slice(5)];
    return h ? `${h.ic} ${t(h.label)}` : "";
  },
  pickerTitle: "My home",
  picker: Object.entries(HOME).map(([k, h]) => ({ kind: "home:" + k, label: `${h.ic} ${h.label}`, hint: h.hint, gw: k === "fleet" ? 1 : 2, gh: k === "fleet" ? 1 : 2 })),
};

// ------------------------------------------------------------ page
export function renderHome(body) {
  body.innerHTML = `
    <div class="home-root">
      <div class="home-head">
        <div><div class="home-hi" data-hi>${esc(t("My home"))}</div>
          <div class="home-date">${esc(new Date().toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" }))}</div></div>
        <div style="display:flex;gap:6px;align-items:center">
          <span data-tools class="home-tools-bar"></span>
          <button class="btn" data-refresh title="${esc(t("Refresh"))}">↻</button>
        </div>
      </div>
      ${getDashEdit() ? "" : `<div class="home-hint">${esc(t("Change the layout: user menu → “✎ Edit layout”."))}</div>`}
      <div data-grid></div>
    </div>`;
  const host = body.querySelector("[data-grid]");
  const tools = body.querySelector("[data-tools]");
  const draw = () => {
    if (!body.isConnected) return;
    const hint = body.querySelector(".home-hint");
    if (hint) hint.hidden = getDashEdit();
    renderFleetWidgets(host, tools, HOME_STORE);
  };
  _hosts.add(host);
  draw();
  body.querySelector("[data-refresh]").addEventListener("click", () => load());

  const onEdit = () => draw();
  const onNotes = () => refreshAll();
  window.addEventListener("dashedit-changed", onEdit);
  window.addEventListener("rmm:notifications-changed", onNotes);
  const timer = setInterval(() => {
    if (!body.isConnected) {
      clearInterval(timer);
      window.removeEventListener("dashedit-changed", onEdit);
      window.removeEventListener("rmm:notifications-changed", onNotes);
      _hosts.delete(host);
      return;
    }
    if (!document.hidden && !getDashEdit()) load();
  }, 60000);
  load();
}
