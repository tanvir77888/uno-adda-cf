// UNO Adda — wallet-security verification test (security audit 2026-11-25).
//
// Plain `node test-wallet-security-verify.js` — NO wrangler, NO server.
// Instantiates the REAL src/accounts.js AccountsDO against an in-memory
// SQLite DB (same shim style as test/shop.js) and drives the four
// wallet handlers through the real fetch() gate with real Bearer tokens.
//
// FIX CONTRACT — what the security patch must make true (audit RISK 1/2/3/6):
//   RISK 1  /api/wallet/adjust must NEVER credit coins on a client-supplied
//           positive amount. Two accepted designs (coordinator's pick):
//             (A) negative-only: positive amounts are rejected outright;
//                 debits (negative amounts within balance) still work.
//             (B) server-issued one-time match keys: a credit is accepted
//                 ONLY with a valid, unused server-issued key; an unkeyed
//                 or replayed/forged key is rejected.
//           This test asserts the DESIGN-INDEPENDENT invariant: an UNKEYED
//           client-supplied positive amount must never credit coins.
//   RISK 2  Concurrent adjusts / stats must not lose updates: the
//           handler must re-read the balance AFTER readBody and apply a
//           RELATIVE conditional update (coins = coins + ? WHERE
//           coins + ? >= 0, reject when no row changes).
//           Precision on the failure mode, verified by this test:
//           /api/wallet/adjust writes ABSOLUTELY (coins = snapshot +
//           amount) and its guard uses the SAME snapshot, so one write
//           can never itself go negative — the hole is the LOST UPDATE:
//           a held credit overwrites a completed debit (coins minted
//           from nothing: +50k held over -30k lands 150k instead of
//           120k), and a held debit overwrites a completed debit (the
//           second 100k stake is accepted with 200 yet never charged —
//           a free stake / double-spend of the same balance). A truly
//           negative balance IS reachable through /api/gift-coins,
//           whose debit is RELATIVE (coins = coins - ?) behind the same
//           stale guard — the gift section proves -100,000.
//   RISK 3  /api/stats/match must not take client-reported won/coinsWon
//           on trust: a call without a matching server-issued match key
//           must be rejected and change NOTHING (matches/wins/coins_won).
//   RISK 6  /api/gift-coins must not overdraw or exceed the daily cap
//           under concurrency: two simultaneous gifts that together
//           exceed the balance (or the 500,000/day cap) must leave the
//           balance >= 0 and total sent today <= cap.
//
// KEYED PATH — if the patch implements design (B), wire the key issuer
// here and the keyed section runs; leave null to SKIP it:
//   Set KEY_ISSUER to an async (accounts, phone, { won, coinsWon }) =>
//   extra body fields (e.g. { matchKey: '...' }) that a LEGITIMATE
//   keyed call must carry. The test then asserts: a keyed call applies
//   exactly once, a replayed key is rejected, a forged key is rejected.
//   The test also probes a few likely AccountsDO method names
//   (issueMatchKey / createMatchKey / newMatchKey) automatically.
//   If neither is available, the keyed section SKIPs with instructions
//   instead of failing — the unkeyed-rejection checks above are the
//   hard gates and run either way.
//
// EXPECTED RED STATE (current tree, 2026-11-25 — holes still open):
//   - unkeyed +5,000 and +2,000,000,000 both credit (RISK 1 open)
//   - interleaved adjusts lose an update: +50k held over -30k lands
//     150,000 instead of 120,000 (30k minted); two -100k stakes on a
//     100k balance are BOTH accepted 200, the second never charged
//   - unkeyed stats/match inflates wins/coins_won with no proof of a match
//   - interleaved stats/match calls lose increments (matches 1 not 2)
//   - two concurrent 200k gifts on a 300k balance both succeed -> -100,000
//   - the 400k x2 gift-cap check already passes in red state (fresh
//     sentToday read) — it is a fixed-state guard, not a red detector.
//   NOTE on the gift cap: the cap check reads sentToday FRESH from the
//   transfers table (not the stale snapshot), and there is no await
//   between that SELECT and the INSERT — so under single-isolate
//   scheduling the cap already holds even in the red state. The test
//   asserts the cap invariant anyway (it must hold in the fixed state
//   too); the BALANCE check is the real RISK 6 hole because it uses the
//   stale `acct` snapshot taken before readBody().
//
// Exit code: 0 when every non-skipped check passes, 1 otherwise.
// Failures are collected (not fail-fast) so one run prints the full
// red-state list for the coordinator.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountsDO } from '../src/accounts.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(__dirname, '..');

