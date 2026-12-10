'use strict';
/*
 * Phase 1 feature tests for UNO Adda:
 *   unit (no server): bot difficulty decisions — v5.26.8: NO bot ever
 *     challenges a +4 (the challenge rule is removed — a pending +4
 *     is answered by stacking another +4 or taking the cards);
 *     hard keeps wilds + targets the leader, UNO-catch probabilities.
 *   API: friend request/accept/list/remove, presence heartbeat,
 *     invite notifications (kind/meta), non-friend invite refused.
 *   WS: custom turn timer in snapshots + a 15s timeout actually fires;
 *     chat broadcast + history-for-joiners + 1/sec rate limit;
 *     reaction whitelist; spectator join (public snapshot with NO
 *     private hands), spectator chat, take-seat; rematch vote flow.
 *   history: a finished quick bot game lands in /api/history.
 *   jsdom (real client): ?room=CODE invite link auto-joins + strips
 *     the param; card sort toggle reorders the rendered hand only.
 *
 * Run (with the dev server up): BASE_URL=http://127.0.0.1:8787 node test/phase1.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';
import * as G from '../src/game.js';
import { decideBotAction, catchProbFor, botDelayMs, pickBotReaction } from '../src/room.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(80); }
  throw new Error('timeout waiting: ' + label);
}
async function req(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let parsed = null;
  try { parsed = await res.json(); } catch { /* ignore */ }
  return { status: res.status, body: parsed };
}

// ------------------------------------------------------------ raw WS client
class Client {
  constructor() { this.states = []; this.errors = []; this.msgs = []; this.latest = null; this.ws = null; }
  open(p = '/ws') {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(WS_BASE + p);
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        this.msgs.push(msg);
        if (msg.type === 'state') { this.states.push(msg); this.latest = msg; }
        if (msg.type === 'error') this.errors.push(msg.message);
      });
      this.ws.on('open', res);
      this.ws.on('error', rej);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  async waitFor(pred, timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.latest && pred(this.latest)) return this.latest;
      await sleep(50);
    }
    throw new Error('timeout waiting for: ' + label + ' (errors: ' + this.errors.join('; ') + ')');
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function autoPlay(client, shouldStop, deadlineMs) {
  let actedKey = '';
  const end = Date.now() + deadlineMs;
  while (Date.now() < end && !shouldStop()) {
    const s = client.latest;
    if (s && s.game && s.room.status === 'playing') {
      const g = s.game;
      const key = s.seats.map(x => x.cardCount).join(',') + '|' + (g.topCard ? g.topCard.id : '') + '|' + s.seats.findIndex(x => x.isCurrent) + '|' + g.phase + '|' + (g.drewCardId || '') + '|' + g.pendingDraw;
      if (g.youMustPickColor) {
        if (actedKey !== key) { actedKey = key; client.send({ type: 'pick_color', color: 'red' }); }
      } else if (g.isYourTurn && actedKey !== key) {
        actedKey = key;
        if (g.legalCardIds && g.legalCardIds.length) {
          const cardId = g.legalCardIds[0];
          const card = g.yourHand.find(c => c.id === cardId);
          const m = { type: 'play_card', cardId, callUno: g.yourHand.length === 2 };
          if (card && card.color === 'wild') m.chosenColor = 'red';
          client.send(m);
        } else if (g.drewCardId) {
          client.send({ type: 'pass' });
        } else {
          client.send({ type: 'draw_card' });
        }
      }
    }
    await sleep(45);
  }
}

