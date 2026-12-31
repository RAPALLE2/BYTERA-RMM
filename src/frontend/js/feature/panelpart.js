// apps/panelpart.js
// -----------------
// Renders a building block detached from the dashboard (status, actions,
// websites or an overview folder with metrics/notes/disk) as an own
// window. The client stays completely normal in the dashboard/sidebar;
// this window is only an additional, permanently visible view.
//
// Reopened automatically on reload via the window persistence
// (props: clientId, part, subs, activeSub).

import { findClient } from "../app/state.js";
import { esc } from "../app/utils.js";
import { t } from "../app/i18n.js";
import { registerCleanup } from "../app/windowmanager.js";
import { dashboardSocket } from "../app/socket.js";
import {
  renderStatusPart, renderActionsPart, renderWebsitesPart,
  renderOverviewSub, OVERVIEW_SUBS, renderChildrenPart,
} from "../app/panel.js";
import { warrantyInfo } from "../app/dashwidgets.js";

// Detached warranty panel (display only - the date is changed in the
// dashboard edit mode or under "Edit client").
function renderWarrantyView(target, client) {
  const info = warrantyInfo(client.warranty_until);
  target.innerHTML = `
    <div style="padding:14px;display:flex;flex-direction:column;gap:6px">
      <div style="font-size:26px;font-weight:800;color:${info.color};line-height:1.15">${esc(info.text)}</div>
      <div style="font-size:13px;color:var(--subtext)">${esc(info.sub)}</div>
    </div>`;
}

