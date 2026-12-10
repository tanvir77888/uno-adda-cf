// UNO Adda — Sunset board (v5.26.7): ringSlots() unit tests.
//
// CONTRACT (IMPLEMENTATION-PLAN.md §1c + §6 step 1, GEOMETRY-SPEC.md §3-§4):
//   import { ringSlots } from '../public/ring-geometry.js'
//   ringSlots(seats, mySeatId) -> [{ seat, slot, x, y }]
//   - `seats` is the snapshot seat array (snapshot order = turn order).
//   - The result rotates so ME (mySeatId) is slot 0 (bottom-right) and
//     walks CLOCKWISE from me: result[k].seat === seats[(myIdx + k) % n].
//   - `x, y` are the ellipse-relative offsets dx/rx, dy/ry from
//     GEOMETRY-SPEC §3 (felt centre 0.50,0.50; rx = 0.365W, ry = 0.17H).
//     The live centre is C + (x * RX, y * RY) — see GEOMETRY-SPEC §6.
//   - Direction (+1 / Reverse) does NOT change slots: the function takes
//     no direction input, and adjacency is direction-independent.
//   - Spectator (no me: mySeatId null/undefined, or an id that matches no
//     seat): NO rotation — slot 0 = seats[0], others clockwise in order.
//   - `seat` entries are the SAME seat objects (identity preserved).
//
// If public/ring-geometry.js does not exist yet this file FAILS with a
// named MISSING-IMPLEMENTATION message (exit 1) — it never passes
// vacuously. See tests-new.md for pre- vs post-implementation behaviour.
//
// Plain `node test/ring-slots.js` — NO wrangler, NO server, NO jsdom.
// Exits non-zero on the FIRST failure (house style: shop-apply.js).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_URL = new URL('../public/ring-geometry.js', import.meta.url).href;

let ringSlots;
try {
  ({ ringSlots } = await import(MODULE_URL));
} catch (e) {
  console.log('MISSING IMPLEMENTATION: cannot import ringSlots from public/ring-geometry.js');
  console.log('  Expected module: public/ring-geometry.js exporting ringSlots(seats, mySeatId).');
  console.log('  (IMPLEMENTATION-PLAN.md §6 step 1. The implementation diff has not landed yet.)');
  console.log('  Import error: ' + (e && e.message ? e.message : e));
  process.exit(1);
}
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

// ------------------------------------------------------------ fixtures
// Seats shaped like snapshot seats (room.js snapshotFor): id, playerId,
// name, isYou, isCurrent, cardCount, level, equipped, connected, photo.
function mkSeats(n, meIdx, extra) {
  const seats = [];
  for (let i = 0; i < n; i++) {
    seats.push({
      id: 'seat-' + i,
      playerId: 2000 + i,
      name: 'Player ' + i,
      avatar: i % 4,
      photo: 'photo-' + i + '.jpg',
      isYou: i === meIdx,
      isCurrent: false,
      cardCount: 7 - (i % 7),
      score: 0,
      level: 5 + i,
      equipped: {},
      connected: true,
      isBot: false,
    });
  }
  if (extra) Object.assign(seats, extra);
  return seats;
}
const meId = (seats, meIdx) => seats[meIdx].id;

// Unwrap atan2 angles (screen coords, y down: increasing atan2 ==
// clockwise on screen) starting at slot 0; returns the unwrapped list.
function unwrappedAngles(slots) {
  const angs = slots.map(({ x, y }) => (Math.atan2(y, x) * 180) / Math.PI);
  const out = [angs[0]];
  for (let i = 1; i < angs.length; i++) {
    let a = angs[i];
    while (a <= out[out.length - 1]) a += 360;
    out.push(a);
  }
  return out;
}

