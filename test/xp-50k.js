/*
 * 50k-tier XP test (v5.22 stake-rail hotfix, owner rule 2026-11-25:
 * "higher stake = faster XP").
 *
 * Plain `node test-xp-50k.js` — NO wrangler, NO server, NO network.
 * The live tier list is [50k, 100k, 500k, 1M, 10M, 50M, 100M], but
 * STAKE_XP_MULT had NO 50000 entry, so a 50k-tier win earned 50 XP —
 * exactly the same as a free win. The fix is one table entry; the
 * number is the coordinator's call, so this file pins the BEHAVIOUR
 * (50k earns strictly more than free, on the ladder between the 10k
 * and 100k multipliers) rather than one hard-coded multiplier.
 *
 * TDD: these tests FAIL on the current tree (no 50000 key) and PASS
 * once the coordinator adds the entry (suggested x5, the ladder's
 * log-scale point between 10k x5 and 100k x6).
 *
 * COORDINATOR: when moving this file into test/, change the absolute
 * import below to '../src/room.js'. Exits non-zero on the FIRST
 * failure (repo style).
 */
import {
  xpForMatch,
  STAKE_XP_MULT,
} from '../src/room.js';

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

const win50k = () => xpForMatch({ mode: 'quick', bet: 50000, won: true });
const winFree = () => xpForMatch({ mode: 'quick', bet: 0, won: true });

// ---------------------------------------------------------------- the 50k entry
console.log('--- the 50k multiplier entry');
check('STAKE_XP_MULT has a 50000 entry', STAKE_XP_MULT[50000] !== undefined,
  'keys=' + Object.keys(STAKE_XP_MULT).join(','));
check('50k multiplier is greater than 1 (a stake must beat free)',
  STAKE_XP_MULT[50000] > 1, 'x' + STAKE_XP_MULT[50000]);
check('50k multiplier sits on the ladder (10k x5 <= 50k <= 100k x6)',
  STAKE_XP_MULT[50000] >= STAKE_XP_MULT[10000] && STAKE_XP_MULT[50000] <= STAKE_XP_MULT[100000],
  'x' + STAKE_XP_MULT[50000] + ' (10k=x' + STAKE_XP_MULT[10000] + ', 100k=x' + STAKE_XP_MULT[100000] + ')');

// ---------------------------------------------------------------- 50k earns more than free
console.log('--- 50k earns more XP than free');
check('a 50k-tier win earns MORE XP than a free win',
  win50k() > winFree(), '50k=' + win50k() + ' free=' + winFree());
check('50k win XP equals base 50 x the multiplier',
  win50k() === 50 * STAKE_XP_MULT[50000], 'got ' + win50k());
check('2nd place at 50k earns more than 2nd place free',
  xpForMatch({ mode: 'quick', bet: 50000, won: true, rank: 2 })
    > xpForMatch({ mode: 'quick', bet: 0, won: true, rank: 2 }),
  '50k=' + xpForMatch({ mode: 'quick', bet: 50000, won: true, rank: 2 })
    + ' free=' + xpForMatch({ mode: 'quick', bet: 0, won: true, rank: 2 }));
check('a 50k loss still earns more than a free loss (finish XP scales)',
  xpForMatch({ mode: 'quick', bet: 50000, won: false })
    > xpForMatch({ mode: 'quick', bet: 0, won: false }),
  '50k=' + xpForMatch({ mode: 'quick', bet: 50000, won: false })
    + ' free=' + xpForMatch({ mode: 'quick', bet: 0, won: false }));

// ---------------------------------------------------------------- the fix must not change bot / leave / other tiers
console.log('--- bot, leave and other tiers unchanged');
check('bot match at 50k is base-only at half (NO multiplier)',
  xpForMatch({ mode: 'quick', bet: 50000, hasBots: true, won: true }) === 25,
  'got ' + xpForMatch({ mode: 'quick', bet: 50000, hasBots: true, won: true }));
check('leaving mid-match at 50k is still 0 XP',
  xpForMatch({ mode: 'quick', bet: 50000, won: true, left: true }) === 0);
check('free win is still 50 XP (no regression)', winFree() === 50, 'got ' + winFree());
check('1M win is still 500 XP (no regression)',
  xpForMatch({ mode: 'quick', bet: 1000000, won: true }) === 500);
check('100M win is still 1000 XP (no regression)',
  xpForMatch({ mode: 'quick', bet: 100000000, won: true }) === 1000);

console.log('\nAll xp-50k checks passed: ' + passCount + ' PASS, 0 FAIL');
process.exit(0);
