// UNO Adda v5.26.5 — 3.5 cold-DO tombstone regression test (unit-level).
//
// B7 (v5.26.4 live re-test): a finished room's tombstone was NOT
// delivered on a rejoin ~7 min after the match ended — the server
// answered 'Room not found'. Root cause: the constructor's tombstone
// reload sat inside `if (saved && saved.room)`, and destroyRoom deletes
// the 'state' key, so after a Durable Object eviction (cold start) the
// tombstone was never reloaded and only survived while the DO stayed
// warm in memory. test/resume.js §5 cannot catch this — its DO is never
// evicted.
//
// This test simulates the eviction directly: two GameRoom instances
// share one mock storage, the first destroys a finished room (writes
// the tombstone, deletes 'state'), the second is constructed afterwards
// — a fresh isolate waking on the same persisted storage. It then
// proves the wire behaviour: join_room by code on the cold instance
// answers 'match_result', not 'Room not found'.
//
// Run:  node test/tombstone-cold-start.js
// Against the PRE-fix code (must FAIL §2/§3):
//        node test/tombstone-cold-start.js --room /path/to/old/src/room.js
// No worker, no network, no accounts touched. Exits 0 on all pass,
// 1 on any failure.
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const roomArg = (i) => (argv[i] === '--room' ? argv[i + 1] : null);
const roomPath = argv.includes('--room')
  ? pathToFileURL(argv[argv.indexOf('--room') + 1]).href
  : new URL('../src/room.js', import.meta.url).href;
const { GameRoom } = await import(roomPath);

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

// --- mock DO storage + ctx (same shape the constructor uses) ----------
class MockStorage {
  constructor() { this.map = new Map(); this.alarm = null; }
  async get(k) { const v = this.map.get(k); return v === undefined ? undefined : structuredClone(v); }
  async put(k, v) { this.map.set(k, structuredClone(v)); }
  async delete(k) { this.map.delete(k); }
  async setAlarm(t) { this.alarm = t; }
  async deleteAlarm() { this.alarm = null; }
}
function mockCtx(storage) {
  const ctx = {
    storage,
    id: { name: '7VVJMF' },
    blockConcurrencyWhile(fn) { ctx.ready = fn(); return ctx.ready; },
    getWebSockets() { return []; },
  };
  return ctx;
}
function fakeWs() {
  return {
    sent: [],
    send(s) { this.sent.push(JSON.parse(s)); },
    deserializeAttachment() { return {}; },
    serializeAttachment() {},
  };
}

// Finished friend room, mirroring the B8-verified 7VVJMF replay shape:
// friends mode, winner s2 'Muse Check', finishOrder [s2].
function finishedRoom() {
  return {
    code: '7VVJMF', mode: 'friends', liveKind: null, bet: 0, roundNo: 1,
    hostSeatId: 's1',
    seats: [
      { id: 's1', name: 'Muse Check B', isBot: false },
      { id: 's2', name: 'Muse Check', isBot: false },
    ],
    scores: { s1: 120, s2: 0 },
    game: { phase: 'finished', winnerSeatId: 's2', finishOrder: ['s2'], forfeitSeatId: null },
  };
}

// --- §1: destroyRoom persists the tombstone and deletes 'state' -------
const storage = new MockStorage();
const ctx1 = mockCtx(storage);
const warm = new GameRoom(ctx1, {});
await ctx1.ready;
warm.room = finishedRoom();
await warm.destroyRoom(null);
const storedTomb = await storage.get('tombstone');
ok(storedTomb && storedTomb.code === '7VVJMF', 'destroyRoom persists tombstone under its own key', storedTomb);
ok(storedTomb && storedTomb.winnerSeatId === 's2' && storedTomb.winnerName === 'Muse Check', 'tombstone carries winner s2 / Muse Check', storedTomb);
ok(storedTomb && storedTomb.expiresAt - storedTomb.endedAt === 30 * 60 * 1000, 'tombstone TTL is 30 minutes (v5.26.6 FIX B: was 10 — the M2-4r winner-A reprobe landed 15 min after the finish, past the TTL)', storedTomb);
ok((await storage.get('state')) === undefined, "destroyRoom deletes the 'state' key", await storage.get('state'));
ok(warm.room === null, 'destroyRoom clears the in-memory room');