// ------------------------------------------------------------ unit: bot difficulty
let cardSeq = 0;
const C = (color, kind, value = null) => ({ id: 'u' + (++cardSeq), color, kind, value });
function staged(hands, mut) {
  const ids = Object.keys(hands);
  const g = G.createRound(ids, { stacking: true, allWild: false }); // v5.26.8: no challenge key — the +4 challenge rule is removed
  for (const id of ids) g.hands[id] = hands[id];
  g.phase = 'playing';
  g.drewCardId = null;
  g.unoSuspect = null;
  if (mut) mut(g);
  return g;
}
function unitTests() {
  console.log('--- unit: bot difficulty decisions');
  check('unit: catch probabilities (hard always, easy < normal)', catchProbFor('hard') === 1 && catchProbFor('easy') < catchProbFor('normal') && catchProbFor('normal') === 0.25);

  // Bot faces a +4 pending; the color in effect before the +4 was red.
  // v5.26.8: the +4 CHALLENGE rule is REMOVED — no bot ever challenges.
  // The only answers to a pending +4 are stacking another +4 or
  // taking the pending cards (draw).
  const vsWild4 = (botHand) => staged({ B: botHand, H: [C('blue', 'number', 3)] }, (g) => {
    g.turnIdx = 0;
    g.discard = [C('wild', 'wild4')];
    g.currentColor = 'blue';
    g.pendingDraw = 4;
    g.pendingKind = 'wild4';
    g.lastWild4 = { seatId: 'H', bluff: false, prevColor: 'red' };
  });
  check('unit: hard NEVER challenges a +4 — takes the pending instead (no +4 to stack)',
    decideBotAction(vsWild4([C('green', 'number', 3), C('yellow', 'number', 2)]), 'B', 'hard').kind === 'draw');
  check('unit: hard does NOT challenge when it holds the pre-+4 color either (draws instead)',
    decideBotAction(vsWild4([C('red', 'number', 5), C('green', 'number', 3)]), 'B', 'hard').kind === 'draw');
  const stackCard = C('wild', 'wild4');
  check('unit: hard STACKS its own +4 on a pending +4 instead of challenging',
    (() => { const a = decideBotAction(vsWild4([stackCard, C('green', 'number', 3)]), 'B', 'hard'); return a.kind === 'play' && a.cardId === stackCard.id; })());
  let neverChallenge = 0;
  for (let i = 0; i < 30; i++) {
    for (const diff of ['easy', 'normal', 'hard']) {
      if (decideBotAction(vsWild4([C('green', 'number', 3), C('yellow', 'number', 2)]), 'B', diff, () => (i % 2 === 0 ? 0 : 0.99)).kind === 'challenge') neverChallenge++;
    }
  }
  check('unit: no difficulty ever challenges a +4 (30 rolls x easy/normal/hard)', neverChallenge === 0, 'challenges=' + neverChallenge);

  // Keeping wilds: top is green 3; bot holds a Wild and a green 2.
  // firstPlayDone is set: this unit isolates the mid-round score
  // heuristic — the FIRST-PLAY opening discipline (never open on a
  // power card when a plain play exists) has its own coverage in
  // test/hard-finish.js B5/B6.
  const wildHand = () => staged({ B: [C('wild', 'wild'), C('green', 'number', 2)], H: [C('blue', 'number', 3), C('red', 'number', 1)] }, (g) => {
    g.turnIdx = 0;
    g.discard = [C('green', 'number', 3)];
    g.currentColor = 'green';
    g.firstPlayDone = true;
  });
  const gH = wildHand();
  const hardPick2 = decideBotAction(gH, 'B', 'hard');
  check('unit: hard pick is the green 2, not the wild', gH.hands.B.find(c => c.id === hardPick2.cardId).kind === 'number');
  const gN = wildHand();
  const normalPick = decideBotAction(gN, 'B', 'normal');
  check('unit: normal spends the Wild here (score heuristic)', gN.hands.B.find(c => c.id === normalPick.cardId).kind === 'wild');

  // Targeting the leader: seats B(bot) -> L(1 card, leader) -> X.
  // Top red 5; bot holds red +2 and a Wild +4.
  const leaderGame = () => staged({
    B: [C('red', 'draw2'), C('wild', 'wild4')],
    L: [C('blue', 'number', 1)],
    X: [C('blue', 'number', 2), C('blue', 'number', 3), C('blue', 'number', 4), C('blue', 'number', 5), C('blue', 'number', 6)],
  }, (g) => {
    g.turnIdx = 0;
    g.direction = 1;
    g.discard = [C('red', 'number', 5)];
    g.currentColor = 'red';
  });
  const gL = leaderGame();
  const hardLeader = decideBotAction(gL, 'B', 'hard');
  check('unit: hard targets the leader with the +2 (keeps the +4)',
    gL.hands.B.find(c => c.id === hardLeader.cardId).kind === 'draw2');
  const gL2 = leaderGame();
  const normalLeader = decideBotAction(gL2, 'B', 'normal');
  check('unit: normal takes the +4 here instead',
    gL2.hands.B.find(c => c.id === normalLeader.cardId).kind === 'wild4');

  console.log('--- unit: human imperfection + reactions + pacing ranges');
  // Strategy pick on red 5 from [red 2, red 9] is the 9 (score).
  const stratGame = () => staged({ B: [C('red', 'number', 2), C('red', 'number', 9)], H: [C('blue', 'number', 3), C('blue', 'number', 4)] }, (g) => {
    g.turnIdx = 0;
    g.discard = [C('red', 'number', 5)];
    g.currentColor = 'red';
  });
  let sg = stratGame();
  let act = decideBotAction(sg, 'B', 'normal', () => 0.5);
  check('unit: normal plays the strategic card on a neutral roll', sg.hands.B.find(c => c.id === act.cardId).value === 9);
  sg = stratGame();
  act = decideBotAction(sg, 'B', 'normal', () => 0.05); // suboptimal gate (8%) forced: random legal -> index 0
  check('unit: normal suboptimal gate swaps in a random legal card', sg.hands.B.find(c => c.id === act.cardId).value === 2);
  sg = stratGame();
  act = decideBotAction(sg, 'B', 'hard', () => 0.0);
  check('unit: hard is never suboptimal (forced low roll still strategic)', sg.hands.B.find(c => c.id === act.cardId).value === 9);
  act = decideBotAction(stratGame(), 'B', 'normal', () => 0.01); // below the 4% forget threshold on the UNO roll
  check('unit: normal forgets UNO on a forced low roll', act.callUno === false);
  act = decideBotAction(stratGame(), 'B', 'normal', () => 0.5);
  check('unit: normal calls UNO on a neutral roll', act.callUno === true);
  act = decideBotAction(stratGame(), 'B', 'hard', () => 0.0);
  check('unit: hard never forgets UNO', act.callUno === true);

  const rseats = [{ id: 'B1', isBot: true }, { id: 'H', isBot: false }];
  check('unit: bot reacts 😡 after eating a +4 pile (gate forced open)',
    JSON.stringify(pickBotReaction([{ type: 'took_pending', seatId: 'B1', count: 6 }], rseats, () => 0)) === JSON.stringify({ seatId: 'B1', emoji: '😡' }));
  check('unit: bot reacts 😂 after playing a wild (gate forced open)',
    JSON.stringify(pickBotReaction([{ type: 'played', seatId: 'B1', card: { color: 'wild', kind: 'wild' } }], rseats, () => 0)) === JSON.stringify({ seatId: 'B1', emoji: '😂' }));
  const humanWin = pickBotReaction([{ type: 'round_end', winnerSeatId: 'H' }], rseats, () => 0);
  check('unit: bot reacts 😮/👏 when a human wins the round', !!humanWin && humanWin.seatId === 'B1' && (humanWin.emoji === '😮' || humanWin.emoji === '👏'));
  check('unit: bot reacts 🎉 when it wins the round',
    JSON.stringify(pickBotReaction([{ type: 'round_end', winnerSeatId: 'B1' }], rseats, () => 0)) === JSON.stringify({ seatId: 'B1', emoji: '🎉' }));
  check('unit: reaction gates stay shut on a high roll',
    pickBotReaction([{ type: 'took_pending', seatId: 'B1', count: 6 }], rseats, () => 0.99) === null &&
    pickBotReaction([{ type: 'took_pending', seatId: 'B1', count: 2 }], rseats, () => 0) === null);

  const dGame = stratGame();
  const forcedGame = staged({ B: [C('red', 'number', 2), C('blue', 'number', 9)], H: [C('blue', 'number', 3)] }, (g) => {
    g.turnIdx = 0;
    g.discard = [C('red', 'number', 5)];
    g.currentColor = 'red';
  });
  const dForced = botDelayMs(forcedGame, 'B', { kind: 'play', cardId: 'x' }, () => 0.5);
  check('unit: pacing — forced move (exactly 1 legal) is fast (300–700ms)', dForced >= 300 && dForced <= 700, 'ms=' + Math.round(dForced));
  const noPlayGame = staged({ B: [C('blue', 'number', 2), C('blue', 'number', 9)], H: [C('blue', 'number', 3)] }, (g) => {
    g.turnIdx = 0;
    g.discard = [C('red', 'number', 5)];
    g.currentColor = 'red';
  });
  const dDraw = botDelayMs(noPlayGame, 'B', { kind: 'draw' }, () => 0.5);
  check('unit: pacing — a no-play draw takes a normal beat (800–2000ms)', dDraw >= 800 && dDraw <= 2000, 'ms=' + Math.round(dDraw));
  const dNormal = botDelayMs(dGame, 'B', { kind: 'play', cardId: 'x' }, () => 0.5);
  check('unit: pacing — normal choice is 800–2000ms', dNormal >= 800 && dNormal <= 2000, 'ms=' + Math.round(dNormal));
  // v5.26.8: the 'challenge' action is gone with the +4 challenge
  // rule — the hard-decision bucket is now probed with a Wild colour
  // choice (naming a colour is the remaining hard decision).
  const dHard = botDelayMs(dGame, 'B', { kind: 'play', cardId: 'x', chosenColor: 'red' }, () => 0.5);
  check('unit: pacing — hard decision is 1800–3200ms', dHard >= 1800 && dHard <= 3200, 'ms=' + Math.round(dHard));
  const dDistr = botDelayMs(dGame, 'B', { kind: 'play', cardId: 'x' }, () => 0.01);
  check('unit: pacing — distracted pause is 3500–5000ms', dDistr >= 3500 && dDistr <= 5000, 'ms=' + Math.round(dDistr));
}

// ------------------------------------------------------------ API: friends / presence / invite / history
const stamp = Date.now().toString().slice(-8);
async function signup(tag, suffix) {
  const r = await req('POST', '/api/auth/signup', { phone: '017' + String(Number(stamp) + suffix).padStart(8, '0'), password: 'secret1', name: tag });
  if (r.status !== 200) throw new Error('signup failed for ' + tag + ': ' + JSON.stringify(r.body));
  return { token: r.body.token, profile: r.body.profile };
}

