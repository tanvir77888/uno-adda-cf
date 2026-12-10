'use strict';
/* UNO Adda — separate admin app client. "গোল্ডেন ভল্ট" rebuild
   (2026-11-24): page-by-page drill-down — section → list → detail →
   dedicated action page, with a back stack + breadcrumb. Talks only
   to /api/admin/app/* with its own security-pass session (Bearer
   token in localStorage). No game code is shared. */
const API = '/api/admin/app';

// Admin build tag — bump on EVERY release that touches public/admin/*,
// together with the <meta name="admin-build"> in index.html and the
// ?v= query on admin.css/admin.js. This is the only thing that makes
// a stale cached admin app visible (game app mirrors this with
// CLIENT_BUILD + buildHandshake in public/app.js:289-303).
const ADMIN_BUILD = 'admin-3';
const TOKEN_KEY = 'unoAdminAppToken';
let token = '';
try { token = localStorage.getItem(TOKEN_KEY) || ''; } catch { token = ''; }

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const bn = (n) => Number(n || 0).toLocaleString('bn-BD');
const fmtDate = (ts) => ts ? new Date(ts).toLocaleString('bn-BD') : '—';

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3400);
}

function showUpdateBanner(build) {
  const b = $('update-banner');
  if (!b) return;
  $('update-banner-build').textContent = build;
  b.hidden = false;
}
$('btn-update-reload').addEventListener('click', () => location.reload());

function stampAdminVersion() {
  const line = 'অ্যাডমিন অ্যাপ সংস্করণ: ' + ADMIN_BUILD;
  document.querySelectorAll('.admin-version-line').forEach((el) => {
    el.textContent = line;
  });
}

async function api(path, opts) {
  const o = opts || {};
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(API + path, { method: o.method || 'GET', headers, body: o.body ? JSON.stringify(o.body) : undefined });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (res.status === 401 && !path.startsWith('/auth/')) {
    token = '';
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
    showAuth('login');
    throw new Error('লগইন সেশন শেষ — আবার লগইন করুন');
  }
  if (!res.ok) throw new Error((body && body.error) || ('সমস্যা হয়েছে (' + res.status + ')'));
  return body;
}

/* ------------------------------------------------------------ auth */
function showAuth(which) {
  $('app-view').hidden = true;
  $('auth-view').hidden = false;
  $('setup-form').hidden = which !== 'setup';
  $('login-form').hidden = which !== 'login';
  $('auth-error').hidden = true;
  stampAdminVersion();
}
function showAuthError(msg) {
  const e = $('auth-error');
  e.textContent = msg;
  e.hidden = false;
}
function enterApp() {
  $('auth-view').hidden = true;
  $('app-view').hidden = false;
  navTo('dashboard');
  stampAdminVersion();
  // Every 5 min, check whether a newer admin build shipped. The fetch MUST
  // carry a cache-busting query: a plain fetch('/admin/') is NOT a
  // navigation, so the game SW serves it cache-first from its own store and
  // the check would compare stale against stale. The timestamped URL is a
  // cache miss and reaches the network. No mid-session auto-reload — show
  // the banner instead; the owner may be mid-action.
  setInterval(async () => {
    try {
      const res = await fetch('/admin/?_=' + Date.now(), { cache: 'no-store' });
      const html = await res.text();
      const m = html.match(/<meta name="admin-build" content="([^"]+)"/);
      if (m && m[1] !== ADMIN_BUILD) showUpdateBanner(m[1]);
    } catch { /* offline or transient — try again next interval */ }
  }, 5 * 60 * 1000);
}
function saveToken(t) {
  token = t;
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* ignore */ }
}
$('setup-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const p1 = $('setup-pass').value, p2 = $('setup-pass2').value;
  if (p1 !== p2) { showAuthError('দুটো পাস এক হয়নি'); return; }
  try {
    const r = await api('/auth/setup', { method: 'POST', body: { pass: p1 } });
    saveToken(r.token);
    toast('সিকিউরিটি পাস তৈরি হয়েছে ✅');
    enterApp();
  } catch (e) { showAuthError(e.message); }
});
$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const r = await api('/auth/login', { method: 'POST', body: { pass: $('login-pass').value } });
    saveToken(r.token);
    enterApp();
  } catch (e) { showAuthError(e.message); }
});
$('btn-logout').addEventListener('click', async () => {
  try { await api('/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  saveToken('');
  showAuth('login');
});

/* ------------------------------------------------------------ router
   Stack of pages. Section roots reset the stack; every other page
   is pushed, so the back button + breadcrumb always show the path
   (সেকশন › তালিকা › বিস্তারিত › অ্যাকশন). */
const SECTION_LABEL = {
  dashboard: 'ড্যাশবোর্ড', players: 'প্লেয়ার', moderation: 'মডারেশন',
  announce: 'ঘোষণা', events: 'ইভেন্ট ও সিজন', game: 'গেম নিয়ন্ত্রণ', system: 'সিস্টেম',
};
const PAGE_SECTION = {
  dashboard: 'dashboard', reports: 'dashboard', signups: 'dashboard', gainers: 'dashboard', matches: 'dashboard',
  players: 'players', player: 'players', 'player-coins': 'players', 'player-warn': 'players',
  'player-mute': 'players', 'player-note': 'players', 'player-resetpw': 'players',
  'player-tx': 'players', 'player-matches': 'players',
  moderation: 'moderation', 'reports-queue': 'moderation', report: 'moderation',
  'report-mute': 'moderation', flags: 'moderation', chat: 'moderation', clans: 'moderation', clan: 'moderation',
  announce: 'announce', 'announce-new': 'announce', notify: 'announce', 'notify-send': 'announce',
  'notify-schedule': 'announce', 'notify-list': 'announce', 'notify-detail': 'announce',
  events: 'events', switches: 'events', 'event-list': 'events', 'event-new': 'events',
  'event-detail': 'events', division: 'events', standings: 'events', ranked: 'events',
  tournaments: 'events', 'tournament-new': 'events', tournament: 'events', board: 'events',
  game: 'game', rooms: 'game', room: 'game', stakes: 'game', promo: 'game', 'promo-new': 'game',
  'promo-detail': 'game', grant: 'game', deduct: 'game', lucky: 'game',
  system: 'system', settings: 'system', export: 'system', recovery: 'system',
  'recovery-detail': 'system', support: 'system', ticket: 'system', audit: 'system', changepass: 'system',
  confirm: null,
};
const PAGE_TITLE = {
  dashboard: 'লাইভ ড্যাশবোর্ড', reports: 'রিপোর্ট ও চার্ট', signups: 'নতুন সাইনআপ',
  gainers: 'টপ কয়েন গেইনার', matches: 'ম্যাচ লগ',
  players: 'প্লেয়ার তালিকা', player: 'প্লেয়ার বিস্তারিত', 'player-coins': 'কয়েন দিন / কাটুন',
  'player-warn': 'সতর্কবার্তা', 'player-mute': 'চ্যাট মিউট', 'player-note': 'অ্যাডমিন নোট',
  'player-resetpw': 'পাসওয়ার্ড রিসেট', 'player-tx': 'লেনদেনের ইতিহাস', 'player-matches': 'ম্যাচ ইতিহাস',
  moderation: 'মডারেশন', 'reports-queue': 'ফেয়ার-প্লে রিপোর্ট', report: 'রিপোর্ট বিস্তারিত',
  'report-mute': 'মিউট করুন', flags: 'অটো ফ্ল্যাগ', chat: 'গ্লোবাল চ্যাট',
  clans: 'ক্ল্যান তালিকা', clan: 'ক্ল্যান বিস্তারিত',
  announce: 'ফুলস্ক্রিন ঘোষণা', 'announce-new': 'নতুন ঘোষণা', notify: 'নোটিফিকেশন',
  'notify-send': 'এখনই পাঠান', 'notify-schedule': 'শিডিউল করুন', 'notify-list': 'শিডিউল তালিকা',
  'notify-detail': 'নোটিফিকেশন বিস্তারিত',
  events: 'ইভেন্ট ও সিজন', switches: 'সুইচ', 'event-list': 'অ্যাডমিন ইভেন্ট',
  'event-new': 'নতুন ইভেন্ট', 'event-detail': 'ইভেন্ট বিস্তারিত', division: 'ডিভিশন সিজন',
  standings: 'ডিভিশন স্ট্যান্ডিং', ranked: 'র‍্যাংকড সিজন', tournaments: 'টুর্নামেন্ট',
  'tournament-new': 'নতুন টুর্নামেন্ট', tournament: 'টুর্নামেন্ট বিস্তারিত', board: 'লিডারবোর্ড',
  game: 'গেম নিয়ন্ত্রণ', rooms: 'লাইভ রুম', room: 'রুম বিস্তারিত', stakes: 'স্টেক সেটিংস',
  promo: 'প্রোমো কোড', 'promo-new': 'নতুন প্রোমো কোড', 'promo-detail': 'প্রোমো বিস্তারিত',
  grant: 'সবাইকে কয়েন দিন', deduct: 'সবার থেকে একসাথে কয়েন কাটুন', lucky: 'লাকি ড্র',
  system: 'সিস্টেম ও সুরক্ষা', settings: 'অ্যাপ সেটিংস', export: 'ইউজার এক্সপোর্ট',
  recovery: 'অ্যাকাউন্ট রিকভারি', 'recovery-detail': 'রিকভারি অনুরোধ', support: 'সাপোর্ট টিকিট',
  ticket: 'টিকিট বিস্তারিত', audit: 'অ্যাডমিন লগ', changepass: 'পাস বদলান', confirm: 'নিশ্চিত করুন',
};
const PAGE_LOADERS = {};
let stack = [];
function go(page, param, label) {
  stack.push({ page, param: param || null, label: label || null });
  renderPage();
}
function back() {
  if (stack.length > 1) { stack.pop(); renderPage(); }
}
function navTo(section) {
  stack = [{ page: section, param: null, label: null }];
  renderPage();
}
function renderCrumb() {
  const cur = stack[stack.length - 1];
  const sec = PAGE_SECTION[cur.page];
  const parts = [];
  if (sec) parts.push(SECTION_LABEL[sec]);
  for (let i = 1; i < stack.length - 1; i++) parts.push(stack[i].label || PAGE_TITLE[stack[i].page] || '');
  parts.push(cur.label || PAGE_TITLE[cur.page] || '');
  $('page-crumb').textContent = parts.filter(Boolean).join(' › ');
}
function renderPage() {
  const cur = stack[stack.length - 1];
  if (!cur) return;
  document.querySelectorAll('.page').forEach((p) => { p.hidden = p.id !== 'page-' + cur.page; });
  const sec = PAGE_SECTION[cur.page];
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.nav === sec);
  });
  renderCrumb();
  $('btn-back').hidden = stack.length <= 1;
  window.scrollTo(0, 0);
  const loader = PAGE_LOADERS[cur.page];
  if (loader) loader(cur.param).catch((e) => toast(e.message));
}
$('btn-back').addEventListener('click', back);
document.querySelectorAll('.nav-item').forEach((b) => {
  b.addEventListener('click', () => navTo(b.dataset.nav));
});
document.querySelectorAll('[data-go]').forEach((b) => {
  b.addEventListener('click', () => go(b.dataset.go));
});

