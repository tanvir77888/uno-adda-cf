// UNO Adda — Sunset board (v5.26.7): geometry test.
//
// Guards against transcription drift: the slot coordinates the
// implementation ships (via ringSlots) must match GEOMETRY-SPEC §3
// within ±0.01 — in BOTH forms the spec gives:
//   - dx/rx, dy/ry: offset from felt centre (0.50, 0.50) divided by the
//     felt half-axes (rx = 0.365W, ry = 0.17H) — the aspect-ratio-
//     independent numbers the implementation must use (GEOMETRY-SPEC §6);
//   - cx, cy: the same centres as fractions of canvas width/height.
// The cx/cy check is derived from x/y (cx = 0.5 + x*0.365,
// cy = 0.5 + y*0.17), so a single wrong number fails twice, in two
// independent transcriptions of the same spec table.
//
// This file embeds the §3 tables verbatim (its own transcription).
// If the implementation's table and this file disagree by more than
// ±0.01 on any slot, one of the two transcriptions drifted — check
// both against GEOMETRY-SPEC.md before "fixing" either side.
//
// CONTRACT: import { ringSlots } from '../public/ring-geometry.js',
// ringSlots(seats, mySeatId) -> [{ seat, slot, x, y }] with x = dx/rx,
// y = dy/ry (see ring-slots.js for the full contract).
//
// If public/ring-geometry.js does not exist yet this file FAILS with a
// named MISSING-IMPLEMENTATION message (exit 1) — it never passes
// vacuously. See tests-new.md for pre- vs post-implementation behaviour.
//
// Plain `node test/ring-geometry.js` — NO wrangler, NO server, NO jsdom.
// Exits non-zero on the FIRST failure (house style: shop-apply.js).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let mod;
try {
  mod = await import('../public/ring-geometry.js');
} catch (e) {
  console.log('MISSING IMPLEMENTATION: cannot import public/ring-geometry.js');
  console.log('  Expected module: public/ring-geometry.js exporting ringSlots(seats, mySeatId).');
  console.log('  (IMPLEMENTATION-PLAN.md §6 step 1. The implementation diff has not landed yet.)');
  console.log('  Import error: ' + (e && e.message ? e.message : e));
  process.exit(1);
}
const { ringSlots } = mod;
if (typeof ringSlots !== 'function') {
  console.log('MISSING IMPLEMENTATION: public/ring-geometry.js does not export a ringSlots function.');
  process.exit(1);
}

