'use strict';
/*
 * Build 3 "Competition & Social" tests for UNO Adda:
 *   ranked queue (isolated pool, 1v1) + ELO (K=24) + season points,
 *   live-quick ELO, weekly leaderboard, head-to-head (challenge
 *   notification + per-round friend record), bounty on the streak
 *   holder (snapshot + payout), win-streak profile fields, clans
 *   (create/join/leave/chat/leaderboard), global chat (slow-mode),
 *   DMs (friends-only, unread, read receipts), blocks (request/DM/
 *   room-join enforcement), reports + admin mute (API + room chat),
 *   fair-play flags (instant forfeit + impossible timing), voice-call
 *   invites, and full knockout tournaments (register -> bracket ->
 *   play -> champion payout, withdraw + cancel refunds).
 *   jsdom: social row buttons, global chat round-trip, board tabs,
 *   tournament list rendering.
 *
 * Requires the dev server started with --var UNO_TEST_BACKDATE:1 and
 * --var ADMIN_PHONE:01711111111 (run-local.sh does both).
 * Run: BASE_URL=http://127.0.0.1:8787 node test/phase3.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
async function req(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let parsed = null;
  try { parsed = await res.json(); } catch { /* ignore */ }
  return { status: res.status, body: parsed };
}
const stamp = Date.now().toString().slice(-8);
async function signup(tag, suffix, extra) {
  const phone = '017' + String(Number(stamp) + suffix).padStart(8, '0');
  const r = await req('POST', '/api/auth/signup', { phone, password: 'secret1', name: tag, ...(extra || {}) });
  if (r.status !== 200) throw new Error('signup failed for ' + tag + ': ' + JSON.stringify(r.body));
  return { phone, token: r.body.token, profile: r.body.profile };
}
async function coinsOf(token) {
  const r = await req('GET', '/api/auth/me', null, token);
  return r.body.coins;
}
async function meOf(token) {
  const r = await req('GET', '/api/auth/me', null, token);
  return r.body;
}
async function backdate(token, patch) {
  const r = await req('POST', '/api/test/backdate', patch, token);
  if (r.status !== 200) throw new Error('backdate failed (is UNO_TEST_BACKDATE=1 set?): ' + JSON.stringify(r.body));
  return r.body;
}
async function getAdmin() {
  const r = await req('POST', '/api/auth/login', { phone: '01711111111', password: 'secret1' });
  if (r.status !== 200) throw new Error('admin login failed: ' + JSON.stringify(r.body));
  return { token: r.body.token, profile: r.body.profile };
}
async function befriend(a, b) {
  const r1 = await req('POST', '/api/friends/request', { playerId: b.profile.playerId }, a.token);
  if (r1.status !== 200) throw new Error('friend request failed: ' + JSON.stringify(r1.body));
  const r2 = await req('POST', '/api/friends/accept', { playerId: a.profile.playerId }, b.token);
  if (r2.status !== 200) throw new Error('friend accept failed: ' + JSON.stringify(r2.body));
}
// Poll an async server-side effect (history/ELO posts are best-effort
// fetches from the room DO) until it lands or the deadline passes.
async function pollUntil(fn, timeoutMs, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    last = await fn();
    if (last) return last;
    await sleep(400);
  }
  throw new Error('timeout polling: ' + label);
}

// ------------------------------------------------------------ raw WS clients
class Client {
  constructor() { this.states = []; this.errors = []; this.msgs = []; this.latest = null; this.ws = null; }
  open(p = '/ws') {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(WS_BASE + p);
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        this.msgs.push(msg);
        if (msg.type === 'state') { this.states.push(msg); this.latest = msg; }
        if (msg.type === 'error') this.errors.push(msg.message);
      });
      this.ws.on('open', res);
      this.ws.on('error', rej);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  async waitFor(pred, timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.latest && pred(this.latest)) return this.latest;
      await sleep(50);
    }
    throw new Error('timeout waiting for: ' + label + ' (errors: ' + this.errors.join('; ') + ')');
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

class MmClient {
  constructor() { this.msgs = []; this.matched = null; this.errors = []; }
  open() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(WS_BASE + '/ws-match');
      this.ws.on('message', (raw) => {
        const m = JSON.parse(raw);
        this.msgs.push(m);
        if (m.type === 'matched') this.matched = m;
        if (m.type === 'error') this.errors.push(m.message);
      });
      this.ws.on('open', res);
      this.ws.on('error', rej);
    });
  }
  find(pool, token, maxSize) { this.ws.send(JSON.stringify({ type: 'find_match', pool, session: token, avatar: 1, ...(maxSize ? { maxSize } : {}) })); }
  cancel() { this.ws.send(JSON.stringify({ type: 'cancel_queue' })); }
  close() { try { this.ws.close(); } catch { /* gone */ } }
  async waitMatched(timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.matched) return this.matched;
      await sleep(60);
    }
    throw new Error('timeout waiting for match: ' + label + ' (errors: ' + this.errors.join('; ') + ')');
  }
}

// Standard driver: play the first legal card, draw when stuck.
async function autoPlay(client, shouldStop, deadlineMs) {
  let actedKey = '';
  const end = Date.now() + deadlineMs;
  while (Date.now() < end && !shouldStop()) {
    const s = client.latest;
    if (s && s.game && s.room.status === 'playing') {
      const g = s.game;
      const key = s.seats.map(x => x.cardCount).join(',') + '|' + (g.topCard ? g.topCard.id : '') + '|' + s.seats.findIndex(x => x.isCurrent) + '|' + g.phase + '|' + (g.drewCardId || '') + '|' + g.pendingDraw;
      if (g.youMustPickColor) {
        if (actedKey !== key) { actedKey = key; client.send({ type: 'pick_color', color: 'red' }); }
      } else if (g.isYourTurn && actedKey !== key) {
        actedKey = key;
        if (g.legalCardIds && g.legalCardIds.length) {
          const cardId = g.legalCardIds[0];
          const card = g.yourHand.find(c => c.id === cardId);
          const m = { type: 'play_card', cardId, callUno: g.yourHand.length === 2 };
          if (card && card.color === 'wild') m.chosenColor = 'red';
          client.send(m);
        } else if (g.drewCardId) {
          client.send({ type: 'pass' });
        } else {
          client.send({ type: 'draw_card' });
        }
      }
    }
    await sleep(45);
  }
}

