// UNO Adda — crash-memory test (v5.26.3, Package MEM).
//
// Plain `node test/crash-memory.js` — NO wrangler, NO server, NO jsdom.
// Covers the v5.26.3 memory work the other suites do not:
//   A. crash-telemetry.js in a vm sandbox: payload shape (tiny, no PII),
//      sendBeacon path, rate limit, session-liveness crash detection
//      (unclean previous session -> 'crash-suspected'; clean -> silent),
//      pagehide marks a clean exit, performance.memory sampling.
//   B. Pollers registry extracted from app.js and driven in a vm
//      sandbox: pause-hidden / pause-hidden-ingame gating, real
//      pauseAll/resumeAll (timers cleared + re-armed).
//   C. Static wiring checks: poller call sites + modes in app.js,
//      visibilitychange pauses pollers + game paint timers, stamps
//      (APP 5.26.3 / big-update-1 / SW v46), telemetry install +
//      breadcrumbs, SW runtime-cache bound, server telemetry endpoint
//      (worker route + AccountsDO handler + admin read).
//   D. Boot paint on a rich stub document: tiles keep emoji, logos
//      keep their static PNG, only the coin is swapped.
//
// Exit code: 0 when every check passes, 1 on the FIRST failure.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { AccountsDO } from '../src/accounts.js';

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
    console.log(`crash-memory: ${pass} passed, 1 failed — ${label}`);
    process.exit(1);
  }
}

const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const fxSrc = fs.readFileSync(path.join(pub, 'fx.js'), 'utf8');
const swSrc = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const workerSrc = fs.readFileSync(path.join(repo, 'src', 'worker.js'), 'utf8');
const accountsSrc = fs.readFileSync(path.join(repo, 'src', 'accounts.js'), 'utf8');
const telemetrySrc = fs.readFileSync(path.join(pub, 'crash-telemetry.js'), 'utf8');

// ================================================================
// A. crash-telemetry.js in a vm sandbox
// ================================================================
console.log('--- A. crash telemetry module');

function storageStub(initial) {
  const m = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(String(k), String(v)); },
    removeItem: (k) => { m.delete(k); },
    _map: m,
  };
}

function telemetrySandbox({ ls, performanceMem, sendBeacon } = {}) {
  const listeners = {};
  const win = {
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    onerror: null,
  };
  const sandbox = {
    window: win,
    console,
    setTimeout, clearTimeout,
    setInterval: () => 1, // sampler armed, never actually fires in tests
    clearInterval: () => {},
    localStorage: ls || storageStub(),
    performance: performanceMem ? { memory: performanceMem } : {},
    document: { hidden: false, addEventListener: (ev, fn) => { listeners['doc:' + ev] = fn; } },
  };
  if (sendBeacon) sandbox.navigator = { sendBeacon };
  vm.createContext(sandbox);
  vm.runInContext(telemetrySrc, sandbox, { filename: 'crash-telemetry.js' });
  return { CT: sandbox.window.CrashTelemetry, sandbox, listeners, win };
}

check('telemetry endpoint is /api/telemetry/crash', (() => {
  const { CT } = telemetrySandbox();
  return CT.ENDPOINT === '/api/telemetry/crash';
})());
check('telemetry stamps are 5.26.13 / sheru-house-1', (() => {
  const { CT } = telemetrySandbox();
  return CT.APP_VERSION === '5.26.13' && CT.CLIENT_BUILD === 'sheru-house-1';
})());

