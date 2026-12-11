// workbay.js
// ----------
// Work Bay: a small, always-on-top personal dock that opens in the bottom-left
// corner. Inspired by macOS tools like Dropzone, Yoink and Unclutter. Tabs:
//   📝 Note      - a scratch note (stored via the Notepad app of "collab",
//                  i.e. in the user's personal Space).
//   📋 Clipboard - a simple scratch clipboard, same storage; copy/paste to the
//                  system clipboard.
//   📎 Files     - a file shelf in the user's personal Space ("My space/Work
//                  Bay"): drag files in to stash them, download them back out,
//                  or delete them.
//   ⭐ Favorites  - quick-launch tiles for the apps you use most.
//   🗃️ Apps      - parked windows. IN: drag any window onto the Work Bay, use
//                  "Park in Work Bay" or the "＋ Park app" picker. OUT: click
//                  a parked app, ⏏, "All out", or drag it out of the bay (it
//                  lands where you let go). ✕ closes it.
//
// No own backend: notes/clipboard go through /api/collab/notepad, the file
// shelf through /api/spaces, favorites live in localStorage.

import { esc } from "/js/app/utils.js";
import { moduleRequest } from "/js/app/modules.js";
import { getToken } from "/js/app/api.js";
import { getCatalogApps, openMenuApp, catalogEntry } from "/js/app/startmenu.js";
import {
  registerCleanup, registerWindowDropTarget, unregisterWindowDropTarget,
  listParkedWindows, unparkWindow, closeWindow, parkWindow, unparkWindowAt, listParkableWindows,
} from "/js/app/windowmanager.js";

// ---- Notepad (note + clipboard), per user via the "collab" module ----
const NP = "/api/collab/notepad";
const NOTE_TITLE = "Work Bay";
const CLIP_TITLE = "Work Bay – Clipboard";
async function ensureNote(title) {
  const d = await moduleRequest(NP);
  let n = (d.notes || []).find((x) => x.folder_id == null && x.title === title);
  if (!n) n = await moduleRequest(NP + "/notes", { method: "POST", body: JSON.stringify({ title, text: "", folder_id: null }) });
  return n;
}
const encId = (id) => id.split("/").map(encodeURIComponent).join("/");
const saveNote = (id, text) => moduleRequest(NP + "/notes/" + encId(id), { method: "PATCH", body: JSON.stringify({ text }) });

