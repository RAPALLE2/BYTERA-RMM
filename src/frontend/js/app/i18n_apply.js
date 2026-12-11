// i18n_apply.js
// -------------
// Applies the current language to the FIXED HTML elements (that stand directly in
// index.html, e.g. sidebar heading, "Add client" button,
// start menu entries). Dynamically rendered areas (panel, windows) use
// t() directly while rendering.
//
// This file re-exports setLanguage/getLanguage/t from i18n.js so that
// other modules only need ONE import.

import { t, setLanguage as _setLanguage, getLanguage } from "./i18n.js";

export { getLanguage };
export { t } from "./i18n.js";

export function setLanguage(lang) {
  _setLanguage(lang);
  // Additionally store the language on the server (the same in every browser).
  import("./persist.js").then((m) => m.syncToServerSoon()).catch(() => {});
}

// Translates the static elements in index.html
export function applyStaticTranslations() {
  // Sidebar header ("Devices")
  const sidebarHeader = document.querySelector(".sidebar-header span");
  if (sidebarHeader) sidebarHeader.textContent = t("devices");

  // "Add client" button
  const addBtn = document.getElementById("btn-add-client");
  if (addBtn) addBtn.textContent = t("add_client");

  // Start menu tiles (data-app -> translation key). The tiles have
  // the structure <button><span class="app-icon">…</span><span>Text</span></button>,
  // we only replace the text span, the icon stays.
  const startMenuKeys = {
    clients: "device_overview", manage: "tenants_locations", scripts: "scripts",
    bulk: "bulk_shell", network: "network_scanner", recordings: "recordings",
    towerdefense: "tower_defense", audit: "audit_log", settings: "settings",
    automation: "automation", notifications: "notifications",
    todos: "todos", privacy: "privacy", patching: "patching",
  };
  document.querySelectorAll("#start-menu [data-app]").forEach((btn) => {
    const key = startMenuKeys[btn.dataset.app];
    if (!key) return;
    // IMPORTANT: ":scope >" — only direct child spans! Without it the selector
    // hit the .svgicon span IN the icon after the emoji->SVG replacement and wrote the
    // translated text with 34px into the icon (double giant text in the start menu).
    const textSpan = btn.querySelector(":scope > span:not(.app-icon)");
    if (textSpan) textSpan.textContent = t(key);
    else btn.textContent = t(key);
  });

  // User menu
  const profileBtn = document.getElementById("btn-open-profile");
  // The key exists in BOTH languages - the English string that used to be
  // hard-coded here was maintained twice and differed from the
  // language pack. t() does it alone.
  if (profileBtn) profileBtn.textContent = t("u_profil_passwort_andern");
  const settingsBtn = document.getElementById("btn-open-settings");
  if (settingsBtn) settingsBtn.textContent = t("settings");
  const logoutBtn = document.getElementById("btn-logout");
  if (logoutBtn) logoutBtn.textContent = t("logout");
}
