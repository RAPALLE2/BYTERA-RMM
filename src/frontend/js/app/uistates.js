// uistates.js - shared helpers for the five states of every data view
// ---------------------------------------------------------------------
// Loading · Empty · Error · Overflow · Loaded  (UI rules for the whole RMM)
//
//   import { delayedSpinner, emptyState, errorState, guardButton, plural,
//            compactNumber, validateOnBlur, keepWhileRefreshing } from "./uistates.js";
//
// Rules behind it:
//   * only the DATA area loads - title, toolbar, search stay visible
//   * spinner only after 500 ms, then at least 200 ms (no flicker)
//   * on refresh the old data stays visible (dimmed) until the new is there
//   * empty states say WHY (nothing yet / no search hit / all done) and offer
//     one clear action
//   * errors say what failed, offer "Try again" and a copyable error ID
//   * buttons keep their width, show a spinner and block double clicks
//   * validation only after leaving a field, gone as soon as it is fixed,
//     never colour alone (icon + text)
//   * missing values -> "not set", large numbers rounded, correct plurals
import { esc } from "./utils.js";
import { t } from "./i18n.js";

// ------------------------------------------------------------- loading
export function delayedSpinner(el, { delay = 500, min = 200 } = {}) {
  let shownAt = 0;
  const timer = setTimeout(() => { el.setAttribute("aria-busy", "true"); el.classList.add("ui-busy"); shownAt = Date.now(); }, delay);
  return async function done() {
    clearTimeout(timer);
    if (!shownAt) return;
    const left = min - (Date.now() - shownAt);
    if (left > 0) await new Promise((r) => setTimeout(r, left));
    el.classList.remove("ui-busy");
    el.removeAttribute("aria-busy");
  };
}

// Keep the current content visible (dimmed) while loading the new one.
export async function keepWhileRefreshing(el, loader) {
  el.classList.add("ui-refreshing");
  const done = delayedSpinner(el);
  try { return await loader(); }
  finally { await done(); el.classList.remove("ui-refreshing"); }
}

export function skeletonRows(n = 5, cols = 4) {
  return `<div class="ui-skel">${Array.from({ length: n }, () =>
    `<div class="ui-skel-row">${Array.from({ length: cols }, (_, i) => `<span style="flex:${i ? 1 : 2}"></span>`).join("")}</div>`).join("")}</div>`;
}

// ------------------------------------------------------------- empty
// kind: "new" (nothing yet) | "search" (no hit for `query`) | "done" (all done)
export function emptyState({ kind = "new", icon = "📭", title, text = "", action = "", query = "" } = {}) {
  if (kind === "search") {
    return `<div class="ui-empty"><div class="ui-empty-ic">🔎</div>
      <h4>${esc(title || t("No results"))}</h4>
      <p>${esc(t("Nothing matches"))} „${esc(query)}“.</p>
      <button class="btn" data-ui-reset>${esc(t("Reset search"))}</button></div>`;
  }
  if (kind === "done") {
    return `<div class="ui-empty"><div class="ui-empty-ic">✅</div><h4>${esc(title || t("All done"))}</h4>
      ${text ? `<p>${esc(text)}</p>` : ""}</div>`;
  }
  return `<div class="ui-empty"><div class="ui-empty-ic">${icon}</div><h4>${esc(title || t("Nothing here yet"))}</h4>
    ${text ? `<p>${esc(text)}</p>` : ""}${action ? `<button class="btn btn-primary" data-ui-action>${esc(action)}</button>` : ""}</div>`;
}

