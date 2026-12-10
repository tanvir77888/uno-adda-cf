'use strict';
/*
 * Fix package tests (2026-11-22) for UNO Adda:
 *   Fix 1 — GET /api/players/:id public profile (shape + privacy: no
 *     phone), /api/players/lookup, relation field; jsdom: board row
 *     click opens the player modal.
 *   Fix 2 — leaderboard unification: ranked win moves all-time AND
 *     weekly by exactly 1 (seed path), bot deltas move all-time only,
 *     deltas are idempotent per game id and clamped, legacy total
 *     posts map onto bot counters, weekly <= all-time always.
 *   Fix 3 — room join is case-insensitive end to end; jsdom: status
 *     text auto-clears (~6s) and clears on navigation; joinRoomWith
 *     normalizes the code.
 *   Fix 6 — cosmetics endpoint healthy for fresh + played accounts
 *     (buy/equip round-trip); jsdom: a hanging cosmetics fetch paints
 *     a retry button (~8s) instead of eternal "Loading…", retry
 *     recovers; build handshake flags a stale client exactly once.
 *   Fix 7 — jsdom: the Friends create form renders the Hardcore
 *     checkbox, and checking it creates a room whose lobby announces
 *     Hardcore (rules.hardcore over the real socket).
 *   Hotfix — read-time board seed: a legacy name-keyed row seeds from
 *     the CURRENT week's weekly_stats on the first board READ (no
 *     waiting for the player's next match), adopts its playerId, is
 *     idempotent across reads, preserves totals above weekly, leaves
 *     rows with no weekly match untouched, and a later real
 *     server-result does not re-seed. Weekly rows are staged via the
 *     test-only backdate hook (UNO_TEST_BACKDATE=1).
 *
 * Run: BASE_URL=http://127.0.0.1:8787 node test/phasefix.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';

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
async function meOf(token) {
  const r = await req('GET', '/api/auth/me', null, token);
  return r.body;
}
async function befriend(a, b) {
  const r1 = await req('POST', '/api/friends/request', { playerId: b.profile.playerId }, a.token);
  if (r1.status !== 200) throw new Error('friend request failed: ' + JSON.stringify(r1.body));
  const r2 = await req('POST', '/api/friends/accept', { playerId: a.profile.playerId }, b.token);
  if (r2.status !== 200) throw new Error('friend accept failed: ' + JSON.stringify(r2.body));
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
async function boardMe(playerId) {
  const r = await req('GET', '/api/leaderboard?me=' + playerId);
  return r.body;
}
async function weeklyRow(playerId, token) {
  const r = await req('GET', '/api/weekly-top', null, token);
  return ((r.body && r.body.byWins) || []).find(e => e.playerId === playerId) || null;
}
async function backdate(token, patch) {
  const r = await req('POST', '/api/test/backdate', patch, token);
  if (r.status !== 200) throw new Error('backdate failed (is UNO_TEST_BACKDATE=1 set?): ' + JSON.stringify(r.body));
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

// Passive driver copied from phase3 (sheds only above 30 cards so the
// active player's win stays guaranteed and the round cannot deadlock).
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

async function matchedPair(pool, A, B) {
  const mmA = new MmClient(); await mmA.open();
  const mmB = new MmClient(); await mmB.open();
  mmA.find(pool, A.token);
  await sleep(150);
  mmB.find(pool, B.token);
  const mA = await mmA.waitMatched(8000, 'A matched in ' + pool);
  const mB = await mmB.waitMatched(8000, 'B matched in ' + pool);
  if (mA.code !== mB.code) throw new Error('matched into different rooms: ' + mA.code + ' vs ' + mB.code);
  const code = mA.code;
  const roomA = new Client(); await roomA.open('/ws/' + code);
  roomA.send({ type: 'join_room', code, ticket: mA.ticket, session: A.token, avatar: 1 });
  const roomB = new Client(); await roomB.open('/ws/' + code);
  roomB.send({ type: 'join_room', code, ticket: mB.ticket, session: B.token, avatar: 2 });
  await roomA.waitFor(s => s.room.status === 'playing', 8000, 'A sees playing');
  await roomB.waitFor(s => s.room.status === 'playing', 8000, 'B sees playing');
  mmA.close(); mmB.close();
  return { code, roomA, roomB };
}

async function playLiveRound(pool, A, B, driverB) {
  const { code, roomA, roomB } = await matchedPair(pool, A, B);
  const stop = () => roomA.latest && roomA.latest.room.status === 'roundEnd';
  const dA = autoPlay(roomA, stop, 240000);
  const dB = (driverB || autoPlay)(roomB, stop, 240000);
  const final = await roomA.waitFor(s => s.room.status === 'roundEnd', 240000, 'live round ends (' + pool + ')');
  await Promise.race([Promise.all([dA, dB]), sleep(1000)]);
  const winnerSeat = final.lastRound && final.lastRound.winnerSeatId;
  const winnerIsA = final.seats.some(s => s.isYou && s.id === winnerSeat);
  roomA.close(); roomB.close();
  return { code, winner: winnerIsA ? A : B, loser: winnerIsA ? B : A, finalA: final };
}

// ================================================================ Fix 1: profile API
async function profileApiTests() {
  console.log('--- api: public player profiles (Fix 1)');
  const A = await signup('Fix Ayesha', 31);
  const B = await signup('Fix Bilal', 32);
  await req('POST', '/api/profile/customize', { bio: 'card shark', district: 'Sylhet', nameColor: 'gold' }, B.token);
  // v5.22: /api/stats/match is read-only, so the profile fixture is
  // seeded through the test-only backdate hook (gated by
  // UNO_TEST_BACKDATE in run-local.sh) — 4 matches, 3 wins, 120
  // coinsWon, exactly as the old client-reported posts produced.
  const seed = await req('POST', '/api/test/backdate', { wins: 3, matches: 4, coinsWon: 120 }, B.token);
  check('players: test seed sets B stats', seed.status === 200, 'status=' + seed.status);
  const pub = await req('GET', '/api/players/' + B.profile.playerId, null, A.token);
  check('players: profile returns 200', pub.status === 200, 'status=' + pub.status);
  const p = pub.body || {};
  check('players: shape carries the public card fields',
    p.playerId === B.profile.playerId && p.name === 'Fix Bilal' && p.bio === 'card shark' &&
    p.district === 'Sylhet' && p.nameColor === 'gold' && p.matches === 4 && p.wins === 3 &&
    p.winRate === 75 && p.coinsWon === 120 && p.elo === 1000 && p.tier === 'bronze' &&
    typeof p.winStreak === 'number' && typeof p.bestWinStreak === 'number' &&
    p.achievementsTotal === 12 && typeof p.achievements === 'number' && p.clan === null,
    JSON.stringify(p).slice(0, 200));
  check('players: PRIVACY — no phone, no balance, no session fields',
    !('phone' in p) && !('coins' in p) && !('token' in p) && !('salt' in p) && !('passHash' in p),
    Object.keys(p).join(','));
  check('players: relation is none before friendship', p.relation === 'none', 'relation=' + p.relation);

  const anon = await req('GET', '/api/players/' + B.profile.playerId);
  check('players: public without a token, relation omitted', anon.status === 200 && !('relation' in (anon.body || {})));

  const self = await req('GET', '/api/players/' + A.profile.playerId, null, A.token);
  check('players: relation self on your own card', self.body && self.body.relation === 'self');

  await befriend(A, B);
  const after = await req('GET', '/api/players/' + B.profile.playerId, null, A.token);
  check('players: relation friends after befriending', after.body && after.body.relation === 'friends', 'relation=' + (after.body && after.body.relation));

  const look = await req('GET', '/api/players/lookup?name=' + encodeURIComponent('fix bilal'));
  check('players: lookup resolves an exact name (case-insensitive)', look.status === 200 && look.body.playerId === B.profile.playerId, JSON.stringify(look.body));
  const look404 = await req('GET', '/api/players/lookup?name=' + encodeURIComponent('No Such Player XYZ'));
  check('players: lookup 404s for an unknown name', look404.status === 404);
  const missing = await req('GET', '/api/players/999999');
  check('players: unknown id 404s', missing.status === 404);
  return { A, B };
}

// ================================================================ Fix 2: bot deltas + legacy
async function boardDeltaTests() {
  console.log('--- api: board bot deltas + legacy mapping (Fix 2)');
  const C1 = await signup('Delta One', 41);
  const C2 = await signup('Delta Two', 42);
  const C3 = await signup('Delta Three', 43);
  const post = (body) => req('POST', '/api/leaderboard', body);

  let r = await post({ playerId: C1.profile.playerId, name: 'Delta One', botDelta: { wins: 1, coins: 0 }, gameId: 'fix-g1' });
  check('board: delta post accepted', r.status === 200 && r.body.ok === true, JSON.stringify(r.body));
  let me = await boardMe(C1.profile.playerId);
  check('board: delta lands in all-time', !!me.me && me.me.wins === 1, JSON.stringify(me.me));

  r = await post({ playerId: C1.profile.playerId, name: 'Delta One', botDelta: { wins: 1, coins: 0 }, gameId: 'fix-g1' });
  me = await boardMe(C1.profile.playerId);
  check('board: same game id never double-counts', r.body.duplicate === true && !!me.me && me.me.wins === 1,
    'dup=' + r.body.duplicate + ' wins=' + (me.me && me.me.wins));

  await post({ playerId: C1.profile.playerId, name: 'Delta One', botDelta: { wins: 5, coins: 0 }, gameId: 'fix-g2' });
  me = await boardMe(C1.profile.playerId);
  check('board: one post can add at most one win (clamp)', !!me.me && me.me.wins === 2, 'wins=' + (me.me && me.me.wins));

  // Legacy cumulative totals (old cached clients) map onto bot counters.
  // v5.26.3 (heartbeat B5 + per-call caps): legacy posts need playerId
  // (name-only posts record a hidden zero row) and each post adds at
  // most +1 win — so the climb 2 -> 10 takes 8 incremental posts with
  // distinct totals (the legacy marker is per posted totals).
  for (let w = 3; w <= 10; w++) await post({ playerId: C1.profile.playerId, name: 'Delta One', avatar: 1, wins: w, coinsWon: 300 });
  me = await boardMe(C1.profile.playerId);
  check('board: legacy totals raise the row to the posted totals', !!me.me && me.me.wins === 10 && me.me.coinsWon === 300, JSON.stringify(me.me));
  await post({ playerId: C1.profile.playerId, name: 'Delta One', avatar: 1, wins: 4, coinsWon: 100 });
  me = await boardMe(C1.profile.playerId);
  check('board: a lower legacy repost never drags the row down', !!me.me && me.me.wins === 10 && me.me.coinsWon === 300, JSON.stringify(me.me));

  // Identity refresh updates display fields without touching counters.
  await post({ playerId: C1.profile.playerId, name: 'Delta One', frame: 'gold', nameColor: 'violet', title: 'card_master' });
  const list = await req('GET', '/api/leaderboard');
  const row = (list.body.entries || []).find(e => e.playerId === C1.profile.playerId);
  check('board: identity refresh paints frame/color/title, counters untouched',
    !!row && row.frame === 'gold' && row.nameColor === 'violet' && row.title === 'card_master' && row.wins === 10,
    JSON.stringify(row || null));

  // Two more legacy rows so the podium (top 3) is deterministic later.
  // v5.26.3: playerId required (see above); single posts suffice —
  // wins cap to 1, coins land in full, order by coins 300>200>100 holds.
  await post({ playerId: C2.profile.playerId, name: 'Delta Two', avatar: 2, wins: 5, coinsWon: 200 });
  await post({ playerId: C3.profile.playerId, name: 'Delta Three', avatar: 3, wins: 3, coinsWon: 100 });
  const top = await req('GET', '/api/leaderboard');
  const ents = top.body.entries || [];
  const idxOf = (n) => ents.findIndex(e => e.name === n);
  check('board: entries come back ordered by coins (desc) overall',
    ents.length >= 3 && ents.every((e, i) => i === 0 || ents[i - 1].coinsWon >= e.coinsWon),
    ents.slice(0, 3).map(e => e.name + ':' + e.coinsWon).join('|'));
  check('board: delta rows keep relative order and carry playerIds',
    idxOf('Delta One') !== -1 && idxOf('Delta One') < idxOf('Delta Two') && idxOf('Delta Two') < idxOf('Delta Three') &&
    ents[idxOf('Delta One')].playerId === C1.profile.playerId,
    ents.slice(0, 5).map(e => e.name).join('|'));
  return { C1, C2, C3 };
}

// ================================================================ Fix 2: ranked invariant + seed
async function rankedBoardTest() {
  console.log('--- ranked: all-time vs weekly unification (Fix 2)');
  const D = await signup('Seed Dina', 51);
  const E = await signup('Seed Emon', 52);
  const { winner, loser } = await playLiveRound('ranked', D, E, autoPlayPassive);

  const wBoard = await pollUntil(async () => {
    const b = await boardMe(winner.profile.playerId);
    return b.me && b.me.wins >= 1 ? b.me : null;
  }, 20000, 'winner appears on the all-time board');
  check('fix2: ranked win lands in all-time via the server path', wBoard.wins === 1, 'wins=' + wBoard.wins);
  const wk = await weeklyRow(winner.profile.playerId, winner.token);
  check('fix2: the same win lands in weekly exactly once', !!wk && wk.wins === 1, JSON.stringify(wk));
  check('fix2: weekly never exceeds all-time', (wk ? wk.wins : 0) <= wBoard.wins);

  const lBoard = await boardMe(loser.profile.playerId);
  check('fix2: the loser gains no all-time win', !lBoard.me || lBoard.me.wins === 0, JSON.stringify(lBoard.me));
  const lEntry = ((await req('GET', '/api/leaderboard')).body.entries || []).find(e => e.playerId === loser.profile.playerId);
  check('fix2: a 0/0 row from a lost human match stays off the public board', !lEntry);

  // A bot delta for the same player moves all-time ONLY.
  await req('POST', '/api/leaderboard', { playerId: winner.profile.playerId, name: winner.profile.name, botDelta: { wins: 1, coins: 0 }, gameId: 'fix-seed-bot-1' });
  const after = await boardMe(winner.profile.playerId);
  const wkAfter = await weeklyRow(winner.profile.playerId, winner.token);
  check('fix2: bot delta adds to all-time but NOT weekly',
    !!after.me && after.me.wins === 2 && !!wkAfter && wkAfter.wins === 1,
    'allTime=' + (after.me && after.me.wins) + ' weekly=' + (wkAfter && wkAfter.wins));
  return { D, E, winner };
}

// ================================================================ Hotfix: read-time seed
async function readSeedTests() {
  console.log('--- api: read-time board seed (hotfix)');
  const post = (body) => req('POST', '/api/leaderboard', body);
  const listEntry = async (name) => {
    const r = await req('GET', '/api/leaderboard');
    return ((r.body && r.body.entries) || []).find(e => e.name === name) || null;
  };

  // Scenario 1 (the production bug): legacy name-keyed row BELOW the
  // player's current weekly totals. One board read must seed it from
  // weekly and backfill the playerId — no next match required.
  const S1 = await signup('Seed Read One', 101);
  await backdate(S1.token, { weekly: { wins: 7, coins: 2600 } });
  // v5.26.3 (heartbeat B5): playerId required; wins 5 caps to bot 1/2200,
  // the seed then sets server 7 / bot 0 -> total 7/2600 (unchanged).
  await post({ playerId: S1.profile.playerId, name: 'Seed Read One', avatar: 1, wins: 5, coinsWon: 2200 });
  const me1 = await boardMe(S1.profile.playerId); // this GET is the trigger
  check('readseed: legacy row seeds from weekly on the first board read',
    !!me1.me && me1.me.wins === 7 && me1.me.coinsWon === 2600, JSON.stringify(me1.me));
  check('readseed: the ?me lookup finds the row, so playerId was backfilled',
    !!me1.me && me1.me.playerId === S1.profile.playerId, JSON.stringify(me1.me));
  const e1 = await listEntry('Seed Read One');
  check('readseed: the public entry carries the backfilled playerId + seeded totals',
    !!e1 && e1.playerId === S1.profile.playerId && e1.wins === 7 && e1.coinsWon === 2600,
    JSON.stringify(e1));
  const me1b = await boardMe(S1.profile.playerId);
  check('readseed: a second read changes nothing (idempotent)',
    !!me1b.me && me1b.me.wins === 7 && me1b.me.coinsWon === 2600, JSON.stringify(me1b.me));
  const wk1 = await weeklyRow(S1.profile.playerId, S1.token);
  check('readseed: all-time >= weekly after the read seed',
    !!wk1 && wk1.wins === 7 && !!me1.me && me1.me.wins >= wk1.wins && me1.me.coinsWon >= wk1.coins,
    'weekly=' + JSON.stringify(wk1));

  // Scenario 2: legacy totals ABOVE weekly keep their total — the seed
  // moves the weekly share server-side and leaves the rest as bot
  // counters (7 server + 3 bot = 10), never dragging the row down.
  const S2 = await signup('Seed Read Two', 102);
  await backdate(S2.token, { weekly: { wins: 7, coins: 2600 } });
  // v5.26.3: +1 win per post, so 10 incremental posts (distinct totals)
  // stage the pre-seed bot counters at 10/2600; the seed moves the
  // weekly share server-side (7) and leaves 3 as bot -> total 10.
  for (let w = 1; w <= 10; w++) await post({ playerId: S2.profile.playerId, name: 'Seed Read Two', avatar: 2, wins: w, coinsWon: 2600 });
  const me2 = await boardMe(S2.profile.playerId);
  check('readseed: totals above weekly are preserved (server 7 + bot 3 = 10)',
    !!me2.me && me2.me.wins === 10 && me2.me.coinsWon === 2600, JSON.stringify(me2.me));

  // Scenario 3: no weekly row for the player -> the entry is served
  // exactly as before and stays unseeded for later. v5.26.3 (heartbeat
  // B5): the row is identity-bound from the start (posts carry
  // playerId), so playerId is the signed-up id, not null — the
  // no-weekly-match branch still leaves it unseeded + untouched.
  const S3 = await signup('Seed Read Three', 103);
  for (let w = 1; w <= 4; w++) await post({ playerId: S3.profile.playerId, name: 'Seed Read Three', avatar: 3, wins: w, coinsWon: 4000 });
  const e3 = await listEntry('Seed Read Three');
  check('readseed: a row with no weekly match is served untouched',
    !!e3 && e3.wins === 4 && e3.coinsWon === 4000 && e3.playerId === S3.profile.playerId, JSON.stringify(e3));

  // Scenario 4: an already-read-seeded player finishes a real ranked
  // match — the existing server-result path must take its delta
  // branch (seeded flag respected), adding exactly one win. A bot
  // delta posted in between makes a wrongful re-seed visible: the
  // seed branch would subtract the weekly seed from the bot counters
  // and the total would land on 4 instead of 5.
  const S4 = await signup('Seed Read Four', 104);
  const S5 = await signup('Seed Read Five', 105);
  await backdate(S4.token, { weekly: { wins: 3, coins: 300 } });
  // v5.26.3: playerId required; wins 2 caps to bot 1/200, the seed
  // sets server 3 / bot 0 -> total 3/300 (unchanged).
  await post({ playerId: S4.profile.playerId, name: 'Seed Read Four', avatar: 0, wins: 2, coinsWon: 200 });
  const me4 = await boardMe(S4.profile.playerId);
  check('readseed: scenario-4 row read-seeds to weekly first',
    !!me4.me && me4.me.wins === 3 && me4.me.coinsWon === 300 && me4.me.playerId === S4.profile.playerId,
    JSON.stringify(me4.me));
  await post({ playerId: S4.profile.playerId, name: 'Seed Read Four', botDelta: { wins: 1, coins: 0 }, gameId: 'readseed-bot-1' });
  const me4b = await boardMe(S4.profile.playerId);
  check('readseed: a bot delta after the read seed stacks on top',
    !!me4b.me && me4b.me.wins === 4, JSON.stringify(me4b.me));
  const { winner } = await playLiveRound('ranked', S4, S5, autoPlayPassive);
  check('readseed: the staged player wins the ranked round', winner === S4);
  await pollUntil(async () => {
    const wk = await weeklyRow(S4.profile.playerId, S4.token);
    return wk && wk.wins >= 4 ? wk : null;
  }, 20000, 'the ranked win lands in weekly');
  const me4c = await boardMe(S4.profile.playerId);
  check('readseed: server-result adds exactly one win — no double seed',
    !!me4c.me && me4c.me.wins === 5, 'wins=' + (me4c.me && me4c.me.wins));
  const wk4 = await weeklyRow(S4.profile.playerId, S4.token);
  check('readseed: weekly counted the real win once and all-time still >= weekly',
    !!wk4 && wk4.wins === 4 && !!me4c.me && me4c.me.wins >= wk4.wins,
    'weekly=' + (wk4 && wk4.wins) + ' allTime=' + (me4c.me && me4c.me.wins));
}

// ================================================================ Fix 3: case-insensitive join
async function joinCaseTest() {
  console.log('--- ws: room join is case-insensitive (Fix 3)');
  const hostUser = await signup('Case Host', 61);
  const guestUser = await signup('Case Guest', 62);
  const host = new Client(); await host.open('/ws');
  host.send({ type: 'create_room', name: hostUser.profile.name, avatar: 0, mode: 'classic', maxSeats: 4, session: hostUser.token, rules: {} });
  const hs = await host.waitFor(s => s.room.status === 'waiting' && s.room.hostSeatId === s.you.seatId, 8000, 'host room created');
  const code = hs.room.code;
  const lower = code.toLowerCase();
  const guest = new Client(); await guest.open('/ws/' + lower);
  guest.send({ type: 'join_room', code: '  ' + lower + ' ', name: guestUser.profile.name, avatar: 1, session: guestUser.token });
  const gs = await guest.waitFor(s => s.room.status === 'waiting' && s.seats.length === 2, 8000, 'guest seated via lowercase code');
  check('fix3: lowercase + padded code joins the room', gs.room.code === code && !guest.errors.some(e => /Room not found/.test(e)),
    'errors=' + guest.errors.join(';'));
  host.close(); guest.close();
}

// ================================================================ Fix 6: cosmetics API
async function cosmeticsApiTests() {
  console.log('--- api: cosmetics endpoint (Fix 6)');
  const U = await signup('Cos Uma', 71);
  let r = await req('GET', '/api/profile/cosmetics', null, U.token);
  check('cosmetics: fresh account gets the catalogue',
    r.status === 200 && Array.isArray(r.body.skins) && r.body.skins.length === 5 && Array.isArray(r.body.frames) && r.body.frames.length === 7 &&
    r.body.skins[0].key === 'classic' && r.body.skins[0].equipped === true,
    'status=' + r.status + ' skins=' + (r.body.skins || []).length + ' frames=' + (r.body.frames || []).length);
  r = await req('POST', '/api/profile/cosmetics/buy', { kind: 'skin', key: 'neon' }, U.token);
  check('cosmetics: buying the neon skin works', r.status === 200 && r.body.ok === true, JSON.stringify(r.body).slice(0, 120));
  r = await req('POST', '/api/profile/customize', { cardSkin: 'neon' }, U.token);
  check('cosmetics: equipping the bought skin works', r.status === 200, 'status=' + r.status);
  r = await req('GET', '/api/profile/cosmetics', null, U.token);
  const neon = (r.body.skins || []).find(s => s.key === 'neon');
  check('cosmetics: owned + equipped state survives a re-read', !!neon && neon.owned === true && neon.equipped === true && neon.unlocked === true,
    JSON.stringify(neon || null));
  return { U };
}

// ================================================================ jsdom client
function makePage(token, opts = {}) {
  const store = new Map();
  if (token) store.set('uno-adda-session', token);
  const dom = new JSDOM(opts.html || html, {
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
      window.WebSocket = WebSocket;
      window.fetch = opts.fetch || ((u, init) => fetch(new URL(u, BASE + '/').toString(), init));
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
  dom.window.eval(opts.appJs || appJs);
  return { dom, store };
}
const $ = (dom, id) => dom.window.document.getElementById(id);
async function waitDom(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(120); }
  throw new Error('timeout waiting (dom): ' + label);
}

async function jsdomTests(A, C1) {
  console.log('--- jsdom: fix-package client wiring');
  const { dom } = makePage(A.token);
  await waitDom(() => $(dom, 'view-home') && !$(dom, 'view-home').classList.contains('hidden'), 10000, 'home view after session restore');
  check('jsdom: __unoFix test surface exists', !!dom.window.__unoFix && typeof dom.window.__unoFix.openPlayerProfile === 'function');

  // Board: podium renders, and tapping a row opens that player's card.
  $(dom, 'btn-board').click();
  await waitDom(() => !$(dom, 'board-modal').classList.contains('hidden'), 5000, 'board modal opens');
  const podium = await waitDom(() => {
    const pod = $(dom, 'board-podium');
    return pod && pod.querySelectorAll('.podium-item').length === 3 ? pod : null;
  }, 10000, 'podium renders top 3');
  check('jsdom: leaderboard podium shows the top 3 (Fix 5)', !!podium);
  // Tap the first board entry whose player id resolves to a profile —
  // in a full-suite run the shared board mixes in other suites' rows.
  // Polled: session restore can land a beat after the podium paints.
  let target = null, expected = null;
  for (let attempt = 0; attempt < 40 && !target; attempt++) {
    for (const el of $(dom, 'board-modal').querySelectorAll('[data-player-id]')) {
      const res = await req('GET', '/api/players/' + el.getAttribute('data-player-id'));
      if (res.status === 200 && res.body && res.body.name) { target = el; expected = res.body; break; }
    }
    if (!target) await sleep(250);
  }
  check('jsdom: board entries carry player ids', !!target);
  target.click();
  const pName = await waitDom(() => {
    const el = $(dom, 'player-name');
    return el && el.textContent.includes(expected.name) ? el : null;
  }, 10000, 'player modal fills with the tapped player');
  check('jsdom: tapping a board row opens the player profile (Fix 1)', !!pName, 'expected ' + expected.name);
  const acts = $(dom, 'player-actions');
  check('jsdom: another player\'s card shows the social actions',
    !!acts && /Challenge/.test(acts.textContent) && /Message/.test(acts.textContent) && /Block/.test(acts.textContent),
    acts ? acts.textContent.slice(0, 80) : 'no actions');
  $(dom, 'btn-player-close').click();
  $(dom, 'btn-board-close').click();

  // Fix 3: status text auto-clears and clears on navigation.
  const fx = dom.window.__unoFix;
  fx.showError('Room not found — check the code');
  check('jsdom: showError paints the status text', fx.getErrorText().includes('Room not found'));
  dom.window.document.querySelector('.tile[data-tile="quick"]').click();
  check('jsdom: navigating to a mode screen clears the status', fx.getErrorText() === '');
  dom.window.document.querySelector('[data-back]').click();
  fx.showError('Room not found — check the code');
  await waitDom(() => fx.getErrorText() === '', 9000, 'status auto-clears after ~6s');
  check('jsdom: status auto-clears after ~6 seconds (Fix 3)', fx.getErrorText() === '');

  // Fix 3: joinRoomWith normalizes the code it routes/joins with.
  fx.joinRoomWith('  abcdef ', false);
  check('jsdom: joinRoomWith trims + uppercases the code', fx.getRouteCode() === 'ABCDEF', 'route=' + fx.getRouteCode());
  dom.window.close();

  // Fix 7: hardcore checkbox renders in the Friends create form and a
  // checked box produces a hardcore room over the real socket.
  const H = await signup('Hardcore Hena', 81);
  const page2 = makePage(H.token);
  const dom2 = page2.dom;
  await waitDom(() => $(dom2, 'view-home') && !$(dom2, 'view-home').classList.contains('hidden'), 10000, 'home view (hardcore page)');
  const box = dom2.window.document.querySelector('#room-toggles input[data-rule="hardcore"]');
  check('jsdom: Friends create form renders the Hardcore checkbox (Fix 7)', !!box);
  const label = box ? box.closest('label') : null;
  check('jsdom: the toggle is labelled Hardcore', !!label && /Hardcore/.test(label.textContent), label ? label.textContent.trim() : '');
  box.checked = true;
  $(dom2, 'btn-create').click();
  const meta = await waitDom(() => {
    const el = $(dom2, 'lobby-meta');
    return el && /Hardcore/.test(el.textContent) ? el : null;
  }, 10000, 'lobby announces the hardcore room');
  check('jsdom: checking the box creates a rules.hardcore room', !!meta, meta ? meta.textContent : '');
  dom2.window.close();
}

async function jsdomCosmeticsRetry(U) {
  console.log('--- jsdom: cosmetics timeout + retry (Fix 6)');
  let hang = true;
  const { dom } = makePage(U.token, {
    fetch: (u, init) => {
      const url = new URL(u, BASE + '/');
      if (hang && url.pathname === '/api/profile/cosmetics') return new Promise(() => {});
      return fetch(url.toString(), init);
    },
  });
  // The home view is visible in the raw HTML before boot finishes, so
  // wait for the profile chip to carry the account's name — that only
  // happens once the session restore has landed in `account`, which
  // loadCosmetics needs.
  await waitDom(() => $(dom, 'profile-chip-name') && $(dom, 'profile-chip-name').textContent === 'Cos Uma', 10000, 'session restored (chip painted)');
  dom.window.__unoBuild4.loadCosmetics();
  const retryBtn = await waitDom(() => $(dom, 'skin-grid') && $(dom, 'skin-grid').querySelector('[data-cos-retry]'), 15000, 'retry button after the 8s timeout');
  check('jsdom: a hanging cosmetics fetch paints Retry, not eternal Loading…', !!retryBtn);
  hang = false;
  retryBtn.click();
  const items = await waitDom(() => {
    const grid = $(dom, 'skin-grid');
    return grid && grid.querySelectorAll('.cosmetic-item').length >= 4 ? grid : null;
  }, 10000, 'cosmetics paint after retry');
  check('jsdom: retry recovers and paints the catalogue', !!items);
  dom.window.close();
}

async function jsdomHandshake() {
  console.log('--- jsdom: build handshake (Fix 6)');
  const staleHtml = html.replace(/(name="uno-build" content=")[^"]*(")/, '$1fixpack-0$2');
  check('handshake: fixture actually carries a stale build tag', staleHtml !== html);
  // v5.26.3 (silentupd): the old one-shot sessionStorage flag
  // 'uno-build-reload' is gone — a stale build now retries with
  // backoff, counted in localStorage 'uno-build-retry' (bounded,
  // max 3 tries), and the reload is observed via
  // window.__unoSilentReloads (location.reload is a no-op in jsdom).
  const { dom } = makePage(null, { html: staleHtml });
  await sleep(1300); // first retry fires after the 1s backoff
  let retry = null;
  try { retry = JSON.parse(dom.window.localStorage.getItem('uno-build-retry') || 'null'); } catch { /* ignore */ }
  check('handshake: a stale client retries exactly once for the page build',
    (dom.window.__unoSilentReloads || 0) === 1 && !!retry && retry.build === 'fixpack-0' && retry.tries === 1,
    'reloads=' + (dom.window.__unoSilentReloads || 0) + ' retry=' + JSON.stringify(retry));
  dom.window.close();
  const fresh = makePage(null);
  await sleep(600);
  let freshRetry = null;
  try { freshRetry = JSON.parse(fresh.dom.window.localStorage.getItem('uno-build-retry') || 'null'); } catch { /* ignore */ }
  check('handshake: a current client does not flag a reload',
    (fresh.dom.window.__unoSilentReloads || 0) === 0 && freshRetry === null,
    'reloads=' + (fresh.dom.window.__unoSilentReloads || 0) + ' retry=' + JSON.stringify(freshRetry));
  fresh.dom.window.close();
}

