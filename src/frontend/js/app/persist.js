// persist.js
// ----------
// Stores the visible UI state in the browser (localStorage), so that after
// a reload / Ctrl+F5 everything looks exactly as before:
//   - which tenants/locations/folders/clients are expanded in the sidebar
//   - which entry is selected in the sidebar
//   - which windows are open (incl. position, size, min/max) and their
//     order (which one is on top)
//
// The state is separated PER USER (the key contains the user name), so that
// different logins in the same browser do not overwrite each other.
//
// Note: this is the real RMM web app (on your server) - localStorage is
// perfectly fine here and the standard way for such UI persistence.

const KEY_PREFIX = "bytera-ui:";
// Permission helper for the hard gating of the edit mode (no import cycle:
// state.js imports nothing itself).
import { hasGlobalPerm } from "./state.js";
let _key = KEY_PREFIX + "anon";
let _enabled = false;
let _saveTimer = null;

// These callbacks deliver/take over the respective partial state. They are
// set by app.js/sidebar.js so that persist.js does not have to know the modules.
let _getExpanded = () => [];
let _setExpanded = () => {};

// Dashboard layout (customizable client view) + edit mode per user.
// Kept completely on the client side (like the rest of the UI state).
let _dashLayout = null;
let _dashEdit = false;
let _fleetWidgets = null;      // user-defined widgets in the fleet dashboard
export function getDashLayout() { return _dashLayout; }
export function setDashLayout(layout) { _dashLayout = layout; }

// --- Layout PROFILES (per user): named client panel layouts, e.g.
// "Physisch" (physical), "VMs", "LXCs". Additionally _clientDashProfiles remembers per
// client WHICH profile is used there ('' / missing = default layout).
let _dashProfiles = {};         // name -> layout
let _clientDashProfiles = {};   // clientId -> profilname
export function getDashProfiles() { return _dashProfiles; }
export function setDashProfiles(p) { _dashProfiles = p || {}; }
export function getClientDashProfile(clientId) { return _clientDashProfiles[clientId] || null; }
export function setClientDashProfile(clientId, name) {
  if (name) _clientDashProfiles[clientId] = name;
  else delete _clientDashProfiles[clientId];
}
export function getClientDashProfileMap() { return _clientDashProfiles; }
// The layout edit mode (dashboard + client panel + start menu) is hard
// coupled to the permission 'customize_dashboard': without the permission
// getDashEdit() always returns false and setDashEdit(true) is ignored - no matter
// which way (profile checkbox, stored state, console) the mode is
// to be enabled. The hard limit is still the backend.
export function getDashEdit() { return _dashEdit && hasGlobalPerm("customize_dashboard"); }
export function setDashEdit(on) {
  if (on && !hasGlobalPerm("customize_dashboard")) return;
  _dashEdit = !!on;
}
export function getFleetWidgets() { return _fleetWidgets; }
export function setFleetWidgets(w) { _fleetWidgets = w; }
// Personal setting: count VMs/LXCs fully in fleet charts?
let _fleetIncludeVirtual = true;
export function getFleetIncludeVirtual() { return _fleetIncludeVirtual; }
export function setFleetIncludeVirtual(on) { _fleetIncludeVirtual = !!on; }

// Organisation-wide default layouts (set by the admin). Loaded from the backend
// on start; used as the base for new users and for "Reset to
// default". null = no org default set.
let _orgDefaultDash = null;
let _orgDefaultFleet = null;
// Org-wide layout profile presets ("Physisch"/"VMs"/"LXCs"), set by the admin.
let _orgProfilePresets = {};
export function getOrgDefaultDash() { return _orgDefaultDash; }
export function getOrgDefaultFleet() { return _orgDefaultFleet; }
export function getOrgProfilePresets() { return _orgProfilePresets; }
export function setOrgProfilePresets(map) { _orgProfilePresets = map || {}; }
export function setOrgDefaults({ dash, fleet }) {
  if (dash !== undefined) _orgDefaultDash = dash;
  if (fleet !== undefined) _orgDefaultFleet = fleet;
}

