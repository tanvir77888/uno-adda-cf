// UNO Adda — FX hook-site test (v5.23, Package FX).
//
// Plain `node test/fx-hooks.js` — NO wrangler, NO server, NO jsdom.
// Verifies the corrected 17-point FX integration snippet (FX drift
// check, agent ec0ee89d) against public/app.js + public/index.html,
// PLUS the phone-size fixes F1-F6 (v5.25, agent 2058a308's render
// check — coin into #end-modal, xpstar into #end-xp, power discs at
// size 110 + top 37%, spinner hidden during loading, unopop at size
// 120, .end-podium positioned). Section F pins the fx.css half.
//
// FX-OFF (v5.26.7, owner order 2026-11-27 15:46): the CALL SITES in
// app.js are all still here and still guarded (section B pins them —
// the wiring must survive so a re-enable restores playback exactly),
// but the MODULE is off: section A now asserts playFx / showLoading /
// playTransition / paintFxIcons / init are no-ops that return false
// (hideLoading stays a safe true), append no layer, and never hide
// the .mm-spinner. Section C still drives app.js against a RECORDING
// stub, so it still proves the call sites fire — with the real module
// those calls land on the no-op guard.
//   D. the FX-OFF lite path (agent 52): applyFx routes to applyFxLite
//      when FX_ENABLED is false — no geometry reads, no flights, no
//      duplicate fitGameScene — with the intro gate and the
//      sounds/voice/vibrate carve-outs intact, and captureRects gated
//      in onSnapshot (its only readers are the skipped flights).
//
//   - every hook site calls the right window.FX method with the right
//     registry key, guarded behind `window.FX` (a missing FX module
//     must never crash the game);
//   - power-card FX hooks in handleEvents case 'played' — NEVER in
//     doPlay (doPlay fires for every card, including number cards);
//   - level-up / frame-upgrade FX lives in refreshMatchLevels with a
//     real before/after level comparison — NEVER bare in
//     refreshLevelFrames (it has no "did a level change?" info);
//   - playTransition never gates the view switch (fire-and-forget);
//   - paintEndXp's xpstar never touches the v5.20 tier-APNG block.
//
// Two layers, like the other suites:
//   A. the real fx.js module in a vm sandbox (stub document) — the
//      registry keys and transition timing the hooks depend on;
//   B. static source checks on app.js / index.html / run-local.sh /
//      sw.js — one check per hook site, with exact positions;
//   C. dynamic drives — app.js loaded in a vm sandbox with a
//      recording window.FX stub + stub DOM/fetch, driving the hooked
//      functions where they do not need a live socket (startQuickMatch
//      / showNotFound / teardownLiveSearch are static-only: live socket).
//
// The hooks were NOT applied when this test was written, so it FAILS
// on the un-wired tree and PASSES once the coordinator applies the
// snippet. Exit code: 0 when every check passes, 1 otherwise.
// Paths: run from the repo root as `node test/fx-hooks.js`; env
// overrides (for scratch verification) — UNO_ADDA_CF, APP_JS,
// INDEX_HTML, FX_JS, RUN_LOCAL_SH, SW_JS.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function resolveRepo() {
  const cands = [
    process.env.UNO_ADDA_CF,
    path.join(__dirname, '..'),
    path.join(process.env.HOME || '', 'workspace', 'uno-adda-cf'),
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(path.join(c, 'public', 'app.js'))) return c;
  }
  return cands[0];
}
const repo = resolveRepo();
const pub = path.join(repo, 'public');
const appJsPath = process.env.APP_JS || path.join(pub, 'app.js');
const indexPath = process.env.INDEX_HTML || path.join(pub, 'index.html');
const fxJsPath = process.env.FX_JS || path.join(pub, 'fx.js');
const fxCssPath = process.env.FX_CSS || path.join(pub, 'fx.css');
const runLocalPath = process.env.RUN_LOCAL_SH || path.join(repo, 'test', 'run-local.sh');
const swPath = process.env.SW_JS || path.join(pub, 'sw.js');
const appJs = fs.readFileSync(appJsPath, 'utf8');
const indexHtml = fs.readFileSync(indexPath, 'utf8');
const fxJs = fs.readFileSync(fxJsPath, 'utf8');
const fxCss = fs.readFileSync(fxCssPath, 'utf8');
const runLocal = fs.readFileSync(runLocalPath, 'utf8');
const swJs = fs.readFileSync(swPath, 'utf8');
const lfJs = fs.readFileSync(path.join(pub, 'level-frames.js'), 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const failures = [];
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  PASS -', label); }
  else {
    fail++; failures.push(label);
    console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : '');
  }
}

// ------------------------------------------------------------ source helpers
// Brace-aware block extractor: skips strings, template literals
// (with ${} nesting), line comments and block comments, so braces
// inside them never break the match.
function extractBlock(src, openIdx) {
  let depth = 0;
  let i = openIdx;
  let mode = 'code';
  const tplStack = [];
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (mode === 'code') {
      if (c === '/' && n === '/') { mode = 'line'; i += 2; continue; }
      if (c === '/' && n === '*') { mode = 'block'; i += 2; continue; }
      if (c === "'") { mode = 'sq'; i++; continue; }
      if (c === '"') { mode = 'dq'; i++; continue; }
      if (c === '`') { mode = 'tpl'; i++; continue; }
      if (c === '{') { depth++; i++; continue; }
      if (c === '}') {
        // A `}` that closes a `${...}` substitution: it was never
        // counted when the `${` opened, so it must not decrement.
        if (tplStack.length && depth === tplStack[tplStack.length - 1]) {
          tplStack.pop(); mode = 'tpl'; i++; continue;
        }
        depth--;
        if (depth === 0) return src.slice(openIdx + 1, i);
        i++; continue;
      }
      i++;
    } else if (mode === 'line') {
      if (c === '\n') mode = 'code';
      i++;
    } else if (mode === 'block') {
      if (c === '*' && n === '/') { mode = 'code'; i += 2; continue; }
      i++;
    } else if (mode === 'sq' || mode === 'dq') {
      const q = mode === 'sq' ? "'" : '"';
      if (c === '\\') { i += 2; continue; }
      if (c === q) mode = 'code';
      i++;
    } else if (mode === 'tpl') {
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { mode = 'code'; i++; continue; }
      if (c === '$' && n === '{') { tplStack.push(depth); mode = 'code'; i += 2; continue; }
      i++;
    }
  }
  return null;
}
// Body of `function NAME(...)` / `async function NAME(...)` (first match).
function fnBody(src, name) {
  const re = new RegExp('(?:^|\\n)\\s*(?:async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(src);
  if (!m) return null;
  const open = src.indexOf('{', m.index);
  if (open < 0) return null;
  return extractBlock(src, open);
}
// Body of the `(function boot() { ... })();` IIFE.
function iifeBody(src, name) {
  const idx = src.indexOf('(function ' + name + '() {');
  if (idx < 0) return null;
  const open = src.indexOf('{', idx);
  return extractBlock(src, open);
}
// The `case 'X':` block inside a switch body (up to the next case).
function caseBlock(body, label) {
  const start = body.indexOf("case '" + label + "':");
  if (start < 0) return null;
  const rest = body.slice(start);
  const next = rest.slice(1).search(/\n\s*case '/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}
// Indices of `window.FX.<method>('key')` calls inside a body.
function findCalls(body, method, key) {
  if (body == null) return [];
  const re = key == null
    ? new RegExp('window\\.FX\\.' + method + '\\s*\\(', 'g')
    : new RegExp('window\\.FX\\.' + method + '\\s*\\(\\s*[\'"]' + key + '[\'"]', 'g');
  const out = [];
  let m;
  while ((m = re.exec(body)) !== null) out.push(m.index);
  return out;
}
// Is the call at `idx` inside a `window.FX` guard? The guard is either
// `if (window.FX) { ...call... }`, `if (window.FX && ...) { ... }`, or a
// same-statement `if (window.FX) window.FX.…` / `window.FX && window.FX.…`.
function isGuarded(body, idx) {
  const before = body.slice(0, idx);
  const guards = [...before.matchAll(/if\s*\(\s*window\.FX(?:\s*&&[^)]*)?\)|window\.FX\s*&&/g)];
  if (!guards.length) return false;
  const g = guards[guards.length - 1];
  const rest = before.slice(g.index + g[0].length);
  let depth = 0;
  for (const ch of rest) {
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth < 0) return false; }
  }
  if (depth > 0) return true;
  // Same-statement guard: nothing but whitespace between guard and call.
  return !/[;\n]/.test(rest);
}
function guardedCall(body, method, key) {
  const calls = findCalls(body, method, key);
  return calls.some((idx) => isGuarded(body, idx));
}

