// metricshistory.js
// -----------------
// Collects the live metrics arriving via Socket.IO per client in a
// ring buffer so that the history charts have something to show.
// Every measuring point gets a timestamp so that the time range dropdown
// (e.g. "last 5 minutes" / "last hour") works and the hover
// tooltip can show the exact time.
//
// The permanent history lives in the backend (SQLite, table metrics_history,
// default: unlimited retention). When a client is opened, it is loaded here via
// seedHistory() - so after a browser reload the graphs are
// immediately filled with the COMPLETE previous history again.

const MAX_POINTS = 50000; // upper limit in browser RAM (~5.8 days at a 10 s rhythm)

// clientId -> { cpu: [...], ram: [...], netIn: [...], netOut: [...], ts: [...] }
const history = {};

export function recordMetrics(clientId, metrics) {
  if (!history[clientId]) {
    history[clientId] = { cpu: [], ram: [], netIn: [], netOut: [], ts: [] };
  }
  const h = history[clientId];

  const cpu = metrics.cpuLoad ?? 0;
  const ram = metrics.memTotal ? (metrics.memUsed / metrics.memTotal) * 100 : 0;

  h.cpu.push(cpu);
  h.ram.push(ram);
  h.netIn.push(metrics.netIn ?? 0);
  h.netOut.push(metrics.netOut ?? 0);
  h.ts.push(Date.now());

  for (const key of Object.keys(h)) {
    if (h[key].length > MAX_POINTS) h[key].shift();
  }
}

// Remembers for which clients the persisted history was already loaded from the backend
// so that it does not happen again on every render.
const seeded = new Set();

export function hasSeeded(clientId) {
  return seeded.has(clientId);
}

// Fills the (empty) in-memory history with the measuring points stored by the backend.
// 'points' is an array of { ts, cpu, ram, net_in, net_out }
// (ascending by time). Existing, newer live points are
// kept - the stored points are prepended.
export function seedHistory(clientId, points) {
  seeded.add(clientId);
  if (!points || !points.length) {
    if (!history[clientId]) history[clientId] = { cpu: [], ram: [], netIn: [], netOut: [], ts: [] };
    return;
  }
  const existing = history[clientId] || { cpu: [], ram: [], netIn: [], netOut: [], ts: [] };
  // Only keep live points that are NEWER than the last stored point
  // to avoid duplicates.
  const lastStoredTs = points[points.length - 1].ts;
  const keep = { cpu: [], ram: [], netIn: [], netOut: [], ts: [] };
  for (let i = 0; i < existing.ts.length; i++) {
    if (existing.ts[i] > lastStoredTs) {
      keep.cpu.push(existing.cpu[i]);
      keep.ram.push(existing.ram[i]);
      keep.netIn.push(existing.netIn[i]);
      keep.netOut.push(existing.netOut[i]);
      keep.ts.push(existing.ts[i]);
    }
  }
  const merged = { cpu: [], ram: [], netIn: [], netOut: [], ts: [] };
  for (const p of points) {
    merged.cpu.push(p.cpu ?? 0);
    merged.ram.push(p.ram ?? 0);
    merged.netIn.push(p.net_in ?? 0);
    merged.netOut.push(p.net_out ?? 0);
    merged.ts.push(p.ts);
  }
  for (let i = 0; i < keep.ts.length; i++) {
    merged.cpu.push(keep.cpu[i]);
    merged.ram.push(keep.ram[i]);
    merged.netIn.push(keep.netIn[i]);
    merged.netOut.push(keep.netOut[i]);
    merged.ts.push(keep.ts[i]);
  }
  for (const key of Object.keys(merged)) {
    while (merged[key].length > MAX_POINTS) merged[key].shift();
  }
  history[clientId] = merged;
}

// Returns the complete history
export function getHistory(clientId) {
  return history[clientId] || { cpu: [], ram: [], netIn: [], netOut: [], ts: [] };
}

// Returns only the measuring points of the last N milliseconds (for the
// time range dropdown). rangeMs = null means "everything".
export function getHistoryRange(clientId, rangeMs) {
  const h = getHistory(clientId);
  if (!rangeMs || !h.ts.length) return h;

  const cutoff = Date.now() - rangeMs;
  // Find the first index that lies within the time range
  let startIdx = 0;
  for (let i = 0; i < h.ts.length; i++) {
    if (h.ts[i] >= cutoff) { startIdx = i; break; }
    startIdx = i;
  }
  return {
    cpu: h.cpu.slice(startIdx),
    ram: h.ram.slice(startIdx),
    netIn: h.netIn.slice(startIdx),
    netOut: h.netOut.slice(startIdx),
    ts: h.ts.slice(startIdx),
  };
}

// Available time ranges for the dropdown (label -> milliseconds, null = everything)
export const TIME_RANGES = [
  { label: "5 min", ms: 5 * 60 * 1000 },
  { label: "15 min", ms: 15 * 60 * 1000 },
  { label: "1 h", ms: 60 * 60 * 1000 },
  { label: "3 h", ms: 3 * 60 * 60 * 1000 },
  { label: "All", ms: null },
];
