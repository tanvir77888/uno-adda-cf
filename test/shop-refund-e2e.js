/*
 * Shop-refund END-TO-END test (v5.26.7). Requires a FRESH wrangler dev
 * server — run-local.sh wipes state, or boot one by hand:
 *   ./node_modules/.bin/wrangler dev --port 8917 --ip 127.0.0.1 \
 *     --var ADMIN_PHONE:01711111111
 *   BASE_URL=http://127.0.0.1:8917 node test/shop-refund-e2e.js
 *
 * Real buys at TRUE LIVE catalog prices (refund-totals.json, re-read
 * 2026-11-27 16:44) -> preview (BOTH bases) -> run 1 (explicit
 * priceBasis 'live', bundle-once: exact totals + balances) -> run 2
 * under the OTHER basis (idempotency: pays 0) -> audit rows.
 * Hand-computed expectations (LIVE basis):
 *   A: frame_gold 5,000,000,000 + win_trophy 3,000,000,000 = 8,000,000,000
 *   B: bundle_chest 10,000,000,000 (4 components free, excluded)
 *   C: vip_badge 5,000,000,000 + limited_crown 200,000,000 = 5,200,000,000
 *   D: no purchases -> 0
 *   E: gift_box 1,000,000,000
 *   F: cardback_neon bought at live 250,000,000, then DELETED from the
 *      catalog -> seed fallback 25,000
 *   RUN 1 TOTAL (live) = 24,200,025,000.
 * SEED basis preview total = 915,000 (A 80k + B 100k + C 700k + E 10k + F 25k).
 * Every player starts at 1,000,000 (signup grant) and spends everything
 * above it, so post-refund balances are exactly 1,000,000 + refund.
 */
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8917';

let passCount = 0;
function check(name, cond, extra) {
  if (cond) {
    passCount++;
    console.log('PASS  ' + name + (extra ? ' — ' + extra : ''));
  } else {
    console.log('FAIL  ' + name + (extra ? ' — ' + extra : ''));
    process.exit(1);
  }
}