// ------------------------------------------------------------ stub DOM factory
// A minimal DOM: every id resolves to one stable stub element; querySelector
// returns a fresh stub (callers only set properties on it); querySelectorAll
// returns []. Shared by the fx.js context (A) and the app.js context (C).
function makeClassList() {
  const s = new Set();
  return {
    add: (...c) => { c.forEach((x) => s.add(x)); },
    remove: (...c) => { c.forEach((x) => s.delete(x)); },
    toggle: (c, force) => {
      if (force === undefined) { if (s.has(c)) s.delete(c); else s.add(c); }
      else if (force) s.add(c); else s.delete(c);
      return s.has(c);
    },
    contains: (c) => s.has(c),
    _set: s,
  };
}
function makeEl(id) {
  const el = {
    id: id || '',
    classList: makeClassList(),
    dataset: {},
    style: { setProperty() {} },
    textContent: '',
    innerHTML: '',
    children: [],
    parentNode: null,
    offsetWidth: 0,
    value: '',
    disabled: false,
    src: '',
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); c.parentNode = null; return c; },
    replaceChild(n, o) { const i = el.children.indexOf(o); if (i >= 0) el.children[i] = n; n.parentNode = el; o.parentNode = null; return o; },
    remove() { if (el.parentNode) el.parentNode.removeChild(el); },
    addEventListener() {},
    removeEventListener() {},
    setAttribute(k, v) { el[k] = v; },
    getAttribute(k) { return el[k] !== undefined ? String(el[k]) : null; },
    querySelector() { return makeEl('q'); },
    querySelectorAll() { return []; },
    closest() { return null; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0 }; },
    click() {},
    focus() {},
  };
  return el;
}
function makeDoc() {
  const elsById = new Map();
  const elsBySel = new Map();
  const bodyEl = makeEl('body');
  const doc = {
    body: bodyEl,
    activeElement: null,
    getElementById(id) {
      if (!elsById.has(id)) elsById.set(id, makeEl(id));
      return elsById.get(id);
    },
    // Same stub per selector: anchors (e.g. '#uno-pop') must keep
    // the layers appended to them, like real DOM nodes.
    querySelector(sel) {
      if (!elsBySel.has(sel)) elsBySel.set(sel, makeEl('q:' + sel));
      return elsBySel.get(sel);
    },
    querySelectorAll() { return []; },
    createElement(tag) { return makeEl(tag); },
    addEventListener() {},
    removeEventListener() {},
  };
  return { doc, elsById, elsBySel, bodyEl };
}
function storageStub() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    clear: () => { m.clear(); },
  };
}

// ================================================================
// A. The real fx.js module — the keys and timing the hooks depend on
// ================================================================
console.log('--- A. fx.js module (keys + transition timing)');
const HOOK_KEYS = ['unopop', 'powerPlus2', 'powerPlus4', 'winpodium', 'coin',
  'levelup', 'frameupgrade', 'xpstar', 'spinwheel', 'dailygift', 'invite',
  'seasonbanner', 'divisionBronze', 'divisionSilver', 'divisionGold',
  'clanBolt', 'clanCrown', 'clanFlame', 'clanMoon', 'clanStar', 'clanSwords',
  'loading'];
{
  const { doc, bodyEl } = makeDoc();
  const ctxA = { console, document: doc, setTimeout, clearTimeout };
  vm.createContext(ctxA);
  vm.runInContext(fxJs, ctxA, { filename: 'fx.js' });
  const FX = ctxA.FX;
  check('fx.js attaches window.FX with the full API',
    !!FX && ['playFx', 'fxPlay', 'showLoading', 'hideLoading', 'playTransition',
      'paintFxIcons', 'init', 'fxFile', 'fxClass', 'fxImg'].every((f) => typeof FX[f] === 'function'));
  check('REGISTRY has 41 entries', FX && Object.keys(FX.REGISTRY).length === 41,
    FX ? Object.keys(FX.REGISTRY).length : 'no FX');
  check('FX-OFF: FX.FX_ENABLED is false (41 files = 39 APNGs + 2 PNGs, all kept on disk)',
    FX.FX_ENABLED === false, FX.FX_ENABLED);
  for (const k of HOOK_KEYS) {
    check(`hook key '${k}' exists in REGISTRY + EVENTS`,
      !!(FX.REGISTRY[k] && FX.EVENTS[k]), k);
  }
  check('TRANSITIONS has home-setup / setup-lobby / table-results',
    !!FX.TRANSITIONS['home-setup'] && !!FX.TRANSITIONS['setup-lobby'] && !!FX.TRANSITIONS['table-results']);
  check('TRANSITIONS timings are 450 / 500 / 900 ms',
    FX.TRANSITIONS['home-setup'].ms === 450 && FX.TRANSITIONS['setup-lobby'].ms === 500 &&
    FX.TRANSITIONS['table-results'].ms === 900);
  // FX-OFF: playFx appends NOTHING to any anchor, for any event.
  const unoAnchor = doc.querySelector('#uno-pop');
  check("FX-OFF: playFx('unopop') returns false and appends no layer to #uno-pop",
    FX.playFx('unopop') === false && unoAnchor.children.length === 0,
    unoAnchor.children.length);
  check("FX-OFF: playFx('powerPlus2') / playFx('powerPlus4') return false",
    FX.playFx('powerPlus2') === false && FX.playFx('powerPlus4') === false);
  check("FX-OFF: playFx('bogus') returns false (unknown event)",
    FX.playFx('bogus') === false);
  check('FX-OFF: fxPlay alias is a no-op too', FX.fxPlay('unopop') === false);
  check('FX-OFF: liveFxCount stays 0', FX.liveFxCount() === 0);
  // showLoading / hideLoading: showLoading is a no-op now (no layer,
  // and the .mm-spinner is NOT hidden — the ring stays the indicator);
  // hideLoading stays a safe true.
  const n0 = bodyEl.children.length;
  check('FX-OFF: showLoading() returns false and adds no layer',
    FX.showLoading() === false && bodyEl.children.length === n0);
  check('hideLoading() still returns true and changes nothing',
    FX.hideLoading() === true && bodyEl.children.length === n0);
  // F4 (dynamic, FX-OFF): showLoading must NOT hide the .mm-spinner
  // inside the container any more; hideLoading still restores it.
  {
    const spinEl = makeEl('spinner');
    const mmEl = makeEl('mm-searching');
    mmEl.querySelector = (sel) => (sel === '.mm-spinner' ? spinEl : makeEl('q'));
    check('F4 FX-OFF: showLoading(container) returns false and leaves the .mm-spinner visible',
      FX.showLoading(mmEl) === false && !spinEl.classList.contains('hidden'));
    check('F4 hideLoading() still restores the .mm-spinner',
      FX.hideLoading() === true && !spinEl.classList.contains('hidden'));
  }
  // playTransition FX-OFF: returns false, calls done SYNCHRONOUSLY
  // (no mid-flight wait), applies no class, and no class ever appears.
  let doneCalls = 0;
  const tr = FX.playTransition('home-setup', () => { doneCalls++; });
  check("FX-OFF: playTransition('home-setup') returns false with DOM", tr === false);
  check('FX-OFF: playTransition done IS called synchronously',
    doneCalls === 1, doneCalls);
  check('FX-OFF: playTransition applies no transition class',
    !bodyEl.classList.contains('fx-tr-home-setup') && !bodyEl.classList.contains('fx-tr-active'));
  await sleep(300);
  check('FX-OFF: done is called exactly once, no class appears late',
    doneCalls === 1 && !bodyEl.classList.contains('fx-tr-home-setup'), doneCalls);
  await sleep(300);
  check('FX-OFF: still no transition class at 100%',
    !bodyEl.classList.contains('fx-tr-home-setup') && !bodyEl.classList.contains('fx-tr-active'));
  check("playTransition('bogus') returns false", FX.playTransition('bogus') === false);
  // No DOM at all: done is called immediately and false is returned.
  const ctxNoDom = { console, setTimeout, clearTimeout };
  vm.createContext(ctxNoDom);
  vm.runInContext(fxJs, ctxNoDom, { filename: 'fx.js' });
  let noDomDone = 0;
  check('playTransition without DOM calls done immediately and returns false',
    ctxNoDom.FX.playTransition('home-setup', () => { noDomDone++; }) === false && noDomDone === 1);
  check('FX-OFF: init() returns false with a stub doc (nothing painted)',
    FX.init() === false);
}

