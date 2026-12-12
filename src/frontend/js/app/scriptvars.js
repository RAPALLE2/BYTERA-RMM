// app/scriptvars.js
// -----------------
// Script variables (see backend app/scriptvars.py):
//   {{ask:Name}} / {{ask:Name=default}} -> asked here before the run, inserted here
//   {{secret:Name}}                     -> asked as a password (or taken from the
//                                          password manager); NOT inserted here but
//                                          sent separately as "secrets", so audit and
//                                          job logs keep the placeholder
//   {{client.hostname}} ...             -> filled in per device by the backend
//
// askScriptVars(command, { title, clientId, inlineSecrets })
//   -> null when cancelled, otherwise { command, secrets }
//   inlineSecrets=true inserts secrets into the command too (terminal: the text
//   goes into the shell as keystrokes anyway).

import { esc, uiModal } from "./utils.js";
import { getModuleApi } from "./modules.js";

const RE = /\{\{\s*(ask|secret|client)\s*[:.]\s*([A-Za-z0-9_-]{1,40})(?:\s*=([^}]{0,200}))?\s*\}\}/gi;

export function findScriptVars(command) {
  const seen = new Set();
  const out = [];
  for (const m of String(command || "").matchAll(RE)) {
    const kind = m[1].toLowerCase();
    const key = `${kind}:${m[2].toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, name: m[2], default: (m[3] || "").trim() });
  }
  return out;
}

function replaceKind(command, kind, values) {
  return String(command || "").replace(RE, (all, k, name) => {
    if (k.toLowerCase() !== kind) return all;
    const v = values[name.toLowerCase()];
    return v === undefined ? all : v;
  });
}

/** Inserts {{client.*}} values (terminal; other paths let the backend do it). */
export function fillClientVars(command, values) {
  const low = {};
  for (const [k, v] of Object.entries(values || {})) low[k.toLowerCase()] = String(v ?? "");
  return replaceKind(command, "client", low);
}

export function askScriptVars(command, { title = "", clientId = null, inlineSecrets = false } = {}) {
  const vars = findScriptVars(command).filter((v) => v.kind === "ask" || v.kind === "secret");
  if (!vars.length) return Promise.resolve({ command, secrets: {} });
  const pm = getModuleApi("passwords");

  return new Promise((resolve) => {
    let done = false;
    const rows = vars.map((v, i) => `
      <label style="display:block;font-size:12px;color:var(--subtext);margin-bottom:9px">
        <span data-no-i18n>${esc(v.name)}</span> ${v.kind === "secret" ? "🔒" : ""}
        <div style="display:flex;gap:6px;margin-top:3px">
          <input data-sv="${i}" type="${v.kind === "secret" ? "password" : "text"}" value="${esc(v.default)}"
            autocomplete="off" style="flex:1" data-no-i18n />
          ${v.kind === "secret" && pm ? `<button type="button" class="btn btn-sm" data-pm="${i}" title="Take from the password manager">🔑</button>` : ""}
        </div>
      </label>`).join("");
    const m = uiModal(esc(title || "Script variables"), `
      <div style="font-size:12px;color:var(--subtext);margin-bottom:10px">This script needs values before it runs.</div>
      ${rows}
      ${vars.some((v) => v.kind === "secret") ? `<div style="font-size:11px;color:var(--subtext);margin-bottom:8px">🔒 Secrets are not stored and do not appear in the audit log.</div>` : ""}
      <div class="sv-err" style="color:var(--danger);font-size:12px;min-height:16px"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px">
        <button type="button" class="btn" data-cancel>Cancel</button>
        <button type="button" class="btn-primary sv-ok">▶ Run</button>
      </div>`, { width: 460, onClose: () => { if (!done) { done = true; restorePm(); resolve(null); } } });

    let prevFill;
    let pmHooked = false;
    function restorePm() {
      if (pmHooked) { window.RMM_PM_FILL = prevFill; pmHooked = false; }
    }

    m.el.querySelectorAll("[data-pm]").forEach((b) => b.addEventListener("click", () => {
      const input = m.el.querySelector(`[data-sv="${b.dataset.pm}"]`);
      if (!pmHooked) { prevFill = window.RMM_PM_FILL; pmHooked = true; }
      // The password manager calls this hook on "insert"; afterwards the old hook is back.
      window.RMM_PM_FILL = (d) => {
        if (!d || typeof d.password !== "string") return false;
        input.value = d.password;
        restorePm();
        return true;
      };
      try { pm.open(clientId ? { id: clientId } : null); } catch { /* manager not available */ }
    }));

    function submit() {
      const asks = {};
      const secrets = {};
      for (let i = 0; i < vars.length; i++) {
        const v = vars[i];
        const val = m.el.querySelector(`[data-sv="${i}"]`).value;
        if (v.kind === "secret" && !val) {
          m.el.querySelector(".sv-err").textContent = `Enter a value for ${v.name}.`;
          return;
        }
        (v.kind === "secret" ? secrets : asks)[v.name.toLowerCase()] = val;
      }
      let cmd = replaceKind(command, "ask", asks);
      if (inlineSecrets) cmd = replaceKind(cmd, "secret", secrets);
      done = true;
      restorePm();
      m.close();
      resolve({ command: cmd, secrets: inlineSecrets ? {} : secrets });
    }
    m.el.querySelector(".sv-ok").addEventListener("click", submit);
    m.el.querySelectorAll("[data-sv]").forEach((el) => el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") submit();
    }));
  });
}