// ------------------------------------------------------------- error
let _errSeq = 0;
export function errorState(what, err, { retry = true } = {}) {
  const id = `E-${Date.now().toString(36).toUpperCase()}-${(++_errSeq).toString(36).toUpperCase()}`;
  try { console.error(`[${id}] ${what}:`, err); } catch { /* ignore */ }
  const msg = (err && (err.message || String(err))) || "";
  _report(id, `${what}${msg ? ": " + msg : ""}`, null);
  return `<div class="ui-error" role="alert"><b>⚠ ${esc(what)}</b>
    ${msg ? `<div class="ui-error-msg">${esc(msg)}</div>` : ""}
    <div class="ui-error-act">${retry ? `<button class="btn btn-sm" data-ui-retry>↻ ${esc(t("Try again"))}</button>` : ""}
      <button class="btn btn-sm btn-ghost" data-ui-copyid="${id}" title="${esc(t("Copy the error ID for support"))}">${esc(t("Error ID"))}: ${id}</button></div></div>`;
}
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-ui-copyid]");
  if (!b) return;
  navigator.clipboard?.writeText(b.dataset.uiCopyid).then(() => window.notify?.(t("Error ID copied"), "success", 2000)).catch(() => {});
});

// ------------------------------------------------------------- buttons / forms
// Keeps the width, shows a spinner and blocks further clicks until fn settles.
export async function guardButton(btn, fn) {
  if (!btn || btn.disabled || btn.getAttribute("aria-busy") === "true") return undefined;
  const w = btn.style.width;
  btn.style.width = btn.offsetWidth + "px";
  btn.setAttribute("aria-busy", "true");
  btn.disabled = true;
  try { return await fn(); }
  finally { btn.disabled = false; btn.removeAttribute("aria-busy"); btn.style.width = w; }
}

export function validateOnBlur(input, check) {
  const msg = document.createElement("div");
  msg.className = "ui-field-err";
  msg.hidden = true;
  input.after(msg);
  let touched = false;
  const run = () => {
    const m = check(input.value);
    msg.textContent = m || "";
    msg.hidden = !(m && touched);
    input.setAttribute("aria-invalid", m && touched ? "true" : "false");
    return !m;
  };
  input.addEventListener("blur", () => { touched = true; run(); });
  input.addEventListener("input", () => { if (touched) run(); });
  return () => { touched = true; return run(); };
}

// ------------------------------------------------------------- overflow & data
export function plural(n, one, many) {
  return `${n} ${t(Number(n) === 1 ? one : many)}`;
}
export function compactNumber(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return t("not set");
  if (Math.abs(v) < 1000) return v.toLocaleString();
  return v.toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 });
}
export const orNotSet = (v) => (v === null || v === undefined || v === "" || Number.isNaN(v) ? t("not set") : v);

// ===================================================================
// GLOBAL rules - apply to every app without changing it
// ===================================================================
// 1) Plural forms: rmmPlural(n, "entry", "entries") -> "1 entry" / "3 entries"
//    (translated via t(); used by many apps, so available globally)
window.rmmPlural = (n, one, many) => `${Number(n) || 0} ${t(Number(n) === 1 ? one : many)}`;

