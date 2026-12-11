// apps/addclient.js
// -----------------
// Window "Add client". Creates an onboarding token (optionally bound to
// tenant/location/wanted name) and then shows three installation ways.

import { state } from "../app/state.js";
import { api } from "../app/api.js";
import { esc } from "../app/utils.js";
import { helpDot, condenseHints } from "../app/help.js";
// t() under an alias: "t" is already used as a local variable name here.
import { t as tr } from "../app/i18n.js";

export function renderAddClient(body, win) {
  const tenantOptions = state.hierarchy.tenants
    .map((t) => `<option value="${t.id}">${esc(t.name)}</option>`)
    .join("");

  body.innerHTML = `
    <div class="settings-section">
      <h3>${tr("ac_title")} ${helpDot(tr("ac_help"))}</h3>

      <div class="form-row" style="margin-top:14px">
        <label>${tr("ac_wish_name")}</label>
        <input type="text" id="ac-name" placeholder="${tr("u_leer_lassen_echter_hostname_des_ge")}" />
      </div>
      <div class="form-row">
        <label>Tenant (optional)</label>
        <select id="ac-tenant"><option value="">${tr("ac_no_tenant")}</option>${tenantOptions}</select>
      </div>
      <div class="form-row">
        <label>${tr("ac_location_opt")}</label>
        <select id="ac-location"><option value="">${tr("ac_none")}</option></select>
      </div>
      <p style="color:var(--subtext);font-size:12px;margin:4px 0 0">
        ${tr("ac_uncat_hint")}
      </p>

      <div class="form-row" style="margin-top:14px">
        <label>Server URL for the agent</label>
        <div style="display:flex;flex-direction:column;gap:6px">
          <label style="display:flex;gap:8px;align-items:center;font-weight:normal;cursor:pointer">
            <input type="radio" name="ac-srv" value="internal" checked />
            <span>Internal <span id="ac-srv-internal" style="color:var(--subtext);font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px">…</span></span>
          </label>
          <label style="display:flex;gap:8px;align-items:center;font-weight:normal;cursor:pointer">
            <input type="radio" name="ac-srv" value="custom" />
            <span>Custom</span>
          </label>
          <input type="text" id="ac-srv-url" placeholder="https://rmm.company.com" style="display:none" />
        </div>
      </div>
      <p id="ac-srv-hint" style="color:var(--subtext);font-size:12px;margin:4px 0 0">
        The address the new agent connects to. Use "Custom" e.g. for an external domain, a VPN address or a reverse proxy.
      </p>

      <button class="btn-primary" id="ac-generate" style="margin-top:12px">${tr("ac_make_link")}</button>

      <div id="ac-result" style="margin-top:20px"></div>
    </div>
  `;

  condenseHints(body);

  const tenantSel = body.querySelector("#ac-tenant");
  // Live refresh: if a tenant/location is created/deleted anywhere
  // (the hierarchy changes), refill the selection lists AT ONCE -
  // the current selection is kept. No re-opening of the window needed any more.
  const onHierarchyChanged = () => {
    if (!document.body.contains(body)) {
      window.removeEventListener("rmm:hierarchy-changed", onHierarchyChanged);
      return;
    }
    const cur = tenantSel.value;
    tenantSel.innerHTML = `<option value="">${tr("ac_no_tenant")}</option>` +
      state.hierarchy.tenants.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
    if ([...tenantSel.options].some((o) => o.value === cur)) tenantSel.value = cur;
    tenantSel.dispatchEvent(new Event("change"));   // update the location list
  };
  window.addEventListener("rmm:hierarchy-changed", onHierarchyChanged);
  const locationSel = body.querySelector("#ac-location");

  tenantSel.addEventListener("change", () => {
    locationSel.innerHTML = `<option value="">— none —</option>` +
      state.hierarchy.locations
        .filter((l) => l.tenant_id === tenantSel.value)
        .map((l) => `<option value="${l.id}">${esc(l.name)}</option>`)
        .join("");
  });

  // Server URL: internal (automatic address of this server) or custom.
  const srvUrlEl = body.querySelector("#ac-srv-url");
  const srvMode = () => body.querySelector('input[name="ac-srv"]:checked')?.value || "internal";
  body.querySelectorAll('input[name="ac-srv"]').forEach((r) => r.addEventListener("change", () => {
    srvUrlEl.style.display = srvMode() === "custom" ? "" : "none";
    if (srvMode() === "custom") srvUrlEl.focus();
  }));
  api.publicBase().then((pb) => {
    const el = body.querySelector("#ac-srv-internal");
    if (el) el.textContent = `(${pb.base_url})`;
    if (!srvUrlEl.value) srvUrlEl.placeholder = pb.base_url || srvUrlEl.placeholder;
  }).catch(() => { const el = body.querySelector("#ac-srv-internal"); if (el) el.textContent = ""; });

  body.querySelector("#ac-generate").addEventListener("click", async () => {
    const resultEl = body.querySelector("#ac-result");
    const clientName = body.querySelector("#ac-name").value.trim() || null;
    const server = { mode: srvMode(), url: srvUrlEl.value.trim() || null };
    if (server.mode === "custom" && !server.url) {
      resultEl.innerHTML = `<span style="color:var(--danger)">Please enter the custom server URL.</span>`;
      srvUrlEl.focus();
      return;
    }
    resultEl.innerHTML = `<span style="color:var(--subtext)">Creating token...</span>`;
    try {
      const res = await api.createEnrollmentToken(tenantSel.value || null, locationSel.value || null, clientName, server);
      // The backend now returns ABSOLUTE URLs (from the server settings) -
      // so "localhost" never stands in the link any more, no matter how the dashboard
      // was opened. Fallback for old backends: prepend origin.
      const abs = (u) => (u && u.startsWith("http") ? u : (res.base_url || window.location.origin) + u);
      const landingUrl = abs(res.landing_url);
      const installShUrl = abs(res.install_sh_url);
      const installPs1Url = abs(res.install_ps1_url);
      const downloadUrl = abs(res.download_url);

      // Small helper: <pre> with a copy button next to it
      const copyRow = (text, idx) => `
        <div style="display:flex;gap:6px;align-items:stretch">
          <pre style="flex:1;background:var(--panel-2);padding:10px;border-radius:6px;overflow-x:auto;margin:0">${esc(text)}</pre>
          <button class="action-btn" data-copy="${idx}" title="Copy to the clipboard" style="align-self:center">📋</button>
        </div>`;
      const copyTexts = [
        landingUrl,
        `curl -sSL ${installShUrl} | sudo bash`,
        `iwr ${installPs1Url} -UseBasicParsing | iex`,
      ];

      const customUrl = res.server_mode === "custom" ? res.base_url : "";
      resultEl.innerHTML = `
        <p style="font-size:12px;margin:0 0 10px;color:var(--subtext)">
          Agent connects to: <b style="color:var(--text);font-family:ui-monospace,Menlo,Consolas,monospace">${esc(res.base_url)}</b>
          ${customUrl ? "(custom)" : "(internal)"}</p>
        <h3 style="font-size:13px">${tr("ac_way1")}</h3>
        ${copyRow(copyTexts[0], 0)}

        <h3 style="font-size:13px;margin-top:16px">${tr("ac_way2_linux")}</h3>
        ${copyRow(copyTexts[1], 1)}

        <h3 style="font-size:13px;margin-top:16px">${tr("ac_way2_win")}</h3>
        ${copyRow(copyTexts[2], 2)}
        <p style="color:var(--subtext);font-size:12px;margin-top:4px">
          ${tr("ac_win_hint")}
        </p>

        <h3 style="font-size:13px;margin-top:16px">${tr("ac_way3")}</h3>
        <a class="btn-primary"
           href="${esc(downloadUrl)}">${tr("ac_download_zip")}</a>

        <h3 style="font-size:13px;margin-top:16px">${tr("ac_way4")}</h3>
        <div id="ac-installers" style="font-size:12px;color:var(--subtext)">Loading packages…</div>
      `;

      // Load way 4: ready .exe/.msi/.deb/.rpm/.run from the dist folder.
      renderInstallers(resultEl.querySelector("#ac-installers"), res.token, abs,
                       res.base_url || window.location.origin, customUrl);

      // Copy handler (navigator.clipboard needs HTTPS/localhost -> fallback
      // via a hidden textarea + execCommand for HTTP setups)
      resultEl.querySelectorAll("[data-copy]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          const text = copyTexts[Number(btn.dataset.copy)];
          let ok = false;
          try {
            await navigator.clipboard.writeText(text);
            ok = true;
          } catch {
            try {
              const ta = document.createElement("textarea");
              ta.value = text;
              ta.style.cssText = "position:fixed;opacity:0";
              document.body.appendChild(ta);
              ta.select();
              ok = document.execCommand("copy");
              ta.remove();
            } catch { ok = false; }
          }
          btn.textContent = ok ? "✓" : "✗";
          setTimeout(() => { btn.textContent = "📋"; }, 1500);
        })
      );
    } catch (e) {
      resultEl.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
    }
  });
}


