'use strict';
/*
 * HARD-FINISH tests (owner rules, 2026-11-24 — build stake-scope-fix-1):
 *  RULE 1: no finishing on a power card (+2 / Wild +4 / Wild / Skip /
 *          Reverse as the last card): the player draws 2 penalty
 *          cards, the round continues. UNIFIED BOUNDARY RULE (owner
 *          clarification, 2026-11-24 22:08): at a boundary — first
 *          play OR last card — the power card's next-player effect
 *          does NOT trigger (no pending, no skip,
 *          no reverse); a Wild's chosen colour stands. This replaced
 *          v5.13's "the effect still resolves" behaviour. (The +4
 *          challenge rule is REMOVED entirely in v5.26.8 — nobody
 *          may challenge any more, boundary or otherwise.)
 *  RULE 2: reaching 1 card without calling UNO opens a 5s window
 *          (UNO_CALL_WINDOW_MS); expiry auto-draws 2; playing the last
 *          card with the window still open is blocked the same way —
 *          ONE +2 total even if the card is also a power card.
 *  RULE 3: FIRST-PLAY (owner, 2026-11-24 22:03): the first card
 *          played in a round must not be a power card — opening with
 *          one suppresses its effect (unified boundary rule above)
 *          and the opener draws 2. Not a block; a blocked-finish
 *          opener pays only ONE +2 total.
 * Part A: engine, in-process. Part B: bot decisions. Part C: static
 * client/release checks. Part D: a self-booted wrangler instance with
 * UNO_CALL_WINDOW_MS shrunk to 900ms proves the live server clock —
 * window expiry for a human, and a bot's prompt UNO call.
 * Run: node test/hard-finish.js   (registered last in run-local.sh)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import * as G from '../src/game.js';
import { decideBotAction } from '../src/room.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}

const card = (id, color, kind, value = null) => ({ id, color, kind, value });
const RULES = { stacking: true, allWild: false };
const filler = (prefix, n) => Array.from({ length: n }, (_, i) => card(prefix + i, 'blue', 'number', (i % 9) + 1));

// A round normalized to a known table: red 5 on top, p0 to move.
function rig(seatCount = 4, twoWinners = false) {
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
  s.unoDeadlineSeat = null;
  s.direction = 1; // an opening Reverse flip must not leak into the rig
  s.turnIdx = 0;
  return { s, seats };
}

// ------------------------------------------------------------ A1: last-card +2 blocked
{
  const { s } = rig(4);
  s.hands.p0 = [card('a1', 'red', 'draw2')];
  s.hands.p1 = filler('a-p1', 3);
  const r = G.applyPlay(s, 'p0', 'a1', { callUno: false });
  check('A1: last-card +2 play accepted', r.ok, r.error);
  check('A1: round CONTINUES (no finish on a power card)', s.phase === 'playing', 'phase=' + s.phase);
  check('A1: no rank recorded', s.finishOrder.length === 0, JSON.stringify(s.finishOrder));
  check('A1: would-be finisher drew the 2 penalty cards', s.hands.p0.length === 2, 'hand=' + s.hands.p0.length);
  const fb = r.events.find((e) => e.type === 'finish_blocked');
  check('A1: finish_blocked event (power)', !!fb && fb.power === true && fb.count === 2);
  check('A1: UNIFIED BOUNDARY — the +2 effect does NOT reach the next player',
    s.pendingDraw === 0 && s.pendingKind === null && G.currentSeatId(s) === 'p1',
    'pending=' + s.pendingDraw + ' current=' + G.currentSeatId(s));
  const before = s.hands.p1.length;
  const r2 = G.applyDraw(s, 'p1');
  check('A1: next player just takes a normal turn (a voluntary draw is 1 card)',
    r2.ok && s.hands.p1.length === before + 1);
}

// ------------------------------------------------------------ A2: last-card number finishes
{
  const { s } = rig(4);
  s.hands.p0 = [card('b1', 'red', 'number', 9)];
  const r = G.applyPlay(s, 'p0', 'b1', { callUno: false });
  check('A2: last-card NUMBER finishes the round normally',
    r.ok && s.phase === 'finished' && s.winnerSeatId === 'p0', 'phase=' + s.phase);
  check('A2: round_end event emitted', r.events.some((e) => e.type === 'round_end'));
}

// ------------------------------------------------------------ A3: last-card Wild blocked
{
  const { s } = rig(4);
  s.hands.p0 = [card('c1', 'wild', 'wild')];
  const r = G.applyPlay(s, 'p0', 'c1', { chosenColor: 'green', callUno: false });
  check('A3: last-card Wild blocked — round continues, +2 penalty, colour stands',
    r.ok && s.phase === 'playing' && s.hands.p0.length === 2 && s.currentColor === 'green',
    'phase=' + s.phase + ' hand=' + s.hands.p0.length + ' color=' + s.currentColor);
  check('A3: finish_blocked flagged as power', r.events.some((e) => e.type === 'finish_blocked' && e.power === true));
}

// ------------------------------------------------------------ A4: last-card +4 blocked — NO pending (unified boundary; +4 challenge REMOVED v5.26.8)
{
  const { s } = rig(4);
  s.hands.p0 = [card('d1', 'wild', 'wild4')];
  s.hands.p1 = [card('d2', 'blue', 'number', 6), ...filler('d-p1', 2)];
  const r = G.applyPlay(s, 'p0', 'd1', { chosenColor: 'blue', callUno: false });
  check('A4: last-card +4 blocked — round continues, +2 penalty',
    r.ok && s.phase === 'playing' && s.hands.p0.length === 2, 'phase=' + s.phase + ' hand=' + s.hands.p0.length);
  check('A4: UNIFIED BOUNDARY — no pending, no challenge state, chosen colour stands',
    s.pendingDraw === 0 && s.pendingKind === null && !s.lastWild4 && s.currentColor === 'blue' && G.currentSeatId(s) === 'p1',
    'pending=' + s.pendingDraw + ' kind=' + s.pendingKind + ' color=' + s.currentColor);
  // v5.26.8: the +4 challenge rule is REMOVED — there is no working
  // challenge entry point any more (export gone, or a stub that
  // rejects / throws). The boundary +4 simply stands unchallengeable.
  let challengeGone;
  try {
    challengeGone = typeof G.applyChallenge !== 'function' || !G.applyChallenge(s, 'p1').ok;
  } catch { challengeGone = true; }
  check('A4: the +4 challenge is GONE — no challenge entry point accepts it', challengeGone);
  check('A4: the blocked +4 emitted no challenge outcome event',
    !r.events.some((e) => e.type === 'challenge_won' || e.type === 'challenge_lost'));
  const r2 = G.applyPlay(s, 'p1', 'd2', { callUno: false });
  check('A4: the next player simply plays a normal card on the chosen colour',
    r2.ok && s.hands.p1.length === 2, 'hand=' + s.hands.p1.length);
}

// ------------------------------------------------------------ A5/A6: the UNO window
function landUncalled() {
  const { s } = rig(4);
  s.hands.p0 = [card('e1', 'red', 'number', 9), card('e2', 'red', 'number', 4)];
  const r = G.applyPlay(s, 'p0', 'e1', { callUno: false });
  return { s, r };
}
{
  const { s, r } = landUncalled();
  check('A5: landing on 1 uncalled opens the deadline',
    r.ok && s.unoSuspect === 'p0' && s.unoDeadlineSeat === 'p0' && s.hands.p0.length === 1);
  const rc = G.applyCallUno(s, 'p0');
  check('A5: call_uno inside the window clears it', rc.ok && s.unoDeadlineSeat === null && s.unoSuspect === null);
  const rp = G.applyUnoPenalty(s, 'p0');
  check('A5: no penalty after a timely call', !rp.ok && s.hands.p0.length === 1, 'hand=' + s.hands.p0.length);
}
{
  const { s } = landUncalled();
  const rp = G.applyUnoPenalty(s, 'p0');
  check('A6: window expiry auto-draws 2', rp.ok && s.hands.p0.length === 3, 'hand=' + s.hands.p0.length);
  check('A6: uno_penalty event + deadline + suspect cleared',
    rp.events.some((e) => e.type === 'uno_penalty' && e.count === 2) && s.unoDeadlineSeat === null && s.unoSuspect === null);
  const rp2 = G.applyUnoPenalty(s, 'p0');
  check('A6: the penalty fires exactly once', !rp2.ok && s.hands.p0.length === 3);
}

// ------------------------------------------------------------ A7/A8: finish attempt with the window open
{
  const { s } = landUncalled();
  s.turnIdx = 0; // hand the turn straight back to the suspect
  const r = G.applyPlay(s, 'p0', 'e2', { callUno: false });
  const fb = r.events.find((e) => e.type === 'finish_blocked');
  check('A7: last-card play with UNO uncalled is BLOCKED (number card)',
    r.ok && s.phase === 'playing' && !!fb && fb.unoUncalled === true && fb.power === false, 'phase=' + s.phase);
  check('A7: exactly one +2 penalty', s.hands.p0.length === 2, 'hand=' + s.hands.p0.length);
}
{
  const { s } = rig(4);
  s.hands.p0 = [card('f1', 'red', 'number', 9), card('f2', 'red', 'draw2')];
  G.applyPlay(s, 'p0', 'f1', { callUno: false }); // lands on 1, window opens
  s.turnIdx = 0;
  const r = G.applyPlay(s, 'p0', 'f2', { callUno: false });
  const fb = r.events.find((e) => e.type === 'finish_blocked');
  check('A8: power card + uncalled UNO — penalties do NOT stack (one +2 total)',
    r.ok && !!fb && fb.power === true && fb.unoUncalled === true && s.hands.p0.length === 2,
    'hand=' + s.hands.p0.length);
  check('A8: UNIFIED BOUNDARY — the +2 effect does NOT face the next player',
    s.pendingDraw === 0 && G.currentSeatId(s) === 'p1');
}

// ------------------------------------------------------------ A9: timers cancel at round end
{
  const { s } = rig(4);
  s.hands.p0 = [card('g1', 'red', 'number', 9), card('g2', 'red', 'number', 4)];
  s.hands.p1 = [card('g3', 'red', 'number', 8)];
  G.applyPlay(s, 'p0', 'g1', { callUno: false }); // p0's window opens; turn passes to p1
  check('A9: window open before the finish', s.unoDeadlineSeat === 'p0');
  const r = G.applyPlay(s, 'p1', 'g3', { callUno: false }); // clean number finish
  check('A9: round end cancels every pending UNO timer',
    r.ok && s.phase === 'finished' && s.unoDeadlineSeat === null, 'deadline=' + s.unoDeadlineSeat);
}

// ------------------------------------------------------------ A10: penalty draw across the reshuffle
{
  const { s } = rig(4);
  s.hands.p0 = [card('h1', 'red', 'skip')];
  s.deck = [card('h-deck', 'blue', 'number', 2)];            // 1 card left in the deck
  s.discard = [card('h-x', 'green', 'number', 3), card('h-y', 'yellow', 'number', 6), card('top', 'red', 'number', 5)];
  const r = G.applyPlay(s, 'p0', 'h1', { callUno: false });
  check('A10: penalty draw crosses the reshuffle boundary (deck 1 + pile)',
    r.ok && s.hands.p0.length === 2 && s.discard.length === 1 && G.topCard(s).id === 'h1',
    'hand=' + s.hands.p0.length + ' discard=' + s.discard.length + ' top=' + (G.topCard(s) || {}).id);
}

// ------------------------------------------------------------ A11: two-winners — a power "finish" earns no rank
{
  const { s } = rig(6, true);
  s.hands.p0 = [card('i1', 'red', 'draw2')];
  const r = G.applyPlay(s, 'p0', 'i1', { callUno: false });
  check('A11: two-winners round — power finish blocked, no rank, round continues',
    r.ok && s.phase === 'playing' && s.finishOrder.length === 0 && s.hands.p0.length === 2,
    'order=' + JSON.stringify(s.finishOrder) + ' hand=' + s.hands.p0.length);
}

// ------------------------------------------------------------ A12: FIRST-PLAY — opening power card is taxed
{
  const { s } = rig(4);
  s.hands.p0 = [card('n1', 'red', 'skip'), ...filler('n-p0', 3)];
  s.hands.p1 = filler('n-p1', 3);
  const before = s.hands.p0.length;
  const r = G.applyPlay(s, 'p0', 'n1', { callUno: false });
  check('A12: opening skip play accepted', r.ok, r.error);
  check('A12: UNIFIED BOUNDARY — the opening skip skips NOBODY (turn passes to p1, no skipped event)',
    G.currentSeatId(s) === 'p1' && !r.events.some((e) => e.type === 'skipped'), G.currentSeatId(s));
  check('A12: opener drew the 2-card first-play tax', s.hands.p0.length === before - 1 + 2, 'hand=' + s.hands.p0.length);
  const fp = r.events.find((e) => e.type === 'first_play_penalty');
  check('A12: first_play_penalty event (count 2)', !!fp && fp.count === 2 && fp.seatId === 'p0');
  check('A12: round continues, first-play flag latched', s.phase === 'playing' && s.firstPlayDone === true);
}

// ------------------------------------------------------------ A13: FIRST-PLAY — opening number card is free
{
  const { s } = rig(4);
  s.hands.p0 = [card('o1', 'red', 'number', 9), ...filler('o-p0', 3)];
  const r = G.applyPlay(s, 'p0', 'o1', { callUno: false });
  check('A13: opening number play accepted with NO first-play tax',
    r.ok && !r.events.some((e) => e.type === 'first_play_penalty') && s.hands.p0.length === 3 && s.firstPlayDone === true,
    'hand=' + s.hands.p0.length);
}

// ------------------------------------------------------------ A14: FIRST-PLAY — the second play is unaffected
{
  const { s } = rig(4);
  s.hands.p0 = [card('q1', 'red', 'number', 9), ...filler('q-p0', 2)];
  s.hands.p1 = [card('q2', 'red', 'draw2'), ...filler('q-p1', 2)];
  const r1 = G.applyPlay(s, 'p0', 'q1', { callUno: false });
  check('A14: opening number play accepted', r1.ok, r1.error);
  const before = s.hands.p1.length;
  const r2 = G.applyPlay(s, 'p1', 'q2', { callUno: false });
  check('A14: SECOND play may be a power card — no first-play tax',
    r2.ok && !r2.events.some((e) => e.type === 'first_play_penalty') && s.hands.p1.length === before - 1,
    'hand=' + s.hands.p1.length);
  check('A14: the +2 pending still faces p2', s.pendingDraw === 2 && G.currentSeatId(s) === 'p2');
}

// ------------------------------------------------------------ A15: FIRST-PLAY + blocked finish = ONE +2 total
{
  const { s } = rig(4);
  s.hands.p0 = [card('r1', 'red', 'draw2')];
  const r = G.applyPlay(s, 'p0', 'r1', { callUno: false });
  check('A15: opening power FINISH pays only the single blocked-finish +2 (no double tax)',
    r.ok && s.hands.p0.length === 2 && r.events.some((e) => e.type === 'finish_blocked')
      && !r.events.some((e) => e.type === 'first_play_penalty'),
    'hand=' + s.hands.p0.length);
}

// ------------------------------------------------------------ A16: FIRST-PLAY — opening +4: no pending (+4 challenge REMOVED v5.26.8)
{
  const { s } = rig(4);
  s.hands.p0 = [card('v1', 'wild', 'wild4'), ...filler('v-p0', 3)];
  s.hands.p1 = [card('v2', 'green', 'number', 6), ...filler('v-p1', 2)];
  const before = s.hands.p0.length;
  const r = G.applyPlay(s, 'p0', 'v1', { chosenColor: 'green', callUno: false });
  check('A16: opening +4 accepted, opener taxed +2',
    r.ok && s.hands.p0.length === before - 1 + 2 && r.events.some((e) => e.type === 'first_play_penalty'),
    'hand=' + s.hands.p0.length);
  check('A16: UNIFIED BOUNDARY — no pending, no challenge state, chosen colour stands, turn passes to p1',
    s.pendingDraw === 0 && s.pendingKind === null && !s.lastWild4 && s.currentColor === 'green' && G.currentSeatId(s) === 'p1',
    'pending=' + s.pendingDraw + ' color=' + s.currentColor);
  // v5.26.8: the +4 challenge rule is REMOVED — no working entry point.
  let challengeGone;
  try {
    challengeGone = typeof G.applyChallenge !== 'function' || !G.applyChallenge(s, 'p1').ok;
  } catch { challengeGone = true; }
  check('A16: the +4 challenge is GONE — no challenge entry point accepts it', challengeGone);
  check('A16: the opening +4 emitted no challenge outcome event',
    !r.events.some((e) => e.type === 'challenge_won' || e.type === 'challenge_lost'));
  const r2 = G.applyPlay(s, 'p1', 'v2', { callUno: false });
  check('A16: the next player plays a normal card on the chosen colour',
    r2.ok && s.hands.p1.length === 2, 'hand=' + s.hands.p1.length);
}

// ------------------------------------------------------------ B: bot decisions
function botState(hand, opts = {}) {
  const { s } = rig(4);
  s.hands.p0 = hand;
  s.turnIdx = 0;
  if (opts.pendingDraw) { s.pendingDraw = opts.pendingDraw; s.pendingKind = opts.pendingKind || 'draw2'; }
  return s;
}
{
  const s = botState([card('j1', 'red', 'skip')]);
  const a = decideBotAction(s, 'p0', 'normal', () => 0.99);
  check('B1: bot at 1 card with only a power card draws instead of eating the blocked finish',
    a.kind === 'draw', 'kind=' + a.kind);
}
{
  const s = botState([card('k1', 'red', 'draw2')], { pendingDraw: 2, pendingKind: 'draw2' });
  const a = decideBotAction(s, 'p0', 'normal', () => 0.99);
  check('B2: bot facing a pending stack still stacks its power card', a.kind === 'play' && a.cardId === 'k1', 'kind=' + a.kind);
}
{
  const s = botState([card('l1', 'red', 'number', 7)]);
  const a = decideBotAction(s, 'p0', 'normal', () => 0.99);
  check('B3: bot at 1 card with a number card plays it (clean finish)', a.kind === 'play' && a.cardId === 'l1', 'kind=' + a.kind);
}
{
  const s = botState([card('m1', 'red', 'number', 9), card('m2', 'blue', 'number', 3)]);
  const a = decideBotAction(s, 'p0', 'normal', () => 0.99);
  check('B4: bot playing from 2 cards calls UNO (prompt-call path)', a.kind === 'play' && a.callUno === true);
}
{
  const s = botState([card('t1', 'red', 'skip'), card('t2', 'red', 'number', 7)]);
  const a = decideBotAction(s, 'p0', 'normal', () => 0.99);
  check('B5: FIRST-PLAY — bot opening the round avoids the power card when a number play exists',
    a.kind === 'play' && a.cardId === 't2', 'kind=' + a.kind + ' card=' + a.cardId);
}
{
  const s = botState([card('u1', 'red', 'skip'), card('u2', 'blue', 'number', 3)]);
  const a = decideBotAction(s, 'p0', 'normal', () => 0.99);
  check('B6: FIRST-PLAY — bot whose only legal opener is a power card plays it (no alternative)',
    a.kind === 'play' && a.cardId === 'u1', 'kind=' + a.kind + ' card=' + a.cardId);
}

// ------------------------------------------------------------ C: client / release statics
{
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  check('C1: client build is sheru-house-1', appJs.includes("CLIENT_BUILD = 'sheru-house-1'"));
  check('C2: app version is 5.26.13', appJs.includes("APP_VERSION = '5.26.13'"));
  check('C3: SW cache is uno-adda-v56', swJs.includes("uno-adda-v56"));
  check('C4: client consumes unoWindow + handles the penalty events',
    appJs.includes('unoWindow') && appJs.includes('finish_blocked') && appJs.includes('uno_penalty')
    && appJs.includes('first_play_penalty') && appJs.includes('firstPlayPenalty'));
  check('C5: countdown markers + status line exist',
    appJs.includes('data-uno-count') && html.includes('id="game-note"') && appJs.includes('showGameNote'));
  check('C6: engine constants exported', G.UNO_CALL_WINDOW_MS === 5000
    && Array.isArray(G.POWER_CARD_KINDS) && G.POWER_CARD_KINDS.length === 5
    && G.isPowerCard(card('x', 'red', 'skip')) && !G.isPowerCard(card('x', 'red', 'number', 3)));
}

// ------------------------------------------------------------ D: live server clock (own instance, 900ms window)
// A random port per run: a stale dev server from an earlier run on a
// fixed port would answer the health check while its (wiped) persist
// dir breaks every game — the suite then hangs instead of failing.
const D_PORT = 8800 + Math.floor(Math.random() * 150);
const D_BASE = 'http://127.0.0.1:' + D_PORT;
function killPort(p) {
  try {
    const out = execSync(`ss -ltnp 2>/dev/null | grep ":${p} " | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2`, { encoding: 'utf8' }).trim();
    if (out) process.kill(Number(out), 'SIGKILL');
  } catch { /* port already free */ }
}
class Client {
  constructor() { this.states = []; this.errors = []; this.latest = null; this.ws = null; }
  open() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(D_BASE.replace(/^http/, 'ws') + '/ws');
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === 'state') { this.states.push(msg); this.latest = msg; }
        if (msg.type === 'error') this.errors.push(msg.message);
      });
      this.ws.on('open', res);
      this.ws.on('error', rej);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

