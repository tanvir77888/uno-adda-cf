'use strict';
/*
 * Leaderboard B tests (v5.26.3 big-update-1, owner pick B compact rows
 * + D podium fixes). Plain `node test/board-b-compact.js` — NO wrangler,
 * NO server, NO live browser. The REAL page in jsdom (real index.html
 * + level-frames.js + app.js) with fetch mocked to a fake API serving
 * LIVE-like board data (fetched 2026-11-26 16:36:49 +06 — freshest
 * top-10 live rows; the live board has only 12 entries, so rows
 * 11–22 are the B-mockup rows kept for paging / long-name /
 * shop-absent coverage v5.26.7). Live: Tanvir #1 34/713,011,070; AR AsiF #2
 * 33/545,113,200; polo ar #3 28/500,008,150; Hussain Rahul #4
 * 9/211,000,000; Ruhan #5 19/200,010,200; Taigar #6 33/51,555,600;
 * Mehedi Hasan Mahi #7 22/8,306,900; Sarifuddin sany #8 6/260,000;
 * RJARIF #9 9/2,850; Anik #10 2/520.
 *
 * Covers the 15-problem audit: full names, exact coin totals, podium
 * width/frames/LVL pill, one scroll region, my-rank below the scroll
 * area, search/sort/paging, top ✕, consistent tabs, ≤360px rules,
 * initials avatars (never over photos), podium mine highlight,
 * shop-absent: no gold frame / crown per entry (shop REMOVED v5.26.7).
 * Real 360px layout geometry (ellipsis, last-row visibility) is
 * measured in the headless-Chrome render, not here — jsdom has no
 * layout. Run: node test/board-b-compact.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const PUBLIC = path.join(REPO, 'public');
const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const styleCss = fs.readFileSync(path.join(PUBLIC, 'style.css'), 'utf8');
const swJs = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');
const appJs = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ live-like data
// Live board numbers (fetched 2026-11-26 16:36:49 +06): Tanvir #1
// 34/713,011,070; AR AsiF #2 33/545,113,200; polo ar #3 28/500,008,150;
// Hussain Rahul #4 9/211,000,000; Ruhan #5 19/200,010,200; Taigar #6
// 33/51,555,600; Mehedi Hasan Mahi #7 22/8,306,900; Sarifuddin sany #8
// 6/260,000; RJARIF #9 9/2,850; Anik #10 2/520. Levels for the three
// newest live rows are unknown (live /api/levels needs a login) so
// they use 1; rows 11–22 are the B-mockup rows.
const ENTRIES = [
  { playerId: 1002, name: 'Tanvir', wins: 34, coinsWon: 713011070, level: 10, avatar: 1, photo: null },
  { playerId: 1003, name: 'AR AsiF', wins: 33, coinsWon: 545113200, level: 9, avatar: 0, photo: null },
  { playerId: 1001, name: 'polo ar', wins: 28, coinsWon: 500008150, level: 10, avatar: 2, photo: 'https://example.com/polo.jpg' },
  { playerId: 1004, name: 'Hussain Rahul', wins: 9, coinsWon: 211000000, level: 1, avatar: 3, photo: null },
  { playerId: 1005, name: 'Ruhan', wins: 19, coinsWon: 200010200, level: 5, avatar: 0, photo: null },
  { playerId: 1006, name: 'Taigar', wins: 33, coinsWon: 51555600, level: 1, avatar: 1, photo: null },
  { playerId: 1007, name: 'Mehedi Hasan Mahi', wins: 22, coinsWon: 8306900, level: 3, avatar: 1, photo: null },
  { playerId: 1008, name: 'Rakib Hasan', wins: 18, coinsWon: 5420000, level: 2, avatar: 2, photo: null },
  { playerId: 1009, name: 'Sakib Ahmed Chowdhury', wins: 15, coinsWon: 3875400, level: 4, avatar: 3, photo: null },
  { playerId: 1010, name: 'Nusrat Jahan', wins: 14, coinsWon: 2940750, level: 1, avatar: 0, photo: null },
  { playerId: 1011, name: 'Arif Hossain', wins: 12, coinsWon: 1850000, level: 6, avatar: 1, photo: null, equipped: { frame: 'frame_gold' } },
  { playerId: 1012, name: 'Farhana Akter', wins: 11, coinsWon: 1204500, level: 2, avatar: 2, photo: null, equipped: { crown: 'limited_crown' } },
  { playerId: 1013, name: 'Imran Khan', wins: 10, coinsWon: 845200, level: 1, avatar: 3, photo: null },
  { playerId: 1014, name: 'Rafi Chowdhury', wins: 8, coinsWon: 512300, level: 7, avatar: 0, photo: null },
  { playerId: 1015, name: 'Tamim Iqbal', wins: 7, coinsWon: 402100, level: 1, avatar: 1, photo: null },
  { playerId: 1016, name: 'Shakib Al Hasan', wins: 6, coinsWon: 301000, level: 8, avatar: 2, photo: null },
  { playerId: 1017, name: 'Sarifuddin sany', wins: 6, coinsWon: 260000, level: 1, avatar: 0, photo: null },
  { playerId: 1018, name: 'Mushfiqur Rahim', wins: 5, coinsWon: 250500, level: 1, avatar: 3, photo: null },
  { playerId: 1019, name: 'Liton Das', wins: 4, coinsWon: 180000, level: 1, avatar: 0, photo: null },
  { playerId: 1020, name: 'Taskin Ahmed', wins: 3, coinsWon: 95000, level: 1, avatar: 1, photo: null },
  { playerId: 1021, name: 'RJARIF', wins: 9, coinsWon: 2850, level: 1, avatar: 2, photo: null },
  { playerId: 1022, name: 'Anik', wins: 2, coinsWon: 520, level: 1, avatar: 3, photo: null },
];
const ME = { rank: 1, wins: 34, coinsWon: 713011070 };

// ------------------------------------------------------------ fake API + page
function makePage() {
  const store = new Map([['uno-adda-session', 'tok-abc']]);
  const acct = {
    playerId: 1002, phone: '01761427351', name: 'Tanvir', photo: null,
    avatar: 1, coins: 713011070, matches: 40, wins: 34, coinsWon: 713011070,
    level: 10, avatarFrame: 'none', nameColor: null, isAdmin: true, banned: false,
  };
  const json = (status, obj) => ({
    status, ok: status >= 200 && status < 300,
    json: async () => obj, text: async () => JSON.stringify(obj),
  });
  const dom = new JSDOM(html, {
    url: 'http://localhost/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.__boardEntries = ENTRIES;
      window.__boardMe = ME;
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
          setTimeout(() => this.onopen && this.onopen(), 0);
        }
        send(data) { this.sent.push(JSON.parse(data)); }
        close() { this.readyState = 3; }
      }
      FakeWebSocket.OPEN = 1;
      window.WebSocket = FakeWebSocket;
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      window.speechSynthesis = { speaking: false, getVoices: () => [], speak() {}, cancel() {} };
      window.fetch = async (url, init) => {
        const u = String(url);
        const body = init && init.body ? JSON.parse(init.body) : {};
        if (u === '/api/auth/me') return json(200, { ...acct });
        if (u === '/api/settings') return json(200, { announcement: '', maintenance: false, aboutText: '' });
        if (u === '/api/notifications/unread-count') return json(200, { count: 0 });
        if (u === '/api/notifications') return json(200, { notifications: [] });
        if (u === '/api/push/vapid-public-key') return json(200, { publicKey: 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
        if (u === '/api/app-version') return json(200, { latestVersionCode: 4, versionName: '4.0', apkUrl: '/UnoAdda.apk', changelog: [] });
        if (u === '/api/turn-credentials') return json(200, { iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] });
        if (u === '/api/levels') {
          const levels = {};
          for (const e of ENTRIES) levels[e.playerId] = e.level;
          return json(200, { levels });
        }
        if (u === '/api/leaderboard' && init && init.method === 'POST') return json(200, { ok: true });
        if (u === '/api/leaderboard') return json(200, { entries: window.__boardEntries, me: window.__boardMe });
        if (u === '/api/weekly-top') {
          return json(200, {
            byWins: ENTRIES.slice(0, 5),
            byCoins: ENTRIES.slice(0, 5).map((e) => ({ ...e, coins: e.coinsWon })),
          });
        }
        if (u === '/api/elo-top') {
          return json(200, { top: ENTRIES.slice(0, 5).map((e, i) => ({ ...e, elo: 1500 - i * 40, tier: i < 2 ? 'gold' : 'silver' })) });
        }
        return json(200, { ok: true });
      };
    },
  });
  dom.window.eval(fs.readFileSync(path.join(PUBLIC, 'level-frames.js'), 'utf8'));
  dom.window.eval(fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8'));
  return dom;
}
const $ = (dom, id) => dom.window.document.getElementById(id);
const q = (dom, sel) => dom.window.document.querySelector(sel);
const qa = (dom, sel) => [...dom.window.document.querySelectorAll(sel)];
const shown = (el) => el && !el.classList.contains('hidden');
const rowNames = (dom) => qa(dom, '#board-rows .board-row .board-name-text').map((el) => el.textContent.trim());
const rowCoins = (dom) => qa(dom, '#board-rows .board-coins').map((el) => el.textContent.trim());
const fireInput = (dom, el, value) => {
  el.value = value;
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
};
const fireChange = (dom, el, value) => {
  el.value = value;
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
};

async function main() {
  // ------------------------------------------------------------ stamps
  check('stamps: APP_VERSION 5.26.13 / CLIENT_BUILD sheru-house-1 / SW uno-adda-v56',
    appJs.includes("const APP_VERSION = '5.26.13'") && appJs.includes("const CLIENT_BUILD = 'sheru-house-1'")
    && swJs.includes('uno-adda-v56') && html.includes('content="sheru-house-1"'));

  const dom = makePage();
  await sleep(250);
  check('boot: seeded session enters the lobby', shown($(dom, 'view-home')) && !shown($(dom, 'view-auth')));

  // ------------------------------------------------------------ open via the header button
  $(dom, 'btn-board').click();
  await sleep(250);
  check('board opens via header button', shown($(dom, 'board-modal')));
  check('top ✕ exists', !!$(dom, 'btn-board-x'));

  // ------------------------------------------------------------ structure: one scroll region
  const modalBox = $(dom, 'board-modal').querySelector('.modal-box');
  const kids = [...modalBox.children].map((el) => el.id || el.className);
  const iScroll = kids.findIndex((k) => String(k).includes('board-scroll'));
  const iMyrow = kids.findIndex((k) => String(k).includes('board-myrow') && !String(k).includes('label'));
  check('structure: my-rank card is a sibling AFTER the scroll area (not inside it)',
    iScroll !== -1 && iMyrow !== -1 && iScroll < iMyrow
    && !$(dom, 'board-scroll').contains($(dom, 'board-myrow')),
    'order=' + kids.join('>'));
  check('structure: sticky column header sits above the scroll area',
    !!$(dom, 'board-colhead') && modalBox.contains($(dom, 'board-colhead'))
    && [...modalBox.children].indexOf($(dom, 'board-colhead')) < iScroll);
  check('structure: column header labels are র‍্যাঙ্ক | খেলোয়াড় | জয় | কয়েন',
    $(dom, 'board-colhead').textContent.replace(/\s+/g, ' ').includes('র‍্যাঙ্ক')
    && $(dom, 'board-colhead').textContent.includes('খেলোয়াড়')
    && $(dom, 'board-colhead').textContent.includes('জয়')
    && $(dom, 'board-colhead').textContent.includes('কয়েন'));
  check('css: modal-box is a flex column with hidden overflow; only #board-scroll scrolls',
    /#board-modal \.modal-box \{[^}]*display: flex; flex-direction: column; overflow: hidden/.test(styleCss)
    && /#board-modal \.modal-box > #board-scroll \{[^}]*overflow-y: auto/.test(styleCss)
    && /#board-rows, #board-weekly, #board-elo \{[^}]*max-height: none; overflow: visible/.test(styleCss));
  check('css: ≤360px breakpoint exists and tightens rows',
    /@media \(max-width: 360px\) \{[\s\S]*?\.board-row/.test(styleCss)
    && styleCss.includes('@media (max-width: 360px)'));

  // ------------------------------------------------------------ rows: full names + exact coins
  check('rows: 12 compact rows on first page (19 after podium, paged at 12)',
    qa(dom, '#board-rows .board-row').length === 12, 'rows=' + qa(dom, '#board-rows .board-row').length);
  check('rows: first row is #4 Hussain Rahul', rowNames(dom)[0] === 'Hussain Rahul', rowNames(dom)[0]);
  check('rows: long name renders in full text ("Mehedi Hasan Mahi")',
    rowNames(dom).includes('Mehedi Hasan Mahi'));
  check('rows: every rendered name is its full text (no lossy truncation in the string)',
    rowNames(dom).every((n) => ENTRIES.some((e) => e.name === n || n.startsWith(e.name))),
    rowNames(dom).join(' | '));
  check('rows: exact coin totals, never "500M"-style abbreviations',
    rowCoins(dom).includes('211,000,000') && rowCoins(dom).includes('8,306,900')
    && !rowCoins(dom).some((c) => /[0-9][MkB]$/.test(c)), rowCoins(dom).join(' | '));
  check('rows: wins is a plain number (B compact layout)',
    qa(dom, '#board-rows .board-wins')[0].textContent.trim() === '9',
    qa(dom, '#board-rows .board-wins')[0].textContent);
  check('rows: mine is highlighted with the আপনি pill',
    !!q(dom, '#board-rows .board-row.mine') === false // viewer is on the podium, not in rows
    || !!q(dom, '#board-rows .board-row.mine .you-pill'));

  // ------------------------------------------------------------ paging
  const more = $(dom, 'board-more');
  check('paging: "আরও দেখুন" shows the remaining count',
    !!more && /আরও 7 জন/.test(more.textContent), more ? more.textContent : 'no button');
  more.click();
  await sleep(50);
  check('paging: click reveals all 19 rows and the button goes away',
    qa(dom, '#board-rows .board-row').length === 19 && !$(dom, 'board-more'));
  check('paging: last row is #22 Anik, fully inside the list (not under my-rank)',
    rowNames(dom)[18] === 'Anik' && $(dom, 'board-scroll').contains(qa(dom, '#board-rows .board-row')[18]),
    rowNames(dom)[18]);

  // ------------------------------------------------------------ podium (D fixes)
  const podiumItems = qa(dom, '.podium-item');
  check('podium: 3 items, silver / gold / bronze order', podiumItems.length === 3
    && podiumItems[0].querySelector('.podium-name').textContent.includes('AR AsiF')
    && podiumItems[1].querySelector('.podium-name').textContent.includes('Tanvir')
    && podiumItems[2].querySelector('.podium-name').textContent.includes('polo ar'));
  check('podium: every item shows its OWN level frame (ring img, per-player tier)',
    podiumItems.every((it) => it.querySelector('.lvl-frame-wrap .lvl-frame-img'))
    && podiumItems[1].querySelector('.lvl-frame-img').getAttribute('src').includes('lvl10')
    && podiumItems[0].querySelector('.lvl-frame-img').getAttribute('src').includes('lvl05'),
    podiumItems.map((it) => it.querySelector('.lvl-frame-img').getAttribute('src')).join(' | '));
  check('podium: LVL pill below the avatar with clear air (own level, not rank-coloured)',
    podiumItems[1].querySelector('.podium-lvl').textContent === 'LVL 10'
    && podiumItems[0].querySelector('.podium-lvl').textContent === 'LVL 9'
    && /\.podium-lvl \{[^}]*display: block;[^}]*margin: 12px auto 0/.test(styleCss));
  check('podium: frame ribbon/crown masked out (annular mask, no overlap possible)',
    /\.podium-item \.lvl-frame-wrap \.lvl-frame-img,[\s\S]*?55\.5%\)/.test(styleCss)
    && /#board-myrow \.lvl-frame-wrap \.lvl-frame-img,[\s\S]*?55\.5%\)/.test(styleCss));
  check('podium: stats split over two lines with exact coins',
    podiumItems[1].querySelector('.podium-coins').textContent === '713,011,070'
    && podiumItems[1].querySelector('.podium-wins').textContent.includes('34'));
  // Fix A (v5.26.6-line; tie-breaker cb98830d FAIL — crown vs medal was
  // 194.4px² @320/360, 227.5px² @870): the podium crown sits 8px lower
  // AND the medal carries 10px air under it, so the crown glyph clears
  // the medal glyph (Range-box 0px² at 320/360/870, re-measured in a
  // real render). Podium-scoped only — the my-rank crown keeps the old
  // top:-10px/-9px perch (no medal above it). jsdom has no layout, so
  // the rules themselves are pinned here; the numbers live in the
  // render evidence (fix-a-crown.md).
  check('podium crown vs medal (Fix A): podium-only crown top -2px (>360) / -1px (≤360) + 10px medal air',
    /#board-modal \.podium-item \.podium-medal \{ margin-bottom: 10px; \}/.test(styleCss)
    && /#board-modal \.podium-item \.board-crown \{ top: -2px; \}/.test(styleCss)
    && /#board-modal \.podium-item \.board-crown \{ top: -1px; \}/.test(styleCss)
    && /#board-modal \.board-crown \{ top: -10px; font-size: 14px; \}/.test(styleCss));
  check('podium: viewer (Tanvir, rank 1) is highlighted with the আপনি pill',
    podiumItems[1].classList.contains('mine') && !!podiumItems[1].querySelector('.you-pill'));

  // ------------------------------------------------------------ avatars
  const poloAvatar = podiumItems[2].querySelector('.lvl-frame-avatar, .board-av');
  check('avatars: photo avatar has the <img> and NO initials over it',
    !!podiumItems[2].querySelector('.avatar-img') && !podiumItems[2].querySelector('.board-initials'));
  check('avatars: no-photo player gets initials instead of a blank circle',
    podiumItems[0].querySelector('.board-initials')
    && podiumItems[0].querySelector('.board-initials').textContent === 'AR');
  check('avatars: no RGB crown <img> anywhere in the board',
    !$(dom, 'board-modal').querySelector('img.shop-crown'));

  // --------------------------------------------- shop-absent (v5.26.7)
  // An entry carrying equipped frame_gold must NOT get the gold frame:
  // the level frame is the only frame on the board now.
  const arifRow = qa(dom, '#board-rows .board-row').find((r) => r.querySelector('.board-name-text').textContent.includes('Arif Hossain'));
  check('shop-absent: equipped frame_gold does NOT replace the level frame (level frame shows, no board-frame-wrap)',
    !!arifRow.querySelector('.lvl-frame-wrap .lvl-frame-img')
    && !arifRow.querySelector('.board-frame-wrap')
    && !arifRow.querySelector('.board-frame-img'));
  const otherRow = qa(dom, '#board-rows .board-row').find((r) => r.querySelector('.board-name-text').textContent.includes('Ruhan'));
  check('shop frame: players without it keep their level frame',
    !!otherRow.querySelector('.lvl-frame-wrap .lvl-frame-img'));

  // ------------------------------------------------------------ my-rank card
  const myrow = $(dom, 'board-myrow');
  check('my-rank: visible footer below the scroll area with exact coins + আপনি',
    shown(myrow) && myrow.querySelector('.board-coins').textContent === '713,011,070'
    && !!myrow.querySelector('.you-pill') && myrow.querySelector('.board-wins').textContent === '34');
  check('my-rank: viewer avatar carries the level frame (playerId + level passed, not plain)',
    !!myrow.querySelector('.lvl-frame-wrap .lvl-frame-img'));

  // viewer crown + gold frame — shop REMOVED (v5.26.7): neither renders
  // on my-rank any more (no emoji crown, no gold frame, no <img>).
  // The entries still carry the old equipped maps (fixture data) to
  // prove the renderer ignores them.
  dom.window.__unoFix.renderBoard(ENTRIES, ME);
  await sleep(50);
  check('shop-absent: no crown renders on my-rank (no emoji, no <img>)',
    !$(dom, 'board-myrow').querySelector('.board-crown')
    && !$(dom, 'board-modal').querySelector('img.shop-crown'));
  check('shop-absent: no gold frame on my-rank either (level frame instead)',
    !$(dom, 'board-myrow').querySelector('.board-frame-wrap')
    && !$(dom, 'board-myrow').querySelector('.board-frame-img')
    && !!$(dom, 'board-myrow').querySelector('.lvl-frame-wrap'));
  dom.window.__unoFix.renderBoard(ENTRIES, ME);
  await sleep(50);

  // ------------------------------------------------------------ search
  fireInput(dom, $(dom, 'board-search'), 'rahul');
  await sleep(50);
  check('search: "rahul" shows only Hussain Rahul and hides the podium',
    rowNames(dom).length === 1 && rowNames(dom)[0] === 'Hussain Rahul'
    && $(dom, 'board-podium').innerHTML === '');
  check('search: a miss shows the empty message, not a blank list',
    (fireInput(dom, $(dom, 'board-search'), 'zzz'), true)
    && qa(dom, '#board-rows .board-row').length === 0
    && $(dom, 'board-rows').textContent.includes('কাউকে পাওয়া যায়নি'));
  fireInput(dom, $(dom, 'board-search'), '');
  await sleep(50);
  check('search: clearing restores the 12-row first page',
    qa(dom, '#board-rows .board-row').length === 12 && !!$(dom, 'board-more'));

  // ------------------------------------------------------------ sort
  fireChange(dom, $(dom, 'board-sort'), 'wins');
  await sleep(50);
  check('sort: by wins the podium is Tanvir / AR AsiF / Taigar and rows start with polo ar (28)',
    qa(dom, '.podium-item')[1].querySelector('.podium-name').textContent.includes('Tanvir')
    && qa(dom, '.podium-item')[0].querySelector('.podium-name').textContent.includes('AR AsiF')
    && qa(dom, '.podium-item')[2].querySelector('.podium-name').textContent.includes('Taigar')
    && rowNames(dom)[0] === 'polo ar');
  fireChange(dom, $(dom, 'board-sort'), 'coins');
  await sleep(50);
  check('sort: back to coins restores the Tanvir podium',
    qa(dom, '.podium-item')[1].querySelector('.podium-name').textContent.includes('Tanvir'));

  // ------------------------------------------------------------ tabs share one chrome
  const tabs = qa(dom, '.board-tab');
  tabs.find((t) => t.dataset.btab === 'weekly').click();
  await sleep(200);
  check('tabs: weekly renders the same compact rows in the same scroll area',
    shown($(dom, 'board-weekly')) && qa(dom, '#board-weekly .board-row').length > 0
    && qa(dom, '#board-weekly .board-row').some((r) => /,/.test(r.textContent)),
    'weekly rows=' + qa(dom, '#board-weekly .board-row').length);
  check('tabs: weekly coins are exact too (no "500M")',
    !qa(dom, '#board-weekly .board-coins').some((el) => /[0-9][MkB]$/.test(el.textContent)));
  tabs.find((t) => t.dataset.btab === 'elo').click();
  await sleep(200);
  check('tabs: ELO relabels the header to টিয়ার / ELO and keeps the same rows',
    $(dom, 'board-colhead').textContent.includes('টিয়ার')
    && $(dom, 'board-colhead').textContent.includes('ELO')
    && qa(dom, '#board-elo .board-row').length > 0
    && $(dom, 'board-sort').disabled === true);
  tabs.find((t) => t.dataset.btab === 'all').click();
  await sleep(200);
  check('tabs: back to All restores জয় / কয়েন header and re-enables sort',
    $(dom, 'board-colhead').textContent.includes('জয়')
    && $(dom, 'board-sort').disabled === false
    && qa(dom, '#board-rows .board-row').length === 12);

  // ------------------------------------------------------------ top ✕ closes
  $(dom, 'btn-board-x').click();
  await sleep(50);
  check('top ✕ closes the modal', !shown($(dom, 'board-modal')));
  $(dom, 'btn-board').click();
  await sleep(200);
  check('reopen works after ✕ close', shown($(dom, 'board-modal')));

  // ------------------------------------------------------------ no nested scroll regions left
  check('css: no 44vh/55vh inner list heights remain for the board lists',
    !/#board-rows \{[^}]*max-height: (44|55)vh/.test(styleCss));

  dom.window.close();
  console.log(failures === 0 ? `\nALL PASS (${failures} failures)` : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => { console.error('FATAL', err); process.exit(1); });
