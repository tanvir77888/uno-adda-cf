// Build 5 (v5.17 'stake-scope-fix-1') — the trimmed 15 items. Admin-side pieces
// already exist (admin app release); this suite proves the GAME side:
//   1 big-cards / 2 haptics / 3 low-data / 4 landscape / 5 swipe-play /
//   6 colorblind — client settings + rendering (jsdom + statics)
//   7 festival-table / 8 limited-modes — admin switches reach the game
//     through /api/settings and change the lobby/table
//   9 ranked season-reset — archives + clears the ladder end-to-end
//  10 account-recovery — the login-screen form lands in the admin queue
//  11 user-export — CSV/JSON carry real users (verify + close)
//  12 scheduled-notify — a scheduled notification lands in the inbox
//  13 notify-image — SW renders payload.image; inbox rows render it
//  14 segment-notify — new7 hits a new player, inactive7 does not
//  15 admin-events — active events surface via /api/settings + lobby
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond ? '' : ' — ' + String(JSON.stringify(extra) || '').slice(0, 200)));
  if (!cond) failures++;
}
function raw(method, p, body, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + p);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) } }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => { let b = null; try { b = JSON.parse(out); } catch { /* text */ } resolve({ status: res.statusCode, body: b, text: out }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const api = (method, sub, body, token) => raw(method, '/api/admin/app' + sub, body, token);
let seq = 0;
async function signup(name) {
  seq++;
  const phone = '015' + String(40000000 + seq * 211 + Math.floor(Math.random() * 90)).slice(0, 8);
  const r = await raw('POST', '/api/auth/signup', { phone, password: 'secret1', name });
  if (r.status !== 200) throw new Error('signup failed: ' + r.text);
  return { phone, token: r.body.token, profile: r.body.profile };
}

async function main() {
  // ---------------------------------------------------------- admin-app session
  // Whichever state the shared world is in: fresh (do the setup),
  // adminpass42 (admin-app suite not run yet), or brandnew99 with a
  // ~5-minute login lock (admin-app suite ran last and ended by
  // changing the pass + tripping the rate limit on purpose).
  let T = null;
  for (let attempt = 0; attempt < 20 && !T; attempt++) {
    for (const pass of ['brandnew99', 'adminpass42']) {
      const login = await api('POST', '/auth/login', { pass });
      if (login.status === 200 && login.body && login.body.token) { T = login.body.token; break; }
    }
    if (!T) {
      const setup = await api('POST', '/auth/setup', { pass: 'adminpass42' });
      if (setup.body && setup.body.token) T = setup.body.token;
    }
    if (!T) await sleep(20000); // ride out the admin-app rate-limit lock
  }
  check('admin-app session available for Build-5 verification', !!T);

  console.log('--- build5: festival + limited switches reach the game (7, 8)');
  await api('POST', '/switches', { festivalTable: true, limitedMode: true }, T);
  let r = await raw('GET', '/api/settings');
  check('settings payload: festivalTable + limitedMode ON after admin flips them',
    r.body.festivalTable === true && r.body.limitedMode === true, r.body);
  await api('POST', '/switches', { festivalTable: false, limitedMode: false }, T);
  r = await raw('GET', '/api/settings');
  check('settings payload: both OFF again (game returns to the exact old look)',
    r.body.festivalTable === false && r.body.limitedMode === false, r.body);

  console.log('--- build5: admin events surface in the game payload (15)');
  const ev = await api('POST', '/events', { name: 'Build5 উৎসব', kind: 'festival', note: 'টেস্ট ইভেন্ট', startsAt: Date.now() - 1000, endsAt: 0 }, T);
  check('admin creates an event', ev.status === 200 && typeof ev.body.id === 'number', ev.body);
  r = await raw('GET', '/api/settings');
  check('active event appears in /api/settings for the lobby',
    (r.body.events || []).some((e) => e.id === ev.body.id && e.name === 'Build5 উৎসব'), (r.body.events || []).length);
  await api('POST', '/events/toggle', { id: ev.body.id, active: false }, T);
  r = await raw('GET', '/api/settings');
  check('toggled-off event disappears from the game payload',
    !(r.body.events || []).some((e) => e.id === ev.body.id));
  await api('POST', '/events/delete', { id: ev.body.id }, T);

  console.log('--- build5: recovery form lands in the admin queue (10)');
  const U = await signup('Recovery Ruma');
  r = await raw('POST', '/api/recovery/request', { phone: U.phone, note: 'পাসওয়ার্ড ভুলে গেছি' });
  check('public recovery request accepted', r.status === 200 && r.body.ok === true, r.body);
  r = await api('GET', '/recovery', null, T);
  const queue = r.body.requests || r.body.queue || [];
  check('the request sits in the admin queue as pending',
    queue.some((q) => q.phone === U.phone && (q.status === 'pending' || !q.status)), queue.length);

  console.log('--- build5: ranked season reset end-to-end (9)');
  const RA = await signup('Ranked Rahim');
  const RB = await signup('Ranked Babul');
  await raw('POST', '/api/test/backdate', { eloMatch: { opponentPlayerId: RB.profile.playerId, won: true, kind: 'ranked' } }, RA.token);
  r = await api('GET', '/ranked', null, T);
  check('ranked ladder has the player before reset', (r.body.players || 0) >= 1, r.body);
  r = await api('POST', '/ranked/reset', {}, T);
  check('reset archives the ladder', r.status === 200 && r.body.ok === true && (r.body.archived || 0) >= 1, r.body);
  r = await api('GET', '/ranked', null, T);
  check('ladder is empty after reset + lastReset recorded', (r.body.players || 0) === 0 && !!r.body.lastReset, r.body);

  console.log('--- build5: user export (11)');
  r = await api('GET', '/export/users?format=csv', null, T);
  check('CSV export carries real users', r.status === 200 && r.text.includes(U.phone), r.text.slice(0, 80));
  r = await api('GET', '/export/users?format=json', null, T);
  const users = Array.isArray(r.body) ? r.body : (r.body.users || []);
  check('JSON export carries real users', users.some((u) => u.phone === U.phone), users.length);

  console.log('--- build5: segment targeting (14)');
  const P = await signup('Segment Sumon');
  r = await api('POST', '/notify/send', { title: 'নতুনদের জন্য', body: 'স্বাগতম', segment: 'new7' }, T);
  check('segment send accepted', r.status === 200, r.body);
  await sleep(600);
  r = await raw('GET', '/api/notifications', null, P.token);
  check('new7 segment REACHES a brand-new player',
    (r.body.notifications || []).some((n) => n.title === 'নতুনদের জন্য'), (r.body.notifications || []).length);
  await api('POST', '/notify/send', { title: 'ফিরে আসুন', body: 'মিস করছি', segment: 'inactive7' }, T);
  await sleep(600);
  r = await raw('GET', '/api/notifications', null, P.token);
  check('inactive7 segment does NOT reach an active new player',
    !(r.body.notifications || []).some((n) => n.title === 'ফিরে আসুন'));

  console.log('--- build5: scheduled notify lands in the inbox (12)');
  const sched = await api('POST', '/notify/schedule', { title: 'শিডিউলড হ্যালো', body: 'সময়মতো এসেছে', segment: 'all', sendAt: Date.now() + 35000 }, T);
  check('schedule accepted', sched.status === 200 && typeof sched.body.id === 'number', sched.body);
  let landed = false;
  for (let i = 0; i < 40 && !landed; i++) {
    await sleep(2500);
    const inbox = await raw('GET', '/api/notifications', null, P.token);
    landed = (inbox.body.notifications || []).some((n) => n.title === 'শিডিউলড হ্যালো');
  }
  check('the scheduled notification landed in the player inbox at its time', landed);

  console.log('--- build5: notify image (13, server + SW + inbox statics)');
  await api('POST', '/notify/send', { title: 'ছবিসহ নোটিশ', body: 'দেখুন', segment: 'all', imageUrl: 'https://example.test/pic.png' }, T);
  await sleep(600);
  r = await raw('GET', '/api/notifications', null, P.token);
  const imgRow = (r.body.notifications || []).find((n) => n.title === 'ছবিসহ নোটিশ');
  check('inbox row carries the image in its meta', !!imgRow && /example\.test\/pic\.png/.test(imgRow.meta || ''), imgRow && imgRow.meta);
  check('SW push handler renders payload.image', swJs.includes('options.image = data.image'));
  check('client inbox renders meta.image as an <img>', appJs.includes('inbox-img') && appJs.includes('m.image'));

  console.log('--- build5: client toggles + rendering (1, 2, 3, 5, 6)');
  check('settings markup has all four Build-5 switches',
    ['set-big-cards', 'set-haptics', 'set-low-data', 'set-colorblind'].every((id) => html.includes('id="' + id + '"')));
  check('big-cards CSS grows the hand via --hw', css.includes('body.big-cards #my-hand'));
  check('landscape pass exists for short/wide game screens', css.includes('@media (orientation: landscape) and (max-height: 520px)'));
  check('festival table CSS exists', css.includes('body.festival-table #table-scene') && html.includes('id="festival-strip"'));
  check('haptics: buzz() is settings-gated + vibrate-guarded', appJs.includes('function buzz(pattern)') && appJs.includes("typeof navigator.vibrate === 'function'"));
  check('swipe-play: touch handlers route into the tap path', appJs.includes("addEventListener('touchend'") && appJs.includes('swipeGuardUntil'));
  check('colorblind markers: shapes per colour in cardHtml', appJs.includes('cb-mark') && appJs.includes("'▲'") && appJs.includes("'◆'"));
  check('low-data: a photo is never swapped for initials (v5.26.3 hardening)',
    !appJs.includes('avatar-initials') && appJs.includes('avatar has-photo') && appJs.includes('avatar-img'));
  check('recovery form markup on the login screen', html.includes('id="recovery-phone"') && html.includes('অ্যাকাউন্ট ফিরে পেতে চাই'));
  check('lobby events + limited containers exist', html.includes('id="lobby-events"') && html.includes('id="limited-banner"'));

  console.log('--- build5: client behaviour in jsdom (7, 8, 10, 15 + toggles)');
  const store = new Map();
  const dom = new JSDOM(html, {
    url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      Object.defineProperty(window, 'localStorage', { value: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k), clear: () => store.clear(),
      } });
      window.WebSocket = class { constructor() { this.readyState = 1; setTimeout(() => this.onopen && this.onopen(), 0); } send() {} close() {} };
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      window.HTMLElement.prototype.scrollIntoView = function () {};
      window.speechSynthesis = { speak() {}, cancel() {}, getVoices: () => [] };
      window.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
      window.fetch = async (u) => {
        const url = String(u);
        const json = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
        if (url.includes('/api/settings')) return json({ announcement: '', maintenance: false, aboutText: '', festivalTable: true, limitedMode: true,
          events: [{ id: 1, name: 'ঈদ উৎসব', kind: 'festival', note: 'শুভেচ্ছা' }, { id: 2, name: 'উইকেন্ড ব্লিটজ', kind: 'limited', note: '' }] });
        if (url.includes('/api/recovery/request')) { window.__recoveryPosted = true; return json({ ok: true }); }
        if (url.includes('/api/app-version')) return json({ latestVersionCode: 4, versionName: '4.0', apkUrl: '/UnoAdda.apk', changelog: [], minVersionCode: 4, apkSha256: 'e36234a10e29dfb003315912a8bd0c4b5e6efa9c847e9186fcc72036343d8d74', web: { appVersion: '5.26.7', clientBuild: 'sunset-board-1', swCache: 'uno-adda-v50', forceReload: false } });
        if (url.includes('/api/push/vapid-public-key')) return json({ publicKey: '' });
        if (url.includes('/api/notifications/unread-count')) return json({ count: 0 });
        if (url.includes('/api/notifications')) return json({ notifications: [] });
        if (url.includes('/api/leaderboard')) return json({ entries: [] });
        if (url.includes('/api/prefs')) return json({ prefs: {} });
        return json({});
      };
    },
  });
  // Inject the app script the way the page does.
  const script = dom.window.document.createElement('script');
  script.textContent = appJs;
  dom.window.document.body.appendChild(script);
  await sleep(1200);
  const d = dom.window.document;
  check('festival ON -> body class + strip visible', d.body.classList.contains('festival-table') && !d.getElementById('festival-strip').classList.contains('hidden'));
  check('admin events render in the lobby', (d.getElementById('lobby-events').textContent || '').includes('ঈদ উৎসব'));
  check('limited mode banner shows with the limited event name',
    !d.getElementById('limited-banner').classList.contains('hidden') && d.getElementById('limited-banner').textContent.includes('উইকেন্ড ব্লিটজ'));
  const big = d.getElementById('set-big-cards');
  big.checked = true;
  big.dispatchEvent(new dom.window.Event('change'));
  const saved = JSON.parse(store.get('uno-adda-fp-settings') || '{}');
  check('big-cards toggle persists + applies the body class', saved.bigCards === true && d.body.classList.contains('big-cards'), saved);
  const cb = d.getElementById('set-colorblind');
  cb.checked = true;
  cb.dispatchEvent(new dom.window.Event('change'));
  const saved2 = JSON.parse(store.get('uno-adda-fp-settings') || '{}');
  check('colorblind toggle persists + applies the body class', saved2.colorblind === true && d.body.classList.contains('colorblind'), saved2);
  // Recovery form: open, fill, send -> confirmation state.
  d.getElementById('btn-recovery-open').click();
  d.getElementById('recovery-phone').value = U.phone;
  d.getElementById('recovery-note').value = 'টেস্ট';
  d.getElementById('btn-recovery-send').click();
  await sleep(300);
  check('recovery form posts + shows the Bengali confirmation',
    dom.window.__recoveryPosted === true && !d.getElementById('recovery-done').classList.contains('hidden'));

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : '\n' + failures + ' CHECK(S) FAILED');
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error('SUITE ERROR', e); process.exit(1); });
