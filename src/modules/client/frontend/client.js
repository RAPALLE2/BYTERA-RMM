// client.js (Modul "client")
// --------------------------
// 1) Profile -> "Client app & devices": download (matching your own system)
//    and "My devices" (where is the app signed in with my account) with
//    rename/sign out. Signing out takes effect immediately.
// 2) Module settings: upload/delete installers, all devices (admins).
// Backend: client_routes.py (/api/client)

import { getToken } from "/js/app/api.js";
import { esc, uiConfirm, uiPrompt, modalFromHtml } from "/js/app/utils.js";
import { withBackground, resolveJob } from "/js/app/bgjobs.js";

async function creq(path, opts = {}) {
  const token = getToken() || "";
  const headers = { ...(token ? { Authorization: "Bearer " + token } : {}) };
  if (opts.body && !(opts.body instanceof FormData)) headers["Content-Type"] = "application/json";
  const res = await fetch(withBackground("/api/client" + path, opts.method), { ...opts, headers });   // Backend-Job, s. bgjobs.js
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { /* never mind */ }
    throw new Error(msg);
  }
  return (res.headers.get("content-type") || "").includes("json") ? resolveJob(await res.json()) : res;
}

const PLAT = {
  windows: { icon: "🪟", label: "Windows 10/11" },
  linux: { icon: "🐧", label: "Linux" },
  macos: { icon: "🍎", label: "macOS 11+" },
  android: { icon: "🤖", label: "Android" },
  ios: { icon: "📱", label: "iPhone / iPad" },
};
const fmtSize = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : b >= 1024 ? Math.round(b / 1024) + " KB" : b + " B");
const ago = (ms) => {
  const s = (Date.now() - ms) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
};
function myPlatform() {
  const ua = navigator.userAgent || "";
  if (/Android/i.test(ua)) return "android";
  if (/Windows/i.test(ua)) return "windows";
  if (/iPhone|iPad/i.test(ua) || (/Mac/i.test(ua) && navigator.maxTouchPoints > 1)) return "ios";
  if (/Mac/i.test(ua)) return "macos";
  if (/Linux|X11/i.test(ua)) return "linux";
  return null;
}


// ------------------------------------------------------------------ profile
async function distInfo() {
  const res = await fetch("/client-dist/info");
  if (!res.ok) throw new Error(res.statusText);
  return res.json();
}

const CMD_LABEL = {
  powershell: "Windows · PowerShell",
  cmd: "Windows · Command Prompt (CMD)",
  shell: "Linux, macOS · Terminal",
};

