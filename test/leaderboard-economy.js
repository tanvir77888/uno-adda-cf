'use strict';
/*
 * Leaderboard economy regression (v5.21 fix, owner report 2026-11-25):
 * Tanvir won a 2-player Quick Match, bet 2M each, pot 4M — the results
 * screen showed "+4M coins!" but the live all-time board still showed
 * 212,170. Root cause: /internal/server-result in src/leaderboard.js
 * clamped the per-match server coins to 100,000 — a pre-economy leftover
 * the v5.15 fix missed (it raised weekly_stats to ±24M and
 * /api/stats/match to 20M, but NOT this clamp). A 2M net win could add
 * at most 100k to the board, and on an already-seeded row even that was
 * the whole story. The fix raises the clamp to the 2B totals cap, so it
 * also covers the owner's NEW 100M stake tier (12 seats = 1.2B pot,
 * winner's net up to ~1.1B); the tier itself is a separate package.
 *
 * Coverage: a fresh account plays staked quick bot games (bet 500,000,
 * easy bots) until it has won twice; the board must then carry the FULL
 * net — 500,000 per win. Two wins are required on purpose: the FIRST
 * human match seeds the row from the weekly total (which bypasses the
 * per-match clamp), so only the SECOND win exercises the increment path
 * where the clamp lived. A feed that never lands is caught too — the
 * read-time seed can only ever account for the first match.
 *
 * Expects the Worker already running under `wrangler dev` (see
 * test/run-local.sh) at BASE_URL (default http://127.0.0.1:8787).
 * Exits non-zero on the first failed check.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
const BET = 500000; // an admin stake tier; net win = bet x (seats - 1) = 500k
const WINS_NEEDED = 2;
const MAX_GAMES = 6;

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

// Point value of a card (UNO scoring: numbers face, actions 20, wilds 50).
function cardPoints(c) {
  if (!c) return 0;
  if (c.kind === 'number') return c.value || 0;
  if (c.kind === 'draw2' || c.kind === 'skip' || c.kind === 'reverse') return 20;
  return 50;
}
// Play the best legal card: shed points, keep wilds for later, and hit
// an opponent who is about to go out with an attack card.
function pickCard(g, seats) {
  const legal = (g.legalCardIds || []).map(id => g.yourHand.find(c => c.id === id)).filter(Boolean);
  if (!legal.length) return null;
  const oppMin = Math.min(...seats.filter(s => !s.isYou).map(s => s.cardCount));
  let best = null, bestScore = -1e9;
  for (const c of legal) {
    let score = cardPoints(c);
    if (c.color === 'wild') score -= 45; // keep wilds
    if ((c.kind === 'draw2' || c.kind === 'skip' || c.kind === 'reverse') && oppMin <= 2) score += 30;
    if (c.kind === 'wild4' && oppMin <= 2) score += 25;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

async function autoPlay(client, seconds) {
  const t0 = Date.now();
  const acted = new Set();
  while (Date.now() - t0 < seconds * 1000) {
    const s = client.latest;
    if (s && s.room.status === 'roundEnd') return true;
    if (s && s.game && s.room.status === 'playing') {
      const g = s.game;
      if (g.youMustPickColor) {
        // Pick the color we hold most of.
        const counts = {};
        for (const c of g.yourHand || []) if (c.color !== 'wild') counts[c.color] = (counts[c.color] || 0) + 1;
        const color = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'red';
        client.send({ type: 'pick_color', color });
        await sleep(150);
        continue;
      }
      if (g.isYourTurn) {
        const key = (g.topCard ? g.topCard.id : '') + '|' + g.yourHand.length + '|' + g.pendingDraw + '|' + (g.drewCardId || '');
        if (!acted.has(key)) {
          acted.add(key);
          if (g.drewCardId) {
            const drawnPlayable = g.legalCardIds.includes(g.drewCardId);
            client.send(drawnPlayable ? { type: 'play_card', cardId: g.drewCardId, callUno: g.yourHand.length === 2, chosenColor: 'red' } : { type: 'pass' });
          } else {
            const card = pickCard(g, s.seats);
            if (card) {
              const msg = { type: 'play_card', cardId: card.id, callUno: g.yourHand.length === 2 };
              if (card.color === 'wild') {
                const counts = {};
                for (const c of g.yourHand) if (c.color !== 'wild' && c.id !== card.id) counts[c.color] = (counts[c.color] || 0) + 1;
                msg.chosenColor = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'red';
              }
              client.send(msg);
            } else {
              client.send({ type: 'draw_card' });
            }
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
const NAME = 'Board Bo ' + stamp; // unique per run: the board is name-keyed, so reusing a name across runs on one server would merge rows

async function boardMe(playerId, token) {
  const r = await request('GET', '/api/leaderboard?me=' + playerId, null, token);
  if (r.status !== 200 || !r.body) return null;
  const mine = (r.body.entries || []).find(e => e.playerId === playerId);
  return { me: r.body.me || null, entry: mine || null };
}

async function main() {
  console.log('--- statics: server-result clamp is pot-scale');
  const lb = fs.readFileSync(path.join(__dirname, '..', 'src', 'leaderboard.js'), 'utf8');
  check('server-result per-match clamp is pot-scale to the 2B totals cap (covers 100M-tier pots, net up to ~1.1B)', lb.includes('clampInt(body.coins, 0, 2000000000, 0)'));
  check('no 100,000 per-match server clamp remains', !lb.includes('clampInt(body.coins, 0, 100000, 0)'));

  console.log('--- e2e: staked quick wins credit the FULL net to the board');
  let r = await request('POST', '/api/auth/signup', { phone: PHONE, password: 'secret1', name: NAME });
  check('signup succeeds for the board test account', r.status === 200 && !!r.body.token, 'status=' + r.status);
  if (r.status !== 200 || !r.body.token) { console.log(`\n${failures} CHECK(S) FAILED`); process.exit(1); }
  const token = r.body.token;
  const playerId = r.body.profile && r.body.profile.playerId;

  const before = await boardMe(playerId, token);
  check('fresh account has no board row yet', !before || (!before.me && !before.entry), JSON.stringify(before));

  let wins = 0, games = 0;
  try {
    while (wins < WINS_NEEDED && games < MAX_GAMES) {
      games++;
      const c = new Client();
      await c.open('/ws');
      c.send({ type: 'create_bot_game', name: NAME, avatar: 0, session: token, botCount: 1, quick: true, bet: BET, difficulty: 'easy', rules: { stacking: true, allWild: false } });
      await c.waitFor(s => s.room.status === 'playing' && s.game, 8000, 'quick bot game start (game ' + games + ')');
      const ended = await autoPlay(c, 150);
      const iWon = ended && c.latest && c.latest.lastRound && c.latest.seats.find(s => s.id === c.latest.lastRound.winnerSeatId && s.isYou);
      if (iWon) wins++;
      console.log(`  game ${games}: ${ended ? (iWon ? 'WON' : 'lost') : 'did not finish'} (wins so far: ${wins})`);
      check('no server errors in bot game ' + games, c.errors.length === 0, c.errors.join('; '));
      c.close();
      await sleep(500);
    }
  } catch (e) {
    check('bot games completed', false, e.message);
  }
  check('arranged ' + WINS_NEEDED + ' quick wins within ' + MAX_GAMES + ' games', wins >= WINS_NEEDED, 'wins=' + wins + ' games=' + games);
  if (wins < WINS_NEEDED) { console.log(`\n${failures} CHECK(S) FAILED`); process.exit(1); }

  // The GameRoom reports match-history fire-and-forget at match end and
  // the AccountsDO feeds the board from the same path; poll until the
  // full net lands (or the window closes).
  const expected = BET * wins; // 2 seats: net win = bet x (seats - 1)
  let seen = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    seen = await boardMe(playerId, token);
    if (seen && seen.me && seen.me.coinsWon === expected) break;
  }
  check('board credits the FULL net (' + expected + ' for ' + wins + ' wins, not 100k each)',
    !!seen && !!seen.me && seen.me.coinsWon === expected,
    JSON.stringify(seen ? { me: seen.me, entry: seen.entry } : null));
  check('board entry row agrees with the my-row total',
    !!seen && !!seen.entry && seen.entry.coinsWon === expected && seen.entry.wins === wins,
    JSON.stringify(seen ? seen.entry : null));

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('SUITE ERROR', e); process.exit(1); });
