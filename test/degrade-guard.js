// UNO Adda — F8 batching + F10 auto-degrade test (v5.26.9, Wave 2).
//
// Plain `node test/degrade-guard.js` — NO wrangler, NO server, NO jsdom.
//   A. degrade-guard.js in a vm sandbox: defaults, ?degrade=N force,
//      heap / long-task / DOM thresholds (exact values), recovery
//      hysteresis, forced-mode freeze, no-heap fallback, APNG->SVG
//      swap, telemetry beacon, install idempotence.
//   B. level-frames.js in a vm sandbox: animated frame -> APNG when
//      healthy, -> SVG twin at degrade stage 2+.
//   C. Static wiring: index.html load order, app.js F8 block +
//      signature guards + install call, fx.js stage-3 guard, CSS
//      degraded rules in both stylesheets, no second stage mechanism.
//   D. queueSnapshot (extracted F8 block) in a vm sandbox: burst
//      coalescing to the latest state, roundEnd flush boundary,
//      hidden-tab + no-rAF synchronous fallbacks.
//   E. tobSig / discardSig (extracted) in a vm sandbox: identical
//      input -> identical signature; every rendered input that
//      changes -> a different signature.
//
// Exit code: 0 when every check passes, 1 on the FIRST failure.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(__dirname, '..');
const pub = path.join(repo, 'public');

let pass = 0;
function check(label, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS -', label);
  } else {
    console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : '');
    console.log(`degrade-guard: ${pass} passed, 1 failed — ${label}`);
    process.exit(1);
  }
}

