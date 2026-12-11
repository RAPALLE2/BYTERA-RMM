// help.js
// -------
// One single question mark symbol for the whole user interface.
//
// Instead of writing long explanation texts below every setting (that makes the
// pages restless and long), a small "?" stands next to the feature. Moving
// the mouse over it - or tapping it on the phone - shows the
// explanation as a speech bubble.
//
// Usage in the HTML template:
//     `<label>Backend port ${helpDot("The port on which …")}</label>`
//
// The tooltip itself is wired ONCE globally (initHelp() in app.js) and
// then works for every "?" - also for those added later.

import { esc } from "./utils.js";

/**
 * Returns the HTML for a help question mark.
 * @param {string} text  explanation that appears on hover.
 */
export function helpDot(text) {
  if (!text) return "";
  return `<span class="help-dot" tabindex="0" role="button"
    aria-label="Help" data-help="${esc(String(text))}">?</span>`;
}

let tipEl = null;

function tip() {
  if (!tipEl) {
    tipEl = document.createElement("div");
    tipEl.className = "help-tip";
    document.body.appendChild(tipEl);
  }
  return tipEl;
}

function show(dot) {
  const text = dot.getAttribute("data-help");
  if (!text) return;
  const el = tip();
  el.textContent = text;
  el.style.display = "block";

  // Show first, then measure - before that the width would be 0.
  const r = dot.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  let left = r.left + r.width / 2 - w / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  // Prefer above; if there is no room on top, below.
  let top = r.top - h - 9;
  if (top < 8) top = r.bottom + 9;
  el.style.left = left + "px";
  el.style.top = top + "px";
}

function hide() {
  if (tipEl) tipEl.style.display = "none";
}

/** Call once on start. Wires all "?" of the user interface. */
export function initHelp() {
  if (document.body.dataset.helpReady === "1") return;
  document.body.dataset.helpReady = "1";

  // Delegated: applies also to elements created later.
  document.addEventListener("mouseover", (e) => {
    const dot = e.target.closest?.(".help-dot");
    if (dot) show(dot);
  });
  document.addEventListener("mouseout", (e) => {
    if (e.target.closest?.(".help-dot")) hide();
  });
  // Touch/keyboard: tapping or focusing shows the text as well.
  document.addEventListener("click", (e) => {
    const dot = e.target.closest?.(".help-dot");
    if (dot) {
      e.preventDefault();
      e.stopPropagation();
      if (tipEl && tipEl.style.display === "block" && tipEl.textContent === dot.getAttribute("data-help")) hide();
      else show(dot);
    } else {
      hide();
    }
  });
  document.addEventListener("focusin", (e) => {
    const dot = e.target.closest?.(".help-dot");
    if (dot) show(dot);
  });
  document.addEventListener("focusout", hide);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); });
  window.addEventListener("scroll", hide, true);
  window.addEventListener("resize", hide);
}

// ------------------------------------------------------------------
// Collect explanation texts
// ------------------------------------------------------------------
// Instead of rebuilding every single page, it is tidied up here AFTER rendering:
// an explanation paragraph right below a heading or an input field
// moves into a "?" next to the heading or the label. The page
// becomes much shorter, but the explanation stays reachable.
//
// Only pure text paragraphs are touched: everything with a button, link, input field
// or an id (that JS could access) stays unchanged.

function isPlainHint(el) {
  if (!el || el.tagName !== "P") return false;
  if (el.id) return false;
  // Only touch EXPLANATION TEXTS, no content. In the whole project hints
  // can be recognized by the muted text colour (color:var(--subtext)) or by
  // the class "hint" - running text by users (tickets, chat, notes) does not have
  // that and therefore stays untouched.
  const style = el.getAttribute("style") || "";
  if (!style.includes("--subtext") && !el.classList.contains("hint")) return false;
  if (el.querySelector("button, a, input, select, textarea, [id]")) return false;
  const text = (el.textContent || "").trim();
  return text.length >= 15;
}

function attachHelp(target, el) {
  const text = (el.textContent || "").replace(/\s+/g, " ").trim();
  if (!text) return false;
  // Several paragraphs at the same target are merged.
  const existing = target.querySelector(":scope > .help-dot");
  if (existing) {
    existing.setAttribute("data-help",
      existing.getAttribute("data-help") + "\n\n" + text);
  } else {
    target.insertAdjacentHTML("beforeend", helpDot(text));
  }
  el.remove();
  return true;
}

/**
 * Turns explanation paragraphs into "?" symbols.
 * @param {HTMLElement} root  area to be tidied up.
 */
export function condenseHints(root) {
  if (!root) return;

  // 1) Paragraphs right after a heading -> "?" at the heading.
  root.querySelectorAll("h3, h4").forEach((h) => {
    let next = h.nextElementSibling;
    while (isPlainHint(next)) {
      const after = next.nextElementSibling;
      attachHelp(h, next);
      next = after;
    }
  });

  // 2) Paragraphs right after an input row -> "?" at its label.
  root.querySelectorAll(".form-row").forEach((row) => {
    const label = row.querySelector("label");
    if (!label) return;
    let next = row.nextElementSibling;
    while (isPlainHint(next)) {
      const after = next.nextElementSibling;
      attachHelp(label, next);
      next = after;
    }
    // Also collect explanations INSIDE the row.
    row.querySelectorAll(":scope > p").forEach((p) => {
      if (isPlainHint(p)) attachHelp(label, p);
    });
  });
}
