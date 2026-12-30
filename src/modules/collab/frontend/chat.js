// apps/chat.js
// ------------
// Chat between dashboard users (WhatsApp-like):
//   - direct messages and groups (with group admins)
//   - unread badges, live updates via the socket event "chat:message"
//   - group management (rename, members, admin status, leave,
//     delete) for group admins
// Needs the global right 'use_chat' (the server enforces it as well).

import { api } from "/js/app/api.js";
import { state } from "/js/app/state.js";
import { esc, uiConfirm, uiPrompt } from "/js/app/utils.js";
import { dashboardSocket } from "/js/app/socket.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { t } from "/js/app/i18n.js";
import { getModuleApi, isModuleOn } from "/js/app/modules.js";
import { getToken } from "/js/app/api.js";
import { BACKEND_URL } from "/js/app/config.js";

const fmtTime = (ms) => new Date(ms).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
const fmtDay = (ms) => new Date(ms).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" });

// --- images in the chat (module "spaces") -----------------------------------
// An image is in the message text as [[space-img:<token>|<name>]]. The file
// lies in the sender's space; it is loaded with login (blob URL).
const IMG_RE = /\[\[space-img:([A-Za-z0-9_-]+)\|([^\]]*)\]\]/g;
const imgCache = new Map();          // token -> object URL
const spaces = () => getModuleApi("spaces");

// --- voice messages + calls in the chat (like WhatsApp) ---------------------
// [[voice:<id>|<seconds>]]  -> player (loaded with login when played)
// [[call:<status>|<a|v>|<seconds>]] -> call line, written by module "calls"
const VOICE_RE = /\[\[voice:([a-f0-9]{32})(?:\|(\d+))?\]\]/g;
const CALL_RE = /\[\[call:(\w+)\|([av])\|(\d+)\]\]/g;
const mmss = (s) => `${Math.floor((s || 0) / 60)}:${String(Math.floor((s || 0) % 60)).padStart(2, "0")}`;
const CALL_LABEL = { ringing: "Calling …", answered: "Call in progress", ended: "Call", missed: "Missed call", declined: "Declined call" };
const voiceCache = new Map();        // id -> object URL

function renderText(text) {
  return esc(text)
    .replace(IMG_RE, (_, tok, name) =>
      `<img data-sptok="${tok}" alt="${name}" title="${name}" style="display:block;max-width:260px;max-height:260px;border-radius:8px;margin:2px 0;cursor:zoom-in;background:rgba(0,0,0,.15);min-width:60px;min-height:40px">`)
    .replace(VOICE_RE, (_, id, secs) =>
      `<span class="ch-voice" data-voice="${id}"><button type="button" class="ch-vplay" aria-label="Play">▶</button>
        <span class="ch-vbar"><i></i></span><span class="ch-vtime">${mmss(Number(secs) || 0)}</span></span>`)
    .replace(CALL_RE, (_, st, kind, secs) =>
      `<span class="ch-call ch-call-${st}">${st === "missed" ? "📵" : st === "declined" ? "🚫" : kind === "v" ? "📹" : "📞"} <b>${esc(t(CALL_LABEL[st] || "Call"))}</b>${st === "ended" && Number(secs) ? ` · ${mmss(Number(secs))}` : ""}
        <button type="button" class="ch-callback" data-callback="${kind}" title="${esc(t("Call back"))}">↩</button></span>`);
}

