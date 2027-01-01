// links.js
// --------
// Links in texts written by users: chat, notes, calendar, to-dos, tickets, announcements …
//
//   linkify(text)          text -> safe HTML with clickable links (http/https, www., mailto, bytera://)
//   linkifyHtml(html)      the same for text that is already escaped
//   openLink(url, {tab})   open a link the way the user prefers
//   linkMenu(x, y, url)    menu of a link (internal browser, new tab, copy, pin …)
//   pickLink()             dialog for inserting a link: address, device, or an open window
//
// A click opens directly: web pages in the internal browser (module "browser") or in a new tab,
// bytera:// in the dashboard. Ctrl/middle click = always a new tab, right click = menu. The
// preference is kept per user (localStorage "rmm_link_mode", synced by persist.js).

import { esc, uiModal } from "./utils.js";
import { showContextMenu } from "./contextmenu.js";
import { getModuleApi, isModuleOn, openWebsiteEntry } from "./modules.js";
import { state } from "./state.js";

const MODE_KEY = "rmm_link_mode";                        // "internal" | "tab"
const isBytera = (u) => /^bytera:\/\//i.test(u || "");
const isWeb = (u) => /^https?:\/\//i.test(u || "");
export const isLink = (u) => isBytera(u) || isWeb(u) || /^mailto:/i.test(u || "");

export function linkMode() {
  let m = "";
  try { m = localStorage.getItem(MODE_KEY) || ""; } catch { /* private window */ }
  return isModuleOn("browser") && m !== "tab" ? "internal" : "tab";
}
function setLinkMode(m) {
  try { localStorage.setItem(MODE_KEY, m); } catch { /* private window */ }
  import("./persist.js").then((x) => x.syncToServerSoon()).catch(() => {});
}

// "www.example.com" / "example.com/x" -> with https://; null if it is not a link
export function normalizeLink(s) {
  const u = String(s || "").trim();
  if (!u || /\s/.test(u)) return null;
  if (isLink(u)) return u;
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) && !/^[^:/]+\.[^:/]+:\d+/.test(u) && !/^localhost:\d+/i.test(u)) return null;   // javascript:, data:, file: …
  return `https://${u}`;
}

