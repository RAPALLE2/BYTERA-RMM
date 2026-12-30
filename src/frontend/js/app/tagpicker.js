// tagpicker.js (Core) - shared pickers for tags and targets
// ---------------------------------------------------------
// tagInput(host, {value, onChange})
//   Tags of ONE client as coloured chips: × removes, typing shows suggestions
//   (existing tags with colour + count), Enter / comma / Tab adds - also new tags.
//   Backspace in the empty field removes the last chip. -> {get(), set(list)}
//
// targetPicker(host, {selected, cls, targets, clients, clientsOnly, height})
//   Choose clients, tags ("tag:<name>") and client groups ("cgroup:<id>"):
//   search, filter chips (all / tags / groups / clients / selected), "select all
//   shown" / "none", a summary of the selection as chips on top. It renders
//   ordinary checkboxes with the class `cls` - forms that read
//   `.cls:checked` keep working unchanged. -> {get(), set(list), refresh()}
//
// loadTargets() caches GET /api/targets (tags + client groups with members).
import { esc } from "./utils.js";
import { t } from "./i18n.js";
import { state } from "./state.js";
import { getToken } from "./api.js";

const STYLE = `
.tp-chip { display:inline-flex; align-items:center; gap:4px; border:1px solid var(--tp-c,var(--border)); color:var(--tp-c,var(--text));
  background:color-mix(in srgb,var(--tp-c,var(--border)) 14%,transparent); border-radius:999px; padding:1px 8px; font-size:12px; line-height:20px; max-width:100%; }
.tp-chip b { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.tp-chip button { background:none; border:0; color:inherit; cursor:pointer; padding:0 0 0 2px; font-size:13px; line-height:1; opacity:.7; }
.tp-chip button:hover { opacity:1; }
.tp-dot { width:8px; height:8px; border-radius:50%; background:var(--tp-c,var(--subtext)); flex:none; }
.tp-input { display:flex; flex-wrap:wrap; gap:5px; align-items:center; min-height:36px; padding:5px 7px; border:1px solid var(--border); border-radius:8px;
  background:var(--input-bg,var(--panel-2,var(--panel))); cursor:text; position:relative; }
.tp-input:focus-within { border-color:var(--accent); }
.tp-input input { flex:1; min-width:110px; border:0 !important; background:none !important; outline:none; padding:2px !important; box-shadow:none !important; color:var(--text); }
.tp-sugg { position:absolute; left:-1px; right:-1px; top:calc(100% + 4px); z-index:60; background:var(--panel); border:1px solid var(--border); border-radius:8px;
  box-shadow:0 10px 30px rgba(0,0,0,.35); max-height:240px; overflow:auto; padding:4px; }
.tp-sugg div { display:flex; align-items:center; gap:8px; padding:6px 8px; border-radius:6px; cursor:pointer; font-size:13px; }
.tp-sugg div.on, .tp-sugg div:hover { background:color-mix(in srgb,var(--accent) 16%,transparent); }
.tp-sugg small { margin-left:auto; color:var(--subtext); }
.tp-box { border:1px solid var(--border); border-radius:10px; overflow:hidden; display:flex; flex-direction:column; }
.tp-head { padding:8px; display:flex; flex-direction:column; gap:7px; border-bottom:1px solid var(--border); background:color-mix(in srgb,var(--panel) 70%,transparent); }
.tp-sel { display:flex; flex-wrap:wrap; gap:5px; }
.tp-sel:empty::before { content:attr(data-empty); color:var(--subtext); font-size:12px; }
.tp-tools { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
.tp-tools input[type=search] { flex:1; min-width:140px; }
.tp-filter { display:flex; gap:4px; flex-wrap:wrap; }
.tp-filter button { border:1px solid var(--border); background:none; color:var(--subtext); border-radius:999px; padding:2px 10px; font-size:12px; cursor:pointer; }
.tp-filter button.on { border-color:var(--accent); color:var(--accent); background:color-mix(in srgb,var(--accent) 12%,transparent); }
.tp-list { overflow:auto; padding:4px 6px; }
.tp-sec { font-size:10.5px; text-transform:uppercase; letter-spacing:.06em; color:var(--subtext); padding:8px 4px 3px; }
.tp-row { display:flex; align-items:center; gap:8px; padding:4px 6px; border-radius:6px; cursor:pointer; font-size:13px; }
.tp-row:hover { background:color-mix(in srgb,var(--text) 6%,transparent); }
.tp-row input { width:auto !important; margin:0; }
.tp-row .nm { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.tp-row small { color:var(--subtext); font-size:11px; white-space:nowrap; }
.tp-row .tags { display:inline-flex; gap:3px; overflow:hidden; max-width:45%; }
.tp-row .tags span { font-size:10px; border:1px solid var(--tp-c,var(--border)); color:var(--tp-c,var(--subtext)); border-radius:5px; padding:0 4px; white-space:nowrap; }
`;
function css() {
  if (document.getElementById("tp-css")) return;
  const s = document.createElement("style");
  s.id = "tp-css"; s.textContent = STYLE;
  document.head.appendChild(s);
}