// ---------------------------------------------------------------
// Way 4: ready installation packages (.exe / .msi / .deb / .rpm / .run)
//
// They are built on the server with src/backend/app/build_installers.py; they live in the
// folder dist/. The onboarding token is NOT inside the package (that would be an own
// build per token) - it is passed to the installer on the call so that the
// device lands directly in the chosen tenant/location.
// ---------------------------------------------------------------
function fmtSize(bytes) {
  return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + " MB"
                          : Math.round(bytes / 1024) + " KB";
}

// Matching call command per package kind - including the onboarding token so that the
// device lands directly in the chosen tenant/location.
// customUrl: address chosen in the dialog -> passed explicitly, because the
// packages carry the address they were BUILT with.
function installHint(name, token, backendUrl, customUrl = "") {
  const n = name.toLowerCase();
  const env = customUrl ? `RMM_BACKEND_URL=${customUrl} ` : "";
  if (n.endsWith(".exe")) return `ByteraRmmAgent-Setup.exe /S ${customUrl ? `/URL=${customUrl} ` : ""}/TOKEN=${token}`;
  // MSI: the Windows Installer does not pass own properties on to the
  // (deferred) action -> the device lands in "Uncategorized".
  if (n.endsWith(".msi")) return `msiexec /i ${name} /qn   (→ Uncategorized${customUrl ? ", custom URL not possible - use the .exe" : ""})`;
  if (n.endsWith(".bat")) return `${name} ${customUrl || backendUrl} ${token}`;
  if (n.endsWith(".ps1")) return `powershell -ExecutionPolicy Bypass -File ${name} ${customUrl ? `-BackendUrl ${customUrl} ` : ""}-Token ${token}`;
  if (n.endsWith(".pkg.tar.xz")) return `sudo ${env}RMM_ENROLLMENT_TOKEN=${token} pacman -U ${name}`;
  if (n.endsWith(".deb")) return `sudo ${env}RMM_ENROLLMENT_TOKEN=${token} apt install ./${name}`;
  if (n.endsWith(".rpm")) return `sudo ${env}RMM_ENROLLMENT_TOKEN=${token} dnf install ./${name}`;
  if (n.endsWith(".tar.gz") || n.endsWith(".tgz"))
    return `tar xzf ${name} && cd */ && sudo ${env}RMM_ENROLLMENT_TOKEN=${token} ./install.sh`;
  return `sudo ${env}RMM_ENROLLMENT_TOKEN=${token} ./${name}`;
}