// --- §2: COLD START — a fresh isolate reloads the tombstone -----------
const ctx2 = mockCtx(storage); // same persisted storage, new isolate
const cold = new GameRoom(ctx2, {});
await ctx2.ready;
ok(cold.room === null, 'cold instance has no live room', cold.room);
ok(cold.tombstone && cold.tombstone.code === '7VVJMF', 'cold instance reloads the tombstone', cold.tombstone);
ok(cold.tombstone && cold.tombstone.expiresAt > Date.now(), 'reloaded tombstone is still inside its TTL', cold.tombstone);

// --- §3: WIRE — join by code on the cold instance gets match_result ---
const ws = fakeWs();
await cold.webSocketMessage(ws, JSON.stringify({ type: 'join_room', code: '7VVJMF' }));
const first = ws.sent[0];
ok(first && first.type === 'match_result', 'cold rejoin answers match_result, not Room not found', first);
ok(first && first.winnerSeatId === 's2' && first.winnerName === 'Muse Check', 'match_result names the winner', first);
ok(first && Array.isArray(first.finishOrder) && first.finishOrder[0] === 's2', 'match_result carries finishOrder [s2]', first);

// --- §4: a wrong code still gets the classic error (no false positive) -
const wsBad = fakeWs();
await cold.webSocketMessage(wsBad, JSON.stringify({ type: 'join_room', code: 'XXXXXX' }));
ok(wsBad.sent[0] && wsBad.sent[0].type === 'error' && /Room not found/.test(wsBad.sent[0].message),
  'wrong code still gets Room not found', wsBad.sent[0]);

// --- §5: an expired tombstone is dropped lazily on wake ----------------
const storage2 = new MockStorage();
await storage2.put('tombstone', { ...storedTomb, expiresAt: Date.now() - 1000 });
const ctx3 = mockCtx(storage2);
const coldExpired = new GameRoom(ctx3, {});
await ctx3.ready;
ok(coldExpired.tombstone === null, 'expired tombstone is not loaded on wake', coldExpired.tombstone);
ok((await storage2.get('tombstone')) === undefined, 'expired tombstone key is deleted on wake', await storage2.get('tombstone'));
const wsExp = fakeWs();
await coldExpired.webSocketMessage(wsExp, JSON.stringify({ type: 'join_room', code: '7VVJMF' }));
ok(wsExp.sent[0] && wsExp.sent[0].type === 'error' && /Room not found/.test(wsExp.sent[0].message),
  'expired tombstone no longer answers match_result', wsExp.sent[0]);

// --- §6: WARM PATH unchanged — live room + tombstone both load --------
const storage3 = new MockStorage();
const liveRoom = finishedRoom();
liveRoom.game = { phase: 'playing', winnerSeatId: null, finishOrder: [], forfeitSeatId: null };
liveRoom.status = 'playing';
await storage3.put('state', { room: liveRoom, seatSeq: 2 });
await storage3.put('tombstone', { ...storedTomb, code: '7VVJMF' });
const ctx4 = mockCtx(storage3);
const warmReload = new GameRoom(ctx4, {});
await ctx4.ready;
ok(warmReload.room && warmReload.room.code === '7VVJMF', 'warm reload still restores the live room', warmReload.room && warmReload.room.code);
ok(warmReload.tombstone && warmReload.tombstone.code === '7VVJMF', 'warm reload still loads the tombstone too', warmReload.tombstone);

// --- §7: clearTombstone (what makeRoom calls for a fresh room) ---------
await warmReload.clearTombstone();
ok(warmReload.tombstone === null && (await storage3.get('tombstone')) === undefined,
  'clearTombstone wipes memory + storage', await storage3.get('tombstone'));

console.log(`\ntombstone-cold-start: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
