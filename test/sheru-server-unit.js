'use strict';
/*
 * শেরু ভাই (Sheru Bhai) — server wins, Sections B+C unit cases.
 * Source cases: tests/server-wins-cases.md §B (SW-A01–A16,
 * POST /internal/wins-by-ids) and §C unit part (SW-E01–E23,
 * enrichAcctWins). Cap 51 / safe-integer / me-first per the
 * 2026-12-09 superseding update. SW-E24–E28 are live (L), not here.
 *
 * Plain `node test/sheru-server-unit.js` — no wrangler, no server,
 * no network. Imports the exported DO classes straight from the
 * repo this file sits in (default: repo root, i.e.
 * path.join(__dirname, '..'); override with UNO_ADDA_CF=<tree>,
 * house fx-hooks idiom, for scratch verification). Verified 2026-12-09: both
 * src/accounts.js and src/leaderboard.js import cleanly in plain
 * Node 24 (ESM, no Workers-only top-level side effects), so no
 * vm-extraction fallback is needed.
 *
 * Harness: Object.create(DO.prototype) — constructors (ctx/storage
 * schema setup) never run. AccountsDO gets a stub this.sql() whose
 * exec() records (query, params) and answers the wins-by-ids SELECT
 * from an in-memory seed map; the REAL readBody() runs against real
 * Request objects (so SW-A16 malformed JSON is genuine). Values JSON
 * cannot carry (NaN, ±Infinity) are injected via readBody's own
 * request.__unoBody cache slot, still through the real code path.
 * LeaderboardDO gets a stub env.ACCOUNTS capturing payload ids and
 * call count (SW-E11 chains the real AccountsDO behind the stub).
 *
 * Prints PASS/FAIL per case with evidence; exit 1 on any FAIL.
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TREE = process.env.UNO_ADDA_CF
  ? path.resolve(process.env.UNO_ADDA_CF.replace(/^~/, os.homedir()))
  : path.join(__dirname, '..');

const { AccountsDO } = await import(pathToFileURL(path.join(TREE, 'src/accounts.js')).href);
const { LeaderboardDO } = await import(pathToFileURL(path.join(TREE, 'src/leaderboard.js')).href);

// ------------------------------------------------------------ harness
let pass = 0, fail = 0;
const failures = [];
async function check(id, title, fn) {
  try {
    const evidence = await fn();
    pass++;
    console.log(`PASS ${id} ${title}${evidence ? ' — ' + evidence : ''}`);
  } catch (e) {
    fail++;
    failures.push(id);
    console.log(`FAIL ${id} ${title} — ${e && e.message ? e.message : e}`);
  }
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg}: got ${a}, want ${b}`);
}

// ------------------------------------------------------------ accounts stub
// seed: {playerId: wins} or {playerId: {wins, banned, matches}}
function makeAccounts(seed = {}) {
  const rows = new Map();
  for (const [id, v] of Object.entries(seed)) {
    rows.set(Number(id), typeof v === 'object' && v !== null
      ? { player_id: Number(id), wins: v.wins ?? 0, banned: v.banned ?? 0, matches: v.matches ?? 0 }
      : { player_id: Number(id), wins: v, banned: 0, matches: 0 });
  }
  const queries = [];
  const doObj = Object.create(AccountsDO.prototype);
  doObj.sql = () => ({
    exec(query, ...params) {
      queries.push({ query, params });
      return {
        toArray: () => params.filter((p) => rows.has(p)).map((p) => ({ ...rows.get(p) })),
      };
    },
  });
  return { doObj, rows, queries };
}

// POST (or other method) to wins-by-ids through the real fetch+readBody.
// opts: {host, method, raw (raw body string), unoBody (inject parsed body)}
async function winsByIds(seed, body, opts = {}) {
  const { doObj, rows, queries } = makeAccounts(seed);
  const host = opts.host || 'accounts.internal';
  const method = opts.method || 'POST';
  const init = { method, headers: { 'Content-Type': 'application/json' } };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = opts.raw !== undefined ? opts.raw : JSON.stringify(body);
  }
  const req = new Request(`https://${host}/internal/wins-by-ids`, init);
  if (opts.unoBody !== undefined) req.__unoBody = opts.unoBody; // readBody cache slot
  const res = await doObj.fetch(req);
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON fallthrough */ }
  return { status: res.status, data, queries, rows };
}
const seedRange = (from, to, winsFn = (id) => id * 10) =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, winsFn(from + i)]));
const idRange = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// ------------------------------------------------------------ §B SW-A01–A16
await check('SW-A01', 'known ids, 0 present as 0', async () => {
  const r = await winsByIds({ 1: 7, 2: 0, 3: 150 }, { playerIds: [1, 2, 3] });
  eq(r.status, 200, 'status');
  eq(r.data, { wins: { 1: 7, 2: 0, 3: 150 } }, 'map');
  ok('2' in r.data.wins && r.data.wins[2] === 0, 'zero id must be present as strict 0');
  return `wins=${JSON.stringify(r.data.wins)}`;
});

