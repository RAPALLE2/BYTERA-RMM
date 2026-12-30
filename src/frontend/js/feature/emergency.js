// emergency.js - emergency stop ("Notaus"), backend: app/emergency.py
// -------------------------------------------------------------------
// Window (admins only, user menu): trigger with the admin password.
// While active: red banner at the top for admins with the prepared migration
// package and "Release" (again with password). Non-admins are signed out.
import { api, getToken } from "../app/api.js";
import { esc } from "../app/utils.js";
import { t } from "../app/i18n.js";
import { isAdmin } from "../app/state.js";

let _bannerTimer = null;

async function status() {
  try { return await api.emergencyStatus(); } catch { return { active: false }; }
}

function pkgLink(name) {
  return `/api/emergency/package/${encodeURIComponent(name)}?token=${encodeURIComponent(getToken() || "")}`;
}

export async function renderEmergency(body) {
  const st = await status();
  if (!isAdmin()) {
    body.innerHTML = `<div style="padding:16px">${esc(t("Administrators only"))}</div>`;
    return;
  }
  body.innerHTML = `
    <div style="padding:16px;max-width:560px;display:flex;flex-direction:column;gap:10px">
      <h3 style="margin:0">🛑 ${esc(t("Emergency stop"))}</h3>
      ${st.active ? `
        <div style="padding:10px;border-radius:10px;background:#ff4d6d22;border:1px solid #ff4d6d">
          ${esc(t("Emergency stop is ACTIVE since {at} (by {by}).", { at: new Date(st.at * 1000).toLocaleString(), by: st.by || "?" }))}
          ${st.reason ? `<div style="margin-top:4px;color:var(--subtext)">${esc(st.reason)}</div>` : ""}
        </div>
        <div id="em-pkg"></div>
      ` : `
        <p style="color:var(--subtext);font-size:13px;line-height:1.6;margin:0">
          ${esc(t("Immediately: all agents are disconnected and kept out, all user sessions (also client apps) are ended and only administrators can sign in. A complete migration package (including secrets) is prepared on the server."))}
        </p>
        <div class="form-row"><label>${esc(t("Reason (optional)"))}</label><input type="text" id="em-reason" maxlength="300" /></div>
      `}
      <div class="form-row"><label>${esc(t("Your password"))}</label><input type="password" id="em-pw" autocomplete="current-password" /></div>
      <div style="display:flex;gap:8px">
        ${st.active
          ? `<button class="btn-primary" id="em-release">✅ ${esc(t("Release emergency stop"))}</button>`
          : `<button class="action-btn btn-danger" id="em-stop" style="font-weight:700">🛑 ${esc(t("Trigger emergency stop"))}</button>`}
      </div>
      <div id="em-msg" style="font-size:13px"></div>
    </div>`;
  const msg = body.querySelector("#em-msg");
  const pkgBox = body.querySelector("#em-pkg");
  if (pkgBox) renderPackages(pkgBox, st);

  body.querySelector("#em-stop")?.addEventListener("click", async () => {
    msg.textContent = "";
    try {
      const r = await api.emergencyStop(body.querySelector("#em-pw").value, body.querySelector("#em-reason")?.value || "");
      if (r.token) localStorage.setItem("rmm_token", r.token);
      window.notify?.(t("Emergency stop triggered: {a} agent connections cut, {s} accounts signed out.", { a: r.agents, s: r.sessions }), "warn", 10000, { force: true });
      renderEmergency(body);
      initEmergencyBanner();
    } catch (e) { msg.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
  });
  body.querySelector("#em-release")?.addEventListener("click", async () => {
    msg.textContent = "";
    try {
      await api.emergencyRelease(body.querySelector("#em-pw").value);
      window.notify?.(t("Emergency stop released - agents and users can connect again."), "success", 8000, { force: true });
      renderEmergency(body);
      initEmergencyBanner();
    } catch (e) { msg.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
  });
}

function renderPackages(box, st) {
  const list = st.packages || [];
  const pending = !st.package && !st.package_error;
  box.innerHTML = `
    <div style="font-weight:600;margin:4px 0">📦 ${esc(t("Migration package"))}</div>
    ${st.package_error ? `<div style="color:var(--danger);font-size:13px">${esc(st.package_error)}</div>` : ""}
    ${pending ? `<div style="color:var(--subtext);font-size:13px">⏳ ${esc(t("Being prepared …"))}</div>` : ""}
    ${list.map((p) => `<div style="font-size:13px"><a href="${pkgLink(p.name)}" target="_blank" rel="noopener" style="color:var(--accent)">⬇ ${esc(p.name)}</a>
      <span style="color:var(--subtext)">(${(p.size / 1048576).toFixed(1)} MB)</span></div>`).join("")}
    <div style="color:var(--subtext);font-size:12px;margin-top:4px">${esc(t("Contains the secrets (AGENT_TOKEN, JWT_SECRET) - keep it safe. Import on the new server under Source → Migration."))}</div>`;
  if (pending) setTimeout(async () => { if (box.isConnected) renderPackages(box, await status()); }, 4000);
}

// Red banner while the emergency stop is active (only admins still see the UI).
export async function initEmergencyBanner() {
  clearTimeout(_bannerTimer);
  const st = await status();
  let bar = document.getElementById("emergency-banner");
  if (!st.active) { bar?.remove(); return; }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "emergency-banner";
    bar.style.cssText = "position:fixed;bottom:56px;left:50%;transform:translateX(-50%);z-index:6000;background:#b3001e;color:#fff;" +
      "padding:7px 16px;border-radius:999px;font-size:13px;box-shadow:0 6px 24px rgba(179,0,30,.55);cursor:pointer;white-space:nowrap";
    bar.addEventListener("click", () => import("../app/windowmanager.js").then((w) =>
      w.openWindow({ key: "emergency", appId: "emergency", title: t("Emergency stop"), w: 560, h: 520 })));
    document.body.appendChild(bar);
  }
  bar.textContent = `🛑 ${t("Emergency stop active - agents and other users are locked out. Click for package & release.")}`;
  _bannerTimer = setTimeout(initEmergencyBanner, 30000);
}
