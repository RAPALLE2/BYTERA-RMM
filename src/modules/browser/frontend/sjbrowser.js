// sjbrowser.js (module "browser") - Firefox-like browser that runs IN the dashboard
// ----------------------------------------------------------------------------------
// No browser engine on the server and no picture stream any more: every tab is an
// <iframe> with the host page /browserhost/index.html, which runs the website with
// Scramjet (service worker + rewriter) in THIS browser. The backend only passes TCP
// through (Wisp) - directly from the server or through an agent into its network
// (VPN module "Backend <-> Agent" links), so internal pages work through the VPN.
// TLS is end to end (epoxy-tls in the host page); rendering, keyboard, mouse,
// uploads and downloads are all handled by the user's browser.
//
// Isolation: with the module setting "proxy_host" (bx-*.example.com) every network
// gets its own hostname (bx-sj<id>…), so pages can never touch the dashboard. Without
// it the host page runs on the dashboard origin (hint bar; one network for all tabs).
//
// This file draws the browser chrome: tab strip, toolbar, address bar with
// suggestions, bookmarks toolbar, menus, new-tab page, library, find bar. Tabs
// live here (client side) and are saved to /api/browser/session for "restore".
import { getToken } from "/js/app/api.js";
import { esc, uiConfirm, uiPrompt, downloadBlob } from "/js/app/utils.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { isModuleOn, moduleRequest, openModuleApp } from "/js/app/modules.js";

const NEWTAB = "about:newtab";

// ---------------------------------------------------------------- REST helper
async function bq(path, { method = "GET", body, form, raw } = {}) {
  const headers = { Authorization: "Bearer " + (getToken() || "") };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch("/api/browser" + path, { method, headers,
    body: form || (body !== undefined ? JSON.stringify(body) : undefined) });
  if (raw) { if (!res.ok) throw new Error(`Error ${res.status}`); return res; }
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.detail || `Error ${res.status}`);
  return d;
}

