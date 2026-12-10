// UNO Adda — Sunset board (v5.26.7) hook-preservation render test.
//
// AUDIT ONLY. No code is edited, no commit, no deploy, no live touch.
// Base: commit d23566d. Companion audit:
//   ~/workspace/uno-adda-build/v5.26.7-patches/hook-audit.md
//
// What it asserts, for a 6-seat ring render (me = s3, so the ring order
// must ROTATE to [s3,s4,s5,s6,s1,s2] — snapshot order is [s1..s6]):
//   A. Static layer — the hook queries the ring must preserve still
//      exist in public/app.js / public/index.html / public/style.css.
//      These PASS on the unmodified base; they pin what must not die.
//   B. Dynamic layer — the REAL page in jsdom (same harness shape as
//      test/client-v3.js: fake fetch + fake WebSocket, real index.html
//      + level-frames.js + app.js), driven with a (shop-apply.js deleted v5.26.7)
//      6-seat playing state, asserting every hook in the audit list
//      exists ON THE RING SEATS as IMPLEMENTATION-PLAN.md §2/§5/§6
//      specifies it:
//        - #opponents is the ring container INSIDE #table-scene
//        - 6 ring seats (5 opponents + #my-seat), in rotated ring order
//        - every seat: class opp + data-voice-mark + data-player-id
//          (humans), .opp-name, count badge, .av-wrap, level frame
//        - #my-seat inside #opponents with #my-avatar + #my-ring +
//          #my-info; #btn-sort moved OUT to #action-row
//        - exactly one .turn-ring, on the current seat only
//        - CATCH button + UNO-count chip on the suspect seat
//        - no duplicate #my-seat / #my-avatar / #my-ring after a
//          second (rebuild) deliver; #my-avatar.onclick survives it
//
// EXPECTED RESULT ON THE UNMODIFIED BASE: layer A passes, layer B
// FAILS (no ring exists yet; #opponents is still the top dock outside
// #table-scene, #my-seat is still in #my-area, there is no count
// badge, and #my-avatar.onclick is already lost to the first
// paintLevelFrame outerHTML wrap — audit finding F5). That failure
// is the test doing its job. It must go GREEN on the ring build
// with no assertion changed except the count-badge hook name below
// if the implementer picks a different one (see note).
//
// COUNT-BADGE HOOK NAME: the plan (§5.5) specifies a NEW blue count
// badge replacing .opp-sub / miniBacksHtml but names NO class for it.
// This test pins `.count-badge` with `data-count="<cardCount>"` as
// the proposed hook. If the build uses another name, update this
// test AND hook-audit.md H7 together — do not silently drop the hook.
//
// Run from anywhere (repo resolved via UNO_ADDA_CF, else the v5.26.7
// worktree next to this file's tree):
//   node test/hook-preservation.js
//   UNO_ADDA_CF=/path/to/uno-adda-cf-v5.26.7 node test/hook-preservation.js
// Exit code: 0 when every check passes, 1 otherwise. No server, no
// wrangler, no network. jsdom only (already a repo dev dependency).
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveRepo() {
  const cands = [
    process.env.UNO_ADDA_CF,
    path.join(__dirname, '..', '..', '..', 'uno-adda-cf-v5.26.7'),
    path.join(process.env.HOME || '', 'workspace', 'uno-adda-cf-v5.26.7'),
    path.join(process.env.HOME || '', 'workspace', 'uno-adda-cf'),
    path.join(__dirname, '..'),
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(path.join(c, 'public', 'app.js'))) return c;
  }
  return cands[0];
}
const repo = resolveRepo();
const pub = path.join(repo, 'public');
// jsdom lives in the REPO's node_modules, but this file lives outside
// the repo tree (uno-adda-build/...), so a bare `import 'jsdom'` would
// resolve from here and fail. Require it through the repo instead.
const { JSDOM, VirtualConsole } = createRequire(path.join(repo, 'package.json'))('jsdom');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
// Shop REMOVED (v5.26.7): shop-apply.js is deleted — load nothing.
const shopApplyJs = fs.existsSync(path.join(pub, 'shop-apply.js')) ? fs.readFileSync(path.join(pub, 'shop-apply.js'), 'utf8') : null;
const levelFramesJs = fs.readFileSync(path.join(pub, 'level-frames.js'), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  PASS -', label); }
  else {
    fail++; failures.push(label);
    console.log('  FAIL -', label, extra !== undefined ? ' — ' + JSON.stringify(extra) : '');
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ fake server
// Minimal fake API: the endpoints app.js hits on the
// boot -> playing-state path. Anything else returns 200 {} instead
// of throwing (deviation from client-v3.js, which throws: this test
// is about DOM hooks, not API coverage, and must not die on an
// unrelated fetch from a timer).
function installFakeApi(window) {
  const acct = {
    playerId: 1007, phone: '01712345678', name: 'Tanvir',
    photo: null, avatar: 0, coins: 500, matches: 0, wins: 0,
    coinsWon: 0, level: 12,
  };
  window.__acct = acct;
  const json = (status, obj) => ({
    status, ok: status >= 200 && status < 300,
    json: async () => obj, text: async () => JSON.stringify(obj),
  });
  const profileOf = () => ({
    playerId: acct.playerId, phone: acct.phone, name: acct.name,
    photo: acct.photo, avatar: acct.avatar, coins: acct.coins,
    matches: acct.matches, wins: acct.wins, coinsWon: acct.coinsWon,
    level: acct.level, isAdmin: false, banned: false,
  });
  window.fetch = async (url, init) => {
    const u = String(url);
    const body = init && init.body ? JSON.parse(init.body) : {};
    if (u === '/api/auth/me') return json(200, profileOf());
    if (u === '/api/auth/login') return json(200, { token: 'tok-abc', profile: profileOf() });
    if (u === '/api/settings') return json(200, { announcement: '', maintenance: false, aboutText: '' });
    if (u === '/api/app-version') {
      // Pinned to the release under test (5.26.13 / sheru-house-1 /
      // v56): this fixture answers boot fetches with the CURRENT
      // build, so checkForUpdates() sees "current" and queues no
      // silent update. No check here asserts old-server behaviour
      // (contrast test/client-v3.js NEW_WEB, which deliberately
      // serves a NEWER build to test silent-update detection) —
      // the previous release's values were arbitrary fixture data,
      // not a load-bearing old-server response. Keep this pinned
      // to the release on every bump, or the deploy-readiness
      // stamps grep flags it.
      return json(200, {
        latestVersionCode: 4, versionName: '4.0', apkUrl: '/UnoAdda.apk',
        changelog: [], minVersionCode: 4, apkSha256: 'x',
        web: { appVersion: '5.26.13', clientBuild: 'sheru-house-1', swCache: 'uno-adda-v56', forceReload: false },
      });
    }
    if (u === '/api/levels') {
      // Bulk level lookup: echo the requested ids with fixed levels.
      const levels = {};
      for (const id of (body.playerIds || [])) levels[String(id)] = 5 + (Number(id) % 20);
      return json(200, { levels });
    }
    if (u === '/api/leaderboard') return json(200, { entries: [] });
    if (u === '/api/turn-credentials') return json(200, { iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] });
    if (u === '/api/notifications/unread-count') return json(200, { count: 0 });
    if (u === '/api/notifications') return json(200, { notifications: [] });
    if (u === '/api/push/vapid-public-key') return json(200, { publicKey: 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
    return json(200, {});
  };
}

// ------------------------------------------------------------ page harness
// Same shape as test/client-v3.js makePage(): real index.html in
// jsdom, fake WebSocket + RTC + speech, localStorage stub, then eval
// level-frames.js + app.js in that order (the order
// index.html loads them — shop-apply BEFORE app.js).
function makePage() {
  const store = new Map([['uno-adda-session', 'tok-abc']]);
  const dom = new JSDOM(html, {
    url: 'http://localhost/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      Object.defineProperty(window, 'localStorage', {
        value: {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => store.set(k, String(v)),
          removeItem: (k) => store.delete(k),
          clear: () => store.clear(),
        },
      });
      class FakeWebSocket {
        constructor() {
          this.readyState = 1; this.sent = [];
          (window.__sockets = window.__sockets || []).push(this);
          setTimeout(() => this.onopen && this.onopen(), 0);
        }
        send(data) { this.sent.push(JSON.parse(data)); }
        deliver(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
        close() { this.readyState = 3; }
      }
      FakeWebSocket.OPEN = 1;
      window.WebSocket = FakeWebSocket;
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      window.__rtcPeers = [];
      window.RTCSessionDescription = class { constructor(d) { Object.assign(this, d); } };
      window.RTCIceCandidate = class { constructor(c) { this.candidate = c; Object.assign(this, c || {}); } };
      window.RTCPeerConnection = class {
        constructor(config) {
          this.config = config; this.localDescription = null;
          this.remoteDescription = null; this.signalingState = 'stable';
          this.connectionState = 'new'; this.addedIce = []; this.tracks = [];
          window.__rtcPeers.push(this);
        }
        addTrack(t) { this.tracks.push(t); queueMicrotask(() => { if (this.onnegotiationneeded) this.onnegotiationneeded(); }); }
        async createOffer() { return { type: 'offer', sdp: 'fake-offer' }; }
        async createAnswer() { return { type: 'answer', sdp: 'fake-answer' }; }
        async setLocalDescription(d) { this.localDescription = d; this.signalingState = 'stable'; }
        async setRemoteDescription(d) { this.remoteDescription = d; this.signalingState = 'stable'; }
        async addIceCandidate(c) { this.addedIce.push(c); }
        close() { this.connectionState = 'closed'; }
      };
      const fakeStream = { getTracks: () => [{ kind: 'audio', stop() {}, enabled: true }], getAudioTracks: () => [{ kind: 'audio', stop() {}, enabled: true }] };
      Object.defineProperty(window.navigator, 'mediaDevices', {
        value: { getUserMedia: async () => fakeStream }, configurable: true,
      });
      window.__utterances = [];
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      window.speechSynthesis = {
        speaking: false, getVoices: () => [{ lang: 'en-US', name: 'Fake' }],
        speak: (u) => { window.__utterances.push(u.text); }, cancel: () => {},
      };
      installFakeApi(window);
    },
  });
  dom.window.eval(levelFramesJs);
  if (shopApplyJs) dom.window.eval(shopApplyJs); // shop REMOVED: null now
  dom.window.eval(appJs);
  return dom;
}

// ------------------------------------------------------------ 6-seat state
// Snapshot order s1..s6; ME is s3, so the ring order (plan §1c: rotate
// so me is slot 0, clockwise) must be [s3,s4,s5,s6,s1,s2]. s2 holds the
// turn (opponent turn-ring); s5 is the UNO suspect (CATCH + countdown).
const C = (id, color, kind, value) => ({ id, color, kind, value: value || 0 });
function seat(id, name, isYou, playerId, over) {
  return Object.assign({
    id, name, isBot: false, ready: true, connected: true, inVoice: false,
    avatar: 0, photo: null, wins: 3, team: null, score: 120,
    cardCount: 7, isCurrent: false, isYou: !!isYou, playerId,
    level: 5 + (playerId % 20), equipped: {},
  }, over || {});
}
function makeState(over) {
  const seats = [
    seat('s1', 'Rafi', false, 201, { cardCount: 5, score: 90 }),
    seat('s2', 'Asif', false, 202, { cardCount: 6, score: 150, isCurrent: true }),
    seat('s3', 'Tanvir', true, 1007, { cardCount: 7, score: 120, level: 12, equipped: { frame: 'frame_gold', crown: 'limited_crown' } }),
    seat('s4', 'Rahul', false, 203, { cardCount: 3, score: 60 }),
    seat('s5', 'Polo', false, 204, { cardCount: 1, score: 200 }),
    seat('s6', 'Ruhan', false, 205, { cardCount: 9, score: 30 }),
  ];
  const game = {
    phase: 'playing', topCard: C('top1', 'red', 'number', 5), drawPileCount: 60,
    currentColor: 'red', isYourTurn: false, youMustPickColor: false,
    pendingDraw: 0, pendingKind: null, drewCardId: null,
    unoSuspect: 's5', direction: 1, finishOrder: [],
    unoWindow: { seatId: 's5', endsAt: Date.now() + 4000, ms: 5000 },
    yourHand: [C('h1', 'red', 'number', 3), C('h2', 'blue', 'number', 7)],
    legalCardIds: [], turnEndsAt: Date.now() + 30000, turnMs: 30000,
  };
  const st = {
    type: 'state',
    room: { code: 'HOOK99', mode: 'classic', rules: { stacking: true, allWild: false }, status: 'playing', hostSeatId: 's1', roundNo: 1, quick: false, bet: 0, maxSeats: 6 },
    you: { seatId: 's3', token: 'tok1' },
    seats, chat: [], events: [], game,
    lastRound: null, matchWinnerSeatId: null,
  };
  if (over) over(st);
  return st;
}
const RING_ORDER = ['s3', 's4', 's5', 's6', 's1', 's2']; // me first, clockwise
const COUNTS = { s1: 5, s2: 6, s3: 7, s4: 3, s5: 1, s6: 9 };

// ------------------------------------------------------------ layer A: static pins
console.log('--- A: hook queries pinned in source (must PASS on base too)');
check('A1 app.js: seatHostEl queries #my-seat then #opponents .opp[data-voice-mark]',
  appJs.includes("host = $('my-seat')") && appJs.includes('#opponents .opp[data-voice-mark="'));
check('A2 app.js: cardFx flare keys off seatHostEl (no direct seat query)',
  /function cardFx[\s\S]{0,900}seatHostEl\(seatId\)/.test(appJs));
check('A3 app.js: floatOverSeat keys off seatHostEl',
  /function floatOverSeat[\s\S]{0,300}seatHostEl\(seatId\)/.test(appJs));
check('A4 app.js: markOpp queries #opponents .opp + dataset.voiceMark',
  appJs.includes("document.querySelectorAll('#opponents .opp')") && appJs.includes('el.dataset.voiceMark === seatId'));
check('A5 app.js: captureRects maps #opponents .opp rects by dataset.voiceMark',
  appJs.includes("document.querySelectorAll('#opponents .opp')") && appJs.includes('r.opps[el.dataset.voiceMark]'));
check('A6 app.js: winner bounce targets #my-seat for me, #opponents .opp for others',
  appJs.includes("pod = $('my-seat')") && appJs.includes('el.dataset.voiceMark === winner.id'));
check('A7 app.js: startTimerBar drives every .turn-ring-fg (RING_C = 2*pi*23)',
  appJs.includes("document.querySelectorAll('.turn-ring-fg')") && appJs.includes('const RING_C = 2 * Math.PI * 23'));
check('A8 app.js: patchOppPods queries #opponents .opp; profile tap binds .opp[data-player-id]',
  appJs.includes("document.querySelectorAll('#opponents .opp')") && appJs.includes("document.querySelectorAll('.opp[data-player-id]')"));
check('A9 app.js: CATCH binds [data-catch]; UNO countdown paints [data-uno-count]',
  appJs.includes("document.querySelectorAll('[data-catch]')") && appJs.includes("document.querySelectorAll('[data-uno-count]')"));
check('A10 app.js: voice meter toggles .speaking on every [data-voice-mark="seatId"]',
  appJs.includes('[data-voice-mark="\' + seatId + \'"]'));
check('A11 index.html: #opponents, #my-seat, #my-avatar, #my-ring, #btn-sort, #timerfill, #direction-ring ids exist',
  ['id="opponents"', 'id="my-seat"', 'id="my-avatar"', 'id="my-ring"', 'id="btn-sort"', 'id="timerfill"', 'id="direction-ring"'].every((s) => html.includes(s)));
check('A12 style.css: .turn-ring-fg dasharray 144.5 + [data-voice-mark].speaking rule exist',
  css.includes('.turn-ring-fg') && css.includes('stroke-dasharray: 144.5') && css.includes('[data-voice-mark].speaking'));

// ------------------------------------------------------------ layer B: dynamic ring render
console.log('--- B: 6-seat ring render in jsdom (FAILS on the unmodified base — EXPECTED)');
{
  const dom = makePage();
  await sleep(400);
  const w = dom.window;
  const doc = w.document;
  const $ = (id) => doc.getElementById(id);
  const sock = w.__sockets[w.__sockets.length - 1];
  check('B0 harness: page booted with a live socket', !!sock && typeof sock.deliver === 'function');

  sock.deliver(makeState());
  await sleep(600);

  const ring = $('opponents');
  check('B1 #opponents exists and is INSIDE #table-scene (ring layer, plan §6 step 2)',
    !!ring && !!$('table-scene') && $('table-scene').contains(ring),
    ring ? 'parent=' + (ring.parentElement && ring.parentElement.id) : 'no #opponents');

  // Every ring seat, in DOM order, by data-voice-mark.
  const seatEls = ring ? [...ring.querySelectorAll('.opp')] : [];
  const marks = seatEls.map((el) => el.dataset.voiceMark);
  check('B2 six ring seats in rotated ring order [s3,s4,s5,s6,s1,s2] (me slot 0, plan §1c)',
    marks.join(',') === RING_ORDER.join(','), 'got=' + marks.join(','));
  check('B3 every ring seat carries data-voice-mark + human data-player-id',
    seatEls.length === 6 && seatEls.every((el) => !!el.dataset.voiceMark &&
      (el.dataset.voiceMark === 's3' ? el.dataset.playerId === '1007' : !!el.dataset.playerId)),
    marks.map((m, i) => m + ':' + (seatEls[i].dataset.playerId || '-')).join(','));
  check('B4 every ring seat has .opp-name text + a count badge .count-badge[data-count] = cardCount (plan §5.5)',
    seatEls.length === 6 && seatEls.every((el) => {
      const nm = (el.querySelector('.opp-name') || {}).textContent || '';
      const badge = el.querySelector('.count-badge');
      return nm.trim().length > 0 && badge && Number(badge.dataset.count) === COUNTS[el.dataset.voiceMark];
    }),
    seatEls.map((el) => {
      const b = el.querySelector('.count-badge');
      return el.dataset.voiceMark + ':' + (b ? b.dataset.count : 'NO-BADGE');
    }).join(','));
  check('B5 every ring seat has .av-wrap + an avatar (img.avatar-img or sprite .avatar) + level frame wrap',
    seatEls.length === 6 && seatEls.every((el) =>
      !!el.querySelector('.av-wrap') &&
      (!!el.querySelector('img.avatar-img') || !!el.querySelector('.avatar')) &&
      !!el.querySelector('.lvl-frame-wrap')),
    seatEls.map((el) => el.dataset.voiceMark + ':wrap=' + !!el.querySelector('.lvl-frame-wrap')).join(','));

  const mySeat = $('my-seat');
  check('B6 #my-seat is a ring seat: inside #opponents, class opp, data-voice-mark=s3',
    !!mySeat && !!ring && ring.contains(mySeat) && mySeat.classList.contains('opp') && mySeat.dataset.voiceMark === 's3',
    mySeat ? 'parent=' + (mySeat.parentElement && mySeat.parentElement.id) + ' class=' + mySeat.className : 'no #my-seat');
  check('B7 #my-seat contains #my-avatar + #my-ring (svg.turn-ring) + #my-info',
    !!mySeat && !!$('my-avatar') && mySeat.contains($('my-avatar')) &&
    !!$('my-ring') && mySeat.contains($('my-ring')) && $('my-ring').tagName.toLowerCase() === 'svg' &&
    !!$('my-info') && mySeat.contains($('my-info')));
  check('B8 #my-avatar.onclick (openProfile, bound once at load) survives the ring render',
    !!$('my-avatar') && typeof $('my-avatar').onclick === 'function',
    'onclick=' + String($('my-avatar') && $('my-avatar').onclick) +
    ' (null here = the handler died in the first paintLevelFrame outerHTML wrap; audit F5)');
  check('B9 #btn-sort moved OUT of #my-seat into #action-row (plan §6 step 7)',
    !!$('btn-sort') && !!$('action-row') && $('action-row').contains($('btn-sort')) &&
    !(mySeat && mySeat.contains($('btn-sort'))),
    $('btn-sort') ? 'parent=' + ($('btn-sort').parentElement && ($('btn-sort').parentElement.id || $('btn-sort').parentElement.className)) : 'no #btn-sort');

  // Timer ring: exactly one, on the current seat (s2); #my-ring hidden while it is not my turn.
  const rings = ring ? [...ring.querySelectorAll('svg.turn-ring')] : [];
  const ringSeats = rings.map((r) => (r.closest('.opp') || {}).dataset
    ? (r.closest('.opp') || {}).dataset.voiceMark : '?');
  check('B10 exactly one opponent turn-ring, on the current seat s2; #my-ring hidden (not my turn)',
    rings.length === 1 && ringSeats[0] === 's2' && !!$('my-ring') && $('my-ring').classList.contains('hidden'),
    'rings=' + rings.length + ' on=' + ringSeats.join(',') + ' my-ring-hidden=' + ($('my-ring') && $('my-ring').classList.contains('hidden')));
  check('B11 turn-ring SVG carries .turn-ring-fg (startTimerBar target)',
    rings.length === 1 && !!rings[0].querySelector('.turn-ring-fg'));

  const s5 = ring ? ring.querySelector('.opp[data-voice-mark="s5"]') : null;
  check('B12 UNO suspect seat s5 carries CATCH! button[data-catch="s5"] + [data-uno-count] chip',
    !!s5 && !!s5.querySelector('button.catch[data-catch="s5"]') && !!s5.querySelector('[data-uno-count]'),
    s5 ? s5.innerHTML.slice(0, 120) : 'no s5 seat');

  // My turn: #my-ring shows, the opponent ring goes away.
  sock.deliver(makeState((st) => {
    st.seats.find((s) => s.id === 's2').isCurrent = false;
    st.seats.find((s) => s.id === 's3').isCurrent = true;
    st.game.isYourTurn = true;
  }));
  await sleep(500);
  check('B13 my turn: #my-ring visible, no opponent turn-ring remains',
    !!$('my-ring') && !$('my-ring').classList.contains('hidden') &&
    [...($('opponents') ? $('opponents').querySelectorAll('.opp[data-voice-mark="s2"] svg.turn-ring') : [])].length === 0,
    'my-ring-hidden=' + ($('my-ring') && $('my-ring').classList.contains('hidden')));

  // Rebuild stability (audit F1/F2): a second deliver with changed
  // counts only must NOT duplicate #my-seat / #my-avatar / #my-ring
  // and must NOT change the seat count in #opponents.
  const before = $('opponents') ? $('opponents').querySelectorAll('.opp').length : -1;
  sock.deliver(makeState((st) => {
    st.seats.find((s) => s.id === 's2').cardCount = 4;
    st.seats.find((s) => s.id === 's2').score = 160;
    st.seats.find((s) => s.id === 's6').cardCount = 8;
    st.game.unoSuspect = null; st.game.unoWindow = null;
  }));
  await sleep(500);
  check('B14 rebuild stability: still 6 ring seats, exactly one #my-seat / #my-avatar / #my-ring after a re-deliver',
    ($('opponents') ? $('opponents').querySelectorAll('.opp').length : -1) === 6 &&
    doc.querySelectorAll('#my-seat').length === 1 &&
    doc.querySelectorAll('#my-avatar').length === 1 &&
    doc.querySelectorAll('#my-ring').length === 1,
    'opp=' + before + '->' + ($('opponents') ? $('opponents').querySelectorAll('.opp').length : -1) +
    ' my-seat=' + doc.querySelectorAll('#my-seat').length);

  // v5.26.8: the +4 challenge is removed — the client must never offer
  // it: #btn-challenge is gone from the DOM, or hidden forever.
  const chalBtn = $('btn-challenge');
  check('B15 v5.26.8 — +4 challenge button is gone or hidden (rule removed; never sends challenge)',
    !chalBtn || chalBtn.classList.contains('hidden'),
    chalBtn ? 'btn-challenge present and VISIBLE' : 'btn-challenge absent from the DOM');

  dom.window.close();
}

console.log(`\nhook-preservation: ${pass} passed, ${fail} failed` + (fail ? ' — ' + failures.join(' | ') : ''));
process.exit(fail ? 1 : 0);