const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const fxSrc = fs.readFileSync(path.join(pub, 'fx.js'), 'utf8');
const lfSrc = fs.readFileSync(path.join(pub, 'level-frames.js'), 'utf8');
const guardSrc = fs.readFileSync(path.join(pub, 'degrade-guard.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const styleCss = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
const lfCss = fs.readFileSync(path.join(pub, 'level-frames.css'), 'utf8');

// Extract a top-level `function NAME(...) {...}` from source by
// brace matching (the repo's crash-memory test extracts the Pollers
// registry the same way).
function extractFn(src, name) {
  const start = src.indexOf('function ' + name);
  if (start < 0) throw new Error('function ' + name + ' not found');
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces in ' + name);
}

// ================================================================
// A. degrade-guard.js in a vm sandbox
// ================================================================
console.log('--- A. degrade guard module');

function guardSandbox(opts) {
  opts = opts || {};
  const classes = new Set();
  const doc = {
    hidden: !!opts.hidden,
    images: opts.images || [],
    documentElement: {
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      },
    },
    getElementsByTagName: () => ({ length: opts.nodes || 0 }),
    querySelectorAll: opts.querySelectorAll || (() => []),
    _classes: classes,
  };
  const reports = [];
  const intervalCalls = [];
  const sb = {
    console,
    location: { search: opts.search || '' },
    document: doc,
    setInterval: (fn, ms) => { intervalCalls.push({ fn, ms }); return 1; },
    clearInterval: () => {},
    CrashTelemetry: { report: (kind, extra) => reports.push({ kind, extra }) },
    _reports: reports,
    _intervalCalls: intervalCalls,
    _doc: doc,
  };
  if (opts.heapMB != null) {
    sb.performance = {
      memory: {
        usedJSHeapSize: opts.heapMB * 1048576,
        totalJSHeapSize: opts.heapMB * 1048576 * 2,
        jsHeapSizeLimit: 2048 * 1048576,
      },
    };
  }
  if (opts.longtask) {
    let cb = null;
    sb.PerformanceObserver = class {
      constructor(c) { cb = c; }
      observe() {}
    };
    sb._fireLongtasks = (n) => {
      const entries = [];
      for (let i = 0; i < n; i++) entries.push({});
      cb({ getEntries: () => entries });
    };
  }
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(guardSrc, sb);
  sb._setHeapMB = (mb) => {
    if (!sb.performance) sb.performance = { memory: { usedJSHeapSize: 0, totalJSHeapSize: 0, jsHeapSizeLimit: 0 } };
    sb.performance.memory.usedJSHeapSize = mb * 1048576;
  };
  sb._setImages = (n) => { sb.document.images = new Array(n); };
  sb._setNodes = (n) => { sb.document.getElementsByTagName = () => ({ length: n }); };
  return sb;
}

// A1. Defaults: healthy, stage 0, hook defined.
{
  const sb = guardSandbox({ heapMB: 10 });
  check('defaults: stage 0, not degraded', sb.UnoDegrade._state.stage === 0 && sb.__unoDegraded === false && sb.__unoDegradeStage === 0);
  sb.UnoDegrade.install();
  check('install: idempotent, one 5s sampler', sb._intervalCalls.length === 1 && sb._intervalCalls[0].ms === 5000);
  sb.UnoDegrade.install();
  check('install twice: still one sampler', sb._intervalCalls.length === 1);
  check('install: baseline heap recorded', sb.UnoDegrade._state.baselineHeapMB === 10);
}

// A2. ?degrade=2 forces stage 2 at load and freezes auto changes.
{
  const sb = guardSandbox({ heapMB: 10, search: '?degrade=2' });
  check('?degrade=2: stage 2 at load', sb.__unoDegradeStage === 2 && sb.__unoDegraded === true);
  check('?degrade=2: cumulative html classes', sb._doc._classes.has('uno-degraded-1') && sb._doc._classes.has('uno-degraded-2') && !sb._doc._classes.has('uno-degraded-3'));
  sb.UnoDegrade.install();
  sb._setHeapMB(400); sb._setImages(999); sb._setNodes(99999);
  sb.UnoDegrade.evaluate(Date.now());
  check('forced stage ignores auto pressure', sb.__unoDegradeStage === 2);
  sb.UnoDegrade.force(0);
  check('force(0) holds healthy', sb.__unoDegradeStage === 0 && sb.__unoDegraded === false && !sb._doc._classes.has('uno-degraded-1'));
}

// A3. ?degrade=0 disables auto-degrade entirely.
{
  const sb = guardSandbox({ heapMB: 10, search: '?degrade=0' });
  sb.UnoDegrade.install();
  sb._setHeapMB(400);
  sb.UnoDegrade.evaluate(Date.now());
  check('?degrade=0: stays stage 0 under pressure', sb.__unoDegradeStage === 0);
}

// A4. Invalid ?degrade values are ignored.
{
  const sb = guardSandbox({ heapMB: 10, search: '?degrade=9' });
  check('?degrade=9 ignored', sb.__unoDegradeStage === 0 && sb.UnoDegrade._state.forced == null);
}

// A5. Heap growth escalates 1 -> 2 -> 3 at the exact thresholds
// (baseline 10 MB: growth 40 / 80 / 150).
{
  const sb = guardSandbox({ heapMB: 10 });
  sb.UnoDegrade.install();
  sb._setHeapMB(49); // growth 39 < 40
  sb.UnoDegrade.evaluate(Date.now());
  check('growth 39 MB: still stage 0', sb.__unoDegradeStage === 0);
  sb._setHeapMB(50); // growth 40
  sb.UnoDegrade.evaluate(Date.now());
  check('growth 40 MB: stage 1', sb.__unoDegradeStage === 1);
  sb._setHeapMB(90); // growth 80
  sb.UnoDegrade.evaluate(Date.now());
  check('growth 80 MB: stage 2', sb.__unoDegradeStage === 2);
  sb._setHeapMB(160); // growth 150
  sb.UnoDegrade.evaluate(Date.now());
  check('growth 150 MB: stage 3', sb.__unoDegradeStage === 3);
  check('stage 3 beacon sent', sb._reports.some((r) => r.kind === 'degrade-stage-3'));
}

// A6. Absolute heap escalates even with small growth
// (baseline 100 MB, used 125 MB: growth 25, heap >= 120).
{
  const sb = guardSandbox({ heapMB: 100 });
  sb.UnoDegrade.install();
  sb._setHeapMB(119);
  sb.UnoDegrade.evaluate(Date.now());
  check('heap 119 MB: still stage 0', sb.__unoDegradeStage === 0);
  sb._setHeapMB(120);
  sb.UnoDegrade.evaluate(Date.now());
  check('heap 120 MB: stage 1 (absolute)', sb.__unoDegradeStage === 1);
  sb._setHeapMB(300);
  sb.UnoDegrade.evaluate(Date.now());
  check('heap 300 MB: stage 3 (M6 peak)', sb.__unoDegradeStage === 3);
}

// A7. Long-task rate escalates: 8 / 20 / 40 per 60 s.
{
  const sb = guardSandbox({ heapMB: 10, longtask: true });
  sb.UnoDegrade.install();
  sb._fireLongtasks(7);
  sb.UnoDegrade.evaluate(Date.now());
  check('7 long tasks/60s: still stage 0', sb.__unoDegradeStage === 0);
  sb._fireLongtasks(1); // 8
  sb.UnoDegrade.evaluate(Date.now());
  check('8 long tasks/60s: stage 1', sb.__unoDegradeStage === 1);
  sb._fireLongtasks(12); // 20
  sb.UnoDegrade.evaluate(Date.now());
  check('20 long tasks/60s: stage 2', sb.__unoDegradeStage === 2);
  sb._fireLongtasks(20); // 40
  sb.UnoDegrade.evaluate(Date.now());
  check('40 long tasks/60s: stage 3', sb.__unoDegradeStage === 3);
}

// A8. DOM pressure escalates with no heap API at all.
{
  const sb = guardSandbox({}); // no performance.memory
  sb.UnoDegrade.install();
  sb._setImages(219);
  sb.UnoDegrade.evaluate(Date.now());
  check('219 imgs, no heap API: still stage 0', sb.__unoDegradeStage === 0);
  sb._setImages(220);
  sb.UnoDegrade.evaluate(Date.now());
  check('220 imgs: stage 1 (leak proxy)', sb.__unoDegradeStage === 1);
  sb._setImages(320);
  sb.UnoDegrade.evaluate(Date.now());
  check('320 imgs: stage 2', sb.__unoDegradeStage === 2);
  sb._setImages(450);
  sb.UnoDegrade.evaluate(Date.now());
  check('450 imgs: stage 3', sb.__unoDegradeStage === 3);
}

// A9. Recovery: step down one stage per 60 s of calm, never a jump.
{
  const sb = guardSandbox({ heapMB: 10 });
  sb.UnoDegrade.install();
  sb._setHeapMB(90); // growth 80 -> stage 2
  sb.UnoDegrade.evaluate(1000000);
  check('recovery setup: stage 2', sb.__unoDegradeStage === 2);
  sb._setHeapMB(12); // calm: growth 2, heap 12
  sb.UnoDegrade.evaluate(1000000);
  check('calm 0s: still stage 2', sb.__unoDegradeStage === 2);
  sb.UnoDegrade.evaluate(1030000); // +30 s
  check('calm 30s: still stage 2', sb.__unoDegradeStage === 2);
  sb.UnoDegrade.evaluate(1061000); // +61 s
  check('calm 61s: steps down to stage 1', sb.__unoDegradeStage === 1);
  check('step-down removes stage-2 class only', sb._doc._classes.has('uno-degraded-1') && !sb._doc._classes.has('uno-degraded-2'));
  sb.UnoDegrade.evaluate(1122000); // calm restarts after the step-down
  check('calm restarts after step-down: still stage 1', sb.__unoDegradeStage === 1);
  sb.UnoDegrade.evaluate(1183000); // +61 s more
  check('calm 61s more: back to stage 0', sb.__unoDegradeStage === 0 && sb.__unoDegraded === false);
}

// A10. auto() resumes monitoring after force(); force(3) holds.
{
  const sb = guardSandbox({ heapMB: 10 });
  sb.UnoDegrade.install();
  sb.UnoDegrade.force(3);
  check('force(3): stage 3 held', sb.__unoDegradeStage === 3);
  sb.UnoDegrade.auto();
  check('auto(): forced cleared', sb.UnoDegrade._state.forced == null);
  check('auto(): stage stays 3 until 60s calm (hysteresis)', sb.__unoDegradeStage === 3);
}

// A11. APNG -> SVG mapping covers frame tiers only.
{
  const sb = guardSandbox({ heapMB: 10 });
  const f = sb.UnoDegrade.apngToSvgSrc;
  check('lvl15 glow APNG -> SVG twin', f('/assets/fx/lvl15_glow_transparent.apng') === '/assets/frames/lvl15_glow.svg');
  check('lvl05 APNG -> SVG twin', f('/assets/fx/lvl05_transparent.apng') === '/assets/frames/lvl05.svg');
  check('non-frame APNG not swapped', f('/assets/fx/fx_levelup_transparent.apng') === null);
  check('PNG not swapped', f('/assets/frames/lvl05.png') === null);
  check('non-string not swapped', f(null) === null);
}

// A12. Live APNG swap on entering stage 2.
{
  const removed = [];
  const img1 = {
    src: '/assets/fx/lvl05_transparent.apng',
    getAttribute(n) { return this.src; },
    classList: { remove: (c) => removed.push(c) },
  };
  const img2 = {
    src: '/assets/fx/fx_levelup_transparent.apng',
    getAttribute(n) { return this.src; },
    classList: { remove: (c) => removed.push(c) },
  };
  const sb = guardSandbox({ heapMB: 10, querySelectorAll: () => [img1, img2] });
  sb.UnoDegrade.install();
  const n = sb.UnoDegrade.swapLiveFrameApngs();
  check('swap: only the frame APNG swapped', n === 1 && img1.src === '/assets/frames/lvl05.svg' && img2.src === '/assets/fx/fx_levelup_transparent.apng');
  check('swap: animated class removed', removed.includes('lvl-frame-animated'));
}

// A13. Guard never throws without a document.
{
  const sb = { console, location: { search: '' }, window: null };
  sb.window = sb;
  vm.createContext(sb);
  let threw = false;
  try {
    vm.runInContext(guardSrc, sb);
    sb.UnoDegrade.install();
    sb.UnoDegrade.evaluate(Date.now());
    sb.UnoDegrade.force(2);
  } catch (e) { threw = true; }
  check('no-document sandbox: no throw', !threw);
}

// ================================================================
// B. level-frames.js animated -> SVG at stage 2+
// ================================================================
console.log('--- B. level frames under degrade');
{
  const sb = { console };
  vm.createContext(sb);
  vm.runInContext(lfSrc, sb);
  const healthy = sb.LevelFrames.wrapAvatar('<div class="avatar"></div>', 15, 'md', { animated: true });
  const healthyStatic = sb.LevelFrames.wrapAvatar('<div class="avatar"></div>', 15, 'md', {}); // fix #4 thumb path — the degrade must not move it
  check('healthy: animated frame is the APNG', healthy.includes('_transparent.apng') && healthy.includes('lvl-frame-animated'));
  sb.__unoDegradeStage = 1;
  const s1 = sb.LevelFrames.wrapAvatar('<div class="avatar"></div>', 15, 'md', { animated: true });
  check('stage 1: animated frame still the APNG', s1.includes('_transparent.apng'));
  sb.__unoDegradeStage = 2;
  const s2 = sb.LevelFrames.wrapAvatar('<div class="avatar"></div>', 15, 'md', { animated: true });
  check('stage 2: animated frame is the SVG twin', s2.includes('/assets/frames/lvl15.svg') && !s2.includes('.apng'));
  check('stage 2: no animated class on the SVG', !s2.includes('lvl-frame-animated'));
  const s2g = sb.LevelFrames.wrapAvatar('<div class="avatar"></div>', 15, 'md', { animated: true, glow: true });
  check('stage 2: glow animated frame is the glow SVG', s2g.includes('/assets/frames/lvl15_glow.svg'));
  const s2static = sb.LevelFrames.wrapAvatar('<div class="avatar"></div>', 15, 'md', {});
  // fix #4 moved the static path from the 1024px master to the
  // display-size thumb — the degrade pin is that stage 2 does NOT
  // move it at all (same PNG bytes as healthy, never SVG/APNG).
  check('stage 2: static frame untouched (PNG)', s2static === healthyStatic && s2static.includes('.png') && !s2static.includes('.svg') && !s2static.includes('.apng'));
  const s2svg = sb.LevelFrames.wrapAvatar('<div class="avatar"></div>', 15, 'md', { svg: true });
  check('stage 2: svg seat frame untouched', s2svg.includes('/assets/frames/lvl15.svg'));
}

// ================================================================
// C. Static wiring checks
// ================================================================
console.log('--- C. static wiring');
{
  const gi = indexHtml.indexOf('degrade-guard.js');
  const ai = indexHtml.indexOf('<script src="app.js">');
  check('index.html loads degrade-guard.js before app.js', gi > 0 && ai > gi);
  check('app.js routes state through queueSnapshot', appJs.includes("if (msg.type === 'state') { snap = msg; queueSnapshot(msg); }"));
  check('app.js has the F8 block + roundEnd boundary', appJs.includes('function queueSnapshot(msg)') && appJs.includes('function isRoundEndSnap(m)') && appJs.includes('function flushPendingSnapshot()'));
  check('app.js coalesces via rAF, hidden-tab + no-rAF fallbacks', appJs.includes('requestAnimationFrame(() => {') && appJs.includes('document.hidden') && appJs.includes("typeof requestAnimationFrame !== 'function'"));
  check('app.js fits the scene once per snapshot', appJs.includes('function fitGameSceneForSnapshot(seatCountArg)') && appJs.includes('fitGameSceneForSnapshot(msg.seats.length)') && appJs.includes('fitGameSceneForSnapshot()') && !appJs.includes('fitGameScene();'));
  check('app.js installs the degrade guard at boot', appJs.includes('if (window.UnoDegrade) window.UnoDegrade.install();'));
  check('app.js turn-bar signature guard', appJs.includes('function tobSig(order, g)') && appJs.includes('lastTobSig'));
  check('app.js discard-pile signature guard', appJs.includes('function discardSig(g)') && appJs.includes('lastDiscardSig'));
  check('app.js saveSession signature guard', appJs.includes('lastSaveSig'));
  // fix #4 renamed the celebration var: the static thumb (frameStatic)
  // is the SVG twin at stage 2+ — same pin, current name.
  check('app.js level-up celebration uses SVG at stage 2+', appJs.includes('window.__unoDegradeStage >= 2') && appJs.includes('frameStatic') && appJs.includes('glowSvgForLevel(lvl)'));
  check('fx.js stage-3 APNG guard', fxSrc.includes('window.__unoDegradeStage >= 3'));
  check('level-frames.js stage-2 animated guard', lfSrc.includes('__unoDegradeStage >= 2'));
  check('style.css degraded rules (stages 1+3)', styleCss.includes('html.uno-degraded-1 #my-hand .card.playable::after') && styleCss.includes('html.uno-degraded-3 #draw-pile.hint-pulse::after') && styleCss.includes('html.uno-degraded-3 .modal-box'));
  check('level-frames.css degraded shine rules', lfCss.includes('html.uno-degraded-1 .lvl-frame-wrap::after'));
  check('no second stage mechanism (single __unoDegradeStage hook)', !/let\s+degradeStage|var\s+degradeStage|window\.__degraded\b/.test(appJs + fxSrc + lfSrc));
  check('no toast/popup in the guard', !guardSrc.includes('toast(') && !guardSrc.includes('alert('));
  check('guard never touches game rules (no send/room mutation)', !/send\(\s*\{/.test(guardSrc));
}

// ================================================================
// D. queueSnapshot behaviour (extracted F8 block)
// ================================================================
console.log('--- D. queueSnapshot behaviour');
{
  const begin = appJs.indexOf('// ---- F8 snapshot batching (v5.26.9, lag fix) — BEGIN');
  const end = appJs.indexOf('// ---- F8 snapshot batching — END');
  check('F8 block markers present', begin > 0 && end > begin);
  const block = appJs.slice(begin, end);

  function queueSandbox(opts) {
    opts = opts || {};
    const calls = [];
    let rafCb = null;
    let rafCancelled = false;
    const sb = {
      console,
      document: { hidden: !!opts.hidden },
      onSnapshot: (m) => calls.push(m),
      cancelAnimationFrame: () => { rafCancelled = true; rafCb = null; },
      _calls: calls,
      _flushRaf: () => { const cb = rafCb; rafCb = null; if (cb) cb(); },
      _rafPending: () => rafCb != null,
      _rafCancelled: () => rafCancelled,
    };
    if (opts.raf !== false) {
      sb.requestAnimationFrame = (cb) => { rafCb = cb; return 1; };
    }
    vm.createContext(sb);
    vm.runInContext(block, sb);
    return sb;
  }
  // D1. Burst of 3 playing states -> one render, with the latest.
  {
    const sb = queueSandbox();
    // (queue via the context so the block's lexical scope is used)
    vm.runInContext('queueSnapshot({room:{code:"ABCDEF",status:"playing",roundNo:1},game:{},seats:[],_id:1})', sb);
    vm.runInContext('queueSnapshot({room:{code:"ABCDEF",status:"playing",roundNo:1},game:{},seats:[],_id:2})', sb);
    vm.runInContext('queueSnapshot({room:{code:"ABCDEF",status:"playing",roundNo:1},game:{},seats:[],_id:3})', sb);
    check('burst: nothing rendered before the frame', sb._calls.length === 0 && sb._rafPending());
    sb._flushRaf();
    check('burst: exactly one render, with the latest state', sb._calls.length === 1 && sb._calls[0]._id === 3);
  }
  // D2. A roundEnd flushes the pending state, then renders itself.
  {
    const sb = queueSandbox();
    vm.runInContext('queueSnapshot({room:{code:"ABCDEF",status:"playing",roundNo:1},game:{},seats:[],_id:1})', sb);
    vm.runInContext('queueSnapshot({room:{code:"ABCDEF",status:"roundEnd",roundNo:1},game:{},seats:[]})', sb);
    check('roundEnd: pending + roundEnd both render synchronously, in order', sb._calls.length === 2 && sb._calls[0]._id === 1 && sb._calls[1].room.status === 'roundEnd' && !sb._rafPending());
  }
  // D3. A lone roundEnd renders immediately (never waits for rAF).
  {
    const sb = queueSandbox();
    vm.runInContext('queueSnapshot({room:{code:"ABCDEF",status:"roundEnd",roundNo:1},game:{},seats:[]})', sb);
    check('lone roundEnd: immediate', sb._calls.length === 1 && !sb._rafPending());
  }
  // D4. Hidden tab: synchronous (rAF never fires while hidden).
  {
    const sb = queueSandbox({ hidden: true });
    vm.runInContext('queueSnapshot({room:{code:"ABCDEF",status:"playing",roundNo:1},game:{},seats:[],_id:7})', sb);
    check('hidden tab: synchronous render', sb._calls.length === 1 && sb._calls[0]._id === 7 && !sb._rafPending());
  }
  // D5. No rAF (jsdom/tests): synchronous, exactly as before.
  {
    const sb = queueSandbox({ raf: false });
    vm.runInContext('queueSnapshot({room:{code:"ABCDEF",status:"playing",roundNo:1},game:{},seats:[],_id:8})', sb);
    check('no rAF: synchronous render', sb._calls.length === 1 && sb._calls[0]._id === 8);
  }
}

// ================================================================
// E. tobSig / discardSig behaviour (extracted)
// ================================================================
console.log('--- E. signature helpers');
{
  const tob = extractFn(appJs, 'tobSig');
  const dis = extractFn(appJs, 'discardSig');
  const levels = { 1001: 3, 1002: 15 };
  const sb = {
    console,
    levelForPlayerId: (id) => (levels[id] != null ? levels[id] : null),
    fpSettings: () => ({ colorblind: false }),
    viewSkin: 'classic',
    snap: { game: {} },
  };
  vm.createContext(sb);
  vm.runInContext(tob + '\n' + dis, sb);
  const order = (over) => {
    const base = [
      { id: 's1', name: 'A', level: 3, photo: null, avatar: 1, isCurrent: true },
      { id: 's2', name: 'B', level: null, playerId: 1002, photo: 'data:image/jpeg;base64,AAAABBBBCCCC', avatar: 2 },
      { id: 's3', name: 'C', level: 5, photo: null, avatar: 0 },
    ];
    return over ? base.map((s, i) => Object.assign({}, s, over[i] || {})) : base;
  };
  const g = { direction: 1, phase: 'playing', unoWindow: null };
  // One context, mutated between runs: ORDER/G live on the same
  // contextified global the extracted functions were eval'd in.
  sb.ORDER = order();
  sb.G = g;
  const sig1 = vm.runInContext('tobSig(ORDER, G)', sb);
  check('tobSig: deterministic', vm.runInContext('tobSig(ORDER, G)', sb) === sig1);
  sb.ORDER = order([{}, {}, { level: 6 }]);
  check('tobSig: level-up changes it', vm.runInContext('tobSig(ORDER, G)', sb) !== sig1);
  sb.ORDER = order([{}, { photo: 'data:image/jpeg;base64,XXXXYYYYZZZZ' }]);
  check('tobSig: photo change changes it', vm.runInContext('tobSig(ORDER, G)', sb) !== sig1);
  sb.ORDER = [order()[1], order()[0], order()[2]];
  check('tobSig: turn order change changes it', vm.runInContext('tobSig(ORDER, G)', sb) !== sig1);
  sb.ORDER = order();
  sb.G = { direction: 1, phase: 'playing', unoWindow: { seatId: 's2' } };
  check('tobSig: UNO window changes it', vm.runInContext('tobSig(ORDER, G)', sb) !== sig1);
  sb.G = { direction: -1, phase: 'playing', unoWindow: null };
  check('tobSig: reverse changes it', vm.runInContext('tobSig(ORDER, G)', sb) !== sig1);

  const game = (top, discardTop) => ({ topCard: { id: top }, discardTop });
  sb.GAME = game('c1', [{ id: 'c0' }, { id: 'c1' }]);
  const d1 = vm.runInContext('discardSig(GAME)', sb);
  check('discardSig: deterministic', vm.runInContext('discardSig(GAME)', sb) === d1);
  sb.GAME = game('c2', [{ id: 'c1' }, { id: 'c2' }]);
  check('discardSig: new top card changes it', vm.runInContext('discardSig(GAME)', sb) !== d1);
  sb.GAME = game('c1', [{ id: 'c0' }, { id: 'c1' }]);
  check('discardSig: same top, same pile -> same', vm.runInContext('discardSig(GAME)', sb) === d1);
  check('discardSig: null game is the empty signature', vm.runInContext('discardSig(null)', sb) === '∅');
  sb.viewSkin = 'gold';
  check('discardSig: skin change changes it', vm.runInContext('discardSig(GAME)', sb) !== d1);
  sb.viewSkin = 'classic';
  sb.fpSettings = () => ({ colorblind: true });
  check('discardSig: colourblind toggle changes it', vm.runInContext('discardSig(GAME)', sb) !== d1);
}

console.log(`degrade-guard: ${pass} passed, 0 failed`);
