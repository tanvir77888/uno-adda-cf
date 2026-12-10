/*
 * Shop-refund migration tests (v5.26.7, owner decision 2026-11-27 16:39).
 *
 * Plain `node test/shop-refund.js` — NO wrangler, NO server, NO network.
 * Covers runShopRefund / computeShopRefund / previewShopRefund from
 * src/shop-api.js against a real in-memory SQLite DB with the same
 * fake-AccountsDO shim shape test/shop.js uses. The live end-to-end
 * proof (real buys -> real endpoint -> real balances) is
 * test/shop-refund-e2e.js on wrangler.
 *
 * Hand-computed expectations — "LIVE" prices below are the TRUE live
 * catalog values re-read 2026-11-27 16:44 (refund-totals.json):
 * frame_gold 5,000,000,000 / win_trophy 3,000,000,000 /
 * vip_badge 5,000,000,000 / limited_crown 200,000,000 (validity now
 * PERMANENT live, seed said 30d) / bundle_chest 10,000,000,000 /
 * gift_box 1,000,000,000 / cardback_neon 250,000,000 /
 * emoji_pack 15,000,000 / nameglow_plate 4,000,000,000.
 * Seed prices are the SHOP_ITEMS defaults (frame_gold 50,000 etc.).
 */
import { DatabaseSync } from 'node:sqlite';
import {
  SHOP_REFUNDS_DDL,
  seedShop,
  listShopItems,
  computeShopRefund,
  runShopRefund,
  previewShopRefund,
  BUNDLE_CHEST_COMPONENTS,
} from '../src/shop-api.js';
// NOTE: upsertShopItem / deleteShopItem are intentionally NOT imported:
// they hard-return {ok:false, error:'shop_removed'} post-shop-removal,
// so this suite seeds prices / deletions by direct SQL (see setLivePrice).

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

const NOW = Date.now();
const LIVE = {
  frame_gold: 5000000000, win_trophy: 3000000000, vip_badge: 5000000000,
  limited_crown: 200000000, bundle_chest: 10000000000, gift_box: 1000000000,
  cardback_neon: 250000000, emoji_pack: 15000000, nameglow_plate: 4000000000,
};

function makeAccounts() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE IF NOT EXISTS accounts (phone TEXT PRIMARY KEY, player_id INTEGER UNIQUE, name TEXT, coins INTEGER NOT NULL DEFAULT 0)');
  const settings = {};
  const sqlShim = {
    exec(sql, ...params) {
      const t = String(sql).trim().toUpperCase();
      if (/^(SELECT|PRAGMA|WITH)\b/.test(t)) {
        return { toArray: () => db.prepare(String(sql)).all(...params) };
      }
      if (params.length) db.prepare(String(sql)).run(...params);
      else db.exec(String(sql));
      return { toArray: () => [] };
    },
  };
  const coinsOf = (phone) => {
    const row = db.prepare('SELECT coins FROM accounts WHERE phone = ?').get(phone);
    return row ? row.coins : 0;
  };
  const audits = [];
  return {
    sql: () => sqlShim,
    getSetting: (k) => (k in settings ? settings[k] : null),
    setSetting: (k, v) => { settings[k] = v; },
    creditCoins: (phone, delta) => {
      db.prepare('UPDATE accounts SET coins = coins + ? WHERE phone = ?').run(delta, phone);
      return coinsOf(phone);
    },
    audit: (adminPhone, action, target, detail) => { audits.push({ adminPhone, action, target, detail }); },
    _db: db, _coinsOf: coinsOf, _audits: audits,
  };
}

