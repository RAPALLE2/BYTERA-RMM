// backendtarget.js (module "scripts")
// -----------------------------------
// The BYTERA server itself as a target of scripts, bulk commands and automations.
// Only administrators see it (the backend checks it again).

import { api } from "/js/app/api.js";
import { isAdmin } from "/js/app/state.js";
import { esc } from "/js/app/utils.js";
import { translateText } from "/js/app/autotrans.js";

export const BACKEND = "@backend";
export const backendName = () => translateText("BYTERA server (backend)") ?? "BYTERA server (backend)";

let cached = null;
/** null when this user may not use it, otherwise {hostname, os, docker, shell} */
export async function backendTarget() {
  if (!isAdmin()) return null;
  cached = cached || api.getBackendTarget().catch(() => { cached = null; return null; });
  return cached;
}

/** Checkbox above the device list; `cls` is the class of the list's own checkboxes. */
export function backendCheckbox(b, cls) {
  if (!b) return "";
  return `<label style="display:flex;gap:8px;align-items:flex-start;margin:0 0 8px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;cursor:pointer;color:var(--text);font-size:13px">
    <input type="checkbox" class="${cls}" value="${BACKEND}" style="margin-top:2px">
    <span><b>BYTERA server (backend)</b> <span data-no-i18n style="color:var(--subtext)">${esc(b.hostname)} · ${esc(b.os)} · ${esc(b.shell)}</span>
      <span style="display:block;font-size:12px;color:var(--subtext)">${b.docker
        ? "Runs inside the container of the server, not on the Docker host."
        : "Runs with the rights of the server itself."}</span></span></label>`;
}