// Payload shape: small, no names/chat/coins, heap attached.
{
  const { CT } = telemetrySandbox({
    performanceMem: { usedJSHeapSize: 50 * 1048576, totalJSHeapSize: 80 * 1048576, jsHeapSizeLimit: 256 * 1048576 },
  });
  CT.install({ sessionId: 's-test-1' });
  const p = CT.buildPayload('js-error', { msg: 'boom', src: 'app.js', line: 12, col: 3, stack: 'x'.repeat(500), playerId: 1002 });
  check('buildPayload carries kind/app/build/session/view/room/heap/ts',
    p.v === 1 && p.kind === 'js-error' && p.app === '5.26.13' && p.build === 'sheru-house-1' &&
    p.session === 's-test-1' && p.ts > 0 && p.heap && p.heap.usedMB === 50);
  check('buildPayload truncates a long stack to 300 chars', p.stack.length === 300, p.stack.length);
  check('buildPayload truncates a long message to 200 chars',
    CT.buildPayload('js-error', { msg: 'y'.repeat(500) }).msg.length === 200);
  check('buildPayload JSON stays under the 1 KB beacon budget',
    JSON.stringify(p).length <= 1024, JSON.stringify(p).length);
  check('buildPayload carries no name, chat text or coin value',
    !('name' in p) && !('coins' in p) && !('text' in p));
  check('sampleMemory tracks the peak across samples', (() => {
    CT._state.heap = null;
    const s1 = CT.sampleMemory();
    return s1 && s1.usedMB === 50 && s1.peakMB === 50;
  })());
}

// sendBeacon path + rate limit.
{
  const sent = [];
  const { CT } = telemetrySandbox({ sendBeacon: (url, body) => { sent.push({ url, body }); return true; } });
  CT.install({ sessionId: 's-test-2' });
  check('onError beacons to /api/telemetry/crash via sendBeacon',
    CT.onError('boom', 'app.js', 12, 3, { stack: 'at f (app.js:12)' }) === true &&
    sent.length === 1 && sent[0].url === '/api/telemetry/crash' &&
    JSON.parse(sent[0].body).kind === 'js-error' && JSON.parse(sent[0].body).msg === 'boom');
  check('a second report inside the 5s gap is dropped (rate limit)',
    CT.onError('boom2', 'app.js', 13, 1, null) === false && sent.length === 1);
  check('unhandledrejection reports with its reason message', (() => {
    CT._state.lastReportAt = 0; // pretend the gap elapsed
    const ok = CT.onUnhandledRejection({ reason: new Error('rejected promise') });
    return ok === true && sent.length === 2 && JSON.parse(sent[1].body).kind === 'unhandled-rejection';
  })());
}

// Session liveness: unclean previous session -> crash-suspected; clean -> silent.
{
  const ls = storageStub({
    'uno-adda-session-state': JSON.stringify({
      id: 's-old', startedAt: Date.now() - 60000, view: 'game', room: 'ABC123', clean: false,
    }),
  });
  const { CT } = telemetrySandbox({ ls });
  CT.install({ sessionId: 's-new' });
  check('unclean previous session beacons crash-suspected with last view + room',
    CT._state.beacons.length === 1 && CT._state.beacons[0].kind === 'crash-suspected' &&
    CT._state.beacons[0].prevView === 'game' && CT._state.beacons[0].prevRoom === 'ABC123',
    CT._state.beacons);
  check('install writes a fresh unclean session record',
    JSON.parse(ls.getItem('uno-adda-session-state')).id === 's-new' &&
    JSON.parse(ls.getItem('uno-adda-session-state')).clean === false);
}
{
  const ls = storageStub({
    'uno-adda-session-state': JSON.stringify({
      id: 's-old', startedAt: Date.now() - 60000, view: 'home', room: null, clean: true,
    }),
  });
  const { CT } = telemetrySandbox({ ls });
  CT.install({ sessionId: 's-new' });
  check('clean previous session sends no crash-suspected beacon', CT._state.beacons.length === 0);
}
{
  // A session that only just started (< 10s ago) is not a crash: the
  // previous page may simply have been reloaded.
  const ls = storageStub({
    'uno-adda-session-state': JSON.stringify({
      id: 's-old', startedAt: Date.now() - 2000, view: 'game', room: 'ABC123', clean: false,
    }),
  });
  const { CT } = telemetrySandbox({ ls });
  CT.install({ sessionId: 's-new' });
  check('previous session younger than 10s is not reported as a crash', CT._state.beacons.length === 0);
}

