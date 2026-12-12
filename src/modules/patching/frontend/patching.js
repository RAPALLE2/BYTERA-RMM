// apps/patching.js
// ----------------
// Software patching: overview of the fleet, updates per client, rules of the
// automation and history.
//
// Rewritten. The old layout left the user in the dark: a
// click on "Scan now" either led to a result or to nothing
// at all, and in the second case it was impossible to tell from outside whether the
// job was running, had failed or never arrived. So now:
//
//   * Before the click it says whether the client can patch at all
//     (readiness from the backend) - the button is not just grey.
//   * During the job a real progress with phase and source.
//   * After the job a breakdown PER SOURCE, including the error text.
//     "0 updates" and "winget could not be started" no longer look
//     the same.
//   * A self-test button that tells within seconds what the problem is.
//
// About the urgency levels: only Windows Update and the security repos of
// apt/dnf deliver real classifications. Application updates via winget have
// NONE - they show as "Unclassified". That is important to see
// before arming a rule "security updates only".

import { api } from "/js/app/api.js";
import { esc, uiConfirm } from "/js/app/utils.js";
import { state, hasGlobalPerm, isAdmin } from "/js/app/state.js";
import { t } from "/js/app/i18n.js";
import { registerCleanup } from "/js/app/windowmanager.js";


// Uniform message instead of the native browser dialog alert().
const uiAlert = (m) => { window.notify?.(String(m ?? ""), "error", 9000); };

// Colors fixed, labels via t() - the levels have different names in every
// language, the color stays the same.
const LEVEL_COLORS = {
  security: "#ff4d6d", critical: "#f5a524", important: "#facc15",
  moderate: "#4da6ff", low: "#64748b", feature: "#a78bfa", other: "#7f93ad",
};
const LEVEL_ORDER = Object.keys(LEVEL_COLORS);
const levelLabel = (lvl) => t(`lvl_${lvl}`);
const levelColor = (lvl) => LEVEL_COLORS[lvl] || LEVEL_COLORS.other;

const SOURCE_LABEL = {
  "windows-update": "Windows Update", winget: "winget", apt: "apt", dnf: "dnf",
};

// Weekdays: abbreviations from the locale so they are right in every language.
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7].map((n) => [String(n),
  new Date(Date.UTC(2024, 0, n)).toLocaleDateString(undefined, { weekday: "short" })]);

const fmtTs = (ms) => ms ? new Date(Number(ms)).toLocaleString()
  : t("patch_never").toLowerCase();

// Translate the agent's phases into readable text.
// Translates only on access (PHASE_TEXT would be evaluated at module load
// time, when the language is not known yet) -> therefore functions.
const PHASE_TEXT = {
  queued: () => t("patch_ph_queued"),
  asking: () => t("patch_ph_asking"),
  scanning: () => t("patch_ph_scanning"),
  scanned: () => t("patch_ph_scanned"),
  installing: () => t("patch_ph_installing"),
  installed: () => t("patch_ph_installed"),
  done: () => t("patch_ph_done"),
  failed: () => t("patch_ph_failed"),
  lost: () => t("patch_ph_lost"),
};

