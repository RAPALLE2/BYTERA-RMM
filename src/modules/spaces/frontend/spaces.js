// spaces.js (Modul "spaces")
// --------------------------
// File browser for the spaces - as an app of its own "Spaces" and as a tab in the
// explorer (explorer.js gets renderSpacesBrowser via getModuleApi("spaces")).
//
//   Paths are the same as in the relay:  My space / Teams / Public / Shared with me / All spaces
//   Tools: folder, upload (drag & drop too), rename, delete, share,
//          manage team spaces/public spaces, Git (status, commit, pull, push, sync, branches, history)
//
// Backend: /api/spaces (spaces_routes.py) and /api/spaces/git (git_ops.py)

import { getToken } from "/js/app/api.js";
import { withBackground, resolveJob } from "/js/app/bgjobs.js";
import { esc, uiConfirm, uiPrompt, uiChoice, saveUrlAs, uiModal } from "/js/app/utils.js";
import { attachAutosave } from "/js/app/autosave.js";

// ------------------------------------------------------------------ HTTP
export async function sreq(path, opts = {}) {
  const token = getToken() || "";
  const headers = { ...(token ? { Authorization: "Bearer " + token } : {}), ...(opts.headers || {}) };
  if (opts.body && !(opts.body instanceof FormData)) headers["Content-Type"] = "application/json";
  const res = await fetch(withBackground("/api/spaces" + path, opts.method), { ...opts, headers });   // Backend-Job, s. bgjobs.js
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { /* never mind */ }
    throw new Error(msg);
  }
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? resolveJob(await res.json()) : res;
}
const q = (p) => encodeURIComponent(p);
const join = (...a) => a.filter(Boolean).join("/");
const fmtSize = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(1) + " GB" : b >= 1048576 ? (b / 1048576).toFixed(1) + " MB"
  : b >= 1024 ? Math.round(b / 1024) + " KB" : b + " B");
const ICON = (e) => {
  if (e.is_dir) return e.virtual ? "🗂️" : "📁";
  const ext = (e.name.split(".").pop() || "").toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"].includes(ext)) return "🖼️";
  if (["mp3", "wav", "ogg", "flac", "m4a", "aac", "opus"].includes(ext)) return "🎵";
  if (["mp4", "webm", "mkv", "mov"].includes(ext)) return "🎬";
  if (["zip", "7z", "rar", "gz", "tar"].includes(ext)) return "🗜️";
  if (["md", "txt", "log", "json", "yml", "yaml", "ini", "csv", "py", "js", "sh", "ps1", "html", "css"].includes(ext)) return "📝";
  if (ext === "pdf") return "📕";
  return "📄";
};
const isImage = (n) => /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(n);
const isText = (n) => /\.(md|txt|log|json|ya?ml|ini|csv|py|js|sh|ps1|html|css|conf|xml)$/i.test(n);

/** Load a file with login -> object URL (for <img>, <audio>, download). */
export async function blobUrl(url) {
  const token = getToken() || "";
  const res = await fetch(url, { headers: token ? { Authorization: "Bearer " + token } : {} });
  if (!res.ok) throw new Error(res.status === 401 ? "Please sign in" : res.statusText);
  return URL.createObjectURL(await res.blob());
}

async function download(path) {
  const u = await blobUrl(`/api/spaces/fs/download?path=${q(path)}`);
  saveUrlAs(u, path.split("/").pop());   // phone friendly (iOS: new tab)
  setTimeout(() => URL.revokeObjectURL(u), 60000);
}

/** Upload an image/file for chat or tickets into the own space -> {token, url, name, mime}. */
export async function uploadAttachment(file, area = "chat") {
  const fd = new FormData();
  fd.append("file", file); fd.append("area", area);
  return sreq("/attach", { method: "POST", body: fd });
}

// ------------------------------------------------------------------ dialog helper
// All dialogs use the core dialog (same look in every module).
function modal(title, html, { wide = false } = {}) {
  return uiModal(esc(title), html, { width: wide ? 720 : 480 });
}

let _dir = null;
async function directory() { if (!_dir) _dir = await sreq("/directory"); return _dir; }

function pickerHtml(dir, selUsers = [], selGroups = []) {
  return `
    <input type="search" data-filter placeholder="Search a user or group …" style="width:100%;margin-bottom:6px">
    <div data-pick style="max-height:220px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:4px 8px">
      ${dir.groups.map((g) => `<label data-name="${esc(g.name.toLowerCase())}" style="display:flex;padding:3px 0">
        <input type="checkbox" data-g="${esc(g.id)}" ${selGroups.includes(g.id) ? "checked" : ""}> 👥 ${esc(g.name)}</label>`).join("")}
      ${dir.users.map((u) => `<label data-name="${esc((u.username + " " + u.display_name).toLowerCase())}" style="display:flex;padding:3px 0">
        <input type="checkbox" data-u="${esc(u.id)}" ${selUsers.includes(u.id) ? "checked" : ""}> 👤 ${esc(u.display_name || u.username)}
        <span style="color:var(--subtext)">&nbsp;(${esc(u.username)})</span></label>`).join("")}
    </div>`;
}
function wirePicker(root) {
  root.querySelector("[data-filter]")?.addEventListener("input", (e) => {
    const v = e.target.value.toLowerCase();
    root.querySelectorAll("[data-pick] label").forEach((l) => { l.style.display = l.dataset.name.includes(v) ? "flex" : "none"; });
  });
  return () => ({
    users: [...root.querySelectorAll("[data-u]:checked")].map((c) => c.dataset.u),
    groups: [...root.querySelectorAll("[data-g]:checked")].map((c) => c.dataset.g),
  });
}

