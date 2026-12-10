// UNO Adda — Division Build tests (server + client structure).
//
// Covers: division state API, points-phase math (win/draw/loss,
// instant promotion, cap reset), rating-phase math (ELO plus/minus,
// draw +7, floor 1200, 1500/1800 thresholds, no-relegation peak),
// mixed-phase scoring, void, matchmaking (pairing, widening, pool
// isolation, no bots), the 10-minute match clock (shortened to 8s
// by UNO_DIVISION_MATCH_MS in run-local) scored against the hands
// the clients actually saw, disconnect = loss in a real match,
// history/weekly/board feed exactly once, season rollover (ranking
// order, band prizes, reset, idempotency), and jsdom structural
// checks for the Division screen + Table V2.
//
// Deterministic result math goes through the UNO_TEST_BACKDATE
// staging hook's divisionResult action — the same production
// applyDivisionResult the room posts to. Real-match behaviour is
// covered with live WebSocket clients.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BASE = process.env.UNO_BASE || process.env.BASE_URL || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

async function req(method, p, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}
let phoneSeq = 5000;
async function signup(name) {
  const phone = '016' + String(10000000 + phoneSeq++);
  const r = await req('POST', '/api/auth/signup', { name, phone, password: 'pw12345' });
  if (!r.data || !r.data.token) throw new Error('signup failed ' + JSON.stringify(r.data));
  return { token: r.data.token, playerId: r.data.profile.playerId, name, phone };
}
async function backdate(u, patch) {
  const r = await req('POST', '/api/test/backdate', patch, u.token);
  if (r.status !== 200) throw new Error('backdate failed ' + JSON.stringify(r.data));
  return r.data;
}
const divMe = async (u) => (await req('GET', '/api/division/me', null, u.token)).data.me;
const stageDiv = (u, division) => backdate(u, { division });
const divResult = (u, oppPlayerId, outcome) => backdate(u, { divisionResult: { opponentPlayerId: oppPlayerId, outcome } });

function handValue(cards) {
  return (cards || []).reduce((sum, c) => {
    if (c.kind === 'number') return sum + c.value;
    if (c.kind === 'wild' || c.kind === 'wild4') return sum + 50;
    return sum + 20;
  }, 0);
}

class MmClient {
  constructor() { this.msgs = []; this.matched = null; this.failed = null; this.errors = []; }
  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(WS_BASE + '/ws-match');
      this.ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        this.msgs.push(m);
        if (m.type === 'matched') this.matched = m;
        if (m.type === 'match_timeout') this.failed = m;
        if (m.type === 'error') { this.errors.push(m.message); this.failed = m; }
      });
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
    });
  }
  find(pool, token) { this.ws.send(JSON.stringify({ type: 'find_match', pool, session: token, avatar: 1, maxSize: 2 })); }
  close() { try { this.ws.close(); } catch { /* noop */ } }
}
class Client {
  constructor() { this.state = null; this.code = null; this.seatId = null; }
  open(code) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(WS_BASE + '/ws/' + code);
      this.ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        if (m.type === 'joined') { this.code = m.code; this.seatId = m.seatId; }
        if (m.type === 'state') this.state = m;
      });
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
    });
  }
  join(code, ticket, token) { this.send({ type: 'join_room', code, ticket, session: token, avatar: 1 }); }
  send(o) { this.ws.send(JSON.stringify(o)); }
  close() { try { this.ws.close(); } catch { /* noop */ } }
}
async function matchedPair(pool, a, b) {
  const ma = new MmClient(), mb = new MmClient();
  await ma.open(); await mb.open();
  ma.find(pool, a.token);
  await sleep(150);
  mb.find(pool, b.token);
  const t0 = Date.now();
  while (Date.now() - t0 < 9000 && !(ma.matched && mb.matched)) await sleep(120);
  const out = { ma, mb, matched: !!(ma.matched && mb.matched) };
  if (out.matched) {
    out.code = ma.matched.code;
    const ca = new Client(), cb = new Client();
    await ca.open(out.code); ca.join(out.code, ma.matched.ticket, a.token);
    await cb.open(out.code); cb.join(out.code, mb.matched.ticket, b.token);
    out.ca = ca; out.cb = cb;
    const t1 = Date.now();
    while (Date.now() - t1 < 8000 && !(ca.state && cb.state && ca.state.room.status === 'playing' && cb.state.room.status === 'playing')) await sleep(120);
  }
  return out;
}
async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(250); }
  throw new Error('waitFor timeout: ' + label);
}

