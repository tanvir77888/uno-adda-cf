'use strict';
/*
 * Cross-stacking matrix (Addition 6, corrected): the pending draw is
 * judged by the MOST RECENT draw card played.
 *   pending +2-led -> a +2 or a +4 may stack.
 *   pending +4-led -> ONLY a +4 may stack; a +2 is refused.
 * Totals accumulate; taking the pending draws it all. v5.26.8: the +4
 * Wild Draw Four CHALLENGE rule is REMOVED entirely (owner order
 * 2026-11-27 — it caused disputes). A stacked +4 can now only be
 * stacked on with another +4 or taken; challenging it is rejected
 * (or the engine no longer offers it at all), and the game state
 * must be left untouched by a challenge attempt.
 * Engine-level, deterministic synthetic states: node test/cross-stack.js
 */
import * as G from '../src/game.js';

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}

const C = (id, color, kind, value) => ({ id, color, kind, value: value || 0 });

function mkState({ hands, top, currentColor, pendingDraw = 0, pendingKind = null, turnIdx = 0, lastWild4 = null }) {
  return {
    seats: ['p0', 'p1'],
    rules: { stacking: true, challenge: false, allWild: false },
    deck: G.buildDeck().slice(0, 60),
    discard: [top],
    hands,
    currentColor,
    direction: 1,
    turnIdx,
    pendingDraw,
    pendingKind,
    lastWild4,
    drewCardId: null,
    unoSuspect: null,
    // finishOrder tracks finished seats (two-winners rounds); legalPlays
    // reads it unconditionally since v5.17 — synthetic states must carry it.
    finishOrder: [],
    // Every scenario here is mid-round (a pending draw stack already
    // exists, so at least one play happened); the FIRST-PLAY boundary
    // rule (v5.24) must not fire — it suppresses the pending stack.
    firstPlayDone: true,
    phase: 'playing',
    winnerSeatId: null,
    events: [],
  };
}

function challengeIsGone(s, seatId) {
  // v5.26.8: the +4 challenge rule is removed. Either the engine no
  // longer exports applyChallenge, or it rejects the call — both are
  // "no challenge". The game state must be untouched either way.
  if (typeof G.applyChallenge !== 'function') return true;
  const r = G.applyChallenge(s, seatId);
  return !r.ok;
}