export function renderPanelPart(body, win) {
  const { clientId, part } = win.props;
  let activeSub = win.props.activeSub || (win.props.subs && win.props.subs[0]) || "metrics";
  const subs = win.props.subs || null;
  // NEW: complete panel definitions of the folder children (incl. metric/kind for
  // self-added metric widgets). Fixes the bug that detached
  // folder widgets were always rendered generically as "cmetric". "subs"
  // stays as a fallback for old, already persisted windows.
  const panels = Array.isArray(win.props.panels) && win.props.panels.length ? win.props.panels : null;
  let activePanelId = win.props.activePanelId
    || (panels && panels[0] ? panels[0].id : null);

  // -----------------------------------------------------------------
  // BUGFIX: folder children of type "actions", "websites" or "status"
  // were ALWAYS rendered as metrics in the detached window because
  // renderOverviewSub only knows metrics/notes/disk and everything unknown
  // falls back to metrics. This router passes every child type to the
  // correct renderer (identical to the client view).
  // -----------------------------------------------------------------
  function renderFolderChild(target, client, type, show = null) {
    target.classList.toggle("actions-panel", type === "actions" || type === "websites");
    if (type === "actions")       return renderActionsPart(target, client, show);
    if (type === "websites")      return renderWebsitesPart(target, client);
    if (type === "status")        { target.innerHTML = ""; return renderStatusPart(target, client, show); }
    if (type === "warranty")      { target.innerHTML = ""; return renderWarrantyView(target, client); }
    if (type === "children")      { target.innerHTML = ""; return renderChildrenPart(target, client); }
    const rr = () => renderOverviewSub(target, client, type, rr);
    rr();
  }

  function draw() {
    const client = findClient(clientId);
    if (!client) {
      body.innerHTML = `<div style="padding:20px;color:var(--subtext)">${t("client_not_found")}</div>`;
      return;
    }

    // Whole client as window: embed the complete (customizable) detail view.
    if (part === "client") {
      body.innerHTML = `
        <div style="padding:12px">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
            <strong style="font-size:14px">${esc(client.hostname)}</strong>
            <span id="pp-toolbar-${win.key}"></span>
          </div>
          <div id="pp-layout-${win.key}"></div>
        </div>`;
      import("../app/dashlayout.js").then(({ renderClientLayout }) => {
        renderClientLayout(
          body.querySelector(`#pp-layout-${win.key}`),
          body.querySelector(`#pp-toolbar-${win.key}`),
          client
        );
      });
      return;
    }

    body.innerHTML = `
      <div class="panelpart-wrap">
        ${part === "folder" && panels ? `
          <div class="tab-bar panelpart-tabs">
            ${panels.map((p) => `<button class="tab-btn ${p.id === activePanelId ? "active" : ""}" data-panelid="${esc(p.id)}">${esc(p._label || (OVERVIEW_SUBS[p.type] ? OVERVIEW_SUBS[p.type]() : p.type))}</button>`).join("")}
          </div>` : ""}
        ${part === "folder" && !panels && subs ? `
          <div class="tab-bar panelpart-tabs">
            ${subs.map((s) => `<button class="tab-btn ${s === activeSub ? "active" : ""}" data-sub="${esc(s)}">${OVERVIEW_SUBS[s] ? OVERVIEW_SUBS[s]() : esc(s)}</button>`).join("")}
          </div>` : ""}
        <div class="panelpart-body ${part === "actions" || part === "websites" || part === "children" ? "actions-panel" : ""} ${part === "folder" ? "overview-content" : ""}"></div>
      </div>
    `;

    const target = body.querySelector(".panelpart-body");
    if (part === "status") renderStatusPart(target, client, win.props.show);
    else if (part === "actions") renderActionsPart(target, client, win.props.show);
    else if (part === "websites") renderWebsitesPart(target, client);
    else if (part === "warranty") renderWarrantyView(target, client);
    else if (part === "children") renderChildrenPart(target, client);
    else if (part === "cmetric") {
      import("../app/clientmetrics.js").then(({ renderClientMetric }) =>
        renderClientMetric(target, client, { id: win.key, metric: win.props.metric, kind: win.props.kind }));
    }
    else if (part === "folder") {
      if (panels) {
        // Render the active child by its COMPLETE definition.
        const p = panels.find((x) => x.id === activePanelId) || panels[0];
        if (p && p.type === "cmetric") {
          // Self-added metric widget: render exactly with metric + kind.
          import("../app/clientmetrics.js").then(({ renderClientMetric }) =>
            renderClientMetric(target, client, { id: `${win.key}-${p.id}`, metric: p.metric, kind: p.kind }));
        } else if (p) {
          renderFolderChild(target, client, p.type, p.show);
        }
      } else {
        // Fallback: old window without panels prop (only types known).
        renderFolderChild(target, client, activeSub);
      }
    }

    body.querySelectorAll("[data-panelid]").forEach((b) =>
      b.addEventListener("click", () => {
        activePanelId = b.dataset.panelid;
        win.props.activePanelId = activePanelId;   // take over into the window persistence
        draw();
      })
    );
    body.querySelectorAll("[data-sub]").forEach((b) =>
      b.addEventListener("click", () => {
        activeSub = b.dataset.sub;
        win.props.activeSub = activeSub;   // take over into the window persistence
        draw();
      })
    );
  }

  draw();

  // Update live when new metrics for THIS client arrive
  // (status/overview windows should run along like the dashboard).
  function onMetrics(p) {
    if (!p || p.id !== clientId) return;
    // Only replace the values/SVGs in the existing window - do NOT rebuild the
    // whole window (tabs/scroll/hover are kept).
    if (part !== "status" && part !== "folder" && part !== "cmetric") return;
    const client = findClient(clientId);
    const target = body.querySelector(".panelpart-body");
    if (!client || !target) { draw(); return; }
    if (part === "status") { target.innerHTML = ""; renderStatusPart(target, client, win.props.show); return; }
    if (part === "cmetric") {
      import("../app/clientmetrics.js").then(({ renderClientMetric }) =>
        renderClientMetric(target, client, { id: win.key, metric: win.props.metric, kind: win.props.kind }));
      return;
    }
    // folder: only replace the active content (the tab bar stays).
    // Notes/text tabs and areas with input focus are NOT touched.
    const liveTypes = new Set(["cmetric", "status", "metrics", "disk"]);
    const focused = target.contains(document.activeElement) &&
      /^(TEXTAREA|INPUT|SELECT)$/.test(document.activeElement.tagName);
    if (focused) return;
    if (panels) {
      const p2 = panels.find((x) => x.id === activePanelId) || panels[0];
      if (p2 && !liveTypes.has(p2.type)) return;
      if (p2 && p2.type === "cmetric") {
        import("../app/clientmetrics.js").then(({ renderClientMetric }) =>
          renderClientMetric(target, client, { id: `${win.key}-${p2.id}`, metric: p2.metric, kind: p2.kind }));
      } else if (p2) {
        renderFolderChild(target, client, p2.type, p2.show);   // status/metrics/disk correctly
      }
    } else {
      if (!liveTypes.has(activeSub)) return;
      renderFolderChild(target, client, activeSub);
    }
  }
  dashboardSocket.on("client:metrics", onMetrics);

  registerCleanup(win.key, () => {
    dashboardSocket.off("client:metrics", onMetrics);
  });
}