// Personal restore settings: what should be restored when signing in
// again? (Otherwise: clean start from the dashboard.)
//   client -> last selected client
//   folder -> expanded/selected folder structure (sidebar)
//   apps   -> last open windows/apps (incl. open folders in the explorer)
let _restorePrefs = { client: true, folder: true, apps: true };
export function getRestorePrefs() { return { ..._restorePrefs }; }
export function setRestorePrefs(p) {
  _restorePrefs = {
    client: p && "client" in p ? !!p.client : _restorePrefs.client,
    folder: p && "folder" in p ? !!p.folder : _restorePrefs.folder,
    apps: p && "apps" in p ? !!p.apps : _restorePrefs.apps,
  };
}

export function configurePersistence({ username, getExpanded, setExpanded }) {
  _user = username || "anon";
  _key = KEY_PREFIX + _user;
  if (getExpanded) _getExpanded = getExpanded;
  if (setExpanded) _setExpanded = setExpanded;
  _enabled = true;
}

// ------------------------------------------------------------------
// Server sync: the UI settings (layouts, favourites, start menu, language,
// icon mode) are additionally stored PER USER on the server.
// So the UI looks the same in EVERY browser - localStorage
// only stays the fast local cache. On login the server state wins.
// ------------------------------------------------------------------
let _user = "anon";
let _serverTimer = null;
let _hydrated = false;

// Which keys belong to the server-stored UI state?
//
// This used to be a fixed list - every new key that any module
// introduced was simply forgotten and only lived in the browser. Therefore now
// PREFIX-BASED: everything matching these prefixes automatically ends up in
// the database. Only truly device-bound things (login token, Spotify OAuth)
// explicitly stay local.
const SYNC_PREFIXES = [
  KEY_PREFIX,          // "bytera-ui:<user>"  windows/sidebar/layouts/profiles
  "bytera-favs:",     // favourites (sidebar + dashboard + pinned entries)
  "rmm_appmenu:",      // start menu layout incl. FOLDERS
  "rmm_webapps:",      // internal browser: saved web apps
  "rmm_dash",          // extra dashboard states
  "rmm_fleet",         // fleet dashboard (grid, history, migrations)
  "rmm_icon_mode",     // icon display (SVG/emoji)
  "rmm_lang",          // language
  "rmm_link_mode",     // links: internal browser | new tab
  "rmm_menu_keys",     // keys that open the app menu
  "rmm_term_",         // terminal settings
  "rmm_notifications", // Benachrichtigungs-Center
  "rmm_dnd",           // do not disturb (notify.js)
  "rmm_silent",        // silent mode - no sounds (notify.js)
  "rmm_home_grid",     // "My home" widget grid (feature/home.js)
  "rmm_home_layout",   // widgets of "My home" (feature/home.js)
  "rmm_bars:",         // auto-hide header bar/taskbar (bars.js)
  "rmm_pve_never:",    // Proxmox sorting: "Do not ask again" (module proxmox)
  "rmm_autostart:",    // "On login": apps + music to start (autostart.js)
];
// These deliberately stay ONLY in the browser (security / device-bound).
const NEVER_SYNC = new Set([
  "rmm_token", "rmm_login_hint", "rmm_spotify_tokens", "rmm_spotify_pkce",
  // Pure measurement cache: can get very big and would blow the
  // server limit (512 KB for ALL settings together). Then
  // the complete sync fails - and the start menu,
  // favourites and layouts depend on exactly that. The history rebuilds locally anyway.
  "rmm_fleet_history",
]);

function _isSyncable(k) {
  if (!k || NEVER_SYNC.has(k)) return false;
  // Sync user-bound keys only for THIS user.
  if (k.includes(":")) {
    const [pfx, rest] = [k.slice(0, k.indexOf(":") + 1), k.slice(k.indexOf(":") + 1)];
    if (SYNC_PREFIXES.includes(pfx) && rest !== _user) return false;
  }
  return SYNC_PREFIXES.some((p) => k === p || k.startsWith(p));
}

