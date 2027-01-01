// app.js (module "chat") - the chat window, Discord style
// ---------------------------------------------------------------------------
//  rail      | sidebar                 | main                       | right
//  DMs,      | server: categories with | text: messages + composer  | members
//  servers,  | #text, 🔊 voice (with   | voice: video/avatar tiles  | or thread
//  + server  | participants), 🎙 stage | stage: speakers + audience |
//            | DMs: conversations      |                            |
//            | bottom: voice + me      |                            |
//
// Data and realtime: core.js (REST /api/chat, socket events, voice engine).

import { linkifyHtml, pickLink } from "/js/app/links.js";
import { api, ensureBound, on, voice, fileUrl, devices, testSpeaker, micMeter, ringtone, peerState, hasTurn, connectionTest } from "./core.js";
import { esc, uiConfirm, uiPrompt, uiModal } from "/js/app/utils.js";
import { translateText } from "/js/app/autotrans.js";

const EMOJI = ["👍", "❤️", "😂", "🎉", "😮", "😢", "🔥", "✅", "👀", "🙏"];
const CSS = `
.chat-app { display:grid; grid-template-columns:68px 250px minmax(0,1fr) auto; height:100%; font-size:14px; background:var(--bg,#0f1724); }
.chat-rail { background:color-mix(in srgb,var(--panel) 70%,#000); display:flex; flex-direction:column; align-items:center; gap:8px; padding:10px 0; overflow:auto; }
.chat-rail .sv { width:46px; height:46px; border-radius:50%; display:grid; place-items:center; cursor:pointer; background:var(--panel-2,var(--panel)); font-weight:800; font-size:16px; position:relative; transition:border-radius .15s, background .15s; border:0; color:inherit; }
.chat-rail .sv:hover, .chat-rail .sv.on { border-radius:14px; background:var(--accent); color:#051b17; }
.chat-rail .sv .bd { position:absolute; right:-3px; bottom:-3px; min-width:18px; height:18px; border-radius:9px; background:#ef4444; color:#fff; font-size:11px; display:grid; place-items:center; padding:0 4px; border:3px solid color-mix(in srgb,var(--panel) 70%,#000); }
.chat-rail .sv .dot { position:absolute; left:-10px; width:6px; height:6px; border-radius:3px; background:var(--text); }
.chat-rail hr { width:32px; border:0; border-top:2px solid var(--border); margin:2px 0; }
.chat-side { background:var(--panel); display:flex; flex-direction:column; min-height:0; border-right:1px solid var(--border); }
.chat-side-head { padding:12px 14px; font-weight:800; border-bottom:1px solid var(--border); display:flex; align-items:center; gap:8px; }
.chat-side-head button { margin-left:auto; }
.chat-chans { flex:1; overflow:auto; padding:8px 6px; }
.chat-cat { font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--subtext); padding:12px 8px 4px; display:flex; align-items:center; }
.chat-cat button { margin-left:auto; background:none; border:0; color:var(--subtext); cursor:pointer; font-size:15px; }
.chat-ch { display:flex; align-items:center; gap:7px; padding:6px 8px; border-radius:6px; cursor:pointer; color:var(--subtext); }
.chat-ch:hover { background:color-mix(in srgb,var(--text) 7%,transparent); color:var(--text); }
.chat-ch.on { background:color-mix(in srgb,var(--text) 12%,transparent); color:var(--text); }
.chat-ch.un { color:var(--text); font-weight:700; }
.chat-ch .ic { width:18px; text-align:center; opacity:.8; }
.chat-ch .nm { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.chat-ch .bd { background:#ef4444; color:#fff; border-radius:9px; font-size:11px; padding:0 6px; }
.chat-ch .gear { opacity:0; background:none; border:0; color:inherit; cursor:pointer; }
.chat-ch:hover .gear { opacity:.7; }
.chat-ch.th { padding:3px 8px 3px 30px; font-size:13px; position:relative; }
.chat-ch.th::before { content:""; position:absolute; left:16px; top:-6px; height:18px; width:10px; border-left:2px solid var(--border); border-bottom:2px solid var(--border); border-bottom-left-radius:7px; }
.chat-forum { flex:1; overflow:auto; padding:16px 18px; display:flex; flex-direction:column; gap:10px; }
.chat-forum .fbar { display:flex; align-items:center; gap:10px; background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:8px 10px; }
.chat-forum .fbar input { flex:1; border:0; background:none; font-size:15px; outline:none; color:var(--text); }
.chat-forum .fsort { align-self:flex-start; }
.chat-post { border:1px solid var(--border); border-radius:10px; padding:12px 14px; background:var(--panel); cursor:pointer; }
.chat-post:hover { border-color:color-mix(in srgb,var(--accent) 50%,var(--border)); }
.chat-post.on { border-color:var(--accent); }
.chat-post h3 { margin:0 0 4px; font-size:16px; display:flex; align-items:center; gap:8px; }
.chat-post .new { font-size:10.5px; font-weight:800; background:#5865f2; color:#fff; border-radius:6px; padding:1px 6px; }
.chat-post .pv { color:var(--subtext); font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.chat-post .pv b { color:var(--text); }
.chat-post .mt { display:flex; align-items:center; gap:12px; margin-top:8px; font-size:12.5px; color:var(--subtext); }
.chat-post .mt .rc { background:color-mix(in srgb,var(--text) 8%,transparent); border-radius:6px; padding:1px 7px; }
.chat-search { margin-left:6px; width:170px; padding:4px 8px; border-radius:6px; border:1px solid var(--border); background:color-mix(in srgb,#000 25%,var(--panel)); color:var(--text); font-size:12.5px; transition:width .15s; }
.chat-search:focus { width:240px; outline:none; border-color:var(--accent); }
.chat-sres { padding:8px; border-radius:8px; cursor:pointer; border:1px solid transparent; }
.chat-sres:hover { background:color-mix(in srgb,var(--text) 6%,transparent); border-color:var(--border); }
.chat-sres .tx { font-size:13px; overflow:hidden; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; }
.chat-sres mark { background:color-mix(in srgb,#facc15 45%,transparent); color:inherit; border-radius:3px; }
.chat-msg.flash { background:color-mix(in srgb,#facc15 18%,transparent); transition:background .4s; }
.chat-dev .meter { height:8px; border-radius:4px; background:color-mix(in srgb,var(--text) 10%,transparent); overflow:hidden; margin-top:6px; }
.chat-dev .meter div { height:100%; width:0; background:#22c55e; transition:width .05s; }
.chat-vp { padding:2px 8px 4px 34px; display:flex; flex-direction:column; gap:2px; font-size:12.5px; color:var(--subtext); }
.chat-vp span { display:flex; align-items:center; gap:6px; }
.chat-av { width:26px; height:26px; border-radius:50%; display:inline-grid; place-items:center; font-size:12px; font-weight:800; color:#fff; flex:none; position:relative; }
.chat-av.s { width:20px; height:20px; font-size:10px; }
.chat-av.l { width:40px; height:40px; font-size:16px; }
.chat-av.xl { width:84px; height:84px; font-size:32px; }
.chat-av .st { position:absolute; right:-2px; bottom:-2px; width:10px; height:10px; border-radius:50%; border:2px solid var(--panel); background:#64748b; }
.chat-av .st.on { background:#22c55e; }
.chat-me { border-top:1px solid var(--border); padding:8px 10px; display:flex; align-items:center; gap:8px; background:color-mix(in srgb,var(--panel) 80%,#000); }
.chat-me .nm { flex:1; min-width:0; font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.chat-me button, .chat-vbox button { background:none; border:0; color:inherit; cursor:pointer; font-size:16px; padding:3px 5px; border-radius:6px; }
.chat-me button:hover, .chat-vbox button:hover { background:color-mix(in srgb,var(--text) 10%,transparent); }
.chat-vbox { border-top:1px solid var(--border); padding:8px 10px; font-size:12.5px; }
.chat-vbox b { color:#22c55e; }
.chat-main { display:flex; flex-direction:column; min-width:0; min-height:0; }
.chat-head { padding:10px 16px; border-bottom:1px solid var(--border); display:flex; align-items:center; gap:10px; min-height:48px; box-sizing:border-box; }
.chat-head .tp { color:var(--subtext); font-size:12.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0; }
.chat-head button { background:none; border:0; color:var(--subtext); cursor:pointer; font-size:17px; padding:4px 6px; border-radius:6px; }
.chat-head button:hover, .chat-head button.on { color:var(--text); background:color-mix(in srgb,var(--text) 8%,transparent); }
.chat-msgs { flex:1; overflow:auto; padding:12px 0 6px; }
.chat-msg { display:grid; grid-template-columns:56px 1fr; padding:2px 16px 2px 0; position:relative; }
.chat-msg:hover { background:color-mix(in srgb,var(--text) 4%,transparent); }
.chat-msg.first { margin-top:12px; }
.chat-msg .g { display:flex; justify-content:center; padding-top:2px; }
.chat-msg .tm { font-size:10.5px; color:var(--subtext); opacity:0; padding-top:4px; }
.chat-msg:hover .tm { opacity:1; }
.chat-msg .au { font-weight:700; margin-right:6px; }
.chat-msg .ts { font-size:11px; color:var(--subtext); }
.chat-msg .tx { white-space:pre-wrap; word-break:break-word; line-height:1.45; }
.chat-msg .tx code { background:color-mix(in srgb,var(--text) 10%,transparent); padding:1px 4px; border-radius:4px; font-size:12.5px; }
.chat-msg .tx pre { background:color-mix(in srgb,#000 30%,var(--panel)); padding:8px 10px; border-radius:6px; overflow:auto; margin:4px 0; }
.chat-msg .tx .mn { background:color-mix(in srgb,var(--accent) 22%,transparent); color:var(--accent); border-radius:4px; padding:0 3px; font-weight:600; }
.chat-msg.me-mentioned { background:color-mix(in srgb,#f59e0b 9%,transparent); box-shadow:inset 3px 0 0 #f59e0b; }
.chat-msg .del { color:var(--subtext); font-style:italic; }
.chat-msg .rp { font-size:12px; color:var(--subtext); margin-bottom:2px; cursor:pointer; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.chat-msg .rx { display:flex; gap:4px; flex-wrap:wrap; margin-top:4px; }
.chat-msg .rx button { border:1px solid var(--border); background:var(--panel-2,var(--panel)); color:inherit; border-radius:8px; padding:1px 7px; cursor:pointer; font-size:12.5px; }
.chat-msg .rx button.mine { border-color:var(--accent); background:color-mix(in srgb,var(--accent) 16%,transparent); }
.chat-msg .th { margin-top:4px; display:inline-flex; gap:8px; align-items:center; border:1px solid var(--border); border-radius:8px; padding:4px 10px; cursor:pointer; font-size:12.5px; }
.chat-msg .tools { position:absolute; right:16px; top:-14px; display:none; background:var(--panel); border:1px solid var(--border); border-radius:8px; box-shadow:0 4px 14px rgba(0,0,0,.3); }
.chat-msg:hover .tools { display:flex; }
.chat-msg .tools button { background:none; border:0; cursor:pointer; padding:5px 7px; color:inherit; font-size:14px; }
.chat-msg .tools button:hover { background:color-mix(in srgb,var(--text) 10%,transparent); }
.chat-files { display:flex; flex-direction:column; gap:6px; margin-top:4px; }
.chat-files img { max-width:360px; max-height:280px; border-radius:8px; cursor:zoom-in; display:block; }
.chat-file { display:inline-flex; align-items:center; gap:8px; border:1px solid var(--border); border-radius:8px; padding:8px 12px; background:var(--panel-2,var(--panel)); width:fit-content; cursor:pointer; }
.chat-sys { text-align:center; font-size:12px; color:var(--subtext); padding:8px; }
.chat-typing { height:20px; font-size:12px; color:var(--subtext); padding:0 16px; }
.chat-comp { margin:0 16px 4px; background:var(--panel-2,var(--panel)); border:1px solid var(--border); border-radius:10px; }
.chat-comp .bar { display:flex; align-items:flex-end; gap:6px; padding:6px 8px; }
.chat-comp textarea { flex:1; resize:none; border:0; background:transparent; color:inherit; font:inherit; max-height:200px; min-height:22px; padding:6px 4px; outline:none; }
.chat-comp button { background:none; border:0; color:var(--subtext); cursor:pointer; font-size:18px; padding:4px 6px; }
.chat-comp .ctx { display:flex; align-items:center; gap:8px; padding:6px 12px; border-bottom:1px solid var(--border); font-size:12.5px; color:var(--subtext); }
.chat-comp .ctx button { font-size:13px; margin-left:auto; }
.chat-comp .att { display:flex; gap:6px; flex-wrap:wrap; padding:6px 10px 0; }
.chat-comp .att span { border:1px solid var(--border); border-radius:6px; padding:2px 8px; font-size:12px; }
.chat-right { width:240px; border-left:1px solid var(--border); background:var(--panel); overflow:auto; display:flex; flex-direction:column; min-height:0; }
.chat-right.wide { width:380px; }
.chat-right h4 { margin:0; font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--subtext); padding:14px 14px 6px; }
.chat-mem { display:flex; align-items:center; gap:9px; padding:5px 14px; }
.chat-mem.off { opacity:.45; }
.chat-mem small { color:var(--subtext); font-size:11px; }
.chat-voice { flex:1; display:flex; flex-direction:column; min-height:0; background:#000a; }
.chat-tiles { flex:1; display:grid; gap:10px; padding:14px; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); align-content:center; overflow:auto; }
.chat-tile { position:relative; background:var(--panel); border-radius:12px; aspect-ratio:16/9; display:grid; place-items:center; overflow:hidden; border:2px solid transparent; }
.chat-tile.talk { border-color:#22c55e; }
.chat-tile video { width:100%; height:100%; object-fit:contain; background:#000; }
.chat-tile { cursor:pointer; }
.chat-tile .tb { position:absolute; right:8px; top:8px; display:flex; gap:4px; opacity:0; transition:opacity .15s; }
.chat-tile:hover .tb, .chat-tile.spot-on .tb { opacity:1; }
.chat-tile .tb button { background:#000b; color:#fff; border:0; border-radius:6px; width:30px; height:28px; cursor:pointer; font-size:14px; }
.chat-tile .tb button:hover { background:var(--accent); color:#051b17; }
.chat-tiles.spot { display:flex; flex-direction:column; align-content:stretch; padding:10px; gap:8px; }
.chat-tiles.spot .chat-big { flex:1; min-height:0; display:flex; }
.chat-tiles.spot .chat-big .chat-tile { aspect-ratio:auto; width:100%; height:100%; border-radius:10px; }
.chat-tiles.spot .chat-strip { display:flex; gap:8px; height:110px; flex:0 0 110px; overflow-x:auto; justify-content:center; }
.chat-tiles.spot .chat-strip .chat-tile { height:100%; flex:0 0 auto; }
.chat-fs { position:fixed; inset:0; z-index:99990; background:#000; }
.chat-fs .chat-tiles { padding:8px; }
.chat-fs .chat-ctrl { background:#000c; }
.chat-tile .lb { position:absolute; left:8px; bottom:8px; background:#000a; color:#fff; border-radius:6px; padding:2px 8px; font-size:12px; display:flex; gap:6px; align-items:center; }
.chat-ctrl { display:flex; justify-content:center; gap:10px; padding:12px; }
.chat-ctrl button { width:48px; height:48px; border-radius:50%; border:0; cursor:pointer; font-size:19px; background:var(--panel-2,var(--panel)); color:var(--text); }
.chat-ctrl button.off { background:#ef4444; color:#fff; }
.chat-ctrl button.on { background:var(--accent); color:#051b17; }
.chat-ctrl button.lv { background:#ef4444; color:#fff; width:64px; border-radius:24px; }
.chat-stage { padding:16px; overflow:auto; flex:1; }
.chat-stage h5 { margin:12px 0 8px; font-size:12px; text-transform:uppercase; color:var(--subtext); letter-spacing:.06em; }
.chat-stage .grid { display:flex; flex-wrap:wrap; gap:14px; }
.chat-stage .p { display:flex; flex-direction:column; align-items:center; gap:6px; width:110px; text-align:center; font-size:12.5px; }
.chat-stage .p .act { display:flex; gap:4px; }
.chat-empty { flex:1; display:grid; place-items:center; color:var(--subtext); text-align:center; padding:30px; }
.chat-ring { position:fixed; right:18px; bottom:70px; z-index:9800; display:flex; align-items:center; gap:10px; min-width:300px; padding:12px 14px; border-radius:12px; background:var(--panel); border:1px solid var(--accent); box-shadow:0 10px 30px rgba(0,0,0,.4); animation:chat-pulse 1.2s infinite; }
.chat-ring-ic { font-size:26px; }
@keyframes chat-pulse { 50% { box-shadow:0 0 0 6px color-mix(in srgb,var(--accent) 25%,transparent), 0 10px 30px rgba(0,0,0,.4); } }
.chat-voicebar { position:fixed; right:18px; bottom:70px; z-index:9700; display:flex; align-items:center; gap:8px; padding:8px 12px; border-radius:12px; background:var(--panel); border:1px solid var(--border); box-shadow:0 8px 24px rgba(0,0,0,.35); }
.chat-dot { width:9px; height:9px; border-radius:50%; background:#22c55e; }
`;

