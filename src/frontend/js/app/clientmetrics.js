// clientmetrics.js
// ----------------
// Large, modular metric catalogue for ONE client (client detail view).
// Counterpart of metriccatalog.js (fleet): every preset reads from the already
// existing telemetry of ONE client (client.metrics) - no agent change
// needed. Presets are embedded in the client view as own panels
// (dashlayout.js, type "cmetric") and can be shown in several views:
// number, gauge, donut, line (history), bars (e.g. per disk/core),
// info (text lines).
//
// Preset fields:
//   id, group, label, charts:[kinds], unit?, format?(v), max?(client)|number,
//   value?(client)   -> number (for number/gauge/donut/line)
//   rows?(client)    -> [{label, value?, raw?}] (for bars/info)
//   text?(client)    -> string (for info, one line)

import { esc, formatBytes, formatUptime } from "./utils.js";
import { api } from "./api.js";
import {
  attachHoverTip, scaleToContainer, buildFleetDonut, showFleetTip, hideFleetTip,
  timeSeriesChart,
} from "./fleetcharts.js";
import { t } from "./i18n.js";

const m = (c) => (c && c.metrics) || {};
const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
const pct = (used, total) => (total ? (used / total) * 100 : null);
const fmtPct = (v) => `${Math.round(v)}%`;
const fmtW = (v) => `${Math.round(v * 10) / 10} W`;
const fmtMs = (v) => `${Math.round(v * 10) / 10} ms`;
const fmtMHz = (v) => `${Math.round(v)} MHz`;
const fmtC = (v) => `${Math.round(v * 10) / 10} °C`;
const fmtBps = (v) => `${formatBytes(v)}/s`;
const fmtRpm = (v) => `${Math.round(v)} U/min`;

// Describe a RAM module nicely (the agent sends strings OR objects).
function ramModuleDesc(mod) {
  if (typeof mod === "string") return mod;
  if (!mod || typeof mod !== "object") return String(mod ?? "—");
  const size = mod.size ? formatBytes(mod.size) : (mod.size_str || "");
  const speed = mod.speed ? `@${mod.speed}MHz` : (mod.speed_str ? `@${mod.speed_str}` : "");
  return [mod.vendor, size, speed].filter(Boolean).join(" ") || "—";
}

