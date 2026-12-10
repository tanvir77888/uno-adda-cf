'use strict';
/*
 * v5.26.8 — the in-game +4 Wild Draw Four CHALLENGE rule is REMOVED
 * entirely (owner order 2026-11-27 — it caused disputes among
 * players). Nobody may challenge a +4 anymore; a pending +4 is
 * answered only by stacking another +4 or taking the pending cards.
 *
 * This suite proves the removal from every path that could still
 * reach it:
 *   (a) ENGINE: G.applyChallenge always rejects — with a legacy
 *       rules.challenge:true room, with challenge:false, and with
 *       no challenge key at all — and the game state is left
 *       untouched; no challenge_won / challenge_lost event ever fires.
 *   (b) ROOM: a 'challenge' message is rejected with an error
 *       (in-process GameRoom.handle, stub ctx/ws — no server), the
 *       state is untouched, room.rules.challenge is forced off even
 *       when the create payload asked for it, and snapshots always
 *       report canChallenge:false.
 *   (c) BOTS: decideBotAction never returns kind 'challenge' — for
 *       easy/normal/hard, with the old heuristic triggers forced
 *       (no card of the pre-+4 colour, deep discard history, legacy
 *       rules.challenge:true), over 30 forced rolls per difficulty.
 *       A bot holding a +4 STACKS it instead; otherwise it takes
 *       the pending cards.
 *   (d) STACKING SURVIVES: +4 stacks on +2 and on +4, totals
 *       accumulate, a +2 is refused on a +4-led pending, taking a
 *       pending draws it all and clears it — and a rejected
 *       challenge attempt does not corrupt the stack.
 *
 * The SOCIAL 1v1 / revenge / honour / board challenge invites are a
 * different feature and are untouched by this removal (covered by
 * test/phase3.js h2h tests).
 *
 * Engine-level + in-process room, no server needed:
 *   node test/no-challenge.js
 */
import * as G from '../src/game.js';
import { GameRoom, decideBotAction } from '../src/room.js';

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}

const C = (id, color, kind, value) => ({ id, color, kind, value: value || 0 });

// A pending +4 state, hand-rolled like test/cross-stack.js: p1 has
// just played a +4 (bluff or honest) on a +2-led pending, so p0
// faces a pending total of 6 and it is p0's turn.
function mkPending4({ bluff = true, rules = { stacking: true, allWild: false }, turnIdx = 0 } = {}) {
  return {
    seats: ['p0', 'p1'],
    rules,
    deck: G.buildDeck().slice(0, 60),
    discard: [C('t1', 'wild', 'wild4')],
    hands: {
      // p1 holds a red card (the colour in effect) when bluff=true,
      // so the +4 was a bluff by the old rule; p0 holds no +4.
      p0: [C('a1', 'blue', 'number', 3), C('a2', 'green', 'number', 4), C('a3', 'yellow', 'number', 1)],
      p1: bluff
        ? [C('r1', 'red', 'number', 9), C('b2', 'green', 'number', 7)]
        : [C('b1', 'blue', 'number', 9), C('b2', 'green', 'number', 7)],
    },
    currentColor: 'blue',
    direction: 1,
    turnIdx,
    pendingDraw: 6,
    pendingKind: 'wild4',
    lastWild4: { seatId: 'p1', bluff, prevColor: 'red' },
    drewCardId: null,
    unoSuspect: null,
    finishOrder: [],
    firstPlayDone: true,
    phase: 'playing',
    winnerSeatId: null,
    events: [],
  };
}

function stateSig(s) {
  return JSON.stringify({
    pendingDraw: s.pendingDraw,
    pendingKind: s.pendingKind,
    lastWild4: s.lastWild4,
    turnIdx: s.turnIdx,
    current: G.currentSeatId(s),
    hands: Object.fromEntries(Object.entries(s.hands).map(([k, h]) => [k, h.length])),
  });
}