function addPlayer(acct, phone, playerId, name, coins) {
  acct.sql().exec('INSERT INTO accounts (phone, player_id, name, coins) VALUES (?, ?, ?, ?)', phone, playerId, name, coins);
}
function own(acct, phone, key, ownedUntil) {
  acct.sql().exec('INSERT INTO shop_owned (phone, key, owned_until) VALUES (?, ?, ?)', phone, key, ownedUntil == null ? null : ownedUntil);
}
function setLivePrice(acct, key, price, validity) {
  // Post-shop-removal (v5.26.7) upsertShopItem hard-returns
  // {ok:false, error:'shop_removed'} and the admin save route is 410 —
  // the shop agent gated WRITES, correctly. The migration only READS
  // shop_items prices (via listShopItems), so seeding the price by
  // direct SQL here is equivalent for what this suite proves, and it
  // keeps the production gating exactly as the shop agent intended.
  const cur = listShopItems(acct).find((i) => i.key === key);
  acct.sql().exec('UPDATE shop_items SET price = ?, validity = ? WHERE key = ?', price, validity || ((cur && cur.validity) || 'permanent'), key);
  const after = listShopItems(acct).find((i) => i.key === key);
  check('live price set for ' + key + ' = ' + price, after && after.price === price);
}

// ---------------------------------------------------------------- setup
console.log('--- shop-refund in-process (live basis)');
const acct = makeAccounts();
check('seedShop seeds 16 items', seedShop(acct) === true);
for (const [k, p] of Object.entries(LIVE)) setLivePrice(acct, k, p);
// Live validity update (refund-totals 16:44): limited_crown is now
// PERMANENT live (seed said 30d) — the refund must read LIVE validity.
setLivePrice(acct, 'limited_crown', LIVE.limited_crown, 'permanent');

// P1 (1001): frame_gold (permanent) + win_trophy EXPIRED + ghost key
//   live: 5,000,000,000 + 3,000,000,000 + 0 = 8,000,000,000 (full price, no pro-rating)
//   seed: 50,000 + 30,000 + 0 = 80,000
addPlayer(acct, '01800000001', 1001, 'Refund A', 1000000);
own(acct, '01800000001', 'frame_gold', null);
own(acct, '01800000001', 'win_trophy', NOW - 1000); // expired 1s ago
own(acct, '01800000001', 'ghost_item', null); // in neither catalog nor seed
// P2 (1002): bundle + all 4 components -> bundle price ONLY (10,000,000,000 live / 100,000 seed)
addPlayer(acct, '01800000002', 1002, 'Refund B', 550000000);
own(acct, '01800000002', 'bundle_chest', null);
for (const c of BUNDLE_CHEST_COMPONENTS) own(acct, '01800000002', c, null);
// P3 (1003): gift_box, but ALREADY refunded before run 1 (pre-seeded claim, live basis)
addPlayer(acct, '01800000003', 1003, 'Refund C', 1000000);
own(acct, '01800000003', 'gift_box', null);
acct.sql().exec(SHOP_REFUNDS_DDL);
acct.sql().exec(
  "INSERT INTO shop_refunds (phone, player_id, total, price_basis, items_json, created_at) VALUES (?, ?, ?, 'live', ?, ?)",
  '01800000003', 1003, 1000000000, JSON.stringify([{ key: 'gift_box', amount: 1000000000, source: 'live' }]), NOW - 60000
);
// P4 (1004): cardback_neon, then DELETED from the live catalog
//   live basis: seed fallback 25,000; seed basis: 25,000
addPlayer(acct, '01800000004', 1004, 'Refund D', 1000000);
own(acct, '01800000004', 'cardback_neon', null);
// deleteShopItem is hard-gated post-shop-removal (see setLivePrice
// note) — direct SQL here is the equivalent setup for this suite.
acct.sql().exec('DELETE FROM shop_items WHERE key = ?', 'cardback_neon');
check('catalog delete of cardback_neon ok', !listShopItems(acct).some((i) => i.key === 'cardback_neon'));
// P5 (1005): no purchases at all
addPlayer(acct, '01800000005', 1005, 'Refund E', 1000000);
// P6 (1006): limited_crown only — live validity PERMANENT (seed: 30d)
//   live: 200,000,000; seed: 200,000
addPlayer(acct, '01800000006', 1006, 'Refund F', 1000000);
own(acct, '01800000006', 'limited_crown', null);