async function apiTests() {
  console.log('--- api: friends, presence, invite');
  const A = await signup('Friend A', 11);
  const B = await signup('Friend B', 12);
  const Cc = await signup('Stranger C', 13);
  check('api: accounts created with player ids', A.profile.playerId >= 1001 && B.profile.playerId > A.profile.playerId);

  let r = await req('POST', '/api/friends/request', { playerId: 999999 }, A.token);
  check('api: request to a nonexistent player id is 404', r.status === 404, 'status=' + r.status);
  r = await req('POST', '/api/friends/request', { playerId: A.profile.playerId }, A.token);
  check('api: request to self is 400', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/friends/request', { playerId: B.profile.playerId }, A.token);
  check('api: A requests B', r.status === 200 && r.body.state === 'sent', JSON.stringify(r.body));
  r = await req('GET', '/api/friends', null, B.token);
  check('api: B sees the incoming request', r.body.requests.some(f => f.playerId === A.profile.playerId), JSON.stringify(r.body.requests));
  r = await req('GET', '/api/friends', null, A.token);
  check('api: A has no friends yet, request is outgoing', r.body.friends.length === 0 && r.body.sent.some(f => f.playerId === B.profile.playerId));
  r = await req('POST', '/api/friends/accept', { playerId: A.profile.playerId }, B.token);
  check('api: B accepts', r.status === 200);
  r = await req('GET', '/api/friends', null, A.token);
  check('api: A lists B as friend', r.body.friends.some(f => f.playerId === B.profile.playerId));
  r = await req('GET', '/api/friends', null, B.token);
  check('api: B lists A as friend (mutual)', r.body.friends.some(f => f.playerId === A.profile.playerId));
  check('api: B offline before any heartbeat', r.body.friends.find(f => f.playerId === A.profile.playerId).online === false);
  await req('POST', '/api/presence', {}, A.token);
  r = await req('GET', '/api/friends', null, B.token);
  check('api: A online after heartbeat', r.body.friends.find(f => f.playerId === A.profile.playerId).online === true);

  r = await req('POST', '/api/invite', { playerId: Cc.profile.playerId, code: 'ZZZ999' }, A.token);
  check('api: inviting a non-friend is 403', r.status === 403, 'status=' + r.status);
  r = await req('POST', '/api/invite', { playerId: B.profile.playerId, code: 'ZZZ999' }, A.token);
  check('api: A invites B to a room', r.status === 200);
  r = await req('GET', '/api/notifications', null, B.token);
  const inv = (r.body.notifications || []).find(n => n.kind === 'invite');
  check('api: B received an invite notification with the room code', !!inv && inv.meta === 'ZZZ999', JSON.stringify(inv || null));

  r = await req('POST', '/api/friends/remove', { playerId: B.profile.playerId }, A.token);
  check('api: A removes B', r.status === 200);
  r = await req('GET', '/api/friends', null, A.token);
  check('api: A friend list empty after remove', r.body.friends.length === 0);
  r = await req('GET', '/api/friends', null, B.token);
  check('api: B friend list empty after remove (mutual)', r.body.friends.length === 0);
  return { A, B };
}

// ------------------------------------------------------------ WS: timer, chat, reactions, spectator, rematch
async function wsTests() {
  console.log('--- ws: custom timer snapshot');
  const t = new Client();
  await t.open('/ws');
  t.send({ type: 'create_room', name: 'TimerHost', avatar: 0, mode: 'classic', maxSeats: 4, rules: { timerSec: 15 } });
  const ts = await t.waitFor(s => s.room.status === 'waiting', 6000, 'timer room created');
  check('ws: room snapshot carries the custom 15s timer', ts.room.rules.timerSec === 15, 'timerSec=' + ts.room.rules.timerSec);
  t.close();

  console.log('--- ws: chat, reactions, spectator');
  const host = new Client();
  await host.open('/ws');
  host.send({ type: 'create_room', name: 'ChatHost', avatar: 0, mode: 'classic', maxSeats: 2, rules: {} });
  const created = await host.waitFor(s => s.room.status === 'waiting', 6000, 'chat room created');
  const code = created.room.code;
  const hostSeatId = created.you.seatId;
  const guest = new Client();
  await guest.open('/ws/' + code);
  guest.send({ type: 'join_room', code, name: 'ChatGuest', avatar: 1 });
  await guest.waitFor(s => s.seats.length === 2, 6000, 'guest seated');
  const guestSeatId = guest.latest.you.seatId;

  host.send({ type: 'chat', text: 'hello room' });
  const cm = await waitFor(() => guest.msgs.find(m => m.type === 'chat_msg' && m.text === 'hello room'), 5000, 'guest receives chat_msg');
  check('ws: chat broadcast carries seatId/name/text', cm.seatId === hostSeatId && cm.name === 'ChatHost');

  // Rate limit: 3 fast messages -> only the first lands. (Wait out the
  // limiter window from the 'hello room' message first.)
  await sleep(1100);
  const before = guest.msgs.filter(m => m.type === 'chat_msg' && m.text.startsWith('burst')).length;
  host.send({ type: 'chat', text: 'burst1' });
  host.send({ type: 'chat', text: 'burst2' });
  host.send({ type: 'chat', text: 'burst3' });
  await sleep(500);
  const burstGot = guest.msgs.filter(m => m.type === 'chat_msg' && m.text.startsWith('burst')).length - before;
  check('ws: chat rate limit drops >1 msg/sec', burstGot === 1, 'delivered=' + burstGot);
  await sleep(1100);
  host.send({ type: 'chat', text: 'after limit' });
  await waitFor(() => guest.msgs.some(m => m.type === 'chat_msg' && m.text === 'after limit'), 5000, 'chat flows again after 1s');
  check('ws: chat flows again after the limit window', true);

  // Spectator joins a FULL room's lobby by Watch; first snapshot has chat history.
  const watcher = new Client();
  await watcher.open('/ws/' + code);
  watcher.send({ type: 'join_room', code, name: 'Watcher', avatar: 2, watch: true });
  const wState = await watcher.waitFor(s => !!(s.you && s.you.spectator), 6000, 'watcher connected as spectator');
  check('ws: spectator joins a full room by Watch', wState.you.spectator === true && wState.seats.length === 2);
  check('ws: spectator first snapshot carries chat history', wState.chat.some(m => m.text === 'hello room'));
  check('ws: players see the watching list', guest.latest.spectators && guest.latest.spectators.some(s => s.name === 'Watcher'));

  watcher.send({ type: 'chat', text: 'gg wp' });
  await waitFor(() => host.msgs.some(m => m.type === 'chat_msg' && m.text === 'gg wp'), 5000, 'host receives spectator chat');
  check('ws: spectator can chat', true);
  watcher.send({ type: 'play_card', cardId: 'nope' });
  await waitFor(() => watcher.errors.some(e => /Spectators/.test(e)), 5000, 'spectator play refused');
  check('ws: spectator cannot play', true);

  // Reactions: whitelisted emoji broadcasts; others are dropped.
  guest.send({ type: 'reaction', emoji: '😂' });
  const rm = await waitFor(() => host.msgs.find(m => m.type === 'reaction'), 5000, 'host receives reaction');
  check('ws: reaction broadcast with sender seat', rm.emoji === '😂' && rm.seatId === guestSeatId);
  const reactCount = host.msgs.filter(m => m.type === 'reaction').length;
  await sleep(400); // out of the 300ms reaction rate window — isolate the whitelist
  guest.send({ type: 'reaction', emoji: '💩' });
  await sleep(500);
  check('ws: non-whitelisted reaction dropped', host.msgs.filter(m => m.type === 'reaction').length === reactCount);

  // Start the game; the spectator's playing snapshot must be public.
  guest.send({ type: 'set_ready', ready: true });
  await host.waitFor(s => s.seats.every(x => x.isYou || x.ready), 6000, 'guest ready');
  host.send({ type: 'start_game' });
  await host.waitFor(s => s.room.status === 'playing' && s.game, 6000, 'chat room game started');
  const wPlay = await watcher.waitFor(s => s.room.status === 'playing' && s.game, 6000, 'watcher sees the game');
  const guestHandIds = (guest.latest.game.yourHand || []).map(c => c.id);
  const specJson = JSON.stringify(wPlay);
  check('ws: spectator snapshot has an empty hand + no legal plays', wPlay.game.yourHand.length === 0 && wPlay.game.legalCardIds.length === 0);
  check('ws: spectator snapshot contains NO private hand cards', (guestHandIds.length === 10 || guestHandIds.length === 12) && guestHandIds.every(id => !specJson.includes('"' + id + '"')));
  check('ws: spectator still sees card counts + top card', wPlay.seats.every(s => typeof s.cardCount === 'number') && !!wPlay.game.topCard);
  for (const c of [host, guest, watcher]) c.close();

  console.log('--- ws: take-seat');
  const h2 = new Client();
  await h2.open('/ws');
  h2.send({ type: 'create_room', name: 'SeatHost', avatar: 0, mode: 'classic', maxSeats: 3, rules: {} });
  const c2 = await h2.waitFor(s => s.room.status === 'waiting', 6000, 'take-seat room created');
  const w2 = new Client();
  await w2.open('/ws/' + c2.room.code);
  w2.send({ type: 'join_room', code: c2.room.code, name: 'SoonPlayer', avatar: 3, watch: true });
  await w2.waitFor(s => !!(s.you && s.you.spectator), 6000, 'watcher in take-seat room');
  w2.send({ type: 'take_seat' });
  const seated = await w2.waitFor(s => !s.you.spectator && s.seats.length === 2, 6000, 'spectator took a seat');
  check('ws: spectator takes a free seat before the start', seated.seats.some(s => s.isYou && s.name === 'SoonPlayer'));
  await h2.waitFor(s => s.seats.length === 2 && !(s.spectators || []).length, 6000, 'host sees the new seat, watcher list empty');
  check('ws: host sees the converted seat', true);
  h2.close(); w2.close();

  console.log('--- ws: 15s turn timer actually fires');
  const solo = new Client();
  await solo.open('/ws');
  solo.send({ type: 'create_bot_game', name: 'Idle', avatar: 0, botCount: 1, rules: { timerSec: 15 } });
  const bs = await solo.waitFor(s => s.room.status === 'playing' && s.game, 8000, 'bot game started');
  check('ws: bot game snapshot turnMs is 15000', bs.game.turnMs === 15000, 'turnMs=' + bs.game.turnMs);
  // The idle human never sends a single message: ANY game progression
  // (a timeout event, a changed top card / card count, or the
  // firstColor phase resolving itself) can only come from the turn
  // timer firing at the custom limit.
  const sig = (s) => s.game.phase + '|' + (s.game.topCard ? s.game.topCard.id : '') + '|' + s.seats.map(x => x.cardCount).join(',');
  const sig0 = sig(bs);
  const progressed = await waitFor(() => solo.states.find(s => s.game && sig(s) !== sig0), 40000, 'game progresses on its own').catch(() => null);
  const sawTimeout = solo.states.some(s => (s.events || []).some(e => e.type === 'timeout'));
  check('ws: idle player is timed out at the custom 15s limit', !!progressed, 'timeoutEvent=' + sawTimeout);
  solo.close();
}

async function rematchTest() {
  console.log('--- ws: rematch vote flow');
  const host = new Client();
  await host.open('/ws');
  host.send({ type: 'create_room', name: 'RemHost', avatar: 0, mode: 'classic', maxSeats: 2, rules: {} });
  const created = await host.waitFor(s => s.room.status === 'waiting', 6000, 'rematch room created');
  const code = created.room.code;
  const guest = new Client();
  await guest.open('/ws/' + code);
  guest.send({ type: 'join_room', code, name: 'RemGuest', avatar: 1 });
  await guest.waitFor(s => s.seats.length === 2, 6000, 'rematch guest seated');
  guest.send({ type: 'set_ready', ready: true });
  await host.waitFor(s => s.seats.every(x => x.isYou || x.ready), 6000, 'rematch guest ready');
  host.send({ type: 'start_game' });
  await host.waitFor(s => s.room.status === 'playing', 6000, 'rematch game started');
  const drivers = [
    autoPlay(host, () => host.latest && host.latest.room.status === 'roundEnd', 300000),
    autoPlay(guest, () => guest.latest && guest.latest.room.status === 'roundEnd', 300000),
  ];
  await host.waitFor(s => s.room.status === 'roundEnd', 300000, 'round ends');
  await Promise.race([Promise.all(drivers), sleep(2000)]);
  check('ws: round ended for the rematch test', true);
  const guestSeatId = guest.latest.you.seatId;
  guest.send({ type: 'rematch' });
  const voted = await host.waitFor(s => s.room.status === 'roundEnd' && s.rematch && s.rematch.votes.includes(guestSeatId), 6000, 'guest vote visible');
  check('ws: one rematch vote shows but does not reset yet', voted.rematch.needed === 2 && voted.rematch.votes.length === 1);
  const endedRound = voted.room.roundNo;
  host.send({ type: 'rematch' });
  await host.waitFor(s => s.room.status === 'playing' && s.game && s.room.roundNo > endedRound, 8000, 'rematch resets into a fresh round');
  // Assert on the FIRST state of the new round from the state history:
  // waitFor(latest) can land a beat later, after a still-winding-down
  // autoplay driver has already played a card in the fresh round.
  const reset = host.states.find(s => s.room.status === 'playing' && s.game && s.room.roundNo > endedRound);
  check('ws: all votes in -> fresh match (scores 0, 10 cards)', !!reset && reset.seats.every(s => s.score === 0) && reset.seats.every(s => s.cardCount === 10 || s.cardCount === 12),
    reset ? 'scores=' + reset.seats.map(s => s.score).join(',') + ' cards=' + reset.seats.map(s => s.cardCount).join(',') : 'no reset state');
  host.close(); guest.close();
}

async function historyTest(A) {
  console.log('--- api: match history after a finished game');
  const c = new Client();
  await c.open('/ws');
  c.send({ type: 'create_bot_game', name: 'HistPlayer', avatar: 0, botCount: 1, quick: true, bet: 50000, session: A.token, rules: {} });
  await c.waitFor(s => s.room.status === 'playing' && s.game, 8000, 'quick bot game started');
  const driver = autoPlay(c, () => c.latest && c.latest.room.status === 'roundEnd', 300000);
  await c.waitFor(s => s.room.status === 'roundEnd', 300000, 'quick round ends');
  await Promise.race([driver, sleep(1500)]);
  c.close();
  let found = null;
  for (let i = 0; i < 20 && !found; i++) {
    const r = await req('GET', '/api/history', null, A.token);
    if (r.body && Array.isArray(r.body.history) && r.body.history.length) found = r.body.history;
    else await sleep(400);
  }
  check('api: finished quick game recorded in match history', !!found, found ? JSON.stringify(found[0]) : 'empty');
  if (found) {
    check('api: history entry shape (mode/opponents/won)', found[0].mode === 'quick' && found[0].opponents.some(n => /Bot/.test(n)) && typeof found[0].won === 'boolean',
      JSON.stringify(found[0]));
  }
}

// ------------------------------------------------------------ jsdom: invite link + card sort
function makePage(token, url) {
  const store = new Map();
  if (token) store.set('uno-adda-session', token);
  const dom = new JSDOM(html, {
    url: url || (BASE + '/'),
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      Object.defineProperty(window, 'localStorage', {
        value: {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => store.set(k, String(v)),
          removeItem: (k) => store.delete(k),
          clear: () => store.clear(),
        },
      });
      window.WebSocket = WebSocket;
      window.fetch = (u, init) => fetch(new URL(u, BASE + '/').toString(), init);
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      window.AudioContext = class {
        constructor() { this.currentTime = 0; this.destination = {}; this.state = 'running'; }
        resume() { return Promise.resolve(); }
        createOscillator() { return { connect() {}, start() {}, stop() {}, type: '', frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
        createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
        createBuffer() { return { getChannelData: () => new Float32Array(8) }; }
        createBufferSource() { return { connect() {}, start() {}, stop() {}, buffer: null }; }
        createBiquadFilter() { return { connect() {}, type: '', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, Q: { value: 0 } }; }
      };
      window.webkitAudioContext = window.AudioContext;
    },
  });
  dom.window.eval(appJs);
  return { dom, store };
}
const $ = (dom, id) => dom.window.document.getElementById(id);
const shown = (dom, id) => !$(dom, id).classList.contains('hidden');

async function jsdomTests() {
  console.log('--- jsdom: invite link auto-join');
  const host = new Client();
  await host.open('/ws');
  host.send({ type: 'create_room', name: 'LinkHost', avatar: 0, mode: 'classic', maxSeats: 4, rules: {} });
  const created = await host.waitFor(s => s.room.status === 'waiting', 6000, 'link room created');
  const code = created.room.code;
  const B = await signup('Link Joiner', 21);
  const { dom } = makePage(B.token, BASE + '/?room=' + code);
  try {
    const landed = await waitFor(() => {
      const t = ($(dom, 'lobby-code').textContent || '').trim();
      return t === code ? t : null;
    }, 12000, 'invite-link page lands in the room').catch(() => null);
    check('jsdom: ?room=CODE auto-joins after login', landed === code, 'code=' + code);
    check('jsdom: room param stripped from the URL', dom.window.location.search === '', 'search=' + dom.window.location.search);
  } finally {
    dom.window.close();
    host.close();
  }

  console.log('--- jsdom: card sort toggle');
  const D = await signup('Sort Player', 22);
  const { dom: dom2, store } = makePage(D.token);
  try {
    await waitFor(() => shown(dom2, 'view-home'), 9000, 'sort page home');
    dom2.window.document.querySelector('[data-tile="bots"]').click();
    $(dom2, 'btn-bots').click();
    await waitFor(() => shown(dom2, 'view-game'), 9000, 'sort game view');
    await waitFor(() => {
      const ia = dom2.window.__intro;
      return !$(dom2, 'view-game').classList.contains('intro-on') && (!ia || ia.phase === 'done');
    }, 15000, 'sort intro completes');
    const handIds = () => [...dom2.window.document.querySelectorAll('#my-hand .card')].map(el => el.dataset.id);
    const offOrder = handIds();
    check('jsdom: hand rendered (10 cards, 12 on a Draw Two flip)', offOrder.length === 10 || offOrder.length === 12, 'n=' + offOrder.length);
    // The unsorted render must equal the server's hand order exactly:
    // rebind a raw socket with the saved seat token and compare.
    const saved = JSON.parse(store.get('uno-adda-room') || 'null');
    const raw = new Client();
    await raw.open('/ws/' + saved.code);
    raw.send({ type: 'join_room', code: saved.code, token: saved.token, name: 'Sort Player' });
    const rawState = await raw.waitFor(s => s.game && (s.game.yourHand.length === 10 || s.game.yourHand.length === 12), 8000, 'raw rebind state');
    check('jsdom: sort OFF renders the server hand order', JSON.stringify(rawState.game.yourHand.map(c => c.id)) === JSON.stringify(offOrder));
    raw.close();
    $(dom2, 'btn-sort').click();
    const onOrder = handIds();
    const colorIdx = { red: 0, yellow: 1, green: 2, blue: 3, wild: 4 };
    const keyOf = (el) => {
      const color = ['red', 'yellow', 'green', 'blue', 'wild'].find(c => el.classList.contains(c)) || 'wild';
      const big = el.querySelector('.big') ? el.querySelector('.big').textContent : '';
      const v = /^\d+$/.test(big) ? Number(big) : 99;
      return colorIdx[color] * 1000 + v;
    };
    const els = [...dom2.window.document.querySelectorAll('#my-hand .card')];
    const keys = els.map(keyOf);
    check('jsdom: sort ON renders color/value order (same cards)', onOrder.length === offOrder.length &&
      JSON.stringify([...onOrder].sort()) === JSON.stringify([...offOrder].sort()) &&
      keys.every((k, i) => i === 0 || keys[i - 1] <= k), 'keys=' + keys.join(','));
    check('jsdom: sort preference persisted', store.get('uno-adda-sort') === '1');
    $(dom2, 'btn-sort').click();
    check('jsdom: sort OFF restores the server order', JSON.stringify(handIds()) === JSON.stringify(offOrder));
  } finally {
    dom2.window.close();
  }
}

// ------------------------------------------------------------ pacing: measured bot gaps
async function pacingTest() {
  console.log('--- ws: human pacing — measured bot move gaps (3 bots)');
  const c = new Client();
  await c.open('/ws');
  c.send({ type: 'create_bot_game', name: 'Pacer', avatar: 0, botCount: 3, rules: {} });
  await c.waitFor(s => s.room.status === 'playing' && s.game, 8000, 'pacing game started');
  const botIds = new Set(c.latest.seats.filter(s => s.isBot).map(s => s.id));
  const actions = []; // { t, bot } — one entry per action event, in arrival order
  const sequences = []; // durations of full bot runs between my turns
  let seenStates = 0;
  let myTurn = true;
  let seqStart = null;
  let lastSig = '';
  const sampler = setInterval(() => {
    while (seenStates < c.states.length) {
      const s = c.states[seenStates++];
      const now = Date.now();
      // ONE action per broadcast state: a single botAct emits exactly
      // one state, but that state can carry several events for the
      // same move (played + took_pending when a +4 lands, played +
      // color_chosen for a wild). Counting every event would invent
      // 0ms "gaps" inside a single move — take the first bot event.
      // Snapshots also RE-attach the last change's events to later
      // re-broadcasts (chat, reactions), so dedupe on the game-state
      // signature: a replay has identical cards/counts/turn.
      const ev = (s.events || []).find(e => e.seatId &&
        ['played', 'drew', 'took_pending', 'timeout', 'color_chosen'].includes(e.type)); // v5.26.8: challenge_won/lost can never fire — removed from this list
      if (ev && s.game) {
        const sig = s.seats.map(x => x.cardCount).join(',') + '|' + (s.game.topCard ? s.game.topCard.id : '') +
          '|' + s.seats.findIndex(x => x.isCurrent) + '|' + s.game.phase + '|' + (s.game.drewCardId || '') + '|' + s.game.pendingDraw;
        if (sig !== lastSig) {
          lastSig = sig;
          actions.push({ t: now, bot: botIds.has(ev.seatId) });
        }
      }
      if (s.game) {
        if (myTurn && !s.game.isYourTurn) { myTurn = false; seqStart = now; }
        else if (!myTurn && s.game.isYourTurn) {
          myTurn = true;
          if (seqStart) { sequences.push(now - seqStart); seqStart = null; }
        }
      }
      if (s.room.status === 'roundEnd') c.send({ type: 'start_game' });
    }
  }, 10);
  const driver = autoPlay(c, () => false, 170000);
  const deadline = Date.now() + 170000;
  const botGaps = () => {
    const gaps = [];
    for (let i = 1; i < actions.length; i++) {
      if (actions[i].bot && actions[i - 1].bot) gaps.push(actions[i].t - actions[i - 1].t);
    }
    return gaps;
  };
  while (Date.now() < deadline && botGaps().length < 12) await sleep(250);
  clearInterval(sampler);
  await Promise.race([driver, sleep(500)]);
  c.close();
  const gaps = botGaps();
  check('pacing: collected enough consecutive bot moves', gaps.length >= 12, 'gaps=' + gaps.length);
  if (gaps.length) {
    check('pacing: every bot gap within [250ms, 5200ms]', gaps.every(g => g >= 250 && g <= 5200),
      'min=' + Math.min(...gaps) + ' max=' + Math.max(...gaps));
    const sorted = [...gaps].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    check('pacing: median bot gap is human (700–2500ms)', median >= 700 && median <= 2500, 'median=' + median);
  }
  check('pacing: a full 3-bot run returns the turn in <12s', sequences.length >= 1 && sequences.every(d => d < 12000),
    'sequences=' + sequences.map(d => Math.round(d / 100) / 10 + 's').join(','));
}

// ------------------------------------------------------------ PWA: manifest, SW, icons, install button
function pngSize(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}
function makeBarePage(opts = {}) {
  const store = new Map();
  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      Object.defineProperty(window, 'localStorage', {
        value: {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => store.set(k, String(v)),
          removeItem: (k) => store.delete(k),
          clear: () => store.clear(),
        },
      });
      window.WebSocket = class { constructor() {} };
      window.fetch = opts.fetchImpl || (async () => { throw new Error('offline'); });
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      if (opts.storage) for (const [k, v] of Object.entries(opts.storage)) store.set(k, v);
      if (opts.standalone || opts.reducedMotion) {
        window.matchMedia = (q) => ({
          matches: (/standalone/.test(q) && !!opts.standalone) || (/prefers-reduced-motion/.test(q) && !!opts.reducedMotion),
          addEventListener() {}, removeEventListener() {},
        });
      }
    },
  });
  dom.window.eval(appJs);
  return dom;
}
function pwaTests() {
  console.log('--- pwa: manifest, service worker, icons, install button');
  const pub = path.join(__dirname, '..', 'public');
  const manifest = JSON.parse(fs.readFileSync(path.join(pub, 'manifest.webmanifest'), 'utf8'));
  check('pwa: manifest parses with name/short_name/start_url/display',
    manifest.name === 'UNO Adda' && manifest.short_name === 'UNO Adda' && manifest.start_url === '/' && manifest.display === 'standalone');
  const icons = manifest.icons || [];
  check('pwa: manifest icons include 192 + 512 + maskable',
    icons.some(i => i.sizes === '192x192') && icons.some(i => i.sizes === '512x512') &&
    icons.some(i => i.sizes === '512x512' && i.purpose === 'maskable'));
  check('pwa: index.html links the manifest + theme-color + apple icon',
    html.includes('rel="manifest"') && html.includes('name="theme-color"') && html.includes('apple-touch-icon'));
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
  check('pwa: sw.js has a fetch handler that skips /api/ and keeps push handlers',
    sw.includes("addEventListener('fetch'") && sw.includes("startsWith('/api/')") &&
    sw.includes("addEventListener('push'") && sw.includes("addEventListener('notificationclick'"));
  check('pwa: notification icon/badge are absolute paths (relative ones render blank on Android)',
    sw.includes("icon: '/icons/icon-notif-512.png'") && sw.includes("badge: '/icons/badge-96.png'") &&
    !sw.includes("'icons/icon-192.png'"));
  check('pwa: notification click resolves an absolute URL before focus/openWindow',
    sw.includes('new URL(rawUrl, self.location.origin)'));
  const badgeSize = pngSize(path.join(pub, 'icons', 'badge-96.png'));
  check('pwa: badge-96.png is a 96x96 PNG', !!badgeSize && badgeSize.w === 96 && badgeSize.h === 96,
    badgeSize ? badgeSize.w + 'x' + badgeSize.h : 'missing');
  for (const [file, w, h] of [['icon-192.png', 192, 192], ['icon-512.png', 512, 512], ['icon-maskable-512.png', 512, 512], ['apple-touch-icon.png', 180, 180]]) {
    const s = pngSize(path.join(pub, 'icons', file));
    check('pwa: icon ' + file + ' is a ' + w + 'x' + h + ' PNG', !!s && s.w === w && s.h === h, s ? s.w + 'x' + s.h : 'missing');
  }
  // Install button: visible in a browser tab, hidden when standalone.
  const tab = makeBarePage();
  check('pwa: install button exists and is visible in a browser tab',
    !!$(tab, 'btn-install') && !$(tab, 'btn-install').classList.contains('hidden'));
  let prompted = 0;
  const ev = new tab.window.Event('beforeinstallprompt');
  ev.prompt = async () => { prompted++; };
  ev.userChoice = Promise.resolve({ outcome: 'accepted' });
  tab.window.dispatchEvent(ev);
  $(tab, 'btn-install').click();
  return sleep(150).then(() => {
    check('pwa: tapping install with a captured prompt calls prompt() and hides on accept',
      prompted === 1 && $(tab, 'btn-install').classList.contains('hidden'), 'prompted=' + prompted);
    tab.window.close();
    const solo = makeBarePage({ standalone: true });
    check('pwa: install button hidden in standalone mode', $(solo, 'btn-install').classList.contains('hidden'));
    solo.window.close();
    // No prompt available -> the Bengali guide sheet opens instead.
    const guide = makeBarePage();
    $(guide, 'btn-install').click();
    check('pwa: without a prompt, the guide sheet opens', !$(guide, 'install-guide').classList.contains('hidden'));
    guide.window.close();
  });
}

