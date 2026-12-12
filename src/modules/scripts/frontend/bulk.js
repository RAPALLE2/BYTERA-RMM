// apps/bulk.js
// ------------
// Bulk remote shell: run a command or a saved script on MULTIPLE selected
// clients at once. Shows the result per client.

import { state } from "/js/app/state.js";
import { api } from "/js/app/api.js";
import { attachScriptPicker } from "./scriptpicker.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { esc } from "/js/app/utils.js";
import { t } from "/js/app/i18n.js";
import { icon } from "./icons.js";

export function renderBulk(body, win) {
  async function draw() {
    // Only online clients can be addressed
    const clients = state.clients.filter((c) => c.online);

    let scripts = [];
    try { scripts = await api.getScripts(); } catch { /* ignore */ }

    body.innerHTML = `
      <div class="settings-section">
        <h3>Bulk remote shell</h3>
        <p style="color:var(--subtext);font-size:13px">
          ${t("bk_hint")}
        </p>

        <div class="form-row">
          <label>${t("bk_pick_devices", { n: clients.length })}</label>
          <div style="max-height:150px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:6px">
            <label style="display:block;padding:3px 0;font-size:13px">
              <input type="checkbox" id="bulk-all" /> <b>${t("bk_select_all")}</b>
            </label>
            ${clients.map((c) => `
              <label style="display:block;padding:3px 0;font-size:13px">
                <input type="checkbox" class="bulk-client" value="${c.id}" />
                <span class="status-dot" style="background:var(--online);display:inline-block;width:7px;height:7px;border-radius:50%"></span>
                ${esc(c.hostname)} <span style="color:var(--subtext)">(${esc(c.platform || "")})</span>
              </label>`).join("") || `<span style="color:var(--subtext)">No online devices.</span>`}
          </div>
        </div>

        <div class="form-row">
          <label>${t("bk_use_script")}</label>
          <button class="btn" id="bulk-script" style="align-self:flex-start;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${icon("script", 14)} ${t("bk_pick_script")}</button>
        </div>

        <div class="form-row">
          <label>${t("bk_command")}</label>
          <textarea id="bulk-cmd" style="min-height:60px;font-family:monospace" placeholder="e.g. hostname"></textarea>
        </div>

        <button class="btn-primary" id="bulk-run" style="margin-top:4px">${icon("bolt", 14)} ${t("bk_run_all")}</button>

        <h3 style="margin-top:24px">Results</h3>
        <div id="bulk-results"></div>
      </div>
    `;

    const allCheck = body.querySelector("#bulk-all");
    const clientChecks = () => Array.from(body.querySelectorAll(".bulk-client"));
    allCheck?.addEventListener("change", () => clientChecks().forEach((cb) => (cb.checked = allCheck.checked)));

    // Script picker (search + folder structure) fills the command field
    const detachPicker = attachScriptPicker({
      button: body.querySelector("#bulk-script"),
      scripts,
      onPick: (sc) => {
        body.querySelector("#bulk-cmd").value = sc.command;
        body.querySelector("#bulk-script").innerHTML = `${icon("script", 14)} ${esc(sc.name)}`;
      },
    });
    registerCleanup(win.key, () => detachPicker());

    // Show the running/last bulk job (also from others) again on opening
    const resultsElInit = body.querySelector("#bulk-results");
    import("/js/app/bgjobs.js").then(({ watchJobs }) => {
      let ownStart = false;
      body.querySelector("#bulk-run").addEventListener("click", () => { ownStart = true; }, { capture: true });
      const stop = watchJobs({ kind: "client.bulk_exec" }, (job) => {
        if (!job || ownStart) return;
        if (Date.now() - job.started > 6 * 3600000 && !job.running) return;
        if (job.running) showProgress(job, resultsElInit);
        else if (job.status === "done" && job.result) {
          renderResults(job.result, resultsElInit);
          resultsElInit.insertAdjacentHTML("afterbegin", `<div style="font-size:12px;color:var(--subtext);margin-bottom:6px">
            ${esc(job.title)} · ${esc(job.by || "")} · ${new Date(job.finished).toLocaleString()}</div>`);
        }
      });
      registerCleanup(win.key, () => { stop(); try { detachPicker(); } catch {} });
    }).catch(() => {});

    body.querySelector("#bulk-run").addEventListener("click", async () => {
      const selected = clientChecks().filter((cb) => cb.checked).map((cb) => cb.value);
      const command = body.querySelector("#bulk-cmd").value.trim();
      const resultsEl = body.querySelector("#bulk-results");

      if (!selected.length) { resultsEl.innerHTML = `<span style="color:var(--warn)">${t("bk_none_selected")}</span>`; return; }
      if (!command) { resultsEl.innerHTML = `<span style="color:var(--warn)">${t("bk_no_command")}</span>`; return; }
      // {{ask:..}} / {{secret:..}} are asked once for all devices; {{client.*}} is filled per device by the backend.
      const { askScriptVars } = await import("/js/app/scriptvars.js");
      const prep = await askScriptVars(command, { title: "Bulk command" });
      if (!prep) return;

      resultsEl.innerHTML = `<span style="color:var(--subtext)">${t("bk_running", { n: selected.length })}</span>`;
      try {
        // Runs as a BACKEND JOB: progress live, the result stays visible after reloading
        const results = await api.bulkExec(selected, prep.command, (job) => showProgress(job, resultsEl), true, prep.secrets);
        renderResults(results, resultsEl);
      } catch (e) {
        resultsEl.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
      }
    });
  }

  function showProgress(job, el) {
    if (!job?.running) return;
    const p = job.progress || {};
    el.innerHTML = `<div style="color:var(--subtext);display:flex;align-items:center;gap:5px">${icon("pending", 13)} ${esc(job.title)}${job.by ? " · " + esc(job.by) : ""}</div>
      <div style="height:6px;border-radius:3px;background:var(--panel-2);overflow:hidden;margin:6px 0">
        <div style="height:100%;width:${(job.pct || 0).toFixed(1)}%;background:var(--accent)"></div></div>
      <div style="font-size:12px;color:var(--subtext)">${p.done ?? 0}/${p.total ?? "?"} · ${p.ok ?? 0} ok · ${p.failed ?? 0} failed</div>`;
  }

  function renderResults(results, resultsEl) {
    // results: { clientId: {ok, stdout, stderr, code, error} }
    resultsEl.innerHTML = Object.entries(results || {}).map(([cid, r]) => {
      const client = state.clients.find((c) => c.id === cid);
      const name = client ? client.hostname : cid;
      if (r.queued) {
        return `<div class="panel" style="margin-bottom:8px">
          <strong style="color:var(--subtext)">⏳ ${esc(name)}</strong>
          <div style="color:var(--subtext);font-size:12px;margin-top:4px">Offline – queued, runs when the device is back online.</div>
        </div>`;
      }
      if (r.ok) {
        const out = (r.stdout || "").trim() || (r.stderr || "").trim() || `(Exit ${r.code})`;
        return `<div class="panel" style="margin-bottom:8px">
          <strong style="color:var(--accent);display:inline-flex;align-items:center;gap:4px">${icon("check", 14)} ${esc(name)}</strong>
          <pre style="background:var(--panel-2);padding:8px;border-radius:6px;margin-top:6px;font-size:12px;white-space:pre-wrap;overflow-x:auto">${esc(out)}</pre>
        </div>`;
      }
      return `<div class="panel" style="margin-bottom:8px">
        <strong style="color:var(--danger);display:inline-flex;align-items:center;gap:4px">${icon("cross", 14)} ${esc(name)}</strong>
        <div style="color:var(--danger);font-size:12px;margin-top:4px">${esc(r.error || t("u_fehler"))}</div>
      </div>`;
    }).join("");
  }

  draw();
}