const colorOf = (name) => (window.__tagColors || {})[name] || "";
const cvar = (c) => (c ? `style="--tp-c:${esc(c)}"` : "");
export const splitTags = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);

/** All tags known in the browser (from the clients) with counts. */
export function knownTags() {
  const n = new Map();
  for (const c of state.clients || []) for (const tg of splitTags(c.tags)) n.set(tg, (n.get(tg) || 0) + 1);
  return [...n.entries()].map(([name, count]) => ({ name, count, color: colorOf(name) })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

let _targets = null, _targetsAt = 0;
export async function loadTargets(force = false) {
  if (!force && _targets && Date.now() - _targetsAt < 30000) return _targets;
  try {
    const r = await fetch("/api/targets", { headers: { Authorization: "Bearer " + (getToken() || "") } });
    if (r.ok) { _targets = await r.json(); _targetsAt = Date.now(); }
  } catch { /* offline */ }
  for (const x of _targets?.tags || []) if (x.color) (window.__tagColors = window.__tagColors || {})[x.name] = x.color;
  return _targets || { tags: [], groups: [] };
}

// ------------------------------------------------------------------ tag input
export function tagInput(host, { value = "", onChange = null, placeholder = "", single = false } = {}) {
  css();
  let tags = splitTags(value);
  host.innerHTML = `<div class="tp-input"><span data-chips style="display:contents"></span>
    <input data-q placeholder="${esc(placeholder || t("Add tag …"))}" maxlength="40" autocomplete="off"><div class="tp-sugg" hidden></div></div>`;
  const box = host.querySelector(".tp-input"), q = box.querySelector("[data-q]"), sugg = box.querySelector(".tp-sugg");
  let hi = 0, items = [];
  const changed = () => { drawChips(); try { onChange?.(tags.slice()); } catch (e) { console.error(e); } };
  const add = (name) => {
    const v = String(name || "").replace(/,/g, " ").trim().slice(0, 40);
    if (!v || tags.some((x) => x.toLowerCase() === v.toLowerCase())) { q.value = ""; drawSugg(); return; }
    if (single) tags = [v]; else tags.push(v);
    q.value = ""; changed(); drawSugg();
  };
  function drawChips() {
    box.querySelector("[data-chips]").innerHTML = tags.map((tg, i) => `<span class="tp-chip" ${cvar(colorOf(tg))}><span class="tp-dot"></span><b>${esc(tg)}</b>
      <button type="button" data-rm="${i}" title="${esc(t("Remove"))}">×</button></span>`).join("");
    box.querySelectorAll("[data-rm]").forEach((b) => b.onclick = (e) => { e.stopPropagation(); tags.splice(+b.dataset.rm, 1); changed(); q.focus(); });
  }
  function drawSugg() {
    const s = q.value.trim().toLowerCase();
    const have = new Set(tags.map((x) => x.toLowerCase()));
    items = knownTags().filter((x) => !have.has(x.name.toLowerCase()) && (!s || x.name.toLowerCase().includes(s))).slice(0, 30);
    const exact = items.some((x) => x.name.toLowerCase() === s);
    const rows = items.map((x) => ({ name: x.name, html: `<span class="tp-dot" ${cvar(x.color)}></span>${esc(x.name)}<small>${x.count} ${esc(x.count === 1 ? t("client") : t("clients"))}</small>` }));
    // existing matches first (Enter takes the best match), "create" at the end
    if (s && !exact && !have.has(s)) rows.push({ name: q.value.trim(), html: `＋ ${esc(t("Create tag"))} <b>${esc(q.value.trim())}</b>` });
    items = rows;
    if (hi >= rows.length) hi = 0;
    sugg.hidden = !rows.length || document.activeElement !== q;
    sugg.innerHTML = rows.map((r, i) => `<div class="${i === hi ? "on" : ""}" data-i="${i}">${r.html}</div>`).join("");
    sugg.querySelectorAll("[data-i]").forEach((d) => d.onmousedown = (e) => { e.preventDefault(); add(items[+d.dataset.i].name); });
  }
  box.onclick = () => q.focus();
  q.addEventListener("focus", drawSugg);
  q.addEventListener("blur", () => setTimeout(() => { sugg.hidden = true; if (q.value.trim()) add(q.value); }, 120));
  q.addEventListener("input", () => { if (q.value.includes(",")) { q.value.split(",").forEach((p, i, a) => { if (i < a.length - 1) add(p); else q.value = p; }); } hi = 0; drawSugg(); });
  q.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); hi = Math.min(items.length - 1, hi + 1); drawSugg(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); hi = Math.max(0, hi - 1); drawSugg(); }
    else if (e.key === "Enter" || (e.key === "Tab" && q.value.trim())) {
      e.preventDefault();
      if (!sugg.hidden && items[hi] && (q.value.trim() || items.length)) add(items[hi].name); else add(q.value);
    } else if (e.key === "Backspace" && !q.value && tags.length) { tags.pop(); changed(); drawSugg(); }
    else if (e.key === "Escape") { sugg.hidden = true; }
  });
  drawChips();
  return { get: () => tags.slice(), set: (l) => { tags = splitTags(Array.isArray(l) ? l.join(",") : l); drawChips(); } };
}

