// settings.js (module "vpn") - addition in the "Settings" tab of the module app:
//   * download the host setup script (Linux host/VM, Proxmox CT, Docker host)
//   * install tools on a host (wireguard-tools, iptables, iproute2, possibly wireguard-go)
//   * connection test: check host + endpoint IP + UDP port with a real WireGuard handshake -
//     even BEFORE a tunnel exists (then the backend briefly creates a test tunnel).
import { getToken } from "/js/app/api.js";
import { withBackground, resolveJob } from "/js/app/bgjobs.js";
import { esc } from "/js/app/utils.js";

async function vq(path, opts = {}) {
  const res = await fetch(withBackground("/api/vpn" + path, opts.method), {   // Backend-Job, s. bgjobs.js
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (getToken() || "") },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (opts.raw) { if (!res.ok) throw new Error(`Error ${res.status}`); return res; }
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.detail || `Error ${res.status}`);
  return resolveJob(d);
}

const box = (title, inner) => `<div style="border:1px solid var(--border);border-radius:10px;padding:12px 14px;margin-bottom:14px">
  <b style="display:block;margin-bottom:8px;font-size:14px">${title}</b>${inner}</div>`;

export async function renderSettings(holder) {
  holder.innerHTML = box("🧰 Host-Einrichtungsskript", `
      <p style="margin:0 0 8px;color:var(--subtext);font-size:12.5px">Prepares a machine as a VPN host (run as root):</p>
      <table class="data-table" style="width:100%;font-size:12.5px;margin-bottom:10px"><tbody>
        <tr><td style="white-space:nowrap"><code>sh vpn-host-setup.sh</code></td><td>in the host/CT/VM: packages (wireguard-tools, iptables, iproute2, possibly wireguard-go), permanent IP forwarding, show the public IP</td></tr>
        <tr><td style="white-space:nowrap"><code>sh vpn-host-setup.sh --pve-ct 105</code></td><td>on the Proxmox host: load the WireGuard/TUN module and pass <code>/dev/net/tun</code> through to CT 105, then <code>pct reboot 105</code></td></tr>
        <tr><td style="white-space:nowrap"><code>sh vpn-host-setup.sh --docker</code></td><td>on the Docker host, if the backend is the VPN host</td></tr>
        <tr><td style="white-space:nowrap"><code>sh vpn-host-setup.sh --check</code></td><td>check only</td></tr></tbody></table>
      <button class="btn btn-sm" data-script>⬇ vpn-host-setup.sh download</button>`)
    + box("📡 Connection test (endpoint IP and UDP port)", `
      <div style="display:grid;grid-template-columns:150px 1fr;gap:8px 12px;align-items:center;max-width:760px">
        <label>VPN-Host</label><div style="display:flex;gap:8px;flex-wrap:wrap"><select data-host style="flex:1;min-width:220px"><option>loading …</option></select>
          <button class="btn btn-sm" data-tools title="install missing tools on this host">🔧 Install tools</button></div>
        <label>Endpoint (IP/name)</label><input data-ep placeholder="public IP or DynDNS name">
        <label>UDP-Port</label><input data-port type="number" min="1" max="65535" style="width:120px">
        <label>Tester</label><select data-via><option value="">–</option></select>
      </div>
      <div data-epwarn style="margin-top:8px"></div>
      <div style="font-size:11.5px;color:var(--subtext);margin:8px 0">The tester (an agent/a node or the backend) performs a real WireGuard handshake with the endpoint.
        If a tunnel of the host already runs on this port, it is used – otherwise a test tunnel is created briefly and removed again.
        Only meaningful if the tester sits <b>outside</b> the host network.</div>
      <button class="btn btn-primary btn-sm" data-test>▶ Test connection</button>
      <div data-res style="margin-top:10px"></div>`);
  const $ = (s) => holder.querySelector(s);

  $("[data-script]").onclick = async () => {
    try {
      const res = await vq("/setup-script", { raw: true });
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement("a"), { href: url, download: "vpn-host-setup.sh" });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) { window.notify?.(e.message, "error"); }
  };

  let hosts = [];
  try { hosts = (await vq("/hosts")).hosts; }
  catch (e) { $("[data-host]").innerHTML = `<option>${esc(e.message)}</option>`; return; }
  $("[data-host]").innerHTML = hosts.length ? hosts.map((h) => `<option value="${esc(h.id)}">${h.id === "backend" ? "🗄" : "🖧"} ${esc(h.name)}${h.available ? "" : ` (${esc(h.hint)})`}</option>`).join("")
    : `<option value="">no host available (enable the node module “vpn”)</option>`;

  const loadDefaults = async () => {
    const host = $("[data-host]").value;
    if (!host) return;
    try {
      const d = await vq(`/probe/defaults?host=${encodeURIComponent(host)}&port=${Number($("[data-port]").value) || 0}`);
      $("[data-ep]").value = (d.endpoint || "").replace(/:\d+$/, "");
      if (!$("[data-port]").value) $("[data-port]").value = d.port;
      $("[data-via]").innerHTML = d.testers.length ? d.testers.map((x) => `<option value="${esc(x.id)}">${x.id === "backend" ? "🗄" : "🖥"} ${esc(x.name)}${x.same_net ? " (same network as the host – not very meaningful)" : ""}</option>`).join("")
        : `<option value="">no tester online</option>`;
      $("[data-epwarn]").innerHTML = (d.warnings || []).map((w) => `<div style="font-size:12px;color:#f5a524">⚠ ${esc(w)}</div>`).join("");
    } catch (e) { $("[data-epwarn]").innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
  };
  $("[data-host]").onchange = () => { $("[data-port]").value = ""; loadDefaults(); };
  await loadDefaults();

  $("[data-tools]").onclick = async () => {
    const b = $("[data-tools]"); b.disabled = true; b.textContent = "⏳ installing …";
    try {
      const r = await vq(`/hosts/${encodeURIComponent($("[data-host]").value)}/tools`, { method: "POST" });
      const miss = Object.entries(r.tools || {}).filter(([, v]) => !v).map(([k]) => k);
      window.notify?.(!miss.length && r.ok !== false ? "Tools present" : `Still missing: ${miss.join(", ") || r.error || r.hint} – use the setup script if needed`,
        !miss.length && r.ok !== false ? "success" : "warn", 10000);
    } catch (e) { window.notify?.(e.message, "error", 8000); }
    b.disabled = false; b.textContent = "🔧 Install tools";
  };

  $("[data-test]").onclick = async () => {
    const via = $("[data-via]").value, res = $("[data-res]");
    if (!via) { res.innerHTML = `<span style="color:var(--danger)">No tester chosen.</span>`; return; }
    $("[data-test]").disabled = true;
    res.innerHTML = `<span style="color:var(--subtext)">⏳ Test running (up to 30 s) …</span>`;
    try {
      const r = await vq("/probe", { method: "POST", body: { host: $("[data-host]").value, endpoint: $("[data-ep]").value.trim(),
        port: Number($("[data-port]").value) || 0, via } });
      res.innerHTML = `<div style="border:1px solid ${r.ok ? "#3ecf8e" : "var(--danger)"};border-radius:8px;padding:8px 12px">
        <b style="color:${r.ok ? "#3ecf8e" : "var(--danger)"}">${r.ok ? "✔ Reachable" : "✘ Not reachable"}</b> – ${esc(r.detail || "")}
        ${r.used_tunnel ? `<div style="font-size:11.5px;color:var(--subtext)">checked via the running tunnel “${esc(r.used_tunnel)}”</div>` : ""}
        ${(r.steps || []).length ? `<div style="font-size:11.5px;color:var(--subtext);margin-top:4px">${r.steps.map(esc).join(" → ")}</div>` : ""}
        ${[...(r.endpoint_warnings || []), ...(r.host_warnings || [])].map((w) => `<div style="font-size:12px;color:#f5a524;margin-top:4px">⚠ ${esc(w)}</div>`).join("")}</div>`;
    } catch (e) { res.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
    $("[data-test]").disabled = false;
  };
}
