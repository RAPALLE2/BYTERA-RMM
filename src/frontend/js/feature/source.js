// apps/source.js
// --------------
// Admin "Source" tools (super admin only). Areas:
//   - Shell:      live console on the backend host (PTY via Socket.IO).
//   - Explorer:   file tree over backend/frontend/agent incl. file editor.
//   - Database:   view tables + any SQL (incl. key/value & arrays).
//   - Migration:  export the complete state and install it on another instance
//                 again (database + recordings + media).
//
// Called by the settings tab "Source": renderSource(container).

import { api, getToken } from "../app/api.js";
import { helpDot } from "../app/help.js";
import { state } from "../app/state.js";
import { esc, formatBytes, uiConfirm, uiPrompt, uiConfirmTwice, downloadText, saveUrlAs } from "../app/utils.js";
import { attachAutosave } from "../app/autosave.js";
import { dashboardSocket } from "../app/socket.js";
import { MiniTerm } from "./terminalemu.js";
import { t } from "../app/i18n.js";

export function renderSource(container) {
  container.innerHTML = `
    <div id="src-runtime" style="margin-bottom:10px"></div>
    <div style="display:flex;gap:6px;margin-bottom:10px">
      <button class="tab-btn active" data-src="log">🖥️ Backend output</button>
      <button class="tab-btn" data-src="explorer">📁 Explorer</button>
      <button class="tab-btn" data-src="db">🗄️ Database</button>
      <button class="tab-btn" data-src="migrate">📦 Migration</button>
      <button class="tab-btn" data-src="diag">🩺 Diagnose</button>
    </div>
    <div id="src-panel" style="min-height:420px"></div>
  `;
  renderRuntimeBanner(container.querySelector("#src-runtime"));
  const panel = container.querySelector("#src-panel");
  const tabs = container.querySelectorAll("[data-src]");

  let cleanup = null;
  function show(which) {
    tabs.forEach((b) => b.classList.toggle("active", b.dataset.src === which));
    if (cleanup) { try { cleanup(); } catch {} cleanup = null; }
    panel.innerHTML = "";
    if (which === "log") cleanup = renderBackendLog(panel);
    else if (which === "explorer") renderExplorer(panel);
    else if (which === "migrate") renderMigrate(panel);
    else if (which === "diag") cleanup = renderDiagnostics(panel);
    else renderDb(panel);
  }
  tabs.forEach((b) => b.addEventListener("click", () => show(b.dataset.src)));
  show("log");

  // Clean up when the container disappears from the DOM (tab change/window closed).
  return () => { if (cleanup) { try { cleanup(); } catch {} } };
}

