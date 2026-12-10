/*
 * UNO Adda — GameRoom Durable Object.
 *
 * One instance per room, addressed by room code (idFromName(code)). This is
 * the Node server.js room layer re-hosted on a Durable Object:
 *
 * - All game rules still live in game.js (imported unchanged).
 * - Sockets use the WebSocket Hibernation API (ctx.acceptWebSocket), so a
 *   room's connections survive the object being evicted from memory.
 * - Room state is plain JSON (the Node version kept it in a Map), so it is
 *   persisted to DO storage after every change and restored on wake —
 *   rooms now survive eviction, which the Node process never could.
 * - Node's setTimeout turn/bot timers and the setInterval UNO-catch sweep
 *   become one Durable Object alarm, always set to the earliest pending
 *   deadline. Alarms are durable: they fire even after eviction.
 *
 * The wire protocol (message types, snapshot shape) is identical to the
 * Node version; the client only changed its socket URL.
 */
import * as G from './game.js';

const BOT_NAMES = ['Bot Rafi', 'Bot Nila', 'Bot Tanu'];
const REACTION_EMOJIS = ['😂', '😮', '😡', '👏', '❤️', '🎉'];
// Build 4: table stickers (bigger, slower-rate cousins of reactions)
// and the winner's celebration emotes on the result screen.
const STICKERS = ['👍', '🔥', '😂', '😭', '😡', '😎', '❤️', '🎉'];
const WIN_EMOTES = ['🎉', '👑', '😎', '🔥', '💪', '😂', '🙏', '😭'];
const REPLAY_FRAME_CAP = 200;
const DIVISION_MATCH_MS = 10 * 60 * 1000; // Division: 10-minute match clock
// v5.26.3 resume (P1, server-side): grace windows on an UNEXPECTED
// socket drop. A bot game freezes its timers while its only human is
// away; friend/quick/wild games and waiting rooms get the same window
// (other humans keep playing, AFK covers the empty seat). Division is
// EXCLUDED by owner rule — disconnect = loss immediately, no grace,
// ever (see webSocketClose). Env overrides exist for tests only.
const RESUME_GRACE_BOT_MS = 120000;      // bot games, timers paused
const RESUME_GRACE_LIVE_MS = 120000;     // friend / quick / wild, playing
const RESUME_GRACE_WAITING_MS = 60000;   // any waiting room
const RESUME_TOMBSTONE_MS = 30 * 60 * 1000; // finished-match result kept after destroy (v5.26.6 FIX B: was 10 min — the M2-4r winner-A reprobe landed 15 min after the finish, past the TTL, and got room_gone for a match that HAD finished; 30 min covers a late rejoin with margin. Storage cost is one small JSON per room code; a fresh room under the same code still supersedes it, and UNO_TOMBSTONE_MS still overrides.)
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// A chosen character avatar is an int 0..3; anything else (including a
// missing/null field from an older client) means "not chosen" -> null,
// and snapshots fall back to the seat index for that seat.
function validAvatar(a) {
  if (a === null || a === undefined) return null;
  const n = Number(a);
  return Number.isInteger(n) && n >= 0 && n <= 3 ? n : null;
}

// Shop REMOVED (v5.26.7): equipped is ALWAYS {} now — no shop item
// is ever applied to a seat, whatever the source payload carries.
// (shop_owned / shop_equipped ROWS are deliberately left in the DB:
// the refund migration reads them. Nothing here deletes them.)
function equippedOf(v) {
  return {};
}

// ------------------------------------------------------------ Level system (v5.19, owner spec 2026-11-25)
// XP per finished match, computed here from the authoritative match
// state (the AccountsDO only stores what it is told, idempotently):
//   finish 20 + win 30 (Division 40, tournament 100) + 2nd place in a
//   5+ seat event 15 — the subtotal is multiplied by the stake
//   multiplier (free x1, 50k x5, 100k x6, 500k x8, 1M x10, 10M x12,
//   50M x15, 100M x20); bot matches pay the base at HALF with NO stake
//   multiplier; +10 per round won in a multi-round match is added
//   FLAT after the multiplier (a single-round match has no separate
//   round-win bonus — the win IS the round); leaving mid-match = 0.
// A 1M-stake win is (20+30)x10 = 500 XP, exactly as specced. The
// first match of the day (+25) is added server-side by the AccountsDO.
export const STAKE_XP_MULT = { 0: 1, 500: 2, 1000: 3, 5000: 4, 10000: 5, 50000: 5, 100000: 6, 500000: 8, 1000000: 10, 10000000: 12, 50000000: 15, 100000000: 20 }; // v5.22: 50k x5 added (tier audit — the lowest live tier earned free-tier XP); 10M/50M/100M multipliers are Muse's numbers — owner may adjust
export function xpForMatch({ mode, bet = 0, hasBots = false, won = false, rank = null, roundsWon = 0, left = false } = {}) {
  if (left) return 0;
  const winBonus = mode === 'division' ? 40 : mode === 'tournament' ? 100 : 30;
  const base = 20 + (won ? winBonus : 0) + (rank === 2 ? 15 : 0);
  const xp = hasBots ? Math.floor(base / 2) : base * (STAKE_XP_MULT[bet] || 1);
  return xp + Math.max(0, Math.floor(roundsWon) || 0) * 10;
}

// Stake-rail hotfix (v5.22, owner incident 2026-11-25): the room-bet
// cap follows the ADMIN's configured tiers (cap = max tier, 100M
// now) — it must never be hard-coded. STAKE_CAP_FALLBACK only guards
// the clamp itself: room creation with a nonzero bet now FAILS FAST
// when the tier list cannot be read (see validateBet) instead of
// silently capping at 2,000,000 — the silent 2M cap is exactly the
// owner's incident ("১০০M সিলেক্ট করি, ২M দেয়") and must never
// reproduce. The client deducts the ACTUAL room bet, so deduction
// and pot can never disagree.
const STAKE_CAP_FALLBACK = 2000000;
function clampBet(v, cap) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return 0;
  const c = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : STAKE_CAP_FALLBACK;
  return Math.min(c, Math.max(0, n));
}

