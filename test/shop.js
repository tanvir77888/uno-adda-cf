/*
 * SHOP-ABSENT tests (v5.26.7 — shop REMOVED, owner 2026-11-27).
 *
 * This file used to be the shop suite (Package 3, v5.20). It now PROVES
 * the shop is gone — it does NOT test shop behaviour. Plain
 * `node test/shop.js` — NO wrangler, NO server, NO network.
 *
 * What it pins:
 *   - the shop client + server modules are deleted (no file to import,
 *     no file to load, no file to fetch);
 *   - index.html carries no shop UI, no shop button/nav, no shop
 *     <script>/<link>, and no reference to assets/shop/;
 *   - app.js calls no shop code and fetches no shop endpoint;
 *   - the admin app carries no shop page, loader or bridge call;
 *   - the server answers every shop route 410 (stub present in
 *     accounts.js) and never sends equipped shop data (equippedOf
 *     returns {} in room.js; equipped: {} at every accounts.js site).
 *
 * Live behaviour (410s, empty equipped maps, bot-game snapshots) is
 * pinned by test/shop-visibility.js (live section) and by the shop
 * blocks in test/accounts.js / test/admin-app.js.
 * Exits non-zero on the FIRST failure (repo style).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');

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

const appJs = readFileSync(path.join(PUB, 'app.js'), 'utf8');
const indexHtml = readFileSync(path.join(PUB, 'index.html'), 'utf8');
const accountsJs = readFileSync(path.join(ROOT, 'src', 'accounts.js'), 'utf8');
const roomJs = readFileSync(path.join(ROOT, 'src', 'room.js'), 'utf8');
const adminJs = readFileSync(path.join(PUB, 'admin', 'admin.js'), 'utf8');
const adminHtml = readFileSync(path.join(PUB, 'admin', 'index.html'), 'utf8');

// ------------------------------------------------------------ files deleted
for (const f of ['public/shop.js', 'public/shop-apply.js', 'public/shop-apply.css', 'public/shop.css']) {
  check('deleted: ' + f + ' does not exist', !existsSync(path.join(ROOT, f)));
}
// src/shop-api.js is KEPT (not deleted) — the refund migration lives
// there (lag-refund-migration.diff adds runShopRefund etc.). The shop
// routes inside it are gated to 410 instead; see the server checks.
check('kept for refund: src/shop-api.js still exists', existsSync(path.join(ROOT, 'src', 'shop-api.js')));
check('kept for refund: shop-api.js gates handleShopRoute to 410',
  readFileSync(path.join(ROOT, 'src', 'shop-api.js'), 'utf8').includes("if (path === '/api/shop' || path.startsWith('/api/shop/')) return json({ error: 'shop_removed' }, 410);"));
check('kept for refund: shop-api.js gates upsert/delete cores to shop_removed',
  (readFileSync(path.join(ROOT, 'src', 'shop-api.js'), 'utf8').match(/return \{ ok: false, error: 'shop_removed' \};/g) || []).length === 2);
check('kept for refund: seedShop / listShopItems / equippedMap stay functional (refund reads them)',
  (() => { const s = readFileSync(path.join(ROOT, 'src', 'shop-api.js'), 'utf8');
    return s.includes('export function seedShop') && s.includes('export function listShopItems') && s.includes('export function equippedMap'); })());
// Shop art stays on disk (reversible) — the runtime just never fetches it.
check('kept (reversible): public/assets/shop/ still on disk', existsSync(path.join(PUB, 'assets', 'shop')));

// ------------------------------------------------------------ index.html: no shop anywhere
check('index: no shop stylesheet links', !indexHtml.includes('shop.css') && !indexHtml.includes('shop-apply.css'));
check('index: no shop scripts', !indexHtml.includes('shop.js') && !indexHtml.includes('shop-apply.js'));
check('index: no shop button', !indexHtml.includes('id="btn-shop"') && !indexHtml.includes('shop-open-btn'));
check('index: no shop modal', !indexHtml.includes('id="shop-modal"') && !indexHtml.includes('id="shop-grid-wrap"') && !indexHtml.includes('id="shop-coins"') && !indexHtml.includes('id="btn-shop-close"'));
check('index: no shop bottom-nav entry', !indexHtml.includes('data-nav="shop"'));
check('index: no assets/shop/ reference at all', !indexHtml.includes('assets/shop/'));
check('index: level-frames + fx scripts still load before app.js',
  indexHtml.indexOf('<script src="level-frames.js">') > 0 &&
  indexHtml.indexOf('<script src="fx.js">') > indexHtml.indexOf('<script src="level-frames.js">') &&
  indexHtml.indexOf('<script src="app.js">') > indexHtml.indexOf('<script src="fx.js">'));

// ------------------------------------------------------------ app.js: no shop code paths
for (const fn of ['openShop(', 'maybeShopPopup(', 'maybeOpenShopFromHash(', 'refreshShopGrid(', 'shopKeyFromHash(', 'clearShopHash(']) {
  check('app.js: no ' + fn, !appJs.includes(fn));
}
for (const call of ['ShopApply.applySnapshot', 'ShopApply.init', 'ShopApply.setSeatEquipped', 'ShopApply.cardbackForSeat', 'ShopApply.getEquipped', 'ShopApply.onSeatEntered', 'ShopApply.onSeatWon', 'window.ShopApply']) {
  check('app.js: no ' + call, !appJs.includes(call));
}
// Carve-out: 'ShopApply.badgesHtml' / 'applyAvatarShop' still appear in
// two COMMENT lines inside ringSeatHtml (F2/F5-owned) — no code calls
// them any more; the window.ShopApply check above proves that.
check('app.js: ShopApply.badgesHtml / applyAvatarShop appear only in ring comments, never as code',
  !/window\.ShopApply/.test(appJs) && (appJs.match(/ShopApply\.badgesHtml/g) || []).length === 1 &&
  (appJs.match(/applyAvatarShop/g) || []).length === 1);
check('app.js: no shop API fetch', !appJs.includes("apiGet('/api/shop") && !appJs.includes('"/api/shop"') && !appJs.includes("'/api/shop'"));
check('app.js: no shop-modal in the back-button overlay list', !appJs.includes("'shop-modal'"));
check('app.js: no shop-frame / shop-crown wrap markup outside the ring carve-out',
  !appJs.includes('shop-frame-wrap') && !appJs.includes('board-frame-wrap') && !appJs.includes('data-shop-frame'));
check('app.js: no shop nameglow / badge markup', !appJs.includes('shop-nameglow') && !appJs.includes('shop-badges') && !appJs.includes('shop-badge'));
check('app.js: no cardback / table-theme shop dataset writes',
  !appJs.includes('dataset.cardback =') && !appJs.includes("dataset.shopTabletheme = '1'"));
check('app.js: no shop hash deep-link handling', !appJs.includes('#shop-'));
// Carve-out CLOSED (v5.26.7 integration): the F2/F5 board diff deleted
// ringSeatHtml's inline crown <img> — the last assets/shop/ reference.
// Zero references remain in client code.
const shopAssetHits = (appJs.match(/assets\/shop\//g) || []).length;
check('app.js: zero assets/shop/ references left (shop REMOVED v5.26.7)', shopAssetHits === 0, 'hits=' + shopAssetHits);
// Level frames are NOT shop — they must still be wired.
check('app.js: level frames still wired (paintLevelFrame + LevelFrames.wrapAvatar)',
  appJs.includes('paintLevelFrame(') && appJs.includes('LevelFrames.wrapAvatar'));

// ------------------------------------------------------------ admin: no shop pages
check('admin.js: no shop page loaders', !adminJs.includes("PAGE_LOADERS.shop") && !adminJs.includes("PAGE_LOADERS['shop-edit']"));
check('admin.js: no shop bridge calls', !adminJs.includes("api('/shop") && !adminJs.includes("'/shop/save'") && !adminJs.includes("'/shop/delete'"));
check('admin.js: no shop section keys', !adminJs.includes("shop: 'game'") && !adminJs.includes("shop: 'দোকান'"));
check('admin.js: coin grant/deduct (NOT shop) still present',
  adminJs.includes('grant-all') && adminJs.includes('deduct'));
check('admin.html: no shop menu rows', !adminHtml.includes('data-go="shop"') && !adminHtml.includes('data-go="shop-edit"'));
check('admin.html: no shop pages', !adminHtml.includes('id="page-shop"') && !adminHtml.includes('id="page-shop-edit"'));

// ------------------------------------------------------------ server: 410 + empty equipped
check('server: accounts.js keeps the shop-api import (extended by the refund diff)',
  accountsJs.includes("import { handleShopRoute, seedShop, listShopItems, upsertShopItem, deleteShopItem, equippedMap, runShopRefund, previewShopRefund, normalizePriceBasis, normalizeBundlePolicy } from './shop-api.js';"));
check('server: the 410 stub precedes the handleShopRoute call in accounts.js',
  accountsJs.indexOf("path === '/api/shop' || path.startsWith('/api/shop/')") > 0 &&
  accountsJs.indexOf("path === '/api/shop' || path.startsWith('/api/shop/')") < accountsJs.indexOf('handleShopRoute(this, request, path, method, url, acct)'));
check('server: admin shop-delete handler tail kept verbatim (refund hunk anchor)',
  accountsJs.includes("return json({ ok: true, key: r.key });"));
check('server: /api/shop* answers 410 shop_removed',
  accountsJs.includes("return json({ error: 'shop_removed' }, 410)") && accountsJs.includes("path === '/api/shop' || path.startsWith('/api/shop/')"));
check('server: admin shop bridge answers 410 shop_removed (list + save direct, delete via core)',
  accountsJs.includes("if (sub === '/shop' && method === 'GET') {\n      return json({ error: 'shop_removed' }, 410);") &&
  accountsJs.includes("if (sub === '/shop/save' && method === 'POST') {\n      return json({ error: 'shop_removed' }, 410);") &&
  accountsJs.includes("r.error === 'shop_removed' ? 410"));
check('server: no shopOwnedUntil staging left', !accountsJs.includes('shopOwnedUntil'));
check('server: gift push tap lands on home, not a shop deep link',
  accountsJs.includes("case 'gift': return '/';") && !accountsJs.includes('/#shop-gift_box'));
check('server: room.js equippedOf always returns {}',
  /function equippedOf\(v\) \{\s*\n\s*return \{\};/.test(roomJs));
check('server: room.js entryEffectAux returns null', /entryEffectAux\(seat\) \{\s*\n\s*\/\/[^\n]*\n\s*return null;/.test(roomJs));
check('server: room.js winEffectAuxes returns []', /winEffectAuxes\(room\) \{\s*\n\s*\/\/[^\n]*\n\s*return \[\];/.test(roomJs));
check('server: room.js refresh_equipped answers Shop removed',
  roomJs.includes("return this.sendError(ws, 'Shop removed')"));
check('server: shop_owned rows deliberately KEPT (refund migration reads them)',
  roomJs.includes('shop_owned / shop_equipped ROWS are deliberately left'));

console.log(`\nSHOP-ABSENT (static): ALL ${passCount} CHECKS PASSED`);
