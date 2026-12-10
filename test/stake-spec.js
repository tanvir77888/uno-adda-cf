'use strict';
/*
 * Stake spec tests (owner, 2026-11-24):
 *   - stake tiers come from the admin app's stored config (served on
 *     /api/settings; defaults 500/1000/5000/10000/100000/500000/1000000)
 *     and the old 20/50/100/250 tiers are gone everywhere;
 *   - match-invite accept validates against the admin tier list;
 *   - friend rooms do NOT start until every selected seat is filled;
 *   - friend-room stake rounds settle by the STAKE SCOPE rule (owner
 *     correction, 2026-11-24 ~21:57): below 5 seats the first
 *     finisher is the ONLY winner and takes the WHOLE pot (server
 *     history deltas at 2 seats / 1M bet, 3 and 4 seats); at 5+
 *     seats two finishers split 60/40 (6 seats); 2v2 pays the
 *     winning team 100% of the pot;
 *   - an admin tier edit re-keys the matchmaker pools live;
 *   - the real client renders 7 tier cards, friend/bot stake chips,
 *     and the pot popup ceremony on a stake bot game.
 * v5.22 stake-rail-1 (owner incident 2026-11-25): the rail sweep —
 *   per-tier room bet = tier bet for every live configured tier
 *   [50k, 100k, 500k, 1M, 10M, 50M, 100M]; hardcore:100M caps the
 *   pot at 200M; v5.22 security: /api/wallet/adjust is debits-only
 *   (a client credit is rejected, debits clamp at -2B) and
 *   /api/stats/match is read-only (forged wins change nothing) —
 *   pots settle server-side at roundEnd by NET, and tests fund
 *   accounts through the in-game admin route instead; a 100M
 *   friend settle pays the whole 200M pot to the first finisher;
 *   a real client playing a 100M bot game sees the room bet
 *   (100M) and the wallet moves by the NET at roundEnd; XP
 *   multipliers exist for the new tiers.
 * v5.22 level refresh (owner report 2026-11-25): after a level-up
 *   lands on the server, the observer's cached level refreshes in
 *   place — the friends row shows LV 2 on the SAME page, no reload.
 * Runs last in run-local.sh (after admin-app.js, whose suite sets the
 * admin pass 'adminpass42' this suite logs in with) and restores the
 * default tiers before finishing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';
import { xpForMatch, STAKE_XP_MULT } from '../src/room.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const DEFAULT_TIERS = [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000];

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
let suffix = 700;
async function signup(tag) {
  suffix += 1;
  const phone = '017' + String(Number(stamp) + suffix).padStart(8, '0');
  const r = await req('POST', '/api/auth/signup', { phone, password: 'secret1', name: tag });
  if (r.status !== 200) throw new Error('signup failed for ' + tag + ': ' + JSON.stringify(r.body));
  return { token: r.body.token, profile: r.body.profile, phone };
}
// Live wallet balance for a test account (re-login reads profile.coins).
async function coinsOf(u) {
  const r = await req('POST', '/api/auth/login', { phone: u.phone, password: 'secret1' });
  return r.body && r.body.profile ? r.body.profile.coins : null;
}
// Top up a test account via the in-game admin route (v5.22: the
// client /api/wallet/adjust endpoint is debits-only, so tests can no
// longer credit themselves — the admin route is the only credit path).
async function topUp(adminToken, user, amount) {
  return req('POST', '/api/admin/users/adjust-coins', { phone: user.phone, amount }, adminToken);
}
// The in-game admin is the ADMIN_PHONE account (test env:
// 01711111111, created by test/admin.js with password 'secret1';
// sign it up here if this suite runs standalone before admin.js).
async function adminUserToken() {
  const r = await req('POST', '/api/auth/login', { phone: '01711111111', password: 'secret1' });
  if (r.status === 200) return r.body.token;
  const s = await req('POST', '/api/auth/signup', { phone: '01711111111', password: 'secret1', name: 'AdminBoss' });
  if (s.status !== 200) throw new Error('admin user login/signup failed: ' + JSON.stringify(s.body));
  return s.body.token;
}
// The owner's live configured tiers (v5.22 rail test sets these, then
// restores DEFAULT_TIERS so later suites see the usual 7).
const LIVE_TIERS = [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000];
async function befriend(a, b) {
  const r1 = await req('POST', '/api/friends/request', { playerId: b.profile.playerId }, a.token);
  if (r1.status !== 200) throw new Error('friend request failed: ' + JSON.stringify(r1.body));
  const r2 = await req('POST', '/api/friends/accept', { playerId: a.profile.playerId }, b.token);
  if (r2.status !== 200) throw new Error('friend accept failed: ' + JSON.stringify(r2.body));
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
  async waitFor(pred, timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (pred(this)) return; await sleep(60); }
    throw new Error('mm timeout: ' + label);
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

// ------------------------------------------------------------ 1. tiers on /api/settings
async function settingsTiersTest() {
  console.log('--- stake-spec: admin-config tiers served to the game');
  const r = await req('GET', '/api/settings');
  check('settings: stakeTiers are the owner defaults',
    r.status === 200 && JSON.stringify(r.body.stakeTiers) === JSON.stringify(DEFAULT_TIERS),
    JSON.stringify(r.body && r.body.stakeTiers));
}

// ------------------------------------------------------------ 2. invite validation
async function inviteValidationTest() {
  console.log('--- stake-spec: match-invite stake validation');
  const A = await signup('Inv A');
  const B = await signup('Inv B');
  await befriend(A, B);
  const sent = await req('POST', '/api/match-invite', { playerId: B.profile.playerId }, A.token);
  check('invite: send works', sent.status === 200 && !!sent.body.inviteId, JSON.stringify(sent.body));
  const id = sent.body.inviteId;
  const bad = await req('POST', '/api/match-invite/accept', { id, stake: 250 }, B.token);
  check('invite: old tier 250 is rejected', bad.status === 400, 'status=' + bad.status + ' ' + JSON.stringify(bad.body));
  const ok = await req('POST', '/api/match-invite/accept', { id, stake: 50000 }, B.token);
  check('invite: tier 50000 is accepted and reserves the room',
    ok.status === 200 && typeof ok.body.code === 'string' && ok.body.stake === 50000,
    'status=' + ok.status + ' ' + JSON.stringify(ok.body));
}

// ------------------------------------------------------------ 3. friend full-room gate
async function friendGateTest() {
  console.log('--- stake-spec: friend room starts only when FULL');
  const host = new Client(); await host.open();
  host.send({ type: 'create_room', name: 'GateHost', avatar: 0, mode: 'classic', maxSeats: 3, rules: {} });
  const created = await host.waitFor(s => s.room && s.room.status === 'waiting' && s.room.code, 6000, 'gate room created');
  const code = created.room.code;
  const g1 = new Client(); await g1.open('/ws/' + code);
  g1.send({ type: 'join_room', code, name: 'GateOne', avatar: 1 });
  await g1.waitFor(s => s.seats.length === 2, 6000, 'guest 1 seated');
  g1.send({ type: 'set_ready', ready: true });
  await host.waitFor(s => s.seats.every(x => x.isYou || x.ready), 6000, 'guest 1 ready');
  host.send({ type: 'start_game' });
  await sleep(600);
  check('gate: start refused at 2/3 seats with the fill message',
    host.errors.some(e => /পূর্ণ হয়নি/.test(e)) && host.latest.room.status === 'waiting',
    JSON.stringify(host.errors));
  const g2 = new Client(); await g2.open('/ws/' + code);
  g2.send({ type: 'join_room', code, name: 'GateTwo', avatar: 2 });
  await g2.waitFor(s => s.seats.length === 3, 6000, 'guest 2 seated');
  g2.send({ type: 'set_ready', ready: true });
  await host.waitFor(s => s.seats.every(x => x.isYou || x.ready), 6000, 'all ready');
  host.send({ type: 'start_game' });
  await host.waitFor(s => s.room.status === 'playing' && s.game, 8000, 'full room starts');
  check('gate: start succeeds at 3/3 seats', true);
  host.close(); g1.close(); g2.close();
}

// ------------------------------------------------------------ 4. stake settle at N seats (server history)
// STAKE SCOPE (owner, 2026-11-24 ~21:57): the finish-order split
// exists only at 5+ starting seats. wantFinishers is the expected
// finishOrder length (1 below 5 seats — the round ends at the first
// finisher; 2 at 5+). Deltas are net of each player's stake.
async function settleTest(seatCount, wantDeltas, opts = {}) {
  const bet = opts.bet || 50000;
  const mode = opts.mode || 'classic';
  const wantFinishers = opts.finishers != null ? opts.finishers : (seatCount >= 5 ? 2 : 1);
  const histMode = mode === '2v2' ? '2v2' : 'friends';
  console.log(`--- stake-spec: friend stake settle (${mode}, bet ${bet}) at ${seatCount} seats`);
  // opts.users: pre-created (and pre-funded) accounts to play with —
  // the v5.22 rail test funds its players to 101M before a 100M game.
  const users = opts.users ? [...opts.users] : [];
  for (let i = users.length; i < seatCount; i++) users.push(await signup('Settle' + seatCount + mode + '-' + i));
  const host = new Client(); await host.open();
  host.send({ type: 'create_room', name: users[0].profile.name, avatar: 0, mode, maxSeats: seatCount, bet, session: users[0].token, rules: {} });
  const created = await host.waitFor(s => s.room && s.room.status === 'waiting' && s.room.code, 8000, 'stake room created');
  const code = created.room.code;
  check(`settle${seatCount}${mode}: room carries bet ${bet}`, created.room.bet === bet, 'bet=' + created.room.bet);
  const clients = [host];
  for (let i = 1; i < seatCount; i++) {
    const c = new Client(); await c.open('/ws/' + code);
    c.send({ type: 'join_room', code, name: users[i].profile.name, avatar: i % 4, session: users[i].token });
    await c.waitFor(s => s.seats.length === i + 1, 8000, 'seat ' + i + ' filled');
    c.send({ type: 'set_ready', ready: true });
    clients.push(c);
  }
  await host.waitFor(s => s.seats.every(x => x.isYou || x.ready), 8000, 'all ready');
  host.send({ type: 'start_game' });
  const playing = await host.waitFor(s => s.room.status === 'playing' && s.game, 10000, 'stake round playing');
  check(`settle${seatCount}: round starts full`, playing.seats.length === seatCount);
  const drivers = clients.map(cl => autoPlay(cl, () => cl.latest && cl.latest.room.status === 'roundEnd', 300000));
  const ended = await host.waitFor(s => s.room.status === 'roundEnd', 300000, 'stake round ends');
  await Promise.race([Promise.all(drivers), sleep(1500)]);
  check(`settle${seatCount}${mode}: round ended with ${wantFinishers} finisher(s)`,
    // 2v2 matches end on team points: that lastRound shape carries
    // winnerSeatId, not a finishOrder list — assert the winner seat
    // there, the finish-order length everywhere else.
    mode === '2v2'
      ? !!(ended.lastRound && ended.lastRound.winnerSeatId)
      : Array.isArray(ended.lastRound.finishOrder) && ended.lastRound.finishOrder.length === wantFinishers,
    'finishOrder=' + JSON.stringify(ended.lastRound && ended.lastRound.finishOrder));
  clients.forEach(c => c.close());
  const deltas = [];
  for (const u of users) {
    let delta = null;
    for (let i = 0; i < 40 && delta === null; i++) {
      const r = await req('GET', '/api/history', null, u.token);
      const entry = r.body && Array.isArray(r.body.history) ? r.body.history.find(h => h.mode === histMode) : null;
      if (entry) delta = entry.coinsDelta; else await sleep(400);
    }
    deltas.push(delta);
  }
  const sorted = [...deltas].sort((x, y) => y - x);
  check(`settle${seatCount}${mode}: history deltas are exactly ${JSON.stringify(wantDeltas)}`,
    JSON.stringify(sorted) === JSON.stringify(wantDeltas),
    'deltas=' + JSON.stringify(deltas));
}

// ------------------------------------------------------------ 5. admin tier edit re-keys pools
async function adminLogin() {
  // Two suite-order realities: standalone, this suite sets the pass
  // itself ('adminpass42'); after test/admin-app.js, the pass has
  // been CHANGED to 'brandnew99' AND that suite ends by tripping the
  // login throttle on purpose (5 failures lock the key for 5 min).
  // The lock is checked before the pass, so probing while locked
  // records nothing — wait it out, then try both suite passes (at
  // most 2 wrong-pass records, safely under the 5-fail lock).
  const deadline = Date.now() + 6 * 60 * 1000;
  let triedSetup = false;
  while (Date.now() < deadline) {
    for (const pass of ['brandnew99', 'adminpass42']) {
      const r = await req('POST', '/api/admin/app/auth/login', { pass });
      if (r.status === 200) return r;
      if (r.status === 429) break; // locked — go wait, don't burn attempts
    }
    if (!triedSetup) {
      triedSetup = true;
      const s = await req('POST', '/api/admin/app/auth/setup', { pass: 'adminpass42' });
      if (s.status === 200) continue;
    }
    await sleep(15000);
  }
  return { status: 0, body: null };
}

async function adminTiersTest() {
  console.log('--- stake-spec: admin tier edit drives the matchmaker');
  const login = await adminLogin();
  check('admin: login with the suite pass', login.status === 200 && !!login.body.token, 'status=' + login.status);
  if (login.status !== 200) return;
  const T = login.body.token;
  const set = await req('POST', '/api/admin/app/stakes', { tiers: [700, 300] }, T);
  check('admin: custom tiers save (sorted)', set.status === 200 && JSON.stringify(set.body.tiers) === JSON.stringify([300, 700]),
    JSON.stringify(set.body));
  const pub = await req('GET', '/api/settings');
  check('admin: /api/settings now serves the custom tiers',
    JSON.stringify(pub.body.stakeTiers) === JSON.stringify([300, 700]), JSON.stringify(pub.body.stakeTiers));
  // Matchmaker follows the config: quick:300 pairs up, quick:500 is gone.
  const A = await signup('Tier A');
  const B = await signup('Tier B');
  const m1 = new MmClient(), m2 = new MmClient(), m3 = new MmClient();
  await m1.open(); await m2.open(); await m3.open();
  m1.find('quick:300', A.token, 2);
  m2.find('quick:300', B.token, 2);
  await m1.waitFor(x => x.matched, 6000, 'custom-tier pair matched');
  check('admin: quick:300 pool matches with pot 600', !!m1.matched && m1.matched.pot === 600,
    'pot=' + (m1.matched && m1.matched.pot));
  m3.find('quick:500', A.token, 2);
  await sleep(700);
  check('admin: quick:500 is no longer a pool', m3.errors.some(e => /Unknown matchmaking pool/.test(e)),
    JSON.stringify(m3.errors));
  m1.close(); m2.close(); m3.close();
  const restore = await req('POST', '/api/admin/app/stakes', { tiers: DEFAULT_TIERS }, T);
  const pub2 = await req('GET', '/api/settings');
  check('admin: default tiers restored',
    restore.status === 200 && JSON.stringify(pub2.body.stakeTiers) === JSON.stringify(DEFAULT_TIERS),
    JSON.stringify(pub2.body.stakeTiers));
}

// ------------------------------------------------------------ 8. v5.22 stake rail (100M tier)
async function botDeductionTest(adminToken) {
  console.log('--- stake-spec: 100M bot-game settles by NET at roundEnd (real client + WS driver)');
  // Part A — the real client creates the 100M bot game: the room bet
  // the client sees is the single source of truth.
  const U1 = await signup('RailBot');
  const top1 = await topUp(adminToken, U1, 150000000);
  check('rail-bot: funded to 151M', top1.status === 200 && top1.body.coins === 151000000, JSON.stringify(top1.body));
  const dom = makePage(U1.token);
  const doc = dom.window.document;
  try {
    await waitDom(dom, () => !$id(dom, 'view-home').classList.contains('hidden'), 12000, 'home shown (rail-bot)');
    doc.querySelector('.tile[data-tile="bots"]').click();
    await sleep(300);
    const chip = doc.querySelector('#bot-stakes [data-stake="100000000"]');
    check('rail-bot: bot stake chips include the 100M tier', !!chip);
    if (!chip) return;
    chip.click();
    await sleep(150);
    $id(dom, 'btn-bots').click();
    // The room bet the client sees — the single source of truth.
    const roomBet = await waitDom(dom, () => {
      try {
        const s = dom.window.eval('snap');
        return s && s.room && s.room.status === 'playing' ? s.room.bet : null;
      } catch { return null; }
    }, 20000, 'bot game playing (rail-bot)');
    check('rail-bot: room bet is 100M', roomBet === 100000000, 'bet=' + roomBet);
  } finally {
    dom.window.close();
  }
  // Part B — the same 100M bot game driven to roundEnd over WS (the
  // jsdom client never plays its own cards, so it would stall on the
  // AFK timer). v5.22: the client deducts NOTHING any more — the
  // server settles the NET at roundEnd: win +100M (200M pot minus
  // the 100M stake), loss -100M. From 151M that is 251M on a win,
  // 51M on a loss; the winner is read from the snapshot.
  // (Before the fix the client deducted -quick.bet and the wallet
  // clamp ate it to -4M, while the pot was only 4M — three numbers
  // for one stake.)
  const U2 = await signup('RailBot2');
  const top2 = await topUp(adminToken, U2, 150000000);
  check('rail-bot: WS driver funded to 151M', top2.status === 200 && top2.body.coins === 151000000, JSON.stringify(top2.body));
  const c = new Client(); await c.open();
  c.send({ type: 'create_bot_game', name: U2.profile.name, avatar: 0, session: U2.token, botCount: 1, difficulty: 'easy', quick: true, bet: 100000000, rules: {} });
  const playing = await c.waitFor(s => s.room && s.room.status === 'playing' && s.game, 10000, 'rail-bot WS game playing');
  check('rail-bot: WS bot game carries bet 100M', playing.room.bet === 100000000, 'bet=' + playing.room.bet);
  const driver = autoPlay(c, () => c.latest && c.latest.room.status === 'roundEnd', 300000);
  const ended = await c.waitFor(s => s.room.status === 'roundEnd', 300000, 'rail-bot bot game ends');
  await Promise.race([driver, sleep(1500)]);
  const mySeat = (ended.seats || []).find(s => s.isYou) || (ended.seats || []).find(s => s.name === U2.profile.name);
  const fo = (ended.lastRound && ended.lastRound.finishOrder) || [];
  const iWon = !!(mySeat && fo[0] === mySeat.id);
  check('rail-bot: round ended with a winner', fo.length >= 1, 'finishOrder=' + JSON.stringify(fo));
  c.close();
  const want = iWon ? 251000000 : 51000000;
  let coins = null;
  for (let i = 0; i < 40; i++) { coins = await coinsOf(U2); if (coins === want) break; await sleep(500); }
  check(`rail-bot: wallet moved by the NET at roundEnd (${iWon ? 'win +100M' : 'loss -100M'} = ${want})`, coins === want, 'coins=' + coins);
}

async function stakeRailTest() {
  console.log('--- stake-spec: v5.22 stake rail (100M tier, owner incident 2026-11-25)');
  const login = await adminLogin();
  check('rail: admin login', login.status === 200 && !!login.body.token, 'status=' + login.status);
  if (login.status !== 200) return;
  const T = login.body.token;
  const AT = await adminUserToken(); // in-game admin (funds test accounts)
  try {
    // XP multipliers for the new tiers (parent's suggested numbers —
    // flag for the owner to adjust; they are code, not admin settings).
    check('rail: STAKE_XP_MULT[10M] = 12', STAKE_XP_MULT[10000000] === 12, JSON.stringify(STAKE_XP_MULT));
    check('rail: STAKE_XP_MULT[50M] = 15', STAKE_XP_MULT[50000000] === 15);
    check('rail: STAKE_XP_MULT[100M] = 20', STAKE_XP_MULT[100000000] === 20);
    check('rail: 100M-tier win = (20+30)x20 = 1000 XP',
      xpForMatch({ mode: 'friends', bet: 100000000, won: true }) === 1000);
    check('rail: 10M-tier win = (20+30)x12 = 600 XP',
      xpForMatch({ mode: 'friends', bet: 10000000, won: true }) === 600);
    // The owner's live configured tiers.
    const set = await req('POST', '/api/admin/app/stakes', { tiers: LIVE_TIERS }, T);
    check('rail: live tiers saved', set.status === 200 && JSON.stringify(set.body.tiers) === JSON.stringify(LIVE_TIERS),
      JSON.stringify(set.body));
    const pub = await req('GET', '/api/settings');
    check('rail: /api/settings serves the live tiers',
      JSON.stringify(pub.body.stakeTiers) === JSON.stringify(LIVE_TIERS), JSON.stringify(pub.body.stakeTiers));
    // Per-tier regression: room bet = tier bet for every live
    // configured tier (1M is covered by the settle test in main).
    // No game is started — no coins move.
    for (const tier of [50000, 100000, 500000, 10000000, 50000000, 100000000]) {
      const U = await signup('Rail' + tier);
      const c = new Client(); await c.open();
      c.send({ type: 'create_room', name: U.profile.name, avatar: 0, mode: 'classic', maxSeats: 2, bet: tier, session: U.token, rules: {} });
      const created = await c.waitFor(s => s.room && s.room.status === 'waiting' && s.room.code, 8000, 'rail room bet ' + tier);
      check(`rail: room bet = tier bet (${tier})`, created.room.bet === tier, 'bet=' + created.room.bet);
      c.close();
    }
    // Hardcore cap: 100M stays the MAX even doubled — the pool must
    // pay a 200M pot (100M x 2 seats), never 400M.
    const H1 = await signup('RailH1'), H2 = await signup('RailH2');
    const m1 = new MmClient(), m2 = new MmClient();
    await m1.open(); await m2.open();
    m1.find('hardcore:100000000', H1.token, 2);
    m2.find('hardcore:100000000', H2.token, 2);
    await m1.waitFor(x => x.matched, 8000, 'hardcore:100M pair matched');
    check('rail: hardcore:100M pot is 200M (not 400M)',
      !!m1.matched && m1.matched.pot === 200000000, 'pot=' + (m1.matched && m1.matched.pot));
    m1.close(); m2.close();
    // Wallet adjust is debits-only now (v5.22 security): a client
    // credit is rejected and the balance is unchanged, a debit at
    // pot scale works, and a debit beyond the -2B clamp is rejected.
    const W = await signup('RailWallet');
    const fund = await topUp(AT, W, 100000000);
    check('rail: admin top-up funds W to 101M', fund.status === 200 && fund.body.coins === 101000000, JSON.stringify(fund.body));
    const top = await req('POST', '/api/wallet/adjust', { amount: 720000000, reason: 'test-topup' }, W.token);
    check('rail: /api/wallet/adjust rejects a client credit (+720M)',
      top.status === 400, JSON.stringify(top.body));
    check('rail: balance unchanged after the rejected credit', (await coinsOf(W)) === 101000000);
    const deb = await req('POST', '/api/wallet/adjust', { amount: -100000000, reason: 'test-debit' }, W.token);
    check('rail: /api/wallet/adjust debits the full -100M',
      deb.status === 200 && deb.body.coins === 1000000, JSON.stringify(deb.body));
    const fund2 = await topUp(AT, W, 2100000000);
    check('rail: admin top-up funds W to 2.101B', fund2.status === 200 && fund2.body.coins === 2101000000, JSON.stringify(fund2.body));
    const deb2 = await req('POST', '/api/wallet/adjust', { amount: -2000000000, reason: 'test-debit' }, W.token);
    check('rail: /api/wallet/adjust debits the full -2B (clamp boundary)',
      deb2.status === 200 && deb2.body.coins === 101000000, JSON.stringify(deb2.body));
    const deb3 = await req('POST', '/api/wallet/adjust', { amount: -2000000001, reason: 'test-debit-clamp' }, W.token);
    check('rail: /api/wallet/adjust rejects a debit beyond the -2B clamp',
      deb3.status === 400, JSON.stringify(deb3.body));
    // stats/match is read-only now (v5.22 security): a client-forged
    // won/coinsWon changes nothing — the server returns its own
    // authoritative totals (0 for a fresh account).
    const S = await signup('RailStats');
    const st = await req('POST', '/api/stats/match', { won: true, coinsWon: 720000000 }, S.token);
    check('rail: /api/stats/match ignores a forged 720M win',
      st.status === 200 && st.body.matches === 0 && st.body.wins === 0 && st.body.coinsWon === 0, JSON.stringify(st.body));
    // The real-client deduction at 100M (room bet = settled NET).
    await botDeductionTest(AT);
    // 100M friend settle, the owner's exact case at the top tier:
    // 2 players, winner takes the WHOLE 200M pot (net +100M),
    // loser gets nothing back (net -100M).
    const P1 = await signup('RailP1'), P2 = await signup('RailP2');
    for (const u of [P1, P2]) {
      const t = await topUp(AT, u, 100000000);
      check(`rail: funded ${u.profile.name} to 101M`, t.status === 200 && t.body.coins === 101000000, JSON.stringify(t.body));
    }
    await settleTest(2, [100000000, -100000000], { bet: 100000000, finishers: 1, users: [P1, P2] });
  } finally {
    const restore = await req('POST', '/api/admin/app/stakes', { tiers: DEFAULT_TIERS }, T);
    const pub2 = await req('GET', '/api/settings');
    check('rail: default tiers restored',
      restore.status === 200 && JSON.stringify(pub2.body.stakeTiers) === JSON.stringify(DEFAULT_TIERS),
      JSON.stringify(pub2.body.stakeTiers));
  }
}

// ------------------------------------------------------------ 9. v5.22 level refresh (no reload)
// One 2-player friend match at bet 500, played out by raw clients.
async function playFriendMatch(B, C, bet) {
  const host = new Client(); await host.open();
  host.send({ type: 'create_room', name: B.profile.name, avatar: 0, mode: 'classic', maxSeats: 2, bet, session: B.token, rules: {} });
  const created = await host.waitFor(s => s.room && s.room.status === 'waiting' && s.room.code, 8000, 'level-up room created');
  const code = created.room.code;
  const guest = new Client(); await guest.open('/ws/' + code);
  guest.send({ type: 'join_room', code, name: C.profile.name, avatar: 1, session: C.token });
  await guest.waitFor(s => s.seats.length === 2, 8000, 'level-up seat filled');
  guest.send({ type: 'set_ready', ready: true });
  await host.waitFor(s => s.seats.every(x => x.isYou || x.ready), 8000, 'level-up all ready');
  host.send({ type: 'start_game' });
  await host.waitFor(s => s.room.status === 'playing' && s.game, 10000, 'level-up round playing');
  const drivers = [host, guest].map(cl => autoPlay(cl, () => cl.latest && cl.latest.room.status === 'roundEnd', 300000));
  await host.waitFor(s => s.room.status === 'roundEnd', 300000, 'level-up round ends');
  await Promise.race([Promise.all(drivers), sleep(1500)]);
  host.close(); guest.close();
}
async function levelOf(playerId) {
  const r = await req('POST', '/api/levels', { playerIds: [playerId] });
  return r.body && r.body.levels ? r.body.levels[playerId] : null;
}
async function levelRefreshTest() {
  console.log('--- stake-spec: level-up refreshes in place, no reload (owner report 2026-11-25)');
  const A = await signup('LvlObs'), B = await signup('LvlUp'), C = await signup('LvlOpp');
  await befriend(A, B);
  const dom = makePage(A.token);
  const doc = dom.window.document;
  const rowText = () => {
    const row = [...doc.querySelectorAll('.friend-row')].find(r => r.textContent.includes('ID ' + B.profile.playerId));
    return row ? row.textContent : null;
  };
  try {
    await waitDom(dom, () => !$id(dom, 'view-home').classList.contains('hidden'), 12000, 'home shown (level-refresh)');
    doc.querySelector('.tile[data-tile="friends"]').click();
    await waitDom(dom, () => { const t = rowText(); return t && /LV 1/.test(t) ? t : null; }, 15000, "B shows LV 1 in A's friends list");
    check("refresh: B starts at LV 1 on A's page (cached)", /LV 1/.test(rowText() || ''));
    // Level B up on the server: a 50000-stake friend win is 250 XP
    // ((20+30)x5) — one win levels 1 -> 2; a loss is 100 XP,
    // so a few matches always suffice.
    let lvl = 1, games = 0;
    while (lvl < 2 && games < 6) {
      games++;
      await playFriendMatch(B, C, 50000);
      lvl = await levelOf(B.profile.playerId);
      console.log(`  match ${games}: B is now level ${lvl}`);
    }
    check('refresh: B levelled up to 2 on the server', lvl === 2, 'level=' + lvl + ' games=' + games);
    if (lvl !== 2) return;
    // The bug, reproduced live: without a reload A's page still shows
    // the cached LV 1 even though the server says 2.
    await sleep(500);
    check('refresh: before the refresh, A still sees stale LV 1 (the bug)',
      /LV 1/.test(rowText() || ''), rowText());
    await dom.window.__unoHub.refreshMatchLevels([B.profile.playerId]);
    await waitDom(dom, () => { const t = rowText(); return t && /LV 2/.test(t) ? t : null; }, 15000, 'B shows LV 2 after refresh');
    check('refresh: B shows LV 2 on the SAME page, no reload', /LV 2/.test(rowText() || ''), rowText());
  } finally {
    dom.window.close();
  }
}

// ------------------------------------------------------------ 6. real client: pickers + pot popup
function makePage(token) {
  const store = new Map();
  if (token) store.set('uno-adda-session', token);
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
  const script = dom.window.document.createElement('script');
  script.textContent = appJs;
  dom.window.document.head.appendChild(script);
  return dom;
}
const $id = (dom, id) => dom.window.document.getElementById(id);
async function waitDom(dom, fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); }
  throw new Error('timeout waiting (dom): ' + label);
}

async function clientSurfaceTest() {
  console.log('--- stake-spec: client pickers + pot popup (real client, real server)');
  const U = await signup('Popup Pia');
  const dom = makePage(U.token);
  const doc = dom.window.document;
  try {
    await waitDom(dom, () => !$id(dom, 'view-home').classList.contains('hidden'), 12000, 'home shown');
    // The picker renders the client defaults (now 7 tiers) until the
    // /api/settings fetch lands, then the 7 server tiers — wait for it
    // to settle before asserting.
    const tiers = await waitDom(dom, () => {
      const t = doc.querySelectorAll('#tier-list .tier');
      return t.length === 7 ? t : null;
    }, 8000, 'tier list settles at 7');
    check('client: quick picker renders the 7 admin tiers', tiers.length === 7, 'n=' + tiers.length);
    check('client: first tier is stake-50000', !!doc.querySelector('.tier[data-tier="stake-50000"]'));
    check('client: no old tier amounts in the picker',
      ![...tiers].some(t => ['20', '50', '100', '250'].includes(t.dataset.tier.replace('stake-', ''))));
    doc.querySelector('.tile[data-tile="friends"]').click();
    await sleep(300);
    const fChips = doc.querySelectorAll('#friend-stakes [data-stake]');
    check('client: friend stake chips = free + 7 tiers', fChips.length === 8 && fChips[0].dataset.stake === '0',
      'n=' + fChips.length);
    doc.querySelector('[data-back]').click();
    await sleep(200);
    doc.querySelector('.tile[data-tile="bots"]').click();
    await sleep(300);
    const bChips = doc.querySelectorAll('#bot-stakes [data-stake]');
    check('client: bot stake chips = free + 7 tiers', bChips.length === 8 && bChips[0].dataset.stake === '0',
      'n=' + bChips.length);
    doc.querySelector('#bot-stakes [data-stake="50000"]').click();
    await sleep(150);
    check('client: bot stake note shows the pot, winner-takes-all (bot tables are <5 seats)',
      /150k/.test($id(dom, 'bot-stake-note').textContent) && /পুরো পট/.test($id(dom, 'bot-stake-note').textContent)
        && !/৬০%/.test($id(dom, 'bot-stake-note').textContent),
      $id(dom, 'bot-stake-note').textContent);
    $id(dom, 'btn-bots').click();
    const popKey = await waitDom(dom, () => doc.body.dataset.potPop || null, 20000, 'pot popup fired');
    check('client: pot popup fired for the stake bot game', !!popKey, 'key=' + popKey);
    const chips = doc.querySelectorAll('#pot-pop-coins .pot-chip');
    check('client: pot popup shows one coin chip per player (3 seats)', chips.length === 3, 'n=' + chips.length);
    const total = await waitDom(dom, () => ($id(dom, 'pot-pop-total').textContent === '150k' ? '150k' : null), 8000, 'pot total counts up');
    check('client: pot total counts up to 150k (50000 x 3)', total === '150k',
      'total=' + $id(dom, 'pot-pop-total').textContent);
  } finally {
    dom.window.close();
  }
}

// ------------------------------------------------------------ 7. static: old tiers gone + release plumbing
function staticTest() {
  console.log('--- stake-spec: static surface');
  check('static: app.js carries no old tier list', !appJs.includes('[20, 50, 100, 250]'));
  check('static: index.html carries no old invite stake buttons',
    !html.includes('data-stake="20"') && !html.includes('data-stake="250"'));
  check('static: pot popup markup exists', html.includes('id="pot-pop"') && html.includes('id="pot-pop-total"'));
  check('static: release plumbing (SW v56 / app 5.26.13 / build sheru-house-1)',
    swJs.includes("uno-adda-v56") && appJs.includes("APP_VERSION = '5.26.13'") &&
    appJs.includes("CLIENT_BUILD = 'sheru-house-1'") && html.includes('content="sheru-house-1"'));
  // v5.22 rail: the results text reads the ROOM bet, so after the fix
  // it agrees with the deduction automatically — never quick.bet.
  check('static: results lose-lines read msg.room.bet (not quick.bet)',
    appJs.includes('your ${fmtCoins(msg.room.bet)} coins are gone') &&
    !/coins are gone[^`]*quick\.bet/.test(appJs));
  // v5.22 security: the client deducts NOTHING — the server settles the
  // room bet at round end. The old assertion (roomBet = msg.room.bet ||
  // quick.bet) is superseded: that line was the client-posted deduction
  // the wallet-security fix removed (a client-posted credit was an open
  // mint). Pin the new shape instead: deductLiveStake still names the
  // room bet as the single source of truth but issues no wallet call.
  const deductStart = appJs.indexOf('function deductLiveStake(msg) {');
  const deductBody = appJs.slice(deductStart, appJs.indexOf('\n}\n', deductStart) + 3);
  check('static: deductLiveStake makes no wallet call (server settles)',
    deductStart >= 0 && deductBody.includes('msg.room.bet') &&
    !deductBody.includes('const roomBet') &&
    !deductBody.includes('apiWalletAdjust') && !deductBody.includes('/api/wallet'));
}

async function main() {
  await settingsTiersTest();
  await inviteValidationTest();
  await friendGateTest();
  // (a) the owner's exact case: 2-player 1,000,000 friend stake —
  // the winner is credited the full 2,000,000 pot (net +1,000,000),
  // the loser gets nothing back (net −1,000,000).
  await settleTest(2, [1000000, -1000000], { bet: 1000000, finishers: 1 });
  // (b) 3- and 4-player stake rounds end at the first finisher with
  // the whole pot (bet 50000: pots 150000 / 200000).
  await settleTest(3, [100000, -50000, -50000], { finishers: 1 });
  await settleTest(4, [150000, -50000, -50000, -50000], { finishers: 1 });
  // (c) 5+ seats unchanged: two finishers, 60/40 (pot 300000).
  await settleTest(6, [130000, 70000, -50000, -50000, -50000, -50000], { finishers: 2 });
  // (d) 2v2 stake: the winning team takes 100% of the 200000 pot —
  // 100000 each (net +50000), losers −50000.
  await settleTest(4, [50000, 50000, -50000, -50000], { mode: '2v2', finishers: 1 });
  await adminTiersTest();
  await stakeRailTest();
  await levelRefreshTest();
  await clientSurfaceTest();
  staticTest();
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
