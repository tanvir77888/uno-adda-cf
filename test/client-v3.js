'use strict';
/*
 * Client-level tests for UNO Adda v4 (account system): the auth gate,
 * the server-side wallet (daily gift / rescue / quick-match stake) and
 * the leaderboard panel — driven through the REAL page in jsdom against
 * a fake WebSocket, with fetch() mocked to a fake account API that
 * implements the src/accounts.js contract. Run:
 *   node test/client-v3.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PUBLIC = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ------------------------------------------------------------ fake server
// A tiny fake of the account + leaderboard HTTP API. One fake account per
// page; gift/rescue rules mirror the real server's.
function installFakeApi(window, opts) {
  const acct = {
    playerId: 1007, phone: '01712345678', name: opts.name || 'Player',
    photo: null, avatar: 0, coins: opts.coins != null ? opts.coins : 500,
    matches: 0, wins: opts.wins || 0, coinsWon: 0,
  };
  const state = {
    acct,
    giftClaimed: !!opts.giftClaimed,
    rescueUsed: false,
    adjustCalls: 0,
    failAdjust: !!opts.failAdjust,
    statsCalls: 0,
    pushSub: null,
    appVersionCalls: 0,
  };
  window.__acct = acct;
  window.__fakeState = state;
  const json = (status, obj) => ({
    status, ok: status >= 200 && status < 300,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  });
  const profileOf = () => ({
    playerId: acct.playerId, phone: acct.phone, name: acct.name,
    photo: acct.photo, avatar: acct.avatar, coins: acct.coins,
    matches: acct.matches, wins: acct.wins, coinsWon: acct.coinsWon,
    isAdmin: !!opts.isAdmin, banned: false,
  });
  window.fetch = async (url, init) => {
    const u = String(url);
    const body = init && init.body ? JSON.parse(init.body) : {};
    const auth = !!(init && init.headers && init.headers.Authorization === 'Bearer tok-abc');
    if (u === '/api/auth/me') return auth ? json(200, profileOf()) : json(401, { error: 'Not logged in' });
    if (u === '/api/auth/login') {
      if (body.password === 'wrongpass') return json(401, { error: 'Wrong phone number or password' });
      return json(200, { token: 'tok-abc', profile: profileOf() });
    }
    if (u === '/api/auth/signup') return json(200, { token: 'tok-abc', profile: profileOf() });
    if (u === '/api/auth/logout') return json(200, { ok: true });
    if (u === '/api/auth/name') { acct.name = body.name; return json(200, { ok: true, profile: profileOf() }); }
    if (u === '/api/auth/photo') { acct.photo = body.photo; return json(200, { ok: true, profile: profileOf() }); }
    if (u === '/api/wallet/gift') {
      if (state.giftClaimed) return json(409, { error: 'already' });
      state.giftClaimed = true; acct.coins += 200;
      return json(200, { coins: acct.coins });
    }
    if (u === '/api/wallet/rescue') {
      if (acct.coins < 20 && state.giftClaimed && !state.rescueUsed) {
        state.rescueUsed = true; acct.coins += 100;
        return json(200, { coins: acct.coins });
      }
      return json(409, { error: 'not-eligible' });
    }
    if (u === '/api/wallet/adjust') {
      state.adjustCalls++;
      if (state.failAdjust) return json(400, { error: 'Insufficient coins' });
      const amt = Math.max(-2000000000, Math.min(2000000000, Math.round(Number(body.amount) || 0)));
      if (amt < 0 && acct.coins + amt < 0) return json(400, { error: 'Not enough coins' });
      acct.coins += amt;
      return json(200, { coins: acct.coins });
    }
    if (u === '/api/stats/match') {
      state.statsCalls++;
      acct.matches++; if (body.won) acct.wins++;
      acct.coinsWon += Math.max(0, Math.min(2000000000, Number(body.coinsWon) || 0));
      return json(200, { matches: acct.matches, wins: acct.wins, coinsWon: acct.coinsWon });
    }
    if (u === '/api/settings') return json(200, { announcement: '', maintenance: false, aboutText: opts.aboutText || '' });
    if (u === '/api/notifications/unread-count') return json(200, { count: opts.notifCount || 0 });
    if (u === '/api/notifications') return json(200, { notifications: [] });
    if (u === '/api/notifications/read') return json(200, { ok: true });
    if (u === '/api/push/vapid-public-key') return json(200, { publicKey: 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
    if (u === '/api/push/subscribe') { state.pushSub = body.subscription || body; return json(200, { ok: true }); }
    if (u === '/api/app-version') {
      state.appVersionCalls++;
      // Silent update (v5.26.3): the fake serves the full shape —
      // wrapper fields + the web block the client compares its
      // running build against. opts.webBuild overrides the web block
      // for a page; state.webBuild (mutable from the test) overrides
      // it mid-test, so a newer build can "ship" while a match runs.
      const web = state.webBuild || opts.webBuild || {
        appVersion: '5.26.13', clientBuild: 'sheru-house-1', swCache: 'uno-adda-v56', forceReload: false,
      };
      return json(200, {
        latestVersionCode: 4,
        versionName: '4.0',
        apkUrl: '/UnoAdda.apk',
        changelog: [
          'অ্যাপ খোলার সময় বন্ধ হয়ে যাওয়ার সমস্যা ঠিক করা হয়েছে',
          'ব্যাক বাটন ঠিক করা হয়েছে — এখন ব্যাক চাপলে অ্যাপ থেকে বেরিয়ে যাবে না, আগের পেজে ফিরে যাবে',
          'এখন থেকে অ্যাপের ভেতর থেকেই এক চাপে আপডেট করা যাবে',
          'মাইক্রোফোন ও নোটিফিকেশনের অনুমতি আরও নির্ভরযোগ্যভাবে কাজ করবে',
        ],
        minVersionCode: 4,
        apkSha256: 'e36234a10e29dfb003315912a8bd0c4b5e6efa9c847e9186fcc72036343d8d74',
        web,
      });
    }
    if (u === '/api/turn-credentials') return json(200, { iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] });
    if (u === '/api/leaderboard' && init && init.method === 'POST') return json(200, { ok: true });
    if (u === '/api/leaderboard') {
      if (window.__boardFail) throw new Error('offline');
      return json(200, { entries: window.__boardEntries || [] });
    }
    throw new Error('unexpected fetch: ' + u);
  };
}

// ------------------------------------------------------------ page harness
function makePage(opts = {}) {
  const store = new Map(Object.entries(opts.storage || {}));
  if (opts.token) store.set('uno-adda-session', 'tok-abc');
  // opts.metaBuild: serve a page whose <meta name="uno-build"> says a
  // different build than the script (stale-client race). opts.quietJsdom:
  // swallow jsdom's "Not implemented: navigation" noise — the handshake
  // / silent update call location.reload(), which jsdom cannot do.
  const pageHtml = opts.metaBuild
    ? html.replace('content="sheru-house-1"', 'content="' + opts.metaBuild + '"')
    : html;
  const jsdomOpts = {
    url: 'http://localhost/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      // ---- UA override (app-update tests): jsdom 31 ignores the
      // userAgent constructor option, so pin navigator.userAgent.
      if (opts.userAgent) {
        Object.defineProperty(window.navigator, 'userAgent', {
          value: opts.userAgent, configurable: true,
        });
      }
      // ---- Android wrapper bridge (app-update tests): v2+ shells
      // expose window.UnoApp; updateApp calls are recorded.
      if (opts.unoApp) {
        window.__unoAppUpdateCalls = [];
        window.UnoApp = {
          isApp: () => true,
          getVersionCode: () => opts.unoApp.versionCode,
          updateApp: (url) => { window.__unoAppUpdateCalls.push(url); },
        };
      }
      Object.defineProperty(window, 'localStorage', {
        value: {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => store.set(k, String(v)),
          removeItem: (k) => store.delete(k),
          clear: () => store.clear(),
        },
      });
      // ---- sessionStorage seed (silent-update post-reload toast).
      if (opts.sessionStorage) {
        for (const [k, v] of Object.entries(opts.sessionStorage)) {
          try { window.sessionStorage.setItem(k, v); } catch { /* ignore */ }
        }
      }
      // ---- fake service worker (silent-update SW path): a controllable
      // registration — update() calls are counted, updatefound /
      // controllerchange can be fired by the test, and a waiting
      // worker records SKIP_WAITING posts.
      if (opts.fakeSW) {
        const swListeners = {};
        const regListeners = {};
        const worker = {
          state: 'installing', posted: [], _ls: {},
          postMessage(msg) { this.posted.push(msg); },
          addEventListener(t, fn) { this._ls[t] = fn; },
        };
        const reg = {
          installing: null, waiting: null, updateCalls: 0,
          update() { this.updateCalls++; return Promise.resolve(); },
          addEventListener(t, fn) { regListeners[t] = fn; },
        };
        Object.defineProperty(window.navigator, 'serviceWorker', {
          value: {
            register: async () => reg,
            controller: null,
            getRegistration: async () => reg,
            addEventListener(t, fn) { swListeners[t] = fn; },
          },
          configurable: true,
        });
        window.__swFake = { reg, worker, swListeners, regListeners };
      }
      class FakeWebSocket {
        constructor() {
          this.readyState = 1;
          this.sent = [];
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
      // ---- WebRTC fakes: enough of the surface for the voice code —
      // offers fire via onnegotiationneeded when a track is added,
      // exactly like the real thing.
      window.__rtcPeers = [];
      window.RTCSessionDescription = class { constructor(d) { Object.assign(this, d); } };
      window.RTCIceCandidate = class { constructor(c) { this.candidate = c; Object.assign(this, c || {}); } };
      window.RTCPeerConnection = class {
        constructor(config) {
          this.config = config;
          this.localDescription = null;
          this.remoteDescription = null;
          this.signalingState = 'stable';
          this.connectionState = 'new';
          this.addedIce = [];
          this.tracks = [];
          window.__rtcPeers.push(this);
        }
        addTrack(track) {
          this.tracks.push(track);
          queueMicrotask(() => { if (this.onnegotiationneeded) this.onnegotiationneeded(); });
        }
        async createOffer() { return { type: 'offer', sdp: 'fake-offer' }; }
        async createAnswer() { return { type: 'answer', sdp: 'fake-answer' }; }
        async setLocalDescription(d) {
          if (d && d.type === 'rollback') { this.signalingState = 'stable'; return; }
          this.localDescription = d;
          this.signalingState = d && d.type === 'offer' ? 'have-local-offer' : 'stable';
        }
        async setRemoteDescription(d) {
          this.remoteDescription = d;
          this.signalingState = d && d.type === 'offer' ? 'have-remote-offer' : 'stable';
        }
        async addIceCandidate(c) { this.addedIce.push(c); }
        close() { this.connectionState = 'closed'; }
      };
      const fakeStream = { getTracks: () => [{ kind: 'audio', stop() {}, enabled: true }], getAudioTracks: () => [{ kind: 'audio', stop() {}, enabled: true }] };
      Object.defineProperty(window.navigator, 'mediaDevices', {
        value: { getUserMedia: async () => fakeStream }, configurable: true,
      });
      // ---- speech synthesis mock (announcements)
      window.__utterances = [];
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      window.speechSynthesis = {
        speaking: false,
        getVoices: () => [{ lang: 'en-US', name: 'Fake' }],
        speak: (u) => { window.__utterances.push(u.text); },
        cancel: () => {},
      };
      // ---- push environment (Addition 10), only when asked
      if (opts.push) {
        const perm = opts.push;
        window.__permAsked = 0;
        window.Notification = Object.assign(function Notification() {}, {
          permission: perm.permission,
          requestPermission: async () => {
            window.__permAsked++;
            window.Notification.permission = perm.result;
            return perm.result;
          },
        });
        window.PushManager = class {};
        const fakeSub = {
          endpoint: 'https://push.test/abc',
          toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'BPx', auth: 'auth1' } }; },
        };
        const fakeReg = {
          pushManager: {
            getSubscription: async () => null,
            subscribe: async () => fakeSub,
          },
        };
        Object.defineProperty(window.navigator, 'serviceWorker', {
          value: { register: async () => fakeReg, ready: Promise.resolve(fakeReg) },
          configurable: true,
        });
      }
      installFakeApi(window, opts);
    },
  };
  if (opts.quietJsdom) jsdomOpts.virtualConsole = new VirtualConsole();
  const dom = new JSDOM(pageHtml, jsdomOpts);
  dom.window.eval(fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8'));
  return dom;
}
const $ = (dom, id) => dom.window.document.getElementById(id);
const balanceOf = (dom) => dom.window.document.querySelector('.coin-balance');
const shown = (el) => el && !el.classList.contains('hidden');