// ---------------------------------------------------------------
// 0) Installation kind: Docker container or native program
//
// In the container, port and bound address are fixed when the container starts.
// Whoever changes them in backend/.env locks themselves out (the container
// keeps mapping the old port). That is why the hint is at the very top here.
// ---------------------------------------------------------------
async function renderRuntimeBanner(host) {
  if (!host) return;
  let info;
  try {
    info = await api.sourceRuntime();
  } catch {
    // Older backend without /api/source/runtime -> simply show nothing.
    host.innerHTML = "";
    return;
  }

  const docker = !!info.is_docker;
  const color = docker ? "var(--accent)" : "var(--ok, var(--accent))";
  const icon = docker ? "🐳" : "💻";
  const title = docker ? t("src_install_docker") : t("src_install_native");
  const desc = docker ? t("src_install_docker_desc") : t("src_install_native_desc");
  const locked = (info.locked_settings || []).join(", ");

  host.innerHTML = `
    <div style="display:flex;gap:10px;align-items:flex-start;padding:8px 10px;
                border:1px solid ${color};border-radius:8px;background:var(--panel-2)">
      <div style="font-size:18px;line-height:1.2">${icon}</div>
      <div style="flex:1;min-width:0">
        <div style="font-weight:600;font-size:13px;color:${color}">${esc(title)}</div>
        <div style="font-size:11px;color:var(--subtext);margin-top:2px">${esc(desc)}</div>
        <div style="font-size:11px;color:var(--subtext);margin-top:4px">
          ${t("src_install_bound")}: <code>${esc(info.host || "?")}:${esc(String(info.port || "?"))}</code>
          · Python <code>${esc(info.python || "?")}</code>
          ${info.container_name ? ` · Container <code>${esc(info.container_name)}</code>` : ""}
        </div>
        ${locked ? `
        <div style="font-size:11px;color:var(--warn);margin-top:4px">
          ⚠ ${t("src_install_locked")}: <code>${esc(locked)}</code>
        </div>` : ""}
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------
// 1) Backend output (live log, read-only) + backend restart
// ---------------------------------------------------------------
function renderBackendLog(panel) {
  panel.innerHTML = `
    <div style="font-size:12px;color:var(--subtext);margin-bottom:6px">
      Live output of the running backend (<code>main.py</code>) — stdout/stderr, read-only.
    </div>
    <div style="display:flex;flex-direction:column;height:440px;background:#0b0f14;border:1px solid var(--border);border-radius:8px;overflow:hidden">
      <div style="display:flex;gap:6px;padding:6px 8px;border-bottom:1px solid var(--border);align-items:center">
        <span style="font-size:11px;color:var(--subtext)">Backend output (automatically follows the newest line)</span>
        <span style="flex:1"></span>
        <select id="src-log-fmt" title="Export-Format" style="width:auto"
>
          <option value="json">JSON</option>
          <option value="xml">XML</option>
          <option value="txt">TXT</option>
        </select>
        <button class="btn" id="src-log-download" title="Download the complete log">⬇ Export</button>
        <button class="btn" id="src-log-clear">🗑 Clear</button>
        <button class="btn btn-warn" id="src-log-restart">🔄 Restart backend</button>
        <button class="btn btn-danger" id="src-log-stop">📴 Stop backend</button>
      </div>
      <div id="src-log-host" style="flex:1;min-height:0"></div>
      <div id="src-log-status" style="font-size:11px;color:var(--subtext);padding:2px 8px;border-top:1px solid var(--border)">Connecting…</div>
    </div>
  `;
  const host = panel.querySelector("#src-log-host");
  const statusEl = panel.querySelector("#src-log-status");

  // MiniTerm only for DISPLAY (no input). Always shows the newest lines.
  const term = new MiniTerm(host, { onData: () => {}, onResize: () => {} });
  const ro = new ResizeObserver(() => { try { term.fit(); } catch {} });
  ro.observe(host);

  let gotHistory = false;
  // Complete raw log as buffer (for the export). ANSI colour codes are
  // removed on export but shown normally in the terminal.
  let logBuffer = "";
  const onHistory = (p) => {
    gotHistory = true;
    logBuffer += p.data || "";
    term.write(p.data || "");
    statusEl.textContent = "Connected — live output.";
  };
  const onLine = (p) => { logBuffer += p.data || ""; term.write(p.data || ""); };
  dashboardSocket.on("backend-log-history", onHistory);
  dashboardSocket.on("backend-log", onLine);
  dashboardSocket.emit("backend-log-open", { token: getToken() });

  setTimeout(() => {
    if (!gotHistory) {
      term.write(t("src_no_log") + t("src_backend_old") + "\r\n");
      statusEl.textContent = t("src_backend_outdated");
    }
  }, 3000);

  panel.querySelector("#src-log-clear").addEventListener("click", () => { term.write("\x1b[2J\x1b[H"); });

  // --- export of the complete log (JSON / XML / TXT) ---
  panel.querySelector("#src-log-download").addEventListener("click", () => {
    const fmt = panel.querySelector("#src-log-fmt").value;
    exportLogText(logBuffer, "backend-log", fmt);
  });

  panel.querySelector("#src-log-restart").addEventListener("click", async () => {
    const ok = await uiConfirm(t("src_restart_q"), {
      description: t("src_restart_desc"),
      okText: t("src_restart_ok"), danger: true,
    });
    if (!ok) return;
    try {
      await api.restartBackend();
      window.notify?.(t("src_restarting"), "info", 12000);
      setTimeout(() => window.location.reload(), 6000);
    } catch (e) { window.notify?.(t("src_restart_fail", { err: e.message }), "error"); }
  });

  panel.querySelector("#src-log-stop").addEventListener("click", async () => {
    const ok = await uiConfirm(t("src_stop_q"), {
      description: t("src_stop_full_desc"),
      okText: "Stop", danger: true,
    });
    if (!ok) return;
    try {
      await api.stopBackend();
      window.notify?.(t("src_stopping"), "info", 12000);
    } catch (e) { window.notify?.(t("src_stop_fail", { err: e.message }), "error"); }
  });

  return () => {
    dashboardSocket.off("backend-log-history", onHistory);
    dashboardSocket.off("backend-log", onLine);
    dashboardSocket.emit("backend-log-close", {});
    try { ro.disconnect(); } catch {}
  };
}

// ---------------------------------------------------------------
// Export helper: download log text as JSON / XML / TXT.
// ANSI escape sequences (colours etc.) are removed.
// ---------------------------------------------------------------
export function exportLogText(raw, baseName, fmt) {
  const clean = String(raw || "").replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "");
  const lines = clean.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  if (fmt === "json") {
    const payload = JSON.stringify({ exported_at: new Date().toISOString(),
      source: baseName, line_count: lines.length, lines }, null, 2);
    downloadText(`${baseName}-${stamp}.json`, payload, "application/json");
  } else if (fmt === "xml") {
    const escXml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const body = lines.map((l, i) => `  <line n="${i + 1}">${escXml(l)}</line>`).join("\n");
    const payload = `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<log source="${baseName}" exported_at="${new Date().toISOString()}" line_count="${lines.length}">\n${body}\n</log>`;
    downloadText(`${baseName}-${stamp}.xml`, payload, "application/xml");
  } else {
    downloadText(`${baseName}-${stamp}.txt`, clean, "text/plain");
  }
}

// ---------------------------------------------------------------
// 2) File explorer
// ---------------------------------------------------------------
async function renderExplorer(panel) {
  panel.innerHTML = `
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px" id="src-roots"></div>
    <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px">
      <input type="file" id="src-zip-input" accept=".zip" style="display:none" />
      <button class="btn" id="src-zip-btn" title="${t("src_zip_tip")}">${t("src_zip_btn")}</button>
      <button class="btn" id="src-new-dir" title="${t("src_newdir_tip")}">${t("src_newdir_btn")}</button>
      <button class="btn" id="src-new-file" title="${t("src_newfile_tip")}">${t("src_newfile_btn")}</button>
      <button class="btn" id="src-clear-dist" title="${t("src_dist_tip")}">${t("src_dist_btn")}</button>
      <span id="src-zip-status" style="font-size:12px;color:var(--subtext)"></span>
    </div>
    <div style="display:flex;gap:10px;min-height:0">
      <div style="flex:0 0 300px;border:1px solid var(--border);border-radius:8px;overflow:auto;max-height:440px">
        <div id="src-path" style="padding:6px 8px;border-bottom:1px solid var(--border);font-size:11px;color:var(--subtext);word-break:break-all"></div>
        <div id="src-entries"></div>
      </div>
      <div style="flex:1;min-width:0;border:1px solid var(--border);border-radius:8px;display:flex;flex-direction:column;max-height:440px">
        <div id="src-file-bar" style="padding:6px 8px;border-bottom:1px solid var(--border);font-size:12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span id="src-file-name" style="flex:1 1 160px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--subtext)">${t("src_no_file")}</span>
          <button class="btn-primary" id="src-file-save" style="display:none">${t("save")}</button>
        </div>
        <textarea id="src-file-content" spellcheck="false"
          style="flex:1;min-height:360px;border:0;background:#0b0f14;color:#e6edf3;font-family:monospace;font-size:12px;padding:10px;resize:none;outline:none" placeholder="${t("src_pick_file")}"></textarea>
      </div>
    </div>
  `;
  const rootsEl = panel.querySelector("#src-roots");
  const entriesEl = panel.querySelector("#src-entries");
  const pathEl = panel.querySelector("#src-path");
  const nameEl = panel.querySelector("#src-file-name");
  const saveBtn = panel.querySelector("#src-file-save");
  const contentEl = panel.querySelector("#src-file-content");
  let openPath = null;
  let curDir = "src/backend";   // currently opened folder (for the ZIP target)
  // Autosave: writes the open file shortly after typing (switch in the file bar).
  // The path is bound when the file is loaded, so a pending save never lands
  // in the next file.
  let editPath = null;
  const autosave = attachAutosave(contentEl, {
    save: async (text) => { if (editPath) await api.sourceWrite(editPath, text); },
    mount: panel.querySelector("#src-file-bar"),
  });
  autosave.setActive(false);
  // the switch sits right of the file name
  panel.querySelector("#src-file-bar").insertBefore(autosave.el, saveBtn);

  // --- empty dist/ ---
  // The built agent installation packages collect there: every build stores
  // new files, old versions stay.
  panel.querySelector("#src-clear-dist").addEventListener("click", async () => {
    if (!(await uiConfirm(t("src_dist_confirm"), { danger: true }))) return;
    const status = panel.querySelector("#src-zip-status");
    status.textContent = "…";
    try {
      const r = await api.sourceClearDist();
      const kb = Math.round((r.freed || 0) / 1024);
      status.textContent = r.note
        ? r.note
        : t("src_dist_cleared", { n: r.removed, kb }) +
          (r.errors && r.errors.length ? ` — ${r.errors.length} ${t("errors")}` : "");
      // Refresh the view if dist is open right now.
      if (curDir === "dist" || String(curDir).startsWith("dist/")) loadDir(curDir);
    } catch (e) {
      status.textContent = e.message;
    }
    setTimeout(() => { status.textContent = ""; }, 6000);
  });

  // --- ZIP-Upload ---
  const zipInput = panel.querySelector("#src-zip-input");
  const zipStatus = panel.querySelector("#src-zip-status");
  panel.querySelector("#src-zip-btn").addEventListener("click", () => zipInput.click());
  zipInput.addEventListener("change", async () => {
    const f = zipInput.files && zipInput.files[0];
    if (!f) return;
    zipStatus.textContent = t("src_extracting", { name: f.name });
    try {
      const res = await api.sourceUploadZip(f, curDir);
      const where = res.project_update ? t("src_project_root") : ("/" + (res.dest || ""));
      zipStatus.textContent = t("src_extracted", { n: res.count, where });
      window.notify?.(t("src_extracted_from", { n: res.count, name: f.name, where }) + (res.skipped?.length ? ` (${t("src_skipped", { n: res.skipped.length })})` : ""), "success", 8000);
      loadDir(curDir);   // refresh the view
      if (res.modules_reloaded?.length)
        window.notify?.(`Module code reloaded: ${res.modules_reloaded.join(", ")}`, "success", 6000);
      for (const [mid, err] of Object.entries(res.module_errors || {}))
        window.notify?.(`Module ${mid} failed to reload: ${err}`, "error", 15000);
      if (res.restart_required && await uiConfirm("Server files were changed", {
            description: "The new backend code only becomes active after a restart. Restart the backend now? (takes a few seconds)",
            okText: "Restart now" })) {
        try { await api.restartBackend(); window.notify?.("Backend is restarting …", "info", 6000); }
        catch (e) { window.notify?.(e.message, "error", 8000); }
      } else if (res.restart_required) {
        window.notify?.("Server files changed – restart the backend (Source code → Restart) to activate them.", "warning", 15000);
      }
    } catch (e) {
      zipStatus.textContent = "";
      window.notify?.(t("src_zip_fail", { err: e.message }), "error", 10000);
    } finally {
      zipInput.value = "";   // make the same file selectable again
    }
  });


  // --- new folder / new file in the current directory ---
  panel.querySelector("#src-new-dir").addEventListener("click", async () => {
    const name = await uiPrompt(t("src_newdir"), {
      description: t("src_foldername", { path: curDir || t("src_root") }),
      placeholder: "e.g. scripts" });
    if (!name || !name.trim()) return;
    try {
      await api.sourceMkdir(joinPath(curDir, name.trim()));
      window.notify?.(t("src_dir_created", { name: name.trim() }), "success");
      loadDir(curDir);
    } catch (e) { window.notify?.(t("src_dir_create_fail", { err: e.message }), "error"); }
  });
  panel.querySelector("#src-new-file").addEventListener("click", async () => {
    const name = await uiPrompt(t("src_newfile"), {
      description: t("src_filename", { path: curDir || t("src_root") }),
      placeholder: "e.g. notes.txt" });
    if (!name || !name.trim()) return;
    try {
      const p = joinPath(curDir, name.trim());
      await api.sourceNewFile(p);
      window.notify?.(t("src_file_created", { name: name.trim() }), "success");
      await loadDir(curDir);
      openFile(p);   // open directly in the editor
    } catch (e) { window.notify?.(t("src_file_create_fail", { err: e.message }), "error"); }
  });

  try {
    const r = await api.sourceRoots();
    rootsEl.innerHTML = r.roots.map((x) =>
      `<button class="btn" data-root="${esc(x.path)}">${esc(x.name)}</button>`).join("");
    rootsEl.querySelectorAll("[data-root]").forEach((b) =>
      b.addEventListener("click", () => loadDir(b.dataset.root)));
  } catch (e) {
    rootsEl.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
    return;
  }

  async function loadDir(path) {
    try {
      const d = await api.sourceList(path);
      curDir = d.path || "";     // remember the current folder for the ZIP upload
      pathEl.textContent = "/" + (d.path || "");
      const up = d.path ? `<div class="src-row" data-dir="${esc(d.parent)}" style="padding:6px 8px;cursor:pointer;font-size:12px">📁 ..</div>` : "";
      entriesEl.innerHTML = up + d.entries.map((e) => {
        const icon = e.type === "dir" ? "📁" : "📄";
        const full = joinPath(d.path, e.name);
        const sub = e.type === "file" ? `<span style="color:var(--subtext);font-size:10px">${formatBytes(e.size)}</span>` : "";
        const attr = e.type === "dir" ? `data-dir="${esc(full)}"` : `data-file="${esc(full)}"`;
        return `<div class="src-row" ${attr} style="padding:6px 8px;cursor:pointer;font-size:12px;border-top:1px solid var(--border);display:flex;align-items:center;gap:6px">
          <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${icon} ${esc(e.name)}</span>
          ${sub}
          <button class="btn btn-sm" data-ren="${esc(full)}" title="Rename / move">✏️</button>
          <button class="btn btn-danger btn-sm" data-del="${esc(full)}" data-isdir="${e.type === "dir" ? "1" : ""}" title="${t("delete")}">🗑</button>
        </div>`;
      }).join("");
      entriesEl.querySelectorAll("[data-dir]").forEach((el) =>
        el.addEventListener("click", () => loadDir(el.dataset.dir)));
      entriesEl.querySelectorAll("[data-file]").forEach((el) =>
        el.addEventListener("click", () => openFile(el.dataset.file)));
      // Rename / move (path relative to the project is editable)
      entriesEl.querySelectorAll("[data-ren]").forEach((btn) =>
        btn.addEventListener("click", async (ev) => {
          ev.stopPropagation();
          const src = btn.dataset.ren;
          const dst = await uiPrompt("Rename / move", {
            description: "New path (relative to the project root):", value: src });
          if (!dst || dst.trim() === "" || dst.trim() === src) return;
          try {
            await api.sourceRename(src, dst.trim());
            window.notify?.("Renamed: " + src + " → " + dst.trim(), "success");
            if (openPath === src) { openPath = dst.trim(); nameEl.textContent = "/" + openPath; }
            loadDir(curDir);
          } catch (e) { window.notify?.(t("src_rename_fail", { err: e.message }), "error"); }
        }));
      // Delete (folders recursively -> double confirmation)
      entriesEl.querySelectorAll("[data-del]").forEach((btn) =>
        btn.addEventListener("click", async (ev) => {
          ev.stopPropagation();
          const target = btn.dataset.del;
          const isDir = btn.dataset.isdir === "1";
          const ok = isDir
            ? await uiConfirmTwice(t("src_folder_del_q", { path: target }), {
                description: t("src_folder_del_desc"),
                okText: t("src_folder_del") })
            : await uiConfirm(t("src_file_del_q", { path: target }), { okText: t("delete"), danger: true });
          if (!ok) return;
          try {
            await api.sourceDelete(target);
            window.notify?.(t("src_deleted", { path: target }), "success");
            if (openPath === target) { openPath = null; editPath = null; autosave.setActive(false); nameEl.textContent = t("src_no_file"); contentEl.value = ""; saveBtn.style.display = "none"; }
            loadDir(curDir);
          } catch (e) { window.notify?.(t("src_delete_fail", { err: e.message }), "error"); }
        }));
    } catch (e) {
      entriesEl.innerHTML = `<div style="padding:8px;color:var(--danger)">${esc(e.message)}</div>`;
    }
  }

  async function openFile(path) {
    // Unsaved changes of the current file: autosave on -> write them first,
    // autosave off -> ask before discarding.
    if (autosave.isDirty()) {
      if (autosave.enabled()) await autosave.flush();
      else if (!(await uiConfirm("Discard unsaved changes?", { okText: "Discard", danger: true }))) return;
    }
    try {
      const f = await api.sourceRead(path);
      openPath = path;
      nameEl.textContent = "/" + path;
      const editable = !f.too_large && !f.binary;
      if (f.too_large) { contentEl.value = `[${t("src_too_large", { size: formatBytes(f.size) })}]`; saveBtn.style.display = "none"; }
      else if (f.binary) { contentEl.value = `[${t("src_binary")}]`; saveBtn.style.display = "none"; }
      else { contentEl.value = f.content; saveBtn.style.display = ""; }
      editPath = editable ? path : null;
      autosave.setActive(editable);
      autosave.setBaseline(contentEl.value);
    } catch (e) {
      nameEl.textContent = t("error") + ": " + e.message;
    }
  }

  saveBtn.addEventListener("click", async () => {
    if (!openPath) return;
    try {
      await api.sourceWrite(openPath, contentEl.value);
      autosave.setBaseline(contentEl.value);
      window.notify?.(t("src_file_saved", { path: openPath }), "success");
    } catch (e) { window.notify?.(t("src_save_fail", { err: e.message }), "error"); }
  });

  loadDir("src/backend");
}

function joinPath(dir, name) { return dir ? `${dir}/${name}` : name; }

// ---------------------------------------------------------------
// 3) Database
// ---------------------------------------------------------------
async function renderDb(panel) {
  panel.innerHTML = `
    <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap">
      <button class="btn" id="src-db-reload" title="${t("src_reload_tables")}">🔄 ${t("exp_refresh")}</button>
      <button class="btn" id="src-db-newtable" title="${t("src_newtable_tip")}">${t("src_newtable_btn")}</button>
      <button class="btn" id="src-db-backup" title="${t("src_db_backup_tip")}">💾 ${t("src_db_backup_btn")}</button>
      <span style="font-size:11px;color:var(--subtext)">${t("src_db_hint")}</span>
    </div>
    <div style="display:flex;gap:10px;min-height:0">
      <div style="flex:0 0 220px;border:1px solid var(--border);border-radius:8px;overflow:auto;max-height:440px">
        <div style="padding:6px 8px;border-bottom:1px solid var(--border);font-size:11px;color:var(--subtext)">${t("set_db_tables")}</div>
        <div id="src-tables"></div>
      </div>
      <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;gap:6px">
          <input id="src-sql" placeholder="${t("src_sql_ph")}"
            style="flex:1;font-family:monospace" />
          <button class="btn-primary" id="src-sql-run">${t("src_run")}</button>
        </div>
        <div id="src-db-toolbar" style="display:none;gap:6px;align-items:center">
          <strong id="src-db-tname" style="font-size:12px"></strong>
          <span style="flex:1"></span>
          <button class="btn" id="src-db-addrow" title="${t("src_row_insert")}">${t("src_row_btn")}</button>
          <button class="btn btn-danger" id="src-db-droptable" title="${t("src_table_drop")}">${t("src_droptable_btn")}</button>
        </div>
        <div id="src-db-result" style="border:1px solid var(--border);border-radius:8px;overflow:auto;max-height:400px"></div>
      </div>
    </div>
  `;
  const tablesEl = panel.querySelector("#src-tables");
  const resultEl = panel.querySelector("#src-db-result");
  const sqlInput = panel.querySelector("#src-sql");
  const toolbarEl = panel.querySelector("#src-db-toolbar");
  const tnameEl = panel.querySelector("#src-db-tname");
  let curTable = null;   // currently loaded table (for edit actions)

  async function loadTables() {
    try {
      const res = await api.sourceDbTables();
      tablesEl.innerHTML = res.tables.map((x) =>
        `<div class="src-row" data-table="${esc(x.name)}" style="padding:6px 8px;cursor:pointer;font-size:12px;border-top:1px solid var(--border);display:flex;justify-content:space-between">
          <span>${esc(x.name)}</span><span style="color:var(--subtext)">${x.count ?? "?"}</span></div>`).join("");
      tablesEl.querySelectorAll("[data-table]").forEach((el) =>
        el.addEventListener("click", () => loadTable(el.dataset.table)));
    } catch (e) {
      tablesEl.innerHTML = `<div style="padding:8px;color:var(--danger)">${esc(e.message)}</div>`;
    }
  }
  loadTables();

  // ---- reload (table list + currently open table) ----
  panel.querySelector("#src-db-reload").addEventListener("click", () => {
    loadTables();
    if (curTable) loadTable(curTable);
    window.notify?.("Database view reloaded.", "info", 2500);
  });

  // ---- Backup ----
  panel.querySelector("#src-db-backup").addEventListener("click", async () => {
    const ok = await uiConfirm(t("src_backup_q"), {
      description: t("src_backup_desc"),
      okText: t("src_backup_ok") });
    if (!ok) return;
    try {
      const r = await api.sourceDbBackup();
      window.notify?.(`Backup created: ${r.path} (${formatBytes(r.size)})`, "success", 8000);
    } catch (e) { window.notify?.(t("src_backup_fail", { err: e.message }), "error"); }
  });

  // ---- create table ----
  panel.querySelector("#src-db-newtable").addEventListener("click", async () => {
    const name = await uiPrompt(t("src_newtable_name"), { placeholder: t("src_newtable_ph") });
    if (!name || !name.trim()) return;
    const cols = await uiPrompt("Column definition (SQL)", {
      description: 'e.g.:  id INTEGER PRIMARY KEY, name TEXT, created_at INTEGER',
      placeholder: "id INTEGER PRIMARY KEY, name TEXT" });
    if (!cols || !cols.trim()) return;
    try {
      await api.sourceDbCreateTable(name.trim(), cols.trim());
      window.notify?.(t("src_table_created", { name: name.trim() }), "success");
      loadTables();
      loadTable(name.trim());
    } catch (e) { window.notify?.(t("src_create_fail", { err: e.message }), "error"); }
  });

  // ---- delete table (double confirmation) ----
  panel.querySelector("#src-db-droptable").addEventListener("click", async () => {
    if (!curTable) return;
    const ok = await uiConfirmTwice(t("src_table_drop_q", { table: curTable }), {
      description: t("src_table_drop_desc"),
      okText: t("src_table_drop"),
      secondTitle: t("src_drop_final_q", { name: curTable }),
      secondDescription: t("src_table_drop_warn") });
    if (!ok) return;
    try {
      await api.sourceDbDropTable(curTable);
      window.notify?.(t("src_table_dropped", { name: curTable }), "success");
      curTable = null; toolbarEl.style.display = "none";
      resultEl.innerHTML = "";
      loadTables();
    } catch (e) { window.notify?.(t("src_delete_fail", { err: e.message }), "error"); }
  });

  // ---- insert row ----
  panel.querySelector("#src-db-addrow").addEventListener("click", async () => {
    if (!curTable) return;
    try {
      await api.sourceDbInsertRow(curTable, {});
      window.notify?.(t("src_row_inserted"), "success");
      loadTable(curTable); loadTables();
    } catch (e) { window.notify?.(t("src_insert_fail", { err: e.message }), "error"); }
  });

  function renderTable(columns, rows, rowids = null, editable = false) {
    if (!rows.length) { resultEl.innerHTML = `<div style="padding:10px;color:var(--subtext)">No rows.</div>`; return; }
    const canEdit = editable && rowids;
    const head = columns.map((c) => `<th style="text-align:left;padding:6px 8px;position:sticky;top:0;background:var(--panel);border-bottom:1px solid var(--border)">${esc(c)}</th>`).join("")
      + (canEdit ? `<th style="position:sticky;top:0;background:var(--panel);border-bottom:1px solid var(--border)"></th>` : "");
    const body = rows.map((r, ri) => `<tr data-rowid="${canEdit ? rowids[ri] : ""}">${r.map((v, ci) => {
      let disp = v === null ? '<span style="color:var(--subtext)">NULL</span>' : esc(String(v));
      return `<td data-col="${ci}" style="padding:5px 8px;border-bottom:1px solid var(--border);font-family:monospace;font-size:11px;max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;${canEdit ? "cursor:cell" : ""}" title="${v === null ? "" : esc(String(v))}">${disp}</td>`;
    }).join("")}${canEdit ? `<td style="padding:2px 6px;border-bottom:1px solid var(--border);white-space:nowrap">
        <button class="btn btn-danger btn-sm" data-delrow="${rowids[ri]}" title="${t("src_row_delete")}">🗑</button>
      </td>` : ""}</tr>`).join("");
    resultEl.innerHTML = `<table style="border-collapse:collapse;width:100%;font-size:12px"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;

    if (!canEdit) return;

    // delete row
    resultEl.querySelectorAll("[data-delrow]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const rid = Number(btn.dataset.delrow);
        const ok = await uiConfirmTwice(t("src_row_del_q", { rid, table: curTable }), {
          okText: t("src_row_delete") });
        if (!ok) return;
        try {
          await api.sourceDbDeleteRow(curTable, rid);
          window.notify?.(t("src_row_deleted"), "success");
          loadTable(curTable); loadTables();
        } catch (e) { window.notify?.(t("src_delete_fail", { err: e.message }), "error"); }
      }));

    // Clear a cell with a RIGHT-CLICK (set to NULL) - with double confirmation.
    resultEl.querySelectorAll("td[data-col]").forEach((td) =>
      td.addEventListener("contextmenu", async (e) => {
        e.preventDefault();
        const tr = td.closest("tr");
        const rid = Number(tr.dataset.rowid);
        const colName = columns[Number(td.dataset.col)];
        const ok = await uiConfirmTwice(t("src_cell_del_q", { table: curTable, col: colName, rid }), {
          description: t("src_cell_del_desc"),
          okText: t("src_cell_delete") });
        if (!ok) return;
        try {
          await api.sourceDbSetCell(curTable, rid, colName, null);
          window.notify?.(t("src_cell_deleted"), "success");
          loadTable(curTable);
        } catch (err) { window.notify?.(t("src_delete_fail", { err: err.message }), "error"); }
      }));

    // Edit a cell with a double-click (an empty value after confirmation = NULL / clear cell)
    resultEl.querySelectorAll("td[data-col]").forEach((td) =>
      td.addEventListener("dblclick", async () => {
        const tr = td.closest("tr");
        const rid = Number(tr.dataset.rowid);
        const colName = columns[Number(td.dataset.col)];
        const oldVal = td.title;
        const val = await uiPrompt(`Edit "${curTable}"."${colName}" (rowid ${rid})`, {
          description: t("src_cell_hint"), value: oldVal });
        if (val === null) return;
        let newVal = val;
        if (val === "") {
          const ok = await uiConfirm("Clear the cell (set NULL)?", { okText: "Clear cell", danger: true });
          if (!ok) return;
          newVal = null;
        }
        try {
          await api.sourceDbSetCell(curTable, rid, colName, newVal);
          window.notify?.("Cell saved.", "success");
          loadTable(curTable);
        } catch (e) { window.notify?.(t("src_save_fail", { err: e.message }), "error"); }
      }));
  }

  async function loadTable(name) {
    sqlInput.value = `SELECT * FROM ${name}`;
    try {
      const d = await api.sourceDbTable(name, 300, 0);
      curTable = name;
      tnameEl.textContent = `Table: ${name} (${d.total} rows)`;
      toolbarEl.style.display = "flex";
      renderTable(d.columns, d.rows, d.rowids || null, true);
    } catch (e) { resultEl.innerHTML = `<div style="padding:10px;color:var(--danger)">${esc(e.message)}</div>`; }
  }

  async function runSql() {
    const sql = sqlInput.value.trim();
    if (!sql) return;
    try {
      const d = await api.sourceDbQuery(sql);
      curTable = null; toolbarEl.style.display = "none";
      if (d.kind === "rows") renderTable(d.columns, d.rows);
      else {
        resultEl.innerHTML = `<div style="padding:10px;color:var(--online)">OK — ${d.rowcount} row(s) affected.</div>`;
        loadTables();   // refresh counts / new tables
      }
    } catch (e) { resultEl.innerHTML = `<div style="padding:10px;color:var(--danger)">${esc(e.message)}</div>`; }
  }
  panel.querySelector("#src-sql-run").addEventListener("click", runSql);
  sqlInput.addEventListener("keydown", (e) => { if (e.key === "Enter") runSql(); });
}

