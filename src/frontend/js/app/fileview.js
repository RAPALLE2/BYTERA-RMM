// app/fileview.js
// ---------------
// ONE file browser for every explorer in the dashboard:
//   - client/server explorer      (feature/explorer.js)
//   - relay explorer               (modules/relay/frontend/relayexplorer.js)
//   - spaces                       (modules/spaces/frontend/spaces.js)
//   - settings -> source code      (feature/source.js)
// Before, each of them had its own list, its own buttons and its own
// shortcuts. Now they all look and behave the same; only the storage behind
// them differs. That storage is described by an ADAPTER:
//
//   adapter = {
//     rootLabel: "Server",                      // first crumb
//     sep: "/",                                 // or a function(path) -> "/" | "\\"
//     list(path)        -> { path, entries:[Entry], writable, parent?, note? }
//     readText(entry)   -> { text, binary?, tooLarge? }        (optional)
//     writeText(path, text)                                    (optional)
//     readBlob(entry)   -> Blob                                (download / image view)
//     mkdir(path), newFile(path), rename(entry, newPath),
//     remove(entry), upload(dirPath, File[])                   (optional each)
//     canWrite(listing, entry|null) -> bool    (default: listing.writable)
//     confirmRemove(entries) -> bool           (optional, own confirmation)
//     columns: ["size","mtime","perms","owner"]  (default: size + mtime)
//     toolbar(slotEl, ctx)       -> extra buttons, called after every load
//     entryMenu(entry, ctx)      -> extra context-menu items
//     footer(listing)            -> extra footer text
//     onNavigate(path)           -> e.g. remember the path in the window props
//   }
//   Entry = { name, path, isDir, size, mtime(ms), perms?, owner?, group?,
//             virtual? (cannot be renamed/deleted), icon? }
//
// Same behaviour everywhere:
//   mouse:     click = select, Ctrl/Shift+click = multi-select,
//              double-click = open, right-click = context menu,
//              drag & drop files from the desktop = upload
//   keyboard:  Enter open · Backspace/Alt+Up parent · Alt+Left back ·
//              Alt+Right forward · F5 refresh · F2 rename · Del delete ·
//              Ctrl+A select all · arrows/Home/End move · Ctrl+F filter ·
//              Esc clear selection/filter
//   toolbar:   back · forward · up · refresh · crumbs (click = edit path) ·
//              filter · new folder · new file · upload · download selection

import { esc, formatBytes, uiConfirm, uiPrompt, downloadBlob } from "./utils.js";
import { attachAutosave } from "./autosave.js";

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i;
const TEXT_MAX = 5 * 1024 * 1024;

function iconOf(e) {
  if (e.icon) return e.icon;
  if (e.isDir) return e.virtual ? "🗂️" : "📁";
  const ext = (e.name.split(".").pop() || "").toLowerCase();
  if (IMAGE_RE.test(e.name)) return "🖼️";
  if (["mp3", "wav", "ogg", "flac", "m4a", "aac", "opus"].includes(ext)) return "🎵";
  if (["mp4", "webm", "mkv", "mov", "avi"].includes(ext)) return "🎬";
  if (["zip", "7z", "rar", "gz", "tar", "tgz", "xz"].includes(ext)) return "🗜️";
  if (ext === "pdf") return "📕";
  if (["exe", "msi", "deb", "rpm", "apk", "dmg", "pkg"].includes(ext)) return "📦";
  if (["md", "txt", "log", "json", "yml", "yaml", "ini", "conf", "cfg", "csv", "xml", "toml",
       "py", "js", "ts", "sh", "ps1", "bat", "cmd", "html", "css", "sql", "c", "h", "cpp",
       "go", "rs", "java", "env"].includes(ext)) return "📝";
  return "📄";
}

function fmtDate(ms) {
  if (!ms) return "";
  try { return new Date(ms).toLocaleString([], { dateStyle: "short", timeStyle: "short" }); }
  catch { return ""; }
}

/** Copy with fallback (navigator.clipboard only exists on HTTPS/localhost). */
export function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    try { if (document.execCommand("copy")) resolve(); else reject(new Error("copy blocked")); }
    catch (err) { reject(err); } finally { ta.remove(); }
  });
}

/** Base64 helpers for adapters whose backend speaks base64. */
export function b64ToBytes(b64) {
  const bin = atob(b64 || "");
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export async function blobToB64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}
export function textToB64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}
/** Decode bytes as UTF-8 and guess whether they are binary. */
export function decodeText(bytes) {
  const sample = bytes.subarray(0, 4000);
  let ctrl = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample[i];
    if (c === 0 || c < 9 || (c > 13 && c < 32)) ctrl++;
  }
  const binary = sample.length > 0 && ctrl / sample.length > 0.15;
  let text;
  try { text = new TextDecoder("utf-8", { fatal: false }).decode(bytes); }
  catch { text = ""; }
  return { text, binary };
}

