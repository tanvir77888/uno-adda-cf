/*
 * UNO Adda — Leaderboard Durable Object (singleton, addressed as "global").
 *
 * Fix package (Fix 2 — counting unification): the all-time board used to
 * be pure client-reported totals, which drifted from the server-side
 * weekly stats (the owner caught weekly wins 7 > all-time 5). Now every
 * row is keyed by playerId and split into two counters:
 *   - serverWins/serverCoins: incremented ONLY by the AccountsDO via
 *     /internal/server-result, from the same match-result path that
 *     feeds weekly_stats (ranked, live quick/wild/hardcore, friend-room
 *     human matches, tournament). Authoritative.
 *   - botWins/botCoins: client-reported DELTAS for bot games only
 *     (bot games have no server-side result), applied idempotently per
 *     client-supplied game id and capped per Dhaka day.
 * GET returns totals = server + bot. The legacy wins/coins columns are
 * kept in sync with the totals so older readers (admin list) stay true.
 *
 * Legacy clients still post cumulative totals {name, wins, coinsWon}:
 * those map onto the bot counters as max(existing, posted - server),
 * floored at 0, so an old cached client can never drag the board down
 * or double-count the server's share.
 *
 * One-time seed: the first server-result for a player carries the
 * player's CURRENT weekly-stats totals (which already include that
 * match); the server counters initialize from the seed instead of the
 * delta, so this week's human wins appear in all-time immediately.
 * For rows that came from legacy total posts (their totals mixed human
 * wins in), the seed is subtracted back out of the bot counters so
 * nothing is counted twice.
 *
 * Read-time seed (hotfix): the server-result seed only lands when the
 * player finishes their NEXT human match, so a legacy row could sit
 * visibly wrong on the live board (all-time < weekly) until then.
 * Board reads therefore run seedUnseededFromWeekly() first: every
 * still-unseeded row is seeded from the AccountsDO's current-week
 * weekly stats (GET /internal/weekly-stats) with the SAME rebalance
 * math, and legacy name-keyed rows adopt their playerId. Idempotent
 * via the seeded flag; best-effort — an accounts failure just serves
 * the unseeded data, like every other board dependency.
 *
 * HTTP contract (routed by the Worker at /api/leaderboard):
 *   POST {playerId, name, photo, frame, botDelta:{wins,coins}, gameId}
 *   POST {playerId, name, photo, frame}            identity refresh
 *   POST {name, avatar, wins, coinsWon, ...}       legacy totals
 *   GET  ?me=<playerId>                            -> { entries, me }
 * Internal (binding-only): /internal/list, /internal/remove,
 * /internal/reset, /internal/server-result, /internal/row,
 * /internal/backfill (Part A — owner-approved leaderboard correction).
 */
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function clampInt(v, min, max, fallback) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const FRAMES = ['bronze', 'silver', 'gold', 'streak', 'vip'];
// Bot-delta sanity caps (free game, honor system — these only stop
// absurd runaway reports, never legitimate play).
const BOT_POST_WIN_MAX = 1;
const BOT_POST_COIN_MAX = 20000000; // ECONOMY: per-post bot coin cap (was 1000)
const BOT_DAY_WIN_CAP = 60;
const BOT_DAY_COIN_CAP = 100000000; // ECONOMY: daily bot coin cap (was 5000)

// Backfill guardrails (owner-approved 2026-11-25, Part A; ceiling
// raised 2026-11-25 after the re-analysis): the 100k-per-match clamp
// under-credited server_coins, so the correction is server_coins =
// SUM(weekly_stats, ALL weeks) MINUS bot_coins for the player.
// bot_coins is proven legacy residue (client botDelta coins are
// always 0, so no real bot coins exist — the same NET is already
// inside the SUM), so the DISPLAYED total (server + bot) lands
// exactly on the SUM. These bounds fence the correction so a wrong
// SUM read can never apply. Floor 2,800,000 is the certain shortfall
// (1,900,000 proven from the 4M-pot quick win + 900,000 from the
// Nov 24 1M friend win); ceiling 6,000,000 (raised from 4,700,000
// after the live SUM read 13,011,070 proved the old ceiling wrong —
// the true delta is 5,698,900). The GROSS profile coinsWon figure
// (pot shares including the player's own stake — 26,013,200 for
// Tanvir) is NEVER a SUM. The guard order matches test-backfill.js:
// gross is refused before the row is even looked up, because it is
// a wrong-read detector, not a row fact.
const BACKFILL_FLOOR_DELTA = 2800000;
const BACKFILL_CEILING_DELTA = 6000000;
const BACKFILL_GROSS_COINS_WON = 26013200;

