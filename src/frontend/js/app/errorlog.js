// errorlog.js
// -----------
// Frontend side of the error bundle (Settings -> Errors):
//   * keeps a ring buffer of what went wrong in THIS browser tab (console
//     errors/warnings, uncaught errors, rejected promises, failed requests),
//   * registers every error ID shown to the user (E-…, see uistates.js) with
//     its context (window, app, client) - locally AND in the backend audit log,
//     so the backend can later build a bundle for exactly that ID.
// Never throws; never blocks the UI.

const RING_MAX = 400;
const IDS_KEY = "rmm_err_ids";
const MAX_REPORTS = 40;
const _ring = [];
let _reports = 0;

function _push(level, msg) {
  try {
    _ring.push({ ts: new Date().toISOString(), level, msg: String(msg).slice(0, 2000) });
    if (_ring.length > RING_MAX) _ring.splice(0, _ring.length - RING_MAX);
  } catch { /* never */ }
}

function _fmt(args) {
  return args.map((a) => {
    if (a instanceof Error) return `${a.name}: ${a.message}${a.stack ? "\n" + a.stack.split("\n").slice(1, 6).join("\n") : ""}`;
    if (typeof a === "object") { try { return JSON.stringify(a).slice(0, 600); } catch { return String(a); } }
    return String(a);
  }).join(" ");
}

// console + global errors
try {
  for (const level of ["error", "warn"]) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { _push(level, _fmt(args)); orig(...args); };
  }
  window.addEventListener("error", (e) => _push("uncaught", `${e.message} (${e.filename || "?"}:${e.lineno || 0})`));
  window.addEventListener("unhandledrejection", (e) => _push("rejection", _fmt([e.reason])));
} catch { /* never */ }

/** Called by api.js for failed requests. */
export function noteRequestError(method, path, status, detail) {
  _push("request", `${method} ${String(path).split("?")[0]} -> ${status} ${String(detail || "").slice(0, 300)}`);
}

export function getFrontendLog() { return _ring.slice(); }

export function recentErrorIds() {
  try { return JSON.parse(localStorage.getItem(IDS_KEY) || "[]"); } catch { return []; }
}

/** An error ID was shown to the user. ctx: {win, app, clientId}. */
export function reportErrorId(id, text, ctx = {}) {
  _push("error-id", `[${id}] ${text}`);
  try {
    const list = recentErrorIds().filter((x) => x.id !== id);
    list.unshift({ id, ts: Date.now(), text: String(text).slice(0, 300), ...ctx });
    localStorage.setItem(IDS_KEY, JSON.stringify(list.slice(0, 50)));
  } catch { /* storage full / blocked */ }
  if (_reports >= MAX_REPORTS) return;
  _reports++;
  const where = [ctx.app && `app=${ctx.app}`, ctx.win && `win=${ctx.win}`, ctx.clientId && `client=${ctx.clientId}`]
    .filter(Boolean).join(" ");
  import("./api.js").then(({ api }) => api.logError(`[${id}] ${text}`.slice(0, 480), "error", `frontend ${where}`.trim()))
    .catch(() => {});
}
