// apps/profile.js
// ---------------
// Personal settings of the logged-in user: display name, language
// (DE/EN), theme (dark/light) and password change.

import { state } from "../app/state.js";
import { hasGlobalPerm } from "../app/state.js";
import { api } from "../app/api.js";
import { esc, uiPrompt } from "../app/utils.js";
import { applyTheme, applyAccent, ACCENT_PALETTES } from "../app/theme.js";
import { setLanguage, applyStaticTranslations } from "../app/i18n_apply.js";
import { renderSidebar } from "../app/sidebar.js";
import { renderMainContent } from "../app/panel.js";
import { fillStyleSelect } from "../app/styles.js";
import { getDashEdit, setDashEdit, scheduleSave, getRestorePrefs, setRestorePrefs } from "../app/persist.js";
import { t, availableLanguages, loadAvailableLanguages, loadLocale, getLanguage } from "../app/i18n.js";
import { condenseHints } from "../app/help.js";
import { getModuleApi, isModuleOn } from "../app/modules.js";
import { menuKeysHtml, bindMenuKeys } from "../app/menukeys.js";
import { translateText } from "../app/autotrans.js";
import { getBarPrefs, setBarPrefs } from "../app/bars.js";

export function renderProfile(body, win) {
  // Module "client": download of the app + "My devices" (null if the module is off)
  const clientApi = getModuleApi("client");
  // Turn the explanation texts of this page into "?" symbols - once right after
  // drawing and once delayed for areas loaded later.
  setTimeout(() => condenseHints(body), 0);
  setTimeout(() => condenseHints(body), 400);

  const u = state.user;
  const _rp = getRestorePrefs();
  const _bp = getBarPrefs();
  const _barRow = (id, checked, label) => `
      <div class="form-row" style="align-items:center">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--subtext);font-size:13px">
          <input type="checkbox" id="${id}" ${checked ? "checked" : ""} />
          ${label}
        </label>
      </div>`;
  const mayEditName = hasGlobalPerm("edit_profile_name");
  const mayCustomizeDash = hasGlobalPerm("customize_dashboard");
  const mayRestore = hasGlobalPerm("restore_session");
  // Silent mode (remote screen without request): show the section only
  // if the permission exists globally, on at least one client or as admin.
  const maySilent = state.perms?.admin === true
    || hasGlobalPerm("screen_silent")
    || Object.values(state.perms?.clients || {}).some((m) => m && m.c_screen_silent);
  body.innerHTML = `
    <div class="settings-section">
      <h3>Profile</h3>
      <div class="form-row">
        <label>Anzeigename</label>
        <input type="text" id="pr-name" value="${esc(u.display_name)}" ${mayEditName ? "" : "disabled title=\"No permission\""} />
      </div>
      <div class="form-row">
        <label>E-Mail</label>
        <input type="email" id="pr-email" value="${esc(u.email || "")}" placeholder="name@company.com" />
      </div>
      <div class="form-row">
        <label>Language</label>
        <select id="pr-lang" data-lang-select></select>
      </div>
      <div class="form-row">
        <label>User interface</label>
        <select id="pr-design"><option value="${esc(u.design_choice || "")}">…</option></select>
        <div style="font-size:11px;color:var(--subtext);margin-top:3px">
          Futuristic is the default. Further styles (Classic, Classic Hard, own ones) come
          from the module “Styles”. A change reloads the user interface.
        </div>
      </div>
      <div class="form-row">
        <label>Light / dark</label>
        <select id="pr-theme">
          <option value="dark" ${u.theme === "dark" ? "selected" : ""}>Dark</option>
          <option value="light" ${u.theme === "light" ? "selected" : ""}>Hell</option>
        </select>
      </div>
      <div class="form-row">
        <label>Farbpalette</label>
        <div id="pr-accents" style="display:flex;flex-wrap:wrap;gap:10px;margin-top:2px">
          ${Object.entries(ACCENT_PALETTES).map(([key, p]) => `
            <button type="button" class="accent-swatch ${(u.accent || "teal") === key ? "selected" : ""}"
              data-accent="${key}" title="${esc(p.name)}"
              style="background:linear-gradient(135deg, ${p.accent}, ${p.accent2})"></button>
          `).join("")}
        </div>
      </div>
      <div class="form-row">
        <label>Symbols</label>
        <select id="pr-icons">
          <option value="svg">${t("pr_icons_svg")}</option>
          <option value="emoji">${t("pr_icons_emoji")}</option>
        </select>
      </div>
      <p style="color:var(--subtext);font-size:12px;max-width:520px;margin-top:2px">
        ${t("pr_icons_hint")}
      </p>
      <button class="btn-primary" id="pr-save" style="margin-top:6px">${t("pr_save")}</button>

      <h3 style="margin-top:26px" ${mayCustomizeDash ? "" : 'hidden'}>Dashboard</h3>
      <div class="form-row" style="align-items:center" ${mayCustomizeDash ? "" : 'hidden'}>
        <label>${t("pr_layout_edit")}</label>
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--subtext);font-size:13px">
          <input type="checkbox" id="pr-dashedit" ${getDashEdit() ? "checked" : ""} />
          ${t("pr_layout_edit_label")}
        </label>
      </div>
      <p style="color:var(--subtext);font-size:12px;max-width:520px;margin-top:2px" ${mayCustomizeDash ? "" : 'hidden'}>
        ${t("pr_layout_edit_hint")}
      </p>

      <h3 style="margin-top:26px">${t("pr_bars")}</h3>
      <p style="color:var(--subtext);font-size:12px;max-width:520px;margin-top:2px">
        ${t("pr_bars_hint")}
      </p>
      <div style="font-weight:600;font-size:12.5px;margin:6px 0 2px">🖥️ ${t("pr_bars_desktop")}</div>
      ${_barRow("pr-bars-d-top", _bp.desktop.top, t("pr_bars_top"))}
      ${_barRow("pr-bars-d-task", _bp.desktop.task, t("pr_bars_task"))}
      <div style="font-weight:600;font-size:12.5px;margin:10px 0 2px">📱 ${t("pr_bars_mobile")}</div>
      ${_barRow("pr-bars-m-top", _bp.mobile.top, t("pr_bars_top"))}
      ${_barRow("pr-bars-m-task", _bp.mobile.task, t("pr_bars_task"))}

      <div id="pr-menukeys">${menuKeysHtml()}</div>

      <h3 style="margin-top:26px" ${mayRestore ? "" : "hidden"}>${t("pr_after_login")}</h3>
      <p style="color:var(--subtext);font-size:12px;max-width:520px;margin-top:2px" ${mayRestore ? "" : "hidden"}>
        ${t("pr_restore_hint")}
      </p>
      <div class="form-row" style="align-items:center" ${mayRestore ? "" : "hidden"}>
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--subtext);font-size:13px">
          <input type="checkbox" id="pr-restore-client" ${_rp.client ? "checked" : ""} />
          ${t("pr_restore_client")}
        </label>
      </div>
      <div class="form-row" style="align-items:center" ${mayRestore ? "" : "hidden"}>
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--subtext);font-size:13px">
          <input type="checkbox" id="pr-restore-folder" ${_rp.folder ? "checked" : ""} />
          ${t("pr_restore_folder")}
        </label>
      </div>
      <div class="form-row" style="align-items:center" ${mayRestore ? "" : "hidden"}>
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--subtext);font-size:13px">
          <input type="checkbox" id="pr-restore-apps" ${_rp.apps ? "checked" : ""} />
          ${t("pr_restore_apps")}
        </label>
      </div>

      <div id="pr-autostart"></div>

      <h3 style="margin-top:26px" ${maySilent ? "" : "hidden"}>${t("remote_screen")}</h3>
      <style>
        /* Toggle switch for the silent mode */
        .pr-toggle { position:relative;display:inline-block;width:46px;height:24px;flex:none }
        .pr-toggle input { opacity:0;width:0;height:0 }
        .pr-toggle .knob { position:absolute;inset:0;background:#33405a;border-radius:24px;
          transition:background .15s;cursor:pointer }
        .pr-toggle .knob::before { content:"";position:absolute;left:3px;top:3px;width:18px;height:18px;
          border-radius:50%;background:#fff;transition:transform .15s }
        .pr-toggle input:checked + .knob { background:#3ecf8e }
        .pr-toggle input:checked + .knob::before { transform:translateX(22px) }
        .pr-toggle input:disabled + .knob { opacity:.45;cursor:not-allowed }
      </style>
      <div class="form-row" style="align-items:center" ${maySilent ? "" : "hidden"}>
        <label>Silent mode</label>
        <label class="pr-toggle" title="${t("u_nachste_remote_sitzung_ohne_anfrag")}">
          <input type="checkbox" id="pr-silent" disabled />
          <span class="knob"></span>
        </label>
        <span id="pr-silent-state" style="font-size:13px;color:var(--subtext)">…</span>
      </div>
      <p style="color:var(--subtext);font-size:12px;max-width:520px;margin-top:2px" ${maySilent ? "" : "hidden"}>
        ${t("pr_silent_hint")}
      </p>
      <div id="pr-silent-msg" style="font-size:12px;color:var(--subtext)" ${maySilent ? "" : "hidden"}></div>

      <h3 style="margin-top:26px">Terminal</h3>
      <div class="form-row" style="align-items:center">
        <label>${t("pr_rightclick")}</label>
        <select id="pr-term-rc" style="max-width:340px">
          <option value="direct">${t("pr_rc_direct")}</option>
          <option value="menu">${t("pr_rc_menu")}</option>
        </select>
      </div>
      <p style="color:var(--subtext);font-size:12px;max-width:520px;margin-top:2px">
        ${t("pr_shortcuts_hint")}
      </p>
      <div class="form-row">
        <label>Command on open (Linux / macOS)</label>
        <input type="text" id="pr-term-onopen-linux" placeholder="e.g. fastfetch" spellcheck="false"
               style="font-family:ui-monospace,Menlo,Consolas,monospace" />
      </div>
      <div class="form-row">
        <label>Command on open (Windows)</label>
        <input type="text" id="pr-term-onopen-windows" placeholder="e.g. Get-ComputerInfo | Select OsName, CsName" spellcheck="false"
               style="font-family:ui-monospace,Menlo,Consolas,monospace" />
      </div>
      <p style="color:var(--subtext);font-size:12px;max-width:520px;margin-top:2px">
        Runs automatically in every new terminal session (not in "user login" mode). Several commands: separate with ";" (Linux: also "&&").
      </p>

      <h3 style="margin-top:26px">${t("pr_change_pw")}</h3>
      ${u.auth_realm ? `
      <p style="color:var(--subtext);font-size:13px;max-width:520px">
        🔒 ${t("pr_realm_pw")}
      </p>
      ` : `
      <div class="form-row">
        <label>Current password</label>
        <input type="password" id="pr-cur" />
      </div>
      <div class="form-row">
        <label>New password</label>
        <input type="password" id="pr-new" />
      </div>
      <div id="pr-msg" style="margin:8px 0;font-size:13px"></div>
      <button class="btn-primary" id="pr-changepw" style="margin-top:6px">${t("pr_change_pw")}</button>
      `}
      <button class="action-btn" id="pr-logoutall" style="margin-top:6px" title="${t("Every browser and app signed in with your account is signed out immediately - except this window.")}">🚪 ${t("Sign out on all other devices")}</button>

      ${isModuleOn("relay") ? `<h3 style="margin-top:26px">🔌 ${t("Network drive password")}</h3>
      <p style="color:var(--subtext);font-size:13px;max-width:560px">
        ${t("Own password only for the network drive (relay share). Your account password is not accepted there and is never stored readable.")}
      </p>
      <div id="pr-relay" style="max-width:560px">
        <div id="pr-relay-state" style="font-size:13px;margin-bottom:8px">${t("loading")}</div>
        <div class="form-row">
          <label>${t("New network drive password")}</label>
          <input type="password" id="pr-relay-pw" autocomplete="new-password" placeholder="${t("at least 10 characters")}" />
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn-primary" id="pr-relay-set">${t("Save")}</button>
          <button class="action-btn" id="pr-relay-gen">🎲 ${t("Generate")}</button>
          <button class="action-btn btn-danger" id="pr-relay-del">${t("Remove")}</button>
        </div>
        <div id="pr-relay-msg" style="margin:8px 0;font-size:13px"></div>
      </div>` : ""}

      ${clientApi ? `<h3 style="margin-top:26px">💻 Client app &amp; devices</h3>
      <div id="pr-client"></div>` : ""}

      <h3 style="margin-top:26px">${t("pr_2fa")}</h3>
      <p style="color:var(--subtext);font-size:13px;max-width:560px">
        ${t("pr_2fa_hint")}
      </p>
      <div id="pr-2fa" style="max-width:560px">${t("loading")}</div>
    </div>
  `;
  fillStyleSelect(body.querySelector("#pr-design"),
    { current: u.design_choice || "", withDefault: true, defaultId: u.default_design || "futuristic" });

  bindMenuKeys(body.querySelector("#pr-menukeys"), (s) => translateText(s) ?? s);

  render2fa(body.querySelector("#pr-2fa"));
  if (body.querySelector("#pr-relay")) renderRelayPw(body);
  if (clientApi) clientApi.renderProfileSection(body.querySelector("#pr-client")).catch?.(() => {});

  // ---- Terminal: right-click behaviour (takes effect at once, synced to the server) ----
  const termRc = body.querySelector("#pr-term-rc");
  if (termRc) {
    termRc.value = localStorage.getItem("rmm_term_rightclick") || "direct";
    termRc.addEventListener("change", () => {
      try { localStorage.setItem("rmm_term_rightclick", termRc.value); } catch {}
      import("../app/persist.js").then((m) => m.syncToServerSoon()).catch(() => {});
      window.notify?.(termRc.value === "menu"
        ? t("u_terminal_rechtsklick_kontextmenu")
        : t("u_terminal_rechtsklick_direkt_kopier"), "success", 2500);
    });
  }

  // ---- Terminal: command on open (per OS; synced to the server via the rmm_term_ prefix) ----
  for (const os of ["linux", "windows"]) {
    const el = body.querySelector(`#pr-term-onopen-${os}`);
    if (!el) continue;
    const key = `rmm_term_onopen_${os}`;
    try { el.value = localStorage.getItem(key) || ""; } catch { /* ignore */ }
    el.addEventListener("change", () => {
      try {
        localStorage.setItem(key, el.value.trim());   // "" instead of removing: the server copy must be overwritten too
      } catch { /* ignore */ }
      import("../app/persist.js").then((m) => m.syncToServerSoon()).catch(() => {});
      window.notify?.("Saved", "success", 1800);
    });
  }

  // Dashboard editing on/off (takes effect at once; stored per user)
  body.querySelector("#pr-dashedit")?.addEventListener("change", (e) => {
    setDashEdit(e.target.checked);
    scheduleSave(state);
    renderMainContent();   // redraw the client view with/without edit tools
    // Inform open dashboard windows about the switch.
    try { window.dispatchEvent(new CustomEvent("dashedit-changed")); } catch {}
  });

  // ---- Silent mode (remote screen without request) ----
  // Load the current state from the server, then unlock the checkbox. When
  // switching save at once - the mode only applies to the NEXT session
  // and switches itself off again on the server afterwards.
  if (maySilent) {
    const silentCb = body.querySelector("#pr-silent");
    const silentMsg = body.querySelector("#pr-silent-msg");
    const silentState = body.querySelector("#pr-silent-state");
    const setStateText = (on) => {
      if (silentState) silentState.textContent = on
        ? t("u_an_nachste_sitzung_ohne_anfrage_ei")
        : t("u_aus_sitzungen_fragen_normal_am_ger");
    };
    const refresh = async () => {
      try {
        const st = await api.getSilentScreen();
        if (!document.body.contains(body)) return;
        silentCb.checked = !!st.enabled;
        setStateText(silentCb.checked);
        // The server answer is the truth: only unlock if the permission
        // also exists on the server (covers an outdated permission cache).
        silentCb.disabled = st.allowed === false;
        if (st.allowed === false && silentMsg) {
          silentMsg.textContent = "You lack the permission 'Remote screen without request'.";
        }
      } catch (e) {
        if (silentMsg) silentMsg.textContent =
          t("pr_status_unavailable", { msg: e.message });
      }
    };
    refresh();

    // If the silent mode is USED UP by starting a remote session,
    // the backend reports it live -> the toggle visibly goes OFF again.
    const onConsumed = (e) => {
      if (!document.body.contains(body)) {
        window.removeEventListener("silent-screen-consumed", onConsumed);
        return;
      }
      if (e.detail?.username && e.detail.username !== state.user?.username) return;
      silentCb.checked = false;
      setStateText(false);
      if (silentMsg) silentMsg.textContent =
        t("pr_silent_used", { on: e.detail?.client ? ` (${e.detail.client})` : "" });
    };
    window.addEventListener("silent-screen-consumed", onConsumed);

    // Additionally LOCAL: as soon as THIS browser starts a remote session
    // (vnc.js fires "screen-session-started"), the toggle goes off at once -
    // without having to wait for the backend event. Shortly after the real
    // state is reloaded from the server (if the mode was not used up at all,
    // e.g. for lack of permission, the toggle correctly switches back on).
    const onSessionStart = () => {
      if (!document.body.contains(body)) {
        window.removeEventListener("screen-session-started", onSessionStart);
        return;
      }
      if (silentCb.checked) {
        silentCb.checked = false;
        setStateText(false);
        if (silentMsg) silentMsg.textContent =
          "Remote session started - silent mode is OFF again.";
      }
      setTimeout(refresh, 1200);   // pull in the server truth
    };
    window.addEventListener("screen-session-started", onSessionStart);

    // Fallback without a live connection: reload when returning to the window.
    window.addEventListener("focus", () => {
      if (document.body.contains(body)) refresh();
    });
    silentCb?.addEventListener("change", async (e) => {
      const on = e.target.checked;
      silentCb.disabled = true;
      try {
        await api.setSilentScreen(on);
        window.dispatchEvent(new CustomEvent("silent-screen-changed", { detail: { enabled: on } }));
        setStateText(on);
        if (silentMsg) silentMsg.textContent = on
          ? t("u_aktiv_die_nachste_remote_sitzung_s")
          : "Silent mode disabled.";
        window.notify?.(on ? "Silent mode enabled (once)" : "Silent mode disabled",
                        on ? "success" : "info");
      } catch (err) {
        e.target.checked = !on;   // roll back
        setStateText(!on);
        if (silentMsg) silentMsg.textContent = `${t("error")}: ${err.message}`;
      } finally {
        silentCb.disabled = false;
      }
    });
  }
  // Opposite direction: if editing is ended elsewhere (e.g. button
  // "✓ Stop editing" in the client toolbar), update the checkbox here too.
  const _syncEditCheckbox = () => {
    const cb = body.querySelector("#pr-dashedit");
    if (!document.body.contains(body)) {
      window.removeEventListener("dashedit-changed", _syncEditCheckbox);
      return;
    }
    if (cb) cb.checked = getDashEdit();
  };
  window.addEventListener("dashedit-changed", _syncEditCheckbox);

  // Fill the language dropdown from all lang folders found (a new file
  // like zb_ZB.json appears here automatically). After that the choice works as a
  // live preview: load the chosen language and redraw the user interface.
  const langSel = body.querySelector("#pr-lang");
  const langAtOpen = getLanguage();    // the select previews live; compare on save
  const fillLangs = () => {
    let langs = availableLanguages();
    if (!langs.length) langs = [{ code: "de_DE", label: "Deutsch" }, { code: "en_US", label: "English" }];
    const cur = getLanguage();   // Kurzcode (de)
    langSel.innerHTML = langs.map((l) => {
      const short = (l.code.split(/[_-]/)[0] || l.code).toLowerCase();
      return `<option value="${esc(l.code)}" ${short === cur ? "selected" : ""}>${esc(l.label)}</option>`;
    }).join("");
  };
  fillLangs();
  loadAvailableLanguages().then(fillLangs);    // load if not there yet
  langSel.addEventListener("change", async () => {
    const { setLanguage } = await import("../app/i18n_apply.js");
    await loadLocale(langSel.value);
    setLanguage(langSel.value);
    applyStaticTranslations();
    renderSidebar();
    renderMainContent();
  });

  // Live preview: switch the theme at once when changed in the dropdown
  body.querySelector("#pr-theme").addEventListener("change", (e) => applyTheme(e.target.value));

  // Symbols: SVG icons vs. system emoji — takes effect at once, stored per device
  import("../app/icons.js").then(({ getIconMode, setIconMode }) => {
    const sel = body.querySelector("#pr-icons");
    if (!sel) return;
    sel.value = getIconMode();
    sel.addEventListener("change", () => setIconMode(sel.value));
  });

  // Choose the colour palette: marks the selection and shows it at once as preview
  let selectedAccent = u.accent || "teal";
  body.querySelectorAll(".accent-swatch").forEach((sw) =>
    sw.addEventListener("click", () => {
      selectedAccent = sw.dataset.accent;
      body.querySelectorAll(".accent-swatch").forEach((s) => s.classList.remove("selected"));
      sw.classList.add("selected");
      applyAccent(selectedAccent);  // live preview
    })
  );

  // Restore settings: save at once (per user, local).
  const _wireRestore = (id, keyName) => {
    body.querySelector(id)?.addEventListener("change", (e) => {
      setRestorePrefs({ [keyName]: e.target.checked });
      scheduleSave(state);
    });
  };
  _wireRestore("#pr-restore-client", "client");
  _wireRestore("#pr-restore-folder", "folder");
  _wireRestore("#pr-restore-apps", "apps");

  // "On login": apps + music to start automatically (autostart.js)
  import("../app/autostart.js").then((m) => m.renderAutostartSection(body.querySelector("#pr-autostart")))
    .catch(() => {});

  // Auto-hide bars: apply at once + save (per user, server sync)
  const _wireBar = (id, mode, bar) => {
    body.querySelector(id)?.addEventListener("change", (e) => {
      setBarPrefs({ [mode]: { [bar]: e.target.checked } });
    });
  };
  _wireBar("#pr-bars-d-top", "desktop", "top");
  _wireBar("#pr-bars-d-task", "desktop", "task");
  _wireBar("#pr-bars-m-top", "mobile", "top");
  _wireBar("#pr-bars-m-task", "mobile", "task");

  body.querySelector("#pr-save").addEventListener("click", async () => {
    let updated;
    try {
      updated = await api.updateProfile({
        display_name: body.querySelector("#pr-name").value,
        email: body.querySelector("#pr-email").value.trim(),
        language: body.querySelector("#pr-lang").value,  // full locale, e.g. de_DE
        theme: body.querySelector("#pr-theme").value,
        accent: selectedAccent,
        design: body.querySelector("#pr-design").value,
      });
    } catch (e) { window.notify?.(e.message || "Saving failed", "error", 6000); return; }
    const designChanged = (state.user?.design || "futuristic") !== (updated.design || "futuristic");
    state.user = updated;
    if (designChanged) {
      // The operation (windows vs. tabs) is built on start -> reload
      window.notify?.("Switching the user interface …", "info", 3000);
      setTimeout(() => location.reload(), 400);
      return;
    }
    applyTheme(updated.theme);
    applyAccent(updated.accent || "teal");
    if (updated.language && (updated.language !== getLanguage() || updated.language !== langAtOpen)) {
      // Open windows were rendered in the old language -> reload once so that
      // EVERYTHING (also texts of open apps) appears in the new language.
      setLanguage(updated.language);
      window.notify?.("Switching the language …", "info", 3000);
      setTimeout(() => location.reload(), 400);
      return;
    }
    setLanguage(updated.language);
    applyStaticTranslations();       // translate static HTML texts
    renderSidebar();                 // sidebar in the new language
    renderMainContent();             // main area in the new language
    document.getElementById("user-menu-name").textContent = updated.display_name;
    const okMsg = body.querySelector("#pr-msg");
    if (okMsg) okMsg.innerHTML = `<span style="color:var(--accent)">✓</span>`;
  });

  body.querySelector("#pr-logoutall")?.addEventListener("click", async () => {
    const msg = body.querySelector("#pr-msg");
    try {
      await api.logoutEverywhere();
      if (msg) msg.innerHTML = `<span style="color:var(--accent)">✓ ${esc(t("All other sessions were signed out."))}</span>`;
    } catch (e) {
      if (msg) msg.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
    }
  });

  body.querySelector("#pr-changepw")?.addEventListener("click", async () => {
    const msg = body.querySelector("#pr-msg");
    try {
      await api.changePassword(
        body.querySelector("#pr-cur").value,
        body.querySelector("#pr-new").value
      );
      msg.innerHTML = `<span style="color:var(--accent)">${t("pr_pw_changed")}</span>`;
      body.querySelector("#pr-cur").value = "";
      body.querySelector("#pr-new").value = "";
    } catch (e) {
      msg.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
    }
  });
}


