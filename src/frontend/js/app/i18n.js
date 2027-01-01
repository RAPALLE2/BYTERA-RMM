// i18n.js
// -------
// Simple translation system. The rest of the code calls t("key") and
// gets the text in the currently set language back.
//
// Change the language: setLanguage("en") or setLanguage("de").
// The current language is also remembered in localStorage so that it survives
// a page reload.

// --- dynamic translations ------------------------------------------------
// All texts used to be hard-coded here. Now they come from "lang" folders
// (Kern: backend/lang/<locale>.json, je Modul: modules/*/<name>/lang/<locale>.json)
// and are delivered merged by the backend. File name = locale, e.g. de_DE.
// A new file (e.g. zb_ZB.json) appears automatically in the language selection.
//
// Active language as SHORT CODE (de, en, zb) - derived from the locale (de_DE -> de).
// "translations" is filled at runtime (loadLocale) and kept as a buffer in localStorage
// so that the user interface is translated at once before the fetch returns.

const translations = {};        // short code -> { key: text }
const phrases = {};             // short code -> { "English UI text": translation } (see autotrans.js)
const _langListeners = new Set();
let _localeOfCode = {};         // short code -> full locale (de -> de_DE)
let _available = [];            // [{code: "de_DE", label: "Deutsch"}, ...]

const shortOf = (locale) => (locale || "").split(/[_-]/)[0].toLowerCase();

// Load buffered translations from localStorage (head start before the fetch).
try {
  const cached = JSON.parse(localStorage.getItem("rmm_lang_cache") || "{}");
  if (cached && typeof cached === "object") {
    for (const [code, obj] of Object.entries(cached)) {
      if (obj && typeof obj === "object") translations[code] = obj;
    }
  }
  const pc = JSON.parse(localStorage.getItem("rmm_phrase_cache") || "{}");
  if (pc && typeof pc === "object") {
    for (const [code, obj] of Object.entries(pc)) if (obj && typeof obj === "object") phrases[code] = obj;
  }
} catch { /* never mind */ }

function _persistCache() {
  try { localStorage.setItem("rmm_lang_cache", JSON.stringify(translations)); } catch { /* never mind */ }
  try { localStorage.setItem("rmm_phrase_cache", JSON.stringify(phrases)); } catch { /* never mind */ }
}

// Phrase dictionary of a language (English text -> translation), used by autotrans.js
// for texts written directly in English in the source (module apps, server messages).
export function getPhrases(lang) {
  return phrases[shortOf(lang || currentLang)] || {};
}

// Called after the language or its strings changed (autotrans re-applies itself).
export function onLanguageChange(fn) {
  _langListeners.add(fn);
  return () => _langListeners.delete(fn);
}
function _notifyLang() {
  for (const fn of _langListeners) { try { fn(currentLang); } catch (e) { try { console.error(e); } catch { /* ignore */ } } }
}

// Fetch the list of available languages (for the dropdown in the settings).
export async function loadAvailableLanguages() {
  try {
    const r = await fetch("/api/auth/languages");
    if (!r.ok) throw new Error(String(r.status));
    const data = await r.json();
    _available = Array.isArray(data.languages) ? data.languages : [];
    for (const l of _available) _localeOfCode[shortOf(l.code)] = l.code;
  } catch { /* offline or similar -> only what is already known */ }
  return _available;
}

export function availableLanguages() { return _available.slice(); }

// Load and install the strings of a locale (or a short code).
export async function loadLocale(codeOrLocale) {
  const locale = _localeOfCode[shortOf(codeOrLocale)] || codeOrLocale;
  const short = shortOf(locale);
  try {
    const r = await fetch("/api/auth/lang/" + encodeURIComponent(locale));
    if (!r.ok) throw new Error(String(r.status));
    const data = await r.json();
    translations[short] = data.strings || {};
    phrases[short] = data.phrases || {};
    _localeOfCode[short] = locale;
    _persistCache();
    if (short === currentLang) _notifyLang();
  } catch (e) {
    // If the language is missing (offline), the buffer or the fallback stays active.
    if (!translations[short]) translations[short] = translations[short] || {};
  }
  return translations[short];
}