async function main() {
  // ------------------------------------------------ auth gate: no token
  {
    const dom = makePage({});
    check('gate: no token shows the auth screen', shown($(dom, 'view-auth')) && !shown($(dom, 'view-home')));
    check('gate: login tab is the default', shown($(dom, 'auth-panel-login')) && !shown($(dom, 'auth-panel-signup')));
    $(dom, 'auth-login-phone').value = '01712345678';
    $(dom, 'auth-login-pass').value = 'secret1';
    $(dom, 'btn-login').click();
    await sleep(150);
    check('gate: UI login enters the lobby', !shown($(dom, 'view-auth')) && shown($(dom, 'view-home')));
    check('gate: balance paints from the account', balanceOf(dom).textContent === '500',
      'balance=' + balanceOf(dom).textContent);
    check('gate: profile chip shows name + ID',
      $(dom, 'profile-chip-name').textContent === 'Player' && $(dom, 'profile-chip-id').textContent === 'ID: 1007',
      $(dom, 'profile-chip-name').textContent + ' / ' + $(dom, 'profile-chip-id').textContent);
    dom.window.close();
  }

  // ------------------------------------------------ auth gate: bad password
  {
    const dom = makePage({});
    $(dom, 'auth-login-phone').value = '01712345678';
    $(dom, 'auth-login-pass').value = 'wrongpass';
    $(dom, 'btn-login').click();
    await sleep(150);
    check('gate: wrong password shows the server error', /Wrong phone number or password/.test($(dom, 'auth-error').textContent),
      $(dom, 'auth-error').textContent);
    check('gate: wrong password stays on the auth screen', shown($(dom, 'view-auth')));
    dom.window.close();
  }

  // ------------------------------------------------ gift via the API (200 then idempotent)
  {
    const dom = makePage({ token: true });
    await sleep(150);
    check('gift: seeded session enters the lobby directly', shown($(dom, 'view-home')) && !shown($(dom, 'view-auth')));
    check('gift: balance starts at the account value 500', balanceOf(dom).textContent === '500');
    $(dom, 'btn-gift').click();
    await sleep(150);
    check('gift: click grants +200 via the API', balanceOf(dom).textContent === '700',
      'balance=' + balanceOf(dom).textContent);
    check('gift: button disables after claiming', $(dom, 'btn-gift').disabled === true);
    $(dom, 'btn-gift').click();
    await sleep(150);
    check('gift: second click changes nothing', balanceOf(dom).textContent === '700');
    dom.window.close();
  }

  // ------------------------------------------------ stake blocked: insufficient (no adjust call)
  {
    const dom = makePage({ token: true, coins: 30 });
    await sleep(150);
    dom.window.document.querySelector('.tile[data-tile="quick"]').click();
    dom.window.document.querySelector('.tier[data-tier="stake-1000000"]').click();
    $(dom, 'btn-quick-find').click();
    await sleep(100);
    check('stake: Find Match first opens the player-count page', shown($(dom, 'view-count')) && !shown($(dom, 'mm-modal')));
    $(dom, 'btn-count-find').click();
    await sleep(200);
    check('stake: insufficient balance never opens matchmaking', !shown($(dom, 'mm-modal')));
    check('stake: insufficient balance shows the block message', /Not enough coins/.test($(dom, 'home-error').textContent),
      $(dom, 'home-error').textContent);
    check('stake: no adjust call was made', dom.window.__fakeState.adjustCalls === 0,
      'adjustCalls=' + dom.window.__fakeState.adjustCalls);
    check('stake: balance untouched', balanceOf(dom).textContent === '30');
    dom.window.close();
  }

  // ------------------------------------------------ no stake while queueing (live redesign)
  {
    const dom = makePage({ token: true, coins: 50000 });
    await sleep(150);
    dom.window.document.querySelector('.tile[data-tile="quick"]').click();
    dom.window.document.querySelector('.tier[data-tier="stake-50000"]').click();
    $(dom, 'btn-quick-find').click();
    await sleep(100);
    check('stake: count page offers 2-12 with 4 preselected',
      dom.window.document.querySelectorAll('.count-opt').length === 11 &&
      dom.window.document.querySelector('.count-opt[data-count="4"]').classList.contains('selected'));
    $(dom, 'btn-count-find').click();
    await sleep(250);
    check('stake: Find Match opens the searching screen', shown($(dom, 'mm-modal')));
    check('stake: NO wallet adjust happens while queueing', dom.window.__fakeState.adjustCalls === 0,
      'adjustCalls=' + dom.window.__fakeState.adjustCalls);
    check('stake: balance unchanged while searching', balanceOf(dom).textContent === '50k');
    const mmSock = dom.window.__sockets[dom.window.__sockets.length - 1];
    const fm = mmSock.sent.find(m => m.type === 'find_match');
    check('stake: find_match sent for pool quick:50000', !!fm && fm.pool === 'quick:50000', JSON.stringify(mmSock.sent));
    check('stake: find_match carries the chosen maxSize (default 4)', !!fm && fm.maxSize === 4, JSON.stringify(fm));
    dom.window.close();
  }

  // ------------------------------------------------ rescue path: 0 coins + gift claimed -> refill lands,
  // but the refill (100) is below the minimum stake tier (50000, stake
  // spec 2026-11-24), so Find Match must block with the message —
  // the player needs the Daily Gift / more coins first.
  {
    const dom = makePage({ token: true, coins: 0, giftClaimed: true });
    await sleep(150);
    dom.window.document.querySelector('.tile[data-tile="quick"]').click();
    $(dom, 'btn-quick-find').click(); // smallest tier is pre-selected
    await sleep(100);
    $(dom, 'btn-count-find').click();
    await sleep(300);
    check('rescue: broke player gets the refill credited', balanceOf(dom).textContent === '100',
      'balance=' + balanceOf(dom).textContent);
    check('rescue: refill alone cannot cover the 50000 minimum stake — matchmaking stays closed',
      !shown($(dom, 'mm-modal')));
    check('rescue: the block message shows', /Not enough coins/.test($(dom, 'home-error').textContent),
      $(dom, 'home-error').textContent);
    dom.window.close();
  }

  // ------------------------------------------------ leaderboard rows
  {
    const dom = makePage({ token: true });
    await sleep(150);
    dom.window.__boardEntries = [
      { name: 'Zed', avatar: 1, wins: 9, coinsWon: 900 },
      { name: 'Player', avatar: 2, wins: 3, coinsWon: 300 },
    ];
    $(dom, 'btn-board').click();
    await sleep(200);
    const rows = $(dom, 'board-rows').children;
    check('board: two rows render', rows.length === 2, 'rows=' + rows.length);
    check('board: gold medal on the first row', rows[0] && rows[0].textContent.includes('🥇'));
    check('board: my row is highlighted', rows[1] && rows[1].classList.contains('mine'));
    dom.window.close();
  }

  // ------------------------------------------------ leaderboard offline
  {
    const dom = makePage({ token: true });
    await sleep(150);
    dom.window.__boardFail = true;
    $(dom, 'btn-board').click();
    await sleep(200);
    check('board: offline shows a friendly message', /unavailable/i.test($(dom, 'board-rows').textContent),
      $(dom, 'board-rows').textContent.trim());
    dom.window.close();
  }

  // ------------------------------------------------ profile screen
  {
    const dom = makePage({ token: true });
    await sleep(150);
    $(dom, 'profile-chip').click();
    check('profile: chip opens the profile screen', shown($(dom, 'profile-modal')));
    check('profile: shows the Player ID', $(dom, 'profile-id').textContent === 'ID: 1007',
      $(dom, 'profile-id').textContent);
    check('profile: shows the phone', $(dom, 'profile-phone').textContent === '01712345678');
    dom.window.document.querySelector('.pick-av[data-av="2"]').click();
    const prof = JSON.parse(dom.window.localStorage.getItem('uno-adda-profile'));
    check('profile: character pick saves', prof.avatar === 2, 'avatar=' + prof.avatar);
    check('profile: home chip avatar follows', $(dom, 'name-avatar').className.includes('av2'),
      $(dom, 'name-avatar').className);
    dom.window.close();
  }

  // ------------------------------------------------ round intro: shuffle → deal → play
  {
    const dom = makePage({ token: true });
    await sleep(150);
    const w = dom.window;
    w.UNO_INTRO_TIMING = { shuffleMs: 60, flightMs: 20 }; // shrink the staging for the test
    w.Element.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, width: 60, height: 84, right: 160, bottom: 184, x: 100, y: 100 });
    const sock = w.__sockets[w.__sockets.length - 1];
    const C = (id, color, kind, value) => ({ id, color, kind, value });
    const seat = (id, isYou, cardCount) => ({
      id, name: 'P-' + id, isBot: false, ready: true, connected: true, inVoice: false,
      avatar: 0, photo: null, team: null, score: 0, cardCount, isCurrent: id === 's1', isYou: !!isYou,
    });
    const rules = { stacking: true, allWild: false, timerSec: 30 };
    const base = {
      type: 'state',
      room: { code: 'TEST12', mode: 'classic', rules, status: 'waiting', hostSeatId: 's1', roundNo: 0, quick: false, bet: 0, maxSeats: 4 },
      you: { seatId: 's1', token: 'tok1' },
      seats: [seat('s1', true, 0), seat('s2', false, 0), seat('s3', false, 0), seat('s4', false, 0)],
      chat: [], events: [], game: null, lastRound: null, matchWinnerSeatId: null,
    };
    sock.deliver(base); // lobby snapshot first (the previous state is "not playing")
    await sleep(60);
    const hand = [C('h1', 'red', 'number', 3), C('h2', 'green', 'number', 4), C('h3', 'blue', 'number', 6), C('h4', 'yellow', 'number', 8), C('h5', 'red', 'number', 9), C('h6', 'green', 'number', 1), C('h7', 'blue', 'number', 2)];
    const playing = JSON.parse(JSON.stringify(base));
    playing.room.status = 'playing';
    playing.room.roundNo = 1;
    playing.seats = [seat('s1', true, 7), seat('s2', false, 7), seat('s3', false, 7), seat('s4', false, 7)];
    playing.game = {
      phase: 'playing', topCard: C('c1', 'red', 'number', 5), drawPileCount: 79, currentColor: 'red',
      isYourTurn: true, youMustPickColor: false, pendingDraw: 0, pendingKind: null,
      drewCardId: null, unoSuspect: null, direction: 1,
      yourHand: hand, legalCardIds: ['h1'],
    };
    sock.deliver(playing); // the round-start snapshot

    await sleep(25);
    check('intro: shuffle phase is shown at round start', !!w.__intro && w.__intro.phase === 'shuffle',
      'phase=' + (w.__intro && w.__intro.phase));
    check('intro: shuffle element is on the table', !!dom.window.document.querySelector('.shuffle-fx'));
    check('intro: table is marked intro-on (input staging)', $(dom, 'view-game').classList.contains('intro-on'));
    const firstCard = dom.window.document.querySelector('#my-hand .card');
    if (firstCard) firstCard.click();
    check('intro: card taps are blocked during the intro', !sock.sent.some(m => m.type === 'play_card'),
      'sent=' + JSON.stringify(sock.sent.map(m => m.type)));

    // v5.26.10 visual-wow #1 replaced the intro deal flights: the old
    // dealFly created `fly-wrap deal-fx` clones; vwDealFly creates
    // `.vw-deal-fly` clones instead (same mechanism — one clone per
    // card, deck -> seat, removed when it lands; the old class is
    // dead — 0x in app.js). Track the peak live count over the deal
    // phase, then prove no clone leaks after the intro completes.
    let sawDeal = false;
    let sawFlights = 0;
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      if (w.__intro && w.__intro.phase === 'deal') sawDeal = true;
      sawFlights = Math.max(sawFlights, dom.window.document.querySelectorAll('.vw-deal-fly').length);
      if (w.__intro && w.__intro.phase === 'done') break;
      await sleep(15);
    }
    check('intro: deal phase follows the shuffle', sawDeal);
    check('intro: deal flights are created (one per card)', sawFlights > 0, 'max .vw-deal-fly seen=' + sawFlights);
    check('intro: sequence completes into the play state', !!w.__intro && w.__intro.phase === 'done' && !$(dom, 'view-game').classList.contains('intro-on'),
      'phase=' + (w.__intro && w.__intro.phase));
    await sleep(500);
    check('intro: deal flight clones are removed after landing (no leak)',
      dom.window.document.querySelectorAll('.vw-deal-fly').length === 0,
      'left=' + dom.window.document.querySelectorAll('.vw-deal-fly').length);
    check('intro: all my cards are face-up after the deal', dom.window.document.querySelectorAll('#my-hand .card.intro-hidden').length === 0);
    check('intro: the flipped card is revealed after the deal', $(dom, 'discard-pile').style.visibility !== 'hidden');
    const playable = dom.window.document.querySelector('#my-hand .card.playable');
    if (playable) playable.click();
    await sleep(60);
    check('intro: input works again once play begins', sock.sent.some(m => m.type === 'play_card'),
      'sent=' + JSON.stringify(sock.sent.map(m => m.type)));
    dom.window.close();
  }

  // ------------------------------------------------ mode navigation (Addition 11)
  {
    const dom = makePage({ token: true, coins: 100000 }); // enough for the 50k tier below
    await sleep(150);
    const w = dom.window;
    check('nav: the lobby itself contains no tier list / stake panel',
      !$(dom, 'view-home').querySelector('#tier-list') && !$(dom, 'view-home').querySelector('.tile-panel'));
    check('nav: lobby starts on the tiles', shown($(dom, 'view-home')) && !shown($(dom, 'view-quick')));
    w.document.querySelector('.tile[data-tile="quick"]').click();
    check('nav: Quick tile opens the Quick screen', shown($(dom, 'view-quick')) && !shown($(dom, 'view-home')));
    check('nav: Quick screen has 7 tier cards (default tiers incl. 100M)', w.document.querySelectorAll('#view-quick .tier').length === 7);
    w.document.querySelector('#view-quick .tier[data-tier="stake-50000"]').click();
    check('nav: tapping a tier selects it (no matchmaking yet)',
      w.document.querySelector('#view-quick .tier[data-tier="stake-50000"]').classList.contains('selected') && !shown($(dom, 'mm-modal')));
    $(dom, 'btn-quick-find').click();
    await sleep(100);
    check('nav: Find Match opens the player-count page next', shown($(dom, 'view-count')) && !shown($(dom, 'mm-modal')));
    w.document.querySelector('.count-opt[data-count="6"]').click();
    $(dom, 'btn-count-find').click();
    await sleep(200);
    const mmSock = w.__sockets[w.__sockets.length - 1];
    const fm = mmSock.sent.find(m => m.type === 'find_match');
    check('nav: Find Match queues pool quick:50000 for the 50k tier', !!fm && fm.pool === 'quick:50000',
      JSON.stringify(mmSock.sent));
    check('nav: find_match carries the picked count (6)', !!fm && fm.maxSize === 6, JSON.stringify(fm));
    $(dom, 'btn-mm-cancel').click();
    await sleep(100);
    check('nav: cancelling the search returns to the Quick screen, not the lobby',
      shown($(dom, 'view-quick')) && !shown($(dom, 'view-home')) && !shown($(dom, 'mm-modal')));
    w.document.querySelector('#view-quick [data-back]').click();
    check('nav: back button returns to the lobby', shown($(dom, 'view-home')) && !shown($(dom, 'view-quick')));
    // Bots screen Play path
    w.document.querySelector('.tile[data-tile="bots"]').click();
    check('nav: Bots tile opens the Bots screen', shown($(dom, 'view-bots')));
    w.document.querySelector('#bots-pick-row .seg-card[data-bots="3"]').click();
    $(dom, 'btn-bots').click();
    await sleep(150);
    const roomSock = w.__sockets[0];
    const cbg = roomSock.sent.find(m => m.type === 'create_bot_game');
    check('nav: Bots Play sends create_bot_game with the picked count', !!cbg && cbg.botCount === 3,
      JSON.stringify(roomSock.sent.map(m => m.type)));
    dom.window.close();
  }

  // ------------------------------------------------ voice: late joiner + ICE queue (Addition C)
  {
    const dom = makePage({ token: true });
    await sleep(150);
    const w = dom.window;
    w.Element.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, width: 60, height: 84, right: 160, bottom: 184, x: 100, y: 100 });
    const sock = w.__sockets[w.__sockets.length - 1];
    const seat = (id, isYou) => ({
      id, name: 'P-' + id, isBot: false, ready: true, connected: true, inVoice: false,
      avatar: 0, photo: null, wins: 0, team: null, score: 0, cardCount: 0, isCurrent: false, isYou: !!isYou,
    });
    sock.deliver({
      type: 'state',
      room: { code: 'VOICE1', mode: 'classic', rules: { stacking: true, allWild: false }, status: 'waiting', hostSeatId: 's1', roundNo: 0, quick: false, bet: 0, maxSeats: 4 },
      you: { seatId: 's1', token: 'tok1' },
      seats: [seat('s1', true), seat('s2', false)],
      chat: [], events: [], game: null, lastRound: null, matchWinnerSeatId: null,
    });
    await sleep(60);
    w.document.querySelector('.voice-join').click();
    await sleep(300);
    check('voice: Join Voice sends voice_join', sock.sent.some(m => m.type === 'voice_join'),
      JSON.stringify(sock.sent.map(m => m.type)));
    sock.deliver({ type: 'voice_roster', peers: ['s2'] });
    await sleep(200);
    check('voice: late joiner creates a peer connection for the existing member', w.__rtcPeers.length === 1,
      'peers=' + w.__rtcPeers.length);
    check('voice: the joiner offers to the existing member',
      sock.sent.some(m => m.type === 'voice_signal' && m.toSeatId === 's2' && m.data && m.data.kind === 'offer'),
      JSON.stringify(sock.sent.filter(m => m.type === 'voice_signal')));
    check('voice: a remote <audio> element exists from the gesture path',
      !!w.document.querySelector('#voice-audios audio'));
    const pc = w.__rtcPeers[0];
    sock.deliver({ type: 'voice_signal', fromSeatId: 's2', data: { kind: 'ice', candidate: { candidate: 'candidate:early', sdpMid: '0' } } });
    await sleep(100);
    check('voice: ICE arriving before the remote description is queued, not dropped', pc.addedIce.length === 0,
      'addedIce=' + pc.addedIce.length);
    sock.deliver({ type: 'voice_signal', fromSeatId: 's2', data: { kind: 'answer', sdp: { type: 'answer', sdp: 'fake' } } });
    await sleep(150);
    check('voice: queued ICE flushes after the answer lands', pc.addedIce.length === 1,
      'addedIce=' + pc.addedIce.length);
    dom.window.close();
  }

  // ------------------------------------------------ announcements + draw hint + invalid tap (Additions 4/7)
  {
    const dom = makePage({ token: true });
    await sleep(150);
    const w = dom.window;
    w.Element.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, width: 60, height: 84, right: 160, bottom: 184, x: 100, y: 100 });
    w.document.dispatchEvent(new w.Event('pointerdown')); // first gesture unlocks speech
    const sock = w.__sockets[w.__sockets.length - 1];
    const C = (id, color, kind, value) => ({ id, color, kind, value: value || 0 });
    const seat = (id, name, isYou, cardCount) => ({
      id, name, isBot: false, ready: true, connected: true, inVoice: false,
      avatar: 0, photo: null, wins: 0, team: null, score: 0, cardCount, isCurrent: id === 's2', isYou: !!isYou,
    });
    let topSeq = 0;
    const playingState = (game, events) => ({
      type: 'state',
      room: { code: 'ANN123', mode: 'classic', rules: { stacking: true, allWild: false }, status: 'playing', hostSeatId: 's1', roundNo: 1, quick: false, bet: 0, maxSeats: 4 },
      you: { seatId: 's1', token: 'tok1' },
      seats: [seat('s1', 'Tanvir', true, game.yourHand.length), seat('s2', 'Rafi', false, 5)],
      chat: [], events: events || [], game, lastRound: null, matchWinnerSeatId: null,
    });
    const baseGame = (over) => Object.assign({
      phase: 'playing', topCard: C('top' + (++topSeq), 'red', 'number', 5), drawPileCount: 60, currentColor: 'red',
      isYourTurn: false, youMustPickColor: false, pendingDraw: 0, pendingKind: null,
      drewCardId: null, unoSuspect: null, direction: 1,
      yourHand: [C('h1', 'red', 'number', 3)], legalCardIds: [], turnEndsAt: Date.now() + 30000,
    }, over || {});

    sock.deliver(playingState(baseGame(), [{ type: 'played', seatId: 's2', card: C('x1', 'blue', 'number', 8) }]));
    await sleep(300);
    check('speak: a played Blue 8 is announced', w.__utterances.includes('Blue 8'), JSON.stringify(w.__utterances));

    sock.deliver(playingState(baseGame(), [
      { type: 'played', seatId: 's2', card: C('x2', 'red', 'skip') },
      { type: 'skipped', seatId: 's1' },
    ]));
    await sleep(300);
    check('speak: a Skip on me announces "Tanvir block!"', w.__utterances.includes('Tanvir block!'), JSON.stringify(w.__utterances));

    sock.deliver(playingState(baseGame({ pendingDraw: 2, pendingKind: 'draw2' }),
      [{ type: 'pending', seatId: 's1', kind: 'draw2', total: 2 }]));
    await sleep(300);
    const pendingUtt = w.__utterances.find(u => /কার্ড তুলতে হবে/.test(u));
    check('speak: pending +2 speaks the Bengali counter-or-draw line', !!pendingUtt && /ড্র কার্ড থাকলে মারো/.test(pendingUtt) && /২টা/.test(pendingUtt),
      pendingUtt || JSON.stringify(w.__utterances));

    const beforeBurst = w.__utterances.length;
    sock.deliver(playingState(baseGame(), [
      { type: 'played', seatId: 's2', card: C('y1', 'green', 'number', 1) },
      { type: 'played', seatId: 's2', card: C('y2', 'green', 'number', 2) },
      { type: 'played', seatId: 's2', card: C('y3', 'yellow', 'number', 9) },
    ]));
    await sleep(300);
    const burstCount = w.__utterances.length - beforeBurst;
    check('speak: a 3-event bot burst coalesces to at most 2 utterances', burstCount >= 1 && burstCount <= 2,
      'burst=' + burstCount);

    $(dom, 'set-sound-on').click(); // sound switch off (Profile → Sound & Voice)
    const beforeMute = w.__utterances.length;
    sock.deliver(playingState(baseGame(), [{ type: 'played', seatId: 's2', card: C('z1', 'blue', 'number', 4) }]));
    await sleep(300);
    check('speak: sound switch off means zero speech', w.__utterances.length === beforeMute);
    $(dom, 'set-sound-on').click(); // back on

    // Draw hint: my turn, nothing playable -> finger shows; playable -> hides.
    sock.deliver(playingState(baseGame({ isYourTurn: true, yourHand: [C('h9', 'blue', 'number', 9)], legalCardIds: [] }), []));
    await sleep(120);
    check('hint: draw finger shows when I must draw', !$(dom, 'draw-hint').classList.contains('hidden'));
    sock.deliver(playingState(baseGame({ isYourTurn: true, yourHand: [C('h9', 'red', 'number', 9)], legalCardIds: ['h9'] }), []));
    await sleep(120);
    check('hint: draw finger hides once a card is playable', $(dom, 'draw-hint').classList.contains('hidden'));

    // Invalid tap reasons.
    sock.deliver(playingState(baseGame({
      isYourTurn: true,
      yourHand: [C('h7', 'blue', 'number', 7), C('h8', 'red', 'number', 2)],
      legalCardIds: ['h8'],
    }), []));
    await sleep(120);
    const badCard = [...w.document.querySelectorAll('#my-hand .card')].find(el => el.dataset.id === 'h7');
    check('hint: the unplayable card is in the hand', !!badCard);
    badCard.click();
    await sleep(80);
    check('hint: tapping an unplayable card shakes it', badCard.classList.contains('shake'));
    check('hint: wrong-color reason is shown', /রঙ বা নম্বর মিলছে না/.test($(dom, 'hand-hint').textContent),
      $(dom, 'hand-hint').textContent);
    sock.deliver(playingState(baseGame({
      isYourTurn: true, pendingDraw: 2, pendingKind: 'draw2',
      yourHand: [C('h5', 'red', 'number', 5)], legalCardIds: [],
    }), []));
    await sleep(120);
    const pendCard = w.document.querySelectorAll('#my-hand .card')[0];
    pendCard.click();
    await sleep(80);
    check('hint: pending reason is shown', /আগে ড্র কার্ড মারুন বা কার্ড তুলুন/.test($(dom, 'hand-hint').textContent),
      $(dom, 'hand-hint').textContent);
    dom.window.close();
  }

  // ------------------------------------------------ timer ring + badges + skin + music (Additions 5/7)
  {
    const dom = makePage({ token: true, wins: 60 });
    await sleep(150);
    const w = dom.window;
    w.Element.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, width: 60, height: 84, right: 160, bottom: 184, x: 100, y: 100 });
    const sock = w.__sockets[w.__sockets.length - 1];
    const C = (id, color, kind, value) => ({ id, color, kind, value: value || 0 });
    sock.deliver({
      type: 'state',
      room: { code: 'RING12', mode: 'classic', rules: { stacking: true, allWild: false }, status: 'playing', hostSeatId: 's1', roundNo: 1, quick: false, bet: 0, maxSeats: 4 },
      you: { seatId: 's1', token: 'tok1' },
      seats: [
        { id: 's1', name: 'Tanvir', isBot: false, ready: true, connected: true, inVoice: false, avatar: 0, photo: null, wins: 60, team: null, score: 0, cardCount: 3, isCurrent: false, isYou: true },
        { id: 's2', name: 'Rafi', isBot: false, ready: true, connected: true, inVoice: false, avatar: 1, photo: null, wins: 12, team: null, score: 0, cardCount: 4, isCurrent: true, isYou: false },
      ],
      chat: [], events: [],
      game: {
        phase: 'playing', topCard: C('t1', 'red', 'number', 5), drawPileCount: 60, currentColor: 'red',
        isYourTurn: false, youMustPickColor: false, pendingDraw: 0, pendingKind: null,
        drewCardId: null, unoSuspect: null, direction: 1,
        yourHand: [C('h1', 'red', 'number', 3)], legalCardIds: [], turnEndsAt: Date.now() + 30000,
      },
      lastRound: null, matchWinnerSeatId: null,
    });
    await sleep(150);
    const ring = w.document.querySelector('.turn-ring-fg');
    check('ring: current player avatar carries a timer ring', !!ring);
    const off1 = parseFloat(ring.style.strokeDashoffset || '0');
    await sleep(800);
    const off2 = parseFloat(ring.style.strokeDashoffset || '0');
    check('ring: the ring depletes with the turn deadline', off2 > off1, off1 + ' -> ' + off2);
    check('badge: a Bronze seat dot renders for a 12-win player', !!w.document.querySelector('.badge-dot.dot-bronze'));
    // profile badge (account has 60 wins -> Silver)
    $(dom, 'profile-chip').click();
    check('badge: profile shows the Silver chip at 60 wins', /Silver/.test($(dom, 'profile-badge').textContent),
      $(dom, 'profile-badge').textContent);
    // skin persistence
    w.document.querySelector('.skin-pick[data-skin="blue"]').click();
    check('skin: picking Royal Blue persists + applies', w.localStorage.getItem('uno-adda-skin') === 'blue' && $(dom, 'view-game').classList.contains('skin-blue'));
    $(dom, 'btn-profile-close').click();
    // music switch persistence (default on -> off -> on)
    $(dom, 'set-music-on').click();
    check('music: switch off persists', w.localStorage.getItem('uno-adda-music') === '0',
      w.localStorage.getItem('uno-adda-music'));
    $(dom, 'set-music-on').click();
    check('music: switch on persists', w.localStorage.getItem('uno-adda-music') === '1');
    dom.window.close();
    // skin survives a fresh page
    const dom2 = makePage({ token: true, storage: { 'uno-adda-skin': 'blue' } });
    await sleep(150);
    check('skin: saved skin applies on the next visit', $(dom2, 'view-game').classList.contains('skin-blue'));
    dom2.window.close();
  }

  // ------------------------------------------------ photo merge (snapshot diet, client half)
  {
    const dom = makePage({ token: true });
    await sleep(150);
    const w = dom.window;
    const sock = w.__sockets[w.__sockets.length - 1];
    const PHOTO = 'data:image/jpeg;base64,QUJD';
    const C = (id, color, kind, value) => ({ id, color, kind, value: value || 0 });
    const mkState = (photo) => ({
      type: 'state',
      room: { code: 'DIET99', mode: 'classic', rules: { stacking: true, allWild: false }, status: 'playing', hostSeatId: 's1', roundNo: 1, quick: false, bet: 0, maxSeats: 4 },
      you: { seatId: 's1', token: 'tok1' },
      seats: [
        { id: 's1', name: 'Tanvir', isBot: false, ready: true, connected: true, inVoice: false, avatar: 0, photo: null, wins: 0, team: null, score: 0, cardCount: 3, isCurrent: false, isYou: true },
        { id: 's2', name: 'Rafi', isBot: false, ready: true, connected: true, inVoice: false, avatar: 1, photo, wins: 0, team: null, score: 0, cardCount: 4, isCurrent: true, isYou: false },
      ],
      chat: [], events: [],
      game: {
        phase: 'playing', topCard: C('t1', 'red', 'number', 5), drawPileCount: 60, currentColor: 'red',
        isYourTurn: false, youMustPickColor: false, pendingDraw: 0, pendingKind: null,
        drewCardId: null, unoSuspect: null, direction: 1,
        yourHand: [C('h1', 'red', 'number', 3)], legalCardIds: [], turnEndsAt: Date.now() + 30000,
      },
      lastRound: null, matchWinnerSeatId: null,
    });
    sock.deliver(mkState(PHOTO));
    await sleep(120);
    check('diet: photo renders from the first playing state',
      !!w.document.querySelector('#opponents img.avatar-img'));
    sock.deliver(mkState(null)); // dieted state: photo omitted
    await sleep(120);
    const img = w.document.querySelector('#opponents img.avatar-img');
    check('diet: photo still renders after a photo-less state (merged by seat id)',
      !!img && img.getAttribute('src') === PHOTO, img && img.getAttribute('src'));
    dom.window.close();
  }

  // ------------------------------------------------ push on web: never asked (owner rule, 2026-11-23)
  {
    const dom = makePage({ token: true, push: { permission: 'default', result: 'granted' } });
    await sleep(400);
    check('push: entering the app on web shows NO gate and never asks permission',
      !$(dom, 'push-gate') && dom.window.__permAsked === 0,
      'asked=' + dom.window.__permAsked);
    check('push: permission not granted -> no silent subscription either',
      !dom.window.__fakeState.pushSub);
    dom.window.close();

    const dom3 = makePage({ token: true, push: { permission: 'granted', result: 'granted' } });
    await sleep(400);
    check('push: an existing grant is honoured — silent subscribe, still no ask, no gate',
      dom3.window.__permAsked === 0 && !$(dom3, 'push-gate') &&
      !!dom3.window.__fakeState.pushSub && dom3.window.__fakeState.pushSub.endpoint === 'https://push.test/abc',
      'asked=' + dom3.window.__permAsked);
    dom3.window.close();

    const dom2 = makePage({ token: true, push: { permission: 'denied', result: 'denied' } });
    await sleep(300);
    check('push: denied at the browser -> no gate returns, no silent ask',
      dom2.window.__permAsked === 0 && !$(dom2, 'push-gate'));
    $(dom2, 'btn-bell').click();
    await sleep(150);
    check('push: the inbox shows the browser-settings hint when denied', shown($(dom2, 'inbox-push-hint')));
    dom2.window.close();
  }

  // ------------------------------------------------ ⋯ menu + About screen (Addition 12)
  {
    const dom = makePage({ token: true });
    await sleep(200);
    const w = dom.window;
    check('about: the ⋯ menu starts closed', !shown($(dom, 'more-menu')));
    $(dom, 'btn-more').click();
    check('about: the ⋯ menu opens with an About entry', shown($(dom, 'more-menu')) && /About Us/.test($(dom, 'btn-menu-about').textContent),
      $(dom, 'btn-menu-about').textContent);
    $(dom, 'btn-menu-about').click();
    await sleep(100);
    check('about: About opens its own screen', shown($(dom, 'view-about')) && !shown($(dom, 'view-home')));
    check('about: tagline renders', /আড্ডার আসল ঠিকানা/.test($(dom, 'view-about').textContent));
    check('about: with no server text the built-in default renders',
      /সম্পূর্ণ ফ্রি অনলাইন কার্ড গেম/.test($(dom, 'about-text').textContent) && /আহমেদ তানভীর/.test($(dom, 'about-text').textContent),
      $(dom, 'about-text').textContent.slice(0, 60));
    check('about: version label shows 5.26.13', $(dom, 'about-version').textContent === '5.26.13');
    check('about: Habiganj line renders', /Habiganj/.test($(dom, 'view-about').textContent));
    w.document.querySelector('#view-about [data-back]').click();
    check('about: back returns to the lobby', shown($(dom, 'view-home')));
    dom.window.close();
  }
  {
    // server-provided about text wins over the built-in default
    const dom = makePage({ token: true, aboutText: 'কাস্টম অ্যাবাউট — সার্ভার থেকে এসেছে' });
    await sleep(200);
    $(dom, 'btn-more').click();
    $(dom, 'btn-menu-about').click();
    await sleep(100);
    check('about: server text renders when /api/settings provides it',
      /কাস্টম অ্যাবাউট — সার্ভার থেকে এসেছে/.test($(dom, 'about-text').textContent) &&
      !/সম্পূর্ণ ফ্রি অনলাইন কার্ড গেম/.test($(dom, 'about-text').textContent),
      $(dom, 'about-text').textContent.slice(0, 60));
    dom.window.close();
  }

  // ------------------------------------------------ lobby ⋯ menu rearrangement (5.1)
  {
    const dom = makePage({ token: true, notifCount: 3 });
    const w = dom.window;
    const doc = w.document;
    const home = $(dom, 'view-home');
    // the unread badge paints on boot (refreshNotifications) — poll for it
    for (let i = 0; i < 40 && $(dom, 'more-badge').textContent !== '3'; i++) await sleep(100);
    check('menu5.1: the crowded lobby rows are gone', !home.querySelector('.rewards-row'));
    check('menu5.1: coin pill sits in the profile chip, hero card removed (v5.26.3 big-update-1)',
      !!doc.querySelector('#profile-chip .coin-chip .coin-balance') && !doc.querySelector('#view-home .hero'));
    check('menu5.1: daily gift is its own full-width row',
      $(dom, 'btn-gift').classList.contains('gift-solo') && !$(dom, 'btn-gift').closest('.wallet-row'));
    check('menu5.1: header actions hold two bells + 🏆 + ⋯ (shop REMOVED v5.26.7 — no btn-shop), Leaderboard chip in the rewards strip (v5.26.3 big-update-1)',
      !!$(dom, 'btn-more').closest('.home-actions') && !$(dom, 'btn-shop') &&
      !!doc.querySelector('.home-actions > #btn-bell-general') && !!doc.querySelector('.home-actions > #btn-bell-friends') &&
      !!doc.querySelector('.home-actions > #btn-board-icon') &&
      !!$(dom, 'rw-board').closest('.rewards-strip') && !!$(dom, 'btn-board'));
    $(dom, 'btn-board-icon').click();
    await sleep(200);
    check('menu5.1: header 🏆 icon opens the leaderboard modal (v5.26.3 big-update-1)',
      shown($(dom, 'board-modal')));
    $(dom, 'board-modal').classList.add('hidden');
    const menu = $(dom, 'more-menu');
    const seq = [...menu.children].map(el => el.id || el.textContent.trim());
    const order = ['btn-menu-about', 'btn-menu-gift', 'btn-menu-rules', 'btn-menu-update',
      '🎮 প্রতিযোগিতা', 'btn-tourney', 'btn-ranked',
      '🎁 পুরস্কার', 'btn-missions', 'btn-spin', 'btn-lucky', 'btn-box',
      '👥 সোশ্যাল', 'btn-challenges', 'btn-help', 'btn-clan', 'btn-gchat', 'btn-dm', 'btn-bell'];
    check('menu5.1: ⋯ menu sections + items in order', JSON.stringify(seq) === JSON.stringify(order), seq.join(','));
    check('menu5.1: unread count shows on the bell item and the ⋯ button',
      $(dom, 'bell-badge').textContent === '3' && !$(dom, 'bell-badge').classList.contains('hidden') &&
      $(dom, 'more-badge').textContent === '3' && !$(dom, 'more-badge').classList.contains('hidden'),
      'bell=' + $(dom, 'bell-badge').textContent + ' more=' + $(dom, 'more-badge').textContent);
    // every moved item opens its existing flow, and the sheet closes behind it
    const flows = [
      ['btn-missions', 'missions-modal'], ['btn-spin', 'spin-modal'], ['btn-lucky', 'lucky-modal'],
      ['btn-tourney', 'tourney-modal'], ['btn-clan', 'clan-modal'], ['btn-gchat', 'gchat-modal'],
      ['btn-dm', 'dm-modal'], ['btn-bell', 'inbox-modal'],
    ];
    for (const [btn, modal] of flows) {
      $(dom, 'btn-more').click();
      $(dom, btn).click();
      await sleep(60);
      check('menu5.1: ' + btn + ' opens ' + modal + ' and closes the sheet',
        shown($(dom, modal)) && !shown(menu));
      $(dom, modal).classList.add('hidden');
    }
    // ranked entry lands on the quick/live screen, like the old lobby button
    $(dom, 'btn-more').click();
    $(dom, 'btn-ranked').click();
    await sleep(60);
    check('menu5.1: ranked entry opens the live (quick) screen', shown($(dom, 'view-quick')) && !shown($(dom, 'view-home')));
    dom.window.close();
  }

  // ------------------------------------------------ sound/music switches in Profile (5.1)
  {
    const dom = makePage({ token: true });
    await sleep(200);
    const w = dom.window;
    check('audio5.1: floating corner toggle buttons are gone',
      !$(dom, 'btn-sound') && !$(dom, 'btn-music') && !w.document.querySelector('.btn-sound'));
    const sOn = $(dom, 'set-sound-on'), mOn = $(dom, 'set-music-on');
    check('audio5.1: Profile → Sound & Voice carries both switches',
      !!sOn && sOn.type === 'checkbox' && !!mOn && mOn.type === 'checkbox' &&
      !!sOn.closest('#profile-modal') && !!mOn.closest('#profile-modal'));
    check('audio5.1: switches paint the defaults (sound on, music on)',
      sOn.checked === true && mOn.checked === true);
    sOn.click();
    check('audio5.1: sound switch off persists uno-adda-muted=1',
      w.localStorage.getItem('uno-adda-muted') === '1' && sOn.checked === false);
    sOn.click();
    check('audio5.1: sound switch on persists uno-adda-muted=0',
      w.localStorage.getItem('uno-adda-muted') === '0' && sOn.checked === true);
    dom.window.close();
    // saved-off states paint onto the switches on the next visit
    const dom2 = makePage({ token: true, storage: { 'uno-adda-muted': '1', 'uno-adda-music': '0' } });
    await sleep(200);
    check('audio5.1: saved-off states paint onto the switches next visit',
      $(dom2, 'set-sound-on').checked === false && $(dom2, 'set-music-on').checked === false);
    dom2.window.close();
  }

  // ------------------------------------------------ Around the Table placement + classic cards (5.2)
  {
    const dom = makePage({ token: true });
    await sleep(200);
    const w = dom.window;
    const doc = w.document;
    const sock = w.__sockets[w.__sockets.length - 1];
    const C = (id, color, kind, value) => ({ id, color, kind, value: value || 0 });
    const seat = (id, name, isYou, team) => ({
      id, name, isBot: false, ready: true, connected: true, inVoice: false,
      avatar: 0, photo: null, wins: 0, team: team || null, score: 0, cardCount: 7,
      isCurrent: false, isYou: !!isYou, playerId: null,
    });
    const game = (over) => Object.assign({
      phase: 'playing', topCard: C('top1', 'red', 'number', 5), drawPileCount: 60, currentColor: 'red',
      isYourTurn: false, youMustPickColor: false, pendingDraw: 0, pendingKind: null,
      drewCardId: null, unoSuspect: null, direction: 1,
      yourHand: [C('h1', 'wild', 'wild4'), C('h2', 'red', 'number', 5)], legalCardIds: [], turnEndsAt: Date.now() + 30000,
    }, over || {});
    const state = (seats, roomOver) => ({
      type: 'state',
      room: Object.assign({ code: 'ARD123', mode: 'classic', rules: { stacking: true, allWild: false }, status: 'playing', hostSeatId: 's1', roundNo: 1, quick: false, bet: 0, maxSeats: 6 }, roomOver || {}),
      you: { seatId: 's1', token: 'tok1' }, seats, chat: [], events: [], game: game(), lastRound: null, matchWinnerSeatId: null,
    });
    // SUNSET RING (v5.26.7): the top dock row is gone. Every seat —
    // opponents AND my seat — rides the ring around the table inside
    // #opponents (now the ring layer inside #table-scene); seats are
    // absolutely positioned by left/top %, my seat is bottom-right,
    // and the clockwise slot order from me is the turn order rotated
    // to me (IMPLEMENTATION-PLAN §1c/§6, GEOMETRY-SPEC §3–§4).
    // NOTE (jsdom): the harness does not load external CSS, so
    // position/display can only be read from INLINE left/top % —
    // the plan pins seats by left/top in %, which is what is asserted.
    const seats = () => [...doc.querySelectorAll('#opponents .opp')];
    const oppSeats = () => seats().filter(el => el.id !== 'my-seat');
    const seatXY = (el) => ({ left: parseFloat(el.style.left), top: parseFloat(el.style.top) });
    const seatIdOf = (el) => (el.id === 'my-seat' ? 's1' : el.dataset.voiceMark);
    // Clockwise ring order from me, from the inline left/top %:
    // angle about the seat centroid (screen coords, y down, so
    // atan2 grows clockwise), rotated so me is first.
    const ringOrder = (els) => {
      const pts = els.map(el => ({ id: seatIdOf(el), ...seatXY(el) }));
      const cx = pts.reduce((a, p) => a + p.left, 0) / pts.length;
      const cy = pts.reduce((a, p) => a + p.top, 0) / pts.length;
      const byAngle = pts.map(p => ({ ...p, ang: Math.atan2(p.top - cy, p.left - cx) }))
        .sort((a, b) => a.ang - b.ang);
      const mi = byAngle.findIndex(p => p.id === 's1');
      return [...byAngle.slice(mi), ...byAngle.slice(0, mi)].map(p => p.id);
    };
    const placedOk = () => {
      const bad = seats().find(el => !Number.isFinite(seatXY(el).left) || !Number.isFinite(seatXY(el).top));
      return bad ? 'seat ' + seatIdOf(bad) + ' has no inline left/top %' : '';
    };
    // My seat: inside #opponents (not the old bottom row), marked as
    // my seat, bottom-right = max left among the bottom-row seats.
    const mySeatOk = () => {
      const me = doc.getElementById('my-seat');
      if (!me) return 'no #my-seat';
      if (!doc.getElementById('opponents').contains(me)) return '#my-seat is not inside #opponents';
      if (doc.getElementById('my-area').contains(me)) return '#my-seat is still in #my-area';
      if (me.dataset.voiceMark !== 's1') return 'my-seat data-voice-mark=' + me.dataset.voiceMark;
      const { left, top } = seatXY(me);
      if (!Number.isFinite(left) || !Number.isFinite(top)) return 'my-seat has no left/top %';
      if (top <= 50) return 'my-seat top=' + top + ' (not the bottom row)';
      const bottomLefts = seats().filter(el => seatXY(el).top > 50).map(el => seatXY(el).left);
      if (left !== Math.max(...bottomLefts)) return 'my-seat left=' + left + ' not max of bottom row ' + bottomLefts.join(',');
      return '';
    };
    const spreadOk = (minSpan) => {
      const tops = seats().map(el => seatXY(el).top);
      if (tops.some(t => !Number.isFinite(t))) return 'a seat has no top %';
      const span = Math.max(...tops) - Math.min(...tops);
      return span >= minSpan ? '' : 'seat tops span only ' + span.toFixed(1) + 'pp';
    };
    const inRing = () => doc.getElementById('table-scene').contains(doc.getElementById('opponents'));

    sock.deliver(state([seat('s1', 'Me', true, 'a'), seat('s2', 'Partner', false, 'a'), seat('s3', 'Opp1', false, 'b'), seat('s4', 'Opp2', false, 'b')], { mode: '2v2' }));
    await sleep(350);
    check('ring: 2v2 — all four seats ride the ring inside #opponents, my seat included',
      seats().length === 4 && oppSeats().length === 3,
      'seats=' + seats().map(seatIdOf).join(','));
    check('ring: 2v2 — #opponents is the ring layer inside #table-scene', inRing());
    check('ring: 2v2 — partner keeps the gold team-mate tint',
      seats().some(p => p.dataset.voiceMark === 's2' && p.classList.contains('team-mate')));
    check('ring: 2v2 — seats are placed by inline left/top % (no dock row)', placedOk() === '', placedOk());
    check('ring: 2v2 — seats spread around the ring, not one top row', spreadOk(20) === '', spreadOk(20));
    check('ring: 2v2 — clockwise ring order from me follows turn order',
      JSON.stringify(ringOrder(seats())) === JSON.stringify(['s1', 's2', 's3', 's4']), ringOrder(seats()).join(','));
    check('ring: 2v2 — my seat is bottom-right', mySeatOk() === '', mySeatOk());
    check('ring: 2v2 — seats carry the ring-seat class, old opp-chip is gone',
      seats().every(p => p.classList.contains('ring-seat')) && !doc.querySelector('#opponents .opp-chip'));
    check('ring: 2v2 — no fanned mini-backs on any seat (count badge replaces them)',
      !doc.querySelector('#opponents .opp-backs'));
    // classic card faces in my hand + on the piles
    const wild = doc.querySelector('#my-hand .card.wild');
    check('around5.2: wild card = black face, white oval, 4 colour blocks, corner indices',
      !!wild && !!wild.querySelector('.oval .quad') && wild.querySelectorAll('.quad i').length === 4 &&
      wild.querySelector('.corner.tl').textContent === '+4' && !!wild.querySelector('.corner.br'));
    const red = doc.querySelector('#my-hand .card.red');
    check('around5.2: number card = corner indices + coloured oval with the glyph',
      !!red && red.querySelector('.corner.tl').textContent === '5' && !!red.querySelector('.oval .big') &&
      red.querySelector('.oval .big').textContent === '5');
    check('around5.2: discard top card renders the classic face',
      !!doc.querySelector('#discard-pile .card .oval'));
    check('around5.2: draw pile shows the UNO ADDA back',
      !!doc.querySelector('#draw-pile .back-oval .back-word') && /ADDA/.test(doc.querySelector('#draw-pile .back-word').textContent));

    // 6 seats: all five opponents + my seat on ring slots around the
    // table (GEOMETRY-SPEC §3 6p: BR(me) → BL → L → TL → TR → R).
    sock.deliver(state([seat('s1', 'Me', true), seat('s2', 'N2', false), seat('s3', 'N3', false), seat('s4', 'N4', false), seat('s5', 'N5', false), seat('s6', 'N6', false)]));
    await sleep(350);
    check('ring: 6-seat — all six seats on the ring, five opponents + my seat',
      seats().length === 6 && oppSeats().length === 5,
      'seats=' + seats().map(seatIdOf).join(','));
    check('ring: 6-seat — seats are placed by inline left/top % (no dock row)', placedOk() === '', placedOk());
    check('ring: 6-seat — seats spread around the ring (top row and bottom row both occupied)',
      spreadOk(30) === '' && seats().some(el => seatXY(el).top < 40) && seats().some(el => seatXY(el).top > 55),
      spreadOk(30));
    check('ring: 6-seat — clockwise ring order from me follows turn order (BR→BL→L→TL→TR→R)',
      JSON.stringify(ringOrder(seats())) === JSON.stringify(['s1', 's2', 's3', 's4', 's5', 's6']), ringOrder(seats()).join(','));
    check('ring: 6-seat — my seat is bottom-right', mySeatOk() === '', mySeatOk());
    check('ring: 6-seat — no fanned mini-backs on any seat (count badge replaces them)',
      !doc.querySelector('#opponents .opp-backs'));
    check('ring: 6-seat — count badge shows the card count, no score line on seats',
      oppSeats().length === 5 && oppSeats().every(el => /7/.test(el.textContent) && !/pts/.test(el.textContent) && !/🃏/.test(el.textContent)),
      oppSeats().map(el => el.textContent.trim().slice(0, 40)).join(' | '));

    // timer ring: only the current seat wears one (plan §5.3) — first
    // an opponent is current, then me.
    const visRing = (el) => { const r = el && el.querySelector('.turn-ring'); return !!(r && !r.classList.contains('hidden')); };
    const cur3 = [seat('s1', 'Me', true), seat('s2', 'N2', false), seat('s3', 'N3', false), seat('s4', 'N4', false), seat('s5', 'N5', false), seat('s6', 'N6', false)];
    cur3[2].isCurrent = true;
    sock.deliver(state(cur3));
    await sleep(350);
    check('ring: timer ring rides the current seat only (opponent current)',
      visRing(doc.querySelector('#opponents .opp[data-voice-mark="s3"]')) &&
      seats().every(el => seatIdOf(el) === 's3' || !visRing(el)),
      'rings on: ' + seats().filter(visRing).map(seatIdOf).join(','));
    const curMe = [seat('s1', 'Me', true), seat('s2', 'N2', false), seat('s3', 'N3', false), seat('s4', 'N4', false), seat('s5', 'N5', false), seat('s6', 'N6', false)];
    curMe[0].isCurrent = true;
    sock.deliver(state(curMe));
    await sleep(350);
    check('ring: timer ring moves to my seat when I am current',
      shown($(dom, 'my-ring')) && seats().every(el => el.id === 'my-seat' || !visRing(el)),
      'rings on: ' + seats().filter(visRing).map(seatIdOf).join(',') + ' my-ring hidden=' + $(dom, 'my-ring').classList.contains('hidden'));

    // division: the match clock shows in the top bar
    sock.deliver(state([seat('s1', 'Me', true), seat('s2', 'Rival', false)], { liveKind: 'division', matchEndsAt: Date.now() + 9 * 60000 }));
    await sleep(350);
    const clock = $(dom, 'match-clock');
    check('around5.2: division match clock is visible in the top bar',
      !!clock && $(dom, 'game-topbar').contains(clock) && !clock.classList.contains('hidden') && /⏱/.test(clock.textContent),
      clock ? clock.className + '|' + clock.textContent : 'no clock');
    check('ring: 1v1 — the single opponent rides the top slot of the ring, my seat bottom-right',
      seats().length === 2 && seatIdOf(seats().find(el => el.id !== 'my-seat')) === 's2' &&
      seatXY(oppSeats()[0]).top < 40 && JSON.stringify(ringOrder(seats())) === JSON.stringify(['s1', 's2']) &&
      mySeatOk() === '',
      'seats=' + seats().map(seatIdOf).join(',') + ' oppTop=' + (oppSeats()[0] && seatXY(oppSeats()[0]).top) + ' ' + mySeatOk());
    dom.window.close();
  }

  // ------------------------------------------------ long-press hygiene (Addition 13)
  {
    const css = fs.readFileSync(path.join(PUBLIC, 'style.css'), 'utf8');
    check('press: stylesheet disables user-select globally', /user-select:\s*none/.test(css) && /-webkit-user-select:\s*none/.test(css));
    check('press: stylesheet disables the touch callout', /-webkit-touch-callout:\s*none/.test(css));
    check('press: text fields keep normal selection (input exception)',
      /input,\s*textarea[^{]*\{[^}]*user-select:\s*text/.test(css));
    check('press: tap highlight is transparent', /-webkit-tap-highlight-color:\s*transparent/.test(css));
    const dom = makePage({ token: true });
    await sleep(150);
    const w = dom.window;
    const gameEv = new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    w.document.getElementById('view-game').dispatchEvent(gameEv);
    check('press: contextmenu on the game surface is prevented', gameEv.defaultPrevented === true);
    const handEv = new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    w.document.getElementById('my-hand').dispatchEvent(handEv);
    check('press: contextmenu on the hand is prevented', handEv.defaultPrevented === true);
    const inputEv = new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    w.document.getElementById('in-code').dispatchEvent(inputEv);
    check('press: contextmenu inside a text input is NOT prevented', inputEv.defaultPrevented === false);
    const dragEv = new w.Event('dragstart', { bubbles: true, cancelable: true });
    w.document.getElementById('view-home').dispatchEvent(dragEv);
    check('press: dragstart is prevented outside inputs', dragEv.defaultPrevented === true);
    dom.window.close();
  }

  // ------------------------------------------------ two winners: pot split 60/40 (two-winners-1)
  // A 6-seat live quick match (bet 50000 → pot 300000) ends with TWO
  // finishers. The CLIENT's job now (v5.22 wallet security): show each
  // winner their correct display share (60/40 — rank 1 = 300000 −
  // floor(300000×0.4) = 180000, rank 2 = 120000) and record the win;
  // the SERVER settles the coins — the client makes no wallet call.
  // Driven through the real snapshot pipeline (settleQuick → renderEnd)
  // with fabricated states.
  for (const [label, mySeat, myShare] of [['rank 1', 's1', 180000], ['rank 2', 's2', 120000]]) {
    const dom = makePage({ token: true, coins: 50000 });
    await sleep(150);
    const w = dom.window;
    w.UNO_INTRO_TIMING = { shuffleMs: 60, flightMs: 20 };
    w.Element.prototype.getBoundingClientRect = () => ({ left: 100, top: 100, width: 60, height: 84, right: 160, bottom: 184, x: 100, y: 100 });
    w.document.querySelector('.tile[data-tile="quick"]').click();
    w.document.querySelector('.tier[data-tier="stake-50000"]').click();
    $(dom, 'btn-quick-find').click();
    await sleep(100);
    $(dom, 'btn-count-find').click();
    await sleep(250);
    const mmSock = w.__sockets[w.__sockets.length - 1];
    const roster = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id, i) => ({ name: 'P' + (i + 1), avatar: 0, photo: null }));
    mmSock.deliver({ type: 'matched', code: 'SPLIT1', ticket: 'tkt1', pot: 300000, players: roster, opponent: roster[1] });
    await sleep(150);
    const roomSock = w.__sockets[w.__sockets.length - 1];
    const C = (id, color, kind, value) => ({ id, color, kind, value });
    const seatRow = (id, i, extra = {}) => ({
      id, name: 'P' + (i + 1), isBot: false, ready: true, connected: true, inVoice: false,
      avatar: 0, photo: null, team: null, score: 0, cardCount: 5, isCurrent: id === 's3',
      isYou: id === mySeat, rank: null, ...extra,
    });
    const mkState = (status, gameExtra, lr) => ({
      type: 'state',
      room: { code: 'SPLIT1', mode: 'classic', rules: { stacking: true, allWild: false, timerSec: 30 }, status, hostSeatId: 's2', roundNo: 1, quick: true, liveKind: 'quick', bet: 50000, maxSeats: 6, tournament: null },
      you: { seatId: mySeat, token: 'tok' },
      seats: ['s1', 's2', 's3', 's4', 's5', 's6'].map((id, i) => seatRow(id, i)),
      chat: [], events: [], stats: {}, roundStats: {}, winEmote: null,
      lastRound: lr || null, matchWinnerSeatId: null, spectators: [], rematch: null,
      game: {
        phase: status === 'roundEnd' ? 'finished' : 'playing',
        yourHand: [C('h1', 'red', 'number', 3), C('h2', 'blue', 'number', 4)],
        topCard: C('t1', 'red', 'number', 5), currentColor: 'red', direction: 1,
        drawPileCount: 40, pendingDraw: 0, pendingKind: null, finishOrder: [],
        youMustPickColor: false, drewCardId: null, unoSuspect: null,
        legalCardIds: [], turnEndsAt: null, turnMs: 30000, isYourTurn: false, ...gameExtra,
      },
    });
    roomSock.deliver(mkState('playing', {}, null));
    await sleep(200);
    // v5.22 wallet security: the client no longer debits the wallet —
    // the server settles the stake at round end. The client must make
    // zero wallet/adjust calls at match start.
    check(`split (${label}): no wallet/adjust call at match start (server settles)`, w.__fakeState.adjustCalls === 0,
      'adjustCalls=' + w.__fakeState.adjustCalls);
    const lr = {
      winnerSeatId: 's1', winner2SeatId: 's2', finishOrder: ['s1', 's2'],
      teamPoints: 53, teamPoints2: 53,
      breakdown: { s1: 0, s2: 0, s3: 12, s4: 20, s5: 5, s6: 16 },
    };
    roomSock.deliver(mkState('roundEnd', { finishOrder: ['s1', 's2'] }, lr));
    await sleep(250);
    // The client records the win via apiStatsMatch but reports coinsWon 0 —
    // the server owns coins now (v5.22 wallet security); the board/feed
    // carry the real net win.
    check(`split (${label}): recorded as a win, client reports no coins (server owns coins)`,
      w.__fakeState.acct.wins === 1 && w.__fakeState.acct.coinsWon === 0,
      'wins=' + w.__fakeState.acct.wins + ' coinsWon=' + w.__fakeState.acct.coinsWon);
    await sleep(1200); // slow-mo beat, then the result screen opens
    check(`split (${label}): result title names both winners (১ম / ২য়)`,
      /১ম/.test($(dom, 'end-title').textContent) && /২য়/.test($(dom, 'end-title').textContent),
      $(dom, 'end-title').textContent);
    // The results screen shows the winner's display share (60/40 split).
    check(`split (${label}): results show the winner's share (+${myShare} of pot 300000)`,
      $(dom, 'end-payout').textContent.includes('+' + (myShare / 1000) + 'k coins!'),
      $(dom, 'end-payout').textContent);
    dom.window.close();
  }

  // ------------------------------------------------ silent web auto-update (v5.26.3, silentupd-1)
  // OWNER REDIRECT (2026-11-26): no popup, no banner, no "পরে", no tap
  // — ever. Web builds update silently: the running APP_VERSION /
  // CLIENT_BUILD are compared against the server's web block and a
  // mismatch reloads the page automatically, never mid-match. The old
  // wrapper-popup tests (b)–(e) are GONE with the popup: a plain
  // browser now checks too (the endpoint is public), and an outdated
  // wrapper sees nothing — no forced-wrapper variant exists.
  const NEW_WEB = { appVersion: '5.26.13', clientBuild: 'next-build', swCache: 'uno-adda-v50', forceReload: false };
  const toastText = (dom) => $(dom, 'toasts').textContent;
  const hasLaterButton = (dom) => [...dom.window.document.querySelectorAll('button')]
    .some((b) => b.textContent.trim() === 'পরে');
  const C = (id, color, kind, value) => ({ id, color, kind, value });
  const mkSeat = (id, isYou, cardCount) => ({
    id, name: 'P-' + id, isBot: false, ready: true, connected: true, inVoice: false,
    avatar: 0, photo: null, team: null, score: 0, cardCount, isCurrent: id === 's1', isYou: !!isYou,
  });
  const mkSnap = (status, withGame) => {
    const base = {
      type: 'state',
      room: { code: 'TEST12', mode: 'classic', rules: { stacking: true, allWild: false, timerSec: 30 }, status, hostSeatId: 's1', roundNo: status === 'playing' ? 1 : 0, quick: false, bet: 0, maxSeats: 4 },
      you: { seatId: 's1', token: 'tok1' },
      seats: [mkSeat('s1', true, withGame ? 7 : 0), mkSeat('s2', false, withGame ? 7 : 0), mkSeat('s3', false, withGame ? 7 : 0), mkSeat('s4', false, 0)],
      chat: [], events: [], game: null, lastRound: null, matchWinnerSeatId: null,
    };
    if (withGame) {
      base.game = {
        phase: 'playing', topCard: C('c1', 'red', 'number', 5), drawPileCount: 79, currentColor: 'red',
        isYourTurn: true, youMustPickColor: false, pendingDraw: 0, pendingKind: null,
        drewCardId: null, unoSuspect: null, direction: 1,
        yourHand: [C('h1', 'red', 'number', 3)], legalCardIds: ['h1'],
      };
    }
    return base;
  };
  {
    // (a) resume re-check for an already-logged-in session + throttle:
    // boot (pre-login) and entry (login) each check once; a foreground
    // return checks again; an immediate second return is throttled.
    const domA = makePage({ token: true });
    await sleep(350);
    check('silent (a): boot + entry each check once after login',
      domA.window.__fakeState.appVersionCalls === 2,
      'calls=' + domA.window.__fakeState.appVersionCalls);
    domA.window.document.dispatchEvent(new domA.window.Event('visibilitychange'));
    await sleep(120);
    check('silent (a): foreground return re-checks (resume)',
      domA.window.__fakeState.appVersionCalls === 3,
      'calls=' + domA.window.__fakeState.appVersionCalls);
    domA.window.document.dispatchEvent(new domA.window.Event('visibilitychange'));
    await sleep(120);
    check('silent (a): an immediate second resume is throttled (15 min/source)',
      domA.window.__fakeState.appVersionCalls === 3,
      'calls=' + domA.window.__fakeState.appVersionCalls);
    // Manual check from the ⋯ menu: already current → small toast,
    // and manual bypasses the throttle.
    $(domA, 'btn-menu-update').click();
    await sleep(120);
    check('silent (a): manual check toasts when already current',
      /আপনি সর্বশেষ ভার্সনে আছেন ✓/.test(toastText(domA)), toastText(domA));
    check('silent (a): manual check bypasses the throttle',
      domA.window.__fakeState.appVersionCalls === 4,
      'calls=' + domA.window.__fakeState.appVersionCalls);
    // The About screen's own button does the same silent check.
    $(domA, 'btn-menu-about').click();
    await sleep(80);
    $(domA, 'btn-about-update').click();
    await sleep(120);
    check('silent (a): About "আপডেট দেখুন" also toasts when current',
      /আপনি সর্বশেষ ভার্সনে আছেন ✓/.test(toastText(domA)), toastText(domA));
    check('silent (a): About manual check is a second bypassed fetch',
      domA.window.__fakeState.appVersionCalls === 5,
      'calls=' + domA.window.__fakeState.appVersionCalls);
    domA.window.close();

    // (b) web-build mismatch at login → SILENT reload, no popup of any
    // kind, no "পরে" button, no forced-wrapper variant. (jsdom cannot
    // really navigate, so the reload is observed via the counter and
    // the sessionStorage flag the next boot would toast from.)
    const domB = makePage({ token: true, webBuild: NEW_WEB });
    await sleep(350);
    check('silent (b): mismatch reloads silently (boot check)',
      domB.window.__unoUpdate.getReloadCount() >= 1,
      'reloads=' + domB.window.__unoUpdate.getReloadCount());
    check('silent (b): reload is flagged for the new version',
      domB.window.sessionStorage.getItem('uno-update-applied') === '5.26.13',
      domB.window.sessionStorage.getItem('uno-update-applied'));
    check('silent (b): NO update modal/popup element exists in the DOM',
      !$(domB, 'app-update-pop') && !$(domB, 'btn-app-update') && !$(domB, 'btn-app-update-later') &&
      !$(domB, 'app-update-changes') && !$(domB, 'app-update-fallback'));
    check('silent (b): NO "পরে" button exists anywhere in the DOM', !hasLaterButton(domB));
    check('silent (b): no update popup text anywhere on the page',
      !/নতুন আপডেট এসেছে/.test(domB.window.document.body.textContent));
    check('silent (b): no forced-wrapper variant exists (no old update seam, no bridge install call)',
      typeof domB.window.__unoUpdate.checkAppUpdate === 'undefined' &&
      typeof domB.window.__unoUpdate.showAppUpdate === 'undefined' &&
      (!domB.window.__unoAppUpdateCalls || domB.window.__unoAppUpdateCalls.length === 0));
    check('silent (b): no premature "new version" toast before the reload lands',
      !/নতুন ভার্সন/.test(toastText(domB)), toastText(domB));
    domB.window.close();

    // (b2) the post-reload confirmation: a boot that finds the
    // update flag for the RUNNING build toasts it once, then clears it.
    const domB2 = makePage({ token: true, sessionStorage: { 'uno-update-applied': '5.26.13' } });
    await sleep(350);
    check('silent (b2): post-reload boot toasts the new version once',
      /নতুন ভার্সন v5\.26\.13 ✓/.test(toastText(domB2)), toastText(domB2));
    check('silent (b2): the flag is cleared after the toast',
      domB2.window.sessionStorage.getItem('uno-update-applied') === null);
    domB2.window.close();

    // (c) mid-match: a newer build ships DURING a live round → the
    // reload is QUEUED, not executed; the waiting worker is still
    // told to take over, and even a controllerchange does not reload
    // mid-match. Back in the lobby the queue flushes by itself.
    const domC = makePage({ token: true, fakeSW: true });
    await sleep(350);
    const wC = domC.window;
    const sockC = wC.__sockets[wC.__sockets.length - 1];
    sockC.deliver(mkSnap('waiting', false));
    await sleep(60);
    sockC.deliver(mkSnap('playing', true));
    await sleep(80);
    check('silent (c): test setup really is mid-match (game view, playing)',
      wC.document.body.dataset.view === 'game' && !wC.__unoUpdate.updateReloadSafe());
    wC.__fakeState.webBuild = NEW_WEB; // a newer build ships mid-match
    await wC.__unoUpdate.checkForUpdates({ source: 'manual' });
    check('silent (c): mid-match mismatch is QUEUED, not executed',
      wC.__unoUpdate.isUpdatePending() === true && wC.__unoUpdate.getReloadCount() === 0,
      'pending=' + JSON.stringify(wC.__unoUpdate.getPending()) +
      ' reloads=' + wC.__unoUpdate.getReloadCount());
    check('silent (c): manual mid-match says the update comes after the match',
      /ম্যাচ শেষ হলে নতুন ভার্সন আসবে ✓/.test(toastText(domC)), toastText(domC));
    check('silent (c): the SW is still refreshed for the queued update',
      wC.__swFake.reg.updateCalls >= 1, 'updateCalls=' + wC.__swFake.reg.updateCalls);
    // The SW side: a waiting worker is told to take over…
    const f = wC.__swFake;
    f.reg.installing = f.worker;
    f.regListeners['updatefound']();
    f.worker.state = 'installed';
    f.reg.waiting = f.worker;
    f.worker._ls['statechange']();
    check('silent (c): waiting worker gets SKIP_WAITING while armed',
      f.worker.posted.some((m) => m && m.type === 'SKIP_WAITING'),
      JSON.stringify(f.worker.posted));
    // …but even the controllerchange does NOT reload mid-match.
    f.swListeners['controllerchange']();
    await sleep(60);
    check('silent (c): controllerchange does NOT reload mid-match',
      wC.__unoUpdate.getReloadCount() === 0 && wC.__unoUpdate.isUpdatePending() === true,
      'reloads=' + wC.__unoUpdate.getReloadCount());
    // Back in the lobby the queued reload fires on its own.
    sockC.deliver(mkSnap('waiting', false));
    await sleep(80);
    check('silent (c): lobby return flushes the queued reload',
      wC.__unoUpdate.getReloadCount() === 1 && wC.__unoUpdate.isUpdatePending() === false,
      'reloads=' + wC.__unoUpdate.getReloadCount());
    check('silent (c): flushed reload is flagged for the new version',
      wC.sessionStorage.getItem('uno-update-applied') === '5.26.13',
      wC.sessionStorage.getItem('uno-update-applied'));
    domC.window.close();

    // (d) handshake retry (not one-shot): a page whose build tag
    // disagrees retries with backoff across loads, and gives up after
    // 3 tries — it never loops forever. A matching page clears the
    // counter.
    const domD1 = makePage({ metaBuild: 'next-build', quietJsdom: true });
    await sleep(1300);
    check('silent (d): first mismatched load retries once (backoff 1s)',
      domD1.window.__unoUpdate.getReloadCount() === 1 &&
      (domD1.window.__unoUpdate.getHandshakeRetries() || {}).tries === 1,
      'reloads=' + domD1.window.__unoUpdate.getReloadCount() +
      ' retries=' + JSON.stringify(domD1.window.__unoUpdate.getHandshakeRetries()));
    domD1.window.close();
    const domD2 = makePage({
      metaBuild: 'next-build', quietJsdom: true,
      storage: { 'uno-build-retry': JSON.stringify({ build: 'next-build', tries: 1 }) },
    });
    await sleep(2300);
    check('silent (d): second load retries again (backoff 2s) — not one-shot',
      domD2.window.__unoUpdate.getReloadCount() === 1 &&
      (domD2.window.__unoUpdate.getHandshakeRetries() || {}).tries === 2,
      'reloads=' + domD2.window.__unoUpdate.getReloadCount() +
      ' retries=' + JSON.stringify(domD2.window.__unoUpdate.getHandshakeRetries()));
    domD2.window.close();
    const domD3 = makePage({
      metaBuild: 'next-build', quietJsdom: true,
      storage: { 'uno-build-retry': JSON.stringify({ build: 'next-build', tries: 3 }) },
    });
    await sleep(600);
    check('silent (d): after 3 tries it gives up (bounded, never loops)',
      domD3.window.__unoUpdate.getReloadCount() === 0 &&
      (domD3.window.__unoUpdate.getHandshakeRetries() || {}).tries === 3,
      'reloads=' + domD3.window.__unoUpdate.getReloadCount());
    domD3.window.close();
    const domD4 = makePage({
      quietJsdom: true,
      storage: { 'uno-build-retry': JSON.stringify({ build: 'next-build', tries: 2 }) },
    });
    await sleep(150);
    check('silent (d): a matching build clears the retry counter',
      domD4.window.__unoUpdate.getHandshakeRetries() === null,
      JSON.stringify(domD4.window.__unoUpdate.getHandshakeRetries()));
    domD4.window.close();

    // (e) plain browser: the silent check DOES run (public endpoint,
    // pre-login) — and still shows nothing, because there is no popup.
    const domE = makePage({
      token: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    });
    await sleep(350);
    check('silent (e): plain browser checks the public endpoint (boot + entry)',
      domE.window.__fakeState.appVersionCalls === 2,
      'calls=' + domE.window.__fakeState.appVersionCalls);
    check('silent (e): plain browser sees NO popup element at all',
      !$(domE, 'app-update-pop') && !hasLaterButton(domE));
    domE.window.close();
  }

  // ------------------------------------------------ back-button history layer (back-fix-1)
  // The SPA's view switches are mirrored into history entries so the
  // Android/browser back button walks the in-app stack instead of
  // leaving from anywhere: sub-views push, popstate closes an open
  // modal first, the game demands the leave-confirm, and the root
  // takes a deliberate double press.
  {
    // ---- views, modal, profile sub-view
    const dom = makePage({ token: true });
    const w = dom.window;
    await sleep(250);
    if (shown($(dom, 'tour-modal'))) { $(dom, 'btn-tour-close').click(); await sleep(80); }
    check('hist: layer initialised after login', w.__unoHist.isInited() === true);
    check('hist: root guard entry sits on top at home',
      !!w.history.state && w.history.state.uno === 1 && w.history.state.guard === true,
      JSON.stringify(w.history.state));
    check('hist: starts on the home view', w.document.body.dataset.view === 'home');

    w.document.querySelector('.tile[data-tile="quick"]').click();
    await sleep(60);
    check('hist: opening a sub-view switches the view', w.document.body.dataset.view === 'quick');
    check('hist: opening a sub-view pushes a history state',
      !!w.history.state && w.history.state.view === 'quick' && !w.history.state.modal,
      JSON.stringify(w.history.state));
    w.history.back();
    await sleep(80);
    check('hist: popstate returns to the previous view', w.document.body.dataset.view === 'home');

    $(dom, 'profile-chip').click();
    await sleep(80);
    check('hist: opening the profile pushes a modal state',
      shown($(dom, 'profile-modal')) && !!w.history.state && w.history.state.modal === 'profile-modal',
      JSON.stringify(w.history.state));
    w.document.querySelector('#profile-menu [data-open-sub="settings"]').click();
    await sleep(60);
    check('hist: opening a profile sub-view pushes its state',
      !!w.history.state && w.history.state.sub === 'settings' &&
      !w.document.querySelector('#profile-modal .profile-sub[data-sub="settings"]').classList.contains('hidden'),
      JSON.stringify(w.history.state));
    w.history.back();
    await sleep(80);
    check('hist: popstate peels the sub-view back to the profile menu first',
      shown($(dom, 'profile-modal')) && shown($(dom, 'profile-menu')) &&
      w.document.querySelector('#profile-modal .profile-sub[data-sub="settings"]').classList.contains('hidden'));
    w.history.back();
    await sleep(80);
    check('hist: next popstate closes the modal and stays home',
      !shown($(dom, 'profile-modal')) && w.document.body.dataset.view === 'home');
    check('hist: tracked current state is back to a bare view',
      !!w.__unoHist.getCurrent() && !w.__unoHist.getCurrent().modal,
      JSON.stringify(w.__unoHist.getCurrent()));
    dom.window.close();
  }
  {
    // ---- in-game back = leave-confirm, never a silent exit
    const dom = makePage({ token: true });
    const w = dom.window;
    await sleep(200);
    if (shown($(dom, 'tour-modal'))) { $(dom, 'btn-tour-close').click(); await sleep(80); }
    const sock = w.__sockets[w.__sockets.length - 1];
    const C = (id, color, kind, value) => ({ id, color, kind, value });
    const seat = (id, isYou, cardCount) => ({
      id, name: 'P-' + id, isBot: false, ready: true, connected: true, inVoice: false,
      avatar: 0, photo: null, team: null, score: 0, cardCount, isCurrent: id === 's1', isYou: !!isYou,
    });
    const rules = { stacking: true, allWild: false, timerSec: 30 };
    const base = {
      type: 'state',
      room: { code: 'HIST42', mode: 'classic', rules, status: 'waiting', hostSeatId: 's1', roundNo: 0, quick: false, bet: 0, maxSeats: 4 },
      you: { seatId: 's1', token: 'tok1' },
      seats: [seat('s1', true, 0), seat('s2', false, 0)],
      chat: [], events: [], game: null, lastRound: null, matchWinnerSeatId: null,
    };
    sock.deliver(base);
    await sleep(60);
    check('hist: waiting snapshot lands on the room view', w.document.body.dataset.view === 'lobby');
    const playing = JSON.parse(JSON.stringify(base));
    playing.room.status = 'playing';
    playing.room.roundNo = 1;
    playing.seats = [seat('s1', true, 7), seat('s2', false, 7)];
    playing.game = {
      phase: 'playing', topCard: C('c1', 'red', 'number', 5), drawPileCount: 79, currentColor: 'red',
      isYourTurn: true, youMustPickColor: false, pendingDraw: 0, pendingKind: null,
      drewCardId: null, unoSuspect: null, direction: 1,
      yourHand: [C('h1', 'red', 'number', 3)], legalCardIds: ['h1'],
    };
    sock.deliver(playing);
    await sleep(60);
    check('hist: playing snapshot lands on the game view', w.document.body.dataset.view === 'game');
    w.history.back();
    await sleep(100);
    check('hist: back in game opens the leave-confirm', shown($(dom, 'confirm-modal')));
    check('hist: back in game does NOT leave the game view', w.document.body.dataset.view === 'game');
    $(dom, 'btn-confirm-no').click();
    await sleep(80);
    check('hist: cancelling the leave-confirm stays in the game',
      !shown($(dom, 'confirm-modal')) && w.document.body.dataset.view === 'game');
    w.history.back();
    await sleep(100);
    check('hist: a second back re-opens the leave-confirm', shown($(dom, 'confirm-modal')));
    $(dom, 'btn-confirm-yes').click();
    await sleep(100);
    check('hist: confirming the leave returns home', w.document.body.dataset.view === 'home');
    dom.window.close();
  }
  {
    // ---- root double-back: first press toasts + re-arms, second exits
    const dom = makePage({ token: true });
    const w = dom.window;
    await sleep(200);
    if (shown($(dom, 'tour-modal'))) { $(dom, 'btn-tour-close').click(); await sleep(80); }
    let backCalls = 0;
    const origBack = w.history.back.bind(w.history);
    w.history.back = () => { backCalls++; origBack(); };
    w.history.back(); // press 1
    await sleep(100);
    check('hist: first root back shows the exit-hint toast',
      [...w.document.querySelectorAll('#toasts .toast')].some((t) => t.textContent.includes('বের হতে আবার ব্যাক চাপুন')));
    check('hist: first root back re-arms on a fresh guard entry',
      !!w.history.state && w.history.state.guard === true && w.document.body.dataset.view === 'home',
      JSON.stringify(w.history.state));
    const before = backCalls;
    w.history.back(); // press 2, inside the 2s window
    await sleep(100);
    check('hist: second root back attempts the real history.back() exit',
      backCalls === before + 2, 'backCalls=' + backCalls + ' before=' + before);
    dom.window.close();
  }

  // ------------------------------------------------ turn-order bar (turn-order-bar-1)
  // The owner-approved "কার পরে কে" strip: on every game render the
  // bar lists the ACTIVE players in turn order starting from the
  // current seat, following the live direction — a Reverse re-sorts
  // it and flips the arrows, a Skip is already reflected in the
  // snapshot's current seat, and a finished player (two-winners
  // rounds) drops out of the row.
  {
    const dom = makePage({ token: true });
    const w = dom.window;
    await sleep(200);
    if (shown($(dom, 'tour-modal'))) { $(dom, 'btn-tour-close').click(); await sleep(80); }
    w.UNO_INTRO_TIMING = { shuffleMs: 30, flightMs: 10 };
    const sock = w.__sockets[w.__sockets.length - 1];
    const C = (id, color, kind, value) => ({ id, color, kind, value });
    const NAMES = { s1: 'Tanvir', s2: 'Rafi', s3: 'Sakib', s4: 'Niloy', s5: 'Joy', s6: 'Karim', s7: 'Arif', s8: 'Hasan', s9: 'Ruma', s10: 'Imran', s11: 'Lima', s12: 'Babul' };
    const mkState = (ids, currentId, over = {}) => ({
      type: 'state',
      room: { code: 'TOB123', mode: 'classic', rules: { stacking: true, allWild: false, timerSec: 30 }, status: 'playing', hostSeatId: 's1', roundNo: 1, quick: false, bet: 0, maxSeats: ids.length },
      you: { seatId: 's1', token: 'tok1' },
      seats: ids.map((id, i) => ({
        id, name: NAMES[id], isBot: id !== 's1', ready: true, connected: true, inVoice: false,
        avatar: i % 4, photo: null, team: null, score: 0, cardCount: 7,
        isCurrent: id === currentId, isYou: id === 's1', rank: null,
      })),
      chat: [], events: [], lastRound: null, matchWinnerSeatId: null,
      game: {
        phase: 'playing', topCard: C('c1', 'red', 'number', 5), drawPileCount: 79, currentColor: 'red',
        isYourTurn: currentId === 's1', youMustPickColor: false, pendingDraw: 0, pendingKind: null,
        drewCardId: null, unoSuspect: null, direction: 1, finishOrder: [],
        yourHand: [C('h1', 'red', 'number', 3)], legalCardIds: ['h1'],
        ...(over.game || {}),
      },
    });
    const bar = () => $(dom, 'turn-order-bar');
    const entries = () => [...bar().querySelectorAll('.tob-entry')];
    const orderIds = () => entries().map(e => e.dataset.seat);
    const arrows = () => [...bar().querySelectorAll('.tob-arrow')].map(a => a.textContent);

    const wait = mkState(['s1', 's2', 's3', 's4'], 's3');
    wait.room.status = 'waiting'; wait.game = null;
    sock.deliver(wait); // lobby snapshot first (round-start path)
    await sleep(50);

    // 4 players, direction +1, Sakib (s3) to play
    sock.deliver(mkState(['s1', 's2', 's3', 's4'], 's3'));
    await sleep(60);
    check('tob: bar renders in the game view', shown(bar()));
    // Sunset title row (v5.26.7, plan §6 step 6): "UNO ADDA" + ROOM
    // <code> sits above the strip. The plan names no id/class for the
    // row, so this pins the TEXT + its position before the bar, not a
    // selector — all other tob selectors below are unchanged (logic
    // untouched, IMPLEMENTATION-PLAN §1a).
    const titleRow = () => {
      const cands = [...w.document.querySelectorAll('#view-game *')]
        .filter(el => /UNO ADDA/.test(el.textContent) && /ROOM\s+TOB123/.test(el.textContent));
      cands.sort((a, b) => a.textContent.length - b.textContent.length);
      return cands[0] || null;
    };
    check('tob: sunset title row shows UNO ADDA + the room code above the strip',
      !!titleRow() && !bar().contains(titleRow()) &&
      !!(titleRow().compareDocumentPosition(bar()) & w.Node.DOCUMENT_POSITION_FOLLOWING),
      titleRow() ? titleRow().textContent.trim().slice(0, 60) : 'no title row');
    check('tob: order starts at the current player and follows direction',
      JSON.stringify(orderIds()) === JSON.stringify(['s3', 's4', 's1', 's2']), orderIds().join(','));
    check('tob: first entry is marked current with the এখন tag',
      entries()[0].classList.contains('cur') && entries()[0].querySelector('.tob-tag').textContent === 'এখন');
    check('tob: second entry carries the এরপর tag',
      entries()[1].querySelector('.tob-tag').textContent === 'এরপর');
    check('tob: names are written under the avatars',
      JSON.stringify(entries().map(e => e.querySelector('.tob-name').textContent)) ===
      JSON.stringify(['Sakib', 'Niloy', 'Tanvir', 'Rafi']),
      entries().map(e => e.querySelector('.tob-name').textContent).join(','));
    check('tob: arrows point along play (→)', arrows().length === 3 && arrows().every(a => a === '→'), arrows().join(' '));

    // Reverse: the player on the other side becomes next, arrows flip
    sock.deliver(mkState(['s1', 's2', 's3', 's4'], 's3', { game: { direction: -1 } }));
    await sleep(60);
    check('tob: after Reverse the order re-sorts the other way',
      JSON.stringify(orderIds()) === JSON.stringify(['s3', 's2', 's1', 's4']), orderIds().join(','));
    check('tob: after Reverse the arrows flip (←)', arrows().length === 3 && arrows().every(a => a === '←'), arrows().join(' '));

    // Skip: s3's Skip jumped over s4, so the next snapshot's current
    // seat is already s1 — the bar must start there, s2 actually next.
    sock.deliver(mkState(['s1', 's2', 's3', 's4'], 's1'));
    await sleep(60);
    check('tob: after a Skip the bar starts at the actual current player',
      JSON.stringify(orderIds()) === JSON.stringify(['s1', 's2', 's3', 's4']), orderIds().join(','));

    // 7 players: every entry in one row, shrunk size class
    sock.deliver(mkState(['s1', 's2', 's3', 's4', 's5', 's6', 's7'], 's5'));
    await sleep(60);
    check('tob: 7-player game renders all 7 entries', entries().length === 7, 'n=' + entries().length);
    check('tob: 7-player order wraps from the current seat',
      JSON.stringify(orderIds()) === JSON.stringify(['s5', 's6', 's7', 's1', 's2', 's3', 's4']), orderIds().join(','));
    check('tob: 7-player bar uses the shrunk (many) size class', bar().classList.contains('many'));

    // 12 players: still one row, crowd size class
    sock.deliver(mkState(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 's12'], 's12'));
    await sleep(60);
    check('tob: 12-player game renders all 12 entries', entries().length === 12, 'n=' + entries().length);
    check('tob: 12-player bar uses the crowd size class', bar().classList.contains('crowd'));

    // two winners: the rank-1 finisher is out of the rotation
    sock.deliver(mkState(['s1', 's2', 's3', 's4', 's5', 's6'], 's4', { game: { finishOrder: ['s2'] } }));
    await sleep(60);
    check('tob: finished player is excluded (two-winners)',
      JSON.stringify(orderIds()) === JSON.stringify(['s4', 's5', 's6', 's1', 's3']), orderIds().join(','));

    // round finished: the bar hides
    sock.deliver(mkState(['s1', 's2', 's3', 's4'], 's3', { game: { phase: 'finished' } }));
    await sleep(60);
    check('tob: bar hides when the round is finished', !shown(bar()));
    dom.window.close();
  }

  // ------------------------------------------------ board (board-1)
  // The discard pile is THROWN, not stacked: the snapshot carries
  // the last four discards (discardTop) and the client fans the
  // previous three under the top card at hashed poses — the same
  // pile state must render byte-identical scatter on every
  // re-render (no jitter), the top card stays first in the DOM
  // (fx flights target it), and a pre-board-1 snapshot without
  // discardTop still renders the lone top card.
  {
    const roomSrc = fs.readFileSync(path.join(PUBLIC, '..', 'src', 'room.js'), 'utf8');
    check('board: both snapshot builders ship discardTop (last 4 discards)',
      (roomSrc.match(/discardTop: g\.discard\.slice\(-4\)/g) || []).length === 2);

    const dom = makePage({ token: true });
    const w = dom.window;
    await sleep(200);
    if (shown($(dom, 'tour-modal'))) { $(dom, 'btn-tour-close').click(); await sleep(80); }
    w.UNO_INTRO_TIMING = { shuffleMs: 30, flightMs: 10 };
    const sock = w.__sockets[w.__sockets.length - 1];
    const C = (id, color, kind, value) => ({ id, color, kind, value });
    const PILE = [C('p1', 'red', 'number', 5), C('p2', 'blue', 'number', 8), C('p3', 'green', 'skip'), C('p4', 'yellow', 'draw2'), C('p5', 'red', 'number', 2)];
    const mkBoard = (n, withTop = true) => ({
      type: 'state',
      room: { code: 'BRD123', mode: 'classic', rules: { stacking: true, allWild: false, timerSec: 30 }, status: 'playing', hostSeatId: 's1', roundNo: 1, quick: false, bet: 0, maxSeats: 4 },
      you: { seatId: 's1', token: 'tok1' },
      seats: ['s1', 's2', 's3', 's4'].map((id, i) => ({
        id, name: 'P' + (i + 1), isBot: id !== 's1', ready: true, connected: true, inVoice: false,
        avatar: i % 4, photo: null, team: null, score: 0, cardCount: id === 's2' ? 6 : 7,
        isCurrent: id === 's2', isYou: id === 's1', rank: null,
      })),
      chat: [], events: [], lastRound: null, matchWinnerSeatId: null,
      game: {
        phase: 'playing', topCard: PILE[n - 1], drawPileCount: 79, currentColor: 'red',
        isYourTurn: false, youMustPickColor: false, pendingDraw: 0, pendingKind: null,
        drewCardId: null, unoSuspect: null, direction: 1, finishOrder: [],
        yourHand: [C('h1', 'red', 'number', 3)], legalCardIds: [],
        ...(withTop ? { discardTop: PILE.slice(0, n) } : {}),
      },
    });
    const pileEl = () => $(dom, 'discard-pile');
    const pileCards = () => [...pileEl().querySelectorAll('.card')];

    const wait = mkBoard(1); wait.room.status = 'waiting'; wait.game = null;
    sock.deliver(wait);
    await sleep(50);

    // opening flip only: a lone top card, no scatter yet
    sock.deliver(mkBoard(1));
    await sleep(60);
    check('board: opening flip renders the lone top card',
      pileCards().length === 1 && !pileCards()[0].classList.contains('pile-under'),
      'n=' + pileCards().length);
    check('board: top card rests at a tilt', /^rotate\(-?\d+deg\)$/.test(pileCards()[0].style.transform),
      pileCards()[0].style.transform);

    // two more cards played: the pile fans out underneath
    sock.deliver(mkBoard(3));
    await sleep(60);
    check('board: after plays the pile shows the top + 2 scattered under-cards',
      pileCards().length === 3, 'n=' + pileCards().length);
    check('board: the top card stays first in the DOM (fx target)',
      pileCards()[0].dataset.id === 'p3' && !pileCards()[0].classList.contains('pile-under'));
    check('board: under-cards carry the pile-under class and a translate+rotate pose',
      pileCards().slice(1).every(el => el.classList.contains('pile-under') &&
        /translate\(-?\d+px(?:, -?\d+px)?\) rotate\(-?\d+deg\)/.test(el.style.transform)),
      pileCards().slice(1).map(el => el.style.transform).join(' | '));

    // stability: the identical state re-renders the identical
    // scatter — same cards in the same order with the same poses
    // (the fx 'played-in' class on the top card is a one-shot
    // animation marker, not part of the scatter)
    const scatterSig = () => pileCards().map(el => el.dataset.id + '@' + el.style.transform).join('|');
    const sigBefore = scatterSig();
    sock.deliver(mkBoard(3));
    await sleep(60);
    check('board: same pile state re-renders identical scatter (no jitter)',
      scatterSig() === sigBefore, sigBefore + '  vs  ' + scatterSig());

    // the window caps at 4 cards however deep the pile gets
    sock.deliver(mkBoard(5));
    await sleep(60);
    check('board: the visible pile caps at 4 cards, newest on top',
      pileCards().length === 4 && pileCards()[0].dataset.id === 'p5', 'n=' + pileCards().length);
    check('board: under-card poses vary (a thrown look, not a neat stack)',
      new Set(pileCards().slice(1).map(el => el.style.transform)).size >= 2,
      pileCards().slice(1).map(el => el.style.transform).join(' | '));

    // a pre-board-1 snapshot (no discardTop) still renders fine
    sock.deliver(mkBoard(2, false));
    await sleep(60);
    check('board: a snapshot without discardTop renders the lone top card',
      pileCards().length === 1 && pileCards()[0].dataset.id === 'p2', 'n=' + pileCards().length);
    dom.window.close();
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