async function bindVoice(box) {
  for (const el of box.querySelectorAll("[data-voice]")) {
    if (el.dataset.bound) continue;
    el.dataset.bound = "1";
    const btn = el.querySelector(".ch-vplay"), bar = el.querySelector(".ch-vbar i"), tm = el.querySelector(".ch-vtime");
    let audio = null;
    btn.addEventListener("click", async () => {
      try {
        if (!audio) {
          btn.textContent = "⏳";
          let url = voiceCache.get(el.dataset.voice);
          if (!url) {
            const r = await fetch(`${BACKEND_URL}/api/chat/voice/${el.dataset.voice}`, { headers: { Authorization: `Bearer ${getToken() || ""}` } });
            if (!r.ok) throw new Error(r.status === 404 ? t("Recording no longer available") : String(r.status));
            url = URL.createObjectURL(await r.blob());
            voiceCache.set(el.dataset.voice, url);
          }
          audio = new Audio(url);
          audio.addEventListener("timeupdate", () => {
            if (audio.duration && isFinite(audio.duration)) bar.style.width = `${audio.currentTime / audio.duration * 100}%`;
            tm.textContent = mmss(audio.currentTime);
          });
          audio.addEventListener("ended", () => { btn.textContent = "▶"; bar.style.width = "0%"; });
        }
        if (audio.paused) { await audio.play(); btn.textContent = "⏸"; } else { audio.pause(); btn.textContent = "▶"; }
      } catch (e) { btn.textContent = "⚠"; btn.title = e.message; }
    });
  }
}

async function loadImages(box, jumpToEnd) {
  const api2 = spaces();
  for (const img of box.querySelectorAll("img[data-sptok]")) {
    const tok = img.dataset.sptok;
    img.addEventListener("click", () => api2?.openShareLink(tok));
    img.addEventListener("error", () => {
      if (!img.src) return;
      img.replaceWith(Object.assign(document.createElement("span"), { textContent: `🖼️ ${img.alt || "Image"} (cannot be shown)` }));
    }, { once: true });
    if (imgCache.has(tok)) { img.src = imgCache.get(tok); continue; }
    if (!api2) { img.replaceWith(Object.assign(document.createElement("span"), { textContent: "🖼️ " + (img.alt || "Image") })); continue; }
    try {
      const u = await api2.blobUrl(`/api/spaces/s/${tok}/download?inline=1`);
      imgCache.set(tok, u);
      img.src = u;
      if (jumpToEnd) img.addEventListener("load", () => { box.scrollTop = box.scrollHeight; }, { once: true });
    } catch {
      img.replaceWith(Object.assign(document.createElement("span"), { textContent: "🖼️ " + (img.alt || "Image") + " (not available)" }));
    }
  }
}

