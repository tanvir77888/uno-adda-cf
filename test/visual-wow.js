'use strict';
/*
 * v5.26.10 visual wow (owner order 2026-11-28 05:04 Dhaka, FINAL —
 * build ONLY items 1–4: deal, 3D flip, UNO! burst, hand fan stagger).
 *
 * Server-free jsdom suite in the card-feedback.js lift style. The
 * four builders work in parallel on their own branches and use these
 * EXACT marker names — this suite asserts them:
 *
 *   Deal:  function vwDealAnimate in public/app.js; CSS file
 *          public/visual-wow-deal.css, classes prefixed vw-deal-.
 *   Flip:  cfFlyPlay (app.js ~5156) contains a rotateY flip; CSS
 *          file public/visual-wow-flip.css, classes vw-flip-.
 *   UNO!:  function vwUnoBurst in public/app.js; CSS file
 *          public/visual-wow-uno.css, classes prefixed vw-uno-.
 *   Fan:   function vwFanStagger in public/app.js; CSS file
 *          public/visual-wow-fan.css, classes prefixed vw-fan-.
 *
 * Guard pins (LAG-REPORT-FINAL.md §7 fix #5, compositor diet —
 * filter glow -> transform/opacity, background-position shine ->
 * transform sweep):
 *   - new animations use transform/opacity ONLY: FAIL on `filter:`,
 *     `backdrop-filter`, `background-position` inside @keyframes,
 *     `transition:…(width|height|top|left)`, `box-shadow` inside
 *     @keyframes, in the 4 new CSS files AND the new JS hunks;
 *   - no FX system use in the new code (no fxPlay / fxRects calls);
 *   - no toast() calls in the new code (owner's no-toast rule);
 *   - no shop/challenge/board/rule changes: index.html still has
 *     0x "shop", the +4-challenge removal markers from v5.26.8 /
 *     v5.26.9 are intact (lag-regression-guard.js marker pattern);
 *   - deal covers 2–12 seats: vwDealAnimate loops over seat
 *     elements / a seats array and never hardcodes 4 seats.
 *
 * TDD red: on the v5.26.9 base (no feature code yet) the
 * feature-presence checks MUST fail and the guard checks that need
 * the new files are PENDing (not passing, not failing). Guards that
 * can already be evaluated on the base (shop 0x, challenge markers)
 * PASS. Functional probes try the most natural call signatures in
 * order and accept the first that produces the expected DOM effect,
 * so a builder's reasonable signature choice cannot false-red.
 *
 * Plain `node test/visual-wow.js` — NO wrangler, NO server, NO
 * network. Exit 0 when every check passes, 1 otherwise.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');

let pass = 0, fail = 0, pend = 0;
const failedNames = [];
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; failedNames.push(label); console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}
function checkPend(label, cond, extra) {
  // cond === null → the artefact under test does not exist yet:
  // PEND, not pass/fail (TDD red is carried by the presence checks).
  if (cond === null) { pend++; console.log('  PEND -', label, extra !== undefined ? JSON.stringify(extra) : ''); return; }
  check(label, cond, extra);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Strip /* */ block comments, then // line comments — but only a //
// that is NOT inside a string/template literal (lag-regression-guard
// pattern). Tripwire, not a parser; the deep suites own precision.
function stripComments(src) {
  const noBlocks = src.replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length));
  const out = [];
  let inTick = false;
  for (const line of noBlocks.split('\n')) {
    let res = '';
    let q = null;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      const prev = i > 0 ? line[i - 1] : '';
      if (inTick) { res += c; if (c === '`' && prev !== '\\') inTick = false; continue; }
      if (q) { res += c; if (c === q && prev !== '\\') q = null; continue; }
      if (c === '`') { inTick = true; res += c; continue; }
      if (c === '"' || c === "'") { q = c; res += c; continue; }
      if (c === '/' && line[i + 1] === '/') break;
      res += c;
    }
    out.push(res);
  }
  return out.join('\n');
}

