// Audio player module: init script. Handles the return from the Spotify login
// (OAuth redirect with ?code=...), which used to run in the core at page start.

import { handleSpotifyCallback } from "./spotify.js";

export async function init() {
  try { await handleSpotifyCallback(); } catch { /* no callback or not signed in */ }
}
