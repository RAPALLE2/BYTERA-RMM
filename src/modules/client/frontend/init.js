// init.js (Modul "client")
// - profile section "Client app & devices" (+ setting: remote access external / browser / ask)
// - in the client app: open the terminal / remote screen of the agent panel externally (remote.js)
import { registerActionHandler, registerModuleApi, registerClientAction } from "/js/app/modules.js";
import { hasClientPerm } from "/js/app/state.js";
import { renderProfileSection } from "./client.js";
import { actionHandler, clientAppKind, hasPcApp, loadOpenMode, openInPcApp, openAppLink, renderOpenModePref } from "./remote.js";

async function profileSection(host) {
  await renderProfileSection(host);
  const box = document.createElement("div");
  box.style.cssText = "margin:0 0 16px;padding-bottom:12px;border-bottom:1px solid var(--border)";
  host.prepend(box);
  renderOpenModePref(box);
}

export function init() {
  registerModuleApi("client", { renderProfileSection: profileSection });
  registerActionHandler("client", actionHandler);
  if (clientAppKind() || hasPcApp()) setTimeout(loadOpenMode, 1500);
  // Agent panel: RDP / VNC / SSH directly with the PC app (from the normal browser too).
  // If the device is not publicly reachable, the selection offers “via VPN” right away.
  registerClientAction("client", {
    label(client) {
      if (clientAppKind() === "android" || /Android|iPhone|iPad/i.test(navigator.userAgent)) return null;
      if (!["c_screen", "c_terminal_console"].some((p) => hasClientPerm(client.id, p))) return null;
      return "🖥 Open in PC app (RDP/VNC/SSH)";
    },
    onClick(client) { openInPcApp(client); },
  });
  // for the VPN module: activate the tunnel file directly in WireGuard
  registerModuleApi("client", { renderProfileSection: profileSection, openAppLink, clientAppKind, hasPcApp });
}
