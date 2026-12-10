// UNO Adda — tier-validation patch test (v5.22).
//
// Tests the PATCHED src/room.js (tier-validation-fix.diff) — NOT the repo.
// Run: node test-tier-validation.js
//   (ROOM_SRC env overrides the room.js path; default is the patched copy
//   in ./tier-check/room.js. The repo itself is never modified.)
//
// Plain `node`, no wrangler, no server. Covers:
//   RISK 1 — off-tier bets (e.g. 75,000) are rejected, not clamped in
//   RISK 2 — settings-read failure fails the room creation with an error
//             ('no-settings'), never a silent 2M cap
//   RISK 3 — STAKE_XP_MULT[50000] exists (= 5); a 50k win beats a free win
//
// Exit code: 0 when every check passes, 1 on the FIRST failure.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOM_SRC = process.env.ROOM_SRC
  || path.join(__dirname, '..', 'src', 'room.js');

const room = await import(ROOM_SRC);
const { isTierBet, STAKE_XP_MULT, xpForMatch, GameRoom } = room;
const src = fs.readFileSync(ROOM_SRC, 'utf8');

const LIVE_TIERS = [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000];

let pass = 0;
function check(label, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS -', label);
  } else {
    console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : '');
    console.log(`tier-validation: ${pass} passed, 1 failed — ${label}`);
    process.exit(1);
  }
}

// Fake a GameRoom instance without the Durable Object constructor:
// validateBet only needs this.loadSettings().
function roomWith(tiers) {
  const r = Object.create(GameRoom.prototype);
  r.loadSettings = async () => ({ at: Date.now(), maintenance: false, tiers });
  return r;
}

// ---------------------------------------------------------------- RISK 1 — membership
console.log('--- RISK 1: tier membership (isTierBet / validateBet)');
check('isTierBet is exported', typeof isTierBet === 'function');
check('GameRoom.prototype.validateBet exists', typeof GameRoom.prototype.validateBet === 'function');
for (const t of LIVE_TIERS) {
  check(`isTierBet(${t}) = true (live tier)`, isTierBet(t, LIVE_TIERS) === true);
}
check('isTierBet(75000) = false (forged off-tier bet)', isTierBet(75000, LIVE_TIERS) === false);
check('isTierBet(20) = false (old test stake, not a tier)', isTierBet(20, LIVE_TIERS) === false);
check('isTierBet(500) = false (dead default tier, not in live list)', isTierBet(500, LIVE_TIERS) === false);
check('isTierBet(0) = true (free)', isTierBet(0, LIVE_TIERS) === true);
// Omitted bet = free: the real client omits `bet` for free bot games
// (app.js:184-188) and free/tournament friend rooms (app.js:6201, 6216,
// 7329) — rejecting those would break free play.
check('isTierBet(undefined) = true (omitted = free)', isTierBet(undefined, LIVE_TIERS) === true);
check('isTierBet(null) = true (omitted = free)', isTierBet(null, LIVE_TIERS) === true);
check("isTierBet('') = true (omitted = free)", isTierBet('', LIVE_TIERS) === true);
check('isTierBet(-50000) = false (negative)', isTierBet(-50000, LIVE_TIERS) === false);
check("isTierBet('abc') = false (not a number)", isTierBet('abc', LIVE_TIERS) === false);
check('isTierBet(50000.9) = true (floored to a member, like clampBet)', isTierBet(50000.9, LIVE_TIERS) === true);
check("isTierBet('100000') = true (string tier coerced)", isTierBet('100000', LIVE_TIERS) === true);
check('isTierBet(75000, null) = false (no tiers, nonzero never accepted)', isTierBet(75000, null) === false);
check('isTierBet(0, null) = true (free still works with no settings)', isTierBet(0, null) === true);

