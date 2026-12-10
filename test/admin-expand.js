'use strict';
/*
 * Admin app EXPANSION tests (Golden Vault rebuild, 2026-11-24):
 * reports/charts data, signups, gainers, match log, promo lifecycle
 * through the panel, grant-all, VIP toggle, admin notes, mute,
 * reset-password, per-player transactions, leaderboard control,
 * fair-play report queue actions, chat moderation, clan management,
 * app settings + maintenance, support tickets, tournament control,
 * division standings, player delete.
 *
 * Runs AFTER test/admin-app.js in run-local.sh (same world): the
 * security pass there was changed to 'brandnew99', and that suite
 * ends by tripping the login rate-limit lock — so the login below
 * polls until the lock expires (429s during a lock do not extend
 * it). Placed at the end of phase 1 so earlier suites burn most of
 * the lock down.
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

async function adminLogin() {
  // admin-app.js ends locked out (5 bad logins). Poll the CORRECT
  // pass until the lock lapses; locked attempts return 429 without
  // recording another failure.
  for (let i = 0; i < 40; i++) {
    const r = await api('POST', '/auth/login', { pass: 'brandnew99' });
    if (r.status === 200 && r.body.token) return r.body.token;
    if (r.status !== 429) throw new Error('admin login failed: ' + r.status + ' ' + r.text);
    await sleep(10000);
  }
  throw new Error('admin login still locked after polling');
}

async function main() {
  const T = await adminLogin();
  check('auth: login with the pass set by admin-app.js', !!T);

  const X1 = await signup('01799991001', 'ExpandOne');
  const X2 = await signup('01799991002', 'ExpandTwo');
  const X3 = await signup('01799991003', 'ExpandThree');
  const X4 = await signup('01799991004', 'ExpandFour');
  const X5 = await signup('01799991005', 'ExpandFive');

  // ---------------------------------------------------------- reports + charts data
  const rep = await api('GET', '/reports?days=7', null, T);
  check('reports: 7 day rows', rep.status === 200 && Array.isArray(rep.body.days) && rep.body.days.length === 7);
  check('reports: totals count the new signups', rep.body.totals.signups >= 4, 'signups=' + rep.body.totals.signups);
  check('reports: growth is cumulative and ends at >= player count', Array.isArray(rep.body.growth) && rep.body.growth[6].total >= 4);
  check('reports: economy snapshot present', rep.body.economy.totalCoins > 0 && typeof rep.body.economy.totalCoinsWon === 'number');
  const dayRow = rep.body.days[6];
  check('reports: day row shape', typeof dayRow.signups === 'number' && typeof dayRow.matches === 'number' && typeof dayRow.coinsIn === 'number' && typeof dayRow.coinsOut === 'number');

  // ---------------------------------------------------------- signups + gainers + matches
  const signups = await api('GET', '/signups', null, T);
  check('signups: today counts the new accounts', signups.body.today >= 4, 'today=' + signups.body.today);
  check('signups: list links to the new profiles', signups.body.players.some((p) => p.phone === X1.phone));
  const gainers = await api('GET', '/gainers', null, T);
  check('gainers: three boards with the week key', Array.isArray(gainers.body.today) && Array.isArray(gainers.body.week) && Array.isArray(gainers.body.allTime) && /^\d{4}-\d{2}-\d{2}$/.test(gainers.body.weekKey));
  const matches = await api('GET', '/matches?limit=5', null, T);
  check('matches: global log responds with rows array', matches.status === 200 && Array.isArray(matches.body.matches));

  // ---------------------------------------------------------- promo lifecycle (panel side)
  const promo = await api('POST', '/promo', { code: 'EXPAND1', amount: 5000, maxUses: 2, expiresInDays: 7 }, T);
  check('promo: panel creates a code', promo.status === 200 && promo.body.code === 'EXPAND1');
  const promoDup = await api('POST', '/promo', { code: 'EXPAND1', amount: 5, maxUses: 1, expiresInDays: 1 }, T);
  check('promo: duplicate code is 409', promoDup.status === 409);
  const promoList = await api('GET', '/promo', null, T);
  const listed = promoList.body.promos.find((c) => c.code === 'EXPAND1');
  check('promo: list shows it active', !!listed && listed.active === true && listed.amount === 5000);
  const redeem = await raw('POST', '/api/promo/redeem', { code: 'EXPAND1' }, X1.token);
  check('promo: player redeem pays out', redeem.status === 200 && redeem.body.coins === 1005000, JSON.stringify(redeem.body));
  const deact = await api('POST', '/promo/deactivate', { code: 'EXPAND1' }, T);
  check('promo: panel deactivates', deact.status === 200);
  const promoList2 = await api('GET', '/promo', null, T);
  check('promo: list now shows it inactive', promoList2.body.promos.find((c) => c.code === 'EXPAND1').active === false);
  const redeem2 = await raw('POST', '/api/promo/redeem', { code: 'EXPAND1' }, X2.token);
  check('promo: deactivated code refuses redeem (400)', redeem2.status === 400);

  // ---------------------------------------------------------- grant-all
  const grantNoReason = await api('POST', '/players/grant-all', { amount: 100 }, T);
  check('grant-all: reason is mandatory (400)', grantNoReason.status === 400);
  const grant = await api('POST', '/players/grant-all', { amount: 100, reason: 'expand test' }, T);
  check('grant-all: reaches every player', grant.status === 200 && grant.body.affected >= 4, 'affected=' + (grant.body && grant.body.affected));
  const x1Detail = await api('GET', '/players/' + X1.phone, null, T);
  check('grant-all: balance moved by promo + grant', x1Detail.body.player.coins === 1005100, 'coins=' + x1Detail.body.player.coins);

  // ---------------------------------------------------------- transactions view
  const tx = await api('GET', '/players/' + X1.phone + '/transactions', null, T);
  check('tx: assembled history includes the promo redeem', tx.status === 200 && tx.body.transactions.some((t) => t.kind === 'promo' && t.amount === 5000));
  check('tx: lifetime earned counter present (grant-all bumps it)', tx.body.coinsEarnedLifetime >= 100, 'earned=' + tx.body.coinsEarnedLifetime);

  // ---------------------------------------------------------- VIP toggle + note + mute
  const vipOn = await api('POST', '/players/vip', { phone: X2.phone, vip: true }, T);
  check('vip: toggle on reports isVip', vipOn.status === 200 && vipOn.body.vipManual === true && vipOn.body.isVip === true);
  const x2Login = await gameLogin(X2.phone, 'secret1');
  check('vip: game profile shows VIP', x2Login.status === 200 && x2Login.body.profile.isVip === true);
  const vipOff = await api('POST', '/players/vip', { phone: X2.phone, vip: false }, T);
  check('vip: toggle off clears it (no stat VIP)', vipOff.body.isVip === false);
  const note = await api('POST', '/players/note', { phone: X2.phone, note: 'expand note' }, T);
  check('note: saves', note.status === 200);
  const x2Detail = await api('GET', '/players/' + X2.phone, null, T);
  check('note: detail returns it', x2Detail.body.player.adminNote === 'expand note');
  const mute = await api('POST', '/players/mute', { phone: X2.phone, hours: 2 }, T);
  check('mute: sets a future mutedUntil', mute.status === 200 && mute.body.mutedUntil > Date.now());
  const unmute = await api('POST', '/players/mute', { phone: X2.phone, hours: 0 }, T);
  check('mute: zero hours unmutes', unmute.body.mutedUntil === 0);

  // ---------------------------------------------------------- reset password
  const rp = await api('POST', '/players/reset-password', { phone: X3.phone, newPassword: 'expand99' }, T);
  check('resetpw: accepted', rp.status === 200);
  const oldLogin = await gameLogin(X3.phone, 'secret1');
  check('resetpw: old password is dead', oldLogin.status === 401);
  const newLogin = await gameLogin(X3.phone, 'expand99');
  check('resetpw: new password logs in', newLogin.status === 200);
  X3.token = newLogin.body.token;

  // ---------------------------------------------------------- leaderboard control
  // v5.22: stats/match is read-only, so the board row is seeded
  // through the board's own POST, as the room reporter does.
  await raw('POST', '/api/leaderboard', { name: X1.profile.name, avatar: 0, wins: 1, coinsWon: 300 }, X1.token);
  const board = await api('GET', '/leaderboard', null, T);
  check('board: all-time + weekly shapes', Array.isArray(board.body.allTime) && board.body.weekly && Array.isArray(board.body.weekly.entries) && typeof board.body.weekly.week === 'string');
  if (board.body.allTime.length) {
    const first = board.body.allTime[0];
    const rm = await api('POST', '/leaderboard/remove', first.playerId ? { playerId: first.playerId } : { name: first.name }, T);
    check('board: remove-row accepted', rm.status === 200 && rm.body.ok === true, 'removed ' + (first.playerId || first.name));
  } else {
    check('board: remove-row accepted (empty board)', (await api('POST', '/leaderboard/remove', { name: 'Nobody' }, T)).status === 200);
  }
  const boardReset = await api('POST', '/leaderboard/reset', {}, T);
  check('board: reset accepted', boardReset.status === 200 && boardReset.body.ok === true);

  // ---------------------------------------------------------- fair-play report queue
  const rep1 = await raw('POST', '/api/report', { playerId: X2.profile.playerId, reason: 'abuse', detail: 'expand warn case' }, X1.token);
  check('fair: player report files', rep1.status === 200, 'status=' + rep1.status);
  const fair = await api('GET', '/reports/fair', null, T);
  const openRep = fair.body.reports.find((r) => r.target.phone === X2.phone && r.status === 'open');
  check('fair: queue shows the open report with names', !!openRep && openRep.reporter.name === 'ExpandOne' && openRep.target.name === 'ExpandTwo');
  check('fair: flags arrays present', Array.isArray(fair.body.flags) && Array.isArray(fair.body.flagCounts));
  const warnAct = await api('POST', '/reports/action', { id: openRep.id, action: 'warn' }, T);
  check('fair: warn action closes as actioned', warnAct.status === 200 && warnAct.body.status === 'actioned');
  const again = await api('POST', '/reports/action', { id: openRep.id, action: 'dismiss' }, T);
  check('fair: a decided report refuses more actions (409)', again.status === 409);
  const rep2 = await raw('POST', '/api/report', { playerId: X2.profile.playerId, reason: 'spam', detail: 'expand dismiss case' }, X3.token);
  const fair2 = await api('GET', '/reports/fair', null, T);
  const openRep2 = fair2.body.reports.find((r) => r.id !== openRep.id && r.target.phone === X2.phone && r.status === 'open');
  check('fair: second report queued', rep2.status === 200 && !!openRep2);
  const dismiss = await api('POST', '/reports/action', { id: openRep2.id, action: 'dismiss' }, T);
  check('fair: dismiss works', dismiss.body.status === 'dismissed');
  const rep3 = await raw('POST', '/api/report', { playerId: X3.profile.playerId, reason: 'cheating', detail: 'expand mute case' }, X2.token);
  const fair3 = await api('GET', '/reports/fair', null, T);
  const openRep3 = fair3.body.reports.find((r) => r.target.phone === X3.phone && r.status === 'open');
  check('fair: third report queued', rep3.status === 200 && !!openRep3);
  const muteAct = await api('POST', '/reports/action', { id: openRep3.id, action: 'mute', hours: 1 }, T);
  check('fair: mute action sets mutedUntil', muteAct.status === 200 && muteAct.body.mutedUntil > Date.now());
  const rep4 = await raw('POST', '/api/report', { playerId: X4.profile.playerId, reason: 'abuse', detail: 'expand ban case' }, X5.token);
  const fair4 = await api('GET', '/reports/fair', null, T);
  const openRep4 = fair4.body.reports.find((r) => r.target.phone === X4.phone && r.status === 'open');
  check('fair: fourth report queued', rep4.status === 200 && !!openRep4);
  const banAct = await api('POST', '/reports/action', { id: openRep4.id, action: 'ban' }, T);
  check('fair: ban action works', banAct.status === 200 && banAct.body.status === 'actioned');
  const x4Login = await gameLogin(X4.phone, 'secret1');
  check('fair: banned player cannot log in (403)', x4Login.status === 403);

  // ---------------------------------------------------------- chat moderation
  const chatPost = await raw('POST', '/api/chat/global', { text: 'expand chat hello' }, X2.token);
  check('chat: player posts to global chat', chatPost.status === 200, 'status=' + chatPost.status);
  const chat = await api('GET', '/chat', null, T);
  const msg = chat.body.messages.find((m) => m.text === 'expand chat hello' && m.phone === X2.phone);
  check('chat: panel sees the message', !!msg);
  const chatDel = await api('POST', '/chat/delete', { id: msg.id }, T);
  check('chat: panel deletes it', chatDel.status === 200);
  const chat2 = await api('GET', '/chat', null, T);
  check('chat: message is gone', !chat2.body.messages.some((m) => m.id === msg.id));

  // ---------------------------------------------------------- clan management
  const clanCreate = await raw('POST', '/api/clans', { name: 'Expand Clan', tag: 'EXP' }, X3.token);
  check('clan: player creates a clan', clanCreate.status === 200, 'status=' + clanCreate.status + ' ' + clanCreate.text.slice(0, 120));
  const clans = await api('GET', '/clans', null, T);
  const clan = clans.body.clans.find((c) => c.name === 'Expand Clan');
  check('clan: panel lists it with members + treasury', !!clan && clan.members >= 1 && typeof clan.treasury === 'number');
  const clanDetail = await api('GET', '/clans/' + clan.id, null, T);
  check('clan: detail has leader + members + messages', clanDetail.body.clan.leaderPhone === X3.phone && clanDetail.body.members.some((m) => m.phone === X3.phone) && Array.isArray(clanDetail.body.messages));
  const dissolve = await api('POST', '/clans/dissolve', { id: clan.id }, T);
  check('clan: dissolve accepted', dissolve.status === 200);
  const clans2 = await api('GET', '/clans', null, T);
  check('clan: dissolved clan is gone', !clans2.body.clans.some((c) => c.id === clan.id));

  // ---------------------------------------------------------- settings + maintenance
  const settings0 = await api('GET', '/settings', null, T);
  check('settings: readable', settings0.status === 200 && typeof settings0.body.aboutText === 'string' && typeof settings0.body.maintenance === 'boolean');
  await api('POST', '/settings', { maintenance: true, announcement: 'expand lobby note', aboutText: 'Expand about text' }, T);
  const pubSettings = await raw('GET', '/api/settings');
  check('settings: maintenance reaches the game', pubSettings.body.maintenance === true);
  check('settings: lobby announcement reaches the game', pubSettings.body.announcement === 'expand lobby note');
  const settings1 = await api('GET', '/settings', null, T);
  check('settings: about text saved', settings1.body.aboutText === 'Expand about text');
  await api('POST', '/settings', { maintenance: false, announcement: '' }, T);
  const pubSettings2 = await raw('GET', '/api/settings');
  check('settings: maintenance switched back off', pubSettings2.body.maintenance === false);

  // ---------------------------------------------------------- support tickets
  const ticket = await raw('POST', '/api/support', { kind: 'ticket', subject: 'expand help', body: 'need help please' }, X2.token);
  check('support: player files a ticket', ticket.status === 200, 'status=' + ticket.status);
  const tickets = await api('GET', '/support', null, T);
  const myTicket = tickets.body.tickets.find((t) => t.subject === 'expand help' && t.phone === X2.phone);
  check('support: panel lists it open', !!myTicket && myTicket.status === 'open' && myTicket.body === 'need help please');
  const reply = await api('POST', '/support/reply', { id: myTicket.id, reply: 'fixed it', status: 'closed' }, T);
  check('support: reply accepted', reply.status === 200);
  const tickets2 = await api('GET', '/support', null, T);
  const closed = tickets2.body.tickets.find((t) => t.id === myTicket.id);
  check('support: ticket shows closed with the reply', closed.status === 'closed' && closed.reply === 'fixed it');

  // ---------------------------------------------------------- tournaments (panel)
  const cup = await api('POST', '/tournaments', { name: 'Expand Cup', startsAt: Date.now() + 3600000, maxPlayers: 8, stake: 0 }, T);
  check('tournament: panel creates', cup.status === 200 && typeof cup.body.id === 'number');
  const cups = await api('GET', '/tournaments', null, T);
  check('tournament: list shows it open', cups.body.tournaments.some((t) => t.id === cup.body.id && t.status === 'open'));
  const cupDetail = await api('GET', '/tournaments/' + cup.body.id, null, T);
  check('tournament: detail has entries + matches arrays', Array.isArray(cupDetail.body.entries) && Array.isArray(cupDetail.body.matches));
  const cupStart = await api('POST', '/tournaments/start', { id: cup.body.id }, T);
  check('tournament: start with no entries stays open', cupStart.status === 200 && cupStart.body.status === 'open', JSON.stringify(cupStart.body));
  const cupCancel = await api('POST', '/tournaments/cancel', { id: cup.body.id }, T);
  check('tournament: cancel accepted', cupCancel.status === 200);
  const cupDetail2 = await api('GET', '/tournaments/' + cup.body.id, null, T);
  check('tournament: status is cancelled', cupDetail2.body.tournament.status === 'cancelled');

  // ---------------------------------------------------------- division standings + lucky draw
  const standings = await api('GET', '/division/standings', null, T);
  check('standings: season + rows shape', standings.status === 200 && standings.body.season.id >= 1 && Array.isArray(standings.body.standings));
  const lucky = await api('POST', '/lucky-draw', {}, T);
  check('lucky: draw runs (or already done this week)', lucky.status === 200 || lucky.status === 409, 'status=' + lucky.status);
  if (lucky.status === 200) check('lucky: winners array shape', Array.isArray(lucky.body.winners));

  // ---------------------------------------------------------- delete player + owner guard
  const del = await api('POST', '/players/delete', { phone: X5.phone }, T);
  check('delete: panel deletes a player', del.status === 200);
  const gone = await api('GET', '/players/' + X5.phone, null, T);
  check('delete: detail is 404 afterwards', gone.status === 404);
  const ownerRow = await api('GET', '/players/01711111111', null, T);
  if (ownerRow.status === 200) {
    const delOwner = await api('POST', '/players/delete', { phone: '01711111111' }, T);
    check('delete: the owner account is protected (400)', delOwner.status === 400);
  } else {
    check('delete: owner account not present in this world (skip guard)', true);
  }

  // ---------------------------------------------------------- audit trail for the new actions
  const audit = await api('GET', '/audit', null, T);
  const actions = new Set(audit.body.audit.map((a) => a.action));
  for (const want of ['app-promo-create', 'app-promo-deactivate', 'app-grant-all', 'app-vip-on', 'app-player-note',
    'app-mute', 'app-reset-password', 'app-report-warn', 'app-report-dismiss', 'app-chat-delete',
    'app-clan-dissolve', 'app-settings', 'app-support-reply', 'app-tournament-create', 'app-delete-user']) {
    check('audit: row exists for ' + want, actions.has(want));
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
