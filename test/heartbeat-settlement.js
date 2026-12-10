// UNO Adda — WS heartbeat + stake-settlement audit test (v5.26.3, P2).
//
// Plain `node test/heartbeat-settlement.js` — NO wrangler, NO server.
// Instantiates the REAL src/accounts.js, src/leaderboard.js and
// src/room.js against in-memory SQLite DBs (same shim style as
// test/wallet-security-verify.js) plus static checks on public/app.js.
//
// What it proves:
//   A. SETTLEMENT AUDIT — pots settle server-side, nothing
//      client-reported can move wallet coins:
//        A1 a forged /internal/match-history from a PUBLIC hostname is
//           rejected (403) and moves nothing;
//        A2 the legitimate DO-to-DO report (hostname *.internal) settles
//           the authoritative net delta exactly once per xpMatchKey;
//        A3 a replayed/duplicate settlement (same key, even with a huge
//           forged coinsDelta) is idempotent — no second credit;
//        A4 a loss bigger than the balance floors at zero, counts the
//           shortfall and writes a fair_flags row (never a negative
//           balance, never a credit from a loss);
//        A5 a report with NO xpMatchKey settles NO coins (history only);
//        A6 /api/stats/match with forged won/coinsWon changes nothing;
//        A7 /api/wallet/adjust with a positive amount is rejected.
//   B. BOARD LEGACY HOLE (found by this audit, fixed in
//      src/leaderboard.js) — one forged legacy cumulative POST used to
//      set bot_coins ≈ 2B in a single call:
//        B1 a forged {wins:50000, coinsWon:2B} post now adds at most
//           1 win / 20M coins (the botDelta per-post caps);
//        B2 replaying the same cumulative total adds nothing;
//        B3 escalating forged totals are bounded by the shared Dhaka
//           daily caps (60 wins / 100M coins), shared with botDelta;
//        B4 posting the victim's name with a DIFFERENT playerId moves
//           nothing (closes the rotate-playerId daily-cap dodge);
//        B5 a name-only post (no playerId) moves no counters;
//        B6 the legitimate botDelta path still works, idempotently.
//   C. WS HEARTBEAT:
//        C1 GameRoom.webSocketMessage answers {type:'ping'} with exactly
//           one {type:'pong'} frame and touches NO room state and NO
//           storage (no persist/alarm re-arm per probe);
//        C2 static: the client pings every 25s, handles 'pong', closes
//           the socket after two missed pongs, and the heartbeat code
//           contains no toast and no reconnect of its own;
//        C3 stamps: APP 5.26.3 / CLIENT_BUILD big-update-1 / SW v46.
//
// Exit code: 0 when every check passes, 1 otherwise. Failures are
// collected (not fail-fast) so one run prints the full list.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountsDO } from '../src/accounts.js';
import { LeaderboardDO } from '../src/leaderboard.js';
import { GameRoom } from '../src/room.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(__dirname, '..');

