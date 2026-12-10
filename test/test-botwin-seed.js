/*
 * Bot-win SEED issue — FIXED behavior test (Option B, owner FINAL
 * 2026-11-26; rides FX v5.25).
 *
 * Plain `node test-botwin-seed.js` — NO wrangler, NO server, NO network.
 * Drives the REAL LeaderboardDO class from ../src/leaderboard.js
 * over an in-memory SQLite DB (same sql-shim pattern as test-backfill.js),
 * plus a second in-memory DB holding the real weekly_stats DDL from
 * ../src/accounts.js — the two DOs are separate Durable
 * Objects with separate storage, so the test keeps them separate too.
 *
 * This file USED to pin the buggy behavior as evidence for the owner's
 * decision (it passed while the bug was present). The assertions were
 * FLIPPED when Option B was implemented: the suite now asserts the
 * FIXED numbers. A green run means the fix holds; a red run means the
 * fix regressed (or the code changed — re-derive the numbers below).
 *
 * THE FIX (Option B, botwin-seed-fix-design.md): at BOTH seed paths
 * the bot portion of the weekly seed is subtracted from the bot
 * counters, so a bot win is counted exactly once:
 *   - server-result seed: bot_wins -= max(0, seedWins − won),
 *     bot_coins -= max(0, seedCoins − coins) — the bot portion only,
 *     never the whole seed (last week's bot wins must survive).
 *   - read-time seed: bot_wins -= seedWins, bot_coins -= seedCoins
 *     (no "this match" win is known on a read, so the whole seed is
 *     the bot portion there).
 * NOTE ON THE SPLIT: under Option B the seed still initializes the
 * server counters to the FULL weekly total, so after 3 bot wins + 1
 * human win the split reads server 4 / bot 0 — the TOTAL (4) is the
 * corrected number. The design doc's flip shorthand "(server 1, bot
 * 3)" describes the ideal split (what Option A would produce), NOT
 * what Option B's formula yields; the doc's own cross-week example
 * confirms it (bot 10 − 1 = 9, total 11). Do NOT "fix" the split to
 * 1/3 — that would contradict the approved formula.
 *
 * THE ISSUE (pre-existing, flagged by the botwin patch agent 5ccb4bc1,
 * OUT OF SCOPE, needs a separate owner decision):
 *   1. weekly_stats is upserted UNCONDITIONALLY in the match-history
 *      path (src/accounts.js:5666-5670). The upsert takes NO mode
 *      argument — a classic bot win (mode 'bots') increments
 *      weekly_stats.wins exactly like a human win does.
 *   2. The first HUMAN server-result for a player seeds the board's
 *      server counters from the CURRENT week's weekly totals, read back
 *      AFTER the upsert (src/accounts.js:5684-5695: seedWins = wk.wins,
 *      seedCoins = wk.coins — already including this match, and every
 *      bot win this week).
 *   3. The seed (src/leaderboard.js:340-355) sets
 *      server_wins = max(existing, seedWins) — and only subtracts the
 *      seed back out of the bot counters `if (row.legacy)`. A row built
 *      by bot deltas is NOT legacy (legacy = 0), so bot_wins is left
 *      untouched: the same bot wins now sit in BOTH server_wins and
 *      bot_wins, and the board total (server + bot, entryShape
 *      leaderboard.js:207) counts them TWICE.
 *   4. The read-time seed (src/leaderboard.js:219-286,
 *      seedUnseededFromWeekly, run on every board GET) does the SAME
 *      thing with the SAME legacy-only rebalance — so the double-count
 *      can land on a board READ before the player ever plays a human
 *      match.
 *   5. It never self-heals: once seeded, later server-results take the
 *      delta path (server_wins += won), so the +N overcount is
 *      permanent for the rest of the week (and the seeded flag is never
 *      cleared).
 *
 * HEADLINE NUMBERS (scenario 1, N = 3 bot wins then 1 human win):
 *   actual wins ............ 4  (3 bot + 1 human)
 *   server_wins ............ 4  (seed initializes the server counters)
 *   bot_wins ............... 0  (seed's bot portion, 3, subtracted)
 *   board total wins ....... 4  (overcount 0)
 *   A second human win takes the board to 5 for 5 actual wins —
 *   the overcount stays 0.
 *
 * CONTROLS (scenario 3) prove the harness is not vacuous:
 *   (a) human-only player: seed is exact (1 win -> total 1).
 *   (b) legacy row: the legacy branch subtracts the FULL seed from
 *       bot_wins, so a legacy row lands correct (total 4) — unchanged
 *       by the fix.
 *
 * COINS NOTE (not asserted): this fixture posts coinsDelta 0 for bot
 * wins (the stake-round botDelta shape, coins: 0). If a classic bot
 * match posts a nonzero coinsDelta, seedCoins carries those bot coins
 * into server_coins the same way and the coins total double-counts
 * too. Worth one check when the owner decides on the fix.
 *
 * RELATION TO THE BOTWIN PATCH: the double-count fix (Option B,
 * 'identity' in settleFriendStake) stops the client botDelta on staked
 * friend wins. This seed issue is INDEPENDENT and pre-existing: it
 * bites any player whose classic bot wins (mode 'bots') land in
 * weekly_stats before their first human match of the week.
 *
 * This copy lives in test/ (imports are '../src/...'); the
 * uno-adda-build copy keeps the '../uno-adda-cf/src/...' imports and
 * tests the main tree instead. Keep the two copies' assertions in sync.
 * Exits 0 when the code matches the FIXED numbers; exits 1 if anything
 * differs (i.e. the fix regressed or the code changed).
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { LeaderboardDO } from '../src/leaderboard.js';

const failures = [];
let passCount = 0;
function check(name, cond, extra) {
  if (cond) {
    passCount++;
    console.log('PASS  ' + name + (extra ? ' — ' + extra : ''));
  } else {
    failures.push(name);
    console.log('FAIL  ' + name + (extra ? ' — ' + extra : ''));
  }
}

// ---------------------------------------------------------------- constants
const WEEK = '2026-11-23'; // fixture Dhaka-week Monday (any fixed string works)
const N = 3; // bot wins before the first human match

// ---------------------------------------------------------------- DO sql shim
// Mirrors the Cloudflare DO storage.sql surface used by LeaderboardDO:
// exec(sql, ...params) returns { toArray() } for reads.
function makeSqlShim(db) {
  return {
    exec(sql, ...params) {
      const t = String(sql).trim().toUpperCase();
      if (/^(SELECT|PRAGMA|WITH)\b/.test(t)) {
        return { toArray: () => db.prepare(String(sql)).all(...params) };
      }
      if (params.length) db.prepare(String(sql)).run(...params);
      else db.exec(String(sql));
      return { toArray: () => [] };
    },
  };
}

async function makeBoard(env = {}) {
  const db = new DatabaseSync(':memory:');
  const shim = makeSqlShim(db);
  let initPromise = null;
  const ctx = {
    storage: { sql: shim },
    blockConcurrencyWhile: (fn) => { initPromise = fn(); return initPromise; },
  };
  const board = new LeaderboardDO(ctx, env);
  await initPromise; // real entries DDL + fix-2 migration have run
  return { board, db };
}

function makeWeeklyDb() {
  const db = new DatabaseSync(':memory:');
  // Real weekly_stats DDL (src/accounts.js:705-712).
  db.exec(
    `CREATE TABLE IF NOT EXISTS weekly_stats (
       phone TEXT NOT NULL,
       week TEXT NOT NULL,
       wins INTEGER NOT NULL DEFAULT 0,
       coins INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (phone, week)
     )`
  );
  return db;
}

// ---------------------------------------------------------------- the server, mirrored
// recordMatch() is the EXACT unconditional upsert from the match-history
// path (src/accounts.js:5666-5670). It takes NO mode argument: a bot win
// and a human win feed weekly_stats identically. That is the source.
function recordMatch(weeklyDb, phone, won, coinsDelta) {
  weeklyDb.prepare(
    `INSERT INTO weekly_stats (phone, week, wins, coins) VALUES (?, ?, ?, ?)
     ON CONFLICT(phone, week) DO UPDATE SET wins = wins + excluded.wins, coins = coins + excluded.coins`
  ).run(phone, WEEK, won ? 1 : 0, coinsDelta);
}

function readWeekly(weeklyDb, phone) {
  const row = weeklyDb.prepare(
    'SELECT wins, coins FROM weekly_stats WHERE phone = ? AND week = ?'
  ).get(phone, WEEK);
  return row ? { wins: row.wins, coins: row.coins } : { wins: 0, coins: 0 };
}

// First-human-match server-result, as the AccountsDO posts it
// (src/accounts.js:5684-5695): seedWins/seedCoins are the CURRENT week's
// weekly totals read back AFTER the upsert above — already including
// this match AND every bot win this week.
async function postServerResult(board, weeklyDb, phone, playerId, name, won, coins) {
  const wk = readWeekly(weeklyDb, phone);
  const res = await board.fetch(new Request('https://board.internal/internal/server-result', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      playerId, name, won, coins,
      seedWins: wk.wins, seedCoins: wk.coins,
    }),
  }));
  const data = await res.json();
  check('server-result POST accepted', data.ok === true, JSON.stringify(data));
  return wk;
}

async function postBotWin(board, playerId, name, gameId) {
  const res = await board.fetch(new Request('https://board.internal/api/leaderboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      playerId, name, botDelta: { wins: 1, coins: 0 }, gameId,
    }),
  }));
  const data = await res.json();
  check('botDelta POST accepted (' + gameId + ')', data.ok === true, JSON.stringify(data));
}

function rowSnapshot(board, playerId) {
  const r = board.rowByPlayerId(playerId);
  return {
    serverWins: r.server_wins, botWins: r.bot_wins,
    serverCoins: r.server_coins, botCoins: r.bot_coins,
    seeded: r.seeded, legacy: r.legacy,
    wins: r.wins, coins: r.coins, // legacy columns, kept in sync by syncTotals
  };
}

// Direct row insert (backfill-test style) — used for the legacy control:
// a pre-Fix-2 row whose mixed totals the migration attributed to bot.
function seedBoardRow(board, { name, playerId, serverWins, botWins, serverCoins, botCoins, seeded, legacy }) {
  board.sql().exec(
    `INSERT INTO entries (name, avatar, wins, coins, updated, player_id,
       server_wins, server_coins, bot_wins, bot_coins, seeded, legacy)
     VALUES (?, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
    name, Date.now(), playerId, serverWins, serverCoins, botWins, botCoins, seeded, legacy
  );
  const row = board.rowByPlayerId(playerId);
  board.syncTotals(row);
  return board.rowByPlayerId(playerId);
}

// ---------------------------------------------------------------- scenario 1
// HEADLINE: N = 3 bot wins, then the first human win (server-result seed).
console.log('--- scenario 1: ' + N + ' bot wins, then the first human win');
{
  const { board } = await makeBoard(); // env {}: no ACCOUNTS binding
  const weeklyDb = makeWeeklyDb();
  const phone = '01900007001';
  const playerId = 7001;
  const name = 'SeedTest';

  // 3 classic bot wins: botDelta on the board + the unconditional
  // weekly_stats upsert (coinsDelta 0 in this fixture — see COINS NOTE).
  for (let i = 1; i <= N; i++) {
    recordMatch(weeklyDb, phone, 1, 0);
    await postBotWin(board, playerId, name, 'SEED-BOT-' + i);
  }
  let snap = rowSnapshot(board, playerId);
  let wk = readWeekly(weeklyDb, phone);
  check('after ' + N + ' bot wins: bot_wins = ' + N, snap.botWins === N, 'bot_wins=' + snap.botWins);
  check('after ' + N + ' bot wins: server_wins = 0', snap.serverWins === 0);
  check('after ' + N + ' bot wins: row is NOT legacy (legacy = 0)', snap.legacy === 0);
  check('after ' + N + ' bot wins: row is unseeded (seeded = 0)', snap.seeded === 0);
  check('after ' + N + ' bot wins: board total is ' + N + ' (correct so far)',
    board.entryShape(board.rowByPlayerId(playerId)).wins === N);
  check('after ' + N + ' bot wins: weekly_stats already holds them (wins = ' + N + ')',
    wk.wins === N, 'weekly wins=' + wk.wins);

  // First HUMAN win: weekly upsert first (wins 3 -> 4, coins 0 -> 100,000),
  // then the server-result carries seedWins = 4 (weekly total, bot wins in).
  recordMatch(weeklyDb, phone, 1, 100000);
  wk = readWeekly(weeklyDb, phone);
  check('human win recorded: weekly wins = 4 (3 bot + 1 human)', wk.wins === N + 1, 'weekly wins=' + wk.wins);
  const seed = await postServerResult(board, weeklyDb, phone, playerId, name, 1, 100000);
  check('server-result seed carried the bot wins (seedWins = 4)', seed.wins === N + 1, 'seedWins=' + seed.wins);

  snap = rowSnapshot(board, playerId);
  const total = board.entryShape(board.rowByPlayerId(playerId));
  check('FIXED: server_wins = 4 — the seed initializes the server counters',
    snap.serverWins === N + 1, 'server_wins=' + snap.serverWins);
  check('FIXED: bot_wins = 0 — the seed\'s bot portion (3) was subtracted',
    snap.botWins === 0, 'bot_wins=' + snap.botWins);
  check('FIXED: board total wins = 4 for 4 actual wins',
    total.wins === N + 1, 'board wins=' + total.wins);
  check('FIXED: overcount is 0',
    total.wins - (N + 1) === 0, 'overcount=' + (total.wins - (N + 1)));
  check('FIXED: legacy wins column also reads 4 (admin list sees it too)',
    snap.wins === N + 1, 'wins=' + snap.wins);
  check('row is now seeded (seeded = 1)', snap.seeded === 1);
  check('coins side stays clean in this fixture (bot coinsDelta was 0)',
    total.coinsWon === 100000 && snap.serverCoins === 100000 && snap.botCoins === 0,
    'coins=' + total.coinsWon);

  // Second human win: seeded already, so the delta path runs
  // (server_wins += won) — the overcount does NOT come back.
  recordMatch(weeklyDb, phone, 1, 50000);
  await postServerResult(board, weeklyDb, phone, playerId, name, 1, 50000);
  snap = rowSnapshot(board, playerId);
  const total2 = board.entryShape(board.rowByPlayerId(playerId));
  check('FIXED: after a 2nd human win, board = 5 for 5 actual wins',
    total2.wins === 5, 'board wins=' + total2.wins);
  check('FIXED: overcount stays 0 after the 2nd human win (server 5 + bot 0)',
    snap.serverWins === 5 && snap.botWins === 0 && total2.wins - 5 === 0,
    'server=' + snap.serverWins + ' bot=' + snap.botWins);
}

// ---------------------------------------------------------------- scenario 2
// READ-TIME SEED: the same double-count lands on a board READ, before
// the player ever plays a human match (seedUnseededFromWeekly, :219-286).
console.log('--- scenario 2: read-time seed (no human match yet)');
{
  const weeklyPlayers = [{ playerId: 7002, name: 'SeedRead', wins: N, coins: 0 }];
  const fakeAccounts = {
    idFromName: () => 'accounts',
    get: () => ({
      fetch: async () => new Response(
        JSON.stringify({ week: WEEK, players: weeklyPlayers }),
        { headers: { 'Content-Type': 'application/json' } }
      ),
    }),
  };
  const { board } = await makeBoard({ ACCOUNTS: fakeAccounts });
  const weeklyDb = makeWeeklyDb();
  const phone = '01900007002';
  const playerId = 7002;
  const name = 'SeedRead';

  for (let i = 1; i <= N; i++) {
    recordMatch(weeklyDb, phone, 1, 0);
    await postBotWin(board, playerId, name, 'SEED-READ-BOT-' + i);
  }
  check('before any read: board total is 3 (bot wins only)',
    board.entryShape(board.rowByPlayerId(playerId)).wins === N);

  // A board read triggers seedUnseededFromWeekly: weekly wins = 3 seeds
  // server_wins = 3 while bot_wins stays 3 (not legacy).
  const listRes = await board.fetch(new Request('https://board.internal/internal/list', { method: 'GET' }));
  const list = await listRes.json();
  check('board read succeeds', Array.isArray(list.entries), JSON.stringify(list).slice(0, 80));
  let snap = rowSnapshot(board, playerId);
  check('FIXED: read-time seed set server_wins = 3 from weekly',
    snap.serverWins === N, 'server_wins=' + snap.serverWins);
  check('FIXED: read-time seed subtracted the seed from bot_wins (3 -> 0)',
    snap.botWins === 0, 'bot_wins=' + snap.botWins);
  check('FIXED: board shows 3 wins for 3 actual wins — before any human match',
    board.entryShape(board.rowByPlayerId(playerId)).wins === N,
    'board wins=' + board.entryShape(board.rowByPlayerId(playerId)).wins);
  check('row is now seeded by the read (seeded = 1)', snap.seeded === 1);

  // The first human win afterwards takes the delta path on top of the
  // corrected seed: total 4 for 4 actual.
  recordMatch(weeklyDb, phone, 1, 100000);
  await postServerResult(board, weeklyDb, phone, playerId, name, 1, 100000);
  snap = rowSnapshot(board, playerId);
  check('FIXED: after the 1st human win, board = 4 for 4 actual wins',
    board.entryShape(board.rowByPlayerId(playerId)).wins === N + 1,
    'server=' + snap.serverWins + ' bot=' + snap.botWins);
}

// ---------------------------------------------------------------- scenario 3
// CONTROLS — (a) human-only: the seed is exact. (b) legacy row: the
// `if (row.legacy)` rebalance subtracts the seed from bot_wins, so the
// legacy row lands correct. The bug is precisely the missing rebalance
// for non-legacy (bot-delta) rows.
console.log('--- scenario 3: controls');
{
  // (a) Human-only player — no bot wins first.
  const { board } = await makeBoard();
  const weeklyDb = makeWeeklyDb();
  recordMatch(weeklyDb, '01900007003', 1, 100000);
  await postServerResult(board, weeklyDb, '01900007003', 7003, 'HumanOnly', 1, 100000);
  let snap = rowSnapshot(board, 7003);
  check('control (a): human-only win seeds exactly (server 1, bot 0, total 1)',
    snap.serverWins === 1 && snap.botWins === 0 &&
    board.entryShape(board.rowByPlayerId(7003)).wins === 1,
    'server=' + snap.serverWins + ' bot=' + snap.botWins);

  // (b) Legacy row: pre-Fix-2 mixed totals attributed to bot by the
  // migration (bot_wins = 3, legacy = 1), weekly wins = 4 (3 bot + 1 human).
  const b2 = (await makeBoard()).board;
  const weeklyDb2 = makeWeeklyDb();
  seedBoardRow(b2, {
    name: 'LegacyRow', playerId: 7004,
    serverWins: 0, botWins: N, serverCoins: 0, botCoins: 0, seeded: 0, legacy: 1,
  });
  for (let i = 0; i < N; i++) recordMatch(weeklyDb2, '01900007004', 1, 0); // the 3 bot wins
  recordMatch(weeklyDb2, '01900007004', 1, 100000); // the human win
  await postServerResult(b2, weeklyDb2, '01900007004', 7004, 'LegacyRow', 1, 100000);
  snap = rowSnapshot(b2, 7004);
  check('control (b): legacy row rebalances — bot_wins 3 -> 0 (seed subtracted)',
    snap.botWins === 0, 'bot_wins=' + snap.botWins);
  check('control (b): legacy row lands correct (server 4, total 4)',
    snap.serverWins === N + 1 &&
    b2.entryShape(b2.rowByPlayerId(7004)).wins === N + 1,
    'server=' + snap.serverWins + ' total=' + b2.entryShape(b2.rowByPlayerId(7004)).wins);
}

// ---------------------------------------------------------------- mechanism pins
// Static pins: the test's premise is in the code at these exact places.
// If the code changes, these fail first and the behavioral numbers above
// must be re-derived — do not silently keep asserting them.
console.log('--- mechanism pins (source text)');
{
  const lb = readFileSync(new URL('../src/leaderboard.js', import.meta.url), 'utf8');
  const ac = readFileSync(new URL('../src/accounts.js', import.meta.url), 'utf8');
  // The read-time seed must carry NO legacy gate: the bot-portion
  // rebalance runs for every row there (the whole seed is the bot
  // portion on a read). The server-result path keeps ONE legacy branch
  // (full-seed subtraction) with the bot-portion else-branch beside it.
  const rtStart = lb.indexOf('async seedUnseededFromWeekly()');
  const rtEnd = lb.indexOf('boardList(limit)', rtStart);
  const rtBody = rtStart === -1 || rtEnd === -1 ? '' : lb.slice(rtStart, rtEnd);
  // Strip // comments first: the fix's own comment mentions the old
  // `if (row.legacy)` guard by name, and the pin must test the CODE.
  const rtCode = rtBody.replace(/\/\/.*$/gm, '');
  check('pin: both seed paths subtract the bot portion — server-result uses (seedWins − won), read-time has no legacy gate',
    lb.includes('seedWins - won') && lb.includes('seedCoins - coins') && !/if \(row\.legacy\)/.test(rtCode),
    'read-time legacy gate present: ' + /if \(row\.legacy\)/.test(rtCode));
  check('pin: server-result seed initializes server_wins from seedWins',
    lb.includes('Math.max(row.server_wins || 0, seedWins)'));
  check('pin: read-time seed initializes server_wins from weekly wins',
    lb.includes('Math.max(row.server_wins || 0, seedWins), Math.max(row.server_coins || 0, seedCoins)'));
  const upsertIdx = ac.indexOf('INSERT INTO weekly_stats (phone, week, wins, coins) VALUES');
  const upsertBlock = upsertIdx === -1 ? '' : ac.slice(upsertIdx, ac.indexOf(');', upsertIdx));
  check('pin: weekly_stats upsert takes no mode argument (bot + human feed it alike)',
    upsertIdx !== -1 && !/mode/i.test(upsertBlock), upsertBlock.replace(/\s+/g, ' ').slice(0, 120));
}

// ---------------------------------------------------------------- verdict
console.log('\n============================================================');
console.log('BOT-WIN SEED — FIXED (Option B; N = ' + N + ' bot wins, then 1 human win)');
console.log('  actual wins ......... 4  (3 bot + 1 human)');
console.log('  server_wins ......... 4  (seed initializes the server counters)');
console.log('  bot_wins ............ 0  (seed\'s bot portion, 3, subtracted)');
console.log('  board total ......... 4  (overcount 0)');
console.log('  after a 2nd human win: board 5 for 5 actual — overcount stays 0');
console.log('  read-time seed alone: board 3 for 3 actual — before any human match');
console.log('  controls: human-only exact (1); legacy row rebalanced exact (4)');
console.log('============================================================');
if (failures.length) {
  console.log(`\nseed-fix: ${passCount} passed, ${failures.length} FAILED:`);
  for (const f of failures) console.log('  - ' + f);
  console.log('A failure here means the fix regressed — re-derive the numbers before trusting this file.');
  process.exit(1);
}
console.log(`\nseed-fix: ALL ${passCount} checks passed — the Option B fix holds.`);
process.exit(0);
