// apps/manage.js
// --------------
// Management window for the hierarchy: create tenants (customers/companies),
// and create locations inside a tenant. Optionally
// folders can be created inside a location too.
//
// After every change the sidebar is reloaded via the onChanged callback (from app.js)
// so that the new entries are visible at once.

import { state } from "../app/state.js";
import { api } from "../app/api.js";
import { esc, uiConfirm } from "../app/utils.js";
// t() under an alias: in this file "t" is already used as a local
// variable name (tenant/target/trigger/token or similar).
import { t as tr } from "../app/i18n.js";
import { condenseHints } from "../app/help.js";

// Set by app.js to reload hierarchy + sidebar after changes
let onChanged = null;
export function setManageOnChanged(fn) { onChanged = fn; }

export function renderManage(body, win) {
  // Turn the explanation texts of this page into "?" symbols - once right after
  // drawing and once delayed for areas loaded later.
  setTimeout(() => condenseHints(body), 0);
  setTimeout(() => condenseHints(body), 400);

  function draw() {
    const tenants = state.hierarchy.tenants;

    body.innerHTML = `
      <div class="settings-section">
        <h3>Create tenant</h3>
        <div class="form-row">
          <label>Name of the tenant (customer/company)</label>
          <input type="text" id="mg-tenant-name" placeholder="e.g. Example Ltd" />
        </div>
        <div class="form-row">
          <label>Colour</label>
          <input type="color" id="mg-tenant-color" value="#2dd4bf" style="height:38px;width:80px" />
        </div>
        <button class="btn-primary" id="mg-add-tenant" style="margin-top:4px">+ Create tenant</button>
        <div id="mg-error" class="form-error hidden"></div>

        <h3 style="margin-top:26px">Existing tenants &amp; locations</h3>
        <div id="mg-list"></div>
      </div>
    `;

    // ---- create tenant ----
    body.querySelector("#mg-add-tenant").addEventListener("click", async () => {
      const name = body.querySelector("#mg-tenant-name").value.trim();
      const color = body.querySelector("#mg-tenant-color").value;
      const err = body.querySelector("#mg-error");
      err.classList.add("hidden");
      if (!name) { err.textContent = tr("u_bitte_einen_namen_eingeben"); err.classList.remove("hidden"); return; }
      try {
        await api.createTenant(name, color);
        if (onChanged) await onChanged();
        draw(); // rebuild the window content with the updated list
      } catch (e) {
        err.textContent = e.message; err.classList.remove("hidden");
      }
    });

    // ---- list of all tenants with their locations ----
    const listEl = body.querySelector("#mg-list");
    if (!tenants.length) {
      listEl.innerHTML = `<div style="color:var(--subtext);font-size:13px">${tr("mn_no_tenants")}</div>`;
    } else {
      listEl.innerHTML = tenants.map((t) => {
        const locations = state.hierarchy.locations.filter((l) => l.tenant_id === t.id);
        const isUncat = t.name === "Uncategorized";
        const locationRows = locations.map((l) => {
          const isDefaultLoc = isUncat && l.name === "Default";
          // Folders of this location (shown nested).
          const locFolders = state.hierarchy.folders.filter((f) => f.location_id === l.id);
          const renderFolderTree = (parentId, depth) =>
            locFolders.filter((f) => (f.parent_folder_id || null) === parentId).map((f) => `
              <div style="display:flex;align-items:center;gap:6px;padding:3px 0 3px ${40 + depth * 16}px;color:var(--subtext);font-size:12px">
                <span style="flex:1">📁 ${esc(f.name)}</span>
                <input type="text" placeholder="Unterordner..." data-subfolder-input="${f.id}"
                  style="width:130px" />
                <button class="action-btn" data-add-subfolder="${f.id}" data-loc="${l.id}" title="Create sub folder">＋</button>
                <button class="action-btn btn-danger" data-del-folder="${f.id}" data-folder-name="${esc(f.name)}" title="${tr("u_ordner_loschen_unterordner_werden_")}">🗑</button>
              </div>${renderFolderTree(f.id, depth + 1)}`).join("");
          const foldersHtml = renderFolderTree(null, 0);
          return `<div style="display:flex;align-items:center;padding:4px 0 4px 20px;color:var(--subtext);font-size:13px">
            <span style="flex:1">📍 ${esc(l.name)}</span>
            ${isDefaultLoc ? "" : `<button class="action-btn btn-danger" data-del-loc="${l.id}" data-loc-name="${esc(l.name)}" title="Delete location (clients move to Uncategorized/Default)">🗑</button>`}
          </div>${foldersHtml}
          <div style="display:flex;gap:6px;padding:4px 0 6px 40px">
            <input type="text" placeholder="New folder..." data-folder-input="${l.id}"
              style="flex:1;max-width:220px" />
            <button class="action-btn" data-add-folder="${l.id}">+ ${tr("ec_folder")}</button>
          </div>`;
        }).join("") || `<div style="padding:4px 0 4px 20px;color:var(--subtext);font-size:12px">${tr("mn_no_locations")}</div>`;

        return `
          <div class="panel" style="margin-bottom:10px">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
              <span class="dot" style="width:10px;height:10px;border-radius:50%;background:${esc(t.color)}"></span>
              <strong style="flex:1">${esc(t.name)}</strong>
              ${isUncat ? `<span style="color:var(--subtext);font-size:11px" title="${tr("u_auffangbecken_fur_clients_aus_gelo")}">protected</span>`
                        : `<button class="action-btn btn-danger" data-del-tenant="${t.id}" data-tenant-name="${esc(t.name)}" title="${tr("u_tenant_loschen_clients_wandern_nac")}">🗑</button>`}
            </div>
            ${locationRows}
            <div style="display:flex;gap:6px;margin-top:10px">
              <input type="text" placeholder="New location..." data-loc-input="${t.id}"
                style="flex:1" />
              <button class="action-btn" data-add-loc="${t.id}">+ Location</button>
            </div>
          </div>
        `;
      }).join("");

      // ---- create a location (per tenant) ----
      listEl.querySelectorAll("[data-add-loc]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          const tenantId = btn.dataset.addLoc;
          const input = listEl.querySelector(`[data-loc-input="${tenantId}"]`);
          const name = input.value.trim();
          if (!name) return;
          try {
            await api.createLocation(tenantId, name);
            if (onChanged) await onChanged();
            draw();
          } catch (e) {
            window.notify?.(tr("u_fehler_2") + e.message, "error");
          }
        })
      );

      // ---- create a folder (in a location, top level) ----
      listEl.querySelectorAll("[data-add-folder]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          const locId = btn.dataset.addFolder;
          const input = listEl.querySelector(`[data-folder-input="${locId}"]`);
          const name = (input?.value || "").trim();
          if (!name) return;
          try {
            await api.createFolder(locId, name, null);
            if (onChanged) await onChanged();
            draw();
          } catch (e) { window.notify?.(tr("u_fehler_2") + e.message, "error"); }
        })
      );

      // ---- create a sub folder (below an existing folder) ----
      listEl.querySelectorAll("[data-add-subfolder]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          const parentId = btn.dataset.addSubfolder;
          const input = listEl.querySelector(`[data-subfolder-input="${parentId}"]`);
          const name = (input?.value || "").trim();
          if (!name) return;
          try {
            await api.createFolder(btn.dataset.loc, name, parentId);
            if (onChanged) await onChanged();
            draw();
          } catch (e) { window.notify?.(tr("u_fehler_2") + e.message, "error"); }
        })
      );

      // Enter in a folder/sub folder field triggers the matching button.
      listEl.querySelectorAll("[data-folder-input]").forEach((inp) =>
        inp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") listEl.querySelector(`[data-add-folder="${inp.dataset.folderInput}"]`)?.click();
        }));
      listEl.querySelectorAll("[data-subfolder-input]").forEach((inp) =>
        inp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") listEl.querySelector(`[data-add-subfolder="${inp.dataset.subfolderInput}"]`)?.click();
        }));

      // ---- delete folder ----
      listEl.querySelectorAll("[data-del-folder]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          if (!(await uiConfirm(tr("mn_del_folder_q", { name: btn.dataset.folderName }), { description: tr("u_unterordner_werden_mitentfernt_cli"), okText: tr("delete"), danger: true }))) return;
          try {
            await api.deleteFolder(btn.dataset.delFolder);
            if (onChanged) await onChanged();
            draw();
          } catch (e) { window.notify?.(tr("u_fehler_2") + e.message, "error"); }
        })
      );

      // ---- delete tenant (clients move to Uncategorized/Default) ----
      listEl.querySelectorAll("[data-del-tenant]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          const name = btn.dataset.tenantName;
          if (!(await uiConfirm(tr("mn_del_tenant_q", { name }), { description: tr("mn_del_tenant_desc"), okText: tr("delete"), danger: true }))) return;
          try {
            const res = await api.deleteTenant(btn.dataset.delTenant);
            window.notify?.(tr("mn_tenant_deleted", { n: res.moved_clients }), "success");
            if (onChanged) await onChanged();
            draw();
          } catch (e) {
            window.notify?.(tr("u_fehler_2") + e.message, "error");
          }
        })
      );

      // ---- delete location (clients move to Uncategorized/Default) ----
      listEl.querySelectorAll("[data-del-loc]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          const name = btn.dataset.locName;
          if (!(await uiConfirm(tr("mn_del_loc_q", { name }), { description: tr("mn_del_loc_desc"), okText: tr("delete"), danger: true }))) return;
          try {
            const res = await api.deleteLocation(btn.dataset.delLoc);
            window.notify?.(tr("mn_loc_deleted", { n: res.moved_clients }), "success");
            if (onChanged) await onChanged();
            draw();
          } catch (e) {
            window.notify?.(tr("u_fehler_2") + e.message, "error");
          }
        })
      );
    }
  }

  draw();
}
