// UNO Adda — frame-collision verification, SUNSET RING edition (v5.26.7).
//
// v5.23 (dock era) found the full level frame colliding in TIGHT ROWS
// (turn bar, friends rows, lobby seats, board rows): ribbon over names,
// crown into tags, rings intersecting at 12p. The fix was a ring-only
// annular mask (transparent 44%, black 46%, black 54%, transparent
// 55.5% — outer ~1.35R) plus dropping the frame in crowd rows, and
// .tob-face heights 58/48/30px sized to contain that masked ring.
//
// v5.26.7 REWRITES the board: seats are no longer dock chips in a top
// row — they are .ring-seat elements spaced around the sunset table
// (IMPLEMENTATION-PLAN.md §5–§6, GEOMETRY-SPEC.md §3/§5). The old
// dock-chip numbers are therefore STRIPPED, not carried over:
//  - the 58/48/30px turn-bar face-height pins are GONE (the sunset
//    strip uses mini-avatars that shrink with count; the face box is
//    now checked RELATIONALLY — it must contain the masked ring of
//    whatever current-mini size the CSS actually declares, §7);
//  - the tight-row mask list is KEPT for the rows that still exist
//    (turn bar, friends, profile friends, lobby seats, board rows),
//    and EXTENDED with a new rule: ring seats must NOT be in it.
//    A ring seat is a NEW frame context — it is spaced far from its
//    neighbours (see the computed clearance proof in §6), so it shows
//    the FULL frame: ring outside the photo (172% rule), the LVL
//    ribbon on the frame, and the .shop-crown above it. Masking a
//    ring seat like a tight row would hide exactly the crown + ribbon
//    the owner picked (GEOMETRY-SPEC §5: crown centre −1.01×D above
//    the face centre, LVL pill +1.59×D below it).
//  - the collision proof for ring seats is RE-MEASURED from the
//    GEOMETRY-SPEC §3 slot tables (face centres + photo-disc D per
//    count, 2–12 seats) at a 390×844 phone: every pair of seats'
//    label-stack boxes (width = frame 1.72×D, height = crown −1.01×D
//    to item row +2.00×D, i.e. 3.01×D) must be disjoint, the bottom
//    stack must clear the hand fan (top y≈0.805H), and the top crown
//    must clear the strip panel (bottom y≈0.18H). Tightest clearance
//    is 10p side neighbours: 6.7px (12p: 9.1px after Geometry B
//    corrected 12p D 0.085W → 0.080W) — so the implementation must NOT
//    grow D or the stack at 10–12p; --seat-d clamping in fitGameScene
//    is what holds that line (PLAN §2/§6).
//
// What this file does NOT re-pin: the strip's absolute mini sizes
// (the samples disagree across counts — GEOMETRY-SPEC §7 — and the
// live strip's size steps are the spec), the ring seats' absolute
// photo px (D is a fraction of scene width, clamped by --seat-d),
// and the .lvl-badge visibility (the badge is display:none inside
// .lvl-frame-wrap by the owner-final 2026-11-25 rule — the visible
// "LVL pill" on a ring seat is the ribbon painted ON the frame PNG,
// so the check is that the frame img is not masked/hidden, §5).
//
// Plain node, no server/jsdom. Usage:
//   node test-frame-collision.js [repo-root]   (default: the real repo)
// Exits 0 only if every check passes; collects all failures (no fail-fast)
// so the coordinator gets the full gap list in one run.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Default to THIS repo (the worktree the test lives in), not a hardcoded
// main-tree path — the old default made the suite read the wrong tree
// (v5.24, no ring) and fail 3 checks that the product passes.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.argv[2] || path.join(__dirname, '..');
const LF = fs.readFileSync(path.join(ROOT, 'public/level-frames.css'), 'utf8');
const ST = fs.readFileSync(path.join(ROOT, 'public/style.css'), 'utf8');
const APP = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; }
  else { fail++; failures.push(name + (detail ? ' — ' + detail : '')); }
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (ok || !detail ? '' : ' — ' + detail));
}

