// UNO Adda — lobby options rearrangement (5.1) structural tests.
//
// File-based (no server): parses the served index.html with jsdom and
// string-checks app.js / style.css / sw.js, the same idiom as the
// structural half of test/division.js. Covers:
//   1. the lobby rearrangement — v5.26 SKY-GLASS (owner FINAL) replaces
//      the 5.1 tagline row + wallet row with a header (brand + shop /
//      two bells / ⋯ actions), the coin pill inside the profile chip,
//      Leaderboard as a rewards-strip chip, and the ⋯ menu sections
//      (প্রতিযোগিতা / পুরস্কার / সোশ্যাল / নোটিফিকেশন) with every moved
//      button keeping its id, its badges, and its existing app.js wiring;
//   2. release plumbing — SW cache v46, CLIENT_BUILD 'big-update-1'
//      matching the page's uno-build meta, APP_VERSION 5.26.3;
//   3. the setup-screen scroll rule — .mode-view scrolls again (the
//      Fix-4 clip made tall setup content unreachable) while
//      #view-game's Fix-8 lock and the body shell lock stay intact;
//   4. the sound/music toggles — the floating corner buttons are gone
//      from every view; Sound and Music live as switches in Profile →
//      Sound & Voice, wired to the same state + storage keys.
// Behavioural clicks through the real client live in test/client-v3.js
// (the "menu5.1" block); the flows themselves are covered end-to-end by
// phase2/phase3 against the real server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
const dom = new JSDOM(html);
const doc = dom.window.document;
const $id = (id) => doc.getElementById(id);

// ------------------------------------------------------------ release plumbing
console.log('--- lobby-menu: release plumbing');
ok(sw.includes("uno-adda-v56"), 'service worker cache bumped to v56');
ok(appJs.includes("const CLIENT_BUILD = 'sheru-house-1'"), 'CLIENT_BUILD is sheru-house-1');
ok(appJs.includes("const APP_VERSION = '5.26.13'"), 'APP_VERSION is 5.26.13');
const meta = doc.querySelector('meta[name="uno-build"]');
ok(!!meta && meta.getAttribute('content') === 'sheru-house-1', 'page uno-build meta matches CLIENT_BUILD');

// ------------------------------------------------ copy buttons (id collision fix)
// A duplicate id="btn-copy-link" once sent the waiting room's
// Invite-link taps to the PROFILE copy handler (which won the
// getElementById race), so the room button copied the wrong text
// and toasted profile success while copying nothing. The ids are
// now distinct and each handler binds its own.
console.log('--- lobby-menu: copy buttons');
ok((html.match(/id="btn-copy-link"/g) || []).length === 1, 'exactly one id="btn-copy-link" (the room Invite-link button)');
ok((html.match(/id="btn-copy-profile-link"/g) || []).length === 1, 'exactly one id="btn-copy-profile-link" (the profile copy button)');
ok(!!$id('btn-copy-link') && !!$id('btn-copy-link').closest('#view-lobby'), 'btn-copy-link is the waiting-room button');
ok(!!$id('btn-copy-profile-link') && !$id('btn-copy-profile-link').closest('#view-lobby'), 'btn-copy-profile-link lives outside the waiting room');
ok(appJs.includes("$('btn-copy-link').onclick") && appJs.includes("$('btn-copy-profile-link').onclick"),
  'room + profile copy handlers bind to the distinct ids');
ok(appJs.includes('async function copyText('), 'both handlers route through the shared copyText clipboard helper');

// ------------------------------------------------------------ lobby structure
console.log('--- lobby-menu: lobby structure');
const home = $id('view-home');
ok(!!home, 'home view exists');
ok(!home.querySelector('.rewards-row'), 'no rewards rows left in the lobby body');
ok(!home.querySelector('.social-row'), 'no social row left in the lobby body');

// v5.26 SKY-GLASS (owner FINAL): the 5.1 tagline row + wallet row are
// gone. Header = brand (logo + title) + actions (shop / two bells / ⋯);
// the coin pill lives inside the profile chip; Leaderboard is a
// rewards-strip chip. v5.26.3 big-update-1: the 🏆 icon joins the header
// actions and the hero card is gone. Every moved button keeps its id /
// badge / wiring.
const brand = home.querySelector('.home-header .home-brand');
ok(!!brand && !!brand.querySelector('.home-logo') && !!brand.querySelector('.home-title'), 'home header has brand (logo + title)');
ok(!home.querySelector('.hero'), 'hero card removed (v5.26.3 big-update-1, owner order)');
ok(!!$id('profile-chip') && !!$id('profile-chip').querySelector('.coin-chip .coin-balance'), 'coin pill with live balance sits in the profile chip');
ok(!!$id('rw-gift') && !!$id('rw-gift').closest('.rewards-strip'), 'daily gift lives in the rewards strip');