// pagehide marks a clean exit; breadcrumb updates view + room.
{
  const { CT, listeners } = telemetrySandbox();
  CT.install({ sessionId: 's-test-3' });
  CT.breadcrumb('game', 'ROOM99');
  check('breadcrumb records view + room in state',
    CT._state.view === 'game' && CT._state.room === 'ROOM99');
  check('pagehide handler is registered', typeof listeners.pagehide === 'function');
  // Re-read through a fresh sandbox sharing the same storage object.
  const ls = storageStub();
  const t2 = telemetrySandbox({ ls });
  t2.CT.install({ sessionId: 's-a' });
  t2.CT.breadcrumb('lobby', 'XYZ789');
  const rec = JSON.parse(ls.getItem('uno-adda-session-state'));
  check('breadcrumb persists view + room to the session record',
    rec.view === 'lobby' && rec.room === 'XYZ789' && rec.clean === false, rec);
  t2.listeners.pagehide();
  check('pagehide marks the stored session clean',
    JSON.parse(ls.getItem('uno-adda-session-state')).clean === true);
  check('install is idempotent (second call returns the same state)',
    t2.CT.install({ sessionId: 's-b' }) === t2.CT._state && t2.CT._state.sessionId === 's-a');
}

// ================================================================
// B. Pollers registry extracted from app.js, driven in a vm sandbox
// ================================================================
console.log('--- B. pollers registry');

function extractPollers(src) {
  const start = src.indexOf('const Pollers = {');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 2); // include '};'
    }
  }
  return null;
}
const pollersSrc = extractPollers(appJs);
check('Pollers registry extracts from app.js', !!pollersSrc && pollersSrc.includes('register('));

{
  let inGame = false;
  const viewGameEl = { classList: { contains: (c) => (c === 'hidden' ? !inGame : false) } };
  const doc = { hidden: false };
  const timers = new Map();
  let nextId = 1;
  const sandbox = {
    console,
    document: doc,
    $: (id) => (id === 'view-game' ? viewGameEl : null),
    setInterval: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { timers.delete(id); },
  };
  vm.createContext(sandbox);
  vm.runInContext(pollersSrc + '\nthis.__Pollers = Pollers;', sandbox, { filename: 'pollers.js' });
  const P = sandbox.__Pollers;
  check('Pollers exposes register/stop/pauseAll/resumeAll/allowed/isInGame',
    ['register', 'stop', 'pauseAll', 'resumeAll', 'allowed', 'isInGame'].every((f) => typeof P[f] === 'function'));
  let calls = 0;
  const eHidden = P.register('t-hidden', () => { calls++; }, 1000, 'pause-hidden');
  const eInGame = P.register('t-ingame', () => { calls++; }, 1000, 'pause-hidden-ingame');
  check('register arms the timer immediately', timers.size === 2 && !!eHidden.timer && !!eInGame.timer);
  check('allowed() is true while visible and out of game',
    P.allowed(eHidden) === true && P.allowed(eInGame) === true);
  inGame = true;
  check('pause-hidden-ingame is blocked mid-match, pause-hidden is not',
    P.allowed(eInGame) === false && P.allowed(eHidden) === true);
  check('isInGame() follows #view-game visibility', P.isInGame() === true);
  inGame = false;
  doc.hidden = true;
  check('both modes are blocked while the tab is hidden',
    P.allowed(eHidden) === false && P.allowed(eInGame) === false);
  doc.hidden = false;
  check('pauseAll clears every pausable timer', (() => {
    P.pauseAll();
    return timers.size === 0 && eHidden.timer === null && eInGame.timer === null;
  })());
  check('resumeAll re-arms every paused timer', (() => {
    P.resumeAll();
    return timers.size === 2 && !!eHidden.timer && !!eInGame.timer;
  })());
  check('stop() clears the timer and drops the entry from the list', (() => {
    const n = P.list.length;
    P.stop(eHidden);
    return P.list.length === n - 1 && eHidden.timer === null && timers.size === 1;
  })());
  check('a guarded tick never calls the callback when not allowed', (() => {
    doc.hidden = true;
    const before = calls;
    for (const t of [...timers.values()]) t.fn();
    return calls === before;
  })());
}

// ================================================================
// C. Static wiring checks
// ================================================================
console.log('--- C. wiring: pollers, telemetry, stamps, SW, server');

