// feature/clientlogtail.js
// ------------------------
// Live log of ONE client: follows a text file like "tail -f". The window
// polls GET /api/clients/<id>/logtail with the last offset every few seconds;
// the device only sends what was appended. If the file shrinks (rotation),
// the window starts again from its end. Reading goes through the agent's
// normal command execution, so no agent update is needed.
// Permission: "c_explorer_view". The chosen file and the list of recent
// files are kept in win.props (restored after a reload).
// Texts are English in the source and translated by autotrans.js.

import { api } from "../app/api.js";
import { esc } from "../app/utils.js";
import { registerCleanup } from "../app/windowmanager.js";

const MAX_LINES = 5000;
const SUGGEST = {
  linux: [
    "/var/log/syslog", "/var/log/messages", "/var/log/auth.log", "/var/log/secure", "/var/log/kern.log",
    "/var/log/dpkg.log", "/var/log/apt/history.log", "/var/log/nginx/error.log", "/var/log/nginx/access.log",
    "/var/log/apache2/error.log", "/opt/bytera-rmm-agent/agent.log", "/var/log/bytera-agent-update.log",
  ],
  windows: [
    "C:\\Program Files\\ByteraRmmAgent\\agent.log", "C:\\ProgramData\\ByteraRmmAgent-update.log",
    "C:\\Windows\\Logs\\CBS\\CBS.log", "C:\\Windows\\Logs\\DISM\\dism.log", "C:\\Windows\\WindowsUpdate.log",
    "C:\\Windows\\System32\\LogFiles\\Firewall\\pfirewall.log",
  ],
};
const INTERVALS = [1, 2, 5, 10, 30];

function lineClass(line) {
  if (/\b(error|fail(ed|ure)?|fatal|crit(ical)?|panic|denied|exception)\b/i.test(line)) return "color:var(--danger)";
  if (/\b(warn(ing)?)\b/i.test(line)) return "color:var(--warning,#d29922)";
  return "";
}

