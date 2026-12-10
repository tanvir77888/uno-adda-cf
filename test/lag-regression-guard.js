'use strict';
/*
 * LAG-REGRESSION GUARD (v5.26.9 — owner order 2026-11-27: fix the lag
 * COMPLETELY, without regressing anything already shipped).
 *
 * One thin cross-cutting suite that pins the four already-shipped
 * fixes the lag work must not break. It does NOT replace the deep
 * suites — it trips FIRST and LOUDLY if a lag patch re-opens one of
 * these, and it points at the deep suite that owns the detail:
 *
 *   (a) SHOP REMOVED (v5.26.7) ............ deep suite: test/shop.js
 *       No shop client, no shop UI/fetch in app.js or index.html,
 *       every /api/shop* route answers 410, unauthenticated callers
 *       still get 401 first, and the refund endpoints are NOT caught
 *       by the 410 gate.
 *   (b) FX OFF (v5.26.7) .................. deep suite: test/fx.js
 *       applyFxInner has ZERO occurrences in public/fx.js; the FX
 *       module loads with FX_ENABLED === false; every playback entry
 *       point is a no-op (returns false, zero DOM writes, no
 *       .fx-layer ever created); and app.js routes snapshots through
 *       the lite path while FX is off — the heavy applyFxInner only
 *       runs when fx.js failed to load at all (documented fallback).
 *       The gate DEPENDS on fx.js loading, so index.html still
 *       loading fx.js is pinned too.
 *   (c) LEAK GUARD (v5.26.7, lag fix #2) .. deep suite: test/level-frames.js
 *       paintLevelFrame finds an existing wrap with
 *       closest('.lvl-frame-wrap') and COLLAPSES any nested outer
 *       wraps onto the single innermost one instead of re-wrapping.
 *       Functional pin: a fake DOM with pre-nested wraps collapses
 *       to exactly one wrap; a single wrap is reused, never
 *       re-wrapped; a tier change swaps the SVG twin, never back
 *       to PNG.
 *   (d) +4 CHALLENGE REMOVED (v5.26.8) .... deep suite: test/no-challenge.js
 *       Lean pins only: engine applyChallenge always rejects, the
 *       room rejects a 'challenge' message, snapshots report
 *       canChallenge:false, bots never return kind 'challenge'.
 *       (The social 1v1 / revenge / honour / board challenge
 *       invites are a DIFFERENT feature and are untouched here.)
 *
 * Plain `node test/lag-regression-guard.js` — NO wrangler, NO server,
 * NO network. Live behaviour (/api/shop 401 unauthenticated, live
 * stamps) is verified by curl separately, not by this file.
 *
 * Exit code: 0 when every check passes, 1 otherwise. Failures are
 * counted and listed at the end (repo no-challenge.js style) instead
 * of exiting on the first one, so one run shows every regressed
 * invariant at once.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import * as G from '../src/game.js';
import { GameRoom, decideBotAction } from '../src/room.js';
import { handleShopRoute, runShopRefund, previewShopRefund } from '../src/shop-api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(__dirname, '..');
const pub = path.join(repo, 'public');

let pass = 0;
let failures = 0;
const failedNames = [];
function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('PASS  ' + name + (extra ? ' — ' + extra : ''));
  } else {
    failures++;
    failedNames.push(name);
    console.log('FAIL  ' + name + (extra ? ' — ' + extra : ''));
  }
}

// Strip /* */ block comments, then // line comments — but only a //
// that is NOT inside a string/template literal (a URL such as
// https://… must not truncate its line, and template-literal markup
// must stay visible to the scan). Carries backtick state across
// lines; regex literals are not tracked, so this is a tripwire, not
// a parser — the deep suites own the precise checks.
function stripComments(src) {
  const noBlocks = src.replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length));
  const out = [];
  let inTick = false;
  for (const line of noBlocks.split('\n')) {
    let res = '';
    let q = null; // ' or " when inside a single-line string
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      const prev = i > 0 ? line[i - 1] : '';
      if (inTick) {
        res += c;
        if (c === '`' && prev !== '\\') inTick = false;
        continue;
      }
      if (q) {
        res += c;
        if (c === q && prev !== '\\') q = null;
        continue;
      }
      if (c === '`') { inTick = true; res += c; continue; }
      if (c === '"' || c === "'") { q = c; res += c; continue; }
      if (c === '/' && line[i + 1] === '/') break; // line comment: drop the rest
      res += c;
    }
    out.push(res);
  }
  return out.join('\n');
}