// Passive driver: draws (or passes after drawing) every turn, so the
// opponent empties their hand and wins the round. One exception: if
// the hand balloons past 30 cards it sheds one card — a pure hoarder
// eventually holds the whole deck, the draw pile can no longer cycle,
// and the round deadlocks. Shedding only above 30 means the passive
// player can still never go out (it stops playing below 30), so the
// active player's win stays guaranteed.
async function autoPlayPassive(client, shouldStop, deadlineMs) {
  let actedKey = '';
  const end = Date.now() + deadlineMs;
  while (Date.now() < end && !shouldStop()) {
    const s = client.latest;
    if (s && s.game && s.room.status === 'playing') {
      const g = s.game;
      const key = s.seats.map(x => x.cardCount).join(',') + '|' + s.seats.findIndex(x => x.isCurrent) + '|' + g.phase + '|' + (g.drewCardId || '') + '|' + g.pendingDraw;
      if (g.youMustPickColor) {
        if (actedKey !== key) { actedKey = key; client.send({ type: 'pick_color', color: 'blue' }); }
      } else if (g.isYourTurn && actedKey !== key) {
        actedKey = key;
        if (g.yourHand.length > 30 && g.legalCardIds && g.legalCardIds.length) {
          const cardId = g.legalCardIds[0];
          const card = g.yourHand.find(c => c.id === cardId);
          const m = { type: 'play_card', cardId, callUno: false };
          if (card && card.color === 'wild') m.chosenColor = 'blue';
          client.send(m);
        } else if (g.drewCardId) {
          client.send({ type: 'pass' });
        } else {
          client.send({ type: 'draw_card' });
        }
      }
    }
    await sleep(45);
  }
}

// Queue two users into the same live pool, join both ticketed seats,
// and return their room clients once the game is playing.
async function matchedPair(pool, A, B) {
  const mmA = new MmClient(); await mmA.open();
  const mmB = new MmClient(); await mmB.open();
  mmA.find(pool, A.token);
  await sleep(150);
  mmB.find(pool, B.token);
  const mA = await mmA.waitMatched(8000, 'A matched in ' + pool);
  const mB = await mmB.waitMatched(8000, 'B matched in ' + pool);
  if (mA.code !== mB.code) throw new Error('matched into different rooms: ' + mA.code + ' vs ' + mB.code);
  const code = mA.code;
  const roomA = new Client(); await roomA.open('/ws/' + code);
  roomA.send({ type: 'join_room', code, ticket: mA.ticket, session: A.token, avatar: 1 });
  const roomB = new Client(); await roomB.open('/ws/' + code);
  roomB.send({ type: 'join_room', code, ticket: mB.ticket, session: B.token, avatar: 2 });
  await roomA.waitFor(s => s.room.status === 'playing', 8000, 'A sees playing');
  await roomB.waitFor(s => s.room.status === 'playing', 8000, 'B sees playing');
  mmA.close(); mmB.close();
  return { code, roomA, roomB, matchedA: mA };
}

// Play one single-round live match to roundEnd; returns the winner's
// user object (decided by the final state's round winner seat).
async function playLiveRound(pool, A, B, driverB) {
  const { code, roomA, roomB } = await matchedPair(pool, A, B);
  const stop = () => roomA.latest && roomA.latest.room.status === 'roundEnd';
  const dA = autoPlay(roomA, stop, 240000);
  const dB = (driverB || autoPlay)(roomB, stop, 240000);
  const final = await roomA.waitFor(s => s.room.status === 'roundEnd', 240000, 'live round ends (' + pool + ')');
  await Promise.race([Promise.all([dA, dB]), sleep(1000)]);
  const winnerSeat = final.lastRound && final.lastRound.winnerSeatId;
  const winnerIsA = final.seats.some(s => s.isYou && s.id === winnerSeat);
  roomA.close(); roomB.close();
  return { code, winner: winnerIsA ? A : B, loser: winnerIsA ? B : A, finalA: final };
}

// ================================================================ ranked + ELO + weekly
async function rankedTest() {
  console.log('--- ranked ladder + ELO + weekly top');
  const A = await signup('Rank Rina', 11);
  const B = await signup('Rank Rana', 12);
  const { winner, loser, finalA } = await playLiveRound('ranked', A, B);
  check('ranked: room is a ranked single-round match', finalA.room.liveKind === 'ranked' && finalA.room.bet === 0,
    'liveKind=' + finalA.room.liveKind + ' bet=' + finalA.room.bet);
  check('ranked: seats carry winStreak in snapshots', finalA.seats.every(s => typeof s.winStreak === 'number'));

  const wMe = await pollUntil(async () => {
    const m = await meOf(winner.token);
    return m.elo > 1000 ? m : null;
  }, 20000, 'winner ELO applied');
  const lMe = await meOf(loser.token);
  check('elo: winner gains exactly +12 vs an equal rating (K=24)', wMe.elo === 1012, 'elo=' + wMe.elo);
  check('elo: loser drops to 988', lMe.elo === 988, 'elo=' + lMe.elo);
  check('elo: profile exposes tier + win streak', wMe.tier === 'bronze' && wMe.winStreak === 1,
    'tier=' + wMe.tier + ' streak=' + wMe.winStreak);
  check('elo: loser streak reset to 0', lMe.winStreak === 0, 'streak=' + lMe.winStreak);

  const wRanked = await req('GET', '/api/ranked/me', null, winner.token);
  check('ranked: season points +25 for the win', wRanked.body.seasonPoints === 25 && wRanked.body.seasonWins === 1 && wRanked.body.seasonGames === 1,
    JSON.stringify(wRanked.body));
  const lRanked = await req('GET', '/api/ranked/me', null, loser.token);
  check('ranked: loser gets a game but no points', lRanked.body.seasonPoints === 0 && lRanked.body.seasonGames === 1,
    JSON.stringify(lRanked.body));

  const top = await req('GET', '/api/elo-top', null, A.token);
  const wRow = (top.body.top || []).find(e => e.playerId === winner.profile.playerId);
  // A top-20 board in a populated world cannot promise a seat to a
  // sub-1000 player (every untouched account sits at 1000), so assert
  // the winner's board presence + rating; the loser's 988 is already
  // verified via /api/auth/me above.
  check('elo-top: the winner is on the ELO board at 1012', !!wRow && wRow.elo === 1012, JSON.stringify(wRow || null));

  const weekly = await req('GET', '/api/weekly-top', null, A.token);
  const wkRow = (weekly.body.byWins || []).find(e => e.playerId === winner.profile.playerId);
  check('weekly-top: winner appears in this week\'s wins board', !!wkRow && wkRow.wins >= 1, JSON.stringify(wkRow || null));
  check('weekly-top: both boards present with a Dhaka week key', Array.isArray(weekly.body.byCoins) && /^\d{4}-\d{2}-\d{2}$/.test(weekly.body.week || ''),
    'week=' + weekly.body.week);
  return { A, B, winner };
}