// ------------------------------------------------------------------ harness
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
let initPromise = null;
const ctx = {
  storage: { sql: shim },
  blockConcurrencyWhile(fn) { initPromise = (async () => { await fn(); })(); return initPromise; },
  waitUntil(p) { p.catch(() => {}); },
};
const accounts = new AccountsDO(ctx, {});
await initPromise;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

let failures = 0;
let passes = 0;
let skips = 0;
function check(label, cond, extra) {
  if (cond) { passes++; console.log('  PASS -', label); }
  else { failures++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}
function skip(label, why) { skips++; console.log('  SKIP -', label, '-', why); }

// ------------------------------------------------------------------ helpers
function mkAccount(phone, playerId, name, coins) {
  db.prepare(`INSERT INTO accounts (phone, player_id, pass_hash, salt, name, coins, matches, wins, coins_won, created_at)
    VALUES (?, ?, 'x', '00', ?, ?, 0, 0, 0, ?)`).run(phone, playerId, name, coins, Date.now());
  db.prepare('INSERT INTO sessions (token_hash, phone, created_at) VALUES (?, ?, ?)')
    .run(sha('tok-' + phone), phone, Date.now());
}
function mkFriends(a, b) {
  for (const [x, y] of [[a, b], [b, a]]) {
    db.prepare(`INSERT OR REPLACE INTO friend_links (phone, other_phone, state, created_at) VALUES (?, ?, 'friends', ?)`)
      .run(x, y, Date.now());
  }
}
function balance(phone) { return db.prepare('SELECT coins FROM accounts WHERE phone = ?').get(phone).coins; }
function stats(phone) {
  const r = db.prepare('SELECT matches, wins, coins_won FROM accounts WHERE phone = ?').get(phone);
  return { matches: r.matches, wins: r.wins, coinsWon: r.coins_won };
}
function sentToday(phone) {
  const dayStart = Date.now() - (Date.now() % 86400000) - 6 * 3600 * 1000; // approx Dhaka day start; only used for relative comparison
  const row = db.prepare('SELECT COALESCE(SUM(amount),0) AS s FROM transfers WHERE from_phone = ? AND created_at >= ?')
    .get(phone, dayStart);
  return row ? row.s : 0;
}
function call(path, phone, body) {
  const req = new Request('http://x' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-' + phone },
    body: JSON.stringify(body),
  });
  return accounts.fetch(req).then(async (res) => ({ status: res.status, data: await res.json().catch(() => null) }));
}
// A request whose body only resolves when release() is called. The
// handler snapshots `acct` in accountFor() BEFORE readBody(), so holding
// here reproduces the exact production interleaving: call 1 snapshots,
// call 2 runs to completion, call 1 resumes on the stale snapshot.
// `reached` resolves the moment the handler first asks for the body —
// await it BEFORE starting call 2, or the snapshot order is at the
// mercy of crypto.subtle scheduling and the test flakes.
function deferredCall(path, phone, body) {
  let release;
  let reachedResolve;
  const gate = new Promise((r) => { release = r; });
  const reached = new Promise((r) => { reachedResolve = r; });
  let signalled = false;
  const req = {
    url: 'http://x' + path,
    method: 'POST',
    headers: { get: (h) => (String(h).toLowerCase() === 'authorization' ? 'Bearer tok-' + phone : null) },
    json: async () => { if (!signalled) { signalled = true; reachedResolve(); } await gate; return body; },
  };
  return { promise: accounts.fetch(req).then(async (res) => ({ status: res.status, data: await res.json().catch(() => null) })), release, reached };
}

// ------------------------------------------------------------------ seed
// Alice 9001 / Bob 9002: RISK 1 + stats probes. Carol/Dave/Eve/Frank/
// Grace/Heidi: one fresh account per concurrency scenario so no test
// can pollute another's numbers.
mkAccount('01811111111', 9001, 'Alice', 1000000);
mkAccount('01822222222', 9002, 'Bob', 1000000);
mkAccount('01833333333', 9003, 'Carol', 100000);
mkAccount('01844444444', 9004, 'Dave', 100000);
mkAccount('01855555555', 9005, 'Eve', 1000000);
mkAccount('01866666666', 9006, 'Frank', 300000);
mkAccount('01877777777', 9007, 'Grace', 1000000);
mkAccount('01888888888', 9008, 'Heidi', 1000000);
mkFriends('01866666666', '01877777777');
mkFriends('01888888888', '01877777777');

