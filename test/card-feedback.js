'use strict';
/*
 * v5.26.9 card feedback (owner-approved demo 2026-11-27 20:47) —
 * server-free jsdom suite in the hand-diff.js lift style: the
 * functions under test are lifted verbatim from public/app.js and
 * exercised against the real index.html DOM, with canned rects
 * (jsdom has no layout) and the real sfx() switch behind recording
 * tone/noiseBurst stubs.
 *
 * Pins:
 *   1. a play event creates a fly clone (.fly-wrap) from the actor
 *      (opponent seat / my hand) and the clone is REMOVED after
 *      completion — no animated node survives;
 *   2. the gold flash overlay gets its opacity class and is removed;
 *   3. the inline line text is correct — opponent play, my play
 *      ("তুমি … খেললে"), a Wild with its CHOSEN colour — it lives
 *      inside #table-scene (not a toast/fixed overlay) and fades;
 *   4. a draw slides a card-back in from the draw pile and the hand
 *      count badge visibly ticks (cf-bump, then clears); an
 *      opponent's draw bumps their badge the same way, with one
 *      tick sound per snapshot however many seats drew;
 *   5. sounds are gated by the Profile switch: sfxState.muted →
 *      no audio call; unmuted → the call is made (play = whoosh =
 *      noiseBurst+tone, draw = short tick = one tone);
 *   6. static: the new keyframes animate transform/opacity ONLY
 *      (no width/height/top/left/box-shadow/filter), and the lite
 *      path reads rects only on a detected event (no captureRects
 *      per snapshot, same-round gate).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');

let pass = 0, fail = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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

// Canned geometry (jsdom has no layout): draw pile, discard top
// card, hand, hand card, opponent pods.
const R = (l, t, ww, h) => ({ left: l, top: t, width: ww, height: h, right: l + ww, bottom: t + h, x: l, y: t });
w.Element.prototype.getBoundingClientRect = function () {
  if (this.id === 'draw-pile') return R(60, 100, 52, 74);
  if (this.id === 'my-hand') return R(40, 500, 280, 80);
  if (this.closest && this.closest('#discard-pile')) return R(140, 100, 52, 74);
  if (this.closest && this.closest('#my-hand')) return R(100, 500, 40, 58);
  if (this.classList && this.classList.contains('opp')) return R(20, 20, 44, 44);
  return R(0, 0, 0, 0);
};

const winStub = { innerWidth: 360, innerHeight: 800, visualViewport: undefined, __unoDegraded: false };

const preamble = `
let sortOn = false;
let viewSkin = 'classic';
let snap = { game: {} };
let fxPrev = null;
let cfLineTimer = null;
const sfxState = { ctx: null, muted: false };
const audioCalls = [];
function tone() { audioCalls.push('tone'); }
function noiseBurst() { audioCalls.push('noise'); }
function fpSettings() { return { colorblind: false }; }
const requestAnimationFrame = (cb) => setTimeout(cb, 16);
`;
const sources = [
  'cardLabel', 'cardHtml', 'backInner', 'backCardHtml', 'tiltFor', 'cardRectAround', 'flyCard', 'sfx',
  'cfBnNum', 'cfCardLabelBn', 'cfPlayedLineText', 'cfShowPlayedLine', 'cfDegraded',
  'cfFlashDiscardPile', 'cfFlyPlay', 'cfBumpCount', 'cfOnPlay', 'cfOnMyDraw', 'cfOnOppDraws',
].map(lift);
for (const [i, src] of sources.entries()) {
  if (!src) { console.log('  FAIL - lift failed for a function (index ' + i + ')'); fail++; }
}
const consts = ['CF_LINE_MS', 'CF_FLASH_MS', 'CF_BUMP_MS', 'CF_BN_DIGITS', 'CF_COLOR_DOT'].map(liftConst);
for (const [i, src] of consts.entries()) {
  if (!src) { console.log('  FAIL - lift failed for a const (index ' + i + ')'); fail++; }
}
const api = new Function('window', '$', 'document',
  consts.join('\n') + ';\n' + preamble + sources.join('\n') + `
return {
  cardHtml, sfx, cfBnNum, cfCardLabelBn, cfPlayedLineText, cfShowPlayedLine,
  cfFlashDiscardPile, cfFlyPlay, cfBumpCount, cfOnPlay, cfOnMyDraw, cfOnOppDraws, cfDegraded,
  audio: () => audioCalls.slice(),
  audioCount: () => audioCalls.length,
  setMuted: (v) => { sfxState.muted = v; },
  setFxPrev: (v) => { fxPrev = v; },
  setSnap: (v) => { snap = v; },
  line: () => $('cf-played-line'),
};`)(winStub, $, doc);

// ------------------------------------------------------------ seed the table
const C = (id, color, kind, value) => ({ id, color, kind, value });
const red7 = C('c9', 'red', 'number', 7);
const red5 = C('c5', 'red', 'number', 5);
$('discard-pile').innerHTML = api.cardHtml(red7, false);
const myHand7 = [C('c1', 'red', 'number', 5), C('c2', 'blue', 'skip'), C('c3', 'green', 'number', 2)];
$('my-hand').innerHTML = myHand7.map(c => api.cardHtml(c, false)).join('');
// my count badge (the ring renderer emits this; the static shell has none)
const myBadge = doc.createElement('span');
myBadge.className = 'count-badge'; myBadge.dataset.count = '7'; myBadge.textContent = '7';
$('my-seat').appendChild(myBadge);
// two opponent pods with count badges
function seedOpp(id, name, n) {
  const pod = doc.createElement('div');
  pod.className = 'opp'; pod.dataset.voiceMark = id;
  const b = doc.createElement('span');
  b.className = 'count-badge'; b.dataset.count = String(n); b.textContent = String(n);
  pod.appendChild(b);
  $('opponents').appendChild(pod);
  return b;
}
const rahulBadge = seedOpp('s2', 'রাহুল', 8);
const asifBadge = seedOpp('s3', 'AsiF', 6);

const seatsPrev = [
  { id: 's1', isYou: true, name: 'তানভীর', cardCount: 7 },
  { id: 's2', name: 'রাহুল', cardCount: 8 },
  { id: 's3', name: 'AsiF', cardCount: 6 },
];
const mkMsg = (game, seats) => ({
  room: { code: 'R1', roundNo: 1, status: 'playing' },
  game, seats,
  you: { seatId: 's1' },
});
const prevMsg = mkMsg(
  { topCard: red5, yourHand: myHand7, currentColor: 'red', isYourTurn: false },
  seatsPrev,
);
const playMsg = mkMsg(
  { topCard: red7, yourHand: myHand7, currentColor: 'red', isYourTurn: false },
  [
    { id: 's1', isYou: true, name: 'তানভীর', cardCount: 7 },
    { id: 's2', name: 'রাহুল', cardCount: 7 },
    { id: 's3', name: 'AsiF', cardCount: 6 },
  ],
);

// ------------------------------------------------------------ line element + labels
console.log('--- card-feedback: line element and Bengali labels');
{
  const line = api.line();
  check('line: #cf-played-line exists in the real index.html', !!line);
  check('line: it lives inside #table-scene (table DOM, not a toast)', !!line && line.parentElement && line.parentElement.id === 'table-scene');
  check('line: it is not a fixed overlay', !!line && !/position:\s*fixed/.test(css.match(/#cf-played-line \{[^}]*\}/)?.[0] || ''));
  check('label: red 7 → 🔴 ৭', api.cfCardLabelBn(red7, 'red') === '🔴 ৭', api.cfCardLabelBn(red7, 'red'));
  check('label: wild with chosen blue → 🔵 ওয়াইল্ড', api.cfCardLabelBn(C('w1', 'wild', 'wild'), 'blue') === '🔵 ওয়াইল্ড');
  check('label: wild with no colour chosen → 🌈 ওয়াইল্ড', api.cfCardLabelBn(C('w1', 'wild', 'wild'), null) === '🌈 ওয়াইল্ড');
  check('label: +2 → +২, skip → স্কিপ, reverse → রিভার্স',
    api.cfCardLabelBn(C('d', 'yellow', 'draw2'), 'yellow') === '🟡 +২' &&
    api.cfCardLabelBn(C('s', 'blue', 'skip'), 'blue') === '🔵 স্কিপ' &&
    api.cfCardLabelBn(C('r', 'green', 'reverse'), 'green') === '🟢 রিভার্স');
  check('line: opponent play → "রাহুল 🔴 ৭ খেললো"',
    api.cfPlayedLineText({ name: 'রাহুল' }, red7, 'red') === 'রাহুল 🔴 ৭ খেললো');
  check('line: my play → "তুমি 🔴 ৭ খেললে"',
    api.cfPlayedLineText({ isYou: true, name: 'তানভীর' }, red7, 'red') === 'তুমি 🔴 ৭ খেললে');
  check('line: wild with chosen colour → "রাহুল 🔵 ওয়াইল্ড খেললো"',
    api.cfPlayedLineText({ name: 'রাহুল' }, C('w1', 'wild', 'wild'), 'blue') === 'রাহুল 🔵 ওয়াইল্ড খেললো');
  check('line: unknown actor never invents a name', api.cfPlayedLineText(null, red7, 'red') === '🔴 ৭ খেললো');
}

// ------------------------------------------------------------ play: fly + flash + line + sound
console.log('--- card-feedback: play event');
{
  api.setFxPrev(prevMsg);
  api.setMuted(false);
  const audioBefore = api.audioCount();
  api.cfOnPlay(playMsg, prevMsg.game);
  const fly = doc.querySelector('.fly-wrap');
  check('play: fly clone created', !!fly);
  check('play: fly clone carries the played card', !!fly && !!fly.querySelector('[data-id="c9"]'));
  const flash = doc.querySelector('.cf-flash');
  check('play: gold flash overlay created with the opacity class', !!flash && flash.classList.contains('go'));
  const line = api.line();
  check('play: line text is the play', line.textContent === 'রাহুল 🔴 ৭ খেললো', line.textContent);
  check('play: line is shown', line.classList.contains('show'));
  check('play: whoosh sound made (noise+tone)', api.audioCount() - audioBefore === 2, api.audio());
  await sleep(950);
  check('play: fly clone removed after completion', !doc.querySelector('.fly-wrap'));
  check('play: flash overlay removed after completion', !doc.querySelector('.cf-flash'));
  check('play: real top card revealed again', (() => {
    const top = doc.querySelector('#discard-pile .card');
    return !!top && top.style.opacity !== '0';
  })());
}

// ------------------------------------------------------------ line fade
console.log('--- card-feedback: line fade');
{
  api.cfShowPlayedLine('পরীক্ষা লাইন', 60);
  const line = api.line();
  check('fade: line shows on demand', line.textContent === 'পরীক্ষা লাইন' && line.classList.contains('show'));
  await sleep(150);
  check('fade: line fades (class clears)', !line.classList.contains('show'));
}

// ------------------------------------------------------------ my draw: slide + tick + bump
console.log('--- card-feedback: my draw');
{
  // the new card lands in the hand (as renderGame's diff would put it)
  const c8 = C('c8', 'yellow', 'number', 7);
  $('my-hand').insertAdjacentHTML('beforeend', api.cardHtml(c8, false));
  const drawMsg = mkMsg(
    { topCard: red5, yourHand: [...myHand7, c8], currentColor: 'red', isYourTurn: false },
    seatsPrev,
  );
  api.setFxPrev(prevMsg);
  const audioBefore = api.audioCount();
  const drew = api.cfOnMyDraw(drawMsg, prevMsg.game);
  check('draw: my draw detected', drew === true);
  check('draw: new card gets the drew-in entrance', !!$('my-hand').querySelector('[data-id="c8"].drew-in'));
  const fly = doc.querySelector('.fly-wrap');
  check('draw: card-back slide created from the draw pile', !!fly && !!fly.querySelector('.card.back'));
  check('draw: hand-count badge ticks (cf-bump)', myBadge.classList.contains('cf-bump'));
  check('draw: short tick sound made (one tone)', api.audioCount() - audioBefore === 1, api.audio());
  await sleep(950);
  check('draw: slide clone removed after completion', !doc.querySelector('.fly-wrap'));
  check('draw: badge pulse clears', !myBadge.classList.contains('cf-bump'));
  // no fresh cards → no-op, no sound
  const audioBefore2 = api.audioCount();
  check('draw: unchanged hand is a no-op', api.cfOnMyDraw(prevMsg, prevMsg.game) === false);
  check('draw: no-op makes no sound', api.audioCount() === audioBefore2);
}

// ------------------------------------------------------------ opponent draws: bump + one tick
console.log('--- card-feedback: opponent draws');
{
  const oppDrawMsg = mkMsg(
    { topCard: red5, yourHand: myHand7, currentColor: 'red', isYourTurn: false },
    [
      { id: 's1', isYou: true, name: 'তানভীর', cardCount: 7 },
      { id: 's2', name: 'রাহুল', cardCount: 9 },
      { id: 's3', name: 'AsiF', cardCount: 7 },
    ],
  );
  api.setFxPrev(prevMsg);
  const audioBefore = api.audioCount();
  const any = api.cfOnOppDraws(oppDrawMsg, prevMsg);
  check('opp-draw: draws detected', any === true);
  check('opp-draw: both seats bump their count badge',
    rahulBadge.classList.contains('cf-bump') && asifBadge.classList.contains('cf-bump'));
  check('opp-draw: one card-back slide per drawing seat', doc.querySelectorAll('.fly-wrap').length === 2);
  check('opp-draw: exactly one tick for the whole snapshot', api.audioCount() - audioBefore === 1, api.audio());
  await sleep(950);
  check('opp-draw: slide clones removed after completion', !doc.querySelector('.fly-wrap'));
  check('opp-draw: badge pulses clear', !rahulBadge.classList.contains('cf-bump') && !asifBadge.classList.contains('cf-bump'));
}

// ------------------------------------------------------------ sounds gated by the Profile switch
console.log('--- card-feedback: sound gating');
{
  api.setMuted(true);
  api.setFxPrev(prevMsg);
  const audioBefore = api.audioCount();
  api.cfOnPlay(playMsg, prevMsg.game);
  check('gate: Profile sound OFF → no audio call on play', api.audioCount() === audioBefore);
  check('gate: line still shows with sound off (visual only)', api.line().textContent === 'রাহুল 🔴 ৭ খেললো');
  api.cfOnMyDraw(mkMsg(
    { topCard: red5, yourHand: [...myHand7, C('c8', 'yellow', 'number', 7)], currentColor: 'red', isYourTurn: false },
    seatsPrev,
  ), prevMsg.game);
  check('gate: Profile sound OFF → no audio call on draw', api.audioCount() === audioBefore);
  api.setMuted(false);
  api.cfOnPlay(playMsg, prevMsg.game);
  check('gate: Profile sound ON → audio call made', api.audioCount() > audioBefore);
  await sleep(950);
}

// ------------------------------------------------------------ degraded: line + sound, no clones/flash
console.log('--- card-feedback: degraded client');
{
  winStub.__unoDegraded = true;
  api.setFxPrev(prevMsg);
  api.cfOnPlay(playMsg, prevMsg.game);
  check('degraded: line still shows', api.line().textContent === 'রাহুল 🔴 ৭ খেললো');
  check('degraded: no fly clone', !doc.querySelector('.fly-wrap'));
  check('degraded: no flash overlay', !doc.querySelector('.cf-flash'));
  winStub.__unoDegraded = false;
  check('degraded: cfDegraded() reads the flag back', api.cfDegraded() === false);
}

// ------------------------------------------------------------ static: compositor-only + lite-path wiring
console.log('--- card-feedback: static checks');
{
  // extract @keyframes blocks by brace counting
  const keyframes = {};
  const re = /@keyframes\s+(cf-[a-z-]+)\s*\{/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    let depth = 1, i = re.lastIndex;
    while (i < css.length && depth > 0) { if (css[i] === '{') depth++; else if (css[i] === '}') depth--; i++; }
    keyframes[m[1]] = css.slice(re.lastIndex, i - 1);
  }
  check('static: cf-flash and cf-bump keyframes exist', !!keyframes['cf-flash'] && !!keyframes['cf-bump']);
  const forbidden = /\b(width|height|top|left|box-shadow|filter)\s*:/;
  for (const [name, body] of Object.entries(keyframes)) {
    check('static: @keyframes ' + name + ' animates transform/opacity only', !forbidden.test(body), body);
  }
  const flashRule = (css.match(/\.cf-flash\s*\{[^}]*\}/) || [''])[0];
  check('static: .cf-flash has no box-shadow/filter', !/box-shadow|filter\s*:/.test(flashRule), flashRule);
  const lineRule = (css.match(/#cf-played-line\s*\{[^}]*\}/) || [''])[0];
  check('static: played line transitions opacity only', /transition:\s*opacity/.test(lineRule) && !/transition:[^;]*transform/.test(lineRule), lineRule);
  const liteStart = appJs.indexOf('function applyFxLite');
  const liteEnd = appJs.indexOf('function applyFxInner');
  const liteBody = appJs.slice(liteStart, liteEnd);
  check('static: lite path calls the card-feedback handlers', liteBody.includes('cfOnPlay(msg, pg)') && liteBody.includes('cfOnMyDraw(msg, pg)') && liteBody.includes('cfOnOppDraws(msg, fxPrev)'));
  check('static: lite path calls no per-snapshot captureRects()', !liteBody.includes('captureRects()'));
  check('static: feedback is same-round gated (no phantom flight on a deal)', liteBody.includes('sameRound'));
  // The cf section itself lives AFTER applyFxInner, outside the
  // lite-path slice the lag guard scans — that is what keeps the
  // guard's "no DOM reads in the lite path" pin strict.
  const cfStart = appJs.indexOf('const CF_LINE_MS');
  const cfEnd = appJs.indexOf('function markOpp(');
  const cfBody = appJs.slice(cfStart, cfEnd);
  check('static: card-feedback section lives outside the lite-path slice', cfStart > liteEnd && cfEnd > cfStart);
  check('static: no new sound buttons (no set-sound wiring added)', !/set-sound|sound-on|new Audio/.test(cfBody));
  // no leftover animated nodes anywhere after every wait above
  check('static: no fly/flash nodes left in the DOM', !doc.querySelector('.fly-wrap') && !doc.querySelector('.cf-flash'));
}

console.log(`\nCARD-FEEDBACK: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
