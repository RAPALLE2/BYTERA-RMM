// permdenied.js
// -------------
// A window for the case "you lack the permission for this".
//
// Previously such a thing ended in a short error message - the user then knew
// that it does not work, but not how to get on. Therefore
// this dialog directly offers to send a ticket to support.
//
// What is FIXED on the ticket (and therefore not editable):
//   title      the thing for which the permission is missing
//   concerns   the client on which it is missing - or the main RMM
//   assignment the support group
// Only description and priority stay freely selectable. That is intended: the
// request should reproduce exactly what actually happened in a traceable way
// and not be rewritable.

import { api } from "./api.js";
import { esc } from "./utils.js";
import { state } from "./state.js";
import { RMM_TARGET, targetLabel } from "./tickettarget.js";
import { t } from "./i18n.js";

// Keys only: the table is evaluated when the module loads, the
// language is not fixed yet then. It is translated when the dialog is built.
const PRIO_KEY = {
  low: "tk_p_low",
  normal: "tk_p_normal",
  high: "tk_p_high",
  urgent: "pd_p_urgent",
};

/**
 * Shows the window "Missing permission".
 *
 * @param {object} opts
 *   action    plain text of what did not work ("Open terminal",
 *             "Save settings"). Becomes the ticket title.
 *   perm      optional: the technical permission key (only as a hint).
 *   clientId  optional: client on which the permission is missing. Without it the
 *             request concerns the main RMM.
 *   detail    optional: additional explanation in the window.
 */
export function showPermissionDenied(opts = {}) {
  const action = (opts.action || "This action").trim();
  const clientId = opts.clientId || null;
  const target = clientId || RMM_TARGET;
  const title = clientId
    ? `Missing permission: ${action} (${clientName(clientId)})`
    : `Missing permission: ${action}`;

  const overlay = document.createElement("div");
  overlay.className = "permdenied-overlay";
  overlay.style.cssText = `position:fixed;inset:0;z-index:9600;background:rgba(0,0,0,0.55);
    display:flex;align-items:center;justify-content:center`;

  overlay.innerHTML = `
    <div style="background:var(--panel,#131c2b);color:var(--text,#e8eef7);
                border:1px solid var(--border,#2a3648);border-radius:12px;
                width:520px;max-width:94vw;max-height:92vh;overflow:auto;padding:18px;
                box-shadow:0 16px 48px rgba(0,0,0,0.5)">
      <div style="font-size:15px;font-weight:700;margin-bottom:6px">🔒 ${t("pd_title")}</div>
      <div style="font-size:13px;color:var(--subtext);line-height:1.5">
        ${t("pd_missing", { action: `<b style="color:var(--text)">${esc(action)}</b>` })}${clientId ? ` ${t("pd_on")} <b style="color:var(--text)">${esc(clientName(clientId))}</b>` : ""}.
        ${opts.detail ? `<div style="margin-top:6px">${esc(opts.detail)}</div>` : ""}
        ${opts.perm ? `<div style="margin-top:6px;font-size:11.5px">${t("pd_needed")}: <code>${esc(opts.perm)}</code></div>` : ""}
      </div>

      <div id="pd-form" style="display:none;margin-top:14px;border-top:1px solid var(--border);padding-top:14px">
        <div style="font-size:13px;font-weight:600;margin-bottom:8px">Request to support</div>

        <div class="form-row"><label>${t("tk_title_label")}</label>
          <input id="pd-title" value="${esc(title)}" readonly
                 title="${t("pd_title_fixed")}"
                 style="opacity:.7;cursor:not-allowed" /></div>

        <div class="form-row"><label>Concerns</label>
          <input id="pd-target" value="${esc(targetLabel(target))}" readonly
                 title="Results from the place where the permission is missing."
                 style="opacity:.7;cursor:not-allowed" /></div>

        <div class="form-row"><label>Goes to</label>
          <input id="pd-assign" value="👥 Support" readonly
                 style="opacity:.7;cursor:not-allowed" /></div>

        <div class="form-row"><label>${t("tk_priority")}</label>
          <select id="pd-prio">
            ${Object.keys(PRIO_KEY).map((k) =>
              `<option value="${k}"${k === "normal" ? " selected" : ""}>${t(PRIO_KEY[k])}</option>`).join("")}
          </select></div>

        <div class="form-row"><label>Description</label></div>
        <textarea id="pd-desc" rows="5" placeholder="What do you need the access for?"
          style="width:100%"></textarea>

        <div id="pd-error" style="display:none;color:var(--danger,#f66);font-size:12px;margin-top:8px"></div>
      </div>

      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap">
        <button class="btn" id="pd-close">${t("close")}</button>
        <button class="btn-primary" id="pd-open">🎫 Create ticket</button>
        <button class="btn-primary" id="pd-send" style="display:none">Send</button>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  const q = (sel) => overlay.querySelector(sel);
  const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  q("#pd-close").addEventListener("click", close);

  // Only show the form on a button press - whoever only wanted to read the message
  // should not have a ticket in front of them right away.
  q("#pd-open").addEventListener("click", () => {
    q("#pd-form").style.display = "";
    q("#pd-open").style.display = "none";
    q("#pd-send").style.display = "";
    q("#pd-desc").focus();
  });

  q("#pd-send").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const err = q("#pd-error");
    err.style.display = "none";
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = "…";
    try {
      const t = await api.createTicket({
        title,
        description: q("#pd-desc").value,
        priority: q("#pd-prio").value,
        clients: [target],
        // The assignment to support is done by the backend (perm_request) -
        // the user usually has no 'ticket_assign' here.
        assignees: [],
        perm_request: true,
      });
      close();
      window.notify?.(`Ticket #${String(t.id).slice(0, 8)} sent to support.`,
                      "success", 6000);
    } catch (ex) {
      err.textContent = ex.message;
      err.style.display = "";
      btn.disabled = false;
      btn.textContent = orig;
    }
  });
}

function clientName(id) {
  const c = state.clients.find((x) => x.id === id);
  return c ? c.hostname : String(id).slice(0, 8) + "…";
}

// Convenient wrapper: checks a permission and shows the dialog if it is missing.
// Returns: true = allowed (the caller continues), false = dialog shown.
export function requirePerm(perm, action, clientId = null) {
  const ok = clientId
    ? hasClientPermSafe(clientId, perm)
    : hasGlobalPermSafe(perm);
  if (!ok) showPermissionDenied({ action, perm, clientId });
  return ok;
}

function hasGlobalPermSafe(perm) {
  if (state.perms?.admin) return true;
  return !!state.perms?.global?.[perm];
}

function hasClientPermSafe(clientId, perm) {
  if (state.perms?.admin) return true;
  return !!state.perms?.clients?.[clientId]?.[perm];
}

// Make it globally reachable so that places without an import get to it too
// (e.g. error handling in api.js on a 403 from the server).
try {
  window.showPermissionDenied = showPermissionDenied;
} catch { /* ignore */ }
