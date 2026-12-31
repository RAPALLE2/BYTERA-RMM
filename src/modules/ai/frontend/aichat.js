// apps/aichat.js
// --------------
// AI chat box: the user creates API connections (API URL, API key, model)
// and then chats with the model via the backend proxy. On creation they choose
// the visibility: private, all users, or shared with certain
// users/groups. The API key is only sent on creation/change and can
// never be read again afterwards (backend proxy).
import { api } from "/js/app/api.js";
import { state } from "/js/app/state.js";
import { esc, uiConfirm, formatBytes } from "/js/app/utils.js";
import { t } from "/js/app/i18n.js";
import { getModuleApi } from "/js/app/modules.js";

// Module "spaces" (if active): attach files of any kind. The file lands in the own
// space under media/…; the message only carries its token. The backend prepares it for
// the model (attachments.py). Older messages have images as
// [[space-img:<token>|<name>]] in the text.
const spaces = () => getModuleApi("spaces");
const SPACE_IMG_RE = /\[\[space-img:([A-Za-z0-9_-]+)\|([^\]]*)\]\]/g;
const _blobCache = new Map();   // token -> object URL (loading once is enough)

// =================================================================
// MESSAGE RENDERING with images and videos
// AI answers are still escaped COMPLETELY (no HTML from the
// model is executed). After that only RECOGNIZED media addresses are turned into
// real <img>/<video> elements:
//   ![alt](url) and [text](url)   - Markdown
//   bare URLs to .png/.jpg/.gif/.webp/.svg/.mp4/.webm/.ogg/.mov
//   data:image/…;base64,…         - directly embedded images
// Only http/https/data:image are allowed - that excludes
// javascript: addresses and similar tricks.
// =================================================================
const IMG_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif)(\?[^\s]*)?$/i;
const VID_EXT = /\.(mp4|webm|ogv|ogg|mov|m4v)(\?[^\s]*)?$/i;

// From the escaped text back to a real URL (&amp; -> &) and check it.
function safeUrl(escaped) {
  const url = String(escaped).replace(/&amp;/g, "&").replace(/&#39;/g, "'").trim();
  if (/^https?:\/\//i.test(url)) return url;
  if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml|avif);base64,[A-Za-z0-9+/=\s]+$/i.test(url)) return url;
  return null;                       // reject everything else (javascript:, file:, …)
}

