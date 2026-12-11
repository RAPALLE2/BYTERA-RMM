// notepad.js (Modul "collab", Teilfunktion "notepad")
// ---------------------------------------------------
// Notebook:
//   * "Scratch" = temporary notes (without a folder). They survive a
//     restart/update (server) until you click "🧹 Clean up".
//   * Folders keep notes permanently; "Clean up" leaves them alone.
//   * Saving happens automatically while typing.
// Backend: notepad_routes.py (/api/collab/notepad)

import { getToken } from "/js/app/api.js";
import { esc, uiConfirm, uiPrompt, uiChoice } from "/js/app/utils.js";
import { registerCleanup } from "/js/app/windowmanager.js";

const TEMP = "__temp__";       // view "Scratch"
// Note IDs are paths ("folder/title.md") - encode every segment on its own.
const encId = (id) => String(id).split("/").map(encodeURIComponent).join("/");
// Automatically assigned title ("Note 2026-10-13 21.38.08") -> leave the title field empty
const isAutoTitle = (t) => /^(?:Note|Notiz) \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}( \(\d+\))?$/.test(t || "");

async function req(path, opts = {}) {
  const token = getToken() || "";
  const res = await fetch("/api/collab/notepad" + path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}), ...(opts.headers || {}) },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { /* never mind */ }
    throw new Error(msg);
  }
  return res.json();
}