export const CLIENT_PRESETS = [
  // =============== CPU ===============
  { id: "c.cpuLoad", group: "CPU", get label() { return t("mk_c_cpuLoad"); },
    charts: ["gauge", "donut", "line", "number"], unit: "%", format: fmtPct, max: 100,
    value: (c) => num(m(c).cpuLoad) },
  { id: "c.cpuFreq", group: "CPU", get label() { return t("mk_c_cpuFreq"); },
    charts: ["gauge", "line", "number"], format: fmtMHz,
    max: (c) => num(m(c).cpuMaxFreq) || 5000,
    value: (c) => num(m(c).cpuFreq) },
  { id: "c.cpuTemp", group: "CPU", get label() { return t("mk_c_cpuTemp"); },
    charts: ["gauge", "line", "number"], format: fmtC, max: 100,
    value: (c) => num(m(c).cpuTemp) },
  { id: "c.load", group: "CPU", get label() { return t("mk_c_load"); },
    charts: ["info", "line"],
    value: (c) => num(m(c).load1),
    rows: (c) => [
      { label: "1 min", raw: m(c).load1 != null ? String(m(c).load1) : "—" },
      { label: "5 min", raw: m(c).load5 != null ? String(m(c).load5) : "—" },
      { label: "15 min", raw: m(c).load15 != null ? String(m(c).load15) : "—" },
    ] },
  { id: "c.cores", group: "CPU", get label() { return t("mk_c_cores"); },
    charts: ["info", "number"], value: (c) => num(m(c).cpuThreads),
    rows: (c) => [
      { label: "Physical cores", raw: String(m(c).cpuCores ?? "—") },
      { label: "Threads (logical)", raw: String(m(c).cpuThreads ?? "—") },
      { label: "Max. clock", raw: m(c).cpuMaxFreq ? fmtMHz(m(c).cpuMaxFreq) : "—" },
    ] },
  { id: "c.procs", group: "CPU", get label() { return t("mk_c_procs"); },
    charts: ["number", "line"], value: (c) => num(m(c).procCount) },
  { id: "c.cpuPerCore", group: "CPU", get label() { return t("mk_c_cpuPerCore"); },
    charts: ["bars", "info"],
    rows: (c) => (m(c).cpuPerCore || []).map((v, i) => ({
      label: `Kern ${i + 1}`, value: v, raw: `${Math.round(v)}%`,
    })) },
  { id: "c.cpuFreqPerCore", group: "CPU", get label() { return t("mk_c_cpuFreqPerCore"); },
    charts: ["bars", "info"],
    rows: (c) => (m(c).cpuFreqPerCore || []).map((v, i) => ({
      label: `Kern ${i + 1}`, value: v, raw: fmtMHz(v),
    })) },

  // =============== GPU ===============
  { id: "c.gpuLoad", group: "GPU", get label() { return t("mk_c_gpuLoad"); },
    charts: ["gauge", "donut", "line", "number"], unit: "%", format: fmtPct, max: 100,
    value: (c) => num((m(c).gpus || [])[0]?.load) },
  { id: "c.gpuTemp", group: "GPU", get label() { return t("mk_c_gpuTemp"); },
    charts: ["gauge", "line", "number"], format: fmtC, max: 100,
    value: (c) => num((m(c).gpus || [])[0]?.temp) },
  { id: "c.gpuPower", group: "GPU", get label() { return t("mk_c_gpuPower"); },
    charts: ["number", "line", "gauge"], format: fmtW, max: 400,
    value: (c) => num((m(c).gpus || [])[0]?.power) },
  { id: "c.gpuMem", group: "GPU", get label() { return t("mk_c_gpuMem"); },
    charts: ["donut", "number", "line"], format: formatBytes,
    max: (c) => num((m(c).gpus || [])[0]?.memTotal) || 1,
    value: (c) => num((m(c).gpus || [])[0]?.memUsed) },
  { id: "c.gpus", group: "GPU", get label() { return t("mk_c_gpus"); },
    charts: ["bars", "info"],
    rows: (c) => (m(c).gpus || []).map((g, i) => ({
      label: g.name || `GPU ${i + 1}`,
      value: g.load || 0,
      raw: [g.load != null ? `${Math.round(g.load)}%` : null,
            g.temp != null ? fmtC(g.temp) : null,
            g.power != null ? fmtW(g.power) : null,
            g.memTotal ? `${formatBytes(g.memUsed || 0)}/${formatBytes(g.memTotal)}` : null,
           ].filter(Boolean).join(" · ") || "—",
    })) },

  // =============== RAM ===============
  { id: "c.ramPct", group: "RAM", get label() { return t("mk_c_ramPct"); },
    charts: ["gauge", "donut", "line", "number"], unit: "%", format: fmtPct, max: 100,
    value: (c) => num(pct(m(c).memUsed, m(c).memTotal)) },
  { id: "c.ramUsed", group: "RAM", get label() { return t("mk_c_ramUsed"); },
    charts: ["number", "line", "donut"], format: formatBytes,
    max: (c) => num(m(c).memTotal) || 1,
    value: (c) => num(m(c).memUsed) },
  { id: "c.ramFree", group: "RAM", get label() { return t("mk_c_ramFree"); },
    charts: ["number", "line"], format: formatBytes,
    value: (c) => num(m(c).memAvailable ?? (m(c).memTotal - m(c).memUsed)) },
  { id: "c.swap", group: "RAM", get label() { return t("mk_c_swap"); },
    charts: ["gauge", "donut", "number"], unit: "%", format: fmtPct, max: 100,
    value: (c) => num(pct(m(c).swapUsed, m(c).swapTotal)) },
  { id: "c.ramInfo", group: "RAM", get label() { return t("mk_c_ramInfo"); },
    charts: ["info"],
    rows: (c) => [
      { label: "Total", raw: m(c).memTotal ? formatBytes(m(c).memTotal) : "—" },
      { label: "Used", raw: m(c).memUsed ? formatBytes(m(c).memUsed) : "—" },
      { label: "Frei", raw: m(c).memAvailable != null ? formatBytes(m(c).memAvailable) : "—" },
      { label: "Cache", raw: m(c).memCached ? formatBytes(m(c).memCached) : null },
      { label: "Puffer", raw: m(c).memBuffers ? formatBytes(m(c).memBuffers) : null },
      { label: "Swap", raw: m(c).swapTotal ? `${formatBytes(m(c).swapUsed || 0)} / ${formatBytes(m(c).swapTotal)}` : null },
    ].filter((r) => r.raw != null) },

  // =============== Disk ===============
  { id: "c.diskPct", group: "Disk", get label() { return t("mk_c_diskPct"); },
    charts: ["gauge", "donut", "number"], unit: "%", format: fmtPct, max: 100,
    value: (c) => num(pct(m(c).diskUsed, m(c).diskTotal)) },
  { id: "c.disks", group: "Disk", get label() { return t("mk_c_disks"); },
    charts: ["bars", "info"],
    rows: (c) => (m(c).disks || []).map((d) => ({
      label: d.device || d.mountpoint || "Disk",
      value: d.total ? (d.used / d.total) * 100 : 0,
      raw: `${formatBytes(d.used)} / ${formatBytes(d.total)}`,
    })) },
  { id: "c.diskRead", group: "Disk", get label() { return t("mk_c_diskRead"); },
    charts: ["number", "line"], format: fmtBps,
    value: (c) => num(m(c).diskRead) },
  { id: "c.diskWrite", group: "Disk", get label() { return t("mk_c_diskWrite"); },
    charts: ["number", "line"], format: fmtBps,
    value: (c) => num(m(c).diskWrite) },
  { id: "c.diskIO", group: "Disk", get label() { return t("mk_c_diskIO"); },
    charts: ["number", "line", "info"], format: fmtBps,
    value: (c) => (m(c).diskRead != null ? (m(c).diskRead || 0) + (m(c).diskWrite || 0) : null),
    rows: (c) => [
      { label: "Read", raw: m(c).diskRead != null ? fmtBps(m(c).diskRead) : "—" },
      { label: "Write", raw: m(c).diskWrite != null ? fmtBps(m(c).diskWrite) : "—" },
    ] },

  // =============== network ===============
  { id: "c.netIn", group: "Netzwerk", get label() { return t("mk_c_netIn"); },
    charts: ["number", "line"], format: fmtBps, value: (c) => num(m(c).netIn) },
  { id: "c.netOut", group: "Netzwerk", get label() { return t("mk_c_netOut"); },
    charts: ["number", "line"], format: fmtBps, value: (c) => num(m(c).netOut) },
  { id: "c.netBoth", group: "Netzwerk", get label() { return t("mk_c_netBoth"); },
    charts: ["number", "line", "info"], format: fmtBps,
    value: (c) => (m(c).netIn != null ? (m(c).netIn || 0) + (m(c).netOut || 0) : null),
    rows: (c) => [
      { label: "↓ Receive", raw: m(c).netIn != null ? fmtBps(m(c).netIn) : "—" },
      { label: "↑ Send", raw: m(c).netOut != null ? fmtBps(m(c).netOut) : "—" },
    ] },
  { id: "c.pingGoogle", group: "Netzwerk", get label() { return t("mk_c_pingGoogle"); },
    charts: ["number", "line", "gauge"], format: fmtMs, max: 200,
    value: (c) => num(m(c).ping?.google) },
  { id: "c.pingCf", group: "Netzwerk", get label() { return t("mk_c_pingCf"); },
    charts: ["number", "line", "gauge"], format: fmtMs, max: 200,
    value: (c) => num(m(c).ping?.cloudflare) },

  // =============== power & sensors ===============
  { id: "c.power", group: "Strom & Sensoren", get label() { return t("mk_c_power"); },
    charts: ["number", "line", "gauge"], format: fmtW, max: 300,
    value: (c) => num(m(c).powerWatts) },
  { id: "c.fan", group: "Strom & Sensoren", get label() { return t("mk_c_fan"); },
    charts: ["number", "line", "gauge"], format: fmtRpm, max: 5000,
    value: (c) => num(m(c).fanSpeed) },
  { id: "c.fansAll", group: "Strom & Sensoren", get label() { return t("mk_c_fansAll"); },
    charts: ["bars", "info"],
    rows: (c) => {
      const f = m(c).fans || {};
      const keys = Object.keys(f);
      return keys.length ? keys.map((k) => ({ label: k, value: f[k], raw: fmtRpm(f[k]) }))
                         : [{ label: t("u_lufter"), raw: t("u_nicht_verfugbar") }];
    } },
  { id: "c.tempsAll", group: "Strom & Sensoren", get label() { return t("mk_c_tempsAll"); },
    charts: ["bars", "info"],
    rows: (c) => {
      const tps = m(c).temps || {};
      const keys = Object.keys(tps);
      return keys.length ? keys.map((k) => ({ label: k, value: tps[k], raw: fmtC(tps[k]) }))
                         : [{ label: t("u_sensoren"), raw: t("u_nicht_verfugbar") }];
    } },
  { id: "c.battery", group: "Strom & Sensoren", get label() { return t("mk_c_battery"); },
    charts: ["gauge", "donut", "number", "info"], unit: "%", format: fmtPct, max: 100,
    value: (c) => num(m(c).battery?.percent),
    rows: (c) => {
      const b = m(c).battery;
      if (!b) return [{ label: t("u_akku"), raw: t("u_nicht_vorhanden") }];
      return [
        { label: t("u_ladestand"), raw: `${b.percent}%` },
        { label: "Power supply", raw: b.plugged ? "plugged in ⚡" : "unplugged" },
        { label: "Remaining time", raw: b.secsleft ? formatUptime(b.secsleft) : "—" },
      ];
    } },

  // =============== hardware (static) ===============
  { id: "c.cpuModel", group: "Hardware", get label() { return t("mk_c_cpuModel"); },
    charts: ["info"], text: (c) => m(c).cpuModel || "—" },
  { id: "c.gpuModel", group: "Hardware", get label() { return t("mk_c_gpuModel"); },
    charts: ["info"],
    rows: (c) => {
      const g = m(c).gpuModels || [];
      return g.length ? g.map((x, i) => ({ label: `GPU ${i + 1}`, raw: x })) : [{ label: "GPU", raw: "—" }];
    } },
  { id: "c.ramModules", group: "Hardware", get label() { return t("mk_c_ramModules"); },
    charts: ["info"],
    rows: (c) => {
      const mods = m(c).ramModules || [];
      return mods.length ? mods.map((x, i) => ({ label: `Modul ${i + 1}`, raw: ramModuleDesc(x) })) : [{ label: "RAM", raw: "—" }];
    } },
  { id: "c.arch", group: "Hardware", get label() { return t("mk_c_arch"); },
    charts: ["info"], text: (c) => m(c).arch || c.arch || "—" },
  { id: "c.sysinfo", group: "Hardware", get label() { return t("mk_c_sysinfo"); },
    charts: ["info"],
    rows: (c) => [
      { label: "CPU", raw: m(c).cpuModel || "—" },
      { label: "GPU", raw: (m(c).gpuModels || []).join(", ") || "—" },
      { label: "RAM", raw: (m(c).ramModules || []).map(ramModuleDesc).join(", ") || (m(c).memTotal ? formatBytes(m(c).memTotal) : "—") },
      { label: "Architecture", raw: m(c).arch || c.arch || "—" },
      { label: "OS", raw: `${c.platform || "?"} ${c.release || ""}`.trim() },
      { label: "IP", raw: c.ip || "—" },
      { label: "Agent", raw: c.agent_version || "—" },
    ] },

  // =============== System ===============
  { id: "c.uptime", group: "System", get label() { return t("mk_c_uptime"); },
    charts: ["number"], format: (v) => formatUptime(v),
    value: (c) => num(m(c).uptime) },

  // =============== network identity (static) ===============
  { id: "c.ipAddr", group: "Identität", get label() { return t("mk_c_ipAddr"); },
    charts: ["info"], text: (c) => c.ip || m(c).ip || "—" },
  { id: "c.macAddr", group: "Identität", get label() { return t("mk_c_macAddr"); },
    charts: ["info"], text: (c) => m(c).mac || "—" },
  { id: "c.hostnameId", group: "Identität", get label() { return t("mk_c_hostnameId"); },
    charts: ["info"], text: (c) => m(c).hostname || c.hostname || "—" },
  { id: "c.osFull", group: "Identität", get label() { return t("mk_c_osFull"); },
    charts: ["info"], text: (c) => `${c.platform || "?"} ${c.release || ""}`.trim() || "—" },
  { id: "c.agentVer", group: "Identität", get label() { return t("mk_c_agentVer"); },
    charts: ["info"], text: (c) => c.agent_version || "—" },
  { id: "c.deviceType", group: "Identität", get label() { return t("mk_c_deviceType"); },
    charts: ["info"], text: (c) => ({ vm: t("u_vm_full"), lxc: t("u_lxc_full"), physical: t("u_physisch_full") }[c.device_type || "physical"]) },
  { id: "c.interfaces", group: "Identität", get label() { return t("mk_c_interfaces"); },
    charts: ["info"],
    rows: (c) => {
      const ifs = m(c).interfaces || [];
      return ifs.length
        ? ifs.map((n) => ({ label: n.name, raw: [n.ipv4, n.mac].filter(Boolean).join("  ·  ") || "—" }))
        : [{ label: "Interfaces", raw: "—" }];
    } },
  { id: "c.netIdentity", group: "Identität", get label() { return t("mk_c_netIdentity"); },
    charts: ["info"],
    rows: (c) => [
      { label: "Hostname", raw: m(c).hostname || c.hostname || "—" },
      { label: "IP address", raw: c.ip || m(c).ip || "—" },
      { label: "MAC address", raw: m(c).mac || "—" },
      { label: "Interfaces", raw: String((m(c).interfaces || []).length || "—") },
      { label: "OS", raw: `${c.platform || "?"} ${c.release || ""}`.trim() || "—" },
      { label: t("u_geraetetyp"), raw: ({ vm: "VM", lxc: "LXC", physical: t("u_physisch") }[c.device_type || "physical"]) },
    ] },
];

