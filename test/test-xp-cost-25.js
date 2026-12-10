'use strict';
/*
 * XP-cost doubling after level 25 (owner order 2026-11-29).
 *
 * Promoted into the repo as test/test-xp-cost-25.js (release
 * v5.26.11 / xp-cost-1); the two import paths below point at
 * '../src/...'.
 *
 * New rule: the cost to go from level L to L+1 is 100*L XP for L < 25
 * and 200*L XP for L >= 25. XP earnings (xpForMatch) and milestone
 * gifts/frames are UNCHANGED.
 *
 * Arithmetic (verified independently in §2 by summing the rule, not
 * by trusting the implementation):
 *   cost(24->25) = 100*24 = 2,400          (unchanged)
 *   cost(25->26) = 200*25 = 5,000          (was 2,500)
 *   cost(26->27) = 200*26 = 5,200
 *   cost(49->50) = 200*49 = 9,800
 *   cumulative XP to reach 25 = sum 100*L (L=1..24) = 30,000 (unchanged)
 *   cumulative XP to reach 26 = 30,000 + 5,000 = 35,000
 *     -- NOTE: 32,500 is the OLD cumulative to 26 (50*26*25) and is
 *        NOT the new value. Do not "fix" 35,000 back to 32,500.
 *   cumulative XP to reach 50 = 30,000 + sum 200*L (L=25..49)
 *                            = 30,000 + 185,000 = 215,000 (was 122,500)
 *
 * What it asserts, against the REAL functions in src/accounts.js
 * (xpForLevel / levelForXp / xpProgress / LEVEL_MAX_XP, imported —
 * the same call path the server uses; level is derived from cumulative
 * XP on every read, and the client renders the server's xpForNext):
 *   1. Per-level costs at/above the kink and below it (§1).
 *   2. Cumulative totals to 26 and to 50, cross-checked against an
 *      independent loop over the owner rule (§2).
 *   3. Level boundaries around the kink: levelForXp(34999) === 25,
 *      levelForXp(35000) === 26 (§3).
 *   4. Everything below 25, XP earnings and milestone gifts unchanged (§4).
 *
 * Expected result: FAILS against the unpatched tree (old formula
 * 100*L everywhere, 122,500 to MAX) and PASSES once src/accounts.js
 * implements the doubled post-25 cost — including the `next:` field
 * of xpProgress, which today hard-codes `100 * level`.
 *
 * Server-free: pure math only, no wrangler dev needed (same style as
 * test/tier-validation.js / test/xp-50k.js). Run: node test-xp-cost-25.js
 * Wiring: `node test/test-xp-cost-25.js || fail=1` in test/run-local.sh,
 * right after the `node test/level-system.js` line (phase 1).
 * Companion change shipped with the patch: test/level-system.js
 * pins the NEW values (lines 136/138/141: 215,000 to MAX,
 * levelForXp(215000) === 50, xpProgress(215000) at MAX).
 * Exits non-zero on any failed check.
 */
import { levelForXp, xpProgress, xpForLevel, LEVEL_MAX_XP, LEVEL_MAX, LEVEL_MILESTONE_GIFTS } from '../src/accounts.js';
import { xpForMatch } from '../src/room.js';

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}

// Per-level cost L -> L+1, derived from the REAL cumulative function:
// cost(L) = xpForLevel(L+1) - xpForLevel(L). This is the exact quantity
// the owner rule changes.
const cost = (level) => xpForLevel(level + 1) - xpForLevel(level);
// The owner rule, written independently from the implementation.
const expectedCost = (level) => (level < 25 ? 100 : 200) * level;
// Independent cumulative total: sum the owner rule, do not call xpForLevel.
const expectedCumulative = (targetLevel) => {
  let total = 0;
  for (let l = 1; l < targetLevel; l++) total += expectedCost(l);
  return total;
};

// ---------------------------------------------------------- 1. per-level costs
check('cost(1->2) === 100 (unchanged)', cost(1) === 100, 'got ' + cost(1));
check('cost(10->11) === 1000 (unchanged)', cost(10) === 1000, 'got ' + cost(10));
check('cost(24->25) === 2400 (unchanged, last old-rate step)', cost(24) === 2400, 'got ' + cost(24));
check('cost(25->26) === 5000 (doubled from 2500)', cost(25) === 5000, 'got ' + cost(25));
check('cost(26->27) === 5200', cost(26) === 5200, 'got ' + cost(26));
check('cost(49->50) === 9800', cost(49) === 9800, 'got ' + cost(49));
// Full sweep: every step 1->2 .. 49->50 must match the owner rule.
// This catches any off-by-one at the kink (e.g. doubling from 26
// instead of 25, or from 24) that spot checks could miss.
let sweepBad = [];
for (let l = 1; l < LEVEL_MAX; l++) if (cost(l) !== expectedCost(l)) sweepBad.push(l + '->' + (l + 1) + '=' + cost(l));
check('per-level cost sweep 1..49 matches 100*L (L<25) / 200*L (L>=25)', sweepBad.length === 0, sweepBad.slice(0, 5).join(', '));
// xpProgress.next is the per-level cost the client displays; it must
// double too (today it hard-codes `100 * level` in src/accounts.js).
check('xpProgress at level 25 shows next 5000', xpProgress(30000).next === 5000, JSON.stringify(xpProgress(30000)));
check('xpProgress at level 26 shows next 5200', xpProgress(35000).next === 5200, JSON.stringify(xpProgress(35000)));
check('xpProgress at level 1 still shows next 100', xpProgress(0).next === 100, JSON.stringify(xpProgress(0)));

