// docedit.js (module "collab", feature "notepad")
// -----------------------------------------------
// Editor for formatted notes ("documents"): headings, lists, tables, colors, links, images and
// drawings. The content is simple HTML with ONE BLOCK PER LINE (paragraph, list item, table
// row): this way the backend can merge the changes of several people line by line.
//
// Security: notes come from other users too. Everything that gets into the page is rebuilt from
// an allow list (tags, attributes, styles) - scripts, event handlers and foreign addresses
// cannot survive that. Images only come from the media folder of the notebook.
//
//   createDocEditor(box, { upload(file, draw) -> name, media(name) -> object URL,
//                          strokes(name) -> json, onInput(), readOnly })
//     -> { get(), set(html), focus(), html() , el }

import { linkMenu, openLink, pickLink } from "/js/app/links.js";
import { esc, uiChoice, uiPrompt } from "/js/app/utils.js";
import { openDrawPad } from "./drawpad.js";

const TAGS = new Set(["P", "H1", "H2", "H3", "UL", "OL", "LI", "B", "STRONG", "I", "EM", "U", "S", "STRIKE", "DEL", "A", "BR", "HR",
  "BLOCKQUOTE", "PRE", "CODE", "TABLE", "TBODY", "THEAD", "TR", "TD", "TH", "SPAN", "SUB", "SUP", "IMG"]);
