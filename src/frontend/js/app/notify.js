import { t } from "./i18n.js";
// notify.js
// ---------
// Shows nice notifications/error messages sliding in from the top.
// Properties (as requested):
//   - rounded window that slides in from the top
//   - box shadow in a colour depending on the priority (info/success/warn/error)
//   - a bar at the bottom edge that shows the hide countdown
//   - X on the right to close at once
//   - hovering over the box pauses the countdown
//
// Usage:  notify("Text", "error")  |  notify("Saved", "success")

const LEVELS = {
  info:    { color: "#4da6ff", icon: "ℹ️" },
  success: { color: "#3ecf8e", icon: "✓" },
  warn:    { color: "#f5a524", icon: "⚠️" },
  error:   { color: "#ff4d6d", icon: "✕" },
};

let container = null;
// Active notifications with a "tag": a new message with the same tag replaces
// the previous one (e.g. "Updating client…" -> "Client updated").
const _tagged = new Map();

function ensureContainer() {
  if (container) return container;
  container = document.createElement("div");
  container.id = "notify-container";
  container.style.cssText = `
    position: fixed; top: 0; left: 50%; transform: translateX(-50%);
    z-index: 5000; display: flex; flex-direction: column; gap: 10px;
    align-items: center; padding-top: 12px; pointer-events: none;
  `;
  document.body.appendChild(container);
  return container;
}

// ---------------------------------------------------------------------------
// Do not disturb (stored per user, synced with the server - persist.js)
//   "off"      -> every notification pops up (default)
//   "flexible" -> only warnings and errors pop up
//   "on"       -> nothing pops up
// Messages are ALWAYS recorded in the notification centre - nothing gets lost.
// ---------------------------------------------------------------------------
const DND_KEY = "rmm_dnd";
export const DND_MODES = ["off", "flexible", "on"];

export function getDnd() {
  try {
    const v = localStorage.getItem(DND_KEY);
    return DND_MODES.includes(v) ? v : "off";
  } catch { return "off"; }
}

export function setDnd(mode) {
  if (!DND_MODES.includes(mode)) mode = "off";
  try { localStorage.setItem(DND_KEY, mode); } catch { /* ignore */ }
  try { import("./persist.js").then((p) => p.syncToServerSoon?.()).catch(() => {}); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent("rmm:dnd", { detail: mode }));
}

// ---------------------------------------------------------------------------
// Silent mode (user menu, top right): mutes ALL sounds of the dashboard -
// ring tone of calls, alarms/timers of the clock, sounds of modules.
// Independent of "do not disturb" (that one is in the notification centre
// and decides which notifications pop up). Stored per user (persist.js).
// Modules ask window.rmmSilent() before playing a sound.
// ---------------------------------------------------------------------------
const SILENT_KEY = "rmm_silent";
export function getSilent() {
  try { return localStorage.getItem(SILENT_KEY) === "1"; } catch { return false; }
}
export function setSilent(on) {
  try { localStorage.setItem(SILENT_KEY, on ? "1" : "0"); } catch { /* ignore */ }
  try { import("./persist.js").then((p) => p.syncToServerSoon?.()).catch(() => {}); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent("rmm:silent", { detail: !!on }));
}
// Sounds (calls, alarms, modules) are muted while "Do not disturb" is fully on.
// The old separate sound switch (rmm_silent) is no longer offered in the UI;
// the user-menu silent mode is now the remote-screen silent mode (app.js).
window.rmmSilent = () => getDnd() === "on";

function _dndBlocks(level, opts) {
  if (opts && opts.force) return false;          // e.g. confirmations the user waits for
  const m = getDnd();
  if (m === "on") return true;
  if (m === "flexible") return !(level === "warn" || level === "error");
  return false;
}

