// feature/home.js
// ---------------
// "My home": a personal start page with widgets like on a phone -
// important notifications, my open tickets, my devices, finance overview,
// missed calls and unread messages. Data: GET /api/home (router/home_routes.py),
// notifications from the notification centre of this browser.
//
// UI rules: every widget has its own state (loading / empty with a reason /
// error with "Try again" / loaded). A refresh keeps the old data (dimmed)
// instead of blanking the page. Spinner/skeleton only after 500 ms.

import { getToken } from "../app/api.js";
import { BACKEND_URL } from "../app/config.js";
import { esc } from "../app/utils.js";
import { t } from "../app/i18n.js";
import { state } from "../app/state.js";
import { listNotifications } from "../app/notifycenter.js";

const LV_IC = { error: "⛔", danger: "⛔", warn: "⚠️", warning: "⚠️" };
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
const plural = (n, one, many) => (window.rmmPlural ? window.rmmPlural(n, one, many) : `${n} ${n === 1 ? one : many}`);

async function open(appId, extra = {}) {
  const w = await import("../app/windowmanager.js");
  w.openWindow({ key: extra.key || appId, appId, title: extra.title || appId, props: extra.props || {}, w: extra.w, h: extra.h });
}

// ------------------------------------------------------------ layout
// Which widgets, in which order and size - per user (persist.js syncs it).
const LAYOUT_KEY = "rmm_home_layout";
const WIDGETS = {
  notes:   { ic: "🔔", title: "Important notifications" },
  tickets: { ic: "🎫", title: "My open tickets" },
  clients: { ic: "🖥️", title: "My devices" },
  fleet:   { ic: "📊", title: "Fleet status" },
  finance: { ic: "💶", title: "Finance" },
  calls:   { ic: "📞", title: "Missed calls" },
  chat:    { ic: "💬", title: "Unread messages" },
};
const DEFAULT_LAYOUT = ["notes", "tickets", "clients", "fleet", "finance", "calls", "chat"].map((id) => ({ id, size: "s" }));
function loadLayout() {
  try {
    const l = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null");
    if (Array.isArray(l) && l.length) {
      const known = l.filter((x) => WIDGETS[x.id]);
      // widgets added later appear at the end (hidden ones stay hidden)
      for (const d of DEFAULT_LAYOUT) if (!known.some((x) => x.id === d.id)) known.push({ ...d, hidden: true });
      return known;
    }
  } catch { /* broken -> default */ }
  return DEFAULT_LAYOUT.map((x) => ({ ...x }));
}
function saveLayout(l) {
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(l)); } catch { /* ignore */ }
  import("../app/persist.js").then((p) => p.syncToServerSoon?.()).catch(() => {});
}