let _styleDone = false;
function ensureStyle() {
  if (_styleDone) return;
  _styleDone = true;
  const st = document.createElement("style");
  st.id = "fileview-style";
  st.textContent = `
  .fv{display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px;position:relative;outline:none}
  .fv-bar{display:flex;gap:4px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--border);flex-wrap:wrap}
  .fv-bar .btn{padding:4px 8px}
  .fv-crumbs{flex:1 1 200px;min-width:120px;display:flex;align-items:center;gap:2px;overflow-x:auto;white-space:nowrap;
    padding:3px 6px;border:1px solid var(--border);border-radius:6px;cursor:text;min-height:28px}
  .fv-crumbs a{color:var(--text);text-decoration:none;padding:1px 4px;border-radius:4px;cursor:pointer}
  .fv-crumbs a:hover{background:var(--panel-2)}
  .fv-crumbs .fv-sep{color:var(--subtext)}
  .fv-path{flex:1 1 200px;min-width:120px;font-family:monospace}
  .fv-filter{width:150px}
  .fv-slot{display:contents}
  .fv-list{flex:1;overflow:auto;min-height:0;position:relative}
  .fv-list.fv-drop{outline:2px dashed var(--accent);outline-offset:-4px}
  .fv-table{width:100%;border-collapse:collapse;table-layout:fixed}
  .fv-table th{position:sticky;top:0;background:var(--panel);z-index:1;text-align:left;font-weight:600;font-size:12px;
    color:var(--subtext);padding:6px 8px;border-bottom:1px solid var(--border);cursor:pointer;user-select:none;white-space:nowrap}
  .fv-table td{padding:5px 8px;border-bottom:1px solid var(--border);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .fv-table tr.fv-row{cursor:default;user-select:none}
  .fv-table tr.fv-row:hover{background:var(--panel-2)}
  .fv-table tr.fv-sel{background:color-mix(in srgb, var(--accent) 22%, transparent)}
  .fv-table tr.fv-cur td:first-child{box-shadow:inset 2px 0 0 var(--accent)}
  .fv-sub{color:var(--subtext);font-size:12px}
  .fv-mono{font-family:monospace;font-size:12px;color:var(--subtext)}
  .fv-msg{padding:20px;color:var(--subtext)}
  .fv-err{padding:20px;color:var(--danger)}
  .fv-foot{display:flex;gap:12px;flex-wrap:wrap;padding:5px 10px;border-top:1px solid var(--border);font-size:11.5px;color:var(--subtext)}
  .fv-menu{position:fixed;z-index:9999;background:var(--panel);border:1px solid var(--border);border-radius:8px;
    box-shadow:0 8px 24px rgba(0,0,0,.5);padding:4px;min-width:210px;font-size:13px}
  .fv-menu div[data-i]{padding:6px 12px;border-radius:6px;cursor:pointer;white-space:nowrap;display:flex;gap:8px}
  .fv-menu div[data-i]:hover{background:var(--panel-2)}
  .fv-menu .fv-k{margin-left:auto;color:var(--subtext);font-size:11px;padding-left:16px}
  .fv-menu .fv-hr{height:1px;background:var(--border);margin:4px 6px}
  .fv-ov{position:absolute;inset:0;z-index:50;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;padding:18px}
  .fv-ov > .panel{width:860px;max-width:96%;max-height:94%;overflow:auto;padding:16px;position:relative;display:flex;flex-direction:column}
  .fv-ov textarea{flex:1;min-height:52vh;width:100%;font-family:ui-monospace,monospace;font-size:12.5px;resize:none;
    background:#0b0f14;color:#e6edf3;border:1px solid var(--border);border-radius:6px;padding:10px;tab-size:4}
  `;
  document.head.appendChild(st);
}

/**
 * Create a file view inside `host`.
 * Returns a controller: { go(path), refresh(), path(), destroy(), setAdapter(a, path) }.
 */