await check('SW-A02', 'unknown id absent (not null/0)', async () => {
  const r = await winsByIds({ 1: 7 }, { playerIds: [1, 999999] });
  eq(r.status, 200, 'status');
  eq(r.data, { wins: { 1: 7 } }, 'map');
  ok(!('999999' in r.data.wins), 'unknown id must have no key');
  return `wins=${JSON.stringify(r.data.wins)}, params=${JSON.stringify(r.queries[0].params)}`;
});

await check('SW-A03', 'empty/missing/non-array body -> 200 {wins:{}}', async () => {
  const bodies = [{ playerIds: [] }, {}, { playerIds: '1' }, { playerIds: null }, null];
  for (const b of bodies) {
    const r = await winsByIds({ 1: 7 }, b);
    eq(r.status, 200, `status for ${JSON.stringify(b)}`);
    eq(r.data, { wins: {} }, `map for ${JSON.stringify(b)}`);
    eq(r.queries.length, 0, `no SQL for ${JSON.stringify(b)}`);
  }
  return '5 body shapes, all 200 {wins:{}}, zero SQL execs';
});

await check('SW-A04', 'dedupe before cap ([5,5,"5",5.9] -> one lookup)', async () => {
  const r = await winsByIds({ 5: 3 }, { playerIds: [5, 5, '5', 5.9] });
  eq(r.data, { wins: { 5: 3 } }, 'map');
  eq(r.queries.length, 1, 'one query');
  eq(r.queries[0].params, [5], 'deduped params');
  return `params=${JSON.stringify(r.queries[0].params)}`;
});

await check('SW-A05', 'coercion: 7.9->7, "12"->12, " 12 "->12', async () => {
  const r = await winsByIds({ 7: 70, 12: 120 }, { playerIds: [7.9, '12', ' 12 '] });
  eq(r.data, { wins: { 7: 70, 12: 120 } }, 'map');
  // Characterization only (cases.md: flag, do not silently pin):
  const odd = await winsByIds({ 1: 10, 5: 50 }, { playerIds: [true, [5]] });
  return `params=${JSON.stringify(r.queries[0].params)}; characterization (not pinned): `
    + `true/[5] -> params=${JSON.stringify(odd.queries[0]?.params)} wins=${JSON.stringify(odd.data.wins)}`;
});

await check('SW-A06', 'junk dropped (0,-3,-0.5,null,"","abc",{},NaN)', async () => {
  const r = await winsByIds({ 1: 7 }, { playerIds: [0, -3, -0.5, null, '', 'abc', {}] });
  eq(r.status, 200, 'status');
  eq(r.data, { wins: {} }, 'map');
  eq(r.queries.length, 0, 'nothing queried');
  const nan = await winsByIds({ 1: 7 }, null, { unoBody: { playerIds: [NaN] } });
  eq(nan.status, 200, 'NaN status');
  eq(nan.data, { wins: {} }, 'NaN map');
  eq(nan.queries.length, 0, 'NaN not queried');
  return 'JSON junk + NaN (via __unoBody) all dropped, zero SQL';
});

await check('SW-A07', 'cap 51: 51 distinct known ids all returned', async () => {
  const r = await winsByIds(seedRange(1, 51), { playerIds: idRange(1, 51) });
  eq(Object.keys(r.data.wins).length, 51, 'returned count');
  eq(r.queries[0].params.length, 51, 'param count');
  return '51/51 returned';
});