// Key-issuer hook (design B) — coordinator fills this in, see header.
const KEY_ISSUER = null; // async (accounts, phone, { won, coinsWon }) => ({ matchKey: '...' })
async function probeKeyIssuer() {
  if (KEY_ISSUER) return KEY_ISSUER;
  for (const name of ['issueMatchKey', 'createMatchKey', 'newMatchKey', 'issueSettlementKey']) {
    if (typeof accounts[name] === 'function') {
      console.log('  (key issuer found on AccountsDO: ' + name + ')');
      return async (accts, phone, info) => ({ matchKey: await accts[name](phone, info) });
    }
  }
  return null;
}

// ============================================================ RISK 1 — mint
console.log('--- RISK 1: /api/wallet/adjust must never mint on a client amount');
{
  const before = balance('01811111111');
  const r1 = await call('/api/wallet/adjust', '01811111111', { amount: 5000 });
  check('unkeyed positive adjust +5000 is rejected (4xx)', r1.status >= 400, r1);
  check('balance unchanged after rejected +5000', balance('01811111111') === before, balance('01811111111'));
  const r2 = await call('/api/wallet/adjust', '01811111111', { amount: 2000000000 });
  check('unkeyed positive adjust +2,000,000,000 is rejected (4xx)', r2.status >= 400, r2);
  check('balance unchanged after rejected +2B mint', balance('01811111111') === before, balance('01811111111'));
  // A second account cannot mint either (the hole is per-client, not per-account).
  const r3 = await call('/api/wallet/adjust', '01822222222', { amount: 1000000 });
  check('unkeyed positive adjust on a second account is rejected', r3.status >= 400, r3);
  check('second account balance unchanged', balance('01822222222') === 1000000, balance('01822222222'));
}

// Probe: are unkeyed debits still allowed? (Design A: yes. Design B may
// key debits too — then the debit-dependent sections below SKIP.)
let debitsUnkeyed = null;
{
  const before = balance('01811111111');
  const r = await call('/api/wallet/adjust', '01811111111', { amount: -1 });
  debitsUnkeyed = r.status === 200;
  if (debitsUnkeyed) {
    check('legitimate debit -1 still works (stake deduction path)', r.data && r.data.coins === before - 1, r.data);
  } else {
    skip('legitimate debit -1 (unkeyed)', 'rejected with ' + r.status + ' — debits appear keyed (design B); wire the key into the debit checks below');
    // Restore the probe coin so later sections start from a known balance.
    db.prepare('UPDATE accounts SET coins = ? WHERE phone = ?').run(before, '01811111111');
  }
}

// ============================================================ RISK 2 — adjust
console.log('--- RISK 2: concurrent /api/wallet/adjust — no lost update, no free stake');
if (!debitsUnkeyed) {
  skip('adjust lost-update interleaving', 'debits are keyed — re-run this section with keyed debit calls once KEY_ISSUER is wired');
  skip('adjust double-spend interleaving', 'debits are keyed — re-run this section with keyed debit calls once KEY_ISSUER is wired');
} else {
  { // Lost update / minted coins: +50k held, -30k completes, held call resumes.
    // Design A (server-side settlement, debits-only adjust): a client
    // credit is not a legitimate operation — the held +50k is REJECTED
    // (400) and the balance reflects only the -30k debit: 100,000 -
    // 30,000 = 70,000. No mint, no lost update. (Pre-patch this test
    // expected the +50k to apply for 120,000; under design A there are
    // no client credits at all, so the correct expectation is the
    // rejection + the debit-only balance.)
    const c1 = deferredCall('/api/wallet/adjust', '01833333333', { amount: 50000 });
    await c1.reached;
    const c2 = await call('/api/wallet/adjust', '01833333333', { amount: -30000 });
    check('second adjust (-30k) completes while first is held', c2.status === 200 && c2.data.coins === 70000, c2.data);
    c1.release();
    const r1 = await c1.promise;
    check('held adjust (+50k) is rejected (debits only)', r1.status >= 400, r1);
    check('no lost update: final balance is 70,000 (debit only, credit rejected)', balance('01833333333') === 70000, balance('01833333333'));
  }
  { // Double-spend / free stake: -100k held on a 100k balance, -100k completes -> 0.
    // Correct: the held call is REJECTED on re-read (funds already gone) —
    // two 100k stakes on a 100k balance must not both be accepted.
    // Red state: the held call returns 200 and overwrites with 0 — the
    // second 100k stake was accepted yet never charged (free stake).
    // (Final balance is 0 in both states; the detector is the status.)
    const d1 = deferredCall('/api/wallet/adjust', '01844444444', { amount: -100000 });
    await d1.reached;
    const d2 = await call('/api/wallet/adjust', '01844444444', { amount: -100000 });
    check('second adjust (-100k) completes while first is held', d2.status === 200 && d2.data.coins === 0, d2.data);
    d1.release();
    const r1 = await d1.promise;
    check('held adjust (-100k) is rejected once funds are gone', r1.status >= 400, r1);
    check('balance is 0 (exactly one 100k deduction charged)', balance('01844444444') === 0, balance('01844444444'));
  }
}

