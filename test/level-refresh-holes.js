/*
 * Level-refresh holes test (v5.22, owner voice-call report 2026-11-25:
 * "level shows late in game").
 *
 * Plain `node test-level-refresh-holes.js` — NO wrangler, NO server,
 * NO jsdom. Static source checks on public/app.js in the style of
 * test/level-frames.js: the refresh path (refreshMatchLevels /
 * refreshLevelFrames) must repaint the three surfaces the audit
 * found still stale:
 *   (1) the results-screen scorecard (#end-scorecard) — painted once
 *       in renderEnd, before the async refresh lands, and never
 *       re-invoked;
 *   (2) the player's own in-game seat avatar (#my-avatar) — painted
 *       in renderGame per snapshot (v5.26.7: the applyFxInner duplicate
 *       was removed by the leak guard — see the mechanism check below);
 *   (3) the leaderboard my-rank row — renderBoard passes avatarHtml
 *       an object with NO level and NO playerId, so it can never
 *       show a frame.
 *
 * The checks accept any reasonable implementation shape (re-invoke
 * renderEnd, extract a scorecard-paint function, call applyFx from
 * the refresh, paint #my-avatar in renderGame, pass level OR
 * playerId to the my-rank avatar) — they assert the BEHAVIOUR is
 * wired, not one spelling. Mechanism + regression checks that
 * already hold are included so a red run still proves the harness
 * reads the code correctly.
 *
 * TDD: the three hole checks FAIL on the current tree and PASS once
 * the coordinator patches refreshLevelFrames / renderBoard.
 *
 * COORDINATOR: moved into test/ — the repo root is derived from
 * __dirname below. Exits non-zero on the FIRST failure (repo style).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const appJs = readFileSync(REPO + '/public/app.js', 'utf8');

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

// Slice one top-level function body (from `function NAME(` to the
// next top-level `function ` declaration). Returns null if absent.
function fnBody(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start === -1) return null;
  const rest = src.slice(start);
  const next = rest.indexOf('\nfunction ', 10);
  return next === -1 ? rest : rest.slice(0, next);
}

const rlfBody = fnBody(appJs, 'refreshLevelFrames');
const rgBody = fnBody(appJs, 'renderGame');
const pxpBody = fnBody(appJs, 'paintEndXp');
const renderEndBody = fnBody(appJs, 'renderEnd');
const applyFxBody = fnBody(appJs, 'applyFxInner');
const avatarHtmlBody = fnBody(appJs, 'avatarHtml');
const paintEndScorecardBody = fnBody(appJs, 'paintEndScorecard');

// ---------------------------------------------------------------- hole 1: scorecard
console.log('--- hole 1: results-screen scorecard repaints with the new level');
// The scorecard may be repainted either from refreshLevelFrames
// (re-invoke renderEnd / an extracted scorecard-paint function /
// direct #end-scorecard repaint) or from paintEndXp right after the
// refresh lands. Either path is a correct fix.
const afterRefresh = pxpBody && pxpBody.includes('refreshMatchLevels(')
  ? pxpBody.slice(pxpBody.indexOf('refreshMatchLevels(')) : '';
check('scorecard repaints from the level-refresh path (renderEnd / scorecard paint)',
  /renderEnd\(|corecard/i.test(rlfBody || '') || /renderEnd\(|corecard/i.test(afterRefresh));
check('scorecard paint resolves levels through avatarHtml (fresh cache, not a stale snapshot)',
  (renderEndBody || '').includes('end-scorecard') && ((renderEndBody || '').includes('avatarHtml(') || (paintEndScorecardBody || '').includes('avatarHtml(')));

// ---------------------------------------------------------------- hole 2: #my-avatar
console.log('--- hole 2: own in-game seat avatar (#my-avatar) repaints in place');
// Either the refresh calls applyFx / repaints #my-avatar directly,
// or renderGame (which the refresh already re-runs) paints it.
check('#my-avatar repaints in place on level refresh (applyFx / my-avatar repaint)',
  /applyFx\(|my-avatar|paintMyAvatar/.test(rlfBody || '')
    || /paintAvatarEl\(\$\('my-avatar'\)|paintLevelFrame\(\$\('my-avatar'\)/.test(rgBody || ''));
// v5.26.7 LEAK-GUARD (lag fix #2, agent 36 validated): paintLevelFrame
// ran in applyFxInner AND in renderGame, 2x per snapshot — the duplicate
// call in applyFxInner was removed (app.js:5081-5090). renderGame is now
// the SINGLE paint site (app.js:2459). These checks pin that site AND the
// dedupe: if applyFxInner re-paints the frame, the leak returns.
// (Adapted from the v5.26.7 test-only patch
// uno-adda-build/v5.26.7-patches/level-refresh-holes-mechanism.diff —
// that file is corrupt per `git apply`, and its app.js line numbers
// were stale; the two assertions below were verified against this tree.)
check('renderGame paints #my-avatar with paintLevelFrame (mechanism, single site)',
  (rgBody || '').includes("paintLevelFrame($('my-avatar'"));
check('applyFxInner does NOT re-paint #my-avatar frame (leak-guard dedupe)',
  !(applyFxBody || '')
    .replace(/\/\/.*$/gm, '')
    .includes("paintLevelFrame($('my-avatar'"));

// ---------------------------------------------------------------- hole 3: my-rank frame
console.log('--- hole 3: leaderboard my-rank row shows a frame');
// v5.26.3 (board B): the my-rank row renders through boardAvatarHtml,
// not avatarHtml — the level/playerId must still ride on the same line.
const myRowLine = appJs.split('\n').find((l) => l.includes('my.innerHTML') && /[Aa]vatarHtml/.test(l));
check('my-rank row passes a level (or playerId) to avatarHtml',
  !!myRowLine && /(level|playerId)\s*:/.test(myRowLine),
  'line=' + (myRowLine || 'not found').trim().slice(0, 160));
check('avatarHtml resolves s.level ?? levelForPlayerId(s.playerId) (mechanism)',
  (avatarHtmlBody || '').includes('levelForPlayerId(s.playerId)'));

// ---------------------------------------------------------------- regression guards (must stay true)
console.log('--- regression guards');
check('refreshLevelFrames still repaints the game view',
  (rlfBody || '').includes('renderGame(snap)'));
check('refreshMatchLevels still invalidates the cache and re-fetches',
  (fnBody(appJs, 'refreshMatchLevels') || '').includes('levelCache.delete(id)')
    && (fnBody(appJs, 'refreshMatchLevels') || '').includes('ensureLevels(list)'));

console.log('\nAll level-refresh-holes checks passed: ' + passCount + ' PASS, 0 FAIL');
process.exit(0);