// ================================================================ live quick also moves ELO
async function quickEloTest() {
  console.log('--- live quick match ELO (no season points)');
  const A = await signup('Quick Quinn', 21);
  const B = await signup('Quick Queen', 22);
  const { winner, loser } = await playLiveRound('quick:50000', A, B);
  const wMe = await pollUntil(async () => {
    const m = await meOf(winner.token);
    return m.elo > 1000 ? m : null;
  }, 20000, 'quick winner ELO applied');
  check('elo: live quick winner also gains +12', wMe.elo === 1012, 'elo=' + wMe.elo);
  const lMe = await meOf(loser.token);
  check('elo: live quick loser drops to 988', lMe.elo === 988, 'elo=' + lMe.elo);
  const wRanked = await req('GET', '/api/ranked/me', null, winner.token);
  check('elo: casual quick earns NO season points/games', wRanked.body.seasonGames === 0 && wRanked.body.seasonPoints === 0,
    JSON.stringify(wRanked.body));
}

// ================================================================ ranked pool isolation
async function poolIsolationTest() {
  console.log('--- ranked pool is isolated from casual quick');
  const A = await signup('Iso Ivan', 31);
  const B = await signup('Iso Ivy', 32);
  const C = await signup('Iso Omar', 33);
  const mmA = new MmClient(); await mmA.open();
  const mmB = new MmClient(); await mmB.open();
  mmA.find('ranked', A.token);
  await sleep(150);
  mmB.find('quick:50000', B.token);
  await sleep(3500); // longer than TABLE_START_MS (2.5s): cross-pool tables must never form
  check('isolation: ranked and quick searchers are NOT matched together', !mmA.matched && !mmB.matched);
  const mmC = new MmClient(); await mmC.open();
  mmC.find('ranked', C.token);
  const mA = await mmA.waitMatched(8000, 'ranked pair forms');
  check('isolation: a second ranked searcher matches the first', !!mA && mA.pool === 'ranked', 'pool=' + (mA && mA.pool));
  check('isolation: the quick searcher is still waiting', !mmB.matched);
  mmA.close(); mmB.close(); mmC.close();
}

// ================================================================ head-to-head
async function h2hTest() {
  console.log('--- head-to-head challenge + record');
  const A = await signup('H2H Hasan', 41);
  const B = await signup('H2H Hena', 42);
  await befriend(A, B);

  const host = new Client(); await host.open('/ws');
  host.send({ type: 'create_room', name: 'Hasan', avatar: 0, session: A.token, mode: 'classic', maxSeats: 2, rules: {} });
  const lobby = await host.waitFor(s => s.room.status === 'waiting' && s.seats.length === 1, 8000, 'H2H room created');
  const code = lobby.room.code;

  const bad = await req('POST', '/api/h2h/challenge', { playerId: B.profile.playerId, code: 'NOPE' }, A.token);
  check('h2h: a bad room code is refused', bad.status === 400, 'status=' + bad.status);
  const ch = await req('POST', '/api/h2h/challenge', { playerId: B.profile.playerId, code }, A.token);
  check('h2h: challenge accepted for a friend', ch.status === 200, 'status=' + ch.status);
  const inbox = await req('GET', '/api/notifications', null, B.token);
  const notif = (inbox.body.notifications || []).find(n => n.kind === 'h2h' && n.meta === code);
  check('h2h: challenge lands as a joinable notification', !!notif);

  const guest = new Client(); await guest.open('/ws/' + code);
  guest.send({ type: 'join_room', code, name: 'Hena', avatar: 1, session: B.token });
  await guest.waitFor(s => s.seats.length === 2, 8000, 'guest seated');
  guest.send({ type: 'set_ready', ready: true });
  await sleep(200);
  host.send({ type: 'start_game' });
  await host.waitFor(s => s.room.status === 'playing', 8000, 'H2H game starts');
  const stop = () => host.latest && host.latest.room.status === 'roundEnd';
  const d1 = autoPlay(host, stop, 240000);
  const d2 = autoPlay(guest, stop, 240000);
  const final = await host.waitFor(s => s.room.status === 'roundEnd', 240000, 'H2H round ends');
  await Promise.race([Promise.all([d1, d2]), sleep(1000)]);
  const winnerIsHost = final.seats.some(s => s.isYou && final.lastRound && s.id === final.lastRound.winnerSeatId);

  const rec = await pollUntil(async () => {
    const r = await req('GET', '/api/h2h/' + B.profile.playerId, null, A.token);
    return r.body && (r.body.myWins + r.body.theirWins) === 1 ? r.body : null;
  }, 20000, 'H2H record written');
  check('h2h: exactly one round recorded after one round', rec.myWins + rec.theirWins === 1, JSON.stringify(rec));
  check('h2h: the win sits on the round winner\'s side', winnerIsHost ? rec.myWins === 1 : rec.theirWins === 1,
    'hostWon=' + winnerIsHost + ' rec=' + JSON.stringify(rec));
  const friends = await req('GET', '/api/friends', null, A.token);
  const fRow = (friends.body.friends || []).find(f => f.playerId === B.profile.playerId);
  check('h2h: record rides the friends list too', !!fRow && fRow.h2h && (fRow.h2h.w + fRow.h2h.l) === 1, JSON.stringify(fRow && fRow.h2h));
  host.close(); guest.close();
}