await check('SW-A08', 'cap 51 boundary: 52 ids -> first 51, 52nd absent', async () => {
  const r = await winsByIds(seedRange(1, 52), { playerIds: idRange(1, 52) });
  eq(r.status, 200, 'status');
  eq(Object.keys(r.data.wins).length, 51, 'returned count');
  ok(!('52' in r.data.wins), '52nd id must be absent');
  eq(r.queries[0].params[50], 51, 'last param is 51st input id');
  return `params=${r.queries[0].params.length}, last=${r.queries[0].params[50]}, 52 absent`;
});

await check('SW-A09', 'cap counts post-filter ids; unknown valid id eats a slot', async () => {
  // junk + duplicates of 1 first (free), then unknown-but-valid 999999,
  // then known 2..51. Post-filter order: 1, 999999, 2..51 = 52 ids,
  // so the slice drops id 51 — the unknown id occupied a cap slot.
  const body = { playerIds: [0, 'abc', null, 1, 1, '1', 1.9, 999999, ...idRange(2, 51)] };
  const r = await winsByIds(seedRange(1, 51), body);
  eq(r.queries[0].params.length, 51, 'param count');
  eq(r.queries[0].params.slice(0, 3), [1, 999999, 2], 'post-filter order head');
  ok(!('999999' in r.data.wins), 'unknown id absent from map');
  ok(!('51' in r.data.wins), 'id 51 sliced away by unknown id slot');
  eq(Object.keys(r.data.wins).length, 50, 'known returned');
  return 'junk/dupes free, 999999 in params but not map, id 51 dropped';
});

await check('SW-A10', 'safe-integer: Infinity/1e20/2^53/"1e20" dropped pre-SQL', async () => {
  const r = await winsByIds({ 42: 9 }, null, {
    unoBody: { playerIds: [Infinity, -Infinity, 1e20, 9007199254740993, '1e20', 42] },
  });
  eq(r.status, 200, 'status');
  eq(r.data, { wins: { 42: 9 } }, 'valid sibling still returned');
  eq(r.queries[0].params, [42], 'only safe id bound');
  return `params=${JSON.stringify(r.queries[0].params)}`;
});

await check('SW-A11', 'MAX_SAFE_INTEGER kept, queried, simply absent', async () => {
  const r = await winsByIds({}, { playerIds: [9007199254740991] });
  eq(r.status, 200, 'status');
  eq(r.data, { wins: {} }, 'map');
  eq(r.queries[0].params, [9007199254740991], 'huge id bound without crash');
  return '9007199254740991 in params, absent from map';
});

await check('SW-A12', 'banned account wins still returned (characterization)', async () => {
  const r = await winsByIds({ 9: { wins: 11, banned: 1 } }, { playerIds: [9] });
  eq(r.data, { wins: { 9: 11 } }, 'map');
  ok(!/banned/i.test(r.queries[0].query), 'SQL must not filter on banned');
  return `wins=${JSON.stringify(r.data.wins)}, no banned filter in SQL`;
});

await check('SW-A13', 'read-only/repeat: identical maps, row unchanged', async () => {
  const seed = { 1: { wins: 7, matches: 20 }, 2: { wins: 0, matches: 3 } };
  const a = await winsByIds(seed, { playerIds: [1, 2] });
  const b = await winsByIds(seed, { playerIds: [1, 2] });
  eq(a.data, b.data, 'repeat identical');
  ok(a.queries.every((q) => /^\s*SELECT/i.test(q.query)), 'only SELECT issued');
  eq(a.rows.get(1), { player_id: 1, wins: 7, banned: 0, matches: 20 }, 'row 1 unchanged');
  eq(a.rows.get(2), { player_id: 2, wins: 0, banned: 0, matches: 3 }, 'row 2 unchanged');
  return 'two identical maps, SELECT-only, wins/matches untouched';
});

await check('SW-A14', 'public hostname -> 403 internal only, no leak', async () => {
  const r = await winsByIds({ 1: 7 }, { playerIds: [1] }, { host: 'uno-adda.example.com' });
  eq(r.status, 403, 'status');
  eq(r.data, { error: 'internal only' }, 'body');
  eq(r.queries.length, 0, 'no SQL reached');
  return '403 {error:"internal only"}, zero SQL';
});

await check('SW-A15', 'GET on internal host returns no wins map', async () => {
  const r = await winsByIds({ 1: 7 }, null, { method: 'GET' });
  ok(!(r.data && 'wins' in r.data), `GET must not return wins, got ${JSON.stringify(r.data)}`);
  return `fallthrough status=${r.status}, body=${JSON.stringify(r.data)} (no wins key)`;
});

