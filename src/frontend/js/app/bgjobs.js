// bgjobs.js (Core)
// ----------------
// Frontend side of the background jobs (backend: app/bgjobs.py).
//
// BASIC RULE: tasks run in the backend. An app only starts a job and
// then SHOWS what the backend reports. Reloading, a second window or
// another user see the same job - nothing depends on this page.
//
//   // Start a task and wait for the result (as convenient as before):
//   const res = await runJob("/api/clients/bulk-exec", { method: "POST", body: {...},
//                            onUpdate: (job) => status.textContent = job.detail });
//
//   // When opening an app show a running/last job again:
//   const stop = watchJobs({ kind: "patch.scan", key: clientId }, (job) => {...});
//   stop();      // when the window closes
//
// Live: socket event "bgjob:update" only reports {id, kind, key, rev}; the
// details come via REST (the permissions are checked there). If the socket
// fails, a slow fallback rhythm polls as long as a job is running.
// All jobs are also shown by the task display in the taskbar (jobtray.js).

import { moduleRequest } from "./modules.js";
import { dashboardSocket } from "./socket.js";

export const fetchJob = (id) => moduleRequest(`/api/bgjobs/${encodeURIComponent(id)}`);

export async function listJobs({ kind, key, running = false, history = false, limit } = {}) {
  const q = new URLSearchParams();
  if (kind) q.set("kind", kind);
  if (key != null) q.set("key", key);
  if (running) q.set("running", "1");
  if (history) q.set("history", "1");
  if (limit) q.set("limit", String(limit));
  return (await moduleRequest(`/api/bgjobs?${q}`)).jobs || [];
}

export const cancelJob = (id) =>
  moduleRequest(`/api/bgjobs/${encodeURIComponent(id)}/cancel`, { method: "POST" });

/** Duration of a job, readable ("12 s", "3 min", "1.2 h"). */
export function jobDuration(job) {
  const end = job.finished || Date.now();
  const sec = Math.max(0, Math.round((end - job.started) / 1000));
  if (sec < 90) return `${sec} s`;
  if (sec < 5400) return `${Math.round(sec / 60)} min`;
  return `${(sec / 3600).toFixed(1)} h`;
}

/** Short status text of a job ("running · 42 % · details"). */
export function jobStatusText(job) {
  if (!job) return "";
  if (job.running) {
    return [job.cancel_requested ? "cancelling …" : "running",
      job.pct != null ? `${Math.round(job.pct)} %` : "", job.detail].filter(Boolean).join(" · ");
  }
  if (job.status === "error") return `Error: ${job.error || "?"}`;
  if (job.status === "cancelled") return `cancelled${job.cancelled_by ? " by " + job.cancelled_by : ""}`;
  return `done (${jobDuration(job)})`;
}

/** Waits until the job is done; onUpdate(job) on every change. */
export function waitJob(id, onUpdate) {
  return new Promise((resolve) => {
    let stop = null;
    stop = watchJobs({ id }, (job) => {
      if (!job) return;
      try { onUpdate?.(job); } catch (e) { console.error(e); }
      if (!job.running) { stop?.(); resolve(job); }
    });
  });
}

/** For own fetch helpers: append ?background=1 to changing calls. */
export function withBackground(url, method = "GET") {
  if ((method || "GET").toUpperCase() === "GET" || /[?&]background=/.test(url)) return url;
  return url + (url.includes("?") ? "&" : "?") + "background=1";
}

/** For own fetch helpers: if the answer is a job, wait live for the result
 *  (error -> exception); otherwise return the answer unchanged. */
export async function resolveJob(data, onJob) {
  if (!(data && data.job === true && data.id)) return data;
  try { onJob?.(data); } catch (e) { console.error(e); }
  const job = data.running ? await waitJob(data.id, onJob) : await fetchJob(data.id);
  if (job.status === "error") throw new Error(job.error || "Error");
  if (job.status === "cancelled") throw new Error(`Cancelled${job.cancelled_by ? " by " + job.cancelled_by : ""}`);
  return job.result !== undefined ? job.result : (await fetchJob(job.id)).result;
}

/**
 * Start a task as a backend job and wait for the result.
 * path: endpoint (gets ?background=1); opts: {method, body, onUpdate}.
 * Returns the result like the direct answer used to; error -> exception.
 * The job keeps running in the backend even if this page is closed.
 */
export async function runJob(path, { method = "POST", body, onUpdate } = {}) {
  const url = path + (path.includes("?") ? "&" : "?") + "background=1";
  const started = await moduleRequest(url, {
    method, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
  });
  if (!started || !started.job || !started.id) return started;   // the endpoint is not a job (yet)
  try { onUpdate?.(started); } catch (e) { console.error(e); }
  const job = started.running ? await waitJob(started.id, onUpdate) : await fetchJob(started.id);
  if (job.status === "error") throw new Error(job.error || "Error");
  if (job.status === "cancelled") {
    const err = new Error(`Cancelled${job.cancelled_by ? " by " + job.cancelled_by : ""}`);
    err.cancelled = true;
    throw err;
  }
  if (job.result === undefined) return (await fetchJob(job.id)).result;
  return job.result;
}

/**
 * Watches a job.
 *   {id}         exactly this job
 *   {kind, key}  the running job, otherwise the last finished one (also from the history)
 *   {kind}       the newest job of this kind (any key)
 * onJob(job | null) on every change. Returns: function to unsubscribe.
 */
export function watchJobs({ id: fixedId, kind, key }, onJob) {
  let current = null;            // last reported job
  let stopped = false;
  let inflight = null, again = false, pendingId = null;
  let timer = null;

  async function refresh(id) {
    if (stopped) return;
    if (inflight) { again = true; pendingId = id || pendingId; return; }
    inflight = (async () => {
      try {
        let job = null;
        const want = fixedId || id;
        if (want) job = await fetchJob(want);
        else {
          const jobs = await listJobs({ kind, key, history: true, limit: 5 });
          const pick = jobs.find((j) => j.running) || jobs[0];
          job = pick ? await fetchJob(pick.id) : null;
        }
        if (stopped) return;
        // An old run does not displace a newer running one.
        if (job && current && job.id !== current.id && current.running
            && job.started < current.started) return;
        current = job;
        onJob(job);
      } catch { /* e.g. expired or no permission -> next tick */ }
    })();
    await inflight;
    inflight = null;
    if (again) { const nid = pendingId || current?.id; again = false; pendingId = null; refresh(nid); return; }
    schedule();
  }

  // Fallback rhythm only as long as something runs (in case the socket hangs)
  function schedule() {
    clearTimeout(timer);
    if (!stopped && current?.running) timer = setTimeout(() => refresh(current.id), 4000);
  }

  const onEvent = (p) => {
    if (!p) return;
    if (fixedId) { if (p.id === fixedId) refresh(fixedId); return; }
    if (p.kind !== kind) return;
    if (key !== undefined && p.key !== key) return;
    refresh(p.id);
  };
  dashboardSocket.on("bgjob:update", onEvent);
  // After a connection loss (e.g. backend restart) fetch the state again
  const onReconnect = () => refresh(current?.id && !current.running ? null : current?.id);
  dashboardSocket.on("connect", onReconnect);
  refresh(fixedId || null);

  return () => {
    stopped = true;
    clearTimeout(timer);
    dashboardSocket.off("bgjob:update", onEvent);
    dashboardSocket.off("connect", onReconnect);
  };
}
