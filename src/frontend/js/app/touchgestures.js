// touchgestures.js
// ----------------
// Gestures for remote access and terminal - in one place, because they should
// work the same everywhere: remote screen, VNC, RDP, SSH, Telnet and the
// built-in terminal.
//
//   attachLongPress(el, cb)   hold a finger  -> right-click
//   attachPinchZoom(box, el)  two fingers    -> zoom, one finger -> pan
//
// Why own gestures instead of the browser defaults?
// On the phone a long press normally triggers the selection/share menu
// of the browser, and zooming affects the whole page instead of the picture
// of the remote side. Both get in the way of remote access.

/**
 * Long press as right-click.
 *
 * @param {HTMLElement} el
 * @param {(x:number, y:number, ev:PointerEvent) => void} onLongPress
 *        Gets the position - so the caller can open a context menu at exactly this spot
 *        or send a right-click to the remote side.
 *
 * @param {object} opts  delay (ms, default 500), moveTolerance (px)
 */
export function attachLongPress(el, onLongPress, opts = {}) {
  if (!el) return () => {};
  const delay = opts.delay ?? 500;
  const tolerance = opts.moveTolerance ?? 12;

  let timer = null;
  let startX = 0, startY = 0;
  let fired = false;

  const clear = () => {
    if (timer) { clearTimeout(timer); timer = null; }
  };

  const onDown = (e) => {
    // Only finger and pen - the mouse has a real right button.
    if (e.pointerType === "mouse") return;
    if (e.isPrimary === false) { clear(); return; }   // second finger -> zoom
    fired = false;
    startX = e.clientX; startY = e.clientY;
    clear();
    timer = setTimeout(() => {
      fired = true;
      // Short vibration as feedback that the right-click fired.
      try { navigator.vibrate?.(18); } catch {}
      onLongPress(e.clientX, e.clientY, e);
    }, delay);
  };

  const onMove = (e) => {
    if (!timer) return;
    if (Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY) > tolerance) clear();
  };

  const onUp = (e) => {
    clear();
    // If the long press fired, it must NOT become a normal click -
    // otherwise a left click would also arrive on the remote side.
    if (fired) {
      e.preventDefault();
      e.stopPropagation();
      fired = false;
    }
  };

  el.addEventListener("pointerdown", onDown, { passive: true });
  el.addEventListener("pointermove", onMove, { passive: true });
  el.addEventListener("pointerup", onUp);
  el.addEventListener("pointercancel", clear, { passive: true });
  el.addEventListener("pointerleave", clear, { passive: true });
  // Suppress the selection/magnifier menu of the browser.
  el.addEventListener("contextmenu", (e) => {
    if (e.pointerType !== "mouse") e.preventDefault();
  });

  return () => {
    clear();
    el.removeEventListener("pointerdown", onDown);
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", onUp);
    el.removeEventListener("pointercancel", clear);
    el.removeEventListener("pointerleave", clear);
  };
}

/**
 * Two fingers to zoom, one finger to pan.
 *
 * Important: only the DISPLAY is changed (CSS transform). The
 * remote side notices nothing - the resolution stays the same. Therefore
 * the caller has to account for the factor when converting click positions;
 * `state()` exists for that.
 *
 * @param {HTMLElement} box  outer area (gets overflow:hidden)
 * @param {HTMLElement} el   picture/canvas of the remote side
 */