// The engine keeps applyChallenge exported as a hard rejection; if a
// future change deletes the export entirely, that is also "no challenge".
function challengeAttempt(s, seatId) {
  if (typeof G.applyChallenge !== 'function') return { ok: false, error: '(applyChallenge removed)' };
  return G.applyChallenge(s, seatId);
}

function noChallengeEvents(res, s) {
  const evs = [...(res.events || []), ...(s.events || [])];
  return !evs.some((e) => e && (e.type === 'challenge_won' || e.type === 'challenge_lost'));
}

// ------------------------------------------------------------ (a) engine rejection
function engineSection() {
  console.log('--- (a) engine: applyChallenge always rejects, state untouched');
  // Bluffed +4 (the old success case): accused would have drawn 6.
  {
    const s = mkPending4({ bluff: true });
    const before = stateSig(s);
    const r = challengeAttempt(s, 'p0');
    check('engine: challenge against a BLUFFED +4 is rejected', !r.ok && /challenge/i.test(r.error || ''), r.error || '');
    check('engine: bluff challenge leaves the game untouched', stateSig(s) === before);
    check('engine: no challenge_won/lost event fires (bluff)', noChallengeEvents(r, s));
  }
  // Honest +4 (the old failure case): challenger would have drawn 8.
  {
    const s = mkPending4({ bluff: false });
    const before = stateSig(s);
    const r = challengeAttempt(s, 'p0');
    check('engine: challenge against an HONEST +4 is rejected', !r.ok && /challenge/i.test(r.error || ''), r.error || '');
    check('engine: honest challenge leaves the game untouched', stateSig(s) === before);
    check('engine: no challenge_won/lost event fires (honest)', noChallengeEvents(r, s));
  }
  // A legacy room that still carries rules.challenge:true must not
  // resurrect the rule; neither must challenge:false / no key.
  for (const rules of [
    { stacking: true, challenge: true, allWild: false },
    { stacking: true, challenge: false, allWild: false },
    { stacking: true, allWild: false },
  ]) {
    const s = mkPending4({ rules });
    const r = challengeAttempt(s, 'p0');
    check(`engine: challenge rejected with rules=${JSON.stringify(rules)}`, !r.ok, r.error || '');
  }
  // No pending at all, and not-your-turn: still a clean rejection, no crash.
  {
    const s = mkPending4({});
    s.pendingDraw = 0; s.pendingKind = null; s.lastWild4 = null;
    const r = challengeAttempt(s, 'p0');
    check('engine: challenge with no pending +4 is rejected', !r.ok, r.error || '');
  }
  {
    const s = mkPending4({ turnIdx: 1 }); // p1 to move, p0 tries anyway
    const r = challengeAttempt(s, 'p0');
    check('engine: challenge out of turn is rejected', !r.ok, r.error || '');
  }
  // Repeating the attempt changes nothing (idempotent rejection).
  {
    const s = mkPending4({});
    const before = stateSig(s);
    const r1 = challengeAttempt(s, 'p0');
    const r2 = challengeAttempt(s, 'p0');
    check('engine: repeated challenge attempts stay rejected + untouched',
      !r1.ok && !r2.ok && stateSig(s) === before);
  }
}

// ------------------------------------------------------------ (c) bots never challenge
function pending4BotRig({ botHand, rulesChallenge, reds = 0, others = 0 }) {
  const s = {
    seats: ['B', 'H'],
    rules: { stacking: true, allWild: false },
    deck: G.buildDeck().slice(0, 60),
    discard: [
      ...Array.from({ length: reds }, (_, i) => C('dr' + i, 'red', 'number', (i % 9) + 1)),
      ...Array.from({ length: others }, (_, i) => C('do' + i, 'blue', 'number', (i % 9) + 1)),
      C('top4', 'wild', 'wild4'),
    ],
    hands: {
      B: botHand,
      H: [C('h1', 'blue', 'number', 3), C('h2', 'green', 'number', 5)],
    },
    currentColor: 'blue',
    direction: 1,
    turnIdx: 0,
    pendingDraw: 4,
    pendingKind: 'wild4',
    lastWild4: { seatId: 'H', bluff: false, prevColor: 'red' },
    drewCardId: null,
    unoSuspect: null,
    finishOrder: [],
    firstPlayDone: true,
    phase: 'playing',
    winnerSeatId: null,
    events: [],
    memory: { played: {}, starved: {} },
  };
  // Legacy key: a room saved with challenge:true must not resurrect it.
  if (rulesChallenge !== undefined) s.rules.challenge = rulesChallenge;
  return s;
}

