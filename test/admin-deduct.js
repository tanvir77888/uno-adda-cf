'use strict';
/*
 * Admin bulk-deduct tests (v5.26.3 big-update-1):
 * POST /api/admin/app/players/deduct-all (+ /preview) — the mirror of
 * bulk-grant, floored at zero, with preview-before-confirm and one
 * audit row ('app-deduct-all') per execution.
 *
 * Runs AFTER test/admin-expand.js in run-local.sh (same world): the
 * admin pass there is 'brandnew99' and that suite may leave the login
 * rate-limit locked, so the login below polls until the lock lapses
 * (same pattern as admin-expand.js:57-70).
 *
 * Assertions are delta-over-absolute — EXCEPT the floor checks, which
 * are absolute only because setCoins() forces exact before-balances
 * (pinned by the setup check); the setup values are the anchor, not
 * an assumed world state. The suite is re-runnable against the same
 * server: fixtures use signup-with-login-fallback, the audit reason
 * is run-unique, preview deltas are measured against a pre-fixture
 * preview, and teardown restores every fixture to its pre-deduct
 * balance (plus a compensating grant-all for the rest of the world).
 *
 * Race honesty: the design documents that balances may move between
 * preview and execute and executed actuals win — so the suite NEVER
 * asserts preview totals === executed totals as an invariant. It
 * reconciles instead: executed totalDeducted must equal the
 * Σ per-player verified deltas over the known fixtures plus the
 * preview-implied contribution of everyone else.
 */
