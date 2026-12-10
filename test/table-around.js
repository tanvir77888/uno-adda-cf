'use strict';
/*
 * Game scene SUNSET RING (v5.26.7) — the Around-the-Table / fallback
 * dock is REPLACED by the Sunset board: seats sit on a ring around
 * a central sunset-felt table, in turn order clockwise from me.
 *   structural — #opponents is the ring layer INSIDE #table-scene
 *     (absolute, inset 0; seats absolutely positioned by left/top %);
 *     NO top dock row, NO #opp-top / #stage-mid / #opp-left /
 *     #opp-right; #my-seat is a ring seat inside #opponents (bottom-
 *     right slot at every count); #btn-sort moves to #action-row;
 *     each seat is .opp.ring-seat with data-voice-mark +
 *     data-player-id on HUMAN seats (bots carry NO data-player-id —
 *     audit H5, they have no profile; the hook check below pins
 *     both halves), a photo disc + level frame (ring outside the
 *     photo, 172% rule) + .shop-crown where equipped, a blue
 *     .count-badge with the card count (replaces the fanned
 *     mini-backs / `🃏 N · pts` sub-line), name + LVL ribbon on the
 *     frame; the timer ring (.turn-ring) sits on the CURRENT seat
 *     only; the piles stay centred (DRAW + DISCARD side-by-side,
 *     colour gem beside them), the direction ring around the piles,
 *     UNO! in the ribbon row, the match clock in the top bar, the
 *     classic card CSS (white frame + coloured oval, wild = black +
 *     white oval + 4 blocks, back = UNO ADDA wordmark, no
 *     card-back.webp anywhere), card skins still mapped, and the
 *     release plumbing (APP_VERSION 5.26.13 / CLIENT_BUILD
 *     'sheru-house-1' / SW cache v56).
 *   behavioural (jsdom + real server) — one full bot game and one
 *     friend-room game played start-to-finish by clicking the real
 *     DOM (playable cards, draw pile, colour picker, UNO button),
 *     then the replay viewer rendering the recorded friend game
 *     with classic faces. Layout-independent game rules / turn
 *     logic are asserted exactly as before.
 *
 * Per-count ring geometry (seat centres, photo-D, stack offsets) is
 * the GEOMETRY-SPEC.md §3/§5 oracle and is proved by the computed
 * collision checks in test/test-frame-collision.js, not here: bot
 * games cap at 4 seats server-side and this suite's friend game is
 * 2-player, so this file proves the ring STRUCTURE (layer, slots,
 * my-seat bottom-right, count badges, single timer ring) at 2–4
 * seats and the full play-through, not per-count coordinates.
 *
 * Requires the run-local.sh dev server (phase 1 vars).
 * Run: BASE_URL=http://127.0.0.1:8787 node test/table-around.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const pub = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
const lfCss = fs.readFileSync(path.join(pub, 'level-frames.css'), 'utf8');
const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}

// ------------------------------------------------------------ structural
{
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  const $ = (id) => doc.getElementById(id);
  check('scene: #opponents is the ring layer INSIDE #table-scene — no dock row, no stage/side docks',
    !!$('opponents') && !!$('table-scene') && $('table-scene').contains($('opponents')) &&
    !$('opp-top') && !$('stage-mid') && !$('opp-left') && !$('opp-right') &&
    $('view-game').contains($('table-scene')));
  check('scene: the ring layer is contained by the table (not a dock above it)',
    !!$('opponents') && !!$('table-scene') &&
    (($('opponents').compareDocumentPosition($('table-scene')) & 8) !== 0) &&
    (($('opponents').compareDocumentPosition($('table-scene')) & 4) === 0));
  check('scene: my seat is a ring seat inside #opponents (bottom-right slot), not a separate bottom row',
    !!$('my-seat') && !!$('opponents') && $('opponents').contains($('my-seat')));
  check('scene: #my-area keeps only the hand (no seat row left there)',
    !!$('my-area') && !!$('my-hand') && $('my-area').contains($('my-hand')) &&
    !$('my-area').contains($('my-seat')));
  check('scene: Sort moved out of the seat into the ribbon row',
    !!$('btn-sort') && $('action-row').contains($('btn-sort')) && !$('my-seat').contains($('btn-sort')));
  const pileArea = $('pile-area');
  check('scene: DRAW + DISCARD piles side-by-side in the pile row, colour gem beside them',
    !!pileArea && !!pileArea.querySelector('#draw-pile') && !!pileArea.querySelector('#discard-pile') &&
    !!pileArea.querySelector('#color-indicator') &&
    (pileArea.querySelector('#draw-pile').compareDocumentPosition(pileArea.querySelector('#discard-pile')) & 4) !== 0);
  check('scene: UNO! button rides the ribbon row (not the table scene)',
    $('action-row').contains($('btn-uno')) && !$('table-scene').contains($('btn-uno')));
  check('scene: match clock chip sits in the top bar',
    $('game-topbar').contains($('match-clock')));
  check('scene: no coin chip in the game top bar',
    !$('game-topbar').querySelector('.coin-chip'));
  check('scene: direction ring restored around the piles; rim + direction chip gone',
    !!$('direction-ring') && $('table').contains($('direction-ring')) &&
    !$('direction-chip') && !$('table-rim'));
  // v5.26.8: +4 challenge removed — the ribbon row no longer carries
  // a Challenge button at all (gone from the DOM, or hidden forever).
  check('scene: turn banner rides the ribbon row with Pass / 😀 (no Challenge button)',
    $('action-row').contains($('turn-banner')) && $('action-row').contains($('btn-pass')) &&
    $('action-row').contains($('btn-emoji')) &&
    (!$('btn-challenge') || $('btn-challenge').classList.contains('hidden')));
  check('scene: turn-order strip sits above the table, with a title row (UNO ADDA + ROOM code)',
    !!$('turn-order-bar') && $('view-game').contains($('turn-order-bar')) &&
    ($('turn-order-bar').compareDocumentPosition($('table-scene')) & 4) !== 0 &&
    (!!doc.querySelector('#turn-order-title') || !!doc.querySelector('.tob-title')));
  check('scene: draw pile carries the UNO ADDA back markup',
    !!$('draw-pile').querySelector('.back-oval .back-word') && /ADDA/.test($('draw-pile').textContent));

  check('app: no table-v2 remains; the ring is filled by the ring-seat renderer (no dock pods)',
    !appJs.includes('table-v2') && appJs.includes('ringSeatHtml') &&
    appJs.includes("$('opponents')") && !appJs.includes("$('opp-top')") &&
    !appJs.includes("$('opp-left')") && !appJs.includes("$('opp-right')") &&
    !appJs.includes('function oppPodHtml'));
  check('app: ring slots rotate to me and walk clockwise in snapshot (turn) order',
    (appJs.includes('function ringSlots') || appJs.includes('RING_SLOTS')) &&
    appJs.includes('mySeatId'));
  check('app: ring seats carry the count badge, not the fanned mini-backs',
    appJs.includes('count-badge') && !/ringSeatHtml[\s\S]{0,2000}miniBacksHtml/.test(appJs));
  check('app: ring seats keep the voice / FX / profile hooks (#opponents .opp + data-voice-mark + #my-seat)',
    appJs.includes('#opponents .opp') && appJs.includes('data-voice-mark') &&
    appJs.includes("$('my-seat')"));
  check('app: ring sizing comes from the scene measurement (--seat-d in fitGameScene)',
    appJs.includes('--seat-d') && appJs.includes('function fitGameScene'));
  check('app: one back builder with the UNO ADDA wordmark',
    appJs.includes('function backCardHtml') && appJs.includes('UNO<br>ADDA'));
  check('app: wild face puts the 4 colour blocks inside the oval',
    appJs.includes('<span class="oval"><span class="quad">'));
  check('app: direction ring is driven (no direction-chip references)',
    appJs.includes("$('direction-ring')") && !appJs.includes('direction-chip'));

  check('css: cards are white-framed with a coloured tilted oval',
    /\.card \{[^}]*background: #fff/.test(css) && css.includes('.card.red .oval') && css.includes('.card.blue .oval'));
  check('css: wild = black face + white oval',
    /\.card\.wild \{[^}]*background: #14151a/.test(css) && css.includes('.card.wild .oval'));
  check('css: back = black + red oval, and no card-back.webp anywhere',
    css.includes('.back-oval') && !css.includes('card-back.webp'));
  check('css: card skins still mapped onto the classic template',
    css.includes('.card.skin-neon') && css.includes('.card.back.skin-gold') && css.includes('.card.skin-ocean'));
  check('css: ring layer is absolute over the table (seats positioned by left/top %, no flex dock)',
    /#opponents \{[^}]*position: absolute/.test(css) &&
    /\.ring-seat \{[^}]*position: absolute/.test(css) &&
    !/#opponents \{[^}]*justify-content: space-between/.test(css));
  check('css: sunset felt replaces the globe art (amber gradient, no globe-bg.webp)',
    !css.includes('globe-bg.webp') &&
    (/#F29129/i.test(css) || /#F18E2B/i.test(css)) && /#B5530E/i.test(css) &&
    /#table-scene::before \{[^}]*radial-gradient/i.test(css));
  check('css: ring-seat count badge is the blue disc from the samples',
    css.includes('.count-badge') && /\.count-badge \{[^}]*background: #28435C/i.test(css));
  check('css: ring seats keep the level frame ring outside the photo (172% rule, not a dock chip)',
    lfCss.includes('172%') && css.includes('.ring-seat'));
  check('css: game view keeps its strict no-scroll lock',
    /#view-game \{[^}]*overflow: hidden/.test(css));

  check('plumbing: the release ships as APP_VERSION 5.26.13 / CLIENT_BUILD sheru-house-1 / SW v56',
    appJs.includes("const APP_VERSION = '5.26.13'") && appJs.includes("const CLIENT_BUILD = 'sheru-house-1'") &&
    sw.includes('uno-adda-v56') &&
    doc.querySelector('meta[name="uno-build"]').getAttribute('content') === 'sheru-house-1');
  dom.window.close();
}

// ------------------------------------------------------------ jsdom harness (phase4-style)
function makePage(token) {
  const store = new Map();
  if (token) store.set('uno-adda-session', token);
  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      Object.defineProperty(window, 'localStorage', {
        value: {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => store.set(k, String(v)),
          removeItem: (k) => store.delete(k),
          clear: () => store.clear(),
        },
      });
      window.WebSocket = WebSocket;
      window.fetch = (u, init) => fetch(new URL(u, BASE + '/').toString(), init);
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      window.AudioContext = class {
        constructor() { this.currentTime = 0; this.destination = {}; this.state = 'running'; }
        resume() { return Promise.resolve(); }
        createOscillator() { return { connect() {}, start() {}, stop() {}, type: '', frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
        createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
        createBuffer() { return { getChannelData: () => new Float32Array(8) }; }
        createBufferSource() { return { connect() {}, start() {}, stop() {}, buffer: null }; }
        createBiquadFilter() { return { connect() {}, type: '', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, Q: { value: 0 } }; }
      };
      window.webkitAudioContext = window.AudioContext;
    },
  });
  dom.window.eval(appJs);
  return dom;
}
const $ = (dom, id) => dom.window.document.getElementById(id);
async function waitDom(dom, fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(120); }
  throw new Error('timeout waiting (dom): ' + label);
}
async function req(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let parsed = null;
  try { parsed = await res.json(); } catch { /* ignore */ }
  return { status: res.status, body: parsed };
}
const stamp = Date.now().toString().slice(-8);
async function signup(tag, suffix) {
  const phone = '017' + String(Number(stamp) + suffix).padStart(8, '0');
  const r = await req('POST', '/api/auth/signup', { phone, password: 'secret1', name: tag });
  if (r.status !== 200) throw new Error('signup failed for ' + tag + ': ' + JSON.stringify(r.body));
  return { phone, token: r.body.token };
}
const roundOver = (dom) => !$(dom, 'end-modal').classList.contains('hidden');

