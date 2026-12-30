// feature/announce.js
// -------------------
// Window "Announcements" (user menu, permission send_announcements): write a
// message to everybody or to chosen users/groups - status (info, success,
// warning, error), as banner (top, with X, closes itself unless hovered) or as
// big popup with OK - optionally with an expiry. Below: sent announcements with
// read count and "Withdraw".

import { getToken } from "../app/api.js";
import { BACKEND_URL } from "../app/config.js";
import { esc, uiConfirm } from "../app/utils.js";
import { t } from "../app/i18n.js";

async function aj(path, opts = {}) {
  const headers = { Authorization: `Bearer ${getToken() || ""}` };
  if (opts.body !== undefined) { headers["Content-Type"] = "application/json"; opts = { ...opts, body: JSON.stringify(opts.body) }; }
  const r = await fetch(`${BACKEND_URL}/api/announcements${path}`, { ...opts, headers });
  if (!r.ok) { let m = `${r.status}`; try { m = (await r.json()).detail || m; } catch { /* */ } throw new Error(m); }
  return r.json();
}

const LEVELS = [["info", "ℹ️", "Information"], ["success", "✅", "Success"], ["warn", "⚠️", "Warning"], ["error", "⛔", "Error"]];

export async function renderAnnounce(body) {
  body.innerHTML = `
    <div style="padding:16px;display:flex;flex-direction:column;gap:12px;height:100%;overflow:auto;box-sizing:border-box">
      <form data-f style="display:flex;flex-direction:column;gap:10px">
        <div id="an-err" class="form-error hidden"></div>
        <label style="font-size:12px;color:var(--subtext)">${esc(t("Title (optional)"))}</label>
        <input data-title maxlength="120" placeholder="${esc(t("e.g. Maintenance tonight"))}">
        <label style="font-size:12px;color:var(--subtext)">${esc(t("Message"))}</label>
        <textarea data-msg rows="4" maxlength="4000" placeholder="${esc(t("e.g. The RMM will be unavailable for 30 minutes from 22:00 because of maintenance."))}"></textarea>
        <div data-msgerr style="font-size:11.5px;color:var(--danger)" hidden>⚠ ${esc(t("Please write a message."))}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          <div>
            <div style="font-size:12px;color:var(--subtext);margin-bottom:4px">${esc(t("Status"))}</div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">${LEVELS.map(([k, ic, l], i) => `
              <label style="display:flex;gap:5px;align-items:center;border:1px solid var(--border);border-radius:8px;padding:5px 9px;cursor:pointer">
                <input type="radio" name="an-lv" value="${k}" ${i === 0 ? "checked" : ""}> ${ic} ${esc(t(l))}</label>`).join("")}</div>
          </div>
          <div>
            <div style="font-size:12px;color:var(--subtext);margin-bottom:4px">${esc(t("Display"))}</div>
            <label style="display:flex;gap:6px;align-items:center;margin-bottom:4px"><input type="radio" name="an-ds" value="banner" checked> ${esc(t("Banner at the top (X, closes itself unless the mouse is on it)"))}</label>
            <label style="display:flex;gap:6px;align-items:center"><input type="radio" name="an-ds" value="modal"> ${esc(t("Big popup with OK button"))}</label>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;align-items:end">
          <div><div style="font-size:12px;color:var(--subtext);margin-bottom:4px">${esc(t("Recipients"))}</div>
            <select data-aud><option value="all">${esc(t("Everybody"))}</option><option value="pick">${esc(t("Chosen users / groups"))}</option></select></div>
          <div><div style="font-size:12px;color:var(--subtext);margin-bottom:4px">${esc(t("Show until"))}</div>
            <select data-exp><option value="">${esc(t("Until read"))}</option><option value="30">30 min</option><option value="60">1 h</option><option value="240">4 h</option><option value="1440">24 h</option><option value="10080">7 ${esc(t("days"))}</option></select></div>
          <div data-secrow><div style="font-size:12px;color:var(--subtext);margin-bottom:4px">${esc(t("Banner visible (s)"))}</div>
            <input data-sec type="number" min="4" max="120" value="12"></div>
        </div>
        <div data-pick hidden style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          <div><div style="font-size:12px;color:var(--subtext);margin-bottom:4px">${esc(t("Users"))}</div><div data-users style="max-height:150px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px"></div></div>
          <div><div style="font-size:12px;color:var(--subtext);margin-bottom:4px">${esc(t("Groups"))}</div><div data-groups style="max-height:150px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px"></div></div>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end">
          <button type="button" class="btn" data-preview>👁 ${esc(t("Preview"))}</button>
          <button type="submit" class="btn-primary" data-send>📣 ${esc(t("Send"))}</button>
        </div>
      </form>
      <h4 style="margin:6px 0 0">${esc(t("Sent"))}</h4>
      <div data-list style="border:1px solid var(--border);border-radius:10px;overflow:hidden"><div style="padding:10px;color:var(--subtext)">${esc(t("Loading …"))}</div></div>
    </div>`;
  const $ = (s) => body.querySelector(s);
  const form = $("[data-f]"), msg = $("[data-msg]"), msgErr = $("[data-msgerr]"), err = $("#an-err");
  const val = (n) => body.querySelector(`input[name="${n}"]:checked`)?.value;
  const syncDs = () => { $("[data-secrow]").style.visibility = val("an-ds") === "banner" ? "" : "hidden"; };
  body.querySelectorAll('input[name="an-ds"]').forEach((r) => r.addEventListener("change", syncDs));
  syncDs();
  msg.addEventListener("blur", () => { msgErr.hidden = !!msg.value.trim(); });
  msg.addEventListener("input", () => { if (!msgErr.hidden && msg.value.trim()) msgErr.hidden = true; });
  let opts = null;
  $("[data-aud]").addEventListener("change", async (e) => {
    const pick = e.target.value === "pick";
    $("[data-pick]").hidden = !pick;
    if (pick && !opts) {
      try {
        opts = await aj("/audience");
        const box = (list, k) => list.length ? list.map((x) => `<label style="display:flex;gap:6px;align-items:center;padding:2px 0;min-width:0"><input type="checkbox" data-${k}="${esc(x.id)}"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.name || x.id)}</span></label>`).join("") : `<span style="color:var(--subtext)">—</span>`;
        $("[data-users]").innerHTML = box(opts.users, "u");
        $("[data-groups]").innerHTML = box(opts.groups, "g");
      } catch (ex) { err.textContent = ex.message; err.classList.remove("hidden"); }
    }
  });
  const collect = () => ({
    title: $("[data-title]").value.trim(), message: msg.value.trim(), level: val("an-lv"), display: val("an-ds"),
    users: [...body.querySelectorAll("[data-u]:checked")].map((x) => x.dataset.u),
    groups: [...body.querySelectorAll("[data-g]:checked")].map((x) => x.dataset.g),
    expires_minutes: $("[data-exp]").value ? Number($("[data-exp]").value) : null,
    banner_seconds: Number($("[data-sec]").value) || 12,
  });
  $("[data-preview]").addEventListener("click", async () => {
    const b = collect();
    if (!b.message) { msgErr.hidden = false; msg.focus(); return; }
    const m = await import("../app/announce.js");
    m.previewAnnouncement({ ...b, id: "preview-" + Date.now(), created_by: t("Preview"), created_at: Date.now() / 1000 });
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const b = collect();
    if (!b.message) { msgErr.hidden = false; msg.focus(); return; }
    if ($("[data-aud]").value === "pick" && !b.users.length && !b.groups.length) {
      err.textContent = t("Choose at least one user or group – or send it to everybody."); err.classList.remove("hidden"); return;
    }
    err.classList.add("hidden");
    const btn = $("[data-send]"), label = btn.textContent;
    btn.style.width = btn.offsetWidth + "px"; btn.disabled = true; btn.textContent = "⏳";
    try {
      await aj("", { method: "POST", body: b });
      msg.value = ""; $("[data-title]").value = "";
      window.notify?.(t("Announcement sent"), "success", 3500);
      loadList();
    } catch (ex) { err.textContent = ex.message; err.classList.remove("hidden"); }
    finally { btn.disabled = false; btn.textContent = label; btn.style.width = ""; }
  });

  async function loadList() {
    const el = $("[data-list]");
    if (!el) return;
    try {
      const { announcements } = await aj("");
      if (!announcements.length) {
        el.innerHTML = `<div class="ui-empty" style="padding:18px"><div class="ui-empty-ic">📣</div><h4>${esc(t("Nothing sent yet"))}</h4><p>${esc(t("Write the first announcement above."))}</p></div>`;
        return;
      }
      const now = Date.now() / 1000;
      el.innerHTML = announcements.map((a) => {
        const lv = LEVELS.find((x) => x[0] === a.level) || LEVELS[0];
        const aud = a.audience || {};
        const who = (aud.users || []).length || (aud.groups || []).length
          ? `${(aud.users || []).length} ${t("users")}, ${(aud.groups || []).length} ${t("groups")}` : t("Everybody");
        const state = a.withdrawn ? t("withdrawn") : a.expires_at && a.expires_at < now ? t("expired") : t("active");
        return `<div style="display:flex;gap:10px;align-items:center;padding:8px 12px;border-bottom:1px solid var(--border);min-width:0;${a.withdrawn ? "opacity:.55" : ""}">
          <span title="${esc(t(lv[2]))}">${lv[1]}</span>
          <div style="flex:1;min-width:0"><div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.title || a.message)}</div>
            <div style="font-size:11.5px;color:var(--subtext)">${esc(new Date(a.created_at * 1000).toLocaleString())} · ${esc(a.created_by || "")} · ${esc(who)} · ${a.display === "modal" ? "Popup" : "Banner"} · ${esc(state)}</div></div>
          <span style="font-size:12px;color:var(--subtext);white-space:nowrap">👁 ${Number(a.reads) || 0}</span>
          ${a.withdrawn ? "" : `<button class="btn" data-wd="${esc(a.id)}" title="${esc(t("Withdraw – nobody sees it any more"))}">${esc(t("Withdraw"))}</button>`}
        </div>`;
      }).join("");
      el.querySelectorAll("[data-wd]").forEach((b) => b.addEventListener("click", async () => {
        if (!(await uiConfirm(t("Withdraw announcement?"), { danger: true }))) return;
        try { await aj(`/${encodeURIComponent(b.dataset.wd)}`, { method: "DELETE" }); loadList(); }
        catch (ex) { window.notify?.(ex.message, "error"); }
      }));
    } catch (ex) {
      el.innerHTML = `<div style="padding:12px;color:var(--danger)">⚠ ${esc(ex.message)}</div>`;
    }
  }
  loadList();
}