// ------------------------------------------------------------ re-theme + static depth look (motion removed 2026-11-22)
async function themeTests() {
  console.log('--- theme: colorful playful tokens, skins, static depth look (no motion)');
  const pub = path.join(__dirname, '..', 'public');
  const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
  check('theme: playful gradient tokens exist', css.includes('--grad-world') && css.includes('--play-violet') && css.includes('#312e81'));
  check('theme: frosted panels + springy easing token', css.includes('backdrop-filter') && css.includes('--spring'));
  check('theme: playful skin gradients (Ocean/Sunset/Candy)',
    css.includes('.skin-green') && css.includes('#2dd4bf') && css.includes('#fb923c') && css.includes('#f9a8d4'));
  check('theme: saturated tile gradients incl. rainbow wild tile',
    css.includes('.tile-wild') && css.includes('#22c55e') && css.includes('.tile-bots') && css.includes('.tile-friends'));
  check('theme: reduced-motion block tones animations down',
    css.includes('prefers-reduced-motion') && css.includes('animation-duration: .01ms'));
  check('theme: confetti has near-camera depth pieces',
    appJs.includes('confettiBurst') && appJs.includes("classList.add('near')") && css.includes('.confetti-piece.near'));
  const manifest = JSON.parse(fs.readFileSync(path.join(pub, 'manifest.webmanifest'), 'utf8'));
  check('theme: manifest colors match the new palette',
    manifest.theme_color === '#6d28d9' && manifest.background_color === '#312e81',
    manifest.theme_color + '/' + manifest.background_color);
  // Static 3D depth LOOK stays (owner: the look is fine, only the
  // movement had to stop): perspective mat + one-shot card-flip flight.
  // v5.26.10 reshaped flyCard's keyframes into parameters — the
  // literal 'rotateY(44deg)' no longer appears in app.js — but the
  // shape survives: non-flip arc flights still turn rotateY 44 (mid)
  // -> 9 (landing) -> 0 (rest), flip flights tumble 0 -> 180 -> 360.
  // (The flip builder's claim was right about the shape, wrong about
  // the spelling: 44/9/0 now live in `midY/landY/endY = flip ? … : …`.)
  check('depth look kept: perspective mat + 3D card-flip flight survive',
    css.includes('perspective: 1100px') &&
    appJs.includes('midY = flip ? 180 : 44') && appJs.includes('landY = flip ? 360 : 9') &&
    appJs.includes('endY = flip ? 360 : 0') && appJs.includes('rotateY(${midY}deg)'));
  // Behavior proof (not just a string match): lift the real flyCard
  // and drive it with a stubbed WAAPI animate, then read the
  // keyframes it actually passes to the compositor.
  {
    const flyDom = new JSDOM(html, { url: BASE + '/', pretendToBeVisual: true });
    const fw = flyDom.window;
    let captured = null;
    fw.Element.prototype.animate = function (keyframes) { captured = keyframes; return { onfinish: null }; };
    const flySrc = (appJs.match(/function flyCard\([\s\S]*?\n\}/) || [''])[0];
    const flyCard = new fw.Function('document', 'requestAnimationFrame', flySrc + '\nreturn flyCard;')(
      fw.document, (cb) => setTimeout(cb, 16));
    const from = { left: 100, top: 300, width: 60, height: 84 };
    const to = { left: 220, top: 100, width: 60, height: 84 };
    flyCard('<div class="card"></div>', from, to, null, { arc: true });
    const kfPlain = captured || [];
    check('depth look kept: non-flip arc flight still turns rotateY 44 -> 9 -> 0',
      kfPlain.length === 4 && kfPlain[1].transform.includes('rotateY(44deg)') && kfPlain[1].offset === 0.55 &&
      kfPlain[2].transform.includes('rotateY(9deg)') && kfPlain[3].transform.includes('rotateY(0deg)'),
      kfPlain.map(k => k.transform).join(' | '));
    captured = null;
    flyCard('<div class="card"></div>', from, to, null, { arc: true, flip: true });
    const kfFlip = captured || [];
    check('depth look kept: flip flight tumbles rotateY 0 -> 180 -> 360',
      kfFlip.length === 4 && kfFlip[1].transform.includes('rotateY(180deg)') && kfFlip[1].offset === 0.55 &&
      kfFlip[2].transform.includes('rotateY(360deg)') && kfFlip[3].transform.includes('rotateY(360deg)'),
      kfFlip.map(k => k.transform).join(' | '));
    flyDom.window.close();
  }
  // Motion drivers are gone: no parallax planes, no gyro/pointer engine,
  // no ✨ toggle or persisted preference, no hand-card tilt/shine.
  check('motion removed: no planes, toggle, engine or tilt anywhere',
    !html.includes('par-far') && !html.includes('par-near') && !html.includes('id="btn-depth"') &&
    !css.includes('.par-far') && !css.includes('var(--px') && !css.includes('.card.tilting') &&
    !appJs.includes('deviceorientation') && !appJs.includes('uno-adda-depth') && !appJs.includes('queueDepthVars'));

  const dom = makeBarePage();
  const w = dom.window;
  check('motion removed: page loads with no depth toggle and no --px/--py set',
    !$(dom, 'btn-depth') && w.document.documentElement.style.getPropertyValue('--px') === '');
  const mv = new w.MouseEvent('pointermove', { bubbles: true });
  Object.defineProperty(mv, 'clientX', { value: w.innerWidth - 4 });
  Object.defineProperty(mv, 'clientY', { value: 4 });
  w.dispatchEvent(mv);
  await sleep(120);
  check('motion removed: pointer move drives nothing (screen sits still)',
    w.document.documentElement.style.getPropertyValue('--px') === '' &&
    w.localStorage.getItem('uno-adda-depth') === null);
  dom.window.close();
}