// ---------------------------------------------------------------- downloads -> own space
const DL_DIR = "My space/Downloads";
async function saveToSpace(name, blob) {
  // Never overwrite an earlier download: "file.zip" -> "file (2).zip"
  const list = await moduleRequest(`/api/spaces/fs/list?path=${encodeURIComponent(DL_DIR)}`).catch(() => ({ entries: [] }));
  const taken = new Set((list.entries || []).map((e) => e.name.toLowerCase()));
  const dot = name.lastIndexOf(".") > 0 ? name.lastIndexOf(".") : name.length;
  let free = name;
  for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
  const fd = new FormData();
  fd.append("path", DL_DIR); fd.append("files", blob, free);
  const res = await fetch("/api/spaces/fs/upload", { method: "POST", headers: { Authorization: "Bearer " + (getToken() || "") }, body: fd });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Error ${res.status}`);
  return `${DL_DIR}/${free}`;
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return ""; } };
const isWeb = (u) => /^https?:/i.test(u || "");

// ---------------------------------------------------------------- styles (once)
function injectCss() {
  if (document.getElementById("fxb-css-sj")) return;
  const st = document.createElement("style");
  st.id = "fxb-css-sj";
  st.textContent = `
.fxb{--fx-bg:var(--panel-2,#f0f0f4);--fx-tab:var(--panel,#fff);--fx-field:var(--panel,#fff);--fx-hover:rgba(127,127,140,.18);
  --fx-line:var(--border,#d7d7db);--fx-sub:var(--subtext,#5b5b66);--fx-acc:var(--accent,#0061e0);
  display:flex;flex-direction:column;height:100%;min-height:0;background:var(--fx-bg);color:var(--text);font-size:var(--ui-fs,12.5px);line-height:1.3;position:relative;user-select:none}
.fxb [hidden]{display:none!important}
.fxb button{font:inherit;font-weight:500;color:inherit}
.fxb-tabs{display:flex;align-items:flex-end;gap:2px;padding:5px 6px 0;min-height:38px;overflow:hidden}
.fxb-tablist{display:flex;gap:2px;flex:1;min-width:0;overflow-x:auto;scrollbar-width:none}
.fxb-tablist::-webkit-scrollbar{display:none}
.fxb-tab{position:relative;display:flex;align-items:center;gap:7px;height:32px;padding:0 6px 0 10px;border-radius:6px 6px 0 0;
  min-width:72px;max-width:225px;flex:1 1 225px;cursor:default;color:var(--fx-sub)}
.fxb-tab:hover{background:var(--fx-hover)}
.fxb-tab.on{background:var(--fx-tab);color:var(--text);box-shadow:0 0 4px rgba(0,0,0,.12)}
.fxb-tab .ttl{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;-webkit-mask-image:linear-gradient(90deg,#000 85%,transparent)}
.fxb-tab .ico{width:16px;height:16px;flex:0 0 16px;display:flex;align-items:center;justify-content:center;font-size:13px}
.fxb-tab .ico img{width:16px;height:16px}
.fxb-tab .x{width:var(--ui-h-sm);height:var(--ui-h-sm);border:1px solid transparent;background:none;border-radius:var(--ui-radius);display:flex;align-items:center;justify-content:center;opacity:.75;flex:0 0 22px}
.fxb-tab .x:hover{background:var(--fx-hover);opacity:1}
.fxb-tab .net{position:absolute;left:8px;right:8px;bottom:1px;height:2px;border-radius:2px}
.fxb-tab.sleep .ttl{opacity:.65;font-style:italic}
.fxb-tab.drag{opacity:.4}
.fxb-spin{width:12px;height:12px;border:2px solid var(--fx-acc);border-right-color:transparent;border-radius:50%;animation:fxspin .8s linear infinite}
@keyframes fxspin{to{transform:rotate(360deg)}}
/* toolbar icon buttons = design-system ghost icon buttons (.btn-ghost.btn-icon metrics) */
.fxb-ib{box-sizing:border-box;width:var(--ui-h);height:var(--ui-h);border:1px solid transparent;background:none;border-radius:var(--ui-radius);display:inline-flex;align-items:center;justify-content:center;font-size:14px;flex:0 0 var(--ui-h);cursor:pointer;color:var(--subtext)}
.fxb-ib:hover:not(:disabled){background:rgba(255,255,255,0.06);color:var(--text)}
.fxb-ib:focus-visible,.fxb-tab .x:focus-visible,.fxb-mark:focus-visible,.fxb-ident:focus-visible{outline:none;box-shadow:var(--ui-ring)}
.fxb-ib.fxb-ib-sm{width:var(--ui-h-sm);height:var(--ui-h-sm);flex-basis:var(--ui-h-sm);font-size:var(--ui-fs-sm)}
.fxb-ib:disabled{opacity:.35}
.fxb-ib .badge{position:absolute;top:2px;right:2px;min-width:14px;height:14px;border-radius:7px;background:var(--fx-acc);color:#fff;font-size:9px;line-height:14px}
.fxb-bar{display:flex;align-items:center;gap:2px;padding:4px 6px;background:var(--fx-tab);border-bottom:1px solid var(--fx-line)}
.fxb-url{box-sizing:border-box;flex:1;display:flex;align-items:center;gap:4px;height:var(--ui-h);margin:0 6px;padding:0 2px 0 3px;border-radius:var(--ui-radius);background:var(--panel-2);border:1px solid var(--border);position:relative}
.fxb-url:hover:not(:focus-within){border-color:rgba(var(--accent-rgb),.45)}
.fxb-url:focus-within{border-color:var(--accent);box-shadow:var(--ui-ring)}
.fxb .fxb-url input{flex:1;min-width:0;height:auto;border:0;outline:0;box-shadow:none;background:transparent;color:var(--text);font:inherit;font-size:var(--ui-fs);padding:0 4px;user-select:text}
.fxb-ident{display:flex;align-items:center;gap:4px;height:var(--ui-h-sm);padding:0 6px;border-radius:var(--ui-radius);font-size:var(--ui-fs-sm);color:var(--fx-sub);border:1px solid transparent;background:none;white-space:nowrap;max-width:200px;overflow:hidden}
.fxb-ident:hover{background:var(--fx-hover)}
.fxb-ident .dot{width:8px;height:8px;border-radius:50%}
.fxb-sugg{position:absolute;left:-1px;right:-1px;top:34px;background:var(--fx-field);border:1px solid var(--fx-line);border-radius:0 0 6px 6px;box-shadow:0 6px 18px rgba(0,0,0,.18);z-index:30;padding:4px 0;max-height:380px;overflow:auto}
.fxb-sugg div{display:flex;gap:10px;align-items:center;padding:6px 12px;white-space:nowrap;overflow:hidden}
.fxb-sugg div.sel,.fxb-sugg div:hover{background:var(--fx-hover)}
.fxb-sugg .u{color:var(--fx-acc);font-size:12px;overflow:hidden;text-overflow:ellipsis}
.fxb-marks{display:flex;align-items:center;gap:2px;padding:2px 6px;min-height:28px;background:var(--fx-tab);border-bottom:1px solid var(--fx-line);overflow:hidden}
.fxb-mark{display:flex;align-items:center;gap:5px;height:var(--ui-h-sm);padding:0 var(--ui-px-sm);border:1px solid transparent;background:none;border-radius:var(--ui-radius);max-width:170px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:var(--ui-fs-sm);cursor:pointer}
.fxb-mark:hover{background:var(--fx-hover)}
.fxb-mark img{width:14px;height:14px}
.fxb-view{position:relative;flex:1;min-height:0;overflow:hidden;background:#fff}
.fxb-sink{position:absolute;left:-10000px;top:0;width:10px;height:10px;opacity:0}
.fxb-status{position:absolute;left:0;bottom:0;max-width:60%;padding:3px 8px;background:var(--fx-tab);color:var(--text);border:1px solid var(--fx-line);border-left:0;border-bottom:0;border-radius:0 4px 0 0;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:none;z-index:5;pointer-events:none}
.fxb-menu{position:absolute;z-index:60;min-width:220px;background:var(--fx-field);color:var(--text);border:1px solid var(--fx-line);border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.22);padding:4px 0;max-height:80%;overflow:auto}
.fxb-menu .mi{display:flex;align-items:center;gap:10px;padding:6px 14px;white-space:nowrap;cursor:default}
.fxb-menu .mi:hover:not(.dis){background:var(--fx-hover)}
.fxb-menu .mi.dis{opacity:.4}
.fxb-menu .mi .k{margin-left:auto;color:var(--fx-sub);font-size:11px;padding-left:20px}
.fxb-menu .sep{height:1px;background:var(--fx-line);margin:4px 0}
.fxb-menu .hd{padding:6px 14px 2px;color:var(--fx-sub);font-size:11px;text-transform:uppercase;letter-spacing:.04em}
.fxb-menu .zoomrow{display:flex;align-items:center;gap:6px;padding:4px 14px}
.fxb-menu .zoomrow button{box-sizing:border-box;border:1px solid var(--border);background:var(--panel-2);color:var(--text);border-radius:var(--ui-radius);min-width:var(--ui-h);height:var(--ui-h-sm);font-size:var(--ui-fs-sm);cursor:pointer}
.fxb-menu .zoomrow button:hover{border-color:var(--accent);color:var(--accent)}
.fxb-overlay{position:absolute;inset:0;z-index:40;display:flex;align-items:flex-start;justify-content:center;background:rgba(0,0,0,.25);padding-top:60px}
.fxb-dlg{background:var(--panel);color:var(--text);border:1px solid var(--border);border-radius:12px;box-shadow:0 16px 48px rgba(0,0,0,.5);padding:16px;min-width:340px;max-width:560px;user-select:text}
.fxb-dlg .row{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}
.fxb-dlg input[type=text],.fxb-dlg select{width:100%;box-sizing:border-box}
.fxb-panel{position:absolute;top:0;right:0;bottom:0;width:min(440px,100%);z-index:45;background:var(--fx-field);color:var(--text);border-left:1px solid var(--fx-line);box-shadow:-6px 0 20px rgba(0,0,0,.18);display:flex;flex-direction:column;user-select:text}
.fxb-panel .ph{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--fx-line)}
.fxb-panel .ph .tabs{flex:1}
.fxb-panel .pb{flex:1;overflow:auto;padding:6px 0}
.fxb-panel .it{display:flex;gap:10px;align-items:center;padding:6px 14px}
.fxb-panel .it:hover{background:var(--fx-hover)}
.fxb-panel .it .m{flex:1;min-width:0}
.fxb-panel .it .m div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fxb-panel .it .s{font-size:11px;color:var(--fx-sub)}
.fxb-newtab{position:absolute;inset:0;z-index:4;overflow:auto;background:var(--fx-bg);display:flex;flex-direction:column;align-items:center;padding:8vh 20px 30px;user-select:none}
.fxb-newtab .logo{font-size:44px;margin-bottom:6px}
.fxb-newtab .srch{width:min(640px,92%);display:flex;align-items:center;gap:8px;height:48px;padding:0 16px;border-radius:8px;background:var(--fx-field);box-shadow:0 2px 10px rgba(0,0,0,.12);margin:14px 0 30px}
.fxb .fxb-newtab .srch input{flex:1;height:auto;border:0;outline:0;box-shadow:none;background:none;color:var(--text);font-size:15px;user-select:text}
.fxb-newtab .tiles{display:grid;grid-template-columns:repeat(auto-fill,96px);gap:18px 22px;justify-content:center;width:min(760px,96%)}
.fxb-newtab .tile{display:flex;flex-direction:column;align-items:center;gap:6px;cursor:pointer;text-align:center}
.fxb-newtab .tile .sq{width:72px;height:72px;border-radius:10px;background:var(--fx-field);box-shadow:0 2px 8px rgba(0,0,0,.12);display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:600;color:var(--fx-acc)}
.fxb-newtab .tile .sq img{width:32px;height:32px}
.fxb-newtab .tile .nm{font-size:12px;width:96px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fxb-newtab .tile:hover .sq{box-shadow:0 3px 14px rgba(0,0,0,.22)}
.fxb-find{display:flex;align-items:center;gap:6px;padding:4px 8px;background:var(--fx-tab);border-top:1px solid var(--fx-line)}
.fxb-find input{width:240px}
.fxb-msg{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;color:var(--fx-sub);text-align:center;padding:20px;z-index:3;background:var(--fx-bg)}
.fxb-toast{position:absolute;right:12px;bottom:12px;z-index:50;background:var(--fx-field);border:1px solid var(--fx-line);border-radius:6px;box-shadow:0 6px 18px rgba(0,0,0,.2);padding:8px 12px;max-width:340px}
.fxb.app .fxb-tabs,.fxb.app .fxb-marks{display:none}
.fxb-view iframe.fxb-frame{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff;display:none}
.fxb-view iframe.fxb-frame.on{display:block}
.fxb-iso{display:flex;align-items:center;gap:8px;padding:4px 10px;background:color-mix(in srgb,var(--warn,#f59e0b) 12%,var(--fx-tab));border-bottom:1px solid var(--fx-line);font-size:12px;color:var(--fx-sub)}
.fxb-iso .fxb-ib{margin-left:auto}
.fxb-bar2{position:absolute;left:0;right:0;top:0;z-index:6;display:flex;gap:8px;align-items:center;padding:6px 10px;background:#fff8d6;color:#3d3200;border-bottom:1px solid #e5d58a;font-size:12px}
`;
  document.head.appendChild(st);
}

// ---------------------------------------------------------------- entry

// ---------------------------------------------------------------- entry
export async function renderSjBrowser(body, win, opts = {}) {
  injectCss();
  body.__fxb?.destroy();
  body.__fxb = null;
  body.innerHTML = `<div class="fxb"><div class="fxb-msg">Starting browser …</div></div>`;
  const root = body.firstElementChild;
  let st;
  try { st = await bq("/status"); }
  catch (e) { root.innerHTML = `<div class="fxb-msg">⚠️ ${esc(e.message)}</div>`; return; }
  if (!st.may_use) {
    root.innerHTML = `<div class="fxb-msg">🔒 You don't have the permission “Use web browser”.</div>`;
    return;
  }
  if (!window.isSecureContext || !("serviceWorker" in navigator)) {
    root.innerHTML = `<div class="fxb-msg"><div style="font-size:40px">🔒</div>
      <div style="font-size:15px;color:var(--text)">The browser needs a secure address</div>
      <div style="max-width:520px">It runs in this dashboard with a service worker, which browsers only allow on <b>HTTPS</b> (or localhost).
      Open the dashboard via its https address.</div></div>`;
    return;
  }
  body.__fxb = new SjBrowser(root, win, { ...opts, status: st });
}

let _seq = 0;
const newId = () => "t" + Date.now().toString(36) + (++_seq).toString(36);

// ---------------------------------------------------------------- the browser
class SjBrowser {
  constructor(root, win, opts) {
    this.root = root;
    this.win = win;
    this.app = opts.app || null;
    this.status = opts.status || {};
    this.isolated = !!this.status.isolated;
    this.tabs = [];
    this.active = null;
    this.networks = [{ id: "direct", name: "Server (direct)", kind: "direct", color: "" }];
    this.bookmarks = { items: [], folders: [] };
    this.settings = { search: "duckduckgo", homepage: NEWTAB, restore: true, default_network: "direct", cert_exceptions: [] };
    this.engines = [];
    this.frames = new Map();             // tab id -> {el, origin, ready, queue[], net}
    this.frameInfo = new Map();          // network -> {origin, path, wisp, exp}
    this.closed = false;
    this.build();
    this.start();
    if (win?.key) registerCleanup(win.key, () => this.destroy());
  }

  get tab() { return this.tabs.find((t) => t.id === this.active) || null; }
  netOf(id) { return this.networks.find((n) => n.id === id) || this.networks[0] || { id: "direct", name: "Server (direct)", kind: "direct" }; }

  async start() {
    await Promise.all([
      bq("/settings").then((d) => { this.settings = d.settings; this.engines = d.engines; }).catch(() => {}),
      this.refreshNetworks(),
      this.loadBookmarks(),
    ]);
    if (this.app) {
      let net = this.app.network || this.settings.default_network;
      if (!this.networks.some((n) => n.id === net)) {
        if (this.app.network) this.toast("⚠️ No access to the network of this client (right “VPN”) – the page is loaded from the server.", 7000);
        net = "direct";
      }
      const nn = this.networks.find((n) => n.id === net);
      if (nn && nn.kind !== "direct" && !nn.online) this.toast(`⚠️ ${esc(nn.client || nn.name)} is offline – its network cannot be reached.`, 7000);
      this.newTab({ url: this.app.url || NEWTAB, network: net });
      return;
    }
    let restored = false;
    if (this.settings.restore) {
      try {
        const s = await bq("/session");
        const list = (s.tabs || []).filter((t) => t.url && t.url !== NEWTAB);     // empty tabs are not worth restoring
        if (list.length) {
          for (const t of list) this.newTab({ url: t.url, title: t.title, network: t.network, background: true, noSave: true });
          this.activate(this.tabs[Math.min(s.active || 0, this.tabs.length - 1)].id);
          restored = true;
        }
      } catch { /* ignore */ }
    }
    if (!restored) this.newTab({ url: this.settings.homepage || NEWTAB });
    if (!this.isolated) this.root.querySelector("[data-iso-hint]")?.removeAttribute("hidden");
  }

  async refreshNetworks() {
    try {
      const d = await bq("/networks");
      this.networks = d.networks || this.networks;
    } catch { /* ignore */ }
    this.renderTabs();
    this.renderChrome();
  }

  // ------------------------------------------------------------ DOM
  build() {
    const r = this.root;
    r.classList.toggle("app", !!this.app);
    r.innerHTML = `
      <div class="fxb-tabs">
        <div class="fxb-tablist"></div>
        <button class="fxb-ib" data-a="newtab" title="Open a new tab (Ctrl+T) – right-click: choose network">＋</button>
        <button class="fxb-ib" data-a="tablist" title="List all tabs">⌄</button>
      </div>
      <div class="fxb-bar">
        <button class="fxb-ib" data-a="back" title="Go back one page (Alt+←)">←</button>
        <button class="fxb-ib" data-a="fwd" title="Go forward one page (Alt+→)">→</button>
        <button class="fxb-ib" data-a="reload" title="Reload current page (Ctrl+R)">↻</button>
        <button class="fxb-ib" data-a="home" title="Home page">⌂</button>
        <div class="fxb-url">
          <button class="fxb-ident" data-a="ident" title="Network of this tab"></button>
          <input class="ui-raw" spellcheck="false" autocomplete="off" placeholder="Search or enter address">
          <button class="fxb-ib fxb-ib-sm" data-a="star" title="Bookmark this page (Ctrl+D)">☆</button>
          <div class="fxb-sugg" hidden></div>
        </div>
        <button class="fxb-ib" data-a="restart" title="Restart browser (new connection to the backend, all tabs reload)">⟲</button>
        <button class="fxb-ib" data-a="menu" title="Open application menu">☰</button>
      </div>
      <div class="fxb-marks"></div>
      <div class="fxb-iso" data-iso-hint hidden>🛈 Same-origin mode: all tabs share one network, and pages run on the dashboard address.
        For full isolation set “Isolated hostname” in Modules → Web Browser.<button class="fxb-ib fxb-ib-sm" data-iso-x title="Hide">✕</button></div>
      <div class="fxb-view" tabindex="-1">
        <div class="fxb-msg" hidden></div>
      </div>
      <div class="fxb-find" hidden>
        <input type="text" placeholder="Find in page">
        <button class="fxb-ib" data-f="prev" title="Previous">↑</button>
        <button class="fxb-ib" data-f="next" title="Next">↓</button>
        <span data-f="count" style="color:var(--fx-sub);font-size:12px;flex:1"></span>
        <button class="fxb-ib" data-f="close" title="Close">✕</button>
      </div>`;
    const q = (s) => r.querySelector(s);
    this.el = {
      tablist: q(".fxb-tablist"), url: q(".fxb-url input"), urlBox: q(".fxb-url"), sugg: q(".fxb-sugg"),
      ident: q("[data-a=ident]"), star: q("[data-a=star]"), back: q("[data-a=back]"), fwd: q("[data-a=fwd]"),
      reload: q("[data-a=reload]"), marks: q(".fxb-marks"), view: q(".fxb-view"),
      msg: q(".fxb-view .fxb-msg"), find: q(".fxb-find"), findInput: q(".fxb-find input"),
      findCount: q("[data-f=count]"),
    };
    // keeps the old helpers working: "focus the page"
    this.el.sink = { focus: () => this.frameCmd(this.active, { cmd: "focus" }) };
    q("[data-iso-x]").addEventListener("click", () => q("[data-iso-hint]").setAttribute("hidden", ""));
    r.querySelector(".fxb-bar").addEventListener("click", (e) => {
      const b = e.target.closest("[data-a]"); if (!b) return;
      this.action(b.dataset.a, b, e);
    });
    r.querySelector(".fxb-tabs").addEventListener("click", (e) => {
      const b = e.target.closest("[data-a]"); if (!b) return;
      this.action(b.dataset.a, b, e);
    });
    r.querySelector("[data-a=newtab]").addEventListener("contextmenu", (e) => {
      e.preventDefault(); this.networkMenu(e.currentTarget, (net) => this.send({ cmd: "new-tab", network: net }), "Open new tab in");
    });
    this.bindUrlbar();
    this.bindFind();
    this.bindShortcuts();
    this.onDocDown = (e) => { if (this.menuEl && !this.menuEl.contains(e.target)) this.closeMenu(); };
    document.addEventListener("mousedown", this.onDocDown, true);
    this.onFrameMsg = (e) => this.frameMessage(e);
    window.addEventListener("message", this.onFrameMsg);
    // Password manager unlocked (or entries changed) later -> fill pending login forms.
    this.onPmReady = () => { for (const t of this.tabs) if (t._login && !t._filled) this.tryAutofill(t); };
    window.addEventListener("rmm:pm-autofill", this.onPmReady);
  }

  // ------------------------------------------------------------ password autofill
  // The page reports a login form; if the password manager is open + unlocked
  // and has an entry with "autofill" for this domain/IP, it is filled in.
  tryAutofill(t, pick) {
    const pm = window.__rmmPmAutofill;
    if (!pm || !t._login) return;
    let list = [];
    try { list = pm.find(t._login) || []; } catch { list = []; }
    if (!list.length) return;
    const e = pick || list[0];
    let host = "";
    try { host = new URL(t._login).host; } catch { return; }
    t._filled = e.id;
    t._afList = list;
    this.frameCmd(t.id, { cmd: "fill", host, username: e.username, password: e.password });
    t._afName = e.name || e.username || host;
  }

  autofillMenu(anchor) {
    const t = this.tab;
    const list = (t && t._afList) || [];
    if (!list.length) return;
    this.openMenu([{ header: "Password manager" }, ...list.map((e) => ({
      icon: "🔑", label: `${e.name || "(no name)"}${e.username ? " – " + e.username : ""}${e.id === t._filled ? "  ✓" : ""}`,
      run: () => this.tryAutofill(t, e),
    }))], anchor);
  }

  destroy() {
    this.closed = true;
    this.saveSession(true);
    document.removeEventListener("mousedown", this.onDocDown, true);
    window.removeEventListener("message", this.onFrameMsg);
    window.removeEventListener("rmm:pm-autofill", this.onPmReady);
    for (const f of this.frames.values()) f.el.remove();
    this.frames.clear();
  }

  showMsg(html) {
    this.el.msg.innerHTML = html;
    this.el.msg.hidden = !html;
  }

  layout() { /* the page sizes itself (iframe) */ }

  // ------------------------------------------------------------ tab model (client side)
  // Commands keep the names of the old server protocol, so menus and shortcuts
  // stay the same; they are handled right here now.
  send(m) {
    const t = m.tab ? this.tabs.find((x) => x.id === m.tab) : this.tab;
    switch (m.cmd) {
      case "new-tab": this.newTab({ url: m.url, network: m.network, next: m.next, background: m.background }); break;
      case "close-tab": this.closeTab(m.tab || this.active); break;
      case "close-others": this.tabs.filter((x) => x.id !== m.tab).forEach((x) => this.closeTab(x.id)); break;
      case "activate": this.activate(m.tab); break;
      case "move-tab": this.moveTab(m.tab, m.index); break;
      case "navigate": if (t) this.navigate(t, m.url); break;
      case "back": if (t) this.frameCmd(t.id, { cmd: "back" }); break;
      case "forward": if (t) this.frameCmd(t.id, { cmd: "forward" }); break;
      case "reload": if (t) { if (t.url === NEWTAB) this.renderChrome(); else this.frameCmd(t.id, { cmd: "reload" }); } break;
      case "stop": if (t) this.frameCmd(t.id, { cmd: "stop" }); break;
      case "home": if (t) this.navigate(t, this.settings.homepage || NEWTAB); break;
      case "zoom": if (t) { t.zoom = m.zoom || 1; this.frameCmd(t.id, { cmd: "zoom", level: t.zoom }); } break;
      case "network": if (t) this.setNetwork(t, m.network); break;
      case "duplicate": if (t) this.newTab({ url: t.url, network: t.network, next: true }); break;
      case "refresh-networks": this.refreshNetworks(); break;
    }
  }

  newTab({ url, network, next = false, background = false, title = "", noSave = false } = {}) {
    let net = network || (this.isolated ? this.settings.default_network : (this.tab?.network || this.settings.default_network)) || "direct";
    if (!this.networks.some((n) => n.id === net)) net = "direct";
    if (!this.isolated && this.tabs.length && net !== this.tabs[0].network) {
      // same-origin mode: one network for all tabs
      this.setNetworkAll(net);
    }
    const t = { id: newId(), url: url ? this.resolveInput(url) : NEWTAB, title: title || "", favicon: "",
                loading: false, network: net, zoom: 1, canBack: true, canForward: true };
    if (!t.title) t.title = t.url === NEWTAB ? "New Tab" : hostOf(t.url) || t.url;
    const i = this.tabs.findIndex((x) => x.id === this.active);
    if (next && i >= 0) this.tabs.splice(i + 1, 0, t); else this.tabs.push(t);
    if (!background || !this.active) this.activate(t.id);
    else this.renderTabs();
    if (!noSave) this.saveSession();
    return t;
  }

  closeTab(id) {
    const i = this.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const f = this.frames.get(id);
    if (f) { f.el.remove(); this.frames.delete(id); }
    this.tabs.splice(i, 1);
    if (!this.tabs.length) {
      if (this.app) { this.newTab({ url: this.app.url || NEWTAB }); return; }
      this.newTab({ url: NEWTAB });
      return;
    }
    if (this.active === id) this.activate(this.tabs[Math.min(i, this.tabs.length - 1)].id);
    else this.renderTabs();
    this.saveSession();
  }

  activate(id) {
    if (!this.tabs.some((t) => t.id === id)) return;
    this.active = id;
    this.renderTabs();
    this.renderChrome();
    this.saveSession();
  }

  moveTab(id, index) {
    const i = this.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [t] = this.tabs.splice(i, 1);
    this.tabs.splice(Math.max(0, Math.min(index, this.tabs.length)), 0, t);
    this.renderTabs();
    this.saveSession();
  }

  // address bar input -> URL (or search)
  resolveInput(v) {
    v = String(v || "").trim();
    if (!v || v === NEWTAB) return NEWTAB;
    if (/^https?:\/\//i.test(v)) return v;
    if (/^about:/i.test(v)) return NEWTAB;
    const hostLike = /^(\[[0-9a-f:]+\]|[\w-]+(\.[\w-]+)+|localhost|[\w-]+:\d+)(:\d+)?(\/\S*)?$/i.test(v) && !/\s/.test(v);
    if (hostLike) {
      const host = v.split(/[/:]/)[0];
      const ipOrPort = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /:\d+/.test(v) || /\.(local|lan|home|internal|intra|corp)$/i.test(host) || !host.includes(".");
      return (ipOrPort ? "http://" : "https://") + v;
    }
    const eng = this.engines.find((x) => x.id === this.settings.search) || this.engines[0];
    const tpl = eng?.url || "https://duckduckgo.com/?q={q}";
    return tpl.replace("{q}", encodeURIComponent(v).replace(/%20/g, "+"));
  }

  navigate(t, input) {
    const url = this.resolveInput(input);
    t.url = url;
    if (url === NEWTAB) {
      t.title = "New Tab"; t.favicon = ""; t.loading = false;
      const f = this.frames.get(t.id);
      if (f) { f.el.remove(); this.frames.delete(t.id); }
    } else {
      t.title = hostOf(url) || url;
      t.loading = true;
      const f = this.frames.get(t.id);
      if (f) this.frameCmd(t.id, { cmd: "go", url });       // existing frame: navigate in place
    }
    this.renderTabs();
    if (t.id === this.active) this.renderChrome();
    this.saveSession();
  }

  setNetwork(t, net) {
    if (!net || net === t.network) return;
    if (!this.isolated) { this.setNetworkAll(net); return; }
    t.network = net;
    const f = this.frames.get(t.id);
    if (f) { f.el.remove(); this.frames.delete(t.id); }       // other network = other origin -> new frame
    this.renderTabs();
    this.renderChrome();
    this.saveSession();
  }

  // same-origin mode: switching the network applies to every tab (one transport per origin)
  setNetworkAll(net) {
    for (const t of this.tabs) t.network = net;
    for (const f of this.frames.values()) f.el.remove();
    this.frames.clear();
    this.renderTabs();
    this.renderChrome();
    this.saveSession();
    if (this.tabs.length > 1) this.toast(`All tabs now use the network <b>${esc(this.netOf(net).name)}</b> (same-origin mode).`, 4000);
  }

  saveSession(now = false) {
    if (this.app) return;
    clearTimeout(this.saveTimer);
    const run = () => {
      const tabs = this.tabs.map((t) => ({ url: t.url, title: t.title, network: t.network }));
      const active = Math.max(0, this.tabs.findIndex((t) => t.id === this.active));
      bq("/session", { method: "PUT", body: { tabs, active } }).catch(() => {});
    };
    if (now) run(); else this.saveTimer = setTimeout(run, 1200);
  }

  // ------------------------------------------------------------ the page frames
  async frameFor(network) {
    const c = this.frameInfo.get(network);
    if (c && c.exp > Date.now()) return c;
    const d = await bq(`/frame?network=${encodeURIComponent(network)}&parent=${encodeURIComponent(location.origin)}`);
    const info = { origin: d.origin || location.origin, path: d.path, wisp: d.wisp,
                   exp: Date.now() + Math.max(60, (d.ttl || 3600) - 1800) * 1000 };
    this.frameInfo.set(network, info);
    return info;
  }

  async syncFrames() {
    const act = this.tab;
    for (const [id, f] of this.frames) f.el.classList.toggle("on", !!act && id === act.id && act.url !== NEWTAB);
    if (!act || act.url === NEWTAB || this.frames.has(act.id)) { this.showMsg(act && act.url !== NEWTAB ? act._err || "" : ""); this.bindErr(act); return; }
    // create the frame of the active tab (background tabs load when first shown)
    const t = act;
    const f = { el: document.createElement("iframe"), origin: "", ready: false, queue: [], net: t.network };
    this.frames.set(t.id, f);
    f.el.className = "fxb-frame on";
    f.el.setAttribute("allow", "clipboard-read; clipboard-write; fullscreen; camera; microphone; geolocation; autoplay");
    f.el.setAttribute("allowfullscreen", "");
    f.el.setAttribute("referrerpolicy", "no-referrer");
    this.el.view.insertBefore(f.el, this.el.msg);
    try {
      const info = await this.frameFor(t.network);
      if (this.frames.get(t.id) !== f) return;                 // closed / network changed meanwhile
      f.origin = info.origin;
      const hash = new URLSearchParams({ w: info.wisp, p: location.origin, u: t.url, n: t.network,
                                         x: (this.settings.cert_exceptions || []).join(",") });
      if (this._restart) hash.set("r", "2");
      f.el.src = info.origin + info.path + "#" + hash.toString();
      clearTimeout(f.timer);
      f.timer = setTimeout(() => {
        if (!f.ready && this.frames.get(t.id) === f && t.id === this.active)
          this.showMsg(`<div style="font-size:34px">⏳</div><div>The browser does not answer.</div>
            <div style="font-size:12px;max-width:520px">${this.isolated ? `Check that the isolated hostname <b>${esc(new URL(info.origin).host)}</b> resolves to the RMM (wildcard DNS + certificate).` : "Reload the window and try again."}</div>
            <button class="btn btn-primary" data-retry>Try again</button>`);
        this.el.msg.querySelector("[data-retry]")?.addEventListener("click", () => this.reloadFrame(t.id));
      }, 20000);
    } catch (e) {
      this.frames.delete(t.id);
      f.el.remove();
      this.showMsg(`<div style="font-size:34px">⚠️</div><div>${esc(e.message)}</div>`);
    }
  }

  reloadFrame(id) {
    const f = this.frames.get(id);
    if (f) { f.el.remove(); this.frames.delete(id); }
    this.showMsg("");
    this.renderChrome();
  }

  frameCmd(tabId, msg) {
    const f = this.frames.get(tabId);
    if (!f) return;
    msg.sjb = 1;
    if (!f.ready) { f.queue.push(msg); return; }
    try { f.el.contentWindow?.postMessage(msg, f.origin); } catch { /* ignore */ }
  }

  frameMessage(e) {
    const d = e.data;
    if (!d || d.sjb !== 1) return;
    let id = null, f = null;
    for (const [k, v] of this.frames) if (v.el.contentWindow === e.source) { id = k; f = v; break; }
    if (!f || e.origin !== f.origin) return;
    const t = this.tabs.find((x) => x.id === id);
    if (!t) return;
    switch (d.type) {
      case "ready":
        f.ready = true;
        clearTimeout(f.timer);
        if (id === this.active) this.showMsg("");
        if (t.zoom && t.zoom !== 1) f.queue.unshift({ sjb: 1, cmd: "zoom", level: t.zoom });
        for (const m of f.queue.splice(0)) f.el.contentWindow?.postMessage(m, f.origin);
        break;
      case "state": {
        if (d.loading === true && t._err) { t._err = ""; if (id === this.active) this.showMsg(""); }
        if (d.url && /^https?:/i.test(d.url)) t.url = d.url;
        if (typeof d.title === "string" && d.title) t.title = d.title;
        else if (d.url && !t.title) t.title = hostOf(d.url);
        if (typeof d.loading === "boolean") t.loading = d.loading;
        if (typeof d.icon === "string") t.favicon = d.icon;
        if (d.loading === false && /^https?:/i.test(t.url) && t._hist !== t.url) {
          t._hist = t.url;
          bq("/history", { method: "POST", body: { url: t.url, title: t.title || "" } }).catch(() => {});
          if (t.favicon) this.rememberIcon(t.url, t.favicon);
        }
        this.renderTabs();
        if (id === this.active) this.renderChrome();
        this.saveSession();
        break;
      }
      case "open": if (d.url) this.newTab({ url: d.url, network: t.network, next: true }); break;
      case "key": this.handleShortcut({ key: d.key, ctrlKey: d.ctrl, metaKey: d.meta, altKey: d.alt, shiftKey: d.shift, preventDefault() {}, stopPropagation() {} }); break;
      case "loginform":
        if (d.url && d.url !== t._login) { t._login = String(d.url); t._filled = null; t._afList = null; }
        this.tryAutofill(t);
        break;
      case "filled":
        if (d.ok) {
          this.toast(`🔑 <span>Filled in from the password manager</span>: <b>${esc(t._afName || "")}</b>${(t._afList || []).length > 1 ? ` – <a href="#" data-afother>Other account</a>` : ""}`, 6000);
          setTimeout(() => this.root.querySelectorAll("[data-afother]").forEach((a) => { a.onclick = (ev) => { ev.preventDefault(); this.autofillMenu(a); }; }), 0);
        } else if (d.reason === "host") { t._filled = null; }
        break;
      case "find": this.el.findCount.textContent = this.el.findInput.value ? (d.found ? "" : "Phrase not found") : ""; break;
      case "error":
        clearTimeout(f.timer);
        if (id === this.active) this.showMsg(`<div style="font-size:34px">⚠️</div><div>${esc(d.text || "Error")}</div>
          <button class="btn btn-primary" data-retry>Try again</button>`);
        this.el.msg.querySelector("[data-retry]")?.addEventListener("click", () => {
          this.frameInfo.delete(t.network); this.reloadFrame(id);
        });
        break;
      case "certerror":
        t.loading = false;
        if (d.url && /^https?:/i.test(d.url)) t.url = d.url;
        t._errHost = String(d.host || "");
        t.title = t._errHost;
        const why = { UnknownIssuer: "self-signed or unknown issuer", Other: "self-signed or not valid",
          Expired: "expired", NotValidYet: "not valid yet", NotValidForName: "issued for a different name",
          BadSignature: "bad signature", Revoked: "revoked" }[d.text] || d.text || "not trusted";
        t._err = `<div style="font-size:40px">⚠️</div>
          <div style="font-size:18px;font-weight:600">Warning: potential security risk</div>
          <div style="max-width:560px;font-size:13px">The certificate of <b>${esc(t._errHost)}</b> is not trusted
            (${esc(why)}). This is normal for internal devices with a self-signed certificate
            (Proxmox, switches, printers …). If you do not expect this, somebody could be intercepting the connection.</div>
          <div style="display:flex;gap:8px;margin-top:6px"><button class="btn" data-errback>Go back</button>
            <button class="btn btn-danger" data-certok>Accept the risk and continue</button></div>
          <div style="font-size:11px;color:var(--fx-sub)">The exception applies only to ${esc(t._errHost)} and can be removed in ⚙ Settings.</div>`;
        this.renderTabs();
        if (id === this.active) { this.showMsg(t._err); this.bindErr(t); this.renderChrome(); }
        break;
      case "pageerror":
        t.loading = false;
        t._err = `<div style="font-size:34px">⚠️</div><div style="font-weight:600">The page could not be loaded</div>
          <div style="max-width:620px;font-size:12px;word-break:break-word;color:var(--fx-sub)">${esc(d.url || "")}<br>${esc(d.text || "")}</div>
          <div style="display:flex;gap:8px;margin-top:6px"><button class="btn" data-errretry>Try again</button>
            <button class="btn btn-primary" data-restart>Restart browser</button></div>`;
        this.renderTabs();
        if (id === this.active) { this.showMsg(t._err); this.bindErr(t); this.renderChrome(); }
        break;
      case "download": this.onDownload(d); break;
      case "cleared": break;
    }
  }

  // ------------------------------------------------------------ downloads
  // Files go to the own space ("My space/Downloads", module "spaces") or to this computer,
  // depending on the setting; without the module always to this computer.
  onDownload(d) {
    const mb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round((n || 0) / 1024))} KB`);
    this.dl = this.dl || new Map();
    let el = this.dl.get(d.id);
    if (!el) {
      if (!this.dlBox) {
        this.dlBox = document.createElement("div");
        this.dlBox.style.cssText = "position:absolute;right:12px;bottom:12px;z-index:60;display:flex;flex-direction:column;gap:6px;max-width:min(360px,90%)";
        this.root.appendChild(this.dlBox);
      }
      el = document.createElement("div");
      el.className = "fxb-dlg";
      el.style.cssText = "min-width:0;padding:10px 12px;font-size:12.5px;display:flex;flex-direction:column;gap:6px";
      this.dl.set(d.id, el);
      this.dlBox.appendChild(el);
    }
    const show = (text, buttons = []) => {
      el.innerHTML = `<div style="display:flex;gap:8px;align-items:center"><b data-no-i18n style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(d.name)}">⬇ ${esc(d.name)}</b>
        <button class="fxb-ib fxb-ib-sm" data-dlx title="Hide">✕</button></div><div>${esc(text)}</div>
        ${buttons.length ? `<div style="display:flex;gap:6px;flex-wrap:wrap">${buttons.map((b, i) => `<button class="btn btn-sm" data-dlb="${i}">${esc(b[0])}</button>`).join("")}</div>` : ""}`;
      el.querySelector("[data-dlx]").onclick = () => { el.style.display = "none"; };
      el.querySelectorAll("[data-dlb]").forEach((b) => { b.onclick = () => buttons[+b.dataset.dlb][1](); });
    };
    const local = () => { downloadBlob(d.name, d.blob); show("Saved on this computer"); setTimeout(() => el.remove(), 6000); };
    const space = async () => {
      show("Saving in your space …");
      try {
        const where = await saveToSpace(d.name, d.blob);
        show(`Saved: ${where}`, [["Open folder", () => openModuleApp("spaces", { path: DL_DIR })], ["Also on this computer", local]]);
        setTimeout(() => el.remove(), 15000);
      } catch (e) { show(`Not saved in the space: ${e.message}`, [["Save on this computer", local], ["Try again", space]]); }
    };
    if (d.state === "start") show("Download starts …");
    else if (d.state === "progress") show(d.size ? `${mb(d.got)} of ${mb(d.size)}` : mb(d.got));
    else if (d.state === "failed") show(`Download failed: ${d.text || ""}`);
    else if (d.state === "done") {
      const mode = isModuleOn("spaces") ? (this.settings.downloads || "space") : "local";
      if (mode === "local") local();
      else if (mode === "space") space();
      else { el.style.display = ""; show(`${mb(d.size)} - where to?`, [["My space", space], ["This computer", local]]); }
    }
  }

  // buttons of the warning / error page shown over the tab
  bindErr(t) {
    if (!t || !t._err) return;
    const m = this.el.msg;
    m.querySelector("[data-errback]")?.addEventListener("click", () => {
      t._err = ""; this.showMsg(""); this.frameCmd(t.id, { cmd: "back" });
    });
    m.querySelector("[data-errretry]")?.addEventListener("click", () => {
      t._err = ""; this.showMsg(""); this.frameCmd(t.id, { cmd: "reload" });
    });
    m.querySelector("[data-restart]")?.addEventListener("click", () => this.restartBrowser());
    m.querySelector("[data-certok]")?.addEventListener("click", () => this.acceptCert(t));
  }

  // remember a certificate exception for host:port, then reconnect all tabs
  async acceptCert(t) {
    const host = t._errHost;
    if (!host) return;
    const list = [...new Set([...(this.settings.cert_exceptions || []), host])];
    try {
      const r = await bq("/settings", { method: "PUT", body: { cert_exceptions: list } });
      this.settings = r.settings;
    } catch (e) { this.toast(`⚠️ ${esc(e.message)}`); return; }
    t._err = "";
    this.restartBrowser();
  }

  // "Restart browser" = full restart, not a page reload:
  //   1. the backend closes all Wisp connections of this user (POST /restart)
  //   2. all tab frames are removed, new tickets are fetched
  //   3. the first new host page unregisters the service worker, registers it
  //      again and creates a new transport (hash r=2), then the tabs reload
  async restartBrowser() {
    if (this._restarting) return;
    this._restarting = true;
    this.toast("🔄 Restarting browser …", 2500);
    try { await bq("/restart", { method: "POST" }); } catch { /* still restart the client side */ }
    this.frameInfo.clear();
    for (const t of this.tabs) t._err = "";
    for (const [, f] of this.frames) { clearTimeout(f.timer); f.el.remove(); }
    this.frames.clear();
    this.showMsg("");
    this._restart = true;
    this.renderChrome();
    try { await this.syncFrames(); } finally { this._restart = false; this._restarting = false; }
  }

  // favicons of bookmarks/new-tab tiles: remembered from tabs that showed the site
  rememberIcon(url, icon) {
    try {
      const k = "rmm_sjb_icons";
      const m = JSON.parse(localStorage.getItem(k) || "{}");
      m[hostOf(url)] = icon;
      const keys = Object.keys(m);
      if (keys.length > 120) delete m[keys[0]];
      localStorage.setItem(k, JSON.stringify(m));
    } catch { /* full */ }
  }

  renderTabs() {
    const L = this.el.tablist;
    L.innerHTML = this.tabs.map((t) => {
      const net = this.netOf(t.network);
      const ico = t.loading ? `<span class="fxb-spin"></span>` : t.crashed ? "💥"
        : t.favicon ? `<img src="${esc(t.favicon)}" alt="">` : t.url === NEWTAB ? "🦊" : "🌐";
      return `<div class="fxb-tab ${t.id === this.active ? "on" : ""} ${t.sleeping ? "sleep" : ""}" draggable="true" data-id="${esc(t.id)}" title="${esc(t.title)}${t.url && t.url !== NEWTAB ? "\n" + esc(t.url) : ""}">
        <span class="ico">${ico}</span><span class="ttl">${esc(t.title)}</span>
        <button class="x" data-x title="Close tab (Ctrl+W)">✕</button>
        ${net.color ? `<span class="net" style="background:${esc(net.color)}"></span>` : ""}</div>`;
    }).join("");
    L.querySelectorAll(".fxb-tab").forEach((el) => {
      const id = el.dataset.id;
      el.addEventListener("mousedown", (e) => {
        if (e.button === 1) { e.preventDefault(); this.send({ cmd: "close-tab", tab: id }); return; }
        if (e.button === 0 && !e.target.closest("[data-x]") && id !== this.active) this.send({ cmd: "activate", tab: id });
      });
      el.querySelector("[data-x]").addEventListener("click", (e) => { e.stopPropagation(); this.send({ cmd: "close-tab", tab: id }); });
      el.addEventListener("dblclick", (e) => e.stopPropagation());
      el.addEventListener("contextmenu", (e) => { e.preventDefault(); this.tabMenu(id, e); });
      el.addEventListener("dragstart", (e) => { this.dragId = id; el.classList.add("drag"); e.dataTransfer.effectAllowed = "move"; });
      el.addEventListener("dragend", () => { el.classList.remove("drag"); this.dragId = null; });
      el.addEventListener("dragover", (e) => { if (this.dragId) e.preventDefault(); });
      el.addEventListener("drop", (e) => {
        e.preventDefault();
        if (!this.dragId || this.dragId === id) return;
        const to = this.tabs.findIndex((t) => t.id === id);
        this.send({ cmd: "move-tab", tab: this.dragId, index: to });
      });
    });
    L.ondblclick = (e) => { if (e.target === L) this.send({ cmd: "new-tab" }); };
    L.querySelector(".fxb-tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  // ------------------------------------------------------------ toolbar / view state

  // ------------------------------------------------------------ toolbar / view state
  renderChrome() {
    const t = this.tab;
    const e = this.el;
    if (!t || !e) return;
    e.back.disabled = t.url === NEWTAB;
    e.fwd.disabled = t.url === NEWTAB;
    e.reload.textContent = t.loading ? "✕" : "↻";
    e.reload.title = t.loading ? "Stop loading this page (Esc)" : "Reload current page (Ctrl+R)";
    if (document.activeElement !== e.url) e.url.value = t.url === NEWTAB ? "" : t.url;
    const net = this.netOf(t.network);
    const lock = t.url === NEWTAB ? "🔍" : /^https:/i.test(t.url) ? "🔒" : isWeb(t.url) ? "⚠️" : "ⓘ";
    e.ident.innerHTML = `${lock}${net.kind === "agent" ? ` <span class="dot" style="background:${esc(net.color)}"></span>${esc(net.name)}`
      : net.kind === "client" ? ` 💻 ${esc(net.name)}` : ""}`;
    e.ident.title = `${/^https:/i.test(t.url) ? "Secure connection (TLS end to end in this browser)" : isWeb(t.url) ? "Connection is not secure" : ""}\nNetwork: ${net.name}${net.detail ? " – " + net.detail : ""}\nClick to change the network`;
    const bm = this.bookmarks.items.find((b) => b.url === t.url);
    e.star.textContent = bm ? "★" : "☆";
    e.star.style.color = bm ? "var(--fx-acc)" : "";
    e.url.placeholder = `Search with ${this.engines.find((x) => x.id === this.settings.search)?.name || "DuckDuckGo"} or enter address`;
    const nt = this.root.querySelector(".fxb-newtab");
    if (t.url === NEWTAB) { if (!nt || nt.dataset.tab !== t.id) this.renderNewTab(t); }
    else nt?.remove();
    this.syncFrames();
  }

  action(a, btn, ev) {
    const t = this.tab;
    switch (a) {
      case "newtab": this.send({ cmd: "new-tab" }); break;
      case "tablist": this.tabListMenu(btn); break;
      case "back": this.send({ cmd: "back", tab: t?.id }); break;
      case "fwd": this.send({ cmd: "forward", tab: t?.id }); break;
      case "reload": this.send({ cmd: t?.loading ? "stop" : "reload", tab: t?.id, hard: ev?.shiftKey }); break;
      case "home": this.send({ cmd: "home", tab: t?.id }); break;
      case "ident": this.identMenu(btn); break;
      case "star": this.starPopup(); break;
      case "menu": this.mainMenu(btn); break;
      case "restart": this.restartBrowser(); break;
    }
  }

  // ------------------------------------------------------------ address bar

  bindUrlbar() {
    const inp = this.el.url, box = this.el.sugg;
    let items = [], sel = -1, timer = null, seq = 0;
    const close = () => { box.hidden = true; items = []; sel = -1; };
    const draw = () => {
      box.innerHTML = items.map((it, i) => `<div class="${i === sel ? "sel" : ""}" data-i="${i}">
        <span>${it.icon}</span><span style="overflow:hidden;text-overflow:ellipsis">${esc(it.title)}</span>
        ${it.url ? `<span class="u">— ${esc(it.url)}</span>` : ""}</div>`).join("");
      box.hidden = !items.length;
      box.querySelectorAll("[data-i]").forEach((el) => el.addEventListener("mousedown", (e) => {
        e.preventDefault(); go(items[+el.dataset.i].go);
      }));
    };
    const go = (val) => {
      close();
      const v = (val ?? inp.value).trim();
      if (!v) return;
      inp.blur();
      this.send({ cmd: "navigate", tab: this.active, url: v });
      this.el.sink.focus();
    };
    const suggest = async () => {
      const v = inp.value.trim();
      const my = ++seq;
      if (!v) { close(); return; }
      const low = v.toLowerCase();
      const eng = this.engines.find((x) => x.id === this.settings.search)?.name || "DuckDuckGo";
      const out = [{ icon: "🔍", title: `${v} — Search with ${eng}`, go: v }];
      const marks = this.bookmarks.items.filter((b) => (b.title + " " + b.url).toLowerCase().includes(low)).slice(0, 4)
        .map((b) => ({ icon: "★", title: b.title || b.url, url: b.url, go: b.url }));
      let hist = [];
      try { hist = (await bq(`/history?q=${encodeURIComponent(v)}&limit=8`)).history; } catch { /* ignore */ }
      if (my !== seq) return;
      const seen = new Set(marks.map((m) => m.url));
      const h = hist.filter((x) => !seen.has(x.url) && seen.add(x.url)).slice(0, 6)
        .map((x) => ({ icon: "🕘", title: x.title || x.url, url: x.url, go: x.url }));
      items = [...out, ...marks, ...h];
      sel = -1;
      draw();
    };
    let selectOnUp = false;                     // like Firefox: one click selects the whole address
    inp.addEventListener("focus", () => { inp.select(); selectOnUp = true; });
    inp.addEventListener("mouseup", (e) => { if (selectOnUp) { e.preventDefault(); inp.select(); } selectOnUp = false; });
    inp.addEventListener("keydown", () => { selectOnUp = false; }, true);
    inp.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(suggest, 120); });
    inp.addEventListener("blur", () => setTimeout(close, 150));
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!items.length) return;
        e.preventDefault();
        if (e.key === "ArrowDown") sel = sel + 1 >= items.length ? -1 : sel + 1;
        else sel = sel - 1 < -1 ? items.length - 1 : sel - 1;
        draw();
        if (sel >= 0 && items[sel].url) inp.value = items[sel].url;
      } else if (e.key === "Enter") {
        e.preventDefault();
        go(sel >= 0 ? items[sel].go : inp.value);
      } else if (e.key === "Escape") {
        close(); inp.value = this.tab?.url === NEWTAB ? "" : (this.tab?.url || ""); inp.select();
      }
    });
  }

  // ------------------------------------------------------------ page view input

  handleShortcut(e) {
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    const t = this.tab;
    const hit = (fn) => { e.preventDefault(); e.stopPropagation(); fn(); return true; };
    if (mod && !e.altKey) {
      if (k === "t") return hit(() => this.send({ cmd: "new-tab" }));
      if (k === "w") return hit(() => this.send({ cmd: "close-tab", tab: this.active }));
      if (k === "l") return hit(() => { this.el.url.focus(); this.el.url.select(); });
      if (k === "r") return hit(() => this.send({ cmd: "reload", tab: this.active, hard: e.shiftKey }));
      if (k === "f") return hit(() => this.openFind());
      if (k === "d") return hit(() => this.starPopup());
      if (k === "h") return hit(() => this.library("history"));
      if (k === "b" && e.shiftKey) return hit(() => this.library("bookmarks"));
      if (k === "+" || k === "=") return hit(() => this.zoomBy(0.1));
      if (k === "-") return hit(() => this.zoomBy(-0.1));
      if (k === "0") return hit(() => this.send({ cmd: "zoom", tab: this.active, zoom: 1 }));
      if (k === "tab") return hit(() => this.cycleTab(e.shiftKey ? -1 : 1));
      if (k === "pagedown") return hit(() => this.cycleTab(1));
      if (k === "pageup") return hit(() => this.cycleTab(-1));
      if (/^[1-9]$/.test(k)) return hit(() => {
        const i = k === "9" ? this.tabs.length - 1 : +k - 1;
        if (this.tabs[i]) this.send({ cmd: "activate", tab: this.tabs[i].id });
      });
    }
    if (e.altKey && !mod) {
      if (e.key === "ArrowLeft") return hit(() => this.send({ cmd: "back", tab: this.active }));
      if (e.key === "ArrowRight") return hit(() => this.send({ cmd: "forward", tab: this.active }));
      if (e.key === "Home") return hit(() => this.send({ cmd: "home", tab: this.active }));
    }
    if (e.key === "F5") return hit(() => this.send({ cmd: "reload", tab: this.active, hard: mod }));
    if (e.key === "F6") return hit(() => { this.el.url.focus(); this.el.url.select(); });
    if (e.key === "Escape" && t?.loading) { this.send({ cmd: "stop", tab: this.active }); }
    return false;
  }

  bindShortcuts() {
    // shortcuts also work while the focus is in the toolbar of this window
    this.root.addEventListener("keydown", (e) => {
      if (e.target === this.el.url) return;
      if (e.target.closest?.(".fxb-dlg, .fxb-panel, .fxb-find, .fxb-newtab")) return;
      this.handleShortcut(e);
    });
  }

  cycleTab(d) {
    if (!this.tabs.length) return;
    const i = this.tabs.findIndex((t) => t.id === this.active);
    const n = this.tabs[(i + d + this.tabs.length) % this.tabs.length];
    this.send({ cmd: "activate", tab: n.id });
  }

  zoomBy(d) {
    const t = this.tab; if (!t) return;
    const steps = [0.3, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.2, 1.33, 1.5, 1.7, 2, 2.4, 3];
    const cur = t.zoom || 1;
    const next = d > 0 ? steps.find((s) => s > cur + 0.001) : [...steps].reverse().find((s) => s < cur - 0.001);
    if (next) this.send({ cmd: "zoom", tab: t.id, zoom: next });
  }

  async copyText(text) {
    try { await navigator.clipboard.writeText(text); return; } catch { /* fallback */ }
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.cssText = "position:fixed;left:-9999px";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } catch { /* ignore */ }
    ta.remove();
    this.el.sink.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------ menus (generic)

  openMenu(items, at) {
    this.closeMenu();
    const m = document.createElement("div");
    m.className = "fxb-menu";
    m.innerHTML = items.map((it, i) => it === "-" ? `<div class="sep"></div>`
      : it.header ? `<div class="hd">${esc(it.header)}</div>`
      : it.html ? `<div data-raw="${i}">${it.html}</div>`
      : `<div class="mi ${it.disabled ? "dis" : ""}" data-i="${i}">${it.icon ? `<span style="width:18px;text-align:center">${it.icon}</span>` : `<span style="width:18px"></span>`}<span>${esc(it.label)}</span>${it.key ? `<span class="k">${esc(it.key)}</span>` : ""}</div>`).join("");
    this.root.appendChild(m);
    const rb = this.root.getBoundingClientRect();
    let x, y;
    if (at instanceof Element) {
      const r = at.getBoundingClientRect();
      x = r.right - rb.left; y = r.bottom - rb.top + 2;
      m.style.left = Math.max(4, x - m.offsetWidth) + "px";
      if (at.closest(".fxb-tabs, .fxb-marks") || at.classList.contains("fxb-ident")) m.style.left = Math.max(4, Math.min(r.left - rb.left, rb.width - m.offsetWidth - 4)) + "px";
    } else {
      x = at.clientX - rb.left; y = at.clientY - rb.top;
      m.style.left = Math.max(4, Math.min(x, rb.width - m.offsetWidth - 4)) + "px";
    }
    m.style.top = Math.max(4, Math.min(y, rb.height - m.offsetHeight - 4)) + "px";
    m.querySelectorAll("[data-i]").forEach((el) => el.addEventListener("click", () => {
      const it = items[+el.dataset.i];
      if (it.disabled) return;
      if (!it.keep) this.closeMenu();
      it.run?.();
    }));
    items.forEach((it, i) => { if (it.html && it.bind) it.bind(m.querySelector(`[data-raw="${i}"]`)); });
    this.menuEl = m;
    return m;
  }

  closeMenu() { this.menuEl?.remove(); this.menuEl = null; }

  // menu entries of all networks, grouped: server / agent links (VPN) / via client
  netItems(current, pick) {
    const dot = (c) => `<span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${esc(c)}"></span>`;
    const item = (n) => ({
      icon: n.kind === "agent" ? dot(n.color) : n.kind === "client" ? "💻" : "🗄",
      label: `${n.name}${n.kind !== "direct" && !n.online ? " (offline)" : ""}${n.id === current ? "  ✓" : ""}`,
      disabled: n.id === current, run: () => pick(n.id),
    });
    const by = (k) => this.networks.filter((n) => n.kind === k);
    const items = by("direct").map(item);
    if (by("agent").length) items.push("-", { header: "Agent links (VPN)" }, ...by("agent").map(item));
    if (by("client").length) items.push("-", { header: "Via client (network + localhost)" }, ...by("client").map(item));
    if (!by("agent").length && !by("client").length)
      items.push("-", { label: "No client networks: needs access to a client with the right “VPN”", disabled: true });
    return items;
  }

  networkMenu(anchor, pick, header, current) {
    this.send({ cmd: "refresh-networks" });
    this.openMenu([{ header }, ...this.netItems(current, pick)], anchor);
  }


  identMenu(btn) {
    const t = this.tab;
    if (!t) return;
    this.send({ cmd: "refresh-networks" });
    this.openMenu([{ header: this.isolated ? "Network of this tab" : "Network (all tabs)" },
      ...this.netItems(t.network, (id) => this.send({ cmd: "network", tab: t.id, network: id }))], btn);
  }

  tabMenu(id, e) {
    const t = this.tabs.find((x) => x.id === id);
    this.openMenu([
      { icon: "＋", label: "New Tab", key: "Ctrl+T", run: () => this.send({ cmd: "new-tab", next: true }) },
      "-",
      { icon: "↻", label: "Reload Tab", run: () => this.send({ cmd: "reload", tab: id }) },
      { icon: "⧉", label: "Duplicate Tab", run: () => this.send({ cmd: "duplicate", tab: id }) },
      { icon: "☆", label: "Bookmark Tab", run: () => t && this.addBookmark(t.title, t.url), disabled: !t || !isWeb(t.url) },
      { icon: "🔗", label: "Open in network …", run: () => setTimeout(() => this.networkMenu(e, (net) => this.send({ cmd: "network", tab: id, network: net }), "Open this tab in", t?.network)) },
      "-",
      { icon: "✕", label: "Close Tab", key: "Ctrl+W", run: () => this.send({ cmd: "close-tab", tab: id }) },
      { label: "Close Other Tabs", run: () => this.send({ cmd: "close-others", tab: id }), disabled: this.tabs.length < 2 },
    ], e);
  }

  tabListMenu(btn) {
    this.openMenu(this.tabs.map((t) => ({
      icon: t.favicon ? `<img src="${esc(t.favicon)}" style="width:14px;height:14px">` : "🌐",
      label: (t.id === this.active ? "• " : "") + (t.title || "").slice(0, 60),
      run: () => this.send({ cmd: "activate", tab: t.id }),
    })), btn);
  }


  mainMenu(btn) {
    const t = this.tab;
    const zoom = Math.round((t?.zoom || 1) * 100);
    this.openMenu([
      { icon: "＋", label: "New tab", key: "Ctrl+T", run: () => this.send({ cmd: "new-tab" }) },
      { icon: "🔗", label: "New tab in network …", run: () => setTimeout(() => this.networkMenu(btn, (net) => this.send({ cmd: "new-tab", network: net }), "Open new tab in")) },
      "-",
      { icon: "★", label: "Bookmarks", key: "Ctrl+Shift+B", run: () => this.library("bookmarks") },
      { icon: "🕘", label: "History", key: "Ctrl+H", run: () => this.library("history") },
      "-",
      { html: `<div class="zoomrow"><span style="flex:1">Zoom</span><button data-z="-">−</button><button data-z="1" style="min-width:56px">${zoom} %</button><button data-z="+">＋</button></div>`,
        bind: (el) => el.querySelectorAll("[data-z]").forEach((b) => b.addEventListener("click", () => {
          if (b.dataset.z === "+") this.zoomBy(0.1); else if (b.dataset.z === "-") this.zoomBy(-0.1);
          else this.send({ cmd: "zoom", tab: t?.id, zoom: 1 });
          setTimeout(() => this.mainMenu(btn), 120);
        })) },
      "-",
      { icon: "🔍", label: "Find in page …", key: "Ctrl+F", run: () => this.openFind() },
      "-",
      { icon: "⭐", label: "Save page as web app …", disabled: !t || !isWeb(t.url) || !!this.app, run: () => this.saveAsApp() },
      { icon: "⚙", label: "Settings", run: () => this.settingsDialog() },
      { icon: "🧹", label: "Clear cookies and site data …", run: () => this.clearCookies() },
      { icon: "🔄", label: "Restart browser", run: () => this.restartBrowser() },
    ], btn);
  }


  toast(html, ms = 5000) {
    const el = document.createElement("div");
    el.className = "fxb-toast";
    el.innerHTML = html;
    this.root.querySelectorAll(".fxb-toast").forEach((x) => x.remove());
    this.root.appendChild(el);
    setTimeout(() => el.remove(), ms);
  }

  // ------------------------------------------------------------ find bar

  bindFind() {
    const f = this.el.find, inp = this.el.findInput;
    let t = null;
    const run = (back = false) => this.frameCmd(this.active, { cmd: "find", text: inp.value, back });
    inp.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => run(), 200); });
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); run(e.shiftKey); }
      if (e.key === "Escape") this.closeFind();
    });
    f.querySelector("[data-f=next]").onclick = () => run(false);
    f.querySelector("[data-f=prev]").onclick = () => run(true);
    f.querySelector("[data-f=close]").onclick = () => this.closeFind();
  }
  openFind() { this.el.find.hidden = false; this.layout(); this.el.findInput.focus(); this.el.findInput.select(); }
  closeFind() { this.el.find.hidden = true; this.el.findCount.textContent = ""; this.frameCmd(this.active, { cmd: "find-clear" }); this.el.sink.focus(); }

  // ------------------------------------------------------------ new-tab page

  renderNewTab(t) {
    this.root.querySelector(".fxb-newtab")?.remove();
    const el = document.createElement("div");
    el.className = "fxb-newtab";
    el.dataset.tab = t.id;
    const tiles = this.bookmarks.items.slice(0, 24);
    const eng = this.engines.find((x) => x.id === this.settings.search)?.name || "DuckDuckGo";
    el.innerHTML = `<div class="logo">🧭</div>
      <div class="srch"><span>🔍</span><input class="ui-raw" placeholder="Search with ${esc(eng)} or enter address"></div>
      <div class="tiles">${tiles.map((b) => `<div class="tile" data-u="${esc(b.url)}" title="${esc(b.url)}">
          <div class="sq"><img src="${esc(this.faviconFor(b.url))}" alt="" onerror="this.replaceWith(document.createTextNode('${esc((b.title || hostOf(b.url) || "?").trim()[0] || "?").toUpperCase().replace(/'/g, "")}'))"></div>
          <div class="nm">${esc(b.title || hostOf(b.url))}</div></div>`).join("")}</div>
      ${tiles.length ? "" : `<div style="color:var(--fx-sub);margin-top:10px">Bookmarks you add (☆ in the address bar) show up here.</div>`}
      ${this.networks.length > 1 ? `<div style="margin-top:26px;color:var(--fx-sub);font-size:12px">Network of this tab: <b>${esc(this.netOf(t.network).name)}</b> – change it with the button left of the address.</div>` : ""}`;
    this.el.view.appendChild(el);
    const inp = el.querySelector("input");
    inp.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && inp.value.trim()) this.send({ cmd: "navigate", tab: t.id, url: inp.value.trim() });
    });
    el.querySelectorAll("[data-u]").forEach((x) => x.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey) this.send({ cmd: "new-tab", url: x.dataset.u, background: true, next: true });
      else this.send({ cmd: "navigate", tab: t.id, url: x.dataset.u });
    }));
    setTimeout(() => { if (document.activeElement !== this.el.url) inp.focus(); }, 30);
  }

  // favicons of bookmarks: origin/favicon.ico can't be loaded from the dashboard
  // (internal hosts); use the stored icon if a tab showed the page before

  // favicons of bookmarks: remembered from tabs that showed the site
  faviconFor(url) {
    const b = this.bookmarks.items.find((x) => x.url === url);
    if (b?.icon) return b.icon;
    const t = this.tabs.find((x) => hostOf(x.url) && hostOf(x.url) === hostOf(url) && x.favicon);
    if (t?.favicon) return t.favicon;
    try { return JSON.parse(localStorage.getItem("rmm_sjb_icons") || "{}")[hostOf(url)] || "data:,"; } catch { return "data:,"; }
  }

  async loadBookmarks() {
    try { this.bookmarks = await bq("/bookmarks"); } catch { /* no permission / offline */ }
    this.renderMarks();
    this.renderChrome();
  }

  renderMarks() {
    const el = this.el.marks;
    const bar = this.bookmarks.items.filter((b) => b.folder === "toolbar");
    const folders = (this.bookmarks.folders || []).filter((f) => f !== "toolbar" && f !== "menu");
    el.innerHTML = bar.map((b) => `<button class="fxb-mark" data-b="${esc(b.id)}" title="${esc(b.title)}\n${esc(b.url)}">
        <img src="${esc(this.faviconFor(b.url))}" onerror="this.style.display='none'">${esc(b.title || hostOf(b.url) || b.url)}</button>`).join("")
      + folders.map((f) => `<button class="fxb-mark" data-folder="${esc(f)}">📁 ${esc(f)}</button>`).join("")
      + `<span style="flex:1"></span><button class="fxb-mark" data-folder="menu" title="Other bookmarks">📁 Other Bookmarks</button>`;
    if (!bar.length && !folders.length) el.insertAdjacentHTML("afterbegin", `<span style="color:var(--fx-sub);font-size:12px;padding:0 6px">For quick access, place your bookmarks here on the bookmarks toolbar.</span>`);
    const open = (b, e) => {
      if (e.button === 1 || e.ctrlKey || e.metaKey) this.send({ cmd: "new-tab", url: b.url, background: true, next: true });
      else this.send({ cmd: "navigate", tab: this.active, url: b.url });
    };
    el.querySelectorAll("[data-b]").forEach((x) => {
      const b = this.bookmarks.items.find((i) => i.id === x.dataset.b);
      x.addEventListener("click", (e) => open(b, e));
      x.addEventListener("auxclick", (e) => { if (e.button === 1) open(b, e); });
      x.addEventListener("contextmenu", (e) => { e.preventDefault(); this.bookmarkMenu(b, e); });
    });
    el.querySelectorAll("[data-folder]").forEach((x) => x.addEventListener("click", () => {
      const items = this.bookmarks.items.filter((b) => b.folder === x.dataset.folder);
      this.openMenu(items.length ? items.map((b) => ({ icon: "☆", label: b.title || b.url, run: () => this.send({ cmd: "navigate", tab: this.active, url: b.url }) }))
        .concat(["-", { label: "Open All in Tabs", run: () => items.forEach((b) => this.send({ cmd: "new-tab", url: b.url, background: true })) }])
        : [{ label: "(Empty)", disabled: true }], x);
    }));
  }

  bookmarkMenu(b, e) {
    this.openMenu([
      { label: "Open", run: () => this.send({ cmd: "navigate", tab: this.active, url: b.url }) },
      { label: "Open in New Tab", run: () => this.send({ cmd: "new-tab", url: b.url, next: true }) },
      { label: "Open in network …", run: () => setTimeout(() => this.networkMenu(e, (net) => this.send({ cmd: "new-tab", url: b.url, network: net }), "Open in")) },
      "-",
      { label: "Edit Bookmark …", run: () => this.editBookmark(b) },
      { label: "Copy Link", run: () => this.copyText(b.url) },
      { label: "Delete Bookmark", run: () => this.deleteBookmark(b.id) },
    ], e);
  }

  async addBookmark(title, url, folder = "toolbar") {
    try {
      const t = this.tabs.find((x) => x.url === url);
      await bq("/bookmarks", { method: "POST", body: { title: title || url, url, folder } });
      await this.loadBookmarks();
      if (t?.favicon) { /* icon is taken from open tabs */ }
      this.toast("★ Bookmark added", 2500);
    } catch (e) { this.toast(`⚠️ ${esc(e.message)}`); }
  }

  async deleteBookmark(id) {
    try { await bq(`/bookmarks/${id}`, { method: "DELETE" }); await this.loadBookmarks(); }
    catch (e) { this.toast(`⚠️ ${esc(e.message)}`); }
  }

  starPopup() {
    const t = this.tab;
    if (!t || !isWeb(t.url)) return;
    const b = this.bookmarks.items.find((x) => x.url === t.url);
    if (b) { this.editBookmark(b, true); return; }
    bq("/bookmarks", { method: "POST", body: { title: t.title, url: t.url, folder: "toolbar" } })
      .then(async (nb) => { await this.loadBookmarks(); this.editBookmark(nb, true, true); })
      .catch((e) => this.toast(`⚠️ ${esc(e.message)}`));
  }

  editBookmark(b, fromStar = false, isNew = false) {
    const folders = [...new Set(["toolbar", "menu", ...(this.bookmarks.folders || [])])];
    const label = (f) => f === "toolbar" ? "Bookmarks Toolbar" : f === "menu" ? "Other Bookmarks" : f;
    const ov = document.createElement("div");
    ov.className = "fxb-overlay";
    ov.innerHTML = `<div class="fxb-dlg" style="min-width:380px">
      <div style="font-weight:600;font-size:14px;margin-bottom:12px">${isNew ? "Bookmark added" : "Edit bookmark"}</div>
      <label style="font-size:12px;color:var(--fx-sub)">Name</label><input type="text" data-n value="${esc(b.title)}">
      <label style="font-size:12px;color:var(--fx-sub);display:block;margin-top:8px">URL</label><input type="text" data-u value="${esc(b.url)}">
      <label style="font-size:12px;color:var(--fx-sub);display:block;margin-top:8px">Folder</label>
      <select data-f>${folders.map((f) => `<option value="${esc(f)}" ${f === b.folder ? "selected" : ""}>${esc(label(f))}</option>`).join("")}
        <option value="__new">New folder …</option></select>
      <div class="row ui-modal-foot"><button class="btn btn-danger" data-del style="margin-right:auto">Remove bookmark</button>
        <button class="btn" data-no>Cancel</button><button class="btn btn-primary" data-yes>Save</button></div></div>`;
    this.root.appendChild(ov);
    const sel = ov.querySelector("[data-f]");
    sel.addEventListener("change", async () => {
      if (sel.value !== "__new") return;
      const name = await uiPrompt("New bookmark folder", { placeholder: "Folder name" });
      if (!name) { sel.value = b.folder; return; }
      try { await bq("/folders", { method: "POST", body: { name } }); } catch { /* exists */ }
      sel.insertAdjacentHTML("afterbegin", `<option value="${esc(name)}">${esc(name)}</option>`);
      sel.value = name;
    });
    const close = () => { ov.remove(); this.el.sink.focus(); };
    ov.addEventListener("mousedown", (e) => { if (e.target === ov) close(); });
    ov.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") close(); });
    ov.querySelector("[data-no]").onclick = close;
    ov.querySelector("[data-del]").onclick = async () => { close(); await this.deleteBookmark(b.id); };
    ov.querySelector("[data-yes]").onclick = async () => {
      try {
        await bq(`/bookmarks/${b.id}`, { method: "PUT", body: { title: ov.querySelector("[data-n]").value,
          url: ov.querySelector("[data-u]").value, folder: sel.value === "__new" ? b.folder : sel.value } });
        close(); await this.loadBookmarks();
        if (this.panel?.dataset.kind === "bookmarks") this.library("bookmarks");
      } catch (e) { this.toast(`⚠️ ${esc(e.message)}`); }
    };
    setTimeout(() => ov.querySelector("[data-n]").select(), 20);
  }

  // ------------------------------------------------------------ library (history / bookmarks)

  async library(kind) {
    this.panel?.remove();
    const p = document.createElement("div");
    p.className = "fxb-panel";
    p.dataset.kind = kind;
    p.innerHTML = `<div class="ph"><div class="tabs tab-bar">
        <button data-k="history" class="tab-btn${kind === "history" ? " active" : ""}">🕘 History</button>
        <button data-k="bookmarks" class="tab-btn${kind === "bookmarks" ? " active" : ""}">★ Bookmarks</button></div>
        <button class="fxb-ib" data-close title="Close">✕</button></div>
      <div style="padding:8px 12px;display:flex;gap:6px"><input type="text" data-q placeholder="Search" style="flex:1">
        ${kind === "history" ? `<button class="btn" data-clear>Clear history</button>` : ""}
        ${kind === "bookmarks" ? `<button class="btn" data-folder>New folder</button>` : ""}</div>
      <div class="pb">Loading …</div>`;
    this.root.appendChild(p);
    this.panel = p;
    p.querySelector("[data-close]").onclick = () => { p.remove(); this.panel = null; this.el.sink.focus(); };
    p.querySelectorAll("[data-k]").forEach((b) => b.onclick = () => this.library(b.dataset.k));
    p.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") p.querySelector("[data-close]").click(); });
    const pb = p.querySelector(".pb"), q = p.querySelector("[data-q]");
    const openUrl = (u, e) => (e.ctrlKey || e.metaKey || e.button === 1)
      ? this.send({ cmd: "new-tab", url: u, background: true }) : this.send({ cmd: "navigate", tab: this.active, url: u });
    const draw = async () => {
      const f = q.value.trim().toLowerCase();
      if (kind === "history") {
        let h = [];
        try { h = (await bq(`/history?q=${encodeURIComponent(f)}&limit=300`)).history; } catch (e) { pb.textContent = e.message; return; }
        let day = "";
        pb.innerHTML = h.map((x) => {
          const d = new Date(x.ts * 1000).toLocaleDateString();
          const hd = d !== day ? `<div class="hd" style="padding:8px 14px 2px;color:var(--fx-sub);font-size:11px">${(day = d)}</div>` : "";
          return `${hd}<div class="it" data-u="${esc(x.url)}"><div class="m"><div>${esc(x.title || x.url)}</div><div class="s">${esc(x.url)}</div></div>
            <span class="s">${new Date(x.ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></div>`;
        }).join("") || `<div style="padding:14px;color:var(--fx-sub)">No history.</div>`;
        pb.querySelectorAll("[data-u]").forEach((el) => el.addEventListener("click", (e) => openUrl(el.dataset.u, e)));
      } else if (kind === "bookmarks") {
        const items = this.bookmarks.items.filter((b) => !f || (b.title + " " + b.url).toLowerCase().includes(f));
        const folders = [...new Set(["toolbar", "menu", ...(this.bookmarks.folders || [])])];
        const label = (x) => x === "toolbar" ? "Bookmarks Toolbar" : x === "menu" ? "Other Bookmarks" : x;
        pb.innerHTML = folders.map((fo) => {
          const list = items.filter((b) => b.folder === fo);
          if (!list.length && f) return "";
          return `<div style="padding:8px 14px 2px;color:var(--fx-sub);font-size:11px;display:flex;align-items:center">📁 ${esc(label(fo))}
            ${fo !== "toolbar" && fo !== "menu" ? `<button class="fxb-ib fxb-ib-sm" data-delf="${esc(fo)}" title="Delete folder" style="margin-left:auto">🗑</button>` : ""}</div>`
            + (list.map((b) => `<div class="it" data-b="${esc(b.id)}"><div class="m"><div>${esc(b.title || b.url)}</div><div class="s">${esc(b.url)}</div></div>
              <button class="fxb-ib" data-edit="${esc(b.id)}" title="Edit">✎</button><button class="fxb-ib" data-del="${esc(b.id)}" title="Delete">🗑</button></div>`).join("")
              || `<div class="s" style="padding:2px 14px 6px;color:var(--fx-sub);font-size:12px">(empty)</div>`);
        }).join("");
        pb.querySelectorAll("[data-b]").forEach((el) => el.addEventListener("click", (e) => {
          if (e.target.closest("button")) return;
          openUrl(this.bookmarks.items.find((b) => b.id === el.dataset.b).url, e);
        }));
        pb.querySelectorAll("[data-edit]").forEach((b) => b.onclick = () => this.editBookmark(this.bookmarks.items.find((x) => x.id === b.dataset.edit)));
        pb.querySelectorAll("[data-del]").forEach((b) => b.onclick = async () => { await this.deleteBookmark(b.dataset.del); draw(); });
        pb.querySelectorAll("[data-delf]").forEach((b) => b.onclick = async () => {
          if (!(await uiConfirm(`Delete folder “${b.dataset.delf}”? Its bookmarks move to “Other Bookmarks”.`, { okText: "Delete", danger: true }))) return;
          try { await bq(`/folders/${encodeURIComponent(b.dataset.delf)}`, { method: "DELETE" }); } catch (e) { this.toast(esc(e.message)); }
          await this.loadBookmarks(); draw();
        });
      }
    };
    let t = null;
    q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(draw, 200); });
    p.querySelector("[data-clear]")?.addEventListener("click", async () => {
      if (!(await uiConfirm("Clear the complete browsing history?", { okText: "Clear", danger: true }))) return;
      await bq("/history", { method: "DELETE" }).catch(() => {}); draw();
    });
    p.querySelector("[data-folder]")?.addEventListener("click", async () => {
      const name = await uiPrompt("New bookmark folder", { placeholder: "Folder name" });
      if (!name) return;
      try { await bq("/folders", { method: "POST", body: { name } }); await this.loadBookmarks(); draw(); }
      catch (e) { this.toast(esc(e.message)); }
    });
    draw();
  }

  // ------------------------------------------------------------ settings

  async settingsDialog() {
    let d;
    try { d = await bq("/settings"); } catch (e) { this.toast(esc(e.message)); return; }
    this.settings = d.settings; this.engines = d.engines;
    const s = d.settings;
    const ov = document.createElement("div");
    ov.className = "fxb-overlay";
    ov.innerHTML = `<div class="fxb-dlg" style="min-width:420px">
      <div style="font-weight:600;font-size:14px;margin-bottom:12px">⚙ Browser settings</div>
      <div style="display:grid;grid-template-columns:150px 1fr;gap:10px;align-items:center">
        <label>Home page</label><input type="text" data-home value="${s.homepage === NEWTAB ? "" : esc(s.homepage)}" placeholder="empty = New Tab page">
        <label>Search engine</label><select data-search>${d.engines.map((e) => `<option value="${esc(e.id)}" ${e.id === s.search ? "selected" : ""}>${esc(e.name)}</option>`).join("")}</select>
        <label>Default network</label><select data-net>${this.networks.map((n) => `<option value="${esc(n.id)}" ${n.id === s.default_network ? "selected" : ""}>${esc(n.name)}</option>`).join("")}</select>
        <label>Startup</label><label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-restore ${s.restore ? "checked" : ""}> Open previous tabs</label>
        <label>Downloads</label><select data-dl ${isModuleOn("spaces") ? "" : `disabled title="Needs the module “Spaces”"`}>
          ${[["space", "In my space (folder Downloads)"], ["local", "On this computer"], ["ask", "Ask every time"]].map(([v, l]) =>
            `<option value="${v}" ${(isModuleOn("spaces") ? s.downloads || "space" : "local") === v ? "selected" : ""}>${l}</option>`).join("")}</select>
        <label style="align-self:start">Certificate exceptions</label><div data-excs style="display:flex;flex-direction:column;gap:4px;max-height:140px;overflow:auto">
          ${(s.cert_exceptions || []).length ? s.cert_exceptions.map((h) => `<div style="display:flex;gap:6px;align-items:center"><span style="flex:1;font-family:monospace">${esc(h)}</span><button class="btn" data-exdel="${esc(h)}" title="Remove">✕</button></div>`).join("")
            : `<span style="color:var(--fx-sub)">None – accepted on the certificate warning page of a site</span>`}</div>
      </div>
      <div style="color:var(--fx-sub);font-size:12px;margin-top:12px">Pages run in this browser; the RMM server only passes the connection through
        (directly or via an agent). Cookies and logins are stored in this browser (${this.isolated ? "separately per network" : "dashboard address"}).</div>
      <div class="row ui-modal-foot"><button class="btn" data-no>Cancel</button><button class="btn btn-primary" data-yes>Save</button></div></div>`;
    this.root.appendChild(ov);
    const close = () => ov.remove();
    ov.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") close(); });
    ov.querySelector("[data-no]").onclick = close;
    let excs = [...(s.cert_exceptions || [])];
    ov.querySelectorAll("[data-exdel]").forEach((b) => b.addEventListener("click", () => {
      excs = excs.filter((h) => h !== b.dataset.exdel); b.parentElement.remove();
    }));
    ov.querySelector("[data-yes]").onclick = async () => {
      try {
        const r = await bq("/settings", { method: "PUT", body: { homepage: ov.querySelector("[data-home]").value.trim() || NEWTAB,
          search: ov.querySelector("[data-search]").value, default_network: ov.querySelector("[data-net]").value,
          restore: ov.querySelector("[data-restore]").checked, cert_exceptions: excs,
          ...(isModuleOn("spaces") ? { downloads: ov.querySelector("[data-dl]").value } : {}) } });
        const excChanged = (s.cert_exceptions || []).join(",") !== (r.settings.cert_exceptions || []).join(",");
        this.settings = r.settings; close(); this.renderChrome();
        if (excChanged) this.restartBrowser();
      } catch (e) { this.toast(`⚠️ ${esc(e.message)}`); }
    };
  }


  async saveAsApp() {
    const t = this.tab;
    if (!t) return;
    const name = await uiPrompt("Save as web app", { value: t.title || hostOf(t.url),
      description: "The page gets its own entry in the start menu and opens in its own window." });
    if (!name) return;
    const { addWebApp } = await import("./webbrowser.js");
    addWebApp({ name, url: t.url, icon: "🌐" });
    this.toast(`⭐ “${esc(name)}” was added to the start menu`, 3500);
  }


  async clearCookies() {
    if (!(await uiConfirm("Clear cookies and site data?", { description: "You will be signed out of all websites in this browser (all open networks). Open tabs are reloaded.", okText: "Clear", danger: true }))) return;
    const nets = new Set();
    for (const [id, f] of this.frames) {
      if (nets.has(f.origin)) continue;
      nets.add(f.origin);
      this.frameCmd(id, { cmd: "clear-data" });
    }
    bq("/cookies", { method: "DELETE" }).catch(() => {});
    this.toast("🧹 Cookies and site data cleared" + (nets.size ? "" : " (open a page of a network to clear its data)"), 3500);
  }
}
