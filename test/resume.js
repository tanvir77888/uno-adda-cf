// UNO Adda v5.26.3 — resume (P1, server-side) tests.
//
// Covers: bot game survives a disconnect + token rejoin inside grace
// (timers frozen while away, proven by a spectator watching the frozen
// turnEndsAt); bot game finishes out after grace expiry (FIX B:
// match_result with the real winner, never room_gone);
// Division disconnect = loss IMMEDIATELY (no grace); waiting room
// survives a host drop for 60s and dies once everyone is gone past
// grace; match-end tombstone returns the result to a late rejoin and
// expires; voluntary leave is immediate; live (wild) playing grace +
// token rebind bound to account identity.
//
// Expects the Worker already running (see test/run-resume.sh) with
// short grace windows: UNO_GRACE_BOT_MS=4000, UNO_GRACE_LIVE_MS=4000,
// UNO_GRACE_WAITING_MS=3000, UNO_TOMBSTONE_MS=8000,
// UNO_BOT_THINK_MS=60000 (bots act instantly inline), and
// UNO_DIVISION_MATCH_MS=8000 like run-local.
import WebSocket from 'ws';

const BASE = process.env.UNO_BASE || process.env.BASE_URL || 'http://127.0.0.1:8793';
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
let phoneSeq = 9000;
async function signup(name) {
  const phone = '016' + String(10000000 + phoneSeq++);
  const r = await req('POST', '/api/auth/signup', { name, phone, password: 'pw12345' });
  if (!r.data || !r.data.token) throw new Error('signup failed ' + JSON.stringify(r.data));
  return { token: r.data.token, playerId: r.data.profile.playerId, name, phone };
}
const divMe = async (u) => (await req('GET', '/api/division/me', null, u.token)).data.me;

class Client {
  constructor() { this.state = null; this.msgs = []; this.errors = []; this.gone = []; this.results = []; }
  open(path) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(WS_BASE + (path || '/ws'));
      this.ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        this.msgs.push(m);
        if (m.type === 'state') this.state = m;
        if (m.type === 'error') this.errors.push(m.message);
        if (m.type === 'room_gone') this.gone.push(m);
        if (m.type === 'match_result') this.results.push(m);
      });
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  close() { try { this.ws.close(); } catch { /* noop */ } }
  async waitForState(pred, ms, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (this.state && pred(this.state)) return this.state;
      await sleep(80);
    }
    throw new Error('waitForState timeout: ' + label);
  }
  async waitForMsg(pred, ms, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const hit = this.msgs.find(pred);
      if (hit) return hit;
      await sleep(80);
    }
    throw new Error('waitForMsg timeout: ' + label);
  }
}

class MmClient {
  constructor() { this.msgs = []; this.matched = null; }
  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(WS_BASE + '/ws-match');
      this.ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        this.msgs.push(m);
        if (m.type === 'matched') this.matched = m;
      });
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
    });
  }
  find(pool, token) { this.ws.send(JSON.stringify({ type: 'find_match', pool, session: token, avatar: 1, maxSize: 2 })); }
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
    await ca.open('/ws/' + out.code); ca.send({ type: 'join_room', code: out.code, ticket: ma.matched.ticket, session: a.token, avatar: 1 });
    await cb.open('/ws/' + out.code); cb.send({ type: 'join_room', code: out.code, ticket: mb.matched.ticket, session: b.token, avatar: 1 });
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

const sortedHand = (s) => (s && s.game ? s.game.yourHand.map((c) => c.id).sort().join(',') : '');