const appCode = stripComments(appJs);

// Extract a top-level `function NAME(...) {...}` body (card-feedback
// lift pattern: non-greedy to the first col-0 closing brace).
function extractFn(src, name) {
  const m = src.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
  return m ? m[0] : null;
}

// Extract @keyframes blocks by brace counting (card-feedback pattern).
function keyframesOf(cssText) {
  const out = {};
  const re = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g;
  let m;
  while ((m = re.exec(cssText)) !== null) {
    let depth = 1, i = re.lastIndex;
    while (i < cssText.length && depth > 0) { if (cssText[i] === '{') depth++; else if (cssText[i] === '}') depth--; i++; }
    out[m[1]] = cssText.slice(re.lastIndex, i - 1);
  }
  return out;
}

// ------------------------------------------------------------ the four features
const FEATURES = [
  { key: 'deal', fn: 'vwDealAnimate', css: 'visual-wow-deal.css', prefix: 'vw-deal-' },
  { key: 'flip', fn: null /* lives inside cfFlyPlay */, css: 'visual-wow-flip.css', prefix: 'vw-flip-' },
  { key: 'uno', fn: 'vwUnoBurst', css: 'visual-wow-uno.css', prefix: 'vw-uno-' },
  { key: 'fan', fn: 'vwFanStagger', css: 'visual-wow-fan.css', prefix: 'vw-fan-' },
];
const cssText = {};
for (const f of FEATURES) {
  const p = path.join(pub, f.css);
  cssText[f.key] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}
const fnBody = {};
for (const f of FEATURES) {
  fnBody[f.key] = f.fn ? extractFn(appCode, f.fn) : extractFn(appCode, 'cfFlyPlay');
}
// The flip's JS hunk is cfFlyPlay itself (it must gain the flip).
const flipBody = fnBody.flip;

// ------------------------------------------------------------ 1. presence
console.log('--- visual-wow: feature presence (TDD red on the v5.26.9 base)');
check('deal: function vwDealAnimate exists in public/app.js', !!fnBody.deal);
check('deal: CSS file public/visual-wow-deal.css exists', cssText.deal !== null);
check('deal: index.html links visual-wow-deal.css',
  html.includes('visual-wow-deal.css'));
check('flip: cfFlyPlay exists in public/app.js', !!flipBody);
// (integration) the flip's JS hunk is cfFlyPlay + flyCard: cfFlyPlay
// passes flip:true and flyCard carries the tumble and adds
// .vw-flip-wrap — so the presence check reads both bodies together
// (cfFlyPlay alone contains neither literal). NOTE: bare /rotateY/
// does NOT discriminate — the v5.26.9 flyCard already tilted
// rotateY(44deg) mid-flight — so this check keys on the vw-flip-
// hook; the full 360deg tumble itself is pinned by the CSS keyframes
// check below and the functional marker check.
const flipJsHunk = [flipBody, extractFn(appCode, 'flyCard')].filter(Boolean).join('\n');
check('flip: cfFlyPlay contains a rotateY flip (or a vw-flip- class)',
  !!flipBody && /vw-flip-/.test(flipJsHunk),
  flipBody ? flipJsHunk.slice(0, 120) : 'cfFlyPlay missing');
check('flip: CSS file public/visual-wow-flip.css exists', cssText.flip !== null);
check('flip: index.html links visual-wow-flip.css',
  html.includes('visual-wow-flip.css'));
check('uno: function vwUnoBurst exists in public/app.js', !!fnBody.uno);
check('uno: CSS file public/visual-wow-uno.css exists', cssText.uno !== null);
check('uno: index.html links visual-wow-uno.css',
  html.includes('visual-wow-uno.css'));
check('fan: function vwFanStagger exists in public/app.js', !!fnBody.fan);
check('fan: CSS file public/visual-wow-fan.css exists', cssText.fan !== null);
check('fan: index.html links visual-wow-fan.css',
  html.includes('visual-wow-fan.css'));