// daily gift: its own full-width row, out of the wallet row
const gift = $id('btn-gift');
ok(!!gift && gift.classList.contains('gift-solo'), 'daily gift carries the full-width row class');
ok(!!gift && !gift.closest('.wallet-row'), 'daily gift is not inside the wallet row');
ok(!!gift && !!gift.closest('#view-home'), 'daily gift still lives in the lobby');

// header actions: shop + two bells + 🏆 + ⋯ ; Leaderboard is a rewards-strip chip
const actions = home.querySelector('.home-header .home-actions');
ok(!!actions, 'header actions row exists');
ok(!!$id('rw-board') && !!$id('rw-board').closest('.rewards-strip'), 'Leaderboard chip is in the rewards strip');
ok(!!$id('btn-board'), 'Leaderboard button still in the DOM (wiring kept)');
ok(!!(actions && actions.querySelector(':scope > #btn-board-icon')), '🏆 leaderboard icon is a direct button of the header actions');
ok(!!$id('btn-board-icon') && $id('btn-board-icon').textContent.includes('🏆'), 'leaderboard icon shows the trophy');
ok(!!$id('btn-board-icon') && $id('btn-board-icon').classList.contains('top-bell'), 'leaderboard icon reuses the circular header-button style');
ok(appJs.includes("if ($('btn-board-icon')) $('btn-board-icon').onclick = () => $('btn-board').click();"),
  'header icon delegates to the hidden btn-board (opens the board modal)');
ok(!!(actions && actions.contains($id('btn-more'))), '⋯ button is in the header actions');
ok(!!(actions && actions.querySelector(':scope > #btn-bell-general') && actions.querySelector(':scope > #btn-bell-friends')), 'two bells are direct buttons of the header actions (news + friends)');
ok(!!(actions && !actions.querySelector('.coin-chip')), 'coin pill is NOT in the header actions (it lives in the profile chip)');
ok(!!$id('more-badge') && $id('btn-more').contains($id('more-badge')), '⋯ button carries the unread badge span');

// what must not move: profile bar, streak line, tiles, division tile
ok(!!$id('profile-chip'), 'profile bar untouched');
ok(!!$id('streak-line'), 'streak line untouched');
ok(!!home.querySelector('[data-tile="bots"]') && !!home.querySelector('[data-tile="quick"]') &&
   !!home.querySelector('[data-tile="wild"]') && !!home.querySelector('[data-tile="friends"]'),
   'the 4 mode tiles are untouched');
ok(!!home.querySelector('[data-tile="division"]'), 'Division tile untouched');

// ------------------------------------------------------------ the ⋯ menu
console.log('--- lobby-menu: ⋯ menu sections');
const menu = $id('more-menu');
ok(!!menu, '⋯ menu exists');
const seq = [...menu.children].map(el => el.id || el.textContent.trim());
const order = ['btn-menu-about', 'btn-menu-gift', 'btn-menu-rules', 'btn-menu-update',
  '🎮 প্রতিযোগিতা', 'btn-tourney', 'btn-ranked',
  '🎁 পুরস্কার', 'btn-missions', 'btn-spin', 'btn-lucky', 'btn-box',
  '👥 সোশ্যাল', 'btn-challenges', 'btn-help', 'btn-clan', 'btn-gchat', 'btn-dm', 'btn-bell'];
ok(JSON.stringify(seq) === JSON.stringify(order), 'menu keeps its original items, then the 3 sections + notifications in order', seq);
for (const id of ['btn-tourney', 'btn-ranked', 'btn-missions', 'btn-spin', 'btn-lucky', 'btn-box', 'btn-challenges', 'btn-help', 'btn-clan', 'btn-gchat', 'btn-dm', 'btn-bell']) {
  ok(!!$id(id) && menu.contains($id(id)), id + ' lives inside the ⋯ menu');
}
ok(/নোটিফিকেশন/.test($id('btn-bell').textContent), 'bell item is labelled নোটিফিকেশন');
ok($id('btn-bell').contains($id('bell-badge')), 'bell badge moved with the bell item');
ok($id('btn-missions').contains($id('missions-badge')), 'missions badge moved with the missions item');
ok($id('btn-spin').contains($id('spin-dot')), 'spin dot moved with the spin item');
ok($id('btn-dm').contains($id('dm-badge')), 'DM badge moved with the message item');
ok($id('btn-box').classList.contains('hidden'), 'mystery box item keeps its hidden-until-pending behaviour (access rule)');

