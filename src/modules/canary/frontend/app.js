// app.js (module "canary") - two apps: IP tracker and canary tokens
// -----------------------------------------------------------------
// IP tracker: create a link (publicly reachable) + redirect target; whoever
//   opens it leaves IP/location/browser/OS and is redirected at once.
// Canary tokens: web link, e-mail pixel, bait file (docx/pdf/xlsx), QR, DNS;
//   using one raises an alarm (dashboard + optionally webhook/e-mail via “Notifications”).

import { getToken } from "/js/app/api.js";
import { esc, uiConfirm, uiModal } from "/js/app/utils.js";

async function cq(path, opts = {}) {
  const headers = { Authorization: "Bearer " + (getToken() || "") };
  if (opts.body !== undefined && typeof opts.body !== "string") { headers["Content-Type"] = "application/json"; opts = { ...opts, body: JSON.stringify(opts.body) }; }
  const res = await fetch("/api/canary" + path, { ...opts, headers });
  if (!res.ok) { let m = res.statusText; try { const j = await res.json(); m = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail); } catch { /* never mind */ } throw new Error(m); }
  const ct = res.headers.get("content-type") || "";
  return ct.includes("application/json") ? res.json() : res;
}

const fmt = (ms) => ms ? new Date(ms).toLocaleString() : "–";
const copy = (text) => { navigator.clipboard?.writeText(text).then(() => window.notify?.("Copied", "success", 1500)); };
const flag = (cc) => cc ? String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 127397 + c.charCodeAt(0))) : "";

function hitRow(h) {
  const g = h.geo || {};
  const loc = [g.city, g.region, g.country].filter(Boolean).join(", ");
  const net = [g.isp || g.org, g.asn].filter(Boolean).join(" · ");
  const tags = [h.bot ? "🤖 Bot/Script" : "", g.proxy ? "Proxy/VPN" : "", g.hosting ? "Data center" : "", g.mobile ? "Mobile network" : ""].filter(Boolean).join(" · ");
  return `<tr>
    <td style="white-space:nowrap">${esc(fmt(h.at))}</td>
    <td><b>${esc(h.ip || "?")}</b>${h.via ? ` <span style="color:var(--subtext)">(${esc(h.via)})</span>` : ""}
      ${g.country_code ? " " + flag(g.country_code) : ""}</td>
    <td>${esc(loc || "–")}${net ? `<div style="font-size:11px;color:var(--subtext)">${esc(net)}</div>` : ""}</td>
    <td>${esc([h.os, h.browser].filter(Boolean).join(" / ") || "–")}<div style="font-size:11px;color:var(--subtext)">${esc(h.device || "")}${tags ? " · " + esc(tags) : ""}</div></td>
    <td style="font-size:11px;color:var(--subtext);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(h.ua || "")}">${esc(h.query || h.referer || h.ua || "")}</td>
  </tr>`;
}

async function showHits(ref, title) {
  let data;
  try { data = await cq(`/hits?ref=${encodeURIComponent(ref)}`); } catch (e) { window.notify?.(e.message, "error"); return; }
  const ov = uiModal(`Hits – ${esc(title)}`, `
    ${data.hits.length ? `<table class="data-table" style="width:100%;font-size:12.5px">
      <thead><tr><th style="text-align:left">Time</th><th style="text-align:left">IP</th><th style="text-align:left">Location / network</th><th style="text-align:left">System</th><th style="text-align:left">More</th></tr></thead>
      <tbody>${data.hits.map(hitRow).join("")}</tbody></table>` : `<div style="color:var(--subtext)">No hits yet.</div>`}
    <div class="ui-modal-foot"><button class="btn btn-danger" data-clear style="margin-right:auto">Delete hits</button><button class="btn" data-x>Close</button></div>`,
    { width: 1000 }).overlay;
  ov.querySelector("[data-clear]").addEventListener("click", async () => {
    if (!(await uiConfirm("Delete all hits of this entry?", { okText: "Delete", danger: true }))) return;
    try { await cq(`/hits?ref=${encodeURIComponent(ref)}`, { method: "DELETE" }); ov.remove(); } catch (e) { window.notify?.(e.message, "error"); }
  });
}

function linkField(label, value, extra = "") {
  return `<div style="display:flex;gap:6px;align-items:center;margin:2px 0">
    <span style="color:var(--subtext);font-size:12px;min-width:90px">${esc(label)}</span>
    <code style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px">${esc(value)}</code>
    <button class="btn-tool" data-copy="${esc(value)}" title="Copy">📋</button>${extra}</div>`;
}

