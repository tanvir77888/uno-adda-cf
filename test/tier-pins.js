#!/usr/bin/env node
// test-tier-pins.js — sweep test/*.js for stale stake-tier pins.
//
// The v5.22 stake rail replaced every fallback/default tier list with the
// admin list [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000]
// (dead 500/1k/5k/10k removed). Any test still sending a dead-tier bet,
// queueing a dead pool, or pinning an old list will fail against the patched
// server — this checker finds those pins by text, without running the suite.
//
// Usage: node test-tier-pins.js [TEST_DIR]
//   TEST_DIR defaults to the repo's test/ dir (../uno-adda-cf/test when run
//   from uno-adda-build/, or the file's own dir when placed inside test/).
// Exit 0 = clean, 1 = stale pins found.
//
// Checks (each reported as file:line):
//   1. old 10-entry list literal [500, 1000, 5000, 10000, 100000, 500000,
//      1000000, 10000000, 50000000, 100000000] (flexible whitespace)
//   2. old 7-entry list literal [500, 1000, 5000, 10000, 100000, 500000, 1000000]
//   3. dead pools quick:500/1000/5000/10000 and hardcore:500/1000/5000/10000
//      (a (?!\d) guard keeps quick:50000 / quick:100000 / quick:500000 clean)
//   4. dead room bets bet: 20/50/500/1000/5000/10000 (anywhere, not just on
//      create_room/create_bot_game lines — mocks fabricate rooms too), plus
//      dead stakes passed to /api/match-invite/accept (stake: 500) and dead
//      amounts compared against .bet / .stake (acc.stake === 500,
//      st.room.bet === 500, r.body.stake === 500)
//   5. dead tier selectors stake-500/1000/5000/10000 and
//      data-stake="500/1000/5000/10000" (same (?!\d) guard)
//   6. dead settle defaults opts.bet || 500/1000/5000/10000
//   7. stale tier-count labels: '10 tier cards', '(now 10 tiers)'
//   8. POSITIVE: the new admin list literal must appear in stake-spec.js
//      (DEFAULT_TIERS) and in admin-app.js (stakes defaults) — when those
//      files are present in TEST_DIR.
//
// Deliberately NOT flagged (do not "fix" these):
//   - test/notify-hub.js:110 — owned by client-tier-default-fix.diff; it
//     already carries the new list, so check 8-style validation passes.
//   - test/repro-hardcore.mjs — untracked scratch repro, not *.js, not run
//     by test/run-local.sh; its DEFAULT_TIERS is its own local copy.
//   - test/level-system.js xpForMatch bet: 500 — STAKE_XP_MULT still carries
//     the dead entries BY DESIGN (the tier-validation patch only ADDED
//     50000); the assertions still pass. Excepted by line content.
//   - test/stake-spec.js custom tiers [700, 300] — admin can set ANY tiers;
//     quick:500 must still error 'Unknown matchmaking pool' there. The
//     three lines are allowlisted below by content (fail-closed: if the
//     test is refactored the allowlist stops matching and the checker
//     flags it for a human to re-allow deliberately).
//   - test/features5.js challenge board stakes 50/20 — NOT tier stakes.
//     The server clamps /api/challenges/board stake to 0..250, so 50 and
//     20 are valid there; rescaling would be clamped to 250 and break
//     the escrow/refund assertions. Allowlisted below by content.
//   - Balances, not tiers: client-v3.js account-value 500s ('500' -> '700'
//     gift test), phase1.js fmtCoins cases, phase2.js gifting cap,
//     economy.js spin/lucky constants, accounts.js wallet-clamp tests.
//   - test/design-picks.js "SW v38" label — known stale label, not a tier
//     pin (flagged in the deploy runbook, not here).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const NEW_LIST = '[50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000]';

function defaultTestDir() {
  // Inside test/ itself (coordinator moves this file there): use own dir.
  if (fs.existsSync(path.join(__dirname, 'stake-spec.js'))) return __dirname;
  // From uno-adda-build/: the repo sits next to it.
  return path.join(__dirname, '..', 'uno-adda-cf', 'test');
}
const DIR = path.resolve(process.argv[2] || defaultTestDir());