function botSection() {
  console.log('--- (c) bots: decideBotAction never returns kind challenge');
  const noRed = [C('green', 'number', 3), C('yellow', 'number', 2)];
  const hasRed = [C('red', 'number', 5), C('green', 'number', 3)];
  // Old heuristic trigger: bot holds NO card of the pre-+4 colour.
  check('bot: hard does NOT challenge with no card of the pre-+4 colour (legacy rules, gate forced open)',
    decideBotAction(pending4BotRig({ botHand: noRed, rulesChallenge: true }), 'B', 'hard', () => 0).kind !== 'challenge');
  check('bot: hard does NOT challenge with no card of the pre-+4 colour (gate forced shut)',
    decideBotAction(pending4BotRig({ botHand: noRed, rulesChallenge: true }), 'B', 'hard', () => 0.99).kind !== 'challenge');
  // Old normal gate: the 70% bluff-heuristic roll forced open.
  check('bot: normal does NOT challenge on the forced-open 0.7 gate',
    decideBotAction(pending4BotRig({ botHand: noRed, rulesChallenge: true }), 'B', 'normal', () => 0).kind !== 'challenge');
  check('bot: easy never challenges (legacy rules)',
    decideBotAction(pending4BotRig({ botHand: noRed, rulesChallenge: true }), 'B', 'easy', () => 0).kind !== 'challenge');
  // Old master trigger: deep history, almost every red still unseen.
  check('bot: hard does NOT challenge with a deep discard history (old master trigger)',
    decideBotAction(pending4BotRig({ botHand: hasRed, rulesChallenge: true, reds: 4, others: 26 }), 'B', 'hard', () => 0.99).kind !== 'challenge');
  check('bot: hard does NOT challenge with a deep history and no red in hand',
    decideBotAction(pending4BotRig({ botHand: noRed, rulesChallenge: true, reds: 4, others: 26 }), 'B', 'hard', () => 0).kind !== 'challenge');
  // No challenge key at all in the rules: same answer.
  check('bot: hard does NOT challenge with no challenge key in rules',
    decideBotAction(pending4BotRig({ botHand: noRed }), 'B', 'hard', () => 0).kind !== 'challenge');
  // Sweep: 30 forced rolls per difficulty, gates both ways.
  for (const diff of ['easy', 'normal', 'hard']) {
    let challenges = 0;
    for (let i = 0; i < 30; i++) {
      const a = decideBotAction(
        pending4BotRig({ botHand: noRed, rulesChallenge: true }), 'B', diff, () => (i % 2 === 0 ? 0 : 0.99));
      if (a.kind === 'challenge') challenges++;
    }
    check(`bot: ${diff} never challenges over 30 forced rolls`, challenges === 0, 'challenges=' + challenges);
  }
  // What the bot does INSTEAD: stack its +4, or take the pending.
  {
    const w4 = C('w4', 'wild', 'wild4');
    const a = decideBotAction(pending4BotRig({ botHand: [w4, C('green', 'number', 3)], rulesChallenge: true }), 'B', 'hard', () => 0);
    check('bot: holding a +4, it STACKS it instead of challenging',
      a.kind === 'play' && a.cardId === w4.id, 'kind=' + a.kind);
  }
  {
    const a = decideBotAction(pending4BotRig({ botHand: noRed, rulesChallenge: true }), 'B', 'hard', () => 0);
    check('bot: holding no +4, it TAKES the pending instead of challenging',
      a.kind === 'draw', 'kind=' + a.kind);
  }
}

