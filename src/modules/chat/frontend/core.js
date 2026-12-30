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

// Without any STUN server only local addresses are exchanged, which fails as
// soon as the participants are behind different routers (black video, no sound).
const DEFAULT_ICE = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];

async function iceConfig() {
  if (!_ice) { try { _ice = await api("/config"); } catch { _ice = { iceServers: [] }; } }
  const list = _ice.iceServers || [];
  return { iceServers: list.some((x) => String(x.urls).startsWith("stun")) ? list : [...DEFAULT_ICE, ...list] };
}

/** "new" | "connecting" | "connected" | "failed" | … for a participant (tile label). */
export function peerState(uid) {
  const e = _pcs.get(uid);
  return e?.pc ? e.pc.connectionState : "";
}
// Diagnosis in the browser console: __rmmChatRtc()
const _sig = { sent: 0, recv: 0, last: "", log: [] };
if (typeof window !== "undefined") window.__rmmChatRtc = () => ({
  channel: voice.channel?.id, me: voice.me, signals: { ..._sig },
  peers: [..._pcs.entries()].map(([uid, e]) => ({ uid, conn: e.pc.connectionState, ice: e.pc.iceConnectionState,
    gather: e.pc.iceGatheringState, sig: e.pc.signalingState, polite: e.polite, queued: e.cands.length,
    senders: e.pc.getSenders().map((x) => x.track?.kind || "-"), receivers: e.pc.getReceivers().map((x) => x.track.kind + (x.track.muted ? "/muted" : "")) })),
});
/** Which network paths this browser can offer: host (LAN), srflx (public address via
 *  STUN), relay (TURN). Explains why calls between two networks fail. */
export async function connectionTest() {
  const cfg = await iceConfig();
  const pc = new RTCPeerConnection(cfg);
  pc.createDataChannel("probe");
  const found = { host: 0, srflx: 0, relay: 0 }, ips = new Set(), errors = [];
  pc.onicecandidate = (e) => {
    const c = e.candidate;
    if (!c) return;
    const type = c.type || (/ typ (\w+)/.exec(c.candidate) || [])[1];
    found[type] = (found[type] || 0) + 1;
    if (type === "srflx" || type === "relay") ips.add(c.address || (c.candidate.split(" ")[4]));
  };
  pc.onicecandidateerror = (e) => { if (errors.length < 6) errors.push(`${e.url || ""} ${e.errorCode || ""} ${e.errorText || ""}`.trim()); };
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((r) => {
    const t = setTimeout(r, 8000);
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); r(); } };
  });
  pc.close();
  const urls = cfg.iceServers.flatMap((x) => [].concat(x.urls));
  return { ...found, publicIp: [...ips], errors, servers: urls, turn: urls.some((u) => String(u).startsWith("turn")) };
}

