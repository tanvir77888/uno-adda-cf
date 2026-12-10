'use strict';
/*
 * SHOP-ABSENT visibility tests (v5.26.7 — shop REMOVED, owner 2026-11-27).
 *
 * This file used to be the shop-visibility suite (v5.26.3): it pinned
 * that every equipped shop item was VISIBLE to every other player.
 * The shop is gone, so it now pins the opposite — that NO shop item
 * is visible (or buyable, equippable, or appliable) anywhere:
 *
 *   A. Static (no server): the server never emits equipped shop data
 *      (room.js equippedOf / auxes), the client never renders it.
 *   B. Live (wrangler dev at BASE_URL, same flags as run-local.sh):
 *      - every /api/shop* route answers 410 Gone {error:shop_removed}
 *        (authed), 401 without a token; nothing is ever charged;
 *      - /api/auth/me + the public player card serve equipped: {};
 *      - a real bot game (A + 1 bot, played to roundEnd over WS):
 *        every snapshot seat carries equipped: {}, no event is ever
 *        entry_effect / win_effect, no snapshot payload ever mentions
 *        assets/shop/; refresh_equipped is refused with 'Shop removed';
 *      - the wallet is untouched by all of this: the Daily Gift faucet
 *        (NOT shop) still pays +200,000, and the 410 attempts leave
 *        the balance exactly where it was.
 *   C. Client (no server): no shop UI / scripts in index.html, no
 *      ShopApply in app.js, level frames still wired.
 *
 * Run: start wrangler dev with the run-local.sh flags (notably
 * ADMIN_PHONE, TABLE_START_MS), then
 *   node test/shop-visibility.js
 * Exits non-zero on the first failed live check / on any failed
 * static check.
 */

import http from 'node:http';
import WebSocket from 'ws';
import fs, { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');

let pass = 0;
const failures = [];
const failedNames = [];
function must(name, cond, extra) {
  if (cond) { pass++; console.log('PASS  ' + name + (extra ? ' — ' + extra : '')); }
  else { failures.push(name); failedNames.push(name); console.log('FAIL  ' + name + (extra ? ' — ' + extra : '')); }
}
const mapsEqual = (a, b) => {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
};

// ================================================================ A. static
{
  const roomJs = readFileSync(path.join(ROOT, 'src', 'room.js'), 'utf8');
  const appJs = readFileSync(path.join(PUB, 'app.js'), 'utf8');
  const indexHtml = readFileSync(path.join(PUB, 'index.html'), 'utf8');
  must('static: room.js equippedOf always returns {}',
    /function equippedOf\(v\) \{\s*\n\s*return \{\};/.test(roomJs));
  must('static: room.js entryEffectAux returns null',
    /entryEffectAux\(seat\) \{\s*\n\s*\/\/[^\n]*\n\s*return null;/.test(roomJs));
  must('static: room.js winEffectAuxes returns []',
    /winEffectAuxes\(room\) \{\s*\n\s*\/\/[^\n]*\n\s*return \[\];/.test(roomJs));
  must('static: no shop client modules to load (shop-api.js KEPT for refund, gated)',
    !existsSync(path.join(PUB, 'shop.js')) && !existsSync(path.join(PUB, 'shop-apply.js')) &&
    !existsSync(path.join(PUB, 'shop-apply.css')) &&
    existsSync(path.join(ROOT, 'src', 'shop-api.js')) &&
    readFileSync(path.join(ROOT, 'src', 'shop-api.js'), 'utf8').includes("return json({ error: 'shop_removed' }, 410)"));
  must('static: index.html has no shop UI / scripts',
    !indexHtml.includes('shop-modal') && !indexHtml.includes('btn-shop') &&
    !indexHtml.includes('shop.js') && !indexHtml.includes('shop-apply'));
  must('static: app.js never calls ShopApply', !appJs.includes('window.ShopApply'));
  must('static: level frames still wired (NOT shop)',
    existsSync(path.join(PUB, 'level-frames.js')) && appJs.includes('paintLevelFrame('));
}
if (failures.length) {
  console.log(`\n${failures.length} STATIC CHECK(S) FAILED: ${failedNames.join(', ')}`);
  process.exit(1);
}
console.log(`static: ${pass} PASS`);

// ================================================================ B. live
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

let phoneSeq = 40000000 + Math.floor(Math.random() * 8000000);
async function signup(tag) {
  phoneSeq += 137;
  const phone = '017' + String(phoneSeq).padStart(8, '0');
  const res = await request('POST', '/api/auth/signup', { phone, password: 'secret1', name: tag });
  if (res.status !== 200) throw new Error('signup failed for ' + tag + ': ' + JSON.stringify(res.body));
  return { phone, token: res.body.token, playerId: res.body.profile && res.body.profile.playerId, profile: res.body.profile, name: tag };
}

class Client {
  constructor() { this.states = []; this.aux = []; this.errors = []; this.latest = null; }
  open(path) {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(WS_BASE + path);
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'state') { this.states.push(msg); this.latest = msg; }
        else if (msg.type === 'error') this.errors.push(msg.message);
        else this.aux.push(msg);
      });
      this.ws.on('open', res);
      this.ws.on('error', rej);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  close() { try { this.ws.close(); } catch { /* gone */ } }
  async waitForState(pred, timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.latest && pred(this.latest)) return this.latest;
      await sleep(60);
    }
    throw new Error('timeout waiting for state: ' + label);
  }
}
const seatOf = (state, playerId) => (state.seats || []).find((s) => s.playerId === playerId);