export function clientPresetById(id) { return CLIENT_PRESETS.find((p) => p.id === id) || null; }

// Extra views that are automatically available for EVERY matching client preset:
// value presets get area/spark/progress/ring/stat,
// row presets additionally columns.
export const CLIENT_VALUE_EXTRA_KINDS = ["area", "spark", "progress", "ring", "stat"];
export function availableClientKinds(preset) {
  if (!preset) return ["number"];
  const kinds = [...(preset.charts || [])];
  const add = (k) => { if (!kinds.includes(k)) kinds.push(k); };
  if (preset.value) for (const k of CLIENT_VALUE_EXTRA_KINDS) add(k);
  if (preset.rows) add("columns");
  // Offer the circle views to each other (like in the dashboard):
  if (kinds.includes("pie") || (preset.rows && kinds.includes("donut"))) { add("pie"); add("donut"); }
  if (preset.value && (kinds.includes("gauge") || kinds.includes("donut") || kinds.includes("ring"))) {
    add("gauge"); add("donut"); add("ring");
  }
  return kinds;
}

// -----------------------------------------------------------------
// Availability by device type: VMs and above all LXC containers have no
// direct hardware access - sensors (temperature/fan/power), physical
// hardware info and GPU telemetry make no sense there. Such presets
// are hidden for VM/LXC clients (in the "+" picker and as panel).
// -----------------------------------------------------------------
// Groups that drop out completely on VM/LXC (no real hardware access). The group names are keys (German), see below:
const HIDE_GROUPS_VM = new Set(["Strom & Sensoren", "GPU", "Hardware"]);
const HIDE_GROUPS_LXC = new Set(["Strom & Sensoren", "GPU", "Hardware"]);
// Single presets that drop out additionally:
const HIDE_IDS_VM = new Set(["c.cpuTemp", "c.cpuFreq", "c.cpuFreqPerCore"]);
const HIDE_IDS_LXC = new Set([
  "c.cpuTemp", "c.cpuFreq", "c.cpuFreqPerCore",
  "c.diskRead", "c.diskWrite", "c.diskIO",     // containers see host IO
  "c.disks", "c.diskPct",                        // disks = host
  "c.uptime",                                   // = host uptime, misleading
]);

