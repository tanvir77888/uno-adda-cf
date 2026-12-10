// Economy fix + bonus rescale (v5.17 'stake-scope-fix-1', owner-approved
// 2026-11-24). Part A: the old-era clamps are gone — a 7,200,000-coin
// match win records FULLY in stats and on the leaderboard; match_log
// deltas and bounty bonuses fit the pot scale. Part B: every free
// faucet pays x1000 (start balance, daily gift, rescue + its scaled
// threshold, spin table, lucky prizes, tier rewards, division prizes).
// Run against a fresh wrangler dev (run-local order position: after
// stake-spec). Uses only public HTTP APIs + source statics.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 200) : '')); }
}
async function req(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let b = null; try { b = await r.json(); } catch { /* not json */ }
  return { status: r.status, body: b };
}
let seq = 0;
async function signup(name) {
  seq++;
  const phone = '016' + String(30000000 + seq * 137 + Math.floor(Math.random() * 90)).slice(0, 8);
  const r = await req('POST', '/api/auth/signup', { phone, password: 'secret1', name });
  if (r.status !== 200) throw new Error('signup failed: ' + JSON.stringify(r.body));
  return { token: r.body.token, profile: r.body.profile, phone };
}

(async () => {
  console.log('--- economy: Part A clamps');
  const A = await signup('Economy Ayaan');
  check('start balance is 1,000,000', A.profile.coins === 1000000, A.profile.coins);
  // v5.22 security: /api/stats/match is read-only — a client-forged
  // win/loss changes nothing. The ±2B cap now lives in the
  // server-side settlement (/internal/match-history clamps the net
  // coinsDelta); the board sync below still carries large totals.
  let r = await req('POST', '/api/stats/match', { won: true, coinsWon: 7200000 }, A.token);
  check('a forged 7,200,000 match win records NOTHING (read-only)', r.status === 200 && r.body.coinsWon === 0 && r.body.matches === 0, r.body);
  r = await req('POST', '/api/stats/match', { won: false, coinsWon: 25000000 }, A.token);
  check('a forged 25,000,000 post records NOTHING (read-only)', r.status === 200 && r.body.coinsWon === 0 && r.body.matches === 0, r.body);
  r = await req('POST', '/api/stats/match', { won: true, coinsWon: 2500000000 }, A.token);
  check('a forged 2.5B post records NOTHING (read-only)', r.status === 200 && r.body.coinsWon === 0 && r.body.matches === 0, r.body);
  // The board syncs through its own POST (what the room reporter
  // sends): the totals clamp decides whether 27.2M survives.
  // v5.26.3 (heartbeat B5 + per-call caps): name-only posts record a
  // zero-counter row, and one post can add at most BOT_POST_COIN_MAX
  // (20M) — so the 27.2M lands in two posts with distinct totals
  // (20M, then 27.2M tops up the remaining 7.2M).
  await req('POST', '/api/leaderboard', { playerId: A.profile.playerId, name: A.profile.name, avatar: 0, wins: 2, coinsWon: 20000000 }, A.token);
  await req('POST', '/api/leaderboard', { playerId: A.profile.playerId, name: A.profile.name, avatar: 0, wins: 2, coinsWon: 27200000 }, A.token);
  r = await req('GET', '/api/leaderboard', null, A.token);
  const mine = r.body && r.body.entries ? r.body.entries.find(e => e.name === A.profile.name) : null;
  check('the leaderboard carries the full 27,200,000', !!mine && mine.coinsWon >= 27200000, mine || (r.body && r.body.entries && r.body.entries.length));

  console.log('--- economy: Part B faucets');
  r = await req('POST', '/api/wallet/gift', {}, A.token);
  check('daily gift pays +200,000', r.status === 200 && r.body.coins === 1000000 + 200000, r.body);
  r = await req('GET', '/api/spin', null, A.token);
  check('spin table served x1000', r.status === 200 && JSON.stringify(r.body.segments) === '[10000,50000,20000,500000,30000,200000,50000,100000]', r.body && r.body.segments);
  r = await req('GET', '/api/lucky', null, A.token);
  check('lucky prizes served x1000', r.status === 200 && JSON.stringify(r.body.prizes) === '[500000,300000,200000]', r.body && r.body.prizes);

  const B = await signup('Rescue Rafi');
  await req('POST', '/api/wallet/gift', {}, B.token); // 1,200,000, gift-first condition met
  r = await req('POST', '/api/wallet/adjust', { amount: -600000, reason: 'stake' }, B.token); // 600,000
  r = await req('POST', '/api/wallet/rescue', {}, B.token);
  check('rescue REFUSED at 600,000 (above the 500,000 threshold)', r.status === 409, r.status);
  r = await req('POST', '/api/wallet/adjust', { amount: -200000, reason: 'stake' }, B.token); // 400,000
  r = await req('POST', '/api/wallet/rescue', {}, B.token);
  check('rescue pays +1,000,000 under the threshold', r.status === 200 && r.body.coins === 1400000, r.body);

  console.log('--- economy: statics');
  const acc = fs.readFileSync(path.join(__dirname, '..', 'src', 'accounts.js'), 'utf8');
  check('TIER_REWARDS x1000 in source', acc.includes('silver: 100000, gold: 250000, platinum: 500000, diamond: 1000000'));
  check('division prize ladder x1000 (1,200,000 top, 25,000 floor)', acc.includes('Math.max(25000, Math.round(1200000'));
  check('server settlement clamps the net delta to ±2,000,000,000', acc.includes('clampInt(body.coinsDelta, -2000000000, 2000000000, 0)'));
  check('stats/match no longer trusts body.coinsWon', !acc.includes('clampInt(body.coinsWon, 0, 2000000000, 0)'));
  check('no 0..1000 coinsWon clamp remains', !acc.includes('clampInt(body.coinsWon, 0, 1000, 0)'));
  const lb = fs.readFileSync(path.join(__dirname, '..', 'src', 'leaderboard.js'), 'utf8');
  check('leaderboard totals cap is 2,000,000,000', (lb.match(/2000000000/g) || []).length >= 3);
  check('bot post/day caps raised', lb.includes('BOT_POST_COIN_MAX = 20000000') && lb.includes('BOT_DAY_COIN_CAP = 100000000'));

  console.log(`\n${fail === 0 ? 'ALL CHECKS PASSED' : fail + ' CHECK(S) FAILED'} (${pass} passed)`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('SUITE ERROR', e); process.exit(1); });