// ---------------------------------------------------------------
// Network drive password (relay share) - separate from the account password
// ---------------------------------------------------------------
async function renderRelayPw(body) {
  const st = body.querySelector("#pr-relay-state");
  const msg = body.querySelector("#pr-relay-msg");
  const inp = body.querySelector("#pr-relay-pw");
  const refresh = async () => {
    try {
      const r = await api.relayPasswordState();
      st.innerHTML = r.set
        ? `<span style="color:var(--accent)">✓ ${esc(t("A network drive password is set."))}</span>`
        : `<span style="color:var(--subtext)">${esc(t("No network drive password set - the network drive login is not possible yet."))}</span>`;
    } catch (e) { st.textContent = e.message; }
  };
  const save = async (generate) => {
    msg.textContent = "";
    try {
      const r = await api.setRelayPassword(generate ? null : inp.value, generate);
      inp.value = "";
      if (r.password) {
        msg.innerHTML = `${esc(t("Your new network drive password (shown only now):"))}
          <div style="display:flex;gap:6px;margin-top:6px"><input type="text" readonly value="${esc(r.password)}" style="flex:1;font-family:ui-monospace,Consolas,monospace" id="pr-relay-new"/>
          <button class="btn" id="pr-relay-copy">${esc(t("Copy"))}</button></div>`;
        msg.querySelector("#pr-relay-copy").addEventListener("click", () => {
          const f = msg.querySelector("#pr-relay-new"); f.select();
          navigator.clipboard?.writeText(f.value).catch(() => document.execCommand("copy"));
        });
      } else {
        msg.innerHTML = `<span style="color:var(--accent)">✓ ${esc(t("Saved"))}</span>`;
      }
      refresh();
    } catch (e) { msg.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
  };
  body.querySelector("#pr-relay-set").addEventListener("click", () => save(false));
  body.querySelector("#pr-relay-gen").addEventListener("click", () => save(true));
  body.querySelector("#pr-relay-del").addEventListener("click", async () => {
    try { await api.deleteRelayPassword(); msg.textContent = ""; refresh(); }
    catch (e) { msg.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
  });
  refresh();
}


// ---------------------------------------------------------------
// Two-factor login (TOTP)
//
// The flow is deliberately three-step: create the secret -> scan the QR -> confirm with a
// real code from the app. Only the last step switches the login
// over. Without this confirmation somebody could lock themselves out
// whose app did not pick up the QR code at all.
// ---------------------------------------------------------------
async function render2fa(host) {
  if (!host) return;
  let status;
  try {
    status = await api.totpStatus();
  } catch {
    host.innerHTML = `<div style="color:var(--subtext);font-size:13px">
      ${t("pr_2fa_unsupported")}</div>`;
    return;
  }

  if (status.enabled) {
    host.innerHTML = `
      <div style="display:flex;gap:10px;align-items:center;padding:10px;
                  border:1px solid var(--accent);border-radius:8px">
        <span style="font-size:18px">🔐</span>
        <div style="flex:1">
          <div style="color:var(--accent);font-weight:600;font-size:13px">${t("pr_2fa_active")}</div>
          <div style="font-size:12px;color:var(--subtext)">
            ${t("pr_2fa_codes_left", { n: status.backup_left })}
          </div>
        </div>
      </div>
      <div style="display:flex;gap:8px;margin-top:10px">
        <button class="action-btn" id="pr-2fa-new">New recovery codes</button>
        <button class="action-btn" id="pr-2fa-off">Switch off</button>
      </div>
      <div id="pr-2fa-out" style="margin-top:10px"></div>`;

    host.querySelector("#pr-2fa-off").addEventListener("click", async () => {
      const answer = await askConfirmation(status,
        "Switch off two-factor login");
      if (!answer) return;
      try {
        await api.totpDisable(answer.password, answer.code);
        window.notify?.("Two-factor login switched off", "success");
        render2fa(host);
      } catch (e) { window.notify?.(e.message, "error"); }
    });
    host.querySelector("#pr-2fa-new").addEventListener("click", async () => {
      const answer = await askConfirmation(status,
        "Create new recovery codes");
      if (!answer) return;
      try {
        const r = await api.totpNewBackupCodes(answer.password, answer.code);
        showBackupCodes(host.querySelector("#pr-2fa-out"), r.backup_codes);
      } catch (e) { window.notify?.(e.message, "error"); }
    });
    return;
  }

  host.innerHTML = `
    <button class="btn-primary" id="pr-2fa-start">
      🔐 Set up now</button>
    <div id="pr-2fa-setup" style="margin-top:12px"></div>`;

  host.querySelector("#pr-2fa-start").addEventListener("click", async () => {
    const box = host.querySelector("#pr-2fa-setup");
    box.innerHTML = `<div style="font-size:13px;color:var(--subtext)">Creating secret…</div>`;
    let setup;
    try {
      setup = await api.totpSetup();
    } catch (e) {
      box.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`;
      return;
    }
    box.innerHTML = `
      <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:flex-start">
        ${setup.qr
          ? `<img src="${setup.qr}" alt="QR-Code" width="190" height="190"
                  style="background:#fff;padding:8px;border-radius:8px" />`
          : `<div style="font-size:12px;color:var(--warn,#f5a524);max-width:220px">
               The QR code could not be created (package <code>qrcode</code> missing).
               The secret on the right can also be entered in the app by hand.
             </div>`}
        <div style="flex:1;min-width:240px">
          <ol style="margin:0 0 10px;padding-left:18px;font-size:13px;line-height:1.6">
            <li>Scan the QR code in the authenticator app</li>
            <li>Enter the 6-digit code shown here</li>
          </ol>
          <div style="font-size:12px;color:var(--subtext);margin-bottom:8px">
            To type in: <code style="user-select:all">${esc(setup.secret)}</code>
          </div>
          <div class="form-row" style="max-width:200px">
            <label>Code from the app</label>
            <input type="text" id="pr-2fa-code" inputmode="numeric" maxlength="6"
                   placeholder="123456" />
          </div>
          <button class="btn-primary" id="pr-2fa-confirm" style="margin-top:6px">
            ${t("pr_2fa_confirm")}</button>
          <div id="pr-2fa-err" style="color:var(--danger);font-size:12px;margin-top:8px"></div>
        </div>
      </div>`;

    const confirm = box.querySelector("#pr-2fa-confirm");
    confirm.addEventListener("click", async () => {
      const code = box.querySelector("#pr-2fa-code").value;
      const err = box.querySelector("#pr-2fa-err");
      err.textContent = "";
      confirm.disabled = true;
      try {
        const r = await api.totpActivate(code);
        host.innerHTML = "";
        showBackupCodes(host, r.backup_codes, true);
        window.notify?.("Two-factor login is active", "success");
      } catch (e) {
        err.textContent = e.message;
        confirm.disabled = false;
      }
    });
  });
}

/** Show recovery codes - they appear exactly once. */
function showBackupCodes(host, codes, activated = false) {
  if (!host) return;
  host.innerHTML = `
    <div style="border:1px solid var(--warn,#f5a524);border-radius:8px;padding:12px">
      <div style="font-weight:600;font-size:13px;margin-bottom:4px">
        ${activated ? `🔐 ${t("pr_2fa_active")} – ` : ""}${t("pr_2fa_codes")}</div>
      <div style="font-size:12px;color:var(--subtext);margin-bottom:8px">
        ${t("pr_2fa_codes_hint")}
      </div>
      <pre style="background:var(--panel-2);padding:10px;border-radius:6px;
                  font-size:13px;letter-spacing:1px;margin:0">${codes.map(esc).join("\n")}</pre>
      <button class="action-btn" id="pr-2fa-copy" style="margin-top:8px">${t("copy")}</button>
      <button class="action-btn" id="pr-2fa-done" style="margin-top:8px">${t("done")}</button>
    </div>`;
  host.querySelector("#pr-2fa-copy").addEventListener("click", () => {
    navigator.clipboard?.writeText(codes.join("\n"));
    window.notify?.(t("pr_2fa_copied"), "success");
  });
  host.querySelector("#pr-2fa-done").addEventListener("click", () => render2fa(host));
}


/**
 * Asks for confirmation of security-relevant changes - in an own
 * dialog, not via the browser window.
 *
 * Accounts from a directory (AD/LDAP/SSO) have no local password. For
 * them the code from the authenticator app is the easier way, therefore it is
 * offered first there.
 */
async function askConfirmation(status, title) {
  const isRealm = !!status.realm;
  const value = await uiPrompt(title, {
    description: isRealm ? t("pr_confirm_realm") : t("pr_confirm_local"),
    placeholder: isRealm ? t("pr_confirm_ph_realm") : t("pr_confirm_ph_local"),
    type: "password",
    okText: t("pr_confirm_ok"),
  });
  if (!value) return null;
  // Pure digits in TOTP length or the format of the recovery codes
  // go through as a code, everything else as a password. The backend checks
  // both anyway, this only saves an unnecessary failed attempt.
  const looksLikeCode = /^\d{6}$/.test(value.trim())
    || /^[a-z0-9]{4}-[a-z0-9]{4}$/i.test(value.trim());
  return looksLikeCode
    ? { password: "", code: value.trim() }
    : { password: value, code: "" };
}
