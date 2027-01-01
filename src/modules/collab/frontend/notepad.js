// notepad.js (Modul "collab", Teilfunktion "notepad")
// ---------------------------------------------------
// Notebook:
//   * "Scratch" = temporary notes (without a folder). They survive a
//     restart/update (server) until you click "🧹 Clean up".
//   * Folders keep notes permanently; "Clean up" leaves them alone.
//   * Two kinds: plain text (.md) and documents (.html) with formatting, tables, images
//     and drawings (docedit.js, drawpad.js).
//   * Notes can be shared; everybody can write at the same time. While a note is open,
//     the changes of the others arrive every 1.5 s, saving merges (notes_merge.py).
//   * Saving happens automatically while typing.
// Backend: notepad_routes.py (/api/collab/notepad)

import { findLinks, linkify } from "/js/app/links.js";
import { getToken } from "/js/app/api.js";
import { esc, uiConfirm, uiPrompt, uiChoice, downloadBlob } from "/js/app/utils.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { getModuleApi } from "/js/app/modules.js";
import { createDocEditor, htmlToText, textToHtml, shiftPos } from "./docedit.js";

const TEMP = "__temp__";       // view "Scratch"
const SHARED = "__shared__";   // view "Shared with me"
const LIVE_MS = 1500;          // shared notes: how often the changes of others are fetched
// Note IDs are paths ("folder/title.md") - encode every segment on its own.
const encId = (id) => String(id).split("/").map(encodeURIComponent).join("/");
// Automatically assigned title ("Note 2026-10-13 21.38.08") -> leave the title field empty
const isAutoTitle = (t) => /^(?:Note|Notiz) \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}( \(\d+\))?$/.test(t || "");

async function req(path, opts = {}) {
  const token = getToken() || "";
  const res = await fetch("/api/collab/notepad" + path, {
    ...opts,
    headers: { ...(opts.body instanceof FormData ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: "Bearer " + token } : {}), ...(opts.headers || {}) },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { /* never mind */ }
    throw new Error(msg);
  }
  return opts.raw ? res.blob() : res.json();
}
const preview = (n) => (n.kind === "doc" ? htmlToText(n.text) : (n.text || "").replace(/\s+/g, " ")).slice(0, 80);