// ---------------------------------------------------------------
// 4) Migration - move a complete instance to another server
//
// The export takes the WHOLE database along (clients, users, permissions,
// settings, dashboard widgets, tickets, scripts, audit log …) as well as the
// recordings, the media library and the branding. On the target system
// the same archive is installed again.
// ---------------------------------------------------------------
async function renderMigrate(host) {
  host.innerHTML = `<div style="padding:8px;color:var(--subtext);font-size:13px">Determining size…</div>`;

  let info;
  try {
    info = await api.migrateInfo();
  } catch (e) {
    host.innerHTML = `<div style="padding:8px;color:var(--danger)">${esc(e.message)}</div>`;
    return;
  }

  const mb = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + " MB"
                                  : Math.max(1, Math.round(b / 1024)) + " KB");
  const d = info.dirs || {};

  host.innerHTML = `
    <div style="max-width:760px">

      <h3 style="margin:2px 0 4px;font-size:14px">${t("mg_title")}</h3>
      <p style="color:var(--subtext);font-size:13px">
        ${t("mg_hint", { tables: info.database.tables, rows: info.database.rows.toLocaleString() })}
      </p>

      <div style="border:1px solid var(--border);border-radius:8px;padding:10px;margin:10px 0">
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 0">
          <input type="checkbox" checked disabled />
          <span>${t("set_db")} <span style="color:var(--subtext)">(${mb(info.database.size)}) – ${t("mg_always")}</span></span>
        </label>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 0;cursor:pointer">
          <input type="checkbox" id="mg-rec" checked />
          <span>${t("mg_recordings")}
            <span style="color:var(--subtext)">(${t("mg_files", { n: d.recordings?.files || 0 })}, ${mb(d.recordings?.size || 0)})</span></span>
        </label>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 0;cursor:pointer">
          <input type="checkbox" id="mg-media" checked />
          <span>${t("mg_media")}
            <span style="color:var(--subtext)">(${t("mg_files", { n: d.media_files?.files || 0 })}, ${mb(d.media_files?.size || 0)})</span></span>
        </label>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 0;cursor:pointer">
          <input type="checkbox" id="mg-brand" checked />
          <span>${t("set_br_title")}
            <span style="color:var(--subtext)">(${t("mg_files", { n: d.branding?.files || 0 })}, ${mb(d.branding?.size || 0)})</span></span>
        </label>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 0;cursor:pointer">
          <input type="checkbox" id="mg-modules" checked />
          <span>Modules – enabled modules, module settings and module data
            <span style="color:var(--subtext)">(${(info.modules?.enabled || []).length} active, ${t("mg_files", { n: d.module_data?.files || 0 })}, ${mb(d.module_data?.size || 0)})</span></span>
        </label>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 0;cursor:pointer">
          <input type="checkbox" id="mg-storage" checked />
          <span>Storage – Spaces, deployment folders, client packages
            <span style="color:var(--subtext)">(${t("mg_files", { n: d.storage?.files || 0 })}, ${mb(d.storage?.size || 0)})</span></span>
        </label>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 0;cursor:pointer">
          <input type="checkbox" id="mg-secrets" />
          <span>${t("mg_secrets")}
            ${helpDot(t("mg_secrets_help"))}</span>
        </label>
        <div id="mg-secret-warn" style="font-size:12px;margin-top:6px;padding:6px 8px;border-radius:6px;background:var(--panel-2);border-left:3px solid var(--warn,#f5a524)">
          Without secrets: agents cannot log in to the new server (different agent token – when moving
          enter the new token below then), and encrypted module data (Proxmox access, API codes) cannot be read there.
          ${info.sql_external ? "<br><b>Attention:</b> the SQL module uses an external database – its connection only moves along with the secrets." : ""}
        </div>
        <div style="font-size:12px;color:var(--subtext);margin-top:6px">
          ${t("mg_est_size")}: <b id="mg-size">${mb(info.total_size)}</b> (${t("mg_before_zip")})
        </div>
        <button class="btn-primary" id="mg-export" style="margin-top:10px">
          ⬇ ${t("mg_export")}
        </button>
        <span id="mg-export-msg" style="margin-left:10px;font-size:12px;color:var(--subtext)"></span>
      </div>

      <h3 style="margin:18px 0 4px;font-size:14px">${t("mg_import_title")}</h3>
      <div style="background:var(--panel-2);border-left:3px solid var(--warn,#f5a524);
                  border-radius:6px;padding:10px;font-size:13px;margin-bottom:10px">
        ${t("mg_import_warn")}
      </div>
      <label style="display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 0;cursor:pointer">
        <input type="checkbox" id="mg-in-secrets" />
        <span>${t("mg_in_secrets")}</span>
      </label>
      <label style="display:flex;gap:8px;align-items:center;font-size:13px;padding:3px 0;cursor:pointer">
        <input type="checkbox" id="mg-in-backup" checked />
        <span>${t("mg_in_backup")}</span>
      </label>
      <div style="display:flex;gap:8px;align-items:center;margin-top:10px">
        <button class="btn" id="mg-pick">📂 ${t("mg_pick")}</button>
        <span id="mg-file" style="font-size:12px;color:var(--subtext)">${t("mg_no_file")}</span>
      </div>
      <div id="mg-bar-box" style="display:none;height:6px;border-radius:3px;background:var(--panel-2);margin-top:10px">
        <div id="mg-bar" style="height:100%;width:0%;background:var(--accent);border-radius:3px"></div>
      </div>
      <button class="btn-primary btn-danger" id="mg-import" disabled
              style="margin-top:10px">
        ⚠ ${t("mg_overwrite")}
      </button>
      <div id="mg-import-msg" style="font-size:12px;color:var(--subtext);margin-top:8px;white-space:pre-wrap"></div>
      <input type="file" id="mg-input" accept=".zip" hidden />

      <h3 style="margin:22px 0 4px;font-size:14px">🚚 Move agents to the new server</h3>
      <p style="color:var(--subtext);font-size:13px;margin:0 0 8px">
        Run on the <b>old</b> server after the migration has been installed on the new one. Every agent gets the
        address of the new server, restarts and registers there with the same device ID – <b>without an agent update beforehand</b>.
        Offline agents follow automatically as soon as they are online again (as long as this server is running).
      </p>
      <div id="mg-rd" style="border:1px solid var(--border);border-radius:8px;padding:10px">Lade …</div>
    </div>`;
  drawRedirect(host.querySelector("#mg-rd"));

  // --- Export ---------------------------------------------------------
  const opts = () => ({
    recordings: host.querySelector("#mg-rec").checked,
    media: host.querySelector("#mg-media").checked,
    branding: host.querySelector("#mg-brand").checked,
    secrets: host.querySelector("#mg-secrets").checked,
    modules: host.querySelector("#mg-modules").checked,
    storage: host.querySelector("#mg-storage").checked,
  });

  // Adjust the estimated size to the selection.
  const recalc = () => {
    const o = opts();
    let total = info.database.size;
    if (o.recordings) total += d.recordings?.size || 0;
    if (o.media) total += d.media_files?.size || 0;
    if (o.branding) total += d.branding?.size || 0;
    if (o.modules) total += d.module_data?.size || 0;
    if (o.storage) total += d.storage?.size || 0;
    host.querySelector("#mg-size").textContent = mb(total);
    host.querySelector("#mg-secret-warn").style.display = o.secrets ? "none" : "";
  };
  ["#mg-rec", "#mg-media", "#mg-brand", "#mg-modules", "#mg-storage", "#mg-secrets"].forEach((id) =>
    host.querySelector(id).addEventListener("change", recalc));
  recalc();

  host.querySelector("#mg-export").addEventListener("click", () => {
    const msg = host.querySelector("#mg-export-msg");
    msg.textContent = t("mg_building");
    // The server only builds the archive when it is fetched; with many recordings
    // that takes a while. Therefore a simple link instead of fetch:
    // the browser then shows the progress itself.
    window.location.href = api.migrateExportUrl(opts());
    setTimeout(() => { msg.textContent = ""; }, 20000);
  });

  // --- Import ---------------------------------------------------------
  const fileIn = host.querySelector("#mg-input");
  const importBtn = host.querySelector("#mg-import");
  let chosen = null;

  host.querySelector("#mg-pick").addEventListener("click", () => fileIn.click());
  fileIn.addEventListener("change", () => {
    chosen = fileIn.files[0] || null;
    host.querySelector("#mg-file").textContent = chosen
      ? `${chosen.name} (${mb(chosen.size)})` : t("mg_no_file");
    importBtn.disabled = !chosen;
  });

  importBtn.addEventListener("click", async () => {
    if (!chosen) return;
    const sure = await uiConfirm(
      t("mg_overwrite_q"),
      { description: t("mg_overwrite_desc"),
        okText: t("mg_overwrite_ok"), danger: true });
    if (!sure) return;

    const msg = host.querySelector("#mg-import-msg");
    const box = host.querySelector("#mg-bar-box");
    const bar = host.querySelector("#mg-bar");
    importBtn.disabled = true;
    box.style.display = "";
    msg.textContent = t("mg_uploading");
    try {
      const r = await api.migrateImport(chosen, {
        secrets: host.querySelector("#mg-in-secrets").checked,
        backup: host.querySelector("#mg-in-backup").checked,
      }, (p) => { bar.style.width = (p * 100).toFixed(0) + "%"; });
      const m = r.manifest || {};
      msg.textContent =
        t("mg_done", { list: (r.restored || []).join(", ") }) + "\n"
        + t("mg_source", { date: m.created_iso || "?", version: m.version || "?" }) + "\n"
        + (r.backup ? t("mg_backup_at", { path: r.backup }) + "\n" : "")
        + t("mg_restart_note");
      window.notify?.(t("mg_applied"), "success", 12000);
    } catch (e) {
      msg.textContent = t("mg_failed") + ": " + e.message;
      importBtn.disabled = false;
    }
  });
}


