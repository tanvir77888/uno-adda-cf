/*
 * Matchmaker-defaults test (v5.22 hotfix).
 *
 * Plain `node test-matchmaker-defaults.js [REPO]` — NO wrangler, NO
 * server, NO network. REPO defaults to ~/workspace/uno-adda-cf (or the
 * UNO_REPO env var). Exits non-zero on the FIRST failure.
 *
 * The gap: STAKE_TIER_DEFAULTS in src/matchmaker.js (and its mirror
 * ADMIN_APP_STAKE_DEFAULTS in src/accounts.js) lacked the 50000 tier
 * and still carried the dead 500/1000/5000/10000 tiers the admin
 * removed. If the settings read fails, the matchmaker falls back to
 * those defaults and parsePool rejects quick:50000 — while room
 * creation (with the tier-validation patch) accepts it. The two paths
 * must agree on the lowest live tier, so the fallback must equal the
 * admin's live list exactly:
 *   [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000]
 *
 * parsePool/isStakePool are module-private, so they are extracted from
 * the source text (brace-matched) and run in a vm sandbox against the
 * extracted STAKE_TIER_DEFAULTS — the same functions the live
 * matchmaker runs, no hand-copied logic.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.argv[2] || process.env.UNO_REPO || path.join(__dirname, '..');

// The admin's live tier list (GET /api/settings stakeTiers, verified
// live 2026-11-25): the single source of truth for every fallback.
const ADMIN_TIERS = [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000];
const DEAD_TIERS = [500, 1000, 5000, 10000];

let pass = 0;
function check(label, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS -', label);
  } else {
    console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : '');
    console.log(`matchmaker-defaults: ${pass} passed, 1 failed — ${label}`);
    process.exit(1);
  }
}

// ------------------------------------------------------------ extract helpers
function extractArray(src, name) {
  const m = new RegExp('const ' + name + ' = \\[([^\\]]+)\\]').exec(src);
  if (!m) return null;
  return m[1].split(',').map((x) => Number(x.trim()));
}

// Brace-matched function extraction: returns the full `function name...}`
// source, so nested blocks/regexes survive intact.
function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start === -1) return null;
  const brace = src.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

// ------------------------------------------------------------ load the sources
const mmSrc = fs.readFileSync(path.join(REPO, 'src', 'matchmaker.js'), 'utf8');
const acSrc = fs.readFileSync(path.join(REPO, 'src', 'accounts.js'), 'utf8');

// ------------------------------------------------------------ fallback lists
console.log('--- fallback lists equal the admin list');
const mmDefaults = extractArray(mmSrc, 'STAKE_TIER_DEFAULTS');
check('matchmaker STAKE_TIER_DEFAULTS found', Array.isArray(mmDefaults));
check('matchmaker fallback === admin tier list',
  JSON.stringify(mmDefaults) === JSON.stringify(ADMIN_TIERS), mmDefaults);
const acDefaults = extractArray(acSrc, 'ADMIN_APP_STAKE_DEFAULTS');
check('accounts ADMIN_APP_STAKE_DEFAULTS found', Array.isArray(acDefaults));
check('accounts fallback === admin tier list',
  JSON.stringify(acDefaults) === JSON.stringify(ADMIN_TIERS), acDefaults);
check('matchmaker and accounts fallbacks agree',
  JSON.stringify(mmDefaults) === JSON.stringify(acDefaults));
for (const dead of DEAD_TIERS) {
  check('fallback has no dead tier ' + dead,
    !mmDefaults.includes(dead) && !acDefaults.includes(dead));
}
check('fallback max tier is 100000000 (hardcore cap source)',
  Math.max(...mmDefaults) === 100000000);
check('fallback min tier is 50000 (lowest live tier)',
  Math.min(...mmDefaults) === 50000);

// ------------------------------------------------------------ parsePool live
console.log('--- parsePool with settings down (fallback path)');
const parsePoolSrc = extractFunction(mmSrc, 'parsePool');
const isStakePoolSrc = extractFunction(mmSrc, 'isStakePool');
check('parsePool extracted from matchmaker.js', typeof parsePoolSrc === 'string');
check('isStakePool extracted from matchmaker.js', typeof isStakePoolSrc === 'string');
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(
  'const STAKE_TIER_DEFAULTS = ' + JSON.stringify(mmDefaults) + ';\n' +
  parsePoolSrc + '\n' + isStakePoolSrc,
  sandbox, { filename: 'matchmaker-extract.js' });
const parsePool = sandbox.parsePool;
const isStakePool = sandbox.isStakePool;
check('parsePool is a function in the sandbox', typeof parsePool === 'function');

// Settings down = tiers undefined / null / [] — all must hit the fallback.
for (const tiers of [undefined, null, []]) {
  const label = 'tiers=' + (tiers === undefined ? 'undefined' : JSON.stringify(tiers));
  const p = parsePool('quick:50000', tiers);
  check('settings down (' + label + '): quick:50000 accepted',
    p && p.kind === 'quick' && p.bet === 50000, p);
  const h = parsePool('hardcore:50000', tiers);
  check('settings down (' + label + '): hardcore:50000 accepted',
    h && h.kind === 'hardcore' && h.bet === 50000, h);
  check('settings down (' + label + '): isStakePool(quick:50000)',
    isStakePool('quick:50000', tiers) === true);
}

// Every admin tier accepted for both stake pool kinds, settings down.
for (const tier of ADMIN_TIERS) {
  const q = parsePool('quick:' + tier);
  check('settings down: quick:' + tier + ' accepted',
    q && q.kind === 'quick' && q.bet === tier, q);
  const h = parsePool('hardcore:' + tier);
  check('settings down: hardcore:' + tier + ' accepted',
    h && h.kind === 'hardcore' && h.bet === tier, h);
}

// Dead tiers rejected on the fallback path — the matchmaker and room
// creation must agree, and the room side rejects these.
for (const dead of DEAD_TIERS) {
  check('settings down: quick:' + dead + ' rejected',
    parsePool('quick:' + dead) === null);
  check('settings down: hardcore:' + dead + ' rejected',
    parsePool('hardcore:' + dead) === null);
  check('settings down: isStakePool(quick:' + dead + ') is false',
    isStakePool('quick:' + dead) === false);
}

// ------------------------------------------------------------ settings-up path
console.log('--- parsePool with settings up (admin list passed in)');
for (const tier of ADMIN_TIERS) {
  const q = parsePool('quick:' + tier, ADMIN_TIERS);
  check('settings up: quick:' + tier + ' accepted',
    q && q.kind === 'quick' && q.bet === tier, q);
}
check('settings up: quick:50000 accepted with the admin list',
  (() => { const p = parsePool('quick:50000', ADMIN_TIERS); return p && p.bet === 50000; })());
check('settings up: a tier outside the admin list is still rejected',
  parsePool('quick:2000000', ADMIN_TIERS) === null);

// ------------------------------------------------------------ non-stake pools
console.log('--- non-stake pools unaffected');
check("parsePool('wild')", JSON.stringify(parsePool('wild')) === JSON.stringify({ kind: 'wild', bet: 0 }), parsePool('wild'));
check("parsePool('ranked')", JSON.stringify(parsePool('ranked')) === JSON.stringify({ kind: 'ranked', bet: 0 }));
check("parsePool('division')", JSON.stringify(parsePool('division')) === JSON.stringify({ kind: 'division', bet: 0 }));
check("parsePool('bogus') is null", parsePool('bogus') === null);
check("parsePool('quick:abc') is null", parsePool('quick:abc') === null);

console.log(`\nmatchmaker-defaults: ALL ${pass} checks passed.`);
process.exit(0);