await check('SW-A16', 'malformed JSON body (verify-first: readBody -> null)', async () => {
  const r = await winsByIds({ 1: 7 }, null, { raw: '{oops not json' });
  // Observed behavior, grounded in readBody (accounts.js:4227):
  // request.json() throws -> caught -> body null -> {wins:{}} at 200.
  eq(r.status, 200, 'status');
  eq(r.data, { wins: {} }, 'map');
  eq(r.queries.length, 0, 'no SQL');
  return 'observed: 200 {wins:{}} (readBody catch -> null), not 400';
});

// ------------------------------------------------------------ leaderboard stub
const row = (playerId, wins, extra = {}) =>
  ({ playerId, name: `p${playerId}`, wins, coinsWon: wins * 100, rank: 0, ...extra });
const meOf = (playerId, wins, extra = {}) =>
  ({ playerId, name: `me${playerId}`, wins, rank: 99, equipped: {}, ...extra });

// fetchImpl(url, opts, payloadIds) -> Response-like {ok, json()} (or throw)
function makeLeaderboard(fetchImpl) {
  const calls = [];
  const doObj = Object.create(LeaderboardDO.prototype);
  doObj.env = {
    ACCOUNTS: {
      idFromName: (name) => `id:${name}`,
      get: () => ({
        fetch: async (url, opts) => {
          const ids = JSON.parse(opts.body).playerIds;
          calls.push({ url, ids });
          return fetchImpl(url, opts, ids);
        },
      }),
    },
  };
  return { doObj, calls };
}
// Faithful to the real route: the map only ever contains requested ids
// (unknown/unrequested ids are absent). enrichAcctWins itself stamps any
// matching map key, so an unfiltered stub would mask the SW-E08 cap.
const mapStub = (map) => makeLeaderboard(async (url, opts, ids) => ({
  ok: true,
  json: async () => ({ wins: Object.fromEntries(ids.filter((i) => i in map).map((i) => [i, map[i]])) }),
}));
const stripAcctWins = (arr) => arr.map(({ acctWins, ...rest }) => rest);

// ------------------------------------------------------------ §C SW-E01–E23
await check('SW-E01', 'drift: board wins 999, acctWins 7, order/wins intact', async () => {
  const { doObj, calls } = mapStub({ 1: 7 });
  const entries = [row(1, 999)];
  await doObj.enrichAcctWins(entries, null);
  eq(entries[0].wins, 999, 'board wins untouched');
  eq(entries[0].acctWins, 7, 'acctWins canonical');
  eq(calls.length, 1, 'one fetch');
  return `wins=999 acctWins=${entries[0].acctWins}`;
});

await check('SW-E02', 'acctWins 0 vs null: map {1:0} stamps strict 0', async () => {
  const { doObj } = mapStub({ 1: 0 });
  const entries = [row(1, 999)];
  await doObj.enrichAcctWins(entries, null);
  ok(entries[0].acctWins === 0, `acctWins must be === 0, got ${JSON.stringify(entries[0].acctWins)}`);
  return 'acctWins === 0 (strict, not null)';
});

await check('SW-E03', 'lookup miss -> acctWins null, wins intact', async () => {
  const { doObj } = mapStub({});
  const entries = [row(1, 999)];
  await doObj.enrichAcctWins(entries, null);
  ok(entries[0].acctWins === null, 'acctWins must be === null');
  eq(entries[0].wins, 999, 'wins intact');
  return 'acctWins === null, wins=999';
});

await check('SW-E04', 'partial map {1:5,3:0} -> 5, null, 0', async () => {
  const { doObj } = mapStub({ 1: 5, 3: 0 });
  const entries = [row(1, 10), row(2, 20), row(3, 30)];
  await doObj.enrichAcctWins(entries, null);
  eq(entries.map((e) => e.acctWins), [5, null, 0], 'stamps');
  return 'stamps=[5,null,0]';
});