// ---- File shelf, in the user's personal Space via the "spaces" module ----
const SHELF = "My space/Work Bay";   // the old path "Mein Space/…" is resolved by the spaces legacy alias
const fmtSize = (b) => b > 1048576 ? (b / 1048576).toFixed(1) + " MB" : b > 1024 ? (b / 1024).toFixed(0) + " KB" : b + " B";
async function ensureShelf() {
  try { await moduleRequest("/api/spaces/fs/mkdir", { method: "POST", body: JSON.stringify({ path: SHELF }) }); } catch { /* exists */ }
}
async function listShelf() {
  const r = await moduleRequest(`/api/spaces/fs/list?path=${encodeURIComponent(SHELF)}`);
  return (r.entries || []).filter((e) => !e.is_dir);
}
async function uploadShelf(fileList) {
  const fd = new FormData();
  fd.append("path", SHELF);
  for (const f of fileList) fd.append("files", f, f.name);
  const res = await fetch("/api/spaces/fs/upload", {
    method: "POST", headers: { Authorization: `Bearer ${getToken()}` }, body: fd });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Upload failed (${res.status})`);
}
const deleteShelf = (name) => moduleRequest("/api/spaces/fs/delete", { method: "POST", body: JSON.stringify({ path: SHELF + "/" + name }) });
async function downloadShelf(name) {
  const res = await fetch(`/api/spaces/fs/download?path=${encodeURIComponent(SHELF + "/" + name)}`,
    { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!res.ok) { window.notify?.("Download failed", "error"); return; }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---- Favorites (quick-launch apps), per browser ----
const FAV_KEY = "rmm_workbay_favs";
const favs = () => { try { return JSON.parse(localStorage.getItem(FAV_KEY) || "[]"); } catch { return []; } };
const setFavs = (a) => localStorage.setItem(FAV_KEY, JSON.stringify(a));

export function renderWorkbay(body, win) {
  body.innerHTML = `
    <div class="wb-root" style="display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px">
      <div class="tab-bar wb-tabs" style="padding:6px 6px 0">
        <button class="tab-btn wb-tab" data-tab="note" title="Note">📝</button>
        <button class="tab-btn wb-tab" data-tab="clip" title="Clipboard">📋</button>
        <button class="tab-btn wb-tab" data-tab="files" title="Files">📎</button>
        <button class="tab-btn wb-tab" data-tab="favs" title="Favorites">⭐</button>
        <button class="tab-btn wb-tab" data-tab="apps" title="Parked apps">🗃️ <span class="wb-badge" style="display:none;background:var(--accent);color:#fff;border-radius:8px;padding:0 5px;font-size:11px"></span></button>
      </div>
      <div class="wb-body" style="flex:1;min-height:0;padding:6px;display:flex;flex-direction:column"></div>
    </div>`;

  const tabsEl = body.querySelector(".wb-tabs");
  const bodyEl = body.querySelector(".wb-body");
  const badge = body.querySelector(".wb-badge");
  let tab = "note";
  let noteRef = null, clipRef = null;
  let saveTimer = null;

  const setActiveTabStyle = () => tabsEl.querySelectorAll(".wb-tab")
    .forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));

  // ---- note / clipboard editor backed by a scratch note ----
  function noteEditor(ref, extraTop) {
    const wrap = document.createElement("div");
    wrap.style.cssText = "flex:1;min-height:0;display:flex;flex-direction:column;gap:6px";
    if (extraTop) wrap.appendChild(extraTop);
    const ta = document.createElement("textarea");
    ta.style.cssText = "flex:1;min-height:0;width:100%;resize:none;box-sizing:border-box";
    ta.disabled = !ref; ta.value = ref ? (ref.text || "") : "";
    ta.placeholder = ref ? "" : "Loading…";
    const save = () => { if (ref) { clearTimeout(saveTimer); saveTimer = setTimeout(() => { ref.text = ta.value; saveNote(ref.id, ta.value).catch(() => {}); }, 600); } };
    ta.addEventListener("input", save);
    ta.addEventListener("blur", () => { if (ref) { clearTimeout(saveTimer); ref.text = ta.value; saveNote(ref.id, ta.value).catch(() => {}); } });
    wrap.appendChild(ta);
    return { wrap, ta };
  }

  async function renderNote() {
    bodyEl.innerHTML = "";
    const { wrap, ta } = noteEditor(noteRef);
    bodyEl.appendChild(wrap);
    if (!noteRef) { try { noteRef = await ensureNote(NOTE_TITLE); ta.disabled = false; ta.placeholder = ""; ta.value = noteRef.text || ""; } catch { ta.placeholder = "Notepad module not available."; } }
  }

  async function renderClip() {
    bodyEl.innerHTML = "";
    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;gap:6px";
    bar.innerHTML = `<button class="btn" id="wb-copy">📋 Copy</button><button class="btn" id="wb-paste">📥 Paste</button>`;
    const { wrap, ta } = noteEditor(clipRef, bar);
    bodyEl.appendChild(wrap);
    if (!clipRef) { try { clipRef = await ensureNote(CLIP_TITLE); ta.disabled = false; ta.placeholder = ""; ta.value = clipRef.text || ""; } catch { ta.placeholder = "Notepad module not available."; } }
    bar.querySelector("#wb-copy").onclick = async () => {
      try { await navigator.clipboard.writeText(ta.value); window.notify?.("Copied to clipboard", "success", 1500); } catch { window.notify?.("Clipboard not available", "warn"); }
    };
    bar.querySelector("#wb-paste").onclick = async () => {
      try { const t = await navigator.clipboard.readText(); ta.value = ta.value ? (ta.value + "\n" + t) : t; if (clipRef) { clipRef.text = ta.value; saveNote(clipRef.id, ta.value).catch(() => {}); } } catch { window.notify?.("Clipboard not available", "warn"); }
    };
  }

  // ---- file shelf (personal Space) ----
  async function renderFiles() {
    bodyEl.innerHTML = "";
    const drop = document.createElement("div");
    drop.style.cssText = "border:1px dashed var(--border);border-radius:8px;padding:8px;text-align:center;color:var(--subtext);font-size:12px;cursor:pointer";
    drop.textContent = "Drop files here to stash — or click to pick";
    const input = document.createElement("input");
    input.type = "file"; input.multiple = true; input.style.display = "none";
    const list = document.createElement("div");
    list.style.cssText = "flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:4px;margin-top:6px";
    bodyEl.appendChild(drop); bodyEl.appendChild(input); bodyEl.appendChild(list);

    const refresh = async () => {
      list.innerHTML = `<div style="color:var(--subtext);font-size:12px">Loading…</div>`;
      try {
        await ensureShelf();
        const files = await listShelf();
        list.innerHTML = "";
        if (!files.length) { list.innerHTML = `<div style="color:var(--subtext);font-size:12px;text-align:center;padding:8px">No files stashed</div>`; return; }
        for (const f of files) {
          const row = document.createElement("div");
          row.style.cssText = "display:flex;align-items:center;gap:8px;padding:5px 7px;border:1px solid var(--border);border-radius:7px";
          row.innerHTML = `<span>📄</span>
            <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(f.name)}">${esc(f.name)}</span>
            <span style="color:var(--subtext);font-size:11px">${fmtSize(f.size || 0)}</span>
            <button class="btn btn-sm btn-icon wb-dl" title="Download">⬇️</button>
            <button class="btn btn-sm btn-icon btn-danger wb-rm" title="Remove">✕</button>`;
          row.querySelector(".wb-dl").onclick = () => downloadShelf(f.name);
          row.querySelector(".wb-rm").onclick = async () => { try { await deleteShelf(f.name); refresh(); } catch (e) { window.notify?.(esc(e.message), "error"); } };
          list.appendChild(row);
        }
      } catch (e) { list.innerHTML = `<div style="color:var(--danger);font-size:12px">${esc(e.message || "Spaces module not available")}</div>`; }
    };

    const doUpload = async (fl) => {
      if (!fl || !fl.length) return;
      list.innerHTML = `<div style="color:var(--subtext);font-size:12px">Uploading…</div>`;
      try { await ensureShelf(); await uploadShelf(fl); } catch (e) { window.notify?.(esc(e.message), "error"); }
      refresh();
    };
    drop.onclick = () => input.click();
    input.onchange = () => doUpload(input.files);
    drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.style.background = "var(--hover)"; });
    drop.addEventListener("dragleave", () => { drop.style.background = ""; });
    drop.addEventListener("drop", (e) => { e.preventDefault(); drop.style.background = ""; if (e.dataTransfer?.files?.length) doUpload(e.dataTransfer.files); });
    refresh();
  }

  // ---- favorites (quick-launch apps) ----
  function renderFavs() {
    bodyEl.innerHTML = "";
    const grid = document.createElement("div");
    grid.style.cssText = "flex:1;min-height:0;overflow:auto;display:grid;grid-template-columns:repeat(4,1fr);gap:8px;align-content:start";
    const ids = favs();
    for (const id of ids) {
      const c = catalogEntry(id);
      if (!c) continue;
      const tile = document.createElement("button");
      tile.className = "btn btn-tile"; tile.title = c.label;
      tile.style.cssText = "position:relative;min-width:0";
      tile.innerHTML = `<span style="font-size:20px">${c.icon || "📦"}</span>
        <span style="font-size:var(--ui-fs-sm);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%">${esc(c.label)}</span>
        <span class="wb-fav-x" title="Remove favorite" style="position:absolute;top:1px;right:3px;font-size:11px;opacity:.6">✕</span>`;
      tile.querySelector(".wb-fav-x").onclick = (e) => { e.stopPropagation(); setFavs(favs().filter((x) => x !== id)); renderFavs(); };
      tile.addEventListener("click", () => openMenuApp(id));
      grid.appendChild(tile);
    }
    if (!ids.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "grid-column:1/-1;color:var(--subtext);font-size:12px;text-align:center;padding:8px";
      empty.textContent = "No favorites yet — add one below";
      grid.appendChild(empty);
    }
    bodyEl.appendChild(grid);

    // add picker
    const add = document.createElement("select");
    add.style.cssText = "margin-top:6px;width:100%";
    const pool = getCatalogApps().filter((a) => !favs().includes(a.id));
    add.innerHTML = `<option value="">＋ Add favorite…</option>` + pool.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`).join("");
    add.onchange = () => { if (add.value && !favs().includes(add.value)) { setFavs([...favs(), add.value]); renderFavs(); } };
    bodyEl.appendChild(add);
  }

  // ---- parked apps ----
  // In:  drag a window onto the bay, "Park in Work Bay" in the window menu, or
  //      the "＋ Park app" picker here (works on phones/tablets too).
  // Out: click a row / ⏏, or drag the row (or its ⠿ grip on touch) out of the
  //      bay - the window lands where you let go. "All out" empties the bay.
  function renderApps() {
    appsSig = sigOf();
    bodyEl.innerHTML = "";
    const parked = listParkedWindows();
    const parkable = listParkableWindows();

    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;gap:6px;align-items:center;margin-bottom:6px";
    bar.innerHTML = `
      <select class="wb-park-pick" style="flex:1;min-width:0" ${parkable.length ? "" : "disabled"}>
        <option value="">${parkable.length ? "＋ Park app…" : "No open apps to park"}</option>
        ${parkable.length > 1 ? `<option value="*">＋ Park all open apps (${parkable.length})</option>` : ""}
        ${parkable.map((w) => `<option value="${esc(w.key)}">${esc(w.title)}</option>`).join("")}
      </select>
      <button class="btn btn-sm wb-all-out" title="Bring all parked apps back" ${parked.length ? "" : "disabled"}>⏏ All out</button>`;
    bodyEl.appendChild(bar);
    const pick = bar.querySelector(".wb-park-pick");
    pick.onchange = () => {
      const v = pick.value;
      if (!v) return;
      if (v === "*") for (const w of listParkableWindows()) parkWindow(w.key);
      else parkWindow(v);
      renderApps(); updateBadge();
    };
    bar.querySelector(".wb-all-out").onclick = () => { for (const w of listParkedWindows()) unparkWindow(w.key); };

    if (!parked.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "flex:1;display:flex;flex-direction:column;gap:4px;align-items:center;justify-content:center;text-align:center;color:var(--subtext);font-size:12px;border:1px dashed var(--border);border-radius:8px;padding:8px";
      empty.innerHTML = `<div>No parked apps</div><div style="font-size:11.5px">Drag a window here, use “Park in Work Bay” in its menu, or pick one above.</div>`;
      bodyEl.appendChild(empty); return;
    }
    const wrapList = document.createElement("div");
    wrapList.style.cssText = "flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:4px";
    for (const w of parked) {
      const row = document.createElement("div");
      row.className = "wb-app-row";
      row.title = "Click to bring it back – or drag it out of the Work Bay";
      row.innerHTML = `<span class="wb-grip" title="Drag out">⠿</span>
        ${w.clientColor ? `<span style="width:9px;height:9px;border-radius:50%;flex:none;background:${esc(w.clientColor)}"></span>` : "<span>🗔</span>"}
        <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(w.title)}</span>
        <button class="btn btn-sm btn-icon wb-eject" title="Bring back">⏏</button>
        <button class="btn btn-sm btn-icon btn-danger wb-close" title="Close">✕</button>`;
      row.querySelector(".wb-eject").addEventListener("click", (e) => { e.stopPropagation(); unparkWindow(w.key); });
      row.querySelector(".wb-close").addEventListener("click", (e) => { e.stopPropagation(); closeWindow(w.key); });
      attachDragOut(row, w);
      wrapList.appendChild(row);
    }
    bodyEl.appendChild(wrapList);
  }

  // Pointer-based (mouse, pen, touch via the grip): a click brings the app
  // back in place, a drag that ends OUTSIDE the bay drops it at that spot.
  function attachDragOut(row, w) {
    row.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || ev.target.closest("button")) return;
      const onGrip = !!ev.target.closest(".wb-grip");
      if (ev.pointerType === "touch" && !onGrip) {
        // touch on the row (not the grip): plain tap = bring back, scrolling stays possible
        const sx = ev.clientX, sy = ev.clientY;
        const up = (e2) => { row.removeEventListener("pointerup", up);
          if (Math.abs(e2.clientX - sx) + Math.abs(e2.clientY - sy) < 8) unparkWindow(w.key); };
        row.addEventListener("pointerup", up, { once: true });
        return;
      }
      ev.preventDefault();
      const sx = ev.clientX, sy = ev.clientY;
      let ghost = null;
      try { row.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
      const outside = (x, y) => {
        const r = win._el.getBoundingClientRect();
        return x < r.left || x > r.right || y < r.top || y > r.bottom;
      };
      const move = (e) => {
        if (!ghost && Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) < 6) return;
        if (!ghost) {
          ghost = document.createElement("div");
          ghost.className = "wb-ghost";
          ghost.textContent = "🗔 " + w.title;
          document.body.appendChild(ghost);
          row.classList.add("wb-dragging");
        }
        ghost.style.left = `${e.clientX + 12}px`;
        ghost.style.top = `${e.clientY + 8}px`;
        ghost.style.borderStyle = outside(e.clientX, e.clientY) ? "solid" : "dashed";
      };
      const end = (e) => {
        row.removeEventListener("pointermove", move);
        row.removeEventListener("pointerup", end);
        row.removeEventListener("pointercancel", end);
        row.classList.remove("wb-dragging");
        if (ghost) {
          ghost.remove();
          if (e.type === "pointerup" && outside(e.clientX, e.clientY)) unparkWindowAt(w.key, e.clientX, e.clientY);
        } else if (e.type === "pointerup") {
          unparkWindow(w.key);          // simple click
        }
      };
      row.addEventListener("pointermove", move);
      row.addEventListener("pointerup", end);
      row.addEventListener("pointercancel", end);
    });
  }

  function render() {
    setActiveTabStyle();
    if (tab === "note") renderNote();
    else if (tab === "clip") renderClip();
    else if (tab === "files") renderFiles();
    else if (tab === "favs") renderFavs();
    else renderApps();
  }
  const updateBadge = () => { const n = listParkedWindows().length; badge.style.display = n ? "" : "none"; badge.textContent = n; };

  tabsEl.querySelectorAll(".wb-tab").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.tab; render(); }));

  // dragging a window onto the bay parks it -> jump to Apps tab
  registerWindowDropTarget(win.key, win._el, () => { tab = "apps"; render(); updateBadge(); });
  // Only redraw the Apps tab when its lists really changed. Every click into ANY
  // window (including this bay) focuses it and fires "rmm-windows-changed" - a
  // redraw on mousedown swapped the clicked row out before the click landed, so
  // neither "bring back" nor ✕ worked.
  let appsSig = "";
  const sigOf = () => listParkedWindows().map((w) => w.key + "=" + w.title).join("|") + "#"
    + listParkableWindows().map((w) => w.key + "=" + w.title).join("|");
  const onWindows = () => {
    updateBadge();
    if (tab !== "apps") return;
    const sig = sigOf();
    if (sig === appsSig) return;
    renderApps();
  };
  window.addEventListener("rmm-windows-changed", onWindows);

  registerCleanup(win.key, () => {
    unregisterWindowDropTarget(win.key);
    window.removeEventListener("rmm-windows-changed", onWindows);
    for (const w of listParkedWindows()) unparkWindow(w.key);   // never lose a parked window
  });

  updateBadge();
  render();
}