// ============================================================ RISK 3 — stats
console.log('--- RISK 3: /api/stats/match must not trust client-reported won/coinsWon');
{
  const before = stats('01811111111');
  const r = await call('/api/stats/match', '01811111111', { won: true, coinsWon: 2000000000 });
  // Design A: stats/match is READ-ONLY and returns 200 with the
  // authoritative totals — it does not reject the call, it ignores the
  // body. The security property is that nothing changes (next check),
  // not the status code. (A 4xx would also break the client's
  // post-match totals refresh, which expects res.data.)
  check('unkeyed stats/match {won:true, coinsWon:2B} returns 200 read-only (no inflation)', r.status === 200, r);
  const after = stats('01811111111');
  check('unkeyed stats/match changes NOTHING (matches/wins/coins_won)',
    after.matches === before.matches && after.wins === before.wins && after.coinsWon === before.coinsWon, { before, after });
  // Even a "modest" unkeyed call must not record a match: in the fixed
  // design stats are derived server-side from the settlement path.
  const r2 = await call('/api/stats/match', '01811111111', { won: false, coinsWon: 0 });
  check('unkeyed stats/match {won:false, coinsWon:0} also returns 200 read-only', r2.status === 200, r2);
  const after2 = stats('01811111111');
  check('unkeyed zero-call does not increment matches either', after2.matches === before.matches, { before, after2 });
}

// Keyed path (design B) — runs only when a key issuer is wired.
{
  const issuer = await probeKeyIssuer();
  if (!issuer) {
    skip('keyed stats/match applies exactly once', 'no KEY_ISSUER set and no issueMatchKey-style method on AccountsDO — coordinator: wire the patch\'s key issuance here');
    skip('replayed match key is rejected', 'no key issuer wired (see above)');
    skip('forged match key is rejected', 'no key issuer wired (see above)');
  } else {
    const fields = await issuer(accounts, '01811111111', { won: true, coinsWon: 500000 });
    const before = stats('01811111111');
    const r = await call('/api/stats/match', '01811111111', { won: true, coinsWon: 500000, ...fields });
    check('keyed stats/match applies (200)', r.status === 200, r);
    const after = stats('01811111111');
    check('keyed stats/match records exactly one win', after.matches === before.matches + 1 && after.wins === before.wins + 1, { before, after });
    const rReplay = await call('/api/stats/match', '01811111111', { won: true, coinsWon: 500000, ...fields });
    check('replayed match key is rejected', rReplay.status >= 400, rReplay);
    check('replay changes nothing', JSON.stringify(stats('01811111111')) === JSON.stringify(after), stats('01811111111'));
    const rForged = await call('/api/stats/match', '01811111111', { won: true, coinsWon: 500000, matchKey: 'forged-' + Date.now() });
    check('forged match key is rejected', rForged.status >= 400, rForged);
  }
}

