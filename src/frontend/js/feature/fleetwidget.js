// apps/fleetwidget.js
// -------------------
// Shows a widget detached from the fleet dashboard as an own
// window. Updates itself live on new metrics. Persisted via the
// window system (props.widget), so it is back after a reload.

import { registerCleanup } from "../app/windowmanager.js";
import { dashboardSocket } from "../app/socket.js";
import { renderWidgetBody, widgetTitle, pushWidgetHistory } from "../app/dashwidgets.js";

export function renderFleetWidget(body, win) {
  const wdg = win.props.widget;
  if (!wdg) { body.innerHTML = `<div style="padding:20px;color:var(--subtext)">No widget.</div>`; return; }

  body.innerHTML = `<div class="fleetwidget-wrap"><div class="dash-w-body" id="fw-body-${win.key}"></div></div>`;
  const target = body.querySelector(`#fw-body-${win.key}`);

  function draw() {
    if (wdg.kind === "line") pushWidgetHistory(wdg);
    renderWidgetBody(target, wdg);
  }
  draw();

  // Redraw on every metrics update of the fleet.
  function onMetrics() { draw(); }
  dashboardSocket.on("client:metrics", onMetrics);
  // Fallback timer (if there are no live events), e.g. for pure distributions.
  const timer = setInterval(draw, 5000);

  registerCleanup(win.key, () => {
    dashboardSocket.off("client:metrics", onMetrics);
    clearInterval(timer);
  });
}
