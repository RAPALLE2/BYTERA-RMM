// drawpad.js (module "collab", feature "notepad")
// -----------------------------------------------
// Drawing area for the notebook: pen, marker, eraser, line, arrow, rectangle, ellipse, text -
// with mouse, finger or pen. Also draws ON an image. The strokes are saved along with the
// picture, so a drawing can be opened and changed again later.
//
//   openDrawPad({ strokes, background }) -> Promise<{ blob, json } | null>
//     strokes     content of an earlier drawing (json) or null
//     background  HTMLImageElement to draw on, or null (white sheet)

import { uiModal, uiPrompt } from "/js/app/utils.js";

const COLORS = ["#111827", "#e11d48", "#f97316", "#facc15", "#16a34a", "#2563eb", "#9333ea", "#ffffff"];
const TOOLS = [
  ["pen", "✏️", "Pen"], ["marker", "🖍️", "Marker"], ["eraser", "🧽", "Eraser"],
  ["line", "╱", "Line"], ["arrow", "➚", "Arrow"], ["rect", "▭", "Rectangle"], ["ellipse", "◯", "Ellipse"], ["text", "T", "Text"],
];
const MAX_SIDE = 1600;

function drawItem(g, it) {
  g.save();
  g.lineCap = g.lineJoin = "round";
  g.strokeStyle = g.fillStyle = it.c;
  g.lineWidth = it.w;
  const p = it.p;
  if (it.t === "eraser") g.globalCompositeOperation = "destination-out";
  if (it.t === "marker") g.globalAlpha = 0.35;
  if (it.t === "text") {
    g.font = `${it.w * 5 + 10}px system-ui, sans-serif`;
    g.textBaseline = "top";
    String(it.s).split("\n").forEach((ln, i) => g.fillText(ln, p[0], p[1] + i * (it.w * 6 + 12)));
  } else if (it.t === "rect") {
    g.strokeRect(p[0], p[1], p[2] - p[0], p[3] - p[1]);
  } else if (it.t === "ellipse") {
    g.beginPath();
    g.ellipse((p[0] + p[2]) / 2, (p[1] + p[3]) / 2, Math.abs(p[2] - p[0]) / 2, Math.abs(p[3] - p[1]) / 2, 0, 0, Math.PI * 2);
    g.stroke();
  } else if (it.t === "line" || it.t === "arrow") {
    g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(p[2], p[3]); g.stroke();
    if (it.t === "arrow") {
      const a = Math.atan2(p[3] - p[1], p[2] - p[0]), l = 8 + it.w * 3;
      g.beginPath();
      g.moveTo(p[2] - l * Math.cos(a - 0.45), p[3] - l * Math.sin(a - 0.45));
      g.lineTo(p[2], p[3]);
      g.lineTo(p[2] - l * Math.cos(a + 0.45), p[3] - l * Math.sin(a + 0.45));
      g.stroke();
    }
  } else {                                   // pen, marker, eraser: smooth curve through the points
    g.beginPath(); g.moveTo(p[0], p[1]);
    if (p.length === 2) g.lineTo(p[0] + 0.1, p[1]);
    for (let i = 2; i < p.length - 2; i += 2) g.quadraticCurveTo(p[i], p[i + 1], (p[i] + p[i + 2]) / 2, (p[i + 1] + p[i + 3]) / 2);
    if (p.length > 2) g.lineTo(p[p.length - 2], p[p.length - 1]);
    g.stroke();
  }
  g.restore();
}

