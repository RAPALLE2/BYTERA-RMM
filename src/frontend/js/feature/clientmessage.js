// feature/clientmessage.js
// ------------------------
// Shows a message on the screen of ONE device (all signed-in sessions).
// Windows: msg.exe (or a message box in the session of the signed-in user on
// Home editions), Linux: wall to the terminals + desktop notification.
// POST /api/clients/<id>/message, permission "c_message". Sent messages of
// this window are kept in win.props.msgHistory (restored after a reload).
// Texts are English in the source and translated by autotrans.js.

import { api } from "../app/api.js";
import { esc } from "../app/utils.js";
import { t } from "../app/i18n.js";
import { translateText } from "../app/autotrans.js";

const MAX_TEXT = 1000;
const TIMES = [
  [0, "Until closed"], [30, "30 seconds"], [60, "1 minute"], [300, "5 minutes"],
  [900, "15 minutes"], [3600, "1 hour"],
];
const PRESETS = [
  ["Restart soon", "warning", "Please save your work. This computer will restart in 5 minutes."],
  ["Maintenance", "info", "Maintenance work is planned for this computer today. Short interruptions are possible."],
  ["Please call IT", "info", "Please contact the IT department."],
];

export function renderClientMessage(body, win) {
  win.props = win.props || {};
  const { clientId } = win.props;
  const history = Array.isArray(win.props.msgHistory) ? win.props.msgHistory : [];

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%;padding:12px 14px;gap:10px;overflow:auto">
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <span style="font-size:12px;color:var(--subtext)">Templates:</span>
        ${PRESETS.map((p, i) => `<button class="btn btn-sm" data-preset="${i}">${esc(p[0])}</button>`).join("")}
      </div>
      <label style="font-size:12px;color:var(--subtext)">Title
        <input type="text" class="cm-title" maxlength="80" value="${esc(t("client_message_default_title"))}" style="width:100%;margin-top:3px" data-no-i18n />
      </label>
      <label style="font-size:12px;color:var(--subtext)">Message
        <textarea class="cm-text" maxlength="${MAX_TEXT}" rows="5" style="width:100%;margin-top:3px;resize:vertical" data-no-i18n></textarea>
      </label>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;font-size:12px">
        <label style="display:flex;gap:5px;align-items:center;color:var(--subtext)">Show for
          <select class="cm-time">${TIMES.map(([s, l]) => `<option value="${s}">${l}</option>`).join("")}</select></label>
        <label style="display:flex;gap:5px;align-items:center;color:var(--subtext)">Type
          <select class="cm-level"><option value="info">ℹ️ Information</option><option value="warning">⚠️ Warning</option></select></label>
        <span class="cm-count" data-no-i18n style="margin-left:auto;color:var(--subtext)"></span>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="btn-primary cm-send">💬 Send</button>
        <span class="cm-result" style="font-size:12px"></span>
      </div>
      <div class="cm-hist" style="border-top:1px solid var(--border);padding-top:8px"></div>
    </div>`;

  const $ = (s) => body.querySelector(s);
  const titleEl = $(".cm-title"), textEl = $(".cm-text"), resEl = $(".cm-result"), sendBtn = $(".cm-send");

  function count() {
    $(".cm-count").textContent = `${textEl.value.length} / ${MAX_TEXT}`;
  }

  function drawHistory() {
    if (!history.length) { $(".cm-hist").innerHTML = ""; return; }
    $(".cm-hist").innerHTML = `<div style="font-size:12px;color:var(--subtext);margin-bottom:5px">Sent in this window</div>`
      + history.slice().reverse().map((h) => `
        <div style="font-size:12px;padding:5px 0;border-bottom:1px solid var(--border)">
          <span data-no-i18n style="color:var(--subtext)">${esc(new Date(h.at).toLocaleTimeString())}</span>
          ${h.ok ? "✅" : "❌"} <strong data-no-i18n>${esc(h.title)}</strong>
          <span data-no-i18n style="color:var(--subtext)">${esc(h.text.length > 90 ? h.text.slice(0, 90) + "…" : h.text)}</span>
        </div>`).join("");
  }

  function describe(r) {
    if (r.method === "msg") return "Shown in all sessions of the device.";
    if (r.method === "task") return "Shown to the signed-in user.";
    const parts = [];
    if (r.terminals) parts.push("terminals");
    if (r.desktops) parts.push(`${r.desktops} desktop session(s)`);
    return `Shown in: ${parts.join(", ")}`;
  }

  body.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => {
    const p = PRESETS[+b.dataset.preset];
    textEl.value = translateText(p[2]) || p[2];   // the text field itself is not auto-translated
    $(".cm-level").value = p[1];
    count();
    textEl.focus();
  }));
  textEl.addEventListener("input", count);

  sendBtn.addEventListener("click", async () => {
    const title = titleEl.value.trim() || t("client_message_default_title");
    const text = textEl.value.trim();
    if (!text) { resEl.innerHTML = `<span style="color:var(--danger)">Write a message first.</span>`; return; }
    sendBtn.disabled = true;
    resEl.innerHTML = `<span style="color:var(--subtext)">Sending …</span>`;
    let ok = false;
    try {
      const r = await api.sendClientMessage(clientId, {
        title, text, timeout: parseInt($(".cm-time").value, 10) || 0, level: $(".cm-level").value,
      });
      ok = true;
      resEl.innerHTML = `<span style="color:var(--success,#3fb950)">✅ ${esc(describe(r))}</span>`;
    } catch (e) {
      resEl.innerHTML = `<span style="color:var(--danger)">❌ ${esc(e.message)}</span>`;
    } finally {
      sendBtn.disabled = false;
    }
    history.push({ at: Date.now(), title, text, ok });
    win.props.msgHistory = history.slice(-20);
    drawHistory();
  });

  count();
  drawHistory();
  setTimeout(() => textEl.focus(), 50);
}