async function main() {
  const health = await request('GET', '/health');
  must('live: server is up', health.status === 200, 'status=' + health.status);

  const runTag = String(Date.now() % 100000);
  const A = await signup('ShopAbsA' + runTag);
  must('live: A signed up with a playerId', !!A.playerId, JSON.stringify({ A: A.playerId }));

  // ---- every shop route is 410 (authed) / 401 (no token); nothing charged
  let r = await request('GET', '/api/shop');
  must('live: GET /api/shop without a token is 401', r.status === 401, 'status=' + r.status);
  r = await request('GET', '/api/shop', null, A.token);
  must('live: GET /api/shop is 410 shop_removed', r.status === 410 && r.body && r.body.error === 'shop_removed', 'status=' + r.status + ' ' + JSON.stringify(r.body));
  for (const [method, path, body] of [
    ['POST', '/api/shop/buy', { itemKey: 'frame_gold' }],
    ['POST', '/api/shop/buy', { itemKey: 'gift_box' }],
    ['POST', '/api/shop/equip', { itemKey: 'frame_gold' }],
    ['POST', '/api/shop/unequip', { itemKey: 'frame_gold' }],
    ['POST', '/api/shop/gift', { playerId: 1002 }],
    ['GET', '/api/shop/mine', null],
    ['GET', '/api/shop/equipped', null],
    ['POST', '/api/shop/admin/save', { key: 'frame_gold', name: 'x', price: 1, validity: 'permanent' }],
  ]) {
    r = await request(method, path, body, A.token);
    must(`live: ${method} ${path} is 410 shop_removed`, r.status === 410 && r.body && r.body.error === 'shop_removed', 'status=' + r.status + ' ' + JSON.stringify(r.body));
  }

  // ---- wallet untouched by the 410 attempts; Daily Gift (NOT shop) still pays
  r = await request('GET', '/api/auth/me', null, A.token);
  must('live: /me serves equipped {}', r.status === 200 && mapsEqual(r.body.equipped, {}), JSON.stringify(r.body && r.body.equipped));
  must('live: 410 attempts left the balance at the 1,000,000 signup grant', r.status === 200 && r.body.coins === 1000000, 'coins=' + (r.body && r.body.coins));
  r = await request('POST', '/api/wallet/gift', null, A.token);
  must('live: Daily Gift faucet still pays (NOT shop)', r.status === 200, 'status=' + r.status + ' ' + JSON.stringify(r.body));
  r = await request('GET', '/api/auth/me', null, A.token);
  must('live: Daily Gift landed (+200,000)', r.status === 200 && r.body.coins === 1200000, 'coins=' + (r.body && r.body.coins));

  // ---- public player card serves equipped {}
  r = await request('GET', '/api/players/' + A.playerId, null, A.token);
  must('live: public player card serves equipped {}', r.status === 200 && mapsEqual(r.body.equipped, {}), 'status=' + r.status + ' ' + JSON.stringify(r.body && r.body.equipped));

  // ---- real bot game, played to roundEnd: no shop anywhere in any snapshot
  const c = new Client();
  await c.open('/ws');
  c.send({ type: 'create_bot_game', name: A.name, avatar: 1, botCount: 1, rules: {}, session: A.token });
  const playing = await c.waitForState((s) => s.room.status === 'playing' && s.game, 15000, 'bot game playing');
  must('live: bot game started (A + 1 bot)', !!playing && playing.seats.length === 2, 'seats=' + (playing && playing.seats.length));

  let sawMyTurn = false;
  let playedACard = false;
  let refreshRefused = false;
  const t0 = Date.now();
  let end = null;
  let lastActedKey = '';
  while (Date.now() - t0 < 420000) {
    const s = c.latest;
    if (!s) { await sleep(100); continue; }
    // every snapshot, every seat: equipped is exactly {}
    for (const seat of s.seats || []) {
      if (!mapsEqual(seat.equipped, {})) throw new Error('seat carried equipped shop data: ' + JSON.stringify(seat.equipped));
    }
    // no entry/win aux event in any snapshot, no shop art anywhere in the payload
    for (const e of s.events || []) {
      if (e && (e.type === 'entry_effect' || e.type === 'win_effect')) throw new Error('snapshot carried shop aux: ' + JSON.stringify(e));
    }
    if (JSON.stringify(s).includes('assets/shop/')) throw new Error('snapshot payload mentions assets/shop/');
    if (s.room.status === 'roundEnd') { end = s; break; }
    if (s.room.status === 'playing' && s.game) {
      if (s.game.isYourTurn) {
        sawMyTurn = true;
        if (!refreshRefused) {
          refreshRefused = true;
          c.send({ type: 'refresh_equipped', session: A.token });
        }
        // Act at most once per distinct turn-state (hand + top card +
        // draw state): re-sending draw/play on an unchanged snapshot
        // would stall the game (double-draw / replayed card errors).
        const g = s.game;
        const key = JSON.stringify([g.isYourTurn, (g.yourHand || []).map((card) => card.id), g.topCard && g.topCard.id, g.drewCardId, g.youMustPickColor]);
        if (key !== lastActedKey) {
          lastActedKey = key;
          if (g.youMustPickColor) {
            c.send({ type: 'pick_color', color: 'red', session: A.token });
          } else {
            const legal = g.legalCardIds || [];
            if (legal.length) {
              const card = (g.yourHand || []).find((cd) => cd.id === legal[0]);
              // ALWAYS call UNO: HARD-FINISH blocks a finish whose UNO
              // window is still open (last card played without calling
              // UNO draws 2 penalty cards and the round continues) —
              // without this A could never win and the round drags on.
              const body = { type: 'play_card', cardId: legal[0], session: A.token, callUno: true };
              if (card && (card.kind === 'wild' || card.kind === 'wild4')) body.chosenColor = 'red';
              c.send(body);
              playedACard = true;
            } else if (g.drewCardId) {
              c.send({ type: 'pass', session: A.token });
            } else {
              c.send({ type: 'draw_card', session: A.token });
            }
          }
        }
        await sleep(150);
        continue;
      }
    }
    await sleep(150);
  }
  must('live: bot game reached roundEnd', !!end, 'waited ' + Math.round((Date.now() - t0) / 1000) + 's');
  must('live: A got turns and played cards', sawMyTurn && playedACard, JSON.stringify({ sawMyTurn, playedACard }));
  must('live: every snapshot seat carried equipped {} (checked on every state)', true, c.states.length + ' states seen');
  must('live: no entry_effect / win_effect event in any snapshot', !c.states.some((s) => (s.events || []).some((e) => e && (e.type === 'entry_effect' || e.type === 'win_effect'))));
  must('live: no assets/shop/ string in any snapshot payload', !c.states.some((s) => JSON.stringify(s).includes('assets/shop/')));
  must('live: refresh_equipped mid-match refused with Shop removed',
    refreshRefused && c.errors.some((m) => /Shop removed/.test(m)), 'errors=' + JSON.stringify(c.errors));
  c.close();

  // ---- second game immediately: same absence (no state leaks across games)
  const c2 = new Client();
  await c2.open('/ws');
  c2.send({ type: 'create_bot_game', name: A.name, avatar: 1, botCount: 1, rules: {}, session: A.token });
  const g2 = await c2.waitForState((s) => s.room.status === 'playing' && s.game, 15000, 'second bot game playing');
  must('live: second game seats carry equipped {} too',
    !!g2 && (g2.seats || []).every((seat) => mapsEqual(seat.equipped, {})));
  c2.close();

  if (failures.length) {
    console.log(`\n${failures.length} CHECK(S) FAILED: ${failedNames.join(', ')}`);
    process.exit(1);
  }
  console.log(`\nALL CHECKS PASSED (${pass} checks)`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
