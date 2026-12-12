// relayexplorer.js
// ----------------
// Explorer for the relay in the dashboard.
//
// Register:
//   Clients      the clients shared via explorer relay (tenant -> location
//                -> folder -> client -> drives) - over the same WebDAV interface
//                as the network drive, signed in with the dashboard session
// plus the server-owned folders:
//   Spaces       own/team/public spaces and shares (module "spaces", per user)
//   Deployment   only with the right "Manage deployment server"; additionally reachable publicly by link
//                at /deployment/<file>, if shared
//                in the settings.
//
// The same folders also appear in WebDAV, FTP and SFTP - here it only runs
// over a lean REST API, so upload and download work in the
// dashboard without a network drive.
//
// The list itself is the shared file view (app/fileview.js): same buttons,
// shortcuts and context menu as the client explorer, spaces and source code.

import { api } from "/js/app/api.js";
import { esc } from "/js/app/utils.js";
import { createFileView } from "/js/app/fileview.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { t } from "/js/app/i18n.js";
import { getModuleApi } from "/js/app/modules.js";

// ---------------------------------------------------------------- WebDAV (Register "Clients")
const CLIENTS = "Clients";
const davUrl = (p, dir = false) => "/dav/" + p.split("/").filter(Boolean).map(encodeURIComponent).join("/") + (dir && p ? "/" : "");
async function dav(method, p, { dir = false, body, headers = {} } = {}) {
  const token = localStorage.getItem("rmm_token") || "";
  const res = await fetch(davUrl(p, dir), { method, body, headers: { Authorization: `Bearer ${token}`, ...headers } });
  if (!res.ok && res.status !== 207) {
    const msg = res.status === 403 ? "Not allowed here (read only?)" : res.status === 404 ? "Not found"
      : res.status === 503 ? "Relay not available" : `Error ${res.status}`;
    throw new Error(msg);
  }
  return res;
}
async function davList(p, hide = []) {
  const res = await dav("PROPFIND", p, { dir: true, headers: { Depth: "1" } });
  const xml = new DOMParser().parseFromString(await res.text(), "application/xml");
  const out = [];
  [...xml.getElementsByTagNameNS("DAV:", "response")].forEach((r, i) => {
    if (i === 0) return;                                        // the folder itself
    const get = (tag) => r.getElementsByTagNameNS("DAV:", tag)[0]?.textContent || "";
    const href = decodeURIComponent(get("href").replace(/\/$/, "").split("/").pop() || "");
    const name = get("displayname") || href;
    if (!p && hide.includes(name)) return;                      // server folders have their own tabs
    const mod = Date.parse(get("getlastmodified"));
    out.push({ name, is_dir: r.getElementsByTagNameNS("DAV:", "collection").length > 0,
               size: parseInt(get("getcontentlength") || "0", 10), mtime: Number.isFinite(mod) ? mod : 0 });
  });
  return out.sort((a, b) => (b.is_dir - a.is_dir) || a.name.localeCompare(b.name));
}

// Download with auth header (the API accepts no cookie).
async function authFetch(url) {
  const token = localStorage.getItem("rmm_token") || "";
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return res;
}

const joinRel = (dir, name) => (dir ? `${dir}/${name}` : name);