// Drive my turns; callUnoMode: 'never' | 'always'. Stops acting the
// moment MY UNO window is visible in the latest snapshot.
async function driveUntil(client, stopPred, deadlineMs, callUnoMode) {
  let actedKey = '';
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    const s = client.latest;
    if (s && stopPred(s)) return s;
    if (s && s.game && s.room.status === 'playing') {
      const g = s.game;
      const me = s.you.seatId;
      if (g.unoWindow && g.unoWindow.seatId === me && callUnoMode === 'never') return s;
      const key = s.seats.map((x) => x.cardCount).join(',') + '|' + (g.topCard ? g.topCard.id : '') + '|' + s.seats.findIndex((x) => x.isCurrent) + '|' + g.phase + '|' + (g.drewCardId || '') + '|' + g.pendingDraw;
      if (g.youMustPickColor) {
        if (actedKey !== key) { actedKey = key; client.send({ type: 'pick_color', color: 'red' }); }
      } else if (g.isYourTurn && actedKey !== key) {
        actedKey = key;
        if (g.legalCardIds && g.legalCardIds.length) {
          const cardId = g.legalCardIds[0];
          const played = g.yourHand.find((c) => c.id === cardId);
          const m = { type: 'play_card', cardId, callUno: callUnoMode === 'always' ? g.yourHand.length === 2 : false };
          if (played && played.color === 'wild') m.chosenColor = 'red';
          client.send(m);
        } else if (g.drewCardId) {
          client.send({ type: 'pass' });
        } else {
          client.send({ type: 'draw_card' });
        }
      }
    }
    await sleep(25);
  }
  return client.latest;
}

