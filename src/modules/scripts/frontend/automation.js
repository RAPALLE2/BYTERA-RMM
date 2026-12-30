// apps/automation.js
// ------------------
// Automations: run a command/script automatically on certain clients at fixed
// intervals (e.g. updates every night).

import { state } from "/js/app/state.js";
import { api } from "/js/app/api.js";
import { esc, uiConfirm } from "/js/app/utils.js";
import { t } from "/js/app/i18n.js";
import { condenseHints } from "/js/app/help.js";
import { icon } from "./icons.js";

export function renderAutomation(body, win) {
  // Turn this page's explanatory texts into "?" icons - once right after
  // drawing and once delayed for lazily loaded sections.
  setTimeout(() => condenseHints(body), 0);
  setTimeout(() => condenseHints(body), 400);

  async function draw() {
    const clients = state.clients;
    let scripts = [];
    try { scripts = await api.getScripts(); } catch { /* ignore */ }
    // Tags and client groups as dynamic targets ("tag:<name>", "cgroup:<id>")
    let tg = { tags: [], groups: [] };
    try { tg = await (await fetch("/api/targets", { headers: { Authorization: "Bearer " + (localStorage.getItem("rmm_token") || "") } })).json(); } catch { /* ignore */ }
    const dyn = [...(tg.tags || []).map((x) => ({ v: x.token, l: `🏷️ ${x.name}`, n: x.clients.length })),
                 ...(tg.groups || []).map((x) => ({ v: x.token, l: `👥 ${x.name}`, n: x.clients.length }))];
    window.__auTargets = Object.fromEntries(dyn.map((d) => [d.v, d.l]));

    body.innerHTML = `
      <div class="settings-section">
        <h3>New automation</h3>
        <div class="form-row">
          <label>Name</label>
          <input type="text" id="au-name" placeholder="${t("u_z_b_nachtliches_update")}" />
        </div>
        <div class="form-row">
          <label>Insert a saved script (optional)</label>
          <select id="au-script">
            <option value="">— custom command —</option>
            ${scripts.map((s) => `<option value="${esc(s.command)}">${esc(s.name)}</option>`).join("")}
          </select>
        </div>
        <div class="form-row">
          <label>Command</label>
          <textarea id="au-cmd" style="min-height:56px;font-family:monospace"></textarea>
        </div>
        <div class="form-row">
          <label>Target clients</label>
          <div style="max-height:160px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:6px">
            ${dyn.length ? `<div style="font-size:11px;color:var(--subtext);margin-bottom:2px">Tags &amp; groups (members are resolved on every run)</div>
              ${dyn.map((d) => `<label style="display:block;padding:2px 0;font-size:13px">
                <input type="checkbox" class="au-client" value="${esc(d.v)}" /> ${esc(d.l)} <span style="color:var(--subtext);font-size:11px">(${d.n})</span></label>`).join("")}
              <div style="border-top:1px solid var(--border);margin:4px 0"></div>` : ""}
            ${clients.map((c) => `
              <label style="display:block;padding:2px 0;font-size:13px">
                <input type="checkbox" class="au-client" value="${c.id}" /> ${esc(c.hostname)}
              </label>`).join("") || `<span style="color:var(--subtext)">No clients.</span>`}
          </div>
        </div>
        <div class="form-row">
          <label>${t("au_run_every")}</label>
          <div style="display:flex;gap:8px">
            <input type="number" id="au-interval" value="60" min="1" style="width:100px" />
            <select id="au-unit">
              <option value="60">${t("au_minutes")}</option>
              <option value="3600">${t("au_hours")}</option>
              <option value="86400">${t("au_days")}</option>
            </select>
          </div>
        </div>
        <div id="au-error" class="form-error hidden"></div>
        <button class="btn-primary" id="au-add" style="margin-top:4px">+ Create automation</button>

        <h3 style="margin-top:24px">Active automations</h3>
        <div id="au-list"></div>
      </div>
    `;

    body.querySelector("#au-script").addEventListener("change", (e) => {
      if (e.target.value) body.querySelector("#au-cmd").value = e.target.value;
    });

    body.querySelector("#au-add").addEventListener("click", async () => {
      const name = body.querySelector("#au-name").value.trim();
      const command = body.querySelector("#au-cmd").value.trim();
      const clientIds = Array.from(body.querySelectorAll(".au-client")).filter((c) => c.checked).map((c) => c.value);
      const interval = parseInt(body.querySelector("#au-interval").value);
      const unit = parseInt(body.querySelector("#au-unit").value);
      const err = body.querySelector("#au-error");
      err.classList.add("hidden");
      if (!name || !command) { err.textContent = t("u_name_und_befehl_erforderlich"); err.classList.remove("hidden"); return; }
      if (!clientIds.length) { err.textContent = t("u_mindestens_einen_client_wahlen"); err.classList.remove("hidden"); return; }
      try {
        await api.createAutomation({ name, command, client_ids: clientIds, interval_seconds: interval * unit });
        window.notify?.("Automation created", "success");
        draw();
      } catch (e) { err.textContent = e.message; err.classList.remove("hidden"); }
    });

    loadList();
  }

  async function loadList() {
    const listEl = body.querySelector("#au-list");
    try {
      const autos = await api.getAutomations();
      if (!autos.length) {
        listEl.innerHTML = `<div style="color:var(--subtext);font-size:13px">${t("au_none")}</div>`;
        return;
      }
      listEl.innerHTML = autos.map((a) => {
        const targets = a.client_ids.map((id) => {
          if (window.__auTargets?.[id]) return esc(window.__auTargets[id]);
          if (/^(tag|cgroup):/.test(id)) return esc(id);
          const c = state.clients.find((x) => x.id === id);
          return c ? esc(c.hostname) : id.slice(0, 6);
        }).join(", ");
        const every = a.interval_seconds >= 86400 ? `${a.interval_seconds / 86400} d`
          : a.interval_seconds >= 3600 ? `${a.interval_seconds / 3600} h`
          : `${a.interval_seconds / 60} min`;
        return `
          <div class="panel" style="margin-bottom:10px">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong>${esc(a.name)}</strong>
              <span style="font-size:11px;color:${a.enabled ? "var(--accent)" : "var(--subtext)"}">
                ${a.enabled ? "● active" : "○ paused"}
              </span>
            </div>
            <pre style="background:var(--panel-2);padding:8px;border-radius:6px;margin:8px 0;font-size:12px;white-space:pre-wrap">${esc(a.command)}</pre>
            <div style="font-size:12px;color:var(--subtext)">Every ${every} · targets: ${targets || "—"}${a.last_run ? " · last: " + new Date(a.last_run).toLocaleString() : ""}</div>
            <div style="display:flex;gap:6px;margin-top:8px">
              <button class="btn" data-runs="${a.id}">${icon("list", 14)} Results</button>
              <button class="btn" data-rules="${a.id}" title="React to the output: self-repair or alert">⚡ Output rules</button>
              <button class="btn" data-toggle="${a.id}">${a.enabled ? t("au_pause") : t("au_enable")}</button>
              <button class="btn btn-danger" data-del="${a.id}">${t("delete")}</button>
            </div>
            <div class="au-runs" id="au-runs-${a.id}" style="display:none;margin-top:8px"></div>
            <div class="au-rules" id="au-rules-${a.id}" style="display:none;margin-top:8px"></div>
          </div>`;
      }).join("");

      listEl.querySelectorAll("[data-toggle]").forEach((btn) =>
        btn.addEventListener("click", async () => { await api.toggleAutomation(btn.dataset.toggle); loadList(); })
      );
      listEl.querySelectorAll("[data-del]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          if (!(await uiConfirm(t("u_automation_loschen"), { okText: t("delete"), danger: true }))) return;
          await api.deleteAutomation(btn.dataset.del); loadList();
        })
      );
      listEl.querySelectorAll("[data-rules]").forEach((btn) =>
        btn.addEventListener("click", () => {
          const box = listEl.querySelector(`#au-rules-${btn.dataset.rules}`);
          if (box.style.display === "block") { box.style.display = "none"; return; }
          box.style.display = "block";
          renderOutputRules(box, btn.dataset.rules);
        })
      );
      // Expand/collapse the result list per run
      listEl.querySelectorAll("[data-runs]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          const box = listEl.querySelector(`#au-runs-${btn.dataset.runs}`);
          if (box.style.display === "block") { box.style.display = "none"; return; }
          box.style.display = "block";
          box.innerHTML = `<div style="color:var(--subtext);font-size:12px">Loading results…</div>`;
          try {
            const { runs } = await api.getAutomationRuns(btn.dataset.runs);
            if (!runs.length) {
              box.innerHTML = `<div style="color:var(--subtext);font-size:12px">${t("au_no_runs")}</div>`;
              return;
            }
            box.innerHTML = runs.map((run) => {
              const when = new Date(run.started_at).toLocaleString();
              const okCount = run.results.filter((r) => r.ok && (r.exit_code === 0 || r.exit_code == null)).length;
              const rows = run.results.map((r) => {
                const good = r.ok && (r.exit_code === 0 || r.exit_code == null);
                const output = (r.stdout || "").trim() || (r.stderr || "").trim() || t("u_keine_ausgabe");
                return `
                  <div style="border-top:1px solid var(--border);padding:6px 0">
                    <div style="display:flex;justify-content:space-between;font-size:12px">
                      <span style="display:inline-flex;align-items:center;gap:4px">${good ? icon("check", 13) : icon("cross", 13)} <strong>${esc(r.client_hostname || r.client_id.slice(0,6))}</strong></span>
                      <span style="color:var(--subtext)">Exit ${r.exit_code ?? "—"}</span>
                    </div>
                    <pre style="background:var(--panel-2);padding:6px;border-radius:5px;margin:4px 0 0;font-size:11px;white-space:pre-wrap;max-height:140px;overflow:auto">${esc(output)}</pre>
                  </div>`;
              }).join("");
              return `
                <div class="panel" style="background:var(--panel-2);margin-bottom:8px">
                  <div style="display:flex;justify-content:space-between;font-size:12px;font-weight:600">
                    <span>${when}</span>
                    <span style="color:${okCount === run.results.length ? "var(--accent)" : "var(--danger)"}">
                      ${okCount}/${run.results.length} OK
                    </span>
                  </div>
                  ${rows}
                </div>`;
            }).join("");
          } catch (e) {
            box.innerHTML = `<div style="color:var(--danger);font-size:12px">${esc(e.message)}</div>`;
          }
        })
      );
    } catch (e) {
      listEl.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`;
    }
  }

  draw();
}

// ------------------------------------------------------------------
// Output rules of one automation: when the output (or the exit code)
// matches, run a repair command on the same device and/or notify.
// ------------------------------------------------------------------
const RULE_MODES = [
  ["contains", "Output contains"], ["not_contains", "Output does NOT contain"], ["regex", "Output matches regex"],
  ["exit_nonzero", "Exit code is not 0"], ["exit_code", "Exit code is"],
];
const trPh = (s) => (window.__rmmTranslate ? window.__rmmTranslate(s) : s);
const RULE_SOURCES = [["any", "stdout + stderr"], ["stdout", "stdout"], ["stderr", "stderr"]];
const RULE_ACTIONS = [["repair", "🔧 Run repair command"], ["alert", "🔔 Notify"], ["both", "🔧 + 🔔 Both"]];

async function renderOutputRules(box, autoId) {
  box.innerHTML = `<div style="color:var(--subtext);font-size:12px">Loading…</div>`;
  let rules = [];
  let max = 10;
  try {
    const r = await api.getAutomationOutputRules(autoId);
    rules = r.rules || [];
    max = r.max || 10;
  } catch (e) {
    box.innerHTML = `<div style="color:var(--danger);font-size:12px">${esc(e.message)}</div>`;
    return;
  }
  const opt = (list, v) => list.map(([k, l]) => `<option value="${k}" ${k === v ? "selected" : ""}>${esc(l)}</option>`).join("");

  function ruleHtml(r, i) {
    const needsText = ["contains", "not_contains", "regex"].includes(r.mode);
    const needsRepair = r.action !== "alert";
    return `
      <div class="panel" data-i="${i}" style="background:var(--panel-2);margin-bottom:8px;display:flex;flex-direction:column;gap:6px">
        <div style="display:flex;gap:6px;align-items:center">
          <input class="or-name" value="${esc(r.name || "")}" placeholder="${esc(trPh("Rule name"))}" style="flex:1" data-no-i18n />
          <button class="btn btn-sm btn-danger or-del" title="Remove">🗑️</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <select class="or-mode">${opt(RULE_MODES, r.mode || "contains")}</select>
          ${needsText ? `<input class="or-pattern" value="${esc(r.pattern || "")}" placeholder="${esc(trPh(r.mode === "regex" ? "e.g. disk.*(full|error)" : "e.g. ERROR"))}" style="flex:1;min-width:140px;font-family:monospace" data-no-i18n />
            <select class="or-source">${opt(RULE_SOURCES, r.source || "any")}</select>` : ""}
          ${r.mode === "exit_code" ? `<input type="number" class="or-code" value="${+r.code || 0}" style="width:80px" />` : ""}
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <select class="or-action">${opt(RULE_ACTIONS, r.action || "alert")}</select>
          <label style="font-size:12px;color:var(--subtext)">Cooldown (min) <input type="number" class="or-cool" min="1" max="10080" value="${+r.cooldown_min || 60}" style="width:80px" /></label>
        </div>
        ${needsRepair ? `<textarea class="or-repair" placeholder="${esc(trPh("Repair command, e.g. Restart-Service Spooler"))}" style="min-height:48px;font-family:monospace" data-no-i18n>${esc(r.repair || "")}</textarea>
          <div style="font-size:11px;color:var(--subtext)">Runs on the same device. Also usable: {{match}} (matched text), {{exit}} (exit code), {{client.hostname}} …</div>` : ""}
      </div>`;
  }

  function read() {
    return [...box.querySelectorAll("[data-i]")].map((el) => ({
      ...rules[+el.dataset.i],
      name: el.querySelector(".or-name").value.trim(),
      mode: el.querySelector(".or-mode").value,
      pattern: el.querySelector(".or-pattern")?.value ?? rules[+el.dataset.i].pattern ?? "",
      source: el.querySelector(".or-source")?.value ?? rules[+el.dataset.i].source ?? "any",
      code: +(el.querySelector(".or-code")?.value ?? rules[+el.dataset.i].code ?? 0),
      action: el.querySelector(".or-action").value,
      cooldown_min: +el.querySelector(".or-cool").value || 60,
      repair: el.querySelector(".or-repair")?.value ?? rules[+el.dataset.i].repair ?? "",
    }));
  }

  function draw(msg = "") {
    box.innerHTML = `
      <div style="font-size:12px;color:var(--subtext);margin-bottom:6px">After every run each device's output is checked. A matching rule runs a repair command on that device and/or sends a notification (trigger "Automation output rule matched").</div>
      ${rules.map(ruleHtml).join("") || `<div style="font-size:12px;color:var(--subtext);margin-bottom:6px">No rules yet.</div>`}
      <div class="or-err" style="color:var(--danger);font-size:12px;min-height:14px">${esc(msg)}</div>
      <div style="display:flex;gap:6px">
        <button class="btn btn-sm or-add" ${rules.length >= max ? "disabled" : ""}>+ Rule</button>
        <button class="btn-primary btn-sm or-save">💾 Save rules</button>
      </div>`;
    box.querySelectorAll("[data-i]").forEach((el) => {
      const i = +el.dataset.i;
      el.querySelector(".or-del").addEventListener("click", () => { rules = read(); rules.splice(i, 1); draw(); });
      el.querySelector(".or-mode").addEventListener("change", () => { rules = read(); draw(); });
      el.querySelector(".or-action").addEventListener("change", () => { rules = read(); draw(); });
    });
    box.querySelector(".or-add").addEventListener("click", () => {
      rules = read();
      rules.push({ name: "", mode: "contains", pattern: "", source: "any", action: "alert", cooldown_min: 60, repair: "" });
      draw();
    });
    box.querySelector(".or-save").addEventListener("click", async (ev) => {
      ev.target.disabled = true;
      try {
        const r = await api.setAutomationOutputRules(autoId, read());
        rules = r.rules || [];
        draw();
        window.notify?.("Output rules saved", "success");
      } catch (e) {
        rules = read();
        draw(e.message);
      }
    });
  }
  draw();
}