// ------------------------------------------------------------ flexible matchmaking (player-count step)
class MmClient {
  constructor() { this.msgs = []; this.matched = null; this.updates = []; }
  open() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(BASE.replace('http', 'ws') + '/ws-match');
      this.ws.onopen = res;
      this.ws.onerror = rej;
      this.ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        this.msgs.push(m);
        if (m.type === 'matched') this.matched = m;
        if (m.type === 'queue_update') this.updates.push(m);
      };
    });
  }
  find(pool, token, maxSize) {
    this.ws.send(JSON.stringify({ type: 'find_match', pool, session: token, avatar: 0, ...(maxSize ? { maxSize } : {}) }));
  }
  close() { try { this.ws.close(); } catch { /* gone */ } }
  async waitFor(fn, ms, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (fn(this)) return; await sleep(100); }
    throw new Error('mm timeout: ' + label);
  }
}

async function mmFlexTests() {
  console.log('--- mm: flexible tables (maxSize, triggers, isolation, disconnect)');
  const P = [];
  for (let i = 0; i < 7; i++) P.push(await signup('Flex ' + (i + 1), 41 + i));

  // S1 (stake spec, 2026-11-24): pools key by seat count AND a stake
  // table starts only when FULL — maxSizes 4/2/12 in one pool must
  // NOT merge, and the old grace trigger must not fire either.
  const a = new MmClient(), b = new MmClient(), c = new MmClient();
  await a.open(); await b.open(); await c.open();
  a.find('quick:50000', P[0].token, 4);
  await sleep(200); b.find('quick:50000', P[1].token, 2);
  await sleep(200); c.find('quick:50000', P[2].token, 12);
  await sleep(3500); // past TABLE_START_MS (2.5s in tests): no grace start for stake pools
  check('mm-stake: mixed seat counts never share a table', !a.matched && !b.matched && !c.matched,
    'a=' + !!a.matched + ' b=' + !!b.matched + ' c=' + !!c.matched);
  check('mm-stake: queue updates carry each table count/target',
    a.updates.some(u => u.count === 1 && u.target === 4) && b.updates.some(u => u.count === 1 && u.target === 2),
    'a=' + JSON.stringify(a.updates) + ' b=' + JSON.stringify(b.updates));
  // A second 2-seat searcher completes b's table — instant start.
  const d0 = new MmClient();
  await d0.open();
  d0.find('quick:50000', P[3].token, 2);
  await b.waitFor(x => x.matched, 5000, 'S1 B matched with D');
  await d0.waitFor(x => x.matched, 5000, 'S1 D matched with B');
  check('mm-stake: same seat count + stake tables together, pot = stake x N',
    b.matched.code === d0.matched.code && Array.isArray(b.matched.players) && b.matched.players.length === 2 && b.matched.pot === 100000,
    'code=' + b.matched.code + '/' + d0.matched.code + ' pot=' + b.matched.pot);
  check('mm-stake: the 4- and 12-seat searchers are still waiting', !a.matched && !c.matched);
  const code = b.matched.code;

  // S5: both claim seats -> game starts -> history settles
  // winner-takes-all: pot 100000, the winner nets +50000 (whole pot −
  // 50000 stake), the loser nets −50000. (STAKE SCOPE correction,
  // 2026-11-24: the 60/40 finish-order split exists only at 5+
  // seats; a 2-player stake match pays the loser nothing back.)
  const rc = [new Client(), new Client()];
  const mms = [b, d0];
  const owners = [P[1], P[3]];
  for (let i = 0; i < 2; i++) {
    await rc[i].open('/ws/' + code);
    rc[i].send({ type: 'join_room', code, ticket: mms[i].matched.ticket, session: owners[i].token, avatar: 0 });
  }
  await rc[0].waitFor(s => s.room.status === 'playing' && s.game, 10000, 'S5 game playing');
  check('mm-stake: reserved room has 2 seats and bet 50000',
    rc[0].latest.seats.length === 2 && rc[0].latest.room.bet === 50000,
    'seats=' + rc[0].latest.seats.length + ' bet=' + rc[0].latest.room.bet);
  const drivers = rc.map((cl) => autoPlay(cl, () => cl.latest && cl.latest.room.status === 'roundEnd', 240000));
  await rc[0].waitFor(s => s.room.status === 'roundEnd', 240000, 'S5 round ends');
  await Promise.race([Promise.all(drivers), sleep(1500)]);
  rc.forEach((cl) => cl.close());
  a.close(); b.close(); c.close(); d0.close();
  let deltas = null;
  for (let i = 0; i < 20 && !deltas; i++) {
    const hs = [];
    for (let k = 0; k < 2; k++) {
      const r = await req('GET', '/api/history', null, owners[k].token);
      const entry = r.body && Array.isArray(r.body.history) ? r.body.history.find(h => h.mode === 'quick') : null;
      hs.push(entry ? entry.coinsDelta : null);
    }
    if (hs.every(v => v !== null)) deltas = hs; else await sleep(400);
  }
  check('mm-stake: history deltas settle winner-takes-all (+50000 / -50000 on a 100000 pot)',
    !!deltas && deltas.filter(v => v === 50000).length === 1 && deltas.filter(v => v === -50000).length === 1,
    'deltas=' + JSON.stringify(deltas));

  // S2: target reached -> instant start (both maxSize 2)
  const d = new MmClient(), e = new MmClient();
  await d.open(); await e.open();
  const t0 = Date.now();
  d.find('quick:100000', P[4].token, 2);
  e.find('quick:100000', P[5].token, 2);
  await d.waitFor(x => x.matched, 5000, 'S2 D matched');
  await e.waitFor(x => x.matched, 5000, 'S2 E matched');
  check('mm-flex: full table starts immediately', d.matched.code === e.matched.code && Date.now() - t0 < 2000,
    'ms=' + (Date.now() - t0));
  d.close(); e.close();

  // S3: pool isolation with explicit sizes
  const f = new MmClient(), g = new MmClient();
  await f.open(); await g.open();
  f.find('quick:50000', P[6].token, 2);
  g.find('quick:500000', P[3].token, 2);
  await sleep(3500);
  check('mm-flex: different tiers never share a table', !f.matched && !g.matched);
  f.close(); g.close();

  // S4: disconnect before start shrinks the table; survivor keeps waiting and re-tables
  const h1 = await signup('Flex H1', 51), h2 = await signup('Flex H2', 52), h3 = await signup('Flex H3', 53);
  const m1 = new MmClient(), m2 = new MmClient(), m3 = new MmClient();
  await m1.open(); await m2.open(); await m3.open();
  m1.find('wild', h1.token, 12);
  await sleep(250);
  m2.find('wild', h2.token, 12);
  await sleep(400);
  m2.close(); // leaves the forming table (2 -> 1: dissolves, m1 waits on)
  await sleep(400);
  m3.find('wild', h3.token, 12);
  await m1.waitFor(x => x.matched, 12000, 'S4 survivor matched');
  await m3.waitFor(x => x.matched, 4000, 'S4 newcomer matched');
  check('mm-flex: after a disconnect the table re-forms with the survivor + newcomer',
    m1.matched.code === m3.matched.code && m1.matched.players.length === 2 && !m2.matched,
    'players=' + (m1.matched.players || []).length);
  m1.close(); m3.close();
}

