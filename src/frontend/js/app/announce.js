// announce.js
// -----------
// Shows announcements of admins to the signed-in user (router/announce_routes.py):
//   "banner" -> popup at the top (below the header) with an X. It closes by
//               itself after N seconds - but NOT while the mouse is on it.
//   "modal"  -> big popup in the middle with an OK button (must be confirmed).
// Level info / success / warn / error = colour + icon (never colour alone).
// OK / X marks it as read on the server -> every user sees it once.

import { linkify } from "./links.js";
import { getToken } from "./api.js";
import { BACKEND_URL } from "./config.js";
import { esc } from "./utils.js";
import { t } from "./i18n.js";

const LV = {
  info:    { ic: "ℹ️", col: "var(--accent, #38bdf8)", label: "Information" },
  success: { ic: "✅", col: "var(--success, #22c55e)", label: "Success" },
  warn:    { ic: "⚠️", col: "var(--warn, #f59e0b)", label: "Warning" },
  error:   { ic: "⛔", col: "var(--danger, #ef4444)", label: "Error" },
};
const shown = new Set();
let queue = [];
let modalOpen = false;

async function aj(path, method = "GET") {
  const r = await fetch(`${BACKEND_URL}/api/announcements${path}`, { method, headers: { Authorization: `Bearer ${getToken() || ""}` } });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

const markRead = (a) => (a._preview ? Promise.resolve() : aj(`/${encodeURIComponent(a.id)}/read`, "POST").catch(() => {}));

function bannerHost() {
  let h = document.getElementById("rmm-announce-banners");
  if (!h) {
    h = document.createElement("div");
    h.id = "rmm-announce-banners";
    h.style.cssText = "position:fixed;top:58px;left:50%;transform:translateX(-50%);z-index:13000;display:flex;flex-direction:column;gap:8px;width:min(620px,calc(100vw - 24px));pointer-events:none";
    document.body.appendChild(h);
  }
  return h;
}

function showBanner(a) {
  const lv = LV[a.level] || LV.info;
  const el = document.createElement("div");
  el.setAttribute("role", "status");
  el.style.cssText = `pointer-events:auto;display:flex;gap:12px;align-items:flex-start;padding:12px 14px;border-radius:12px;
    background:var(--panel);color:var(--text);border:1px solid var(--border);border-left:5px solid ${lv.col};
    box-shadow:0 12px 34px rgba(0,0,0,.35);animation:rmm-ann-in .18s ease-out`;
  el.innerHTML = `<div style="font-size:20px;line-height:1">${lv.ic}</div>
    <div style="flex:1;min-width:0">
      <div style="font-weight:700;margin-bottom:2px">${esc(a.title || t(lv.label))}</div>
      <div style="font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere">${linkify(a.message)}</div>
      <div style="font-size:11px;color:var(--subtext);margin-top:6px">— ${esc(a.created_by || "")}</div>
    </div>
    <button type="button" aria-label="${esc(t("Close"))}" title="${esc(t("Close"))}" style="background:none;border:0;color:var(--subtext);font-size:18px;cursor:pointer;line-height:1;padding:0 2px">✕</button>
    <div data-bar style="position:absolute;left:0;bottom:0;height:3px;background:${lv.col};opacity:.6;border-radius:0 0 0 12px"></div>`;
  el.style.position = "relative";
  bannerHost().appendChild(el);
  const close = () => { el.remove(); markRead(a); };
  el.querySelector("button").addEventListener("click", close);
  // auto close after N s - paused while hovered
  const total = Math.max(4, a.banner_seconds || 12) * 1000;
  let left = total, last = Date.now(), hover = false;
  const bar = el.querySelector("[data-bar]");
  el.addEventListener("mouseenter", () => { hover = true; });
  el.addEventListener("mouseleave", () => { hover = false; last = Date.now(); });
  const tick = () => {
    if (!el.isConnected) return;
    const now = Date.now();
    if (!hover) left -= now - last;
    last = now;
    bar.style.width = `${Math.max(0, left / total) * 100}%`;
    if (left <= 0) return close();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function showModal(a) {
  if (!a._preview) modalOpen = true;
  const lv = LV[a.level] || LV.info;
  const ov = document.createElement("div");
  ov.className = "ui-modal-backdrop";
  ov.style.cssText = "position:fixed;inset:0;z-index:13500;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px";
  ov.innerHTML = `<div role="alertdialog" aria-modal="true" style="width:min(560px,100%);background:var(--panel);color:var(--text);border-radius:16px;
      border:1px solid var(--border);border-top:6px solid ${lv.col};box-shadow:0 24px 60px rgba(0,0,0,.5);padding:22px 22px 18px">
    <div style="display:flex;gap:14px;align-items:flex-start">
      <div style="font-size:34px;line-height:1">${lv.ic}</div>
      <div style="flex:1;min-width:0">
        <div style="font-size:19px;font-weight:800;margin-bottom:6px">${esc(a.title || t(lv.label))}</div>
        <div style="font-size:14px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere">${linkify(a.message)}</div>
        <div style="font-size:12px;color:var(--subtext);margin-top:10px">— ${esc(a.created_by || "")} · ${esc(new Date((a.created_at || 0) * 1000).toLocaleString())}</div>
      </div>
    </div>
    <div style="display:flex;justify-content:flex-end;margin-top:18px"><button class="btn-primary" data-ok style="min-width:110px">OK</button></div>
  </div>`;
  document.body.appendChild(ov);
  const ok = ov.querySelector("[data-ok]");
  ok.focus();
  ok.addEventListener("click", () => { ov.remove(); markRead(a); if (!a._preview) { modalOpen = false; next(); } });
}

function next() {
  // banners right away, popups one after the other
  queue = queue.filter((a) => { if (a.display !== "modal") { showBanner(a); return false; } return true; });
  if (!modalOpen && queue.length) showModal(queue.shift());
}

/** Show without saving (preview in the composer). */
export function previewAnnouncement(a) {
  const fake = { ...a, id: a.id };
  if (fake.display === "modal") {
    showModalPreview(fake);
  } else showBannerPreview(fake);
}
function showBannerPreview(a) { showBanner({ ...a, _preview: true }); }
function showModalPreview(a) { showModal({ ...a, _preview: true }); }

export async function checkAnnouncements() {
  if (!getToken()) return;
  try {
    const { announcements } = await aj("/active");
    for (const a of announcements || []) {
      if (shown.has(a.id)) continue;
      shown.add(a.id);
      queue.push(a);
    }
    next();
  } catch { /* offline / old backend */ }
}

export function initAnnouncements(socket) {
  if (!document.getElementById("rmm-ann-css")) {
    const st = document.createElement("style");
    st.id = "rmm-ann-css";
    st.textContent = "@keyframes rmm-ann-in{from{opacity:0;transform:translateY(-8px)}to{opacity:1;transform:none}}";
    document.head.appendChild(st);
  }
  socket?.on?.("announce:changed", () => checkAnnouncements());
  socket?.on?.("connect", () => checkAnnouncements());
  checkAnnouncements();
}