// ================================================================
// B. Static hook-site checks — app.js / index.html / run-local.sh
// ================================================================
console.log('--- B. static hook sites');
const showViewBody = fnBody(appJs, 'showView');
const renderEndBody = fnBody(appJs, 'renderEnd');
const showUnoPopBody = fnBody(appJs, 'showUnoPop');
const doPlayBody = fnBody(appJs, 'doPlay');
const handleEventsBody = fnBody(appJs, 'handleEvents');
const showPotPopBody = fnBody(appJs, 'showPotPop');
const fxRoundEndBody = fnBody(appJs, 'fxRoundEnd');
const paintEndXpBody = fnBody(appJs, 'paintEndXp');
const refreshMatchLevelsBody = fnBody(appJs, 'refreshMatchLevels');
const refreshLevelFramesBody = fnBody(appJs, 'refreshLevelFrames');
const startQuickMatchBody = fnBody(appJs, 'startQuickMatch');
const startLiveSearchBody = fnBody(appJs, 'startLiveSearch');
const showNotFoundBody = fnBody(appJs, 'showNotFound');
const teardownLiveSearchBody = fnBody(appJs, 'teardownLiveSearch');
const openSpinBody = fnBody(appJs, 'openSpin');
const claimGiftBody = fnBody(appJs, 'claimGift');
const showInvitePopBody = fnBody(appJs, 'showInvitePop');
const loadDivisionBody = fnBody(appJs, 'loadDivision');
const openClanBody = fnBody(appJs, 'openClan');
const bootBody = iifeBody(appJs, 'boot');
for (const [n, b] of [['showView', showViewBody], ['renderEnd', renderEndBody],
  ['showUnoPop', showUnoPopBody], ['doPlay', doPlayBody],
  ['handleEvents', handleEventsBody], ['showPotPop', showPotPopBody],
  ['fxRoundEnd', fxRoundEndBody], ['paintEndXp', paintEndXpBody],
  ['refreshMatchLevels', refreshMatchLevelsBody],
  ['refreshLevelFrames', refreshLevelFramesBody],
  ['startQuickMatch', startQuickMatchBody], ['startLiveSearch', startLiveSearchBody],
  ['showNotFound', showNotFoundBody], ['teardownLiveSearch', teardownLiveSearchBody], ['openSpin', openSpinBody],
  ['claimGift', claimGiftBody], ['showInvitePop', showInvitePopBody],
  ['loadDivision', loadDivisionBody], ['openClan', openClanBody],
  ['boot', bootBody]]) {
  check(`function ${n} exists and its body extracts`, b != null && b.length > 10, b == null ? 'not found' : b.length);
}

// H1 — index.html wiring.
{
  const cssIdx = indexHtml.indexOf('<link rel="stylesheet" href="fx.css">');
  const lfCssIdx = indexHtml.indexOf('<link rel="stylesheet" href="level-frames.css">');
  const jsIdx = indexHtml.indexOf('<script src="fx.js"></script>');
  const lfJsIdx = indexHtml.indexOf('<script src="level-frames.js"></script>');
  const appJsIdx = indexHtml.indexOf('<script src="app.js"></script>');
  check('H1 index.html loads fx.css after level-frames.css (shop.css deleted v5.26.7)',
    cssIdx > 0 && lfCssIdx > 0 && cssIdx > lfCssIdx, { cssIdx, lfCssIdx });
  check('H1 index.html loads fx.js after level-frames.js and before app.js (shop.js deleted v5.26.7)',
    jsIdx > 0 && lfJsIdx > 0 && appJsIdx > 0 && jsIdx > lfJsIdx && jsIdx < appJsIdx,
    { jsIdx, lfJsIdx, appJsIdx });
  check('H1 index.html has no shop.css / shop.js includes (shop REMOVED v5.26.7)',
    !indexHtml.includes('shop.css') && !indexHtml.includes('shop.js'));
  check('H1 index.html has no duplicate fx.css / fx.js includes',
    indexHtml.split('fx.css').length - 1 === 1 && indexHtml.split('fx.js').length - 1 === 1);
}

// H2 — boot calls FX.init() first, guarded.
{
  const calls = findCalls(bootBody, 'init');
  check('H2 boot calls window.FX.init() guarded',
    calls.some((i) => isGuarded(bootBody, i)), calls.length);
  check('H2 boot FX.init() runs before the session read',
    calls.length > 0 && bootBody.indexOf('localStorage.getItem') > 0 &&
    bootBody.indexOf('window.FX.init') < bootBody.indexOf('localStorage.getItem'),
    calls.length);
}

// H3 — showView transitions + prevView tracker.
check("H3 showView plays 'home-setup' when prevView is home and name is setup",
  showViewBody && guardedCall(showViewBody, 'playTransition', 'home-setup') &&
  /prevView\s*===\s*'home'\s*&&\s*name\s*===\s*'setup'/.test(showViewBody));
check("H3 showView plays 'setup-lobby' when prevView is setup and name is lobby",
  showViewBody && guardedCall(showViewBody, 'playTransition', 'setup-lobby') &&
  /prevView\s*===\s*'setup'\s*&&\s*name\s*===\s*'lobby'/.test(showViewBody));
check('H3 showView tracks prevView (declared + assigned)',
  /let\s+prevView\s*=/.test(appJs) && showViewBody && showViewBody.includes('prevView = name'));

// H4 — renderEnd opens with the table→results transition.
check("H4 renderEnd first statement plays 'table-results' (guarded, before syncUnoCountdown)",
  renderEndBody && guardedCall(renderEndBody, 'playTransition', 'table-results') &&
  renderEndBody.indexOf("playTransition('table-results')") <
  renderEndBody.indexOf('syncUnoCountdown'));

