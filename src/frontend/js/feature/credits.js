// feature/credits.js
// ------------------
// Settings -> "About & credits": who made BYTERA RMM, links to the developer
// (GitHub, Discord, website, licence), versions and the open-source components
// that ship with BYTERA or that it installs. Visible for everybody who can open
// the settings (no permission needed).
//
// Look: a dark hero card; ALL links are white and never underlined (only the
// card/row highlights on hover) - same in light and dark themes.

import { api } from "../app/api.js";
import { esc } from "../app/utils.js";
import { t } from "../app/i18n.js";

const LINKS = [
  { icon: "🐙", label: "GitHub", get sub() { return t("Source code, releases, issues"); }, url: "https://github.com/RAPALLE2/BYTERA-RMM" },
  { icon: "💬", label: "Discord", get sub() { return t("Community, support & ideas"); }, url: "https://dc.rapalle.net" },
  { icon: "🌐", label: "Website", sub: "rapalle.net", url: "https://rapalle.net" },
  { icon: "📄", get label() { return t("License"); }, sub: "MIT · © 2026 Rapalle", url: "https://github.com/RAPALLE2/BYTERA-RMM/blob/main/LICENSE" },
];

// [name, used for, licence, homepage, group]
const THIRD_PARTY = [
  ["xterm.js", "Terminal in the browser", "MIT", "https://xtermjs.org", "Frontend"],
  ["Socket.IO", "Live connection browser ↔ backend", "MIT", "https://socket.io", "Frontend"],
  ["Apache Guacamole (common-js)", "RDP / VNC / SSH in the browser", "Apache-2.0", "https://guacamole.apache.org", "Frontend"],
  ["Scramjet", "Built-in web browser", "MIT", "https://github.com/MercuryWorkshop/scramjet", "Frontend"],
  ["bare-mux · epoxy-transport", "Transport of the web browser", "MIT", "https://github.com/MercuryWorkshop", "Frontend"],
  ["FastAPI", "Backend web framework", "MIT", "https://fastapi.tiangolo.com", "Backend"],
  ["Uvicorn", "ASGI server", "BSD-3-Clause", "https://www.uvicorn.org", "Backend"],
  ["python-socketio", "Socket.IO server", "MIT", "https://github.com/miguelgrinberg/python-socketio", "Backend"],
  ["cryptography", "Encryption (end to end, keys)", "Apache-2.0 / BSD", "https://cryptography.io", "Backend"],
  ["pykeepass", "KeePass import/export (passwords)", "GPL-3.0", "https://github.com/libkeepass/pykeepass", "Modules"],
  ["WireGuard", "VPN module", "GPL-2.0 / MIT", "https://www.wireguard.com", "Modules"],
  ["cloudflared", "Cloudflare tunnel module", "Apache-2.0", "https://github.com/cloudflare/cloudflared", "Modules"],
  ["restic", "Backups", "BSD-2-Clause", "https://restic.net", "Modules"],
  ["Virtual Display Driver", "Headless screen (Windows)", "MIT", "https://github.com/VirtualDrivers/Virtual-Display-Driver", "Modules"],
  ["X.Org dummy driver", "Headless screen (Linux)", "MIT/X11", "https://gitlab.freedesktop.org/xorg/driver/xf86-video-dummy", "Modules"],
];

export function renderCreditsTab(root) {
  const groups = [...new Set(THIRD_PARTY.map((x) => x[4]))];
  root.innerHTML = `
    <div class="settings-section credits">
      <div class="cr-hero">
        <div class="cr-logo">BYTR</div>
        <div class="cr-head">
          <div class="cr-title">BYTERA <span>RMM</span></div>
          <div class="cr-sub">${esc(t("Made by"))} <b>Rapalle</b> · ${esc(t("created"))} 03.07.2026</div>
          <div class="cr-ver" id="cr-ver">…</div>
        </div>
        <div class="cr-links">
          ${LINKS.map((l) => `
            <a class="cr-link" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer" title="${esc(l.url)}">
              <span class="cr-ic">${l.icon}</span>
              <span class="cr-txt"><b>${esc(l.label)}</b><small>${esc(l.sub)}</small></span>
              <span class="cr-go">↗</span>
            </a>`).join("")}
        </div>
        <p class="cr-note">${esc(t("Questions, bugs or ideas: write on Discord or open an issue on GitHub – that reaches the developer directly."))}</p>
      </div>

      <h3>${esc(t("Open-source components"))}</h3>
      ${groups.map((g) => `
        <div class="cr-group">${esc(t(g))}</div>
        <div class="cr-list">
          ${THIRD_PARTY.filter((x) => x[4] === g).map(([n, what, lic, url]) => `
            <a class="cr-row" href="${esc(url)}" target="_blank" rel="noopener noreferrer" title="${esc(url)}">
              <span class="cr-name">${esc(n)}</span><span class="cr-what">${esc(t(what))}</span><span class="cr-lic">${esc(lic)}</span>
            </a>`).join("")}
        </div>`).join("")}
      <p class="cr-foot">${esc(t("BYTERA RMM is a personal project, provided “as is” without warranty – see README and LICENSE. Parts of it were written with the help of AI."))}</p>
    </div>`;

  api.getVersions().then((v) => {
    const el = root.querySelector("#cr-ver");
    if (el) el.textContent = `Backend ${v.backend || "—"} · Agent ${v.agent || "—"}`;
  }).catch(() => { const el = root.querySelector("#cr-ver"); if (el) el.textContent = ""; });
}
