'use strict';
/*
 * v5.26.9-DIFF (lag fix #1) — snapshot diffing for #my-hand, the
 * turn-order bar and the discard pile, plus the fitGameScene rect
 * cache. Server-free jsdom suite in the game-fit.js lift style:
 * the functions under test are lifted verbatim from public/app.js
 * and exercised against the real index.html DOM.
 *
 * Pins:
 *   1. handSig covers everything cardHtml bakes in (legality, turn,
 *      phase, skin, sort, hardcore, colourblind, drew card, round);
 *   2. an unchanged snapshot SKIPS the hand (same elements, 0 nodes
 *      built); a changed snapshot DIFFS it (unchanged cards reused
 *      in place by identity, only changed cards rebuilt);
 *   3. NO per-card listeners are ever bound (leak-guard delegation
 *      owns events; listenersBound stays 0);
 *   4. the turn-order bar and discard pile get the same
 *      signature-guard + keyed-diff treatment (incl. the UNO-tick
 *      text surviving a bar reuse, and the pile's top-first order
 *      with hashed poses);
 *   5. fitGameScene runs exactly ONCE per snapshot (one call site
 *      in renderGame; the applyFxInner duplicate is gone) and its
 *      rect cache skips the getBoundingClientRect pass on an
 *      unchanged geometry, re-measuring when the geometry moves.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

const lift = (name) => {
  const m = appJs.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
  return m ? m[0] : null;
};
const liftConst = (name) => {
  const m = appJs.match(new RegExp('const ' + name + ' = [^;]+;'));
  return m ? m[0] : null;
};

const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
const w = dom.window;
const doc = w.document;
const $ = (id) => doc.getElementById(id);
const winStub = { innerWidth: 360, innerHeight: 800, visualViewport: undefined };

const preamble = `
let sortOn = false;
let viewSkin = 'classic';
let snap = { game: {} };
let lastHandSig = null, lastBarSig = null, lastPileSig = null;
let lastTobSig = null, lastDiscardSig = null; // merged v5.26.9: tobSig/discardSig pre-guards
function levelForPlayerId() { return null; } // tobSig stub: test seats carry no level
let fitCache = null;
function fpSettings() { return { colorblind: false }; }
function avatarHtml(s) { return '<span class="avatar">AV' + s.id + '</span>'; }
function ringFitClamp(sceneW, sceneH, n) { return { d: 40, pileH: 96, rx: 120, ry: 80, shiftUp: 0 }; }
`;
const sources = [
  'cardLabel', 'cardHtml', 'tiltFor', 'scatterFor', 'esc',
  'handDiffStats', 'handSig', 'renderHandDiff', 'mkElFromHtml',
  'turnOrderSeats', 'tobSig', 'paintTurnOrderBar', 'discardSig', 'paintDiscardPile',
  'fitHandCardWidth', 'fitPileHeight', 'handAvailPx',
  'fitGeometryKey', 'fitHandWidth', 'fitGameScene',
].map(lift);
for (const [i, src] of sources.entries()) {
  if (!src) { console.log('  FAIL - lift failed for a function (index ' + i + ')'); fail++; }
}
const api = new Function('window', '$', 'document',
  liftConst('SCENE_FIT_MIN') + ';\n' + preamble + sources.join('\n') + `
return {
  handSig, renderHandDiff, paintDiscardPile, paintTurnOrderBar, handDiffStats,
  fitGameScene, fitHandWidth, fitGeometryKey, cardHtml,
  stats: () => window.__handDiffStats,
  getLastHandSig: () => lastHandSig, setLastHandSig: (v) => { lastHandSig = v; },
  getLastBarSig: () => lastBarSig, getLastPileSig: () => lastPileSig,
  setSort: (v) => { sortOn = v; }, setSkin: (v) => { viewSkin = v; },
  setSnap: (v) => { snap = v; },
};`)(winStub, $, doc);

// Mirrors renderGame's hand block verbatim (guard → intro rebuild /
// skip / diff; buzz + intro-hidden live outside it in renderGame).
function renderHandGuarded(handCards, legal, hardcore, drewCardId, g, roomCode, roundNo, intro) {
  const st = api.stats() || api.handDiffStats();
  const sig = api.handSig(handCards, legal, hardcore, drewCardId, g, roomCode, roundNo);
  if (intro) {
    // intro path rebuilds via innerHTML exactly as renderGame does
    $('my-hand').innerHTML = handCards.map(c => api.cardHtml(c, hardcore ? null : legal.has(c.id), drewCardId === c.id)).join('');
    st.fullRebuilds++; st.cardsRebuilt += handCards.length; api.setLastHandSig(null);
    return 'full';
  }
  if (sig === api.getLastHandSig()) { st.skips++; return 'skip'; }
  api.renderHandDiff(handCards, legal, hardcore, drewCardId);
  api.setLastHandSig(sig);
  return 'diff';
}

const C = (id, color, kind, value) => ({ id, color, kind, value });
const hand8 = [
  C('c1', 'red', 'number', 5), C('c2', 'red', 'number', 9), C('c3', 'blue', 'skip'),
  C('c4', 'green', 'number', 2), C('c5', 'yellow', 'draw2'), C('c6', 'blue', 'number', 0),
  C('c7', 'wild', 'wild'), C('c8', 'green', 'reverse'),
];
const g0 = { isYourTurn: false, phase: 'playing', drewCardId: null };
const legal0 = new Set(['c1', 'c4']);

// ------------------------------------------------------------ hand: signature
console.log('--- hand-diff: signature');
{
  const s1 = api.handSig(hand8, legal0, false, null, g0, 'ROOM1', 1);
  const s2 = api.handSig(hand8, legal0, false, null, g0, 'ROOM1', 1);
  check('hand: identical inputs give an identical signature', s1 === s2);
  check('hand: legality change changes the signature',
    api.handSig(hand8, new Set(['c1']), false, null, g0, 'ROOM1', 1) !== s1);
  check('hand: turn flip changes the signature',
    api.handSig(hand8, legal0, false, null, { ...g0, isYourTurn: true }, 'ROOM1', 1) !== s1);
  check('hand: drew-card change changes the signature',
    api.handSig(hand8, legal0, false, 'c2', g0, 'ROOM1', 1) !== s1);
  check('hand: phase change changes the signature',
    api.handSig(hand8, legal0, false, null, { ...g0, phase: 'finished' }, 'ROOM1', 1) !== s1);
  check('hand: round change changes the signature',
    api.handSig(hand8, legal0, false, null, g0, 'ROOM1', 2) !== s1);
  check('hand: hardcore change changes the signature',
    api.handSig(hand8, legal0, true, null, g0, 'ROOM1', 1) !== s1);
  check('hand: card order change changes the signature',
    api.handSig([...hand8].reverse(), legal0, false, null, g0, 'ROOM1', 1) !== s1);
}

// ------------------------------------------------------------ hand: skip / diff
console.log('--- hand-diff: skip and keyed diff');
{
  const handEl = $('my-hand');
  handEl.innerHTML = '';
  const before = api.handDiffStats();
  check('hand: stats start at zero',
    before.skips === 0 && before.diffs === 0 && before.cardsRebuilt === 0 && before.listenersBound === 0);
  renderHandGuarded(hand8, legal0, false, null, g0, 'ROOM1', 1, false);
  let st = api.stats();
  check('hand: first render diffs and rebuilds every card',
    st.diffs === 1 && st.cardsRebuilt === 8 && st.cardsReused === 0, st);
  check('hand: 8 cards in server order', handEl.querySelectorAll('.card').length === 8 &&
    [...handEl.querySelectorAll('.card')].map(el => el.dataset.id).join(',') === 'c1,c2,c3,c4,c5,c6,c7,c8');
  const first = handEl.querySelector('.card');
  const r2 = renderHandGuarded(hand8, legal0, false, null, g0, 'ROOM1', 1, false);
  st = api.stats();
  check('hand: identical snapshot skips (guard)', r2 === 'skip' && st.skips === 1, st);
  check('hand: skipped render touches no element', handEl.querySelector('.card') === first);
  // legality flip on c2 only: 1 rebuilt, 7 reused, first card identical
  const legal1 = new Set(['c1', 'c2', 'c4']);
  renderHandGuarded(hand8, legal1, false, null, g0, 'ROOM1', 1, false);
  st = api.stats();
  check('hand: legality flip rebuilds only the flipped card',
    st.cardsRebuilt === 9 && st.cardsReused === 7 && st.diffs === 2, st);
  check('hand: untouched first card is the same element', handEl.querySelector('.card') === first);
  check('hand: flipped card is now playable',
    handEl.querySelector('[data-id="c2"]').classList.contains('playable'));
  const allEls = [...handEl.querySelectorAll('.card')]; // post-flip elements
  // play c3: removed, the rest reused in place
  const hand7 = hand8.filter(c => c.id !== 'c3');
  renderHandGuarded(hand7, legal1, false, null, g0, 'ROOM1', 1, false);
  st = api.stats();
  check('hand: played card removed, rest reused (0 rebuilt)',
    st.cardsRemoved === 1 && st.cardsRebuilt === 9 && st.cardsReused === 14, st);
  check('hand: order after play', [...handEl.querySelectorAll('.card')].map(el => el.dataset.id).join(',') === 'c1,c2,c4,c5,c6,c7,c8');
  check('hand: surviving cards keep their elements',
    allEls.filter(el => el.dataset.id !== 'c3').every(el => el.isConnected));
  // draw c9: 1 rebuilt, rest reused
  const hand8b = [...hand7, C('c9', 'yellow', 'number', 7)];
  renderHandGuarded(hand8b, legal1, false, null, g0, 'ROOM1', 1, false);
  st = api.stats();
  check('hand: drawn card built, rest reused',
    st.cardsRebuilt === 10 && st.cardsReused === 21, st);
  // sort toggle (reverse order): 0 rebuilt, all reused, order flipped
  const sorted = [...hand8b].reverse();
  renderHandGuarded(sorted, legal1, false, null, g0, 'ROOM1', 1, false);
  st = api.stats();
  check('hand: reorder rebuilds nothing, reuses everything',
    st.cardsRebuilt === 10 && st.cardsReused === 29, st);
  check('hand: DOM order follows the sort',
    [...handEl.querySelectorAll('.card')].map(el => el.dataset.id).join(',') === 'c9,c8,c7,c6,c5,c4,c2,c1');
  // Rebuilt card that ALSO moves: play c9 (removes it, shifting the
  // hand) while c8 becomes playable (its HTML changes, so it must be
  // rebuilt) — the rebuilt card must land at its NEW index, not at
  // the old card's position (prototype flaw, caught by this suite).
  const c8Before = handEl.querySelector('[data-id="c8"]');
  const legal2 = new Set(['c1', 'c2', 'c4', 'c8']);
  const handAfterPlay = [C('c8', 'green', 'reverse'), C('c7', 'wild', 'wild'), C('c6', 'blue', 'number', 0),
    C('c5', 'yellow', 'draw2'), C('c4', 'green', 'number', 2), C('c2', 'red', 'number', 9), C('c1', 'red', 'number', 5)];
  renderHandGuarded(handAfterPlay, legal2, false, null, g0, 'ROOM1', 1, false);
  st = api.stats();
  check('hand: rebuilt-and-moved card lands at its new index',
    [...handEl.querySelectorAll('.card')].map(el => el.dataset.id).join(',') === 'c8,c7,c6,c5,c4,c2,c1',
    [...handEl.querySelectorAll('.card')].map(el => el.dataset.id).join(','));
  check('hand: moved card was rebuilt (new element)',
    handEl.querySelector('[data-id="c8"]') !== c8Before);
  check('hand: no per-card listener was ever bound', st.listenersBound === 0, st);
  // intro bypass: full rebuild + sig cleared (next render diffs, not skips)
  const introSig = api.getLastHandSig();
  const rIntro = renderHandGuarded(hand8b, legal1, false, null, g0, 'ROOM1', 1, true);
  st = api.stats();
  check('hand: intro forces a full rebuild', rIntro === 'full' && st.fullRebuilds === 1, st);
  check('hand: intro clears the signature', api.getLastHandSig() === null && introSig !== null);
}

// ------------------------------------------------------------ turn-order bar
console.log('--- hand-diff: turn-order bar');
{
  const bar = $('turn-order-bar');
  const seats = (cur) => [
    { id: 's1', name: 'Asha', isCurrent: cur === 0 },
    { id: 's2', name: 'Babu', isCurrent: cur === 1 },
    { id: 's3', name: 'Chaya', isCurrent: cur === 2 },
    { id: 's4', name: 'Dipu', isCurrent: cur === 3 },
  ];
  const msgFor = (cur, unoSeat) => ({
    room: { code: 'ROOM1' },
    game: { phase: 'playing', direction: 1, unoWindow: unoSeat ? { seatId: unoSeat } : null, finishOrder: [] },
    seats: seats(cur),
  });
  api.paintTurnOrderBar(msgFor(0, null));
  let st = api.stats();
  check('bar: first paint diffs', st.barDiffs === 1, st);
  check('bar: 4 entries + 3 arrows', bar.querySelectorAll('.tob-entry').length === 4 &&
    bar.querySelectorAll('.tob-arrow').length === 3);
  check('bar: first entry is current', bar.querySelector('.tob-entry.cur').dataset.seat === 's1');
  const firstEntry = bar.querySelector('.tob-entry');
  // s4 stays a plain entry through the rotation (pos 3 → pos 2), so
  // its element must survive the turn advance untouched.
  const entryS4 = [...bar.querySelectorAll('.tob-entry')].find(el => el.dataset.seat === 's4');
  api.paintTurnOrderBar(msgFor(0, null));
  st = api.stats();
  check('bar: identical snapshot skips', st.barSkips === 1, st);
  check('bar: skipped paint touches no element', bar.querySelector('.tob-entry') === firstEntry);
  // turn advances to s2: the row ROTATES (s2 first) and cur/nxt
  // classes move — s4's entry is unchanged, so it is reused in place
  api.paintTurnOrderBar(msgFor(1, null));
  st = api.stats();
  check('bar: turn advance diffs', st.barDiffs === 2, st);
  check('bar: untouched seat keeps its element',
    [...bar.querySelectorAll('.tob-entry')].find(el => el.dataset.seat === 's4') === entryS4);
  check('bar: new current is s2', bar.querySelector('.tob-entry.cur').dataset.seat === 's2');
  // UNO window on s3: only that entry changes (tick text survives reuse)
  const unoChip = [...bar.querySelectorAll('.tob-entry')].find(el => el.dataset.seat === 's3');
  api.paintTurnOrderBar(msgFor(1, 's3'));
  const unoAfter = [...bar.querySelectorAll('.tob-entry')].find(el => el.dataset.seat === 's3');
  check('bar: UNO window adds the countdown mark', !!unoAfter.querySelector('[data-uno-count]'));
  unoAfter.querySelector('[data-uno-count]').textContent = '⏱ 4'; // the 100ms tick
  api.paintTurnOrderBar(msgFor(1, 's3')); // identical snapshot → skip, tick text kept
  check('bar: skipped paint keeps the ticking countdown',
    [...bar.querySelectorAll('.tob-entry')].find(el => el.dataset.seat === 's3')
      .querySelector('[data-uno-count]').textContent === '⏱ 4');
  check('bar: UNO entry was rebuilt once for the window', unoAfter !== unoChip);
  // <2 players → hidden + empty; repeat → skip
  api.paintTurnOrderBar({ room: { code: 'ROOM1' }, game: { phase: 'playing', direction: 1, unoWindow: null, finishOrder: [] }, seats: seats(0).slice(0, 1) });
  check('bar: single player hides and empties the bar',
    bar.classList.contains('hidden') && bar.innerHTML === '');
  const skipsBefore = api.stats().barSkips;
  api.paintTurnOrderBar({ room: { code: 'ROOM1' }, game: { phase: 'playing', direction: 1, unoWindow: null, finishOrder: [] }, seats: seats(0).slice(0, 1) });
  check('bar: hidden state skips too', api.stats().barSkips === skipsBefore + 1);
}

// ------------------------------------------------------------ discard pile
console.log('--- hand-diff: discard pile');
{
  const pile = $('discard-pile');
  const top1 = C('p1', 'red', 'number', 3);
  const under = [C('p2', 'blue', 'number', 7), C('p3', 'green', 'skip'), C('p4', 'yellow', 'number', 1)];
  const gPile = (top, rest) => ({ discardTop: [...rest, top], topCard: top });
  api.paintDiscardPile(gPile(top1, under), {});
  let st = api.stats();
  check('pile: first paint diffs', st.pileDiffs === 1, st);
  const els = [...pile.querySelectorAll('.card')];
  // DOM order is top first, then the under-cards newest-to-oldest
  // (the old innerHTML build's order, preserved by the diff).
  check('pile: 4 cards, top first, under-cards newest-to-oldest',
    els.length === 4 && els.map(el => el.dataset.id).join(',') === 'p1,p4,p3,p2');
  check('pile: top card carries the tilt transform',
    els[0].style.transform.startsWith('rotate('), els[0].style.transform);
  check('pile: under-cards are scattered (translate + rotate)',
    els.slice(1).every(el => el.style.transform.startsWith('translate(')));
  check('pile: under-cards carry pile-under', els.slice(1).every(el => el.classList.contains('pile-under')));
  check('pile: top card is not pile-under', !els[0].classList.contains('pile-under'));
  api.paintDiscardPile(gPile(top1, under), {});
  st = api.stats();
  check('pile: identical snapshot skips', st.pileSkips === 1, st);
  check('pile: skipped paint touches no element',
    [...pile.querySelectorAll('.card')].every((el, i) => el === els[i]));
  // new top card p5: every surviving card slides one depth deeper
  // (new pose → rebuilt) and the oldest drops out of the window
  const top2 = C('p5', 'blue', 'draw2');
  api.paintDiscardPile(gPile(top2, [top1, ...under].slice(0, 3)), {});
  st = api.stats();
  check('pile: new top diffs', st.pileDiffs === 2, st);
  const els2 = [...pile.querySelectorAll('.card')];
  check('pile: window slides (new top first, oldest out)',
    els2.map(el => el.dataset.id).join(',') === 'p5,p3,p2,p1');
  check('pile: new top is a fresh element', els2[0] !== els[0]);
  check('pile: slid-under old top is rebuilt for its new pose', els2[3] !== els[0]);
  api.paintDiscardPile(null, {});
  check('pile: no game empties the pile', pile.querySelectorAll('.card').length === 0);
  const pileSkips = api.stats().pileSkips;
  api.paintDiscardPile(null, {});
  check('pile: empty state skips too', api.stats().pileSkips === pileSkips + 1);
}

// ------------------------------------------------------------ static pins
console.log('--- hand-diff: static pins on app.js');
{
  check('static: no per-card binder ported (bindHandCard absent)',
    !appJs.includes('bindHandCard(') || !/function bindHandCard/.test(appJs));
  check('static: #my-hand innerHTML rebuilt only in the intro branch',
    (appJs.match(/\$\('my-hand'\)\.innerHTML/g) || []).length === 1);
  check('static: renderGame calls fitGameScene exactly once',
    (() => {
      const m = appJs.match(/function renderGame\(msg\) \{[\s\S]*?\n\}/);
      return m && (m[0].match(/fitGameScene(?:ForSnapshot)?\(/g) || []).length === 1;
    })());
  check('static: applyFxInner has no fitGameScene call left',
    (() => {
      const m = appJs.match(/function applyFxInner\(msg\) \{[\s\S]*?\n\}/);
      if (!m) return false;
      const code = m[0].replace(/\/\/.*$/gm, ''); // the removal note mentions the name
      return !/fitGameScene\(/.test(code);
    })());
  check('static: buzz(35) stays outside the hand guard (after the diff)',
    /renderHandDiff\(handCards, legal, hardcore, g\.drewCardId\);\s*lastHandSig = sig;\s*\}\s*if \(g\.isYourTurn && !wasYourTurn\) buzz\(35\);/.test(appJs));
  check('static: counters exist on window.__handDiffStats',
    appJs.includes('window.__handDiffStats') && appJs.includes('barSkips') && appJs.includes('pileSkips'));
  check('static: runIntro clears leftover confetti (M8 — a fast re-deal must not inherit the previous win burst)',
    /function runIntro\(msg\) \{[\s\S]{0,900}?confetti/.test(appJs) && /function runIntro\(msg\) \{[\s\S]{0,900}?fxConfettiTimer/.test(appJs));
}

// ------------------------------------------------------------ fit rect cache
console.log('--- hand-diff: fitGameScene rect cache');
{
  const view = $('view-game');
  const scene = $('table-scene');
  const handEl = $('my-hand');
  view.classList.remove('hidden');
  handEl.innerHTML = Array.from({ length: 7 }, () => '<div class="card"></div>').join('');
  Object.defineProperty(view, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(scene, 'clientWidth', { value: 360, configurable: true });
  Object.defineProperty(scene, 'clientHeight', { value: 210, configurable: true });
  Object.defineProperty(handEl, 'clientWidth', { value: 360, configurable: true });
  let rectCalls = 0;
  const countRect = (el) => {
    const orig = el.getBoundingClientRect.bind(el);
    el.getBoundingClientRect = (...a) => { rectCalls++; return orig(...a); };
  };
  view.getBoundingClientRect = () => ({ top: 0, left: 0, width: 360, height: 800, bottom: 800, right: 360 });
  handEl.getBoundingClientRect = () => ({ top: 500, left: 0, width: 360, height: 140, bottom: 640, right: 360 });
  countRect(view); countRect(handEl);
  const chatEl = $('chat-panel-game');
  if (chatEl) { chatEl.getBoundingClientRect = () => ({ top: 660, left: 0, width: 360, height: 100, bottom: 760, right: 360 }); countRect(chatEl); }
  api.fitGameScene(4);
  const firstCalls = rectCalls;
  const hw1 = handEl.style.getPropertyValue('--hw');
  const pileH1 = view.style.getPropertyValue('--pile-h');
  check('fit: first call measures rects', firstCalls > 0 && !!hw1 && !!pileH1, { firstCalls, hw1, pileH1 });
  api.fitGameScene(4);
  check('fit: identical geometry re-measures nothing (cache hit)', rectCalls === firstCalls, { rectCalls, firstCalls });
  check('fit: cached values are unchanged',
    handEl.style.getPropertyValue('--hw') === hw1 && view.style.getPropertyValue('--pile-h') === pileH1);
  // hand grows 7 → 8: fitHandWidth measures once for the new count,
  // then no-ops
  handEl.innerHTML = Array.from({ length: 8 }, () => '<div class="card"></div>').join('');
  const callsBeforeWidth = rectCalls;
  api.fitHandWidth();
  check('fit: fitHandWidth measures once when the count moves', rectCalls > callsBeforeWidth,
    { rectCalls, callsBeforeWidth });
  const callsAfterWidth = rectCalls;
  api.fitHandWidth();
  check('fit: fitHandWidth is a no-op once the count is fitted', rectCalls === callsAfterWidth);
  // seat-count change invalidates the cache
  api.fitGameScene(6);
  check('fit: seat-count change re-measures', rectCalls > callsAfterWidth);
}

console.log(`\nHAND-DIFF: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