export function notify(message, level = "info", durationMs = 5000, opts = {}) {
  const cfg = LEVELS[level] || LEVELS.info;
  if (_dndBlocks(level, opts)) {
    // Do not disturb: only into the notification centre, no pop-up.
    import("./notifycenter.js").then((nc) => nc.recordNotification(message, level, opts.source || "app")).catch(() => {});
    const tag = opts && opts.tag;
    if (tag && _tagged.has(tag)) { try { _tagged.get(tag)(); } catch {} _tagged.delete(tag); }
    return () => {};
  }
  const root = ensureContainer();

  // Record in the notification centre (dynamic import to
  // avoid cycles). The returned id is used for "mark as
  // read" as soon as the user interacts with the toast.
  let recordId = null;
  let markReadFn = null;
  import("./notifycenter.js").then((nc) => {
    markReadFn = nc.markRead;
    recordId = nc.recordNotification(message, level, opts.source || "app");
  }).catch(() => {});
  const markAsRead = () => { if (recordId && markReadFn) { try { markReadFn(recordId); } catch {} } };

  // Is there already a message with the same tag? -> remove it at once (the new one
  // "updates the situation", e.g. success replaces the running progress box).
  const tag = opts && opts.tag;
  if (tag && _tagged.has(tag)) {
    try { _tagged.get(tag)(); } catch {}
    _tagged.delete(tag);
  }

  const box = document.createElement("div");
  box.style.cssText = `
    pointer-events: auto; position: relative; overflow: hidden;
    min-width: 320px; max-width: 520px;
    background: var(--panel, #131c2b); color: var(--text, #e8eef7);
    border: 1px solid ${cfg.color}55; border-radius: 14px;
    padding: 14px 40px 16px 16px;
    box-shadow: 0 12px 40px ${cfg.color}55, 0 4px 12px rgba(0,0,0,0.4);
    transform: translateY(-120%); opacity: 0;
    transition: transform 0.35s cubic-bezier(0.2,0.8,0.2,1), opacity 0.35s;
    font-size: 14px; line-height: 1.4;
  `;

  box.innerHTML = `
    <div style="display:flex;gap:10px;align-items:flex-start">
      <span style="color:${cfg.color};font-size:16px;flex-shrink:0">${cfg.icon}</span>
      <span style="flex:1">${escapeHtml(message)}</span>
    </div>
    ${opts.action ? `<div style="margin-top:10px;text-align:right">
      <button class="notify-action" style="background:${cfg.color}22;border:1px solid ${cfg.color}66;
        color:var(--text,#e8eef7);border-radius:7px;padding:5px 12px;cursor:pointer;font-size:12.5px">
        ${escapeHtml(opts.action.label)}</button>
    </div>` : ""}
    <button class="notify-close" style="position:absolute;top:10px;right:10px;background:none;
      border:none;color:var(--subtext,#8fa3bd);cursor:pointer;font-size:14px;line-height:1">✕</button>
    <div class="notify-bar" style="position:absolute;bottom:0;left:0;height:3px;width:100%;
      background:${cfg.color};transform-origin:left;transform:scaleX(1)"></div>
  `;

  root.appendChild(box);

  // Slide in (next frame so that the transition applies)
  requestAnimationFrame(() => {
    box.style.transform = "translateY(0)";
    box.style.opacity = "1";
  });

  const bar = box.querySelector(".notify-bar");
  // Control the countdown via requestAnimationFrame (robust: hover pauses, afterwards
  // the bar continues exactly instead of disappearing). Deliberately NO
  // CSS transition on the bar - we set scaleX per frame ourselves.
  let remaining = durationMs;   // remaining time in ms
  let lastTs = null;            // timestamp of the last frame
  let rafId = null;
  let paused = false;
  let closed = false;

  function tick(ts) {
    if (paused || closed) return;
    if (lastTs == null) lastTs = ts;
    remaining -= ts - lastTs;
    lastTs = ts;
    const frac = Math.max(0, remaining / durationMs);
    bar.style.transform = `scaleX(${frac})`;
    if (remaining <= 0) { close(); return; }
    rafId = requestAnimationFrame(tick);
  }

  function startCountdown() {
    if (closed) return;
    lastTs = null;
    paused = false;
    rafId = requestAnimationFrame(tick);
  }

  function pauseCountdown() {
    if (paused || closed) return;
    paused = true;
    if (rafId) cancelAnimationFrame(rafId);
  }

  function resumeCountdown() {
    if (!paused || closed) return;
    lastTs = null;             // reset the time base, otherwise a big "jump"
    paused = false;
    rafId = requestAnimationFrame(tick);
  }

  function close() {
    if (closed) return;
    closed = true;
    if (tag && _tagged.get(tag) === close) _tagged.delete(tag);
    if (rafId) cancelAnimationFrame(rafId);
    box.style.transform = "translateY(-120%)";
    box.style.opacity = "0";
    setTimeout(() => box.remove(), 350);
  }

  // Hover pauses the countdown - and counts as "read" (interaction).
  box.addEventListener("mouseenter", () => { pauseCountdown(); markAsRead(); });
  box.addEventListener("mouseleave", resumeCountdown);
  // Closing with X counts as read too.
  box.querySelector(".notify-close").addEventListener("click", () => { markAsRead(); close(); });
  // Action button (e.g. "Open in audit"): run it and close the box.
  box.querySelector(".notify-action")?.addEventListener("click", () => {
    markAsRead();
    try { opts.action.onClick?.(); } catch {}
    close();
  });
  // Any other interaction (click on the box) -> read.
  box.addEventListener("mousedown", markAsRead);

  if (durationMs > 0) startCountdown();
  if (tag) _tagged.set(tag, close);
  return close;
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text == null ? "" : String(text);
  return div.innerHTML;
}

// Like notify(), but ADDITIONALLY logs errors/warnings in the audit log
// (best effort - if logging fails, the box is still shown).
// Because the entry lands in the audit, the box gets an
// "Open in audit" button next to the ✕, which opens the audit log and briefly
// highlights the entry.
export function notifyError(message, level = "error", context = null, durationMs = 8000) {
  const logged = level === "error" || level === "warn";
  // Must match the backend format (audit_routes.log_client_error):
  const expectedDetails = context ? `[${context}] ${message}` : message;
  const opts = logged ? {
    action: {
      label: t("u_im_audit_offnen"),
      onClick: () => {
        import("./windowmanager.js").then(({ openWindow }) => {
          openWindow({ key: "audit", appId: "audit", title: "Audit-Log", w: 720, h: 520 });
          // Wait briefly until the audit window is rendered and has
          // registered its highlight listener.
          setTimeout(() => window.dispatchEvent(new CustomEvent("audit-highlight", {
            detail: { needle: expectedDetails.slice(0, 120), ts: Date.now() },
          })), 400);
        }).catch(() => {});
      },
    },
  } : {};
  const close = notify(message, level, durationMs, opts);
  if (logged) {
    // dynamic import to avoid cycles
    import("./api.js").then(({ api }) => {
      api.logError(message, level, context).catch(() => { /* never mind */ });
    }).catch(() => {});
  }
  return close;
}