// All synchronizable keys currently in the browser.
function _syncedKeys() {
  const out = new Set([_key, `rmm_appmenu:${_user}`, `bytera-favs:${_user}`, `rmm_webapps:${_user}`]);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (_isSyncable(k)) out.add(k);
    }
  } catch {}
  return [...out].filter((k) => !NEVER_SYNC.has(k));
}

// On login: fetch the server state and take it over into localStorage (the server
// ALWAYS wins). MUST run before loadState()/initFavorites()/initStartMenu().
//
// Important: ALL keys delivered by the server are taken over, not
// only the ones from a fixed list. So the browser cache is only a
// mirror of the database - no matter via which URL the RMM is opened.
// Rename RAPALLE.net -> BYTERA: transfer old keys ("rapalle-ui:", "rapalle-favs:")
// to the new names - in the server state and in the browser.
const LEGACY_PREFIXES = [["rapalle-ui:", "bytera-ui:"], ["rapalle-favs:", "bytera-favs:"]];
function _renameLegacy(k) {
  for (const [o, n] of LEGACY_PREFIXES) if (k && k.startsWith(o)) return n + k.slice(o.length);
  return null;
}
function _migrateLegacyKeys(keys) {
  let changed = false;
  for (const k of Object.keys(keys)) {
    const nk = _renameLegacy(k);
    if (!nk) continue;
    if (!Object.prototype.hasOwnProperty.call(keys, nk)) { keys[nk] = keys[k]; changed = true; }
    delete keys[k];
  }
  return changed;
}
function _migrateLegacyLocal() {
  try {
    const old = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (_renameLegacy(k)) old.push(k);
    }
    for (const k of old) {
      const nk = _renameLegacy(k);
      if (localStorage.getItem(nk) === null) localStorage.setItem(nk, localStorage.getItem(k));
      localStorage.removeItem(k);
    }
  } catch {}
}

export async function hydrateFromServer() {
  try {
    _migrateLegacyLocal();
    const { api } = await import("./api.js");
    const res = await api.getUiPrefs();
    const keys = (res && res.keys) || {};
    const migrated = _migrateLegacyKeys(keys);
    // Special case "first migration": the server knows nothing yet (e.g. because
    // this user has only worked locally so far). Then do NOT clean up,
    // but lift the existing local state into the database once.
    if (!Object.keys(keys).length) {
      _hydrated = true;
      const local = _syncedKeys().some((k) => localStorage.getItem(k) !== null);
      if (local) { try { await flushToServer(); } catch {} }
      return;
    }
    // 1) Remove local leftovers of a foreign/old state so that nothing
    //    "bleeds through" that the server does not know (any more).
    const stale = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (_isSyncable(k) && !Object.prototype.hasOwnProperty.call(keys, k)) stale.push(k);
      }
    } catch {}
    for (const k of stale) { try { localStorage.removeItem(k); } catch {} }
    // 2) Install the server state.
    for (const [k, v] of Object.entries(keys)) {
      if (NEVER_SYNC.has(k)) continue;
      try { localStorage.setItem(k, v); } catch {}
    }
    _hydrated = true;
    if (migrated) { try { await flushToServer(); } catch {} }   // save new keys right away
  } catch (e) {
    // Server not reachable or similar -> the local state stays, BUT
    // nothing is uploaded (see the _hydrated lock in syncToServerSoon).
    console.warn("[persist] could not load server UI prefs:", e);
  }
}

export function isHydrated() { return _hydrated; }

// Throttled upload (fire-and-forget) - always as MERGE (PATCH).
//
// Lock: as long as the server state was not loaded successfully, NOTHING
// is uploaded. Otherwise a freshly opened browser (empty cache) could overwrite the
// state stored in the database - exactly the reason why
// start menu folders & co. were "gone" when opening via another URL.
export function syncToServerSoon() {
  if (!_enabled || !_hydrated) return;
  clearTimeout(_serverTimer);
  _serverTimer = setTimeout(() => { flushToServer(); }, 1200);
}