// Ring assertions shared by both live games: every seat is a ring seat
// positioned by left/top % inside #opponents; my seat is the
// bottom-right slot (left > 50%, top > 50%); every seat shows its card
// count in a blue badge (no fanned mini-backs); exactly one timer ring
// is visible and it sits on a seat.
function ringSeats(doc) {
  // Opponent seats are .ring-seat; #my-seat is the same ring seat
  // moved into #opponents (it may or may not carry .ring-seat itself).
  const seats = [...doc.querySelectorAll('#opponents .ring-seat')];
  const me = doc.getElementById('my-seat');
  if (me && me.closest('#opponents') && !seats.includes(me)) seats.push(me);
  return seats;
}
function seatPos(el) {
  const left = parseFloat((el.style.left || '').replace('%', ''));
  const top = parseFloat((el.style.top || '').replace('%', ''));
  return { left, top };
}
function checkRing(doc, label, expectedSeats) {
  const seats = ringSeats(doc);
  check(label + ': all ' + expectedSeats + ' seats ride the ring in #opponents (.ring-seat, incl. #my-seat)',
    seats.length === expectedSeats && seats.every(s => s.classList.contains('ring-seat') || s.id === 'my-seat'),
    'seats=' + seats.length);
  check(label + ': every ring seat is absolutely positioned by left/top %',
    seats.length === expectedSeats && seats.every(s => {
      const p = seatPos(s);
      return Number.isFinite(p.left) && Number.isFinite(p.top) && p.left >= 0 && p.left <= 100 && p.top >= 0 && p.top <= 100;
    }));
  const me = doc.getElementById('my-seat');
  check(label + ': my seat is the bottom-right ring slot (left > 50%, top > 50%)',
    !!me && me.closest('#opponents') && (() => {
      const p = seatPos(me);
      return p.left > 50 && p.top > 50;
    })(),
    me ? 'left=' + me.style.left + ' top=' + me.style.top : 'no #my-seat in ring');
  check(label + ': every seat shows a count badge with its card count, no fanned mini-backs',
    seats.length === expectedSeats &&
    seats.every(s => s.querySelector('.count-badge') && /\d+/.test(s.querySelector('.count-badge').textContent)) &&
    !doc.querySelector('#opponents .opp-backs'));
  // Voice/profile hooks (hook-audit H5, pinned by
  // test/ring-render.js:729 "bot: NO data-player-id"): data-voice-mark
  // on EVERY opponent seat; data-player-id only on HUMAN opponents.
  // Bots have no registered profile, so ringSeatHtml deliberately
  // omits data-player-id for them (app.js: `s.playerId && !s.isBot`)
  // — and the profile-tap binding (.opp[data-player-id] ->
  // openPlayerProfile(Number(...))) must never fire on a bot seat.
  // Bot seats are identified in the DOM by the ' 🤖' suffix
  // ringSeatHtml appends to bot names; the absence is pinned too,
  // so a future change that emits a bot id fails loudly instead of
  // silently feeding NaN to openPlayerProfile. (The pre-ring check
  // demanded data-player-id on ALL opponents, which is why the bot
  // game failed it while the friend game — all humans — passed.)
  check(label + ': every opponent ring seat keeps its voice/profile hooks (data-voice-mark on all, data-player-id on humans only, never on bots)',
    seats.length === expectedSeats &&
    seats.filter(s => s.id !== 'my-seat').every(s => {
      if (!s.dataset.voiceMark) return false;
      const isBot = (s.textContent || '').includes('🤖');
      return isBot ? !s.dataset.playerId : !!s.dataset.playerId;
    }));
  const rings = [...doc.querySelectorAll('#opponents .turn-ring:not(.hidden)')];
  check(label + ': exactly one timer ring is visible, on a ring seat',
    rings.length === 1 && rings.every(r => r.closest('.ring-seat')),
    'visible rings=' + rings.length);
}