// --- helpers ---------------------------------------------------------------
function ruleBody(css, selectorSnippet) {
  const i = css.indexOf(selectorSnippet);
  if (i < 0) return null;
  const open = css.indexOf('{', i);
  if (open < 0) return null;
  const close = css.indexOf('}', open);
  if (close < 0) return null;
  return css.slice(open + 1, close);
}

function parseGradient(body) {
  if (!body) return null;
  const m = body.match(/mask-image:\s*radial-gradient\(circle,\s*([^)]+)\)/);
  if (!m) return null;
  return m[1].split(',').map((s) => {
    const mm = s.trim().match(/^(transparent|black)\s+([\d.]+)%$/);
    return mm ? { color: mm[1], pct: parseFloat(mm[2]) } : null;
  });
}

function px(body, prop) {
  if (!body) return null;
  const m = body.match(new RegExp(prop + ':\\s*([\\d.]+)px'));
  return m ? parseFloat(m[1]) : null;
}

// The ring-only mask rule is a comma-joined selector list; return the
// whole rule (selectors + body) so coverage can be tested per context.
function maskRuleBlock(css) {
  const i = css.indexOf('#turn-order-bar .lvl-frame-wrap .lvl-frame-img');
  if (i < 0) return null;
  const open = css.indexOf('{', i);
  if (open < 0) return null;
  const close = css.indexOf('}', open);
  if (close < 0) return null;
  return { selectors: css.slice(0, open).slice(css.lastIndexOf('\n', i) + 1, open), body: css.slice(open + 1, close) };
}

// --- (1) ring-only annular mask in the turn bar -----------------------------
const ringRule = ruleBody(LF, '#turn-order-bar .lvl-frame-wrap .lvl-frame-img');
const ringStops = parseGradient(ringRule);
check('ring-only mask rule exists on turn-bar frame img', !!ringStops,
  ringRule ? 'no mask-image gradient found' : 'selector missing');
if (ringStops) {
  check('annular mask keeps inner edge (transparent 44%, black 46%)',
    ringStops.length >= 2 && ringStops[0].color === 'transparent' && ringStops[0].pct === 44 &&
    ringStops[1].color === 'black' && ringStops[1].pct === 46,
    'stops: ' + JSON.stringify(ringStops));
  const secondBlack = ringStops.find((s, i) => i >= 2 && s && s.color === 'black');
  const outerTrans = [...ringStops].reverse().find((s) => s && s.color === 'transparent' && s.pct > 46);
  check('annular mask has a second black stop in [52,56]%',
    !!secondBlack && secondBlack.pct >= 52 && secondBlack.pct <= 56,
    'second black: ' + (secondBlack ? secondBlack.pct + '%' : 'none'));
  check('annular mask outer transparent stop in (second black, 57]%',
    !!outerTrans && !!secondBlack && outerTrans.pct > secondBlack.pct && outerTrans.pct <= 57,
    'outer transparent: ' + (outerTrans ? outerTrans.pct + '%' : 'none'));
}

// --- (2) shine sweep carries the same annular mask -------------------------
const shineRule = ruleBody(LF, '#turn-order-bar .lvl-frame-wrap::after');
const shineStops = parseGradient(shineRule);
check('shine sweep (::after) carries the annular mask in tight rows',
  !!shineStops && shineStops.length >= 4 &&
  shineStops[0].pct === 44 && shineStops[1].pct === 46,
  shineRule ? 'stops: ' + JSON.stringify(shineStops) : 'selector missing');

// --- (3) friends rows + profile friends page included ----------------------
check('ring-only mask covers .friend-row frames',
  LF.includes('.friend-row .lvl-frame-wrap .lvl-frame-img'));
check('ring-only mask covers .pf-row frames (profile friends page)',
  LF.includes('.pf-row .lvl-frame-wrap .lvl-frame-img'));