// ------------------------------------------------------------ 2. CSS classes + keyframes
console.log('--- visual-wow: CSS class prefixes and keyframes');
for (const f of FEATURES) {
  const css = cssText[f.key];
  checkPend(`${f.key}: CSS defines a .${f.prefix}* class`,
    css === null ? null : new RegExp('\\.' + f.prefix.replace(/-$/, '\\-') + '[a-z0-9-]+').test(css));
  if (f.key === 'deal') {
    // (integration) deal is WAAPI-driven by design: vwDealFly animates
    // via element.animate (transform/opacity only) and the CSS only
    // supplies the .vw-deal-fly transition — there is deliberately no
    // CSS @keyframes in visual-wow-deal.css, so assert the real
    // mechanism instead of an absent one.
    checkPend('deal: CSS drives the flight via a transform transition (WAAPI, no CSS @keyframes by design)',
      css === null ? null : /\.vw-deal-fly\s*\{[^}]*transition\s*:\s*transform/.test(css));
  } else {
    checkPend(`${f.key}: CSS defines at least one @keyframes`,
      css === null ? null : Object.keys(keyframesOf(css)).length > 0,
      css === null ? 'file missing' : Object.keys(keyframesOf(css)).join(','));
  }
  if (f.key === 'flip') {
    checkPend('flip: a flip keyframes block animates rotateY',
      css === null ? null : Object.values(keyframesOf(css)).some((b) => /rotateY/.test(b)));
  }
}

// ------------------------------------------------------------ 3. JS <-> CSS cross-check
console.log('--- visual-wow: JS-referenced vw-* classes exist in the CSS');
for (const f of FEATURES) {
  const body = fnBody[f.key];
  const css = cssText[f.key];
  if (body === null || css === null) {
    checkPend(`${f.key}: every vw-* class used in JS is defined in its CSS`,
      null, body === null ? 'JS hunk missing' : 'CSS file missing');
    continue;
  }
  const used = [...new Set(body.match(/vw-(?:deal|flip|uno|fan)-[a-z0-9-]+/g) || [])];
  // (integration) a vw-* token inside a CSS custom property
  // (--vw-fan-rot) is not a class: it is defined when the CSS uses
  // var(--name), so accept '--' + name as defined.
  const missing = used.filter((c) => !css.includes('.' + c) && !css.includes('--' + c));
  check(`${f.key}: every vw-* class used in JS is defined in its CSS (${used.length} used)`,
    missing.length === 0, missing.length ? 'undefined in CSS: ' + missing.join(', ') : used.join(', '));
}