// ------------------------------------------------------------------ target picker
export function targetPicker(host, { selected = [], cls = "tp-pick", targets = null, clients = null, clientsOnly = false, height = 260 } = {}) {
  css();
  const sel = new Set(selected);
  let filter = "all", q = "";
  const T = targets || { tags: [], groups: [] };
  const cl = (clients || state.clients || []).slice().sort((a, b) => String(a.hostname || "").localeCompare(String(b.hostname || "")));
  const entries = [
    ...(clientsOnly ? [] : (T.tags || []).map((x) => ({ kind: "tag", id: x.token, name: x.name, color: x.color || colorOf(x.name), n: (x.clients || []).length, members: x.clients || [] }))),
    ...(clientsOnly ? [] : (T.groups || []).map((x) => ({ kind: "group", id: x.token, name: x.name, color: x.color || "", n: (x.clients || []).length, members: x.clients || [] }))),
    ...cl.map((c) => ({ kind: "client", id: c.id, name: c.display_name || c.hostname || c.id, sub: c.ip || "", tags: splitTags(c.tags), online: !!c.online })),
  ];
  const byId = new Map(entries.map((e) => [e.id, e]));
  const filters = clientsOnly ? [["all", t("All")], ["sel", t("Selected")], ["on", t("Online")]]
    : [["all", t("All")], ["tag", "🏷 " + t("Tags")], ["group", "👥 " + t("Groups")], ["client", "🖥 " + t("Clients")], ["sel", t("Selected")]];
  host.innerHTML = `<div class="tp-box">
    <div class="tp-head">
      <div class="tp-sel" data-sel data-empty="${esc(clientsOnly ? t("No clients selected") : t("Nothing selected = depending on the form all or no clients"))}"></div>
      <div class="tp-tools"><input type="search" data-tq placeholder="${esc(clientsOnly ? t("Search clients …") : t("Search clients, tags, groups …"))}">
        <button type="button" class="btn btn-sm" data-all>${esc(t("Select all shown"))}</button><button type="button" class="btn btn-sm" data-none>${esc(t("Select none"))}</button></div>
      <div class="tp-filter">${filters.map(([k, l]) => `<button type="button" data-f="${k}" class="${k === filter ? "on" : ""}">${esc(l)}</button>`).join("")}</div>
    </div>
    <div class="tp-list" data-list style="max-height:${height}px"></div></div>`;
  const list = host.querySelector("[data-list]");
  const visible = (e) => {
    if (filter === "sel" && !sel.has(e.id)) return false;
    if (filter === "on" && !(e.kind === "client" && e.online)) return false;
    if (["tag", "group", "client"].includes(filter) && e.kind !== filter) return false;
    if (!q) return true;
    return [e.name, e.sub, ...(e.tags || [])].join(" ").toLowerCase().includes(q);
  };
  const label = (e) => e.kind === "tag" ? `<span class="tp-dot" ${cvar(e.color)}></span><span class="nm">🏷 ${esc(e.name)}</span><small>${e.n} ${esc(e.n === 1 ? t("client") : t("clients"))}</small>`
    : e.kind === "group" ? `<span class="tp-dot" ${cvar(e.color)}></span><span class="nm">👥 ${esc(e.name)}</span><small>${e.n} ${esc(e.n === 1 ? t("client") : t("clients"))}</small>`
    : `<span class="tp-dot" style="--tp-c:${e.online ? "#22c55e" : "#6b7280"}"></span><span class="nm">${esc(e.name)}</span>
       <span class="tags">${(e.tags || []).slice(0, 3).map((tg) => `<span ${cvar(colorOf(tg))}>${esc(tg)}</span>`).join("")}</span><small>${esc(e.sub || "")}</small>`;
  function drawList() {
    const shown = entries.filter(visible);
    const sec = { tag: t("Tags – members are resolved on every run"), group: t("Client groups"), client: t("Clients") };
    let last = "", html = "";
    for (const e of shown) {
      if (!clientsOnly && e.kind !== last) { html += `<div class="tp-sec">${esc(sec[e.kind])}</div>`; last = e.kind; }
      html += `<label class="tp-row"><input type="checkbox" class="${esc(cls)}" value="${esc(e.id)}" ${sel.has(e.id) ? "checked" : ""}>${label(e)}</label>`;
    }
    list.innerHTML = html || `<div style="color:var(--subtext);padding:10px;font-size:12.5px">${esc(t("Nothing found."))}</div>`;
    // hidden checkboxes keep selected-but-filtered entries readable for `.cls:checked`
    list.insertAdjacentHTML("beforeend", [...sel].filter((id) => !shown.some((e) => e.id === id))
      .map((id) => `<input type="checkbox" class="${esc(cls)}" value="${esc(id)}" checked hidden>`).join(""));
    list.querySelectorAll(`input.${CSS.escape(cls)}:not([hidden])`).forEach((i) => i.onchange = () => { i.checked ? sel.add(i.value) : sel.delete(i.value); drawSel(); if (filter === "sel") drawList(); });
  }
  function drawSel() {
    const box = host.querySelector("[data-sel]");
    box.innerHTML = [...sel].map((id) => {
      const e = byId.get(id) || { kind: id.startsWith("tag:") ? "tag" : id.startsWith("cgroup:") ? "group" : "client", name: id.replace(/^(tag|cgroup):/, "") };
      const ic = e.kind === "tag" ? "🏷 " : e.kind === "group" ? "👥 " : "";
      return `<span class="tp-chip" ${cvar(e.color || (e.kind === "tag" ? colorOf(e.name) : ""))}><b>${ic}${esc(e.name)}</b><button type="button" data-unsel="${esc(id)}" title="${esc(t("Remove"))}">×</button></span>`;
    }).join("");
    box.querySelectorAll("[data-unsel]").forEach((b) => b.onclick = () => { sel.delete(b.dataset.unsel); drawSel(); drawList(); });
  }
  host.querySelector("[data-tq]").oninput = (e) => { q = e.target.value.trim().toLowerCase(); drawList(); };
  host.querySelectorAll("[data-f]").forEach((b) => b.onclick = () => {
    filter = b.dataset.f;
    host.querySelectorAll("[data-f]").forEach((x) => x.classList.toggle("on", x === b));
    drawList();
  });
  host.querySelector("[data-all]").onclick = () => { entries.filter(visible).forEach((e) => sel.add(e.id)); drawSel(); drawList(); };
  host.querySelector("[data-none]").onclick = () => { entries.filter(visible).forEach((e) => sel.delete(e.id)); drawSel(); drawList(); };
  drawSel(); drawList();
  return { get: () => [...sel], set: (l) => { sel.clear(); (l || []).forEach((x) => sel.add(x)); drawSel(); drawList(); }, refresh: drawList };
}
