// subjectpicker.js
// ----------------
// Shared selection list for "for specific …": users AND groups.
//
// Important for the overview: UNMANAGED AD groups (imported from the directory
// but not maintained in the RMM) land in an own,
// collapsed folder. Otherwise the groups actually used get lost among
// hundreds of AD entries.
//
// Usage:
//   subjectPickerHtml({ users, groups }, selected, { name: "np" })
//   readSubjectPicker(rootEl)  ->  [{type:"user"|"group", id}]
//   initSubjectPicker(rootEl)  (expand/collapse folders + search)

import { esc } from "./utils.js";
import { t } from "./i18n.js";

// Is a group "unmanaged"? Either explicitly marked or an
// AD group that has no permissions at all in the RMM.
export function isUnmanagedGroup(g) {
  if (g.unmanaged) return true;
  if (!g.is_ad_group) return false;
  const perms = g.permissions;
  if (Array.isArray(perms)) return perms.length === 0;
  if (typeof perms === "string") return perms.trim() === "";
  return false;   // unknown -> treat as managed
}

/** Splits groups into "normal" and "unmanaged AD groups". */
export function splitGroups(groups = []) {
  const managed = [], unmanaged = [];
  for (const g of groups) (isUnmanagedGroup(g) ? unmanaged : managed).push(g);
  const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""));
  return { managed: managed.sort(byName), unmanaged: unmanaged.sort(byName) };
}

const key = (type, id) => `${type}:${id}`;

function selectedSet(selected = []) {
  const set = new Set();
  for (const s of selected) {
    if (typeof s === "string") set.add(key("user", s));           // Altbestand
    else if (s && s.id) set.add(key(s.type || "user", s.id));
  }
  return set;
}

function row(type, id, label, icon, checked, name) {
  return `<label class="sp-row" data-label="${esc(String(label).toLowerCase())}"
      style="display:flex;gap:7px;align-items:center;font-size:12.5px;padding:2px 0;cursor:pointer">
    <input type="checkbox" class="sp-item" name="${esc(name)}"
      value="${esc(key(type, id))}" ${checked ? "checked" : ""} />
    <span>${icon} ${esc(label)}</span>
  </label>`;
}

/**
 * @param data     {users:[{id,username}], groups:[{id,name,is_ad_group,unmanaged}]}
 * @param selected list of {type,id} (or user IDs as strings)
 * @param opts     {name} - name attribute of the checkboxes
 */
export function subjectPickerHtml(data, selected = [], opts = {}) {
  const name = opts.name || "sp";
  const users = data?.users || [];
  const { managed, unmanaged } = splitGroups(data?.groups || []);
  const sel = selectedSet(selected);
  const anyUnmanagedSelected = unmanaged.some((g) => sel.has(key("group", g.id)));

  const usersHtml = users.length
    ? users.map((u) => row("user", u.id, u.username, "👤", sel.has(key("user", u.id)), name)).join("")
    : `<div style="font-size:11.5px;color:var(--subtext)">${t("sp_no_more_users")}</div>`;

  const groupsHtml = managed.length
    ? managed.map((g) => row("group", g.id, g.name, g.is_ad_group ? "🏢" : "👥",
        sel.has(key("group", g.id)), name)).join("")
    : `<div style="font-size:11.5px;color:var(--subtext)">No groups.</div>`;

  // Unmanaged AD groups: own folder, closed by default (unless one of them
  // is already selected - then open so that you see it).
  const unmanagedHtml = unmanaged.length ? `
    <details class="sp-folder" ${anyUnmanagedSelected ? "open" : ""}
             style="margin-top:6px;border:1px dashed var(--border);border-radius:7px;padding:4px 7px">
      <summary style="cursor:pointer;font-size:12px;color:var(--subtext);list-style:none">
        📂 Unmanaged AD groups (${unmanaged.length})
        <span style="font-size:11px">– from the directory, without permissions in the RMM</span>
      </summary>
      <div style="margin-top:4px">
        ${unmanaged.map((g) => row("group", g.id, g.name, "🏢",
            sel.has(key("group", g.id)), name)).join("")}
      </div>
    </details>` : "";

  return `
    <div class="subject-picker" style="display:flex;flex-direction:column;gap:4px">
      <input type="text" class="sp-search" placeholder="Search…"
              />
      <div class="sp-scroll" style="max-height:170px;overflow:auto;border:1px solid var(--border);
           border-radius:7px;padding:5px 7px">
        <div class="sp-section-title" style="font-size:11px;color:var(--subtext);margin:1px 0 2px">${t("tab_users")}</div>
        ${usersHtml}
        <div class="sp-section-title" style="font-size:11px;color:var(--subtext);margin:7px 0 2px">${t("pm_groups")}</div>
        ${groupsHtml}
        ${unmanagedHtml}
      </div>
    </div>`;
}

/** Reads the selection as [{type, id}]. */
export function readSubjectPicker(rootEl) {
  if (!rootEl) return [];
  return [...rootEl.querySelectorAll(".sp-item:checked")].map((i) => {
    const [type, ...rest] = i.value.split(":");
    return { type, id: rest.join(":") };
  });
}

/** Wire the search (folders fold by themselves via <details>). */
export function initSubjectPicker(rootEl) {
  if (!rootEl) return;
  const search = rootEl.querySelector(".sp-search");
  search?.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    rootEl.querySelectorAll(".sp-row").forEach((r) => {
      r.style.display = !q || (r.dataset.label || "").includes(q) ? "" : "none";
    });
    // With an active search open the AD folder so that hits are visible.
    rootEl.querySelectorAll(".sp-folder").forEach((f) => { if (q) f.open = true; });
    // Hide section headings when nothing is left below them.
    rootEl.querySelectorAll(".sp-section-title").forEach((t) => {
      let el = t.nextElementSibling, visible = false;
      while (el && !el.classList.contains("sp-section-title")) {
        if (el.classList.contains("sp-row") && el.style.display !== "none") { visible = true; break; }
        if (el.classList.contains("sp-folder")) { visible = true; break; }
        el = el.nextElementSibling;
      }
      t.style.display = !q || visible ? "" : "none";
    });
  });
}
