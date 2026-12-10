// UNO Adda — Sunset board (v5.26.7): ring render tests (jsdom).
//
// What this file tests, and what it deliberately does NOT test:
//   - It drives the REAL seat renderer — `ringSeatHtml(s, msg, opts)`
//     lifted verbatim from public/app.js (PLAN §6 step 3, same signature
//     as the old oppPodHtml) — together with the REAL helpers it calls
//     (avatarHtml, nameHtml, badgeDotHtml, streakHtml, titleTagHtml)
//     lifted the same way, and the REAL LevelFrames module (ShopApply
//     deleted v5.26.7 — shop REMOVED; the ring's inline crown block was
//     deleted by the F2/F5 diff and the crown checks below assert NO crown.)
//     loaded into the jsdom window. Seat HTML is therefore the
//     implementation's output, not a re-implementation in the test.
//   - It drives the REAL strip functions the same way (turnOrderSeats +
//     paintTurnOrderBar lifted from app.js) and the REAL ringSlots()
//     from public/ring-geometry.js for slot assignment.
//   - What it does NOT drive is renderGame itself: renderGame carries
//     whole-app state (socket, snap, timers) and cannot be lifted, so
//     the thin assembly loop here (slots -> seat elements -> left/top
//     in the #opponents ring layer) mirrors PLAN §6 step 2 by hand.
//     The live phone-size render (PLAN §9) is what proves renderGame's
//     own placement code end to end; these tests prove every piece it
//     assembles, plus the §6 conversion formula (felt centre + dx/rx,
//     dy/ry) applied to the assembled DOM.
//   - jsdom has no layout engine, so "bottom-right" is asserted on the
//     computed left/top percentages, not on pixels.
//
// CONTRACTS PINNED HERE (implementation must meet them):
//   - public/ring-geometry.js exports ringSlots(seats, mySeatId)
//     (see ring-slots.js).
//   - public/app.js defines `function ringSeatHtml(s, msg, opts)` (or a
//     const arrow of the same name) returning ONE seat's HTML string,
//     like oppPodHtml. It must emit, per PLAN §5 + the shared naming
//     contract (tests-tablearound.md, hook-audit.md §4):
//       .ring-seat + .opp, data-voice-mark=<seat id>, data-player-id
//       for human seats INCLUDING me (audit §4 rule 1 / B3+B6);
//       id="my-seat" on me, containing #my-avatar + #my-info (H19/H21);
//       .av-wrap around avatar + turn-ring; .opp-name with nameHtml(s);
//       .turn-ring SVG on the CURRENT seat only (with .turn-ring-fg);
//       .count-badge[data-count="<cardCount>"] whose whole text is
//       exactly the bare card count (audit H7 + friendroom Part D);
//       level frame (.lvl-frame-wrap, data-tier/data-level) when the
//       level is known, gold-swapped when frame_gold is equipped;
//       crown (.shop-crown) when limited_crown is equipped; item
//       badges (.shop-badges) when equipped; NO .opp-sub / .opp-backs /
//       .mini-back anywhere, and NO "🃏" / "pts" / score text anywhere
//       in any seat (the old "🃏 N · pts" sub-line is dead by design).
//   - #opponents is the ring layer INSIDE #table-scene (PLAN §6 step 2);
//     seats are positioned by inline left/top %; my seat is
//     bottom-right (left > 50% AND top > 50% — the shared checkRing
//     rule — and right-most of the bottom row).
//   - Strip title row is #turn-order-title / .tob-title ("UNO ADDA" +
//     ROOM code) above #turn-order-bar in index.html (PLAN §6 step 6).
//   - Seat sizing is scene-derived: ring-seat CSS sizes from
//     var(--seat-d) (fitGameScene setting it is pinned by
//     test/table-around.js, not here).
//
// LVL PILL — READ BEFORE TOUCHING (audit F8 + tests-tablearound.md
// assumption 3, superseding PLAN §5.6's mechanism): the visible "LVL
// pill" is the ribbon painted ON THE FRAME PNG/SVG itself.
// LevelFrames.wrapAvatar() emits NO .lvl-badge, and
// .lvl-frame-wrap .lvl-badge is display:none by the owner-final
// 2026-11-25 rule (level-frames.css, pinned by test/pill-hidden.js).
// This file therefore asserts NO .lvl-badge anything — neither
// presence nor visibility. It asserts the frame img (.lvl-frame-img,
// in a level wrap or a shop wrap) is present, visible (computed
// display/visibility), and not hidden by any .ring-seat CSS rule.
// If the build re-enables a separate badge on seats, that contradicts
// the standing rule — flag it, do not extend this test to allow it.
//
// G1 — LEVEL-UNKNOWN SEATS (PLAN §4 + shop-g1.diff, landed together
// with the ring): a seat whose level has not landed yet but which has
// frame_gold / limited_crown equipped gets a SHOP-ONLY wrap
// (.shop-frame-wrap, data-shop-frame="gold"|"crown") carrying the
// gold frame img and/or crown — NOT a level wrap, NO data-tier /
// data-level, never a guessed LV. This depends on shop-g1.diff
// (applyAvatarShop + shopWrapHtml) AND on the ring slice relaxing
// avatarHtml's `framed !== inner` guard so applyAvatarShop runs for
// bare avatars too (see the note in shop-g1.diff). A seat with
// nothing shop-frame-ish equipped still renders a plain avatar.
//
// DE-DUPLICATION BOUNDARY vs test/hook-preservation.js (do not
// re-assert what it pins under a different name — same names here):
//   hook-preservation OWNS: Layer A static hook pins; the 6-seat
//   end-to-end render through real renderGame (rotated order, B2);
//   #my-avatar.onclick survival (B8); #btn-sort in #action-row (B9);
//   rebuild stability / no duplicate ids (B14); CATCH + UNO-count at
//   6p (B12). THIS file ADDS: the same contract at EVERY count 2–12
//   and every my-index (bottom-right, hooks, count badge, timer
//   ring); strip order vs turnOrderSeats at both directions +
//   finished-seat handling; equipped rendering depth (gold frame,
//   crown, badges, nameglow, G1 shop wrap); 2v2 team tint; AFK;
//   spectator (no #my-seat, slot 0 = seats[0]); title row; --seat-d
//   CSS usage. Where the two files check the same property at 6p
//   (e.g. exactly one turn-ring), this file is the per-count
//   extension of its 6p anchor, not a second pin.
// F4 NOTE: test/phasefix.js:694-713 pins the old dock (.opp-chip
// counts, dock OUTSIDE #table-scene, no .opp without .opp-chip) and
// directly contradicts the ring; a separate agent is rewriting it —
// this file does not touch it, and names it here so the integrator
// can deconflict. test/division.js:356 (.opp-dock in CSS) is the same
// story; this file asserts nothing about dock CSS.
//
// If ring-geometry.js or ringSeatHtml does not exist yet this file
// FAILS with a named MISSING-IMPLEMENTATION message (exit 1) — it
// never passes vacuously. See tests-new.md.
//
// Plain `node test/ring-render.js` — NO wrangler, NO server, NO network.
// Exits non-zero on the FIRST failure (house style: shop-apply.js).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');