const RE = /\b(?:https?:\/\/|bytera:\/\/|www\.)[^\s<>"'\u0000]+|\bmailto:[^\s<>"'\u0000]+/gi;
export function linkifyHtml(html) {
  return String(html ?? "").replace(RE, (m) => {
    // Escaped characters and punctuation behind the address do not belong to it.
    let tail = "";
    const cut = m.search(/&(?:quot|lt|gt|#39);/);
    if (cut >= 0) { tail = m.slice(cut); m = m.slice(0, cut); }
    const p = /[.,;:!?*_~]+$/.exec(m);
    if (p) { tail = p[0] + tail; m = m.slice(0, -p[0].length); }
    while (/\)$/.test(m) && (m.match(/\(/g) || []).length < (m.match(/\)/g) || []).length) { m = m.slice(0, -1); tail = ")" + tail; }
    if (!m || /:\/\/$/.test(m)) return m + tail;
    const href = /^www\./i.test(m) ? `https://${m}` : m;
    return `<a href="${href}" data-rlink rel="noopener noreferrer" title="${href}">${isBytera(m) ? "🔗 " : ""}${m}</a>${tail}`;
  });
}
export const linkify = (text) => linkifyHtml(esc(text));
/** All links of a text, each once. */
export function findLinks(text) {
  const d = document.createElement("div");
  d.innerHTML = linkify(text || "");
  return [...new Set([...d.querySelectorAll("a")].map((a) => a.getAttribute("href")))];
}

export function openLink(url, { tab = false, internal = false } = {}) {
  const u = normalizeLink(url);
  if (!u) { window.notify?.("This is not a link that can be opened", "warning", 4000); return; }
  if (isBytera(u)) {
    const b = getModuleApi("url-scheme");
    if (b) b.resolve(u);
    else window.notify?.("The module “URL-Schema” is needed for bytera:// links.", "warning", 6000);
    return;
  }
  if (/^mailto:/i.test(u)) { location.href = u; return; }
  // The dashboard itself does not belong into its own browser window.
  let own = false;
  try { own = new URL(u).origin === location.origin; } catch { /* checked above */ }
  if (own) {
    try {
      const x = new URL(u), go = x.searchParams.get("go") || decodeURIComponent(x.hash.replace(/^#/, ""));
      if (isBytera(go)) { openLink(go); return; }
    } catch { /* normal page */ }
  }
  if (!tab && !own && isModuleOn("browser") && (internal || linkMode() === "internal")) {
    let name = u;
    try { name = new URL(u).hostname; } catch { /* keep the address */ }
    openWebsiteEntry({ url: u, name, open_mode: "internal" });
  } else window.open(u, "_blank", "noopener,noreferrer");
}

export async function copyLink(url) {
  try { await navigator.clipboard.writeText(url); window.notify?.("Link copied", "success", 2000); }
  catch { window.notify?.(url, "info", 8000); }
}

/** extra: further entries at the top or end, e.g. "Edit link" of an editor */
export function linkMenu(x, y, url, extra = []) {
  const web = isWeb(url), br = isModuleOn("browser");
  showContextMenu(x, y, [
    { header: url.length > 60 ? url.slice(0, 57) + "…" : url },
    isBytera(url) ? { icon: "↗️", label: "Open", onClick: () => openLink(url) } : null,
    web && br ? { icon: "🌐", label: "Open in the internal browser", onClick: () => openLink(url, { internal: true }) } : null,
    web ? { icon: "↗️", label: "Open in a new tab", onClick: () => openLink(url, { tab: true }) } : null,
    /^mailto:/i.test(url) ? { icon: "✉️", label: "Write an e-mail", onClick: () => openLink(url) } : null,
    { icon: "📋", label: "Copy link", onClick: () => copyLink(url) },
    { icon: "★", label: "Add to favourites", onClick: () => pinLink(url) },
    ...extra,
    web && br ? { separator: true } : null,
    web && br ? { icon: linkMode() === "internal" ? "☑️" : "⬜", label: "Links open in the internal browser", onClick: () => setLinkMode(linkMode() === "internal" ? "tab" : "internal") } : null,
  ].filter(Boolean));
}

export async function pinLink(url, label = "") {
  const { addPin } = await import("./sidebar.js");
  let name = label || url;
  if (!label) { try { name = isWeb(url) ? new URL(url).hostname : url.replace(/^bytera:\/\//i, ""); } catch { /* keep */ } }
  addPin(isWeb(url) ? { kind: "website", url, open_mode: linkMode() === "internal" ? "internal" : "external", label: name, sub: url }
    : { kind: "link", url, label: name, sub: url, icon: "🔗" }, { s: true, d: false });
  window.notify?.("Added to the favourites", "success", 2500);
}

/** Insert a link: free address, or choose a device / an open window as bytera:// link. -> url | null */
export function pickLink(value = "") {
  return new Promise(async (resolve) => {
    const { windowLink } = await import("./windowmanager.js");
    let result = null;
    const bytera = isModuleOn("url-scheme");
    const wins = bytera ? (state.windows || []).map((w) => ({ label: w.title || w.appId, url: windowLink(w) })).filter((x) => isBytera(x.url)) : [];
    const devs = bytera ? [...(state.clients || [])].sort((a, b) => String(a.hostname).localeCompare(String(b.hostname))) : [];
    const m = uiModal("Insert link", `<div style="display:flex;flex-direction:column;gap:9px">
      <label style="font-size:12px;color:var(--subtext)">Address</label>
      <input type="text" data-u data-no-i18n placeholder="https://… · bytera://…" value="${esc(value)}">
      ${wins.length ? `<label style="font-size:12px;color:var(--subtext)">or an open window</label>
        <select data-w><option value="">–</option>${wins.map((w) => `<option data-no-i18n value="${esc(w.url)}">${esc(w.label)}</option>`).join("")}</select>` : ""}
      ${devs.length ? `<label style="font-size:12px;color:var(--subtext)">or a device</label>
        <div style="display:flex;gap:6px"><select data-d style="flex:1"><option value="">–</option>${devs.map((c) => `<option data-no-i18n value="${esc(c.id)}">${esc(c.hostname)}</option>`).join("")}</select>
        <select data-a><option value="">Overview</option><option value="terminal">Terminal</option><option value="explorer">Files</option><option value="screen">Remote screen</option><option value="tasks">Task manager</option></select></div>` : ""}
      </div><div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px"><button class="btn" data-cancel>Cancel</button><button class="btn-primary" data-ok>Insert</button></div>`,
      { width: 460, onClose: () => resolve(result) });
    const q = (s) => m.el.querySelector(s), u = q("[data-u]");
    q("[data-w]")?.addEventListener("change", (e) => { if (e.target.value) u.value = e.target.value; });
    const dev = () => { if (q("[data-d]").value) u.value = `bytera://agent/${encodeURIComponent(q("[data-d]").value)}${q("[data-a]").value ? "/" + q("[data-a]").value : ""}`; };
    q("[data-d]")?.addEventListener("change", dev); q("[data-a]")?.addEventListener("change", dev);
    const ok = () => {
      if (!u.value.trim()) { m.close(); return; }
      const v = normalizeLink(u.value);
      if (!v) { window.notify?.("This is not a link that can be opened", "warning", 4000); return; }
      result = v; m.close();
    };
    q("[data-ok]").addEventListener("click", ok);
    u.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); ok(); } });
  });
}

/** Once at start: clicks on all links made by linkify(). */
export function installLinks() {
  // The browser's own dark blue is unreadable on the dark themes.
  const st = document.createElement("style");
  st.textContent = "a[data-rlink]{color:var(--accent);text-decoration:underline;text-underline-offset:2px;overflow-wrap:anywhere}";
  document.head.appendChild(st);
  const of = (e) => e.target?.closest?.("a[data-rlink]");
  // Capture: some lists open their entry on click - a link inside must not trigger that.
  const click = (e) => {
    const a = of(e);
    if (!a || e.button > 1) return;
    e.preventDefault(); e.stopPropagation();
    openLink(a.getAttribute("href"), { tab: e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1 });
  };
  document.addEventListener("click", click, true);
  document.addEventListener("auxclick", click, true);
  document.addEventListener("contextmenu", (e) => {
    const a = of(e);
    if (!a) return;
    e.preventDefault(); e.stopPropagation();
    linkMenu(e.clientX, e.clientY, a.getAttribute("href"));
  }, true);
}
