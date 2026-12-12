// toolbox.js (module "toolbox") - collection of useful admin websites
// -------------------------------------------------------------------
// Built-in list (ISO downloads, boot media, drivers, diagnostics, ...),
// shared entries (right "manage_toolbox") and personal entries per user.
// A click opens the page in a new tab; with the module "browser" also in the
// dashboard browser. Texts are English, autotrans translates them.

import { moduleRequest } from "/js/app/modules.js";
import { isModuleOn, openWebsiteEntry } from "/js/app/modules.js";
import { esc, uiConfirm, uiModal } from "/js/app/utils.js";

const LS_MODE = "toolbox.openMode";

export function renderToolbox(body) {
  let data = null;
  let cat = "all";
  let showHidden = false;

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%;background:var(--panel);min-width:0">
      <div style="display:flex;gap:8px;align-items:center;padding:10px 14px;border-bottom:1px solid var(--border);flex-wrap:wrap">
        <input type="search" class="tb-q" placeholder="Search…" style="flex:1;min-width:180px" />
        <label class="tb-modewrap" style="display:none;font-size:12px;color:var(--subtext);align-items:center;gap:5px">
          <input type="checkbox" class="tb-internal" /> Open in the dashboard browser</label>
        <button class="btn btn-sm tb-add">➕ Add link</button>
      </div>
      <div style="display:flex;flex:1;min-height:0">
        <div class="tb-cats" style="width:210px;flex-shrink:0;overflow:auto;border-right:1px solid var(--border);padding:8px"></div>
        <div class="tb-list" style="flex:1;overflow:auto;padding:12px 14px"></div>
      </div>
    </div>`;

  const $ = (s) => body.querySelector(s);

  if (isModuleOn("browser")) {
    $(".tb-modewrap").style.display = "flex";
    $(".tb-internal").checked = localStorage.getItem(LS_MODE) === "internal";
    $(".tb-internal").addEventListener("change", (e) => localStorage.setItem(LS_MODE, e.target.checked ? "internal" : "tab"));
  }

  function all() {
    if (!data) return [];
    return [...data.mine, ...data.shared, ...data.builtin];
  }

  function catLabel(id) {
    const c = data.categories.find((x) => x.id === id);
    return c ? `${c.icon} ${c.label}` : id;
  }

  function drawCats() {
    const items = all();
    const own = [...new Set([...data.mine, ...data.shared].map((e) => e.category))].sort();
    const count = (fn) => items.filter(fn).length;
    const btn = (id, label, n, noI18n) => `
      <div data-cat="${esc(id)}" style="padding:6px 8px;border-radius:6px;cursor:pointer;font-size:13px;display:flex;justify-content:space-between;gap:6px;
        ${cat === id ? "background:var(--panel-2);font-weight:600" : ""}">
        <span ${noI18n ? "data-no-i18n" : ""}>${esc(label)}</span><span style="color:var(--subtext);font-size:11px">${n}</span></div>`;
    $(".tb-cats").innerHTML =
      btn("all", "All", items.filter((e) => !e.hidden).length) +
      (data.mine.length ? btn("@mine", "⭐ My links", data.mine.length) : "") +
      (data.shared.length ? btn("@shared", "👥 Shared links", data.shared.length) : "") +
      `<div style="height:8px"></div>` +
      data.categories.map((c) => btn(c.id, `${c.icon} ${c.label}`, count((e) => e.category === c.id && !e.hidden))).join("") +
      own.filter((o) => !data.categories.some((c) => c.id === o)).map((o) => btn(o, `📁 ${o}`, count((e) => e.category === o), true)).join("") +
      (data.can_manage ? `<label style="display:flex;gap:5px;align-items:center;font-size:11px;color:var(--subtext);margin-top:12px;padding:0 6px">
        <input type="checkbox" class="tb-showhidden" ${showHidden ? "checked" : ""}/> Show hidden entries</label>` : "");
    body.querySelectorAll("[data-cat]").forEach((el) => el.addEventListener("click", () => { cat = el.dataset.cat; draw(); }));
    $(".tb-showhidden")?.addEventListener("change", (e) => { showHidden = e.target.checked; draw(); });
  }

  function visible() {
    const q = $(".tb-q").value.trim().toLowerCase();
    return all().filter((e) => {
      if (e.hidden && !showHidden) return false;
      if (cat === "@mine" && e.source !== "mine") return false;
      if (cat === "@shared" && e.source !== "shared") return false;
      if (!cat.startsWith("@") && cat !== "all" && e.category !== cat) return false;
      if (!q) return true;
      return [e.name, e.url, e.description, e.category].some((x) => (x || "").toLowerCase().includes(q));
    });
  }

  function card(e) {
    const own = e.source === "mine" || (e.source === "shared" && data.can_manage);
    let host = "";
    try { host = new URL(e.url).host; } catch { host = e.url; }
    return `
      <div class="tb-card" data-id="${esc(e.id)}" style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:4px;
        cursor:pointer;background:var(--panel-2);${e.hidden ? "opacity:0.45" : ""}">
        <div style="display:flex;gap:8px;align-items:center">
          <span style="font-size:18px">${esc(e.icon || "🔗")}</span>
          <strong style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" data-no-i18n>${esc(e.name)}</strong>
          ${e.source === "shared" ? `<span title="Shared link" style="font-size:11px">👥</span>` : ""}
          ${own ? `<button class="btn btn-sm btn-icon" data-edit="${esc(e.id)}" title="Edit">✏️</button>
                   <button class="btn btn-sm btn-icon" data-del="${esc(e.id)}" title="Delete">🗑️</button>` : ""}
          ${e.source === "builtin" && data.can_manage ? `<button class="btn btn-sm btn-icon" data-hide="${esc(e.id)}" title="${e.hidden ? "Show for everybody" : "Hide for everybody"}">${e.hidden ? "👁️" : "🙈"}</button>` : ""}
        </div>
        <div style="font-size:12px;color:var(--subtext);line-height:1.4" ${e.source === "builtin" ? "" : "data-no-i18n"}>${esc(e.description || "")}</div>
        <div style="font-size:11px;color:var(--accent);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" data-no-i18n>${esc(host)}</div>
      </div>`;
  }

  function drawList() {
    const items = visible();
    const listEl = $(".tb-list");
    if (!items.length) {
      listEl.innerHTML = `<div style="color:var(--subtext);font-size:13px">No entries found.</div>`;
      return;
    }
    // Group by category in the "all" view, a flat grid otherwise.
    const groups = new Map();
    for (const e of items) {
      const key = cat === "all" ? e.category : "_";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    listEl.innerHTML = [...groups.entries()].map(([key, list]) => `
      ${key !== "_" ? `<div style="font-weight:600;margin:4px 0 8px" ${data.categories.some((c) => c.id === key) ? "" : "data-no-i18n"}>${esc(catLabel(key))}</div>` : ""}
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px;margin-bottom:16px">
        ${list.map(card).join("")}</div>`).join("");

    listEl.querySelectorAll(".tb-card").forEach((el) => el.addEventListener("click", (ev) => {
      if (ev.target.closest("button")) return;
      const e = all().find((x) => x.id === el.dataset.id);
      if (!e) return;
      const internal = isModuleOn("browser") && $(".tb-internal").checked;
      openWebsiteEntry({ url: e.url, name: e.name, open_mode: internal ? "internal" : "tab" });
    }));
    listEl.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () =>
      editDialog(all().find((x) => x.id === b.dataset.edit))));
    listEl.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      const e = all().find((x) => x.id === b.dataset.del);
      if (!e || !(await uiConfirm(`Delete "${e.name}"?`, { danger: true }))) return;
      try {
        await moduleRequest(`/api/toolbox/entries/${encodeURIComponent(e.id)}?scope=${e.source === "shared" ? "shared" : "mine"}`, { method: "DELETE" });
        load();
      } catch (err) { window.notify?.(err.message, "error"); }
    }));
    listEl.querySelectorAll("[data-hide]").forEach((b) => b.addEventListener("click", async () => {
      const e = all().find((x) => x.id === b.dataset.hide);
      if (!e) return;
      try {
        await moduleRequest(`/api/toolbox/builtin/${encodeURIComponent(e.id)}`, { method: "PUT", body: JSON.stringify({ hidden: !e.hidden }) });
        load();
      } catch (err) { window.notify?.(err.message, "error"); }
    }));
  }

  function draw() {
    if (!data) return;
    drawCats();
    drawList();
  }

  function editDialog(entry) {
    const isNew = !entry;
    const e = entry || { name: "", url: "https://", category: "", description: "", source: "mine" };
    const cats = [...new Set([...data.mine, ...data.shared].map((x) => x.category))].sort();
    const m = uiModal(isNew ? "Add link" : "Edit link", `
      <div class="form-row"><label>Name</label><input class="tbe-name" value="${esc(e.name)}" maxlength="120" data-no-i18n /></div>
      <div class="form-row"><label>Address</label><input class="tbe-url" value="${esc(e.url)}" data-no-i18n /></div>
      <div class="form-row"><label>Category</label><input class="tbe-cat" list="tbe-cats" value="${esc(e.category)}" placeholder="Own links" data-no-i18n />
        <datalist id="tbe-cats">${cats.map((c) => `<option value="${esc(c)}">`).join("")}</datalist></div>
      <div class="form-row"><label>Description</label><input class="tbe-desc" value="${esc(e.description)}" maxlength="300" data-no-i18n /></div>
      ${isNew && data.can_manage ? `<label style="display:flex;gap:6px;align-items:center;font-size:12px;margin:6px 0">
        <input type="checkbox" class="tbe-shared" /> Shared link (everybody sees it)</label>` : ""}
      <div class="tbe-err" style="color:var(--danger);font-size:12px;min-height:16px"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button class="btn" data-cancel>Cancel</button><button class="btn-primary tbe-save">💾 Save</button></div>`, { width: 460 });
    m.el.querySelector(".tbe-save").addEventListener("click", async () => {
      const scope = isNew ? (m.el.querySelector(".tbe-shared")?.checked ? "shared" : "mine") : (e.source === "shared" ? "shared" : "mine");
      const payload = {
        name: m.el.querySelector(".tbe-name").value, url: m.el.querySelector(".tbe-url").value,
        category: m.el.querySelector(".tbe-cat").value, description: m.el.querySelector(".tbe-desc").value, scope,
      };
      try {
        await moduleRequest(isNew ? "/api/toolbox/entries" : `/api/toolbox/entries/${encodeURIComponent(e.id)}`,
          { method: isNew ? "POST" : "PUT", body: JSON.stringify(payload) });
        m.close();
        load();
      } catch (err) { m.el.querySelector(".tbe-err").textContent = err.message; }
    });
  }

  $(".tb-q").addEventListener("input", drawList);
  $(".tb-q").addEventListener("keydown", (e) => e.stopPropagation());
  $(".tb-add").addEventListener("click", () => data && editDialog(null));

  async function load() {
    try {
      data = await moduleRequest("/api/toolbox");
      draw();
    } catch (e) {
      $(".tb-list").innerHTML = `<div style="color:var(--danger)">❌ ${esc(e.message)}</div>`;
    }
  }
  load();
}
