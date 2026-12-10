'use strict';
/*
 * v5.26.9 fix #5 — home/lobby lag: entry-overlay queue, blur cuts, pollers.
 *
 * Live-measured base (agents 10/24/33/46 on v5.26.6): the entry overlays
 * opened STACKED (home 8 fps / lobby 3.6 fps until dismissed) and leaked
 * across views; idle-lobby polling was 42 API calls/min.
 *
 *   A. Entry overlays (jsdom, real page + real app.js, no server):
 *      exactly one entry overlay is ever in the DOM; the other is
 *      DETACHED (not merely .hidden); a second overlay queues behind
 *      the active one; dismissing advances the queue; leaving home
 *      suspends the active overlay (no leak into lobby/game) and
 *      returning home re-shows it.
 *   B. Static: poller intervals + modes in app.js, blur declarations
 *      in style.css, presence/heartbeat floors kept.
 *
 * Run: node test/lobby-lagfix.js   (needs node_modules — symlinked
 * read-only from the v5.26.8 tree; never write into it.)
 * Exits non-zero on any FAIL.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(PUBLIC, 'style.css'), 'utf8');

let pass = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS  ' + name + (extra ? ' — ' + extra : '')); }
  else { failures.push(name); console.log('FAIL  ' + name + (extra ? ' — ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makePage() {
  const dom = new JSDOM(html, {
    url: 'http://localhost/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.fetch = async () => ({
        status: 200, ok: true,
        json: async () => ({ data: null }),
        text: async () => '{}',
      });
      class FakeWebSocket {
        constructor() { this.readyState = 1; this.sent = []; setTimeout(() => this.onopen && this.onopen(), 0); }
        send(d) { this.sent.push(d); }
        close() { this.readyState = 3; }
      }
      FakeWebSocket.OPEN = 1;
      window.WebSocket = FakeWebSocket;
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      window.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
      window.speechSynthesis = { speaking: false, getVoices: () => [], speak: () => {}, cancel: () => {} };
    },
  });
  dom.window.eval(appJs);
  return dom;
}

async function main() {
  // ---------------------------------------------------------- A. overlays
  const dom = makePage();
  const { window } = dom;
  const doc = window.document;
  const $ = (id) => doc.getElementById(id);
  const EO = window.__unoEntryOverlays;
  const hub = window.__unoHub;
  check('A0: entry-overlay test surface exists', !!EO && !!hub && typeof hub.showAnnouncement === 'function');
  await sleep(50);

  check('A1: announce-pop is DETACHED from the DOM at boot (not just hidden)',
    $( 'announce-pop') === null && EO.isDetached('announce-pop'));
  check('A2: tour-modal is DETACHED from the DOM at boot (not just hidden)',
    $('tour-modal') === null && EO.isDetached('tour-modal'));
  check('A3: nothing active, queue empty at boot', EO.getActive() === null && EO.getQueue().length === 0);

  hub.showView('home');
  await sleep(20);
  hub.showAnnouncement({ title: 'পরীক্ষা', body: 'ঘোষণা' });
  check('A4: announce shows alone on home',
    $('announce-pop') !== null && !$('announce-pop').classList.contains('hidden')
    && EO.getActive() === 'announce-pop' && $('tour-modal') === null);
  check('A5: announce content painted',
    $('announce-pop-title') && $('announce-pop-title').textContent === 'পরীক্ষা');

  const tookTour = EO.take('tour-modal');
  check('A6: tour does NOT stack — take() refuses while announce is up, tour stays detached',
    tookTour === false && $('tour-modal') === null && EO.getQueue().join() === 'tour-modal');

  hub.hideAnnouncement();
  check('A7: dismissing announce advances the queue — tour appears, announce detached',
    $('announce-pop') === null && EO.isDetached('announce-pop')
    && $('tour-modal') !== null && !$('tour-modal').classList.contains('hidden')
    && EO.getActive() === 'tour-modal');
  EO.dismiss('tour-modal');
  check('A8: dismissing tour leaves nothing active and nothing queued',
    EO.getActive() === null && EO.getQueue().length === 0 && $('tour-modal') === null);

  // Leak across views: announce up, leave home, return home.
  hub.showAnnouncement({ title: 'পরীক্ষা ২', body: 'ঘোষণা ২' });
  check('A9: announce up again before leaving home', EO.getActive() === 'announce-pop');
  hub.showView('lobby');
  check('A10: leaving home suspends the announce — no overlay leaks into the lobby',
    $('announce-pop') === null && EO.getActive() === null && EO.getQueue().join() === 'announce-pop');
  hub.showView('game');
  check('A11: still suspended in the game view', $('announce-pop') === null && EO.getActive() === null);
  hub.showView('home');
  check('A12: returning home re-shows the suspended announce',
    $('announce-pop') !== null && !$('announce-pop').classList.contains('hidden')
    && EO.getActive() === 'announce-pop');
  hub.hideAnnouncement();
  check('A13: home/lobby navigation still works (home visible, lobby hidden after return)',
    !$('view-home').classList.contains('hidden') && $('view-lobby').classList.contains('hidden'));

  // Button paths (not just the manager API): ✕ and tour-close.
  hub.showAnnouncement({ title: 'পরীক্ষা ৩', body: 'ঘোষণা ৩' });
  EO.take('tour-modal');
  $('announce-pop-x').click();
  check('A14: clicking the announce ✕ dismisses it and advances the queue to the tour',
    $('announce-pop') === null && $('tour-modal') !== null && EO.getActive() === 'tour-modal');
  $('btn-tour-close').click();
  check('A15: clicking tour-close dismisses the tour, marks it seen, queue empty',
    $('tour-modal') === null && EO.getActive() === null && EO.getQueue().length === 0
    && window.localStorage.getItem('uno-adda-tour-seen') === window.__unoHub.CLIENT_BUILD);
  dom.window.close();

  // ---------------------------------------------------------- B. static
  const reg = (name) => {
    // Lazy scan from the register call to the first ", <ms>, '<mode>'"
    // pair — callbacks may contain ';', ');' and numbers, but none
    // contains a ", <number>, 'pause-…'" triple before the real args.
    const m = appJs.match(new RegExp(
      `Pollers\\.register\\('${name}',[\\s\\S]*?,\\s*(\\d+)\\s*,\\s*'(pause-hidden(?:-ingame)?)'`));
    return m ? { ms: Number(m[1]), mode: m[2] } : null;
  };
  const invite = reg('invite');
  check('B1: invite poller 3s -> 10s, pause-hidden-ingame',
    invite && invite.ms === 10000 && invite.mode === 'pause-hidden-ingame', JSON.stringify(invite));
  const inviteWait = reg('invite-wait');
  check('B2: invite-wait poller 1.2s -> 3s, pause-hidden-ingame',
    inviteWait && inviteWait.ms === 3000 && inviteWait.mode === 'pause-hidden-ingame', JSON.stringify(inviteWait));
  const dmPop = reg('dm-pop');
  check('B3: dm-pop poller 4s -> 10s AND now pauses in-game',
    dmPop && dmPop.ms === 10000 && dmPop.mode === 'pause-hidden-ingame', JSON.stringify(dmPop));
  const dmBadge = reg('dm-badge');
  check('B4: dm-badge poller 30s -> 60s, pause-hidden-ingame',
    dmBadge && dmBadge.ms === 60000 && dmBadge.mode === 'pause-hidden-ingame', JSON.stringify(dmBadge));
  const notif = reg('notif');
  check('B5: notif poller is now a 5-min badge-only tick (was 60s full refresh)',
    notif && notif.ms === 300000 && notif.mode === 'pause-hidden-ingame', JSON.stringify(notif));
  check('B6: notif tick calls the badge-only refresh, not the full list render',
    /refreshNotificationBadge\(\)/.test(appJs)
    && !/Pollers\.register\('notif', \(\) => \{\s*\n?\s*if \(sessionToken\) refreshNotifications\(false\)/.test(appJs));
  const presence = reg('presence');
  check('B7: presence KEPT at 60s (floor: server drops online after 90s), pause-hidden + resumeNow',
    presence && presence.ms === 60000 && presence.mode === 'pause-hidden', JSON.stringify(presence));
  const clan = reg('clan');
  const gchat = reg('gchat');
  const dmThread = reg('dm-thread');
  check('B8: modal-gated pollers slowed to 10s (clan 4s, gchat 4s, dm-thread 3s)',
    clan && clan.ms === 10000 && gchat && gchat.ms === 10000 && dmThread && dmThread.ms === 10000,
    JSON.stringify({ clan, gchat, dmThread }));
  check('B9: WS heartbeat kept at 25s (protocol liveness, 15 B ping)',
    /WS_HEARTBEAT_MS = 25000/.test(appJs));

  // Count standard declarations only — each rule also has a -webkit-
  // twin on the same line, which must not double-count.
  // MERGED v5.26.9 (lobby + compositor diet): the lobby cut was 8 -> 4,
  // but the compositor diet then removed the wallet-buttons and
  // bottom-nav blurs outright too (measured: backdrop-filter off on
  // home = FPS 2.0 -> 9.5, median frame 400 -> 100 ms) — so the merged
  // count is 8 -> 2. Only the lobby-title and the home header chips
  // (name-chip, the owner's pinned Glass Sky blur) keep a blur, and
  // both drop under html.uno-degraded (see the AUTO-DEGRADE block).
  const blurRules = (css.match(/(?<!-webkit-)backdrop-filter: blur\(/g) || []).length;
  check('B10: backdrop-filter blur rules cut 8 -> 2 (kept: lobby-title, home header chips; wallet buttons + bottom-nav removed by the compositor diet)',
    blurRules === 2, 'blur rules=' + blurRules);
  check('B11: no blur left on the nested layers (.modal, .panel/.modal-box/.chat-panel, .mode-card, .mode-back, .coin-chip)',
    !/\.modal \{[^}]*backdrop-filter/.test(css)
    && !/\.panel, \.modal-box, \.chat-panel \{[^}]*backdrop-filter/.test(css)
    && !/\.mode-card \{[^}]*backdrop-filter/.test(css)
    && !/\.mode-back \{[^}]*backdrop-filter/.test(css)
    && !/#view-home \.coin-chip \{[^}]*backdrop-filter/.test(css));
  check('B12: blur KEPT where it is visible and cheap (lobby-title, home header chips)',
    /\.lobby-title \{[^}]*backdrop-filter: blur\(16px\)/.test(css)
    && /#view-home \.name-chip, #view-home \.more-menu[^}]*backdrop-filter: blur\(14px\)/.test(css));
  check('B13: entry overlays go through the queue (showAnnouncement + fpMaybeTour use entryOverlayTake)',
    /entryOverlayTake\('announce-pop'\)/.test(appJs) && /entryOverlayTake\('tour-modal'\)/.test(appJs));
  check('B14: showView suspends entry overlays off-home and flushes on home',
    /if \(name === 'home'\) entryOverlayFlush\(\); else entryOverlaySuspendAll\(\);/.test(appJs));
  check('B15: no shop code touched by this fix (shop stays removed — no shop popup function exists)',
    !/maybeShopPopup/.test(appJs) && !/shop-popup/.test(appJs));

  console.log(`\n${pass} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error('ERROR', e); process.exit(2); });
