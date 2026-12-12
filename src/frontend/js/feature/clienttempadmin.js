// feature/clienttempadmin.js
// --------------------------
// Temporary admin rights on ONE device (backend: app/temp_admin.py).
//  * with the right "c_temp_admin": grant (new admin account or make an
//    existing account admin), revoke, approve/deny requests
//  * without it: "make me admin" request to the users who have the right
// The password of a new account is generated on the device and shown once.
// Texts are English in the source and translated by autotrans.js.

import { api } from "../app/api.js";
import { esc } from "../app/utils.js";

// Placeholders of fields marked data-no-i18n (user data) are not translated by
// autotrans - translate them here.
const tr = (s) => (window.__rmmTranslate ? window.__rmmTranslate(s) : s);

const DUR_LABEL = { 30: "30 minutes", 60: "1 hour", 120: "2 hours", 240: "4 hours", 480: "8 hours", 1440: "24 hours" };
const STATE_LABEL = {
  active: "🟢 active", expired: "⌛ expired", revoked: "⛔ revoked",
  pending: "⏳ open", approved: "✅ approved", denied: "❌ denied",
};

function fmtTime(s) {
  return s ? new Date(s * 1000).toLocaleString() : "–";
}

function left(g, now) {
  const sec = Math.round((g.expires_at || 0) - now);
  if (g.state !== "active") return "";
  if (sec <= 0) return "removal pending (device offline)";
  const m = Math.ceil(sec / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min left` : `${m} min left`;
}

export function renderClientTempAdmin(body, win) {
  const { clientId } = win.props || {};
  let data = null;
  let lastSecret = null;

  body.innerHTML = `<div class="ta-root" style="height:100%;overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:12px"></div>`;
  const root = body.querySelector(".ta-root");

  function durOptions() {
    return (data.durations || [60]).map((d) => `<option value="${d}" ${d === 60 ? "selected" : ""}>${esc(DUR_LABEL[d] || `${d} min`)}</option>`).join("");
  }

  function formHtml() {
    const grant = data.can_grant;
    return `
      <div style="border:1px solid var(--border);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:8px">
        <div style="font-weight:600">${grant ? "🛡️ Grant admin rights" : "🙋 Request admin rights"}</div>
        <div style="font-size:12px;color:var(--subtext)">${grant
          ? "The device removes the right automatically when the time is up - also without a connection."
          : "Users with the right to grant it will be notified and can approve your request."}</div>
        <label style="display:flex;gap:6px;align-items:center;font-size:13px">
          <input type="radio" name="ta-kind-${esc(clientId)}" value="elevate" checked /> Make an existing account admin</label>
        <label style="display:flex;gap:6px;align-items:center;font-size:13px">
          <input type="radio" name="ta-kind-${esc(clientId)}" value="new" /> Create a new temporary admin account</label>
        <div class="ta-userrow" style="display:flex;gap:6px;align-items:center">
          <input class="ta-user" list="ta-users-${esc(clientId)}" placeholder="${esc(tr(data.windows ? "Account, e.g. max or DOMAIN\\max" : "Account, e.g. max"))}" style="flex:1" data-no-i18n />
          <datalist id="ta-users-${esc(clientId)}"></datalist>
          <button class="btn btn-sm ta-detect" ${data.online ? "" : "disabled"} title="Read the accounts of the device">🔎 Accounts</button>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label style="font-size:12px;color:var(--subtext)">Duration <select class="ta-min">${durOptions()}</select></label>
          <input class="ta-reason" maxlength="300" placeholder="${esc(tr(grant ? "Reason (optional)" : "Reason (required)"))}" style="flex:1;min-width:180px" data-no-i18n />
        </div>
        <div class="ta-err" style="color:var(--danger);font-size:12px;min-height:14px"></div>
        <div style="display:flex;justify-content:flex-end">
          <button class="btn-primary ta-go" ${grant && !data.online ? "disabled" : ""}>${grant ? "🛡️ Grant" : "📨 Send request"}</button>
        </div>
        ${grant && !data.online ? `<div style="font-size:12px;color:var(--subtext)">The device is offline.</div>` : ""}
      </div>`;
  }

  function secretHtml() {
    if (!lastSecret) return "";
    return `
      <div style="border:1px solid var(--online,#34d399);border-radius:10px;padding:10px">
        <div style="font-size:12px;color:var(--subtext)">Shown only once - copy it now:</div>
        <div style="font-family:monospace;font-size:14px;margin-top:4px" data-no-i18n>${esc(lastSecret.user)} / <b>${esc(lastSecret.password)}</b></div>
        <button class="btn btn-sm ta-copy" style="margin-top:6px">📋 Copy</button>
      </div>`;
  }

  function requestsHtml() {
    const list = data.requests || [];
    if (!list.length) return "";
    return `
      <div>
        <div style="font-weight:600;margin-bottom:6px">Requests</div>
        ${list.map((r) => `
          <div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;margin-bottom:6px;font-size:12.5px;display:flex;gap:8px;align-items:center">
            <div style="flex:1;min-width:0">
              <div><b data-no-i18n>${esc(r.requested_by)}</b> → <span data-no-i18n>${esc(r.user || "")}</span>${r.user ? "" : "<span>new account</span>"}
                · <span>${esc(DUR_LABEL[r.minutes] || `${r.minutes} min`)}</span> · <span>${esc(STATE_LABEL[r.state] || r.state)}</span></div>
              <div style="color:var(--subtext)" data-no-i18n>${esc(r.reason || "")}</div>
              <div style="color:var(--subtext);font-size:11px">${esc(fmtTime(r.created_at))}${r.decided_by ? ` · <span data-no-i18n>${esc(r.decided_by)}</span>` : ""}</div>
            </div>
            ${data.can_grant && r.state === "pending" ? `
              <button class="btn btn-sm" data-approve="${esc(r.id)}" ${data.online ? "" : "disabled"}>✅ Approve</button>
              <button class="btn btn-sm" data-deny="${esc(r.id)}">❌ Deny</button>` : ""}
          </div>`).join("")}
      </div>`;
  }

  function grantsHtml() {
    if (!data.can_grant) return "";
    const list = data.grants || [];
    return `
      <div>
        <div style="font-weight:600;margin-bottom:6px">Grants</div>
        ${list.length ? list.map((g) => `
          <div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px;margin-bottom:6px;font-size:12.5px;display:flex;gap:8px;align-items:center">
            <div style="flex:1;min-width:0">
              <div><b data-no-i18n>${esc(g.user)}</b> · <span>${g.kind === "new" ? "new account" : "existing account"}</span> · <span>${esc(STATE_LABEL[g.state] || g.state)}</span>
                ${g.state === "active" ? ` · <span style="color:var(--subtext)">${esc(left(g, data.now))}</span>` : ""}</div>
              <div style="color:var(--subtext);font-size:11px">${esc(fmtTime(g.created_at))} · <span data-no-i18n>${esc(g.created_by)}</span>${g.reason ? ` · <span data-no-i18n>${esc(g.reason)}</span>` : ""}</div>
            </div>
            ${g.state === "active" ? `<button class="btn btn-sm" data-revoke="${esc(g.id)}" ${data.online ? "" : "disabled"}>⛔ Revoke now</button>` : ""}
          </div>`).join("") : `<div style="font-size:12px;color:var(--subtext)">No grants yet.</div>`}
      </div>`;
  }

  function draw() {
    root.innerHTML = secretHtml() + formHtml() + requestsHtml() + grantsHtml();
    const $ = (s) => root.querySelector(s);
    const kindOf = () => root.querySelector(`input[name="ta-kind-${CSS.escape(clientId)}"]:checked`)?.value || "elevate";
    const syncKind = () => { $(".ta-userrow").style.display = kindOf() === "new" ? "none" : "flex"; };
    root.querySelectorAll(`input[name="ta-kind-${CSS.escape(clientId)}"]`).forEach((r) => r.addEventListener("change", syncKind));
    syncKind();
    $(".ta-copy")?.addEventListener("click", () => navigator.clipboard?.writeText(`${lastSecret.user}\n${lastSecret.password}`));
    $(".ta-detect")?.addEventListener("click", async (ev) => {
      ev.target.disabled = true;
      try {
        const r = await api.getTempAdminAccounts(clientId);
        const names = [...(r.signed_in || []), ...(r.local || []).filter((n) => !(r.signed_in || []).includes(n))];
        $(`#ta-users-${CSS.escape(clientId)}`).innerHTML = names.map((n) => `<option value="${esc(n)}">`).join("");
        if (r.signed_in && r.signed_in[0] && !$(".ta-user").value) $(".ta-user").value = r.signed_in[0];
      } catch (e) { $(".ta-err").textContent = e.message; }
      ev.target.disabled = false;
    });
    $(".ta-go").addEventListener("click", async (ev) => {
      const payload = { kind: kindOf(), user: $(".ta-user").value.trim(), minutes: +$(".ta-min").value, reason: $(".ta-reason").value.trim() };
      if (payload.kind === "elevate" && !payload.user) { $(".ta-err").textContent = "Enter the account."; return; }
      if (!data.can_grant && !payload.reason) { $(".ta-err").textContent = "Please give a reason."; return; }
      ev.target.disabled = true;
      $(".ta-err").textContent = "";
      try {
        if (data.can_grant) {
          const g = await api.grantTempAdmin(clientId, payload);
          lastSecret = g.password ? { user: g.user, password: g.password } : null;
          window.notify?.(`🛡️ ${g.user}: admin rights granted.`, "success");
        } else {
          await api.requestTempAdmin(clientId, payload);
          window.notify?.("📨 Request sent.", "success");
        }
        await load();
      } catch (e) {
        $(".ta-err").textContent = e.message;
        ev.target.disabled = false;
      }
    });
    root.querySelectorAll("[data-revoke]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try { data = await api.revokeTempAdmin(clientId, b.dataset.revoke); draw(); }
      catch (e) { window.notify?.(e.message, "error"); b.disabled = false; }
    }));
    root.querySelectorAll("[data-approve],[data-deny]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      const approve = !!b.dataset.approve;
      try {
        const r = await api.decideTempAdmin(clientId, b.dataset.approve || b.dataset.deny, approve);
        lastSecret = r.granted && r.granted.password ? { user: r.granted.user, password: r.granted.password } : null;
        data = r;
        draw();
      } catch (e) { window.notify?.(e.message, "error"); b.disabled = false; }
    }));
  }

  async function load() {
    try {
      data = await api.getTempAdmin(clientId);
      draw();
    } catch (e) {
      root.innerHTML = `<div style="color:var(--danger)">❌ ${esc(e.message)}</div>`;
    }
  }
  load();
}