let passCount = 0;
function check(name, cond, extra) {
  if (cond) {
    passCount++;
    console.log('PASS  ' + name + (extra !== undefined ? ' — ' + extra : ''));
  } else {
    console.log('FAIL  ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : ''));
    process.exit(1);
  }
}
const TOL = 0.01;
const close = (a, b) => Math.abs(a - b) <= TOL;

// GEOMETRY-SPEC §3, transcribed verbatim. Each row: [dx/rx, dy/ry, cx, cy].
// Slot order is clockwise from me (slot 0 = me, bottom-right); §4.
//
// GROUNDING (geometry-verify-a.md, Verifier A, counts 2–6): the §3
// tables for 2p–6p below are CONFIRMED AS WRITTEN — seat centres agree
// within ±0.004 (primary method) / ±0.008 (two independent methods),
// §4 slot orders all match exactly. Do NOT "correct" them with the
// measured dy/ry table's +0.010…+0.016 deltas: those are documented
// method bias (Note N1 — the face-blob centre sits ~3 px below the
// disc centre, amplified ×5.9 by ry = 0.17; raw cy agrees to ±0.003).
// This test asserts the SPEC values, not the biased measured values.
//   7–12p tables: CONFIRMED AS WRITTEN by Verifier B (geometry-verify-b.md,
//   2026-11-27) — all 54 seat centres agree within ±0.002, §4 orders all
//   match. One §3 correction, NOT pinned here: 12p photo-D 0.085W → 0.080W,
//   already carried in the implementation (RING_PHOTO_D) and in
//   test-frame-collision.js §7 RING_SLOTS. This file pins slot centres
//   only (no D, no §5 label offsets — the live label stack is in-flow,
//   so B's §5 badge/LVL offset refinements have no code to change).
//   dy/ry deltas are N1 method bias (as for 2–6p): do not "correct" them.
const EXPECTED = {
  2: [
    [0.70, 1.09, 0.755, 0.685],
    [-0.01, -1.38, 0.496, 0.266],
  ],
  3: [
    [0.70, 1.12, 0.754, 0.690],
    [-0.66, -1.31, 0.259, 0.277],
    [0.66, -1.31, 0.740, 0.277],
  ],
  4: [
    [0.70, 1.09, 0.755, 0.685],
    [-0.68, 1.08, 0.251, 0.683],
    [-0.66, -1.35, 0.258, 0.270],
    [0.66, -1.36, 0.742, 0.269],
  ],
  5: [
    [0.70, 1.09, 0.754, 0.686],
    [-0.68, 1.09, 0.253, 0.685],
    [-1.09, -0.08, 0.101, 0.486],
    [-0.66, -1.35, 0.259, 0.271],
    [0.66, -1.35, 0.740, 0.271],
  ],
  6: [
    [0.70, 1.11, 0.755, 0.689],
    [-0.68, 1.12, 0.253, 0.690],
    [-1.10, -0.05, 0.100, 0.491],
    [-0.66, -1.31, 0.259, 0.278],
    [0.66, -1.31, 0.741, 0.278],
    [1.11, -0.05, 0.905, 0.491],
  ],
  7: [
    [0.70, 1.11, 0.754, 0.689],
    [-0.67, 1.12, 0.254, 0.690],
    [-1.09, -0.05, 0.101, 0.491],
    [-0.66, -1.31, 0.259, 0.278],
    [0.02, -1.54, 0.506, 0.239],
    [0.66, -1.31, 0.741, 0.278],
    [1.11, -0.05, 0.904, 0.491],
  ],
  8: [
    [0.69, 1.11, 0.753, 0.689],
    [-0.01, 1.13, 0.497, 0.692],
    [-0.67, 1.12, 0.254, 0.690],
    [-1.09, -0.06, 0.101, 0.490],
    [-0.66, -1.32, 0.260, 0.275],
    [-0.01, -1.46, 0.497, 0.251],
    [0.66, -1.32, 0.740, 0.275],
    [1.11, -0.06, 0.904, 0.490],
  ],
  9: [
    [0.70, 1.10, 0.754, 0.687],
    [-0.68, 1.11, 0.253, 0.688],
    [-1.10, 0.12, 0.099, 0.520],
    [-1.11, -0.83, 0.096, 0.359],
    [-0.65, -1.39, 0.263, 0.264],
    [0.01, -1.55, 0.505, 0.236],
    [0.65, -1.38, 0.738, 0.266],
    [1.11, -0.84, 0.904, 0.358],
    [1.10, 0.11, 0.902, 0.519],
  ],
  10: [
    [0.62, 1.07, 0.727, 0.682],
    [-1.07, 0.60, 0.109, 0.602],
    [-1.11, -0.12, 0.095, 0.480],
    [-1.07, -0.99, 0.111, 0.331],
    [-0.61, -1.40, 0.279, 0.262],
    [0.01, -1.56, 0.505, 0.234],
    [0.61, -1.39, 0.724, 0.264],
    [1.07, -0.96, 0.889, 0.336],
    [1.11, -0.18, 0.905, 0.470],
    [1.08, 0.62, 0.893, 0.605],
  ],
  11: [
    [0.62, 1.08, 0.728, 0.683],
    [-0.63, 1.07, 0.271, 0.682],
    [-1.07, 0.61, 0.109, 0.603],
    [-1.11, -0.12, 0.095, 0.480],
    [-1.07, -0.99, 0.111, 0.331],
    [-0.61, -1.39, 0.279, 0.263],
    [0.01, -1.56, 0.505, 0.234],
    [0.62, -1.39, 0.725, 0.264],
    [1.07, -0.96, 0.889, 0.336],
    [1.11, -0.17, 0.905, 0.471],
    [1.08, 0.62, 0.894, 0.606],
  ],
  12: [
    [0.62, 1.08, 0.728, 0.684],
    [-0.01, 1.16, 0.495, 0.697],
    [-0.63, 1.08, 0.270, 0.683],
    [-1.07, 0.61, 0.109, 0.603],
    [-1.11, -0.12, 0.095, 0.480],
    [-1.07, -0.99, 0.111, 0.331],
    [-0.61, -1.40, 0.278, 0.262],
    [0.01, -1.57, 0.505, 0.233],
    [0.62, -1.39, 0.726, 0.263],
    [1.07, -0.96, 0.890, 0.336],
    [1.11, -0.17, 0.906, 0.471],
    [1.08, 0.62, 0.894, 0.606],
  ],
};

// Felt half-axes from GEOMETRY-SPEC §2 (fractions of canvas).
const FELT_RX = 0.365;
const FELT_RY = 0.17;

function mkSeats(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: 'seat-' + i, playerId: 2000 + i, name: 'Player ' + i,
    isYou: i === 0, isCurrent: false, cardCount: 7, level: 10,
    equipped: {}, connected: true, isBot: false,
  }));
}