import http from 'node:http';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function raw(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request(BASE + path, { method, headers }, (res) => {
      let out = '';
      res.on('data', (d) => { out += d; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(out); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text: out, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const api = (method, sub, body, token) => raw(method, '/api/admin/app' + sub, body, token);
const gameLogin = (phone, password) => raw('POST', '/api/auth/login', { phone, password });

// Signup with login fallback, so a second run against the same
// server does not die on duplicate phones. Returns created=true
// when the account was just made (needed for preview deltas).
async function signupOrLogin(phone, name) {
  const s = await raw('POST', '/api/auth/signup', { phone, password: 'secret1', name });
  if (s.status === 200) return { phone, token: s.body.token, profile: s.body.profile, created: true };
  if (s.status === 409) {
    const l = await gameLogin(phone, 'secret1');
    if (l.status !== 200) throw new Error('login fallback failed ' + phone + ': ' + l.text);
    return { phone, token: l.body.token, profile: l.body.profile, created: false };
  }
  throw new Error('signup failed ' + phone + ': ' + s.status + ' ' + s.text);
}

async function adminLogin() {
  // Full-run world: the pass is 'brandnew99' (set by admin-app.js)
  // and the login may be rate-locked — poll until the lock lapses;
  // locked attempts return 429 without recording another failure.
  for (let i = 0; i < 40; i++) {
    const r = await api('POST', '/auth/login', { pass: 'brandnew99' });
    if (r.status === 200 && r.body.token) return r.body.token;
    if (r.status === 429) { await sleep(10000); continue; }
    break; // not the brandnew99 world — fresh server, fall through
  }
  // Fresh world (standalone run): first-run setup with 'adminpass42'.
  const setup = await api('POST', '/auth/setup', { pass: 'adminpass42' });
  if (setup.status === 200 && setup.body.token) return setup.body.token;
  // Setup already done under the original pass — log in with it.
  for (let i = 0; i < 40; i++) {
    const r = await api('POST', '/auth/login', { pass: 'adminpass42' });
    if (r.status === 200 && r.body.token) return r.body.token;
    if (r.status !== 429) throw new Error('admin login failed: ' + r.status + ' ' + r.text);
    await sleep(10000);
  }
  throw new Error('admin login still locked after polling');
}

// The admin's own game account, resolved dynamically — never a
// hard-coded player id (no 1005 exists in code; it is a live-world
// id). The test-env admin phone is the run-local.sh --var
// ADMIN_PHONE; the row is found by phone and verified via isAdmin.
const ADMIN_PHONE = process.env.ADMIN_PHONE || '01711111111';
async function adminAccount() {
  const login = await gameLogin(ADMIN_PHONE, 'secret1');
  if (login.status === 200) return { phone: ADMIN_PHONE, token: login.body.token, profile: login.body.profile, created: false };
  return signupOrLogin(ADMIN_PHONE, 'AdminBoss');
}

async function getCoins(phone, token) {
  const d = await api('GET', '/players/' + phone, null, token);
  if (d.status !== 200) throw new Error('detail failed ' + phone + ': ' + d.text);
  return d.body.player.coins;
}
async function getEarned(phone, token) {
  const t = await api('GET', '/players/' + phone + '/transactions', null, token);
  if (t.status !== 200) throw new Error('tx failed ' + phone + ': ' + t.text);
  return t.body.coinsEarnedLifetime;
}
// Set an exact balance via the admin adjust endpoint (test setup
// only — the deduct itself never uses absolute SET).
async function setCoins(phone, target, token) {
  const cur = await getCoins(phone, token);
  const delta = target - cur;
  if (delta === 0) return cur;
  const r = await api('POST', '/players/coins', { phone, amount: delta, reason: 'deduct test setup' }, token);
  if (r.status !== 200 || r.body.coins !== target) {
    throw new Error('setCoins ' + phone + ' -> ' + target + ' failed: ' + r.status + ' ' + r.text);
  }
  return target;
}

const AMOUNT = 100000;
const RUN_ID = Date.now().toString(36);
const REASON = 'deduct test 100k ' + RUN_ID;
const GRANT_REASON = 'deduct suite grant check ' + RUN_ID;
const RESTORE_REASON = 'deduct test restore ' + RUN_ID;

let T = null;
let before = null; // pre-deduct snapshot, for teardown + assertions
let fixtures = null; // { rich, poor, zero, exact, admin }

async function restore() {
  // Teardown: leave the shared world as close to pre-suite as
  // possible, so later phase-1 suites do not inherit depleted
  // balances. (1) A compensating grant-all of AMOUNT restores every
  // non-floored player exactly (they lost exactly AMOUNT); floored
  // players are over-restored by it and fixed individually in (2).
  // (2) setCoins pins every fixture back to its pre-deduct `before`
  // value; verified by re-read. Residual imperfection, noted:
  // pre-existing sub-AMOUNT players end topped up by the grant.
  if (!T || !before || !fixtures) return;
  try {
    const g = await api('POST', '/players/grant-all', { amount: AMOUNT, reason: RESTORE_REASON }, T);
    check('restore: compensating grant-all returns 200', g.status === 200, 'status=' + g.status + ' ' + g.text);
    for (const [key, p] of Object.entries(fixtures)) {
      await setCoins(p.phone, before[key], T);
    }
    const back = {};
    for (const [key, p] of Object.entries(fixtures)) back[key] = await getCoins(p.phone, T);
    check('restore: fixtures back at pre-deduct values',
      JSON.stringify(back) === JSON.stringify(before),
      'before=' + JSON.stringify(before) + ' back=' + JSON.stringify(back));
  } catch (e) {
    console.log('FAIL  restore: teardown threw — ' + e.message);
    failures++;
  }
}

async function runTests() {
  T = await adminLogin();
  check('auth: admin login (polling)', !!T);

  // ---------------------------------------------------------- preview BEFORE fixtures
  const prev0 = await api('POST', '/players/deduct-all/preview', { amount: AMOUNT }, T);
  check('preview0: baseline preview works before fixtures exist',
    prev0.status === 200 && typeof prev0.body.players === 'number', JSON.stringify(prev0.body));

  const rich = await signupOrLogin('01799992001', 'DeductRich');
  const poor = await signupOrLogin('01799992002', 'DeductPoor');
  const zero = await signupOrLogin('01799992003', 'DeductZero');
  const exact = await signupOrLogin('01799992004', 'DeductExact');
  const admin = await adminAccount();
  fixtures = { rich, poor, zero, exact, admin };
  const newAccounts = [rich, poor, zero, exact, admin].filter((p) => p.created).length;
  const adminDetail = await api('GET', '/players/' + admin.phone, null, T);
  check('admin: own account resolves by phone and isAdmin',
    adminDetail.status === 200 && adminDetail.body.player.isAdmin === true,
    'phone=' + admin.phone + ' playerId=' + (adminDetail.body.player && adminDetail.body.player.playerId));

  // ---------------------------------------------------------- non-admin 401s
  const noTok = await api('POST', '/players/deduct-all', { amount: AMOUNT, reason: REASON });
  check('401: deduct without a token', noTok.status === 401 && noTok.body.error === 'অ্যাডমিন লগইন দরকার', 'status=' + noTok.status);
  const bogus = await api('POST', '/players/deduct-all', { amount: AMOUNT, reason: REASON }, 'deadbeef'.repeat(8));
  check('401: deduct with a bogus token', bogus.status === 401 && bogus.body.error === 'অ্যাডমিন লগইন দরকার', 'status=' + bogus.status);
  const gameTok = await api('POST', '/players/deduct-all', { amount: AMOUNT, reason: REASON }, rich.token);
  check('401: deduct with a game token (not an admin session)', gameTok.status === 401 && gameTok.body.error === 'অ্যাডমিন লগইন দরকার', 'status=' + gameTok.status);
  const prevNoTok = await api('POST', '/players/deduct-all/preview', { amount: AMOUNT });
  check('401: preview without a token', prevNoTok.status === 401 && prevNoTok.body.error === 'অ্যাডমিন লগইন দরকার', 'status=' + prevNoTok.status);
  const prevBogus = await api('POST', '/players/deduct-all/preview', { amount: AMOUNT }, 'deadbeef'.repeat(8));
  check('401: preview with a bogus token', prevBogus.status === 401 && prevBogus.body.error === 'অ্যাডমিন লগইন দরকার', 'status=' + prevBogus.status);
  const prevGameTok = await api('POST', '/players/deduct-all/preview', { amount: AMOUNT }, rich.token);
  check('401: preview with a game token', prevGameTok.status === 401 && prevGameTok.body.error === 'অ্যাডমিন লগইন দরকার', 'status=' + prevGameTok.status);

  // ---------------------------------------------------------- exact setup balances
  // Prior balances (preview0-time for pre-existing fixtures; fresh
  // signups sit at 1,000,000). Newly created fixtures contributed
  // nothing to preview0; pre-existing ones contributed min(prior).
  const prior = {
    rich: await getCoins(rich.phone, T),
    poor: await getCoins(poor.phone, T),
    zero: await getCoins(zero.phone, T),
    exact: await getCoins(exact.phone, T),
    admin: await getCoins(admin.phone, T),
  };
  const setup = { rich: 500000, poor: 50000, zero: 0, exact: AMOUNT, admin: 1000000 };
  await setCoins(rich.phone, setup.rich, T);
  await setCoins(poor.phone, setup.poor, T);
  await setCoins(zero.phone, setup.zero, T);
  await setCoins(exact.phone, setup.exact, T);
  await setCoins(admin.phone, setup.admin, T);
  before = {
    rich: await getCoins(rich.phone, T),
    poor: await getCoins(poor.phone, T),
    zero: await getCoins(zero.phone, T),
    exact: await getCoins(exact.phone, T),
    admin: await getCoins(admin.phone, T),
  };
  check('setup: rich 500k / poor 50k / zero 0 / exact == amount / admin 1M',
    before.rich === 500000 && before.poor === 50000 && before.zero === 0
    && before.exact === AMOUNT && before.admin === 1000000,
    JSON.stringify(before));
  const earnedBefore = await getEarned(rich.phone, T);

  // ---------------------------------------------------------- preview contract (exact deltas)
  const prev = await api('POST', '/players/deduct-all/preview', { amount: AMOUNT }, T);
  check('preview: returns {players, totalDeducted, floored}',
    prev.status === 200 && typeof prev.body.players === 'number'
    && typeof prev.body.totalDeducted === 'number' && typeof prev.body.floored === 'number',
    JSON.stringify(prev.body));
  // Exact fixture contribution: Σ min(balance, amount) over the
  // known fixtures, minus what they already contributed to preview0.
  const contrib = (b, created) => (created ? 0 : Math.min(AMOUNT, Math.max(0, b)));
  const flooredIs = (b, created) => (created ? 0 : (b <= AMOUNT ? 1 : 0));
  const myPreviewSum = Object.values(setup).reduce((s, b) => s + Math.min(AMOUNT, Math.max(0, b)), 0);
  const priorPreviewSum = contrib(prior.rich, rich.created) + contrib(prior.poor, poor.created)
    + contrib(prior.zero, zero.created) + contrib(prior.exact, exact.created) + contrib(prior.admin, admin.created);
  const myFloored = Object.values(setup).filter((b) => b <= AMOUNT).length; // poor 50k, zero 0, exact == amount
  const priorFloored = flooredIs(prior.rich, rich.created) + flooredIs(prior.poor, poor.created)
    + flooredIs(prior.zero, zero.created) + flooredIs(prior.exact, exact.created) + flooredIs(prior.admin, admin.created);
  check('preview: players delta equals newly created accounts',
    prev.body.players - prev0.body.players === newAccounts,
    'delta=' + (prev.body.players - prev0.body.players) + ' new=' + newAccounts);
  check('preview: total delta is EXACTLY the fixtures Σ min(balance, amount)',
    prev.body.totalDeducted - prev0.body.totalDeducted === myPreviewSum - priorPreviewSum,
    'delta=' + (prev.body.totalDeducted - prev0.body.totalDeducted) + ' expected=' + (myPreviewSum - priorPreviewSum));
  check('preview: floored delta is EXACTLY the fixtures with balance <= amount',
    prev.body.floored - prev0.body.floored === myFloored - priorFloored,
    'delta=' + (prev.body.floored - prev0.body.floored) + ' expected=' + (myFloored - priorFloored));
  check('preview: total is NOT players x amount when floored',
    prev.body.totalDeducted < prev.body.players * AMOUNT,
    'total=' + prev.body.totalDeducted + ' players=' + prev.body.players);

  // ---------------------------------------------------------- execute: floor at zero
  const res = await api('POST', '/players/deduct-all', { amount: AMOUNT, reason: REASON }, T);
  check('deduct: 200 with {ok, affected, totalDeducted, floored}',
    res.status === 200 && res.body.ok === true && typeof res.body.affected === 'number'
    && typeof res.body.totalDeducted === 'number' && typeof res.body.floored === 'number',
    JSON.stringify(res.body));
  const after = {
    rich: await getCoins(rich.phone, T),
    poor: await getCoins(poor.phone, T),
    zero: await getCoins(zero.phone, T),
    exact: await getCoins(exact.phone, T),
    admin: await getCoins(admin.phone, T),
  };
  check('floor: rich loses exactly amount (500k -> 400k)', after.rich === 400000, 'coins=' + after.rich);
  check('floor: poor lands exactly at 0 (50k -> 0)', after.poor === 0, 'coins=' + after.poor);
  check('floor: zero stays at 0', after.zero === 0, 'coins=' + after.zero);
  check('floor: exact-amount player lands at 0 (100k -> 0)', after.exact === 0, 'coins=' + after.exact);
  check('floor: admin loses exactly amount (1M -> 900k)', after.admin === 900000, 'coins=' + after.admin);
  check('floor: nobody goes negative',
    after.rich >= 0 && after.poor >= 0 && after.zero >= 0 && after.exact >= 0 && after.admin >= 0,
    JSON.stringify(after));
  // Exact totals (case 3): Σ per-player verified deltas over the
  // known fixtures, reconciled against the world-wide response —
  // executed total = my deltas + the preview-implied contribution
  // of everyone else. No strict preview===execute assertion: the
  // design's race rule lets executed differ from preview.
  const myDeltas = (before.rich - after.rich) + (before.poor - after.poor)
    + (before.zero - after.zero) + (before.exact - after.exact) + (before.admin - after.admin);
  check('exact totals: Σ per-player deltas equals Σ min(balance, amount) over my players',
    myDeltas === myPreviewSum, 'deltas=' + myDeltas + ' expected=' + myPreviewSum);
  check('exact totals: executed totalDeducted reconciles (my deltas + preview others)',
    res.body.totalDeducted === myDeltas + (prev.body.totalDeducted - myPreviewSum),
    'exec=' + res.body.totalDeducted + ' reconciled=' + (myDeltas + (prev.body.totalDeducted - myPreviewSum)));
  check('deduct: totalDeducted is NOT amount x affected (naive trap)',
    res.body.totalDeducted < res.body.affected * AMOUNT,
    'total=' + res.body.totalDeducted + ' affected=' + res.body.affected);
  // Membership, attributed per player (not just a world-wide bound):
  // rich debited AMOUNT -> affected, not floored; poor debited 50k ->
  // affected AND floored; zero debited 0 -> in NEITHER affected nor
  // the debit count (it still counts in floored, it was already 0);
  // exact debited AMOUNT -> affected AND floored (pins <=); admin
  // debited AMOUNT -> affected.
  check('4/4b: rich debit == amount -> affected, not floored',
    (before.rich - after.rich) === AMOUNT && after.rich > 0, 'debit=' + (before.rich - after.rich));
  check('4/4b: poor debit 50k (< amount) -> affected AND floored',
    (before.poor - after.poor) === 50000 && after.poor === 0, 'debit=' + (before.poor - after.poor));
  check('4: zero debit 0 -> NOT affected (stays 0)',
    (before.zero - after.zero) === 0 && after.zero === 0, 'delta=' + (before.zero - after.zero));
  check('4b: exact debit == amount -> affected AND floored (pins <=)',
    (before.exact - after.exact) === AMOUNT && after.exact === 0, 'debit=' + (before.exact - after.exact));
  check('9: admin debit == amount (own balance included, non-vacuous)',
    (before.admin - after.admin) === AMOUNT, 'before=' + before.admin + ' after=' + after.admin);
  check('affected: rich + poor + exact + admin decreased (zero did not)',
    res.body.affected >= 4, 'affected=' + res.body.affected);
  check('floored: zero + poor + exact landed at zero',
    res.body.floored >= 3, 'floored=' + res.body.floored);
  const earnedAfter = await getEarned(rich.phone, T);
  check('coins_earned: deduct does NOT touch the lifetime counter',
    earnedAfter === earnedBefore, 'before=' + earnedBefore + ' after=' + earnedAfter);

  // ---------------------------------------------------------- audit row (run-unique reason)
  const audit = await api('GET', '/audit', null, T);
  const row = [...audit.body.audit].reverse().find((a) => a.action === 'app-deduct-all' && (a.detail || '').includes(REASON));
  check('audit: one app-deduct-all row with numbers before the reason',
    !!row && row.detail === '-' + AMOUNT + ' from ' + res.body.affected + ' players | total -' + res.body.totalDeducted
      + ' | ' + res.body.floored + ' hit zero floor | ' + REASON,
    row ? row.detail : 'no row');

  // ---------------------------------------------------------- invalid amounts
  const snap = {
    rich: await getCoins(rich.phone, T),
    poor: await getCoins(poor.phone, T),
    zero: await getCoins(zero.phone, T),
    exact: await getCoins(exact.phone, T),
    admin: await getCoins(admin.phone, T),
  };
  const badAmounts = [
    ['0', { amount: 0, reason: REASON }],
    ['negative (-5000)', { amount: -5000, reason: REASON }],
    ['missing', { reason: REASON }],
    ['non-numeric ("abc")', { amount: 'abc', reason: REASON }],
    ['over 100M (100000001)', { amount: 100000001, reason: REASON }],
  ];
  for (const [label, body] of badAmounts) {
    const r = await api('POST', '/players/deduct-all', body, T);
    check('invalid: amount ' + label + ' is 400', r.status === 400, 'status=' + r.status + ' ' + r.text);
  }
  const badPreviews = [
    ['0', { amount: 0 }],
    ['negative (-5000)', { amount: -5000 }],
    ['missing', {}],
    ['non-numeric ("abc")', { amount: 'abc' }],
    ['over 100M (100000001)', { amount: 100000001 }],
  ];
  for (const [label, body] of badPreviews) {
    const r = await api('POST', '/players/deduct-all/preview', body, T);
    check('invalid: preview amount ' + label + ' is 400', r.status === 400, 'status=' + r.status + ' ' + r.text);
  }
  const noReason = await api('POST', '/players/deduct-all', { amount: 100 }, T);
  check('invalid: reason is mandatory (400)', noReason.status === 400
    && /কারণ/.test(noReason.body.error || ''), 'status=' + noReason.status + ' ' + noReason.text);
  const snapAfter = {
    rich: await getCoins(rich.phone, T),
    poor: await getCoins(poor.phone, T),
    zero: await getCoins(zero.phone, T),
    exact: await getCoins(exact.phone, T),
    admin: await getCoins(admin.phone, T),
  };
  check('invalid: ALL balances identical after every bad call (incl. negative)',
    JSON.stringify(snapAfter) === JSON.stringify(snap),
    'before=' + JSON.stringify(snap) + ' after=' + JSON.stringify(snapAfter));

  // ---------------------------------------------------------- grant untouched
  const grantEarnedBefore = await getEarned(rich.phone, T);
  const grantCoinsBefore = await getCoins(rich.phone, T);
  const grant = await api('POST', '/players/grant-all', { amount: 100, reason: GRANT_REASON }, T);
  check('grant: still works (200, ok, affected >= 1)',
    grant.status === 200 && grant.body.ok === true && grant.body.affected >= 1, JSON.stringify(grant.body));
  const grantCoinsAfter = await getCoins(rich.phone, T);
  check('grant: balance +100 exactly', grantCoinsAfter === grantCoinsBefore + 100,
    'before=' + grantCoinsBefore + ' after=' + grantCoinsAfter);
  const grantEarnedAfter = await getEarned(rich.phone, T);
  check('grant: coins_earned still bumps +100', grantEarnedAfter === grantEarnedBefore + 100,
    'before=' + grantEarnedBefore + ' after=' + grantEarnedAfter);
  const audit2 = await api('GET', '/audit', null, T);
  const grantRow = [...audit2.body.audit].reverse().find((a) => a.action === 'app-grant-all' && (a.detail || '').includes(GRANT_REASON));
  check('grant: audit row app-grant-all still written', !!grantRow, grantRow ? grantRow.detail : 'no row');
}

async function main() {
  try {
    await runTests();
  } finally {
    await restore();
  }
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
