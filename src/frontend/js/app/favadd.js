// favadd.js
// ---------
// Dialog behind the ★ button in the favourites bar.
//
// With it you can pin EVERYTHING the RMM can open - not only the
// things that already have an own star:
//   - app               (e.g. "Terminal overview", "Tickets", "Browser")
//   - app with sub-page (e.g. "Settings" directly on the tab "Source")
//   - client session     (terminal / explorer / screen / Guacamole /
//                         task manager for a specific client)
//   - website / URL      (internally in the browser window or externally)
//   - client / tenant    (jumps there in the sidebar)
//
// The result is stored as a "pin" in sidebar.js (see addPin()) and
// with that - like all UI settings - in the database on the server.

import { esc } from "./utils.js";
import { state } from "./state.js";
import { addPin } from "./sidebar.js";
import { t } from "./i18n.js";
import { getModules, isModuleOn, moduleRequest } from "./modules.js";
import { api, getToken } from "./api.js";
import { BACKEND_URL } from "./config.js";

// Networks of the internal browser (direct / agent links / client networks)
// for website favourites - loaded once per dialog.
async function loadBrowserNetworks() {
  try {
    const r = await fetch(`${BACKEND_URL}/api/browser/networks`, { headers: { Authorization: `Bearer ${getToken()}` } });
    if (!r.ok) return [];
    return (await r.json()).networks || [];
  } catch { return []; }
}

// Apps that know a sensible sub-page. The key is the appId, the
// value the list of possible props.tab values with a display name.
// Keys only, no finished texts: this table is evaluated when the
// module loads, the language is not fixed yet then. `label` is a
// getter so that t() only runs on access.
const APP_SUBPAGES = {
  settings: [
    { value: "general", get label() { return t("tab_general"); } },
    { value: "users", get label() { return t("tab_users"); } },
    // SSO and notifications are own modules/apps now
    { value: "branding", label: "Branding" },
    { value: "source", label: "Source" },
  ],
};

// Window sizes for "app with sub-page" (otherwise the normal opener opens).
const APP_SIZE = {
  settings: { w: 560, h: 620 },
};

const SESSION_ACTIONS = [
  { value: "terminal", label: "Terminal", icon: "🖥️" },
  { value: "explorer", get label() { return t("fa_explorer"); }, icon: "📁" },
  { value: "vnc", get label() { return t("fa_screen"); }, icon: "🖵" },
  { value: "guacamole", label: "Guacamole (RDP/SSH)", icon: "🪟" },
  { value: "taskmanager", get label() { return t("fa_taskmanager"); }, icon: "📈" },
];