// H5 — showUnoPop.
{
  const calls = findCalls(showUnoPopBody, 'playFx', 'unopop');
  check("H5 showUnoPop plays 'unopop' guarded, after the pop is shown",
    calls.some((i) => isGuarded(showUnoPopBody, i)) &&
    showUnoPopBody.indexOf("playFx('unopop'") >
    showUnoPopBody.indexOf("pop.classList.add('show')"));
  check("H5/F5 showUnoPop plays 'unopop' at size 120 (no double UNO! word)",
    /playFx\('unopop',\s*\{\s*size:\s*120\s*\}\)/.test(showUnoPopBody));
}

// H6 — power cards: handleEvents 'played', NEVER doPlay.
check('H6 doPlay contains NO window.FX call (it fires for every card)',
  doPlayBody && !/window\.FX/.test(doPlayBody), doPlayBody);
{
  const played = handleEventsBody ? caseBlock(handleEventsBody, 'played') : null;
  check("H6 handleEvents 'played' case exists", played != null && played.length > 10);
  check("H6 'played' plays 'powerPlus2' guarded for kind draw2",
    played && guardedCall(played, 'playFx', 'powerPlus2') &&
    played.includes("kind === 'draw2'"));
  check("H6 'played' plays 'powerPlus4' guarded for kind wild4",
    played && guardedCall(played, 'playFx', 'powerPlus4') &&
    played.includes("kind === 'wild4'"));
  check("H6 every powerPlus call in 'played' is preceded by a kind check (never unconditional)",
    played && [...played.matchAll(/playFx\('powerPlus[24]'(?:\s*,[^)]*)?\)/g)].length > 0 &&
    [...played.matchAll(/playFx\('powerPlus[24]'(?:\s*,[^)]*)?\)/g)].every((m) =>
      /kind\s*===\s*'(draw2|wild4)'/.test(played.slice(Math.max(0, m.index - 140), m.index))));
  check("H6/F3 'played' powerPlus calls play at size 110 (discard glyph must peek out)",
    played && /playFx\('powerPlus2',\s*\{\s*size:\s*110\s*\}\)/.test(played) &&
    /playFx\('powerPlus4',\s*\{\s*size:\s*110\s*\}\)/.test(played));
}

// H7 — showPotPop coin.
{
  const calls = findCalls(showPotPopBody, 'playFx', 'coin');
  check("H7 showPotPop plays 'coin' guarded, after the pop is unhidden",
    calls.some((i) => isGuarded(showPotPopBody, i)) &&
    showPotPopBody.indexOf("playFx('coin')") >
    showPotPopBody.indexOf("pop.classList.remove('hidden')"));
}

// H8 — fxRoundEnd win only.
{
  const winBlock = fxRoundEndBody ? fxRoundEndBody.slice(
    fxRoundEndBody.indexOf('if (iWon || teamWon)')) : null;
  check("H8 fxRoundEnd plays 'winpodium' + 'coin' guarded, only when iWon || teamWon",
    winBlock && guardedCall(winBlock, 'playFx', 'winpodium') &&
    guardedCall(winBlock, 'playFx', 'coin'));
  check("H8/F1 fxRoundEnd coin plays into '#end-modal' (#pot-pop is hidden at round end)",
    winBlock && /playFx\('coin',\s*\{\s*container:\s*'#end-modal'\s*\}\)/.test(winBlock));
  check('H8 fxRoundEnd plays no win FX outside the win branch',
    fxRoundEndBody && findCalls(fxRoundEndBody, 'playFx', 'winpodium').length === 1 &&
    findCalls(fxRoundEndBody, 'playFx', 'coin').length === 1);
}

// H9 — paintEndXp xpstar, tier-APNG block untouched.
{
  const calls = findCalls(paintEndXpBody, 'playFx', 'xpstar');
  const unhide = paintEndXpBody ? paintEndXpBody.indexOf("box.classList.remove('hidden')") : -1;
  const fresh = paintEndXpBody ? paintEndXpBody.indexOf('if (fresh && gained > 0)') : -1;
  check("H9 paintEndXp plays 'xpstar' guarded inside (fresh && gained > 0), after the box unhides",
    calls.some((i) => isGuarded(paintEndXpBody, i)) &&
    calls.some((i) => i > fresh && i > unhide), calls.length);
  check("H9/F2 paintEndXp xpstar plays into '#end-xp' (the star belongs on the XP box)",
    paintEndXpBody && /playFx\('xpstar',\s*\{\s*container:\s*'#end-xp'\s*\}\)/.test(paintEndXpBody));
  check('H9 v5.20 tier-APNG block intact (frameApng + end-frame-apng img)',
    paintEndXpBody && paintEndXpBody.includes('frameApng') &&
    paintEndXpBody.includes('end-frame-apng'));
  check('H9 no FX call sits between the frameApng assignment and box.innerHTML',
    paintEndXpBody &&
    !/window\.FX/.test(paintEndXpBody.slice(
      paintEndXpBody.indexOf('frameApng'),
      paintEndXpBody.indexOf('box.innerHTML'))));
  check('H9 every FX call in paintEndXp is after the box unhide (xpstar never replaces the APNG)',
    paintEndXpBody &&
    [...paintEndXpBody.matchAll(/window\.FX\./g)].every((m) => m.index > unhide));
}