const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const appCode = stripComments(appJs);
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const fxJs = fs.readFileSync(path.join(pub, 'fx.js'), 'utf8');
const accountsJs = fs.readFileSync(path.join(repo, 'src', 'accounts.js'), 'utf8');

// ================================================================ (a) SHOP REMOVED
console.log('--- (a) shop removed: no client, no UI, no purchase route');
check('shop: public/shop-apply.js is gone (the ~390ms/snapshot DOM pass)',
  !fs.existsSync(path.join(pub, 'shop-apply.js')));
check('shop: public/shop.js is gone', !fs.existsSync(path.join(pub, 'shop.js')));
check('shop: index.html carries no shop reference at all',
  !/shop/i.test(html), 'matches=' + (html.match(/shop/gi) || []).length);
for (const token of ['api/shop', 'openShop', 'shop-modal', 'ShopApply', 'shop-apply', 'window.Shop', 'shop.js', 'shop.css']) {
  check(`shop: app.js code (comments stripped) has no '${token}'`,
    !appCode.includes(token));
}
// The server: every shop route answers 410 Gone, never a purchase.
async function shopSection() {
  const routes = [
    ['GET', '/api/shop'], ['POST', '/api/shop/buy'], ['POST', '/api/shop/equip'],
    ['GET', '/api/shop/mine'], ['GET', '/api/shop/equipped'], ['POST', '/api/shop/gift'],
    ['POST', '/api/shop/admin/save'], ['POST', '/api/shop/admin/delete'],
  ];
  for (const [method, p] of routes) {
    const res = await handleShopRoute({}, new Request('http://localhost' + p),
      p, method, new URL('http://localhost' + p), { phone: '01711111111' });
    let body = null;
    try { body = await res.json(); } catch { /* ignore */ }
    check(`shop: handleShopRoute ${method} ${p} answers 410 shop_removed`,
      res && res.status === 410 && body && body.error === 'shop_removed',
      'status=' + (res && res.status) + ' body=' + JSON.stringify(body));
  }
  // accounts.js: the 401 auth gate sits BEFORE the 410 shop gate, so
  // an unauthenticated caller gets 401 (live-verified by curl), and
  // each pin string is unique in the file (no silent second gate).
  const acctLine = 'const acct = await this.accountFor(request);';
  const gate401 = "if (!acct) return json({ error: 'Please log in again' }, 401);";
  const shop410 = "if (path === '/api/shop' || path.startsWith('/api/shop/')) {";
  const iAcct = accountsJs.indexOf(acctLine);
  const i401 = accountsJs.indexOf(gate401);
  const i410 = accountsJs.indexOf(shop410);
  check('shop: accounts.js resolves the account before the shop gate',
    iAcct !== -1 && iAcct < i410, `acct@${iAcct} shop410@${i410}`);
  check('shop: accounts.js 401s unauthenticated callers BEFORE the 410 shop gate',
    i401 !== -1 && iAcct < i401 && i401 < i410, `401@${i401} 410@${i410}`);
  check('shop: each accounts.js gate string is unique (no shadow gate)',
    accountsJs.indexOf(acctLine) === accountsJs.lastIndexOf(acctLine)
    && accountsJs.indexOf(gate401) === accountsJs.lastIndexOf(gate401)
    && accountsJs.indexOf(shop410) === accountsJs.lastIndexOf(shop410));
  // The refund migration lives OUTSIDE the 410 dispatcher: the gate
  // must never swallow it (see §(f) of the guard report).
  check('shop: refund bridge routes still exist in accounts.js (not 410-gated)',
    accountsJs.includes("'/shop-refund/preview'") && accountsJs.includes("'/shop-refund/run'"));
  check('shop: refund migration exports still exist in src/shop-api.js',
    typeof runShopRefund === 'function' && typeof previewShopRefund === 'function');
}