// ---------------------------------------------------------------- preview: BOTH bases (writes nothing)
const preview = previewShopRefund(acct, {});
check('preview: dryRun flag', preview.dryRun === true);
check('preview: live payableTotal 18,200,025,000',
  preview.bases.live.payableTotal === 18200025000, 'got ' + preview.bases.live.payableTotal);
check('preview: seed payableTotal 405,000 (80k+100k+25k+200k)',
  preview.bases.seed.payableTotal === 405000, 'got ' + preview.bases.seed.payableTotal);
check('preview: live P1 total 8,000,000,000 / seed P1 total 80,000',
  preview.bases.live.players.find((p) => p.playerId === 1001).total === 8000000000 &&
  preview.bases.seed.players.find((p) => p.playerId === 1001).total === 80000);
check('preview: live P2 total 10,000,000,000 (bundle once) / seed 100,000',
  preview.bases.live.players.find((p) => p.playerId === 1002).total === 10000000000 &&
  preview.bases.seed.players.find((p) => p.playerId === 1002).total === 100000);
check('preview: P1 win_trophy flagged expired but full price (live)',
  (() => { const w = preview.bases.live.players.find((p) => p.playerId === 1001).items.find((i) => i.key === 'win_trophy');
    return w && w.expired === true && w.amount === 3000000000 && w.source === 'live'; })());
check('preview: P1 ghost_item 0/unknown + error recorded (both bases)',
  (() => { const g = preview.bases.live.players.find((p) => p.playerId === 1001).items.find((i) => i.key === 'ghost_item');
    return g && g.amount === 0 && g.source === 'unknown' && preview.bases.live.errors.some((e) => e.key === 'ghost_item'); })());
check('preview: P2 components 0/bundle-granted (live)',
  preview.bases.live.players.find((p) => p.playerId === 1002).items
    .filter((i) => BUNDLE_CHEST_COMPONENTS.includes(i.key))
    .every((i) => i.amount === 0 && i.source === 'bundle-granted'));
check('preview: P4 total 25,000 seed-fallback (live) / seed (seed basis)',
  preview.bases.live.players.find((p) => p.playerId === 1004).items[0].source === 'seed-fallback' &&
  preview.bases.seed.players.find((p) => p.playerId === 1004).items[0].source === 'seed');
check('preview: P6 limited_crown validity reads LIVE permanent, not seed 30',
  preview.bases.live.players.find((p) => p.playerId === 1006).items[0].validity === 'permanent');
check('preview: already-refunded [1003] in both bases',
  JSON.stringify(preview.bases.live.players.filter((p) => p.alreadyRefunded).map((p) => p.playerId)) === '[1003]' &&
  JSON.stringify(preview.bases.seed.players.filter((p) => p.alreadyRefunded).map((p) => p.playerId)) === '[1003]');
check('preview: noPurchases 1 (P5) in both bases',
  preview.bases.live.noPurchases === 1 && preview.bases.seed.noPurchases === 1);
check('preview wrote no claim rows (only P3 pre-seeded)',
  acct.sql().exec('SELECT COUNT(*) AS c FROM shop_refunds').toArray()[0].c === 1);
check('preview left balances untouched', acct._coinsOf('01800000001') === 1000000);

// ---------------------------------------------------------------- dry-run (single basis) writes nothing
const dry = runShopRefund(acct, { dryRun: true, priceBasis: 'live', bundlePolicy: 'bundle-once' });
check('dryRun: totalCoins 0 (nothing paid)', dry.totalCoins === 0);
check('dryRun: echoes priceBasis live + bundle-once', dry.priceBasis === 'live' && dry.bundlePolicy === 'bundle-once');
check('dryRun wrote no claim rows', acct.sql().exec('SELECT COUNT(*) AS c FROM shop_refunds').toArray()[0].c === 1);

