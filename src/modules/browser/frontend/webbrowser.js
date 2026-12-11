// webbrowser.js (module "browser")
// --------------------------------
// Browser apps of the dashboard:
//   renderWebBrowser  the Firefox-like browser (sjbrowser.js) - tabs, bookmarks,
//                     history. Pages run IN the dashboard (Scramjet); the backend
//                     only passes TCP through (Wisp), directly or through an agent
//                     (VPN module), so internal networks work too.
//   renderWebApp      a saved web app / client website in its own window: same
//                     engine, without tab strip.
//
// Web apps are stored per user (localStorage, synced to the server) and get
// their own start-menu entry.
import { state } from "/js/app/state.js";

// ---------------- web app storage (per user) ----------------
const storeKey = () => `rmm_webapps:${state.user?.username || "default"}`;

export function getWebApps() {
  try { return JSON.parse(localStorage.getItem(storeKey()) || "[]"); }
  catch { return []; }
}
function saveWebApps(list) {
  try { localStorage.setItem(storeKey(), JSON.stringify(list)); } catch {}
  import("/js/app/persist.js").then((m) => m.syncToServerSoon()).catch(() => {});
}

// Save a new web app and register it in the start menu right away.
export function addWebApp({ name, url, icon }) {
  const list = getWebApps();
  const id = "wa" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  const app = { id, name: name.trim(), url: url.trim(), icon: (icon || "🌐").trim() || "🌐" };
  list.push(app);
  saveWebApps(list);
  import("/js/app/startmenu.js").then((m) =>
    m.addCatalogEntry?.(`webapp:${id}`, app.icon, app.name)).catch(() => {});
  return app;
}

export function removeWebApp(id) {
  saveWebApps(getWebApps().filter((a) => a.id !== id));
  import("/js/app/startmenu.js").then((m) => m.removeCatalogEntry?.(`webapp:${id}`)).catch(() => {});
}

// ---------------- Browser UI ----------------
const fail = (body, what, e) => {
  body.innerHTML = `<div style="padding:20px;color:var(--danger)">${what} could not be loaded: ${String(e?.message || e).replace(/</g, "&lt;")}</div>`;
};

export function renderWebBrowser(body, win) {
  import("./sjbrowser.js").then(({ renderSjBrowser }) => renderSjBrowser(body, win))
    .catch((e) => fail(body, "The browser", e));
}

// Saved web app / client website (appId "webapp"): props {url, name, icon, network}
export function renderWebApp(body, win) {
  const p = win?.props || {};
  if (sameOrigin(p.url)) { renderOwnSite(body, p); return; }
  const key = String(win?.key || p.url || "app").replace(/[^\w:.\-/@]/g, "_").slice(0, 180);
  import("./sjbrowser.js").then(({ renderSjBrowser }) =>
    renderSjBrowser(body, win, { app: { key, url: p.url || "", name: p.name || "", network: p.network || "" } }))
    .catch((e) => fail(body, "The web app", e));
}

// Pages of the RMM itself (e.g. websites of the "webserver" module under
// rmm.url/web/<name>) cannot run through Scramjet in same-origin mode (it refuses
// to proxy its own origin). They are shown directly - in a sandboxed frame
// WITHOUT access to the dashboard's storage (login token).
function sameOrigin(url) {
  try { return new URL(url, location.href).origin === location.origin; } catch { return false; }
}

function renderOwnSite(body, p) {
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  body.style.display = "flex";
  body.style.flexDirection = "column";
  body.innerHTML = `
    <div style="display:flex;gap:6px;align-items:center;padding:4px 8px;border-bottom:1px solid var(--border);font-size:12px">
      <button class="btn-tool" data-rl title="Reload">⟳</button>
      <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--subtext)">${esc(p.url)}</span>
      <button class="btn-tool" data-ext title="Open in a new browser tab">↗</button>
    </div>
    <iframe style="flex:1;border:0;width:100%;background:#fff" referrerpolicy="no-referrer"
      sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"></iframe>`;
  const fr = body.querySelector("iframe");
  fr.src = p.url;
  body.querySelector("[data-rl]").addEventListener("click", () => { fr.src = p.url; });
  body.querySelector("[data-ext]").addEventListener("click", () => window.open(p.url, "_blank", "noopener"));
}

// Internal address (localhost, private IP, name without a dot, .local/.lan/...)?
// Those are only reachable in the network of the client the website belongs to.
export function isInternalHost(url) {
  let h = "";
  try { h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch { return false; }
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost") || !h.includes(".") && !h.includes(":")) return true;
  if (/\.(local|lan|home|internal|intra|corp|localdomain|fritz\.box)$/.test(h)) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  return h === "::1" || /^f[cd]/.test(h) || h.startsWith("fe80");
}

// Open a client website: open_mode "internal" -> own window in the dashboard browser,
// otherwise a normal tab of the user's browser (panel, sidebar favourites, dashboard).
// Internal addresses of a client open through that client's network ("client:<id>":
// its LAN and its localhost via the agent), public addresses from the server.
// network: force a browser network ("direct", "client:<id>", "agent:<id>").
export function openWebsiteEntry({ url, name, open_mode, client_id, clientId, network }) {
  if (!url) return;
  if (open_mode === "internal") {
    const cid = client_id || clientId || "";
    const net = network || (cid && isInternalHost(url) ? `client:${cid}` : "");
    import("/js/app/windowmanager.js").then((m) =>
      m.openWindow({
        key: `website:${net}:${url}`, appId: "webapp",
        title: `🌐 ${name || url}`, props: { url, name: name || url, icon: "🌐", network: net },
        w: 1020, h: 720,
      }));
  } else {
    window.open(url, "_blank", "noopener");
  }
}