// ------------------------------------------------------------ 1. slot coordinates vs §3
console.log('--- ring-geometry: slot coordinates match GEOMETRY-SPEC §3 (±0.01)');
for (let n = 2; n <= 12; n++) {
  const seats = mkSeats(n);
  const r = ringSlots(seats, 'seat-0');
  check(`${n}p: ${n} slots returned`, r.length === n, r.length);
  for (let k = 0; k < n; k++) {
    const [ex, ey, ecx, ecy] = EXPECTED[n][k];
    const got = r[k];
    check(`${n}p slot ${k}: dx/rx ${ex} dy/ry ${ey}`,
      got && got.slot === k && close(got.x, ex) && close(got.y, ey),
      got ? `x=${got.x} y=${got.y}` : 'missing slot');
    // Same centre in canvas fractions, derived through the §2 felt axes.
    const cx = 0.5 + got.x * FELT_RX;
    const cy = 0.5 + got.y * FELT_RY;
    check(`${n}p slot ${k}: canvas centre cx ${ecx} cy ${ecy} (derived)`,
      close(cx, ecx) && close(cy, ecy), `cx=${cx.toFixed(3)} cy=${cy.toFixed(3)}`);
  }
}

// ------------------------------------------------------------ 2. coordinates attach to SLOTS, not seats
// Rotating me to a different index must not move any slot's coordinates:
// the slot table is fixed per count; only the seat-to-slot assignment
// rotates (PLAN §1c.2-3).
console.log('--- ring-geometry: coordinates are slot-fixed under rotation');
for (const n of [2, 6, 10, 11, 12]) {
  for (const myIdx of [1, Math.floor(n / 2), n - 1]) {
    const seats = mkSeats(n);
    seats.forEach((s, i) => { s.isYou = i === myIdx; });
    const r = ringSlots(seats, 'seat-' + myIdx);
    const ok = r.every((e, k) => close(e.x, EXPECTED[n][k][0]) && close(e.y, EXPECTED[n][k][1]));
    check(`${n}p, me=seats[${myIdx}]: slot coordinates unchanged by rotation`, ok,
      r.map((e) => `${e.x},${e.y}`).join(' | '));
  }
}

// ------------------------------------------------------------ 3. §3 regularities (independent guards)
console.log('--- ring-geometry: §3 regularities hold at every count');
for (let n = 2; n <= 12; n++) {
  const seats = mkSeats(n);
  const r = ringSlots(seats, 'seat-0');
  // Side columns sit just outside the felt edge: |dx/rx| ≈ 1.07–1.11.
  // (2p/3p/4p have no side seats at all — the range check below only
  // applies where side seats exist; the count is pinned separately.)
  const sides = r.filter((e) => Math.abs(e.x) > 1.0);
  const expectedSides = { 2: 0, 3: 0, 4: 0, 5: 1, 6: 2, 7: 2, 8: 2, 9: 4, 10: 6, 11: 6, 12: 6 }[n];
  check(`${n}p: ${expectedSides} side-column seats (9p has 4, 10p/11p/12p have 6)`,
    sides.length === expectedSides, 'sides=' + sides.length);
  check(`${n}p: side seats sit at |dx/rx| 1.07–1.11 (just outside the felt)`,
    sides.every((e) => Math.abs(e.x) >= 1.07 - TOL && Math.abs(e.x) <= 1.11 + TOL),
    sides.map((e) => e.x).join(',') || '(no side seats)');
  // Top row sits further out than the bottom (strip occupies the top).
  const top = r.filter((e) => e.y < -1.0);
  const bottom = r.filter((e) => e.y > 1.0);
  check(`${n}p: top row at dy/ry <= -1.31, bottom row at +1.07..+1.16`,
    top.length > 0 && top.every((e) => e.y <= -1.31 + TOL) &&
    bottom.length > 0 && bottom.every((e) => e.y >= 1.07 - TOL && e.y <= 1.16 + TOL),
    'top=' + top.map((e) => e.y).join(',') + ' bottom=' + bottom.map((e) => e.y).join(','));
  // Me is always the bottom-right seat (max cx among bottom seats).
  const maxX = Math.max(...bottom.map((e) => e.x));
  check(`${n}p: me (slot 0) is the bottom-right seat`, r[0].x === maxX && r[0].y >= 1.07 - TOL,
    'me=(' + r[0].x + ',' + r[0].y + ') maxX=' + maxX);
}

// ------------------------------------------------------------ 4. optional RING_SLOTS export
// If the module also exports its raw per-count table, it must agree
// with §3 too. Absence is NOT a failure — the export is optional.
console.log('--- ring-geometry: optional RING_SLOTS export');
if (mod.RING_SLOTS) {
  for (let n = 2; n <= 12; n++) {
    const table = mod.RING_SLOTS[n] || mod.RING_SLOTS[String(n)];
    check(`${n}p: exported RING_SLOTS[${n}] exists`, Array.isArray(table) && table.length === n);
    table.forEach((row, k) => {
      const x = row.x !== undefined ? row.x : row[0];
      const y = row.y !== undefined ? row.y : row[1];
      check(`${n}p: RING_SLOTS[${n}][${k}] matches §3`,
        close(x, EXPECTED[n][k][0]) && close(y, EXPECTED[n][k][1]), `x=${x} y=${y}`);
    });
  }
} else {
  console.log('  (skip — module does not export RING_SLOTS; ringSlots() alone is the contract)');
}

console.log('\nring-geometry: ' + passCount + ' PASS, 0 FAIL');
