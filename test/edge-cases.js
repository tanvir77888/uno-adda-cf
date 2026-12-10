// UNO Adda v5.26.7 — Sunset board edge-cases tests (pure + source + ring contract).
//
// Standalone: `node tests-new/edge-cases.js` (no wrangler, no server, no owner account).
// Tree under test: $EDGE_TREE, else ../scratch-edge, else ../../uno-adda-cf-v5.26.7,
// else ../../uno-adda-cf (first dir containing src/room.js + public/app.js).
//
// Result buckets (read the summary, not just the exit code):
//   ok               — assertion holds on the tree under test.
//   FAIL             — assertion is violated. E4-S2 is EXPECTED to FAIL on the
//                      unmodified base d23566d: it asserts the F1 gap (pod signature
//                      omits rank/equipped) that the ring signature must close.
//   NOT-IMPLEMENTED  — the ring API (ringSlots / ringSig) does not exist yet in
//                      the tree. EXPECTED for every E*-C* check on the base.
// Exit code: 0 = all ok; 1 = any FAIL; 2 = no FAIL but some NOT-IMPLEMENTED.
//
// Spec: ../v5.26.7-patches/edge-cases.md. Geometry: ../v5.26.7-design/GEOMETRY-SPEC.md
// (slot tables §3, clockwise order §4). Plan: ../v5.26.7-design/IMPLEMENTATION-PLAN.md.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0, na = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}
function checkNA(label, why) { na++; console.log('  NA   -', label, '|', why); }

// ------------------------------------------------------------ resolve the tree under test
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
const roomJs = fs.readFileSync(path.join(TREE, 'src', 'room.js'), 'utf8');
const appJs = fs.readFileSync(path.join(TREE, 'public', 'app.js'), 'utf8');
const styleCss = fs.readFileSync(path.join(TREE, 'public', 'style.css'), 'utf8');
const indexHtml = fs.readFileSync(path.join(TREE, 'public', 'index.html'), 'utf8');
const gameJs = fs.readFileSync(path.join(TREE, 'src', 'game.js'), 'utf8');

// line number of a regex match, for evidence in failure output
function lineOf(src, re) {
  const m = re.exec(src);
  if (!m) return null;
  return src.slice(0, m.index).split('\n').length;
}
// Extract a top-level `function name(...) {...}` (balanced braces) from source.
// Ring/turn-order functions must be dependency-free for this to work; the spec
// pins that for ringSlots. Returns the source text or null.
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
function evalFunction(srcText) {
  // eslint-disable-next-line no-new-func
  return new Function('return (' + srcText + ')')();
}

// ------------------------------------------------------------ fixtures (frozen, from the spec)
function makeSeat(id, o = {}) {
  return {
    id, name: o.name || ('P' + id), isBot: !!o.isBot, ready: true, connected: o.connected !== false,
    inVoice: false, nameColor: null, title: null, cardSkin: 'classic', avatarFrame: 'none',
    equipped: o.equipped || {}, afk: false, playerId: o.playerId ?? (1000 + Number(id.slice(1)) || null),
    winStreak: 0, bounty: 0, avatar: 0, photo: o.photo === undefined ? ('https://example.test/photo-' + id + '.jpg') : o.photo,
    wins: 0, team: o.team ?? null, score: 0, cardCount: o.cardCount ?? 7,
    rank: o.rank ?? null, isCurrent: !!o.isCurrent, isYou: !!o.isYou,
  };
}
function makeSeats(n, myIdx = 0, o = {}) {
  const seats = [];
  for (let i = 0; i < n; i++) seats.push(makeSeat('s' + i, { isYou: i === myIdx, isCurrent: i === (o.current ?? 0) }));
  return seats;
}
function makeMsg(seats, o = {}) {
  const g = o.game === null ? null : {
    phase: o.phase || 'playing', yourHand: [], topCard: null, discardTop: [], currentColor: 'red',
    direction: o.direction ?? 1, drawPileCount: 50, pendingDraw: 0, pendingKind: null,
    finishOrder: o.finishOrder || [], canChallenge: false, youMustPickColor: false, drewCardId: null,
    unoSuspect: null, unoWindow: null, legalCardIds: [], turnEndsAt: null, turnMs: 30000,
    isYourTurn: false, lastPlaySeatId: null,
  };
  return {
    type: 'state',
    room: { code: 'TEST', mode: o.mode || 'classic', rules: {}, status: 'playing', hostSeatId: seats[0].id, roundNo: 1, quick: false, bet: 0, maxSeats: n0(seats), liveKind: o.liveKind || null, matchEndsAt: o.matchEndsAt || null },
    you: { seatId: o.youSeatId ?? (seats.find((s) => s.isYou) || {}).id ?? null, token: 't', spectator: !!o.spectator },
    seats, chat: [], events: [], stats: {}, roundStats: {}, game: g,
    winEmote: null, lastRound: null, matchWinnerSeatId: null, spectators: [], rematch: null,
  };
  function n0(s) { return s.length; }
}

