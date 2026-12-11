// widgetfit.js
// ------------
// Keeps dashboard widgets (.dash-w) and client panels (.dash-lp) usable at any
// size:
//   * too NARROW  -> header title/buttons get smaller (data-wfit="s" | "xs",
//                    see style.css) and body content that is wider than the
//                    card is shrunk (CSS zoom, down to 65 %) instead of being
//                    cut off or wrapped into a mess.
//   * too SHORT   -> the body gets a vertical scrollbar (data-wscroll="1")
//                    instead of hiding the rest of the content.
// Bodies whose content already scales itself (scaleToContainer: gauges,
// donuts, ... in .cmetric-fit-holder / .widget-fit-holder) are left alone.
//
// Works for every card that appears later (MutationObserver) - nothing has to
// be called by the widget code itself.

const CARD_SEL = ".dash-w, .dash-lp";
const BODY_SEL = ".dash-w-body, .dash-lp-body";
const SELF_SCALING = ".cmetric-fit-holder, .widget-fit-holder";
const MIN_ZOOM = 0.65;

let ro = null;
const scheduled = new Set();
let raf = 0;

function bodyOf(card) {
  for (const ch of card.children) if (ch.matches?.(BODY_SEL)) return ch;
  return null;
}

function fitCard(card) {
  if (!card.isConnected) return;
  const w = card.clientWidth;
  if (!w) return;                                   // hidden (other tab, minimized)
  const size = w <= 190 ? "xs" : w <= 260 ? "s" : "";
  if ((card.dataset.wfit || "") !== size) {
    if (size) card.dataset.wfit = size; else delete card.dataset.wfit;
  }
  const body = bodyOf(card);
  if (!body) return;

  // --- width: shrink content that does not fit ---
  if (!body.querySelector(SELF_SCALING)) {
    const prev = parseFloat(body.style.zoom) || 1;
    // measure at the current zoom: scrollWidth/clientWidth are both in the
    // zoomed coordinate space, so their ratio is the remaining overflow.
    const cw = body.clientWidth, sw = body.scrollWidth;
    let zoom = prev;
    if (sw > cw + 2) {
      zoom = Math.max(MIN_ZOOM, prev * (cw / sw));
      body.__wfitW = w;
    } else if (prev < 1 && w > (body.__wfitW || 0) + 4) {
      // the card got wider: measure again from 100 % (at most one more pass
      // shrinks it again) - only on a real width change, so it never flips.
      zoom = 1;
      body.__wfitW = w;
    }
    zoom = Math.floor(zoom * 100) / 100;
    if (Math.abs(zoom - prev) >= 0.01) {
      body.style.zoom = zoom >= 1 ? "" : String(zoom);
      queue(card);                                  // re-check once with the new zoom
    }
  } else if (body.style.zoom) {
    body.style.zoom = "";
  }

  // --- height: scrollbar instead of cut-off content ---
  const overflowY = body.scrollHeight - body.clientHeight > 4;
  if (overflowY !== (body.dataset.wscroll === "1")) {
    if (overflowY) body.dataset.wscroll = "1"; else delete body.dataset.wscroll;
  }
}

function queue(card) {
  scheduled.add(card);
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    const list = [...scheduled];
    scheduled.clear();
    for (const c of list) { try { fitCard(c); } catch { /* never break the dashboard */ } }
  });
}

function observe(card) {
  if (card.__wfit) return;
  card.__wfit = true;
  ro.observe(card);
  const body = bodyOf(card);
  if (body) ro.observe(body);
  queue(card);
}

export function initWidgetFit() {
  if (ro || typeof ResizeObserver === "undefined") return;
  ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      const card = e.target.matches(CARD_SEL) ? e.target : e.target.closest(CARD_SEL);
      if (card) queue(card);
    }
  });
  document.querySelectorAll(CARD_SEL).forEach(observe);
  new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches(CARD_SEL)) observe(n);
        n.querySelectorAll?.(CARD_SEL).forEach(observe);
        // content of an existing card changed (re-render of the body)
        const card = n.closest?.(CARD_SEL);
        if (card) { if (!card.__wfit) observe(card); else queue(card); }
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
}