/* ------------------------------------------------------------ generic confirm page */
let confirmCb = null;
function askConfirm(title, text, yesLabel, cb) {
  confirmCb = cb;
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-yes').textContent = yesLabel || 'হ্যাঁ, করুন';
  go('confirm');
}
$('confirm-yes').addEventListener('click', async () => {
  const cb = confirmCb;
  confirmCb = null;
  back();
  if (cb) { try { await cb(); } catch (e) { toast(e.message); } }
});
$('confirm-no').addEventListener('click', () => { confirmCb = null; back(); });

/* ------------------------------------------------------------ tiny SVG charts */
function barChart(el, data, color) {
  const w = 340, h = 130, base = 108, max = Math.max(1, ...data.map((d) => d.value));
  const bw = Math.floor((w - 16) / Math.max(1, data.length));
  let s = '<svg viewBox="0 0 ' + w + ' ' + h + '" role="img">';
  data.forEach((d, i) => {
    const bh = Math.max(2, Math.round((d.value / max) * 84));
    const x = 8 + i * bw;
    s += '<rect x="' + x + '" y="' + (base - bh) + '" width="' + (bw - 4) + '" height="' + bh + '" rx="3" fill="' + (color || '#d4af37') + '"/>';
    s += '<text class="val" x="' + (x + (bw - 4) / 2) + '" y="' + (base - bh - 4) + '" text-anchor="middle">' + bn(d.value) + '</text>';
    s += '<text class="axis" x="' + (x + (bw - 4) / 2) + '" y="' + (base + 13) + '" text-anchor="middle">' + esc(d.label) + '</text>';
  });
  s += '<line x1="4" y1="' + base + '" x2="' + (w - 4) + '" y2="' + base + '" stroke="#57471f" stroke-width="1"/></svg>';
  el.innerHTML = s;
}
function lineChart(el, data) {
  const w = 340, h = 130, base = 108;
  const max = Math.max(1, ...data.map((d) => d.value));
  const min = Math.min(...data.map((d) => d.value), max);
  const span = Math.max(1, max - min);
  const step = (w - 24) / Math.max(1, data.length - 1);
  const pts = data.map((d, i) => (12 + i * step).toFixed(1) + ',' + (base - Math.round(((d.value - min) / span) * 84)).toFixed(1));
  let s = '<svg viewBox="0 0 ' + w + ' ' + h + '" role="img">';
  s += '<polyline points="' + pts.join(' ') + '" fill="none" stroke="#f2c94c" stroke-width="2.5" stroke-linejoin="round"/>';
  data.forEach((d, i) => {
    const x = 12 + i * step, y = base - Math.round(((d.value - min) / span) * 84);
    s += '<circle cx="' + x + '" cy="' + y + '" r="3" fill="#d4af37"/>';
    if (i === data.length - 1) s += '<text class="val" x="' + x + '" y="' + (y - 8) + '" text-anchor="end">' + bn(d.value) + '</text>';
    if (i % 3 === 0 || i === data.length - 1) s += '<text class="axis" x="' + x + '" y="' + (base + 13) + '" text-anchor="middle">' + esc(d.label) + '</text>';
  });
  s += '<line x1="4" y1="' + base + '" x2="' + (w - 4) + '" y2="' + base + '" stroke="#57471f" stroke-width="1"/></svg>';
  el.innerHTML = s;
}
function flowChart(el, days) {
  const w = 340, h = 130, base = 108;
  const max = Math.max(1, ...days.map((d) => Math.max(d.coinsIn, d.coinsOut)));
  const bw = Math.floor((w - 16) / Math.max(1, days.length));
  let s = '<svg viewBox="0 0 ' + w + ' ' + h + '" role="img">';
  days.forEach((d, i) => {
    const x = 8 + i * bw, half = (bw - 6) / 2;
    const hi = Math.max(1, Math.round((d.coinsIn / max) * 84));
    const ho = Math.max(1, Math.round((d.coinsOut / max) * 84));
    s += '<rect x="' + x + '" y="' + (base - hi) + '" width="' + half + '" height="' + hi + '" rx="2" fill="#d4af37"/>';
    s += '<rect x="' + (x + half + 2) + '" y="' + (base - ho) + '" width="' + half + '" height="' + ho + '" rx="2" fill="#e5534b"/>';
    s += '<text class="axis" x="' + (x + bw / 2 - 2) + '" y="' + (base + 13) + '" text-anchor="middle">' + esc(d.date.slice(5)) + '</text>';
  });
  s += '<line x1="4" y1="' + base + '" x2="' + (w - 4) + '" y2="' + base + '" stroke="#57471f" stroke-width="1"/></svg>';
  el.innerHTML = s;
}

/* ------------------------------------------------------------ dashboard */
async function loadDashboard() {
  const d = await api('/dashboard');
  const stats = [
    ['মোট প্লেয়ার', d.totalPlayers], ['এখন অনলাইন', d.onlineNow],
    ['আজকের ম্যাচ', d.matchesToday], ['মোট ম্যাচ (সবসময়)', d.totalMatches],
    ['আজ যোগ দিয়েছে', d.joinedToday], ['মোট কয়েন (সবার কাছে)', d.coinEconomy.totalCoins],
    ['মোট কয়েন জয়', d.coinEconomy.totalCoinsWon], ['পুশ চালু প্লেয়ার', d.coinEconomy.pushUsers],
    ['চলমান রুম', d.activeRooms], ['রিকভারি বাকি', d.pendingRecovery],
  ];
  $('dash-stats').innerHTML = stats.map(([l, n]) =>
    '<div class="stat"><div class="num">' + bn(n) + '</div><div class="lbl">' + esc(l) + '</div></div>').join('');
  const s = d.divisionSeason;
  $('dash-season').innerHTML = '<h3>🏆 ডিভিশন সিজন ' + bn(s.id) + '</h3>' +
    '<p class="muted">শুরু: ' + fmtDate(s.startsAt) + ' · শেষ: ' + fmtDate(s.endsAt) + ' · এই সিজনে প্লেয়ার: ' + bn(s.players) + '</p>' +
    '<p class="muted">ফুলস্ক্রিন ঘোষণা: ' + (d.announcementActive ? '<span class="badge green">চলছে</span>' : '<span class="badge">বন্ধ</span>') + '</p>';
  const pend = [];
  if (d.pendingRecovery) pend.push(['recovery', '🔑 রিকভারি অনুরোধ বাকি', d.pendingRecovery]);
  if (d.pendingReports) pend.push(['reports-queue', '🚩 ফেয়ার-প্লে রিপোর্ট খোলা', d.pendingReports]);
  if (d.openTickets) pend.push(['support', '🎫 সাপোর্ট টিকিট খোলা', d.openTickets]);
  $('dash-pending').innerHTML = '<h3>⏳ সিদ্ধান্ত বাকি</h3>' + (pend.length
    ? '<div class="menu">' + pend.map(([pg, l, n]) =>
      '<button class="menu-row" data-go2="' + pg + '"><span class="mr-tx">' + esc(l) + '</span><span class="mr-badge">' + bn(n) + '</span><span class="mr-ch">›</span></button>').join('') + '</div>'
    : '<p class="muted">কিছুই বাকি নেই 🎉</p>');
  $('dash-pending').querySelectorAll('[data-go2]').forEach((b) => {
    b.addEventListener('click', () => go(b.dataset.go2));
  });
  const rb = $('mod-reports-badge');
  rb.hidden = !d.pendingReports; rb.textContent = d.pendingReports ? bn(d.pendingReports) : '';
  const sb = $('sys-recovery-badge');
  sb.hidden = !d.pendingRecovery; sb.textContent = d.pendingRecovery ? bn(d.pendingRecovery) : '';
  const tb = $('sys-support-badge');
  tb.hidden = !d.openTickets; tb.textContent = d.openTickets ? bn(d.openTickets) : '';
}
PAGE_LOADERS.dashboard = loadDashboard;
$('dash-refresh').addEventListener('click', () => loadDashboard().catch((e) => toast(e.message)));

/* ------------------------------------------------------------ reports + charts */
PAGE_LOADERS.reports = async () => {
  const r = await api('/reports?days=14');
  const t = r.totals;
  $('rep-totals').innerHTML = [
    ['১৪ দিনে সাইনআপ', t.signups], ['১৪ দিনে ম্যাচ', t.matches],
    ['ম্যাচে জেতা কয়েন', t.coinsIn], ['ম্যাচে হারানো কয়েন', t.coinsOut],
    ['এখন মোট কয়েন (সবার কাছে)', r.economy.totalCoins], ['মোট কয়েন জয় (সর্বকাল)', r.economy.totalCoinsWon],
  ].map(([l, n]) => '<div class="stat"><div class="num">' + bn(n) + '</div><div class="lbl">' + esc(l) + '</div></div>').join('');
  const short = (d) => d.slice(5);
  barChart($('chart-matches'), r.days.map((d) => ({ label: short(d.date), value: d.matches })));
  lineChart($('chart-growth'), r.growth.map((g) => ({ label: short(g.date), value: g.total })));
  flowChart($('chart-flow'), r.days);
  $('rep-table').innerHTML = [...r.days].reverse().map((d) =>
    '<div class="list-item"><b>' + esc(d.date) + '</b>' +
    '<div class="sub">সাইনআপ ' + bn(d.signups) + ' · ম্যাচ ' + bn(d.matches) +
    ' · জয় +' + bn(d.coinsIn) + ' · হার -' + bn(d.coinsOut) + '</div></div>').join('');
};