function mediaTag(url, alt = "") {
  const a = esc(alt);
  if (VID_EXT.test(url)) {
    return `<video src="${esc(url)}" controls preload="metadata"
      style="max-width:100%;max-height:320px;border-radius:8px;margin:6px 0;display:block"></video>`;
  }
  // Images: clickable, opens the original in a new tab
  return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" title="${a || "Open image"}">
    <img src="${esc(url)}" alt="${a}" loading="lazy"
      style="max-width:100%;max-height:320px;border-radius:8px;margin:6px 0;display:block" /></a>`;
}

export function renderMessageHtml(text) {
  let out = esc(text ?? "");

  // 0) Space attachments [[space-img:token|name]] -> placeholder <img> that
  //    loadSpaceImages() then loads with login (object URL).
  out = out.replace(SPACE_IMG_RE, (m, token, name) =>
    `<img data-sptoken="${esc(token)}" alt="${esc(name)}" title="${esc(name)}"
       style="max-width:100%;max-height:320px;border-radius:8px;margin:6px 0;display:block;background:var(--panel-2);min-height:40px" />`);

  // 1) Markdown images: ![alt](url)
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, rawUrl) => {
    const url = safeUrl(rawUrl);
    return url ? mediaTag(url, alt) : m;
  });

  // 2) Markdown links: [text](url) - media are embedded, otherwise a link
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, rawUrl) => {
    const url = safeUrl(rawUrl);
    if (!url) return m;
    if (IMG_EXT.test(url) || VID_EXT.test(url)) return mediaTag(url, label);
    return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"
      style="color:inherit;text-decoration:underline">${label}</a>`;
  });

  // 3) Bare URLs (not inside already generated tags)
  out = out.replace(/(^|[\s(])((?:https?:\/\/|data:image\/)[^\s<>"')]+)/g, (m, pre, rawUrl) => {
    const url = safeUrl(rawUrl);
    if (!url) return m;
    if (IMG_EXT.test(url) || VID_EXT.test(url) || url.startsWith("data:image/")) {
      return pre + mediaTag(url);
    }
    return `${pre}<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"
      style="color:inherit;text-decoration:underline">${esc(url)}</a>`;
  });

  return out;
}

// Load placeholder images ([[space-img:…]]) with login.
async function loadSpaceImages(root) {
  const sp = spaces();
  for (const img of root.querySelectorAll("[data-sptoken]")) {
    const token = img.dataset.sptoken;
    delete img.dataset.sptoken;
    if (!sp) { img.alt += " (module “Spaces” is off)"; continue; }
    try {
      if (!_blobCache.has(token)) {
        _blobCache.set(token, await sp.blobUrl(`/api/spaces/s/${token}/download?inline=1`));
      }
      img.src = _blobCache.get(token);
    } catch { img.alt += " (cannot be loaded)"; }
  }
}

const fileIcon = (a) => {
  const m = a.mime || "";
  if (m.startsWith("image/")) return "🖼️";
  if (m.startsWith("video/")) return "🎬";
  if (m.startsWith("audio/")) return "🎵";
  if (m === "application/pdf") return "📕";
  if (/\.(zip|7z|rar|gz|tgz|tar|xz)$/i.test(a.name)) return "🗜️";
  return "📄";
};

/** Attachments of a sent message: images and videos are shown, the rest as a file chip. */
function attachmentsHtml(list) {
  return (list || []).map((a) => {
    const show = /^image\/(png|jpe?g|gif|webp|avif|bmp)$/.test(a.mime || "");
    if (show) return `<img data-sptoken="${esc(a.token)}" alt="${esc(a.name)}" title="${esc(a.name)}"
      style="max-width:100%;max-height:320px;border-radius:8px;margin:0 0 6px;display:block;min-height:40px" />`;
    if ((a.mime || "").startsWith("video/")) return `<video data-sptoken="${esc(a.token)}" title="${esc(a.name)}" controls preload="metadata"
      style="max-width:100%;max-height:320px;border-radius:8px;margin:0 0 6px;display:block"></video>`;
    return `<button data-dl="${esc(a.token)}" data-name="${esc(a.name)}" title="Download" data-no-i18n
      style="display:flex;gap:6px;align-items:center;margin:0 0 6px;padding:6px 10px;border:1px solid rgba(127,127,127,.4);border-radius:8px;background:rgba(0,0,0,.15);color:inherit;cursor:pointer;max-width:100%">
      ${fileIcon(a)} <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.name)}</span> <small>${formatBytes(a.size || 0)}</small></button>`;
  }).join("");
}

export function renderAiChat(body, win) {
  let connections = [];
  let subjects = { users: [], groups: [] };
  let currentId = null;
  let messages = [];        // {role:'user'|'assistant', content, attachments?}
  let files = [];           // attachments of the next message {token, name, mime, size} | {name, busy}
  let busy = false;

  body.innerHTML = `
    <div style="display:flex;height:100%;background:var(--panel)">
      <div style="width:230px;min-width:230px;border-right:1px solid var(--border);display:flex;flex-direction:column">
        <div style="padding:10px 12px;font-weight:700;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:6px">
          🤖 Connections <span style="flex:1"></span>
          <button class="btn" id="ai-new" title="${t("u_neue_verbindung")}">＋</button>
        </div>
        <div id="ai-conns" style="flex:1;overflow:auto"></div>
      </div>
      <div style="flex:1;display:flex;flex-direction:column;min-width:0">
        <div id="ai-head" style="padding:8px 14px;border-bottom:1px solid var(--border);font-size:13px;color:var(--subtext)">${t("ai_no_conn_selected")}</div>
        <div id="ai-msgs" style="flex:1;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:10px"></div>
        <div id="ai-files" style="display:none;flex-wrap:wrap;gap:6px;padding:8px 14px 0;border-top:1px solid var(--border)" data-no-i18n></div>
        <div style="display:flex;gap:8px;padding:10px 14px;border-top:1px solid var(--border)">
          <textarea id="ai-input" rows="2" placeholder="Type a message… (Enter = send, Shift+Enter = new line)"
            style="flex:1;resize:none"></textarea>
          ${spaces() ? `<button class="btn btn-icon" id="ai-img" title="Attach files: images, videos, PDF, Office, ZIP, text … (stored in your space under media)" style="flex:none;align-self:stretch;height:auto">📎</button>
          <input type="file" id="ai-imgfile" multiple style="display:none">` : ""}
          <button class="btn-primary" id="ai-send">Send</button>
        </div>
      </div>
      <div id="ai-editor" data-ui-dialog style="display:none;position:absolute;inset:0;background:rgba(0,0,0,0.5);align-items:center;justify-content:center;z-index:5"></div>
    </div>
  `;
  // The editor overlay needs position:relative on the root element.
  body.firstElementChild.style.position = "relative";

  const connsEl = body.querySelector("#ai-conns");
  const msgsEl = body.querySelector("#ai-msgs");
  const headEl = body.querySelector("#ai-head");
  const inputEl = body.querySelector("#ai-input");
  const sendBtn = body.querySelector("#ai-send");
  const editorEl = body.querySelector("#ai-editor");

  // ---------------- connection list ----------------
  function drawConns() {
    if (!connections.length) {
      connsEl.innerHTML = `<div style="padding:12px;color:var(--subtext);font-size:12px">
        ${t("ai_no_conns")}</div>`;
      return;
    }
    connsEl.innerHTML = connections.map((c) => `
      <div data-id="${esc(c.id)}" style="padding:8px 12px;cursor:pointer;border-bottom:1px solid var(--border);
           background:${c.id === currentId ? "var(--panel-2)" : "transparent"}">
        <div style="font-weight:600;font-size:13px;display:flex;align-items:center;gap:6px">
          ${esc(c.name)}
          ${c.visibility === "all" ? `<span title="For all users">🌐</span>`
            : c.visibility === "shared" ? `<span title="${t("u_freigegeben_an_benutzer_gruppen")}">👥</span>`
            : `<span title="Private">🔒</span>`}
        </div>
        <div style="color:var(--subtext);font-size:11px">${esc(c.model)}</div>
        ${c.is_owner ? `<div style="margin-top:4px;display:flex;gap:6px">
          <button class="btn btn-sm" data-edit="${esc(c.id)}">Edit</button>
          <button class="btn btn-sm btn-danger" data-del="${esc(c.id)}">Delete</button>
        </div>` : ""}
      </div>
    `).join("");
    connsEl.querySelectorAll("[data-id]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-edit],[data-del]")) return;
        selectConn(el.dataset.id);
      });
    });
    connsEl.querySelectorAll("[data-edit]").forEach((b) =>
      b.addEventListener("click", () => openEditor(connections.find((c) => c.id === b.dataset.edit))));
    connsEl.querySelectorAll("[data-del]").forEach((b) =>
      b.addEventListener("click", async () => {
        const c = connections.find((x) => x.id === b.dataset.del);
        if (!(await uiConfirm(t("ai_del_conn_q", { name: c.name }), { danger: true }))) return;
        try {
          await api.aiDeleteConnection(c.id);
          if (currentId === c.id) { currentId = null; messages = []; drawChat(); }
          await load();
        } catch (e) { window.notify?.(t("src_delete_fail", { err: e.message }), "error"); }
      }));
  }

  function selectConn(id) {
    if (currentId !== id) { messages = []; }
    currentId = id;
    drawConns();
    drawChat();
  }

  // ---------------- Chat ----------------
  function drawChat() {
    const c = connections.find((x) => x.id === currentId);
    headEl.textContent = c
      ? `${c.name} · model: ${c.model}`
      : t("u_keine_verbindung_ausgewahlt");
    if (!c) { msgsEl.innerHTML = ""; return; }
    msgsEl.innerHTML = messages.map((m) => `
      <div style="align-self:${m.role === "user" ? "flex-end" : "flex-start"};max-width:80%;
           background:${m.role === "user" ? "var(--accent, #2f6feb)" : "var(--panel-2)"};
           color:${m.role === "user" ? "#fff" : "var(--text)"};
           border:1px solid var(--border);border-radius:10px;padding:8px 12px;font-size:13px;white-space:pre-wrap;word-break:break-word">${attachmentsHtml(m.attachments)}${renderMessageHtml(m.content)}</div>
    `).join("") + (busy ? `<div style="color:var(--subtext);font-size:12px">⏳ ${esc(c.model)} is thinking…</div>` : "");
    msgsEl.querySelectorAll("[data-dl]").forEach((b) => b.addEventListener("click", async () => {
      try {
        const a = document.createElement("a");
        a.href = await spaces().blobUrl(`/api/spaces/s/${b.dataset.dl}/download`); a.download = b.dataset.name; a.click();
      } catch (e) { window.notify?.(e.message, "error"); }
    }));
    // Media get their size only when loaded - stay at the end then.
    const toEnd = () => { msgsEl.scrollTop = msgsEl.scrollHeight; };
    msgsEl.querySelectorAll("img, video").forEach((m) => { m.addEventListener("load", toEnd); m.addEventListener("loadedmetadata", toEnd); });
    msgsEl.scrollTop = msgsEl.scrollHeight;
    loadSpaceImages(msgsEl).then(() => { msgsEl.scrollTop = msgsEl.scrollHeight; });
  }

  // --- attach files (button, Ctrl+V, drag & drop) -> own space media/… ---
  const filesEl = body.querySelector("#ai-files");
  function drawFiles() {
    filesEl.style.display = files.length ? "flex" : "none";
    filesEl.innerHTML = files.map((f, i) => `<span style="display:inline-flex;gap:6px;align-items:center;padding:4px 8px;border:1px solid var(--border);border-radius:8px;background:var(--panel-2);font-size:12px;max-width:260px">
      ${f.busy ? "⏳" : fileIcon(f)} <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f.name)}</span>
      <button data-rm="${i}" title="Remove" style="border:0;background:none;color:var(--subtext);cursor:pointer;padding:0 2px">✕</button></span>`).join("");
    filesEl.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", () => { files.splice(+b.dataset.rm, 1); drawFiles(); }));
    sendBtn.disabled = busy || files.some((f) => f.busy);
  }
  async function attachFiles(list) {
    const sp = spaces();
    if (!sp) return;
    await Promise.all([...list].map(async (f) => {
      if (files.length >= 20) { window.notify?.("At most 20 files per message", "warn"); return; }
      const slot = { name: f.name || "file", busy: true };
      files.push(slot); drawFiles();
      try {
        const a = await sp.uploadAttachment(f, "ai");
        Object.assign(slot, { token: a.token, name: a.name, mime: a.mime, size: a.size, busy: false });
      } catch (e) {
        files = files.filter((x) => x !== slot);
        window.notify?.("File not attached: " + e.message, "error");
      }
      drawFiles();
    }));
    inputEl.focus();
  }

  async function send() {
    const text = inputEl.value.trim();
    const c = connections.find((x) => x.id === currentId);
    if ((!text && !files.length) || !c || busy || files.some((f) => f.busy)) {
      if (!c) window.notify?.(t("u_bitte_zuerst_links_eine_verbindung"), "info");
      return;
    }
    inputEl.value = "";
    messages.push({ role: "user", content: text, ...(files.length ? { attachments: files } : {}) });
    files = [];
    busy = true; drawFiles();
    drawChat();
    try {
      const res = await api.aiChat(c.id, messages.filter((m) => !m.failed).map((m) => ({
        role: m.role, content: m.content, attachments: (m.attachments || []).map((a) => a.token) })));
      messages.push({ role: "assistant", content: res.reply });
    } catch (e) {
      messages.push({ role: "assistant", content: `⚠ ${t("error")}: ${e.message}`, failed: true });
    }
    busy = false; drawFiles();
    drawChat();
  }
  sendBtn.addEventListener("click", send);
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
  });

  const aiImgBtn = body.querySelector("#ai-img");
  const aiImgFile = body.querySelector("#ai-imgfile");
  aiImgBtn?.addEventListener("click", () => aiImgFile.click());
  aiImgFile?.addEventListener("change", () => { attachFiles([...aiImgFile.files]); aiImgFile.value = ""; });
  if (spaces()) {
    inputEl.addEventListener("paste", (e) => {
      const pasted = [...(e.clipboardData?.files || [])];
      if (pasted.length) { e.preventDefault(); attachFiles(pasted); }
    });
    msgsEl.addEventListener("dragover", (e) => { e.preventDefault(); msgsEl.style.outline = "2px dashed var(--accent)"; });
    msgsEl.addEventListener("dragleave", () => { msgsEl.style.outline = ""; });
    msgsEl.addEventListener("drop", (e) => { e.preventDefault(); msgsEl.style.outline = ""; attachFiles(e.dataTransfer?.files || []); });
  }

  // ---------------- editor (create/edit) ----------------
  function openEditor(existing) {
    const isEdit = !!existing;
    const sh = (existing?.shares) || [];
    const isChecked = (type, id) => sh.some((s) => s.subject_type === type && s.subject_id === id);
    editorEl.style.display = "flex";
    editorEl.innerHTML = `
      <div class="ui-modal-box" style="width:440px">
        <h3>${isEdit ? t("u_verbindung_bearbeiten") : t("u_neue_ai_verbindung")}</h3>
        <div class="form-row"><label>Name</label>
          <input id="aie-name" value="${esc(existing?.name || "")}" placeholder="e.g. GPT-4o company account" /></div>
        <div class="form-row"><label>API-URL</label>
          <input id="aie-url" value="${esc(existing?.api_url || "")}" placeholder="https://api.openai.com" /></div>
        <p style="color:var(--subtext);font-size:11px;margin:2px 0 8px">
          ${t("ai_api_hint")}</p>
        <div class="form-row"><label>${t("ai_model")}</label>
          <input id="aie-model" value="${esc(existing?.model || "")}" placeholder="e.g. gpt-4o-mini" /></div>
        <div class="form-row"><label>API-Key</label>
          <input id="aie-key" type="password" placeholder="${isEdit ? t("ai_key_keep") : "sk-…"}" /></div>
        <div class="form-row"><label>${t("ai_visibility")}</label>
          <select id="aie-vis">
            <option value="private" ${(existing?.visibility ?? "private") === "private" ? "selected" : ""}>🔒 ${t("ai_vis_private")}</option>
            <option value="all" ${existing?.visibility === "all" ? "selected" : ""}>🌐 ${t("ai_vis_all")}</option>
            <option value="shared" ${existing?.visibility === "shared" ? "selected" : ""}>👥 ${t("ai_vis_shared")}</option>
          </select></div>
        <div id="aie-shares" style="display:${existing?.visibility === "shared" ? "block" : "none"};border:1px solid var(--border);border-radius:8px;padding:8px;max-height:180px;overflow:auto;font-size:12px">
          <div style="font-weight:700;margin-bottom:4px">${t("tab_users")}</div>
          ${subjects.users.map((u) => `<label style="display:flex;gap:6px;align-items:center;cursor:pointer">
            <input type="checkbox" data-stype="user" data-sid="${esc(u.id)}" ${isChecked("user", u.id) ? "checked" : ""}/> ${esc(u.label)}</label>`).join("")}
          <div style="font-weight:700;margin:8px 0 4px">${t("pm_groups")}</div>
          ${subjects.groups.map((g) => `<label style="display:flex;gap:6px;align-items:center;cursor:pointer">
            <input type="checkbox" data-stype="group" data-sid="${esc(g.id)}" ${isChecked("group", g.id) ? "checked" : ""}/> ${esc(g.label)}</label>`).join("")
          || `<div style="color:var(--subtext)">${t("set_no_groups")}</div>`}
        </div>
        <div id="aie-error" class="hidden" style="color:var(--danger);font-size:12px;margin-top:8px"></div>
        <div class="ui-modal-foot">
          <button class="btn" id="aie-cancel">${t("cancel")}</button>
          <button class="btn-primary" id="aie-save">${isEdit ? t("save") : t("ai_create")}</button>
        </div>
      </div>
    `;
    const q = (sel) => editorEl.querySelector(sel);
    q("#aie-vis").addEventListener("change", () => {
      q("#aie-shares").style.display = q("#aie-vis").value === "shared" ? "block" : "none";
    });
    q("#aie-cancel").addEventListener("click", () => { editorEl.style.display = "none"; });
    q("#aie-save").addEventListener("click", async () => {
      const shares = [...editorEl.querySelectorAll("#aie-shares input:checked")]
        .map((cb) => ({ subject_type: cb.dataset.stype, subject_id: cb.dataset.sid }));
      const payload = {
        name: q("#aie-name").value.trim(),
        api_url: q("#aie-url").value.trim(),
        model: q("#aie-model").value.trim(),
        api_key: q("#aie-key").value.trim() || null,
        visibility: q("#aie-vis").value,
        shares,
      };
      try {
        if (isEdit) await api.aiUpdateConnection(existing.id, payload);
        else await api.aiCreateConnection(payload);
        editorEl.style.display = "none";
        await load();
      } catch (e) {
        const err = q("#aie-error");
        err.textContent = e.message;
        err.classList.remove("hidden");
      }
    });
  }
  body.querySelector("#ai-new").addEventListener("click", () => openEditor(null));

  // ---------------- Laden ----------------
  async function load() {
    try {
      const [conns, subj] = await Promise.all([
        api.aiConnections(),
        api.aiShareSubjects().catch(() => ({ users: [], groups: [] })),
      ]);
      connections = conns;
      subjects = subj;
      if (currentId && !connections.some((c) => c.id === currentId)) currentId = null;
      drawConns();
      drawChat();
    } catch (e) {
      connsEl.innerHTML = `<div style="padding:12px;color:var(--danger);font-size:12px">${esc(e.message)}</div>`;
    }
  }
  load();
}
