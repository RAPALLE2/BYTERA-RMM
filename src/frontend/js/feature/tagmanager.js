// tagmanager.js - "Tags & groups" (backend: router/tags_routes.py)
// -----------------------------------------------------------------
// Tags:    list of all tags with count + colour, rename, delete, set/remove
//          for many clients at once, filter the sidebar.
// Groups:  client groups (a client can be in several), members, and their
//          own permissions (scope "cg:<id>") in the permissions app.
// Tags and groups can be used as targets ("tag:<name>", "cgroup:<id>") in
// automations, bulk shell and notification rules.
import { api, getToken } from "../app/api.js";
import { state } from "../app/state.js";
import { esc, uiConfirm, uiPrompt, uiModal } from "../app/utils.js";
import { t } from "../app/i18n.js";
import { emptyState, errorState, delayedSpinner, plural } from "../app/uistates.js";

async function rq(path, opts = {}) {
  const headers = { Authorization: "Bearer " + (getToken() || "") };
  let body = opts.body;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  const r = await fetch("/api" + path, { ...opts, headers, body });
  if (!r.ok) { let m = `${t("Error")} ${r.status}`; try { m = (await r.json()).detail || m; } catch { /* */ } throw new Error(m); }
  return r.json();
}

export async function loadTagColors() {
  try { const d = await rq("/tags"); window.__tagColors = Object.fromEntries(d.tags.filter((x) => x.color).map((x) => [x.name, x.color])); }
  catch { /* no permission / offline */ }
}

function clientPicker(selected = new Set()) {
  const clients = (state.clients || []).slice().sort((a, b) => String(a.hostname).localeCompare(String(b.hostname)));
  return `<input type="search" data-cp-search placeholder="${esc(t("Search clients …"))}" style="width:100%;margin-bottom:6px">
    <div style="display:flex;gap:6px;margin-bottom:6px"><button type="button" class="btn btn-sm" data-cp-all>${esc(t("Select all shown"))}</button>
      <button type="button" class="btn btn-sm" data-cp-none>${esc(t("Select none"))}</button></div>
    <div data-cp-list style="max-height:300px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:4px 8px">
    ${clients.map((c) => `<label data-cp-row="${esc(`${c.hostname} ${c.ip || ""} ${c.tags || ""}`.toLowerCase())}" style="display:flex;gap:6px;align-items:center;padding:2px 0;font-size:13px">
      <input type="checkbox" value="${esc(c.id)}" ${selected.has(c.id) ? "checked" : ""} style="width:auto">
      <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.hostname)}</span>
      <span style="color:var(--subtext);font-size:11px">${esc(c.tags || "")}</span></label>`).join("") || `<span style="color:var(--subtext)">${esc(t("No clients."))}</span>`}</div>`;
}
function wirePicker(root) {
  const s = root.querySelector("[data-cp-search]");
  s?.addEventListener("input", () => {
    const q = s.value.toLowerCase();
    root.querySelectorAll("[data-cp-row]").forEach((r) => { r.style.display = !q || r.dataset.cpRow.includes(q) ? "" : "none"; });
  });
  root.querySelector("[data-cp-all]")?.addEventListener("click", () => root.querySelectorAll("[data-cp-row]").forEach((r) => { if (r.style.display !== "none") r.querySelector("input").checked = true; }));
  root.querySelector("[data-cp-none]")?.addEventListener("click", () => root.querySelectorAll("[data-cp-row] input").forEach((i) => { i.checked = false; }));
  return () => [...root.querySelectorAll("[data-cp-row] input:checked")].map((i) => i.value);
}

async function refreshClients() {
  try { state.clients = await api.getClients(); (await import("../app/sidebar.js")).renderSidebar(); } catch { /* */ }
}