// ================================================================ bounty
async function bountyTest() {
  console.log('--- bounty on the streak holder');
  const holder = await signup('Bounty Babul', 51);
  const hunter = await signup('Hunter Hira', 52);
  await backdate(holder.token, { counters: { win_streak: 5 } });
  const hunterCoinsBefore = await coinsOf(hunter.token);

  const { roomA, roomB } = await matchedPair('ranked', holder, hunter);
  // roomA = holder, roomB = hunter (matchedPair joins A first).
  const seen = await roomB.waitFor(s => s.seats.some(x => x.bounty === 50), 8000, 'bounty visible in the room');
  const holderSeat = seen.seats.find(x => x.bounty === 50);
  check('bounty: streak-5 holder carries a 50-coin bounty in the snapshot', !!holderSeat && holderSeat.winStreak === 5,
    JSON.stringify(holderSeat && { bounty: holderSeat.bounty, streak: holderSeat.winStreak }));

  const stop = () => roomA.latest && roomA.latest.room.status === 'roundEnd';
  const dH = autoPlayPassive(roomA, stop, 240000); // holder throws the round
  const dW = autoPlay(roomB, stop, 240000);
  const final = await roomA.waitFor(s => s.room.status === 'roundEnd', 240000, 'bounty round ends');
  await Promise.race([Promise.all([dH, dW]), sleep(1000)]);
  void final;
  // The payout is the proof the hunter won the thrown round.
  const hunterCoins = await pollUntil(async () => {
    const c = await coinsOf(hunter.token);
    return c === hunterCoinsBefore + 50 ? c : null;
  }, 20000, 'bounty paid to the hunter');
  check('bounty: beating the holder pays exactly the bounty (+50, ranked has no stake)', hunterCoins === hunterCoinsBefore + 50,
    'before=' + hunterCoinsBefore + ' after=' + hunterCoins);
  const holderMe = await meOf(holder.token);
  check('bounty: the holder\'s streak resets after the loss', holderMe.winStreak === 0, 'streak=' + holderMe.winStreak);
  roomA.close(); roomB.close();
}

// ================================================================ clans
async function clanTest() {
  console.log('--- clans');
  const A = await signup('Clan Chad', 61);
  const B = await signup('Clan Bina', 62);
  const C = await signup('Clan Cira', 63);
  await backdate(A.token, { wins: 7 });
  await backdate(B.token, { wins: 3 });

  let r = await req('POST', '/api/clans', { name: 'Test Tigers', tag: 'ttg' }, A.token);
  check('clan: create works, tag uppercased', r.status === 200 && r.body.clan && r.body.clan.tag === 'TTG', JSON.stringify(r.body));
  const clanId = r.body.clan.id;
  r = await req('POST', '/api/clans', { name: 'Copy Cats', tag: 'TTG' }, C.token);
  check('clan: duplicate tag is 409', r.status === 409, 'status=' + r.status);
  r = await req('POST', '/api/clans', { name: 'Second Home', tag: 'SEC' }, A.token);
  check('clan: a player can only be in one clan', r.status === 400, 'status=' + r.status);
  r = await req('POST', '/api/clans/join', { clanId }, B.token);
  check('clan: join works', r.status === 200, 'status=' + r.status);
  r = await req('POST', '/api/clans/join', { clanId }, B.token);
  check('clan: joining a second clan is refused', r.status === 400, 'status=' + r.status);

  r = await req('GET', '/api/clans/mine', null, A.token);
  check('clan: mine lists both members with the leader flagged',
    !!r.body.clan && r.body.clan.members.length === 2 && r.body.clan.members.some(m => m.leader && m.playerId === A.profile.playerId),
    JSON.stringify(r.body.clan && r.body.clan.members));
  check('clan: total wins sums member wins (7 + 3)', r.body.clan.totalWins === 10, 'total=' + (r.body.clan && r.body.clan.totalWins));

  r = await req('POST', '/api/clans/chat', { text: 'Clan hello!' }, B.token);
  check('clan: member chat posts', r.status === 200, 'status=' + r.status);
  r = await req('GET', '/api/clans/mine', null, A.token);
  check('clan: chat is visible to other members', (r.body.clan.chat || []).some(m => m.text === 'Clan hello!'),
    JSON.stringify((r.body.clan.chat || []).map(m => m.text)));
  r = await req('POST', '/api/clans/chat', { text: 'intruder' }, C.token);
  check('clan: non-members cannot post clan chat', r.status === 400, 'status=' + r.status);

  r = await req('GET', '/api/clans', null, C.token);
  const topRow = (r.body.top || []).find(c => c.id === clanId);
  check('clan: leaderboard row carries summed wins + member count', !!topRow && topRow.wins === 10 && topRow.members === 2,
    JSON.stringify(topRow || null));

  r = await req('POST', '/api/clans/leave', {}, B.token);
  check('clan: leave works', r.status === 200, 'status=' + r.status);
  r = await req('GET', '/api/clans/mine', null, B.token);
  check('clan: after leaving, mine is null', r.body.clan === null, JSON.stringify(r.body));
}

// ================================================================ global chat
async function gchatTest() {
  console.log('--- global chat');
  const A = await signup('Chat Chandon', 71);
  const B = await signup('Chat Bithi', 72);
  let r = await req('POST', '/api/chat/global', { text: 'Hello <b>world</b> & friends' }, A.token);
  check('gchat: posting works', r.status === 200, 'status=' + r.status);
  r = await req('POST', '/api/chat/global', { text: 'too soon' }, A.token);
  check('gchat: non-VIP slow-mode blocks an instant second post (429)', r.status === 429, 'status=' + r.status);
  r = await req('POST', '/api/chat/global', { text: 'Bithi here' }, B.token);
  check('gchat: another user can post right away', r.status === 200, 'status=' + r.status);
  r = await req('GET', '/api/chat/global', null, A.token);
  const texts = (r.body.messages || []).map(m => m.text);
  check('gchat: history returns both messages in order', texts.length >= 2 && texts[texts.length - 2].includes('Hello') && texts[texts.length - 1] === 'Bithi here',
    JSON.stringify(texts.slice(-2)));
  check('gchat: raw HTML is stored as text (client escapes on render)', texts.some(t => t.includes('<b>world</b>')));
}

