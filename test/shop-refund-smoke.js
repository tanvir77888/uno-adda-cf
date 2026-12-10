/*
 * Shop-refund HTTP smoke test (v5.26.7, final tree — shop REMOVED).
 * Requires a FRESH wrangler dev server:
 *   ./node_modules/.bin/wrangler dev --port 8917 --ip 127.0.0.1 \
 *     --var ADMIN_PHONE:01711111111
 *   BASE_URL=http://127.0.0.1:8917 node test/shop-refund-smoke.js
 *
 * The buy-based end-to-end (test/shop-refund-e2e.js) cannot run on this
 * tree — buying is gone by design (410) — so this file proves what CAN
 * be proven over HTTP here: the shop really is removed, the refund
 * endpoints are live + admin-gated + validated, preview/run work on an
 * empty state and are idempotent. The full purchase -> refund flow is
 * proven in-process by test/shop-refund.js (82 checks, same functions,
 * same data shapes) and, pre-removal, by the e2e (87/87). The live
 * preview at deploy time (real catalog + real shop_owned rows, read
 * only) is the final totals proof before the run.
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

// ---------------------------------------------------------- admin setup
let r = await call('/api/admin/app/auth/setup', 'POST', { pass: 'testpass123' });
if (r.status === 409) {
  r = await call('/api/admin/app/auth/login', 'POST', { pass: 'testpass123' });
}
check('admin setup/login ok', r.status === 200 && !!r.data.token, 'status=' + r.status);
const ADMIN = r.data.token;

// ---------------------------------------------------------- shop is removed on this tree
// Auth runs before the shop gate: an unauthenticated /api/shop call is
// 401, not 410 — the 410 stub sits inside the authed routes.
r = await call('/api/shop', 'GET');
check('GET /api/shop without token -> 401 (auth runs before the shop gate)',
  r.status === 401, 'status=' + r.status + ' ' + JSON.stringify(r.data).slice(0, 120));
r = await call('/api/admin/app/shop', 'GET', undefined, ADMIN);
check('admin GET /shop -> 410 shop_removed', r.status === 410, 'status=' + r.status);

// One player, to prove the shop is closed even for a signed-in player.
r = await call('/api/auth/signup', 'POST', { phone: '01810000099', password: 'testpass123', name: 'Refund Smoke' });
check('signup ok', r.status === 200 && !!r.data.token && r.data.profile.coins === 1000000, 'status=' + r.status);
const PLAYER = r.data.token;
r = await call('/api/shop', 'GET', undefined, PLAYER);
check('GET /api/shop with player token -> 410 shop_removed', r.status === 410 && r.data.error === 'shop_removed',
  'status=' + r.status + ' ' + JSON.stringify(r.data).slice(0, 120));
r = await call('/api/shop/buy', 'POST', { itemKey: 'frame_gold' }, PLAYER);
check('POST /api/shop/buy -> 410 shop_removed', r.status === 410, 'status=' + r.status + ' ' + JSON.stringify(r.data).slice(0, 120));
r = await call('/api/auth/me', 'GET', undefined, PLAYER);
check('player balance untouched (1,000,000)', r.data.coins === 1000000, 'got ' + r.data.coins);

// ---------------------------------------------------------- refund endpoints: gating + validation
r = await call('/api/admin/app/shop-refund/run', 'POST', {});
check('refund run without admin token -> 401', r.status === 401, 'status=' + r.status);
r = await call('/api/admin/app/shop-refund/preview', 'GET');
check('refund preview without admin token -> 401', r.status === 401, 'status=' + r.status);
r = await call('/api/admin/app/shop-refund/run', 'POST', { priceBasis: 'bogus' }, ADMIN);
check('refund run with bogus priceBasis -> 400', r.status === 400, 'status=' + r.status);
r = await call('/api/admin/app/shop-refund/run', 'POST', { bundlePolicy: 'bogus' }, ADMIN);
check('refund run with bogus bundlePolicy -> 400', r.status === 400, 'status=' + r.status);

// ---------------------------------------------------------- preview + run on an empty state
r = await call('/api/admin/app/shop-refund/preview', 'GET', undefined, ADMIN);
check('preview ok', r.status === 200 && r.data.ok === true && r.data.dryRun === true, 'status=' + r.status);
check('preview: both bases present', !!r.data.bases && !!r.data.bases.live && !!r.data.bases.seed);
check('preview: live payableTotal 0 (fresh server, no owners)',
  r.data.bases.live.payableTotal === 0, 'got ' + r.data.bases.live.payableTotal);
check('preview: seed payableTotal 0', r.data.bases.seed.payableTotal === 0, 'got ' + r.data.bases.seed.payableTotal);
check('preview: playersWithItems 0', r.data.bases.live.playersWithItems === 0);

r = await call('/api/admin/app/shop-refund/run', 'POST', { priceBasis: 'live', bundlePolicy: 'bundle-once' }, ADMIN);
check('run1 (live) ok', r.status === 200 && r.data.ok === true && r.data.dryRun === false, 'status=' + r.status);
check('run1: echoes priceBasis live + bundle-once', r.data.priceBasis === 'live' && r.data.bundlePolicy === 'bundle-once');
check('run1: playersRefunded 0', r.data.playersRefunded === 0, 'got ' + r.data.playersRefunded);
check('run1: totalCoins 0', r.data.totalCoins === 0, 'got ' + r.data.totalCoins);

r = await call('/api/admin/app/shop-refund/run', 'POST', { priceBasis: 'seed', bundlePolicy: 'bundle-once' }, ADMIN);
check('run2 (seed basis): still pays 0 (idempotent on empty state)', r.data.totalCoins === 0 && r.data.playersRefunded === 0,
  'got totalCoins=' + r.data.totalCoins + ' playersRefunded=' + r.data.playersRefunded);

r = await call('/api/admin/app/audit', 'GET', undefined, ADMIN);
check('audit: no app-shop-refund rows on empty state',
  (r.data.audit || []).filter((a) => a.action === 'app-shop-refund').length === 0);

r = await call('/api/auth/me', 'GET', undefined, PLAYER);
check('player balance still 1,000,000 after empty runs', r.data.coins === 1000000, 'got ' + r.data.coins);

console.log(`\nshop-refund-smoke: ALL ${passCount} CHECKS PASSED`);
process.exit(0);
