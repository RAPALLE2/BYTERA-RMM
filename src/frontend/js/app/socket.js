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

dashboardSocket.on("boot:id", ({ boot_id }) => {
  if (!boot_id) return;
  if (_knownBootId === null) {
    _knownBootId = boot_id;             // first connection: only remember
  } else if (boot_id !== _knownBootId) {
    console.info("[boot] Backend restarted - reloading the web console.");
    location.reload();
  }
});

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