// Play a live game purely through the DOM: colour picker first,
// then the pending-draw decision (take the cards by drawing — the
// +4 challenge is REMOVED in v5.26.8, so there is no contest step),
// then my turn — UNO call at 2 cards, first playable card, Pass, else draw.
async function domPlay(dom, deadlineMs) {
  const doc = dom.window.document;
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    if (roundOver(dom)) return true;
    try {
      if (!$(dom, 'color-modal').classList.contains('hidden')) {
        const b = doc.querySelector('.color-btn[data-color="red"]');
        if (b) { b.click(); await sleep(250); continue; }
      }
      // v5.26.8: +4 challenge removed — btn-challenge is gone, so the
      // pending-draw decision is read off the pending banner instead:
      // "You owe N cards" on my turn means take them via the draw pile
      // (stacking, if I hold one, is handled by the turn branch below).
      const pendingText = ($(dom, 'pending-banner') || {}).textContent || '';
      if (/You owe/.test(pendingText)) {
        $(dom, 'draw-pile').click(); await sleep(300); continue;
      }
      if (/Your turn/.test($(dom, 'turn-banner').textContent || '')) {
        const hand = [...doc.querySelectorAll('#my-hand .card')];
        if (hand.length === 2 && !$(dom, 'btn-uno').classList.contains('armed')) {
          $(dom, 'btn-uno').click(); await sleep(120);
        }
        const playable = hand.find(el => el.classList.contains('playable'));
        if (playable) { playable.click(); await sleep(300); continue; }
        if (!$(dom, 'btn-pass').classList.contains('hidden')) { $(dom, 'btn-pass').click(); await sleep(300); continue; }
        $(dom, 'draw-pile').click(); await sleep(300); continue;
      }
    } catch { /* transient DOM mid-render */ }
    await sleep(300);
  }
  return roundOver(dom);
}

