// modules.js
// ----------
// Module loader of the frontend (core). The core runs without any module.
//
// Flow after login:
//   1. loadModules() fetches GET /api/modules/frontend (only ACTIVE modules).
//   2. Every app of a module is registered and appears in the start menu.
//      The app code is only loaded on the FIRST open (dynamic import).
//   3. Optionally an "init" script runs per module (widgets, hooks ...).
//
// Crash protection: every call into module code is guarded. If loading
// or drawing an app fails, ONLY the affected window shows an error, the
// core keeps running, and the crash is reported to the backend (-> crash report,
// the module is disabled, the error appears in the module app).
//
// For module authors (see src/modules/example/backend/GUIDE.md): a module
// imports core files with ABSOLUTE paths, e.g.
//   import { api } from "/js/app/api.js";
//   import { registerModuleApi } from "/js/app/modules.js";

import { getToken } from "./api.js";
import { BACKEND_URL } from "./config.js";
import { openWindow } from "./windowmanager.js";
import { addCatalogEntry, removeCatalogEntry } from "./startmenu.js";
import { setAppCategory } from "./appcategories.js";

const mods = new Map();          // moduleId -> manifest from the backend
const apps = new Map();          // appId -> { mid, app, base }
const apis = new Map();          // moduleId -> freely definable API object
const listeners = new Set();
const addedToMenu = new Set();
let loaded = false;
const initDone = new Set();

async function req(path, opts = {}) {
  // Changing calls run as a BACKEND JOB where the endpoint supports it
  // (app/bgjobs.py): ?background=1 -> job at once, then wait live for the
  // result. Endpoints without a job ignore the parameter. opts.noWait /
  // opts.noJob / opts.onJob like in api.js request().
  const { onJob, noWait, noJob, ...o } = opts;
  const method = (o.method || "GET").toUpperCase();
  if (method !== "GET" && !noJob && !/[?&]background=/.test(path)) {
    path += (path.includes("?") ? "&" : "?") + "background=1";
  }
  const headers = { "Content-Type": "application/json", ...(o.headers || {}) };
  const tok = getToken();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  const res = await fetch(`${BACKEND_URL}${path}`, { ...o, headers });
  let data = null;
  try { data = await res.json(); } catch { /* empty answer */ }
  if (!res.ok) throw new Error((data && data.detail) || `HTTP ${res.status}`);
  if (method !== "GET" && !noWait && data && data.job === true && data.id) {
    const { waitJob, fetchJob } = await import("./bgjobs.js");
    try { onJob?.(data); } catch (e) { console.error(e); }
    const job = data.running ? await waitJob(data.id, onJob) : await fetchJob(data.id);
    if (job.status === "error") throw new Error(job.error || "Error");
    if (job.status === "cancelled") throw new Error(`Cancelled${job.cancelled_by ? " by " + job.cancelled_by : ""}`);
    return job.result !== undefined ? job.result : (await fetchJob(job.id)).result;
  }
  return data;
}

/** Authenticated backend request (JSON) for module code and the module app. */
export const moduleRequest = (...a) => req(...a);

// ---------------------------------------------------------------- queries
export function isModuleOn(mid) { return mods.has(mid); }
export function moduleFeature(mid, fid) { return !!mods.get(mid)?.features?.[fid]; }
export function getModules() { return [...mods.values()]; }
export function moduleAppInfo(appId) { return apps.get(appId)?.app || null; }
export function moduleAppPerm(appId) {
  const a = apps.get(appId);
  return a ? (a.app.perm || "") : undefined;       // undefined = not a module app
}
export function onModulesChanged(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function changed() { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } }

/** Provide module-specific functions for other parts of the frontend. */
export function registerModuleApi(mid, obj) { apis.set(mid, obj); }
/** Get the functions of an active module - null if the module is off. */
export function getModuleApi(mid) { return mods.has(mid) ? (apis.get(mid) || null) : null; }

// ---------------------------------------------------------------- buttons in the agent panel
// Modules can offer own buttons in the actions area of an agent:
//   registerClientAction("proxmox", { label(client) -> "🖧 Proxmox" | null, onClick(client) })
// label() returns null if the button should not appear for this agent
// (e.g. missing permission). If the module is off, its buttons do not appear.
const clientActions = new Map();
export function registerClientAction(mid, action) {
  const list = clientActions.get(mid) || [];
  list.push(action);
  clientActions.set(mid, list);
}
export function getClientActions() {
  const out = [];
  for (const [mid, list] of clientActions) if (mods.has(mid)) list.forEach((a) => out.push({ mid, ...a }));
  return out;
}

// Modules can show an own widget in the client panel (e.g. location map):
//   registerClientWidget("geotrack", { match(client)->bool, render(el, client) })
// match decides whether the widget appears for this client; render builds it.
const clientWidgets = new Map();
export function registerClientWidget(mid, widget) {
  const list = clientWidgets.get(mid) || [];
  list.push(widget);
  clientWidgets.set(mid, list);
}
export function getClientWidgets() {
  const out = [];
  for (const [mid, list] of clientWidgets) if (mods.has(mid)) list.forEach((w) => out.push({ mid, ...w }));
  return out;
}

// Modules can take over buttons of the agent panel (e.g. module "client": in the
// client app open RDP/VNC/SSH externally instead of in the browser window):
//   registerActionHandler("client", (action, client, ev) => true|false)
// true = done (the default window is NOT opened). Only active modules count.
const actionHandlers = new Map();
export function registerActionHandler(mid, fn) {
  const list = actionHandlers.get(mid) || [];
  list.push(fn);
  actionHandlers.set(mid, list);
}
export function runActionHandlers(action, client, ev) {
  for (const [mid, list] of actionHandlers) {
    if (!mods.has(mid)) continue;
    for (const fn of list) {
      try { if (fn(action, client, ev)) return true; } catch (e) { console.error(e); }
    }
  }
  return false;
}

