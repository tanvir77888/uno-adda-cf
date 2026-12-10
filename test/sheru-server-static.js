'use strict';
/*
 * শেরু ভাই (Sheru Bhai) — server wins, Section A static pins SW-S01–S12.
 * Source cases: tests/server-wins-cases.md §A (cap 51, safe-integer
 * filter, me-first ids — the 2026-12-09 superseding update).
 *
 * Plain `node test/sheru-server-static.js` — no wrangler, no server,
 * no network. Reads the repo this file sits in (default: repo root,
 * i.e. path.join(__dirname, '..'); override with UNO_ADDA_CF=<tree>,
 * house fx-hooks idiom, for scratch verification against another tree):
 *   src/room.js, src/accounts.js, src/leaderboard.js, public/app.js
 * (SW-S11 also scans public/ *.js|*.html for `acctWins ||`.)
 *
 * Prints PASS/FAIL/SKIP per pin with evidence; exit 1 on any FAIL,
 * 0 otherwise (SKIP does not fail the run). SW-S11 SKIPs only when
 * `acctWins` is entirely absent from public/app.js, i.e. the surfaces
 * paints (leaderboard mini) have not landed yet.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TREE = process.env.UNO_ADDA_CF
  ? path.resolve(process.env.UNO_ADDA_CF.replace(/^~/, os.homedir()))
  : path.join(__dirname, '..');

const FILES = {
  room: 'src/room.js',
  accounts: 'src/accounts.js',
  leaderboard: 'src/leaderboard.js',
  app: 'public/app.js',
};
const src = {};
for (const [key, rel] of Object.entries(FILES)) {
  try { src[key] = fs.readFileSync(path.join(TREE, rel), 'utf8'); }
  catch { src[key] = null; }
}

// ------------------------------------------------------------ helpers
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;
function findAll(text, re) {
  const out = [];
  if (text == null) return out;
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m;
  while ((m = g.exec(text)) !== null) {
    out.push({ match: m[0], groups: m.slice(1), index: m.index, line: lineOf(text, m.index) });
    if (m.index === g.lastIndex) g.lastIndex++; // zero-width safety
  }
  return out;
}
const linesEvidence = (hits) => hits.map((h) => 'L' + h.line).join(', ') || 'none';
// Slice from a start marker to the next end marker (exclusive); null if absent.
function hunk(text, startMarker, endMarker) {
  if (text == null) return null;
  const start = typeof startMarker === 'string' ? text.indexOf(startMarker) : startMarker;
  if (start < 0) return null;
  const end = endMarker ? text.indexOf(endMarker, start + 1) : text.length;
  return { text: text.slice(start, end < 0 ? text.length : end), start, line: lineOf(text, start) };
}

let pass = 0, fail = 0, skip = 0;
function report(id, status, title, evidence) {
  if (status === 'PASS') pass++; else if (status === 'FAIL') fail++; else skip++;
  console.log(`${status} ${id} ${title} — ${evidence}`);
}
function pin(id, title, fn) {
  try {
    const r = fn();
    report(id, r.status || (r.ok ? 'PASS' : 'FAIL'), title, r.evidence);
  } catch (e) {
    report(id, 'FAIL', title, 'threw: ' + (e && e.message));
  }
}
const need = (key) => { if (src[key] == null) throw new Error(`missing ${FILES[key]} under ${TREE}`); return src[key]; };

// Hunks shared by several pins.
const acctHunk = () => hunk(need('accounts'),
  "if (path === '/internal/wins-by-ids'", "\n    if (path === '/internal/equipped'");
const enrichHunk = () => hunk(need('leaderboard'),
  'async enrichAcctWins(entries, me) {', '\n  async fetch(request) {');

// ------------------------------------------------------------ SW-S01
pin('SW-S01', 'exactly 2 guarded `s.wins += 1` (recordHistory + recordStakeRound)', () => {
  const room = need('room');
  const inc = findAll(room, /s\.wins \+= 1/);
  const guarded = findAll(room, /if \(won && Number\.isInteger\(s\.wins\)\) s\.wins \+= 1/);
  const histDef = room.search(/^ {2}recordHistory\(room\) \{/m);
  const stakeDef = room.search(/^ {2}recordStakeRound\(room\) \{/m);
  const inHist = inc.filter((h) => histDef >= 0 && stakeDef > histDef && h.index > histDef && h.index < stakeDef);
  const inStake = inc.filter((h) => stakeDef >= 0 && h.index > stakeDef);
  const ok = inc.length === 2 && guarded.length === 2 && inHist.length === 1 && inStake.length === 1;
  return { ok, evidence: `increments=${inc.length} (${linesEvidence(inc)}), guarded=${guarded.length}, `
    + `in recordHistory=${inHist.length} (${linesEvidence(inHist)}), in recordStakeRound=${inStake.length} (${linesEvidence(inStake)})` };
});

// ------------------------------------------------------------ SW-S02
pin('SW-S02', 'exactly 4 seat/s.wins assignments total, no other writer', () => {
  const room = need('room');
  const all = findAll(room, /\b(?:seat|s)\.wins\s*(\+?=)(?!=)/);
  const plain = all.filter((h) => h.groups[0] === '=');
  const incr = all.filter((h) => h.groups[0] === '+=');
  const other = findAll(room, /\b(?:seat|s)\.wins\s*(?:\+\+|--|[-*/%]=)/);
  const ok = all.length === 4 && plain.length === 2 && incr.length === 2 && other.length === 0;
  return { ok, evidence: `total=${all.length} (${linesEvidence(all)}): plain join/reserve=${plain.length} `
    + `(${linesEvidence(plain)}), increments=${incr.length} (${linesEvidence(incr)}), other writers=${other.length}` };
});