// ------------------------------------------------------------ admin dashboard + unlimited coins
async function adminCoinsTests(A) {
  console.log('--- api: admin dashboard aggregates + unlimited coins');
  let adm = null;
  const su = await req('POST', '/api/auth/signup', { phone: '01711111111', password: 'secret1', name: 'Boss Admin' });
  if (su.status === 200) adm = { token: su.body.token, profile: su.body.profile };
  else {
    const li = await req('POST', '/api/auth/login', { phone: '01711111111', password: 'secret1' });
    if (li.status === 200) adm = { token: li.body.token, profile: li.body.profile };
  }
  check('admin: bootstrap admin session available', !!adm);
  if (!adm) return;
  let r = await req('GET', '/api/admin/stats', null, adm.token);
  check('admin: stats responds for the bootstrap admin', r.status === 200, 'status=' + r.status);
  const d = r.body || {};
  check('admin: overview fields present (users/games/online/coins/7d)',
    typeof d.totalUsers === 'number' && typeof d.totalGames === 'number' && typeof d.gamesToday === 'number' &&
    typeof d.onlineNow === 'number' && typeof d.totalCoins === 'number' &&
    Array.isArray(d.last7Days) && d.last7Days.length === 7 && d.last7Days.every(x => typeof x.games === 'number'),
    JSON.stringify({ t: d.totalGames, g: d.gamesToday, o: d.onlineNow }));
  check('admin: finished games already counted (history test ran before)', d.totalGames >= 1 && d.gamesToday >= 1,
    'total=' + d.totalGames + ' today=' + d.gamesToday);
  await req('POST', '/api/presence', {}, adm.token);
  r = await req('GET', '/api/admin/stats', null, adm.token);
  check('admin: onlineNow counts a fresh presence heartbeat', r.body.onlineNow >= 1, 'online=' + r.body.onlineNow);

  const before = r.body.totalGames;
  const todayBefore = r.body.gamesToday;
  const c = new Client();
  await c.open('/ws');
  c.send({ type: 'create_bot_game', name: 'Counter', avatar: 0, botCount: 1, quick: true, bet: 50000, session: A.token, rules: {} });
  await c.waitFor(s => s.room.status === 'playing' && s.game, 8000, 'counter game started');
  const driver = autoPlay(c, () => c.latest && c.latest.room.status === 'roundEnd', 300000);
  await c.waitFor(s => s.room.status === 'roundEnd', 300000, 'counter game ends');
  await Promise.race([driver, sleep(1200)]);
  c.close();
  // v5.26.10 fixup: the poll must accept >= before+1, NOT == before+1.
  // The game-played ping lands fast (<1s after roundEnd in every
  // isolated + parallel repro, 5/5 games), but the counter is shared:
  // when a second finished game's ping lands in the same poll gap the
  // value jumps PAST before+1 (parallel repro: 8 -> 10 in one gap —
  // two games' pings — so a == check never observes 9 and fails even
  // though BOTH games were counted). The intent here is "this finished
  // game was counted", i.e. the counter moved up by at least one.
  // Window widened 6s -> 15s for the same reason (load can only delay
  // the best-effort ping, never lose it — 60s polls always saw it).
  let after = null;
  for (let i = 0; i < 30; i++) {
    const s = await req('GET', '/api/admin/stats', null, adm.token);
    if (s.body && s.body.totalGames >= before + 1) { after = s.body; break; }
    await sleep(500);
  }
  check('admin: totalGames +1 after a finished game', !!after, 'before=' + before + ' after=' + (after ? after.totalGames : '?'));
  if (after) check('admin: gamesToday +1 too', after.gamesToday >= todayBefore + 1, 'today ' + todayBefore + '->' + after.gamesToday);

  const meBefore = await req('GET', '/api/auth/me', null, A.token);
  const startCoins = meBefore.body.coins;
  r = await req('POST', '/api/admin/users/adjust-coins', { phone: A.profile.phone, amount: 1500000 }, adm.token);
  check('coins: admin adjust +1.5M is not clamped', r.status === 200 && r.body.coins === startCoins + 1500000, JSON.stringify(r.body));
  check('coins: balance grows past 1,000,000', (r.body.coins || 0) > 1000000, 'coins=' + r.body.coins);
}