/* ------------------------------------------------------------ signups + gainers + matches */
function playerRowBtn(p, extraSub) {
  return '<button class="list-item" data-phone="' + esc(p.phone) + '"><b>' + esc(p.name) + '</b> ' +
    (p.banned ? '<span class="badge red">ব্যান</span>' : '') + (p.isVip ? ' <span class="badge gold">VIP</span>' : '') +
    '<div class="sub">আইডি ' + bn(p.playerId) + ' · ' + esc(p.phone) + ' · 🪙 ' + bn(p.coins) +
    ' · ম্যাচ ' + bn(p.matches) + ' / জয় ' + bn(p.wins) + (extraSub || '') + '</div></button>';
}
function wirePlayerRows(container) {
  container.querySelectorAll('[data-phone]').forEach((b) => {
    b.addEventListener('click', () => openPlayer(b.dataset.phone));
  });
}
PAGE_LOADERS.signups = async () => {
  const r = await api('/signups');
  $('signup-count').innerHTML = '<h3>আজ যোগ দিয়েছে <span class="gold">' + bn(r.today) + '</span> জন</h3><p class="muted">নিচে সবচেয়ে নতুন ৫০ জন — চাপ দিলে প্লেয়ারের পেজ খুলবে।</p>';
  $('signup-list').innerHTML = r.players.length
    ? r.players.map((p) => playerRowBtn(p, '<br>যোগ দিয়েছে: ' + fmtDate(p.createdAt))).join('')
    : '<p class="muted">কেউ নেই</p>';
  wirePlayerRows($('signup-list'));
};
PAGE_LOADERS.gainers = async () => {
  const r = await api('/gainers');
  const row = (g) => '<button class="list-item" data-phone="' + esc(g.phone) + '"><b>' + esc(g.name) + '</b>' +
    ' <span class="gold">+' + bn(g.amount) + '</span>' +
    '<div class="sub">আইডি ' + bn(g.playerId) + ' · ' + esc(g.phone) + '</div></button>';
  const empty = '<p class="muted">তথ্য নেই</p>';
  $('gain-today').innerHTML = r.today.length ? r.today.map(row).join('') : empty;
  $('gain-week').innerHTML = r.week.length ? r.week.map(row).join('') : empty;
  $('gain-all').innerHTML = r.allTime.length ? r.allTime.map(row).join('') : empty;
  wirePlayerRows($('page-gainers'));
};
function matchRow(m) {
  return '<div class="list-item">' + (m.won ? '🏆 জয়' : 'হার') + ' · ' + esc(m.mode) +
    ' · 🪙 ' + (m.coinsDelta >= 0 ? '+' : '') + bn(m.coinsDelta) +
    (m.name ? '<div class="sub">' + esc(m.name) + (m.phone ? ' · ' + esc(m.phone) : '') + '</div>' : '') +
    '<div class="sub">' + esc((m.opponents || []).join(', ')) + ' · ' + fmtDate(m.createdAt) + '</div></div>';
}
PAGE_LOADERS.matches = async () => {
  const r = await api('/matches?limit=100');
  $('match-list').innerHTML = r.matches.length ? r.matches.map(matchRow).join('') : '<p class="muted">কোনো ম্যাচ লগ নেই</p>';
};

/* ------------------------------------------------------------ players */
let playerCtx = null; // { phone, player, detail }
function openPlayer(phone) { go('player', { phone }); }
async function loadPlayers(q) {
  const r = await api('/players' + (q ? '?q=' + encodeURIComponent(q) : ''));
  const list = $('player-list');
  list.innerHTML = r.players.length ? r.players.map((p) => playerRowBtn(p)).join('') : '<p class="muted">কোনো প্লেয়ার পাওয়া যায়নি</p>';
  wirePlayerRows(list);
}
PAGE_LOADERS.players = () => loadPlayers($('player-q').value.trim());
$('player-search-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  loadPlayers($('player-q').value.trim()).catch((e) => toast(e.message));
});

PAGE_LOADERS.player = async (param) => {
  const phone = (param && param.phone) || (playerCtx && playerCtx.phone);
  if (!phone) { back(); return; }
  const r = await api('/players/' + encodeURIComponent(phone));
  const p = r.player;
  playerCtx = { phone: p.phone, player: p, detail: r };
  const cur = stack[stack.length - 1];
  if (cur && cur.page === 'player') { cur.label = p.name; renderCrumb(); }
  $('player-name').textContent = p.name;
  const div = p.division
    ? 'Division ' + p.division.division + ' · পয়েন্ট ' + bn(p.division.points) + ' · ম্যাচ ' + bn(p.division.matchesPlayed) + (p.division.rating ? ' · রেটিং ' + bn(p.division.rating) : '')
    : 'এখনো খেলেনি';
  const ranked = p.ranked ? bn(p.ranked.points) + ' পয়েন্ট · জয় ' + bn(p.ranked.wins) + ' / ' + bn(p.ranked.games) + ' গেম (' + esc(p.ranked.season) + ')' : 'নেই';
  $('player-info').innerHTML =
    '<h3>' + esc(p.name) + ' ' + (p.banned ? '<span class="badge red">ব্যান করা</span>' : '<span class="badge green">সক্রিয়</span>') +
    (p.isVip ? ' <span class="badge gold">VIP</span>' : '') + (p.isGuest ? ' <span class="badge">গেস্ট</span>' : '') + '</h3>' +
    '<p class="muted">প্লেয়ার আইডি: ' + bn(p.playerId) + ' · ফোন: ' + esc(p.phone) + '<br>' +
    '🪙 কয়েন: <b>' + bn(p.coins) + '</b> · ম্যাচ: ' + bn(p.matches) + ' · জয়: ' + bn(p.wins) + ' · মোট জয় কয়েন: ' + bn(p.coinsWon) + '<br>' +
    'ELO: ' + bn(p.elo) + ' (' + esc(p.tier || '') + ') · জয়ের ধারা: ' + bn(p.winStreak) + ' · লগইন ধারা: ' + bn(p.loginStreak) + ' দিন<br>' +
    'সতর্কবার্তা পেয়েছে: ' + bn(p.warnings) + ' বার · পুশ: ' + (p.pushSubscribed ? 'চালু' : 'বন্ধ') + '<br>' +
    'চ্যাট মিউট: ' + (p.mutedUntil && p.mutedUntil > Date.now() ? fmtDate(p.mutedUntil) + ' পর্যন্ত' : 'না') + '<br>' +
    'ডিভিশন: ' + esc(div) + '<br>র‍্যাংকড: ' + esc(ranked) + '<br>যোগ দিয়েছে: ' + fmtDate(p.createdAt) + '</p>' +
    (p.adminNote ? '<p>📝 <b>অ্যাডমিন নোট:</b> ' + esc(p.adminNote) + '</p>' : '');
  $('vip-state').textContent =
    'বর্তমান অবস্থা: ' + (p.isVip ? 'VIP আছে' : 'VIP নেই') +
    ' · অ্যাডমিন VIP: ' + (p.vipManual ? 'চালু' : 'বন্ধ') +
    ' · স্ট্যাট VIP: ' + (p.vipStat ? 'হ্যাঁ' : 'না');
  $('vip-toggle').checked = !!p.vipManual;
  $('ban-state').textContent = p.banned ? 'এই প্লেয়ার এখন ব্যান করা আছে — লগইন করতে পারবে না।' : 'এই প্লেয়ার সক্রিয় আছে।';
  $('btn-ban').textContent = p.banned ? 'ব্যান তুলে দিন' : 'ব্যান করুন';
  $('coins-player-line').textContent = p.name + ' · বর্তমান ব্যালেন্স 🪙 ' + bn(p.coins);
  $('warn-player-line').textContent = p.name + ' · আগের সতর্কবার্তা: ' + bn(p.warnings) + ' বার';
  $('mute-state').textContent = p.name + ' · চ্যাট মিউট: ' + (p.mutedUntil && p.mutedUntil > Date.now() ? fmtDate(p.mutedUntil) + ' পর্যন্ত আছে' : 'নেই');
  $('resetpw-line').textContent = p.name + ' (' + p.phone + ')';
  $('note-text').value = p.adminNote || '';
};
$('vip-toggle').addEventListener('change', async () => {
  if (!playerCtx) return;
  const vip = $('vip-toggle').checked;
  try {
    const r = await api('/players/vip', { method: 'POST', body: { phone: playerCtx.phone, vip } });
    toast(vip ? 'অ্যাডমিন VIP চালু হয়েছে 👑' : 'অ্যাডমিন VIP বন্ধ হয়েছে');
    playerCtx.player.vipManual = r.vipManual;
    playerCtx.player.isVip = r.isVip;
    PAGE_LOADERS.player({ phone: playerCtx.phone }).catch(() => {});
  } catch (e) { toast(e.message); $('vip-toggle').checked = !vip; }
});
$('btn-ban').addEventListener('click', () => {
  if (!playerCtx) return;
  const p = playerCtx.player;
  const target = !p.banned;
  askConfirm(
    target ? 'ব্যান করুন' : 'ব্যান তুলুন',
    target ? p.name + '-কে ব্যান করবেন? সে আর লগইন করতে পারবে না।' : p.name + '-এর ব্যান তুলে দেবেন?',
    target ? 'ব্যান করুন' : 'ব্যান তুলুন',
    async () => {
      await api('/players/ban', { method: 'POST', body: { phone: p.phone, banned: target } });
      toast(target ? 'ব্যান করা হয়েছে' : 'ব্যান তোলা হয়েছে');
    }
  );
});
$('btn-player-delete').addEventListener('click', () => {
  if (!playerCtx) return;
  const p = playerCtx.player;
  askConfirm('অ্যাকাউন্ট মুছুন',
    p.name + ' (' + p.phone + ')-এর অ্যাকাউন্ট পুরোপুরি মুছে যাবে। এটা ফেরানো যাবে না।',
    'মুছে ফেলুন',
    async () => {
      await api('/players/delete', { method: 'POST', body: { phone: p.phone } });
      toast('অ্যাকাউন্ট মোছা হয়েছে');
      playerCtx = null;
      navTo('players');
    });
});

/* ------------------------------------------------ player action pages */
$('coins-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!playerCtx) return;
  try {
    const r = await api('/players/coins', {
      method: 'POST',
      body: { phone: playerCtx.phone, amount: Number($('coins-amount').value), reason: $('coins-reason').value.trim() },
    });
    toast('কয়েন আপডেট হয়েছে — নতুন ব্যালেন্স ' + bn(r.coins));
    $('coins-amount').value = ''; $('coins-reason').value = '';
    back();
  } catch (e) { toast(e.message); }
});
$('warn-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!playerCtx) return;
  try {
    const r = await api('/players/warn', {
      method: 'POST',
      body: { phone: playerCtx.phone, message: $('warn-message').value.trim() },
    });
    toast('সতর্কবার্তা পাঠানো হয়েছে (মোট ' + bn(r.warnings) + ' বার)');
    $('warn-message').value = '';
    back();
  } catch (e) { toast(e.message); }
});
$('mute-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!playerCtx) return;
  try {
    const r = await api('/players/mute', {
      method: 'POST',
      body: { phone: playerCtx.phone, hours: Number($('mute-hours').value) },
    });
    toast('মিউট করা হয়েছে — ' + fmtDate(r.mutedUntil) + ' পর্যন্ত');
    back();
  } catch (e) { toast(e.message); }
});
$('btn-unmute').addEventListener('click', async () => {
  if (!playerCtx) return;
  try {
    await api('/players/mute', { method: 'POST', body: { phone: playerCtx.phone, hours: 0 } });
    toast('মিউট তোলা হয়েছে');
    back();
  } catch (e) { toast(e.message); }
});
$('note-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!playerCtx) return;
  try {
    await api('/players/note', { method: 'POST', body: { phone: playerCtx.phone, note: $('note-text').value } });
    toast('নোট সেভ হয়েছে 📝');
    back();
  } catch (e) { toast(e.message); }
});
$('resetpw-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!playerCtx) return;
  try {
    await api('/players/reset-password', { method: 'POST', body: { phone: playerCtx.phone, newPassword: $('resetpw-new').value } });
    toast('পাসওয়ার্ড বদলানো হয়েছে — প্লেয়ারকে জানিয়ে দিন');
    $('resetpw-new').value = '';
    back();
  } catch (e) { toast(e.message); }
});
PAGE_LOADERS['player-tx'] = async () => {
  if (!playerCtx) { back(); return; }
  const r = await api('/players/' + encodeURIComponent(playerCtx.phone) + '/transactions');
  $('tx-summary').innerHTML = '<h3>' + esc(playerCtx.player.name) + '</h3>' +
    '<p class="muted">সর্বকালের মোট আয় (কাউন্টার): 🪙 ' + bn(r.coinsEarnedLifetime) + '</p>';
  $('tx-list').innerHTML = r.transactions.length ? r.transactions.map((t) =>
    '<div class="list-item">' +
    (t.amount == null ? '' : '<span class="' + (t.amount >= 0 ? 'gold' : '') + '">' + (t.amount >= 0 ? '+' : '') + bn(t.amount) + '</span> · ') +
    esc(t.label) + '<div class="sub">' + esc(t.kind) + ' · ' + fmtDate(t.createdAt) + '</div></div>'
  ).join('') : '<p class="muted">কোনো রেকর্ড নেই</p>';
};
PAGE_LOADERS['player-matches'] = async () => {
  if (!playerCtx) { back(); return; }
  const d = playerCtx.detail || (await api('/players/' + encodeURIComponent(playerCtx.phone)));
  const rows = (d.matchLog && d.matchLog.length ? d.matchLog : d.history) || [];
  $('pm-list').innerHTML = rows.length ? rows.map(matchRow).join('') : '<p class="muted">কোনো ম্যাচ ইতিহাস নেই</p>';
};

