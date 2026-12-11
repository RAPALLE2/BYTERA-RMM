// styles.js (module "styles") - loads the style of the signed-in user
// ------------------------------------------------------------------------
// The core only knows "futuristic" (default). All other styles live in
// this module under styles/<folder>/style.json - see ../README.md.
//
// Flow after login (init is called by modules.js):
//   1. determine the wanted style (state.user.design, resolved by the backend)
//   2. include its CSS files, set body classes
//   3. start the layout engine ("classic" | "classic-hard" | "none")
//   4. run the style's optional own script (style.json "js")
// Errors in a style fall back to "futuristic" instead of blocking the
// UI.

import { state } from "/js/app/state.js";
import { applyBaseStyle } from "/js/app/styles.js";

function addCss(href) {
  if (document.querySelector(`link[data-style-css="${CSS.escape(href)}"]`)) return;
  const l = document.createElement("link");
  l.rel = "stylesheet";
  l.href = href;
  l.dataset.styleCss = href;
  document.head.appendChild(l);
}

export async function init({ module, req }) {
  const want = state.user?.design || "futuristic";
  if (want === "futuristic") return;
  let style = null;
  try {
    const res = await req("/api/styles");
    style = (res.styles || []).find((s) => s.id === want) || null;
  } catch (e) {
    console.warn("[styles] list not loadable:", e);
  }
  if (!style || style.builtin) { applyBaseStyle("futuristic"); return; }

  const base = `${module.base}styles/${style.dir}/`;
  try {
    applyBaseStyle(style.id);
    for (const cls of String(style.bodyClass || "").split(/\s+/).filter(Boolean)) document.body.classList.add(cls);
    if (style.layout === "classic" || style.layout === "classic-hard") addCss(`${module.base}engine/layout.css`);
    for (const c of style.css || []) addCss(new URL(c, location.origin + base).pathname);

    if (style.layout === "classic" || style.layout === "classic-hard") {
      const eng = await import(`${module.base}engine/classic.js`);
      await eng.start({ hard: style.layout === "classic-hard" });
    }
    if (style.js) {
      const mod = await import(new URL(style.js, location.origin + base).pathname);
      if (typeof mod.apply === "function") await mod.apply({ style, base, module, req });
    }
  } catch (e) {
    console.error(`[styles] style "${style.id}" failed - back to futuristic:`, e);
    window.notify?.(`Style "${style.name}" could not be loaded: ${e.message}`, "error", 12000);
    for (const cls of String(style.bodyClass || "").split(/\s+/).filter(Boolean)) document.body.classList.remove(cls);
    applyBaseStyle("futuristic");
  }
}