// --- (4) crowd rows drop the frame ------------------------------------------
const crowdImg = ruleBody(LF, '#turn-order-bar.crowd .lvl-frame-wrap .lvl-frame-img');
check('crowd rows hide the frame img',
  !!crowdImg && /display:\s*none/.test(crowdImg),
  crowdImg ? 'no display:none' : 'selector missing');
const crowdShine = ruleBody(LF, '#turn-order-bar.crowd .lvl-frame-wrap::after');
check('crowd rows hide the shine sweep',
  !!crowdShine && /display:\s*none/.test(crowdShine),
  crowdShine ? 'no display:none' : 'selector missing');

// --- (5) friends-row padding -------------------------------------------------
const friendRow = ruleBody(ST, '.friend-row {');
let friendPad = null;
if (friendRow) {
  const m = friendRow.match(/padding:\s*([\d.]+)px/);
  friendPad = m ? parseFloat(m[1]) : null;
}
check('friends rows have >= 14px vertical padding (pitch 68px)',
  friendPad !== null && friendPad >= 14, 'padding-top: ' + friendPad + 'px');

// --- (6) NEW: ring seats are NOT a tight row — full frame, crown, ribbon ---
// The ring-only mask list must not gain a .ring-seat selector: on a ring
// seat the crown (centre −1.01×D, tip −1.57R) and the LVL ribbon on the
// frame (bottom +1.44R) must render. A mask cutoff at 55.5% (≈1.35R)
// would cut both off — the exact v5.23 tight-row behaviour, which is
// correct for the strip but wrong on the ring.
const maskBlock = maskRuleBlock(LF);
check('ring-only mask does NOT cover .ring-seat frames (full frame on the ring)',
  !!maskBlock && !maskBlock.selectors.includes('.ring-seat'),
  maskBlock ? 'mask selectors: ' + maskBlock.selectors.replace(/\s+/g, ' ').trim() : 'mask rule missing');
check('no rule hides the frame img / shine / crown inside .ring-seat',
  !/\.ring-seat[^{]*\.lvl-frame-wrap \.lvl-frame-img[^}]*display:\s*none/.test(LF) &&
  !/\.ring-seat[^{]*\.lvl-frame-wrap::after[^}]*display:\s*none/.test(LF) &&
  !/\.ring-seat[^{]*\.shop-crown[^}]*display:\s*none/.test(ST + LF),
  'a .ring-seat display:none rule exists — crown/frame would vanish from seats');
check('ring seats are absolutely positioned in the ring layer (style.css .ring-seat)',
  /\.ring-seat \{[^}]*position: absolute/.test(ST),
  'no .ring-seat { position: absolute } rule');
check('ring-seat sizing is scene-derived (--seat-d), not a carried-over dock-chip px',
  ST.includes('--seat-d') || APP.includes('--seat-d'),
  'no --seat-d in style.css or app.js — seat diameter must come from fitGameScene, not a fixed px');