// ------------------------------------------------------------ 1. shape
console.log('--- ring-slots: result shape');
{
  const seats = mkSeats(6, 0);
  const r = ringSlots(seats, meId(seats, 0));
  check('shape: 6 seats in -> 6 slots out', Array.isArray(r) && r.length === 6, r && r.length);
  check('shape: every entry has seat/slot/x/y', r.every(
    (e) => e && typeof e === 'object' && 'seat' in e && 'slot' in e &&
      typeof e.x === 'number' && typeof e.y === 'number' &&
      Number.isFinite(e.x) && Number.isFinite(e.y)));
  check('shape: slots are exactly 0..n-1 in order',
    r.map((e) => e.slot).join(',') === '0,1,2,3,4,5', r.map((e) => e.slot).join(','));
  check('shape: seat entries are the SAME objects (identity preserved)',
    r.every((e, k) => e.seat === seats[k]), 'slot 0 is seats[0] when me is seats[0]');
  check('shape: input array is not reordered by the call',
    seats.map((s) => s.id).join(',') === 'seat-0,seat-1,seat-2,seat-3,seat-4,seat-5');
  check('shape: empty seat list -> empty result', ringSlots([], 'nobody').length === 0);
  const r2 = ringSlots(seats, meId(seats, 0));
  check('shape: a second call returns a fresh array (no shared mutation)',
    r2 !== r && r2.length === r.length);
}

// ------------------------------------------------------------ 2. rotation-to-me
// Required counts: 2/6/10/11/12. Every count 2..12 is covered — the slot
// tables exist for all of them (GEOMETRY-SPEC §3) and rotation is the
// same code path at every count, so a per-count slip is caught here.
console.log('--- ring-slots: rotation-to-me for every possible my-index');
for (let n = 2; n <= 12; n++) {
  for (let myIdx = 0; myIdx < n; myIdx++) {
    const seats = mkSeats(n, myIdx);
    const r = ringSlots(seats, meId(seats, myIdx));
    check(`rotate: ${n}p, me=seats[${myIdx}] -> slot 0 is me`,
      r[0].seat === seats[myIdx] && r[0].seat.isYou === true && r[0].slot === 0,
      'slot0=' + (r[0] && r[0].seat && r[0].seat.id));
    check(`rotate: ${n}p, me=seats[${myIdx}] -> slot k holds seats[(myIdx+k)%n]`,
      r.every((e, k) => e.seat === seats[(myIdx + k) % n] && e.slot === k));
  }
}

// ------------------------------------------------------------ 3. clockwise adjacency
console.log('--- ring-slots: clockwise adjacency (turn order == slot order)');
for (let n = 2; n <= 12; n++) {
  for (let myIdx = 0; myIdx < n; myIdx++) {
    const seats = mkSeats(n, myIdx);
    const r = ringSlots(seats, meId(seats, myIdx));
    // Consecutive turn-order seats are consecutive slots (cyclically):
    // slot k and slot k+1 are neighbours in the seat array, and the
    // last slot wraps back to slot 0. This is the owner rule from the
    // brief (11p is right, turns pass neighbour-to-neighbour).
    const adjacent = r.every((e, k) => {
      const next = r[(k + 1) % n];
      const a = seats.indexOf(e.seat);
      const b = seats.indexOf(next.seat);
      return (a + 1) % n === b;
    });
    check(`adjacent: ${n}p, me=seats[${myIdx}] — consecutive turn-order seats are consecutive slots`, adjacent);
    // Geometric cross-check, independent of the table transcription:
    // slot angles about the felt centre must increase strictly when
    // unwrapped from slot 0 (clockwise in screen coords, y down) and
    // the whole ring must span < 360 deg (no seat visited twice).
    const unw = unwrappedAngles(r);
    const increasing = unw.every((a, i) => i === 0 || a > unw[i - 1]);
    const span = unw[unw.length - 1] - unw[0];
    check(`adjacent: ${n}p, me=seats[${myIdx}] — slot angles increase clockwise from me (span ${span.toFixed(1)}deg)`,
      increasing && span > 0 && span < 360, unw.map((a) => a.toFixed(1)).join(','));
  }
}

