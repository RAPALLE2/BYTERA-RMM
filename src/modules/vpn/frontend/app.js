// app.js (module "vpn") - manage WireGuard tunnels
// --------------------------------------------------
// Views INSIDE the window (no popups): list -> new tunnel -> details.
// Backend: /api/vpn/* (vpn_routes.py). Host = backend or a node with an active node module "vpn".
import { getToken } from "/js/app/api.js";
import { withBackground, resolveJob } from "/js/app/bgjobs.js";
import { esc, uiConfirm } from "/js/app/utils.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { getModuleApi } from "/js/app/modules.js";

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

const DUR = [[1, "1 hour"], [4, "4 hours"], [8, "8 hours"], [24, "1 day"], [72, "3 days"], [168, "7 days"], [720, "30 days"]];
const KIND = { user: "👤 User", agent: "🖥 Agent", backend: "🗄 Backend" };
const fmtExp = (ts) => {
  if (!ts) return "unlimited";
  const s = ts - Date.now() / 1000;
  if (s <= 0) return "expired";
  if (s < 3600) return `${Math.ceil(s / 60)} min left`;
  if (s < 172800) return `${Math.round(s / 3600)} h left`;
  return `${Math.round(s / 86400)} days left`;
};
const bytes = (n) => n > 1e9 ? (n / 1e9).toFixed(1) + " GB" : n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : n > 1e3 ? Math.round(n / 1e3) + " kB" : (n || 0) + " B";

