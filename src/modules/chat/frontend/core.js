// core.js (module "chat") - shared client core
// ---------------------------------------------------------------------------
// One instance per browser tab (ES modules are singletons), used by the global
// init.js AND the chat window app.js:
//   api(path, opts)     REST against /api/chat
//   ensureBound()       binds the dashboard socket to the login (needed for
//                       every chat event and for the signaling)
//   on(event, fn)       chat socket events (chat:message, chat:voice, ...)
//   voice               the voice engine: keeps running when the chat window
//                       is closed (like Discord's voice bar)
//
// Voice: WebRTC mesh - every participant has one RTCPeerConnection per other
// participant ("perfect negotiation": the one with the smaller user id is
// polite). Signaling goes through the backend ("chat:rtc"), which only relays
// between two participants of the same channel. Stage channels: only
// speakers send audio/video, the audience only receives.

import { getToken } from "/js/app/api.js";
import { dashboardSocket } from "/js/app/socket.js";

export async function api(path, opts = {}) {
  const headers = { Authorization: "Bearer " + (getToken() || "") };
  let body = opts.body;
  if (body !== undefined && !(body instanceof FormData)) { headers["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  const res = await fetch("/api/chat" + path, { method: opts.method || "GET", headers, body });
  if (!res.ok) {
    let m = res.statusText;
    try { const j = await res.json(); m = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail); } catch { /* ignore */ }
    throw new Error(m);
  }
  return opts.raw ? res : res.json();
}

// ------------------------------------------------------------------ socket binding
let _bound = "";
export async function ensureBound() {
  const sid = dashboardSocket.id;
  if (!sid || sid === _bound) return !!sid;
  try { await api("/bind", { method: "POST", body: { sid } }); _bound = sid; return true; } catch { return false; }
}
dashboardSocket.on("connect", () => { _bound = ""; setTimeout(ensureBound, 300); });

const _subs = new Map();
export function on(event, fn) {
  if (!_subs.has(event)) {
    _subs.set(event, new Set());
    dashboardSocket.on(event, (d) => { for (const f of _subs.get(event) || []) { try { f(d); } catch (e) { console.error(e); } } });
  }
  _subs.get(event).add(fn);
  return () => _subs.get(event)?.delete(fn);
}

// ------------------------------------------------------------------ files (with auth)
const _blobs = new Map();
export async function fileUrl(id) {
  if (_blobs.has(id)) return _blobs.get(id);
  const r = await api(`/files/${encodeURIComponent(id)}`, { raw: true });
  const u = URL.createObjectURL(await r.blob());
  _blobs.set(id, u);
  return u;
}

// ------------------------------------------------------------------ voice engine
const listeners = new Set();
export const voice = {
  channel: null,          // channel object while connected
  me: null,
  participants: [],       // [{user, muted, deaf, video, screen, speaker, hand}]
  streams: {},            // user id -> MediaStream (remote)
  local: { mic: null, cam: null, screen: null },
  muted: false, deaf: false,
  error: "",
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
};
const changed = () => { for (const f of listeners) { try { f(voice); } catch (e) { console.error(e); } } };

let _ice = null;
const _pcs = new Map();          // user id -> {pc, polite, makingOffer, ignoreOffer}
const _audioEls = new Map();      // user id -> <audio>

async function iceConfig() {
  if (!_ice) { try { _ice = await api("/config"); } catch { _ice = { iceServers: [] }; } }
  return { iceServers: _ice.iceServers || [] };
}

function amSpeaker() {
  if (!voice.channel || voice.channel.kind !== "stage") return true;
  return !!voice.participants.find((p) => p.user === voice.me)?.speaker;
}

function localTracks() {
  if (!amSpeaker()) return [];
  const out = [];
  for (const s of [voice.local.mic, voice.local.cam, voice.local.screen]) if (s) for (const t of s.getTracks()) out.push([t, s]);
  return out;
}

function syncTracks(entry) {
  const want = localTracks();
  const senders = entry.pc.getSenders();
  for (const s of senders) {
    if (s.track && !want.some(([t]) => t === s.track)) { try { entry.pc.removeTrack(s); } catch { /* ignore */ } }
  }
  for (const [t, s] of want) {
    if (!senders.some((x) => x.track === t)) { try { entry.pc.addTrack(t, s); } catch { /* ignore */ } }
  }
}

function playRemote(uid, stream) {
  let el = _audioEls.get(uid);
  if (!el) {
    el = document.createElement("audio");
    el.autoplay = true;
    el.style.display = "none";
    document.body.appendChild(el);
    _audioEls.set(uid, el);
  }
  el.srcObject = stream;
  el.muted = voice.deaf;
  el.play?.().catch(() => {});
}

async function peer(uid) {
  if (_pcs.has(uid)) return _pcs.get(uid);
  const pc = new RTCPeerConnection(await iceConfig());
  const entry = { pc, polite: String(voice.me) < String(uid), makingOffer: false, ignoreOffer: false };
  _pcs.set(uid, entry);
  pc.onicecandidate = (e) => { if (e.candidate) send(uid, { candidate: e.candidate }); };
  pc.onnegotiationneeded = async () => {
    try {
      entry.makingOffer = true;
      await pc.setLocalDescription();
      send(uid, { description: pc.localDescription });
    } catch (e) { console.warn("[chat] negotiation", e); } finally { entry.makingOffer = false; }
  };
  pc.ontrack = (e) => {
    const st = voice.streams[uid] || new MediaStream();
    if (!st.getTracks().includes(e.track)) st.addTrack(e.track);
    e.track.onended = () => { st.removeTrack(e.track); changed(); };
    voice.streams[uid] = st;
    playRemote(uid, st);
    changed();
  };
  pc.onconnectionstatechange = () => { if (["failed"].includes(pc.connectionState)) { try { pc.restartIce(); } catch { /* ignore */ } } changed(); };
  syncTracks(entry);
  return entry;
}

function send(to, data) {
  if (!voice.channel) return;
  dashboardSocket.emit("chat:rtc", { channel: voice.channel.id, to, data });
}

on("chat:rtc", async ({ from, channel, data }) => {
  if (!voice.channel || channel !== voice.channel.id || !data) return;
  const entry = await peer(from);
  const pc = entry.pc;
  try {
    if (data.description) {
      const collision = data.description.type === "offer" && (entry.makingOffer || pc.signalingState !== "stable");
      entry.ignoreOffer = !entry.polite && collision;
      if (entry.ignoreOffer) return;
      await pc.setRemoteDescription(data.description);
      if (data.description.type === "offer") {
        await pc.setLocalDescription();
        send(from, { description: pc.localDescription });
      }
    } else if (data.candidate) {
      try { await pc.addIceCandidate(data.candidate); } catch (e) { if (!entry.ignoreOffer) throw e; }
    }
  } catch (e) { console.warn("[chat] signaling", e); }
});

function closePeer(uid) {
  const e = _pcs.get(uid);
  if (e) { try { e.pc.close(); } catch { /* ignore */ } _pcs.delete(uid); }
  const a = _audioEls.get(uid);
  if (a) { a.srcObject = null; a.remove(); _audioEls.delete(uid); }
  delete voice.streams[uid];
}

async function applyParticipants(list) {
  voice.participants = list || [];
  const ids = new Set(voice.participants.map((p) => p.user));
  if (!ids.has(voice.me)) { await cleanup(); return; }        // kicked / left elsewhere
  for (const uid of [..._pcs.keys()]) if (!ids.has(uid)) closePeer(uid);
  for (const p of voice.participants) {
    if (p.user === voice.me) continue;
    const e = await peer(p.user);
    syncTracks(e);
  }
  changed();
}

on("chat:voice", (d) => {
  if (voice.channel && d.channel === voice.channel.id) applyParticipants(d.participants);
});

async function cleanup() {
  for (const uid of [..._pcs.keys()]) closePeer(uid);
  for (const k of ["mic", "cam", "screen"]) { voice.local[k]?.getTracks().forEach((t) => t.stop()); voice.local[k] = null; }
  voice.channel = null;
  voice.participants = [];
  changed();
}

function pushState() {
  dashboardSocket.emit("chat:voice-state", {
    muted: voice.muted, deaf: voice.deaf, video: !!voice.local.cam, screen: !!voice.local.screen,
  });
}

voice.join = async (channel, me) => {
  if (voice.channel?.id === channel.id) return;
  if (voice.channel) await voice.leave();
  voice.error = "";
  voice.me = me;
  await ensureBound();
  try {
    voice.local.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    voice.error = "Microphone not available: " + e.message + " (needs HTTPS or localhost)";
    voice.local.mic = null;
  }
  if (voice.local.mic) voice.local.mic.getAudioTracks().forEach((t) => { t.enabled = !voice.muted; });
  voice.channel = channel;
  try {
    const r = await api(`/voice/${encodeURIComponent(channel.id)}/join`, { method: "POST", body: { sid: dashboardSocket.id } });
    await applyParticipants(r.participants);
    pushState();
  } catch (e) {
    voice.error = e.message;
    await cleanup();
    throw e;
  }
};

voice.leave = async () => {
  if (!voice.channel) return;
  try { await api("/voice/leave", { method: "POST" }); } catch { /* ignore */ }
  await cleanup();
};

voice.toggleMute = () => {
  voice.muted = !voice.muted;
  voice.local.mic?.getAudioTracks().forEach((t) => { t.enabled = !voice.muted; });
  pushState(); changed();
};

voice.toggleDeaf = () => {
  voice.deaf = !voice.deaf;
  for (const el of _audioEls.values()) el.muted = voice.deaf;
  if (voice.deaf && !voice.muted) voice.toggleMute(); else { pushState(); changed(); }
};

async function setLocal(kind, stream) {
  voice.local[kind]?.getTracks().forEach((t) => t.stop());
  voice.local[kind] = stream;
  if (stream) stream.getTracks().forEach((t) => { t.onended = () => { if (voice.local[kind] === stream) setLocal(kind, null); }; });
  for (const e of _pcs.values()) syncTracks(e);
  pushState(); changed();
}

voice.toggleCamera = async () => {
  if (voice.local.cam) return setLocal("cam", null);
  try { await setLocal("cam", await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } })); }
  catch (e) { voice.error = "Camera not available: " + e.message; changed(); }
};

voice.toggleScreen = async () => {
  if (voice.local.screen) return setLocal("screen", null);
  try { await setLocal("screen", await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })); }
  catch (e) { if (e.name !== "NotAllowedError") { voice.error = "Screen sharing not possible: " + e.message; changed(); } }
};

voice.stage = async (action, user) => {
  if (!voice.channel) return;
  const r = await api(`/voice/${encodeURIComponent(voice.channel.id)}/stage`, { method: "POST", body: { action, user } });
  await applyParticipants(r.participants);
};

// Closing the tab: the backend notices the gone socket within a few seconds
// (prune loop) and removes us from the voice channel.