export function renderTagManager(body) {
  let tab = "tags";
  let tags = null, groups = null, err = "", manage = false;
  body.innerHTML = `<div style="display:flex;flex-direction:column;height:100%">
    <div class="tab-bar" style="padding:8px 12px 0;gap:6px">
      <button class="tab-btn" data-tab="tags">🏷️ ${esc(t("Tags"))}</button>
      <button class="tab-btn" data-tab="groups">👥 ${esc(t("Client groups"))}</button>
      <span style="flex:1"></span>
      <button class="btn btn-sm btn-primary" data-new></button>
    </div>
    <div data-body style="flex:1;overflow:auto;padding:12px;position:relative"></div></div>`;
  const el = body.querySelector("[data-body]");

  async function load() {
    const done = delayedSpinner(el);
    err = "";
    try {
      const [a, b] = await Promise.all([rq("/tags"), rq("/client-groups")]);
      tags = a.tags; groups = b.groups; manage = a.manage || b.manage;
      window.__tagColors = Object.fromEntries(tags.filter((x) => x.color).map((x) => [x.name, x.color]));
    } catch (e) { err = e.message; }
    await done();
    draw();
  }

  function draw() {
    body.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    const nb = body.querySelector("[data-new]");
    nb.textContent = tab === "tags" ? `🏷️ ${t("Tag clients …")}` : `＋ ${t("Client group")}`;
    nb.style.display = manage ? "" : "none";
    if (err) { el.innerHTML = errorState(t("Loading tags and groups failed"), { message: err }); el.querySelector("[data-ui-retry]").onclick = load; return; }
    if (!tags) { el.innerHTML = `<div style="color:var(--subtext)">${esc(t("Loading …"))}</div>`; return; }
    if (tab === "tags") drawTags(); else drawGroups();
  }

  function drawTags() {
    if (!tags.length) {
      el.innerHTML = emptyState({ icon: "🏷️", title: t("No tags yet"), text: t("Tags group clients across folders, e.g. printer, production, hall 2."), action: manage ? t("Tag clients") : "" });
      el.querySelector("[data-ui-action]")?.addEventListener("click", () => assignDialog(""));
      return;
    }
    el.innerHTML = `<div style="font-size:12px;color:var(--subtext);margin-bottom:8px">${esc(t("Click a tag to show only its clients in the sidebar."))}</div>
      ${tags.map((tg) => `<div style="display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;gap:10px;align-items:center;padding:7px 0;border-bottom:1px solid var(--border)">
        <input type="color" data-color="${esc(tg.name)}" value="${esc(tg.color || "#8899aa")}" ${manage ? "" : "disabled"} title="${esc(t("Colour"))}" style="width:28px;height:22px;padding:0;border:0;background:none">
        <button class="btn btn-ghost" data-filter="${esc(tg.name)}" style="justify-self:start;max-width:100%;overflow:hidden;text-overflow:ellipsis" title="${esc(t("Filter the sidebar"))}">🏷️ ${esc(tg.name)}</button>
        <span style="color:var(--subtext);font-size:12px">${esc(plural(tg.count, "client", "clients"))}</span>
        <span style="white-space:nowrap">${manage ? `<button class="btn btn-sm" data-assign="${esc(tg.name)}" title="${esc(t("Set or remove for several clients"))}">👥</button>
          <button class="btn btn-sm" data-rename="${esc(tg.name)}" title="${esc(t("Rename everywhere"))}">✎</button>
          <button class="btn btn-sm btn-danger" data-del="${esc(tg.name)}" title="${esc(t("Remove from all clients"))}">🗑</button>` : ""}</span>
      </div>`).join("")}`;
    el.querySelectorAll("[data-filter]").forEach((b) => b.addEventListener("click", async () => {
      state.tagFilter = { type: "tag", name: b.dataset.filter };
      (await import("../app/sidebar.js")).renderSidebar();
    }));
    el.querySelectorAll("[data-color]").forEach((i) => i.addEventListener("change", async () => {
      try { await rq(`/tags/${encodeURIComponent(i.dataset.color)}`, { method: "PUT", body: { color: i.value } }); await load(); (await import("../app/sidebar.js")).renderSidebar(); }
      catch (e) { window.notify?.(e.message, "error"); }
    }));
    el.querySelectorAll("[data-assign]").forEach((b) => b.addEventListener("click", () => assignDialog(b.dataset.assign)));
    el.querySelectorAll("[data-rename]").forEach((b) => b.addEventListener("click", async () => {
      const nn = await uiPrompt(t("Rename tag"), { value: b.dataset.rename, description: t("The tag is renamed on all clients and in automation/notification targets.") });
      if (!nn || nn === b.dataset.rename) return;
      try { const r = await rq(`/tags/${encodeURIComponent(b.dataset.rename)}`, { method: "PUT", body: { new_name: nn } });
        window.notify?.(t("Renamed on {n} clients.", { n: r.clients }), "success"); await refreshClients(); load(); }
      catch (e) { window.notify?.(e.message, "error"); }
    }));
    el.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await uiConfirm(t("Remove tag “{name}” from all clients?", { name: b.dataset.del }), { danger: true, okText: t("Remove") }))) return;
      try { await rq(`/tags/${encodeURIComponent(b.dataset.del)}`, { method: "DELETE" }); await refreshClients(); load(); }
      catch (e) { window.notify?.(e.message, "error"); }
    }));
  }

  function assignDialog(tag) {
    const has = new Set((state.clients || []).filter((c) => String(c.tags || "").split(",").map((x) => x.trim()).includes(tag)).map((c) => c.id));
    const m = uiModal(t("Tag clients"), `<div class="form-row"><label>${esc(t("Tag"))}</label>
        <input data-tagname value="${esc(tag)}" list="tm-tags" maxlength="40" placeholder="${esc(t("e.g. printer"))}">
        <datalist id="tm-tags">${tags.map((x) => `<option value="${esc(x.name)}">`).join("")}</datalist></div>
      <div class="form-row"><label>${esc(t("Clients with this tag"))}</label>${clientPicker(has)}</div>
      <div data-err class="ui-error" hidden></div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px">
        <button class="btn" data-cancel>${esc(t("Cancel"))}</button><button class="btn btn-primary" data-save>${esc(t("Save"))}</button></div>`, { width: 520 });
    const picked = wirePicker(m.el);
    const tagIn = m.el.querySelector("[data-tagname]");
    tagIn.addEventListener("change", () => {
      const tg = tagIn.value.trim();
      m.el.querySelectorAll("[data-cp-row] input").forEach((i) => {
        const c = state.clients.find((x) => x.id === i.value);
        i.checked = String(c?.tags || "").split(",").map((x) => x.trim()).includes(tg);
      });
    });
    m.el.querySelector("[data-save]").addEventListener("click", async () => {
      const tg = tagIn.value.trim();
      const errEl = m.el.querySelector("[data-err]");
      if (!tg || tg.includes(",")) { errEl.textContent = "⚠ " + t("Please enter a tag name without a comma."); errEl.hidden = false; return; }
      const want = new Set(picked());
      const before = new Set((state.clients || []).filter((c) => String(c.tags || "").split(",").map((x) => x.trim()).includes(tg)).map((c) => c.id));
      const add = [...want].filter((x) => !before.has(x));
      const rem = [...before].filter((x) => !want.has(x));
      try {
        if (add.length) await rq("/tags/assign", { method: "POST", body: { tag: tg, client_ids: add, mode: "add" } });
        if (rem.length) await rq("/tags/assign", { method: "POST", body: { tag: tg, client_ids: rem, mode: "remove" } });
        m.close(); window.notify?.(t("Tag updated: +{a} / −{r} clients.", { a: add.length, r: rem.length }), "success");
        await refreshClients(); load();
      } catch (e) { errEl.textContent = "⚠ " + e.message; errEl.hidden = false; }
    });
  }

  function drawGroups() {
    if (!groups.length) {
      el.innerHTML = emptyState({ icon: "👥", title: t("No client groups yet"), text: t("A client can be in several groups. Each group gets its own permissions per user."), action: manage ? t("Create client group") : "" });
      el.querySelector("[data-ui-action]")?.addEventListener("click", () => groupDialog(null));
      return;
    }
    el.innerHTML = groups.map((g) => `<div class="panel" style="padding:10px 12px;margin-bottom:8px;border-left:3px solid ${esc(g.color || "var(--accent)")}">
      <div style="display:flex;gap:8px;align-items:center">
        <b style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis">👥 ${esc(g.name)}</b>
        <span style="color:var(--subtext);font-size:12px">${esc(plural(g.members.length, "client", "clients"))}</span>
        <button class="btn btn-sm" data-gfilter="${esc(g.id)}" title="${esc(t("Filter the sidebar"))}">🔎</button>
        <button class="btn btn-sm" data-gperm="${esc(g.id)}" title="${esc(t("Permissions of this group"))}">🔐</button>
        ${manage ? `<button class="btn btn-sm" data-gedit="${esc(g.id)}">✎</button><button class="btn btn-sm btn-danger" data-gdel="${esc(g.id)}">🗑</button>` : ""}
      </div>
      ${g.note ? `<div style="font-size:12px;color:var(--subtext);margin-top:3px">${esc(g.note)}</div>` : ""}
      <div style="font-size:12px;margin-top:6px;color:var(--subtext)" class="ui-clamp2">${esc(g.members.map((id) => state.clients.find((c) => c.id === id)?.hostname || "?").join(", ") || t("no members yet"))}</div>
    </div>`).join("");
    el.querySelectorAll("[data-gfilter]").forEach((b) => b.addEventListener("click", async () => {
      const g = groups.find((x) => x.id === b.dataset.gfilter);
      state.tagFilter = { type: "group", name: g.name, members: g.members };
      (await import("../app/sidebar.js")).renderSidebar();
    }));
    el.querySelectorAll("[data-gperm]").forEach((b) => b.addEventListener("click", async () => {
      const w = await import("../app/windowmanager.js");
      w.openWindow({ key: "permissions", appId: "permissions", title: "Permissions", w: 980, h: 680 });
      window.notify?.(t("Pick a user or group, then the tab “Clients” → “Client groups”."), "info", 6000);
    }));
    el.querySelectorAll("[data-gedit]").forEach((b) => b.addEventListener("click", () => groupDialog(groups.find((x) => x.id === b.dataset.gedit))));
    el.querySelectorAll("[data-gdel]").forEach((b) => b.addEventListener("click", async () => {
      const g = groups.find((x) => x.id === b.dataset.gdel);
      if (!(await uiConfirm(t("Delete client group “{name}”? Its permissions are removed, the clients stay.", { name: g.name }), { danger: true, okText: t("Delete") }))) return;
      try { await rq(`/client-groups/${g.id}`, { method: "DELETE" }); load(); } catch (e) { window.notify?.(e.message, "error"); }
    }));
  }

  function groupDialog(g) {
    const m = uiModal(g ? t("Edit client group") : t("New client group"), `
      <div class="form-row"><label>${esc(t("Name"))}</label><input data-gname maxlength="60" value="${esc(g?.name || "")}"></div>
      <div class="form-row" style="display:flex;gap:10px"><div style="flex:1"><label>${esc(t("Note"))}</label><input data-gnote maxlength="300" value="${esc(g?.note || "")}" style="width:100%"></div>
        <div><label>${esc(t("Colour"))}</label><input type="color" data-gcolor value="${esc(g?.color || "#2dd4bf")}"></div></div>
      <div class="form-row"><label>${esc(t("Members"))}</label>${clientPicker(new Set(g?.members || []))}</div>
      <div data-err class="ui-error" hidden></div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px">
        <button class="btn" data-cancel>${esc(t("Cancel"))}</button><button class="btn btn-primary" data-save>${esc(t("Save"))}</button></div>`, { width: 540 });
    const picked = wirePicker(m.el);
    m.el.querySelector("[data-save]").addEventListener("click", async () => {
      const name = m.el.querySelector("[data-gname]").value.trim();
      const errEl = m.el.querySelector("[data-err]");
      if (!name) { errEl.textContent = "⚠ " + t("Please enter a name"); errEl.hidden = false; return; }
      try {
        const payload = { name, note: m.el.querySelector("[data-gnote]").value, color: m.el.querySelector("[data-gcolor]").value };
        const saved = g ? await rq(`/client-groups/${g.id}`, { method: "PUT", body: payload }) : await rq("/client-groups", { method: "POST", body: payload });
        await rq(`/client-groups/${saved.id}/members`, { method: "PUT", body: { client_ids: picked() } });
        m.close(); load();
      } catch (e) { errEl.textContent = "⚠ " + e.message; errEl.hidden = false; }
    });
  }

  body.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.tab; draw(); }));
  body.querySelector("[data-new]").addEventListener("click", () => (tab === "tags" ? assignDialog("") : groupDialog(null)));
  draw();
  load();
}
