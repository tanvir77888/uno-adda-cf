'use strict';
/*
 * XP top-up grant (owner-decision-draft B / fix-plan Option C), v5.26.11.
 *
 * Plain `node test/xp25-topup-grant.js` — NO wrangler, NO server, NO network.
 * Modelled on the in-process harness in test/wallet-security.js: the REAL
 * AccountsDO runs against an in-memory node:sqlite database, with
 * ctx.blockConcurrencyWhile = (fn) => fn(). The migration itself runs in
 * the AccountsDO constructor (and is also callable directly as
 * runXp25TopupGrant() for the missing-player retry cases).
 *
 * What it proves (design doc §9, grant-implementation-design.md):
 *   T1  New-formula boundaries: levelForXp(63000) === 31,
 *       levelForXp(51200) === 29, one XP below each drops a level.
 *   T2  Old-formula proof of why order matters (inline old formula
 *       50*L*(L-1)): the granted XP would read 36 / 32 under the old
 *       table — the inflated state the same-deploy rule prevents.
 *   T3  Migration on seeded accounts (mid-band XP polo 48,000 /
 *       Mehedi 42,000, plus BOTH band ends in DB3/DB4): xp_total exactly
 *       63,000 / 51,200, xp_level 31 / 29, levelForXp 31 / 29,
 *       xpProgress into 0 / next 6,200 / 5,800, coins unchanged,
 *       pre-grant values recorded in meta `xp25_topup_v1:before`
 *       TOGETHER WITH the computed targetLevel/targetXp (31/63000,
 *       29/51200 for band XP).
 *   T4  Migration twice (direct re-call AND a fresh AccountsDO
 *       construction on the same DB): no change to xp_total, xp_level,
 *       coins; no new reward_claims rows; meta key still 'done';
 *       no xp_awards rows created by either run.
 *   T5  No gift on the grant; future gifts still work. Small awardXp
 *       gains from the post-grant state pay giftCoins 0 (T5a, DB1).
 *       Then Mehedi +5,800 net XP lands exactly on 57,000: level 30,
 *       giftCoins exactly 250,000 once, and a further gain pays 0
 *       (T5b, DB2). NOTE on the arithmetic: awardXp adds the daily +25
 *       on the first match of a Dhaka day, so the T5b call passes
 *       baseXp 5,775 (5,775 + 25 = 5,800 net) to land exactly on 57,000.
 *   T6  Live target, not drag-back (DB2): polo seeded at 64,000 XP —
 *       old-table level 36, past the measured band — is topped up to
 *       the NEW L36 threshold 96,000 (xp_level 36, derived 36), never
 *       dragged back to 63,000 and never demoted to 31. His seed rows
 *       follow the same old-table rule (7 rows incl. lvl:35: under the
 *       old table 64,000 XP genuinely passed L35).
 *   T7  Seed rows exact (DB1): polo exactly 6 `lvl:` rows (5..30),
 *       Mehedi exactly 5 (5..25); lvl:30 present for polo, absent for
 *       Mehedi; no lvl:40 row for anyone (no such gift).
 *   T8  Missing player blocks "done" (DB1 sequence): empty DB -> FAILED
 *       audit, no meta key; polo-only -> polo still granted, meta key
 *       STILL not set, FAILED audited; Mehedi seeded -> re-run converges
 *       and marks done. (The present player's grant is never held
 *       hostage to the missing one; the meta key is what waits.)
 *   T9  Stale-band live target (DB5): pre-grant XP past a band edge —
 *       polo 50,000 (old-32) migrates to 69,200 (new L32), NOT 63,000;
 *       Mehedi 44,000 (old-30) migrates to 57,000 (new L30), NOT
 *       51,200. The :before audit records the computed targetLevel /
 *       targetXp for each player (32/69200, 30/57000), and the
 *       xp25-topup audit detail reports the live targets.
 *   T10 Constructor throw guard (DB6): if runXp25TopupGrant throws
 *       inside the constructor's blockConcurrencyWhile callback, the
 *       DO still boots and serves — the throw is caught, a FAILED
 *       audit is written, the meta guard stays unset, and a later
 *       direct re-run converges normally.
 *
 * The grant never calls awardXp and never touches coins — every DB
 * below asserts coins identical before/after the migration and zero
 * xp_awards rows for the two players at that point.
 *
 * Wiring: `node test/xp25-topup-grant.js || fail=1` in test/run-local.sh
 * phase 1, right after the `node test/test-xp-cost-25.js` line.
 * Exits non-zero on any failed check.
 */