/** Candidate types of the active pair per peer ("host"/"srflx"/"relay"), for the diagnosis. */
async function pairInfo(pc) {
  try {
    const st = await pc.getStats();
    let pair = null;
    st.forEach((r) => { if (r.type === "transport" && r.selectedCandidatePairId) pair = st.get(r.selectedCandidatePairId); });
    if (!pair) st.forEach((r) => { if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") pair = r; });
    const kinds = { local: [], remote: [] };
    st.forEach((r) => { if (r.type === "local-candidate") kinds.local.push(r.candidateType); if (r.type === "remote-candidate") kinds.remote.push(r.candidateType); });
    return { pair: pair ? `${st.get(pair.localCandidateId)?.candidateType} ↔ ${st.get(pair.remoteCandidateId)?.candidateType}` : "none",
      local: [...new Set(kinds.local)], remote: [...new Set(kinds.remote)],
      sentKB: Math.round((pair?.bytesSent || 0) / 1024), recvKB: Math.round((pair?.bytesReceived || 0) / 1024) };
  } catch { return {}; }
}
if (typeof window !== "undefined") window.__rmmChatRtcStats = async () => {
  const out = {};
  for (const [uid, e] of _pcs.entries()) out[uid] = { conn: e.pc.connectionState, ...(await pairInfo(e.pc)) };
  return out;
};

export const hasTurn = () => (_ice?.iceServers || []).some((x) => String(x.urls).startsWith("turn"));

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
  if (!entry.ready) return;              // polite side: wait for the first offer (see makePeer)
  const want = localTracks();
  const senders = entry.pc.getSenders();
  for (const s of senders) {
    if (s.track && !want.some(([t]) => t === s.track)) { try { entry.pc.removeTrack(s); } catch { /* ignore */ } }
  }
  for (const [t, s] of want) {
    if (!senders.some((x) => x.track === t)) { try { entry.pc.addTrack(t, s); } catch { /* ignore */ } }
  }
}

// ---------------------------------------------------------------- devices
// Chosen camera / microphone / speaker per browser (device ids are local to
// this machine, so they are NOT in persist.js). "" = system default.
const DEV_KEY = { mic: "rmm_chat_dev_mic", cam: "rmm_chat_dev_cam", spk: "rmm_chat_dev_spk" };
export const devices = {
  get(kind) { try { return localStorage.getItem(DEV_KEY[kind]) || ""; } catch { return ""; } },
  _store(kind, id) { try { id ? localStorage.setItem(DEV_KEY[kind], id) : localStorage.removeItem(DEV_KEY[kind]); } catch { /* ignore */ } },
  /** {mic:[{id,label}], cam:[…], spk:[…], sinkSupported}. Labels need one granted permission. */
  async list() {
    const md = navigator.mediaDevices;
    if (!md?.enumerateDevices) return { mic: [], cam: [], spk: [], sinkSupported: false };
    let all = await md.enumerateDevices();
    if (all.some((d) => d.kind !== "audiooutput" && !d.label)) {
      for (const c of [{ audio: true, video: true }, { audio: true }, { video: true }]) {
        try { const st = await md.getUserMedia(c); st.getTracks().forEach((t) => t.stop()); break; } catch { /* try next */ }
      }
      all = await md.enumerateDevices();
    }
    const pick = (k, fb) => all.filter((d) => d.kind === k && d.deviceId !== "communications")
      .map((d, i) => ({ id: d.deviceId === "default" ? "" : d.deviceId, label: d.label || `${fb} ${i + 1}` }))
      .filter((d, i, arr) => arr.findIndex((x) => x.id === d.id) === i);
    return { mic: pick("audioinput", "Microphone"), cam: pick("videoinput", "Camera"), spk: pick("audiooutput", "Speaker"),
      sinkSupported: typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype };
  },
  /** Apply a new choice; running calls switch immediately. */
  async set(kind, id) {
    this._store(kind, id);
    if (kind === "spk") { for (const el of _audioEls.values()) await applySink(el); return; }
    if (kind === "mic" && voice.local.mic) {
      const st = await getMic();
      st.getAudioTracks().forEach((t) => { t.enabled = !voice.muted; });
      await swapLocal("mic", st);
    }
    if (kind === "cam" && voice.local.cam) await swapLocal("cam", await getCam());
  },
};

async function applySink(el) {
  const id = devices.get("spk");
  if (!el.setSinkId) return;
  try { await el.setSinkId(id || ""); } catch (e) { console.warn("chat: speaker", e); }
}

async function getMic() {
  const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  const id = devices.get("mic");
  try { return await navigator.mediaDevices.getUserMedia({ audio: id ? { ...base, deviceId: { exact: id } } : base }); }
  catch (e) {
    if (!id) throw e;
    devices._store("mic", "");                  // device gone -> default
    return navigator.mediaDevices.getUserMedia({ audio: base });
  }
}

async function getCam() {
  const base = { width: { ideal: 1280 }, height: { ideal: 720 } };
  const id = devices.get("cam");
  try { return await navigator.mediaDevices.getUserMedia({ video: id ? { ...base, deviceId: { exact: id } } : base }); }
  catch (e) {
    if (!id) throw e;
    devices._store("cam", "");
    return navigator.mediaDevices.getUserMedia({ video: base });
  }
}

// ---------------------------------------------------------------- tones
/** Soft marimba-like ringtone. kind "in" = incoming call, "out" = waiting for the other side.
 *  Returns stop(). Respects the user-menu silent mode. */
export function ringtone(kind = "in") {
  if (window.rmmSilent?.()) return () => {};
  let ctx;
  try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return () => {}; }
  const out = ctx.createGain(); out.gain.value = kind === "in" ? 0.55 : 0.3;
  const comp = ctx.createDynamicsCompressor(); out.connect(comp); comp.connect(ctx.destination);
  const el = new Audio();
  try { const dst = ctx.createMediaStreamDestination(); comp.disconnect(); comp.connect(dst); el.srcObject = dst.stream; applySink(el); el.play().catch(() => { comp.disconnect(); comp.connect(ctx.destination); }); } catch { /* plain output */ }
  const note = (f, t, dur = 0.9, vol = 0.22) => {
    for (const [mul, v, type] of [[1, 1, "sine"], [2, 0.18, "sine"], [3.99, 0.06, "sine"], [1, 0.12, "triangle"]]) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type; o.frequency.value = f * mul;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol * v, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur / (mul > 1.5 ? 2.5 : 1));
      o.connect(g); g.connect(out); o.start(t); o.stop(t + dur + 0.05);
    }
  };
  // E5 G#5 B5 E6 ... B5  (incoming) / two soft low notes (outgoing)
  const IN = [[659.3, 0], [830.6, 0.16], [987.8, 0.32], [1318.5, 0.48], [987.8, 0.8], [1318.5, 0.96]];
  const OUT = [[523.3, 0, 1.1, 0.16], [659.3, 0.42, 1.3, 0.14]];
  let on = true;
  const play = () => {
    if (!on) return;
    const t = ctx.currentTime + 0.05;
    for (const [f, d, dur, vol] of kind === "in" ? IN : OUT) note(f, t + d, dur, vol);
  };
  play();
  const timer = setInterval(play, kind === "in" ? 2600 : 3200);
  return () => { on = false; clearInterval(timer); try { el.pause(); } catch { /* ignore */ } setTimeout(() => { try { ctx.close(); } catch { /* ignore */ } }, 200); };
}

