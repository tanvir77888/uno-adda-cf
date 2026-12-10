// UNO Adda — Sunset board (v5.26.7): ring geometry module.
//
// Pure slot assignment for the ring, importable by the test suites:
//   import { ringSlots } from '../public/ring-geometry.js'
//   ringSlots(seats, mySeatId) -> [{ seat, slot, x, y, dx, dy }]
// with x === dx and y === dy, the ellipse-relative coords from
// GEOMETRY-SPEC §3 (dx/rx, dy/ry from the felt centre). The page
// itself loads public/app.js as a classic script and carries an
// identical inline copy of ringSlots there (extraction-safe for
// tests-new/edge-cases.js, which lifts it verbatim); this module is
// the copy the ring-geometry/ring-slots suites import. Keep all
// three copies in sync — the geometry suites guard each one
// (test/ring-slots.js + test/ring-geometry.js guard this module;
// tests-new/edge-cases.js guards the app.js copy).
//
// 12p photo-D is 0.080, NOT the spec's 0.085 (Geometry B, 2026-11-27:
// corrected to 0.080, identical to 11p — six convergent lines of
// evidence; 0.085 breaks the monotonic-shrink series). The 12p slot
// centres are unchanged (all 54 agree ±0.002).
//
// No DOM, no game state, no imports — unit-testable.

export const RING_SLOTS = {
  2: [[0.70, 1.09], [-0.01, -1.38]],
  3: [[0.70, 1.12], [-0.66, -1.31], [0.66, -1.31]],
  4: [[0.70, 1.09], [-0.68, 1.08], [-0.66, -1.35], [0.66, -1.36]],
  5: [[0.70, 1.09], [-0.68, 1.09], [-1.09, -0.08], [-0.66, -1.35], [0.66, -1.35]],
  6: [[0.70, 1.11], [-0.68, 1.12], [-1.10, -0.05], [-0.66, -1.31], [0.66, -1.31], [1.11, -0.05]],
  7: [[0.70, 1.11], [-0.67, 1.12], [-1.09, -0.05], [-0.66, -1.31], [0.02, -1.54], [0.66, -1.31], [1.11, -0.05]],
  8: [[0.69, 1.11], [-0.01, 1.13], [-0.67, 1.12], [-1.09, -0.06], [-0.66, -1.32], [-0.01, -1.46], [0.66, -1.32], [1.11, -0.06]],
  9: [[0.70, 1.10], [-0.68, 1.11], [-1.10, 0.12], [-1.11, -0.83], [-0.65, -1.39], [0.01, -1.55], [0.65, -1.38], [1.11, -0.84], [1.10, 0.11]],
  10: [[0.62, 1.07], [-1.07, 0.60], [-1.11, -0.12], [-1.07, -0.99], [-0.61, -1.40], [0.01, -1.56], [0.61, -1.39], [1.07, -0.96], [1.11, -0.18], [1.08, 0.62]],
  11: [[0.62, 1.08], [-0.63, 1.07], [-1.07, 0.61], [-1.11, -0.12], [-1.07, -0.99], [-0.61, -1.39], [0.01, -1.56], [0.62, -1.39], [1.07, -0.96], [1.11, -0.17], [1.08, 0.62]],
  12: [[0.62, 1.08], [-0.01, 1.16], [-0.63, 1.08], [-1.07, 0.61], [-1.11, -0.12], [-1.07, -0.99], [-0.61, -1.40], [0.01, -1.57], [0.62, -1.39], [1.07, -0.96], [1.11, -0.17], [1.08, 0.62]],
};

export const RING_PHOTO_D = { 2: 0.098, 3: 0.090, 4: 0.090, 5: 0.089, 6: 0.086, 7: 0.086, 8: 0.085, 9: 0.084, 10: 0.082, 11: 0.080, 12: 0.080 };

// Rotate the snapshot seat array (already turn order) so me is first,
// then assign seats[(myIdx+k)%n] to slot k walking CLOCKWISE.
// Spectators pass mySeatId == null: no rotation, slot 0 = seats[0]
// at bottom-right. A third argument (direction) is accepted and
// ignored — Reverse never changes slots.
export function ringSlots(seats, mySeatId) {
  const list = Array.isArray(seats) ? seats.slice() : [];
  const n = list.length;
  if (!n) return [];
  const table = RING_SLOTS[n] || (n === 1 ? [RING_SLOTS[2][0]] : RING_SLOTS[12]);
  let start = 0;
  if (mySeatId != null) {
    const i = list.findIndex((s) => s && s.id === mySeatId);
    if (i >= 0) start = i;
  }
  const out = [];
  for (let k = 0; k < n; k++) {
    const slot = table[Math.min(k, table.length - 1)];
    out.push({ seat: list[(start + k) % n], slot: k, x: slot[0], y: slot[1], dx: slot[0], dy: slot[1] });
  }
  return out;
}
