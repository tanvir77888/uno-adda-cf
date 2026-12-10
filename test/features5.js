'use strict';
/*
 * Feature-picks release tests (owner form picks, 115 features).
 * API-level coverage per section against the running Worker
 * (BASE_URL, see test/run-local.sh), plus file-based client checks
 * (new UI ids, the __unoPicks surface, and the in-app QR encoder
 * driven through a stub canvas). The QR encoder is additionally
 * verified offline against a reference implementation + jsQR.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra !== undefined && !cond ? ' — ' + JSON.stringify(extra) : ''));
  if (!cond) failures++;
}
function request(method, p, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request(BASE + p, { method, headers }, (res) => {
      let out = '';
      res.on('data', (d) => out += d);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(out); } catch { /* not json */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
async function signup(phone, name) {
  const r = await request('POST', '/api/auth/signup', { phone, password: 'secret1', name });
  if (r.status !== 200) throw new Error('signup ' + phone + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  return { token: r.body.token, profile: r.body.profile, phone };
}
async function login(phone) {
  const r = await request('POST', '/api/auth/login', { phone, password: 'secret1' });
  if (r.status !== 200) throw new Error('login ' + phone + ' -> ' + r.status);
  return { token: r.body.token, profile: r.body.profile, phone };
}

const A_PHONE = '01755500001', B_PHONE = '01755500002', C_PHONE = '01755500003', D_PHONE = '01755500004';

(async () => {
  const A = await signup(A_PHONE, 'Picks A');
  const B = await signup(B_PHONE, 'Picks B');
  const C = await signup(C_PHONE, 'Picks C');
  const aId = A.profile.playerId, bId = B.profile.playerId, cId = C.profile.playerId;

  // ---------------------------------------------------------- missions (weekly)
  {
    const r = await request('GET', '/api/missions/weekly', null, A.token);
    check('weekly missions: 5 defs + 500,000 bonus', r.status === 200 && r.body.missions.length === 5 && r.body.bonus === 500000, r.body);
    const claim = await request('POST', '/api/missions/weekly/claim', { key: 'play25' }, A.token);
    check('weekly missions: claim before done rejected', claim.status === 400, claim.status);
  }

  // ---------------------------------------------------------- achievements (secrets + score)
  {
    const r = await request('GET', '/api/achievements', null, A.token);
    check('achievements: score + 4 locked secrets', r.status === 200 && typeof r.body.score === 'number'
      && Array.isArray(r.body.secrets) && r.body.secrets.length === 4 && r.body.secrets[0].label === '???', r.body && r.body.secrets);
    const claim = await request('POST', '/api/achievements/claim', { key: 'sec:streak7' }, A.token);
    check('achievements: locked secret claim rejected', claim.status === 400, claim.status);
  }

  // ---------------------------------------------------------- social: friends, star, find, follow, contacts
  {
    let r = await request('POST', '/api/friends/request', { playerId: bId }, A.token);
    check('friends: request sent', r.status === 200, r.body);
    r = await request('POST', '/api/friends/accept', { playerId: aId }, B.token);
    check('friends: accepted', r.status === 200, r.body);
    r = await request('POST', '/api/friends/star', { playerId: bId, starred: true }, A.token);
    check('social: star a friend', r.status === 200, r.body);
    r = await request('GET', '/api/friends', null, A.token);
    const fb = (r.body.friends || []).find(f => f.playerId === bId);
    check('social: starred flag listed first-class', !!fb && fb.starred === true, r.body.friends);
    r = await request('POST', '/api/friends/star', { playerId: cId, starred: true }, A.token);
    check('social: star a non-friend rejected', r.status === 400, r.status);
    r = await request('GET', '/api/friends/find?q=' + B_PHONE, null, A.token);
    check('social: find by phone', r.status === 200 && r.body.players.some(p => p.playerId === bId), r.body);
    r = await request('GET', '/api/friends/find?q=' + bId, null, A.token);
    check('social: find by player ID', r.status === 200 && r.body.players.some(p => p.playerId === bId), r.body);
    r = await request('POST', '/api/friends/contacts', { phones: [B_PHONE, '01999999999'] }, A.token);
    check('social: contacts matching', r.status === 200 && r.body.players.length === 1 && r.body.players[0].playerId === bId, r.body);
    r = await request('POST', '/api/follow', { playerId: bId }, A.token);
    check('social: follow', r.status === 200, r.body);
    r = await request('GET', '/api/following', null, A.token);
    check('social: following list', r.status === 200 && r.body.following.some(p => p.playerId === bId), r.body);
    r = await request('GET', '/api/players/' + bId, null, A.token);
    check('social: player card shows following', r.status === 200 && r.body.following === true, r.body);
    r = await request('POST', '/api/unfollow', { playerId: bId }, A.token);
    check('social: unfollow', r.status === 200, r.body);
  }

  // ---------------------------------------------------------- ranked extras
  {
    let r = await request('POST', '/api/test/backdate', { eloMatch: { opponentPlayerId: bId, won: true, kind: 'ranked' } }, A.token);
    check('ranked: backdate elo match staged', r.status === 200, r.body);
    r = await request('GET', '/api/ranked/history', null, A.token);
    check('ranked: history entry with explanation', r.status === 200 && r.body.history.length >= 1
      && r.body.history[0].delta > 0 && typeof r.body.history[0].why === 'string' && r.body.history[0].why.length > 3, r.body);
    check('ranked: peak elo tracked', r.status === 200 && r.body.peakElo >= 1012, r.body.peakElo);
    r = await request('GET', '/api/ranked/h2h', null, A.token);
    const rec = (r.body.records || []).find(x => x.playerId === bId);
    check('ranked: H2H record 1-0', r.status === 200 && !!rec && rec.w === 1 && rec.l === 0, r.body);
    r = await request('GET', '/api/ranked/friends', null, A.token);
    check('ranked: friends league includes both', r.status === 200 && r.body.league.length === 2, r.body);
    r = await request('GET', '/api/ranked/spectate', null, A.token);
    check('ranked: spectate endpoint ok', r.status === 200 && Array.isArray(r.body.matches), r.body);
    r = await request('POST', '/api/ranked/tier-claim', {}, A.token);
    check('ranked: bronze tier has no reward', r.status === 400, r.status);
    r = await request('POST', '/api/test/backdate', { elo: 1150 }, A.token);
    r = await request('POST', '/api/ranked/tier-claim', {}, A.token);
    check('ranked: silver tier reward 100,000', r.status === 200 && r.body.reward === 100000, r.body);
    r = await request('POST', '/api/ranked/tier-claim', {}, A.token);
    check('ranked: tier reward once per season', r.status === 400, r.status);
  }

  // ---------------------------------------------------------- prefs + social gate
  {
    let r = await request('POST', '/api/prefs', { invite_control: 'friends' }, A.token);
    check('prefs: save invite control', r.status === 200 && r.body.prefs.invite_control === 'friends', r.body);
    r = await request('POST', '/api/h2h/challenge', { playerId: aId, code: 'GATE01' }, C.token);
    check('prefs: friends-only gate blocks strangers', r.status === 403, r.status);
    r = await request('POST', '/api/h2h/challenge', { playerId: aId, code: 'GATE02' }, B.token);
    check('prefs: friends-only gate lets friends in', r.status === 200, r.body);
    r = await request('POST', '/api/prefs', { invite_control: 'none' }, A.token);
    r = await request('POST', '/api/h2h/challenge', { playerId: aId, code: 'GATE03' }, B.token);
    check('prefs: closed gate blocks even friends', r.status === 403, r.status);
    r = await request('POST', '/api/prefs/reset', {}, A.token);
    check('prefs: reset restores defaults', r.status === 200 && r.body.prefs.invite_control === 'all', r.body);
    r = await request('POST', '/api/h2h/challenge', { playerId: aId, code: 'GATE04' }, B.token);
    check('prefs: gate open after reset', r.status === 200, r.body);
  }

  // ---------------------------------------------------------- history full (shape)
  {
    const r = await request('GET', '/api/history/full', null, A.token);
    check('history: full shape', r.status === 200 && Array.isArray(r.body.entries) && Array.isArray(r.body.form) && Array.isArray(r.body.perOpponent), r.body);
  }

  // ---------------------------------------------------------- cosmetics: rarity, limited, wishlist, skin mode
  {
    let r = await request('GET', '/api/profile/cosmetics', null, A.token);
    const sunset = (r.body.skins || []).find(s => s.key === 'sunset');
    check('cosmetics: limited sunset skin with rarity + deadline', r.status === 200 && !!sunset && sunset.rarity === 'epic'
      && sunset.limited === true && sunset.available === true && sunset.availableUntil > Date.now(), sunset);
    check('cosmetics: sets listed', Array.isArray(r.body.sets) && r.body.sets.some(s => s.key === 'royal'), r.body && r.body.sets);
    r = await request('POST', '/api/profile/cosmetics/wishlist', { kind: 'skin', key: 'sunset' }, A.token);
    check('cosmetics: wishlist toggle on', r.status === 200 && r.body.wished === true, r.body);
    r = await request('GET', '/api/profile/cosmetics', null, A.token);
    const sunset2 = (r.body.skins || []).find(s => s.key === 'sunset');
    check('cosmetics: wishlist flag persisted', !!sunset2 && sunset2.wishlisted === true, sunset2);
    r = await request('POST', '/api/profile/cosmetics/skin-mode', { mode: 'random' }, A.token);
    check('cosmetics: random skin mode', r.status === 200 && r.body.skinMode === 'random', r.body);
    r = await request('POST', '/api/profile/cosmetics/skin-mode', { mode: 'fixed' }, A.token);
    check('cosmetics: fixed skin mode', r.status === 200 && r.body.skinMode === 'fixed', r.body);
  }

  // ---------------------------------------------------------- replays: bookmarks/highlights guards
  {
    let r = await request('GET', '/api/replays/bookmarks', null, A.token);
    check('replays: bookmarks list ok', r.status === 200 && Array.isArray(r.body.bookmarks), r.body);
    r = await request('POST', '/api/replays/bookmarks', { replayId: 999999, frameIdx: 0 }, A.token);
    check('replays: bookmarking a foreign replay rejected', r.status === 404, r.status);
    r = await request('GET', '/api/replays/999999/highlights', null, A.token);
    check('replays: highlights 404 for missing replay', r.status === 404, r.status);
    r = await request('GET', '/api/replays/collection', null, A.token);
    check('replays: comeback collection ok', r.status === 200 && Array.isArray(r.body.comebacks), r.body);
  }

  // ---------------------------------------------------------- clan suite
  let clanId = null;
  {
    let r = await request('POST', '/api/clans', { name: 'Feature Five', tag: 'FF5' }, A.token);
    check('clan: create', r.status === 200 && !!r.body.clan, r.body);
    clanId = r.body.clan.id;
    r = await request('GET', '/api/clans/detail', null, A.token);
    check('clan: detail level 1 + invite code + leader role', r.status === 200 && r.body.clan.level === 1
      && !!r.body.clan.inviteCode && r.body.clan.myRole === 'leader', r.body.clan);
    const code = r.body.clan.inviteCode;
    r = await request('POST', '/api/clans/treasury/donate', { amount: 50 }, A.token);
    check('clan: treasury donate', r.status === 200 && r.body.ok === true, r.body);
    r = await request('GET', '/api/clans/detail', null, A.token);
    check('clan: treasury balance 50', r.body.clan.treasury === 50, r.body.clan);
    r = await request('POST', '/api/clans/join-link', { code }, B.token);
    check('clan: join via invite code', r.status === 200, r.body);
    r = await request('POST', '/api/clans/role', { playerId: bId, role: 'elder' }, A.token);
    check('clan: leader sets role', r.status === 200, r.body);
    r = await request('POST', '/api/clans/role', { playerId: aId, role: 'member' }, B.token);
    check('clan: non-leader cannot set roles', r.status === 403, r.status);
    r = await request('POST', '/api/clans/update', { announcement: 'Hello clan', joinMode: 'apply' }, A.token);
    check('clan: update announcement + join mode', r.status === 200, r.body);
    r = await request('GET', '/api/clans/detail', null, A.token);
    check('clan: announcement persisted', r.body.clan.announcement === 'Hello clan' && r.body.clan.joinMode === 'apply', r.body.clan);
    r = await request('POST', '/api/clans/apply', { clanId }, C.token);
    check('clan: application sent', r.status === 200, r.body);
    r = await request('GET', '/api/clans/detail', null, A.token);
    check('clan: application listed for leader', (r.body.clan.applications || []).some(x => x.playerId === cId), r.body.clan.applications);
    const appId = (r.body.clan.applications || []).find(x => x.playerId === cId).id;
    r = await request('POST', '/api/clans/applications/decide', { id: appId, accept: true }, A.token);
    check('clan: application accepted', r.status === 200, r.body);
    r = await request('GET', '/api/clans/detail', null, A.token);
    check('clan: 3 members after accept', (r.body.clan.members || []).length === 3, r.body.clan.members && r.body.clan.members.length);
    r = await request('GET', '/api/clans/search?q=FF5', null, B.token);
    check('clan: search by tag', r.status === 200 && r.body.clans.some(c => c.id === clanId), r.body);
    r = await request('GET', '/api/clans/search?level=1', null, B.token);
    check('clan: search by level', r.status === 200 && r.body.clans.some(c => c.id === clanId), r.body);
    r = await request('GET', '/api/clans/war', null, A.token);
    check('clan: war standings ok', r.status === 200 && Array.isArray(r.body.standings) && typeof r.body.myClanXp === 'number', r.body);
    r = await request('GET', '/api/clans/missions', null, A.token);
    check('clan: 3 joint missions', r.status === 200 && r.body.missions.length === 3, r.body);
    r = await request('POST', '/api/clans/alliance', { tag: 'NOPE' }, A.token);
    check('clan: alliance to unknown clan rejected', r.status === 404, r.status);
    r = await request('POST', '/api/clans/treasury/distribute', {}, A.token);
    check('clan: treasury distribute', r.status === 200 && r.body.each === 16, r.body);
    r = await request('GET', '/api/clans/detail', null, A.token);
    check('clan: treasury remainder after distribute', r.body.clan.treasury === 2, r.body.clan.treasury);
    r = await request('POST', '/api/clans/update', { name: 'Feature Six' }, A.token);
    check('clan: rename once', r.status === 200 && r.body.ok === true, r.body);
    r = await request('GET', '/api/clans/detail', null, A.token);
    check('clan: rename persisted', r.body.clan.name === 'Feature Six', r.body.clan.name);
    r = await request('POST', '/api/clans/update', { name: 'Feature Seven' }, A.token);
    check('clan: rename cooldown enforced', r.status === 400, r.status);
  }

  // ---------------------------------------------------------- challenges + leagues
  {
    const before = (await request('GET', '/api/auth/me', null, A.token)).body.coins;
    let r = await request('POST', '/api/challenges/board', { stake: 50, note: 'test duel' }, A.token);
    check('challenges: post escrows stake', r.status === 200 && !!r.body.id, r.body);
    const chId = r.body.id;
    const mid = (await request('GET', '/api/auth/me', null, A.token)).body.coins;
    check('challenges: stake deducted', mid === before - 50, { before, mid });
    r = await request('GET', '/api/challenges/board', null, B.token);
    const seen = (r.body.challenges || []).find(x => x.id === chId);
    check('challenges: board lists open challenge', !!seen && seen.mine === false, r.body);
    r = await request('POST', '/api/challenges/board/accept', { id: chId, code: 'ROOM42' }, B.token);
    check('challenges: accept notifies poster', r.status === 200, r.body);
    r = await request('GET', '/api/challenges/board', null, B.token);
    check('challenges: accepted challenge leaves board', !(r.body.challenges || []).some(x => x.id === chId), r.body);
    r = await request('POST', '/api/challenges/board', { stake: 20 }, A.token);
    const ch2 = r.body.id;
    r = await request('POST', '/api/challenges/board/cancel', { id: ch2 }, A.token);
    check('challenges: cancel refunds', r.status === 200, r.body);
    const after = (await request('GET', '/api/auth/me', null, A.token)).body.coins;
    check('challenges: refund restored coins', after === mid, { mid, after });
    r = await request('POST', '/api/challenges/revenge', { playerId: bId, code: 'RV0001' }, A.token);
    check('challenges: revenge sent', r.status === 200, r.body);
    r = await request('POST', '/api/challenges/honor', { playerId: bId, code: 'HN0001' }, A.token);
    check('challenges: honour sent', r.status === 200, r.body);
    r = await request('GET', '/api/challenges/me', null, A.token);
    check('challenges: streak profile', r.status === 200 && r.body.streak === 0 && Array.isArray(r.body.badges), r.body);
    r = await request('POST', '/api/leagues', { name: 'Picks League' }, A.token);
    check('leagues: create returns code', r.status === 200 && !!r.body.code, r.body);
    const lcode = r.body.code;
    r = await request('POST', '/api/leagues/join', { code: lcode }, B.token);
    check('leagues: join by code', r.status === 200, r.body);
    r = await request('GET', '/api/leagues', null, B.token);
    check('leagues: standings list both members', r.status === 200 && r.body.leagues.length === 1 && r.body.leagues[0].table.length === 2, r.body);
  }

  // ---------------------------------------------------------- notifications: kinds + summary
  {
    let r = await request('GET', '/api/notifications?kind=revenge', null, B.token);
    check('notifications: kind filter', r.status === 200 && r.body.notifications.length >= 1
      && r.body.notifications.every(n => n.kind === 'revenge'), r.body && r.body.notifications.length);
    check('notifications: kindCounts present', r.status === 200 && typeof r.body.kindCounts === 'object', r.body && r.body.kindCounts);
    r = await request('GET', '/api/notifications/summary', null, B.token);
    check('notifications: missed summary', r.status === 200 && Array.isArray(r.body.missed) && r.body.missed.length >= 1
      && typeof r.body.friendRequests === 'number' && typeof r.body.claimable === 'number', r.body);
    r = await request('POST', '/api/notifications/summary/seen', {}, B.token);
    check('notifications: summary seen ack', r.status === 200, r.body);
  }

  // ---------------------------------------------------------- support + Q&A + tutorial
  {
    let r = await request('POST', '/api/support', { kind: 'bug', subject: 'Test bug', body: 'It broke' }, A.token);
    check('support: ticket created', r.status === 200 && !!r.body.id, r.body);
    const tid = r.body.id;
    r = await request('GET', '/api/support/mine', null, A.token);
    check('support: my tickets list', r.status === 200 && r.body.tickets.some(t => t.id === tid && t.status === 'open'), r.body);
    r = await request('GET', '/api/admin/support', null, B.token);
    check('support: non-admin blocked', r.status === 403, r.status);
    let admin;
    try { admin = await login('01711111111'); } catch { admin = await signup('01711111111', 'AdminBoss'); }
    r = await request('GET', '/api/admin/support', null, admin.token);
    check('support: admin queue', r.status === 200 && r.body.tickets.some(t => t.id === tid), r.body && r.body.tickets.length);
    r = await request('POST', '/api/admin/support/reply', { id: tid, reply: 'Fixed in 5.5' }, admin.token);
    check('support: admin reply', r.status === 200, r.body);
    r = await request('GET', '/api/support/mine', null, A.token);
    const t = r.body.tickets.find(x => x.id === tid);
    check('support: reply visible + answered', !!t && t.reply === 'Fixed in 5.5' && t.status === 'answered', t);

    r = await request('POST', '/api/qa', { text: 'How does stacking work?' }, A.token);
    check('qa: question posted', r.status === 200 && !!r.body.id, r.body);
    const qid = r.body.id;
    r = await request('POST', '/api/qa/answer', { questionId: qid, text: 'Play a +2 on a +2.' }, B.token);
    check('qa: answer posted', r.status === 200, r.body);
    r = await request('GET', '/api/qa', null, C.token);
    const post = (r.body.questions || []).find(p => p.id === qid);
    check('qa: thread readable by others', !!post && post.answers.length === 1 && post.answers[0].text.includes('+2'), r.body);

    r = await request('POST', '/api/help/tutorial', { step: 'rules_read' }, A.token);
    await request('POST', '/api/help/tutorial', { step: 'practice_done' }, A.token);
    await request('POST', '/api/help/tutorial', { step: 'glossary_seen' }, A.token);
    r = await request('GET', '/api/help/tutorial', null, A.token);
    check('tutorial: steps tracked, gift locked until all done', r.status === 200 && r.body.steps.rules_read === true
      && r.body.steps.practice_done === true && r.body.steps.first_game === false
      && r.body.allDone === false && r.body.giftClaimed === false, r.body);
  }

  // ---------------------------------------------------------- account: guest, OTP, QR, devices, vanity, export, delete
  {
    let r = await request('POST', '/api/auth/guest', { name: '', deviceId: 'testdev1' });
    check('account: guest created', r.status === 200 && r.body.profile.isGuest === true, r.body);
    const guest = { token: r.body.token, profile: r.body.profile };
    r = await request('POST', '/api/auth/link-phone', { phone: '01755500009', password: 'secret1' }, guest.token);
    check('account: guest links a phone', r.status === 200 && r.body.profile.isGuest === false, r.body);
    const linked = await login('01755500009');
    check('account: login via linked phone', linked.profile.playerId === guest.profile.playerId, linked.profile);

    // OTP login for A: the code lands in A's own inbox.
    r = await request('POST', '/api/auth/otp-login/request', { phone: A_PHONE });
    check('account: otp-login request', r.status === 200, r.body);
    const inbox = await request('GET', '/api/notifications?kind=security', null, A.token);
    const otpRow = (inbox.body.notifications || [])[0];
    const codeMatch = otpRow && /(\d{6})/.exec(otpRow.body || '');
    check('account: otp code delivered to inbox', !!codeMatch, otpRow);
    r = await request('POST', '/api/auth/otp-login/verify', { phone: A_PHONE, code: codeMatch[1], deviceId: 'testdev2' });
    check('account: otp-login verify issues a session', r.status === 200 && !!r.body.token, r.body);
    const aSecond = { token: r.body.token };
    r = await request('POST', '/api/auth/otp-login/verify', { phone: A_PHONE, code: codeMatch[1], deviceId: 'testdev2' });
    check('account: otp code is single-use', r.status === 400, r.status);

    // QR login.
    r = await request('POST', '/api/auth/qr/create', {}, A.token);
    check('account: qr token created', r.status === 200 && typeof r.body.token === 'string' && r.body.token.length >= 32, r.body);
    const qrToken = r.body.token;
    r = await request('POST', '/api/auth/qr/redeem', { token: qrToken, deviceId: 'testdev3' });
    check('account: qr redeem logs in as owner', r.status === 200 && r.body.profile.playerId === aId, r.body);
    r = await request('POST', '/api/auth/qr/redeem', { token: qrToken, deviceId: 'testdev3' });
    check('account: qr token single-use', r.status === 400, r.status);

    // Devices + logout-all.
    r = await request('GET', '/api/auth/devices', null, A.token);
    check('account: device list with current flagged', r.status === 200 && r.body.devices.length >= 2 && r.body.devices.some(d => d.current), r.body && r.body.devices.length);
    r = await request('POST', '/api/auth/logout-all', {}, A.token);
    check('account: logout-all', r.status === 200, r.body);
    r = await request('GET', '/api/auth/me', null, aSecond.token);
    check('account: other sessions revoked', r.status === 401, r.status);
    r = await request('GET', '/api/auth/me', null, A.token);
    check('account: current session survives logout-all', r.status === 200, r.status);

    // Verified badge via OTP (code to own inbox).
    r = await request('POST', '/api/auth/otp/request', {}, C.token);
    check('account: verify otp requested', r.status === 200, r.body);
    const cInbox = await request('GET', '/api/notifications?kind=security', null, C.token);
    const cCode = /(\d{6})/.exec(((cInbox.body.notifications || [])[0] || {}).body || '');
    r = await request('POST', '/api/auth/otp/verify', { code: cCode[1] }, C.token);
    check('account: verified badge granted', r.status === 200 && r.body.profile.verified === true, r.body);

    // Vanity ID (once).
    r = await request('POST', '/api/auth/vanity', { playerId: 777001 }, C.token);
    check('account: vanity id set', r.status === 200 && r.body.profile.playerId === 777001, r.body);
    r = await request('POST', '/api/auth/vanity', { playerId: 777002 }, C.token);
    check('account: vanity id is once-only', r.status === 400, r.status);

    // Export.
    r = await request('GET', '/api/auth/export', null, A.token);
    check('account: data export', r.status === 200 && !!r.body.exportedAt && r.body.profile.playerId === aId, r.body && Object.keys(r.body));

    // Google dormant without a client id.
    r = await request('POST', '/api/auth/google', { idToken: 'junk' });
    check('account: google dormant (501) until configured', r.status === 501, r.status);

    // Delete account.
    const D = await signup(D_PHONE, 'Picks D');
    r = await request('POST', '/api/auth/delete', { password: 'nope-nope' }, D.token);
    check('account: delete needs the password', r.status === 401, r.status);
    r = await request('POST', '/api/auth/delete', { password: 'secret1' }, D.token);
    check('account: delete works', r.status === 200, r.body);
    r = await request('POST', '/api/auth/login', { phone: D_PHONE, password: 'secret1' });
    check('account: deleted account cannot log in', r.status === 401, r.status);
  }

  // ---------------------------------------------------------- client surface (file-based)
  {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const pub = path.join(__dirname, '..', 'public');
    const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
    const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
    const ids = ['btn-guest', 'btn-otp-login-open', 'btn-qr-login-open', 'auth-otp-panel', 'auth-qr-panel',
      'btn-challenges', 'btn-help', 'summary-card', 'ranked-extras', 'in-friend-find', 'btn-contacts',
      'following-list', 'end-challenge-row', 'btn-revenge', 'btn-honor', 'replay-highlights', 'btn-replay-video',
      'weekly-missions-list', 'profile-secrets', 'cosmetic-extras', 'combo-preview', 'set-vol-sfx', 'set-vol-music',
      'replay-bookmarks', 'replay-collection', 'history-full', 'form-graph', 'set-invite-control', 'set-auto-decline',
      'set-privacy', 'btn-clear-cache', 'btn-reset-settings', 'guest-link-box', 'device-list', 'btn-logout-all',
      'btn-export', 'btn-delete-account', 'qr-canvas', 'clan-extra', 'clan-search-results', 'inbox-tabs',
      'challenges-modal', 'help-modal', 'confirm-modal', 'challenge-pop', 'tour-modal'];
    const missing = ids.filter(id => !html.includes('id="' + id + '"'));
    check('client: all feature-picks UI ids present', missing.length === 0, missing);
    check('client: __unoPicks test surface', appJs.includes('window.__unoPicks'), null);
    check('client: plumbing 5.26.13 / sheru-house-1 / v56',
      appJs.includes("const APP_VERSION = '5.26.13'") && appJs.includes("const CLIENT_BUILD = 'sheru-house-1'")
      && sw.includes("uno-adda-v56") && html.includes('content="sheru-house-1"'), null);
    // QR encoder through a stub canvas (full decode verification is
    // done offline against jsQR + a reference encoder).
    const start = appJs.indexOf('// ------------------------------------------------------------ QR encoder');
    const end = appJs.indexOf('// Small test surface', start);
    check('client: QR encoder section found', start > 0 && end > start, null);
    if (start > 0 && end > start) {
      const fpDrawQr = new Function(appJs.slice(start, end) + '\nreturn fpDrawQr;')();
      const canvas = { width: 0, height: 0, getContext() { return { fillStyle: '#000', fillRect() {} }; } };
      const url = 'https://uno-adda.tanvir778.workers.dev/?qr=' + 'ab'.repeat(32);
      let threw = null;
      try { fpDrawQr(canvas, url); } catch (e) { threw = e; }
      check('client: QR encoder draws the login link (v6 canvas 196)', !threw && canvas.width === 196, { threw: threw && threw.message, w: canvas.width });
    }
  }

  console.log('\nfeatures5: ' + (failures ? failures + ' FAILURES' : 'ALL PASSED'));
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error('features5 suite error:', e); process.exit(1); });
