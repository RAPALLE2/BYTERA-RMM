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
import { formatBytes, esc, uiConfirm, uiPrompt, uiChoice, downloadBlob } from "../app/utils.js";
import { BACKEND_URL, publicBaseNow, loadPublicBase } from "../app/config.js";
import { isAdmin as userIsAdmin, state, hasGlobalPerm, hasClientPerm } from "../app/state.js";
import { scheduleSave } from "../app/persist.js";
import { t } from "../app/i18n.js";
import { getModuleApi } from "../app/modules.js";
import { registerCleanup } from "../app/windowmanager.js";
import { attachAutosave } from "../app/autosave.js";

// Options for closing a relay automatically.
const RELAY_AUTOCLOSE_BASE = [
  { label: "After 10 minutes", value: 10 },
  { label: "After 30 minutes", value: 30 },
  { label: "After 1 hour", value: 60 },
  { label: "After 2 hours", value: 120 },
];
const RELAY_UNLIMITED_OPTION = { label: "Never (permanently open)", value: 0 };

const TEXT_EXT = new Set(["txt","log","md","json","xml","yml","yaml","ini","conf","cfg",
  "csv","js","ts","py","sh","bat","ps1","html","css","c","cpp","h","java","go","rs","sql","env"]);
const IMAGE_EXT = new Set(["png","jpg","jpeg","gif","webp","bmp","svg","ico"]);

function extOf(name) {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}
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
function parentOf(path) {
  const s = sep(path);
  const trimmed = path.replace(new RegExp(`\\${s}+$`), "");
  const idx = trimmed.lastIndexOf(s);
  return idx <= 0 ? "" : trimmed.slice(0, idx);
}