// Allowlist: (file, line-regex) pairs for intentional dead-tier references.
const ALLOW = [
  // stake-spec.js custom-tiers test: 500 is deliberately NOT in [300, 700].
  ['stake-spec.js', /quick:500 is gone/],
  ['stake-spec.js', /m3\.find\('quick:500'/],
  ['stake-spec.js', /quick:500 is no longer a pool/],
  // features5.js challenge board: NOT a tier stake. The server clamps
  // /api/challenges/board stake to 0..250 (accounts.js), so 50 and 20
  // are valid there; rescaling to 50000 would be clamped to 250 and
  // break the escrow/refund assertions. Leave as-is.
  ['features5.js', /\/api\/challenges\/board', \{ stake:/],
];
function allowed(file, line) {
  return ALLOW.some(([f, re]) => f === file && re.test(line));
}

const OLD_10 = /\[\s*500\s*,\s*1000\s*,\s*5000\s*,\s*10000\s*,\s*100000\s*,\s*500000\s*,\s*1000000\s*,\s*10000000\s*,\s*50000000\s*,\s*100000000\s*\]/;
const OLD_7 = /\[\s*500\s*,\s*1000\s*,\s*5000\s*,\s*10000\s*,\s*100000\s*,\s*500000\s*,\s*1000000\s*\]/;
const DEAD_POOL = /(?:quick|hardcore):(?:500|1000|5000|10000)(?!\d)/g;
const DEAD_BET = /\bbet:\s*(?:20|50|500|1000|5000|10000)(?!\d)/g;
const DEAD_STAKE = /(?:\bstake:\s*(?:20|50|500|1000|5000|10000)(?!\d)|(?:\.bet|\.stake)\s*===\s*(?:20|50|500|1000|5000|10000)(?!\d))/g;
const DEAD_SELECTOR = /(?:stake-(?:500|1000|5000|10000)(?!\d)|data-stake="(?:500|1000|5000|10000)(?!\d)")/g;
const DEAD_DEFAULT = /opts\.bet\s*\|\|\s*(?:500|1000|5000|10000)(?!\d)/g;
const DEAD_LABEL = /(?:10 tier cards|\(now 10 tiers\))/g;

let failures = 0;
let checks = 0;
function fail(file, lineNo, what, line) {
  failures++;
  console.log(`FAIL ${file}:${lineNo} ${what}\n     ${line.trim()}`);
}
function pass(what) { checks++; }

// The checker documents the dead patterns in its own header comments and
// regex literals — it must never scan itself, or it self-flags (18 false
// positives). Exclude any filename it runs under (repo: tier-pins.js,
// build dir: test-tier-pins.js) so the two copies stay interchangeable.
const files = fs.readdirSync(DIR).filter(f => f.endsWith('.js') && !/tier-pins\.js$/.test(f)).sort();
for (const file of files) {
  const text = fs.readFileSync(path.join(DIR, file), 'utf8');
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const n = i + 1;
    if (OLD_10.test(line)) fail(file, n, 'old 10-entry tier list', line);
    else if (OLD_7.test(line)) fail(file, n, 'old 7-entry tier list', line);
    for (const m of line.matchAll(DEAD_POOL)) {
      if (!allowed(file, line)) fail(file, n, `dead pool '${m[0]}'`, line);
    }
    // level-system.js xpForMatch lines: XP map still carries dead entries
    // by design (tier-validation patch only ADDED 50000).
    if (!(file === 'level-system.js' && line.includes('xpForMatch'))) {
      for (const m of line.matchAll(DEAD_BET)) fail(file, n, `dead bet '${m[0]}'`, line);
      for (const m of line.matchAll(DEAD_STAKE)) {
        if (!allowed(file, line)) fail(file, n, `dead stake amount '${m[0]}'`, line);
      }
    }
    for (const m of line.matchAll(DEAD_SELECTOR)) fail(file, n, `dead tier selector '${m[0]}'`, line);
    for (const m of line.matchAll(DEAD_DEFAULT)) fail(file, n, `dead settle default '${m[0]}'`, line);
    for (const m of line.matchAll(DEAD_LABEL)) fail(file, n, `stale tier-count label '${m[0]}'`, line);
  });
}
// Positive checks (only for files present in TEST_DIR).
for (const [file, where] of [['stake-spec.js', 'DEFAULT_TIERS'], ['admin-app.js', 'stakes defaults']]) {
  const p = path.join(DIR, file);
  if (!fs.existsSync(p)) { console.log(`SKIP positive check for ${file} (not in ${DIR})`); continue; }
  const text = fs.readFileSync(p, 'utf8');
  if (text.includes(NEW_LIST)) { pass(`${file} carries the new admin list (${where})`); }
  else fail(file, 0, `new admin list ${NEW_LIST} NOT found (${where})`, '');
}

console.log(`\n${files.length} files scanned in ${DIR}`);
if (failures) {
  console.log(`${failures} stale tier pin(s) found — FAIL`);
  process.exit(1);
}
console.log(`0 stale tier pins — PASS (${checks} positive check(s) green)`);