// ------------------------------------------------------------ wiring preserved
console.log('--- lobby-menu: existing handlers still wired by id');
const wiring = [
  ["$('btn-gift').onclick = claimGift", 'daily gift -> claimGift'],
  ["$('btn-board').onclick = openBoard", 'Leaderboard -> openBoard'],
  ["$('btn-missions').onclick = openMissions", 'missions -> openMissions'],
  ["$('btn-spin').onclick = openSpin", 'spin -> openSpin'],
  ["$('btn-lucky').onclick", 'lucky draw handler'],
  ["$('btn-box').onclick", 'mystery box handler'],
  ["$('btn-tourney').onclick", 'tournament handler'],
  ["$('btn-ranked').onclick", 'ranked handler'],
  ["$('btn-clan').onclick", 'clan handler'],
  ["$('btn-gchat').onclick", 'global chat handler'],
  ["$('btn-dm').onclick", 'messages handler'],
  ["$('btn-bell').onclick = () => openInbox()", 'notifications item -> openInbox'],
];
for (const [needle, label] of wiring) ok(appJs.includes(needle), 'app.js wires ' + label, needle);
ok(appJs.includes("$('more-badge')"), 'paintBellBadge mirrors the count onto the ⋯ button');
ok(appJs.includes("e.target.closest('.more-item')"), 'picking a menu item closes the sheet');
ok(css.includes('.tagline-row') && css.includes('.gift-solo') && css.includes('.more-sep'),
  'style.css carries the tagline-row / gift row / menu-section styles');

