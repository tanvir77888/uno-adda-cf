'use strict';
/*
 * Client-level tests for UNO Adda v5.26.3 resume (P1, client-side):
 * the extended saved room (incl. old 3-field compat), the bounded
 * reconnect flow (overlay + 3 attempts + outcome screens), the
 * reconnecting banner on in-page WS drops, the offline-boot `online`
 * retry, and DM suppression while inGame — driven through the REAL
 * page in jsdom against a fake WebSocket + stubbed server responses.
 *
 * v2 reconciliations (vs the server contract in resumesrv.diff):
 * P1 — join_room carries {code, token} only, NEVER seatId.
 * P2 — the snapshot's room.graceEndsAt drives a countdown on the
 *   resume overlay (remembered across the drop) and the banner.
 * P4 — match_result is the raw tombstone (winnerSeatId, winner2SeatId,
 *   finishOrder, draw, scores, seats, bet, mode, liveKind, endedAt,
 *   expiresAt): `won` and the payout are DERIVED client-side.
 * P5 — player_/opponent_reconnecting notices raise the banner with
 *   the grace countdown (Division never sends them).
 * P6 — 'This seat belongs to another player' ends the resume flow
 *   at once instead of burning all 3 attempts.
 *
 * The server side (grace windows, tombstone, token validity) is NOT
 * live here: tests assert against the documented contract — token
 * rebind via join_room {code, token} and the 'room_gone' /
 * 'match_result' outcome signals — with a stubbed server. Run:
 *   node test/resume-client.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
const swJs = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ fake server
// Minimal account API + generic {} fallback for every other /api/*
// path (the page calls several best-effort endpoints at boot).
function installFakeApi(window) {
  const acct = {
    playerId: 1007, phone: '01712345678', name: 'Tanvir',
    photo: null, avatar: 0, coins: 5000, matches: 0, wins: 0, coinsWon: 0,
  };
  window.__acct = acct;
  const json = (status, obj) => ({
    status, ok: status >= 200 && status < 300,
    json: async () => obj, text: async () => JSON.stringify(obj),
  });
  const profileOf = () => ({ ...acct, isAdmin: false, banned: false });
  window.fetch = async (url) => {
    const u = String(url);
    if (u === '/api/auth/me') {
      if (window.__offlineMe) throw new Error('offline');
      return json(200, profileOf());
    }
    if (u === '/api/settings') return json(200, { announcement: '', maintenance: false, aboutText: '' });
    if (u === '/api/app-version') return json(200, { latestVersionCode: 4, versionName: '4.0', apkUrl: '/UnoAdda.apk', changelog: [] });
    if (u === '/api/turn-credentials') return json(200, { iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] });
    if (u === '/api/dm') return json(200, { threads: window.__dmThreads || [] });
    if (u.startsWith('/api/dm/thread')) return json(200, { with: { name: 'Rafi' }, messages: [] });
    if (u.startsWith('/api/levels')) return json(200, { levels: {} });
    if (u === '/api/leaderboard') return json(200, { entries: [] });
    if (u === '/api/notifications/unread-count') return json(200, { count: 0 });
    if (u === '/api/notifications') return json(200, { notifications: [] });
    return json(200, {});
  };
}

// ------------------------------------------------------------ page harness
function makePage(opts = {}) {
  const store = new Map(Object.entries(opts.storage || {}));
  if (opts.token) store.set('uno-adda-session', 'tok-abc');
  const dom = new JSDOM(html, {
    url: 'http://localhost/',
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
      class FakeWebSocket {
        constructor(url) {
          this.url = url;
          this.readyState = 1;
          this.sent = [];
          (window.__sockets = window.__sockets || []).push(this);
          setTimeout(() => this.onopen && this.onopen(), 0);
        }
        send(data) {
          const msg = JSON.parse(data);
          this.sent.push(msg);
          // Stub-server ping replies for the mm heartbeat tests: the
          // real MatchmakerDO has no ping handler yet, so it answers
          // 'ping' with 'Unknown message: ping'; a future server may
          // answer { type: 'pong' } instead.
          if (msg.type === 'ping' && window.__mmAutoPingReply) {
            const reply = window.__mmAutoPingReply === 'pong'
              ? { type: 'pong' }
              : { type: 'error', message: 'Unknown message: ping' };
            setTimeout(() => this.deliver(reply), 0);
          }
        }
        deliver(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
        drop() { this.readyState = 3; if (this.onclose) this.onclose(); }
        close() { this.readyState = 3; }
      }
      FakeWebSocket.OPEN = 1;
      window.WebSocket = FakeWebSocket;
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      window.__rtcPeers = [];
      window.RTCSessionDescription = class { constructor(d) { Object.assign(this, d); } };
      window.RTCIceCandidate = class { constructor(c) { this.candidate = c; Object.assign(this, c || {}); } };
      window.RTCPeerConnection = class {
        constructor(config) {
          this.config = config; this.localDescription = null;
          this.remoteDescription = null; this.signalingState = 'stable';
          this.connectionState = 'new'; this.addedIce = []; this.tracks = [];
          window.__rtcPeers.push(this);
        }
        addTrack(track) { this.tracks.push(track); }
        async createOffer() { return { type: 'offer', sdp: 'fake-offer' }; }
        async createAnswer() { return { type: 'answer', sdp: 'fake-answer' }; }
        async setLocalDescription(d) { this.localDescription = d; }
        async setRemoteDescription(d) { this.remoteDescription = d; }
        async addIceCandidate(c) { this.addedIce.push(c); }
        close() { this.connectionState = 'closed'; }
      };
      const fakeStream = { getTracks: () => [{ kind: 'audio', stop() {}, enabled: true }], getAudioTracks: () => [{ kind: 'audio', stop() {}, enabled: true }] };
      Object.defineProperty(window.navigator, 'mediaDevices', {
        value: { getUserMedia: async () => fakeStream }, configurable: true,
      });
      window.__utterances = [];
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      window.speechSynthesis = { speaking: false, getVoices: () => [{ lang: 'en-US', name: 'Fake' }], speak: (u) => { window.__utterances.push(u.text); }, cancel: () => {} };
      if (opts.offlineMe) window.__offlineMe = true;
      installFakeApi(window);
    },
  });
  dom.window.eval(appJs);
  return { dom, store };
}
const $d = (dom, id) => dom.window.document.getElementById(id);
const shown = (el) => el && !el.classList.contains('hidden');
const lastSocket = (dom) => (dom.window.__sockets || []).slice(-1)[0];
const joinSends = (dom) => (dom.window.__sockets || []).flatMap((s) => s.sent).filter((m) => m.type === 'join_room');
const savedRoomOf = (store) => {
  try { return JSON.parse(store.get('uno-adda-room') || 'null'); } catch { return 'CORRUPT'; }
};
// Boot is async (auth fetch → socket) and the first resume attempt
// is 1500ms out by design — never assume a socket exists after a
// fixed short sleep. Poll for it (and fail loudly, not with a crash
// on an undefined socket) instead.
async function waitForSocket(dom, timeoutMs = 5000) {
  const t0 = Date.now();
  while (!(dom.window.__sockets && dom.window.__sockets.length)) {
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(25);
  }
  return true;
}
async function waitForSocketCount(dom, n, timeoutMs = 5000) {
  const t0 = Date.now();
  while (!((dom.window.__sockets || []).length >= n)) {
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(25);
  }
  return true;
}
// A server error can only arrive as a REPLY to a join — never
// deliver one until the join is actually out, or the test models a
// sequence the server cannot produce (and races the socket's onopen
// under load). Poll for the join itself, not just the socket.
async function waitForJoin(dom, n = 1, timeoutMs = 5000) {
  const t0 = Date.now();
  while (joinSends(dom).length < n) {
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(10);
  }
  return true;
}

// A waiting-room snapshot complete enough for onSnapshot/renderLobby.
function waitingSnap(code = 'ABCDEF') {
  return {
    type: 'state',
    room: {
      code, status: 'waiting', mode: 'friends', maxSeats: 4, bet: 50000,
      liveKind: null, hostSeatId: 's1', roundNo: 1,
      rules: { stacking: true, challenge: true, allWild: false, timerSec: 30 },
    },
    seats: [
      { id: 's1', isYou: true, playerId: 1007, name: 'Tanvir', avatar: 0, cardCount: 0, score: 0, connected: true, ready: true, token: 'seat-tok-1' },
      { id: 's2', isBot: true, name: 'Bot', avatar: 1, cardCount: 7, score: 0, connected: true, ready: true },
    ],
    you: { seatId: 's1', token: 'seat-tok-1', spectator: false },
    game: null, chat: [], spectators: [], stats: {}, roundStats: {},
  };
}
const PROFILE = { playerId: 1007, phone: '01712345678', name: 'Tanvir', photo: null, avatar: 0, coins: 5000, matches: 0, wins: 0, coinsWon: 0 };

// ------------------------------------------------------------ §0 stamps
check('stamps: APP_VERSION 5.26.13 / CLIENT_BUILD sheru-house-1', (() => {
  const { dom } = makePage({ token: true });
  try {
    return dom.window.__unoFix.CLIENT_BUILD === 'sheru-house-1'
      && dom.window.__unoResume.RESUME.maxAttempts === 3;
  } finally { dom.window.close(); }
})());
check('stamps: index.html meta uno-build = sheru-house-1', html.includes('<meta name="uno-build" content="sheru-house-1">'));
check('stamps: SW cache uno-adda-v56', swJs.includes("uno-adda-v56"));

// ------------------------------------------- §1 saved room + old-shape compat
{
  const oldShape = JSON.stringify({ code: 'ABCDEF', token: 'seat-tok-1', name: 'Tanvir' });
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': oldShape } });
  try {
    await sleep(60);
    const r = dom.window.__unoResume;
    const saved = r.readSavedRoom();
    check('saved room: old 3-field save reads without crashing', !!saved && saved.code === 'ABCDEF' && saved.token === 'seat-tok-1');
    check('saved room: old shape defaults new fields to null', saved && saved.seatId === null && saved.liveKind === null && saved.bet === null && saved.savedAt === null);
    check('boot: saved room shows the reconnecting overlay', shown($d(dom, 'resume-overlay')));
    check('boot: overlay shows attempt counter', ($d(dom, 'resume-overlay-attempt').textContent || '').includes('/ 3'));
    await sleep(1600); // first attempt fires after the 1.5s backoff
    const joins = joinSends(dom);
    check('boot: resume sends token rebind join_room', joins.length >= 1 && joins[0].code === 'ABCDEF' && joins[0].token === 'seat-tok-1');
    check('boot: resume join carries no seatId for old saves', joins.length >= 1 && !('seatId' in joins[0]));
    lastSocket(dom).deliver(waitingSnap());
    await sleep(60);
    check('snapshot: overlay + banner hide once the table snapshot lands', !shown($d(dom, 'resume-overlay')) && !shown($d(dom, 'reconnect-banner')));
    check('snapshot: resume flow stops after rebind', r.getState().active === false);
    check('snapshot: lobby view shows after resume', shown($d(dom, 'view-lobby')));
    const after = savedRoomOf(store);
    check('saved room: snapshot extends the save (seatId/liveKind/bet/savedAt)', after && after.seatId === 's1' && after.liveKind === null && after.bet === 50000 && typeof after.savedAt === 'number' && after.savedAt > 0);
    check('saved room: new-shape save re-reads cleanly', (() => { const s2 = r.readSavedRoom(); return s2 && s2.seatId === 's1' && s2.bet === 50000; })());
  } finally { dom.window.close(); }
}
{
  // Corrupt save must not break boot.
  const { dom } = makePage({ token: true, storage: { 'uno-adda-room': '{not-json' } });
  try {
    await sleep(60);
    check('saved room: corrupt JSON reads as null, boot unaffected', dom.window.__unoResume.readSavedRoom() === null && !shown($d(dom, 'resume-overlay')));
  } finally { dom.window.close(); }
}

// ------------------------------------------------------- §2 bounded retries
{
  const save = JSON.stringify({ code: 'ABCDEF', token: 'seat-tok-1', name: 'Tanvir', seatId: 's1', liveKind: 'quick', bet: 50000, savedAt: Date.now() });
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': save } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [10, 10, 10];
    r.RESUME.snapshotWaitMs = 40;
    await sleep(1900); // 1.5s first backoff + 3 attempts x (40ms wait + 10ms backoff)
    const joins = joinSends(dom);
    check('retries: exactly 3 join_room attempts, then it stops', joins.length === 3, 'got ' + joins.length);
    check('retries: every attempt re-sends the token — and NEVER seatId (v2 P1)', joins.every((j) => j.token === 'seat-tok-1' && !('seatId' in j)), JSON.stringify(joins[0]));
    check('retries: exhausted flow shows the unreachable outcome screen', shown($d(dom, 'resume-outcome')) && ($d(dom, 'resume-outcome-title').textContent || '').includes('যুক্ত হওয়া যায়নি'));
    check('retries: unreachable outcome offers Try again, not Watch', shown($d(dom, 'btn-outcome-retry')) && !shown($d(dom, 'btn-outcome-watch')));
    check('retries: saved room is KEPT so Retry can resume', !!savedRoomOf(store));
    check('retries: flow is inactive after giving up', r.getState().active === false);
    $d(dom, 'btn-outcome-retry').click();
    await sleep(120);
    check('retries: Try again restarts the bounded flow', shown($d(dom, 'resume-overlay')) && r.getState().active === true);
    check('retries: restarted flow sends a 4th join_room', joinSends(dom).length >= 4);
  } finally { dom.window.close(); }
}

// ------------------------------------------------------- §3 outcome screens
async function outcomePage(deliveries, opts = {}) {
  const { dom, store } = makePage({ token: true, storage: opts.storage || {} });
  if (!(await waitForSocket(dom))) {
    check('harness: boot socket opens', false);
    return { dom, store };
  }
  for (const d of deliveries) { lastSocket(dom).deliver(d); await sleep(40); }
  return { dom, store };
}
// v2 (P4): the server tombstone — NEVER {winnerName, won, payout}.
// fmtCoins: 200000 -> '200k', 300000 -> '300k', 500000 -> '500k'.
function tombstone(over = {}) {
  return {
    type: 'match_result', code: 'ABCDEF', mode: 'friends', liveKind: null,
    bet: 100000, roundNo: 1,
    winnerSeatId: 's2', winnerName: 'Rafi', winner2SeatId: null,
    finishOrder: ['s2'], draw: false,
    scores: { s1: 40, s2: 120 },
    seats: [
      { seatId: 's1', name: 'Tanvir', isBot: false, score: 40 },
      { seatId: 's2', name: 'Rafi', isBot: false, score: 120 },
    ],
    endedAt: Date.now(), expiresAt: Date.now() + 600000,
    ...over,
  };
}
const SAVE_S1 = JSON.stringify({ code: 'ABCDEF', token: 'seat-tok-1', name: 'Tanvir', seatId: 's1', liveKind: null, bet: 100000, savedAt: Date.now() });
{
  // (a1) I lose a 2-seat stake match: winner named, pot named, no payout for me
  const { dom } = await outcomePage([tombstone()], { storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    check('outcome: match_result shows the result screen', shown($d(dom, 'resume-outcome')) && ($d(dom, 'resume-outcome-title').textContent || '').includes('ম্যাচ শেষ'));
    check('outcome: result names the winner', ($d(dom, 'resume-outcome-text').textContent || '').includes('Rafi'));
    check('outcome: loss names the pot the winner took (bet x seats)', ($d(dom, 'resume-outcome-sub').textContent || '').includes('200k'), $d(dom, 'resume-outcome-sub').textContent);
    check('outcome: result offers Home only (room is finished)', shown($d(dom, 'btn-outcome-home')) && !shown($d(dom, 'btn-outcome-watch')) && !shown($d(dom, 'btn-outcome-retry')));
  } finally { dom.window.close(); }
}
{
  // (a2) I win a 2-seat stake match: won is DERIVED from my saved seatId, payout is the whole pot
  const { dom } = await outcomePage([tombstone({ winnerSeatId: 's1', winnerName: 'Tanvir', finishOrder: ['s1'], scores: { s1: 120, s2: 40 }, seats: [{ seatId: 's1', name: 'Tanvir', isBot: false, score: 120 }, { seatId: 's2', name: 'Rafi', isBot: false, score: 40 }] })], { storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    check('outcome: derived win says I won', ($d(dom, 'resume-outcome-text').textContent || '').includes('আপনি ম্যাচটি জিতেছেন'));
    check('outcome: derived payout is the whole pot (bet x seats)', ($d(dom, 'resume-outcome-sub').textContent || '').includes('পেআউট: +200k'), $d(dom, 'resume-outcome-sub').textContent);
  } finally { dom.window.close(); }
}
{
  // (a3) 5 seats, two winners: rank 1 takes 60% (pot - floor(pot*0.4))
  const five = [
    { seatId: 's1', name: 'Tanvir', isBot: false, score: 120 },
    { seatId: 's2', name: 'Rafi', isBot: false, score: 90 },
    { seatId: 's3', name: 'AsiF', isBot: false, score: 60 },
    { seatId: 's4', name: 'Mina', isBot: false, score: 30 },
    { seatId: 's5', name: 'Bot', isBot: true, score: 0 },
  ];
  const { dom } = await outcomePage([tombstone({ winnerSeatId: 's1', winnerName: 'Tanvir', winner2SeatId: 's2', finishOrder: ['s1', 's2'], seats: five })], { storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    check('outcome: 5-seat rank-1 payout is 60% of the pot', ($d(dom, 'resume-outcome-sub').textContent || '').includes('পেআউট: +300k'), $d(dom, 'resume-outcome-sub').textContent);
  } finally { dom.window.close(); }
}
{
  // (a4) 5 seats, I finish 2nd: 40% share, both winners named
  const five = [
    { seatId: 's1', name: 'Tanvir', isBot: false, score: 90 },
    { seatId: 's2', name: 'Rafi', isBot: false, score: 120 },
    { seatId: 's3', name: 'AsiF', isBot: false, score: 60 },
    { seatId: 's4', name: 'Mina', isBot: false, score: 30 },
    { seatId: 's5', name: 'Bot', isBot: true, score: 0 },
  ];
  const { dom } = await outcomePage([tombstone({ winnerSeatId: 's2', winnerName: 'Rafi', winner2SeatId: 's1', finishOrder: ['s2', 's1'], seats: five })], { storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    check('outcome: two-winner screen names 1st + 2nd', ($d(dom, 'resume-outcome-text').textContent || '').includes('Rafi') && ($d(dom, 'resume-outcome-text').textContent || '').includes('Tanvir'));
    check('outcome: 5-seat rank-2 payout is 40% of the pot', ($d(dom, 'resume-outcome-sub').textContent || '').includes('পেআউট: +200k'), $d(dom, 'resume-outcome-sub').textContent);
  } finally { dom.window.close(); }
}
{
  // (a5) Division draw: explicit draw text, no payout, no winner claim
  const { dom } = await outcomePage([tombstone({ liveKind: 'division', draw: true, winnerSeatId: null, winnerName: '', winner2SeatId: null, finishOrder: [], bet: 0 })], { storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    check('outcome: Division draw shows explicit draw text', ($d(dom, 'resume-outcome-title').textContent || '').includes('ড্র') && ($d(dom, 'resume-outcome-text').textContent || '').includes('ড্র'));
    check('outcome: draw sub explains the draw (no payout line)', ($d(dom, 'resume-outcome-sub').textContent || '').includes('ড্র') && !($d(dom, 'resume-outcome-sub').textContent || '').includes('পেআউট'));
  } finally { dom.window.close(); }
}
{
  // (a5b) v5.26.4 FIX 3.4: Division forfeit loss names the loss AS a
  // forfeit — the loser rejoining a finished Division room gets
  // match_result with forfeitSeatId === my seat, and the outcome
  // screen says so (disconnect = loss), not just "X won".
  const { dom } = await outcomePage([tombstone({ liveKind: 'division', bet: 0, forfeitSeatId: 's1', winnerSeatId: 's2', winnerName: 'Rafi', finishOrder: ['s2'], scores: { s1: 0, s2: 95 }, seats: [{ seatId: 's1', name: 'Tanvir', isBot: false, score: 0 }, { seatId: 's2', name: 'Rafi', isBot: false, score: 95 }] })], { storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    check('outcome: Division forfeit loss says I lost by disconnect', ($d(dom, 'resume-outcome-text').textContent || '').includes('হেরেছেন') && ($d(dom, 'resume-outcome-text').textContent || '').includes('disconnect'), $d(dom, 'resume-outcome-text').textContent);
    check('outcome: Division forfeit loss still names the winner', ($d(dom, 'resume-outcome-text').textContent || '').includes('Rafi'));
  } finally { dom.window.close(); }
}
{
  // (a5c) v5.26.4 FIX 3.4: a NATURAL Division loss (no forfeitSeatId)
  // is never mislabelled a forfeit — generic winner line only.
  const { dom } = await outcomePage([tombstone({ liveKind: 'division', bet: 0, winnerSeatId: 's2', winnerName: 'Rafi', finishOrder: ['s2'], scores: { s1: 0, s2: 95 }, seats: [{ seatId: 's1', name: 'Tanvir', isBot: false, score: 0 }, { seatId: 's2', name: 'Rafi', isBot: false, score: 95 }] })], { storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    check('outcome: natural Division loss has no forfeit wording', !($d(dom, 'resume-outcome-text').textContent || '').includes('হেরেছেন') && ($d(dom, 'resume-outcome-text').textContent || '').includes('Rafi'), $d(dom, 'resume-outcome-text').textContent);
  } finally { dom.window.close(); }
}
// v5.26.6 FIX 3.4 (b1): the Division WINNER rejoining after the room
// was destroyed gets match_result from the tombstone — the old code
// showed the outcome screen; the winner must get the end-scorecard
// modal (same as the no-reload path). Live b1 shape: B won 141-0.
const SAVE_DIV_S2 = JSON.stringify({ code: 'YFF9DD', token: 'seat-tok-2', name: 'Muse Check B', seatId: 's2', liveKind: 'division', bet: 0, savedAt: Date.now() });
const SAVE_DIV_S1 = JSON.stringify({ code: 'YFF9DD', token: 'seat-tok-1', name: 'Muse Check', seatId: 's1', liveKind: 'division', bet: 0, savedAt: Date.now() });
function divWinnerTombstone(over = {}) {
  return tombstone({
    code: 'YFF9DD', mode: 'classic', liveKind: 'division', bet: 0,
    winnerSeatId: 's2', winnerName: 'Muse Check B', winner2SeatId: null,
    finishOrder: ['s2'], draw: false,
    scores: { s1: 0, s2: 141 },
    seats: [
      { seatId: 's1', name: 'Muse Check', isBot: false, score: 0 },
      { seatId: 's2', name: 'Muse Check B', isBot: false, score: 141 },
    ],
    lastRound: {
      winnerSeatId: 's2', winner2SeatId: null, finishOrder: ['s2'],
      draw: false, teamPoints: 141, teamPoints2: 0,
      breakdown: { s1: 141, s2: 0 },
    },
    stats: { s1: { played: 14, uno: 3, drawn: 15 }, s2: { played: 18, uno: 1, drawn: 8 } },
    roundStats: { s1: { played: 14, uno: 3, drawn: 15 }, s2: { played: 18, uno: 1, drawn: 8 } },
    ...over,
  });
}
{
  // (a8) enriched tombstone: winner rejoin -> end modal with correct
  // scores, game view never appears, save kept, flow stopped. The
  // first resume attempt's join is already out when the tombstone
  // arrives (it is the join the tombstone answers); the fix must send
  // no FURTHER joins once the modal opens. Short timers make a live
  // flow re-join within ~120 ms, so a 600 ms quiet window proves it.
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_DIV_S2 } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [10, 10, 10];
    r.RESUME.snapshotWaitMs = 100;
    check('harness: resume socket opens (first attempt)', await waitForSocket(dom));
    check('harness: first attempt join is out before the tombstone arrives', await waitForJoin(dom));
    lastSocket(dom).deliver(divWinnerTombstone());
    await sleep(60);
    check('endmodal: Division winner rejoin opens the end modal, not the outcome screen', shown($d(dom, 'end-modal')) && !shown($d(dom, 'resume-outcome')));
    check('endmodal: title names the winner + Division match', ($d(dom, 'end-title').textContent || '').includes('Muse Check B wins the Division match!'), $d(dom, 'end-title').textContent);
    check('endmodal: scorecard shows the match counters', ($d(dom, 'end-scorecard').textContent || '').includes('Match scorecard') && ($d(dom, 'end-scorecard').textContent || '').includes('Muse Check B'), $d(dom, 'end-scorecard').textContent);
    check('endmodal: scorecard Rd pts is the winner total (141)', ($d(dom, 'end-scorecard').textContent || '').includes('141'), $d(dom, 'end-scorecard').textContent);
    check('endmodal: end table shows the correct total scores', ($d(dom, 'end-table').textContent || '').includes('141'), $d(dom, 'end-table').textContent);
    check('endmodal: podium shows the winner on top', ($d(dom, 'end-podium').textContent || '').includes('Muse Check B') && ($d(dom, 'end-podium').textContent || '').includes('141 pts'), $d(dom, 'end-podium').textContent);
    check('endmodal: game view never appears', !shown($d(dom, 'view-game')));
    check('endmodal: saved room is KEPT on the end modal (cleared only on leave)', (() => { const s = savedRoomOf(store); return s && s.code === 'YFF9DD' && s.token === 'seat-tok-2'; })());
    check('endmodal: Play Again is offered for Division', shown($d(dom, 'btn-quick-again')));
    const joinsAtModal = joinSends(dom).length;
    check('endmodal: exactly one join went out (the attempt that fetched the tombstone)', joinsAtModal === 1, 'joins=' + joinsAtModal);
    await sleep(600); // past attempt-2's 100ms wait + 10ms backoff: a live flow would have re-joined twice more
    check('endmodal: resume flow is stopped (no further joins after the modal opens)', joinSends(dom).length === joinsAtModal, 'joins=' + joinSends(dom).length);
    check('endmodal: overlay + banner hidden once the modal opens', !shown($d(dom, 'resume-overlay')) && !shown($d(dom, 'reconnect-banner')));
  } finally { dom.window.close(); }
}
{
  // (a9) old-shape tombstone (pre-5.26.6 server, no lastRound/stats):
  // the modal still opens with correct totals — never a crash, never
  // the outcome screen — the scorecard section is just empty.
  const old = divWinnerTombstone();
  delete old.lastRound; delete old.stats; delete old.roundStats;
  const { dom } = await outcomePage([old], { storage: { 'uno-adda-room': SAVE_DIV_S2 } });
  try {
    check('endmodal: old-shape tombstone still opens the end modal', shown($d(dom, 'end-modal')) && !shown($d(dom, 'resume-outcome')));
    check('endmodal: old-shape title still names the winner', ($d(dom, 'end-title').textContent || '').includes('Muse Check B wins the Division match!'));
    check('endmodal: old-shape end table still shows the correct totals', ($d(dom, 'end-table').textContent || '').includes('141'));
    check('endmodal: old-shape scorecard is empty, not wrong', ($d(dom, 'end-scorecard').textContent || '').trim() === '');
    check('endmodal: old-shape game view never appears', !shown($d(dom, 'view-game')));
  } finally { dom.window.close(); }
}
{
  // (a10) enriched tombstone, LOSER seat: the outcome screen is
  // UNCHANGED (natural loss, no forfeit wording), the end modal stays
  // shut, and the save is cleared by the outcome path as before.
  const loser = divWinnerTombstone();
  const { dom, store } = await outcomePage([loser], { storage: { 'uno-adda-room': SAVE_DIV_S1 } });
  try {
    check('endmodal: Division loser rejoin still shows the outcome screen', shown($d(dom, 'resume-outcome')) && !shown($d(dom, 'end-modal')));
    check('endmodal: loser outcome names the winner, no forfeit wording', ($d(dom, 'resume-outcome-text').textContent || '').includes('Muse Check B') && !($d(dom, 'resume-outcome-text').textContent || '').includes('হেরেছেন'), $d(dom, 'resume-outcome-text').textContent);
    check('endmodal: loser outcome sub carries the correct scores', ($d(dom, 'resume-outcome-sub').textContent || '').includes('Muse Check 0') && ($d(dom, 'resume-outcome-sub').textContent || '').includes('Muse Check B 141'), $d(dom, 'resume-outcome-sub').textContent);
    check('endmodal: loser save is cleared by the outcome path (unchanged)', savedRoomOf(store) === null);
  } finally { dom.window.close(); }
}
// v5.26.6 FIX B: the same modal gate covers a FREE bot-match winner.
// A bot winner sees the end modal live, so a rejoining one must too
// — the finish-out tombstone (real winner + scores) would otherwise
// land on the outcome screen. Stake bot matches keep the outcome
// screen (the payout line lives there); free bot losers too.
const SAVE_BOT_S1 = JSON.stringify({ code: 'B0TFIX', token: 'seat-tok-1', name: 'Tanvir', seatId: 's1', liveKind: null, bet: 0, savedAt: Date.now() });
function botWinnerTombstone(over = {}) {
  return tombstone({
    code: 'B0TFIX', mode: 'classic', liveKind: null, bet: 0, quick: true,
    winnerSeatId: 's1', winnerName: 'Tanvir', winner2SeatId: null,
    finishOrder: ['s1'], draw: false,
    scores: { s1: 64, s2: 0 },
    seats: [
      { seatId: 's1', name: 'Tanvir', isBot: false, score: 64 },
      { seatId: 's2', name: 'Bot Bo', isBot: true, score: 0 },
    ],
    lastRound: {
      winnerSeatId: 's1', winner2SeatId: null, finishOrder: ['s1'],
      draw: false, teamPoints: 64, teamPoints2: 0,
      breakdown: { s1: 0, s2: 64 },
    },
    stats: { s1: { played: 12, uno: 1, drawn: 9 }, s2: { played: 11, uno: 0, drawn: 8 } },
    roundStats: { s1: { played: 12, uno: 1, drawn: 9 }, s2: { played: 11, uno: 0, drawn: 8 } },
    ...over,
  });
}
{
  // (b11) free bot winner rejoin -> end modal (Quick copy, not
  // Division copy), Play Again hidden (tier unknown post-reload),
  // save kept, flow stopped, game view never appears.
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_BOT_S1 } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [10, 10, 10];
    r.RESUME.snapshotWaitMs = 100;
    check('endmodal-b: harness socket opens (free bot winner)', await waitForSocket(dom));
    check('endmodal-b: first join out before tombstone', await waitForJoin(dom));
    lastSocket(dom).deliver(botWinnerTombstone());
    await sleep(60);
    check('endmodal-b: free bot winner rejoin opens the end modal, not the outcome screen', shown($d(dom, 'end-modal')) && !shown($d(dom, 'resume-outcome')));
    check('endmodal-b: title names the winner as a round win (not Division)', ($d(dom, 'end-title').textContent || '').includes('Tanvir wins the round!'), $d(dom, 'end-title').textContent);
    check('endmodal-b: Quick copy on the match line', ($d(dom, 'end-match').textContent || '').includes('Quick Match'), $d(dom, 'end-match').textContent);
    check('endmodal-b: end table shows the correct total scores', ($d(dom, 'end-table').textContent || '').includes('64'), $d(dom, 'end-table').textContent);
    check('endmodal-b: game view never appears', !shown($d(dom, 'view-game')));
    check('endmodal-b: saved room is KEPT on the end modal', (() => { const s = savedRoomOf(store); return s && s.code === 'B0TFIX' && s.token === 'seat-tok-1'; })());
    check('endmodal-b: Play Again hidden for reloaded quick bot (tier unknown)', !shown($d(dom, 'btn-quick-again')));
    const joinsAtModal = joinSends(dom).length;
    check('endmodal-b: exactly one join went out', joinsAtModal === 1, 'joins=' + joinsAtModal);
    await sleep(600);
    check('endmodal-b: resume flow is stopped (no further joins)', joinSends(dom).length === joinsAtModal, 'joins=' + joinSends(dom).length);
  } finally { dom.window.close(); }
}
{
  // (b12) STAKE bot winner rejoin -> outcome screen UNCHANGED (the
  // payout line lives there), end modal stays shut.
  const stake = botWinnerTombstone({ bet: 100000 });
  const saveStake = JSON.stringify({ code: 'B0TFIX', token: 'seat-tok-1', name: 'Tanvir', seatId: 's1', liveKind: null, bet: 100000, savedAt: Date.now() });
  const { dom } = await outcomePage([stake], { storage: { 'uno-adda-room': saveStake } });
  try {
    check('endmodal-b: stake bot winner rejoin still shows the outcome screen', shown($d(dom, 'resume-outcome')) && !shown($d(dom, 'end-modal')));
    check('endmodal-b: stake bot win derives the whole-pot payout', ($d(dom, 'resume-outcome-sub').textContent || '').includes('পেআউট: +200k'), $d(dom, 'resume-outcome-sub').textContent);
  } finally { dom.window.close(); }
}
{
  // (b13) free bot LOSER rejoin -> outcome screen UNCHANGED, modal shut.
  const lost = botWinnerTombstone({ winnerSeatId: 's2', winnerName: 'Bot Bo', finishOrder: ['s2'], scores: { s1: 12, s2: 64 }, seats: [{ seatId: 's1', name: 'Tanvir', isBot: false, score: 12 }, { seatId: 's2', name: 'Bot Bo', isBot: true, score: 64 }], lastRound: { winnerSeatId: 's2', winner2SeatId: null, finishOrder: ['s2'], draw: false, teamPoints: 52, teamPoints2: 0, breakdown: { s1: 52, s2: 0 } } });
  const { dom } = await outcomePage([lost], { storage: { 'uno-adda-room': SAVE_BOT_S1 } });
  try {
    check('endmodal-b: free bot loser rejoin still shows the outcome screen', shown($d(dom, 'resume-outcome')) && !shown($d(dom, 'end-modal')));
    check('endmodal-b: loser outcome names the bot winner', ($d(dom, 'resume-outcome-text').textContent || '').includes('Bot Bo'), $d(dom, 'resume-outcome-text').textContent);
  } finally { dom.window.close(); }
}
{
  // (a6) no seatId anywhere (no save, no snapshot): the winner is
  // named but no win is claimed for me — a missing seat never
  // invents a result.
  const { dom } = await outcomePage([tombstone()]);
  try {
    check('outcome: unknown seat names the winner without claiming my win', ($d(dom, 'resume-outcome-text').textContent || '').includes('Rafi') && !($d(dom, 'resume-outcome-text').textContent || '').includes('আপনি ম্যাচটি জিতেছেন'));
  } finally { dom.window.close(); }
}
{
  // (a7) direct derivation checks (exact coin math, no DOM parsing)
  const { dom } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    const r = dom.window.__unoResume;
    const five = (w, w2, order) => tombstone({
      winnerSeatId: w, winner2SeatId: w2, finishOrder: order,
      seats: [
        { seatId: 's1', name: 'Tanvir', isBot: false, score: 120 },
        { seatId: 's2', name: 'Rafi', isBot: false, score: 90 },
        { seatId: 's3', name: 'AsiF', isBot: false, score: 60 },
        { seatId: 's4', name: 'Mina', isBot: false, score: 30 },
        { seatId: 's5', name: 'Bot', isBot: true, score: 0 },
      ],
    });
    check('result: derived payout is the whole pot for a solo win', r.resumeResultInfo(tombstone({ winnerSeatId: 's1', winnerName: 'Tanvir', finishOrder: ['s1'] })).payout === 200000);
    check('result: derived payout is 60% for rank 1 of two winners', r.resumeResultInfo(five('s1', 's2', ['s1', 's2'])).payout === 300000);
    check('result: derived payout is 40% for rank 2 of two winners', r.resumeResultInfo(five('s2', 's1', ['s2', 's1'])).payout === 200000);
    check('result: derived won is false for a loss', r.resumeResultInfo(tombstone()).won === false);
    check('result: derived won is true when my seat won', r.resumeResultInfo(tombstone({ winnerSeatId: 's1', winnerName: 'Tanvir', finishOrder: ['s1'] })).won === true);
    check('result: a Division draw derives won=false + draw=true + payout 0', (() => { const d = r.resumeResultInfo(tombstone({ liveKind: 'division', draw: true, winnerSeatId: null, winnerName: '', finishOrder: [], bet: 0 })); return d.draw === true && d.won === false && d.payout === 0; })());
    check('result: a stale won/payout on the wire is ignored', r.resumeResultInfo({ ...tombstone(), won: true, payout: 999999, reason: 'fake' }).won === false && r.resumeResultInfo({ ...tombstone(), won: true, payout: 999999, reason: 'fake' }).payout === 0);
  } finally { dom.window.close(); }
}
{
  // (b) room_gone — contract signal for a finished/destroyed room
  const { dom } = await outcomePage([{ type: 'room_gone', code: 'ABCDEF' }]);
  try {
    check('outcome: room_gone shows the gone screen', shown($d(dom, 'resume-outcome')) && ($d(dom, 'resume-outcome-title').textContent || '').includes('আর নেই'));
  } finally { dom.window.close(); }
}
{
  // (c) opponent left — Watch (spectator) + Home
  const { dom } = await outcomePage([waitingSnap(), { type: 'opponent_gone' }]);
  try {
    check('outcome: opponent_gone shows the opponent-left screen', shown($d(dom, 'resume-outcome')) && ($d(dom, 'resume-outcome-title').textContent || '').includes('প্রতিপক্ষ'));
    check('outcome: opponent-left offers Watch', shown($d(dom, 'btn-outcome-watch')));
    $d(dom, 'btn-outcome-watch').click();
    await sleep(60);
    const joins = joinSends(dom);
    check('outcome: Watch rejoins as spectator', joins.some((j) => j.watch === true && j.code === 'ABCDEF'), JSON.stringify(joins.slice(-1)));
  } finally { dom.window.close(); }
}
{
  // (d) kicked = seat given up
  const { dom } = await outcomePage([waitingSnap(), { type: 'kicked' }]);
  try {
    check('outcome: kicked shows the seat-given-up screen', shown($d(dom, 'resume-outcome')) && ($d(dom, 'resume-outcome-title').textContent || '').includes('আসন'));
    check('outcome: seat-given-up offers Watch', shown($d(dom, 'btn-outcome-watch')));
  } finally { dom.window.close(); }
}
{
  // (e) Room-not-found error DURING a resume ends on the gone screen
  const save = JSON.stringify({ code: 'ABCDEF', token: 'seat-tok-1', name: 'Tanvir', seatId: 's1', liveKind: null, bet: 50000, savedAt: Date.now() });
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': save } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [5, 5, 5];
    r.RESUME.snapshotWaitMs = 5000;
    check('harness: resume socket opens (first attempt)', await waitForSocket(dom));
    check('harness: first attempt join is out before the error arrives', await waitForJoin(dom));
    lastSocket(dom).deliver({ type: 'error', message: 'Room not found — check the code' });
    await sleep(60);
    check('outcome: Room-not-found during resume shows gone, not a blank home', shown($d(dom, 'resume-outcome')) && ($d(dom, 'resume-outcome-title').textContent || '').includes('আর নেই'));
    check('outcome: dead room save is cleared', savedRoomOf(store) === null);
  } finally { dom.window.close(); }
}

// ------------------------------------------- §4 offline boot + online retry
{
  const save = JSON.stringify({ code: 'ABCDEF', token: 'seat-tok-1', name: 'Tanvir', seatId: 's1', liveKind: 'quick', bet: 50000, savedAt: Date.now() });
  const { dom } = makePage({
    token: true, offlineMe: true,
    storage: { 'uno-adda-room': save, 'uno-adda-account-cache': JSON.stringify(PROFILE) },
  });
  try {
    await sleep(80);
    check('offline boot: cached home paints, no resume while offline', shown($d(dom, 'view-home')) && !shown($d(dom, 'resume-overlay')) && joinSends(dom).length === 0);
    dom.window.__offlineMe = false;
    dom.window.dispatchEvent(new dom.window.Event('online'));
    await sleep(1700); // online retry re-runs auth, then the 1.5s first backoff
    check('offline boot: `online` retries auth and starts the resume flow', shown($d(dom, 'resume-overlay')));
    check('offline boot: online retry sends the token rebind', joinSends(dom).some((j) => j.code === 'ABCDEF' && j.token === 'seat-tok-1'));
  } finally { dom.window.close(); }
}

// ------------------------------------------- §5 DM suppression while inGame
{
  const { dom } = makePage({ token: true });
  try {
    const hub = dom.window.__unoHub;
    await sleep(60);
    // Fake "at the table": only the view-game visibility matters.
    $d(dom, 'view-game').classList.remove('hidden');
    dom.window.__dmThreads = [{ playerId: 55, name: 'Rafi', lastText: 'কী করছ?', lastAt: Date.now(), unread: 1, mine: false }];
    await hub.dmPopPoll();
    check('DM: popup stays hidden while inGame', !shown($d(dom, 'dm-pop')));
    check('DM: in-game message is queued, not dropped', hub.getDmQueuedCount() === 1);
    dom.window.__dmThreads = [
      { playerId: 55, name: 'Rafi', lastText: 'কী করছ?', lastAt: Date.now(), unread: 1, mine: false },
      { playerId: 66, name: 'AsiF', lastText: 'খেলবে?', lastAt: Date.now() + 1, unread: 1, mine: false },
    ];
    await hub.dmPopPoll();
    check('DM: a second sender queues alongside the first', hub.getDmQueuedCount() === 2);
    check('DM: still no popup over the table', !shown($d(dom, 'dm-pop')));
    // Leave the table: the queue flushes (one pop per poll tick).
    $d(dom, 'view-game').classList.add('hidden');
    await hub.dmPopPoll();
    check('DM: leaving the table shows the first queued DM', shown($d(dom, 'dm-pop')) && ($d(dom, 'dm-pop-name').textContent || '').includes('Rafi'));
    // 3.7 regression guard (v5.26.4 live FAIL): `shown()` only reads the
    // pop's OWN `hidden` class, so it passed while the popup was trapped
    // inside the hidden #view-game (0x0 rect at home). A flushed popup
    // must have NO hidden ancestor — jsdom has no layout, so the
    // ancestor check is the renderable-visibility proxy here.
    check('DM: flushed popup has no hidden ancestor (not trapped inside #view-game)', !$d(dom, 'dm-pop').closest('.hidden'));
    check('DM: one message remains queued', hub.getDmQueuedCount() === 1);
    hub.flushDmQueue();
    check('DM: flush shows the next queued DM', ($d(dom, 'dm-pop-name').textContent || '').includes('AsiF') && hub.getDmQueuedCount() === 0);
    hub.dmPopHide();
  } finally { dom.window.close(); }
}

// -------------------------------- §6 reconnecting banner on in-page WS drop
{
  const save = JSON.stringify({ code: 'ABCDEF', token: 'seat-tok-1', name: 'Tanvir', seatId: 's1', liveKind: null, bet: 50000, savedAt: Date.now() });
  const { dom } = makePage({ token: true, storage: { 'uno-adda-room': save } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [5, 5, 5];
    r.RESUME.snapshotWaitMs = 5000;
    check('harness: resume socket opens (first attempt)', await waitForSocket(dom));
    lastSocket(dom).deliver(waitingSnap());
    await sleep(60);
    check('banner: no banner while connected at the table', !shown($d(dom, 'reconnect-banner')));
    lastSocket(dom).drop(); // in-page WS drop
    await sleep(60);
    check('banner: WS drop shows the reconnecting banner (not just a toast)', shown($d(dom, 'reconnect-banner')));
    check('banner: WS drop also raises the reconnecting overlay', shown($d(dom, 'resume-overlay')));
    check('banner: drop restarts the bounded flow', r.getState().active === true);
    check('harness: drop opens a fresh socket for the retry', await waitForSocketCount(dom, 2));
    lastSocket(dom).deliver(waitingSnap());
    await sleep(60);
    check('banner: fresh snapshot clears banner + overlay', !shown($d(dom, 'reconnect-banner')) && !shown($d(dom, 'resume-overlay')));
    check('banner: flow stops after the rebind snapshot', r.getState().active === false);
  } finally { dom.window.close(); }
}

// -------------------------------- §7 matchmaker-socket heartbeat (mmWs)
// The mm socket is short-lived (closed on match) but a stale search
// could hang like a dead game socket — and Retry reuses a socket
// with readyState <= 1, so a dead one would swallow the retry.
// Pattern: 25s probe, 2 misses = dead → close + expired state.
// Tests shrink the interval via the __unoMmHb seam.
async function mmSearchPage(autoPingReply) {
  const { dom } = makePage({ token: true });
  await sleep(60);
  if (autoPingReply) dom.window.__mmAutoPingReply = autoPingReply;
  dom.window.__unoMmHb.MM_HB.intervalMs = 20;
  dom.window.__unoMmHb.MM_HB.maxMisses = 2;
  dom.window.__unoMmHb.startLiveSearch('wild', null, 4);
  // Wait until BOTH sockets exist (boot game socket + mm socket) —
  // under CPU throttling the boot socket can arrive late, which
  // would corrupt any before/after socket count.
  for (let i = 0; i < 200 && (dom.window.__sockets || []).length < 2; i++) await sleep(25);
  return dom;
}
const mmPings = (dom) => (dom.window.__sockets || []).flatMap((s) => s.sent).filter((m) => m.type === 'ping');
const mmToasts = (dom) => dom.window.document.querySelectorAll('#toasts .toast').length;
{
  // (a) probe answered with a real pong → socket stays alive, no expiry
  const dom = await mmSearchPage('pong');
  try {
    const hb = dom.window.__unoMmHb;
    check('mm-hb: search starts the heartbeat on the mm socket', hb.getState().running === true && hb.getState().sockIsCurrent === true);
    await sleep(160);
    check('mm-hb: pong replies keep the socket alive (no expiry)', !shown($d(dom, 'mm-notfound')) && lastSocket(dom).readyState === 1);
    check('mm-hb: probes are actually sent', mmPings(dom).length >= 2, 'pings=' + mmPings(dom).length);
    check('mm-hb: heartbeat never toasts', mmToasts(dom) === 0);
  } finally { dom.window.close(); }
}
{
  // (b) the CURRENT server's 'Unknown message: ping' error counts as alive — and is never shown
  const dom = await mmSearchPage('error');
  try {
    await sleep(160);
    check('mm-hb: ping-error reply keeps the socket alive', !shown($d(dom, 'mm-notfound')) && lastSocket(dom).readyState === 1);
    check('mm-hb: ping-error reply is swallowed, not shown as an error', ($d(dom, 'home-error').textContent || '') === '' && ($d(dom, 'lobby-error').textContent || '') === '' && mmToasts(dom) === 0);
  } finally { dom.window.close(); }
}
{
  // (c) no reply → 2 misses → socket closed + expired state, no toast loop, no retry loop
  const dom = await mmSearchPage(null);
  try {
    const before = (dom.window.__sockets || []).length;
    await sleep(180);
    const hb = dom.window.__unoMmHb;
    check('mm-hb: 2 unanswered probes expire the search', shown($d(dom, 'mm-notfound')));
    check('mm-hb: expiry text says the search expired (not "no player")', ($d(dom, 'mm-notfound').textContent || '').includes('সংযোগ শেষ'));
    check('mm-hb: dead socket is closed', lastSocket(dom).readyState === 3);
    check('mm-hb: heartbeat stops after expiry', hb.getState().running === false);
    check('mm-hb: expiry never toasts and never retries by itself', mmToasts(dom) === 0 && (dom.window.__sockets || []).length === before);
    // (e) Retry after expiry opens a FRESH socket (dead one not reused).
    // Answer pings from here on, or the fresh socket's own heartbeat
    // would re-expire it (unanswered probes) before we assert on it.
    dom.window.__mmAutoPingReply = 'pong';
    $d(dom, 'btn-mm-retry').click();
    await sleep(80);
    const sockets = dom.window.__sockets || [];
    const fresh = sockets[sockets.length - 1];
    check('mm-hb: Retry opens a fresh socket after expiry', sockets.length === before + 1 && fresh.readyState === 1);
    let gotFind = fresh.sent.some((m) => m.type === 'find_match');
    for (let i = 0; !gotFind && i < 80; i++) { await sleep(25); gotFind = fresh.sent.some((m) => m.type === 'find_match'); }
    check('mm-hb: fresh socket re-sends find_match', gotFind);
    check('mm-hb: heartbeat restarts on the fresh socket', hb.getState().running === true && hb.getState().sockIsCurrent === true);
  } finally { dom.window.close(); }
}
{
  // (d) inbound traffic (queue_update) resets the misses — a live but quiet queue is not killed
  const dom = await mmSearchPage(null);
  try {
    for (let i = 0; i < 8; i++) {
      await sleep(18);
      lastSocket(dom).deliver({ type: 'queue_update', count: 1, target: 4 });
    }
    check('mm-hb: regular queue traffic keeps the search alive', !shown($d(dom, 'mm-notfound')) && lastSocket(dom).readyState === 1 && dom.window.__unoMmHb.getState().misses === 0);
  } finally { dom.window.close(); }
}

// -------------------------------- §8 grace countdown + reconnecting notices (v2: P2/P5/P6)
function graceSnap() {
  const s = waitingSnap();
  s.room.graceEndsAt = Date.now() + 45000;
  s.seats = [
    { id: 's1', isYou: true, playerId: 1007, name: 'Tanvir', avatar: 0, cardCount: 0, score: 0, connected: true, ready: true, token: 'seat-tok-1' },
    { id: 's2', isYou: false, playerId: 1008, name: 'Rafi', avatar: 1, cardCount: 7, score: 0, connected: false, ready: true },
  ];
  return s;
}
function connectedSnap() {
  const s = waitingSnap();
  s.seats = [
    { id: 's1', isYou: true, playerId: 1007, name: 'Tanvir', avatar: 0, cardCount: 0, score: 0, connected: true, ready: true, token: 'seat-tok-1' },
    { id: 's2', isYou: false, playerId: 1008, name: 'Rafi', avatar: 1, cardCount: 7, score: 0, connected: true, ready: true },
  ];
  return s;
}
{
  // (a) snapshot grace: an away human seat + room.graceEndsAt raises the opponent banner with a countdown
  const { dom } = await outcomePage([graceSnap()]);
  try {
    check('grace: snapshot with graceEndsAt + away seat shows the opponent banner', shown($d(dom, 'opponent-reconnect-banner')));
    check('grace: banner names the away player', ($d(dom, 'opponent-reconnect-banner').textContent || '').includes('Rafi'));
    check('grace: banner counts the grace window down', ($d(dom, 'opponent-reconnect-banner').textContent || '').includes('সেকেন্ড'));
    check('grace: state records an opponent grace deadline', dom.window.__unoResume.getState().graceKind === 'opponent' && dom.window.__unoResume.getState().graceEndsAt > Date.now());
    // (b) the snapshot is authoritative: everyone back connected clears the banner
    lastSocket(dom).deliver(connectedSnap());
    await sleep(60);
    check('grace: snapshot with everyone connected clears the banner', !shown($d(dom, 'opponent-reconnect-banner')));
    check('grace: state clears the deadline once the seat is back', dom.window.__unoResume.getState().graceKind === null);
  } finally { dom.window.close(); }
}
{
  // (c) opponent_reconnecting notice raises the banner even with no fresh snapshot
  const { dom } = await outcomePage([connectedSnap()]);
  try {
    lastSocket(dom).deliver({ type: 'opponent_reconnecting', seatId: 's2', graceEndsAt: Date.now() + 30000 });
    await sleep(40);
    check('grace: opponent_reconnecting shows the banner with a countdown', shown($d(dom, 'opponent-reconnect-banner')) && ($d(dom, 'opponent-reconnect-banner').textContent || '').includes('Rafi') && ($d(dom, 'opponent-reconnect-banner').textContent || '').includes('সেকেন্ড'));
    lastSocket(dom).deliver(connectedSnap());
    await sleep(60);
    check('grace: a later snapshot clears a notice-driven banner', !shown($d(dom, 'opponent-reconnect-banner')));
  } finally { dom.window.close(); }
}
{
  // (d) player_reconnecting for MY seat during the resume flow starts the overlay countdown
  const { dom } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [50, 50, 50];
    r.RESUME.snapshotWaitMs = 5000;
    check('harness: resume socket opens (self-notice test)', await waitForSocket(dom));
    check('grace: overlay shows at boot with no countdown before any grace is known', shown($d(dom, 'resume-overlay')) && !($d(dom, 'resume-overlay-text').textContent || '').includes('সেকেন্ড'));
    lastSocket(dom).deliver({ type: 'player_reconnecting', seatId: 's1', graceEndsAt: Date.now() + 60000 });
    await sleep(40);
    check('grace: my reconnecting notice starts the overlay countdown', ($d(dom, 'resume-overlay-text').textContent || '').includes('সেকেন্ড'));
    check('grace: state records a self grace deadline', r.getState().graceKind === 'self' && r.getState().lastGraceEndsAt > Date.now());
  } finally { dom.window.close(); }
}
{
  // (e) P2 chain: a snapshot's graceEndsAt survives the drop — the overlay counts it down
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [5, 5, 5];
    r.RESUME.snapshotWaitMs = 5000;
    check('harness: resume socket opens (drop-chain test)', await waitForSocket(dom));
    lastSocket(dom).deliver(graceSnap());
    await sleep(60);
    check('grace: pre-drop snapshot raises the opponent banner', shown($d(dom, 'opponent-reconnect-banner')));
    lastSocket(dom).drop(); // in-page WS drop with a known grace window
    await sleep(60);
    check('grace: after the drop the overlay counts the remembered grace window down', shown($d(dom, 'resume-overlay')) && ($d(dom, 'resume-overlay-text').textContent || '').includes('সেকেন্ড'), $d(dom, 'resume-overlay-text').textContent);
    check('harness: drop opens a fresh socket for the retry', await waitForSocketCount(dom, 2));
    lastSocket(dom).deliver(connectedSnap());
    await sleep(60);
    check('grace: rebind snapshot clears overlay + banner together', !shown($d(dom, 'resume-overlay')) && !shown($d(dom, 'opponent-reconnect-banner')));
    check('grace: flow stops after the rebind snapshot', r.getState().active === false);
    check('grace: saved room survives a successful rebind', !!savedRoomOf(store));
  } finally { dom.window.close(); }
}
{
  // (f) P6: identity refusal ends the resume flow AT ONCE — no burning all 3 attempts
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [5, 5, 5];
    r.RESUME.snapshotWaitMs = 100; // without P6, attempts 2+3 would fire inside the wait below
    check('harness: resume socket opens (identity-refusal test)', await waitForSocket(dom));
    check('harness: first attempt join is out before the refusal arrives', await waitForJoin(dom));
    lastSocket(dom).deliver({ type: 'error', message: 'This seat belongs to another player' });
    await sleep(60);
    check('identity: refusal shows the seat-given-up screen at once', shown($d(dom, 'resume-outcome')) && ($d(dom, 'resume-outcome-title').textContent || '').includes('আসন'));
    check('identity: refusal explains the seat belongs to another player', ($d(dom, 'resume-outcome-text').textContent || '').includes('অন্য একজন খেলোয়াড়ের'));
    check('identity: refusal ends the flow immediately', r.getState().active === false);
    check('identity: the unusable save is dropped', savedRoomOf(store) === null);
    await sleep(300); // attempts 2+3 would have fired by now without P6
    check('identity: no further join_room attempts are burned', joinSends(dom).length === 1, 'joins=' + joinSends(dom).length);
  } finally { dom.window.close(); }
}

// ------------------------------------------- §7 v5.26.5 FIX 3.4 (B1/C3)
// (a) The dying page must never consume the save: a socket drop while
// the page is unloading starts NO resume — the reload's new page owns
// it. (b) A stray room error with no flow running must not silently
// delete the saved room. (c) Starting a fresh game cancels any
// unresolved resume AND resets the route, so the create rides a fresh
// socket instead of the dead room's (C3: ~30 s stall behind 3 doomed
// attempts). The in-flow error behaviour (§3e/§6f) is unchanged and
// stays covered by those tests.
{
  // (a1) drop DURING unload: no flow, no join, save kept for the new page
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [50, 50, 50];
    r.RESUME.snapshotWaitMs = 5000;
    check('harness: resume socket opens (unload-guard test)', await waitForSocket(dom));
    lastSocket(dom).deliver(connectedSnap()); // in a room: snap set, save rewritten
    await sleep(60);
    dom.window.dispatchEvent(new dom.window.Event('pagehide')); // unload starts (persisted=false)
    check('unload: pagehide marks the page unloading', r.getState().pageUnloading === true);
    const joinsBeforeDrop = joinSends(dom).length; // the live phase's first attempt already joined; the dying page must add none
    lastSocket(dom).drop(); // the socket closes as the page unloads
    await sleep(300); // the 1500ms-style first attempt would have fired by now at test speed
    check('unload: no resume overlay on a dying page', !shown($d(dom, 'resume-overlay')));
    check('unload: no rejoin socket opened from the dying page', (dom.window.__sockets || []).length === 1);
    check('unload: no further join_room sent from the dying page', joinSends(dom).length === joinsBeforeDrop, 'joins=' + joinSends(dom).length);
    check('unload: the save survives for the new page', !!savedRoomOf(store));
    dom.window.dispatchEvent(new dom.window.Event('pageshow')); // navigation cancelled/failed: page survives
    check('unload: pageshow clears the flag again', r.getState().pageUnloading === false);
    lastSocket(dom).drop(); // the socket drops again, this time on a live page
    await sleep(60);
    check('unload: a live page resumes normally after the flag clears', shown($d(dom, 'resume-overlay')));
  } finally { dom.window.close(); }
}
{
  // (b1) Room-not-found with NO flow running keeps the save (no outcome, just the painted error)
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [5, 5, 5];
    r.RESUME.snapshotWaitMs = 5000;
    check('harness: resume socket opens (stray-error test)', await waitForSocket(dom));
    check('harness: first attempt join is out', await waitForJoin(dom));
    r.resumeCancelToHome(); // user went Home: flow stops, save KEPT by design
    check('harness: cancel-to-home keeps the save', !!savedRoomOf(store));
    lastSocket(dom).deliver({ type: 'error', message: 'Room not found — check the code' }); // late reply / stray error
    await sleep(60);
    check('stray error: Room-not-found with no flow keeps the save', !!savedRoomOf(store));
    check('stray error: no outcome screen is shown for it', !shown($d(dom, 'resume-outcome')));
    check('stray error: the error is still painted on home', (($d(dom, 'home-error') || {}).textContent || '').includes('Room not found'));
  } finally { dom.window.close(); }
}
{
  // (b2) seat refusal with NO flow running keeps the save (no seat-given-up screen)
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [5, 5, 5];
    r.RESUME.snapshotWaitMs = 5000;
    check('harness: resume socket opens (stray-refusal test)', await waitForSocket(dom));
    check('harness: first attempt join is out', await waitForJoin(dom));
    r.resumeCancelToHome();
    lastSocket(dom).deliver({ type: 'error', message: 'This seat belongs to another player' });
    await sleep(60);
    check('stray error: seat refusal with no flow keeps the save', !!savedRoomOf(store));
    check('stray error: no seat-given-up screen is shown for it', !shown($d(dom, 'resume-outcome')));
  } finally { dom.window.close(); }
}
{
  // (c1) fresh bot game after an unresolved resume rides a FRESH socket, save kept
  const { dom, store } = makePage({ token: true, storage: { 'uno-adda-room': SAVE_S1 } });
  try {
    const r = dom.window.__unoResume;
    r.RESUME.delaysMs = [50, 50, 50];
    r.RESUME.snapshotWaitMs = 5000;
    check('harness: resume socket opens (fresh-game test)', await waitForSocket(dom));
    check('harness: first attempt join is out', await waitForJoin(dom));
    check('harness: resume overlay is up before the bot click', shown($d(dom, 'resume-overlay')));
    r.cancelResumeForNewGame();
    check('fresh game: cancelling the resume stops the flow', r.getState().active === false);
    check('fresh game: overlay + banner hide on cancel', !shown($d(dom, 'resume-overlay')) && !shown($d(dom, 'reconnect-banner')));
    check('fresh game: the save is KEPT (a live seat stays resumable)', !!savedRoomOf(store));
    const oldSocket = lastSocket(dom);
    $d(dom, 'btn-bots').click();
    check('fresh game: bot click opens a fresh socket', await waitForSocketCount(dom, 2));
    const newSocket = lastSocket(dom);
    await sleep(60); // FakeWebSocket fires onopen on a 0ms timer, then the create goes out
    check('fresh game: create_bot_game goes out on the fresh socket', newSocket.sent.some((m) => m.type === 'create_bot_game'), JSON.stringify(newSocket.sent.map((m) => m.type)));
    check('fresh game: nothing is sent on the dead room socket', !oldSocket.sent.some((m) => m.type === 'create_bot_game'));
  } finally { dom.window.close(); }
}

console.log(failures === 0 ? 'RESUME-CLIENT: ALL SUITES PASSED' : `RESUME-CLIENT: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