export function createFileView(host, adapter, opts = {}) {
  ensureStyle();
  let A = adapter;
  let cur = null;            // current listing
  let path = opts.path || "";
  let entries = [];          // visible (filtered + sorted) entries
  const sel = new Set();     // selected paths
  let anchor = -1;           // index for Shift+click / Shift+arrows
  let focusIdx = -1;
  let filter = "";
  let sortKey = "name", sortDir = 1;
  const back = [], fwd = [];
  let loadSeq = 0;
  let destroyed = false;
  let menuEl = null;
  let ovEl = null, ovBeforeClose = null;

  host.innerHTML = `
    <div class="fv" tabindex="0">
      <div class="fv-bar">
        <button class="btn" data-a="back" title="Back (Alt+Left)">←</button>
        <button class="btn" data-a="fwd" title="Forward (Alt+Right)">→</button>
        <button class="btn" data-a="up" title="Parent folder (Backspace)">⬆</button>
        <button class="btn" data-a="refresh" title="Refresh (F5)">🔄</button>
        <div class="fv-crumbs" title="Click to type or paste a path"></div>
        <input class="fv-path hidden" spellcheck="false" />
        <input class="fv-filter" type="search" placeholder="🔍 Filter" title="Filter this folder (Ctrl+F)" />
        <button class="btn" data-a="mkdir" title="New folder">➕📁</button>
        <button class="btn" data-a="newfile" title="New file">➕📝</button>
        <button class="btn" data-a="upload" title="Upload files (or drag them here)">⬆ Upload</button>
        <button class="btn" data-a="dlsel" title="Download selected files">⬇</button>
        <span class="fv-slot"></span>
        <input type="file" multiple class="fv-file" style="display:none" />
      </div>
      <div class="fv-list"></div>
      <div class="fv-foot"></div>
    </div>`;
  const root = host.querySelector(".fv");
  const $ = (s) => root.querySelector(s);
  const crumbsEl = $(".fv-crumbs"), pathIn = $(".fv-path"), filterIn = $(".fv-filter");
  const listEl = $(".fv-list"), footEl = $(".fv-foot"), slotEl = $(".fv-slot"), fileIn = $(".fv-file");
  const btn = (a) => root.querySelector(`[data-a="${a}"]`);

  const sepOf = (p) => (typeof A.sep === "function" ? A.sep(p) : (A.sep || "/"));
  function join(dir, name) {
    if (!dir) return name;
    const s = sepOf(dir);
    return dir.endsWith(s) ? dir + name : dir + s + name;
  }
  function parentOf(p) {
    if (cur && cur.path === p && typeof cur.parent === "string") return cur.parent;
    const s = sepOf(p);
    const trimmed = p.endsWith(s) && p.length > 1 ? p.slice(0, -1) : p;
    const i = trimmed.lastIndexOf(s);
    if (i < 0) return "";
    // "C:\" -> drive list, "/" -> root
    if (s === "\\" && i === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.length > 3 ? trimmed.slice(0, 3) : "";
    if (i === 0) return trimmed.length > 1 ? s : "";
    return trimmed.slice(0, i);
  }
  const canWrite = (entry = null) => {
    if (!cur) return false;
    if (typeof A.canWrite === "function") {
      try { return !!A.canWrite(cur, entry); } catch { return false; }
    }
    return !!cur.writable;
  };
  const notify = (m, k = "info", ms) => window.notify?.(m, k, ms);
  const selected = () => entries.filter((e) => sel.has(e.path));
  const ctx = () => ({ path, listing: cur, selected: selected(), refresh, go, view: api });

  // ---------------------------------------------------------------- loading
  async function go(p, { push = true } = {}) {
    if (destroyed) return;
    if (push && cur && p !== path) { back.push(path); fwd.length = 0; }
    path = p ?? "";
    const seq = ++loadSeq;
    listEl.innerHTML = `<div class="fv-msg">Loading…</div>`;
    let res;
    try {
      res = await A.list(path);
    } catch (e) {
      if (seq !== loadSeq || destroyed) return;
      cur = null;
      listEl.innerHTML = "";
      const d = document.createElement("div");
      d.className = "fv-err";
      d.textContent = e?.message || String(e);
      listEl.appendChild(d);
      drawCrumbs(); drawButtons(); footEl.textContent = "";
      return;
    }
    if (seq !== loadSeq || destroyed) return;   // a newer navigation won
    cur = res || { entries: [] };
    if (typeof cur.path === "string") path = cur.path;
    sel.clear(); anchor = -1; focusIdx = -1;
    try { A.onNavigate?.(path); } catch { /* never mind */ }
    draw();
  }
  const refresh = () => go(path, { push: false });

  // ---------------------------------------------------------------- drawing
  function drawCrumbs() {
    crumbsEl.innerHTML = "";
    const add = (label, target, bold) => {
      const a = document.createElement("a");
      a.textContent = label;
      if (bold) a.style.fontWeight = "600";
      a.addEventListener("click", (ev) => { ev.stopPropagation(); go(target); });
      crumbsEl.appendChild(a);
    };
    add(A.rootLabel || "/", "", true);
    if (!path) return;
    const s = sepOf(path);
    const parts = path.split(s).filter(Boolean);
    let acc = path.startsWith(s) ? s : "";
    parts.forEach((p, i) => {
      const sp = document.createElement("span");
      sp.className = "fv-sep"; sp.textContent = "›";
      crumbsEl.appendChild(sp);
      if (i === 0 && s === "\\" && /^[A-Za-z]:$/.test(p)) acc = p + "\\";
      else acc = acc ? (acc.endsWith(s) ? acc + p : acc + s + p) : p;
      add(p, acc, false);
    });
  }

  function drawButtons() {
    const w = canWrite();
    btn("back").disabled = !back.length;
    btn("fwd").disabled = !fwd.length;
    btn("up").disabled = !path;
    btn("mkdir").style.display = w && A.mkdir ? "" : "none";
    btn("newfile").style.display = w && (A.newFile || A.writeText) ? "" : "none";
    btn("upload").style.display = w && A.upload ? "" : "none";
    // Only invisible, not gone: otherwise the toolbar can wrap on selecting and the list
    // jumps away under the mouse (the second click of a double-click hits another file).
    btn("dlsel").style.display = A.readBlob ? "" : "none";
    btn("dlsel").style.visibility = selected().some((e) => !e.isDir) ? "" : "hidden";
    slotEl.innerHTML = "";
    try { A.toolbar?.(slotEl, ctx()); } catch (e) { console.warn("[fileview] toolbar", e); }
  }

  function sortEntries(list) {
    const k = sortKey, d = sortDir;
    return [...list].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      let r = 0;
      if (k === "size") r = (a.size || 0) - (b.size || 0);
      else if (k === "mtime") r = (a.mtime || 0) - (b.mtime || 0);
      else if (k === "perms") r = String(a.perms || "").localeCompare(String(b.perms || ""));
      else if (k === "owner") r = String(a.owner || "").localeCompare(String(b.owner || ""));
      if (!r) r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      return r * d;
    });
  }

  function draw() {
    drawCrumbs();
    const all = (cur?.entries || []);
    const f = filter.trim().toLowerCase();
    entries = sortEntries(f ? all.filter((e) => e.name.toLowerCase().includes(f)) : all);
    const cols = A.columns || ["size", "mtime"];
    const head = [["name", "Name", ""]];
    if (cols.includes("size")) head.push(["size", "Size", "width:90px;text-align:right"]);
    if (cols.includes("mtime")) head.push(["mtime", "Modified", "width:140px"]);
    if (cols.includes("perms")) head.push(["perms", "Permissions", "width:110px"]);
    if (cols.includes("owner")) head.push(["owner", "Owner", "width:130px"]);
    listEl.innerHTML = "";
    if (!entries.length) {
      const d = document.createElement("div");
      d.className = "fv-msg";
      d.textContent = f ? "Nothing matches the filter." :
        (cur?.note || (canWrite() && A.upload ? "Empty folder - drag files here or use Upload." : "This folder is empty."));
      listEl.appendChild(d);
    } else {
      const tbl = document.createElement("table");
      tbl.className = "fv-table";
      tbl.innerHTML = `<thead><tr>${head.map(([k, label, st]) =>
        `<th data-sort="${k}" style="${st}">${label}${sortKey === k ? (sortDir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>`;
      const tb = document.createElement("tbody");
      entries.forEach((e, i) => {
        const tr = document.createElement("tr");
        tr.className = "fv-row";
        tr.dataset.i = String(i);
        let html = `<td title="${esc(e.name)}">${iconOf(e)} <span data-no-i18n>${esc(e.name)}</span></td>`;
        if (cols.includes("size")) html += `<td class="fv-sub" style="text-align:right">${e.isDir ? "" : formatBytes(e.size || 0)}</td>`;
        if (cols.includes("mtime")) html += `<td class="fv-sub">${esc(fmtDate(e.mtime))}</td>`;
        if (cols.includes("perms")) html += `<td class="fv-mono" title="${esc(e.mode || "")}">${esc(e.perms || "")}</td>`;
        if (cols.includes("owner")) html += `<td class="fv-sub">${(e.owner || e.group) ? esc(`${e.owner || ""}:${e.group || ""}`) : ""}</td>`;
        tr.innerHTML = html;
        tb.appendChild(tr);
      });
      tbl.appendChild(tb);
      listEl.appendChild(tbl);
      tbl.querySelectorAll("th[data-sort]").forEach((th) => th.addEventListener("click", () => {
        const k = th.dataset.sort;
        if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = 1; }
        draw();
      }));
    }
    paintSel();
    drawButtons();
    drawFoot();
  }

  function drawFoot() {
    const parts = [];
    const n = entries.length, tot = (cur?.entries || []).length;
    parts.push(n === tot ? `${rmmPlural(n, "entry", "entries")}` : `${n} of ${rmmPlural(tot, "entry", "entries")}`);
    const s = selected();
    if (s.length) {
      const bytes = s.reduce((a, e) => a + (e.isDir ? 0 : (e.size || 0)), 0);
      parts.push(`${s.length} selected${bytes ? " · " + formatBytes(bytes) : ""}`);
    }
    if (cur && !canWrite()) parts.push("👁 read only");
    try { const x = A.footer?.(cur); if (x) parts.push(x); } catch { /* never mind */ }
    footEl.innerHTML = parts.map((p) => `<span>${esc(p)}</span>`).join("");
  }

  function paintSel() {
    listEl.querySelectorAll("tr.fv-row").forEach((tr) => {
      const e = entries[+tr.dataset.i];
      tr.classList.toggle("fv-sel", !!e && sel.has(e.path));
      tr.classList.toggle("fv-cur", +tr.dataset.i === focusIdx);
    });
  }
  function setFocus(i, { extend = false, toggle = false } = {}) {
    if (!entries.length) return;
    i = Math.max(0, Math.min(entries.length - 1, i));
    if (extend && anchor >= 0) {
      sel.clear();
      const [a, b] = anchor < i ? [anchor, i] : [i, anchor];
      for (let k = a; k <= b; k++) sel.add(entries[k].path);
    } else if (toggle) {
      const p = entries[i].path;
      if (sel.has(p)) sel.delete(p); else sel.add(p);
      anchor = i;
    } else {
      sel.clear(); sel.add(entries[i].path); anchor = i;
    }
    focusIdx = i;
    paintSel(); drawButtons(); drawFoot();
    listEl.querySelector(`tr[data-i="${i}"]`)?.scrollIntoView({ block: "nearest" });
  }

  // ---------------------------------------------------------------- actions
  async function openEntry(e) {
    if (!e) return;
    if (e.isDir) return go(e.path);
    if (IMAGE_RE.test(e.name) && A.readBlob) return viewImage(e);
    if ((A.readText || A.readBlob) && (e.size || 0) <= TEXT_MAX) return editEntry(e);
    return download([e]);
  }

  async function download(list) {
    const files = (list || selected()).filter((e) => !e.isDir);
    if (!files.length || !A.readBlob) return;
    for (const e of files) {
      try {
        const blob = await A.readBlob(e);
        downloadBlob(e.name, blob);
      } catch (err) { notify(`Download failed (${e.name}): ${err.message}`, "error", 8000); }
    }
  }

  async function viewImage(e) {
    let url = "";
    try {
      const blob = await A.readBlob(e);
      const typed = /\.svg$/i.test(e.name) && blob.type !== "image/svg+xml"
        ? new Blob([blob], { type: "image/svg+xml" }) : blob;
      url = URL.createObjectURL(typed);
    } catch (err) { notify(`Could not open the image: ${err.message}`, "error"); return; }
    const box = openOverlay();
    box.innerHTML = `<div class="fv-sub" style="margin-bottom:8px" data-no-i18n>${esc(e.name)}</div>
      <img style="max-width:100%;max-height:72vh;margin:auto;border-radius:6px" />
      <div style="margin-top:10px;display:flex;justify-content:flex-end;gap:8px">
        <button class="btn" data-dl>⬇ Download</button></div>`;
    box.querySelector("img").src = url;
    box.querySelector("[data-dl]").addEventListener("click", () => download([e]));
    addClose(box);
    ovBeforeClose = () => URL.revokeObjectURL(url);
  }

  async function readTextOf(e) {
    if (A.readText) return A.readText(e);
    const blob = await A.readBlob(e);
    const { text, binary } = decodeText(new Uint8Array(await blob.arrayBuffer()));
    return { text, binary };
  }

  async function editEntry(e) {
    let r;
    try { r = await readTextOf(e); }
    catch (err) { notify(`Could not open the file: ${err.message}`, "error"); return; }
    if (r.tooLarge) { notify("The file is too large for the editor - it is downloaded instead.", "warning"); return download([e]); }
    if (r.binary && !(await uiConfirm("This file does not look like text", {
      description: "Open it in the editor anyway? Saving can damage it.", okText: "Open anyway" }))) return;
    const writable = canWrite(e) && !!A.writeText;
    const box = openOverlay();
    box.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;padding-right:34px">
        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis" class="fv-sub" title="${esc(e.path)}">
          ${writable ? "✏️" : "👁"} <span data-no-i18n>${esc(e.path)}</span></span>
      </div>
      <textarea spellcheck="false" ${writable ? "" : "readonly"}></textarea>
      <div data-foot style="margin-top:10px;display:flex;gap:8px;justify-content:flex-end;align-items:center">
        <button class="btn" data-dl>⬇ Download</button>
        <button class="btn" data-close>Close</button>
        ${writable ? `<button class="btn-primary" data-save>Save</button>` : ""}
      </div>`;
    const ta = box.querySelector("textarea");
    ta.value = r.text || "";
    // Tab inserts a tab character instead of leaving the editor.
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Tab" && !ev.shiftKey && writable) {
        ev.preventDefault();
        const s = ta.selectionStart, en = ta.selectionEnd;
        ta.setRangeText("\t", s, en, "end");
        ta.dispatchEvent(new Event("input"));
      }
    });
    box.querySelector("[data-dl]").addEventListener("click", () => download([e]));
    addClose(box);
    if (!writable) { box.querySelector("[data-close]").addEventListener("click", closeOverlay); setTimeout(() => ta.focus(), 0); return; }
    const save = (txt) => A.writeText(e.path, txt);
    const autosave = attachAutosave(ta, { save, mount: box.querySelector("[data-foot]") });
    let changed = false;
    ta.addEventListener("input", () => { changed = true; }, { once: true });
    ovBeforeClose = () => {
      if (autosave.isDirty() && autosave.enabled()) {
        autosave.flush().then((ok) => { if (!ok) notify("Autosave failed - changes not saved", "error"); refresh(); });
      } else if (changed) refresh();
      autosave.destroy();
    };
    box.querySelector("[data-close]").addEventListener("click", async () => {
      if (autosave.isDirty() && !autosave.enabled()) {
        if (!(await uiConfirm("Discard unsaved changes?", { okText: "Discard", danger: true }))) return;
        autosave.setBaseline(ta.value);
      }
      closeOverlay();
    });
    box.querySelector("[data-save]").addEventListener("click", async () => {
      try { await save(ta.value); autosave.setBaseline(ta.value); changed = true; notify("Saved", "success"); }
      catch (err) { notify(`Saving failed: ${err.message}`, "error", 8000); }
    });
    setTimeout(() => ta.focus(), 0);
  }

  async function doMkdir() {
    if (!A.mkdir || !canWrite()) return;
    const n = (await uiPrompt("New folder", { placeholder: "Folder name" }))?.trim();
    if (!n) return;
    try { await A.mkdir(join(path, n)); await refresh(); selectByName(n); }
    catch (e) { notify(`Creating failed: ${e.message}`, "error", 8000); }
  }
  async function doNewFile() {
    if (!canWrite()) return;
    const n = (await uiPrompt("New file", { placeholder: "file.txt" }))?.trim();
    if (!n) return;
    const p = join(path, n);
    try {
      if (A.newFile) await A.newFile(p); else await A.writeText(p, "");
      await refresh();
      const e = selectByName(n);
      if (e) editEntry(e);
    } catch (e) { notify(`Creating failed: ${e.message}`, "error", 8000); }
  }
  async function doRename(e) {
    if (!e || e.virtual || !A.rename || !canWrite(e)) return;
    const n = (await uiPrompt("Rename", { value: e.name }))?.trim();
    if (!n || n === e.name) return;
    try { await A.rename(e, join(parentOf(e.path) || path, n)); await refresh(); selectByName(n); }
    catch (err) { notify(`Renaming failed: ${err.message}`, "error", 8000); }
  }
  async function doDelete(list) {
    const items = (list || selected()).filter((e) => !e.virtual);
    if (!items.length || !A.remove || !canWrite(items[0])) return;
    let ok;
    if (A.confirmRemove) ok = await A.confirmRemove(items);
    else {
      const dirs = items.some((e) => e.isDir);
      ok = await uiConfirm(items.length === 1 ? `Delete “${items[0].name}”?` : `Delete ${rmmPlural(items.length, "entry", "entries")}?`, {
        description: dirs ? "Folders are deleted with all their content." : "", okText: "Delete", danger: true });
    }
    if (!ok) return;
    let failed = 0;
    for (const e of items) {
      try { await A.remove(e); }
      catch (err) { failed++; notify(`Deleting failed (${e.name}): ${err.message}`, "error", 8000); }
    }
    if (!failed && items.length > 1) notify(`${rmmPlural(items.length, "entry", "entries")} deleted`, "success");
    refresh();
  }
  async function doUpload(files) {
    files = [...(files || [])];
    if (!files.length) return;
    if (!A.upload || !canWrite()) { notify("Uploading is not possible here", "warning"); return; }
    const total = files.reduce((a, f) => a + f.size, 0);
    footEl.innerHTML = `<span>⬆ Uploading ${files.length} file(s), ${esc(formatBytes(total))} …</span>`;
    try {
      await A.upload(path, files);
      notify(`${files.length} file(s) uploaded`, "success");
    } catch (e) { notify(`Upload failed: ${e.message}`, "error", 9000); }
    refresh();
  }
  function selectByName(n) {
    const i = entries.findIndex((e) => e.name === n);
    if (i >= 0) setFocus(i);
    return i >= 0 ? entries[i] : null;
  }
  function copyPath(p) {
    copyText(p).then(() => notify("Path copied", "success", 2000),
      () => notify("Copying was blocked by the browser", "warning"));
  }
  function showProps(e) {
    const rows = [["Name", e.name], ["Path", e.path], ["Type", e.isDir ? "Folder" : "File"],
      ["Size", e.isDir ? "-" : formatBytes(e.size || 0)], ["Modified", e.mtime ? new Date(e.mtime).toLocaleString() : "-"]];
    if (e.perms || e.mode) rows.push(["Permissions", (e.perms || "-") + (e.mode ? `  (${e.mode})` : "")]);
    if (e.owner) rows.push(["Owner", e.owner]);
    if (e.group) rows.push(["Group", e.group]);
    const box = openOverlay();
    box.style.width = "460px";
    box.innerHTML = `<h3 style="margin:0 0 10px">Properties</h3>
      <table style="width:100%;font-size:13px;border-collapse:collapse">${rows.map(([k, v]) => `
        <tr><td style="color:var(--subtext);padding:4px 12px 4px 0;white-space:nowrap;vertical-align:top">${k}</td>
        <td style="padding:4px 0;word-break:break-all" data-no-i18n>${esc(String(v))}</td></tr>`).join("")}</table>`;
    addClose(box);
  }

  // ---------------------------------------------------------------- overlay
  function openOverlay() {
    closeOverlay();
    ovEl = document.createElement("div");
    ovEl.className = "fv-ov";
    const inner = document.createElement("div");
    inner.className = "panel";
    ovEl.appendChild(inner);
    ovEl.addEventListener("mousedown", (ev) => { if (ev.target === ovEl) closeOverlay(); });
    ovEl.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); closeOverlay(); } });
    root.appendChild(ovEl);
    return inner;
  }
  function addClose(box) {
    const x = document.createElement("button");
    x.textContent = "✕"; x.className = "btn btn-icon btn-sm"; x.title = "Close (Esc)";
    x.style.cssText = "position:absolute;top:8px;right:8px;z-index:1";
    x.addEventListener("click", closeOverlay);
    box.appendChild(x);
  }
  function closeOverlay() {
    if (ovBeforeClose) { const h = ovBeforeClose; ovBeforeClose = null; try { h(); } catch { /* ignore */ } }
    if (ovEl) { ovEl.remove(); ovEl = null; root.focus({ preventScroll: true }); }
  }

  // ---------------------------------------------------------------- context menu
  function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } }
  function showMenu(x, y, items) {
    closeMenu();
    items = items.filter(Boolean);
    while (items.length && items[items.length - 1] === "-") items.pop();
    if (!items.length) return;
    menuEl = document.createElement("div");
    menuEl.className = "fv-menu";
    items.forEach((it, i) => {
      if (it === "-") { const hr = document.createElement("div"); hr.className = "fv-hr"; menuEl.appendChild(hr); return; }
      const row = document.createElement("div");
      row.dataset.i = String(i);
      if (it.danger) row.style.color = "var(--danger)";
      row.innerHTML = `<span>${it.icon || ""}</span><span>${esc(it.label)}</span>${it.key ? `<span class="fv-k">${esc(it.key)}</span>` : ""}`;
      row.addEventListener("click", (ev) => { ev.stopPropagation(); closeMenu(); try { it.fn(); } catch (e) { console.warn(e); } });
      menuEl.appendChild(row);
    });
    document.body.appendChild(menuEl);
    const r = menuEl.getBoundingClientRect();
    menuEl.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 8)) + "px";
    menuEl.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 8)) + "px";
  }
  function entryMenu(e) {
    const many = selected().length > 1;
    const w = canWrite(e);
    const items = [];
    if (many) {
      if (A.readBlob && selected().some((x) => !x.isDir)) items.push({ icon: "⬇", label: "Download selection", fn: () => download() });
      if (w && A.remove) items.push({ icon: "🗑", label: `Delete ${rmmPlural(selected().length, "entry", "entries")}`, key: "Del", danger: true, fn: () => doDelete() });
      return items;
    }
    if (e.isDir) items.push({ icon: "📂", label: "Open", key: "Enter", fn: () => go(e.path) });
    else {
      if (IMAGE_RE.test(e.name) && A.readBlob) items.push({ icon: "👁", label: "View", key: "Enter", fn: () => viewImage(e) });
      if (A.readText || A.readBlob) items.push({ icon: w && A.writeText ? "✏️" : "📄", label: w && A.writeText ? "Edit" : "Show content", fn: () => editEntry(e) });
      if (A.readBlob) items.push({ icon: "⬇", label: "Download", fn: () => download([e]) });
    }
    let extra = [];
    try { extra = A.entryMenu?.(e, ctx()) || []; } catch { extra = []; }
    if (extra.length) items.push("-", ...extra);
    if (w && !e.virtual && (A.rename || A.remove)) {
      items.push("-");
      if (A.rename) items.push({ icon: "✏", label: "Rename", key: "F2", fn: () => doRename(e) });
      if (A.remove) items.push({ icon: "🗑", label: "Delete", key: "Del", danger: true, fn: () => doDelete([e]) });
    }
    items.push("-", { icon: "📋", label: "Copy path", fn: () => copyPath(e.path) },
      { icon: "ℹ️", label: "Properties", fn: () => showProps(e) });
    return items;
  }
  function bgMenu() {
    const w = canWrite();
    const items = [];
    if (w && A.mkdir) items.push({ icon: "📁", label: "New folder", fn: doMkdir });
    if (w && (A.newFile || A.writeText)) items.push({ icon: "📝", label: "New file", fn: doNewFile });
    if (w && A.upload) items.push({ icon: "⬆", label: "Upload files…", fn: () => fileIn.click() });
    if (items.length) items.push("-");
    items.push({ icon: "🔄", label: "Refresh", key: "F5", fn: refresh });
    if (entries.length) items.push({ icon: "☑", label: "Select all", key: "Ctrl+A", fn: selectAll });
    if (path) items.push({ icon: "📋", label: "Copy folder path", fn: () => copyPath(path) });
    return items;
  }
  function selectAll() { entries.forEach((e) => sel.add(e.path)); paintSel(); drawButtons(); drawFoot(); }

  // ---------------------------------------------------------------- events
  root.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-a]");
    if (!b || !root.contains(b)) return;
    const a = b.dataset.a;
    if (a === "back" && back.length) { fwd.push(path); go(back.pop(), { push: false }); }
    else if (a === "fwd" && fwd.length) { back.push(path); go(fwd.pop(), { push: false }); }
    else if (a === "up" && path) go(parentOf(path));
    else if (a === "refresh") refresh();
    else if (a === "mkdir") doMkdir();
    else if (a === "newfile") doNewFile();
    else if (a === "upload") fileIn.click();
    else if (a === "dlsel") download();
  });
  fileIn.addEventListener("change", () => { const f = [...fileIn.files]; fileIn.value = ""; doUpload(f); });

  let rightRow = null;               // entry the right button went down on
  listEl.addEventListener("mousedown", (ev) => {
    const tr = ev.target.closest("tr.fv-row");
    rightRow = ev.button === 2 && tr ? { e: entries[+tr.dataset.i], ts: Date.now() } : null;
    if (!tr) { if (ev.button === 0 && !ev.target.closest("th")) { sel.clear(); focusIdx = -1; paintSel(); drawButtons(); drawFoot(); } return; }
    const i = +tr.dataset.i;
    if (ev.button === 2) {           // right click keeps a multi-selection
      if (!sel.has(entries[i].path)) setFocus(i);
      return;
    }
    if (ev.shiftKey) setFocus(i, { extend: true });
    else if (ev.ctrlKey || ev.metaKey) setFocus(i, { toggle: true });
    else setFocus(i);
  });
  listEl.addEventListener("dblclick", (ev) => {
    const tr = ev.target.closest("tr.fv-row");
    if (tr) openEntry(entries[+tr.dataset.i]);
  });
  listEl.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    const tr = ev.target.closest("tr.fv-row");
    // The menu belongs to the entry that was clicked, even if the list has moved since.
    const hit = rightRow && Date.now() - rightRow.ts < 1500 && entries.includes(rightRow.e) ? rightRow.e : tr && entries[+tr.dataset.i];
    rightRow = null;
    if (hit) showMenu(ev.clientX, ev.clientY, entryMenu(hit));
    else showMenu(ev.clientX, ev.clientY, bgMenu());
  });
  // Touch: long press = context menu (phones have no right click).
  let pressTimer = null;
  listEl.addEventListener("touchstart", (ev) => {
    const tr = ev.target.closest("tr.fv-row");
    const t0 = ev.touches[0];
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      if (tr) { setFocus(+tr.dataset.i); showMenu(t0.clientX, t0.clientY, entryMenu(entries[+tr.dataset.i])); }
      else showMenu(t0.clientX, t0.clientY, bgMenu());
    }, 550);
  }, { passive: true });
  const cancelPress = () => clearTimeout(pressTimer);
  listEl.addEventListener("touchend", cancelPress);
  listEl.addEventListener("touchmove", cancelPress);

  // Drag & drop upload from the desktop.
  let dragDepth = 0;
  const hasFiles = (ev) => [...(ev.dataTransfer?.types || [])].includes("Files");
  listEl.addEventListener("dragenter", (ev) => { if (!hasFiles(ev)) return; ev.preventDefault(); dragDepth++; if (canWrite() && A.upload) listEl.classList.add("fv-drop"); });
  listEl.addEventListener("dragover", (ev) => { if (!hasFiles(ev)) return; ev.preventDefault(); ev.dataTransfer.dropEffect = canWrite() && A.upload ? "copy" : "none"; });
  listEl.addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) listEl.classList.remove("fv-drop"); });
  listEl.addEventListener("drop", (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault(); dragDepth = 0; listEl.classList.remove("fv-drop");
    doUpload(ev.dataTransfer.files);
  });

  // Path editing
  function openPathEdit() {
    pathIn.value = path || "";
    crumbsEl.classList.add("hidden"); pathIn.classList.remove("hidden");
    pathIn.focus(); pathIn.select();
  }
  function closePathEdit() { pathIn.classList.add("hidden"); crumbsEl.classList.remove("hidden"); }
  crumbsEl.addEventListener("click", openPathEdit);
  pathIn.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Escape") { closePathEdit(); root.focus(); }
    else if (ev.key === "Enter") { const p = pathIn.value.trim(); closePathEdit(); go(p); root.focus(); }
  });
  pathIn.addEventListener("blur", closePathEdit);

  filterIn.addEventListener("input", () => { filter = filterIn.value; sel.clear(); focusIdx = -1; draw(); });
  filterIn.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Escape") { filterIn.value = ""; filter = ""; draw(); root.focus(); }
    else if (ev.key === "Enter" || ev.key === "ArrowDown") { ev.preventDefault(); root.focus(); setFocus(0); }
  });

  root.addEventListener("keydown", (ev) => {
    if (ovEl || ev.target !== root) return;      // dialogs and inputs handle their own keys
    const k = ev.key;
    const cur1 = focusIdx >= 0 ? entries[focusIdx] : selected()[0];
    let handled = true;
    if (k === "ArrowDown") setFocus(focusIdx + 1, { extend: ev.shiftKey });
    else if (k === "ArrowUp") setFocus(focusIdx < 0 ? 0 : focusIdx - 1, { extend: ev.shiftKey });
    else if (k === "Home") setFocus(0, { extend: ev.shiftKey });
    else if (k === "End") setFocus(entries.length - 1, { extend: ev.shiftKey });
    else if (k === "PageDown") setFocus(focusIdx + 15, { extend: ev.shiftKey });
    else if (k === "PageUp") setFocus(focusIdx - 15, { extend: ev.shiftKey });
    else if (k === "Enter") { if (cur1) openEntry(cur1); }
    else if (k === "Backspace" || (ev.altKey && k === "ArrowUp")) { if (path) go(parentOf(path)); }
    else if (ev.altKey && k === "ArrowLeft") btn("back").click();
    else if (ev.altKey && k === "ArrowRight") btn("fwd").click();
    else if (k === "F5") refresh();
    else if (k === "F2") { if (cur1) doRename(cur1); }
    else if (k === "Delete") doDelete();
    else if ((ev.ctrlKey || ev.metaKey) && k.toLowerCase() === "a") selectAll();
    else if ((ev.ctrlKey || ev.metaKey) && k.toLowerCase() === "f") { filterIn.focus(); filterIn.select(); }
    else if ((ev.ctrlKey || ev.metaKey) && k.toLowerCase() === "c" && cur1) copyPath(cur1.path);
    else if (k === "Escape") { if (filter) { filterIn.value = ""; filter = ""; draw(); } else { sel.clear(); focusIdx = -1; paintSel(); drawButtons(); drawFoot(); } }
    else handled = false;
    if (handled) { ev.preventDefault(); ev.stopPropagation(); }
  });
  listEl.addEventListener("mousedown", () => { if (document.activeElement !== root) root.focus({ preventScroll: true }); });

  const onDocDown = (ev) => { if (menuEl && !menuEl.contains(ev.target)) closeMenu(); };
  const onDocKey = (ev) => { if (ev.key === "Escape") closeMenu(); };
  document.addEventListener("mousedown", onDocDown, true);
  document.addEventListener("keydown", onDocKey);
  window.addEventListener("blur", closeMenu);

  function destroy() {
    destroyed = true;
    closeMenu(); closeOverlay();
    clearTimeout(pressTimer);
    document.removeEventListener("mousedown", onDocDown, true);
    document.removeEventListener("keydown", onDocKey);
    window.removeEventListener("blur", closeMenu);
  }

  const api = {
    go, refresh, destroy,
    path: () => path,
    listing: () => cur,
    selected,
    /** Switch the storage (e.g. another relay tab) and open `p`. */
    setAdapter(a, p = "") { A = a; back.length = 0; fwd.length = 0; cur = null; filter = ""; filterIn.value = ""; return go(p, { push: false }); },
    openEntry, download, closeOverlay,
  };
  go(path, { push: false });
  return api;
}