export function attachPinchZoom(box, el, opts = {}) {
  if (!box || !el) return { destroy() {}, state: () => ({ scale: 1, x: 0, y: 0 }) };
  const min = opts.min ?? 1;
  const max = opts.max ?? 6;

  let scale = 1, tx = 0, ty = 0;
  const points = new Map();          // active fingers
  let startDist = 0, startScale = 1;
  let startMid = { x: 0, y: 0 };
  let lastMid = null;      // last finger midpoint (to pan along)

  box.style.overflow = "hidden";
  box.style.touchAction = "none";    // own gestures instead of browser scrolling
  el.style.transformOrigin = "0 0";

  const apply = () => {
    // Do not drag beyond the edge: if the picture is smaller than the area,
    // it stays centred; otherwise the edge is limited.
    const bw = box.clientWidth, bh = box.clientHeight;
    const w = el.offsetWidth * scale, h = el.offsetHeight * scale;
    // IMPORTANT: as long as the element has no size yet (an <img> without a picture
    // is 0x0), NOTHING may be computed here. Otherwise the centring yields
    // (bw - 0) / 2 = half the area width - the picture was then shifted by half a
    // window width to the right and half a window height down
    // and stayed there because apply() never ran again afterwards. That is exactly
    // how the "off-center" remote screen looked.
    if (!w || !h) return;
    tx = w <= bw ? (bw - w) / 2 : Math.min(0, Math.max(bw - w, tx));
    ty = h <= bh ? (bh - h) / 2 : Math.min(0, Math.max(bh - h, ty));
    el.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  };

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  const onDown = (e) => {
    if (e.pointerType === "mouse") return;
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.size === 2) {
      const [a, b] = [...points.values()];
      startDist = dist(a, b) || 1;
      startScale = scale;
      startMid = mid(a, b);
      lastMid = startMid;
    }
    // Deliberately NO panning with one finger: the one finger belongs to the
    // remote side so that windows can be dragged and icons moved there.
    // The view is moved with TWO fingers - like in
    // map applications. Otherwise you would have to choose between "move the view" and
    // "drag on the remote computer".
  };

  const onMove = (e) => {
    if (!points.has(e.pointerId)) return;
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (points.size >= 2) {
      const [a, b] = [...points.values()];
      const next = Math.min(max, Math.max(min, startScale * (dist(a, b) / startDist)));
      // Zoom around the midpoint between the fingers, not around the corner.
      const r = box.getBoundingClientRect();
      const cx = startMid.x - r.left, cy = startMid.y - r.top;
      const nowMid = mid(a, b);
      tx = cx - ((cx - tx) / scale) * next;
      ty = cy - ((cy - ty) / scale) * next;
      // If both fingers move together, the view moves along -
      // zooming and panning in one movement without lifting.
      if (lastMid) {
        tx += nowMid.x - lastMid.x;
        ty += nowMid.y - lastMid.y;
      }
      lastMid = nowMid;
      scale = next;
      apply();
      e.preventDefault?.();
    }
  };

  const onUp = (e) => {
    points.delete(e.pointerId);
    if (points.size < 2) { startDist = 0; lastMid = null; }
  };

  // Double tap: switch between original size and double magnification.
  let lastTap = 0;
  const onTap = (e) => {
    if (e.pointerType === "mouse") return;
    const now = Date.now();
    if (now - lastTap < 300) {
      const r = box.getBoundingClientRect();
      const cx = e.clientX - r.left, cy = e.clientY - r.top;
      const next = scale > 1.05 ? 1 : 2;
      tx = cx - ((cx - tx) / scale) * next;
      ty = cy - ((cy - ty) / scale) * next;
      scale = next;
      apply();
    }
    lastTap = now;
  };

  box.addEventListener("pointerdown", onDown, { passive: true });
  box.addEventListener("pointermove", onMove, { passive: false });
  box.addEventListener("pointerup", onUp, { passive: true });
  box.addEventListener("pointercancel", onUp, { passive: true });
  box.addEventListener("pointerup", onTap, { passive: true });
  window.addEventListener("resize", apply);

  // Re-align as soon as the element actually gets a size.
  // For an <img> that is only the case after the first loaded picture -
  // and with the remote screen the size changes again later (other
  // monitor, other resolution). Without that the shift computed once
  // stayed forever.
  let ro = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => apply());
    ro.observe(el);
    ro.observe(box);
  }
  const onLoad = () => apply();
  el.addEventListener("load", onLoad);

  apply();

  return {
    /** Current zoom - for converting screen points. */
    state: () => ({ scale, x: tx, y: ty }),
    /**
     * Point on the screen -> point in the unzoomed picture.
     * Exactly what the caller needs to pass a click on to the remote side.
     *
     */
    toContent(clientX, clientY) {
      const r = box.getBoundingClientRect();
      return {
        x: (clientX - r.left - tx) / scale,
        y: (clientY - r.top - ty) / scale,
      };
    },
    reset() { scale = 1; tx = 0; ty = 0; apply(); },
    destroy() {
      try { ro?.disconnect(); } catch {}
      el.removeEventListener("load", onLoad);
      box.removeEventListener("pointerdown", onDown);
      box.removeEventListener("pointermove", onMove);
      box.removeEventListener("pointerup", onUp);
      box.removeEventListener("pointercancel", onUp);
      box.removeEventListener("pointerup", onTap);
      window.removeEventListener("resize", apply);
    },
  };
}