const live = roomWith(LIVE_TIERS);
check('validateBet(75000) -> off-tier', (await live.validateBet(75000)).reason === 'off-tier' && (await live.validateBet(75000)).ok === false);
check('validateBet(50000) -> ok', (await live.validateBet(50000)).ok === true);
check('validateBet(100000000) -> ok', (await live.validateBet(100000000)).ok === true);
check('validateBet(undefined) -> ok (omitted = free)', (await live.validateBet(undefined)).ok === true);
check('validateBet(0) -> ok (free)', (await live.validateBet(0)).ok === true);

// ---------------------------------------------------------------- RISK 2 — fail fast, no silent 2M cap
console.log('--- RISK 2: settings-read failure fails the room, never caps at 2M');
const noSettings = roomWith(null);
const noSettingsEmpty = roomWith([]);
const r1 = await noSettings.validateBet(100000000);
check("validateBet(100M) with tiers=null -> 'no-settings'", r1.ok === false && r1.reason === 'no-settings', r1);
const r2 = await noSettingsEmpty.validateBet(50000);
check("validateBet(50k) with tiers=[] -> 'no-settings'", r2.ok === false && r2.reason === 'no-settings', r2);
const r3 = await noSettings.validateBet(0);
check('validateBet(0) with tiers=null -> ok (free rooms survive a settings outage)', r3.ok === true, r3);
const r4 = await noSettings.validateBet(undefined);
check('validateBet(undefined) with tiers=null -> ok (omitted = free)', r4.ok === true, r4);
// The handlers surface the Bengali error for 'no-settings' (both paths).
const noSettingsUses = (src.match(/স্টেক সেটিংস পড়া যায়নি — আবার চেষ্টা করুন/g) || []).length;
check('patched source surfaces the Bengali settings error (both handlers)', noSettingsUses === 2, noSettingsUses);
check('patched source validates the bot path (validateBet(msg.bet))', src.includes('validateBet(msg.bet)'));
check('patched source validates the friend-room path (validateBet(effBet))', src.includes('validateBet(effBet)'));
check('patched source rejects off-tier bets in both handlers', (src.match(/অবৈধ স্টেক — তালিকা থেকে একটি স্টেক নির্বাচন করুন/g) || []).length === 2);
check('old silent-fallback comment is gone', !src.includes('the cap falls back to the old 2,000,000'));
check('create_room validates the EFFECTIVE bet (tourney forces 0)', src.includes('const effBet = tourney ? 0 : msg.bet;'));

// ---------------------------------------------------------------- RISK 3 — 50k XP entry
console.log('--- RISK 3: STAKE_XP_MULT[50000] = 5');
check('STAKE_XP_MULT[50000] === 5', STAKE_XP_MULT[50000] === 5, STAKE_XP_MULT[50000]);
check('50k win = (20+30)x5 = 250', xpForMatch({ mode: 'friends', bet: 50000, won: true }) === 250);
check('50k win (250) beats a free win (50)', xpForMatch({ mode: 'friends', bet: 50000, won: true }) > xpForMatch({ mode: 'friends', bet: 0, won: true }));
check('50k 2nd place in 5+ = (20+30+15)x5 = 325', xpForMatch({ mode: 'friends', bet: 50000, won: true, rank: 2 }) === 325);
check('50k loss = 20x5 = 100', xpForMatch({ mode: 'friends', bet: 50000, won: false }) === 100);
check('50k bot win = base-only at half = 25 (no multiplier)', xpForMatch({ mode: 'quick', bet: 50000, hasBots: true, won: true }) === 25);
// Neighbouring tiers unchanged (regression).
check('1M win still = 500', xpForMatch({ mode: 'friends', bet: 1000000, won: true }) === 500);
check('100M win still = 1000', xpForMatch({ mode: 'friends', bet: 100000000, won: true }) === 1000);
check('free win still = 50', xpForMatch({ mode: 'friends', bet: 0, won: true }) === 50);
check('unknown tier still falls back to x1 (xpForMatch unchanged)', xpForMatch({ mode: 'friends', bet: 777, won: true }) === 50);

console.log(`\ntier-validation: ALL ${pass} checks passed.`);
process.exit(0);