check('count badge is the blue disc (#28435C) under the ring-seat name, not a mini-back fan',
  /\.count-badge \{[^}]*background: #28435C/i.test(ST) &&
  !/\.ring-seat[^{]*\.opp-backs/.test(ST),
  'no .count-badge #28435C rule, or .opp-backs still styled for ring seats');

// --- (7) RE-MEASURED: ring-seat collision geometry (GEOMETRY-SPEC §3/§5) ---
// Seat centres (cx, cy, fractions of canvas) clockwise from me (slot 0),
// photo-disc diameter D as a fraction of canvas width, per count.
// Stack (GEOMETRY-SPEC §5, in units of D from the face centre):
//   crown centre −1.01D, frame width 1.72D, name +0.68D,
//   count badge +1.18D, LVL pill +1.59D, item row +2.00D.
// Seat box: width 1.72D (frame), height 3.01D (crown to item row).
// Phone: 390×844. Checks: (a) no two seat boxes overlap at any count;
// (b) bottom stack clears the hand fan (fan top y≈0.805H);
// (c) top crown clears the strip panel (panel bottom y≈0.18H).
// (b) uses Geometry B's MEASURED asymmetric stack (B §5.4), not the
// +2.00D box edge: the real stack reaches ~0.09H below the face
// centre (crown ~0.05H above), so worst bottom is 0.787H (12p B),
// not the box-model 0.776H. The pairwise box keeps 3.01D — B says
// the side-neighbour line is untouched by the correction.
// 12p D = 0.080W per Geometry B (§1.1, N2: identity with 11p).
const RING_SLOTS = {
  2: { D: 0.098, pts: [[0.755, 0.685], [0.496, 0.266]] },
  3: { D: 0.090, pts: [[0.754, 0.690], [0.259, 0.277], [0.740, 0.277]] },
  4: { D: 0.090, pts: [[0.755, 0.685], [0.251, 0.683], [0.258, 0.270], [0.742, 0.269]] },
  5: { D: 0.089, pts: [[0.754, 0.686], [0.253, 0.685], [0.101, 0.486], [0.259, 0.271], [0.740, 0.271]] },
  6: { D: 0.086, pts: [[0.755, 0.689], [0.253, 0.690], [0.100, 0.491], [0.259, 0.278], [0.741, 0.278], [0.905, 0.491]] },
  7: { D: 0.086, pts: [[0.754, 0.689], [0.254, 0.690], [0.101, 0.491], [0.259, 0.278], [0.506, 0.239], [0.741, 0.278], [0.904, 0.491]] },
  8: { D: 0.085, pts: [[0.753, 0.689], [0.497, 0.692], [0.254, 0.690], [0.101, 0.490], [0.260, 0.275], [0.497, 0.251], [0.740, 0.275], [0.904, 0.490]] },
  9: { D: 0.084, pts: [[0.754, 0.687], [0.253, 0.688], [0.099, 0.520], [0.096, 0.359], [0.263, 0.264], [0.505, 0.236], [0.738, 0.266], [0.904, 0.358], [0.902, 0.519]] },
  10: { D: 0.082, pts: [[0.727, 0.682], [0.109, 0.602], [0.095, 0.480], [0.111, 0.331], [0.279, 0.262], [0.505, 0.234], [0.724, 0.264], [0.889, 0.336], [0.905, 0.470], [0.893, 0.605]] },
  11: { D: 0.080, pts: [[0.728, 0.683], [0.271, 0.682], [0.109, 0.603], [0.095, 0.480], [0.111, 0.331], [0.279, 0.263], [0.505, 0.234], [0.725, 0.264], [0.889, 0.336], [0.905, 0.471], [0.894, 0.606]] },
  12: { D: 0.080, pts: [[0.728, 0.684], [0.495, 0.697], [0.270, 0.683], [0.109, 0.603], [0.095, 0.480], [0.111, 0.331], [0.278, 0.262], [0.505, 0.233], [0.726, 0.263], [0.890, 0.336], [0.906, 0.471], [0.894, 0.606]] },
};
const PHONE_W = 390, PHONE_H = 844;
const FAN_TOP_Y = 0.805, STRIP_BOTTOM_Y = 0.18;
// Geometry B §5.4: real label stack extends ~0.09H below the face
// centre (crown ~0.05H above) — the 3.01D box is centred ~0.02H below
// the face, but its +2.00D lower edge still understates the stack.
const STACK_BELOW_H = 0.09;
{
  let worstMargin = -Infinity, worstCount = null, worstPair = null;
  let worstBottom = -Infinity, worstBottomCount = null;
  let worstTop = Infinity, worstTopCount = null;
  for (const [nStr, { D: Dfrac, pts }] of Object.entries(RING_SLOTS)) {
    const n = Number(nStr);
    const D = Dfrac * PHONE_W;
    const boxW = 1.72 * D, boxH = 3.01 * D;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = Math.abs(pts[i][0] - pts[j][0]) * PHONE_W;
        const dy = Math.abs(pts[i][1] - pts[j][1]) * PHONE_H;
        // Axis-aligned boxes overlap iff dx < boxW AND dy < boxH.
        // Margin = clearance on the tighter axis (negative = clear).
        // worst = the LARGEST margin (tightest pair). min would report
        // the FARTHEST pair (-297.7px) and pass vacuously — see §7 fix.
        const margin = Math.min(boxW - dx, boxH - dy);
        if (margin > worstMargin) { worstMargin = margin; worstCount = n; worstPair = [i, j]; }
      }
    }
    const bottom = Math.max(...pts.map((p) => p[1])) + STACK_BELOW_H;
    if (bottom > worstBottom) { worstBottom = bottom; worstBottomCount = n; }
    const top = Math.min(...pts.map((p) => p[1])) - (1.01 * D) / PHONE_H;
    if (top < worstTop) { worstTop = top; worstTopCount = n; }
  }
  check('ring seats: no two seat label-stack boxes overlap at any count 2–12 (390×844 phone)',
    worstMargin < 0,
    `tightest pair ${worstCount}p seats ${worstPair} margin ${worstMargin.toFixed(1)}px (positive = overlap)`);
  check('ring seats: bottom label stack clears the hand fan (y < 0.805H) at every count',
    worstBottom < FAN_TOP_Y,
    `worst ${worstBottomCount}p bottom stack y=${worstBottom.toFixed(3)}H`);
  check('ring seats: top crown clears the strip panel (y > 0.18H) at every count',
    worstTop > STRIP_BOTTOM_Y,
    `worst ${worstTopCount}p crown y=${worstTop.toFixed(3)}H`);
  // Photo-D shrinks monotonically with count (0.098W at 2p → 0.080W at
  // 11p and 12p). 12p was 0.085W in the spec — the one uptick in the
  // whole series — corrected to 0.080W by Geometry B (§1.1, N2:
  // identity with 11p, six convergent lines; no direct disc edge
  // exists). Pin the table AND the monotonic rule.
  const dFracs = Object.entries(RING_SLOTS).map(([n, s]) => [Number(n), s.D]);
  check('ring seats: photo-disc D per count matches GEOMETRY-SPEC §3 + B correction (0.098W@2p → 0.080W@11p, 0.080W@12p)',
    dFracs[0][1] === 0.098 && dFracs[9][1] === 0.080 && dFracs[10][1] === 0.080 &&
    dFracs.every(([, d]) => d >= 0.080 && d <= 0.098) &&
    dFracs.every(([, d], i) => i === 0 || d <= dFracs[i - 1][1]),
    'D fractions: ' + JSON.stringify(Object.fromEntries(dFracs)));
}