const COLORS = ["#5865f2", "#3ba55c", "#faa61a", "#ed4245", "#eb459e", "#00a8fc", "#9b59b6", "#1abc9c"];
const colorOf = (id) => COLORS[[...String(id || "")].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];

function fmtTime(ts) {
  const d = new Date(ts * 1000);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString() + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function renderChat(body, win) {
  // The window manager re-renders an already open window into the SAME body
  // (e.g. opening the chat from a notification). The previous instance must stop
  // first - otherwise both react to every event and each message appears twice.
  try { body.__chatCleanup?.(); } catch (e) { console.warn("[chat] cleanup", e); }
  if (!document.getElementById("chat-css")) {
    const st = document.createElement("style");
    st.id = "chat-css"; st.textContent = CSS;
    document.head.appendChild(st);
  }
  body.innerHTML = `<div class="chat-app">
    <nav class="chat-rail" data-rail></nav>
    <aside class="chat-side"><div class="chat-side-head" data-shead></div><div class="chat-chans" data-chans></div>
      <div data-vbox></div><div class="chat-me" data-me></div></aside>
    <main class="chat-main" data-main><div class="chat-empty">…</div></main>
    <aside class="chat-right" data-right hidden></aside>
  </div>`;
  const $ = (s) => body.querySelector(s);
  const S = {
    st: null,            // /state
    server: null,        // /servers/{id} for the selected server (null = DMs)
    view: "home",        // "home" or server id
    channel: null,       // selected channel object
    thread: null,        // open thread (right pane)
    threadRoot: null,    // starter message of the open thread
    forum: { q: "", sort: "activity", list: null },
    spot: null,          // "uid:cam|screen" - enlarged tile in a call
    fs: null,            // full-screen call element
    msgs: [], threadMsgs: [],
    right: "members",    // members | thread | threads | null
    reply: null, edit: null, files: [],
    typing: {},          // channel -> {uid: ts}
    voiceMap: {},        // channel -> participants
  };
  const me = () => S.st?.me;
  const user = (id) => S.st?.users?.find((u) => u.id === id);
  const uname = (id) => user(id)?.name || "Unknown";
  const isOn = (id) => (S.st?.online || []).includes(id);
  const av = (id, cls = "") => {
    const n = uname(id);
    return `<span class="chat-av ${cls}" style="background:${colorOf(id)}" title="${esc(n)}">${esc(n.slice(0, 1).toUpperCase())}<i class="st ${isOn(id) ? "on" : ""}"></i></span>`;
  };
  const canManage = () => S.server && ["owner", "admin"].includes(S.server.role);
  const dmName = (c) => c.name || c.members.filter((m) => m !== me()).map(uname).join(", ") || "Just me";

  // ================================================================ loading
  async function loadState() {
    S.st = await api("/state");
    for (const [cid, p] of Object.entries(S.st.voice || {})) S.voiceMap[cid] = p;
  }
  async function loadServer(id) {
    S.server = await api(`/servers/${encodeURIComponent(id)}`);
    for (const [cid, p] of Object.entries(S.server.voice || {})) S.voiceMap[cid] = p;
  }

  async function select(view, channelId) {
    S.view = view;
    S.thread = null;
    if (S.right === "thread" || S.right === "threads") S.right = "members";
    if (view === "home") S.server = null; else await loadServer(view);
    const list = view === "home" ? S.st.dms : S.server.channels;
    S.channel = list.find((c) => c.id === channelId) || (view === "home" ? null : list.find((c) => c.kind === "text") || list[0]) || null;
    drawRail(); drawSide(); await openChannel();
  }

  async function openChannel() {
    S.reply = null; S.edit = null; S.files = [];
    window.__rmmChatView = S.channel ? { channel: S.channel.id } : null;
    drawSide();
    const c = S.channel;
    if (!c) { drawHomeMain(); drawRight(); return; }
    if (c.kind === "voice" || c.kind === "stage") { drawVoiceMain(); drawRight(); return; }
    if (c.kind === "forum") { S.forum.list = null; drawForumMain(); drawRight(); markRead(c.id); return; }
    $("[data-main]").innerHTML = `<div class="chat-empty">…</div>`;
    try {
      const r = await api(`/channels/${encodeURIComponent(c.id)}/messages`);
      if (S.channel?.id !== c.id) return;
      S.msgs = r.messages;
    } catch (e) { $("[data-main]").innerHTML = `<div class="chat-empty">${esc(e.message)}</div>`; return; }
    drawTextMain();
    drawRight();
    markRead(c.id);
  }

  function markRead(target) {
    api("/read", { method: "POST", body: { target } }).then(() => window.dispatchEvent(new CustomEvent("rmm:chat-read", { detail: { target } }))).catch(() => {});
    if (S.st.dm_unread) delete S.st.dm_unread[target];
    if (S.server?.unread) delete S.server.unread[target];
    drawSide(); drawRail();
  }

  // ================================================================ rail
  function drawRail() {
    const dmUn = Object.values(S.st.dm_unread || {}).reduce((a, x) => a + x.unread, 0);
    $("[data-rail]").innerHTML = `
      <button class="sv ${S.view === "home" ? "on" : ""}" data-sv="home" title="Direct messages">💬${dmUn ? `<span class="bd">${dmUn}</span>` : ""}</button>
      <hr>
      ${S.st.servers.map((s) => {
        const u = S.st.server_unread?.[s.id] || {};
        return `<button class="sv ${S.view === s.id ? "on" : ""}" data-sv="${esc(s.id)}" title="${esc(s.name)}">
          ${u.unread && S.view !== s.id ? `<span class="dot"></span>` : ""}${esc(s.icon || s.name.slice(0, 2).toUpperCase())}${u.mentions ? `<span class="bd">${u.mentions}</span>` : ""}</button>`;
      }).join("")}
      <button class="sv" data-newsv title="Create a server" style="color:#22c55e;font-size:22px">＋</button>`;
    $("[data-rail]").querySelectorAll("[data-sv]").forEach((b) => b.onclick = () => select(b.dataset.sv));
    $("[data-rail]").querySelector("[data-newsv]").onclick = createServer;
  }

  // ================================================================ sidebar
  function voiceList(cid) {
    const p = S.voiceMap[cid] || [];
    if (!p.length) return "";
    return `<div class="chat-vp">${p.map((x) => `<span>${av(x.user, "s")} ${esc(uname(x.user))}
      ${x.muted ? "🔇" : ""}${x.video ? "📷" : ""}${x.screen ? "🖥" : ""}${x.hand ? "✋" : ""}</span>`).join("")}</div>`;
  }

  function drawSide() {
    const head = $("[data-shead]"), list = $("[data-chans]");
    if (S.view === "home") {
      head.innerHTML = `<span>Direct messages</span><button class="btn btn-sm" data-newdm title="New conversation">＋</button>`;
      head.querySelector("[data-newdm]").onclick = newDm;
      list.innerHTML = (S.st.dms || []).map((c) => {
        const un = S.st.dm_unread?.[c.id]?.unread;
        const other = c.members.find((m) => m !== me()) || me();
        return `<div class="chat-ch ${S.channel?.id === c.id ? "on" : ""} ${un ? "un" : ""}" data-ch="${esc(c.id)}">
          ${c.kind === "dm" ? av(other) : `<span class="chat-av" style="background:#4b5563">👥</span>`}
          <span class="nm">${esc(dmName(c))}</span>${(S.voiceMap[c.id] || []).length ? "🔊" : ""}${un ? `<span class="bd">${un}</span>` : ""}
          <button class="gear" data-closedm="${esc(c.id)}" title="${c.kind === "group" ? "Close or leave group" : "Close conversation"}">✕</button></div>`;
      }).join("") || `<div style="padding:14px;color:var(--subtext);font-size:13px">No conversations yet. Start one with ＋.</div>`;
    } else {
      const srv = S.server.server;
      head.innerHTML = `<span>${esc(srv.icon || "")} ${esc(srv.name)}</span><button class="btn btn-sm" data-srvset title="Server settings">⚙</button>`;
      head.querySelector("[data-srvset]").onclick = serverSettings;
      const cats = [];
      for (const c of S.server.channels) { const k = c.category || ""; if (!cats.includes(k)) cats.push(k); }
      list.innerHTML = cats.map((cat) => `
        ${cat ? `<div class="chat-cat"><span>${esc(cat)}</span>${canManage() ? `<button data-addch="${esc(cat)}" title="Create channel">＋</button>` : ""}</div>` : ""}
        ${S.server.channels.filter((c) => (c.category || "") === cat).map((c) => {
          const un = S.server.unread?.[c.id];
          const ic = c.kind === "voice" ? "🔊" : c.kind === "stage" ? "🎙" : c.kind === "forum" ? "🗨" : "#";
          const ths = c.kind === "text" ? (S.server.threads?.[c.id] || []) : [];
          return `<div class="chat-ch ${S.channel?.id === c.id ? "on" : ""} ${un ? "un" : ""}" data-ch="${esc(c.id)}">
            <span class="ic">${ic}</span><span class="nm">${esc(c.name)}</span>
            ${un?.mentions ? `<span class="bd">${un.mentions}</span>` : ""}
            ${canManage() ? `<button class="gear" data-edch="${esc(c.id)}" title="Edit channel">⚙</button>` : ""}</div>
            ${c.kind === "voice" || c.kind === "stage" ? voiceList(c.id) : ""}
            ${ths.map((t) => `<div class="chat-ch th ${S.thread?.id === t.id ? "on" : ""} ${t.unread || t.new ? "un" : ""}" data-thch="${esc(c.id)}" data-th="${esc(t.id)}" title="${esc(t.name)}">
              <span class="nm">${esc(t.name)}</span>${t.unread ? `<span class="bd">${t.unread}</span>` : ""}</div>`).join("")}`;
        }).join("")}`).join("") + (canManage() && !cats.length ? `<div class="chat-cat"><button data-addch="">＋ Create channel</button></div>` : "");
      list.querySelectorAll("[data-addch]").forEach((b) => b.onclick = (e) => { e.stopPropagation(); addChannel(b.dataset.addch); });
      list.querySelectorAll("[data-edch]").forEach((b) => b.onclick = (e) => { e.stopPropagation(); editChannel(b.dataset.edch); });
    }
    list.querySelectorAll("[data-closedm]").forEach((b) => b.onclick = (e) => { e.stopPropagation(); closeDm(b.dataset.closedm); });
    list.querySelectorAll("[data-thch]").forEach((el) => el.onclick = async () => {
      const c = S.server.channels.find((x) => x.id === el.dataset.thch);
      if (S.channel?.id !== c.id) { S.channel = c; await openChannel(); }
      openThread(el.dataset.th);
    });
    list.querySelectorAll("[data-ch]").forEach((el) => el.onclick = () => {
      const pool = S.view === "home" ? S.st.dms : S.server.channels;
      S.channel = pool.find((c) => c.id === el.dataset.ch);
      S.thread = null; if (S.right === "thread") S.right = "members";
      openChannel();
    });
    drawVoiceBox(); drawMe();
  }

  function drawVoiceBox() {
    const box = $("[data-vbox]");
    if (!voice.channel) { box.innerHTML = ""; return; }
    const c = voice.channel;
    box.innerHTML = `<div class="chat-vbox"><div style="display:flex;align-items:center;gap:6px">
        <div style="flex:1;min-width:0"><b>● Voice connected</b><div style="color:var(--subtext);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
          ${esc(c.kind === "dm" || c.kind === "group" ? "Call" : c.name)}</div></div>
        <button data-vo title="Show">↗</button><button data-vl title="Leave" style="color:#ef4444">✕</button></div>
      ${voice.error ? `<div style="color:#f59e0b;margin-top:4px">${esc(voice.error)}</div>` : ""}</div>`;
    box.querySelector("[data-vl]").onclick = () => voice.leave();
    box.querySelector("[data-vo]").onclick = () => jumpTo(c.id);
  }

  function drawMe() {
    if (!S.st) return;
    $("[data-me]").innerHTML = `${av(me())}<span class="nm">${esc(uname(me()))}</span>
      <button data-mm title="Microphone">${voice.muted ? "🔇" : "🎙"}</button>
      <button data-dd title="Sound">${voice.deaf ? "🔕" : "🎧"}</button>
      <button data-dev title="Voice &amp; video settings">⚙</button>`;
    $("[data-me] [data-dev]").onclick = deviceSettings;
    $("[data-me] [data-mm]").onclick = () => voice.toggleMute();
    $("[data-me] [data-dd]").onclick = () => voice.toggleDeaf();
  }

  async function jumpTo(channelId) {
    if ((S.st.dms || []).some((d) => d.id === channelId)) { await select("home", channelId); return true; }
    for (const s of S.st.servers) {
      const srv = await api(`/servers/${encodeURIComponent(s.id)}`).catch(() => null);
      if (srv?.channels.some((c) => c.id === channelId)) { await select(s.id, channelId); return true; }
    }
    return false;
  }

  // ================================================================ text channel
  function renderText(t) {
    const blocks = [], keep = (x) => { blocks.push(x); return `\u0000${blocks.length - 1}\u0000`; };
    // Code and links first: nothing inside of them is formatted (addresses often contain _ * ~ @).
    let h = esc(t || "").replace(/```([\s\S]*?)```/g, (_, c) => keep(`<pre>${c.replace(/^\n/, "")}</pre>`))
      .replace(/`([^`\n]+)`/g, (_, c) => keep(`<code>${c}</code>`));
    h = linkifyHtml(h).replace(/<a [^>]*>.*?<\/a>/g, keep);
    h = h.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<i>$2</i>")
      .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
      .replace(/@([\w.\-]+)/g, (m, n) => {
        const u = (S.st.users || []).find((x) => x.username.toLowerCase() === n.toLowerCase());
        return u || ["everyone", "here"].includes(n.toLowerCase()) ? `<span class="mn">@${u ? esc(u.name) : n}</span>` : m;
      });
    return h.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[+i]);
  }

  function msgHtml(m, prev, inThread) {
    if (m.system) return `<div class="chat-sys">${esc(m.text)}</div>`;
    const grouped = prev && !prev.system && prev.author_id === m.author_id && m.created_at - prev.created_at < 300 && !m.reply_to;
    const mine = m.author_id === me();
    const mentioned = (m.mentions || []).includes(me()) || (m.mentions || []).includes("@everyone");
    const rep = m.reply_to ? (inThread ? S.threadMsgs : S.msgs).find((x) => x.id === m.reply_to) : null;
    const files = (m.files || []).map((f) => f.mime.startsWith("image/")
      ? `<img data-img="${esc(f.id)}" alt="${esc(f.name)}">`
      : `<span class="chat-file" data-file="${esc(f.id)}" data-name="${esc(f.name)}">📎 ${esc(f.name)} <small style="color:var(--subtext)">${Math.max(1, Math.round(f.size / 1024))} KB</small></span>`).join("");
    const rx = Object.entries(m.reactions || {}).map(([e, us]) =>
      `<button class="${us.includes(me()) ? "mine" : ""}" data-react="${esc(e)}" title="${esc(us.map(uname).join(", "))}">${esc(e)} ${us.length}</button>`).join("");
    return `<div class="chat-msg ${grouped ? "" : "first"} ${mentioned ? "me-mentioned" : ""}" data-msg="${esc(m.id)}">
      <div class="g">${grouped ? `<span class="tm">${esc(new Date(m.created_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</span>` : av(m.author_id, "l")}</div>
      <div style="min-width:0">
        ${rep ? `<div class="rp" data-goto="${esc(rep.id)}">↪ <b>${esc(uname(rep.author_id))}</b> ${esc((rep.text || "📎").slice(0, 80))}</div>` : ""}
        ${grouped ? "" : `<div><span class="au" style="color:${colorOf(m.author_id)}">${esc(uname(m.author_id))}</span><span class="ts">${esc(fmtTime(m.created_at))}</span></div>`}
        ${m.deleted ? `<div class="del">Message deleted</div>` : `<div class="tx">${renderText(m.text)}${m.edited_at ? ` <small style="color:var(--subtext)">(edited)</small>` : ""}</div>`}
        ${files ? `<div class="chat-files">${files}</div>` : ""}
        ${rx ? `<div class="rx">${rx}</div>` : ""}
        ${m.thread && !inThread ? `<div class="th" data-openth="${esc(m.thread.id)}">🧵 <b>${esc(m.thread.name)}</b> <span style="color:var(--subtext)">${m.thread.count} replies</span></div>` : ""}
      </div>
      ${m.deleted ? "" : `<div class="tools">
        <button data-addreact title="Add reaction">😀</button>
        <button data-reply title="Reply">↩</button>
        ${!inThread && !m.thread && S.channel?.kind === "text" ? `<button data-mkth title="Create thread">🧵</button>` : ""}
        ${mine ? `<button data-edit title="Edit">✎</button>` : ""}
        ${mine || canManage() ? `<button data-del title="Delete">🗑</button>` : ""}</div>`}
    </div>`;
  }

  function msgsHtml(list, inThread) {
    return list.map((m, i) => msgHtml(m, list[i - 1], inThread)).join("") ||
      `<div class="chat-sys" style="padding:40px">${inThread ? "No replies yet." : "This is the beginning of the conversation. Say hello! 👋"}</div>`;
  }

  function bindMsgs(root, inThread) {
    const els = root.matches?.("[data-msg]") ? [root] : [...root.querySelectorAll("[data-msg]")];
    const all = (sel) => els.flatMap((e) => [...e.querySelectorAll(sel)]);
    all("[data-img]").forEach(async (img) => {
      try { img.src = await fileUrl(img.dataset.img); img.onclick = () => window.open(img.src, "_blank"); } catch { img.alt = "⚠ " + img.alt; }
    });
    all("[data-file]").forEach((el) => el.onclick = async () => {
      try { const u = await fileUrl(el.dataset.file); const a = document.createElement("a"); a.href = u; a.download = el.dataset.name; a.click(); }
      catch (e) { window.notify?.(e.message, "error"); }
    });
    els.forEach((el) => {
      const id = el.dataset.msg;
      const pool = inThread ? S.threadMsgs : S.msgs;
      const m = pool.find((x) => x.id === id);
      el.querySelectorAll("[data-react]").forEach((b) => b.onclick = () => react(id, b.dataset.react));
      el.querySelector("[data-addreact]")?.addEventListener("click", (e) => pickEmoji(e.currentTarget, (em) => react(id, em)));
      el.querySelector("[data-reply]")?.addEventListener("click", () => { S.reply = { id, inThread }; S.edit = null; drawComposer(inThread); });
      el.querySelector("[data-edit]")?.addEventListener("click", () => { S.edit = { id, inThread }; S.reply = null; drawComposer(inThread, m.text); });
      el.querySelector("[data-del]")?.addEventListener("click", async () => {
        if (!(await uiConfirm("Delete this message?", { okText: "Delete", danger: true }))) return;
        api(`/messages/${id}`, { method: "DELETE" }).catch((e) => window.notify?.(e.message, "error"));
      });
      el.querySelector("[data-mkth]")?.addEventListener("click", async () => {
        const name = await uiPrompt("Name of the thread", { value: (m.text || "").slice(0, 40) });
        if (name === null) return;
        try { const th = await api(`/messages/${id}/thread`, { method: "POST", body: { name } }); openThread(th.id); }
        catch (e) { window.notify?.(e.message, "error"); }
      });
      el.querySelector("[data-openth]")?.addEventListener("click", (e) => openThread(e.currentTarget.dataset.openth));
      el.querySelector("[data-goto]")?.addEventListener("click", (e) => root.querySelector(`[data-msg="${e.currentTarget.dataset.goto}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" }));
    });
  }

  function pickEmoji(anchor, cb) {
    document.querySelector(".chat-emoji")?.remove();
    const p = document.createElement("div");
    p.className = "chat-emoji";
    const r = anchor.getBoundingClientRect();
    p.style.cssText = `position:fixed;z-index:9900;left:${Math.max(8, r.left - 150)}px;top:${r.bottom + 4}px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:6px;display:grid;grid-template-columns:repeat(5,34px);gap:2px;box-shadow:0 8px 24px rgba(0,0,0,.35)`;
    p.innerHTML = EMOJI.map((e) => `<button style="background:none;border:0;font-size:20px;cursor:pointer;border-radius:6px">${e}</button>`).join("");
    document.body.appendChild(p);
    p.querySelectorAll("button").forEach((b) => b.onclick = () => { p.remove(); cb(b.textContent); });
    setTimeout(() => document.addEventListener("click", function off(e) { if (!p.contains(e.target)) { p.remove(); document.removeEventListener("click", off); } }), 0);
  }

  const react = (id, emoji) => api(`/messages/${id}/react`, { method: "POST", body: { emoji } }).catch((e) => window.notify?.(e.message, "error"));

  function drawTextMain() {
    const c = S.channel;
    const title = c.server_id ? `# ${esc(c.name)}` : (c.kind === "dm" ? `@ ${esc(dmName(c))}` : `👥 ${esc(dmName(c))}`);
    const callable = !c.server_id;
    $("[data-main]").innerHTML = `
      <div class="chat-head"><b>${title}</b><span class="tp">${esc(c.topic || "")}</span>
        ${callable ? `<button data-call title="Start voice call">📞</button><button data-vcall title="Start video call">📹</button>` : ""}
        ${c.server_id ? `<button data-threads class="${S.right === "threads" ? "on" : ""}" title="Threads">🧵</button>` : ""}
        <button data-members class="${S.right === "members" ? "on" : ""}" title="Member list">👥</button>
        <input data-msearch class="chat-search" placeholder="${esc(c.server_id ? "Search " + (S.server?.server.name || "") : "Search")}" value="${esc(S.search?.q || "")}"></div>
      ${callable && (S.voiceMap[c.id] || []).length && voice.channel?.id !== c.id ? `<div class="chat-sys" style="background:color-mix(in srgb,#22c55e 12%,transparent)">🔊 A call is running in this conversation. <button class="btn btn-sm" data-call>Join</button></div>` : ""}
      ${voice.channel?.id === c.id ? `<div data-callpane style="height:44%;min-height:220px;display:flex"></div>` : ""}
      <div class="chat-msgs" data-msgs>${msgsHtml(S.msgs, false)}</div>
      <div class="chat-typing" data-typing></div>
      <div data-comp></div>`;
    const box = $("[data-msgs]");
    bindMsgs(box, false);
    box.scrollTop = box.scrollHeight;
    box.addEventListener("scroll", async () => {
      if (box.scrollTop > 40 || box._loading || !S.msgs.length || box._end) return;
      box._loading = true;
      try {
        const r = await api(`/channels/${encodeURIComponent(c.id)}/messages?before=${S.msgs[0].created_at}`);
        if (!r.messages.length) box._end = true;
        const h0 = box.scrollHeight;
        S.msgs = [...r.messages, ...S.msgs];
        box.innerHTML = msgsHtml(S.msgs, false);
        bindMsgs(box, false);
        box.scrollTop = box.scrollHeight - h0;
      } finally { box._loading = false; }
    });
    $("[data-main]").querySelectorAll("[data-call]").forEach((b) => b.onclick = () => joinVoice(c));
    $("[data-main] [data-vcall]")?.addEventListener("click", async () => { await joinVoice(c); if (!voice.local.cam) voice.toggleCamera(); });
    $("[data-main] [data-members]").onclick = () => { S.right = S.right === "members" ? null : "members"; drawTextMain(); drawRight(); };
    bindSearch($("[data-main] [data-msearch]"));
    $("[data-main] [data-threads]")?.addEventListener("click", () => { S.right = S.right === "threads" ? null : "threads"; drawTextMain(); drawRight(); });
    if (voice.channel?.id === c.id) drawTiles($("[data-callpane]"));
    drawComposer(false);
    drawTyping();
  }

  function drawComposer(inThread, preset) {
    const host = inThread ? $("[data-right] [data-comp]") : $("[data-main] [data-comp]");
    if (!host) return;
    const c = S.channel;
    const ctxLine = S.reply && S.reply.inThread === inThread
      ? `<div class="ctx">↪ Replying to <b>${esc(uname((inThread ? S.threadMsgs : S.msgs).find((m) => m.id === S.reply.id)?.author_id))}</b><button data-cx>✕</button></div>`
      : S.edit && S.edit.inThread === inThread ? `<div class="ctx">✎ Editing message (Esc to cancel)<button data-cx>✕</button></div>` : "";
    // The name must not run through autotrans (a member called "CG Test" became
    // "CG Testen"): translate only the fixed part, mark the textarea no-i18n.
    const [pre, nm] = inThread ? ["Message in", S.thread?.name || "Thread"] : c.server_id ? ["Message in", "#" + c.name] : ["Message to", dmName(c)];
    const where = `${translateText(pre) || pre} ${nm}`;
    host.innerHTML = `<div class="chat-comp">${ctxLine}
      ${S.files.length && !inThread ? `<div class="att">${S.files.map((f) => `<span>📎 ${esc(f.name)}</span>`).join("")}</div>` : ""}
      <div class="bar">
        ${inThread ? "" : `<button data-attach title="Add file">＋</button><input type="file" data-fileinp multiple hidden>`}
        <textarea rows="1" data-no-i18n placeholder="${esc(where)}"></textarea>
        <button data-emo title="Emoji">😀</button>
        <button data-link title="Insert link (web page, device or open window)">🔗</button>
        <button data-send title="Send (Enter)">➤</button></div></div>`;
    const ta = host.querySelector("textarea");
    if (preset != null) ta.value = preset;
    const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(200, ta.scrollHeight) + "px"; };
    grow();
    let lastTyping = 0;
    ta.addEventListener("input", () => {
      grow();
      if (Date.now() - lastTyping > 3000) {
        lastTyping = Date.now();
        import("/js/app/socket.js").then((m) => m.dashboardSocket.emit("chat:typing", { channel: c.id, thread: inThread ? S.thread?.id : null }));
      }
    });
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
      if (e.key === "Escape" && (S.reply || S.edit)) { S.reply = null; S.edit = null; drawComposer(inThread); }
      if (e.key === "ArrowUp" && !ta.value) {
        const pool = inThread ? S.threadMsgs : S.msgs;
        const last = [...pool].reverse().find((m) => m.author_id === me() && !m.deleted);
        if (last) { e.preventDefault(); S.edit = { id: last.id, inThread }; drawComposer(inThread, last.text); }
      }
    });
    host.querySelector("[data-cx]")?.addEventListener("click", () => { S.reply = null; S.edit = null; drawComposer(inThread); });
    host.querySelector("[data-emo]").onclick = (e) => pickEmoji(e.currentTarget, (em) => { ta.value += em; ta.focus(); });
    const inp = host.querySelector("[data-fileinp]");
    host.querySelector("[data-attach]")?.addEventListener("click", () => inp.click());
    inp?.addEventListener("change", async () => {
      for (const f of inp.files) {
        const fd = new FormData(); fd.append("file", f);
        try { S.files.push(await api(`/channels/${encodeURIComponent(c.id)}/upload`, { method: "POST", body: fd })); }
        catch (e) { window.notify?.(`${f.name}: ${e.message}`, "error"); }
      }
      drawComposer(false, ta.value);
    });
    host.querySelector("[data-send]").onclick = send;
    host.querySelector("[data-link]").onclick = async () => {
      const u = await pickLink();
      if (!u) return;
      const ta = host.querySelector("textarea"), at = ta.selectionStart;
      ta.setRangeText(`${at && !/\s$/.test(ta.value.slice(0, at)) ? " " : ""}${u} `, at, ta.selectionEnd, "end");
      ta.dispatchEvent(new Event("input", { bubbles: true })); ta.focus();
    };
    async function send() {
      const text = ta.value.trim();
      try {
        if (S.edit && S.edit.inThread === inThread) {
          await api(`/messages/${S.edit.id}`, { method: "PATCH", body: { text } });
          S.edit = null;
        } else {
          if (!text && !S.files.length) return;
          await api(`/channels/${encodeURIComponent(c.id)}/messages`, { method: "POST", body: {
            text, reply_to: S.reply && S.reply.inThread === inThread ? S.reply.id : null,
            thread: inThread ? S.thread?.id : null, files: inThread ? [] : S.files } });
          S.reply = null;
          if (!inThread) S.files = [];
        }
        drawComposer(inThread);
        (inThread ? $("[data-right] [data-comp] textarea") : $("[data-main] [data-comp] textarea"))?.focus();
      } catch (e) { window.notify?.(e.message, "error"); }
    }
    setTimeout(() => ta.focus(), 30);
  }

  function drawTyping() {
    const el = $("[data-typing]");
    if (!el || !S.channel) return;
    const now = Date.now();
    const who = Object.entries(S.typing[S.channel.id] || {}).filter(([, t]) => now - t < 5000).map(([u]) => uname(u));
    el.textContent = who.length ? `${who.join(", ")} ${who.length === 1 ? "is" : "are"} typing …` : "";
  }

  // ================================================================ threads (right)
  async function openThread(tid) {
    try {
      const r = await api(`/channels/${encodeURIComponent(S.channel.id)}/messages?thread=${encodeURIComponent(tid)}`);
      S.thread = r.thread; S.threadRoot = r.root || null; S.right = "thread";
      S.threadMsgs = r.root ? [{ ...r.root, _root: true }, ...r.messages] : r.messages;
      drawRight();
      markRead(tid);
      for (const list of Object.values(S.server?.threads || {})) { const t = list.find((x) => x.id === tid); if (t) { t.unread = 0; t.new = false; } }
      const ft = S.forum.list?.find((x) => x.id === tid); if (ft) { ft.unread = 0; ft.new = false; }
      drawSide();
      if (S.channel?.kind === "forum") drawForumList();
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  async function drawRight() {
    const r = $("[data-right]");
    const c = S.channel;
    if (!S.right || !c) { r.hidden = true; return; }
    r.hidden = false;
    r.classList.toggle("wide", ["thread", "threads", "search"].includes(S.right));
    if (S.right === "thread" && S.thread) {
      const forum = c.kind === "forum";
      const root = S.threadMsgs[0]?._root ? S.threadMsgs[0] : null;
      const replies = root ? S.threadMsgs.length - 1 : S.threadMsgs.length;
      r.innerHTML = `<div class="chat-head"><b>${forum ? "🗨" : "🧵"} ${esc(S.thread.name)}</b><span class="tp"></span><button data-closeth title="Close">✕</button></div>
        <div class="chat-msgs" data-tmsgs>${root ? msgHtml(root, null, true) + `<div class="chat-sys" style="border-top:1px solid var(--border);margin:6px 0">${replies} ${replies === 1 ? "reply" : "replies"}</div>` : ""}${
          (root ? S.threadMsgs.slice(1) : S.threadMsgs).map((m, i, arr) => msgHtml(m, arr[i - 1], true)).join("") || (root ? "" : msgsHtml([], true))}</div><div data-comp></div>`;
      r.querySelector("[data-closeth]").onclick = () => { S.right = forum ? null : "members"; S.thread = null; S.threadRoot = null; drawRight(); drawSide(); if (forum) drawForumList(); };
      const box = r.querySelector("[data-tmsgs]");
      bindMsgs(box, true);
      box.scrollTop = box.scrollHeight;
      drawComposer(true);
      return;
    }
    if (S.right === "search" && S.search) {
      const res = S.search.results;
      r.innerHTML = `<div class="chat-head"><b>🔍 ${esc(S.search.q)}</b><span class="tp">${res ? `${res.length}${res.length >= 50 ? "+" : ""} ${res.length === 1 ? "result" : "results"}` : ""}</span><button data-x>✕</button></div>
        <div data-sr style="padding:8px;overflow:auto;flex:1">${!res ? "…" : res.map((m) => `<div class="chat-sres" data-sm="${esc(m.id)}">
          <div><b style="color:${colorOf(m.author_id)}">${esc(uname(m.author_id))}</b> <small style="color:var(--subtext)">${esc(m.where)} · ${esc(fmtTime(m.created_at))}</small></div>
          <div class="tx">${esc((m.text || "").slice(0, 400)).replace(new RegExp("(" + esc(S.search.q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "ig"), "<mark>$1</mark>")}</div></div>`).join("")
          || `<div style="color:var(--subtext);padding:8px">Nothing found.</div>`}</div>`;
      r.querySelector("[data-x]").onclick = () => { S.right = null; S.search = null; drawRight(); const i = $("[data-main] [data-msearch]"); if (i) i.value = ""; };
      r.querySelectorAll("[data-sm]").forEach((el) => el.onclick = () => gotoMessage(res.find((x) => x.id === el.dataset.sm)));
      return;
    }
    if (S.right === "threads") {
      r.innerHTML = `<div class="chat-head"><b>🧵 Threads</b><span class="tp"></span><button data-x>✕</button></div><div data-tl style="padding:8px">…</div>`;
      r.querySelector("[data-x]").onclick = () => { S.right = null; drawRight(); if (S.channel?.kind === "text") drawTextMain(); };
      try {
        const { threads } = await api(`/channels/${encodeURIComponent(c.id)}/threads`);
        r.querySelector("[data-tl]").innerHTML = threads.map((t) => `<div class="chat-ch ${t.unread || t.new ? "un" : ""}" data-th="${esc(t.id)}"><span class="ic">🧵</span>
          <span class="nm">${esc(t.name)}<br><small style="font-weight:400;color:var(--subtext)">${esc(uname(t.author_id))} · ${t.count} ${t.count === 1 ? "reply" : "replies"} · ${esc(ago(t.last_at))}</small></span>
          ${t.unread ? `<span class="bd">${t.unread}</span>` : ""}</div>`).join("")
          || `<div style="color:var(--subtext);padding:8px">No threads yet. Hover a message → 🧵.</div>`;
        r.querySelectorAll("[data-th]").forEach((el) => el.onclick = () => openThread(el.dataset.th));
      } catch (e) { r.querySelector("[data-tl]").textContent = e.message; }
      return;
    }
    // members
    let ids, roles = {};
    if (c.server_id) { for (const m of S.server.members) roles[m.user_id] = m.role; ids = S.server.members.map((m) => m.user_id); }
    else ids = c.members || [];
    const on = ids.filter(isOn), off = ids.filter((i) => !isOn(i));
    const row = (id) => `<div class="chat-mem ${isOn(id) ? "" : "off"}">${av(id)}<div style="min-width:0"><div>${esc(uname(id))}</div>
      ${roles[id] && roles[id] !== "member" ? `<small>${roles[id] === "owner" ? "👑 Owner" : "🛡 Admin"}</small>` : ""}</div></div>`;
    r.innerHTML = `<h4>Online — ${on.length}</h4>${on.map(row).join("")}<h4>Offline — ${off.length}</h4>${off.map(row).join("")}`;
  }

  // ================================================================ voice / stage
  async function joinVoice(c) {
    try { await voice.join(c, me()); } catch (e) { window.notify?.(e.message, "error"); }
    if (S.channel?.id === c.id) openChannel();
    // Calling in a DM / group and nobody is there yet: play a soft ringback tone.
    if ((c.kind === "dm" || c.kind === "group") && voice.channel?.id === c.id && voice.participants.length <= 1) {
      const stop = ringtone("out");
      let off = null;
      const end = () => { stop(); off?.(); clearTimeout(t); };
      const t = setTimeout(end, 45000);
      off = voice.subscribe(() => { if (voice.channel?.id !== c.id || voice.participants.length > 1) end(); });
    }
  }

  function tileFor(uid, kind, stream) {
    const p = (voice.participants || []).find((x) => x.user === uid) || {};
    const div = document.createElement("div");
    div.className = "chat-tile";
    div.dataset.key = `${uid}:${kind}`;
    const ps = uid === me() ? "" : peerState(uid);
    const conn = ps === "failed" ? ` · <span style="color:#f59e0b">${hasTurn() ? "no connection" : "no connection – a TURN server is needed"}</span>`
      : ps && ps !== "connected" ? " · connecting …" : "";
    const label = `${esc(uname(uid))}${kind === "screen" ? " · screen" : ""}${p.muted ? " 🔇" : ""}${conn}`;
    if (stream && stream.getVideoTracks().length) {
      const v = document.createElement("video");
      v.autoplay = true; v.playsInline = true; v.muted = true; v.srcObject = stream;
      div.appendChild(v);
    } else {
      div.innerHTML = av(uid, "xl");
    }
    div.insertAdjacentHTML("beforeend", `<span class="lb">${label}</span>
      <span class="tb"><button data-spot title="${S.spot === div.dataset.key ? "Show all" : "Enlarge"}">${S.spot === div.dataset.key ? "▦" : "⤢"}</button>
        <button data-fs title="${S.fs ? "Exit full screen" : "Full screen"}">${S.fs ? "✕" : "⛶"}</button></span>`);
    const key = div.dataset.key;
    const toggleSpot = () => { S.spot = S.spot === key ? null : key; redrawCall(); };
    div.querySelector("[data-spot]").onclick = (e) => { e.stopPropagation(); toggleSpot(); };
    div.querySelector("[data-fs]").onclick = (e) => { e.stopPropagation(); S.fs ? exitFullscreen() : enterFullscreen(key); };
    div.onclick = toggleSpot;
    div.ondblclick = (e) => { e.stopPropagation(); S.fs ? exitFullscreen() : enterFullscreen(key); };
    return div;
  }

  function drawTiles(host) {
    if (!host) return;
    host.className = "chat-voice" + (host === S.fs ? " chat-fs" : "");
    host.innerHTML = `<div class="chat-tiles" data-tiles></div><div class="chat-ctrl" data-ctrl></div>`;
    const grid = host.querySelector("[data-tiles]");
    const tiles = document.createDocumentFragment();
    const stage = voice.channel?.kind === "stage";
    for (const p of voice.participants) {
      if (stage && !p.speaker) continue;
      if (p.user === me()) {
        tiles.appendChild(tileFor(me(), "cam", voice.local.cam));
        if (voice.local.screen) tiles.appendChild(tileFor(me(), "screen", voice.local.screen));
      } else {
        const st = voice.streams[p.user];
        // only tracks that really deliver pictures (a stopped camera stays as a muted, black track)
        const vids = st ? st.getVideoTracks().filter((t) => t.readyState === "live" && !t.muted) : [];
        if (!vids.length) tiles.appendChild(tileFor(p.user, "cam", null));
        else vids.forEach((t, i) => tiles.appendChild(tileFor(p.user, vids.length > 1 ? (i ? "screen" : "cam") : (p.screen && !p.video ? "screen" : "cam"), new MediaStream([t]))));
      }
    }
    // spotlight: one tile big, the others as a strip below
    const all = [...tiles.children];
    const spot = S.spot && all.find((t) => t.dataset.key === S.spot);
    if (S.spot && !spot) S.spot = null;
    if (spot && all.length > 1) {
      grid.classList.add("spot");
      const big = document.createElement("div"); big.className = "chat-big";
      spot.classList.add("spot-on"); big.appendChild(spot);
      const strip = document.createElement("div"); strip.className = "chat-strip";
      all.filter((t) => t !== spot).forEach((t) => strip.appendChild(t));
      grid.append(big, strip);
    } else if (spot) {
      grid.classList.add("spot");
      const big = document.createElement("div"); big.className = "chat-big";
      spot.classList.add("spot-on"); big.appendChild(spot); grid.appendChild(big);
    } else grid.appendChild(tiles);
    const mineSpeaker = !stage || voice.participants.find((x) => x.user === me())?.speaker;
    host.querySelector("[data-ctrl]").innerHTML = `
      <button data-v="mute" class="${voice.muted ? "off" : ""}" title="Microphone">${voice.muted ? "🔇" : "🎙"}</button>
      <button data-v="deaf" class="${voice.deaf ? "off" : ""}" title="Sound">${voice.deaf ? "🔕" : "🎧"}</button>
      ${mineSpeaker ? `<button data-v="cam" class="${voice.local.cam ? "on" : ""}" title="Camera">📷</button>
      <button data-v="screen" class="${voice.local.screen ? "on" : ""}" title="Share screen">🖥</button>` : ""}
      <button data-v="dev" title="Voice &amp; video settings">⚙</button>
      <button data-v="fs" title="${S.fs ? "Exit full screen" : "Full screen"}">${S.fs ? "🗗" : "⛶"}</button>
      <button data-v="leave" class="lv" title="Leave">📞</button>`;
    host.querySelectorAll("[data-v]").forEach((b) => b.onclick = () => ({
      mute: voice.toggleMute, deaf: voice.toggleDeaf, cam: voice.toggleCamera, screen: voice.toggleScreen, leave: voice.leave, dev: deviceSettings,
      fs: () => (S.fs ? exitFullscreen() : enterFullscreen(S.spot)),
    })[b.dataset.v]());
  }

  // ---------------------------------------------------------------- full screen
  // The call view is redrawn on every change; a real full-screen element must
  // survive that, so full screen uses its own element (S.fs) that is redrawn too.
  function redrawCall() {
    if (S.fs) drawTiles(S.fs);
    const c = S.channel;
    if (!c || !voice.channel || voice.channel.id !== c.id) return;
    if (c.kind === "voice" || c.kind === "stage") drawVoiceMain();
    else { const pane = $("[data-callpane]"); if (pane) drawTiles(pane); }
  }

  async function enterFullscreen(key) {
    if (!voice.channel) return;
    if (key) S.spot = key;
    if (!S.fs) {
      S.fs = document.createElement("div");
      document.body.appendChild(S.fs);
    }
    drawTiles(S.fs);
    try { await S.fs.requestFullscreen?.({ navigationUI: "hide" }); } catch { /* fixed overlay is still full window */ }
    redrawCall();
  }

  function exitFullscreen() {
    const el = S.fs;
    S.fs = null;
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    el?.remove();
    redrawCall();
  }

  const onFsChange = () => { if (S.fs && !document.fullscreenElement) exitFullscreen(); };
  document.addEventListener("fullscreenchange", onFsChange);
  const onFsKey = (e) => { if (e.key === "Escape" && S.fs) exitFullscreen(); };
  document.addEventListener("keydown", onFsKey);

  function drawVoiceMain() {
    const c = S.channel;
    const inside = voice.channel?.id === c.id;
    const parts = S.voiceMap[c.id] || [];
    const head = `<div class="chat-head"><b>${c.kind === "stage" ? "🎙" : "🔊"} ${esc(c.name)}</b><span class="tp">${esc(c.topic || "")}</span>
      <button data-members class="${S.right === "members" ? "on" : ""}" title="Member list">👥</button></div>`;
    if (!inside) {
      $("[data-main]").innerHTML = `${head}<div class="chat-empty"><div>
        <div style="font-size:42px">${c.kind === "stage" ? "🎙" : "🔊"}</div>
        <h2 style="margin:8px 0">${esc(c.name)}</h2>
        <div style="margin-bottom:14px">${parts.length ? parts.map((p) => esc(uname(p.user))).join(", ") + (parts.length === 1 ? " is" : " are") + " inside." : "Nobody is in here yet."}</div>
        <button class="btn-primary" data-join>${c.kind === "stage" ? "Join the stage" : "Join voice"}</button></div></div>`;
      $("[data-main] [data-join]").onclick = () => joinVoice(c);
    } else if (c.kind === "stage") {
      const mod = canManage();
      const meP = voice.participants.find((p) => p.user === me()) || {};
      const speakers = voice.participants.filter((p) => p.speaker), aud = voice.participants.filter((p) => !p.speaker);
      const person = (p) => `<div class="p">${av(p.user, "xl")}<div>${esc(uname(p.user))}${p.muted && p.speaker ? " 🔇" : ""}${p.hand ? " ✋" : ""}</div>
        ${mod && p.user !== me() ? `<div class="act">${p.speaker ? `<button class="btn btn-sm" data-aud="${esc(p.user)}">To audience</button>` : `<button class="btn btn-sm" data-spk="${esc(p.user)}">${p.hand ? "Let speak" : "Invite to speak"}</button>`}</div>` : ""}</div>`;
      $("[data-main]").innerHTML = `${head}<div class="chat-voice" data-stagepane>
        <div class="chat-stage"><h5>Speakers — ${speakers.length}</h5><div class="grid">${speakers.map(person).join("") || `<span style="color:var(--subtext)">No speaker yet.</span>`}</div>
        <h5>Audience — ${aud.length}</h5><div class="grid">${aud.map(person).join("")}</div>
        <div data-stvid style="display:flex;margin-top:14px"></div></div>
        <div class="chat-ctrl">
          ${meP.speaker ? `<button data-v="mute" class="${voice.muted ? "off" : ""}" title="Microphone">${voice.muted ? "🔇" : "🎙"}</button>
            <button data-v="screen" class="${voice.local.screen ? "on" : ""}" title="Share screen">🖥</button>
            <button data-v="down" title="Back to the audience">⬇</button>`
            : `<button data-v="hand" class="${meP.hand ? "on" : ""}" title="${meP.hand ? "Lower hand" : "Raise hand to speak"}">✋</button>
               ${mod ? `<button data-v="up" title="Speak yourself">🎤</button>` : ""}`}
          <button data-v="deaf" class="${voice.deaf ? "off" : ""}" title="Sound">${voice.deaf ? "🔕" : "🎧"}</button>
          <button data-v="dev" title="Voice &amp; video settings">⚙</button>
          <button data-v="leave" class="lv" title="Leave quietly">📞</button></div></div>`;
      const run = (a, u) => voice.stage(a, u).catch((e) => window.notify?.(e.message, "error"));
      $("[data-main]").querySelectorAll("[data-spk]").forEach((b) => b.onclick = () => run("speak", b.dataset.spk));
      $("[data-main]").querySelectorAll("[data-aud]").forEach((b) => b.onclick = () => run("audience", b.dataset.aud));
      $("[data-main]").querySelectorAll("[data-v]").forEach((b) => b.onclick = () => ({
        mute: voice.toggleMute, deaf: voice.toggleDeaf, screen: voice.toggleScreen, leave: voice.leave, dev: deviceSettings,
        hand: () => run(meP.hand ? "lower" : "raise"), up: () => run("speak", me()), down: () => run("audience", me()),
      })[b.dataset.v]());
      const vid = speakers.some((p) => p.screen || p.video);
      if (vid) {
        const pane = $("[data-stvid]");
        pane.style.height = "320px";
        drawTiles(pane);
        pane.querySelector("[data-ctrl]")?.remove();
      }
    } else {
      $("[data-main]").innerHTML = `${head}<div data-vpane style="flex:1;display:flex;min-height:0"></div>`;
      drawTiles($("[data-vpane]"));
    }
    $("[data-main] [data-members]").onclick = () => { S.right = S.right === "members" ? null : "members"; drawRight(); drawVoiceMain(); };
  }

  function drawHomeMain() {
    const online = (S.st.users || []).filter((u) => u.id !== me() && isOn(u.id));
    $("[data-main]").innerHTML = `<div class="chat-head"><b>👋 Friends online</b></div>
      <div style="padding:16px;overflow:auto">${online.map((u) => `<div class="chat-mem" style="padding:8px 4px;cursor:pointer" data-dmu="${esc(u.id)}">${av(u.id, "l")}<div style="flex:1">${esc(u.name)}<div style="font-size:12px;color:var(--subtext)">@${esc(u.username)}</div></div>
        <button class="btn btn-sm" data-dmu="${esc(u.id)}">💬 Message</button></div>`).join("")
        || `<div style="color:var(--subtext)">Nobody else is online right now. Start a conversation with ＋ on the left or create a server with ＋ in the bar on the far left.</div>`}</div>`;
    $("[data-main]").querySelectorAll("[data-dmu]").forEach((b) => b.onclick = (e) => { e.stopPropagation(); openDm([b.dataset.dmu]); });
  }

  // ================================================================ thread activity / forum
  let _srvTimer = null;
  function refreshServerSoon() {
    clearTimeout(_srvTimer);
    _srvTimer = setTimeout(async () => {
      if (!S.server) return;
      try { await loadServer(S.server.server.id); drawSide(); } catch { /* ignore */ }
    }, 400);
  }

  function threadActivity(server, channel, m) {
    if (!server || S.server?.server.id !== server) return;
    const list = S.server.threads?.[channel];
    const t = list?.find((x) => x.id === m.thread_id);
    if (!t) { refreshServerSoon(); return; }
    t.count += 1; t.last_at = m.created_at;
    if (m.author_id !== me() && S.thread?.id !== t.id) t.unread = (t.unread || 0) + 1;
    S.server.threads[channel] = [t, ...list.filter((x) => x !== t)];
    drawSide();
    if (S.channel?.id === channel && S.channel.kind === "forum") refreshForum();
  }

  function ago(ts) {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    const d = Math.floor(s / 86400);
    return d === 1 ? "1 day ago" : `${d} days ago`;
  }

  let _forumTimer = null;
  function refreshForum() {
    clearTimeout(_forumTimer);
    _forumTimer = setTimeout(async () => {
      const c = S.channel;
      if (!c || c.kind !== "forum") return;
      try { S.forum.list = (await api(`/channels/${encodeURIComponent(c.id)}/threads`)).threads; } catch { return; }
      if (S.channel?.id === c.id) drawForumList();
    }, 250);
  }

  function drawForumMain() {
    const c = S.channel;
    $("[data-main]").innerHTML = `
      <div class="chat-head"><b>🗨 ${esc(c.name)}</b><span class="tp">${esc(c.topic || "")}</span>
        <button data-members class="${S.right === "members" ? "on" : ""}" title="Member list">👥</button>
        <input data-msearch class="chat-search" placeholder="${esc("Search " + (S.server?.server.name || ""))}" value="${esc(S.search?.q || "")}"></div>
      <div class="chat-forum">
        <div class="fbar">🔍<input data-fq placeholder="Search or create a post …" value="${esc(S.forum.q)}">
          <button class="btn-primary btn-sm" data-newpost>💬 New post</button></div>
        <select class="fsort" data-fsort>
          <option value="activity" ${S.forum.sort === "activity" ? "selected" : ""}>Sort: latest activity</option>
          <option value="created" ${S.forum.sort === "created" ? "selected" : ""}>Sort: creation date</option>
          <option value="replies" ${S.forum.sort === "replies" ? "selected" : ""}>Sort: most replies</option>
        </select>
        <div data-posts style="display:flex;flex-direction:column;gap:10px"><div class="chat-sys">…</div></div>
      </div>`;
    const q = $("[data-main] [data-fq]");
    q.oninput = () => { S.forum.q = q.value; drawForumList(); };
    q.onkeydown = (e) => { if (e.key === "Enter") newPost(q.value.trim()); };
    $("[data-main] [data-newpost]").onclick = () => newPost(q.value.trim());
    bindSearch($("[data-main] [data-msearch]"));
    $("[data-main] [data-fsort]").onchange = (e) => { S.forum.sort = e.target.value; drawForumList(); };
    $("[data-main] [data-members]").onclick = () => { S.right = S.right === "members" ? null : "members"; drawForumMain(); drawRight(); };
    if (S.forum.list) drawForumList(); else refreshForum();
  }

  function drawForumList() {
    const host = $("[data-main] [data-posts]");
    if (!host || !S.forum.list) return;
    const q = S.forum.q.trim().toLowerCase();
    let list = S.forum.list.filter((t) => !q || t.name.toLowerCase().includes(q) || (t.preview || "").toLowerCase().includes(q));
    const key = { activity: (t) => -t.last_at, created: (t) => -t.created_at, replies: (t) => -t.count }[S.forum.sort];
    list = [...list].sort((a, b) => key(a) - key(b));
    host.innerHTML = list.map((t) => `<div class="chat-post ${S.thread?.id === t.id ? "on" : ""}" data-post="${esc(t.id)}">
        <h3>${esc(t.name)}${t.new ? `<span class="new">NEW</span>` : ""}</h3>
        <div class="pv"><b style="color:${colorOf(t.author_id)}">${esc(uname(t.author_id))}:</b> ${esc((t.preview || "").replace(/\s+/g, " "))}${t.files ? " 📎" : ""}</div>
        <div class="mt">${t.reaction ? `<span class="rc">${esc(t.reaction.emoji)} ${t.reaction.count}</span>` : ""}
          <span>💬 ${t.count}</span>${t.unread ? `<span class="bd" style="background:#ef4444;color:#fff;border-radius:9px;padding:0 6px">${t.unread} new</span>` : ""}
          <span>· ${esc(ago(t.created_at))}</span>${t.last_at - t.created_at > 60 ? `<span>· last activity ${esc(ago(t.last_at))}</span>` : ""}</div></div>`).join("")
      || `<div class="chat-sys" style="padding:40px">${q ? `No post matches. Press Enter to create “${esc(S.forum.q.trim())}”.` : "No posts yet. Create the first one."}</div>`;
    host.querySelectorAll("[data-post]").forEach((el) => el.onclick = () => openThread(el.dataset.post));
  }

  function newPost(title) {
    const c = S.channel;
    const m = uiModal("New post", `
      <div class="form-row"><label>Title</label><input data-pt value="${esc(title || "")}" maxlength="100"></div>
      <div class="form-row"><label>Message</label><textarea data-px rows="6" style="width:100%"></textarea></div>
      <div data-pf style="font-size:12.5px;color:var(--subtext)"></div>
      <div style="display:flex;gap:8px;margin-top:12px"><button class="btn" data-pa>📎 Add file</button><input type="file" data-pfi multiple hidden><span style="flex:1"></span>
        <button class="btn" data-cancel>Cancel</button><button class="btn-primary" data-ok>Post</button></div>`, { width: 560 });
    const files = [];
    const fi = m.el.querySelector("[data-pfi]");
    m.el.querySelector("[data-pa]").onclick = () => fi.click();
    fi.onchange = async () => {
      for (const f of fi.files) {
        const fd = new FormData(); fd.append("file", f);
        try { files.push(await api(`/channels/${encodeURIComponent(c.id)}/upload`, { method: "POST", body: fd })); }
        catch (e) { window.notify?.(`${f.name}: ${e.message}`, "error"); }
      }
      m.el.querySelector("[data-pf]").textContent = files.map((f) => "📎 " + f.name).join("  ");
    };
    setTimeout(() => m.el.querySelector(title ? "[data-px]" : "[data-pt]")?.focus(), 30);
    m.el.querySelector("[data-ok]").onclick = async () => {
      const t = m.el.querySelector("[data-pt]").value.trim();
      if (!t) { m.el.querySelector("[data-pt]").focus(); return; }
      try {
        const th = await api(`/channels/${encodeURIComponent(c.id)}/posts`, { method: "POST", body: { title: t, text: m.el.querySelector("[data-px]").value, files } });
        m.close();
        S.forum.q = ""; const q = $("[data-main] [data-fq]"); if (q) q.value = "";
        refreshForum(); openThread(th.id);
      } catch (e) { window.notify?.(e.message, "error"); }
    };
  }

  // ================================================================ close / leave conversations
  async function closeDm(cid) {
    const c = (S.st.dms || []).find((x) => x.id === cid);
    if (!c) return;
    let leave = false;
    if (c.kind === "group") {
      const choice = await new Promise((res) => {
        const m = uiModal(`👥 ${esc(dmName(c))}`, `<div style="color:var(--subtext);margin-bottom:12px">
            <b>Close</b> removes the group from your list – it comes back with the next message.<br>
            <b>Leave</b> removes you from the group for good (the others keep the messages).</div>
          <div style="display:flex;gap:8px;justify-content:flex-end"><button class="btn" data-cancel>Cancel</button>
            <button class="btn" data-close>Close</button><button class="btn btn-danger" data-leave>Leave group</button></div>`, { width: 460 });
        m.el.querySelector("[data-cancel]").onclick = () => { m.close(); res(null); };
        m.el.querySelector("[data-close]").onclick = () => { m.close(); res("close"); };
        m.el.querySelector("[data-leave]").onclick = () => { m.close(); res("leave"); };
      });
      if (!choice) return;
      leave = choice === "leave";
    } else if (!(await uiConfirm(`Close the conversation with ${dmName(c)}? The messages are kept – it appears again with the next message or when you start it again.`, { okText: "Close" }))) return;
    try {
      await api(`/dms/${encodeURIComponent(cid)}${leave ? "?leave=1" : ""}`, { method: "DELETE" });
      await loadState();
      if (S.channel?.id === cid) { S.channel = null; S.right = "members"; }
      drawRail(); drawSide(); if (!S.channel) { drawHomeMain(); drawRight(); }
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  // ================================================================ message search
  function bindSearch(inp) {
    if (!inp) return;
    let t = null;
    const run = async () => {
      const q = inp.value.trim();
      if (q.length < 2) { if (!q && S.right === "search") { S.right = null; S.search = null; drawRight(); } return; }
      S.search = { q, results: null }; S.right = "search"; drawRight();
      const scope = S.channel?.server_id ? `server=${encodeURIComponent(S.channel.server_id)}` : `channel=${encodeURIComponent(S.channel.id)}`;
      try {
        const r = await api(`/search?q=${encodeURIComponent(q)}&${scope}`);
        if (S.search?.q === q) { S.search.results = r.results; drawRight(); }
      } catch (e) { window.notify?.(e.message, "error"); }
    };
    inp.oninput = () => { clearTimeout(t); t = setTimeout(run, 350); };
    inp.onkeydown = (e) => { if (e.key === "Enter") { clearTimeout(t); run(); } if (e.key === "Escape") { inp.value = ""; run(); } };
  }

  async function gotoMessage(m) {
    if (!m) return;
    const keep = S.search;
    if (S.channel?.id !== m.channel_id) {
      if (!(await jumpTo(m.channel_id))) return;
      S.search = keep; S.right = "search"; drawRight();
    }
    if (m.thread_id) { openThread(m.thread_id); return; }
    if (S.channel.kind === "forum") return;
    let el = $(`[data-msgs] [data-msg="${m.id}"]`);
    if (!el) {
      const r = await api(`/channels/${encodeURIComponent(m.channel_id)}/messages?before=${m.created_at + 0.0005}`);
      S.msgs = r.messages; drawTextMain(); S.right = "search"; drawRight();
      el = $(`[data-msgs] [data-msg="${m.id}"]`);
    }
    if (el) { el.scrollIntoView({ block: "center" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1600); }
  }

  // ================================================================ devices
  async function deviceSettings() {
    const m = uiModal("Voice &amp; video", `<div class="chat-dev"><div data-dl style="color:var(--subtext)">…</div></div>
      <div style="display:flex;justify-content:flex-end;margin-top:12px"><button class="btn-primary" data-cancel>Close</button></div>`, { width: 480 });
    let stopMeter = null;
    const stop = () => { try { stopMeter?.(); } catch { /* ignore */ } stopMeter = null; };
    const obs = new MutationObserver(() => { if (!m.el.isConnected) { stop(); obs.disconnect(); } });
    obs.observe(document.body, { childList: true, subtree: true });
    let d;
    try { d = await devices.list(); } catch (e) { m.el.querySelector("[data-dl]").textContent = e.message; return; }
    const sel = (kind, items, label, note = "") => `<div class="form-row"><label>${label}</label>
      <select data-dev="${kind}" style="width:100%"><option value="">Default (system)</option>${items.filter((x) => x.id).map((x) =>
        `<option value="${esc(x.id)}" ${devices.get(kind) === x.id ? "selected" : ""}>${esc(x.label)}</option>`).join("")}</select>${note}</div>`;
    m.el.querySelector("[data-dl]").outerHTML = `
      ${sel("mic", d.mic, "Microphone (audio in)", `<div class="meter"><div data-lvl></div></div>`)}
      ${d.sinkSupported ? sel("spk", d.spk, "Speaker (audio out)", `<button class="btn btn-sm" data-tsp style="margin-top:6px">🔈 Test sound</button>`)
        : `<div class="form-row"><label>Speaker (audio out)</label><div style="color:var(--subtext);font-size:12.5px">This browser cannot choose the output device here – it uses the system setting.</div></div>`}
      ${sel("cam", d.cam, "Camera")}
      <video data-prev autoplay playsinline muted style="width:100%;border-radius:8px;background:#000;display:none;margin-top:4px"></video>
      <div class="form-row"><label>Connection</label><div><button class="btn btn-sm" data-ctest>🔌 Connection test</button>
        <div data-cres style="font-size:12.5px;margin-top:6px;color:var(--subtext)">Checks which network paths calls can use from this browser.</div></div></div>
      ${!d.mic.length && !d.cam.length ? `<div style="color:#f59e0b;font-size:12.5px">No devices found or access denied (needs HTTPS and the browser permission).</div>` : ""}`;
    const lvl = m.el.querySelector("[data-lvl]");
    const startMeter = async () => {
      stop();
      try { stopMeter = await micMeter(devices.get("mic"), (v) => { lvl.style.width = (v * 100).toFixed(0) + "%"; }); } catch { /* no mic */ }
    };
    startMeter();
    let prevStream = null;
    const prev = m.el.querySelector("[data-prev]");
    const showPreview = async () => {
      prevStream?.getTracks().forEach((t) => t.stop());
      const id = devices.get("cam");
      try {
        prevStream = await navigator.mediaDevices.getUserMedia({ video: id ? { deviceId: { exact: id } } : true });
        prev.srcObject = prevStream; prev.style.display = "block";
      } catch { prev.style.display = "none"; }
    };
    const camSel = m.el.querySelector('[data-dev="cam"]');
    camSel.insertAdjacentHTML("afterend", `<button class="btn btn-sm" data-cprev style="margin-top:6px">📷 Preview</button>`);
    m.el.querySelector("[data-cprev]").onclick = showPreview;
    const obs2 = new MutationObserver(() => { if (!m.el.isConnected) { prevStream?.getTracks().forEach((t) => t.stop()); obs2.disconnect(); } });
    obs2.observe(document.body, { childList: true, subtree: true });
    m.el.querySelectorAll("[data-dev]").forEach((s) => s.onchange = async () => {
      try { await devices.set(s.dataset.dev, s.value); } catch (e) { window.notify?.(e.message, "error"); }
      if (s.dataset.dev === "mic") startMeter();
      if (s.dataset.dev === "cam" && prevStream) showPreview();
    });
    m.el.querySelector("[data-ctest]").onclick = async (e) => {
      const out = m.el.querySelector("[data-cres]");
      e.currentTarget.disabled = true; out.textContent = "Testing … (up to 8 s)";
      try {
        const r = await connectionTest();
        const ok = (t) => `<span style="color:#22c55e">${t}</span>`, bad = (t) => `<span style="color:#f59e0b">${t}</span>`;
        const verdict = r.relay ? ok("TURN relay available – calls should connect from any network.")
          : r.srflx ? `${ok("Public address found" + (r.publicIp.length ? " (" + esc(r.publicIp.join(", ")) + ")" : "") + ".")} Calls inside a network and to most home networks work. ` +
            bad(r.turn ? "The TURN server did not answer – check address, port and credentials." : "If calls to someone in another network stay at “connecting …” (company network, mobile hotspot, strict NAT), a TURN server is needed (module settings of “Chat”).")
          : bad("No STUN answer: this network blocks UDP to the internet. Only calls inside the same network work – a TURN server over TCP/TLS (turns:…:443) is needed.");
        out.innerHTML = `${verdict}<br><small>local: ${r.host} · public: ${r.srflx} · relay: ${r.relay}${r.errors.length ? " · errors: " + esc(r.errors.join("; ")) : ""}</small>`;
        if (voice.channel) {
          const st = await window.__rmmChatRtcStats?.();
          if (st && Object.keys(st).length) out.innerHTML += `<br><small>${Object.entries(st).map(([u, x]) => `${esc(uname(u))}: ${esc(x.conn)}, path ${esc(x.pair || "–")}, sent ${x.sentKB ?? 0} KB, received ${x.recvKB ?? 0} KB`).join("<br>")}</small>`;
        }
      } catch (err) { out.textContent = err.message; }
      e.currentTarget.disabled = false;
    };
    m.el.querySelector("[data-tsp]")?.addEventListener("click", () => testSpeaker().catch((e) => window.notify?.(e.message, "error")));
  }

  // ================================================================ dialogs
  async function createServer() {
    const name = await uiPrompt("Name of the new server", { placeholder: "e.g. IT team" });
    if (!name) return;
    try {
      const s = await api("/servers", { method: "POST", body: { name } });
      await loadState(); await select(s.id);
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  async function openDm(users, name = "", group = false) {
    try {
      const ch = await api("/dms", { method: "POST", body: { users, name, group } });
      await loadState(); await select("home", ch.id);
    } catch (e) { window.notify?.(e.message, "error"); }
  }

  function userPicker(title, multi, exclude, onPick, { groupOpt = false } = {}) {
    const list = (S.st.users || []).filter((u) => !exclude.includes(u.id));
    const m = uiModal(title, `<input data-q placeholder="Search…" style="width:100%;margin-bottom:8px">
      <div data-ul style="max-height:320px;overflow:auto">${list.map((u) => `<label class="chat-mem" style="cursor:pointer;padding:6px 4px">
        <input type="${multi ? "checkbox" : "radio"}" name="up" value="${esc(u.id)}"> ${av(u.id)} <span>${esc(u.name)} <small>@${esc(u.username)}</small></span></label>`).join("")
        || `<div style="color:var(--subtext)">Nobody else has the chat right.</div>`}</div>
      ${groupOpt ? `<label style="display:flex;align-items:center;gap:8px;margin-top:10px;cursor:pointer"><input type="checkbox" data-asg> Create as a group (also with only one person or just you)</label>
        <input data-gn placeholder="Group name (optional)" style="width:100%;margin-top:8px">` : ""}
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px"><button class="btn" data-cancel>Cancel</button><button class="btn-primary" data-ok>OK</button></div>`, { width: 440 });
    m.el.querySelector("[data-q]").oninput = (e) => {
      const q = e.target.value.toLowerCase();
      m.el.querySelectorAll("[data-ul] label").forEach((l) => { l.style.display = l.textContent.toLowerCase().includes(q) ? "" : "none"; });
    };
    const gn = m.el.querySelector("[data-gn]"), asg = m.el.querySelector("[data-asg]");
    gn?.addEventListener("input", () => { if (gn.value.trim()) asg.checked = true; });
    m.el.querySelector("[data-ok]").onclick = () => {
      const ids = [...m.el.querySelectorAll("input[name=up]:checked")].map((i) => i.value);
      const group = !!asg?.checked || (groupOpt && !ids.length);
      if (!ids.length && !group) return;
      m.close();
      onPick(ids, gn?.value.trim() || "", group);
    };
  }

  const newDm = () => userPicker("New conversation", true, [me()],
    (ids, gname, group) => openDm(ids, group || ids.length > 1 ? gname : "", group || ids.length > 1), { groupOpt: true });

  async function addChannel(category) {
    const m = uiModal("Create channel", `
      <div class="form-row"><label>Kind</label><select data-k><option value="text"># Text</option><option value="forum">🗨 Forum (threads)</option><option value="voice">🔊 Voice</option><option value="stage">🎙 Stage</option></select></div>
      <div class="form-row"><label>Name</label><input data-n placeholder="new-channel"></div>
      <div class="form-row"><label>Category</label><input data-c value="${esc(category || "")}"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px"><button class="btn" data-cancel>Cancel</button><button class="btn-primary" data-ok>Create</button></div>`, { width: 420 });
    m.el.querySelector("[data-k]").onchange = (e) => {
      const c = m.el.querySelector("[data-c]");
      if (!c.value || ["Text channels", "Voice channels"].includes(c.value)) c.value = ["text", "forum"].includes(e.target.value) ? "Text channels" : "Voice channels";
    };
    m.el.querySelector("[data-ok]").onclick = async () => {
      try {
        const ch = await api(`/servers/${encodeURIComponent(S.view)}/channels`, { method: "POST", body: {
          kind: m.el.querySelector("[data-k]").value, name: m.el.querySelector("[data-n]").value, category: m.el.querySelector("[data-c]").value } });
        m.close(); await select(S.view, ch.id);
      } catch (e) { window.notify?.(e.message, "error"); }
    };
  }

  async function editChannel(cid) {
    const c = S.server.channels.find((x) => x.id === cid);
    const m = uiModal(`Edit ${esc(c.name)}`, `
      <div class="form-row"><label>Name</label><input data-n value="${esc(c.name)}"></div>
      <div class="form-row"><label>Topic</label><input data-t value="${esc(c.topic || "")}"></div>
      <div class="form-row"><label>Category</label><input data-c value="${esc(c.category || "")}"></div>
      <div class="form-row"><label>Position</label><input type="number" data-p value="${c.position}"></div>
      <div style="display:flex;gap:8px;margin-top:12px"><button class="btn btn-danger" data-del>Delete channel</button><span style="flex:1"></span>
        <button class="btn" data-cancel>Cancel</button><button class="btn-primary" data-ok>Save</button></div>`, { width: 420 });
    m.el.querySelector("[data-ok]").onclick = async () => {
      try {
        await api(`/channels/${cid}`, { method: "PATCH", body: { name: m.el.querySelector("[data-n]").value, topic: m.el.querySelector("[data-t]").value,
          category: m.el.querySelector("[data-c]").value, position: Number(m.el.querySelector("[data-p]").value) || 0 } });
        m.close(); await select(S.view, cid);
      } catch (e) { window.notify?.(e.message, "error"); }
    };
    m.el.querySelector("[data-del]").onclick = async () => {
      if (!(await uiConfirm(`Delete the channel ${c.name} with all messages?`, { okText: "Delete", danger: true }))) return;
      try { await api(`/channels/${cid}`, { method: "DELETE" }); m.close(); await select(S.view); } catch (e) { window.notify?.(e.message, "error"); }
    };
  }

  function serverSettings() {
    const srv = S.server.server, mine = S.server.role;
    const manage = canManage();
    const m = uiModal(`${esc(srv.icon || "")} ${esc(srv.name)}`, `
      ${manage ? `<div class="form-row"><label>Name</label><input data-n value="${esc(srv.name)}"></div>
      <div class="form-row"><label>Icon (emoji or 1–2 letters)</label><input data-i value="${esc(srv.icon || "")}" maxlength="4"></div>
      <div style="display:flex;justify-content:flex-end"><button class="btn-primary btn-sm" data-save>Save</button></div>` : ""}
      <h4 style="margin:14px 0 6px">Members</h4>
      <div data-ml style="max-height:260px;overflow:auto">${S.server.members.map((x) => `<div class="chat-mem" style="padding:5px 0">${av(x.user_id)}<span style="flex:1">${esc(uname(x.user_id))}</span>
        ${x.role === "owner" ? "👑 Owner" : manage && x.user_id !== me()
          ? `<select data-role="${esc(x.user_id)}"><option value="member" ${x.role === "member" ? "selected" : ""}>Member</option><option value="admin" ${x.role === "admin" ? "selected" : ""}>Admin</option></select>
             <button class="btn btn-sm btn-danger" data-kick="${esc(x.user_id)}">✕</button>` : (x.role === "admin" ? "🛡 Admin" : "")}</div>`).join("")}</div>
      ${manage ? `<button class="btn btn-sm" data-addm style="margin-top:8px">＋ Add members</button>` : ""}
      <div style="display:flex;gap:8px;margin-top:16px">
        ${mine === "owner" ? `<button class="btn btn-danger" data-delsrv>Delete server</button>` : `<button class="btn btn-danger" data-leave>Leave server</button>`}
        <span style="flex:1"></span><button class="btn" data-cancel>Close</button></div>`, { width: 480 });
    const reload = async () => { m.close(); await loadState(); await select(S.view, S.channel?.id); };
    m.el.querySelector("[data-save]")?.addEventListener("click", async () => {
      try { await api(`/servers/${srv.id}`, { method: "PATCH", body: { name: m.el.querySelector("[data-n]").value, icon: m.el.querySelector("[data-i]").value } }); reload(); }
      catch (e) { window.notify?.(e.message, "error"); }
    });
    m.el.querySelectorAll("[data-role]").forEach((s) => s.onchange = () =>
      api(`/servers/${srv.id}/members`, { method: "POST", body: { user_id: s.dataset.role, role: s.value } }).catch((e) => window.notify?.(e.message, "error")));
    m.el.querySelectorAll("[data-kick]").forEach((b) => b.onclick = async () => {
      if (!(await uiConfirm(`Remove ${uname(b.dataset.kick)} from the server?`, { okText: "Remove", danger: true }))) return;
      api(`/servers/${srv.id}/members/${b.dataset.kick}`, { method: "DELETE" }).then(reload, (e) => window.notify?.(e.message, "error"));
    });
    m.el.querySelector("[data-addm]")?.addEventListener("click", () => {
      m.close();
      userPicker("Add members", true, S.server.members.map((x) => x.user_id), async (ids) => {
        for (const id of ids) { try { await api(`/servers/${srv.id}/members`, { method: "POST", body: { user_id: id, role: "member" } }); } catch (e) { window.notify?.(e.message, "error"); } }
        await select(S.view, S.channel?.id);
      });
    });
    m.el.querySelector("[data-delsrv]")?.addEventListener("click", async () => {
      if (!(await uiConfirm(`Delete the server ${srv.name} with ALL channels and messages?`, { okText: "Delete", danger: true }))) return;
      try { await api(`/servers/${srv.id}`, { method: "DELETE" }); m.close(); await loadState(); await select("home"); } catch (e) { window.notify?.(e.message, "error"); }
    });
    m.el.querySelector("[data-leave]")?.addEventListener("click", async () => {
      if (!(await uiConfirm(`Leave ${srv.name}?`, { okText: "Leave", danger: true }))) return;
      try { await api(`/servers/${srv.id}/members/${me()}`, { method: "DELETE" }); m.close(); await loadState(); await select("home"); } catch (e) { window.notify?.(e.message, "error"); }
    });
  }

  // ================================================================ realtime
  const offs = [];
  const seen = new Set();
  offs.push(on("chat:message", (d) => {
    const m = d.message;
    if (!m || seen.has(m.id) || S.msgs.some((x) => x.id === m.id) || S.threadMsgs.some((x) => x.id === m.id)) return;
    seen.add(m.id);
    if (S.channel?.id === d.channel) {
      if (m.thread_id) {
        if (S.thread?.id === m.thread_id) { S.threadMsgs.push(m); drawRight(); markRead(m.thread_id); }
        const root = S.msgs.find((x) => x.thread?.id === m.thread_id);
        if (root) { root.thread.count += 1; }
        threadActivity(d.server, d.channel, m);
        return;
      }
      if (S.channel.kind === "forum") { refreshForum(); markRead(d.channel); return; }
      S.msgs.push(m);
      if (S.typing[d.channel]) delete S.typing[d.channel][m.author_id];
      const box = $("[data-msgs]");
      const atEnd = box && box.scrollHeight - box.scrollTop - box.clientHeight < 120;
      if (box) {
        if (S.msgs.length === 1) box.innerHTML = "";
        box.insertAdjacentHTML("beforeend", msgHtml(m, S.msgs[S.msgs.length - 2], false));
        const n = box.lastElementChild;
        if (n?.matches("[data-msg]")) bindMsgs(n, false);
        if (atEnd || m.author_id === me()) box.scrollTop = box.scrollHeight;
      }
      drawTyping();
      if (!document.hidden) markRead(d.channel);
    } else if (m.thread_id) {
      threadActivity(d.server, d.channel, m);
    } else if (!m.thread_id && m.author_id !== me()) {
      if (d.server) {
        if (S.server?.server.id === d.server) {
          S.server.unread = S.server.unread || {};
          const u = S.server.unread[d.channel] || { unread: 0, mentions: 0 };
          u.unread += 1; if ((m.mentions || []).includes(me()) || (m.mentions || []).includes("@everyone")) u.mentions += 1;
          S.server.unread[d.channel] = u;
        }
        const su = S.st.server_unread[d.server] || { unread: 0, mentions: 0 };
        su.unread += 1; if ((m.mentions || []).includes(me())) su.mentions += 1;
        S.st.server_unread[d.server] = su;
      } else {
        S.st.dm_unread[d.channel] = { unread: (S.st.dm_unread[d.channel]?.unread || 0) + 1, mentions: 0 };
        const dm = S.st.dms.find((x) => x.id === d.channel);
        if (dm) { S.st.dms = [dm, ...S.st.dms.filter((x) => x !== dm)]; } else loadState().then(() => { drawRail(); drawSide(); });
      }
      drawRail(); drawSide();
    }
  }));
  offs.push(on("chat:message-edit", (d) => {
    const m = d.message;
    for (const pool of [S.msgs, S.threadMsgs]) {
      const i = pool.findIndex((x) => x.id === m.id);
      if (i >= 0) pool[i] = m;
    }
    if (S.threadMsgs[0]?.id === m.id && !S.threadMsgs[0]._root) S.threadMsgs[0] = { ...m, _root: true };
    if (S.channel?.id === d.channel) {
      for (const [host, inTh] of [[$("[data-msgs]"), false], [$("[data-right] [data-tmsgs]"), true]]) {
        const el = host?.querySelector(`[data-msg="${m.id}"]`);
        if (!el) continue;
        const pool = inTh ? S.threadMsgs : S.msgs;
        const idx = pool.findIndex((x) => x.id === m.id);
        const tmp = document.createElement("div");
        tmp.innerHTML = msgHtml(inTh && idx === 0 && pool[0]._root ? pool[0] : m, idx > 0 ? pool[idx - 1] : null, inTh);
        const n = tmp.firstElementChild;
        el.replaceWith(n);
        bindMsgs(n, inTh);
      }
      if (S.channel.kind === "forum") refreshForum();
    }
  }));
  offs.push(on("chat:typing", (d) => {
    if (d.thread) return;
    (S.typing[d.channel] = S.typing[d.channel] || {})[d.user] = Date.now();
    drawTyping();
    setTimeout(drawTyping, 5200);
  }));
  offs.push(on("chat:presence", (d) => {
    if (!S.st) return;
    const set = new Set(S.st.online);
    d.online ? set.add(d.user) : set.delete(d.user);
    S.st.online = [...set];
    drawSide(); if (S.right === "members") drawRight();
    if (!S.channel) drawHomeMain();
  }));
  offs.push(on("chat:voice", (d) => {
    S.voiceMap[d.channel] = d.participants;
    drawSide();
    if (S.channel?.id === d.channel) {
      if (S.channel.kind === "voice" || S.channel.kind === "stage") drawVoiceMain(); else drawTextMain();
    }
  }));
  offs.push(on("chat:server", async (d) => {
    await loadState();
    if (d.deleted && S.view === d.server) { await select("home"); return; }
    if (S.view === d.server) { await loadServer(d.server); if (!S.server.channels.some((c) => c.id === S.channel?.id)) S.channel = S.server.channels[0] || null; }
    drawRail(); drawSide();
  }));
  offs.push(on("chat:thread", (d) => {
    if (S.server?.server.id === d.server) refreshServerSoon();
    if (S.channel?.id === d.channel && S.channel.kind === "forum") refreshForum();
  }));
  offs.push(on("chat:dms", async () => { await loadState(); drawRail(); drawSide(); }));
  offs.push(voice.subscribe(() => {
    if (S.fs) { if (!voice.channel) exitFullscreen(); else drawTiles(S.fs); }
    if (!body.isConnected) return;
    drawVoiceBox(); drawMe();
    const c = S.channel;
    if (c && (c.kind === "voice" || c.kind === "stage")) drawVoiceMain();
    else if (c && voice.channel?.id === c.id) { const pane = $("[data-callpane]"); if (pane) drawTiles(pane); else drawTextMain(); }
    else if (c && !voice.channel && $("[data-callpane]")) drawTextMain();
  }));
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearInterval(tick);
    offs.forEach((f) => { try { f && f(); } catch { /* ignore */ } });
    document.removeEventListener("fullscreenchange", onFsChange); document.removeEventListener("keydown", onFsKey);
    if (S.fs) exitFullscreen();
    if (body.__chatCleanup === dispose) body.__chatCleanup = null;
  };
  body.__chatCleanup = dispose;
  const tick = setInterval(() => {
    if (!body.isConnected) { dispose(); if (window.__rmmChatView) window.__rmmChatView = null; }
  }, 2000);

  // ================================================================ start
  (async () => {
    await ensureBound();
    try { await loadState(); } catch (e) { $("[data-main]").innerHTML = `<div class="chat-empty">${esc(e.message)}</div>`; return; }
    const target = win?.props?.target;
    if (!(target && await jumpTo(target))) await select(S.st.servers[0]?.id || "home");
    const join = win?.props?.join;
    if (join && S.channel?.id === join) joinVoice(S.channel);
  })();
}
