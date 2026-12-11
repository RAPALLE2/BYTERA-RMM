// gridengine.js
// -------------
// SHARED grid engine for the client view (dashlayout.js) AND the
// dashboard (fleetdash.js). Both use exactly the same code - so
// the grids are guaranteed to behave identically (same column count,
// same cell height, same snapping, same collision resolution).
//
// Tile model (identical in both views):
//   gx = column (0-based), gy = row (0-based)
//   gw = width in cells,   gh = height in cells
//
// Important: tiles ALWAYS lie on whole cells and can never leave the grid
// to the right (gx + gw <= COLS is enforced everywhere).

// ---- grid constants (single source of truth for both views) ----
export const COLS = 5;         // fixed number of columns
export const BASE_ROWS = 4;    // base height (rows), grows downwards
export const ROW_H = 150;      // row height in px
export const GAP = 14;         // gap between cells in px

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Do two tiles overlap?
export function overlap(a, b) {
  return a.gx < b.gx + b.gw && a.gx + a.gw > b.gx && a.gy < b.gy + b.gh && a.gy + a.gh > b.gy;
}

// Force a tile hard into the grid: limit the size and shift the position so
// that it lies completely inside the columns.
export function clampTile(t) {
  t.gw = clamp(Math.round(t.gw || 1), 1, COLS);
  t.gh = Math.max(1, Math.round(t.gh || 1));
  t.gx = clamp(Math.round(t.gx || 0), 0, COLS - t.gw);
  t.gy = Math.max(0, Math.round(t.gy || 0));
  return t;
}

// Resolve collisions: the active tile (and optionally further "fixed" ones)
// stay, all others are pushed downwards in y order.
// isFixed(p) may mark additional tiles as immovable
// (e.g. folders in the client view so that they do not flee when something is dragged onto them).
export function compact(tiles, active, isFixed = null) {
  const fixed = tiles.filter((p) => p === active || (isFixed ? isFixed(p) : false));
  const placed = [...fixed];
  const rest = tiles.filter((p) => !fixed.includes(p)).sort((a, b) => a.gy - b.gy || a.gx - b.gx);
  for (const p of rest) {
    let guard = 0;
    while (placed.some((q) => overlap(p, q)) && guard++ < 500) p.gy++;
    placed.push(p);
  }
}

// How many rows does the grid need? (at least BASE_ROWS = 4 high)
export function neededRows(tiles) {
  return Math.max(BASE_ROWS, ...tiles.map((p) => (p.gy || 0) + (p.gh || 1)), 0);
}

// First free position for a gw×gh tile (otherwise append at the bottom).
export function findFreeSpot(tiles, gw, gh) {
  const rows = neededRows(tiles) + gh;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x <= COLS - gw; x++) {
      const cand = { gx: x, gy: y, gw, gh };
      if (!tiles.some((p) => overlap(cand, p))) return { gx: x, gy: y };
    }
  }
  return { gx: 0, gy: neededRows(tiles) };
}

// Determine the cell dimensions of the grid in the current host.
export function cellSize(host) {
  const rect = host.getBoundingClientRect();
  const cw = (rect.width - GAP * (COLS - 1)) / COLS;
  return { rect, cw, ch: ROW_H };
}

// Apply a grid position to a card.
export function applyGridPos(card, tile) {
  card.style.gridColumn = `${tile.gx + 1} / span ${tile.gw}`;
  card.style.gridRow = `${tile.gy + 1} / span ${tile.gh}`;
  // Phone mode (mobile.css stacks everything into ONE column): "order" makes
  // sure the stacking order matches the visual desktop order
  // (first row, then column). No effect on the desktop because there
  // all tiles have explicit gridColumn/gridRow positions.
  card.style.order = (tile.gy || 0) * 1000 + (tile.gx || 0);
}

// Update the host height when tiles grow downwards.
export function growHostIfNeeded(host, tiles) {
  const rows = neededRows(tiles);
  host.style.minHeight = `${rows * ROW_H + (rows - 1) * GAP}px`;
}