// 2) Loading texts ("Loading …", "Lädt …") only appear after 500 ms - fast
//    answers do not flicker. They get a small spinner. Pure CSS delay
//    (class ui-loading, see style.css), set by an observer on every new
//    element whose whole text is a loading message.
const LOADING_RE = /^\s*(⏳\s*)?(loading|lädt|wird geladen|laden|loading permissions|loading settings|starting browser)[\s.…]*$/i;
function markLoading(root) {
  if (!(root instanceof Element)) return;
  const cand = [root, ...root.querySelectorAll("div,span,p,td,li")];
  for (const el of cand) {
    if (el.classList.contains("ui-loading") || el.children.length > 1) continue;
    const txt = el.textContent || "";
    if (txt.length < 40 && LOADING_RE.test(txt)) el.classList.add("ui-loading");
  }
}
try {
  new MutationObserver((muts) => {
    for (const m of muts) {
      // The real content has arrived in the same element: the spinner goes away.
      const old = m.addedNodes.length && m.target instanceof Element ? m.target.closest(".ui-loading") : null;
      if (old && !LOADING_RE.test(old.textContent || "")) old.classList.remove("ui-loading");
      for (const n of m.addedNodes) markLoading(n);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
} catch { /* very old browser */ }

// 3) Load errors are never a dead end: a red error text that REPLACED a
//    content area (only child, no form fields around it) inside an app window
//    gets "Try again" (draws the app again) and a copyable error ID.
let _eSeq = 0;
const _seenErr = new Map();
// Register a shown error ID (error bundle, Settings -> Errors) with its window/app/client.
function _report(id, text, winKey) {
  import("./state.js").then(({ state }) => {
    const w = winKey ? (state.windows || []).find((x) => x.key === winKey) : null;
    const ctx = w ? { win: w.key, app: w.appId, clientId: (w.props && (w.props.clientId || w.props.client_id)) || "" } : {};
    return import("./errorlog.js").then((m) => m.reportErrorId(id, text, ctx));
  }).catch(() => {});
}
function decorateError(el) {
  if (!(el instanceof HTMLElement) || el.dataset.uiErr) return;
  const st = el.getAttribute("style") || "";
  if (!/color:\s*var\(--danger/.test(st)) return;
  const parent = el.parentElement;
  if (!parent || parent.children.length !== 1 || parent.querySelector("input,select,textarea,button")) return;
  if (el.closest(".ui-modal, form, [data-ui-dialog]")) return;
  const winEl = el.closest(".rmm-window");
  const key = winEl?.dataset?.key || winEl?.dataset?.winKey || winEl?.id?.replace(/^win-/, "") || "";
  const txt = (el.textContent || "").trim();
  if (!txt || txt.length > 400) return;
  el.dataset.uiErr = "1";
  // The same error in the same window (auto refresh re-renders it) keeps its
  // ID for 5 minutes - one ID per problem, not one per redraw.
  const dk = `${key}|${txt}`, prev = _seenErr.get(dk), now = Date.now();
  const id = prev && now - prev.ts < 300000 ? prev.id
    : `E-${now.toString(36).toUpperCase()}-${(++_eSeq).toString(36).toUpperCase()}`;
  if (!prev || prev.id !== id) {
    try { console.error(`[${id}]`, txt); } catch { /* */ }
    _report(id, txt, key);
    _seenErr.set(dk, { id, ts: now });
    if (_seenErr.size > 200) _seenErr.delete(_seenErr.keys().next().value);
  }
  const act = document.createElement("div");
  act.className = "ui-error-act";
  act.innerHTML = `${key ? `<button class="btn btn-sm" data-ui-reload="${esc(key)}">↻ ${esc(t("Try again"))}</button>` : ""}
    <button class="btn btn-sm btn-ghost" data-ui-copyid="${id}" title="${esc(t("Copy the error ID for support"))}">${esc(t("Error ID"))}: ${id}</button>`;
  el.prepend(document.createTextNode("⚠ "));
  el.appendChild(act);
}
try {
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) {
      if (!(n instanceof HTMLElement)) continue;
      decorateError(n);
      n.querySelectorAll?.('[style*="--danger"]').forEach(decorateError);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
} catch { /* */ }
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-ui-reload]");
  if (!b) return;
  import("./windowmanager.js").then((w) => w.reloadWindow(b.dataset.uiReload)).catch(() => {});
});

// 4) Missing values: "undefined", "null", "NaN" (also "NaN %", "NaN GB") never
//    reach the screen - they become "—" (tooltip "not set").
const BAD_RE = /^\s*(undefined|null|NaN)(\s*(%|[KMGT]?i?B|°C|W|ms|s))?\s*$/;
function fixMissing(root) {
  if (!(root instanceof Element) || root.closest?.("textarea, pre, code, .xterm, [contenteditable]")) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const bad = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (BAD_RE.test(n.nodeValue)) bad.push(n);
  for (const n of bad) {
    if (n.parentElement?.closest("textarea, pre, code, .xterm, [contenteditable], script, style")) continue;
    n.nodeValue = "—";
    n.parentElement?.setAttribute("title", t("not set"));
  }
}
try {
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "characterData") { if (BAD_RE.test(m.target.nodeValue || "") && m.target.parentElement) fixMissing(m.target.parentElement); continue; }
      for (const n of m.addedNodes) {
        if (n.nodeType === 3) { if (BAD_RE.test(n.nodeValue) && n.parentElement) fixMissing(n.parentElement); }
        else fixMissing(n);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
} catch { /* */ }
