// apps/permissions.js
// -------------------
// Central permission management. On the left you choose a subject (user OR
// group, each local or from AD) and on the right you grant fine-grained
// permissions as TRI-STATE:
//
//   Deny  /  — (no setting)  /  Allow
//
// Resolution in the backend (auth.py): 'deny' always wins, 'admin' is a
// wildcard, client permissions are additionally gated by 'access_clients'.
// Examples:
//   - only 'login' allow  -> may sign in but sees no clients/apps
//   - admin on client X + global deny 'use_terminal' -> everything on X except terminal
//   - global admin + 'access_clients' deny on client Y -> Y is hidden
//
// There are two tabs: "General" (global permissions) and "Clients" (per client,
// with a search bar). At the very top of the clients tab is the DEFAULT CLIENT
// (scope "*"): permissions allowed there apply automatically on EVERY
// client - also on newly added ones. A 'deny' on a specific
// client beats this allowance (deny always wins).

import { api } from "../app/api.js";
import { state } from "../app/state.js";
import { esc, uiConfirm, uiPrompt } from "../app/utils.js";
import { t } from "../app/i18n.js";
import { condenseHints } from "../app/help.js";

export function renderPermissions(body, win) {
  // Turn the explanation texts of this page into "?" symbols - once right after
  // drawing and once delayed for areas loaded later.
  setTimeout(() => condenseHints(body), 0);
  setTimeout(() => condenseHints(body), 400);

  // ---- local state of the window ----
  let subjectKind = "user";      // "user" | "group"
  let subjects = { user: [], group: [] };
  let realms = [];               // AD/LDAP realms (for AD group import)
  let catalog = { labels: {}, general: [], client: [], implies: {}, default_client_scope: "*",
                  default_pve_scope: "pve:*", pve: [], pve_clients: [] };
  let selected = null;           // {type, id, name}
  let activeTab = "general";     // "general" | "clients"
  let clientSearch = "";
  let subjSearch = "";

  // Grant model: map "scope|perm" -> "allow" | "deny". Missing entry =
  // no setting. dirty = unsaved changes exist.
  let grants = new Map();
  let dirty = false;

  const gk = (scope, perm) => `${scope}|${perm}`;
  const getEffect = (scope, perm) => grants.get(gk(scope, perm)) || "";
  function setEffect(scope, perm, effect) {
    const key = gk(scope, perm);
    if (effect === "allow" || effect === "deny") grants.set(key, effect);
    else grants.delete(key);
    dirty = true;
    updateSaveBar();
  }

  // Implications (from the backend catalogue): if a permission builds on others
  // (e.g. edit_source -> see_source, admin_settings -> manage_settings ->
  // see_settings), the base permissions are automatically set to "Allow" too when
  // ALLOWING (recursively). Returns: all additionally set permissions,
  // so that the affected tri-state controls are redrawn specifically.
  function allowWithImplied(scope, perm) {
    const changed = [];
    const walk = (p) => {
      for (const dep of (catalog.implies?.[p] || [])) {
        if (getEffect(scope, dep) !== "allow") {
          setEffect(scope, dep, "allow");
          changed.push(dep);
        }
        walk(dep);
      }
    };
    walk(perm);
    return changed;
  }

  // ---------------------------------------------------------------
  // Skeleton
  // ---------------------------------------------------------------
  body.innerHTML = `
    <div style="display:flex;height:100%;min-height:0">
      <!-- LINKS: Subjektliste -->
      <div style="width:250px;border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0">
        <div style="display:flex;gap:4px;padding:8px">
          <button class="tab-btn" id="pm-kind-user">${t("tab_users")}</button>
          <button class="tab-btn" id="pm-kind-group">${t("pm_groups")}</button>
        </div>
        <div style="padding:0 8px 8px">
          <input type="text" id="pm-subj-search" placeholder="${t("pm_search")}"
            style="width:100%" />
        </div>
        <div id="pm-ad-row" style="padding:0 8px 8px;display:none"></div>
        <div id="pm-subj-list" style="flex:1;overflow:auto;padding:0 6px 8px"></div>
      </div>

      <!-- RIGHT: permission editor -->
      <div style="flex:1;display:flex;flex-direction:column;min-height:0">
        <div id="pm-head" style="padding:10px 14px;border-bottom:1px solid var(--border)">
          <div style="color:var(--subtext);font-size:13px">${t("pm_pick_subject")}</div>
        </div>
        <div class="tab-bar" id="pm-tabs" style="padding:8px 14px 0;gap:6px;display:none">
          <button class="tab-btn active" data-pt="general">${t("tab_general")}</button>
          <button class="tab-btn" data-pt="clients">Clients</button>
        </div>
        <div id="pm-content" style="flex:1;overflow:auto;padding:14px"></div>
        <div id="pm-savebar" style="display:none;border-top:1px solid var(--border);padding:10px 14px;align-items:center;gap:12px">
          <span id="pm-dirty" style="font-size:12px;color:var(--subtext)"></span>
          <span style="flex:1"></span>
          <button class="btn" id="pm-reset">${t("pm_discard")}</button>
          <button class="btn-primary" id="pm-save">${t("save")}</button>
        </div>
      </div>
    </div>
  `;

  const subjListEl = body.querySelector("#pm-subj-list");
  const headEl = body.querySelector("#pm-head");
  const tabsEl = body.querySelector("#pm-tabs");
  const contentEl = body.querySelector("#pm-content");
  const saveBar = body.querySelector("#pm-savebar");
  const dirtyEl = body.querySelector("#pm-dirty");

  function updateSaveBar() {
    saveBar.style.display = selected ? "flex" : "none";
    dirtyEl.textContent = dirty ? t("u_ungespeicherte_anderungen") : "Saved";
    dirtyEl.style.color = dirty ? "var(--warn)" : "var(--subtext)";
  }

  // Segmented tri-state control. Returns HTML; clicks are delegated.
  function triState(scope, perm) {
    const cur = getEffect(scope, perm);
    const opt = (val, label, color) => {
      const on = cur === val || (val === "" && cur === "");
      return `<button type="button" class="pm-tri" data-scope="${esc(scope)}" data-perm="${esc(perm)}" data-val="${val}"
        style="border:1px solid var(--border);background:${on ? color : "transparent"};
        color:${on ? "#0b0f14" : "var(--subtext)"};font-weight:${on ? 600 : 400};
        padding:2px 8px;font-size:11px;cursor:pointer;min-width:34px">${label}</button>`;
    };
    return `<span style="display:inline-flex;border-radius:6px;overflow:hidden">
      ${opt("deny", "Deny", "var(--danger)")}
      ${opt("", "—", "var(--subtext)")}
      ${opt("allow", "Allow", "var(--online)")}
    </span>`;
  }

  // Click delegation for all tri-state buttons.
  contentEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".pm-tri");
    if (!btn) return;
    const scope = btn.dataset.scope;
    const perm = btn.dataset.perm;
    setEffect(scope, perm, btn.dataset.val);
    // When allowing, base permissions (implications) are automatically set to
    // "Allow" too, e.g. edit source -> view source.
    const extra = btn.dataset.val === "allow" ? allowWithImplied(scope, perm) : [];
    // Redraw ONLY the clicked tri-state control. A complete
    // drawContent() would collapse the expanded client accordions (<details>)
    // again – therefore replace specifically in place here.
    const wrap = btn.closest("span");
    if (wrap) wrap.outerHTML = triState(scope, perm);
    else drawContent();
    // ...and likewise update the controls set via implications (if
    // visible) specifically.
    for (const dep of extra) {
      const depBtn = contentEl.querySelector(
        `.pm-tri[data-scope="${CSS.escape(scope)}"][data-perm="${CSS.escape(dep)}"]`);
      const depWrap = depBtn?.closest("span");
      if (depWrap) depWrap.outerHTML = triState(scope, dep);
    }
    if (extra.length) {
      window.notify?.(`${extra.length} base permission(s) allowed automatically too`, "info", 3500);
    }
  });

  // ---------------------------------------------------------------
  // Subjektliste
  // ---------------------------------------------------------------
  function subjLabel(s) {
    if (subjectKind === "user") {
      const ad = s.auth_realm ? ' <span style="color:var(--accent);font-size:10px">AD</span>' : "";
      // ADMIN tag for role 'admin' AND for the permission 'super_admin' (equivalent).
      // is_admin comes from the server; for a permission grant admin_via
      // = "permission" there so that the origin can be recognized.
      const isAdm = s.is_admin ?? (s.role === "admin");
      const role = isAdm
        ? ` <span style="color:var(--warn);font-size:10px"
             title="${s.admin_via === "permission" ? t("u_vollzugriff_uber_das_recht_super_a") : "Role admin"}"
             >ADMIN${s.admin_via === "permission" ? "*" : ""}</span>`
        : "";
      return `${esc(s.display_name || s.username)} <span style="color:var(--subtext);font-size:11px">@${esc(s.username)}</span>${ad}${role}`;
    }
    const ad = s.is_ad_group ? ' <span style="color:var(--accent);font-size:10px">AD</span>' : "";
    return `${esc(s.name)}${ad}`;
  }

  function drawSubjects() {
    body.querySelector("#pm-kind-user").classList.toggle("active", subjectKind === "user");
    body.querySelector("#pm-kind-group").classList.toggle("active", subjectKind === "group");

    // AD group import only in group mode and when realms are configured.
    const adRow = body.querySelector("#pm-ad-row");
    if (subjectKind === "group" && realms.length) {
      adRow.style.display = "";
      adRow.innerHTML = `
        <div style="display:flex;gap:4px">
          <select id="pm-ad-realm" style="flex:1;min-width:0">
            ${realms.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("")}
          </select>
          <button class="action-btn" id="pm-ad-load" title="Import AD groups from this realm to grant them permissions">Load AD</button>
        </div>`;
      adRow.querySelector("#pm-ad-load").addEventListener("click", async () => {
        const realmId = adRow.querySelector("#pm-ad-realm").value;
        const btn = adRow.querySelector("#pm-ad-load");
        btn.disabled = true; const orig = btn.textContent; btn.textContent = "…";
        try {
          const res = await api.importRealmAdGroups(realmId, []); // [] = all
          subjects.group = await api.getGroups();
          window.notify?.(`${res.count} AD group(s) imported. You can grant them permissions now.`, "success");
          drawSubjects();
        } catch (e) {
          window.notify?.("Loading AD groups failed: " + e.message, "error");
        } finally {
          btn.disabled = false; btn.textContent = orig;
        }
      });
    } else {
      adRow.style.display = "none";
      adRow.innerHTML = "";
    }

    const list = subjects[subjectKind] || [];
    const q = subjSearch.toLowerCase();
    const filtered = list.filter((s) => {
      const hay = subjectKind === "user"
        ? `${s.username} ${s.display_name}`.toLowerCase()
        : `${s.name}`.toLowerCase();
      return !q || hay.includes(q);
    });

    const rowHtml = (s) => {
      const id = s.id;
      const name = subjectKind === "user" ? (s.display_name || s.username) : s.name;
      const active = selected && selected.type === subjectKind && selected.id === id;
      return `<div class="pm-subj" data-id="${esc(id)}" data-name="${esc(name)}"
        style="padding:8px 10px;border-radius:6px;cursor:pointer;font-size:13px;margin-bottom:2px;
        ${active ? "background: rgba(var(--accent-2-rgb), 0.20);color: var(--accent-2)" : ""}">${subjLabel(s)}</div>`;
    };

    if (subjectKind === "group") {
      // Managed groups normally; unmanaged (AD) groups into a
      // folder collapsed by default.
      const managed = filtered.filter((s) => !s.unmanaged);
      const unmanaged = filtered.filter((s) => s.unmanaged);
      subjListEl.innerHTML = `
        <button class="action-btn" id="pm-new-group" style="width:100%;margin-bottom:8px">➕ New group</button>
        ${managed.length ? managed.map(rowHtml).join("")
          : '<div style="color:var(--subtext);font-size:12px;padding:4px 8px">No managed groups.</div>'}
        ${unmanaged.length ? `
          <details style="margin-top:8px">
            <summary style="cursor:pointer;font-size:12px;color:var(--subtext);padding:4px 8px">📁 AD – unverwaltet (${unmanaged.length})</summary>
            <div style="margin-top:4px">${unmanaged.map(rowHtml).join("")}</div>
          </details>` : ""}`;
      subjListEl.querySelector("#pm-new-group")?.addEventListener("click", async () => {
        const name = await uiPrompt("New group", { placeholder: "e.g. Auditor", okText: "Create" });
        if (!name || !name.trim()) return;
        try {
          const g = await api.createGroup({ name: name.trim(), permissions: [] });
          subjects.group = await api.getGroups();
          drawSubjects();
          selectSubject("group", g.id, g.name);
        } catch (e) {
          window.notify?.("Creating failed: " + e.message, "error");
        }
      });
    } else {
      if (!filtered.length) {
        subjListEl.innerHTML = `<div style="color:var(--subtext);font-size:12px;padding:8px">${t("pm_no_entries")}</div>`;
        return;
      }
      subjListEl.innerHTML = filtered.map(rowHtml).join("");
    }
    subjListEl.querySelectorAll(".pm-subj").forEach((el) =>
      el.addEventListener("click", () => selectSubject(subjectKind, el.dataset.id, el.dataset.name))
    );
  }

  async function selectSubject(type, id, name) {
    if (dirty && !(await uiConfirm(t("u_ungespeicherte_anderungen_verwerfe"), { okText: "Discard", danger: true }))) return;
    // Carry the role along so that the hint "already has role admin" can apply.
    const subj = (subjects[type] || []).find((x) => x.id === id) || {};
    selected = { type, id, name, role: subj.role, is_admin: subj.is_admin };
    grants = new Map();
    dirty = false;
    activeTab = "general";
    tabsEl.style.display = "flex";
    tabsEl.querySelectorAll("[data-pt]").forEach((b) => b.classList.toggle("active", b.dataset.pt === "general"));
    // Header: for groups additionally the AD marker + "unmanaged" switch.
    let headExtra = "";
    if (type === "group") {
      const g = (subjects.group || []).find((x) => x.id === id) || {};
      const adBadge = g.is_ad_group ? ' <span style="color:var(--accent);font-size:11px">AD</span>' : "";
      headExtra = `${adBadge}
        <label style="display:inline-flex;align-items:center;gap:6px;margin-left:12px;font-size:12px;color:var(--subtext);cursor:pointer">
          <input type="checkbox" id="pm-unmanaged" ${g.unmanaged ? "checked" : ""} />
          ${t("pm_unmanaged")}
        </label>
        <button class="btn btn-sm btn-danger" id="pm-del-group" style="margin-left:12px">${t("pm_del_group")}</button>`;
    }
    headEl.innerHTML = `<div style="font-weight:600">${esc(name)}${type === "group" ? headExtra : ""}</div>
      <div style="color:var(--subtext);font-size:12px">${type === "user" ? t("tab_users") : t("pm_group")} · ${t("pm_head_hint")}</div>`;
    if (type === "group") {
      headEl.querySelector("#pm-unmanaged")?.addEventListener("change", async (e) => {
        try {
          await api.setGroupUnmanaged(id, e.target.checked);
          const g2 = (subjects.group || []).find((x) => x.id === id);
          if (g2) g2.unmanaged = e.target.checked ? 1 : 0;
          window.notify?.(e.target.checked ? t("pm_moved_ad") : t("pm_removed_ad"), "success");
          drawSubjects();
        } catch (err2) {
          window.notify?.(t("u_fehler_2") + err2.message, "error");
          e.target.checked = !e.target.checked;
        }
      });
      headEl.querySelector("#pm-del-group")?.addEventListener("click", async () => {
        if (!(await uiConfirm(t("pm_del_group_q").replace("%s", name), { okText: t("delete"), danger: true }))) return;
        try {
          await api.deleteGroup(id);
          subjects.group = await api.getGroups();
          selected = null;
          headEl.innerHTML = `<div style="color:var(--subtext);font-size:13px">${t("pm_pick_subject")}</div>`;
          contentEl.innerHTML = "";
          tabsEl.style.display = "none";
          updateSaveBar();
          drawSubjects();
          window.notify?.(t("u_gruppe_geloscht"), "success");
        } catch (e) { window.notify?.(t("u_loschen_fehlgeschlagen") + e.message, "error"); }
      });
    }
    contentEl.innerHTML = `<div style="color:var(--subtext)">Loading permissions…</div>`;
    try {
      const res = await api.getGrants(type, id);
      for (const g of res.grants || []) grants.set(gk(g.scope, g.perm), g.effect);
    } catch (e) {
      contentEl.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`;
      return;
    }
    drawSubjects();
    drawContent();
    updateSaveBar();
  }

  // ---------------------------------------------------------------
  // Permission editor (tabs)
  // ---------------------------------------------------------------
  function drawContent() {
    if (!selected) return;
    if (activeTab === "general") drawGeneral();
    else drawClients();
  }

  // Permissions that effectively mean full access - highlight them clearly so that
  // they are not granted by accident.
  const CRITICAL_PERMS = new Set(["super_admin", "admin"]);

  // Colour by what a permission allows: green = see, yellow = do/change,
  // red = delete / full access (catalog.levels from the backend).
  const LEVEL_COLOR = { see: "var(--online, #3ecf8e)", do: "#f5a524", danger: "var(--danger, #ff4d6d)" };
  const LEVEL_TIP = { see: "View", do: "Change / use", danger: "Delete / full access" };
  const levelOf = (perm) => catalog.levels?.[perm] || "do";

  // One row: label right-aligned up to a vertical line in the right third,
  // the Deny/—/Allow control left-aligned right of the line - that way it is
  // always clear which control belongs to which permission.
  function permRow(scope, perm, compact = false) {
    const critical = CRITICAL_PERMS.has(perm);
    const lv = levelOf(perm);
    return `<div class="pm-row" data-perm-row="${esc(perm)}" style="display:grid;grid-template-columns:minmax(0,2fr) 1px minmax(0,1fr);
         align-items:center;column-gap:12px;padding:${compact ? "3px" : "5px"} 0;border-bottom:1px solid var(--border);
         ${critical ? "background:rgba(255,77,109,.08);border-radius:4px" : ""}">
      <div style="text-align:right;font-size:${compact ? 12 : 13}px;min-width:0">
        <span style="overflow-wrap:anywhere">${esc(catalog.labels[perm] || perm)}</span>
        <span title="${esc(t(LEVEL_TIP[lv]))}" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${LEVEL_COLOR[lv]};margin-left:6px;vertical-align:middle"></span>
        <div style="color:var(--subtext);font-size:10.5px">${esc(perm)}</div>
        ${critical ? `<div style="color:var(--danger);font-size:11px;margin-top:1px">
          ${esc(t("Attention: unlocks ALL permissions - also on every client."))}</div>` : ""}</div>
      <div style="align-self:stretch;background:var(--border)"></div>
      <div style="text-align:left">${triState(scope, perm)}</div>
    </div>`;
  }

  // Folders: core areas first, then one folder per module (alphabetical).
  // The open state is remembered while the window is open.
  const openGroups = new Set(["core.session"]);
  function groupedRows(scope, perms, compact = false) {
    const groups = new Map();
    for (const p of perms) {
      const g = catalog.groups?.[p] || { id: "core.other", label: "Other" };
      if (!groups.has(g.id)) groups.set(g.id, { ...g, perms: [] });
      groups.get(g.id).perms.push(p);
    }
    const order = [...groups.values()].sort((a, b) => {
      const ca = a.id.startsWith("core."), cb = b.id.startsWith("core.");
      if (ca !== cb) return ca ? -1 : 1;
      if (ca) return CORE_ORDER.indexOf(a.id) - CORE_ORDER.indexOf(b.id);
      return a.label.localeCompare(b.label);
    });
    return order.map((g) => {
      const set = g.perms.filter((p) => getEffect(scope, p)).length;
      return `<details class="pm-group" data-group="${esc(g.id)}" ${openGroups.has(g.id) ? "open" : ""}
          style="border:1px solid var(--border);border-radius:8px;margin-bottom:8px;padding:4px 10px">
        <summary style="cursor:pointer;font-weight:600;font-size:13px;padding:4px 0;list-style:none">
          ${g.id.startsWith("module.") ? "🧩" : "📁"} ${esc(t(g.label))}
          <span style="color:var(--subtext);font-weight:400;font-size:11px">· ${g.perms.length}${set ? ` · ${set} ${esc(t("set"))}` : ""}</span>
        </summary>
        ${g.perms.map((p) => permRow(scope, p, compact)).join("")}
      </details>`;
    }).join("");
  }
  const CORE_ORDER = ["core.session", "core.clients", "core.users", "core.settings", "core.audit", "core.other"];
  contentEl.addEventListener("toggle", (e) => {
    const d = e.target;
    if (d?.classList?.contains("pm-group")) {
      if (d.open) openGroups.add(d.dataset.group); else openGroups.delete(d.dataset.group);
    }
  }, true);

  // Jump to a folder (e.g. from the module manager: "Permissions" of a module)
  function focusGroup(gid) {
    if (!gid) return;
    openGroups.add(gid);
    const d = contentEl.querySelector(`.pm-group[data-group="${CSS.escape(gid)}"]`);
    if (!d) { window.notify?.(t("This module has no own permissions."), "info", 4000); return; }
    if (d) { d.open = true; d.scrollIntoView({ block: "start", behavior: "smooth" }); d.style.outline = "2px solid var(--accent)"; setTimeout(() => { d.style.outline = ""; }, 1800); }
  }
  let pendingGroup = win?.props?.category || "";
  const onCat = (e) => { pendingGroup = e.detail || ""; if (activeTab !== "general") { activeTab = "general"; drawContent(); } focusGroup(pendingGroup); };
  window.addEventListener("rmm:perm-category", onCat);
  if (win?.key) import("../app/windowmanager.js").then((w) => w.registerCleanup?.(win.key, () => window.removeEventListener("rmm:perm-category", onCat))).catch(() => {});

  // Presets: set several grants at once.
  //   Admin     = EVERY single permission (global + all client permissions on
  //               the default client). The full-access wildcard "admin" stays a
  //               separate decision.
  //   View only = for visitors: only sign in, dashboard and see clients -
  //               no audit log, settings, source or permissions.
  const VIEW_ONLY_ALLOW = ["login", "see_dashboard", "restore_session", "access_clients"];
  const VIEW_ONLY_CLIENT = (perm) => /_view$|^c_screen_view$/.test(perm);
  function applyPreset(kind) {
    const DEF = catalog.default_client_scope || "*";
    if (kind === "admin") {
      for (const p of catalog.general) if (!CRITICAL_PERMS.has(p)) setEffect("global", p, "allow");
      for (const p of catalog.client || []) setEffect(DEF, p, "allow");
    } else if (kind === "view") {
      for (const p of catalog.general) setEffect("global", p, VIEW_ONLY_ALLOW.includes(p) ? "allow" : "");
      for (const p of catalog.client || []) setEffect(DEF, p, VIEW_ONLY_CLIENT(p) ? "allow" : "");
    }
    drawContent();
  }

  function drawGeneral() {
    contentEl.innerHTML = `
      <div style="max-width:820px">
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap">
          <span style="font-size:12px;color:var(--subtext)">${t("pm_presets")}:</span>
          <button class="btn" id="pm-preset-admin" title="${esc(t("Allows every single permission (globally and on all clients). Full access (admin) stays a separate switch."))}">👑 Admin</button>
          <button class="btn" id="pm-preset-view" title="${esc(t("For visitors: only sign in, dashboard and see clients."))}">👁️ ${t("pm_preset_view")}</button>
        </div>
        <p style="color:var(--subtext);font-size:13px;margin-top:0">
          ${t("pm_global_help")}
        </p>
        ${selected?.role === "admin" ? `
          <div style="background:rgba(245,165,36,.12);border:1px solid #f5a524;border-radius:8px;
               padding:8px 11px;font-size:12.5px;margin-bottom:10px">
            👑 ${t("pm_admin_note")}
          </div>` : ""}
        <div style="display:flex;gap:14px;font-size:11.5px;color:var(--subtext);margin:4px 0 10px;flex-wrap:wrap">
          <span><span style="color:${LEVEL_COLOR.see}">●</span> ${esc(t("View"))}</span>
          <span><span style="color:${LEVEL_COLOR.do}">●</span> ${esc(t("Change / use"))}</span>
          <span><span style="color:${LEVEL_COLOR.danger}">●</span> ${esc(t("Delete / full access"))}</span>
        </div>
        ${groupedRows("global", catalog.general)}
      </div>`;
    if (pendingGroup) { focusGroup(pendingGroup); pendingGroup = ""; }
    contentEl.querySelector("#pm-preset-admin")?.addEventListener("click", () => applyPreset("admin"));
    contentEl.querySelector("#pm-preset-view")?.addEventListener("click", () => applyPreset("view"));
  }

  function drawClients() {
    const clients = state.clients || [];
    const q = clientSearch.toLowerCase();
    const filtered = clients.filter((c) =>
      !q || `${c.hostname} ${c.ip || ""}`.toLowerCase().includes(q));

    const DEF = catalog.default_client_scope || "*";
    // Show Proxmox permissions (module "proxmox") only where they take effect:
    // in the block "Default Proxmox" and for agents WITH a connected Proxmox.
    const PVE = new Set(catalog.pve || []);
    const PVE_SCOPE = catalog.default_pve_scope || "pve:*";
    const pveClients = new Set(catalog.pve_clients || []);
    const permsFor = (cid) => (catalog.client || []).filter((p) => !PVE.has(p) || (cid && pveClients.has(cid)));
    const pveRows = [...PVE].map((p) => permRow(PVE_SCOPE, p, true)).join("");
    const defRows = groupedRows(DEF, permsFor(null), true);

    contentEl.innerHTML = `
      <div>
        <p style="color:var(--subtext);font-size:13px;margin-top:0">
          ${t("pm_client_help")}
        </p>

        <details class="panel" style="margin-bottom:12px;padding:8px 12px;border-color:var(--accent)" open>
          <summary style="cursor:pointer;font-size:13px;font-weight:700;list-style:none">
            ⭐ ${t("pm_default_client")} <span style="color:var(--subtext);font-weight:400;font-size:11px">
              — ${t("pm_all_clients")}</span>
          </summary>
          <p style="color:var(--subtext);font-size:12px;margin:6px 0 8px">
            ${t("pm_default_help")}
          </p>
          <div>${defRows}</div>
        </details>

        ${PVE.size ? `<details class="panel" style="margin-bottom:12px;padding:8px 12px;border-color:var(--accent)">
          <summary style="cursor:pointer;font-size:13px;font-weight:700;list-style:none">
            🖧 Standard-Proxmox <span style="color:var(--subtext);font-weight:400;font-size:11px">
              — all agents with a connected Proxmox (${pveClients.size})</span>
          </summary>
          <p style="color:var(--subtext);font-size:12px;margin:6px 0 8px">
            Applies to every agent for which a Proxmox connection is set up. "Deny" on a single
            agent beats it. You share single VMs/LXCs in the Proxmox dashboard under "Shares".
          </p>
          <div>${pveRows}</div>
        </details>` : ""}

        ${(catalog.client_groups || []).length ? `<div style="font-size:12.5px;font-weight:600;margin:0 0 6px">🏷️ ${esc(t("Client groups"))}</div>
          ${catalog.client_groups.map((g) => `<details class="panel" style="margin-bottom:8px;padding:8px 12px;border-left:3px solid ${esc(g.color || "var(--accent)")}">
            <summary style="cursor:pointer;font-size:13px;font-weight:600;list-style:none">
              👥 ${esc(g.name)} <span style="color:var(--subtext);font-weight:400;font-size:11px">— ${esc(t("applies to {n} clients", { n: g.members }))}</span></summary>
            <div style="margin-top:8px">${groupedRows(g.scope, permsFor(null), true)}</div></details>`).join("")}` : ""}

        <div style="font-size:12.5px;font-weight:600;margin:0 0 6px">${t("pm_single_clients")}</div>
        <input type="text" id="pm-client-search" placeholder="${t("pm_search_client")}" value="${esc(clientSearch)}"
          style="width:100%;max-width:360px;margin-bottom:10px" />
        <div id="pm-client-list"></div>
      </div>`;

    const search = contentEl.querySelector("#pm-client-search");
    search.addEventListener("input", () => {
      clientSearch = search.value;
      // only re-render the list, keep the focus
      renderClientList();
    });

    function renderClientList() {
      const q2 = clientSearch.toLowerCase();
      const list = (state.clients || []).filter((c) =>
        !q2 || `${c.hostname} ${c.ip || ""}`.toLowerCase().includes(q2));
      const listEl = contentEl.querySelector("#pm-client-list");
      if (!list.length) {
        listEl.innerHTML = `<div style="color:var(--subtext);font-size:12px">No clients found.</div>`;
        return;
      }
      listEl.innerHTML = list.map((c) => {
        const rows = permsFor(c.id).map((p) => permRow(c.id, p, true)).join("");
        return `<details class="panel" style="margin-bottom:8px;padding:8px 12px">
          <summary style="cursor:pointer;font-size:13px;font-weight:600;list-style:none">
            <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${c.online ? "var(--online)" : "var(--subtext)"};margin-right:6px"></span>
            ${esc(c.hostname)} <span style="color:var(--subtext);font-weight:400;font-size:11px">${esc(c.ip || "")}</span>
            ${pveClients.has(c.id) ? `<span style="font-size:10.5px;color:var(--accent);margin-left:6px">🖧 Proxmox</span>` : ""}
          </summary>
          <div style="margin-top:8px">${rows}</div>
        </details>`;
      }).join("");
    }
    renderClientList();
  }

  // Tab switcher
  tabsEl.querySelectorAll("[data-pt]").forEach((b) =>
    b.addEventListener("click", () => {
      activeTab = b.dataset.pt;
      tabsEl.querySelectorAll("[data-pt]").forEach((x) => x.classList.toggle("active", x === b));
      drawContent();
    })
  );

  // Save / discard
  body.querySelector("#pm-save").addEventListener("click", async () => {
    if (!selected) return;
    const payload = [];
    for (const [key, effect] of grants.entries()) {
      const [scope, perm] = key.split("|");
      payload.push({ scope, perm, effect });
    }
    try {
      await api.setGrants(selected.type, selected.id, payload);
      dirty = false;
      updateSaveBar();
      window.notify?.("Permissions saved", "success");

      // Update at once instead of waiting for a reload (Ctrl+F5):
      // 1) Fetch the subject list again - it contains the effective ADMIN status
      //    (is_admin / admin_via), which can change through 'super_admin'.
      try {
        // Fetch the matching list depending on the kind (group permissions can change the
        // admin status of the MEMBERS, therefore both there).
        if (selected.type === "group") {
          [subjects.group, subjects.user] = await Promise.all([api.getGroups(), api.getUsers()]);
        } else {
          subjects.user = await api.getUsers();
        }
        const subj = (subjects[selected.type] || []).find((x) => x.id === selected.id);
        if (subj) { selected.role = subj.role; selected.is_admin = subj.is_admin; }
        drawSubjects();
        drawContent();
      } catch {}
      // 2) If the own account changed (directly or via a group),
      //    also update the user menu, start menu and sidebar.
      //    Dynamic import: app.js already loads this file - a static
      //    import would be a circular reference.
      try {
        const { refreshPermissionsUi } = await import("../app/app.js");
        await refreshPermissionsUi();
      } catch (e) { try { console.error("[perms] UI-Refresh:", e); } catch {} }
    } catch (e) {
      window.notify?.(t("u_speichern_fehlgeschlagen") + e.message, "error");
    }
  });
  body.querySelector("#pm-reset").addEventListener("click", () => {
    if (selected) selectSubject(selected.type, selected.id, selected.name);
  });

  // Switch the subject kind + search
  body.querySelector("#pm-kind-user").addEventListener("click", () => { subjectKind = "user"; drawSubjects(); });
  body.querySelector("#pm-kind-group").addEventListener("click", () => { subjectKind = "group"; drawSubjects(); });
  body.querySelector("#pm-subj-search").addEventListener("input", (e) => { subjSearch = e.target.value; drawSubjects(); });

  // ---------------------------------------------------------------
  // Initial laden
  // ---------------------------------------------------------------
  (async () => {
    try {
      const [cat, users, groups, realmList] = await Promise.all([
        api.getPermissionCatalog(),
        api.getUsers().catch(() => []),
        api.getGroups().catch(() => []),
        api.getRealms().catch(() => []),
      ]);
      catalog = cat;
      subjects.user = users;
      subjects.group = groups;
      realms = realmList || [];
      drawSubjects();
    } catch (e) {
      subjListEl.innerHTML = `<div style="color:var(--danger);font-size:12px;padding:8px">${esc(e.message)}</div>`;
    }
  })();
}
