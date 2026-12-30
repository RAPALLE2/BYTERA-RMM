// notifycenter.js
// ---------------
// Notification centre: collects ALL notifications (toasts from
// notify.js AND server/webhook messages via the socket) in localStorage
// and shows them in an own window (reachable via the user menu).
//
// Behaviour (as requested):
//   - Toast at the top centre hovered or closed/interacted -> read.
//   - Window: switch "Only new" / "Show all".
//     "Show all" also shows the ones already read; read entries
//     have a delete option, plus "Delete all read".
//   - Buttons "Mark as read" (per entry) and "Mark all as read".
//   - Dot on the user menu button while unread messages exist -
//     colour by the most severe unread level (red=error, orange=warn,
//     blue=info, green=success).

import { esc, uiConfirm } from "./utils.js";
import { t } from "./i18n.js";

const STORE_KEY = "rmm_notifications";
const MAX_ENTRIES = 300;

const LEVEL_COLORS = {
  error: "#ff4d6d", warn: "#f5a524", info: "#4da6ff", success: "#3ecf8e",
};
// Severity order for the dot colour (the most severe unread one wins).
const SEVERITY = ["error", "warn", "info", "success"];

let _uid = 0;

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
function save(list) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(list.slice(0, MAX_ENTRIES))); } catch {}
  emitChanged();
}
function emitChanged() {
  window.dispatchEvent(new CustomEvent("rmm:notifications-changed"));
}

// Take up a new notification. Returns the id (so that the toast can
// mark it as read on hover/close).
export function recordNotification(message, level = "info", source = "app") {
  const list = load();
  const id = `n-${Date.now().toString(36)}-${(_uid++).toString(36)}`;
  list.unshift({
    id, ts: Date.now(),
    level: LEVEL_COLORS[level] ? level : "info",
    message: String(message == null ? "" : message),
    source, read: false,
  });
  save(list);
  return id;
}

/** All stored notifications (newest first) - e.g. for the personal home. */
export function listNotifications() { return load(); }

export function markRead(id) {
  const list = load();
  const n = list.find((x) => x.id === id);
  if (n && !n.read) { n.read = true; save(list); }
}
export function markAllRead() {
  const list = load();
  let changed = false;
  for (const n of list) { if (!n.read) { n.read = true; changed = true; } }
  if (changed) save(list);
}
export function deleteNotification(id) {
  save(load().filter((x) => x.id !== id));
}
export function deleteAllRead() {
  save(load().filter((x) => !x.read));
}

// For the dot on the user menu button: count + most severe unread level.
export function unreadInfo() {
  const unread = load().filter((x) => !x.read);
  if (!unread.length) return { count: 0, level: null, color: null };
  let level = "success";
  for (const n of unread) {
    if (SEVERITY.indexOf(n.level) < SEVERITY.indexOf(level)) level = n.level;
  }
  return { count: unread.length, level, color: LEVEL_COLORS[level] };
}

// Maintain the dot element on the user menu button (and optionally further targets).
// Called once by app.js; updates itself on every change.
export function attachUnreadDot(targetEl) {
  if (!targetEl) return;
  let dot = targetEl.querySelector(".notify-unread-dot");
  if (!dot) {
    dot = document.createElement("span");
    dot.className = "notify-unread-dot";
    dot.style.cssText = `display:none;width:9px;height:9px;border-radius:50%;
      margin-left:6px;vertical-align:middle;box-shadow:0 0 6px currentColor;`;
    targetEl.appendChild(dot);
  }
  const update = () => {
    const info = unreadInfo();
    if (info.count > 0) {
      dot.style.display = "inline-block";
      dot.style.background = info.color;
      dot.style.color = info.color;
      dot.title = `${info.count} new notification(s)`;
    } else {
      dot.style.display = "none";
    }
  };
  window.addEventListener("rmm:notifications-changed", update);
  update();
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleDateString() + " " + d.toLocaleTimeString();
}