export function renderExplorer(body, win) {
  const { clientId, clientName } = win.props;
  const spacesApi = getModuleApi("spaces");      // null if the module is off
  const where = clientId ? clientName : "Server";
  const history = [""];
  let currentPath = "";
  // Copy URL (title bar) -> explorer of this device at the current path.
  win.getLink = () => `bytera://agent/${encodeURIComponent(clientId)}/explorer`
    + (currentPath ? "/path=" + encodeURIComponent(currentPath) : "");
  let currentEntries = [];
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

      <div id="exp-files-${win.key}" style="display:flex;flex-direction:column;flex:1;min-height:0">
        <div class="explorer-toolbar" style="flex-wrap:wrap;gap:6px">
          <button class="btn" id="exp-back-${win.key}" title="${t("exp_back")}">←</button>
          <button class="btn" id="exp-refresh-${win.key}" title="${t("exp_refresh")}">🔄</button>
          <button class="btn" id="exp-up-${win.key}" title="${t("exp_up")}">⬆️</button>
          <div id="exp-crumbs-${win.key}" title="${t("exp_crumbs")}" style="flex:1;color:var(--subtext);overflow-x:auto;white-space:nowrap;cursor:text"></div>
          <input id="exp-path-${win.key}" class="hidden" spellcheck="false" style="flex:1;font-family:monospace" />
          <button class="btn" id="exp-copy-${win.key}" title="${t("exp_copypath")}">📋</button>
          ${clientId ? `<button class="btn" id="exp-fav-${win.key}" title="${t("exp_fav")}">⭐</button>` : ""}
          <button class="btn" id="exp-mkdir-${win.key}" title="${t("exp_mkdir")}">➕📁</button>
          <button class="btn" id="exp-upload-${win.key}" title="${t("exp_upload")}">⬆️ Upload</button>
          <input type="file" id="exp-file-${win.key}" multiple style="display:none" />
        </div>
        <div id="exp-drop-${win.key}" style="flex:1;overflow:auto;position:relative">
          <table class="explorer-table">
            <thead>
              <tr>
                <th>${t("exp_col_name")}</th>
                <th style="width:90px">${t("exp_col_size")}</th>
                <th style="width:150px">${t("exp_col_modified")}</th>
                <th style="width:110px">${t("exp_col_perms")}</th>
                <th style="width:130px">${t("exp_col_owner")}</th>
                <th style="width:150px">${t("actions_col")}</th>
              </tr>
            </thead>
            <tbody id="exp-tbody-${win.key}"></tbody>
          </table>
        </div>
      </div>

      ${clientId ? `<div id="exp-relay-${win.key}" style="display:none;padding:16px;overflow:auto"></div>` : ""}
      ${spacesApi ? `<div id="exp-spaces-${win.key}" style="display:none;flex:1;min-height:0"></div>` : ""}
    </div>
  `;

  const tbody = body.querySelector(`#exp-tbody-${win.key}`);
  const crumbs = body.querySelector(`#exp-crumbs-${win.key}`);
  const dropZone = body.querySelector(`#exp-drop-${win.key}`);
  const fileInput = body.querySelector(`#exp-file-${win.key}`);
  const filesPane = body.querySelector(`#exp-files-${win.key}`);
  const relayPane = body.querySelector(`#exp-relay-${win.key}`);
  const spacesPane = body.querySelector(`#exp-spaces-${win.key}`);
  let spacesLoaded = false;

  function renderCrumbs(path) {
    if (!path) { crumbs.innerHTML = `<b>${esc(where)}</b> : Drives`; return; }
    const parts = path.split(sep(path)).filter(Boolean);
    crumbs.innerHTML = `<b>${esc(where)}</b> : ` + parts.map((p) => esc(p)).join(" › ");
  }

  // --- edit/paste the path directly + copy ---
  const pathInput = body.querySelector(`#exp-path-${win.key}`);
  function openPathEdit() {
    pathInput.value = currentPath || "";
    crumbs.classList.add("hidden");
    pathInput.classList.remove("hidden");
    pathInput.focus(); pathInput.select();
  }
  function closePathEdit() {
    pathInput.classList.add("hidden");
    crumbs.classList.remove("hidden");
  }
  crumbs.addEventListener("click", openPathEdit);
  pathInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") { closePathEdit(); return; }
    if (e.key === "Enter") {
      const p = pathInput.value.trim();
      closePathEdit();
      load(p);   // empty = drive list
    }
  });
  pathInput.addEventListener("blur", closePathEdit);
  body.querySelector(`#exp-copy-${win.key}`).addEventListener("click", () => {
    if (!currentPath) { window.notify?.(t("exp_no_path"), "warning"); return; }
    copyToClipboard(currentPath).then(
      () => window.notify?.("Path copied", "success"),
      () => { openPathEdit(); window.notify?.(t("exp_copy_manual"), "warning"); });
  });

  async function downloadFile(entry) {
    try {
      const res = await fs.read(entry.path);
      const bytes = Uint8Array.from(atob(res.data), (c) => c.charCodeAt(0));
      downloadBlob(res.name || entry.name, bytes);   // phone-friendly (iOS: new tab)
    } catch (e) { window.notify?.("Download failed: " + e.message, "error"); }
  }

  async function viewImage(entry) {
    try {
      const res = await fs.read(entry.path);
      const ext = extOf(entry.name);
      const mime = ext === "svg" ? "image/svg+xml" : `image/${ext === "jpg" ? "jpeg" : ext}`;
      openOverlay(`
        <div style="text-align:center">
          <div style="margin-bottom:8px;color:var(--subtext)">${esc(entry.name)}</div>
          <img src="data:${mime};base64,${res.data}" style="max-width:100%;max-height:70vh;border-radius:8px" />
        </div>`);
    } catch (e) { window.notify?.(t("exp_img_fail", { err: e.message }), "error"); }
  }

  async function editFile(entry) {
    try {
      const res = await fs.read(entry.path);
      // Decode bytes; if many non-printable characters -> probably a binary file.
      let raw = "";
      try { raw = atob(res.data); } catch { raw = ""; }
      let text;
      try { text = decodeURIComponent(escape(raw)); } catch { text = raw; }
      const sample = raw.slice(0, 4000);
      let ctrl = 0;
      for (let i = 0; i < sample.length; i++) {
        const c = sample.charCodeAt(i);
        if (c === 0 || (c < 9) || (c > 13 && c < 32)) ctrl++;
      }
      if (sample.length && ctrl / sample.length > 0.15) {
        if (!(await uiConfirm(t("exp_binary_warn") || "This file does not look like text. Open it in the editor anyway? Saving can damage it."))) return;
      }
      const overlay = openOverlay(`
        <div style="display:flex;flex-direction:column;height:70vh">
          <div style="margin-bottom:8px;color:var(--subtext)">✏️ ${esc(entry.name)}</div>
          <textarea id="exp-editor" spellcheck="false" style="flex:1;width:100%;font-family:monospace;resize:none"></textarea>
          <div id="exp-edit-foot" style="margin-top:10px;display:flex;gap:8px;justify-content:flex-end;align-items:center">
            <button class="btn" id="exp-edit-cancel" style="margin-left:auto">${t("close")}</button>
            <button class="btn-primary" id="exp-edit-save">${t("save")}</button>
          </div>
        </div>`);
      const ta = overlay.querySelector("#exp-editor");
      ta.value = text;
      const writeFile = async (txt) => {
        const b64 = btoa(unescape(encodeURIComponent(txt)));
        await fs.write(entry.path, b64);
      };
      // Autosave (switch + status in the footer, Ctrl+S saves immediately).
      const autosave = attachAutosave(ta, { save: writeFile, mount: overlay.querySelector("#exp-edit-foot") });
      let edited = false;
      ta.addEventListener("input", () => { edited = true; }, { once: true });
      // Closing via ✕ / backdrop / Close: with autosave on, pending changes are
      // written first; with autosave off, unsaved changes are discarded only
      // after confirmation (Close button).
      overlayBeforeClose = () => {
        if (autosave.isDirty() && autosave.enabled()) {
          autosave.flush().then((ok) => { if (!ok) window.notify?.(t("exp_save_fail", { err: "autosave" }), "error"); else load(currentPath); });
        } else if (edited) { load(currentPath); }
        autosave.destroy();
      };
      overlay.querySelector("#exp-edit-cancel").addEventListener("click", async () => {
        if (autosave.isDirty() && !autosave.enabled()
            && !(await uiConfirm("Discard unsaved changes?", { okText: "Discard", danger: true }))) return;
        if (autosave.isDirty() && !autosave.enabled()) autosave.setBaseline(ta.value);
        closeOverlay();
      });
      overlay.querySelector("#exp-edit-save").addEventListener("click", async () => {
        try {
          await writeFile(ta.value);
          autosave.setBaseline(ta.value);
          edited = false;              // load() below refreshes the list once
          window.notify?.("Saved", "success");
          closeOverlay();
          load(currentPath);
        } catch (e) { window.notify?.(t("exp_save_fail", { err: e.message }), "error"); }
      });
    } catch (e) { window.notify?.(t("exp_open_fail", { err: e.message }), "error"); }
  }

  async function uploadFiles(fileList) {
    if (!currentPath) {
      window.notify?.(t("exp_pick_drive"), "warn");
      return;
    }
    for (const file of fileList) {
      try {
        const buf = await file.arrayBuffer();
        let bin = ""; const bytes = new Uint8Array(buf);
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        const b64 = btoa(bin);
        await fs.write(joinPath(currentPath, file.name), b64);
        window.notify?.(`Uploaded: ${file.name}`, "success");
      } catch (e) { window.notify?.(`Upload failed (${file.name}): ${e.message}`, "error"); }
    }
    load(currentPath);
  }

  async function doMkdir() {
    if (!currentPath) { window.notify?.(t("exp_pick_folder"), "warn"); return; }
    const name = await uiPrompt(t("exp_mkdir_title"), { description: t("exp_mkdir_desc") });
    if (!name) return;
    try { await fs.mkdir(joinPath(currentPath, name)); load(currentPath); }
    catch (e) { window.notify?.("Creating failed: " + e.message, "error"); }
  }

  async function doRename(entry) {
    const name = await uiPrompt(t("exp_rename"), { description: t("exp_rename_desc"), value: entry.name });
    if (!name || name === entry.name) return;
    try { await fs.rename(entry.path, joinPath(parentOf(entry.path), name)); load(currentPath); }
    catch (e) { window.notify?.("Renaming failed: " + e.message, "error"); }
  }

  async function doDelete(entry) {
    if (!(await uiConfirm(t("exp_delete_q", { name: entry.name }), { okText: t("delete"), danger: true }))) return;
    try { await fs.del(entry.path); load(currentPath); }
    catch (e) { window.notify?.(t("exp_delete_fail", { err: e.message }), "error"); }
  }

  // ---------------- right-click context menu ----------------
  // Like in Windows Explorer: right-click on an entry shows open/
  // edit/rename/delete/download/copy path/properties;
  // right-click on the free area shows new folder/upload/refresh.
  let ctxMenuEl = null;
  function closeCtxMenu() { if (ctxMenuEl) { ctxMenuEl.remove(); ctxMenuEl = null; } }
  // Named handlers so the cleanup block below can remove them. These are
  // document-level listeners: without removal, every opened explorer window
  // would leave a pair behind for the life of the page.
  function onDocKeydownEsc(e) { if (e.key === "Escape") closeCtxMenu(); }
  document.addEventListener("click", closeCtxMenu);
  document.addEventListener("keydown", onDocKeydownEsc);

  function showCtxMenu(x, y, items) {
    closeCtxMenu();
    ctxMenuEl = document.createElement("div");
    ctxMenuEl.style.cssText =
      "position:fixed;z-index:9999;background:var(--panel);border:1px solid var(--border);" +
      "border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.5);padding:4px;min-width:200px;font-size:13px";
    for (const it of items) {
      if (it === "-") {
        const hr = document.createElement("div");
        hr.style.cssText = "height:1px;background:var(--border);margin:4px 6px";
        ctxMenuEl.appendChild(hr);
        continue;
      }
      const row = document.createElement("div");
      row.textContent = `${it.icon}  ${it.label}`;
      row.style.cssText = "padding:6px 12px;border-radius:6px;cursor:pointer;white-space:nowrap" +
        (it.danger ? ";color:var(--danger)" : "");
      row.addEventListener("mouseenter", () => { row.style.background = "var(--panel-2)"; });
      row.addEventListener("mouseleave", () => { row.style.background = "transparent"; });
      row.addEventListener("click", (e) => { e.stopPropagation(); closeCtxMenu(); it.fn(); });
      ctxMenuEl.appendChild(row);
    }
    document.body.appendChild(ctxMenuEl);
    // Do not let it run out of the window
    const r = ctxMenuEl.getBoundingClientRect();
    ctxMenuEl.style.left = Math.min(x, window.innerWidth - r.width - 8) + "px";
    ctxMenuEl.style.top = Math.min(y, window.innerHeight - r.height - 8) + "px";
  }

  function showProperties(entry) {
    const rows = [
      [t("exp_col_name"), entry.name],
      ["Path", entry.path],
      [t("exp_type"), entry.isDir ? t("exp_folder") : t("exp_file")],
      [t("exp_col_size"), entry.isDir ? "-" : formatBytes(entry.size)],
      [t("exp_col_modified"), entry.mtime ? new Date(entry.mtime).toLocaleString() : "-"],
      ["Permissions", (entry.perms || "-") + (entry.mode ? `  (${entry.mode})` : "")],
      ["Owner", entry.owner || "-"],
      ["Group", entry.group || "-"],
    ];
    openOverlay(`
      <div style="min-width:340px">
        <h3 style="margin:0 0 10px">${t("exp_props")}</h3>
        <table style="width:100%;font-size:13px;border-collapse:collapse">
          ${rows.map(([k, v]) => `
            <tr>
              <td style="color:var(--subtext);padding:4px 12px 4px 0;white-space:nowrap;vertical-align:top">${k}</td>
              <td style="padding:4px 0;word-break:break-all;font-family:${k === "Path" || k === "Permissions" ? "monospace" : "inherit"}">${esc(String(v))}</td>
            </tr>`).join("")}
        </table>
        <p style="color:var(--subtext);font-size:11px;margin:10px 0 0">
          ${t("exp_props_hint")}
        </p>
      </div>`);
  }

  function entryMenuItems(entry) {
    const isImg = !entry.isDir && IMAGE_EXT.has(extOf(entry.name));
    const isTxt = !entry.isDir;   // the editor can open EVERYTHING (text is detected)
    const items = [];
    if (entry.isDir) {
      items.push({ icon: "📂", label: t("exp_open"), fn: () => { history.push(entry.path); load(entry.path); } });
    } else {
      if (isImg) items.push({ icon: "👁", label: t("exp_view"), fn: () => viewImage(entry) });
      if (isTxt) items.push({ icon: "✏️", label: t("exp_edit"), fn: () => editFile(entry) });
      items.push({ icon: "⬇", label: "Download", fn: () => downloadFile(entry) });
    }
    if (currentPath && !entry._fav) {
      items.push("-");
      items.push({ icon: "✏", label: t("exp_rename"), fn: () => doRename(entry) });
      items.push({ icon: "🗑", label: t("delete"), danger: true, fn: () => doDelete(entry) });
    }
    items.push("-");
    items.push({ icon: "📋", label: t("exp_copy_path"), fn: async () => {
      try { await navigator.clipboard.writeText(entry.path); window.notify?.("Path copied", "success", 2000); }
      catch { window.notify?.("Copying blocked (browser)", "warn"); }
    }});
    items.push({ icon: "🔐", label: t("exp_properties"), fn: () => showProperties(entry) });
    return items;
  }

  function backgroundMenuItems() {
    return [
      { icon: "📁", label: t("exp_new_folder"), fn: doMkdir },
      { icon: "⬆️", label: "Upload file…", fn: () => body.querySelector(`#exp-file-${win.key}`)?.click() },
      "-",
      { icon: "🔄", label: t("refresh"), fn: () => load(currentPath) },
      ...(currentPath ? [{ icon: "📋", label: t("exp_copy_current_path"), fn: async () => {
        try { await navigator.clipboard.writeText(currentPath); window.notify?.("Path copied", "success", 2000); }
        catch { window.notify?.("Copying blocked (browser)", "warn"); }
      }}] : []),
    ];
  }

  async function load(path) {
    currentPath = path;
    // Remember the open folder in the window props (restore on login).
    try { win.props.path = path; scheduleSave(state); } catch {}
    tbody.innerHTML = `<tr><td colspan="6" style="color:var(--subtext)">${t("loading")}</td></tr>`;
    try {
      const res = await fs.list(path);
      currentEntries = res.entries || [];
      // In the root/drive view show the favourite working folder as
      // the first entry (like an additional "drive").
      if (!path && clientId && favDir) {
        currentEntries = [{
          name: `⭐ Arbeitsordner (${favDir})`,
          path: favDir, isDir: true, size: 0, mtime: 0, _fav: true,
        }, ...currentEntries];
      }
      renderCrumbs(res.path);
      tbody.innerHTML = "";
      if (!currentEntries.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="color:var(--subtext)">${t("exp_empty_folder")}</td></tr>`;
      }
      for (const entry of currentEntries) {
        const tr = document.createElement("tr");
        const icon = entry.isDir ? "📁" : (IMAGE_EXT.has(extOf(entry.name)) ? "🖼️" : "📄");
        const size = entry.isDir ? "" : formatBytes(entry.size);
        const mtime = entry.mtime ? new Date(entry.mtime).toLocaleString("de-DE") : "";
        const perms = entry.perms || "";
        const modeHint = entry.mode ? ` (${entry.mode})` : "";
        const owner = (entry.owner || entry.group) ? `${esc(entry.owner || "")}:${esc(entry.group || "")}` : "";
        const isImg = !entry.isDir && IMAGE_EXT.has(extOf(entry.name));
        const isTxt = !entry.isDir;   // the editor can open EVERYTHING (text is detected)

        tr.innerHTML = `
          <td style="cursor:pointer">${icon} ${esc(entry.name)}</td>
          <td>${size}</td>
          <td style="color:var(--subtext)">${mtime}</td>
          <td style="font-family:monospace;font-size:12px;color:var(--subtext)" title="Mode${modeHint}">${esc(perms)}</td>
          <td style="font-size:12px;color:var(--subtext)">${owner}</td>
          <td></td>`;

        const actionsTd = tr.lastElementChild;
        const mkBtn = (label, title, fn) => {
          const b = document.createElement("button");
          b.className = "btn btn-sm"; b.textContent = label; b.title = title;
          b.style.marginRight = "4px";
          b.addEventListener("click", (ev) => { ev.stopPropagation(); fn(); });
          return b;
        };

        if (entry.isDir) {
          tr.firstElementChild.title = t("exp_open");
          tr.firstElementChild.addEventListener("dblclick", () => { history.push(entry.path); load(entry.path); });
        } else {
          if (isImg) actionsTd.appendChild(mkBtn("👁", t("exp_view"), () => viewImage(entry)));
          if (isTxt) actionsTd.appendChild(mkBtn("✏️", t("exp_edit"), () => editFile(entry)));
          actionsTd.appendChild(mkBtn("⬇", "Download", () => downloadFile(entry)));
          tr.firstElementChild.title = isImg ? "View" : (isTxt ? "Edit" : "Download");
          tr.firstElementChild.addEventListener("dblclick", () =>
            isImg ? viewImage(entry) : (isTxt ? editFile(entry) : downloadFile(entry)));
        }
        if (currentPath) {
          actionsTd.appendChild(mkBtn("✏", t("exp_rename"), () => doRename(entry)));
          actionsTd.appendChild(mkBtn("🗑", t("delete"), () => doDelete(entry)));
        }
        // Right-click menu on the entry (like in Windows Explorer)
        tr.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          showCtxMenu(ev.clientX, ev.clientY, entryMenuItems(entry));
        });
        tbody.appendChild(tr);
      }
      // Right-click on the free area: new folder / upload / refresh
      // (register only ONCE, not again on every load)
      if (!tbody.parentElement._ctxWired) {
        tbody.parentElement._ctxWired = true;
        tbody.parentElement.addEventListener("contextmenu", (ev) => {
          if (ev.target.closest("tr") && ev.target.closest("tbody") === tbody) return;
          ev.preventDefault();
          showCtxMenu(ev.clientX, ev.clientY, backgroundMenuItems());
        });
      }
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="6" style="color:var(--danger)">${esc(e.message)}</td></tr>`;
    }
  }

  let overlayEl = null;
  let overlayBeforeClose = null;   // e.g. the file editor flushes its autosave
  function openOverlay(html) {
    closeOverlay();
    overlayEl = document.createElement("div");
    overlayEl.style.cssText = `position:absolute;inset:0;z-index:50;background:rgba(0,0,0,0.75);
      display:flex;align-items:center;justify-content:center;padding:24px`;
    const inner = document.createElement("div");
    inner.className = "panel";
    inner.style.cssText = "max-width:90%;width:820px;max-height:90%;overflow:auto;padding:16px;position:relative";
    inner.innerHTML = html;
    const close = document.createElement("button");
    close.textContent = "✕"; close.className = "btn btn-icon btn-sm";
    close.style.cssText = "position:absolute;top:8px;right:8px;z-index:1";
    close.addEventListener("click", closeOverlay);
    inner.appendChild(close);
    overlayEl.appendChild(inner);
    overlayEl.addEventListener("click", (e) => { if (e.target === overlayEl) closeOverlay(); });
    filesPane.appendChild(overlayEl);
    return inner;
  }
  function closeOverlay() {
    if (overlayBeforeClose) { const h = overlayBeforeClose; overlayBeforeClose = null; try { h(); } catch { /* ignore */ } }
    if (overlayEl) { overlayEl.remove(); overlayEl = null; }
  }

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
          <li>${t("exp_relay_pw_line")}</li>
        </ul>
        <div style="font-size:12px;margin-top:8px">
          ${t("exp_relay_login_hint")}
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
      Promise.resolve(spacesApi.renderSpacesBrowser(spacesPane, {})).catch((e) => {
        spacesPane.innerHTML = `<div style="padding:16px;color:var(--danger)">${esc(e.message)}</div>`;
      });
    }
  }
  tabFiles.addEventListener("click", () => setMode("files"));
  if (tabRelay) tabRelay.addEventListener("click", () => setMode("relay"));
  if (tabSpaces) tabSpaces.addEventListener("click", () => setMode("spaces"));

  body.querySelector(`#exp-back-${win.key}`).addEventListener("click", () => {
    if (history.length > 1) { history.pop(); load(history[history.length - 1]); }
  });
  body.querySelector(`#exp-refresh-${win.key}`).addEventListener("click", () => load(currentPath));
  body.querySelector(`#exp-up-${win.key}`).addEventListener("click", () => {
    const p = parentOf(currentPath); history.push(p); load(p);
  });
  body.querySelector(`#exp-mkdir-${win.key}`).addEventListener("click", doMkdir);
  const favBtn = body.querySelector(`#exp-fav-${win.key}`);
  if (favBtn) {
    favBtn.addEventListener("click", async () => {
      // In the root view without a favourite: nothing sensible to do.
      if (!currentPath && !favDir) {
        window.notify?.(t("exp_fav_first"), "warn");
        return;
      }
      const isCurrentFav = currentPath && favDir === currentPath;
      let newFav;
      if (isCurrentFav) {
        if (!(await uiConfirm("Remove working folder?", {
          description: favDir, okText: "Remove", danger: true }))) return;
        newFav = "";
      } else {
        if (!(await uiConfirm("Remember as working folder?", {
          description: t("exp_fav_desc", { path: currentPath }),
          okText: "Remember" }))) return;
        newFav = currentPath;
      }
      try {
        const updated = await api.updateClient(clientId, { fav_dir: newFav });
        favDir = (updated && typeof updated.fav_dir === "string") ? updated.fav_dir : newFav;
        // Update the local client cache so that other views follow.
        try {
          const c = currentClient();
          if (c) c.fav_dir = favDir;
        } catch {}
        window.notify?.(newFav ? "Working folder saved" : "Working folder removed", "success");
        if (!currentPath) load("");   // redraw the root view
      } catch (e) {
        window.notify?.(t("exp_error", { err: e.message }), "error");
      }
    });
  }
  body.querySelector(`#exp-upload-${win.key}`).addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => { if (fileInput.files.length) uploadFiles(fileInput.files); fileInput.value = ""; });

  dropZone.addEventListener("dragover", (e) => { e.preventDefault(); dropZone.style.outline = "2px dashed var(--accent,#38bdf8)"; });
  dropZone.addEventListener("dragleave", () => { dropZone.style.outline = ""; });
  dropZone.addEventListener("drop", (e) => {
    e.preventDefault(); dropZone.style.outline = "";
    if (e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files);
  });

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

  // On open restore the last open folder (otherwise the root).
  if (startPath) history.push(startPath);
  load(startPath);

  // Clean up on close: remove the listeners registered on the document/window
  // again and close open elements. Without that, listeners pile up with
  // every opened explorer window (document click/keys,
  // relay-changed) that never disappear.
  registerCleanup(win.key, () => {
    document.removeEventListener("click", closeCtxMenu);
    document.removeEventListener("keydown", onDocKeydownEsc);
    window.removeEventListener("relay-changed", onRelayChanged);
    closeCtxMenu();
    closeOverlay();
  });
}
