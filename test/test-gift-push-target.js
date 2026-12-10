// test-gift-push-target.js — gift push-tap target (v5.26.7 shop REMOVED).
//
// The gift send (POST /api/shop/gift) used to notify the recipient
// with kind 'gift' (meta = sender's playerId), and the tap target was
// the shop's gift_box deep link '/#shop-gift_box'. The shop is gone
// (owner 2026-11-27), so the tap lands on home '/' now — the same
// default the lobby used to fall through to. This suite pins that.
//
// Run: node test-gift-push-target.js [path/to/accounts.js]
//   Defaults to the repo file. Env UNO_ACCOUNTS_SRC overrides.
//   Exit 0 = all checks pass; exit 1 = any fail (full list printed).
//   RED when gift points at the shop deep link; GREEN when it points at '/'.
//   When this file moves into the repo's test/, the default path still
//   works (it resolves ../src/accounts.js from the test/ dir too —
//   see the fallback below).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const candidates = [
  process.argv[2] || process.env.UNO_ACCOUNTS_SRC || '',
  path.join(here, '..', 'uno-adda-cf', 'src', 'accounts.js'),
  path.join(here, '..', 'src', 'accounts.js'), // when copied into test/
].filter(Boolean);
const srcPath = candidates.find((p) => {
  try { readFileSync(p); return true; } catch { return false; }
});
if (!srcPath) {
  console.error('FAIL: could not find src/accounts.js (tried: ' + candidates.join(', ') + ')');
  process.exit(1);
}
const src = readFileSync(srcPath, 'utf8');

// Extract the pushTargetFor method body by brace-matching, then run
// the REAL function (no hand-copied logic).
const sig = 'pushTargetFor(kind, meta) {';
const at = src.indexOf(sig);
if (at < 0) {
  console.error('FAIL: pushTargetFor not found in ' + srcPath);
  process.exit(1);
}
let i = at + sig.length - 1; // at the opening '{'
let depth = 0;
let end = -1;
for (; i < src.length; i++) {
  if (src[i] === '{') depth++;
  else if (src[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
}
if (end < 0) {
  console.error('FAIL: could not brace-match pushTargetFor');
  process.exit(1);
}
const body = src.slice(at + sig.length, end);
const pushTargetFor = new Function('kind', 'meta', body); // eslint-disable-line no-new-func

let pass = 0;
let fail = 0;
function check(name, got, want) {
  if (got === want) { pass++; console.log('PASS: ' + name); }
  else { fail++; console.log('FAIL: ' + name + ' — got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)); }
}

// --- shop REMOVED (v5.26.7): 'gift' lands on home '/' ---
check("gift + sender meta -> '/'", pushTargetFor('gift', '1002'), '/');
check("gift + null meta -> '/'", pushTargetFor('gift', null), '/');
check("gift + undefined meta -> '/'", pushTargetFor('gift', undefined), '/');
check("gift target carries no sender id", pushTargetFor('gift', '1002').includes('1002'), false);
check("gift target is NOT a shop deep link", pushTargetFor('gift', null).startsWith('/#shop-'), false);
check("gift target names no shop tile", pushTargetFor('gift', null).includes('gift_box'), false);

// --- every pre-existing case unchanged (no-regression guards) ---
check("dm + meta", pushTargetFor('dm', '1002'), '/?open=dm&playerId=1002');
check('dm, no meta', pushTargetFor('dm', null), '/?open=dm');
check('friend_request', pushTargetFor('friend_request', null), '/?open=friend-req');
check('clan', pushTargetFor('clan', null), '/?open=clan');
check('clan_announce', pushTargetFor('clan_announce', null), '/?open=clan');
check('tournament', pushTargetFor('tournament', null), '/?open=tournaments');
check('announcement', pushTargetFor('announcement', null), '/');
check('match_invite', pushTargetFor('match_invite', null), '/?open=match-invite');
for (const k of ['invite', 'h2h', 'call', 'revenge', 'honor', 'challenge']) {
  check(k + ' + room code', pushTargetFor(k, 'ABC123'), '/?open=room&code=ABC123');
}
check('invite, no meta', pushTargetFor('invite', null), '/');
check("unknown kind 'notice' -> default '/'", pushTargetFor('notice', null), '/');
check("unknown kind 'xyz' -> default '/'", pushTargetFor('xyz', null), '/');
check("null kind -> default '/'", pushTargetFor(null, null), '/');

// --- the fix is a real 'gift' case, not a default-route accident ---
check("source has an explicit case 'gift'", src.includes("case 'gift'"), true);

console.log(`\n${pass} passed, ${fail} failed (source: ${srcPath})`);
if (fail) {
  console.log('RED: gift tap does not land on home / (or a regression above).');
  process.exit(1);
}
console.log('GREEN: gift push tap lands on home '/' (shop REMOVED v5.26.7); all other routes unchanged.');
