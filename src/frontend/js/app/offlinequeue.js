// =====================================================================
// Offline queue (frontend)
// ---------------------------------------------------------------------
// Actions for a device that is offline (reboot, shutdown, agent update,
// commands/scripts, patch scan/install, software, provisioning …) are not
// rejected but queued on the server. They run in order as soon as the agent
// connects again (power actions last). Backend: app/sockets.kick_offline_queue,
// REST /api/clients/{id}/queue.
//
//   bindQueueButton(btn, client)  - "⏳ Queue (n)" button in the client panel
//   openQueueDialog(client)       - list with status, remove pending entries
//   runOrQueue(client, command)   - run a command now, or queue it when offline
// =====================================================================
import { api } from "./api.js";
import { dashboardSocket } from "./socket.js";
import { esc, uiModal, uiConfirm } from "./utils.js";

const STATUS = {
  pending: ["⏳", "waiting for the device", "var(--subtext)"],
  running: ["▶", "running", "var(--accent)"],
  done: ["✓", "done", "var(--ok, #34d399)"],
  failed: ["✕", "failed", "var(--danger)"],
};

function fmtTime(v) {
  if (!v) return "";
  const d = new Date(typeof v === "number" ? (v > 1e12 ? v : v * 1000) : v);
  return isNaN(d) ? String(v) : d.toLocaleString();
}

export function bindQueueButton(btn, client) {
  if (!btn || !client) return;
  let alive = true;
  const refresh = async () => {
    if (!alive || !btn.isConnected) { alive = false; dashboardSocket.off("queue:changed", onChanged); return; }
    try {
      const rows = await api.queueList(client.id, false);
      const n = (rows || []).filter((r) => r.status === "pending" || r.status === "running").length;
      btn.style.display = n ? "" : "none";
      btn.textContent = `⏳ Queue (${n})`;
    } catch { btn.style.display = "none"; }
  };
  const onChanged = (d) => { if (!d || d.client_id === client.id) refresh(); };
  dashboardSocket.on("queue:changed", onChanged);
  refresh();
}

export function openQueueDialog(client) {
  const m = uiModal(`⏳ Queue – ${esc(client.hostname || client.id)}`, `
    <div style="color:var(--subtext);font-size:12px;margin-bottom:10px">
      Actions that were started while the device was offline. They run in this order as soon as the
      agent is back online; reboot/shutdown always come last.</div>
    <div data-list>…</div>
    <div class="ui-modal-foot"><button class="btn" data-x>Close</button></div>`, { width: 640 });
  const list = m.el.querySelector("[data-list]");
  const draw = async () => {
    let rows = [];
    try { rows = await api.queueList(client.id, true); }
    catch (e) { list.innerHTML = `<div class="form-error">${esc(e.message)}</div>`; return; }
    if (!rows.length) { list.innerHTML = `<div style="color:var(--subtext)">Nothing queued.</div>`; return; }
    list.innerHTML = `<table class="data-table" style="width:100%;font-size:12.5px">
      <thead><tr><th style="text-align:left">Action</th><th style="text-align:left">Status</th><th style="text-align:left">Created</th><th></th></tr></thead>
      <tbody>${rows.map((r) => {
        const [ic, lbl, col] = STATUS[r.status] || ["•", r.status, "var(--subtext)"];
        return `<tr>
          <td><b>${esc(r.label || r.kind)}</b><div style="color:var(--subtext);font-size:11px">${esc(r.kind)}${r.created_by ? " · " + esc(r.created_by) : ""}</div>
            ${r.result ? `<details><summary style="cursor:pointer;font-size:11px;color:var(--subtext)">Result</summary><pre style="white-space:pre-wrap;font-size:11px;max-height:160px;overflow:auto;margin:4px 0 0">${esc(r.result)}</pre></details>` : ""}</td>
          <td style="color:${col};white-space:nowrap">${ic} ${lbl}</td>
          <td style="white-space:nowrap;color:var(--subtext)">${esc(fmtTime(r.created || r.created_at))}</td>
          <td style="text-align:right">${r.status === "pending" || r.status === "done" || r.status === "failed"
            ? `<button class="btn btn-sm btn-icon btn-danger" data-del="${esc(r.id)}" title="Remove">✕</button>` : ""}</td></tr>`;
      }).join("")}</tbody></table>`;
    list.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      try { await api.queueDelete(client.id, b.dataset.del); draw(); }
      catch (e) { window.notify?.(e.message, "error"); }
    }));
  };
  const onChanged = (d) => { if (!d || d.client_id === client.id) draw(); };
  dashboardSocket.on("queue:changed", onChanged);
  m.overlay.addEventListener("ui-modal-close", () => dashboardSocket.off("queue:changed", onChanged));
  draw();
  return m;
}

/** Run a command now; if the device is offline, offer to queue it. */
export async function runOrQueue(client, command, { elevated = false, label = "", secrets = {} } = {}) {
  if (client.online) return api.execOnClient(client.id, command, undefined, "auto", elevated, secrets);
  // Secrets are never stored in the queue (see app/scriptvars.py).
  if (Object.keys(secrets || {}).length) throw new Error("Commands with secrets are not queued - run them when the device is online.");
  if (!(await uiConfirm(`${client.hostname || "Device"} is offline`, {
    description: `Queue ${label ? `"${label}"` : "the command"} and run it as soon as the device is back online?`,
    okText: "Queue" }))) return null;
  const res = await api.queueExec(client.id, command, elevated);
  window.notify?.(`${client.hostname}: queued – runs when the device is back online.`, "info", 8000);
  return res;
}