let ringSlots;
try {
  ({ ringSlots } = await import('../public/ring-geometry.js'));
} catch (e) {
  console.log('MISSING IMPLEMENTATION: cannot import ringSlots from public/ring-geometry.js');
  console.log('  Expected module: public/ring-geometry.js exporting ringSlots(seats, mySeatId).');
  console.log('  Import error: ' + (e && e.message ? e.message : e));
  process.exit(1);
}
if (typeof ringSlots !== 'function') {
  console.log('MISSING IMPLEMENTATION: public/ring-geometry.js does not export a ringSlots function.');
  process.exit(1);
}

let passCount = 0;
function check(name, cond, extra) {
  if (cond) {
    passCount++;
    console.log('PASS  ' + name + (extra !== undefined ? ' — ' + extra : ''));
  } else {
    console.log('FAIL  ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : ''));
    process.exit(1);
  }
}
function failMissing(what, detail) {
  console.log('MISSING IMPLEMENTATION: ' + what);
  if (detail) console.log('  ' + detail);
  process.exit(1);
}

const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
const levelFramesCss = fs.readFileSync(path.join(pub, 'level-frames.css'), 'utf8');
// Shop REMOVED (v5.26.7): shop-apply.css is deleted — the ring loads
// without it (empty string keeps the css concatenation working).
const shopApplyCss = fs.existsSync(path.join(pub, 'shop-apply.css')) ? fs.readFileSync(path.join(pub, 'shop-apply.css'), 'utf8') : '';
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');

// ------------------------------------------------------------ lift helpers (house style: game-fit.js,
// but brace-matched instead of regex-terminated — game-fit's `\n}`
// terminator mis-lifts one-line functions such as esc(), whose body
// ends on the same line, and would swallow the next function).
// Top-level functions/consts in app.js are lifted verbatim so the
// tests run the shipped code, not a copy of it. The scanner skips
// strings, template literals (with ${} nesting), and comments, so
// braces inside them never miscount.
function extractBraced(startBraceIdx) {
  let i = startBraceIdx;
  let depth = 0;
  let state = 'code'; // code | sq | dq | tmpl | lineComment | blockComment
  const tmplStack = []; // brace depth at which each ${ opened
  while (i < appJs.length) {
    const ch = appJs[i];
    const nx = appJs[i + 1];
    if (state === 'code') {
      if (ch === '/' && nx === '/') { state = 'lineComment'; i += 2; continue; }
      if (ch === '/' && nx === '*') { state = 'blockComment'; i += 2; continue; }
      if (ch === "'") { state = 'sq'; i++; continue; }
      if (ch === '"') { state = 'dq'; i++; continue; }
      if (ch === '`') { state = 'tmpl'; i++; continue; }
      if (ch === '{') { depth++; i++; continue; }
      if (ch === '}') {
        // A `}` at exactly the depth where a ${ opened closes that
        // ${ expression (back to template state, depth unchanged);
        // any other `}` closes a real brace.
        if (tmplStack.length && depth === tmplStack[tmplStack.length - 1]) {
          tmplStack.pop();
          state = 'tmpl';
          i++;
          continue;
        }
        depth--;
        if (depth === 0 && tmplStack.length === 0) return appJs.slice(startBraceIdx, i + 1);
        i++;
        continue;
      }
      i++;
      continue;
    }
    if (state === 'lineComment') { if (ch === '\n') state = 'code'; i++; continue; }
    if (state === 'blockComment') { if (ch === '*' && nx === '/') { state = 'code'; i += 2; continue; } i++; continue; }
    if (state === 'sq' || state === 'dq') {
      const q = state === 'sq' ? "'" : '"';
      if (ch === '\\') { i += 2; continue; }
      if (ch === q) state = 'code';
      i++;
      continue;
    }
    // template literal: backtick ends it, ${ re-enters code.
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') { state = 'code'; i++; continue; }
    if (ch === '$' && nx === '{') { tmplStack.push(depth); state = 'code'; i += 2; continue; }
    i++;
  }
  return null;
}
function liftFunction(name) {
  const head = appJs.match(new RegExp('^function ' + name + '\\(', 'm')) ||
    appJs.match(new RegExp('^const ' + name + ' = \\([^)]*\\) =>', 'm'));
  if (!head) return null;
  const open = appJs.indexOf('{', head.index);
  if (open === -1) return null;
  const body = extractBraced(open);
  return body === null ? null : appJs.slice(head.index, open + body.length);
}
function liftConst(name) {
  const head = appJs.match(new RegExp('^const ' + name + ' = \\{', 'm'));
  if (!head) return null;
  const open = appJs.indexOf('{', head.index);
  if (open === -1) return null;
  const body = extractBraced(open);
  return body === null ? null : appJs.slice(head.index, open + body.length);
}

const ringSeatSrc = liftFunction('ringSeatHtml');
if (!ringSeatSrc) {
  failMissing('public/app.js has no ringSeatHtml.',
    'Expected `function ringSeatHtml(s, msg, opts)` (IMPLEMENTATION-PLAN.md §6 step 3). The implementation diff has not landed yet.');
}
for (const fn of ['avatarHtml', 'nameHtml', 'badgeDotHtml', 'streakHtml', 'titleTagHtml', 'badgeTier', 'frameCls', 'turnOrderSeats', 'paintTurnOrderBar', 'handDiffStats', 'mkElFromHtml', 'tobSig']) {
  if (!liftFunction(fn)) failMissing('public/app.js has no ' + fn + ' to lift.', 'ring-render.js lifts the real helpers alongside ringSeatHtml; a missing helper means the base code moved.');
}
for (const c of ['NAME_COLOR_HEX', 'TITLE_LABELS']) {
  if (!liftConst(c)) failMissing('public/app.js has no top-level const ' + c + '.', 'nameHtml/titleTagHtml need it.');
}
// miniBacksHtml is slated for DELETION (PLAN §5: count badge replaces
// it). Lift the real one only if ringSeatHtml still references it; if
// it references a deleted helper, that is a real bug, not a test gap.
let miniBacksSrc = '';
if (ringSeatSrc.includes('miniBacksHtml')) {
  miniBacksSrc = liftFunction('miniBacksHtml');
  if (!miniBacksSrc) failMissing('ringSeatHtml calls miniBacksHtml but app.js no longer defines it.', 'Either delete the call (PLAN §5) or restore the helper.');
}

// ------------------------------------------------------------ jsdom page (real index.html + real CSS + real modules)
const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
const { window } = dom;
const doc = window.document;
{
  const style = doc.createElement('style');
  style.textContent = css + '\n' + levelFramesCss + '\n' + shopApplyCss;
  doc.head.appendChild(style);
}
function loadModuleIntoWindow(file) {
  const src = fs.readFileSync(path.join(pub, file), 'utf8');
  const script = doc.createElement('script');
  script.textContent = src;
  doc.head.appendChild(script);
}
loadModuleIntoWindow('level-frames.js');
// Shop REMOVED (v5.26.7): shop-apply.js is deleted — nothing to load.
if (fs.existsSync(path.join(pub, 'shop-apply.js'))) loadModuleIntoWindow('shop-apply.js');
check('render: real LevelFrames module loads in the jsdom window', !!window.LevelFrames && typeof window.LevelFrames.wrapAvatar === 'function');
check('render: ShopApply is ABSENT (shop REMOVED v5.26.7 — no module, no badgesHtml, no applyAvatarShop)', !window.ShopApply);

// Evaluate the lifted render functions into the jsdom window in ONE
// eval (shared global lexical scope), with a levelForPlayerId stub:
// seats in these fixtures carry explicit s.level, so the stub is only
// consulted for unknown-level seats — where it correctly returns null
// (plain avatar, never a guessed LV 1; PLAN §4 G1).
// esc() is NOT lifted: it is a one-liner whose regex literal breaks
// brace-matching, so the harness provides the identical one-liner
// (copied from app.js:2748) and pins its behaviour with a check below.
// It is test infrastructure, not code under test.
const prelude = `
function $(id) { return document.getElementById(id); }
function levelForPlayerId(pid) { return null; }
let lastTobSig = null; // F8 (v5.26.9): paintTurnOrderBar's signature-guard state, lifted with tobSig below
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
// v5.26.9-DIFF: paintTurnOrderBar is signature-guarded now — its
// lastBarSig lives here, in the lifted scope, like the other
// module-level lets the harness provides.
let lastBarSig = null;
`;
const lifted = [
  liftConst('NAME_COLOR_HEX'), liftConst('TITLE_LABELS'),
  liftFunction('frameCls'), liftFunction('badgeTier'),
  liftFunction('badgeDotHtml'), liftFunction('streakHtml'), liftFunction('nameHtml'),
  liftFunction('titleTagHtml'), liftFunction('avatarHtml'),
  liftFunction('handDiffStats'), liftFunction('mkElFromHtml'),
  miniBacksSrc, ringSeatSrc,
  liftFunction('turnOrderSeats'), liftFunction('tobSig'), liftFunction('paintTurnOrderBar'),
].filter(Boolean).join('\n');
try {
  window.eval(prelude + lifted);
} catch (e) {
  failMissing('lifted render functions do not evaluate in jsdom: ' + e.message,
    'The lift uses brace-matching from the function head. If the implementation changed the shape, update the lift — do not weaken the test.');
}
check('render: harness esc() matches the shipped escaping',
  window.esc('<a>&"\'') === '&lt;a&gt;&amp;&quot;&#39;');
for (const fn of ['ringSeatHtml', 'avatarHtml', 'turnOrderSeats', 'tobSig', 'paintTurnOrderBar']) {
  check('render: lifted ' + fn + ' is callable in the jsdom window', typeof window[fn] === 'function');
}

// ------------------------------------------------------------ fixtures
const NAMES = ['Tanvir', 'AR AsiF', 'polo ar', 'Hussain Rahul', 'Ruhan', 'Taigar', 'Mehedi', 'Sarifuddin', 'RJARIF', 'Anik', 'Skalfaz', 'Mandy'];
function mkSeat(i, opts) {
  const o = opts || {};
  return {
    id: 'seat-' + i,
    playerId: 2000 + i,
    name: NAMES[i] || ('Player ' + i),
    avatar: i % 4,
    photo: o.photo === undefined ? 'photo-' + i + '.jpg' : o.photo,
    isYou: !!o.isYou,
    isCurrent: !!o.isCurrent,
    cardCount: o.cardCount !== undefined ? o.cardCount : 7,
    score: o.score || 0,
    wins: o.wins || 0,
    winStreak: o.winStreak || 0,
    bounty: o.bounty || 0,
    level: o.level === undefined ? 5 + i : o.level,
    equipped: o.equipped || {},
    connected: o.connected !== false,
    isBot: !!o.isBot,
    afk: !!o.afk,
    team: o.team || null,
    rank: o.rank || null,
    title: o.title || null,
    nameColor: o.nameColor || null,
  };
}
// A standard game: me + a crown/frame/vip seat + a clan seat + a bot +
// an unknown-level human + varied card counts (incl. 0 and 1).
function mkMsg(n, opts) {
  const o = opts || {};
  const meIdx = o.meIdx !== undefined ? o.meIdx : 0;
  const currentIdx = o.currentIdx !== undefined ? o.currentIdx : 1;
  // The bot seat is second-to-last — but never me (a bot gets no
  // data-player-id, so a bot-me would break the hook checks).
  const botIdx = n >= 4 ? (meIdx === n - 2 ? n - 3 : n - 2) : -1;
  const seats = [];
  for (let i = 0; i < n; i++) {
    seats.push(mkSeat(i, {
      isYou: i === meIdx,
      isCurrent: i === currentIdx,
      cardCount: [7, 3, 1, 12, 0, 5, 9, 2, 4, 6, 8, 11][i],
      level: i === n - 1 ? null : 5 + i, // last seat: level not landed yet (G1)
      equipped: i === 1
        ? { frame: 'frame_gold', crown: 'limited_crown', vip: 'vip_badge', nameglow: 'nameglow_plate' }
        : i === 2 ? { clan: 'clan_flag' } : i === meIdx ? { crown: 'limited_crown' }
        // G1 seat: level unknown AND shop frame+crown equipped — the
        // G1-fixed render must show them via .shop-frame-wrap (never
        // a guessed LV). Needs shop-g1.diff + the avatarHtml guard
        // relaxation (see header).
        : i === n - 1 ? { frame: 'frame_gold', crown: 'limited_crown' } : {},
      isBot: i === botIdx,
      photo: i === botIdx ? null : undefined,
      team: o.teams ? o.teams[i] : null,
      wins: i === 1 ? 160 : 0, // gold badge dot on seat 1
      winStreak: i === 1 ? 3 : 0,
    }));
  }
  if (o.currentIdx === null || o.currentIdx === undefined) seats.forEach((s) => { s.isCurrent = false; });
  if (o.finishOrder) {
    o.finishOrder.forEach((id) => {
      const s = seats.find((x) => x.id === id);
      if (s) { s.rank = 1; s.cardCount = 0; }
    });
  }
  return {
    seats,
    game: {
      direction: o.direction !== undefined ? o.direction : 1,
      phase: 'playing',
      finishOrder: o.finishOrder || [],
      unoSuspect: o.unoSuspect || null,
      unoWindow: o.unoWindow || null,
      turnEndsAt: Date.now() + 20000,
      turnMs: 30000,
      currentColor: 'red',
      drawPileCount: 40,
    },
    room: {
      code: 'FEQ563', liveKind: o.liveKind || 'quick', mode: o.mode || 'classic',
      bet: 100, roundNo: 1, maxSeats: 12, hostSeatId: 'seat-0', status: 'playing',
      rules: {},
    },
  };
}

// Assembly loop — the PLAN §6 step 2 mirror (see header). The ring
// layer is #opponents inside #table-scene; seats are absolutely
// positioned by left/top in %, computed from the felt centre + dx/rx,
// dy/ry (GEOMETRY-SPEC §6). The conversion below uses the sample
// proportions (felt RX = 36.5% of scene width, RY = 17% of scene
// height, centre 50%/50%): the live implementation uses the live felt
// geometry instead, but the formula is the same.
function renderRing(msg) {
  const me = msg.seats.find((s) => s.isYou);
  const slots = ringSlots(msg.seats, me ? me.id : null);
  const layer = doc.getElementById('opponents');
  layer.innerHTML = slots.map(({ seat, slot }) => window.ringSeatHtml(seat, msg, {
    slot,
    mate: !!(me && me.team && seat.team && seat.team === me.team),
  })).join('');
  [...layer.children].forEach((el, k) => {
    el.style.left = (50 + slots[k].x * 36.5).toFixed(2) + '%';
    el.style.top = (50 + slots[k].y * 17).toFixed(2) + '%';
  });
  return { slots, layer };
}
function visibleTurnRings(layer) {
  return [...layer.querySelectorAll('.turn-ring')].filter((el) => !el.classList.contains('hidden'));
}
// The count-badge hook, pinned exactly (audit H7 + friendroom Part D):
// .count-badge[data-count="<cardCount>"] whose WHOLE text is exactly
// the bare card count. No fallback to a class-contains search, no
// text-only match — the selector IS the contract. A badge reading
// "🃏 7" or "7 cards" fails here by design.
function countBadgeFor(seatEl, count) {
  if (!seatEl) return null;
  const badge = seatEl.querySelector('.count-badge[data-count]');
  if (!badge) return null;
  if (badge.dataset.count !== String(count)) return null;
  if (badge.textContent.trim() !== String(count)) return null;
  return badge;
}
// The old "🃏 N · pts" sub-line is dead by design (PLAN §5.5): no
// .opp-sub, no fanned mini-backs, and no 🃏 / pts / score text
// anywhere in the seat — not even on my seat (friendroom note:
// "no pts/🃏/score text anywhere in the seat"). NOTE the tension
// with PLAN §5.5's aside ("score … for me, in the my-seat line"):
// the friendroom instruction governs here, per the parent — a score
// on any seat fails this check.
function seatHasNoDeadCountFormat(seatEl) {
  if (!seatEl) return false;
  if (seatEl.querySelector('.opp-sub, .opp-backs, .mini-back')) return false;
  const text = seatEl.textContent || '';
  if (text.includes('🃏') || /pts/.test(text)) return false;
  return true;
}
// The LVL pill is the ribbon ON the frame img (audit F8): the check
// is that the frame img is present and actually rendered — not masked
// away, not hidden — in a level wrap or a shop wrap (G1).
function frameImgVisible(seatEl) {
  const img = seatEl ? seatEl.querySelector('.lvl-frame-img') : null;
  if (!img) return false;
  const cs = window.getComputedStyle(img);
  return cs.display !== 'none' && cs.visibility !== 'hidden' && !!img.getAttribute('src');
}
// CSS-side companion: no rule whose selector mentions .ring-seat may
// hide or mask away the frame img / crown / wrap. (The DOM check
// above is the primary one; this catches a rule that hides them
// before any seat renders. The turn-bar crowd rule that hides a
// .shop-frame-wrap frame img is NOT a .ring-seat rule and is fine.)
function noRingSeatHidesFrame() {
  const allCss = css + '\n' + levelFramesCss + '\n' + shopApplyCss;
  const rules = allCss.split('}');
  for (const rule of rules) {
    const parts = rule.split('{');
    if (parts.length < 2) continue;
    const sel = parts[0];
    const body = parts.slice(1).join('{');
    if (!sel.includes('.ring-seat')) continue;
    if (!/\.lvl-frame-img|\.shop-crown|\.lvl-frame-wrap|\.shop-frame-wrap/.test(sel)) continue;
    if (/display\s*:\s*none/.test(body) || /visibility\s*:\s*hidden/.test(body)) return false;
  }
  return true;
}
function seatElFor(layer, seatId) {
  return layer.querySelector('[data-voice-mark="' + seatId + '"]');
}

// ------------------------------------------------------------ 1. structure (fails fast pre-implementation)
console.log('--- ring-render: structure (ring layer + strip title row)');
{
  const opponents = doc.getElementById('opponents');
  const scene = doc.getElementById('table-scene');
  check('structure: #opponents exists', !!opponents);
  check('structure: #opponents is the ring layer INSIDE #table-scene (PLAN §6 step 2)',
    !!scene && scene.contains(opponents), opponents ? opponents.parentElement.id : 'no #opponents');
  check('structure: #table-scene still holds the table + piles (ring is a layer, not a replacement)',
    !!doc.getElementById('table') && !!doc.getElementById('pile-area') && scene.contains(doc.getElementById('table')));
  // Strip title row: #turn-order-title / .tob-title (shared contract).
  // Accept either the id or the class — the behaviour pinned is the
  // row itself ("UNO ADDA" + ROOM code, above the strip), not one
  // spelling of its hook; the stub ships both.
  const titleEl = doc.getElementById('turn-order-title') || doc.querySelector('.tob-title');
  check('structure: strip title row #turn-order-title / .tob-title exists in the game view',
    !!titleEl && doc.getElementById('view-game').contains(titleEl));
  check('structure: title row shows "UNO ADDA" + the ROOM code label',
    !!titleEl && titleEl.textContent.includes('UNO ADDA') && /ROOM/.test(titleEl.textContent),
    titleEl && titleEl.textContent.trim().slice(0, 60));
  const htmlIdxTitle = html.indexOf('turn-order-title');
  const htmlIdxStrip = html.indexOf('id="turn-order-bar"');
  check('structure: title row sits ABOVE the turn-order strip in the markup',
    htmlIdxTitle !== -1 && htmlIdxStrip !== -1 && htmlIdxTitle < htmlIdxStrip,
    'title@' + htmlIdxTitle + ' strip@' + htmlIdxStrip);
  check('structure: .ring-seat is absolutely positioned (PLAN §6 step 2)',
    /\.ring-seat\s*\{[^}]*position:\s*absolute/.test(css), 'no `.ring-seat { position: absolute }` in style.css');
  check('structure: #opponents ring layer is absolutely positioned over the scene',
    /#opponents[^}]*position:\s*absolute/.test(css), 'no absolute #opponents rule in style.css');
  // --seat-d (shared contract): ring-seat sizing is scene-derived
  // from the var. The fitGameScene side (setting it) is pinned by
  // test/table-around.js; this file pins the consumption side.
  check('structure: --seat-d exists and ring-seat sizing consumes it (var(--seat-d))',
    css.includes('--seat-d') && /\.ring-seat[^{]*\{[^}]*var\(--seat-d[,)]/.test(css),
    'no .ring-seat rule using var(--seat-d) in style.css');
  check('structure: no .ring-seat rule hides/masks the frame img, crown, or wrap',
    noRingSeatHidesFrame(), 'a .ring-seat rule sets display:none / visibility:hidden on a frame/crown selector');
}

// ------------------------------------------------------------ 2. my seat bottom-right at every count
console.log('--- ring-render: my seat is the bottom-right slot at every count');
for (let n = 2; n <= 12; n++) {
  for (const meIdx of [0, Math.floor(n / 2), n - 1]) {
    const msg = mkMsg(n, { meIdx, currentIdx: (meIdx + 1) % n });
    const { slots, layer } = renderRing(msg);
    const myEl = doc.getElementById('my-seat');
    check(`${n}p me=seats[${meIdx}]: my seat keeps id="my-seat" (PLAN §2 hook)`, !!myEl);
    check(`${n}p me=seats[${meIdx}]: my seat is slot 0`, slots[0].seat.isYou === true);
    check(`${n}p me=seats[${meIdx}]: my seat element IS the slot-0 element`,
      !!myEl && myEl === layer.children[0]);
    // Bottom row = top% >= 50 + 1.0*17 = 67%; me must be its right-most seat.
    const placed = [...layer.children].map((el) => ({ el, left: parseFloat(el.style.left), top: parseFloat(el.style.top) }));
    const bottom = placed.filter((p) => p.top >= 67);
    const maxLeft = Math.max(...bottom.map((p) => p.left));
    const myLeft = parseFloat(myEl.style.left);
    const myTop = parseFloat(myEl.style.top);
    check(`${n}p me=seats[${meIdx}]: my seat sits in the bottom row (top ${myTop}%) and is its right-most seat (left ${myLeft}% vs max ${maxLeft}%)`,
      myTop >= 67 && myLeft === maxLeft, { left: myLeft, top: myTop, maxLeft });
    // Shared checkRing rule: my seat is bottom-right, left > 50% AND
    // top > 50% (same rule test/table-around.js checkRing uses).
    check(`${n}p me=seats[${meIdx}]: my seat is bottom-right by the checkRing rule (left ${myLeft}% > 50%, top ${myTop}% > 50%)`,
      myLeft > 50 && myTop > 50, { left: myLeft, top: myTop });
    check(`${n}p me=seats[${meIdx}]: my seat is positioned by inline left/top % (like every ring seat)`,
      !!myEl && myEl.style.left.endsWith('%') && myEl.style.top.endsWith('%'),
      myEl && (myEl.style.left + ' / ' + myEl.style.top));
    check(`${n}p me=seats[${meIdx}]: my seat is a ring seat (.ring-seat, friendroom Part D check 2)`,
      !!myEl && myEl.classList.contains('ring-seat'));
    check(`${n}p me=seats[${meIdx}]: my seat carries the voice/profile hooks (.opp + data-voice-mark + data-player-id, audit §4 rule 1 / B3+B6)`,
      myEl.classList.contains('opp') && myEl.dataset.voiceMark === msg.seats[meIdx].id &&
      myEl.dataset.playerId === String(msg.seats[meIdx].playerId));
    check(`${n}p me=seats[${meIdx}]: my seat contains #my-avatar + #my-info (H19/H21; B7 extended to every count)`,
      !!myEl && !!myEl.querySelector('#my-avatar') && !!myEl.querySelector('#my-info'));
    check(`${n}p me=seats[${meIdx}]: my seat shows .count-badge[data-count] with the bare card count`,
      !!countBadgeFor(myEl, msg.seats[meIdx].cardCount),
      myEl && myEl.textContent.slice(0, 60));
  }
}

// ------------------------------------------------------------ 3. timer ring on the current seat ONLY
console.log('--- ring-render: timer ring present on the current seat only');
for (const n of [2, 6, 10, 11, 12]) {
  // Current = me.
  {
    const msg = mkMsg(n, { meIdx: 0, currentIdx: 0 });
    const { layer } = renderRing(msg);
    const rings = visibleTurnRings(layer);
    check(`${n}p current=me: exactly ONE visible timer ring in the ring`, rings.length === 1, rings.length);
    check(`${n}p current=me: the ring is on my seat`, rings[0] && doc.getElementById('my-seat').contains(rings[0]));
    check(`${n}p current=me: the ring carries .turn-ring-fg + .turn-ring-bg (startTimerBar targets, B11)`,
      rings.length === 1 && !!rings[0].querySelector('.turn-ring-fg') && !!rings[0].querySelector('.turn-ring-bg'));
    const myRing = doc.getElementById('my-ring');
    check(`${n}p current=me: #my-ring exists on my seat and is not hidden (PLAN §2 hook)`,
      !!myRing && !myRing.classList.contains('hidden'));
  }
  // Current = another seat.
  {
    const curIdx = Math.min(2, n - 1);
    const curId = 'seat-' + curIdx;
    const msg = mkMsg(n, { meIdx: 0, currentIdx: curIdx });
    const { layer } = renderRing(msg);
    const rings = visibleTurnRings(layer);
    check(`${n}p current=${curId}: exactly ONE visible timer ring in the ring`, rings.length === 1, rings.length);
    const curEl = seatElFor(layer, curId);
    check(`${n}p current=${curId}: the ring is on the current seat, not on me`,
      rings[0] && curEl.contains(rings[0]) && !doc.getElementById('my-seat').contains(rings[0]));
    check(`${n}p current=${curId}: the ring carries .turn-ring-fg + .turn-ring-bg (startTimerBar targets, B11)`,
      rings.length === 1 && !!rings[0].querySelector('.turn-ring-fg') && !!rings[0].querySelector('.turn-ring-bg'));
    const myRing = doc.getElementById('my-ring');
    check(`${n}p current=${curId}: #my-ring is absent or hidden on my seat (not my turn)`,
      !myRing || myRing.classList.contains('hidden'));
  }
  // Nobody current (e.g. between rounds): no timer ring anywhere.
  {
    const msg = mkMsg(n, { meIdx: 0, currentIdx: null });
    const { layer } = renderRing(msg);
    check(`${n}p nobody current: ZERO visible timer rings`, visibleTurnRings(layer).length === 0);
  }
}

// ------------------------------------------------------------ 4. level frame + crown from s.equipped
console.log('--- ring-render: level frame render from s.equipped (crown gone — shop REMOVED v5.26.7)');
{
  const msg = mkMsg(6, { meIdx: 0, currentIdx: 1 });
  const { layer } = renderRing(msg);
  // Seat 1: level 6, frame_gold + limited_crown + vip + nameglow.
  const crowned = seatElFor(layer, 'seat-1');
  check('frame: crowned seat has a level-frame wrap (.lvl-frame-wrap)', !!crowned.querySelector('.lvl-frame-wrap'));
  const frameImg = crowned.querySelector('.lvl-frame-img');
  check('frame: crowned seat wears its LEVEL frame (frame_gold ignored — shop REMOVED v5.26.7)',
    !!frameImg && !frameImg.getAttribute('src').includes('frame_gold'), frameImg && frameImg.getAttribute('src'));
  check('frame: crowned seat shows NO crown (limited_crown gone — shop REMOVED v5.26.7)', !crowned.querySelector('.shop-crown'));
  const crownImg = crowned.querySelector('.shop-crown');
  check('frame: no crown art on the crowned seat (shop REMOVED v5.26.7)', !crownImg);
  // LVL pill = the ribbon ON the frame img (audit F8): the frame img
  // itself must be present and rendered — no .lvl-badge assertions
  // anywhere in this file, by design (see header).
  check('frame: crowned seat frame img is present and rendered (not hidden/masked away)',
    frameImgVisible(crowned));
  const wrap = crowned.querySelector('.lvl-frame-wrap');
  check('frame: level wrap carries the real level (data-tier lvl05, data-level 6 — no guessed LV)',
    !!wrap && wrap.dataset.tier === 'lvl05' && wrap.dataset.level === '6',
    wrap && ('tier=' + wrap.dataset.tier + ' level=' + wrap.dataset.level));
  check('frame: crowned seat shows NO item badges (shop REMOVED v5.26.7)',
    !crowned.querySelector('.shop-badges') && !crowned.querySelector('.shop-badge-vip'));
  check('frame: crowned seat name does NOT glow (nameglow_plate gone — shop REMOVED v5.26.7)',
    !crowned.querySelector('.shop-nameglow'));
  check('frame: crowned seat keeps its gold badge dot (160 wins)',
    !!crowned.querySelector('.badge-dot.dot-gold'));
  check('frame: crowned seat keeps its streak flame (🔥3)', crowned.textContent.includes('🔥3'));
  // Seat 2: level 7, clan flag only — frame, NO crown, NO gold frame.
  const clan = seatElFor(layer, 'seat-2');
  check('frame: clan seat has a level frame but NO crown', !!clan.querySelector('.lvl-frame-wrap') && !clan.querySelector('.shop-crown'));
  check('frame: clan seat frame img is present and rendered', frameImgVisible(clan));
  check('frame: clan seat shows NO clan badge (shop REMOVED v5.26.7)', !clan.querySelector('.shop-badge-clan'));
  const clanImg = clan.querySelector('.lvl-frame-img');
  check('frame: clan seat keeps its LEVEL frame (not gold)', !!clanImg && !clanImg.getAttribute('src').includes('frame_gold'));
  // Me (seat 0): level 5 + crown, no frame_gold — crown rides the level frame.
  const meEl = doc.getElementById('my-seat');
  check('frame: my seat (crown equipped, level known) shows NO crown (shop REMOVED v5.26.7)', !meEl.querySelector('.shop-crown'));
  check('frame: my seat frame img is present and rendered', frameImgVisible(meEl));
  // Bot seat (second-to-last, never me): no level, no photo, sprite
  // avatar — NO frame, NO crown, and no shop wrap (bots own no items).
  const botSeat = msg.seats.find((s) => s.isBot);
  check('frame: fixture has a bot seat', !!botSeat);
  const bot = seatElFor(layer, botSeat.id);
  check('frame: bot seat has NO level frame (bots have no level)', !bot.querySelector('.lvl-frame-wrap'));
  check('frame: bot seat has NO shop wrap (bots own no shop items)', !bot.querySelector('.shop-frame-wrap'));
  check('frame: bot seat has NO crown', !bot.querySelector('.shop-crown'));
  check('frame: bot seat still renders its sprite avatar', !!bot.querySelector('.avatar'));
  // Last seat (seat-5): human, level NOT landed yet (G1) — frame_gold
  // + crown equipped. G1-fixed render: a SHOP-ONLY wrap carries them
  // (.shop-frame-wrap, data-shop-frame="gold"); NO level wrap, NO
  // data-tier/data-level (never a guessed LV 1); photo intact.
  // Depends on shop-g1.diff + the avatarHtml guard relaxation (header).
  const unknown = seatElFor(layer, 'seat-5');
  check('frame: G1 seat has NO level frame (level unknown — never a guessed LV)',
    !unknown.querySelector('.lvl-frame-wrap'));
  // Shop REMOVED (v5.26.7): the G1 seat's equipped frame_gold renders
  // NOTHING — no .shop-frame-wrap, no gold frame img, no crown
  // (ringSeatHtml's inline crown block was deleted by the F2/F5 diff).
  const shopWrap = unknown.querySelector('.shop-frame-wrap');
  check('frame: G1 seat has NO shop wrap (.shop-frame-wrap gone)',
    !shopWrap, unknown.innerHTML.slice(0, 200));
  check('frame: G1 seat has NO gold frame img',
    !unknown.querySelector('.board-frame-img') && !unknown.querySelector('.shop-frame-img'));
  check('frame: G1 seat shows NO crown (limited_crown gone — shop REMOVED v5.26.7)',
    !unknown.querySelector('.shop-crown'));
  check('frame: G1 seat still renders its PHOTO (never initials)',
    !!unknown.querySelector('img.avatar-img'));
}

// ------------------------------------------------------------ 5. strip order equals turnOrderSeats order
console.log('--- ring-render: strip order equals turnOrderSeats order');
{
  const bar = doc.getElementById('turn-order-bar');
  const stripIds = () => [...bar.querySelectorAll('.tob-entry')].map((el) => el.dataset.seat);
  const expectedIds = (msg) => window.turnOrderSeats(msg).map((s) => s.id);
  for (const n of [2, 4, 6, 12]) {
    for (const direction of [1, -1]) {
      const msg = mkMsg(n, { meIdx: 0, currentIdx: 1, direction });
      window.paintTurnOrderBar(msg);
      check(`${n}p dir ${direction > 0 ? '+1' : '-1'}: strip order == turnOrderSeats order`,
        JSON.stringify(stripIds()) === JSON.stringify(expectedIds(msg)),
        'strip=' + stripIds().join(',') + ' expected=' + expectedIds(msg).join(','));
      const arrows = [...bar.querySelectorAll('.tob-arrow')].map((el) => el.textContent);
      check(`${n}p dir ${direction > 0 ? '+1' : '-1'}: strip arrows point ${direction > 0 ? '→' : '←'} (Reverse flips them)`,
        arrows.length > 0 && arrows.every((a) => a === (direction > 0 ? '→' : '←')), arrows.join(','));
      check(`${n}p dir ${direction > 0 ? '+1' : '-1'}: first strip entry is tagged এখন (current)`,
        bar.querySelector('.tob-entry.cur .tob-tag') && bar.querySelector('.tob-entry.cur .tob-tag').textContent === 'এখন');
    }
  }
  // Finished seat (two-winners): dropped from the strip, STAYS on the ring.
  {
    const msg = mkMsg(6, { meIdx: 0, currentIdx: 1, finishOrder: ['seat-3'] });
    window.paintTurnOrderBar(msg);
    check('two-winners: finished seat is dropped from the strip', !stripIds().includes('seat-3'), stripIds().join(','));
    const { layer } = renderRing(msg);
    check('two-winners: finished seat STAYS on the ring (PLAN §1c.5)', !!seatElFor(layer, 'seat-3'));
    check('two-winners: finished seat still shows its count badge (0 cards)',
      !!countBadgeFor(seatElFor(layer, 'seat-3'), 0));
  }
}

// ------------------------------------------------------------ 6. count badge + per-seat anatomy, every count
// Per-count extension of hook-preservation B3/B4/B5 (6p anchors):
// same selectors, every count 2–12.
console.log('--- ring-render: count badge + seat anatomy at every count');
for (let n = 2; n <= 12; n++) {
  const msg = mkMsg(n, { meIdx: 0, currentIdx: 1 });
  const { layer } = renderRing(msg);
  // Friendroom Part D check (1)/(2), per count: n-1 opponent ring
  // seats + #my-seat as a ring seat = n .ring-seat in #opponents.
  check(`${n}p: ${n - 1} opponent ring seats (#opponents .ring-seat:not(#my-seat))`,
    layer.querySelectorAll('.ring-seat:not(#my-seat)').length === n - 1,
    layer.querySelectorAll('.ring-seat:not(#my-seat)').length);
  check(`${n}p: ${n} ring seats total in #opponents (opponents + #my-seat)`,
    layer.querySelectorAll('.ring-seat').length === n);
  check(`${n}p: ${n} .opp seats in #opponents`,
    layer.querySelectorAll('.opp').length === n);
  msg.seats.forEach((s) => {
    const el = seatElFor(layer, s.id);
    check(`${n}p ${s.id}: count badge .count-badge[data-count="${s.cardCount}"] with bare-integer text`,
      !!countBadgeFor(el, s.cardCount), el ? el.textContent.slice(0, 80) : 'no seat element');
    check(`${n}p ${s.id}: no dead count format (.opp-sub / mini-backs / 🃏 / pts anywhere in the seat)`,
      seatHasNoDeadCountFormat(el));
    check(`${n}p ${s.id}: name renders (.opp-name non-empty)`,
      !!el.querySelector('.opp-name') && el.querySelector('.opp-name').textContent.trim().length > 0);
    check(`${n}p ${s.id}: .av-wrap holds the avatar (photo img.avatar-img or sprite .avatar)`,
      !!el.querySelector('.av-wrap') &&
      (!!el.querySelector('img.avatar-img') || !!el.querySelector('.avatar')));
    check(`${n}p ${s.id}: seat carries data-voice-mark (audit H4)`,
      !!el && el.dataset.voiceMark === s.id);
    if (s.isBot) {
      check(`${n}p ${s.id} (bot): NO data-player-id (bots have no profile, audit H5)`,
        !!el && !el.dataset.playerId);
    } else {
      check(`${n}p ${s.id} (human): data-player-id present`,
        !!el && el.dataset.playerId === String(s.playerId));
    }
  });
  check(`${n}p: no fanned mini-backs anywhere in the ring (count badge replaces them)`,
    layer.querySelectorAll('.opp-backs, .mini-back').length === 0);
}

// ------------------------------------------------------------ 7. teams, AFK, spectator
// (CATCH + UNO-count chip at 6p are hook-preservation B12's pin —
// not re-asserted here. Voice/profile hooks at 6p are B3's pin —
// the per-count versions live in §6 above.)
console.log('--- ring-render: teams / AFK / spectator');
{
  const msg = mkMsg(6, {
    meIdx: 0, currentIdx: 1,
    teams: ['a', 'b', 'a', 'b', 'a', 'b'], mode: '2v2',
  });
  const { layer } = renderRing(msg);
  const mate = seatElFor(layer, 'seat-2');
  check('teams: my team-mate (seat-2, team a) carries .team-mate', mate.classList.contains('team-mate'));
  check('teams: an opponent (seat-1, team b) does NOT carry .team-mate',
    !seatElFor(layer, 'seat-1').classList.contains('team-mate'));
  // AFK tag rides on the seat that is afk.
  const msgAfk = mkMsg(4, { meIdx: 0, currentIdx: 1 });
  msgAfk.seats[3].afk = true;
  const { layer: layerAfk } = renderRing(msgAfk);
  check('afk: the AFK seat shows its 💤 tag', !!seatElFor(layerAfk, 'seat-3').querySelector('.afk-tag'));
}
{
  // Spectator: nobody isYou — no rotation, no #my-seat.
  const msg = mkMsg(6, { meIdx: 0, currentIdx: 1 });
  msg.seats.forEach((s) => { s.isYou = false; });
  const { slots, layer } = renderRing(msg);
  check('spectator: no #my-seat element is rendered', !doc.getElementById('my-seat'));
  check('spectator: slot 0 is seats[0] (no rotation)', slots[0].seat === msg.seats[0]);
  check('spectator: every seat still renders with its hooks',
    msg.seats.every((s) => !!seatElFor(layer, s.id)));
}

console.log('\nring-render: ' + passCount + ' PASS, 0 FAIL');
