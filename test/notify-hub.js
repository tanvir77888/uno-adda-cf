'use strict';
/*
 * Notify-hub tests (2026-11-23) for UNO Adda — the owner's picks:
 * two top bells, friend-request ✓/✕ in the notification centre,
 * in-game mic toggle (no voice panel in the game view), grouped
 * profile menu + profile Friends page, woven wallpaper, full push
 * wiring, the in-game DM popup, the fullscreen admin announcement
 * (every refresh while active), and the no-gate web push rule
 * (the web never asks for notification permission — owner rule).
 *
 * Server parts need BASE_URL (run-local.sh provides it, with
 * ADMIN_PHONE=01711111111). The push sender is exercised for real:
 * a local HTTP stub plays the push service and must receive the
 * encrypted POST. Client parts run in jsdom against the live server
 * (the friendroom-fit makePage pattern).
 *
 * Run: BASE_URL=http://127.0.0.1:8787 node test/notify-hub.js
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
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
let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return '017' + String(Number(stamp) + 700 + phoneSeq).padStart(8, '0');
}
async function signupOrLogin(phone, name) {
  let r = await req('POST', '/api/auth/signup', { phone, password: 'secret1', name });
  if (r.status !== 200) {
    r = await req('POST', '/api/auth/login', { phone, password: 'secret1' });
  }
  if (r.status !== 200 || !r.body.token) throw new Error('auth failed for ' + phone + ': ' + JSON.stringify(r.body));
  return { token: r.body.token, profile: r.body.profile, phone };
}
const notifsOf = async (token, kind) => {
  const r = await req('GET', '/api/notifications' + (kind ? '?kind=' + kind : ''), null, token);
  return (r.body && r.body.notifications) || [];
};

// ------------------------------------------------------------ static client surface
function staticChecks() {
  console.log('--- notify-hub: static client surface');
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  const $id = (id) => doc.getElementById(id);

  check('bells: two top bells live in the home view',
    !!$id('btn-bell-general') && !!$id('btn-bell-friends') &&
    !!$id('btn-bell-general').closest('#view-home') && !!$id('btn-bell-friends').closest('#view-home'));
  check('bells: each bell carries its own badge',
    !!$id('bell-badge-general') && !!$id('bell-badge-friends'));
  check('bells: NO summary card in the lobby body any more',
    !$id('view-home').querySelector('#summary-card'));
  check('bells: the summary card lives inside the notification centre',
    !!$id('summary-card') && !!$id('summary-card').closest('#inbox-modal'));
  check('mic: button sits in the game top bar', !!$id('btn-mic') && !!$id('btn-mic').closest('#game-topbar'));
  check('mic: NO voice panel inside the game view', !doc.querySelector('#view-game .voice-panel'));
  check('mic: the room lobby voice panel is untouched', !!doc.querySelector('#view-lobby .voice-panel'));
  check('gate: NO blocking push gate exists on web (owner rule — web never asks)',
    !$id('push-gate') && !$id('btn-push-gate-allow'));
  check('gate: appJs carries no gate machinery any more',
    !appJs.includes('showPushGate') && !appJs.includes('push-gate'));
  check('mic: the game view has its own voice-note surface, starting hidden (mic errors render in-game, not in the lobby panel)',
    !!doc.querySelector('#view-game .voice-note.game-voice-note') &&
    doc.querySelector('#view-game .voice-note.game-voice-note').classList.contains('hidden'));
  check('announce: fullscreen popup has title/body/✕/countdown',
    !!$id('announce-pop') && !!$id('announce-pop-title') && !!$id('announce-pop-body') &&
    !!$id('announce-pop-x') && !!$id('announce-count-fill') && !!$id('announce-count-sec'));
  // 3.7 fix (v5.26.4 live FAIL): the popup only ever SHOWS out of a game
  // (in-game DMs queue; flushDmQueue/dmPopPoll show it after leaving),
  // so it must NOT live inside #view-game — a hidden game view gave the
  // flushed popup a 0x0 rect at home. Body-level, all controls intact.
  check('dm-pop: popup has sender/text/reply/send/✕ and lives OUTSIDE #view-game',
    !!$id('dm-pop') && !!$id('dm-pop-name') && !!$id('dm-pop-text') && !!$id('dm-pop-in') &&
    !!$id('dm-pop-send') && !!$id('dm-pop-close') && !$id('dm-pop').closest('#view-game'));
  check('admin: announcement composer pane exists',
    !!$id('adm-a-title') && !!$id('adm-a-body') && !!$id('btn-adm-announce') && !!$id('btn-adm-announce-stop'));
  check('invite: fullscreen takeover has avatar/name/stake chips/balance/countdown/accept',
    !!$id('invite-pop') && !!$id('invite-pop-avatar') && !!$id('invite-pop-name') &&
    !!$id('invite-pop-balance') && !!$id('invite-count-fill') && !!$id('invite-count-sec') &&
    !!$id('btn-invite-accept') && !!$id('btn-invite-decline') && !!$id('invite-pop-x') &&
    !!$id('invite-stakes') && appJs.includes('renderInviteStakes') &&
    appJs.includes('[50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000]'));
  check('invite: the inviter waiting card exists',
    !!$id('invite-wait') && !!$id('invite-wait-text') && !!$id('btn-invite-cancel'));
  check('update: NO update popup markup exists any more (silent update — no modal, no "পরে")',
    !$id('app-update-pop') && !$id('app-update-changes') && !$id('btn-app-update') &&
    !$id('app-update-fallback') && !$id('app-update-fallback-link') && !$id('btn-app-update-later') &&
    ![...doc.querySelectorAll('button')].some(b => b.textContent.trim() === 'পরে'));
  check('update: manual "আপডেট দেখুন" exists in the ⋯ menu and on About',
    !!$id('btn-menu-update') && !!$id('btn-about-update'));
  check('update: client carries the silent-update machinery and no popup machinery',
    appJs.includes('checkForUpdates') && appJs.includes("postMessage({ type: 'SKIP_WAITING' })") &&
    appJs.includes('uno-build-retry') && appJs.includes('uno-update-applied') &&
    !appJs.includes('checkAppUpdate') && !appJs.includes('showAppUpdate') && !appJs.includes('hideAppUpdate') &&
    !appJs.includes('app-update-pop') && !appJs.includes('updateApp(') && !appJs.includes('forceReload'));
  check('invite: friends list + profile friends rows carry a match-invite action',
    appJs.includes('data-match-invite') && appJs.includes('data-pf-invite') && appJs.includes('sendMatchInvite'));

  const rows = [...doc.querySelectorAll('#profile-menu [data-open-sub]')].map(b => b.dataset.openSub);
  check('profile: menu rows cover friends/social/feats/replays/history/custom/sound/settings/account',
    ['friends', 'social', 'feats', 'replays', 'history', 'custom', 'sound', 'settings', 'account']
      .every(s => rows.includes(s)), rows);
  const subOf = (id) => { const el = $id(id); const sub = el && el.closest('.profile-sub'); return sub ? sub.dataset.sub : null; };
  check('profile: sound switches moved into the sound sub-view', subOf('set-sound-on') === 'sound' && subOf('set-music-on') === 'sound');
  check('profile: customize grids moved into the custom sub-view', subOf('skin-grid') === 'custom' && subOf('cover-grid') === 'custom');
  check('profile: history moved into the history sub-view', subOf('profile-history') === 'history');
  check('profile: account tools moved into the account sub-view', subOf('btn-delete-account') === 'account');
  check('profile: achievements moved into the feats sub-view', subOf('profile-achievements') === 'feats');
  check('profile: friends page container exists in the friends sub-view',
    !!$id('profile-friends') && $id('profile-friends').closest('.profile-sub').dataset.sub === 'friends');
  check('profile: identity header stays on the first screen (photo/name/stats outside any sub-view)',
    !!$id('profile-photo') && !$id('profile-photo').closest('.profile-sub') &&
    !!doc.querySelector('#profile-modal .profile-stats') && !doc.querySelector('.profile-stats').closest('.profile-sub'));
  check('wallpaper: woven texture ships in public/art', fs.existsSync(path.join(pub, 'art', 'woven.webp')));
  check('wallpaper: lobby background + profile cover use it',
    /#view-home\s*\{[^}]*woven\.webp/.test(css) && /\.cover-0\s*\{[^}]*woven\.webp/.test(css));

  const heSrc = (appJs.match(/function handleEvents\(msg\) \{[\s\S]*?\n\}/) || [''])[0];
  check('rule: handleEvents stays toast-free (game-event banners banned)', !heSrc.includes('toast('));
  check('plumbing: APP_VERSION 5.26.13 / CLIENT_BUILD sheru-house-1',
    appJs.includes("const APP_VERSION = '5.26.13'") && appJs.includes("const CLIENT_BUILD = 'sheru-house-1'"));
  dom.window.close();
}

// ------------------------------------------------------------ live server flow
async function serverChecks() {
  console.log('--- notify-hub: server flow');
  const admin = await signupOrLogin('01711111111', 'AdminBoss');
  const A = await signupOrLogin(freshPhone(), 'HubA');
  const B = await signupOrLogin(freshPhone(), 'HubB');
  const C = await signupOrLogin(freshPhone(), 'HubC');
  const D = await signupOrLogin(freshPhone(), 'HubD');
  check('setup: admin account is admin', admin.profile.isAdmin === true, admin.profile);

  // ---- app update: /api/app-version serves the wrapper contract +
  // the web block the silent auto-update compares against.
  const av = await req('GET', '/api/app-version');
  check('app-version: endpoint returns the exact JSON shape + values',
    av.status === 200 && av.body && av.body.latestVersionCode === 4 && av.body.versionName === '4.0' &&
    av.body.apkUrl === '/UnoAdda.apk' && Array.isArray(av.body.changelog) && av.body.changelog.length === 4 &&
    av.body.changelog[0] === 'অ্যাপ খোলার সময় বন্ধ হয়ে যাওয়ার সমস্যা ঠিক করা হয়েছে' &&
    av.body.changelog[1] === 'ব্যাক বাটন ঠিক করা হয়েছে — এখন ব্যাক চাপলে অ্যাপ থেকে বেরিয়ে যাবে না, আগের পেজে ফিরে যাবে' &&
    av.body.changelog[2] === 'এখন থেকে অ্যাপের ভেতর থেকেই এক চাপে আপডেট করা যাবে' &&
    av.body.changelog[3] === 'মাইক্রোফোন ও নোটিফিকেশনের অনুমতি আরও নির্ভরযোগ্যভাবে কাজ করবে' &&
    av.body.minVersionCode === 4 &&
    av.body.apkSha256 === 'e36234a10e29dfb003315912a8bd0c4b5e6efa9c847e9186fcc72036343d8d74' &&
    av.body.web && av.body.web.appVersion === '5.26.13' && av.body.web.clientBuild === 'sheru-house-1' &&
    av.body.web.swCache === 'uno-adda-v56' && av.body.web.forceReload === false,
    av.body);

  // ---- (I) announcement: publish rights, fan-out, stop
  let r = await req('POST', '/api/admin/announcement', { title: 'X', body: 'Y' }, A.token);
  check('announce: a non-admin cannot publish', r.status === 403, r.status);
  r = await req('GET', '/api/announcement', null, A.token);
  check('announce: nothing active at first', r.status === 200 && r.body.active === false, r.body);
  r = await req('POST', '/api/admin/announcement', { title: 'Hub ঘোষণা', body: 'আজ রাত ৯টায় খেলা!' }, admin.token);
  check('announce: admin publishes', r.status === 200 && r.body.ok === true && r.body.delivered >= 4, r.body);
  r = await req('GET', '/api/announcement', null, B.token);
  check('announce: clients read the active announcement',
    r.status === 200 && r.body.active === true && r.body.title === 'Hub ঘোষণা' && /৯টায়/.test(r.body.body || ''), r.body);
  const annNotifs = await notifsOf(B.token, 'announcement');
  check('announce: publishing stored an inbox entry for every player (G4)',
    annNotifs.some(n => n.title.includes('Hub ঘোষণা')), annNotifs.length);
  r = await req('GET', '/api/admin/announcement', null, admin.token);
  check('announce: admin state shows it active', r.status === 200 && r.body.active === true, r.body);
  r = await req('POST', '/api/admin/announcement/stop', {}, A.token);
  check('announce: a non-admin cannot stop it', r.status === 403, r.status);
  r = await req('POST', '/api/admin/announcement/stop', {}, admin.token);
  check('announce: admin stops it', r.status === 200 && r.body.active === false, r.body);
  r = await req('GET', '/api/announcement', null, B.token);
  check('announce: after stop, clients see nothing active', r.body.active === false, r.body);

  // ---- (B)+(G2) friend request: kind/meta, split badges, accept/decline
  const base = await req('GET', '/api/notifications/unread-count', null, B.token);
  r = await req('POST', '/api/friends/request', { playerId: B.profile.playerId }, A.token);
  check('friends: request sent', r.status === 200 && r.body.state === 'sent', r.body);
  const frNotifs = await notifsOf(B.token, 'friend_request');
  const fr = frNotifs.find(n => n.meta === String(A.profile.playerId));
  check('friends: request lands as kind=friend_request with meta=sender playerId', !!fr, frNotifs);
  const after = await req('GET', '/api/notifications/unread-count', null, B.token);
  check('bells: friend bell counts the pending request',
    after.body.friendRequests === (base.body.friendRequests || 0) + 1, after.body);
  check('bells: general bell EXCLUDES friend requests',
    after.body.general === (base.body.general || 0), { base: base.body, after: after.body });
  check('bells: total unread still counts everything',
    after.body.count === (base.body.count || 0) + 1, after.body);
  r = await req('POST', '/api/friends/accept', { playerId: A.profile.playerId }, B.token);
  check('friends: ✓ accept works via the friends API', r.status === 200, r.body);
  const afterAccept = await req('GET', '/api/notifications/unread-count', null, B.token);
  check('bells: friend badge clears after accept', afterAccept.body.friendRequests === (base.body.friendRequests || 0), afterAccept.body);
  // decline path
  await req('POST', '/api/friends/request', { playerId: B.profile.playerId }, C.token);
  const midDecline = await req('GET', '/api/notifications/unread-count', null, B.token);
  check('bells: a second request raises the friend badge again', midDecline.body.friendRequests === 1, midDecline.body);
  r = await req('POST', '/api/friends/decline', { playerId: C.profile.playerId }, B.token);
  const afterDecline = await req('GET', '/api/notifications/unread-count', null, B.token);
  check('friends: ✕ decline works and the badge clears', r.status === 200 && afterDecline.body.friendRequests === 0, afterDecline.body);

  // ---- (F) presence / last-seen in the friends API
  await req('POST', '/api/presence', {}, A.token);
  r = await req('GET', '/api/friends', null, B.token);
  const aRow = (r.body.friends || []).find(f => f.playerId === A.profile.playerId);
  check('friends: list exposes online + lastSeen',
    !!aRow && aRow.online === true && typeof aRow.lastSeen === 'number' && Math.abs(Date.now() - aRow.lastSeen) < 10000,
    aRow);

  // ---- push stub: a local HTTP server plays the push service
  const hits = [];
  const stub = http.createServer((q, s) => {
    let n = 0;
    q.on('data', (c) => { n += c.length; });
    q.on('end', () => { hits.push({ enc: q.headers['content-encoding'], len: n }); s.writeHead(201); s.end('ok'); });
  });
  await new Promise(res => stub.listen(0, '127.0.0.1', res));
  const endpoint = 'http://127.0.0.1:' + stub.address().port + '/push';
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const b64url = (buf) => Buffer.from(buf).toString('base64url');
  const keys = { p256dh: b64url(ecdh.getPublicKey(null, 'uncompressed')), auth: b64url(crypto.randomBytes(16)) };
  r = await req('POST', '/api/push/subscribe', { subscription: { endpoint, keys } }, B.token);
  check('push: B subscribes with the stub endpoint', r.status === 200 && r.body.ok === true, r.body);

  // ---- (G1) DM received -> push + inbox entry; burst dedupe
  const hitsBefore = hits.length;
  r = await req('POST', '/api/dm', { playerId: B.profile.playerId, text: 'হ্যালো বন্ধু!' }, A.token);
  check('dm: A messages B', r.status === 200, r.body);
  await sleep(600);
  const dmNotifs = await notifsOf(B.token, 'dm');
  check('dm: B gets a kind=dm inbox entry with meta=sender id',
    dmNotifs.some(n => n.meta === String(A.profile.playerId)), dmNotifs.length);
  check('push: the DM fired a real encrypted push to B\'s phone endpoint',
    hits.length > hitsBefore && hits[hits.length - 1].enc === 'aes128gcm', hits);
  r = await req('POST', '/api/dm', { playerId: B.profile.playerId, text: 'আরেকটা মেসেজ' }, A.token);
  await sleep(300);
  const dmNotifs2 = await notifsOf(B.token, 'dm');
  check('dm: a rapid follow-up in the same burst does not duplicate the notification',
    dmNotifs2.length === dmNotifs.length, { before: dmNotifs.length, after: dmNotifs2.length });

  // ---- (G3) clan chat + clan announcement pushes
  const tag = 'HB' + (Date.now() % 1000);
  r = await req('POST', '/api/clans', { name: 'Hub Clan ' + tag, tag }, A.token);
  check('clan: A creates a clan', r.status === 200 && r.body.ok === true, r.body);
  const clanId = r.body.clan.id;
  r = await req('POST', '/api/clans/join', { clanId }, B.token);
  check('clan: B joins', r.status === 200, r.body);
  const hitsBeforeClan = hits.length;
  r = await req('POST', '/api/clans/chat', { text: 'ক্ল্যানে হ্যালো!' }, A.token);
  check('clan: A posts in clan chat', r.status === 200, r.body);
  await sleep(600);
  const clanNotifs = await notifsOf(B.token, 'clan');
  check('clan: B is notified about the clan chat message',
    clanNotifs.some(n => /ক্ল্যানে হ্যালো/.test(n.body || '')), clanNotifs.map(n => n.title));
  check('push: the clan chat fired a push too', hits.length > hitsBeforeClan, hits.length);
  r = await req('POST', '/api/clans/update', { announcement: 'রবিবার ক্ল্যান ওয়ার!' }, A.token);
  check('clan: leader sets an announcement', r.status === 200, r.body);
  await sleep(300);
  const clanNotifs2 = await notifsOf(B.token, 'clan');
  check('clan: B is notified about the clan announcement',
    clanNotifs2.some(n => /ক্ল্যান ঘোষণা/.test(n.title || '') && /ক্ল্যান ওয়ার/.test(n.body || '')),
    clanNotifs2.map(n => n.title));

  // ---- (G6) tournament upcoming + reminder; (G5) start
  r = await req('POST', '/api/admin/tournaments', { name: 'Hub Upcoming Cup', startsAt: Date.now() + 30 * 60000, maxPlayers: 8, stake: 0 }, admin.token);
  check('tournament: admin creates one', r.status === 200 && !!r.body.id, r.body);
  await sleep(300);
  const tNotifs = await notifsOf(A.token, 'tournament');
  check('tournament: creating one notifies every player it is coming',
    tNotifs.some(n => /শুরু হতে যাচ্ছে/.test(n.body || '') && /Upcoming Cup/.test(n.body || '')),
    tNotifs.map(n => n.body));
  r = await req('POST', '/api/admin/tournaments', { name: 'Hub Soon Cup', startsAt: Date.now() + 10 * 60000, maxPlayers: 8, stake: 0 }, admin.token);
  const soonId = r.body.id;
  await req('POST', '/api/tournaments/' + soonId + '/register', {}, A.token);
  const beforeRemind = (await notifsOf(A.token, 'tournament')).filter(n => /শীঘ্রই/.test((n.title || '') + (n.body || ''))).length;
  await req('GET', '/api/tournaments', null, A.token);
  await sleep(300);
  const afterRemind = (await notifsOf(A.token, 'tournament')).filter(n => /শীঘ্রই/.test((n.title || '') + (n.body || ''))).length;
  check('tournament: a registered player gets the shortly-before reminder once',
    afterRemind === beforeRemind + 1, { beforeRemind, afterRemind });
  await req('GET', '/api/tournaments', null, A.token);
  await sleep(300);
  const afterRemind2 = (await notifsOf(A.token, 'tournament')).filter(n => /শীঘ্রই/.test((n.title || '') + (n.body || ''))).length;
  check('tournament: the reminder does not repeat', afterRemind2 === afterRemind, { afterRemind, afterRemind2 });

  r = await req('POST', '/api/admin/tournaments', { name: 'Hub Now Cup', startsAt: Date.now() - 1000, maxPlayers: 8, stake: 0 }, admin.token);
  const nowId = r.body.id;
  for (const u of [A, B, C, D]) {
    const rr = await req('POST', '/api/tournaments/' + nowId + '/register', {}, u.token);
    if (rr.status !== 200) throw new Error('register failed: ' + JSON.stringify(rr.body));
  }
  await req('GET', '/api/tournaments', null, A.token);
  await sleep(300);
  const startNotifs = await notifsOf(A.token, 'tournament');
  check('tournament: at start, entries are notified it started',
    startNotifs.some(n => /Tournament started/.test(n.title || '') && /Now Cup/.test(n.body || '')),
    startNotifs.map(n => n.title));

  stub.close();
  return { A, B, C, D, admin };
}

// ------------------------------------------------------------ jsdom client flow
function makePage(token, env) {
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
      if (env && env.push) {
        // Push-capable browser, permission not yet granted — drives
        // initPush() down both gate branches. matchMedia is stubbed
        // ONLY here in the test (jsdom has none); production code
        // feature-detects it as usual.
        window.Notification = {
          permission: 'default',
          requestPermission: async () => { window.__permAsked = (window.__permAsked || 0) + 1; return 'default'; },
        };
        window.PushManager = class {};
        Object.defineProperty(window.navigator, 'serviceWorker', {
          value: { register: () => Promise.resolve({}), ready: Promise.resolve(null) },
          configurable: true,
        });
        window.matchMedia = (q) => ({
          matches: !!env.standalone && /display-mode:\s*standalone/.test(q),
          media: q,
          addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
        });
      }
    },
  });
  dom.window.eval(appJs);
  return dom;
}
const $d = (dom, id) => dom.window.document.getElementById(id);
async function waitDom(dom, fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); }
  throw new Error('timeout waiting (dom): ' + label);
}

async function clientChecks(ctx) {
  console.log('--- notify-hub: jsdom client flow');
  const { A, B } = ctx;
  const dom = makePage(A.token);
  try {
    await waitDom(dom, () => !$d(dom, 'view-home').classList.contains('hidden'), 9000, 'home');
    // Boot paints the chip from the account a beat after the view
    // flips — wait for it so the click lands on a live openProfile.
    await waitDom(dom, () => $d(dom, 'profile-chip-name').textContent === A.profile.name, 9000, 'chip painted');
    const doc = dom.window.document;
    check('client: no Notification API in jsdom -> no gate element, no breakage',
      !$d(dom, 'push-gate'));

    // Owner rule (2026-11-23): the web NEVER asks for notification
    // permission — no blocking gate in a browser tab and none in the
    // installed app either. With push support stubbed in, permission
    // still 'default' and the ask counter watched, both launch modes
    // must boot to the lobby with no gate element and zero asks.
    const domTab = makePage(A.token, { push: true, standalone: false });
    try {
      await waitDom(domTab, () => !$d(domTab, 'view-home').classList.contains('hidden'), 9000, 'tab home');
      await sleep(600); // let onAppEntry/initPush settle before judging
      check('gate: plain browser tab -> no gate element, permission never asked',
        !$d(domTab, 'push-gate') && !domTab.window.__permAsked);
    } finally { domTab.window.close(); }
    const domApp = makePage(A.token, { push: true, standalone: true });
    try {
      await waitDom(domApp, () => !$d(domApp, 'view-home').classList.contains('hidden'), 9000, 'app home');
      await sleep(600);
      check('gate: installed app (standalone) -> STILL no gate on web, permission never asked',
        !$d(domApp, 'push-gate') && !domApp.window.__permAsked);
    } finally { domApp.window.close(); }
    check('client: both top bells render on the lobby', !!$d(dom, 'btn-bell-general') && !!$d(dom, 'btn-bell-friends'));

    $d(dom, 'profile-chip').click();
    await waitDom(dom, () => !$d(dom, 'profile-modal').classList.contains('hidden'), 5000, 'profile open');
    check('client: profile opens on the menu (first screen = header + rows only)',
      !$d(dom, 'profile-menu').classList.contains('hidden') &&
      [...doc.querySelectorAll('#profile-modal .profile-sub')].every(s => s.classList.contains('hidden')));
    doc.querySelector('#profile-menu [data-open-sub="friends"]').click();
    await waitDom(dom, () => {
      const sub = doc.querySelector('.profile-sub[data-sub="friends"]');
      return sub && !sub.classList.contains('hidden') && doc.querySelector('#profile-friends .pf-row');
    }, 8000, 'profile friends rows');
    const row = doc.querySelector('#profile-friends .pf-row');
    check('client: friends page lists the friend line-by-line with presence + a 💬 button',
      !!row && row.textContent.includes(B.profile.name) &&
      /(অনলাইন|আগে অ্যাক্টিভ ছিল|এখনো অনলাইন হয়নি)/.test(row.textContent) &&
      !!row.querySelector('[data-pf-dm]'), row && row.textContent);
    doc.querySelector('.profile-sub[data-sub="friends"] [data-back-sub]').click();
    check('client: back returns to the profile menu',
      !$d(dom, 'profile-menu').classList.contains('hidden') &&
      doc.querySelector('.profile-sub[data-sub="friends"]').classList.contains('hidden'));
    doc.querySelector('#profile-menu [data-open-sub="sound"]').click();
    check('client: a menu row opens its sub-view (sound switches inside)',
      !doc.querySelector('.profile-sub[data-sub="sound"]').classList.contains('hidden') &&
      !!doc.querySelector('.profile-sub[data-sub="sound"] #set-sound-on'));
    $d(dom, 'btn-profile-close').click();

    const hub = dom.window.__unoHub;
    check('client: __unoHub surface present', !!hub);
    // v5.26.9 fix #5: entry overlays are exactly-one — on a fresh
    // build the feature tour takes the slot first, and an announcement
    // called while it is up QUEUES behind it (detached from the DOM,
    // not stacked). The old code read #announce-pop straight after
    // showAnnouncement and threw null.classList whenever the tour held
    // the slot (the v5.26.10 suite crash: tour active ~1s after boot,
    // announce-pop queued + detached). Drive the queue explicitly with
    // the __unoEntryOverlays seam: the announcement must queue (not
    // stack), and dismissing the blocker — the user's ✕ on the tour —
    // must surface it with its title. hideAnnouncement likewise
    // DETACHES the pop now, so "dismissed" is read through the seam
    // (getElementById cannot see a detached node).
    const overlays = dom.window.__unoEntryOverlays;
    hub.showAnnouncement({ title: 'টেস্ট ঘোষণা', body: 'হ্যালো' });
    if (overlays && overlays.getActive() && overlays.getActive() !== 'announce-pop') {
      check('client: announcement queues behind the active entry overlay (no stacking)',
        overlays.isDetached('announce-pop') && overlays.getQueue().includes('announce-pop'),
        'active=' + overlays.getActive() + ' queue=' + JSON.stringify(overlays.getQueue()));
    }
    await waitDom(dom, () => {
      if (!overlays) return !!$d(dom, 'announce-pop');
      if (overlays.inDom('announce-pop')) return true;
      const act = overlays.getActive();
      if (act && act !== 'announce-pop') overlays.dismiss(act);
      return false;
    }, 8000, 'announcement reaches the DOM');
    check('client: announcement takeover shows with its title',
      !$d(dom, 'announce-pop').classList.contains('hidden') && $d(dom, 'announce-pop-title').textContent === 'টেস্ট ঘোষণা');
    hub.hideAnnouncement();
    check('client: ✕ dismisses the takeover',
      overlays ? !overlays.inDom('announce-pop') : $d(dom, 'announce-pop').classList.contains('hidden'));
    hub.dmPopShow({ playerId: B.profile.playerId, name: B.profile.name, lastText: 'কী করছ?' });
    check('client: the in-game DM popup shows sender + text',
      !$d(dom, 'dm-pop').classList.contains('hidden') &&
      $d(dom, 'dm-pop-name').textContent.includes(B.profile.name) &&
      $d(dom, 'dm-pop-text').textContent === 'কী করছ?');
    hub.dmPopHide();
    check('client: the DM popup hides', $d(dom, 'dm-pop').classList.contains('hidden'));
  } finally {
    dom.window.close();
  }
}

// ------------------------------------------------------------ item K: match invites
const WS_BASE = BASE.replace(/^http/, 'ws');
class RawClient {
  constructor() { this.states = []; this.errors = []; this.latest = null; this.ws = null; }
  open(p = '/ws') {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(WS_BASE + p);
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === 'state') { this.states.push(msg); this.latest = msg; }
        if (msg.type === 'error') this.errors.push(msg.message);
      });
      this.ws.on('open', res);
      this.ws.on('error', rej);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  async waitFor(pred, timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.latest && pred(this.latest)) return this.latest;
      await sleep(50);
    }
    throw new Error('timeout waiting for: ' + label + ' (errors: ' + this.errors.join('; ') + ')');
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}
async function befriend(x, y) {
  await req('POST', '/api/friends/request', { playerId: y.profile.playerId }, x.token);
  await req('POST', '/api/friends/accept', { playerId: x.profile.playerId }, y.token);
}
async function coinsOf(u) {
  const r = await req('POST', '/api/auth/login', { phone: u.phone, password: 'secret1' });
  return r.body && r.body.profile ? r.body.profile.coins : null;
}
async function drainTo(u, target) {
  let cur = await coinsOf(u);
  while (cur !== null && cur > target) {
    const step = Math.max(-250, target - cur);
    const r = await req('POST', '/api/wallet/adjust', { amount: step, reason: 'test-drain' }, u.token);
    if (r.status !== 200) break;
    cur = r.body.coins;
  }
  return cur;
}
const pendingOf = async (u) => (await req('GET', '/api/match-invite/pending', null, u.token)).body || {};

async function inviteChecks(ctx) {
  console.log('--- notify-hub: match invites (K)');
  const { A, C, D, admin } = ctx;
  const E = await signupOrLogin(freshPhone(), 'HubE');
  const F = await signupOrLogin(freshPhone(), 'HubF');
  const G = await signupOrLogin(freshPhone(), 'HubG');
  const H = await signupOrLogin(freshPhone(), 'HubH');
  const I = await signupOrLogin(freshPhone(), 'HubI');
  await befriend(C, D); await befriend(C, E); await befriend(C, F);
  await befriend(C, I); await befriend(G, D);

  // Non-friends cannot be invited.
  let r = await req('POST', '/api/match-invite', { playerId: D.profile.playerId }, A.token);
  check('K: a non-friend invite is refused', r.status === 403, r.body);

  // Offline target: the invite also lands as a notification (item G).
  r = await req('POST', '/api/match-invite', { playerId: F.profile.playerId }, C.token);
  check('K: invite to an offline friend is created', r.status === 200 && !!r.body.inviteId, r.body);
  const fNotifs = await notifsOf(F.token, 'match_invite');
  check('K: the offline friend gets a kind=match_invite notification + push record',
    fNotifs.some(n => /ম্যাচ ইনভাইট/.test(n.title || '')), fNotifs.map(n => n.title));

  // Decline: receiver sees it in pending, declines, inviter learns.
  r = await req('POST', '/api/match-invite', { playerId: D.profile.playerId }, C.token);
  const inv1 = r.body.inviteId;
  let p = await pendingOf(D);
  check('K: the receiver\'s pending shows the invite with the inviter\'s name',
    (p.incoming || []).some(i => i.id === inv1 && i.fromName === C.profile.name), p.incoming);
  await req('POST', '/api/match-invite/decline', { id: inv1 }, D.token);
  p = await pendingOf(C);
  check('K: after decline the inviter\'s outgoing shows declined',
    (p.outgoing || []).some(o => o.id === inv1 && o.status === 'declined'), p.outgoing);
  p = await pendingOf(D);
  check('K: after decline the receiver\'s incoming is empty',
    !(p.incoming || []).some(i => i.id === inv1), p.incoming);

  // Insufficient balance: receiver side. (Stake spec: valid stakes
  // are the admin tiers — 100000 is a real tier E cannot cover at
  // 400; the minimum tier is 50000, so E needs a top-up before
  // accepting.)
  await drainTo(E, 400);
  r = await req('POST', '/api/match-invite', { playerId: E.profile.playerId }, C.token);
  const invE = r.body.inviteId;
  r = await req('POST', '/api/match-invite/accept', { id: invE, stake: 100000 }, E.token);
  check('K: accept with too-big a stake for MY balance is blocked with the reason',
    r.status === 402 && r.body.insufficient === 'self' && /যথেষ্ট কয়েন নেই/.test(r.body.error || ''), r.body);
  p = await pendingOf(E);
  check('K: the blocked invite stays pending (a smaller stake can still be picked)',
    (p.incoming || []).some(i => i.id === invE), p.incoming);
  await req('POST', '/api/admin/users/adjust-coins', { phone: E.phone, amount: 50000 }, admin.token);
  r = await req('POST', '/api/match-invite/accept', { id: invE, stake: 50000 }, E.token);
  check('K: accepting at an affordable stake reserves the match',
    r.status === 200 && !!r.body.code && r.body.stake === 50000 && r.body.pot === 100000, r.body);

  // Insufficient balance: inviter side.
  await drainTo(G, 10);
  r = await req('POST', '/api/match-invite', { playerId: D.profile.playerId }, G.token);
  const invG = r.body.inviteId;
  r = await req('POST', '/api/match-invite/accept', { id: invG, stake: 50000 }, D.token);
  check('K: accept is blocked when the INVITER cannot cover the stake',
    r.status === 402 && r.body.insufficient === 'inviter', r.body);

  // Timeout: the invite expires and the inviter is told.
  r = await req('POST', '/api/match-invite', { playerId: D.profile.playerId }, C.token);
  const invT = r.body.inviteId;
  const waitMs = Math.max(0, (r.body.expiresAt || Date.now()) - Date.now()) + 1500;
  await sleep(Math.min(waitMs, 40000));
  let expiredSeen = false;
  for (let i = 0; i < 12 && !expiredSeen; i++) {
    p = await pendingOf(C);
    expiredSeen = (p.outgoing || []).some(o => o.id === invT && o.status === 'expired');
    if (!expiredSeen) await sleep(1000);
  }
  check('K: an unanswered invite expires and the inviter\'s outgoing shows it', expiredSeen, p && p.outgoing);
  const cNotifs = await notifsOf(C.token, 'notice');
  check('K: the inviter also gets an expiry notification',
    cNotifs.some(n => /সময় শেষ/.test(n.title || '')), cNotifs.map(n => n.title).slice(0, 5));

  // Happy path: jsdom receiver accepts at 50000 (the minimum tier);
  // the inviter claims their seat over raw WS; the room plays at
  // bet 50000 and the receiver's balance is UNCHANGED at match
  // start — v5.22 settles the stake server-side only at roundEnd.
  const dBefore = await coinsOf(D);
  r = await req('POST', '/api/match-invite', { playerId: D.profile.playerId }, C.token);
  const invH = r.body.inviteId;
  const page = makePage(D.token);
  try {
    await waitDom(page, () => !$d(page, 'view-home').classList.contains('hidden'), 9000, 'D home');
    await waitDom(page, () => {
      const pop = $d(page, 'invite-pop');
      return pop && !pop.classList.contains('hidden') &&
        page.window.__unoHub.getInviteShown() && page.window.__unoHub.getInviteShown().id === invH;
    }, 12000, 'fullscreen invite takeover on D');
    check('K: the receiver sees the FULLSCREEN invite takeover', true);
    check('K: the takeover shows the inviter and my balance',
      $d(page, 'invite-pop-name').textContent === C.profile.name &&
      /ব্যালেন্স/.test($d(page, 'invite-pop-balance').textContent),
      $d(page, 'invite-pop-balance').textContent);
    page.window.document.querySelector('#invite-stakes [data-stake="50000"]').click();
    check('K: the invited player picks the stake', page.window.__unoHub.getInviteStake() === 50000);
    $d(page, 'btn-invite-accept').click();
    await waitDom(page, () => $d(page, 'invite-pop').classList.contains('hidden'), 6000, 'takeover closes on accept');
    // The inviter learns from the outgoing poll and claims the seat.
    let acc = null;
    for (let i = 0; i < 20 && !acc; i++) {
      p = await pendingOf(C);
      acc = (p.outgoing || []).find(o => o.id === invH && o.status === 'accepted');
      if (!acc) await sleep(500);
    }
    check('K: the inviter\'s outgoing carries the accepted match (code + ticket)',
      !!acc && !!acc.code && !!acc.ticket && acc.stake === 50000, acc);
    const craw = new RawClient();
    await craw.open('/ws/' + acc.code);
    craw.send({ type: 'join_room', code: acc.code, ticket: acc.ticket, name: C.profile.name, avatar: 0, session: C.token });
    const st = await craw.waitFor(s => s.room && s.room.status === 'playing', 15000, 'invite match playing');
    check('K: the match starts as a live quick room at the chosen stake',
      st.room.bet === 50000 && st.room.liveKind === 'quick' && st.seats.length === 2,
      { bet: st.room.bet, liveKind: st.room.liveKind, seats: st.seats.length });
    // v5.22: no client deduction any more — the balance must still
    // be exactly what it was before the match started, even after
    // 8s of play. The server settles the stake only at roundEnd.
    let dAfter = null;
    for (let i = 0; i < 16; i++) {
      dAfter = await coinsOf(D);
      await sleep(500);
    }
    check('K: the receiver\'s balance is UNCHANGED at match start (server settles only at roundEnd)',
      dAfter === dBefore, { before: dBefore, after: dAfter });
    craw.close();
  } finally {
    page.window.close();
  }

  // BUSY RULE: H hosts a friend room, I joins, the game starts —
  // then I cannot be invited, and a pre-sent invite stops surfacing.
  r = await req('POST', '/api/match-invite', { playerId: I.profile.playerId }, C.token);
  const invB = r.body.inviteId;
  p = await pendingOf(I);
  check('K: an idle friend\'s invite surfaces normally before the match',
    (p.incoming || []).some(i => i.id === invB), p.incoming);
  const host = new RawClient();
  const guest = new RawClient();
  try {
    await host.open('/ws');
    host.send({ type: 'create_room', name: H.profile.name, avatar: 0, mode: 'classic', maxSeats: 2, rules: {}, session: H.token });
    const created = await host.waitFor(s => s.room && s.room.code, 8000, 'busy-test room created');
    const code = created.room.code;
    await guest.open('/ws/' + code);
    guest.send({ type: 'join_room', code, name: I.profile.name, avatar: 1, session: I.token });
    await guest.waitFor(s => s.seats && s.seats.length === 2, 8000, 'busy-test pair seated');
    guest.send({ type: 'set_ready', ready: true });
    host.send({ type: 'set_ready', ready: true });
    host.send({ type: 'start_game' });
    await host.waitFor(s => s.room && s.room.status === 'playing', 10000, 'busy-test game playing');
    // The room registry is fed asynchronously — poll until the
    // delivery suppression kicks in for I.
    let suppressed = false;
    for (let i = 0; i < 16 && !suppressed; i++) {
      p = await pendingOf(I);
      suppressed = !(p.incoming || []).some(i2 => i2.id === invB);
      if (!suppressed) await sleep(700);
    }
    check('K: delivery is suppressed while the target is mid-match', suppressed, p && p.incoming);
    r = await req('POST', '/api/match-invite', { playerId: I.profile.playerId }, C.token);
    check('K: BUSY — inviting a player who is in a match is rejected with the owner\'s exact message',
      r.status === 409 && r.body.busy === true &&
      r.body.error === 'এই মুহূর্তে ম্যাচে আছেন, কিছুক্ষণ পর চেষ্টা করুন।', r.body);
  } finally {
    host.close(); guest.close();
  }
}

try {
  staticChecks();
  const ctx = await serverChecks();
  await inviteChecks(ctx);
  await clientChecks(ctx);
} catch (e) {
  check('suite completed without throwing', false, e.message);
}

console.log(`\nnotify-hub: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