// ---------------------------------------------------------- 2. cumulative totals
check('LEVEL_MAX_XP === 215000 (was 122500)', LEVEL_MAX_XP === 215000, 'got ' + LEVEL_MAX_XP);
check('xpForLevel(25) === 30000 (unchanged)', xpForLevel(25) === 30000, 'got ' + xpForLevel(25));
check('xpForLevel(26) === 35000 (30000 + 5000; NOT the old 32500)', xpForLevel(26) === 35000, 'got ' + xpForLevel(26));
check('xpForLevel(50) === 215000', xpForLevel(50) === 215000, 'got ' + xpForLevel(50));
check('xpForLevel(1) === 0 and xpForLevel(2) === 100', xpForLevel(1) === 0 && xpForLevel(2) === 100, 'got ' + xpForLevel(1) + '/' + xpForLevel(2));
// Independent-loop cross-check: sum the owner rule step by step and
// require the implementation's cumulative to equal it.
check('independent loop: sum of costs 1..25 === 35000 (to level 26)', expectedCumulative(26) === 35000, 'loop got ' + expectedCumulative(26));
check('independent loop: sum of costs 1..49 === 215000 (to level 50)', expectedCumulative(50) === 215000, 'loop got ' + expectedCumulative(50));
check('implementation cumulative to 26 equals the independent loop', xpForLevel(26) === expectedCumulative(26));
check('implementation cumulative to 50 equals the independent loop', xpForLevel(50) === expectedCumulative(50));

// ---------------------------------------------------------- 3. level boundaries at the kink
// levelForXp semantics (unchanged): the highest level whose cumulative
// threshold the XP has reached; xpForLevel(26) = 35000 is the first
// doubled threshold, so 34999 is still 25 and 35000 is 26.
check('levelForXp(34999) === 25 (one XP short of 26)', levelForXp(34999) === 25, 'got ' + levelForXp(34999));
check('levelForXp(35000) === 26 (exactly at the new threshold)', levelForXp(35000) === 26, 'got ' + levelForXp(35000));
check('levelForXp(29999) === 24 and levelForXp(30000) === 25 (25 threshold unchanged)', levelForXp(29999) === 24 && levelForXp(30000) === 25, 'got ' + levelForXp(29999) + '/' + levelForXp(30000));
check('levelForXp(214999) === 49 (one XP short of MAX)', levelForXp(214999) === 49, 'got ' + levelForXp(214999));
check('level caps at 50: levelForXp(215000) === 50 and levelForXp(999999) === 50', levelForXp(215000) === 50 && levelForXp(999999) === 50, 'got ' + levelForXp(215000) + '/' + levelForXp(999999));
const pBelow = xpProgress(34999);
check('xpProgress(34999) = level 25, 4999 into, 5000 to next', pBelow.level === 25 && pBelow.into === 4999 && pBelow.next === 5000, JSON.stringify(pBelow));
const pAt = xpProgress(35000);
check('xpProgress(35000) = level 26, 0 into, 5200 to next', pAt.level === 26 && pAt.into === 0 && pAt.next === 5200, JSON.stringify(pAt));
const pMax = xpProgress(215000);
check('xpProgress at MAX (215000) has no next level', pMax.level === 50 && pMax.next === 0, JSON.stringify(pMax));

// ---------------------------------------------------------- 4. unchanged: below 25, earnings, gifts
check('level boundaries below 25 unchanged (0/99/100/299/300/600)', levelForXp(0) === 1 && levelForXp(99) === 1 && levelForXp(100) === 2 && levelForXp(299) === 2 && levelForXp(300) === 3 && levelForXp(600) === 4);
const p150 = xpProgress(150);
check('xpProgress(150) = level 2, 50 into, 200 to next (unchanged)', p150.level === 2 && p150.into === 50 && p150.next === 200, JSON.stringify(p150));
check('XP earnings unchanged: free win 50, 1M-stake win 500', xpForMatch({ mode: 'friends', bet: 0, won: true }) === 50 && xpForMatch({ mode: 'friends', bet: 1000000, won: true }) === 500);
check('milestone gift endpoints unchanged (owner: L5 10k, L50 1M)', LEVEL_MILESTONE_GIFTS[5] === 10000 && LEVEL_MILESTONE_GIFTS[50] === 1000000);

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