/* ------------------------------------------------------------ announcement */
PAGE_LOADERS.announce = async () => {
  const a = await api('/announcement');
  $('announce-current').innerHTML = a.active
    ? '<h3>📣 চলতি ঘোষণা</h3><p><b>' + esc(a.title) + '</b></p><p>' + esc(a.body) + '</p>' +
      '<p class="muted">প্রকাশ: ' + fmtDate(a.publishedAt) + ' · গেম খুললেই সবাই দেখবে</p>'
    : '<h3>কোনো ঘোষণা চলছে না</h3><p class="muted">নতুন ঘোষণা প্রকাশ করলে সব প্লেয়ারের গেমে পুরো স্ক্রিনে দেখাবে।</p>';
  $('btn-announce-stop').hidden = !a.active;
};
$('btn-announce-stop').addEventListener('click', () => {
  askConfirm('ঘোষণা বন্ধ করুন', 'বর্তমান ঘোষণাটা এখনই বন্ধ করে দেবেন?', 'বন্ধ করুন', async () => {
    await api('/announcement/stop', { method: 'POST' });
    toast('ঘোষণা বন্ধ হয়েছে');
  });
});
$('announce-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const r = await api('/announcement', {
      method: 'POST',
      body: { title: $('announce-title').value.trim(), body: $('announce-body').value.trim() },
    });
    toast('ঘোষণা প্রকাশ হয়েছে — ' + bn(r.delivered) + ' জনকে জানানো হয়েছে 📢');
    $('announce-title').value = ''; $('announce-body').value = '';
    back();
  } catch (e) { toast(e.message); }
});

/* ------------------------------------------------------------ notifications */
const SEGMENTS = [
  ['all', 'সবাই'], ['push', 'পুশ চালু প্লেয়ার'], ['active7', 'শেষ ৭ দিনে সক্রিয়'],
  ['inactive7', 'শেষ ৭ দিনে নিষ্ক্রিয়'], ['new7', 'শেষ ৭ দিনে নতুন'], ['division', 'ডিভিশন প্লেয়ার'],
];
const SEGMENT_LABEL = Object.fromEntries(SEGMENTS);
const NOTIFY_STATUS = {
  scheduled: '<span class="badge yellow">শিডিউল করা</span>',
  sent: '<span class="badge green">পাঠানো হয়েছে</span>',
  cancelled: '<span class="badge red">বাতিল</span>',
};
function fillSegments(selectEl) {
  selectEl.innerHTML = SEGMENTS.map(([v, l]) => '<option value="' + v + '">' + esc(l) + '</option>').join('');
}
fillSegments($('notify-segment'));
fillSegments($('sched-segment'));
$('notify-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const r = await api('/notify/send', {
      method: 'POST',
      body: {
        title: $('notify-title').value.trim(), body: $('notify-body').value.trim(),
        segment: $('notify-segment').value, imageUrl: $('notify-image').value.trim(),
      },
    });
    toast('পাঠানো হয়েছে — ' + bn(r.recipients) + ' জনের মধ্যে ' + bn(r.stored || 0) + ' জনের ইনবক্সে পৌঁছেছে');
    back();
  } catch (e) { toast(e.message); }
});
$('schedule-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const when = $('sched-at').value;
  if (!when) { toast('সময় বাছুন'); return; }
  try {
    await api('/notify/schedule', {
      method: 'POST',
      body: {
        title: $('sched-title').value.trim(), body: $('sched-body').value.trim(),
        segment: $('sched-segment').value, imageUrl: $('sched-image').value.trim(),
        sendAt: new Date(when).getTime(),
      },
    });
    toast('শিডিউল করা হয়েছে ⏰');
    back();
  } catch (e) { toast(e.message); }
});
let notifyCache = [];
PAGE_LOADERS['notify-list'] = async () => {
  const r = await api('/notify/scheduled');
  notifyCache = r.notifications;
  $('scheduled-list').innerHTML = r.notifications.length ? r.notifications.map((n) =>
    '<button class="list-item" data-id="' + n.id + '"><b>' + esc(n.title) + '</b> ' + (NOTIFY_STATUS[n.status] || esc(n.status)) +
    '<div class="sub">' + esc(SEGMENT_LABEL[n.segment] || n.segment) + ' · সময়: ' + fmtDate(n.sendAt) + '</div></button>'
  ).join('') : '<p class="muted">কোনো শিডিউল নেই</p>';
  $('scheduled-list').querySelectorAll('[data-id]').forEach((b) => {
    b.addEventListener('click', () => {
      const n = notifyCache.find((x) => x.id === Number(b.dataset.id));
      go('notify-detail', { id: Number(b.dataset.id) }, n ? n.title : '');
    });
  });
};
PAGE_LOADERS['notify-detail'] = async (param) => {
  if (!notifyCache.length) {
    const r = await api('/notify/scheduled');
    notifyCache = r.notifications;
  }
  const n = notifyCache.find((x) => x.id === (param && param.id));
  if (!n) { back(); return; }
  $('notify-detail-body').innerHTML =
    '<h3>' + esc(n.title) + '</h3><p>' + esc(n.body) + '</p>' +
    (n.imageUrl ? '<p class="muted">ছবি: ' + esc(n.imageUrl) + '</p>' : '') +
    '<p class="muted">সেগমেন্ট: ' + esc(SEGMENT_LABEL[n.segment] || n.segment) +
    '<br>পাঠানোর সময়: ' + fmtDate(n.sendAt) +
    '<br>অবস্থা: ' + (NOTIFY_STATUS[n.status] ? '' : esc(n.status)) + (NOTIFY_STATUS[n.status] || '') +
    (n.sentAt ? '<br>পাঠানো হয়েছে: ' + fmtDate(n.sentAt) : '') +
    (n.result ? '<br>ফলাফল: ' + esc(n.result) : '') + '</p>';
  const cancelBtn = $('notify-cancel-btn');
  cancelBtn.hidden = n.status !== 'scheduled';
  cancelBtn.onclick = () => {
    askConfirm('শিডিউল বাতিল', '"' + n.title + '"-এর শিডিউল বাতিল করবেন?', 'বাতিল করুন', async () => {
      await api('/notify/cancel', { method: 'POST', body: { id: n.id } });
      toast('বাতিল হয়েছে');
    });
  };
};

/* ------------------------------------------------------------ switches + admin events */
PAGE_LOADERS.switches = async () => {
  const s = await api('/switches');
  $('switch-festival').checked = !!s.festivalTable;
  $('switch-limited').checked = !!s.limitedMode;
};
async function postSwitch(key, value) {
  try {
    await api('/switches', { method: 'POST', body: { [key]: value } });
    toast('আপডেট হয়েছে ✅');
  } catch (e) { toast(e.message); PAGE_LOADERS.switches().catch(() => {}); }
}
$('switch-festival').addEventListener('change', () => postSwitch('festivalTable', $('switch-festival').checked));
$('switch-limited').addEventListener('change', () => postSwitch('limitedMode', $('switch-limited').checked));

let eventCtx = null;
const KIND_LABEL = { festival: 'ফেস্টিভ্যাল', limited: 'লিমিটেড মোড', custom: 'অন্যান্য' };
PAGE_LOADERS['event-list'] = async () => {
  const r = await api('/events');
  $('event-list').innerHTML = r.events.length ? r.events.map((e) =>
    '<button class="list-item" data-id="' + e.id + '"><b>' + esc(e.name) + '</b> ' +
    (e.active ? '<span class="badge green">সক্রিয়</span>' : '<span class="badge">বন্ধ</span>') +
    '<div class="sub">' + esc(KIND_LABEL[e.kind] || e.kind) + (e.note ? ' · ' + esc(e.note) : '') +
    '<br>' + fmtDate(e.startsAt) + (e.endsAt ? ' → ' + fmtDate(e.endsAt) : ' → মেয়াদ নেই') + '</div></button>'
  ).join('') : '<p class="muted">কোনো ইভেন্ট নেই</p>';
  $('event-list').querySelectorAll('[data-id]').forEach((b) => {
    b.addEventListener('click', () => go('event-detail', { id: Number(b.dataset.id) }, b.querySelector('b').textContent));
  });
};
$('event-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const s = $('event-start').value, e = $('event-end').value;
  try {
    await api('/events', {
      method: 'POST',
      body: {
        name: $('event-name').value.trim(), kind: $('event-kind').value,
        note: $('event-note').value.trim(),
        startsAt: s ? new Date(s).getTime() : 0, endsAt: e ? new Date(e).getTime() : 0,
      },
    });
    toast('ইভেন্ট তৈরি হয়েছে 🎉');
    back();
  } catch (err) { toast(err.message); }
});
PAGE_LOADERS['event-detail'] = async (param) => {
  const r = await api('/events');
  const e = r.events.find((x) => x.id === (param && param.id));
  if (!e) { back(); return; }
  eventCtx = e;
  $('event-detail-body').innerHTML =
    '<h3>' + esc(e.name) + '</h3>' +
    '<p class="muted">ধরন: ' + esc(KIND_LABEL[e.kind] || e.kind) + (e.note ? '<br>নোট: ' + esc(e.note) : '') +
    '<br>' + fmtDate(e.startsAt) + (e.endsAt ? ' → ' + fmtDate(e.endsAt) : ' → মেয়াদ নেই') +
    '<br>অবস্থা: ' + (e.active ? '<span class="badge green">সক্রিয়</span>' : '<span class="badge">বন্ধ</span>') + '</p>';
  $('event-toggle-btn').textContent = e.active ? 'ইভেন্ট বন্ধ করুন' : 'ইভেন্ট চালু করুন';
};
$('event-toggle-btn').addEventListener('click', async () => {
  if (!eventCtx) return;
  try {
    await api('/events/toggle', { method: 'POST', body: { id: eventCtx.id, active: !eventCtx.active } });
    toast('ইভেন্ট আপডেট হয়েছে');
    back();
  } catch (e) { toast(e.message); }
});
$('event-delete-btn').addEventListener('click', () => {
  if (!eventCtx) return;
  askConfirm('ইভেন্ট মুছুন', '"' + eventCtx.name + '" ইভেন্টটা মুছে ফেলবেন?', 'মুছে ফেলুন', async () => {
    await api('/events/delete', { method: 'POST', body: { id: eventCtx.id } });
    toast('মোছা হয়েছে');
  });
});

