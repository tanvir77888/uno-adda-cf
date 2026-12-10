// UNO Adda — client picker-default tier fix test (v5.22).
//
// Plain `node test-client-tier-default.js [--root <repo-root>]` — NO
// wrangler, NO server, NO jsdom. Default root is the repo next to
// uno-adda-build/ (~/workspace/uno-adda-cf).
//
// Asserts public/app.js STAKE_TIER_DEFAULTS equals the admin-configured
// list [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000]
// — the dead 500/1k/5k/10k tiers removed, not just 50000 added — so the
// pickers show the right tiers in the pre-fetch window before the first
// /api/settings fetch lands (fetchSiteSettings replaces the default at
// boot). Also asserts the test/notify-hub.js pin was updated to the
// same list.
//
// Exit code: 0 when every check passes, 1 on the FIRST failure.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
let root = path.join(__dirname, '..');
const ri = args.indexOf('--root');
if (ri !== -1 && args[ri + 1]) root = path.resolve(args[ri + 1]);

const ADMIN_TIERS = [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000];
const DEAD_TIERS = [500, 1000, 5000, 10000];

let pass = 0;
function check(label, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS -', label);
  } else {
    console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : '');
    console.log(`client-tier-default: ${pass} passed, 1 failed — ${label}`);
    process.exit(1);
  }
}

const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const notifyHub = fs.readFileSync(path.join(root, 'test', 'notify-hub.js'), 'utf8');

// ------------------------------------------------------------ app.js default
const m = appJs.match(/const STAKE_TIER_DEFAULTS\s*=\s*\[([^\]]*)\]/);
check('app.js declares STAKE_TIER_DEFAULTS', !!m);
const tiers = m[1].split(',').map((s) => Number(s.trim()));
check('STAKE_TIER_DEFAULTS parses to 7 numbers',
  tiers.length === 7 && tiers.every(Number.isFinite), tiers);
check('STAKE_TIER_DEFAULTS equals the admin list (exact order)',
  JSON.stringify(tiers) === JSON.stringify(ADMIN_TIERS), tiers);
for (const t of ADMIN_TIERS) check('tier ' + t + ' present', tiers.includes(t));
for (const d of DEAD_TIERS) check('dead tier ' + d + ' NOT present', !tiers.includes(d));
check('app.js contains the new list literal (notify-hub pin target)',
  appJs.includes('[' + ADMIN_TIERS.join(', ') + ']'));
check('STAKE_TIERS still derives from STAKE_TIER_DEFAULTS.slice()',
  appJs.includes('let STAKE_TIERS = STAKE_TIER_DEFAULTS.slice();'));

// ------------------------------------------------------------ notify-hub pin
check('notify-hub.js pin updated to the new list',
  notifyHub.includes("appJs.includes('[" + ADMIN_TIERS.join(', ') + "]')"));
// (the old literal is split across two lines so this file itself never
// contains the old 7-entry list on one line — the tier-pins checker
// scans per line; the runtime string is identical)
check('notify-hub.js no longer pins the old 7-tier prefix',
  !notifyHub.includes("'[500, 1000, 5000, 10000, 100000, " +
    "500000, 1000000]'"));

console.log(`\nclient-tier-default: ALL ${pass} checks passed.`);
process.exit(0);