// Poller call sites + modes.
for (const [name, mode, ms] of [
  ['notif', 'pause-hidden-ingame', '60000'],
  ['presence', 'pause-hidden', '60000'],
  ['dm-badge', 'pause-hidden-ingame', '30000'],
  ['dm-pop', 'pause-hidden', '4000'],
  ['invite', 'pause-hidden-ingame', '3000'],
  ['invite-wait', 'pause-hidden-ingame', '1200'],
  ['clan', 'pause-hidden', '4000'],
  ['gchat', 'pause-hidden', '4000'],
  ['dm-thread', 'pause-hidden', '3000'],
]) {
  check(`app.js registers poller '${name}' (${mode}, ${ms}ms)`,
    appJs.includes(`Pollers.register('${name}'`) && new RegExp(`Pollers\\.register\\('${name}'[\\s\\S]{0,400}${mode}`).test(appJs));
}
check('no raw always-on poller interval remains for notif/presence/dm-badge/dm-pop/invite',
  !/setInterval\(\(\) => \{ if \(sessionToken\) refreshNotifications/.test(appJs) &&
  !/setInterval\(beat, 60000\)/.test(appJs) &&
  !/setInterval\(\(\) => \{ if \(account\) refreshDmBadge/.test(appJs) &&
  !/setInterval\(dmPopPoll, 4000\)/.test(appJs) &&
  !/setInterval\(\(\) => \{ if \(sessionToken && account\) invitePollTick/.test(appJs));
check('modal pollers are stopped with Pollers.stop, never clearInterval(entry)',
  !/clearInterval\(clanTimer\)/.test(appJs) && !/clearInterval\(gchatTimer\)/.test(appJs) &&
  !/clearInterval\(dmTimer\)/.test(appJs) && appJs.includes('Pollers.stop(clanTimer)') &&
  appJs.includes('Pollers.stop(gchatTimer)') && appJs.includes('Pollers.stop(dmTimer)'));
check('visibilitychange pauses pollers + stops game paint timers when hidden',
  /visibilitychange[\s\S]{0,900}Pollers\.pauseAll\(\)/.test(appJs) &&
  /visibilitychange[\s\S]{0,900}stopUnoTick\(\)/.test(appJs) &&
  /visibilitychange[\s\S]{0,900}clearInterval\(matchClockTimer\)/.test(appJs));
check('visibilitychange resumes pollers + repaints clocks when visible',
  /visibilitychange[\s\S]{0,1400}Pollers\.resumeAll\(\)/.test(appJs) &&
  /visibilitychange[\s\S]{0,1400}syncMatchClock\(\)/.test(appJs));
check('game paint timers are NOT converted to pollers (they restart per snapshot)',
  appJs.includes('setInterval(paintUnoCountdown, 100)') && appJs.includes('setInterval(paintMatchClock, 500)'));

// Telemetry wiring + stamps.
check('app.js installs CrashTelemetry at boot', appJs.includes('window.CrashTelemetry.install()'));
check('showView breadcrumbs the view + room', appJs.includes("window.CrashTelemetry.breadcrumb(name, snap && snap.room ? snap.room.code : null)"));
check('onSnapshot breadcrumbs the room on same-view snapshots',
  appJs.includes("window.CrashTelemetry.breadcrumb(prevView, msg.room.code)"));
check('APP_VERSION is 5.26.13', appJs.includes("const APP_VERSION = '5.26.13'"));
check('CLIENT_BUILD is sheru-house-1', appJs.includes("const CLIENT_BUILD = 'sheru-house-1'"));
check('index.html meta build is sheru-house-1', indexHtml.includes('<meta name="uno-build" content="sheru-house-1">'));
check('index.html loads crash-telemetry.js before app.js',
  indexHtml.indexOf('src="crash-telemetry.js"') > 0 &&
  indexHtml.indexOf('src="crash-telemetry.js"') < indexHtml.indexOf('src="app.js"'));
check('index.html has no duplicate crash-telemetry.js include',
  indexHtml.split('crash-telemetry.js').length - 1 === 1);

// Service worker bound.
check('SW cache is uno-adda-v56', swSrc.includes("const CACHE = 'uno-adda-v56'"));
check('SW defines a runtime-entry cap', /const MAX_RUNTIME_ENTRIES = \d+/.test(swSrc) && Number(/const MAX_RUNTIME_ENTRIES = (\d+)/.exec(swSrc)[1]) > 0);
check('SW trims the runtime cache after storing (oldest non-shell first)',
  swSrc.includes('await trimRuntimeCache(cache)') && swSrc.includes('async function trimRuntimeCache(cache)') &&
  swSrc.includes('SHELL_SET') && swSrc.includes('.slice(0, excess)'));
// R16 (v5.26.3): SHELL_SET must be initialised AFTER the SHELL array —
// mem.diff as-written placed it above SHELL (TDZ ReferenceError, the
// whole service worker dies). node --check cannot catch TDZ, so
// evaluate sw.js top-level in a stubbed `self` context instead.
check('SW evaluates cleanly top-level in a stubbed self context (no TDZ)', (() => {
  try {
    const listeners = {};
    const sandbox = {
      console,
      caches: { open: async () => ({ match: async () => null }) },
      self: null,
    };
    sandbox.self = {
      addEventListener: (t, f) => { listeners[t] = f; },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
    };
    vm.createContext(sandbox);
    vm.runInContext(swSrc, sandbox, { filename: 'sw.js' });
    return ['install', 'activate', 'fetch', 'push'].every((t) => typeof listeners[t] === 'function');
  } catch { return false; }
})());
check('SW never caches /api/ or /ws/ (live traffic untouched)',
  swSrc.includes("url.pathname.startsWith('/api/')") && swSrc.includes("url.pathname.startsWith('/ws')"));
check('SW still deletes old caches on activate', swSrc.includes('caches.delete(k)'));

// Server telemetry endpoint.
check('worker routes POST /api/telemetry/crash to the AccountsDO',
  workerSrc.includes("url.pathname === '/api/telemetry/crash'"));
check('AccountsDO accepts crash reports without auth (before the authed block)',
  accountsSrc.indexOf("path === '/api/telemetry/crash'") > 0 &&
  accountsSrc.indexOf("path === '/api/telemetry/crash'") < accountsSrc.indexOf('const acct = await this.accountFor(request)'));
check('AccountsDO clamps report fields (msg 200, stack 300, kind allowlist)',
  accountsSrc.includes("['js-error', 'unhandled-rejection', 'crash-suspected']") &&
  accountsSrc.includes("String(body.msg || '').slice(0, 200)") &&
  accountsSrc.includes("String(body.stack || '').slice(0, 300)"));
check('AccountsDO caps stored reports at 200 (in-memory only)',
  accountsSrc.includes('this.telemetryReports') && accountsSrc.includes('> 200'));
check('admins can read telemetry at GET /api/admin/telemetry',
  accountsSrc.includes("path === '/api/admin/telemetry'") && accountsSrc.includes("isAdminRow(acct)"));
check('telemetry payload carries heap + prevView/prevRoom on the server record',
  /heap: body\.heap[\s\S]{0,300}usedMB/.test(accountsSrc) && accountsSrc.includes('prevView'));

// ================================================================
// D. Boot paint on a rich stub document (tiles + coin + logo)
// ================================================================
console.log('--- D. boot paint on a rich stub document');
{
  function stubEl(tag) {
    const el = {
      tag, className: '', innerHTML: '', src: '', parentNode: null, children: [],
      _attrs: new Map(),
      setAttribute(k, v) { el._attrs.set(k, String(v)); },
      getAttribute(k) { return el._attrs.has(k) ? el._attrs.get(k) : null; },
      appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
      removeChild(c) { el.children = el.children.filter((x) => x !== c); c.parentNode = null; return c; },
      replaceChild(n, o) { el.children = el.children.map((x) => (x === o ? n : x)); n.parentNode = el; o.parentNode = null; return o; },
      classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
      querySelectorAll() { return []; },
      querySelector() { return null; },
      closest() { return null; },
    };
    return el;
  }
  const body = stubEl('body');
  const tileEmoji = stubEl('span');
  tileEmoji.innerHTML = '⚡';
  tileEmoji.closest = () => ({ getAttribute: () => 'quick' });
  const coinImg = stubEl('img');
  coinImg.src = 'art/coin_64.webp';
  coinImg.setAttribute('src', 'art/coin_64.webp');
  body.appendChild(coinImg);
  const logoImg = stubEl('img');
  logoImg.src = 'icons/logo_192.png';
  const doc = {
    body,
    createElement: () => stubEl('div'),
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel === '.tile[data-tile] .tile-emoji') return [tileEmoji];
      if (sel === 'img.coin-ic[src="art/coin_64.webp"]') return body.children.filter((c) => c.src === 'art/coin_64.webp');
      if (sel === 'img.brand-logo, img.splash-logo') return [logoImg];
      return [];
    },
  };
  // The coin <img> needs the coin-ic class for the selector to match in
  // a real browser; the stub matches on src, which is the same node.
  coinImg.className = 'coin-ic';
  const sandbox = { window: {}, console, setTimeout, clearTimeout, document: doc };
  vm.createContext(sandbox);
  vm.runInContext(fxSrc, sandbox, { filename: 'fx.js' });
  const FX = sandbox.window.FX;
  // FX-OFF (v5.26.7, owner 2026-11-27): paintFxIcons is a no-op —
  // the coin <img> keeps art/coin_64.webp (v5.26.9 fix #4 display-size
  // twin; no fx_coin.png fetch, no CSS-spun chip). Tiles + logo keep
  // their static art as before.
  check('FX-OFF: paintFxIcons returns false on the rich stub document', FX.paintFxIcons() === false);
  check('mode tile keeps its emoji (no APNG painted at boot)', tileEmoji.innerHTML === '⚡');
  check('splash logo keeps its static PNG src (no logo APNG at boot)', logoImg.src === 'icons/logo_192.png');
  check('FX-OFF: coin img is NOT swapped (stays art/coin_64.webp, no fx-coin chip)',
    body.children.length === 1 && body.children[0] === coinImg &&
    body.children[0].src === 'art/coin_64.webp' &&
    !body.children.some((c) => String(c.className || '').includes('fx-coin-chip')) &&
    !body.children.map((c) => c.innerHTML).join('|').includes('fx_coin.png'));
  check('FX-OFF: paintFxIcons is still a no-op on a second call (body unchanged)',
    FX.paintFxIcons() === false && body.children.length === 1 && body.children[0] === coinImg);
}

// ================================================================
// E. Server-side guard — live AccountsDO (in-process, node:sqlite)
//    Same shim style as test/security-null-gift.js. Covers the
//    v5.26.3 telemetry guard: (a) valid beacon 200 + stored,
//    (b) Content-Length > 2048 -> 413 before parsing, nothing
//    stored (incl. the chunked/no-length fallback), (c) 21 posts
//    from one IP in a minute -> the 21st is 429, (d) unknown kind
//    -> 400, (e) GET /api/admin/telemetry still requires admin.
// ================================================================
console.log('--- E. telemetry guard (live DO)');

const guardSlice = (() => {
  const start = accountsSrc.indexOf("path === '/api/telemetry/crash'");
  return accountsSrc.slice(start, start + 2200);
})();
check('guard: Content-Length cap precedes readBody in the handler',
  guardSlice.includes('content-length') && guardSlice.includes('413') &&
  guardSlice.indexOf('content-length') < guardSlice.indexOf('readBody(request)'));
check('guard: per-IP window via cf-connecting-ip, 429 over 20/min',
  guardSlice.includes('cf-connecting-ip') && guardSlice.includes('telemetryRate') &&
  guardSlice.includes('429') && guardSlice.includes('> 20') && guardSlice.includes('60000'));
check('guard: unknown kind is rejected, no silent js-error default',
  guardSlice.includes("'bad kind'") && !guardSlice.includes(": 'js-error'"));

{
  const db = new DatabaseSync(':memory:');
  const shim = {
    exec(sql, ...params) {
      const t = String(sql).trim().toUpperCase();
      if (/^(SELECT|PRAGMA|WITH)\b/.test(t)) {
        return { toArray: () => db.prepare(String(sql)).all(...params) };
      }
      if (params.length) {
        const info = db.prepare(String(sql)).run(...params);
        return { toArray: () => [], lastRowId: info.lastInsertRowid };
      }
      db.exec(String(sql));
      return { toArray: () => [] };
    },
  };
  let initPromise = null;
  const ctx = {
    storage: { sql: shim },
    blockConcurrencyWhile(fn) { initPromise = (async () => { await fn(); })(); return initPromise; },
    waitUntil(p) { p.catch(() => {}); },
  };
  const accounts = new AccountsDO(ctx, {});
  await initPromise;

  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const stored = () => (accounts.telemetryReports || []).length;

  async function postBeacon({ ip, body, raw, stream } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (ip) headers['cf-connecting-ip'] = ip;
    let opts;
    if (stream !== undefined) {
      // No Content-Length: undici sends this chunked, like a beacon
      // without a length — exercises the read-text-first fallback.
      const bytes = new TextEncoder().encode(stream);
      const rs = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
      opts = { method: 'POST', headers, body: rs, duplex: 'half' };
    } else {
      const payload = raw !== undefined ? raw : JSON.stringify(body ?? { kind: 'js-error', msg: 'boom' });
      headers['Content-Length'] = String(Buffer.byteLength(payload));
      opts = { method: 'POST', headers, body: payload };
    }
    const res = await accounts.fetch(new Request('http://x/api/telemetry/crash', opts));
    return { status: res.status, data: await res.json().catch(() => null) };
  }
  async function getAdmin(tok) {
    const headers = {};
    if (tok) headers.Authorization = 'Bearer ' + tok;
    const res = await accounts.fetch(new Request('http://x/api/admin/telemetry', { method: 'GET', headers }));
    return { status: res.status, data: await res.json().catch(() => null) };
  }
  let userSeq = 0;
  function mkUser(isAdmin) {
    userSeq += 1;
    const phone = '019910000' + String(userSeq).padStart(2, '0');
    db.prepare(`INSERT INTO accounts (phone, player_id, pass_hash, salt, name, coins,
      matches, wins, coins_won, created_at, is_admin) VALUES (?, ?, 'x', '00', ?, 500, 0, 0, 0, ?, ?)`)
      .run(phone, 9100 + userSeq, 'GuardTest' + userSeq, Date.now(), isAdmin ? 1 : 0);
    const tok = 'guard-tok-' + phone;
    db.prepare('INSERT INTO sessions (token_hash, phone, created_at) VALUES (?, ?, ?)')
      .run(sha(tok), phone, Date.now());
    return tok;
  }

  // (a) Valid beacon -> 200 and stored.
  let r = await postBeacon({ ip: '203.0.113.1', body: { kind: 'js-error', msg: 'boom', src: 'app.js', line: 12 } });
  check('(a) valid beacon returns 200 {ok:true}', r.status === 200 && r.data && r.data.ok === true, r);
  check('(a) valid beacon is stored with its kind + msg',
    stored() === 1 && accounts.telemetryReports[0].kind === 'js-error' &&
    accounts.telemetryReports[0].msg === 'boom', accounts.telemetryReports);

  // (b) Oversized body -> 413 BEFORE parsing, nothing stored.
  // Invalid JSON of 3000 bytes: had it been parsed first, readBody
  // would have answered 400 'bad json' — 413 proves the pre-parse cap.
  r = await postBeacon({ ip: '203.0.113.2', raw: 'x'.repeat(3000) });
  check('(b) 3000-byte body with Content-Length 3000 returns 413', r.status === 413, r);
  check('(b) 413 stores nothing', stored() === 1, stored());
  r = await postBeacon({ ip: '203.0.113.2', body: { kind: 'js-error', msg: 'y'.repeat(3000) } });
  check('(b) oversized valid JSON also returns 413', r.status === 413, r);
  check('(b) oversized valid JSON stores nothing', stored() === 1, stored());
  r = await postBeacon({ ip: '203.0.113.2', body: { kind: 'js-error', msg: 'after-413' } });
  check('(b) 413s consumed no rate budget (next valid beacon still 200)',
    r.status === 200 && stored() === 2, r);
  // Chunked (no Content-Length) oversized body -> 413 via the fallback.
  r = await postBeacon({ ip: '203.0.113.3', stream: 'x'.repeat(3000) });
  check('(b) chunked 3000-byte body without Content-Length returns 413', r.status === 413, r);
  check('(b) chunked 413 stores nothing', stored() === 2, stored());
  r = await postBeacon({ ip: '203.0.113.3', stream: JSON.stringify({ kind: 'js-error', msg: 'chunked-ok' }) });
  check('(b) small chunked body still parses + stores (200)', r.status === 200 && stored() === 3, r);

  // (c) Per-IP window: 20 in a minute pass, the 21st is 429.
  const floodIp = '203.0.113.4';
  let floodOk = true;
  for (let i = 0; i < 20; i++) {
    const rr = await postBeacon({ ip: floodIp, body: { kind: 'js-error', msg: 'flood-' + i } });
    if (rr.status !== 200) floodOk = false;
  }
  check('(c) first 20 beacons from one IP in a minute all return 200', floodOk && stored() === 23, stored());
  r = await postBeacon({ ip: floodIp, body: { kind: 'js-error', msg: 'flood-20' } });
  check('(c) 21st beacon from the same IP returns 429', r.status === 429, r);
  check('(c) 429 stores nothing', stored() === 23, stored());
  check('(c) counter logic: window holds 21 attempts for that IP',
    accounts.telemetryRate.get(floodIp).count === 21, accounts.telemetryRate.get(floodIp));
  r = await postBeacon({ ip: '203.0.113.5', body: { kind: 'js-error', msg: 'other-ip' } });
  check('(c) a different IP is unaffected by the cap (200)', r.status === 200 && stored() === 24, r);
  // Window expiry, asserted directly (no 60 s wait): age the window
  // past 60 s and the same IP is admitted again with a fresh count.
  accounts.telemetryRate.get(floodIp).start = Date.now() - 60001;
  r = await postBeacon({ ip: floodIp, body: { kind: 'js-error', msg: 'after-window' } });
  check('(c) after the 60 s window the same IP is admitted again (200)',
    r.status === 200 && stored() === 25, r);
  check('(c) window reset restarts the count at 1',
    accounts.telemetryRate.get(floodIp).count === 1, accounts.telemetryRate.get(floodIp));

  // (d) Unknown kind -> 400, nothing stored; all three kinds accepted.
  const beforeKind = stored();
  r = await postBeacon({ ip: '203.0.113.6', body: { kind: 'bogus-kind', msg: 'x' } });
  check('(d) unknown kind returns 400', r.status === 400 && r.data && r.data.error === 'bad kind', r);
  check('(d) unknown kind stores nothing', stored() === beforeKind, stored());
  r = await postBeacon({ ip: '203.0.113.6', body: { msg: 'no-kind' } });
  check('(d) missing kind returns 400 (no silent js-error default)', r.status === 400, r);
  check('(d) missing kind stores nothing', stored() === beforeKind, stored());
  for (const kind of ['js-error', 'unhandled-rejection', 'crash-suspected']) {
    r = await postBeacon({ ip: '203.0.113.7', body: { kind, msg: 'kind-' + kind } });
    if (r.status !== 200) break;
  }
  check('(d) all three allowlisted kinds still return 200', r.status === 200 && stored() === beforeKind + 3, { r, stored: stored() });

  // (e) GET /api/admin/telemetry still requires admin (unchanged).
  r = await getAdmin(null);
  check('(e) unauthenticated admin telemetry read returns 401', r.status === 401, r);
  const userTok = mkUser(false);
  r = await getAdmin(userTok);
  check('(e) non-admin authed read returns 403', r.status === 403, r);
  const adminTok = mkUser(true);
  r = await getAdmin(adminTok);
  check('(e) admin read returns 200 with the stored reports',
    r.status === 200 && r.data && r.data.count === stored() &&
    Array.isArray(r.data.reports) && r.data.reports[0].kind === 'crash-suspected' &&
    r.data.reports.some((x) => x.msg === 'boom'), r.data);
}

console.log(`\ncrash-memory: all ${pass} checks passed.`);
process.exit(0);