// ------------------------------------------------------------ SW-S03
pin('SW-S03', 'slice(0, 51) cap on both sides, no slice(0, 50) in either hunk', () => {
  const a = acctHunk(), l = enrichHunk();
  if (!a || !l) return { ok: false, evidence: `hunk missing: accounts=${!!a} leaderboard=${!!l}` };
  const a51 = findAll(a.text, /\.slice\(0, 51\)/), l51 = findAll(l.text, /\.slice\(0, 51\)/);
  const a50 = findAll(a.text, /\.slice\(0, 50\)/), l50 = findAll(l.text, /\.slice\(0, 50\)/);
  const ok = a51.length >= 1 && l51.length >= 1 && a50.length === 0 && l50.length === 0;
  return { ok, evidence: `accounts hunk@L${a.line}: slice(0,51)x${a51.length} slice(0,50)x${a50.length}; `
    + `enrich hunk@L${l.line}: slice(0,51)x${l51.length} slice(0,50)x${l50.length}` };
});

// ------------------------------------------------------------ SW-S04
pin('SW-S04', 'safe-integer filter after Math.floor(Number(v)), old `|| 0` shape absent', () => {
  const a = acctHunk();
  if (!a) return { ok: false, evidence: 'wins-by-ids hunk missing' };
  const floorAt = a.text.indexOf('Math.floor(Number(v))');
  const safeAt = a.text.indexOf('Number.isSafeInteger(v) && v > 0');
  const oldShape = /Math\.floor\(Number\(v\)\)\s*\|\|\s*0/.test(a.text);
  const ok = floorAt >= 0 && safeAt > floorAt && !oldShape;
  return { ok, evidence: `hunk@L${a.line}: Math.floor(Number(v))@${floorAt}, `
    + `'Number.isSafeInteger(v) && v > 0'@${safeAt} (after=${safeAt > floorAt}), old ||0 shape present=${oldShape}` };
});