/* ------------------------------------------------------------ division + ranked */
PAGE_LOADERS.division = async () => {
  const r = await api('/division');
  const s = r.season;
  let html = '<h3>সিজন ' + bn(s.id) + ' <span class="badge">' + esc(s.status) + '</span></h3>' +
    '<p class="muted">শুরু: ' + fmtDate(s.startsAt) + '<br>শেষ: ' + fmtDate(s.endsAt) +
    '<br>এই সিজনে প্লেয়ার: ' + bn(r.players) + '</p>';
  if (r.top && r.top.length) {
    html += '<h3>সেরা ১০</h3>' + r.top.map((t, i) =>
      '<p class="muted">#' + bn(i + 1) + ' ' + esc(t.name) + ' — Division ' + bn(t.division) +
      (t.rating ? ' · রেটিং ' + bn(t.rating) : ' · পয়েন্ট ' + bn(t.points)) + ' · ম্যাচ ' + bn(t.matchesPlayed) + '</p>').join('');
  }
  if (r.lastFinalized) {
    html += '<h3>গত সিজন (' + bn(r.lastFinalized.id) + ') চ্যাম্পিয়ন</h3>' + r.lastFinalized.champions.map((c) =>
      '<p class="muted">#' + bn(c.rank) + ' ' + esc(c.name) + ' — Division ' + bn(c.division) + ' · পুরস্কার 🪙 ' + bn(c.prize) + '</p>').join('');
  }
  $('division-info').innerHTML = html;
};
$('btn-division-end').addEventListener('click', () => {
  askConfirm('সিজন শেষ করুন',
    'চলতি সিজন এখনই শেষ হবে — র‍্যাংক অনুযায়ী পুরস্কার সবার অ্যাকাউন্টে যাবে, সবাই Division 9 থেকে নতুন সিজন শুরু করবে।',
    'সিজন শেষ করে পুরস্কার পাঠান',
    async () => {
      const r = await api('/division/end', { method: 'POST' });
      toast('সিজন ' + bn(r.endedSeason) + ' শেষ — নতুন সিজন ' + bn(r.currentSeason) + ' শুরু হয়েছে 🏆');
    });
});
PAGE_LOADERS.standings = async () => {
  const r = await api('/division/standings');
  const head = '<div class="list-item"><b>সিজন ' + bn(r.season.id) + '</b>' +
    '<div class="sub">' + fmtDate(r.season.startsAt) + ' → ' + fmtDate(r.season.endsAt) + ' · মোট ' + bn(r.standings.length) + ' জন (সেরা ১০০)</div></div>';
  $('standings-list').innerHTML = head + (r.standings.length ? r.standings.map((s) =>
    '<button class="list-item" data-phone="' + esc(s.phone) + '"><b>#' + bn(s.rank) + ' ' + esc(s.name) + '</b>' +
    '<div class="sub">Division ' + bn(s.division) + (s.rating ? ' · রেটিং ' + bn(s.rating) : ' · পয়েন্ট ' + bn(s.points)) +
    ' · ম্যাচ ' + bn(s.matchesPlayed) + ' · আইডি ' + bn(s.playerId) + '</div></button>'
  ).join('') : '<p class="muted">এই সিজনে এখনো কেউ খেলেনি</p>');
  wirePlayerRows($('standings-list'));
};
PAGE_LOADERS.ranked = async () => {
  const r = await api('/ranked');
  $('ranked-info').innerHTML = '<h3>চলতি সিজন: ' + esc(r.season) + '</h3>' +
    '<p class="muted">এই সিজনে র‍্যাংকড খেলেছে: ' + bn(r.players) + ' জন</p>' +
    (r.lastReset
      ? '<p class="muted">সর্বশেষ রিসেট: ' + fmtDate(r.lastReset.at) + ' (' + esc(r.lastReset.season) + ' · ' + bn(r.lastReset.archived) + ' জন আর্কাইভ)</p>'
      : '<p class="muted">এখনো কোনো রিসেট হয়নি।</p>');
};
$('btn-ranked-reset').addEventListener('click', () => {
  askConfirm('র‍্যাংকড রিসেট', 'চলতি সিজনের পয়েন্ট আর্কাইভ হয়ে শূন্য থেকে নতুন সিজন শুরু হবে।', 'রিসেট করুন', async () => {
    const r = await api('/ranked/reset', { method: 'POST' });
    toast('রিসেট হয়েছে — ' + bn(r.archived) + ' জন আর্কাইভ হয়েছে');
  });
});

/* ------------------------------------------------------------ leaderboard control */
PAGE_LOADERS.board = async () => {
  const r = await api('/leaderboard');
  $('board-week-label').textContent = 'সপ্তাহ শুরু: ' + (r.weekly ? r.weekly.week : '—');
  const rowAll = (e, i) =>
    '<div class="list-item"><b>#' + bn(i + 1) + ' ' + esc(e.name) + '</b>' +
    '<div class="sub">জয় ' + bn(e.wins) + ' · কয়েন জয় ' + bn(e.coinsWon) + (e.playerId ? ' · আইডি ' + bn(e.playerId) : '') + '</div>' +
    '<div class="item-actions"><button class="btn small danger" data-remove="' + esc(e.playerId || '') + '|' + esc(e.name) + '">সারি সরান</button></div></div>';
  $('board-alltime').innerHTML = r.allTime.length ? r.allTime.map(rowAll).join('') : '<p class="muted">কেউ নেই</p>';
  const wk = (r.weekly && r.weekly.entries) || [];
  $('board-weekly').innerHTML = wk.length ? wk.map((e, i) =>
    '<div class="list-item"><b>#' + bn(i + 1) + ' ' + esc(e.name) + '</b>' +
    '<div class="sub">জয় ' + bn(e.wins) + ' · কয়েন ' + bn(e.coinsWon) + ' · আইডি ' + bn(e.playerId) + '</div></div>'
  ).join('') : '<p class="muted">এই সপ্তাহে কেউ নেই</p>';
  $('board-alltime').querySelectorAll('[data-remove]').forEach((b) => {
    b.addEventListener('click', () => {
      const [pid, name] = b.dataset.remove.split('|');
      askConfirm('সারি সরান', '"' + name + '"-এর সারিটা সর্বকালের বোর্ড থেকে সরাবেন? (সাপ্তাহিক বোর্ড সাপ্তাহিক হিসাব থেকে নিজে তৈরি হয়)', 'সরান', async () => {
        await api('/leaderboard/remove', { method: 'POST', body: pid ? { playerId: Number(pid) } : { name } });
        toast('সারি সরানো হয়েছে');
        PAGE_LOADERS.board().catch(() => {});
      });
    });
  });
};
$('btn-board-reset').addEventListener('click', () => {
  askConfirm('বোর্ড রিসেট', 'সর্বকালের বোর্ডের সব সারি মুছে যাবে — ফেরানো যাবে না।', 'রিসেট করুন', async () => {
    await api('/leaderboard/reset', { method: 'POST' });
    toast('বোর্ড রিসেট হয়েছে');
  });
});

/* ------------------------------------------------------------ tournaments */
let tournamentCtx = null;
const T_STATUS = { open: 'খোলা', live: 'চলছে', done: 'শেষ', cancelled: 'বাতিল' };
PAGE_LOADERS.tournaments = async () => {
  const r = await api('/tournaments');
  $('tournament-list').innerHTML = r.tournaments.length ? r.tournaments.map((t) =>
    '<button class="list-item" data-id="' + t.id + '"><b>' + esc(t.name) + '</b> ' +
    '<span class="badge ' + (t.status === 'live' ? 'green' : t.status === 'open' ? 'yellow' : '') + '">' + esc(T_STATUS[t.status] || t.status) + '</span>' +
    '<div class="sub">এন্ট্রি ' + bn(t.entryCount) + '/' + bn(t.maxPlayers) + ' · স্টেক ' + bn(t.stake) +
    ' · পট ' + bn(t.pot) + '<br>শুরু: ' + fmtDate(t.startsAt) + (t.champion ? '<br>চ্যাম্পিয়ন: ' + esc(t.champion) : '') + '</div></button>'
  ).join('') : '<p class="muted">কোনো টুর্নামেন্ট নেই</p>';
  $('tournament-list').querySelectorAll('[data-id]').forEach((b) => {
    b.addEventListener('click', () => go('tournament', { id: Number(b.dataset.id) }, b.querySelector('b').textContent));
  });
};
$('tourney-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const s = $('tourney-start').value;
  if (!s) { toast('শুরুর সময় দিন'); return; }
  try {
    await api('/tournaments', {
      method: 'POST',
      body: {
        name: $('tourney-name').value.trim(), startsAt: new Date(s).getTime(),
        maxPlayers: Number($('tourney-max').value) || 8, stake: Number($('tourney-stake').value) || 0,
      },
    });
    toast('টুর্নামেন্ট তৈরি হয়েছে 🏆');
    back();
  } catch (e) { toast(e.message); }
});
PAGE_LOADERS.tournament = async (param) => {
  const r = await api('/tournaments/' + (param && param.id));
  const t = r.tournament;
  tournamentCtx = t;
  $('tourney-body').innerHTML =
    '<h3>' + esc(t.name) + '</h3>' +
    '<p class="muted">অবস্থা: ' + esc(T_STATUS[t.status] || t.status) + ' · এন্ট্রি ' + bn(r.entries.length) + '/' + bn(t.maxPlayers) +
    '<br>স্টেক ' + bn(t.stake) + ' · পট ' + bn(t.pot) + ' · শুরু: ' + fmtDate(t.startsAt) +
    (t.champion ? '<br>চ্যাম্পিয়ন: ' + esc(t.champion) : '') + '</p>';
  $('tourney-entries').innerHTML = r.entries.length ? r.entries.map((e) =>
    '<button class="list-item" data-phone="' + esc(e.phone) + '"><b>' + esc(e.name) + '</b>' +
    '<div class="sub">আইডি ' + bn(e.playerId) + ' · সিড ' + bn(e.seed) + '</div></button>'
  ).join('') : '<p class="muted">কেউ যোগ দেয়নি</p>';
  wirePlayerRows($('tourney-entries'));
  $('tourney-matches').innerHTML = r.matches.length ? r.matches.map((m) =>
    '<div class="list-item">রাউন্ড ' + bn(m.round) + ' · ম্যাচ ' + bn(m.slot + 1) +
    '<div class="sub">অবস্থা: ' + esc(m.state) + (m.roomCode ? ' · রুম ' + esc(m.roomCode) : '') +
    (m.winner ? '<br>বিজয়ী ফোন: ' + esc(m.winner) : '') + '</div></div>'
  ).join('') : '<p class="muted">ব্র্যাকেট এখনো তৈরি হয়নি</p>';
  $('tourney-start-btn').hidden = t.status !== 'open';
  $('tourney-cancel-btn').hidden = t.status !== 'open';
};
$('tourney-start-btn').addEventListener('click', () => {
  if (!tournamentCtx) return;
  askConfirm('এখনই শুরু', '"' + tournamentCtx.name + '" এখনই শুরু করবেন? (কমপক্ষে ৪ জন এন্ট্রি লাগবে)', 'শুরু করুন', async () => {
    const r = await api('/tournaments/start', { method: 'POST', body: { id: tournamentCtx.id } });
    toast('অবস্থা: ' + (T_STATUS[r.status] || r.status));
  });
});
$('tourney-cancel-btn').addEventListener('click', () => {
  if (!tournamentCtx) return;
  askConfirm('টুর্নামেন্ট বাতিল', '"' + tournamentCtx.name + '" বাতিল হবে এবং সবার এন্ট্রি স্টেক ফেরত যাবে।', 'বাতিল করুন', async () => {
    await api('/tournaments/cancel', { method: 'POST', body: { id: tournamentCtx.id } });
    toast('বাতিল হয়েছে — স্টেক ফেরত গেছে');
  });
});

