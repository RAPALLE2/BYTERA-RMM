// quarantine.js
// -------------
// Dialog "Quarantine" of the client panel (app/quarantine.py in the backend):
// isolate the device - only the RMM backend (and the relay on the same server)
// stays reachable; remote access keeps working. Lockout protection: stays
// until released, or the agent releases itself after N minutes without backend.

import { api } from "./api.js";
import { esc, modalFromHtml, uiConfirm } from "./utils.js";
import { t } from "./i18n.js";

export async function quarantineDialog(client, enable) {
  if (!enable) {
    if (!(await uiConfirm(`${client.hostname}: ${t("Release quarantine")}?`, {
      description: t("The device can use the network normally again."), okText: t("Release") }))) return;
    try {
      await api.quarantine(client.id, { enable: false });
      window.notify?.(`${client.hostname}: ${t("quarantine released")}`, "success");
    } catch (e) { window.notify?.(e.message, "error", 12000); }
    return;
  }
  const ov = modalFromHtml(`<b>🛡️ ${esc(t("Quarantine"))} – ${esc(client.hostname)}</b>
    <div style="font-size:13px;line-height:1.5;color:var(--subtext);margin:4px 0 12px">${esc(t("All network traffic of the device is blocked – except the RMM server (incl. relay) and the server name in DNS. Terminal, explorer, screen and scripts keep working. The user sees: “Dieses Gerät wurde durch BYTERA RMM isoliert.”"))}</div>
    <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:4px">${esc(t("Lockout protection"))}</label>
    <select data-auto style="width:100%">
      <option value="">${esc(t("Stays until released (safest – releasing needs the RMM or someone on site)"))}</option>
      <option value="30">${esc(t("Release automatically after {n} min without connection to the RMM", { n: 30 }))}</option>
      <option value="60">${esc(t("Release automatically after {n} min without connection to the RMM", { n: 60 }))}</option>
      <option value="240">${esc(t("Release automatically after {n} min without connection to the RMM", { n: 240 }))}</option>
    </select>
    <label style="display:block;font-size:12px;color:var(--subtext);margin:10px 0 4px">${esc(t("Further allowed addresses (optional, one per line: host or host:port)"))}</label>
    <textarea data-allow rows="2" placeholder="dc01.firma.local&#10;updates.firma.de:443" style="width:100%"></textarea>
    <label style="display:block;font-size:12px;color:var(--subtext);margin:10px 0 4px">${esc(t("Reason (audit log)"))}</label>
    <input data-reason placeholder="${esc(t("e.g. suspected malware"))}" style="width:100%">
    <div data-err class="form-error hidden" style="margin-top:8px"></div>
    <div class="ui-modal-foot"><button class="btn" data-x>${esc(t("cancel"))}</button>
      <button class="btn btn-danger" data-ok>🛡️ ${esc(t("Isolate device"))}</button></div>`);
  const $ = (s) => ov.querySelector(s);
  $("[data-ok]").addEventListener("click", async (e) => {
    const btn = e.currentTarget, label = btn.textContent, err = $("[data-err]");
    btn.style.width = btn.offsetWidth + "px"; btn.disabled = true; btn.textContent = "⏳";
    err.classList.add("hidden");
    try {
      const v = $("[data-auto]").value;
      await api.quarantine(client.id, {
        enable: true, auto_release_minutes: v ? Number(v) : null,
        allow: $("[data-allow]").value.split(/\n|,/).map((x) => x.trim()).filter(Boolean),
        reason: $("[data-reason]").value.trim() });
      ov.remove();
      window.notify?.(`${client.hostname}: ${t("isolated – only the RMM is reachable")}`, "warn", 8000);
    } catch (ex) {
      err.textContent = ex.message; err.classList.remove("hidden");
      btn.disabled = false; btn.textContent = label; btn.style.width = "";
    }
  });
}