function dhakaDay() {
  return new Date(Date.now() + 6 * 3600 * 1000).toISOString().slice(0, 10);
}

function cleanPhoto(body) {
  return typeof body.photo === 'string' && body.photo.startsWith('data:image/jpeg') && body.photo.length <= 60000
    ? body.photo
    : null;
}

// Shop (v5.26.3): validate an equipped map from an identity payload —
// a plain {slot:key} object, at most 13 equip slots, string keys and
// values only. Returns the cleaned map or null (null = not provided /
// invalid — the stored map is left untouched, never wiped by junk).
function cleanEquipped(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const keys = Object.keys(v);
  if (keys.length > 13) return null;
  const out = {};
  for (const k of keys) {
    const val = v[k];
    if (typeof k !== 'string' || typeof val !== 'string') return null;
    if (!k || k.length > 20 || !val || val.length > 40) return null;
    out[k] = val;
  }
  return out;
}

// Stored equipped JSON -> the map entryShape serves. Corrupt or
// missing storage reads as {} (never throws on a board read).
function parseEquipped(stored) {
  if (!stored) return {};
  try {
    const p = JSON.parse(stored);
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch { return {}; }
}

export class LeaderboardDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec(
        `CREATE TABLE IF NOT EXISTS entries (
           name TEXT COLLATE NOCASE PRIMARY KEY,
           avatar INTEGER NOT NULL DEFAULT 0,
           wins INTEGER NOT NULL DEFAULT 0,
           coins INTEGER NOT NULL DEFAULT 0,
           updated INTEGER NOT NULL DEFAULT 0
         )`
      );
      // Optional profile photo (small JPEG data URL), added with accounts.
      try { sql.exec('ALTER TABLE entries ADD COLUMN photo TEXT'); } catch { /* column already there */ }
      // Build 4: equipped avatar frame key (cosmetic ring on the board).
      try { sql.exec('ALTER TABLE entries ADD COLUMN frame TEXT'); } catch { /* column already there */ }
      // Shop (v5.26.3): active equipped map {slot:key} as JSON, written
      // by refreshIdentity from the identity the AccountsDO (server-
      // result) or the client (identity refresh) sends. This DO has no
      // shop tables, so it stores the map — it never computes it.
      try { sql.exec('ALTER TABLE entries ADD COLUMN equipped TEXT'); } catch { /* column already there */ }
      // ------------------------------------------------ Fix 2 columns.
      const cols = sql.exec("SELECT name FROM pragma_table_info('entries')").toArray().map((r) => r.name);
      const addCol = (name, def) => { if (!cols.includes(name)) sql.exec('ALTER TABLE entries ADD COLUMN ' + name + ' ' + def); };
      addCol('player_id', 'INTEGER');
      addCol('server_wins', 'INTEGER NOT NULL DEFAULT 0');
      addCol('server_coins', 'INTEGER NOT NULL DEFAULT 0');
      addCol('bot_wins', 'INTEGER NOT NULL DEFAULT 0');
      addCol('bot_coins', 'INTEGER NOT NULL DEFAULT 0');
      addCol('seeded', 'INTEGER NOT NULL DEFAULT 0');
      addCol('legacy', 'INTEGER NOT NULL DEFAULT 0');
      addCol('name_color', 'TEXT');
      addCol('title_key', 'TEXT');
      sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_player ON entries(player_id) WHERE player_id IS NOT NULL');
      sql.exec(
        `CREATE TABLE IF NOT EXISTS bot_reports (
           game_id TEXT PRIMARY KEY,
           player_id INTEGER NOT NULL,
           day TEXT NOT NULL,
           wins INTEGER NOT NULL DEFAULT 0,
           coins INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS board_meta (key TEXT PRIMARY KEY, value TEXT)`
      );
      // One-time migration: rows written by pre-Fix-2 clients hold
      // mixed totals in wins/coins — attribute them to the bot side
      // (the seed mechanism rebalances the human share on the player's
      // first server result) and mark them legacy.
      const mig = sql.exec("SELECT value FROM board_meta WHERE key = 'fix2_migrated'").toArray()[0];
      if (!mig) {
        sql.exec('UPDATE entries SET bot_wins = wins, bot_coins = coins, legacy = 1 WHERE bot_wins = 0 AND bot_coins = 0');
        sql.exec("INSERT INTO board_meta (key, value) VALUES ('fix2_migrated', '1')");
      }
    });
  }

  sql() {
    return this.ctx.storage.sql;
  }

  rowByPlayerId(playerId) {
    return this.sql().exec('SELECT * FROM entries WHERE player_id = ?', playerId).toArray()[0] || null;
  }

  rowByName(name) {
    return this.sql().exec('SELECT * FROM entries WHERE name = ? COLLATE NOCASE', name).toArray()[0] || null;
  }

  // Keep the legacy total columns in sync and stamp the update time.
  syncTotals(row) {
    this.sql().exec(
      'UPDATE entries SET wins = ?, coins = ?, updated = ? WHERE name = ?',
      (row.server_wins || 0) + (row.bot_wins || 0),
      (row.server_coins || 0) + (row.bot_coins || 0),
      Date.now(), row.name
    );
  }

  // Raw server/bot split of a row — the shape GET /internal/row and
  // the backfill before/after return. Wins are never touched by a
  // backfill; only server_coins moves.
  rowSplit(r) {
    return {
      serverWins: r.server_wins || 0, serverCoins: r.server_coins || 0,
      botWins: r.bot_wins || 0, botCoins: r.bot_coins || 0,
    };
  }

  // Backfill (Part A, owner-approved 2026-11-25): set one row's
  // server_coins to the value the caller passes — the admin route
  // passes SUM(weekly_stats, ALL weeks) MINUS bot_coins, so the
  // DISPLAYED total (server + bot) lands exactly on the SUM. Every
  // refusal throws — the fetch handler turns it into a 400 and
  // NOTHING is written. delta === 0 is a no-op (idempotent re-run).
  // Only the server_coins column moves; wins, bot counters and the
  // seeded flag are untouched. This is the ONLY write path that SETS
  // server_coins — /internal/server-result only ever ADDS to it.
  backfillRow(playerId, serverCoins) {
    if (!Number.isInteger(serverCoins) || serverCoins < 0) {
      throw new Error('backfill: serverCoins must be a non-negative integer, got ' + serverCoins);
    }
    if (serverCoins === BACKFILL_GROSS_COINS_WON) {
      throw new Error(
        'backfill REFUSED: serverCoins ' + serverCoins + ' equals the GROSS profile coinsWon figure — ' +
        'that is pot shares including the player\'s own stake, NOT net server coins. ' +
        'Re-check the SUM query (weekly_stats, all weeks, the verified phone).'
      );
    }
    const before = this.rowByPlayerId(playerId);
    if (!before) throw new Error('backfill: no board row for playerId ' + playerId);
    const delta = serverCoins - (before.server_coins || 0);
    if (delta === 0) {
      return { applied: false, delta: 0, before: this.rowSplit(before), after: this.rowSplit(before) };
    }
    if (delta < 0) {
      throw new Error(
        'backfill REFUSED: SUM ' + serverCoins + ' is BELOW the current server_coins ' + before.server_coins +
        ' (delta ' + delta + ') — the clamp only ever under-credited, so a lower SUM means a wrong read.'
      );
    }
    if (delta < BACKFILL_FLOOR_DELTA) {
      throw new Error(
        'backfill REFUSED: delta ' + delta + ' is BELOW the certain floor ' + BACKFILL_FLOOR_DELTA +
        ' — the SUM read is wrong; re-check the query before applying.'
      );
    }
    if (delta > BACKFILL_CEILING_DELTA) {
      throw new Error(
        'backfill REFUSED: delta ' + delta + ' is ABOVE the ceiling ' + BACKFILL_CEILING_DELTA +
        ' — outside the owner-approved range; re-check the SUM and the ceiling with the owner before applying.'
      );
    }
    this.sql().exec('UPDATE entries SET server_coins = ? WHERE player_id = ?', serverCoins, playerId);
    const after = this.rowByPlayerId(playerId);
    this.syncTotals(after);
    return { applied: true, delta, before: this.rowSplit(before), after: this.rowSplit(this.rowByPlayerId(playerId)) };
  }

  // Refresh the display identity on a row (never lowers anything).
  // identity: { name?, avatar?, photo?, frame?, nameColor?, title?, equipped? }
  refreshIdentity(row, identity) {
    let name = identity.name ? String(identity.name).slice(0, 20) : row.name;
    // Display names are not unique across accounts, but the board is
    // name-keyed: never rename INTO a name another row already holds.
    if (name !== row.name) {
      const clash = this.rowByName(name);
      if (clash && clash.name !== row.name) name = row.name;
    }
    this.sql().exec(
      `UPDATE entries SET name = ?, avatar = ?, photo = COALESCE(?, photo), frame = COALESCE(?, frame),
         name_color = COALESCE(?, name_color), title_key = COALESCE(?, title_key),
         equipped = COALESCE(?, equipped) WHERE name = ?`,
      name,
      Number.isFinite(Number(identity.avatar)) ? clampInt(identity.avatar, 0, 3, row.avatar || 0) : (row.avatar || 0),
      identity.photo || null,
      identity.frame || null,
      identity.nameColor || null,
      identity.title || null,
      // Shop (v5.26.3): a provided map replaces the stored one (it is
      // already expiry-validated at the source); absent keeps the old.
      identity.equipped ? JSON.stringify(identity.equipped) : null,
      row.name
    );
    return this.rowByName(name) || row;
  }

  ensureRow(playerId, identity) {
    let row = playerId ? this.rowByPlayerId(playerId) : null;
    if (!row && identity.name) {
      const byName = this.rowByName(identity.name);
      if (byName && (byName.player_id == null || byName.player_id === playerId)) row = byName;
    }
    if (!row) {
      const name = String(identity.name || ('Player ' + playerId)).slice(0, 20);
      // ON CONFLICT DO NOTHING: another player may already hold this
      // display name (the board's historic same-name merge applies).
      this.sql().exec(
        'INSERT INTO entries (name, avatar, wins, coins, updated, player_id) VALUES (?, ?, 0, 0, ?, ?) ON CONFLICT(name) DO NOTHING',
        name, clampInt(identity.avatar, 0, 3, 0), Date.now(), playerId || null
      );
      row = this.rowByName(name);
    }
    if (row && playerId && row.player_id == null) {
      this.sql().exec('UPDATE entries SET player_id = ? WHERE name = ?', playerId, row.name);
      row.player_id = playerId;
    }
    return row;
  }

  entryShape(r) {
    const wins = (r.server_wins || 0) + (r.bot_wins || 0);
    const coins = (r.server_coins || 0) + (r.bot_coins || 0);
    return {
      playerId: r.player_id != null ? r.player_id : null,
      name: r.name, avatar: r.avatar, wins, coinsWon: coins,
      photo: r.photo || null, frame: r.frame || null,
      nameColor: r.name_color || null, title: r.title_key || null,
      // Shop (v5.26.3): active equipped map {slot:key} ({} when the
      // player has nothing equipped / the row predates the column).
      equipped: parseEquipped(r.equipped),
    };
  }

  // ------------------------------------------------ read-time seed
  // Seed every unseeded row from the current Dhaka week's weekly
  // stats, fetched from the AccountsDO. Resolution: by playerId when
  // the row has one; legacy name-keyed rows by exact name (the board
  // is name-keyed COLLATE NOCASE; an ambiguous duplicate name in the
  // payload is treated as no match). Rows with no weekly match stay
  // unseeded and untouched, so a later server-result can still seed
  // them. The rebalance below mirrors /internal/server-result:
  // server counters initialize to max(existing, weekly), and the
  // seed's bot portion is subtracted back out of the bot counters
  // (the whole seed on a read — no "this match" win is known there —
  // the bot portion on a server-result).
  async seedUnseededFromWeekly() {
    try {
      const pending = this.sql().exec('SELECT COUNT(*) AS n FROM entries WHERE seeded = 0').toArray()[0];
      if (!pending || !pending.n) return; // cheap path: nothing to do, no accounts call
      if (!this.env.ACCOUNTS) return;
      const res = await this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'))
        .fetch('https://accounts.internal/internal/weekly-stats');
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const players = data && Array.isArray(data.players) ? data.players : null;
      if (!players) return;
      const byId = new Map();
      const byName = new Map();
      const dupNames = new Set();
      for (const p of players) {
        if (!p) continue;
        const pid = Math.floor(Number(p.playerId));
        if (Number.isFinite(pid) && pid > 0) byId.set(pid, p);
        if (typeof p.name === 'string' && p.name) {
          const key = p.name.toLowerCase();
          if (byName.has(key)) dupNames.add(key);
          else byName.set(key, p);
        }
      }
      for (const key of dupNames) byName.delete(key); // ambiguous name = no match
      const rows = this.sql().exec('SELECT * FROM entries WHERE seeded = 0').toArray();
      for (const row of rows) {
        let wk = null;
        if (row.player_id != null) wk = byId.get(row.player_id) || null;
        else wk = byName.get(String(row.name).toLowerCase()) || null;
        if (!wk) continue; // no weekly row: leave unseeded + untouched
        let backfillId = null;
        if (row.player_id == null) {
          const wkId = Math.floor(Number(wk.playerId));
          if (Number.isFinite(wkId) && wkId > 0) {
            const holder = this.rowByPlayerId(wkId);
            if (holder && holder.name !== row.name) continue; // id already keyed to another row
            backfillId = wkId;
          }
        }
        const seedWins = clampInt(wk.wins, 0, 100000, 0);
        const seedCoins = clampInt(wk.coins, 0, 2000000000, 0); // ECONOMY: totals cap 10M -> 2B
        let botWins = row.bot_wins || 0;
        let botCoins = row.bot_coins || 0;
        // BOTWIN-SEED (Option B): the weekly seed carries this week's
        // bot wins too, and they are already in bot_wins — subtract the
        // seed from the bot counters so the same win is not counted
        // twice. This used to run only `if (row.legacy)`; a row built
        // by bot deltas is not legacy, so its bot wins were seeded into
        // server_wins AND left in bot_wins. Read-time has no "this
        // match" win, so the whole seed is the bot portion here — the
        // rare unseeded row that ALSO has human wins this week (a
        // failed server-result call) under-counts by those human wins;
        // in practice server-result seeds such rows first.
        botWins = Math.max(0, botWins - seedWins);
        botCoins = Math.max(0, botCoins - seedCoins);
        this.sql().exec(
          `UPDATE entries SET server_wins = ?, server_coins = ?, bot_wins = ?, bot_coins = ?,
             seeded = 1, player_id = COALESCE(player_id, ?) WHERE name = ?`,
          Math.max(row.server_wins || 0, seedWins), Math.max(row.server_coins || 0, seedCoins),
          botWins, botCoins, backfillId, row.name
        );
        const fresh = this.rowByName(row.name);
        if (fresh) this.syncTotals(fresh);
      }
    } catch { /* best-effort: a board read must never fail over a seed */ }
  }

  boardList(limit) {
    const rows = this.sql()
      .exec('SELECT * FROM entries ORDER BY (server_coins + bot_coins) DESC, (server_wins + bot_wins) DESC, updated ASC LIMIT ?', limit)
      .toArray();
    return rows
      .filter((r) => (r.server_wins + r.bot_wins) > 0 || (r.server_coins + r.bot_coins) > 0)
      .map((r) => this.entryShape(r));
  }

  // Sheru Bhai: stamp each board row (and `me`) with acctWins =
  // accounts.wins from the AccountsDO, so mini ধনভান্ডার tiers from the
  // canonical lifetime total instead of this DO's reconstructed
  // server_wins + bot_wins. Best-effort like seedUnseededFromWeekly:
  // on any failure acctWins stays null and the client falls back to
  // entry.wins. The existing wins field and sort order are untouched.
  async enrichAcctWins(entries, me) {
    const rows = Array.isArray(entries) ? entries : [];
    for (const e of rows) e.acctWins = null;
    if (me) me.acctWins = null;
    try {
      if (!this.env.ACCOUNTS) return;
      // `me` first so the slice can never drop it (51 = 50 board rows + me).
      const ids = [...new Set(
        (me ? [me.playerId] : []).concat(rows.map((e) => e.playerId))
          .filter((v) => Number.isInteger(v) && v > 0)
      )].slice(0, 51);
      if (!ids.length) return;
      const res = await this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'))
        .fetch('https://accounts.internal/internal/wins-by-ids', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ playerIds: ids }),
        });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const map = data && data.wins && typeof data.wins === 'object' && !Array.isArray(data.wins)
        ? data.wins : null;
      if (!map) return;
      for (const e of rows) {
        const v = e.playerId != null ? map[e.playerId] : null;
        if (Number.isInteger(v) && v >= 0) e.acctWins = v;
      }
      if (me) {
        const v = map[me.playerId];
        if (Number.isInteger(v) && v >= 0) me.acctWins = v;
      }
    } catch { /* best-effort: a board read must never fail over wealth */ }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    // Internal routes — reachable ONLY through the DO binding (the
    // Worker never routes these paths publicly).
    if (path === '/internal/list' && request.method === 'GET') {
      await this.seedUnseededFromWeekly();
      const entries = this.boardList(50);
      await this.enrichAcctWins(entries, null);
      return json({ entries });
    }
    if (path === '/internal/remove' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const name = String((body && body.name) || '').trim();
      const pid = Math.floor(Number(body && body.playerId));
      if (Number.isFinite(pid) && pid > 0) this.sql().exec('DELETE FROM entries WHERE player_id = ?', pid);
      else if (name) this.sql().exec('DELETE FROM entries WHERE name = ?', name);
      return json({ ok: true });
    }
    if (path === '/internal/reset' && request.method === 'POST') {
      this.sql().exec('DELETE FROM entries');
      this.sql().exec('DELETE FROM bot_reports');
      return json({ ok: true });
    }
    // Server-authoritative result for one finished HUMAN match, posted
    // by the AccountsDO from its match-result path. seedWins/seedCoins
    // are the player's current weekly-stats totals INCLUDING this
    // match; they initialize the server counters exactly once.
    if (path === '/internal/server-result' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const playerId = Math.floor(Number(body && body.playerId));
      if (!Number.isFinite(playerId) || playerId <= 0) return json({ error: 'playerId required' }, 400);
      const identity = {
        name: String((body && body.name) || '').trim().slice(0, 20),
        avatar: body.avatar, photo: cleanPhoto(body || {}),
        frame: FRAMES.includes(body.frame) ? body.frame : null,
        nameColor: typeof body.nameColor === 'string' ? body.nameColor : null,
        title: typeof body.title === 'string' ? body.title : null,
        equipped: cleanEquipped(body.equipped), // Shop (v5.26.3): AccountsDO-computed map
      };
      let row = this.ensureRow(playerId, identity);
      if (!row) return json({ error: 'no row' }, 500);
      row = this.refreshIdentity(row, identity);
      const won = body.won ? 1 : 0;
      const coins = clampInt(body.coins, 0, 2000000000, 0); // ECONOMY: pot-scale to the 2B totals cap — covers 100M-tier pots (12 seats = 1.2B pot, winner's net up to ~1.1B). Was 100,000, which credited at most 100k per win.
      if (!row.seeded) {
        const seedWins = clampInt(body.seedWins, 0, 100000, won);
        const seedCoins = clampInt(body.seedCoins, 0, 2000000000, coins); // ECONOMY: totals cap 10M -> 2B
        let botWins = row.bot_wins || 0;
        let botCoins = row.bot_coins || 0;
        if (row.legacy) {
          // Legacy totals already contained this week's human results.
          botWins = Math.max(0, botWins - seedWins);
          botCoins = Math.max(0, botCoins - seedCoins);
        } else {
          // BOTWIN-SEED (Option B): the weekly seed carries this week's
          // bot wins too, and they are already in bot_wins — subtract
          // ONLY the bot portion of the seed (seed minus this match's
          // win), never the whole seed: last week's bot wins are in
          // bot_wins as well, and subtracting the whole seed would
          // under-count them. The portion is floored at 0 (a stale
          // seed can never ADD a phantom bot win).
          const botSeedWins = Math.max(0, seedWins - won);
          const botSeedCoins = Math.max(0, seedCoins - coins);
          botWins = Math.max(0, botWins - botSeedWins);
          botCoins = Math.max(0, botCoins - botSeedCoins);
        }
        this.sql().exec(
          'UPDATE entries SET server_wins = ?, server_coins = ?, bot_wins = ?, bot_coins = ?, seeded = 1 WHERE name = ?',
          Math.max(row.server_wins || 0, seedWins), Math.max(row.server_coins || 0, seedCoins),
          botWins, botCoins, row.name
        );
      } else {
        this.sql().exec(
          'UPDATE entries SET server_wins = server_wins + ?, server_coins = server_coins + ? WHERE name = ?',
          won, coins, row.name
        );
      }
      const fresh = this.rowByName(row.name);
      if (fresh) this.syncTotals(fresh);
      return json({ ok: true });
    }
    // Backfill read (Part A): raw server/bot split of one row, for the
    // admin-app backfill flow. Binding-only, like every /internal/* route.
    if (path === '/internal/row' && request.method === 'GET') {
      const playerId = Math.floor(Number(url.searchParams.get('playerId')));
      if (!Number.isFinite(playerId) || playerId <= 0) return json({ error: 'playerId required' }, 400);
      const row = this.rowByPlayerId(playerId);
      if (!row) return json({ error: 'no board row for playerId ' + playerId }, 404);
      return json({
        playerId: row.player_id, name: row.name,
        serverWins: row.server_wins || 0, serverCoins: row.server_coins || 0,
        botWins: row.bot_wins || 0, botCoins: row.bot_coins || 0,
        seeded: row.seeded ? 1 : 0, legacy: row.legacy ? 1 : 0,
      });
    }
    // Backfill write (Part A): set server_coins to the all-weeks
    // weekly_stats SUM. Guards live in backfillRow() — any refusal is
    // a 400 and nothing is written. Binding-only.
    if (path === '/internal/backfill' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const playerId = Math.floor(Number(body && body.playerId));
      if (!Number.isFinite(playerId) || playerId <= 0) return json({ error: 'playerId required' }, 400);
      try {
        return json(this.backfillRow(playerId, body.serverCoins));
      } catch (e) {
        return json({ error: String((e && e.message) || e) }, 400);
      }
    }
    if (request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'bad json' }, 400);
      }
      const name = String((body && body.name) || '').trim().slice(0, 20);
      if (!name) return json({ error: 'name required' }, 400);
      const playerId = Math.floor(Number(body.playerId));
      const hasPlayer = Number.isFinite(playerId) && playerId > 0;
      const identity = {
        name,
        avatar: body.avatar, photo: cleanPhoto(body),
        frame: FRAMES.includes(body.frame) ? body.frame : null,
        nameColor: typeof body.nameColor === 'string' ? body.nameColor : null,
        title: typeof body.title === 'string' ? body.title : null,
        equipped: cleanEquipped(body.equipped), // Shop (v5.26.3): client identity refresh may carry it
      };

      // ---- bot-game delta (new clients): idempotent per game id.
      if (body.botDelta && typeof body.botDelta === 'object') {
        if (!hasPlayer) return json({ error: 'playerId required for deltas' }, 400);
        const gameId = String(body.gameId || '').slice(0, 64);
        if (!gameId) return json({ error: 'gameId required for deltas' }, 400);
        const seen = this.sql().exec('SELECT game_id FROM bot_reports WHERE game_id = ?', gameId).toArray()[0];
        if (seen) return json({ ok: true, duplicate: true });
        const day = dhakaDay();
        const used = this.sql().exec(
          'SELECT COALESCE(SUM(wins), 0) AS w, COALESCE(SUM(coins), 0) AS c FROM bot_reports WHERE player_id = ? AND day = ?',
          playerId, day
        ).toArray()[0];
        const dWins = Math.min(clampInt(body.botDelta.wins, 0, BOT_POST_WIN_MAX, 0), Math.max(0, BOT_DAY_WIN_CAP - (used ? used.w : 0)));
        const dCoins = Math.min(clampInt(body.botDelta.coins, 0, BOT_POST_COIN_MAX, 0), Math.max(0, BOT_DAY_COIN_CAP - (used ? used.c : 0)));
        this.sql().exec(
          'INSERT INTO bot_reports (game_id, player_id, day, wins, coins) VALUES (?, ?, ?, ?, ?)',
          gameId, playerId, day, dWins, dCoins
        );
        let row = this.ensureRow(playerId, identity);
        if (row) {
          row = this.refreshIdentity(row, identity);
          this.sql().exec(
            'UPDATE entries SET bot_wins = bot_wins + ?, bot_coins = bot_coins + ? WHERE name = ?',
            dWins, dCoins, row.name
          );
          const fresh = this.rowByName(row.name);
          if (fresh) this.syncTotals(fresh);
        }
        return json({ ok: true });
      }

      // ---- identity refresh (new clients): name/photo/frame only.
      if (hasPlayer && body.wins === undefined && body.coinsWon === undefined) {
        const row = this.rowByPlayerId(playerId) || this.rowByName(name);
        if (row) {
          const claimed = this.refreshIdentity(
            row.player_id == null ? (this.ensureRow(playerId, identity) || row) : row,
            identity
          );
          if (claimed) this.syncTotals(claimed);
        }
        return json({ ok: true });
      }

      // ---- legacy cumulative totals (old cached clients): map onto
      // the bot counters as max(existing, posted - server), floored 0.
      // HEARTBEAT-SETTLEMENT AUDIT (v5.26.3) — HOLE FOUND + FIXED:
      // the old code applied the FULL posted total in one call, so a
      // single forged POST {wins, coinsWon: 2,000,000,000} set
      // bot_coins ≈ 2B on any row. Wallet coins were never touched
      // (this is board display only), but the board is the public
      // record. Counter increases are now bounded exactly like the
      // botDelta path: at most BOT_POST_WIN_MAX wins / BOT_POST_COIN_MAX
      // coins per call, and never past the shared Dhaka daily caps.
      // Two more properties, without which the caps could be dodged
      // or a legitimate client inflated:
      //   - DEDUPE: the applied increase is written into bot_reports
      //     under a game id derived from the POSTED cumulative totals
      //     ('legacy-post:<playerId>:<wins>:<coins>'), so the row is
      //     BOTH the daily-ledger entry (the two paths share one daily
      //     budget) AND the replay marker — re-posting the same
      //     cumulative total adds nothing. A capped relative increment
      //     WITHOUT this marker would re-add on every replay (a legit
      //     old client posts the same totals after every match).
      //   - IDENTITY: no playerId -> identity refresh only, no counter
      //     movement (a name-only post is unauthenticated); a row whose
      //     player_id is already set must match the posted playerId, or
      //     no counters move (otherwise a forger could post the victim's
      //     name with a fresh playerId on every call and draw a fresh
      //     daily budget each time — ensureRow's name guard alone does
      //     not stop that, because the conflicting insert returns the
      //     victim's row).
      const wins = clampInt(body.wins, 0, 100000, 0);
      const coins = clampInt(body.coinsWon, 0, 2000000000, 0); // ECONOMY: totals cap 10M -> 2B
      let row = hasPlayer ? this.ensureRow(playerId, identity) : this.rowByName(name);
      if (!row) {
        // Name-only post for an unknown name: record the identity
        // row, but move NO counters without a playerId.
        this.sql().exec(
          `INSERT INTO entries (name, avatar, wins, coins, updated, bot_wins, bot_coins, legacy, photo, frame, name_color, title_key, equipped)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          name, clampInt(body.avatar, 0, 3, 0), 0, 0, Date.now(), 0, 0,
          identity.photo || null, identity.frame || null, identity.nameColor || null, identity.title || null,
          identity.equipped ? JSON.stringify(identity.equipped) : null
        );
        row = this.rowByName(name);
      } else {
        row = this.refreshIdentity(row, identity);
        // Target bot counters from the posted cumulative totals
        // (unchanged math), but only the INCREASE over the current
        // counters can move — inside the per-call + daily caps, and
        // only for the row's own playerId.
        let addWins = 0;
        let addCoins = 0;
        const identityOk = hasPlayer && (row.player_id == null || row.player_id === playerId);
        if (identityOk) {
          const markerId = 'legacy-post:' + playerId + ':' + wins + ':' + coins;
          const seenPost = this.sql().exec(
            'SELECT game_id FROM bot_reports WHERE game_id = ?', markerId
          ).toArray()[0];
          if (!seenPost) {
            const targetBotWins = Math.max(row.bot_wins || 0, wins - (row.server_wins || 0));
            const targetBotCoins = Math.max(row.bot_coins || 0, coins - (row.server_coins || 0));
            const day = dhakaDay();
            const used = this.sql().exec(
              'SELECT COALESCE(SUM(wins), 0) AS w, COALESCE(SUM(coins), 0) AS c FROM bot_reports WHERE player_id = ? AND day = ?',
              playerId, day
            ).toArray()[0];
            addWins = Math.min(
              Math.max(0, targetBotWins - (row.bot_wins || 0)),
              BOT_POST_WIN_MAX, Math.max(0, BOT_DAY_WIN_CAP - (used ? used.w : 0))
            );
            addCoins = Math.min(
              Math.max(0, targetBotCoins - (row.bot_coins || 0)),
              BOT_POST_COIN_MAX, Math.max(0, BOT_DAY_COIN_CAP - (used ? used.c : 0))
            );
            if (addWins > 0 || addCoins > 0) {
              // One row: the applied delta (daily ledger) AND the
              // replay marker for these exact posted totals. No insert
              // when nothing applied, so distinct-total spam after the
              // daily cap is exhausted cannot grow the table.
              this.sql().exec(
                'INSERT INTO bot_reports (game_id, player_id, day, wins, coins) VALUES (?, ?, ?, ?, ?)',
                markerId, playerId, day, addWins, addCoins
              );
            }
          }
        }
        this.sql().exec(
          'UPDATE entries SET bot_wins = bot_wins + ?, bot_coins = bot_coins + ?, legacy = 1 WHERE name = ?',
          addWins, addCoins, row.name
        );
      }
      const fresh = this.rowByName(row.name);
      if (fresh) this.syncTotals(fresh);
      return json({ ok: true });
    }
    if (request.method === 'GET') {
      await this.seedUnseededFromWeekly();
      const entries = this.boardList(20);
      let me = null;
      const meId = Math.floor(Number(url.searchParams.get('me') || request.headers.get('x-player-id')));
      if (Number.isFinite(meId) && meId > 0) {
        const mine = this.rowByPlayerId(meId);
        if (mine) {
          const myWins = (mine.server_wins || 0) + (mine.bot_wins || 0);
          const myCoins = (mine.server_coins || 0) + (mine.bot_coins || 0);
          const ahead = this.sql().exec(
            `SELECT COUNT(*) AS n FROM entries
             WHERE (server_coins + bot_coins) > ? OR ((server_coins + bot_coins) = ? AND (server_wins + bot_wins) > ?)`,
            myCoins, myCoins, myWins
          ).toArray()[0];
          me = { playerId: meId, rank: (ahead ? ahead.n : 0) + 1, wins: myWins, coinsWon: myCoins,
            // Shop (v5.26.3): the caller's own stored equipped map.
            equipped: parseEquipped(mine.equipped) };
        }
      }
      await this.enrichAcctWins(entries, me);
      return json({ entries, me });
    }
    return json({ error: 'method not allowed' }, 405);
  }
}