// ------------------------------------------------------------ client: fmtCoins + admin render
async function coinsAdminClientTests() {
  console.log('--- client: fmtCoins boundaries + admin dashboard render');
  // The formatter is exercised verbatim: its source is lifted from the
  // shipped app.js and evaluated here (jsdom page functions are not
  // reachable from the test realm, same reason other suites drive the
  // app through the DOM only).
  const m = appJs.match(/function fmtCoins\(n\) \{[\s\S]*?\n\}/);
  check('fmt: formatter exists in app.js', !!m);
  if (m) {
    const f = new Function(m[0] + '\nreturn fmtCoins;')();
    const cases = [[0, '0'], [500, '500'], [999, '999'], [1000, '1k'], [1500, '1.5k'], [9999, '10k'], [999499, '999k'], [100000, '100k'], [1000000, '1M'], [2000000, '2M'], [2500000, '2.5M'], [1000000000, '1B']];
    const bad = cases.filter(([n, want]) => f(n) !== want).map(([n, want]) => n + '->' + f(n) + ' (want ' + want + ')');
    check('fmt: boundaries 999/1k/1.5k/10k/999k/100k/1M/2M/2.5M/1B', bad.length === 0, bad.join('; '));
  }
  // Admin dashboard through the real boot + DOM: an admin session
  // signs in, the lobby pill shows the compact balance with the exact
  // value as its tooltip, and opening the admin renders the overview.
  const stats = {
    totalUsers: 42, totalGames: 137, gamesToday: 9, onlineNow: 3, totalCoins: 2500000,
    joinedToday: 2, notifications: 5, matches: 120,
    last7Days: [0, 1, 2, 3, 4, 5, 6].map(i => ({ date: '2026-11-' + (16 + i), games: i * 2 })),
  };
  const me = { playerId: 1001, phone: '01711111111', name: 'Boss', photo: null, avatar: 0, coins: 2500000, matches: 3, wins: 1, coinsWon: 0, isAdmin: true, banned: false };
  const fetchImpl = async (url) => {
    const u = String(url);
    const data = u.includes('/api/auth/me') ? me
      : u.includes('/api/admin/stats') ? stats
      : u.includes('/api/admin/audit') ? { audit: [] }
      : u.includes('/api/admin/users') ? { users: [] }
      : u.includes('/api/admin/leaderboard') ? { entries: [] }
      : u.includes('/api/admin/rooms') ? { rooms: [] }
      : u.includes('/api/admin/history') ? { history: [] }
      : u.includes('/api/settings') ? { announcement: '', maintenance: false, aboutText: '' }
      : u.includes('/api/notifications') ? { notifications: [], unread: 0 }
      : {};
    return { ok: true, status: 200, json: async () => data };
  };
  const dom = makeBarePage({ storage: { 'uno-adda-session': 'tok-admin' }, fetchImpl });
  const w = dom.window;
  await sleep(400);
  const pill = w.document.querySelector('.coin-balance');
  check('fmt: lobby pill shows the compact balance with exact tooltip',
    !!pill && pill.textContent === '2.5M' && pill.title === '2,500,000 coins',
    pill ? pill.textContent + ' / ' + pill.title : 'no pill');
  $(dom, 'btn-admin').click();
  await sleep(400);
  check('admin-ui: overview renders 5 stat cards', w.document.querySelectorAll('.stat-card').length === 5,
    'cards=' + w.document.querySelectorAll('.stat-card').length);
  check('admin-ui: chart renders 7 bars', w.document.querySelectorAll('.chart-bar').length === 7,
    'bars=' + w.document.querySelectorAll('.chart-bar').length);
  check('admin-ui: coin circulation shown compact (2.5M)', w.document.querySelector('#admin-stats').textContent.includes('2.5M'));
  dom.window.close();
}

async function main() {
  unitTests();
  const { A } = await apiTests();
  await wsTests();
  await pacingTest();
  await rematchTest();
  await historyTest(A);
  await mmFlexTests();
  await adminCoinsTests(A);
  await jsdomTests();
  await pwaTests();
  await themeTests();
  await coinsAdminClientTests();
  console.log(failures ? `\n${failures} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
  process.exit(failures ? 1 : 0);
}
main().catch(e => { console.error('PHASE1 ERROR', e); process.exit(1); });
