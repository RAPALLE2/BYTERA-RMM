// crashguard.js
// -------------
// Self-healing of the frontend:
//   - Detects crashes/freezes and writes a crash report into the
//     audit log (like the agents and the backend).
//   - On repeated fatal errors or a detected freeze the
//     open apps are closed and the page is reloaded so that the
//     problem does NOT reproduce itself right away.
//
// Detection:
//   1. Global errors (window 'error' + 'unhandledrejection') are counted.
//      If they pile up in a short time -> "panic" (restart).
//   2. A heartbeat regularly writes a timestamp + "ended cleanly"
//      flag into localStorage. If the interval runs heavily delayed, the
//      main thread was blocked (frozen) -> warning / panic on repetition.
//   3. On the next start: if the "ended cleanly" flag is missing, the last
//      session crashed/froze -> it is logged afterwards.

import { api } from "./api.js";
// t() under an alias: "t" is already used as a local variable name here.
import { t as tr } from "./i18n.js";

let _cfg = { onPanic: null };
let _key = "rmm-cg:anon";
let _hbTimer = null;
let _lastTick = 0;
let _errTimes = [];
let _freezeStrikes = 0;
let _reportedThisSession = 0;
let _lastReportAt = 0;
let _panicking = false;

const HEARTBEAT_MS = 3000;
const FREEZE_GAP_MS = 9000;      // this much delay = "frozen"
const ERROR_WINDOW_MS = 12000;   // time window for counting errors
const ERROR_PANIC_COUNT = 8;     // this many errors in the window = panic
const FREEZE_PANIC_STRIKES = 3;  // this often frozen = panic
const MAX_REPORTS_PER_SESSION = 25;
const REPORT_THROTTLE_MS = 3000;
// Protection against reload LOOPS (otherwise a recurring error could reload the
// dashboard permanently and lock the user out):
const ARM_DELAY_MS = 30000;        // reloading is only allowed 30s after the start
const RELOAD_COOLDOWN_MS = 300000; // at most one auto reload every 5 minutes
let _armedAt = 0;

function _safe(fn) { try { return fn(); } catch { /* never crash */ } }

// Report errors (throttled) to the audit log.
function _report(message, action = null) {
  const now = Date.now();
  if (_reportedThisSession >= MAX_REPORTS_PER_SESSION) return;
  if (!action && now - _lastReportAt < REPORT_THROTTLE_MS) return;
  _lastReportAt = now;
  _reportedThisSession++;
  _safe(() => api.logError(String(message).slice(0, 480), "error", "frontend", action));
}

function _markClean() { _safe(() => localStorage.setItem(_key, JSON.stringify({ clean: true, ts: Date.now() }))); }
function _markAlive() { _safe(() => localStorage.setItem(_key, JSON.stringify({ clean: false, ts: Date.now() }))); }

function _heartbeat() {
  const now = Date.now();
  if (_lastTick) {
    const gap = now - _lastTick;
    // Clearly delayed tick -> the main thread was blocked (frozen).
    if (gap > FREEZE_GAP_MS) {
      _freezeStrikes++;
      _report(`Frontend was blocked for ~${Math.round(gap / 1000)}s (frozen).`);
      if (_freezeStrikes >= FREEZE_PANIC_STRIKES) return _panic("frozen");
    }
  }
  _lastTick = now;
  _markAlive();
}

function _onError(ev) {
  const msg = (ev && (ev.message || (ev.reason && (ev.reason.message || ev.reason)))) || tr("u_unbekannter_fehler");
  const now = Date.now();
  _errTimes = _errTimes.filter((t) => now - t < ERROR_WINDOW_MS);
  _errTimes.push(now);
  _report(msg);
  if (_errTimes.length >= ERROR_PANIC_COUNT) _panic(tr("u_wiederholte_fehler"));
}

// "Panic" was deliberately DEFUSED: previously, on an error storm,
// the open apps were closed here, the session state (accidentally empty)
// was saved and the page reloaded. That could block the login
// (reload/blurry) and break the session restore (windows gone).
// The crash guard now only reports piles to the audit log and does NOT disturb
// operation any more (no reload, no closing, no overwriting).
function _panic(reason) {
  if (_panicking) return;
  _panicking = true;
  _report(`error burst detected (${reason}) – logged only, no intervention.`, "frontend.crash");
  _errTimes = [];
  _freezeStrikes = 0;
  // Release the panic lock again after a short time so that further piles can
  // be logged again (throttled once).
  setTimeout(() => { _panicking = false; }, 30000);
}

export function initCrashGuard({ username, onPanic } = {}) {
  _key = "rmm-cg:" + (username || "anon");
  _cfg.onPanic = onPanic || null;

  // 1) Log a crash of the PREVIOUS session afterwards.
  _safe(() => {
    const raw = localStorage.getItem(_key);
    if (raw) {
      const prev = JSON.parse(raw);
      if (prev && prev.clean === false) {
        api.logError(
          tr("u_vorherige_sitzung_wurde_nicht_saub"),
          "error", "frontend", "frontend.crash_recovered");
      }
    }
  });

  // 2) Start the heartbeat and mark the state as "active/not clean".
  _armedAt = Date.now();
  _lastTick = Date.now();
  _markAlive();
  clearInterval(_hbTimer);
  _hbTimer = setInterval(_heartbeat, HEARTBEAT_MS);

  // 3) Mark a clean end (a normal reload/close is NOT a crash).
  window.addEventListener("beforeunload", _markClean);
  window.addEventListener("pagehide", _markClean);

  // 4) Catch global errors.
  window.addEventListener("error", _onError);
  window.addEventListener("unhandledrejection", _onError);
}