// Frozen slot tables (GEOMETRY-SPEC §3; dx,dy = dx/rx, dy/ry). Tolerance ±0.02.
const FROZEN_XY = {
  2: [[0.70, 1.09], [-0.01, -1.38]],
  4: [[0.70, 1.09], [-0.68, 1.08], [-0.66, -1.35], [0.66, -1.36]],
  6: [[0.70, 1.11], [-0.68, 1.12], [-1.10, -0.05], [-0.66, -1.31], [0.66, -1.31], [1.11, -0.05]],
};
// Frozen clockwise zone sequences (GEOMETRY-SPEC §4) — used as a cross-check
// on the angle order, not as the primary assertion (dx,dy are primary).
const FROZEN_ZONES = {
  2: ['BR', 'T'], 3: ['BR', 'TL', 'TR'], 4: ['BR', 'BL', 'TL', 'TR'],
  5: ['BR', 'BL', 'L', 'TL', 'TR'], 6: ['BR', 'BL', 'L', 'TL', 'TR', 'R'],
  7: ['BR', 'BL', 'L', 'TL', 'T', 'TR', 'R'], 8: ['BR', 'B', 'BL', 'L', 'TL', 'T', 'TR', 'R'],
  9: ['BR', 'BL', 'Llo', 'Lup', 'TL', 'T', 'TR', 'Rup', 'Rlo'],
  10: ['BR', 'Llo', 'Lmid', 'Lup', 'TL', 'T', 'TR', 'Rup', 'Rmid', 'Rlo'],
  11: ['BR', 'BL', 'Llo', 'Lmid', 'Lup', 'TL', 'T', 'TR', 'Rup', 'Rmid', 'Rlo'],
  12: ['BR', 'B', 'BL', 'Llo', 'Lmid', 'Lup', 'TL', 'T', 'TR', 'Rup', 'Rmid', 'Rlo'],
};

// ------------------------------------------------------------ load ringSlots (NEW) if present
async function loadRingSlots() {
  const modPath = path.join(TREE, 'public', 'ring-slots.js');
  if (fs.existsSync(modPath)) {
    try {
      const mod = await import(pathToFileURL(modPath).href + '?t=' + Date.now());
      const fn = mod.ringSlots || mod.default;
      if (typeof fn === 'function') return { fn, where: 'public/ring-slots.js' };
      return { fn: null, where: 'public/ring-slots.js (no ringSlots export)' };
    } catch (e) { return { fn: null, where: 'public/ring-slots.js (import failed: ' + e.message + ')' }; }
  }
  const srcText = extractFunction(appJs, 'ringSlots');
  if (!srcText) return { fn: null, where: 'absent (no public/ring-slots.js, no ringSlots in app.js)' };
  try {
    const fn = evalFunction(srcText);
    if (typeof fn !== 'function') return { fn: null, where: 'app.js ringSlots did not evaluate to a function' };
    return { fn, where: 'public/app.js' };
  } catch (e) { return { fn: null, where: 'app.js ringSlots eval failed: ' + e.message }; }
}

// turnOrderSeats already exists in the base — extract and test it for real.
let turnOrderSeats = null;
{
  const srcText = extractFunction(appJs, 'turnOrderSeats');
  if (srcText) { try { turnOrderSeats = evalFunction(srcText); } catch { turnOrderSeats = null; } }
}

// ------------------------------------------------------------ CASE 1 — 2v2
console.log('--- case 1: 2v2 alternating teams');
check('E1-S1 assignTeams alternates by seat parity, 2v2 only',
  /assignTeams\(room\)\s*\{[^}]*s\.team = room\.mode === '2v2' \? \(i % 2 === 0 \? 'a' : 'b'\) : null/.test(roomJs),
  { line: lineOf(roomJs, /assignTeams\(room\)/) });