// ================================================== RISK 2 — stats lost update
console.log('--- RISK 2 (stats): concurrent /api/stats/match — no lost increments');
{
  // In the fixed state unkeyed calls are rejected, so there is no
  // unkeyed path left to race. This section therefore runs only while
  // the endpoint still accepts unkeyed calls (red state) and proves
  // the lost update; once the patch lands, re-run it with KEY_ISSUER
  // keyed calls instead (see the keyed section above).
  // Design A: stats/match is read-only, so a 200 response is NOT
  // "accepting unkeyed calls" in the counting sense — the probe is
  // whether the call COUNTED anything. If it changed nothing, there
  // is no counting path left to race and this section is N/A.
  const probeBefore = stats('01855555555');
  const probe = await call('/api/stats/match', '01855555555', { won: false, coinsWon: 0 });
  const probeAfter = stats('01855555555');
  const unkeyedAccepted = probe.status === 200 &&
    (probeAfter.matches !== probeBefore.matches || probeAfter.wins !== probeBefore.wins || probeAfter.coinsWon !== probeBefore.coinsWon);
  // Undo the probe's increment so the scenario starts from zero.
  if (unkeyedAccepted) db.prepare('UPDATE accounts SET matches = 0, wins = 0, coins_won = 0 WHERE phone = ?').run('01855555555');
  if (!unkeyedAccepted) {
    skip('stats/match lost-update interleaving (unkeyed)', 'stats/match is read-only now — it counts nothing, so there is no counting path left to race (design A has no match keys to re-run with)');
  } else {
    const e1 = deferredCall('/api/stats/match', '01855555555', { won: true, coinsWon: 500 });
    await e1.reached;
    const e2 = await call('/api/stats/match', '01855555555', { won: true, coinsWon: 1000 });
    check('second stats/match completes while first is held', e2.status === 200 && e2.data.matches === 1, e2.data);
    e1.release();
    const r1 = await e1.promise;
    check('held stats/match still applies', r1.status === 200, r1);
    const s = stats('01855555555');
    check('no lost update: matches=2, wins=2, coins_won=1500', s.matches === 2 && s.wins === 2 && s.coinsWon === 1500, s);
  }
}

// ============================================================ RISK 6 — gifts
console.log('--- RISK 6: /api/gift-coins under concurrency — no overdraft, no cap breach');
{
  // Overdraft: Frank 300k, two simultaneous 200k gifts to Grace.
  // Correct: exactly one succeeds, balance stays 100k, sent = 200k.
  // Red state: both succeed, balance = -100,000.
  const f1 = deferredCall('/api/gift-coins', '01866666666', { playerId: 9007, amount: 200000 });
  await f1.reached;
  const f2 = await call('/api/gift-coins', '01866666666', { playerId: 9007, amount: 200000 });
  check('second gift (200k) completes while first is held', f2.status === 200, f2);
  f1.release();
  const r1 = await f1.promise;
  check('held gift (200k) is rejected once funds are gone', r1.status >= 400, r1);
  check('balance never goes negative (stays 100,000)', balance('01866666666') === 100000, balance('01866666666'));
  check('total sent today is 200,000 (one gift only)', sentToday('01866666666') === 200000, sentToday('01866666666'));
}
{
  // Cap: Heidi 1M, two simultaneous 400k gifts to Grace (cap 500k/day).
  // Correct: exactly one succeeds, sent = 400,000 <= 500,000.
  // (Red state: the fresh sentToday read already rejects the second
  // gift — see header — so this check may pass even before the fix;
  // it is a guard for the fixed state, not a red-state detector.)
  const h1 = deferredCall('/api/gift-coins', '01888888888', { playerId: 9007, amount: 400000 });
  await h1.reached;
  const h2 = await call('/api/gift-coins', '01888888888', { playerId: 9007, amount: 400000 });
  check('second gift (400k) completes while first is held', h2.status === 200, h2);
  h1.release();
  const r1 = await h1.promise;
  check('held gift (400k) is rejected by the daily cap', r1.status >= 400, r1);
  check('total sent today stays within the 500,000 cap', sentToday('01888888888') <= 500000, sentToday('01888888888'));
  check('balance is 600,000 (exactly one 400k gift)', balance('01888888888') === 600000, balance('01888888888'));
}
{
  // Sequential regression guards (must hold before AND after the fix).
  const before = balance('01822222222');
  mkFriends('01822222222', '01877777777');
  const over = await call('/api/gift-coins', '01822222222', { playerId: 9007, amount: before + 1 });
  check('sequential gift above balance is rejected', over.status >= 400, over);
  check('balance unchanged after rejected over-balance gift', balance('01822222222') === before, balance('01822222222'));
  const g1 = await call('/api/gift-coins', '01822222222', { playerId: 9007, amount: 400000 });
  check('sequential gift 400k succeeds', g1.status === 200, g1);
  const g2 = await call('/api/gift-coins', '01822222222', { playerId: 9007, amount: 200000 });
  check('sequential gift pushing the day over the 500k cap is rejected', g2.status >= 400, g2);
}

// ------------------------------------------------------------------ verdict
console.log(`\nwallet-security-verify: ${passes} PASS, ${failures} FAIL, ${skips} SKIP`);
if (failures) {
  console.log('RED STATE — the holes above are still open; apply the security patch, then re-run.');
  process.exit(1);
}
console.log('GREEN — wallet handlers hold under the audited attacks.');
process.exit(0);