// ---------------------------------------------------------------- crashes
export async function reportModuleCrash(mid, where, err, fatal = true) {
  try {
    await req(`/api/modules/${encodeURIComponent(mid)}/report-crash`, {
      method: "POST",
      body: JSON.stringify({
        where: String(where || "frontend").slice(0, 200),
        error: String(err?.message || err || "").slice(0, 1000),
        stack: String(err?.stack || "").slice(0, 6000),
        fatal: !!fatal,
      }),
    });
  } catch { /* reporting must never fail itself */ }
  if (fatal) {
    window.notify?.(`Module "${mods.get(mid)?.name || mid}" crashed and was disabled. Details: module app.`, "error", 12000);
    await loadModules();                 // update the list (the module is gone now)
  }
}

// Assign runtime errors from module files (e.g. in click handlers) to the module.
function _moduleOfUrl(u) { const m = /\/modules\/frontend\/([a-z0-9_-]+)\//.exec(String(u || "")); return m ? m[1] : null; }
window.addEventListener("error", (e) => {
  const mid = _moduleOfUrl(e.filename); if (mid && mods.has(mid)) reportModuleCrash(mid, "Runtime error", e.error || e.message, false);
});
window.addEventListener("unhandledrejection", (e) => {
  const mid = _moduleOfUrl(e.reason?.stack); if (mid && mods.has(mid)) reportModuleCrash(mid, "Promise error", e.reason, false);
});

// ---------------------------------------------------------------- Laden
export async function loadModules() {
  let list = [];
  try { list = (await req("/api/modules/frontend")).modules || []; }
  catch (e) { console.warn("Modules could not be loaded:", e.message); }

  // Reset everything that comes from the previous state
  const oldApps = new Set(apps.keys());
  mods.clear(); apps.clear();
  for (const m of list) {
    mods.set(m.id, m);
    for (const a of m.apps || []) apps.set(a.id, { mid: m.id, app: a, base: m.base });
  }
  // Sync the start menu
  for (const id of oldApps) if (!apps.has(id) && addedToMenu.has(id)) { removeCatalogEntry(id); addedToMenu.delete(id); }
  for (const [id, { app, mid }] of apps) {
    if (app.startmenu === false || addedToMenu.has(id)) continue;
    setAppCategory(id, app.category, mods.get(mid)?.category);   // app category, else the module's
    addCatalogEntry(id, app.icon || "🧩", app.label || id);
    addedToMenu.add(id);
  }
  // init scripts (once per module and page load)
  for (const m of list) {
    if (!m.init?.entry || initDone.has(m.id)) continue;
    try {
      const mod = await import(/* @vite-ignore */ m.base + m.init.entry);
      const fn = mod[m.init.export || "init"];
      if (typeof fn === "function") await fn({ module: m, req });
      initDone.add(m.id);
    } catch (e) {
      console.error(`Module ${m.id}: init failed`, e);
      await reportModuleCrash(m.id, "init", e, true);
    }
  }
  loaded = true;
  changed();
}

// ---------------------------------------------------------------- Apps
function _box(body, title, text) {
  body.innerHTML = `<div style="padding:22px;color:var(--subtext);max-width:560px">
    <div style="font-size:15px;color:var(--text);margin-bottom:6px">${title}</div>
    <div style="font-size:13px;line-height:1.5">${text}</div></div>`;
}
const _esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/** Draws the app of a module into the window. true = belongs to an active module. */
export function renderModuleApp(appId, body, win) {
  const info = apps.get(appId);
  if (!info) return false;
  const { mid, app, base } = info;
  (async () => {
    try {
      const mod = await import(/* @vite-ignore */ base + app.entry);
      const fn = mod[app.export || "render"];
      if (typeof fn !== "function") throw new Error(`Function "${app.export || "render"}" is missing in ${app.entry}`);
      await fn(body, win);
    } catch (e) {
      console.error(`Module ${mid}: app ${appId} crashed`, e);
      _box(body, "⚠ Module crashed",
        `The module <b>${_esc(mods.get(mid)?.name || mid)}</b> crashed and is being disabled.<br>
         <code style="font-size:12px">${_esc(e.message)}</code><br>The rest of the RMM keeps running normally.
         Details are in the module app.`);
      reportModuleCrash(mid, `App ${appId}`, e, true);
    }
  })();
  return true;
}

/** Opens a module app from the start menu. true = handled. */
export function openModuleApp(appId, props = null) {
  const info = apps.get(appId);
  if (!info) return false;
  const a = info.app;
  openWindow({ key: a.key || a.id, appId: a.id, title: a.title || a.label || a.id,
               w: a.w || 800, h: a.h || 600, props: props || {},
               pinned: !!a.pinned, singleton: !!a.singleton, corner: a.corner || null });
  return true;
}

/** Text for windows whose app belongs to a (meanwhile) inactive module. */
export function inactiveModuleBox(body, appId) {
  _box(body, "Module not active",
    `The app <code>${_esc(appId)}</code> belongs to a module that is switched off or had crashed.
     An administrator can enable it in the <b>module app</b>.`);
}
export const modulesLoaded = () => loaded;

/**
 * Opens a web page in the embedded browser - that is a function of the
 * module 'browser'. If it is off, the page opens in a new tab.
 */
export function openWebsiteEntry(entry) {
  const b = getModuleApi("browser");
  if (b?.openWebsiteEntry) return b.openWebsiteEntry(entry);
  if (entry?.url) window.open(entry.url, "_blank", "noopener");
}