// device_type: 'physical' | 'vm' | 'lxc' | 'ct' (Docker, Podman … - same limits as LXC)
export function presetAvailable(preset, deviceType) {
  const dt = deviceType || "physical";
  if (dt === "physical") return true;
  if (dt === "vm") return !HIDE_GROUPS_VM.has(preset.group) && !HIDE_IDS_VM.has(preset.id);
  if (dt === "lxc" || dt === "ct") return !HIDE_GROUPS_LXC.has(preset.group) && !HIDE_IDS_LXC.has(preset.id);
  return true;
}

export function clientPresetsByGroup(deviceType) {
  const map = new Map();
  for (const p of CLIENT_PRESETS) {
    if (deviceType && !presetAvailable(p, deviceType)) continue;
    if (!map.has(p.group)) map.set(p.group, []);
    map.get(p.group).push(p);
  }
  return [...map.entries()];
}

export function formatClientValue(preset, v) {
  if (v === null || v === undefined) return "—";
  if (preset.format) return preset.format(v);
  if (preset.unit === "%") return fmtPct(v);
  return String(Math.round(v * 100) / 100);
}

// -----------------------------------------------------------------
// Rolling history per (client, panel) for line charts.
// Continued on every render (the client view re-renders on every
// metrics tick); duplicate points < 2 s are skipped.
// -----------------------------------------------------------------
const _hist = new Map();
const MAX_POINTS = 120;
// Which presets have a persisted backend history? Mapping preset id ->
// field in the metrics_history table (ts, cpu, ram, net_in, net_out).
const _HIST_FIELD = {
  "c.cpuLoad": "cpu",
  "c.ramPct": "ram",
  "c.netIn": "net_in",
  "c.netOut": "net_out",
};
const _seeded = new Set();            // (client:panel) keys that were already seeded
const _seedInFlight = new Set();

// Pre-fill history widgets (line/area/spark/stat) once with the history stored
// in the backend, so that they do not start at 0 after opening/reloading.
// Works for EVERY metric: for each historic measuring point the
// value() function of the preset is applied to the stored snapshot (p.m)
// - so ping/temperature/power/... get a history too, not
// only cpu/ram/net (which additionally exist as own fields).
function seedHistoryFromBackend(client, panel, preset, rerender) {
  const key = `${client.id}:${panel.id}`;
  if (_seeded.has(key) || _seedInFlight.has(key)) return;
  if (!preset || typeof preset.value !== "function") return;
  const directField = _HIST_FIELD[preset.id];   // fast path for cpu/ram/net
  _seedInFlight.add(key);
  api.getMetricsHistory(client.id).then((res) => {
    const pts = (res && res.points) || [];
    if (pts.length) {
      const h = { ts: [], v: [] };
      for (const p of pts) {
        let val = null;
        if (directField && p[directField] != null) {
          val = Number(p[directField]);
        } else if (p.m) {
          // Wrap the snapshot as a "client" and apply the preset value function
          // to it (identical to the live display).
          try { val = preset.value({ metrics: p.m }); } catch { val = null; }
        }
        if (val == null || !isFinite(val)) continue;
        h.ts.push(p.ts); h.v.push(val);
        if (h.ts.length > MAX_POINTS) { h.ts.shift(); h.v.shift(); }
      }
      const cur = _hist.get(key);
      if (h.ts.length && (!cur || cur.ts.length <= 1)) _hist.set(key, h);
    }
    _seeded.add(key);
    _seedInFlight.delete(key);
    rerender && rerender();
  }).catch(() => { _seedInFlight.delete(key); });
}

function pushHistory(key, v) {
  if (v === null || v === undefined) return _hist.get(key) || { ts: [], v: [] };
  const h = _hist.get(key) || { ts: [], v: [] };
  const now = Date.now();
  if (!h.ts.length || now - h.ts[h.ts.length - 1] > 2000) {
    h.ts.push(now); h.v.push(v);
    if (h.ts.length > MAX_POINTS) { h.ts.shift(); h.v.shift(); }
    _hist.set(key, h);
  }
  return h;
}

function resolveMax(preset, client) {
  const mx = preset.max;
  if (typeof mx === "function") { try { return mx(client) || 100; } catch { return 100; } }
  return mx || 100;
}

// -----------------------------------------------------------------
// Renderer: fills a target element with the chosen view.
//   panel = { id, metric:<preset id>, kind }
//
// DESIGN PRINCIPLE (identical to the dashboard/dashwidgets.js):
//   Every view is optimized for a 1x1 grid cell (fixed natural
//   size, readable fonts) and is scaled proportionally to the actual panel size
//   via scaleToContainer - 2x2 = same content, same
//   proportions, ~twice as big.
//
// HOVER PRINCIPLE:
//   - Single values: widget tooltip with title + exact live value.
//   - Rows (info/bars/columns, e.g. "System info (compact)"): hover PER
//     ROW - the row is highlighted and the tooltip shows label +
//     complete value of EXACTLY THIS row (e.g. "CPU" + CPU model name).
//   - Histories (line/area/spark): timestamped hover like the network
//     chart in the metrics panel (hover line, point, time + value).
// -----------------------------------------------------------------

