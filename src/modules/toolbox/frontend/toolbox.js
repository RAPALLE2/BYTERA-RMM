// toolbox.js (module "toolbox")
// -----------------------------
// Collection of useful websites for admins ("app toolbox"): ISO grabber /
// OS downloads, boot tools, admin tools, network & security checks, docs.
// Plus own links per user (stored under "rmm_toolbox:<user>" - synced to the
// server by persist.js because it starts with "rmm_toolbox:").
//
// Click: internal browser (module "browser", if active) or a new tab;
// Ctrl/middle click always opens a new tab.

import { state } from "/js/app/state.js";
import { esc, uiPrompt, uiConfirm } from "/js/app/utils.js";
import { getModuleApi, isModuleOn } from "/js/app/modules.js";

// Only official / well-known project pages. [name, url, short description]
const BUILTIN = [
  { cat: "💿 ISO & OS downloads", items: [
    ["Windows 11 (ISO)", "https://www.microsoft.com/software-download/windows11", "Official ISO / media creation tool"],
    ["Windows 10 (ISO)", "https://www.microsoft.com/software-download/windows10", "Official ISO / media creation tool"],
    ["Windows Server (Evaluation)", "https://www.microsoft.com/evalcenter", "Server 2022/2025 trial ISOs"],
    ["UUP dump", "https://uupdump.net", "Build Windows ISOs from Microsoft's update servers (any build/language)"],
    ["Fido", "https://github.com/pbatard/Fido", "PowerShell script: download retail Windows ISOs directly"],
    ["Ubuntu", "https://ubuntu.com/download", "Desktop & Server"],
    ["Debian", "https://www.debian.org/distrib/", "Netinst & DVD images"],
    ["Linux Mint", "https://linuxmint.com/download.php", "Desktop"],
    ["Fedora", "https://fedoraproject.org/", "Workstation & Server"],
    ["Rocky Linux", "https://rockylinux.org/download", "RHEL compatible"],
    ["Proxmox VE / Backup Server", "https://www.proxmox.com/en/downloads", "Hypervisor & PBS ISOs"],
    ["TrueNAS", "https://www.truenas.com/download/", "NAS"],
    ["OPNsense", "https://opnsense.org/download/", "Firewall"],
    ["pfSense CE", "https://www.pfsense.org/download/", "Firewall"],
    ["VirtIO drivers (Windows on KVM)", "https://pve.proxmox.com/wiki/Windows_VirtIO_Drivers", "virtio-win ISO"],
  ] },
  { cat: "🔌 Boot & USB tools", items: [
    ["Ventoy", "https://www.ventoy.net", "Many ISOs on one USB stick"],
    ["Rufus", "https://rufus.ie", "Create bootable USB sticks"],
    ["iVentoy", "https://www.iventoy.com", "PXE boot server for ISOs"],
    ["Hiren's BootCD PE", "https://www.hirensbootcd.org", "Rescue system"],
    ["Clonezilla", "https://clonezilla.org", "Disk cloning / imaging"],
    ["GParted Live", "https://gparted.org/livecd.php", "Partitioning"],
    ["Memtest86+", "https://www.memtest.org", "RAM test"],
  ] },
  { cat: "🛠️ Admin tools", items: [
    ["Ninite", "https://ninite.com", "Install many apps at once"],
    ["Sysinternals", "https://learn.microsoft.com/sysinternals/", "Process Explorer, Autoruns, PsTools …"],
    ["NirSoft", "https://www.nirsoft.net", "Small Windows utilities"],
    ["HWiNFO", "https://www.hwinfo.com", "Hardware info & sensors"],
    ["CrystalDiskInfo", "https://crystalmark.info/en/software/crystaldiskinfo/", "SMART / disk health"],
    ["PuTTY", "https://www.chiark.greenend.org.uk/~sgtatham/putty/", "SSH / serial"],
    ["WinSCP", "https://winscp.net", "SFTP / SCP"],
    ["7-Zip", "https://www.7-zip.org", "Archives"],
    ["Notepad++", "https://notepad-plus-plus.org", "Editor"],
    ["Proxmox VE Helper-Scripts", "https://community-scripts.github.io/ProxmoxVE/", "Ready-made LXC/VM scripts"],
  ] },
  { cat: "🌐 Network", items: [
    ["MXToolbox", "https://mxtoolbox.com", "DNS, MX, blacklist, SMTP checks"],
    ["DNS Checker", "https://dnschecker.org", "Worldwide DNS propagation"],
    ["ipinfo.io", "https://ipinfo.io", "IP / ASN information"],
    ["Subnet calculator", "https://www.calculator.net/ip-subnet-calculator.html", "IPv4/IPv6 subnets"],
    ["SSL Labs", "https://www.ssllabs.com/ssltest/", "TLS configuration test"],
    ["Speedtest", "https://www.speedtest.net", "Bandwidth test"],
    ["crt.sh", "https://crt.sh", "Certificate transparency search"],
  ] },
  { cat: "🛡️ Security", items: [
    ["VirusTotal", "https://www.virustotal.com", "Scan files / URLs"],
    ["Have I Been Pwned", "https://haveibeenpwned.com", "Leaked accounts"],
    ["NVD (CVE search)", "https://nvd.nist.gov/vuln/search", "Vulnerability database"],
    ["CISA KEV", "https://www.cisa.gov/known-exploited-vulnerabilities-catalog", "Actively exploited CVEs"],
  ] },
  { cat: "📚 Docs & reference", items: [
    ["Proxmox VE docs", "https://pve.proxmox.com/pve-docs/", "Admin guide"],
    ["Microsoft Learn", "https://learn.microsoft.com", "Windows / Server / Azure docs"],
    ["SS64", "https://ss64.com", "Command reference (CMD, PowerShell, Bash)"],
    ["explainshell", "https://explainshell.com", "Explains shell commands"],
    ["Docker docs", "https://docs.docker.com", "Docker & Compose"],
  ] },
];