// Server move: send agents to the new backend (backend: source_routes.py)
async function drawRedirect(box) {
  let st;
  try { st = await api.migrateRedirectState(); } catch (e) { box.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; return; }
  box.innerHTML = st.active ? `
      <div style="font-size:13px;margin-bottom:8px">✅ <b>Move active</b> → <code>${esc(st.target)}</code>${st.has_token ? " (with new agent token)" : ""}</div>
      <div style="font-size:12px;color:var(--subtext);margin-bottom:8px">Still connected here: <b>${st.agents_online}</b> of ${st.agents_total} agents.
        Moved agents disappear here and appear on the new server. Agents that still report here are forwarded automatically.</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" id="rd-refresh">⟳ Refresh</button>
        <button class="btn btn-danger" id="rd-stop">End move</button></div>`
    : `
      <div class="form-row"><label>Address of the new server</label>
        <input type="text" id="rd-url" placeholder="https://rmm-new.company.com or http://10.0.0.20:4000"></div>
      <div class="form-row"><label>Agent token of the new server <span style="color:var(--subtext)">(only needed if the secrets were NOT taken along)</span></label>
        <input type="text" id="rd-token" placeholder="leave empty = same token" autocomplete="off"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <button class="btn" id="rd-test">Test connection</button>
        <button class="btn-primary" id="rd-go">🚚 Move all agents (${st.agents_online} online, ${st.agents_total - st.agents_online} offline)</button>
        <span id="rd-msg" style="font-size:12px;color:var(--subtext)"></span></div>`;
  const msg = (t2, bad) => { const m = box.querySelector("#rd-msg"); if (m) { m.textContent = t2; m.style.color = bad ? "var(--danger)" : "var(--subtext)"; } };
  box.querySelector("#rd-refresh")?.addEventListener("click", () => drawRedirect(box));
  box.querySelector("#rd-stop")?.addEventListener("click", async () => {
    if (!(await uiConfirm("End the move?", { description: "Agents that still report here then stay here. Agents that already moved stay on the new server.", okText: "End" }))) return;
    await api.migrateRedirectStop(); drawRedirect(box);
  });
  box.querySelector("#rd-test")?.addEventListener("click", async () => {
    msg("Testing …");
    try { const r = await api.migrateRedirectTest(box.querySelector("#rd-url").value); msg((r.ok ? "✅ " : "❌ ") + r.detail, !r.ok); }
    catch (e) { msg("❌ " + e.message, true); }
  });
  box.querySelector("#rd-go")?.addEventListener("click", async () => {
    const url = box.querySelector("#rd-url").value.trim();
    if (!url) { msg("Please enter the address of the new server.", true); return; }
    if (!(await uiConfirm(`Move all agents to ${url}?`, {
      description: "Every agent restarts briefly and then connects to the new server. Check first: is the migration "
        + "installed there and can the devices reach the new address?", okText: "Move", danger: true }))) return;
    msg("Starting move …");
    try {
      const r = await api.migrateRedirectStart(url, box.querySelector("#rd-token").value.trim());
      window.notify?.(`Move started: ${r.triggered} agent(s) now, ${r.offline} follow on the next connect`, "success", 9000);
      drawRedirect(box);
    } catch (e) { msg("❌ " + e.message, true); }
  });
}