// Write at once (e.g. when the tab is closed).
export async function flushToServer() {
  if (!_enabled || !_hydrated) return;
  clearTimeout(_serverTimer);
  try {
    const { api } = await import("./api.js");
    const keys = {};
    for (const k of _syncedKeys()) {
      const v = localStorage.getItem(k);
      keys[k] = v === null ? null : v;   // null = delete the key on the server
    }
    try {
      await api.mergeUiPrefs(keys);
    } catch (e) {
      // Most common case: the whole package is too big (413). Then do NOT
      // discard everything but send the keys one by one - so
      // the small, important ones (start menu, favourites, language) still end up in
      // the database and only the one fat chunk falls off.
      console.warn("[persist] bulk sync failed, trying one by one:", e);
      const entries = Object.entries(keys)
        .sort((a, b) => String(a[1] || "").length - String(b[1] || "").length);
      for (const [k, v] of entries) {
        try { await api.mergeUiPrefs({ [k]: v }); }
        catch (e2) { console.warn("[persist] could not store key:", k, e2); }
      }
    }
  } catch (e) {
    console.warn("[persist] server sync failed:", e);
  }
}

// Take the last state along when leaving the page (best effort).
try {
  window.addEventListener("pagehide", () => { if (_serverTimer) flushToServer(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && _serverTimer) flushToServer();
  });
} catch {}

// --- save (throttled so that frequent changes do not spam) ---
export function scheduleSave(state) {
  if (!_enabled) return;
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => saveNow(state), 300);
}

export function saveNow(state) {
  if (!_enabled) return;
  try {
    const data = {
      v: 1,
      expanded: _getExpanded(),
      selection: state.selection || null,
      sidebar: state.sidebar || null,
      dashLayout: _dashLayout,
      dashProfiles: _dashProfiles,
      clientDashProfiles: _clientDashProfiles,
      dashEdit: _dashEdit,
      fleetWidgets: _fleetWidgets,
      fleetIncludeVirtual: _fleetIncludeVirtual,
      restorePrefs: _restorePrefs,
      focusOrder: state.focusOrder || [],
      windows: (state.windows || []).map((w) => ({
        key: w.key,
        appId: w.appId,
        title: w.title,
        props: w.props || {},
        clientColor: w.clientColor || null,
        x: w.x, y: w.y, w: w.w, h: w.h,
        minimized: !!w.minimized,
        maximized: !!w.maximized,
        pinned: !!w.pinned,
        parked: !!w.parked,
      })),
    };
    localStorage.setItem(_key, JSON.stringify(data));
    // Additionally (throttled) mirror to the server so that other browsers
    // of the same user see the same state.
    syncToServerSoon();
  } catch (e) {
    // localStorage may be full/disabled - then simply no persistence.
    console.warn("[persist] save failed:", e);
  }
}

// --- Laden ---
export function loadState() {
  if (!_enabled) return null;
  try {
    const raw = localStorage.getItem(_key);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || data.v !== 1) return null;
    return data;
  } catch (e) {
    console.warn("[persist] loading failed:", e);
    return null;
  }
}

// Play the expanded nodes back into the sidebar (before the first render).
export function applyExpanded(data) {
  if (data && Array.isArray(data.expanded)) _setExpanded(data.expanded);
  if (data && data.dashLayout) _dashLayout = data.dashLayout;
  if (data && data.dashProfiles && typeof data.dashProfiles === "object") _dashProfiles = data.dashProfiles;
  if (data && data.clientDashProfiles && typeof data.clientDashProfiles === "object") _clientDashProfiles = data.clientDashProfiles;
  if (data && typeof data.dashEdit === "boolean") _dashEdit = data.dashEdit;
  if (data && data.fleetWidgets) _fleetWidgets = data.fleetWidgets;
  if (data && typeof data.fleetIncludeVirtual === "boolean") _fleetIncludeVirtual = data.fleetIncludeVirtual;
  if (data && data.restorePrefs && typeof data.restorePrefs === "object") setRestorePrefs(data.restorePrefs);
}

export function clearPersisted() {
  try { localStorage.removeItem(_key); } catch {}
}
