// apps/audioplayer.js
// -------------------
// 🎵 Audio player: YouTube videos/playlists with full own controls
// (play/pause, skip, shuffle, progress, volume, video visible),
// Spotify links as the official embed (Spotify only allows external control
// with Premium OAuth - so there you control it in the widget itself),
// internet radio (presets + own stream URL) via <audio> with a visualizer.
import { esc, uiConfirm, uiPrompt, uiChoice } from "/js/app/utils.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { api } from "/js/app/api.js";
import { t } from "/js/app/i18n.js";
import { hasGlobalPerm } from "/js/app/state.js";
import { getModuleApi } from "/js/app/modules.js";
import { getSpotifyClientId, spotifyLogin, spotifyLoggedIn, spotifyLogout,
         getSpotifyToken, spotifyApi, spotifyDiagnostics } from "./spotify.js";

// ---- Spotify Web Playback SDK (load once globally) ----
let _spSdkPromise = null;
function loadSpotifySdk() {
  if (window.Spotify?.Player) return Promise.resolve(window.Spotify);
  if (_spSdkPromise) return _spSdkPromise;
  _spSdkPromise = new Promise((resolve, reject) => {
    const prev = window.onSpotifyWebPlaybackSDKReady;
    window.onSpotifyWebPlaybackSDKReady = () => { prev?.(); resolve(window.Spotify); };
    const s = document.createElement("script");
    s.src = "https://sdk.scdn.co/spotify-player.js";
    s.onerror = () => reject(new Error(t("u_spotify_sdk_nicht_erreichbar_inter")));
    document.head.appendChild(s);
    setTimeout(() => reject(new Error("Spotify-SDK Timeout")), 15000);
  });
  return _spSdkPromise;
}

// There may only ever be ONE playback: if the player is rendered a second
// time (second window, restored session, re-render), the old
// instance is stopped hard here - otherwise it keeps playing invisibly
// and can no longer be stopped.
let _activePlayerStop = null;

// Categories of the library menu (left drawer).
const LIB_TABS = [
  { key: "fav",     icon: "★",  label: "Favorites" },
  { key: "lists",   icon: "🗂",  label: "Listen" },
  { key: "radio",   icon: "📻", label: "Radio" },
  { key: "spotify", icon: "🟢", label: "Spotify" },
  { key: "youtube", icon: "▶️", label: "YouTube" },
  { key: "local",   icon: "💾", label: "Local" },
  // Module "spaces": songs from the own space + own playlists (only visible if active)
  { key: "space",   icon: "☁️", label: "Space", needs: "spaces" },
];

const RADIO_STATIONS = [
  { name: "Radio Paradise", genre: "Eclectic Rock", url: "https://stream.radioparadise.com/aac-320", emoji: "🌴" },
  { name: "SomaFM Groove Salad", genre: "Chill / Ambient", url: "https://ice1.somafm.com/groovesalad-128-mp3", emoji: "🥗" },
  { name: "SomaFM DEF CON", genre: "Hacker Electro", url: "https://ice1.somafm.com/defcon-128-mp3", emoji: "💻" },
  { name: "Deutschlandfunk", genre: "News", url: "https://st01.sslstream.dlf.de/dlf/01/128/mp3/stream.mp3", emoji: "🗞️" },
  { name: "SomaFM Drone Zone", genre: "Ambient / Space", url: "https://ice1.somafm.com/dronezone-128-mp3", emoji: "🚀" },
  { name: "SomaFM Lush", genre: "Vocal / Downtempo", url: "https://ice1.somafm.com/lush-128-mp3", emoji: "🌸" },
  { name: "BBC World Service", genre: "News (EN)", url: "https://stream.live.vc.bbcmedia.co.uk/bbc_world_service", emoji: "🌍" },
  { name: "FluxFM", genre: "Alternative", url: "https://streams.fluxfm.de/live/mp3-320/audio/", emoji: "🎸" },
];

// ---- YouTube IFrame API (load once globally) ----
let _ytApiPromise = null;
function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (_ytApiPromise) return _ytApiPromise;
  _ytApiPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { prev?.(); resolve(window.YT); };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.onerror = () => reject(new Error(t("u_youtube_api_nicht_erreichbar_inter")));
    document.head.appendChild(s);
    setTimeout(() => reject(new Error("YouTube-API Timeout")), 15000);
  });
  return _ytApiPromise;
}

function parseSource(raw) {
  const url = raw.trim();
  if (!url) return null;
  try {
    const u = new URL(url.includes("://") ? url : "https://" + url);
    const host = u.hostname.replace(/^www\./, "");
    if (host.includes("youtube.com") || host === "youtu.be") {
      const list = u.searchParams.get("list");
      let video = u.searchParams.get("v");
      if (host === "youtu.be") video = u.pathname.slice(1);
      if (list || video) return { kind: "youtube", list, video };
    }
    if (host.includes("spotify.com")) {
      // /playlist/ID, /album/ID, /track/ID, /artist/ID  -> embed path
      const m = u.pathname.match(/\/(playlist|album|track|artist|show|episode)\/([A-Za-z0-9]+)/);
      if (m) return { kind: "spotify", type: m[1], id: m[2] };
    }
    return { kind: "stream", url: u.toString() };
  } catch {
    return null;
  }
}

