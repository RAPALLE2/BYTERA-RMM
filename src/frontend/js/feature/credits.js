// feature/credits.js
// ------------------
// Settings -> "About & credits": who made BYTERA RMM, direct links to the
// developer (GitHub, Discord, website), versions, licence and the open-source
// libraries that ship with the frontend/backend.
// Visible for everyone who can open the settings (no permission needed).

import { api } from "../app/api.js";
import { esc } from "../app/utils.js";

const LINKS = [
  { icon: "🐙", label: "GitHub", sub: "RAPALLE2/BYTERA-RMM – source code, releases, issues", url: "https://github.com/RAPALLE2/BYTERA-RMM" },
  { icon: "💬", label: "Discord", sub: "Community, support & feature requests", url: "https://dc.rapalle.net" },
  { icon: "🌐", label: "Website", sub: "rapalle.net", url: "https://rapalle.net" },
  { icon: "📄", label: "License", sub: "MIT – © 2026 RAPALLE2", url: "https://github.com/RAPALLE2/BYTERA-RMM/blob/main/LICENSE" },
];

// Open-source components that are part of BYTERA (frontend vendor folder +
// the main backend packages). Name, purpose, licence, homepage.
const THIRD_PARTY = [
  ["xterm.js", "Terminal emulator", "MIT", "https://xtermjs.org"],
  ["Socket.IO", "Live connection browser ↔ backend", "MIT", "https://socket.io"],
  ["Apache Guacamole (common-js)", "RDP/VNC/SSH in the browser", "Apache-2.0", "https://guacamole.apache.org"],
  ["Scramjet", "Web browser module (proxy)", "MIT", "https://github.com/MercuryWorkshop/scramjet"],
  ["bare-mux / epoxy-transport", "Transport for the browser module", "MIT / MIT", "https://github.com/MercuryWorkshop"],
  ["FastAPI", "Backend web framework", "MIT", "https://fastapi.tiangolo.com"],
  ["Uvicorn", "ASGI server", "BSD-3-Clause", "https://www.uvicorn.org"],
  ["python-socketio", "Socket.IO server", "MIT", "https://github.com/miguelgrinberg/python-socketio"],
  ["WireGuard", "VPN module", "GPL-2.0 / MIT (tools)", "https://www.wireguard.com"],
  ["cloudflared", "Cloudflare tunnel module", "Apache-2.0", "https://github.com/cloudflare/cloudflared"],
];

export function renderCreditsTab(root) {
  root.innerHTML = `
    <div class="settings-section credits">
      <div class="cr-hero">
        <div class="cr-logo">BYTR</div>
        <div>
          <div class="cr-title">BYTERA <span>RMM</span></div>
          <div class="cr-sub">Made by <b>Rapalle</b> · created 03.07.2026</div>
          <div class="cr-ver" id="cr-ver">…</div>
        </div>
      </div>

      <h3>Contact the developer</h3>
      <div class="cr-links">
        ${LINKS.map((l) => `
          <a class="cr-link" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">
            <span class="cr-ic">${l.icon}</span>
            <span class="cr-txt"><b>${esc(l.label)}</b><small>${esc(l.sub)}</small></span>
            <span class="cr-go">↗</span>
          </a>`).join("")}
      </div>
      <p class="cr-note">Questions, bugs or ideas: open a ticket on Discord or an issue on GitHub –
        that reaches the developer directly.</p>

      <h3>Open-source components</h3>
      <div style="overflow-x:auto">
        <table class="data-table cr-table">
          <thead><tr><th>Component</th><th>Used for</th><th>License</th></tr></thead>
          <tbody>
            ${THIRD_PARTY.map(([n, what, lic, url]) => `<tr>
              <td><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(n)}</a></td>
              <td>${esc(what)}</td><td>${esc(lic)}</td></tr>`).join("")}
          </tbody>
        </table>
      </div>
      <p class="cr-note">BYTERA RMM is a personal project, provided "as is" without warranty – see README and LICENSE.
        Parts of it were written with the help of AI.</p>
    </div>`;

  api.getVersions().then((v) => {
    const el = root.querySelector("#cr-ver");
    if (el) el.textContent = `Backend ${v.backend || "?"} · Agent ${v.agent || "?"}`;
  }).catch(() => { const el = root.querySelector("#cr-ver"); if (el) el.textContent = ""; });
}
