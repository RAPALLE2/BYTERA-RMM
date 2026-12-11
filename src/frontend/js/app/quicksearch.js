// quicksearch.js - quick search bar at the top of the start menu
// ------------------------------------------------------------------
// One field finds apps, modules and agents (clients) and opens them right
// away. Keyboard: just start typing when the menu is open, Up/Down to move,
// Enter opens the first/selected hit, Esc clears the field (a second Esc
// closes the menu). Ctrl+K (or Cmd+K) opens the menu with the search focused
// from anywhere in the dashboard.
//
// Client hits also get small buttons for the most common actions (remote
// screen, terminal, files), so "type the host name, press a button" is enough.

import { state } from "./state.js";
import { getCatalogApps, openMenuApp } from "./startmenu.js";
import { getModules } from "./modules.js";
import { esc } from "./utils.js";
import { clientHasScreen } from "./deviceicons.js";

const MAX_PER_GROUP = { app: 8, module: 6, client: 10 };

// Simple fuzzy score: whole-word/prefix hits beat substrings, substrings
// beat "letters in order". 0 = no match.
function score(hay, q) {
  if (!hay) return 0;
  const h = String(hay).toLowerCase();
  if (h === q) return 100;
  if (h.startsWith(q)) return 80;
  const i = h.indexOf(q);
  if (i >= 0) return (/[\s\-_./@]/.test(h[i - 1] || " ") ? 70 : 50) - Math.min(i, 20) / 2;
  // Letters in order ("rmscr" -> "Remote screen") only for longer queries -
  // with 2-3 letters this matches almost everything.
  if (q.length < 4) return 0;
  let pos = 0;
  for (const ch of q) {
    pos = h.indexOf(ch, pos);
    if (pos < 0) return 0;
    pos++;
  }
  return 20;
}

function best(q, ...fields) {
  let s = 0;
  for (const f of fields) s = Math.max(s, score(f, q));
  return s;
}

function plainIcon(icon) {
  // Catalog icons may already be SVG markup (icons.js) - keep them as they are.
  return icon || "";
}

function collect(q) {
  const out = [];
  // --- apps (only those the user may open - the catalog already knows)
  for (const a of getCatalogApps()) {
    const s = best(q, a.label, a.id);
    if (s) out.push({ kind: "app", id: a.id, label: a.label, icon: plainIcon(a.icon), sub: "App", s });
  }
  // --- modules (active ones). A module with an app opens that app, otherwise
  // the module manager.
  const appIds = new Set(out.map((r) => r.id));
  const allowed = new Set(getCatalogApps().map((a) => a.id));
  for (const m of getModules()) {
    const s = best(q, m.name, m.id, m.description, m.category);
    if (!s) continue;
    // Only an app the user may open (the catalog is already filtered).
    const firstApp = (m.apps || []).find((a) => allowed.has(a.id));
    if (firstApp && appIds.has(firstApp.id)) continue;   // the app hit already covers it
    out.push({ kind: "module", id: m.id, app: firstApp?.id || null, label: m.name || m.id,
               icon: m.icon || "🧩", sub: "Module" + (m.category ? " · " + m.category : ""), s: s - 1 });
  }
  // --- agents / clients
  for (const c of state.clients || []) {
    const s = best(q, c.hostname, c.display_name, c.ip, c.id, c.os, c.platform,
      c.last_user || c.user, c.tenant_name, c.location_name);
    if (!s) continue;
    out.push({ kind: "client", id: c.id, label: c.display_name || c.hostname || c.id,
               icon: c.online ? "🟢" : "⚪",
               sub: [c.ip, c.os || c.platform, c.online ? "online" : "offline"].filter(Boolean).join(" · "),
               online: !!c.online, screen: clientHasScreen(c), s: s - 2 });
  }
  // best hits first, a few per group
  out.sort((a, b) => b.s - a.s);
  const per = { app: 0, module: 0, client: 0 };
  return out.filter((r) => (per[r.kind] = (per[r.kind] || 0) + 1) <= MAX_PER_GROUP[r.kind]);
}

function closeMenu() {
  document.getElementById("start-menu")?.classList.add("hidden");
}

async function openClient(id, action) {
  closeMenu();
  if (action) {
    window.byteraOpenTarget?.clientAction?.(action, id);
    return;
  }
  try {
    const wm = await import("./windowmanager.js");
    wm.minimizeAll?.();
    const sb = await import("./sidebar.js");
    sb.selectClientExternal(id);
  } catch (e) { console.warn("[quicksearch] could not open the client:", e); }
}

function activate(r, action = null) {
  if (!r) return;
  if (r.kind === "app") { closeMenu(); openMenuApp(r.id); }
  else if (r.kind === "module") { closeMenu(); openMenuApp(r.app || "modules"); }
  else if (r.kind === "client") openClient(r.id, action);
}