const DROP = new Set(["SCRIPT", "STYLE", "TITLE", "HEAD", "META", "LINK", "IFRAME", "OBJECT", "EMBED", "TEMPLATE", "NOSCRIPT", "SVG", "MATH", "TEXTAREA", "SELECT", "BUTTON", "FORM"]);
const BLOCK = new Set(["P", "H1", "H2", "H3", "UL", "OL", "BLOCKQUOTE", "PRE", "TABLE", "HR"]);
const MEDIA_RE = /(?:^|\/)([0-9a-f]{32}\.(?:png|jpg|gif|webp))$/;
const COLOR_RE = /^(#[0-9a-f]{3,8}|rgba?\([\d.,%\s/]+\)|[a-z]{3,20})$/i;
const SIZE_RE = /^\d{1,3}(\.\d+)?%$/;

function styleOf(el) {
  const out = [];
  const put = (name, re) => { const v = el.style?.getPropertyValue(name)?.trim(); if (v && re.test(v)) out.push(`${name}:${v}`); };
  put("color", COLOR_RE); put("background-color", COLOR_RE); put("text-align", /^(left|center|right|justify)$/);
  if (el.tagName === "IMG") put("width", SIZE_RE);
  if (/^(bold|[6-9]00)$/.test(el.style?.fontWeight || "")) out.push("font-weight:bold");
  if (el.style?.fontStyle === "italic") out.push("font-style:italic");
  const deco = el.style?.textDecorationLine || el.style?.textDecoration || "";
  const lines = ["underline", "line-through"].filter((x) => deco.includes(x));
  if (lines.length) out.push(`text-decoration:${lines.join(" ")}`);
  return out.join(";");
}

/** Rebuild a node from the allow list as text. `nl` = put blocks inside onto their own lines. */
function ser(n) {
  if (n.nodeType === 3) return esc(n.data.replace(/\u200b/g, "").replace(/[\r\n]+/g, " ")).replace(/\u00a0/g, "&nbsp;");
  if (n.nodeType !== 1 || DROP.has(n.tagName)) return "";
  const kids = () => [...n.childNodes].map(ser).join("");
  const tag = n.tagName;
  if (!TAGS.has(tag)) return kids();
  const attrs = [];
  const at = (k, v) => attrs.push(` ${k}="${esc(v)}"`);
  if (tag === "IMG") {
    const name = n.dataset.m || MEDIA_RE.exec(n.getAttribute("src") || "")?.[1];
    if (!name || !MEDIA_RE.test(name)) return "";
    at("src", `../.media/${name}`);
    const bg = n.getAttribute("data-bg");
    if (bg && MEDIA_RE.test(bg)) at("data-bg", bg);
    if (n.hasAttribute("data-draw")) at("data-draw", "1");
  }
  if (tag === "A") {
    const href = n.getAttribute("href") || "";
    if (!/^(https?:|mailto:|bytera:)/i.test(href)) return kids();
    at("href", href);
  }
  if (tag === "TD" || tag === "TH") for (const k of ["colspan", "rowspan"]) if (/^\d{1,2}$/.test(n.getAttribute(k) || "")) at(k, n.getAttribute(k));
  const st = styleOf(n);
  if (st) at("style", st);
  if (tag === "SPAN" && !attrs.length) return kids();
  const low = tag.toLowerCase();
  if (tag === "BR" || tag === "HR" || tag === "IMG") return `<${low}${attrs.join("")}>`;
  if (tag === "PRE") return `<pre${attrs.join("")}>${[...n.childNodes].map((c) => (c.nodeType === 3 ? esc(c.data).replace(/\r?\n/g, "<br>") : ser(c))).join("")}</pre>`;
  if (tag === "UL" || tag === "OL" || tag === "TABLE" || tag === "TBODY" || tag === "THEAD") {
    const inner = [...n.children].map(ser).filter(Boolean).join("\n");
    return inner ? `<${low}${attrs.join("")}>\n${inner}\n</${low}>` : "";
  }
  return `<${low}${attrs.join("")}>${kids()}</${low}>`;
}

/** Top-level blocks of a container as clean HTML strings. */
function blocks(root) {
  const out = [];
  let loose = "";
  const flush = () => { if (loose.replace(/<br>|&nbsp;|\s/g, "")) out.push(`<p>${loose}</p>`); loose = ""; };
  const walk = (parent) => {
    for (const n of parent.childNodes) {
      if (n.nodeType === 1 && DROP.has(n.tagName)) continue;
      if (n.nodeType === 1 && BLOCK.has(n.tagName)) { flush(); const h = ser(n); if (h) out.push(h); }
      else if (n.nodeType === 1 && !TAGS.has(n.tagName) && (n.tagName === "DIV" || [...n.children].some((c) => BLOCK.has(c.tagName) || c.tagName === "DIV"))) {
        flush();
        if ([...n.children].some((c) => BLOCK.has(c.tagName) || c.tagName === "DIV")) walk(n);
        else { const h = [...n.childNodes].map(ser).join(""); out.push(`<p>${h || "<br>"}</p>`); }
        flush();
      } else loose += ser(n);
    }
  };
  walk(root); flush();
  return out;
}

const parse = (html) => new DOMParser().parseFromString(String(html || ""), "text/html").body;
/** Note HTML -> plain text (list preview, search). */
export const htmlToText = (html) => parse(String(html || "").replace(/<\/(p|h\d|li|tr|pre|blockquote|td|th)>|<br>/g, " $&")).textContent.replace(/\s+/g, " ").trim();
/** Plain text -> note HTML. */
export const textToHtml = (text) => String(text || "").split(/\r?\n/).map((l) => {
  const h = /^(#{1,3})\s+(.*)$/.exec(l);
  return h ? `<h${h[1].length}>${esc(h[2])}</h${h[1].length}>` : `<p>${esc(l) || "<br>"}</p>`;
}).join("\n");

/** Keep a text position in place when the text around it changes. */
export function shiftPos(pos, a, b) {
  let p = 0;
  const max = Math.min(a.length, b.length);
  while (p < max && a[p] === b[p]) p++;
  if (pos <= p) return pos;
  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return pos >= a.length - s ? pos + b.length - a.length : Math.min(pos, b.length);
}

const BTN = [
  ["bold", "<b>B</b>", "Bold (Ctrl+B)"], ["italic", "<i>I</i>", "Italic (Ctrl+I)"], ["underline", "<u>U</u>", "Underline (Ctrl+U)"],
  ["strikeThrough", "<s>S</s>", "Strikethrough"], "|",
  ["insertUnorderedList", "•≡", "Bullet list"], ["insertOrderedList", "1.", "Numbered list"],
  ["justifyLeft", "⇤", "Align left"], ["justifyCenter", "↔", "Center"], ["justifyRight", "⇥", "Align right"], "|",
];

export function createDocEditor(box, { upload, media, strokes, onInput, readOnly = false }) {
  box.innerHTML = `
    <style>
      .np-doc { outline:0; flex:1; overflow:auto; padding:16px 20px; font-size:14px; line-height:1.6; min-height:0; word-break:break-word }
      .np-doc > *:first-child { margin-top:0 } .np-doc p { margin:0 0 8px } .np-doc h1 { font-size:24px; margin:14px 0 8px } .np-doc h2 { font-size:19px; margin:12px 0 6px }
      .np-doc h3 { font-size:16px; margin:10px 0 6px } .np-doc img { max-width:100%; vertical-align:middle; border-radius:4px; cursor:pointer; min-width:24px; min-height:24px }
      .np-doc img.np-sel { outline:3px solid var(--accent) } .np-doc table { border-collapse:collapse; width:100%; margin:0 0 10px }
      .np-doc td, .np-doc th { border:1px solid var(--border); padding:5px 8px; min-width:30px; vertical-align:top; text-align:left }
      .np-doc blockquote { border-left:3px solid var(--accent); margin:0 0 8px; padding:2px 12px; color:var(--subtext) }
      .np-doc pre { background:var(--panel-2); padding:8px 10px; border-radius:6px; white-space:pre-wrap } .np-doc a { color:var(--accent) }
      .np-tb { display:flex; gap:4px; flex-wrap:wrap; align-items:center; padding:6px 10px; border-bottom:1px solid var(--border) }
      .np-tb .sep { width:1px; height:20px; background:var(--border); margin:0 3px }
    </style>
    ${readOnly ? "" : `<div class="np-tb">
      <select data-block class="input-sm" title="Paragraph style" style="width:auto">
        <option value="P">Text</option><option value="H1">Heading 1</option><option value="H2">Heading 2</option><option value="H3">Heading 3</option>
        <option value="BLOCKQUOTE">Quote</option><option value="PRE">Code</option></select>
      ${BTN.map((b) => (b === "|" ? `<span class="sep"></span>` : `<button class="btn-tool" data-cmd="${b[0]}" title="${b[2]}">${b[1]}</button>`)).join("")}
      <label class="btn-tool" title="Text color" style="position:relative">A<input type="color" data-color="foreColor" value="#e11d48" style="position:absolute;inset:0;opacity:0;cursor:pointer"></label>
      <label class="btn-tool" title="Highlight" style="position:relative">🖍️<input type="color" data-color="hiliteColor" value="#facc15" style="position:absolute;inset:0;opacity:0;cursor:pointer"></label>
      <span class="sep"></span>
      <button class="btn-tool" data-a="link" title="Link">🔗</button>
      <button class="btn-tool" data-a="table" title="Table">▦</button>
      <button class="btn-tool" data-a="image" title="Insert image (paste and drag &amp; drop work too)">🖼️</button>
      <button class="btn-tool" data-a="draw" title="Insert drawing">🎨</button>
      <button class="btn-tool" data-a="plain" title="Remove formatting">⌫</button>
      <input type="file" data-file accept="image/png,image/jpeg,image/gif,image/webp" multiple style="display:none">
      <span data-img style="display:none;gap:4px;align-items:center"><span class="sep"></span>
        ${["25%", "50%", "75%", "100%"].map((x) => `<button class="btn-tool" data-size="${x}" title="Image width">${x}</button>`).join("")}
        <button class="btn-tool" data-a="paint" title="Draw on the image">✏️</button>
        <button class="btn-tool" data-a="rmimg" title="Remove image">🗑️</button></span>
    </div>`}
    <div class="np-doc" data-doc data-no-i18n ${readOnly ? "" : `contenteditable="true"`} spellcheck="true"></div>`;
  const doc = box.querySelector("[data-doc]");
  const bar = box.querySelector(".np-tb");
  let range = null, selImg = null;

  const changed = () => {
    // Pasted copies of images only know their name - load them (with login).
    for (const img of doc.querySelectorAll("img[data-m]:not([src])")) media(img.dataset.m).then((u) => { img.src = u; }).catch(() => {});
    onInput?.();
  };

  // Load images with login; a missing one stays visible as a gap with a hint.
  function hydrate(root) {
    for (const img of root.querySelectorAll("img:not([data-m])")) {
      const name = MEDIA_RE.exec(img.getAttribute("src") || "")?.[1];
      img.removeAttribute("src");
      if (!name) continue;
      img.dataset.m = name;
      media(name).then((u) => { img.src = u; }).catch(() => { img.alt = "🖼️ ?"; });
    }
  }
  // Fragments are parsed inert and hydrated BEFORE they get into the page, so the
  // browser never requests the relative address in the file.
  function toNodes(html) {
    const b = parse(html);
    hydrate(b);
    return [...b.childNodes].filter((n) => n.nodeType === 1);
  }

  const get = () => blocks(doc).join("\n");

  // ---- caret as a position in the text (survives replaced paragraphs)
  function caret() {
    const s = getSelection();
    if (!s.rangeCount || !doc.contains(s.anchorNode) || document.activeElement !== doc) return null;
    const r = document.createRange(); r.selectNodeContents(doc); r.setEnd(s.anchorNode, s.anchorOffset);
    return r.toString().length;
  }
  function setCaret(pos) {
    const w = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (pos <= n.length) { getSelection().collapse(n, pos); return; }
      pos -= n.length;
    }
  }

  /** New state from outside: only the changed blocks are exchanged. */
  function set(html) {
    const clean = blocks(parse(html));
    const old = [...doc.childNodes].map((n) => ({ n, h: n.nodeType === 1 && BLOCK.has(n.tagName) ? ser(n) : null }));
    const pos = caret(), before = doc.textContent, anchor = getSelection().anchorNode;
    let j = 0, cur = doc.firstChild;
    for (const h of clean) {
      let k = j;
      while (k < old.length && old[k].h !== h) k++;
      if (k < old.length) {
        while (cur && cur !== old[k].n) { const nx = cur.nextSibling; cur.remove(); cur = nx; }
        cur = old[k].n.nextSibling; j = k + 1;
      } else for (const n of toNodes(h)) doc.insertBefore(n, cur);
    }
    while (cur) { const nx = cur.nextSibling; cur.remove(); cur = nx; }
    if (!doc.firstChild && !readOnly) doc.innerHTML = "<p><br></p>";
    if (pos !== null && !doc.contains(anchor)) setCaret(shiftPos(pos, before, doc.textContent));
    if (selImg && !doc.contains(selImg)) pick(null);
  }

  if (!readOnly) {
    try { document.execCommand("styleWithCSS", false, true); document.execCommand("defaultParagraphSeparator", false, "p"); } catch { /* old browser */ }
  }
  const keep = () => { const s = getSelection(); if (s.rangeCount && doc.contains(s.anchorNode)) range = s.getRangeAt(0).cloneRange(); };
  const back = () => { doc.focus(); if (range && doc.contains(range.startContainer)) { const s = getSelection(); s.removeAllRanges(); s.addRange(range); } };
  const cmd = (c, v) => { back(); document.execCommand(c, false, v); keep(); changed(); };

  function pick(img) {
    selImg?.classList.remove("np-sel");
    selImg = img;
    img?.classList.add("np-sel");
    const t = bar?.querySelector("[data-img]"); if (t) t.style.display = img ? "inline-flex" : "none";
  }

  function insertNode(n) {
    back();
    const s = getSelection();
    if (!s.rangeCount || !doc.contains(s.anchorNode)) { doc.appendChild(n); }
    else { const r = s.getRangeAt(0); r.deleteContents(); r.insertNode(n); r.setStartAfter(n); r.collapse(true); s.removeAllRanges(); s.addRange(r); }
    keep(); changed();
  }
  async function makeImg(name, blob) {
    const img = document.createElement("img");
    img.dataset.m = name; img.src = URL.createObjectURL(blob);
    return img;
  }
  async function addFiles(files) {
    for (const f of files) {
      try { insertNode(await makeImg(await upload(f), f)); }
      catch (e) { window.notify?.(`Image not inserted: ${e.message}`, "error"); }
    }
  }
  async function draw(img) {
    keep();
    let opts = {};
    try {
      if (img?.hasAttribute("data-draw")) {
        opts.strokes = await strokes(img.dataset.m);
        const bg = img.getAttribute("data-bg");
        if (bg) opts.background = await load(await media(bg));
      } else if (img) opts.background = await load(img.src);
    } catch (e) { window.notify?.(`Drawing cannot be opened: ${e.message}`, "error"); return; }
    const res = await openDrawPad(opts);
    if (!res) return;
    try {
      const name = await upload(new File([res.blob], "drawing.png", { type: "image/png" }), res.json);
      const neu = await makeImg(name, res.blob);
      neu.setAttribute("data-draw", "1");
      if (img && doc.contains(img)) {
        const bg = img.hasAttribute("data-draw") ? img.getAttribute("data-bg") : img.dataset.m;
        if (bg) neu.setAttribute("data-bg", bg);
        if (img.style.width) neu.style.width = img.style.width;
        img.replaceWith(neu); pick(null); changed();
      } else insertNode(neu);
    } catch (e) { window.notify?.(`Drawing not saved: ${e.message}`, "error"); }
  }
  const load = (src) => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error("image cannot be loaded")); i.src = src; });

  if (!readOnly) {
    // Toolbar clicks must not take the selection away from the text.
    bar.addEventListener("mousedown", (e) => { keep(); if (e.target.closest("button")) e.preventDefault(); });
    bar.querySelectorAll("[data-cmd]").forEach((b) => b.addEventListener("click", () => cmd(b.dataset.cmd)));
    bar.querySelectorAll("[data-color]").forEach((i) => i.addEventListener("change", () => cmd(i.dataset.color, i.value)));
    bar.querySelector("[data-block]").addEventListener("change", (e) => cmd("formatBlock", `<${e.target.value}>`));
    bar.querySelectorAll("[data-size]").forEach((b) => b.addEventListener("click", () => { if (selImg) { selImg.style.width = b.dataset.size; changed(); } }));
    const file = bar.querySelector("[data-file]");
    file.addEventListener("change", () => { const f = [...file.files]; file.value = ""; addFiles(f); });
    const act = {
      image: () => file.click(),
      draw: () => draw(null),
      paint: () => selImg && draw(selImg),
      rmimg: () => { if (selImg) { const i = selImg; pick(null); i.remove(); changed(); } },
      plain: () => { cmd("removeFormat"); },
      async link() {
        const u = await pickLink();
        if (!u) return;
        if (range && !range.collapsed) cmd("createLink", u);
        else { back(); document.execCommand("insertHTML", false, `<a href="${esc(u)}">${esc(u)}</a>&nbsp;`); keep(); changed(); }
      },
      async table() {
        const v = await uiChoice("Insert table", [[2, 2], [3, 3], [4, 3], [5, 4]].map(([r, c]) => ({ label: `${r} × ${c}`, value: `${r},${c}` })));
        if (!v) return;
        const [r, c] = v.split(",").map(Number);
        const row = (t) => `<tr>${`<${t}><br></${t}>`.repeat(c)}</tr>`;
        back();
        // As a sibling of the current paragraph, never inside of it.
        let at = getSelection().anchorNode;
        while (at && at.parentNode !== doc) at = at.parentNode;
        const nodes = toNodes(`<table><tbody>${row("th")}${row("td").repeat(r - 1)}</tbody></table><p><br></p>`);
        if (at) at.after(...nodes); else doc.append(...nodes);
        getSelection().collapse(nodes[0].querySelector("th"), 0); keep(); changed();
      },
    };
    bar.querySelectorAll("[data-a]").forEach((b) => b.addEventListener("click", () => act[b.dataset.a]()));
    doc.addEventListener("input", changed);
    doc.addEventListener("keyup", keep);
    doc.addEventListener("mouseup", keep);
    doc.addEventListener("dblclick", (e) => { if (e.target.tagName === "IMG") draw(e.target); });
    doc.addEventListener("keydown", (e) => {
      if (selImg && (e.key === "Delete" || e.key === "Backspace")) { e.preventDefault(); act.rmimg(); }
      // Tab moves through the table cells, a new row is added at the end.
      const cell = e.key === "Tab" && getSelection().anchorNode?.parentElement?.closest?.("td,th") || (e.key === "Tab" && getSelection().anchorNode?.closest?.("td,th"));
      if (cell && doc.contains(cell)) {
        e.preventDefault();
        const cells = [...cell.closest("table").querySelectorAll("td,th")];
        let nx = cells[cells.indexOf(cell) + (e.shiftKey ? -1 : 1)];
        if (!nx && !e.shiftKey) {
          const tr = document.createElement("tr");
          tr.innerHTML = "<td><br></td>".repeat(cell.parentElement.children.length);
          cell.parentElement.after(tr); nx = tr.firstChild; changed();
        }
        if (nx) getSelection().collapse(nx, 0);
      }
    });
    doc.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
      const html = e.clipboardData?.getData("text/html");
      if (files.length && !html?.includes("<table")) { e.preventDefault(); keep(); addFiles(files); return; }
      if (html) {
        e.preventDefault();
        const clean = blocks(parse(html));
        const inline = clean.length === 1 && /^<p[^>]*>(.*)<\/p>$/s.exec(clean[0]);
        const tmp = document.createElement("div"); tmp.append(...toNodes(inline ? `<p>${inline[1]}</p>` : clean.join("\n")));
        document.execCommand("insertHTML", false, inline ? tmp.firstChild?.innerHTML || "" : tmp.innerHTML);
      }
    });
    doc.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
    doc.addEventListener("drop", (e) => {
      const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith("image/"));
      if (files.length) { e.preventDefault(); e.stopPropagation(); addFiles(files); }
    });
  }
  doc.addEventListener("click", (e) => {
    pick(!readOnly && e.target.tagName === "IMG" ? e.target : null);
    const a = e.target.closest("a[href]");
    if (!a) return;
    e.preventDefault();
    const url = a.getAttribute("href");
    // While writing, a click must still be able to set the cursor: it shows the menu of the
    // link; Ctrl+click - or any click in a read-only note - opens it directly.
    if (readOnly) openLink(url, { tab: e.ctrlKey || e.metaKey });
    else if (e.ctrlKey || e.metaKey) openLink(url);
    else menu(e, a, url);
  });
  const menu = (e, a, url) => linkMenu(e.clientX, e.clientY, url, readOnly ? [] : [
    { separator: true },
    { icon: "✏️", label: "Edit link", onClick: async () => { const u = await pickLink(url); if (u && a.isConnected) { if (a.textContent === url) a.textContent = u; a.setAttribute("href", u); changed(); } } },
    { icon: "✕", label: "Remove link", onClick: () => { a.replaceWith(...a.childNodes); changed(); } },
  ]);
  doc.addEventListener("contextmenu", (e) => {
    const a = e.target.closest("a[href]");
    if (a) { e.preventDefault(); e.stopPropagation(); menu(e, a, a.getAttribute("href")); }
  });
  // An address that was just typed becomes a link with the next space or Enter.
  if (!readOnly) doc.addEventListener("keyup", (e) => {
    if (e.key !== " " && e.key !== "Enter") return;
    const s = getSelection(), n = e.key === " " ? s.anchorNode : (s.anchorNode?.nodeType === 1 ? s.anchorNode : s.anchorNode?.parentElement)?.closest?.("p,li,div")?.previousSibling?.lastChild;
    if (!n || n.nodeType !== 3 || !doc.contains(n) || n.parentElement.closest("a,pre,code")) return;
    const end = e.key === " " ? s.anchorOffset : n.length, m = /(?:^|\s)((?:https?:\/\/|bytera:\/\/|www\.)[^\s\u00a0]+)[\s\u00a0]?$/i.exec(n.data.slice(0, end));
    if (!m) return;
    const from = m.index + m[0].indexOf(m[1]), url = m[1].replace(/[.,;:!?)]+$/, "");
    const r = document.createRange(); r.setStart(n, from); r.setEnd(n, from + url.length);
    const a = document.createElement("a"); a.href = /^www\./i.test(url) ? `https://${url}` : url;
    const [node, off] = [s.anchorNode, s.anchorOffset];
    r.surroundContents(a);
    if (node === n) { const rest = a.nextSibling; if (rest) s.collapse(rest, Math.min(rest.length, off - from - url.length)); }
    changed();
  });

  /** Complete page with embedded images (export, print). */
  async function html(title) {
    const c = parse(get());
    for (const img of c.querySelectorAll("img")) {
      const name = MEDIA_RE.exec(img.getAttribute("src") || "")?.[1];
      try {
        const blob = await (await fetch(await media(name))).blob();
        img.setAttribute("src", await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); }));
        const real = await load(img.getAttribute("src"));
        // Word ignores percentages: fixed width for the usual page width.
        const pct = parseFloat(img.style.width) || 100;
        img.setAttribute("width", String(Math.round(Math.min(real.naturalWidth, 640) * (img.style.width ? pct / 100 * 640 / Math.min(real.naturalWidth, 640) : 1))));
      } catch { img.remove(); }
    }
    return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>body{font-family:Calibri,Arial,sans-serif;font-size:11pt;line-height:1.45}
      table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:4px 7px;text-align:left;vertical-align:top}img{max-width:100%}
      blockquote{border-left:3px solid #999;margin-left:0;padding-left:12px;color:#555}pre{background:#f3f4f6;padding:8px}</style></head><body>${c.innerHTML}</body></html>`;
  }

  return { el: doc, get, set, html, focus: () => doc.focus() };
}