// ================================================================= IP-TRACKER
export async function renderIpTracker(body) {
  body.innerHTML = `<div style="padding:14px 16px;font-size:13px">
    <p style="color:var(--subtext);margin:0 0 10px">An <b>IP tracker link</b> is publicly reachable: whoever opens it
      leaves IP, location, browser and operating system and is then redirected <b>at once</b> to your target.
      What is captured is what the browser sends server-side (no exact hardware).</p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-bottom:12px">
      <label style="font-size:12px;color:var(--subtext)">Name<br><input data-name placeholder="e.g. application photo" style="width:220px"></label>
      <label style="font-size:12px;color:var(--subtext)">Redirect to (target URL)<br><input data-red placeholder="https://example.com/image.jpg" style="width:320px"></label>
      <button class="btn-primary btn-sm" data-add>＋ Create link</button>
    </div>
    <div data-list>Loading …</div></div>`;
  const list = body.querySelector("[data-list]");
  const draw = async () => {
    let d; try { d = await cq("/trackers"); } catch (e) { list.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    list.innerHTML = d.trackers.length ? d.trackers.map((t) => `
      <div style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-bottom:8px">
        <div style="display:flex;align-items:center;gap:8px"><b>${esc(t.name)}</b>
          <span style="font-size:11px;color:var(--subtext)">${t.count || 0} hits${t.last ? " · last " + esc(fmt(t.last)) : ""}</span>
          <span style="flex:1"></span>
          ${t.enabled ? "" : `<span style="font-size:11px;color:var(--warn,#d97706)">off</span>`}
          <button class="btn btn-sm" data-hits="${esc(t.id)}">Hits</button>
          <button class="btn btn-sm btn-danger" data-del="${esc(t.id)}">Delete</button></div>
        ${linkField("Tracker-Link", t.url)}
        ${t.redirect ? linkField("Redirect", t.redirect) : `<div style="font-size:11px;color:var(--warn,#d97706)">No target – shows an empty page.</div>`}
      </div>`).join("") : `<div style="color:var(--subtext)">No tracker links yet.</div>`;
    list.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", () => copy(b.dataset.copy)));
    list.querySelectorAll("[data-hits]").forEach((b) => b.addEventListener("click", () => {
      const t = d.trackers.find((x) => x.id === b.dataset.hits); showHits(t.id, t.name);
    }));
    list.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await uiConfirm("Delete tracker?", { okText: "Delete", danger: true }))) return;
      try { await cq(`/trackers/${b.dataset.del}`, { method: "DELETE" }); draw(); } catch (e) { window.notify?.(e.message, "error"); }
    }));
  };
  body.querySelector("[data-add]").addEventListener("click", async () => {
    const name = body.querySelector("[data-name]").value.trim();
    const red = body.querySelector("[data-red]").value.trim();
    if (!name) { window.notify?.("Name missing", "warning"); return; }
    try { await cq("/trackers", { method: "POST", body: { name, redirect: red } });
      body.querySelector("[data-name]").value = ""; body.querySelector("[data-red]").value = ""; draw();
      window.notify?.("Tracker created", "success", 2000);
    } catch (e) { window.notify?.(e.message, "error"); }
  });
  draw();
}

// ================================================================= CANARY-TOKENS
const KIND_LABEL = { web: "Web link", email: "E-mail pixel", file: "Bait file", qr: "QR code", dns: "DNS" };
const KIND_HINT = {
  web: "Link that raises an alarm on every call (optionally redirects afterwards).",
  email: "Invisible image for e-mail signatures/mails – reports the opening of the mail.",
  file: "Word/PDF/Excel file that phones home when opened.",
  qr: "QR code that raises an alarm on every scan.",
  dns: "Fires as soon as the domain is resolved anywhere (NS delegation needed).",
};