export async function renderProfileSection(host) {
  host.innerHTML = `<div style="color:var(--subtext);font-size:13px">Lade …</div>`;
  let info, devs;
  try {
    [info, devs] = await Promise.all([distInfo(), creq("/devices")]);
  } catch (e) {
    host.innerHTML = `<div style="color:var(--danger);font-size:13px">${esc(e.message)}</div>`;
    return;
  }
  const mine = myPlatform();
  const plats = Object.keys(PLAT);
  const byPlat = (p) => info.files.filter((f) => f.platform === p);
  host.innerHTML = `
    <p style="color:var(--subtext);font-size:13px;margin-top:0">
      The client app is the dashboard as an app of its own: the login stays saved, the relay appears as a drive
      in the file explorer, remote shell in its own window and remote screen via Remote Desktop/VNC.</p>
    <div style="font-weight:600;font-size:13px;margin:4px 0 6px">Install with a command</div>
    ${Object.entries(info.commands).filter(([k]) => k !== "shell" || byPlat("linux").length || byPlat("macos").length)
      .filter(([k]) => k === "shell" || byPlat("windows").some((f) => f.ext === ".exe")).map(([k, cmd]) => `
      <div style="margin-bottom:8px">
        <div style="font-size:11.5px;color:var(--subtext);margin-bottom:3px">${CMD_LABEL[k]}</div>
        <div style="display:flex;gap:6px;align-items:center">
          <code style="flex:1;min-width:0;overflow-x:auto;white-space:nowrap;background:var(--panel-2);border:1px solid var(--border);
                border-radius:6px;padding:6px 8px;font-size:12px">${esc(cmd)}</code>
          <button class="btn btn-sm" data-copy="${esc(cmd)}">Copy</button>
        </div>
      </div>`).join("") || `<div style="color:var(--subtext);font-size:12.5px">No packages on the server yet.</div>`}
    <div style="font-weight:600;font-size:13px;margin:14px 0 6px">As a file or package</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:8px;margin-bottom:16px">
      ${plats.map((p) => {
        const list = byPlat(p);
        return `<div style="border:1px solid ${p === mine ? "var(--accent)" : "var(--border)"};border-radius:8px;padding:10px;
                    display:flex;flex-direction:column;gap:6px">
          <div style="font-weight:600">${PLAT[p].icon} ${PLAT[p].label}${p === mine ? ` <span style="font-size:11px;color:var(--accent)">· your system</span>` : ""}</div>
          ${list.length ? list.map((f) => `
            <a class="${p === mine && f === list[0] ? "btn-primary" : "btn"} btn-sm" href="${esc(f.url)}" download
               title="${esc(f.name)} · ${fmtSize(f.size)}" style="justify-content:space-between">
              <span>⬇ ${esc(f.ext.replace(".", "").toUpperCase())} <span style="opacity:.7;font-weight:400">${f.arch ? (f.arch === "arm64" ? "Apple M" : "Intel") : esc(f.kind)}</span></span>
              <span style="opacity:.7;font-weight:400">${fmtSize(f.size)}</span></a>`).join("")
            : `<div style="font-size:11.5px;color:var(--subtext)">Not provided yet.</div>`}
          ${list[0]?.version ? `<div style="font-size:11px;color:var(--subtext)">Version ${esc(list[0].version)}</div>` : ""}
        </div>`;
      }).join("")}
    </div>
    <h4 style="margin:0 0 6px">My devices</h4>
    <div data-devs></div>`;
  host.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", () => {
    navigator.clipboard?.writeText(b.dataset.copy);
    window.notify?.("Command copied", "success");
  }));
  drawDevices(host.querySelector("[data-devs]"), devs.devices, () => renderProfileSection(host));
}

function drawDevices(box, list, reload) {
  box.innerHTML = list.length ? `
    <table class="data-table" style="width:100%">
      <thead><tr><th style="text-align:left">Device</th><th>System</th><th>App</th><th>Last active</th><th></th></tr></thead>
      <tbody>${list.map((d) => `
        <tr>
          <td>${PLAT[d.platform]?.icon || "💻"} <b>${esc(d.name)}</b>${d.current ? ` <span style="font-size:11px;color:var(--accent)">· this device</span>` : ""}
            ${d.username && list.some((x) => x.username !== d.username) ? `<div style="font-size:11px;color:var(--subtext)">${esc(d.username)}</div>` : ""}</td>
          <td style="font-size:12px;color:var(--subtext)">${esc(d.os || d.platform)}</td>
          <td style="font-size:12px;color:var(--subtext)">${esc(d.app_version || "")}</td>
          <td style="font-size:12px;color:var(--subtext);white-space:nowrap" title="${esc(d.last_ip || "")}">${ago(d.last_seen)}</td>
          <td style="text-align:right;white-space:nowrap">
            <button class="btn-tool" data-ren="${esc(d.id)}" title="Rename">✏️</button>
            <button class="btn btn-sm btn-danger" data-rm="${esc(d.id)}">Sign out</button></td>
        </tr>`).join("")}</tbody></table>`
    : `<div style="color:var(--subtext);font-size:13px">The client app is not signed in with your account on any device.</div>`;
  box.querySelectorAll("[data-ren]").forEach((b) => b.addEventListener("click", async () => {
    const d = list.find((x) => x.id === b.dataset.ren);
    const n = await uiPrompt("Rename device", { value: d.name });
    if (!n?.trim()) return;
    try { await creq(`/devices/${d.id}`, { method: "PATCH", body: JSON.stringify({ name: n.trim() }) }); reload(); }
    catch (e) { window.notify?.(e.message, "error"); }
  }));
  box.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", async () => {
    const d = list.find((x) => x.id === b.dataset.rm);
    if (!(await uiConfirm(`Sign out “${d.name}”?`, {
      description: d.current ? "This is this device – you will be signed out immediately." : "The app on this device is signed out immediately and has to sign in again.",
      okText: "Sign out", danger: true }))) return;
    try {
      await creq(`/devices/${d.id}`, { method: "DELETE" });
      window.notify?.("Device signed out", "success");
      if (d.current) location.reload(); else reload();
    } catch (e) { window.notify?.(e.message, "error"); }
  }));
}

