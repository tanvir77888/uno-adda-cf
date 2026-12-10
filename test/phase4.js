'use strict';
/*
 * Build 4 "Modes & Experience" tests for UNO Adda:
 *   hardcore mode (friend-room flag + timer clamp, matchmaking pool
 *   with doubled stake/pot), two-decks shoe for 6+ seat rooms (and
 *   inactive below 6), AFK auto-play after two straight turn timeouts
 *   (+ manual action clears it), match replays (recorded for account
 *   players, list + owner-only detail, frames step through the round),
 *   card skins + avatar frames (unlock by stats, buy with coins,
 *   equip, snapshot visibility), table stickers (whitelist + rate
 *   limit), win emotes (winner-only, broadcast + snapshot), and the
 *   leaderboard avatar frame. jsdom: hardcore toggle, sticker strip,
 *   win-emote row, cosmetics grids, sound/voice settings persistence,
 *   replay list + viewer stepping.
 *
 * Requires the dev server started with --var UNO_TEST_BACKDATE:1 and
 * --var ADMIN_PHONE:01711111111 (run-local.sh does both).
 * Run: BASE_URL=http://127.0.0.1:8787 node test/phase4.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';
import { createRound, buildDeck } from '../src/game.js';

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
const stamp = Date.now().toString().slice(-8);
async function signup(tag, suffix, extra) {
  const phone = '017' + String(Number(stamp) + suffix).padStart(8, '0');
  const r = await req('POST', '/api/auth/signup', { phone, password: 'secret1', name: tag, ...(extra || {}) });
  if (r.status !== 200) throw new Error('signup failed for ' + tag + ': ' + JSON.stringify(r.body));
  return { phone, token: r.body.token, profile: r.body.profile };
}
async function coinsOf(token) {
  const r = await req('GET', '/api/auth/me', null, token);
  return r.body.coins;
}
async function backdate(token, patch) {
  const r = await req('POST', '/api/test/backdate', patch, token);
  if (r.status !== 200) throw new Error('backdate failed (is UNO_TEST_BACKDATE=1 set?): ' + JSON.stringify(r.body));
  return r.body;
}
async function pollUntil(fn, timeoutMs, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    last = await fn();
    if (last) return last;
    await sleep(400);
  }
  throw new Error('timeout polling: ' + label);
}

// ------------------------------------------------------------ raw WS clients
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
  async waitMsg(pred, timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const m = this.msgs.find(pred);
      if (m) return m;
      await sleep(50);
    }
    throw new Error('timeout waiting for msg: ' + label);
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

class MmClient {
  constructor() { this.msgs = []; this.matched = null; this.errors = []; }
  open() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(WS_BASE + '/ws-match');
      this.ws.on('message', (raw) => {
        const m = JSON.parse(raw);
        this.msgs.push(m);
        if (m.type === 'matched') this.matched = m;
        if (m.type === 'error') this.errors.push(m.message);
      });
      this.ws.on('open', res);
      this.ws.on('error', rej);
    });
  }
  find(pool, token, maxSize) { this.ws.send(JSON.stringify({ type: 'find_match', pool, session: token, avatar: 1, ...(maxSize ? { maxSize } : {}) })); }
  close() { try { this.ws.close(); } catch { /* gone */ } }
  async waitMatched(timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.matched) return this.matched;
      await sleep(60);
    }
    throw new Error('timeout waiting for match: ' + label + ' (errors: ' + this.errors.join('; ') + ')');
  }
}

// Standard driver: play the first legal card, draw when stuck.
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