/** Test tone on the chosen speaker. */
export async function testSpeaker() {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const dst = ctx.createMediaStreamDestination();
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.frequency.value = 660; g.gain.value = 0.15;
  o.connect(g); g.connect(dst);
  const el = new Audio();
  el.srcObject = dst.stream;
  await applySink(el);
  o.start(); await el.play().catch(() => {});
  setTimeout(() => { o.stop(); el.pause(); ctx.close(); }, 700);
}

/** Live microphone level 0..1 for the settings dialog; returns stop(). */
export async function micMeter(deviceId, onLevel) {
  const st = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const an = ctx.createAnalyser(); an.fftSize = 512;
  ctx.createMediaStreamSource(st).connect(an);
  const buf = new Uint8Array(an.fftSize);
  let run = true;
  const loop = () => {
    if (!run) return;
    an.getByteTimeDomainData(buf);
    let m = 0; for (const v of buf) m = Math.max(m, Math.abs(v - 128));
    onLevel(Math.min(1, m / 90));
    requestAnimationFrame(loop);
  };
  loop();
  return () => { run = false; st.getTracks().forEach((t) => t.stop()); ctx.close(); };
}

function playRemote(uid, stream) {
  let el = _audioEls.get(uid);
  if (!el) {
    el = document.createElement("audio");
    el.autoplay = true;
    el.style.display = "none";
    document.body.appendChild(el);
    _audioEls.set(uid, el);
    applySink(el);
  }
  el.srcObject = stream;
  el.muted = voice.deaf;
  el.play?.().catch(() => {});
}