export function renderClientLogtail(body, win) {
  win.props = win.props || {};
  const { clientId } = win.props;
  const recent = Array.isArray(win.props.logRecent) ? win.props.logRecent : [];
  let path = win.props.logPath || "";
  let offset = -1;
  let lines = [];
  let partial = "";            // last line without line break yet
  let following = false;
  let timer = null;
  let busy = false;
  let filter = "";
  let onlyMatching = false;
  let platform = "";

  body.innerHTML = `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="explorer-toolbar" style="flex-wrap:wrap;gap:8px;align-items:center">
        <input type="text" class="lt-path" list="lt-list-${esc(win.key)}" placeholder="Full path of the log file, e.g. /var/log/syslog" style="flex:2;min-width:220px;font-family:monospace" data-no-i18n />
        <datalist id="lt-list-${esc(win.key)}"></datalist>
        <button class="btn-primary lt-follow">▶ Follow</button>
        <select class="lt-int" title="How often to read new lines">
          ${INTERVALS.map((s) => `<option value="${s}" ${s === 2 ? "selected" : ""}>${s} s</option>`).join("")}
        </select>
      </div>
      <div class="explorer-toolbar" style="flex-wrap:wrap;gap:8px;align-items:center">
        <input type="search" class="lt-filter" placeholder="🔍 Highlight / filter text …" style="flex:1;min-width:140px" />
        <label style="font-size:12px;color:var(--subtext);display:flex;gap:4px;align-items:center" title="Show only lines that contain the filter text">
          <input type="checkbox" class="lt-only" /> Only matching lines</label>
        <label style="font-size:12px;color:var(--subtext);display:flex;gap:4px;align-items:center">
          <input type="checkbox" class="lt-wrap" /> Wrap lines</label>
        <button class="btn lt-clear" title="Empty the view (the file stays as it is)">🧹 Clear view</button>
      </div>
      <pre class="lt-out" data-no-i18n style="flex:1;overflow:auto;margin:0;padding:8px 10px;font-size:12px;line-height:1.45;background:var(--bg-2,#0d1117);white-space:pre"></pre>
      <div class="lt-foot" style="padding:5px 10px;font-size:12px;color:var(--subtext);border-top:1px solid var(--border)"></div>
    </div>`;

  const $ = (s) => body.querySelector(s);
  const pathEl = $(".lt-path"), followBtn = $(".lt-follow"), intEl = $(".lt-int");
  const outEl = $(".lt-out"), footEl = $(".lt-foot"), listEl = $(`#lt-list-${CSS.escape(win.key)}`);
  pathEl.value = path;

  function fillSuggestions() {
    const all = [...recent, ...(SUGGEST[platform] || [...SUGGEST.linux, ...SUGGEST.windows])];
    listEl.innerHTML = [...new Set(all)].map((p) => `<option value="${esc(p)}"></option>`).join("");
  }
  fillSuggestions();
  api.getClient?.(clientId).then((c) => {
    platform = String(c?.platform || "").toLowerCase().startsWith("win") ? "windows" : "linux";
    fillSuggestions();
  }).catch(() => {});

  function setFoot(msg, isError = false) {
    footEl.innerHTML = isError
      ? `<span style="color:var(--danger)">${esc(msg)}</span>`
      : msg;
  }

  function render() {
    const atBottom = outEl.scrollHeight - outEl.scrollTop - outEl.clientHeight < 40;
    const q = filter.toLowerCase();
    const shown = onlyMatching && q ? lines.filter((l) => l.toLowerCase().includes(q)) : lines;
    outEl.innerHTML = shown.map((l) => {
      let html = esc(l);
      if (q) {
        const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
        html = html.replace(re, (m) => `<mark>${m}</mark>`);
      }
      const st = lineClass(l);
      return st ? `<span style="${st}">${html}</span>` : html;
    }).join("\n");
    if (atBottom) outEl.scrollTop = outEl.scrollHeight;
  }

  function addData(data, reset) {
    if (reset) {
      lines.push("──────── ⟲ ────────");
      partial = "";
    }
    if (!data) return;
    const parts = (partial + data).split("\n");
    partial = parts.pop();
    lines.push(...parts);
    if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES);
  }

  function remember(p) {
    const list = [p, ...recent.filter((x) => x !== p)].slice(0, 10);
    recent.length = 0;
    recent.push(...list);
    win.props.logRecent = list;
    win.props.logPath = p;
    fillSuggestions();
  }

  async function poll() {
    if (busy || !following) return;
    busy = true;
    try {
      const r = await api.getClientLogtail(clientId, path, offset);
      const first = offset < 0;
      offset = r.offset;
      addData(r.data, r.reset && !first);
      render();
      const now = new Date().toLocaleTimeString();
      footEl.innerHTML = `<span>${following ? "● Following" : "Paused"}</span> · <span data-no-i18n>${esc(path)}</span>`
        + ` · <span>${lines.length} lines</span> · <span data-no-i18n>${(r.size / 1024).toFixed(1)} KB</span> · <span data-no-i18n>${now}</span>`;
    } catch (e) {
      stop();
      setFoot(e.message, true);
    } finally {
      busy = false;
    }
  }

  function schedule() {
    clearInterval(timer);
    timer = following ? setInterval(poll, parseInt(intEl.value, 10) * 1000) : null;
  }

  function start() {
    const p = pathEl.value.trim();
    if (!p) { setFoot("Enter the full path of a log file.", true); return; }
    if (p !== path) { path = p; offset = -1; lines = []; partial = ""; render(); }
    remember(p);
    following = true;
    followBtn.textContent = "⏸ Pause";
    schedule();
    poll();
  }

  function stop() {
    following = false;
    followBtn.textContent = "▶ Follow";
    schedule();
  }

  followBtn.addEventListener("click", () => (following ? stop() : start()));
  pathEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { stop(); start(); } });
  intEl.addEventListener("change", schedule);
  $(".lt-filter").addEventListener("input", (e) => { filter = e.target.value.trim(); render(); });
  $(".lt-only").addEventListener("change", (e) => { onlyMatching = e.target.checked; render(); });
  $(".lt-wrap").addEventListener("change", (e) => { outEl.style.whiteSpace = e.target.checked ? "pre-wrap" : "pre"; });
  $(".lt-clear").addEventListener("click", () => { lines = []; render(); });
  if (win?.key) registerCleanup(win.key, () => clearInterval(timer));

  if (!clientId) setFoot("No client selected.", true);
  else if (path) start();
  else { setFoot("Choose a log file and press Follow."); setTimeout(() => pathEl.focus(), 50); }
}