// ================================================================ DMs + blocks
async function dmBlockTest() {
  console.log('--- direct messages + blocks');
  const A = await signup('DM Dana', 81);
  const B = await signup('DM Bela', 82);
  const C = await signup('DM Cyrus', 83);

  let r = await req('POST', '/api/dm', { playerId: B.profile.playerId, text: 'too early' }, A.token);
  check('dm: messaging a non-friend is 403', r.status === 403, 'status=' + r.status);
  await befriend(A, B);
  r = await req('POST', '/api/dm', { playerId: B.profile.playerId, text: 'Hi Bela!' }, A.token);
  check('dm: friends can message', r.status === 200, 'status=' + r.status);
  r = await req('GET', '/api/dm/unread-count', null, B.token);
  check('dm: unread badge counts the new message', r.body.count === 1, 'count=' + r.body.count);
  r = await req('GET', '/api/dm', null, B.token);
  const thread = (r.body.threads || []).find(t => t.playerId === A.profile.playerId);
  check('dm: thread list shows last text + unread', !!thread && thread.lastText === 'Hi Bela!' && thread.unread === 1,
    JSON.stringify(thread || null));
  const inbox = await req('GET', '/api/notifications', null, B.token);
  check('dm: a notification is stored for the new DM', (inbox.body.notifications || []).some(n => n.kind === 'dm'));
  r = await req('GET', '/api/dm/thread?playerId=' + A.profile.playerId, null, B.token);
  check('dm: thread read returns the message', (r.body.messages || []).length === 1 && r.body.messages[0].text === 'Hi Bela!' && r.body.messages[0].mine === false,
    JSON.stringify(r.body.messages || null));
  r = await req('GET', '/api/dm/unread-count', null, B.token);
  check('dm: opening the thread clears the unread badge', r.body.count === 0, 'count=' + r.body.count);

  // Blocks: C asks A, A blocks C -> requests + DMs die; unblock restores.
  r = await req('POST', '/api/friends/request', { playerId: A.profile.playerId }, C.token);
  check('block: baseline friend request works', r.status === 200, 'status=' + r.status);
  r = await req('POST', '/api/blocks', { playerId: C.profile.playerId }, A.token);
  check('block: blocking works', r.status === 200, 'status=' + r.status);
  r = await req('POST', '/api/friends/request', { playerId: A.profile.playerId }, C.token);
  check('block: a blocked player cannot friend-request (403)', r.status === 403, 'status=' + r.status);
  r = await req('POST', '/api/dm', { playerId: A.profile.playerId, text: 'let me in' }, C.token);
  check('block: a blocked player cannot DM (403)', r.status === 403, 'status=' + r.status);
  r = await req('GET', '/api/blocks', null, A.token);
  check('block: the block list is manageable in Profile data', (r.body.blocks || []).some(b => b.playerId === C.profile.playerId),
    JSON.stringify(r.body.blocks || null));
  r = await req('POST', '/api/blocks/remove', { playerId: C.profile.playerId }, A.token);
  check('block: unblock works', r.status === 200, 'status=' + r.status);
  r = await req('POST', '/api/friends/request', { playerId: A.profile.playerId }, C.token);
  check('block: after unblocking, requests flow again', r.status === 200 && r.body.state === 'sent', JSON.stringify(r.body));

  // Blocking a friend severs the friendship and kills DMs both ways.
  r = await req('POST', '/api/blocks', { playerId: B.profile.playerId }, A.token);
  check('block: blocking a friend works', r.status === 200, 'status=' + r.status);
  const friends = await req('GET', '/api/friends', null, A.token);
  check('block: the blocked friend disappears from the friend list',
    !(friends.body.friends || []).some(f => f.playerId === B.profile.playerId));
  r = await req('POST', '/api/dm', { playerId: A.profile.playerId, text: 'still there?' }, B.token);
  check('block: the blocked friend cannot DM either (403)', r.status === 403, 'status=' + r.status);
}

// Blocked-join needs its own room flow (kept separate for clarity).
async function blockedJoinTest() {
  console.log('--- blocks: friend-room join enforcement');
  const host = await signup('Host Hridoy', 91);
  const guest = await signup('Guest Gopal', 92);
  await befriend(host, guest);
  const c1 = new Client(); await c1.open('/ws');
  c1.send({ type: 'create_room', name: 'Hridoy', avatar: 0, session: host.token, mode: 'classic', maxSeats: 4, rules: {} });
  const lobby = await c1.waitFor(s => s.room.status === 'waiting', 8000, 'host room created');
  const code = lobby.room.code;
  const c2 = new Client(); await c2.open('/ws/' + code);
  c2.send({ type: 'join_room', code, name: 'Gopal', avatar: 1, session: guest.token });
  await c2.waitFor(s => s.seats.length === 2, 8000, 'guest joins before any block');
  check('block-join: baseline join works', true);
  c2.close();
  await sleep(300);
  await req('POST', '/api/blocks', { playerId: guest.profile.playerId }, host.token);
  const c3 = new Client(); await c3.open('/ws/' + code);
  c3.send({ type: 'join_room', code, name: 'Gopal', avatar: 1, session: guest.token });
  await sleep(900);
  check('block-join: after the host blocks them, rejoin is refused',
    c3.errors.some(e => /cannot join/i.test(e)), JSON.stringify(c3.errors));
  c1.close(); c3.close();
}

// ================================================================ reports + mute
async function reportMuteTest() {
  console.log('--- reports + admin mute');
  const admin = await getAdmin();
  const A = await signup('Report Rita', 101);
  const B = await signup('Report Badal', 102);
  const C = await signup('Report Chetan', 103);

  let r = await req('POST', '/api/report', { playerId: B.profile.playerId, reason: 'abuse', detail: 'rude in chat' }, A.token);
  check('report: filing works', r.status === 200, 'status=' + r.status);
  r = await req('POST', '/api/report', { playerId: B.profile.playerId, reason: 'spam' }, A.token);
  check('report: a second report on the same player the same day is 409', r.status === 409, 'status=' + r.status);
  r = await req('GET', '/api/admin/reports', null, admin.token);
  const rep = (r.body.reports || []).find(x => x.target.playerId === B.profile.playerId);
  check('report: it lands in the admin review list', !!rep && rep.status === 'open' && rep.reporter.playerId === A.profile.playerId,
    JSON.stringify(rep || null));

  r = await req('POST', '/api/admin/users/mute', { phone: B.phone, hours: 24, reportId: rep.id }, admin.token);
  check('mute: admin can mute from a report', r.status === 200 && r.body.mutedUntil > Date.now(), JSON.stringify(r.body));
  const bMe = await meOf(B.token);
  check('mute: mutedUntil is on the profile', bMe.mutedUntil > Date.now(), 'until=' + bMe.mutedUntil);
  r = await req('GET', '/api/admin/reports', null, admin.token);
  const repAfter = (r.body.reports || []).find(x => x.id === rep.id);
  check('mute: the report is marked actioned', !!repAfter && repAfter.status === 'actioned', repAfter && repAfter.status);
  r = await req('POST', '/api/chat/global', { text: 'can anyone hear me' }, B.token);
  check('mute: global chat is refused while muted (403)', r.status === 403, 'status=' + r.status);

  // Room chat is silenced too.
  const bot = new Client(); await bot.open('/ws');
  bot.send({ type: 'create_bot_game', name: 'Badal', avatar: 0, session: B.token, botCount: 1, rules: {} });
  await bot.waitFor(s => s.room.status === 'playing', 8000, 'muted user bot game starts');
  bot.send({ type: 'chat', text: 'muted words' });
  await sleep(800);
  check('mute: room chat returns a mute error and broadcasts nothing',
    bot.errors.some(e => /muted/i.test(e)) && !bot.msgs.some(m => m.type === 'chat_msg'),
    'errors=' + JSON.stringify(bot.errors));
  bot.close();

  // Dismiss path on a fresh report.
  r = await req('POST', '/api/report', { playerId: B.profile.playerId, reason: 'spam' }, C.token);
  check('report: another reporter can still file', r.status === 200, 'status=' + r.status);
  r = await req('GET', '/api/admin/reports', null, admin.token);
  const rep2 = (r.body.reports || []).find(x => x.reporter.playerId === C.profile.playerId && x.status === 'open');
  r = await req('POST', '/api/admin/reports/dismiss', { id: rep2.id }, admin.token);
  check('report: admin dismiss works', r.status === 200, 'status=' + r.status);
  r = await req('GET', '/api/admin/reports', null, admin.token);
  const rep2After = (r.body.reports || []).find(x => x.id === rep2.id);
  check('report: dismissed status sticks', !!rep2After && rep2After.status === 'dismissed', rep2After && rep2After.status);

  // Unmute restores chat.
  r = await req('POST', '/api/admin/users/mute', { phone: B.phone, hours: 0 }, admin.token);
  check('mute: hours=0 unmutes', r.status === 200 && r.body.mutedUntil === 0, JSON.stringify(r.body));
}