async function wsTests() {
  killPort(D_PORT);
  execSync('rm -rf /tmp/uno-hard-finish');
  const child = spawn('npx', ['wrangler', 'dev', '--port', String(D_PORT), '--ip', '127.0.0.1',
    '--persist-to', '/tmp/uno-hard-finish', '--var', 'UNO_CALL_WINDOW_MS:900'],
    { cwd: path.join(__dirname, '..'), env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' }, stdio: 'ignore' });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { const r = await fetch(D_BASE + '/health'); up = r.ok; } catch { /* not yet */ }
      if (!up) await sleep(1000);
    }
    check('D0: dedicated 900ms-window instance booted', up);
    if (!up) return;

    // D1: human lands on 1 uncalled -> the 900ms window expires -> +2.
    let d1ok = false;
    let d1detail = '';
    for (let attempt = 0; attempt < 2 && !d1ok; attempt++) {
      const c = new Client();
      await c.open();
      c.send({ type: 'create_bot_game', name: 'HFExpiry', avatar: 0, botCount: 1, difficulty: 'easy', pacing: false, rules: { ...RULES } });
      const landed = await driveUntil(c, (s) => !!(s.game && s.game.unoWindow && s.game.unoWindow.seatId === s.you.seatId), 45000, 'never');
      if (landed && landed.game && landed.game.unoWindow) {
        check('D1: snapshot exposes my open UNO window (seatId + endsAt)',
          landed.game.unoWindow.seatId === landed.you.seatId && typeof landed.game.unoWindow.endsAt === 'number');
        const t0 = Date.now();
        while (Date.now() - t0 < 5000 && !d1ok) {
          d1ok = c.states.some((st) => (st.events || []).some((e) => e.type === 'uno_penalty' && e.seatId === st.you.seatId)
            && st.seats.find((x) => x.isYou).cardCount === 3);
          if (!d1ok) await sleep(50);
        }
        d1detail = 'states=' + c.states.length;
      } else {
        d1detail = 'never landed on 1 uncalled';
      }
      c.close();
    }
    check('D1: window expiry auto-dealt +2 to the silent human', d1ok, d1detail);

    // D2: a bot that lands on 1 uncalled calls UNO itself, promptly.
    let d2ok = false;
    let d2detail = '';
    for (let attempt = 0; attempt < 3 && !d2ok; attempt++) {
      const c = new Client();
      await c.open();
      c.send({ type: 'create_bot_game', name: 'HFBotCall', avatar: 0, botCount: 3, difficulty: 'easy', pacing: false, rules: { ...RULES } });
      const end = Date.now() + 45000;
      let suspect = null;
      let scanIdx = 0;
      driveUntil(c, () => d2ok, 45000, 'always').catch(() => {});
      while (Date.now() < end && !d2ok) {
        for (; scanIdx < c.states.length; scanIdx++) {
          const st = c.states[scanIdx];
          for (const e of st.events || []) {
            if (e.type === 'uno_suspect') {
              const seat = st.seats.find((x) => x.id === e.seatId);
              if (seat && seat.isBot) suspect = { seatId: e.seatId };
            }
            if (suspect && e.type === 'uno_called' && e.seatId === suspect.seatId) {
              const seatRow = st.seats.find((x) => x.id === e.seatId);
              d2ok = !!seatRow && seatRow.cardCount === 1;
              d2detail = 'bot called UNO at 1 card';
            }
          }
        }
        if (!d2ok) await sleep(60);
      }
      if (!d2ok) d2detail = 'no bot suspect->call sequence seen';
      c.close();
    }
    check('D2: bot calls UNO promptly inside its window', d2ok, d2detail);

    // D3 (v5.26.8): the +4 challenge is removed — the server must
    // REJECT a 'challenge' message with an error, never a challenge
    // outcome. (Whether the src change deletes the handler — the
    // default 'Unknown message' error — or keeps a rejecting stub,
    // an error reply is what the client sees either way.)
    let d3ok = false;
    let d3detail = '';
    {
      const c = new Client();
      await c.open();
      c.send({ type: 'create_bot_game', name: 'HFNoChal', avatar: 0, botCount: 1, difficulty: 'easy', pacing: false, rules: { ...RULES } });
      const playing = await driveUntil(c, (s) => !!(s.game && s.room.status === 'playing'), 30000, 'always');
      if (playing && playing.game) {
        const errBefore = c.errors.length;
        c.send({ type: 'challenge' });
        const t0 = Date.now();
        while (Date.now() - t0 < 3000 && c.errors.length === errBefore) await sleep(50);
        const sawError = c.errors.length > errBefore;
        const sawOutcome = c.states.some((st) => (st.events || []).some((e) => e.type === 'challenge_won' || e.type === 'challenge_lost'));
        d3ok = sawError && !sawOutcome;
        d3detail = sawError ? (sawOutcome ? 'challenge outcome event seen' : 'rejected: ' + c.errors[c.errors.length - 1]) : 'no error reply';
      } else {
        d3detail = 'game never reached playing';
      }
      c.close();
    }
    check('D3: server rejects a challenge message (rule removed v5.26.8)', d3ok, d3detail);
  } finally {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    killPort(D_PORT);
  }
}

try {
  await wsTests();
} catch (e) {
  check('D: ws block completed without harness error', false, String(e && e.message || e));
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