// ---------------------------------------------------------------- run 1 (apply, LIVE basis)
const run1 = runShopRefund(acct, { priceBasis: 'live', bundlePolicy: 'bundle-once' });
check('run1: playersRefunded 4', run1.playersRefunded === 4, 'got ' + run1.playersRefunded);
check('run1: totalCoins 18,200,025,000', run1.totalCoins === 18200025000, 'got ' + run1.totalCoins);
check('run1: alreadyRefunded [1003]', JSON.stringify(run1.alreadyRefunded) === '[1003]');
check('run1: P1 balance 8,001,000,000', acct._coinsOf('01800000001') === 8001000000, 'got ' + acct._coinsOf('01800000001'));
check('run1: P2 balance 10,550,000,000', acct._coinsOf('01800000002') === 10550000000, 'got ' + acct._coinsOf('01800000002'));
check('run1: P3 balance unchanged 1,000,000 (already refunded)', acct._coinsOf('01800000003') === 1000000);
check('run1: P4 balance 1,025,000', acct._coinsOf('01800000004') === 1025000, 'got ' + acct._coinsOf('01800000004'));
check('run1: P5 balance unchanged 1,000,000', acct._coinsOf('01800000005') === 1000000);
check('run1: P6 balance 201,000,000', acct._coinsOf('01800000006') === 201000000, 'got ' + acct._coinsOf('01800000006'));
check('run1: exactly one claim row per player with items (5 total)',
  acct.sql().exec('SELECT COUNT(*) AS c FROM shop_refunds').toArray()[0].c === 5);
check('run1: claim totals match paid totals',
  acct.sql().exec('SELECT player_id, total FROM shop_refunds ORDER BY player_id').toArray()
    .map((r) => r.player_id + ':' + r.total).join(',') === '1001:8000000000,1002:10000000000,1003:1000000000,1004:25000,1006:200000000');
check('run1: claim rows record price_basis live',
  acct.sql().exec("SELECT COUNT(*) AS c FROM shop_refunds WHERE price_basis = 'live'").toArray()[0].c === 5);
check('run1: exactly 4 app-shop-refund audit rows, one per refunded player',
  acct._audits.filter((a) => a.action === 'app-shop-refund').length === 4 &&
  acct._audits.filter((a) => a.action === 'app-shop-refund').map((a) => a.target).sort().join(',') === '1001,1002,1004,1006');
check('run1: audit detail carries basis + total + per-item amounts',
  acct._audits.find((a) => a.target === '1001').detail.includes('[basis:live, bundle:bundle-once]') &&
  acct._audits.find((a) => a.target === '1001').detail.includes('+8000000000') &&
  acct._audits.find((a) => a.target === '1001').detail.includes('win_trophy=3000000000(live,expired)'));
check('run1: shop_owned rows NOT deleted (audit trail stays)',
  acct.sql().exec('SELECT COUNT(*) AS c FROM shop_owned').toArray()[0].c === 11);
check('run1: P2 claim items_json lists components as bundle-granted',
  JSON.parse(acct.sql().exec("SELECT items_json FROM shop_refunds WHERE phone = '01800000002'").toArray()[0].items_json)
    .filter((i) => BUNDLE_CHEST_COMPONENTS.includes(i.key)).every((i) => i.amount === 0 && i.source === 'bundle-granted'));

// ---------------------------------------------------------------- run 2 (immediate re-run, same basis: idempotency)
const run2 = runShopRefund(acct, { priceBasis: 'live', bundlePolicy: 'bundle-once' });
check('run2: pays 0 additional coins', run2.totalCoins === 0);
check('run2: playersRefunded 0', run2.playersRefunded === 0);
check('run2: all 5 item-holders skipped as already-refunded',
  JSON.stringify(run2.alreadyRefunded.sort((a, b) => a - b)) === '[1001,1002,1003,1004,1006]');
check('run2: balances unchanged after re-run',
  acct._coinsOf('01800000001') === 8001000000 && acct._coinsOf('01800000002') === 10550000000 &&
  acct._coinsOf('01800000006') === 201000000);
check('run2: no new audit rows (still 4)',
  acct._audits.filter((a) => a.action === 'app-shop-refund').length === 4);
check('run2: no new claim rows (still 5)',
  acct.sql().exec('SELECT COUNT(*) AS c FROM shop_refunds').toArray()[0].c === 5);