export async function renderNotepad(body, win) {
  let data = { folders: [], notes: [] };
  let view = TEMP;              // TEMP or folder_id
  let currentId = null;         // opened note
  let saveTimer = null, liveTimer = null, listTimer = null, closed = false;
  let pending = null;           // {id, fields}
  let saving = null;            // running save (promise)
  // The open note: ed = {get, set}, base = rev the text is based on, baseText = that text
  let cur = null;
  const media = new Map();      // image name -> object URL

  body.innerHTML = `
    <div class="np" style="display:flex;height:100%;min-height:0;font-size:13px">
      <aside style="width:200px;flex:none;border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0">
        <div style="padding:10px;display:flex;gap:6px">
          <button class="btn-primary" id="np-new" style="flex:1" title="Document with formatting, images and drawings">＋ New note</button>
          <button class="btn btn-icon" id="np-newtext" title="New plain text note">📝</button>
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
    if (saving) await saving;
    if (!pending) return;
    saving = save(); await saving; saving = null;
  }
  const setState = (txt) => { const st = $("#np-state"); if (st) st.textContent = txt; };

  async function save() {
    const { id, fields } = pending; pending = null;
    const c = cur?.id === id ? cur : null;
    if (c && "text" in fields) { fields.text = c.ed.get(); fields.base = c.base; }
    const send = () => req(`/notes/${encId(id)}`, { method: "PATCH", body: JSON.stringify(fields) });
    try {
      let n;
      try { n = await send(); }
      catch (e) {
        if (e.message !== "need-base" || !c) throw e;      // backend was restarted: send the base text along
        fields.base_text = c.baseText; n = await send();
      }
      // The file name follows the title -> the ID may have changed.
      if (n.id !== id) {
        if (currentId === id) currentId = n.id;
        if (c) c.id = n.id;
        if (pending?.id === id) pending.id = n.id;
      }
      const local = data.notes.find((x) => x.id === id);
      if (local) {
        // UPDATE the object instead of replacing it: the editor holds a reference to it
        // and must know the new ID. Do not overwrite text/title typed meanwhile.
        const { text: _t, title: _ti, ...rest } = n;
        Object.assign(local, rest);
      }
      if (c && "text" in fields) {
        if (c.ed.get() === fields.text) {
          if (n.merged) { c.ed.set(n.text); if (local) local.text = c.ed.get(); }
          c.base = n.rev; c.baseText = n.text;
        } else {
          // Typed on meanwhile: the next save builds on what was just sent and gets the
          // changes of the others by merging.
          c.base = n.sent; c.baseText = fields.text;
        }
      }
      setState("✓ saved");
      drawList();
    } catch (e) { setState("⚠ not saved"); window.notify?.("Note not saved: " + e.message, "error"); }
  }
  function queueSave(id, fields) {
    if (pending && pending.id !== id) flush();
    pending = { id, fields: { ...(pending?.fields || {}), ...fields } };
    setState("… saving");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 600);
  }

  // ------------------------------------------------------------ working together
  async function live() {
    clearTimeout(liveTimer);
    if (closed) return;
    const c = cur;
    const n = data.notes.find((x) => x.id === c?.id);
    if (c && n && !document.hidden && !pending && !saving) {
      try {
        const r = await req(`/live?id=${encodeURIComponent(c.id)}&rev=${encodeURIComponent(c.base)}`);
        if (cur === c && !pending && !saving) {
          if (r.text !== undefined) {
            c.ed.set(r.text); c.base = r.rev; c.baseText = r.text;
            n.text = c.ed.get(); n.updated = Date.now(); drawList();
          }
          const who = $("#np-who");
          if (who) { who.textContent = r.users.length ? `👥 ${r.users.join(", ")}` : ""; who.title = r.users.length ? "Also open right now" : ""; }
        }
      } catch (e) {
        if (cur === c && !c.own && /no longer shared|not found/i.test(e.message)) {
          data.notes = data.notes.filter((x) => x.id !== c.id); currentId = null; drawAll();
          window.notify?.("This note is no longer shared with you", "info");
        }
      }
    }
    if (!closed) liveTimer = setTimeout(live, n?.shared ? LIVE_MS : 6000);
  }
  // Newly shared notes and changes from other devices appear in the list by themselves.
  async function refreshList() {
    clearTimeout(listTimer);
    if (closed) return;
    if (!document.hidden && !pending && !saving) {
      try {
        const d = await req("");
        if (!closed && !pending && !saving) {
          const open = data.notes.find((x) => x.id === currentId);
          data = d;
          if (open) { const i = d.notes.findIndex((x) => x.id === currentId); if (i >= 0) d.notes[i] = Object.assign(open, { ...d.notes[i], text: open.text, title: open.title }); }
          drawFolders(); drawList();
        }
      } catch { /* offline: next time */ }
    }
    if (!closed) listTimer = setTimeout(refreshList, 20000);
  }

  window.addEventListener("beforeunload", flush);
  if (win?.key) registerCleanup(win.key, () => {
    flush(); closed = true; clearTimeout(liveTimer); clearTimeout(listTimer);
    window.removeEventListener("beforeunload", flush);
    for (const p of media.values()) p.then((u) => URL.revokeObjectURL(u)).catch(() => {});
  });

  // ------------------------------------------------------------ folders
  function drawFolders() {
    const tempCount = data.notes.filter((n) => n.own && !n.folder_id).length;
    const toMe = data.notes.filter((n) => !n.own).length;
    const item = (id, icon, name, count) => `
      <div class="np-f" data-f="${esc(id)}" style="display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer;
           ${view === id ? "background:rgba(var(--accent-rgb),.14);color:var(--accent)" : ""}">
        <span>${icon}</span><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(name)}</span>
        <span style="font-size:11px;color:var(--subtext)">${count}</span>
      </div>`;
    $("#np-folders").innerHTML =
      item(TEMP, "🗒️", "Scratch", tempCount)
      + (toMe || view === SHARED ? item(SHARED, "👥", "Shared with me", toMe) : "")
      + `<div style="font-size:11px;color:var(--subtext);padding:10px 8px 4px">FOLDERS</div>`
      + (data.folders.length
        ? data.folders.map((f) => item(f.id, "📁", f.name, data.notes.filter((n) => n.folder_id === f.id).length)).join("")
        : `<div style="font-size:12px;color:var(--subtext);padding:4px 8px">No folders yet</div>`);
    $("#np-folders").querySelectorAll("[data-f]").forEach((el) =>
      el.addEventListener("click", async () => { await flush(); view = el.dataset.f; currentId = null; drawAll(); }));
  }

  // ------------------------------------------------------------ list
  function notesInView() {
    return data.notes.filter((n) => (view === SHARED ? !n.own : n.own && (view === TEMP ? !n.folder_id : n.folder_id === view)));
  }

  function drawList() {
    const folder = data.folders.find((f) => f.id === view);
    $("#np-viewname").textContent = view === TEMP ? "🗒️ Scratch" : view === SHARED ? "👥 Shared with me" : `📁 ${folder?.name || ""}`;
    $("#np-viewtools").innerHTML = view === SHARED ? "" : view === TEMP
      ? `<button class="btn btn-sm btn-warn" id="np-clean" title="Delete all temporary notes (folders stay)">🧹 Clean up</button>`
      : `<button class="btn-tool" id="np-rename" title="Rename folder">✏️</button>
         <button class="btn-tool" id="np-delfolder" title="Delete folder">🗑️</button>`;
    $("#np-clean")?.addEventListener("click", clean);
    $("#np-rename")?.addEventListener("click", renameFolder);
    $("#np-delfolder")?.addEventListener("click", deleteFolder);

    const list = notesInView();
    $("#np-list").innerHTML = list.length ? list.map((n) => {
      const prev = preview(n);
      const title = n.title || prev || "Untitled";
      return `<div data-n="${esc(n.id)}" style="padding:9px 12px;border-bottom:1px solid var(--border);cursor:pointer;
                ${n.id === currentId ? "background:rgba(var(--accent-rgb),.10)" : ""}">
          <div style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${n.kind === "doc" ? "📄 " : ""}${esc(title)}${n.own && n.shared ? ` <span title="Shared">👥</span>` : ""}</div>
          <div style="font-size:11.5px;color:var(--subtext);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(prev) || "&nbsp;"}</div>
          <div style="font-size:10.5px;color:var(--subtext);margin-top:2px">${n.own ? "" : `👤 ${esc(n.owner)} · `}${new Date(n.updated).toLocaleString()}</div>
        </div>`;
    }).join("") : `<div style="padding:14px;font-size:12.5px;color:var(--subtext)">${view === SHARED
      ? "Nobody shares a note with you right now." : view === TEMP
      ? "No temporary notes. Create one with “＋ New note”."
      : "This folder is empty. Notes can be moved here with “Save to folder”."}</div>`;
    $("#np-list").querySelectorAll("[data-n]").forEach((el) =>
      el.addEventListener("click", async () => { await flush(); currentId = el.dataset.n; drawList(); drawEditor(); }));
  }

  // ------------------------------------------------------------ Editor
  function textEditor(box, n) {
    box.innerHTML = `<textarea class="ui-raw" spellcheck="true" placeholder="Write here …" ${n.writable ? "" : "readonly"}
      style="flex:1;border:0;border-radius:0;resize:none;padding:12px;font-size:13.5px;line-height:1.55;background:transparent;box-shadow:none"></textarea>
      <div data-links hidden style="display:flex;gap:4px 10px;flex-wrap:wrap;max-height:64px;overflow:auto;padding:6px 12px;border-top:1px solid var(--border);font-size:12px"></div>`;
    const ta = box.firstElementChild, bar = box.querySelector("[data-links]");
    // A text field cannot contain links - the ones in the text are listed below it.
    let lt = null, shown = "";
    const links = () => {
      const l = findLinks(ta.value), h = l.map((u) => linkify(u)).join("");
      if (h !== shown) { shown = h; bar.innerHTML = h; }
      bar.style.display = l.length ? "flex" : "none";
    };
    ta.addEventListener("input", () => { changed(n); clearTimeout(lt); lt = setTimeout(links, 400); });
    return {
      get: () => ta.value,
      set(v) {
        const [a, b, top] = [ta.selectionStart, ta.selectionEnd, ta.scrollTop], old = ta.value;
        ta.value = v;
        if (old) { ta.setSelectionRange(shiftPos(a, old, v), shiftPos(b, old, v)); ta.scrollTop = top; }
        links();
      },
      focus: () => ta.focus(),
    };
  }
  const getMedia = (id, name) => {
    if (!media.has(name)) {
      const p = req(`/media/${name}?note=${encodeURIComponent(id)}`, { raw: true }).then((b) => URL.createObjectURL(b));
      media.set(name, p);
      p.catch(() => media.delete(name));       // try again next time
    }
    return media.get(name);
  };
  const docEditor = (box, n) => createDocEditor(box, {
    readOnly: !n.writable,
    onInput: () => changed(n),
    media: (name) => getMedia(n.id, name),
    strokes: async (name) => JSON.parse(await (await req(`/media/${name}.json?note=${encodeURIComponent(n.id)}`, { raw: true })).text()),
    async upload(file, draw = "") {
      const fd = new FormData();
      fd.append("note", n.id); fd.append("file", file); fd.append("draw", draw);
      const { name } = await req("/media", { method: "POST", body: fd });
      media.set(name, Promise.resolve(URL.createObjectURL(file)));
      return name;
    },
  });
  function changed(n) {
    if (cur?.id !== n.id) return;
    n.text = cur.ed.get();
    queueSave(n.id, { text: n.text });
  }

  function drawEditor() {
    const n = data.notes.find((x) => x.id === currentId);
    const box = $("#np-editor");
    cur = null;
    if (!n) {
      box.innerHTML = `<div style="margin:auto;color:var(--subtext);font-size:13px;text-align:center;padding:20px">
        Select a note or create a new one.<br><span style="font-size:12px">Temporary notes are kept until you clean up.<br>
        Saved in your space under <b>${esc(data.location || "My space/Notes")}</b> (also in the explorer and via relay).</span></div>`;
      return;
    }
    const folderName = data.folders.find((f) => f.id === n.folder_id)?.name;
    box.innerHTML = `
      <div style="display:flex;gap:8px;align-items:center;padding:10px;border-bottom:1px solid var(--border);flex-wrap:wrap">
        <input type="text" id="np-title" placeholder="${esc(isAutoTitle(n.title) ? n.title : "Title")}" style="flex:1;min-width:120px" ${n.own ? "" : "readonly"}
          value="${esc(isAutoTitle(n.title) ? "" : (n.title || ""))}">
        ${n.own ? `<button class="btn btn-icon ${n.shared ? "active" : ""}" id="np-share" title="Share - write together with others">👥</button>
        <button class="btn" id="np-move">${n.folder_id ? "📁 Move" : "💾 Save to folder"}</button>` : ""}
        <button class="btn btn-icon" id="np-more" title="More">⋯</button>
        ${n.own ? `<button class="btn btn-danger btn-icon" id="np-del" title="Delete note">🗑️</button>` : ""}
      </div>
      <div id="np-body" style="flex:1;display:flex;flex-direction:column;min-height:0"></div>
      <div style="display:flex;gap:12px;padding:4px 10px;font-size:11px;color:var(--subtext);border-top:1px solid var(--border)">
        <span>${!n.own ? `👤 ${esc(n.owner)}${n.writable ? "" : " · read only"}` : n.folder_id ? `📁 ${esc(folderName || "")}` : "🗒️ temporary"}</span>
        <span id="np-who" style="flex:1;color:var(--accent)" data-no-i18n></span><span id="np-state">✓ saved</span>
      </div>`;
    const ed = (n.kind === "doc" ? docEditor : textEditor)($("#np-body"), n);
    cur = { id: n.id, own: n.own, ed, base: n.rev, baseText: n.text };
    ed.set(n.text || "");
    $("#np-title").addEventListener("input", (e) => { if (n.own) { n.title = e.target.value; queueSave(n.id, { title: n.title }); } });
    $("#np-del")?.addEventListener("click", async () => {
      if (!(await uiConfirm("Delete this note?", { description: "It stays in “Deleted files” of your space for a while.", okText: "Delete", danger: true }))) return;
      pending = null; clearTimeout(saveTimer);
      try {
        await req(`/notes/${encId(n.id)}`, { method: "DELETE" });
        data.notes = data.notes.filter((x) => x.id !== n.id);
        currentId = null; drawAll();
      } catch (e) { window.notify?.(e.message, "error"); }
    });
    $("#np-move")?.addEventListener("click", () => moveNote(n));
    $("#np-share")?.addEventListener("click", () => shareNote(n));
    $("#np-more").addEventListener("click", () => more(n));
    if (!n.text && n.writable) ed.focus();
    live();
  }

  // ------------------------------------------------------------ share, history, export
  async function shareNote(n) {
    await flush();
    const sp = getModuleApi("spaces");
    if (!sp?.shareDialog) { window.notify?.("Sharing needs the module “Spaces”.", "warn"); return; }
    await sp.shareDialog(`${data.location}/${n.id}`, { space_id: data.space_id, space_rel: `Notes/${n.id}` }, () => refreshList());
  }

  async function more(n) {
    const sp = getModuleApi("spaces");
    const opts = [];
    if (n.own && sp?.versionsDialog) opts.push({ label: "🕘 Previous versions", value: "versions" });
    if (n.own && n.kind !== "doc") opts.push({ label: "📄 Turn into a document (formatting, images, drawings)", value: "doc" });
    opts.push({ label: "⬇ Word file (.doc)", value: "word" }, { label: "⬇ Web page (.html)", value: "html" }, { label: "🖨️ Print / PDF", value: "print" });
    opts.unshift({ label: "★ Add to favourites", value: "fav" });
    const what = await uiChoice(n.title || "Note", opts);
    if (!what) return;
    if (what === "fav") {
      const { addPin } = await import("/js/app/sidebar.js");
      addPin({ kind: "app", appId: "notepad", props: { note: n.id }, key: "notepad", w: 980, h: 640, label: n.title || "Note", icon: "📝" }, { s: true, d: false });
      window.notify?.("Added to the favourites", "success", 2500);
      return;
    }
    await flush();
    try {
      if (what === "versions") { await sp.versionsDialog(`${data.location}/${n.id}`, () => live()); return; }
      if (what === "doc") {
        const d = await req("/notes", { method: "POST", body: JSON.stringify({ kind: "doc", title: n.title, text: textToHtml(n.text), folder_id: n.folder_id }) });
        await req(`/notes/${encId(n.id)}`, { method: "DELETE" });
        data = await req(""); currentId = d.id; drawAll();
        return;
      }
      const page = n.kind === "doc" ? await cur.ed.html(n.title)
        : `<!doctype html><html><head><meta charset="utf-8"><title>${esc(n.title)}</title></head><body>${textToHtml(n.text)}</body></html>`;
      if (what === "print") {
        const f = document.createElement("iframe");
        f.style.cssText = "position:fixed;width:0;height:0;border:0";
        f.srcdoc = page;
        f.onload = () => { f.contentWindow.addEventListener("afterprint", () => f.remove()); f.contentWindow.focus(); f.contentWindow.print(); };
        document.body.appendChild(f);
      } else downloadBlob(`${n.title || "Note"}.${what === "word" ? "doc" : "html"}`, "\ufeff" + page, what === "word" ? "application/msword" : "text/html");
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  // ------------------------------------------------------------ actions
  async function newNote(kind) {
    await flush();
    try {
      const n = await req("/notes", { method: "POST", body: JSON.stringify({ title: "", text: "", kind, folder_id: view === TEMP || view === SHARED ? null : view }) });
      data.notes.unshift(n);
      if (view === SHARED) view = TEMP;
      currentId = n.id; drawAll();
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  async function clean() {
    const count = data.notes.filter((n) => n.own && !n.folder_id).length;
    if (!count) { window.notify?.("There are no temporary notes.", "info"); return; }
    if (!(await uiConfirm(`Delete ${count} temporary note${count === 1 ? "" : "s"}?`,
      { description: "Notes in folders are kept.", okText: "Clean up", danger: true }))) return;
    await flush();
    try {
      await req("/clean", { method: "POST" });
      data.notes = data.notes.filter((n) => !n.own || n.folder_id);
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

  $("#np-new").addEventListener("click", () => newNote("doc"));
  $("#np-newtext").addEventListener("click", () => newNote("text"));
  $("#np-newfolder").addEventListener("click", newFolder);

  try {
    data = await req("");
    const want = win?.props?.note && data.notes.find((n) => n.id === win.props.note);      // favourite "this note"
    if (want) { currentId = want.id; view = !want.own ? SHARED : want.folder_id || TEMP; }
    else if (win?.props?.note) window.notify?.("This note does not exist any more (renamed or deleted)", "warning", 5000);
  }
  catch (e) { $("#np-editor").innerHTML = `<div style="padding:16px;color:var(--danger)">${esc(e.message)}</div>`; }
  drawAll();
  listTimer = setTimeout(refreshList, 20000);
}