export function renderChat(body, win) {
  let convs = [];
  let currentId = win?.props?.conversationId || null;
  let messages = [];
  let oldestTs = null;
  let showSettings = false;
  let destroyed = false;

  body.innerHTML = `
    <div style="display:flex;height:100%;background:var(--panel)">
      <div style="width:250px;flex:none;border-right:1px solid var(--border);display:flex;flex-direction:column;min-width:0">
        <div style="display:flex;gap:6px;padding:8px;border-bottom:1px solid var(--border)">
          <button class="btn-primary" id="ch-new-dm" style="flex:1">✉️ New chat</button>
          <button class="btn" id="ch-new-group" style="flex:1">👥 Group</button>
        </div>
        <div id="ch-list" style="flex:1;overflow:auto"></div>
      </div>
      <div id="ch-main" style="flex:1;display:flex;flex-direction:column;min-width:0"></div>
    </div>`;

  const listEl = body.querySelector("#ch-list");
  const mainEl = body.querySelector("#ch-main");

  // ---------------- conversation list ----------------

  async function loadConvs(keepScroll = false) {
    try { convs = await api.chatConversations(); } catch (e) {
      listEl.innerHTML = `<div style="padding:12px;color:var(--danger);font-size:13px">${esc(e.message)}</div>`;
      return;
    }
    drawList();
    if (currentId && !convs.find((c) => c.id === currentId)) { currentId = null; drawMain(); }
    if (!keepScroll && currentId) drawMain();
  }

  function drawList() {
    if (!convs.length) {
      listEl.innerHTML = `<div style="padding:14px;color:var(--subtext);font-size:13px">
        ${t("ch_none")}</div>`;
      return;
    }
    listEl.innerHTML = convs.map((c) => {
      const icon = c.type === "group" ? "👥" : "👤";
      const last = c.last_message
        ? `${c.type === "group" ? esc(c.last_message.sender || "?") + ": " : ""}${esc(c.last_message.text)}`
        : "<i>No messages</i>";
      return `
      <div class="ch-conv" data-id="${c.id}" style="display:flex;gap:8px;align-items:center;padding:9px 10px;cursor:pointer;
           border-bottom:1px solid var(--border);${c.id === currentId ? "background:var(--panel-2,#1b2740)" : ""}">
        <span style="font-size:19px;flex:none">${icon}</span>
        <div style="flex:1;min-width:0">
          <div style="display:flex;justify-content:space-between;gap:6px">
            <strong style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.name)}</strong>
            ${c.last_message ? `<span style="font-size:10.5px;color:var(--subtext);flex:none">${fmtTime(c.last_message.created_at)}</span>` : ""}
          </div>
          <div style="font-size:11.5px;color:var(--subtext);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${last}</div>
        </div>
        ${c.unread ? `<span style="flex:none;background:var(--accent);color:#fff;border-radius:9px;font-size:10.5px;
             font-weight:700;padding:1px 6px;min-width:17px;text-align:center">${c.unread}</span>` : ""}
      </div>`;
    }).join("");
    listEl.querySelectorAll(".ch-conv").forEach((el) =>
      el.addEventListener("click", () => { currentId = el.dataset.id; showSettings = false; drawList(); drawMain(); }));
  }

  // ---------------- message area ----------------

  async function drawMain() {
    const conv = convs.find((c) => c.id === currentId);
    if (!conv) {
      mainEl.innerHTML = `<div style="flex:1;display:flex;align-items:center;justify-content:center;color:var(--subtext);font-size:14px">
        💬 ${t("ch_pick")}</div>`;
      return;
    }
    mainEl.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid var(--border)">
        <span style="font-size:18px">${conv.type === "group" ? "👥" : "👤"}</span>
        <div style="flex:1;min-width:0">
          <strong style="font-size:14px">${esc(conv.name)}</strong>
          <div style="font-size:11px;color:var(--subtext)">
            ${conv.type === "group"
              ? `${conv.members.length} members${conv.is_admin ? " · you are group admin" : ""}`
              : "Direktnachricht"}</div>
        </div>
        ${isModuleOn("calls") ? `<button class="btn" id="ch-call-a" title="${esc(t("Voice call"))}">📞</button>
          <button class="btn" id="ch-call-v" title="${esc(t("Video call"))}">📹</button>` : ""}
        ${conv.type === "group" ? `<button class="btn" id="ch-settings">⚙️ Group</button>` : ""}
        <button class="btn btn-danger" id="ch-del" title="${conv.type === "group" ? (conv.is_admin ? "Delete group" : "Leave group") : t("u_chat_loschen")}">
          ${conv.type === "group" && !conv.is_admin ? "🚪" : "🗑"}</button>
      </div>
      <div id="ch-settings-box" style="display:none;border-bottom:1px solid var(--border);padding:10px 12px;max-height:45%;overflow:auto"></div>
      <div id="ch-msgs" style="flex:1;overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:4px"></div>
      <div style="display:flex;gap:8px;padding:10px 12px;border-top:1px solid var(--border)">
        <textarea id="ch-input" rows="1" placeholder="Write a message…  (Enter = send, Shift+Enter = new line)"
          style="flex:1;resize:none;min-height:36px;max-height:120px"></textarea>
        ${spaces() ? `<button class="btn btn-icon" id="ch-img" title="Send an image (stored in your space)" style="flex:none;align-self:stretch;height:auto">🖼️</button>
        <input type="file" id="ch-imgfile" accept="image/*" multiple style="display:none">` : ""}
        <button class="btn btn-icon" id="ch-mic" title="${esc(t("Record a voice message (click again to send)"))}" style="flex:none;align-self:stretch;height:auto">🎤</button>
        <button class="btn-primary" id="ch-send" style="flex:none;width:100px">Send ➤</button>
      </div>
      <div id="ch-rec" class="ch-rec" hidden><span class="ch-rec-dot"></span><span id="ch-rec-t">0:00</span>
        <span style="flex:1">${esc(t("Recording … click 🎤 again to send"))}</span>
        <button class="btn" id="ch-rec-x">✕ ${esc(t("Discard"))}</button></div>`;

    const input = mainEl.querySelector("#ch-input");
    mainEl.querySelector("#ch-send").addEventListener("click", send);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
    });
    mainEl.querySelector("#ch-settings")?.addEventListener("click", () => {
      showSettings = !showSettings; drawSettings(conv);
    });
    mainEl.querySelector("#ch-del").addEventListener("click", async () => {
      if (conv.type === "group" && !conv.is_admin) {
        if (!(await uiConfirm(`Leave group “${conv.name}”?`, { okText: "Leave" }))) return;
        await api.chatRemoveMember(conv.id, state.user.id);
      } else {
        const what = conv.type === "group" ? t("ch_del_group_q", { name: conv.name }) : t("u_chat_fur_beide_seiten_loschen");
        if (!(await uiConfirm(what, { okText: t("delete"), danger: true }))) return;
        await api.chatDelete(conv.id);
      }
      currentId = null; loadConvs();
    });

    // --- images (module "spaces"): button, paste (Ctrl+V), drag & drop ---
    async function sendImages(files) {
      const api2 = spaces();
      const imgs = [...files].filter((f) => f.type.startsWith("image/"));
      if (!api2 || !imgs.length) return;
      for (const f of imgs) {
        try {
          const a = await api2.uploadAttachment(f, "chat");
          const name = (a.name || "Image").replace(/[\]|]/g, "_");
          await api.chatSend(conv.id, `[[space-img:${a.token}|${name}]]`);
        } catch (e) { window.notify?.("Image not sent: " + e.message, "error"); }
      }
      await loadMessages(conv, true);
      loadConvs(true);
    }
    const imgBtn = mainEl.querySelector("#ch-img");
    const imgFile = mainEl.querySelector("#ch-imgfile");
    imgBtn?.addEventListener("click", () => imgFile.click());
    imgFile?.addEventListener("change", () => { sendImages(imgFile.files); imgFile.value = ""; });
    if (spaces()) {
      input.addEventListener("paste", (e) => {
        const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
        if (files.length) { e.preventDefault(); sendImages(files); }
      });
      const msgsBox = mainEl.querySelector("#ch-msgs");
      msgsBox.addEventListener("dragover", (e) => { e.preventDefault(); msgsBox.style.outline = "2px dashed var(--accent)"; });
      msgsBox.addEventListener("dragleave", () => { msgsBox.style.outline = ""; });
      msgsBox.addEventListener("drop", (e) => { e.preventDefault(); msgsBox.style.outline = ""; sendImages(e.dataTransfer?.files || []); });
    }

    async function send() {
      const text = input.value.trim();
      if (!text) return;
      input.value = "";
      try {
        await api.chatSend(conv.id, text);
        await loadMessages(conv, true);
        loadConvs(true);
      } catch (e) { window.notify?.("Sending failed: " + e.message, "error"); }
      input.focus();
    }

    // --- calls from the chat (module "calls") ---
    const call = async (video) => {
      const me = state.user?.username;
      const to = (conv.members || []).map((m) => m.username).filter((u) => u && u !== me);
      if (!to.length) { window.notify?.(t("Nobody to call in this chat"), "info"); return; }
      const { openWindow } = await import("/js/app/windowmanager.js");
      openWindow({ key: `calls-dial-${Date.now()}`, appId: "calls", title: video ? "📹 Call" : "📞 Call",
                   props: { dial: to, video }, w: 900, h: 640 });
    };
    mainEl.querySelector("#ch-call-a")?.addEventListener("click", () => call(false));
    mainEl.querySelector("#ch-call-v")?.addEventListener("click", () => call(true));
    mainEl.querySelector("#ch-msgs").addEventListener("click", (e) => {
      const b = e.target.closest("[data-callback]");
      if (b && isModuleOn("calls")) call(b.dataset.callback === "v");
    });

    // --- voice messages: click 🎤 = start, click again = send, ✕ = discard ---
    const micBtn = mainEl.querySelector("#ch-mic"), recBar = mainEl.querySelector("#ch-rec"), recT = mainEl.querySelector("#ch-rec-t");
    let rec = null, chunks = [], recStart = 0, recTimer = null, discard = false;
    const stopUi = () => { recBar.hidden = true; micBtn.textContent = "🎤"; micBtn.classList.remove("btn-danger"); clearInterval(recTimer); };
    micBtn.addEventListener("click", async () => {
      if (rec && rec.state === "recording") { discard = false; rec.stop(); return; }
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
        window.notify?.(t("This browser cannot record audio (needs HTTPS or localhost)."), "error"); return;
      }
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
      catch (e) { window.notify?.(`${t("Microphone not available")}: ${e.message}`, "error"); return; }
      const mime = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported?.(m)) || "";
      rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      chunks = []; discard = false; recStart = Date.now();
      rec.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
      rec.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop());
        stopUi();
        const secs = (Date.now() - recStart) / 1000;
        if (discard || secs < 0.7 || !chunks.length) return;
        const blob = new Blob(chunks, { type: (rec.mimeType || "audio/webm").split(";")[0] });
        const fd = new FormData();
        fd.append("file", blob, `voice.${blob.type.includes("ogg") ? "ogg" : blob.type.includes("mp4") ? "m4a" : "webm"}`);
        fd.append("seconds", String(Math.round(secs)));
        micBtn.disabled = true;
        try {
          const r = await fetch(`${BACKEND_URL}/api/chat/conversations/${conv.id}/voice`, { method: "POST", headers: { Authorization: `Bearer ${getToken() || ""}` }, body: fd });
          if (!r.ok) { let m = String(r.status); try { m = (await r.json()).detail || m; } catch { /* */ } throw new Error(m); }
          await loadMessages(conv, true);
          loadConvs(true);
        } catch (e) { window.notify?.(`${t("Voice message not sent")}: ${e.message}`, "error"); }
        finally { micBtn.disabled = false; }
      };
      rec.start(250);
      micBtn.textContent = "➤"; micBtn.classList.add("btn-danger");
      recBar.hidden = false; recT.textContent = "0:00";
      recTimer = setInterval(() => {
        const s2 = (Date.now() - recStart) / 1000;
        recT.textContent = mmss(s2);
        if (s2 > 600) rec.stop();                 // 10 minutes max
      }, 250);
    });
    mainEl.querySelector("#ch-rec-x").addEventListener("click", () => { discard = true; rec?.stop(); });

    if (showSettings) drawSettings(conv);
    await loadMessages(conv, true);
    api.chatRead(conv.id).then(() => loadConvs(true)).catch(() => {});
    input.focus();
  }

  async function loadMessages(conv, jumpToEnd) {
    try { messages = await api.chatMessages(conv.id); } catch { messages = []; }
    oldestTs = messages.length ? messages[0].created_at : null;
    drawMessages(conv, jumpToEnd);
  }

  function drawMessages(conv, jumpToEnd) {
    const box = mainEl.querySelector("#ch-msgs");
    if (!box) return;
    let lastDay = "";
    box.innerHTML = (messages.length ? "" :
      `<div style="color:var(--subtext);font-size:13px;text-align:center;margin-top:20px">${t("ch_no_msgs")}</div>`)
      + messages.map((m) => {
        const mine = m.sender_id === state.user?.id;
        const day = fmtDay(m.created_at);
        const sep = day !== lastDay
          ? `<div style="text-align:center;font-size:11px;color:var(--subtext);margin:8px 0 4px">— ${day} —</div>` : "";
        lastDay = day;
        return `${sep}
        <div style="display:flex;${mine ? "justify-content:flex-end" : ""}">
          <div style="max-width:72%;background:${mine ? "var(--accent)" : "var(--panel-2,#1b2740)"};
               color:${mine ? "#fff" : "var(--text)"};border-radius:12px;
               border-bottom-${mine ? "right" : "left"}-radius:4px;padding:6px 10px">
            ${conv.type === "group" && !mine
              ? `<div style="font-size:11px;font-weight:700;opacity:.85">${esc(m.sender_name || "?")}</div>` : ""}
            <div style="font-size:13.5px;white-space:pre-wrap;overflow-wrap:anywhere">${renderText(m.text)}</div>
            <div style="font-size:10px;opacity:.65;text-align:right;margin-top:2px">${fmtTime(m.created_at)}</div>
          </div>
        </div>`;
      }).join("");
    // Load older messages
    if (messages.length >= 50) {
      const more = document.createElement("button");
      more.className = "btn btn-sm";
      more.style.cssText = "align-self:center;margin-bottom:6px";
      more.textContent = t("u_altere_nachrichten_laden");
      more.addEventListener("click", async () => {
        try {
          const older = await api.chatMessages(conv.id, oldestTs);
          if (older.length) { messages = [...older, ...messages]; oldestTs = messages[0].created_at; drawMessages(conv, false); }
          else more.remove();
        } catch {}
      });
      box.prepend(more);
    }
    if (jumpToEnd) box.scrollTop = box.scrollHeight;
    loadImages(box, jumpToEnd);
    bindVoice(box);
  }

  // ---------------- group settings ----------------

  async function drawSettings(conv) {
    const boxEl = mainEl.querySelector("#ch-settings-box");
    if (!boxEl) return;
    boxEl.style.display = showSettings ? "" : "none";
    if (!showSettings) return;
    const admin = conv.is_admin;
    let allUsers = [];
    try { allUsers = await api.chatUsers(); } catch {}
    const memberIds = new Set(conv.members.map((m) => m.user_id));
    const addable = allUsers.filter((u) => !memberIds.has(u.id));

    boxEl.innerHTML = `
      ${admin ? `<div style="display:flex;gap:6px;margin-bottom:8px">
        <input id="chs-name" value="${esc(conv.name)}" style="flex:1" />
        <button class="btn" id="chs-rename">Rename</button>
      </div>` : ""}
      <div style="font-size:12px;color:var(--subtext);margin-bottom:4px">Members</div>
      ${conv.members.map((m) => `
        <div style="display:flex;align-items:center;gap:8px;padding:3px 0;font-size:13px">
          <span style="flex:1">${esc(m.username)}${m.user_id === state.user?.id ? " (du)" : ""}
            ${m.is_admin ? ` <span style="font-size:10.5px;background:var(--accent);color:#fff;border-radius:6px;padding:1px 5px">Admin</span>` : ""}
          </span>
          ${admin && m.user_id !== state.user?.id ? `
            <button class="btn btn-sm" data-admin="${m.user_id}" data-to="${m.is_admin ? 0 : 1}">
              ${m.is_admin ? "Remove admin" : "Make admin"}</button>
            <button class="btn btn-sm btn-danger" data-kick="${m.user_id}">Remove</button>` : ""}
        </div>`).join("")}
      ${admin && addable.length ? `
        <div style="display:flex;gap:6px;margin-top:8px">
          <select id="chs-add" style="flex:1">${addable.map((u) => `<option value="${u.id}">${esc(u.username)}</option>`).join("")}</select>
          <button class="btn" id="chs-add-btn">+ Add</button>
        </div>` : ""}`;

    boxEl.querySelector("#chs-rename")?.addEventListener("click", async () => {
      const name = boxEl.querySelector("#chs-name").value.trim();
      if (!name) return;
      try { await api.chatRename(conv.id, name); loadConvs(); } catch (e) { window.notify?.(e.message, "error"); }
    });
    boxEl.querySelector("#chs-add-btn")?.addEventListener("click", async () => {
      try { await api.chatAddMember(conv.id, boxEl.querySelector("#chs-add").value); loadConvs(); }
      catch (e) { window.notify?.(e.message, "error"); }
    });
    boxEl.querySelectorAll("[data-kick]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await uiConfirm("Remove this member from the group?", { okText: "Remove", danger: true }))) return;
      try { await api.chatRemoveMember(conv.id, b.dataset.kick); loadConvs(); } catch (e) { window.notify?.(e.message, "error"); }
    }));
    boxEl.querySelectorAll("[data-admin]").forEach((b) => b.addEventListener("click", async () => {
      try { await api.chatSetAdmin(conv.id, b.dataset.admin, b.dataset.to === "1"); loadConvs(); }
      catch (e) { window.notify?.(e.message, "error"); }
    }));
  }

  // ---------------- new conversation ----------------

  body.querySelector("#ch-new-dm").addEventListener("click", async () => {
    let users = [];
    try { users = await api.chatUsers(); } catch (e) { window.notify?.(e.message, "error"); return; }
    if (!users.length) { window.notify?.(t("u_keine_anderen_benutzer_vorhanden"), "info"); return; }
    pickerDialog("New chat with …", users, false, async (ids) => {
      if (!ids.length) return;
      const conv = await api.chatCreate({ type: "dm", user_id: ids[0] });
      currentId = conv.id;
      await loadConvs();
      drawMain();
    });
  });

  body.querySelector("#ch-new-group").addEventListener("click", async () => {
    const name = await uiPrompt("Name of the new group", { placeholder: "e.g. tech team" });
    if (!name || !name.trim()) return;
    let users = [];
    try { users = await api.chatUsers(); } catch {}
    pickerDialog(t("ch_members_for", { name: esc(name.trim()) }), users, true, async (ids) => {
      const conv = await api.chatCreate({ type: "group", name: name.trim(), member_ids: ids });
      currentId = conv.id;
      await loadConvs();
      drawMain();
    });
  });

  // Small selection dialog (single or multiple selection of users).
  function pickerDialog(title, users, multi, onDone) {
    const back = document.createElement("div");
    back.className = "widget-picker-back";
    back.innerHTML = `
      <div class="widget-picker" style="max-width:340px">
        <div class="wp-head"><strong>${title}</strong><button class="dash-w-btn" data-close>✕</button></div>
        <div class="wp-body" style="max-height:320px;overflow:auto">
          ${users.map((u) => `
            <label style="display:flex;gap:8px;align-items:center;padding:6px 4px;cursor:pointer;font-size:13.5px">
              <input type="${multi ? "checkbox" : "radio"}" name="ch-pick" value="${u.id}" />
              <span>👤 ${esc(u.username)}</span>
            </label>`).join("") || `<div style="color:var(--subtext);font-size:13px">No users.</div>`}
        </div>
        <div style="padding:10px;display:flex;justify-content:flex-end">
          <button class="btn-primary" data-ok>${multi ? "Create group" : "Start chat"}</button>
        </div>
      </div>`;
    document.body.appendChild(back);
    const close = () => back.remove();
    back.addEventListener("click", (e) => { if (e.target === back) close(); });
    back.querySelector("[data-close]").addEventListener("click", close);
    back.querySelector("[data-ok]").addEventListener("click", async () => {
      const ids = [...back.querySelectorAll("input[name=ch-pick]:checked")].map((i) => i.value);
      close();
      try { await onDone(ids); } catch (e) { window.notify?.(e.message, "error"); }
    });
  }

  // ---------------- Live-Updates ----------------

  const onMsg = (data) => {
    if (destroyed) return;
    if (!(data.member_ids || []).includes(state.user?.id)) return;
    if (data.conversation_id === currentId) {
      const conv = convs.find((c) => c.id === currentId);
      if (conv) { loadMessages(conv, true); api.chatRead(currentId).catch(() => {}); }
    }
    loadConvs(true);
  };
  const onChanged = () => { if (!destroyed) loadConvs(true); };
  dashboardSocket.on("chat:message", onMsg);
  dashboardSocket.on("chat:changed", onChanged);
  if (win?.key) registerCleanup(win.key, () => {
    destroyed = true;
    dashboardSocket.off("chat:message", onMsg);
    dashboardSocket.off("chat:changed", onChanged);
  });

  loadConvs().then(() => { if (currentId) drawMain(); else drawMain(); });
}
