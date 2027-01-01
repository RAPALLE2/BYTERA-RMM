// apps/dashboard.js
// -----------------
// The "real" dashboard: three donut charts (hollow in the middle) over all
// managed clients:
//   1. agents online / offline
//   2. operating system distribution
//   3. agent versions on the clients
// When hovering over a segment (or a legend entry) a
// tooltip with the exact count and the affected clients appears.

import { state } from "../app/state.js";
import { esc } from "../app/utils.js";
import { favClientIds, favWebsiteList, favStarHtml, selectClientExternal,
         favPinList, openPin, pinIcon, removePin, pinMenu } from "../app/sidebar.js";
import { renderFleetWidgets, refreshFleetWidgets } from "../app/fleetdash.js";

// (The donut/tooltip/groupBy logic of the fleet overview now lives in
//  fleetcharts.js and is rendered via the widgets [kind "fleetdonut"].)

export function renderDashboard(target) {
  // Count ALL managed clients - also VMs/LXCs that are subordinate to a host
  // (parent_client_id). Previously these were missing in the count.
  const clients = state.clients || [];

  target.innerHTML = `
    <div class="dash-wrap">
      <div class="dash-head">
        <h2 style="margin:0">Dashboard</h2>
        <span style="color:var(--subtext);font-size:13px">${clients.length} managed clients</span>
        <span style="flex:1"></span>
        <span id="fleet-widgets-toolbar"></span>
      </div>
      <div id="dash-favorites" style="display:none;margin-bottom:14px"></div>
      <div id="fleet-widgets" style="margin-bottom:18px"></div>
    </div>
  `;
  // The former FIXED "fleet overview" (three donuts) is now part of the
  // widgets above (fleetdash.js migrates them once) - freely movable,
  // editable, deletable and insertable again there ("+ Widget" -> group
  // "Fleet overview"). The donut display itself lives in fleetcharts.js.

  // User-defined, modular widgets (editable, movable, detachable).
  const widgetHost = target.querySelector("#fleet-widgets");
  renderFleetWidgets(widgetHost, target.querySelector("#fleet-widgets-toolbar"));

  // Live refresh of the widget values on new metrics.
  if (!target._widgetListener) {
    target._widgetListener = () => {
      if (document.body.contains(target)) refreshFleetWidgets(target.querySelector("#fleet-widgets"));
    };
    window.addEventListener("metrics-updated", target._widgetListener);
  }
  // Edit switch from the settings -> rebuild the widget area completely
  // (toolbar + grips appear/disappear).
  if (!target._dasheditListener) {
    target._dasheditListener = () => {
      if (document.body.contains(target))
        renderFleetWidgets(target.querySelector("#fleet-widgets"), target.querySelector("#fleet-widgets-toolbar"));
    };
    window.addEventListener("dashedit-changed", target._dasheditListener);
  }

  // Dashboard favourites: clients AND websites marked for the dashboard
  // (via star). Reacts live to changes of the favourite state.
  function renderDashFavorites() {
    const box = target.querySelector("#dash-favorites");
    if (!box) return;
    const favClients = state.clients.filter((c) => favClientIds("d").includes(c.id));
    const favSites = favWebsiteList("d");
    const pins = favPinList("d");
    if (!favClients.length && !favSites.length && !pins.length) { box.style.display = "none"; box.innerHTML = ""; return; }
    box.style.display = "";

    const clientCards = favClients.map((c) => `
      <div class="panel" data-dashfav-client="${esc(c.id)}"
           style="display:flex;align-items:center;gap:8px;padding:8px 12px;cursor:pointer">
        <span style="color:${c.online ? "var(--online, #3ecf8e)" : "var(--subtext)"}">●</span>
        <span style="font-weight:600">${esc(c.hostname)}</span>
        ${favStarHtml("clients", c.id)}
      </div>`).join("");

    const siteCards = favSites.map((w) => {
      const meta = { name: w.name, url: w.url, clientId: w.clientId, clientHostname: w.clientHostname, open_mode: w.open_mode };
      return `
      <div class="panel" style="display:flex;align-items:center;gap:8px;padding:8px 12px">
        <a href="${esc(w.url || "")}" data-dash-web="${esc(w.id)}"
           title="${esc(w.url || "")}" style="display:flex;align-items:center;gap:8px;text-decoration:none;color:var(--text);cursor:pointer">
          <span>${w.open_mode === "internal" ? "🪟" : "🔗"}</span><span style="font-weight:600">${esc(w.name || w.url || "")}</span>
          <span style="font-size:11px;color:var(--subtext)">${esc(w.clientHostname || "")}</span>
        </a>
        ${favStarHtml("websites", w.id, meta)}
      </div>`;
    }).join("");

    // Self-pinned entries (apps, app sub-pages, client sessions, links)
    const pinCards = pins.map((p) => `
      <div class="panel fav-pin" data-dash-pin="${esc(p.id)}"
           title="${esc(p.sub || p.label || "")}"
           style="display:flex;align-items:center;gap:8px;padding:8px 12px;cursor:pointer">
        <span class="fav-pin-ico">${esc(pinIcon(p))}</span>
        <span style="font-weight:600">${esc(p.label || "Favourite")}</span>
        <span class="fav-star both fav-pin-del" data-pin-del="${esc(p.id)}" title="Remove favourite">★</span>
      </div>`).join("");

    box.innerHTML = `
      <h3 style="margin:0 0 8px;font-size:14px;color:var(--subtext)">★ Pinned</h3>
      <div style="display:flex;flex-wrap:wrap;gap:8px">${pinCards}${clientCards}${siteCards}</div>`;

    box.querySelectorAll("[data-dash-pin]").forEach((el) => el.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); pinMenu(e.clientX, e.clientY, el.dataset.dashPin); }));
    box.querySelectorAll("[data-dash-pin]").forEach((el) =>
      el.addEventListener("click", (e) => {
        const del = e.target.closest("[data-pin-del]");
        if (del) { e.stopPropagation(); removePin(del.dataset.pinDel); renderDashFavorites(); return; }
        openPin(pins.find((x) => x.id === el.dataset.dashPin));
      })
    );
    // Open website favourites according to open_mode (internal/external).
    box.querySelectorAll("[data-dash-web]").forEach((a) =>
      a.addEventListener("click", (e) => {
        e.preventDefault();
        const w = favSites.find((x) => String(x.id) === a.dataset.dashWeb);
        if (w) import("../app/modules.js").then((m) => m.openWebsiteEntry(w));
      })
    );

    box.querySelectorAll("[data-dashfav-client]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (e.target.closest(".fav-star")) return;
        const id = el.dataset.dashfavClient;
        try { selectClientExternal(id); } catch { state.selection = { type: "client", id }; }
      }));
  }
  renderDashFavorites();
  // Rebuild on favourite changes (star clicked elsewhere).
  if (!target._favListener) {
    target._favListener = () => { if (document.body.contains(target)) renderDashFavorites(); };
    window.addEventListener("favorites-changed", target._favListener);
  }

}