// ------------------------------------------------------------ SW-S05
pin('SW-S05', 'me-first ids concat + `51 = 50 board rows + me` comment', () => {
  const l = enrichHunk();
  if (!l) return { ok: false, evidence: 'enrichAcctWins hunk missing' };
  const concatAt = l.text.indexOf('(me ? [me.playerId] : []).concat(rows.map(');
  const meAt = l.text.indexOf('me.playerId');
  const rowsMapAt = l.text.indexOf('rows.map(');
  const comment = l.text.includes('51 = 50 board rows + me');
  const ok = concatAt >= 0 && meAt >= 0 && rowsMapAt > meAt && comment;
  return { ok, evidence: `hunk@L${l.line}: me-first concat@${concatAt}, me.playerId@${meAt} < rows.map@${rowsMapAt}, comment present=${comment}` };
});

// ------------------------------------------------------------ SW-S06
pin('SW-S06', 'acctWins null-defaults before try / binding check', () => {
  const l = enrichHunk();
  if (!l) return { ok: false, evidence: 'enrichAcctWins hunk missing' };
  const loopAt = l.text.indexOf('for (const e of rows) e.acctWins = null;');
  const meAt = l.text.indexOf('if (me) me.acctWins = null;');
  const tryAt = l.text.indexOf('try {');
  const bindAt = l.text.indexOf('if (!this.env.ACCOUNTS) return;');
  const ok = loopAt >= 0 && meAt > loopAt && tryAt > meAt && bindAt > tryAt;
  return { ok, evidence: `hunk@L${l.line}: row-null@${loopAt} < me-null@${meAt} < try@${tryAt} < binding-check@${bindAt}` };
});