async function jsdomGameFit() {
  console.log('--- jsdom: game screen fit (Fix 8)');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  check('fix8: stylesheet gives the game view a 100dvh flex fit (no page scroll)',
    /#view-game \{ display: flex; flex-direction: column; overflow: hidden/.test(css));
  check('fix8: stylesheet fans the hand instead of scrolling it',
    /#my-hand \{ overflow: hidden/.test(css));
  check('fix8: stylesheet defines the compact opponent chip', /\.opp-chip \{/.test(css) && /\.opp-chip \.avatar \{[^}]*width: 28px/.test(css));

  const G = await signup('Game Gita', 91);
  const { dom } = makePage(G.token);
  await waitDom(() => $(dom, 'profile-chip-name') && $(dom, 'profile-chip-name').textContent === 'Game Gita', 10000, 'session restored (game page)');
  dom.window.document.querySelector('.tile[data-tile="bots"]').click();
  const pick3 = dom.window.document.querySelector('[data-bots="3"]');
  if (pick3) pick3.click();
  $(dom, 'btn-bots').click();
  const seats = await waitDom(() => {
    const box = $(dom, 'opponents');
    const els = box ? box.querySelectorAll('.ring-seat:not(#my-seat)') : [];
    return els.length === 3 ? els : null;
  }, 20000, 'opponent ring seats render in the bot game');
  check('fix8: opponents render as ring seats', !!seats, 'seats=' + (seats ? seats.length : 0));
  check('fix8: ring seats carry voice marks + count badges',
    !!seats && [...seats].every(el => {
      const b = el.querySelector('.count-badge[data-count]');
      return el.dataset.voiceMark && b && /^\d+$/.test(b.dataset.count) && /\d/.test(b.textContent);
    }));
  check('fix8: the ring layer lives INSIDE the table scene (seats ring the piles)',
    !!seats && $(dom, 'table-scene').contains($(dom, 'opponents')) && $(dom, 'table-scene').contains(seats[0]) && $(dom, 'opponents').parentElement.id === 'table-scene');
  const mySeat = $(dom, 'my-seat');
  check('fix8: my seat is the bottom-right ring seat',
    !!mySeat && $(dom, 'opponents').contains(mySeat) && mySeat.classList.contains('ring-seat') &&
    parseFloat(mySeat.style.left) > 50 && parseFloat(mySeat.style.top) > 50);
  check('fix8: no old-style dock chips remain', !$(dom, 'opponents').querySelector('.opp-chip') && [...$(dom, 'opponents').querySelectorAll('.opp')].every(el => el.classList.contains('ring-seat')));
  const hand = await waitDom(() => {
    const cards = $(dom, 'my-hand').querySelectorAll('.card');
    // >= 7, not ==: in a busy full-suite run a bot may already have
    // hit this seat with a draw card before the check polls.
    return cards.length >= 7 ? cards : null;
  }, 20000, 'own hand renders 7 cards');
  check('fix8: own hand renders fully in the game view', !!hand);
  check('fix8: emoji popover is hidden by default', $(dom, 'emoji-popover').classList.contains('hidden'));
  check('fix8: reaction + sticker bars live inside the popover',
    $(dom, 'emoji-popover').contains($(dom, 'reaction-bar')) && $(dom, 'emoji-popover').contains($(dom, 'sticker-bar')));
  $(dom, 'btn-emoji').click();
  check('fix8: the 😀 toggle opens the popover', !$(dom, 'emoji-popover').classList.contains('hidden'));
  dom.window.document.querySelector('.react-btn').click();
  check('fix8: picking a reaction closes the popover', $(dom, 'emoji-popover').classList.contains('hidden'));
  check('fix8: Chat + Leave are compact buttons in the game topbar',
    $(dom, 'game-topbar').contains($(dom, 'btn-chat-game')) && $(dom, 'game-topbar').contains($(dom, 'btn-leave-game')));
  check('fallback: UNO button rides the ribbon row (not the table scene)', $(dom, 'action-row').contains($(dom, 'btn-uno')) && !$(dom, 'table-scene').contains($(dom, 'btn-uno')));
  dom.window.close();
}

// ================================================================ main
async function main() {
  const { A } = await profileApiTests();
  const { C1 } = await boardDeltaTests();
  await rankedBoardTest();
  await readSeedTests();
  await joinCaseTest();
  const { U } = await cosmeticsApiTests();
  await jsdomTests(A, C1);
  await jsdomCosmeticsRetry(U);
  await jsdomHandshake();
  await jsdomGameFit();
  console.log(failures === 0 ? '\nPHASEFIX: ALL PASS' : '\nPHASEFIX: ' + failures + ' FAILURE(S)');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('PHASEFIX ERROR:', e); process.exit(1); });