// --- (8) strip face geometry, RE-DERIVED (old 58/48/30px pins stripped) ----
// The sunset strip's mini-avatars shrink with count and the samples
// disagree on absolute px (GEOMETRY-SPEC §7), so no absolute face
// height is pinned. What is pinned, from whatever sizes the CSS
// actually declares: (a) the steps go DOWN with count
// (default > many > crowd avatar); (b) each .tob-face box contains
// the ring-only masked frame of the CURRENT (bigger) mini at that
// step — gradient ray = half-diagonal of the 172% frame element =
// 2.432R, mask outer edge at (outer transparent % / 100) * 2.432 R;
// (c) crowd still drops the frame, so its face needs no room.
const faceBase = ruleBody(ST, '\n.tob-face {');
const faceMany = ruleBody(ST, '#turn-order-bar.many .tob-face {');
const faceCrowd = ruleBody(ST, '#turn-order-bar.crowd .tob-face {');
const faceBaseH = px(faceBase, 'height');
const faceManyH = px(faceMany, 'height');
const faceCrowdH = px(faceCrowd, 'height');
const curBase = ruleBody(ST, '#turn-order-bar .tob-entry.cur .avatar {');
const curMany = ruleBody(ST, '#turn-order-bar.many .tob-entry.cur .avatar {');
const curCrowd = ruleBody(ST, '#turn-order-bar.crowd .tob-entry.cur .avatar {');
const curBaseW = px(curBase, 'width');
const curManyW = px(curMany, 'width');
const curCrowdW = px(curCrowd, 'width');
check('strip minis step down with count (current avatar: default > many > crowd)',
  curBaseW !== null && curManyW !== null && curCrowdW !== null &&
  curBaseW > curManyW && curManyW > curCrowdW,
  `cur widths: ${curBaseW} / ${curManyW} / ${curCrowdW}px`);
