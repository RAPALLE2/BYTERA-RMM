// autostart.js
// ------------
// "On login": apps that open automatically after signing in, plus optional
// music (a playlist or a favourite of the Audio Player module).
//
// Stored per user under "rmm_autostart:<user>" - that prefix is synced to the
// server by persist.js, so the setting follows the user to every browser.
// Runs ONCE per login: a page reload does not open everything again (the
// session restore takes care of open windows), every new login does.
//
// Music: the Audio Player reads a play request from sessionStorage
// ("rmm-play-request", same mechanism as the dashboard tile "Music favorites").
// If the browser blocks autoplay (no click since the page loaded), the player
// starts on the first click/key press (see audioplayer.js).

import { state, hasGlobalPerm } from "./state.js";
import { api } from "./api.js";
import { esc } from "./utils.js";
import { isModuleOn } from "./modules.js";
import { getCatalogApps } from "./startmenu.js";

const user = () => state.user?.username || "anon";
const key = () => `rmm_autostart:${user()}`;
const doneKey = () => `rmm_autostart_done:${user()}`;

export function getAutostart() {
  try {
    const v = JSON.parse(localStorage.getItem(key()) || "null");
    return { apps: Array.isArray(v?.apps) ? v.apps : [], music: v?.music || null };
  } catch { return { apps: [], music: null }; }
}

function setAutostart(cfg) {
  try { localStorage.setItem(key(), JSON.stringify(cfg)); } catch { /* ignore */ }
  // push to the server (persist.js debounces and syncs all rmm_autostart: keys)
  import("./persist.js").then((p) => p.syncToServerSoon?.()).catch(() => {});
}

export function clearAutostartDone() {
  try { sessionStorage.removeItem(doneKey()); } catch { /* ignore */ }
}

const mayMusic = () => isModuleOn("audioplayer") && (hasGlobalPerm("use_media") || hasGlobalPerm("super_admin"));

/** Called once after login (startSession). */
export function runAutostart() {
  // Marker = end of the current login token: a reload keeps the token (no
  // autostart), every new login - also after an expired session - gets a new one.
  let tok = "";
  try { tok = (localStorage.getItem("rmm_token") || "").slice(-24); } catch { /* ignore */ }
  try {
    if (sessionStorage.getItem(doneKey()) === (tok || "1")) return;
    sessionStorage.setItem(doneKey(), tok || "1");
  } catch { /* no sessionStorage: run anyway */ }
  const cfg = getAutostart();
  const allowed = new Set(getCatalogApps().map((a) => a.id));
  const isOpen = (id) => (state.windows || []).some((w) => w.appId === id || w.key === id);
  let delay = 0;
  const later = (fn) => { setTimeout(() => { try { fn(); } catch (e) { console.error("[autostart]", e); } }, delay); delay += 250; };

  for (const id of cfg.apps) {
    if (id === "audioplayer" && cfg.music && mayMusic()) continue;   // opened below with music
    if (!allowed.has(id) || isOpen(id)) continue;
    later(() => window.openRmmApp?.(id));
  }
  if (cfg.music && mayMusic()) {
    later(async () => {
      try { sessionStorage.setItem("rmm-play-request", JSON.stringify(cfg.music)); } catch { /* ignore */ }
      // A restored player window does not read the request any more -> reopen it.
      const open = (state.windows || []).find((w) => w.appId === "audioplayer");
      if (open) {
        const { closeWindow } = await import("./windowmanager.js");
        closeWindow(open.key);
        await new Promise((r) => setTimeout(r, 350));
      }
      window.openRmmApp?.("audioplayer");
    });
  }
}

/** Profile section "On login". */
export function renderAutostartSection(host) {
  if (!host) return;
  const cfg = getAutostart();
  // icon = trusted catalog markup (emoji or inline SVG of the start menu)
  const apps = getCatalogApps();
  host.innerHTML = `
    <h3 style="margin-top:26px">On login</h3>
    <p style="color:var(--subtext);font-size:12px;max-width:520px;margin-top:2px">
      These apps open automatically after signing in (not again on a page reload).
    </p>
    <div class="as-apps" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:4px 12px;
         max-height:180px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:8px 10px">
      ${apps.map((a) => `<label style="display:flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer;color:var(--subtext);min-width:0">
          <input type="checkbox" data-as-app="${esc(a.id)}" ${cfg.apps.includes(a.id) ? "checked" : ""} />
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${a.icon ? a.icon + " " : ""}${esc(a.label)}</span>
        </label>`).join("") || `<span style="color:var(--subtext);font-size:12px">No apps available</span>`}
    </div>
    ${mayMusic() ? `
    <div class="form-row" style="margin-top:10px">
      <label>🎵 Play music on login</label>
      <select id="as-music"><option value="">— no music —</option></select>
    </div>` : ""}`;

  const save = () => {
    const sel = host.querySelector("#as-music");
    let music = cfg.music;
    if (sel) {
      const o = sel.selectedOptions[0];
      music = sel.value ? { type: o.dataset.type, id: sel.value, label: o.textContent.trim() } : null;
    }
    cfg.apps = [...host.querySelectorAll("[data-as-app]")].filter((c) => c.checked).map((c) => c.dataset.asApp);
    cfg.music = music;
    setAutostart(cfg);
  };
  host.querySelectorAll("[data-as-app]").forEach((c) => c.addEventListener("change", save));

  const sel = host.querySelector("#as-music");
  if (!sel) return;
  sel.addEventListener("change", save);
  Promise.all([api.getPlaylists().catch(() => []), api.getMedia().catch(() => [])]).then(([pls, items]) => {
    const favs = (items || []).filter((i) => i.favorite);
    const opt = (type, id, label) => `<option value="${esc(id)}" data-type="${type}"${cfg.music?.id === id ? " selected" : ""}>${esc(label)}</option>`;
    sel.insertAdjacentHTML("beforeend",
      ((pls || []).length ? `<optgroup label="Playlists">${pls.map((p) => opt("playlist", p.id, p.name || "Playlist")).join("")}</optgroup>` : "") +
      (favs.length ? `<optgroup label="Favorites">${favs.map((i) => opt("item", i.id, i.title || i.name || i.url || "Item")).join("")}</optgroup>` : ""));
    // saved entry that no longer exists: keep it visible instead of silently dropping it
    if (cfg.music && !sel.value) sel.insertAdjacentHTML("beforeend", opt(cfg.music.type, cfg.music.id, `${cfg.music.label || "?"} (not found)`));
  });
}