async function renderInstallers(host, token, abs, backendUrl, customUrl = "") {
  if (!host) return;
  let info;
  try {
    info = await api.listInstallers();
  } catch {
    host.textContent = tr("ac_no_installer_support");
    return;
  }

  const list = info.installers || [];
  const rows = list.map((p) => {
    const url = abs(`/enroll/${token}/installer/${encodeURIComponent(p.name)}`);
    const hint = installHint(p.name, token, backendUrl, customUrl);
    return `
      <div style="display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid var(--border)">
        <span style="font-size:16px">${p.icon || "📦"}</span>
        <div style="flex:1;min-width:0">
          <div style="color:var(--text)">${esc(p.label || p.name)}</div>
          <code style="font-size:11px">${esc(hint)}</code>
        </div>
        <span style="white-space:nowrap">${fmtSize(p.size || 0)}</span>
        <a class="action-btn" href="${esc(url)}">⬇ ${tr("ac_get")}</a>
      </div>`;
  }).join("");

  const buildable = Object.entries(info.can_build || {})
    .filter(([, v]) => v).map(([k]) => k);

  host.innerHTML = `
    ${list.length ? rows : `<p style="margin:0">${tr("ac_no_packages")}</p>`}
    <p style="margin:8px 0 0">
      ${tr("ac_buildable")}: <b>${buildable.length ? esc(buildable.join(", ")) : "—"}</b>
    </p>
    ${info.build_available ? `
      <button class="action-btn" id="ac-build" style="margin-top:8px">🔨 ${tr("ac_build_now")}</button>
      <pre id="ac-build-log" style="display:none;margin-top:8px;max-height:220px;overflow:auto;
           background:var(--panel-2);padding:8px;border-radius:6px;font-size:11px"></pre>` : ""}
  `;

  const btn = host.querySelector("#ac-build");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    const logEl = host.querySelector("#ac-build-log");
    btn.disabled = true;
    btn.textContent = "🔨 " + tr("ac_building");
    logEl.style.display = "block";
    logEl.textContent = tr("ac_build_running");
    try {
      const r = await api.buildInstallers("auto");
      logEl.textContent = r.log || tr("ac_no_output");
      // Rebuild the list fresh afterwards - the build log stays below it.
      await renderInstallers(host, token, abs, backendUrl, customUrl);
      const again = host.querySelector("#ac-build-log");
      if (again) { again.style.display = "block"; again.textContent = r.log || ""; }
    } catch (e) {
      logEl.textContent = e.message;
      btn.disabled = false;
      btn.textContent = "🔨 Build packages now";
    }
  });
}