const _pending = new Map();        // user id -> Promise<entry> while the connection is being created

async function peer(uid) {
  if (_pcs.has(uid)) return _pcs.get(uid);
  // Several signals can arrive at the same time: create exactly ONE connection per user.
  if (_pending.has(uid)) return _pending.get(uid);
  const p = (async () => {
    const cfg = await iceConfig();
    if (_pcs.has(uid)) return _pcs.get(uid);
    return makePeer(uid, cfg);
  })();
  _pending.set(uid, p);
  try { return await p; } finally { _pending.delete(uid); }
}

/** Safety net: an offer that got no answer within 6 s is rolled back and sent again. */
function watchOffer(uid, entry) {
  const sdp = entry.pc.localDescription?.sdp;
  clearTimeout(entry.watch);
  entry.watch = setTimeout(async () => {
    const pc = entry.pc;
    if (_pcs.get(uid) !== entry || pc.signalingState !== "have-local-offer" || pc.localDescription?.sdp !== sdp) return;
    console.warn("[chat] offer to", uid, "unanswered - renegotiating");
    try {
      await pc.setLocalDescription({ type: "rollback" });
      entry.makingOffer = true;
      await pc.setLocalDescription();
      send(uid, { description: pc.localDescription });
      watchOffer(uid, entry);
    } catch (e) { console.warn("[chat] renegotiate", e); } finally { entry.makingOffer = false; }
  }, 6000);
}

function makePeer(uid, cfg) {
  const pc = new RTCPeerConnection(cfg);
  const polite = String(voice.me) < String(uid);
  // Both sides adding their tracks at once makes both send an offer ("glare"). The
  // polite side then rolls its offer back - and Chrome gathers no ICE candidates for
  // the answer afterwards: no connection, black video, no sound. So the polite side
  // adds its tracks only after the first offer arrived (or after 1.5 s, when the
  // other side has nothing to send).
  const entry = { pc, polite, makingOffer: false, ignoreOffer: false, cands: [], ready: !polite };
  _pcs.set(uid, entry);
  if (polite) setTimeout(() => { if (!entry.ready && _pcs.get(uid) === entry) { entry.ready = true; syncTracks(entry); } }, 1500);
  pc.onicecandidate = (e) => { if (e.candidate) send(uid, { candidate: e.candidate }); };
  pc.onnegotiationneeded = async () => {
    try {
      entry.makingOffer = true;
      await pc.setLocalDescription();
      send(uid, { description: pc.localDescription });
      watchOffer(uid, entry);
    } catch (e) { console.warn("[chat] negotiation", e); } finally { entry.makingOffer = false; }
  };
  pc.ontrack = (e) => {
    const st = voice.streams[uid] || new MediaStream();
    if (!st.getTracks().includes(e.track)) st.addTrack(e.track);
    e.track.onended = () => { st.removeTrack(e.track); changed(); };
    // A sender that stops (camera off, screen sharing ended) only mutes the track
    // on this side - the tiles hide muted video tracks.
    e.track.onmute = () => changed();
    e.track.onunmute = () => { playRemote(uid, st); changed(); };
    voice.streams[uid] = st;
    playRemote(uid, st);
    changed();
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed") {
      console.warn("[chat] connection to", uid, "failed - a TURN server is probably needed (module settings)");
      try { pc.restartIce(); } catch { /* ignore */ }
    }
    changed();
  };
  syncTracks(entry);
  return entry;
}

function send(to, data) {
  if (!voice.channel) return;
  _sig.sent += 1; _sig.last = "sent " + (data.description?.type || "candidate");
  _sig.log.push("> " + (data.description?.type || String(data.candidate?.candidate || "").split(" ").slice(4, 8).join(" "))); if (_sig.log.length > 40) _sig.log.shift();
  dashboardSocket.emit("chat:rtc", { channel: voice.channel.id, to, data });
}

