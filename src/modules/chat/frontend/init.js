// init.js (module "chat") - runs in the whole dashboard
// ----------------------------------------------------
// * binds the dashboard socket to the login (chat events, voice signaling)
// * toast for new direct messages and mentions (not when the chat window
//   already shows that conversation)
// * incoming calls in direct conversations ring (unless silent mode is on)
//   with "Join" / "Ignore"
// * a small voice bar at the bottom right while connected and the chat
//   window is closed

import { api, ensureBound, on, voice } from "./core.js";
import { esc } from "/js/app/utils.js";

let _state = null;
const name = (uid) => _state?.users?.find((u) => u.id === uid)?.name || "Someone";

export function activeView() { return window.__rmmChatView || null; }

async function loadState() {
  try { _state = await api("/state"); } catch { _state = null; }
  return _state;
}

function openChat(props = {}) {
  import("/js/app/windowmanager.js").then((w) => w.openWindow({
    key: "chat", appId: "chat", title: "Chat", props, w: 1220, h: 760,
  }));
}

// ------------------------------------------------------------------ ringing
let _ring = null;
function ringTone() {
  if (window.rmmSilent?.()) return null;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    let on = true;
    const beep = () => {
      if (!on) return;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 660; g.gain.value = 0.08;
      o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.35);
      setTimeout(() => { const o2 = ctx.createOscillator(); o2.frequency.value = 880; o2.connect(g); o2.start(); o2.stop(ctx.currentTime + 0.35); }, 400);
    };
    beep();
    const t = setInterval(beep, 2200);
    return () => { on = false; clearInterval(t); try { ctx.close(); } catch { /* ignore */ } };
  } catch { return null; }
}

function showRing(d) {
  document.getElementById("chat-ring")?.remove();
  _ring?.();
  _ring = ringTone();
  const box = document.createElement("div");
  box.id = "chat-ring";
  box.className = "chat-ring";
  box.innerHTML = `<div class="chat-ring-ic">📞</div>
    <div style="flex:1;min-width:0"><b>${esc(name(d.from))}</b><div style="font-size:12px;color:var(--subtext)">${esc("is calling you")}</div></div>
    <button class="btn-primary btn-sm" data-join>${esc("Join")}</button>
    <button class="btn btn-sm" data-no>${esc("Ignore")}</button>`;
  document.body.appendChild(box);
  const stop = () => { _ring?.(); _ring = null; box.remove(); };
  const timer = setTimeout(stop, 40000);
  box.querySelector("[data-no]").onclick = () => { clearTimeout(timer); stop(); };
  box.querySelector("[data-join]").onclick = () => { clearTimeout(timer); stop(); openChat({ target: d.channel, join: d.channel }); };
}

// ------------------------------------------------------------------ voice bar
function drawBar() {
  let bar = document.getElementById("chat-voicebar");
  const inWindow = !!document.querySelector(".chat-app");
  if (!voice.channel || inWindow) { bar?.remove(); return; }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "chat-voicebar";
    bar.className = "chat-voicebar";
    document.body.appendChild(bar);
  }
  bar.innerHTML = `<span class="chat-dot"></span><b>${esc(voice.channel.kind === "dm" || voice.channel.kind === "group" ? "Call" : voice.channel.name)}</b>
    <span style="color:var(--subtext);font-size:12px">${voice.participants.length} ${esc("in the channel")}</span>
    <button class="btn btn-sm" data-m title="${esc("Microphone")}">${voice.muted ? "🔇" : "🎙"}</button>
    <button class="btn btn-sm" data-o title="${esc("Open chat")}">↗</button>
    <button class="btn btn-sm btn-danger" data-l title="${esc("Leave")}">✕</button>`;
  bar.querySelector("[data-m]").onclick = () => voice.toggleMute();
  bar.querySelector("[data-o]").onclick = () => openChat({ target: voice.channel?.id });
  bar.querySelector("[data-l]").onclick = () => voice.leave();
}

const CSS = `
.chat-ring { position:fixed; right:18px; bottom:70px; z-index:9800; display:flex; align-items:center; gap:10px; min-width:300px; padding:12px 14px; border-radius:12px; background:var(--panel); border:1px solid var(--accent); box-shadow:0 10px 30px rgba(0,0,0,.4); }
.chat-ring-ic { font-size:26px; }
.chat-voicebar { position:fixed; right:18px; bottom:70px; z-index:9700; display:flex; align-items:center; gap:8px; padding:8px 12px; border-radius:12px; background:var(--panel); border:1px solid var(--border); box-shadow:0 8px 24px rgba(0,0,0,.35); }
.chat-dot { width:9px; height:9px; border-radius:50%; background:#22c55e; }`;

export async function init() {
  if (!document.getElementById("chat-init-css")) {
    const st = document.createElement("style");
    st.id = "chat-init-css"; st.textContent = CSS;
    document.head.appendChild(st);
  }
  const ok = await ensureBound();
  if (!ok) setTimeout(ensureBound, 2000);
  await loadState();
  on("chat:dms", loadState);
  on("chat:server", loadState);
  const seen = new Set();
  on("chat:message", (d) => {
    const m = d.message || {};
    if (seen.has(m.id)) return;
    seen.add(m.id);
    if (!_state || m.author_id === _state.me || m.system) return;
    const view = activeView();
    if (view && view.channel === d.channel && !document.hidden) return;
    const direct = d.kind === "dm" || d.kind === "group";
    const mentioned = (m.mentions || []).includes(_state.me) || (m.mentions || []).includes("@everyone");
    if (!direct && !mentioned) return;
    const preview = (m.text || (m.files?.length ? "📎 " + m.files[0].name : "")).slice(0, 140);
    window.notify?.(`💬 ${name(m.author_id)}${mentioned && !direct ? " (@)" : ""}:\n${preview}`, "info", 8000,
      { source: "chat", tag: `chat:${d.channel}` });
  });
  on("chat:ring", (d) => { if (!voice.channel || voice.channel.id !== d.channel) showRing(d); });
  voice.subscribe(drawBar);
  setInterval(drawBar, 2000);
}