async function botGame() {
  console.log('--- bot game on the new scene');
  const u = await signup('AroundBot', 501);
  const dom = makePage(u.token);
  await waitDom(dom, () => /ID: \d+/.test($(dom, 'profile-chip-id').textContent), 10000, 'session restored');
  dom.window.document.querySelector('.tile[data-tile="bots"]').click();
  dom.window.document.querySelector('[data-bots="3"]').click();
  $(dom, 'btn-bots').click();
  await waitDom(dom, () => !$(dom, 'view-game').classList.contains('hidden') &&
    dom.window.document.querySelectorAll('#my-hand .card').length >= 7, 45000, 'bot game dealt');
  await sleep(600);
  const doc = dom.window.document;
  checkRing(doc, 'bot game', 4);
  check('bot game: my hand renders classic faces (oval + both corner indices)',
    !!doc.querySelector('#my-hand .card .oval') && !!doc.querySelector('#my-hand .card .corner.tl') &&
    !!doc.querySelector('#my-hand .card .corner.br'));
  check('bot game: discard top card is a classic face, draw pile an UNO ADDA back',
    !!doc.querySelector('#discard-pile .card .oval') && !!doc.querySelector('#draw-pile .back-word'));
  const done = await domPlay(dom, 360000);
  check('bot game: a full round completes on the new view (end screen shows)', done);
  dom.window.close();
}