// ------------------------------------------------------------ (d) stacking survives
function stackingSection() {
  console.log('--- (d) stacking still works after the removal');
  // +4 stacks on a +2-led pending: total 6, now +4-led.
  {
    const s = mkPending4({});
    s.pendingDraw = 2; s.pendingKind = 'draw2'; s.lastWild4 = null;
    s.discard = [C('t1', 'red', 'draw2')];
    s.hands.p0 = [C('w1', 'wild', 'wild4'), C('a2', 'green', 'number', 4), C('a3', 'yellow', 'number', 1)];
    const legal = G.legalPlays(s, 'p0');
    check('stack: +4 is still playable on a +2-led pending', legal.some((c) => c.id === 'w1'));
    const r = G.applyPlay(s, 'p0', 'w1', { chosenColor: 'blue', callUno: false });
    check('stack: playing the +4 succeeds, total accumulates to 6',
      r.ok && s.pendingDraw === 6 && s.pendingKind === 'wild4', 'pending=' + s.pendingDraw);
  }
  // +4 stacks on a +4-led pending: total 8.
  {
    const s = mkPending4({});
    s.pendingDraw = 4;
    s.hands.p0 = [C('w1', 'wild', 'wild4'), C('a2', 'green', 'number', 4)];
    const r = G.applyPlay(s, 'p0', 'w1', { chosenColor: 'blue', callUno: false });
    check('stack: +4 still stacks on a +4-led pending (total 8)',
      r.ok && s.pendingDraw === 8 && s.pendingKind === 'wild4', 'pending=' + s.pendingDraw);
  }
  // +2 is still refused on a +4-led pending.
  {
    const s = mkPending4({});
    s.hands.p0.push(C('d1', 'blue', 'draw2'));
    const legal = G.legalPlays(s, 'p0');
    check('stack: +2 still cannot stack on a +4-led pending', !legal.some((c) => c.id === 'd1'));
    const r = G.applyPlay(s, 'p0', 'd1', {});
    check('stack: server still refuses +2 on a +4-led pending', !r.ok);
  }
  // Taking a pending +4 draws all 4 and clears it.
  {
    const s = mkPending4({});
    s.pendingDraw = 4;
    const before = s.hands.p0.length;
    const r = G.applyDraw(s, 'p0');
    check('stack: taking a +4 pending still draws 4 and clears it',
      r.ok && s.hands.p0.length === before + 4 && s.pendingDraw === 0 && s.pendingKind === null);
  }
  // Taking a stacked total draws it all.
  {
    const s = mkPending4({});
    const before = s.hands.p0.length;
    const r = G.applyDraw(s, 'p0');
    check('stack: taking a stacked +2/+4 total still draws all 6',
      r.ok && s.hands.p0.length === before + 6 && s.pendingDraw === 0);
  }
  // A rejected challenge attempt does not corrupt the stack: the
  // same player can still stack their +4 afterwards.
  {
    const s = mkPending4({});
    const r = challengeAttempt(s, 'p0');
    s.hands.p0 = [C('w1', 'wild', 'wild4'), C('a2', 'green', 'number', 4)];
    const r2 = G.applyPlay(s, 'p0', 'w1', { chosenColor: 'blue', callUno: false });
    check('stack: after a rejected challenge the +4 still stacks (total 10)',
      !r.ok && r2.ok && s.pendingDraw === 10, 'pending=' + s.pendingDraw);
  }
}

// ------------------------------------------------------------ (b) room message rejection
function fakeWs() {
  const sent = [];
  const ws = {
    _att: {},
    send(s) { sent.push(s); },
    serializeAttachment(a) { this._att = a; },
    deserializeAttachment() { return this._att; },
    close() {},
  };
  return { ws, sent };
}

