// UNO Adda v5.26.7 — Sunset board edge-cases DOM tests (ring seat HTML).
//
// Standalone: `node tests-new/edge-cases-dom.js` (jsdom only; no wrangler,
// no server, no owner account). Tree resolution is the same as
// tests-new/edge-cases.js ($EDGE_TREE, else ../scratch-edge, else
// ../../uno-adda-cf-v5.26.7, else ../../uno-adda-cf).
//
// Two buckets:
//   ok / FAIL on structure guards — these assert the base as it stands
//     (container ids, hook attributes, CSS rules) and must PASS on base.
//   NOT-IMPLEMENTED — every check that needs `ringSeatHtml` (NEW). On the
//     unmodified base d23566d the function does not exist, so these record
//     NA; that is EXPECTED. Once the ring lands they become real FAIL/PASS
//     checks: the function is extracted from app.js and evaluated in a
//     vm sandbox with STUBBED avatar/name helpers (declared below), so the
//     assertions test the RING's own markup decisions (classes, data
//     attributes, rank badge, photo passthrough, timer-ring placement),
//     not the avatar internals. The full integration check remains the
//     phone-size render (PLAN §9).
// Exit code: 0 = all ok; 1 = any FAIL; 2 = no FAIL but some NOT-IMPLEMENTED.
//
// Spec: ../v5.26.7-patches/edge-cases.md (§0 pins ringSeatHtml's contract:
// opts {mate, compact, slot}; root emits data-ring-slot; my seat root has
// id="my-seat"; finished seats get class `finished` + .rank-badge "1st"/"2nd").
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0, na = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}
function checkNA(label, why) { na++; console.log('  NA   -', label, '|', why); }

function findTree() {
  const cands = [];
  if (process.env.EDGE_TREE) cands.push(process.env.EDGE_TREE);
  cands.push(path.resolve(__dirname, '..', '..', 'scratch-edge'));
  cands.push(path.resolve(__dirname, '..', '..', 'uno-adda-cf-v5.26.7'));
  cands.push(path.resolve(__dirname, '..', '..', 'uno-adda-cf'));
  for (const c of cands) {
    if (fs.existsSync(path.join(c, 'src', 'room.js')) && fs.existsSync(path.join(c, 'public', 'app.js'))) return c;
  }
  return null;
}
const TREE = findTree();
if (!TREE) { console.log('FAIL - no tree under test found (set EDGE_TREE)'); process.exit(1); }
console.log('tree:', TREE);
const appJs = fs.readFileSync(path.join(TREE, 'public', 'app.js'), 'utf8');
const styleCss = fs.readFileSync(path.join(TREE, 'public', 'style.css'), 'utf8');
const indexHtml = fs.readFileSync(path.join(TREE, 'public', 'index.html'), 'utf8');

// jsdom from the tree's node_modules (the patches dir has none of its own).
let JSDOM = null;
try {
  const req = createRequire(path.join(TREE, 'package.json'));
  ({ JSDOM } = req('jsdom'));
} catch (e) {
  console.log('FAIL - jsdom not resolvable from tree node_modules:', e.message);
  process.exit(1);
}
const dom = new JSDOM(indexHtml);
const doc = dom.window.document;

function extractFunction(src, name) {
  const re = new RegExp('(?:^|\\n)function ' + name + '\\s*\\(');
  const m = re.exec(src);
  if (!m) return null;
  // Body brace = the first '{' AFTER the parameter list's closing ')'
  // (a default like `opts = {}` contains braces that must not end the scan).
  let p = src.indexOf('(', m.index);
  let pd = 0, q = p;
  for (; q < src.length; q++) {
    if (src[q] === '(') pd++;
    else if (src[q] === ')') { pd--; if (pd === 0) break; }
  }
  if (pd !== 0) return null;
  let i = src.indexOf('{', q);
  if (i < 0) return null;
  let depth = 0;
  const start = m.index + (src[m.index] === '\n' ? 1 : 0);
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) break; }
  }
  if (depth !== 0) return null;
  return src.slice(start, i + 1);
}