// ================================================================ fair play
async function fairPlayTest() {
  console.log('--- fair-play flags');
  const admin = await getAdmin();
  const A = await signup('Fair Farid', 111);
  const B = await signup('Fair Faria', 112);
  await befriend(A, B);

  // Instant forfeit: leave a friend game seconds after it starts.
  const host = new Client(); await host.open('/ws');
  host.send({ type: 'create_room', name: 'Farid', avatar: 0, session: A.token, mode: 'classic', maxSeats: 2, rules: {} });
  const lobby = await host.waitFor(s => s.room.status === 'waiting', 8000, 'fair room created');
  const code = lobby.room.code;
  const guest = new Client(); await guest.open('/ws/' + code);
  guest.send({ type: 'join_room', code, name: 'Faria', avatar: 1, session: B.token });
  await guest.waitFor(s => s.seats.length === 2, 8000, 'fair guest seated');
  guest.send({ type: 'set_ready', ready: true });
  await sleep(200);
  host.send({ type: 'start_game' });
  await host.waitFor(s => s.room.status === 'playing', 8000, 'fair game starts');
  host.send({ type: 'leave' });
  const flags1 = await pollUntil(async () => {
    const r = await req('GET', '/api/admin/fair-flags', null, admin.token);
    const f = (r.body.flags || []).find(x => x.kind === 'instant_forfeit' && x.player.playerId === A.profile.playerId);
    return f || null;
  }, 15000, 'instant-forfeit flag lands');
  check('fair: leaving seconds into a round flags an instant forfeit', !!flags1, JSON.stringify(flags1 || null));
  host.close(); guest.close();

  // Impossible timing: blast game actions with no gap between them.
  // FIXUP3 (2026-11-28): one 8-message blast is NOT a reliable
  // inhuman stimulus on the dev server, so a single burst must not be
  // the whole test. Measured with temporary server-side logging (since
  // reverted): every WS message costs the room DO ~25ms (handler +
  // bot chain + a SQLite persist after each message), and a recurring
  // ~50-105ms stall lands mid-burst, so a single 8-blast often has no
  // run of 3 consecutive <35ms gaps and the flag never fires — 2
  // no-flag failures in 12 solo probe bursts, and the same shape
  // failed the full-suite run (run-local-2) while the identical
  // server code passed the previous run. The detector is sound
  // (17 of 18 idle/load bursts did flag). So: blast 12 messages per
  // attempt (11 gaps — a clean 3-run survives the stall) and retry in
  // a FRESH bot room up to 5 times (a fresh room also re-arms the
  // flag if one fire-and-forget POST was ever dropped, since the
  // per-room flagged guard suppresses a re-fire in the same room).
  // Five attempts: one 12-blast fails only ~1-3% solo, so five
  // independent rooms make the residual failure negligible under any
  // load the suite itself can survive. Measured under total CPU
  // starvation (two busy-loop spinners on this 1.5-CPU VM — a regime
  // that stalls the whole run, not just this check): 3 attempts
  // landed 5/8 trials, 5 attempts 6/8; no test-side retry can
  // guarantee 3 consecutive <35ms server gaps when the server's
  // event loop is starved, so that regime is out of scope here.
  // The assertion is unchanged: the flag MUST land, or
  // the suite fails with the same timeout error as before. No poll
  // lengthening (the flag, once fired, lands in ~1s); the fix is
  // the blast, not the poll.
  const C = await signup('Fast Fingers', 113);
  const findTimingFlag = async () => {
    const r = await req('GET', '/api/admin/fair-flags', null, admin.token);
    return (r.body.flags || []).find(x => x.kind === 'impossible_timing' && x.player.playerId === C.profile.playerId) || null;
  };
  let flags2 = null;
  for (let attempt = 1; attempt <= 5 && !flags2; attempt++) {
    const bot = new Client(); await bot.open('/ws');
    bot.send({ type: 'create_bot_game', name: 'Fast', avatar: 0, session: C.token, botCount: 1, rules: {} });
    await bot.waitFor(s => s.room.status === 'playing', 8000, 'timing game starts');
    for (let i = 0; i < 12; i++) bot.send({ type: 'play_card', cardId: 'bogus-' + i });
    const t0 = Date.now();
    while (Date.now() - t0 < 5000 && !flags2) {
      flags2 = await findTimingFlag();
      if (!flags2) await sleep(400);
    }
    bot.close();
  }
  if (!flags2) throw new Error('timeout polling: impossible-timing flag lands');
  check('fair: 3+ actions <35ms apart flag impossible timing', !!flags2, JSON.stringify(flags2 || null));
  const cMe = await meOf(C.token);
  check('fair: flags never auto-ban or mute', cMe.banned === false && !(cMe.mutedUntil > Date.now()));
}

