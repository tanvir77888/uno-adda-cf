/*
 * Wallet security regression (wallet-security-1, security audit 2026-11-25).
 *
 * Plain `node test-wallet-security.js` — NO wrangler, NO server, NO network.
 * The test stages a COPY of the repo (src/accounts.js, src/shop-api.js,
 * src/push.js, public/app.js) into /tmp/wallet-security-test/, then
 * instantiates the REAL AccountsDO in-process against an in-memory
 * node:sqlite database and drives it through its real fetch() with
 * real Request objects.
 *
 * REPO VERSION: the wallet-security fix is COMMITTED in this tree, so
 * the test verifies the committed code directly — it does NOT apply
 * wallet-security-fix.diff. (Applying the diff to an already-patched
 * tree REVERSES it: patch detects the already-applied hunks and
 * unpatches the staged copies, so the test would then report the
 * unpatched behaviour — 18 failures — even though the tree is fixed.
 * The patch agent's delivery version proved the diff separately:
 * 23/23 on a pristine tree, 18 FAIL unpatched.)
 *
 * Coverage, one check per risk from the audit:
 *   RISK 1 — /api/wallet/adjust mint: client-posted credits rejected;
 *            debits still work; the pot settles server-side from the
 *            GameRoom's /internal/match-history report (net delta,
 *            idempotent per match key, floor at zero, forged internal
 *            calls from a public hostname rejected).
 *   RISK 2 — stale-snapshot lost update: concurrent debits / gifts can
 *            never overdraw (exactly one of two racing debits succeeds;
 *            two racing gifts leave the balance at exactly the single
 *            gift amount, never negative).
 *   RISK 3 — /api/stats/match inflation: forged won/coinsWon change
 *            nothing; the totals come only from the server-side report.
 * Exits non-zero if any check fails (all checks run, so the report is
 * per-risk, not fail-fast).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..');
const STAGE = '/tmp/wallet-security-test';

let failures = 0;
function check(risk, name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  [' + risk + '] ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}

// ------------------------------------------------------------ stage
// The fix is committed in the tree: stage a copy of the repo files
// (never the live tree) and test them as-is. No diff is applied here.
fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(path.join(STAGE, 'src'), { recursive: true });
fs.mkdirSync(path.join(STAGE, 'public'), { recursive: true });
for (const f of ['src/accounts.js', 'src/shop-api.js', 'src/push.js', 'public/app.js']) {
  fs.copyFileSync(path.join(REPO, f), path.join(STAGE, f));
}
fs.writeFileSync(path.join(STAGE, 'package.json'), JSON.stringify({ type: 'module' }));
console.log('PASS  [DELIVERY] staging the committed repo files (fix is in the tree)');

// ------------------------------------------------------------ in-memory DO SQL
// The Durable Objects SQL API is exec(sql, ...params) -> cursor with
// toArray() / lastRowId. node:sqlite speaks the same SQLite dialect;
// this adapter bridges the two (SELECT-ish statements via .all(),
// everything else via .run()).
const db = new DatabaseSync(':memory:');
function runOnce(text, params) {
  const stmt = db.prepare(text);
  if (/^(SELECT|WITH|PRAGMA|VALUES|EXPLAIN)\b/i.test(text.trim())) {
    return { toArray: () => stmt.all(...params) };
  }
  const info = stmt.run(...params);
  return {
    toArray: () => [],
    changes: info.changes,
    lastRowId: info.lastInsertRowid,
    lastInsertRowid: info.lastInsertRowid,
  };
}
const sql = {
  exec(text, ...params) {
    try {
      return runOnce(text, params);
    } catch (e) {
      // The DO API allows multi-statement exec; node:sqlite does not.
      // Split on semicolon-newline (this codebase's SQL literals never
      // contain ";\n"). Only used for parameter-less DDL.
      if (params.length === 0 && /multiple statements/i.test(e.message)) {
        const parts = text.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
        let last = null;
        for (const p of parts) last = runOnce(p.endsWith(';') ? p : p + ';', []);
        return last;
      }
      throw e;
    }
  },
};

// ------------------------------------------------------------ DO instance
const boardStub = {
  get: () => ({
    fetch: async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }),
  }),
  idFromName: (n) => n,
};
const ctx = {
  storage: { sql },
  blockConcurrencyWhile: (fn) => fn(),
  waitUntil: () => {},
};
const env = { ADMIN_PHONE: '01761427351', BOARD: boardStub, ACCOUNTS: boardStub };

function sha256Hex(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function seedAccount(phone, playerId, coins, name) {
  sql.exec(
    'INSERT INTO accounts (phone, player_id, pass_hash, salt, name, coins, matches, wins, coins_won, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?)',
    phone, playerId, 'x', 'y', name, coins, Date.now()
  );
}
function sessionFor(phone) {
  const tok = crypto.randomBytes(32).toString('hex');
  sql.exec('INSERT INTO sessions (token_hash, phone, created_at) VALUES (?, ?, ?)', sha256Hex(tok), phone, Date.now());
  return tok;
}
function row(phone) { return sql.exec('SELECT * FROM accounts WHERE phone = ?', phone).toArray()[0]; }
function counter(phone, key) {
  const r = sql.exec('SELECT value FROM counters WHERE phone = ? AND key = ?', phone, key).toArray()[0];
  return r ? r.value : 0;
}
const API = 'https://uno-adda.tanvir778.workers.dev';
const INTERNAL = 'https://accounts.internal';

async function main() {
  const { AccountsDO } = await import(pathToFileURL(path.join(STAGE, 'src/accounts.js')).href);
  const accts = new AccountsDO(ctx, env);
  await new Promise((r) => setImmediate(r)); // let the schema callback finish

  async function call(method, url, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = new Request(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const res = await accts.fetch(req);
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    return { status: res.status, body: data };
  }
  const historyBody = (o) => ({
    phone: o.phone, mode: o.mode || 'quick', won: !!o.won,
    coinsDelta: o.coinsDelta || 0, opponents: o.opponents || [],
    drawCards: 0, opponentPhones: o.opponentPhones || [], bountyBonus: 0,
    roomCode: o.roomCode || 'TEST01', rank: o.rank || null,
    winnerPhone: o.winnerPhone || null, xp: o.xp || 0,
    xpMatchKey: o.key, left: false,
  });

  // ------------------------------------------------------------ seed world
  seedAccount('01000000001', 1001, 150000000, 'Alice');
  seedAccount('01000000002', 1002, 50000, 'Bob');
  seedAccount('01000000003', 1003, 1500000, 'Carol');
  seedAccount('01000000004', 1004, 5000, 'Dave');
  const tokA = sessionFor('01000000001');
  const tokB = sessionFor('01000000002');
  const tokC = sessionFor('01000000003');
  const tokD = sessionFor('01000000004');
  sql.exec("INSERT INTO friend_links (phone, other_phone, state, created_at) VALUES ('01000000001', '01000000002', 'friends', ?)", Date.now());
  sql.exec("INSERT INTO friend_links (phone, other_phone, state, created_at) VALUES ('01000000002', '01000000001', 'friends', ?)", Date.now());
  sql.exec("INSERT INTO friend_links (phone, other_phone, state, created_at) VALUES ('01000000003', '01000000002', 'friends', ?)", Date.now());
  sql.exec("INSERT INTO friend_links (phone, other_phone, state, created_at) VALUES ('01000000002', '01000000003', 'friends', ?)", Date.now());
  check('SETUP', 'seeded accounts A=150M B=50k C=1.5M D=5k + friend links',
    row('01000000001').coins === 150000000 && row('01000000002').coins === 50000);

  // ------------------------------------------------------------ RISK 1: mint
  let r = await call('POST', API + '/api/wallet/adjust', { amount: 2000000000 }, tokA);
  check('RISK 1', 'wallet/adjust credit +2B rejected', r.status === 400 && row('01000000001').coins === 150000000,
    'status ' + r.status + ', coins ' + row('01000000001').coins);
  r = await call('POST', API + '/api/wallet/adjust', { amount: 1 }, tokA);
  check('RISK 1', 'wallet/adjust credit +1 rejected', r.status === 400 && row('01000000001').coins === 150000000,
    'status ' + r.status);
  r = await call('POST', API + '/api/wallet/adjust', { amount: 0 }, tokA);
  check('RISK 1', 'wallet/adjust amount 0 rejected', r.status === 400 && row('01000000001').coins === 150000000,
    'status ' + r.status);
  r = await call('POST', API + '/api/wallet/adjust', { amount: -1000000 }, tokA);
  check('RISK 1', 'wallet/adjust debit -1M still works', r.status === 200 && r.body.coins === 149000000 && row('01000000001').coins === 149000000,
    'status ' + r.status + ', coins ' + (r.body && r.body.coins));
  r = await call('POST', API + '/api/wallet/adjust', { amount: -200000000 }, tokA);
  check('RISK 1', 'wallet/adjust debit beyond balance rejected', r.status === 400 && row('01000000001').coins === 149000000,
    'status ' + r.status);
  r = await call('POST', API + '/api/wallet/adjust', { amount: -5000 }, tokD);
  check('RISK 1', 'wallet/adjust debit of the exact balance works (coins -> 0)', r.status === 200 && row('01000000004').coins === 0,
    'status ' + r.status + ', coins ' + row('01000000004').coins);
  r = await call('POST', API + '/api/wallet/adjust', { amount: -1 }, tokD);
  check('RISK 1', 'wallet/adjust debit from a zero balance rejected', r.status === 400 && row('01000000004').coins === 0,
    'status ' + r.status);

  // Server-side pot settlement from the room's authoritative report.
  r = await call('POST', INTERNAL + '/internal/match-history',
    historyBody({ phone: '01000000001', won: true, coinsDelta: 2000000, opponents: ['Bob'], opponentPhones: ['01000000002'], winnerPhone: '01000000001', xp: 50, key: 'TEST01|m1|r1', rank: 1 }), null);
  check('RISK 1', 'server settles a 2M net win (balance +2M, counters +1/+1/+2M)', r.status === 200
    && row('01000000001').coins === 151000000 && row('01000000001').matches === 1
    && row('01000000001').wins === 1 && row('01000000001').coins_won === 2000000,
    'status ' + r.status + ', coins ' + row('01000000001').coins + ', matches ' + row('01000000001').matches);
  r = await call('POST', INTERNAL + '/internal/match-history',
    historyBody({ phone: '01000000001', won: true, coinsDelta: 2000000, opponents: ['Bob'], opponentPhones: ['01000000002'], winnerPhone: '01000000001', xp: 50, key: 'TEST01|m1|r1', rank: 1 }), null);
  check('RISK 1', 'duplicate match-history report is a no-op (idempotent per key)', r.status === 200 && r.body.duplicate === true
    && row('01000000001').coins === 151000000 && row('01000000001').matches === 1 && row('01000000001').wins === 1,
    'duplicate=' + (r.body && r.body.duplicate) + ', coins ' + row('01000000001').coins);
  r = await call('POST', INTERNAL + '/internal/match-history',
    historyBody({ phone: '01000000001', won: false, coinsDelta: -1000000, opponents: ['Bob'], opponentPhones: ['01000000002'], winnerPhone: '01000000002', xp: 10, key: 'TEST01|m1|r2', rank: 2 }), null);
  check('RISK 1', 'server settles a 1M net loss (balance -1M, matches +1, wins unchanged)', r.status === 200
    && row('01000000001').coins === 150000000 && row('01000000001').matches === 2
    && row('01000000001').wins === 1 && row('01000000001').coins_won === 2000000,
    'status ' + r.status + ', coins ' + row('01000000001').coins);
  sql.exec('UPDATE accounts SET coins = 500000 WHERE phone = ?', '01000000002');
  r = await call('POST', INTERNAL + '/internal/match-history',
    historyBody({ phone: '01000000002', won: false, coinsDelta: -2000000, opponents: ['Alice'], opponentPhones: ['01000000001'], winnerPhone: '01000000001', xp: 10, key: 'TEST02|m1|r1', rank: 2 }), null);
  check('RISK 1', 'settlement floors at zero (500k balance, -2M delta -> 0, never negative)', r.status === 200 && row('01000000002').coins === 0,
    'status ' + r.status + ', coins ' + row('01000000002').coins);
  check('RISK 1', 'shortfall is counted and flagged for admin review',
    counter('01000000002', 'settlement_shortfall') === 1500000
    && sql.exec("SELECT * FROM fair_flags WHERE phone = ? AND kind = 'settlement_shortfall'", '01000000002').toArray().length === 1,
    'shortfall counter ' + counter('01000000002', 'settlement_shortfall'));
  r = await call('POST', API + '/internal/match-history',
    historyBody({ phone: '01000000001', won: true, coinsDelta: 5000000, opponents: ['Bob'], opponentPhones: ['01000000002'], winnerPhone: '01000000001', xp: 50, key: 'FORGED|m1|r1', rank: 1 }), tokA);
  check('RISK 1', 'forged internal call from a public hostname is rejected (403)', r.status === 403 && row('01000000001').coins === 150000000,
    'status ' + r.status);
  const patchedApp = fs.readFileSync(path.join(STAGE, 'public/app.js'), 'utf8');
  check('RISK 1', 'client no longer calls /api/wallet/adjust anywhere', !patchedApp.includes('/api/wallet/adjust'));
  check('RISK 1', 'client no longer tracks deductedFor', !patchedApp.includes('deductedFor'));
  check('RISK 1', 'client still refreshes stats after a match (apiStatsMatch kept)', patchedApp.includes('apiStatsMatch') && patchedApp.includes('settleQuick'));

  // ------------------------------------------------------------ RISK 2: races
  // Plain Promise.all does NOT reproduce the race in-process: Node's
  // microtask scheduling serializes the two fetch() invocations, so the
  // second accountFor snapshot usually lands after the first write and
  // the stale-snapshot bug never fires (verified: the naive version of
  // this check PASSED on unpatched code). So the race is orchestrated
  // explicitly: both requests are parked at readBody() with their
  // fetch-start snapshots already taken, then released one at a time.
  // That is exactly the interleaving the stale snapshot enables — the
  // second request decides on a balance read from BEFORE the first
  // request's write.
  function parkedCall(method, url, body, token) {
    let controller;
    const stream = new ReadableStream({ start(c) { controller = c; } });
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = new Request(url, { method, headers, body: stream, duplex: 'half' });
    const promise = accts.fetch(req).then(async (res) => {
      let data = null;
      try { data = await res.json(); } catch { /* empty */ }
      return { status: res.status, body: data };
    });
    return {
      promise,
      release() {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        controller.close();
      },
    };
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dA = parkedCall('POST', API + '/api/wallet/adjust', { amount: -1200000 }, tokC);
  const dB = parkedCall('POST', API + '/api/wallet/adjust', { amount: -1200000 }, tokC);
  await sleep(50); // both parked at readBody(), snapshots taken (1.5M each)
  dA.release();
  const d1 = await dA.promise;
  dB.release();
  const d2 = await dB.promise;
  const dStatuses = [d1.status, d2.status].sort().join(',');
  check('RISK 2', 'two racing -1.2M debits on a 1.5M balance: exactly one succeeds', dStatuses === '200,400' && row('01000000003').coins === 300000,
    'statuses ' + dStatuses + ', coins ' + row('01000000003').coins);
  sql.exec('UPDATE accounts SET coins = 100000 WHERE phone = ?', '01000000003');
  const bBefore = row('01000000002').coins;
  const cBefore = row('01000000003').coins;
  const gA = parkedCall('POST', API + '/api/gift-coins', { playerId: 1002, amount: 80000 }, tokC);
  const gB = parkedCall('POST', API + '/api/gift-coins', { playerId: 1002, amount: 80000 }, tokC);
  await sleep(50); // both parked at readBody(), snapshots taken (100k each)
  gA.release();
  const g1 = await gA.promise;
  gB.release();
  const g2 = await gB.promise;
  const gOk = [g1, g2].filter((x) => x.status === 200 && x.body && x.body.ok).length;
  const gBad = [g1, g2].filter((x) => x.status === 400).length;
  const transfers = sql.exec(
    'SELECT COUNT(*) AS n FROM transfers WHERE from_phone = ? AND to_phone = ? AND amount = 80000',
    '01000000003', '01000000002'
  ).toArray()[0].n;
  check('RISK 2', 'two racing 80k gifts on a 100k balance: exactly one succeeds, balance 20k (never negative)', gOk === 1 && gBad === 1
    && row('01000000003').coins === 20000 && row('01000000002').coins === bBefore + 80000 && transfers === 1,
    'ok=' + gOk + ' bad=' + gBad + ', C coins ' + row('01000000003').coins + ' (was ' + cBefore + '), B coins ' + row('01000000002').coins + ' (was ' + bBefore + '), transfers ' + transfers);

  // ------------------------------------------------------------ RISK 3: stats
  const before = row('01000000001');
  r = await call('POST', API + '/api/stats/match', { won: true, coinsWon: 999999999 }, tokA);
  const afterForged = row('01000000001');
  check('RISK 3', 'forged stats/match (won + 999,999,999 coins) changes nothing', r.status === 200
    && afterForged.matches === before.matches && afterForged.wins === before.wins
    && afterForged.coins_won === before.coins_won && afterForged.coins === before.coins,
    'matches ' + afterForged.matches + ' (was ' + before.matches + '), coinsWon ' + afterForged.coins_won);
  r = await call('POST', API + '/api/stats/match', {}, tokA);
  check('RISK 3', 'stats/match returns the server-recorded totals + fresh balance', r.status === 200
    && r.body.matches === 2 && r.body.wins === 1 && r.body.coinsWon === 2000000 && r.body.coins === 150000000,
    'body ' + JSON.stringify(r.body));
  r = await call('POST', INTERNAL + '/internal/match-history',
    historyBody({ phone: '01000000001', won: true, coinsDelta: 500000, opponents: ['Bob'], opponentPhones: ['01000000002'], winnerPhone: '01000000001', xp: 50, key: 'TEST03|m1|r1', rank: 1 }), null);
  const afterWin = await call('POST', API + '/api/stats/match', {}, tokA);
  check('RISK 3', 'a server-recorded win flows through stats/match (3 matches, 2 wins, 2.5M net)', afterWin.status === 200
    && afterWin.body.matches === 3 && afterWin.body.wins === 2 && afterWin.body.coinsWon === 2500000 && afterWin.body.coins === 150500000,
    'body ' + JSON.stringify(afterWin.body));

  console.log(failures === 0
    ? '\nALL CHECKS PASSED'
    : '\n' + failures + ' CHECK(S) FAILED');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.log('FAIL  [HARNESS] ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
