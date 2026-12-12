// traceroute.js
// -------------
// Traceroute (hops) to a host - from the backend or from a chosen client
// (needs the client right "c_terminal"; runs via the agent's normal command
// execution, so no agent update is needed). Runs as a BACKEND JOB
// (kind "network.trace"): closing the window or reloading does not abort it.
// Texts are English in the source and translated by autotrans.js.

import { api } from "/js/app/api.js";
import { esc } from "/js/app/utils.js";
import { moduleRequest } from "/js/app/modules.js";
import { registerCleanup } from "/js/app/windowmanager.js";
import { watchJobs, cancelJob, jobDuration } from "/js/app/bgjobs.js";
import { hasClientPerm } from "/js/app/state.js";

function rttColor(ms) {
  if (ms == null) return "var(--subtext)";
  if (ms < 30) return "var(--success,#3fb950)";
  if (ms < 100) return "var(--warning,#d29922)";
  return "var(--danger)";
}

export function renderTraceroute(body, win) {
  const presetTarget = win.props?.target || "";
  const presetClient = win.props?.clientId || "";

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="explorer-toolbar" style="flex-wrap:wrap;gap:8px">
        <input type="text" class="tr-target" placeholder="Host name or IP, e.g. 8.8.8.8" value="${esc(presetTarget)}" style="flex:1;min-width:150px" />
        <select class="tr-from" title="Where to trace from?"><option value="">From the backend</option></select>
        <button class="btn-primary tr-start">🛰️ Trace</button>
        <button class="btn tr-stop" style="display:none">⏹ Cancel</button>
      </div>
      <div class="tr-status" style="padding:6px 10px;font-size:12px;color:var(--subtext)"></div>
      <div class="tr-result" style="flex:1;overflow:auto;padding:4px 10px"></div>
    </div>`;

  const $ = (s) => body.querySelector(s);
  const targetEl = $(".tr-target"), fromEl = $(".tr-from"), startBtn = $(".tr-start"), stopBtn = $(".tr-stop");
  const statusEl = $(".tr-status"), resultEl = $(".tr-result");
  let job = null, stopWatch = null, watchedKey = null;

  // Clients the user may run commands on (online first).
  api.getClients().then((r) => {
    const list = (Array.isArray(r) ? r : r?.clients || [])
      .filter((c) => hasClientPerm(c.id, "c_terminal"))
      .sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || String(a.hostname).localeCompare(String(b.hostname)));
    for (const c of list) {
      const o = document.createElement("option");
      o.value = c.id;
      o.disabled = !c.online;
      o.setAttribute("data-no-i18n", "");
      o.textContent = `💻 ${c.hostname || c.id}${c.online ? "" : " (offline)"}`;
      fromEl.appendChild(o);
    }
    if (presetClient) fromEl.value = presetClient;
  }).catch(() => {});

  function hopsTable(hops) {
    if (!hops?.length) return "";
    return `<table class="data-table" style="width:100%;font-size:12px">
      <thead><tr><th style="width:50px">Hop</th><th>Address</th><th style="width:200px">Response time</th></tr></thead>
      <tbody>${hops.map((h) => {
        const avg = h.rtt?.length ? h.rtt.reduce((a, b) => a + b, 0) / h.rtt.length : null;
        return `<tr>
          <td>${h.hop}</td>
          <td data-no-i18n style="font-family:monospace">${h.ip ? esc(h.ip) : '<span style="color:var(--subtext)">* * *</span>'}</td>
          <td>${avg == null ? '<span style="color:var(--subtext)">no answer</span>'
            : `<span data-no-i18n style="color:${rttColor(avg)}">${h.rtt.map((v) => `${v} ms`).join(" · ")}</span>`}</td>
        </tr>`;
      }).join("")}</tbody></table>`;
  }

  function show() {
    const running = !!job?.running;
    startBtn.disabled = running;
    stopBtn.style.display = running ? "" : "none";
    if (!job) return;
    if (running) {
      statusEl.textContent = `${job.detail || "Tracing route …"} · ${jobDuration(job)}`;
      resultEl.innerHTML = hopsTable(job.progress?.hops);
      return;
    }
    if (job.status === "error" || job.status === "cancelled") {
      statusEl.textContent = "";
      resultEl.innerHTML = `<div style="color:var(--danger)">${esc(job.status === "error" ? job.error : "Cancelled.")}</div>`;
      return;
    }
    const res = job.result || { hops: [] };
    const last = res.hops?.[res.hops.length - 1];
    const reached = last && last.ip && !last.timeout;
    statusEl.innerHTML = `<span>${res.hops?.length || 0} hops</span> · <span>${reached ? "Target reached" : "Target not reached"}</span>`
      + ` · <span data-no-i18n>${esc(new Date(job.finished).toLocaleString())}</span>`;
    resultEl.innerHTML = hopsTable(res.hops);
  }

  function watch(key) {
    if (key === watchedKey) return;
    stopWatch?.();
    watchedKey = key;
    job = null;
    stopWatch = watchJobs({ kind: "network.trace", key }, (j) => {
      job = j;
      if (j?.meta?.target && !targetEl.value.trim()) targetEl.value = j.meta.target;
      show();
    });
  }

  async function start() {
    const target = targetEl.value.trim();
    if (!target) { statusEl.textContent = "Enter a host name or IP address."; return; }
    startBtn.disabled = true;
    try {
      const q = new URLSearchParams({ target });
      if (fromEl.value) q.set("client", fromEl.value);
      const r = await moduleRequest(`/api/network/trace/job?${q}`, { method: "POST" });
      watch(`${fromEl.value || "backend"}:${target}`);
      job = r; show();
    } catch (e) {
      startBtn.disabled = false;
      resultEl.innerHTML = `<div style="color:var(--danger)">${esc(e.message)}</div>`;
    }
  }

  stopBtn.addEventListener("click", async () => {
    if (!job?.running) return;
    try { job = await cancelJob(job.id); show(); } catch (e) { statusEl.textContent = e.message; }
  });
  startBtn.addEventListener("click", start);
  targetEl.addEventListener("keydown", (e) => { if (e.key === "Enter") start(); });
  if (win?.key) registerCleanup(win.key, () => stopWatch?.());

  if (presetTarget) setTimeout(start, 50);
  else { watch(undefined); setTimeout(() => targetEl.focus(), 50); }
}