// ================================================================ voice call invite
async function callTest() {
  console.log('--- voice call invites (lobby-voice fallback)');
  const A = await signup('Call Kamal', 121);
  const B = await signup('Call Koli', 122);
  const S = await signup('Call Stranger', 123);
  let r = await req('POST', '/api/call', { playerId: B.profile.playerId, code: 'ABC123' }, A.token);
  check('call: calling a non-friend is 403', r.status === 403, 'status=' + r.status);
  await befriend(A, B);
  r = await req('POST', '/api/call', { playerId: B.profile.playerId, code: 'ABC123' }, A.token);
  check('call: calling a friend works', r.status === 200, 'status=' + r.status);
  const inbox = await req('GET', '/api/notifications', null, B.token);
  check('call: invite lands as a joinable call notification',
    (inbox.body.notifications || []).some(n => n.kind === 'call' && n.meta === 'ABC123'));
  r = await req('POST', '/api/call', { playerId: S.profile.playerId, code: 'ABC123' }, A.token);
  check('call: strangers cannot be called', r.status === 403, 'status=' + r.status);
}

// ================================================================ tournaments
async function tournamentTest() {
  console.log('--- tournaments');
  const admin = await getAdmin();
  const players = [];
  for (let i = 0; i < 5; i++) players.push(await signup('Tourney T' + (i + 1), 131 + i));
  const [T1, T2, T3, T4, T5] = players;

  let r = await req('POST', '/api/admin/tournaments', { name: 'Phase3 Cup', startsAt: Date.now() - 1000, maxPlayers: 4, stake: 50000 }, admin.token);
  check('tourney: admin creates', r.status === 200 && !!r.body.id, JSON.stringify(r.body));
  const tid = r.body.id;

  const t1Before = await coinsOf(T1.token);
  r = await req('POST', '/api/tournaments/' + tid + '/register', {}, T1.token);
  if (r.status !== 200) throw new Error('register failed: ' + JSON.stringify(r.body));
  check('tourney: entry stake is debited at registration', (await coinsOf(T1.token)) === t1Before - 50000,
    'before=' + t1Before + ' after=' + (await coinsOf(T1.token)));
  // Duplicate check must run while registration is still open — once
  // the field fills past the start time the bracket forms and ANY
  // further registration is a plain 400 (closed), which is also fine.
  r = await req('POST', '/api/tournaments/' + tid + '/register', {}, T1.token);
  check('tourney: double registration is 409', r.status === 409, 'status=' + r.status);
  for (const p of [T2, T3, T4]) {
    r = await req('POST', '/api/tournaments/' + tid + '/register', {}, p.token);
    if (r.status !== 200) throw new Error('register failed: ' + JSON.stringify(r.body));
  }
  r = await req('POST', '/api/tournaments/' + tid + '/register', {}, T5.token);
  check('tourney: a full tournament refuses a 5th player', r.status === 400, 'status=' + r.status);

  r = await req('GET', '/api/tournaments/' + tid, null, T1.token);
  let t = r.body.tournament;
  check('tourney: bracket auto-forms at start with 4 entries', t.status === 'running' && t.entryCount === 4 && t.pot === 200000,
    'status=' + t.status + ' pot=' + t.pot);
  const semis = (t.matches || []).filter(m => m.round === 1);
  check('tourney: two semifinal matches are ready with room codes',
    semis.length === 2 && semis.every(m => m.state === 'ready' && !!m.roomCode), JSON.stringify(semis.map(m => m.state)));

  const byId = (pid) => players.find(p => p.profile.playerId === pid);
  async function playMatch(match) {
    const pA = byId(match.p1.playerId);
    const pB = byId(match.p2.playerId);
    const host = new Client(); await host.open('/ws/' + match.roomCode);
    host.send({ type: 'create_room', name: pA.profile.name, avatar: 0, session: pA.token, mode: 'classic', maxSeats: 2, rules: {}, tournament: { tid, matchId: match.id } });
    const lob = await host.waitFor(s => s.room.status === 'waiting' && !!s.room.tournament, 8000, 'tournament room created');
    check('tourney: room carries the bracket context', lob.room.tournament.tid === tid && lob.room.tournament.matchId === match.id);
    const guest = new Client(); await guest.open('/ws/' + match.roomCode);
    guest.send({ type: 'join_room', code: match.roomCode, name: pB.profile.name, avatar: 1, session: pB.token });
    await guest.waitFor(s => s.seats.length === 2, 8000, 'tournament guest seated');
    guest.send({ type: 'set_ready', ready: true });
    await sleep(200);
    host.send({ type: 'start_game' });
    await host.waitFor(s => s.room.status === 'playing', 8000, 'tournament match starts');
    const stop = () => host.latest && host.latest.room.status === 'roundEnd';
    const d1 = autoPlay(host, stop, 240000);
    const d2 = autoPlay(guest, stop, 240000);
    const final = await host.waitFor(s => s.room.status === 'roundEnd', 240000, 'tournament match ends');
    await Promise.race([Promise.all([d1, d2]), sleep(1000)]);
    const winnerSeat = (final.lastRound || {}).winnerSeatId;
    const winner = final.seats.some(s => s.isYou && s.id === winnerSeat) ? pA : pB;
    host.close(); guest.close();
    return winner;
  }

  const semiWinners = [];
  for (const m of semis) semiWinners.push(await playMatch(m));
  t = await pollUntil(async () => {
    const rr = await req('GET', '/api/tournaments/' + tid, null, T1.token);
    const fin = (rr.body.tournament.matches || []).find(m => m.round === 2);
    return fin && fin.state === 'ready' ? rr.body.tournament : null;
  }, 20000, 'final becomes ready');
  const finalMatch = t.matches.find(m => m.round === 2);
  check('tourney: both semifinal winners advanced into the final',
    semiWinners.every(w => [finalMatch.p1.playerId, finalMatch.p2.playerId].includes(w.profile.playerId)),
    JSON.stringify({ p1: finalMatch.p1, p2: finalMatch.p2 }));

  const champBefore = await coinsOf(semiWinners[0].token); // either finalist could win; measure both below
  const balances = {};
  for (const p of [finalMatch.p1, finalMatch.p2]) {
    const u = byId(p.playerId);
    balances[u.profile.playerId] = await coinsOf(u.token);
  }
  const champion = await playMatch(finalMatch);
  const champCoins = await pollUntil(async () => {
    const c = await coinsOf(champion.token);
    return c === balances[champion.profile.playerId] + 200000 ? c : null;
  }, 20000, 'champion pot credited');
  check('tourney: champion receives the full pot (+200000)', champCoins === balances[champion.profile.playerId] + 200000,
    'before=' + balances[champion.profile.playerId] + ' after=' + champCoins);
  void champBefore;
  r = await req('GET', '/api/tournaments/' + tid, null, T1.token);
  check('tourney: tournament is done with the champion recorded',
    r.body.tournament.status === 'done' && r.body.tournament.champion && r.body.tournament.champion.playerId === champion.profile.playerId,
    'status=' + r.body.tournament.status);

  // Withdraw refunds while registration is open.
  r = await req('POST', '/api/admin/tournaments', { name: 'Withdraw Cup', startsAt: Date.now() + 3600000, maxPlayers: 8, stake: 50000 }, admin.token);
  const tid2 = r.body.id;
  const t5Before = await coinsOf(T5.token);
  await req('POST', '/api/tournaments/' + tid2 + '/register', {}, T5.token);
  check('tourney: second registration debits too', (await coinsOf(T5.token)) === t5Before - 50000);
  r = await req('POST', '/api/tournaments/' + tid2 + '/withdraw', {}, T5.token);
  check('tourney: withdraw refunds the stake', r.status === 200 && (await coinsOf(T5.token)) === t5Before,
    'status=' + r.status + ' coins=' + (await coinsOf(T5.token)));

  // Admin cancel refunds everyone.
  await req('POST', '/api/tournaments/' + tid2 + '/register', {}, T5.token);
  r = await req('POST', '/api/admin/tournaments/cancel', { id: tid2 }, admin.token);
  check('tourney: admin cancel refunds entrants', r.status === 200 && (await coinsOf(T5.token)) === t5Before,
    'status=' + r.status + ' coins=' + (await coinsOf(T5.token)));
  r = await req('GET', '/api/tournaments/' + tid2, null, T5.token);
  check('tourney: cancelled status sticks', r.body.tournament.status === 'cancelled', r.body.tournament.status);
}

