/*
 * UNO Adda — MatchmakerDO (singleton).
 *
 * Live-human matchmaking for Quick Match and Go Wild. One queue per
 * pool, keyed by an exact pool string:
 *   'quick:<tier>' | 'hardcore:<tier>' | 'wild' | 'ranked' | 'division'
 *   where <tier> is one of the admin-configured stake tiers.
 * STRICT isolation is structural: queues live in separate arrays and a
 * table is only ever formed from entries of the SAME array, so a
 * player searching one slot/tier can never land with another.
 *
 * FLEXIBLE TABLES (2026-11-22): a ticket carries maxSize (2–12, picked
 * on the client's player-count page; absent = 2, the legacy pair
 * default). Waiting entries group into FORMING TABLES per pool, FIFO:
 * a table's target size is the maxSize of its earliest member, and any
 * later arrival may join it (starting smaller than your max is always
 * acceptable). A table starts when
 *   (a) it reaches its target size — immediately; or
 *   (b) TABLE_START_MS (default 12s) passed since its first member
 *       arrived and it has ≥2 members — it starts with whoever is in.
 *
 * STAKE SPEC (owner, 2026-11-24) overrides the above for the coin
 * pools (quick/hardcore): pools exist only for the admin-configured
 * stake tiers (defaults 50,000…100,000,000 — the admin's live list), tables key by seat count too
 * (an entry joins only a table whose target equals its own maxSize),
 * and trigger (b) never fires — a stake match starts ONLY when the
 * room is full at the selected seat count. Wild keeps (a)+(b).
 * A lone player still unmatched at the entry TTL (env
 * MATCH_TIMEOUT_MS, default 40s) gets the existing match_timeout /
 * not-found flow. If a member disconnects before the start, they leave
 * the table; a table falling to one member dissolves and that member
 * returns to waiting with their ORIGINAL arrival time.
 *
 * Flow: client opens a socket to /ws-match and sends
 *   { type: 'find_match', pool, session, avatar, maxSize }
 * The account identity is resolved through the AccountsDO exactly like
 * the room layer does (guests cannot queue). Members get live
 * { type: 'queue_update', count, target } pushes as their table fills.
 * On start the matchmaker mints a room code, reserves one seat per
 * member in that room's GameRoom DO (POST /reserve with a one-time
 * join ticket per player), and tells each client
 *   { type: 'matched', code, ticket, pool, players, opponent, pot }
 * The clients then join /ws/<CODE> with their ticket; the room claims
 * the reserved seat and auto-starts once everyone is in. No coins move
 * here — Quick stakes are deducted by the clients at match start; the
 * pot is stake × members. Below 5 seats the winner takes the whole
 * pot; at 5+ seats it splits 60/40 between the 1st and 2nd finishers
 * (owner spec 2026-11-24, scope corrected 2026-11-24 ~21:57).
 *
 * Queue entries + tables are persisted (without sockets) so an
 * eviction does not silently drop searching players; sockets rebind
 * from hibernation attachments on wake.
 */

// v5.26.8 (owner order 2026-11-27): +4 Wild Draw Four challenge REMOVED —
// no pool may create a room with challenge enabled.
const POOL_RULES = {
  quick: { stacking: true, challenge: false, allWild: false },
  wild: { stacking: true, challenge: false, allWild: true },
  ranked: { stacking: true, challenge: false, allWild: false }, // Build 3: 1v1 ladder queue
  division: { stacking: true, challenge: false, allWild: false }, // Division: 1v1 ladder, no stake
  // Build 4: hardcore quick — no hints, 15s turns, doubled stake/pot
  // (the doubling is applied in startTable, not in the pool string).
  hardcore: { stacking: true, challenge: false, allWild: false, hardcore: true, timerSec: 15 },
};
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function randomCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = '';
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function clampSize(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return 2; // legacy senders: the classic pair
  return Math.min(12, Math.max(2, n));
}