// Natural content size of a 1x1 cell (body ~240x104). All
// views are designed for EXACTLY this box and fill it.
const NAT_W = 240;
const NAT_H = 88;   // real 1x1 body height (~150px cell minus header/padding)

// Row hover: highlight the row + tooltip with the value of this row.
function bindRowHover(rowEl, tipFn) {
  rowEl.style.borderRadius = rowEl.style.borderRadius || "6px";
  rowEl.style.cursor = "default";
  rowEl.addEventListener("mouseenter", (e) => { rowEl.style.background = "var(--panel-2, #1b2740)"; showFleetTip(tipFn(), e.clientX, e.clientY); });
  rowEl.addEventListener("mousemove", (e) => showFleetTip(tipFn(), e.clientX, e.clientY));
  rowEl.addEventListener("mouseleave", () => { rowEl.style.background = ""; hideFleetTip(); });
}

// "+N more" hint row for shortened lists (tooltip shows the rest).
function moreNote(hidden) {
  if (!hidden.length) return null;
  const el = document.createElement("div");
  el.style.cssText = "font-size:11.5px;color:var(--subtext);padding:2px 4px;cursor:default";
  el.textContent = `+ ${hidden.length} more`;
  attachHoverTip(el, () => hidden.slice(0, 15).map((r) => `${esc(r.label)}: <b>${esc(r.raw != null ? r.raw : String(r.value ?? "—"))}</b>`).join("<br>")
    + (hidden.length > 15 ? `<br><span style="color:var(--subtext)">…</span>` : ""));
  return el;
}

