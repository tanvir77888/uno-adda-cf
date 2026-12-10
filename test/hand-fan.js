'use strict';
/*
 * v5.26.10 hand fan stagger (owner-approved demo scene 4, 2026-11-28
 * 05:04) — server-free jsdom suite in the card-feedback.js lift style:
 * vwFanStagger + cfOnMyDraw are lifted verbatim from public/app.js
 * and exercised against the real index.html DOM.
 *
 * Pins:
 *   1. the stagger is the SETTLE after the draw slide: a fresh card
 *      gets .drew-in at once (cfOnMyDraw) and .vw-fan-in only after
 *      .drew-in finishes (~380 ms), staggered ~0.18 s per card;
 *   2. reused cards NEVER animate: a snapshot with no fresh ids is a
 *      no-op, and an unchanged hand gains no fan class on any card;
 *   3. the fan fans OUT: the leftmost card starts rotated left
 *      (--vw-fan-rot negative), the rightmost rotated right;
 *   4. the class + inline var are cleaned up after the settle (the
 *      animationend fallback timer — jsdom runs no CSS engine, so
 *      the fallback is what clears it here);
 *   5. degraded clients schedule nothing (cfDegraded() gate);
 *   6. a card that leaves the hand while its settle is queued is
 *      never animated (detached/wrong-node guard);
 *   7. static: the fan keyframes animate transform ONLY (no
 *      margin-bottom like the demo wart, no width/height/top/left/
 *      box-shadow/filter), no infinite, and the F10 degrade
 *      kill-switch (html.uno-degraded-3 + animation: none) exists.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const fanCss = fs.readFileSync(path.join(pub, 'visual-wow-fan.css'), 'utf8');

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

const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
const w = dom.window;
const doc = w.document;
const $ = (id) => doc.getElementById(id);
const winStub = { innerWidth: 360, innerHeight: 800, visualViewport: undefined, __unoDegraded: false };

const preamble = `
const sfxCalls = [];
function sfx() { sfxCalls.push('sfx'); }
function flyCard() { return true; }
function backCardHtml() { return '<div class="card back"></div>'; }
function cfBumpCount() {}
`;
const sources = ['cfDegraded', 'vwFanStagger', 'cfOnMyDraw'].map(lift);
for (const [i, src] of sources.entries()) {
  if (!src) { console.log('  FAIL - lift failed for a function (index ' + i + ')'); fail++; }
}
const api = new Function('window', '$', 'document',
  preamble + sources.join('\n') + `
return {
  cfDegraded, vwFanStagger, cfOnMyDraw,
  setDegraded: (v) => { window.__unoDegraded = v; },
};`)(winStub, $, doc);

// ------------------------------------------------------------ seed the hand
const seedHand = (ids) => {
  $('my-hand').innerHTML = ids.map((id, i) =>
    '<div class="card red" data-id="' + id + '" data-kind="number">' + (i + 1) + '</div>').join('');
};
const cardEl = (id) => $('my-hand').querySelector('[data-id="' + id + '"]');

// ------------------------------------------------------------ static checks
console.log('--- hand-fan: static checks');
{
  check('static: vwFanStagger(newCardIds) exists in app.js', /function vwFanStagger\(newCardIds\)/.test(appJs));
  check('static: cfOnMyDraw calls vwFanStagger with the fresh ids',
    /vwFanStagger\(fresh\.map\(c => c\.id\)\)/.test(appJs));
  check('static: the call is typeof-guarded (verbatim lifts keep working)',
    /typeof vwFanStagger === 'function'/.test(appJs));
  check('static: visual-wow-fan.css exists and defines the fan keyframes',
    /@keyframes vw-fan-settle/.test(fanCss));
  const kf = fanCss.match(/@keyframes vw-fan-settle\s*\{([\s\S]*)\}/);
  const kfBody = kf ? kf[1] : '';
  // the checker strips comments before scanning — do the same, so
  // the word "infinite" in the header comment cannot false-positive
  const fanCssCode = fanCss.replace(/\/\*[\s\S]*?\*\//g, '');
  check('static: fan keyframes animate transform only (no margin/width/height/top/left/box-shadow/filter)',
    !/\b(margin-bottom|margin|width|height|top|left|box-shadow|filter)\s*:/.test(kfBody), kfBody);
  check('static: fan keyframes slide up with translateY, not margin-bottom',
    /translateY\(/.test(kfBody) && !/margin-bottom/.test(kfBody));
  check('static: no infinite in the shipped fan CSS (one-shot only)', !/infinite/.test(fanCssCode));
  check('static: F10 degrade kill-switch present (html.uno-degraded-3 + animation: none)',
    /html\.uno-degraded-3 #my-hand \.card\.vw-fan-in\s*\{\s*animation:\s*none/.test(fanCss));
  check('static: fan ends at the resting tilt (var(--tilt))', /rotate\(var\(--tilt/.test(kfBody));
  check('static: fan CSS has no toast/fx/sound hooks', !/toast\(|fx\.|sfx\(/.test(fanCss));
}

// ------------------------------------------------------------ settle timing + fan-out
console.log('--- hand-fan: settle timing and fan-out');
{
  seedHand(['c1', 'c2', 'c3', 'c4', 'c5']);
  api.vwFanStagger(['c1', 'c5']);
  check('timing: no fan class at once (settle waits for the draw slide)', !cardEl('c1').classList.contains('vw-fan-in'));
  await sleep(450);
  check('timing: first card fans in after ~380 ms', cardEl('c1').classList.contains('vw-fan-in'));
  check('timing: second card still waiting (staggered ~0.18 s apart)', !cardEl('c5').classList.contains('vw-fan-in'));
  check('fan-out: leftmost card starts rotated left', cardEl('c1').style.getPropertyValue('--vw-fan-rot') === '-5.0deg', cardEl('c1').style.getPropertyValue('--vw-fan-rot'));
  await sleep(250);
  check('timing: second card fans in ~0.18 s later', cardEl('c5').classList.contains('vw-fan-in'));
  check('fan-out: rightmost card starts rotated right', cardEl('c5').style.getPropertyValue('--vw-fan-rot') === '5.0deg', cardEl('c5').style.getPropertyValue('--vw-fan-rot'));
  check('fan-out: middle cards never got the class (only fresh ids)', !cardEl('c3').classList.contains('vw-fan-in'));
  await sleep(900);
  check('cleanup: fan class clears after the settle', !cardEl('c1').classList.contains('vw-fan-in') && !cardEl('c5').classList.contains('vw-fan-in'));
  check('cleanup: inline fan angle removed too', cardEl('c1').style.getPropertyValue('--vw-fan-rot') === '' && cardEl('c5').style.getPropertyValue('--vw-fan-rot') === '');
}

// ------------------------------------------------------------ draw integration: drew-in first, fan after, reused untouched
console.log('--- hand-fan: draw integration');
{
  seedHand(['c1', 'c2', 'c3']);
  const C = (id, color, kind, value) => ({ id, color, kind, value });
  const prevGame = { topCard: C('t', 'red', 'number', 5), yourHand: [C('c1', 'red', 'number', 1), C('c2', 'red', 'number', 2), C('c3', 'red', 'number', 3)] };
  const c8 = C('c8', 'yellow', 'number', 7);
  // the new card lands in the hand (as renderGame's diff would put it)
  $('my-hand').insertAdjacentHTML('beforeend', '<div class="card yellow" data-id="c8" data-kind="number">7</div>');
  const drawMsg = { game: { topCard: prevGame.topCard, yourHand: [...prevGame.yourHand, c8] } };
  const drew = api.cfOnMyDraw(drawMsg, prevGame);
  check('draw: my draw detected', drew === true);
  check('draw: new card gets the drew-in entrance at once', cardEl('c8').classList.contains('drew-in'));
  check('draw: no fan class yet (settle waits for the draw slide)', !cardEl('c8').classList.contains('vw-fan-in'));
  await sleep(500);
  check('draw: fresh card fans in after the draw slide', cardEl('c8').classList.contains('vw-fan-in'));
  check('draw: reused cards never fan', !cardEl('c1').classList.contains('vw-fan-in') && !cardEl('c2').classList.contains('vw-fan-in') && !cardEl('c3').classList.contains('vw-fan-in'));
  await sleep(900);
  check('draw: fan class clears after the settle', !cardEl('c8').classList.contains('vw-fan-in'));
  // unchanged hand → no-op, no fan anywhere
  const noDraw = api.cfOnMyDraw({ game: { topCard: prevGame.topCard, yourHand: prevGame.yourHand } }, prevGame);
  check('draw: unchanged hand is a no-op', noDraw === false);
  await sleep(600);
  check('draw: no-op schedules no fan', !doc.querySelector('#my-hand .vw-fan-in'));
}

// ------------------------------------------------------------ degraded + detached
console.log('--- hand-fan: degraded and detached');
{
  seedHand(['c1', 'c2', 'c3']);
  api.setDegraded(true);
  check('degraded: cfDegraded() reads the flag', api.cfDegraded() === true);
  api.vwFanStagger(['c1']);
  await sleep(600);
  check('degraded: no fan class scheduled', !cardEl('c1').classList.contains('vw-fan-in'));
  api.setDegraded(false);
  check('degraded: flag clears', api.cfDegraded() === false);

  seedHand(['c1', 'c2', 'c3']);
  const doomed = cardEl('c3');
  api.vwFanStagger(['c3']);
  await sleep(100);
  doomed.remove();
  await sleep(600);
  check('detached: removed card never gets the fan class', !doomed.classList.contains('vw-fan-in'));
  check('detached: no fan class left in the live hand', !doc.querySelector('#my-hand .vw-fan-in'));
}

console.log(`\nHAND-FAN: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
