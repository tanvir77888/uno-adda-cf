'use strict';
/*
 * Level-system tests (v5.26.11 / xp-cost-1, owner spec 2026-11-25, doubled
 * cost after level 25 — owner decision 2026-11-29). Expects the Worker
 * to already be running under `wrangler dev` (see test/run-local.sh)
 * at BASE_URL (default http://127.0.0.1:8787).
 *
 *  1. Pure XP math (xpForMatch, imported from src/room.js): finish /
 *     win / 2nd-place / stake multipliers / bot halving / leaver = 0 /
 *     flat per-round-win bonus.
 *  2. Pure level math (levelForXp / xpProgress / LEVEL_MAX_XP,
 *     imported from src/accounts.js): level boundaries, 215,000 XP to
 *     MAX (cost(L→L+1) = 100×L below 25, 200×L from 25; 25→26 = 5,000),
 *     milestone gift endpoints.
 *  3. End to end: a fresh account plays one quick bot match over WS;
 *     /api/auth/me shows the XP landed exactly once (bot match: base
 *     halved, no stake multiplier, +25 first match of the day), the
 *     level-1 progress fields are present, and /api/levels returns
 *     the batch level for the new player.
 * Exits non-zero on the first failed check.
 */
import http from 'node:http';
import WebSocket from 'ws';
import { xpForMatch, STAKE_XP_MULT } from '../src/room.js';
import { levelForXp, xpProgress, LEVEL_MAX_XP, LEVEL_MILESTONE_GIFTS } from '../src/accounts.js';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function request(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request(BASE + path, { method, headers }, (res) => {
      let out = '';
      res.on('data', (d) => out += d);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(out); } catch { /* not json */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

class Client {
  constructor() { this.states = []; this.errors = []; this.ws = null; this.latest = null; }
  open(path = '/ws') {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(WS_BASE + path);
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
  async waitFor(pred, timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.latest && pred(this.latest)) return this.latest;
      await sleep(60);
    }
    throw new Error('timeout waiting for: ' + label);
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

// Play whenever it is our turn: first legal card, UNO declared, color = red-ish.
async function autoPlay(client, seconds) {
  const t0 = Date.now();
  const acted = new Set();
  while (Date.now() - t0 < seconds * 1000) {
    const s = client.latest;
    if (s && s.room.status === 'roundEnd') return true;
    if (s && s.game && s.room.status === 'playing') {
      const g = s.game;
      if (g.youMustPickColor) {
        client.send({ type: 'pick_color', color: 'red' });
        await sleep(150);
        continue;
      }
      if (g.isYourTurn) {
        const key = g.topCard.id + '|' + g.yourHand.length + '|' + g.pendingDraw + '|' + (g.drewCardId || '');
        if (!acted.has(key)) {
          acted.add(key);
          if (g.drewCardId) {
            const drawnPlayable = g.legalCardIds.includes(g.drewCardId);
            client.send(drawnPlayable ? { type: 'play_card', cardId: g.drewCardId, callUno: true, chosenColor: 'blue' } : { type: 'pass' });
          } else if (g.legalCardIds.length) {
            const card = g.yourHand.find(c => c.id === g.legalCardIds[0]);
            client.send({ type: 'play_card', cardId: card.id, callUno: true, chosenColor: 'green' });
          } else {
            client.send({ type: 'draw_card' });
          }
        }
      }
    }
    await sleep(120);
  }
  return !!(client.latest && client.latest.room.status === 'roundEnd');
}

const stamp = Date.now().toString().slice(-8);
const PHONE = '017' + stamp;

async function main() {
  // ---------------------------------------------------------- 1. XP math
  check('stake multipliers map the owner tiers', STAKE_XP_MULT[0] === 1 && STAKE_XP_MULT[500] === 2 && STAKE_XP_MULT[1000] === 3 && STAKE_XP_MULT[5000] === 4 && STAKE_XP_MULT[10000] === 5 && STAKE_XP_MULT[100000] === 6 && STAKE_XP_MULT[500000] === 8 && STAKE_XP_MULT[1000000] === 10);
  check('free match win = finish 20 + win 30', xpForMatch({ mode: 'friends', bet: 0, won: true }) === 50);
  check('free match loss = finish 20 only', xpForMatch({ mode: 'friends', bet: 0, won: false }) === 20);
  check('1M-stake win = 500 XP (spec example)', xpForMatch({ mode: 'friends', bet: 1000000, won: true }) === 500);
  check('1M-stake 2nd place in 5+ = (20+15)x10', xpForMatch({ mode: 'friends', bet: 1000000, won: false, rank: 2 }) === 350);
  check('500-stake win = (20+30)x2', xpForMatch({ mode: 'friends', bet: 500, won: true }) === 100);
  check('unknown stake tier falls back to x1', xpForMatch({ mode: 'friends', bet: 777, won: true }) === 50);
  check('bot match win = base halved, no stake multiplier', xpForMatch({ mode: 'quick', bet: 1000000, hasBots: true, won: true }) === 25);
  check('bot match loss = 20 halved', xpForMatch({ mode: 'quick', bet: 0, hasBots: true, won: false }) === 10);
  check('Division win = 20 + 40', xpForMatch({ mode: 'division', bet: 0, won: true }) === 60);
  check('tournament win = 20 + 100', xpForMatch({ mode: 'tournament', bet: 0, won: true }) === 120);
  check('round wins add flat +10 each after the multiplier', xpForMatch({ mode: 'friends', bet: 1000000, won: true, roundsWon: 3 }) === 530);
  check('leaving mid-match = 0 XP', xpForMatch({ mode: 'friends', bet: 1000000, won: true, left: true }) === 0);

  // ---------------------------------------------------------- 2. level math
  check('215,000 XP to MAX', LEVEL_MAX_XP === 215000);
  check('level boundaries (0/99/100/299/300/600)', levelForXp(0) === 1 && levelForXp(99) === 1 && levelForXp(100) === 2 && levelForXp(299) === 2 && levelForXp(300) === 3 && levelForXp(600) === 4);
  check('level caps at 50', levelForXp(215000) === 50 && levelForXp(999999) === 50);
  const p = xpProgress(150);
  check('xpProgress(150) = level 2, 50 into, 200 to next', p.level === 2 && p.into === 50 && p.next === 200, JSON.stringify(p));
  const pMax = xpProgress(215000);
  check('xpProgress at MAX has no next level', pMax.level === 50 && pMax.next === 0, JSON.stringify(pMax));
  check('milestone gift endpoints (owner: L5 10k, L50 1M)', LEVEL_MILESTONE_GIFTS[5] === 10000 && LEVEL_MILESTONE_GIFTS[50] === 1000000);

  // ---------------------------------------------------------- 3. end to end
  try {
    let r = await request('POST', '/api/auth/signup', { phone: PHONE, password: 'secret1', name: 'Level Tester' });
    check('signup succeeds for the XP test account', r.status === 200 && !!r.body.token, 'status=' + r.status);
    const token = r.body.token;
    const playerId = r.body.profile && r.body.profile.playerId;

    r = await request('GET', '/api/auth/me', null, token);
    check('fresh account starts at Level 1 / 0 XP', r.status === 200 && r.body.xp === 0 && r.body.level === 1 && r.body.xpIntoLevel === 0 && r.body.xpForNext === 100 && r.body.lastXpGain === 0,
      JSON.stringify({ xp: r.body.xp, level: r.body.level, xpIntoLevel: r.body.xpIntoLevel, xpForNext: r.body.xpForNext }));

    r = await request('POST', '/api/levels', { playerIds: [playerId] });
    check('/api/levels returns Level 1 for the new player', r.status === 200 && r.body.levels && r.body.levels[playerId] === 1, JSON.stringify(r.body));

    // One quick bot match (quick:true makes it a single round; the
    // client only sends quick with a stake, but the server accepts it
    // free too). Human + 1 bot, 10-card hands.
    const solo = new Client();
    await solo.open('/ws');
    solo.send({ type: 'create_bot_game', name: 'Level Tester', session: token, botCount: 1, quick: true, rules: { stacking: true, allWild: false } });
    await solo.waitFor(s => s.room.status === 'playing' && s.game, 5000, 'quick bot game start');
    const ended = await autoPlay(solo, 150);
    check('quick bot match finished', ended === true);
    const iWon = solo.latest && solo.latest.lastRound && solo.latest.seats.find(s => s.id === solo.latest.lastRound.winnerSeatId && s.isYou);
    solo.close();
    check('no server errors in the XP bot game', solo.errors.length === 0, solo.errors.join('; '));

    // The GameRoom reports XP fire-and-forget at match end; poll /me
    // until the award lands (or the window closes).
    let me = null;
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      const rr = await request('GET', '/api/auth/me', null, token);
      if (rr.status === 200 && rr.body && (rr.body.xp || 0) > 0) { me = rr.body; break; }
    }
    // Bot match: base halved (win 25 / loss 10) + 25 first match of
    // the day = 50 if the human won, 35 if the human lost. Either way
    // it must land EXACTLY once — a doubled award would read 100/70.
    const expected = iWon ? 50 : 35;
    check('XP landed exactly once after one bot match', !!me && me.xp === expected && me.lastXpGain === expected && me.level === 1 && me.xpIntoLevel === expected && me.xpForNext === 100,
      JSON.stringify(me ? { xp: me.xp, lastXpGain: me.lastXpGain, level: me.level, iWon: !!iWon } : null));
  } catch (e) {
    check('level-system e2e completed', false, e.message);
  }
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