function main() {
  // ---- pending +2, hand with ONLY a +4 -> playable, total 6, now +4-led
  {
    const s = mkState({
      hands: {
        p0: [C('a1', 'blue', 'number', 3), C('a2', 'green', 'number', 4), C('a3', 'yellow', 'number', 1)],
        p1: [C('w1', 'wild', 'wild4'), C('b1', 'blue', 'number', 2), C('b2', 'green', 'number', 7)],
      },
      top: C('t1', 'red', 'draw2'), currentColor: 'red',
      pendingDraw: 2, pendingKind: 'draw2', turnIdx: 1,
    });
    const legal = G.legalPlays(s, 'p1');
    check('stack: +4 is playable on a +2-led pending', legal.some(c => c.id === 'w1'));
    const r = G.applyPlay(s, 'p1', 'w1', { chosenColor: 'blue', callUno: false });
    check('stack: playing the +4 succeeds', r.ok, r.error || '');
    check('stack: pending total accumulates to 6', s.pendingDraw === 6, 'pendingDraw=' + s.pendingDraw);
    check('stack: pending is now +4-led', s.pendingKind === 'wild4');
    // The next player (p0) now faces a +4-led pending: a +2 must NOT stack.
    s.hands.p0.push(C('d1', 'blue', 'draw2'));
    const legal0 = G.legalPlays(s, 'p0');
    check('stack: after the stacked +4, a +2 no longer stacks', !legal0.some(c => c.id === 'd1'));
    const r2 = G.applyPlay(s, 'p0', 'd1', {});
    check('stack: server refuses +2 on a +4-led pending', !r2.ok);
  }

  // ---- pending +4, hand with ONLY a +2 -> NOT playable
  {
    const s = mkState({
      hands: {
        p0: [C('a1', 'blue', 'number', 3), C('a2', 'green', 'number', 4)],
        p1: [C('d1', 'red', 'draw2'), C('b1', 'blue', 'number', 2), C('b2', 'green', 'number', 7)],
      },
      top: C('t1', 'wild', 'wild4'), currentColor: 'blue',
      pendingDraw: 4, pendingKind: 'wild4', turnIdx: 1,
      lastWild4: { seatId: 'p0', bluff: false },
    });
    const legal = G.legalPlays(s, 'p1');
    check('stack: +2 is NOT playable on a +4-led pending', legal.length === 0);
    const r = G.applyPlay(s, 'p1', 'd1', {});
    check('stack: server refuses the +2 on +4', !r.ok && /stack a \+4/.test(r.error || ''), r.error || '');
    // Taking the pending draws all 4 and clears it.
    const before = s.hands.p1.length;
    const rd = G.applyDraw(s, 'p1');
    check('stack: taking a +4 pending draws 4', rd.ok && s.hands.p1.length === before + 4 && s.pendingDraw === 0);
  }

  // ---- pending +2, no draw card -> must take the 2
  {
    const s = mkState({
      hands: {
        p0: [C('a1', 'blue', 'number', 3), C('a2', 'green', 'number', 4)],
        p1: [C('b1', 'red', 'number', 5), C('b2', 'green', 'number', 7), C('b3', 'blue', 'number', 1)],
      },
      top: C('t1', 'red', 'draw2'), currentColor: 'red',
      pendingDraw: 2, pendingKind: 'draw2', turnIdx: 1,
    });
    check('stack: no counter card -> no legal plays', G.legalPlays(s, 'p1').length === 0);
    const before = s.hands.p1.length;
    const rd = G.applyDraw(s, 'p1');
    check('stack: taking a +2 pending draws exactly 2', rd.ok && s.hands.p1.length === before + 2 && s.pendingDraw === 0);
  }

  // ---- +2 then +2 still allows either counter (judged by latest card)
  {
    const s = mkState({
      hands: {
        p0: [C('d1', 'green', 'draw2'), C('a2', 'green', 'number', 4), C('a3', 'red', 'number', 2)],
        p1: [C('b1', 'blue', 'number', 2), C('b2', 'green', 'number', 7)],
      },
      top: C('t1', 'red', 'draw2'), currentColor: 'red',
      pendingDraw: 2, pendingKind: 'draw2', turnIdx: 0,
    });
    const r = G.applyPlay(s, 'p0', 'd1', {});
    check('stack: +2 stacks on +2', r.ok && s.pendingDraw === 4 && s.pendingKind === 'draw2');
    s.hands.p1.push(C('w9', 'wild', 'wild4'));
    check('stack: +2-led pending still accepts a +4', G.legalPlays(s, 'p1').some(c => c.id === 'w9'));
  }

  // ---- v5.26.8: NO challenge after a stacked +4 (bluff or not) — the
  // rule is removed. The stacked +4 stands; the only resolutions are
  // stacking another +4 or taking the pending total.
  {
    const s = mkState({
      hands: {
        p0: [C('a1', 'blue', 'number', 3), C('a2', 'green', 'number', 4), C('a3', 'yellow', 'number', 1)],
        // p1 holds a red card (the color in effect) -> playing +4 would
        // formerly have been a bluff; bluff-ness is now irrelevant.
        p1: [C('w1', 'wild', 'wild4'), C('r1', 'red', 'number', 9), C('b2', 'green', 'number', 7)],
      },
      top: C('t1', 'red', 'draw2'), currentColor: 'red',
      pendingDraw: 2, pendingKind: 'draw2', turnIdx: 1,
    });
    const r = G.applyPlay(s, 'p1', 'w1', { chosenColor: 'blue', callUno: false });
    check('no-challenge: stacked +4 played', r.ok && s.pendingDraw === 6 && s.pendingKind === 'wild4');
    const p0Before = s.hands.p0.length;
    const p1Before = s.hands.p1.length;
    check('no-challenge: challenge attempt is rejected (or absent)', challengeIsGone(s, 'p0'));
    check('no-challenge: rejected challenge leaves hands untouched',
      s.hands.p0.length === p0Before && s.hands.p1.length === p1Before);
    check('no-challenge: rejected challenge leaves pending untouched',
      s.pendingDraw === 6 && s.pendingKind === 'wild4');
    check('no-challenge: no challenge events emitted',
      !s.events.some(e => e.type === 'challenge_won' || e.type === 'challenge_lost'));
    // The remaining resolution is taking the pending total.
    const rd = G.applyDraw(s, 'p0');
    check('no-challenge: taking a stacked +4 pending draws all 6',
      rd.ok && s.hands.p0.length === p0Before + 6 && s.pendingDraw === 0);
  }

  // ---- v5.26.8: NO challenge after a stacked +4 played honestly either
  {
    const s = mkState({
      hands: {
        p0: [C('a1', 'blue', 'number', 3), C('a2', 'green', 'number', 4), C('a3', 'yellow', 'number', 1)],
        p1: [C('w1', 'wild', 'wild4'), C('b1', 'blue', 'number', 9), C('b2', 'green', 'number', 7)],
      },
      top: C('t1', 'red', 'draw2'), currentColor: 'red',
      pendingDraw: 2, pendingKind: 'draw2', turnIdx: 1,
    });
    const r = G.applyPlay(s, 'p1', 'w1', { chosenColor: 'blue', callUno: false });
    check('no-challenge: honest stacked +4 played', r.ok && s.pendingDraw === 6 && s.pendingKind === 'wild4');
    const p0Before = s.hands.p0.length;
    const p1Before = s.hands.p1.length;
    check('no-challenge: challenge attempt is rejected (or absent)', challengeIsGone(s, 'p0'));
    check('no-challenge: rejected challenge leaves hands untouched',
      s.hands.p0.length === p0Before && s.hands.p1.length === p1Before);
    check('no-challenge: rejected challenge leaves pending untouched',
      s.pendingDraw === 6 && s.pendingKind === 'wild4');
    check('no-challenge: no challenge events emitted',
      !s.events.some(e => e.type === 'challenge_won' || e.type === 'challenge_lost'));
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