// ------------------------------------------------------------ 4. my seat is bottom-right
// GEOMETRY-SPEC §3 regularities: slot 0 sits at dx/rx +0.62..+0.70,
// dy/ry +1.07..+1.12, and is the max-x seat among the bottom row
// (dy/ry >= 1.0). The bottom row is the y >= 1.0 band; me is its
// right-most seat at every count.
console.log('--- ring-slots: slot 0 is the bottom-right seat');
for (let n = 2; n <= 12; n++) {
  for (let myIdx = 0; myIdx < n; myIdx++) {
    const seats = mkSeats(n, myIdx);
    const r = ringSlots(seats, meId(seats, myIdx));
    const me = r[0];
    const bottom = r.filter((e) => e.y >= 1.0);
    const maxX = Math.max(...bottom.map((e) => e.x));
    check(`bottom-right: ${n}p, me=seats[${myIdx}] — slot 0 at dx +0.62..+0.70, dy +1.07..+1.12`,
      me.x > 0.6 && me.x < 0.75 && me.y > 1.05 && me.y < 1.15, 'x=' + me.x + ' y=' + me.y);
    check(`bottom-right: ${n}p, me=seats[${myIdx}] — slot 0 is the right-most seat of the bottom row`,
      me.x === maxX, 'me.x=' + me.x + ' maxX=' + maxX);
  }
}

// ------------------------------------------------------------ 5. Reverse does not change slots
// The function takes no direction input (PLAN §1c.4): adjacency is
// direction-independent, only the strip arrows and the direction ring
// flip. So: same seats + same me -> same slots, whatever direction the
// game is in; and the signature must not grow a direction parameter.
console.log('--- ring-slots: Reverse does not change slots');
{
  const seats = mkSeats(6, 2);
  const fwd = ringSlots(seats, meId(seats, 2));
  check('reverse: ringSlots takes exactly (seats, mySeatId) — no direction parameter',
    ringSlots.length === 2, 'length=' + ringSlots.length);
  // A direction flag riding on the seats / game must not leak into slots.
  const seatsRev = mkSeats(6, 2);
  seatsRev.direction = -1;
  seatsRev.forEach((s) => { s.direction = -1; });
  const rev = ringSlots(seatsRev, meId(seatsRev, 2));
  check('reverse: slots are identical with direction -1 stamped on the seats',
    JSON.stringify(rev.map((e) => [e.seat.id, e.slot, e.x, e.y])) ===
    JSON.stringify(fwd.map((e) => [e.seat.id, e.slot, e.x, e.y])));
  check('reverse: slots are deterministic across repeated calls',
    JSON.stringify(ringSlots(seats, meId(seats, 2)).map((e) => [e.seat.id, e.slot, e.x, e.y])) ===
    JSON.stringify(fwd.map((e) => [e.seat.id, e.slot, e.x, e.y])));
  // The slots DO follow the input order (they are not a canonical
  // seating): reversing the seat array reverses the assignment.
  const flipped = ringSlots([...seats].reverse(), meId(seats, 2));
  check('reverse: slots follow the given seat order (reversed input -> reversed assignment)',
    flipped.every((e, k) => e.seat === seats[(2 - k + 6) % 6] || e.seat.id === seats[(2 - k + 6) % 6].id) &&
    flipped[0].seat.id === 'seat-2');
}

// ------------------------------------------------------------ 6. spectator
// PLAN §1c.7: snapshotForSpectator has isYou:false for every seat, so
// there is no "me" to rotate to. Rule: no rotation; slot 0 = seats[0]
// at bottom-right, others clockwise in snapshot order.
console.log('--- ring-slots: spectator (no rotation)');
for (let n = 2; n <= 12; n++) {
  const seats = mkSeats(n, -1); // nobody isYou
  for (const mySeatId of [null, undefined, 'seat-that-does-not-exist']) {
    const r = ringSlots(seats, mySeatId);
    check(`spectator: ${n}p, mySeatId=${String(mySeatId)} -> slot 0 is seats[0], no rotation`,
      r.length === n && r.every((e, k) => e.seat === seats[k] && e.slot === k),
      r.map((e) => e.seat && e.seat.id).join(','));
  }
  // The spectator ring is still clockwise and still bottom-right-first.
  const r = ringSlots(seats, null);
  const unw = unwrappedAngles(r);
  check(`spectator: ${n}p — slot angles still increase clockwise from slot 0`,
    unw.every((a, i) => i === 0 || a > unw[i - 1]));
  check(`spectator: ${n}p — slot 0 is still the bottom-right seat`,
    r[0].x > 0.6 && r[0].y > 1.05);
}

console.log('\nring-slots: ' + passCount + ' PASS, 0 FAIL');