export function renderHome(body) {
  let layout = loadLayout(), editing = false;
  body.innerHTML = `
    <div class="home-root">
      <div class="home-head">
        <div><div class="home-hi" data-hi>${esc(t("My home"))}</div>
          <div class="home-date">${esc(new Date().toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" }))}</div></div>
        <div style="display:flex;gap:6px">
          <button class="btn" data-edit title="${esc(t("Choose, sort and size widgets"))}">✎ ${esc(t("Customize"))}</button>
          <button class="btn" data-refresh title="${esc(t("Refresh"))}">↻</button>
        </div>
      </div>
      <div class="home-editbar" data-editbar hidden></div>
      <div class="home-grid" data-grid></div>
    </div>`;
  const grid = body.querySelector("[data-grid]");
  const buildGrid = () => {
    grid.innerHTML = layout.filter((x) => !x.hidden).map((x) => `
      <section class="home-w ${x.size === "l" ? "home-w-l" : ""}" data-w="${x.id}"><div class="home-w-skel"><i></i><i></i><i></i></div></section>`).join("")
      || `<div class="home-empty" style="grid-column:1/-1;min-height:200px"><div>🧩</div><b>${esc(t("No widgets"))}</b><span>${esc(t("Add widgets with “Customize”."))}</span></div>`;
  };
  buildGrid();
  let data = null, loading = false;

  const W = (k) => grid.querySelector(`[data-w="${k}"]`);
  const card = (k, icon, title, inner, { count, action } = {}) => {
    if (!W(k)) return;
    W(k).innerHTML = `<header><span class="home-ic">${icon}</span><b>${esc(t(title))}</b>
      ${count != null ? `<span class="home-count">${count}</span>` : ""}
      ${action ? `<button class="home-more" data-open="${esc(action)}" title="${esc(t("Open"))}">↗</button>` : ""}</header>
      <div class="home-body">${inner}</div>`;
  };
  const empty = (ic, title, text) => `<div class="home-empty"><div>${ic}</div><b>${esc(t(title))}</b><span>${esc(t(text))}</span></div>`;
  const sectionState = (k, sec, icon, title, appHint) => {
    if (!W(k)) return true;
    if (!sec || sec.state === "ok") return false;
    if (sec.state === "off") card(k, icon, title, empty("🧩", "Module not active", appHint));
    else if (sec.state === "denied") card(k, icon, title, empty("🔒", "No permission", "Ask an administrator for access."));
    else card(k, icon, title, `<div class="home-err">⚠ ${esc(sec.error || t("Could not be loaded"))}<button class="btn" data-retry>↻ ${esc(t("Try again"))}</button></div>`);
    return true;
  };

  function drawNotes() {
    let list = [];
    try { list = listNotifications(); } catch { list = []; }
    const imp = list.filter((n) => !n.read && ["error", "danger", "warn", "warning"].includes(n.level)).slice(0, 6);
    card("notes", "🔔", "Important notifications", imp.length
      ? `<ul class="home-list">${imp.map((n) => `<li><span>${LV_IC[n.level] || "•"}</span><span class="home-t" title="${esc(n.message)}">${esc(n.message)}</span><small>${esc(ago(n.ts))}</small></li>`).join("")}</ul>`
      : empty("✅", "All caught up", "No unread warnings or errors."), { count: imp.length || null, action: "notifycenter" });
  }

  function drawAll() {
    if (!data) return;
    const d = data;
    body.querySelector("[data-hi]").textContent = `${t("Hello")}, ${d.user?.name || ""}`;
    // tickets
    if (!sectionState("tickets", d.tickets, "🎫", "My open tickets", "Activate the module “Tickets” for this widget.")) {
      const it = d.tickets.items || [];
      card("tickets", "🎫", "My open tickets", it.length
        ? `<ul class="home-list">${it.slice(0, 7).map((x) => `<li data-ticket="${esc(x.id)}" class="home-click">
            <span class="home-prio p-${esc(x.priority || "normal")}" title="${esc(x.priority || "")}">${x.priority === "critical" ? "‼" : x.priority === "high" ? "!" : "•"}</span>
            <span class="home-t">${esc(x.title || "—")}</span><small>${esc(x.status === "in_progress" ? t("in progress") : t("open"))}</small></li>`).join("")}</ul>`
        : empty("🎉", "No open tickets", "Nothing assigned to you or your groups."), { count: d.tickets.total || null, action: "tickets" });
    }
    // clients
    if (!sectionState("clients", d.clients, "🖥️", "My devices", "")) {
      const it = d.clients.items || [];
      const on = it.filter((c) => c.online).length;
      card("clients", "🖥️", "My devices", it.length
        ? `<div class="home-sub">${esc(plural(on, "online", "online"))} · ${esc(plural(it.length - on, "offline", "offline"))}</div>
           <ul class="home-list">${it.slice(0, 7).map((c) => `<li data-client="${esc(c.id)}" class="home-click">
             <span title="${c.online ? "online" : "offline"}" style="opacity:${c.online ? 1 : .5}">${c.online ? "🟢" : "⚪"}</span>
             <span class="home-t">${esc(c.name)}</span><small>${c.from_ticket ? "🎫" : ""}</small></li>`).join("")}</ul>`
        : empty("🗂️", "No devices assigned", "Devices appear here when a ticket or a permission links them to you."), { count: it.length || null });
    }
    // fleet (from the device list the dashboard already has)
    drawFleet();
    // finance
    if (!sectionState("finance", d.finance, "💶", "Finance", "Activate the module “Finance” for this widget.")) {
      const tot = Object.entries(d.finance.totals || {});
      const up = d.finance.upcoming || [];
      card("finance", "💶", "Finance", tot.length || up.length
        ? `${tot.map(([cur, s]) => `<div class="home-money"><b class="${s.balance < 0 ? "neg" : "pos"}">${esc(money(s.balance, cur))}</b>
              <small>↑ ${esc(money(s.income, cur))} · ↓ ${esc(money(s.expense, cur))}</small></div>`).join("")}
           ${up.length ? `<div class="home-sub">${esc(t("Due soon"))}</div><ul class="home-list">${up.map((e) => `<li><span>${e.kind === "income" ? "↑" : "↓"}</span>
             <span class="home-t">${esc(e.title || e.note || "—")}</span><small>${esc(e.next_due || "")} · ${esc(money(e.amount_cents, e.currency))}</small></li>`).join("")}</ul>` : ""}`
        : empty("🪙", "No bookings yet", "Add a wallet and entries in the finance app."), { action: "finance" });
    }
    // calls
    if (!sectionState("calls", d.calls, "📞", "Missed calls", "Activate the module “Calls” for this widget.")) {
      const it = d.calls.items || [];
      card("calls", "📞", "Missed calls", it.length
        ? `<ul class="home-list">${it.slice(0, 6).map((c) => `<li><span>${c.video ? "🎥" : "📞"}</span><span class="home-t">${esc(c.caller)}</span><small>${esc(ago(c.ts))}</small></li>`).join("")}</ul>
           <button class="btn home-wide" data-calls-seen>✓ ${esc(t("Mark as seen"))}</button>`
        : empty("📵", "No missed calls", "Nobody tried to reach you."), { count: it.length || null, action: "calls" });
    }
    // chat
    if (!sectionState("chat", d.chat, "💬", "Unread messages", "Activate the module “Collaboration” for this widget.")) {
      const it = d.chat.conversations || [];
      card("chat", "💬", "Unread messages", it.length
        ? `<ul class="home-list">${it.slice(0, 6).map((c) => `<li class="home-click" data-chat><span>💬</span><span class="home-t">${esc(c.name || "—")}</span>
            <small class="home-badge">${Number(c.unread) || 0}</small></li>`).join("")}</ul>`
        : empty("📭", "No unread messages", "You are up to date."), { count: d.chat.total || null, action: "chat" });
    }
    bind();
    decorateEdit();
  }

  function drawFleet() {
    if (!W("fleet")) return;
    const cl = state.clients || [];
    const on = cl.filter((c) => c.online).length, off = cl.length - on;
    const pct = cl.length ? Math.round(on / cl.length * 100) : 0;
    card("fleet", "📊", "Fleet status", cl.length
      ? `<div class="home-money"><b>${on}<span style="font-size:14px;color:var(--subtext);font-weight:600"> / ${cl.length}</span></b><small>${esc(t("devices online"))}</small></div>
         <div style="height:8px;border-radius:6px;background:color-mix(in srgb,var(--subtext) 22%,transparent);overflow:hidden;margin:6px 0 8px"><div style="height:100%;width:${pct}%;background:var(--online,#22c55e)"></div></div>
         <div class="home-sub">🟢 ${on} online · ⚪ ${off} offline</div>`
      : empty("🖥️", "No devices yet", "Add a client to see the fleet here."), { action: "clients" });
  }

  // ------------------------------------------------------------ customize
  const bar = body.querySelector("[data-editbar]");
  function drawEditBar() {
    bar.hidden = !editing;
    if (!editing) return;
    const hidden = layout.filter((x) => x.hidden);
    bar.innerHTML = `<span>${esc(t("Drag widgets or use the arrows. Hidden widgets:"))}</span>
      ${hidden.length ? hidden.map((x) => `<button class="btn" data-add="${x.id}">＋ ${WIDGETS[x.id].ic} ${esc(t(WIDGETS[x.id].title))}</button>`).join("") : `<i style="color:var(--subtext)">${esc(t("none"))}</i>`}
      <span style="flex:1"></span>
      <button class="btn" data-reset>${esc(t("Default"))}</button>
      <button class="btn-primary" data-done>✓ ${esc(t("Done"))}</button>`;
    bar.querySelectorAll("[data-add]").forEach((b) => b.onclick = () => { layout.find((x) => x.id === b.dataset.add).hidden = false; commit(); });
    bar.querySelector("[data-reset]").onclick = () => { layout = DEFAULT_LAYOUT.map((x) => ({ ...x })); commit(); };
    bar.querySelector("[data-done]").onclick = () => { editing = false; commit(); };
  }
  function decorateEdit() {
    grid.classList.toggle("home-editing", editing);
    if (!editing) return;
    grid.querySelectorAll(".home-w").forEach((w) => {
      const id = w.dataset.w, it = layout.find((x) => x.id === id);
      w.querySelectorAll(":scope > .home-tools").forEach((x) => x.remove());
      w.draggable = true;
      const tools = document.createElement("div");
      tools.className = "home-tools";
      tools.innerHTML = `<button data-mv="-1" title="${esc(t("Move left"))}">◀</button><button data-mv="1" title="${esc(t("Move right"))}">▶</button>
        <button data-size title="${esc(t("Size"))}">${it.size === "l" ? "▭" : "▢"}</button><button data-hide title="${esc(t("Hide"))}">✕</button>`;
      w.prepend(tools);
      tools.querySelectorAll("[data-mv]").forEach((b) => b.onclick = () => move(id, Number(b.dataset.mv)));
      tools.querySelector("[data-size]").onclick = () => { it.size = it.size === "l" ? "s" : "l"; commit(); };
      tools.querySelector("[data-hide]").onclick = () => { it.hidden = true; commit(); };
      if (w.dataset.dnd) return;
      w.dataset.dnd = "1";
      w.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/plain", id); w.classList.add("home-drag"); });
      w.addEventListener("dragend", () => w.classList.remove("home-drag"));
      w.addEventListener("dragover", (e) => e.preventDefault());
      w.addEventListener("drop", (e) => {
        e.preventDefault();
        const from = e.dataTransfer.getData("text/plain");
        if (!from || from === id) return;
        const a = layout.findIndex((x) => x.id === from), [m] = layout.splice(a, 1);
        layout.splice(layout.findIndex((x) => x.id === id), 0, m);
        commit();
      });
    });
  }
  function move(id, dir) {
    const vis = layout.filter((x) => !x.hidden);
    const i = vis.findIndex((x) => x.id === id), j = i + dir;
    if (j < 0 || j >= vis.length) return;
    const a = layout.indexOf(vis[i]), b = layout.indexOf(vis[j]);
    [layout[a], layout[b]] = [layout[b], layout[a]];
    commit();
  }
  function commit() {
    saveLayout(layout);
    buildGrid();
    drawEditBar();
    drawNotes();
    drawAll();
    if (!data) bind();
    decorateEdit();
  }
  body.querySelector("[data-edit]").addEventListener("click", () => { editing = !editing; commit(); });

  function bind() {
    grid.querySelectorAll("[data-open]").forEach((b) => b.onclick = () => {
      const a = b.dataset.open;
      if (a === "notifycenter") open("notifycenter", { title: t("Notifications"), w: 520, h: 600 });
      else if (a === "clients") window.openRmmApp?.("clients");
      else open(a, { title: t(a) });
    });
    grid.querySelectorAll("[data-retry]").forEach((b) => b.onclick = () => load());
    grid.querySelectorAll("[data-ticket]").forEach((li) => li.onclick = () => open("tickets", { title: t("Tickets"), props: { ticketId: li.dataset.ticket } }));
    grid.querySelectorAll("[data-client]").forEach((li) => li.onclick = () => import("../app/sidebar.js").then((m) => m.selectClientExternal(li.dataset.client)));
    grid.querySelectorAll("[data-chat]").forEach((li) => li.onclick = () => open("chat", { title: t("Chat") }));
    const seen = grid.querySelector("[data-calls-seen]");
    if (seen) seen.onclick = async () => {
      seen.disabled = true;
      try { await fetch(`${BACKEND_URL}/api/calls/missed/seen`, { method: "POST", headers: { Authorization: `Bearer ${getToken() || ""}` } }); load(); }
      catch { seen.disabled = false; }
    };
  }

  async function load() {
    if (loading) return;
    loading = true;
    grid.classList.toggle("home-refreshing", !!data);          // keep data, dim it
    drawNotes();
    try {
      const r = await fetch(`${BACKEND_URL}/api/home`, { headers: { Authorization: `Bearer ${getToken() || ""}` } });
      if (!r.ok) { let m = `${r.status}`; try { m = (await r.json()).detail || m; } catch { /* */ } throw new Error(m); }
      data = await r.json();
      drawAll();
    } catch (e) {
      if (!data) for (const k of ["tickets", "clients", "finance", "calls", "chat"]) {
        sectionState(k, { state: "error", error: e.message }, { tickets: "🎫", clients: "🖥️", finance: "💶", calls: "📞", chat: "💬" }[k],
          { tickets: "My open tickets", clients: "My devices", finance: "Finance", calls: "Missed calls", chat: "Unread messages" }[k]);
      } else window.notify?.(`${t("Refresh failed")}: ${e.message}`, "warn", 4000);
      bind();
    } finally {
      loading = false;
      grid.classList.remove("home-refreshing");
    }
  }

  body.querySelector("[data-refresh]").addEventListener("click", () => load());
  const onNotes = () => { if (!body.isConnected || editing) return; drawNotes(); bind(); };
  window.addEventListener("rmm:notifications-changed", onNotes);
  const timer = setInterval(() => { if (!body.isConnected) { clearInterval(timer); window.removeEventListener("rmm:notifications-changed", onNotes); return; } if (!document.hidden && !editing) load(); }, 60000);
  load();
}