// ------------------------------------------------------------------ module settings
export async function renderSettings(root) {
  root.innerHTML = `<div style="font-size:13px">
    <h3 style="margin-top:0">Installer</h3>
    <p style="color:var(--subtext)">Ready-made packages from <code>src/client/release</code> are included. Self-built ones (below,
      “Build packages”) and uploaded packages are stored in <code>backend/storage/client/</code> and take precedence.
      Users find everything under Profile → “Client app &amp; devices”.</p>
    <div style="display:flex;gap:8px;margin-bottom:8px"><button class="btn-primary btn-sm" data-up>⬆ Upload installer</button>
      <input type="file" data-file accept=".exe,.msi,.msix,.zip,.deb,.rpm,.xz,.gz,.tgz,.tar,.AppImage,.appimage,.apk,.aab,.flatpak" multiple hidden></div>
    <div data-inst></div>
    <h3>Build packages</h3>
    <div data-build style="color:var(--subtext)">Lade …</div>
    <h3>All devices</h3>
    <div data-all style="color:var(--subtext)">Lade …</div>
  </div>`;
  const drawInst = async () => {
    const box = root.querySelector("[data-inst]");
    try {
      const r = await creq("/downloads");
      box.innerHTML = r.downloads.length ? r.downloads.map((d) => `
        <div style="display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid var(--border)">
          <span>${PLAT[d.platform].icon}</span><span style="flex:1">${esc(d.name)}</span>
          <span style="color:var(--subtext);font-size:12px">${fmtSize(d.size)}</span>
          ${d.source === "upload" ? `<button class="btn btn-sm btn-danger" data-del="${esc(d.name)}">Delete</button>`
            : `<span style="font-size:11.5px;color:var(--subtext)">included</span>`}</div>`).join("")
        : `<div style="color:var(--subtext)">No installers provided yet.</div>`;
      box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
        if (!(await uiConfirm(`Delete “${b.dataset.del}”?`, { okText: "Delete", danger: true }))) return;
        await creq(`/installers/${encodeURIComponent(b.dataset.del)}`, { method: "DELETE" }); drawInst();
      }));
    } catch (e) { box.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; }
  };
  const fi = root.querySelector("[data-file]");
  root.querySelector("[data-up]").addEventListener("click", () => fi.click());
  fi.addEventListener("change", async () => {
    for (const f of fi.files) {
      const fd = new FormData(); fd.append("file", f);
      try { await creq("/installers", { method: "POST", body: fd }); window.notify?.(`${f.name} uploaded`, "success"); }
      catch (e) { window.notify?.(`${f.name}: ${e.message}`, "error"); }
    }
    fi.value = ""; drawInst();
  });
  drawInst();
  drawBuild(root.querySelector("[data-build]"), drawInst);
  const all = root.querySelector("[data-all]");
  try {
    const r = await creq("/admin/devices");
    drawDevices(all, r.devices, () => renderSettings(root));
  } catch (e) { all.textContent = e.message.includes("manage_users") ? "Only with the right “Manage users”." : e.message; }
}

// ------------------------------------------------------------------ rebuild packages
const FMT = {
  exe: "Windows .exe", zip: "Windows .zip", msi: "Windows .msi",
  deb: "Linux .deb", rpm: "Linux .rpm", pkg: "Arch .pkg.tar.xz", tar: "Linux .tar/.tar.gz", tgz: "Linux .tgz",
  apk: "Android .apk", app: "macOS .app (.zip)",
};
let buildTimer = null;

