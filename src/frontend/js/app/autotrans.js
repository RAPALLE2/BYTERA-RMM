// autotrans.js
// ------------
// Runtime translation of texts that are written directly in English in the
// source (module apps, dialogs, server messages, module names …). The core uses
// t("key"); everything else is English in the code and is translated here
// with the phrase dictionaries (lang/phrases/<locale>.json of the core and of
// every module, delivered by /api/auth/lang/<locale> as "phrases").
//
//   - English (the source language): only the small en_US dictionary applies
//     (display names of data stored in German, e.g. default groups).
//   - Other language: every text node and the attributes title / placeholder /
//     aria-label / alt (and the value of buttons) are looked up; new or changed
//     content is caught by a MutationObserver before the browser paints it.
//   - Switching back restores the original texts.
//
// Dictionary entries
//   "Save": "Speichern"                          exact text (spaces normalised)
//   "{0} clients online": "{0} Clients online"   placeholders {0}, {1} … for
//                                                variable parts (numbers, names)
// Leading symbols/emoji ("📡 Telemetry") and trailing ":" "…" "." are kept and
// do not need their own entries.
//
// Not translated: <script>/<style>, <textarea>, <pre>, <code>, editable
// content, terminals (.xterm), and everything inside [data-no-i18n] (user data
// such as file contents or command output).
import { getLanguage, getPhrases, onLanguageChange } from "./i18n.js";

const ATTRS = ["title", "placeholder", "aria-label", "alt", "data-tip", "data-title"];
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEXTAREA", "PRE", "CODE", "NOSCRIPT", "SVG", "CANVAS", "IFRAME", "VIDEO", "AUDIO", "KBD", "SAMP"]);
const SKIP_SEL = "[data-no-i18n],[contenteditable=''],[contenteditable='true'],.xterm,.cm-editor,.CodeMirror,.monaco-editor,.ace_editor,.terminal,.term";

let lang = "en";
let exact = new Map();          // normalised English -> translation
let patterns = [];              // [{re, keys:[n…], out, lit}]
let cache = new Map();          // English -> translation | null
let active = false;
let observer = null;

const origText = new WeakMap();     // Text node -> {orig, done}
const origAttr = new WeakMap();     // Element -> {attr: {orig, done}}
const touched = new Set();          // WeakRef of translated nodes (to restore on switch to English)

const norm = (s) => s.replace(/\s+/g, " ").trim();
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function build() {
  const ph = getPhrases(lang);
  exact = new Map();
  patterns = [];
  cache = new Map();
  for (const [k, v] of Object.entries(ph)) {
    if (!v || k === v) continue;
    const key = norm(k);
    if (/\{\d+\}/.test(key)) {
      const keys = [];
      const src = reEsc(key).replace(/\\\{(\d+)\\\}/g, (_, n) => { keys.push(n); return "(.+?)"; });
      const lit = key.split(/\{\d+\}/).sort((a, b) => b.length - a.length)[0] || "";
      const letters = key.replace(/\{\d+\}/g, "").replace(/[^A-Za-z]/g, "").length;
      if (letters < 3) continue;                                     // too generic
      // "{0} pairing {1}" would match whole sentences that merely contain the word
      if (/^\{\d+\}/.test(key) && /\{\d+\}$/.test(key) && letters < 12) continue;
      // open = starts or ends with a placeholder (more generic, see matchPattern)
      const open = /^\{\d+\}/.test(key) || /\{\d+\}$/.test(key) && !/[:：]\s*\{\d+\}$/.test(key);
      patterns.push({ re: new RegExp("^" + src + "$"), keys, out: v, lit, len: key.length, open });
    } else {
      exact.set(key, v);
    }
  }
  patterns.sort((a, b) => b.lit.length - a.lit.length || b.len - a.len);
}