/** Builds the search bar into the start menu panel (before the grid). */
export function attachQuickSearch(panel, gridEl) {
  const wrap = document.createElement("div");
  wrap.className = "sm-search";
  wrap.innerHTML = `
    <input type="search" class="sm-search-input" placeholder="Search apps, modules and agents…  (Ctrl+K)"
           autocomplete="off" spellcheck="false" aria-label="Quick search" />
    <div class="sm-search-results hidden" role="listbox"></div>`;
  gridEl.before(wrap);
  const input = wrap.querySelector("input");
  const list = wrap.querySelector(".sm-search-results");
  let results = [];
  let sel = 0;

  const showGrid = (on) => {
    gridEl.style.display = on ? "" : "none";
    list.classList.toggle("hidden", on);
  };

  function draw() {
    const q = input.value.trim().toLowerCase();
    if (!q) { results = []; showGrid(true); return; }
    results = collect(q);
    sel = Math.min(sel, Math.max(0, results.length - 1));
    showGrid(false);
    if (!results.length) {
      list.innerHTML = `<div class="sm-search-empty">Nothing found for “${esc(input.value.trim())}”.</div>`;
      return;
    }
    let lastKind = "";
    const label = { app: "Apps", module: "Modules", client: "Agents" };
    list.innerHTML = results.map((r, i) => {
      const head = r.kind !== lastKind ? `<div class="sm-search-group">${label[r.kind]}</div>` : "";
      lastKind = r.kind;
      const acts = r.kind === "client" ? `<span class="sm-search-acts">
          ${r.screen ? `<button class="btn btn-sm" data-act="vnc" title="Remote screen" ${r.online ? "" : "disabled"}>🖥️</button>` : ""}
          <button class="btn btn-sm" data-act="terminal" title="Terminal" ${r.online ? "" : "disabled"}>⌨️</button>
          <button class="btn btn-sm" data-act="explorer" title="Files" ${r.online ? "" : "disabled"}>📁</button>
        </span>` : "";
      return `${head}<div class="sm-search-row${i === sel ? " sel" : ""}" role="option" data-i="${i}">
          <span class="sm-search-icon">${r.icon}</span>
          <span class="sm-search-text"><span class="sm-search-label">${esc(r.label)}</span>
            <span class="sm-search-sub">${esc(r.sub || "")}</span></span>${acts}
        </div>`;
    }).join("");
  }

  function move(d) {
    if (!results.length) return;
    sel = (sel + d + results.length) % results.length;
    list.querySelectorAll(".sm-search-row").forEach((row) => row.classList.toggle("sel", +row.dataset.i === sel));
    list.querySelector(".sm-search-row.sel")?.scrollIntoView({ block: "nearest" });
  }

  input.addEventListener("input", () => { sel = 0; draw(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Enter") { e.preventDefault(); activate(results[sel]); input.value = ""; draw(); }
    else if (e.key === "Escape" && input.value) {
      // First Esc clears the field; the menu's own Esc handler closes it next time.
      e.stopPropagation(); input.value = ""; draw();
    }
  });
  list.addEventListener("click", (e) => {
    const row = e.target.closest(".sm-search-row");
    if (!row) return;
    const r = results[+row.dataset.i];
    const btn = e.target.closest("[data-act]");
    activate(r, btn ? btn.dataset.act : null);
    input.value = ""; draw();
  });
  list.addEventListener("mousemove", (e) => {
    const row = e.target.closest(".sm-search-row");
    if (row && +row.dataset.i !== sel) { sel = +row.dataset.i; move(0); }
  });

  // Focus the field whenever the menu opens, and send typing there.
  const overlay = document.getElementById("start-menu");
  if (overlay) {
    new MutationObserver(() => {
      if (!overlay.classList.contains("hidden")) {
        setTimeout(() => { if (!window.matchMedia?.("(pointer: coarse)").matches) input.focus(); }, 30);
      } else if (input.value) { input.value = ""; draw(); }
    }).observe(overlay, { attributes: true, attributeFilter: ["class"] });
    overlay.addEventListener("keydown", (e) => {
      if (e.target === input || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.length === 1 && !e.target.closest("input, textarea, [contenteditable]")) input.focus();
    });
  }
  // Ctrl+K / Cmd+K from anywhere: open the menu with the search focused.
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "k" || e.key === "K")) {
      // Leave the shortcut to remote screens/terminals that have the focus.
      if (document.activeElement?.closest?.(".rmm-window img[tabindex], .xterm, .term-host, [data-capture-keys]")) return;
      e.preventDefault();
      overlay?.classList.remove("hidden");
      input.focus();
      input.select();
    }
  });
  // New clients / modules while the field shows results -> refresh.
  window.addEventListener("rmm-clients-changed", () => { if (input.value.trim()) draw(); });
}
