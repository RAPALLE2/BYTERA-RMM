// wallpaper.js
// ------------
// Editable desktop background with blur: every user can set an own image
// (upload in Profile, or "Set as background" on an image file in the Explorer
// of any client / the server). The image is stored on the server
// (/api/users/me/wallpaper, storage/wallpapers/), the look - on/off, blur,
// darkening - is a UI pref ("rmm_wallpaper:<user>", synced by persist.js).
//
// Display: a fixed layer behind the whole app (#bytera-wallpaper); the body
// background becomes transparent (html.has-wallpaper), panels stay opaque.

import { BACKEND_URL } from "./config.js";
import { getToken } from "./api.js";
import { state } from "./state.js";
import { esc } from "./utils.js";

const key = () => `rmm_wallpaper:${state.user?.username || "anon"}`;
const DEFAULTS = { on: false, blur: 8, dim: 35, v: 0 };
let objectUrl = null;

export function getWallpaperPrefs() {
  try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(key()) || "{}")) }; }
  catch { return { ...DEFAULTS }; }
}
function setPrefs(p) {
  try { localStorage.setItem(key(), JSON.stringify(p)); } catch { /* ignore */ }
  import("./persist.js").then((m) => m.syncToServerSoon?.()).catch(() => {});
}

async function wpFetch(method, body = null) {
  const headers = {};
  const tok = getToken();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  if (body) headers["Content-Type"] = body.type || "application/octet-stream";
  const res = await fetch(`${BACKEND_URL}/api/users/me/wallpaper`, { method, headers, body });
  if (!res.ok && !(method === "GET" && res.status === 404)) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return res;
}

function layer() {
  let el = document.getElementById("bytera-wallpaper");
  if (!el) {
    el = document.createElement("div");
    el.id = "bytera-wallpaper";
    el.setAttribute("aria-hidden", "true");
    document.body.prepend(el);
  }
  return el;
}

function paint(p) {
  const el = layer();
  const has = p.on && objectUrl;
  document.documentElement.classList.toggle("has-wallpaper", !!has);
  el.style.display = has ? "block" : "none";
  if (!has) return;
  el.style.setProperty("--wp-url", `url("${objectUrl}")`);
  el.style.setProperty("--wp-blur", `${Math.max(0, Math.min(40, +p.blur || 0))}px`);
  el.style.setProperty("--wp-dim", String(Math.max(0, Math.min(90, +p.dim || 0)) / 100));
}

/** Load the image (if switched on) and show it. Called after login and on changes. */
export async function applyWallpaper({ reload = false } = {}) {
  const p = getWallpaperPrefs();
  if (!p.on) { paint(p); return; }
  if (!objectUrl || reload) {
    try {
      const res = await wpFetch("GET");
      if (res.status === 404) { if (objectUrl) URL.revokeObjectURL(objectUrl); objectUrl = null; }
      else {
        const blob = await res.blob();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = URL.createObjectURL(blob);
      }
    } catch { /* offline etc.: keep the old image */ }
  }
  paint(p);
}

/** Upload an image (Blob/File) as the own wallpaper and switch it on. */
export async function setWallpaperImage(blob) {
  await wpFetch("PUT", blob);
  const p = getWallpaperPrefs();
  p.on = true; p.v = Date.now();
  setPrefs(p);
  await applyWallpaper({ reload: true });
}

export async function removeWallpaper() {
  await wpFetch("DELETE");
  const p = getWallpaperPrefs();
  p.on = false; p.v = Date.now();
  setPrefs(p);
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
  paint(p);
}

let _inited = false;
export function initWallpaper() {
  if (_inited) return;
  _inited = true;
  applyWallpaper();
  // other tab/browser changed it (server sync writes localStorage)
  window.addEventListener("storage", (e) => { if (e.key === key()) applyWallpaper({ reload: true }); });
}

/** Profile section "Background". */
export function renderWallpaperSection(host) {
  if (!host) return;
  const p = getWallpaperPrefs();
  host.innerHTML = `
    <h3 style="margin-top:26px">Background</h3>
    <p style="color:var(--subtext);font-size:12px;max-width:520px;margin-top:2px">
      Own background image behind the dashboard (JPG, PNG, WebP or GIF, max. 12 MB).
      Tip: in the file explorer of a client, right-click an image → "Set as background".
    </p>
    <div class="form-row" style="align-items:center">
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--subtext);font-size:13px">
        <input type="checkbox" id="wp-on" ${p.on ? "checked" : ""} /> Show background image
      </label>
    </div>
    <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:center">
      <label class="btn" style="cursor:pointer">🖼️ Choose image…
        <input type="file" id="wp-file" accept="image/jpeg,image/png,image/webp,image/gif" hidden /></label>
      <button class="btn btn-danger" id="wp-del">Remove</button>
      <span id="wp-state" style="font-size:12px;color:var(--subtext)"></span>
    </div>
    <div class="form-row"><label>Blur <span id="wp-blur-v">${esc(String(p.blur))} px</span></label>
      <input type="range" id="wp-blur" min="0" max="40" step="1" value="${p.blur}" /></div>
    <div class="form-row"><label>Darken <span id="wp-dim-v">${esc(String(p.dim))} %</span></label>
      <input type="range" id="wp-dim" min="0" max="90" step="5" value="${p.dim}" /></div>`;

  const stateEl = host.querySelector("#wp-state");
  const upd = (patch) => { const c = { ...getWallpaperPrefs(), ...patch }; setPrefs(c); applyWallpaper(); };
  host.querySelector("#wp-on").addEventListener("change", (e) => upd({ on: e.target.checked }));
  host.querySelector("#wp-blur").addEventListener("input", (e) => {
    host.querySelector("#wp-blur-v").textContent = `${e.target.value} px`; upd({ blur: +e.target.value });
  });
  host.querySelector("#wp-dim").addEventListener("input", (e) => {
    host.querySelector("#wp-dim-v").textContent = `${e.target.value} %`; upd({ dim: +e.target.value });
  });
  host.querySelector("#wp-file").addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    stateEl.textContent = "Uploading…";
    try {
      await setWallpaperImage(f);
      host.querySelector("#wp-on").checked = true;
      stateEl.textContent = "✓ Saved";
    } catch (err) { stateEl.textContent = "⚠ " + err.message; }
    e.target.value = "";
  });
  host.querySelector("#wp-del").addEventListener("click", async () => {
    try { await removeWallpaper(); host.querySelector("#wp-on").checked = false; stateEl.textContent = "Removed"; }
    catch (err) { stateEl.textContent = "⚠ " + err.message; }
  });
}