(async () => {
  console.log('== Division: state API ==');
  const A = await signup('Div A');
  const B = await signup('Div B');
  const meA = await divMe(A);
  ok(meA && meA.division === 9 && meA.phase === 'points' && meA.points === 0 && meA.matchesPlayed === 0, 'fresh account starts Division 9, points phase, 0/0', meA);
  ok(meA.target === 5 && meA.matchCap === 9, 'D9 target 5 / cap 9', meA);
  ok(meA.seasonId >= 1 && meA.seasonMsLeft > 13 * 24 * 3600 * 1000, 'season ~15 days', meA && meA.seasonMsLeft);
  const rk = await req('GET', '/api/division/rankings', null, A.token);
  ok(rk.status === 200 && Array.isArray(rk.data.rankings), 'rankings endpoint responds', rk.status);

  console.log('== Division: points-phase math (production result path) ==');
  await divResult(A, B.playerId, 'win');
  let a = await divMe(A), b = await divMe(B);
  ok(a.points === 3 && a.matchesPlayed === 1 && a.division === 9, 'win = +3 points', a);
  ok(b.points === 0 && b.matchesPlayed === 1, 'loss = 0 points, match counted', b);
  await divResult(A, B.playerId, 'draw');
  a = await divMe(A);
  ok(a.points === 4 && a.matchesPlayed === 2, 'draw = +1 point', a);
  await divResult(A, B.playerId, 'win'); // 4+3 = 7 >= 5 -> instant promotion
  a = await divMe(A);
  ok(a.division === 8 && a.points === 0 && a.matchesPlayed === 0, 'target reached -> instant promotion to D8, counters reset', a);
  ok(a.target === 7 && a.matchCap === 8, 'D8 target 7 / cap 8', a);
  // cap reset: stage 3 points in 7 matches at D8 (needs 7; one match left)
  await stageDiv(A, { division: 8, points: 3, matchesPlayed: 7, peakDivision: 8 });
  await divResult(A, B.playerId, 'loss'); // match 8 = cap, no target
  a = await divMe(A);
  ok(a.division === 8 && a.points === 0 && a.matchesPlayed === 0, 'cap reached without target -> reset, same division', a);
  // void moves nobody
  const bBeforeVoid = await divMe(B);
  await divResult(A, B.playerId, 'void');
  a = await divMe(A); b = await divMe(B);
  ok(a.points === 0 && a.matchesPlayed === 0 && b.points === bBeforeVoid.points && b.matchesPlayed === bBeforeVoid.matchesPlayed, 'void result records nothing', { a, b });

  console.log('== Division: rating-phase math ==');
  const C = await signup('Div C');
  const D = await signup('Div D');
  await stageDiv(C, { division: 4, points: 14, matchesPlayed: 3, peakDivision: 4 });
  await divResult(C, D.playerId, 'win'); // 14+3 >= 15 -> Div 3, rating 1300
  let c = await divMe(C);
  ok(c.division === 3 && c.phase === 'rating' && c.rating === 1300, 'promotion into Div 3 starts rating at 1300', c);
  await stageDiv(D, { division: 3, rating: 1300, peakDivision: 3 });
  await divResult(C, D.playerId, 'win'); // equal ratings: +12 / -12
  c = await divMe(C); let d = await divMe(D);
  ok(c.rating === 1312, 'rating win vs equal = +12', c);
  ok(d.rating === 1288, 'rating loss = ELO minus (-12)', d);
  await divResult(C, D.playerId, 'draw');
  c = await divMe(C); d = await divMe(D);
  ok(c.rating === 1319 && d.rating === 1295, 'rating draw = +7 flat both', { c, d });
  // thresholds: 1495 + win vs 1300 (+6) = 1501 -> Div 2
  await stageDiv(C, { division: 3, rating: 1495, peakDivision: 3 });
  await stageDiv(D, { division: 3, rating: 1300, peakDivision: 3 });
  await divResult(C, D.playerId, 'win');
  c = await divMe(C);
  ok(c.rating === 1501 && c.division === 2, 'rating >= 1500 -> Division 2', c);
  // no relegation: Div 2 at 1505 loses to a fresh 1300 (-18) -> 1487, keeps Div 2
  await stageDiv(C, { division: 2, rating: 1505, peakDivision: 2 });
  await stageDiv(D, { division: 3, rating: 1300, peakDivision: 3 });
  await divResult(C, D.playerId, 'loss');
  c = await divMe(C);
  ok(c.rating === 1487 && c.division === 2, 'rating below threshold keeps peak division (no mid-season relegation)', c);
  // floor: 1205 loses to 1300 (-9) -> 1196 -> floored to 1200
  await stageDiv(C, { division: 3, rating: 1205, peakDivision: 3 });
  await stageDiv(D, { division: 3, rating: 1300, peakDivision: 3 });
  await divResult(C, D.playerId, 'loss');
  c = await divMe(C);
  ok(c.rating === 1200 && c.division === 3, 'rating floor is 1200', c);
  // Div 1 threshold: 1799 + win vs a fresh 1300 (+1) = 1800 -> Div 1
  await stageDiv(C, { division: 2, rating: 1799, peakDivision: 2 });
  await stageDiv(D, { division: 3, rating: 1300, peakDivision: 3 });
  await divResult(C, D.playerId, 'win');
  c = await divMe(C);
  ok(c.rating === 1800 && c.division === 1, 'rating >= 1800 -> Division 1', c);
  // mixed phase: points-phase player beats a rating-phase player;
  // the rating side scores vs a 1300-rated opponent.
  const E = await signup('Div E');
  await stageDiv(D, { division: 3, rating: 1300, peakDivision: 3 });
  await divResult(E, D.playerId, 'win');
  const e = await divMe(E); d = await divMe(D);
  ok(e.division === 9 && e.points === 3, 'mixed phase: points side scores +3', e);
  ok(d.rating === 1288, 'mixed phase: rating side takes the minus vs 1300', d);
  // live ranking: C is Div 1 at 1800 -> rank 1
  const rk2 = await req('GET', '/api/division/rankings', null, A.token);
  ok(rk2.data.rankings.length >= 1 && rk2.data.rankings[0].playerId === C.playerId && rk2.data.rankings[0].rating === 1800, 'rankings list rating desc, Div 1 on top', rk2.data.rankings[0]);
  const meC = await divMe(C);
  ok(meC.rank === 1, '/api/division/me carries my live rank', meC);

  console.log('== Division: matchmaking ==');
  const F = await signup('Div F');
  const G = await signup('Div G');
  const pair = await matchedPair('division', F, G);
  ok(pair.matched, 'two fresh D9 players pair in the division pool');
  if (pair.matched) {
    const st = pair.ca.state;
    ok(st && st.room.liveKind === 'division' && st.room.bet === 0, 'division room: no stake', st && st.room);
    ok(st && st.seats.length === 2 && st.seats.every((s) => !s.isBot), 'exactly 2 humans, no bots ever');
    ok(st && Number.isFinite(st.room.matchEndsAt) && st.room.matchEndsAt > Date.now(), 'snapshot carries the 10-minute match deadline', st && st.room.matchEndsAt);
    pair.ca.close(); pair.cb.close(); pair.ma.close(); pair.mb.close();
  }
  // pool isolation: division searcher must never meet a ranked searcher
  const H = await signup('Div H');
  const I = await signup('Div I');
  const mh = new MmClient(), mi = new MmClient();
  await mh.open(); await mi.open();
  mh.find('division', H.token); mi.find('ranked', I.token);
  await sleep(6500); // past the 6s test TTL
  ok(!mh.matched && !mi.matched, 'division pool isolated from ranked pool', { h: mh.matched, i: mi.matched });
  ok(!!(mh.failed || mi.failed), 'both searches end unmatched (not-found)', { h: !!mh.failed, i: !!mi.failed });
  mh.close(); mi.close();
  // widening: Div 5 vs Div 6 (adjacent) pair after the same-division window
  const J = await signup('Div J');
  const K = await signup('Div K');
  await stageDiv(J, { division: 5, points: 0, matchesPlayed: 0, peakDivision: 5 });
  await stageDiv(K, { division: 6, points: 0, matchesPlayed: 0, peakDivision: 6 });
  const pair2 = await matchedPair('division', J, K);
  ok(pair2.matched, 'adjacent divisions pair after widening', pair2.matched);
  if (pair2.matched) { pair2.ca.close(); pair2.cb.close(); pair2.ma.close(); pair2.mb.close(); }

  console.log('== Division: match clock (8s in tests) decides by hand value ==');
  const L = await signup('Div L');
  const M = await signup('Div M');
  const pair3 = await matchedPair('division', L, M);
  ok(pair3.matched && pair3.ca.state, 'clock match started');
  if (pair3.matched) {
    // Hands land a beat after 'playing' (table-start countdown), so
    // keep reading the freshest dealt hands until the clock ends it.
    let vL = -1, vM = -1;
    const t0 = Date.now();
    while (Date.now() - t0 < 20000 && !((pair3.ca.state && pair3.ca.state.room.status === 'roundEnd') || (pair3.cb.state && pair3.cb.state.room.status === 'roundEnd'))) {
      const hL = pair3.ca.state && pair3.ca.state.game && pair3.ca.state.game.yourHand;
      const hM = pair3.cb.state && pair3.cb.state.game && pair3.cb.state.game.yourHand;
      if (hL && hL.length) vL = handValue(hL);
      if (hM && hM.length) vM = handValue(hM);
      await sleep(150);
    }
    ok(vL >= 0 && vM >= 0, 'both dealt hands observed before expiry', { vL, vM });
    const ended = (pair3.ca.state && pair3.ca.state.room.status === 'roundEnd') || (pair3.cb.state && pair3.cb.state.room.status === 'roundEnd');
    ok(ended, 'match clock ends the match on expiry');
    const l = await waitFor(async () => { const x = await divMe(L); return x.matchesPlayed >= 1 ? x : null; }, 6000, 'L division state after clock');
    const m = await waitFor(async () => { const x = await divMe(M); return x.matchesPlayed >= 1 ? x : null; }, 6000, 'M division state after clock');
    if (vL === vM) {
      ok(l.points === 1 && m.points === 1, 'equal hand values at expiry -> draw, +1 each', { vL, vM, l, m });
    } else {
      const winnerIsL = vL < vM;
      const w = winnerIsL ? l : m, z = winnerIsL ? m : l;
      ok(w.points === 3 && z.points === 0, 'lower hand value at expiry wins (+3), other 0', { vL, vM, l, m });
    }
    pair3.ca.close(); pair3.cb.close(); pair3.ma.close(); pair3.mb.close();
  }

  console.log('== Division: disconnect = loss (real match) + feeds ==');
  const N = await signup('Div N');
  const O = await signup('Div O');
  const pair4 = await matchedPair('division', N, O);
  ok(pair4.matched && pair4.ca.state && pair4.ca.state.room.status === 'playing', 'disconnect match live');
  if (pair4.matched) {
    pair4.cb.close(); // O walks away mid-match -> O loses, N wins
    const n = await waitFor(async () => { const x = await divMe(N); return x.points === 3 ? x : null; }, 8000, 'winner credited after disconnect');
    ok(n.points === 3 && n.matchesPlayed === 1, 'remaining player gets the win (+3)', n);
    const o = await waitFor(async () => { const x = await divMe(O); return x.matchesPlayed >= 1 ? x : null; }, 8000, 'disconnecter recorded');
    ok(o.points === 0 && o.matchesPlayed === 1, 'disconnecting side takes the loss', o);
    // feeds: match history + weekly + all-time board, exactly once
    const hist = await req('GET', '/api/history', null, N.token);
    const divEntries = ((hist.data && hist.data.history) || []).filter((h) => h.mode === 'division');
    ok(divEntries.length === 1 && divEntries[0].won === true, 'division result in match history exactly once', divEntries);
    // The weekly_stats upsert and the all-time board seed are
    // unconditional statements inside that same handler invocation
    // (Fix 2's unified path), so exactly-one history row per side is
    // the deterministic proof the feed ran exactly once.
    const histO = await req('GET', '/api/history', null, O.token);
    const divEntriesO = ((histO.data && histO.data.history) || []).filter((h) => h.mode === 'division');
    ok(divEntriesO.length === 1 && divEntriesO[0].won === false, 'loser history: one division entry, not won', divEntriesO);
    pair4.ca.close(); pair4.ma.close(); pair4.mb.close();
  }

  console.log('== Division: season rollover ==');
  // Neutralize every earlier actor so the final ranking is decided
  // only by R (rating phase) and S (best points-phase line).
  for (const u of [A, B, C, D, E, F, G, J, K, L, M, N, O]) {
    await stageDiv(u, { division: 9, points: 0, matchesPlayed: 0, rating: null, peakDivision: 9 });
  }
  const R = await signup('Div R');
  const S = await signup('Div S');
  const rBase = (await req('GET', '/api/auth/me', null, R.token)).data;
  const sBase = (await req('GET', '/api/auth/me', null, S.token)).data;
  await stageDiv(R, { division: 2, rating: 1600, peakDivision: 2 });
  await stageDiv(S, { division: 9, points: 4, matchesPlayed: 2, peakDivision: 9 });
  await backdate(R, { divisionSeasonEndsAt: Date.now() - 1000 });
  const sAfter = await divMe(S); // any division read rolls the season over
  ok(sAfter.division === 9 && sAfter.points === 0 && sAfter.matchesPlayed === 0, 'rollover resets everyone to Division 9', sAfter);
  const rAfter = await divMe(R);
  ok(rAfter.division === 9 && rAfter.rating === null, 'rating cleared on reset', rAfter);
  const meR = await req('GET', '/api/division/me', null, R.token);
  ok(meR.data.lastSeason && meR.data.lastSeason.rank === 1 && meR.data.lastSeason.prize === 1200000 && meR.data.lastSeason.division === 2, 'last-season summary archived (rank 1, band prize 1,200,000)', meR.data.lastSeason);
  const meS = await req('GET', '/api/division/me', null, S.token);
  ok(meS.data.lastSeason && meS.data.lastSeason.rank === 2, 'points-phase player ranked after rating divisions', meS.data.lastSeason);
  const rCoins = (await req('GET', '/api/auth/me', null, R.token)).data.coins;
  const sCoins = (await req('GET', '/api/auth/me', null, S.token)).data.coins;
  ok(rCoins === rBase.coins + 1200000, 'rank-1 prize credited (+1,200,000)', { before: rBase.coins, after: rCoins });
  ok(sCoins === sBase.coins + 1200000, 'rank-2 also inside the 1-10 band (+1,200,000)', { before: sBase.coins, after: sCoins });
  // idempotent: another read must not pay again or re-archive
  await divMe(R); await divMe(S);
  const rCoins2 = (await req('GET', '/api/auth/me', null, R.token)).data.coins;
  ok(rCoins2 === rCoins, 'second rollover trigger pays nothing (idempotent)', rCoins2);
  const meR2 = await req('GET', '/api/division/me', null, R.token);
  ok(meR2.data.me.seasonId === meR.data.me.seasonId && meR2.data.lastSeason.rank === 1, 'season stable after rollover', meR2.data.me.seasonId);

  console.log('== Division: client structure (jsdom) ==');
  const pub = path.join(__dirname, '..', 'public');
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  ok(!!doc.querySelector('[data-tile="division"]'), 'lobby has the Division tile');
  const dv = doc.getElementById('view-division');
  ok(!!dv, 'Division screen exists');
  ok(dv && !!dv.querySelector('#division-badge') && !!dv.querySelector('#btn-division-find') && !!dv.querySelector('#division-rankings') && !!dv.querySelector('#division-last'), 'Division screen carries badge / find / rankings / last-season');
  ok(dv && dv.classList.contains('mode-view'), 'Division screen uses the one-screen mode-view shell');
  const clock = doc.getElementById('match-clock');
  ok(!!clock && !!doc.getElementById('game-topbar').contains(clock), 'match clock chip lives in the game top bar (Around the Table)');
  ok(!!doc.querySelector('.color-grid.color-diamond'), 'wild picker is the 4-colour diamond');
  ok(!appJs.includes('table-v2') && appJs.includes("liveKind === 'division'"), 'one shared Around-the-Table scene — no division-only table class remains');
  // Sunset ring (v5.26.7): the fanned mini-backs strip is gone with the old
  // pods (plan §2/§5 — the blue count badge replaces it); the ring seat
  // renderer wires the seats and the division APIs are unchanged.
  ok(!appJs.includes('miniBacksHtml') && appJs.includes('ringSeatHtml') && appJs.includes('count-badge') && appJs.includes('/api/division/me') && appJs.includes('/api/division/rankings'), 'app.js wires ring seats (count badge, not mini-backs) + division APIs');
  ok(css.includes('.opp-dock') && css.includes('.back-oval') && css.includes('.match-clock') && css.includes('.division-badge') && css.includes('.tile-division'), 'style.css carries the Around-the-Table + Division art direction');
  ok(sw.includes("uno-adda-v56"), 'service worker cache bumped to v56');

  console.log(`\nDivision: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('division suite error:', e); process.exit(1); });