function envBox(env, b) {
  const fmtMB = (n) => (n ? ` · ${(n / 1048576).toFixed(0)} MB` : "");
  if (env.mode === "docker") {
    if (env.preparing) return `<div data-envlog-wrap style="margin-bottom:8px">
        <div>⏳ <b>Preparing the build environment</b> – Docker image <code>${esc(env.image)}</code> with all tools
          (Wine, Windows Python + PyInstaller, wixl, rpm, JDK, Android, macOS). This happens once when the module is enabled and
          takes a few minutes depending on the line.</div>
        <pre data-envlog style="background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:8px;max-height:200px;
             overflow:auto;font-size:11.5px;margin:6px 0 0">${esc((env.log || []).join("\n"))}</pre></div>`;
    if (env.ready) return `<p style="margin:0 0 8px">🐳 Build environment ready: <code>${esc(env.image)}</code>${fmtMB(env.size)} – all formats.
        <button class="btn btn-sm" data-prep="1" style="margin-left:6px">Prepare again</button></p>`;
    return `<div style="margin:0 0 8px">⚠ Build environment missing${env.error ? ` – last attempt: <span style="color:var(--danger)">${esc(env.error)}</span>` : ""}.
        <button class="btn-primary btn-sm" data-prep="0" style="margin-left:6px">Prepare build environment</button>
        ${env.log?.length ? `<pre style="background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:8px;max-height:160px;
             overflow:auto;font-size:11.5px;margin:6px 0 0">${esc(env.log.slice(-40).join("\n"))}</pre>` : ""}</div>`;
  }
  const why = env.docker && !env.socket
    ? "The RMM runs in Docker but without the Docker socket (in docker-compose.yml under “volumes”: <code>/var/run/docker.sock:/var/run/docker.sock</code>)."
    : "The RMM does not run in Docker.";
  if (env.mode === "native-windows" && env.preparing)
    return `<p style="margin:0 0 8px">⏳ Loading PyInstaller and WiX for the Windows packages …</p>`;
  return `<p style="font-size:12px;margin:0 0 8px">ℹ ${why} The build runs directly on the server with the available tools
      (✖ = not possible here). <b>All formats</b> are available in Docker mode: there the module loads a build image when it is enabled.
      ${env.mode === "native-windows" && env.error ? `<br><span style="color:var(--danger)">${esc(env.error)}</span>` : ""}</p>`;
}

