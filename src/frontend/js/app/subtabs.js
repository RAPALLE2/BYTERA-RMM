// subtabs.js
// ----------
// Splits a long settings page into sub-sections.
//
// The problem: the tab "General" was one single, very long list -
// server addresses, update, database, recordings, remote access … everything
// below each other. To find something you had to scroll and guess.
//
// The solution works AFTER rendering on the finished DOM: every heading
// (h3) starts a sub-section that reaches up to the next heading. The
// headings become a bar at the top; exactly one sub-section is always
// visible.
//
// The advantage of this way: the individual pages do not have to be rewritten,
// all buttons already wired keep working (moving
// elements in the DOM does not detach event handlers).

import { esc } from "./utils.js";

/**
 * @param {HTMLElement} root      area with the headings.
 * @param {object}      opts
 * @param {number}      opts.min  split from this many headings on.
 * @param {string}      opts.key  remembers the last chosen sub-section.
 */
export function buildSubTabs(root, opts = {}) {
  const min = opts.min ?? 3;
  const key = opts.key || "";
  if (!root || root.dataset.subtabbed === "1") return;

  const heads = [...root.querySelectorAll("h3")].filter(
    (h) => (h.textContent || "").trim()
  );
  if (heads.length < min) return;

  // --- 1) wrap every heading including the following siblings ------------
  // Important: only SIBLINGS up to the next heading. So the
  // section stays in its original parent element - areas that are removed for
  // non-admins therefore still disappear completely.
  const sections = [];
  heads.forEach((h, i) => {
    const box = document.createElement("div");
    box.className = "sub-sec";
    box.dataset.subIndex = String(i);
    h.parentNode.insertBefore(box, h);

    // First the heading itself (it stands right behind the box),
    // then everything up to the next heading. Without the first step
    // the loop would stop at its own heading right away.
    const isBoundary = (n) =>
      n.nodeType === 1 && (n.tagName === "H3" || !!n.querySelector?.("h3"));
    const nodes = [];
    let n = box.nextSibling;
    if (n) { nodes.push(n); n = n.nextSibling; }   // the heading
    while (n) {
      if (isBoundary(n)) break;
      nodes.push(n);
      n = n.nextSibling;
    }
    nodes.forEach((x) => box.appendChild(x));
    // The space at the top now comes from the switching, no longer from the h3.
    h.style.marginTop = "0";
    // Determine the label without the appended "?" symbol (help.js).
    const title = [...h.childNodes]
      .filter((n) => n.nodeType === 3 || (n.nodeType === 1 && !n.classList?.contains("help-dot")))
      .map((n) => n.textContent)
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    sections.push({ box, title: title || `Section ${i + 1}` });
  });

  // --- 1b) discard empty or hidden sections -----------------------
  // A sub-section without content (only the heading) or in an area hidden via
  // display:none yields a button with nothing behind it
  // - e.g. when an area moved into a module. Such sections
  // are thrown out instead of staying as an empty tab.
  const isHiddenInRoot = (el) => {
    for (let n = el; n && n !== root; n = n.parentElement) {
      if (n.style && n.style.display === "none") return true;
    }
    return false;
  };
  const hasContent = (box) => [...box.childNodes].some((n, idx) => {
    if (idx === 0) return false;                                  // the heading
    if (n.nodeType === 3) return !!n.textContent.trim();
    if (n.nodeType !== 1) return false;
    if (n.style && n.style.display === "none") return false;
    return true;
  });
  for (let i = sections.length - 1; i >= 0; i--) {
    const { box } = sections[i];
    if (isHiddenInRoot(box) || !hasContent(box)) {
      box.remove();
      sections.splice(i, 1);
    }
  }
  sections.forEach((s, i) => { s.box.dataset.subIndex = String(i); });

  if (!sections.length) return;
  root.dataset.subtabbed = "1";

  // --- 2) build the bar ----------------------------------------------------
  const nav = document.createElement("div");
  nav.className = "sub-nav";
  nav.style.padding = "0 0 12px";
  // If the sections live in an own padded box (e.g.
  // .settings-section) but the bar and footer directly in root, the
  // sub-section buttons and "Save" stuck to the window edge. Take over the same
  // padding as the box.
  // Padding = sum of the paddings of all boxes between root and section.
  let padL = 0, padR = 0;
  for (let el = sections[0].box.parentElement; el && el !== root && root.contains(el); el = el.parentElement) {
    const cs = getComputedStyle(el);
    padL += (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.marginLeft) || 0);
    padR += (parseFloat(cs.paddingRight) || 0) + (parseFloat(cs.marginRight) || 0);
  }
  padL = padL > 0 ? padL + "px" : ""; padR = padR > 0 ? padR + "px" : "";
  if (padL || padR) nav.style.padding = `12px ${padR || "0"} 4px ${padL || "0"}`;
  nav.innerHTML = sections
    .map((s, i) => `<button type="button" data-sub="${i}">${esc(s.title)}</button>`)
    .join("");
  root.insertBefore(nav, root.firstChild);

  // --- 3) switching ------------------------------------------------------
  let current = 0;
  if (key) {
    const saved = Number(sessionStorage.getItem("rmm-subtab:" + key));
    if (Number.isInteger(saved) && saved >= 0 && saved < sections.length) current = saved;
  }

  function select(i) {
    current = i;
    sections.forEach((s, idx) => { s.box.style.display = idx === i ? "" : "none"; });
    nav.querySelectorAll("[data-sub]").forEach((b) =>
      b.classList.toggle("active", Number(b.dataset.sub) === i)
    );
    if (key) {
      try { sessionStorage.setItem("rmm-subtab:" + key, String(i)); } catch {}
    }
  }

  nav.querySelectorAll("[data-sub]").forEach((b) =>
    b.addEventListener("click", () => select(Number(b.dataset.sub)))
  );

  // --- 4) move always-visible elements to the bottom ------------------------
  // The save button belongs to ALL sub-sections: it saves the fields
  // of the whole page. If it lived in one section, it would have disappeared
  // while editing another sub-section.
  const pinned = opts.pinned || [];
  if (pinned.length) {
    const foot = document.createElement("div");
    foot.className = "sub-foot";
    // Minimum padding so that the pinned button (e.g. "Save") does not
    // stick to the window edge without a margin, even if the window itself has no padding.
    const pl = padL || "14px", pr = padR || "14px";
    foot.style.cssText = `margin-top:14px;padding:12px ${pr} 16px ${pl};border-top:1px solid var(--border)`;
    let any = false;
    pinned.forEach((sel) => {
      root.querySelectorAll(sel).forEach((el) => { foot.appendChild(el); any = true; });
    });
    if (any) root.appendChild(foot);
  }

  select(current);
}

/**
 * Removes the sub-section in which `node` lives - including its button in the
 * bar. Needed when it only turns out after drawing that
 * an area should not be shown at all (e.g. container services when
 * the RMM does not run in a container). Without that a button would stay
 * with nothing behind it.
 */
export function removeSubSection(node) {
  const box = node?.closest?.(".sub-sec");
  if (!box) { node?.remove?.(); return; }
  const root = box.closest("[data-subtabbed='1']");
  const idx = box.dataset.subIndex;
  box.remove();
  if (!root) return;
  const nav = root.querySelector(".sub-nav");
  const btn = nav?.querySelector(`[data-sub="${idx}"]`);
  const wasActive = btn?.classList.contains("active");
  btn?.remove();
  if (wasActive) nav?.querySelector("[data-sub]")?.click();
}