// File name: <name>_<dd-mm-yy>_<HH-MM>_<run time>.conf, e.g. test_29-12-26_13-04_4h.conf
// (creation time in the browser's time zone; "unlimited" without an end).
function durText(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))}m`;
  if (sec < 86400) { const m = Math.round(sec / 60), h = Math.floor(m / 60), r = m % 60; return r ? `${h}h${r}m` : `${h}h`; }
  const hh = Math.round(sec / 3600), d = Math.floor(hh / 24), r = hh % 24; return r ? `${d}d${r}h` : `${d}d`;
}
export function confFileName(t, p) {
  const um = { ä: "ae", ö: "oe", ü: "ue", Ä: "Ae", Ö: "Oe", Ü: "Ue", ß: "ss" };
  const name = (String(t?.name || `tunnel-${t?.id || ""}`).replace(/[äöüÄÖÜß]/g, (c) => um[c]).replace(/[^A-Za-z0-9_.+=-]+/g, "-").replace(/^-+|-+$/g, "") || "tunnel").slice(0, 40);
  const created = p?.added || t?.created || Date.now() / 1000;
  const expires = p?.expires || t?.expires || 0;
  const d = new Date(created * 1000), z = (n) => String(n).padStart(2, "0");
  const stamp = `${z(d.getDate())}-${z(d.getMonth() + 1)}-${String(d.getFullYear()).slice(-2)}_${z(d.getHours())}-${z(d.getMinutes())}`;
  return `${name}_${stamp}_${expires ? durText(expires - created) : "unlimited"}.conf`;
}

async function download(tid, pid, fileName) {
  const res = await vq(`/tunnels/${tid}/peers/${pid}/config`, { raw: true });
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: fileName });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function downloadScript() {
  try {
    const res = await vq("/setup-script", { raw: true });
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: "vpn-host-setup.sh" });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    window.notify?.("On the host as root: sh vpn-host-setup.sh  ·  Proxmox host for a CT: sh vpn-host-setup.sh --pve-ct <CTID>  ·  Docker host: --docker", "info", 15000);
  } catch (e) { window.notify?.(e.message, "error"); }
}

export function renderVpn(body, win) {
  body.innerHTML = `<div data-root style="height:100%;overflow:auto;box-sizing:border-box;padding:16px 20px 22px;font-size:13px"></div>`;
  const root = body.querySelector("[data-root]");
  let timer = null;
  const stop = () => { clearInterval(timer); timer = null; };
  if (win?.key) registerCleanup(win.key, stop);

  // ------------------------------------------------------------ list
  async function list() {
    stop();
    root.innerHTML = "Lade …";
    let d;
    try { d = await vq("/tunnels"); } catch (e) { root.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; return; }
    root.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px">
        <h2 style="margin:0;flex:1;font-size:20px">🛡️ VPN-Tunnel</h2>
        ${d.can_create ? `<button class="btn" data-script title="Script for a Linux host, Proxmox CT or Docker host">⬇ Host setup script</button>
          <button class="btn btn-primary" data-new>＋ New tunnel</button>` : ""}
      </div>
      <p style="color:var(--subtext);margin:0 0 14px">WireGuard tunnels with users, agents, nodes and the backend. The host is the backend or a node.
        Download your own configuration here (or to the phone via QR code) – the client app sets tunnels up automatically and removes them when they expire.</p>
      ${d.tunnels.length ? d.tunnels.map((t) => `
        <div data-open="${esc(t.id)}" style="border:1px solid var(--border);border-radius:10px;padding:12px 14px;margin-bottom:8px;cursor:pointer;background:var(--panel-2);opacity:${t.state === "expired" ? .6 : 1}">
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <b style="font-size:14px;flex:1">${esc(t.name)}</b>
            <span style="font-size:12px;color:${t.state === "active" ? "#3ecf8e" : t.state === "error" ? "var(--danger)" : "var(--subtext)"}">${{ active: "active", error: "error", expired: "ended", pending: "being set up" }[t.state] || t.state}</span>
            <span style="font-size:12px;color:var(--subtext)">${t.state === "expired" ? "" : fmtExp(t.expires)}</span>
          </div>
          <div style="font-size:12px;color:var(--subtext);margin-top:3px">Host: ${esc(t.host_name)} · ${t.mode === "real" ? `real network ${esc(t.lan?.cidr || "")} (${t.ip_mode === "own" ? "own IPs" : "IP of the host"})` : `virtual network ${esc(t.subnet)}`}
            · ${t.peers.length} participants${t.can_manage ? "" : " (you are a participant)"}${t.error ? ` · <span style="color:var(--danger)">${esc(t.error)}</span>` : ""}
            ${(t.warnings || []).length && t.state === "active" ? ` · <span style="color:#f5a524">⚠ ${t.warnings.length} hint(s)</span>` : ""}</div>
        </div>`).join("") : `<div style="color:var(--subtext)">No tunnels yet.</div>`}`;
    root.querySelector("[data-new]")?.addEventListener("click", () => create(d));
    root.querySelector("[data-script]")?.addEventListener("click", downloadScript);
    root.querySelectorAll("[data-open]").forEach((el) => el.addEventListener("click", () => detail(el.dataset.open)));
    const linksBox = document.createElement("div");
    root.appendChild(linksBox);
    agentLinks(linksBox);
  }

  // ------------------------------------------------------------ Backend <-> Agent (browser access)
  // No WireGuard needed: the backend opens TCP connections through the agent's
  // existing connection (the agent resolves internal names). Used by the
  // server browser ("Web Browser" module) to open internal pages directly.
  async function agentLinks(box) {
    let d;
    try { d = await vq("/agent-links"); } catch (e) { box.innerHTML = ""; return; }
    const modeTxt = (l) => l.mode === "all" ? "all traffic via the agent"
      : `${(l.networks || []).join(", ") || "no networks"}${(l.domains || []).length ? " · " + l.domains.join(" ") : ""}`;
    box.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;margin:22px 0 6px">
        <h2 style="margin:0;flex:1;font-size:17px">🔗 Backend ↔ Agent (browser access)</h2>
        ${d.may_create ? `<button class="btn btn-primary btn-sm" data-al-new>＋ New agent link</button>` : ""}
      </div>
      <p style="color:var(--subtext);margin:0 0 12px">Lets the server browser open internal pages in the network of an agent
        (e.g. a NAS, a router or Proxmox at a customer site) – without WireGuard on the server. Only the listed networks and
        internal names go through the agent (split tunnel); everything else stays direct. Choose the network in the browser
        via the network button in the address bar.</p>
      ${d.links.length ? d.links.map((l) => `
        <div style="border:1px solid var(--border);border-radius:10px;padding:10px 14px;margin-bottom:8px;background:var(--panel-2);opacity:${l.expires && l.expires * 1000 < Date.now() ? .55 : 1}">
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <b style="font-size:14px;flex:1">${esc(l.name)}</b>
            <span style="font-size:12px;color:${l.online ? "#3ecf8e" : "var(--subtext)"}">${l.online ? "● agent online" : "○ agent offline"}</span>
            <span style="font-size:12px;color:var(--subtext)">${l.expires ? (l.expires * 1000 < Date.now() ? "expired" : "until " + new Date(l.expires * 1000).toLocaleString()) : "unlimited"}</span>
            <button class="btn btn-sm" data-al-test="${esc(l.id)}">Test</button>
            ${l.may_manage ? `<button class="btn btn-sm" data-al-edit="${esc(l.id)}">Edit</button>
              <button class="btn btn-sm btn-danger" data-al-del="${esc(l.id)}">Delete</button>` : ""}
          </div>
          <div style="font-size:12px;color:var(--subtext);margin-top:3px">🖥 ${esc(l.client_name)} · ${esc(modeTxt(l))}${l.shared ? " · shared with everyone allowed to use VPN on this agent" : ""} · by ${esc(l.created_by || "?")}</div>
          <div data-al-out="${esc(l.id)}"></div>
        </div>`).join("") : `<div style="color:var(--subtext)">No agent links yet.</div>`}`;
    box.querySelector("[data-al-new]")?.addEventListener("click", () => agentLinkForm(d, null));
    box.querySelectorAll("[data-al-edit]").forEach((b) => b.onclick = () => agentLinkForm(d, d.links.find((l) => l.id === b.dataset.alEdit)));
    box.querySelectorAll("[data-al-del]").forEach((b) => b.onclick = async () => {
      if (!(await uiConfirm("Delete this agent link?", { okText: "Delete", danger: true }))) return;
      try { await vq(`/agent-links/${b.dataset.alDel}`, { method: "DELETE" }); } catch (e) { window.notify?.(e.message, "error"); }
      agentLinks(box);
    });
    box.querySelectorAll("[data-al-test]").forEach((b) => b.onclick = () => {
      const out = box.querySelector(`[data-al-out="${b.dataset.alTest}"]`);
      out.innerHTML = `<div style="display:flex;gap:6px;align-items:center;margin-top:8px;flex-wrap:wrap">
        <input data-th placeholder="host or IP in the agent's network" style="flex:1;min-width:200px"><input data-tp value="80" style="width:70px">
        <button class="btn btn-sm btn-primary" data-tgo>Connect</button><span data-tres></span></div>`;
      out.querySelector("[data-tgo]").onclick = async () => {
        const res = out.querySelector("[data-tres]"); res.textContent = "…";
        try {
          const r = await vq(`/agent-links/${b.dataset.alTest}/test`, { method: "POST",
            body: { host: out.querySelector("[data-th]").value, port: Number(out.querySelector("[data-tp]").value || 80) } });
          res.innerHTML = r.ok ? `<span style="color:#3ecf8e">✔ reachable via agent (${r.ms} ms)</span>${r.route === "direct" ? ` <span style="color:#f5a524">– note: the browser would load this host DIRECTLY (not in the link's networks)</span>` : ""}`
            : `<span style="color:var(--danger)">✘ ${esc(r.error)}</span>`;
        } catch (e) { res.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
      };
    });
  }

  async function agentLinkForm(meta, link) {
    stop();
    root.innerHTML = "Loading …";
    let cand = { agents: [] };
    if (!link) {
      try { cand = await vq("/agent-links/candidates"); }
      catch (e) { root.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; return; }
    }
    const durs = DUR.filter(([h]) => meta.unlimited || h <= meta.max_hours);
    const hoursLabel = { 1: "1 hour", 4: "4 hours", 8: "8 hours", 24: "1 day", 72: "3 days", 168: "7 days", 720: "30 days" };
    root.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px"><button class="btn btn-sm" data-back>← Back</button>
        <h2 style="margin:0;font-size:18px">${link ? "Edit agent link" : "New agent link"}</h2></div>
      <div style="display:grid;grid-template-columns:170px 1fr;gap:9px 12px;align-items:center;max-width:820px">
        <label>Agent</label>${link ? `<div>🖥 ${esc(link.client_name)}</div>` : `<select data-f="agent">${cand.agents.map((a) =>
          `<option value="${esc(a.id)}">${a.online ? "●" : "○"} ${esc(a.name)}${a.online ? "" : " (offline)"}</option>`).join("")}</select>`}
        <label>Name</label><input data-f="name" placeholder="e.g. Office Vienna" value="${esc(link?.name || "")}">
        <label>Route</label><div style="display:flex;gap:14px;flex-wrap:wrap">
          <label style="display:flex;gap:6px;align-items:center"><input type="radio" name="alm" value="split" ${link?.mode !== "all" ? "checked" : ""}> Only internal networks (split tunnel)</label>
          <label style="display:flex;gap:6px;align-items:center"><input type="radio" name="alm" value="all" ${link?.mode === "all" ? "checked" : ""}> All traffic via the agent</label></div>
        <label>Networks</label><input data-f="nets" placeholder="192.168.1.0/24, 10.0.0.0/8" value="${esc((link?.networks || []).join(", "))}">
        <label>Internal names</label><input data-f="doms" value="${esc((link?.domains || meta.default_domains || []).join(" "))}" placeholder=".local .lan .fritz.box">
        <label>Runtime</label><select data-f="hours">${link ? `<option value="">unchanged</option>` : ""}${durs.map(([h]) =>
          `<option value="${h}" ${!link && h === 24 ? "selected" : ""}>${hoursLabel[h] || h + " h"}</option>`).join("")}${meta.unlimited ? `<option value="0">unlimited</option>` : ""}</select>
        <label>Shared</label><label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-f="shared" ${link?.shared ? "checked" : ""}>
          Everyone allowed to use VPN on this agent may use the link</label>
      </div>
      <p style="color:var(--subtext);max-width:820px;margin-top:10px">Names without a dot (e.g. <code>nas</code>) always go through the agent.
        Networks are suggested from the agent's network interfaces.</p>
      <div style="display:flex;gap:8px;justify-content:flex-end;max-width:820px;margin-top:10px"><button class="btn" data-back2>Cancel</button>
        <button class="btn btn-primary" data-ok>${link ? "Save" : "Create link"}</button></div>
      <div data-msg style="margin-top:8px;max-width:820px"></div>`;
    const $ = (q) => root.querySelector(q);
    const fillNets = () => {
      const a = cand.agents.find((x) => x.id === $('[data-f="agent"]')?.value);
      if (a && !$('[data-f="nets"]').dataset.touched) $('[data-f="nets"]').value = (a.networks || []).join(", ");
      if (a && !$('[data-f="name"]').dataset.touched) $('[data-f="name"]').value = `Network of ${a.name}`;
    };
    $('[data-f="nets"]').addEventListener("input", (e) => { e.target.dataset.touched = "1"; });
    $('[data-f="name"]').addEventListener("input", (e) => { e.target.dataset.touched = "1"; });
    $('[data-f="agent"]')?.addEventListener("change", fillNets);
    if (!link) { if (!cand.agents.length) $("[data-msg]").innerHTML = `<span style="color:var(--danger)">No agent with VPN permission available.</span>`; fillNets(); }
    $("[data-back]").onclick = list; $("[data-back2]").onclick = list;
    $("[data-ok]").onclick = async () => {
      const split = (v) => v.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
      const h = $('[data-f="hours"]').value;
      const body = { name: $('[data-f="name"]').value.trim(), networks: split($('[data-f="nets"]').value),
        domains: split($('[data-f="doms"]').value), mode: root.querySelector('input[name="alm"]:checked').value,
        shared: $('[data-f="shared"]').checked, hours: h === "" ? null : Number(h) };
      try {
        if (link) await vq(`/agent-links/${link.id}`, { method: "PUT", body });
        else await vq("/agent-links", { method: "POST", body: { ...body, client_id: $('[data-f="agent"]').value } });
        list();
      } catch (e) { $("[data-msg]").innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
    };
  }

  // ------------------------------------------------------------ new tunnel
  async function create(meta) {
    stop();
    root.innerHTML = "Lade …";
    let hosts, cand;
    try { [hosts, cand] = await Promise.all([vq("/hosts"), vq("/candidates")]); }
    catch (e) { root.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; return; }
    const durs = DUR.filter(([h]) => meta.unlimited || h <= meta.max_hours);
    root.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px"><button class="btn btn-sm" data-back>← Back</button><h2 style="margin:0;font-size:18px">New tunnel</h2></div>
      <div style="display:grid;grid-template-columns:170px 1fr;gap:9px 12px;align-items:center;max-width:820px">
        <label>Name</label><input data-f="name" placeholder="e.g. maintenance customer north">
        <label>Host</label><select data-f="host">${hosts.hosts.map((h) => `<option value="${esc(h.id)}" ${h.available ? "" : "disabled"} data-ip="${esc(h.ip || "")}">${h.id === "backend" ? "🗄" : "🖧"} ${esc(h.name)}${h.available ? "" : ` (${esc(h.hint)})`}</option>`).join("")}</select>
        <label>Endpoint (public)</label><input data-f="endpoint" placeholder="empty = automatic (address of the host:port)">
        <label>Network</label><div style="display:flex;gap:14px;flex-wrap:wrap">
          <label style="display:flex;gap:6px;align-items:center"><input type="radio" name="vm" value="virtual" checked> Virtual network</label>
          <label style="display:flex;gap:6px;align-items:center"><input type="radio" name="vm" value="real"> Real network of the host</label></div>
        <label data-virt>Virtual network</label><input data-virt data-f="subnet" placeholder="empty = automatic (e.g. 10.77.3.0/24)">
        <label data-real>Interface / network</label><div data-real style="display:flex;gap:8px"><input data-f="iface" placeholder="eth0" style="width:110px"><input data-f="cidr" placeholder="192.168.1.0/24" style="flex:1"></div>
        <label data-real>Addresses</label><div data-real style="display:flex;gap:14px;flex-wrap:wrap">
          <label style="display:flex;gap:6px;align-items:center"><input type="radio" name="im" value="nat" checked> All with the IP of the host (NAT)</label>
          <label style="display:flex;gap:6px;align-items:center"><input type="radio" name="im" value="own"> Each its own IP in the network</label></div>
        <label data-own>IP range</label><div data-own style="display:flex;gap:8px;align-items:center"><input data-f="pool_start" placeholder="192.168.1.200" style="flex:1"> to <input data-f="pool_end" placeholder="192.168.1.220" style="flex:1"></div>
        <label>DNS (optional)</label><input data-f="dns" placeholder="e.g. 192.168.1.1">
        <label>Run time</label><select data-f="hours">${durs.map(([h, l]) => `<option value="${h}" ${h === 8 ? "selected" : ""}>${l}</option>`).join("")}${meta.unlimited ? `<option value="0">unlimited</option>` : ""}</select>
        <label>Client-App</label><label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-f="auto" checked> Set up user tunnels automatically, connect them and delete them on expiry</label>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:16px;max-width:820px">
        <div><b>Users</b><input data-filter-u placeholder="filter" style="width:100%;margin:6px 0;box-sizing:border-box">
          <div data-users style="max-height:220px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 8px"></div></div>
        <div><b>Agents &amp; Nodes</b><input data-filter-a placeholder="filter" style="width:100%;margin:6px 0;box-sizing:border-box">
          <div data-agents style="max-height:220px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:6px 8px"></div>
          ${cand.backend ? `<label style="display:flex;gap:6px;align-items:center;margin-top:8px"><input type="checkbox" data-f="backend"> 🗄 Backend as participant (if a node is the host)</label>` : ""}</div>
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end;max-width:820px;margin-top:16px"><button class="btn" data-back2>Cancel</button><button class="btn btn-primary" data-ok>Create tunnel</button></div>
      <div data-msg style="margin-top:8px;max-width:820px"></div>`;
    const $ = (s) => root.querySelector(s);
    const sel = { u: new Set(), a: new Set() };
    const drawList = (box, items, set, f, icon) => {
      box.innerHTML = items.filter((x) => set.has(x.id) || !f || x.name.toLowerCase().includes(f)).map((x) =>
        `<label style="display:flex;gap:6px;align-items:center;padding:2px 0"><input type="checkbox" value="${esc(x.id)}" ${set.has(x.id) ? "checked" : ""}> ${icon(x)} ${esc(x.name)}</label>`).join("")
        || `<span style="color:var(--subtext)">none</span>`;
      box.querySelectorAll("input").forEach((c) => c.addEventListener("change", () => c.checked ? set.add(c.value) : set.delete(c.value)));
    };
    const du = () => drawList($("[data-users]"), cand.users, sel.u, $("[data-filter-u]").value.toLowerCase(), () => "👤");
    const da = () => drawList($("[data-agents]"), cand.agents, sel.a, $("[data-filter-a]").value.toLowerCase(), (x) => x.node ? "🖧" : "🖥");
    $("[data-filter-u]").addEventListener("input", du); $("[data-filter-a]").addEventListener("input", da); du(); da();
    const vis = () => {
      const real = root.querySelector('input[name="vm"]:checked').value === "real";
      const own = root.querySelector('input[name="im"]:checked').value === "own";
      root.querySelectorAll("[data-virt]").forEach((e) => e.style.display = real ? "none" : "");
      root.querySelectorAll("[data-real]").forEach((e) => e.style.display = real ? "" : "none");
      root.querySelectorAll("[data-own]").forEach((e) => e.style.display = real && own ? "" : "none");
    };
    root.querySelectorAll('input[name="vm"],input[name="im"]').forEach((r) => r.addEventListener("change", vis)); vis();
    $("[data-back]").onclick = list; $("[data-back2]").onclick = list;
    $("[data-ok]").onclick = async () => {
      const v = (k) => ($(`[data-f="${k}"]`)?.value || "").trim();
      const payload = {
        name: v("name"), host: v("host"), endpoint: v("endpoint"),
        mode: root.querySelector('input[name="vm"]:checked').value, ip_mode: root.querySelector('input[name="im"]:checked').value,
        subnet: v("subnet"), lan: { iface: v("iface"), cidr: v("cidr"), pool_start: v("pool_start"), pool_end: v("pool_end") },
        dns: v("dns"), hours: Number(v("hours")), auto: $('[data-f="auto"]').checked,
        members: { users: [...sel.u], agents: [...sel.a], backend: !!$('[data-f="backend"]')?.checked },
      };
      $("[data-ok]").disabled = true; $("[data-msg]").textContent = "⏳ Setting up the tunnel …";
      try {
        const r = await vq("/tunnels", { method: "POST", body: payload });
        if (!r.ok) window.notify?.(`Tunnel created, the host reports: ${r.error}`, "warn", 12000);
        else if ((r.tunnel.warnings || []).length) window.notify?.("Tunnel active – with hints (see details)", "warn", 8000);
        else window.notify?.("Tunnel active", "success", 3000);
        detail(r.tunnel.id);
      } catch (e) { $("[data-msg]").innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; $("[data-ok]").disabled = false; }
    };
  }

  // ------------------------------------------------------------ Details
  async function detail(tid) {
    stop();
    let t;
    try { t = (await vq("/tunnels")).tunnels.find((x) => x.id === tid); } catch (e) { root.textContent = e.message; return; }
    if (!t) return list();
    const m = t.can_manage, ended = t.state === "expired";
    root.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap">
        <button class="btn btn-sm" data-back>← All tunnels</button><h2 style="margin:0;font-size:18px;flex:1">${esc(t.name)}</h2>
        ${m && !ended ? `<select data-ext>${DUR.map(([h, l]) => `<option value="${h}">${l}</option>`).join("")}<option value="0">unlimited</option></select>
          <button class="btn btn-sm" data-extend>Set run time from now</button>
          ${t.state === "error" || (t.warnings || []).length ? `<button class="btn btn-sm" data-retry>↻ Apply again</button>` : ""}
          <button class="btn btn-sm btn-danger" data-expire>Let expire</button>` : ""}
        ${m ? `<button class="btn btn-sm btn-danger" data-del>Delete</button>` : ""}
      </div>
      <div style="display:grid;grid-template-columns:150px 1fr;gap:4px 12px;margin-bottom:14px;font-size:12.5px">
        <span style="color:var(--subtext)">State</span><span data-state>${esc(t.state)}${t.error ? ` – <span style="color:var(--danger)">${esc(t.error)}</span>` : ""}</span>
        <span style="color:var(--subtext)">Host</span><span>${esc(t.host_name)} · interface <code>${esc(t.iface)}</code> · UDP port <code>${t.port}</code></span>
        <span style="color:var(--subtext)">Endpoint</span><span style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
          ${m && !ended ? `<input data-ep value="${esc(t.endpoint)}" style="min-width:240px"><button class="btn btn-sm" data-ep-save>Save</button>`
                        : `<code>${esc(t.endpoint)}</code>`}
          <span style="font-size:11.5px;color:var(--subtext)">Public address:port under which participants reach the host</span></span>
        <span style="color:var(--subtext)">Network</span><span>${t.mode === "real" ? `real network ${esc(t.lan?.cidr || "")} via ${esc(t.lan?.iface || "")} – ${t.ip_mode === "own" ? `own IPs ${esc(t.lan?.pool_start)}–${esc(t.lan?.pool_end)}` : `NAT (IP of the host), internal ${esc(t.subnet)}`}` : `virtual ${esc(t.subnet)} (Host ${esc(t.host_ip)})`}</span>
        <span style="color:var(--subtext)">Run time</span><span>${ended ? "ended" : fmtExp(t.expires)}</span>
      </div>
      ${(t.endpoint_warnings || []).length && !ended ? `<div style="border:1px solid var(--danger);border-radius:8px;padding:8px 12px;margin-bottom:12px;font-size:12.5px">
        <b style="color:var(--danger)">Participants will probably not reach the host like this:</b><ul style="margin:4px 0 0 18px;padding:0">${t.endpoint_warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>` : ""}
      ${(t.warnings || []).length && !ended ? `<div style="border:1px solid #f5a524;border-radius:8px;padding:8px 12px;margin-bottom:12px;font-size:12.5px">
        <b style="color:#f5a524">The tunnel runs, but:</b><ul style="margin:4px 0 0 18px;padding:0">${t.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>` : ""}
      ${m && !ended ? `<div style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-bottom:14px">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <b style="margin-right:4px">Test endpoint</b>
          <select data-tester style="min-width:220px"><option value="">Loading testers …</option></select>
          <button class="btn btn-sm btn-primary" data-test>▶ Test</button>
          <span style="flex:1"></span>
          <button class="btn btn-sm" data-tools title="install wireguard-tools, iptables, iproute2 (possibly wireguard-go) on the host">🔧 Install tools on the host</button>
          <button class="btn btn-sm" data-script2>⬇ Einrichtungsskript</button>
        </div>
        <div style="font-size:11.5px;color:var(--subtext);margin-top:4px">A tester (agent/node or the backend) performs a real WireGuard handshake with <code>${esc(t.endpoint)}</code> –
          this checks whether IP <b>and</b> UDP port are reachable. Only meaningful from <b>outside</b> the host network.</div>
        <div data-testres style="margin-top:8px"></div></div>` : ""}
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px"><b style="flex:1">Participants (${t.peers.length})</b>
        ${m && !ended ? `<button class="btn btn-sm btn-primary" data-add>＋ Add</button>` : ""}</div>
      <div data-addbox></div>
      <table class="data-table" style="width:100%;font-size:12.5px"><thead><tr><th style="text-align:left">Name</th><th style="text-align:left">Kind</th><th style="text-align:left">IP</th><th style="text-align:left">Connection</th><th style="text-align:left">Expires</th><th></th></tr></thead>
        <tbody>${t.peers.map((p) => `<tr data-p="${esc(p.id)}">
          <td><b>${esc(p.name)}</b>${p.mine ? " (du)" : ""}</td><td>${KIND[p.kind] || p.kind}</td><td><code>${esc(p.ip)}</code></td>
          <td data-conn>${p.join_ok === false ? `<span style="color:var(--danger)" title="${esc(p.join_error)}">⚠ ${esc(p.join_error.slice(0, 60))}</span>` : "…"}</td>
          <td>${p.expires ? fmtExp(p.expires) : "like the tunnel"}</td>
          <td style="text-align:right;white-space:nowrap">${(() => {
                const cl = getModuleApi("client");
                const kind = cl?.clientAppKind ? cl.clientAppKind() : (window.RMM?.wgImport ? "android" : null);
                const mobile = /Android|iPhone|iPad/i.test(navigator.userAgent);
                let out = "";
                // Android client: hand the file directly to the WireGuard app (if the bridge is there).
                if (!ended && p.mine && window.RMM?.wgImport) {
                  out += `<button class="btn btn-sm btn-primary" data-wgimp title="Hand the file to the WireGuard app">📲 Import into WireGuard</button>
                    <button class="btn btn-sm" data-wgup="${esc(p.iface)}" title="WireGuard: connect tunnel">▶</button><button class="btn btn-sm" data-wgdown="${esc(p.iface)}" title="WireGuard: disconnect tunnel">■</button> `;
                }
                // "Activate in PC app" ONLY if the dashboard REALLY runs in the desktop client app.
                else if (!ended && p.mine && kind === "desktop") {
                  out += `<button class="btn btn-sm btn-primary" data-pcapp title="The PC app fetches the file and activates the tunnel in WireGuard">🖥 Activate in PC app</button> `;
                }
                // Download + QR for user peers. On the phone, the download is the
                // easiest way: just open the file with the WireGuard app.
                if (!ended && (p.mine || m) && p.kind === "user") {
                  out += `<button class="btn-tool" data-dl="${esc(p.id)}" title="${mobile ? "Download the WireGuard file and open it in the WireGuard app" : "Download the WireGuard file"}">⬇</button><button class="btn-tool" data-qr="${esc(p.id)}" title="QR code for the WireGuard app">▦</button>`;
                }
                return out;
              })()}
            ${!ended && !p.mine ? `<button class="btn-tool" data-ping="${esc(p.id)}" title="Ping from the host (diagnosis)">📶</button>` : ""}
            ${m || p.mine ? `<button class="btn-tool" data-rm="${esc(p.id)}" title="Remove from the tunnel">✕</button>` : ""}</td></tr>`).join("")
          || `<tr><td colspan="6" style="color:var(--subtext)">No participants yet.</td></tr>`}</tbody></table>
      <div data-qrbox style="margin-top:12px"></div>`;
    const $ = (s) => root.querySelector(s);
    $("[data-back]").onclick = list;
    $("[data-extend]")?.addEventListener("click", async () => {
      try { await vq(`/tunnels/${tid}`, { method: "PUT", body: { hours: Number($("[data-ext]").value) } }); detail(tid); }
      catch (e) { window.notify?.(e.message, "error", 6000); }
    });
    $("[data-script2]")?.addEventListener("click", downloadScript);
    if ($("[data-tester]")) {
      vq(`/tunnels/${tid}/testers`).then((r) => {
        const sel = $("[data-tester]");
        sel.innerHTML = r.testers.length ? r.testers.map((x) => `<option value="${esc(x.id)}">${x.id === "backend" ? "🗄" : "🖥"} ${esc(x.name)}${x.same_net ? " (same network as the host – not very meaningful)" : ""}</option>`).join("")
          : `<option value="">no tester online</option>`;
      }).catch((e) => { $("[data-tester]").innerHTML = `<option value="">${esc(e.message)}</option>`; });
    }
    $("[data-test]")?.addEventListener("click", async () => {
      const via = $("[data-tester]").value, box = $("[data-testres]");
      if (!via) return;
      $("[data-test]").disabled = true;
      box.innerHTML = `<span style="color:var(--subtext)">⏳ Test running (up to 30 s) …</span>`;
      try {
        const r = await vq(`/tunnels/${tid}/test`, { method: "POST", body: { via } });
        box.innerHTML = `<div style="border:1px solid ${r.ok ? "#3ecf8e" : "var(--danger)"};border-radius:8px;padding:8px 12px">
          <b style="color:${r.ok ? "#3ecf8e" : "var(--danger)"}">${r.ok ? "✔ Reachable" : "✘ Not reachable"}</b> – ${esc(r.detail || "")}
          ${(r.steps || []).length ? `<div style="font-size:11.5px;color:var(--subtext);margin-top:4px">${r.steps.map(esc).join(" → ")}</div>` : ""}
          ${(r.endpoint_warnings || []).map((w) => `<div style="font-size:12px;color:#f5a524;margin-top:4px">⚠ ${esc(w)}</div>`).join("")}</div>`;
      } catch (e) { box.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
      $("[data-test]").disabled = false;
    });
    $("[data-tools]")?.addEventListener("click", async () => {
      const b = $("[data-tools]"); b.disabled = true; b.textContent = "⏳ installing …";
      try {
        const r = await vq(`/hosts/${encodeURIComponent(t.host)}/tools`, { method: "POST" });
        const miss = Object.entries(r.tools || {}).filter(([, v]) => !v).map(([k]) => k);
        window.notify?.(r.ok !== false && !miss.length ? "Tools present – the tunnel is applied again"
          : `Tools: ${miss.join(", ") || r.error || r.hint || "partly"} still missing – use the setup script if needed`, miss.length ? "warn" : "success", 10000);
        await vq(`/tunnels/${tid}/retry`, { method: "POST" }).catch(() => {});
        detail(tid);
      } catch (e) { window.notify?.(e.message, "error", 8000); b.disabled = false; b.textContent = "🔧 Install tools on the host"; }
    });
    $("[data-ep-save]")?.addEventListener("click", async () => {
      try {
        const r = await vq(`/tunnels/${tid}`, { method: "PUT", body: { endpoint: $("[data-ep]").value.trim() } });
        window.notify?.("Endpoint saved – agents are reconnected. Users: download the file again (the client app does that itself).", "success", 9000);
        detail(tid);
      } catch (e) { window.notify?.(e.message, "error", 6000); }
    });
    $("[data-retry]")?.addEventListener("click", async () => {
      try { const r = await vq(`/tunnels/${tid}/retry`, { method: "POST" }); window.notify?.(r.ok ? "Applied" : r.error, r.ok ? "success" : "error", 8000); detail(tid); }
      catch (e) { window.notify?.(e.message, "error", 6000); }
    });
    $("[data-expire]")?.addEventListener("click", async () => {
      if (!(await uiConfirm("End the tunnel now? All participants are disconnected.", { okText: "End", danger: true }))) return;
      await vq(`/tunnels/${tid}/expire`, { method: "POST" }).catch((e) => window.notify?.(e.message, "error")); detail(tid);
    });
    $("[data-del]")?.addEventListener("click", async () => {
      if (!(await uiConfirm("Delete the tunnel?", { okText: "Delete", danger: true }))) return;
      await vq(`/tunnels/${tid}`, { method: "DELETE" }).catch((e) => window.notify?.(e.message, "error")); list();
    });
    root.querySelectorAll("[data-dl]").forEach((b) => b.onclick = () => download(tid, b.dataset.dl, confFileName(t, t.peers.find((x) => x.id === b.dataset.dl))).catch((e) => window.notify?.(e.message, "error")));
    root.querySelectorAll("[data-qr]").forEach((b) => b.onclick = async () => {
      try {
        const res = await vq(`/tunnels/${tid}/peers/${b.dataset.qr}/config?qr=1`, { raw: true });
        const url = URL.createObjectURL(await res.blob());
        $("[data-qrbox]").innerHTML = `<div style="display:inline-block;background:#fff;padding:10px;border-radius:8px"><img src="${url}" style="width:240px;height:240px;display:block"></div>
          <div style="font-size:12px;color:var(--subtext);margin-top:4px">In the WireGuard app: “+” → “Scan from QR code”.</div>`;
      } catch (e) { window.notify?.(e.message, "error"); }
    });
    // Android app: hand the file to WireGuard or switch the tunnel there
    root.querySelectorAll("[data-wgimp]").forEach((b) => b.onclick = () => window.RMM.wgImport(tid));
    root.querySelectorAll("[data-wgup]").forEach((b) => b.onclick = () => window.RMM.wgSet(b.dataset.wgup, true));
    root.querySelectorAll("[data-wgdown]").forEach((b) => b.onclick = () => window.RMM.wgSet(b.dataset.wgdown, false));
    root.querySelectorAll("[data-pcapp]").forEach((b) => b.onclick = async () => {
      try {
        const res = await fetch("/api/client/launch-vpn", { method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + (getToken() || "") },
          body: JSON.stringify({ tunnel: tid }) });
        const d = await res.json();
        if (!res.ok) throw new Error(d.detail || `Error ${res.status}`);
        getModuleApi("client").openAppLink(d.url, d.ticket);
        window.notify?.("The PC app sets up the tunnel (Windows asks for administrator rights) …", "info", 6000);
      } catch (e) { window.notify?.(e.message, "error", 8000); }
    });
    root.querySelectorAll("[data-ping]").forEach((b) => b.onclick = async () => {
      const box = $("[data-qrbox]");
      box.innerHTML = `<span style="color:var(--subtext)">⏳ Host pingt ${esc(t.peers.find((x) => x.id === b.dataset.ping)?.ip || "")} …</span>`;
      try {
        const r = await vq(`/tunnels/${tid}/peers/${b.dataset.ping}/ping`, { method: "POST" });
        box.innerHTML = `<div style="border:1px solid ${r.ok ? "#3ecf8e" : "var(--danger)"};border-radius:8px;padding:8px 12px;font-size:12.5px">
          <b style="color:${r.ok ? "#3ecf8e" : "var(--danger)"}">${r.ok ? `✔ Host reaches ${esc(r.ip)}` : `✘ Host does not reach ${esc(r.ip)}`}</b>
          ${r.ok ? ` – ${r.loss}% loss${r.avg_ms != null ? `, Ø ${r.avg_ms} ms` : ""}` : ""}<div style="margin-top:4px">${esc(r.hint)}</div></div>`;
      } catch (e) { box.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
    });
    root.querySelectorAll("[data-rm]").forEach((b) => b.onclick = async () => {
      if (!(await uiConfirm("Remove the participant from the tunnel?", { okText: "Remove", danger: true }))) return;
      await vq(`/tunnels/${tid}/peers/${b.dataset.rm}`, { method: "DELETE" }).catch((e) => window.notify?.(e.message, "error")); detail(tid);
    });
    $("[data-add]")?.addEventListener("click", () => addBox(t));
    if (!ended) {
      const poll = async () => {
        try {
          const st = await vq(`/tunnels/${tid}/status`);
          root.querySelectorAll("[data-p]").forEach((tr) => {
            const s = st.peers[tr.dataset.p]; const td = tr.querySelector("[data-conn]");
            if (!s || td.textContent.startsWith("⚠")) return;
            td.innerHTML = s.connected ? `<span style="color:#3ecf8e">● connected</span> <span style="color:var(--subtext)">↓${bytes(s.rx)} ↑${bytes(s.tx)}</span>`
              : (s.handshake ? `<span style="color:var(--subtext)">last ${new Date(s.handshake * 1000).toLocaleTimeString()}</span>` : `<span style="color:var(--subtext)">not connected</span>`)
                + (s.hint ? `<div style="font-size:11px;color:#f5a524;max-width:340px;white-space:normal">${esc(s.hint)}</div>` : "");
          });
          if (st.error && m) $("[data-state]").innerHTML = `${esc(t.state)} – <span style="color:var(--danger)">Host: ${esc(st.error)}</span>`;
        } catch { /* keep trying */ }
      };
      poll(); timer = setInterval(poll, 5000);
    }
  }

  async function addBox(t) {
    const box = root.querySelector("[data-addbox]");
    let cand; try { cand = await vq("/candidates"); } catch (e) { box.textContent = e.message; return; }
    const have = new Set(t.peers.map((p) => p.kind + ":" + p.ref));
    box.innerHTML = `<div style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-bottom:10px">
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <div><b>Users</b><div style="max-height:160px;overflow:auto;margin-top:4px">${cand.users.filter((u) => !have.has("user:" + u.id)).map((u) => `<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-u="${esc(u.id)}"> 👤 ${esc(u.name)}</label>`).join("") || "–"}</div></div>
        <div><b>Agents &amp; Nodes</b><div style="max-height:160px;overflow:auto;margin-top:4px">${cand.agents.filter((a) => !have.has("agent:" + a.id) && a.id !== t.host).map((a) => `<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-a="${esc(a.id)}"> ${a.node ? "🖧" : "🖥"} ${esc(a.name)}</label>`).join("") || "–"}</div>
          ${cand.backend && t.host !== "backend" && !have.has("backend:backend") ? `<label style="display:flex;gap:6px;align-items:center;margin-top:6px"><input type="checkbox" data-b> 🗄 Backend</label>` : ""}</div></div>
      <div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">Run time of the new ones:
        <select data-h><option value="">like the tunnel</option>${DUR.map(([h, l]) => `<option value="${h}">${l}</option>`).join("")}</select>
        <span style="flex:1"></span><button class="btn btn-sm" data-x>Cancel</button><button class="btn btn-sm btn-primary" data-go>Add</button></div></div>`;
    box.querySelector("[data-x]").onclick = () => { box.innerHTML = ""; };
    box.querySelector("[data-go]").onclick = async () => {
      const h = box.querySelector("[data-h]").value;
      const payload = { users: [...box.querySelectorAll("[data-u]:checked")].map((c) => c.dataset.u),
        agents: [...box.querySelectorAll("[data-a]:checked")].map((c) => c.dataset.a),
        backend: !!box.querySelector("[data-b]")?.checked, hours: h === "" ? null : Number(h) };
      try { const r = await vq(`/tunnels/${t.id}/peers`, { method: "POST", body: payload }); window.notify?.(`${r.added} added`, "success", 3000); detail(t.id); }
      catch (e) { window.notify?.(e.message, "error", 6000); }
    };
  }

  list();
}