const fmtTime = (s) => {
  if (!isFinite(s) || s < 0) return "0:00";
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, "0")}`;
};

export function renderAudioPlayer(body, win) {
  // Stop an old player instance (if present) immediately and completely.
  try { _activePlayerStop?.(); } catch {}

  let yt = null;              // YT.Player instance
  let audio = null;           // <audio> for radio/streams
  let progressTimer = null;
  let shuffleOn = false;
  let currentKind = null;
  // May this user provide media for EVERYONE? Own right, so that
  // not everyone who uses the player changes the shared library.
  const canShare = hasGlobalPerm("share_media") || hasGlobalPerm("super_admin");
  let playlists = [];          // playlists (own + shared)
  let plQueue = [];            // list currently playing
  let plIndex = -1;            // Position darin

  body.innerHTML = `
    <div class="ap-root" style="display:flex;flex-direction:column;height:100%;
         background:radial-gradient(1200px 600px at 20% -10%, #21375e 0%, #0a1420 55%, #070d16 100%);color:#e8eefc">
      <style>
        .ap-btn { background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.14);color:#e8eefc;
          border-radius:50%;width:44px;height:44px;font-size:17px;cursor:pointer;transition:all .12s;
          display:flex;align-items:center;justify-content:center }
        .ap-btn:hover { background:rgba(255,255,255,.18);transform:scale(1.07) }
        .ap-btn.big { width:58px;height:58px;font-size:22px;background:#3ecf8e;border-color:#3ecf8e;color:#06281a }
        .ap-btn.big:hover { background:#54e0a1 }
        .ap-btn.active { background:#4da6ff;border-color:#4da6ff;color:#04121f }
        .ap-range { -webkit-appearance:none;appearance:none;height:5px;border-radius:3px;background:rgba(255,255,255,.18);
          outline:none;cursor:pointer }
        .ap-range::-webkit-slider-thumb { -webkit-appearance:none;width:13px;height:13px;border-radius:50%;
          background:#3ecf8e;box-shadow:0 0 8px #3ecf8e99 }
        .ap-range::-moz-range-thumb { width:12px;height:12px;border-radius:50%;background:#3ecf8e;border:none }
        .ap-eq { display:flex;gap:4px;align-items:flex-end;height:46px }
        .ap-eq span { width:7px;border-radius:3px;background:linear-gradient(180deg,#3ecf8e,#4da6ff);
          animation:apEq 1s ease-in-out infinite;transform-origin:bottom }
        .ap-eq.paused span { animation-play-state:paused;height:8px !important }
        @keyframes apEq { 0%,100%{transform:scaleY(.3)} 50%{transform:scaleY(1)} }
        .ap-chip { background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);border-radius:12px;
          padding:10px 12px;cursor:pointer;text-align:left;transition:all .12s;color:#e8eefc }
        .ap-chip:hover { background:rgba(255,255,255,.15);transform:translateY(-2px) }
      </style>

      <div style="display:flex;gap:8px;padding:12px 14px;align-items:center">
        <button class="btn btn-icon" id="ap-menu" title="Show/hide the library" style="flex:none">☰</button>
        <span style="font-size:20px">🎵</span>
        <input id="ap-url" placeholder="${t("u_youtube_video_playlist_spotify_lin")}"
          style="flex:1" />
        <button class="btn-primary" id="ap-load">Laden</button>
        <button class="btn" id="ap-save" style="display:none;white-space:nowrap"
          title="Save the current source in the library">⭐ Save</button>
        <button class="btn" id="ap-spotify" style="display:none;white-space:nowrap"></button>
      </div>

      <!-- library (left) + stage (right). The library lives in its
           OWN container and is redrawn when the category changes
           - the stage stays untouched, so playback simply
           continues while browsing. -->
      <div style="flex:1;display:flex;min-height:0;gap:0">
        <div id="ap-lib" style="width:290px;flex:none;display:flex;flex-direction:column;min-height:0;
             border-right:1px solid rgba(255,255,255,.12);background:rgba(0,0,0,.18)">
          <div id="ap-lib-tabs" style="display:flex;gap:4px;padding:8px 8px 6px;flex:none;flex-wrap:wrap"></div>
          <div id="ap-lib-body" style="flex:1;overflow:auto;padding:0 8px 10px;min-height:0"></div>
        </div>
        <div id="ap-stage" style="flex:1;display:flex;align-items:center;justify-content:center;padding:0 14px;min-height:0;overflow:auto"></div>
      </div>

      <div id="ap-nowplaying" style="text-align:center;padding:6px 20px 0;min-height:22px">
        <span id="ap-title" style="font-weight:700;font-size:14px"></span>
        <span id="ap-sub" style="color:#8ea2c6;font-size:12px;margin-left:8px"></span>
      </div>

      <div id="ap-progress-row" style="display:none;align-items:center;gap:10px;padding:8px 22px 0">
        <span id="ap-cur" style="font-size:11px;color:#8ea2c6;min-width:34px;text-align:right">0:00</span>
        <input type="range" id="ap-progress" class="ap-range" style="flex:1" min="0" max="1000" value="0" />
        <span id="ap-dur" style="font-size:11px;color:#8ea2c6;min-width:34px">0:00</span>
      </div>

      <!-- media transport keys (round play/skip buttons) are the player's own controls -->
      <div id="ap-controls" data-ui-raw style="display:none;align-items:center;justify-content:center;gap:14px;padding:12px 20px 16px">
        <button class="ap-btn" id="ap-shuffle" title="Shuffle">🔀</button>
        <button class="ap-btn" id="ap-prev" title="${t("exp_back")}">⏮</button>
        <button class="ap-btn big" id="ap-play" title="Play/Pause">▶</button>
        <button class="ap-btn" id="ap-next" title="Next (skip)">⏭</button>
        <div style="display:flex;align-items:center;gap:8px;margin-left:14px">
          <span style="font-size:14px">🔊</span>
          <input type="range" id="ap-vol" class="ap-range" style="width:100px" min="0" max="100" value="80" />
        </div>
      </div>
    </div>
  `;

  const stage = body.querySelector("#ap-stage");
  const titleEl = body.querySelector("#ap-title");
  const subEl = body.querySelector("#ap-sub");
  const controls = body.querySelector("#ap-controls");
  const progressRow = body.querySelector("#ap-progress-row");
  const progressEl = body.querySelector("#ap-progress");
  const curEl = body.querySelector("#ap-cur");
  const durEl = body.querySelector("#ap-dur");
  const playBtn = body.querySelector("#ap-play");
  const shuffleBtn = body.querySelector("#ap-shuffle");
  const volEl = body.querySelector("#ap-vol");
  const saveBtn = body.querySelector("#ap-save");
  // Describes the source currently playing - basis for "⭐ Save".
  let currentSource = null;      // {kind, title, subtitle, url}

  // =================================================================
  // LIBRARY (left drawer)
  // Important: the menu lives in #ap-lib and is SEPARATE from the stage (#ap-stage).
  // Switching the category, browsing or opening/closing the menu
  // therefore does not touch the running playback - something is only
  // started when you really click an entry.
  // =================================================================
  let libTab = "radio";
  let libOpen = true;
  let libItems = [];            // stored entries from the server
  let localQueue = [];          // locally chosen files (without upload)
  let localIndex = -1;
  // Space (Modul "spaces")
  // Music folder in the own space. Installations from the German version keep
  // their existing "Musik" folder (playlists store paths inside it).
  let SP_ROOT = "My space/Music";
  let spacePath = SP_ROOT;
  let spaceQueue = [];          // [{path, title}]
  let spaceIndex = -1;
  let spaceUrl = null;          // current object URL (released on change)
  let spacePlaylist = null;     // opened playlist {file, name, tracks}

  const libEl = body.querySelector("#ap-lib");
  const libTabsEl = body.querySelector("#ap-lib-tabs");
  const libBodyEl = body.querySelector("#ap-lib-body");

  function toggleLib(force) {
    libOpen = force != null ? force : !libOpen;
    libEl.style.display = libOpen ? "flex" : "none";
  }
  body.querySelector("#ap-menu").addEventListener("click", () => toggleLib());

  function drawLibTabs() {
    libTabsEl.innerHTML = LIB_TABS.filter((tab) => !tab.needs || getModuleApi(tab.needs)).map((tab) => `
      <button class="tab-btn${libTab === tab.key ? " active" : ""}" data-libtab="${tab.key}">
        ${tab.icon} ${esc(tab.label)}
      </button>`).join("");
    libTabsEl.querySelectorAll("[data-libtab]").forEach((b) =>
      b.addEventListener("click", () => { libTab = b.dataset.libtab; drawLib(); }));
  }

  const libRow = (icon, title, sub, actions = "") => `
    <div class="ap-chip lib-row" style="display:flex;align-items:center;gap:8px;padding:7px 9px;margin-bottom:5px">
      <span style="font-size:17px;flex:none">${icon}</span>
      <span style="flex:1;min-width:0;display:flex;flex-direction:column;line-height:1.25">
        <span style="font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(title)}</span>
        <span style="font-size:10.5px;color:#8ea2c6;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(sub || "")}</span>
      </span>
      ${actions}
    </div>`;

  const delBtn = (id) => `<button class="btn btn-sm btn-icon btn-danger" data-libdel="${esc(id)}" title="Remove from the library"
    style="flex:none">🗑</button>`;

  // Own entries can be shared with all users (or switched back to
  // private). Others' entries do not show the switch.
  const shareBtn = (it) => `<button class="btn btn-sm btn-icon${it.shared ? " active" : ""}" data-libshare="${esc(it.id)}"
    title="${it.shared ? "Shared with everyone – click: private again" : t("u_nur_fur_mich_klick_fur_alle_freige")}"
    style="flex:none">
    ${it.shared ? "🌍" : "🔒"}</button>`;

  // Star: marks an entry as a favorite. EVERYONE who may see it may do that
  // - also for others' shared entries.
  const favBtn = (it) => `<button class="btn btn-sm btn-icon${it.favorite ? " active" : ""}" data-libfav="${esc(it.id)}"
    title="${it.favorite ? "Favorite – click removes the star" : "Save as favorite"}"
    style="flex:none">
    ${it.favorite ? "★" : "☆"}</button>`;

  // Action buttons of a library entry. The star always, sharing and
  // deleting only for the owner.
  const itemActions = (it) => favBtn(it) + (it.can_edit ? shareBtn(it) + delBtn(it.id) : "");

  async function loadLibItems() {
    try { libItems = await api.getMedia(); } catch { libItems = []; }
    try { playlists = await api.getPlaylists(); } catch { playlists = []; }
  }

  /** Everything the user has starred. */
  function favItems() { return libItems.filter((i) => i.favorite); }
  function favPlaylists() { return playlists.filter((p) => p.favorite); }

  function itemsOf(kind) { return libItems.filter((i) => i.kind === kind); }

  async function drawLib() {
    drawLibTabs();
    libBodyEl.innerHTML = `<div style="color:#8ea2c6;font-size:12px;padding:8px">${t("loading")}</div>`;
    if (libTab === "fav") return drawFavTab();
    if (libTab === "lists") return drawListsTab();
    if (libTab === "radio") return drawRadioTab();
    if (libTab === "spotify") return drawSpotifyTab();
    if (libTab === "youtube") return drawYouTubeTab();
    if (libTab === "local") return drawLocalTab();
    if (libTab === "space") return drawSpaceTab();
  }


  // ---- ★ favorites ---------------------------------------------------
  // Collection point for everything starred: single
  // titles, radio stations, links AND whole playlists. Exactly this selection
  // is also shown by the dashboard tile.
  function drawFavTab() {
    const items = favItems();
    const lists = favPlaylists();
    libBodyEl.innerHTML = `
      ${lists.length ? `
        <div style="font-size:11px;color:#8ea2c6;margin:4px 2px">Wiedergabelisten</div>
        ${lists.map((pl) => `<div data-playlist="${esc(pl.id)}">${libRow("🗂", pl.name,
          `${rmmPlural(pl.count, "entry", "entries")}${pl.shared ? " · shared" : ""}`,
          `<button class="btn btn-sm btn-icon active" data-plfav="${esc(pl.id)}" title="Remove the star"
             style="flex:none">★</button>`)}</div>`).join("")}` : ""}
      ${items.length ? `
        <div style="font-size:11px;color:#8ea2c6;margin:10px 2px 4px">Single titles & stations</div>
        ${items.map((it) => `<div data-favplay="${esc(it.id)}">${libRow(
          kindIcon(it), it.title, it.subtitle || it.owner_name, itemActions(it))}</div>`).join("")}` : ""}
      ${(!items.length && !lists.length) ? `
        <div style="font-size:11.5px;color:#8ea2c6;padding:6px 4px;line-height:1.5">
          No favorites yet. Use the ☆ next to an entry to mark it –
          it then appears here and on the dashboard.
        </div>` : ""}`;

    libBodyEl.querySelectorAll("[data-favplay]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-libdel],[data-libshare],[data-libfav]")) return;
        const it = libItems.find((x) => x.id === el.dataset.favplay);
        if (it) playItem(it);
      }));
    libBodyEl.querySelectorAll("[data-playlist]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-plfav]")) return;
        startPlaylist(playlists.find((p) => p.id === el.dataset.playlist));
      }));
    bindDelete();
    bindPlaylistFav();
  }

  /** Symbol matching the kind of entry. */
  function kindIcon(it) {
    if (it.kind === "radio") return "📻";
    if (it.kind === "youtube") return "▶️";
    if (it.kind === "spotify") return "🟢";
    return (it.mime || "").startsWith("video") ? "🎬" : "🎵";
  }

  /** Play a library entry - no matter of which kind. */
  function playItem(it, onEnded) {
    if (!it) return;
    if (it.kind === "radio") return playStream(it.url, `📻 ${it.title}`, it.subtitle || it.url);
    if (it.kind === "local") return playServerFile(it, onEnded);
    if (it.kind === "youtube") return playYouTube(parseSource(it.url));
    if (it.kind === "spotify") return playSpotify(parseSource(it.url));
  }

  // ---- 🗂 Wiedergabelisten -------------------------------------------
  // A list bundles any entries - radio stations, uploaded
  // files, links - and is played in order.
  function drawListsTab() {
    libBodyEl.innerHTML = `
      ${playlists.length ? playlists.map((pl) => `
        <div data-playlist="${esc(pl.id)}">${libRow("🗂", pl.name,
          `${t("dw_entries", { n: pl.count })} · ${pl.owner_name}${pl.shared ? " · " + t("ap_shared") : ""}`,
          `<button class="btn btn-sm btn-icon${pl.favorite ? " active" : ""}" data-plfav="${esc(pl.id)}" title="${t("ap_favorite")}"
             style="flex:none">${pl.favorite ? "★" : "☆"}</button>` +
          (pl.can_edit ? `<button class="btn btn-sm btn-icon" data-pledit="${esc(pl.id)}" title="${t("ap_pick_items")}"
             style="flex:none">✎</button>
            <button class="btn btn-sm btn-icon btn-danger" data-pldel="${esc(pl.id)}" title="${t("ap_del_list")}"
             style="flex:none">🗑</button>` : ""))}</div>`).join("")
        : `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">${t("ap_no_lists")}</div>`}
      <button class="btn btn-sm" id="ap-add-list" style="width:100%;margin-top:8px">
        ＋ ${t("ap_new_list")}</button>
      <div id="ap-pl-edit" style="margin-top:8px"></div>`;

    libBodyEl.querySelectorAll("[data-playlist]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-plfav],[data-pledit],[data-pldel]")) return;
        startPlaylist(playlists.find((p) => p.id === el.dataset.playlist));
      }));
    libBodyEl.querySelectorAll("[data-pldel]").forEach((b) =>
      b.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!(await uiConfirm(t("ap_del_list_q"), { danger: true }))) return;
        try { await api.deletePlaylist(b.dataset.pldel); await loadLibItems(); drawLib(); }
        catch (err) { window.notify?.(err.message, "error"); }
      }));
    libBodyEl.querySelectorAll("[data-pledit]").forEach((b) =>
      b.addEventListener("click", (e) => { e.stopPropagation(); editPlaylist(b.dataset.pledit); }));
    libBodyEl.querySelector("#ap-add-list").addEventListener("click", async () => {
      const name = await uiPrompt(t("ap_list_name"));
      if (!name) return;
      try {
        const pl = await api.createPlaylist({ name });
        await loadLibItems(); drawLib(); editPlaylist(pl.id);
      } catch (err) { window.notify?.(err.message, "error"); }
    });
    bindPlaylistFav();
  }

  /** Selection of the entries of a list (radio stations, files, links mixed). */
  function editPlaylist(pid) {
    const pl = playlists.find((p) => p.id === pid);
    const box = libBodyEl.querySelector("#ap-pl-edit");
    if (!pl || !box) return;
    const chosen = new Set((pl.items || []).map((i) => i.id));
    box.innerHTML = `
      <div style="border-top:1px solid rgba(255,255,255,.12);padding-top:8px">
        <div style="font-size:11px;color:#8ea2c6;margin-bottom:5px">${t("ap_items_for", { name: esc(pl.name) })}</div>
        ${libItems.map((it) => `
          <label style="display:flex;gap:8px;align-items:center;padding:4px 6px;font-size:12px;cursor:pointer">
            <input type="checkbox" data-plitem="${esc(it.id)}" ${chosen.has(it.id) ? "checked" : ""} />
            <span>${kindIcon(it)}</span>
            <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(it.title)}</span>
          </label>`).join("") || `<div style="font-size:11.5px;color:#8ea2c6">${t("ap_lib_empty")}</div>`}
        <div style="display:flex;gap:6px;margin-top:8px">
          <button class="btn btn-sm" id="ap-pl-save" style="flex:1">${t("save")}</button>
          <button class="btn btn-sm" id="ap-pl-cancel" style="flex:1">${t("cancel")}</button>
        </div>
      </div>`;
    box.querySelector("#ap-pl-cancel").addEventListener("click", () => { box.innerHTML = ""; });
    box.querySelector("#ap-pl-save").addEventListener("click", async () => {
      const ids = [...box.querySelectorAll("[data-plitem]")].filter((c) => c.checked).map((c) => c.dataset.plitem);
      try {
        await api.setPlaylistItems(pid, ids);
        await loadLibItems(); drawLib();
        window.notify?.("Playlist saved", "success");
      } catch (err) { window.notify?.(err.message, "error"); }
    });
  }

  function bindPlaylistFav() {
    libBodyEl.querySelectorAll("[data-plfav]").forEach((b) =>
      b.addEventListener("click", async (e) => {
        e.stopPropagation();
        const pl = playlists.find((p) => p.id === b.dataset.plfav);
        if (!pl) return;
        try {
          await api.updatePlaylist(pl.id, { favorite: !pl.favorite });
          await loadLibItems(); drawLib();
        } catch (err) { window.notify?.(err.message, "error"); }
      }));
  }

  /** Start a list: in order, at the end of a title the next one comes. */
  function startPlaylist(pl, index = 0) {
    if (!pl || !pl.items || !pl.items.length) {
      window.notify?.("This playlist is empty", "warn");
      return;
    }
    plQueue = pl.items;
    plIndex = index;
    playPlaylistIndex(index);
  }

  function playPlaylistIndex(i) {
    if (i < 0 || i >= plQueue.length) return;
    plIndex = i;
    const it = plQueue[i];
    // Only with files can the end be detected reliably; radio runs
    // endlessly, there it stays on the chosen station.
    playItem(it, () => {
      if (plIndex + 1 < plQueue.length) playPlaylistIndex(plIndex + 1);
    });
  }

  // ---- 📻 Radio -----------------------------------------------------
  function drawRadioTab() {
    const own = itemsOf("radio");
    libBodyEl.innerHTML = `
      <div style="font-size:11px;color:#8ea2c6;margin:4px 2px">Sender</div>
      ${RADIO_STATIONS.map((r, i) =>
        `<div data-radio="${i}">${libRow(r.emoji, r.name, r.genre)}</div>`).join("")}
      <div style="font-size:11px;color:#8ea2c6;margin:10px 2px 4px">Own streams</div>
      ${own.map((it) => `<div data-play="${esc(it.id)}">${libRow("🎶", it.title, it.subtitle || it.url,
        itemActions(it))}</div>`).join("")
        || `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">No own streams yet.</div>`}
      <button class="btn btn-sm" id="ap-add-radio" style="width:100%;margin-top:8px">
        ＋ Save stream URL</button>`;

    libBodyEl.querySelectorAll("[data-radio]").forEach((el) =>
      el.addEventListener("click", () => {
        const r = RADIO_STATIONS[+el.dataset.radio];
        playStream(r.url, `📻 ${r.name}`, r.genre);
      }));
    libBodyEl.querySelectorAll("[data-play]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-libdel],[data-libshare]")) return;
        const it = libItems.find((x) => x.id === el.dataset.play);
        if (it) playStream(it.url, `📻 ${it.title}`, it.subtitle || it.url);
      }));
    bindDelete();
    libBodyEl.querySelector("#ap-add-radio").addEventListener("click", async () => {
      const url = await uiPrompt("Save stream URL", { placeholder: "https://…/stream.mp3" });
      if (!url || !url.trim()) return;
      const name = await uiPrompt("Name of the station", { value: "My stream" });
      if (name === null) return;
      try {
        await api.addMedia({ kind: "radio", title: (name || "Stream").trim(), url: url.trim() });
        await loadLibItems(); drawLib();
      } catch (e) { window.notify?.(e.message, "error"); }
    });
  }

  // ---- 🟢 Spotify ---------------------------------------------------
  async function drawSpotifyTab() {
    if (!spotifyLoggedIn()) {
      libBodyEl.innerHTML = `
        <div style="font-size:12px;color:#8ea2c6;padding:8px 4px;line-height:1.5">
          ${t("ap_sp_not_connected")}
        </div>`;
      return;
    }
    try {
      const [pl, tracks, albums] = await Promise.all([
        spotifyApi("/me/playlists?limit=50").catch(() => null),
        spotifyApi("/me/tracks?limit=50").catch(() => null),
        spotifyApi("/me/albums?limit=50").catch(() => null),
      ]);
      const plItems = (pl?.items || []).filter(Boolean);
      const trItems = (tracks?.items || []).map((i) => i.track).filter(Boolean);
      const alItems = (albums?.items || []).map((i) => i.album).filter(Boolean);
      libBodyEl.innerHTML = `
        <div style="font-size:11px;color:#8ea2c6;margin:4px 2px">Playlists (${plItems.length})</div>
        ${plItems.map((p) => `<div data-sp="playlist:${esc(p.id)}">${libRow("🎧", p.name,
          `${p.tracks?.total ?? "?"} titles · ${p.owner?.display_name || ""}`)}</div>`).join("")
          || `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">No playlists.</div>`}
        <div style="font-size:11px;color:#8ea2c6;margin:10px 2px 4px">Saved songs (${trItems.length})</div>
        ${trItems.map((tr) => `<div data-sp="track:${esc(tr.id)}">${libRow("🎵", tr.name,
          (tr.artists || []).map((a) => a.name).join(", "))}</div>`).join("")
          || `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">No saved songs.</div>`}
        <div style="font-size:11px;color:#8ea2c6;margin:10px 2px 4px">Albums (${alItems.length})</div>
        ${alItems.map((a) => `<div data-sp="album:${esc(a.id)}">${libRow("💿", a.name,
          (a.artists || []).map((x) => x.name).join(", "))}</div>`).join("")
          || `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">No albums.</div>`}`;
      libBodyEl.querySelectorAll("[data-sp]").forEach((el) =>
        el.addEventListener("click", () => {
          const [type, id] = el.dataset.sp.split(":");
          playSpotify({ kind: "spotify", type, id });
        }));
    } catch (e) {
      libBodyEl.innerHTML = `<div style="font-size:12px;color:#ff8ba0;padding:8px 4px">
        ${t("ap_sp_lib_failed")}: ${esc(e.message)}<br>
        <span style="color:#8ea2c6">${t("ap_sp_relogin_tip")}</span></div>`;
    }
  }

  // ---- ▶️ YouTube ---------------------------------------------------
  function drawYouTubeTab() {
    const own = itemsOf("youtube");
    libBodyEl.innerHTML = `
      <div style="font-size:11px;color:#8ea2c6;margin:4px 2px">Saved videos & playlists</div>
      ${own.map((it) => `<div data-play="${esc(it.id)}">${libRow(
        it.subtitle === "Playlist" ? "📃" : "▶️", it.title,
        `${it.subtitle || "YouTube"}${it.shared ? " · shared" : ""} · ${it.owner_name}`,
        itemActions(it))}</div>`).join("")
        || `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">
             Nothing saved yet. Load a YouTube link above and click “⭐ Save”.</div>`}
      <button class="btn btn-sm" id="ap-add-yt" style="width:100%;margin-top:8px">
        ＋ Save YouTube link</button>`;
    libBodyEl.querySelectorAll("[data-play]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-libdel],[data-libshare]")) return;
        const it = libItems.find((x) => x.id === el.dataset.play);
        const src = it && parseSource(it.url);
        if (src?.kind === "youtube") playYouTube(src);
      }));
    bindDelete();
    libBodyEl.querySelector("#ap-add-yt").addEventListener("click", async () => {
      const url = await uiPrompt("Save YouTube link", { placeholder: "https://www.youtube.com/watch?v=… or …?list=…" });
      if (!url || !url.trim()) return;
      const src = parseSource(url);
      if (src?.kind !== "youtube") { window.notify?.(t("u_kein_gultiger_youtube_link"), "warn"); return; }
      const name = await uiPrompt("Name", { value: src.list ? "Playlist" : "Video" });
      if (name === null) return;
      try {
        await api.addMedia({ kind: "youtube", title: (name || "YouTube").trim(),
                             subtitle: src.list ? "Playlist" : "Video", url: url.trim() });
        await loadLibItems(); drawLib();
      } catch (e) { window.notify?.(e.message, "error"); }
    });
  }

  // ---- 💾 local files --------------------------------------------
  function drawLocalTab() {
    const own = itemsOf("local");
    libBodyEl.innerHTML = `
      <div style="font-size:11px;color:#8ea2c6;margin:4px 2px">From the server (uploaded)</div>
      ${own.map((it) => `<div data-playfile="${esc(it.id)}">${libRow(
        (it.mime || "").startsWith("video") ? "🎬" : "🎵", it.title,
        `${(it.size / 1048576).toFixed(1)} MB${it.shared ? " · shared" : ""} · ${it.owner_name}`,
        itemActions(it))}</div>`).join("")
        || `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">Nothing uploaded yet.</div>`}

      <div style="display:flex;gap:6px;margin-top:8px">
        <button class="btn btn-sm" id="ap-upload" style="flex:1">⬆️ ${t("ap_upload")}</button>
        <button class="btn btn-sm" id="ap-openlocal" style="flex:1">📂 ${t("ap_open")}</button>
      </div>
      ${canShare ? `
      <label style="display:flex;gap:7px;align-items:center;margin-top:6px;font-size:11.5px;color:#8ea2c6;cursor:pointer">
        <input type="checkbox" id="ap-up-shared" />
        ${t("ap_share_all")}
      </label>` : ""}
      <div id="ap-up-progress" style="display:none;height:5px;border-radius:3px;background:rgba(255,255,255,.15);margin-top:6px">
        <div id="ap-up-bar" style="height:100%;width:0%;background:#3ecf8e;border-radius:3px"></div>
      </div>
      <div style="font-size:10.5px;color:#8ea2c6;margin-top:4px">
        ${t("ap_open_hint")}
      </div>

      ${localQueue.length ? `
        <div style="font-size:11px;color:#8ea2c6;margin:10px 2px 4px">Current playlist (${localQueue.length})</div>
        ${localQueue.map((f, i) => `<div data-localq="${i}">${libRow(
          f.type.startsWith("video") ? "🎬" : "🎵", f.name,
          `${(f.size / 1048576).toFixed(1)} MB${i === localIndex ? t("u_lauft") : ""}`)}</div>`).join("")}` : ""}
      <input type="file" id="ap-file" accept="audio/*,video/*" multiple hidden />
      <input type="file" id="ap-file-up" accept="audio/*,video/*" hidden />`;

    libBodyEl.querySelectorAll("[data-playfile]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-libdel],[data-libshare]")) return;
        const it = libItems.find((x) => x.id === el.dataset.playfile);
        if (it) playServerFile(it);
      }));
    libBodyEl.querySelectorAll("[data-localq]").forEach((el) =>
      el.addEventListener("click", () => playLocalIndex(+el.dataset.localq)));
    bindDelete();

    const fileIn = libBodyEl.querySelector("#ap-file");
    libBodyEl.querySelector("#ap-openlocal").addEventListener("click", () => fileIn.click());
    fileIn.addEventListener("change", () => {
      const files = [...fileIn.files];
      if (!files.length) return;
      localQueue = files;
      drawLib();
      playLocalIndex(0);
    });

    const upIn = libBodyEl.querySelector("#ap-file-up");
    libBodyEl.querySelector("#ap-upload").addEventListener("click", () => upIn.click());
    upIn.addEventListener("change", async () => {
      const f = upIn.files[0];
      if (!f) return;
      const box = libBodyEl.querySelector("#ap-up-progress");
      const bar = libBodyEl.querySelector("#ap-up-bar");
      box.style.display = "";
      try {
        // Without the right 'share_media' the upload stays private.
        const forAll = !!libBodyEl.querySelector("#ap-up-shared")?.checked;
        await api.uploadMedia(f, forAll, (p) => { bar.style.width = (p * 100).toFixed(0) + "%"; });
        window.notify?.(`“${f.name}” uploaded`, "success");
        await loadLibItems(); drawLib();
      } catch (e) {
        window.notify?.("Upload failed: " + e.message, "error");
        box.style.display = "none";
      }
    });
  }

  // ---------------- Space (Modul "spaces") ----------------
  // Songs live in the own space (default: My space/Music). Playlists are
  // JSON files in My space/Music/Playlists - so part of the space themselves
  // (visible via explorer/relay, can be backed up and shared).
  const SP_AUDIO = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|webm|mp4)$/i;
  let SP_PL_DIR = SP_ROOT + "/Playlists";
  const spApi = () => getModuleApi("spaces");
  const spq = (path, opts) => spApi().request(path, opts);
  const spEnc = (p) => encodeURIComponent(p);

  async function spEnsureDirs() {
    try {
      const legacy = await spq(`/fs/stat?path=${spEnc("My space/Musik")}`);
      if (legacy && (legacy.is_dir || legacy.entry?.is_dir)) {
        if (spacePath === SP_ROOT) spacePath = "My space/Musik";
        SP_ROOT = "My space/Musik"; SP_PL_DIR = SP_ROOT + "/Playlists";
      }
    } catch { /* no legacy folder */ }
    for (const p of [SP_ROOT, SP_PL_DIR]) {
      try { await spq("/fs/mkdir", { method: "POST", body: JSON.stringify({ path: p }) }); } catch { /* no own space */ }
    }
  }
  async function spPlaylists() {
    try {
      const r = await spq(`/fs/list?path=${spEnc(SP_PL_DIR)}`);
      return r.entries.filter((e) => !e.is_dir && e.name.endsWith(".json"));
    } catch { return []; }
  }
  async function spReadPlaylist(file) {
    const res = await spq(`/fs/download?path=${spEnc(SP_PL_DIR + "/" + file)}&inline=1`);
    // .json comes as application/json -> the spaces helper then already returns the object
    const data = typeof res?.json === "function" ? await res.json() : (res || {});
    return { file, name: data.name || file.replace(/\.json$/, ""), tracks: Array.isArray(data.tracks) ? data.tracks : [] };
  }
  async function spSavePlaylist(pl) {
    await spq("/fs/write", { method: "POST", body: JSON.stringify({
      path: SP_PL_DIR + "/" + pl.file, text: JSON.stringify({ name: pl.name, tracks: pl.tracks }, null, 1) }) });
  }
  async function spNewPlaylist() {
    const name = await uiPrompt("New playlist", { placeholder: "Name" });
    if (!name?.trim()) return null;
    const file = name.trim().replace(/[\\/:*?"<>|]+/g, "_") + ".json";
    const pl = { file, name: name.trim(), tracks: [] };
    try { await spSavePlaylist(pl); return pl; } catch (e) { window.notify?.(e.message, "error"); return null; }
  }

  async function playSpaceIndex(i) {
    if (i < 0 || i >= spaceQueue.length) return;
    spaceIndex = i;
    const tr = spaceQueue[i];
    let url;
    try { url = await spApi().blobUrl(`/api/spaces/fs/download?path=${spEnc(tr.path)}&inline=1`); }
    catch (e) { window.notify?.(`„${tr.title}“: ${e.message}`, "error"); return; }
    if (spaceUrl) URL.revokeObjectURL(spaceUrl);
    spaceUrl = url;
    playMedia(url, tr.title, `☁️ Space · ${i + 1}/${spaceQueue.length}`, /\.(mp4|webm)$/i.test(tr.path),
      () => playSpaceIndex(shuffleOn ? Math.floor(Math.random() * spaceQueue.length) : spaceIndex + 1));
    currentSource = null;
    saveBtn.style.display = "none";
    if (libTab === "space") drawLib();
  }
  function playSpaceQueue(tracks, start = 0) {
    if (!tracks.length) { window.notify?.("No playable files", "info"); return; }
    spaceQueue = tracks;
    playSpaceIndex(start);
  }

  async function drawSpaceTab() {
    if (!spApi()) { libBodyEl.innerHTML = `<div style="font-size:12px;color:#8ea2c6">The module “Spaces” is not active.</div>`; return; }
    libBodyEl.innerHTML = `<div style="font-size:12px;color:#8ea2c6">Lade …</div>`;
    if (spacePlaylist) return drawSpacePlaylist();
    await spEnsureDirs();
    let listing;
    try { listing = await spq(`/fs/list?path=${spEnc(spacePath)}`); }
    catch (e) {
      libBodyEl.innerHTML = `<div style="font-size:12px;color:#ff8a8a">${esc(e.message)}</div>
        <button class="btn btn-sm" id="ap-sp-home" style="margin-top:6px">To ${esc(SP_ROOT)}</button>`;
      libBodyEl.querySelector("#ap-sp-home").addEventListener("click", () => { spacePath = SP_ROOT; drawLib(); });
      return;
    }
    const pls = await spPlaylists();
    const folders = listing.entries.filter((e) => e.is_dir && !(spacePath === SP_ROOT && e.name === "Playlists"));
    const songs = listing.entries.filter((e) => !e.is_dir && SP_AUDIO.test(e.name));
    const tracks = songs.map((e) => ({ path: spacePath + "/" + e.name, title: e.name.replace(/\.[^.]+$/, "") }));
    const playingPath = spaceQueue[spaceIndex]?.path;
    libBodyEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin:4px 2px">
        <span style="font-size:11px;color:#8ea2c6">PLAYLISTS</span>
        <button class="btn btn-sm" id="ap-sp-newpl">＋ Playlist</button></div>
      ${pls.map((p) => `<div data-sppl="${esc(p.name)}">${libRow("🗂", p.name.replace(/\.json$/, ""), "Playlist im Space")}</div>`).join("")
        || `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">No playlist yet.</div>`}
      <div style="display:flex;align-items:center;gap:6px;margin:12px 2px 4px">
        ${spacePath.includes("/") ? `<button class="btn btn-sm btn-icon" id="ap-sp-up" title="Up">↑</button>` : ""}
        <span style="font-size:11px;color:#8ea2c6;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">📂 ${esc(spacePath)}</span>
      </div>
      ${folders.map((f) => `<div data-spdir="${esc(f.name)}">${libRow("📁", f.name, "Folder")}</div>`).join("")}
      ${tracks.map((tr, i) => `<div data-spsong="${i}">${libRow("🎵", tr.title, tr.path === playingPath ? "▶ playing" : "",
        `<button class="btn-tool" data-spadd="${i}" title="Add to playlist">＋</button>`)}</div>`).join("")}
      ${!folders.length && !tracks.length ? `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">No songs in this folder.</div>` : ""}
      <div style="display:flex;gap:6px;margin-top:8px">
        <button class="btn btn-sm" id="ap-sp-playall" style="flex:1" ${tracks.length ? "" : "disabled"}>▶ Play folder</button>
        <button class="btn btn-sm" id="ap-sp-upload" style="flex:1" ${listing.writable ? "" : "disabled"}>⬆️ Upload</button>
      </div>
      <div style="font-size:10.5px;color:#8ea2c6;margin-top:4px">Songs live in your space (also reachable via explorer/relay).</div>
      <input type="file" id="ap-sp-file" accept="audio/*,video/*" multiple hidden />`;
    libBodyEl.querySelector("#ap-sp-up")?.addEventListener("click", () => { spacePath = spacePath.split("/").slice(0, -1).join("/"); drawLib(); });
    libBodyEl.querySelectorAll("[data-spdir]").forEach((el) => el.addEventListener("click", () => { spacePath += "/" + el.dataset.spdir; drawLib(); }));
    libBodyEl.querySelectorAll("[data-spsong]").forEach((el) => el.addEventListener("click", (e) => {
      if (e.target.closest("[data-spadd]")) return;
      playSpaceQueue(tracks, +el.dataset.spsong);
    }));
    libBodyEl.querySelector("#ap-sp-playall").addEventListener("click", () => playSpaceQueue(tracks, 0));
    libBodyEl.querySelectorAll("[data-sppl]").forEach((el) => el.addEventListener("click", async () => {
      const file = pls.find((p) => p.name === el.dataset.sppl)?.name;
      try { spacePlaylist = await spReadPlaylist(file); drawLib(); } catch (e) { window.notify?.(e.message, "error"); }
    }));
    libBodyEl.querySelector("#ap-sp-newpl").addEventListener("click", async () => { if (await spNewPlaylist()) drawLib(); });
    libBodyEl.querySelectorAll("[data-spadd]").forEach((b) => b.addEventListener("click", async (e) => {
      e.stopPropagation();
      const tr = tracks[+b.dataset.spadd];
      const opts = pls.map((p) => ({ label: "🗂 " + p.name.replace(/\.json$/, ""), value: p.name }));
      opts.push({ label: "＋ New playlist …", value: "__new__" });
      const pick = await uiChoice(`Add “${tr.title}” to …`, opts);
      if (!pick) return;
      try {
        const pl = pick === "__new__" ? await spNewPlaylist() : await spReadPlaylist(pick);
        if (!pl) return;
        pl.tracks.push(tr);
        await spSavePlaylist(pl);
        window.notify?.(`Added to “${pl.name}”`, "success");
        drawLib();
      } catch (x) { window.notify?.(x.message, "error"); }
    }));
    const upIn = libBodyEl.querySelector("#ap-sp-file");
    libBodyEl.querySelector("#ap-sp-upload").addEventListener("click", () => upIn.click());
    upIn.addEventListener("change", async () => {
      const files = [...upIn.files];
      if (!files.length) return;
      const fd = new FormData();
      fd.append("path", spacePath);
      files.forEach((f) => fd.append("files", f));
      try { await spq("/fs/upload", { method: "POST", body: fd }); window.notify?.(`${files.length} song(s) uploaded`, "success"); }
      catch (e) { window.notify?.("Upload failed: " + e.message, "error"); }
      drawLib();
    });
  }

  function drawSpacePlaylist() {
    const pl = spacePlaylist;
    const playingPath = spaceQueue[spaceIndex]?.path;
    libBodyEl.innerHTML = `
      <div style="display:flex;gap:6px;align-items:center;margin:4px 2px 8px">
        <button class="btn btn-sm btn-icon" id="ap-spl-back" title="Back">←</button>
        <b style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">🗂 ${esc(pl.name)}</b>
        <button class="btn btn-sm btn-danger btn-icon" id="ap-spl-del" title="Delete playlist">🗑</button></div>
      ${pl.tracks.map((tr, i) => `<div data-spltrack="${i}">${libRow("🎵", tr.title, tr.path === playingPath ? "▶ playing" : tr.path,
        `<button class="btn-tool" data-splup="${i}" title="Move up">↑</button><button class="btn-tool" data-splrm="${i}" title="Remove">✕</button>`)}</div>`).join("")
        || `<div style="font-size:11.5px;color:#8ea2c6;padding:2px 4px">Empty – add songs with “＋” in the folder view.</div>`}
      <button class="btn btn-sm btn-block" id="ap-spl-play" style="margin-top:8px" ${pl.tracks.length ? "" : "disabled"}>▶ Play playlist</button>`;
    libBodyEl.querySelector("#ap-spl-back").addEventListener("click", () => { spacePlaylist = null; drawLib(); });
    libBodyEl.querySelector("#ap-spl-play").addEventListener("click", () => playSpaceQueue(pl.tracks, 0));
    libBodyEl.querySelectorAll("[data-spltrack]").forEach((el) => el.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      playSpaceQueue(pl.tracks, +el.dataset.spltrack);
    }));
    const save = async () => { try { await spSavePlaylist(pl); } catch (e) { window.notify?.(e.message, "error"); } drawLib(); };
    libBodyEl.querySelectorAll("[data-splrm]").forEach((b) => b.addEventListener("click", () => { pl.tracks.splice(+b.dataset.splrm, 1); save(); }));
    libBodyEl.querySelectorAll("[data-splup]").forEach((b) => b.addEventListener("click", () => {
      const i = +b.dataset.splup; if (i < 1) return;
      [pl.tracks[i - 1], pl.tracks[i]] = [pl.tracks[i], pl.tracks[i - 1]]; save();
    }));
    libBodyEl.querySelector("#ap-spl-del").addEventListener("click", async () => {
      if (!(await uiConfirm(`Delete playlist “${pl.name}”?`, { description: "The songs themselves are kept.", okText: "Delete", danger: true }))) return;
      try { await spq("/fs/delete", { method: "POST", body: JSON.stringify({ path: SP_PL_DIR + "/" + pl.file }) }); spacePlaylist = null; drawLib(); }
      catch (e) { window.notify?.(e.message, "error"); }
    });
  }

  function bindDelete() {
    // Set/remove the star - allowed for every visible entry.
    libBodyEl.querySelectorAll("[data-libfav]").forEach((b) =>
      b.addEventListener("click", async (e) => {
        e.preventDefault(); e.stopPropagation();
        try {
          const updated = await api.toggleMediaFavorite(b.dataset.libfav);
          const it = libItems.find((x) => x.id === updated.id);
          if (it) it.favorite = updated.favorite;
          drawLib();
        } catch (err) { window.notify?.(err.message, "error"); }
      }));
    libBodyEl.querySelectorAll("[data-libshare]").forEach((b) =>
      b.addEventListener("click", async (e) => {
        e.preventDefault(); e.stopPropagation();
        const it = libItems.find((x) => x.id === b.dataset.libshare);
        if (!it) return;
        try {
          await api.updateMedia(it.id, { shared: !it.shared });
          window.notify?.(!it.shared ? t("u_fur_alle_freigegeben") : "Private again", "success", 2500);
          await loadLibItems(); drawLib();
        } catch (err) { window.notify?.(err.message, "error"); }
      }));
    libBodyEl.querySelectorAll("[data-libdel]").forEach((b) =>
      b.addEventListener("click", async (e) => {
        e.preventDefault(); e.stopPropagation();
        if (!(await uiConfirm("Remove the entry from the library?",
              { okText: "Remove", danger: true }))) return;
        try { await api.deleteMedia(b.dataset.libdel); await loadLibItems(); drawLib(); }
        catch (err) { window.notify?.(err.message, "error"); }
      }));
  }

  // ---------------- start view of the STAGE ----------------
  // (only the stage - the library stays)
  function showHome() {
    cleanup();
    currentKind = null;
    titleEl.textContent = ""; subEl.textContent = "";
    controls.style.display = "none";
    progressRow.style.display = "none";
    saveBtn.style.display = "none";
    stage.innerHTML = `
      <div style="max-width:520px;width:100%;text-align:center">
        <div style="font-size:56px;margin-bottom:4px">🎧</div>
        <div style="font-weight:800;font-size:18px;margin-bottom:2px">${t("ap_what_listen")}</div>
        <div style="color:#8ea2c6;font-size:12.5px;line-height:1.6">
          ${t("ap_welcome_hint")}
        </div>
      </div>`;
  }

  function cleanup() {
    clearInterval(progressTimer); progressTimer = null;
    try { yt?.stopVideo?.(); } catch {}
    try { yt?.destroy(); } catch {}
    yt = null;
    if (audio) {
      // End hard: pause, empty the source and reload - otherwise a
      // running stream can keep playing in the background.
      try { audio.pause(); } catch {}
      try { audio.src = ""; audio.load(); } catch {}
      try { audio.remove(); } catch {}
      audio = null;
    }
    if (mediaEl) {
      try { mediaEl.pause(); } catch {}
      // Release blob URLs again, otherwise the file stays in memory.
      try { if (mediaEl.src.startsWith("blob:")) URL.revokeObjectURL(mediaEl.src); } catch {}
      try { mediaEl.src = ""; mediaEl.load(); } catch {}
      try { mediaEl.remove(); } catch {}
      mediaEl = null;
    }
    clearInterval(spProgressTimer); spProgressTimer = null;
    if (spPlayer) {
      // Only pause + disconnect; the instance is rebuilt at the next Spotify start
      // (disconnect releases the device).
      try { spPlayer.pause?.(); } catch {}
      try { spPlayer.disconnect?.(); } catch {}
      spPlayer = null; spDeviceId = null;
    }
    shuffleOn = false; spShuffle = false;
    shuffleBtn.classList.remove("active");
    playBtn.textContent = "▶";
    // "Save" always only applies to the source CURRENTLY playing.
    currentSource = null;
    saveBtn.style.display = "none";
  }
  // From now on this instance is the "active" one - an instance rendered later
  // calls this stopper before it starts itself.
  _activePlayerStop = cleanup;

  // ---------------- YouTube ----------------
  async function playYouTube(src) {
    cleanup();
    currentKind = "youtube";
    stage.innerHTML = `<div style="width:100%;max-width:860px;aspect-ratio:16/9;border-radius:14px;overflow:hidden;
      box-shadow:0 12px 40px rgba(0,0,0,.55);background:#000" id="ap-yt-frame">
      <div style="display:flex;align-items:center;justify-content:center;height:100%;color:#8ea2c6">⏳ ${t("ap_yt_loading")}</div></div>`;
    titleEl.textContent = ""; subEl.textContent = "YouTube";
    try {
      const YT = await loadYouTubeApi();
      const holder = document.createElement("div");
      stage.querySelector("#ap-yt-frame").innerHTML = "";
      stage.querySelector("#ap-yt-frame").appendChild(holder);
      yt = new YT.Player(holder, {
        width: "100%", height: "100%",
        videoId: src.video || undefined,
        playerVars: {
          listType: src.list ? "playlist" : undefined,
          list: src.list || undefined,
          autoplay: 1, rel: 0,
        },
        events: {
          onReady: () => {
            yt.setVolume(+volEl.value);
            controls.style.display = "flex";
            progressRow.style.display = "flex";
            startProgress();
          },
          onStateChange: (e) => {
            playBtn.textContent = e.data === 1 ? "⏸" : "▶";
            const d = yt.getVideoData?.() || {};
            if (d.title) titleEl.textContent = d.title;
            const pl = yt.getPlaylist?.() || [];
            subEl.textContent = pl.length
              ? `YouTube playlist · title ${(yt.getPlaylistIndex?.() ?? 0) + 1}/${pl.length}${shuffleOn ? " · 🔀" : ""}`
              : "YouTube";
          },
        },
      });
    } catch (e) {
      stage.innerHTML = `<div style="color:#ff8ba0">⚠ ${esc(e.message)}</div>`;
    }
  }

  // ---------------- Spotify ----------------
  let spPlayer = null, spDeviceId = null, spShuffle = false;

  function playSpotify(src) {
    // Signed in? -> full player with own controls (Premium needed).
    // Otherwise: official embed + login hint.
    if (spotifyLoggedIn()) playSpotifyFull(src);
    else playSpotifyEmbed(src, true);
  }

  function playSpotifyEmbed(src, showLoginHint) {
    cleanup();
    currentKind = "spotify";
    controls.style.display = "none";      // Spotify is controlled in the widget itself
    progressRow.style.display = "none";
    const tall = src.type === "track" || src.type === "episode" ? 152 : 420;
    stage.innerHTML = `
      <div style="width:100%;max-width:680px">
        <iframe src="https://open.spotify.com/embed/${src.type}/${src.id}?theme=0"
          width="100%" height="${tall}" frameborder="0" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
          style="border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.55)"></iframe>
        <div style="color:#8ea2c6;font-size:11px;text-align:center;margin-top:8px">
          ${showLoginHint
            ? `Tip: with <b>Spotify login</b> (button top right) and Premium the
               player plays full titles with own controls (play/skip/shuffle).`
            : `Full player not available - playback runs in the Spotify widget.`}
        </div>
      </div>`;
    titleEl.textContent = "Spotify"; subEl.textContent = src.type;
  }

  async function playSpotifyFull(src) {
    cleanup();
    currentKind = "spotify-full";
    spShuffle = false;
    stage.innerHTML = `<div style="color:#8ea2c6">⏳ Connecting to Spotify…</div>`;
    titleEl.textContent = ""; subEl.textContent = "Spotify";
    try {
      const Spotify = await loadSpotifySdk();
      // Create the player only once per window and reuse it.
      if (!spPlayer) {
        spPlayer = new Spotify.Player({
          name: "BYTERA RMM Player",
          volume: (+volEl.value) / 100,
          getOAuthToken: (cb) => { getSpotifyToken().then((tok) => cb(tok || "")); },
        });
        spDeviceId = await new Promise((resolve, reject) => {
          spPlayer.addListener("ready", ({ device_id }) => resolve(device_id));
          spPlayer.addListener("initialization_error", (e) => reject(new Error(e.message)));
          spPlayer.addListener("authentication_error", (e) => reject(new Error("Login expired: " + e.message)));
          spPlayer.addListener("account_error", () =>
            reject(Object.assign(new Error(t("u_spotify_premium_notig_fur_den_voll")), { noPremium: true })));
          spPlayer.addListener("player_state_changed", onSpState);
          spPlayer.connect();
          setTimeout(() => reject(new Error("Spotify-Player Timeout")), 15000);
        });
      }
      // Start playback of the URI on OUR device.
      const uri = `spotify:${src.type}:${src.id}`;
      const body = src.type === "track" ? { uris: [uri] } : { context_uri: uri };
      await spotifyApi(`/me/player/play?device_id=${spDeviceId}`, {
        method: "PUT", body: JSON.stringify(body) });
      stage.innerHTML = `
        <div style="display:flex;gap:22px;align-items:flex-start;flex-wrap:wrap;justify-content:center">
          <div style="text-align:center">
            <img id="ap-sp-cover" style="width:250px;height:250px;border-radius:14px;object-fit:cover;
              box-shadow:0 12px 44px rgba(0,0,0,.6);background:#132132" />
            <div style="color:#1DB954;font-size:11px;margin-top:10px;font-weight:700">● Spotify Premium · Vollplayer</div>
          </div>
          <!-- queue: filled by drawSpotifyQueue() from the player state -->
          <div id="ap-sp-queue" style="min-width:230px;max-width:320px;max-height:270px;overflow:auto;text-align:left"></div>
        </div>`;
      controls.style.display = "flex";
      progressRow.style.display = "flex";
      startSpProgress();
    } catch (e) {
      if (e.noPremium) {
        window.notify?.("No Spotify Premium - showing the widget instead", "warn", 5000);
        playSpotifyEmbed(src, false);
      } else {
        stage.innerHTML = `<div style="color:#ff8ba0">⚠ ${esc(e.message)}</div>`;
      }
    }
  }

  function onSpState(st) {
    if (!st || currentKind !== "spotify-full") return;
    playBtn.textContent = st.paused ? "▶" : "⏸";
    const tr = st.track_window?.current_track;
    if (tr) {
      titleEl.textContent = tr.name;
      subEl.textContent = tr.artists?.map((a) => a.name).join(", ") + (spShuffle ? " · 🔀" : "");
      const img = stage.querySelector("#ap-sp-cover");
      const art = tr.album?.images?.[0]?.url;
      if (img && art && img.src !== art) img.src = art;
    }
    const dur = (st.duration || 0) / 1000, cur = (st.position || 0) / 1000;
    if (dur > 0 && !seeking) progressEl.value = Math.round((cur / dur) * 1000);
    curEl.textContent = fmtTime(cur);
    durEl.textContent = fmtTime(dur);
    drawSpotifyQueue(st);
  }

  // Queue: the Spotify SDK delivers the next titles in the state
  // (track_window.next_tracks). We show them below the cover - so you
  // see what is coming without opening the Spotify app.
  function drawSpotifyQueue(st) {
    const box = stage.querySelector("#ap-sp-queue");
    if (!box) return;
    const next = st.track_window?.next_tracks || [];
    if (!next.length) {
      box.innerHTML = `<div style="font-size:11.5px;color:#8ea2c6">The queue is empty.</div>`;
      return;
    }
    box.innerHTML = `
      <div style="font-size:11px;color:#8ea2c6;margin:0 2px 5px">${t("ap_up_next")} (${next.length})</div>
      ${next.slice(0, 8).map((tr, i) => `
        <div style="display:flex;gap:8px;align-items:center;padding:4px 6px;border-radius:8px;
             background:rgba(255,255,255,.05);margin-bottom:4px">
          <span style="font-size:11px;color:#8ea2c6;width:14px;text-align:right">${i + 1}</span>
          <span style="flex:1;min-width:0;display:flex;flex-direction:column;line-height:1.2">
            <span style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(tr.name || "")}</span>
            <span style="font-size:10.5px;color:#8ea2c6;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc((tr.artists || []).map((a) => a.name).join(", "))}</span>
          </span>
        </div>`).join("")}`;
  }

  let spProgressTimer = null;
  function startSpProgress() {
    clearInterval(spProgressTimer);
    spProgressTimer = setInterval(async () => {
      if (currentKind !== "spotify-full" || !spPlayer || seeking) return;
      const st = await spPlayer.getCurrentState().catch(() => null);
      if (st) onSpState(st);
    }, 1000);
  }

  // play() with autoplay fallback: browsers block sound until the user has
  // clicked on the page (e.g. music "on login" after a reload with a saved
  // session). Then playback starts with the first click/key press anywhere.
  function playOrWait(el, restoreSub) {
    el.play().catch((e) => {
      if (!e || e.name !== "NotAllowedError") { subEl.textContent = "⚠ " + (e?.message || e); return; }
      subEl.textContent = "▶ Click anywhere to start playback";
      const go = () => {
        document.removeEventListener("pointerdown", go, true);
        document.removeEventListener("keydown", go, true);
        if (!el.isConnected && el !== audio && el !== mediaEl) return;   // player switched meanwhile
        el.play().then(() => { subEl.textContent = restoreSub ?? ""; })
          .catch((err) => { subEl.textContent = "⚠ " + err.message; });
      };
      document.addEventListener("pointerdown", go, true);
      document.addEventListener("keydown", go, true);
    });
  }

  // ---------------- radio / direct stream ----------------
  function playStream(url, title, sub) {
    cleanup();
    currentKind = "stream";
    audio = document.createElement("audio");
    audio.src = url;
    audio.volume = (+volEl.value) / 100;
    playOrWait(audio, sub || "");
    stage.innerHTML = `
      <div style="text-align:center">
        <div style="width:190px;height:190px;border-radius:50%;margin:0 auto 16px;display:flex;align-items:center;
          justify-content:center;font-size:70px;background:conic-gradient(#3ecf8e,#4da6ff,#c77dff,#3ecf8e);
          box-shadow:0 0 60px #3ecf8e44;animation:apSpin 14s linear infinite">
          <div style="width:170px;height:170px;border-radius:50%;background:#0a1420;display:flex;align-items:center;justify-content:center">📻</div>
        </div>
        <style>@keyframes apSpin { to { transform:rotate(360deg) } }</style>
        <div class="ap-eq" id="ap-eq" style="justify-content:center">
          ${[0,1,2,3,4,5,6].map((i) => `<span style="height:${10 + (i % 4) * 11}px;animation-delay:${i * 0.12}s"></span>`).join("")}
        </div>
      </div>`;
    titleEl.textContent = title || "Stream";
    subEl.textContent = sub || url;
    controls.style.display = "flex";
    // Timeline: a real live stream has no length (duration = Infinity),
    // a streamed FILE does. Therefore it is no longer hidden across the board
    // but asked - as soon as the browser reports a finite duration,
    // the bar appears including seeking.
    progressRow.style.display = "none";
    mediaEl = audio;                       // seeking/progress use mediaEl
    const updateStreamTimeline = () => {
      const dur = audio.duration;
      const finite = Number.isFinite(dur) && dur > 0;
      progressRow.style.display = finite ? "flex" : "none";
      if (finite) {
        durEl.textContent = fmtTime(dur);
        if (!seeking) progressEl.value = Math.round((audio.currentTime / dur) * 1000);
      } else {
        // Live: show the elapsed time instead of the remaining time.
        durEl.textContent = "live";
      }
      curEl.textContent = fmtTime(audio.currentTime || 0);
    };
    ["loadedmetadata", "durationchange", "timeupdate", "progress"].forEach((ev) =>
      audio.addEventListener(ev, updateStreamTimeline));
    updateStreamTimeline();
    playBtn.textContent = "⏸";
    audio.addEventListener("playing", () => {
      playBtn.textContent = "⏸";
      stage.querySelector("#ap-eq")?.classList.remove("paused");
    });
    audio.addEventListener("pause", () => {
      playBtn.textContent = "▶";
      stage.querySelector("#ap-eq")?.classList.add("paused");
    });
    audio.addEventListener("error", () => { subEl.textContent = t("u_stream_nicht_erreichbar"); });
  }

  // ---------------- local files (MP3/MP4) ----------------
  // Audio gets a record look, video a real <video> element.
  // The progress bar works quite normally here (seeking included).
  let mediaEl = null;            // <audio> or <video> for local playback

  function playMedia(url, title, sub, isVideo, onEnded) {
    cleanup();
    currentKind = "local";
    if (isVideo) {
      stage.innerHTML = `<video id="ap-video" style="width:100%;max-width:860px;max-height:100%;
        border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.55);background:#000" controls></video>`;
      mediaEl = stage.querySelector("#ap-video");
      mediaEl.controls = false;         // we control via our own buttons
    } else {
      stage.innerHTML = `
        <div style="text-align:center">
          <div style="width:190px;height:190px;border-radius:50%;margin:0 auto 16px;display:flex;align-items:center;
            justify-content:center;font-size:66px;background:conic-gradient(#c77dff,#4da6ff,#3ecf8e,#c77dff);
            box-shadow:0 0 60px #4da6ff44;animation:apSpin 16s linear infinite">
            <div style="width:170px;height:170px;border-radius:50%;background:#0a1420;display:flex;align-items:center;justify-content:center">🎵</div>
          </div>
          <style>@keyframes apSpin { to { transform:rotate(360deg) } }</style>
          <div class="ap-eq" id="ap-eq" style="justify-content:center">
            ${[0,1,2,3,4,5,6].map((i) => `<span style="height:${10 + (i % 4) * 11}px;animation-delay:${i * 0.12}s"></span>`).join("")}
          </div>
        </div>`;
      mediaEl = document.createElement("audio");
    }
    mediaEl.src = url;
    mediaEl.volume = (+volEl.value) / 100;
    playOrWait(mediaEl, sub || "");
    titleEl.textContent = title;
    subEl.textContent = sub || "";
    controls.style.display = "flex";
    progressRow.style.display = "flex";
    playBtn.textContent = "⏸";
    mediaEl.addEventListener("play", () => {
      playBtn.textContent = "⏸";
      stage.querySelector("#ap-eq")?.classList.remove("paused");
    });
    mediaEl.addEventListener("pause", () => {
      playBtn.textContent = "▶";
      stage.querySelector("#ap-eq")?.classList.add("paused");
    });
    mediaEl.addEventListener("timeupdate", () => {
      if (seeking || !mediaEl?.duration) return;
      progressEl.value = Math.round((mediaEl.currentTime / mediaEl.duration) * 1000);
      curEl.textContent = fmtTime(mediaEl.currentTime);
      durEl.textContent = fmtTime(mediaEl.duration);
    });
    mediaEl.addEventListener("ended", () => onEnded?.());
    mediaEl.addEventListener("error", () => { subEl.textContent = t("u_datei_nicht_abspielbar"); });
  }

  // File from your own computer (no upload) - blob URL, playlist capable.
  function playLocalIndex(i) {
    if (i < 0 || i >= localQueue.length) return;
    localIndex = i;
    const f = localQueue[i];
    const url = URL.createObjectURL(f);
    playMedia(url, f.name, `${t("ap_local_file")} · ${i + 1}/${localQueue.length}`,
      (f.type || "").startsWith("video"),
      () => playLocalIndex(shuffleOn
        ? Math.floor(Math.random() * localQueue.length) : localIndex + 1));
    currentSource = null;            // a local file cannot be "saved"
    saveBtn.style.display = "none";
    if (libTab === "local") drawLib();
  }

  // File from the server library (with range support -> seeking works).
  function playServerFile(item, onEnded) {
    playMedia(api.mediaFileUrl(item.id), item.title,
      `Library · ${item.owner_name}`, (item.mime || "").startsWith("video"), onEnded);
    currentSource = null;
    saveBtn.style.display = "none";
  }

  // ---------------- progress (YouTube) ----------------
  let seeking = false;
  function startProgress() {
    clearInterval(progressTimer);
    progressTimer = setInterval(() => {
      if (!yt?.getDuration || seeking) return;
      const dur = yt.getDuration() || 0;
      const cur = yt.getCurrentTime?.() || 0;
      if (dur > 0) progressEl.value = Math.round((cur / dur) * 1000);
      curEl.textContent = fmtTime(cur);
      durEl.textContent = fmtTime(dur);
    }, 500);
  }
  progressEl.addEventListener("input", () => { seeking = true; });
  progressEl.addEventListener("change", async () => {
    if (currentKind === "youtube" && yt?.getDuration) {
      yt.seekTo((progressEl.value / 1000) * yt.getDuration(), true);
    } else if (currentKind === "spotify-full" && spPlayer) {
      const st = await spPlayer.getCurrentState().catch(() => null);
      if (st?.duration) spPlayer.seek((progressEl.value / 1000) * st.duration);
    } else if (currentKind === "local" && mediaEl?.duration) {
      mediaEl.currentTime = (progressEl.value / 1000) * mediaEl.duration;
    }
    seeking = false;
  });

  // ---------------- Controls ----------------
  playBtn.addEventListener("click", () => {
    if (currentKind === "youtube" && yt) {
      yt.getPlayerState() === 1 ? yt.pauseVideo() : yt.playVideo();
    } else if (currentKind === "spotify-full" && spPlayer) {
      spPlayer.togglePlay();
    } else if (currentKind === "local" && mediaEl) {
      mediaEl.paused ? mediaEl.play() : mediaEl.pause();
    } else if (audio) {
      audio.paused ? audio.play() : audio.pause();
    }
  });
  body.querySelector("#ap-next").addEventListener("click", () => {
    if (currentKind === "youtube") yt?.nextVideo?.();
    else if (currentKind === "spotify-full") spPlayer?.nextTrack?.();
    else if (currentKind === "local" && localQueue.length) {
      playLocalIndex(shuffleOn ? Math.floor(Math.random() * localQueue.length)
                               : (localIndex + 1) % localQueue.length);
    }
  });
  body.querySelector("#ap-prev").addEventListener("click", () => {
    if (currentKind === "youtube") yt?.previousVideo?.();
    else if (currentKind === "spotify-full") spPlayer?.previousTrack?.();
    else if (currentKind === "local" && localQueue.length) {
      playLocalIndex((localIndex - 1 + localQueue.length) % localQueue.length);
    }
  });
  shuffleBtn.addEventListener("click", async () => {
    if (currentKind === "youtube" && yt?.setShuffle) {
      shuffleOn = !shuffleOn;
      yt.setShuffle(shuffleOn);
      shuffleBtn.classList.toggle("active", shuffleOn);
      window.notify?.(shuffleOn ? "🔀 Shuffle on" : "Shuffle off", "info", 2000);
    } else if (currentKind === "local") {
      shuffleOn = !shuffleOn;
      shuffleBtn.classList.toggle("active", shuffleOn);
      window.notify?.(shuffleOn ? "🔀 Shuffle on" : "Shuffle off", "info", 2000);
    } else if (currentKind === "spotify-full") {
      spShuffle = !spShuffle;
      try {
        await spotifyApi(`/me/player/shuffle?state=${spShuffle}&device_id=${spDeviceId}`, { method: "PUT" });
        shuffleBtn.classList.toggle("active", spShuffle);
        window.notify?.(spShuffle ? "🔀 Shuffle on" : "Shuffle off", "info", 2000);
      } catch (e) { spShuffle = !spShuffle; window.notify?.(e.message, "error"); }
    }
  });
  volEl.addEventListener("input", () => {
    if (yt?.setVolume) yt.setVolume(+volEl.value);
    if (audio) audio.volume = (+volEl.value) / 100;
    if (mediaEl) mediaEl.volume = (+volEl.value) / 100;
    if (spPlayer) spPlayer.setVolume((+volEl.value) / 100).catch(() => {});
  });

  // ---------------- Laden ----------------
  function loadFromInput() {
    const raw = body.querySelector("#ap-url").value.trim();
    const src = parseSource(raw);
    if (!src) { window.notify?.(t("u_link_nicht_erkannt_youtube_spotify"), "warn"); return; }
    if (src.kind === "youtube") {
      playYouTube(src);
      setSource({ kind: "youtube", title: src.list ? "YouTube-Playlist" : "YouTube-Video",
                  subtitle: src.list ? "Playlist" : "Video", url: raw });
    } else if (src.kind === "spotify") {
      playSpotify(src);
      setSource({ kind: "spotify", title: `Spotify-${src.type}`, subtitle: src.type, url: raw });
    } else {
      playStream(src.url, "🎶 Stream", src.url);
      setSource({ kind: "radio", title: "Stream", subtitle: "", url: src.url });
    }
  }

  // Remembers the running source and shows "⭐ Save".
  function setSource(src) {
    currentSource = src;
    saveBtn.style.display = src ? "inline-block" : "none";
  }
  saveBtn.addEventListener("click", async () => {
    if (!currentSource) return;
    const name = await uiPrompt("Save in the library", {
      description: t("u_unter_welchem_namen_soll_der_eintr"),
      value: titleEl.textContent || currentSource.title });
    if (name === null) return;
    try {
      await api.addMedia({ ...currentSource, title: (name || currentSource.title).trim() });
      window.notify?.("Saved in the library", "success");
      await loadLibItems();
      libTab = currentSource.kind === "spotify" ? "spotify" : currentSource.kind;
      if (libTab === "spotify") libTab = "youtube";   // the Spotify tab shows the account
      toggleLib(true); drawLib();
    } catch (e) { window.notify?.(e.message, "error"); }
  });
  body.querySelector("#ap-load").addEventListener("click", loadFromInput);
  body.querySelector("#ap-url").addEventListener("keydown", (e) => {
    if (e.key === "Enter") loadFromInput();
  });

  // ---- Spotify login chip (ALWAYS visible; explains itself) ----
  const spBtn = body.querySelector("#ap-spotify");
  let spState = { clientId: "", error: null };
  async function refreshSpotifyChip() {
    const { getSpotifyConfigState } = await import("./spotify.js");
    spState = await getSpotifyConfigState();
    spBtn.style.display = "inline-block";
    if (spotifyLoggedIn()) {
      spBtn.textContent = "🟢 Spotify connected · Sign out";
      spBtn.title = t("u_spotify_verbindung_trennen");
    } else if (spState.clientId) {
      spBtn.textContent = "🎧 Sign in with Spotify";
      spBtn.title = "Connect a Spotify account (Premium = full player)";
    } else {
      spBtn.textContent = "🎧 Set up Spotify…";
      spBtn.title = t("u_spotify_login_ist_noch_nicht_einge");
    }
  }
  spBtn.addEventListener("click", async () => {
    if (spotifyLoggedIn()) {
      spotifyLogout();
      if (currentKind === "spotify-full") showHome();
      // Shows the complete setup on the stage - with the EXACT URI that
  // must be in the Spotify dashboard, and a copy button. That is much
  // more helpful than a short toast that disappears again.
  function showSpotifySetup(diag) {
    cleanup();
    currentKind = null;
    controls.style.display = "none";
    progressRow.style.display = "none";
    titleEl.textContent = t("ap_sp_setup"); subEl.textContent = "";
    const uri = diag.redirectUri || (window.location.origin + "/");
    const problem = diag.uriError
      ? esc(diag.uriError)
      : !diag.schemeOk
        ? t("ap_sp_scheme_bad", {
             uri: `<code>${esc(uri)}</code>`,
             loopback: `<code>${esc(`http://127.0.0.1:${window.location.port || "80"}/`)}</code>`,
           })
        : "";
    stage.innerHTML = `
      <div style="max-width:620px;width:100%;font-size:13px;line-height:1.6">
        <div style="font-size:34px;text-align:center">🎧</div>
        <div style="font-weight:800;font-size:16px;text-align:center;margin-bottom:10px">
          ${t("ap_sp_setup")}</div>
        ${problem ? `<div style="background:rgba(255,77,109,.14);border:1px solid #ff4d6d;
          border-radius:10px;padding:9px 12px;margin-bottom:12px">⚠ ${problem}</div>` : ""}
        <div style="background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.14);
             border-radius:10px;padding:10px 12px;margin-bottom:12px">
          <div style="color:#8ea2c6;font-size:11.5px;margin-bottom:4px">
            ${t("ap_sp_uri_sent")}
            (${diag.fromSetting ? t("ap_sp_from_setting") : t("ap_sp_from_page")}):</div>
          <div style="display:flex;gap:6px;align-items:center">
            <code id="ap-sp-uri" style="flex:1;padding:5px 8px;background:rgba(0,0,0,.35);
              border-radius:6px;overflow-wrap:anywhere">${esc(uri)}</code>
            <button class="btn btn-icon" id="ap-sp-copy" title="${t("copy")}"
              style="flex:none">📋</button>
          </div>
          ${diag.altUri ? `
          <div style="color:#8ea2c6;font-size:11.5px;margin:8px 0 4px">
            ${t("ap_sp_both_hint")}</div>
          <div style="display:flex;gap:6px;align-items:center">
            <code style="flex:1;padding:5px 8px;background:rgba(0,0,0,.35);
              border-radius:6px;overflow-wrap:anywhere">${esc(diag.altUri)}</code>
            <button class="btn btn-icon" id="ap-sp-copy2" title="Copy"
              style="flex:none">📋</button>
          </div>` : ""}
        </div>
        <ol style="margin:0 0 12px 18px;padding:0;color:#c9d6ee">
          <li>${t("ap_sp_step1")}</li>
          <li>${t("ap_sp_step2")}</li>
          <li>${t("ap_sp_step3")}</li>
          <li>${t("ap_sp_step4")}</li>
          <li>${t("ap_sp_step5")}</li>
        </ol>
        <div style="color:#8ea2c6;font-size:12px">
          ${t("ap_sp_http_hint", { url: esc(`http://127.0.0.1:${window.location.port || "80"}/`) })}
        </div>
        <div style="text-align:center;margin-top:14px">
          <button class="btn-primary" id="ap-sp-retry">
            ${t("ap_retry")}</button>
        </div>
      </div>`;
    const copyTo = async (text) => {
      try { await navigator.clipboard.writeText(text); window.notify?.(t("ap_uri_copied"), "success", 2000); }
      catch { window.notify?.(t("u_bitte_manuell_kopieren") + text, "info", 8000); }
    };
    stage.querySelector("#ap-sp-copy").addEventListener("click", () => copyTo(uri));
    stage.querySelector("#ap-sp-copy2")?.addEventListener("click", () => copyTo(diag.altUri));
    stage.querySelector("#ap-sp-retry").addEventListener("click", async () => {
      const d2 = await spotifyDiagnostics();
      if (d2.uriError || !d2.schemeOk) { showSpotifySetup(d2); return; }
      try { await spotifyLogin(); } catch (e) { window.notify?.(e.message, "error", 8000); }
    });
  }

  refreshSpotifyChip();
      window.notify?.("Spotify disconnected", "info");
      return;
    }
    await refreshSpotifyChip();   // get a fresh state (the backend may have been updated meanwhile)
    if (spState.clientId) {
      // Before redirecting check whether the redirect URI fits Spotify at all
      // - otherwise you land on a cryptic Spotify error page
      // ("No redirect URI configured" / "Not matching configuration").
      const diag = await spotifyDiagnostics();
      if (diag.uriError || !diag.schemeOk) { showSpotifySetup(diag); return; }
      // Remember before the redirect, so after a failure from
      // Spotify we can show the guide with the sent URI right away.
      try { sessionStorage.setItem("ap_sp_pending", "1"); } catch {}
      try { await spotifyLogin(); }   // redirects the browser to Spotify
      catch (e) { window.notify?.(e.message, "error", 8000); }
      return;
    }
    // Not set up yet -> show the complete guide on the stage.
    if (!spState.error) { showSpotifySetup(await spotifyDiagnostics()); return; }
    if (spState.error) {
      window.notify?.(
        t("ap_sp_endpoint_missing") + " " +
        t("u_bitte_auth_routes_py_admin_routes_") +
        t("ap_sp_restart_backend") + " (" + spState.error + ")", "error", 12000);
    } else {
      window.notify?.(
        t("ap_sp_setup_toast", { uri: spState.redirectUri || window.location.origin + "/" }),
        "info", 14000);
    }
  });
  refreshSpotifyChip();

  // If the browser just came back from a FAILED Spotify login
  // (Spotify appends ?error=…), we show the guide right away instead of only
  // an error message that is easily overlooked.
  (async () => {
    let pending = false;
    try { pending = sessionStorage.getItem("ap_sp_pending") === "1"; } catch {}
    const err = new URLSearchParams(window.location.search).get("error");
    if (!pending && !err) return;
    try { sessionStorage.removeItem("ap_sp_pending"); } catch {}
    if (err && !spotifyLoggedIn()) {
      window.notify?.("Spotify reported: " + err, "error", 9000);
      showSpotifySetup(await spotifyDiagnostics());
    }
  })();

  // Load and draw the library initially (independent of the stage).
  loadLibItems().then(() => {
    drawLib();
    // Handle the request from the dashboard tile "Music favorites": a
    // favorite was clicked there, the player should play it right away.
    let req = null;
    try {
      const raw = sessionStorage.getItem("rmm-play-request");
      if (raw) { req = JSON.parse(raw); sessionStorage.removeItem("rmm-play-request"); }
    } catch {}
    if (!req) return;
    if (req.type === "playlist") {
      libTab = "lists";
      startPlaylist(playlists.find((p) => p.id === req.id));
    } else {
      libTab = "fav";
      playItem(libItems.find((i) => i.id === req.id));
    }
    drawLib();
    toggleLib(true);
  });

  // Stop playback when the window is closed.
  if (win?.key) registerCleanup(win.key, () => {
    cleanup();
    if (_activePlayerStop === cleanup) _activePlayerStop = null;
  });
  showHome();
}