export async function renderCanary(body) {
  body.innerHTML = `<div style="padding:14px 16px;font-size:13px">
    <p style="color:var(--subtext);margin:0 0 10px">A <b>canary token</b> is a bait: when it is used, you get an alarm –
      in the dashboard and, with the module “Notifications”, via webhook/e-mail.</p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-bottom:6px">
      <label style="font-size:12px;color:var(--subtext)">Name<br><input data-name placeholder="e.g. passwords.docx" style="width:200px"></label>
      <label style="font-size:12px;color:var(--subtext)">Kind<br><select data-kind>${Object.entries(KIND_LABEL).map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></label>
      <label data-row="file" style="font-size:12px;color:var(--subtext)">File type<br><select data-fk><option value="docx">Word (.docx)</option><option value="pdf">PDF</option><option value="xlsx">Excel (.xlsx)</option></select></label>
      <label data-row="dns" style="font-size:12px;color:var(--subtext)">Domain<br><input data-host placeholder="canary.company.com" style="width:200px"></label>
      <label data-row="redirect" style="font-size:12px;color:var(--subtext)">Redirect (optional)<br><input data-red placeholder="https://…" style="width:200px"></label>
      <button class="btn-primary btn-sm" data-add>＋ Token</button>
    </div>
    <div data-hint style="font-size:12px;color:var(--subtext);margin-bottom:12px"></div>
    <div data-list>Loading …</div></div>`;
  const kindSel = body.querySelector("[data-kind]");
  const sync = () => {
    const k = kindSel.value;
    body.querySelector("[data-hint]").textContent = KIND_HINT[k] || "";
    body.querySelector('[data-row="file"]').style.display = k === "file" ? "" : "none";
    body.querySelector('[data-row="dns"]').style.display = k === "dns" ? "" : "none";
    body.querySelector('[data-row="redirect"]').style.display = (k === "web" || k === "qr") ? "" : "none";
  };
  kindSel.addEventListener("change", sync); sync();

  const list = body.querySelector("[data-list]");
  const draw = async () => {
    let d; try { d = await cq("/tokens"); } catch (e) { list.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    list.innerHTML = d.tokens.length ? d.tokens.map((t) => tokenCard(t)).join("") : `<div style="color:var(--subtext)">No tokens yet.</div>`;
    list.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", () => copy(b.dataset.copy)));
    list.querySelectorAll("[data-hits]").forEach((b) => b.addEventListener("click", () => {
      const t = d.tokens.find((x) => x.id === b.dataset.hits); showHits(t.id, t.name);
    }));
    list.querySelectorAll("[data-qr]").forEach((b) => b.addEventListener("click", () => window.open(`/api/canary/tokens/${b.dataset.qr}/qr.png?_=${Date.now()}`, "_blank")));
    list.querySelectorAll("[data-dl]").forEach((b) => b.addEventListener("click", () => window.open(b.dataset.dl, "_blank")));
    list.querySelectorAll("[data-snip]").forEach((b) => b.addEventListener("click", async () => {
      try { const s = await cq(`/tokens/${b.dataset.snip}/snippets`); copy(s.html || s.url || s.download_url || s.host || ""); }
      catch (e) { window.notify?.(e.message, "error"); }
    }));
    list.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await uiConfirm("Delete token?", { okText: "Delete", danger: true }))) return;
      try { await cq(`/tokens/${b.dataset.del}`, { method: "DELETE" }); draw(); } catch (e) { window.notify?.(e.message, "error"); }
    }));
  };
  body.querySelector("[data-add]").addEventListener("click", async () => {
    const name = body.querySelector("[data-name]").value.trim();
    const kind = kindSel.value;
    if (!name) { window.notify?.("Name missing", "warning"); return; }
    const payload = { name, kind, redirect: body.querySelector("[data-red]").value.trim(),
                      host: body.querySelector("[data-host]").value.trim(), file_kind: body.querySelector("[data-fk]").value };
    try { await cq("/tokens", { method: "POST", body: payload });
      body.querySelector("[data-name]").value = ""; body.querySelector("[data-host]").value = ""; body.querySelector("[data-red]").value = "";
      draw(); window.notify?.("Token created", "success", 2000);
    } catch (e) { window.notify?.(e.message, "error", 7000); }
  });
  draw();
}

function tokenCard(t) {
  const head = `<div style="display:flex;align-items:center;gap:8px">
    <b>${esc(t.name)}</b> <span style="font-size:11px;border:1px solid var(--border);border-radius:999px;padding:1px 8px;color:var(--subtext)">${esc(KIND_LABEL[t.kind] || t.kind)}</span>
    <span style="font-size:11px;color:var(--subtext)">${t.count || 0} hits${t.last ? " · last " + esc(fmt(t.last)) : ""}</span>
    <span style="flex:1"></span>
    <button class="btn btn-sm" data-hits="${esc(t.id)}">Hits</button>
    <button class="btn btn-sm btn-danger" data-del="${esc(t.id)}">Delete</button></div>`;
  let detail = "";
  if (t.kind === "web") detail = linkField("Link", t.url);
  else if (t.kind === "email") detail = linkField("Pixel-URL", t.url) +
    `<div><button class="btn btn-sm" data-snip="${esc(t.id)}">Copy HTML snippet</button></div>`;
  else if (t.kind === "qr") detail = linkField("Link", t.url) +
    `<div><button class="btn btn-sm" data-qr="${esc(t.id)}">Open QR image</button></div>`;
  else if (t.kind === "file") detail = linkField("Download", t.url) +
    `<div><button class="btn btn-sm" data-dl="${esc(t.url)}">Download file</button>
      <span style="font-size:11px;color:var(--subtext);margin-left:6px">${esc(t.file_name || "")}</span></div>`;
  else if (t.kind === "dns") detail = linkField("Domain", t.url) +
    `<div style="font-size:11px;color:var(--subtext)">Delegate this domain to this server via an NS record.</div>`;
  return `<div style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-bottom:8px">${head}
    ${t.note ? `<div style="font-size:12px;color:var(--subtext);margin:2px 0">${esc(t.note)}</div>` : ""}${detail}</div>`;
}