// Translate one (normalised, non-empty) text; null = unknown.
function lookup(core) {
  if (cache.has(core)) return cache.get(core);
  let res = exact.get(core) ?? null;
  if (res == null) {
    // leading symbols/emoji/bullets and trailing punctuation stay as they are
    const m = /^([^A-Za-z0-9"“„'(\[]*)(.*?)([\s:：.…!?*]*)$/u.exec(core);
    if (m && (m[1] || m[3])) {
      const mid = m[2], tail = m[3];
      let hit = exact.get(norm(mid + tail));           // entry with the punctuation ("Name:")
      if (hit != null) res = m[1] + hit;
      else {
        hit = exact.get(mid) ?? (mid && mid !== core ? matchPattern(mid) : null);
        if (hit != null) res = m[1] + hit + tail;
      }
    }
  }
  if (res == null) res = matchPattern(core);
  if (cache.size > 20000) cache.clear();
  cache.set(core, res);
  return res;
}

function matchPattern(core) {
  if (!/[A-Za-z]{2}/.test(core)) return null;
  for (const p of patterns) {
    if (p.lit && !core.includes(p.lit)) continue;
    const m = p.re.exec(core);
    if (!m) continue;
    // a variable part that is itself an untranslated English sentence means the
    // pattern was too generic for this text - leave it alone
    if (p.open && m.slice(1).some((v) => /[A-Za-z]{3,} [A-Za-z]{3,} [A-Za-z]{3,}/.test(v) && exact.get(norm(v)) == null)) continue;
    let out = p.out;
    p.keys.forEach((k, i) => {
      // a variable part may itself be a known text ("Status: {0}" with "online")
      const val = m[i + 1];
      const tv = /[A-Za-z]{2}/.test(val) ? (exact.get(norm(val)) ?? null) : null;
      out = out.split(`{${k}}`).join(tv != null ? val.replace(norm(val), tv) : val);
    });
    return out;
  }
  return null;
}

// Translate a string keeping its surrounding whitespace; null = unchanged.
export function translateText(s) {
  if (!active || !s || !/[A-Za-z]{2}/.test(s)) return null;
  const core = norm(s);
  if (!core || core.length > 2000) return null;
  const tr = lookup(core);
  if (tr == null || tr === core) return null;
  return /^\s*/.exec(s)[0] + tr + /\s*$/.exec(s)[0];
}

function skipped(el) {
  for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
    if (SKIP_TAGS.has(e.tagName.toUpperCase())) return true;
    if (e.isContentEditable) return true;
  }
  return !!(el && el.closest && el.closest(SKIP_SEL));
}

function doText(node) {
  const cur = node.data;
  let rec = origText.get(node);
  if (rec && cur === rec.done) return;                // our own translation
  if (!rec || cur !== rec.done) rec = { orig: cur, done: null };
  const tr = translateText(cur);
  if (tr == null) { if (origText.has(node)) origText.delete(node); return; }
  rec.done = tr;
  origText.set(node, rec);
  touched.add(new WeakRef(node));
  node.data = tr;
}

function doAttrs(el) {
  let recs = origAttr.get(el);
  for (const a of ATTRS) {
    const v = el.getAttribute(a);
    if (!v) continue;
    const r = recs && recs[a];
    if (r && v === r.done) continue;
    const tr = translateText(v);
    if (tr == null) continue;
    if (!recs) { recs = {}; origAttr.set(el, recs); }
    recs[a] = { orig: v, done: tr.trim() };
    touched.add(new WeakRef(el));
    el.setAttribute(a, tr.trim());
  }
  if (el.tagName === "INPUT" && /^(button|submit|reset)$/i.test(el.type) && el.value) {
    const r = recs && recs.value;
    if (!(r && el.value === r.done)) {
      const tr = translateText(el.value);
      if (tr != null) {
        if (!recs) { recs = {}; origAttr.set(el, recs); }
        recs.value = { orig: el.value, done: tr.trim() };
        touched.add(new WeakRef(el));
        el.value = tr.trim();
      }
    }
  }
}

function walk(root) {
  if (!active || !root) return;
  if (root.nodeType === 3) {
    if (!skipped(root.parentElement)) doText(root);
    return;
  }
  if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
  if (root.nodeType === 1 && root.tagName === "TEXTAREA" && !skipped(root.parentElement)) { doAttrs(root); return; }
  if (root.nodeType === 1 && skipped(root)) return;
  if (root.nodeType === 1) doAttrs(root);
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (n.nodeType === 1) {
        if (SKIP_TAGS.has(n.tagName.toUpperCase()) || n.isContentEditable || (n.matches && n.matches(SKIP_SEL))) {
          if (n.tagName === "TEXTAREA" && !(n.closest && n.closest(SKIP_SEL))) doAttrs(n);   // placeholder/title
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let n;
  while ((n = tw.nextNode())) {
    if (n.nodeType === 3) doText(n);
    else doAttrs(n);
  }
}

function onMutations(list) {
  for (const m of list) {
    if (m.type === "childList") m.addedNodes.forEach((n) => walk(n));
    else if (m.type === "characterData") { if (!skipped(m.target.parentElement)) doText(m.target); }
    else if (m.type === "attributes" && m.target.nodeType === 1 && !skipped(m.target.tagName === "TEXTAREA" ? m.target.parentElement : m.target)) doAttrs(m.target);
  }
}

function restoreAll() {
  for (const ref of touched) {
    const n = ref.deref();
    if (!n) continue;
    if (n.nodeType === 3) {
      const r = origText.get(n);
      if (r && n.data === r.done) n.data = r.orig;
      origText.delete(n);
    } else {
      const recs = origAttr.get(n);
      if (recs) {
        for (const [a, r] of Object.entries(recs)) {
          if (a === "value") { if (n.value === r.done) n.value = r.orig; }
          else if (n.getAttribute(a) === r.done) n.setAttribute(a, r.orig);
        }
        origAttr.delete(n);
      }
    }
  }
  touched.clear();
}

function apply() {
  const want = getLanguage();
  if (active) restoreAll();
  lang = want;
  build();
  // English is the source language; its (small) dictionary only renames data that
  // is stored in German (e.g. the default group names).
  active = exact.size > 0 || patterns.length > 0;
  if (!active) { observer?.disconnect(); observer = null; return; }
  if (!observer) {
    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS.concat(["value"]),
    });
  }
  walk(document.documentElement);
}

// native dialogs
for (const fn of ["alert", "confirm", "prompt"]) {
  const orig = window[fn];
  if (typeof orig !== "function") continue;
  window[fn] = function (msg, ...rest) {
    const tr = typeof msg === "string" ? translateText(msg) : null;
    return orig.call(window, tr != null ? tr : msg, ...rest);
  };
}

let pending = false;
function schedule() {
  if (pending) return;
  pending = true;
  queueMicrotask(() => { pending = false; try { apply(); } catch (e) { try { console.error("[autotrans]", e); } catch { /* ignore */ } } });
}

onLanguageChange(schedule);
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", schedule, { once: true });
else schedule();

// for tests / module code that builds strings outside the DOM
window.__rmmTranslate = (s) => translateText(s) ?? s;