// ------------------------------------------------------------ setup screens scroll again
console.log('--- lobby-menu: setup-screen scroll rule');
function rulesFor(re) {
  const out = [];
  let m;
  while ((m = re.exec(css)) !== null) out.push(m[1]);
  return out;
}
const modeRules = rulesFor(/\.mode-view\s*\{([^}]*)\}/g);
ok(modeRules.length >= 2, 'both .mode-view rules found (base + fix-package override)', modeRules.length);
ok(modeRules.every(r => !/overflow:\s*hidden/.test(r)), 'no .mode-view rule clips with overflow: hidden');
ok(/overflow-y:\s*auto/.test(modeRules[modeRules.length - 1]), 'the fix-package .mode-view override scrolls (overflow-y: auto)');
for (const id of ['view-quick', 'view-bots', 'view-wild', 'view-count', 'view-friends', 'view-division', 'view-about']) {
  const el = $id(id);
  ok(!!el && el.classList.contains('mode-view'), id + ' is a setup (.mode-view) screen covered by the scroll rule');
}
// v5.26.3 big-update-1: home SCROLLS again — the sky-glass home grew
// ~300px taller than the one-screen shell, clipping the rewards strip
// with no scroll path. The locks that must NOT change: game Fix-8 lock + shell.
const homeRules = rulesFor(/#view-home\s*\{([^}]*)\}/g);
ok(homeRules.some(r => /overflow-y:\s*auto/.test(r) && /flex-direction:\s*column/.test(r)),
  'home scrolls (overflow-y: auto, flex column)');
ok(homeRules.every(r => !/overflow:\s*hidden/.test(r)),
  'no #view-home rule clips with overflow: hidden');
ok(homeRules.some(r => /padding-bottom:\s*96px/.test(r)),
  'home keeps 96px bottom clearance above the fixed bottom nav');
ok(!!$id('rw-board') && !!$id('rw-board').closest('#view-home') && !!$id('btn-board-icon') && !!$id('btn-board-icon').closest('#view-home'),
  'rewards strip + header leaderboard icon live inside the scrolling home view');
const gameRules = rulesFor(/#view-game\s*\{([^}]*)\}/g);
ok(gameRules.some(r => /overflow:\s*hidden/.test(r) && /flex-direction:\s*column/.test(r)),
  'game view keeps its Fix-8 lock (overflow: hidden, flex column)');
ok(/body\s*\{\s*overflow:\s*hidden;?\s*\}/.test(css), 'body shell lock unchanged');

// ------------------------------------------------------------ sound/music toggles -> Profile
console.log('--- lobby-menu: sound/music switches in Profile');
ok(!$id('btn-sound') && !$id('btn-music'), 'floating sound/music buttons absent from the served HTML');
ok(!doc.querySelector('.btn-sound'), 'no element carries the floating-button class');
ok(!css.includes('.btn-sound') && !css.includes('.btn-music'), 'floating-button CSS removed (nothing can overlap the corner)');
const sOn = $id('set-sound-on'), mOn = $id('set-music-on');
ok(!!sOn && sOn.type === 'checkbox', 'sound switch exists as a checkbox');
ok(!!mOn && mOn.type === 'checkbox', 'music switch exists as a checkbox');
ok(!!(sOn && sOn.closest('#profile-modal')) && !!(mOn && mOn.closest('#profile-modal')),
  'both switches live inside the profile modal');
ok(!!(sOn && sOn.closest('.customize-box')) && !!(mOn && mOn.closest('.customize-box')),
  'both switches live in a profile settings box (Sound & Voice)');
ok(appJs.includes("$('set-sound-on')") && appJs.includes("$('set-music-on')"), 'app.js grabs both switches');
ok(!appJs.includes("$('btn-sound')") && !appJs.includes("$('btn-music')") && !appJs.includes('soundBtn'),
  'app.js no longer references the floating buttons');
ok(appJs.includes("localStorage.setItem('uno-adda-muted'"), 'sound switch persists the same uno-adda-muted key');
ok(appJs.includes("localStorage.setItem('uno-adda-music'"), 'music switch persists the same uno-adda-music key');
ok(appJs.includes("sfxState.muted = !soundSwitch.checked"), 'sound switch drives sfxState.muted');
ok(appJs.includes("musicState.on = musicSwitch.checked"), 'music switch drives musicState.on');
ok(css.includes('.switch-track'), 'style.css carries the switch styling');

// ------------------------------------------------------------ Dark Elite profile (5.3)
console.log('--- lobby-menu: Dark Elite profile surfaces');
const elite = css.slice(css.indexOf('Dark Elite profile'));
ok(elite.length > 500, 'style.css carries the Dark Elite block');
ok(/\.modal-box\.profile-box[^{]*\{[^}]*#18181b[^}]*#09090b/.test(elite),
  'profile boxes are matte black (#18181b → #09090b)');
ok(/\.profile-box \.profile-photo[^{]*\{[^}]*border: 2px solid #e4e4e7/.test(elite),
  'avatar wears the thin silver ring');
ok(/\.profile-stats::before[^{]*\{[^}]*linear-gradient\(90deg, transparent, rgba\(212, 175, 55/.test(elite),
  'gold hairline divider above the stat row');
ok(/#profile-badge \.badge-tier[^{]*\{[^}]*border: 1\.5px solid var\(--gold\)/.test(elite) &&
  /#profile-badge \.badge-tier[^{]*\{[^}]*background: transparent/.test(elite),
  'own tier chip is gold-outlined with a transparent fill');
ok(/\.player-box \.elo-chip[^{]*\{[^}]*border: 1\.5px solid var\(--gold\)/.test(elite),
  'player tier/ELO chip is gold-outlined too');
ok(/\.profile-box \.btn\.primary[^{]*\{[^}]*background: #fafafa/.test(elite),
  'primary action is white-filled');
ok(/\.profile-box \.btn, \.player-box \.btn \{[^}]*background: transparent[^}]*border: 1\.5px solid #3f3f46/.test(elite),
  'secondary actions are transparent with a grey outline');
ok(/\.player-box \.player-name[^{]*\{[^}]*letter-spacing: \.14em[^}]*text-transform: uppercase/.test(elite),
  'player name is wide-tracked uppercase');
const statCells = [...doc.querySelectorAll('#profile-modal .profile-stats > div')];
const statIds = statCells.map(c => { const s = c.querySelector('[id^="stat-"]'); return s ? s.id : ''; });
ok(JSON.stringify(statIds) === JSON.stringify(['stat-elo', 'stat-peak', 'stat-ach-score', 'stat-matches', 'stat-winrate', 'stat-streak', 'stat-wins', 'stat-coins-won']),
  'own stat row: ELO · peak · achievement score · matches · win% · streak · wins · coins won (feature-picks additions kept)', statIds);
const profileIds = ['profile-cover', 'profile-photo', 'profile-name', 'profile-identity', 'profile-badge',
  'profile-clan', 'cover-grid', 'color-grid', 'in-district', 'in-title', 'skin-grid', 'frame-grid',
  'set-sound-on', 'set-music-on', 'profile-replays', 'profile-blocks', 'profile-history',
  'btn-customize-save', 'btn-logout', 'btn-profile-close'];
ok(profileIds.every(id => !!$id(id)), 'every pre-existing own-profile feature is still present', profileIds.filter(id => !$id(id)));
const playerIds = ['player-cover', 'player-photo', 'player-name', 'player-chips', 'player-stats', 'player-clan', 'player-actions', 'btn-player-close'];
ok(playerIds.every(id => !!$id(id)), 'every pre-existing player-profile feature is still present', playerIds.filter(id => !$id(id)));
ok(appJs.includes('data-pa="challenge"') && appJs.includes('data-pa="dm"') && appJs.includes('data-pa="call"') &&
  appJs.includes('data-pa="report"') && appJs.includes('data-pa="block"'),
  'player actions (Challenge / DM / Call / Report / Block) still wired');

console.log(`\nLobby-menu: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
