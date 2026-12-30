// apps/explorer.js
// ----------------
// Full file explorer. Runs against a remote client (props.clientId)
// or against the backend server itself (no clientId).
//
// Functions:
//   - navigate (double-click/breadcrumb/back/refresh)
//   - columns: name · size · modified · permissions (ls -al) · owner:group
//   - download, upload (selection + drag & drop)
//   - create folder, rename, delete
//   - edit text files, view images
//   - "Relay" tab: instructions + ready URL for connecting a network drive

import { api } from "../app/api.js";
import { esc, uiConfirm, uiChoice } from "../app/utils.js";
import { BACKEND_URL, publicBaseNow, loadPublicBase } from "../app/config.js";
import { isAdmin as userIsAdmin, state, hasGlobalPerm, hasClientPerm } from "../app/state.js";
import { scheduleSave } from "../app/persist.js";
import { t } from "../app/i18n.js";
import { getModuleApi } from "../app/modules.js";
import { registerCleanup } from "../app/windowmanager.js";
import { createFileView, b64ToBytes, blobToB64, textToB64 } from "../app/fileview.js";

// Options for closing a relay automatically.
const RELAY_AUTOCLOSE_BASE = [
  { label: "After 10 minutes", value: 10 },
  { label: "After 30 minutes", value: 30 },
  { label: "After 1 hour", value: 60 },
  { label: "After 2 hours", value: 120 },
];
const RELAY_UNLIMITED_OPTION = { label: "Never (permanently open)", value: 0 };

// Copy with fallback: navigator.clipboard only exists in secure
// contexts (HTTPS/localhost) - over plain HTTP the textarea fallback applies.
function copyToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    try { document.execCommand("copy") ? resolve() : reject(new Error(t("exp_copy_fail"))); }
    catch (err) { reject(err); } finally { ta.remove(); }
  });
}