/* ------------------------------------------------------------ rooms */
let roomsCache = [];
PAGE_LOADERS.rooms = async () => {
  const r = await api('/rooms');
  roomsCache = r.rooms;
  $('room-list').innerHTML = r.rooms.length ? r.rooms.map((room) =>
    '<button class="list-item" data-code="' + esc(room.code) + '"><b>রুম ' + esc(room.code) + '</b>' +
    '<div class="sub">' + esc(room.mode) + ' · হোস্ট: ' + esc(room.hostName || '—') +
    '<br>সিট ' + bn(room.seats) + ' · ধাপ: ' + esc(room.phase) + ' · আপডেট: ' + fmtDate(room.updatedAt) + '</div></button>'
  ).join('') : '<p class="muted">এখন কোনো লাইভ রুম নেই</p>';
  $('room-list').querySelectorAll('[data-code]').forEach((b) => {
    b.addEventListener('click', () => go('room', { code: b.dataset.code }, 'রুম ' + b.dataset.code));
  });
};
$('rooms-refresh').addEventListener('click', () => PAGE_LOADERS.rooms().catch((e) => toast(e.message)));
PAGE_LOADERS.room = async (param) => {
  const code = param && param.code;
  if (!roomsCache.length) {
    const r = await api('/rooms');
    roomsCache = r.rooms;
  }
  const room = roomsCache.find((x) => x.code === code);
  if (!room) {
    $('room-body').innerHTML = '<p class="muted">রুমটা আর চলছে না (শেষ হয়ে গেছে বা বন্ধ করা হয়েছে)।</p>';
    $('room-close-btn').hidden = true;
    return;
  }
  $('room-body').innerHTML =
    '<h3>রুম ' + esc(room.code) + '</h3>' +
    '<p class="muted">মোড: ' + esc(room.mode) + '<br>হোস্ট: ' + esc(room.hostName || '—') +
    '<br>সিট: ' + bn(room.seats) + '<br>ধাপ: ' + esc(room.phase) + '<br>সর্বশেষ আপডেট: ' + fmtDate(room.updatedAt) + '</p>';
  $('room-close-btn').hidden = false;
  $('room-close-btn').onclick = () => {
    askConfirm('রুম বন্ধ করুন', 'রুম ' + code + ' জোর করে বন্ধ করবেন? ভেতরের সবাই বের হয়ে যাবে।', 'বন্ধ করুন', async () => {
      await api('/rooms/close', { method: 'POST', body: { code } });
      toast('রুম বন্ধ হয়েছে');
    });
  };
};

/* ------------------------------------------------------------ stakes */
PAGE_LOADERS.stakes = async () => {
  const r = await api('/stakes');
  $('stakes-input').value = (r.tiers || []).join('\n');
  $('stakes-defaults').textContent = (r.defaults || []).join(', ');
};
$('stakes-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const tiers = $('stakes-input').value.split(/[\n,]+/).map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
  try {
    const r = await api('/stakes', { method: 'POST', body: { tiers } });
    toast('স্টেক সেভ হয়েছে: ' + r.tiers.join(', '));
    $('stakes-input').value = r.tiers.join('\n');
  } catch (e) { toast(e.message); }
});

/* ------------------------------------------------------------ promo codes */
let promoCtx = null;
PAGE_LOADERS.promo = async () => {
  const r = await api('/promo');
  $('promo-list').innerHTML = r.promos.length ? r.promos.map((c) =>
    '<button class="list-item" data-code="' + esc(c.code) + '"><b>' + esc(c.code) + '</b> ' +
    (c.active ? '<span class="badge green">সক্রিয়</span>' : '<span class="badge red">বন্ধ</span>') +
    '<div class="sub">🪙 ' + bn(c.amount) + ' · ব্যবহার ' + bn(c.uses) + '/' + bn(c.maxUses) +
    '<br>তৈরি: ' + fmtDate(c.createdAt) + ' · মেয়াদ: ' + fmtDate(c.expiresAt) + '</div></button>'
  ).join('') : '<p class="muted">কোনো প্রোমো কোড নেই</p>';
  $('promo-list').querySelectorAll('[data-code]').forEach((b) => {
    b.addEventListener('click', () => go('promo-detail', { code: b.dataset.code }, b.dataset.code));
  });
};
$('promo-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    await api('/promo', {
      method: 'POST',
      body: {
        code: $('promo-code').value.trim(), amount: Number($('promo-amount').value),
        maxUses: Number($('promo-max').value), expiresInDays: Number($('promo-days').value) || 0,
      },
    });
    toast('প্রোমো কোড তৈরি হয়েছে 🎟️');
    back();
  } catch (e) { toast(e.message); }
});
PAGE_LOADERS['promo-detail'] = async (param) => {
  const r = await api('/promo');
  const c = r.promos.find((x) => x.code === (param && param.code));
  if (!c) { back(); return; }
  promoCtx = c;
  $('promo-body').innerHTML =
    '<h3>' + esc(c.code) + ' ' + (c.active ? '<span class="badge green">সক্রিয়</span>' : '<span class="badge red">বন্ধ</span>') + '</h3>' +
    '<p class="muted">পরিমাণ: 🪙 ' + bn(c.amount) + '<br>ব্যবহার: ' + bn(c.uses) + ' / ' + bn(c.maxUses) +
    '<br>তৈরি: ' + fmtDate(c.createdAt) + ' (' + esc(c.createdBy || '') + ')<br>মেয়াদ শেষ: ' + fmtDate(c.expiresAt) + '</p>' +
    '<p class="muted">প্লেয়াররা গেমের প্রোফাইলে এই কোড বসিয়ে কয়েন পায় — প্রতিজন একবারই।</p>';
  $('promo-deactivate-btn').hidden = !c.active;
};
$('promo-deactivate-btn').addEventListener('click', () => {
  if (!promoCtx) return;
  askConfirm('কোড বন্ধ করুন', '"' + promoCtx.code + '" কোডটা বন্ধ করবেন? কেউ আর রিডিম করতে পারবে না।', 'বন্ধ করুন', async () => {
    await api('/promo/deactivate', { method: 'POST', body: { code: promoCtx.code } });
    toast('কোড বন্ধ হয়েছে');
  });
});

/* Shop REMOVED (v5.26.7, owner 2026-11-27): the admin shop pages
   (product list / add / edit / delete, /shop* bridge calls) are gone.
   Admin coin grant/deduct (below) is NOT shop — it stays. */