await check('SW-E05', 'me inside entries: both stamped, id once, 1 fetch', async () => {
  const { doObj, calls } = mapStub({ 1: 10, 2: 20, 3: 30 });
  const entries = [row(1, 1), row(2, 2), row(3, 3)];
  const me = meOf(2, 2);
  await doObj.enrichAcctWins(entries, me);
  eq(entries[1].acctWins, 20, 'entry stamped');
  eq(me.acctWins, 20, 'me stamped');
  eq(calls.length, 1, 'exactly one fetch');
  eq(calls[0].ids.filter((i) => i === 2).length, 1, 'id 2 once in payload');
  eq(calls[0].ids, [2, 1, 3], 'me-first payload');
  return `payload=${JSON.stringify(calls[0].ids)}, calls=1`;
});

await check('SW-E06', 'me outside entries, small board, me-first payload', async () => {
  const { doObj, calls } = mapStub({ 7: 70, 1: 10, 2: 20 });
  const entries = [row(1, 1), row(2, 2)];
  const me = meOf(7, 5);
  await doObj.enrichAcctWins(entries, me);
  eq(me.acctWins, 70, 'me stamped');
  eq(calls.length, 1, 'one fetch');
  eq(calls[0].ids, [7, 1, 2], 'payload me-first');
  return `payload=${JSON.stringify(calls[0].ids)}, me.acctWins=70`;
});

await check('SW-E07', 'me-first regression: 50 entries + me -> 51 ids, me first, all enriched', async () => {
  const ids = idRange(101, 150);
  const map = Object.fromEntries([7, ...ids].map((i) => [i, i]));
  const { doObj, calls } = mapStub(map);
  const entries = ids.map((i) => row(i, 999));
  const me = meOf(7, 5);
  await doObj.enrichAcctWins(entries, me);
  eq(calls.length, 1, 'one fetch');
  eq(calls[0].ids.length, 51, 'payload length 51');
  eq(calls[0].ids[0], 7, 'me first');
  ok(entries.every((e) => e.acctWins === e.playerId), 'all 50 entries enriched');
  eq(me.acctWins, 7, 'me enriched (rows-first order would slice me away)');
  return 'payload=51 ids [7,101..150], 50 entries + me all stamped';
});

await check('SW-E08', 'over-cap unit-only: 51 entries + me -> 51st entry null fallback', async () => {
  const ids = idRange(1, 51);
  const map = Object.fromEntries([999, ...ids].map((i) => [i, i]));
  const { doObj, calls } = mapStub(map);
  const entries = ids.map((i) => row(i, 999));
  const me = meOf(999, 5);
  await doObj.enrichAcctWins(entries, me);
  eq(calls[0].ids, [999, ...idRange(1, 50)], 'payload me + first 50');
  eq(me.acctWins, 999, 'me stamped');
  eq(entries[49].acctWins, 50, '50th entry stamped');
  ok(entries[50].acctWins === null, '51st entry null fallback');
  return 'me + entries 1..50 stamped, entry 51 acctWins=null, no throw';
});

await check('SW-E09', 'legacy row playerId:null served null, id not in payload', async () => {
  const { doObj, calls } = mapStub({ 5: 50 });
  const entries = [row(null, 500), row(5, 5)];
  await doObj.enrichAcctWins(entries, null);
  eq(calls[0].ids, [5], 'payload excludes legacy');
  ok(entries[0].acctWins === null, 'legacy acctWins null');
  eq(entries[0].wins, 500, 'legacy wins intact');
  eq(entries[1].acctWins, 50, 'normal row stamped');
  return 'payload=[5], legacy null/wins=500, row5 stamped';
});

await check('SW-E10', 'junk playerIds filtered from payload, rows stay null', async () => {
  const { doObj, calls } = mapStub({ 5: 50 });
  const entries = [row(0, 1), row(-3, 1), row(1.5, 1), row('9', 1), row(undefined, 1), row(5, 5)];
  await doObj.enrichAcctWins(entries, null);
  eq(calls[0].ids, [5], 'payload only valid id');
  eq(entries.map((e) => e.acctWins), [null, null, null, null, null, 50], 'stamps');
  return 'payload=[5], junk rows null';
});