// ------------------------------------------------------------ 4. compositor guards — CSS files
console.log('--- visual-wow: compositor guards on the 4 new CSS files (LAG §7 fix #5)');
const FORBIDDEN_IN_KEYFRAMES = /\b(width|height|top|left|box-shadow|filter|background-position)\s*:/;
for (const f of FEATURES) {
  const css = cssText[f.key];
  checkPend(`${f.key}: no \`filter:\` anywhere in ${f.css}`,
    css === null ? null : !/(^|[^-])filter\s*:/m.test(css));
  checkPend(`${f.key}: no \`backdrop-filter\` anywhere in ${f.css}`,
    css === null ? null : !/backdrop-filter\s*:/.test(css));
  checkPend(`${f.key}: no layout-property transition (width|height|top|left) in ${f.css}`,
    css === null ? null : !/transition\s*:[^;]*(width|height|top|left)/.test(css));
  checkPend(`${f.key}: no \`transition-property\` naming width|height|top|left in ${f.css}`,
    css === null ? null : !/transition-property\s*:[^;]*(width|height|top|left)/.test(css));
  if (css === null) {
    checkPend(`${f.key}: every @keyframes animates transform/opacity only`, null, 'file missing');
  } else {
    const kfs = keyframesOf(css);
    for (const [name, body] of Object.entries(kfs)) {
      check(`${f.key}: @keyframes ${name} animates transform/opacity only`,
        !FORBIDDEN_IN_KEYFRAMES.test(body), body.trim().slice(0, 200));
    }
    if (Object.keys(kfs).length === 0) {
      if (f.key === 'deal') {
        // (integration) deal has no CSS @keyframes by design (WAAPI):
        // guard the JS keyframes in vwDealFly's .animate() call
        // instead — transform/opacity only, same denylist.
        const dealFly = extractFn(appCode, 'vwDealFly');
        const animArg = dealFly ? dealFly.match(/\.animate\(\[([\s\S]*?)\],\s*\{/) : null;
        check('deal: WAAPI flight keyframes animate transform/opacity only',
          !!animArg && /transform/.test(animArg[1]) && /opacity/.test(animArg[1])
            && !/(width|height|top|left|filter|box-shadow|background-position|margin)\s*:/.test(animArg[1]),
          animArg ? 'keyframes: ' + animArg[1].trim().slice(0, 160) : 'vwDealFly .animate() not found');
      } else {
        check(`${f.key}: @keyframes present to guard (none found yet)`, false, 'no @keyframes in file');
      }
    }
  }
}

// ------------------------------------------------------------ 5. guards — new JS hunks
console.log('--- visual-wow: guards on the new JS hunks (no FX, no toast, no shop, no layout anim)');
for (const f of FEATURES) {
  const body = fnBody[f.key];
  const tag = f.key === 'flip' ? 'cfFlyPlay' : f.fn;
  checkPend(`${f.key}: ${tag} calls no fxPlay()`, body === null ? null : !/fxPlay\s*\(/.test(body));
  checkPend(`${f.key}: ${tag} touches no fxRects`, body === null ? null : !/fxRects/.test(body));
  checkPend(`${f.key}: ${tag} calls no toast()`, body === null ? null : !/toast\s*\(/.test(body));
  checkPend(`${f.key}: ${tag} reintroduces no shop reference`, body === null ? null : !/shop/i.test(body));
  checkPend(`${f.key}: ${tag} sets no style.filter / style.boxShadow`,
    body === null ? null : !/\.style\.(filter|boxShadow|backdropFilter)\b/.test(body));
  checkPend(`${f.key}: ${tag} sets no layout-property transition`,
    body === null ? null : !/\.style\.transition[^;]*(width|height|top|left)/.test(body));
}

// ------------------------------------------------------------ 6. deal covers 2–12 seats (static)
console.log('--- visual-wow: deal covers 2–12 seats (static)');
{
  const body = fnBody.deal;
  checkPend('deal: vwDealAnimate loops over seat elements / a seats array',
    body === null ? null : /querySelectorAll\s*\(\s*['"]#opponents|\.opp|seats\b/.test(body) && /(for\s*\(|forEach|\.map\s*\()/.test(body),
    body === null ? 'function missing' : body.slice(0, 200));
  checkPend('deal: vwDealAnimate does NOT hardcode 4 seats',
    body === null ? null : !/for\s*\(\s*let\s+\w+\s*=\s*0\s*;\s*\w+\s*<\s*4\s*;/.test(body)
      && !/slice\s*\(\s*0\s*,\s*4\s*\)/.test(body) && !/Array\s*\(\s*4\s*\)/.test(body)
      && !/\.slice\s*\(\s*0\s*,\s*4\s*\)/.test(body));
}

// ------------------------------------------------------------ jsdom harness (functional probes)
// Reuses the card-feedback lift style: functions lifted verbatim from
// public/app.js and exercised against the real index.html DOM, with
// canned rects (jsdom has no layout).
const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
const w = dom.window;
const doc = w.document;
const $ = (id) => doc.getElementById(id);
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

// --- flip: lift cfFlyPlay with its deps (card-feedback preamble) ---
const lift = (name) => {
  const m = appJs.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
  return m ? m[0] : null;
};
const liftConst = (name) => {
  const m = appJs.match(new RegExp('const ' + name + ' = [^;]+;'));
  return m ? m[0] : null;
};
const flipPreamble = `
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
const flipSources = ['cardLabel', 'cardHtml', 'backInner', 'backCardHtml', 'tiltFor', 'cardRectAround', 'flyCard', 'sfx', 'cfDegraded', 'cfFlyPlay'].map(lift);
let flipApi = null;
if (flipSources.every(Boolean)) {
  try {
    flipApi = new Function('window', '$', 'document', flipPreamble + flipSources.join('\n') + `
return { cardHtml, cfFlyPlay };`)(winStub, $, doc);
  } catch (e) { console.log('  FAIL - flip lift threw: ' + e.message); fail++; }
} else {
  console.log('  FAIL - flip lift failed for: ' + ['cardLabel', 'cardHtml', 'backInner', 'backCardHtml', 'tiltFor', 'cardRectAround', 'flyCard', 'sfx', 'cfDegraded', 'cfFlyPlay'].filter((_, i) => !flipSources[i]).join(', '));
  fail++;
}

// --- vw functions: lift each that exists, with a generous preamble so
// a reasonable implementation (uses $, document, sfx, rAF) can run.
const vwPreamble = `
const requestAnimationFrame = (cb) => setTimeout(cb, 16);
const sfxState = { ctx: null, muted: false };
function sfx() {}
function tone() {}
function noiseBurst() {}
let snap = { game: {} };
let fxPrev = null;
`;
const vwApi = {};
for (const f of FEATURES) {
  if (!f.fn) continue;
  const src = lift(f.fn);
  if (!src) continue;
  try {
    vwApi[f.fn] = new Function('window', 'document', '$', vwPreamble + src + `\nreturn ${f.fn};`)(winStub, doc, $);
  } catch (e) {
    console.log(`  FAIL - lift threw for ${f.fn}: ` + e.message); fail++;
  }
}

// Seed the table: discard top card, my hand, opponent pods.
const C = (id, color, kind, value) => ({ id, color, kind, value });
const red7 = C('c9', 'red', 'number', 7);
function seedOpp(id, name, n) {
  const pod = doc.createElement('div');
  pod.className = 'opp'; pod.dataset.voiceMark = id;
  const b = doc.createElement('span');
  b.className = 'count-badge'; b.dataset.count = String(n); b.textContent = String(n);
  pod.appendChild(b);
  $('opponents').appendChild(pod);
  return pod;
}
function seatEls() {
  return [...doc.querySelectorAll('#opponents .opp'), $('my-seat')].filter(Boolean);
}
// Tolerant probe: try candidate call signatures in order; pass on the
// first that runs without throwing AND produces the expected effect.
// Returns { ok, detail } — ok false with a reason when nothing works.
// (integration) waitMs: how long to poll the effect per candidate.
// Default 60ms preserves the old single-sample behaviour; delayed
// effects (deal flights start staggered, fan settle lands 420ms+
// after the call) pass a longer window so the probe can observe them.
async function probe(candidates, effect, label, waitMs) {
  waitMs = typeof waitMs === 'number' ? waitMs : 60;
  let lastErr = '(no candidate produced the effect)';
  for (const [sig, fn] of candidates) {
    try {
      const r = fn();
      if (r && typeof r.then === 'function') await r;
      const deadline = Date.now() + waitMs;
      for (;;) {
        await sleep(50);
        const got = effect();
        if (got) return { ok: true, detail: 'via ' + sig };
        if (Date.now() >= deadline) break;
      }
    } catch (e) { lastErr = sig + ' threw: ' + e.message; }
  }
  return { ok: false, detail: lastErr };
}
const vwNodes = (prefix) => [...doc.querySelectorAll(`[class*="${prefix}"]`)];

// ------------------------------------------------------------ 7. flip functional
console.log('--- visual-wow: flip functional (cfFlyPlay, jsdom)');
{
  if (flipApi) {
    $('discard-pile').innerHTML = flipApi.cardHtml(red7, false);
    const myHand7 = [C('c1', 'red', 'number', 5), C('c2', 'blue', 'skip'), C('c3', 'green', 'number', 2)];
    $('my-hand').innerHTML = myHand7.map(c => flipApi.cardHtml(c, false)).join('');
    seedOpp('s2', 'রাহুল', 8);
    const msg = {
      room: { code: 'R1', roundNo: 1, status: 'playing' },
      game: { topCard: red7, yourHand: myHand7, currentColor: 'red', isYourTurn: false },
      seats: [
        { id: 's1', isYou: true, name: 'তানভীর', cardCount: 7 },
        { id: 's2', name: 'রাহুল', cardCount: 7 },
      ],
      you: { seatId: 's1' },
    };
    const pg = { topCard: C('c5', 'red', 'number', 5) };
    const actor = { id: 's2', name: 'রাহুল' };
    const flew = flipApi.cfFlyPlay(msg, pg, actor);
    const fly = doc.querySelector('.fly-wrap');
    check('flip: cfFlyPlay still flies the played card', flew === true && !!fly);
    const hasFlipClass = !!fly && [...fly.classList].some((c) => c.startsWith('vw-flip-'));
    const hasFlipChild = !!fly && !!fly.querySelector('[class*="vw-flip-"]');
    const inlineFlip = !!fly && /rotateY/.test(fly.style.cssText || '') &&
      /rotateY/.test(fly.querySelector('.card')?.style.cssText || '');
    check('flip: the flying card carries the vw-flip- marker (class on wrap/child, or rotateY inline)',
      hasFlipClass || hasFlipChild || inlineFlip,
      fly ? 'wrap classes: ' + [...fly.classList].join(' ') : 'no fly-wrap');
    await sleep(950);
    check('flip: fly clone removed after completion (no leaked node)', !doc.querySelector('.fly-wrap'));
  } else {
    check('flip: cfFlyPlay still flies the played card', false, 'lift failed');
    check('flip: the flying card carries the vw-flip- marker', false, 'lift failed');
    check('flip: fly clone removed after completion (no leaked node)', false, 'lift failed');
  }
}

// ------------------------------------------------------------ 8. deal functional (2 and 12 seats)
console.log('--- visual-wow: deal functional (jsdom, 2 and 12 seats)');
// (integration) vwDealAnimate cannot be lifted alone: it calls the
// helpers vwDealFly + vwDealSeatRect (and their deps cardRectAround /
// backCardHtml / backInner / cfDegraded), so the single-function lift
// in vwApi throws "vwDealFly is not defined". Lift the whole cluster,
// mirroring the flip preamble above.
const dealSources = ['cfDegraded', 'cardRectAround', 'backInner', 'backCardHtml', 'vwDealSeatRect', 'vwDealFly', 'vwDealAnimate'].map(lift);
let dealApi = null;
if (dealSources.every(Boolean)) {
  try {
    dealApi = new Function('window', 'document', '$',
      vwPreamble + "\nlet viewSkin = 'classic';\n" + dealSources.join('\n') + '\nreturn vwDealAnimate;')(winStub, doc, $);
  } catch (e) { console.log('  FAIL - deal lift threw: ' + e.message); fail++; }
} else {
  console.log('  FAIL - deal lift failed for: ' + ['cfDegraded', 'cardRectAround', 'backInner', 'backCardHtml', 'vwDealSeatRect', 'vwDealFly', 'vwDealAnimate'].filter((_, i) => !dealSources[i]).join(', '));
  fail++;
}
async function dealProbe(seatCount) {
  // reset opponents, keep #my-seat; drop any clones a previous probe left
  [...doc.querySelectorAll('#opponents .opp')].forEach((p) => p.remove());
  [...doc.querySelectorAll('.vw-deal-fly')].forEach((n) => n.remove());
  for (let i = 2; i <= seatCount; i++) seedOpp('s' + i, 'P' + i, 7);
  const seats = seatEls();
  if (seats.length !== seatCount) return { ok: false, detail: `seeded ${seats.length} seats, wanted ${seatCount}` };
  const fn = dealApi;
  if (typeof fn !== 'function') return { ok: false, detail: 'vwDealAnimate lift failed' };
  // Production calls it exactly as runIntro does: (msg.seats, { fromRect })
  // — seat descriptors, deck rect always supplied. Without fromRect
  // vwDealFly creates no clone at all, so a bare fn(seats) call can
  // never show an effect; the probe mirrors the real signature.
  const deckRect = { left: 60, top: 100, width: 52, height: 74 };
  const descriptors = [{ id: 's1', isYou: true }];
  for (let i = 2; i <= seatCount; i++) descriptors.push({ id: 's' + i });
  // Clones live ~210-270ms each and start staggered, so the live count
  // peaks mid-deal — track the peak over the poll window, not one instant.
  let peak = 0;
  const effect = () => {
    peak = Math.max(peak, vwNodes('vw-deal-').length);
    return peak >= seatCount;
  };
  return probe([
    ['(seat descriptors + fromRect)', () => fn(descriptors, { fromRect: deckRect })],
    ['(seat elements + fromRect)', () => fn(seats, { fromRect: deckRect })],
  ], effect, 'deal-' + seatCount, 1500);
}
{
  const r2 = await dealProbe(2);
  check('deal: 2-seat game deals to BOTH seats', r2.ok, r2.detail);
  const r12 = await dealProbe(12);
  check('deal: 12-seat game deals to ALL 12 seats', r12.ok, r12.detail);
  await sleep(1200);
}

// ------------------------------------------------------------ 9. UNO burst functional
console.log('--- visual-wow: UNO burst functional (jsdom)');
{
  const fn = vwApi.vwUnoBurst;
  if (typeof fn !== 'function') {
    check('uno: vwUnoBurst creates a vw-uno- burst node', false, 'vwUnoBurst missing');
    check('uno: the burst is anchored to the UNO caller seat', false, 'vwUnoBurst missing');
  } else {
    [...doc.querySelectorAll('#opponents .opp')].forEach((p) => p.remove());
    const caller = seedOpp('s2', 'রাহুল', 1);
    const effect = () => vwNodes('vw-uno-').length > 0;
    const r = await probe([
      ['(caller seat element)', () => fn(caller)],
      ['(seat id)', () => fn('s2')],
      ['()', () => fn()],
    ], effect, 'uno');
    check('uno: vwUnoBurst creates a vw-uno- burst node', r.ok, r.detail);
    const node = vwNodes('vw-uno-')[0];
    const anchored = !!node && (
      (node.closest && node.closest('.opp') === caller)
      || (node.dataset && (node.dataset.seatId === 's2' || node.dataset.seat === 's2'))
      || /s2/.test(node.className || ''));
    check('uno: the burst is anchored to the UNO caller seat', r.ok && anchored,
      node ? 'burst node: <' + node.tagName.toLowerCase() + ' class="' + node.className + '">' : 'no burst node');
    await sleep(1500);
  }
}

// ------------------------------------------------------------ 10. fan functional
console.log('--- visual-wow: fan stagger functional (jsdom)');
{
  const fn = vwApi.vwFanStagger;
  if (typeof fn !== 'function') {
    check('fan: vwFanStagger staggers the hand cards', false, 'vwFanStagger missing');
    check('fan: stagger uses distinct per-card delays (or vw-fan- classes)', false, 'vwFanStagger missing');
  } else {
    // (integration) the documented signature is vwFanStagger(newCardIds)
    // — the fresh ids cfOnMyDraw computed (hand-fan.js pins the same
    // call). The old probe tried (hand element) / (card elements) / (),
    // none of which the function accepts. The settle is also deliberately
    // delayed: the class lands 420ms after the call (after .drew-in)
    // and staggers ~180ms per card, and each class clears ~680ms after
    // it lands — so no single instant shows all 5 marked. Poll for 2s
    // and track cumulatively: every card marked at some point, distinct
    // first-seen times (the stagger), distinct --vw-fan-rot angles
    // (the fan-out from the middle of the hand).
    const ids = ['f1', 'f2', 'f3', 'f4', 'f5'];
    const cards = ids.map((id) => {
      const el = doc.createElement('div');
      el.className = 'card'; el.dataset.id = id;
      $('my-hand').appendChild(el);
      return el;
    });
    const seen = new Map(); // id -> first-seen ms since call
    const rots = new Set();
    const t0 = Date.now();
    let threw = null;
    try { fn(ids); } catch (e) { threw = e; }
    if (threw) {
      check('fan: vwFanStagger staggers the hand cards', false, 'call threw: ' + threw.message);
      check('fan: stagger uses distinct per-card delays (or vw-fan- classes on every card)', false, 'call threw: ' + threw.message);
    } else {
    let peakMarked = 0;
    while (Date.now() - t0 < 2000) {
      await sleep(50);
      let now = 0;
      for (const c of cards) {
        if ([...c.classList].some((x) => x.startsWith('vw-fan-'))) {
          if (!seen.has(c.dataset.id)) seen.set(c.dataset.id, Date.now() - t0);
          now++;
        }
        const rot = c.style.getPropertyValue('--vw-fan-rot');
        if (rot) rots.add(rot);
      }
      peakMarked = Math.max(peakMarked, now);
      if (seen.size === cards.length && rots.size >= 2) break;
    }
    const distinctTimes = new Set([...seen.values()].map((t) => Math.round(t / 100))).size;
    check('fan: vwFanStagger staggers the hand cards',
      seen.size === cards.length && rots.size >= 2,
      'marked=' + seen.size + '/5 distinctRot=' + rots.size + ' peakMarked=' + peakMarked);
    check('fan: stagger uses distinct per-card delays (or vw-fan- classes on every card)',
      seen.size === cards.length || distinctTimes >= 2,
      'marked=' + seen.size + '/5 distinctFirstSeenSlots=' + distinctTimes + ' [' + [...seen.values()].join(', ') + ']');
    }
  }
}

// ------------------------------------------------------------ 11. scope guards (no shop / challenge / rule drift)
console.log('--- visual-wow: scope guards (shop removed, +4 challenge removed)');
{
  check('scope: index.html still has 0x "shop" (shop removed v5.26.7)',
    (html.match(/shop/gi) || []).length === 0, 'matches=' + (html.match(/shop/gi) || []).length);
  check('scope: app.js still forces challenge:false in room/bot creates (v5.26.8)',
    (appCode.match(/challenge:\s*false/g) || []).length >= 3,
    'occurrences=' + (appCode.match(/challenge:\s*false/g) || []).length);
  const clLines = appCode.split('\n').filter((l) => /challenge_(won|lost)/.test(l));
  check('scope: no challenge_won/lost outside the v5.26.8 removal comment',
    clLines.every((l) => l.trim().startsWith('//')),
    clLines.length ? clLines.map((l) => l.trim().slice(0, 90)).join(' | ') : 'none present');
  check('scope: app.js never calls applyChallenge (engine-only, removed v5.26.8)',
    !/applyChallenge\s*\(/.test(appCode));
  for (const f of FEATURES) {
    const css = cssText[f.key];
    checkPend(`scope: ${f.css} reintroduces no "shop" reference`,
      css === null ? null : !/shop/i.test(css));
  }
}

// ------------------------------------------------------------ 12. cleanup
console.log('--- visual-wow: cleanup');
check('cleanup: no .fly-wrap node left in the DOM', !doc.querySelector('.fly-wrap'));

console.log(`\nVISUAL-WOW: ${pass} passed, ${fail} failed, ${pend} pending${fail ? ' — FAILED: ' + failedNames.join('; ') : ''}`);
process.exit(fail ? 1 : 0);