// Signals of one peer MUST be handled one after another: the other side sends its
// answer and right after that its own offer. Handled in parallel, the offer saw the
// state "have-local-offer" (answer not applied yet), was taken for a collision and
// dropped - that side's microphone / camera / screen never arrived (one-way audio).
const _queues = new Map();          // user id -> Promise chain
on("chat:rtc", (msg) => {
  const from = msg?.from;
  const prev = _queues.get(from) || Promise.resolve();
  const next = prev.then(() => handleSignal(msg)).catch((e) => console.warn("[chat] signal", e));
  _queues.set(from, next);
});

async function handleSignal({ from, channel, data }) {
  _sig.recv += 1; _sig.last = "recv " + (data?.description?.type || "candidate");
  _sig.log.push("< " + (data?.description?.type || String(data?.candidate?.candidate || "").split(" ").slice(4, 8).join(" "))); if (_sig.log.length > 40) _sig.log.shift();
  if (!voice.channel || channel !== voice.channel.id || !data) return;
  const entry = await peer(from);
  const pc = entry.pc;
  try {
    if (data.description) {
      // perfect negotiation (W3C example): an offer only collides if we are really making one
      const readyForOffer = !entry.makingOffer && (pc.signalingState === "stable" || entry.settingAnswer);
      const collision = data.description.type === "offer" && !readyForOffer;
      entry.ignoreOffer = !entry.polite && collision;
      if (entry.ignoreOffer) return;
      entry.settingAnswer = data.description.type === "answer";
      try { await pc.setRemoteDescription(data.description); } finally { entry.settingAnswer = false; }
      for (const c of entry.cands.splice(0)) { try { await pc.addIceCandidate(c); } catch { /* stale */ } }
      if (data.description.type === "offer") {
        await pc.setLocalDescription();
        send(from, { description: pc.localDescription });
        if (!entry.ready) { entry.ready = true; syncTracks(entry); }   // now add our own tracks (renegotiates)
      }
    } else if (data.candidate) {
      // Candidates can overtake the offer: keep them until the description is set.
      if (!pc.remoteDescription) { entry.cands.push(data.candidate); return; }
      try { await pc.addIceCandidate(data.candidate); } catch (e) { if (!entry.ignoreOffer) throw e; }
    }
  } catch (e) { _sig.log.push("! " + e.message); console.warn("[chat] signaling", e); }
}

function closePeer(uid) {
  const e = _pcs.get(uid);
  if (e) { clearTimeout(e.watch); try { e.pc.close(); } catch { /* ignore */ } _pcs.delete(uid); }
  _queues.delete(uid);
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
  _pending.clear();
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
    voice.local.mic = await getMic();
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

/** Exchange the device of a running stream: replaceTrack keeps the connection as it is. */
async function swapLocal(kind, stream) {
  const old = voice.local[kind];
  const oldT = old?.getTracks()[0], newT = stream.getTracks()[0];
  let done = !!oldT;
  for (const e of _pcs.values()) {
    const snd = e.pc.getSenders().find((x) => x.track === oldT);
    if (!snd) { done = false; continue; }
    try { await snd.replaceTrack(newT); e.pc.getSenders(); } catch { done = false; }
  }
  if (!done) return setLocal(kind, stream);
  // keep the stream id the peers know, so only the track changes
  old.removeTrack(oldT); old.addTrack(newT); oldT.stop();
  newT.onended = () => { if (voice.local[kind] === old) setLocal(kind, null); };
  changed();
}

async function setLocal(kind, stream) {
  voice.local[kind]?.getTracks().forEach((t) => t.stop());
  voice.local[kind] = stream;
  if (stream) stream.getTracks().forEach((t) => { t.onended = () => { if (voice.local[kind] === stream) setLocal(kind, null); }; });
  for (const e of _pcs.values()) syncTracks(e);
  pushState(); changed();
}

voice.toggleCamera = async () => {
  if (voice.local.cam) return setLocal("cam", null);
  try { await setLocal("cam", await getCam()); }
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