// On start: load the available languages + the active language (and the fallback)
// safely, THEN redraw the user interface (by the caller).
export async function initLanguages(active) {
  await loadAvailableLanguages();
  const want = active || currentLang;
  await loadLocale("en");                       // fallback language (English) always available
  if (shortOf(want) !== "en") await loadLocale(want);
  setLanguage(want);
  return currentLang;
}

let currentLang = shortOf(localStorage.getItem("rmm_lang") || "en");

export function setLanguage(lang) {
  // Accepts a short code ("de") OR a full locale ("de_DE").
  currentLang = shortOf(lang) || "en";
  localStorage.setItem("rmm_lang", currentLang);
  if (_localeOfCode[currentLang]) localStorage.setItem("rmm_locale", _localeOfCode[currentLang]);
  try { document.documentElement.lang = currentLang; } catch { /* ignore */ }
  _notifyLang();
  // strings of a language that was not loaded yet (e.g. switched in the profile)
  if (currentLang !== "en" && !Object.keys(phrases[currentLang] || {}).length && !_loadingPhrases.has(currentLang)) {
    _loadingPhrases.add(currentLang);
    loadLocale(currentLang).finally(() => _loadingPhrases.delete(currentLang));
  }
}
const _loadingPhrases = new Set();

export function getLanguage() {
  return currentLang;
}

export function getLocale() {
  return _localeOfCode[currentLang] || localStorage.getItem("rmm_locale") || currentLang;
}

// Translates a key. Falls back to English (then German), then to the key
// itself if a translation is missing (so you see at once what is still missing).
export function t(key, vars) {
  let text = translations[currentLang]?.[key] ?? translations.en?.[key] ?? translations.de?.[key] ?? key;
  // Fill placeholders of the form {name}. Without that every message with
  // numbers or names would have to be built via string concatenation - and that is
  // exactly where experience shows half of it stays untranslated.
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.split(`{${k}}`).join(String(v));
    }
  }
  return text;
}

// Small OS symbol (emoji) depending on the platform - for the status/client display
// Small OS symbol depending on the platform/distribution. Gets platform (e.g.
// "Linux", "Windows") and optionally release (e.g. "Ubuntu 22.04", "Windows 11").
// Since there are no official emoji for every distribution, we use
// characteristic symbols that make the systems easy to tell apart.
export function osIcon(platform, release = "") {
  const p = (platform || "").toLowerCase();
  const r = (release || "").toLowerCase();
  const both = p + " " + r;

  if (p === "android") return "🤖";
  if (p === "ios") return "📱";
  // --- recognize Linux distributions by the release string ---
  if (both.includes("debian")) return "🌀";        // Debian (spiral ~ logo)
  if (both.includes("ubuntu")) return "🟠";        // Ubuntu (orange circle)
  if (both.includes("proxmox") || both.includes("pve")) return "🧱"; // Proxmox VE
  if (both.includes("raspbian") || both.includes("raspberry")) return "🍓"; // Raspberry Pi OS
  if (both.includes("fedora")) return "🎩";        // Fedora (Hut)
  if (both.includes("arch")) return "🏹";          // Arch (bow)
  if (both.includes("centos") || both.includes("red hat") || both.includes("rhel")) return "🎯"; // RHEL/CentOS
  if (both.includes("suse")) return "🦎";          // (open)SUSE (chameleon)
  if (both.includes("alpine")) return "🏔️";        // Alpine

  // --- Windows versions ---
  if (p.includes("windows")) {
    if (r.includes("11")) return "🪟";             // Windows 11
    if (r.includes("10")) return "🪟";             // Windows 10
    if (r.includes("server")) return "🖥️";         // Windows Server
    return "🪟";
  }

  // --- macOS ---
  if (p.includes("darwin") || p.includes("mac")) return "🍎";

  // --- generic Linux / fallback ---
  if (p.includes("linux")) return "🐧";
  return "💻";
}

// Human-readable OS name (e.g. "Ubuntu 22.04" instead of "Linux") for the display.
export function osLabel(platform, release = "") {
  const r = (release || "").trim();
  const p = (platform || "").trim();
  // If the release string already contains the distribution name, take that
  if (r && /ubuntu|debian|proxmox|raspbian|fedora|arch|centos|suse|alpine|windows|^(android|ios|ipados|macos)\b/i.test(r)) {
    return r;
  }
  return [p, r].filter(Boolean).join(" ") || "?";
}