// H10 — refreshMatchLevels level-up with before/after comparison.
check('H10 refreshMatchLevels snapshots levels before invalidating',
  refreshMatchLevelsBody && /new\s+Map\s*\(/.test(refreshMatchLevelsBody) &&
  refreshMatchLevelsBody.includes('levelForPlayerId'));
check('H10 refreshMatchLevels plays levelup + frameupgrade only on a real increase',
  refreshMatchLevelsBody && guardedCall(refreshMatchLevelsBody, 'playFx', 'levelup') &&
  guardedCall(refreshMatchLevelsBody, 'playFx', 'frameupgrade') &&
  />\s*oldLvl/.test(refreshMatchLevelsBody));
check('H10 refreshMatchLevels plays the pair at most once per refresh (break)',
  refreshMatchLevelsBody && refreshMatchLevelsBody.includes('break;'));
check('H10 refreshLevelFrames plays NO levelup/frameupgrade FX (not bare there)',
  refreshLevelFramesBody && !/playFx|fxPlay/.test(refreshLevelFramesBody) &&
  !/'levelup'/.test(refreshLevelFramesBody) && !/'frameupgrade'/.test(refreshLevelFramesBody));

// H11 — live-search loading. (The drift report labels this
// "startQuickMatch", but the mm-searching lines live in startLiveSearch
// — startQuickMatch only validates the stake and delegates to it.)
{
  const show = findCalls(startLiveSearchBody, 'showLoading');
  check('H11 startLiveSearch shows loading guarded after mm-searching unhides',
    show.some((i) => isGuarded(startLiveSearchBody, i)) &&
    startLiveSearchBody.indexOf('showLoading') >
    startLiveSearchBody.indexOf("$('mm-searching').classList.remove('hidden')"));
  const hide1 = findCalls(showNotFoundBody, 'hideLoading');
  check('H11 showNotFound hides loading guarded after mm-searching hides',
    hide1.some((i) => isGuarded(showNotFoundBody, i)) &&
    showNotFoundBody.indexOf('hideLoading') >
    showNotFoundBody.indexOf("$('mm-searching').classList.add('hidden')"));
  check('H11 teardownLiveSearch hides loading guarded',
    findCalls(teardownLiveSearchBody, 'hideLoading').some((i) => isGuarded(teardownLiveSearchBody, i)));
  // F4 — the FX card-fan would cover the game's own ring spinner
  // (two spinners, one invisible): showLoading hides .mm-spinner
  // inside the container, hideLoading restores it. Pinned in fx.js
  // so the show/hide pairing can never drift apart.
  const showLoadingBody = fnBody(fxJs, 'showLoading');
  const hideLoadingBody = fnBody(fxJs, 'hideLoading');
  check('H11/F4 FX-OFF: fx.js showLoading returns false early, before any .mm-spinner hiding (hide code retained below the guard for re-enable)',
    showLoadingBody && showLoadingBody.includes('if (!FX_ENABLED) return false;') &&
    showLoadingBody.indexOf('if (!FX_ENABLED) return false;') <
    showLoadingBody.indexOf("classList.add('hidden')"));
  check('H11/F4 fx.js hideLoading restores the .mm-spinner',
    hideLoadingBody && hideLoadingBody.includes("classList.remove('hidden')"));
}

// H12 — openSpin.
{
  const calls = findCalls(openSpinBody, 'playFx', 'spinwheel');
  check("H12 openSpin plays 'spinwheel' guarded, after the modal shows",
    calls.some((i) => isGuarded(openSpinBody, i)) &&
    openSpinBody.indexOf("playFx('spinwheel')") >
    openSpinBody.indexOf("$('spin-modal').classList.remove('hidden')"));
}

// H13 — claimGift.
{
  const calls = findCalls(claimGiftBody, 'playFx', 'dailygift');
  check("H13 claimGift plays 'dailygift' guarded, inside (res.ok && res.data), after setCoins",
    calls.some((i) => isGuarded(claimGiftBody, i)) &&
    claimGiftBody.indexOf("playFx('dailygift')") >
    claimGiftBody.indexOf('setCoins(res.data.coins)'));
}

// H14 — showInvitePop.
{
  const calls = findCalls(showInvitePopBody, 'playFx', 'invite');
  check("H14 showInvitePop plays 'invite' guarded, after the pop shows",
    calls.some((i) => isGuarded(showInvitePopBody, i)) &&
    showInvitePopBody.indexOf("playFx('invite')") >
    showInvitePopBody.indexOf("$('invite-pop').classList.remove('hidden')"));
}

// H15 — loadDivision.
{
  const calls = findCalls(loadDivisionBody, 'playFx', 'seasonbanner');
  check("H15 loadDivision plays 'seasonbanner' guarded, after the badge is painted",
    calls.some((i) => isGuarded(loadDivisionBody, i)) &&
    loadDivisionBody.indexOf("playFx('seasonbanner')") >
    loadDivisionBody.indexOf("classList.toggle('badge-rating'"));
  check('H15 loadDivision maps the division to a badge key (Gold 1 / Silver 2 / Bronze else)',
    loadDivisionBody && loadDivisionBody.includes("'divisionGold'") &&
    loadDivisionBody.includes("'divisionSilver'") &&
    loadDivisionBody.includes("'divisionBronze'"));
}

// H16 — openClan.
{
  const m = openClanBody && openClanBody.match(
    /window\.FX\.playFx\('(clanBolt|clanCrown|clanFlame|clanMoon|clanStar|clanSwords)'\)/);
  check('H16 openClan plays a clan-emblem FX key guarded, after the modal shows',
    !!m && guardedCall(openClanBody, 'playFx', m[1]) &&
    openClanBody.indexOf("playFx('" + m[1] + "')") >
    openClanBody.indexOf("$('clan-modal').classList.remove('hidden')"),
    m ? m[1] : 'no clan key');
}

// F — phone-size fixes, fx.css half (F2/F3/F6).
// The app.js halves live in H5/H6/H8/H9 above; these pin the CSS.
console.log('--- F. phone-size fixes (fx.css)');
check('F2 fx.css positions #end-xp relative so the xpstar layer anchors to the XP box',
  /#end-xp\s*\{\s*position:\s*relative;?\s*\}/.test(fxCss));
check('F2 fx.css makes the layer inside #end-xp absolute (not viewport-fixed)',
  /#end-xp\s+\.fx-layer\s*\{\s*position:\s*absolute;?\s*\}/.test(fxCss));
check('F3 fx.css shifts the +2/+4 layer up to top 37% (discard glyph peeks out)',
  /\.fx-ev-powerPlus2\s*,\s*\.fx-ev-powerPlus4\s*\{\s*top:\s*37%;?\s*\}/.test(fxCss));
check('F6 fx.css positions .end-podium relative so the podium layer anchors to the podium',
  /\.end-podium\s*\{\s*position:\s*relative;?\s*\}/.test(fxCss));
check('F fx.css adds NO #table rule (the felt is never touched)',
  !/#table/.test(fxCss));

// F7 (v5.26.3 FX-size fix): the size the call site requests must reach
// the rendered box. Before, fxImg()'s width/height attributes were
// presentational hints and fx.css overrode them with width:auto, so
// every effect rendered at its 256px intrinsic size (old caps never
// bound on a phone). The rendered-size assertions live in test/fx.js;
// these pin the mechanism so it cannot drift apart again.
{
  const imgRule = fxCss.match(/\.fx-layer\s+\.fx-img\s*\{[^}]*\}/);
  check('F7 FX-OFF: fx.js playFx is guarded first, --fx-size pinning retained below the guard (re-enable restores it)',
    fxJs.includes('if (!FX_ENABLED) return false;') &&
    fxJs.includes("setProperty('--fx-size'") && fxJs.includes("size + 'px'"));
  check('F7 fx.css sizes .fx-layer .fx-img from var(--fx-size, 160px)',
    !!imgRule && imgRule[0].includes('width: var(--fx-size, 160px)') &&
    imgRule[0].includes('height: var(--fx-size, 160px)'), imgRule && imgRule[0]);
  check('F7 fx.css .fx-layer .fx-img has no width:auto / height:auto',
    !!imgRule && !/width:\s*auto/.test(imgRule[0]) && !/height:\s*auto/.test(imgRule[0]));
  check('F7 fx.css caps are 52vw/34vh (old 78vw/60vh never bound at 256px)',
    !!imgRule && imgRule[0].includes('max-width: 52vw') && imgRule[0].includes('max-height: 34vh') &&
    !imgRule[0].includes('78vw') && !imgRule[0].includes('60vh'));
}

// H17 — general rules.
// G1: every FX call in app.js is guarded; no bare FX.<method>( anywhere.
{
  const methods = ['playFx', 'fxPlay', 'showLoading', 'hideLoading', 'playTransition', 'paintFxIcons', 'init'];
  const all = [];
  for (const m of methods) {
    const re = new RegExp('window\\.FX\\.' + m + '\\s*\\(', 'g');
    let mm;
    while ((mm = re.exec(appJs)) !== null) all.push({ method: m, index: mm.index });
  }
  const unguarded = all.filter((c) => !isGuarded(appJs, c.index));
  check(`G1 every window.FX call in app.js is guarded (${all.length} calls)`,
    all.length > 0 && unguarded.length === 0,
    { total: all.length, unguarded: unguarded.map((u) => u.method + '@' + u.index) });
  const bareLines = appJs.split('\n').filter((l) => !l.trim().startsWith('//'));
  const bare = bareLines.join('\n').match(/(?<![\w$.])FX\.(playFx|fxPlay|showLoading|hideLoading|playTransition|paintFxIcons|init)\s*\(/g);
  check('G1 no bare FX.<method>( call (without window.) anywhere in app.js',
    !bare, bare);
}
// G2: playTransition never gates the view switch.
check('G2 showView passes no callback to playTransition (fire-and-forget)',
  showViewBody && !/playTransition\([^,]+,\s*(function|async|\(|[^)]*=>)/.test(showViewBody));
check('G2 showView still switches views unconditionally (ALL_VIEWS loop present)',
  showViewBody && showViewBody.includes('for (const v of ALL_VIEWS)'));
// G3: paintFxIcons is re-run after a dynamic render.
check('G3 at least one guarded window.FX.paintFxIcons call exists in app.js (dynamic re-render)',
  findCalls(appJs, 'paintFxIcons').some((i) => isGuarded(appJs, i)),
  findCalls(appJs, 'paintFxIcons').length);
// G4: run-local.sh wires the FX suites after shop.js.
{
  const shopLine = runLocal.indexOf('node test/shop.js || fail=1');
  const fxLine = runLocal.indexOf('node test/fx.js || fail=1');
  const hooksLine = runLocal.indexOf('node test/fx-hooks.js || fail=1');
  check('G4 run-local.sh runs test/fx.js after test/shop.js',
    shopLine >= 0 && fxLine > shopLine, { shopLine, fxLine });
  check('G4 run-local.sh runs test/fx-hooks.js after test/fx.js',
    fxLine >= 0 && hooksLine > fxLine, { fxLine, hooksLine });
}
// G5: release stamps — meta build matches CLIENT_BUILD; sw cache versioned.
{
  const meta = indexHtml.match(/<meta name="uno-build" content="([^"]+)">/);
  const build = appJs.match(/const CLIENT_BUILD = '([^']+)';/);
  const cache = swJs.match(/const CACHE = '(uno-adda-v\d+)'/);
  check('G5 index.html carries a <meta name="uno-build"> stamp',
    !!meta && !!meta[1], meta && meta[1]);
  check('G5 meta build equals CLIENT_BUILD in app.js (else the handshake reload-loops)',
    !!meta && !!build && meta[1] === build[1],
    { meta: meta && meta[1], build: build && build[1] });
  check('G5 sw.js CACHE is a versioned uno-adda-v<N> stamp',
    !!cache && !!cache[1], cache && cache[1]);
}

// ================================================================
// C. Dynamic drives — app.js in a vm sandbox, recording window.FX
// ================================================================
console.log('--- C. dynamic drives (recording window.FX stub)');
const fxCalls = [];
function resetFx() { fxCalls.length = 0; }
function fxCount(method, key) {
  return fxCalls.filter((c) => c.method === method && (key === undefined || c.args[0] === key)).length;
}
function fxHas(method, key) { return fxCount(method, key) > 0; }

// Fetch route table (test-controlled): handlers return {status, ok, data}.
let authMeData = null;
let levelsServer = {};
let divisionMe = null;
const routes = {
  '/api/auth/me': () => ({ status: 200, ok: true, data: authMeData }),
  '/api/levels': (_p, opts) => {
    const body = JSON.parse(opts.body || '{}');
    const levels = {};
    for (const id of body.playerIds || []) {
      if (levelsServer[id] !== undefined) levels[id] = levelsServer[id];
    }
    return { status: 200, ok: true, data: { levels } };
  },
  '/api/spin': () => ({ status: 200, ok: true, data: { spunToday: false, prize: 0 } }),
  '/api/wallet/gift': () => ({ status: 200, ok: true, data: { coins: 1200000 } }),
  '/api/division/me': () => ({ status: 200, ok: true, data: { me: divisionMe } }),
  '/api/clans': () => ({ status: 200, ok: true, data: { top: [], mine: null } }),
  '/api/clans/mine': () => ({ status: 200, ok: true, data: { clan: null } }),
  '/api/settings': () => ({ status: 200, ok: true, data: { announcement: '', maintenance: false } }),
  '/api/friends': () => ({ status: 200, ok: true, data: { friends: [] } }),
};

const appDoc = makeDoc();
const appIntervals = [];
const appCtx = {
  console,
  window: null, // self-ref set below
  document: appDoc.doc,
  localStorage: storageStub(),
  sessionStorage: storageStub(),
  location: { protocol: 'https:', host: 'example.test', reload() {} },
  navigator: { userAgent: 'node-test', onLine: true },
  history: { pushState() {}, replaceState() {}, back() {} },
  fetch: async (path, opts) => {
    const h = routes[path];
    const r = h ? h(path, opts || {}) : { status: 404, ok: false, data: null };
    return { status: r.status, ok: r.ok, json: async () => r.data };
  },
  WebSocket: class { constructor() { this.readyState = 0; } send() {} close() {} },
  setTimeout, clearTimeout,
  setInterval: (fn, ms, ...a) => { const id = setInterval(fn, ms, ...a); appIntervals.push(id); return id; },
  clearInterval,
  addEventListener() {},
  removeEventListener() {},
};
appCtx.window = appCtx;
appCtx.globalThis = appCtx;
// Recording stub — replaces the real FX module. Every method records
// and returns true; playTransition deliberately does NOT call `done`
// (the app must never wait on it — fire-and-forget).
appCtx.window.FX = {
  playFx: (ev, opts) => { fxCalls.push({ method: 'playFx', args: [ev, opts] }); return true; },
  fxPlay: (ev, opts) => { fxCalls.push({ method: 'fxPlay', args: [ev, opts] }); return true; },
  showLoading: (c) => { fxCalls.push({ method: 'showLoading', args: [c] }); return true; },
  hideLoading: () => { fxCalls.push({ method: 'hideLoading', args: [] }); return true; },
  playTransition: (name, done) => { fxCalls.push({ method: 'playTransition', args: [name] }); return true; },
  paintFxIcons: (root) => { fxCalls.push({ method: 'paintFxIcons', args: [root] }); return true; },
  init: () => { fxCalls.push({ method: 'init', args: [] }); return true; },
};
vm.createContext(appCtx);
let appLoaded = false;
let appLoadError = null;
try {
  // Level frames first: paintEndXp's tier-APNG block needs the real
  // LevelFrames module to render the celebration image.
  vm.runInContext(lfJs, appCtx, { filename: 'level-frames.js' });
  vm.runInContext(appJs, appCtx, { filename: 'app.js' });
  appLoaded = true;
} catch (e) {
  appLoadError = e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e);
}
check('C app.js loads in the vm sandbox (stub DOM/fetch, recording FX)',
  appLoaded, appLoadError);
check('C window.__unoHub is exposed (test seam present)',
  appLoaded && !!appCtx.window.__unoHub);
function drive(code) {
  return vm.runInContext(code, appCtx, { filename: 'fx-hooks-drive.js' });
}
const endXpEl = () => appDoc.elsById.get('end-xp');
const viewEl = (v) => appDoc.elsById.get('view-' + v);

// Drive data, attached to the vm global BEFORE the drives run.
const makeEvMsg = (kind, roundNo) => ({
  events: [{ type: 'played', card: { id: 'c1', color: 'red', kind, value: kind === 'number' ? 5 : 0 }, seatId: 's1' }],
  room: { roundNo },
  game: { topCard: { id: 't' + roundNo } },
  seats: [{ id: 's1', name: 'A' }],
  you: { seatId: 's1' },
});
appCtx.__evDraw2 = makeEvMsg('draw2', 11);
appCtx.__evWild4 = makeEvMsg('wild4', 12);
appCtx.__evNumber = makeEvMsg('number', 13);
appCtx.__potMsg = {
  room: { bet: 100000, code: 'T6', roundNo: 6, mode: 'classic' },
  seats: [
    { id: 's1', name: 'A', playerId: 101, photo: null, avatar: 0 },
    { id: 's2', name: 'B', playerId: 102, photo: null, avatar: 1 },
  ],
};
appCtx.__roundMsg = {
  room: { code: 'T4', roundNo: 4 },
  seats: [
    { id: 's1', isYou: true, team: null, name: 'A' },
    { id: 's2', isYou: false, team: null, name: 'B' },
  ],
};
appCtx.__roundMsgLoss = {
  room: { code: 'T5', roundNo: 5 },
  seats: [
    { id: 's1', isYou: true, team: null, name: 'A' },
    { id: 's2', isYou: false, team: null, name: 'B' },
  ],
};
appCtx.__xpMsg = { seats: [{ playerId: 1001 }] };

if (appLoaded) {
  // C1 — boot called FX.init() at load (first statement of boot).
  check("C1 boot called FX.init() exactly once at load",
    fxCount('init') === 1, fxCalls.filter((c) => c.method === 'init').length);

  // C2 — showView transitions, fire-and-forget.
  resetFx();
  drive("if (typeof prevView !== 'undefined') prevView = 'home'; showView('setup');");
  check("C2 showView('setup') from home records playTransition('home-setup') once",
    fxCount('playTransition', 'home-setup') === 1, fxCalls);
  check('C2 the view switch happens synchronously (not gated on the transition)',
    appCtx.document.body.dataset.view === 'setup' && viewEl('home').classList.contains('hidden'));
  resetFx();
  drive("if (typeof prevView !== 'undefined') prevView = 'setup'; showView('lobby');");
  check("C2 showView('lobby') from setup records playTransition('setup-lobby') once",
    fxCount('playTransition', 'setup-lobby') === 1, fxCalls);
  resetFx();
  drive("if (typeof prevView !== 'undefined') prevView = 'lobby'; showView('home');");
  check('C2 showView with an unmapped pair records no transition',
    fxCount('playTransition') === 0, fxCalls);

  // C3 — renderEnd opens with table-results (first recorded call).
  resetFx();
  appCtx.__endMsg = {
    lastRound: { winnerSeatId: 's1', winner2SeatId: null, draw: false, teamPoints: 0, breakdown: { s1: 12, s2: 30 } },
    seats: [
      { id: 's1', name: 'A', isYou: true, team: null, playerId: 1001, wins: 3, score: 100 },
      { id: 's2', name: 'B', isYou: false, team: null, playerId: 102, wins: 1, score: 40 },
    ],
    room: { code: 'T3', roundNo: 3, quick: true, liveKind: 'quick' },
    matchWinnerSeatId: 's1',
    winEmote: null,
    game: null,
    you: { seatId: 's1' },
    rematch: null,
    stats: {},
    roundStats: {},
  };
  let renderEndErr = null;
  try { drive('renderEnd(__endMsg)'); } catch (e) { renderEndErr = String(e && e.message || e); }
  // renderEnd is driven with the message injected into the context.
  check("C3 renderEnd records playTransition('table-results') as its FIRST FX call",
    fxCalls.length > 0 && fxCalls[0].method === 'playTransition' && fxCalls[0].args[0] === 'table-results',
    { first: fxCalls[0] || null, err: renderEndErr });

  // C4 — showUnoPop.
  resetFx();
  drive("showUnoPop('Tanvir');");
  check("C4 showUnoPop records playFx('unopop') once",
    fxCount('playFx', 'unopop') === 1, fxCalls);

  // C5 — handleEvents 'played': power FX by card kind only.
  // (__evDraw2 / __evWild4 / __evNumber were attached to the vm global
  // before the drives — see the drive-data block above.)
  resetFx();
  drive('lastEventKey = ""; handleEvents(__evDraw2);');
  check("C5 'played' draw2 records playFx('powerPlus2') once, no powerPlus4",
    fxCount('playFx', 'powerPlus2') === 1 && fxCount('playFx', 'powerPlus4') === 0, fxCalls);
  resetFx();
  drive('lastEventKey = ""; handleEvents(__evWild4);');
  check("C5 'played' wild4 records playFx('powerPlus4') once, no powerPlus2",
    fxCount('playFx', 'powerPlus4') === 1 && fxCount('playFx', 'powerPlus2') === 0, fxCalls);
  resetFx();
  drive('lastEventKey = ""; handleEvents(__evNumber);');
  check("C5 'played' number card records NO power FX",
    fxCount('playFx', 'powerPlus2') === 0 && fxCount('playFx', 'powerPlus4') === 0, fxCalls);

  // C6 — showPotPop coin.
  resetFx();
  drive('showPotPop(__potMsg);');
  check("C6 showPotPop records playFx('coin') once",
    fxCount('playFx', 'coin') === 1, fxCalls);

  // C7 — fxRoundEnd: win plays podium + coin; loss plays neither.
  resetFx();
  drive('fxEndKey = ""; fxRoundEnd(__roundMsg, __roundMsg.seats[0]);');
  check("C7 fxRoundEnd on my win records 'winpodium' + 'coin' once each",
    fxCount('playFx', 'winpodium') === 1 && fxCount('playFx', 'coin') === 1, fxCalls);
  resetFx();
  drive('fxEndKey = ""; fxRoundEnd(__roundMsgLoss, __roundMsgLoss.seats[1]);');
  check('C7 fxRoundEnd on a loss records no win FX',
    fxCount('playFx', 'winpodium') === 0 && fxCount('playFx', 'coin') === 0, fxCalls);

  // C8 — paintEndXp: xpstar on fresh gain, tier APNG still rendered.
  authMeData = {
    playerId: 1001, level: 6, coins: 1000, name: 'Muse Check',
    lastXpAt: Date.now(), lastXpGain: 50, xpForNext: 600, xpIntoLevel: 100,
  };
  resetFx();
  drive("account = { playerId: 1001, level: 5, coins: 1000, name: 'Muse Check' }; sessionToken = 'tok';");
  await drive('paintEndXp(__xpMsg);');
  await sleep(200);
  check("C8 paintEndXp with a fresh +50 XP gain records playFx('xpstar') once",
    fxCount('playFx', 'xpstar') === 1, fxCalls);
  check('C8 the v5.20 tier APNG still renders in the results box (end-frame-apng img)',
    !!endXpEl() && endXpEl().innerHTML.includes('end-frame-apng') &&
    endXpEl().innerHTML.includes('lvl05_transparent.apng'),
    endXpEl() ? endXpEl().innerHTML.slice(0, 200) : 'no end-xp el');
  // No gain → no xpstar.
  authMeData = {
    playerId: 1001, level: 6, coins: 1000, name: 'Muse Check',
    lastXpAt: Date.now(), lastXpGain: 0, xpForNext: 600, xpIntoLevel: 100,
  };
  resetFx();
  await drive('paintEndXp(__xpMsg);');
  await sleep(200);
  check('C8 paintEndXp with no XP gain records no xpstar',
    fxCount('playFx', 'xpstar') === 0, fxCalls);

  // C9 — refreshMatchLevels: level-up plays once; no change plays none.
  levelsServer = { 101: 2, 102: 3 };
  resetFx();
  drive('levelCache.set(101, 1); levelCache.set(102, 3);');
  await drive('refreshMatchLevels([101, 102]);');
  check("C9 refreshMatchLevels on a real level-up (101: 1→2) records 'levelup' once",
    fxCount('playFx', 'levelup') === 1, fxCalls);
  check("C9 refreshMatchLevels on a real level-up records 'frameupgrade' once",
    fxCount('playFx', 'frameupgrade') === 1, fxCalls);
  resetFx();
  await drive('refreshMatchLevels([101, 102]);');
  check('C9 refreshMatchLevels with no level change records no level FX',
    fxCount('playFx', 'levelup') === 0 && fxCount('playFx', 'frameupgrade') === 0, fxCalls);
  levelsServer = { 999: 5 };
  resetFx();
  await drive('refreshMatchLevels([999]);');
  check('C9 refreshMatchLevels for a previously-unknown player records no level FX',
    fxCount('playFx', 'levelup') === 0 && fxCount('playFx', 'frameupgrade') === 0, fxCalls);

  // C10 — openSpin.
  resetFx();
  await drive('openSpin();');
  check("C10 openSpin records playFx('spinwheel') once",
    fxCount('playFx', 'spinwheel') === 1, fxCalls);

  // C11 — claimGift.
  resetFx();
  drive("wallet.lastGiftDate = '2000-01-01';");
  await drive('claimGift();');
  check("C11 claimGift records playFx('dailygift') once",
    fxCount('playFx', 'dailygift') === 1, fxCalls);

  // C12 — showInvitePop.
  resetFx();
  drive("showInvitePop({ fromPhoto: null, fromAvatar: 1, fromName: 'Rahul' }, 500000);");
  check("C12 showInvitePop records playFx('invite') once",
    fxCount('playFx', 'invite') === 1, fxCalls);

  // C13 — loadDivision badge keys.
  divisionMe = { division: 1, phase: 'rating', rating: 1500, rank: 3, seasonId: 1, seasonMsLeft: 86400000, target: 15, matchCap: 8 };
  resetFx();
  await drive('loadDivision();');
  check("C13 loadDivision (Div 1) records 'seasonbanner' + 'divisionGold'",
    fxHas('playFx', 'seasonbanner') && fxHas('playFx', 'divisionGold'), fxCalls);
  divisionMe = { division: 2, phase: 'rating', rating: 1350, rank: 12, seasonId: 1, seasonMsLeft: 86400000, target: 15, matchCap: 8 };
  resetFx();
  await drive('loadDivision();');
  check("C13 loadDivision (Div 2) records 'seasonbanner' + 'divisionSilver'",
    fxHas('playFx', 'seasonbanner') && fxHas('playFx', 'divisionSilver'), fxCalls);
  divisionMe = { division: 9, phase: 'points', rating: 0, rank: 0, seasonId: 1, seasonMsLeft: 86400000, target: 5, matchCap: 9 };
  resetFx();
  await drive('loadDivision();');
  check("C13 loadDivision (Div 9) records 'seasonbanner' + 'divisionBronze'",
    fxHas('playFx', 'seasonbanner') && fxHas('playFx', 'divisionBronze'), fxCalls);

  // C14 — openClan.
  resetFx();
  await drive('openClan();');
  check('C14 openClan records one clan-emblem FX key',
    ['clanBolt', 'clanCrown', 'clanFlame', 'clanMoon', 'clanStar', 'clanSwords']
      .some((k) => fxHas('playFx', k)), fxCalls);
}

// ------------------------------------------------------------ D. FX-OFF lite path (agent 52)
// applyFx routes to applyFxLite when FX is off; the lite path keeps
// only the intro gate + sounds/voice/vibrate + 3 cheap banner
// toggles, and captureRects is gated in onSnapshot (its only readers
// are the skipped flights). Static source checks — no live socket.
{
  const lite = fnBody(appJs, 'applyFxLite');
  const applyFxBody = fnBody(appJs, 'applyFx');
  const inner = fnBody(appJs, 'applyFxInner');
  const onSnap = fnBody(appJs, 'onSnapshot');
  const render = fnBody(appJs, 'renderGame');
  const intro = fnBody(appJs, 'runIntro');
  check('D/L1 applyFxLite exists and applyFx routes to it when FX_ENABLED is false',
    !!lite && !!applyFxBody &&
    /window\.FX && window\.FX\.FX_ENABLED === false/.test(applyFxBody) &&
    applyFxBody.includes('applyFxLite(msg)'));
  check('D/L1 applyFx still advances fxPrev after the lite path (change detection keeps working)',
    !!applyFxBody && applyFxBody.indexOf('applyFxLite(msg)') < applyFxBody.lastIndexOf('fxPrev = msg'));
  check('D/L1 applyFx still calls the full applyFxInner when FX is on (safe default, no window.FX)',
    !!applyFxBody && applyFxBody.includes('applyFxInner(msg)'));
  const banned = ['getBoundingClientRect', 'offsetWidth', 'innerHTML', 'querySelector',
    'fitGameScene', 'flyCard', 'markOpp', 'splashColor', 'paintAvatarEl',
    'paintLevelFrame', 'playFx', 'cardFx'];
  check('D/L2 applyFxLite contains NO geometry read / DOM rebuild / flight / duplicate-render call',
    !!lite && banned.every((t) => !lite.includes(t)), lite ? banned.filter((t) => lite.includes(t)).join(',') : 'no lite body');
  check('D/L3 carve-out 1: lite keeps the fresh-round intro gate (runIntro + roundProgressed + introState)',
    !!lite && lite.includes('runIntro(msg)') && lite.includes('roundProgressed(msg)') &&
    lite.includes('if (introState) return') && lite.includes('fxDealKey'));
  check('D/L4 carve-out 2: lite keeps play/draw/turn/join/leave sounds + turn announce + vibrate',
    !!lite && lite.includes("sfx('play')") && lite.includes("sfx('draw')") &&
    lite.includes("sfx('turn')") && lite.includes("sfx('join')") && lite.includes("sfx('leave')") &&
    lite.includes("announce(annL('turn')") && lite.includes('navigator.vibrate'));
  check('D/L5 lite keeps the 3 cheap banner toggles (turn-banner show/mine, view-game my-turn)',
    !!lite && lite.includes("classList.toggle('show'") && lite.includes("classList.toggle('mine'") &&
    lite.includes("classList.toggle('my-turn'"));
  check('D/L6 onSnapshot gates captureRects on FX_ENABLED === false (FX off → fxRects = null)',
    !!onSnap && /window\.FX && window\.FX\.FX_ENABLED === false/.test(onSnap) &&
    onSnap.includes('captureRects()'));
  check('D/L6 captureRects() has exactly one call site (the gated one in onSnapshot)',
    (appJs.split('captureRects()').length - 1) === 2); // definition + the gated call
  check('D/L7 fxRects is read only inside applyFxInner (flights) — never in lite or runIntro',
    !!inner && inner.includes('fxRects') && !!lite && !lite.includes('fxRects') &&
    !!intro && !intro.includes('fxRects'));
  // F8 (v5.26.9): renderGame fits via fitGameSceneForSnapshot —
  // the once-per-snapshot guard that delegates to fitGameScene.
  // The duplicate the lite path skips is still owned here first.
  check('D/L8 renderGame still owns the duplicates the lite path skips (fitGameScene first + avatar/level)',
    !!render && (render.includes('fitGameScene(') || render.includes('fitGameSceneForSnapshot(')) && render.includes('paintAvatarEl(') &&
    render.includes('paintLevelFrame('));
  // F8 (v5.26.9): applyFxInner fits via the same once-per-snapshot
  // guard (renderGame already fitted for this snapSeq, so the
  // guard dedupes the second fit — the fit itself is intact).
  check('D/L9 the full applyFxInner is intact for FX-on (fitGameScene + flyCard + markOpp + splashColor)',
    !!inner && (inner.includes('fitGameScene()') || inner.includes('fitGameSceneForSnapshot()')) && inner.includes('flyCard(') &&
    inner.includes('markOpp(') && inner.includes('splashColor('));
}

// ------------------------------------------------------------ summary
for (const id of appIntervals) { try { clearInterval(id); } catch { /* already gone */ } }
console.log(`fx-hooks: ${pass} passed, ${fail} failed` +
  (fail ? ' — ' + failures.join(' | ') : ''));
process.exit(fail ? 1 : 0);