import { DatabaseSync } from 'node:sqlite';
import {
  AccountsDO, levelForXp, levelForXpOld, xpForLevel, xpProgress,
  XP25_TOPUP_META_KEY, XP25_TOPUP_BEFORE_KEY,
} from '../src/accounts.js';

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}

// ------------------------------------------------------------ in-memory DO SQL
// Same adapter as test/wallet-security.js: the Durable Objects SQL API is
// exec(sql, ...params) -> cursor with toArray(); node:sqlite speaks the
// same SQLite dialect; this bridges the two.
function makeWorld() {
  const db = new DatabaseSync(':memory:');
  function runOnce(text, params) {
    const stmt = db.prepare(text);
    if (/^(SELECT|WITH|PRAGMA|VALUES|EXPLAIN)\b/i.test(text.trim())) {
      return { toArray: () => stmt.all(...params) };
    }
    const info = stmt.run(...params);
    return { toArray: () => [], changes: info.changes, lastRowId: info.lastInsertRowid, lastInsertRowid: info.lastInsertRowid };
  }
  const sql = {
    exec(text, ...params) {
      try {
        return runOnce(text, params);
      } catch (e) {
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
  const ctx = { storage: { sql }, blockConcurrencyWhile: (fn) => fn(), waitUntil: () => {} };
  const env = { ADMIN_PHONE: '01761427351' };
  return { db, sql, ctx, env };
}
const tick = () => new Promise((r) => setImmediate(r));

// Test phones (clearly fake, 01-prefixed like real ones).
const POLO_PHONE = '01000001006';
const MEHEDI_PHONE = '01000001008';

function seedAccount(sql, phone, playerId, coins, name, xpTotal, xpLevel) {
  sql.exec(
    'INSERT INTO accounts (phone, player_id, pass_hash, salt, name, coins, matches, wins, coins_won, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?)',
    phone, playerId, 'x', 'y', name, coins, Date.now()
  );
  sql.exec('UPDATE accounts SET xp_total = ?, xp_level = ? WHERE player_id = ?', xpTotal, xpLevel, playerId);
}
function rowByPlayerId(sql, pid) {
  return sql.exec('SELECT * FROM accounts WHERE player_id = ?', pid).toArray()[0];
}
function metaVal(sql, key) {
  const r = sql.exec('SELECT value FROM meta WHERE key = ?', key).toArray()[0];
  return r ? r.value : null;
}
function claimKeys(sql, phone) {
  return sql.exec("SELECT claim_key FROM reward_claims WHERE phone = ? AND claim_key LIKE 'lvl:%' ORDER BY claim_key", phone)
    .toArray().map((r) => r.claim_key);
}
function auditCount(sql, action) {
  const r = sql.exec('SELECT COUNT(*) AS c FROM admin_audit WHERE action = ?', action).toArray()[0];
  return r ? Number(r.c) : 0;
}
function auditDetail(sql, action) {
  const r = sql.exec('SELECT detail FROM admin_audit WHERE action = ? ORDER BY created_at DESC LIMIT 1', action).toArray()[0];
  return r ? r.detail : null;
}
function xpAwardsCount(sql, phone) {
  const r = sql.exec('SELECT COUNT(*) AS c FROM xp_awards WHERE phone = ?', phone).toArray()[0];
  return r ? Number(r.c) : 0;
}

// ------------------------------------------------------------ T1: new-formula boundaries (pure)
check('T1  xpForLevel(31) === 63000', xpForLevel(31) === 63000, 'got ' + xpForLevel(31));
check('T1  xpForLevel(29) === 51200', xpForLevel(29) === 51200, 'got ' + xpForLevel(29));
check('T1  levelForXp(63000) === 31', levelForXp(63000) === 31);
check('T1  levelForXp(51200) === 29', levelForXp(51200) === 29);
check('T1  levelForXp(62999) === 30 (one below drops)', levelForXp(62999) === 30);
check('T1  levelForXp(51199) === 28 (one below drops)', levelForXp(51199) === 28);
check('T1  xpProgress(63000) = L31, into 0, next 6200',
  (() => { const p = xpProgress(63000); return p.level === 31 && p.into === 0 && p.next === 6200; })(),
  JSON.stringify(xpProgress(63000)));
check('T1  xpProgress(51200) = L29, into 0, next 5800',
  (() => { const p = xpProgress(51200); return p.level === 29 && p.into === 0 && p.next === 5800; })(),
  JSON.stringify(xpProgress(51200)));

// ------------------------------------------------------------ T2: old-formula proof (pure)
function levelForXpOldInline(xp) {
  let level = 1;
  const tOld = (l) => 50 * l * (l - 1);
  while (level < 50 && xp >= tOld(level + 1)) level++;
  return level;
}
check('T2  old table: levelForXp_old(63000) === 36 (inflated if grant ran before formula)',
  levelForXpOldInline(63000) === 36, 'got ' + levelForXpOldInline(63000));
check('T2  old table: levelForXp_old(51200) === 32 (inflated if grant ran before formula)',
  levelForXpOldInline(51200) === 32, 'got ' + levelForXpOldInline(51200));
check('T2  old table: pre-grant bands demote under new table (48000 -> 28, 42000 -> 27)',
  levelForXp(48000) === 28 && levelForXp(42000) === 27,
  'got ' + levelForXp(48000) + ' / ' + levelForXp(42000));
check('T2  exported levelForXpOld agrees with the inline old table (50000 -> 32, 44000 -> 30, 64000 -> 36)',
  levelForXpOld(50000) === levelForXpOldInline(50000) && levelForXpOld(50000) === 32 &&
  levelForXpOld(44000) === levelForXpOldInline(44000) && levelForXpOld(44000) === 30 &&
  levelForXpOld(64000) === levelForXpOldInline(64000) && levelForXpOld(64000) === 36,
  'got ' + levelForXpOld(50000) + ' / ' + levelForXpOld(44000) + ' / ' + levelForXpOld(64000));
check('T2  new table: xpForLevel(32) === 69200, xpForLevel(30) === 57000, xpForLevel(36) === 96000',
  xpForLevel(32) === 69200 && xpForLevel(30) === 57000 && xpForLevel(36) === 96000,
  'got ' + xpForLevel(32) + ' / ' + xpForLevel(30) + ' / ' + xpForLevel(36));

// ------------------------------------------------------------ DB1: T8 + T3 + T7 + T4 + T5a
{
  const w = makeWorld();
  const accts = new AccountsDO(w.ctx, w.env);
  await tick();
  // T8a: empty DB — migration cannot run, must fail safe, no meta key.
  check('T8  empty DB: meta guard NOT set', metaVal(w.sql, XP25_TOPUP_META_KEY) === null);
  check('T8  empty DB: xp25-topup-FAILED audited', auditCount(w.sql, 'xp25-topup-FAILED') >= 1,
    'count=' + auditCount(w.sql, 'xp25-topup-FAILED'));

  // T8b: polo only — his grant still applies, but "done" must wait.
  seedAccount(w.sql, POLO_PHONE, 1006, 500000000, 'polo ar', 48000, 31);
  const failedBefore = auditCount(w.sql, 'xp25-topup-FAILED');
  const r1 = accts.runXp25TopupGrant();
  check('T8  polo-only run reports failed (Mehedi missing)', r1 && r1.failed === true);
  check('T8  polo-only run: polo STILL granted to exactly 63000',
    rowByPlayerId(w.sql, 1006).xp_total === 63000, 'got ' + rowByPlayerId(w.sql, 1006).xp_total);
  check('T8  polo-only run: :before already records polo pre-grant XP + computed target 31/63000',
    (() => { const b = JSON.parse(metaVal(w.sql, XP25_TOPUP_BEFORE_KEY) || '{}');
      return b['1006'] && b['1006'].xp_total === 48000 && b['1006'].targetLevel === 31 && b['1006'].targetXp === 63000; })(),
    metaVal(w.sql, XP25_TOPUP_BEFORE_KEY));
  check('T8  polo-only run: meta guard STILL not set', metaVal(w.sql, XP25_TOPUP_META_KEY) === null);
  check('T8  polo-only run: FAILED audited again', auditCount(w.sql, 'xp25-topup-FAILED') > failedBefore);

  // T3: Mehedi arrives — re-run converges and marks done.
  seedAccount(w.sql, MEHEDI_PHONE, 1008, 8306900, 'Mehedi Hasan Mahi', 42000, 29);
  const r2 = accts.runXp25TopupGrant();
  check('T3  re-run after Mehedi seeded: applied', r2 && r2.applied === true);
  const polo = rowByPlayerId(w.sql, 1006);
  const mehedi = rowByPlayerId(w.sql, 1008);
  check('T3  polo xp_total exactly 63000', polo.xp_total === 63000, 'got ' + polo.xp_total);
  check('T3  polo xp_level 31', polo.xp_level === 31, 'got ' + polo.xp_level);
  check('T3  polo derived level 31', levelForXp(polo.xp_total) === 31);
  check('T3  polo coins unchanged (500,000,000)', polo.coins === 500000000, 'got ' + polo.coins);
  check('T3  Mehedi xp_total exactly 51200', mehedi.xp_total === 51200, 'got ' + mehedi.xp_total);
  check('T3  Mehedi xp_level 29', mehedi.xp_level === 29, 'got ' + mehedi.xp_level);
  check('T3  Mehedi derived level 29', levelForXp(mehedi.xp_total) === 29);
  check('T3  Mehedi coins unchanged (8,306,900)', mehedi.coins === 8306900, 'got ' + mehedi.coins);
  check('T3  meta guard is done', metaVal(w.sql, XP25_TOPUP_META_KEY) === 'done');
  // Pre-grant audit: :before holds the TRUE pre-grant XP + coins AND the
  // computed targetLevel/targetXp the grant used.
  const before = JSON.parse(metaVal(w.sql, XP25_TOPUP_BEFORE_KEY) || '{}');
  check('T3  :before records polo pre-grant XP 48000 + coins',
    before['1006'] && before['1006'].xp_total === 48000 && before['1006'].coins === 500000000,
    JSON.stringify(before['1006']));
  check('T3  :before records polo computed target 31 / 63000',
    before['1006'] && before['1006'].targetLevel === 31 && before['1006'].targetXp === 63000,
    JSON.stringify(before['1006']));
  check('T3  :before records Mehedi pre-grant XP 42000 + coins',
    before['1008'] && before['1008'].xp_total === 42000 && before['1008'].coins === 8306900,
    JSON.stringify(before['1008']));
  check('T3  :before records Mehedi computed target 29 / 51200',
    before['1008'] && before['1008'].targetLevel === 29 && before['1008'].targetXp === 51200,
    JSON.stringify(before['1008']));
  check('T3  xp25-topup audited', auditCount(w.sql, 'xp25-topup') === 1);
  check('T3  xp25-topup audit detail reports the live targets',
    (auditDetail(w.sql, 'xp25-topup') || '').includes('1006: 48000->63000 L31') &&
    (auditDetail(w.sql, 'xp25-topup') || '').includes('1008: 42000->51200 L29'),
    auditDetail(w.sql, 'xp25-topup'));
  check('T3  no xp_awards rows created by the migration (polo)',
    xpAwardsCount(w.sql, POLO_PHONE) === 0);
  check('T3  no xp_awards rows created by the migration (Mehedi)',
    xpAwardsCount(w.sql, MEHEDI_PHONE) === 0);

  // T7: seed rows exact.
  const poloKeys = claimKeys(w.sql, POLO_PHONE);
  const mehediKeys = claimKeys(w.sql, MEHEDI_PHONE);
  check('T7  polo has exactly 6 lvl: rows (5..30)',
    JSON.stringify(poloKeys) === JSON.stringify(['lvl:10', 'lvl:15', 'lvl:20', 'lvl:25', 'lvl:30', 'lvl:5']),
    poloKeys.join(','));
  check('T7  Mehedi has exactly 5 lvl: rows (5..25)',
    JSON.stringify(mehediKeys) === JSON.stringify(['lvl:10', 'lvl:15', 'lvl:20', 'lvl:25', 'lvl:5']),
    mehediKeys.join(','));
  check('T7  lvl:30 present for polo', poloKeys.includes('lvl:30'));
  check('T7  lvl:30 ABSENT for Mehedi', !mehediKeys.includes('lvl:30'));
  check('T7  no lvl:40 row for anyone (no such gift)',
    !poloKeys.includes('lvl:40') && !mehediKeys.includes('lvl:40'));

  // T4: migration twice — direct re-call + fresh construction: no change.
  const snap = {
    poloXp: polo.xp_total, poloLvl: polo.xp_level, poloCoins: polo.coins,
    mehediXp: mehedi.xp_total, mehediLvl: mehedi.xp_level, mehediCoins: mehedi.coins,
    poloClaims: poloKeys.length, mehediClaims: mehediKeys.length,
    failedAudits: auditCount(w.sql, 'xp25-topup-FAILED'),
  };
  const r3 = accts.runXp25TopupGrant();
  check('T4  second direct run reports alreadyDone', r3 && r3.alreadyDone === true);
  const acctsFresh = new AccountsDO(w.ctx, w.env); // constructor path, meta guard must stop it
  await tick();
  const polo2 = rowByPlayerId(w.sql, 1006);
  const mehedi2 = rowByPlayerId(w.sql, 1008);
  check('T4  fresh construction: polo xp/xp_level/coins unchanged',
    polo2.xp_total === snap.poloXp && polo2.xp_level === snap.poloLvl && polo2.coins === snap.poloCoins);
  check('T4  fresh construction: Mehedi xp/xp_level/coins unchanged',
    mehedi2.xp_total === snap.mehediXp && mehedi2.xp_level === snap.mehediLvl && mehedi2.coins === snap.mehediCoins);
  check('T4  fresh construction: no new lvl: rows',
    claimKeys(w.sql, POLO_PHONE).length === snap.poloClaims &&
    claimKeys(w.sql, MEHEDI_PHONE).length === snap.mehediClaims);
  check('T4  fresh construction: meta still done', metaVal(w.sql, XP25_TOPUP_META_KEY) === 'done');
  check('T4  fresh construction: no new FAILED audit',
    auditCount(w.sql, 'xp25-topup-FAILED') === snap.failedAudits);
  check('T4  still zero xp_awards rows',
    xpAwardsCount(w.sql, POLO_PHONE) === 0 && xpAwardsCount(w.sql, MEHEDI_PHONE) === 0);
  check('T4  :before still holds the TRUE pre-grant values after re-runs',
    (() => { const b = JSON.parse(metaVal(w.sql, XP25_TOPUP_BEFORE_KEY) || '{}');
      return b['1006'] && b['1006'].xp_total === 48000 && b['1008'] && b['1008'].xp_total === 42000; })());

  // T5a: small genuine gains from the post-grant state pay no gift.
  const g1 = acctsFresh.awardXp(POLO_PHONE, 't5a-polo-1', 100);
  check('T5a polo +100 XP: giftCoins 0, level stays 31, coins unchanged',
    g1.giftCoins === 0 && g1.level === 31 && rowByPlayerId(w.sql, 1006).coins === 500000000,
    JSON.stringify(g1));
  const g2 = acctsFresh.awardXp(MEHEDI_PHONE, 't5a-mehedi-1', 100);
  check('T5a Mehedi +100 XP: giftCoins 0, level stays 29, coins unchanged',
    g2.giftCoins === 0 && g2.level === 29 && rowByPlayerId(w.sql, 1008).coins === 8306900,
    JSON.stringify(g2));
}

// ------------------------------------------------------------ DB2: T6 + T5b
{
  const w = makeWorld();
  const accts = new AccountsDO(w.ctx, w.env);
  await tick();
  // T6: polo past the measured band (64,000 XP, old-table level 36).
  // The live target tops him up to the NEW L36 threshold 96,000 —
  // never dragged back to 63,000, never demoted to 31.
  seedAccount(w.sql, POLO_PHONE, 1006, 500000000, 'polo ar', 64000, 36);
  seedAccount(w.sql, MEHEDI_PHONE, 1008, 8306900, 'Mehedi Hasan Mahi', 42000, 29);
  const r = accts.runXp25TopupGrant();
  check('T6  above-band run still marks done', r && r.applied === true);
  const polo = rowByPlayerId(w.sql, 1006);
  const mehedi = rowByPlayerId(w.sql, 1008);
  check('T6  polo xp_total topped up to 96000 (new L36), NOT dragged back to 63000',
    polo.xp_total === 96000, 'got ' + polo.xp_total);
  check('T6  polo xp_level 36 (kept, never demoted)', polo.xp_level === 36, 'got ' + polo.xp_level);
  check('T6  polo coins unchanged', polo.coins === 500000000);
  check('T6  polo derived level is 36 (live target, no drag-back)', levelForXp(polo.xp_total) === 36);
  check('T6  polo :before records computed target 36 / 96000',
    (() => { const b = JSON.parse(metaVal(w.sql, XP25_TOPUP_BEFORE_KEY) || '{}');
      return b['1006'] && b['1006'].xp_total === 64000 && b['1006'].targetLevel === 36 && b['1006'].targetXp === 96000; })());
  check('T6  Mehedi still granted to exactly 51200', mehedi.xp_total === 51200);
  check('T6  polo seed rows follow the old-table rule: 7 incl. lvl:35 (64000 passed L35)',
    JSON.stringify(claimKeys(w.sql, POLO_PHONE)) ===
      JSON.stringify(['lvl:10', 'lvl:15', 'lvl:20', 'lvl:25', 'lvl:30', 'lvl:35', 'lvl:5']),
    claimKeys(w.sql, POLO_PHONE).join(','));
  check('T6  Mehedi seed rows still exactly 5', claimKeys(w.sql, MEHEDI_PHONE).length === 5);

  // T5b: Mehedi's future L30 gift fires exactly once, at exactly 57,000.
  const coinsBefore = rowByPlayerId(w.sql, 1008).coins;
  const g1 = accts.awardXp(MEHEDI_PHONE, 't5b-mehedi-1', 5775); // 5775 + daily 25 = 5800 net
  check('T5b Mehedi +5775 (+25 daily): xp lands exactly on 57000',
    rowByPlayerId(w.sql, 1008).xp_total === 57000, 'got ' + rowByPlayerId(w.sql, 1008).xp_total);
  check('T5b Mehedi reaches level 30', g1.level === 30, JSON.stringify(g1));
  check('T5b Mehedi L30 gift is exactly 250,000 once', g1.giftCoins === 250000, JSON.stringify(g1));
  check('T5b Mehedi coins rise by exactly 250,000',
    rowByPlayerId(w.sql, 1008).coins === coinsBefore + 250000,
    'got ' + rowByPlayerId(w.sql, 1008).coins);
  const g2 = accts.awardXp(MEHEDI_PHONE, 't5b-mehedi-2', 100);
  check('T5b next gain pays giftCoins 0 (no double-pay)',
    g2.giftCoins === 0 && rowByPlayerId(w.sql, 1008).coins === coinsBefore + 250000,
    JSON.stringify(g2));
}

// ------------------------------------------------------------ DB3/DB4: band ends (constructor entry + direct entry)
async function bandEnds(poloXp, mehediXp, viaConstructor, label) {
  const w = makeWorld();
  let accts = new AccountsDO(w.ctx, w.env);
  await tick();
  seedAccount(w.sql, POLO_PHONE, 1006, 500000000, 'polo ar', poloXp, 31);
  seedAccount(w.sql, MEHEDI_PHONE, 1008, 8306900, 'Mehedi Hasan Mahi', mehediXp, 29);
  let r;
  if (viaConstructor) {
    accts = new AccountsDO(w.ctx, w.env); // migration runs in the constructor
    await tick();
    r = { applied: metaVal(w.sql, XP25_TOPUP_META_KEY) === 'done' };
  } else {
    r = accts.runXp25TopupGrant();
  }
  check(label + ' migration applied', !!(r && r.applied));
  check(label + ' polo ' + poloXp + ' -> exactly 63000', rowByPlayerId(w.sql, 1006).xp_total === 63000,
    'got ' + rowByPlayerId(w.sql, 1006).xp_total);
  check(label + ' Mehedi ' + mehediXp + ' -> exactly 51200', rowByPlayerId(w.sql, 1008).xp_total === 51200,
    'got ' + rowByPlayerId(w.sql, 1008).xp_total);
  check(label + ' seed rows 6 / 5',
    claimKeys(w.sql, POLO_PHONE).length === 6 && claimKeys(w.sql, MEHEDI_PHONE).length === 5,
    claimKeys(w.sql, POLO_PHONE).length + ' / ' + claimKeys(w.sql, MEHEDI_PHONE).length);
  check(label + ' coins unchanged',
    rowByPlayerId(w.sql, 1006).coins === 500000000 && rowByPlayerId(w.sql, 1008).coins === 8306900);
  check(label + ' :before holds the true band-end values + computed targets 31/63000, 29/51200',
    (() => { const b = JSON.parse(metaVal(w.sql, XP25_TOPUP_BEFORE_KEY) || '{}');
      return b['1006'] && b['1006'].xp_total === poloXp && b['1006'].targetLevel === 31 && b['1006'].targetXp === 63000 &&
        b['1008'] && b['1008'].xp_total === mehediXp && b['1008'].targetLevel === 29 && b['1008'].targetXp === 51200; })());
}
await bandEnds(46500, 43499, true, 'T3-band-A (ctor, polo bottom / Mehedi top)');
await bandEnds(49599, 40600, false, 'T3-band-B (direct, polo top / Mehedi bottom)');

// ------------------------------------------------------------ DB5: T9 — stale band (live target)
{
  const w = makeWorld();
  const accts = new AccountsDO(w.ctx, w.env);
  await tick();
  // Both players played past their measured band edge before deploy:
  // polo 50,000 XP is old-32 (past 49,600), Mehedi 44,000 XP is
  // old-30 (past 43,500). A hardcoded SET would DEMOTE them to
  // 63,000 / 51,200 (31 / 29); the live target must not.
  seedAccount(w.sql, POLO_PHONE, 1006, 500000000, 'polo ar', 50000, 31);
  seedAccount(w.sql, MEHEDI_PHONE, 1008, 8306900, 'Mehedi Hasan Mahi', 44000, 29);
  const r = accts.runXp25TopupGrant();
  check('T9  stale-band run applied', r && r.applied === true);
  const polo = rowByPlayerId(w.sql, 1006);
  const mehedi = rowByPlayerId(w.sql, 1008);
  check('T9  polo 50000 -> 69200 (new L32), NOT 63000', polo.xp_total === 69200, 'got ' + polo.xp_total);
  check('T9  polo xp_level 32 (kept, never demoted to 31)', polo.xp_level === 32, 'got ' + polo.xp_level);
  check('T9  polo derived level 32', levelForXp(polo.xp_total) === 32);
  check('T9  polo xpProgress 69200 = L32, into 0, next 6400',
    (() => { const p = xpProgress(69200); return p.level === 32 && p.into === 0 && p.next === 6400; })(),
    JSON.stringify(xpProgress(69200)));
  check('T9  Mehedi 44000 -> 57000 (new L30), NOT 51200', mehedi.xp_total === 57000, 'got ' + mehedi.xp_total);
  check('T9  Mehedi xp_level 30 (kept, never demoted to 29)', mehedi.xp_level === 30, 'got ' + mehedi.xp_level);
  check('T9  Mehedi derived level 30', levelForXp(mehedi.xp_total) === 30);
  check('T9  Mehedi xpProgress 57000 = L30, into 0, next 6000',
    (() => { const p = xpProgress(57000); return p.level === 30 && p.into === 0 && p.next === 6000; })(),
    JSON.stringify(xpProgress(57000)));
  check('T9  coins unchanged',
    polo.coins === 500000000 && mehedi.coins === 8306900);
  check('T9  :before records polo pre-grant 50000 + computed target 32/69200',
    (() => { const b = JSON.parse(metaVal(w.sql, XP25_TOPUP_BEFORE_KEY) || '{}');
      return b['1006'] && b['1006'].xp_total === 50000 && b['1006'].targetLevel === 32 && b['1006'].targetXp === 69200; })(),
    metaVal(w.sql, XP25_TOPUP_BEFORE_KEY));
  check('T9  :before records Mehedi pre-grant 44000 + computed target 30/57000',
    (() => { const b = JSON.parse(metaVal(w.sql, XP25_TOPUP_BEFORE_KEY) || '{}');
      return b['1008'] && b['1008'].xp_total === 44000 && b['1008'].targetLevel === 30 && b['1008'].targetXp === 57000; })(),
    metaVal(w.sql, XP25_TOPUP_BEFORE_KEY));
  check('T9  xp25-topup audit detail reports the live targets 69200 / 57000',
    (auditDetail(w.sql, 'xp25-topup') || '').includes('1006: 50000->69200 L32') &&
    (auditDetail(w.sql, 'xp25-topup') || '').includes('1008: 44000->57000 L30'),
    auditDetail(w.sql, 'xp25-topup'));
  check('T9  seed rows 6 / 6 (both passed old L30: polo 50000, Mehedi 44000)',
    claimKeys(w.sql, POLO_PHONE).length === 6 && claimKeys(w.sql, MEHEDI_PHONE).length === 6,
    claimKeys(w.sql, POLO_PHONE).length + ' / ' + claimKeys(w.sql, MEHEDI_PHONE).length);
  check('T9  lvl:30 present for BOTH (Mehedi crossed 43500 pre-grant)',
    claimKeys(w.sql, POLO_PHONE).includes('lvl:30') && claimKeys(w.sql, MEHEDI_PHONE).includes('lvl:30'));
  check('T9  no lvl:40 row for anyone',
    !claimKeys(w.sql, POLO_PHONE).includes('lvl:40') && !claimKeys(w.sql, MEHEDI_PHONE).includes('lvl:40'));
  // Mehedi landed on L30 by grant, not by match: no L30 gift was paid,
  // and a further genuine gain pays 0 (no re-cross).
  const g = accts.awardXp(MEHEDI_PHONE, 't9-mehedi-1', 100);
  check('T9  Mehedi +100 from 57000: giftCoins 0, level stays 30',
    g.giftCoins === 0 && g.level === 30 && rowByPlayerId(w.sql, 1008).coins === 8306900,
    JSON.stringify(g));
}

// ------------------------------------------------------------ DB6: T10 — constructor throw guard
{
  const w = makeWorld();
  const realGrant = AccountsDO.prototype.runXp25TopupGrant;
  AccountsDO.prototype.runXp25TopupGrant = () => { throw new Error('boom-test'); };
  let accts = null;
  let threw = null;
  try {
    accts = new AccountsDO(w.ctx, w.env);
  } catch (e) { threw = e; }
  await tick();
  AccountsDO.prototype.runXp25TopupGrant = realGrant;
  check('T10 constructor does NOT throw when the grant throws', threw === null && accts !== null,
    threw ? String(threw) : 'constructed ok');
  check('T10 constructor throw audited as xp25-topup-FAILED',
    auditCount(w.sql, 'xp25-topup-FAILED') >= 1,
    'count=' + auditCount(w.sql, 'xp25-topup-FAILED'));
  check('T10 FAILED detail names the constructor throw',
    (auditDetail(w.sql, 'xp25-topup-FAILED') || '').includes('constructor throw: boom-test'),
    auditDetail(w.sql, 'xp25-topup-FAILED'));
  check('T10 meta guard NOT set after the failed boot', metaVal(w.sql, XP25_TOPUP_META_KEY) === null);
  // The DO still boots and serves: seed both players and re-run the
  // real migration directly — it converges and marks done.
  seedAccount(w.sql, POLO_PHONE, 1006, 500000000, 'polo ar', 48000, 31);
  seedAccount(w.sql, MEHEDI_PHONE, 1008, 8306900, 'Mehedi Hasan Mahi', 42000, 29);
  const r = accts.runXp25TopupGrant();
  check('T10 direct re-run after failed boot still applies', r && r.applied === true);
  check('T10 re-run grants polo 63000 / Mehedi 51200',
    rowByPlayerId(w.sql, 1006).xp_total === 63000 && rowByPlayerId(w.sql, 1008).xp_total === 51200);
  check('T10 meta guard is done after the re-run', metaVal(w.sql, XP25_TOPUP_META_KEY) === 'done');
}

if (failures > 0) {
  console.log('\n' + failures + ' CHECK(S) FAILED');
  process.exit(1);
} else {
  console.log('\nALL CHECKS PASSED');
}