// ================================================================ (b) FX OFF
console.log('--- (b) FX off: no overlay path can fire in-game');
check('fx: applyFxInner has 0 occurrences in public/fx.js',
  (fxJs.match(/applyFxInner/g) || []).length === 0,
  'occurrences=' + (fxJs.match(/applyFxInner/g) || []).length);
check('fx: index.html still loads fx.js (the lite-path gate needs window.FX)',
  html.includes('<script src="fx.js"></script>'));
// app.js must route snapshots to the lite path while FX is off, and
// the heavy applyFxInner call must sit AFTER that gate, as the
// fallback for a failed fx.js load only.
{
  const start = appJs.indexOf('function applyFx(msg)');
  const end = appJs.indexOf('function applyFxLite(msg)', start);
  const fn = appJs.slice(start, end);
  const iGate = fn.indexOf('window.FX.FX_ENABLED === false');
  const iLite = fn.indexOf('applyFxLite(msg)');
  const iInner = fn.indexOf('applyFxInner(msg)');
  check('fx: applyFx gates on FX_ENABLED === false and calls the lite path first',
    iGate !== -1 && iLite !== -1 && iGate < iLite, `gate@${iGate} lite@${iLite}`);
  check('fx: applyFxInner is called only AFTER the FX-off gate (failed-load fallback)',
    iInner !== -1 && iGate < iInner, `gate@${iGate} inner@${iInner}`);
}
{
  // The lite path itself must stay cheap: pure data comparison plus
  // class toggles — no rect reads, layout flushes, innerHTML, or
  // card flights (the ~251 ms/snapshot cost lived in those calls).
  const start = appJs.indexOf('function applyFxLite(msg)');
  const end = appJs.indexOf('\nfunction applyFxInner(msg)', start);
  const lite = appJs.slice(start, end);
  check('fx: applyFxLite contains no DOM reads / layout flushes / flights',
    start !== -1 && end !== -1
    && !/getBoundingClientRect|offsetWidth|innerHTML|querySelector|fitGameScene|flyCard|paintAvatarEl|paintLevelFrame/.test(lite),
    'liteFns@' + start + ' inner@' + end);
}
function fxSection() {
  // Load fx.js in a vm with a counting stub document: any overlay
  // attempt would have to create/append a DOM node to be seen.
  let created = 0;
  let appended = 0;
  const createdClasses = [];
  const mkEl = (tag) => {
    created++;
    const el = {
      tagName: String(tag).toUpperCase(), className: '', style: {},
      children: [],
      setAttribute() {}, getAttribute() { return null; },
      appendChild(c) { appended++; this.children.push(c); return c; },
      classList: { add(c) { this._c = c; }, remove() {} },
    };
    createdClasses.push(el);
    return el;
  };
  const stubDoc = {
    createElement: mkEl,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    body: { appendChild() { appended++; }, classList: { add() {}, remove() {} } },
  };
  const sandbox = { window: {}, document: stubDoc, console, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  vm.runInContext(fxJs, sandbox, { filename: 'fx.js' });
  const FX = sandbox.window.FX;
  check('fx: module loads and exposes window.FX', !!FX && typeof FX.playFx === 'function');
  check('fx: FX_ENABLED is false (owner order 2026-11-27)', FX && FX.FX_ENABLED === false,
    'FX_ENABLED=' + (FX && FX.FX_ENABLED));
  let allFalse = true;
  let played = 0;
  for (const key of Object.keys(FX.EVENTS || {})) {
    played++;
    if (FX.playFx(key) !== false) allFalse = false;
  }
  check(`fx: playFx returns false for every registered event (${played} events)`, played > 0 && allFalse);
  check("fx: fxPlay('coin') returns false", FX.fxPlay('coin') === false);
  check('fx: showLoading returns false', FX.showLoading() === false);
  check('fx: paintFxIcons returns false', FX.paintFxIcons() === false);
  check('fx: init returns false', FX.init() === false);
  check('fx: playTransition returns false AND still calls done at once', (() => {
    let done = false;
    const r = FX.playTransition('home-setup', () => { done = true; });
    return r === false && done;
  })());
  check('fx: no DOM node was created by any FX entry point', created === 0, 'created=' + created);
  check('fx: no DOM node was appended by any FX entry point', appended === 0, 'appended=' + appended);
  check('fx: no .fx-layer element exists among created nodes',
    !createdClasses.some((el) => String(el.className).includes('fx-layer')));
}

// ================================================================ (c) LEAK GUARD
console.log('--- (c) leak guard: closest() + collapse loop in paintLevelFrame');
{
  const start = appJs.indexOf('function paintLevelFrame(');
  const end = appJs.indexOf('\nfunction avatarHtml(', start);
  check('fx-leak: paintLevelFrame exists in app.js and is followed by avatarHtml',
    start !== -1 && end !== -1);
  const fn = appJs.slice(start, end);
  check("leak: paintLevelFrame finds the wrap with closest('.lvl-frame-wrap')",
    fn.includes("el.closest('.lvl-frame-wrap')") || fn.includes('el.closest(".lvl-frame-wrap")'));
  check('leak: collapse loop walks outer wraps via parentElement.closest',
    fn.includes("wrap.parentElement ? wrap.parentElement.closest('.lvl-frame-wrap') : null"));
  check('leak: collapse loop moves the inner wrap out and removes the outer',
    fn.includes('outer.parentNode.insertBefore(wrap, outer)') && fn.includes('outer.remove()'));
  check('leak: collapse loop advances with while (outer)',
    fn.includes('while (outer)'));
}
function leakSection() {
  // Minimal fake DOM: only what paintLevelFrame touches.
  class FakeEl {
    constructor(cls = '') {
      this._cls = new Set(String(cls).split(/\s+/).filter(Boolean));
      this.children = [];
      this.parentElement = null;
      this.dataset = {};
      this.textContent = '';
      this.src = '';
      this.outerHTML = '<avatar/>';
    }
    get parentNode() { return this.parentElement; }
    get classList() {
      const s = this._cls;
      return { contains: (c) => s.has(c), add: (c) => s.add(c), remove: (c) => s.delete(c) };
    }
    closest(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : sel;
      let n = this;
      while (n) { if (n._cls && n._cls.has(cls)) return n; n = n.parentElement; }
      return null;
    }
    querySelector(sel) {
      const m = sel.match(/^:scope > \.(.+)$/);
      if (!m) return null;
      return this.children.find((c) => c._cls && c._cls.has(m[1])) || null;
    }
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    insertBefore(node, ref) {
      if (node.parentElement) node.parentElement.removeChild(node);
      node.parentElement = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i >= 0) this.children.splice(i, 0, node); else this.children.push(node);
      return node;
    }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentElement = null;
      return child;
    }
    remove() { if (this.parentElement) this.parentElement.removeChild(this); }
    countWraps() {
      let n = this._cls.has('lvl-frame-wrap') ? 1 : 0;
      for (const c of this.children) n += c.countWraps();
      return n;
    }
  }
  const LevelFrames = {
    tierForLevel: (l) => 't' + (Math.floor(l / 5) * 5),
    clampLevel: (l) => Math.max(1, Math.min(50, Math.round(l))),
    frameSvgForLevel: (l) => 'svg-for-' + l,
    framePngForLevel: (l) => 'png-for-' + l,
    wrapAvatar: () => { throw new Error('wrapAvatar must not run on the guard path'); },
  };
  const start = appJs.indexOf('function paintLevelFrame(');
  const end = appJs.indexOf('\nfunction avatarHtml(', start);
  const sandbox = { window: { LevelFrames }, LevelFrames, console };
  vm.createContext(sandbox);
  vm.runInContext(appJs.slice(start, end) + '\n;globalThis.__paintLevelFrame = paintLevelFrame;', sandbox,
    { filename: 'paintLevelFrame' });
  const paintLevelFrame = sandbox.__paintLevelFrame;
  check('leak: extracted paintLevelFrame runs in a vm', typeof paintLevelFrame === 'function');

  // Pre-nested wraps (the live bug: 3 nested wraps seen before the
  // guard): container > W1 > W0 > span > avatar. One paint must
  // collapse to exactly one wrap, keep the avatar, and update the badge.
  const container = new FakeEl('root');
  const w1 = new FakeEl('lvl-frame-wrap'); w1.dataset.tier = 't1';
  const w0 = new FakeEl('lvl-frame-wrap'); w0.dataset.tier = 't5';
  const span = new FakeEl('lvl-frame-avatar');
  const el = new FakeEl('avatar av');
  const img = new FakeEl('lvl-frame-img'); img.src = 'old.svg';
  const badge = new FakeEl('lvl-badge'); badge.textContent = '';
  w0.appendChild(img); w0.appendChild(badge); w0.appendChild(span);
  span.appendChild(el); w1.appendChild(w0); container.appendChild(w1);
  paintLevelFrame(el, 5, 'sm');
  check('leak: nested wraps collapse to exactly one wrap', container.countWraps() === 1,
    'wraps=' + container.countWraps());
  check('leak: the outer wrap is detached (removed, not just hidden)', w1.parentElement === null);
  check('leak: the inner wrap survives with the avatar still inside it',
    w0.parentElement === container && el.closest('.lvl-frame-wrap') === w0);
  check('leak: badge updates to the painted level', badge.textContent === 'LV 5',
    'badge=' + JSON.stringify(badge.textContent));
  check('leak: no re-wrap — el.outerHTML untouched on the guard path',
    el.outerHTML === '<avatar/>');
  // Tier change on the surviving wrap: SVG twin kept, never PNG.
  paintLevelFrame(el, 10, 'sm');
  check('leak: tier change keeps the SVG twin (never back to PNG)',
    img.src === 'svg-for-10' && w0.dataset.tier === 't10',
    'src=' + img.src + ' tier=' + w0.dataset.tier);
  check('leak: still exactly one wrap after the tier change', container.countWraps() === 1);
  // Single wrap: repeated paints reuse it, never nest.
  const c2 = new FakeEl('root');
  const w = new FakeEl('lvl-frame-wrap'); w.dataset.tier = 't5';
  const s2 = new FakeEl('lvl-frame-avatar');
  const e2 = new FakeEl('avatar av');
  const b2 = new FakeEl('lvl-badge');
  w.appendChild(b2); w.appendChild(s2); s2.appendChild(e2); c2.appendChild(w);
  paintLevelFrame(e2, 5, 'sm');
  paintLevelFrame(e2, 5, 'sm');
  paintLevelFrame(e2, 5, 'sm');
  check('leak: three paints on one wrap still leave exactly one wrap',
    c2.countWraps() === 1, 'wraps=' + c2.countWraps());
  check('leak: repeated paints never touch outerHTML', e2.outerHTML === '<avatar/>');
}

