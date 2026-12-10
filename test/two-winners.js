'use strict';
/*
 * Two-winners + reshuffle tests (owner rules, 2026-11-23).
 *
 * RULE 1: rounds that START with 5+ seats (rules.twoWinners, latched
 * by the room at round start) do not end at the first empty hand —
 * the first finisher is rank 1 and sits out, play continues, and the
 * round ends when a second player finishes (rank 2). 2–4 seat rounds
 * (and any round without the flag) end at the first finisher.
 *
 * RULE 2: when the draw deck runs out mid-round, the discard pile is
 * reshuffled into it (top card stays) and play continues.
 *
 * Engine-level, deterministic where it matters. Run:
 *   node test/two-winners.js
 */
import * as G from '../src/game.js';

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}

const card = (id, color, kind, value = null) => ({ id, color, kind, value });
// v5.26.8: the +4 challenge rule is removed — no challenge key here;
// the engine ignores a legacy one, and the stress loop below no
// longer attempts challenges.
const RULES = { stacking: true, allWild: false };

// A round normalized to a known table: red 5 on top, no pending, the
// given seat to move. Hands are replaced wholesale per test.
function rig(seatCount, twoWinners) {
  const seats = Array.from({ length: seatCount }, (_, i) => 'p' + i);
  const s = G.createRound(seats, { ...RULES, twoWinners });
  if (s.phase === 'firstColor') G.applyFirstColor(s, seats[0], 'red');
  s.discard = [card('top', 'red', 'number', 5)];
  s.currentColor = 'red';
  s.phase = 'playing';
  s.pendingDraw = 0;
  s.pendingKind = null;
  s.lastWild4 = null;
  s.drewCardId = null;
  s.unoSuspect = null;
  s.direction = 1; // an opening Reverse flip must not leak into the rig
  s.turnIdx = 0;
  return { s, seats };
}
const filler = (prefix, n) => Array.from({ length: n }, (_, i) => card(prefix + i, 'blue', 'number', (i % 9) + 1));

// ------------------------------------------------------------ A1: continuation + ranks
{
  const { s, seats } = rig(6, true);
  s.hands.p0 = [card('a1', 'red', 'number', 9)];
  s.hands.p1 = [card('a2', 'red', 'number', 8)];
  for (const id of seats.slice(2)) s.hands[id] = filler('a-' + id, 3);
  const r1 = G.applyPlay(s, 'p0', 'a1', { callUno: false });
  check('A1: first finisher play accepted', r1.ok, r1.error);
  check('A1: round CONTINUES after the 1st finisher (5+ seats)', s.phase === 'playing', 'phase=' + s.phase);
  check('A1: rank 1 recorded', JSON.stringify(s.finishOrder) === '["p0"]', JSON.stringify(s.finishOrder));
  check('A1: player_finished event carries rank 1',
    r1.events.some((e) => e.type === 'player_finished' && e.seatId === 'p0' && e.rank === 1));
  check('A1: turn moved to the next active player, not the finisher', G.currentSeatId(s) === 'p1', G.currentSeatId(s));
  const r2 = G.applyPlay(s, 'p1', 'a2', { callUno: false });
  check('A1: second finisher play accepted', r2.ok, r2.error);
  check('A1: round ends at the 2nd finisher', s.phase === 'finished', 'phase=' + s.phase);
  check('A1: winnerSeatId is rank 1', s.winnerSeatId === 'p0', s.winnerSeatId);
  check('A1: finishOrder is [rank1, rank2]', JSON.stringify(s.finishOrder) === '["p0","p1"]', JSON.stringify(s.finishOrder));
  const end = r2.events.find((e) => e.type === 'round_end');
  check('A1: round_end event carries both ranks', !!end && JSON.stringify(end.finishOrder) === '["p0","p1"]');
}