// ------------------------------------------------------------------
// Window "Notifications" (appId: notifycenter)
//
// IMPORTANT: the whole list is NEVER rebuilt. Every change (read,
// deleted, new message) is only applied to the affected row via reconcile
// - the scroll position and everything around it stay exactly as they are.
// ------------------------------------------------------------------
export function renderNotifyCenter(body, win) {
  let showAll = false;   // false = only new, true = show all

  // ----- build the skeleton ONCE (header + list container) -----
  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div style="display:flex;gap:8px;align-items:center;padding:10px 12px;border-bottom:1px solid var(--border);flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer" title="${t("u_ja_alle_meldungen_auch_gelesene_mi")}">
          <input type="checkbox" id="nc-showall" />
          Show all <span id="nc-showall-state" style="color:var(--subtext)">(no)</span>
        </label>
        <span id="nc-counts" style="font-size:11px;color:var(--subtext)"></span>
        <span style="flex:1"></span>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px" title="${t("Do not disturb: which notifications pop up. Everything still lands here in the notification centre.")}">
          🔕 <select id="nc-dnd" class="input" style="padding:2px 6px;font-size:12px">
            <option value="off">${t("Do not disturb: off")}</option>
            <option value="flexible">${t("Only warnings & errors")}</option>
            <option value="on">${t("Do not disturb: on")}</option>
          </select>
        </label>
        <button class="btn" id="nc-markall">✓ Mark all as read</button>
        <button class="btn btn-danger" id="nc-delread" style="display:none">🗑 ${t("nc_clear_read")}</button>
      </div>
      <div id="nc-list" style="flex:1;overflow:auto;padding:8px 10px;display:flex;flex-direction:column;gap:8px"></div>
      <div id="nc-empty" style="display:none;color:var(--subtext);font-size:13px;padding:14px;text-align:center"></div>
    </div>
  `;
  const dndSel = body.querySelector("#nc-dnd");
  if (dndSel) {
    import("./notify.js").then((n) => {
      dndSel.value = n.getDnd();
      dndSel.addEventListener("change", () => n.setDnd(dndSel.value));
      window.addEventListener("rmm:dnd", (e) => { if (dndSel.isConnected) dndSel.value = e.detail; });
    }).catch(() => {});
  }
  const listEl = body.querySelector("#nc-list");
  const emptyEl = body.querySelector("#nc-empty");
  const countsEl = body.querySelector("#nc-counts");
  const markAllBtn = body.querySelector("#nc-markall");
  const delReadBtn = body.querySelector("#nc-delread");
  const showAllChk = body.querySelector("#nc-showall");
  const showAllState = body.querySelector("#nc-showall-state");

  function buildRow(n) {
    const color = LEVEL_COLORS[n.level] || LEVEL_COLORS.info;
    const row = document.createElement("div");
    row.className = "panel";
    row.dataset.nid = n.id;
    row.dataset.read = n.read ? "1" : "0";
    row.style.cssText = `display:flex;gap:10px;align-items:flex-start;padding:10px 12px;
      border-left:3px solid ${color};${n.read ? "opacity:0.65" : ""}`;
    row.innerHTML = `
      <span style="width:9px;height:9px;border-radius:50%;background:${color};margin-top:4px;flex-shrink:0;${n.read ? "opacity:0.4" : `box-shadow:0 0 6px ${color}`}"></span>
      <div style="flex:1;min-width:0">
        <div style="font-size:13px;white-space:pre-wrap;word-break:break-word">${esc(n.message)}</div>
        <div style="font-size:11px;color:var(--subtext);margin-top:3px">
          ${fmtTime(n.ts)} · ${esc(n.level)} · ${n.source === "webhook" ? "Server/Webhook" : "App"} ${n.read ? "· read" : ""}
        </div>
      </div>
      <div style="display:flex;gap:4px;flex-shrink:0">
        ${!n.read ? `<button class="btn btn-sm" data-read="${n.id}" title="Mark as read">✓</button>` : ""}
        ${n.read ? `<button class="btn btn-danger btn-sm" data-del="${n.id}" title="${t("delete")}">🗑</button>` : ""}
      </div>
    `;
    row.querySelector("[data-read]")?.addEventListener("click", () => markRead(n.id));
    row.querySelector("[data-del]")?.addEventListener("click", () => deleteNotification(n.id));
    return row;
  }

  // ----- reconcile: only insert/replace/remove the affected rows -----
  function reconcile() {
    const list = load();
    const shown = showAll ? list : list.filter((n) => !n.read);
    const unread = list.filter((n) => !n.read).length;

    // Update the header values in place (no rebuild).
    countsEl.textContent = `${unread} new · ${list.length} total`;
    markAllBtn.disabled = unread === 0;
    delReadBtn.style.display = showAll ? "" : "none";
    showAllState.textContent = showAll ? "(yes)" : "(no)";
    showAllChk.checked = showAll;

    const wantIds = shown.map((n) => n.id);
    const wantSet = new Set(wantIds);

    // 1) Remove rows that are no longer shown (deleted or
    //    just read in "only new" mode).
    for (const row of [...listEl.children]) {
      if (!wantSet.has(row.dataset.nid)) row.remove();
    }
    // 2) Insert/update rows - order = data order.
    shown.forEach((n, idx) => {
      const existing = listEl.querySelector(`[data-nid="${n.id}"]`);
      const refNode = listEl.children[idx] || null;
      if (!existing) {
        listEl.insertBefore(buildRow(n), refNode);
      } else {
        // Only replace when the read state changed.
        if (existing.dataset.read !== (n.read ? "1" : "0")) {
          listEl.replaceChild(buildRow(n), existing);
        } else if (existing !== refNode) {
          listEl.insertBefore(existing, refNode);
        }
      }
    });

    emptyEl.style.display = shown.length ? "none" : "";
    emptyEl.textContent = showAll ? "No notifications." : "No new notifications. 🎉";
  }

  showAllChk.addEventListener("change", () => { showAll = showAllChk.checked; reconcile(); });
  markAllBtn.addEventListener("click", () => { markAllRead(); });
  delReadBtn.addEventListener("click", async () => {
    const ok = await uiConfirm(t("u_alle_gelesenen_benachrichtigungen_"), {
      okText: t("delete"), danger: true });
    if (ok) deleteAllRead();
  });

  // Every data change (new toast, read, deleted) -> reconcile.
  // The scroll position is kept because the list container is never
  // rebuilt - only the affected rows change.
  const onChanged = () => {
    if (!document.body.contains(body)) {
      window.removeEventListener("rmm:notifications-changed", onChanged);
      return;
    }
    reconcile();
  };
  window.addEventListener("rmm:notifications-changed", onChanged);

  reconcile();
}
