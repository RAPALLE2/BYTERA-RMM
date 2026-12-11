// backup.js (module "backup") - backup & snapshots in Proxmox style
// ----------------------------------------------------------------
// Tabs: backups | snapshots (per client) | backup jobs | storage (admin)

import { moduleRequest } from "/js/app/modules.js";
import { state } from "/js/app/state.js";
import { esc, uiConfirm, uiModal } from "/js/app/utils.js";
import { t } from "/js/app/i18n.js";
import { displayName, osIcon } from "/js/app/deviceicons.js";

const COMP = { none: "None", fast: "Fast (like LZO)", good: "Good (like GZIP)", zstd: "Fast & good (ZSTD)" };
const ROUTE = { direct: "Directly from the client", backend: "To the backend", via_backend: "Via the backend" };
const ROUTES_FOR = { backend: ["backend"], smb: ["direct", "via_backend"], sftp: ["direct", "via_backend"],
                     ftp: ["via_backend"], pbs: ["direct"] };
const TYPE = { backend: "Backend (local)", smb: "SMB / CIFS", sftp: "SFTP", ftp: "FTP / FTPS", pbs: "Proxmox Backup Server" };
const KEEP = [["keep_last", "Last"], ["keep_hourly", "Hourly"], ["keep_daily", "Daily"],
              ["keep_weekly", "Weekly"], ["keep_monthly", "Monthly"], ["keep_yearly", "Yearly"]];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const fmtSize = (n) => (n == null ? "" : n > 1073741824 ? `${(n / 1073741824).toFixed(2)} GB`
  : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString() : "");
const clientName = (id) => { const c = (state.clients || []).find((x) => x.id === id); return c ? displayName(c) : id; };

// All dialogs use the core dialog (same look as every other module).
function modal(title, html, { width = 560 } = {}) {
  return uiModal(title, html, { width });
}
const foot = (okId, okText) => `<div class="ui-modal-foot"><button class="btn" data-cancel>${esc(t("cancel"))}</button>
  <button class="btn-primary" id="${okId}">${okText}</button></div>`;

function scheduleText(s) {
  if (!s || s.type === "manual") return "manual";
  if (s.type === "hourly") return `every ${s.every || 1} h`;
  if (s.type === "daily") return `daily ${s.time || "02:00"}`;
  return `${(s.days || []).map((d) => DAYS[d - 1]).join(",")} ${s.time || ""}`;
}