// ------------------------------------------------------------------ sharing
async function shareDialog(path, ref, onDone) {
  const dir = await directory();
  const all = await sreq("/shares");
  const name = path.split("/").pop();
  const m = modal(`Share “${name}”`, `
    <div class="tab-bar" style="margin-bottom:12px">
      <button class="tab-btn active" data-k="users">👥 With users/groups</button>
      <button class="tab-btn" data-k="link">🔗 Per Link</button>
    </div>
    <div data-pane="users">${pickerHtml(dir)}
      <label style="margin-top:8px"><input type="checkbox" data-write> Recipients may also change</label>
    </div>
    <div data-pane="link" style="display:none;color:var(--subtext);line-height:1.5">
      Every <b>signed-in</b> user with the link can read. Nothing can be fetched without login.
    </div>
    <div class="form-row" style="margin-top:10px"><label>Valid for (days, empty = unlimited)</label>
      <input type="number" data-exp min="1" style="width:120px"></div>
    <div style="display:flex;gap:8px;margin-top:6px"><button class="btn-primary" data-ok>Share</button></div>
    <div data-existing style="margin-top:14px"></div>`);
  let kind = "users";
  m.el.querySelectorAll("[data-k]").forEach((b) => b.addEventListener("click", () => {
    kind = b.dataset.k;
    m.el.querySelectorAll("[data-k]").forEach((x) => x.classList.toggle("active", x === b));
    m.el.querySelectorAll("[data-pane]").forEach((p) => { p.style.display = p.dataset.pane === kind ? "" : "none"; });
  }));
  const pick = wirePicker(m.el);
  const drawExisting = (shares) => {
    const box = m.el.querySelector("[data-existing]");
    const mine = shares.filter((s) => ref && s.space_id === ref.space_id && s.path === ref.space_rel);
    box.innerHTML = mine.length ? `<div style="font-size:11px;color:var(--subtext);margin-bottom:4px">EXISTING SHARES</div>` + mine.map((s) => `
      <div style="display:flex;gap:8px;align-items:center;padding:5px 0;border-top:1px solid var(--border)">
        <span style="flex:1">${s.kind === "link" ? "🔗 Link" : `👥 ${s.users.length} users, ${s.groups.length} groups${s.write ? " · change" : ""}`}</span>
        ${s.kind === "link" ? `<button class="btn btn-sm" data-copy="${esc(location.origin + "/#space-share=" + s.token)}">Copy link</button>` : ""}
        <button class="btn btn-sm btn-danger" data-del="${esc(s.id)}">Remove</button></div>`).join("") : "";
    box.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", () => {
      navigator.clipboard?.writeText(b.dataset.copy); window.notify?.("Link copied", "success");
    }));
    box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      await sreq(`/shares/${b.dataset.del}`, { method: "DELETE" });
      drawExisting((await sreq("/shares")).mine);
    }));
  };
  drawExisting(all.mine);
  m.el.querySelector("[data-ok]").addEventListener("click", async () => {
    const exp = parseInt(m.el.querySelector("[data-exp]").value, 10) || null;
    const sel = pick();
    try {
      const s = await sreq("/shares", { method: "POST", body: JSON.stringify({
        path, kind, users: sel.users, groups: sel.groups, write: m.el.querySelector("[data-write]").checked, expires_days: exp }) });
      if (s.kind === "link") {
        const link = location.origin + "/#space-share=" + s.token;
        navigator.clipboard?.writeText(link);
        window.notify?.("Link created and copied", "success");
      } else window.notify?.("Shared", "success");
      drawExisting((await sreq("/shares")).mine);
      onDone?.();
    } catch (e) { window.notify?.(e.message, "error"); }
  });
}

// ------------------------------------------------------------------ manage spaces
async function spaceDialog(kind, existing, onDone) {
  const dir = await directory();
  const users = (existing?.members || []).filter((x) => x.type === "user").map((x) => x.id);
  const groups = (existing?.members || []).filter((x) => x.type === "group").map((x) => x.id);
  const admins = new Set((existing?.members || []).filter((x) => x.role === "admin").map((x) => x.id));
  const m = modal(existing ? `Edit ${existing.name}` : (kind === "team" ? "New team space" : "New public space"), `
    <div class="form-row"><label>Name</label><input type="text" data-name value="${esc(existing?.name || "")}"></div>
    <div class="form-row"><label>Description</label><input type="text" data-desc value="${esc(existing?.description || "")}"></div>
    ${kind === "team" ? `<div class="form-row"><label>Members</label>${pickerHtml(dir, users, groups)}</div>
      <div style="font-size:12px;color:var(--subtext)">You are admin automatically. Members can read and write.</div>`
      : `<div style="font-size:12px;color:var(--subtext)">Public spaces are readable and writable for everyone with the right “Use public spaces”.</div>`}
    <div style="display:flex;gap:8px;margin-top:12px">
      <button class="btn-primary" data-ok>${existing ? "Save" : "Create"}</button>
      ${existing ? `<button class="btn btn-danger" data-del>Delete space</button>` : ""}
    </div>`);
  const pick = kind === "team" ? wirePicker(m.el) : () => ({ users: [], groups: [] });
  m.el.querySelector("[data-ok]").addEventListener("click", async () => {
    const sel = pick();
    const members = [
      ...sel.users.map((id) => ({ type: "user", id, role: admins.has(id) ? "admin" : "member" })),
      ...sel.groups.map((id) => ({ type: "group", id, role: admins.has(id) ? "admin" : "member" })),
    ];
    if (existing?.owner && kind === "team" && !members.some((x) => x.id === existing.owner)) {
      members.unshift({ type: "user", id: existing.owner, role: "admin" });
    }
    const body = { name: m.el.querySelector("[data-name]").value, description: m.el.querySelector("[data-desc]").value };
    if (kind === "team") body.members = members;
    try {
      if (existing) await sreq(`/${encodeURIComponent(existing.id)}`, { method: "PATCH", body: JSON.stringify(body) });
      else await sreq("", { method: "POST", body: JSON.stringify({ kind, ...body }) });
      m.close(); onDone?.();
    } catch (e) { window.notify?.(e.message, "error"); }
  });
  m.el.querySelector("[data-del]")?.addEventListener("click", async () => {
    if (!(await uiConfirm(`Delete “${existing.name}” with all files?`, { okText: "Delete permanently", danger: true }))) return;
    try { await sreq(`/${encodeURIComponent(existing.id)}`, { method: "DELETE" }); m.close(); onDone?.(); }
    catch (e) { window.notify?.(e.message, "error"); }
  });
}

/** From outside (e.g. relay explorer): open the space dialog for "Teams/<name>" or "Public/<name>". */
export async function openSpaceSettings(kind, name, onDone) {
  const meta = await sreq("");
  const sp = meta.spaces.find((x) => x.kind === kind && x.name === name);
  if (!sp) { window.notify?.("Space not found", "error"); return; }
  if (sp.level < 3) { window.notify?.("Only space admins can change members and settings.", "warn"); return; }
  return spaceDialog(kind, sp, onDone);
}

/** From outside: dialog "New team space / public space". */
export function createSpace(kind, onDone) {
  return spaceDialog(kind, null, onDone);
}

// ------------------------------------------------------------------ Git
async function gitDialog(path, refresh) {
  const m = modal(`Git · ${path.split("/").pop() || path}`, `<div data-git>Lade …</div>`, { wide: true });
  const box = m.el.querySelector("[data-git]");
  const g = (op, body = {}) => sreq(`/git/${op}`, { method: "POST", body: JSON.stringify({ path, ...body }) });
  const out = (txt) => { const o = box.querySelector("[data-out]"); if (o) { o.textContent = txt || ""; o.style.display = txt ? "" : "none"; } };
  async function run(op, body, label) {
    box.querySelectorAll("button").forEach((b) => { b.disabled = true; });
    try { const r = await g(op, body); window.notify?.(`${label} done`, "success"); await draw(r.output); refresh?.(); }
    catch (e) { await draw(e.message); window.notify?.(`${label} failed`, "error"); }
  }
  async function draw(lastOutput = "") {
    const av = await sreq("/git/available");
    if (!av.available) { box.innerHTML = `<div style="color:var(--warn)">⚠ Git is not installed on the server.</div>`; return; }
    let st;
    try { st = await g("status"); } catch (e) { box.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    if (!st.repo) {
      box.innerHTML = `
        <p style="color:var(--subtext);margin-top:0">This folder is not a Git repository yet.</p>
        <div style="display:flex;gap:8px;margin-bottom:16px"><button class="btn-primary" data-init>Create a repository here (git init)</button></div>
        <h3 style="margin:0 0 8px">Clone a repository here</h3>
        <div class="form-row"><label>URL</label><input type="text" data-url placeholder="https://github.com/company/project.git"></div>
        <div style="display:flex;gap:10px">
          <div class="form-row" style="flex:1"><label>Ordnername (optional)</label><input type="text" data-cname></div>
          <div class="form-row" style="flex:1"><label>Branch (optional)</label><input type="text" data-cbranch></div></div>
        <div style="display:flex;gap:10px">
          <div class="form-row" style="flex:1"><label>User (optional)</label><input type="text" data-cuser></div>
          <div class="form-row" style="flex:1"><label>Token / password (optional)</label><input type="password" data-ctoken></div></div>
        <button class="btn-primary" data-clone>Clone</button>
        <pre data-out style="display:none;margin-top:10px;max-height:200px;overflow:auto;background:var(--panel-2);padding:8px;border-radius:6px;font-size:11.5px;white-space:pre-wrap"></pre>`;
      out(lastOutput);
      box.querySelector("[data-init]").addEventListener("click", () => run("init", {}, "git init"));
      box.querySelector("[data-clone]").addEventListener("click", () => run("clone", {
        url: box.querySelector("[data-url]").value.trim(), name: box.querySelector("[data-cname]").value.trim() || null,
        branch: box.querySelector("[data-cbranch]").value.trim() || null, username: box.querySelector("[data-cuser]").value.trim() || null,
        token: box.querySelector("[data-ctoken]").value || null }, "Clone"));
      return;
    }
    const br = await g("branches").catch(() => ({ branches: [] }));
    const w = st.writable;
    box.innerHTML = `
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
        <span>🌿 <b>${esc(st.branch || "?")}</b></span>
        ${st.remote ? `<span style="color:var(--subtext)">→ ${esc(st.remote)}</span>` : `<span style="color:var(--warn)">no remote</span>`}
        ${st.ahead ? `<span class="btn btn-sm active" style="pointer-events:none">↑ ${st.ahead}</span>` : ""}
        ${st.behind ? `<span class="btn btn-sm btn-warn" style="pointer-events:none">↓ ${st.behind}</span>` : ""}
        <span style="flex:1"></span>
        <select data-branch class="input-sm" ${w ? "" : "disabled"}>
          ${br.branches.map((b) => `<option value="${esc(b.name)}" ${b.current ? "selected" : ""}>${b.remote ? "☁ " : ""}${esc(b.name)}</option>`).join("")}
        </select>
        <button class="btn btn-sm" data-newbranch ${w ? "" : "disabled"}>＋ Branch</button>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">
        <button class="btn" data-op="fetch" ${st.remote ? "" : "disabled"}>⟳ Fetch</button>
        <button class="btn" data-op="pull" ${st.remote && w ? "" : "disabled"}>⬇ Pull</button>
        <button class="btn" data-op="push" ${st.remote && w ? "" : "disabled"}>⬆ Push</button>
        <button class="btn-primary" data-op="sync" ${st.remote && w ? "" : "disabled"}>⇅ Sync</button>
        <span style="flex:1"></span>
        <button class="btn btn-sm" data-remote ${w ? "" : "disabled"}>🔑 Remote & access</button>
        <button class="btn btn-sm" data-log>🕘 History</button>
      </div>
      <div style="border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:10px">
        <div style="display:flex;justify-content:space-between;margin-bottom:6px">
          <b>Changes (${st.files.length})</b>${st.files.length ? `<button class="btn btn-sm" data-diff>Show diff</button>` : ""}</div>
        ${st.files.length ? `<div style="max-height:140px;overflow:auto;font-family:ui-monospace,monospace;font-size:12px">
          ${st.files.map((f) => `<div><span style="color:var(--accent);display:inline-block;width:26px">${esc(f.code)}</span>${esc(f.file)}</div>`).join("")}</div>
          <div style="display:flex;gap:8px;margin-top:8px"><input type="text" data-msg placeholder="Commit message" style="flex:1" ${w ? "" : "disabled"}>
          <button class="btn-primary" data-commit ${w ? "" : "disabled"}>✔ Commit</button></div>`
          : `<div style="color:var(--subtext)">No changes – everything committed.</div>`}
      </div>
      <pre data-out style="display:none;max-height:240px;overflow:auto;background:var(--panel-2);padding:8px;border-radius:6px;font-size:11.5px;white-space:pre-wrap"></pre>`;
    out(lastOutput);
    box.querySelectorAll("[data-op]").forEach((b) => b.addEventListener("click", () => {
      const op = b.dataset.op;
      run(op, op === "sync" ? { message: box.querySelector("[data-msg]")?.value || null } : {}, op[0].toUpperCase() + op.slice(1));
    }));
    box.querySelector("[data-commit]")?.addEventListener("click", () => {
      const msg = box.querySelector("[data-msg]").value.trim();
      if (!msg) { window.notify?.("Please enter a commit message", "warn"); return; }
      run("commit", { message: msg }, "Commit");
    });
    box.querySelector("[data-diff]")?.addEventListener("click", async () => { out((await g("diff")).diff || "(no difference)"); });
    box.querySelector("[data-log]").addEventListener("click", async () => {
      const r = await g("log", { limit: 50 });
      out(r.commits.map((c) => `${c.hash.slice(0, 8)}  ${c.date.slice(0, 16).replace("T", " ")}  ${c.author}\n          ${c.subject}`).join("\n") || "(no commits)");
    });
    box.querySelector("[data-branch]")?.addEventListener("change", (e) => run("checkout", { branch: e.target.value }, "Branch switch"));
    box.querySelector("[data-newbranch]")?.addEventListener("click", async () => {
      const n = await uiPrompt("New branch", { placeholder: "feature/name" });
      if (n?.trim()) run("checkout", { branch: n.trim(), create: true }, "Create branch");
    });
    box.querySelector("[data-remote]")?.addEventListener("click", async () => {
      const m2 = modal("Remote & access", `
        <div class="form-row"><label>Remote-URL (origin)</label><input type="text" data-u value="${esc(st.remote || "")}"></div>
        <div class="form-row"><label>User</label><input type="text" data-n value="${esc(st.username || "")}"></div>
        <div class="form-row"><label>Token / password ${st.has_token ? "(saved – leave empty to keep it)" : ""}</label><input type="password" data-t></div>
        <label style="margin-bottom:10px"><input type="checkbox" data-clear> Delete the saved token</label>
        <div style="font-size:12px;color:var(--subtext);margin-bottom:10px">The token is stored encrypted on the server and never written into the repository.</div>
        <button class="btn-primary" data-s>Save</button>`);
      m2.el.querySelector("[data-s]").addEventListener("click", async () => {
        const tok = m2.el.querySelector("[data-t]").value;
        const body = { url: m2.el.querySelector("[data-u]").value.trim(), username: m2.el.querySelector("[data-n]").value.trim() };
        if (m2.el.querySelector("[data-clear]").checked) body.token = "";
        else if (tok) body.token = tok;
        try { await g("remote", body); m2.close(); draw(); window.notify?.("Saved", "success"); }
        catch (e) { window.notify?.(e.message, "error"); }
      });
    });
  }
  draw();
}

// ------------------------------------------------------------------ Browser
export async function renderSpacesBrowser(root, opts = {}) {
  let path = opts.path || "";
  let info = null;            // answer of /fs/list
  let meta = null;            // answer of /api/spaces
  const history = [];

  root.innerHTML = `
    <div class="spb" style="display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px">
      <div style="display:flex;gap:6px;align-items:center;padding:8px 10px;border-bottom:1px solid var(--border);flex-wrap:wrap">
        <button class="btn btn-icon btn-sm" data-a="back" title="Back">←</button>
        <button class="btn btn-icon btn-sm" data-a="up" title="Parent folder">↑</button>
        <button class="btn btn-icon btn-sm" data-a="refresh" title="Refresh">⟳</button>
        <div data-crumbs style="flex:1;min-width:120px;display:flex;gap:2px;align-items:center;overflow:hidden;white-space:nowrap"></div>
        <span data-tools style="display:flex;gap:6px;flex-wrap:wrap"></span>
      </div>
      <div data-list style="flex:1;overflow:auto;position:relative"></div>
      <div data-foot style="padding:5px 10px;border-top:1px solid var(--border);font-size:11.5px;color:var(--subtext);display:flex;gap:12px"></div>
      <input type="file" data-file multiple style="display:none">
    </div>`;
  const $ = (s) => root.querySelector(s);

  function _updateLink(p) {
    if (opts.win) opts.win.getLink = () => "bytera://space" + (p ? "/" + p.split("/").map(encodeURIComponent).join("/") : "");
  }
  _updateLink(opts.path || "");
  async function go(p, push = true) {
    _updateLink(p);
    if (push && p !== path) history.push(path);
    path = p;
    try {
      info = await sreq(`/fs/list?path=${q(path)}`);
    } catch (e) {
      $("[data-list]").innerHTML = `<div style="padding:16px;color:var(--danger)">${esc(e.message)}</div>`;
      info = null;
    }
    draw();
  }

  function crumbs() {
    const parts = path.split("/").filter(Boolean);
    const items = [`<button class="btn btn-ghost btn-sm" data-crumb="">☁️ Spaces</button>`];
    parts.forEach((p, i) => items.push(`<span style="color:var(--subtext)">›</span>
      <button class="btn btn-ghost btn-sm" data-crumb="${esc(parts.slice(0, i + 1).join("/"))}">${esc(p)}</button>`));
    $("[data-crumbs]").innerHTML = items.join("");
    $("[data-crumbs]").querySelectorAll("[data-crumb]").forEach((b) => b.addEventListener("click", () => go(b.dataset.crumb)));
  }

  function tools() {
    const t = [];
    const head = path.split("/")[0];
    if (info?.writable) {
      t.push(`<button class="btn btn-sm" data-a="mkdir">📁 New folder</button>`);
      t.push(`<button class="btn btn-sm" data-a="newfile">📝 New file</button>`);
      t.push(`<button class="btn-primary btn-sm" data-a="upload">⬆ Upload</button>`);
      t.push(`<button class="btn btn-sm" data-a="git">🌿 Git</button>`);
    }
    if (info?.can_share && path.split("/").length > (head === "My space" ? 1 : 2)) t.push(`<button class="btn btn-sm" data-a="share">🔗 Share folder</button>`);
    if (head === "Teams" && path.split("/").length === 1 && meta?.can_create?.team) t.push(`<button class="btn-primary btn-sm" data-a="newteam">＋ Teamspace</button>`);
    if (head === "Public" && path.split("/").length === 1 && meta?.can_create?.public) t.push(`<button class="btn-primary btn-sm" data-a="newpublic">＋ Public Space</button>`);
    const sp = currentSpace();
    if (sp && sp.level >= 3 && path.split("/").length === 2) t.push(`<button class="btn btn-sm" data-a="editspace">⚙️ Manage space</button>`);
    if (!path) t.push(`<button class="btn btn-sm" data-a="myshares">🔗 My shares</button>`);
    $("[data-tools]").innerHTML = t.join("");
  }

  function currentSpace() {
    const [head, name] = path.split("/");
    if (!meta || !name) return null;
    const kind = head === "Teams" ? "team" : head === "Public" ? "public" : null;
    return kind ? meta.spaces.find((s) => s.kind === kind && s.name === name) : null;
  }

  function draw() {
    crumbs(); tools();
    const list = $("[data-list]");
    if (!info) return;
    const rows = info.entries;
    list.innerHTML = rows.length ? `
      <table class="data-table" style="width:100%">
        <thead><tr><th style="text-align:left">Name</th><th style="width:90px;text-align:right">Size</th>
          <th style="width:160px">Modified</th><th style="width:130px"></th></tr></thead>
        <tbody>${rows.map((e, i) => `
          <tr data-i="${i}" style="cursor:pointer">
            <td style="max-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${ICON(e)} ${esc(e.name)}</td>
            <td style="text-align:right;color:var(--subtext)">${e.is_dir ? "" : fmtSize(e.size)}</td>
            <td style="color:var(--subtext);white-space:nowrap">${e.mtime ? new Date(e.mtime).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : ""}</td>
            <td style="text-align:right;white-space:nowrap">
              ${!e.is_dir ? `<button class="btn-tool" data-dl="${i}" title="Download">⬇</button>` : ""}
              ${info.writable && !e.virtual ? `<button class="btn-tool" data-ren="${i}" title="Rename">✏️</button>` : ""}
              ${info.can_share && !e.virtual ? `<button class="btn-tool" data-sh="${i}" title="Share">🔗</button>` : ""}
              ${info.writable && !e.virtual ? `<button class="btn-tool" data-del="${i}" title="Delete">🗑️</button>` : ""}
            </td></tr>`).join("")}</tbody></table>`
      : `<div style="padding:20px;color:var(--subtext);text-align:center">${info.virtual ? "Nothing here yet." : "Empty folder – drag files here or “Upload”."}</div>`;
    const foot = [];
    if (!info.virtual) foot.push(info.writable ? "✏️ write access" : "👁 read only");
    if (!path && meta?.personal) foot.push(`My space: ${fmtSize(meta.personal.used)}${meta.quota_mb ? ` of ${meta.quota_mb} MB` : ""}`);
    foot.push(`${rows.length} entries`);
    $("[data-foot]").innerHTML = foot.map((x) => `<span>${esc(x)}</span>`).join("");

    list.querySelectorAll("tr[data-i]").forEach((tr) => tr.addEventListener("dblclick", () => open(rows[+tr.dataset.i])));
    list.querySelectorAll("tr[data-i]").forEach((tr) => tr.addEventListener("click", (ev) => {
      if (ev.target.closest("button")) return;
      const e = rows[+tr.dataset.i];
      if (e.is_dir) open(e);
    }));
    const on = (attr, fn) => list.querySelectorAll(`[${attr}]`).forEach((b) => b.addEventListener("click", (ev) => {
      ev.stopPropagation(); fn(rows[+b.getAttribute(attr)]);
    }));
    on("data-dl", (e) => download(join(path, e.name)).catch((x) => window.notify?.(x.message, "error")));
    on("data-sh", (e) => shareDialog(join(path, e.name), { space_id: info.space_id, space_rel: join(info.space_rel, e.name) }));
    on("data-ren", async (e) => {
      const n = await uiPrompt("Rename", { value: e.name });
      if (!n?.trim() || n === e.name) return;
      try { await sreq("/fs/move", { method: "POST", body: JSON.stringify({ src: join(path, e.name), dst: join(path, n.trim()) }) }); go(path, false); }
      catch (x) { window.notify?.(x.message, "error"); }
    });
    on("data-del", async (e) => {
      if (!(await uiConfirm(`Delete “${e.name}”?`, { description: e.is_dir ? "The folder is deleted with all its content." : "", okText: "Delete", danger: true }))) return;
      try { await sreq("/fs/delete", { method: "POST", body: JSON.stringify({ path: join(path, e.name) }) }); go(path, false); }
      catch (x) { window.notify?.(x.message, "error"); }
    });
  }

  async function open(e) {
    const p = join(path, e.name);
    if (e.is_dir) return go(p);
    if (isImage(e.name)) {
      const u = await blobUrl(`/api/spaces/fs/download?path=${q(p)}&inline=1`);
      modal(e.name, `<img src="${u}" style="max-width:100%;max-height:70vh;display:block;margin:auto">`, { wide: true });
      setTimeout(() => URL.revokeObjectURL(u), 120000);
      return;
    }
    if (isText(e.name) && e.size < 2_000_000) {
      const res = await fetch(`/api/spaces/fs/download?path=${q(p)}&inline=1`, { headers: { Authorization: "Bearer " + getToken() } });
      const text = await res.text();
      const m = modal(e.name, `<textarea data-t spellcheck="false" style="width:100%;height:55vh;font-family:ui-monospace,monospace"
          ${info.writable ? "" : "readonly"}></textarea>
        ${info.writable ? `<div data-foot style="margin-top:8px;display:flex;gap:8px;align-items:center;justify-content:flex-end">
          <button class="btn-primary" data-save>Save</button></div>` : ""}`, { wide: true });
      const ta = m.el.querySelector("[data-t]");
      ta.value = text;
      if (!info.writable) return;
      const write = (txt) => sreq("/fs/write", { method: "POST", body: JSON.stringify({ path: p, text: txt }) });
      // Autosave (switch + status next to "Save"; Ctrl+S saves immediately).
      const autosave = attachAutosave(ta, { save: write, mount: m.el.querySelector("[data-foot]") });
      let changed = false;
      ta.addEventListener("input", () => { changed = true; }, { once: true });
      // Closing the dialog (✕, Esc, backdrop): write pending changes first when
      // autosave is on, then refresh the listing (size/date).
      m.overlay.addEventListener("ui-modal-close", () => {
        if (autosave.isDirty() && autosave.enabled()) {
          autosave.flush().then((ok) => { if (!ok) window.notify?.("Autosave failed – changes not saved", "error"); go(path, false); });
        } else if (changed) go(path, false);
        autosave.destroy();
      });
      m.el.querySelector("[data-save]").addEventListener("click", async () => {
        try { await write(ta.value); autosave.setBaseline(ta.value); changed = true;
          window.notify?.("Saved", "success"); m.close(); }
        catch (x) { window.notify?.(x.message, "error"); }
      });
      return;
    }
    download(p).catch((x) => window.notify?.(x.message, "error"));
  }

  async function upload(files) {
    if (!files?.length || !info?.writable) return;
    const fd = new FormData();
    fd.append("path", path);
    for (const f of files) fd.append("files", f);
    $("[data-foot]").innerHTML = `<span>⬆ Uploading ${files.length} file(s) …</span>`;
    try { await sreq("/fs/upload", { method: "POST", body: fd }); window.notify?.(`${files.length} file(s) uploaded`, "success"); }
    catch (e) { window.notify?.(e.message, "error"); }
    go(path, false);
  }

  root.addEventListener("click", async (ev) => {
    const b = ev.target.closest("[data-a]");
    if (!b || !root.contains(b)) return;
    const a = b.dataset.a;
    if (a === "back") { if (history.length) go(history.pop(), false); }
    else if (a === "up") go(path.split("/").slice(0, -1).join("/"));
    else if (a === "refresh") { meta = await sreq("").catch(() => meta); go(path, false); }
    else if (a === "upload") $("[data-file]").click();
    else if (a === "mkdir" || a === "newfile") {
      const n = await uiPrompt(a === "mkdir" ? "New folder" : "New file", { placeholder: a === "mkdir" ? "Folder name" : "file.txt" });
      if (!n?.trim()) return;
      try {
        if (a === "mkdir") await sreq("/fs/mkdir", { method: "POST", body: JSON.stringify({ path: join(path, n.trim()) }) });
        else await sreq("/fs/write", { method: "POST", body: JSON.stringify({ path: join(path, n.trim()), text: "" }) });
        go(path, false);
      } catch (e) { window.notify?.(e.message, "error"); }
    }
    else if (a === "share") shareDialog(path, { space_id: info.space_id, space_rel: info.space_rel });
    else if (a === "git") gitDialog(path, () => go(path, false));
    else if (a === "newteam" || a === "newpublic") spaceDialog(a === "newteam" ? "team" : "public", null, async () => { meta = await sreq(""); go(path, false); });
    else if (a === "editspace") {
      const sp = currentSpace();
      spaceDialog(sp.kind, sp, async () => { meta = await sreq(""); go(path.split("/")[0]); });
    }
    else if (a === "myshares") mySharesDialog();
  });
  $("[data-file]").addEventListener("change", (e) => { upload([...e.target.files]); e.target.value = ""; });
  const list = $("[data-list]");
  list.addEventListener("dragover", (e) => { if (info?.writable) { e.preventDefault(); list.style.outline = "2px dashed var(--accent)"; } });
  list.addEventListener("dragleave", () => { list.style.outline = ""; });
  list.addEventListener("drop", (e) => { e.preventDefault(); list.style.outline = ""; upload([...(e.dataTransfer?.files || [])]); });

  meta = await sreq("").catch(() => null);
  await go(path, false);
}

async function mySharesDialog() {
  const all = await sreq("/shares");
  const m = modal("My shares", all.mine.length ? all.mine.map((s) => `
    <div style="display:flex;gap:8px;align-items:center;padding:7px 0;border-bottom:1px solid var(--border)">
      <span>${s.is_dir ? "📁" : "📄"}</span>
      <div style="flex:1;min-width:0"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.space_name)} / ${esc(s.path)}</div>
        <div style="font-size:11.5px;color:var(--subtext)">${s.kind === "link" ? "🔗 Link (signed-in users only)" : `👥 ${s.users.length} users · ${s.groups.length} groups${s.write ? " · may change" : ""}`}
        ${s.exists ? "" : " · ⚠ target missing"}</div></div>
      ${s.kind === "link" ? `<button class="btn btn-sm" data-copy="${esc(location.origin + "/#space-share=" + s.token)}">Copy</button>` : ""}
      <button class="btn btn-sm btn-danger" data-del="${esc(s.id)}">Remove</button></div>`).join("")
    : `<div style="color:var(--subtext)">You have not shared anything yet.</div>`, { wide: true });
  m.el.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", () => {
    navigator.clipboard?.writeText(b.dataset.copy); window.notify?.("Link copied", "success");
  }));
  m.el.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
    await sreq(`/shares/${b.dataset.del}`, { method: "DELETE" }); m.close(); mySharesDialog();
  }));
}

// ------------------------------------------------------------------ open a link share
export async function openShareLink(token) {
  let info;
  try { info = await sreq(`/s/${encodeURIComponent(token)}`); }
  catch (e) { window.notify?.(`Share: ${e.message}`, "error"); return; }
  const base = `/s/${encodeURIComponent(token)}`;
  const m = modal(`🔗 ${info.name} (von ${info.owner_name})`, `<div data-v>Lade …</div>`, { wide: true });
  const box = m.el.querySelector("[data-v]");
  async function show(sub) {
    if (!info.is_dir) {
      box.innerHTML = `<p>${ICON({ name: info.name })} ${esc(info.name)} · ${fmtSize(info.size)}</p>
        ${isImage(info.name) ? `<img data-img style="max-width:100%;max-height:60vh;display:block;margin:0 auto 10px">` : ""}
        <button class="btn-primary" data-dl>⬇ Download</button>`;
      if (isImage(info.name)) box.querySelector("[data-img]").src = await blobUrl(`/api/spaces${base}/download?inline=1`);
      box.querySelector("[data-dl]").addEventListener("click", async () => {
        const u = await blobUrl(`/api/spaces${base}/download`);
        const a = document.createElement("a"); a.href = u; a.download = info.name; a.click();
      });
      return;
    }
    const r = await sreq(`${base}/list?path=${q(sub)}`);
    box.innerHTML = `<div style="margin-bottom:6px;color:var(--subtext)">/${esc(sub)}</div>
      ${sub ? `<div data-up style="cursor:pointer;padding:4px 0">↑ ..</div>` : ""}
      ${r.entries.map((e) => `<div data-e="${esc(e.name)}" data-dir="${e.is_dir ? 1 : 0}" style="cursor:pointer;padding:4px 0;border-bottom:1px solid var(--border)">
        ${ICON(e)} ${esc(e.name)} <span style="color:var(--subtext);font-size:11.5px">${e.is_dir ? "" : fmtSize(e.size)}</span></div>`).join("") || "<i>empty</i>"}`;
    box.querySelector("[data-up]")?.addEventListener("click", () => show(sub.split("/").slice(0, -1).join("/")));
    box.querySelectorAll("[data-e]").forEach((el) => el.addEventListener("click", async () => {
      const p = join(sub, el.dataset.e);
      if (el.dataset.dir === "1") return show(p);
      const u = await blobUrl(`/api/spaces${base}/download?path=${q(p)}`);
      const a = document.createElement("a"); a.href = u; a.download = el.dataset.e; a.click();
    }));
  }
  show("");
}

// ------------------------------------------------------------------ App
export async function renderSpacesApp(body, win) {
  // bytera://space/<name>: resolve names from the link to the real path
  // (Teams/<name>, Public/<name> or "My space"). If it finds nothing,
  // it opens the space overview.
  let path = win?.props?.path || "";
  const wanted = win?.props?.openSpace;
  if (wanted && !path) {
    try {
      const meta = await sreq("");
      const n = String(wanted).toLowerCase();
      if (n === "mein space" || n === "my" || n === "personal") path = "My space";
      else {
        const sp = (meta.spaces || []).find((x) => (x.name || "").toLowerCase() === n);
        if (sp) path = (sp.kind === "team" ? "Teams/" : "Public/") + sp.name;
      }
    } catch { /* never mind - then the overview */ }
  }
  return renderSpacesBrowser(body, { path, win });
}