// ---------------------------------------------------------------
// Diagnose / Wartungsmodus
//
// Purpose: when the backend or agents crash "after a short time", the
// cause is almost never in the error message. It is in the curve before it -
// memory that keeps growing; file descriptors that do not come back;
// background loops that die silently. The maintenance mode records exactly
// that, on both sides and on a common timeline.
//
// The ring buffer ALWAYS runs along, only writing it out depends on the switch.
// So when it is switched on the last minutes are already included.
// ---------------------------------------------------------------
function renderDiagnostics(host) {
  host.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:12px">
      <div id="dg-state" style="border:1px solid var(--border);border-radius:9px;padding:12px"></div>

      <div style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
        <label style="font-size:12px;color:var(--subtext)">Duration
          <select id="dg-min" style="display:block;margin-top:4px">
            <option value="60">1 hour</option>
            <option value="120" selected>2 hours</option>
            <option value="480">8 hours</option>
            <option value="1440">24 hours</option>
            <option value="0">Until switched off</option>
          </select>
        </label>
        <label style="font-size:12px;color:var(--subtext);flex:1;min-width:200px">Reason (written to the log)
          <input id="dg-reason" type="text" placeholder="e.g. crash after approx. 10 min"
                 style="display:block;width:100%;margin-top:4px">
        </label>
        <label style="font-size:12px;display:flex;align-items:center;gap:6px;padding-bottom:6px">
          <input type="checkbox" id="dg-agents" checked> Record agents too
        </label>
        <button class="btn-primary" id="dg-toggle">Switch on</button>
        <button class="btn" id="dg-bundle">⬇️ Diagnosepaket</button>
        <button class="btn" id="dg-clear">🗑️ Clear logs</button>
      </div>

      <div id="dg-errors" style="border:1px solid var(--border);border-radius:9px;padding:10px"></div>
      <div id="dg-metrics" style="border:1px solid var(--border);border-radius:9px;padding:10px"></div>

      <div style="display:flex;align-items:center;gap:8px">
        <b style="font-size:13px">Live output</b>
        <label style="font-size:12px;display:flex;align-items:center;gap:5px;margin-left:auto">
          <input type="checkbox" id="dg-follow" checked> follow
        </label>
        <button class="btn" id="dg-refresh">⟳</button>
      </div>
      <pre id="dg-log" style="flex:1;min-height:280px;max-height:46vh;overflow:auto;margin:0;
        background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:10px;
        font-family:ui-monospace,monospace;font-size:11.5px;white-space:pre-wrap"></pre>
    </div>`;

  const $ = (id) => host.querySelector(id);
  let active = false;
  let timer = null;

  function fmtBytes(n) {
    n = Number(n) || 0;
    const u = ["B", "KB", "MB", "GB"];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
  }

  async function loadState() {
    let st;
    try { st = await api.diagStatus(); }
    catch (e) {
      $("#dg-state").innerHTML = `<span style="color:var(--danger,#ff4d6d)">${esc(e.message)}</span>`;
      return;
    }
    active = !!st.active;
    $("#dg-toggle").textContent = active ? "Switch off" : "Switch on";
    $("#dg-agents").checked = st.agents_included !== false;

    const c = st.counters || {};
    $("#dg-state").innerHTML = `
      <div style="display:flex;align-items:center;gap:9px;flex-wrap:wrap">
        <span style="font-size:15px">${active ? "🟢" : "⚪"}</span>
        <b>${active ? "Maintenance mode running" : "Maintenance mode off"}</b>
        ${active && st.until ? `<span style="color:var(--subtext);font-size:12px">
          until ${new Date(st.until).toLocaleString()}</span>` : ""}
        <span style="margin-left:auto;font-size:12px;color:var(--subtext)">
          Errors: <b>${c.errors || 0}</b> · Warnings: <b>${c.warnings || 0}</b>
          · Agentenfehler: <b>${c.agent_errors || 0}</b>
        </span>
      </div>
      <div style="margin-top:7px;font-size:12px;padding:6px 9px;border-radius:7px;
           background:${(st.loop_dumps || 0) > 0 ? "#ff4d6d18" : "var(--panel-2)"}">
        Event loop: longest block <b>${(st.loop_worst_s ?? 0).toFixed
          ? st.loop_worst_s.toFixed(1) : st.loop_worst_s || 0}s</b>
        · Stack dumps: <b>${st.loop_dumps || 0}</b>
        ${(st.loop_dumps || 0) > 0
          ? `<span style="color:var(--danger,#ff4d6d)"> – see
             backend-blockaden.log in the diagnostics package, it contains the
             blocking line.</span>`
          : `<span style="color:var(--subtext)"> – everything smooth.</span>`}
      </div>
      <div style="font-size:11.5px;color:var(--subtext);margin-top:6px">
        Directory: ${esc(st.dir || "")}
        ${(st.files || []).length
          ? "· " + st.files.map((f) => `${esc(f.name)} (${fmtBytes(f.size)})`).join(" · ")
          : "· no files yet"}
      </div>`;

    renderMetrics(st.samples || []);
    renderErrors(st.error_codes || {});
  }

  // Errors by code. That is the view you need first:
  // one look tells WHICH kind of error occurs and how often - without
  // having to read through hundreds of log lines first.
  function renderErrors(summary) {
    const box = $("#dg-errors");
    const counters = summary.counters || {};
    const codes = Object.entries(counters);
    if (!codes.length) {
      box.innerHTML = `<span style="color:var(--online,#3ecf8e);font-size:12.5px">
        ✓ No errors reported.</span>`;
      return;
    }
    const rows = codes.map(([code, n]) => {
      const last = (summary.recent || []).filter((r) => r.code === code).pop();
      return `<tr>
        <td style="padding:2px 10px 2px 0;font-family:ui-monospace,monospace">
          <b>${esc(code)}</b></td>
        <td style="padding:2px 10px 2px 0;text-align:right">${n}×</td>
        <td style="padding:2px 0;color:var(--subtext)">
          ${esc(last ? (last.doing || "") + (last.error ? " – " + last.error : "") : "")}
        </td></tr>`;
    }).join("");
    box.innerHTML = `
      <div style="font-size:12px;color:var(--subtext);margin-bottom:5px">
        Errors by code (${summary.total || 0} in total) – you can search for the code
        in the log and in <code>docker logs</code>.
      </div>
      <table style="font-size:12px;border-collapse:collapse;width:100%">${rows}</table>`;
  }

  // The measured values are the actual tool: a curve that keeps
  // rising and never comes back shows the leak more clearly than any
  // stack trace. Therefore start and end side by side here.
  function renderMetrics(samples) {
    const box = $("#dg-metrics");
    if (!samples.length) {
      box.innerHTML = `<span style="color:var(--subtext);font-size:12px">
        No measuring points yet – the first one comes after a few seconds.</span>`;
      return;
    }
    const first = samples[0];
    const last = samples[samples.length - 1];
    const keys = [
      ["rss_mb", "Memory (MB)"], ["fds", "File descriptors"],
      ["threads", "Threads"], ["tasks", "asyncio tasks"],
      ["conns", "Sockets"], ["agents", "Agents"],
      ["pending", "open requests"], ["tunnels", "VPN tunnels"],
      ["inflight", "requests in progress"], ["lag_max", "largest loop delay (s)"],
    ];
    const rows = keys.filter(([k]) => last[k] !== undefined).map(([k, label]) => {
      const a = Number(first[k] ?? 0), b = Number(last[k] ?? 0);
      const grow = b - a;
      // Clearly mark what grows - that is the hint at a leak.
      const color = grow > 0 && a > 0 && b > a * 1.5
        ? "var(--danger,#ff4d6d)" : grow > 0 ? "var(--warn,#f5a524)" : "var(--subtext)";
      return `<tr>
        <td style="padding:2px 10px 2px 0">${label}</td>
        <td style="padding:2px 10px 2px 0;text-align:right">${a}</td>
        <td style="padding:2px 10px 2px 0;text-align:right"><b>${b}</b></td>
        <td style="padding:2px 0;text-align:right;color:${color}">
          ${grow > 0 ? "+" : ""}${grow}</td></tr>`;
    }).join("");
    box.innerHTML = `
      <div style="font-size:12px;color:var(--subtext);margin-bottom:5px">
        History over ${Math.round((last.t - first.t) / 60000)} minutes
        (${samples.length} measuring points) – values that keep rising point to a leak.
      </div>
      <table style="font-size:12px;border-collapse:collapse">
        <tr style="color:var(--subtext)"><td></td><td style="text-align:right">Start</td>
        <td style="text-align:right">now</td><td style="text-align:right">Δ</td></tr>
        ${rows}
      </table>`;
  }

  async function loadLog() {
    try {
      const text = await api.diagTail(400);
      const pre = $("#dg-log");
      const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 40;
      pre.textContent = text || "(nothing yet)";
      if ($("#dg-follow").checked && atBottom) pre.scrollTop = pre.scrollHeight;
    } catch { /* fetching the log must not disturb the view */ }
  }

  $("#dg-toggle").addEventListener("click", async () => {
    $("#dg-toggle").disabled = true;
    try {
      if (active) await api.diagDisable();
      else await api.diagEnable(parseInt($("#dg-min").value, 10) || 0,
                                $("#dg-reason").value, $("#dg-agents").checked);
      await loadState();
    } catch (e) {
      window.notify?.(e.message, "error");
    } finally { $("#dg-toggle").disabled = false; }
  });

  $("#dg-bundle").addEventListener("click", async () => {
    // Via fetch instead of a direct link because the download needs the auth header.
    try {
      const res = await fetch(api.diagBundleUrl(), {
        headers: { Authorization: `Bearer ${getToken() || ""}` },
      });
      if (!res.ok) throw new Error(`Error ${res.status}`);
      const blob = await res.blob();
      const _u = URL.createObjectURL(blob);
      saveUrlAs(_u, `rmm-diagnose-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.zip`);
      setTimeout(() => URL.revokeObjectURL(_u), 60000);
    } catch (e) {
      window.notify?.("Download failed: " + e.message, "error");
    }
  });

  $("#dg-clear").addEventListener("click", async () => {
    if (!(await uiConfirm("Delete all diagnostic logs?",
      { description: "Packages that were already downloaded are kept." }))) return;
    try { await api.diagClear(); await loadState(); await loadLog(); }
    catch (e) { window.notify?.(e.message, "error"); }
  });

  $("#dg-refresh").addEventListener("click", () => { loadState(); loadLog(); });

  loadState();
  loadLog();
  timer = setInterval(() => { loadState(); loadLog(); }, 5000);
  return () => clearInterval(timer);
}