export function renderBackup(body, win) {
  let tab = win.props?.tab || "backups";
  let cid = win.props?.clientId || "";
  let storages = [];
  let isAdmin = false;

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%;background:var(--panel)">
      <div class="tab-bar" style="padding:8px 12px;border-bottom:1px solid var(--border)">
        <button class="tab-btn" data-tab="backups">💾 Backups</button>
        <button class="tab-btn" data-tab="snapshots">📸 Snapshots</button>
        <button class="tab-btn" data-tab="jobs">🗓️ Backup-Jobs</button>
        <button class="tab-btn" data-tab="storage">🗄️ Storage</button>
        <span style="flex:1"></span>
        <select id="bk-client" style="min-width:220px"></select>
      </div>
      <div id="bk-main" style="flex:1;overflow:auto;padding:12px 14px"></div>
    </div>`;
  const main = body.querySelector("#bk-main");
  const sel = body.querySelector("#bk-client");

  function drawClientSel() {
    const list = [...(state.clients || [])].sort((a, b) => displayName(a).localeCompare(displayName(b)));
    if (!cid && list.length) cid = list[0].id;
    sel.innerHTML = list.map((c) => `<option value="${esc(c.id)}" ${c.id === cid ? "selected" : ""}>
      ${osIcon(c)} ${esc(displayName(c))}${c.online ? "" : " (offline)"}</option>`).join("");
    sel.style.display = ["backups", "snapshots"].includes(tab) ? "" : "none";
  }
  sel.addEventListener("change", () => { cid = sel.value; render(); });
  body.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.tab; render(); }));

  async function loadStorages() {
    try { storages = await moduleRequest("/api/backup/storages"); isAdmin = true; }
    catch { storages = []; isAdmin = false; }
  }

  function render() {
    body.querySelectorAll("[data-tab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tab);
      if (["jobs", "storage"].includes(b.dataset.tab)) b.style.display = isAdmin ? "" : "none";
    });
    drawClientSel();
    ({ backups: renderBackups, snapshots: renderSnapshots, jobs: renderJobs, storage: renderStorage })[tab]();
  }

  // ================================================================ BACKUPS
  async function renderBackups() {
    if (!cid) { main.innerHTML = `<p style="color:var(--subtext)">No clients available.</p>`; return; }
    main.innerHTML = `<p style="color:var(--subtext)">Lade Backups …</p>`;
    let d;
    try { d = await moduleRequest(`/api/backup/clients/${cid}/backups`); }
    catch (e) { main.innerHTML = `<div class="form-error">${esc(e.message)}</div>`; return; }
    const usedStorages = [...new Set(d.backups.filter((b) => b.engine !== "pve").map((b) => b.storage))];
    main.innerHTML = `
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap">
        <button class="btn-primary" id="bk-now">💾 Back up now</button>
        ${usedStorages.map((s) => `<button class="btn" data-refresh="${esc(s)}" title="Read the list from the storage target again (the client must be online)">⟳ ${esc(s)}</button>`).join("")}
        <span style="flex:1"></span>
        ${d.pve ? `<span style="font-size:12px;color:var(--subtext)">🟧 Proxmox ${d.pve.type === "qemu" ? "VM" : "LXC"} ${esc(String(d.pve.vmid))} on ${esc(d.pve.node)}</span>` : ""}
      </div>
      ${d.pve_error ? `<div class="form-error">Proxmox: ${esc(d.pve_error)}</div>` : ""}
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="text-align:left;color:var(--subtext);font-size:12px">
          <th>Time</th><th>Name / notes</th><th>Kind</th><th>Target</th><th>Size</th><th></th><th></th></tr></thead>
        <tbody>${d.backups.map((b, i) => `
          <tr style="border-top:1px solid var(--border)">
            <td style="padding:6px 4px;white-space:nowrap">${esc(fmtTime(b.time))}</td>
            <td>${esc(b.name || b.notes || "")}${b.notes && b.name && b.notes !== b.name ? `<div style="font-size:11px;color:var(--subtext)">${esc(b.notes)}</div>` : ""}</td>
            <td>${b.engine === "pve" ? "vzdump" : b.mode === "image" ? "💽 Image" : "📁 Folder"}</td>
            <td style="font-size:12px">${esc(b.storage_label || b.storage)}</td>
            <td style="white-space:nowrap">${esc(fmtSize(b.size))}</td>
            <td>${b.protected ? "🔒" : ""}</td>
            <td style="white-space:nowrap;text-align:right">
              <button class="btn btn-sm" data-restore="${i}">↩ Restore</button>
              ${b.engine === "restic" && b.mode !== "image" ? `<button class="btn btn-sm" data-browse="${i}" title="View files">📂</button>` : ""}
              <button class="btn btn-sm" data-edit="${i}" title="Name / notes">✏️</button>
              <button class="btn btn-sm" data-protect="${i}" title="${b.protected ? "Remove protection" : "Protect (never deleted by the retention)"}">${b.protected ? "🔓" : "🔒"}</button>
              <button class="btn btn-sm btn-danger" data-del="${i}" title="Delete">✕</button>
            </td></tr>`).join("") || `<tr><td colspan="7" style="color:var(--subtext);padding:10px 4px">No backups yet.</td></tr>`}
        </tbody></table>`;

    main.querySelector("#bk-now").addEventListener("click", () => backupNowDialog(d));
    main.querySelectorAll("[data-refresh]").forEach((b) => b.addEventListener("click", async () => {
      try {
        const r = await moduleRequest(`/api/backup/clients/${cid}/refresh`, { method: "POST", noJob: true,
          body: JSON.stringify({ storage: b.dataset.refresh }) });
        window.notify?.(`${r.count} backup(s) read`, "success"); renderBackups();
      } catch (e) { window.notify?.(e.message, "error"); }
    }));
    const pick = (el, k) => d.backups[+el.dataset[k]];
    main.querySelectorAll("[data-restore]").forEach((b) => b.addEventListener("click", () => restoreDialog(pick(b, "restore"), d)));
    main.querySelectorAll("[data-browse]").forEach((b) => b.addEventListener("click", () => browseDialog(pick(b, "browse"), d)));
    main.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => editMetaDialog(pick(b, "edit"))));
    main.querySelectorAll("[data-protect]").forEach((b) => b.addEventListener("click", async () => {
      const it = pick(b, "protect");
      try {
        await moduleRequest(`/api/backup/clients/${cid}/backups`, { method: "PATCH", noJob: true,
          body: JSON.stringify({ storage: it.storage, id: it.id, protected: !it.protected }) });
        renderBackups();
      } catch (e) { window.notify?.(e.message, "error"); }
    }));
    main.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      const it = pick(b, "del");
      if (!(await uiConfirm(`Permanently delete the backup from ${fmtTime(it.time)}?`, { danger: true }))) return;
      try {
        await moduleRequest(`/api/backup/clients/${cid}/backups/delete`, { method: "POST", noJob: true,
          body: JSON.stringify({ storage: it.storage, id: it.id }) });
        window.notify?.("Backup deleted", "success"); renderBackups();
      } catch (e) { window.notify?.(e.message, "error"); }
    }));
  }

  function storageOptions(selected) {
    return storages.filter((s) => s.enabled !== false).map((s) =>
      `<option value="${esc(s.id)}" ${s.id === selected ? "selected" : ""}>${esc(s.label || s.id)} (${esc(TYPE[s.type] || s.type)})</option>`).join("");
  }
  function routeOptions(sid, selected) {
    const st = storages.find((s) => s.id === sid);
    return (ROUTES_FOR[st?.type] || []).map((r) =>
      `<option value="${r}" ${r === selected ? "selected" : ""}>${ROUTE[r]}</option>`).join("");
  }
  const compOptions = (v = "zstd") => Object.entries(COMP).map(([k, l]) =>
    `<option value="${k}" ${k === v ? "selected" : ""}>${l}</option>`).join("");

  function backupNowDialog(d) {
    const m = modal("💾 Back up now", `
      ${d.pve ? `<div class="form-row"><label>Method</label><select id="bn-engine" style="width:100%">
        <option value="agent">BYTERA agent (folder/image)</option>
        <option value="pve">Proxmox vzdump (whole ${d.pve.type === "qemu" ? "VM" : "LXC"})</option></select></div>` : ""}
      <div data-agent>
        ${isAdmin ? "" : `<p style="font-size:12px;color:var(--warn)">Only an admin can manage storage targets.</p>`}
        <div style="display:flex;gap:8px"><div class="form-row" style="flex:1"><label>Storage</label><select id="bn-storage" style="width:100%">${storageOptions("local")}</select></div>
        <div class="form-row" style="flex:1"><label>Way</label><select id="bn-route" style="width:100%"></select></div></div>
        <div style="display:flex;gap:8px"><div class="form-row" style="flex:1"><label>Mode</label><select id="bn-mode" style="width:100%">
          <option value="files">📁 Folders/files</option><option value="image">💽 Image (whole disk)</option></select></div>
        <div class="form-row" style="flex:1"><label>Compression</label><select id="bn-comp" style="width:100%">${compOptions()}</select></div></div>
        <div class="form-row" data-files><label>Folders (one line per folder; empty = default: user profiles or /etc /home /root)</label>
          <textarea id="bn-paths" rows="3" style="width:100%"></textarea></div>
        <div class="form-row" data-files><label>Exclusions (patterns, one line per pattern)</label><textarea id="bn-ex" rows="2" style="width:100%" placeholder="*.tmp&#10;**/node_modules"></textarea></div>
        <div class="form-row" data-image style="display:none"><label>Disk (Linux only, empty = system disk; Windows: always C: via VSS)</label><input id="bn-dev" placeholder="/dev/sda" style="width:100%"></div>
      </div>
      <div data-pve style="display:none">
        <div class="form-row"><label>Proxmox-Storage</label><select id="bn-pvest" style="width:100%">${(d.pve_storages || []).map((s) => `<option>${esc(s)}</option>`).join("")}</select></div>
        <div style="display:flex;gap:8px"><div class="form-row" style="flex:1"><label>Mode</label><select id="bn-pvemode" style="width:100%"><option value="snapshot">Snapshot</option><option value="suspend">Suspend</option><option value="stop">Stop</option></select></div>
        <div class="form-row" style="flex:1"><label>Compression</label><select id="bn-pvecomp" style="width:100%">${compOptions()}</select></div></div>
      </div>
      <div class="form-row"><label>Name</label><input id="bn-name" style="width:100%" placeholder="e.g. before update"></div>
      ${foot("bn-go", "Back up")}`);
    const $ = (s) => m.el.querySelector(s);
    const syncRoute = () => { $("#bn-route").innerHTML = routeOptions($("#bn-storage").value); };
    syncRoute();
    $("#bn-storage").addEventListener("change", syncRoute);
    $("#bn-mode").addEventListener("change", () => {
      const img = $("#bn-mode").value === "image";
      m.el.querySelectorAll("[data-files]").forEach((e) => { e.style.display = img ? "none" : ""; });
      m.el.querySelector("[data-image]").style.display = img ? "" : "none";
    });
    $("#bn-engine")?.addEventListener("change", () => {
      const pve = $("#bn-engine").value === "pve";
      m.el.querySelector("[data-agent]").style.display = pve ? "none" : "";
      m.el.querySelector("[data-pve]").style.display = pve ? "" : "none";
    });
    $("#bn-go").addEventListener("click", async () => {
      const pve = $("#bn-engine")?.value === "pve";
      const lines = (id) => $(id).value.split("\n").map((x) => x.trim()).filter(Boolean);
      const payload = pve
        ? { engine: "pve", pve_storage: $("#bn-pvest").value, pve_mode: $("#bn-pvemode").value,
            compression: $("#bn-pvecomp").value, name: $("#bn-name").value }
        : { engine: "agent", storage: $("#bn-storage").value, route: $("#bn-route").value,
            mode: $("#bn-mode").value, paths: lines("#bn-paths"), excludes: lines("#bn-ex"),
            image_device: $("#bn-dev").value.trim(), compression: $("#bn-comp").value, name: $("#bn-name").value };
      m.close();
      try {
        await moduleRequest(`/api/backup/clients/${cid}/backup`, { method: "POST", body: JSON.stringify(payload) });
        window.notify?.("Backup finished", "success");
      } catch (e) { window.notify?.(e.message, "error"); }
      renderBackups();
    });
  }

  function restoreDialog(b, d, include = []) {
    const isPve = b.engine === "pve";
    const isImg = b.mode === "image";
    const clients = [...(state.clients || [])];
    const m = modal("↩ Restore", `
      <p style="font-size:12px;color:var(--subtext)">Backup from <b>${esc(fmtTime(b.time))}</b> ${esc(b.name || "")}</p>
      ${isPve ? `
        <div class="form-row"><label>Target VMID (empty = ${esc(String(d.pve.vmid))}, overwrites - the guest must be stopped)</label>
          <input id="rs-vmid" type="number" style="width:100%"></div>
        <label style="font-size:13px"><input type="checkbox" id="rs-start"> Start after restoring</label>`
      : `
        <div class="form-row"><label>Auf Client</label><select id="rs-client" style="width:100%">
          ${clients.map((c) => `<option value="${esc(c.id)}" ${c.id === cid ? "selected" : ""}>${osIcon(c)} ${esc(displayName(c))}</option>`).join("")}</select></div>
        ${isImg ? `
          <div class="form-row"><label>Target (file, e.g. D:\\restore\\c.img or /mnt/x/disk.img)</label><input id="rs-img" style="width:100%"></div>
          <label style="font-size:13px"><input type="checkbox" id="rs-dev"> Write directly to a disk (Linux only, target e.g. /dev/sdb - must NOT be mounted!)</label>
          <p style="font-size:11px;color:var(--subtext)">A complete system image is typically restored for a bare-metal restore from a rescue system.</p>`
        : `
          <div class="form-row"><label>Where to?</label><select id="rs-target" style="width:100%">
            <option value="original">To the original location (overwrites existing files)</option>
            <option value="path">Into a folder</option></select></div>
          <div class="form-row" id="rs-pathrow" style="display:none"><label>Target folder</label><input id="rs-path" style="width:100%"></div>
          ${include.length ? `<p style="font-size:12px">Selected only: <code>${include.map(esc).join("</code>, <code>")}</code></p>` : ""}`}`}
      ${foot("rs-go", "Restore")}`);
    const $ = (s) => m.el.querySelector(s);
    $("#rs-target")?.addEventListener("change", () => { $("#rs-pathrow").style.display = $("#rs-target").value === "path" ? "" : "none"; });
    $("#rs-go").addEventListener("click", async () => {
      if (!(await uiConfirm("Start the restore now? Existing data at the target can be overwritten.", { danger: true }))) return;
      const payload = { storage: b.storage, id: b.id, include };
      if (isPve) { payload.pve_vmid = $("#rs-vmid").value ? +$("#rs-vmid").value : null; payload.pve_start = $("#rs-start").checked; }
      else {
        payload.target_client = $("#rs-client").value;
        if (isImg) { payload.image_dest = $("#rs-img").value.trim(); payload.image_to_device = $("#rs-dev").checked; }
        else { payload.target = $("#rs-target").value; payload.path = $("#rs-path").value.trim(); }
      }
      m.close();
      try {
        await moduleRequest(`/api/backup/clients/${cid}/restore`, { method: "POST", body: JSON.stringify(payload) });
        window.notify?.("Restore finished", "success");
      } catch (e) { window.notify?.(e.message, "error"); }
    });
  }

  function browseDialog(b, d) {
    const m = modal(`📂 Files -${esc(fmtTime(b.time))}`, `<div id="br-path" style="font-family:monospace;font-size:12px;margin-bottom:6px"></div>
      <div id="br-list" style="max-height:52vh;overflow:auto;font-size:13px"></div>
      <div class="ui-modal-foot"><span id="br-count" style="flex:1;font-size:12px;color:var(--subtext)"></span>
      <button class="btn" data-cancel>${esc(t("cancel"))}</button><button class="btn-primary" id="br-go" disabled>↩ Restore selection</button></div>`, { width: 680 });
    const chosen = new Set();
    const $ = (s) => m.el.querySelector(s);
    async function go(path) {
      $("#br-path").textContent = path;
      $("#br-list").innerHTML = "Lade …";
      try {
        const r = await moduleRequest(`/api/backup/clients/${cid}/ls?storage=${encodeURIComponent(b.storage)}&id=${encodeURIComponent(b.id)}&path=${encodeURIComponent(path)}`);
        const up = path !== "/" ? `<div style="padding:3px 0;cursor:pointer" data-go="${esc(path.replace(/\/[^/]*\/?$/, "") || "/")}">⬆ ..</div>` : "";
        $("#br-list").innerHTML = up + r.entries.map((e) => `
          <div style="display:flex;gap:6px;align-items:center;padding:3px 0;border-bottom:1px solid var(--border)">
            <input type="checkbox" data-pick="${esc(e.path)}" ${chosen.has(e.path) ? "checked" : ""}>
            <span style="flex:1;cursor:${e.type === "dir" ? "pointer" : "default"}" ${e.type === "dir" ? `data-go="${esc(e.path)}"` : ""}>${e.type === "dir" ? "📁" : "📄"} ${esc(e.name)}</span>
            <span style="font-size:11px;color:var(--subtext)">${esc(fmtSize(e.size))}</span></div>`).join("");
        m.el.querySelectorAll("[data-go]").forEach((x) => x.addEventListener("click", () => go(x.dataset.go)));
        m.el.querySelectorAll("[data-pick]").forEach((x) => x.addEventListener("change", () => {
          if (x.checked) chosen.add(x.dataset.pick); else chosen.delete(x.dataset.pick);
          $("#br-count").textContent = `${chosen.size} selected`; $("#br-go").disabled = !chosen.size;
        }));
      } catch (e) { $("#br-list").innerHTML = `<div class="form-error">${esc(e.message)}</div>`; }
    }
    $("#br-go").addEventListener("click", () => { m.close(); restoreDialog(b, d, [...chosen]); });
    go((b.paths && b.paths.length === 1) ? b.paths[0] : "/");
  }

  function editMetaDialog(b) {
    const m = modal("✏️ Name & notes", `
      <div class="form-row"><label>Name</label><input id="em-name" style="width:100%" value="${esc(b.name || "")}"></div>
      <div class="form-row"><label>Notes</label><textarea id="em-notes" rows="3" style="width:100%">${esc(b.notes || "")}</textarea></div>
      ${foot("em-go", "Save")}`);
    m.el.querySelector("#em-go").addEventListener("click", async () => {
      try {
        await moduleRequest(`/api/backup/clients/${cid}/backups`, { method: "PATCH", noJob: true,
          body: JSON.stringify({ storage: b.storage, id: b.id, name: m.el.querySelector("#em-name").value,
                                 notes: m.el.querySelector("#em-notes").value }) });
        m.close(); renderBackups();
      } catch (e) { window.notify?.(e.message, "error"); }
    });
  }

  // ================================================================ SNAPSHOTS
  async function renderSnapshots() {
    if (!cid) { main.innerHTML = ""; return; }
    main.innerHTML = `<p style="color:var(--subtext)">Lade Snapshots …</p>`;
    let d;
    try { d = await moduleRequest(`/api/backup/clients/${cid}/snapshots`); }
    catch (e) { main.innerHTML = `<div class="form-error">${esc(e.message)}</div>`; return; }
    const pve = d.kind === "pve";
    const canRollback = pve || d.kind === "zfs" || d.kind === "lvm";
    main.innerHTML = `
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px">
        <button class="btn-primary" id="sn-new">📸 Create snapshot</button>
        <span style="font-size:12px;color:var(--subtext);flex:1">${pve ? `Proxmox snapshots of the ${d.pve.type === "qemu" ? "VM" : "LXC"} ${esc(String(d.pve.vmid))}` : esc(d.info || "")}</span>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="text-align:left;color:var(--subtext);font-size:12px"><th>Name</th><th>Time</th><th>${pve ? "RAM" : "Volume"}</th><th>Notes</th><th></th></tr></thead>
        <tbody>${d.snapshots.map((s, i) => `<tr style="border-top:1px solid var(--border)">
          <td style="padding:6px 4px">${esc(s.name || s.id)}</td><td>${esc(fmtTime(s.time))}</td>
          <td>${pve ? (s.vmstate ? "✓" : "") : esc(s.volume || "")}</td><td style="font-size:12px">${esc(s.notes || "")}</td>
          <td style="text-align:right;white-space:nowrap">
            ${canRollback ? `<button class="btn btn-sm" data-rb="${i}">⏪ Roll back</button>` : ""}
            ${!pve ? `<button class="btn btn-sm" data-rp="${i}" title="Bring back a file/folder from the snapshot">↩ File</button>` : ""}
            <button class="btn btn-sm btn-danger" data-sdel="${i}">✕</button></td></tr>`).join("")
          || `<tr><td colspan="5" style="color:var(--subtext);padding:10px 4px">No snapshots.</td></tr>`}</tbody></table>`;
    const act = async (s, action, extra = {}) => {
      try {
        const r = await moduleRequest(`/api/backup/clients/${cid}/snapshots/action`, { method: "POST", noJob: true,
          body: JSON.stringify({ id: s.id, action, ...extra }) });
        window.notify?.(r.note || "Done", "success"); renderSnapshots();
      } catch (e) { window.notify?.(e.message, "error"); }
    };
    main.querySelector("#sn-new").addEventListener("click", () => {
      const m = modal("📸 Create snapshot", `
        <div class="form-row"><label>Name${pve ? " (letter at the start, a-z 0-9 - _)" : ""}</label><input id="sn-name" style="width:100%" value="before-update"></div>
        ${pve ? `<div class="form-row"><label>Description</label><input id="sn-notes" style="width:100%"></div>
          ${d.pve.type === "qemu" ? `<label style="font-size:13px"><input type="checkbox" id="sn-ram"> Include RAM</label>` : ""}`
        : d.kind === "vss" ? `<div class="form-row"><label>Drive</label><input id="sn-vol" style="width:100%" value="C:"></div>` : ""}
        ${foot("sn-go", "Create")}`);
      m.el.querySelector("#sn-go").addEventListener("click", async () => {
        const v = (s) => m.el.querySelector(s);
        try {
          await moduleRequest(`/api/backup/clients/${cid}/snapshots`, { method: "POST", noJob: true,
            body: JSON.stringify({ name: v("#sn-name").value.trim(), notes: v("#sn-notes")?.value || "",
                                   vmstate: !!v("#sn-ram")?.checked, volume: v("#sn-vol")?.value || "" }) });
          m.close(); window.notify?.("Snapshot created", "success"); renderSnapshots();
        } catch (e) { window.notify?.(e.message, "error"); }
      });
    });
    main.querySelectorAll("[data-rb]").forEach((b) => b.addEventListener("click", async () => {
      const s = d.snapshots[+b.dataset.rb];
      if (await uiConfirm(`Roll back to snapshot “${s.name || s.id}”? All later changes are lost.`, { danger: true })) act(s, "rollback");
    }));
    main.querySelectorAll("[data-rp]").forEach((b) => b.addEventListener("click", () => {
      const s = d.snapshots[+b.dataset.rp];
      const m = modal("↩ File/folder from snapshot", `
        <div class="form-row"><label>Path (as it is called on the device)</label><input id="rp-path" style="width:100%" placeholder="${d.kind === "vss" ? "C:\\Users\\max\\Documents" : "/etc/nginx"}"></div>
        <div class="form-row"><label>Target (empty = overwrite the original location)</label><input id="rp-dest" style="width:100%"></div>
        ${foot("rp-go", "Bring back")}`);
      m.el.querySelector("#rp-go").addEventListener("click", () => {
        const path = m.el.querySelector("#rp-path").value.trim();
        const dest = m.el.querySelector("#rp-dest").value.trim();
        m.close(); act(s, "restore-path", { path, dest });
      });
    }));
    main.querySelectorAll("[data-sdel]").forEach((b) => b.addEventListener("click", async () => {
      const s = d.snapshots[+b.dataset.sdel];
      if (await uiConfirm(`Delete snapshot “${s.name || s.id}”?`, { danger: true })) act(s, "delete");
    }));
  }

  // ================================================================ JOBS
  async function renderJobs() {
    main.innerHTML = `<p style="color:var(--subtext)">Lade Jobs …</p>`;
    let jobs;
    try { jobs = await moduleRequest("/api/backup/jobs"); }
    catch (e) { main.innerHTML = `<div class="form-error">${esc(e.message)}</div>`; return; }
    main.innerHTML = `
      <div style="margin-bottom:8px"><button class="btn-primary" id="jb-new">＋ Backup-Job</button></div>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="text-align:left;color:var(--subtext);font-size:12px"><th></th><th>Name</th><th>Schedule</th><th>Targets</th><th>Storage / way</th><th>Retention</th><th>Last run</th><th></th></tr></thead>
        <tbody>${jobs.map((j, i) => `<tr style="border-top:1px solid var(--border)">
          <td>${j.enabled === false ? "⏸" : "✅"}</td>
          <td style="padding:6px 4px">${esc(j.name)}<div style="font-size:11px;color:var(--subtext)">${j.engine === "pve" ? "Proxmox vzdump" : j.mode === "image" ? "💽 Image" : "📁 Folder"} · ${esc(COMP[j.compression] || "")}</div></td>
          <td>${esc(scheduleText(j.schedule))}</td>
          <td title="${esc(j.targets.map(clientName).join(", "))}">${j.targets.length} Client(s)${(j.tags || []).length ? `<div style="font-size:11px;color:var(--subtext)">🏷 ${esc(j.tags.join(", "))}</div>` : ""}</td>
          <td style="font-size:12px">${j.engine === "pve" ? esc(j.pve_storage) : `${esc(j.storage)} · ${esc(ROUTE[j.route] || "")}`}</td>
          <td style="font-size:12px">${esc(Object.entries(j.retention || {}).filter(([, v]) => +v).map(([k, v]) => `${k.replace("keep_", "")}=${v}`).join(", ") | "all")}</td>
          <td style="font-size:12px">${esc(fmtTime(j.last_run))}<div style="color:${(j.last_status || "").startsWith("ok") ? "var(--online)" : "var(--danger)"}">${esc(j.last_status || "")}</div></td>
          <td style="text-align:right;white-space:nowrap"><button class="btn btn-sm" data-run="${i}">▶ Now</button>
            <button class="btn btn-sm" data-jedit="${i}">✏️</button><button class="btn btn-sm btn-danger" data-jdel="${i}">✕</button></td></tr>`).join("")
          || `<tr><td colspan="8" style="color:var(--subtext);padding:10px 4px">No backup jobs yet.</td></tr>`}</tbody></table>`;
    main.querySelector("#jb-new").addEventListener("click", () => jobDialog(null));
    main.querySelectorAll("[data-jedit]").forEach((b) => b.addEventListener("click", () => jobDialog(jobs[+b.dataset.jedit])));
    main.querySelectorAll("[data-jdel]").forEach((b) => b.addEventListener("click", async () => {
      const j = jobs[+b.dataset.jdel];
      if (!(await uiConfirm(`Delete job “${j.name}”? Existing backups are kept.`, { danger: true }))) return;
      await moduleRequest(`/api/backup/jobs/${j.id}`, { method: "DELETE", noJob: true }); renderJobs();
    }));
    main.querySelectorAll("[data-run]").forEach((b) => b.addEventListener("click", async () => {
      const j = jobs[+b.dataset.run];
      try { await moduleRequest(`/api/backup/jobs/${j.id}/run`, { method: "POST" }); window.notify?.(`Job “${j.name}” run`, "success"); }
      catch (e) { window.notify?.(e.message, "error"); }
      renderJobs();
    }));
  }

  function jobDialog(j) {
    j = j || { name: "", enabled: true, engine: "agent", clients: [], tags: [], storage: "local", route: "backend",
               mode: "files", paths: [], excludes: [], image_device: "", compression: "zstd",
               schedule: { type: "daily", time: "02:00", days: [1, 2, 3, 4, 5, 6, 7], every: 4 },
               repeat_missed: true, retention: { keep_last: 3 }, name_template: "{{client}} {{date}} {{time}}",
               pve_storage: "", pve_mode: "snapshot" };
    const sch = j.schedule || {};
    const clients = [...(state.clients || [])].sort((a, b) => displayName(a).localeCompare(displayName(b)));
    const m = modal(j.id ? "✏️ Backup-Job" : "＋ Backup-Job", `
      <div style="display:flex;gap:8px"><div class="form-row" style="flex:2"><label>Name</label><input id="jf-name" style="width:100%" value="${esc(j.name)}"></div>
        <div class="form-row" style="flex:1"><label>Method</label><select id="jf-engine" style="width:100%">
          <option value="agent" ${j.engine === "agent" ? "selected" : ""}>BYTERA-Agent</option>
          <option value="pve" ${j.engine === "pve" ? "selected" : ""}>Proxmox vzdump</option></select></div></div>
      <label style="font-size:13px"><input type="checkbox" id="jf-on" ${j.enabled !== false ? "checked" : ""}> Active</label>

      <h4 style="margin:12px 0 4px">Clients</h4>
      <input id="jf-filter" placeholder="Filter …" style="width:100%;margin-bottom:4px">
      <div id="jf-clients" style="max-height:140px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:4px 8px">
        ${clients.map((c) => `<label style="display:block;font-size:13px" data-cname="${esc(displayName(c).toLowerCase())}">
          <input type="checkbox" value="${esc(c.id)}" ${(j.clients || []).includes(c.id) ? "checked" : ""}> ${osIcon(c)} ${esc(displayName(c))}</label>`).join("")}</div>
      <div class="form-row"><label>…and all clients with these tags (comma-separated)</label><input id="jf-tags" style="width:100%" value="${esc((j.tags || []).join(", "))}"></div>

      <div data-agent>
        <div style="display:flex;gap:8px"><div class="form-row" style="flex:1"><label>Storage</label><select id="jf-storage" style="width:100%">${storageOptions(j.storage)}</select></div>
          <div class="form-row" style="flex:1"><label>Way</label><select id="jf-route" style="width:100%"></select></div></div>
        <div style="display:flex;gap:8px"><div class="form-row" style="flex:1"><label>Mode</label><select id="jf-mode" style="width:100%">
          <option value="files" ${j.mode === "files" ? "selected" : ""}>📁 Folders/files</option>
          <option value="image" ${j.mode === "image" ? "selected" : ""}>💽 Image</option></select></div>
          <div class="form-row" style="flex:1"><label>Compression</label><select id="jf-comp" style="width:100%">${compOptions(j.compression)}</select></div></div>
        <div class="form-row"><label>Folders (one line per folder; empty = default)</label><textarea id="jf-paths" rows="2" style="width:100%">${esc((j.paths || []).join("\n"))}</textarea></div>
        <div class="form-row"><label>Exclusions</label><textarea id="jf-ex" rows="2" style="width:100%">${esc((j.excludes || []).join("\n"))}</textarea></div>
        <div class="form-row"><label>Image disk (Linux, empty = system disk)</label><input id="jf-dev" style="width:100%" value="${esc(j.image_device || "")}"></div>
      </div>
      <div data-pve style="display:none">
        <p style="font-size:12px;color:var(--subtext)">Only clients assigned to a Proxmox VM/LXC. A PBS attached in Proxmox can be given as the storage.</p>
        <div style="display:flex;gap:8px"><div class="form-row" style="flex:1"><label>Proxmox storage ID</label><input id="jf-pvest" style="width:100%" value="${esc(j.pve_storage || "")}" placeholder="e.g. local or pbs"></div>
          <div class="form-row" style="flex:1"><label>Mode</label><select id="jf-pvemode" style="width:100%">
            ${["snapshot", "suspend", "stop"].map((x) => `<option ${j.pve_mode === x ? "selected" : ""}>${x}</option>`).join("")}</select></div>
          <div class="form-row" style="flex:1"><label>Compression</label><select id="jf-pvecomp" style="width:100%">${compOptions(j.compression)}</select></div></div>
      </div>

      <h4 style="margin:12px 0 4px">Schedule</h4>
      <div style="display:flex;gap:8px;align-items:end;flex-wrap:wrap">
        <div class="form-row"><label>Kind</label><select id="jf-stype">
          ${[["daily", "Daily"], ["weekly", "Weekly"], ["hourly", "Every N hours"], ["manual", "Manual only"]].map(([v, l]) => `<option value="${v}" ${sch.type === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
        <div class="form-row" data-stime><label>Time</label><input id="jf-time" type="time" value="${esc(sch.time || "02:00")}"></div>
        <div class="form-row" data-severy><label>Every … hours</label><input id="jf-every" type="number" min="1" max="24" value="${esc(String(sch.every || 4))}" style="width:80px"></div>
        <div data-sdays style="display:flex;gap:6px;font-size:12px;padding-bottom:10px">${DAYS.map((dname, i) =>
          `<label><input type="checkbox" value="${i + 1}" ${(sch.days || []).includes(i + 1) ? "checked" : ""}>${dname}</label>`).join("")}</div>
      </div>
      <label style="font-size:13px"><input type="checkbox" id="jf-missed" ${j.repeat_missed !== false ? "checked" : ""}> Catch up missed runs (back up offline clients as soon as they come online)</label>

      <h4 style="margin:12px 0 4px">Retention (empty/0 = unlimited)</h4>
      <div style="display:flex;gap:6px;flex-wrap:wrap">${KEEP.map(([k, l]) => `<div class="form-row" style="width:96px"><label>${l}</label>
        <input type="number" min="0" data-keep="${k}" value="${esc(String((j.retention || {})[k] || ""))}" style="width:100%"></div>`).join("")}</div>
      <div class="form-row"><label>Namensvorlage ({{client}}, {{hostname}}, {{date}}, {{time}}, {{job}})</label><input id="jf-tpl" style="width:100%" value="${esc(j.name_template || "")}"></div>
      <div id="jf-err" class="form-error hidden"></div>
      ${foot("jf-go", "Save")}`, { width: 680 });
    const $ = (s) => m.el.querySelector(s);
    const syncRoute = () => { $("#jf-route").innerHTML = routeOptions($("#jf-storage").value, j.route); };
    const syncEngine = () => {
      const pve = $("#jf-engine").value === "pve";
      m.el.querySelector("[data-agent]").style.display = pve ? "none" : "";
      m.el.querySelector("[data-pve]").style.display = pve ? "" : "none";
    };
    const syncSched = () => {
      const t = $("#jf-stype").value;
      m.el.querySelector("[data-stime]").style.display = ["daily", "weekly"].includes(t) ? "" : "none";
      m.el.querySelector("[data-sdays]").style.display = t === "weekly" ? "flex" : "none";
      m.el.querySelector("[data-severy]").style.display = t === "hourly" ? "" : "none";
    };
    syncRoute(); syncEngine(); syncSched();
    $("#jf-storage").addEventListener("change", syncRoute);
    $("#jf-engine").addEventListener("change", syncEngine);
    $("#jf-stype").addEventListener("change", syncSched);
    $("#jf-filter").addEventListener("input", () => {
      const f = $("#jf-filter").value.toLowerCase();
      m.el.querySelectorAll("[data-cname]").forEach((l) => { l.style.display = l.dataset.cname.includes(f) ? "" : "none"; });
    });
    $("#jf-go").addEventListener("click", async () => {
      const lines = (id) => $(id).value.split("\n").map((x) => x.trim()).filter(Boolean);
      const pve = $("#jf-engine").value === "pve";
      const retention = {};
      m.el.querySelectorAll("[data-keep]").forEach((i) => { if (+i.value) retention[i.dataset.keep] = +i.value; });
      const payload = {
        name: $("#jf-name").value, enabled: $("#jf-on").checked, engine: $("#jf-engine").value,
        clients: [...m.el.querySelectorAll("#jf-clients input:checked")].map((i) => i.value),
        tags: $("#jf-tags").value.split(",").map((t) => t.trim()).filter(Boolean),
        storage: $("#jf-storage").value, route: $("#jf-route").value, mode: $("#jf-mode").value,
        paths: lines("#jf-paths"), excludes: lines("#jf-ex"), image_device: $("#jf-dev").value.trim(),
        compression: pve ? $("#jf-pvecomp").value : $("#jf-comp").value,
        schedule: { type: $("#jf-stype").value, time: $("#jf-time").value, every: +$("#jf-every").value || 4,
                    days: [...m.el.querySelectorAll("[data-sdays] input:checked")].map((i) => +i.value) },
        repeat_missed: $("#jf-missed").checked, retention, name_template: $("#jf-tpl").value,
        pve_storage: $("#jf-pvest").value.trim(), pve_mode: $("#jf-pvemode").value,
      };
      try {
        await moduleRequest(j.id ? `/api/backup/jobs/${j.id}` : "/api/backup/jobs",
          { method: j.id ? "PUT" : "POST", noJob: true, body: JSON.stringify(payload) });
        m.close(); renderJobs();
      } catch (e) { $("#jf-err").textContent = e.message; $("#jf-err").classList.remove("hidden"); }
    });
  }

  // ================================================================ STORAGE
  async function renderStorage() {
    await loadStorages();
    main.innerHTML = `
      <div style="margin-bottom:8px"><button class="btn-primary" id="st-new">＋ Speicherziel</button></div>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="text-align:left;color:var(--subtext);font-size:12px"><th>ID</th><th>Label</th><th>Type</th><th>Location</th><th>Ways</th><th></th></tr></thead>
        <tbody>${storages.map((s, i) => `<tr style="border-top:1px solid var(--border)">
          <td style="padding:6px 4px"><code>${esc(s.id)}</code></td><td>${esc(s.label || "")}${s.enabled === false ? " (off)" : ""}</td>
          <td>${esc(TYPE[s.type] || s.type)}</td>
          <td style="font-size:12px">${esc(s.type === "smb" ? `\\\\${s.server}\\${s.share}${s.path ? "\\" + s.path : ""}`
            : s.type === "pbs" ? `${s.server}:${s.port || 8007} / ${s.datastore}` : s.type === "backend" ? "storage/backup"
            : `${s.host}:${s.port || ""}${s.path || ""}`)}</td>
          <td style="font-size:12px">${(ROUTES_FOR[s.type] || []).map((r) => ROUTE[r]).join(", ")}</td>
          <td style="text-align:right;white-space:nowrap"><button class="btn btn-sm" data-test="${i}">🔌 Test</button>
            ${s.type !== "backend" ? `<button class="btn btn-sm" data-sedit="${i}">✏️</button><button class="btn btn-sm btn-danger" data-sdel="${i}">✕</button>` : ""}</td></tr>`).join("")}</tbody></table>
      <p style="font-size:12px;color:var(--subtext);margin-top:10px;line-height:1.5">
        <b>Ways:</b> <i>Direct</i> - the client writes to the NAS itself (SMB: Windows via UNC, Linux via a CIFS mount; SFTP with a key; PBS with proxmox-backup-client, Linux only).
        <i>To the backend</i> - the data lies at the backend. <i>Via the backend</i> - the client only talks to the backend, which puts the data onto the NAS (FTP too).
        The data is always encrypted on the client already.</p>`;
    main.querySelector("#st-new").addEventListener("click", () => storageDialog(null));
    main.querySelectorAll("[data-sedit]").forEach((b) => b.addEventListener("click", () => storageDialog(storages[+b.dataset.sedit])));
    main.querySelectorAll("[data-sdel]").forEach((b) => b.addEventListener("click", async () => {
      const s = storages[+b.dataset.sdel];
      if (!(await uiConfirm(`Remove storage target “${s.label || s.id}”? The data on the target stays untouched.`, { danger: true }))) return;
      try { await moduleRequest(`/api/backup/storages/${s.id}`, { method: "DELETE", noJob: true }); renderStorage(); }
      catch (e) { window.notify?.(e.message, "error"); }
    }));
    main.querySelectorAll("[data-test]").forEach((b) => b.addEventListener("click", async () => {
      const s = storages[+b.dataset.test];
      b.disabled = true; b.textContent = "…";
      try {
        const r = await moduleRequest(`/api/backup/storages/${s.id}/test`, { method: "POST", noJob: true });
        window.notify?.(`✅ ${s.label || s.id}: connection ok${r.free ? ` · ${fmtSize(r.free)} free` : ""}${r.fingerprint ? ` · Fingerprint ${r.fingerprint}` : ""}`, "success", 9000);
      } catch (e) { window.notify?.(e.message, "error", 9000); }
      b.disabled = false; b.textContent = "🔌 Test";
    }));
  }

  function storageDialog(s) {
    const isNew = !s;
    s = s || { type: "smb", enabled: true };
    const f = (k, label, ph = "", type = "text") => `<div class="form-row" data-f="${k}"><label>${label}</label>
      <input id="sf-${k}" type="${type}" style="width:100%" placeholder="${esc(ph)}" value="${esc(s[k] == null ? "" : String(s[k]))}"></div>`;
    const m = modal(isNew ? "＋ Speicherziel" : `✏️ ${esc(s.label || s.id)}`, `
      <div style="display:flex;gap:8px">
        <div class="form-row" style="flex:1"><label>ID</label><input id="sf-id" style="width:100%" value="${esc(s.id || "")}" ${isNew ? "" : "disabled"} placeholder="nas1"></div>
        <div class="form-row" style="flex:1"><label>Type</label><select id="sf-type" style="width:100%" ${isNew ? "" : "disabled"}>
          ${["smb", "sftp", "ftp", "pbs"].map((t) => `<option value="${t}" ${s.type === t ? "selected" : ""}>${TYPE[t]}</option>`).join("")}</select></div></div>
      ${f("label", "Label", "NAS in the basement")}
      <div data-t="smb">${f("server", "Server", "nas.local or 192.168.1.10")}${f("share", "Share", "backup")}${f("domain", "Domain (optional)")}</div>
      <div data-t="sftp ftp">${f("host", "Host")}${f("port", "Port", "22 / 21", "number")}</div>
      <div data-t="ftp"><label style="font-size:13px"><input type="checkbox" id="sf-tls" ${s.tls ? "checked" : ""}> FTPS (TLS)</label></div>
      <div data-t="pbs">${f("server", "PBS-Server", "pbs.local")}${f("port", "Port", "8007", "number")}${f("datastore", "Datastore")}${f("namespace", "Namespace (optional)")}
        ${f("fingerprint", "Certificate fingerprint (SHA-256)", "aa:bb:…")}</div>
      <div data-t="smb sftp ftp">${f("path", "Unterordner (optional)", "bytera")}</div>
      ${f("user", "User", "PBS: root@pam or user@pbs!token")}
      <div data-t="smb sftp ftp">${f("password", "Password", "", "password")}</div>
      <div data-t="pbs">${f("secret", "Password / token secret", "", "password")}</div>
      <div data-t="sftp" style="font-size:12px;color:var(--subtext)">
        ${s.public_key ? `Public key (enter it into ~/.ssh/authorized_keys on the NAS):<textarea readonly rows="3" style="width:100%;font-family:monospace">${esc(s.public_key)}</textarea>` : ""}
        ${isNew ? "Generate an SSH key after creating - the direct way (restic) needs key login." :
          `<button class="btn btn-sm" id="sf-key">🔑 ${s.public_key ? "new " : ""}Generate SSH key</button>`}</div>
      <label style="font-size:13px"><input type="checkbox" id="sf-on" ${s.enabled !== false ? "checked" : ""}> Active</label>
      <div id="sf-err" class="form-error hidden"></div>
      ${foot("sf-go", "Save")}`);
    const $ = (q) => m.el.querySelector(q);
    const sync = () => {
      const t = $("#sf-type").value;
      m.el.querySelectorAll("[data-t]").forEach((el) => { el.style.display = el.dataset.t.split(" ").includes(t) ? "" : "none"; });
    };
    sync(); $("#sf-type").addEventListener("change", sync);
    $("#sf-key")?.addEventListener("click", async () => {
      try {
        const r = await moduleRequest(`/api/backup/storages/${s.id}/sftp-key`, { method: "POST", noJob: true });
        m.close(); window.notify?.("SSH key generated", "success");
        await loadStorages(); storageDialog({ ...s, public_key: r.public_key });
      } catch (e) { window.notify?.(e.message, "error"); }
    });
    $("#sf-go").addEventListener("click", async () => {
      const t = $("#sf-type").value;
      // With duplicate fields (server/port per type) take the visible one.
      const val = (k) => { const all = [...m.el.querySelectorAll(`[data-f="${k}"]`)].filter((e) => e.offsetParent !== null); return (all[0]?.querySelector("input") || {}).value ?? ""; };
      const payload = { id: $("#sf-id").value.trim(), type: t, label: val("label"), enabled: $("#sf-on").checked,
        server: val("server"), share: val("share"), domain: val("domain"), host: val("host"),
        port: val("port") ? +val("port") : null, tls: $("#sf-tls").checked, path: val("path"), user: val("user"),
        password: val("password"), datastore: val("datastore"), secret: val("secret"),
        fingerprint: val("fingerprint"), namespace: val("namespace") };
      try {
        await moduleRequest(isNew ? "/api/backup/storages" : `/api/backup/storages/${s.id}`,
          { method: isNew ? "POST" : "PUT", noJob: true, body: JSON.stringify(payload) });
        m.close(); renderStorage();
      } catch (e) { $("#sf-err").textContent = e.message; $("#sf-err").classList.remove("hidden"); }
    });
  }

  (async () => { await loadStorages(); render(); })();
}