// ------------------------------------------------------------ SW-S07
pin('SW-S07', 'stamp validation on entries and me, no bare map assignment', () => {
  const l = enrichHunk();
  if (!l) return { ok: false, evidence: 'enrichAcctWins hunk missing' };
  const eStamp = findAll(l.text, /if \(Number\.isInteger\(v\) && v >= 0\) e\.acctWins = v;/);
  const meStamp = findAll(l.text, /if \(Number\.isInteger\(v\) && v >= 0\) me\.acctWins = v;/);
  const bare = findAll(l.text, /acctWins\s*=\s*map\[/);
  const ok = eStamp.length === 1 && meStamp.length === 1 && bare.length === 0;
  return { ok, evidence: `hunk@L${l.line}: guarded e-stamp x${eStamp.length}, guarded me-stamp x${meStamp.length}, bare acctWins=map[ x${bare.length}` };
});

// ------------------------------------------------------------ SW-S08
pin('SW-S08', 'enrichAcctWins called exactly twice, awaited after seed, before json return', () => {
  const lb = need('leaderboard');
  const calls = findAll(lb, /await this\.enrichAcctWins\(entries, (null|me)\);/);
  const defs = findAll(lb, /async enrichAcctWins\(entries, me\) \{/);
  const detail = calls.map((c) => {
    const seedBefore = lb.lastIndexOf('await this.seedUnseededFromWeekly();', c.index);
    const jsonAfter = lb.indexOf('return json(', c.index);
    // seed must belong to the same handler: no other enrich call between seed and this call
    const seedOk = seedBefore >= 0 && !lb.slice(seedBefore, c.index).includes('enrichAcctWins(');
    return { arg: c.groups[0], line: c.line, seedOk, jsonOk: jsonAfter > c.index };
  });
  const ok = calls.length === 2 && defs.length === 1
    && detail.some((d) => d.arg === 'null') && detail.some((d) => d.arg === 'me')
    && detail.every((d) => d.seedOk && d.jsonOk);
  return { ok, evidence: `defs=${defs.length}, calls=${calls.length}: `
    + detail.map((d) => `(entries, ${d.arg})@L${d.line} afterSeed=${d.seedOk} beforeJson=${d.jsonOk}`).join('; ') };
});

// ------------------------------------------------------------ SW-S09
pin('SW-S09', '/internal/ hostname guard (403) precedes wins-by-ids route', () => {
  const acct = need('accounts');
  const guard = findAll(acct, /path\.startsWith\('\/internal\/'\) && !\(url\.hostname \|\| ''\)\.endsWith\('\.internal'\)/);
  const routeAt = acct.indexOf("if (path === '/internal/wins-by-ids'");
  const guard403 = guard.length ? acct.slice(guard[0].index, guard[0].index + 200).includes('403') : false;
  const ok = guard.length >= 1 && routeAt > guard[0].index && guard403;
  return { ok, evidence: `guard x${guard.length} (${linesEvidence(guard)}), 403 within 200 chars=${guard403}, `
    + `wins-by-ids route@L${routeAt >= 0 ? lineOf(acct, routeAt) : 'missing'}` };
});

// ------------------------------------------------------------ SW-S10
pin('SW-S10', 'board wins/sort untouched, acctWins never in sort/filter SQL', () => {
  const lb = need('leaderboard');
  const shape = hunk(lb, 'entryShape(r) {', '\n  // ------------------------------------------------ read-time seed');
  const shapeOk = !!shape && shape.text.includes('const wins = (r.server_wins || 0) + (r.bot_wins || 0);');
  const orderOk = lb.includes('ORDER BY (server_coins + bot_coins) DESC, (server_wins + bot_wins) DESC, updated ASC LIMIT ?');
  const sqlAcct = lb.split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => line.includes('acctWins') && /\b(SELECT|ORDER BY|WHERE|UPDATE|INSERT)\b/.test(line));
  const ok = shapeOk && orderOk && sqlAcct.length === 0;
  return { ok, evidence: `entryShape@${shape ? 'L' + shape.line : 'missing'} wins=server_wins+bot_wins=${shapeOk}, `
    + `boardList ORDER BY unchanged=${orderOk}, acctWins-in-SQL lines=${sqlAcct.length}` };
});

// ------------------------------------------------------------ SW-S11
pin('SW-S11', 'client uses `acctWins ??`, never `acctWins ||` in public/', () => {
  const app = need('app');
  if (!app.includes('acctWins')) {
    return { status: 'SKIP', evidence: 'no `acctWins` in public/app.js yet — surfaces paints (leaderboard mini) not landed' };
  }
  const qq = findAll(app, /acctWins \?\?/);
  // Scan public/ text assets (js/html) for the forbidden fallback shape.
  const offenders = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(js|html)$/.test(ent.name)) {
        const text = fs.readFileSync(p, 'utf8');
        for (const h of findAll(text, /acctWins \|\|/)) {
          offenders.push(path.relative(TREE, p) + ':L' + h.line);
        }
      }
    }
  };
  walk(path.join(TREE, 'public'));
  const ok = qq.length >= 1 && offenders.length === 0;
  return { ok, evidence: `public/app.js acctWins ?? x${qq.length} (${linesEvidence(qq)}), `
    + `acctWins || in public/ x${offenders.length}${offenders.length ? ' (' + offenders.join(', ') + ')' : ''}` };
});

// ------------------------------------------------------------ SW-S12
pin('SW-S12', 'node --check on src/room.js, src/accounts.js, src/leaderboard.js', () => {
  const results = [FILES.room, FILES.accounts, FILES.leaderboard].map((rel) => {
    const r = spawnSync(process.execPath, ['--check', path.join(TREE, rel)], { encoding: 'utf8' });
    return { rel, status: r.status, err: (r.stderr || '').trim().split('\n')[0] || '' };
  });
  const ok = results.every((r) => r.status === 0);
  return { ok, evidence: results.map((r) => `${r.rel} exit=${r.status}${r.status ? ' (' + r.err + ')' : ''}`).join('; ') };
});

// ------------------------------------------------------------ summary
console.log(`\nsheru-server-static: ${pass} PASS, ${fail} FAIL, ${skip} SKIP (tree: ${TREE})`);
process.exit(fail ? 1 : 0);
