// socket.js
// ---------
// Connects to the "/dashboard" namespace of the backend to get live updates
// (client online/offline, new metrics) without constantly polling the REST API.
// The library "io()" comes from the <script> tag in
// index.html (CDN), so it is already globally available when this file runs.

import { BACKEND_URL } from "./config.js";
import { t } from "./i18n.js";

export const dashboardSocket = io(`${BACKEND_URL}/dashboard`, {
  autoConnect: true,
  reconnection: true,
});

// --- auto reload after a backend restart ---------------------------------
// On CONNECT the backend sends its BOOT_ID (random per process start)
// via the socket ("boot:id"). We remember the first ID; if a DIFFERENT ID comes
// after an automatic reconnect, the backend was restarted
// (new code/deploy) -> reload the page. No polling needed any more.
let _knownBootId = null;

// --- server notifications (e.g. uptime monitor) ---------------------
// The backend can send a "normal" in-app notification to all
// dashboards at any time. Shown as a toast via notify.js.
dashboardSocket.on("notify", ({ message, level }) => {
  // source "webhook": these messages come from the server (uptime monitor,
  // webhook events) and are marked accordingly in the notification
  // centre.
  if (window.notify && message) window.notify(message, level || "info", 8000, { source: "webhook" });
});

// --- always the newest frontend (backend/app/buildid.py) ------------------
// index.html carries the build ID of the server (window.__rmmBuild) and loads
// every module via versioned URLs. If the server reports a different build -
// after an update, a hotfix ZIP, a module change or a backend restart - the
// page clears every cache it can reach and reloads, so nobody keeps working
// with old files.
let _knownBuild = (typeof window !== "undefined" && window.__rmmBuild) || null;
let _reloading = false;

export async function freshReload(reason = "update") {
  if (_reloading) return;
  _reloading = true;
  try {
    window.notify?.(t("Update installed - the web console reloads in a moment."), "info", 4000);
  } catch { /* ignore */ }
  const jobs = [];
  try {
    if (window.caches?.keys) jobs.push(caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k)))));
  } catch { /* ignore */ }
  try {
    // Service workers (internal browser) only fetch their new script - no
    // unregister, otherwise open browser tabs would lose their proxy.
    if (navigator.serviceWorker?.getRegistrations) {
      jobs.push(navigator.serviceWorker.getRegistrations().then((rs) => Promise.all(rs.map((r) => r.update().catch(() => {})))));
    }
  } catch { /* ignore */ }
  try { localStorage.removeItem("rmm_lang_cache"); localStorage.removeItem("rmm_phrase_cache"); } catch { /* ignore */ }
  console.info(`[build] ${reason} - clearing caches and reloading.`);
  await Promise.race([Promise.allSettled(jobs), new Promise((r) => setTimeout(r, 2500))]);
  setTimeout(() => location.reload(), 1200);
}

function _checkBuild(build) {
  if (!build) return false;
  if (_knownBuild === null) { _knownBuild = build; return false; }
  if (build !== _knownBuild) { freshReload("new frontend build " + build); return true; }
  return false;
}

dashboardSocket.on("boot:id", ({ boot_id, build }) => {
  if (_checkBuild(build)) return;
  if (!boot_id) return;
  if (_knownBootId === null) {
    _knownBootId = boot_id;             // first connection: only remember
  } else if (boot_id !== _knownBootId) {
    freshReload("backend restarted");
  }
});

dashboardSocket.on("frontend:build", ({ build } = {}) => { _checkBuild(build); });

// --- relay closed automatically (expiry reached) -----------------
// If the backend closes an explorer relay automatically (relay_expires_at),
// it sends a "relay-changed" event. We mirror that to the same
// window event that the relay app and the relay tab in the file explorer
// already listen to - so both views update at once.
dashboardSocket.on("relay-changed", (detail = {}) => {
  try {
    window.dispatchEvent(new CustomEvent("relay-changed", { detail }));
  } catch {}
  if (detail && detail.auto && window.notify) {
    window.notify(t("u_ein_explorer_relay_wurde_automatis"),
      "info", 6000, { source: "webhook" });
  }
});

// --- silent mode used up -------------------------------------------
// The one-time remote screen silent mode was used at the start of a session
// and disabled again on the server. Mirror it to the window event
// so that the toggle in the profile (if open) goes OFF again at once.
dashboardSocket.on("silent-screen:consumed", (detail = {}) => {
  try {
    window.dispatchEvent(new CustomEvent("silent-screen-consumed", { detail }));
  } catch {}
});