// Read the app catalogue from the (hidden) start menu buttons in index.html -
// so the dialog stays up to date automatically when apps are added.
function readAppCatalog() {
  const out = [];
  document.querySelectorAll("#start-menu [data-app]").forEach((btn) => {
    const id = btn.dataset.app;
    if (!id) return;
    const iconEl = btn.querySelector(":scope > .app-icon");
    const labelEl = btn.querySelector(":scope > span:not(.app-icon)");
    out.push({
      id,
      icon: iconEl ? iconEl.textContent.trim() : "⭐",
      label: labelEl ? labelEl.textContent.trim() : id,
    });
  });
  // Apps of active MODULES (no longer present as buttons in index.html)
  for (const m of getModules()) {
    for (const a of m.apps || []) {
      if (a.startmenu === false || out.some((x) => x.id === a.id)) continue;
      out.push({ id: a.id, icon: a.icon || "🧩", label: a.label || a.id });
    }
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

// The look comes from ui.css - only the layout here.
const FIELD_CSS = `width:100%`;

export function openAddFavoriteDialog() {
  const apps = readAppCatalog();
  const clients = [...state.clients].sort((a, b) =>
    String(a.hostname || "").localeCompare(String(b.hostname || ""), "de"));
  const tenants = state.hierarchy?.tenants || [];

  const overlay = document.createElement("div");
  overlay.className = "favadd-overlay";
  overlay.style.cssText = `position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,0.5);
    display:flex;align-items:center;justify-content:center;`;

  overlay.innerHTML = `
    <div class="favadd-box" style="background:var(--panel,#131c2b);color:var(--text,#e8eef7);
      border:1px solid var(--border,#2a3648);border-radius:12px;min-width:400px;max-width:520px;
      width:92vw;padding:18px;box-shadow:0 16px 48px rgba(0,0,0,0.5)">
      <div style="font-size:14px;font-weight:600;margin-bottom:4px">★ ${t("fa_title")}</div>
      <div style="font-size:12px;color:var(--subtext,#8fa3bd);margin-bottom:14px">
        ${t("fa_hint")}
      </div>

      <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">${t("fa_kind")}</label>
      <select id="fa-kind" style="${FIELD_CSS};margin-bottom:12px">
        <option value="app">App</option>
        <option value="session">${t("fa_k_session")}</option>
        <option value="website">${t("fa_k_website")}</option>
        <option value="client">${t("fa_k_client")}</option>
        <option value="tenant">${t("fa_k_tenant")}</option>
        ${isModuleOn("collab") ? `<option value="note">Note</option>` : ""}
        ${isModuleOn("audioplayer") ? `<option value="music">Music (title or playlist)</option>` : ""}
        ${isModuleOn("url-scheme") ? `<option value="link">bytera:// link</option>` : ""}
      </select>

      <div id="fa-fields"></div>

      <label style="display:block;font-size:12px;color:var(--subtext);margin:12px 0 4px">${t("set_display_name")}</label>
      <input id="fa-label" type="text" placeholder="${t("fa_auto_label")}" style="${FIELD_CSS}" />

      <div style="display:flex;gap:16px;margin-top:12px;font-size:12px;color:var(--subtext)">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
          <input type="checkbox" id="fa-dim-s" checked /> ${t("fa_sidebar")}
        </label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
          <input type="checkbox" id="fa-dim-d" /> Dashboard
        </label>
      </div>

      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px">
        <button class="fa-cancel btn">${t("cancel")}</button>
        <button class="fa-ok btn-primary">${t("fa_pin")}</button>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  const kindSel = overlay.querySelector("#fa-kind");
  const fields = overlay.querySelector("#fa-fields");
  const labelInput = overlay.querySelector("#fa-label");

  const opt = (v, l) => `<option value="${esc(v)}">${esc(l)}</option>`;

  function drawFields() {
    const kind = kindSel.value;
    if (kind === "app") {
      fields.innerHTML = `
        <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">App</label>
        <select id="fa-app" style="${FIELD_CSS}">
          ${apps.map((a) => opt(a.id, `${a.icon} ${a.label}`)).join("")}
        </select>
        <div id="fa-sub-wrap" style="display:none;margin-top:10px">
          <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">Sub-page</label>
          <select id="fa-sub" style="${FIELD_CSS}"></select>
        </div>`;
      const appSel = fields.querySelector("#fa-app");
      const wrap = fields.querySelector("#fa-sub-wrap");
      const subSel = fields.querySelector("#fa-sub");
      const syncSub = () => {
        const subs = APP_SUBPAGES[appSel.value];
        if (subs) {
          wrap.style.display = "";
          subSel.innerHTML = opt("", t("fa_whole_app")) + subs.map((s) => opt(s.value, s.label)).join("");
        } else {
          wrap.style.display = "none";
          subSel.innerHTML = "";
        }
        suggestLabel();
      };
      appSel.addEventListener("change", syncSub);
      subSel.addEventListener("change", suggestLabel);
      syncSub();
    } else if (kind === "session") {
      fields.innerHTML = `
        <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">Client</label>
        <select id="fa-client" style="${FIELD_CSS}">
          ${clients.map((c) => opt(c.id, c.hostname)).join("")}
        </select>
        <label style="display:block;font-size:12px;color:var(--subtext);margin:10px 0 4px">Session</label>
        <select id="fa-action" style="${FIELD_CSS}">
          ${SESSION_ACTIONS.filter((a) => a.value !== "guacamole" || isModuleOn("guacamole")).map((a) => opt(a.value, `${a.icon} ${a.label}`)).join("")}
        </select>`;
      fields.querySelector("#fa-client").addEventListener("change", suggestLabel);
      fields.querySelector("#fa-action").addEventListener("change", suggestLabel);
    } else if (kind === "website") {
      fields.innerHTML = `
        <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">URL</label>
        <input id="fa-url" type="text" placeholder="https://…" style="${FIELD_CSS}" />
        <label style="display:block;font-size:12px;color:var(--subtext);margin:10px 0 4px">${t("fa_open_in")}</label>
        <select id="fa-mode" style="${FIELD_CSS}">
          ${opt("internal", "🪟 internal browser window")}
          ${opt("external", "🔗 new browser tab")}
        </select>
        <div id="fa-net-row" style="display:none">
          <label style="display:block;font-size:12px;color:var(--subtext);margin:10px 0 4px">${esc(t("Network (VPN / proxy)"))}</label>
          <select id="fa-net" style="${FIELD_CSS}"><option value="">${esc(t("Automatic"))}</option></select>
          <div style="font-size:11.5px;color:var(--subtext);margin-top:4px">${esc(t("The page opens through this network – e.g. an internal address via the VPN of a client."))}</div>
        </div>`;
      fields.querySelector("#fa-url").addEventListener("input", suggestLabel);
      const modeSel = fields.querySelector("#fa-mode");
      const netRow = fields.querySelector("#fa-net-row");
      const syncNet = () => { netRow.style.display = modeSel.value === "internal" && netRow.dataset.ok ? "" : "none"; };
      modeSel.addEventListener("change", syncNet);
      if (isModuleOn("browser")) loadBrowserNetworks().then((nets) => {
        const sel = fields.querySelector("#fa-net");
        if (!sel || !nets.length) return;
        sel.insertAdjacentHTML("beforeend", nets.map((n) => `<option value="${esc(n.id)}">${esc(n.name)}${n.kind === "client" || n.kind === "agent" ? ` (${esc(n.client || n.kind)})` : ""}${n.online === false ? " – offline" : ""}</option>`).join(""));
        netRow.dataset.ok = "1"; syncNet();
      });
    } else if (kind === "client") {
      fields.innerHTML = `
        <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">Client</label>
        <select id="fa-target" style="${FIELD_CSS}">
          ${clients.map((c) => opt(c.id, c.hostname)).join("")}
        </select>`;
      fields.querySelector("#fa-target").addEventListener("change", suggestLabel);
    } else if (kind === "link") {
      fields.innerHTML = `
        <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">Address</label>
        <div style="display:flex;gap:6px"><input id="fa-link" type="text" placeholder="bytera://…" style="${FIELD_CSS}" />
        <button type="button" class="btn" id="fa-link-pick">Choose …</button></div>`;
      const inp = fields.querySelector("#fa-link");
      inp.addEventListener("input", suggestLabel);
      fields.querySelector("#fa-link-pick").addEventListener("click", async () => {
        const { pickLink } = await import("./links.js");
        const u = await pickLink(inp.value);
        if (u && inp.isConnected) { inp.value = u; suggestLabel(); }
      });
    } else if (kind === "note" || kind === "music") {
      fields.innerHTML = `
        <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">${kind === "note" ? "Note" : "Title or playlist"}</label>
        <select id="fa-item" style="${FIELD_CSS}"></select>`;
      const sel = fields.querySelector("#fa-item"), add = (l, f) => l.forEach((x) => { const o = f(x); if (o) sel.appendChild(o); });
      const mk = (v, l, type = "") => { const o = document.createElement("option"); o.value = v; o.textContent = l; o.dataset.type = type; o.setAttribute("data-no-i18n", ""); return o; };
      const load = kind === "note"
        ? moduleRequest("/api/collab/notepad").then((d) => add(d.notes || [], (n) => mk(n.id, n.title || "Note")))
        : Promise.all([api.getPlaylists().catch(() => []), api.getMedia().catch(() => [])]).then(([p, m]) => {
            add(p || [], (x) => mk(x.id, `📃 ${x.name || "Playlist"}`, "playlist")); add(m || [], (x) => mk(x.id, `🎵 ${x.title || x.name || x.url || ""}`, "item")); });
      load.then(suggestLabel).catch((e) => window.notify?.(e.message, "error"));
      sel.addEventListener("change", suggestLabel);
    } else {
      fields.innerHTML = `
        <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">Tenant</label>
        <select id="fa-target" style="${FIELD_CSS}">
          ${tenants.map((t) => opt(t.id, t.name)).join("")}
        </select>`;
      fields.querySelector("#fa-target").addEventListener("change", suggestLabel);
    }
    labelInput.dataset.auto = "1";
    suggestLabel();
  }

  // Suggest the display name automatically as long as the user has not typed
  // anything own.
  function suggestLabel() {
    if (labelInput.dataset.auto !== "1") return;
    labelInput.value = buildMeta().label || "";
  }
  labelInput.addEventListener("input", () => { labelInput.dataset.auto = "0"; });

  // Build the pin data to be stored from the form fields.
  function buildMeta() {
    const kind = kindSel.value;
    if (kind === "app") {
      const appId = fields.querySelector("#fa-app")?.value;
      const app = apps.find((a) => a.id === appId);
      const sub = fields.querySelector("#fa-sub")?.value || "";
      const subLabel = (APP_SUBPAGES[appId] || []).find((s) => s.value === sub)?.label;
      return {
        kind: "app", appId, icon: app?.icon || "⭐",
        props: sub ? { tab: sub } : {},
        ...(APP_SIZE[appId] || {}),
        label: subLabel ? `${app?.label || appId} → ${subLabel}` : (app?.label || appId),
      };
    }
    if (kind === "session") {
      const clientId = fields.querySelector("#fa-client")?.value;
      const action = fields.querySelector("#fa-action")?.value;
      const c = clients.find((x) => x.id === clientId);
      const a = SESSION_ACTIONS.find((x) => x.value === action);
      return {
        kind: "session", clientId, action, icon: a?.icon,
        label: `${a?.label || action} — ${c?.hostname || ""}`.trim(),
        sub: c?.hostname || "",
      };
    }
    if (kind === "website") {
      const url = (fields.querySelector("#fa-url")?.value || "").trim();
      const open_mode = fields.querySelector("#fa-mode")?.value || "internal";
      let name = url;
      try { name = new URL(url).hostname || url; } catch {}
      const network = open_mode === "internal" ? (fields.querySelector("#fa-net")?.value || "") : "";
      return { kind: "website", url, open_mode, label: name, sub: url, ...(network ? { network } : {}) };
    }
    if (kind === "link") {
      const url = (fields.querySelector("#fa-link")?.value || "").trim();
      return { kind: "link", url, icon: "🔗", sub: url, label: url.replace(/^bytera:\/\//i, "") };
    }
    if (kind === "note" || kind === "music") {
      const o = fields.querySelector("#fa-item")?.selectedOptions[0];
      if (!o) return { kind, targetId: "", label: "" };
      return kind === "note" ? { kind: "app", appId: "notepad", props: { note: o.value }, icon: "📝", w: 980, h: 640, label: o.textContent, targetId: o.value }
        : { kind: "music", targetId: o.value, type: o.dataset.type, icon: "🎵", label: o.textContent.replace(/^\S+ /, "") };
    }
    const targetId = fields.querySelector("#fa-target")?.value;
    if (kind === "client") {
      const c = clients.find((x) => x.id === targetId);
      return { kind: "client", targetId, label: c?.hostname || "" };
    }
    const tn = tenants.find((x) => x.id === targetId);
    return { kind: "tenant", targetId, label: tn?.name || "" };
  }

  const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector(".fa-cancel").addEventListener("click", close);

  overlay.querySelector(".fa-ok").addEventListener("click", () => {
    const meta = buildMeta();
    const typed = labelInput.value.trim();
    if (typed) meta.label = typed;
    if (meta.kind === "website" && !meta.url) {
      window.notify?.(t("fa_need_url"), "warn", 4000);
      return;
    }
    if (meta.kind === "link" && !/^bytera:\/\/./i.test(meta.url)) { window.notify?.("Please enter a bytera:// address", "warn", 4000); return; }
    if ((meta.kind === "session" && !meta.clientId) || (["note", "music"].includes(kindSel.value) && !meta.targetId) ||
        ((meta.kind === "client" || meta.kind === "tenant") && !meta.targetId)) {
      window.notify?.(t("fa_need_entry"), "warn", 4000);
      return;
    }
    const dims = {
      s: overlay.querySelector("#fa-dim-s").checked,
      d: overlay.querySelector("#fa-dim-d").checked,
    };
    if (!dims.s && !dims.d) dims.s = true;
    addPin(meta, dims);
    window.notify?.(t("fa_pinned", { name: meta.label }), "success", 2500);
    close();
  });

  kindSel.addEventListener("change", drawFields);
  drawFields();
  setTimeout(() => kindSel.focus(), 30);
}