// Shop (v5.26.3): normalize an equipped map from /resolve — a plain
// {slot:key} object, {} for anything else (older payloads, guests).
function equippedOf(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

// Stake tiers (owner spec, 2026-11-24): quick/hardcore pools exist
// ONLY for the admin app's stored tier list (AccountsDO setting
// 'stake_tiers', served via /internal/settings). This constant mirrors
// ADMIN_APP_STAKE_DEFAULTS in accounts.js and is the fallback until
// the first settings read lands (and for validating a restored queue
// whose tiers were never persisted).
const STAKE_TIER_DEFAULTS = [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000]; // v5.22 hotfix: mirrors the admin's live list — 50k is the lowest live tier, dead 500/1k/5k/10k tiers removed

// -> { kind: 'quick', bet } | { kind: 'wild', bet: 0 } | { kind: 'ranked', bet: 0 }
//    | { kind: 'hardcore', bet } (bet = the BASE tier; the room stake is 2×) | null
function parsePool(pool, tiers) {
  if (pool === 'wild') return { kind: 'wild', bet: 0 };
  if (pool === 'ranked') return { kind: 'ranked', bet: 0 };
  if (pool === 'division') return { kind: 'division', bet: 0 };
  const list = Array.isArray(tiers) && tiers.length ? tiers : STAKE_TIER_DEFAULTS;
  const m = /^quick:(\d+)$/.exec(String(pool || ''));
  if (m && list.includes(Number(m[1]))) return { kind: 'quick', bet: Number(m[1]) };
  const h = /^hardcore:(\d+)$/.exec(String(pool || ''));
  if (h && list.includes(Number(h[1]))) return { kind: 'hardcore', bet: Number(h[1]) };
  return null;
}

function isStakePool(pool, tiers) {
  const p = parsePool(pool, tiers);
  return !!p && (p.kind === 'quick' || p.kind === 'hardcore');
}

export class MatchmakerDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.queues = new Map();   // pool -> [entry] (arrival order)
    this.tables = new Map();   // tableId -> { id, pool, target, createdAt, members: [entryId], starting }
    // (maintenance is read fresh per find_match — see maintenanceOn())
    this.entryWs = new Map();  // entryId -> WebSocket (live attachments)
    this.seq = 0;
    this.tiers = null;         // admin stake tiers, refreshed per find_match

    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get('mmqueue');
      this.tiers = saved && Array.isArray(saved.tiers) && saved.tiers.length ? saved.tiers : null;
      if (saved && Array.isArray(saved.entries)) {
        for (const e of saved.entries) {
          if (!parsePool(e.pool, this.tiers)) continue;
          e.maxSize = clampSize(e.maxSize);
          e.arrivedAt = e.arrivedAt || (e.deadline ? e.deadline - this.ttlMs() : Date.now());
          e.tableId = e.tableId || null;
          if (!this.queues.has(e.pool)) this.queues.set(e.pool, []);
          this.queues.get(e.pool).push(e);
        }
        if (Array.isArray(saved.tables)) {
          for (const t of saved.tables) {
            if (t && t.id && parsePool(t.pool, this.tiers)) {
              this.tables.set(t.id, { id: t.id, pool: t.pool, target: clampSize(t.target), createdAt: t.createdAt || Date.now(), members: [], starting: false });
            }
          }
        }
        this.seq = saved.seq || 0;
      }
      for (const ws of ctx.getWebSockets()) {
        const att = ws.deserializeAttachment();
        if (att && att.mmEntryId) this.entryWs.set(att.mmEntryId, ws);
      }
      // Entries whose socket is gone are dead weight — drop them, and
      // rebuild table membership from the surviving entries.
      let changed = false;
      for (const [pool, arr] of this.queues) {
        const alive = arr.filter((e) => this.entryWs.has(e.id));
        if (alive.length !== arr.length) { this.queues.set(pool, alive); changed = true; }
      }
      for (const t of this.tables.values()) {
        const inPool = this.queues.get(t.pool) || [];
        t.members = inPool.filter((e) => e.tableId === t.id).map((e) => e.id);
        if (!t.members.length) this.tables.delete(t.id);
      }
      if (changed) await this.persist();
      this.scheduleAlarm();
    });
  }

  ttlMs() {
    const n = Number(this.env && this.env.MATCH_TIMEOUT_MS);
    return n > 0 ? n : 40000;
  }

  // How long a forming table may wait for its target before starting
  // with whoever is in (≥2). 12s in production; tests shrink it.
  tableStartMs() {
    const n = Number(this.env && this.env.TABLE_START_MS);
    return n > 0 ? n : 12000;
  }

  async persist() {
    const entries = [];
    for (const arr of this.queues.values()) {
      for (const e of arr) {
        entries.push({
          id: e.id, pool: e.pool, phone: e.phone, playerId: e.playerId,
          name: e.name, photo: e.photo, avatar: e.avatar, wins: e.wins || 0,
          cardSkin: e.cardSkin || 'classic', avatarFrame: e.avatarFrame || 'none', // Build 4
          equipped: e.equipped || {}, // Shop (v5.26.3): survives eviction-restore with the entry
          division: Number.isInteger(e.division) ? e.division : 9, // Division pairing band
          divisionRating: Number.isInteger(e.divisionRating) ? e.divisionRating : null,
          deadline: e.deadline, maxSize: e.maxSize, arrivedAt: e.arrivedAt, tableId: e.tableId || null,
        });
      }
    }
    const tables = [...this.tables.values()].map((t) => ({
      id: t.id, pool: t.pool, target: t.target, createdAt: t.createdAt,
    }));
    try { await this.ctx.storage.put('mmqueue', { entries, tables, seq: this.seq, tiers: this.tiers }); } catch { /* best-effort */ }
  }

  earliestDeadline() {
    let min = null;
    for (const arr of this.queues.values()) {
      for (const e of arr) {
        if (min === null || e.deadline < min) min = e.deadline;
        if (e.pool === 'division') {
          // Pairing bands widen with wait time — wake up to re-pair.
          for (const at of [e.arrivedAt + this.divisionWidenMs(), e.arrivedAt + this.divisionAnyMs()]) {
            if (at > Date.now() && (min === null || at < min)) min = at;
          }
        }
      }
    }
    for (const t of this.tables.values()) {
      if (t.members.length >= 2) {
        const at = t.createdAt + this.tableStartMs();
        if (at > Date.now() && (min === null || at < min)) min = at;
      }
    }
    return min;
  }

  scheduleAlarm() {
    const at = this.earliestDeadline();
    try {
      if (at !== null) this.ctx.storage.setAlarm(at);
      else this.ctx.storage.deleteAlarm();
    } catch { /* registration heals on the next event */ }
  }

  async alarm() {
    const now = Date.now();
    const expired = [];
    const touchedPools = new Set();
    for (const [pool, arr] of this.queues) {
      for (const e of [...arr]) {
        if (e.deadline <= now) { expired.push(e); touchedPools.add(pool); }
      }
    }
    for (const e of expired) {
      this.removeEntry(e.id);
      const ws = this.entryWs.get(e.id);
      this.entryWs.delete(e.id);
      if (ws) {
        try { ws.serializeAttachment({}); } catch { /* gone */ }
        this.sendRaw(ws, { type: 'match_timeout', pool: e.pool });
      }
    }
    // Trigger (b): tables old enough start with whoever is in them.
    // Division has no tables — its alarm exists to widen pairing bands,
    // so it regroups whenever anyone is waiting there.
    const alarmPools = new Set([...touchedPools, ...[...this.tables.values()].map((t) => t.pool)]);
    if ((this.queues.get('division') || []).length) alarmPools.add('division');
    for (const pool of alarmPools) {
      await this.regroup(pool);
    }
    await this.persist();
    this.scheduleAlarm();
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected a websocket upgrade', { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  sendRaw(ws, obj) {
    if (!ws) return;
    try { ws.send(JSON.stringify(obj)); } catch { /* socket is gone */ }
  }

  sendError(ws, message) {
    this.sendRaw(ws, { type: 'error', message });
  }

  // Remove an entry from its table (if any). A table falling to one
  // member dissolves: the survivor returns to unassigned waiting with
  // their original arrival time (regroup founds their new table).
  detachFromTable(entry) {
    if (!entry || !entry.tableId) return;
    const t = this.tables.get(entry.tableId);
    entry.tableId = null;
    if (!t) return;
    t.members = t.members.filter((id) => id !== entry.id);
    if (t.members.length <= 1) {
      for (const id of t.members) {
        for (const arr of this.queues.values()) {
          const m = arr.find((e) => e.id === id);
          if (m) m.tableId = null;
        }
      }
      this.tables.delete(t.id);
    }
  }

  removeEntry(entryId) {
    for (const [pool, arr] of this.queues) {
      const i = arr.findIndex((e) => e.id === entryId);
      if (i >= 0) {
        const [entry] = arr.splice(i, 1);
        this.detachFromTable(entry);
        return pool;
      }
    }
    return null;
  }

  removeSocketEntries(ws) {
    const att = ws.deserializeAttachment();
    if (att && att.mmEntryId) {
      const pool = this.removeEntry(att.mmEntryId);
      this.entryWs.delete(att.mmEntryId);
      return pool;
    }
    return null;
  }

  async resolveAccount(token) {
    if (typeof token !== 'string' || !token || !this.env.ACCOUNTS) return null;
    try {
      const stub = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
      const res = await stub.fetch('https://accounts.internal/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async webSocketMessage(ws, message) {
    let msg;
    try {
      msg = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message));
    } catch {
      return this.sendError(ws, 'Bad message');
    }
    try {
      // Heartbeat for the client matchmaker watchdog (MM_HB): a bare
      // liveness reply — no queue/state change, no persist, no alarm.
      // Before this, a ping fell through to the unknown-type error and
      // the client had to treat that error as liveness.
      if (msg.type === 'ping') this.sendRaw(ws, { type: 'pong' });
      else if (msg.type === 'find_match') await this.findMatch(ws, msg);
      else if (msg.type === 'cancel_queue') {
        const pool = this.removeSocketEntries(ws);
        if (pool) await this.regroup(pool);
        await this.persist();
        this.scheduleAlarm();
      } else {
        this.sendError(ws, 'Unknown message: ' + msg.type);
      }
    } catch (e) {
      this.sendError(ws, 'Server error: ' + e.message);
    }
  }

  async webSocketClose(ws) {
    // Disconnect while queueing removes the entry (and shrinks its
    // forming table — the survivors keep waiting).
    const pool = this.removeSocketEntries(ws);
    if (pool) await this.regroup(pool);
    await this.persist();
    this.scheduleAlarm();
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  // Settings via the AccountsDO. Read FRESH on every find_match
  // (one DO-to-DO fetch per queue join is cheap, and it makes an admin
  // flipping maintenance — or editing the stake tiers — take effect
  // immediately). A failed read returns null: maintenance defaults to
  // off (same contract as rooms) and the tier list keeps its
  // last-known value.
  async fetchSettings() {
    try {
      const stub = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
      const res = await stub.fetch('https://accounts.internal/internal/settings');
      if (res.ok) return await res.json();
    } catch { /* defaults apply */ }
    return null;
  }

  async maintenanceOn() {
    const data = await this.fetchSettings();
    return !!(data && data.maintenance);
  }

  async findMatch(ws, msg) {
    // Refresh the admin stake tiers first: pool validation below is
    // only as current as this list.
    const settings = await this.fetchSettings();
    if (settings && Array.isArray(settings.stakeTiers) && settings.stakeTiers.length) {
      this.tiers = settings.stakeTiers;
    }
    const parsed = parsePool(msg.pool, this.tiers);
    if (!parsed) return this.sendError(ws, 'Unknown matchmaking pool');
    if (!msg.session) return this.sendError(ws, 'Log in to play live matches');
    const account = await this.resolveAccount(msg.session);
    if (!account) return this.sendError(ws, 'Session expired — please log in again');
    if (account.banned) return this.sendError(ws, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে');
    if (settings && settings.maintenance) return this.sendError(ws, 'সার্ভার রক্ষণাবেক্ষণ চলছে, কিছুক্ষণ পরে আবার চেষ্টা করুন');

    // One queue slot per player and per socket: re-queueing replaces
    // any previous entry (this is also what "Try again" relies on).
    this.removeSocketEntries(ws);
    for (const arr of this.queues.values()) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].phone === account.phone) {
          const [old] = arr.splice(i, 1);
          this.detachFromTable(old);
          this.entryWs.delete(old.id);
        }
      }
    }

    const av = Number(msg.avatar);
    const entry = {
      id: 'q' + (++this.seq) + '-' + randomHex(4),
      pool: msg.pool,
      phone: account.phone,
      playerId: account.playerId,
      name: String(account.name || 'Player').slice(0, 20),
      photo: account.photo || null,
      wins: Number.isInteger(account.wins) ? account.wins : 0,
      avatar: Number.isInteger(av) && av >= 0 && av <= 3 ? av
        : (Number.isInteger(account.avatar) ? account.avatar : null),
      deadline: Date.now() + this.ttlMs(),
      maxSize: (parsed.kind === 'ranked' || parsed.kind === 'division') ? 2 : clampSize(msg.maxSize), // ranked/division are always 1v1 duels
      division: Number.isInteger(account.division) ? account.division : 9, // Division pairing band
      divisionRating: Number.isInteger(account.divisionRating) ? account.divisionRating : null,
      winStreak: Number.isInteger(account.winStreak) ? account.winStreak : 0, // Build 3: bounty
      mutedUntil: Number.isInteger(account.mutedUntil) ? account.mutedUntil : 0,
      cardSkin: typeof account.cardSkin === 'string' ? account.cardSkin : 'classic', // Build 4
      avatarFrame: typeof account.avatarFrame === 'string' ? account.avatarFrame : 'none',
      equipped: equippedOf(account.equipped), // Shop (v5.26.3): rides the queue entry into the reserve
      arrivedAt: Date.now(),
      tableId: null,
    };
    if (!this.queues.has(entry.pool)) this.queues.set(entry.pool, []);
    this.queues.get(entry.pool).push(entry);
    this.entryWs.set(entry.id, ws);
    ws.serializeAttachment({ mmEntryId: entry.id });
    await this.regroup(entry.pool);
  }

  // Division pairing bands widen with wait: same division first,
  // then ±1, then anyone. Thresholds scale with the queue TTL so the
  // production feel (20s / ~30s of a 40s TTL) and the shrunken test
  // TTL both exercise the same ladder.
  divisionWidenMs() { return Math.min(20000, Math.floor(this.ttlMs() * 0.5)); }
  divisionAnyMs() { return Math.min(30000, Math.floor(this.ttlMs() * 0.75)); }

  // Division regroup: strict 1v1 pairing, no forming tables. Oldest
  // waiter picks first; each entry pairs at most once per pass.
  async regroupDivision() {
    const pool = 'division';
    const arr = (this.queues.get(pool) || []).slice().sort((a, b) => a.arrivedAt - b.arrivedAt);
    const now = Date.now();
    const used = new Set();
    for (const e of arr) {
      if (used.has(e.id) || !this.entryWs.has(e.id)) continue;
      const others = arr.filter((o) => o.id !== e.id && !used.has(o.id) && this.entryWs.has(o.id));
      if (!others.length) continue;
      const waited = now - e.arrivedAt;
      let partner = others.find((o) => o.division === e.division) || null;
      if (!partner && waited >= this.divisionWidenMs()) {
        partner = others.find((o) => Math.abs((o.division || 9) - (e.division || 9)) <= 1) || null;
      }
      if (!partner && waited >= this.divisionAnyMs()) partner = others[0];
      if (!partner) continue;
      used.add(e.id); used.add(partner.id);
      const table = {
        id: 't' + (++this.seq) + '-' + randomHex(3),
        pool, target: 2, createdAt: Math.min(e.arrivedAt, partner.arrivedAt),
        members: [e.id, partner.id], starting: false,
      };
      this.tables.set(table.id, table);
      await this.startTable(table);
    }
    this.sendQueueUpdates(pool);
    await this.persist();
    this.scheduleAlarm();
  }

  tablesOf(pool) {
    return [...this.tables.values()]
      .filter((t) => t.pool === pool)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  // Group a pool's waiting entries into forming tables (FIFO), then
  // start every table whose trigger fired, then push queue updates.
  async regroup(pool) {
    if (pool === 'division') return this.regroupDivision();
    const arr = this.queues.get(pool) || [];
    const byId = new Map(arr.map((e) => [e.id, e]));
    // Prune tables whose members all vanished.
    for (const t of this.tablesOf(pool)) {
      t.members = t.members.filter((id) => byId.has(id));
      if (!t.members.length && !t.starting) this.tables.delete(t.id);
    }
    // Assign unassigned entries: oldest open table first, else found a
    // new table whose target is THIS entry's maxSize.
    // STAKE POOLS (owner spec, 2026-11-24): pools key by mode + stake +
    // seat count — an entry may only join a table whose target equals
    // the seat count THEY picked, so a 6-seat searcher waits for five
    // more 6-seat searchers at the same stake, never a smaller table.
    const stakePool = isStakePool(pool, this.tiers);
    for (const e of arr) {
      if (e.tableId && this.tables.has(e.tableId)) continue;
      e.tableId = null;
      const open = this.tablesOf(pool).find((t) => !t.starting && t.members.length < t.target
        && (!stakePool || t.target === e.maxSize));
      if (open) {
        open.members.push(e.id);
        e.tableId = open.id;
      } else {
        const t = {
          id: 't' + (++this.seq) + '-' + randomHex(3),
          pool, target: e.maxSize, createdAt: e.arrivedAt,
          members: [e.id], starting: false,
        };
        this.tables.set(t.id, t);
        e.tableId = t.id;
      }
    }
    // Start triggers: (a) target reached; (b) old enough with ≥2.
    // STAKE POOLS: trigger (b) is GONE — a stake match starts only
    // when the room is FULL at the selected seat count (owner spec).
    // Wild keeps the flexible grace start; ranked targets are 2, so
    // (b) could never fire below full there anyway.
    const now = Date.now();
    for (const t of this.tablesOf(pool)) {
      if (t.starting || !this.tables.has(t.id)) continue;
      if (t.members.length >= t.target || (!stakePool && t.members.length >= 2 && now - t.createdAt >= this.tableStartMs())) {
        await this.startTable(t);
      }
    }
    this.sendQueueUpdates(pool);
    await this.persist();
    this.scheduleAlarm();
  }

  sendQueueUpdates(pool) {
    const arr = this.queues.get(pool) || [];
    for (const e of arr) {
      const ws = this.entryWs.get(e.id);
      if (!ws) continue;
      const t = e.tableId ? this.tables.get(e.tableId) : null;
      this.sendRaw(ws, {
        type: 'queue_update', pool,
        count: t ? t.members.length : 1,
        target: t ? t.target : e.maxSize,
      });
    }
  }

  // Start one forming table: reserve one seat per member in a fresh
  // room and deliver each member their ticket + the full roster.
  async startTable(table) {
    const arr = this.queues.get(table.pool) || [];
    const members = table.members.map((id) => arr.find((e) => e.id === id)).filter(Boolean);
    if (members.length < 2) return;
    table.starting = true;
    const parsed = parsePool(table.pool, this.tiers);
    // v5.22: hoisted above the reserve loop — both the roomBet line
    // inside the loop and the pot line below it read maxTier; a
    // `const` declared inside the loop body is invisible outside it
    // (ReferenceError broke every hardcore table).
    const maxTier = Math.max(...(Array.isArray(this.tiers) && this.tiers.length ? this.tiers : STAKE_TIER_DEFAULTS));

    let reserved = null;
    for (let attempt = 0; attempt < 3 && !reserved; attempt++) {
      const code = randomCode();
      const players = members.map((e) => ({
        ticket: randomHex(16),
        name: e.name, photo: e.photo, avatar: e.avatar, wins: e.wins || 0,
        phone: e.phone, playerId: e.playerId,
        winStreak: e.winStreak || 0, mutedUntil: e.mutedUntil || 0,
        cardSkin: e.cardSkin || 'classic', avatarFrame: e.avatarFrame || 'none', // Build 4
        equipped: e.equipped || {}, // Shop (v5.26.3): reserve carries the map onto the room seat
      }));
      // Build 4: hardcore stakes are doubled at the room — the pool
      // string carries the base tier, the room's bet is 2× — but the
      // owner rule caps the room bet at the max configured tier:
      // 100M stays the max even in hardcore (v5.22). maxTier is
      // declared above the loop — it is read here and by the pot line
      // after the loop.
      const roomBet = parsed.kind === 'hardcore' ? Math.min(parsed.bet * 2, maxTier) : parsed.bet;
      try {
        const stub = this.env.GAME_ROOM.get(this.env.GAME_ROOM.idFromName(code));
        const res = await stub.fetch('https://room.internal/reserve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: parsed.kind,
            bet: roomBet,
            rules: POOL_RULES[parsed.kind],
            players,
          }),
        });
        if (res.ok) reserved = { code, players };
        // 409 = code collision with a live room: mint another code.
      } catch { /* fall through to the next attempt */ }
    }

    this.tables.delete(table.id);
    for (const e of members) this.removeEntry(e.id);

    if (!reserved) {
      // Could not create the room — drop the members with an error
      // rather than leaving them queued against a broken room.
      for (const e of members) {
        const ws = this.entryWs.get(e.id);
        this.entryWs.delete(e.id);
        if (ws) this.sendError(ws, 'Could not create the match room — please try again');
      }
      return;
    }

    const pub = members.map((e) => ({ name: e.name, photo: e.photo, avatar: e.avatar, wins: e.wins || 0, playerId: e.playerId,
      equipped: e.equipped || {} })); // Shop (v5.26.3): the matched screen shows the items too
    members.forEach((e, i) => {
      const ws = this.entryWs.get(e.id);
      this.entryWs.delete(e.id);
      if (ws) {
        try { ws.serializeAttachment({}); } catch { /* gone */ }
        const opp = members.find((m) => m.id !== e.id) || members[0];
        this.sendRaw(ws, {
          type: 'matched', code: reserved.code, ticket: reserved.players[i].ticket, pool: table.pool,
          players: pub.map((p, j) => ({ ...p, you: members[j].id === e.id })),
          opponent: { name: opp.name, photo: opp.photo, avatar: opp.avatar, wins: opp.wins || 0, playerId: opp.playerId,
            equipped: opp.equipped || {} }, // Shop (v5.26.3)
          pot: parsed.kind === 'quick' ? parsed.bet * members.length
            : parsed.kind === 'hardcore' ? Math.min(parsed.bet * 2, maxTier) * members.length : 0,
          hardcore: parsed.kind === 'hardcore',
        });
      }
    });
  }
}