const outerStop = ringStops ? [...ringStops].reverse().find((s) => s && s.color === 'transparent' && s.pct > 46) : null;
if (outerStop && faceBaseH !== null && faceManyH !== null && curBaseW !== null && curManyW !== null) {
  const outerR = (outerStop.pct / 100) * 2.432;
  check('strip face contains the masked frame of the current mini (default step)',
    faceBaseH >= 2 * outerR * (curBaseW / 2),
    `face ${faceBaseH}px < ${(2 * outerR * (curBaseW / 2)).toFixed(1)}px needed (outer ${outerR.toFixed(2)}R, cur ${curBaseW}px)`);
  check('strip face contains the masked frame of the current mini (many step)',
    faceManyH >= 2 * outerR * (curManyW / 2),
    `face ${faceManyH}px < ${(2 * outerR * (curManyW / 2)).toFixed(1)}px needed (outer ${outerR.toFixed(2)}R, cur ${curManyW}px)`);
} else {
  check('strip face-height arithmetic (needs mask outer stop + face heights + cur widths)', false,
    'outer stop: ' + (outerStop ? outerStop.pct : 'none') +
    ` faces: ${faceBaseH}/${faceManyH} cur: ${curBaseW}/${curManyW}`);
}
check('crowd strip face contains the plain avatar and stays below the many step (frames dropped there)',
  faceCrowdH !== null && curCrowdW !== null && faceCrowdH >= curCrowdW &&
  (faceManyH === null || faceCrowdH < faceManyH),
  'crowd face: ' + faceCrowdH + 'px, crowd cur avatar: ' + curCrowdW + 'px, many face: ' + faceManyH + 'px');

// --- (9) crowd readability -----------------------------------------------------
const crowdName = ruleBody(ST, '#turn-order-bar.crowd .tob-name {');
const crowdNameW = px(crowdName, 'max-width');
check('crowd names truncate at <= 24px (pitch 26.8px)',
  crowdNameW !== null && crowdNameW <= 24, 'max-width: ' + crowdNameW + 'px');
const crowdNext = ruleBody(ST, '#turn-order-bar.crowd .tob-tag.next {');
check('crowd rows show only the এখন tag (এরপর hidden)',
  !!crowdNext && /visibility:\s*hidden/.test(crowdNext),
  crowdNext ? 'not hidden' : 'selector missing');

// --- (10) lobby + board rows now masked (fix-2) --------------------------------------
const seatAvatar = ruleBody(ST, '.seat-row .avatar {');
const seatAvatarW = px(seatAvatar, 'width');
check('lobby seat avatar stays 40px (lobby PASS, do not touch)',
  seatAvatarW === 40, 'got ' + seatAvatarW + 'px');
check('ring-only mask covers .seat-row + .board-row frames',
  LF.includes('.seat-row .lvl-frame-wrap .lvl-frame-img') &&
  LF.includes('.board-row .lvl-frame-wrap .lvl-frame-img') &&
  LF.includes('.seat-row .lvl-frame-wrap::after') &&
  LF.includes('.board-row .lvl-frame-wrap::after'));

// --- (11) base frame geometry untouched -------------------------------------------
const baseImg = ruleBody(LF, '.lvl-frame-img {');
const baseStops = parseGradient(baseImg);
check('base frame mask unchanged (transparent 44%, black 46%, no outer stop)',
  !!baseStops && baseStops.length === 2 &&
  baseStops[0].color === 'transparent' && baseStops[0].pct === 44 &&
  baseStops[1].color === 'black' && baseStops[1].pct === 46,
  'stops: ' + JSON.stringify(baseStops));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.log('Failures:');
  for (const f of failures) console.log(' - ' + f);
  process.exit(1);
}