async function roomSection() {
  console.log('--- (b) room: a challenge message is rejected with an error');
  const ctx = {
    id: { name: 'test-no-challenge' },
    blockConcurrencyWhile: (fn) => fn(),
    storage: { get: async () => null, put: async () => {}, delete: async () => {} },
    getWebSockets: () => [],
  };
  const gr = new GameRoom(ctx, {});
  await new Promise((r) => setImmediate(r)); // let the constructor restore settle
  const host = gr.makeSeat('Host', false, 0);
  const challenger = gr.makeSeat('Challenger', false, 1);
  // Even a create payload asking for challenge:true must not revive it.
  const room = gr.makeRoom(host, 'classic', { stacking: true, challenge: true }, { bet: 0, cap: 100000000 });
  check('room: makeRoom forces rules.challenge off despite the create payload',
    room.rules.challenge === false, 'challenge=' + room.rules.challenge);
  room.seats.push(challenger);
  room.scores[challenger.id] = 0;
  room.status = 'playing';
  // Host played a bluffed +4 on a +2-led pending; challenger faces 6.
  const g = G.createRound([host.id, challenger.id], { stacking: true, allWild: false });
  if (g.phase === 'firstColor') G.applyFirstColor(g, host.id, 'red');
  g.hands[host.id] = [C('a1', 'blue', 'number', 3), C('a2', 'green', 'number', 4)];
  g.hands[challenger.id] = [C('b1', 'blue', 'number', 2), C('b2', 'green', 'number', 7), C('b3', 'yellow', 'number', 1)];
  g.discard = [C('t1', 'wild', 'wild4')];
  g.currentColor = 'blue';
  g.pendingDraw = 6;
  g.pendingKind = 'wild4';
  g.lastWild4 = { seatId: host.id, bluff: true, prevColor: 'red' };
  g.turnIdx = 1; // challenger to move
  g.phase = 'playing';
  g.firstPlayDone = true;
  g.finishOrder = [];
  room.game = g;
  gr.room = room;

  const { ws, sent } = fakeWs();
  gr.bindSocket(ws, challenger);
  const before = stateSig(g);
  await gr.handle(ws, { type: 'challenge' });
  const frames = sent.map((s) => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
  const errors = frames.filter((m) => m.type === 'error');
  check('room: challenge message is rejected with an error',
    errors.length >= 1 && /challenge/i.test(errors[0].message || ''), JSON.stringify(errors[0] || null));
  check('room: no challenge_won/lost event in any frame sent back',
    !sent.some((s) => /challenge_(won|lost)/.test(s)));
  check('room: the rejected challenge leaves the game untouched', stateSig(g) === before);
  // A second attempt, and one from a seat whose turn it is not: same answer.
  const sent2 = sent.length;
  await gr.handle(ws, { type: 'challenge' });
  check('room: a repeated challenge is rejected again, still untouched',
    sent.length > sent2 && stateSig(g) === before);
  const hostWs = fakeWs();
  gr.bindSocket(hostWs.ws, host);
  await gr.handle(hostWs.ws, { type: 'challenge' });
  const hostErrors = hostWs.sent.map((s) => { try { return JSON.parse(s); } catch { return null; } })
    .filter((m) => m && m.type === 'error');
  check('room: a challenge from the non-current seat is rejected too',
    hostErrors.length >= 1 && /challenge/i.test(hostErrors[0].message || ''), JSON.stringify(hostErrors[0] || null));
  check('room: still untouched after the out-of-turn attempt', stateSig(g) === before);
  // Snapshots never offer the challenge to anyone.
  const snap = gr.snapshotFor(room, challenger, new Set());
  check('room: snapshot canChallenge is always false',
    snap.game && snap.game.canChallenge === false, 'canChallenge=' + (snap.game && snap.game.canChallenge));
  check('room: snapshot still shows the pending +4 (6) the challenge would have answered',
    snap.game && snap.game.pendingDraw === 6, 'pendingDraw=' + (snap.game && snap.game.pendingDraw));
}

async function main() {
  engineSection();
  botSection();
  stackingSection();
  await roomSection();
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('FAIL  harness error — ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
