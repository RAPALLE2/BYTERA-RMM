// spotify.js
// ----------
// Spotify login via OAuth "authorization code + PKCE" - runs completely in the
// browser, WITHOUT a client secret. Requirement: an admin has stored the client ID
// of a Spotify app in the settings and allowed the redirect URI "<server-url>/" in the Spotify
// developer dashboard.
//
// Flow:
//   1. login(): create verifier/challenge, redirect to accounts.spotify.com
//   2. Spotify redirects back to our root URL (?code=...&state=rmm-spotify:...)
//   3. handleSpotifyCallback() (at app boot) exchanges the code for tokens
//   4. getSpotifyToken() returns a valid access token (auto refresh)
import { api } from "/js/app/api.js";
// t() under an alias: "t" is already taken as a local variable name here.
import { t as tr } from "/js/app/i18n.js";

const TOKENS_KEY = "rmm_spotify_tokens";
const PKCE_KEY = "rmm_spotify_pkce";
const STATE_PREFIX = "rmm-spotify:";

const SCOPES = [
  "streaming",                      // Web Playback SDK (Premium)
  "user-read-email", "user-read-private",
  "user-read-playback-state", "user-modify-playback-state",
  "playlist-read-private", "playlist-read-collaborative",
  // For the library in the media hub: read saved songs and albums.
  "user-library-read", "user-top-read",
].join(" ");

let _clientIdCache = null;
let _redirectCache = "";
let _configError = null;
export async function getSpotifyClientId() {
  if (_clientIdCache !== null) return _clientIdCache;
  try {
    const res = await api.getSpotifyConfig();
    _clientIdCache = res.client_id || "";
    _redirectCache = (res.redirect_uri || "").trim();
    _configError = null;
  } catch (e) {
    // Endpoint missing (old backend) or not reachable - do NOT cache it
    // permanently, so it works after a backend update without a reload.
    _clientIdCache = null;
    _configError = e?.message || "unknown";
    return "";
  }
  return _clientIdCache;
}
// For the UI: distinguishes "no client ID stored" from "endpoint missing"
// and returns the redirect URI that MUST be in the Spotify dashboard.
export async function getSpotifyConfigState() {
  const clientId = await getSpotifyClientId();
  return { clientId, error: _configError, redirectUri: await currentRedirectUri() };
}

// The redirect URI must match the entry in the Spotify app CHARACTER FOR CHARACTER
// - otherwise Spotify answers with
// "redirect_uri: Not matching configuration".
// It is NOT maintained separately but derived by the backend from the
// "Full URL" (Settings → General). If nothing is stored there,
// the address under which the dashboard was opened applies.
// Important: Spotify only accepts https:// OR the loopback address
// http://127.0.0.1:<port>/ - an http://<LAN-IP>/ cannot even be entered
// there (see the hint in the audio player and in the settings).
async function currentRedirectUri() {
  if (_clientIdCache === null) { try { await getSpotifyClientId(); } catch {} }
  // The stored URL is taken UNCHANGED (Spotify compares
  // character for character - a forced slash would break a Spotify entry
  // without a slash). Only without a setting do we add "/".
  const uri = _redirectCache || (window.location.origin + "/");
  // Safeguard: in special cases (sandboxed iframe, file://)
  // window.location.origin returns the string "null" - then the URI would be garbage and
  // Spotify reports "No redirect URI configured". Better report it cleanly.
  if (!/^https?:\/\/[^/\s]+(\/\S*)?$/.test(uri)) {
    throw new Error(
      tr("sp_bad_redirect", { uri }));
  }
  return uri;
}
export { currentRedirectUri as spotifyRedirectUri };

// Everything that matters for troubleshooting the login - for the display in the player.
export async function spotifyDiagnostics() {
  const clientId = await getSpotifyClientId();
  let uri = "", uriError = null;
  try { uri = await currentRedirectUri(); }
  catch (e) { uriError = e.message; }
  const loopback = /^http:\/\/127\.0\.0\.1(:\d+)?(\/|$)/.test(uri);
  return {
    clientId, redirectUri: uri, uriError, configError: _configError,
    // Second spelling (with/without slash) - entering both in the Spotify
    // dashboard avoids the most common source of errors.
    altUri: uri.endsWith("/") ? uri.slice(0, -1) : uri + "/",
    fromSetting: !!_redirectCache,
    schemeOk: uri.startsWith("https://") || loopback,
    authorizeUrl: clientId && uri
      ? "https://accounts.spotify.com/authorize?client_id=" + encodeURIComponent(clientId)
        + "&redirect_uri=" + encodeURIComponent(uri) + "&response_type=code…"
      : "",
  };
}