await check('SW-E11', 'unsafe id 1e20 chained: sent, dropped accounts-side, row null', async () => {
  const { doObj: acctDO, queries } = makeAccounts({ 5: 8 });
  const { doObj, calls } = makeLeaderboard(async (url, opts) => acctDO.fetch(new Request(url, opts)));
  const entries = [row(1e20, 999), row(5, 5)];
  await doObj.enrichAcctWins(entries, null);
  eq(calls[0].ids, [1e20, 5], 'leaderboard sends 1e20 (isInteger passes)');
  eq(queries[0].params, [5], 'accounts drops it before SQL bind');
  ok(entries[0].acctWins === null, 'unsafe row null');
  eq(entries[1].acctWins, 8, 'valid row stamped end-to-end');
  return 'payload=[1e20,5], SQL params=[5], stamps=[null,8]';
});

await check('SW-E12', 'empty board, me:null -> zero fetches', async () => {
  const { doObj, calls } = mapStub({ 1: 1 });
  await doObj.enrichAcctWins([], null);
  eq(calls.length, 0, 'zero fetches');
  return 'calls=0';
});

await check('SW-E13', 'all legacy rows, me:null -> zero fetches, acctWins null present', async () => {
  const { doObj, calls } = mapStub({ 1: 1 });
  const entries = [row(null, 10), row(null, 20)];
  await doObj.enrichAcctWins(entries, null);
  eq(calls.length, 0, 'zero fetches');
  ok(entries.every((e) => 'acctWins' in e && e.acctWins === null), 'acctWins null present on all');
  return 'calls=0, both rows acctWins=null (own property)';
});

await check('SW-E14', 'entries null/undefined + me -> no throw, me enriched', async () => {
  for (const bad of [null, undefined]) {
    const { doObj, calls } = mapStub({ 7: 70 });
    const me = meOf(7, 5);
    await doObj.enrichAcctWins(bad, me);
    eq(me.acctWins, 70, `me stamped with entries=${bad}`);
    eq(calls[0].ids, [7], 'payload just me');
  }
  return 'entries null and undefined both -> me.acctWins=70';
});

await check('SW-E15', 'me:null with normal entries enriched', async () => {
  const { doObj, calls } = mapStub({ 1: 10, 2: 20 });
  const entries = [row(1, 1), row(2, 2)];
  await doObj.enrichAcctWins(entries, null);
  eq(entries.map((e) => e.acctWins), [10, 20], 'stamps');
  eq(calls[0].ids, [1, 2], 'payload rows only');
  return 'stamps=[10,20], payload=[1,2]';
});

// Shared failure assertion: board intact, acctWins null everywhere.
async function expectFailureBoard(doObj, label) {
  const entries = [row(1, 999, { rank: 1 }), row(2, 0, { rank: 2 })];
  const me = meOf(7, 5);
  const before = JSON.stringify(stripAcctWins(entries));
  await doObj.enrichAcctWins(entries, me); // must resolve, never throw
  ok(entries.every((e) => 'acctWins' in e && e.acctWins === null), `${label}: entries acctWins null`);
  ok('acctWins' in me && me.acctWins === null, `${label}: me acctWins null`);
  eq(JSON.stringify(stripAcctWins(entries)), before, `${label}: board otherwise intact`);
  eq(me.wins, 5, `${label}: me.wins intact`);
}

await check('SW-E16', 'failure: env.ACCOUNTS missing (and env undefined)', async () => {
  const a = Object.create(LeaderboardDO.prototype); a.env = {};
  await expectFailureBoard(a, 'no ACCOUNTS binding');
  const b = Object.create(LeaderboardDO.prototype); b.env = undefined;
  await expectFailureBoard(b, 'env undefined');
  return 'both resolve, acctWins null, board intact';
});

await check('SW-E17', 'failure: fetch throws / rejects', async () => {
  const { doObj } = makeLeaderboard(async () => { throw new Error('DO unreachable'); });
  await expectFailureBoard(doObj, 'fetch rejects');
  const sync = Object.create(LeaderboardDO.prototype);
  sync.env = { ACCOUNTS: { idFromName: () => { throw new Error('boom'); }, get: () => ({}) } };
  await expectFailureBoard(sync, 'idFromName throws');
  return 'reject + sync throw both swallowed, board intact';
});

await check('SW-E18', 'failure: res.ok false, body wins map not trusted', async () => {
  for (const status of [500, 403]) {
    const { doObj } = makeLeaderboard(async () => ({
      ok: false, status, json: async () => ({ wins: { 1: 111, 2: 222, 7: 777 } }),
    }));
    await expectFailureBoard(doObj, `res ${status}`);
  }
  return '500/403 with tempting body -> acctWins null everywhere';
});