// Pure tier-membership check (v5.22, tier audit): a room bet must be
// 0 (free) or an exact member of the admin tier list — clamping alone
// accepts a forged off-tier bet (e.g. 75,000), which would earn x1 XP
// (no STAKE_XP_MULT entry) and break the stake ladder. An omitted bet
// (undefined/null/'') is free — the client omits bet for free bot games
// and free/tournament friend rooms, so it must stay accepted. `tiers`
// null/empty means the settings could not be read: a nonzero bet is
// never accepted then (the caller refuses with an error, never guesses).
export function isTierBet(bet, tiers) {
  if (bet === undefined || bet === null || bet === '') return true;
  const n = Math.floor(Number(bet));
  if (!Number.isFinite(n) || n < 0) return false;
  if (n === 0) return true;
  if (!Array.isArray(tiers) || !tiers.length) return false;
  return tiers.includes(n);
}

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export class GameRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.room = null;          // the room object (same shape as Node's)
    this.seatSeq = 0;
    this.pendingBotAt = null;  // timestamp: when the current bot should act
    this.pendingAfkAt = null;  // timestamp: when an AFK human auto-plays (Build 4)
    this.nextCatchAt = null;   // timestamp: next bot UNO-catch sweep
    this.unoWindow = null;     // HARD-FINISH: { seatId, at } — open UNO-call window
    this.botUno = null;        // HARD-FINISH: { seatId, at } — a bot's prompt UNO call (paced rooms, alarm-driven)
    this.botUnoInline = null;  // HARD-FINISH: bot seat that calls UNO inline (fast rooms — the alarm would lose the race against the instant bot chain)
    this.tombstone = null;     // v5.26.3: finished-match result kept 30 min after destroy (see writeTombstone)
    this.sockets = new Map();  // seatId -> WebSocket (live attachments)
    this.specSockets = new Map(); // spectator id -> WebSocket (Phase 1)
    this.chatRate = new Map(); // WebSocket -> last chat ts (1 msg/sec)
    this.reactRate = new Map(); // WebSocket -> last reaction ts
    this.stickerRate = new Map(); // WebSocket -> last sticker ts (Build 4)
    this.botChain = false;     // re-entrancy guard for the inline bot chain
    // Snapshot photo diet: per live socket, the set of seat ids whose
    // photo has already been sent during 'playing'. WeakMap so a dead
    // socket's entry vanishes with it; a reconnect (new socket) gets
    // the photos once more. In-memory only — an eviction simply means
    // one full-photo state per socket again, which is always correct.
    this.photoSentWs = new WeakMap();
    this.settingsCache = null; // { at, maintenance } — admin maintenance flag, 30s TTL

    // Restore persisted state before any event is delivered.
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get('state');
      if (saved && saved.room) {
        this.room = saved.room;
        // Two-winners fields: rounds saved by older builds predate
        // them — default to the classic single-winner shape.
        if (this.room.game && !Array.isArray(this.room.game.finishOrder)) {
          this.room.game.finishOrder = [];
          this.room.game.twoWinners = false;
        }
        if (this.room.game && this.room.game.unoDeadlineSeat === undefined) {
          this.room.game.unoDeadlineSeat = null; // pre-hard-finish save
        }
        this.seatSeq = saved.seatSeq || 0;
        this.pendingBotAt = saved.pendingBotAt || null;
        this.pendingAfkAt = saved.pendingAfkAt || null;
        this.nextCatchAt = saved.nextCatchAt || null;
        this.unoWindow = saved.unoWindow || null;
        this.botUno = saved.botUno || null;
        // v5.26.3 resume: grace + pause state rides the persisted room
        // JSON (see makeRoom); saves predating it get the empty shape.
        if (this.room) {
          if (!this.room.grace || typeof this.room.grace !== 'object') this.room.grace = {};
          if (!('resumePause' in this.room)) this.room.resumePause = null;
        }
      }
      // v5.26.5 FIX 3.5 (cold-DO tombstone): this reload MUST live
      // outside `if (saved && saved.room)` above. destroyRoom writes
      // the tombstone under its own storage key and then deletes
      // 'state', so after an eviction `saved` is null and the old
      // position never ran: a late rejoin inside the 30-minute TTL
      // got 'Room not found' instead of 'match_result', and the
      // tombstone only survived while the DO stayed warm in memory.
      // The tombstone is independent of the live room — load it on
      // every wake. Expired tombstones are dropped lazily on wake.
      const tomb = await ctx.storage.get('tombstone');
      if (tomb && tomb.code && tomb.expiresAt > Date.now()) {
        this.tombstone = tomb;
      } else if (tomb) {
        await ctx.storage.delete('tombstone');
      }
      for (const ws of ctx.getWebSockets()) {
        const att = ws.deserializeAttachment();
        if (att && att.seatId) this.sockets.set(att.seatId, ws);
        if (att && att.specId) this.specSockets.set(att.specId, ws);
      }
      if (this.room) {
        for (const s of this.room.seats) s.connected = this.sockets.has(s.id);
        // Register the PERSISTED deadlines exactly as saved. Do NOT
        // re-derive them here (e.g. via schedule()): when an alarm comes
        // due on an evicted object, the runtime instantiates the object
        // to deliver it, and a constructor registration for a LATER time
        // cancels that very delivery ("alarm handler canceled with
        // requestScheduledAlarm") and defers the game by a full turn
        // clock — or, if the registration is awaited inside
        // blockConcurrencyWhile, wedges the object for good. A persisted
        // deadline in the past simply delivers immediately.
        this.scheduleAlarm();
      }
    });
  }

  // ------------------------------------------------------------ upgrade
  async fetch(request) {
    // Internal DO-to-DO endpoint used by the MatchmakerDO: pre-create a
    // room with both seats reserved for matched live players. Each seat
    // carries a one-time join ticket; the seats can only be claimed by
    // presenting that ticket (see join_room). Not a websocket upgrade.
    const url = new URL(request.url);
    if (url.pathname === '/reserve' && request.method === 'POST') {
      return this.handleReserve(request);
    }
    // Admin control center: the AccountsDO (after verifying the caller
    // is an admin) can force-close this room. Everyone connected gets a
    // room_closed notice, then the room tears down like a host leave.
    if (url.pathname === '/admin-close' && request.method === 'POST') {
      if (this.room) {
        for (const s of this.room.seats) {
          if (!s.isBot) this.sendToSeat(s, { type: 'room_closed', message: 'রুমটি অ্যাডমিন বন্ধ করে দিয়েছেন' });
        }
        await this.destroyRoom(null);
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected a websocket upgrade', { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ------------------------------------------------------------ persistence
  async save() {
    if (!this.room) return;
    await this.ctx.storage.put('state', {
      room: this.room,
      seatSeq: this.seatSeq,
      pendingBotAt: this.pendingBotAt,
      pendingAfkAt: this.pendingAfkAt,
      nextCatchAt: this.nextCatchAt,
      unoWindow: this.unoWindow,
      botUno: this.botUno,
    });
  }

  // The room's lifeline, run at the end of every async entry point:
  // persist state best-effort, then re-register the alarm from the
  // current deadlines. Neither step may throw: a throwing alarm()
  // handler gets its alarm discarded by the runtime once retries run
  // out, and a throwing message handler can roll back the storage
  // writes (including the alarm registration) made earlier in the same
  // invocation — either way the room freezes with everyone still
  // connected. Because EVERY entry point ends here, a registration lost
  // to a failed save heals on the very next event.
  async persistAndArm() {
    try {
      await this.save();
    } catch (e) {
      console.log('UNO Adda: state save failed:', e && e.message);
    }
    try {
      await this.armAlarm();
    } catch (e) {
      console.log('UNO Adda: alarm registration failed:', e && e.message);
    }
  }

  async destroyRoom(notifyMessage) {
    // v5.26.3 tombstone: a finished match leaves its result behind so
    // a late rejoin gets 'match_result' instead of 'Room not found'.
    // The tombstone lives under its own storage key — destroyRoom
    // deletes 'state' below and must never wipe it.
    this.writeTombstone(this.room);
    this.reportRoom('closed');
    if (this.room && notifyMessage) {
      for (const s of this.room.seats) {
        if (!s.isBot) this.sendError(this.sockets.get(s.id), notifyMessage);
      }
    }
    for (const ws of this.sockets.values()) {
      try { ws.serializeAttachment({}); } catch { /* socket already gone */ }
    }
    this.sockets.clear();
    for (const ws of this.specSockets.values()) {
      try { ws.serializeAttachment({}); } catch { /* socket already gone */ }
    }
    this.specSockets.clear();
    this.room = null;
    this.pendingBotAt = null;
    this.pendingAfkAt = null;
    this.nextCatchAt = null;
    this.unoWindow = null;
    this.botUno = null;
    await this.ctx.storage.delete('state');
    await this.ctx.storage.deleteAlarm();
  }

  // ------------------------------------------------------------ v5.26.3 resume (P1)
  // Grace windows, timer pause, and the match-end tombstone.
  // Contract with the client (resumecli): a dropped socket reopens
  // /ws/<code> and sends join_room { code, token, session? }; the
  // server rebinds the seat through the existing token branch (now
  // identity-checked, see join_room) and either returns the live
  // 'state' snapshot, 'room_gone' (room died with no result) or
  // 'match_result' (tombstone: the match finished while the player
  // was away). While a seat is in grace, the other connected seats
  // get { type: 'player_reconnecting', seatId, graceEndsAt }; a live
  // waiting room's partner gets the same notice as
  // { type: 'opponent_reconnecting', ... }.
  graceMs(kind) {
    const envMs = (name, def) => {
      const n = Number(this.env && this.env[name]);
      return n > 0 ? n : def;
    };
    if (kind === 'waiting') return envMs('UNO_GRACE_WAITING_MS', RESUME_GRACE_WAITING_MS);
    if (kind === 'bot') return envMs('UNO_GRACE_BOT_MS', RESUME_GRACE_BOT_MS);
    return envMs('UNO_GRACE_LIVE_MS', RESUME_GRACE_LIVE_MS);
  }

  tombstoneMs() {
    const n = Number(this.env && this.env.UNO_TOMBSTONE_MS);
    return n > 0 ? n : RESUME_TOMBSTONE_MS;
  }

  isBotGame(room) {
    return !!(room && room.seats.some((s) => s.isBot));
  }

  // Earliest active grace deadline in the room, or null (rides every
  // snapshot's room block so clients can show the countdown).
  graceEndsAt(room) {
    if (!room || !room.grace) return null;
    const times = Object.values(room.grace).map((e) => e.expiresAt).filter((t) => Number.isFinite(t));
    return times.length ? Math.min(...times) : null;
  }

  // Open a grace window for one seat. `kind` is 'waiting' (room not
  // started yet) or the playing kind ('bot' | 'live'). The window is
  // what stands between a socket drop and the old instant destroy.
  startGrace(room, seat, kind) {
    if (!room.grace || typeof room.grace !== 'object') room.grace = {};
    const k = kind === 'waiting' ? 'waiting' : (this.isBotGame(room) ? 'bot' : 'live');
    room.grace[seat.id] = { expiresAt: Date.now() + this.graceMs(k), kind: k };
    return room.grace[seat.id];
  }

  clearGrace(room, seat) {
    if (room && room.grace) delete room.grace[seat.id];
  }

  // Freeze every game deadline while the last human is away in grace
  // (bot games: the only human; multi-human games: only when nobody
  // is left connected). Frozen deadlines are timestamps, so they ride
  // persistence and eviction untouched; resumeTimers() shifts the
  // ones schedule() does not re-derive (UNO window, catch sweep).
  pauseTimersForGrace(room) {
    if (room.resumePause) return;
    // v5.26.6 FIX B: NEVER freeze during a finish-out — startRound
    // calls convertGraceToPlaying, which freezes when nobody is
    // connected, and a finish-out by definition has nobody
    // connected. The pre-fix code froze round 2 the moment it
    // started (alarm() then early-returns on resumePause forever):
    // live evidence VN72GY — round 2, AFK human current, turn clock
    // 5+ min overdue, identical state 20 s apart.
    if (room.botFinishOut) return;
    if (!room || room.status !== 'playing' || !room.game || room.game.phase === 'finished') return;
    room.resumePause = {
      since: Date.now(),
      turnRemaining: room.turnEndsAt ? room.turnEndsAt - Date.now() : null,
      botRemaining: this.pendingBotAt ? this.pendingBotAt - Date.now() : null,
      afkRemaining: this.pendingAfkAt ? this.pendingAfkAt - Date.now() : null,
      unoRemaining: this.unoWindow ? this.unoWindow.at - Date.now() : null,
      botUnoRemaining: this.botUno ? this.botUno.at - Date.now() : null,
      catchRemaining: this.nextCatchAt ? this.nextCatchAt - Date.now() : null,
    };
  }

  // A human is back: unfreeze. The turn clock and bot think time are
  // re-derived fresh by schedule() (a returning player gets a full
  // turn clock); the UNO window and catch sweep keep their remaining
  // time, shifted by exactly how long the game was frozen.
  resumeTimers(room) {
    if (!room || !room.resumePause) return;
    const pausedMs = Date.now() - room.resumePause.since;
    if (this.unoWindow) this.unoWindow.at += pausedMs;
    if (this.botUno) this.botUno.at += pausedMs;
    if (this.nextCatchAt) this.nextCatchAt += pausedMs;
    room.resumePause = null;
  }

  // A match that starts while a matched seat is still in its waiting
  // grace keeps that seat's window as a playing grace (fresh live
  // deadline); if nobody is connected at all, the timers freeze.
  convertGraceToPlaying(room) {
    if (!room || !room.grace) return;
    const now = Date.now();
    for (const entry of Object.values(room.grace)) {
      if (entry.kind === 'waiting') {
        entry.kind = this.isBotGame(room) ? 'bot' : 'live';
        entry.expiresAt = now + this.graceMs(entry.kind);
      }
    }
    if (!room.seats.some((s) => !s.isBot && s.connected)) this.pauseTimersForGrace(room);
  }

  notifyReconnecting(room, seat, type) {
    const entry = room.grace && room.grace[seat.id];
    this.broadcastAux({ type: type || 'player_reconnecting', seatId: seat.id, graceEndsAt: entry ? entry.expiresAt : null });
  }

  // Record a finished match's result for late rejoins. Written by
  // destroyRoom BEFORE the room is torn down; kept 30 minutes.
  // v5.26.4 FIX 3.4: the shape lives in tombstoneFor() so a still-
  // LIVE finished Division room can answer a rejoin with the same
  // 'match_result' (see join_room) without destroying the room.
  tombstoneFor(room) {
    if (!room || !room.game || room.game.phase !== 'finished') return null;
    const g = room.game;
    const winner = room.seats.find((s) => s.id === g.winnerSeatId);
    const finishOrder = Array.isArray(g.finishOrder) && g.finishOrder.length ? g.finishOrder.slice() : (g.winnerSeatId ? [g.winnerSeatId] : []);
    const now = Date.now();
    return {
      code: room.code,
      mode: room.mode,
      liveKind: room.liveKind || null,
      // v5.26.6 FIX B: renderEnd keys its copy/buttons off quick —
      // a rejoining bot winner must get the Quick copy ("winner takes
      // the pot", Play Again hidden — the tier is unknown post-reload),
      // not the multi-round copy.
      quick: !!room.quick,
      bet: room.bet || 0,
      roundNo: room.roundNo,
      winnerSeatId: g.winnerSeatId || null,
      winnerName: winner ? winner.name : '',
      winner2SeatId: finishOrder.length > 1 ? finishOrder[1] : null,
      finishOrder,
      draw: !!(room.liveKind === 'division' && room.divisionDraw),
      // v5.26.4 FIX 3.4: null unless the finish was a Division
      // disconnect-forfeit (divisionForfeit sets it); a natural
      // finish or a Division timeout draw leaves it null, so the
      // client never mislabels a natural loss as a forfeit.
      forfeitSeatId: g.forfeitSeatId || null,
      // v5.26.6 FIX 3.4 (b1): carry the round detail the end-scorecard
      // modal renders — a rejoining WINNER rebuilds the modal from the
      // tombstone (no live state exists once the room is destroyed).
      // stats/roundStats are the cumulative/per-round counters;
      // lastRound carries winner2, finishOrder, teamPoints and the
      // leftover-card breakdown. All three are read off the room at
      // destroy time (destroyRoom writes the tombstone first, before
      // nulling anything). Absent on pre-5.26.6 tombstones (10-min
      // TTL) — the client defaults them, never crashes.
      lastRound: room.lastRound ? {
        winnerSeatId: room.lastRound.winnerSeatId || null,
        winner2SeatId: room.lastRound.winner2SeatId || null,
        finishOrder: Array.isArray(room.lastRound.finishOrder) && room.lastRound.finishOrder.length
          ? room.lastRound.finishOrder.slice() : finishOrder.slice(),
        draw: !!room.lastRound.draw,
        teamPoints: room.lastRound.teamPoints || 0,
        teamPoints2: room.lastRound.teamPoints2 || 0,
        breakdown: room.lastRound.breakdown || {},
      } : null,
      stats: room.stats || {},
      roundStats: room.roundStats || {},
      scores: Object.fromEntries(room.seats.map((s) => [s.id, room.scores[s.id] || 0])),
      seats: room.seats.map((s) => ({ seatId: s.id, name: s.name, isBot: !!s.isBot, score: room.scores[s.id] || 0 })),
      endedAt: now,
      expiresAt: now + this.tombstoneMs(),
    };
  }

  writeTombstone(room) {
    const tomb = this.tombstoneFor(room);
    if (!tomb) return;
    this.tombstone = tomb;
    try {
      const p = this.ctx.storage.put('tombstone', this.tombstone);
      if (p && p.catch) p.catch(() => {});
    } catch { /* tombstone is best-effort; the live room is gone either way */ }
  }

  clearTombstone() {
    this.tombstone = null;
    try {
      const p = this.ctx.storage.delete('tombstone');
      if (p && p.catch) p.catch(() => {});
    } catch { /* ignore */ }
  }

  // v5.26.6 FIX B (option (a) — bots finish dropped bot matches):
  // a roundEnd room is MATCH-over when it is a quick (single-round)
  // match or someone has reached 500. Otherwise more rounds remain
  // and a finish-out must advance to the next round, not destroy.
  finishOutOver(room) {
    return !!(room && (room.quick || this.matchWinner(room)));
  }

  // v5.26.6 FIX B (option (a)): play a dropped bot match out to a
  // real finish instead of destroying it unfinished. Called from
  // expireGrace once the last human's grace has lapsed with nobody
  // connected: the dropped human seat(s) are AFK-marked so the AFK
  // chain plays their turns, the frozen timers are unfrozen, and the
  // bots play at machine pace (pacingOn is off while botFinishOut is
  // set) until the match ends. The room is then destroyed by
  // runFinishOut, which writes the finished tombstone — so a late
  // rejoin gets match_result with the real winner and scores, never
  // room_gone. Coins are untouched: finish-out plays the game out;
  // settlement happens only on the live rails, never here. A human
  // rejoining mid-finish-out clears the flag (see the join_room
  // token branch) and resumes live play. Live (multi-human, no-bot)
  // rooms never enter finish-out — there are no bots to finish them,
  // so expireGrace still destroys those.
  async startFinishOut(room) {
    room.botFinishOut = true;
    room.finishOutBeatAt = Date.now() + 1000;
    room.afk = room.afk || {};
    for (const s of room.seats) if (!s.isBot && !s.connected) room.afk[s.id] = true;
    room.resumePause = null;
    this.schedule();
    await this.runFinishOut();
  }

  // v5.26.6 FIX B: drive a finish-out to completion INLINE. The bot
  // chain stops at the first human seat and the AFK chain stops at
  // the first bot seat, so alternating them once per alarm tick
  // would take ~a minute per round (a 500-point multi-round match:
  // many minutes — the first finish-out build stalled the r4 repro
  // past its 300 s probe budget). Loop the two chains until the
  // round ends, a pass makes no progress (waiting on a window or a
  // timer — the alarm's job), or the guards trip; between rounds
  // advance (or destroy at match-over) right here, so a whole
  // abandoned match normally completes inside a single alarm tick.
  // Progress is fingerprinted from the hands/discard/current seat —
  // every legal move changes one of them. The alarm + heartbeat
  // remain the fallback (eviction, a window expiry, a no-progress
  // break), never the driver.
  async runFinishOut() {
    for (let round = 0; round < 25; round++) {
      const room = this.room;
      if (!room || !room.botFinishOut || !room.game) return;
      if (room.status === 'roundEnd' && room.game.phase === 'finished') {
        if (room.seats.some((s) => !s.isBot && s.connected)) return;
        if (this.finishOutOver(room)) { await this.destroyRoom(null); return; }
        // Multi-round match with rounds left — advance at once
        // instead of stalling on the end screen no human will ever
        // dismiss. (pauseTimersForGrace is a no-op during
        // finish-out, so the fresh round's timers stay live; the
        // explicit clear is belt-and-braces.)
        this.startRound(room);
        room.resumePause = null;
        room.finishOutBeatAt = Date.now() + 1000;
        continue;
      }
      if (room.status !== 'playing' || room.game.phase === 'finished') return;
      const t0 = Date.now();
      const fp = () => {
        const g = this.room && this.room.game;
        if (!g) return '';
        const cur = g.phase === 'firstColor' ? g.seats[0] : G.currentSeatId(g);
        return JSON.stringify([Object.values(g.hands || {}).map((h) => h.length), (g.discard || []).length, g.currentColor, cur]);
      };
      for (let n = 0; n < 200; n++) {
        if (Date.now() - t0 > 10000) return; // never hog an invocation
        const before = fp();
        await this.runBotChain();
        await this.runAfkChain();
        const r = this.room;
        if (!r || r.status !== 'playing' || !r.game || r.game.phase === 'finished') break;
        if (fp() === before) return; // waiting on a window/timer — alarm's job
      }
      // Round may have ended inside the loop — the outer iteration
      // advances/destroys it; if it is still playing with no
      // progress, the loop above already returned.
    }
  }

  // A grace window ran out. Waiting rooms drop the gone seat (host
  // transfers to a connected human; an empty room dies); a live
  // waiting match is cancelled with opponent_gone to the partner.
  // Playing rooms die only when nobody is left connected and no
  // grace remains — otherwise the entry just lapses and the AFK
  // chain keeps covering the empty seat. Returns true if the room
  // was destroyed (callers must stop touching it).
  async expireGrace(room, now) {
    if (!room.grace) return false;
    const expired = Object.keys(room.grace).filter((id) => room.grace[id].expiresAt <= now);
    if (!expired.length) return false;
    for (const id of expired) {
      const entry = room.grace[id];
      delete room.grace[id];
      const seat = room.seats.find((s) => s.id === id);
      if (room.status === 'waiting') {
        if (room.liveKind) {
          for (const s of room.seats) {
            if (s.id !== id && s.claimed && s.connected) this.sendToSeat(s, { type: 'opponent_gone' });
          }
          await this.destroyRoom(null);
          return true;
        }
        if (seat) {
          room.seats = room.seats.filter((s) => s.id !== id);
          delete room.scores[id];
          if (seat.id === room.hostSeatId) {
            const next = room.seats.find((s) => !s.isBot && s.connected);
            if (next) room.hostSeatId = next.id;
          }
        }
      }
    }
    if (room.status === 'waiting') {
      const humans = room.seats.filter((s) => !s.isBot);
      const anyConnected = humans.some((s) => s.connected);
      const anyGrace = Object.keys(room.grace).length > 0;
      if (!humans.length || (!anyConnected && !anyGrace)) {
        await this.destroyRoom(null);
        return true;
      }
      this.broadcast(room);
      return false;
    }
    // playing / roundEnd
    const anyHumanConnected = room.seats.some((s) => !s.isBot && s.connected);
    const anyGraceLeft = Object.keys(room.grace).length > 0;
    if (!anyHumanConnected && !anyGraceLeft) {
      room.resumePause = null;
      if (this.isBotGame(room) && (room.status === 'playing' || room.status === 'roundEnd')) {
        // v5.26.6 FIX B (option (a)): a dropped bot match plays out
        // instead of dying unfinished. The one exception is a room
        // already at a match-over roundEnd (quick, or 500 reached) —
        // its tombstone is writable now, so destroy at once.
        if (room.status === 'roundEnd' && room.game && room.game.phase === 'finished' && this.finishOutOver(room)) {
          await this.destroyRoom(null);
          return true;
        }
        await this.startFinishOut(room);
        return false;
      }
      await this.destroyRoom(null);
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------ seats & sockets
  newSeatId() { return 's' + (++this.seatSeq); }

  makeSeat(name, isBot, avatar) {
    return {
      id: this.newSeatId(),
      token: randomHex(12),
      name: String(name || 'Player').slice(0, 20),
      isBot: !!isBot,
      avatar: validAvatar(avatar),
      photo: null, // account profile photo (JPEG data URL) when logged in
      wins: null,  // account lifetime wins (badge tier); null for guests/bots
      ready: false,
      connected: true,
      team: null,
      inVoice: false,
      // Shop REMOVED (v5.26.7): equipped is always {} (see equippedOf).
      equipped: {},
      // Internal account identity (Phase 1: match history). Never sent
      // in snapshots — snapshotFor maps an explicit field list.
      accountPhone: null,
      accountPlayerId: null,
    };
  }

  // ------------------------------------------------------------ spectators (Phase 1)
  // Spectators watch a friend room without a seat: they receive a
  // public snapshot (card counts only — never hand contents), may chat
  // and react, and can take a freed seat before the game starts.
  makeSpectator(name, avatar) {
    return {
      id: 'w' + (++this.seatSeq),
      token: randomHex(12),
      name: String(name || 'Watcher').slice(0, 20),
      avatar: validAvatar(avatar),
      photo: null,
    };
  }

  bindSpecSocket(ws, spec) {
    const old = this.specSockets.get(spec.id);
    if (old && old !== ws) { try { old.close(1000, 'replaced'); } catch { /* ignore */ } }
    this.specSockets.set(spec.id, ws);
    ws.serializeAttachment({ specId: spec.id });
  }

  specOf(ws) {
    if (!this.room) return null;
    const att = ws.deserializeAttachment();
    if (!att || !att.specId) return null;
    return (this.room.spectators || []).find((s) => s.id === att.specId) || null;
  }

  // Raw (non-state) message to every socket in the room — players and
  // spectators alike (chat_msg, reaction).
  broadcastAux(obj) {
    for (const ws of this.sockets.values()) this.sendRaw(ws, obj);
    for (const ws of this.specSockets.values()) this.sendRaw(ws, obj);
  }

  // Shop REMOVED (v5.26.7): entry/win auxes are gone — both helpers
  // below now return null / [] and no aux ever rides a broadcast.
  // to. That also respects handleEvents' dedup (keyed on the whole
  // events array): a follow-up broadcast would make it re-process
  // the round's real events under a new key.
  // Entry aux for one seat, or null when nothing is equipped.
  // Callers fold it into the join/start broadcast's events; a
  // reconnect is not an entry (token-rejoin never calls this).
  entryEffectAux(seat) {
    // Shop REMOVED (v5.26.7): no entry effects any more.
    return null;
  }

  // Win auxes for a roundEnd room: one per winner with a win effect
  // equipped. Winners are the round's finishOrder (1st, and 2nd in
  // 5+ seat rounds) plus, in 2v2, the winner's teammates — the same
  // seats that scored. Pure: the once-per-round latch (winFxRound)
  // lives in afterChange, which folds these into the roundEnd
  // broadcast's events.
  winEffectAuxes(room) {
    // Shop REMOVED (v5.26.7): no win effects any more.
    return [];
  }

  bindSocket(ws, seat) {
    const old = this.sockets.get(seat.id);
    if (old && old !== ws) { try { old.close(1000, 'replaced'); } catch { /* ignore */ } }
    this.sockets.set(seat.id, ws);
    ws.serializeAttachment({ seatId: seat.id });
    seat.connected = true;
  }

  unbindSocket(ws) {
    const att = ws.deserializeAttachment();
    if (att && att.seatId && this.sockets.get(att.seatId) === ws) this.sockets.delete(att.seatId);
    try { ws.serializeAttachment({}); } catch { /* ignore */ }
  }

  seatOf(ws) {
    if (!this.room) return null;
    const att = ws.deserializeAttachment();
    if (!att || !att.seatId) return null;
    return this.room.seats.find((s) => s.id === att.seatId) || null;
  }

  sendRaw(ws, obj) {
    if (!ws) return;
    try { ws.send(JSON.stringify(obj)); } catch { /* socket is gone */ }
  }

  sendToSeat(seat, obj) {
    if (seat) this.sendRaw(this.sockets.get(seat.id), obj);
  }

  sendError(ws, message) {
    this.sendRaw(ws, { type: 'error', message });
  }

  // ------------------------------------------------------------ accounts
  // Create/join payloads may carry an account `session` token. When one is
  // present it is resolved against the AccountsDO (DO-to-DO fetch); the
  // seat then takes the account's name + photo, so a logged-in player
  // cannot be impersonated by a hand-typed name. No token at all keeps
  // the classic guest behavior (the product gate is client-side).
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

  // -> { account } when a valid session was sent, { guest: true } when no
  // session was sent, { invalid: true } when one was sent but rejected,
  // { banned: true } when the account is banned by the admin.
  async sessionIdentity(msg) {
    if (!msg.session) return { guest: true };
    const account = await this.resolveAccount(msg.session);
    if (!account) return { invalid: true };
    if (account.banned) return { banned: true };
    return { account };
  }

  // ------------------------------------------------------------ admin plumbing
  // Live room registry: lifecycle events are reported to the AccountsDO
  // (best-effort, never blocks play) so the admin panel can list and
  // close active rooms.
  reportRoom(phase) {
    const room = this.room;
    try {
      if (!this.env.ACCOUNTS) return;
      const stub = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
      const host = room ? room.seats.find((s) => s.id === room.hostSeatId) : null;
      const p = stub.fetch('https://accounts.internal/internal/room-event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: room ? room.code : this.ctx.id.name,
          mode: room ? (room.liveKind || (room.quick ? 'quick-bots' : room.mode)) : '',
          hostName: host ? host.name : '',
          seats: room ? room.seats.length : 0,
          phase,
          // Feature-picks: participant list for the ranked-spectate
          // listing (names + public ids + ratings only, never phones).
          players: room ? room.seats.filter((s) => !s.isBot).map((s) => ({
            name: s.name, playerId: s.accountPlayerId || 0,
          })) : [],
        }),
      }).catch(() => {});
      if (this.ctx.waitUntil) this.ctx.waitUntil(p);
    } catch { /* registry is best-effort */ }
  }

  // Settings (maintenance flag + admin stake tiers), read through
  // the AccountsDO and cached for 30s so the hot path never fetches
  // per action. A failed read defaults to NOT maintenance and to the
  // fallback stake cap — the game must never freeze on this check,
  // and a stake may shrink but never disagree with the deduction
  // (the client deducts the actual room bet).
  async loadSettings() {
    const now = Date.now();
    if (this.settingsCache && now - this.settingsCache.at < 30000) return this.settingsCache;
    let maintenance = false;
    let tiers = null;
    try {
      const stub = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
      const res = await stub.fetch('https://accounts.internal/internal/settings');
      if (res.ok) {
        const data = await res.json();
        maintenance = !!data.maintenance;
        if (Array.isArray(data.stakeTiers) && data.stakeTiers.length) tiers = data.stakeTiers;
      }
    } catch { /* defaults apply */ }
    this.settingsCache = { at: now, maintenance, tiers };
    return this.settingsCache;
  }
  async maintenanceOn() {
    return !!(await this.loadSettings()).maintenance;
  }
  // Max configured stake tier (100M now) — the room-bet cap.
  async maxTier() {
    const s = await this.loadSettings();
    if (Array.isArray(s.tiers) && s.tiers.length) {
      const m = Math.max(...s.tiers.filter((n) => Number.isFinite(n) && n > 0));
      if (Number.isFinite(m) && m > 0) return m;
    }
    return STAKE_CAP_FALLBACK;
  }

  // Tier-validation (v5.22, tier audit): a room bet must be 0 (free)
  // or an exact member of the admin tier list. Clamping alone cannot
  // catch a forged off-tier bet (e.g. 75,000) — it would be accepted,
  // and STAKE_XP_MULT[75000] is undefined so the win would earn x1 XP.
  // Returns { ok: true } or { ok: false, reason } where reason is
  // 'off-tier' (bet not in the list) or 'no-settings' (the tier list
  // could not be read — the room is refused, never silently capped
  // at 2M, which is exactly the owner's 2026-11-25 incident).
  async validateBet(bet) {
    if (bet === undefined || bet === null || bet === '') return { ok: true };
    const n = Math.floor(Number(bet));
    if (!Number.isFinite(n) || n < 0) return { ok: false, reason: 'off-tier' };
    if (n === 0) return { ok: true };
    const s = await this.loadSettings();
    if (!Array.isArray(s.tiers) || !s.tiers.length) return { ok: false, reason: 'no-settings' };
    return s.tiers.includes(n) ? { ok: true } : { ok: false, reason: 'off-tier' };
  }

  // Stamp a seat with the resolved account identity. The payload avatar
  // (the client's character picker) still wins for this session; the
  // account avatar is the fallback.
  applyIdentity(seat, msg, account) {
    seat.name = String(account.name || seat.name).slice(0, 20);
    seat.photo = account.photo || null;
    seat.accountPhone = account.phone || null;
    seat.accountPlayerId = Number.isInteger(account.playerId) ? account.playerId : null;
    seat.nameColor = account.nameColor || null; // Build 2 identity
    seat.title = account.title || null;
    seat.cardSkin = account.cardSkin || 'classic'; // Build 4 cosmetics
    seat.avatarFrame = account.avatarFrame || 'none';
    seat.equipped = equippedOf(account.equipped); // Shop REMOVED: always {}
    seat.winStreak = Number.isInteger(account.winStreak) ? account.winStreak : (seat.winStreak || 0); // Build 3
    seat.mutedUntil = Number.isInteger(account.mutedUntil) ? account.mutedUntil : (seat.mutedUntil || 0);
    if (Number.isInteger(account.wins)) seat.wins = account.wins;
    if (validAvatar(msg.avatar) === null) {
      const fallback = validAvatar(account.avatar);
      if (fallback !== null) seat.avatar = fallback;
    }
  }

  // ------------------------------------------------------------ room lifecycle
  makeRoom(hostSeat, mode, rules, opts = {}) {
    const room = {
      code: this.ctx.id.name,
      hostSeatId: hostSeat.id,
      mode: mode === '2v2' ? '2v2' : 'classic',
      // Quick Match (v3): a single-round bot match with a coin stake.
      // Classic rooms leave both at their defaults and behave as before.
      quick: !!opts.quick,
      bet: clampBet(opts.bet, opts.cap),
      // Live matchmaking (v5): 'quick' | 'wild' | null. Live rooms are
      // created by the MatchmakerDO via /reserve with both seats
      // pre-claimed by ticket; they auto-start when both players join
      // and can never contain bots.
      liveKind: opts.live || null,
      reserved: null, // { expiresAt } while a reserved seat is unclaimed
      // Friend rooms choose their size at creation: 2–12 seats
      // (default 4, the original size). Bot/quick rooms ignore it.
      maxSeats: Math.min(12, Math.max(2, Math.round(Number(opts.maxSeats) || 4))),
      rules: {
        stacking: !rules || rules.stacking !== false,
        challenge: false, // v5.26.8: +4 challenge REMOVED — forced off regardless of saved rules
        allWild: !!(rules && rules.allWild),
        // Build 4 variants:
        //  hardcore — no playable-card hints on the client, shorter
        //    turn clocks only, and (where a stake exists) a doubled
        //    stake/pot. The flag rides in every snapshot's room.rules,
        //    which is what the client keys the no-hints UI off.
        //  twoDecks — the shoe is built from two decks (216 cards);
        //    only takes effect at 6+ seats (see startRound).
        hardcore: !!(rules && rules.hardcore),
        twoDecks: !!(rules && rules.twoDecks),
        // Custom turn timer (Phase 1): friend-room hosts and the bots
        // screen may pick 15/30/45/60s; anything else falls back to 30.
        // Matched live rooms never pass one — they stay at 30.
        // Hardcore rooms cap the clock at 30s (fast turns only).
        timerSec: [15, 30, 45, 60].includes(Number(rules && rules.timerSec)) ? Number(rules.timerSec) : 30,
      },
      status: 'waiting', // waiting | playing | roundEnd
      seats: [hostSeat],
      // Build 3 additions:
      tournament: opts.tournament || null, // { tid, matchId } for bracket matches
      bounty: null, // { seatId, amount } on the longest-streak live seat
      fair: { lastActionAt: {}, fast: {}, flagged: {} }, // fair-play timing watch
      roundStartedAt: 0,
      // Build 4 additions:
      decksActive: 1,      // shoe size of the current round (1 or 2)
      afk: {},             // seatId -> true while auto-play covers them
      timeoutStreak: {},   // seatId -> consecutive turn-timer expiries
      replayOn: false,     // record frames for the match replay viewer
      replayFrames: [],    // compact per-action frames (this round)
      winEmote: null,      // { seatId, emote } celebration at roundEnd
      // Phase 1 additions:
      spectators: [],      // watchers (friend rooms only, cap 20)
      rematchVotes: [],    // seat ids that voted for a fresh match
      historyRecorded: false, // match history written once per match
      roundWins: {},          // Level system (v5.19): seatId -> rounds won this match
      matchNo: 1,             // Level system (v5.19): increments per rematch — part of the XP match key
      winFxRound: null,       // Shop REMOVED (v5.26.7): latch now guards an empty aux list
      lastPlaySeatId: null,   // Shop REMOVED (v5.26.7): inert now — no cardtheme watermark consumes it
      // Division: absolute match deadline (10 min) + draw flag for a
      // clock-timeout tie. matchEndsAt rides the persisted room JSON.
      matchEndsAt: opts.matchEndsAt || null,
      divisionDraw: false,
      // v5.26.3 resume: per-seat grace windows { seatId: { expiresAt, kind } }
      // and the frozen-timer record while the last human is away.
      grace: {},
      resumePause: null,
      botDifficulty: 'normal', // 'easy' | 'normal' | 'hard' (bot games)
      botPacing: true,     // human-like move delays (tests may disable)
      botReactAt: {},      // seatId -> last bot-reaction ts (20s cooldown)
      game: null,
      scores: {},
      // Match scorecard counters (Addition: professional feel) —
      // stats = cumulative for the whole match, roundStats = this
      // round only. Incremented centrally from game events in
      // afterChange, so bot plays, timeouts and penalties all count.
      stats: {},
      roundStats: {},
      drawCards: {}, // Build 2: per-seat +2/+4 plays this match (daily missions)
      roundNo: 0,
      chat: [],
      lastEvents: [],
      lastRound: null,
      turnEndsAt: null,
    };
    // Hardcore rooms only allow the fast clocks (15s / 30s).
    if (room.rules.hardcore && room.rules.timerSec > 30) room.rules.timerSec = 30;
    room.scores[hostSeat.id] = 0;
    // v5.26.3: a fresh room under this code supersedes any tombstone
    // left by a finished match that used the code before.
    this.clearTombstone();
    this.room = room;
    return room;
  }

  // Matchmaker reservation: body = { kind: 'quick'|'wild', bet, rules,
  // players: [{ ticket, name, photo, avatar, phone, playerId }] x2 }.
  // Creates the room in 'waiting' with both seats pre-made from the
  // resolved account identities. The seats stay unclaimed (connected:
  // false) until join_room presents the matching one-time ticket.
  // Reservations expire after 20s (see alarm()) so a player who never
  // shows up cannot squat the room; the partner is told opponent_gone.
  async handleReserve(request) {
    if (this.room) {
      return new Response(JSON.stringify({ error: 'room busy' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
    }
    let body;
    try { body = await request.json(); } catch {
      return new Response(JSON.stringify({ error: 'bad json' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
    const players = Array.isArray(body.players) ? body.players.slice(0, 12) : [];
    if (players.length < 2 || players.some((p) => !p || !p.ticket)) {
      return new Response(JSON.stringify({ error: 'need 2-12 ticketed players' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
    const kind = body.kind === 'wild' ? 'wild' : body.kind === 'ranked' ? 'ranked' : body.kind === 'hardcore' ? 'hardcore' : body.kind === 'division' ? 'division' : 'quick';
    const seats = players.map((p) => {
      const seat = this.makeSeat(p.name, false, p.avatar);
      seat.photo = p.photo || null;
      if (Number.isInteger(p.wins)) seat.wins = p.wins;
      seat.playerPhone = p.phone || null; // internal: ticket-claim check
      seat.accountPhone = p.phone || null;
      seat.accountPlayerId = Number.isInteger(p.playerId) ? p.playerId : null;
      seat.winStreak = Number.isInteger(p.winStreak) ? p.winStreak : 0; // Build 3
      seat.mutedUntil = Number.isInteger(p.mutedUntil) ? p.mutedUntil : 0;
      seat.cardSkin = typeof p.cardSkin === 'string' ? p.cardSkin : 'classic'; // Build 4
      seat.avatarFrame = typeof p.avatarFrame === 'string' ? p.avatarFrame : 'none';
      seat.equipped = equippedOf(p.equipped); // Shop REMOVED: always {}
      seat.ticket = String(p.ticket);     // internal: never in snapshots
      seat.claimed = false;
      seat.connected = false;
      seat.ready = true; // queued intentionally — no ready step in live rooms
      return seat;
    });
    const divMs = Number(this.env && this.env.UNO_DIVISION_MATCH_MS);
    const cap = await this.maxTier();
    const room = this.makeRoom(seats[0], 'classic', body.rules || {}, {
      cap,
      quick: kind === 'quick' || kind === 'ranked' || kind === 'hardcore' || kind === 'division', // ranked/hardcore/division are also single decisive rounds
      bet: kind === 'quick' || kind === 'hardcore' ? body.bet : 0,
      live: kind,
      maxSeats: seats.length,
      matchEndsAt: kind === 'division' ? Date.now() + (divMs > 0 ? divMs : DIVISION_MATCH_MS) : null,
    });
    for (let i = 1; i < seats.length; i++) {
      room.seats.push(seats[i]);
      room.scores[seats[i].id] = 0;
    }
    // Build 3 bounty: the seat carrying the longest current win streak
    // (>= 3) plays with a bounty on their head — beating them pays it.
    const streakSeat = seats.reduce((best, s) => ((s.winStreak || 0) > (best ? best.winStreak || 0 : 0) ? s : best), null);
    if (streakSeat && (streakSeat.winStreak || 0) >= 3) {
      room.bounty = { seatId: streakSeat.id, amount: Math.min(200, 10 * streakSeat.winStreak) };
    }
    room.reserved = { expiresAt: Date.now() + 20000 };
    try { await this.save(); } catch { /* persistAndArm discipline does not apply to fetch(); best-effort */ }
    try { await this.armAlarm(); } catch { /* the reservation deadline */ }
    return new Response(JSON.stringify({ ok: true, code: room.code }), { headers: { 'Content-Type': 'application/json' } });
  }

  assignTeams(room) {
    room.seats.forEach((s, i) => { s.team = room.mode === '2v2' ? (i % 2 === 0 ? 'a' : 'b') : null; });
  }

  startRound(room, extraEvents = []) {
    this.assignTeams(room);
    room.roundStats = {};
    room.rematchVotes = [];
    room.lastPlaySeatId = null; // Shop REMOVED: inert field, kept for snapshot shape
    // RECIPE (owner, 2026-11-24): EVERY room starting with 6+ seats
    // plays a two-deck shoe; under 6 seats, one deck. (Build 4's
    // twoDecks rule arrived at the same place for big tables; the
    // seat count alone decides now.)
    room.decksActive = room.seats.length >= 6 ? 2 : 1;
    // Two winners (owner, 2026-11-23): rounds starting with 5+ seats
    // run until TWO players finish (ranks 1 and 2). Team mode keeps
    // the classic single finish — a team wins or loses together.
    // STAKE SCOPE CORRECTION (owner, 2026-11-24 ~21:57): the stake
    // spec briefly extended this machinery to every stake round at
    // any seat count — that was never the owner's rule (a 2-player
    // 1M friend match paid the winner only 60% of the pot). Below 5
    // seats the first finisher is the ONLY winner and the round ends
    // at once, stake or free; a stake winner below 5 seats takes the
    // WHOLE pot (see recordStakeRound / recordHistory).
    const twoWinners = room.mode !== '2v2' && room.seats.length >= 5;
    room.game = G.createRound(room.seats.map((s) => s.id), { ...room.rules, decks: room.decksActive, twoWinners });
    room.status = 'playing';
    room.roundNo++;
    room.roundStartedAt = Date.now(); // Build 3: instant-forfeit watch
    room.fair = { lastActionAt: {}, fast: {}, flagged: room.fair ? room.fair.flagged : {} };
    // Build 4: replays record human-vs-human games (friend rooms,
    // live matches, tournaments) — bot games are excluded. Frames are
    // per-round: a friend match's replay is its decisive last round.
    room.replayOn = room.seats.length >= 2 && !room.seats.some((s) => s.isBot);
    room.replayFrames = [];
    room.winEmote = null;
    this.reportRoom('playing');
    // v5.26.3: a match starting while a matched seat is still in its
    // waiting grace keeps that seat's window as a playing grace (and
    // freezes the timers if nobody is connected at all).
    this.convertGraceToPlaying(room);
    // Shop REMOVED (v5.26.7): extraEvents carries no shop aux any more.
    this.afterChange([...(room.game.events || []), ...extraEvents]);
  }

  // Build 4: one compact replay frame per state change. Cards shrink
  // to { c, k, v } (colour/kind/value) — a replay renders faces, it
  // never re-runs rules, so card ids are dead weight. Hands are stored
  // in full: the replay is only written once the round is over.
  captureReplayFrame(room) {
    if (!room.replayOn || !room.game) return;
    if (room.replayFrames.length >= REPLAY_FRAME_CAP) return;
    const g = room.game;
    const mini = (c) => ({ c: c.color, k: c.kind, v: c.value });
    const hands = {};
    for (const id of g.seats) hands[id] = g.hands[id].map(mini);
    room.replayFrames.push({
      turn: g.phase === 'firstColor' ? g.seats[0] : G.currentSeatId(g),
      top: mini(G.topCard(g)),
      color: g.currentColor,
      dir: g.direction,
      pending: g.pendingDraw,
      phase: g.phase,
      hands,
      ev: (room.lastEvents || []).map((e) => e.type),
    });
  }

  // Build 4: ship the finished round's replay to every logged-in
  // human seat (the AccountsDO keeps each player's last 10).
  recordReplay(room) {
    if (!room.replayOn || !room.game || room.replayFrames.length < 2) return;
    const g = room.game;
    const winner = room.seats.find((s) => s.id === g.winnerSeatId);
    const mode = room.tournament ? 'tournament'
      : room.liveKind === 'wild' ? 'wild'
      : room.liveKind === 'division' ? 'division'
      : room.liveKind === 'ranked' ? 'ranked'
      : room.liveKind === 'hardcore' ? 'hardcore'
      : room.liveKind === 'quick' ? 'quick'
      : room.mode === '2v2' ? '2v2' : 'friends';
    const replay = {
      v: 1,
      at: Date.now(),
      mode,
      roomCode: room.code,
      roundNo: room.roundNo,
      seats: room.seats.map((s) => ({ name: s.name, playerId: s.accountPlayerId || null })),
      winnerSeatId: g.winnerSeatId,
      winnerName: winner ? winner.name : '',
      finishOrder: Array.isArray(g.finishOrder) ? g.finishOrder.slice() : [],
      frames: room.replayFrames,
    };
    for (const s of room.seats) {
      if (s.isBot || !s.accountPhone) continue;
      this.postAccounts('/internal/replay', { phone: s.accountPhone, replay });
    }
  }

  // Best-effort POST to the AccountsDO internal API (never blocks play).
  postAccounts(path, body) {
    try {
      if (!this.env.ACCOUNTS) return;
      const stub = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
      const p = stub.fetch('https://accounts.internal' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).catch(() => {});
      if (this.ctx.waitUntil) this.ctx.waitUntil(p);
    } catch { /* best-effort */ }
  }

  // Build 3 fair-play: flag suspicious behaviour for ADMIN review
  // only — flags never punish anyone automatically.
  fairFlag(phone, kind, detail) {
    if (!phone) return;
    this.postAccounts('/internal/fair-flag', { phone, kind, detail });
  }

  // Build 3 fair-play: inhuman action timing — 3 consecutive game
  // actions from one seat less than 35ms apart cannot be a human hand
  // (each action needs a state round-trip in between).
  noteActionTiming(room, seat) {
    if (!seat.accountPhone || room.status !== 'playing') return;
    if (!room.fair) room.fair = { lastActionAt: {}, fast: {}, flagged: {} }; // rooms restored from pre-Build-3 saves
    const now = Date.now();
    const last = room.fair.lastActionAt[seat.id] || 0;
    room.fair.lastActionAt[seat.id] = now;
    if (last && now - last < 35) {
      room.fair.fast[seat.id] = (room.fair.fast[seat.id] || 0) + 1;
      if (room.fair.fast[seat.id] >= 3 && !room.fair.flagged[seat.id]) {
        room.fair.flagged[seat.id] = true;
        this.fairFlag(seat.accountPhone, 'impossible_timing', '3+ actions <35ms apart in round ' + room.roundNo + ' of room ' + room.code);
      }
    } else {
      room.fair.fast[seat.id] = 0;
    }
  }

  // Build 3 fair-play: leaving or dropping out of a round that just
  // started (<25s in) reads as an instant forfeit; repeated flags are
  // what the admin reviews.
  notePossibleForfeit(room, seat) {
    if (!seat || !seat.accountPhone || room.status !== 'playing') return;
    if (room.roundStartedAt && Date.now() - room.roundStartedAt < 25000) {
      this.fairFlag(seat.accountPhone, 'instant_forfeit',
        'left ' + Math.round((Date.now() - room.roundStartedAt) / 1000) + 's into round ' + room.roundNo + ' of room ' + room.code);
    }
  }

  // Scorecard counters from the event stream of one action. Drawn
  // counts every card a seat receives involuntarily or by drawing:
  // normal draws, taken pendings, final-card draws
  // and UNO-catch penalties.
  countStats(room, events) {
    if (!events || !events.length) return;
    const bump = (obj, id, field, n) => {
      if (!id) return;
      if (!obj[id]) obj[id] = { played: 0, uno: 0, drawn: 0 };
      obj[id][field] += n;
    };
    for (const e of events) {
      // Build 2: count +2/+4 plays per seat for the draw-cards mission.
      if (e.type === 'played' && e.card && (e.card.kind === 'draw2' || e.card.kind === 'wild4')) {
        room.drawCards[e.seatId] = (room.drawCards[e.seatId] || 0) + 1;
      }
      switch (e.type) {
        case 'played': bump(room.stats, e.seatId, 'played', 1); bump(room.roundStats, e.seatId, 'played', 1); break;
        case 'uno_called': bump(room.stats, e.seatId, 'uno', 1); bump(room.roundStats, e.seatId, 'uno', 1); break;
        case 'drew': bump(room.stats, e.seatId, 'drawn', e.count || 1); bump(room.roundStats, e.seatId, 'drawn', e.count || 1); break;
        case 'took_pending': bump(room.stats, e.seatId, 'drawn', e.count || 0); bump(room.roundStats, e.seatId, 'drawn', e.count || 0); break;
        case 'final_draw': bump(room.stats, e.seatId, 'drawn', e.count || 0); bump(room.roundStats, e.seatId, 'drawn', e.count || 0); break;
        // v5.26.8: challenge_won / challenge_lost cases removed — the +4
        // challenge rule is gone, so those events can never be emitted.
        case 'uno_caught': bump(room.stats, e.seatId, 'drawn', 2); bump(room.roundStats, e.seatId, 'drawn', 2); break;
        case 'uno_penalty': bump(room.stats, e.seatId, 'drawn', e.count || 2); bump(room.roundStats, e.seatId, 'drawn', e.count || 2); break;
        case 'finish_blocked': bump(room.stats, e.seatId, 'drawn', e.count || 2); bump(room.roundStats, e.seatId, 'drawn', e.count || 2); break;
        case 'first_play_penalty': bump(room.stats, e.seatId, 'drawn', e.count || 2); bump(room.roundStats, e.seatId, 'drawn', e.count || 2); break;
        case 'first_draw2': bump(room.stats, e.seatId, 'drawn', 2); bump(room.roundStats, e.seatId, 'drawn', 2); break;
      }
    }
  }

  finishIfEnded(room) {
    const g = room.game;
    if (!g || g.phase !== 'finished' || room.status !== 'playing') return;
    room.status = 'roundEnd';
    this.reportRoom('roundEnd');
    const breakdown = {};
    for (const id of g.seats) breakdown[id] = G.handValue(g.hands[id]);
    const winner = room.seats.find((s) => s.id === g.winnerSeatId);
    if (room.mode === '2v2' && winner) {
      const pts = g.seats
        .filter((id) => room.seats.find((s) => s.id === id).team !== winner.team)
        .reduce((sum, id) => sum + breakdown[id], 0);
      for (const s of room.seats) if (s.team === winner.team) room.scores[s.id] += pts;
      room.lastRound = { winnerSeatId: g.winnerSeatId, teamPoints: pts, breakdown };
    } else if (winner) {
      const pts = g.seats.filter((id) => id !== g.winnerSeatId).reduce((sum, id) => sum + breakdown[id], 0);
      room.scores[g.winnerSeatId] += pts;
      // Two winners (5+ seat rounds): rank 2 also scores — the hand
      // values of everyone who finished neither 1st nor 2nd.
      const finishOrder = Array.isArray(g.finishOrder) && g.finishOrder.length ? g.finishOrder.slice() : [g.winnerSeatId];
      let winner2SeatId = null;
      let pts2 = 0;
      if (finishOrder.length > 1) {
        winner2SeatId = finishOrder[1];
        pts2 = g.seats
          .filter((id) => id !== finishOrder[0] && id !== finishOrder[1])
          .reduce((sum, id) => sum + breakdown[id], 0);
        room.scores[winner2SeatId] += pts2;
      }
      room.lastRound = { winnerSeatId: g.winnerSeatId, winner2SeatId, finishOrder, teamPoints: pts, teamPoints2: pts2, breakdown };
    }
    if (!winner && room.liveKind === 'division' && room.divisionDraw) {
      room.lastRound = { winnerSeatId: null, teamPoints: 0, breakdown, draw: true };
    }
    // Build 3: head-to-head counts ROUNDS in 2-player friend rooms
    // (their matches run to 500 over many rounds).
    if (!room.liveKind && !room.tournament && !room.quick && room.seats.length === 2
        && room.seats.every((s) => !s.isBot && s.accountPhone) && winner && winner.accountPhone) {
      const loser = room.seats.find((s) => s.id !== winner.id);
      this.postAccounts('/internal/h2h-result', { winnerPhone: winner.accountPhone, loserPhone: loser.accountPhone });
    }
    // Level system (v5.19): count rounds won per seat for the +10
    // per-round-win XP at match end (multi-round matches only).
    if (g.winnerSeatId) {
      room.roundWins = room.roundWins || {};
      room.roundWins[g.winnerSeatId] = (room.roundWins[g.winnerSeatId] || 0) + 1;
    }
    this.recordReplay(room); // Build 4: per-round replay for the viewer
    this.recordHistory(room);
  }

  // ------------------------------------------------------------ match history (Phase 1)
  // A "match" ends when a Quick round ends (single-round matches) or
  // when someone reaches 500 in a multi-round match. Each logged-in
  // human seat gets one history row in the AccountsDO; best-effort,
  // never blocks play (same discipline as reportRoom).
  recordHistory(room) {
    const g = room.game;
    if (!g) return;
    // STAKE SPEC (owner, 2026-11-24): friend-room stake matches settle
    // PER ROUND by finish order — every round is its own pot — so each
    // round is recorded on its own and the match-end path below (which
    // records once, by the 500-point match winner, with coinsDelta 0)
    // must not also fire for these rooms. Bot stake games are quick
    // rooms and live/invite rooms are liveKind rooms; both take the
    // quick path below, whose coinsDelta now covers any staked quick
    // room. Free friend rooms (bet 0) are unchanged.
    if (!room.quick && !room.liveKind && !room.tournament && (room.bet || 0) > 0) {
      this.recordStakeRound(room);
      return;
    }
    let endSeatId = null;
    if (room.quick) {
      endSeatId = g.winnerSeatId;
    } else {
      if (room.historyRecorded) return;
      const mw = this.matchWinner(room);
      if (!mw) return;
      endSeatId = mw;
      room.historyRecorded = true;
    }
    if (!endSeatId && !room.divisionDraw) return;
    // Dashboard counters: exactly one game-played ping per finished
    // match (the per-seat history posts below are per player).
    this.pingGamePlayed();
    const endSeat = room.seats.find((s) => s.id === endSeatId);
    const mode = room.tournament ? 'tournament'
      : room.liveKind === 'wild' ? 'wild'
      : room.liveKind === 'division' ? 'division'
      : room.liveKind === 'ranked' ? 'ranked'
      : room.liveKind === 'hardcore' ? 'hardcore'
      : room.quick ? 'quick'
      : room.seats.some((s) => s.isBot) ? 'bots'
      : room.mode === '2v2' ? '2v2' : 'friends';
    const bet = room.bet || 0;
    // Two winners: only single-round (quick) matches settle by round
    // ranks — multi-round matches still settle by the match winner.
    const finishOrder = room.quick && Array.isArray(g.finishOrder) && g.finishOrder.length
      ? g.finishOrder : (endSeatId ? [endSeatId] : []);
    for (const s of room.seats) {
      if (s.isBot || !s.accountPhone) continue;
      const rankIdx = finishOrder.indexOf(s.id);
      const won = rankIdx >= 0 || !!(endSeat && endSeat.team && s.team === endSeat.team);
      if (won && Number.isInteger(s.wins)) s.wins += 1; // Sheru Bhai: live wealth mirror of accounts.wins
      // Real stakes move in quick matches — live ones and, since the
      // stake spec (2026-11-24), bot stake games too: the client
      // moves the wallet in both, so history reports the same delta.
      // Build 4: hardcore stakes ride the same rail (bet already 2×).
      // Two winners (5+ seat rounds only — finishOrder carries two
      // entries only there) split the pot 60/40: rank 2 =
      // floor(pot × 0.4), rank 1 takes the rest (no coin lost to
      // rounding); below 5 seats the single winner takes the whole
      // pot via the else branch. Each delta is net of the stake that
      // player already paid.
      let coinsDelta = 0;
      if (room.quick && bet > 0) {
        if (finishOrder.length > 1 && rankIdx >= 0) {
          const pot = bet * room.seats.length;
          const share2 = Math.floor(pot * 0.4);
          coinsDelta = (rankIdx === 0 ? pot - share2 : share2) - bet;
        } else {
          coinsDelta = won ? bet * (room.seats.length - 1) : -bet;
        }
      }
      const opponents = room.seats.filter((x) => x.id !== s.id).map((x) => x.name);
      const opponentPhones = room.seats.filter((x) => x.id !== s.id && !x.isBot && x.accountPhone).map((x) => x.accountPhone);
      // Build 3 bounty: the round/match winner collects the bounty when
      // they beat the streak holder (never when the holder wins).
      const bountyBonus = won && s.id === endSeatId && room.bounty && room.bounty.seatId !== s.id
        ? room.bounty.amount : 0;
      // Level system (v5.19): XP from the authoritative match state.
      // A seat whose socket is gone at match end left mid-match = 0 XP.
      // The match key is unique per room + match + round so a rematch
      // in the same room never collides with the previous match.
      const hasBots = room.seats.some((x) => x.isBot);
      const left = !s.connected;
      const rank = rankIdx >= 0 ? rankIdx + 1 : null;
      const roundsWon = room.quick ? 0 : ((room.roundWins && room.roundWins[s.id]) || 0);
      const xp = xpForMatch({ mode, bet, hasBots, won, rank, roundsWon, left });
      const xpMatchKey = room.code + '|m' + (room.matchNo || 1) + '|' + (room.quick ? 'r' + room.roundNo : 'final');
      try {
        const stub = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
        const p = stub.fetch('https://accounts.internal/internal/match-history', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone: s.accountPhone, mode, won, coinsDelta, opponents, drawCards: room.drawCards[s.id] || 0, opponentPhones, bountyBonus, roomCode: room.code, rank, winnerPhone: endSeat && !endSeat.isBot ? (endSeat.accountPhone || null) : null, xp, xpMatchKey, left }),
        }).catch(() => {});
        if (this.ctx.waitUntil) this.ctx.waitUntil(p);
      } catch { /* history is best-effort */ }
    }
    // Division: the ladder result goes to the AccountsDO's own
    // division path — ranked ELO below must NEVER see a division match
    // (separate number, separate ladder).
    if (room.liveKind === 'division') {
      const playerPhones = room.seats.filter((s) => !s.isBot && s.accountPhone).map((s) => s.accountPhone);
      if (playerPhones.length === 2) {
        this.postAccounts('/internal/division-result', {
          playerPhones,
          winnerPhone: endSeat ? endSeat.accountPhone : null,
          outcome: endSeat ? 'win' : 'draw',
          matchKey: room.code + '|div|' + room.roundNo,
        });
      }
    }
    // Build 3: ELO (+ ranked season points) for live matches with at
    // least two account seats, once per match.
    if (room.liveKind && room.liveKind !== 'division' && endSeat && endSeat.accountPhone) {
      const playerPhones = room.seats.filter((s) => !s.isBot && s.accountPhone).map((s) => s.accountPhone);
      if (playerPhones.length >= 2) {
        this.postAccounts('/internal/elo-result', {
          kind: room.liveKind === 'ranked' ? 'ranked' : 'live',
          winnerPhone: endSeat.accountPhone,
          playerPhones,
          matchKey: room.code + '|' + (room.quick ? 'r' + room.roundNo : 'final'),
        });
      }
    }
    // Build 3: tournament result — the AccountsDO advances the bracket
    // (and pays the champion on the final).
    if (room.tournament && endSeat && endSeat.accountPhone) {
      this.postAccounts('/internal/tournament-result', {
        tid: room.tournament.tid, matchId: room.tournament.matchId,
        winnerPhone: endSeat.accountPhone, roomCode: room.code,
      });
    }
    // A quick match is exactly one round = one recorded match, so its
    // per-match draw-card tally restarts here; multi-round matches
    // accumulate until the rematch reset.
    if (room.quick) room.drawCards = {};
  }

  pingGamePlayed() {
    try {
      const stub = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
      const p = stub.fetch('https://accounts.internal/internal/game-played', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      }).catch(() => {});
      if (this.ctx.waitUntil) this.ctx.waitUntil(p);
    } catch { /* counters are best-effort */ }
  }

  // STAKE SPEC (owner, 2026-11-24) + STAKE SCOPE CORRECTION (owner,
  // 2026-11-24 ~21:57): one friend-room stake round = one pot. The
  // pot pays by FINISH ORDER only in rounds that started with 5+
  // seats (the two-winner rounds): rank 1 gets 60% of the pot, rank
  // 2 gets 40% (rank 2 = floor(pot × 0.4), rank 1 the rest, the same
  // split math as quick matches); everyone else loses their stake.
  // Below 5 seats the first finisher is the ONLY winner and takes
  // the WHOLE pot — the loser gets nothing back. 2v2 pays the
  // winning TEAM the WHOLE pot (100%), split equally inside the team
  // (rounding remainder to the finisher); NO second team is paid.
  // The client runs the identical math on its wallet rail (stakeGame
  // in app.js) — keep the two in step.
  recordStakeRound(room) {
    const g = room.game;
    const bet = room.bet || 0;
    const pot = bet * room.seats.length;
    const order = Array.isArray(g.finishOrder) && g.finishOrder.length
      ? g.finishOrder : (g.winnerSeatId ? [g.winnerSeatId] : []);
    // The 60/40 split exists only when the round really ran two
    // finishers (5+ starting seats, latched in startRound).
    const split = room.mode !== '2v2' && room.seats.length >= 5 && order.length > 1;
    const share2 = split ? Math.floor(pot * 0.4) : 0;
    const winnerSeat = room.seats.find((s) => s.id === g.winnerSeatId);
    const winTeam = room.mode === '2v2' && winnerSeat ? winnerSeat.team : null;
    const teamSize = winTeam != null ? room.seats.filter((s) => s.team === winTeam).length : 0;
    const teamPot = pot;
    const teamBase = teamSize ? Math.floor(teamPot / teamSize) : 0;
    this.pingGamePlayed();
    const mode = room.mode === '2v2' ? '2v2' : 'friends';
    for (const s of room.seats) {
      if (s.isBot || !s.accountPhone) continue;
      let share = 0;
      let won = false;
      let rank = null;
      if (room.mode === '2v2') {
        if (winTeam != null && s.team === winTeam) {
          won = true;
          share = teamBase + (s.id === g.winnerSeatId ? teamPot - teamBase * teamSize : 0);
        }
      } else {
        const idx = order.indexOf(s.id);
        if (idx === 0) { share = pot - share2; won = true; rank = 1; }
        else if (idx === 1 && split) { share = share2; won = true; rank = 2; }
      }
      if (won && Number.isInteger(s.wins)) s.wins += 1; // Sheru Bhai: live wealth mirror of accounts.wins
      const opponents = room.seats.filter((x) => x.id !== s.id).map((x) => x.name);
      const opponentPhones = room.seats.filter((x) => x.id !== s.id && !x.isBot && x.accountPhone).map((x) => x.accountPhone);
      // Level system (v5.19): each stake round is its own XP event
      // (finish + win/2nd, times the stake multiplier; a seat whose
      // socket is gone left mid-round = 0 XP).
      const hasBots = room.seats.some((x) => x.isBot);
      const left = !s.connected;
      const xp = xpForMatch({ mode: 'friends', bet, hasBots, won, rank, roundsWon: 0, left });
      const xpMatchKey = room.code + '|m' + (room.matchNo || 1) + '|stake|r' + room.roundNo;
      try {
        const stub = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
        const p = stub.fetch('https://accounts.internal/internal/match-history', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone: s.accountPhone, mode, won, coinsDelta: share - bet, opponents, drawCards: room.drawCards[s.id] || 0, opponentPhones, bountyBonus: 0, roomCode: room.code, rank, winnerPhone: winnerSeat && !winnerSeat.isBot ? (winnerSeat.accountPhone || null) : null, xp, xpMatchKey, left }),
        }).catch(() => {});
        if (this.ctx.waitUntil) this.ctx.waitUntil(p);
      } catch { /* history is best-effort */ }
    }
  }

  // ------------------------------------------------------------ snapshots
  // photoSet (optional): seat ids whose photo this socket has already
  // received during 'playing'. A seat's photo (~54KB data URL at the
  // 40KB cap) is by far the heaviest field in a state; sending it on
  // every broadcast made each action ship ~61KB per photo'd seat. The
  // diet: while playing, a photo rides only the FIRST state a socket
  // receives; later states send photo:null and the client merges the
  // cached photo by seat id. Lobby/roundEnd states always carry photos
  // (they are rare and the lobby shows them prominently).
  snapshotFor(room, viewer, photoSet) {
    const g = room.game;
    const snap = {
      type: 'state',
      room: { code: room.code, mode: room.mode, rules: room.rules, status: room.status, hostSeatId: room.hostSeatId, roundNo: room.roundNo, quick: !!room.quick, bet: room.bet || 0, maxSeats: room.maxSeats || 4, liveKind: room.liveKind || null, tournament: room.tournament || null, decks: room.decksActive || 1, matchEndsAt: room.matchEndsAt || null, graceEndsAt: this.graceEndsAt(room) },
      you: { seatId: viewer.id, token: viewer.token },
      seats: room.seats.map((s, i) => ({
        id: s.id, name: s.name, isBot: s.isBot, ready: s.ready, connected: s.connected, inVoice: !!s.inVoice,
        nameColor: s.nameColor || null, title: s.title || null,
        cardSkin: s.cardSkin || 'classic', avatarFrame: s.avatarFrame || 'none', // Build 4 cosmetics
        equipped: s.equipped || {}, // Shop REMOVED: always {}
        afk: !!(room.afk && room.afk[s.id]), // Build 4: auto-play is covering this seat
        playerId: s.accountPlayerId || null, // Build 3: report/block from the room
        winStreak: s.winStreak || 0, // Build 3: pod flame
        bounty: room.bounty && room.bounty.seatId === s.id ? room.bounty.amount : 0, // Build 3
        avatar: s.avatar != null ? s.avatar : i % 4,
        photo: this.photoFor(room, s, photoSet),
        wins: s.wins != null ? s.wins : null,
        team: s.team, score: room.scores[s.id] || 0,
        cardCount: g ? g.hands[s.id].length : 0,
        rank: g && Array.isArray(g.finishOrder) ? (g.finishOrder.indexOf(s.id) + 1 || null) : null, // two-winners placement
        isCurrent: g ? G.currentSeatId(g) === s.id : false,
        isYou: s.id === viewer.id,
      })),
      chat: room.chat.slice(-30),
      events: room.lastEvents,
      stats: room.stats || {},
      roundStats: room.roundStats || {},
      game: null,
      winEmote: room.status === 'roundEnd' ? (room.winEmote || null) : null, // Build 4
      lastRound: room.status === 'roundEnd' ? room.lastRound : null,
      matchWinnerSeatId: this.matchWinner(room),
      spectators: (room.spectators || []).map((s) => ({ id: s.id, name: s.name })),
      rematch: room.status === 'roundEnd'
        ? { votes: (room.rematchVotes || []).slice(), needed: room.seats.filter((s) => !s.isBot).length }
        : null,
    };
    if (g) {
      snap.game = {
        phase: g.phase,
        yourHand: g.hands[viewer.id].slice(),
        topCard: G.topCard(g),
        discardTop: g.discard.slice(-4),
        currentColor: g.currentColor,
        direction: g.direction,
        drawPileCount: g.deck.length,
        pendingDraw: g.pendingDraw,
        pendingKind: g.pendingKind,
        finishOrder: Array.isArray(g.finishOrder) ? g.finishOrder.slice() : [],
        canChallenge: false, // v5.26.8: +4 challenge removed — always false
        youMustPickColor: g.phase === 'firstColor' && g.seats[0] === viewer.id,
        drewCardId: G.currentSeatId(g) === viewer.id ? g.drewCardId : null,
        unoSuspect: g.unoSuspect,
        unoWindow: this.unoWindowSnapshot(g),
        legalCardIds: G.legalPlays(g, viewer.id).map((c) => c.id),
        turnEndsAt: room.turnEndsAt || null,
        turnMs: (room.rules.timerSec || 30) * 1000,
        isYourTurn: G.currentSeatId(g) === viewer.id && g.phase === 'playing',
        lastPlaySeatId: room.lastPlaySeatId || null, // Shop REMOVED: inert, no consumer
      };
    }
    return snap;
  }

  // The PUBLIC snapshot for a spectator: same room/seat shell (card
  // counts only — seat rows never carry hands), but the game block
  // contains NO hand contents at all: yourHand is empty, nothing is
  // playable, and no per-player private field is present.
  snapshotForSpectator(room, spec) {
    const g = room.game;
    const snap = {
      type: 'state',
      room: { code: room.code, mode: room.mode, rules: room.rules, status: room.status, hostSeatId: room.hostSeatId, roundNo: room.roundNo, quick: !!room.quick, bet: room.bet || 0, maxSeats: room.maxSeats || 4, liveKind: room.liveKind || null, tournament: room.tournament || null, decks: room.decksActive || 1, matchEndsAt: room.matchEndsAt || null, graceEndsAt: this.graceEndsAt(room) },
      you: { seatId: spec.id, token: spec.token, spectator: true },
      seats: room.seats.map((s, i) => ({
        id: s.id, name: s.name, isBot: s.isBot, ready: s.ready, connected: s.connected, inVoice: !!s.inVoice,
        nameColor: s.nameColor || null, title: s.title || null,
        cardSkin: s.cardSkin || 'classic', avatarFrame: s.avatarFrame || 'none',
        equipped: s.equipped || {}, // Shop REMOVED: always {}
        afk: !!(room.afk && room.afk[s.id]),
        playerId: s.accountPlayerId || null,
        winStreak: s.winStreak || 0,
        bounty: room.bounty && room.bounty.seatId === s.id ? room.bounty.amount : 0,
        avatar: s.avatar != null ? s.avatar : i % 4,
        photo: s.photo || null,
        wins: s.wins != null ? s.wins : null,
        team: s.team, score: room.scores[s.id] || 0,
        cardCount: g ? g.hands[s.id].length : 0,
        rank: g && Array.isArray(g.finishOrder) ? (g.finishOrder.indexOf(s.id) + 1 || null) : null, // two-winners placement
        isCurrent: g ? G.currentSeatId(g) === s.id : false,
        isYou: false,
      })),
      chat: room.chat.slice(-30),
      events: room.lastEvents,
      stats: room.stats || {},
      roundStats: room.roundStats || {},
      game: null,
      winEmote: room.status === 'roundEnd' ? (room.winEmote || null) : null,
      lastRound: room.status === 'roundEnd' ? room.lastRound : null,
      matchWinnerSeatId: this.matchWinner(room),
      spectators: (room.spectators || []).map((s) => ({ id: s.id, name: s.name })),
      rematch: null,
    };
    if (g) {
      snap.game = {
        phase: g.phase,
        yourHand: [],
        topCard: G.topCard(g),
        discardTop: g.discard.slice(-4),
        currentColor: g.currentColor,
        direction: g.direction,
        drawPileCount: g.deck.length,
        pendingDraw: g.pendingDraw,
        pendingKind: g.pendingKind,
        finishOrder: Array.isArray(g.finishOrder) ? g.finishOrder.slice() : [],
        canChallenge: false,
        youMustPickColor: false,
        drewCardId: null,
        unoSuspect: g.unoSuspect,
        unoWindow: this.unoWindowSnapshot(g),
        legalCardIds: [],
        turnEndsAt: room.turnEndsAt || null,
        turnMs: (room.rules.timerSec || 30) * 1000,
        isYourTurn: false,
        lastPlaySeatId: room.lastPlaySeatId || null, // Shop REMOVED: inert, no consumer
      };
    }
    return snap;
  }

  matchWinner(room) {
    const hit = room.seats.find((s) => (room.scores[s.id] || 0) >= 500);
    return hit ? hit.id : null;
  }

  photoFor(room, seat, photoSet) {
    if (!seat.photo) return null;
    if (room.status !== 'playing' || !photoSet) return seat.photo;
    if (photoSet.has(seat.id)) return null;
    photoSet.add(seat.id);
    return seat.photo;
  }

  broadcast(room) {
    for (const s of room.seats) {
      if (s.isBot) continue;
      const ws = this.sockets.get(s.id);
      if (!ws) continue;
      let sent = this.photoSentWs.get(ws);
      if (!sent) { sent = new Set(); this.photoSentWs.set(ws, sent); }
      this.sendRaw(ws, this.snapshotFor(room, s, sent));
    }
    for (const spec of room.spectators || []) {
      const ws = this.specSockets.get(spec.id);
      if (ws) this.sendRaw(ws, this.snapshotForSpectator(room, spec));
    }
  }

  // ------------------------------------------------------------ voice chat
  // WebRTC mesh: the server never touches audio. It only tracks who is in
  // voice and relays SDP/ICE signaling between seats of the SAME room —
  // and since one object IS one room, cross-room delivery is impossible.
  voiceMembers(room, except) {
    return room.seats.filter((s) => s.inVoice && !s.isBot && s !== except);
  }

  leaveVoice(room, seat) {
    if (!seat.inVoice) return;
    seat.inVoice = false;
    for (const s of room.seats) {
      if (s.id !== seat.id) this.sendToSeat(s, { type: 'voice_peer_left', seatId: seat.id });
    }
  }

  // ------------------------------------------------------------ turn flow & timers
  // HARD-FINISH rule 2 plumbing: the engine owns the deadline flag
  // (game.unoDeadlineSeat); the room owns the actual clock.
  unoCallWindowMs() {
    const n = Number(this.env && this.env.UNO_CALL_WINDOW_MS);
    return n > 0 ? n : G.UNO_CALL_WINDOW_MS;
  }

  unoWindowSnapshot(g) {
    if (!g || !g.unoDeadlineSeat || !this.unoWindow) return null;
    if (this.unoWindow.seatId !== g.unoDeadlineSeat || g.phase !== 'playing') return null;
    const hand = g.hands[g.unoDeadlineSeat];
    if (!hand || hand.length !== 1) return null;
    return { seatId: g.unoDeadlineSeat, endsAt: this.unoWindow.at, ms: this.unoCallWindowMs() };
  }

  trackUnoEvents(room, events) {
    if (!events) return;
    for (const e of events) {
      if (e.type === 'uno_suspect') {
        this.unoWindow = { seatId: e.seatId, at: Date.now() + this.unoCallWindowMs() };
        const seat = room.seats.find((s) => s.id === e.seatId);
        if (seat && seat.isBot) {
          // Bots call UNO promptly — well inside the window — unless
          // this landing was one of their forgets (same probabilities
          // as decideBotAction's callUno gate): a forgetful bot never
          // calls and faces the catch / the window penalty like a
          // human. Paced rooms: the call rides the alarm at a
          // human-like 0.9–2.1s. Fast rooms: the instant bot chain
          // would race any alarm and change the bot's hand first, so
          // the call is delivered inline at the end of afterChange.
          const diff = room.botDifficulty || 'normal';
          const forget = diff === 'easy' ? 0.15 : diff === 'hard' ? 0 : 0.04;
          if (Math.random() >= forget) {
            if (this.pacingOn(room)) {
              this.botUno = { seatId: e.seatId, at: Date.now() + 900 + Math.random() * 1200 };
            } else {
              this.botUnoInline = e.seatId;
            }
          }
        }
      } else if (e.type === 'uno_called' || e.type === 'uno_caught'
        || e.type === 'finish_blocked' || e.type === 'uno_penalty') {
        if (this.unoWindow && this.unoWindow.seatId === e.seatId) this.unoWindow = null;
        if (this.botUno && this.botUno.seatId === e.seatId) this.botUno = null;
      } else if (e.type === 'round_end') {
        this.unoWindow = null;
        this.botUno = null;
      }
    }
  }

  afterChange(events) {
    const room = this.room;
    if (!room) return;
    const ev = Array.isArray(events) ? events : [];
    this.trackUnoEvents(room, ev);
    room.lastEvents = ev;
    this.countStats(room, ev);
    this.finishIfEnded(room);
    // Shop REMOVED (v5.26.7): winEffectAuxes() returns [] now, so
    // this latch guards an empty list. Kept, not deleted, so a
    // follow-up broadcast still cannot re-process round events.
    if (room.status === 'roundEnd' && room.winFxRound !== room.roundNo) {
      const aux = this.winEffectAuxes(room);
      if (aux.length) { room.winFxRound = room.roundNo; ev.push(...aux); }
    }
    // Shop REMOVED (v5.26.7): lastPlaySeatId is tracked but no
    // longer consumed (the cardtheme_fan watermark is gone).
    for (const e of ev) if (e && e.type === 'played' && e.seatId) room.lastPlaySeatId = e.seatId;
    this.captureReplayFrame(room); // Build 4 (no-op unless replayOn)
    this.broadcast(room);
    this.maybeBotReact(room, ev);
    this.schedule();
    // HARD-FINISH: a fast-room bot that remembered its UNO calls it
    // right here, inline — well inside the window, before the bot
    // chain can move the game on and change its hand.
    if (this.botUnoInline) {
      const seatId = this.botUnoInline;
      this.botUnoInline = null;
      const g2 = room.game;
      if (room.status === 'playing' && g2 && g2.phase === 'playing'
        && g2.unoDeadlineSeat === seatId && g2.hands[seatId] && g2.hands[seatId].length === 1) {
        const res = G.applyCallUno(g2, seatId);
        if (res.ok) this.afterChange(res.events);
      }
    }
  }

  // Bot personality: at most one reaction per event batch, per-bot
  // cooldown ≥20s, through the same broadcast humans use — clients
  // render the floating bubble over the bot's avatar identically.
  maybeBotReact(room, events) {
    const pick = pickBotReaction(events, room.seats);
    if (!pick) return;
    room.botReactAt = room.botReactAt || {};
    const now = Date.now();
    if (now - (room.botReactAt[pick.seatId] || 0) < 20000) return;
    room.botReactAt[pick.seatId] = now;
    this.broadcastAux({ type: 'reaction', seatId: pick.seatId, emoji: pick.emoji });
  }

  // Human pacing gate: on for real games; off when a test rig pins
  // the think time (UNO_BOT_THINK_MS) or the room opted out.
  // v5.26.6 FIX B: off during finish-out too — an abandoned match
  // plays out at machine pace so its result exists promptly.
  pacingOn(room) {
    if (room && room.botFinishOut) return false;
    if (!room || room.botPacing === false) return false;
    const fixed = Number(this.env && this.env.UNO_BOT_THINK_MS);
    return !(fixed > 0);
  }

  // Mirrors the Node schedule(): every state change restarts the current
  // player's 30s clock, recomputes the bot-move deadline and registers
  // the single DO alarm at whichever deadline comes first. Deadlines are
  // timestamps; registration is synchronous (the constructor path must
  // never await — see the restore note in the constructor).
  schedule() {
    const room = this.room;
    // v5.26.3: while the timers are frozen for a grace window, no
    // deadline may be re-derived — the frozen values are the truth
    // until a human returns (resumeTimers) or the window lapses.
    if (room && room.resumePause) { this.scheduleAlarm(); return; }
    this.pendingBotAt = null;
    this.pendingAfkAt = null;
    if (!room) { this.scheduleAlarm(); return; }
    const g = room.game;
    if (room.status !== 'playing' || !g || g.phase === 'finished') {
      this.nextCatchAt = null;
      this.unoWindow = null; // HARD-FINISH: timers cancel at round end
      this.botUno = null;
      this.scheduleAlarm();
      return;
    }
    // HARD-FINISH janitor: keep the room clock in lockstep with the
    // engine's deadline flag. A window whose seat no longer holds
    // exactly 1 card is moot; a deadline with no clock (e.g. after a
    // restore edge) gets a fresh full window.
    if (g.unoDeadlineSeat && g.hands[g.unoDeadlineSeat] && g.hands[g.unoDeadlineSeat].length === 1) {
      if (!this.unoWindow || this.unoWindow.seatId !== g.unoDeadlineSeat) {
        this.unoWindow = { seatId: g.unoDeadlineSeat, at: Date.now() + this.unoCallWindowMs() };
      }
      // A bot's prompt call is armed ONLY by trackUnoEvents (the
      // forget gate lives there); the janitor just drops a stale one.
      if (this.botUno && this.botUno.seatId !== g.unoDeadlineSeat) this.botUno = null;
    } else {
      this.unoWindow = null;
      this.botUno = null;
    }
    room.turnEndsAt = Date.now() + room.rules.timerSec * 1000;
    const currentId = g.phase === 'firstColor' ? g.seats[0] : G.currentSeatId(g);
    const current = room.seats.find((s) => s.id === currentId);
    // Build 4 AFK: an AFK human's turn is auto-played on a short fuse
    // (the inline chain usually beats the alarm to it; this is the
    // recovery net, exactly like pendingBotAt for bots).
    if (current && !current.isBot && room.afk && room.afk[currentId]) {
      this.pendingAfkAt = Date.now() + 600;
    }
    if (current && current.isBot) {
      // UNO_BOT_THINK_MS (test-only override): pin the alarm fallback to
      // a fixed think time so the inline-chain regression can prove bots
      // move WITHOUT the alarm ever coming due.
      // v5.26.6 FIX B: the pin is ignored during finish-out — a
      // 60s fallback fuse would stall the abandoned match for a
      // minute per 24-move chain chunk; finish-out plays at machine
      // pace (120-300ms) so its result exists promptly.
      const fixed = room.botFinishOut ? 0 : Number(this.env && this.env.UNO_BOT_THINK_MS);
      // PACING: with human pacing on, the inline chain owns bot moves;
      // the alarm is only a recovery net if the chain dies (eviction),
      // so its fuse must sit beyond the chain's whole horizon (8.5s cap
      // + one max delay). A shorter fuse fires mid-"thought" and moves
      // the bot robot-fast, defeating the pacing entirely.
      this.pendingBotAt = Date.now() + (fixed > 0 ? fixed
        : this.pacingOn(room) ? 12500
        : 120 + Math.random() * 180);
    }
    if (g.unoSuspect) {
      if (!this.nextCatchAt) this.nextCatchAt = Date.now() + 1500;
    } else {
      this.nextCatchAt = null;
    }
    this.scheduleAlarm();
  }

  // The single DO alarm is always the earliest pending deadline.
  alarmTime() {
    const times = [];
    const room = this.room;
    // v5.26.3: frozen game deadlines do not count while the timers
    // are paused for a grace window — only the grace expiry itself.
    const paused = !!(room && room.resumePause);
    if (room && room.status === 'playing' && room.turnEndsAt && !paused) times.push(room.turnEndsAt);
    if (this.pendingBotAt && !paused) times.push(this.pendingBotAt);
    if (this.pendingAfkAt && !paused) times.push(this.pendingAfkAt);
    if (this.nextCatchAt && !paused) times.push(this.nextCatchAt);
    if (this.unoWindow && !paused) times.push(this.unoWindow.at);
    if (this.botUno && !paused) times.push(this.botUno.at);
    if (room && room.reserved) times.push(room.reserved.expiresAt);
    if (room && room.liveKind === 'division' && room.status === 'playing' && room.matchEndsAt) times.push(room.matchEndsAt);
    // v5.26.6 FIX B: while a finish-out runs, a 1s heartbeat keeps
    // the alarm coming so the roundEnd service below fires (a
    // roundEnd room otherwise has no deadlines left to arm) and the
    // bot/AFK chains keep advancing after an eviction. The beat is a
    // PERSISTED timestamp (room.finishOutBeatAt), never Date.now() +
    // 1000 computed here: the constructor registers the persisted
    // deadlines exactly as saved, and a freshly derived later time
    // would cancel the very alarm delivery waking the object
    // ("alarm handler canceled with requestScheduledAlarm" — seen
    // live). A persisted beat in the past simply delivers at once.
    if (room && room.botFinishOut && Number.isFinite(room.finishOutBeatAt)) times.push(room.finishOutBeatAt);
    if (room && room.grace) {
      for (const e of Object.values(room.grace)) {
        if (e && Number.isFinite(e.expiresAt)) times.push(e.expiresAt);
      }
    }
    return times.length ? Math.min(...times) : null;
  }

  // Synchronous registration from the current deadlines (see schedule()
  // for why this is never awaited in constructor/schedule paths).
  scheduleAlarm() {
    const at = this.alarmTime();
    if (at !== null) {
      this.ctx.storage.setAlarm(at);
    } else {
      this.ctx.storage.deleteAlarm();
    }
  }

  // Awaited registration, used by persistAndArm at handler boundaries
  // (never inside blockConcurrencyWhile — see the constructor note).
  async armAlarm() {
    const at = this.alarmTime();
    if (at !== null) {
      await this.ctx.storage.setAlarm(at);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  async alarm() {
    const room = this.room;
    if (!room) return;
    const now = Date.now();
    const g = room.game;
    let acted = false; // a state change happened -> bots may be up next

    // v5.26.3 resume: grace expiry is the first deadline the alarm
    // serves — it can destroy the room, so nothing below may run
    // against a room that is already gone.
    if (room.grace && Object.keys(room.grace).length) {
      const anyExpired = Object.values(room.grace).some((e) => e && e.expiresAt <= now);
      if (anyExpired) {
        const destroyed = await this.expireGrace(room, now);
        await this.persistAndArm();
        if (destroyed || !this.room) return;
      }
    }
    // v5.26.6 FIX B (finish-out service): a bot match playing itself
    // out after its human dropped. runFinishOut advances a finished
    // round (next round, or destroy + finished tombstone at
    // match-over) and plays a live round inline. (Playing rooms need
    // no service here beyond the runFinishOut call at the end of
    // alarm() — the heartbeat in alarmTime keeps the ticks coming.)
    // A human back at the table clears botFinishOut on rejoin, so
    // this block can only fire with nobody connected.
    if (this.room && this.room.botFinishOut && this.room.status === 'roundEnd'
        && this.room.game && this.room.game.phase === 'finished'
        && !this.room.seats.some((s) => !s.isBot && s.connected)) {
      await this.runFinishOut();
      await this.persistAndArm();
      return;
    }
    // v5.26.3: while the timers are frozen for a grace window, no
    // game deadline may fire — not the turn clock, not a bot move,
    // not the UNO window. The alarm re-arms for the grace expiry.
    if (room.resumePause) {
      await this.persistAndArm();
      return;
    }

    // Live-match reservation expiry: a matched player who never claimed
    // their seat within the window loses the room; the partner who DID
    // show up is told opponent_gone (no stake was ever taken — stakes
    // move at match start, which never happened).
    if (room.reserved && now >= room.reserved.expiresAt) {
      const unclaimed = room.seats.some((s) => s.ticket && !s.claimed);
      if (unclaimed) {
        // v5.26.3: a claimed seat that dropped into its waiting grace
        // may still come back (and the partner may still claim) — the
        // grace now governs the room, so the reservation deadline is
        // moot instead of destroying the room under them.
        const claimedInGrace = room.seats.some((s) => s.claimed && room.grace && room.grace[s.id]);
        if (claimedInGrace) {
          room.reserved = null;
        } else {
          for (const s of room.seats) {
            if (s.claimed && !s.isBot) this.sendToSeat(s, { type: 'opponent_gone' });
          }
          await this.destroyRoom(null);
          await this.persistAndArm();
          return;
        }
      } else {
        room.reserved = null; // both claimed — the deadline is moot
      }
    }

    // Bot UNO-catch sweep (was a 1.5s setInterval in the Node server).
    if (this.nextCatchAt && now >= this.nextCatchAt) {
      this.nextCatchAt = null;
      if (g && room.status === 'playing' && g.unoSuspect) {
        const suspect = room.seats.find((s) => s.id === g.unoSuspect);
        const bot = room.seats.find((s) => s.isBot && s.id !== g.unoSuspect);
        if (suspect && !suspect.isBot && bot && Math.random() < catchProbFor(room.botDifficulty)) {
          const res = G.applyCatchUno(g, bot.id, g.unoSuspect);
          if (res.ok) { this.afterChange(res.events); acted = true; }
        }
        if (g.unoSuspect) this.nextCatchAt = now + 1500;
      }
    }

    // HARD-FINISH: a bot whose UNO window is open calls UNO promptly.
    if (this.room && this.botUno && now >= this.botUno.at) {
      const bu = this.botUno;
      this.botUno = null;
      const gg = this.room.game;
      if (this.room.status === 'playing' && gg && gg.phase === 'playing'
        && gg.unoDeadlineSeat === bu.seatId && gg.hands[bu.seatId] && gg.hands[bu.seatId].length === 1) {
        const res = G.applyCallUno(gg, bu.seatId);
        if (res.ok) { this.afterChange(res.events); acted = true; }
      }
    }

    // HARD-FINISH: UNO-call window expiry — the +2 lands whenever it
    // fires, even if the turn has long since moved on.
    if (this.room && this.unoWindow && now >= this.unoWindow.at) {
      const uw = this.unoWindow;
      this.unoWindow = null;
      const gg = this.room.game;
      if (this.room.status === 'playing' && gg && gg.phase === 'playing') {
        const res = G.applyUnoPenalty(gg, uw.seatId);
        if (res.ok) { this.afterChange(res.events || []); acted = true; }
      }
    }

    // Bot move due? (The alarm is the FALLBACK driver — the inline chain
    // normally plays bots inside the action's own invocation. This path
    // covers chains cut short by the safety cap or an eviction.)
    if (this.room && this.pendingBotAt && now >= this.pendingBotAt) {
      this.pendingBotAt = null;
      this.botAct();
      acted = true;
    }

    // AFK auto-play due? (Build 4 — same fallback role as pendingBotAt.)
    if (this.room && this.pendingAfkAt && now >= this.pendingAfkAt) {
      this.pendingAfkAt = null;
      await this.runAfkChain();
      acted = true;
    }

    // Division match clock: at the 10-minute deadline the player
    // holding the LOWER hand value wins; equal values draw.
    const roomD = this.room;
    if (roomD && roomD.liveKind === 'division' && roomD.status === 'playing'
        && roomD.matchEndsAt && now >= roomD.matchEndsAt
        && roomD.game && roomD.game.phase !== 'finished') {
      this.divisionTimeout(roomD);
      acted = true;
    }

    // Turn timer due? (Re-read state: botAct may have changed everything.)
    const room2 = this.room;
    if (room2 && room2.status === 'playing' && room2.game && room2.game.phase !== 'finished'
        && room2.turnEndsAt && Date.now() >= room2.turnEndsAt) {
      const gg = room2.game;
      const seatId = gg.phase === 'firstColor' ? gg.seats[0] : G.currentSeatId(gg);
      const res = G.applyTimeout(gg, seatId);
      // Build 4 AFK bookkeeping: a HUMAN seat whose turn clock expires
      // twice in a row is marked AFK — from then on the server plays
      // their turns for them until they act manually again. (A manual
      // game action resets the streak — see handle().)
      const tSeat = room2.seats.find((s) => s.id === seatId);
      if (tSeat && !tSeat.isBot && res && res.ok) {
        room2.timeoutStreak = room2.timeoutStreak || {};
        room2.afk = room2.afk || {};
        room2.timeoutStreak[seatId] = (room2.timeoutStreak[seatId] || 0) + 1;
        if (room2.timeoutStreak[seatId] >= 2) room2.afk[seatId] = true;
      }
      this.afterChange(res.events || []);
      acted = true;
    }

    // A timeout resolution (or a fallback bot move) can hand the turn to
    // another bot — run the chain so it does not wait for another alarm.
    if (acted && this.room) { await this.runBotChain(); await this.runAfkChain(); }

    // v5.26.6 FIX B: drive a finish-out inline (runFinishOut loops
    // the bot/AFK chains to the round's end and advances/destroys
    // between rounds); re-arm its persisted 1s beat so the alarm
    // remains the fallback for windows, evictions and no-progress
    // breaks. This runs on every alarm tick while a finish-out is
    // active, acted or not.
    if (this.room && this.room.botFinishOut) {
      this.room.finishOutBeatAt = Date.now() + 1000;
      await this.runFinishOut();
    }

    // Never let persistence fail this handler: a throwing alarm() gets
    // its alarm discarded by the runtime once retries run out, which
    // would freeze the room for good. persistAndArm also re-registers
    // the alarm for whatever deadline comes next.
    await this.persistAndArm();
  }

  // Division: the 10-minute match clock expired mid-round. Lower
  // hand value wins (engine handValue: numbers face, actions 20,
  // wilds 50); a tie is a draw. The round is force-finished and the
  // normal finishIfEnded -> recordHistory path scores it.
  divisionTimeout(room) {
    const g = room.game;
    if (!g || g.phase === 'finished') return;
    const values = room.seats.map((s) => ({ seat: s, value: G.handValue(g.hands[s.id] || []) }));
    values.sort((a, b) => a.value - b.value);
    if (values.length >= 2 && values[0].value === values[1].value) {
      room.divisionDraw = true;
      g.winnerSeatId = null;
    } else if (values.length) {
      g.winnerSeatId = values[0].seat.id;
    }
    g.phase = 'finished';
    this.afterChange([{ type: 'match_timeout', seatId: g.winnerSeatId }]);
  }

  // Division: disconnect / leave mid-match = LOSS for the departing
  // side; the opponent is awarded the win through the same finish
  // path as a natural result.
  divisionForfeit(room, loserSeat) {
    if (!room || room.liveKind !== 'division' || room.status !== 'playing' || !room.game) return;
    if (room.game.phase === 'finished') return;
    const winner = room.seats.find((s) => s.id !== loserSeat.id && !s.isBot);
    if (!winner) return;
    room.game.winnerSeatId = winner.id;
    room.game.phase = 'finished';
    // v5.26.4 FIX 3.4: remember WHO forfeited, on the finished game
    // itself — the tombstone carries it, so a late rejoiner can be
    // told they lost BY FORFEIT rather than by a natural finish. A
    // fresh round replaces room.game (startRound), so this can never
    // go stale across rounds.
    room.game.forfeitSeatId = loserSeat.id;
    this.afterChange([{ type: 'forfeit', seatId: loserSeat.id }]);
  }

  // ------------------------------------------------------------ bots
  // INLINE bot chain (the primary bot driver). Production measurement
  // (2026-11-22) showed bots taking 19–39s per move even with a
  // 120–300ms think time: the bottleneck is the DO alarm/wake path, not
  // the think time. So after any state change, if the current seat is a
  // bot, play the whole bot sequence INSIDE this invocation — each
  // botAct broadcasts through afterChange as usual, the client receives
  // the states back-to-back and its flight animations pace the visuals.
  // The chain stops at the first human seat, at round end, or at a
  // safety cap of 24 consecutive bot actions; pendingBotAt + the alarm
  // remain armed as the fallback for a chain cut short (cap/eviction).
  // Re-entrancy: botAct -> afterChange -> schedule() never re-enters
  // the chain (it only runs from handler boundaries); the flag is a
  // belt-and-braces guard.
  async runBotChain() {
    // v5.26.3: no bot moves while the timers are frozen for a grace window.
    if (this.room && this.room.resumePause) return;
    if (this.botChain) return;
    this.botChain = true;
    const startedAt = Date.now();
    try {
      for (let n = 0; n < 24; n++) {
        const room = this.room;
        if (!room || room.status !== 'playing' || !room.game || room.game.phase === 'finished') break;
        const g = room.game;
        const seatId = g.phase === 'firstColor' ? g.seats[0] : G.currentSeatId(g);
        const seat = room.seats.find((s) => s.id === seatId);
        if (!seat || !seat.isBot) break;
        // HUMAN PACING: wait a human-like beat before this move,
        // sized by the decision the bot is about to face (a peek —
        // botAct re-decides fresh after the wait, so a state change
        // during the pause, e.g. a UNO catch, is always honored).
        // The chain's total wait is capped (~8.5s): past the cap the
        // remaining bots act at minimum delay. The turn ring on the
        // current bot's avatar shows throughout the pause.
        if (this.pacingOn(room) && Date.now() - startedAt >= 8500) {
          // Past the chain cap: keep a minimum human beat instead of
          // acting instantly (zero-delay moves read as machine-gun play).
          await sleepMs(300);
        } else if (this.pacingOn(room) && Date.now() - startedAt < 8500) {
          const peek = decideBotAction(g, seatId, room.botDifficulty || 'normal');
          const delay = botDelayMs(g, seatId, peek);
          if (delay > 0) await sleepMs(delay);
          // Re-validate after the pause: the room may have ended or
          // the turn may have moved on while the bot "thought".
          const room2 = this.room;
          if (!room2 || room2.status !== 'playing' || !room2.game || room2.game.phase === 'finished') break;
          const g2 = room2.game;
          const curId = g2.phase === 'firstColor' ? g2.seats[0] : G.currentSeatId(g2);
          if (curId !== seatId) continue;
        }
        this.pendingBotAt = null; // inline supersedes this action's alarm deadline
        this.botAct();
      }
    } finally {
      this.botChain = false;
    }
  }

  botAct() {
    const room = this.room;
    if (!room) return;
    // v5.26.3: no bot moves while the timers are frozen for a grace window.
    if (room.resumePause) return;
    const g = room.game;
    if (!g || room.status !== 'playing' || g.phase === 'finished') return;
    const seatId = g.phase === 'firstColor' ? g.seats[0] : G.currentSeatId(g);
    const seat = room.seats.find((s) => s.id === seatId);
    if (!seat || !seat.isBot) return;
    this.autoAct(seatId);
  }

  // One heuristic action for the CURRENT seat — shared by botAct and
  // the Build 4 AFK auto-play (which plays a gone-quiet human's turn
  // with the normal-difficulty brain).
  autoAct(seatId) {
    const room = this.room;
    const g = room.game;
    const action = decideBotAction(g, seatId, room.botDifficulty || 'normal');
    let res;
    switch (action.kind) {
      case 'firstColor':
        res = G.applyFirstColor(g, seatId, action.color);
        break;
      case 'draw':
        res = G.applyDraw(g, seatId);
        break;
      default:
        res = G.applyPlay(g, seatId, action.cardId, { chosenColor: action.chosenColor, callUno: action.callUno });
        if (!res.ok) res = G.applyDraw(g, seatId); // never stall the game
    }
    this.afterChange(res.events || []);
  }

  // Build 4 AFK chain: while the current seat is a human marked AFK,
  // play their turn for them (same boundary discipline as the bot
  // chain — runs inside the current invocation, capped for safety).
  async runAfkChain() {
    // v5.26.3: no AFK auto-play while the timers are frozen for a grace window.
    if (this.room && this.room.resumePause) return;
    for (let n = 0; n < 24; n++) {
      const room = this.room;
      if (!room || room.status !== 'playing' || !room.game || room.game.phase === 'finished') break;
      const g = room.game;
      const seatId = g.phase === 'firstColor' ? g.seats[0] : G.currentSeatId(g);
      const seat = room.seats.find((s) => s.id === seatId);
      if (!seat || seat.isBot || !room.afk || !room.afk[seatId]) break;
      this.pendingAfkAt = null; // inline supersedes the alarm deadline
      this.autoAct(seatId);
    }
  }

  // ------------------------------------------------------------ chat & reactions (Phase 1)
  // One chat pipeline for players and spectators: 300 chars max, 1
  // message per second per socket (excess is dropped silently), last
  // 30 kept in room memory and shipped in every snapshot — so a new
  // joiner's first snapshot already carries the recent history. Each
  // message also goes out as a lightweight chat_msg so clients can
  // badge unread messages without diffing snapshots.
  doChat(ws, room, who, msg) {
    const now = Date.now();
    // Build 3: an admin mute silences room chat too (server-side).
    if ((who.mutedUntil || 0) > now) return this.sendError(ws, 'You are muted for a while 🔇');
    if (now - (this.chatRate.get(ws) || 0) < 1000) return;
    const text = String(msg.text || '').trim().slice(0, 300);
    if (!text) return;
    this.chatRate.set(ws, now);
    const entry = { seatId: who.id, name: who.name, text, ts: now };
    room.chat.push(entry);
    if (room.chat.length > 30) room.chat.splice(0, room.chat.length - 30);
    this.broadcastAux({ type: 'chat_msg', seatId: entry.seatId, name: entry.name, text: entry.text, ts: entry.ts });
    return this.broadcast(room);
  }

  // Quick emoji reactions: a strict 6-emoji whitelist, lightly rate
  // limited, broadcast to the whole room (players + spectators).
  doReaction(ws, room, fromId, msg) {
    const now = Date.now();
    if (now - (this.reactRate.get(ws) || 0) < 300) return;
    if (!REACTION_EMOJIS.includes(msg.emoji)) return;
    this.reactRate.set(ws, now);
    this.broadcastAux({ type: 'reaction', seatId: fromId, emoji: msg.emoji });
  }

  // Build 4 table stickers: a separate 8-sticker whitelist rendered
  // BIG over the sender's pod. Slower rate limit than reactions
  // (1 per 800ms per socket) — stickers are loud by design.
  doSticker(ws, room, fromId, msg) {
    const now = Date.now();
    if (now - (this.stickerRate.get(ws) || 0) < 800) return;
    if (!STICKERS.includes(msg.sticker)) return;
    this.stickerRate.set(ws, now);
    this.broadcastAux({ type: 'sticker', seatId: fromId, sticker: msg.sticker });
  }

  // Build 4 win emote: only the round winner (or their team, in 2v2)
  // may celebrate, and only while the result screen is up. The pick
  // rides the snapshot too, so a late state still shows it.
  doWinEmote(ws, room, seat, msg) {
    if (room.status !== 'roundEnd' || !room.lastRound) return this.sendError(ws, 'The round is not over yet');
    if (!WIN_EMOTES.includes(msg.emote)) return this.sendError(ws, 'Unknown emote');
    const winner = room.seats.find((s) => s.id === room.lastRound.winnerSeatId);
    const isWinner = winner && (seat.id === winner.id || seat.id === room.lastRound.winner2SeatId || (seat.team && winner.team && seat.team === winner.team));
    if (!isWinner) return this.sendError(ws, 'Only the winner celebrates 😄');
    room.winEmote = { seatId: seat.id, emote: msg.emote };
    this.broadcastAux({ type: 'win_emote', seatId: seat.id, emote: msg.emote });
    return this.broadcast(room);
  }

  // What a spectator's socket may do: chat, react, take a freed seat
  // before the game starts, or leave. Everything else is refused.
  async handleSpectator(ws, room, spec, msg) {
    switch (msg.type) {
      case 'chat':
        return this.doChat(ws, room, spec, msg);
      case 'reaction':
        return this.doReaction(ws, room, spec.id, msg);
      case 'sticker':
        return this.doSticker(ws, room, spec.id, msg);
      case 'take_seat': {
        if (room.liveKind) return this.sendError(ws, 'Live matches have no open seats');
        if (room.status !== 'waiting') return this.sendError(ws, 'The game already started — keep watching');
        if (room.seats.length >= (room.maxSeats || 4)) return this.sendError(ws, 'That room is full');
        const ident = await this.sessionIdentity(msg);
        if (ident.invalid) return this.sendError(ws, 'Session expired — please log in again');
        if (ident.banned) return this.sendError(ws, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে');
        room.spectators = room.spectators.filter((s) => s.id !== spec.id);
        this.specSockets.delete(spec.id);
        const seat = this.makeSeat(spec.name, false, msg.avatar);
        if (ident.account) this.applyIdentity(seat, msg, ident.account);
        else if (spec.photo) seat.photo = spec.photo;
        room.seats.push(seat);
        room.scores[seat.id] = 0;
        this.bindSocket(ws, seat);
        this.reportRoom('waiting');
        // Shop REMOVED (v5.26.7): no entry aux rides this broadcast any more.
        const entryAux = this.entryEffectAux(seat);
        this.afterChange(entryAux ? [entryAux] : []);
        return;
      }
      case 'leave': {
        room.spectators = room.spectators.filter((s) => s.id !== spec.id);
        this.specSockets.delete(spec.id);
        try { ws.serializeAttachment({}); } catch { /* ignore */ }
        return this.broadcast(room);
      }
      default:
        return this.sendError(ws, 'Spectators can watch, chat and react — not play');
    }
  }

  // ------------------------------------------------------------ ws events
  async webSocketMessage(ws, message) {
    let msg;
    try {
      msg = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message));
    } catch {
      return this.sendError(ws, 'Bad message');
    }
    // WS HEARTBEAT (v5.26.3): the client's liveness probe. Answer with
    // one tiny frame and return — no game handling, no bot chain, no
    // persist/alarm re-arm: a probe every ~25s per socket must stay
    // cheap, and a probe must never mutate room state. A dead
    // connection is detected client-side (no pong within two
    // intervals closes the socket, and the normal onclose reconnect
    // path takes over); the server never pings first.
    if (msg && msg.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* socket is gone */ }
      return;
    }
    try {
      await this.handle(ws, msg);
    } catch (e) {
      this.sendError(ws, 'Server error: ' + e.message);
    }
    // Any action (play/draw/pass/pick_color, game start,
    // round start) may hand the turn to a bot — run the bot chain
    // inline, in this same invocation, before persisting. The AFK
    // chain rides the same boundary for gone-quiet humans (Build 4).
    if (this.room) { await this.runBotChain(); await this.runAfkChain(); }
    await this.persistAndArm();
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment();
    if (att && att.specId) {
      // A spectator socket closed: drop them from the watching list.
      if (this.specSockets.get(att.specId) !== ws) return;
      this.specSockets.delete(att.specId);
      const room = this.room;
      if (room && (room.spectators || []).some((s) => s.id === att.specId)) {
        room.spectators = room.spectators.filter((s) => s.id !== att.specId);
        this.broadcast(room);
        await this.persistAndArm();
      }
      return;
    }
    if (!att || !att.seatId) return;
    // A stale socket (seat already rebound to a newer one) changes nothing.
    if (this.sockets.get(att.seatId) !== ws) return;
    this.sockets.delete(att.seatId);
    const room = this.room;
    if (!room) return;
    const seat = room.seats.find((s) => s.id === att.seatId);
    if (!seat) return;
    this.notePossibleForfeit(room, seat); // Build 3 fair-play
    this.leaveVoice(room, seat);
    seat.connected = false;
    // DIVISION: disconnect = LOSS IMMEDIATELY (owner rule, UNCHANGED).
    // The forfeit is recorded BEFORE anything below can tear the room
    // down, exactly as before — and Division never gets a grace
    // window, in either status (see the playing branch below and
    // handleWaitingDisconnect).
    if (room.liveKind === 'division' && room.status === 'playing') {
      this.divisionForfeit(room, seat);
    }
    if (room.status === 'waiting') {
      await this.handleWaitingDisconnect(room, seat);
      return;
    }
    if (room.status === 'playing' || room.status === 'roundEnd') {
      if (room.liveKind === 'division') {
        // No grace, ever: the forfeit above already decided the match.
        // Once nobody is left to see the result screen the room dies
        // at once — writeTombstone (via destroyRoom) keeps the result
        // for a late rejoin for 30 minutes.
        this.broadcast(room);
        if (!room.seats.some((s) => !s.isBot && s.connected)) {
          await this.destroyRoom(null);
          return;
        }
        this.schedule();
        await this.persistAndArm();
        return;
      }
      // v5.26.3 resume: an unexpected socket drop opens a grace
      // window instead of destroying the game. VOLUNTARY leave never
      // reaches this handler (leave unbinds the socket first, so the
      // close arrives with no seat attachment and returns above).
      this.startGrace(room, seat, this.isBotGame(room) ? 'bot' : 'live');
      const anyHuman = room.seats.some((s) => !s.isBot && s.connected);
      if (!anyHuman) {
        // Last human gone: the game waits out the grace with its
        // timers frozen (bot games) — the client shows its
        // reconnecting overlay and the player resumes where they left.
        this.pauseTimersForGrace(room);
        this.broadcast(room);
        await this.persistAndArm();
        return;
      }
      // Other humans remain: the game continues (AFK covers the empty
      // seat's turns) and the table is told the seat is reconnecting.
      this.notifyReconnecting(room, seat);
      this.broadcast(room);
      this.schedule();
      await this.persistAndArm();
      return;
    }
    this.broadcast(room);
    this.schedule();
    await this.persistAndArm();
  }

  // v5.26.3 resume: a waiting room survives a socket drop for 60s.
  // Division is the exception — a matched player vanishing before the
  // start cancels the match at once (no grace), exactly as before.
  // Friend/live waiting rooms keep the seat; the partner is told the
  // player is reconnecting, and the room only dies when the window
  // lapses (see expireGrace).
  async handleWaitingDisconnect(room, seat) {
    if (room.liveKind === 'division') {
      for (const s of room.seats) {
        if (s.id !== seat.id && s.claimed) this.sendToSeat(s, { type: 'opponent_gone' });
      }
      await this.destroyRoom(null);
      return;
    }
    this.startGrace(room, seat, 'waiting');
    if (room.liveKind) {
      for (const s of room.seats) {
        if (s.id !== seat.id && s.claimed && s.connected) this.sendToSeat(s, { type: 'opponent_reconnecting', seatId: seat.id, graceEndsAt: (room.grace[seat.id] || {}).expiresAt || null });
      }
    } else {
      this.notifyReconnecting(room, seat);
    }
    this.broadcast(room);
    await this.persistAndArm();
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  // ------------------------------------------------------------ message handling
  async handle(ws, msg) {
    switch (msg.type) {
      case 'create_bot_game': {
        if (this.room) return this.sendError(ws, 'Leave this room first');
        const ident = await this.sessionIdentity(msg);
        if (ident.invalid) return this.sendError(ws, 'Session expired — please log in again');
        if (ident.banned) return this.sendError(ws, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে');
        if (await this.maintenanceOn()) return this.sendError(ws, 'সার্ভার রক্ষণাবেক্ষণ চলছে, কিছুক্ষণ পরে আবার চেষ্টা করুন');
        const seat = this.makeSeat(msg.name, false, msg.avatar);
        if (ident.account) this.applyIdentity(seat, msg, ident.account);
        seat.ready = true;
        // Build 4: a hardcore quick stake is doubled server-side, so
        // the snapshot's bet (which the wallet flow reads) is the real
        // amount at risk. The clamp runs AFTER the doubling and caps
        // at the max configured tier — 100M stays the max even in
        // hardcore (owner rule, v5.22).
        // Tier-validation (v5.22): the BASE tier must be 0 or a list
        // member — checked on msg.bet BEFORE the hardcore doubling
        // (the doubled stake is then capped at maxTier; 100M stays
        // the max even in hardcore). An omitted bet is free.
        const betCheck = await this.validateBet(msg.bet);
        if (!betCheck.ok) {
          return this.sendError(ws, betCheck.reason === 'no-settings'
            ? 'স্টেক সেটিংস পড়া যায়নি — আবার চেষ্টা করুন'
            : 'অবৈধ স্টেক — তালিকা থেকে একটি স্টেক নির্বাচন করুন');
        }
        const cap = await this.maxTier();
        const botBet = msg.quick && msg.rules && msg.rules.hardcore ? clampBet(msg.bet * 2, cap) : clampBet(msg.bet, cap);
        const room = this.makeRoom(seat, 'classic', msg.rules || {}, { quick: !!msg.quick, bet: botBet, cap });
        room.botDifficulty = ['easy', 'normal', 'hard'].includes(msg.difficulty) ? msg.difficulty : 'normal';
        room.botPacing = msg.pacing !== false;
        this.bindSocket(ws, seat);
        const bots = Math.min(3, Math.max(1, msg.botCount || 1));
        // Bots get distinct random avatars per match, preferring characters
        // the human did not pick.
        const pool = [0, 1, 2, 3].filter((a) => a !== seat.avatar);
        for (let i = pool.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [pool[i], pool[j]] = [pool[j], pool[i]];
        }
        for (let i = 0; i < bots; i++) {
          const bot = this.makeSeat(BOT_NAMES[i % BOT_NAMES.length], true, pool[i % pool.length]);
          bot.ready = true;
          room.seats.push(bot);
          room.scores[bot.id] = 0;
        }
        // Shop REMOVED (v5.26.7): no entry aux rides this broadcast any more.
        const entryAux = this.entryEffectAux(seat);
        this.startRound(room, entryAux ? [entryAux] : []);
        return;
      }
      case 'create_room': {
        if (this.room) return this.sendError(ws, 'Leave this room first');
        const ident = await this.sessionIdentity(msg);
        if (ident.invalid) return this.sendError(ws, 'Session expired — please log in again');
        if (ident.banned) return this.sendError(ws, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে');
        if (await this.maintenanceOn()) return this.sendError(ws, 'সার্ভার রক্ষণাবেক্ষণ চলছে, কিছুক্ষণ পরে আবার চেষ্টা করুন');
        const seat = this.makeSeat(msg.name, false, msg.avatar);
        if (ident.account) this.applyIdentity(seat, msg, ident.account);
        // The host is implicitly ready: creating the room IS their
        // ready signal (their button is Start, not Ready). Without
        // this, the host's own seat row showed "not ready" forever
        // while Start actually worked — the display disagreed with
        // the server's gate (user report 2026-11-22).
        seat.ready = true;
        // Build 3: a tournament match room carries its bracket context
        // and plays as a single decisive round (quick semantics).
        const tourney = msg.tournament && Number.isFinite(Number(msg.tournament.tid)) && Number.isFinite(Number(msg.tournament.matchId))
          ? { tid: Math.floor(Number(msg.tournament.tid)), matchId: Math.floor(Number(msg.tournament.matchId)) }
          : null;
        // Tier-validation (v5.22): the EFFECTIVE bet must be 0 (free)
        // or an exact member of the admin tier list — clamping alone
        // accepts a forged off-tier bet (e.g. 75,000). Tournament rooms
        // force bet 0, so only the friend-room bet is validated.
        const effBet = tourney ? 0 : msg.bet;
        const betCheck = await this.validateBet(effBet);
        if (!betCheck.ok) {
          return this.sendError(ws, betCheck.reason === 'no-settings'
            ? 'স্টেক সেটিংস পড়া যায়নি — আবার চেষ্টা করুন'
            : 'অবৈধ স্টেক — তালিকা থেকে একটি স্টেক নির্বাচন করুন');
        }
        const cap = await this.maxTier();
        const room = this.makeRoom(seat, msg.mode, msg.rules || {}, {
          cap,
          maxSeats: tourney ? 2 : msg.maxSeats,
          quick: !!tourney,
          tournament: tourney,
          // Stake spec (owner, 2026-11-24): a friend room may carry a
          // coin stake picked from the admin tier list (0 = free).
          bet: effBet,
        });
        this.bindSocket(ws, seat);
        this.reportRoom('waiting');
        // Shop REMOVED (v5.26.7): no entry aux rides this broadcast any more.
        const entryAux = this.entryEffectAux(seat);
        this.afterChange(entryAux ? [entryAux] : []);
        return;
      }
      case 'join_room': {
        const room = this.room;
        const code = String(msg.code || '').toUpperCase().trim();
        if (!room || room.code !== code) {
          // v5.26.3 resume: no live room under this code. A finished
          // match leaves a 30-minute tombstone — a late rejoin gets
          // the result, not 'Room not found'. A resume attempt for a
          // room that died with no result gets the stable 'room_gone'
          // signal the client keys its overlay off; a plain join with
          // a wrong code keeps the classic error.
          if (this.tombstone && this.tombstone.code === code && Date.now() < this.tombstone.expiresAt) {
            return this.sendRaw(ws, { type: 'match_result', ...this.tombstone });
          }
          if (msg.token) return this.sendRaw(ws, { type: 'room_gone', code });
          return this.sendError(ws, 'Room not found — check the code');
        }
        const ident = await this.sessionIdentity(msg);
        if (ident.invalid) return this.sendError(ws, 'Session expired — please log in again');
        if (ident.banned) return this.sendError(ws, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে');
        if (msg.token) {
          const existing = room.seats.find((s) => s.token === msg.token);
          if (existing && !existing.isBot) {
            // v5.26.3 resume: the seat token is bound to the seat's
            // account identity — a session resolving to a DIFFERENT
            // account may not steal the seat. A token-only rejoin
            // (guest seats, or a resume before the session is back)
            // still works: the 24-hex token itself is the secret.
            if (ident.account && existing.accountPhone && ident.account.phone !== existing.accountPhone) {
              return this.sendError(ws, 'This seat belongs to another player');
            }
            this.bindSocket(ws, existing);
            if (msg.name) existing.name = String(msg.name).slice(0, 20);
            const av = validAvatar(msg.avatar);
            if (av !== null) existing.avatar = av;
            if (ident.account) this.applyIdentity(existing, msg, ident.account);
            // A rejoin inside the grace window clears the seat's
            // grace and unfreezes the game timers (resumeTimers is a
            // no-op when nothing was paused).
            this.clearGrace(room, existing);
            this.resumeTimers(room);
            // v5.26.6 FIX B: a human back mid-finish-out cancels it
            // — the match is live again, and the seat is theirs to
            // play, not the AFK chain's. (The grace had already
            // lapsed, so this rejoin arrived after finish-out began.)
            if (room.botFinishOut) {
              room.botFinishOut = null;
              room.finishOutBeatAt = null;
              if (room.afk) delete room.afk[existing.id];
            }
            // v5.26.4 FIX 3.4: a finished Division match must never
            // be resumed as a live table. The room is still alive
            // here only because the OPPONENT is still connected —
            // the tombstone branch above (no live room) never runs
            // for it — so the rejoiner used to get a plain roundEnd
            // 'state' snapshot and the client rendered the finished
            // table as a live game (3.4: +5.5s, live view, B at 95
            // pts, no outcome). A Division LOSER rejoining a
            // finished room now gets 'match_result' in the exact
            // tombstone shape instead of any 'state' snapshot, so
            // the client shows the result outcome screen at once
            // (and the resume flow ends there — showResumeOutcome
            // clears it). The Division WINNER keeps the old path
            // (state -> end modal), so the win path is untouched;
            // a draw (no winnerSeatId) answers match_result to
            // either seat. No broadcast and no afterChange: the
            // opponent's end screen is not re-rendered, and no
            // 'state' ever reaches the rejoiner.
            if (room.liveKind === 'division' && room.game && room.game.phase === 'finished'
                && room.game.winnerSeatId !== existing.id) {
              const tomb = this.tombstoneFor(room);
              if (tomb) return this.sendRaw(ws, { type: 'match_result', ...tomb });
            }
            return this.afterChange([]);
          }
        }
        // Live-match rooms: seats are reserved by the MatchmakerDO and
        // can ONLY be claimed with the one-time ticket issued at match
        // time. The plain join-by-code path must never claim one.
        if (room.liveKind) {
          if (ident.guest) return this.sendError(ws, 'Log in to join a live match');
          if (!msg.ticket) return this.sendError(ws, 'This is a live-match room — join through matchmaking');
          const seat = room.seats.find((s) => s.ticket && s.ticket === String(msg.ticket) && !s.claimed);
          if (!seat) return this.sendError(ws, 'Match ticket already used or invalid');
          if (seat.playerPhone && ident.account && ident.account.phone !== seat.playerPhone)
            return this.sendError(ws, 'This match ticket belongs to another player');
          seat.claimed = true;
          seat.ticket = null; // one-time: burned on use
          this.bindSocket(ws, seat);
          const av = validAvatar(msg.avatar);
          if (av !== null) seat.avatar = av;
          if (room.seats.every((s) => s.claimed)) {
            // Both matched players are in — host-less auto-start.
            // Entry effects fire for EVERY seat now (not per claim):
            // at the first claim the partner was not connected yet,
            // so only the start broadcast reaches everyone. They ride
            // the start broadcast's events (snapshot delivery).
            room.reserved = null;
            const entryAuxes = room.seats.map((s) => this.entryEffectAux(s)).filter(Boolean);
            this.startRound(room, entryAuxes);
            return;
          }
          // Shop REMOVED (v5.26.7): no entry aux rides this broadcast any more.
          const entryAux = this.entryEffectAux(seat);
          this.afterChange(entryAux ? [entryAux] : []);
          return;
        }
        if (await this.maintenanceOn()) return this.sendError(ws, 'সার্ভার রক্ষণাবেক্ষণ চলছে, কিছুক্ষণ পরে আবার চেষ্টা করুন');
        // Spectator join (Phase 1, friend rooms only): an explicit
        // Watch choice connects as a spectator — before the game starts
        // or mid-game, seats free or full. (A plain join to a full room
        // still gets the classic 'full' refusal below.)
        if (msg.watch) {
          if (msg.token) {
            const exSpec = (room.spectators || []).find((s) => s.token === msg.token);
            if (exSpec) {
              this.bindSpecSocket(ws, exSpec);
              if (ident.account) { exSpec.name = String(ident.account.name || exSpec.name).slice(0, 20); exSpec.photo = ident.account.photo || null; }
              return this.afterChange([]);
            }
          }
          if ((room.spectators || []).length >= 20) return this.sendError(ws, 'Spectator seats are full too');
          const spec = this.makeSpectator(msg.name, msg.avatar);
          if (ident.account) {
            spec.name = String(ident.account.name || spec.name).slice(0, 20);
            spec.photo = ident.account.photo || null;
          }
          room.spectators.push(spec);
          this.bindSpecSocket(ws, spec);
          return this.afterChange([]);
        }
        if (room.status !== 'waiting') return this.sendError(ws, 'That game has already started');
        if (room.seats.length >= (room.maxSeats || 4)) return this.sendError(ws, 'That room is full');
        // Build 3: a blocked player cannot be matched into the host's
        // friend room (either direction). Best-effort: a failed check
        // never freezes a join.
        if (ident.account) {
          const hostSeat = room.seats.find((s) => s.id === room.hostSeatId);
          if (hostSeat && hostSeat.accountPhone && hostSeat.accountPhone !== ident.account.phone) {
            try {
              const stub = this.env.ACCOUNTS.get(this.env.ACCOUNTS.idFromName('accounts'));
              const res = await stub.fetch('https://accounts.internal/internal/block-check', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ a: ident.account.phone, b: hostSeat.accountPhone }),
              });
              if (res.ok && (await res.json()).blocked) return this.sendError(ws, 'You cannot join this room');
            } catch { /* allow the join */ }
          }
        }
        const seat = this.makeSeat(msg.name, false, msg.avatar);
        if (ident.account) this.applyIdentity(seat, msg, ident.account);
        room.seats.push(seat);
        room.scores[seat.id] = 0;
        this.bindSocket(ws, seat);
        this.reportRoom('waiting');
        // Shop REMOVED (v5.26.7): no entry aux rides this broadcast any more.
        const entryAux = this.entryEffectAux(seat);
        this.afterChange(entryAux ? [entryAux] : []);
        return;
      }
    }

    const room = this.room;
    const seat = this.seatOf(ws);
    if (!room) return this.sendError(ws, 'Join a room first');
    if (!seat) {
      const spec = this.specOf(ws);
      if (spec) return this.handleSpectator(ws, room, spec, msg);
      return this.sendError(ws, 'Join a room first');
    }

    // Build 4: a manual game action proves the player is back at the
    // table — clear the AFK mark and the consecutive-timeout streak.
    if (['play_card', 'draw_card', 'pass', 'pick_color', 'call_uno', 'catch_uno'].includes(msg.type)) {
      if (room.timeoutStreak) room.timeoutStreak[seat.id] = 0;
      if (room.afk && room.afk[seat.id]) delete room.afk[seat.id];
    }

    switch (msg.type) {
      case 'set_ready':
        seat.ready = !!msg.ready;
        return this.afterChange([]);
      case 'refresh_equipped': {
        // Shop REMOVED (v5.26.7): there is nothing to refresh — the
        // client never sends this any more. Answer with a clean
        // error, never a re-resolve.
        return this.sendError(ws, 'Shop removed');
      }
      case 'start_game': {
        if (room.liveKind) return this.sendError(ws, 'Live matches start automatically');
        if (seat.id !== room.hostSeatId) return this.sendError(ws, 'Only the host can start');
        // Quick Match is a single round: once it ends, the match is over.
        if (room.quick && room.status === 'roundEnd') return this.sendError(ws, 'Quick match is over — start a new one from the lobby');
        if (room.status === 'playing') return this.sendError(ws, 'The game is already running');
        if (room.seats.length < 2) return this.sendError(ws, 'You need at least 2 players');
        // FULL-ROOM START (owner spec, 2026-11-24): a friend match
        // does not start until every seat the host selected is filled
        // — ৩/৬ জন হলে শুরু হবে না, ৬/৬ হলেই হবে. Live rooms
        // auto-start and bot games fill instantly, so neither reaches
        // this branch; the roundEnd next-round path keeps the table it
        // already has and is not gated.
        if (room.status === 'waiting' && room.seats.length < (room.maxSeats || 4))
          return this.sendError(ws, `রুম এখনো পূর্ণ হয়নি — ${room.seats.length}/${room.maxSeats || 4} জন, আরও ${(room.maxSeats || 4) - room.seats.length} জন বাকি`);
        // Team mode pairs seats by parity (see assignTeams), which
        // generalizes to any even table: 4, 6, 8, 10 or 12 players.
        if (room.mode === '2v2' && (room.seats.length < 4 || room.seats.length % 2 !== 0))
          return this.sendError(ws, 'Team mode needs an even number of players (4–12)');
        if (room.seats.some((s) => !s.isBot && s.id !== room.hostSeatId && !s.ready))
          return this.sendError(ws, 'Everyone must be ready first');
        return this.startRound(room);
      }
      case 'play_card': {
        this.noteActionTiming(room, seat);
        const res = G.applyPlay(room.game, seat.id, msg.cardId, { chosenColor: msg.chosenColor, callUno: !!msg.callUno });
        if (!res.ok) return this.sendError(ws, res.error);
        return this.afterChange(res.events);
      }
      case 'draw_card': {
        this.noteActionTiming(room, seat);
        const res = G.applyDraw(room.game, seat.id);
        if (!res.ok) return this.sendError(ws, res.error);
        return this.afterChange(res.events);
      }
      case 'pass': {
        this.noteActionTiming(room, seat);
        const res = G.applyPass(room.game, seat.id);
        if (!res.ok) return this.sendError(ws, res.error);
        return this.afterChange(res.events);
      }
      case 'challenge': {
        // v5.26.8: the in-game +4 challenge is REMOVED (owner order) —
        // reject outright. applyChallenge also always errors, so no
        // challenge outcome can ever fire from any path.
        return this.sendError(ws, 'Challenge is removed');
      }
      case 'pick_color': {
        this.noteActionTiming(room, seat);
        const res = G.applyFirstColor(room.game, seat.id, msg.color);
        if (!res.ok) return this.sendError(ws, res.error);
        return this.afterChange(res.events);
      }
      case 'call_uno': {
        const res = G.applyCallUno(room.game, seat.id);
        if (!res.ok) return this.sendError(ws, res.error);
        return this.afterChange(res.events);
      }
      case 'catch_uno': {
        const res = G.applyCatchUno(room.game, seat.id, msg.targetSeatId);
        if (!res.ok) return this.sendError(ws, res.error);
        return this.afterChange(res.events);
      }
      case 'chat':
        return this.doChat(ws, room, seat, msg);
      case 'reaction':
        return this.doReaction(ws, room, seat.id, msg);
      case 'sticker':
        return this.doSticker(ws, room, seat.id, msg);
      case 'win_emote':
        return this.doWinEmote(ws, room, seat, msg);
      case 'kick': {
        // Friend-room host moderation (Build 2): lobby only, never
        // mid-game, never in live matches. Works on seats + spectators.
        if (room.liveKind) return this.sendError(ws, 'Live matches cannot kick');
        if (seat.id !== room.hostSeatId) return this.sendError(ws, 'Only the host can kick');
        if (room.status !== 'waiting') return this.sendError(ws, 'Kicking is only possible in the room lobby');
        const targetSeat = room.seats.find((s) => s.id === msg.seatId);
        if (targetSeat) {
          if (targetSeat.id === seat.id) return this.sendError(ws, 'You cannot kick yourself');
          if (targetSeat.isBot) return this.sendError(ws, 'Bots cannot be kicked');
          this.leaveVoice(room, targetSeat);
          this.sendToSeat(targetSeat, { type: 'kicked' });
          const tws = this.sockets.get(targetSeat.id);
          if (tws) this.unbindSocket(tws);
          room.seats = room.seats.filter((s) => s.id !== targetSeat.id);
          delete room.scores[targetSeat.id];
          return this.broadcast(room);
        }
        const spec = (room.spectators || []).find((s) => s.id === msg.specId);
        if (spec) {
          const sws = this.specSockets.get(spec.id);
          if (sws) {
            this.sendRaw(sws, { type: 'kicked' });
            try { sws.serializeAttachment({}); } catch { /* ignore */ }
          }
          this.specSockets.delete(spec.id);
          room.spectators = room.spectators.filter((s) => s.id !== spec.id);
          return this.broadcast(room);
        }
        return this.sendError(ws, 'Player not found');
      }
      case 'rematch': {
        if (room.status !== 'roundEnd') return this.sendError(ws, 'The round is not over yet');
        if (room.liveKind) return this.sendError(ws, 'Live match? Use Play Again to find a new opponent');
        if (!room.rematchVotes.includes(seat.id)) room.rematchVotes.push(seat.id);
        const humans = room.seats.filter((s) => !s.isBot);
        if (humans.every((s) => room.rematchVotes.includes(s.id))) {
          // Fresh match with the same seats + settings: scores reset,
          // history can record again, and a new round starts at once.
          // (Bots never vote — only humans gate the reset.)
          for (const s of room.seats) room.scores[s.id] = 0;
          room.historyRecorded = false;
          room.roundWins = {}; // Level system (v5.19): fresh match, fresh round-win tally
          room.matchNo = (room.matchNo || 1) + 1; // Level system (v5.19): new XP match key
          room.drawCards = {};
          return this.startRound(room);
        }
        return this.afterChange([]);
      }
      case 'voice_join': {
        if (seat.isBot) return;
        const wasInVoice = seat.inVoice;
        seat.inVoice = true;
        // The joiner initiates offers to everyone already in voice.
        this.sendToSeat(seat, { type: 'voice_roster', peers: this.voiceMembers(room, seat).map((s) => s.id) });
        if (!wasInVoice) {
          for (const s of this.voiceMembers(room, seat)) this.sendToSeat(s, { type: 'voice_peer_joined', seatId: seat.id });
        }
        return this.broadcast(room);
      }
      case 'voice_leave':
        this.leaveVoice(room, seat);
        return this.broadcast(room);
      case 'voice_signal': {
        // Relay only to a seat in the same room — never outside it. One
        // object hosts exactly one room, so a foreign seat id simply
        // matches nobody here.
        const target = room.seats.find((s) => s.id === msg.toSeatId);
        if (target && target.id !== seat.id && !target.isBot) {
          this.sendToSeat(target, { type: 'voice_signal', fromSeatId: seat.id, data: msg.data });
        }
        return;
      }
      case 'leave': {
        this.notePossibleForfeit(room, seat); // Build 3 fair-play
        if (room.liveKind === 'division' && room.status === 'playing') {
          this.divisionForfeit(room, seat); // Division: leaving = loss
        }
        this.leaveVoice(room, seat);
        seat.connected = false;
        this.unbindSocket(ws);
        if (room.liveKind && room.status === 'waiting') {
          // A matched player backing out before the start cancels the
          // match for the partner too (no stake was taken pre-start).
          for (const s of room.seats) {
            if (s.id !== seat.id && s.claimed) this.sendToSeat(s, { type: 'opponent_gone' });
          }
          await this.destroyRoom(null);
          return;
        }
        if (room.status === 'waiting') {
          room.seats = room.seats.filter((s) => s.id !== seat.id);
          delete room.scores[seat.id];
          if (seat.id === room.hostSeatId || room.seats.length === 0) {
            await this.destroyRoom('The room was closed');
            return;
          }
        }
        return this.broadcast(room);
      }
      default:
        return this.sendError(ws, 'Unknown message: ' + msg.type);
    }
  }
}

function botCardScore(card, hand) {
  let v = card.kind === 'number' ? card.value : card.kind === 'wild' || card.kind === 'wild4' ? 50 : 20;
  if (card.kind === 'wild') v -= 35;  // keep plain wilds in reserve
  if (card.kind === 'wild4') v -= 25;
  if (hand.length <= 2) v += 60;      // late game: dump high cards
  return v;
}

// ------------------------------------------------------------ bot difficulty (Phase 1)
// Per-sweep probability that a bot notices a human's missed UNO call.
// The alarm sweep fires every ~1.5s while a suspect exists, so these
// compound: hard (1.0) always catches on the first sweep; easy (0.12)
// catches about half as often per sweep as normal (0.25).
export function catchProbFor(difficulty) {
  return difficulty === 'hard' ? 1 : difficulty === 'easy' ? 0.12 : 0.25;
}

function hardCardScore(g, seatId, card, hand, legalCount) {
  let v = botCardScore(card, hand);
  // Keep wilds in reserve unless forced or finishing.
  if (card.color === 'wild' && legalCount > 1 && hand.length > 1) v -= 20;
  // Target the leader: an action card bites hardest on the player
  // closest to going out (fewest cards among the other seats).
  if (card.kind === 'skip' || card.kind === 'reverse' || card.kind === 'draw2' || card.kind === 'wild4') {
    const n = g.seats.length;
    const idx = g.seats.indexOf(seatId);
    const nextId = g.seats[(((idx + g.direction) % n) + n) % n];
    const minCards = Math.min(...g.seats.filter((id) => id !== seatId).map((id) => g.hands[id].length));
    if (g.hands[nextId].length === minCards) v += 40;
  }
  return v;
}

// ------------------------------------------------------------ RECIPE: master bot brain (2026-11-24)
// The hard difficulty becomes the MASTER bot: it remembers the round
// (the discard pile is the shared record of every card seen; the
// engine's memory tracks who played which colour and who failed to
// answer which colour), aims everything at the leader, hoards its
// attacks while a leader exists unless the attack lands ON the
// leader, picks Wild colours the leader is starved of. (v5.26.8: the
// +4 challenge judgement is REMOVED with the challenge rule — bots
// never challenge; stacking +2/+4 stays intact.)
// Pacing is untouched — brains change, speed does not.
function nextActiveId(g, seatId) {
  const n = g.seats.length;
  let idx = g.seats.indexOf(seatId);
  for (let k = 0; k < n; k++) {
    idx = (((idx + g.direction) % n) + n) % n;
    const id = g.seats[idx];
    if (!(Array.isArray(g.finishOrder) && g.finishOrder.includes(id))) return id;
  }
  return seatId;
}
function leaderId(g, seatId) {
  let best = null;
  let bestN = Infinity;
  for (const id of g.seats) {
    if (id === seatId) continue;
    if (Array.isArray(g.finishOrder) && g.finishOrder.includes(id)) continue;
    const n = (g.hands[id] || []).length;
    if (n < bestN) { bestN = n; best = id; }
  }
  return best;
}
function masterCardScore(g, seatId, card, hand, legalCount) {
  let v = hardCardScore(g, seatId, card, hand, legalCount);
  const leader = leaderId(g, seatId);
  if (!leader) return v;
  const leaderCards = (g.hands[leader] || []).length;
  const victim = nextActiveId(g, seatId);
  const isAttack = card.kind === 'draw2' || card.kind === 'wild4';
  const isDisrupt = isAttack || card.kind === 'skip' || card.kind === 'reverse';
  if (leaderCards <= 3) {
    // A leader exists: fire disruption AT the leader; hoard attacks
    // that would land on anyone else until they can hurt the leader.
    if (isDisrupt && victim === leader) v += 25;
    if (isAttack && victim !== leader) v -= 35;
    // Reverse flips the order — value it when it moves play TOWARD
    // the leader (the new next player after the flip is the leader).
    if (card.kind === 'reverse') {
      const n = g.seats.length;
      const idx = g.seats.indexOf(seatId);
      const afterFlip = g.seats[(((idx - g.direction) % n) + n) % n];
      if (afterFlip === leader) v += 15;
    }
  }
  return v;
}
// The colour a master bot names on a Wild: one the leader is starved
// of (they drew/passed against it and never played it since); else
// the colour the leader has played least; else its own most common.
function masterColor(g, seatId, hand) {
  const leader = leaderId(g, seatId);
  const mem = g.memory || { played: {}, starved: {} };
  if (leader) {
    const starved = (mem.starved && mem.starved[leader]) || [];
    for (const c of starved) if (G.COLORS.includes(c)) return c;
    const played = (mem.played && mem.played[leader]) || {};
    const least = G.COLORS.slice().sort((a, b) => (played[a] || 0) - (played[b] || 0))[0];
    if (least && (played[least] || 0) === 0) return least;
  }
  return G.mostCommonColor(hand);
}
// v5.26.8: masterSaysChallenge (the judged +4 challenge) REMOVED
// with the challenge rule — its only caller was the deleted bot
// challenge branch in decideBotAction.

// Pure bot decision (exported for tests): given the engine state, the
// bot's seat and the difficulty, what does the bot do? Engine rules are
// untouched — difficulty only chooses among legal actions. `rand` is
// injectable so tests can force the probability gates.
//   easy:   random legal card (fully random subsumes the 25%
//           suboptimal rate), forgets UNO 15%
//   normal: the long-standing heuristic bot (botCardScore), 8%
//           suboptimal picks, forgets UNO 4%
//   hard:   keeps wilds, aims action cards at the leader, never
//           suboptimal, never forgets UNO
// (v5.26.8: bots NEVER challenge a +4 — the challenge rule is removed.
// A pending +4 is answered by stacking another +4 or taking the cards.)
const SUBOPTIMAL_PROB = { easy: 0, normal: 0.08, hard: 0 };
const UNO_FORGET_PROB = { easy: 0.15, normal: 0.04, hard: 0 };
export function decideBotAction(g, seatId, difficulty = 'normal', rand = Math.random) {
  const hand = g.hands[seatId];
  if (g.phase === 'firstColor') return { kind: 'firstColor', color: G.mostCommonColor(hand) };
  // v5.26.8: the +4 challenge branch is REMOVED — a pending +4 is
  // answered by stacking another +4 (legalPlays below) or taking the
  // cards (applyDraw), never by challenging.
  const legal = G.legalPlays(g, seatId);
  if (!legal.length) return { kind: 'draw' };
  let pick;
  if (difficulty === 'easy') {
    pick = legal[Math.floor(rand() * legal.length)];
  } else if (difficulty === 'hard') {
    pick = legal.reduce((best, c) => (masterCardScore(g, seatId, c, hand, legal.length) > masterCardScore(g, seatId, best, hand, legal.length) ? c : best), legal[0]);
  } else {
    pick = legal.reduce((best, c) => (botCardScore(c, hand) > botCardScore(best, hand) ? c : best), legal[0]);
  }
  // Human imperfection: occasionally play a random legal card instead
  // of the strategic pick (never on hard).
  const subProb = SUBOPTIMAL_PROB[difficulty] || 0;
  if (subProb > 0 && legal.length > 1 && rand() < subProb) {
    pick = legal[Math.floor(rand() * legal.length)];
  }
  // HARD-FINISH rule 1: a bot holding exactly 1 card does not throw
  // a power card as its "finish" — the finish would be blocked and
  // cost +2, while drawing costs 1 and keeps the power card. So with
  // no pending stack it draws instead. Facing a pending stack the
  // stack card is the forced response, so it plays it as usual.
  if (hand.length === 1 && G.isPowerCard(pick) && g.pendingDraw === 0) {
    return { kind: 'draw' };
  }
  // FIRST-PLAY rule (owner, 2026-11-24 22:03): opening a round with
  // a power card costs +2 — a bot with any non-power legal play
  // opens with its best one instead (same discipline family as the
  // hard-finish guard). A bot whose only legal plays are power
  // cards has no choice and takes the tax like anyone else.
  if (!g.firstPlayDone && G.isPowerCard(pick)) {
    const alt = legal.filter((c) => !G.isPowerCard(c));
    if (alt.length) {
      pick = difficulty === 'hard'
        ? alt.reduce((best, c) => (masterCardScore(g, seatId, c, hand, legal.length) > masterCardScore(g, seatId, best, hand, legal.length) ? c : best), alt[0])
        : difficulty === 'easy'
          ? alt[Math.floor(rand() * alt.length)]
          : alt.reduce((best, c) => (botCardScore(c, hand) > botCardScore(best, hand) ? c : best), alt[0]);
    }
  }
  const forgetProb = UNO_FORGET_PROB[difficulty] || 0;
  const callUno = hand.length === 2 && rand() >= forgetProb;
  const chosenColor = pick.color === 'wild'
    ? (difficulty === 'hard' ? masterColor(g, seatId, hand) : G.mostCommonColor(hand))
    : undefined;
  return { kind: 'play', cardId: pick.id, chosenColor, callUno };
}

// ------------------------------------------------------------ human pacing (Addition, 2026-11-22)
// Bots must not FEEL like bots: before each move the inline chain
// waits a human-like beat, sized by how hard the decision is. A rare
// "distracted" pause keeps the rhythm from ever turning metronomic.
export function botDelayMs(g, seatId, action, rand = Math.random) {
  if (rand() < 0.04) return 3500 + rand() * 1500; // distracted: 3.5–5s
  const legal = g.phase === 'playing' ? G.legalPlays(g, seatId) : [];
  const hardDecision =
    (action.kind === 'play' && action.chosenColor !== undefined) ||
    (legal.length >= 3 && legal.some((c) => c.kind !== 'number'));
  // Forced move: EXACTLY ONE legal play — a snap decision. (Zero legal
  // plays means a draw: a human scans the hand first, so that takes a
  // normal beat below, not the fast bucket.)
  if (legal.length === 1) return 300 + rand() * 400;
  if (hardDecision) return 1800 + rand() * 1400;
  return 800 + rand() * 1200;
}

// ------------------------------------------------------------ bot reactions (Addition, 2026-11-22)
// Bots occasionally react like people, through the same reaction
// broadcast humans use. Probability-gated per trigger; the caller
// enforces a ≥20s per-bot cooldown and at most one reaction per event
// batch. `rand` injectable for tests.
export function pickBotReaction(events, seats, rand = Math.random) {
  const botSeats = (seats || []).filter((s) => s.isBot);
  if (!botSeats.length || !events || !events.length) return null;
  const isBot = (id) => botSeats.some((s) => s.id === id);
  for (const e of events) {
    if (e.type === 'took_pending' && e.count >= 4 && isBot(e.seatId)) {
      if (rand() < 0.35) return { seatId: e.seatId, emoji: '😡' }; // just ate a +4 pile
    } else if (e.type === 'played' && isBot(e.seatId) && e.card && e.card.color === 'wild') {
      if (rand() < 0.2) return { seatId: e.seatId, emoji: '😂' }; // dropped a wild
    } else if (e.type === 'round_end') {
      if (isBot(e.winnerSeatId)) {
        if (rand() < 0.6) return { seatId: e.winnerSeatId, emoji: '🎉' }; // bot won
      } else if (rand() < 0.4) {
        return { seatId: botSeats[0].id, emoji: rand() < 0.5 ? '😮' : '👏' }; // a human won
      }
    }
  }
  return null;
}