async function friendGame() {
  console.log('--- friend-room game on the new scene + replay');
  const H = await signup('AroundHost', 502);
  const G = await signup('AroundGuest', 503);
  const host = makePage(H.token);
  const guest = makePage(G.token);
  await waitDom(host, () => /ID: \d+/.test($(host, 'profile-chip-id').textContent), 10000, 'host session');
  await waitDom(guest, () => /ID: \d+/.test($(guest, 'profile-chip-id').textContent), 10000, 'guest session');
  host.window.document.querySelector('.tile[data-tile="friends"]').click();
  await waitDom(host, () => !$(host, 'view-friends').classList.contains('hidden'), 5000, 'host friends view');
  // Stake spec: a friend room starts only when FULL — this game is
  // a 2-player game, so the host picks 2 seats before creating.
  host.window.document.querySelector('#seats-pick-row .seg-chip[data-seats="2"]').click();
  $(host, 'btn-create').click();
  const code = await waitDom(host, () => {
    const t = ($(host, 'lobby-code').textContent || '').trim();
    return t.length >= 4 ? t : null;
  }, 10000, 'room code');
  guest.window.document.querySelector('.tile[data-tile="friends"]').click();
  await waitDom(guest, () => !$(guest, 'view-friends').classList.contains('hidden'), 5000, 'guest friends view');
  $(guest, 'in-code').value = code;
  $(guest, 'btn-join').click();
  await waitDom(guest, () => !$(guest, 'view-lobby').classList.contains('hidden'), 10000, 'guest in lobby');
  $(guest, 'btn-ready').click();
  // The host has no Ready button — their Start button is DISABLED
  // (not hidden) until every guest is ready; wait for it to enable.
  await waitDom(host, () => !$(host, 'btn-start').disabled, 10000, 'start offered');
  $(host, 'btn-start').click();
  await waitDom(host, () => !$(host, 'view-game').classList.contains('hidden') &&
    host.window.document.querySelectorAll('#my-hand .card').length >= 7, 45000, 'host dealt');
  await waitDom(guest, () => !$(guest, 'view-game').classList.contains('hidden') &&
    guest.window.document.querySelectorAll('#my-hand .card').length >= 7, 45000, 'guest dealt');
  await sleep(400);
  checkRing(guest.window.document, 'friend game', 2);
  const [hd, gd] = await Promise.all([domPlay(host, 360000), domPlay(guest, 360000)]);
  check('friend game: the round completes for both players', hd && gd, 'host=' + hd + ' guest=' + gd);
  guest.window.close();

  // the recorded game replays with classic faces
  $(host, 'btn-exit').click();
  await waitDom(host, () => !$(host, 'view-home').classList.contains('hidden'), 8000, 'host back home');
  $(host, 'profile-chip').click();
  await waitDom(host, () => !$(host, 'profile-modal').classList.contains('hidden'), 5000, 'profile opens');
  const item = await waitDom(host, () => host.window.document.querySelector('#profile-replays [data-replay]'), 10000, 'replay listed');
  item.click();
  await waitDom(host, () => !$(host, 'replay-modal').classList.contains('hidden'), 5000, 'replay viewer opens');
  await waitDom(host, () => host.window.document.querySelector('#replay-stage .card'), 8000, 'replay stage painted');
  check('replay: recorded game renders classic faces (oval + corner indices)',
    !!host.window.document.querySelector('#replay-stage .card .oval') &&
    !!host.window.document.querySelector('#replay-stage .card .corner.tl'));
  host.window.close();
}

(async () => {
  await botGame();
  await friendGame();
  console.log(failures === 0 ? '\nTABLE-AROUND: ALL PASS' : '\nTABLE-AROUND: ' + failures + ' FAILURE(S)');
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('TABLE-AROUND ERROR:', e); process.exit(1); });
