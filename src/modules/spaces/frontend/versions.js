// versions.js (module "spaces")
// -----------------------------
// Dialogs for the previous versions of a file (history like Git commits: who, when, how
// much, difference, rollback) and for the deleted files of a folder.
// Backend: versions.py via /api/spaces/fs/versions and /api/spaces/fs/deleted

import { esc, formatBytes, uiConfirm, uiModal, uiPrompt, downloadBlob } from "/js/app/utils.js";
import { sreq } from "./spaces.js";

const q = encodeURIComponent;
const when = (ms) => (ms ? new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
const post = (path, body) => sreq(path, { method: "POST", body: JSON.stringify(body) });
const fail = (e) => window.notify?.(e.message, "error");

function diffHtml(d) {
  if (d.same) return `<div style="color:var(--subtext);padding:8px">Identical to the current file.</div>`;
  if (!d.text) return `<div style="color:var(--subtext);padding:8px">No text preview for this file type - please download the version.</div>`;
  const row = (ln) => {
    const c = ln[0];
    const bg = c === "+" ? "rgba(46,160,67,.18)" : c === "-" ? "rgba(248,81,73,.18)" : c === "@" ? "rgba(var(--accent-rgb),.12)" : "transparent";
    return `<div style="background:${bg};padding:0 8px;white-space:pre-wrap;word-break:break-word">${esc(ln) || "&nbsp;"}</div>`;
  };
  return `<div class="notranslate" translate="no" data-no-i18n style="font-family:ui-monospace,monospace;font-size:11.5px;line-height:1.5">${d.lines.map(row).join("")}</div>`
    + (d.cut ? `<div style="color:var(--subtext);padding:8px">… shortened</div>` : "");
}

/** History of one file. onChange() is called after a rollback. */
export async function versionsDialog(path, onChange) {
  const name = path.split("/").pop();
  const m = uiModal(`🕘 ${esc(name)}`, `
    <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap">
      <span data-sum style="flex:1;min-width:160px;font-size:12px;color:var(--subtext)"></span>
      <button class="btn" data-snap title="Keep the current state with a description - it is never thinned out">📌 Save this state</button>
    </div>
    <div data-list style="max-height:46vh;overflow:auto;border:1px solid var(--border);border-radius:8px"></div>
    <div data-diff style="display:none;margin-top:10px;max-height:34vh;overflow:auto;border:1px solid var(--border);border-radius:8px"></div>`,
  { width: 720 });
  const $ = (s) => m.el.querySelector(s);
  let open = 0;

  async function draw() {
    let h;
    try { h = await sreq(`/fs/versions?path=${q(path)}`); }
    catch (e) { $("[data-list]").innerHTML = `<div style="padding:12px;color:var(--danger)">${esc(e.message)}</div>`; return; }
    $("[data-snap]").disabled = !h.enabled || h.too_big;
    $("[data-sum]").textContent = !h.enabled ? "Versions are switched off (settings of the module “Spaces”)."
      : h.too_big ? `Files larger than ${h.max_mb} MB have no versions.`
        : h.versions.length ? `Versions: ${h.versions.length} · storage used: ${formatBytes(h.stored)}` : "";
    const line = (v, cur) => `
      <div style="display:flex;gap:10px;align-items:center;padding:9px 12px;border-bottom:1px solid var(--border);${v.id && v.id === open ? "background:rgba(var(--accent-rgb),.10)" : ""}">
        <span style="flex:none;width:10px;height:10px;border-radius:50%;background:${cur ? "var(--ok, #2ea043)" : v.note ? "var(--accent)" : "var(--border)"}"></span>
        <div style="flex:1;min-width:0">
          <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${cur ? "Current state" : esc(when(v.saved))}</div>
          <div style="font-size:11.5px;color:var(--subtext);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
            ${[cur ? esc(when(v.saved)) : "", v.user ? `👤 ${esc(v.user)}` : "", formatBytes(v.size), v.note ? `📌 ${esc(v.note)}` : ""].filter(Boolean).join(" · ")}</div>
        </div>
        ${cur ? "" : `<button class="btn btn-sm" data-d="${v.id}">Compare</button>
          <button class="btn btn-sm" data-g="${v.id}" title="Download">⬇</button>
          <button class="btn btn-sm btn-primary" data-r="${v.id}">Restore</button>
          <button class="btn btn-sm btn-danger" data-rm="${v.id}" title="Delete this version">🗑️</button>`}
      </div>`;
    $("[data-list]").innerHTML = line(h.current, true) + (h.versions.map((v) => line(v, false)).join("")
      || `<div style="padding:12px;color:var(--subtext)">No older versions yet. The next change creates the first one.</div>`);
    const on = (attr, fn) => m.el.querySelectorAll(`[data-list] [data-${attr}]`).forEach((b) =>
      b.addEventListener("click", () => fn(+b.dataset[attr], h.versions.find((v) => v.id === +b.dataset[attr])).catch(fail)));
    on("d", async (id) => {
      const box = $("[data-diff]");
      if (open === id) { open = 0; box.style.display = "none"; return draw(); }
      box.innerHTML = diffHtml(await sreq(`/fs/versions/diff?path=${q(path)}&id=${id}`));
      box.style.display = ""; open = id;
      return draw();
    });
    on("g", async (id) => {
      const res = await sreq(`/fs/versions/content?path=${q(path)}&id=${id}`);
      downloadBlob(name, await res.blob());
    });
    on("r", async (id, v) => {
      if (!(await uiConfirm(`Restore the version of ${when(v.saved)}?`,
        { description: "The current state is kept as a version, so this can be undone.", okText: "Restore" }))) return;
      await post("/fs/versions/restore", { path, id });
      window.notify?.("Version restored", "success");
      open = 0; $("[data-diff]").style.display = "none";
      await draw(); onChange?.();
    });
    on("rm", async (id) => {
      if (!(await uiConfirm("Delete this version permanently?", { okText: "Delete", danger: true }))) return;
      await post("/fs/versions/delete", { path, id });
      if (open === id) { open = 0; $("[data-diff]").style.display = "none"; }
      await draw();
    });
  }

  $("[data-snap]").addEventListener("click", async () => {
    const note = await uiPrompt("Save this state", { placeholder: "Description, e.g. before the change" });
    if (!note?.trim()) return;
    try { await post("/fs/versions/snapshot", { path, note: note.trim() }); await draw(); } catch (e) { fail(e); }
  });
  await draw();
  return m;
}

/** Deleted files of a folder (including its subfolders). */
export async function deletedDialog(path, onChange) {
  const m = uiModal("♻️ Deleted files", `<div data-list></div>`, { width: 640 });
  const box = m.el.querySelector("[data-list]");
  async function draw() {
    let files;
    try { ({ files } = await sreq(`/fs/deleted?path=${q(path)}`)); }
    catch (e) { box.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    box.innerHTML = files.length ? files.map((f) => `
      <div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--border)">
        <div style="flex:1;min-width:0"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(f.path)}">${esc(f.path)}</div>
          <div style="font-size:11.5px;color:var(--subtext)">${[esc(when(f.deleted)), f.by ? `👤 ${esc(f.by)}` : "", formatBytes(f.size)].filter(Boolean).join(" · ")}</div></div>
        <button class="btn btn-sm btn-primary" data-r="${f.file}">Restore</button>
        <button class="btn btn-sm btn-danger" data-rm="${f.file}" title="Delete permanently">🗑️</button>
      </div>`).join("") : `<div style="color:var(--subtext)">No deleted files in this folder.</div>`;
    box.querySelectorAll("[data-r]").forEach((b) => b.addEventListener("click", async () => {
      try {
        const r = await post("/fs/deleted/restore", { path, id: +b.dataset.r });
        window.notify?.(`Restored: ${r.path}`, "success");
        await draw(); onChange?.();
      } catch (e) { fail(e); }
    }));
    box.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await uiConfirm("Delete this file and all its versions permanently?", { okText: "Delete permanently", danger: true }))) return;
      try { await post("/fs/deleted/purge", { path, id: +b.dataset.rm }); await draw(); } catch (e) { fail(e); }
    }));
  }
  await draw();
}