// ================================================================ (d) +4 CHALLENGE REMOVED
console.log('--- (d) +4 challenge removed: engine, room, bots');
const C = (id, color, kind, value) => ({ id, color, kind, value: value || 0 });
function mkPending4({ bluff = true, rules = { stacking: true, allWild: false }, turnIdx = 0 } = {}) {
  return {
    seats: ['p0', 'p1'], rules,
    deck: G.buildDeck().slice(0, 60),
    discard: [C('t1', 'wild', 'wild4')],
    hands: {
      p0: [C('a1', 'blue', 'number', 3), C('a2', 'green', 'number', 4), C('a3', 'yellow', 'number', 1)],
      p1: bluff
        ? [C('r1', 'red', 'number', 9), C('b2', 'green', 'number', 7)]
        : [C('b1', 'blue', 'number', 9), C('b2', 'green', 'number', 7)],
    },
    currentColor: 'blue', direction: 1, turnIdx,
    pendingDraw: 6, pendingKind: 'wild4',
    lastWild4: { seatId: 'p1', bluff, prevColor: 'red' },
    drewCardId: null, unoSuspect: null, finishOrder: [], firstPlayDone: true,
    phase: 'playing', winnerSeatId: null, events: [],
  };
}
function stateSig(s) {
  return JSON.stringify({
    pendingDraw: s.pendingDraw, pendingKind: s.pendingKind, lastWild4: s.lastWild4,
    turnIdx: s.turnIdx, hands: Object.fromEntries(Object.entries(s.hands).map(([k, h]) => [k, h.length])),
  });
}
function challengeAttempt(s, seatId) {
  if (typeof G.applyChallenge !== 'function') return { ok: false, error: '(applyChallenge removed)' };
  return G.applyChallenge(s, seatId);
}
function engineSection() {
  for (const [label, s] of [
    ['bluffed +4', mkPending4({ bluff: true })],
    ['honest +4', mkPending4({ bluff: false })],
  ]) {
    const before = stateSig(s);
    const r = challengeAttempt(s, 'p0');
    check(`challenge: engine rejects a challenge against an ${label}`,
      !r.ok && /challenge/i.test(r.error || ''), r.error || '');
    check(`challenge: ${label} attempt leaves the game untouched`, stateSig(s) === before);
    check(`challenge: no challenge_won/lost event fires (${label})`,
      ![...(r.events || []), ...(s.events || [])].some((e) => e && /challenge_(won|lost)/.test(e.type || '')));
  }
  for (const rules of [
    { stacking: true, challenge: true, allWild: false },
    { stacking: true, challenge: false, allWild: false },
    { stacking: true, allWild: false },
  ]) {
    const r = challengeAttempt(mkPending4({ rules }), 'p0');
    check(`challenge: engine rejects with legacy rules=${JSON.stringify(rules)}`, !r.ok, r.error || '');
  }
}
function pending4BotRig({ botHand, rulesChallenge }) {
  const s = {
    seats: ['B', 'H'], rules: { stacking: true, allWild: false },
    deck: G.buildDeck().slice(0, 60),
    discard: [C('top4', 'wild', 'wild4')],
    hands: { B: botHand, H: [C('h1', 'blue', 'number', 3), C('h2', 'green', 'number', 5)] },
    currentColor: 'blue', direction: 1, turnIdx: 0,
    pendingDraw: 4, pendingKind: 'wild4',
    lastWild4: { seatId: 'H', bluff: false, prevColor: 'red' },
    drewCardId: null, unoSuspect: null, finishOrder: [], firstPlayDone: true,
    phase: 'playing', winnerSeatId: null, events: [],
    memory: { played: {}, starved: {} },
  };
  if (rulesChallenge !== undefined) s.rules.challenge = rulesChallenge;
  return s;
}
function botSection() {
  const noRed = [C('green', 'number', 3), C('yellow', 'number', 2)];
  for (const diff of ['easy', 'normal', 'hard']) {
    let challenges = 0;
    for (let i = 0; i < 10; i++) {
      const a = decideBotAction(
        pending4BotRig({ botHand: noRed, rulesChallenge: true }), 'B', diff,
        () => (i % 2 === 0 ? 0 : 0.99));
      if (a && a.kind === 'challenge') challenges++;
    }
    check(`challenge: ${diff} bot never challenges over 10 forced rolls`, challenges === 0,
      'challenges=' + challenges);
  }
  const w4 = C('w4', 'wild', 'wild4');
  const stacked = decideBotAction(
    pending4BotRig({ botHand: [w4, C('green', 'number', 3)], rulesChallenge: true }), 'B', 'hard', () => 0);
  check('challenge: bot holding a +4 STACKS it instead of challenging',
    stacked.kind === 'play' && stacked.cardId === w4.id, 'kind=' + stacked.kind);
  const takes = decideBotAction(
    pending4BotRig({ botHand: noRed, rulesChallenge: true }), 'B', 'hard', () => 0);
  check('challenge: bot holding no +4 TAKES the pending instead of challenging',
    takes.kind === 'draw', 'kind=' + takes.kind);
}
function fakeWs() {
  const sent = [];
  const ws = {
    _att: {},
    send(s) { sent.push(s); },
    serializeAttachment(a) { this._att = a; },
    deserializeAttachment() { return this._att; },
    close() {},
  };
  return { ws, sent };
}
async function roomSection() {
  const ctx = {
    id: { name: 'test-lag-guard' },
    blockConcurrencyWhile: (fn) => fn(),
    storage: { get: async () => null, put: async () => {}, delete: async () => {} },
    getWebSockets: () => [],
  };
  const gr = new GameRoom(ctx, {});
  await new Promise((r) => setImmediate(r));
  const host = gr.makeSeat('Host', false, 0);
  const challenger = gr.makeSeat('Challenger', false, 1);
  const room = gr.makeRoom(host, 'classic', { stacking: true, challenge: true }, { bet: 0, cap: 100000000 });
  check('challenge: makeRoom forces rules.challenge off despite the create payload',
    room.rules.challenge === false, 'challenge=' + room.rules.challenge);
  room.seats.push(challenger);
  room.scores[challenger.id] = 0;
  room.status = 'playing';
  const g = G.createRound([host.id, challenger.id], { stacking: true, allWild: false });
  if (g.phase === 'firstColor') G.applyFirstColor(g, host.id, 'red');
  g.hands[host.id] = [C('a1', 'blue', 'number', 3), C('a2', 'green', 'number', 4)];
  g.hands[challenger.id] = [C('b1', 'blue', 'number', 2), C('b2', 'green', 'number', 7), C('b3', 'yellow', 'number', 1)];
  g.discard = [C('t1', 'wild', 'wild4')];
  g.currentColor = 'blue';
  g.pendingDraw = 6; g.pendingKind = 'wild4';
  g.lastWild4 = { seatId: host.id, bluff: true, prevColor: 'red' };
  g.turnIdx = 1; g.phase = 'playing'; g.firstPlayDone = true; g.finishOrder = [];
  room.game = g;
  gr.room = room;
  const { ws, sent } = fakeWs();
  gr.bindSocket(ws, challenger);
  const before = stateSig(g);
  await gr.handle(ws, { type: 'challenge' });
  const errors = sent.map((s) => { try { return JSON.parse(s); } catch { return null; } })
    .filter((m) => m && m.type === 'error');
  check('challenge: room rejects a challenge message with an error',
    errors.length >= 1 && /challenge/i.test(errors[0].message || ''), JSON.stringify(errors[0] || null));
  check('challenge: no challenge_won/lost event in any frame sent back',
    !sent.some((s) => /challenge_(won|lost)/.test(s)));
  check('challenge: the rejected challenge leaves the game untouched', stateSig(g) === before);
  const snap = gr.snapshotFor(room, challenger, new Set());
  check('challenge: snapshot canChallenge is always false',
    snap.game && snap.game.canChallenge === false,
    'canChallenge=' + (snap.game && snap.game.canChallenge));
  check('challenge: snapshot still shows the pending +4 (6) the challenge would have answered',
    snap.game && snap.game.pendingDraw === 6,
    'pendingDraw=' + (snap.game && snap.game.pendingDraw));
}

// ================================================================ main
async function main() {
  await shopSection();
  fxSection();
  leakSection();
  engineSection();
  botSection();
  await roomSection();
  console.log(failures === 0
    ? `\nLAG-REGRESSION GUARD: ALL ${pass} CHECKS PASSED`
    : `\nLAG-REGRESSION GUARD: ${failures} CHECK(S) FAILED (${failedNames.join('; ')}) — ${pass} passed`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => {
  console.error('FAIL  harness error — ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