export function renderPatching(body, win) {
  const canManage = isAdmin() || hasGlobalPerm("manage_patching");
  let tab = win?.props?.clientId ? "client" : "overview";
  let currentClient = win?.props?.clientId || null;
  let pollTimer = null;
  let busyText = "";

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%;background:var(--panel)">
      <div class="explorer-toolbar" style="gap:6px;flex-wrap:wrap">
        <button class="tab-btn" data-tab="overview">${t("patch_tab_overview")}</button>
        <button class="tab-btn" data-tab="client">${t("patch_tab_client")}</button>
        ${canManage ? `<button class="tab-btn" data-tab="auto">${t("patch_tab_auto")}</button>` : ""}
        <button class="tab-btn" data-tab="runs">${t("patch_tab_runs")}</button>
        <span style="flex:1"></span>
        <span id="pt-busy" style="font-size:11px;color:var(--subtext)"></span>
      </div>
      <div id="pt-body" style="flex:1;overflow:auto;padding:14px 16px 20px"></div>
    </div>`;

  const view = body.querySelector("#pt-body");
  const busyEl = body.querySelector("#pt-busy");
  body.querySelectorAll("[data-tab]").forEach((b) =>
    b.addEventListener("click", () => { tab = b.dataset.tab; draw(); }));

  const setBusy = (text) => { busyText = text || ""; busyEl.textContent = busyText; };
  const fail = (e) => {
    view.innerHTML = `<div style="color:var(--danger);font-size:13px">${esc(e.message)}</div>`;
  };

  const box = (title, inner, note = "") => `
    <div style="background:var(--panel-2);border:1px solid var(--border);border-radius:10px;
         padding:13px 15px;margin-bottom:12px">
      <strong style="font-size:13px;display:block;margin-bottom:${note ? "4px" : "9px"}">${title}</strong>
      ${note ? `<div style="font-size:11px;color:var(--subtext);margin-bottom:9px;line-height:1.45">${note}</div>` : ""}
      ${inner}
    </div>`;

  const pill = (level) => {
    const color = levelColor(level);
    return `<span style="display:inline-block;padding:1px 7px;border-radius:99px;
      font-size:10px;background:${color}22;color:${color};
      border:1px solid ${color}55;white-space:nowrap">${levelLabel(level)}</span>`;
  };

  const banner = (text, color) => `
    <div style="background:${color}18;border:1px solid ${color}55;border-radius:8px;
         padding:9px 12px;margin-bottom:12px;font-size:12px;line-height:1.5">${text}</div>`;

  function draw() {
    body.querySelectorAll("[data-tab]").forEach((b) =>
      b.classList.toggle("active", b.dataset.tab === tab));
    view.innerHTML = `<div style="color:var(--subtext);font-size:13px">${t("todo_loading")}</div>`;
    ({ overview: drawOverview, client: drawClient, auto: drawAuto,
       runs: drawRuns }[tab] || drawOverview)();
  }

  // ---------------------------------------------------------------
  // Overview
  // ---------------------------------------------------------------

  async function drawOverview() {
    let ov;
    try { ov = await api.getPatchOverview(); } catch (e) { return fail(e); }

    const levels = LEVEL_ORDER
      .map((l) => ({ key: l, n: ov.by_level[l] || 0, label: levelLabel(l), color: levelColor(l) }))
      .filter((l) => l.n > 0);
    const maxLevel = Math.max(1, ...levels.map((l) => l.n));

    view.innerHTML = `
      ${ov.unsupported_clients ? banner(t("patch_unsupported_banner", { n: ov.unsupported_clients }), "#f5a524") : ""}

      <div style="display:flex;gap:10px;margin-bottom:12px;flex-wrap:wrap">
        ${[[t("patch_open"), ov.total, "#4da6ff"],
           [t("patch_clients_affected"), ov.affected_clients, "#f5a524"],
           [t("patch_never"), ov.never_scanned, "#7f93ad"]].map(([l, v, c]) => `
          <div style="flex:1;min-width:120px;background:var(--panel-2);border:1px solid var(--border);
               border-radius:10px;padding:11px 13px">
            <div style="font-size:22px;font-weight:600;color:${c}">${v}</div>
            <div style="font-size:11px;color:var(--subtext)">${l}</div>
          </div>`).join("")}
      </div>

      ${box(t("patch_by_level"),
        levels.length ? `<div style="display:flex;flex-direction:column;gap:6px">
          ${levels.map((l) => `
            <div style="display:flex;align-items:center;gap:9px">
              <span style="width:110px;font-size:12px">${l.label}</span>
              <div style="flex:1;height:9px;background:var(--panel);border-radius:99px;overflow:hidden">
                <div style="width:${(l.n / maxLevel) * 100}%;height:100%;background:${l.color}"></div>
              </div>
              <span style="width:38px;text-align:right;font-size:12px">${l.n}</span>
            </div>`).join("")}
        </div>` : `<div style="font-size:12px;color:var(--subtext)">${t("patch_none_open")}</div>`,
        t("patch_level_note"))}

      ${box(t("patch_clients"),
        `<table style="width:100%;border-collapse:collapse;font-size:12px">
          <tr style="color:var(--subtext);font-size:11px;text-align:left">
            <th style="padding:3px 0">${t("patch_col_client")}</th><th>${t("patch_col_open")}</th>
            <th>${t("patch_col_security")}</th><th>${t("patch_col_lastscan")}</th>
            <th>${t("patch_col_auto")}</th><th></th></tr>
          ${ov.clients.map((c) => {
            const unsupported = c.online && (c.patch_protocol || 0) < 2;
            return `<tr>
            <td style="padding:5px 0;border-bottom:1px solid var(--border)">
              ${c.online ? "🟢" : "⚫"} ${esc(c.hostname || c.id)}
              ${unsupported ? `<span title="${t("patch_unsupported_tip")}" style="color:#f5a524">⚠</span>` : ""}</td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border)">${c.patch_count || 0}</td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border);
                color:${(c.patch_security || 0) ? "var(--danger)" : "inherit"}">${c.patch_security || 0}</td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border);color:var(--subtext)">${fmtTs(c.patch_last_scan)}</td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border);color:var(--subtext)">${
              { global: t("patch_mode_global"), on: t("patch_mode_on"), off: t("patch_mode_off") }[c.patch_policy || "global"]}</td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border);text-align:right">
              <button class="btn btn-sm" data-open="${esc(c.id)}"
>${t("patch_open_btn")}</button></td>
          </tr>`; }).join("")}
        </table>`)}`;

    view.querySelectorAll("[data-open]").forEach((b) =>
      b.addEventListener("click", () => {
        currentClient = b.dataset.open; tab = "client"; draw();
      }));
  }

  // ---------------------------------------------------------------
  // Ein Client
  // ---------------------------------------------------------------

  // Progress display of a running job.
  function jobBox(job) {
    if (!job || !job.running) return "";
    const phase = PHASE_TEXT[job.phase]?.() || job.phase || "";
    const detail = job.detail ? ` – ${esc(job.detail)}` : "";
    const pct = job.total ? Math.round((job.done / job.total) * 100) : null;
    return `
      <div style="background:var(--panel-2);border:1px solid var(--border);border-radius:10px;
           padding:11px 14px;margin-bottom:12px">
        <div style="font-size:12px;margin-bottom:7px">
          <strong>${job.kind === "fullupgrade" ? "OS full upgrade" : job.kind === "apply" ? t("patch_job_apply") : t("patch_job_scan")}</strong>
          – ${esc(phase)}${detail}${pct !== null ? ` (${job.done}/${job.total})` : ""}
        </div>
        <div style="height:6px;background:var(--panel);border-radius:99px;overflow:hidden">
          <div style="height:100%;background:#4da6ff;width:${pct === null ? 100 : pct}%;
               ${pct === null ? "opacity:.35" : ""}"></div>
        </div>
        ${job.kind === "fullupgrade" ? logPre(job.log, 14) : ""}
      </div>`;
  }

  // Log of an OS full upgrade (last lines; the whole log after the end).
  function logPre(lines, max) {
    const l = (lines || []).slice(-max);
    if (!l.length) return "";
    return `<pre data-no-i18n style="margin:8px 0 0;max-height:${max > 20 ? 320 : 220}px;overflow:auto;font-size:11px;
      line-height:1.4;background:var(--panel);border:1px solid var(--border);border-radius:6px;padding:6px 8px;white-space:pre-wrap">${esc(l.join("\n"))}</pre>`;
  }

  function fullLogBox(job) {
    if (!job || job.running || job.kind !== "fullupgrade" || !(job.log || []).length) return "";
    return `<details style="margin-bottom:12px"><summary style="cursor:pointer;font-size:12px">
      ${job.error ? "⚠️" : "✅"} <span>Log of the last OS full upgrade</span> <span data-no-i18n>(${esc(job.detail || job.error || "")})</span></summary>
      ${logPre(job.log, 400)}</details>`;
  }

  // Breakdown per source - the real gain compared to before.
  function sourceBox(job) {
    if (!job || job.running || !(job.sources || []).length) return "";
    return box(t("patch_sources_title"),
      `<table style="width:100%;border-collapse:collapse;font-size:12px">
        ${job.sources.map((s) => `<tr>
          <td style="padding:4px 0;border-bottom:1px solid var(--border);width:150px">
            ${esc(SOURCE_LABEL[s.source] || s.source || "?")}</td>
          <td style="padding:4px 0;border-bottom:1px solid var(--border)">
            ${s.ok
              ? `<span style="color:var(--subtext)">${t("patch_source_ok", { n: s.count ?? 0 })}${s.note ? ` – ${esc(s.note)}` : ""}</span>`
              : `<span style="color:var(--danger)">${esc(s.error || t("error"))}</span>`}
          </td></tr>`).join("")}
      </table>`,
      t("patch_sources_note"));
  }

  function readinessBanner(r) {
    if (!r || r.reason === "ok") return "";
    const color = r.ready ? "#f5a524" : "#ff4d6d";
    const caps = r.capabilities || {};
    const extra = caps.protocol
      ? ` <span style="color:var(--subtext)">(${t("patch_protocol")} ${caps.protocol}${
          caps.agent_version ? `, Agent ${esc(caps.agent_version)}` : ""})</span>`
      : "";
    return banner(`${esc(r.message)}${extra}`, color);
  }

  // Polls the progress until the job is done. No endless run:
  // it gives up after 30 minutes so no timer keeps running unnoticed.
  function pollJob(clientId) {
    const started = Date.now();
    const tick = async () => {
      let job = null;
      try { job = await api.getPatchJob(clientId); } catch { job = null; }

      // Abort only when the backend KNOWS the job. An empty
      // answer means "not registered yet", not "already done" -
      // this confusion was the reason why the progress used to
      // vanish right away.
      if (job && job.known && !job.running) {
        setBusy("");
        if (job.error) {
          await uiConfirm(t("patch_failed"), { description: job.error, okText: "OK" });
        } else if (job.kind === "scan") {
          window.notify?.(t("patch_found", { n: job.found ?? 0 }), "success", 4000);
        } else if (job.kind === "apply") {
          window.notify?.(job.detail || t("patch_done"), "success", 6000);
        } else if (job.kind === "fullupgrade") {
          window.notify?.(`${job.detail || t("patch_done")} – search for updates again to refresh the list.`, "success", 9000);
        }
        draw();
        return;
      }
      if (job && job.running) {
        const phase = PHASE_TEXT[job.phase]?.() || job.phase || "";
        setBusy(`${phase}${job.detail ? ` – ${job.detail}` : ""}`);
        const el = view.querySelector("#pt-job");
        if (el) el.outerHTML = `<div id="pt-job">${jobBox(job)}</div>`;
      }
      const limit = job?.kind === "fullupgrade" ? 7 * 3600000 : 1800000;
      if (Date.now() - started > limit) { setBusy(""); draw(); return; }
      pollTimer = setTimeout(tick, 2000);
    };
    // Wait briefly: the background task needs a blink of an eye
    // before it shows up in the status endpoint.
    pollTimer = setTimeout(tick, 600);
  }

  async function drawClient() {
    const clients = state.clients || [];
    if (!currentClient && clients.length) currentClient = clients[0].id;
    if (!currentClient) {
      view.innerHTML = box("Client",
        `<div style="font-size:12px;color:var(--subtext)">${t("patch_none_open")}</div>`);
      return;
    }

    let data;
    try { data = await api.getClientPatches(currentClient); } catch (e) { return fail(e); }
    const c = data.client;
    const patches = data.patches || [];
    const ready = data.readiness || {};
    const job = data.job || {};
    const canRun = ready.ready && !job.running;
    // offline: scan/install go into the device's offline queue
    const canQueue = ready.reason === "offline" && !job.running;

    view.innerHTML = `
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:12px;flex-wrap:wrap">
        <select id="pt-client" style="min-width:180px">
          ${clients.map((x) => `<option value="${esc(x.id)}" ${x.id === currentClient ? "selected" : ""}>${esc(x.hostname || x.id)}</option>`).join("")}
        </select>
        <button class="btn" id="pt-scan" ${canRun || canQueue ? "" : "disabled"} ${canQueue ? `title="Offline – queued, runs when the device is back"` : ""}>${t("patch_scan_btn")}${canQueue ? " ⏳" : ""}</button>
        <button class="btn-primary" id="pt-all" 
          ${(canRun || canQueue) && patches.length ? "" : "disabled"}>${t("patch_install_all")}${canQueue ? " ⏳" : ""}</button>
        <button class="btn" id="pt-full" ${c.online && !job.running ? "" : "disabled"}
          title="Install everything the operating system offers (Windows Update / apt full-upgrade, dnf, zypper, pacman, apk)">🚀 OS full upgrade</button>
        <button class="btn" id="pt-test" ${c.online ? "" : "disabled"}>${t("patch_selftest")}</button>
        <span style="font-size:11px;color:var(--subtext)">
          ${t("patch_lastscan", { date: fmtTs(c.patch_last_scan) })}${c.online ? "" : t("patch_offline")}</span>
      </div>

      <div id="pt-full-box" style="display:none;background:var(--panel-2);border:1px solid var(--border);border-radius:10px;padding:11px 14px;margin-bottom:12px;font-size:12px">
        <div style="margin-bottom:8px"><strong>OS full upgrade</strong> – <span>installs all available operating system updates at once, without a selection.</span></div>
        <label style="display:flex;gap:6px;align-items:center;margin:4px 0"><input type="checkbox" id="pt-full-reboot"> <span>Restart automatically if needed (after 60 s)</span></label>
        ${/win/i.test(c.platform || "") ? `
        <label style="display:flex;gap:6px;align-items:center;margin:4px 0"><input type="checkbox" id="pt-full-winget"> <span>Also update all applications (winget)</span></label>
        <label style="display:flex;gap:6px;align-items:center;margin:4px 0"><input type="checkbox" id="pt-full-drivers"> <span>Also install driver updates</span></label>` : ""}
        <div style="display:flex;gap:8px;margin-top:8px">
          <button class="btn-primary" id="pt-full-go">▶ Start</button>
          <button class="btn" id="pt-full-cancel">Cancel</button>
        </div>
      </div>
      ${readinessBanner(ready)}
      <div id="pt-job">${jobBox(job)}</div>
      ${fullLogBox(job)}

      ${c.patch_reboot ? banner(t("patch_reboot_warn"), "#f5a524") : ""}

      ${patches.length ? `
        <table style="width:100%;border-collapse:collapse;font-size:12px">
          <tr style="color:var(--subtext);font-size:11px;text-align:left">
            <th style="padding:3px 0;width:26px"></th><th>${t("patch_col_name")}</th>
            <th>${t("patch_col_level")}</th><th>${t("patch_col_version")}</th>
            <th>${t("patch_col_source")}</th><th></th></tr>
          ${patches.map((p) => `<tr>
            <td style="padding:5px 0;border-bottom:1px solid var(--border)">
              <input type="checkbox" data-sel="${esc(p.id)}" checked></td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border)">
              ${esc(p.name)}${p.needs_reboot ? ` <span title="${t("patch_reboot_tip")}">⟳</span>` : ""}</td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border)">${pill(p.level)}</td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border);color:var(--subtext)">
              ${esc(p.current_version || "—")} → ${esc(p.available_version || "?")}</td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border);color:var(--subtext)">
              ${esc(SOURCE_LABEL[p.source] || p.source)}</td>
            <td style="padding:5px 0;border-bottom:1px solid var(--border);text-align:right;white-space:nowrap">
              <button class="btn btn-sm" data-one="${esc(p.id)}" 
                ${canRun || canQueue ? "" : "disabled"}>${t("patch_install_one")}</button>
              <button class="btn btn-sm" data-skip="${esc(p.id)}" 
                title="${t("patch_skip_tip")}">${t("patch_skip")}</button>
            </td></tr>`).join("")}
        </table>
        <div style="margin-top:10px">
          <button class="btn" id="pt-sel" ${canRun || canQueue ? "" : "disabled"}>${t("patch_install_selected")}</button>
        </div>`
        : `<div style="font-size:12px;color:var(--subtext);margin-bottom:12px">
             ${c.patch_last_scan ? t("patch_none_open") : t("patch_never_scanned")}</div>`}

      <div style="margin-top:14px">${sourceBox(job)}</div>

      ${data.auto_rule ? `<div style="font-size:11px;color:var(--subtext)">
          ${t("patch_auto_on", { origin: data.auto_rule.scope === "global" ? t("patch_auto_global") : t("patch_auto_own"), n: data.auto_preview.length })}</div>`
        : `<div style="font-size:11px;color:var(--subtext)">${t("patch_auto_off")}</div>`}`;

    view.querySelector("#pt-client").addEventListener("change", (e) => {
      clearTimeout(pollTimer);
      currentClient = e.target.value;
      draw();
    });

    // If something is already running on opening, it is followed at once.
    if (job.running) pollJob(currentClient);

    view.querySelector("#pt-scan")?.addEventListener("click", async () => {
      const id = currentClient;
      setBusy(t("patch_scanning"));
      try {
        const r = await api.scanPatches(id);
        if (r.queued) {
          setBusy("");
          window.notify?.(`${c.hostname}: update search queued – runs when the device is back online.`, "info", 8000);
          return;
        }
        if (r.already_running) window.notify?.(t("patch_already_running"), "info", 5000);
        if (r.hint) window.notify?.(r.hint, "warn", 8000);
      } catch (e) {
        setBusy("");
        return uiConfirm(t("patch_cannot_scan"), { description: e.message, okText: "OK" });
      }
      pollJob(id);
    });

    const fullBox = view.querySelector("#pt-full-box");
    view.querySelector("#pt-full")?.addEventListener("click", () => {
      fullBox.style.display = fullBox.style.display === "none" ? "" : "none";
    });
    view.querySelector("#pt-full-cancel")?.addEventListener("click", () => { fullBox.style.display = "none"; });
    view.querySelector("#pt-full-go")?.addEventListener("click", async () => {
      const opts = {
        reboot: !!view.querySelector("#pt-full-reboot")?.checked,
        winget: !!view.querySelector("#pt-full-winget")?.checked,
        drivers: !!view.querySelector("#pt-full-drivers")?.checked,
      };
      if (!await uiConfirm(`OS full upgrade: ${c.hostname}?`, {
        description: opts.reboot ? "All available updates are installed. The device restarts automatically if needed."
          : "All available updates are installed. The device does not restart by itself." })) return;
      fullBox.style.display = "none";
      setBusy("OS full upgrade started");
      try { await api.patchFullUpgrade(currentClient, opts); }
      catch (e) {
        setBusy("");
        return uiConfirm("OS full upgrade", { description: e.message, okText: "OK" });
      }
      pollJob(currentClient);
    });

    view.querySelector("#pt-test")?.addEventListener("click", async () => {
      setBusy(t("patch_selftest_running"));
      let r;
      try { r = await api.patchSelftest(currentClient); }
      catch (e) {
        setBusy("");
        return uiConfirm(t("patch_selftest"), { description: e.message, okText: "OK" });
      }
      setBusy("");
      const caps = r.capabilities || {};
      const lines = (r.checks || [])
        .map((ch) => `${ch.ok ? "OK   " : "ERROR"}${ch.name}: ${ch.detail || ""}`).join("\n");
      await uiConfirm(t("patch_selftest"), {
        description:
          `${t("patch_protocol")} ${caps.protocol || "?"} · Agent ${caps.agent_version || "?"}\n`
          + `${t("patch_col_source")}: ${(caps.sources || []).join(", ") || "—"}\n\n${lines}`,
        okText: "OK" });
    });

    const selected = () => patches
      .filter((p) => view.querySelector(`[data-sel="${CSS.escape(p.id)}"]`)?.checked)
      .map((p) => ({ uid: p.uid, source: p.source, name: p.name }));

    const install = async (items, label) => {
      if (!items.length) return uiConfirm(t("patch_nothing_selected"), { okText: "OK" });
      if (!await uiConfirm(t("patch_install_q", { n: items.length, host: c.hostname }), {
        description: t("patch_install_note") })) return;
      setBusy(t("patch_installing", { what: label }));
      try {
        const r = await api.applyPatches(currentClient, items);
        if (r?.queued) {
          setBusy("");
          window.notify?.(`${c.hostname}: installation queued – runs when the device is back online.`, "info", 8000);
          return;
        }
      } catch (e) {
        setBusy("");
        return uiConfirm(t("patch_failed"), { description: e.message, okText: "OK" });
      }
      // The installation keeps running in the background - even if this
      // window is closed in between.
      pollJob(currentClient);
    };

    view.querySelector("#pt-all")?.addEventListener("click", () =>
      install(patches.map((p) => ({ uid: p.uid, source: p.source, name: p.name })),
              t("patch_install_all")));
    view.querySelector("#pt-sel")?.addEventListener("click", () =>
      install(selected(), t("patch_install_selected")));
    view.querySelectorAll("[data-one]").forEach((b) => b.addEventListener("click", () => {
      const p = patches.find((x) => x.id === b.dataset.one);
      install([{ uid: p.uid, source: p.source, name: p.name }], p.name);
    }));
    view.querySelectorAll("[data-skip]").forEach((b) => b.addEventListener("click", async () => {
      try { await api.excludePatch(b.dataset.skip, true); } catch (e) { return uiAlert(e.message); }
      draw();
    }));
  }

  // ---------------------------------------------------------------
  // Automation
  // ---------------------------------------------------------------

  async function drawAuto() {
    let rules;
    try { rules = await api.getPatchRules(); } catch (e) { return fail(e); }
    const g = rules.global;
    const levels = new Set((g.levels || "").split(",").filter(Boolean));
    const days = new Set((g.weekdays || "").split(",").filter(Boolean));

    view.innerHTML = `
      ${box(t("patch_switch"),
        `<label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer">
          <input type="checkbox" id="pt-switch" ${rules.global_enabled ? "checked" : ""}>
          ${t("patch_switch_label")}
        </label>`,
        t("patch_switch_note"))}

      ${box(t("patch_global_rule"),
        `<div style="display:flex;flex-direction:column;gap:11px">
          <div>
            <div style="font-size:11px;color:var(--subtext);margin-bottom:4px">${t("patch_levels_label")}</div>
            <div style="display:flex;gap:7px;flex-wrap:wrap">
              ${LEVEL_ORDER.map((l) => `
                <label style="display:flex;align-items:center;gap:4px;font-size:11px;cursor:pointer">
                  <input type="checkbox" data-lvl="${l}" ${levels.has(l) ? "checked" : ""}>
                  ${levelLabel(l)}</label>`).join("")}
            </div>
          </div>
          <div>
            <div style="font-size:11px;color:var(--subtext);margin-bottom:4px">${t("patch_window")}</div>
            <div style="display:flex;gap:7px;align-items:center;flex-wrap:wrap">
              <input type="time" id="pt-ws" value="${esc(g.window_start || "02:00")}">
              <span style="font-size:12px;color:var(--subtext)">${t("patch_window_to")}</span>
              <input type="time" id="pt-we" value="${esc(g.window_end || "05:00")}">
              <span style="font-size:10px;color:var(--subtext)">${t("patch_window_hint")}</span>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:7px">
              ${WEEKDAYS.map(([n, l]) => `
                <label style="display:flex;align-items:center;gap:3px;font-size:11px;cursor:pointer">
                  <input type="checkbox" data-day="${n}" ${days.has(n) ? "checked" : ""}> ${l}</label>`).join("")}
            </div>
          </div>
          <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center">
            <label style="font-size:12px;display:flex;align-items:center;gap:6px">
              ${t("patch_interval")}
              <input type="number" min="1" id="pt-int" value="${g.scan_interval_hours || 24}"
                style="width:62px;text-align:right"> ${t("privacy_hours")}
            </label>
            <label style="font-size:12px;display:flex;align-items:center;gap:6px;cursor:pointer">
              <input type="checkbox" id="pt-reboot" ${g.auto_reboot ? "checked" : ""}>
              ${t("patch_autoreboot")}
            </label>
          </div>
          <div>
            <div style="font-size:11px;color:var(--subtext);margin-bottom:4px">${t("patch_exclusions")}</div>
            <input id="pt-excl" value="${esc(g.exclusions || "")}" placeholder="e.g. Oracle.JavaRuntimeEnvironment"
              style="width:100%">
          </div>
          <div style="display:flex;gap:8px">
            <button class="btn-primary" id="pt-save">${t("save")}</button>
            <button class="btn" id="pt-now">${t("patch_run_now")}</button>
          </div>
        </div>`,
        t("patch_rule_note"))}

      ${box(t("patch_mode_per_client"),
        `<table style="width:100%;border-collapse:collapse;font-size:12px">
          ${(state.clients || []).map((c) => `<tr>
            <td style="padding:4px 0;border-bottom:1px solid var(--border)">${esc(c.hostname || c.id)}</td>
            <td style="padding:4px 0;border-bottom:1px solid var(--border);text-align:right">
              <select class="input-sm" data-policy="${esc(c.id)}">
                ${[["global", t("patch_mode_global")], ["on", t("patch_mode_on")], ["off", t("patch_mode_off")]].map(([v, l]) =>
                  `<option value="${v}" ${(c.patch_policy || "global") === v ? "selected" : ""}>${l}</option>`).join("")}
              </select></td>
          </tr>`).join("")}
        </table>`,
        t("patch_mode_note"))}`;

    view.querySelector("#pt-switch").addEventListener("change", async (e) => {
      try { await api.setPatchGlobalSwitch(e.target.checked); }
      catch (err) { uiAlert(err.message); draw(); }
    });
    view.querySelector("#pt-save").addEventListener("click", async () => {
      const values = {
        enabled: true,
        levels: LEVEL_ORDER.filter((l) => view.querySelector(`[data-lvl="${l}"]`).checked).join(","),
        weekdays: WEEKDAYS.map(([n]) => n).filter((n) => view.querySelector(`[data-day="${n}"]`).checked).join(","),
        window_start: view.querySelector("#pt-ws").value || "02:00",
        window_end: view.querySelector("#pt-we").value || "05:00",
        scan_interval_hours: parseInt(view.querySelector("#pt-int").value, 10) || 24,
        auto_reboot: view.querySelector("#pt-reboot").checked,
        exclusions: view.querySelector("#pt-excl").value,
      };
      if (!values.levels) return uiAlert(t("patch_need_level"));
      try {
        await api.savePatchGlobalRule(values);
        window.notify?.(t("patch_rule_saved"), "success");
      } catch (e) { uiAlert(e.message); }
      draw();
    });
    view.querySelector("#pt-now").addEventListener("click", async () => {
      setBusy(t("patch_auto_running"));
      try {
        const r = await api.runPatchAuto();
        await uiConfirm(t("patch_cycle_done"), {
          description: t("patch_cycle_result", {
            scanned: r.scanned, patched: r.patched, errors: r.errors })
            + (r.skipped ? `\n${t("patch_cycle_skipped", { n: r.skipped })}` : ""),
          okText: "OK" });
      } catch (e) { uiAlert(e.message); }
      setBusy("");
    });
    view.querySelectorAll("[data-policy]").forEach((sel) =>
      sel.addEventListener("change", async () => {
        try {
          await api.setPatchPolicy(sel.dataset.policy, sel.value);
          const c = (state.clients || []).find((x) => x.id === sel.dataset.policy);
          if (c) c.patch_policy = sel.value;
        } catch (e) { uiAlert(e.message); draw(); }
      }));
  }

  // ---------------------------------------------------------------
  // History
  // ---------------------------------------------------------------

  // Result cell as a function of its own: the nesting of template
  // literal + t() object argument is no longer readable inline (and breaks).
  function runResult(r) {
    if (!r.finished_at) {
      return `<span style="color:var(--subtext)">${t("patch_running")}</span>`;
    }
    const err = r.failed
      ? `, <span style="color:var(--danger)">${t("patch_errors", { n: r.failed })}</span>`
      : "";
    return `${r.installed} ok${err}${r.needs_reboot ? " ⟳" : ""}`;
  }

  async function drawRuns() {
    let runs;
    try { runs = await api.getPatchRuns(); } catch (e) { return fail(e); }
    if (!runs.length) {
      view.innerHTML = box(t("patch_history"),
        `<div style="font-size:12px;color:var(--subtext)">${t("patch_no_runs")}</div>`);
      return;
    }
    view.innerHTML = box(t("patch_history"),
      `<table style="width:100%;border-collapse:collapse;font-size:12px">
        <tr style="color:var(--subtext);font-size:11px;text-align:left">
          <th style="padding:3px 0">${t("patch_col_when")}</th><th>${t("patch_col_client")}</th>
          <th>${t("patch_col_trigger")}</th><th>${t("patch_col_result")}</th></tr>
        ${runs.map((r) => `<tr>
          <td style="padding:5px 0;border-bottom:1px solid var(--border)">${fmtTs(r.started_at)}</td>
          <td style="padding:5px 0;border-bottom:1px solid var(--border)">${esc(r.hostname || r.client_id)}</td>
          <td style="padding:5px 0;border-bottom:1px solid var(--border);color:var(--subtext)">
            ${r.trigger === "auto" ? t("patch_trigger_auto") : `👤 ${esc(r.actor || "")}`}</td>
          <td style="padding:5px 0;border-bottom:1px solid var(--border)">
            ${runResult(r)}
            ${r.detail ? `<div style="font-size:10px;color:var(--subtext);margin-top:2px">${esc(String(r.detail).slice(0, 300))}</div>` : ""}
          </td></tr>`).join("")}
      </table>`);
  }

  if (win?.key) registerCleanup(win.key, () => clearTimeout(pollTimer));

  draw();
}
