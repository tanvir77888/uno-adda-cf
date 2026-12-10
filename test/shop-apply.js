/*
 * SHOP-APPLY-ABSENT tests (v5.26.7 — shop REMOVED, owner 2026-11-27).
 *
 * This file used to test shop-apply.js (v5.26.3 shop-visibility): the
 * per-seat passes (frame swap, crown, name glow + badges, emoji
 * strip), the win/entry hooks, and the CSS guards. The module is
 * DELETED, so this suite now PROVES the whole apply system is gone —
 * including the lag mechanism itself (LAG-REPORT-FINAL §3 #1: the
 * MutationObserver on documentElement scheduling a full-document
 * applyAll() on every DOM mutation, plus the per-snapshot
 * onSnapshot -> applySnapshot pass — 46% of CPU, 72% of the window
 * blocked). Plain `node test/shop-apply.js` — NO wrangler, NO server,
 * NO network. Exits non-zero on the FIRST failure (repo style).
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
const styleCss = readFileSync(path.join(PUB, 'style.css'), 'utf8');

// ------------------------------------------------------------ module deleted, never loaded
check('deleted: public/shop-apply.js does not exist', !existsSync(path.join(PUB, 'shop-apply.js')));
check('deleted: public/shop-apply.css does not exist', !existsSync(path.join(PUB, 'shop-apply.css')));
check('kept for refund: src/shop-api.js still exists (routes gated, not deleted)',
  existsSync(path.join(ROOT, 'src', 'shop-api.js')) &&
  readFileSync(path.join(ROOT, 'src', 'shop-api.js'), 'utf8').includes("return json({ error: 'shop_removed' }, 410)"));
check('index: shop-apply.js is not loaded', !indexHtml.includes('shop-apply.js'));
check('index: shop-apply.css is not loaded', !indexHtml.includes('shop-apply.css'));
check('app.js: window.ShopApply never appears (no code path can call it)', !appJs.includes('window.ShopApply'));

// ------------------------------------------------------------ the lag mechanism is gone
check('app.js: no applySnapshot call on any snapshot', !appJs.includes('applySnapshot'));
check('app.js: no applyAll full-DOM pass', !appJs.includes('applyAll('));
check('app.js: no setSeatEquipped registry feed', !appJs.includes('setSeatEquipped'));
check('app.js: no ShopApply observer / dataOf hot path', !appJs.includes('dataOf(') && !appJs.includes('equippedForEl('));
check('app.js: no entry/win effect hooks', !appJs.includes('onSeatEntered') && !appJs.includes('onSeatWon'));
check('app.js: entry_effect / win_effect events are ignored, never rendered',
  appJs.includes("case 'entry_effect':") && appJs.includes("case 'win_effect':") &&
  !appJs.includes('window.ShopApply')); // the only 'ShopApply' text left is 2 ring comments (F2/F5)

// ------------------------------------------------------------ no shop item applied per seat
check('app.js: avatarHtml applies no shop frame/crown (one ring-comment mention only, F2/F5)',
  (appJs.match(/applyAvatarShop/g) || []).length === 1 && !appJs.includes('ShopApply.applyAvatarShop'));
check('app.js: nameHtml emits no badges / glow (badgesHtml appears only in one ring comment, F2/F5)',
  (appJs.match(/badgesHtml/g) || []).length === 2 && !appJs.includes('ShopApply.badgesHtml(') && !appJs.includes('shop-nameglow'));
check('app.js: draw pile wears no equipped cardback', !appJs.includes('cardbackForSeat'));
check('app.js: no host table theme', !appJs.includes("dataset.shopTabletheme = '1'"));
check('app.js: discard pile wears no cardtheme', !appJs.includes("dataset.cardtheme = "));
check('app.js: board renders no shop frame/crown', !appJs.includes('board-frame-wrap') && !appJs.includes('boardEquipped'));
check('app.js: no shop overlay triggers (showEffectOverlay / entry burst)',
  !appJs.includes('showEffectOverlay') && !appJs.includes('onSeatEntered'));
// Carve-out CLOSED (v5.26.7 integration), as in test/shop.js: the F2/F5
// board diff deleted ringSeatHtml's inline crown <img> — the last
// assets/shop/ reference. Zero references remain in client code.
check('app.js: zero assets/shop/ references left (shop REMOVED v5.26.7)',
  (appJs.match(/assets\/shop\//g) || []).length === 0);

// ------------------------------------------------------------ level frames are NOT shop — they stay
check('app.js: paintLevelFrame still runs per snapshot (level frames stay)',
  appJs.includes('paintLevelFrame('));
check('level-frames.js still exists', existsSync(path.join(PUB, 'level-frames.js')));
check('level-frames.css still exists', existsSync(path.join(PUB, 'level-frames.css')));
check('style.css: level-frame rules still present (frames stay, shop rules inert)',
  styleCss.includes('.lvl-frame-wrap'));

console.log(`\nSHOP-APPLY-ABSENT: ALL ${passCount} CHECKS PASSED`);