let failures = 0;
let passes = 0;
function check(label, cond, extra) {
  if (cond) { passes++; console.log('  PASS -', label); }
  else { failures++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

// ------------------------------------------------------------------ shims
function makeDb() {
  const db = new DatabaseSync(':memory:');
  const shim = {
    exec(sql, ...params) {
      const t = String(sql).trim().toUpperCase();
      if (/^(SELECT|PRAGMA|WITH)\b/.test(t)) {
        return { toArray: () => db.prepare(String(sql)).all(...params) };
      }
      if (params.length) {
        const info = db.prepare(String(sql)).run(...params);
        return { toArray: () => [], lastRowId: info.lastInsertRowid };
      }
      db.exec(String(sql));
      return { toArray: () => [] };
    },
  };
  return { db, shim };
}
function makeCtx(shim, storageExtra = {}) {
  let initPromise = null;
  return {
    ctx: {
      storage: { sql: shim, get: async () => undefined, put: async () => {}, delete: async () => {}, ...storageExtra },
      blockConcurrencyWhile(fn) { initPromise = (async () => { await fn(); })(); return initPromise; },
      waitUntil(p) { p.catch(() => {}); },
      getWebSockets: () => [],
    },
    get initPromise() { return initPromise; },
  };
}

// ------------------------------------------------------------------ A: accounts
const { db: adb, shim: ashim } = makeDb();
const actx = makeCtx(ashim);
const accounts = new AccountsDO(actx.ctx, {});
await actx.initPromise;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
function mkAccount(phone, playerId, name, coins) {
  adb.prepare(`INSERT INTO accounts (phone, player_id, pass_hash, salt, name, coins, matches, wins, coins_won, created_at)
    VALUES (?, ?, 'x', '00', ?, ?, 0, 0, 0, ?)`).run(phone, playerId, name, coins, Date.now());
  adb.prepare('INSERT INTO sessions (token_hash, phone, created_at) VALUES (?, ?, ?)')
    .run(sha('tok-' + phone), phone, Date.now());
}
function abalance(phone) { return adb.prepare('SELECT coins FROM accounts WHERE phone = ?').get(phone).coins; }
function astats(phone) {
  const r = adb.prepare('SELECT matches, wins, coins_won FROM accounts WHERE phone = ?').get(phone);
  return { matches: r.matches, wins: r.wins, coinsWon: r.coins_won };
}
function acall(url, body, phone) {
  const headers = { 'Content-Type': 'application/json' };
  if (phone) headers.Authorization = 'Bearer tok-' + phone;
  const req = new Request(url, { method: 'POST', headers, body: JSON.stringify(body) });
  return accounts.fetch(req).then(async (res) => ({ status: res.status, data: await res.json().catch(() => null) }));
}

mkAccount('01811111111', 9001, 'Alice', 1000000);
mkAccount('01822222222', 9002, 'Bob', 1000000);

console.log('--- A: settlement audit (wallet coins are server-side only)');
// A1: forged /internal/match-history from a public hostname.
{
  const before = abalance('01811111111');
  const r = await acall('http://x/internal/match-history',
    { phone: '01811111111', mode: 'quick', won: true, coinsDelta: 2000000000, xpMatchKey: 'FORGED|m1|r1', xp: 0 });
  check('A1 forged match-history (public host) is rejected (403)', r.status === 403, r);
  check('A1 balance unchanged after forged report', abalance('01811111111') === before, abalance('01811111111'));
}
// A2: legitimate DO-to-DO report settles the authoritative net delta once.
{
  const r = await acall('https://accounts.internal/internal/match-history',
    { phone: '01811111111', mode: 'quick', won: true, coinsDelta: 500000, opponents: ['Bob'], xpMatchKey: 'ROOM1|m1|r1', xp: 100 });
  check('A2 legit DO-to-DO report accepted', r.status === 200 && r.data && r.data.ok === true, r);
  check('A2 balance +500,000 (authoritative net delta)', abalance('01811111111') === 1500000, abalance('01811111111'));
  check('A2 profile counters bumped once (matches 1, wins 1)', JSON.stringify(astats('01811111111')) === JSON.stringify({ matches: 1, wins: 1, coinsWon: 500000 }), astats('01811111111'));
  const claim = adb.prepare('SELECT coins_delta FROM wallet_settlements WHERE phone = ? AND match_key = ?').get('01811111111', 'ROOM1|m1|r1');
  check('A2 claim row records the applied delta', claim && claim.coins_delta === 500000, claim);
}
// A3: replayed/duplicate settlement — same key, huge forged delta — is idempotent.
{
  const r = await acall('https://accounts.internal/internal/match-history',
    { phone: '01811111111', mode: 'quick', won: true, coinsDelta: 2000000000, opponents: ['Bob'], xpMatchKey: 'ROOM1|m1|r1', xp: 100 });
  check('A3 replayed settlement reports duplicate', r.status === 200 && r.data && r.data.duplicate === true, r);
  check('A3 balance unchanged after replay (+2B forged delta ignored)', abalance('01811111111') === 1500000, abalance('01811111111'));
  check('A3 profile counters unchanged after replay', JSON.stringify(astats('01811111111')) === JSON.stringify({ matches: 1, wins: 1, coinsWon: 500000 }), astats('01811111111'));
}
// A4: loss bigger than the balance floors at zero + shortfall flag (never negative, never a credit).
{
  const r = await acall('https://accounts.internal/internal/match-history',
    { phone: '01811111111', mode: 'quick', won: false, coinsDelta: -2000000, opponents: ['Bob'], xpMatchKey: 'ROOM1|m1|r2', xp: 0 });
  check('A4 oversized loss report accepted', r.status === 200 && r.data && r.data.ok === true, r);
  check('A4 balance floored at zero (never negative)', abalance('01811111111') === 0, abalance('01811111111'));
  const short = adb.prepare("SELECT value FROM counters WHERE phone = ? AND key = 'settlement_shortfall'").get('01811111111');
  check('A4 shortfall counter counts the uncovered 500,000', short && short.value === 500000, short);
  const flag = adb.prepare("SELECT kind FROM fair_flags WHERE phone = ? AND kind = 'settlement_shortfall'").get('01811111111');
  check('A4 fair_flags row written for the shortfall', !!flag, flag);
  const claim = adb.prepare('SELECT coins_delta FROM wallet_settlements WHERE phone = ? AND match_key = ?').get('01811111111', 'ROOM1|m1|r2');
  check('A4 claim row records the APPLIED delta (-1,500,000), not the asked -2,000,000', claim && claim.coins_delta === -1500000, claim);
}
// A5: a report with NO xpMatchKey settles NO coins (history only).
{
  const before = abalance('01822222222');
  const r = await acall('https://accounts.internal/internal/match-history',
    { phone: '01822222222', mode: 'quick', won: true, coinsDelta: 2000000000, opponents: ['Alice'], xp: 0 });
  check('A5 keyless report accepted (history path)', r.status === 200 && r.data && r.data.ok === true, r);
  check('A5 keyless report settles NO coins', abalance('01822222222') === before, abalance('01822222222'));
  const claim = adb.prepare('SELECT COUNT(*) AS n FROM wallet_settlements WHERE phone = ?').get('01822222222');
  check('A5 keyless report writes NO settlement claim', claim && claim.n === 0, claim);
}
// A6: forged /api/stats/match changes nothing.
{
  const beforeStats = astats('01822222222');
  const beforeBal = abalance('01822222222');
  const r = await acall('http://x/api/stats/match', { won: true, coinsWon: 2000000000 }, '01822222222');
  check('A6 forged stats/match returns authoritative totals (200)', r.status === 200, r);
  check('A6 matches/wins/coins_won unchanged after forged stats', JSON.stringify(astats('01822222222')) === JSON.stringify(beforeStats), astats('01822222222'));
  check('A6 balance unchanged after forged stats', abalance('01822222222') === beforeBal, abalance('01822222222'));
}
// A7: positive /api/wallet/adjust is rejected (debits only).
{
  const before = abalance('01822222222');
  const r = await acall('http://x/api/wallet/adjust', { amount: 2000000000 }, '01822222222');
  check('A7 positive wallet/adjust is rejected (4xx)', r.status >= 400, r);
  check('A7 balance unchanged after +2B mint attempt', abalance('01822222222') === before, abalance('01822222222'));
}

// ------------------------------------------------------------------ B: board legacy hole
const { db: bdb, shim: bshim } = makeDb();
const bctx = makeCtx(bshim);
const board = new LeaderboardDO(bctx.ctx, {});
await bctx.initPromise;

function bpost(body) {
  const req = new Request('http://x/api/leaderboard', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return board.fetch(req).then(async (res) => ({ status: res.status, data: await res.json().catch(() => null) }));
}
function browById(pid) {
  return bdb.prepare('SELECT bot_wins AS botWins, bot_coins AS botCoins, server_wins AS serverWins, server_coins AS serverCoins FROM entries WHERE player_id = ?').get(pid) || null;
}
function browByName(name) {
  return bdb.prepare('SELECT bot_wins AS botWins, bot_coins AS botCoins FROM entries WHERE name = ?').get(name) || null;
}

console.log('--- B: board legacy cumulative POST (hole found + fixed)');
// B1: one forged post with 2B coins now adds at most the per-post caps.
{
  const r = await bpost({ playerId: 9101, name: 'Mallory', wins: 50000, coinsWon: 2000000000 });
  check('B1 forged legacy post accepted (identity path, no error)', r.status === 200, r);
  const row = browById(9101);
  check('B1 forged +2B coins adds at most 20,000,000 bot coins', row && row.botCoins === 20000000, row);
  check('B1 forged 50,000 wins adds at most 1 bot win', row && row.botWins === 1, row);
}
// B2: replaying the same cumulative total adds nothing.
{
  await bpost({ playerId: 9101, name: 'Mallory', wins: 50000, coinsWon: 2000000000 });
  const row = browById(9101);
  check('B2 replay of the same cumulative total adds nothing', row && row.botWins === 1 && row.botCoins === 20000000, row);
}
// B3: escalating forged totals are bounded by the shared daily caps.
{
  for (let i = 2; i <= 70; i++) {
    await bpost({ playerId: 9101, name: 'Mallory', wins: i, coinsWon: i * 20000000 });
  }
  const row = browById(9101);
  check('B3 escalating forgeries stop at the 60-win daily cap', row && row.botWins === 60, row);
  check('B3 escalating forgeries stop at the 100M-coin daily cap', row && row.botCoins === 100000000, row);
}
// B4: victim name + different playerId moves nothing.
{
  await bpost({ playerId: 9201, name: 'Victim', wins: 1, coinsWon: 0 });
  const before = browById(9201);
  await bpost({ playerId: 9999, name: 'Victim', wins: 50000, coinsWon: 2000000000 });
  const after = browById(9201);
  check('B4 victim row untouched by a mismatched-playerId post', before && after && after.botWins === before.botWins && after.botCoins === before.botCoins, { before, after });
}
// B5: name-only post moves no counters.
{
  const r = await bpost({ name: 'Ghost', wins: 100, coinsWon: 100000000 });
  check('B5 name-only post accepted (identity path)', r.status === 200, r);
  const row = browByName('Ghost');
  check('B5 name-only post records the row with ZERO bot counters', row && row.botWins === 0 && row.botCoins === 0, row);
}
// B6: the legitimate botDelta path still works, idempotently.
{
  const r1 = await bpost({ playerId: 9301, name: 'Honest', botDelta: { wins: 1, coins: 0 }, gameId: 'g1' });
  check('B6 legit botDelta accepted', r1.status === 200, r1);
  const after1 = browById(9301);
  check('B6 legit botDelta adds exactly 1 bot win', after1 && after1.botWins === 1 && after1.botCoins === 0, after1);
  const r2 = await bpost({ playerId: 9301, name: 'Honest', botDelta: { wins: 1, coins: 0 }, gameId: 'g1' });
  check('B6 replayed botDelta reports duplicate', r2.status === 200 && r2.data && r2.data.duplicate === true, r2);
  const after2 = browById(9301);
  check('B6 replayed botDelta adds nothing', after2 && after2.botWins === 1, after2);
}

// ------------------------------------------------------------------ C: heartbeat
console.log('--- C: WS heartbeat');
{
  let putCalls = 0;
  let deleteCalls = 0;
  const { shim: rshim } = makeDb();
  const rctx = makeCtx(rshim, {
    put: async () => { putCalls++; },
    delete: async () => { deleteCalls++; },
    setAlarm: async () => {},
    deleteAlarm: async () => {},
  });
  const room = new GameRoom(rctx.ctx, {});
  await rctx.initPromise;
  const sent = [];
  const fakeWs = { send(s) { sent.push(String(s)); } };
  await room.webSocketMessage(fakeWs, JSON.stringify({ type: 'ping' }));
  check('C1 ping is answered with exactly one {type:"pong"}', sent.length === 1 && JSON.parse(sent[0]).type === 'pong', sent);
  check('C1 ping touches no room state (room stays null)', room.room === null);
  check('C1 ping triggers no storage persist', putCalls === 0 && deleteCalls === 0, { putCalls, deleteCalls });
  await room.webSocketMessage(fakeWs, JSON.stringify({ type: 'ping', note: 'again' }));
  check('C1 a second ping gets a second pong (no dedupe, no state)', sent.length === 2 && JSON.parse(sent[1]).type === 'pong', sent);
}

{
  const appJs = fs.readFileSync(path.join(repo, 'public', 'app.js'), 'utf8');
  const roomJs = fs.readFileSync(path.join(repo, 'src', 'room.js'), 'utf8');
  const swJs = fs.readFileSync(path.join(repo, 'public', 'sw.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(repo, 'public', 'index.html'), 'utf8');
  check('C2 client pings every 25s (WS_HEARTBEAT_MS = 25000)', appJs.includes('const WS_HEARTBEAT_MS = 25000'));
  check('C2 client sends {type:\'ping\'}', appJs.includes("JSON.stringify({ type: 'ping' })"));
  check('C2 client handles the pong reply', appJs.includes("msg.type === 'pong'"));
  check('C2 client closes the socket after two missed pongs (no own retry)', appJs.includes('WS_HEARTBEAT_MISS_LIMIT = 2') && appJs.includes('socket.close()'));
  const hbStart = appJs.indexOf('function startWsHeartbeat');
  const hbEnd = appJs.indexOf('function connect(', hbStart);
  const hbBody = hbStart >= 0 ? appJs.slice(hbStart, hbEnd) : '';
  const hbCode = hbBody.replace(/\/\/[^\n]*/g, ''); // comments may name the reconnect path; only code counts
  check('C2 heartbeat code toasts nothing', hbCode && !hbCode.includes('toast('), hbBody.slice(0, 200));
  check('C2 heartbeat code runs no reconnect of its own', hbCode && !hbCode.includes('connect(') && !hbCode.includes('tryRestore') && !hbCode.includes('setTimeout('), hbBody.slice(0, 200));
  check('C2 heartbeat timer is per-socket (stale timer never closes the new socket)', hbBody.includes('ws !== socket'));
  check('C2 heartbeat stops on close and on socket replace', appJs.includes('stopWsHeartbeat(); // the socket is dead') && appJs.includes('stopWsHeartbeat(); // the old socket'));
  const pingIdx = roomJs.indexOf("msg.type === 'ping'");
  const handleIdx = roomJs.indexOf('await this.handle(ws, msg)');
  check('C2 server answers ping BEFORE any game handling', pingIdx > 0 && handleIdx > 0 && pingIdx < handleIdx);
  check('C2 server replies {type:\'pong\'}', roomJs.includes("JSON.stringify({ type: 'pong' })"));
  check('C3 APP_VERSION is 5.26.13', appJs.includes("const APP_VERSION = '5.26.13'"));
  check('C3 CLIENT_BUILD is sheru-house-1', appJs.includes("const CLIENT_BUILD = 'sheru-house-1'"));
  check('C3 service-worker cache is uno-adda-v56', swJs.includes("const CACHE = 'uno-adda-v56'"));
  check('C3 index.html build meta is sheru-house-1', indexHtml.includes('<meta name="uno-build" content="sheru-house-1">'));
}

console.log(`heartbeat-settlement: ${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