// ------------------------------------------------------------ A2: finishing +2 is a BLOCKED finish (unified boundary rule)
// Owner clarification 2026-11-24 22:08 supersedes the original A2:
// a power card played as the last card earns NO rank and its effect
// does NOT trigger — no pending stack faces the next player.
{
  const { s, seats } = rig(6, true);
  s.hands.p0 = [card('b1', 'red', 'draw2')];
  s.hands.p1 = [card('b2', 'red', 'number', 3), ...filler('b-p1', 2)];
  for (const id of seats.slice(2)) s.hands[id] = filler('b-' + id, 3);
  const r = G.applyPlay(s, 'p0', 'b1', { callUno: false });
  check('A2: finishing +2 accepted as a play', r.ok, r.error);
  check('A2: round continues — a power card earns NO rank (blocked finish, +2 tax)',
    s.phase === 'playing' && s.finishOrder.length === 0 && s.hands.p0.length === 2,
    'phase=' + s.phase + ' order=' + JSON.stringify(s.finishOrder) + ' hand=' + s.hands.p0.length);
  check('A2: UNIFIED BOUNDARY — no pending stack faces the next player',
    s.pendingDraw === 0 && s.pendingKind === null && G.currentSeatId(s) === 'p1',
    'pending=' + s.pendingDraw + ' current=' + G.currentSeatId(s));
  const r2 = G.applyPlay(s, 'p1', 'b2', { callUno: false });
  check('A2: the next player simply plays a normal matching card', r2.ok && s.hands.p1.length === 2,
    'hand=' + s.hands.p1.length);
}

// ------------------------------------------------------------ A3: a finishing skip is a BLOCKED finish (unified boundary rule)
// The skip does NOT skip anyone; rotation-skips-finisher behaviour
// for genuine (number-card) finishers is covered by A1 and the S
// stress rounds below.
{
  const { s, seats } = rig(6, true);
  s.hands.p0 = [card('c1', 'red', 'skip')];
  for (const id of seats.slice(1)) s.hands[id] = filler('c-' + id, 3);
  const r = G.applyPlay(s, 'p0', 'c1', { callUno: false });
  check('A3: finishing skip accepted as a play', r.ok, r.error);
  check('A3: UNIFIED BOUNDARY — the skip skips NOBODY: no rank, no skipped event, turn passes to p1',
    s.phase === 'playing' && s.finishOrder.length === 0 && s.hands.p0.length === 2
      && G.currentSeatId(s) === 'p1' && !r.events.some((e) => e.type === 'skipped'),
    'current=' + G.currentSeatId(s) + ' hand=' + s.hands.p0.length);
}

// ------------------------------------------------------------ A4: last active player takes rank 2 by default
{
  const { s } = rig(5, true);
  // Simulate the table having shrunk to two active players (the rest
  // finished/left/forfeited): the engine invariant under test is that
  // a finish leaving ONE active player ends the round with that
  // player as rank 2.
  s.seats = ['p0', 'p1'];
  s.hands = { p0: [card('d1', 'red', 'number', 4)], p1: filler('d-p1', 4) };
  s.turnIdx = 0;
  const r = G.applyPlay(s, 'p0', 'd1', { callUno: false });
  check('A4: finish accepted', r.ok, r.error);
  check('A4: round ends with the last active player as rank 2',
    s.phase === 'finished' && JSON.stringify(s.finishOrder) === '["p0","p1"]',
    'phase=' + s.phase + ' order=' + JSON.stringify(s.finishOrder));
}

// ------------------------------------------------------------ B: classic rounds unchanged
{
  const { s, seats } = rig(4, false);
  s.hands.p0 = [card('e1', 'red', 'number', 9)];
  for (const id of seats.slice(1)) s.hands[id] = filler('e-' + id, 3);
  const r = G.applyPlay(s, 'p0', 'e1', { callUno: false });
  check('B: 4-seat round ends at the first finisher', r.ok && s.phase === 'finished', 'phase=' + s.phase);
  check('B: single winner, finishOrder has one entry',
    s.winnerSeatId === 'p0' && JSON.stringify(s.finishOrder) === '["p0"]');
}
{
  const { s, seats } = rig(6, false);
  s.hands.p0 = [card('f1', 'red', 'number', 9)];
  for (const id of seats.slice(1)) s.hands[id] = filler('f-' + id, 3);
  const r = G.applyPlay(s, 'p0', 'f1', { callUno: false });
  check('B: 6 seats WITHOUT the twoWinners flag still ends at the first finisher',
    r.ok && s.phase === 'finished' && s.finishOrder.length === 1, 'phase=' + s.phase);
}