// ---------------------------------------------------------------- run 3 (re-run under the OTHER basis: still pays 0)
const run3 = runShopRefund(acct, { priceBasis: 'seed', bundlePolicy: 'bundle-once' });
check('run3 (seed basis after live run): pays 0 — claim blocks any basis switch',
  run3.totalCoins === 0 && run3.playersRefunded === 0 && run3.alreadyRefundedCount === 5);

// ---------------------------------------------------------------- bundle-policy per-row override (fresh DB)
// GAP-4 naive number: 10B chest + 5B + 250M + 15M + 4B components = 19,265,000,000
console.log('--- bundle-policy per-row override');
const acct2 = makeAccounts();
check('override: seed ok', seedShop(acct2) === true);
for (const [k, p] of Object.entries(LIVE)) setLivePrice(acct2, k, p);
addPlayer(acct2, '01800000009', 1009, 'Refund F', 1000000);
own(acct2, '01800000009', 'bundle_chest', null);
for (const c of BUNDLE_CHEST_COMPONENTS) own(acct2, '01800000009', c, null);
const runO = runShopRefund(acct2, { priceBasis: 'live', bundlePolicy: 'per-row' });
check('override: bundle + components at live price = 19,265,000,000 (GAP-4 naive)',
  runO.totalCoins === 19265000000, 'got ' + runO.totalCoins);
check('override: balance 19,266,000,000', acct2._coinsOf('01800000009') === 19266000000);

// ---------------------------------------------------------------- SEED basis run (fresh DB) + live re-run pays 0
console.log('--- seed-basis run');
const acct4 = makeAccounts();
check('seed-run: seed ok', seedShop(acct4) === true);
for (const [k, p] of Object.entries(LIVE)) setLivePrice(acct4, k, p);
addPlayer(acct4, '01800000011', 1011, 'Refund G', 1000000);
own(acct4, '01800000011', 'frame_gold', null);
own(acct4, '01800000011', 'win_trophy', NOW - 1000);
addPlayer(acct4, '01800000012', 1012, 'Refund H', 2000000);
own(acct4, '01800000012', 'bundle_chest', null);
for (const c of BUNDLE_CHEST_COMPONENTS) own(acct4, '01800000012', c, null);
const runS = runShopRefund(acct4, { priceBasis: 'seed', bundlePolicy: 'bundle-once' });
check('seed-run: totalCoins 180,000 (80k + 100k)', runS.totalCoins === 180000, 'got ' + runS.totalCoins);
check('seed-run: P-G balance 1,080,000', acct4._coinsOf('01800000011') === 1080000);
check('seed-run: P-H balance 2,100,000', acct4._coinsOf('01800000012') === 2100000);
check('seed-run: claim rows record price_basis seed',
  acct4.sql().exec("SELECT COUNT(*) AS c FROM shop_refunds WHERE price_basis = 'seed'").toArray()[0].c === 2);
check('seed-run: audit detail carries [basis:seed',
  acct4._audits.find((a) => a.target === '1011').detail.includes('[basis:seed'));
const runS2 = runShopRefund(acct4, { priceBasis: 'live', bundlePolicy: 'bundle-once' });
check('seed-run then live re-run: pays 0 (claim blocks basis switch)',
  runS2.totalCoins === 0 && runS2.alreadyRefundedCount === 2);

// ---------------------------------------------------------------- computeShopRefund is read-only
const acct3 = makeAccounts();
seedShop(acct3);
addPlayer(acct3, '01800000013', 1013, 'Refund I', 5000000);
own(acct3, '01800000013', 'frame_gold', null);
const plan = computeShopRefund(acct3, { priceBasis: 'live' });
check('compute: plan prices frame_gold at SEED 50,000 via live catalog (no admin override here)',
  plan.players[0].total === 50000 && plan.players[0].items[0].source === 'live');
check('compute wrote no claim rows',
  acct3.sql().exec('SELECT COUNT(*) AS c FROM shop_refunds').toArray()[0].c === 0);

console.log(`\nshop-refund: ALL ${passCount} CHECKS PASSED`);