/* ------------------------------------------------------------ grant-all + lucky draw */
$('grant-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const amount = Number($('grant-amount').value);
  const reason = $('grant-reason').value.trim();
  if (!reason) { toast('কারণ লিখতেই হবে'); return; }
  askConfirm('সবাইকে কয়েন দিন', 'সব প্লেয়ারকে 🪙 ' + bn(amount) + ' করে দেওয়া হবে। কারণ: ' + reason, 'সবাইকে দিন', async () => {
    const r = await api('/players/grant-all', { method: 'POST', body: { amount, reason } });
    $('grant-result').textContent = '✅ ' + bn(r.affected) + ' জন প্লেয়ারকে দেওয়া হয়েছে';
    toast(bn(r.affected) + ' জন প্লেয়ারকে দেওয়া হয়েছে 🎁');
    $('grant-amount').value = ''; $('grant-reason').value = '';
  });
});
/* ------------------------------------------------------------ deduct-all */
let deductBusy = false;
let deductReqId = 0;
$('deduct-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  // Double-submit guard, three parts (askConfirm is callback-based
  // with a single global confirmCb and no onNo — a busy flag held
  // "until the confirm resolves" cannot work, there is no cancel
  // signal to release on):
  //  1. deductBusy covers the PREVIEW FLIGHT ONLY — set at submit,
  //     cleared in the preview finally, which runs right after the
  //     .then that calls askConfirm (promise ordering: .then first,
  //     .finally after). Part 2 covers the dialog window itself.
  //  2. Early-return if the stack-top page is already 'confirm' — a
  //     dialog is open, so a second submit cannot stack a second
  //     confirm page and overwrite confirmCb.
  //  3. The confirm-yes callback sets deductBusy again during the
  //     EXECUTE POST, cleared in its finally.
  if (deductBusy) return;
  const cur = stack[stack.length - 1];
  if (cur && cur.page === 'confirm') return;
  const amount = Number($('deduct-amount').value);
  const reason = $('deduct-reason').value.trim();
  if (!reason) { toast('কারণ লিখতেই হবে'); return; }
  if (!Number.isFinite(amount) || amount <= 0) { toast('কয়েনের পরিমাণ দিন'); return; }
  const reqId = ++deductReqId;
  deductBusy = true;
  const btn = $('deduct-form').querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  api('/players/deduct-all/preview', { method: 'POST', body: { amount } }).then((prev) => {
    // Staleness guard: the admin may have left the page while the
    // preview was in flight — drop it silently, no toast. api() takes
    // no AbortSignal, so an in-flight preview cannot be cancelled.
    const top = stack[stack.length - 1];
    if (reqId !== deductReqId || !top || top.page !== 'deduct') return;
    // #confirm-text is a single plain <p> with no white-space:
    // pre-line rule — flowing text only, no newlines. The numbers are
    // a snapshot ("এই মুহূর্তের হিসাব"): balances can move between
    // preview and execute, so executed can differ from (even exceed)
    // the preview; the result screen reports executed actuals.
    askConfirm('সবার থেকে একসাথে কয়েন কাটুন',
      'এই মুহূর্তের হিসাব — 🪙 ' + bn(prev.players) + ' জন প্লেয়ারের কাছ থেকে জনপ্রতি ' + bn(amount) + ' করে মোট ' + bn(prev.totalDeducted) + ' কয়েন কাটা হবে। এর মধ্যে ' + bn(prev.floored) + ' জনের ব্যালেন্স শূন্য হয়ে যাবে। কারণ: ' + reason + '। এটি এখনকার ব্যালেন্সের হিসাব। কনফার্ম করার আগেই কারও ব্যালেন্স বদলে গেলে (ম্যাচ, কেনাকাটা, গিফট) আসল কাটা আলাদা হতে পারে।',
      'হ্যাঁ, কেটে নিন', async () => {
        deductBusy = true;
        if (btn) btn.disabled = true;
        try {
          const r = await api('/players/deduct-all', { method: 'POST', body: { amount, reason } });
          let msg = '✅ ' + bn(r.affected) + ' জন প্লেয়ারের কাছ থেকে মোট 🪙 ' + bn(r.totalDeducted) + ' কাটা হয়েছে।';
          if (r.floored > 0) msg += ' ' + bn(r.floored) + ' জনের ব্যালেন্স শূন্য হয়েছে।';
          if (r.totalDeducted !== prev.totalDeducted) {
            msg += ' প্রিভিউতে ছিল ' + bn(prev.totalDeducted) + ', আসলে কাটা হয়েছে ' + bn(r.totalDeducted) + '।';
          }
          $('deduct-result').textContent = msg;
          let t = bn(r.affected) + ' জন প্লেয়ারের কাছ থেকে কয়েন কাটা হয়েছে ✂️';
          if (r.floored > 0) t += ' — ' + bn(r.floored) + ' জনের ব্যালেন্স শূন্য হয়েছে ✂️';
          toast(t);
          $('deduct-amount').value = ''; $('deduct-reason').value = '';
        } finally {
          // Execute errors propagate to confirm-yes's own catch (which
          // toasts) — no toast here, or the error would double-toast.
          deductBusy = false;
          if (btn) btn.disabled = false;
        }
      });
  }).catch((e) => {
    toast(e.message);
    $('deduct-result').textContent = '❌ প্রিভিউ আসেনি — আবার চেষ্টা করুন';
  }).finally(() => {
    deductBusy = false;
    if (btn) btn.disabled = false;
  });
});
$('btn-lucky-run').addEventListener('click', () => {
  askConfirm('লাকি ড্র চালান', 'এই সপ্তাহের লাকি ড্র এখনই চালাবেন? এক সপ্তাহে একবারই হয়।', 'ড্র চালান', async () => {
    const r = await api('/lucky-draw', { method: 'POST', body: {} });
    if (r.winners && r.winners.length) {
      $('lucky-result').innerHTML = r.winners.map((w, i) =>
        '<div class="list-item">' + ['🥇', '🥈', '🥉'][i] + ' <b>' + esc(w.name) + '</b> — 🪙 ' + bn(w.prize) + '</div>').join('');
      toast('লাকি ড্র সম্পন্ন 🎉');
    } else {
      $('lucky-result').innerHTML = '<p class="muted">এই সপ্তাহে কোনো টিকিট ছিল না — বিজয়ী নেই।</p>';
      toast('কোনো টিকিট ছিল না');
    }
  });
});

/* ------------------------------------------------------------ moderation */
let reportCtx = null;
PAGE_LOADERS['reports-queue'] = async () => {
  const r = await api('/reports/fair');
  $('report-list').innerHTML = r.reports.length ? r.reports.map((rep) =>
    '<button class="list-item" data-id="' + rep.id + '"><b>' + esc(rep.target.name) + '</b> ' +
    (rep.status === 'open' ? '<span class="badge yellow">খোলা</span>' : '<span class="badge">' + esc(rep.status) + '</span>') +
    '<div class="sub">রিপোর্ট করেছে: ' + esc(rep.reporter.name) + '<br>কারণ: ' + esc(rep.reason) +
    '<br>' + fmtDate(rep.createdAt) + '</div></button>'
  ).join('') : '<p class="muted">কোনো রিপোর্ট নেই</p>';
  $('report-list').querySelectorAll('[data-id]').forEach((b) => {
    b.addEventListener('click', () => go('report', { id: Number(b.dataset.id) }));
  });
};
PAGE_LOADERS.report = async (param) => {
  const r = await api('/reports/fair');
  const rep = r.reports.find((x) => x.id === (param && param.id));
  if (!rep) { back(); return; }
  reportCtx = rep;
  $('report-body').innerHTML =
    '<h3>অভিযুক্ত: ' + esc(rep.target.name) + '</h3>' +
    '<p class="muted">ফোন: ' + esc(rep.target.phone) + '<br>রিপোর্ট করেছে: ' + esc(rep.reporter.name) +
    '<br>কারণ: ' + esc(rep.reason) + '<br>বিস্তারিত: ' + esc(rep.detail || '—') +
    '<br>সময়: ' + fmtDate(rep.createdAt) + '<br>অবস্থা: ' + esc(rep.status) + '</p>' +
    '<button class="btn" id="btn-report-player">অভিযুক্তের প্রোফাইল খুলুন</button>';
  $('btn-report-player').addEventListener('click', () => openPlayer(rep.target.phone));
  $('report-actions').hidden = rep.status !== 'open';
};
async function reportAction(action, extra) {
  if (!reportCtx) return;
  await api('/reports/action', { method: 'POST', body: Object.assign({ id: reportCtx.id, action }, extra || {}) });
  toast('সিদ্ধান্ত কার্যকর হয়েছে ✅');
  back();
}
$('report-dismiss-btn').addEventListener('click', () => reportAction('dismiss').catch((e) => toast(e.message)));
$('report-warn-btn').addEventListener('click', () => {
  if (!reportCtx) return;
  askConfirm('সতর্কবার্তা', reportCtx.target.name + '-কে সতর্কবার্তা পাঠাবেন?', 'সতর্ক করুন', () => reportAction('warn'));
});
$('report-ban-btn').addEventListener('click', () => {
  if (!reportCtx) return;
  askConfirm('ব্যান করুন', reportCtx.target.name + '-কে ব্যান করবেন? সে আর লগইন করতে পারবে না।', 'ব্যান করুন', () => reportAction('ban'));
});
$('report-mute-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try { await reportAction('mute', { hours: Number($('report-mute-hours').value) }); }
  catch (e) { toast(e.message); }
});
PAGE_LOADERS.flags = async () => {
  const r = await api('/reports/fair');
  $('flags-counts').innerHTML = r.flagCounts.length ? r.flagCounts.map((f) =>
    '<button class="list-item" data-phone="' + esc(f.phone) + '"><b>' + esc(f.name) + '</b> ' +
    '<span class="badge red">' + bn(f.count) + ' বার ফ্ল্যাগ</span>' +
    '<div class="sub">' + esc(f.phone) + ' · আইডি ' + bn(f.playerId) + '</div></button>'
  ).join('') : '<p class="muted">কোনো ফ্ল্যাগ নেই</p>';
  wirePlayerRows($('flags-counts'));
  $('flags-list').innerHTML = r.flags.length ? r.flags.map((f) =>
    '<button class="list-item" data-phone="' + esc(f.player.phone) + '"><b>' + esc(f.player.name) + '</b>' +
    '<div class="sub">' + esc(f.kind) + (f.detail ? ' · ' + esc(f.detail) : '') + '<br>' + fmtDate(f.createdAt) + '</div></button>'
  ).join('') : '<p class="muted">কোনো ফ্ল্যাগ নেই</p>';
  wirePlayerRows($('flags-list'));
};
PAGE_LOADERS.chat = async () => {
  const r = await api('/chat');
  $('chat-list').innerHTML = r.messages.length ? r.messages.map((m) =>
    '<div class="list-item"><b>' + esc(m.name) + '</b><div class="sub">' + esc(m.phone) + ' · ' + fmtDate(m.createdAt) + '</div>' +
    '<p style="margin:6px 0 0">' + esc(m.text) + '</p>' +
    '<div class="item-actions">' +
    '<button class="btn small danger" data-del="' + m.id + '">মুছুন</button>' +
    '<button class="btn small" data-mute="' + esc(m.phone) + '">২৪ ঘণ্টা মিউট</button>' +
    '<button class="btn small ghost" data-open="' + esc(m.phone) + '">প্রোফাইল</button>' +
    '</div></div>'
  ).join('') : '<p class="muted">কোনো মেসেজ নেই</p>';
  $('chat-list').querySelectorAll('[data-del]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        await api('/chat/delete', { method: 'POST', body: { id: Number(b.dataset.del) } });
        toast('মেসেজ মোছা হয়েছে');
        PAGE_LOADERS.chat().catch(() => {});
      } catch (e) { toast(e.message); }
    });
  });
  $('chat-list').querySelectorAll('[data-mute]').forEach((b) => {
    b.addEventListener('click', () => {
      askConfirm('চ্যাট মিউট', 'এই প্লেয়ারকে ২৪ ঘণ্টা চ্যাট মিউট করবেন?', 'মিউট করুন', async () => {
        await api('/players/mute', { method: 'POST', body: { phone: b.dataset.mute, hours: 24 } });
        toast('মিউট করা হয়েছে');
      });
    });
  });
  $('chat-list').querySelectorAll('[data-open]').forEach((b) => {
    b.addEventListener('click', () => openPlayer(b.dataset.open));
  });
};
PAGE_LOADERS.clans = async () => {
  const r = await api('/clans');
  $('clan-list').innerHTML = r.clans.length ? r.clans.map((c) =>
    '<button class="list-item" data-id="' + c.id + '"><b>' + esc(c.name) + '</b> [' + esc(c.tag) + ']' +
    '<div class="sub">লিডার: ' + esc(c.leaderName) + ' · সদস্য ' + bn(c.members) + ' · ট্রেজারি 🪙 ' + bn(c.treasury) +
    '<br>তৈরি: ' + fmtDate(c.createdAt) + '</div></button>'
  ).join('') : '<p class="muted">কোনো ক্ল্যান নেই</p>';
  $('clan-list').querySelectorAll('[data-id]').forEach((b) => {
    b.addEventListener('click', () => go('clan', { id: Number(b.dataset.id) }, b.querySelector('b').textContent));
  });
};
let clanCtx = null;
PAGE_LOADERS.clan = async (param) => {
  const r = await api('/clans/' + (param && param.id));
  const c = r.clan;
  clanCtx = c;
  $('clan-body').innerHTML =
    '<h3>' + esc(c.name) + ' [' + esc(c.tag) + ']</h3>' +
    '<p class="muted">লিডার ফোন: ' + esc(c.leaderPhone) + '<br>ট্রেজারি: 🪙 ' + bn(r.treasury) +
    '<br>সদস্য: ' + bn(r.members.length) + '<br>তৈরি: ' + fmtDate(c.createdAt) + '</p>';
  $('clan-members').innerHTML = r.members.length ? r.members.map((m) =>
    '<button class="list-item" data-phone="' + esc(m.phone) + '"><b>' + esc(m.name) + '</b>' +
    '<div class="sub">' + esc(m.phone) + ' · আইডি ' + bn(m.playerId) + ' · যোগ: ' + fmtDate(m.joinedAt) + '</div></button>'
  ).join('') : '<p class="muted">সদস্য নেই</p>';
  wirePlayerRows($('clan-members'));
  $('clan-messages').innerHTML = r.messages.length ? r.messages.map((m) =>
    '<div class="list-item"><b>' + esc(m.name) + '</b><div class="sub">' + fmtDate(m.createdAt) + '</div>' +
    '<p style="margin:6px 0 0">' + esc(m.text) + '</p>' +
    '<div class="item-actions"><button class="btn small danger" data-cdel="' + m.id + '">মুছুন</button></div></div>'
  ).join('') : '<p class="muted">মেসেজ নেই</p>';
  $('clan-messages').querySelectorAll('[data-cdel]').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        await api('/clans/message-delete', { method: 'POST', body: { id: Number(b.dataset.cdel) } });
        toast('মেসেজ মোছা হয়েছে');
        PAGE_LOADERS.clan({ id: c.id }).catch(() => {});
      } catch (e) { toast(e.message); }
    });
  });
};
$('clan-dissolve-btn').addEventListener('click', () => {
  if (!clanCtx) return;
  askConfirm('ক্ল্যান ভেঙে দিন', '"' + clanCtx.name + '" ক্ল্যানটা ভেঙে যাবে — সদস্য, চ্যাট, ট্রেজারি সব মুছে যাবে।', 'ভেঙে দিন', async () => {
    await api('/clans/dissolve', { method: 'POST', body: { id: clanCtx.id } });
    toast('ক্ল্যান ভেঙে দেওয়া হয়েছে');
  });
});

