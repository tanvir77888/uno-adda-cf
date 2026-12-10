// REGRESSION — H1 gift/rescue NULL-trap (found by the v5.22 full-suite run,
// final3): the security-fixes.diff H1/H1b conditional UPDATEs guarded with
// `last_gift != today` / `last_rescue != today`. Fresh accounts have
// last_gift/last_rescue = NULL (schema: TEXT, no DEFAULT; signup never sets
// them), and in SQLite NULL != 'today' is NULL, not TRUE — so the UPDATE
// matched ZERO rows and EVERY first-time daily gift failed with 409
// {"error":"already"} (and every first rescue with "not eligible").
// The fix: `(last_gift IS NULL OR last_gift != ?)` /
// `(last_rescue IS NULL OR last_rescue != ?)` — at-most-once is preserved
// because the first UPDATE sets the flag to today, so any second claim
// (concurrent or later) fails the guard.
//
// Runs the REAL src/accounts.js from the repo against an in-memory SQLite
// DB (same shim style as test-security-fixes-verify.js). Plain node,
// no wrangler, no server.

import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { AccountsDO } from '../src/accounts.js';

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
const todayDhaka = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());
const yesterdayDhaka = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(Date.now() - 86400000));

let passes = 0;
let failures = 0;
function check(label, cond, extra) {
  if (cond) { passes++; console.log('  PASS -', label); }
  else { failures++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

let seq = 0;
function mkAccount(coins, lastGift, lastRescue) {
  seq += 1;
  const phone = '019900000' + String(seq).padStart(2, '0');
  db.prepare(`INSERT INTO accounts (phone, player_id, pass_hash, salt, name, coins,
    matches, wins, coins_won, created_at, last_gift, last_rescue)
    VALUES (?, ?, 'x', '00', ?, ?, 0, 0, 0, ?, ?, ?)`
  ).run(phone, 9000 + seq, 'NullTest' + seq, coins, Date.now(), lastGift ?? null, lastRescue ?? null);
  const tok = 't-' + phone + '-' + Math.random().toString(36).slice(2);
  db.prepare('INSERT INTO sessions (token_hash, phone, created_at) VALUES (?, ?, ?)')
    .run(sha(tok), phone, Date.now());
  return { phone, tok };
}
function row(phone) {
  return db.prepare('SELECT coins, last_gift, last_rescue FROM accounts WHERE phone = ?').get(phone);
}
function call(path, tok) {
  const req = new Request('http://x' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
    body: JSON.stringify({}),
  });
  return accounts.fetch(req).then(async (res) => ({ status: res.status, data: await res.json().catch(() => null) }));
}

const today = todayDhaka();

// 1. Fresh account (NULL last_gift): first gift MUST succeed.
const a = mkAccount(500, null, null);
let r = await call('/api/wallet/gift', a.tok);
check('fresh NULL account: gift succeeds (200)', r.status === 200, r);
check('fresh NULL account: +200,000 coins', r.status === 200 && r.data.coins === 200500, r.data);
check('fresh NULL account: last_gift set to today', row(a.phone).last_gift === today, row(a.phone));

// 2. Same-day second gift: 409, balance untouched.
r = await call('/api/wallet/gift', a.tok);
check('second gift same day: 409 already', r.status === 409 && r.data && r.data.error === 'already', r);
check('second gift: balance untouched', row(a.phone).coins === 200500, row(a.phone));

// 3. Rescue after gift (coins 200,500 < 500,000; NULL last_rescue): MUST succeed.
r = await call('/api/wallet/rescue', a.tok);
check('rescue after gift (NULL last_rescue): succeeds (200)', r.status === 200, r);
check('rescue: +1,000,000 coins', r.status === 200 && r.data.coins === 1200500, r.data);
check('rescue: last_rescue set to today', row(a.phone).last_rescue === today, row(a.phone));

// 4. Second rescue same day: 409, balance untouched.
r = await call('/api/wallet/rescue', a.tok);
check('second rescue same day: 409 not eligible', r.status === 409, r);
check('second rescue: balance untouched', row(a.phone).coins === 1200500, row(a.phone));

// 5. Non-NULL normal path still works: last_gift = yesterday -> gift succeeds.
const b = mkAccount(500, yesterdayDhaka(), null);
r = await call('/api/wallet/gift', b.tok);
check('last_gift=yesterday: gift succeeds (200)', r.status === 200, r);
check('last_gift=yesterday: +200,000 coins', r.status === 200 && r.data.coins === 200500, r.data);

// 6. At-most-once still holds: last_gift = today already -> 409.
const c = mkAccount(500, today, null);
r = await call('/api/wallet/gift', c.tok);
check('last_gift=today already: 409 already', r.status === 409, r);
check('last_gift=today already: balance untouched', row(c.phone).coins === 500, row(c.phone));

// 7. Concurrent double-claim on a fresh NULL account: exactly one wins.
const d = mkAccount(500, null, null);
const [r1, r2] = await Promise.all([call('/api/wallet/gift', d.tok), call('/api/wallet/gift', d.tok)]);
const statuses = [r1.status, r2.status].sort();
check('concurrent double gift on NULL: exactly one 200 + one 409', statuses[0] === 200 && statuses[1] === 409, [r1, r2]);
check('concurrent double gift: balance +200,000 exactly once', row(d.phone).coins === 200500, row(d.phone));

// 8. Rescue without today's gift: still not eligible (last_gift = today required).
const e = mkAccount(400000, null, null);
r = await call('/api/wallet/rescue', e.tok);
check('rescue with no gift today: 409 not eligible', r.status === 409, r);
check('rescue with no gift today: balance untouched', row(e.phone).coins === 400000, row(e.phone));

console.log(`\nnull-gift-regression: ${passes} PASS, ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
