// clienthover.js
// --------------
// Hover card for clients in the sidebar (tree + favourites): after a short
// delay a card next to the row shows OS, IP, CPU, RAM, disks and the notes of
// the client. Live values come from state.clients[].metrics (socket
// "client:metrics"); offline clients show the last known values (if this
// session saw any) with a hint. Notes are loaded lazily per client and cached
// for a minute (only if the user may see them - errors simply hide the block).
//
// The sidebar is re-rendered often (metrics ticks, favourites, ...), so the
// card is NOT bound to a row element: it uses delegated mouse events on the
// sidebar and remembers only the client id. While it is open it refreshes on
// "metrics-updated".

import { state } from "./state.js";
import { api } from "./api.js";
import { esc, formatBytes, formatUptime } from "./utils.js";
import { displayName, osIcon } from "./deviceicons.js";

const SHOW_DELAY = 450;      // ms until the card appears
const HIDE_DELAY = 180;      // ms grace period (moving into the card keeps it open)
const NOTES_TTL = 60_000;    // notes cache per client

let card = null;
let currentId = null;        // client id of the open card
let anchorRect = null;       // rect of the row the card belongs to
let showTimer = null;
let hideTimer = null;
const notesCache = new Map();   // clientId -> { at, notes|null, loading }
const lastKnown = new Map();    // clientId -> last non-empty metrics (for offline clients)

function m(c) {
  if (c?.metrics) { lastKnown.set(c.id, c.metrics); return { data: c.metrics, stale: false }; }
  const lk = lastKnown.get(c?.id);
  return { data: lk || null, stale: !!lk };
}

function bar(pct) {
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  const col = v >= 90 ? "var(--danger, #ef4444)" : v >= 75 ? "var(--warn, #f59e0b)" : "var(--accent)";
  return `<span class="ch-bar"><span style="width:${v.toFixed(1)}%;background:${col}"></span></span>`;
}

function row(label, valueHtml) {
  return `<div class="ch-row"><span class="ch-k">${esc(label)}</span><span class="ch-v">${valueHtml}</span></div>`;
}

function notesHtml(clientId) {
  const entry = notesCache.get(clientId);
  if (!entry || entry.loading) return `<div class="ch-sec"><div class="ch-h">Notes</div><div class="ch-muted">Loading…</div></div>`;
  if (entry.notes === null) return "";             // no permission / error -> no block
  const visible = entry.notes.filter((n) => n.text && !n.hidden);
  if (!visible.length) return `<div class="ch-sec"><div class="ch-h">Notes</div><div class="ch-muted">No notes</div></div>`;
  const items = visible.slice(0, 3).map((n) => {
    const text = String(n.text).replace(/\s+/g, " ").trim();
    const short = text.length > 140 ? text.slice(0, 137) + "…" : text;
    return `<div class="ch-note">${n.pinned ? "📌 " : ""}${esc(short)}</div>`;
  }).join("");
  const more = visible.length > 3 ? `<div class="ch-muted">+${visible.length - 3} more</div>` : "";
  return `<div class="ch-sec"><div class="ch-h">Notes</div>${items}${more}</div>`;
}

function loadNotes(clientId) {
  const cached = notesCache.get(clientId);
  if (cached && (cached.loading || Date.now() - cached.at < NOTES_TTL)) return;
  notesCache.set(clientId, { at: Date.now(), notes: cached?.notes ?? [], loading: !cached });
  api.getNotes(clientId)
    .then((list) => notesCache.set(clientId, { at: Date.now(), notes: Array.isArray(list) ? list : [], loading: false }))
    .catch(() => notesCache.set(clientId, { at: Date.now(), notes: null, loading: false }))
    .finally(() => { if (currentId === clientId) render(); });
}

function buildHtml(c) {
  const { data, stale } = m(c);
  const os = `${c.platform || ""} ${c.release || ""}`.trim() || "—";
  const ip = c.ip || data?.ip || "—";
  const online = !!c.online;
  let html = `<div class="ch-head">
      <span class="ch-dot" style="background:${online ? "var(--ok, #22c55e)" : "var(--subtext)"}"></span>
      <span class="ch-title">${osIcon(c) ? osIcon(c) + " " : ""}${esc(displayName(c))}</span>
      <span class="ch-state">${online ? "online" : "offline"}</span>
    </div>`;
  if (c.hostname && c.hostname !== displayName(c)) html += `<div class="ch-muted" style="margin:-2px 0 6px">${esc(c.hostname)}</div>`;

  html += `<div class="ch-sec">`;
  html += row("OS", esc(os) + (c.arch ? ` <span class="ch-muted">(${esc(c.arch)})</span>` : ""));
  html += row("IP", `<span class="ch-mono">${esc(ip)}</span>`);
  if (data?.uptime) html += row("Uptime", esc(formatUptime(data.uptime)));
  html += `</div>`;

  if (data) {
    html += `<div class="ch-sec">`;
    const cpuLoad = typeof data.cpuLoad === "number" ? data.cpuLoad : null;
    const cores = data.cpuCores || data.cores;
    const threads = data.cpuThreads || data.threads;
    const cpuSub = [data.cpuModel, cores ? `${cores}C${threads ? "/" + threads + "T" : ""}` : ""].filter(Boolean).join(" · ");
    html += row("CPU", cpuLoad != null ? `${bar(cpuLoad)}<b>${Math.round(cpuLoad)}%</b>` : "—");
    if (cpuSub) html += `<div class="ch-sub">${esc(cpuSub)}</div>`;
    if (data.memTotal) {
      const p = (data.memUsed / data.memTotal) * 100;
      html += row("RAM", `${bar(p)}<b>${Math.round(p)}%</b>`);
      html += `<div class="ch-sub">${esc(formatBytes(data.memUsed || 0))} / ${esc(formatBytes(data.memTotal))}</div>`;
    } else {
      html += row("RAM", "—");
    }
    html += `</div>`;

    const disks = Array.isArray(data.disks) ? data.disks.filter((d) => d && d.total) : [];
    html += `<div class="ch-sec"><div class="ch-h">Disks</div>`;
    if (!disks.length) html += `<div class="ch-muted">—</div>`;
    for (const d of disks.slice(0, 6)) {
      const p = (d.used / d.total) * 100;
      const label = d.mountpoint || d.device || "Disk";
      html += row(label, `${bar(p)}<b>${Math.round(p)}%</b>`);
      html += `<div class="ch-sub">${esc(formatBytes(d.used || 0))} / ${esc(formatBytes(d.total))}</div>`;
    }
    if (disks.length > 6) html += `<div class="ch-muted">+${disks.length - 6} more</div>`;
    html += `</div>`;
    if (stale) html += `<div class="ch-muted ch-stale">Last known values (client offline)</div>`;
  } else {
    html += `<div class="ch-sec ch-muted">No live data (client offline)</div>`;
  }

  html += notesHtml(c.id);
  return html;
}