async function drawBuild(box, onDone) {
  let b;
  try { b = await creq("/build"); } catch (e) { box.textContent = e.message; return; }
  if (!b.available) { box.innerHTML = `<div>The client source code (<code>src/client</code>) is missing on this server.</div>`; return; }
  if (b.running) return drawRunning(box, onDone);
  const t = b.tools || {};
  const env = b.env || {};
  const canBuild = Object.values(t).some(Boolean) && !env.preparing;
  box.innerHTML = `
    <p style="margin:0 0 8px">Rebuilds the client packages directly from the source code (<code>src/client</code>) – like the agent packages at the
      push of a button – and stores them in <code>backend/storage/client/</code>. Users get them right away under Profile → “Client app &amp; devices”,
      the apps via auto-update. Current version in the source code: <b>${esc(b.version || "?")}</b>.</p>
    ${envBox(env, b)}
    <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px">
      ${Object.entries(FMT).map(([k, l]) => `<span style="font-size:12px;padding:3px 8px;border-radius:12px;border:1px solid var(--border);
        color:${t[k] ? "var(--accent)" : "var(--subtext)"}">${t[k] ? "✔" : "✖"} ${l}</span>`).join("")}
    </div>
    ${b.result ? `<p style="font-size:12px;margin:0 0 8px">Last build (${esc(b.by || "")}${b.where ? ", " + esc(b.where) : ""}, ${b.finished ? new Date(b.finished * 1000).toLocaleString() : ""}):
      ${b.result.stopped ? "cancelled" : b.result.ok ? "successful" : "failed"} – ${b.result.built.length} package(s)
      ${b.result.failed.length ? `, errors: ${esc(b.result.failed.join("; "))}` : ""}</p>` : ""}
    <button class="btn-primary btn-sm" data-go ${canBuild ? "" : "disabled"}>🔨 Build client packages</button>`;
  box.querySelector("[data-go]").addEventListener("click", () => askVersion(box, b, onDone));
  box.querySelectorAll("[data-prep]").forEach((btn) => btn.addEventListener("click", async () => {
    if (btn.dataset.prep === "1" && !(await uiConfirm("Prepare the build environment again?", {
      description: "The build image is created again (downloads all tools again, a few minutes).", okText: "Prepare again" }))) return;
    try { await creq("/build/prepare", { method: "POST", body: JSON.stringify({ force: btn.dataset.prep === "1" }) }); }
    catch (e) { window.notify?.(e.message, "error"); }
    drawBuild(box, onDone);
  }));
  // Refresh regularly during the preparation (log + end)
  clearInterval(buildTimer);
  if (env.preparing) {
    buildTimer = setInterval(async () => {
      if (!box.isConnected) { clearInterval(buildTimer); return; }
      let nb;
      try { nb = await creq("/build"); } catch { return; }
      const pre = box.querySelector("[data-envlog]");
      if (nb.env?.preparing && pre) {
        const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
        pre.textContent = (nb.env.log || []).join("\n");
        if (atEnd) pre.scrollTop = pre.scrollHeight;
        return;
      }
      clearInterval(buildTimer);
      if (nb.env && !nb.env.preparing)
        window.notify?.(nb.env.ready || nb.env.mode !== "docker" ? "Build environment ready" : "Build environment failed",
                        nb.env.ready || nb.env.mode !== "docker" ? "success" : "error", 6000);
      drawBuild(box, onDone);
    }, 2000);
    const pre = box.querySelector("[data-envlog]");
    if (pre) pre.scrollTop = pre.scrollHeight;
  }
}

function askVersion(box, b, onDone) {
  const ov = modalFromHtml(`<b style="font-size:15px">Build client packages</b>
      <p style="color:var(--subtext);margin:6px 0 12px">Which version should the new packages get?</p>
      <label style="display:flex;gap:8px;align-items:flex-start;margin-bottom:10px;cursor:pointer">
        <input type="radio" name="bv" value="replace" checked style="margin-top:2px">
        <span><b>Keep version ${esc(b.version)}</b><br><span style="color:var(--subtext)">The existing ${esc(b.version)} packages
          are replaced. Already installed apps do NOT update automatically (same version number).</span></span></label>
      <label style="display:flex;gap:8px;align-items:flex-start;margin-bottom:12px;cursor:pointer">
        <input type="radio" name="bv" value="new" style="margin-top:2px">
        <span><b>New version</b> <input class="input-sm" data-ver value="${esc(b.suggested)}" style="width:90px;margin-left:4px"><br>
          <span style="color:var(--subtext)">Older packages are removed; installed apps get the update automatically.</span></span></label>
      <div style="display:flex;gap:8px;justify-content:flex-end"><button class="btn" data-x>Cancel</button>
        <button class="btn-primary" data-ok>Build</button></div>`, { width: 460 });
  ov.querySelector("[data-ver]").addEventListener("focus", () => { ov.querySelector('input[value="new"]').checked = true; });
  ov.querySelector("[data-x]").addEventListener("click", () => ov.remove());
  ov.querySelector("[data-ok]").addEventListener("click", async () => {
    const mode = ov.querySelector('input[name="bv"]:checked').value;
    try {
      await creq("/build", { method: "POST", body: JSON.stringify({ mode, version: ov.querySelector("[data-ver]").value.trim() }) });
      ov.remove();
      drawRunning(box, onDone);
    } catch (e) { window.notify?.(e.message, "error"); }
  });
}

function drawRunning(box, onDone) {
  box.innerHTML = `<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
      <span data-st style="flex:1">⏳ Building packages …</span>
      <button class="btn btn-sm btn-danger" data-stop>■ Stop</button></div>
    <pre data-log style="background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:8px;max-height:260px;
         overflow:auto;font-size:11.5px;margin:0"></pre>`;
  const log = box.querySelector("[data-log]");
  box.querySelector("[data-stop]").addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    try { await creq("/build/stop", { method: "POST" }); } catch (err) { window.notify?.(err.message, "error"); }
  });
  clearInterval(buildTimer);
  const tick = async () => {
    if (!box.isConnected) { clearInterval(buildTimer); return; }
    let b;
    try { b = await creq("/build"); } catch { return; }
    log.textContent = (b.log || []).join("\n");
    log.scrollTop = log.scrollHeight;
    box.querySelector("[data-st]").textContent = `⏳ Building version ${b.building_version || ""} …`;
    if (!b.running) {
      clearInterval(buildTimer);
      const r = b.result || {};
      window.notify?.(r.stopped ? "Build cancelled" : r.ok ? `${r.built.length} package(s) rebuilt` : "Build failed",
                      r.ok ? "success" : "error", 6000);
      onDone?.();
      drawBuild(box, onDone);
    }
  };
  buildTimer = setInterval(tick, 1500);
  tick();
}