function sep(path) { return path.includes("\\") ? "\\" : "/"; }
function joinPath(dir, name) {
  if (!dir) return name;
  const s = sep(dir);
  return dir.endsWith(s) ? dir + name : dir + s + name;
}
export function renderExplorer(body, win) {
  const { clientId, clientName } = win.props;
  const spacesApi = getModuleApi("spaces");      // null if the module is off
  const where = clientId ? clientName : "Server";
  let currentPath = "";
  // Copy URL (title bar) -> explorer of this device at the current path.
  win.getLink = () => `bytera://agent/${encodeURIComponent(clientId)}/explorer`
    + (currentPath ? "/path=" + encodeURIComponent(currentPath) : "");
  let mode = "files";

  // Favourite working folder of this client (from the loaded client object).
  function currentClient() {
    try { return (state.clients || []).find((c) => c.id === clientId) || null; }
    catch { return null; }
  }
  let favDir = (currentClient()?.fav_dir) || "";

  // Last open folder (for "restore open apps/folders"). Written into the
  // window props in load() and used when restoring.
  const startPath = (win.props && typeof win.props.path === "string") ? win.props.path : "";

  const fs = clientId ? {
    list: (p) => api.listClientFs(clientId, p),
    read: (p) => api.readClientFile(clientId, p),
    write: (p, d) => api.writeClientFile(clientId, p, d),
    mkdir: (p) => api.mkdirClient(clientId, p),
    del: (p) => api.deleteClientPath(clientId, p),
    rename: (s, d) => api.renameClientPath(clientId, s, d),
  } : {
    list: (p) => api.listServerFs(p),
    read: (p) => api.readServerFile(p),
    write: (p, d) => api.writeServerFile(p, d),
    mkdir: (p) => api.mkdirServer(p),
    del: (p) => api.deleteServerPath(p),
    rename: (s, d) => api.renameServerPath(s, d),
  };

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="explorer-toolbar tab-bar" style="gap:4px;flex-wrap:wrap">
        <button id="exp-tab-files-${win.key}" class="tab-btn active">${t("exp_files")}</button>
        ${clientId ? `<button id="exp-tab-relay-${win.key}" class="tab-btn">${t("exp_relay")}</button>` : ""}
        ${spacesApi ? `<button id="exp-tab-spaces-${win.key}" class="tab-btn">☁️ Spaces</button>` : ""}
      </div>

      <div id="exp-files-${win.key}" style="display:flex;flex-direction:column;flex:1;min-height:0;position:relative"></div>

      ${clientId ? `<div id="exp-relay-${win.key}" style="display:none;padding:16px;overflow:auto"></div>` : ""}
      ${spacesApi ? `<div id="exp-spaces-${win.key}" style="display:none;flex:1;min-height:0"></div>` : ""}
    </div>
  `;

  const filesPane = body.querySelector(`#exp-files-${win.key}`);
  const relayPane = body.querySelector(`#exp-relay-${win.key}`);
  const spacesPane = body.querySelector(`#exp-spaces-${win.key}`);
  let spacesLoaded = false;
  let spacesView = null;     // file view of the spaces tab (cleaned up on close)

  // ---------------- files: the shared file view (app/fileview.js) ----------------
  // Same look and keys as the relay explorer, spaces and settings -> source.
  const adapter = {
    rootLabel: `${where} : Drives`,
    sep: (p) => (p.includes("\\") || /^[A-Za-z]:/.test(p) ? "\\" : "/"),
    columns: ["size", "mtime", "perms", "owner"],
    async list(p) {
      const res = await fs.list(p);
      let entries = (res.entries || []).map((e) => ({ ...e, isDir: !!e.isDir }));
      // Root/drive view: the favourite working folder as first "drive".
      if (!p && clientId && favDir) {
        entries = [{ name: favDir, path: favDir, isDir: true,
                     size: 0, mtime: 0, virtual: true, icon: "⭐" }, ...entries];
      }
      // Drives in the root view cannot be renamed/deleted.
      if (!p) entries = entries.map((e) => ({ ...e, virtual: true, icon: e.icon || "💽" }));
      return { path: res.path ?? p, parent: res.parent, entries, writable: !!(res.path ?? p) };
    },
    async readBlob(e) {
      const res = await fs.read(e.path);
      return new Blob([b64ToBytes(res.data)]);
    },
    writeText: (p, text) => fs.write(p, textToB64(text)),
    newFile: (p) => fs.write(p, ""),
    mkdir: (p) => fs.mkdir(p),
    rename: (e, dst) => fs.rename(e.path, dst),
    remove: (e) => fs.del(e.path),
    async upload(dir, files) {
      for (const f of files) {
        await fs.write(joinPath(dir, f.name), await blobToB64(f));
      }
    },
    toolbar(slot, c) {
      if (!clientId) return;
      const b = document.createElement("button");
      b.className = "btn";
      const isFav = c.path && favDir === c.path;
      b.textContent = isFav ? "★" : "⭐";
      b.title = t("exp_fav");
      b.addEventListener("click", () => toggleFav(c.path));
      slot.appendChild(b);
    },
    onNavigate(p) {
      currentPath = p;
      // Remember the open folder in the window props (restore on login).
      try { win.props.path = p; scheduleSave(state); } catch {}
    },
  };

  async function toggleFav(p) {
    if (!p && !favDir) { window.notify?.(t("exp_fav_first"), "warn"); return; }
    const isCurrentFav = p && favDir === p;
    let newFav;
    if (isCurrentFav || !p) {
      if (!(await uiConfirm("Remove working folder?", { description: favDir, okText: "Remove", danger: true }))) return;
      newFav = "";
    } else {
      if (!(await uiConfirm("Remember as working folder?", {
        description: t("exp_fav_desc", { path: p }), okText: "Remember" }))) return;
      newFav = p;
    }
    try {
      const updated = await api.updateClient(clientId, { fav_dir: newFav });
      favDir = (updated && typeof updated.fav_dir === "string") ? updated.fav_dir : newFav;
      try { const c = currentClient(); if (c) c.fav_dir = favDir; } catch {}
      window.notify?.(newFav ? "Working folder saved" : "Working folder removed", "success");
      view.refresh();
    } catch (e) {
      window.notify?.(t("exp_error", { err: e.message }), "error");
    }
  }

  const view = createFileView(filesPane, adapter, { path: startPath });

  async function renderRelay() {
    if (!relayPane) return;
    relayPane.innerHTML = `<div style="color:var(--subtext);padding:20px">${t("loading")}</div>`;

    // --- determine the address: ALWAYS the canonical address of the installation ---
    // Previously it only asked for "localhost" and otherwise took the address from
    // the browser. That went wrong on every access via the internal IP:
    // a WebDAV address was shown that nobody can reach from the outside,
    // although the right one was under "Full URL".
    // publicBaseNow() returns exactly the value the installation
    // scripts use too - one single source for all addresses.
    const _pb = await loadPublicBase().catch(() => publicBaseNow());
    const scheme = _pb.scheme || "http";
    const host = _pb.host || window.location.hostname;
    const port = String(_pb.port || (scheme === "https" ? "443" : "80"));
    const base = `${scheme}://${_pb.netloc || host}`;
    // With an explicit port: Windows "Map network drive" needs it
    // even if it is the default port.
    const baseWithPort = `${scheme}://${host}:${port}`;

    // Root mount: ONE network drive, inside one folder per client.
    // Windows "Map network drive"/"Add a network location" accepts the
    // http://ip:port/dav form (with :port) directly - that is the reliable variant.
    const httpRoot = `${baseWithPort}/dav`;

    // --- status (per client) + users ---
    let enabled = false, isAdmin = false, username = "";
    try { enabled = (await api.getRelayStatus(clientId)).enabled; } catch {}
    try { isAdmin = userIsAdmin(); } catch {}
    try { username = state.user?.username || ""; } catch {}

    const card = (inner, accent) =>
      `<div class="panel" style="padding:16px;margin-bottom:14px${accent ? `;border-color:${accent}` : ""}">${inner}</div>`;

    const badge = enabled
      ? `<span style="background:var(--online,#3ecf8e);color:#052e1c;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600">● Shared</span>`
      : `<span style="background:var(--danger,#ff4d6d);color:#3a0510;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600">● Locked</span>`;

    const toggleBtn = `<button id="relay-toggle" class="${enabled ? "btn" : "btn-primary"}">
        ${enabled ? "Revoke sharing" : "Share this client"}</button>`;

    const header = card(`
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <div style="font-size:16px;font-weight:700;margin-bottom:4px">${t("exp_relay_title", { badge })}</div>
          <div style="color:var(--subtext);font-size:13px">
            ${t("exp_relay_shares").replace("%s", "<b>" + esc(clientName || clientId) + "</b>")}
          </div>
        </div>
        ${toggleBtn}
      </div>`, enabled ? "var(--online,#3ecf8e)" : "var(--danger,#ff4d6d)");

    const copyField = (label, value) => `
      <div style="color:var(--subtext);font-size:13px">${label}</div>
      <div style="display:flex;gap:6px">
        <input type="text" readonly value="${esc(value)}" onclick="this.select()" style="flex:1;font-family:monospace" />
        <button class="btn" data-copy="${esc(value)}">${t("copy")}</button>
      </div>`;

    const address = card(`
      <div style="font-weight:700;margin-bottom:6px">${t("exp_relay_one")}</div>
      <div style="color:var(--subtext);font-size:13px;margin-bottom:10px">
        ${t("exp_relay_one_desc")}
      </div>
      <div style="display:grid;grid-template-columns:auto 1fr;gap:8px 12px;align-items:center">
        ${copyField("Windows / macOS / Linux", httpRoot)}
      </div>
      <div style="color:var(--subtext);font-size:12px;margin-top:8px">
        ${t("exp_relay_one_hint")} ${t("exp_relay_dav_addr")}
      </div>`);

    const login = card(`
      <div style="font-weight:700;margin-bottom:6px">${t("exp_relay_login")}</div>
      <div style="color:var(--subtext);font-size:13px;line-height:1.7">
        ${t("exp_relay_login_desc")}
        <ul style="margin:6px 0 0;padding-left:18px">
          <li>${t("username")}: <b>${esc(username || t("exp_relay_your_user"))}</b></li>
          <li>${t("Password: your own <b>network drive password</b> (Profile → Network drive password) – not your account password")}</li>
        </ul>
        <div style="font-size:12px;margin-top:8px">
          ${t("No network drive password yet? Set or generate one under Profile → Network drive password.")}
        </div>
      </div>`);

    // Network drive WITH a drive letter (Z:). IMPORTANT: for net use use the
    // WebDAV UNC form \\\\host@port\\dav! The http://… form often fails in
    // cmd with a non-standard port with "System error 67" - the graphical
    // dialog ("Add a network location") on the other hand takes the http form.
    // With https the form is \\\\host@SSL@port\\dav.
    const uncRoot = `\\\\${host}@${scheme === "https" ? "SSL@" : ""}${port}\\dav`;
    const netUse = username ? card(`
      <div style="font-weight:700;margin-bottom:6px">${t("exp_relay_drive")}</div>
      <div style="color:var(--subtext);font-size:13px;margin-bottom:8px">
        ${t("exp_relay_drive_hint")} ${t("exp_relay_cmd_hint")}
      </div>
      ${copyField(t("exp_relay_cmd"), `net use Z: ${uncRoot} /persistent:yes /user:${username} `)}
      <div style="color:var(--subtext);font-size:12px;margin-top:8px">
        ${t("exp_relay_letter_hint")}
        <code>\\\\${esc(host)}@${esc(port)}\\dav</code> ${t("exp_relay_unc_hint")}
        <b>${t("not_upper")}</b> <code>:${esc(port)}</code> ${t("exp_relay_colon_warn")}
      </div>
      <div style="color:var(--subtext);font-size:12px;margin-top:6px">
        ${t("exp_relay_disconnect")}
      </div>`) : "";

    const guide = card(`
      <div style="font-weight:700;margin-bottom:6px">${t("exp_relay_gui")}</div>
      <ol style="margin:0;padding-left:18px;color:var(--subtext);font-size:13px;line-height:1.8">
        <li>${t("exp_relay_step1")}</li>
        <li>${t("exp_relay_step2")}</li>
        <li>${t("exp_relay_step3")}</li>
        <li>${t("exp_relay_step4")}</li>
      </ol>
      <div style="color:var(--subtext);font-size:12px;margin-top:8px">
        ${t("exp_relay_warn_colon")}
      </div>
      <div style="color:var(--subtext);font-size:12px;margin-top:6px">
        ${t("exp_relay_online_note")}
      </div>`);

    if (!enabled) {
      relayPane.innerHTML = header + card(`
        <div style="color:var(--subtext);font-size:13px;line-height:1.7">
          ${t("exp_relay_notshared")}
          ${isAdmin ? t("exp_relay_share_above") : t("exp_relay_admin_must")}
        </div>`) + address;
      wire();
      return;
    }

    relayPane.innerHTML = header + address + netUse + login + guide;
    wire();

    function wire() {
      const btn = relayPane.querySelector("#relay-toggle");
      if (btn) {
        if (!isAdmin) { btn.disabled = true; btn.title = "Administrators only"; }
        else btn.addEventListener("click", async () => {
          // When SWITCHING ON ask for the automatic closing time.
          let autoCloseMin = 0;
          if (!enabled) {
            const mayUnlimited = hasGlobalPerm("relay_unlimited") || hasClientPerm(clientId, "c_relay_unlimited");
            const opts = mayUnlimited ? [...RELAY_AUTOCLOSE_BASE, RELAY_UNLIMITED_OPTION] : [...RELAY_AUTOCLOSE_BASE];
            const choice = await uiChoice(
              t("exp_relay_close_q"),
              opts,
              { description: t("exp_relay_close_desc") });
            if (choice === null) return;   // cancelled
            autoCloseMin = choice;
          }
          btn.disabled = true;
          try {
            await api.toggleRelay(clientId, autoCloseMin);
            window.notify?.("Saved", "success");
            window.dispatchEvent(new CustomEvent("relay-changed", { detail: { clientId } }));
            renderRelay();
          }
          catch (e) { window.notify?.(t("exp_error", { err: e.message }), "error"); btn.disabled = false; }
        });
      }
      relayPane.querySelectorAll("[data-copy]").forEach((b) =>
        b.addEventListener("click", () =>
          copyToClipboard(b.dataset.copy).then(
            () => window.notify?.("Copied", "success"),
            () => {
              // Last resort: select the field so that Ctrl+C is enough.
              const input = b.parentElement?.querySelector("input");
              if (input) { input.focus(); input.select(); }
              window.notify?.(t("exp_copy_manual2"), "warning");
            })));
    }
  }

  const tabFiles = body.querySelector(`#exp-tab-files-${win.key}`);
  const tabRelay = body.querySelector(`#exp-tab-relay-${win.key}`);
  const tabSpaces = body.querySelector(`#exp-tab-spaces-${win.key}`);
  function setMode(m) {
    mode = m;
    filesPane.style.display = m === "files" ? "flex" : "none";
    if (relayPane) relayPane.style.display = m === "relay" ? "block" : "none";
    if (spacesPane) spacesPane.style.display = m === "spaces" ? "flex" : "none";
    tabFiles.classList.toggle("active", m === "files");
    if (tabRelay) tabRelay.classList.toggle("active", m === "relay");
    if (tabSpaces) tabSpaces.classList.toggle("active", m === "spaces");
    if (m === "relay") renderRelay();
    // Spaces (module "spaces"): own space, teams, public, shares
    if (m === "spaces" && !spacesLoaded) {
      spacesLoaded = true;
      Promise.resolve(spacesApi.renderSpacesBrowser(spacesPane, {})).then((v) => { spacesView = v; }).catch((e) => {
        spacesPane.innerHTML = `<div style="padding:16px;color:var(--danger)">${esc(e.message)}</div>`;
      });
    }
  }
  tabFiles.addEventListener("click", () => setMode("files"));
  if (tabRelay) tabRelay.addEventListener("click", () => setMode("relay"));
  if (tabSpaces) tabSpaces.addEventListener("click", () => setMode("spaces"));

  // If the relay is switched elsewhere (e.g. in the "Explorer relay" app),
  // update the relay tab here. The listener cleans itself up
  // as soon as the window is closed.
  function onRelayChanged() {
    if (!document.body.contains(body)) {
      window.removeEventListener("relay-changed", onRelayChanged);
      return;
    }
    if (mode === "relay") renderRelay();
  }
  window.addEventListener("relay-changed", onRelayChanged);


  // Clean up on close: remove the listeners registered on the document/window
  // again and close open elements. Without that, listeners pile up with
  // every opened explorer window (document click/keys,
  // relay-changed) that never disappear.
  registerCleanup(win.key, () => {
    window.removeEventListener("relay-changed", onRelayChanged);
    view.destroy();
    try { spacesView?.destroy?.(); } catch { /* never mind */ }
  });
}