export async function renderNotepad(body, win) {
  let data = { folders: [], notes: [] };
  let view = TEMP;              // TEMP or folder_id
  let currentId = null;         // opened note
  let saveTimer = null;
  let pending = null;           // {id, fields}

  body.innerHTML = `
    <div class="np" style="display:flex;height:100%;min-height:0;font-size:13px">
      <aside style="width:200px;flex:none;border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0">
        <div style="padding:10px;display:flex;flex-direction:column;gap:6px">
          <button class="btn-primary btn-block" id="np-new">＋ New note</button>
        </div>
        <div id="np-folders" style="flex:1;overflow:auto;padding:0 6px 6px"></div>
        <div style="padding:8px 10px;border-top:1px solid var(--border)">
          <button class="btn btn-sm btn-block" id="np-newfolder">📁 New folder</button>
        </div>
      </aside>
      <section style="width:240px;flex:none;border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0">
        <div style="padding:10px;display:flex;gap:6px;align-items:center;border-bottom:1px solid var(--border)">
          <b id="np-viewname" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></b>
          <span id="np-viewtools"></span>
        </div>
        <div id="np-list" style="flex:1;overflow:auto"></div>
      </section>
      <main style="flex:1;min-width:0;display:flex;flex-direction:column;min-height:0">
        <div id="np-editor" style="flex:1;display:flex;flex-direction:column;min-height:0"></div>
      </main>
    </div>`;

  const $ = (s) => body.querySelector(s);

  // ------------------------------------------------------------ saving
  async function flush() {
    clearTimeout(saveTimer); saveTimer = null;
    if (!pending) return;
    const { id, fields } = pending; pending = null;
    try {
      const n = await req(`/notes/${encId(id)}`, { method: "PATCH", body: JSON.stringify(fields) });
      // The file name follows the title -> the ID may have changed.
      if (n.id !== id) {
        if (currentId === id) currentId = n.id;
        if (pending?.id === id) pending.id = n.id;
      }
      const local = data.notes.find((x) => x.id === id);
      if (local) {
        // UPDATE the object instead of replacing it: the editor holds a reference to it
        // and must know the new ID. Do not overwrite text/title typed meanwhile.
        const { text: _t, title: _ti, ...rest } = n;
        Object.assign(local, rest);
      }
      const st = $("#np-state"); if (st) st.textContent = "✓ saved";
      drawList();
    } catch (e) { window.notify?.("Note not saved: " + e.message, "error"); }
  }
  function queueSave(id, fields) {
    if (pending && pending.id !== id) flush();
    pending = { id, fields: { ...(pending?.fields || {}), ...fields } };
    const st = $("#np-state"); if (st) st.textContent = "… saving";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 600);
  }
  window.addEventListener("beforeunload", flush);
  if (win?.key) registerCleanup(win.key, () => { flush(); window.removeEventListener("beforeunload", flush); });

  // ------------------------------------------------------------ folders
  function drawFolders() {
    const tempCount = data.notes.filter((n) => !n.folder_id).length;
    const item = (id, icon, name, count) => `
      <div class="np-f" data-f="${esc(id)}" style="display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer;
           ${view === id ? "background:rgba(var(--accent-rgb),.14);color:var(--accent)" : ""}">
        <span>${icon}</span><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(name)}</span>
        <span style="font-size:11px;color:var(--subtext)">${count}</span>
      </div>`;
    $("#np-folders").innerHTML =
      item(TEMP, "🗒️", "Scratch", tempCount)
      + `<div style="font-size:11px;color:var(--subtext);padding:10px 8px 4px">FOLDERS</div>`
      + (data.folders.length
        ? data.folders.map((f) => item(f.id, "📁", f.name, data.notes.filter((n) => n.folder_id === f.id).length)).join("")
        : `<div style="font-size:12px;color:var(--subtext);padding:4px 8px">No folders yet</div>`);
    $("#np-folders").querySelectorAll("[data-f]").forEach((el) =>
      el.addEventListener("click", async () => { await flush(); view = el.dataset.f; currentId = null; drawAll(); }));
  }

  // ------------------------------------------------------------ list
  function notesInView() {
    return data.notes.filter((n) => (view === TEMP ? !n.folder_id : n.folder_id === view));
  }

  function drawList() {
    const folder = data.folders.find((f) => f.id === view);
    $("#np-viewname").textContent = view === TEMP ? "🗒️ Scratch" : `📁 ${folder?.name || ""}`;
    $("#np-viewtools").innerHTML = view === TEMP
      ? `<button class="btn btn-sm btn-warn" id="np-clean" title="Delete all temporary notes (folders stay)">🧹 Clean up</button>`
      : `<button class="btn-tool" id="np-rename" title="Rename folder">✏️</button>
         <button class="btn-tool" id="np-delfolder" title="Delete folder">🗑️</button>`;
    $("#np-clean")?.addEventListener("click", clean);
    $("#np-rename")?.addEventListener("click", renameFolder);
    $("#np-delfolder")?.addEventListener("click", deleteFolder);

    const list = notesInView();
    $("#np-list").innerHTML = list.length ? list.map((n) => {
      const title = n.title || (n.text || "").split("\n")[0] || "Untitled";
      const prev = (n.text || "").replace(/\s+/g, " ").slice(0, 80);
      return `<div data-n="${esc(n.id)}" style="padding:9px 12px;border-bottom:1px solid var(--border);cursor:pointer;
                ${n.id === currentId ? "background:rgba(var(--accent-rgb),.10)" : ""}">
          <div style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(title)}</div>
          <div style="font-size:11.5px;color:var(--subtext);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(prev) || "&nbsp;"}</div>
          <div style="font-size:10.5px;color:var(--subtext);margin-top:2px">${new Date(n.updated).toLocaleString()}</div>
        </div>`;
    }).join("") : `<div style="padding:14px;font-size:12.5px;color:var(--subtext)">${view === TEMP
      ? "No temporary notes. Create one with “＋ New note”."
      : "This folder is empty. Notes can be moved here with “Save to folder”."}</div>`;
    $("#np-list").querySelectorAll("[data-n]").forEach((el) =>
      el.addEventListener("click", async () => { await flush(); currentId = el.dataset.n; drawList(); drawEditor(); }));
  }

  // ------------------------------------------------------------ Editor
  function drawEditor() {
    const n = data.notes.find((x) => x.id === currentId);
    const box = $("#np-editor");
    if (!n) {
      box.innerHTML = `<div style="margin:auto;color:var(--subtext);font-size:13px;text-align:center;padding:20px">
        Select a note or create a new one.<br><span style="font-size:12px">Temporary notes are kept until you clean up.<br>
        Saved in your space under <b>${esc(data.location || "My space/Notes")}</b> (also in the explorer and via relay).</span></div>`;
      return;
    }
    const folderName = data.folders.find((f) => f.id === n.folder_id)?.name;
    box.innerHTML = `
      <div style="display:flex;gap:8px;align-items:center;padding:10px;border-bottom:1px solid var(--border);flex-wrap:wrap">
        <input type="text" id="np-title" placeholder="${esc(isAutoTitle(n.title) ? n.title : "Title")}" style="flex:1;min-width:120px"
          value="${esc(isAutoTitle(n.title) ? "" : (n.title || ""))}">
        <button class="btn" id="np-move">${n.folder_id ? "📁 Move" : "💾 Save to folder"}</button>
        <button class="btn btn-danger btn-icon" id="np-del" title="Delete note">🗑️</button>
      </div>
      <textarea id="np-text" class="ui-raw" spellcheck="true" placeholder="Write here …"
        style="flex:1;border:0;border-radius:0;resize:none;padding:12px;font-size:13.5px;line-height:1.55;background:transparent;box-shadow:none"></textarea>
      <div style="display:flex;justify-content:space-between;padding:4px 10px;font-size:11px;color:var(--subtext);border-top:1px solid var(--border)">
        <span>${n.folder_id ? `📁 ${esc(folderName || "")}` : "🗒️ temporary"}</span><span id="np-state">✓ saved</span>
      </div>`;
    const ta = $("#np-text");
    ta.value = n.text || "";
    $("#np-title").addEventListener("input", (e) => { n.title = e.target.value; queueSave(n.id, { title: n.title }); });
    ta.addEventListener("input", () => { n.text = ta.value; queueSave(n.id, { text: n.text }); });
    $("#np-del").addEventListener("click", async () => {
      if (!(await uiConfirm("Delete this note?", { okText: "Delete", danger: true }))) return;
      pending = null; clearTimeout(saveTimer);
      try {
        await req(`/notes/${encId(n.id)}`, { method: "DELETE" });
        data.notes = data.notes.filter((x) => x.id !== n.id);
        currentId = null; drawAll();
      } catch (e) { window.notify?.(e.message, "error"); }
    });
    $("#np-move").addEventListener("click", () => moveNote(n));
    if (!n.text && !n.title) ta.focus();
  }

  // ------------------------------------------------------------ actions
  async function newNote() {
    await flush();
    try {
      const n = await req("/notes", { method: "POST", body: JSON.stringify({ title: "", text: "", folder_id: view === TEMP ? null : view }) });
      data.notes.unshift(n);
      currentId = n.id; drawAll();
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  async function clean() {
    const count = data.notes.filter((n) => !n.folder_id).length;
    if (!count) { window.notify?.("There are no temporary notes.", "info"); return; }
    if (!(await uiConfirm(`Delete ${count} temporary note${count === 1 ? "" : "s"}?`,
      { description: "Notes in folders are kept.", okText: "Clean up", danger: true }))) return;
    await flush();
    try {
      await req("/clean", { method: "POST" });
      data.notes = data.notes.filter((n) => n.folder_id);
      if (!data.notes.some((n) => n.id === currentId)) currentId = null;
      drawAll();
      window.notify?.("Scratch cleaned up.", "success");
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  async function newFolder() {
    const name = await uiPrompt("New folder", { placeholder: "Folder name" });
    if (!name?.trim()) return null;
    try {
      const f = await req("/folders", { method: "POST", body: JSON.stringify({ name: name.trim() }) });
      data.folders.push(f);
      drawFolders();
      return f;
    } catch (e) { window.notify?.(e.message, "error"); return null; }
  }

  async function moveNote(n) {
    await flush();
    const opts = data.folders.filter((f) => f.id !== n.folder_id).map((f) => ({ label: `📁 ${f.name}`, value: f.id }));
    if (n.folder_id) opts.unshift({ label: "🗒️ Back to scratch (temporary)", value: TEMP });
    opts.push({ label: "＋ New folder …", value: "__new__" });
    let target = await uiChoice("Save note to …", opts);
    if (!target) return;
    if (target === "__new__") { const f = await newFolder(); if (!f) return; target = f.id; }
    try {
      const upd = await req(`/notes/${encId(n.id)}`, { method: "PATCH", body: JSON.stringify({ folder_id: target === TEMP ? null : target }) });
      Object.assign(n, upd);
      currentId = n.id;
      view = n.folder_id || TEMP;
      drawAll();
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  async function renameFolder() {
    const f = data.folders.find((x) => x.id === view);
    if (!f) return;
    const name = await uiPrompt("Rename folder", { value: f.name });
    if (!name?.trim()) return;
    try {
      const nf = await req(`/folders/${encodeURIComponent(f.id)}`, { method: "PATCH", body: JSON.stringify({ name: name.trim() }) });
      data = await req("");                 // the IDs of the notes in the folder have changed
      view = nf.id; currentId = null; drawAll();
    }
    catch (e) { window.notify?.(e.message, "error"); }
  }

  async function deleteFolder() {
    const f = data.folders.find((x) => x.id === view);
    if (!f) return;
    if (!(await uiConfirm(`Delete folder “${f.name}”?`,
      { description: "The notes in it are not lost - they become temporary notes (scratch) again.", okText: "Delete", danger: true }))) return;
    try {
      await req(`/folders/${encodeURIComponent(f.id)}`, { method: "DELETE" });
      data = await req("");                 // notes are in scratch now (new IDs)
      view = TEMP; currentId = null; drawAll();
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  function drawAll() { drawFolders(); drawList(); drawEditor(); }

  $("#np-new").addEventListener("click", newNote);
  $("#np-newfolder").addEventListener("click", newFolder);

  try { data = await req(""); }
  catch (e) { $("#np-editor").innerHTML = `<div style="padding:16px;color:var(--danger)">${esc(e.message)}</div>`; }
  drawAll();
}