// Passive driver: draws every turn so the opponent goes out and wins.
async function autoPlayPassive(client, shouldStop, deadlineMs) {
  let actedKey = '';
  const end = Date.now() + deadlineMs;
  while (Date.now() < end && !shouldStop()) {
    const s = client.latest;
    if (s && s.game && s.room.status === 'playing') {
      const g = s.game;
      const key = s.seats.map(x => x.cardCount).join(',') + '|' + s.seats.findIndex(x => x.isCurrent) + '|' + g.phase + '|' + (g.drewCardId || '') + '|' + g.pendingDraw;
      if (g.youMustPickColor) {
        if (actedKey !== key) { actedKey = key; client.send({ type: 'pick_color', color: 'blue' }); }
      } else if (g.isYourTurn && actedKey !== key) {
        actedKey = key;
        if (g.yourHand.length > 30 && g.legalCardIds && g.legalCardIds.length) {
          const cardId = g.legalCardIds[0];
          const card = g.yourHand.find(c => c.id === cardId);
          const m = { type: 'play_card', cardId, callUno: false };
          if (card && card.color === 'wild') m.chosenColor = 'blue';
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

// Host a friend room (optionally with an account session), seat one
// guest, start the round. Returns { host, guest, code }.
async function friendRoom(hostUser, guestUser, rules, mode) {
  const host = new Client(); await host.open('/ws');
  host.send({ type: 'create_room', name: hostUser ? hostUser.profile.name : 'Host', avatar: 0, mode: mode || 'classic', maxSeats: 2, session: hostUser ? hostUser.token : undefined, rules: rules || {} });
  const hs = await host.waitFor(s => s.room.status === 'waiting' && s.room.hostSeatId === s.you.seatId, 8000, 'host room created');
  const code = hs.room.code;
  const guest = new Client(); await guest.open('/ws/' + code);
  guest.send({ type: 'join_room', code, name: guestUser ? guestUser.profile.name : 'Guest', avatar: 1, session: guestUser ? guestUser.token : undefined });
  await guest.waitFor(s => s.room.status === 'waiting' && s.seats.length === 2, 8000, 'guest seated');
  guest.send({ type: 'set_ready', ready: true });
  await sleep(150);
  host.send({ type: 'start_game' });
  await host.waitFor(s => s.room.status === 'playing', 8000, 'host sees playing');
  await guest.waitFor(s => s.room.status === 'playing', 8000, 'guest sees playing');
  return { host, guest, code };
}

// ------------------------------------------------------------ 1. engine: two decks
function engineTests() {
  console.log('--- engine: two-deck shoe');
  const ids = ['a', 'b', 'c', 'd'];
  const one = createRound(ids, {});
  const total1 = one.deck.length + one.discard.length + Object.values(one.hands).reduce((n, h) => n + h.length, 0);
  check('engine: default round is a single 118-card deck (recipe mix)', total1 === 118, 'total ' + total1);
  const two = createRound(ids, { decks: 2 });
  const total2 = two.deck.length + two.discard.length + Object.values(two.hands).reduce((n, h) => n + h.length, 0);
  check('engine: decks:2 round is a 236-card shoe', total2 === 236, 'total ' + total2);
  const allIds = new Set([...two.deck, ...two.discard, ...Object.values(two.hands).flat()].map(c => c.id));
  check('engine: every card id unique across both decks', allIds.size === 236, 'unique ' + allIds.size);
  check('engine: buildDeck is the recipe mix (118)', buildDeck().length === 118);
}

// ------------------------------------------------------------ 2. cosmetics API + leaderboard frame
async function cosmeticsTests() {
  console.log('--- api: card skins + avatar frames');
  const U = await signup('Cosmo Carla', 11);
  check('cosmetics: fresh account starts with 1,000,000 coins', (await coinsOf(U.token)) === 1000000);

  const cat = await req('GET', '/api/profile/cosmetics', null, U.token);
  check('cosmetics: catalogue lists 5 skins + 7 frames (incl. none)',
    cat.status === 200 && cat.body.skins.length === 5 && cat.body.frames.length === 7,
    JSON.stringify(cat.body && { s: cat.body.skins && cat.body.skins.length, f: cat.body.frames && cat.body.frames.length }));
  const neon = cat.body.skins.find(s => s.key === 'neon');
  check('cosmetics: neon starts locked with a 300-coin price', neon && !neon.unlocked && neon.price === 300);

  const locked = await req('POST', '/api/profile/customize', { cardSkin: 'neon' }, U.token);
  check('cosmetics: equipping a locked skin is refused (400)', locked.status === 400, 'status ' + locked.status);

  const buy = await req('POST', '/api/profile/cosmetics/buy', { kind: 'skin', key: 'neon' }, U.token);
  check('cosmetics: buying neon succeeds and debits 300 (from the 1,000,000 start)', buy.status === 200 && buy.body.coins === 999700, JSON.stringify(buy.body));
  const rebuy = await req('POST', '/api/profile/cosmetics/buy', { kind: 'skin', key: 'neon' }, U.token);
  check('cosmetics: re-buying an owned skin is refused (400)', rebuy.status === 400);
  const buyFrame = await req('POST', '/api/profile/cosmetics/buy', { kind: 'frame', key: 'bronze' }, U.token);
  check('cosmetics: frames are earned, never sold (400)', buyFrame.status === 400);

  const equip = await req('POST', '/api/profile/customize', { cardSkin: 'neon' }, U.token);
  check('cosmetics: owned skin equips', equip.status === 200 && equip.body.profile.cardSkin === 'neon');

  const frameLocked = await req('POST', '/api/profile/customize', { avatarFrame: 'bronze' }, U.token);
  check('cosmetics: bronze frame locked at 0 wins (400)', frameLocked.status === 400);
  await backdate(U.token, { wins: 10 });
  const frameOk = await req('POST', '/api/profile/customize', { avatarFrame: 'bronze' }, U.token);
  check('cosmetics: bronze frame unlocks at 10 wins', frameOk.status === 200 && frameOk.body.profile.avatarFrame === 'bronze');

  await backdate(U.token, { wins: 150 });
  const cat2 = await req('GET', '/api/profile/cosmetics', null, U.token);
  const gold = cat2.body.skins.find(s => s.key === 'gold');
  check('cosmetics: gold skin unlocks by stats at 150 wins (no purchase)', !!gold && gold.unlocked && !gold.owned);
  check('cosmetics: 150 wins also makes the account VIP (vip frame unlocked)',
    !!cat2.body.frames.find(f => f.key === 'vip' && f.unlocked));

  // The equipped look rides into a room snapshot for opponents.
  const V = await signup('Cosmo Viewer', 12);
  const { host, guest } = await friendRoom(U, V, {});
  const seen = guest.latest.seats.find(s => !s.isYou);
  check('cosmetics: opponent snapshot carries my skin + frame',
    seen.cardSkin === 'neon' && seen.avatarFrame === 'bronze', JSON.stringify({ skin: seen.cardSkin, frame: seen.avatarFrame }));
  const mine = host.latest.seats.find(s => s.isYou);
  check('cosmetics: my own seat carries them too', mine.cardSkin === 'neon' && mine.avatarFrame === 'bronze');
  host.close(); guest.close();

  // Leaderboard frame round-trip.
  // v5.26.3 (heartbeat B5): name-only posts record a zero-counter row
  // that boardList() hides — stage via a signed-up user (suffix 13;
  // 11 and 12 are used above) and send playerId on both posts.
  const F = await signup('Framey Fred', 13);
  const post = await req('POST', '/api/leaderboard', { playerId: F.profile.playerId, name: 'Framey Fred', avatar: 1, wins: 3, coinsWon: 40, frame: 'gold' });
  check('leaderboard: frame accepted on POST', post.status === 200);
  const board = await req('GET', '/api/leaderboard');
  const row = (board.body.entries || []).find(e => e.name === 'Framey Fred');
  check('leaderboard: GET returns the frame', !!row && row.frame === 'gold', JSON.stringify(row));
  const bad = await req('POST', '/api/leaderboard', { playerId: F.profile.playerId, name: 'Framey Fred', avatar: 1, wins: 4, coinsWon: 41, frame: 'platinum' });
  check('leaderboard: invalid frame rejected to null', bad.status === 200);
  const board2 = await req('GET', '/api/leaderboard');
  const row2 = (board2.body.entries || []).find(e => e.name === 'Framey Fred');
  check('leaderboard: stored frame survives an invalid repost (COALESCE)', !!row2 && row2.frame === 'gold');
  return U;
}

// ------------------------------------------------------------ 3. hardcore friend room
async function hardcoreRoomTests() {
  console.log('--- ws: hardcore friend room');
  const { host, guest } = await friendRoom(null, null, { hardcore: true, timerSec: 60 });
  check('hardcore room: snapshot rules carry the flag', host.latest.room.rules.hardcore === true);
  check('hardcore room: timer clamped to <= 30s', host.latest.room.rules.timerSec === 30, 'timerSec ' + host.latest.room.rules.timerSec);
  check('hardcore room: guest sees the flag too', guest.latest.room.rules.hardcore === true);
  host.close(); guest.close();
}

// ------------------------------------------------------------ 4. two-decks rooms
async function twoDeckTests() {
  console.log('--- ws: two-decks shoe activation');
  // 6 seats: the double shoe is active.
  const host = new Client(); await host.open('/ws');
  host.send({ type: 'create_room', name: 'Big Host', avatar: 0, mode: 'classic', maxSeats: 6, rules: { twoDecks: true } });
  const hs = await host.waitFor(s => s.room.status === 'waiting' && s.room.hostSeatId === s.you.seatId, 8000, 'big room created');
  const code = hs.room.code;
  const guests = [];
  for (let i = 0; i < 5; i++) {
    const g = new Client(); await g.open('/ws/' + code);
    g.send({ type: 'join_room', code, name: 'Guest ' + i, avatar: i % 6 });
    guests.push(g);
  }
  await host.waitFor(s => s.seats.length === 6, 8000, 'six seats filled');
  guests.forEach(g => g.send({ type: 'set_ready', ready: true }));
  await sleep(200);
  host.send({ type: 'start_game' });
  const playing = await host.waitFor(s => s.room.status === 'playing', 8000, 'big room playing');
  check('two-decks: room reports decks=2 at 6 seats', playing.room.decks === 2, 'decks ' + playing.room.decks);
  // An opening Draw Two flip moves 2 more cards into seat 0's hand.
  const bigFlip = playing.game.topCard && playing.game.topCard.kind === 'draw2' ? 2 : 0;
  check('two-decks: draw pile is 236 - 60 dealt - 1 flip (- 2 on a Draw Two flip)',
    playing.game.drawPileCount === 175 - bigFlip, 'pile ' + playing.game.drawPileCount);
  host.close(); guests.forEach(g => g.close());

  // 4 seats with the option on: single deck, unchanged game.
  const small = await friendRoom(null, null, { twoDecks: true });
  check('two-decks: below 6 seats the option stays inactive (decks=1)', small.host.latest.room.decks === 1);
  const smallFlip = small.host.latest.game.topCard && small.host.latest.game.topCard.kind === 'draw2' ? 2 : 0;
  check('two-decks: small room pile is 118 - 20 - 1 (- 2 on a Draw Two flip)',
    small.host.latest.game.drawPileCount === 97 - smallFlip, 'pile ' + small.host.latest.game.drawPileCount);
  small.host.close(); small.guest.close();
}

// ------------------------------------------------------------ 5. stickers + win emote
async function stickerAndEmoteTests() {
  console.log('--- ws: stickers + win emote');
  const H = await signup('Sticker Host', 21);
  const G = await signup('Sticker Guest', 22);
  const { host, guest } = await friendRoom(H, G, {});

  host.send({ type: 'sticker', sticker: '🔥' });
  const got = await guest.waitMsg(m => m.type === 'sticker' && m.sticker === '🔥', 5000, 'peer receives sticker');
  check('stickers: whitelisted sticker broadcasts to the room', !!got && !!got.seatId);

  const before = guest.msgs.filter(m => m.type === 'sticker').length;
  host.send({ type: 'sticker', sticker: '🚀' }); // not in the whitelist
  await sleep(600);
  check('stickers: non-whitelisted sticker is dropped', guest.msgs.filter(m => m.type === 'sticker').length === before);

  // Rate limit: 3 rapid sends -> exactly 1 more broadcast. Wait out
  // the 800ms window from the last accepted sticker first.
  await sleep(900);
  host.send({ type: 'sticker', sticker: '😂' });
  host.send({ type: 'sticker', sticker: '😂' });
  host.send({ type: 'sticker', sticker: '😂' });
  await sleep(700);
  const laughs = guest.msgs.filter(m => m.type === 'sticker' && m.sticker === '😂').length;
  check('stickers: rate limit lets one of three rapid sends through', laughs === 1, 'got ' + laughs);

  // Play the round out: host active, guest passive -> host wins.
  // (Round end is room.status === 'roundEnd'; the engine phase is
  // 'finished' by then.)
  const ended = () => host.latest && host.latest.room.status === 'roundEnd';
  await Promise.all([
    autoPlay(host, ended, 180000),
    autoPlayPassive(guest, ended, 180000),
  ]);
  check('stickers/emote game: round reached roundEnd', ended());
  if (!ended()) { host.close(); guest.close(); return; }
  const winnerSeat = host.latest.lastRound && host.latest.lastRound.winnerSeatId;
  const winner = host.latest.seats.find(s => s.id === winnerSeat);
  check('stickers/emote game: the active driver won', !!winner && winner.isYou === true);

  // Loser's emote attempt is ignored.
  guest.send({ type: 'win_emote', emote: '😭' });
  await sleep(600);
  check('win emote: a non-winner cannot set the room emote',
    !host.msgs.some(m => m.type === 'win_emote') && !host.latest.winEmote);

  host.send({ type: 'win_emote', emote: '👑' });
  const em = await guest.waitMsg(m => m.type === 'win_emote' && m.emote === '👑', 5000, 'win emote broadcast');
  check('win emote: winner pick broadcasts to the room', !!em);
  await host.waitFor(s => s.winEmote && s.winEmote.emote === '👑', 5000, 'snapshot carries winEmote');
  check('win emote: snapshot carries the pick for late renders', host.latest.winEmote.emote === '👑');
  host.close(); guest.close();
}

// ------------------------------------------------------------ 6. AFK auto-play
async function afkTests() {
  console.log('--- ws: AFK auto-play after two timeouts');
  const { host, guest } = await friendRoom(null, null, { timerSec: 15 });
  // Nobody acts. Two consecutive expiries on the same seat mark it
  // AFK; with both seats idle the marks land within ~50s.
  const t0 = Date.now();
  const marked = await pollUntil(() => {
    const s = host.latest;
    if (!s || !s.seats) return null;
    const afkSeat = s.seats.find(x => x.afk);
    return afkSeat ? { state: s, seat: afkSeat } : null;
  }, 70000, 'a seat is marked AFK');
  check('afk: a seat is marked AFK after repeated timeouts', !!marked, 'after ' + Math.round((Date.now() - t0) / 1000) + 's');

  // The AFK seat now plays on its own: watch its turn resolve fast.
  const afkClient = marked.seat.isYou ? host : guest;
  const otherClient = marked.seat.isYou ? guest : host;
  const fast = await pollUntil(() => {
    const s = afkClient.latest;
    if (!s || !s.game) return null;
    const seat = s.seats.find(x => x.id === marked.seat.id);
    return seat && seat.afk ? s : null;
  }, 5000, 'afk seat snapshot');
  check('afk: flag visible from the AFK player\'s own client too', !!fast);

  // Manual play clears the flag: drive the AFK client by hand until
  // its snapshot shows afk gone (the server auto-play may win a race
  // on one turn; the next manual action still clears it).
  const cleared = () => {
    const s = afkClient.latest;
    if (!s) return false;
    const seat = s.seats.find(x => x.id === marked.seat.id);
    return !!seat && !seat.afk;
  };
  await autoPlay(afkClient, cleared, 45000);
  check('afk: acting manually clears the AFK flag', cleared());
  host.close(); guest.close();
  void otherClient;
}

// ------------------------------------------------------------ 7. match replays
async function replayTests() {
  console.log('--- api/ws: match replay recording');
  const H = await signup('Replay Host', 31);
  const G = await signup('Replay Guest', 32);
  const { host, guest } = await friendRoom(H, G, {});
  const ended = () => host.latest && host.latest.room.status === 'roundEnd';
  await Promise.all([
    autoPlay(host, ended, 180000),
    autoPlayPassive(guest, ended, 180000),
  ]);
  check('replay game: round reached roundEnd', ended());
  host.close(); guest.close();

  const list = await pollUntil(async () => {
    const r = await req('GET', '/api/replays', null, H.token);
    return r.status === 200 && r.body.replays && r.body.replays.length >= 1 ? r.body : null;
  }, 15000, 'replay appears in the list');
  const entry = list.replays[0];
  check('replay: finished friend round is recorded', !!entry, JSON.stringify(entry));
  check('replay: list summary has players + winner + a frame COUNT (not the payload)',
    !!entry && Array.isArray(entry.players) && entry.players.length === 2 && !!entry.winnerName && typeof entry.frames === 'number');
  check('replay: mode recorded as friends', entry.mode === 'friends', 'mode ' + entry.mode);

  const detail = await req('GET', '/api/replays/' + entry.id, null, H.token);
  check('replay: owner can fetch the full replay', detail.status === 200 && !!detail.body.replay);
  const frames = detail.body.replay.frames || [];
  check('replay: frames step through the round (>= 5)', frames.length >= 5, 'frames ' + frames.length);
  const f0 = frames[0];
  check('replay: first frame holds both full hands + a top card',
    !!f0 && Object.keys(f0.hands).length === 2 && Object.values(f0.hands).every(h => h.length >= 5) && !!f0.top);
  check('replay: frames carry the turn seat', frames.every(f => typeof f.turn === 'string'));

  const stranger = await signup('Replay Stranger', 33);
  const denied = await req('GET', '/api/replays/' + entry.id, null, stranger.token);
  check('replay: another account cannot fetch it (404)', denied.status === 404, 'status ' + denied.status);
  const guestList = await req('GET', '/api/replays', null, G.token);
  check('replay: the opponent has their own copy', guestList.status === 200 && guestList.body.replays.length >= 1);
  return H;
}

// ------------------------------------------------------------ 8. hardcore matchmaking
async function hardcoreMmTests() {
  console.log('--- matchmaking: hardcore pool');
  const A = await signup('Hardcore A', 41);
  const B = await signup('Hardcore B', 42);
  const mmA = new MmClient(); await mmA.open();
  const mmB = new MmClient(); await mmB.open();
  mmA.find('hardcore:50000', A.token);
  await sleep(150);
  mmB.find('hardcore:50000', B.token);
  const mA = await mmA.waitMatched(10000, 'A matched hardcore');
  const mB = await mmB.waitMatched(10000, 'B matched hardcore');
  check('hardcore mm: both players matched into one room', mA.code === mB.code);
  check('hardcore mm: matched payload flags hardcore + doubled pot (2 x 100000)',
    mA.hardcore === true && mA.pot === 200000, JSON.stringify({ hardcore: mA.hardcore, pot: mA.pot }));

  const roomA = new Client(); await roomA.open('/ws/' + mA.code);
  roomA.send({ type: 'join_room', code: mA.code, ticket: mA.ticket, session: A.token, avatar: 1 });
  const roomB = new Client(); await roomB.open('/ws/' + mA.code);
  roomB.send({ type: 'join_room', code: mA.code, ticket: mB.ticket, session: B.token, avatar: 2 });
  const playing = await roomA.waitFor(s => s.room.status === 'playing', 10000, 'hardcore table playing');
  check('hardcore mm: room liveKind is hardcore', playing.room.liveKind === 'hardcore', 'liveKind ' + playing.room.liveKind);
  check('hardcore mm: room bet is the doubled stake (50000 x 2)', playing.room.bet === 100000, 'bet ' + playing.room.bet);
  check('hardcore mm: rules flag on + 15s timer',
    playing.room.rules.hardcore === true && playing.room.rules.timerSec === 15,
    JSON.stringify(playing.room.rules));
  roomA.close(); roomB.close(); mmA.close(); mmB.close();
}

// ------------------------------------------------------------ 9. jsdom client surfaces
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
async function waitDom(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(120); }
  throw new Error('timeout waiting (dom): ' + label);
}

async function jsdomTests(cosmoUser, replayUser) {
  console.log('--- jsdom: Build 4 client surfaces');
  const { dom, store } = makePage(cosmoUser.token);
  // #view-home is visible in the static HTML, so the restore signal
  // is the account-painted chip ID, not the view.
  await waitDom(() => /ID: \d+/.test($(dom, 'profile-chip-id').textContent), 10000, 'session restored (chip ID painted)');
  check('jsdom: __unoBuild4 test surface exists', !!dom.window.__unoBuild4);
  check('jsdom: Quick screen has the hardcore toggle', !!$(dom, 'in-hardcore'));
  check('jsdom: sticker strip renders 8 stickers', dom.window.document.querySelectorAll('.sticker-btn').length === 8);
  check('jsdom: win-emote row renders 8 emotes', dom.window.document.querySelectorAll('.win-emote-btn').length === 8);
  check('jsdom: replay modal exists', !!$(dom, 'replay-modal'));

  // Profile: cosmetics grids + sound settings.
  $(dom, 'profile-chip').click();
  await waitDom(() => !$(dom, 'profile-modal').classList.contains('hidden'), 5000, 'profile modal opens');
  await waitDom(() => $(dom, 'skin-grid').querySelector('[data-key="gold"]'), 8000, 'skin grid renders');
  check('jsdom: skin grid renders the catalogue', !!$(dom, 'skin-grid').querySelector('[data-key="neon"]'));
  check('jsdom: equipped skin is marked', !!$(dom, 'skin-grid').querySelector('[data-key="neon"].equipped'));
  check('jsdom: frame grid renders with bronze equipped', !!$(dom, 'frame-grid').querySelector('[data-key="bronze"].equipped'));

  const packSel = $(dom, 'set-sound-pack');
  packSel.value = 'arcade';
  packSel.dispatchEvent(new dom.window.Event('change'));
  check('jsdom: sound pack select applies + persists',
    dom.window.__unoBuild4.getSoundPack() === 'arcade' && store.get('uno-adda-sfx-pack') === 'arcade');
  const langSel = $(dom, 'set-ann-lang');
  langSel.value = 'en';
  langSel.dispatchEvent(new dom.window.Event('change'));
  check('jsdom: announcer language switches the line set',
    dom.window.__unoBuild4.getAnnouncer().lang === 'en' && dom.window.__unoBuild4.annL('reversed') === 'Direction reversed!');
  const styleSel = $(dom, 'set-announcer');
  styleSel.value = 'excited';
  styleSel.dispatchEvent(new dom.window.Event('change'));
  check('jsdom: announcer style persists', dom.window.__unoBuild4.getAnnouncer().style === 'excited' && store.get('uno-adda-ann-style') === 'excited');
  dom.window.close();

  // Replay list + viewer for the player who finished a recorded round.
  const rp = makePage(replayUser.token);
  await waitDom(() => /ID: \d+/.test($(rp.dom, 'profile-chip-id').textContent), 10000, 'replay user session restored');
  $(rp.dom, 'profile-chip').click();
  await waitDom(() => $(rp.dom, 'profile-replays').querySelector('[data-replay]'), 10000, 'replay list renders');
  check('jsdom: profile lists the recorded replay with a Watch button', true);
  $(rp.dom, 'profile-replays').querySelector('[data-replay]').click();
  await waitDom(() => !$(rp.dom, 'replay-modal').classList.contains('hidden'), 8000, 'replay viewer opens');
  const step1 = await waitDom(() => $(rp.dom, 'replay-step').textContent.startsWith('Step 1 /'), 8000, 'viewer paints frame 1');
  check('jsdom: viewer starts at step 1', !!step1, $(rp.dom, 'replay-step').textContent);
  $(rp.dom, 'btn-replay-next').click();
  check('jsdom: next steps the viewer forward', $(rp.dom, 'replay-step').textContent.startsWith('Step 2 /'), $(rp.dom, 'replay-step').textContent);
  check('jsdom: viewer stage shows hands face-up', rp.dom.window.document.querySelectorAll('.replay-seat').length === 2);
  check('jsdom: viewer renders the classic card faces (oval + corner indices)',
    !!rp.dom.window.document.querySelector('#replay-stage .card .oval') &&
    !!rp.dom.window.document.querySelector('#replay-stage .card .corner.tl'));
  rp.dom.window.close();
}

// ------------------------------------------------------------ main
async function main() {
  engineTests();
  const cosmo = await cosmeticsTests();
  await hardcoreRoomTests();
  await twoDeckTests();
  await stickerAndEmoteTests();
  await afkTests();
  const replayUser = await replayTests();
  await hardcoreMmTests();
  await jsdomTests(cosmo, replayUser);
  console.log(failures === 0 ? 'PHASE4: ALL PASS' : 'PHASE4: ' + failures + ' FAILURES');
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error('PHASE4 ERROR', e); process.exit(1); });
