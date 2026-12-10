'use strict';
/*
 * RECIPE tests (owner tuning package, 2026-11-24 — build stake-scope-fix-1):
 *  1. Deck mix per deck: +1 extra +2/Skip/Reverse per colour (3 each),
 *     numbers unchanged, plain Wild 4 -> 2, Wild +4 stays 4 (118/deck).
 *  2. Starting hand 10 in every mode.
 *  3. Double deck at 6+ seats (236-card shoe), single under 6.
 *  4. Master bot brain (hard): leader targeting + attack hoarding,
 *     starved-colour Wild calls; engine memory records plays and
 *     starvation. (v5.26.8: the memory-judged +4 challenge is REMOVED
 *     with the challenge rule — bots never challenge; §4d now proves
 *     the bot stacks or takes the pending instead.)
 *  5. Mini bot-vs-bot simulation: every game finishes (the full
 *     60-game before/after evidence lives in test/recipe-sim.js).
 * Run: node test/recipe.js   (registered in run-local.sh)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as G from '../src/game.js';
import { decideBotAction } from '../src/room.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
const card = (id, color, kind, value = null) => ({ id, color, kind, value });
const RULES = { stacking: true, allWild: false }; // v5.26.8: no challenge key — the +4 challenge rule is removed

// ------------------------------------------------------------ 1. deck mix
{
  const d = G.buildDeck();
  check('deck: 118 cards per deck', d.length === 118, 'n=' + d.length);
  for (const color of G.COLORS) {
    const of = (kind) => d.filter((c) => c.color === color && c.kind === kind).length;
    check(`deck: ${color} numbers unchanged (19)`, d.filter((c) => c.color === color && c.kind === 'number').length === 19);
    check(`deck: ${color} has 3x Skip / 3x Reverse / 3x Draw2`, of('skip') === 3 && of('reverse') === 3 && of('draw2') === 3,
      `skip=${of('skip')} rev=${of('reverse')} d2=${of('draw2')}`);
  }
  check('deck: plain Wild 2, Wild +4 4',
    d.filter((c) => c.kind === 'wild').length === 2 && d.filter((c) => c.kind === 'wild4').length === 4);
}

// ------------------------------------------------------------ 2+3. hands + double deck
function totalCards(s) {
  return s.deck.length + s.discard.length + Object.values(s.hands).reduce((n, h) => n + h.length, 0);
}
{
  const s4 = G.createRound(['a', 'b', 'c', 'd'], { ...RULES });
  check('hands: 4-seat round deals 10 each from one deck (118)',
    Object.values(s4.hands).every((h) => h.length === 10 || h.length === 12) && totalCards(s4) === 118, // 12 = seat 0 on a Draw Two flip
    'total=' + totalCards(s4));
  const s6 = G.createRound(['a', 'b', 'c', 'd', 'e', 'f'], { ...RULES });
  check('hands: 6-seat round deals 10 each from TWO decks (236)',
    Object.values(s6.hands).every((h) => h.length === 10 || h.length === 12) && totalCards(s6) === 236, // 12 = seat 0 on a Draw Two flip
    'total=' + totalCards(s6));
  const s2 = G.createRound(['a', 'b'], { ...RULES });
  check('hands: 1v1 also starts at 10', Object.values(s2.hands).every((h) => h.length === 10 || h.length === 12)); // 12 = seat 0 on a Draw Two flip, same tolerance as the 4/6-seat checks above (proven: 32/300 1v1 rounds deal 12 to seat a — the flip is random, the old exact-10 assertion failed ~11% of runs)
}

// ------------------------------------------------------------ rig for bot tests
function rig(seats) {
  const s = G.createRound(seats, { ...RULES });
  if (s.phase === 'firstColor') G.applyFirstColor(s, seats[0], 'red');
  s.discard = [card('top', 'red', 'number', 3)];
  s.currentColor = 'red';
  s.phase = 'playing';
  s.pendingDraw = 0;
  s.pendingKind = null;
  s.lastWild4 = null;
  s.drewCardId = null;
  s.unoSuspect = null;
  s.unoDeadlineSeat = null;
  s.direction = 1; // an opening Reverse flip must not leak into the rig
  s.turnIdx = 0;
  return s;
}
const filler = (prefix, n, color = 'blue') => Array.from({ length: n }, (_, i) => card(prefix + i, color, 'number', (i % 9) + 1));

// ------------------------------------------------------------ 4a. memory recording
{
  const s = rig(['p0', 'p1']);
  s.hands.p0 = [card('m1', 'red', 'number', 9), ...filler('m-p0', 3)];
  s.hands.p1 = filler('m-p1', 4);
  G.applyPlay(s, 'p0', 'm1', { callUno: false });
  check('memory: a play records the colour for the seat',
    !!(s.memory && s.memory.played.p0 && s.memory.played.p0.red === 1));
  s.turnIdx = 1;
  s.hands.p1 = [card('m2', 'green', 'number', 2)]; // nothing playable on red
  const rd = G.applyDraw(s, 'p1');
  check('memory: drawing against a colour marks it starved for that seat',
    rd.ok && Array.isArray(s.memory.starved.p1) && s.memory.starved.p1.includes('red'),
    JSON.stringify(s.memory.starved.p1));
}

// ------------------------------------------------------------ 4b. hoarding + targeting
{
  // Bot p0, next player p1 has 5 cards, leader p2 has 2. The +2 would
  // hit p1, not the leader -> master HOARDS it and plays the number.
  // firstPlayDone: these units isolate mid-round master targeting —
  // the FIRST-PLAY opening discipline has its own coverage in
  // test/hard-finish.js B5/B6.
  const s = rig(['p0', 'p1', 'p2']);
  s.firstPlayDone = true;
  s.hands.p0 = [card('h1', 'red', 'draw2'), card('h2', 'red', 'number', 5)];
  s.hands.p1 = filler('h-p1', 5);
  s.hands.p2 = filler('h-p2', 2, 'green');
  const a = decideBotAction(s, 'p0', 'hard', () => 0.99);
  check('master: hoards the +2 when it would not hit the leader', a.kind === 'play' && a.cardId === 'h2', 'card=' + a.cardId);
}
{
  // Same table, but the NEXT player is the leader -> fire the +2.
  const s = rig(['p0', 'p1', 'p2']);
  s.firstPlayDone = true;
  s.hands.p0 = [card('t1', 'red', 'draw2'), card('t2', 'red', 'number', 5)];
  s.hands.p1 = filler('t-p1', 2, 'green');
  s.hands.p2 = filler('t-p2', 6);
  const a = decideBotAction(s, 'p0', 'hard', () => 0.99);
  check('master: fires the +2 when the next player IS the leader', a.kind === 'play' && a.cardId === 't1', 'card=' + a.cardId);
}

// ------------------------------------------------------------ 4c. starved-colour Wild
{
  const s = rig(['p0', 'p1', 'p2']);
  s.discard = [card('top', 'blue', 'number', 3)]; // only the Wild is legal
  s.currentColor = 'blue';
  s.hands.p0 = [card('w1', 'wild', 'wild'), card('w2', 'red', 'number', 2), card('w3', 'red', 'number', 6)];
  s.hands.p1 = filler('w-p1', 2, 'yellow'); // leader
  s.hands.p2 = filler('w-p2', 5);
  s.memory.starved.p1 = ['green'];
  const a = decideBotAction(s, 'p0', 'hard', () => 0.99);
  check('master: names the colour the leader is starved of on a Wild',
    a.kind === 'play' && a.cardId === 'w1' && a.chosenColor === 'green', 'color=' + a.chosenColor);
}

// ------------------------------------------------------------ 4d. NO challenge (v5.26.8)
// The judged +4 challenge is REMOVED with the challenge rule: the
// master bot never challenges, whatever the discard history says.
// The same rigs that used to prove the challenge judgement now prove
// the bot answers a pending +4 by stacking or taking the cards.
function pending4Rig(discardReds, discardOthers) {
  const s = rig(['p0', 'p1']);
  s.hands.p1 = [card('c1', 'red', 'number', 4), card('c2', 'blue', 'number', 7)];
  s.discard = [
    ...Array.from({ length: discardReds }, (_, i) => card('dr' + i, 'red', 'number', (i % 9) + 1)),
    ...Array.from({ length: discardOthers }, (_, i) => card('do' + i, 'blue', 'number', (i % 9) + 1)),
    card('top4', 'wild', 'wild4'),
  ];
  s.pendingDraw = 4;
  s.pendingKind = 'wild4';
  s.lastWild4 = { seatId: 'p0', bluff: false, prevColor: 'red' };
  s.currentColor = 'blue';
  s.turnIdx = 1;
  return s;
}
{
  // Bot holds a red card; with a deep history almost every red is
  // still unseen — the OLD master judgement would have challenged.
  // Now: no challenge, the bot takes the pending (no +4 to stack).
  const s = pending4Rig(4, 26);
  const a = decideBotAction(s, 'p1', 'hard', () => 0.99);
  check('master: NEVER challenges a +4 when the colour is largely unaccounted for (old trigger)',
    a.kind === 'draw', 'kind=' + a.kind);
}
{
  // Most reds already seen (24 in discard + 1 in hand of 28) — the
  // old judgement declined the challenge; the new rule agrees, and
  // the answer is still to take the pending.
  const s = pending4Rig(24, 10);
  const a = decideBotAction(s, 'p1', 'hard', () => 0.99);
  check('master: does not challenge when the colour is accounted for — takes the pending',
    a.kind === 'draw', 'kind=' + a.kind);
}
{
  // Same deep-history rig, but the bot HOLDS a +4: it stacks it
  // instead of challenging.
  const s = pending4Rig(4, 26);
  const w4 = card('w4', 'wild', 'wild4');
  s.hands.p1 = [w4, card('c2', 'blue', 'number', 7)];
  const a = decideBotAction(s, 'p1', 'hard', () => 0.99);
  check('master: holding a +4, it STACKS it instead of challenging',
    a.kind === 'play' && a.cardId === 'w4', 'kind=' + a.kind);
}

// ------------------------------------------------------------ 5. mini simulation — games must end
function simGame(n) {
  const seats = Array.from({ length: n }, (_, i) => 'p' + i);
  const s = G.createRound(seats, { ...RULES, decks: n >= 6 ? 2 : 1 });
  let actions = 0;
  while (s.phase !== 'finished' && actions < 20000) {
    const me = G.currentSeatId(s);
    if (s.phase === 'playing' && s.unoSuspect && s.unoSuspect !== me && Math.random() < 0.3) {
      G.applyCatchUno(s, me, s.unoSuspect);
      actions++;
      continue;
    }
    const a = decideBotAction(s, me, 'hard');
    let res = null;
    if (a.kind === 'firstColor') res = G.applyFirstColor(s, me, a.color);
    // v5.26.8: no 'challenge' branch — decideBotAction never returns
    // one (the +4 challenge rule is removed).
    else if (a.kind === 'draw') {
      res = G.applyDraw(s, me);
      if (res.ok && s.drewCardId) {
        const a2 = decideBotAction(s, me, 'hard');
        if (a2.kind === 'play') { G.applyPlay(s, me, a2.cardId, { chosenColor: a2.chosenColor, callUno: a2.callUno }); actions++; }
        else { G.applyPass(s, me); actions++; }
      }
    } else res = G.applyPlay(s, me, a.cardId, { chosenColor: a.chosenColor, callUno: a.callUno });
    if (res && !res.ok) { if (s.drewCardId) G.applyPass(s, me); else G.applyDraw(s, me); }
    actions++;
  }
  return s.phase === 'finished';
}
{
  let all = true;
  for (const n of [2, 4, 6]) for (let i = 0; i < 8; i++) if (!simGame(n)) all = false;
  check('sim: 24 master-bot games (2/4/6 seats) ALL finish', all);
}

// ------------------------------------------------------------ release plumbing (recipe)
{
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  check('plumbing: build sheru-house-1 / APP 5.26.13 / SW v56',
    appJs.includes("CLIENT_BUILD = 'sheru-house-1'") && appJs.includes("APP_VERSION = '5.26.13'") && swJs.includes('uno-adda-v56'));
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
