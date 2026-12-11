// init.js (Modul "winadmin") - Windows: Registry-Editor + Windows-Updates
// --------------------------------------------------------------------------
// Adds two panel actions for WINDOWS machines. Both open a
// REAL WINDOW (window manager: move, minimize, taskbar, several
// clients at the same time) instead of a popup:
//   🗝️ Registry          (right c_registry)               -> app "winadmin-registry"
//   ⬇️ Windows updates   (right c_win_update/c_patch_view) -> app "winadmin-updates"
//                         automation off/on + patching of the client (module patching)
// The windows themselves live in windows.js.

import { registerClientAction } from "/js/app/modules.js";
import { hasClientPerm } from "/js/app/state.js";
import { openWindow } from "/js/app/windowmanager.js";

const isWin = (c) => (c.platform || "").toLowerCase().includes("win");

function open(appId, client, title, w, h) {
  openWindow({ key: `${appId}-${client.id}`, appId, title: `${title} – ${client.hostname || client.id}`,
               props: { clientId: client.id, clientName: client.hostname || client.id },
               w, h, clientColor: client.color });
}

export function init() {
  registerClientAction("winadmin", {
    label(client) {
      if (!isWin(client) || !client.online) return null;
      if (!hasClientPerm(client.id, "c_registry")) return null;
      return "🗝️ Registry";
    },
    onClick(client) { open("winadmin-registry", client, "🗝️ Registry", 860, 620); },
  });
  registerClientAction("winadmin", {
    label(client) {
      if (!isWin(client)) return null;
      if (!hasClientPerm(client.id, "c_win_update") && !hasClientPerm(client.id, "c_patch_view")) return null;
      return "⬇️ Windows-Updates";
    },
    onClick(client) { open("winadmin-updates", client, "⬇️ Windows-Updates", 820, 640); },
  });
}
