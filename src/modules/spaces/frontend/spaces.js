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
import { esc, uiConfirm, uiPrompt, uiChoice, uiModal } from "/js/app/utils.js";
import { createFileView } from "/js/app/fileview.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { versionsDialog, deletedDialog } from "./versions.js";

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

/** Load a file with login -> object URL (for <img>, <audio>, download). */
export async function blobUrl(url) {
  const token = getToken() || "";
  const res = await fetch(url, { headers: token ? { Authorization: "Bearer " + token } : {} });
  if (!res.ok) throw new Error(res.status === 401 ? "Please sign in" : res.statusText);
  return URL.createObjectURL(await res.blob());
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
export async function shareDialog(path, ref, onDone) {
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
        <span style="flex:1">${s.kind === "link" ? "🔗 Link" : `👥 ${rmmPlural(s.users.length, "user", "users")}, ${rmmPlural(s.groups.length, "group", "groups")}${s.write ? " · change" : ""}`}</span>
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
  // The list is the shared file view (app/fileview.js): same buttons,
  // shortcuts and context menu as the client explorer, relay and source code.
  // Only the spaces specials (share, Git, team/public spaces) are added here.
  let meta = await sreq("").catch(() => null);      // answer of /api/spaces
  let view = null;

  function _updateLink(p) {
    if (opts.win) opts.win.getLink = () => "bytera://space" + (p ? "/" + p.split("/").map(encodeURIComponent).join("/") : "");
  }

  function currentSpace(path) {
    const [head, name] = path.split("/");
    if (!meta || !name) return null;
    const kind = head === "Teams" ? "team" : head === "Public" ? "public" : null;
    return kind ? meta.spaces.find((s) => s.kind === kind && s.name === name) : null;
  }
  const reloadMeta = async () => { meta = await sreq("").catch(() => meta); };

  const tb = (slot, label, fn, primary = false) => {
    const b = document.createElement("button");
    b.className = primary ? "btn-primary" : "btn";
    b.textContent = label;
    b.addEventListener("click", fn);
    slot.appendChild(b);
  };

  const adapter = {
    rootLabel: "☁️ Spaces",
    sep: "/",
    columns: ["size", "mtime"],
    async list(p) {
      const info = await sreq(`/fs/list?path=${q(p)}`);
      return {
        path: p,
        writable: !!info.writable,
        can_share: !!info.can_share,
        space_id: info.space_id,
        space_rel: info.space_rel,
        virtual: !!info.virtual,
        note: info.virtual ? "Nothing here yet." : "",
        entries: (info.entries || []).map((e) => ({
          name: e.name, path: join(p, e.name), isDir: !!e.is_dir, size: e.size || 0, mtime: e.mtime || 0,
          virtual: !!e.virtual, icon: ICON(e),
        })),
      };
    },
    canWrite: (listing, entry) => !!listing?.writable && !(entry && entry.virtual),
    readBlob: async (e) => {
      const token = getToken() || "";
      const res = await fetch(`/api/spaces/fs/download?path=${q(e.path)}&inline=1`, { headers: token ? { Authorization: "Bearer " + token } : {} });
      if (!res.ok) throw new Error(res.status === 401 ? "Please sign in" : res.statusText);
      return res.blob();
    },
    writeText: (p, text) => sreq("/fs/write", { method: "POST", body: JSON.stringify({ path: p, text }) }),
    mkdir: (p) => sreq("/fs/mkdir", { method: "POST", body: JSON.stringify({ path: p }) }),
    rename: (e, dst) => sreq("/fs/move", { method: "POST", body: JSON.stringify({ src: e.path, dst }) }),
    remove: (e) => sreq("/fs/delete", { method: "POST", body: JSON.stringify({ path: e.path }) }),
    async upload(dir, files) {
      const fd = new FormData();
      fd.append("path", dir);
      for (const f of files) fd.append("files", f);
      await sreq("/fs/upload", { method: "POST", body: fd });
    },
    entryMenu(e, c) {
      const items = [];
      if (c.listing?.writable && !e.isDir && !e.virtual) {
        items.push({ icon: "🕘", label: "Previous versions", fn: () => versionsDialog(e.path, () => view.refresh()) });
      }
      if (c.listing?.can_share && !e.virtual) {
        items.push({ icon: "🔗", label: "Share", fn: () => shareDialog(e.path, { space_id: c.listing.space_id, space_rel: join(c.listing.space_rel, e.name) }) });
      }
      return items;
    },
    toolbar(slot, c) {
      const path = c.path, info = c.listing;
      const head = path.split("/")[0];
      const depth = path ? path.split("/").length : 0;
      if (info?.writable) tb(slot, "🌿 Git", () => gitDialog(path, () => view.refresh()));
      if (info?.writable) tb(slot, "♻️ Deleted files", () => deletedDialog(path, () => view.refresh()));
      if (info?.can_share && depth > (head === "My space" ? 1 : 2)) {
        tb(slot, "🔗 Share folder", () => shareDialog(path, { space_id: info.space_id, space_rel: info.space_rel }));
      }
      if (head === "Teams" && depth === 1 && meta?.can_create?.team) {
        tb(slot, "＋ Teamspace", () => spaceDialog("team", null, async () => { await reloadMeta(); view.refresh(); }), true);
      }
      if (head === "Public" && depth === 1 && meta?.can_create?.public) {
        tb(slot, "＋ Public Space", () => spaceDialog("public", null, async () => { await reloadMeta(); view.refresh(); }), true);
      }
      const sp = currentSpace(path);
      if (sp && sp.level >= 3 && depth === 2) {
        tb(slot, "⚙️ Manage space", () => spaceDialog(sp.kind, sp, async () => { await reloadMeta(); view.go(head); }));
      }
      if (!path) tb(slot, "🔗 My shares", () => mySharesDialog());
    },
    footer(listing) {
      if (!listing) return "";
      const out = [];
      if (!listing.virtual) out.push(listing.writable ? "✏️ write access" : "");
      if (!view?.path() && meta?.personal) out.push(`My space: ${fmtSize(meta.personal.used)}${meta.quota_mb ? ` of ${meta.quota_mb} MB` : ""}`);
      return out.filter(Boolean).join(" · ");
    },
    onNavigate(p) { _updateLink(p); },
  };

  _updateLink(opts.path || "");
  view = createFileView(root, adapter, { path: opts.path || "" });
  return view;
}

async function mySharesDialog() {
  const all = await sreq("/shares");
  const m = modal("My shares", all.mine.length ? all.mine.map((s) => `
    <div style="display:flex;gap:8px;align-items:center;padding:7px 0;border-bottom:1px solid var(--border)">
      <span>${s.is_dir ? "📁" : "📄"}</span>
      <div style="flex:1;min-width:0"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.space_name)} / ${esc(s.path)}</div>
        <div style="font-size:11.5px;color:var(--subtext)">${s.kind === "link" ? "🔗 Link (signed-in users only)" : `👥 ${rmmPlural(s.users.length, "user", "users")} · ${rmmPlural(s.groups.length, "group", "groups")}${s.write ? " · may change" : ""}`}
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
  const view = await renderSpacesBrowser(body, { path, win });
  if (win?.key) registerCleanup(win.key, () => { try { view.destroy(); } catch { /* never mind */ } });
  return view;
}
