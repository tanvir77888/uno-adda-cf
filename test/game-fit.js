// UNO Adda — game-screen fit fixes (post-5.3 live verification).
//
// The first live check of the Around-the-Table scene found the hand
// clipped below the fold (unreachable — the view never scrolls),
// UNO! centred instead of on the table's bottom-right corner, the
// table shifted left, pod name/count text truncated away, and
// toasts covering the mode header. These tests pin the fixes:
//   1. the JS fit pass — fitHandCardWidth / fitPileHeight /
//      fitGameScene — sizes the fan and the piles from the MEASURED
//      space, so the hand's bounding box stays inside the game view
//      at viewport heights 640 / 740 / 844 / 998;
//   2. the CSS anchors — UNO! bottom-right of the scene, the sunset
//      felt centred, ring seats carry the blue count badge, toasts
//      offset below the game top bar.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');

let pass = 0, fail = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');

// ------------------------------------------------------------ CSS anchors
console.log('--- game-fit: CSS anchors');
check('fit: pile cards are sized by the --pile-h fit var',
  /#view-game #draw-pile, #view-game #discard-pile \.card \{[^}]*var\(--pile-h/.test(css));
const fallbackCss = css.slice(css.indexOf('GAME SCENE FALLBACK'));
check('fit: FALLBACK — UNO! is a static ribbon-row button again (no absolute anchor)',
  /#view-game #btn-uno \{[^}]*position: static/.test(fallbackCss));
// ------------------------------------------------------------ SUNSET RING (v5.26.7)
// The FALLBACK dock is replaced by the sunset ring (IMPLEMENTATION-PLAN
// §3, §6 steps 2/3/6/7; GEOMETRY-SPEC §3, §6; html-ring.diff for the
// landed markup). The old assertions in this block pinned the dock and
// are deleted, not loosened:
//   - "#opponents justify-content: space-between" — the dock row is
//     gone; #opponents is the absolutely-positioned ring layer inside
//     #table-scene, and seats are absolutely positioned in it.
//   - "compact .opp-sub display:block" — the .opp-sub "🃏 N · pts" line
//     and the fanned mini-backs are gone; the count lives on the blue
//     count badge (#28435C, palette-measured; GEOMETRY-SPEC §1/§5 said
//     #2E6DB3 — outside the measured 18-disc range). This file pins the
//     behaviour (no .opp-sub / mini-backs in the ring seat template),
//     NOT the deletion of the old :2592 rule itself: that rule lives
//     in the fit-fix section, outside the FALLBACK block, so whether
//     the CSS slice deletes it is the CSS slice's call — if it
//     lingers it is dead CSS (the ring renders no .opp-chip.compact).
//   - "#my-seat padding: 0 10px" — that inset belonged to the old
//     bottom flex row (v5.26.3 hardening: the row sat flush on the
//     view's side padding). #my-seat is now an absolutely-positioned
//     ring seat; the 172% frame's edge clearance is governed by the
//     slot position + the --seat-d clamp in fitGameScene
//     (GEOMETRY-SPEC §6 step 3), not by padding, so the padding pin
//     is replaced by the --seat-d pin below. NOTE: css-sunset.md had
//     not landed when this rewrite was written; if the CSS slice
//     keeps "padding: 0 10px" on the ring seat as label breathing
//     room, the integrator may re-pin it — it is not a ring
//     requirement either way.
//   - The stage/dock absence pins stay: stage-mid / opp-top /
//     opp-left / opp-right must NOT exist in the markup (plan §3).
// Every ring check below reads the whole stylesheet, NOT the
// 'GAME SCENE FALLBACK' slice — that block is deleted with the dock.
// (The UNO! check above and the board-1 gem check below still use
// fallbackCss; if the CSS slice renames/deletes that marker they fail
// mechanically and need the same whole-css treatment — integrator.)
// The exact slot coordinates (dx/rx, dy/ry per count) are pinned by
// the new geometry test (plan §8), not duplicated here; this file
// pins the structure those numbers hang off.
const ringDoc = new JSDOM(html).window.document;
// The ring seat template: the source window starting at ringSeatHtml
// (definition first, else first use). 12000 chars covers the template
// (the builder is 6782 chars as shipped in v5.26.7 — it outgrew the
// original 4000-char window, so the window was widened here, not the
// checks weakened; if the builder grows past 12000, widen again).
const ringSeatAt = appJs.indexOf('function ringSeatHtml') >= 0
  ? appJs.indexOf('function ringSeatHtml') : appJs.indexOf('ringSeatHtml');
const ringSeatSrc = ringSeatAt >= 0 ? appJs.slice(ringSeatAt, ringSeatAt + 12000) : '';
check('fit: RING — the table is the sunset felt (radial #F18E2B/#F29129 → #E57C1B → #B5530E), globe art gone',
  /#table-scene::before \{[^}]*#(?:f29129|f18e2b)[^}]*#e57c1b[^}]*#b5530e[^}]*\}/i.test(css) &&
  !/#table-scene::before \{[^}]*globe-bg/.test(css));
check('fit: RING — #opponents is the ring layer inside #table-scene (absolute, inset 0, no dock row)',
  ringDoc.querySelector('#table-scene #opponents') !== null &&
  /#opponents \{[^}]*position:\s*absolute/.test(css) &&
  /#opponents \{[^}]*inset:\s*0/.test(css) &&
  /#opponents \{[^}]*pointer-events:\s*none/.test(css) &&
  !/#opponents \{[^}]*justify-content:\s*space-between/.test(css) &&
  !html.includes('id="stage-mid"') && !html.includes('id="opp-top"') &&
  !html.includes('id="opp-left"') && !html.includes('id="opp-right"'));
check('fit: RING — #table-scene is the positioning context for the ring layer',
  /#table-scene \{[^}]*position:\s*relative/.test(css));
check('fit: RING — piles sit side-by-side (pile row, not a stack)',
  /#view-game #pile-area \{[^}]*flex-direction: row/.test(css));
check('fit: RING — seats are absolutely positioned in the ring layer and take taps',
  /(\.ring-seat|#opponents \.opp)[^{]*\{[^}]*position:\s*absolute/.test(css) &&
  /(\.ring-seat|#opponents \.opp)[^{]*\{[^}]*pointer-events:\s*auto/.test(css));
check('fit: RING — app.js has the ringSeatHtml builder (replacing oppPodHtml)',
  appJs.includes('ringSeatHtml'));
check('fit: RING — ring seats keep the .opp + data-voice-mark + data-player-id hooks, drop the dock chip, backs and sub-line, and still render the count',
  ringSeatSrc.includes('class="opp') && ringSeatSrc.includes('data-voice-mark') &&
  ringSeatSrc.includes('data-player-id') && ringSeatSrc.includes('cardCount') &&
  !ringSeatSrc.includes('opp-chip') && !ringSeatSrc.includes('miniBacksHtml') &&
  !ringSeatSrc.includes('opp-sub') && !ringSeatSrc.includes('🃏'));
check('fit: RING — ring seats carry the blue count badge (#28435C)',
  // Scoped to a count/badge selector so it pins the badge fill itself:
  // the old spec value #2E6DB3 occurs in the base stylesheet (lobby
  // seat-row border, :2773), so a bare-colour pin would pass on the
  // dock layout. Assumes the slices name the
  // badge with "count" and/or "badge" (plan §5 calls it the count
  // badge); if they pick another name, update the selector word here.
  /[^{}]*\b(count|badge)[^{]*\{[^}]*#28435c[^}]*\}/i.test(css));
check('fit: RING — slot assignment is the ringSlots table (me rotated to slot 0, seats placed by left/top %)',
  appJs.includes('ringSlots') &&
  (/\.style\.left\s*=[\s\S]{0,40}%/.test(appJs) || /left:\s*\$\{[^}]*\}%/.test(appJs)));
check('fit: RING — my seat is a ring seat in #opponents (not a bottom row in #my-area), hooks kept, sort moved out',
  ringDoc.querySelector('#opponents #my-seat') !== null &&
  ringDoc.querySelector('#my-area #my-seat') === null &&
  ringDoc.querySelector('#my-seat #my-avatar') !== null &&
  ringDoc.querySelector('#my-seat #my-ring') !== null &&
  ringDoc.querySelector('#action-row #btn-sort') !== null &&
  ringDoc.querySelector('#my-seat #btn-sort') === null);
check('fit: RING — fitGameScene clamps the seat diameter (--seat-d) so the 172% frame clears the ring edge',
  /--seat-d/.test(appJs) && appJs.includes('function fitGameScene'));
check('fit: toasts sit below the game top bar',
  /body\[data-view="game"\] #toasts \{ top: 56px; \}/.test(css));
check('fit: toasts never swallow taps (pointer-events none, v5.26.3 hardening)',
  /#toasts \{[^}]*pointer-events: none/.test(css) && /\.toast \{[^}]*pointer-events: none/.test(css));
// (v5.26.7 ring: the old "#my-seat padding: 0 10px" pin lived here.
// It is replaced by the RING my-seat + --seat-d checks above — see the
// SUNSET RING note. Deliberately NOT re-pinned here either way:
// css-sunset.md had not landed, so whether the CSS slice keeps that
// padding on the ring seat is still the CSS slice's call.)
check('fit: an empty pending banner reserves no row',
  /#pending-banner:empty \{[^}]*min-height: 0/.test(css));
check('fit: app.js measures the scene instead of guessing (fit functions exist)',
  appJs.includes('function fitHandCardWidth') && appJs.includes('function fitPileHeight') &&
  appJs.includes('function fitGameScene') && appJs.includes('visualViewport'));

// ------------------------------------------------------------ the fit math
console.log('--- game-fit: fit math at phone heights');
// The fit functions are exercised verbatim: their sources are lifted
// from the shipped app.js and evaluated here (strict-mode page
// functions are not reachable from the test realm — the same reason
// phase1 lifts fmtCoins this way).
const lift = (name) => {
  const m = appJs.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
  return m ? m[0] : null;
};
const srcW = lift('fitHandCardWidth'), srcP = lift('fitPileHeight'), srcS = lift('fitGameScene');
// friend-room fit (2026-11-23): fitGameScene now measures through
// handAvailPx + SCENE_FIT_MIN — lift them too. In this suite's stub
// layout the voice panel stays hidden and the scene is a healthy
// 210px, so both are no-ops and every assertion below is unchanged.
// v5.26.9-DIFF: fitGameScene is rect-cached now — lift the key
// function and the cache slot with it, or the first call throws.
const srcA = lift('handAvailPx');
const srcK = lift('fitGeometryKey');
const minMatch = appJs.match(/const SCENE_FIT_MIN = (\d+);/);
check('fit: all three fit functions exist in app.js', !!srcW && !!srcP && !!srcS);
check('fit: rect-cache helper exists in app.js', !!srcK);
check('fit: renderGame runs the fit pass', /function renderGame\(msg\) \{[\s\S]{0,600}?fitGameScene(?:ForSnapshot)?\(/.test(appJs));
const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
const w = dom.window;
const doc0 = w.document;
const winStub = { innerHeight: 800, visualViewport: undefined };
// fitGameScene uses bare document.querySelectorAll (ring-seat count for
// the D4 clamp), so the jsdom document is passed in as `document` —
// the lift would otherwise throw ReferenceError on the first call.
const api = new Function('window', '$', 'document', 'const SCENE_FIT_MIN = ' + (minMatch ? minMatch[1] : '104') + ';\n' +
  'let fitCache = null;\n' +
  [srcW, srcP, srcA, srcK, srcS].join('\n') +
  '\nreturn { fitHandCardWidth, fitPileHeight, fitGameScene };')(winStub, (id) => doc0.getElementById(id), doc0);
check('fit: fit functions are callable once lifted',
  typeof api.fitHandCardWidth === 'function' && typeof api.fitPileHeight === 'function' && typeof api.fitGameScene === 'function');
const { fitHandCardWidth, fitPileHeight, fitGameScene } = api;

// For each viewport height, the hand's top edge sits where the fixed
// rows + a minimum scene leave it; the fitted card must keep the
// hand's bounding box (top + 16px padding + card) inside the view.
for (const H of [640, 740, 844, 998]) {
  for (const handRoom of [96, 130, 170, 240]) {
    const hw = fitHandCardWidth(7, 360, handRoom);
    check(`fit: hand fits at ${H}px viewport with ${handRoom}px of hand room`,
      hw * 1.45 + 16 <= handRoom && hw >= 26, { hw });
  }
  // a fat hand (16 cards) still fits by width AND height
  const hwFat = fitHandCardWidth(16, 360, 130);
  check(`fit: 16-card hand fits at ${H}px viewport`, hwFat * 1.45 + 16 <= 130 && hwFat >= 26, { hwFat });
}
// piles: two piles + gap/label/rim allowance (58px) fit the scene
for (const sceneH of [170, 220, 300, 460]) {
  const ph = fitPileHeight(sceneH);
  check(`fit: piles fit a ${sceneH}px scene`, ph + 52 <= sceneH + 1 && ph >= 46, { ph });
}
check('fit: piles never exceed the board-1 cap of 114px', fitPileHeight(900) === 114);
check('fit: board-1 — the colour gem is 66px in the live (fallback) geometry',
  /#view-game #color-indicator \{[^}]*width: 66px; height: 66px/.test(css.slice(css.indexOf('GAME SCENE FALLBACK'))));
check('fit: board-1 — narrow phones keep a 58px gem',
  /@media \(max-width: 559px\) \{\s*#view-game #color-indicator \{ width: 58px; height: 58px/.test(css));
check('fit: board-1 — thrown-pile under-cards are centred absolutely under the top card',
  /#view-game #discard-pile \.card\.pile-under \{[^}]*position: absolute/.test(css) &&
  /#view-game #discard-pile \.card:not\(\.pile-under\) \{[^}]*z-index: 1/.test(css));
check('fit: board-1 — app.js paints the scattered pile (paintDiscardPile + scatterFor)',
  appJs.includes('function paintDiscardPile') && appJs.includes('function scatterFor'));

// ------------------------------------------------------------ fitGameScene end-to-end (stubbed layout)
console.log('--- game-fit: fitGameScene with stubbed layout');
{
  const doc = w.document;
  const view = doc.getElementById('view-game');
  const handEl = doc.getElementById('my-hand');
  const scene = doc.getElementById('table-scene');
  view.classList.remove('hidden');
  handEl.innerHTML = Array.from({ length: 7 }, () => '<div class="card"></div>').join('');
  Object.defineProperty(handEl, 'clientWidth', { value: 360, configurable: true });
  Object.defineProperty(scene, 'clientHeight', { value: 210, configurable: true });
  Object.defineProperty(view, 'clientHeight', { value: 998, configurable: true });
  for (const H of [640, 740, 844, 998]) {
    // the hand's top edge: fixed rows + scene consume the rest
    const handTop = H - 150;
    view.getBoundingClientRect = () => ({ top: 0, left: 0, width: 390, height: H, bottom: H, right: 390 });
    handEl.getBoundingClientRect = () => ({ top: handTop, left: 0, width: 360, height: 140, bottom: H - 10, right: 360 });
    fitGameScene();
    const hw = parseFloat(handEl.style.getPropertyValue('--hw'));
    check(`fit: hand bounding box inside the game view at ${H}px`,
      !!hw && handTop + 16 + hw * 1.45 <= H, { hw, handTop });
    const pileH = parseFloat(view.style.getPropertyValue('--pile-h'));
    check(`fit: --pile-h stamped for a 210px scene at ${H}px`, pileH === fitPileHeight(210), { pileH });
  }
  // visualViewport smaller than the dvh height → the view is capped
  winStub.visualViewport = { height: 700 };
  fitGameScene();
  check('fit: a smaller visualViewport caps the game view height', view.style.height === '700px', view.style.height);
  winStub.visualViewport = undefined;
  Object.defineProperty(view, 'clientHeight', { value: 700, configurable: true });
  fitGameScene();
  check('fit: the cap is released once dvh agrees again', view.style.height === '', view.style.height);
}

// ------------------------------------------------------------ results-board fit (owner report, 2026-11-24)
// The owner watched the round-end results board (কে ১ম / কে ২য়
// standings) slide sideways off his phone: both standings tables
// used auto layout, so a long player name set the table's
// min-content wider than the modal box and the whole board
// overflowed the viewport. These checks pin the CSS preconditions
// for a fit at phone widths (fixed layout + ellipsised name column
// + shrinkable podium steps). NOTE: this sandbox's only Chromium is
// policy-locked, so the true rendered scrollWidth check runs in the
// parent agent's live browser (360px + 390px, 6-player roundEnd,
// long names, 7-digit coins) — these structural pins are the local
// half of that verification, in this suite's established style.
console.log('--- game-fit: results-board horizontal fit');
check('fit: end standings table uses fixed layout (no min-content blowout)',
  /#end-table \{ table-layout: fixed; \}/.test(css));
check('fit: end standings name column ellipsises instead of widening the table',
  /#end-table td:first-child \{[^}]*text-overflow: ellipsis/.test(css));
check('fit: scorecard table uses fixed layout with a widened name column',
  /\.scorecard-table \{ table-layout: fixed; \}/.test(css) &&
  /\.scorecard-table th:first-child \{ width: 34%; \}/.test(css) &&
  /\.scorecard-table td:first-child \{[^}]*text-overflow: ellipsis/.test(css));
check('fit: end podium steps can shrink (min-width 0) and names cap at the step width',
  /\.end-podium \.podium-step \{ min-width: 0; \}/.test(css) &&
  /\.end-podium \.podium-name \{ max-width: 100%; \}/.test(css));
check('fit: leaderboard podium items can shrink too',
  /\.podium-item \{ min-width: 0; \}/.test(css));

// ------------------------------------------------------------ leaderboard fit (owner report, 2026-11-24)
// The leaderboard modal fitted the screen, but its INNER list grew
// its own horizontal scrollbar: .board-row is a grid item in the
// board lists, so its automatic minimum size was its min-content —
// the nowrap name line (name + title chip + badge chip, all
// unbreakable) set each row ~34px wider than the modal's content
// box and the coin column slid under the right edge ('10k' lost
// its 'k'). Drag-to-see is exactly what the owner banned. These
// checks pin the same family of fix as the results board above:
// rows shrink to the list column, the name stays the one
// ellipsised shrink column, the wins/coins columns never shrink
// or wrap, and the lists never scroll sideways. As with the
// results board, the rendered scrollWidth check runs in the
// parent agent's live browser; these are the local structural pins.
console.log('--- game-fit: leaderboard horizontal fit');
check('fit: leaderboard rows can shrink to the list column (min-width 0 grid-item guard)',
  /\.board-row \{ min-width: 0; \}/.test(css));
check('fit: leaderboard lists never scroll sideways (all three tabs)',
  /#board-rows, #board-weekly, #board-elo \{ overflow-x: hidden; \}/.test(css));
check('fit: leaderboard wins column never shrinks (name is the shrink column)',
  /\.board-wins \{ flex: none; \}/.test(css));
check('fit: leaderboard coins column never shrinks or wraps (full value always visible)',
  /\.board-coins \{ flex: none; white-space: nowrap; \}/.test(css));
check('fit: leaderboard name column stays the ellipsised shrink column',
  /\.board-name \{[^}]*flex: 1; min-width: 0;[^}]*text-overflow: ellipsis/.test(css));
check('fit: my-rank footer row can shrink too',
  /#board-myrow \{ min-width: 0; \}/.test(css));

// ------------------------------------------------------------ hand dim (v5.26.3, owner ghost report)
// The owner's screenshots showed hand cards semi-transparent, each
// number bleeding through the card on top: non-playable cards were
// dimmed with opacity .52 while the fan overlaps 42% by design.
// The fix dims with filter (opaque) instead of opacity. These checks
// pin it three ways: the shipped rule text, the parsed rule via the
// computed style below, and the computed style of a real dim card
// in a phone-size hand — plus guards that the fan geometry, the
// Fix 8 no-scroll hand, and the now-dead scrollTo were handled
// exactly as specified (overlap untouched, scrollTo deleted).
console.log('--- game-fit: hand dim is opaque (v5.26.3)');
const dimRule = css.match(/#my-hand \.card\.dim \{[^}]*\}/);
check('dim: the hand dim rule dims with a brightness filter, not opacity',
  !!dimRule && /filter: brightness\(/.test(dimRule[0]) && !/opacity/.test(dimRule[0]), dimRule && dimRule[0]);
check('dim: the discard-pile opacity:1 override is still there (pile never see-through)',
  /#discard-pile \.card\.dim \{ opacity: 1; \}/.test(css));
check('dim: the fan overlap is untouched (42% overlap, 0.58 fit stride)',
  /margin-left: calc\(var\(--hw\) \* -0\.42\)/.test(css) && appJs.includes('0.58'));
check('dim: Fix 8 still fans the hand instead of scrolling it (overflow hidden)',
  /#my-hand \{ overflow: hidden/.test(css));
check('dim: the dead hand scrollTo after drawing is gone (no-op under overflow:hidden)',
  !appJs.includes('handEl.scrollTo'));
{
  const dom2 = new JSDOM(html.replace('</head>', '<style>\n' + css + '\n</style></head>'),
    { url: 'http://localhost/', pretendToBeVisual: true });
  const doc = dom2.window.document;
  const handEl = doc.getElementById('my-hand');
  // 6-card hand, opponent's turn: legalPlays is [] off-turn, so the
  // whole hand carries .dim — exactly the owner's screenshot state.
  handEl.innerHTML = ['red', 'blue', 'green', 'yellow', 'red', 'blue'].map((c, i) =>
    `<div class="card ${c} dim" data-id="h${i}"><span class="corner tl">${i + 1}</span><span class="oval"><span class="big">${i + 1}</span></span><span class="corner br">${i + 1}</span></div>`).join('');
  const dims = [...handEl.querySelectorAll('.card.dim')];
  check('dim: a 6-card off-turn hand is all dim', dims.length === 6, dims.length);
  const cs = dims.map(el => dom2.window.getComputedStyle(el));
  check('dim: every dim card stays fully opaque (computed opacity 1 — no bleed-through)',
    cs.every(s => s.opacity === '1'), cs.map(s => s.opacity).join(','));
  check('dim: every dim card is darkened by filter, not transparency',
    cs.every(s => /brightness\(0\.6\)/.test(s.filter)), cs.map(s => s.filter).join(' | '));
  check('dim: every dim card keeps its solid white face underneath the filter',
    cs.every(s => s.backgroundColor === 'rgb(255, 255, 255)'), cs.map(s => s.backgroundColor).join(','));
  // Own turn: only non-matching cards dim; the playable card is bright.
  handEl.querySelector('[data-id="h0"]').className = 'card red playable';
  const playableCs = dom2.window.getComputedStyle(handEl.querySelector('.playable'));
  check('dim: the playable card on your turn is NOT dimmed (no filter, opaque)',
    playableCs.opacity === '1' && (playableCs.filter === 'none' || playableCs.filter === ''),
    'opacity=' + playableCs.opacity + ' filter=' + playableCs.filter);
  dom2.window.close();
}

console.log(`\ngame-fit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
