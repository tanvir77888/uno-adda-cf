'use strict';
/*
 * শেরু ভাই (Sheru Bhai pet companion) — v5.26.13 / sheru-house-1 / SW v56.
 *
 * Server-free suite in the house style (level-frames.js vm-sandbox +
 * visual-wow.js static/extractFn + fx-hooks.js G5 stamp idiom):
 * plain `node test/sheru.js` — NO wrangler, NO server, NO network,
 * NO jsdom. Exit 0 when every check passes, 1 otherwise.
 * From scratch against an integration tree:
 *   UNO_ADDA_CF=~/workspace/<tree> node tests/sheru.js
 * (fx-hooks.js env-override idiom; defaults to the repo this file
 * sits in once copied to test/sheru.js.)
 *
 * CONTRACT (design decision, 2026-12-09 — CONFIG below is the ONLY
 * place names/thresholds live):
 *   - Pet rendering = sibling #sheru-layer inside #table-scene
 *     (after #opponents, before #cf-played-line, aria-hidden),
 *     synced from renderGame. ringSeatHtml emits NO pet markup —
 *     the ring rebuild wipes seat DOM every turn change, so pets
 *     must never live inside a seat pod.
 *   - public/sheru.js plain script, attaches window.Sheru with
 *     syncSeats(...) / onEvent(...) / onSnapshot(...) hooks;
 *     app.js calls all three, guarded (window.Sheru && ...), with
 *     syncSeats from renderGame, onEvent from handleEvents and
 *     onSnapshot from onSnapshot.
 *   - Emotion assets are WebP: assets/sheru/sheru-<stem>.webp
 *     (final shipped set, coordinator 2026-12-09, EMOTION-ASSETS.md):
 *     REQUIRED_ASSETS 17 hard-checked — core 15 (power cards:
 *     play + recv variants, plus2-* spelling only) PLUS sad and
 *     win-hero, which are required, not optional: absent = FAIL,
 *     never PEND. profile is NOT shipped (unreferenced in sheru.js;
 *     only the .sheru-profile CSS/size class exists), bust-fade
 *     is dropped, and bust is dropped (reports 55/61: square idle
 *     absorbed its job) — any of those files present in
 *     assets/sheru/ is a hard
 *     FAIL (stray), as is any other non-required file. Provenance:
 *     sheru-idle.webp is the adopted SQUARE idle (288x288, from
 *     sheru-idle-master-square.png; full-length idle not shipped),
 *     sheru-win.webp art comes from the sheru-win-wide.png master,
 *     sheru-win-hero.webp art from the sheru-win.png master, and
 *     sheru-lose.webp is the fringe-cleaned art — the comforting
 *     sheru-lose-candidate.png was NOT adopted and must not ship.
 *     (Provenance/dimensions are not hash-pinned here: re-encodes
 *     for the byte gate change bytes; the set membership is what
 *     this suite enforces.) Whole assets/sheru/ directory stays
 *     within the byte gate (ASSET_BYTE_GATE_TOTAL, reports 13/20) —
 *     strays count against it, and the gate is never raised to fit:
 *     re-encode smaller instead.
 *   - index.html links sheru.css once (head, after style.css) and
 *     loads sheru.js once, before app.js.
 *   - Wealth (ধনভান্ডার) derives from lifetime wins, never
 *     decreases: thresholds 0/1/5/15/30/50/80/150 -> tiers 0..7,
 *     exposed as tierForWins(wins) (wealthTier also accepted;
 *     numeric, {tier}/{index} or {id:'tierN'} returns normalized).
 *   - SW: precache ONLY idle+turn WebP; sheru.js/css are
 *     trim-exempt runtime-cached, never precached. CSS root is
 *     `sheru sheru-pet sheru-seat|profile|leaderboard` (.sheru-pet
 *     OR the three surface roots pass); the one static profile
 *     drop-shadow is the only filter allowed (no animated/hover/
 *     backdrop filter).
 *   - Release stamps: all six sites agree on
 *     5.26.13 / sheru-house-1 / uno-adda-v56 (app.js APP_VERSION +
 *     CLIENT_BUILD, index.html meta, sw.js CACHE, worker.js web
 *     block, crash-telemetry.js).
 *
 * TDD red: on the af91dbc base (v5.26.11, no sheru files) the
 * presence/stamp/hook checks MUST fail cleanly (no crash) and the
 * not-yet-decidable checks PEND.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------ CONFIG
const EXPECT = { app: '5.26.13', build: 'sheru-house-1', sw: 'uno-adda-v56' };
// Final shipped set (coordinator 2026-12-09, EMOTION-ASSETS.md):
// required 17 = core 15 + 'sad' + 'win-hero', ALL hard-checked —
// sad/win-hero are no longer optional/checkPend. 'win-hero' is
// surface art (no emotion key); every other stem
// equals its sheru.js emotion key ('sad' included). 'idle' is the
// adopted square idle; 'win' art is encoded from the
// sheru-win-wide.png master, 'win-hero' from sheru-win.png;
// 'lose' is the fringe-cleaned art (lose candidate not adopted).
const REQUIRED_ASSETS = [
  'idle', 'turn',
  'skip-play', 'skip-recv', 'reverse-play', 'reverse-recv',
  'plus2-play', 'plus2-recv', 'wild-play', 'wild-recv',
  'plus4-play', 'plus4-recv',
  'uno', 'win', 'lose',
  'sad', 'win-hero',
];
// NOT shipped — presence in public/assets/sheru/ is a hard FAIL:
// 'profile' (unreferenced in sheru.js, scratch only; the
// .sheru-profile CSS/size class is unrelated and stays) and
// 'bust-fade' (dropped from the shipped set, scratch only) and
// 'bust' (dropped per reports 55/61 — square idle absorbed its
// seat/leaderboard-mini job; scratch master only). All three
// also count against the whole-directory byte gate if left in
// place, so a stray copy must fail loudly, not pass silently.
const FORBIDDEN_ASSETS = ['profile', 'bust-fade', 'bust'];
// Byte gate (reports 13 §4 / 20): total bytes of EVERYTHING in
// public/assets/sheru/ (required 17 + any stray files). Hard check
// whenever the directory exists; PEND only if it is absent (the
// 17 missing-file checks already fail then).
const ASSET_BYTE_GATE_TOTAL = 307200;
// Forbidden emotion spelling (report 23): the plus2-* stems above are
// canonical; the draw2-* emotion keys must have zero hits in
// sheru.js. Built dynamically so this test file itself stays
// zero-hit under the same grep. (Bare 'draw2' as the server
// card/event kind is untouched and allowed.)
const FORBIDDEN_EMOTION_RE = new RegExp('draw2' + '-(play|recv)');
const HOOKS = ['syncSeats', 'onEvent', 'onSnapshot'];
// Wealth tiers 0..7: tier N starts at TIER_THRESHOLDS[N] lifetime wins.
const TIER_THRESHOLDS = [0, 1, 5, 15, 30, 50, 80, 150];
// [wins, tier] boundary pairs: just-below and at-threshold, plus junk.
const WEALTH_CASES = [
  [0, 0], [1, 1], [4, 1], [5, 2], [14, 2], [15, 3], [29, 3],
  [30, 4], [49, 4], [50, 5], [79, 5], [80, 6], [149, 6],
  [150, 7], [100000, 7],
  [-5, 0], [undefined, 0], [null, 0], ['x', 0],
];

// ------------------------------------------------------------ harness
function resolveRepo() {
  const cands = [
    process.env.UNO_ADDA_CF,
    path.join(__dirname, '..'),
    path.join(process.env.HOME || '', 'workspace', 'uno-adda-cf-xp25'),
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(path.join(c, 'public', 'app.js'))) return c;
  }
  return cands[0];
}
const repo = resolveRepo();
const pub = path.join(repo, 'public');
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
const html = read(path.join(pub, 'index.html')) || '';
const appJs = read(path.join(pub, 'app.js')) || '';
const swJs = read(path.join(pub, 'sw.js')) || '';
const workerJs = read(path.join(repo, 'src', 'worker.js')) || '';
const telemetryJs = read(path.join(pub, 'crash-telemetry.js')) || '';
const sheruJs = read(path.join(pub, 'sheru.js'));
const sheruCss = read(path.join(pub, 'sheru.css'));

let pass = 0, fail = 0, pend = 0;
const failedNames = [];
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; failedNames.push(label); console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}
function checkPend(label, cond, extra) {
  if (cond === null) { pend++; console.log('  PEND -', label, extra !== undefined ? JSON.stringify(extra) : ''); return; }
  check(label, cond, extra);
}
// visual-wow.js lift: strip comments so a mention in prose cannot pass.
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length))
    .split('\n').map((l) => l.replace(/(^|[^:'"`])\/\/.*$/, '$1')).join('\n');
}
function extractFn(src, name) {
  const m = src.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
  return m ? m[0] : null;
}
const appCode = stripComments(appJs);
const sheruCode = sheruJs === null ? null : stripComments(sheruJs);

// ------------------------------------------------------------ 1. stamps: six sites agree
console.log('--- sheru: release stamps v5.26.13 / sheru-house-1 / SW v56 (six sites)');
{
  const meta = html.match(/<meta name="uno-build" content="([^"]+)">/);
  const build = appJs.match(/const CLIENT_BUILD = '([^']+)';/);
  const app = appJs.match(/const APP_VERSION = '([^']+)';/);
  const cache = swJs.match(/const CACHE = '(uno-adda-v\d+)'/);
  // Site 1+2: app.js APP_VERSION / CLIENT_BUILD.
  check('stamps[1/6]: app.js APP_VERSION is ' + EXPECT.app, !!app && app[1] === EXPECT.app, app && app[1]);
  check('stamps[2/6]: app.js CLIENT_BUILD is ' + EXPECT.build, !!build && build[1] === EXPECT.build, build && build[1]);
  // Site 3: index.html meta (meta != CLIENT_BUILD reload-loops clients).
  check('stamps[3/6]: index.html meta uno-build is ' + EXPECT.build, !!meta && meta[1] === EXPECT.build, meta && meta[1]);
  // Site 4: sw.js CACHE.
  check('stamps[4/6]: sw.js CACHE is ' + EXPECT.sw, !!cache && cache[1] === EXPECT.sw, cache && cache[1]);
  // Site 5: worker.js APP_VERSION_INFO web block (silent-update source).
  check('stamps[5/6]: worker.js web block agrees (appVersion/clientBuild/swCache)',
    workerJs.includes("appVersion: '" + EXPECT.app + "'") &&
    workerJs.includes("clientBuild: '" + EXPECT.build + "'") &&
    workerJs.includes("swCache: '" + EXPECT.sw + "'"));
  // Site 6: crash-telemetry.js stamps.
  check('stamps[6/6]: crash-telemetry.js stamps agree',
    telemetryJs.includes("APP_VERSION = '" + EXPECT.app + "'") &&
    telemetryJs.includes("CLIENT_BUILD = '" + EXPECT.build + "'"));
  check('stamps: meta uno-build equals CLIENT_BUILD (else handshake reload-loops)',
    !!meta && !!build && meta[1] === build[1]);
  const sixSites = [appCode, stripComments(html), stripComments(swJs),
    stripComments(workerJs), stripComments(telemetryJs)].join('\n');
  check('stamps: no stale xp-cost-1 / 5.26.11 / uno-adda-v54 literal in the six sites (tour gate included)',
    !/xp-cost-1|5\.26\.11|uno-adda-v54/.test(sixSites));
}

// ------------------------------------------------------------ 2. files + wiring + layer
console.log('--- sheru: sheru.js / sheru.css linked once, in order; #sheru-layer sibling');
check('files: public/sheru.js exists', sheruJs !== null);
check('files: public/sheru.css exists', sheruCss !== null);
check('index: links sheru.css exactly once',
  (html.match(/<link rel="stylesheet" href="sheru\.css">/g) || []).length === 1);
check('index: sheru.css order — in <head>, after style.css (sheru rules win the cascade)',
  html.indexOf('href="style.css"') > 0 &&
  html.indexOf('href="style.css"') < html.indexOf('href="sheru.css"') &&
  html.indexOf('href="sheru.css"') < html.indexOf('</head>'));
check('index: loads sheru.js exactly once',
  (html.match(/<script src="sheru\.js"><\/script>/g) || []).length === 1);
check('index: sheru.js order — after degrade-guard.js, before app.js (window.Sheru ready at boot)',
  html.indexOf('<script src="degrade-guard.js">') > 0 &&
  html.indexOf('<script src="degrade-guard.js">') < html.indexOf('<script src="sheru.js">') &&
  html.indexOf('<script src="sheru.js">') < html.indexOf('<script src="app.js">'));
check('index: #sheru-layer present exactly once',
  (html.match(/id="sheru-layer"/g) || []).length === 1);
check('index: #sheru-layer is the #opponents sibling inside #table-scene (after #opponents, before #cf-played-line)',
  html.indexOf('id="table-scene"') > 0 &&
  html.indexOf('id="table-scene"') < html.indexOf('id="opponents"') &&
  html.indexOf('id="opponents"') < html.indexOf('id="sheru-layer"') &&
  html.indexOf('id="sheru-layer"') < html.indexOf('id="cf-played-line"'));
check('index: #sheru-layer is aria-hidden (decorative; seat labels carry the info)',
  /<div id="sheru-layer"[^>]*aria-hidden="true"/.test(html));

// ------------------------------------------------------------ 3. emotion assets (WebP)
console.log('--- sheru: asset WebP files (required 17 hard incl. sad/win-hero; profile/bust-fade/bust forbidden)');
const sheruAssetDir = path.join(pub, 'assets', 'sheru');
const assetOk = (stem) => {
  const p = path.join(sheruAssetDir, 'sheru-' + stem + '.webp');
  return fs.existsSync(p) && fs.statSync(p).size > 0 &&
    fs.readFileSync(p).subarray(0, 4).toString('latin1') === 'RIFF';
};
for (const e of REQUIRED_ASSETS) {
  check('asset[required]: assets/sheru/sheru-' + e + '.webp exists, non-empty, WebP magic',
    assetOk(e), path.join(sheruAssetDir, 'sheru-' + e + '.webp'));
}
for (const e of FORBIDDEN_ASSETS) {
  const p = path.join(sheruAssetDir, 'sheru-' + e + '.webp');
  check('asset[forbidden]: assets/sheru/sheru-' + e + '.webp NOT shipped (scratch only)',
    !fs.existsSync(p), fs.existsSync(p) ? p + ' present — stray, counts against byte gate' : 'absent');
}
{
  // Byte gate: sum of every file in assets/sheru/ (required 17 +
  // strays; a PNG twin, profile, bust-fade or bust counts against it).
  const dirExists = fs.existsSync(sheruAssetDir);
  const total = dirExists
    ? fs.readdirSync(sheruAssetDir)
      .map((f) => path.join(sheruAssetDir, f))
      .filter((p) => fs.statSync(p).isFile())
      .reduce((sum, p) => sum + fs.statSync(p).size, 0)
    : null;
  checkPend('asset: total bytes in assets/sheru/ within byte gate ' + ASSET_BYTE_GATE_TOTAL + ' B',
    total === null ? null : total <= ASSET_BYTE_GATE_TOTAL,
    total === null ? 'assets/sheru/ missing' : total + ' / ' + ASSET_BYTE_GATE_TOTAL + ' B');
  // Forbidden-spelling files must never ship (report 23).
  checkPend('asset: no sheru-draw2-*.webp file shipped (plus2-* is canonical)',
    !dirExists ? null
      : !fs.readdirSync(sheruAssetDir).some((f) => FORBIDDEN_EMOTION_RE.test(f)),
    dirExists ? fs.readdirSync(sheruAssetDir).filter((f) => FORBIDDEN_EMOTION_RE.test(f)) : 'assets/sheru/ missing');
  // Exact shipped set: nothing beyond the required 17 may sit in
  // assets/sheru/ (PNG twins, *-orig backups, idle-square /
  // idle-fulllength, lose-candidate, ...). profile/bust-fade/bust are
  // excluded here only because their named checks above already
  // fail on them — no double-counting.
  const allowedFiles = new Set(REQUIRED_ASSETS.map((e) => 'sheru-' + e + '.webp'));
  const forbiddenFiles = new Set(FORBIDDEN_ASSETS.map((e) => 'sheru-' + e + '.webp'));
  const strays = dirExists
    ? fs.readdirSync(sheruAssetDir)
      .filter((f) => fs.statSync(path.join(sheruAssetDir, f)).isFile())
      .filter((f) => !allowedFiles.has(f) && !forbiddenFiles.has(f))
    : null;
  checkPend('asset: no stray files in assets/sheru/ beyond required 17 (profile/bust-fade/bust checked above)',
    strays === null ? null : strays.length === 0,
    strays === null ? 'assets/sheru/ missing' : strays);
}
// SW precache decision (reports 55/61): precache ONLY the idle+turn
// WebP in SHELL (the two baseline states = sheru.js init() preload
// pair); sheru.js/css are NOT precached — they are trim-exempt
// and runtime-cached (like level-frames.js/fx.js), as are the other
// expression WebPs under /assets/sheru/. A SHELL entry pointing at
// a missing file silently kills the whole cache.addAll(SHELL)
// precache — so any precached sheru path must also exist.
{
  const shell = (swJs.match(/const SHELL = \[([\s\S]*?)\];/) || [, ''])[1];
  const sheruShell = [...shell.matchAll(/'(\/[^']*sheru[^']*)'/g)].map((m) => m[1]);
  const trimPaths = (swJs.match(/TRIM_EXEMPT_PATHS\s*=\s*new Set\(\[([^\]]*)\]\)/) || [, ''])[1];
  const trimPrefixes = (swJs.match(/TRIM_EXEMPT_PREFIXES\s*=\s*\[([^\]]*)\]/) || [, ''])[1];
  check('sw: precaches ONLY idle+turn webp; sheru.js/css trim-exempt runtime-cached (not precached)',
    JSON.stringify([...sheruShell].sort()) ===
      JSON.stringify(['/assets/sheru/sheru-idle.webp', '/assets/sheru/sheru-turn.webp']) &&
    trimPaths.includes("'/sheru.js'") && trimPaths.includes("'/sheru.css'") &&
    trimPrefixes.includes("'/assets/sheru/'"),
    { sheruShell, trimPaths, trimPrefixes });
  check('sw: every precached sheru path exists on disk (addAll is atomic)',
    sheruShell.every((s) => fs.existsSync(path.join(pub, s.slice(1)))), sheruShell);
}

// ------------------------------------------------------------ 4. module (vm sandbox, level-frames idiom)
console.log('--- sheru: window.Sheru module, hooks + wealth tiers');
let SB = null;
if (sheruJs !== null) {
  const sandbox = { window: {}, console };
  sandbox.window = sandbox; // plain script attaches to window/globalThis
  try {
    vm.createContext(sandbox);
    vm.runInContext(sheruJs, sandbox, { filename: 'sheru.js' });
    SB = sandbox.Sheru || sandbox.window.Sheru || null;
  } catch (err) {
    check('module: sheru.js evaluates cleanly in a bare sandbox', false, String(err));
  }
}
check('module: attaches window.Sheru', !!SB && typeof SB === 'object');
for (const h of HOOKS) {
  check('module: Sheru.' + h + ' is a function', !!SB && typeof SB[h] === 'function');
}
const tierFn = SB && (SB.tierForWins || SB.wealthTier || SB.wealthTierForWins);
check('module: tierForWins is a function', typeof tierFn === 'function');
if (typeof tierFn === 'function') {
  // Accept tier number, {tier}/{index}, or {id:'tierN'} / numeric id.
  const idOf = (v) => {
    if (typeof v === 'number') return v;
    if (v && typeof v === 'object') {
      if (typeof v.tier === 'number') return v.tier;
      if (typeof v.index === 'number') return v.index;
      v = v.id;
    }
    const m = String(v).match(/(\d+)\s*$/);
    return m ? Number(m[1]) : NaN;
  };
  for (const [wins, tier] of WEALTH_CASES) {
    check('wealth: ' + String(wins) + ' wins -> tier ' + tier,
      idOf(tierFn(wins)) === tier, idOf(tierFn(wins)));
  }
  check('wealth: monotonic — tier never drops as wins grow (past wins count, loss never decreases)',
    TIER_THRESHOLDS.concat([300, 5000]).every((w, i, a) =>
      i === 0 || idOf(tierFn(w)) >= idOf(tierFn(a[i - 1]))));
}
// If the module exports its threshold table, it must be the agreed one.
{
  const table = SB && (SB.TIER_THRESHOLDS || SB.WEALTH_THRESHOLDS ||
    (Array.isArray(SB.WEALTH_TIERS) ? SB.WEALTH_TIERS.map((t) => (t && typeof t === 'object' ? t.min : t)) : null));
  checkPend('wealth: exported thresholds are 0/1/5/15/30/50/80/150',
    !table ? null : JSON.stringify(table) === JSON.stringify(TIER_THRESHOLDS), table);
}
// Relative asset base (visual FAIL fix): root-absolute '/assets/...'
// breaks the file:// harness. Relative 'assets/sheru/' resolves to
// /assets/sheru/ from the live root page (only page loading
// sheru.js, no <base>), i.e. the same URL the SW precaches above and
// the same pathname its runtime-cache trim exemption matches — SW
// SHELL/trim pins stay absolute (checked in section 3).
checkPend('module: emotion assets are RELATIVE .webp paths under assets/sheru/ (no root-absolute base)',
  sheruCode === null ? null
    : sheruCode.includes("'assets/sheru/'") &&
      !sheruCode.includes("'/assets/sheru/") && /\.webp/.test(sheruCode) &&
      (!SB || SB.ASSET_BASE === 'assets/sheru/'));
checkPend('module: no .png emotion asset paths left (WebP contract)',
  sheruCode === null ? null : !/sheru-[^'"\s]*\.png|['"]\.png['"]/.test(sheruCode));
// Zero-hit grep (report 23 verification), raw source incl. comments:
// the draw2-* emotion spelling must be gone entirely; bare 'draw2'
// (server card/event kind) may remain.
checkPend('module: zero draw2-* emotion keys in sheru.js (plus2-* canonical)',
  sheruJs === null ? null : !FORBIDDEN_EMOTION_RE.test(sheruJs),
  sheruJs === null ? 'sheru.js missing'
    : (sheruJs.match(new RegExp(FORBIDDEN_EMOTION_RE.source, 'g')) || []).length + ' hit(s)');
checkPend('module: sheru.js renders into #sheru-layer (sync target)',
  sheruCode === null ? null : sheruCode.includes('sheru-layer'));

// ------------------------------------------------------------ 5. app.js hooks (static, house idiom)
console.log('--- sheru: app.js hook call sites (static)');
for (const h of HOOKS) {
  check('hooks: app.js calls Sheru.' + h + '(...)',
    new RegExp('Sheru\\.' + h + '\\s*\\(').test(appCode));
}
{
  // Every Sheru.<hook>( call site must be guarded, so a missing
  // sheru.js can never crash the game. Accepted guards:
  //   - optional chaining:        window.Sheru?.<hook>(
  //   - short-circuit:            window.Sheru && ... Sheru.<hook>(
  //                               (same statement, no ';' between)
  //   - ternary:                  window.Sheru ? ... Sheru.<hook>(
  //   - enclosing if-block:       if (window.Sheru && Sheru.syncSeats) {
  //                                 ...call many lines later... }
  //     (app.js renderGame: guard at the block head, the actual
  //     Sheru.syncSeats( call ~25 lines later inside try{} in it)
  //   - single-statement if:      if (window.Sheru) Sheru.<hook>(...);
  // A call site matching none of these is truly unguarded -> FAIL.
  const matchDelim = (src, openIdx, open, close) => {
    let depth = 0;
    for (let i = openIdx; i < src.length; i++) {
      if (src[i] === open) depth++;
      else if (src[i] === close && --depth === 0) return i;
    }
    return -1;
  };
  // Ranges [start, end] covered by an if (window.Sheru ...) guard.
  const guardRanges = [];
  for (const m of appCode.matchAll(/\bif\s*\(/g)) {
    const condOpen = m.index + m[0].length - 1;
    const condClose = matchDelim(appCode, condOpen, '(', ')');
    if (condClose < 0) continue;
    const cond = appCode.slice(condOpen + 1, condClose);
    // Positive guard only: mentions window.Sheru, not negated
    // (!window.Sheru is an early-return guard, not a block guard).
    if (!/window\.Sheru\b/.test(cond) || /!\s*window\.Sheru\b/.test(cond)) continue;
    let i = condClose + 1;
    while (i < appCode.length && /\s/.test(appCode[i])) i++;
    if (appCode[i] === '{') {
      const blockClose = matchDelim(appCode, i, '{', '}');
      if (blockClose > i) guardRanges.push([i, blockClose]);
    } else {
      const semi = appCode.indexOf(';', i);
      if (semi > i) guardRanges.push([i, semi]);
    }
  }
  const unguarded = [];
  let callSites = 0;
  for (const h of HOOKS) {
    for (const m of appCode.matchAll(new RegExp('(?:window\\.)?Sheru(\\?\\.|\\.)' + h + '\\s*\\(', 'g'))) {
      callSites++;
      if (m[1] === '?.') continue; // optional chaining
      if (guardRanges.some(([a, b]) => m.index > a && m.index < b)) continue;
      // Short-circuit / ternary in the same statement: look back to
      // the previous statement boundary for the guard.
      const stmtStart = Math.max(
        appCode.lastIndexOf(';', m.index - 1),
        appCode.lastIndexOf('{', m.index - 1),
        appCode.lastIndexOf('}', m.index - 1)) + 1;
      const before = appCode.slice(stmtStart, m.index);
      if (/window\.Sheru\b[^;]*(&&|\?)/.test(before)) continue;
      unguarded.push(h + ' @line ' + appCode.slice(0, m.index).split('\n').length);
    }
  }
  check('hooks: every Sheru call is guarded (missing sheru.js must never crash the game)',
    callSites > 0 && unguarded.length === 0,
    unguarded.length ? 'unguarded: ' + unguarded.join(', ') : callSites + ' call site(s)');
}
{
  const renderGame = extractFn(appCode, 'renderGame');
  const handleEvents = extractFn(appCode, 'handleEvents');
  const onSnapshot = extractFn(appCode, 'onSnapshot');
  const ring = extractFn(appCode, 'ringSeatHtml');
  check('hooks: Sheru.syncSeats is called from renderGame (layer synced with the ring)',
    !!renderGame && /Sheru\.syncSeats\s*\(/.test(renderGame));
  check('hooks: Sheru.onEvent is called from handleEvents (power-card emotions)',
    !!handleEvents && /Sheru\.onEvent\s*\(/.test(handleEvents));
  check('hooks: Sheru.onSnapshot is called from onSnapshot (turn/idle diff)',
    !!onSnapshot && /Sheru\.onSnapshot\s*\(/.test(onSnapshot));
  check('seat: ringSeatHtml exists in app.js', !!ring);
  check('seat: ringSeatHtml emits NO pet markup (pets live in #sheru-layer, ring rebuild wipes seats)',
    !!ring && !/sheru/i.test(ring),
    ring ? ring.slice(0, 120) : 'ringSeatHtml missing');
}

// ------------------------------------------------------------ 6. CSS + lag guards
console.log('--- sheru: sheru.css layer rules + compositor guards (LAG fix #5)');
{
  const layerRule = sheruCss === null ? null
    : (sheruCss.match(/#sheru-layer\s*\{([^}]*)\}/) || [, null])[1];
  checkPend('css: #sheru-layer rule exists', sheruCss === null ? null : layerRule !== null);
  checkPend('css: #sheru-layer is absolute inset-0 overlay, pointer-events none (never blocks cards)',
    layerRule === null ? null
      : /position\s*:\s*absolute/.test(layerRule) &&
        /inset\s*:\s*0/.test(layerRule) &&
        /pointer-events\s*:\s*none/.test(layerRule),
    layerRule);
}
{
  // sheru.js root class is `sheru sheru-pet sheru-seat|profile|
  // leaderboard`; the CSS worker is aligning sheru.css to it.
  // Pass if CSS defines .sheru-pet OR all three surface roots
  // (.sheru-seat + .sheru-profile + .sheru-leaderboard); the
  // label notes which form was found. Comments stripped so a
  // prose mention of a class cannot pass.
  const cssCode = sheruCss === null ? null
    : sheruCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const hasPet = cssCode !== null && /\.sheru-pet\b/.test(cssCode);
  const surfaces = ['seat', 'profile', 'leaderboard']
    .filter((s) => cssCode !== null && new RegExp('\\.sheru-' + s + '\\b').test(cssCode));
  const found = hasPet ? '.sheru-pet'
    : surfaces.length === 3 ? 'seat/profile/leaderboard roots (no .sheru-pet yet)'
    : 'neither (surfaces found: ' + (surfaces.join(',') || 'none') + ')';
  checkPend('css: defines pet root — .sheru-pet OR seat/profile/leaderboard roots [found: ' + found + ']',
    cssCode === null ? null : hasPet || surfaces.length === 3);

  // Compositor diet, with ONE allowlisted exception: the single
  // static profile drop-shadow
  //   .sheru.sheru-profile .sheru-img {
  //     filter: drop-shadow(0 4px 6px rgba(0, 0, 0, .45)); }
  // Any other filter/backdrop-filter fails — in particular an
  // animated filter (inside @keyframes, or named in a transition),
  // a :hover filter, or any backdrop-filter. At most one
  // allowlisted declaration may exist.
  let filterOk = null, filterDetail;
  if (cssCode !== null) {
    const keyframeRanges = [];
    for (const m of cssCode.matchAll(/@(?:-webkit-)?keyframes\b[^{]*\{/g)) {
      const open = m.index + m[0].length - 1;
      let depth = 0, close = -1;
      for (let i = open; i < cssCode.length; i++) {
        if (cssCode[i] === '{') depth++;
        else if (cssCode[i] === '}' && --depth === 0) { close = i; break; }
      }
      if (close > open) keyframeRanges.push([open, close]);
    }
    const ALLOW_VALUE = /^drop-shadow\(\s*0\s+4px\s+6px\s+rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0?\.45\s*\)\s*\)$/;
    const offenders = [];
    let allowed = 0;
    for (const m of cssCode.matchAll(/(backdrop-filter|filter)\s*:\s*([^;}]+)/g)) {
      const value = m[2].trim().replace(/\s*!important$/, '');
      // Selector = text between the previous '}' (or start) and
      // the '{' opening the block this declaration sits in.
      const blockOpen = cssCode.lastIndexOf('{', m.index);
      const selStart = Math.max(cssCode.lastIndexOf('}', blockOpen - 1), cssCode.lastIndexOf(';', blockOpen - 1)) + 1;
      const selector = cssCode.slice(selStart, blockOpen).trim();
      const inKeyframes = keyframeRanges.some(([a, b]) => m.index > a && m.index < b);
      const isAllowlisted = m[1] === 'filter' && !inKeyframes &&
        !/:hover\b/.test(selector) &&
        /\.sheru-profile\b[^,{]*\.sheru-img\b/.test(selector) &&
        ALLOW_VALUE.test(value);
      if (isAllowlisted) allowed++;
      else offenders.push(m[1] + ': ' + value + '  [' + selector + (inKeyframes ? ' @keyframes' : '') + ']');
    }
    if (allowed > 1) offenders.push(allowed + 'x allowlisted profile drop-shadow (max 1)');
    // Animated filter via transition naming the property.
    for (const m of cssCode.matchAll(/transition(?:-property)?\s*:\s*([^;}]+)/g)) {
      if (/\b(?:backdrop-)?filter\b/.test(m[1])) offenders.push('transition animates filter: ' + m[1].trim());
    }
    filterOk = offenders.length === 0;
    filterDetail = offenders.length ? offenders
      : allowed === 1 ? 'only the allowlisted static profile drop-shadow'
      : 'no filter at all';
  }
  checkPend('css: no filter/backdrop-filter except the one static profile drop-shadow (compositor diet)',
    filterOk, filterDetail);
}
checkPend('css: no layout-property transition (width|height|top|left)',
  sheruCss === null ? null : !/transition\s*:[^;]*(width|height|top|left)/.test(sheruCss));
checkPend('js: no toast() in sheru.js (owner no-toast rule)',
  sheruCode === null ? null : !/\btoast\s*\(/.test(sheruCode));
checkPend('js: no fxPlay/FX-system use in sheru.js (FX stays OFF)',
  sheruCode === null ? null : !/fxPlay|window\.FX/.test(sheruCode));

console.log(`\nsheru: ${pass} passed, ${fail} failed, ${pend} pending`);
if (fail) { console.log('failed:', failedNames.join(' | ')); process.exit(1); }
