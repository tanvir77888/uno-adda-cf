'use strict';
/*
 * Hardcore maxTier regression test (v5.22 stake-rail-1).
 *
 * Plain `node test-hardcore-maxtier.js` — NO wrangler, NO server, NO jsdom.
 * Loads the REAL src/matchmaker.js in a vm sandbox (same pattern as
 * test/level-frames.js: strip the single `export` keyword, run as a
 * classic script) and drives MatchmakerDO.startTable() directly with a
 * fake ctx/env (fake GAME_ROOM stub that records every /reserve call,
 * fake sockets that record every sent message).
 *
 * THE BUG (hotfix review, agent 3f4da6d1 — deploy-blocker): in
 * startTable(), `const maxTier` was declared INSIDE the reserve
 * for-loop body, but the pot computation AFTER the loop reads it:
 *   pot: parsed.kind === 'hardcore'
 *     ? Math.min(parsed.bet * 2, maxTier) * members.length : 0
 * `const` is block-scoped, so maxTier does not exist at the pot line
 * -> ReferenceError EVERY time a hardcore table starts (any tier, not
 * just 100M; quick matches are unaffected because the ternary
 * short-circuits before touching maxTier). The room was already
 * reserved and the members already dropped from the queue when it
 * threw, so the players were never told they matched — a leaked room
 * and two stranded players.
 *
 * THE FIX (one line): hoist `const maxTier = Math.max(...)` above the
 * reserve loop (in the current tree: declaration at :572, loop at
 * :575, pot at :633-634, with the explanatory comment at :568-571).
 *
 * COVERAGE — three table starts, 2 seats each:
 *   A. hardcore:100000000 -> room bet min(100M*2, 100M) = 100M,
 *      pot 200,000,000 (the owner's 100M rule: 100M stays the max
 *      even in hardcore).
 *   B. hardcore:50000 -> room bet min(50k*2, 100M) = 100k,
 *      pot 200,000 (proves the bug bites at EVERY tier, not just 100M).
 *   C. quick:100000000 (control) -> room bet 100M, pot 200,000,000;
 *      passes even on the buggy code, proving the harness itself works
 *      and the failure is specific to the hardcore pot line.
 * Per scenario: (1) no throw, (2) matched message with the exact pot,
 * (3) the room reserved exactly once, with the right bet/kind.
 *
 * RED STATE (buggy code): startTable rejects with
 *   ReferenceError: maxTier is not defined
 * no matched message is sent to either member, and the room was still
 * reserved exactly once (the leak). Verified 2026-11-25 against a
 * reconstructed buggy copy (/tmp/mm-buggy/matchmaker.js — the hoisted
 * declaration moved back inside the loop): 11 PASS / 8 FAIL, exit 1.
 * The quick control passes fully on the buggy copy, proving the
 * harness works and the failure is specific to the hardcore pot line.
 *
 * STATUS 2026-11-25: the current tree ALREADY carries the hoist
 * (uncommitted coordinator work, src/matchmaker.js:568-572), so this
 * test goes GREEN on the current tree — 19/19 PASS. The coordinator
 * does not need to apply a further fix for this item; move this file
 * into test/ and add it to test/run-local.sh so the hoist stays
 * pinned. Suggested line (next to the matchmaking suite):
 *   node test/test-hardcore-maxtier.js || fail=1
 *
 * USAGE: node test-hardcore-maxtier.js [path/to/matchmaker.js]
 *   No argument: resolves src/matchmaker.js from UNO_REPO, or from
 *   the repo next to this file (test/ location), or from
 *   ../uno-adda-cf (uno-adda-build/ location).
 * Exit code: 0 when every check passes, 1 otherwise (all failures
 * are printed, no fail-fast, so one run shows the whole gap list).
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIVE_TIERS = [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000];

// ------------------------------------------------------------ resolve source
function resolveSource() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  if (process.env.UNO_REPO) return path.join(process.env.UNO_REPO, 'src', 'matchmaker.js');
  const fromTest = path.join(__dirname, '..', 'src', 'matchmaker.js');
  if (fs.existsSync(fromTest)) return fromTest;
  const fromBuild = path.join(__dirname, '..', 'uno-adda-cf', 'src', 'matchmaker.js');
  if (fs.existsSync(fromBuild)) return fromBuild;
  throw new Error('cannot locate src/matchmaker.js (set UNO_REPO or pass a path)');
}
const SRC_PATH = resolveSource();
const src = fs.readFileSync(SRC_PATH, 'utf8');
console.log('testing: ' + SRC_PATH);

// ------------------------------------------------------------ load the module
const stripped = src.replace(/^export class MatchmakerDO/m, 'class MatchmakerDO');
if (stripped === src) throw new Error('could not strip the export from matchmaker.js');
const sandbox = { console, crypto: globalThis.crypto };
vm.createContext(sandbox);
vm.runInContext(stripped + '\n;globalThis.__MatchmakerDO = MatchmakerDO;', sandbox, { filename: 'matchmaker.js' });
const MatchmakerDO = sandbox.__MatchmakerDO;

// ------------------------------------------------------------ check harness
let pass = 0;
let failures = 0;
const failedNames = [];
function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('PASS  ' + name);
  } else {
    failures++;
    failedNames.push(name);
    console.log('FAIL  ' + name + (extra !== undefined ? ' — ' + String(extra) : ''));
  }
}

// ------------------------------------------------------------ fakes
function fakeCtx() {
  return {
    blockConcurrencyWhile: async (fn) => { await fn(); },
    storage: { get: async () => null, put: async () => {}, setAlarm: () => {}, deleteAlarm: () => {} },
    getWebSockets: () => [],
  };
}
function fakeWs() {
  return {
    sent: [],
    send(s) { this.sent.push(JSON.parse(s)); },
    serializeAttachment() {},
    deserializeAttachment() { return null; },
  };
}

// Drive ONE table start through the real startTable(). Returns the
// thrown error (null when it resolves), the /reserve calls, and the
// matched messages each fake socket received.
async function runTableStart(pool, names) {
  const reserveCalls = [];
  const roomStub = {
    fetch: async (url, opts) => {
      reserveCalls.push({ url, body: JSON.parse(opts.body || '{}') });
      return { ok: true };
    },
  };
  const env = { GAME_ROOM: { idFromName: (name) => name, get: () => roomStub } };
  const mm = new MatchmakerDO(fakeCtx(), env);
  // Let the constructor's async init settle first: it overwrites
  // this.tiers from storage (null here), so set the admin tiers after.
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  mm.tiers = [...LIVE_TIERS];

  const wss = [];
  const entries = names.map((name, i) => ({
    id: 'e' + (i + 1), pool, phone: '0170000000' + (i + 1), playerId: 2000 + i,
    name, photo: null, avatar: 0, wins: 0, maxSize: names.length,
    deadline: Date.now() + 40000, arrivedAt: Date.now(), tableId: 't1',
  }));
  mm.queues.set(pool, entries);
  for (const e of entries) {
    const ws = fakeWs();
    wss.push(ws);
    mm.entryWs.set(e.id, ws);
  }
  const table = {
    id: 't1', pool, target: names.length, createdAt: Date.now(),
    members: entries.map((e) => e.id), starting: false,
  };
  mm.tables.set('t1', table);

  let error = null;
  try {
    await mm.startTable(table);
  } catch (e) {
    error = e;
  }
  const matched = wss.map((ws) => ws.sent.filter((m) => m.type === 'matched'));
  return { error, reserveCalls, matched };
}

function errText(e) {
  return e ? (e.name + ': ' + e.message) : 'no error';
}

// ------------------------------------------------------------ static hoist pin
const lines = src.split('\n');
const lineNo = (re) => {
  const i = lines.findIndex((l) => re.test(l));
  return i >= 0 ? i + 1 : 0;
};
const maxTierLine = lineNo(/^\s*const maxTier = Math\.max/);
const loopLine = lineNo(/for \(let attempt = 0; attempt < 3 && !reserved; attempt\+\+\)/);
const potLine = lineNo(/Math\.min\(parsed\.bet \* 2, maxTier\) \* members\.length/);
console.log('--- module + hoist pin');
check('matchmaker module loads in vm (MatchmakerDO is a class)', typeof MatchmakerDO === 'function');
check(
  'hoist: const maxTier is declared above the reserve loop',
  maxTierLine > 0 && loopLine > 0 && maxTierLine < loopLine,
  'maxTier@' + maxTierLine + ' loop@' + loopLine,
);
check(
  'hoist: pot line reads maxTier after the loop (in the hoisted scope)',
  potLine > 0 && loopLine > 0 && potLine > loopLine,
  'pot@' + potLine + ' loop@' + loopLine,
);

async function main() {
  // ------------------------------------------ A. hardcore 100M (the incident tier)
  console.log('--- A. hardcore:100000000, 2 seats');
  const a = await runTableStart('hardcore:100000000', ['HardA', 'HardB']);
  check('hardcore 100M: startTable throws nothing', a.error === null, errText(a.error));
  check('hardcore 100M: room reserved exactly once', a.reserveCalls.length === 1, 'calls=' + a.reserveCalls.length);
  check(
    'hardcore 100M: reserve bet is the capped room bet 100M',
    a.reserveCalls[0] && a.reserveCalls[0].body.bet === 100000000,
    a.reserveCalls[0] ? 'bet=' + a.reserveCalls[0].body.bet : 'no reserve call',
  );
  check(
    'hardcore 100M: reserve kind is hardcore',
    a.reserveCalls[0] && a.reserveCalls[0].body.kind === 'hardcore',
    a.reserveCalls[0] ? 'kind=' + a.reserveCalls[0].body.kind : 'no reserve call',
  );
  check(
    'hardcore 100M: both members got a matched message',
    a.matched[0].length === 1 && a.matched[1].length === 1,
    'got ' + a.matched[0].length + ' + ' + a.matched[1].length,
  );
  check(
    'hardcore 100M: pot = min(100M*2, 100M) * 2 = 200M',
    a.matched[0][0] && a.matched[0][0].pot === 200000000
      && a.matched[1][0] && a.matched[1][0].pot === 200000000,
    a.matched[0][0] ? 'pot=' + a.matched[0][0].pot : 'no matched message',
  );
  check(
    'hardcore 100M: matched flags hardcore + same code + distinct tickets',
    a.matched[0][0] && a.matched[0][0].hardcore === true
      && a.matched[0][0].code === (a.matched[1][0] && a.matched[1][0].code)
      && a.matched[0][0].ticket !== (a.matched[1][0] && a.matched[1][0].ticket),
    a.matched[0][0] ? JSON.stringify({ hardcore: a.matched[0][0].hardcore, code: a.matched[0][0].code }) : 'no matched message',
  );

  // ------------------------------------------ B. hardcore 50k (lowest live tier)
  console.log('--- B. hardcore:50000, 2 seats');
  const b = await runTableStart('hardcore:50000', ['HardC', 'HardD']);
  check('hardcore 50k: startTable throws nothing', b.error === null, errText(b.error));
  check('hardcore 50k: room reserved exactly once', b.reserveCalls.length === 1, 'calls=' + b.reserveCalls.length);
  check(
    'hardcore 50k: reserve bet is the doubled room bet 100k',
    b.reserveCalls[0] && b.reserveCalls[0].body.bet === 100000,
    b.reserveCalls[0] ? 'bet=' + b.reserveCalls[0].body.bet : 'no reserve call',
  );
  check(
    'hardcore 50k: both members got a matched message',
    b.matched[0].length === 1 && b.matched[1].length === 1,
    'got ' + b.matched[0].length + ' + ' + b.matched[1].length,
  );
  check(
    'hardcore 50k: pot = min(50k*2, 100M) * 2 = 200k',
    b.matched[0][0] && b.matched[0][0].pot === 200000
      && b.matched[1][0] && b.matched[1][0].pot === 200000,
    b.matched[0][0] ? 'pot=' + b.matched[0][0].pot : 'no matched message',
  );

  // ------------------------------------------ C. quick 100M (control — unaffected)
  console.log('--- C. quick:100000000, 2 seats (control)');
  const c = await runTableStart('quick:100000000', ['QuickA', 'QuickB']);
  check('quick 100M: startTable throws nothing', c.error === null, errText(c.error));
  check('quick 100M: room reserved exactly once', c.reserveCalls.length === 1, 'calls=' + c.reserveCalls.length);
  check(
    'quick 100M: reserve bet is the tier bet 100M (no doubling)',
    c.reserveCalls[0] && c.reserveCalls[0].body.bet === 100000000,
    c.reserveCalls[0] ? 'bet=' + c.reserveCalls[0].body.bet : 'no reserve call',
  );
  check(
    'quick 100M: pot = 100M * 2 = 200M',
    c.matched[0][0] && c.matched[0][0].pot === 200000000
      && c.matched[1][0] && c.matched[1][0].pot === 200000000,
    c.matched[0][0] ? 'pot=' + c.matched[0][0].pot : 'no matched message',
  );

  console.log('hardcore-maxtier: ' + pass + ' passed, ' + failures + ' failed'
    + (failures ? ' — ' + failedNames.join('; ') : ''));
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.log('FAIL  harness error — ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