// ------------------------------------------------------------ C: deck-exhaustion reshuffle
{
  const seats = ['p0', 'p1', 'p2', 'p3'];
  const s = G.createRound(seats, { ...RULES });
  if (s.phase === 'firstColor') G.applyFirstColor(s, seats[0], 'red');
  // Drain the draw deck to a single card; everything else goes UNDER
  // the current top discard.
  const topBefore = G.topCard(s);
  const moved = s.deck.splice(1); // deck keeps exactly 1 card
  s.discard = [...moved, ...s.discard];
  const totalBefore = s.deck.length + s.discard.length + seats.reduce((n, id) => n + s.hands[id].length, 0);
  check('C: setup conserves the 118-card shoe (recipe mix)', totalBefore === 118, 'total=' + totalBefore);
  check('C: setup has deck=1 and a deep discard pile', s.deck.length === 1 && s.discard.length > 10,
    'deck=' + s.deck.length + ' discard=' + s.discard.length);
  // Force a 4-card pending draw on the current player: the draw must
  // cross the reshuffle boundary (1 from the deck, 3 from the pile).
  const me = G.currentSeatId(s);
  const handBefore = s.hands[me].length;
  s.pendingDraw = 4;
  s.pendingKind = 'draw2';
  const r = G.applyDraw(s, me);
  check('C: pending draw across the reshuffle succeeds', r.ok, r.error);
  check('C: all 4 cards were dealt', s.hands[me].length === handBefore + 4,
    'hand=' + s.hands[me].length + ' was ' + handBefore);
  check('C: top discard card unchanged by the reshuffle', G.topCard(s).id === topBefore.id,
    G.topCard(s).id + ' vs ' + topBefore.id);
  check('C: discard pile is back to just the top card', s.discard.length === 1, 'discard=' + s.discard.length);
  check('C: deck refilled from the pile (76 − 3 = 73)', s.deck.length === 73, 'deck=' + s.deck.length);
  const totalAfter = s.deck.length + s.discard.length + seats.reduce((n, id) => n + s.hands[id].length, 0);
  check('C: total card count conserved', totalAfter === 118, 'total=' + totalAfter);
  check('C: play continues (round still running, turn advanced)',
    s.phase === 'playing' && G.currentSeatId(s) !== me, 'phase=' + s.phase + ' current=' + G.currentSeatId(s));
  // …and the next player can act normally.
  const nxt = G.currentSeatId(s);
  const rNext = G.legalPlays(s, nxt).length ? { ok: true } : G.applyDraw(s, nxt);
  check('C: next player can play or draw after the reshuffle', rNext.ok, rNext.error);
}
{
  // Edge: deck empty AND discard down to the lone top card — nothing
  // exists to reshuffle. The draw must degrade gracefully (draw what
  // is available: nothing) and the turn must still move on, never
  // stall. (Unreachable with a real 108-card shoe in a ≤12-seat game
  // — hands would have to hold 107 cards — but the engine must not
  // wedge if a variant ever gets there.)
  const seats = ['p0', 'p1', 'p2', 'p3'];
  const s = G.createRound(seats, { ...RULES });
  if (s.phase === 'firstColor') G.applyFirstColor(s, seats[0], 'red');
  s.hands.p0.push(...s.deck.splice(0)); // empty the deck into a hand
  s.discard = [G.topCard(s)];
  const me = G.currentSeatId(s);
  s.pendingDraw = 2;
  s.pendingKind = 'draw2';
  const r = G.applyDraw(s, me);
  check('C-edge: draw with an empty shoe does not stall the turn',
    r.ok && s.phase === 'playing' && G.currentSeatId(s) !== me,
    'ok=' + r.ok + ' phase=' + s.phase + ' current=' + G.currentSeatId(s));
}

