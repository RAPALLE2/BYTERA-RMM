// settings.js (module "api") - management of the REST API
// ---------------------------------------------------
// Tabs: overview (quick guide) | settings | API accounts | logins | log
// Backend: /api/modules/api/settings (settings), /api/apimod/* (tokens, log)

import { getToken } from "/js/app/api.js";
import { esc, uiConfirm, modalFromHtml } from "/js/app/utils.js";

async function req(path, opts = {}) {
  const token = getToken() || "";
  const headers = { ...(token ? { Authorization: "Bearer " + token } : {}) };
  if (opts.body) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { ...opts, headers });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch { /* never mind */ }
    throw new Error(msg);
  }
  return res.json();
}
const ts = (s) => (s ? new Date(s * 1000).toLocaleString([], { dateStyle: "short", timeStyle: "medium" }) : "–");
const MODE = { open: "Without user", user: "With user", secure: "With user (secure)" };

export async function renderSettings(root) {
  root.innerHTML = `<div style="font-size:13px">
    <div class="tab-bar" style="padding-bottom:10px;border-bottom:1px solid var(--border);margin-bottom:12px">
      <button class="tab-btn active" data-t="ov">Overview</button>
      <button class="tab-btn" data-t="set">Settings</button>
      <button class="tab-btn" data-t="acc">API accounts</button>
      <button class="tab-btn" data-t="tok">Logins</button>
      <button class="tab-btn" data-t="log">Log</button>
    </div>
    <div data-pane></div></div>`;
  const pane = root.querySelector("[data-pane]");
  const show = (t) => {
    root.querySelectorAll("[data-t]").forEach((b) => b.classList.toggle("active", b.dataset.t === t));
    ({ ov: drawOverview, set: drawSettings, acc: drawAccounts, tok: drawTokens, log: drawLog })[t]();
  };
  root.querySelectorAll("[data-t]").forEach((b) => b.addEventListener("click", () => show(b.dataset.t)));

  // ---------------------------------------------------------------- overview
  async function drawOverview() {
    pane.innerHTML = "Loading …";
    let o;
    try { o = await req("/api/apimod/overview"); } catch (e) { pane.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    const b = o.base;
    const login = o.mode === "secure"
      ? `TOKEN=$(curl -s -X POST ${b}/auth/login -H "Content-Type: application/json" \\
  -d '{"username":"api-user","api_key":"rmmak_…"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
curl -H "Authorization: Bearer $TOKEN" ${b}/clients`
      : o.mode === "user"
        ? `curl -c jar.txt -X POST ${b}/auth/login -H "Content-Type: application/json" \\
  -d '{"username":"api-user","api_key":"rmmak_…"}'
curl -b jar.txt ${b}/clients`
        : `curl ${b}/clients        # runs as the configured API user`;
    pane.innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin-bottom:14px">
        ${[["Mode", MODE[o.mode] || o.mode], ["Code valid", o.mode === "secure" ? o.token_lifetime : "–"],
           ["Active logins", o.active_tokens], ["Calls (24 h)", o.calls_24h], ["Errors (24 h)", o.errors_24h],
           ["Endpoints", `${o.shortcuts} shortcuts + ${o.bridge_routes} via the bridge`]].map(([k, v]) => `
          <div style="border:1px solid var(--border);border-radius:8px;padding:8px 10px">
            <div style="font-size:11px;color:var(--subtext)">${k}</div><div style="font-weight:600;margin-top:2px">${esc(String(v))}</div></div>`).join("")}
      </div>
      <h4 style="margin:0 0 6px">How it works</h4>
      <ol style="margin:0 0 12px 18px;padding:0;line-height:1.6;color:var(--subtext)">
        <li>Create a user with the template <b>“API user”</b> – instead of a password the server generates an
            <b>API key</b> (shown only once). Alternatively give a normal account the right “Use REST API”.</li>
        <li>Additionally give this account the rights it needs via the API – exactly like in the dashboard
            (e.g. “Delete client” to delete clients). Admins may do everything.</li>
        <li>Sign in and call:</li>
      </ol>
      <pre style="background:var(--panel-2);border:1px solid var(--border);border-radius:8px;padding:10px;overflow:auto;font-size:12px;margin:0 0 10px">${esc(login)}</pre>
      <div style="color:var(--subtext)">Catalog of all endpoints: <code>GET ${esc(b)}/routes</code> ·
        every dashboard route: <code>${esc(b)}/call/&lt;path&gt;</code> (e.g. <code>/api/clients</code> → <code>${esc(b)}/call/clients</code>)</div>`;
  }

  // ---------------------------------------------------------------- settings
  async function drawSettings() {
    pane.innerHTML = "Loading …";
    let s;
    try { s = await req("/api/apimod/settings"); } catch (e) { pane.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    const schema = s.schema || [];
    const vals = s.values || {};
    pane.innerHTML = schema.map((f) => {
      const v = vals[f.key] ?? f.default ?? "";
      const id = `apiset-${f.key}`;
      const input = f.type === "select"
        ? `<select id="${id}">${(f.options || []).map((o) => `<option value="${esc(o.value)}" ${o.value === v ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select>`
        : `<input id="${id}" type="${f.type === "number" ? "number" : "text"}" value="${esc(String(v))}" ${f.min != null ? `min="${f.min}"` : ""} ${f.max != null ? `max="${f.max}"` : ""}>`;
      return `<div class="form-row"><label for="${id}">${esc(f.label)}</label>${input}</div>`;
    }).join("") + `
      <div style="color:var(--subtext);font-size:12px;margin:6px 0 12px">
        <b>Without user</b> only makes sense with an IP allow list – otherwise everyone who reaches the server can
        do everything the API user may do. A changed code validity applies to new logins.</div>
      <button class="btn-primary" data-save>Save</button>`;
    pane.querySelector("[data-save]").addEventListener("click", async () => {
      const out = {};
      schema.forEach((f) => { out[f.key] = pane.querySelector(`#apiset-${f.key}`).value; });
      if (out.mode === "open" && !out.service_user.trim()) {
        window.notify?.("For “without user” please enter an API user.", "warn"); return;
      }
      if (out.mode === "open" && !out.allow_ips.trim()
          && !(await uiConfirm("Open the API without login for ALL addresses?",
            { description: "Without an IP allow list everyone who reaches the server can use the API as the API user.", okText: "Save anyway", danger: true }))) return;
      try { await req("/api/modules/api/settings", { method: "PUT", body: JSON.stringify({ settings: out }) });
        window.notify?.("Saved", "success"); }
      catch (e) { window.notify?.(e.message, "error"); }
    });
  }

  // ---------------------------------------------------------------- API accounts
  function showKey(username, key) {
    const ov = modalFromHtml(`<b>New API key for ${esc(username)}</b>
      <p style="color:var(--subtext);margin:0 0 10px">Shown only now. The old key and all logins of this account are invalid from now on.</p>
      <textarea readonly rows="4" style="width:100%;font-family:ui-monospace,monospace">${esc(key)}</textarea>
      <div class="ui-modal-foot"><button class="btn" data-x>Close</button><button class="btn-primary" data-c>Copy</button></div>`, { width: 620 });
    ov.querySelector("[data-c]").addEventListener("click", () => { navigator.clipboard?.writeText(key); window.notify?.("Copied", "success"); });
  }

  async function drawAccounts() {
    pane.innerHTML = "Loading …";
    let r;
    try { r = await req("/api/apimod/accounts"); } catch (e) { pane.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    pane.innerHTML = `
      <div style="display:flex;gap:10px;align-items:flex-start;margin-bottom:10px">
        <p style="color:var(--subtext);margin:0;flex:1">API accounts (template “API user”) have no password and no first login,
          but an API key. Create new accounts under Settings → Users. Automatic rotation:
          tab “Settings” – the new key comes with the login (<code>new_api_key</code>).</p>
        <button class="btn btn-warn" data-rotall ${r.accounts.some((a) => a.key_active) ? "" : "disabled"}>Rotate all keys</button>
      </div>
      ${r.accounts.length ? `<table class="data-table" style="width:100%"><thead><tr>
        <th style="text-align:left">Account</th><th>Key</th><th>Created</th><th>Last used</th><th>Next rotation</th><th></th></tr></thead>
        <tbody>${r.accounts.map((a) => `<tr>
          <td><b>${esc(a.username)}</b>${a.display_name && a.display_name !== a.username ? `<div style="font-size:11px;color:var(--subtext)">${esc(a.display_name)}</div>` : ""}</td>
          <td style="color:${a.key_active ? "var(--accent)" : "var(--danger)"}">${a.key_active ? "active" : "blocked"}</td>
          <td>${ts(a.key_created)}</td><td>${ts(a.key_last_used)}${a.key_last_ip ? ` <span style="color:var(--subtext)">(${esc(a.key_last_ip)})</span>` : ""}</td>
          <td>${!a.key_active ? "–" : typeof a.next_rotation === "string" ? `<span style="color:var(--warn)">${esc(a.next_rotation)}</span>`
              : a.next_rotation ? ts(a.next_rotation) : "never"}</td>
          <td style="text-align:right;white-space:nowrap">
            <button class="btn btn-sm" data-rot="${esc(a.id)}" data-name="${esc(a.username)}">New key</button>
            ${a.key_active ? `<button class="btn btn-sm btn-danger" data-blk="${esc(a.id)}" data-name="${esc(a.username)}">Block</button>` : ""}</td></tr>`).join("")}
        </tbody></table>` : `<div style="color:var(--subtext)">No API accounts yet.</div>`}`;
    pane.querySelector("[data-rotall]")?.addEventListener("click", async () => {
      if (!(await uiConfirm("Rotate all API keys?", {
        description: "Every API account gets a new key (new_api_key) on its next login. "
          + "The previous one then stays valid for the configured transition time.", okText: "Rotate all" }))) return;
      try { const res = await req("/api/apimod/accounts/rotate-all", { method: "POST" });
        window.notify?.(`${res.due} key(s) will be renewed on the next login`, "success"); drawAccounts(); }
      catch (e) { window.notify?.(e.message, "error"); }
    });
    pane.querySelectorAll("[data-rot]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await uiConfirm(`Generate a new key for “${b.dataset.name}”?`, { description: "The previous key stops working afterwards.", okText: "Generate new key", danger: true }))) return;
      try { const res = await req(`/api/apimod/accounts/${encodeURIComponent(b.dataset.rot)}/rotate`, { method: "POST" }); showKey(res.username, res.api_key); drawAccounts(); }
      catch (e) { window.notify?.(e.message, "error"); }
    }));
    pane.querySelectorAll("[data-blk]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await uiConfirm(`Block the key of “${b.dataset.name}”?`, { description: "The account can only use the API again after “New key”.", okText: "Block", danger: true }))) return;
      await req(`/api/apimod/accounts/${encodeURIComponent(b.dataset.blk)}/revoke`, { method: "POST" }); drawAccounts();
    }));
  }

  // ---------------------------------------------------------------- logins
  async function drawTokens() {
    pane.innerHTML = "Loading …";
    let r;
    try { r = await req("/api/apimod/tokens"); } catch (e) { pane.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`; return; }
    pane.innerHTML = `
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px">
        <span style="flex:1;color:var(--subtext)">${r.tokens.length} active login(s)</span>
        <button class="btn btn-danger" data-all ${r.tokens.length ? "" : "disabled"}>Expire all now</button>
      </div>
      ${r.tokens.length ? `<table class="data-table" style="width:100%"><thead><tr>
        <th style="text-align:left">User</th><th>Kind</th><th>Signed in</th><th>Last</th><th>Expires</th><th>IP</th><th></th></tr></thead>
        <tbody>${r.tokens.map((t) => `<tr>
          <td><b>${esc(t.username || "?")}</b>${t.label ? `<div style="font-size:11px;color:var(--subtext)">${esc(t.label)}</div>` : ""}</td>
          <td>${t.kind === "secure" ? "Code" : "Session"}</td><td>${ts(t.created)}</td><td>${ts(t.last_used)}</td>
          <td>${t.expires ? ts(t.expires) : "never"}</td><td>${esc(t.last_ip || "")}</td>
          <td style="text-align:right"><button class="btn btn-sm btn-danger" data-rev="${esc(t.id)}">Revoke</button></td></tr>`).join("")}
        </tbody></table>` : `<div style="color:var(--subtext)">No active logins.</div>`}`;
    pane.querySelector("[data-all]")?.addEventListener("click", async () => {
      if (!(await uiConfirm("Invalidate all API logins now?", { description: "All callers have to sign in again.", okText: "Revoke all", danger: true }))) return;
      const res = await req("/api/apimod/tokens/revoke-all", { method: "POST" });
      window.notify?.(`${res.revoked} login(s) revoked`, "success"); drawTokens();
    });
    pane.querySelectorAll("[data-rev]").forEach((b) => b.addEventListener("click", async () => {
      await req(`/api/apimod/tokens/${encodeURIComponent(b.dataset.rev)}`, { method: "DELETE" }); drawTokens();
    }));
  }

  // ---------------------------------------------------------------- log
  let filt = { username: "", status: "", path: "" };
  async function drawLog(more = null) {
    if (!more) {
      pane.innerHTML = `
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
          <input type="text" data-f="username" placeholder="User" value="${esc(filt.username)}" style="width:140px">
          <input type="text" data-f="path" placeholder="Path contains …" value="${esc(filt.path)}" style="flex:1;min-width:140px">
          <select data-f="status"><option value="">all</option><option value="ok" ${filt.status === "ok" ? "selected" : ""}>successful</option>
            <option value="error" ${filt.status === "error" ? "selected" : ""}>errors</option></select>
          <button class="btn" data-go>Filter</button>
          <button class="btn btn-danger" data-clear>Clear log</button>
        </div>
        <div style="overflow:auto"><table class="data-table" style="width:100%"><thead><tr>
          <th style="text-align:left">Time</th><th>User</th><th>Method</th><th style="text-align:left">Path</th><th>Status</th><th>ms</th><th>IP</th></tr></thead>
          <tbody data-rows></tbody></table></div>
        <div style="margin-top:8px"><button class="btn btn-sm" data-more style="display:none">Load older</button></div>`;
      pane.querySelector("[data-go]").addEventListener("click", () => {
        pane.querySelectorAll("[data-f]").forEach((el) => { filt[el.dataset.f] = el.value.trim(); }); drawLog();
      });
      pane.querySelector("[data-clear]").addEventListener("click", async () => {
        if (!(await uiConfirm("Delete the whole API log?", { okText: "Delete", danger: true }))) return;
        await req("/api/apimod/log", { method: "DELETE" }); drawLog();
      });
    }
    const q = new URLSearchParams({ limit: "200", ...filt, ...(more ? { before: String(more) } : {}) });
    let r;
    try { r = await req(`/api/apimod/log?${q}`); } catch (e) { window.notify?.(e.message, "error"); return; }
    const tbody = pane.querySelector("[data-rows]");
    tbody.insertAdjacentHTML("beforeend", r.entries.map((e) => `<tr title="${esc(e.detail || "")}">
      <td style="white-space:nowrap">${ts(e.ts)}</td><td>${esc(e.username || "–")}</td><td>${esc(e.method)}</td>
      <td style="max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><code>${esc(e.path)}</code></td>
      <td style="color:${e.status >= 400 ? "var(--danger)" : "var(--accent)"}">${e.status}</td><td>${e.ms}</td><td>${esc(e.ip || "")}</td></tr>`).join("")
      || (more ? "" : `<tr><td colspan="7" style="color:var(--subtext)">No calls yet.</td></tr>`));
    const btn = pane.querySelector("[data-more]");
    btn.style.display = r.entries.length === 200 ? "" : "none";
    btn.onclick = () => drawLog(r.entries[r.entries.length - 1].id);
  }

  show("ov");
}