// ------------------------------------------------------------ structure guards (pass on base)
console.log('--- structure guards (base must pass)');
check('G1 #opponents container exists', !!doc.getElementById('opponents'));
check('G2 #my-seat exists with #my-avatar and #my-ring (.turn-ring)',
  !!doc.getElementById('my-seat') && !!doc.getElementById('my-avatar') && !!doc.getElementById('my-ring'));
check('G3 #match-clock sits in the top bar, before #table-scene',
  (() => {
    const mc = doc.getElementById('match-clock');
    const ts = doc.getElementById('table-scene');
    const tb = doc.getElementById('game-topbar');
    return !!mc && !!ts && !!tb && tb.contains(mc)
      && (mc.compareDocumentPosition(ts) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  })());
check('G4 .spectating CSS hides hand/actions/draw',
  /#view-game\.spectating #action-row/.test(styleCss) && /#view-game\.spectating #my-hand/.test(styleCss));
check('G5 .opp-chip.team-mate gold rule exists',
  /\.opp-chip\.team-mate\s*\{[^}]*border-color: var\(--gold-bright\)/.test(styleCss));
check('G6 .avatar-initials hidden by CSS (backstop)',
  /\.avatar-initials \{ display: none !important; \}/.test(styleCss));
check('G7 pod fn (ringSeatHtml if present, else oppPodHtml) emits team-mate, data-voice-mark, data-player-id, turn-ring when current',
  (() => {
    const fn = extractFunction(appJs, 'ringSeatHtml') || extractFunction(appJs, 'oppPodHtml') || '';
    return /team-mate/.test(fn) && /data-voice-mark/.test(fn) && /data-player-id/.test(fn) && /turn-ring/.test(fn);
  })());
check('G8 #table-scene exists (ring layer target)', !!doc.getElementById('table-scene'));

// ------------------------------------------------------------ ringSeatHtml (NEW)
console.log('--- ring seat HTML: ringSeatHtml (NEW)');
const ringSrc = extractFunction(appJs, 'ringSeatHtml');
if (!ringSrc) {
  for (const id of ['E1-D1', 'E1-D2', 'E2-D1', 'E3-D1', 'E4-D1', 'E5-D1', 'E5-D2', 'E6-D1', 'E6-D2']) {
    checkNA(id, 'ringSeatHtml not implemented in this tree');
  }
  checkNA('E5-D3 no .board-initials in game-view paths', 'ringSeatHtml absent; game-view check deferred to the ring build');
  console.log(`\nedge-cases-dom: ${pass} ok, ${fail} FAIL, ${na} NOT-IMPLEMENTED (tree: ${TREE})`);
  console.log(fail > 0 ? 'RESULT: FAIL' : 'RESULT: NOT-IMPLEMENTED — ringSeatHtml absent; expected on the unmodified base.');
  process.exit(fail > 0 ? 1 : 2);
}

// Evaluate ringSeatHtml in a vm sandbox with STUBBED helpers. The stubs are
// declared here on purpose: they let the test assert what the RING does with
// the seat (photo passthrough via avatarHtml, mate/finished/timer markup)
// without depending on the real avatar/level/shop implementations.
let lowDataFlag = false;
const avatarCalls = [];
const sandbox = {
  console,
  // esc: minimal HTML escape, mirroring app.js behaviour for test names.
  esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  fpSettings: () => ({ lowData: lowDataFlag }),
  levelForPlayerId: () => null,
  avatarHtml: (s) => {
    avatarCalls.push(s.id);
    // Stub mirrors avatarHtml's CONTRACT (photo -> img, never initials):
    // the real function is tested in edge-cases.js (E5-S1). What matters
    // here is that ringSeatHtml CALLS avatarHtml with the seat.
    if (s && s.photo) return `<span class="avatar has-photo"><img class="avatar-img" src="${s.photo}" alt=""></span>`;
    return `<span class="avatar av0"></span>`;
  },
  nameHtml: (s) => String(s.name || ''),
  badgeDotHtml: () => '', streakHtml: () => '', titleTagHtml: () => '',
  miniBacksHtml: () => '',
  window: {}, document: doc, ShopApply: undefined, LevelFrames: undefined,
};
sandbox.window.ShopApply = undefined;
vm.createContext(sandbox);
let ringSeatHtml = null;
try {
  vm.runInContext(ringSrc + '\nringSeatHtml;', sandbox);
  ringSeatHtml = vm.runInContext('ringSeatHtml', sandbox);
} catch (e) {
  console.log('  NA   - ringSeatHtml present but not evaluable with stubs:', e.message);
  console.log(`\nedge-cases-dom: ${pass} ok, ${fail} FAIL, ${na + 1} NOT-IMPLEMENTED (tree: ${TREE})`);
  process.exit(2);
}
if (typeof ringSeatHtml !== 'function') {
  console.log('  FAIL - ringSeatHtml extracted but is not a function');
  process.exit(1);
}

function seat(o = {}) {
  return {
    id: o.id || 's1', name: o.name || 'Test', isBot: false, ready: true,
    connected: o.connected !== false, inVoice: false, nameColor: null, title: null,
    cardSkin: 'classic', avatarFrame: 'none', equipped: o.equipped || {}, afk: false,
    playerId: o.playerId ?? 1001, winStreak: 0, bounty: 0, avatar: 0,
    photo: o.photo === undefined ? 'https://example.test/photo-s1.jpg' : o.photo,
    wins: 0, team: o.team ?? null, score: 0, cardCount: o.cardCount ?? 7,
    rank: o.rank ?? null, isCurrent: !!o.isCurrent, isYou: !!o.isYou,
  };
}
function msgFor(seats, o = {}) {
  return {
    type: 'state',
    room: { code: 'TEST', mode: o.mode || 'classic', rules: {}, status: 'playing', hostSeatId: seats[0].id, roundNo: 1, quick: false, bet: 0, maxSeats: seats.length, liveKind: o.liveKind || null, matchEndsAt: o.matchEndsAt || null },
    you: { seatId: (seats.find((s) => s.isYou) || {}).id ?? null, token: 't', spectator: !!o.spectator },
    seats,
    game: {
      phase: 'playing', yourHand: [], topCard: null, discardTop: [], currentColor: 'red',
      direction: o.direction ?? 1, drawPileCount: 50, pendingDraw: 0, pendingKind: null,
      finishOrder: o.finishOrder || [], canChallenge: false, youMustPickColor: false, drewCardId: null,
      unoSuspect: o.unoSuspect || null, unoWindow: o.unoWindow || null, legalCardIds: [],
      turnEndsAt: null, turnMs: 30000, isYourTurn: false, lastPlaySeatId: null,
    },
  };
}
function parseSeatHtml(html) {
  const frag = JSDOM.fragment(html);
  const el = frag.firstElementChild;
  return el;
}

// E1-D1: mate tint.
{
  const s = seat({ id: 's2', team: 'a' });
  const m = msgFor([seat({ id: 's0', team: 'a', isYou: true }), s, seat({ id: 's3', team: 'b' })]);
  const elMate = parseSeatHtml(ringSeatHtml(s, m, { mate: true, slot: 2 }));
  const elNon = parseSeatHtml(ringSeatHtml(seat({ id: 's3', team: 'b' }), m, { mate: false, slot: 3 }));
  check('E1-D1 mate seat gets team-mate; non-mate does not; hooks kept (opp, data-voice-mark, data-player-id, data-ring-slot)',
    elMate && elMate.classList.contains('team-mate') && elMate.classList.contains('opp')
    && elMate.getAttribute('data-voice-mark') === 's2' && elMate.getAttribute('data-player-id') === '1001'
    && elMate.getAttribute('data-ring-slot') === '2'
    && elNon && !elNon.classList.contains('team-mate'));
  const meEl = parseSeatHtml(ringSeatHtml(seat({ id: 's0', team: 'a', isYou: true }), m, { mate: true, slot: 0 }));
  check('E1-D1b my own seat never gets team-mate (even though my team matches mine)',
    meEl && !meEl.classList.contains('team-mate') && meEl.id === 'my-seat');
}
// E1-D2: CSS covers ring seats once the ring lands (only checked now that it has).
check('E1-D2 CSS styles team-mate on ring seats (.ring-seat.team-mate or equivalent)',
  /\.ring-seat\.team-mate/.test(styleCss) || /\.ring-seat[^{]*\.team-mate/.test(styleCss)
  || /\.team-mate[^{]*\{[^}]*gold/i.test(styleCss));

// E2-D1: spectator render has no my-seat.
{
  const seats = [seat({ id: 's0' }), seat({ id: 's1', isCurrent: true }), seat({ id: 's2' })];
  const m = msgFor(seats, { spectator: true });
  const els = seats.map((s, k) => parseSeatHtml(ringSeatHtml(s, m, { slot: k })));
  check('E2-D1 spectator render: no id=my-seat, every seat keeps opp + data-voice-mark',
    els.every((el) => el && el.id !== 'my-seat' && el.classList.contains('opp') && el.getAttribute('data-voice-mark'))
    && els[1].querySelector('.turn-ring') !== null);
}

// E3-D1: Division 2p — clock untouched, timer ring on current seat only.
{
  const seats = [seat({ id: 's0', isYou: true, isCurrent: true }), seat({ id: 's1' })];
  const m = msgFor(seats, { liveKind: 'division', matchEndsAt: Date.now() + 600000 });
  const meEl = parseSeatHtml(ringSeatHtml(seats[0], m, { slot: 0 }));
  const opEl = parseSeatHtml(ringSeatHtml(seats[1], m, { slot: 1 }));
  check('E3-D1 Division 2p: current seat (me) has exactly one .turn-ring, opponent has none',
    meEl.querySelectorAll('.turn-ring').length === 1 && opEl.querySelectorAll('.turn-ring').length === 0);
  check('E3-D1b #match-clock still present in the top bar (ring did not move it)',
    !!doc.getElementById('match-clock') && doc.getElementById('game-topbar').contains(doc.getElementById('match-clock')));
}

// E4-D1: rebuild across two snapshots (turn advanced, count changed).
{
  const mk = (current, count) => {
    const seats = [seat({ id: 's0', isYou: true, isCurrent: current === 0, cardCount: 7 }),
      seat({ id: 's1', isCurrent: current === 1, cardCount: count }),
      seat({ id: 's2', isCurrent: current === 2, cardCount: 5 })];
    return { seats, m: msgFor(seats) };
  };
  const A = mk(1, 6), B = mk(2, 5);
  const htmlA = A.seats.map((s, k) => ringSeatHtml(s, A.m, { slot: k }));
  const htmlB = B.seats.map((s, k) => ringSeatHtml(s, B.m, { slot: k }));
  const orderA = htmlA.map((h) => parseSeatHtml(h).getAttribute('data-voice-mark'));
  const orderB = htmlB.map((h) => parseSeatHtml(h).getAttribute('data-voice-mark'));
  const ringA = htmlA.map((h) => parseSeatHtml(h).querySelector('.turn-ring') !== null);
  const ringB = htmlB.map((h) => parseSeatHtml(h).querySelector('.turn-ring') !== null);
  check('E4-D1 rebuild across snapshots: same seat order/slots, timer ring moves to the new current seat',
    JSON.stringify(orderA) === JSON.stringify(['s0', 's1', 's2'])
    && JSON.stringify(orderB) === JSON.stringify(['s0', 's1', 's2'])
    && JSON.stringify(ringA) === JSON.stringify([false, true, false])
    && JSON.stringify(ringB) === JSON.stringify([false, false, true]));
}

// E5-D1/D2: low-data photos.
{
  const s = seat({ id: 's1' });
  const m = msgFor([seat({ id: 's0', isYou: true }), s]);
  avatarCalls.length = 0;
  lowDataFlag = true;
  const elLow = parseSeatHtml(ringSeatHtml(s, m, { slot: 1 }));
  const callsLow = [...avatarCalls];
  avatarCalls.length = 0;
  lowDataFlag = false;
  const elFull = parseSeatHtml(ringSeatHtml(s, m, { slot: 1 }));
  const imgLow = elLow.querySelector('img.avatar-img');
  const imgFull = elFull.querySelector('img.avatar-img');
  check('E5-D1 ring seat with a photo keeps <img class=avatar-img> (same URL) in low-data AND full mode; no initials span',
    !!imgLow && !!imgFull && imgLow.getAttribute('src') === s.photo && imgFull.getAttribute('src') === s.photo
    && !elLow.textContent.includes('TE') && elLow.querySelector('.board-initials') === null
    && callsLow.includes('s1'), { callsLow });
  const noPhoto = parseSeatHtml(ringSeatHtml(seat({ id: 's9', photo: null }), m, { slot: 3 }));
  check('E5-D1b photo-less seat still renders the sprite path (no crash, no photo img)',
    !!noPhoto && noPhoto.querySelector('img.avatar-img') === null);
  check('E5-D2 ringSeatHtml source contains no boardAvatarHtml call and no lowData check',
    !/boardAvatarHtml/.test(ringSrc) && !/lowData/.test(ringSrc));
}
check('E5-D3 no .board-initials in any game-view markup path (board-modal only)',
  !/board-initials/.test(indexHtml) && !/boardAvatarHtml/.test(indexHtml));

// E6-D1/D2: finished seats.
{
  const fin1 = seat({ id: 's1', rank: 1, cardCount: 0 });
  const fin2 = seat({ id: 's2', rank: 2, cardCount: 0 });
  const act = seat({ id: 's3', rank: null, cardCount: 4, isCurrent: true });
  const m = msgFor([seat({ id: 's0', isYou: true }), fin1, fin2, act], { finishOrder: ['s1', 's2'] });
  const el1 = parseSeatHtml(ringSeatHtml(fin1, m, { slot: 1 }));
  const el2 = parseSeatHtml(ringSeatHtml(fin2, m, { slot: 2 }));
  const elA = parseSeatHtml(ringSeatHtml(act, m, { slot: 3 }));
  const badge = (el) => el.querySelector('.rank-badge');
  check('E6-D1 rank 1: finished + badge 1st, photo kept, count 0, no timer ring / CATCH / UNO chip',
    el1.classList.contains('finished') && badge(el1) && badge(el1).textContent.includes('1st')
    && el1.querySelector('img.avatar-img') !== null && el1.querySelector('.turn-ring') === null
    && el1.querySelector('[data-catch]') === null && el1.querySelector('[data-uno-count]') === null);
  check('E6-D1b rank 2: finished + badge 2nd',
    el2.classList.contains('finished') && badge(el2) && badge(el2).textContent.includes('2nd'));
  check('E6-D1c unfinished seat: no finished class, no rank badge, timer ring present (isCurrent)',
    !elA.classList.contains('finished') && badge(elA) === null && elA.querySelector('.turn-ring') !== null);
  check('E6-D2 finished winner still findable as #opponents .opp[data-voice-mark] (bounce target)',
    el1.classList.contains('opp') && el1.getAttribute('data-voice-mark') === 's1');
}
// CSS for finished seats + rank badge (only meaningful once the ring exists).
check('E6-D2b CSS has .ring-seat.finished dimming and .rank-badge rules',
  /\.ring-seat\.finished/.test(styleCss) && /\.rank-badge/.test(styleCss));

console.log(`\nedge-cases-dom: ${pass} ok, ${fail} FAIL, ${na} NOT-IMPLEMENTED (tree: ${TREE})`);
if (fail > 0) { console.log('RESULT: FAIL'); process.exit(1); }
if (na > 0) { console.log('RESULT: NOT-IMPLEMENTED'); process.exit(2); }
console.log('RESULT: PASS');
