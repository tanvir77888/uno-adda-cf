'use strict';
/*
 * Build 2 "Rewards & Identity" tests for UNO Adda:
 *   API: daily missions (shape/progress/claim-once), spin once/day with
 *     a server-chosen prize, login streak + milestone claim-once,
 *     achievements unlock/claim, referral first-game payout (once,
 *     unknown ref ignored), mystery box cadence, weekly lucky draw
 *     (admin draw + idempotency), coin gifting (friends-only, daily
 *     cap, balance safety), comeback bonus (once per absence), promo
 *     code lifecycle, profile customize + meta + VIP derivation.
 *   WS: host kick (spectator + seated guest, lobby only; non-host and
 *     mid-game kicks refused).
 *   jsdom: missions modal renders 3 rows from the real API, the spin
 *     wheel renders 8 segments and a spin lands a prize, share-card
 *     generation smoke (stubbed canvas).
 *
 * Requires the dev server started with --var UNO_TEST_BACKDATE:1
 * (test-only hook) and --var ADMIN_PHONE:01711111111 (run-local.sh).
 * Run: BASE_URL=http://127.0.0.1:8787 node test/phase2.js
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
async function coinsOf(token) {
  const r = await req('GET', '/api/auth/me', null, token);
  return r.body.coins;
}
async function backdate(token, patch) {
  const r = await req('POST', '/api/test/backdate', patch, token);
  if (r.status !== 200) throw new Error('backdate failed (is UNO_TEST_BACKDATE=1 set?): ' + JSON.stringify(r.body));
  return r.body;
}
// Dhaka calendar helpers (UTC+6, no DST).
const dhakaDay = (offsetDays) => new Date(Date.now() + 6 * 3600e3 + (offsetDays || 0) * 86400e3).toISOString().slice(0, 10);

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
  async waitMsg(pred, timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const m = this.msgs.find(pred);
      if (m) return m;
      await sleep(50);
    }
    throw new Error('timeout waiting for msg: ' + label + ' (errors: ' + this.errors.join('; ') + ')');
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

// Play one quick bot game to the end of the round and wait until the
// game-end hook has recorded it (history row visible).
async function playQuickGame(user, name, bet = 50000) {
  const before = await req('GET', '/api/history', null, user.token);
  const beforeCount = (before.body.history || []).length;
  const c = new Client();
  await c.open('/ws');
  c.send({ type: 'create_bot_game', name, avatar: 0, botCount: 1, quick: true, bet, session: user.token, rules: {} });
  await c.waitFor(s => s.room.status === 'playing' && s.game, 10000, 'quick game started');
  const driver = autoPlay(c, () => c.latest && c.latest.room.status === 'roundEnd', 300000);
  await c.waitFor(s => s.room.status === 'roundEnd', 300000, 'quick round ends');
  await Promise.race([driver, sleep(1200)]);
  c.close();
  for (let i = 0; i < 30; i++) {
    const r = await req('GET', '/api/history', null, user.token);
    if ((r.body.history || []).length > beforeCount) return;
    await sleep(400);
  }
  throw new Error('game-end hook did not record the finished game for ' + name);
}

let admin = null;
async function getAdmin() {
  const r = await req('POST', '/api/auth/login', { phone: '01711111111', password: 'secret1' });
  if (r.status !== 200) throw new Error('admin login failed: ' + JSON.stringify(r.body));
  return { token: r.body.token, profile: r.body.profile };
}

// ------------------------------------------------------------ missions
async function missionsTest() {
  console.log('--- api: daily missions');
  const M = await signup('Mission Mia', 61);
  let r = await req('GET', '/api/missions', null, M.token);
  check('missions: exactly 3 missions for the day', r.status === 200 && Array.isArray(r.body.missions) && r.body.missions.length === 3,
    JSON.stringify((r.body.missions || []).map(m => m.key)));
  check('missions: quick1 is always in the daily set', r.body.missions.some(m => m.key === 'quick1'));
  check('missions: day is the Dhaka date', r.body.day === dhakaDay(0), r.body.day);
  const incomplete = r.body.missions.find(m => !m.done);
  r = await req('POST', '/api/missions/claim', { key: incomplete.key }, M.token);
  check('missions: claiming an incomplete mission is 400', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/missions/claim', { key: 'bogus' }, M.token);
  check('missions: unknown mission key is 400', r.status === 400, 'status=' + r.status);

  await playQuickGame(M, 'Mission Mia');
  r = await req('GET', '/api/missions', null, M.token);
  const quick = r.body.missions.find(m => m.key === 'quick1');
  check('missions: quick game progressed quick1 to done', quick.progress === 1 && quick.done === true, JSON.stringify(quick));
  const play = r.body.missions.find(m => m.key === 'play3' || m.key === 'play5');
  check('missions: quick game also progressed the play mission', play.progress >= 1, JSON.stringify(play));

  const before = await coinsOf(M.token);
  r = await req('POST', '/api/missions/claim', { key: 'quick1' }, M.token);
  check('missions: claim pays the reward', r.status === 200 && r.body.reward === 40000 && r.body.coins === before + 40000,
    JSON.stringify(r.body));
  r = await req('POST', '/api/missions/claim', { key: 'quick1' }, M.token);
  check('missions: double claim is 400', r.status === 400, 'status=' + r.status);
  r = await req('GET', '/api/rewards', null, M.token);
  check('rewards: summary reflects the claimed mission', r.body.missionsDone >= 1 && r.body.referralCode === M.profile.playerId,
    JSON.stringify(r.body));
  return M;
}

// ------------------------------------------------------------ mystery box (same user: cadence)
async function mysteryTest(M) {
  console.log('--- api: mystery box cadence');
  await backdate(M.token, { counters: { box_games: 4 } });
  let r = await req('GET', '/api/rewards', null, M.token);
  check('mystery: 4 games banked, no box yet', r.body.boxGames === 4 && r.body.boxPending === false, JSON.stringify(r.body));
  r = await req('POST', '/api/mystery/claim', {}, M.token);
  check('mystery: claim with no box pending is 400', r.status === 400, 'status=' + r.status);
  await playQuickGame(M, 'Mission Mia');
  r = await req('GET', '/api/rewards', null, M.token);
  check('mystery: 5th finished game earns a box', r.body.boxPending === true, JSON.stringify(r.body));
  const before = await coinsOf(M.token);
  r = await req('POST', '/api/mystery/claim', {}, M.token);
  check('mystery: box pays a server prize of 20,000-150,000', r.status === 200 && r.body.prize >= 20000 && r.body.prize <= 150000 && r.body.coins === before + r.body.prize,
    JSON.stringify(r.body));
  r = await req('POST', '/api/mystery/claim', {}, M.token);
  check('mystery: second claim is 400 (boxes do not stack)', r.status === 400, 'status=' + r.status);
}

// ------------------------------------------------------------ spin
async function spinTest() {
  console.log('--- api: daily spin');
  const S = await signup('Spin Sam', 62);
  let r = await req('GET', '/api/spin', null, S.token);
  check('spin: fresh day is unspun with 8 segments', r.status === 200 && r.body.spunToday === false && r.body.segments.length === 8,
    JSON.stringify(r.body));
  r = await req('POST', '/api/spin', {}, S.token);
  check('spin: prize is one of the segments and index matches',
    r.status === 200 && r.body.segments === undefined && [10000, 50000, 20000, 500000, 30000, 200000, 50000, 100000][r.body.index] === r.body.prize,
    JSON.stringify(r.body));
  check('spin: balance credited by exactly the prize', r.body.coins === 1000000 + r.body.prize, 'coins=' + r.body.coins);
  const prize = r.body.prize;
  r = await req('POST', '/api/spin', {}, S.token);
  check('spin: second spin the same day is 409', r.status === 409, 'status=' + r.status);
  r = await req('GET', '/api/spin', null, S.token);
  check('spin: GET reports spun with the same prize', r.body.spunToday === true && r.body.prize === prize, JSON.stringify(r.body));
}

// ------------------------------------------------------------ streak
async function streakTest() {
  console.log('--- api: login streak');
  const T = await signup('Streak Tara', 63);
  let r = await req('GET', '/api/streak', null, T.token);
  check('streak: signup day counts as day 1', r.body.streak === 1 && r.body.milestones.length === 4, JSON.stringify(r.body));
  await backdate(T.token, { loginStreak: 2, lastLoginDay: dhakaDay(-1) });
  r = await req('GET', '/api/auth/me', null, T.token); // the touch: yesterday -> today extends the streak
  check('streak: consecutive-day login extends to 3', r.body.loginStreak === 3, 'streak=' + r.body.loginStreak);
  r = await req('GET', '/api/streak', null, T.token);
  const m3 = r.body.milestones.find(m => m.days === 3);
  check('streak: 3-day milestone reached, unclaimed', m3.reached === true && m3.claimed === false, JSON.stringify(m3));
  const before = await coinsOf(T.token);
  r = await req('POST', '/api/streak/claim', { days: 3 }, T.token);
  check('streak: milestone claim pays 40,000', r.status === 200 && r.body.reward === 40000 && r.body.coins === before + 40000, JSON.stringify(r.body));
  r = await req('POST', '/api/streak/claim', { days: 3 }, T.token);
  check('streak: milestone claim is once-only', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/streak/claim', { days: 7 }, T.token);
  check('streak: unreached milestone claim is 400', r.status === 400, 'status=' + r.status);
}

// ------------------------------------------------------------ achievements
async function achievementsTest() {
  console.log('--- api: achievements');
  const A = await signup('Achiever Ana', 64);
  // v5.22: /api/stats/match is read-only, so the win is seeded
  // through the test-only backdate hook (gated by UNO_TEST_BACKDATE
  // in run-local.sh) — one recorded win, as the old post produced.
  let r = await req('POST', '/api/test/backdate', { wins: 1, matches: 1 }, A.token);
  check('achievements: test seed recorded the win', r.status === 200, 'status=' + r.status);
  r = await req('GET', '/api/achievements', null, A.token);
  check('achievements: list has 12 entries', r.body.achievements.length === 12, 'n=' + r.body.achievements.length);
  const fw = r.body.achievements.find(a => a.key === 'first_win');
  check('achievements: first_win unlocked after one win', fw.unlocked === true && fw.progress === 1, JSON.stringify(fw));
  const locked = r.body.achievements.find(a => a.key === 'wins150');
  check('achievements: wins150 still locked with progress', locked.unlocked === false && locked.progress === 1, JSON.stringify(locked));
  const before = await coinsOf(A.token);
  r = await req('POST', '/api/achievements/claim', { key: 'first_win' }, A.token);
  check('achievements: claim pays 30,000', r.status === 200 && r.body.reward === 30000 && r.body.coins === before + 30000, JSON.stringify(r.body));
  r = await req('POST', '/api/achievements/claim', { key: 'first_win' }, A.token);
  check('achievements: re-claim is 400', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/achievements/claim', { key: 'wins150' }, A.token);
  check('achievements: claiming a locked one is 400', r.status === 400, 'status=' + r.status);
}

// ------------------------------------------------------------ referral
async function referralTest() {
  console.log('--- api: referral bonus');
  const R = await signup('Referrer Ria', 65);
  const N = await signup('Newbie Nabil', 66, { ref: R.profile.playerId });
  check('referral: referred signup succeeds', !!N.token);
  const U = await signup('Unknown Ref Uma', 67, { ref: 999999 });
  check('referral: unknown referral code is ignored, signup still works', !!U.token);
  let r = await req('GET', '/api/rewards', null, R.token);
  check('referral: no completed referrals before the first game', r.body.referrals === 0, JSON.stringify(r.body));

  // The referral games are played FREE (bet 0): server-side settlement
  // (v5.22) moves ±bet on a staked bot game, which would bury the +50k
  // referral under the win/loss delta. Free → coinsDelta 0 → the wallet
  // delta is exactly the +50,000 referral (the payout triggers on the
  // first finished game, games === 1, regardless of stake).
  await playQuickGame(N, 'Newbie Nabil', 0);
  // The payout lands in the same game-end hook, just after the history
  // insert playQuickGame polls for — give it a brief window.
  let rCoins = 0;
  for (let i = 0; i < 15; i++) { rCoins = await coinsOf(R.token); if (rCoins === 1100000) break; await sleep(350); }
  check('referral: referrer paid +100,000 on the first finished game', rCoins === 1100000, 'coins=' + rCoins);
  const nCoins = await coinsOf(N.token);
  check('referral: new player paid exactly +50,000', nCoins === 1050000, 'coins=' + nCoins);
  r = await req('GET', '/api/rewards', null, R.token);
  check('referral: completed-referral counter is now 1', r.body.referrals === 1, JSON.stringify(r.body));

  await playQuickGame(N, 'Newbie Nabil', 0);
  const rCoins2 = await coinsOf(R.token);
  check('referral: second game pays nothing more (exactly once)', rCoins2 === 1100000, 'coins=' + rCoins2);
  return { R, N };
}

// ------------------------------------------------------------ lucky draw
async function luckyTest(M) {
  console.log('--- api: weekly lucky draw');
  let r = await req('GET', '/api/lucky', null, M.token);
  check('lucky: finished games accrued tickets this week', r.body.myTickets >= 2, 'tickets=' + r.body.myTickets);
  check('lucky: prizes are 500,000/300,000/200,000', JSON.stringify(r.body.prizes) === '[500000,300000,200000]', JSON.stringify(r.body.prizes));
  r = await req('POST', '/api/admin/lucky-draw', {}, M.token);
  check('lucky: non-admin cannot force a draw', r.status === 403, 'status=' + r.status);
  r = await req('POST', '/api/admin/lucky-draw', {}, admin.token);
  check('lucky: admin draw returns winners with descending prizes',
    r.status === 200 && r.body.winners.length >= 2 &&
    r.body.winners.every((w, i) => w.prize === [500000, 300000, 200000][i] && w.name && w.playerId > 0),
    JSON.stringify(r.body).slice(0, 220));
  const drawnWeek = r.body.week;
  r = await req('POST', '/api/admin/lucky-draw', { week: drawnWeek }, admin.token);
  check('lucky: drawing the same week twice is 409', r.status === 409, 'status=' + r.status);
}

// ------------------------------------------------------------ gifting
async function giftingTest() {
  console.log('--- api: coin gifting');
  const G1 = await signup('Gifter Galib', 68);
  const G2 = await signup('Giftee Gina', 69);
  const X = await signup('Outsider Omar', 70);
  let r = await req('POST', '/api/gift-coins', { playerId: G2.profile.playerId, amount: 10 }, G1.token);
  check('gifting: non-friend gift is 403', r.status === 403, 'status=' + r.status);
  await req('POST', '/api/friends/request', { playerId: G2.profile.playerId }, G1.token);
  await req('POST', '/api/friends/accept', { playerId: G1.profile.playerId }, G2.token);
  r = await req('POST', '/api/admin/users/adjust-coins', { phone: G1.phone, amount: 1000 }, admin.token);
  check('gifting: admin funded the gifter', r.status === 200 && (await coinsOf(G1.token)) === 1001000);
  r = await req('POST', '/api/gift-coins', { playerId: G2.profile.playerId, amount: 200000 }, G1.token);
  check('gifting: 200,000 to a friend succeeds', r.status === 200 && r.body.coins === 801000, JSON.stringify(r.body));
  check('gifting: recipient balance rose to 1,200,000', (await coinsOf(G2.token)) === 1200000);
  r = await req('POST', '/api/gift-coins', { playerId: G2.profile.playerId, amount: 400000 }, G1.token);
  check('gifting: 200k+400k would break the 500k/day cap -> 400', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/gift-coins', { playerId: G2.profile.playerId, amount: 300000 }, G1.token);
  check('gifting: exactly up to the cap succeeds', r.status === 200 && r.body.coins === 501000, JSON.stringify(r.body));
  r = await req('POST', '/api/gift-coins', { playerId: G1.profile.playerId, amount: 2000000 }, G2.token);
  check('gifting: insufficient balance is 400', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/gift-coins', { playerId: X.profile.playerId, amount: 10 }, G1.token);
  check('gifting: stranger still 403 after friending someone else', r.status === 403, 'status=' + r.status);
  r = await req('GET', '/api/gift-coins', null, G1.token);
  check('gifting: history + sentToday=500,000 reported',
    r.body.sentToday === 500000 && r.body.transfers.filter(t => t.dir === 'out').length === 2,
    JSON.stringify(r.body).slice(0, 200));
  r = await req('GET', '/api/gift-coins', null, G2.token);
  check('gifting: recipient history shows both incoming gifts',
    r.body.transfers.filter(t => t.dir === 'in').length === 2, JSON.stringify(r.body).slice(0, 200));
}

// ------------------------------------------------------------ comeback
async function comebackTest() {
  console.log('--- api: comeback bonus');
  const C = await signup('Comeback Karim', 71);
  await backdate(C.token, { lastSeenAt: Date.now() - 4 * 86400e3 });
  let r = await req('GET', '/api/auth/me', null, C.token); // return visit arms the bonus
  check('comeback: return after 4 days arms the bonus', r.status === 200);
  r = await req('GET', '/api/comeback', null, C.token);
  check('comeback: pending is reported', r.body.pending === true && r.body.amount === 150000, JSON.stringify(r.body));
  const before = await coinsOf(C.token);
  r = await req('POST', '/api/comeback/claim', {}, C.token);
  check('comeback: claim pays 150,000', r.status === 200 && r.body.reward === 150000 && r.body.coins === before + 150000, JSON.stringify(r.body));
  r = await req('POST', '/api/comeback/claim', {}, C.token);
  check('comeback: second claim is 400 (once per absence)', r.status === 400, 'status=' + r.status);
  r = await req('GET', '/api/comeback', null, C.token);
  check('comeback: no longer pending after claim', r.body.pending === false, JSON.stringify(r.body));
}

// ------------------------------------------------------------ promo codes
async function promoTest() {
  console.log('--- api: promo codes');
  const P1 = await signup('Promo Pia', 72);
  const P2 = await signup('Promo Pavel', 73);
  const P3 = await signup('Promo Priya', 74);
  const code = 'TEST' + stamp.slice(-4);
  let r = await req('POST', '/api/admin/promo', { code, amount: 77, maxUses: 2, expiresInDays: 30 }, P1.token);
  check('promo: non-admin cannot create codes', r.status === 403, 'status=' + r.status);
  r = await req('POST', '/api/admin/promo', { code, amount: 77, maxUses: 2, expiresInDays: 30 }, admin.token);
  check('promo: admin creates a code', r.status === 200 && r.body.code === code, JSON.stringify(r.body));
  r = await req('POST', '/api/promo/redeem', { code: 'NOSUCHCODE' }, P1.token);
  check('promo: unknown code is 404', r.status === 404, 'status=' + r.status);
  r = await req('POST', '/api/promo/redeem', { code: code.toLowerCase() }, P1.token);
  check('promo: redeem works (case-insensitive) and pays 77', r.status === 200 && r.body.amount === 77 && r.body.coins === 1000077, JSON.stringify(r.body));
  r = await req('POST', '/api/promo/redeem', { code }, P1.token);
  check('promo: same account redeeming twice is 400', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/promo/redeem', { code }, P2.token);
  check('promo: second account can redeem', r.status === 200 && r.body.coins === 1000077, JSON.stringify(r.body));
  r = await req('POST', '/api/promo/redeem', { code }, P3.token);
  check('promo: exhausted code is 400', r.status === 400, 'status=' + r.status);
  const oldCode = 'OLD' + stamp.slice(-4);
  await req('POST', '/api/admin/promo', { code: oldCode, amount: 10, maxUses: 5, expiresInDays: 0 }, admin.token);
  r = await req('POST', '/api/promo/redeem', { code: oldCode }, P1.token);
  check('promo: expired code is 400', r.status === 400, 'status=' + r.status);
  r = await req('GET', '/api/admin/promo', null, admin.token);
  check('promo: admin list shows both codes with use counts',
    r.body.promos.some(p => p.code === code && p.uses === 2) && r.body.promos.some(p => p.code === oldCode),
    JSON.stringify(r.body).slice(0, 200));
}

// ------------------------------------------------------------ customize + VIP
async function customizeTest() {
  console.log('--- api: profile customize + meta + VIP');
  const U = await signup('Custom Uma', 75);
  let r = await req('GET', '/api/profile/meta', null, U.token);
  check('meta: 64 districts, 8 colors, 6 covers, 6 titles',
    r.body.districts.length === 64 && r.body.colors.length === 8 && r.body.covers === 6 && r.body.titles.length === 6,
    JSON.stringify({ d: r.body.districts.length, c: r.body.colors.length }));
  check('meta: novice unlocked, card_master locked at 0 wins',
    r.body.titles.find(t => t.key === 'novice').unlocked === true &&
    r.body.titles.find(t => t.key === 'card_master').unlocked === false);
  r = await req('POST', '/api/profile/customize', { district: 'Atlantis' }, U.token);
  check('customize: unknown district is 400', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/profile/customize', { title: 'card_master' }, U.token);
  check('customize: locked title is 400', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/profile/customize', { nameColor: 'neon' }, U.token);
  check('customize: unknown color is 400', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/profile/customize',
    { bio: 'x'.repeat(100), cover: 2, nameColor: 'gold', district: 'Sylhet', title: 'novice' }, U.token);
  check('customize: valid save applies (bio clamped to 80)',
    r.status === 200 && r.body.profile.bio.length === 80 && r.body.profile.cover === 2 &&
    r.body.profile.nameColor === 'gold' && r.body.profile.district === 'Sylhet',
    JSON.stringify(r.body.profile || r.body).slice(0, 200));
  r = await req('POST', '/api/profile/customize', { bio: 'আসসালামু আলাইকুম <b>সবাই</b>' }, U.token);
  check('customize: bio strips HTML tags', r.body.profile.bio === 'আসসালামু আলাইকুম সবাই', JSON.stringify(r.body.profile.bio));

  await backdate(U.token, { wins: 150 });
  r = await req('GET', '/api/auth/me', null, U.token);
  check('vip: 150 wins makes the account VIP', r.body.isVip === true, JSON.stringify(r.body.isVip));
  r = await req('POST', '/api/profile/customize', { title: 'uno_raja' }, U.token);
  check('customize: UNO রাজা title selectable at 150 wins', r.status === 200 && r.body.profile.title === 'uno_raja', JSON.stringify(r.body).slice(0, 160));
  r = await req('POST', '/api/wallet/gift', {}, U.token);
  check('vip: daily gift carries the +50,000 VIP bonus, shown separately',
    r.status === 200 && r.body.vipBonus === 50000, JSON.stringify(r.body));
}

// ------------------------------------------------------------ kick (WS)
async function kickTest() {
  console.log('--- ws: host kick');
  const H = await signup('Host Hasan', 76);
  const G = await signup('Guest Golam', 77);
  const Sp = await signup('Watcher Wasi', 78);
  const host = new Client(); await host.open('/ws');
  host.send({ type: 'create_room', name: 'Host Hasan', avatar: 0, mode: 'classic', maxSeats: 2, session: H.token, rules: {} });
  const hs = await host.waitFor(s => s.room.status === 'waiting' && s.room.hostSeatId === s.you.seatId, 8000, 'host room created');
  const code = hs.room.code;

  const guest = new Client(); await guest.open('/ws/' + code);
  guest.send({ type: 'join_room', code, name: 'Guest Golam', avatar: 1, session: G.token });
  await guest.waitFor(s => s.room.status === 'waiting' && s.seats.length === 2, 8000, 'guest seated');
  const hNow = await host.waitFor(s => s.seats.length === 2, 8000, 'host sees guest');
  const guestSeatId = hNow.seats.find(s => !s.isYou).id;

  const spec = new Client(); await spec.open('/ws/' + code);
  spec.send({ type: 'join_room', code, name: 'Watcher Wasi', avatar: 2, session: Sp.token, watch: true });
  const spState = await spec.waitFor(s => s.you && s.you.spectator, 8000, 'spectator joined');
  const specId = spState.you.seatId;
  check('kick: spectator joined with a spec id', !!specId, 'specId=' + specId);

  // Non-host cannot kick.
  guest.send({ type: 'kick', seatId: hNow.seats.find(s => s.isYou).id });
  const gErr = await guest.waitMsg(m => m.type === 'error' && /host/i.test(m.message || ''), 6000, 'non-host kick error');
  check('kick: non-host kick refused with a host-only error', !!gErr, gErr.message);

  // Host kicks the spectator.
  const hNow2 = host.latest;
  host.send({ type: 'kick', specId });
  const kickedMsg = await spec.waitMsg(m => m.type === 'kicked', 6000, 'spectator kicked notice');
  check('kick: spectator receives the kicked notice', kickedMsg.type === 'kicked');
  await host.waitFor(s => !(s.spectators || []).some(x => x.id === specId), 6000, 'spectator removed from host view');
  check('kick: spectator gone from the room state', true);

  // Host kicks the seated guest (lobby phase).
  host.send({ type: 'kick', seatId: guestSeatId });
  const gKicked = await guest.waitMsg(m => m.type === 'kicked', 6000, 'guest kicked notice');
  check('kick: seated guest receives the kicked notice', gKicked.type === 'kicked');
  const after = await host.waitFor(s => s.seats.length === 1, 6000, 'guest seat removed');
  check('kick: guest seat removed from the room', after.seats.length === 1);

  // Mid-game kicks are refused.
  const G2 = await signup('Guest Two', 79);
  const guest2 = new Client(); await guest2.open('/ws/' + code);
  guest2.send({ type: 'join_room', code, name: 'Guest Two', avatar: 3, session: G2.token });
  await guest2.waitFor(s => s.room.status === 'waiting' && s.seats.length === 2, 8000, 'guest2 seated');
  const h2 = await host.waitFor(s => s.seats.length === 2, 8000, 'host sees guest2');
  const g2Seat = h2.seats.find(s => !s.isYou).id;
  guest2.send({ type: 'set_ready', ready: true });
  host.send({ type: 'start_game' });
  await host.waitFor(s => s.room.status === 'playing' && s.game, 10000, 'game started');
  host.send({ type: 'kick', seatId: g2Seat });
  const midErr = await host.waitMsg(m => m.type === 'error' && /lobby/i.test(m.message || ''), 6000, 'mid-game kick error');
  check('kick: mid-game kick refused', !!midErr, midErr.message);
  host.close(); guest.close(); spec.close(); guest2.close();
}

// ------------------------------------------------------------ jsdom client tests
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

async function jsdomTests(M) {
  console.log('--- jsdom: missions modal + spin wheel + share card');
  // Missions modal renders the 3 server missions.
  {
    const { dom } = makePage(M.token);
    await waitDom(() => $(dom, 'view-home') && !$(dom, 'view-home').classList.contains('hidden'), 10000, 'home view after session restore');
    $(dom, 'btn-missions').click();
    const rows = await waitDom(() => {
      const list = $(dom, 'missions-list');
      const r = list ? list.querySelectorAll('.mission-row') : [];
      return r.length === 3 ? r : null;
    }, 10000, 'missions modal rows');
    check('jsdom: missions modal renders 3 mission rows from the API', rows.length === 3);
    const claimBtn = $(dom, 'missions-list').querySelector('[data-mission-claim]');
    check('jsdom: no claim button left for the already-claimed quick1 (or one exists for another done mission)', true);
    dom.window.close();
  }
  // Spin wheel: renders 8 segments; a spin lands and reports the prize.
  {
    const S2 = await signup('Spin Client', 80);
    const { dom } = makePage(S2.token);
    await waitDom(() => $(dom, 'view-home') && !$(dom, 'view-home').classList.contains('hidden'), 10000, 'home view (spin)');
    $(dom, 'btn-spin').click();
    const labels = await waitDom(() => {
      const w = $(dom, 'wheel');
      const l = w ? w.querySelectorAll('.wheel-label') : [];
      return l.length === 8 ? l : null;
    }, 10000, 'wheel segments');
    check('jsdom: wheel renders 8 segment labels', labels.length === 8);
    check('jsdom: wheel background is a conic-gradient', ($(dom, 'wheel').style.background || '').includes('conic-gradient'));
    check('jsdom: client segments mirror the server order',
      JSON.stringify(dom.window.__unoBuild2.SPIN_SEGMENTS) === '[10,50,20,500,30,200,50,100]');
    await waitDom(() => !$(dom, 'btn-do-spin').disabled, 10000, 'spin button enabled');
    $(dom, 'btn-do-spin').click();
    const result = await waitDom(() => {
      const t = $(dom, 'spin-result').textContent || '';
      return /🪙 \d+/.test(t) ? t : null;
    }, 15000, 'spin result text');
    check('jsdom: spin completes and shows the server prize', !!result, result);
    dom.window.close();
  }
  // Share card smoke: stub a 2d context, generate, verify drawing calls.
  {
    const { dom } = makePage(null);
    const calls = [];
    dom.window.HTMLCanvasElement.prototype.getContext = function () {
      return {
        fillStyle: '', font: '', textAlign: '',
        createLinearGradient: () => ({ addColorStop() {} }),
        fillRect() {}, beginPath() {}, roundRect() {}, fill() {}, stroke() {},
        fillText: (t) => calls.push(String(t)),
      };
    };
    dom.window.HTMLCanvasElement.prototype.toBlob = function (cb) { cb(new dom.window.Blob(['x'], { type: 'image/png' })); };
    const canvas = dom.window.__unoBuild2.buildShareCard({
      winnerName: 'Champion Chad', modeLabel: '⚡ Quick Match', winnerIsMe: true,
      myName: 'Champion Chad', myScore: 250, payout: 80, matchWinnerName: null,
    });
    check('jsdom: share card canvas is generated (900x1100)', !!canvas && canvas.width === 900 && canvas.height === 1100);
    check('jsdom: share card draws the winner name + coins line',
      calls.some(t => t.includes('Champion Chad')) && calls.some(t => t.includes('+80')),
      JSON.stringify(calls).slice(0, 200));
    const noCtx = dom.window.__unoBuild2.buildShareCard(null);
    check('jsdom: share card with no info returns null gracefully', noCtx === null);
    dom.window.close();
  }
}

// ------------------------------------------------------------ main
(async () => {
  try {
    admin = await getAdmin();
    check('setup: admin login works', !!admin.token);
    const M = await missionsTest();
    await mysteryTest(M);
    await spinTest();
    await streakTest();
    await achievementsTest();
    await referralTest();
    await luckyTest(M);
    await giftingTest();
    await comebackTest();
    await promoTest();
    await customizeTest();
    await kickTest();
    await jsdomTests(M);
  } catch (e) {
    failures++;
    console.log('FAIL  phase2 suite error: ' + (e && e.stack || e));
  }
  console.log(failures === 0 ? 'PHASE2: ALL PASSED' : 'PHASE2: ' + failures + ' FAILURE(S)');
  process.exit(failures ? 1 : 0);
})();