export function renderRelayExplorer(body, win) {
  let sections = [];
  let section = win?.props?.section || "Spaces";
  let publicOn = false;
  let view = null;

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%;min-height:0">
      <div style="display:flex;gap:8px;align-items:center;padding:6px 10px 0;border-bottom:1px solid var(--border);flex-wrap:wrap">
        <div id="rx-tabs" class="tab-bar"></div>
      </div>
      <div id="rx-view" style="flex:1;min-height:0;position:relative"></div>
    </div>`;
  const tabsEl = body.querySelector("#rx-tabs");
  const viewEl = body.querySelector("#rx-view");

  function drawTabs() {
    tabsEl.innerHTML = sections.map((s) => `
      <button class="tab-btn${s.name === section ? " active" : ""}" data-sec="${esc(s.name)}">
        ${s.name === CLIENTS ? "🔌" : s.name === "Spaces" ? "☁️" : s.name === "Websites" ? "🌍" : s.name === "Deployment" ? "🌐" : "📦"} ${esc(s.name)}
      </button>`).join("");
    tabsEl.querySelectorAll("[data-sec]").forEach((b) =>
      b.addEventListener("click", () => {
        if (b.dataset.sec === section) return;
        section = b.dataset.sec;
        drawTabs();
        view.setAdapter(adapterFor(section), "");
      }));
  }

  // Spaces/Websites: collection levels only hold spaces/websites - no upload
  // or delete there (create them with "＋ Teamspace" / in the app "Webserver").
  function level(sec, path) {
    const parts = path.split("/").filter(Boolean);
    if (sec === "Websites") return { collection: parts.length === 0, mkOk: parts.length > 0 };
    if (sec !== "Spaces") return { collection: false, mkOk: true };
    const groups = ["Teams", "Public", "Shared with me", "All spaces"];
    const collection = parts.length === 0 || (parts.length === 1 && groups.includes(parts[0]))
      || (parts[0] === "All spaces" && parts.length <= 2);
    return { collection, mkOk: !collection || ["Teams", "Public"].includes(path) };
  }

  function spaceTools(slot, path) {
    const sp = getModuleApi("spaces");
    const parts = path.split("/").filter(Boolean);
    const kind = parts[0] === "Teams" ? "team" : parts[0] === "Public" ? "public" : null;
    if (!sp || !kind || parts.length > 2 || !parts.length) return;
    const b = document.createElement("button");
    b.className = "btn";
    if (parts.length === 1) {
      b.textContent = kind === "team" ? "＋ Teamspace" : "＋ Public Space";
      b.addEventListener("click", () => sp.createSpace(kind, () => view.refresh()));
    } else {
      b.textContent = "👥 Members & settings";
      b.addEventListener("click", () => sp.openSpaceSettings(kind, parts[1], () => view.go(parts[0])));
    }
    slot.appendChild(b);
  }

  function adapterFor(sec) {
    const common = {
      rootLabel: sec,
      sep: "/",
      columns: ["size", "mtime"],
      onNavigate(p) { try { win.props.section = sec; win.props.path = p; } catch { /* never mind */ } },
    };
    if (sec === CLIENTS) {
      // Over the same WebDAV interface as the network drive. Tenant/location/
      // client levels are read only - writing from the drives on (the server checks).
      return {
        ...common,
        async list(p) {
          const raw = await davList(p, sections.map((x) => x.name));
          return {
            path: p,
            writable: p.split("/").filter(Boolean).length >= 2,
            entries: raw.map((e) => ({ name: e.name, path: joinRel(p, e.name), isDir: e.is_dir, size: e.size, mtime: e.mtime })),
          };
        },
        readBlob: async (e) => (await dav("GET", e.path)).blob(),
        writeText: (p, text) => dav("PUT", p, { body: new Blob([text]) }),
        mkdir: (p) => dav("MKCOL", p, { dir: true }),
        rename: (e, dst) => dav("MOVE", e.path, { dir: e.isDir, headers: { Destination: location.origin + davUrl(dst, e.isDir), Overwrite: "F" } }),
        remove: (e) => dav("DELETE", e.path, { dir: e.isDir }),
        async upload(dir, files) { for (const f of files) await dav("PUT", joinRel(dir, f.name), { body: f }); },
      };
    }
    return {
      ...common,
      async list(p) {
        const res = await api.storageList(sec, p);
        const lvl = level(sec, p);
        return {
          path: p,
          writable: !!res.writable,
          collection: lvl.collection,
          mkOk: lvl.mkOk,
          entries: (res.entries || []).map((e) => ({
            name: e.name, path: joinRel(p, e.name), isDir: !!e.is_dir, size: e.size || 0, mtime: e.mtime || 0,
            // spaces/websites in a collection level are managed elsewhere
            virtual: lvl.collection && !["Teams", "Public"].includes(p),
          })),
        };
      },
      canWrite: (listing, entry) => {
        if (!listing?.writable) return false;
        if (entry) return !entry.virtual;
        return !listing.collection || listing.mkOk;
      },
      readBlob: async (e) => (await authFetch(api.storageDownloadUrl(sec, e.path))).blob(),
      writeText: (p, text) => {
        const name = p.split("/").pop();
        const dir = p.split("/").slice(0, -1).join("/");
        return api.storageUpload(sec, dir, new File([text], name, { type: "text/plain" }));
      },
      mkdir: (p) => api.storageMkdir(sec, p),
      rename: (e, dst) => api.storageMove(sec, e.path, dst),
      remove: (e) => api.storageDelete(sec, e.path),
      async upload(dir, files) {
        const lst = view?.listing();
        if (lst?.collection) throw new Error("Open a space/folder first - files cannot be stored on this level");
        for (const f of files) await api.storageUpload(sec, dir, f);
      },
      entryMenu(e) {
        // Deployment: public link for files (if sharing is on).
        if (sec !== "Deployment" || !publicOn || e.isDir) return [];
        const url = `/web/deploy/${e.path.split("/").map(encodeURIComponent).join("/")}`;
        return [{ icon: "🔗", label: t("rx_public_link"), fn: () => window.open(url, "_blank", "noopener") }];
      },
      toolbar(slot, c) { if (sec === "Spaces") spaceTools(slot, c.path); },
      footer() {
        if (sec !== "Deployment") return "";
        return publicOn ? t("rx_public_on") : t("rx_public_off");
      },
    };
  }

  (async () => {
    try {
      const meta = await api.storageSections();
      sections = [...(meta.sections || []), { name: CLIENTS }];
      publicOn = !!meta.deployment_public;
    } catch (e) {
      sections = [{ name: CLIENTS }];
      window.notify?.(e.message, "error", 8000);
    }
    if (!sections.some((s) => s.name === section)) section = sections[0]?.name || CLIENTS;
    drawTabs();
    view = createFileView(viewEl, adapterFor(section), { path: win?.props?.path || "" });
    if (win?.key) registerCleanup(win.key, () => { try { view.destroy(); } catch { /* never mind */ } });
  })();
}
