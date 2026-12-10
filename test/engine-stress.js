'use strict';
/*
 * Engine stress test: plays many full rounds with random legal moves
 * (stacking + All Wild variants, 2-4 players) and asserts every
 * round finishes with a consistent card count (108) and a valid winner.
 * v5.26.8: the +4 challenge rule is REMOVED — no round ever attempts
 * a challenge, and every ruleset runs with challenge off.
 * Run against the ported engine (src/game.js): node test/engine-stress.js
 */
import * as G from '../src/game.js';

function randomPlayRound(seatCount, rules, label) {
  const seats = Array.from({ length: seatCount }, (_, i) => 'p' + i);
  const s = G.createRound(seats, rules);
  let guard = 0;
  while (s.phase !== 'finished' && guard++ < 20000) {
    if (s.phase === 'firstColor') {
      const r = G.applyFirstColor(s, s.seats[0], G.mostCommonColor(s.hands[s.seats[0]]));
      if (!r.ok) throw new Error(label + ': firstColor failed: ' + r.error);
      continue;
    }
    const me = G.currentSeatId(s);
    // random UNO catch attempts by others when a suspect exists
    if (s.unoSuspect && Math.random() < 0.5) {
      const catcher = seats.find(id => id !== s.unoSuspect);
      G.applyCatchUno(s, catcher, s.unoSuspect);
    }
    // v5.26.8: no +4 challenge exists any more — a +4-led pending is
    // resolved only by stacking another +4 or taking the cards.
    const legal = G.legalPlays(s, me);
    if (legal.length) {
      const card = legal[Math.floor(Math.random() * legal.length)];
      const r = G.applyPlay(s, me, card.id, {
        chosenColor: G.mostCommonColor(s.hands[me]),
        callUno: Math.random() < 0.8,
      });
      if (!r.ok) throw new Error(label + ': play failed: ' + r.error);
    } else if (s.drewCardId) {
      G.applyPass(s, me);
    } else {
      const r = G.applyDraw(s, me);
      if (!r.ok) throw new Error(label + ': draw failed: ' + r.error);
      if (s.drewCardId && Math.random() < 0.7) {
        const drawn = s.hands[me].find(c => c.id === s.drewCardId);
        const r2 = G.applyPlay(s, me, drawn.id, { chosenColor: 'red', callUno: true });
        if (!r2.ok) throw new Error(label + ': drawn play failed: ' + r2.error);
      } else if (s.drewCardId) {
        G.applyPass(s, me);
      }
    }
    const total = s.deck.length + s.discard.length + seats.reduce((n, id) => n + s.hands[id].length, 0);
    const expectedTotal = seats.length >= 6 ? 236 : 118;
    if (total !== expectedTotal) throw new Error(label + ': card count drifted to ' + total);
  }
  if (s.phase !== 'finished') throw new Error(label + ': round never finished');
  if (!seats.includes(s.winnerSeatId)) throw new Error(label + ': bad winner');
  if (s.hands[s.winnerSeatId].length !== 0) throw new Error(label + ': winner still holds cards');
  return G.handValue(seats.filter(id => id !== s.winnerSeatId).flatMap(id => s.hands[id]));
}

let rounds = 0;
for (const rules of [
  { stacking: true, challenge: false, allWild: false },
  { stacking: false, challenge: false, allWild: false },
  { stacking: true, challenge: false, allWild: true },
]) {
  for (const n of [2, 3, 4]) {
    for (let i = 0; i < 40; i++) {
      randomPlayRound(n, rules, `rules=${JSON.stringify(rules)} players=${n}`);
      rounds++;
    }
  }
}
// Big tables: 12 seats deal 120 of the 236 cards (two-deck shoe), so the draw pile runs
// dry and the reshuffle path is exercised in nearly every round.
for (const rules of [
  { stacking: true, challenge: false, allWild: false },
  { stacking: false, challenge: false, allWild: false },
  { stacking: true, challenge: false, allWild: true },
]) {
  for (let i = 0; i < 10; i++) {
    randomPlayRound(12, rules, `rules=${JSON.stringify(rules)} players=12`);
    rounds++;
  }
}
console.log(`ENGINE STRESS PASSED — ${rounds} full rounds finished, shoe cards conserved in every step`);