// ---- PKCE helpers ----
function randomString(len) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return [...randomBytes(len)].map((v) => chars[v % chars.length]).join("");
}
// SHA-256 in pure JS. Needed because `crypto.subtle` only exists in a SECURE
// CONTEXT (https:// or localhost). If the dashboard is opened via
// http://<ip>, crypto.subtle is undefined - exactly that was the
// cause of "Cannot read properties of undefined (reading 'digest')"
// at the Spotify login. The fallback returns the same result.
function sha256Bytes(bytes) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
  let h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
           0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const ml = bytes.length * 8;
  const withPad = new Uint8Array((((bytes.length + 9) >> 6) + 1) << 6);
  withPad.set(bytes);
  withPad[bytes.length] = 0x80;
  new DataView(withPad.buffer).setUint32(withPad.length - 4, ml >>> 0, false);
  new DataView(withPad.buffer).setUint32(withPad.length - 8, Math.floor(ml / 4294967296), false);

  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const w = new Uint32Array(64);
  const view = new DataView(withPad.buffer);
  for (let off = 0; off < withPad.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h = [(h[0] + a) >>> 0, (h[1] + b) >>> 0, (h[2] + c) >>> 0, (h[3] + d) >>> 0,
         (h[4] + e) >>> 0, (h[5] + f) >>> 0, (h[6] + g) >>> 0, (h[7] + hh) >>> 0];
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  h.forEach((v, i) => ov.setUint32(i * 4, v, false));
  return out;
}

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Base64Url(text) {
  const data = new TextEncoder().encode(text);
  // Prefer the native (faster, tested) implementation …
  if (globalThis.crypto?.subtle?.digest) {
    try {
      const digest = await crypto.subtle.digest("SHA-256", data);
      return base64Url(new Uint8Array(digest));
    } catch { /* falls back to the JS variant below */ }
  }
  // … otherwise the JS fallback (http:// without a secure context).
  return base64Url(sha256Bytes(data));
}

// Randomness: crypto.getRandomValues exists without a secure context too; only as
// a last resort fall back to Math.random.
function randomBytes(len) {
  const arr = new Uint8Array(len);
  if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(arr);
  else for (let i = 0; i < len; i++) arr[i] = Math.floor(Math.random() * 256);
  return arr;
}

// ---- start the login (redirects the browser to Spotify) ----
export async function spotifyLogin() {
  const clientId = await getSpotifyClientId();
  if (!clientId) throw new Error(tr("u_keine_spotify_client_id_hinterlegt"));
  const verifier = randomString(64);
  const state = STATE_PREFIX + randomString(16);
  // Store the URI used: during the later token exchange EXACTLY the same one
  // MUST be sent, even if the setting was changed
  // in the meantime.
  const redirect = await currentRedirectUri();
  localStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state, redirect }));
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirect,
    scope: SCOPES,
    state,
    code_challenge_method: "S256",
    code_challenge: await sha256Base64Url(verifier),
  });
  window.location.href = "https://accounts.spotify.com/authorize?" + params;
}

// ---- process the callback at app boot ----
export async function handleSpotifyCallback() {
  const q = new URLSearchParams(window.location.search);
  const state = q.get("state") || "";
  if (!state.startsWith(STATE_PREFIX)) return false;
  // Clean the URL right away, whatever happens.
  const cleanUrl = () => history.replaceState({}, "", window.location.pathname);
  const stored = JSON.parse(localStorage.getItem(PKCE_KEY) || "null");
  localStorage.removeItem(PKCE_KEY);
  const code = q.get("code");
  if (q.get("error")) {
    cleanUrl();
    window.notify?.("Spotify login cancelled: " + q.get("error"), "warn");
    return true;
  }
  if (!code || !stored || stored.state !== state) { cleanUrl(); return true; }
  try {
    const clientId = await getSpotifyClientId();
    const res = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: "authorization_code",
        code,
        redirect_uri: stored.redirect || (await currentRedirectUri()),
        code_verifier: stored.verifier,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error_description || data.error || res.status);
    _storeTokens(data);
    window.notify?.("✅ Connected to Spotify", "success");
  } catch (e) {
    window.notify?.("Spotify token exchange failed: " + e.message, "error", 8000);
  }
  cleanUrl();
  return true;
}

function _storeTokens(data) {
  const old = JSON.parse(localStorage.getItem(TOKENS_KEY) || "{}");
  localStorage.setItem(TOKENS_KEY, JSON.stringify({
    access_token: data.access_token,
    refresh_token: data.refresh_token || old.refresh_token,
    expires_at: Date.now() + (data.expires_in || 3600) * 1000 - 60000,
  }));
}

export function spotifyLoggedIn() {
  const t = JSON.parse(localStorage.getItem(TOKENS_KEY) || "null");
  return !!(t && t.refresh_token);
}
export function spotifyLogout() {
  localStorage.removeItem(TOKENS_KEY);
}

// ---- return a valid access token (refresh if needed) ----
export async function getSpotifyToken() {
  const t = JSON.parse(localStorage.getItem(TOKENS_KEY) || "null");
  if (!t) return null;
  if (t.access_token && Date.now() < t.expires_at) return t.access_token;
  try {
    const clientId = await getSpotifyClientId();
    const res = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: "refresh_token",
        refresh_token: t.refresh_token,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error_description || data.error || res.status);
    _storeTokens(data);
    return data.access_token;
  } catch (e) {
    console.warn("[spotify] refresh failed:", e);
    spotifyLogout();
    return null;
  }
}

// ---- small Web API helper ----
export async function spotifyApi(path, opts = {}) {
  const token = await getSpotifyToken();
  if (!token) throw new Error("Not signed in with Spotify");
  const res = await fetch("https://api.spotify.com/v1" + path, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`,
               ...(opts.body ? { "Content-Type": "application/json" } : {}),
               ...(opts.headers || {}) },
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `Spotify-API ${res.status}`);
  return data;
}