// ================================================================ jsdom client
function makePage(token, url) {
  const store = new Map();
  if (token) store.set('uno-adda-session', token);
  const dom = new JSDOM(html, {
    url: url || (BASE + '/'),
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      Object.defineProperty(window, 'localStorage', {
        value: {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => store.set(k, String(v)),
          removeItem: (k) => store.delete(k),
          clear: () => store.clear(),
        },
      });
      window.WebSocket = WebSocket;
      window.fetch = (u, init) => fetch(new URL(u, BASE + '/').toString(), init);
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      window.AudioContext = class {
        constructor() { this.currentTime = 0; this.destination = {}; this.state = 'running'; }
        resume() { return Promise.resolve(); }
        createOscillator() { return { connect() {}, start() {}, stop() {}, type: '', frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
        createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
        createBuffer() { return { getChannelData: () => new Float32Array(8) }; }
        createBufferSource() { return { connect() {}, start() {}, stop() {}, buffer: null }; }
        createBiquadFilter() { return { connect() {}, type: '', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, Q: { value: 0 } }; }
      };
      window.webkitAudioContext = window.AudioContext;
    },
  });
  dom.window.eval(appJs);
  return { dom, store };
}
const $ = (dom, id) => dom.window.document.getElementById(id);
async function waitDom(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(120); }
  throw new Error('timeout waiting (dom): ' + label);
}

async function jsdomTests(rankWinner) {
  console.log('--- jsdom: Build 3 client surfaces');
  const { dom } = makePage(rankWinner.token);
  await waitDom(() => $(dom, 'view-home') && !$(dom, 'view-home').classList.contains('hidden'), 10000, 'home view after session restore');
  check('jsdom: home shows the Build 3 social row',
    !!$(dom, 'btn-tourney') && !!$(dom, 'btn-clan') && !!$(dom, 'btn-gchat') && !!$(dom, 'btn-dm') && !!$(dom, 'btn-ranked'));
  check('jsdom: __unoBuild3 test surface exists', !!dom.window.__unoBuild3 && typeof dom.window.__unoBuild3.openTournaments === 'function');

  // Global chat round-trip through the real API.
  $(dom, 'btn-gchat').click();
  await waitDom(() => !$(dom, 'gchat-modal').classList.contains('hidden'), 5000, 'gchat modal opens');
  $(dom, 'in-gchat').value = 'jsdom hello from phase3';
  $(dom, 'btn-gchat-send').click();
  const line = await waitDom(() => {
    const box = $(dom, 'gchat-msgs');
    return box && box.textContent.includes('jsdom hello from phase3') ? box : null;
  }, 10000, 'gchat message renders');
  check('jsdom: global chat sends + renders through the API', !!line);
  $(dom, 'btn-gchat-close').click();

  // Board tabs: the weekly board renders real rows (the ranked winner played this week).
  $(dom, 'btn-board').click();
  await waitDom(() => !$(dom, 'board-modal').classList.contains('hidden'), 5000, 'board modal opens');
  const weeklyTab = dom.window.document.querySelector('[data-btab="weekly"]');
  weeklyTab.click();
  const wRows = await waitDom(() => {
    const box = $(dom, 'board-weekly');
    const rows = box ? box.querySelectorAll('.board-row') : [];
    return rows.length >= 1 ? rows : null;
  }, 10000, 'weekly board rows');
  check('jsdom: weekly leaderboard tab renders rows', wRows.length >= 1, 'rows=' + wRows.length);
  $(dom, 'btn-board-close').click();

  // Tournament list renders the cup played in this suite.
  $(dom, 'btn-tourney').click();
  const tList = await waitDom(() => {
    const box = $(dom, 'tourney-list');
    return box && box.textContent.includes('Phase3 Cup') ? box : null;
  }, 10000, 'tournament list renders');
  check('jsdom: tournament modal lists the Phase3 Cup', !!tList);
  dom.window.close();
}

// ================================================================ main
async function main() {
  const ranked = await rankedTest();
  await quickEloTest();
  await poolIsolationTest();
  await h2hTest();
  await bountyTest();
  await clanTest();
  await gchatTest();
  await dmBlockTest();
  await blockedJoinTest();
  await reportMuteTest();
  await fairPlayTest();
  await callTest();
  await tournamentTest();
  await jsdomTests(ranked.winner);
  console.log(failures === 0 ? '\nPHASE3: ALL PASS' : '\nPHASE3: ' + failures + ' FAILURE(S)');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('PHASE3 ERROR:', e); process.exit(1); });