/* ------------------------------------------------------------ system */
PAGE_LOADERS.settings = async () => {
  const s = await api('/settings');
  $('set-maintenance').checked = !!s.maintenance;
  $('set-announcement').value = s.announcement || '';
  $('set-about').value = s.aboutText || '';
};
$('settings-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    await api('/settings', {
      method: 'POST',
      body: {
        maintenance: $('set-maintenance').checked,
        announcement: $('set-announcement').value,
        aboutText: $('set-about').value,
      },
    });
    toast('সেটিংস সেভ হয়েছে ⚙️');
    back();
  } catch (e) { toast(e.message); }
});
async function downloadExport(format) {
  const res = await fetch(API + '/export/users?format=' + format, { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error('এক্সপোর্ট হয়নি (' + res.status + ')');
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'uno-adda-users.' + format;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('btn-export-csv').addEventListener('click', () => downloadExport('csv').then(() => toast('CSV ডাউনলোড হচ্ছে 📥')).catch((e) => toast(e.message)));
$('btn-export-json').addEventListener('click', () => downloadExport('json').then(() => toast('JSON ডাউনলোড হচ্ছে 📥')).catch((e) => toast(e.message)));
const REC_STATUS = { pending: 'বাকি', approved: 'অনুমোদিত', rejected: 'বাতিল' };
PAGE_LOADERS.recovery = async () => {
  const r = await api('/recovery');
  $('recovery-list').innerHTML = r.requests.length ? r.requests.map((q) =>
    '<button class="list-item" data-id="' + q.id + '"><b>' + esc(q.player ? q.player.name : 'অ্যাকাউন্ট নেই') + '</b> · ' + esc(q.phone) +
    ' <span class="badge ' + (q.status === 'pending' ? 'yellow' : '') + '">' + esc(REC_STATUS[q.status] || q.status) + '</span>' +
    '<div class="sub">' + esc(q.note || '') + '<br>' + fmtDate(q.createdAt) + '</div></button>'
  ).join('') : '<p class="muted">কোনো অনুরোধ নেই</p>';
  $('recovery-list').querySelectorAll('[data-id]').forEach((b) => {
    b.addEventListener('click', () => go('recovery-detail', { id: Number(b.dataset.id) }, 'রিকভারি #' + b.dataset.id));
  });
};
let recoveryCtx = null;
PAGE_LOADERS['recovery-detail'] = async (param) => {
  const r = await api('/recovery');
  const q = r.requests.find((x) => x.id === (param && param.id));
  if (!q) { back(); return; }
  recoveryCtx = q;
  $('recovery-body').innerHTML =
    '<h3>' + esc(q.player ? q.player.name : 'এই ফোনে অ্যাকাউন্ট নেই') + '</h3>' +
    '<p class="muted">ফোন: ' + esc(q.phone) + '<br>নোট: ' + esc(q.note || '—') +
    '<br>সময়: ' + fmtDate(q.createdAt) + '<br>অবস্থা: ' + esc(REC_STATUS[q.status] || q.status) +
    (q.decidedAt ? '<br>সিদ্ধান্ত: ' + fmtDate(q.decidedAt) : '') + '</p>' +
    (q.player ? '<button class="btn" id="btn-recovery-open">প্লেয়ারের প্রোফাইল খুলুন</button>' : '');
  const openBtn = $('btn-recovery-open');
  if (openBtn) openBtn.addEventListener('click', () => openPlayer(q.phone));
  $('recovery-approve-card').hidden = q.status !== 'pending';
  $('recovery-reject-btn').hidden = q.status !== 'pending';
};
$('recovery-approve-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!recoveryCtx) return;
  try {
    await api('/recovery/decide', {
      method: 'POST',
      body: { id: recoveryCtx.id, approve: true, newPassword: $('rec-newpass').value },
    });
    toast('অনুমোদন হয়েছে — নতুন পাসওয়ার্ড প্লেয়ারকে জানিয়ে দিন ✅');
    $('rec-newpass').value = '';
    back();
  } catch (e) { toast(e.message); }
});
$('recovery-reject-btn').addEventListener('click', () => {
  if (!recoveryCtx) return;
  askConfirm('রিকভারি বাতিল', 'এই অনুরোধটা বাতিল করবেন?', 'বাতিল করুন', async () => {
    await api('/recovery/decide', { method: 'POST', body: { id: recoveryCtx.id, approve: false } });
    toast('বাতিল হয়েছে');
  });
});
PAGE_LOADERS.support = async () => {
  const r = await api('/support');
  $('support-list').innerHTML = r.tickets.length ? r.tickets.map((t) =>
    '<button class="list-item" data-id="' + t.id + '"><b>' + esc(t.subject || ('#' + t.id)) + '</b> ' +
    (t.status === 'open' ? '<span class="badge yellow">খোলা</span>' : '<span class="badge">' + esc(t.status) + '</span>') +
    '<div class="sub">' + esc(t.name) + ' · ' + esc(t.phone) + ' · ' + esc(t.kind) + ' · ' + fmtDate(t.createdAt) + '</div></button>'
  ).join('') : '<p class="muted">কোনো টিকিট নেই</p>';
  $('support-list').querySelectorAll('[data-id]').forEach((b) => {
    b.addEventListener('click', () => go('ticket', { id: Number(b.dataset.id) }, b.querySelector('b').textContent));
  });
};
let ticketCtx = null;
PAGE_LOADERS.ticket = async (param) => {
  const r = await api('/support');
  const t = r.tickets.find((x) => x.id === (param && param.id));
  if (!t) { back(); return; }
  ticketCtx = t;
  $('ticket-body').innerHTML =
    '<h3>' + esc(t.subject || ('টিকিট #' + t.id)) + '</h3><p>' + esc(t.body) + '</p>' +
    '<p class="muted">' + esc(t.name) + ' · ' + esc(t.phone) + ' · ধরন: ' + esc(t.kind) +
    (t.hasScreenshot ? ' · স্ক্রিনশট আছে' : '') + '<br>' + fmtDate(t.createdAt) + ' · অবস্থা: ' + esc(t.status) + '</p>' +
    (t.reply ? '<p><b>আগের উত্তর:</b> ' + esc(t.reply) + '</p>' : '') +
    '<button class="btn" id="btn-ticket-open">প্লেয়ারের প্রোফাইল খুলুন</button>';
  $('btn-ticket-open').addEventListener('click', () => openPlayer(t.phone));
  $('ticket-status').value = t.status === 'open' ? 'answered' : t.status;
};
$('ticket-reply-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!ticketCtx) return;
  try {
    await api('/support/reply', {
      method: 'POST',
      body: { id: ticketCtx.id, reply: $('ticket-reply').value.trim(), status: $('ticket-status').value },
    });
    toast('উত্তর পাঠানো হয়েছে 🎫');
    $('ticket-reply').value = '';
    back();
  } catch (e) { toast(e.message); }
});
async function loadAudit() {
  const r = await api('/audit');
  $('audit-list').innerHTML = r.audit.length ? r.audit.map((a) =>
    '<div class="list-item"><b>' + esc(a.action) + '</b>' +
    '<div class="sub">' + (a.target ? 'টার্গেট: ' + esc(a.target) + ' · ' : '') + esc(a.detail || '') +
    '<br>' + fmtDate(a.createdAt) + '</div></div>'
  ).join('') : '<p class="muted">কোনো লগ নেই</p>';
}
PAGE_LOADERS.audit = loadAudit;
$('audit-refresh').addEventListener('click', () => loadAudit().catch((e) => toast(e.message)));
$('changepass-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const r = await api('/auth/change-pass', { method: 'POST', body: { currentPass: $('cp-current').value, newPass: $('cp-new').value } });
    saveToken(r.token);
    toast('পাস বদলানো হয়েছে 🔐');
    $('cp-current').value = ''; $('cp-new').value = '';
    back();
  } catch (e) { toast(e.message); }
});

/* ------------------------------------------------------------ boot */
(async () => {
  // If the served HTML is newer than the JS running (stale cached admin.js
  // under the game SW's cache-first rule), reload once so the fresh code
  // takes over. The ?v= bump in index.html makes the reload fetch new JS.
  (function adminBuildHandshake() {
    try {
      const meta = document.querySelector('meta[name="admin-build"]');
      const pageBuild = meta ? meta.getAttribute('content') : null;
      if (!pageBuild || pageBuild === ADMIN_BUILD) return;
      if (sessionStorage.getItem('admin-build-reload') === pageBuild) return;
      sessionStorage.setItem('admin-build-reload', pageBuild);
      location.reload();
    } catch { /* the handshake must never break boot */ }
  })();
  try {
    const state = await api('/auth/state');
    if (!state.setupDone) { showAuth('setup'); return; }
    if (token) {
      try {
        await api('/dashboard');
        enterApp();
        return;
      } catch { saveToken(''); }
    }
    showAuth('login');
  } catch (e) {
    showAuth('login');
    showAuthError('সার্ভারে সমস্যা: ' + e.message);
  }
})();
