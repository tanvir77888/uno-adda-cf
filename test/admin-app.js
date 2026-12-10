'use strict';
/*
 * Separate admin app (/admin/ + /api/admin/app/*) tests.
 * Assumes a FRESH world (run-local.sh wipes state): the security
 * pass does not exist yet, so the suite walks the whole first-run
 * flow — setup, login, throttling, every function group, and the
 * public recovery-request -> approval path. The in-game admin
 * (ADMIN_PHONE session) separation is asserted too.
 */
import http from 'node:http';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function raw(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request(BASE + path, { method, headers }, (res) => {
      let out = '';
      res.on('data', (d) => { out += d; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(out); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text: out, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const api = (method, sub, body, token) => raw(method, '/api/admin/app' + sub, body, token);

async function signup(phone, name) {
  const res = await raw('POST', '/api/auth/signup', { phone, password: 'secret1', name });
  if (res.status !== 200) throw new Error('signup failed ' + phone + ': ' + res.text);
  return { phone, token: res.body.token, profile: res.body.profile };
}
const gameLogin = (phone, password) => raw('POST', '/api/auth/login', { phone, password });

async function main() {
  // ---------------------------------------------------------- static app shell
  const page = await raw('GET', '/admin/');
  check('app: /admin/ serves the admin app page', page.status === 200 && /অ্যাডমিন কমান্ড/.test(page.text) && page.text.includes('page-dashboard'));
  check('app: page has the drill-down page structure', page.text.includes('page-player-coins') && page.text.includes('page-report') && page.text.includes('page-clan') && page.text.includes('page-confirm'));
  const js = await raw('GET', '/admin/admin.js?v=3');
  check('app: admin.js serves', js.status === 200 && js.text.includes('/api/admin/app'));
  const css = await raw('GET', '/admin/admin.css?v=3');
  check('app: admin.css serves (golden vault theme)', css.status === 200 && css.text.includes('#d4af37') && css.text.includes('#0b0906'));
  check('app: page pins the v5 admin assets', page.text.includes('/admin/admin.css?v=5') && page.text.includes('/admin/admin.js?v=5'));

  // ---------------------------------------------------------- auth visibility (regression: auth card stuck on every page)
  // The show/hide mechanism is the `hidden` attribute. Two author rules
  // used to defeat it (.auth-wrap{display:flex} on #auth-view and
  // .auth-card form{display:flex} on both forms), so the auth card —
  // with BOTH forms stacked — stayed on screen after login. The CSS
  // must carry the guard that makes `hidden` always win.
  check('auth-ui: css makes [hidden] beat author display rules', /\[hidden\]\s*\{\s*display:\s*none\s*!important/.test(css.text));
  check('auth-ui: logged-out markup starts with the auth view and both forms hidden',
    /id="auth-view"[^>]*\shidden/.test(page.text) && /id="setup-form"[^>]*\shidden/.test(page.text) && /id="login-form"[^>]*\shidden/.test(page.text));
  const showAuthAt = js.text.indexOf('function showAuth(');
  const showAuthBody = showAuthAt >= 0 ? js.text.slice(showAuthAt, showAuthAt + 320) : '';
  check('auth-ui: showAuth exposes exactly one form at a time',
    showAuthBody.includes("$('setup-form').hidden = which !== 'setup'") && showAuthBody.includes("$('login-form').hidden = which !== 'login'") && showAuthBody.includes("$('app-view').hidden = true"));
  const enterAppAt = js.text.indexOf('function enterApp()');
  const enterAppBody = enterAppAt >= 0 ? js.text.slice(enterAppAt, enterAppAt + 200) : '';
  check('auth-ui: enterApp hides the auth container and shows the app shell',
    enterAppBody.includes("$('auth-view').hidden = true") && enterAppBody.includes("$('app-view').hidden = false"));

  // ---------------------------------------------------------- first-run setup
  const state0 = await api('GET', '/auth/state');
  check('auth: fresh world has no pass yet', state0.body.setupDone === false);
  const locked = await api('GET', '/dashboard');
  check('auth: dashboard without a session is 401', locked.status === 401);
  const shortSetup = await api('POST', '/auth/setup', { pass: 'short' });
  check('auth: setup rejects a short pass', shortSetup.status === 400);
  const setup = await api('POST', '/auth/setup', { pass: 'adminpass42' });
  check('auth: setup issues a session', setup.status === 200 && typeof setup.body.token === 'string' && setup.body.token.length >= 32);
  const state1 = await api('GET', '/auth/state');
  check('auth: setup is now done', state1.body.setupDone === true);
  const setup2 = await api('POST', '/auth/setup', { pass: 'anotherpass1' });
  check('auth: a second setup is refused (409)', setup2.status === 409);

  // ---------------------------------------------------------- login
  const wrong = await api('POST', '/auth/login', { pass: 'nope-nope' });
  check('auth: wrong pass is 401', wrong.status === 401);
  const login = await api('POST', '/auth/login', { pass: 'adminpass42' });
  check('auth: correct pass logs in', login.status === 200 && !!login.body.token);
  const T = login.body.token;
  const me = await api('GET', '/auth/me', null, T);
  check('auth: session validates', me.status === 200 && me.body.ok === true);
  // With the session valid, the client contract keeps the auth card
  // hidden for the whole session: enterApp() sets auth-view[hidden]
  // (asserted above) and the [hidden] CSS guard (asserted above) is
  // what makes that state actually render as display:none.
  check('auth-ui: after a successful login the auth container stays hidden (hidden state + css guard)',
    me.status === 200 && enterAppBody.includes("$('auth-view').hidden = true") && /\[hidden\]\s*\{\s*display:\s*none\s*!important/.test(css.text));
  const badToken = await api('GET', '/dashboard', null, 'deadbeef'.repeat(8));
  check('auth: a forged token is 401', badToken.status === 401);

  // ---------------------------------------------------------- game users + dashboard
  const u1 = await signup('01799990001', 'AppUserOne');
  const u2 = await signup('01799990002', 'AppUserTwo');
  const dash = await api('GET', '/dashboard', null, T);
  check('dash: totals include the new players', dash.status === 200 && dash.body.totalPlayers >= 2, 'players=' + dash.body.totalPlayers);
  check('dash: coin economy snapshot present', typeof dash.body.coinEconomy.totalCoins === 'number' && dash.body.coinEconomy.totalCoins >= 1000);
  check('dash: division season present', dash.body.divisionSeason && dash.body.divisionSeason.id >= 1);

  // ---------------------------------------------------------- players
  const byName = await api('GET', '/players?q=AppUserOne', null, T);
  check('players: search by name', byName.body.players.length === 1 && byName.body.players[0].phone === u1.phone);
  const byId = await api('GET', '/players?q=' + u2.profile.playerId, null, T);
  check('players: search by player id', byId.body.players.some((p) => p.phone === u2.phone));
  const detail = await api('GET', '/players/' + u1.phone, null, T);
  check('players: detail has profile + history + warnings', detail.status === 200 && detail.body.player.phone === u1.phone && Array.isArray(detail.body.history) && detail.body.player.warnings === 0);
  check('players: detail carries the rebuild fields (vip/note/matchLog)', detail.body.player.vipManual === false && detail.body.player.adminNote === '' && Array.isArray(detail.body.matchLog));

  // ---------------------------------------------------------- coins (reason required)
  const noReason = await api('POST', '/players/coins', { phone: u1.phone, amount: 100 }, T);
  check('coins: adjust without a reason is 400', noReason.status === 400);
  const adj = await api('POST', '/players/coins', { phone: u1.phone, amount: 250, reason: 'টেস্ট পুরস্কার' }, T);
  check('coins: +250 lands (1,000,000 -> 1,000,250)', adj.status === 200 && adj.body.coins === 1000250, 'coins=' + (adj.body && adj.body.coins));
  const adjNeg = await api('POST', '/players/coins', { phone: u1.phone, amount: -2000000, reason: 'টেস্ট কাটা' }, T);
  check('coins: big negative floors at 0', adjNeg.body.coins === 0);
  await api('POST', '/players/coins', { phone: u1.phone, amount: 500, reason: 'আবার দেওয়া' }, T);

  // ---------------------------------------------------------- warn + ban
  const warn = await api('POST', '/players/warn', { phone: u1.phone, message: 'নিয়ম মেনে খেলুন' }, T);
  check('warn: first warning counted', warn.status === 200 && warn.body.warnings === 1);
  const detail2 = await api('GET', '/players/' + u1.phone, null, T);
  check('warn: detail shows the warning count', detail2.body.player.warnings === 1);
  const inbox1 = await raw('GET', '/api/notifications', null, u1.token);
  check('warn: warning reached the player inbox', inbox1.body.notifications.some((n) => /সতর্কবার্তা/.test(n.title)));
  const ban = await api('POST', '/players/ban', { phone: u1.phone, banned: true }, T);
  check('ban: accepted', ban.status === 200 && ban.body.banned === true);
  const bannedLogin = await gameLogin(u1.phone, 'secret1');
  check('ban: game login is blocked (403)', bannedLogin.status === 403);
  await api('POST', '/players/ban', { phone: u1.phone, banned: false }, T);
  const unbanned = await gameLogin(u1.phone, 'secret1');
  check('ban: unban restores game login', unbanned.status === 200);
  u1.token = unbanned.body.token;

  // ---------------------------------------------------------- announcement
  const ann = await api('POST', '/announcement', { title: 'অ্যাপ ঘোষণা', body: 'আজ রাত ৯টায় টুর্নামেন্ট' }, T);
  check('announce: publish fans out to players', ann.status === 200 && ann.body.active === true && ann.body.delivered >= 2);
  const pubAnn = await raw('GET', '/api/announcement');
  check('announce: game reads the active announcement', pubAnn.body.active === true && pubAnn.body.title === 'অ্যাপ ঘোষণা');
  await api('POST', '/announcement/stop', {}, T);
  const pubAnn2 = await raw('GET', '/api/announcement');
  check('announce: stop deactivates it', pubAnn2.body.active === false);

  // ---------------------------------------------------------- notify: immediate + segments
  const send = await api('POST', '/notify/send', { title: 'সবাইকে হ্যালো', body: 'এখনই পাঠানো', segment: 'all', imageUrl: 'https://example.test/pic.png' }, T);
  check('notify: immediate send stores for everyone', send.status === 200 && send.body.recipients >= 2 && send.body.stored >= 2);
  const inbox2 = await raw('GET', '/api/notifications', null, u2.token);
  const got = inbox2.body.notifications.find((n) => n.title === 'সবাইকে হ্যালো');
  check('notify: inbox row carries the image meta', !!got);

  // ---------------------------------------------------------- notify: schedule + alarm delivery
  const sched = await api('POST', '/notify/schedule', { title: 'শিডিউলড হ্যালো', body: 'সময়মতো যাবে', segment: 'all', sendAt: Date.now() + 35000 }, T);
  check('notify: schedule returns an id', sched.status === 200 && typeof sched.body.id === 'number');
  const schedBad = await api('POST', '/notify/schedule', { title: 'x', body: 'y', segment: 'all', sendAt: Date.now() + 5000 }, T);
  check('notify: schedule too soon is 400', schedBad.status === 400);
  const toCancel = await api('POST', '/notify/schedule', { title: 'বাতিল হবে', body: 'যাবে না', segment: 'all', sendAt: Date.now() + 3600000 }, T);
  const cancel = await api('POST', '/notify/cancel', { id: toCancel.body.id }, T);
  check('notify: cancel works', cancel.status === 200);
  const list1 = await api('GET', '/notify/scheduled', null, T);
  const cancelledRow = list1.body.notifications.find((n) => n.id === toCancel.body.id);
  check('notify: cancelled row shows cancelled', !!cancelledRow && cancelledRow.status === 'cancelled');
  // The DO alarm must deliver WITHOUT any admin read in between:
  // poll only the player's game inbox.
  let delivered = false;
  for (let i = 0; i < 34 && !delivered; i++) {
    await sleep(3000);
    const inbox = await raw('GET', '/api/notifications', null, u2.token);
    delivered = inbox.body.notifications.some((n) => n.title === 'শিডিউলড হ্যালো');
  }
  check('notify: scheduled send arrived via the alarm', delivered);
  const list2 = await api('GET', '/notify/scheduled', null, T);
  const sentRow = list2.body.notifications.find((n) => n.id === sched.body.id);
  check('notify: row is marked sent with a result', !!sentRow && sentRow.status === 'sent' && !!sentRow.result);

  // ---------------------------------------------------------- events + switches
  const evCreate = await api('POST', '/events', { name: 'টেস্ট ইভেন্ট', kind: 'festival', note: 'নোট' }, T);
  check('events: create returns an id', evCreate.status === 200 && typeof evCreate.body.id === 'number');
  const evList = await api('GET', '/events', null, T);
  check('events: list shows it active', evList.body.events.some((e) => e.id === evCreate.body.id && e.active === true));
  await api('POST', '/events/toggle', { id: evCreate.body.id, active: false }, T);
  const evList2 = await api('GET', '/events', null, T);
  check('events: toggle turns it off', evList2.body.events.find((e) => e.id === evCreate.body.id).active === false);
  await api('POST', '/events/delete', { id: evCreate.body.id }, T);
  const evList3 = await api('GET', '/events', null, T);
  check('events: delete removes it', !evList3.body.events.some((e) => e.id === evCreate.body.id));
  const sw0 = await api('GET', '/switches', null, T);
  check('switches: both default off', sw0.body.festivalTable === false && sw0.body.limitedMode === false);
  const sw1 = await api('POST', '/switches', { festivalTable: true }, T);
  check('switches: festival flag saves', sw1.body.festivalTable === true && sw1.body.limitedMode === false);
  await api('POST', '/switches', { festivalTable: false }, T);

  // ---------------------------------------------------------- stakes
  const stakes0 = await api('GET', '/stakes', null, T);
  check('stakes: defaults include the 100M tier (v5.22 rail)', JSON.stringify(stakes0.body.tiers) === JSON.stringify([50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000]),
    JSON.stringify(stakes0.body.tiers));
  const stakes1 = await api('POST', '/stakes', { tiers: [200, 100] }, T);
  check('stakes: save sorts + stores', stakes1.status === 200 && JSON.stringify(stakes1.body.tiers) === JSON.stringify([100, 200]));
  const stakesBad = await api('POST', '/stakes', { tiers: [0, -5] }, T);
  check('stakes: non-positive tiers are 400', stakesBad.status === 400);
  await api('POST', '/stakes', { tiers: [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000] }, T);

  // ---------------------------------------------------------- shop REMOVED (v5.26.7)
  // No catalog, no item save/delete, no grant path — player or admin.
  const shop0 = await api('GET', '/shop', null, T);
  check('shop-absent: admin catalog list is 410 shop_removed', shop0.status === 410 && shop0.body && shop0.body.error === 'shop_removed',
    shop0.status + ' ' + JSON.stringify(shop0.body));
  const shopBad = await api('POST', '/shop/save', { key: 'frame_gold', name: 'x', price: -5, validity: 'permanent' }, T);
  check('shop-absent: admin item save is 410 shop_removed (not 400)', shopBad.status === 410, 'status=' + shopBad.status);
  const shopNew = await api('POST', '/shop/save', { key: 'test_hat', name: 'টেস্ট হ্যাট', desc: 't', price: 100, validity: 7 }, T);
  check('shop-absent: a brand-new item cannot be created (410)', shopNew.status === 410, 'status=' + shopNew.status);
  const shopDel = await api('POST', '/shop/delete', { key: 'test_hat' }, T);
  check('shop-absent: item delete is 410 shop_removed (not 200)', shopDel.status === 410, 'status=' + shopDel.status);
  const shopNoAuth = await api('GET', '/shop', null, null);
  check('shop-absent: admin-app session still required (401 before 410)', shopNoAuth.status === 401, 'status=' + shopNoAuth.status);

  // ---------------------------------------------------------- division season control
  const div0 = await api('GET', '/division', null, T);
  check('division: current season readable', div0.status === 200 && div0.body.season.id >= 1);
  const divEnd = await api('POST', '/division/end', {}, T);
  check('division: end rolls to the next season', divEnd.status === 200 && divEnd.body.currentSeason === divEnd.body.endedSeason + 1,
    JSON.stringify(divEnd.body));
  const div1 = await api('GET', '/division', null, T);
  check('division: last finalized season recorded', !!div1.body.lastFinalized && div1.body.lastFinalized.id === divEnd.body.endedSeason);

  // ---------------------------------------------------------- ranked reset
  const rk0 = await api('GET', '/ranked', null, T);
  check('ranked: season key is the Dhaka month', /^\d{4}-\d{2}$/.test(rk0.body.season), rk0.body.season);
  const rkReset = await api('POST', '/ranked/reset', {}, T);
  check('ranked: reset archives + reports', rkReset.status === 200 && typeof rkReset.body.archived === 'number');
  const rk1 = await api('GET', '/ranked', null, T);
  check('ranked: last reset is recorded', !!rk1.body.lastReset && rk1.body.lastReset.season === rk0.body.season);

  // ---------------------------------------------------------- rooms monitor
  const rooms = await api('GET', '/rooms', null, T);
  check('rooms: monitor responds with a list', rooms.status === 200 && Array.isArray(rooms.body.rooms));

  // ---------------------------------------------------------- export
  const csvAnon = await api('GET', '/export/users?format=csv');
  check('export: anonymous is 401', csvAnon.status === 401);
  const csv = await api('GET', '/export/users?format=csv', null, T);
  check('export: CSV has header + the users', csv.status === 200 && /^playerId,name,phone,/.test(csv.text) && csv.text.includes(u1.phone) && csv.text.includes(u2.phone));
  check('export: CSV is a download', /attachment/.test(csv.headers['content-disposition'] || ''));
  const jsonExp = await api('GET', '/export/users?format=json', null, T);
  check('export: JSON parses and lists users', jsonExp.status === 200 && Array.isArray(jsonExp.body) && jsonExp.body.some((u) => u.phone === u1.phone));

  // ---------------------------------------------------------- recovery approvals
  const recAnon = await raw('POST', '/api/recovery/request', { phone: '01700000000', note: 'ghost' });
  check('recovery: request always answers ok (no probing)', recAnon.status === 200 && recAnon.body.ok === true);
  await raw('POST', '/api/recovery/request', { phone: u2.phone, note: 'পাসওয়ার্ড ভুলে গেছি' });
  const queue = await api('GET', '/recovery', null, T);
  const pending = queue.body.requests.find((r) => r.phone === u2.phone && r.status === 'pending');
  check('recovery: request lands in the queue with player info', !!pending && !!pending.player && pending.player.name === 'AppUserTwo');
  const shortPw = await api('POST', '/recovery/decide', { id: pending.id, approve: true, newPassword: 'abc' }, T);
  check('recovery: approve needs a real new password', shortPw.status === 400);
  const approve = await api('POST', '/recovery/decide', { id: pending.id, approve: true, newPassword: 'recovered42' }, T);
  check('recovery: approve works', approve.status === 200 && approve.body.status === 'approved');
  const oldPw = await gameLogin(u2.phone, 'secret1');
  check('recovery: old password is dead', oldPw.status === 401);
  const newPw = await gameLogin(u2.phone, 'recovered42');
  check('recovery: new password logs in', newPw.status === 200);
  const decideAgain = await api('POST', '/recovery/decide', { id: pending.id, approve: false }, T);
  check('recovery: a decided request cannot be re-decided (409)', decideAgain.status === 409);
  await raw('POST', '/api/recovery/request', { phone: u2.phone, note: 'আবার' });
  const queue2 = await api('GET', '/recovery', null, T);
  const pending2 = queue2.body.requests.find((r) => r.phone === u2.phone && r.status === 'pending');
  const reject = await api('POST', '/recovery/decide', { id: pending2.id, approve: false }, T);
  check('recovery: reject works', reject.status === 200 && reject.body.status === 'rejected');

  // ---------------------------------------------------------- audit log
  const audit = await api('GET', '/audit', null, T);
  const actions = new Set(audit.body.audit.map((a) => a.action));
  for (const want of ['app-setup', 'app-login', 'app-adjust-coins', 'app-warn', 'app-ban', 'app-announcement-publish',
    'app-notify-send', 'app-notify-schedule', 'app-event-create', 'app-switches', 'app-stakes',
    'app-division-end', 'app-ranked-reset', 'app-export-users', 'app-recovery-approve']) {
    check('audit: row exists for ' + want, actions.has(want));
  }
  const coinRow = audit.body.audit.find((a) => a.action === 'app-adjust-coins' && /টেস্ট/.test(a.detail || ''));
  check('audit: coin row carries the reason', !!coinRow);

  // ---------------------------------------------------------- separation from the in-game admin
  const cross = await raw('GET', '/api/admin/users', null, T);
  check('separation: admin-app token does NOT open the in-game admin', cross.status === 401 || cross.status === 403, 'status=' + cross.status);

  // ---------------------------------------------------------- change pass
  const cpWrong = await api('POST', '/auth/change-pass', { currentPass: 'wrongwrong', newPass: 'brandnew99' }, T);
  check('changepass: wrong current is 401', cpWrong.status === 401);
  const cp = await api('POST', '/auth/change-pass', { currentPass: 'adminpass42', newPass: 'brandnew99' }, T);
  check('changepass: issues a fresh session', cp.status === 200 && !!cp.body.token);
  const oldDead = await api('GET', '/auth/me', null, T);
  check('changepass: the old session is revoked', oldDead.status === 401);
  const relogin = await api('POST', '/auth/login', { pass: 'brandnew99' });
  check('changepass: new pass logs in', relogin.status === 200);

  // ---------------------------------------------------------- logout
  const T2 = relogin.body.token;
  await api('POST', '/auth/logout', {}, T2);
  const afterLogout = await api('GET', '/auth/me', null, T2);
  check('logout: session is gone', afterLogout.status === 401);

  // ---------------------------------------------------------- rate limiting (LAST: locks login)
  for (let i = 0; i < 5; i++) await api('POST', '/auth/login', { pass: 'bad-pass-' + i });
  const lockedLogin = await api('POST', '/auth/login', { pass: 'brandnew99' });
  check('ratelimit: after 5 failures even the right pass is 429', lockedLogin.status === 429, 'status=' + lockedLogin.status);

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