export function renderClientMetric(target, client, panel) {
  target.innerHTML = "";
  const preset = clientPresetById(panel.metric);
  if (!preset) { target.innerHTML = `<div style="color:var(--subtext);font-size:12px">Unknown metric.</div>`; return; }
  const kind = panel.kind && availableClientKinds(preset).includes(panel.kind) ? panel.kind : preset.charts[0];
  const v = preset.value ? preset.value(client) : null;

  // Scale holder: content optimized for 1x1 grows proportionally with the cell.
  const holder = document.createElement("div");
  holder.className = "cmetric-fit-holder";
  holder.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;min-width:0;min-height:0";
  target.appendChild(holder);
  const _t = target;            // original for hover binding
  target = holder;              // charts render into the holder

  // Widget-wide value tooltip ONLY for single-value views; row,
  // segment and history views have finer per-element hovers
  // (otherwise the widget tooltip - e.g. "System info (compact)" - covered
  // the value of the hovered element). Attach listeners only ONCE, the
  // tooltip function (_tipFn) is set anew per render (null = off).
  if (!_t._hoverTipAttached) {
    _t._hoverTipAttached = true;
    attachHoverTip(_t, () => (typeof _t._tipFn === "function" ? _t._tipFn() : null));
  }
  const valueTipKinds = ["number", "gauge", "ring", "progress", "stat"];
  const isValueDonut = kind === "donut" && !(preset.rows && !preset.value);
  const isSingleText = !preset.rows && !preset.value && (kind === "info" || preset.charts[0] === "info");
  if (valueTipKinds.includes(kind) || isValueDonut) {
    _t._tipFn = () => {
      const val = preset.value ? preset.value(client) : null;
      const txt = val === null || val === undefined ? "—" : formatClientValue(preset, val);
      const mx = resolveMax(preset, client);
      const maxTxt = (kind === "gauge" || kind === "donut") && mx
        ? ` <span style="color:var(--subtext)">/ ${esc(formatClientValue(preset, mx))}</span>` : "";
      return `<b>${esc(panel.title || preset.label)}</b><br>${esc(txt)}${maxTxt}`;
    };
  } else if (isSingleText) {
    // One-line text (e.g. CPU model): tooltip with the FULL value
    // (in case the display is cut off).
    _t._tipFn = () => `<b>${esc(panel.title || preset.label)}</b><br>${esc(preset.text ? preset.text(client) : formatClientValue(preset, v))}`;
  } else {
    _t._tipFn = null;
  }

  if (kind === "number") {
    const txt = formatClientValue(preset, v);
    const fs = txt.length > 12 ? 26 : txt.length > 8 ? 34 : 44;
    target.innerHTML = `<div style="width:${NAT_W}px;height:${NAT_H}px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center">
      <div style="font-size:${fs}px;font-weight:800;line-height:1.05;overflow-wrap:anywhere">${esc(txt)}</div>
      <div style="font-size:14px;color:var(--subtext);margin-top:5px;max-width:${NAT_W - 10}px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(preset.label)}</div></div>`;
    scaleToContainer(holder); return;
  }

  if (kind === "gauge") {
    // Half-circle gauge SIDEWAYS: arc on the left at full height, on the right a BIG
    // value + label - no overlap, full use of the box.
    const max = resolveMax(preset, client);
    const p = v === null ? 0 : Math.max(0, Math.min(100, (v / max) * 100));
    const gw = 148, gh = NAT_H, cx = gw / 2, cy = gh - 4, r = 66, stroke = 15;
    const ang = Math.PI * (p / 100);
    const ex = cx - r * Math.cos(ang), ey = cy - r * Math.sin(ang);
    const color = p > 85 ? "#ff4d6d" : p > 65 ? "#f5a524" : "#3ecf8e";
    const valTxt = formatClientValue(preset, v);
    target.innerHTML = `<div style="width:${NAT_W}px;height:${NAT_H}px;display:flex;align-items:center;gap:10px">
      <div style="position:relative;width:${gw}px;height:${gh}px;flex:none">
        <svg viewBox="0 0 ${gw} ${gh}" width="${gw}" height="${gh}" style="overflow:visible">
          <path d="M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}" fill="none" stroke="var(--border)" stroke-width="${stroke}" stroke-linecap="round"/>
          ${v === null ? "" : `<path d="M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${ex.toFixed(2)} ${ey.toFixed(2)}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round"/>`}
        </svg>
        <div style="position:absolute;left:0;right:0;bottom:2px;text-align:center;pointer-events:none">
          <div style="font-size:21px;font-weight:800;line-height:1">${Math.round(p)}%</div>
        </div>
      </div>
      <div style="flex:1;min-width:0">
        <div style="font-size:${valTxt.length > 7 ? 20 : 26}px;font-weight:800;line-height:1.1;overflow-wrap:anywhere;word-break:break-word">${esc(valTxt)}</div>
        <div style="font-size:13px;color:var(--subtext);margin-top:4px;line-height:1.3">${esc(preset.label)}</div>
      </div></div>`;
    scaleToContainer(holder); return;
  }

  // Categorical distribution (rows) as pie or multi-segment donut -
  // buildFleetDonut brings per-segment hover (highlight + tooltip).
  if ((kind === "pie" || kind === "donut") && preset.rows && !preset.value) {
    const segs = (preset.rows(client) || []).filter((r) => (r.value || 0) > 0)
      .map((r, i) => ({ label: r.label, count: r.value, color: r.color, items: r.items }));
    const box = document.createElement("div");
    box.style.cssText = `width:${NAT_W}px`;
    box.appendChild(buildFleetDonut(segs, { card: false, size: 88 }));
    target.appendChild(box);
    scaleToContainer(holder); return;
  }

  if (kind === "donut") {
    // Donut SIDEWAYS (left), on the right big value + label - full 1x1 box.
    const max = resolveMax(preset, client);
    const frac = v === null ? 0 : Math.max(0, Math.min(1, v / max));
    const size = 88, sw = 13, r = (size - sw) / 2 - 1, cx = size / 2, cy = size / 2;
    const C = 2 * Math.PI * r, len = frac * C;
    const valTxt = formatClientValue(preset, v);
    target.innerHTML = `<div style="width:${NAT_W}px;height:${NAT_H}px;display:flex;align-items:center;gap:14px">
      <div style="position:relative;width:${size}px;height:${size}px;flex:none">
        <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
          <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--border)" stroke-width="${sw}"/>
          <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--accent)" stroke-width="${sw}"
            stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-linecap="round"
            transform="rotate(-90 ${cx} ${cy})"/>
        </svg>
        <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center">
          <div style="font-size:22px;font-weight:800">${Math.round(frac * 100)}%</div>
        </div>
      </div>
      <div style="flex:1;min-width:0">
        <div style="font-size:${valTxt.length > 9 ? 23 : 30}px;font-weight:800;line-height:1.1;overflow-wrap:anywhere;word-break:break-word">${esc(valTxt)}</div>
        <div style="font-size:14.5px;color:var(--subtext);margin-top:3px;line-height:1.3">${esc(preset.label)}</div>
        <div style="font-size:13px;color:var(--subtext);margin-top:3px">von ${esc(formatClientValue(preset, max))}</div>
      </div></div>`;
    scaleToContainer(holder); return;
  }

  if (kind === "line" || kind === "area" || kind === "spark") {
    // History widgets: pre-fill once with backend history (cpu/ram/
    // net), so that they show the history right after opening/reloading instead of
    // starting at 0. After seeding it re-renders.
    seedHistoryFromBackend(client, panel, preset,
      () => renderClientMetric(target, client, panel));
    // Timestamped history (like the network chart in the metrics panel),
    // fills the complete 1x1 box: header row on top, the chart uses the rest.
    const h = pushHistory(`${client.id}:${panel.id}`, v);
    const data = h.v.length ? h.v : [v ?? 0];
    const ts = h.ts.length ? h.ts : [Date.now()];
    const spark = kind === "spark";
    const wrap = document.createElement("div");
    wrap.style.cssText = `width:${NAT_W}px;height:${NAT_H}px;display:flex;flex-direction:column;justify-content:space-between`;
    const head = document.createElement("div");
    head.style.cssText = "display:flex;justify-content:space-between;align-items:baseline;gap:8px";
    head.innerHTML = spark
      ? `<span style="font-size:28px;font-weight:800;line-height:1.1">${esc(formatClientValue(preset, v))}</span>
         <span style="font-size:13px;color:var(--subtext);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(preset.label)}</span>`
      : `<span style="font-size:13.5px;color:var(--subtext);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(preset.label)}</span>
         <span style="font-size:20px;font-weight:800">${esc(formatClientValue(preset, v))}</span>`;
    wrap.appendChild(head);
    wrap.appendChild(timeSeriesChart(
      [{ label: panel.title || preset.label, color: "var(--accent)", values: data, timestamps: ts }],
      { width: NAT_W, height: spark ? 54 : 62, mode: kind,
        yMax: typeof preset.max === "number" ? Math.max(preset.max, ...data) : null,
        formatValue: (x) => formatClientValue(preset, x) },
    ));
    target.appendChild(wrap);
    scaleToContainer(holder); return;
  }

  if (kind === "progress") {
    const max = resolveMax(preset, client) || 100;
    const pct = Math.max(0, Math.min(100, ((v || 0) / max) * 100));
    const color = pct > 85 ? "#ff4d6d" : pct > 65 ? "#f5a524" : "var(--accent)";
    target.innerHTML = `<div style="width:${NAT_W}px;height:${NAT_H}px;display:flex;flex-direction:column;justify-content:center">
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px;gap:8px">
        <span style="font-size:14.5px;color:var(--subtext);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(preset.label)}</span>
        <span style="font-size:25px;font-weight:800">${esc(formatClientValue(preset, v))}</span>
      </div>
      <div style="height:18px;border-radius:9px;background:var(--panel-2);overflow:hidden">
        <div style="height:100%;width:${pct.toFixed(1)}%;background:${color};border-radius:9px;transition:width .3s"></div>
      </div>
      <div style="font-size:12.5px;color:var(--subtext);margin-top:6px;text-align:right">${Math.round(pct)}% von ${esc(formatClientValue(preset, max))}</div></div>`;
    scaleToContainer(holder); return;
  }

  if (kind === "ring") {
    // Ring SIDEWAYS (left), on the right big value + label - full 1x1 box.
    const max = resolveMax(preset, client) || 100;
    const pct = Math.max(0, Math.min(100, ((v || 0) / max) * 100));
    const size = 86, stroke = 10, r = (size - stroke) / 2 - 1, cx = size / 2, cy = size / 2;
    const C = 2 * Math.PI * r, len = (pct / 100) * C;
    const valTxt = formatClientValue(preset, v);
    target.innerHTML = `<div style="width:${NAT_W}px;height:${NAT_H}px;display:flex;align-items:center;gap:14px">
      <div style="position:relative;width:${size}px;height:${size}px;flex:none">
        <svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
          <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--border)" stroke-width="${stroke}"/>
          <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--accent)" stroke-width="${stroke}"
            stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-linecap="round" transform="rotate(-90 ${cx} ${cy})"/>
        </svg>
        <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center">
          <div style="font-size:19px;font-weight:800">${Math.round(pct)}%</div>
        </div>
      </div>
      <div style="flex:1;min-width:0">
        <div style="font-size:${valTxt.length > 9 ? 23 : 30}px;font-weight:800;line-height:1.1;overflow-wrap:anywhere;word-break:break-word">${esc(valTxt)}</div>
        <div style="font-size:14.5px;color:var(--subtext);margin-top:3px;line-height:1.3">${esc(preset.label)}</div>
      </div></div>`;
    scaleToContainer(holder); return;
  }

  if (kind === "stat") {
    // The stat trend uses backend history too (e.g. ping as stat).
    seedHistoryFromBackend(client, panel, preset,
      () => renderClientMetric(target, client, panel));
    const h = pushHistory(`${client.id}:${panel.id}`, v);
    const data = h.v.length ? h.v : [v ?? 0];
    const ts = h.ts.length ? h.ts : [Date.now()];
    const ref = data.length > 1 ? data[0] : (v || 0);
    const diff = (v || 0) - (ref || 0);
    const up = diff > 0, flat = Math.abs(diff) < 1e-9;
    const trendColor = flat ? "var(--subtext)" : (up ? "#f5a524" : "#3ecf8e");
    const wrap = document.createElement("div");
    wrap.style.cssText = `width:${NAT_W}px;height:${NAT_H}px;display:flex;align-items:center;gap:12px`;
    wrap.innerHTML = `
      <div style="flex:none;max-width:118px">
        <div style="font-size:30px;font-weight:800;line-height:1.1;overflow-wrap:anywhere;word-break:break-word">${esc(formatClientValue(preset, v))}</div>
        <div style="font-size:13px;color:var(--subtext);margin-top:2px">${esc(preset.label)}</div>
      </div>
      <div style="text-align:right;flex:1;min-width:0">
        <div style="font-size:15.5px;font-weight:700;color:${trendColor};margin-bottom:2px">${flat ? "→" : (up ? "▲" : "▼")} ${esc(formatClientValue(preset, Math.abs(diff)))}</div>
        <div class="stat-spark"></div>
      </div>`;
    wrap.querySelector(".stat-spark").appendChild(timeSeriesChart(
      [{ label: panel.title || preset.label, color: trendColor, values: data, timestamps: ts }],
      { width: 112, height: 44, mode: "spark", formatValue: (x) => formatClientValue(preset, x) },
    ));
    target.appendChild(wrap);
    scaleToContainer(holder); return;
  }

  if (kind === "columns") {
    // Column chart in a fixed 1x1 box: the columns share the FULL
    // width. Hover: highlight the column, dim the others, tooltip with
    // label + exact value.
    const all = (preset.rows ? preset.rows(client) : []);
    const rows = all.slice(0, 6), hidden = all.slice(6);
    const W = NAT_W, H = NAT_H;
    const padL = 30, padR = 4, padT = 13, padB = 20;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const rawMax = Math.max(1, ...rows.map((r) => r.value || 0));
    const exp = Math.floor(Math.log10(rawMax)), base = Math.pow(10, exp), f = rawMax / base;
    const niceMax = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * base;
    const slot = rows.length ? plotW / rows.length : plotW;
    const bw = Math.max(10, slot - 9);
    const shortV = (x) => { try { return preset.format ? preset.format(Math.round(x)) : (x >= 1e3 ? (x / 1e3).toFixed(1) + "k" : String(Math.round(x))); } catch { return String(Math.round(x)); } };
    const grid = [0, 0.5, 1].map((fr) => {
      const y = padT + plotH - fr * plotH;
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="1" opacity="0.5"/>
        <text x="${padL - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="11" fill="var(--subtext)">${shortV(niceMax * fr)}</text>`;
    }).join("");
    const bars = rows.map((r, i) => {
      const x = padL + i * slot + (slot - bw) / 2;
      const hh = ((r.value || 0) / niceMax) * plotH, y = padT + plotH - hh;
      const maxChars = Math.max(4, Math.floor(bw / 6.2));
      const label = String(r.label).length > maxChars ? String(r.label).slice(0, maxChars - 1) + "…" : r.label;
      return `<g class="ccol" data-i="${i}" style="cursor:pointer">
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, hh).toFixed(1)}" rx="3" fill="var(--accent)" style="transition:opacity .12s"/>
        <text x="${(x + bw / 2).toFixed(1)}" y="${(y - 3).toFixed(1)}" text-anchor="middle" font-size="13" font-weight="700" fill="var(--text)">${esc(String(r.raw != null ? r.raw : Math.round(r.value || 0)))}</text>
        <text x="${(x + bw / 2).toFixed(1)}" y="${(padT + plotH + 12).toFixed(1)}" text-anchor="middle" font-size="12" fill="var(--subtext)">${esc(label)}</text>
      </g>`;
    }).join("");
    const wrap = document.createElement("div");
    wrap.innerHTML = rows.length
      ? `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${grid}
          <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="var(--subtext)" stroke-width="1.5"/>${bars}
          ${hidden.length ? `<text x="${W - padR}" y="${padT - 4}" text-anchor="end" font-size="8" fill="var(--subtext)">+${hidden.length} more</text>` : ""}</svg>`
      : `<span style="color:var(--subtext);font-size:12px">No data</span>`;
    target.appendChild(wrap);
    const cols = wrap.querySelectorAll(".ccol");
    cols.forEach((el) => {
      const row = rows[+el.dataset.i];
      const tip = () => `<b>${esc(row.label)}</b> — ${esc(row.raw != null ? row.raw : String(row.value))}`;
      el.addEventListener("mouseenter", (e) => {
        cols.forEach((c) => { if (c !== el) c.setAttribute("opacity", "0.4"); });
        showFleetTip(tip(), e.clientX, e.clientY);
      });
      el.addEventListener("mousemove", (e) => showFleetTip(tip(), e.clientX, e.clientY));
      el.addEventListener("mouseleave", () => { cols.forEach((c) => c.setAttribute("opacity", "")); hideFleetTip(); });
    });
    scaleToContainer(holder); return;
  }

  if (kind === "bars") {
    // Horizontal bars: uses the whole 1x1 area, with bigger texts
    // and wider tracks. The rest stays reachable via "+N more".
    const all = preset.rows ? preset.rows(client) : [];
    const rows = all.slice(0, 6), hidden = all.slice(6);
    const max = Math.max(1, ...rows.map((r) => r.value || 0), 100);
    const wrap = document.createElement("div");
    wrap.className = "widget-bars";
    wrap.style.cssText = `width:${NAT_W}px;height:${NAT_H}px;display:flex;flex-direction:column;justify-content:center;gap:${rows.length <= 4 ? 7 : 4}px`;
    const fs = rows.length <= 3 ? 16.5 : rows.length <= 5 ? 15 : 14;
    const th = rows.length <= 3 ? 16 : rows.length <= 5 ? 14 : 12;
    wrap.innerHTML = rows.map((r, i) => `
      <div class="wbar-row" data-i="${i}" style="width:100%;display:flex;align-items:center;gap:8px;padding:0 4px;font-size:${fs}px;box-sizing:border-box">
        <span class="wbar-label" style="flex:0 0 66px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--subtext)">${esc(r.label)}</span>
        <span class="wbar-track" style="flex:1;min-width:0;height:${th}px;border-radius:${Math.ceil(th / 2)}px;background:var(--panel-2);overflow:hidden"><span class="wbar-fill" style="display:block;height:100%;width:${(((r.value || 0) / max) * 100).toFixed(1)}%;background:var(--accent);border-radius:${Math.ceil(th / 2)}px"></span></span>
        <span class="wbar-val" style="flex:0 0 38px;text-align:right;font-weight:700;font-variant-numeric:tabular-nums">${esc(r.raw != null ? r.raw : String(Math.round(r.value || 0)))}</span>
      </div>`).join("") || `<span style="color:var(--subtext);font-size:14px">No data</span>`;
    target.appendChild(wrap);
    if (hidden.length) wrap.appendChild(moreNote(hidden));
    wrap.querySelectorAll(".wbar-row").forEach((rowEl) => {
      const row = rows[+rowEl.dataset.i];
      if (!row) return;
      bindRowHover(rowEl, () => `<b>${esc(row.label)}</b> — ${esc(row.raw != null ? row.raw : String(Math.round(row.value || 0)))} <span style="color:var(--subtext)">(${Math.round(((row.value || 0) / max) * 100)}% of maximum)</span>`);
    });
    scaleToContainer(holder); return;
  }

  // info (default fallback): row list or one-line text.
  if (preset.rows) {
    // Row list (e.g. "System info (compact)"): hover PER ROW - the row
    // is highlighted and the tooltip shows label + COMPLETE value
    // of exactly this row (e.g. "CPU" + complete CPU model name, even if
    // the display is cut off).
    const rows = preset.rows(client);
    // Use the full width/height, especially when info widgets live in folders.
    // No fixed NAT_W width any more: the text may use the complete folder to the right.
    const wrap = document.createElement("div");
    wrap.dataset.stretch = "fill";
    wrap.className = "status-info widget-info-fill";
    wrap.style.cssText = "width:100%;height:100%;display:flex;flex-direction:column;justify-content:center;gap:2px;box-sizing:border-box;padding:2px 10px;min-width:0;min-height:0;overflow:hidden";
    wrap.innerHTML = rows.map((r, i) => `
      <div data-i="${i}" style="display:grid;grid-template-columns:130px minmax(0,1fr);gap:12px;align-items:center;min-width:0"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--subtext)">${esc(r.label)}</span><b style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left">${esc(r.raw != null ? r.raw : String(r.value ?? "—"))}</b></div>`).join("");
    const applyInfoSize = () => {
      if (!wrap.isConnected) { ro.disconnect(); return; }
      const n = Math.max(1, rows.length || 1);
      const h = Math.max(32, wrap.clientHeight || NAT_H);
      const w = Math.max(180, wrap.clientWidth || NAT_W);
      const gap = Math.max(1, Math.min(7, Math.floor(h / (n * 10))));
      const fs = Math.max(11, Math.min(20, Math.floor((h - gap * (n - 1) - 4) / n * 0.62), Math.floor(w / 45)));
      const labelW = Math.max(70, Math.min(190, Math.floor(w * 0.18)));
      wrap.style.gap = gap + "px";
      wrap.querySelectorAll("[data-i]").forEach((el) => {
        el.style.fontSize = fs + "px";
        el.style.gridTemplateColumns = `${labelW}px minmax(0, 1fr)`;
      });
    };
    const ro = new ResizeObserver(applyInfoSize);
    ro.observe(wrap);
    requestAnimationFrame(applyInfoSize);
    target.appendChild(wrap);
    wrap.querySelectorAll("[data-i]").forEach((rowEl) => {
      const row = rows[+rowEl.dataset.i];
      if (!row) return;
      bindRowHover(rowEl, () => `<b>${esc(row.label)}</b><br>${esc(row.raw != null ? row.raw : String(row.value ?? "—"))}`);
    });
  } else {
    target.innerHTML = `<div class="widget-text" style="width:${NAT_W}px;font-size:16px;line-height:1.45;text-align:center">${esc(preset.text ? preset.text(client) : formatClientValue(preset, v))}</div>`;
  }
  scaleToContainer(holder);
}

// Group names are translated ONLY for display. The value of
// preset.group stays unchanged because it serves as a key:
// presetAvailable() checks it against HIDE_GROUPS_VM/_LXC. If it were
// translated, these filters would silently stop working and VMs would
// suddenly be offered GPU and hardware panels.
export function groupLabel(group) {
  const keys = {"CPU": "mg_cpu", "GPU": "mg_gpu", "RAM": "mg_ram", "Disk": "mg_disk", "Netzwerk": "mg_netzwerk", "Strom & Sensoren": "mg_strom_sensoren", "Hardware": "mg_hardware", "System": "mg_system", "Identität": "mg_identit_t", "Flotte": "mg_flotte", "Verteilung": "mg_verteilung", "Strom": "mg_strom", "Sensorik": "mg_sensorik", "Temperatur": "mg_temperatur", "Updates": "mg_updates"};
  return keys[group] ? t(keys[group]) : group;
}