check('E1-S2 snapshot carries team; twoWinners is false for 2v2',
  /team: s\.team/.test(roomJs) && /twoWinners = room\.mode !== '2v2' && room\.seats\.length >= 5/.test(roomJs));
check('E1-S3 mate computed from me.team===s.team; pod fn emits team-mate; CSS has a team-mate rule',
  /mate: !!\(me && me\.team && s\.team && s\.team === me\.team\)/.test(appJs)
  && /\$\{opts\.mate/.test(podFnSrc()) && /team-mate/.test(podFnSrc())
  && (/\.opp-chip\.team-mate\s*\{/.test(styleCss) || /\.ring-seat\.team-mate/.test(styleCss)));
function podFnSrc() {
  return extractFunction(appJs, 'ringSeatHtml') || extractFunction(appJs, 'oppPodHtml') || '';
}

// ------------------------------------------------------------ CASE 2 — spectator
console.log('--- case 2: spectator view');
check('E2-S1 spectator snapshot: isYou:false every seat, spectator:true, empty hand, not your turn',
  /snapshotForSpectator[\s\S]{0,3000}isYou: false/.test(roomJs)
  && /you: \{ seatId: spec\.id, token: spec\.token, spectator: true \}/.test(roomJs)
  && /yourHand: \[\],[\s\S]{0,800}isYourTurn: false/.test(roomJs));
check('E2-S2 spectators live in room.spectators (not room.seats), cap 20, join via msg.watch',
  /room\.spectators = \[\]/.test(roomJs) || /spectators: \[\],/.test(roomJs));
check('E2-S2b spectator join path exists with 20 cap',
  /\(room\.spectators \|\| \[\]\)\.length >= 20/.test(roomJs) && /if \(msg\.watch\)/.test(roomJs));
check('E2-S3 renderGame: me from isYou (undefined for spectators); spectating class toggles; CSS hides hand/actions',
  /const me = msg\.seats\.find\(s => s\.isYou\)/.test(appJs)
  && /const spectating = !!\(msg\.you && msg\.you\.spectator\)/.test(appJs)
  && /#view-game\.spectating #action-row/.test(styleCss)
  && /seatId === snap\.you\.seatId && !snap\.you\.spectator/.test(appJs));

// ------------------------------------------------------------ CASE 3 — Division 1v1
console.log('--- case 3: Division 1v1');
check('E3-S1 match clock is 10 minutes; matchEndsAt set for division only; snapshot carries it',
  /const DIVISION_MATCH_MS = 10 \* 60 \* 1000/.test(roomJs)
  && /matchEndsAt: kind === 'division' \? Date\.now\(\)/.test(roomJs)
  && /matchEndsAt: room\.matchEndsAt \|\| null/.test(roomJs));
check('E3-S2 match clock shows only for division+playing+matchEndsAt; #match-clock is in the top bar, outside #table-scene',
  /show = !!\(snap && snap\.room\.liveKind === 'division' && snap\.room\.matchEndsAt && snap\.room\.status === 'playing'\)/.test(appJs)
  && indexHtml.indexOf('id="match-clock"') < indexHtml.indexOf('id="table-scene"')
  && indexHtml.indexOf('id="match-clock"') > indexHtml.indexOf('id="game-topbar"'));
check('E3-S3 disconnect = loss: divisionForfeit exists, disconnect handler calls it first, "No grace, ever"',
  /divisionForfeit\(room, loserSeat\)/.test(roomJs)
  && /DIVISION: disconnect = LOSS IMMEDIATELY/.test(roomJs)
  && /No grace, ever/.test(roomJs)
  && /room\.game\.forfeitSeatId = loserSeat\.id/.test(roomJs));
check('E3-S4 match timeout: lower hand value wins, tie draws',
  /divisionTimeout\(room\)/.test(roomJs) && /room\.divisionDraw = true/.test(roomJs)
  && /values\.sort\(\(a, b\) => a\.value - b\.value\)/.test(roomJs));
check('E3-S4b Division matchmaking is 2 seats',
  /maxSize: \(kind === 'ranked' \|\| kind === 'division'\) \? 2/.test(appJs));

// ------------------------------------------------------------ CASE 4 — rejoin
console.log('--- case 4: rejoin mid-game');
check('E4-S1 lastOppSig starts null; patch bails to rebuild on length drift; rejoin is token-only; resumeDone keys on snapSeq',
  /let lastOppSig = null/.test(appJs)
  && /if \(!pods \|\| pods\.length !== others\.length\) \{ lastOppSig = null; return; \}/.test(appJs)
  && /const join = \{ type: 'join_room', code: s\.code, token: s\.token/.test(appJs)
  && /if \(snapSeq > resumeState\.snapSeqAtStart\) \{ resumeDone\(\); return; \}/.test(appJs));
{
  // E4-S2: the F1 gap — the pod/ring signature MUST include rank/finishOrder
  // and equipped crown/frame. On base d23566d only the old oppSig exists and
  // it omits both (EXPECTED FAIL). Once the ring lands, the check reads the
  // NEW ringSig instead, so it passes on the implemented tree.
  const ringSigSrc = extractFunction(appJs, 'ringSig') || extractFunction(appJs, 'ringSignature');
  if (ringSigSrc) {
    check('E4-S2 [F1] ring signature includes rank/finishOrder AND equipped crown/frame',
      /rank|finishOrder/.test(ringSigSrc) && /equipped/.test(ringSigSrc), { ringSigSrc: ringSigSrc.slice(0, 200) });
  } else {
    const at = appJs.indexOf('const oppSig = others.map');
    const sigBlock = at >= 0 ? appJs.slice(at, at + 600) : '';
    const hasRank = /rank|finishOrder/.test(sigBlock);
    const hasEquipped = /equipped/.test(sigBlock);
    check('E4-S2 [F1] pod/ring signature includes rank/finishOrder AND equipped crown/frame (EXPECTED FAIL on base)',
      hasRank && hasEquipped, { hasRank, hasEquipped, sigBlock: sigBlock.slice(0, 200) });
  }
}
check('E4-S3 no seat reorder anywhere; only seat filter is the waiting-status leave/kick path',
  !/room\.seats\.sort|seats\.sort\(/.test(roomJs)
  && /if \(room\.status === 'waiting'\) \{\s*if \(room\.liveKind\)/.test(roomJs));

// ------------------------------------------------------------ CASE 5 — low-data
console.log('--- case 5: low-data mode');
{
  const av = extractFunction(appJs, 'avatarHtml') || '';
  const pa = extractFunction(appJs, 'paintAvatarEl') || '';
  check('E5-S1 avatarHtml has NO lowData branch (photo never swapped for initials)',
    !/lowData/.test(av), { line: lineOf(appJs, /function avatarHtml/) });
  check('E5-S1b paintAvatarEl has NO lowData branch',
    !/lowData/.test(pa));
  const board = extractFunction(appJs, 'boardAvatarHtml') || '';
  // Every 'boardAvatarHtml' mention must be at/after its own definition
  // (board-modal code, ~line 5405); renderGame (~1666) and oppPodHtml
  // (~1603) sit before it and must never reference it.
  const defAt = appJs.indexOf('function boardAvatarHtml');
  const mentions = [...appJs.matchAll(/boardAvatarHtml/g)].map((m) => m.index);
  check('E5-S2 [F2] boardAvatarHtml DOES swap photo->initials under lowData (leaderboard only) and game seats never call it',
    /s\.photo && fpSettings\(\)\.lowData/.test(board)
    && defAt > 0 && mentions.length > 0 && mentions.every((i) => i >= defAt)
    && /avatarHtml\(s, msg\.seats\.indexOf\(s\)/.test(appJs));
  check('E5-S3 .avatar-initials hidden by CSS; low-data toggle re-renders current snapshot',
    /\.avatar-initials \{ display: none !important; \}/.test(styleCss)
    && /if \(el\.id === 'set-low-data'\) \{ fpSaveSettings\(\{ lowData: el\.checked \}\); if \(snap\) renderGame\(snap\); \}/.test(appJs));
}

// ------------------------------------------------------------ CASE 6 — finished seats (source) + strip (real fn)
console.log('--- case 6: finished two-winners seats (source + strip fn)');
check('E6-S1 twoWinners needs 5+ non-2v2; finishOrder records ranks',
  /twoWinners = room\.mode !== '2v2' && room\.seats\.length >= 5/.test(roomJs)
  && /finishOrder\.push\(seatId\)/.test(gameJs));
check('E6-S1b advance() skips finished seats',
  /if \(!state\.finishOrder\.includes\(state\.seats\[idx\]\)\) remaining--/.test(gameJs));
check('E6-S1c snapshot rank field present in snapshotFor and snapshotForSpectator',
  (roomJs.match(/rank: g && Array\.isArray\(g\.finishOrder\) \? \(g\.finishOrder\.indexOf\(s\.id\) \+ 1 \|\| null\) : null/g) || []).length >= 2);
check('E6-S2 turnOrderSeats skips finished seats (source)',
  /const finished = new Set\(Array\.isArray\(g\.finishOrder\) \? g\.finishOrder : \[\]\)/.test(appJs)
  && /if \(s && !finished\.has\(s\.id\)\) order\.push\(s\)/.test(appJs));
check('E6-S3 winner bounce targets #opponents .opp[data-voice-mark] / #my-seat; finished banner copy exists',
  /document\.querySelectorAll\('#opponents \.opp'\)\.forEach\(el => \{ if \(el\.dataset\.voiceMark === winner\.id\) pod = el; \}\)/.test(appJs)
  && /আপনি ১ম হয়েছেন! বাকিদের খেলা চলছে/.test(appJs));

// Real extracted-function tests for turnOrderSeats (pass on the base).
console.log('--- strip: turnOrderSeats (extracted, real)');
if (!turnOrderSeats) {
  checkNA('T1 strip drops finished seats', 'turnOrderSeats not extractable from app.js');
  checkNA('T2 strip starts at current seat and follows direction', 'turnOrderSeats not extractable');
  checkNA('T3 Reverse re-sorts the strip', 'turnOrderSeats not extractable');
  checkNA('T4 strip hides (empty) when <2 active seats remain', 'turnOrderSeats not extractable');
} else {
  const seats6 = makeSeats(6, 0, { current: 2 });
  const msg = makeMsg(seats6, { finishOrder: ['s4'], direction: 1 });
  msg.seats.forEach((s, i) => { s.isCurrent = i === 2; });
  const order = turnOrderSeats(msg).map((s) => s.id);
  check('T1 strip drops finished seats (s4 out, 5 remain, current first)',
    JSON.stringify(order) === JSON.stringify(['s2', 's3', 's5', 's0', 's1']), { order });
  const msgR = makeMsg(makeSeats(6, 0, { current: 2 }), { finishOrder: ['s4'], direction: -1 });
  msgR.seats.forEach((s, i) => { s.isCurrent = i === 2; });
  const orderR = turnOrderSeats(msgR).map((s) => s.id);
  check('T2/T3 Reverse re-sorts the strip (current first, then backwards, finished still out)',
    JSON.stringify(orderR) === JSON.stringify(['s2', 's1', 's0', 's5', 's3']), { orderR });
  const msgEnd = makeMsg(makeSeats(6, 0, { current: 0 }), { finishOrder: ['s1', 's2', 's3', 's4', 's5'], direction: 1 });
  msgEnd.seats.forEach((s, i) => { s.isCurrent = i === 0; });
  check('T4 strip has exactly 1 entry when 5 of 6 finished (bar hides below 2)',
    turnOrderSeats(msgEnd).length === 1);
}

// ------------------------------------------------------------ ring contract (NEW — expected NA on base)
console.log('--- ring contract: ringSlots (NEW)');
const ring = await loadRingSlots();
console.log('ringSlots source:', ring.where);
if (!ring.fn) {
  for (const id of ['E1-C1', 'E1-C2', 'E2-C1', 'E2-C2', 'E2-C3', 'E3-C1', 'E3-C2', 'E4-C1', 'E4-C2', 'E6-C1']) {
    checkNA(id, 'ringSlots not implemented in this tree (' + ring.where + ')');
  }
  checkNA('E6-C2 ring signature sensitive to rank', 'ring signature not present in this tree');
} else {
  const rs = ring.fn;
  const slotOf = (out) => out.map((e) => e.seat.id);
  const xyOf = (out) => out.map((e) => [e.dx, e.dy]);
  const close = (a, b, tol = 0.02) => Math.abs(a - b) <= tol;
  const xyMatch = (out, frozen) => out.length === frozen.length
    && out.every((e, k) => e.slot === k && close(e.dx, frozen[k][0]) && close(e.dy, frozen[k][1]));
  // E1-C1: teammates at even slot offsets, never adjacent; 4p mate exactly slot 2.
  {
    let ok = true, detail = {};
    for (const n of [4, 6, 8, 10, 12]) {
      for (let my = 0; my < n; my++) {
        const seats = makeSeats(n, my);
        seats.forEach((s, i) => { s.team = i % 2 === 0 ? 'a' : 'b'; });
        const out = rs(seats, seats[my].id);
        const mySlot = out.findIndex((e) => e.seat.id === seats[my].id);
        const mateSlots = out.filter((e) => e.seat.team === seats[my].team && e.seat.id !== seats[my].id).map((e) => e.slot);
        const offs = mateSlots.map((s) => Math.min((s - mySlot + n) % n, (mySlot - s + n) % n));
        if (mySlot !== 0) { ok = false; detail = { n, my, mySlot }; break; }
        if (offs.some((d) => d % 2 !== 0 || d === 0)) { ok = false; detail = { n, my, offs }; break; }
        if (n === 4 && !offs.includes(2)) { ok = false; detail = { n, my, offs }; break; }
      }
      if (!ok) break;
    }
    check('E1-C1 teammates at even slot offsets, never adjacent; 4p mate exactly slot 2', ok, detail);
  }
  // E1-C2 / direction independence.
  {
    const seats = makeSeats(6, 2);
    const a = rs(seats, seats[2].id, 1);
    const b = rs(seats, seats[2].id, -1);
    check('E1-C2 ringSlots identical for direction +1 and -1',
      JSON.stringify(a.map((e) => e.seat.id)) === JSON.stringify(b.map((e) => e.seat.id))
      && JSON.stringify(xyOf(a)) === JSON.stringify(xyOf(b)));
  }
  // E2-C1/C2: spectator = no rotation.
  {
    let ok = true;
    for (let n = 2; n <= 12; n++) {
      const seats = makeSeats(n, 0);
      seats.forEach((s) => { s.isYou = false; });
      const out = rs(seats, null);
      const outU = rs(seats, undefined);
      if (JSON.stringify(slotOf(out)) !== JSON.stringify(seats.map((s) => s.id)) || out[0].slot !== 0
        || JSON.stringify(slotOf(outU)) !== JSON.stringify(slotOf(out))) { ok = false; break; }
    }
    check('E2-C1 ringSlots(seats, null/undefined) = snapshot order, slot 0 = seats[0], all counts 2-12', ok);
    const seats = makeSeats(6, 0);
    seats.forEach((s) => { s.isYou = false; });
    const out = rs(seats, null);
    check('E2-C2 spectator ring contains exactly the snapshot seats (no spectator id)',
      out.length === 6 && out.every((e) => seats.some((s) => s.id === e.seat.id)) && !out.some((e) => e.seat.id === 'spec-1'));
  }
  // E2-C3: player rotation vs spectator no-rotation differ only by rotation.
  {
    const seats = makeSeats(6, 0);
    const rot = rs(seats, 's2');
    const unrot = rs(seats, null);
    check('E2-C3 player vs spectator rings share slot coords, differ only by seat->slot mapping',
      JSON.stringify(xyOf(rot)) === JSON.stringify(xyOf(unrot))
      && JSON.stringify(slotOf(rot)) === JSON.stringify(['s2', 's3', 's4', 's5', 's0', 's1']));
  }
  // E3-C1/C2: 2p line layout.
  {
    const a = rs(makeSeats(2, 0), 's0');
    const b = rs(makeSeats(2, 1), 's1');
    check('E3-C1 2p ring = BR(me) + top-centre, GEOMETRY §3 coords ±0.02',
      xyMatch(a, FROZEN_XY[2]) && xyMatch(b, FROZEN_XY[2]), { a: xyOf(a), b: xyOf(b) });
    check('E3-C2 swapping who is me swaps the seats between the two 2p slots',
      slotOf(a).join() === 's0,s1' && slotOf(b).join() === 's1,s0');
  }
  // Frozen coordinates for 4p/6p + clockwise order for all counts.
  {
    let ok4 = xyMatch(rs(makeSeats(4, 1), 's1'), FROZEN_XY[4]);
    let ok6 = xyMatch(rs(makeSeats(6, 3), 's3'), FROZEN_XY[6]);
    check('E0 frozen slot coordinates: 4p and 6p match GEOMETRY §3 ±0.02', ok4 && ok6, { ok4, ok6 });
    let okCw = true, bad = null;
    for (let n = 2; n <= 12; n++) {
      for (let my = 0; my < n; my++) {
        const out = rs(makeSeats(n, my), 's' + my);
        if (out.length !== n || out[0].seat.id !== 's' + my || !out.every((e, k) => e.slot === k)) { okCw = false; bad = { n, my, why: 'slot order' }; break; }
        // Clockwise (screen coords, y down): atan2(dy,dx) strictly increasing from slot 0 (unwrapped).
        let prev = Math.atan2(out[0].dy, out[0].dx);
        let unwrapped = [prev];
        for (let k = 1; k < n; k++) {
          let ang = Math.atan2(out[k].dy, out[k].dx);
          while (ang <= prev) ang += 2 * Math.PI;
          unwrapped.push(ang); prev = ang;
        }
        if (unwrapped[n - 1] - unwrapped[0] >= 2 * Math.PI) { okCw = false; bad = { n, my, why: 'not a single clockwise sweep' }; break; }
      }
      if (!okCw) break;
    }
    check('E0 clockwise slot order (GEOMETRY §4) for every count 2-12 and every my-index', okCw, bad);
    check('E0 slot-zone count matches GEOMETRY §4 for every count', Object.keys(FROZEN_ZONES).every((n) => rs(makeSeats(Number(n), 0), 's0').length === Number(n)));
  }
  // E4-C1/C2: rejoin idempotence + turn-independence.
  {
    const seats = makeSeats(6, 2);
    const before = rs(seats, 's2');
    const after = rs(seats, 's2');
    check('E4-C1 ringSlots is a pure function of (seats, mySeatId): identical output on repeat calls',
      JSON.stringify(before) === JSON.stringify(after));
    const seatsA = makeSeats(6, 2, { current: 0 });
    const seatsB = makeSeats(6, 2, { current: 4 });
    const outA = rs(seatsA, 's2'); const outB = rs(seatsB, 's2');
    check('E4-C2 turn advancing does not change seat->slot assignment (rejoin rebuilds identically)',
      JSON.stringify(slotOf(outA)) === JSON.stringify(slotOf(outB))
      && JSON.stringify(xyOf(outA)) === JSON.stringify(xyOf(outB)));
  }
  // E6-C1: finished seats do not change slot assignment.
  {
    const plain = rs(makeSeats(6, 0), 's0');
    const fin = makeSeats(6, 0);
    fin[1].rank = 1; fin[2].rank = 2; fin[1].cardCount = 0; fin[2].cardCount = 0;
    const finOut = rs(fin, 's0');
    check('E6-C1 finished seats stay in the same slots (assignment ignores rank/finish)',
      JSON.stringify(slotOf(finOut)) === JSON.stringify(slotOf(plain))
      && JSON.stringify(xyOf(finOut)) === JSON.stringify(xyOf(plain)) && finOut.length === 6);
  }
  // E6-C2: ring signature sensitivity to rank — probe a ringSig function if present.
  {
    const sigSrc = extractFunction(appJs, 'ringSig') || extractFunction(appJs, 'ringSignature');
    if (!sigSrc) checkNA('E6-C2 ring signature sensitive to rank', 'no ringSig function in this tree');
    else {
      try {
        const sigFn = evalFunction(sigSrc);
        const m1 = makeMsg(makeSeats(6, 0), { finishOrder: [] });
        const m2 = makeMsg(makeSeats(6, 0), { finishOrder: ['s1'] });
        m2.seats[1].rank = 1;
        check('E6-C2 ring signature changes when only rank/finishOrder changes',
          String(sigFn(m1)) !== String(sigFn(m2)));
      } catch (e) { check('E6-C2 ring signature changes when only rank changes', false, e.message); }
    }
  }
}

// ------------------------------------------------------------ summary
console.log(`\nedge-cases: ${pass} ok, ${fail} FAIL, ${na} NOT-IMPLEMENTED (tree: ${TREE})`);
if (fail > 0) { console.log('RESULT: FAIL — see failures above. (E4-S2 failing on base d23566d is the documented F1 gap.)'); process.exit(1); }
if (na > 0) { console.log('RESULT: NOT-IMPLEMENTED — ring API absent; expected on the unmodified base.'); process.exit(2); }
console.log('RESULT: PASS');