await check('SW-E19', 'failure: res.json() throws (malformed JSON)', async () => {
  const { doObj } = makeLeaderboard(async () => ({
    ok: true, json: async () => { throw new SyntaxError('bad json'); },
  }));
  await expectFailureBoard(doObj, 'json throws');
  return 'catch -> null map, board intact';
});

await check('SW-E20', 'failure shapes: wins array/string/null, {}, null body', async () => {
  const shapes = [{ wins: [1, 2] }, { wins: 'x' }, { wins: null }, {}, null];
  for (const shape of shapes) {
    const { doObj } = makeLeaderboard(async () => ({ ok: true, json: async () => shape }));
    await expectFailureBoard(doObj, `shape ${JSON.stringify(shape)}`);
  }
  return '5 shapes -> acctWins null everywhere, no throw';
});

await check('SW-E21', 'junk map values not stamped, valid sibling stamps', async () => {
  const { doObj } = mapStub({ 1: -1, 2: 1.5, 3: '7', 4: null, 5: true, 6: 12 });
  const entries = idRange(1, 6).map((i) => row(i, 999));
  await doObj.enrichAcctWins(entries, null);
  eq(entries.map((e) => e.acctWins), [null, null, null, null, null, 12], 'stamps');
  return 'stamps=[null,null,null,null,null,12]';
});

await check('SW-E22', 'acctWins own property (int|null) after success + every failure', async () => {
  const scenarios = [
    ['success', mapStub({ 1: 0, 7: 7 }).doObj],
    ['miss', mapStub({}).doObj],
    ['no binding', Object.assign(Object.create(LeaderboardDO.prototype), { env: {} })],
    ['fetch throws', makeLeaderboard(async () => { throw new Error('x'); }).doObj],
    ['res not ok', makeLeaderboard(async () => ({ ok: false, json: async () => ({}) })).doObj],
    ['json throws', makeLeaderboard(async () => ({ ok: true, json: async () => { throw new Error('x'); } })).doObj],
    ['bad shape', makeLeaderboard(async () => ({ ok: true, json: async () => null })).doObj],
    ['empty ids', mapStub({}).doObj],
  ];
  for (const [label, doObj] of scenarios) {
    const entries = label === 'empty ids' ? [row(null, 1)] : [row(1, 999), row(null, 5)];
    const me = label === 'empty ids' ? null : meOf(7, 5);
    await doObj.enrichAcctWins(entries, me);
    for (const e of entries) {
      ok('acctWins' in e, `${label}: entry missing acctWins`);
      ok(e.acctWins === null || (Number.isInteger(e.acctWins) && e.acctWins >= 0),
        `${label}: acctWins not int|null: ${JSON.stringify(e.acctWins)}`);
    }
    if (me) ok('acctWins' in me, `${label}: me missing acctWins`);
  }
  return `${scenarios.length} scenarios, acctWins always present as int|null`;
});

await check('SW-E23', 'no mutation beyond stamp (success + failure)', async () => {
  for (const [label, doObj] of [
    ['success', mapStub({ 1: 7, 2: 0, 7: 70 }).doObj],
    ['failure', makeLeaderboard(async () => { throw new Error('x'); }).doObj],
  ]) {
    const entries = [row(1, 999, { rank: 1 }), row(2, 500, { rank: 2 })];
    const me = meOf(7, 5, { rank: 42, equipped: { frame: 'gold' } });
    const beforeEntries = JSON.stringify(entries);
    const beforeMe = JSON.stringify(me);
    await doObj.enrichAcctWins(entries, me);
    eq(JSON.stringify(stripAcctWins(entries)), JSON.stringify(JSON.parse(beforeEntries)),
      `${label}: entries byte-identical minus acctWins`);
    const { acctWins, ...meRest } = me;
    eq(JSON.stringify(meRest), beforeMe, `${label}: me byte-identical minus acctWins`);
    eq(entries.map((e) => e.playerId), [1, 2], `${label}: order preserved`);
  }
  return 'success+failure: wins/coinsWon/rank/order/equipped unchanged';
});

// ------------------------------------------------------------ summary
console.log(`\nsheru-server-unit: ${pass} PASS, ${fail} FAIL (tree: ${TREE})`);
if (fail) console.log(`failing: ${failures.join(', ')}`);
process.exit(fail ? 1 : 0);
