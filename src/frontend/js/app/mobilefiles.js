// mobilefiles.js - downloads in the BYTERA Android app
// ==========================================================================
// Problem: in the Android WebView NOTHING happens with <a download href="blob:…"> and
// a.click() - a WebView has no own download dialog, and
// the system download manager cannot load blob:/data: URLs. Files from the
// file manager, exports, recordings, RDP files … therefore could not be saved
// on the phone.
//
// Solution (only active when the page runs in the app = window.RMM.fileBegin):
//   * URL.createObjectURL is recorded (blob URL -> Blob) so that an
//     immediate revokeObjectURL after the click breaks nothing.
//   * a.click() on download links, real clicks on such links and
//     window.open(blob:…) are intercepted.
//   * The file goes to the app in base64 chunks (RMM.fileBegin/fileChunk/
//     fileEnd); the app shows the system dialog "Save as".
//   * Normal http(s) downloads (Content-Disposition) are handled by the app itself
//     via the Android download manager.
// In a normal browser this file does nothing.

const BRIDGE = (typeof window !== "undefined" && window.RMM && typeof window.RMM.fileBegin === "function") ? window.RMM : null;

const CHUNK = 384 * 1024;            // raw bytes per chunk (base64 ~512 KB)
const blobs = new Map();             // blob-URL -> Blob

function toast(text) {
  try {
    const d = document.createElement("div");
    d.textContent = text;
    d.style.cssText = "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;" +
      "background:var(--panel,#1e2230);color:var(--text,#fff);border:1px solid var(--border,#444);" +
      "padding:10px 16px;border-radius:10px;font-size:14px;box-shadow:0 6px 24px rgba(0,0,0,.4);max-width:90vw";
    document.body.appendChild(d);
    setTimeout(() => d.remove(), 3500);
  } catch { /* never mind */ }
}

function readChunk(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result); resolve(s.slice(s.indexOf(",") + 1)); };
    r.onerror = () => reject(r.error || new Error("read failed"));
    r.readAsDataURL(blob);
  });
}

async function resolveBlob(url) {
  if (blobs.has(url)) return blobs.get(url);
  const headers = {};
  try {
    const same = new URL(url, location.href).origin === location.origin;
    const tok = localStorage.getItem("rmm_token");
    if (same && tok && !url.startsWith("blob:") && !url.startsWith("data:")) headers.Authorization = `Bearer ${tok}`;
  } catch { /* never mind */ }
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.blob();
}

function nameFrom(url, fallback) {
  if (fallback) return fallback;
  try {
    const u = new URL(url, location.href);
    const last = decodeURIComponent(u.pathname.split("/").pop() || "");
    if (last && !url.startsWith("blob:")) return last;
  } catch { /* never mind */ }
  return "download";
}

/** Hand a file to the app -> "Save as". */
export async function saveToDevice(blob, filename) {
  if (!BRIDGE) return false;
  const mime = blob.type || "application/octet-stream";
  const id = BRIDGE.fileBegin(filename || "download", mime);
  if (!id) throw new Error("The app could not create the file");
  const big = blob.size > 4 * 1024 * 1024;
  if (big) toast(`Preparing ${filename} …`);
  for (let off = 0; off < blob.size; off += CHUNK) {
    const b64 = await readChunk(blob.slice(off, off + CHUNK));
    if (!BRIDGE.fileChunk(id, b64)) throw new Error("Writing failed");
  }
  BRIDGE.fileEnd(id, mime);
  return true;
}

async function handle(url, filename) {
  try {
    const blob = await resolveBlob(url);
    await saveToDevice(blob, nameFrom(url, filename));
  } catch (e) {
    toast(`Download failed: ${e.message || e}`);
  }
}

function isDownloadLink(a) {
  if (!a || !a.href) return false;
  const href = a.getAttribute("href") || "";
  if (href.startsWith("blob:") || href.startsWith("data:")) return true;
  if (a.hasAttribute("download")) {
    try { return new URL(a.href, location.href).origin === location.origin; } catch { return false; }
  }
  return false;
}

if (BRIDGE && !window.__rmmMobileFiles) {
  window.__rmmMobileFiles = true;

  const origCreate = URL.createObjectURL.bind(URL);
  const origRevoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = function (obj) {
    const url = origCreate(obj);
    if (obj instanceof Blob) blobs.set(url, obj);
    return url;
  };
  URL.revokeObjectURL = function (url) {
    // Release only later: the handover to the app runs asynchronously
    setTimeout(() => { blobs.delete(url); origRevoke(url); }, 120000);
  };

  const origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (isDownloadLink(this)) { handle(this.href, this.getAttribute("download") || ""); return; }
    return origClick.call(this);
  };

  document.addEventListener("click", (ev) => {
    const a = ev.target && ev.target.closest ? ev.target.closest("a") : null;
    if (!isDownloadLink(a)) return;
    ev.preventDefault();
    ev.stopPropagation();
    handle(a.href, a.getAttribute("download") || "");
  }, true);

  const origOpen = window.open;
  window.open = function (url, ...rest) {
    if (typeof url === "string" && (url.startsWith("blob:") || url.startsWith("data:"))) {
      handle(url, "");
      return null;
    }
    return origOpen.call(window, url, ...rest);
  };

  // Callback of the app (DownloadListener) for blob:/data: navigations
  window.__rmmSaveUrl = (url, name) => handle(url, name);
}

export const mobileFilesActive = !!BRIDGE;