export function openDrawPad({ strokes = null, background = null } = {}) {
  return new Promise((resolve) => {
    let w = strokes?.w, h = strokes?.h;
    if (!w && background) {
      const f = Math.min(1, MAX_SIDE / Math.max(background.naturalWidth, background.naturalHeight));
      w = Math.max(1, Math.round(background.naturalWidth * f)); h = Math.max(1, Math.round(background.naturalHeight * f));
    }
    w = w || 1200; h = h || 700;
    const items = Array.isArray(strokes?.items) ? [...strokes.items] : [];
    let redo = [], tool = "pen", color = COLORS[0], width = 4, live = null, result = null;

    const m = uiModal("🎨 Drawing", `
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
        ${TOOLS.map(([id, ic, label]) => `<button class="btn btn-icon" data-t="${id}" title="${label}">${ic}</button>`).join("")}
        <span style="width:1px;height:24px;background:var(--border)"></span>
        ${COLORS.map((c) => `<button data-c="${c}" title="${c}" style="width:24px;height:24px;border-radius:50%;border:2px solid var(--border);background:${c};cursor:pointer;padding:0"></button>`).join("")}
        <input type="color" data-own value="${color}" title="Own color" style="width:32px;height:28px;padding:0">
        <label style="display:flex;align-items:center;gap:6px;font-size:12px"><span>Width</span> <input type="range" data-w min="1" max="30" value="${width}" style="width:90px"></label>
        <span style="flex:1"></span>
        <button class="btn btn-icon" data-undo title="Undo (Ctrl+Z)">↶</button>
        <button class="btn btn-icon" data-redo title="Redo (Ctrl+Y)">↷</button>
        <button class="btn" data-clear>Clear all</button>
      </div>
      <canvas data-cv width="${w}" height="${h}" style="display:block;margin:0 auto;max-width:100%;max-height:62vh;background:#fff;border:1px solid var(--border);border-radius:6px;touch-action:none;cursor:crosshair"></canvas>
      <div class="ui-modal-foot" style="margin-top:10px"><button class="btn" data-cancel>Cancel</button><button class="btn-primary" data-ok>Insert</button></div>`,
    { width: "min(1100px, 96vw)", backdropClose: false, onClose: () => { document.removeEventListener("keydown", onKey, true); resolve(result); } });
    const $ = (s) => m.el.querySelector(s);
    const cv = $("[data-cv]"), g = cv.getContext("2d");
    // Strokes live on their own layer: the eraser removes strokes, never the image below.
    const layer = document.createElement("canvas"); layer.width = w; layer.height = h;
    const lg = layer.getContext("2d");

    function paint() {
      lg.clearRect(0, 0, w, h);
      for (const it of items) drawItem(lg, it);
      if (live) drawItem(lg, live);
      g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
      if (background) g.drawImage(background, 0, 0, w, h);
      g.drawImage(layer, 0, 0);
      $("[data-undo]").disabled = !items.length; $("[data-redo]").disabled = !redo.length;
    }
    function marks() {
      m.el.querySelectorAll("[data-t]").forEach((b) => b.classList.toggle("active", b.dataset.t === tool));
      m.el.querySelectorAll("[data-c]").forEach((b) => { b.style.outline = b.dataset.c === color ? "2px solid var(--accent)" : ""; b.style.outlineOffset = "1px"; });
    }
    const add = (it) => { items.push(it); redo = []; paint(); };
    const undo = () => { if (items.length) { redo.push(items.pop()); paint(); } };
    const again = () => { if (redo.length) { items.push(redo.pop()); paint(); } };
    const at = (e) => {
      const r = cv.getBoundingClientRect();
      return [Math.round((e.clientX - r.left) * w / r.width * 10) / 10, Math.round((e.clientY - r.top) * h / r.height * 10) / 10];
    };

    cv.addEventListener("pointerdown", async (e) => {
      if (e.button) return;
      e.preventDefault();
      const [x, y] = at(e);
      if (tool === "text") {
        const s = await uiPrompt("Text", { placeholder: "Text in the drawing" });
        if (s?.trim()) add({ t: "text", c: color, w: width, p: [x, y], s: s.trim().slice(0, 500) });
        return;
      }
      cv.setPointerCapture(e.pointerId);
      const wide = tool === "marker" ? width * 3 : tool === "eraser" ? width * 4 : width;
      live = { t: tool, c: color, w: wide, p: ["pen", "marker", "eraser"].includes(tool) ? [x, y] : [x, y, x, y] };
      paint();
    });
    cv.addEventListener("pointermove", (e) => {
      if (!live) return;
      if (["pen", "marker", "eraser"].includes(live.t)) {
        for (const ev of (e.getCoalescedEvents?.().length ? e.getCoalescedEvents() : [e])) live.p.push(...at(ev));
      } else {
        const [x, y] = at(e); live.p[2] = x; live.p[3] = y;
      }
      paint();
    });
    const end = () => { if (live) { const it = live; live = null; add(it); } };
    cv.addEventListener("pointerup", end);
    cv.addEventListener("pointercancel", end);

    function onKey(e) {
      if (!(e.ctrlKey || e.metaKey) || e.target.closest?.("input, textarea")) return;
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); undo(); }
      else if (k === "y" || (k === "z" && e.shiftKey)) { e.preventDefault(); e.stopPropagation(); again(); }
    }
    document.addEventListener("keydown", onKey, true);

    m.el.querySelectorAll("[data-t]").forEach((b) => b.addEventListener("click", () => { tool = b.dataset.t; marks(); }));
    m.el.querySelectorAll("[data-c]").forEach((b) => b.addEventListener("click", () => { color = b.dataset.c; $("[data-own]").value = color; marks(); }));
    $("[data-own]").addEventListener("input", (e) => { color = e.target.value; marks(); });
    $("[data-w]").addEventListener("input", (e) => { width = +e.target.value; });
    $("[data-undo]").addEventListener("click", undo);
    $("[data-redo]").addEventListener("click", again);
    $("[data-clear]").addEventListener("click", () => { redo = []; items.length = 0; paint(); });
    $("[data-ok]").addEventListener("click", () => {
      end();
      cv.toBlob((blob) => {
        if (!blob) { window.notify?.("The drawing could not be saved", "error"); return; }
        result = { blob, json: JSON.stringify({ v: 1, w, h, items }) };
        m.close();
      }, "image/png");
    });
    marks(); paint();
  });
}