function ensureCard() {
  if (card) return card;
  card = document.createElement("div");
  card.className = "client-hovercard";
  card.setAttribute("role", "tooltip");
  card.addEventListener("mouseenter", () => clearTimeout(hideTimer));
  card.addEventListener("mouseleave", () => scheduleHide());
  document.body.appendChild(card);
  return card;
}

function position() {
  if (!card || !anchorRect) return;
  const pad = 10;
  const r = card.getBoundingClientRect();
  let left = anchorRect.right + pad;
  if (left + r.width > window.innerWidth - 8) left = Math.max(8, anchorRect.left - r.width - pad);
  let top = anchorRect.top - 6;
  if (top + r.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - r.height - 8);
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}

function render() {
  if (!currentId) return;
  const c = (state.clients || []).find((x) => x.id === currentId);
  if (!c) { hide(); return; }
  ensureCard().innerHTML = buildHtml(c);
  card.style.display = "block";
  position();
}

function show(clientId, rect) {
  currentId = clientId;
  anchorRect = rect;
  loadNotes(clientId);
  render();
}

function hide() {
  clearTimeout(showTimer);
  currentId = null;
  if (card) card.style.display = "none";
}

function scheduleHide() {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(hide, HIDE_DELAY);
}

function clientIdOf(row) {
  if (!row) return null;
  if (row.dataset.selectClient) return row.dataset.selectClient;
  const fs = row.dataset.favSelect || "";
  return fs.startsWith("client:") ? fs.slice(7) : null;
}

const ROW_SEL = ".tree-row[data-select-client], .tree-row[data-fav-select^='client:']";

export function initClientHover() {
  if (window.__clientHoverBound) return;
  window.__clientHoverBound = true;
  // Remember last known metrics for every client (also those never hovered),
  // so an offline client still shows its last values.
  window.addEventListener("metrics-updated", (e) => {
    const id = e.detail?.id;
    const c = id && (state.clients || []).find((x) => x.id === id);
    if (c?.metrics) lastKnown.set(id, c.metrics);
    if (id && id === currentId && card?.style.display === "block") render();
  });

  document.addEventListener("mouseover", (e) => {
    const rowEl = e.target.closest?.(ROW_SEL);
    if (!rowEl || !rowEl.closest("#sidebar-tree, #sidebar-fav-list")) return;
    const id = clientIdOf(rowEl);
    if (!id) return;
    clearTimeout(hideTimer);
    if (id === currentId && card?.style.display === "block") { anchorRect = rowEl.getBoundingClientRect(); return; }
    clearTimeout(showTimer);
    const rect = rowEl.getBoundingClientRect();
    // Already open for another client -> switch immediately (no delay again).
    if (currentId && card?.style.display === "block") { show(id, rect); return; }
    showTimer = setTimeout(() => show(id, rowEl.isConnected ? rowEl.getBoundingClientRect() : rect), SHOW_DELAY);
  });
  document.addEventListener("mouseout", (e) => {
    const rowEl = e.target.closest?.(ROW_SEL);
    if (!rowEl) return;
    // still inside the same row (moving between child elements)?
    if (e.relatedTarget && rowEl.contains(e.relatedTarget)) return;
    // into another client row -> mouseover handles the switch
    if (e.relatedTarget?.closest?.(ROW_SEL)) return;
    if (e.relatedTarget && card && card.contains(e.relatedTarget)) return;
    clearTimeout(showTimer);
    scheduleHide();
  });
  // Never leave the card hanging: clicks, drags, scrolling, window changes.
  const hardHide = (e) => { if (card && e?.target && card.contains(e.target)) return; hide(); };
  document.addEventListener("mousedown", hardHide, true);
  document.addEventListener("dragstart", hardHide, true);
  document.addEventListener("scroll", (e) => { if (!card?.contains(e.target)) hide(); }, true);
  window.addEventListener("blur", hide);
  window.addEventListener("resize", hide);
}