// ------------------------------------------------------------ S: random-play stress, two-winners rounds
function randomTwoWinnerRound(seatCount, rules, label) {
  const seats = Array.from({ length: seatCount }, (_, i) => 'p' + i);
  const s = G.createRound(seats, { ...rules, twoWinners: true });
  let guard = 0;
  let sawContinuation = false;
  while (s.phase !== 'finished' && guard++ < 30000) {
    if (s.finishOrder.length === 1) {
      if (s.phase !== 'playing') throw new Error(label + ': round ended at the first finisher');
      sawContinuation = true;
    }
    if (s.phase === 'firstColor') {
      const r = G.applyFirstColor(s, s.seats[0], G.mostCommonColor(s.hands[s.seats[0]]));
      if (!r.ok) throw new Error(label + ': firstColor failed: ' + r.error);
      continue;
    }
    const me = G.currentSeatId(s);
    if (s.finishOrder.includes(me)) throw new Error(label + ': turn landed on a finished seat');
    if (s.unoSuspect && Math.random() < 0.5) {
      const catcher = seats.find((id) => id !== s.unoSuspect && !s.finishOrder.includes(id));
      if (catcher) G.applyCatchUno(s, catcher, s.unoSuspect);
    }
    // v5.26.8: the +4 challenge is REMOVED — a pending +4 is answered
    // by stacking or taking, never by challenging (the old
    // applyChallenge branch here is deleted, not skipped).
    const legal = G.legalPlays(s, me);
    if (legal.length) {
      const c = legal[Math.floor(Math.random() * legal.length)];
      const r = G.applyPlay(s, me, c.id, { chosenColor: G.mostCommonColor(s.hands[me]), callUno: Math.random() < 0.8 });
      if (!r.ok) throw new Error(label + ': play failed: ' + r.error);
    } else if (s.drewCardId) {
      G.applyPass(s, me);
    } else {
      const r = G.applyDraw(s, me);
      if (!r.ok) throw new Error(label + ': draw failed: ' + r.error);
      if (s.drewCardId && Math.random() < 0.7) {
        const drawn = s.hands[me].find((c) => c.id === s.drewCardId);
        const r2 = G.applyPlay(s, me, drawn.id, { chosenColor: 'red', callUno: true });
        if (!r2.ok) throw new Error(label + ': drawn play failed: ' + r2.error);
      } else if (s.drewCardId) {
        G.applyPass(s, me);
      }
    }
    const total = s.deck.length + s.discard.length + seats.reduce((n, id) => n + s.hands[id].length, 0);
    if (total !== (seatCount >= 6 ? 236 : 118)) throw new Error(label + ': card count drifted to ' + total);
  }
  if (s.phase !== 'finished') throw new Error(label + ': round never finished');
  if (s.finishOrder.length !== 2) throw new Error(label + ': finishOrder=' + JSON.stringify(s.finishOrder));
  if (s.winnerSeatId !== s.finishOrder[0]) throw new Error(label + ': winnerSeatId is not rank 1');
  if (s.hands[s.finishOrder[0]].length !== 0 || s.hands[s.finishOrder[1]].length !== 0) {
    throw new Error(label + ': a finisher still holds cards');
  }
  return sawContinuation;
}
{
  let rounds = 0;
  let continuations = 0;
  const ruleSets = [
    { stacking: true, allWild: false },
    { stacking: false, allWild: false },
    // v5.26.8: the +4 challenge dimension is gone (challenge removed);
    // the third variant exercises All Wild instead, keeping 3 rule sets.
    { stacking: true, allWild: true },
  ];
  for (const rules of ruleSets) {
    for (const n of [5, 6, 8]) {
      for (let i = 0; i < 12; i++) {
        if (randomTwoWinnerRound(n, rules, `rules=${JSON.stringify(rules)} players=${n}`)) continuations++;
        rounds++;
      }
    }
  }
  check('S: ' + rounds + ' random two-winner rounds finish with exactly two ranked finishers', true);
  check('S: continuation past the first finisher was exercised', continuations > 0, 'rounds=' + continuations);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