(async () => {
  // ---------------------------------------------------------- 1. bot game: survive + timers paused
  console.log('== Resume 1: bot game survives disconnect, timers paused ==');
  const solo = new Client();
  await solo.open('/ws');
  solo.send({ type: 'create_bot_game', name: 'Resumer', botCount: 2, rules: { stacking: true, challenge: true } });
  const started = await solo.waitForState((s) => s.room.status === 'playing' && s.game && (s.game.youMustPickColor || s.game.isYourTurn), 8000, 'bot game opens on the human turn');
  const code1 = started.room.code;
  const token1 = started.you.token;
  const seat1 = started.you.seatId;
  const hand1 = sortedHand(started);
  ok(started.seats.length === 3, 'bot game starts with 3 seats', started.seats.length);
  ok(started.game.youMustPickColor || started.game.isYourTurn, 'game opens on the human turn', started.game.phase);
  // A spectator watches the frozen clock while the human is away.
  const watch = new Client();
  await watch.open('/ws/' + code1);
  watch.send({ type: 'join_room', code: code1, watch: true, name: 'Watcher' });
  await watch.waitForState((s) => s.you && s.you.spectator, 5000, 'spectator watching bot game');
  solo.close(); // unexpected socket drop — NOT a voluntary leave
  const goneState = await watch.waitForState((s) => s.room.graceEndsAt && s.seats.find((x) => x.id === seat1 && !x.connected), 5000, 'spectator sees grace + disconnected seat');
  const frozenTurn = goneState.game.turnEndsAt;
  const frozenTop = goneState.game.topCard.id;
  const frozenCounts = goneState.seats.map((s) => s.cardCount).join(',');
  const frozenCurrent = goneState.seats.find((s) => s.isCurrent).id;
  ok(goneState.room.graceEndsAt > Date.now() && goneState.room.graceEndsAt <= Date.now() + 4500, 'graceEndsAt rides the snapshot inside the window', goneState.room.graceEndsAt);
  ok(frozenCurrent === seat1, 'it is still the human turn while away', frozenCurrent);
  await sleep(2200); // still inside the 4s grace
  const later = watch.state;
  ok(later && later.game.turnEndsAt === frozenTurn, 'turn clock FROZEN while away (no expiry)', { before: frozenTurn, after: later && later.game.turnEndsAt });
  ok(later && later.game.topCard.id === frozenTop, 'top card unchanged while away', later && later.game.topCard.id);
  ok(later && later.seats.map((s) => s.cardCount).join(',') === frozenCounts, 'no bot moved while away', later && later.seats.map((s) => s.cardCount).join(','));
  // Rejoin inside grace with the seat token.
  const back = new Client();
  await back.open('/ws/' + code1);
  back.send({ type: 'join_room', code: code1, token: token1, name: 'Resumer' });
  const resumed = await back.waitForState((s) => s.you.seatId === seat1 && s.seats.find((x) => x.id === seat1 && x.connected), 5000, 'token rebind resumes seat');
  ok(sortedHand(resumed) === hand1, 'same hand after resume', sortedHand(resumed));
  ok(resumed.game.turnEndsAt > Date.now(), 'fresh turn clock on resume', resumed.game.turnEndsAt);
  ok(resumed.room.graceEndsAt === null, 'grace cleared on rejoin', resumed.room.graceEndsAt);
  // Prove the resumed seat can actually act again (colour pick when the
  // opener was wild, otherwise a first legal play / draw).
  if (resumed.game.youMustPickColor) {
    back.send({ type: 'pick_color', color: 'red' });
    const playing = await back.waitForState((s) => s.game.phase === 'playing' && !s.game.youMustPickColor, 5000, 'game continues after resume');
    ok(playing.game.phase === 'playing', 'game advances after resume');
  } else {
    ok(resumed.game.isYourTurn, 'resumed on the human turn', resumed.game.isYourTurn);
    const handAfterResume = sortedHand(resumed);
    if (resumed.game.legalCardIds.length) {
      back.send({ type: 'play_card', cardId: resumed.game.legalCardIds[0], callUno: true, chosenColor: 'green' });
    } else {
      back.send({ type: 'draw_card' });
    }
    // lastEvents is overwritten by each bot move in the chain, so the
    // durable proof is the hand itself: only the human's own action
    // can change it (bots never touch it).
    const advanced = await back.waitForState((s) => sortedHand(s) !== handAfterResume, 5000, 'human action lands after resume');
    ok(!!advanced, 'human action lands after resume (hand changed)');
  }
  ok(!back.errors.length, 'no errors on resume', back.errors);
  back.close(); watch.close();

  // ---------------------------------------------------------- 2. bot game: finish-out after grace (FIX B)
  // v5.26.6 FIX B (option (a)): a dropped bot match no longer dies
  // unfinished with room_gone. After grace expiry the bots play it
  // out (finish-out, machine pace, dropped seat AFK-covered); a late
  // rejoin gets the finished match_result with the real winner and
  // scores — never room_gone. The free path is multi-round (no quick
  // flag, first to 500), so the probe waits for the finish-out to
  // complete via wrong-token joins (live room -> 'already started'
  // error, no side effects; destroyed room -> room_gone).
  console.log('== Resume 2: bot game finishes out after grace expiry ==');
  const solo2 = new Client();
  await solo2.open('/ws');
  solo2.send({ type: 'create_bot_game', name: 'Goner', botCount: 1, rules: {} });
  const started2 = await solo2.waitForState((s) => s.room.status === 'playing' && s.game, 5000, 'bot game 2 start');
  const code2 = started2.room.code;
  const token2 = started2.you.token;
  const seat2 = started2.you.seatId;
  solo2.close();
  const destroyed2 = await waitFor(async () => {
    const p = new Client();
    await p.open('/ws/' + code2);
    p.send({ type: 'join_room', code: code2, token: '000000000000000000000000', name: 'Probe' });
    try {
      const hit = await p.waitForMsg((m) => m.type === 'room_gone' || m.type === 'error' || m.type === 'match_result', 5000, 'probe answer');
      // match_result on a WRONG-token probe means the room is
      // destroyed AND its tombstone is alive — stop at once, or the
      // 5s wait per retry burns the whole 8s test tombstone TTL and
      // the real rejoin lands on an expired tombstone (room_gone).
      return hit.type === 'room_gone' || hit.type === 'match_result';
    } catch { return false; }
    finally { p.close(); }
  }, 180000, 'finish-out destroys the room');
  ok(destroyed2, 'finish-out completes and destroys the room after grace expiry', destroyed2);
  const late = new Client();
  await late.open('/ws/' + code2);
  late.send({ type: 'join_room', code: code2, token: token2, name: 'Goner' });
  const result2 = await late.waitForMsg((m) => m.type === 'match_result', 10000, 'match_result after finish-out');
  ok(result2 && result2.winnerSeatId && result2.winnerName, 'late token rejoin gets match_result with a real winner, never room_gone', result2 && result2.winnerSeatId);
  ok(result2 && Array.isArray(result2.seats) && result2.seats.length === 2, 'finish-out tombstone carries both seats', result2 && result2.seats);
  ok(result2 && result2.scores && typeof result2.scores[seat2] === 'number', 'finish-out tombstone carries scores', result2 && result2.scores);
  ok(result2 && result2.lastRound && result2.lastRound.breakdown, 'finish-out tombstone carries lastRound/breakdown for the end modal', result2 && result2.lastRound);
  ok(!late.gone.length, 'no room_gone on the late rejoin', late.gone);
  late.close();

  // ---------------------------------------------------------- 3. Division: immediate forfeit, no grace
  console.log('== Resume 3: Division disconnect = loss IMMEDIATELY ==');
  const N = await signup('Div N');
  const O = await signup('Div O');
  const pair = await matchedPair('division', N, O);
  ok(pair.matched && pair.ca.state && pair.ca.state.room.status === 'playing', 'division match live');
  const divCode = pair.code;
  const divSeatN = pair.ca.state.you.seatId;
  const divSeatO = pair.cb.state.you.seatId;
  const divTokenO = pair.cb.state.you.token; // v5.26.4 FIX 3.4: loser's rejoin token
  pair.cb.close(); // O walks away mid-match -> O loses at once, no grace
  const nWon = await pair.ca.waitForState((s) => s.room.status === 'roundEnd' && s.lastRound && s.lastRound.winnerSeatId === divSeatN, 3000, 'winner sees roundEnd at once');
  ok(!!nWon, 'forfeit lands within 3s (no grace window)', nWon && nWon.room.status);
  ok(!pair.ca.msgs.some((m) => m.type === 'player_reconnecting' || m.type === 'opponent_reconnecting'), 'no reconnecting notice in Division', pair.ca.msgs.map((m) => m.type));
  const nCred = await waitFor(async () => { const x = await divMe(N); return x.points === 3 ? x : null; }, 8000, 'winner credited after disconnect');
  ok(nCred && nCred.points === 3, 'disconnecting side takes the loss, winner +3', nCred);
  const oRec = await waitFor(async () => { const x = await divMe(O); return x.matchesPlayed >= 1 ? x : null; }, 8000, 'disconnecter recorded');
  ok(oRec && oRec.points === 0 && oRec.matchesPlayed === 1, 'disconnecter recorded with 0 points', oRec);
  // v5.26.4 FIX 3.4 (live-verify 3.4): the forfeiting loser rejoining
  // while the winner is STILL connected — the room is alive in
  // roundEnd, so the tombstone branch cannot answer — must get the
  // result, never a live-table snapshot. Before the fix the token
  // rebind broadcast a roundEnd 'state' and the client rendered the
  // finished match as a live game.
  const lateO = new Client();
  await lateO.open('/ws/' + divCode);
  lateO.send({ type: 'join_room', code: divCode, token: divTokenO, name: 'Div O' });
  const oResult = await lateO.waitForMsg((m) => m.type === 'match_result', 8000, 'loser rejoin gets match_result, not a state');
  ok(oResult && oResult.winnerSeatId === divSeatN, 'loser rejoin into live finished room gets match_result (winner is N)', oResult && oResult.winnerSeatId);
  ok(oResult && oResult.forfeitSeatId === divSeatO, 'match_result names the forfeiting seat', oResult && oResult.forfeitSeatId);
  await sleep(500); // any state snapshot would have arrived by now
  ok(!lateO.state, 'loser rejoin gets NO state snapshot (no resume into the finished game)', lateO.state && lateO.state.room.status);
  lateO.close();
  pair.ca.close(); pair.ma.close(); pair.mb.close();

  // ---------------------------------------------------------- 4. waiting room: 60s grace, then destroy
  console.log('== Resume 4: waiting room survives host drop, dies past grace ==');
  const host = new Client();
  await host.open('/ws');
  host.send({ type: 'create_room', name: 'Host', mode: 'classic', maxSeats: 4, rules: {} });
  const lobby = await host.waitForState((s) => s.room.status === 'waiting' && s.room.code, 5000, 'friend room created');
  const code4 = lobby.room.code;
  const hostToken = lobby.you.token;
  const hostSeat = lobby.you.seatId;
  const joiner = new Client();
  await joiner.open('/ws/' + code4);
  joiner.send({ type: 'join_room', code: code4, name: 'Joiner' });
  await joiner.waitForState((s) => s.seats.length === 2, 5000, 'joiner in lobby');
  host.close(); // host socket drops — room must NOT die
  const notice = await joiner.waitForMsg((m) => m.type === 'player_reconnecting' && m.seatId === hostSeat, 5000, 'joiner told host is reconnecting');
  ok(!!notice && notice.graceEndsAt > Date.now(), 'reconnecting notice carries graceEndsAt', notice);
  const lobbyGone = await joiner.waitForState((s) => s.room.graceEndsAt && s.seats.find((x) => x.id === hostSeat && !x.connected), 5000, 'lobby shows grace, host disconnected');
  ok(lobbyGone.room.status === 'waiting', 'waiting room still alive during grace', lobbyGone.room.status);
  await sleep(1200); // inside the 3s waiting grace
  const hostBack = new Client();
  await hostBack.open('/ws/' + code4);
  hostBack.send({ type: 'join_room', code: code4, token: hostToken, name: 'Host' });
  const lobbyBack = await hostBack.waitForState((s) => s.you.seatId === hostSeat && s.seats.find((x) => x.id === hostSeat && x.connected), 5000, 'host rebinds inside waiting grace');
  ok(lobbyBack.room.hostSeatId === hostSeat && lobbyBack.seats.length === 2, 'host back, lobby intact', lobbyBack.seats.length);
  hostBack.close(); // host drops again
  joiner.close(); // joiner drops too — now nobody is left
  await sleep(5000); // past both 3s grace windows + alarm slack
  const hostLate = new Client();
  await hostLate.open('/ws/' + code4);
  hostLate.send({ type: 'join_room', code: code4, token: hostToken, name: 'Host' });
  const gone4 = await hostLate.waitForMsg((m) => m.type === 'room_gone', 10000, 'waiting room room_gone past grace');
  ok(gone4 && gone4.code === code4, 'empty waiting room destroyed after grace', gone4);
  hostLate.close();

  // ---------------------------------------------------------- 5. tombstone
  console.log('== Resume 5: tombstone returns the result to a late rejoin ==');
  const A = await signup('Div A2');
  const B = await signup('Div B2');
  const pair5 = await matchedPair('division', A, B);
  ok(pair5.matched && pair5.ca.state && pair5.ca.state.room.status === 'playing', 'division match 2 live');
  const code5 = pair5.code;
  const seatA = pair5.ca.state.you.seatId;
  const tokenA = pair5.ca.state.you.token; // v5.26.6 FIX 3.4 (b1): winner's rejoin token
  const seatB = pair5.cb.state.you.seatId;
  const tokenB = pair5.cb.state.you.token;
  pair5.cb.close(); // B forfeits at once
  await pair5.ca.waitForState((s) => s.room.status === 'roundEnd' && s.lastRound && s.lastRound.winnerSeatId === seatA, 3000, 'A wins by forfeit');
  pair5.ca.close(); // last human gone -> room dies at once, tombstone kept
  pair5.ma.close(); pair5.mb.close();
  await sleep(500);
  const lateB = new Client();
  await lateB.open('/ws/' + code5);
  lateB.send({ type: 'join_room', code: code5, token: tokenB, name: 'Div B2' });
  const result = await lateB.waitForMsg((m) => m.type === 'match_result', 8000, 'tombstone match_result');
  ok(result && result.winnerSeatId === seatA, 'late rejoin gets the result, winner is A', result && result.winnerSeatId);
  ok(result && result.winnerName === 'Div A2' && result.draw === false, 'tombstone carries winner name, not a draw', result && result.winnerName);
  ok(result && Array.isArray(result.seats) && result.seats.length === 2, 'tombstone carries both seats', result && result.seats);
  lateB.close();
  // v5.26.6 FIX 3.4 (b1): the WINNER rejoining after destroy ALSO gets
  // match_result — the tombstone branch answers every seat, never a
  // state. The client routes the winner's copy to the end modal; the
  // wire fact this pins is that the winner gets match_result at all.
  const lateA = new Client();
  await lateA.open('/ws/' + code5);
  lateA.send({ type: 'join_room', code: code5, token: tokenA, name: 'Div A2' });
  const resultA = await lateA.waitForMsg((m) => m.type === 'match_result', 8000, 'winner tombstone match_result');
  ok(resultA && resultA.winnerSeatId === seatA, 'winner rejoin after destroy also gets match_result (client routes it to the end modal)', resultA && resultA.winnerSeatId);
  ok(resultA && resultA.lastRound && resultA.lastRound.winnerSeatId === seatA, 'tombstone carries lastRound for the end modal', resultA && resultA.lastRound);
  ok(resultA && resultA.lastRound && resultA.lastRound.breakdown && typeof resultA.lastRound.breakdown[seatA] === 'number' && typeof resultA.lastRound.breakdown[seatB] === 'number', 'tombstone lastRound carries the leftover-card breakdown', resultA && resultA.lastRound && resultA.lastRound.breakdown);
  ok(resultA && resultA.stats && typeof resultA.stats === 'object' && resultA.roundStats && typeof resultA.roundStats === 'object', 'tombstone carries stats/roundStats for the scorecard', resultA && resultA.stats);
  await sleep(500); // any state snapshot would have arrived by now
  ok(!lateA.state, 'winner rejoin gets NO state snapshot', lateA.state && lateA.state.room.status);
  lateA.close();
  await sleep(9000); // past the 8s test tombstone life
  const lateB2 = new Client();
  await lateB2.open('/ws/' + code5);
  lateB2.send({ type: 'join_room', code: code5, token: tokenB, name: 'Div B2' });
  const gone5 = await lateB2.waitForMsg((m) => m.type === 'room_gone', 8000, 'tombstone expired -> room_gone');
  ok(gone5 && gone5.code === code5, 'expired tombstone no longer answers match_result', gone5);
  lateB2.close();

  // ---------------------------------------------------------- 6. voluntary leave is immediate
  console.log('== Resume 6: voluntary leave is immediate (no grace) ==');
  const h6 = new Client();
  await h6.open('/ws');
  h6.send({ type: 'create_room', name: 'Host6', mode: 'classic', maxSeats: 4, rules: {} });
  const lobby6 = await h6.waitForState((s) => s.room.status === 'waiting' && s.room.code, 5000, 'room 6 created');
  const code6 = lobby6.room.code;
  const j6 = new Client();
  await j6.open('/ws/' + code6);
  j6.send({ type: 'join_room', code: code6, name: 'Joiner6' });
  await j6.waitForState((s) => s.seats.length === 2, 5000, 'joiner6 in lobby');
  j6.send({ type: 'leave' }); // VOLUNTARY — must leave at once, no grace
  const afterLeave = await h6.waitForState((s) => s.seats.length === 1, 3000, 'joiner gone immediately after leave');
  ok(afterLeave.seats.length === 1 && afterLeave.seats[0].name === 'Host6', 'voluntary leave removes the seat at once', afterLeave.seats.map((s) => s.name));
  ok(!h6.msgs.some((m) => m.type === 'player_reconnecting'), 'no grace notice for a voluntary leave', h6.msgs.map((m) => m.type));
  // The leaver can rejoin by code immediately as a fresh seat.
  const j6b = new Client();
  await j6b.open('/ws/' + code6);
  j6b.send({ type: 'join_room', code: code6, name: 'Joiner6' });
  const rejoined = await j6b.waitForState((s) => s.seats.length === 2, 5000, 'leaver rejoins by code at once');
  ok(!!rejoined, 'voluntary leaver rejoins immediately (no lingering grace)', rejoined && rejoined.seats.length);
  j6b.send({ type: 'leave' });
  await sleep(300);
  h6.send({ type: 'leave' }); // host leaves voluntarily -> room dies at once
  await sleep(500);
  const knocker = new Client();
  await knocker.open('/ws/' + code6);
  knocker.send({ type: 'join_room', code: code6, name: 'Knocker' });
  await knocker.waitForMsg((m) => m.type === 'error', 5000, 'room gone right after host leave');
  ok(knocker.errors.some((e) => e.includes('Room not found')), 'host voluntary leave destroys the room immediately', knocker.errors);
  j6.close(); j6b.close(); h6.close(); knocker.close();

  // ---------------------------------------------------------- 7. live playing grace + identity-bound token
  console.log('== Resume 7: wild match playing grace + identity-bound rebind ==');
  const C = await signup('Wild C');
  const D = await signup('Wild D');
  const pair7 = await matchedPair('wild', C, D);
  ok(pair7.matched && pair7.ca.state && pair7.ca.state.room.status === 'playing', 'wild match live');
  const code7 = pair7.code;
  const seatC = pair7.ca.state.you.seatId;
  const tokenC = pair7.ca.state.you.token;
  const handC = sortedHand(pair7.ca.state);
  pair7.ca.close(); // C drops mid-match
  const notice7 = await pair7.cb.waitForMsg((m) => m.type === 'player_reconnecting' && m.seatId === seatC, 5000, 'opponent told C is reconnecting');
  ok(!!notice7, 'live playing grace notifies the opponent', notice7);
  ok(pair7.cb.state && pair7.cb.state.room.status === 'playing', 'wild match keeps playing during grace', pair7.cb.state && pair7.cb.state.room.status);
  // A DIFFERENT account presenting C's token must not steal the seat.
  const thief = new Client();
  await thief.open('/ws/' + code7);
  thief.send({ type: 'join_room', code: code7, token: tokenC, session: D.token, name: 'Wild D' });
  await thief.waitForMsg((m) => m.type === 'error', 5000, 'identity mismatch refused');
  ok(thief.errors.some((e) => e.includes('belongs to another player')), 'token rebind bound to account identity', thief.errors);
  thief.close();
  // The rightful owner rebinds inside grace.
  const backC = new Client();
  await backC.open('/ws/' + code7);
  backC.send({ type: 'join_room', code: code7, token: tokenC, session: C.token, name: 'Wild C' });
  const resumedC = await backC.waitForState((s) => s.you.seatId === seatC && s.seats.find((x) => x.id === seatC && x.connected), 5000, 'owner rebinds with matching session');
  ok(sortedHand(resumedC) === handC, 'same hand after live rejoin', sortedHand(resumedC));
  ok(resumedC.room.graceEndsAt === null, 'live grace cleared on rejoin', resumedC.room.graceEndsAt);
  backC.close(); pair7.cb.close(); pair7.ma.close(); pair7.mb.close();

  console.log(`\nresume: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