async function call(path, method, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// TRUE live catalog (refund-totals.json 16:44). limited_crown validity
// is PERMANENT live (seed said 30d) — set explicitly below.
const LIVE = {
  frame_gold: { price: 5000000000 },
  win_trophy: { price: 3000000000 },
  vip_badge: { price: 5000000000 },
  limited_crown: { price: 200000000, validity: 'permanent' },
  bundle_chest: { price: 10000000000 },
  gift_box: { price: 1000000000 },
  cardback_neon: { price: 250000000 },
};

// ---------------------------------------------------------- admin setup
let r = await call('/api/admin/app/auth/setup', 'POST', { pass: 'testpass123' });
if (r.status === 409) {
  // Pass already exists (e.g. admin-app.js ran first on this server) — log in instead.
  r = await call('/api/admin/app/auth/login', 'POST', { pass: 'testpass123' });
}
check('admin setup/login ok', r.status === 200 && !!r.data.token, 'status=' + r.status + ' ' + JSON.stringify(r.data).slice(0, 120));
const ADMIN = r.data.token;

// Unauthenticated refund run -> 401 (endpoint is admin-only).
r = await call('/api/admin/app/shop-refund/run', 'POST', {});
check('refund run without admin token -> 401', r.status === 401, 'status=' + r.status);
// Invalid priceBasis -> 400 (basis is a validated parameter, never assumed).
r = await call('/api/admin/app/shop-refund/run', 'POST', { priceBasis: 'bogus' }, ADMIN);
check('refund run with bogus priceBasis -> 400', r.status === 400, 'status=' + r.status + ' ' + JSON.stringify(r.data));
r = await call('/api/admin/app/shop-refund/run', 'POST', { bundlePolicy: 'bogus' }, ADMIN);
check('refund run with bogus bundlePolicy -> 400', r.status === 400, 'status=' + r.status + ' ' + JSON.stringify(r.data));

// ---------------------------------------------------------- live catalog prices
r = await call('/api/admin/app/shop', 'GET', undefined, ADMIN);
// Shop-removed gate (v5.26.7 integration): on the final tree the admin
// shop list is 410 and /api/shop/buy is 410, so the buy-based flow below
// cannot run. The endpoint gating above is still proven on this tree;
// the full buy -> preview -> run flow is proven on a pre-removal server
// (87/87, refund agent 2026-11-27), and the migration logic itself is
// proven by test/shop-refund.js (in-process, 82 checks) + the HTTP
// smoke test test/shop-refund-smoke.js on this tree.
if (r.status === 410) {
  console.log('\nshop-refund-e2e: SKIP — shop removed on this tree (admin /shop -> 410).');
  console.log('Buy-based flow needs a pre-removal server; migration logic is covered by');
  console.log('test/shop-refund.js (82 checks, in-process) + test/shop-refund-smoke.js (HTTP).');
  console.log(`shop-refund-e2e: SKIPPED after ${passCount} checks (endpoint gating proven).`);
  process.exit(0);
}
check('shop list ok', r.status === 200 && Array.isArray(r.data.items) && r.data.items.length === 16);
for (const [key, spec] of Object.entries(LIVE)) {
  const item = r.data.items.find((i) => i.key === key);
  check('catalog has ' + key, !!item);
  const save = { ...item, price: spec.price };
  if (spec.validity) save.validity = spec.validity;
  const s = await call('/api/admin/app/shop/save', 'POST', save, ADMIN);
  check('live price set ' + key + ' = ' + spec.price, s.status === 200 && s.data.item && s.data.item.price === spec.price,
    'status=' + s.status + ' ' + JSON.stringify(s.data).slice(0, 120));
}

// ---------------------------------------------------------- players + funding + buys
const PLAYERS = {
  A: { phone: '01810000011', buys: ['frame_gold', 'win_trophy'], fund: 8000000000, expectLive: 8000000000, expectSeed: 80000 },
  B: { phone: '01810000012', buys: ['bundle_chest'], fund: 10000000000, expectLive: 10000000000, expectSeed: 100000 },
  C: { phone: '01810000013', buys: ['vip_badge', 'limited_crown'], fund: 5200000000, expectLive: 5200000000, expectSeed: 700000 },
  D: { phone: '01810000014', buys: [], fund: 0, expectLive: 0, expectSeed: 0 },
  E: { phone: '01810000015', buys: ['gift_box'], fund: 1000000000, expectLive: 1000000000, expectSeed: 10000 },
  F: { phone: '01810000016', buys: ['cardback_neon'], fund: 250000000, expectLive: 25000, expectSeed: 25000 }, // seed fallback after delete
};
for (const [letter, p] of Object.entries(PLAYERS)) {
  r = await call('/api/auth/signup', 'POST', { phone: p.phone, password: 'testpass123', name: 'Refund ' + letter });
  check('signup ' + letter, r.status === 200 && !!r.data.token && r.data.profile && r.data.profile.playerId,
    'status=' + r.status + ' ' + JSON.stringify(r.data).slice(0, 160));
  p.token = r.data.token;
  p.playerId = r.data.profile.playerId;
  p.coins = r.data.profile.coins;
  check('signup grant ' + letter + ' = 1,000,000', p.coins === 1000000, 'got ' + p.coins);
  if (p.fund > 0) {
    r = await call('/api/admin/app/players/coins', 'POST', { phone: p.phone, amount: p.fund, reason: 'refund e2e funding' }, ADMIN);
    check('fund ' + letter + ' +' + p.fund, r.status === 200 && r.data.coins === 1000000 + p.fund, JSON.stringify(r.data));
  }
  for (const key of p.buys) {
    r = await call('/api/shop/buy', 'POST', { itemKey: key }, p.token);
    check('buy ' + letter + ' ' + key, r.status === 200 && r.data.ok === true, 'status=' + r.status + ' ' + JSON.stringify(r.data).slice(0, 160));
  }
  r = await call('/api/auth/me', 'GET', undefined, p.token);
  check('balance after buys ' + letter + ' = 1,000,000', r.data.coins === 1000000,
    'got ' + (r.data.coins));
}
// F's item leaves the live catalog AFTER the purchase -> seed fallback.
r = await call('/api/admin/app/shop/delete', 'POST', { key: 'cardback_neon' }, ADMIN);
check('catalog delete cardback_neon ok', r.status === 200 && r.data.ok === true, JSON.stringify(r.data));
// Ownership survives (audit trail stays) — A still owns both items.
r = await call('/api/shop/mine', 'GET', undefined, PLAYERS.A.token);
check('A still owns frame_gold + win_trophy pre-refund',
  r.status === 200 && r.data.items && r.data.items.map((i) => i.key).sort().join(',') === 'frame_gold,win_trophy');

// ---------------------------------------------------------- preview (BOTH bases, writes nothing)
r = await call('/api/admin/app/shop-refund/preview', 'GET', undefined, ADMIN);
check('preview ok', r.status === 200 && r.data.ok === true && r.data.dryRun === true, 'status=' + r.status);
check('preview: live payableTotal 24,200,025,000',
  r.data.bases && r.data.bases.live.payableTotal === 24200025000,
  'got ' + (r.data.bases && r.data.bases.live.payableTotal));
check('preview: seed payableTotal 915,000 (80k+100k+700k+10k+25k)',
  r.data.bases && r.data.bases.seed.payableTotal === 915000,
  'got ' + (r.data.bases && r.data.bases.seed.payableTotal));
check('preview: per-player live totals match hand computation',
  Object.values(PLAYERS).every((p) => {
    const row = r.data.bases.live.players.find((x) => x.playerId === p.playerId);
    return p.expectLive === 0 ? !row : (row && row.total === p.expectLive);
  }));
check('preview: per-player seed totals match hand computation',
  Object.values(PLAYERS).every((p) => {
    const row = r.data.bases.seed.players.find((x) => x.playerId === p.playerId);
    return p.expectSeed === 0 ? !row : (row && row.total === p.expectSeed);
  }));
check('preview: F priced seed-fallback (live) / seed (seed basis)',
  r.data.bases.live.players.find((p) => p.playerId === PLAYERS.F.playerId).items[0].source === 'seed-fallback' &&
  r.data.bases.seed.players.find((p) => p.playerId === PLAYERS.F.playerId).items[0].source === 'seed');
check('preview: B components bundle-granted, bundle only (live)',
  (() => { const b = r.data.bases.live.players.find((p) => p.playerId === PLAYERS.B.playerId);
    return b.total === 10000000000 && b.items.filter((i) => i.source === 'bundle-granted').length === 4; })());
check('preview: C limited_crown validity reads LIVE permanent',
  r.data.bases.live.players.find((p) => p.playerId === PLAYERS.C.playerId)
    .items.find((i) => i.key === 'limited_crown').validity === 'permanent');
check('preview: playersWithItems 5, noPurchases 1 (D)',
  r.data.bases.live.playersWithItems === 5 && r.data.bases.live.noPurchases === 1);
r = await call('/api/auth/me', 'GET', undefined, PLAYERS.A.token);
check('preview wrote nothing (A still 1,000,000)', r.data.coins === 1000000);

// ---------------------------------------------------------- run 1 (LIVE basis, explicit)
r = await call('/api/admin/app/shop-refund/run', 'POST', { priceBasis: 'live', bundlePolicy: 'bundle-once' }, ADMIN);
check('run1 ok', r.status === 200 && r.data.ok === true && r.data.dryRun === false, 'status=' + r.status);
check('run1: echoes priceBasis live + bundle-once', r.data.priceBasis === 'live' && r.data.bundlePolicy === 'bundle-once');
check('run1: playersRefunded 5', r.data.playersRefunded === 5, 'got ' + r.data.playersRefunded);
check('run1: totalCoins 24,200,025,000', r.data.totalCoins === 24200025000, 'got ' + r.data.totalCoins);
check('run1: alreadyRefunded empty', Array.isArray(r.data.alreadyRefunded) && r.data.alreadyRefunded.length === 0);
check('run1: no errors', Array.isArray(r.data.errors) && r.data.errors.length === 0, JSON.stringify(r.data.errors));
for (const [letter, p] of Object.entries(PLAYERS)) {
  r = await call('/api/auth/me', 'GET', undefined, p.token);
  const want = 1000000 + p.expectLive;
  check('run1 balance ' + letter + ' = ' + want, r.data.coins === want,
    'got ' + (r.data.coins));
}
// One audit row per refunded player, in the same admin_audit log.
r = await call('/api/admin/app/audit', 'GET', undefined, ADMIN);
const refundRows = (r.data.audit || []).filter((a) => a.action === 'app-shop-refund');
check('audit: exactly 5 app-shop-refund rows', refundRows.length === 5, 'got ' + refundRows.length);
check('audit: one per refunded playerId',
  refundRows.map((a) => Number(a.target)).sort((a, b) => a - b).join(',') ===
  Object.values(PLAYERS).filter((p) => p.expectLive > 0).map((p) => p.playerId).sort((a, b) => a - b).join(','));
check('audit: A row carries basis + +8000000000',
  refundRows.find((a) => Number(a.target) === PLAYERS.A.playerId).detail.includes('[basis:live, bundle:bundle-once]') &&
  refundRows.find((a) => Number(a.target) === PLAYERS.A.playerId).detail.includes('+8000000000'));
// Ownership rows stay after the refund.
r = await call('/api/shop/mine', 'GET', undefined, PLAYERS.A.token);
check('A still owns items after refund (audit trail stays)',
  r.status === 200 && r.data.items && r.data.items.length === 2);

// ---------------------------------------------------------- run 2 (SEED basis: idempotency across bases)
r = await call('/api/admin/app/shop-refund/run', 'POST', { priceBasis: 'seed', bundlePolicy: 'bundle-once' }, ADMIN);
check('run2 (seed basis after live run): pays 0 additional coins', r.data.totalCoins === 0);
check('run2: playersRefunded 0', r.data.playersRefunded === 0);
check('run2: all 5 skipped as already-refunded', r.data.alreadyRefundedCount === 5,
  'got ' + r.data.alreadyRefundedCount);
for (const [letter, p] of Object.entries(PLAYERS)) {
  r = await call('/api/auth/me', 'GET', undefined, p.token);
  const want = 1000000 + p.expectLive;
  check('run2 balance unchanged ' + letter + ' = ' + want, r.data.coins === want);
}
r = await call('/api/admin/app/audit', 'GET', undefined, ADMIN);
check('audit: still exactly 5 app-shop-refund rows after run 2',
  (r.data.audit || []).filter((a) => a.action === 'app-shop-refund').length === 5);

console.log(`\nshop-refund-e2e: ALL ${passCount} CHECKS PASSED`);