const key = () => `rmm_toolbox:${state.user?.username || "anon"}`;
function ownLinks() {
  try { const v = JSON.parse(localStorage.getItem(key()) || "[]"); return Array.isArray(v) ? v : []; }
  catch { return []; }
}
function saveOwn(list) {
  try { localStorage.setItem(key(), JSON.stringify(list)); } catch { /* ignore */ }
  import("/js/app/persist.js").then((m) => m.syncToServerSoon?.()).catch(() => {});
}

// Letter badge colour per host (no favicon requests to third parties).
function hue(str) { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }

function hostOf(url) { try { return new URL(url).host.replace(/^www\./, ""); } catch { return url; } }

function openLink(url, name, newTab = false) {
  const br = !newTab && isModuleOn("browser") ? getModuleApi("browser") : null;
  if (br?.openWebsiteEntry) br.openWebsiteEntry({ url, name, open_mode: "internal" });
  else window.open(url, "_blank", "noopener");
}

export function renderToolbox(body) {
  let q = "";
  body.innerHTML = `
    <div class="tbx">
      <div class="tbx-bar">
        <input type="search" class="tbx-search" placeholder="Search tools, e.g. iso, dns, ventoy…" />
        <button class="btn-primary tbx-add">＋ Own link</button>
      </div>
      <div class="tbx-list"></div>
    </div>
    <style>
      .tbx { display:flex; flex-direction:column; height:100%; }
      .tbx-bar { display:flex; gap:8px; padding:12px 14px; border-bottom:1px solid var(--border); }
      .tbx-search { flex:1; min-width:0; }
      .tbx-list { flex:1; overflow:auto; padding:6px 14px 16px; }
      .tbx h4 { margin:16px 0 8px; font-size:12px; letter-spacing:.04em; text-transform:uppercase; color:var(--subtext); }
      .tbx-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(230px,1fr)); gap:8px; }
      .tbx-card { display:flex; gap:10px; align-items:flex-start; padding:9px 11px; border:1px solid var(--border);
        border-radius:9px; background:var(--panel-2); cursor:pointer; color:var(--text); text-align:left; position:relative; }
      .tbx-card:hover { border-color:var(--accent); }
      .tbx-fav { width:22px; height:22px; flex:none; margin-top:1px; border-radius:6px; display:flex; align-items:center;
        justify-content:center; font-size:12px; font-weight:700; color:#fff; background:hsl(var(--h) 55% 42%); }
      .tbx-t { flex:1; min-width:0; }
      .tbx-t b { display:block; font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .tbx-t small { display:block; color:var(--subtext); font-size:11.5px; line-height:1.3; }
      .tbx-t .tbx-host { color:var(--accent); opacity:.8; }
      .tbx-x { position:absolute; top:4px; right:6px; border:none; background:transparent; color:var(--subtext); cursor:pointer; display:none; }
      .tbx-card:hover .tbx-x { display:block; }
      .tbx-empty { color:var(--subtext); padding:20px 0; }
    </style>`;
  const list = body.querySelector(".tbx-list");

  const card = (name, url, desc, ownIdx = null) => `
    <div class="tbx-card" data-url="${esc(url)}" data-name="${esc(name)}" title="${esc(url)}" role="link" tabindex="0">
      <span class="tbx-fav" style="--h:${hue(hostOf(url))}">${esc((name.trim()[0] || "?").toUpperCase())}</span>
      <span class="tbx-t"><b>${esc(name)}</b><small>${esc(desc || "")}</small><small class="tbx-host">${esc(hostOf(url))}</small></span>
      ${ownIdx != null ? `<button class="tbx-x" data-del="${ownIdx}" title="Remove">✕</button>` : ""}
    </div>`;

  const match = (...parts) => !q || parts.some((p) => String(p || "").toLowerCase().includes(q));

  function draw() {
    const own = ownLinks();
    let html = "";
    const ownHits = own.map((l, i) => [l, i]).filter(([l]) => match(l.name, l.url, l.desc));
    if (ownHits.length) html += `<h4>⭐ My links</h4><div class="tbx-grid">${ownHits.map(([l, i]) => card(l.name, l.url, l.desc, i)).join("")}</div>`;
    for (const sec of BUILTIN) {
      const hits = sec.items.filter(([n, u, d]) => match(n, u, d, sec.cat));
      if (hits.length) html += `<h4>${esc(sec.cat)}</h4><div class="tbx-grid">${hits.map(([n, u, d]) => card(n, u, d)).join("")}</div>`;
    }
    list.innerHTML = html || `<div class="tbx-empty">Nothing found.</div>`;
  }

  list.addEventListener("click", async (e) => {
    const del = e.target.closest("[data-del]");
    if (del) {
      e.stopPropagation();
      const own = ownLinks();
      const l = own[+del.dataset.del];
      if (l && await uiConfirm(`Remove "${l.name}" from your links?`, { danger: true })) { own.splice(+del.dataset.del, 1); saveOwn(own); draw(); }
      return;
    }
    const c = e.target.closest(".tbx-card");
    if (c) openLink(c.dataset.url, c.dataset.name, e.ctrlKey || e.metaKey || e.shiftKey);
  });
  list.addEventListener("auxclick", (e) => {
    const c = e.target.closest(".tbx-card");
    if (c && e.button === 1) { e.preventDefault(); openLink(c.dataset.url, c.dataset.name, true); }
  });
  list.addEventListener("keydown", (e) => {
    const c = e.target.closest(".tbx-card");
    if (c && e.key === "Enter") openLink(c.dataset.url, c.dataset.name);
  });
  body.querySelector(".tbx-search").addEventListener("input", (e) => { q = e.target.value.trim().toLowerCase(); draw(); });
  body.querySelector(".tbx-add").addEventListener("click", async () => {
    let url = await uiPrompt("Address of the website", { value: "https://" });
    if (!url) return;
    url = url.trim();
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    try { new URL(url); } catch { window.notify?.("Invalid address", "error"); return; }
    const name = (await uiPrompt("Name", { value: hostOf(url) })) || hostOf(url);
    const desc = (await uiPrompt("Short description (optional)")) || "";
    const own = ownLinks();
    own.push({ name: name.trim(), url, desc: desc.trim() });
    saveOwn(own); draw();
  });
  draw();
}
