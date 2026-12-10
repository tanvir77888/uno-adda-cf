'use strict';
/* UNO Adda — client. Renders server snapshots; holds no game rules. */

/* v5.26.9 compositor diet — AUTO-DEGRADE hook (CSS support only).
 * The single auto-degrade flag is `window.__unoDegraded`, owned by
 * the auto-degrade slice (it sets the flag when it detects a
 * low-end / lagging device). CSS cannot read a window property, so
 * this IIFE projects the flag to `<html class="uno-degraded">`,
 * which the AUTO-DEGRADE block at the end of style.css keys off
 * (drops the remaining decorative backdrop blurs + decorative
 * infinite animations). No polling, no timer: the flag is installed
 * as an accessor, so a set at any time — before app.js loads (the
 * current value is picked up) or during play (the setter fires) —
 * applies the class. If another slice already defined the flag as
 * a non-configurable accessor, defineProperty throws and we fall
 * back to a one-time read of the current value. This hook changes
 * no game logic; it only adds/removes a class on <html>. */
(function () {
  var degraded = false;
  function apply(v) {
    degraded = !!v;
    document.documentElement.classList.toggle('uno-degraded', degraded);
  }
  try {
    var current = !!window.__unoDegraded;
    Object.defineProperty(window, '__unoDegraded', {
      configurable: true,
      enumerable: true,
      get: function () { return degraded; },
      set: function (v) { apply(v); },
    });
    if (current) apply(true);
  } catch (e) {
    if (window.__unoDegraded) apply(true);
  }
})();

const $ = (id) => document.getElementById(id);
const COLOR_NAMES = { red: 'Red', yellow: 'Yellow', green: 'Green', blue: 'Blue' };

let ws = null;
let snap = null;               // latest state snapshot
let sessionToken = null;       // account session token (auth) — NOT the room seat token
let account = null;            // account profile from /api/auth/me (coins + stats source of truth)
// 6.7 race (v5.26.5): the boot auth check (bootAuthCheck) sets `account`
// ~2-3s after home first paints — #view-home is visible in the initial
// HTML, so the board button is tappable while `account` is still null.
// openBoard() snapshots `account` at tap time, so a fast tap fetched the
// board headerless, the server answered me:null, and nothing ever
// retried: the my-rank card stayed empty for that whole board visit.
// accountSettled resolves exactly once, when the boot auth check settles
// (logged-in, offline-cached, or no-session -> auth screen), so openBoard
// can wait for it instead of racing it. Idempotent: the `online` retry
// calls bootAuthCheck() again, but the resolver is nulled after use.
let accountSettledResolve = null;
const accountSettled = new Promise((resolve) => { accountSettledResolve = resolve; });
function settleAccount() { if (accountSettledResolve) { accountSettledResolve(); accountSettledResolve = null; } }
let unoArmed = false;          // UNO button pressed, declaration rides the next play
let pendingWildCard = null;    // card id waiting on the color picker
let colorPurpose = null;       // 'wild' | 'first'
let lastEventKey = '';
let chatSeenKey = { lobby: '', game: '' };

// ------------------------------------------------------------ connection
// Cloudflare routing: each room lives in its own Durable Object, addressed
// by room code in the socket path (/ws/<CODE>). Creates use plain /ws and
// the Worker assigns a fresh code; joins/restores must set routeCode first.
let routeCode = null;
let wsRoute; // the routeCode the live socket was actually opened for
// WS HEARTBEAT (v5.26.3): one tiny ping every 25s on the live game
// socket so a dead connection is detected promptly instead of hanging
// (a silent half-open socket otherwise sits forever — no close event,
// no snapshot, no reconnect). The server answers {type:'pong'} with
// no state write (room.js webSocketMessage). Two missed pongs in a
// row (~50s of silence) mean the socket is dead: close it and let the
// EXISTING onclose path reconnect — the heartbeat never toasts, never
// retries, and never runs its own reconnect timer, so it cannot fight
// the reconnect logic or loop. One timer per socket, keyed to the
// socket instance it was started for; a replaced socket's timer goes
// quiet instead of closing the new socket.
const WS_HEARTBEAT_MS = 25000;
const WS_HEARTBEAT_MISS_LIMIT = 2;
let wsLastPongAt = 0;
let wsHeartbeatTimer = null;
function stopWsHeartbeat() {
  if (wsHeartbeatTimer) { clearInterval(wsHeartbeatTimer); wsHeartbeatTimer = null; }
}
function startWsHeartbeat(socket) {
  stopWsHeartbeat();
  wsLastPongAt = Date.now();
  wsHeartbeatTimer = setInterval(() => {
    // A replaced socket's timer: stay silent, never touch the new one.
    if (!socket || ws !== socket) return;
    if (socket.readyState !== 1) return; // still handshaking / already closing
    if (Date.now() - wsLastPongAt > WS_HEARTBEAT_MS * WS_HEARTBEAT_MISS_LIMIT) {
      // Dead socket: close it — onclose below runs the normal
      // reconnect (banner + tryRestore). No toast and no retry here.
      try { socket.close(); } catch { /* already gone */ }
      return;
    }
    try { socket.send(JSON.stringify({ type: 'ping' })); } catch { /* close will follow */ }
  }, WS_HEARTBEAT_MS);
}
function connect(onOpen) {
  if (ws && wsRoute === routeCode) {
    if (ws.readyState === 1) { if (onOpen) onOpen(); return; }
    if (ws.readyState === 0) {
      // Still handshaking: firing the callback now would send into a
      // not-yet-open socket and send() would silently drop it (a slow
      // handshake + an eager tap once lost whole game creations with
      // no error). Chain the callback onto the open event instead.
      const prev = ws.onopen;
      ws.onopen = (e) => { if (prev) prev(e); if (onOpen) onOpen(); };
      return;
    }
  }
  if (ws) {
    // The live socket points at a DIFFERENT room's Durable Object than the
    // one we need now — e.g. the boot socket startSocket() opened on plain
    // /ws before the user typed a friend's code. A join sent over it lands
    // on an empty object and comes back "Room not found", so close it
    // quietly (handlers detached: no reconnect toast, no stale sends) and
    // open a fresh socket to the right object.
    const old = ws;
    ws = null;
    stopWsHeartbeat(); // the old socket's onclose is detached below, so its timer would otherwise outlive it
    old.onopen = old.onmessage = old.onclose = null;
    try { old.close(); } catch { /* already gone */ }
  }
  wsRoute = routeCode;
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + (routeCode ? '/ws/' + routeCode : '/ws'));
  ws.onerror = () => {}; // a dying socket reports through onclose; never let it throw
  startWsHeartbeat(ws); // heartbeat rides this socket only; stopWsHeartbeat runs on close/replace
  ws.onopen = () => {
    wsLastPongAt = Date.now(); // opening counts as proof of life; the first ping goes out a full interval later
    if (onOpen) onOpen();
    if (socketWasDown) {
      // Reconnected after a drop (covers the offline-boot gap too):
      // the server may have shipped a newer build while we were away.
      socketWasDown = false;
      checkForUpdates({ source: 'reconnect' });
    }
    if (voice.joined && voice.rejoinPending) { // socket dropped mid-voice: re-announce so peers re-offer
      voice.rejoinPending = false;
      setTimeout(() => { if (voice.joined) send({ type: 'voice_join' }); }, 600);
    }
  };
  ws.onmessage = (ev) => {
    if (typeof fpUsageAdd === 'function' && ev.data) fpUsageAdd(0, String(ev.data).length);
    const msg = JSON.parse(ev.data);
    if (msg.type === 'pong') { wsLastPongAt = Date.now(); return; } // WS HEARTBEAT (v5.26.3): liveness only, never a state
    if (msg.type === 'state') { snap = msg; queueSnapshot(msg); }
    else if (msg.type === 'error') {
      showError(msg.message);
      build3OnError(msg.message);
      if (/Session expired/.test(msg.message)) forceLogout();
    }
    else if (msg.type === 'opponent_gone') handleOpponentGone();
    else if (msg.type === 'player_reconnecting') onReconnectingNotice(msg);
    else if (msg.type === 'opponent_reconnecting') onReconnectingNotice(msg);
    else if (msg.type === 'room_gone') showResumeOutcome('gone', { code: msg.code });
    else if (msg.type === 'match_result') {
      // v2 (P4): whole tombstone — won/payout are DERIVED in
      // showResumeOutcome, never trusted from the wire.
      // v5.26.6 FIX 3.4 (b1): a rejoining Division WINNER goes to the
      // end-scorecard modal, not the outcome screen. The tombstone
      // branch answers match_result to every seat once the room is
      // destroyed, so a winner reloading after the loser left never
      // sees a 'state' (live 5.26.5 b1: B won 141-0, reloaded, outcome
      // "আপনি ম্যাচটি জিতেছেন!" at 4295 ms, end modal never appeared).
      // The no-reload winner path shows the end modal (onSnapshot
      // roundEnd -> renderEnd), and so must the rejoin. Gated on
      // Division + derived won; losers, draws and every non-Division
      // winner keep the outcome screen exactly as before (stake modes
      // need its payout line).
      // v5.26.6 FIX B: the same modal gate covers a FREE bot-match
      // winner (liveKind null, bet 0, a bot seat present). A bot
      // winner sees the end modal live, so a rejoining one must too
      // — otherwise the finish-out tombstone (real winner + scores)
      // would land on the outcome screen and the check's "END MODAL
      // shown" would fail despite a correct server result. Stake bot
      // matches (bet > 0) and free friend rooms (no bot seat) keep
      // the outcome screen: the payout line lives there.
      const resInfo = resumeResultInfo(msg);
      const freeBotWin = (Number(msg.bet) || 0) === 0 && !msg.liveKind
        && Array.isArray(msg.seats) && msg.seats.some((s) => s.isBot) && resInfo.won;
      if ((msg.liveKind === 'division' || freeBotWin) && resInfo.won) showEndFromTombstone(msg);
      else showResumeOutcome('result', msg);
    }
    else if (msg.type === 'kicked') { showResumeOutcome('seat-given-up', { reason: '👢 হোস্ট আপনাকে রুম থেকে বের করে দিয়েছেন' }); }
    else if (msg.type === 'chat_msg') onChatMsg(msg);
    else if (msg.type === 'reaction') onReaction(msg);
    else if (msg.type === 'sticker') onSticker(msg);
    else if (msg.type === 'win_emote') onWinEmote(msg);
    else if (msg.type === 'room_closed') { showResumeOutcome('gone', { reason: msg.message || 'রুমটি অ্যাডমিন বন্ধ করে দিয়েছেন' }); }
    else if (msg.type === 'voice_roster') onVoiceRoster(msg);
    else if (msg.type === 'voice_peer_joined') onVoicePeerJoined(msg.seatId);
    else if (msg.type === 'voice_peer_left') closePeer(msg.seatId);
    else if (msg.type === 'voice_signal') onVoiceSignal(msg);
  };
  ws.onclose = () => {
    stopWsHeartbeat(); // the socket is dead; its timer must not outlive it (a stale timer closing the NEXT socket is exactly the fight the heartbeat must not pick)
    ws = null;
    socketWasDown = true;
    if (voice.joined) { voice.rejoinPending = true; [...voice.peers.keys()].forEach(closePeer); }
    // v5.26.5 FIX 3.4 (B1): a page that is unloading must never start
    // a resume — the reload's NEW page owns it. The old page's flow
    // used to rejoin, get match_result, and delete the shared save
    // (showResumeOutcome -> leaveRoom) before the new page booted,
    // so the new page landed on a silent home with no outcome.
    if (pageUnloading) return;
    // v5.26.3 resume: a dropped socket mid-room (or with a saved room)
    // goes through the BOUNDED resume flow — banner + overlay, 3
    // attempts, then an explicit outcome screen. Never the old
    // unbounded 1.5s reconnect loop, and never a silent drop.
    if (resumeState.active) return; // attempts are already scheduled
    if (snap || readSavedRoom()) { showResumeBanner(); startResumeFlow(); return; }
    toast('Connection lost — trying to reconnect…');
    setTimeout(() => connect(tryRestore), 1500);
  };
}
function send(obj) {
  if (ws && ws.readyState === 1) {
    const text = JSON.stringify(obj);
    ws.send(text);
    if (typeof fpUsageAdd === 'function') fpUsageAdd(text.length, 0);
  }
}

function myName() { return account ? account.name : 'Player'; }

// v5.26.3 resume (P1): the saved room now carries everything a
// reconnect needs — seat, match kind, stake and save time — so a
// resume lands directly at the table from the server snapshot.
// Old 3-field saves {code, token, name} still read fine: the new
// fields default to null (backward-compat, never crash on old saves).
function readSavedRoom() {
  try {
    const s = JSON.parse(localStorage.getItem('uno-adda-room') || 'null');
    if (!s || typeof s !== 'object' || !s.code || !s.token) return null;
    return {
      code: String(s.code), token: String(s.token), name: s.name || myName(),
      seatId: s.seatId || null, liveKind: s.liveKind || null,
      bet: Number.isFinite(Number(s.bet)) ? Number(s.bet) : null,
      savedAt: Number.isFinite(Number(s.savedAt)) ? Number(s.savedAt) : null,
    };
  } catch { return null; }
}
let lastSaveSig = '';
function saveSession() {
  if (!snap) return;
  const you = snap.you || {};
  // F8 (v5.26.9): this ran on EVERY snapshot — a synchronous
  // localStorage write + JSON.stringify per state message (~1/s).
  // The save only matters when the room identity changes (code /
  // token / seat / kind / stake / name); savedAt is written back by
  // readSavedRoom but nothing ever reads it for a decision, so it
  // is deliberately NOT part of the signature.
  const sig = [snap.room.code, you.token, you.seatId || '', snap.room.liveKind || '', snap.room.bet != null ? snap.room.bet : '', myName()].join('|');
  if (sig === lastSaveSig) return;
  lastSaveSig = sig;
  localStorage.setItem('uno-adda-room', JSON.stringify({
    code: snap.room.code, token: you.token, name: myName(),
    seatId: you.seatId || null, liveKind: snap.room.liveKind || null,
    bet: snap.room.bet != null ? snap.room.bet : null, savedAt: Date.now(),
  }));
}
function tryRestore() {
  const s = readSavedRoom();
  if (!s) return;
  // Token rebind: the server's room.js join_room branch re-attaches
  // this socket to the saved seat by token alone. seatId is NOT sent
  // (v2, P1): the server never reads it, and sending it implied a
  // cross-check that does not exist. The saved seatId is still kept
  // locally — it is how the tombstone result decides whether YOU won
  // (P4) — it just never rides the join.
  const join = { type: 'join_room', code: s.code, token: s.token, name: s.name, avatar: profile.avatar, session: sessionToken };
  send(join);
}

// ------------------------------------------------------------ resume flow
// Bounded reconnect to a saved match: full-screen "Reconnecting…"
// overlay, at most RESUME.maxAttempts attempts (1.5/3/5s backoff
// between attempts, each with a snapshot window), then an explicit
// outcome screen — never an unbounded loop, never a silent failure.
// A state snapshot is the proof a rebind landed: onSnapshot calls
// resumeDone() and the flow stops immediately.
const RESUME = { maxAttempts: 3, delaysMs: [1500, 3000, 5000], snapshotWaitMs: 6000 };
let resumeState = { active: false, attempts: 0, timer: null, waitTimer: null, outcomeCode: null, snapSeqAtStart: 0 };
// v5.26.5 FIX 3.4 (B1): set while the page is unloading (pagehide,
// non-persisted). A dying page must never start — or continue — a
// resume: the reload's NEW page owns it. Declared here so the socket
// handlers above and the resume flow below can both read it; set by
// the pagehide listener beside the pageshow listener further down.
let pageUnloading = false;
// Snapshot generation: a stale pre-drop snapshot must NOT count as a
// successful rebind — only a snapshot that arrives AFTER the flow
// started proves the seat is back at the table.
let snapSeq = 0;
// v5.26.3 resume v2 (P2/P5): grace countdown. The server rides the
// earliest active grace deadline on every snapshot
// (msg.room.graceEndsAt, null when no seat is in grace) and on the
// player_/opponent_reconnecting notices. `lastGraceEndsAt` remembers
// the last snapshot's deadline: if this socket drops, the resume
// overlay counts THAT window down — the time left to win the seat
// back. One 1s ticker repaints whichever countdown is live (the
// overlay for MY seat, the banner for an opponent's).
let lastGraceEndsAt = null;
let graceState = { endsAt: null, seatId: null, name: null, kind: null };
function graceSecondsLeft(endsAt) {
  if (!Number.isFinite(endsAt)) return null;
  return Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
}
function graceCountdownText(endsAt) {
  const left = graceSecondsLeft(endsAt);
  if (left == null) return '';
  return left > 0 ? `⏳ ${left} সেকেন্ড বাকি` : '⏳ সময় শেষ হয়ে যাচ্ছে…';
}
function opponentBannerText() {
  const who = graceState.name ? `${graceState.name} আবার যুক্ত হচ্ছে` : 'প্রতিপক্ষ আবার যুক্ত হচ্ছে';
  const cd = graceCountdownText(graceState.endsAt);
  return `🔄 ${who}…${cd ? ' ' + cd : ''}`;
}
function showOpponentReconnectBanner() {
  const b = $('opponent-reconnect-banner');
  if (!b) return;
  b.textContent = opponentBannerText();
  b.classList.remove('hidden');
}
function hideOpponentReconnectBanner() {
  const b = $('opponent-reconnect-banner');
  if (b) b.classList.add('hidden');
}
function graceTick() {
  if (!graceState.endsAt) return;
  // Write-only-on-change: graceCountdownText only changes once a
  // second, so the 1 s Tick job writes at most once a second.
  if (graceState.kind === 'self') {
    const t = $('resume-overlay-text');
    const overlay = $('resume-overlay');
    if (t && overlay && !overlay.classList.contains('hidden')) {
      setText(t, 'আপনার ম্যাচে ফিরে যুক্ত হচ্ছি… ' + graceCountdownText(graceState.endsAt));
    }
  } else if (graceState.kind === 'opponent') {
    const b = $('opponent-reconnect-banner');
    if (b && !b.classList.contains('hidden')) setText(b, opponentBannerText());
  }
  // Deadline passed: stop ticking; the text stays at its final state.
  if (graceSecondsLeft(graceState.endsAt) === 0) graceStopTicker();
}
function graceStartTicker() {
  if (Tick.has('grace')) return;
  Tick.register('grace', 1000, graceTick);
}
function graceStopTicker() {
  Tick.unregister('grace');
}
function setGraceCountdown(endsAt, seatId, name, kind) {
  graceState.endsAt = endsAt; graceState.seatId = seatId || null;
  graceState.name = name || null; graceState.kind = kind;
  if (Number.isFinite(endsAt) && endsAt > Date.now()) graceStartTicker();
  graceTick();
}
function clearGraceCountdown() {
  graceStopTicker();
  graceState.endsAt = null; graceState.seatId = null; graceState.name = null; graceState.kind = null;
  hideOpponentReconnectBanner();
}
// A seat's socket dropped and its grace window is running — the
// notice carries that seat + graceEndsAt. My own seat (a second tab,
// or the notice racing the drop) feeds the resume overlay countdown;
// anyone else's seat raises the opponent banner with the same
// countdown. Division never sends these — the server suppresses them
// there — so no client-side Division check is needed.
function onReconnectingNotice(msg) {
  const mySeatId = (readSavedRoom() || {}).seatId || (snap && snap.you && snap.you.seatId) || null;
  if (msg.seatId && mySeatId && msg.seatId === mySeatId) {
    if (Number.isFinite(msg.graceEndsAt)) lastGraceEndsAt = msg.graceEndsAt;
    if (resumeState.active && Number.isFinite(msg.graceEndsAt) && msg.graceEndsAt > Date.now()) {
      setGraceCountdown(msg.graceEndsAt, msg.seatId, null, 'self');
    }
    return;
  }
  if (Number.isFinite(msg.graceEndsAt) && msg.graceEndsAt > Date.now()) {
    const seat = (snap && Array.isArray(snap.seats) ? snap.seats : []).find((s) => s && s.id === msg.seatId);
    setGraceCountdown(msg.graceEndsAt, msg.seatId, seat ? seat.name : null, 'opponent');
    showOpponentReconnectBanner();
  }
}
// The snapshot is authoritative for who is away: a disconnected
// human seat with an active grace window gets the reconnecting
// banner; a reconnected seat (or no grace window) clears it.
function updateOpponentBannerFromSnapshot(msg) {
  const ge = msg.room && msg.room.graceEndsAt;
  const mySeatId = (msg.you && msg.you.seatId) || (readSavedRoom() || {}).seatId || null;
  const away = (msg.seats || []).find((s) => s && !s.isBot && s.id !== mySeatId && s.connected === false);
  if (away && Number.isFinite(ge) && ge > Date.now()) {
    setGraceCountdown(ge, away.id, away.name, 'opponent');
    showOpponentReconnectBanner();
  } else if (graceState.kind === 'opponent') {
    clearGraceCountdown();
  }
}
function resumeClearTimers() {
  if (resumeState.timer) { clearTimeout(resumeState.timer); resumeState.timer = null; }
  if (resumeState.waitTimer) { clearTimeout(resumeState.waitTimer); resumeState.waitTimer = null; }
}
function showResumeOverlay(attempt) {
  const el = $('resume-overlay');
  if (el) el.classList.remove('hidden');
  const t = $('resume-overlay-text');
  if (t) t.textContent = 'আপনার ম্যাচে ফিরে যুক্ত হচ্ছি…';
  const a = $('resume-overlay-attempt');
  if (a) a.textContent = 'চেষ্টা ' + attempt + ' / ' + RESUME.maxAttempts;
  // v2 (P2): count the seat's grace window down on the overlay — the
  // last snapshot before the drop recorded it. No known window (or an
  // expired one) leaves the plain text above.
  if (Number.isFinite(lastGraceEndsAt) && lastGraceEndsAt > Date.now()) {
    setGraceCountdown(lastGraceEndsAt, (readSavedRoom() || {}).seatId, null, 'self');
  }
}
function hideResumeOverlay() { const el = $('resume-overlay'); if (el) el.classList.add('hidden'); }
function showResumeBanner() { const el = $('reconnect-banner'); if (el) el.classList.remove('hidden'); }
function hideResumeBanner() { const el = $('reconnect-banner'); if (el) el.classList.add('hidden'); }
function resumeDone() {
  resumeClearTimers();
  resumeState.active = false;
  resumeState.attempts = 0;
  hideResumeOverlay();
  hideResumeBanner();
  // The seat is back: MY grace countdown is over. An opponent's
  // countdown is untouched — the fresh snapshot decides it below.
  if (graceState.kind === 'self') clearGraceCountdown();
}
function startResumeFlow() {
  const saved = readSavedRoom();
  if (!saved) return false;
  if (resumeState.active) return true;
  resumeState.active = true;
  resumeState.attempts = 0;
  resumeState.outcomeCode = saved.code;
  resumeState.snapSeqAtStart = snapSeq;
  showResumeBanner();
  showResumeOverlay(1); // full-screen from the first moment, not after the first backoff
  resumeScheduleAttempt(0);
  return true;
}
function resumeScheduleAttempt(idx) {
  if (!resumeState.active) return;
  resumeState.timer = setTimeout(resumeAttempt, RESUME.delaysMs[idx] ?? 1500);
}
function resumeAttempt() {
  if (!resumeState.active) return;
  // v5.26.5 FIX 3.4 (B1): belt-and-braces with the onclose guard — a
  // flow that started before an unload must not send its join from
  // the dying page; the new page runs its own resume. Clean up so a
  // page that survives a cancelled navigation is not left mid-flow.
  if (pageUnloading) { resumeClearTimers(); resumeState.active = false; resumeState.attempts = 0; return; }
  const saved = readSavedRoom();
  if (!saved) { resumeGiveUp('gone'); return; }
  resumeState.attempts++;
  showResumeOverlay(resumeState.attempts);
  routeCode = saved.code; // the socket must land on this room's object
  connect(tryRestore);
  // No snapshot inside the window = this attempt failed. Next attempt
  // after backoff, or give up once the bound is reached.
  resumeState.waitTimer = setTimeout(() => {
    if (!resumeState.active) return;
    if (snapSeq > resumeState.snapSeqAtStart) { resumeDone(); return; }
    if (resumeState.attempts >= RESUME.maxAttempts) resumeGiveUp('unreachable');
    else resumeScheduleAttempt(resumeState.attempts);
  }, RESUME.snapshotWaitMs);
}
function resumeGiveUp(reason) {
  resumeClearTimers();
  resumeState.active = false;
  resumeState.attempts = 0;
  hideResumeOverlay();
  hideResumeBanner();
  showResumeOutcome(reason === 'gone' ? 'gone' : 'unreachable', {});
}
function resumeCancelToHome() {
  // User chose Home mid-reconnect: stop trying, but KEEP the saved
  // room — the match may still be inside its grace window, so the
  // next boot resumes it instead of silently abandoning the seat.
  resumeClearTimers();
  resumeState.active = false;
  resumeState.attempts = 0;
  hideResumeOverlay();
  hideResumeBanner();
  clearGraceCountdown(); // home shows no reconnecting UI of either kind
  showView('home');
}
// v5.26.5 FIX 3.4 (C3): starting a FRESH game abandons any
// unresolved resume — a new game's messages must never ride the dead
// room's socket. connect() reuses the socket when wsRoute ===
// routeCode, so a bot create sent while routeCode still names a dead
// room lands on that dead DO and the player stalls ~30 s behind 3
// doomed attempts. Cancelling the flow + resetting routeCode makes
// connect() open a fresh socket for the new game. The save is
// deliberately KEPT: a live seat stays resumable on next boot
// (grace), a dead one is cleared by the next boot's room_gone — so
// this never deletes a match the player could still return to.
function cancelResumeForNewGame() {
  resumeClearTimers();
  resumeState.active = false;
  resumeState.attempts = 0;
  hideResumeOverlay();
  hideResumeBanner();
  clearGraceCountdown();
  routeCode = null;
}
// Explicit outcome screens: the player is never dumped at a blank
// home with no explanation. kinds: 'result' (tombstone), 'gone'
// (room finished/closed), 'opponent-left', 'seat-given-up',
// 'unreachable' (retries exhausted — saved room kept, Retry offered).
// v5.26.3 resume v2 (P4): derive the result from the server
// tombstone. The server NEVER sends won / payout / reason — it sends
// winnerSeatId, winner2SeatId, finishOrder, draw, scores, seats, bet,
// mode, liveKind, endedAt, expiresAt. `won` is decided HERE: the
// winner is YOU iff the winner seat is the seatId the saved room
// recorded (falling back to the live snapshot's you.seatId). The
// payout follows the same pot rule the live rails use (settleQuick /
// settleFriendStake): pot = bet x seats; two winners split 60/40
// (rank 1 takes pot - floor(pot*0.4), rank 2 takes floor(pot*0.4));
// a 2v2 winning team takes the whole pot, split evenly across the
// team (remainder to the finishing seat) when the live snapshot
// still knows the teams — otherwise only the pot is shown, never a
// guessed per-player share. A Division draw renders explicit draw
// text. When neither the save nor a snapshot knows my seat, won
// stays false and the screen names the winner without claiming a
// loss — a missing seatId must never invent a result.
function resumeResultInfo(info) {
  const saved = readSavedRoom() || {};
  const mySeatId = saved.seatId || (snap && snap.you && snap.you.seatId) || null;
  const draw = !!info.draw;
  // A 2v2 win is a TEAM win: the winner's teammate counts as a
  // winner too (same rule the live end screen celebrates by, from
  // the snapshot's team tags — the tombstone itself carries no team).
  const snapSeat = (id) => (snap && Array.isArray(snap.seats) ? snap.seats.find((s) => s.id === id) : null);
  const mySnapSeat = mySeatId ? snapSeat(mySeatId) : null;
  const winnerSnapSeat = info.winnerSeatId ? snapSeat(info.winnerSeatId) : null;
  const teamWon = !!(mySnapSeat && winnerSnapSeat && mySnapSeat.team && winnerSnapSeat.team && mySnapSeat.team === winnerSnapSeat.team);
  const winner2 = info.winner2SeatId && Array.isArray(info.seats)
    ? info.seats.find((s) => s.seatId === info.winner2SeatId) || null : null;
  const order = Array.isArray(info.finishOrder) && info.finishOrder.length
    ? info.finishOrder : (info.winnerSeatId ? [info.winnerSeatId] : []);
  const myRank = mySeatId ? order.indexOf(mySeatId) : -1;
  // `won` covers every way the live rails credit a win: the finishing
  // seat, a 2v2 teammate, and — in non-2v2 games — a 2nd-place
  // finisher, who shares the pot 60/40 (settleQuick/settleFriendStake
  // both pay finishOrder[1] when a second finisher exists).
  const won = !draw && !!info.winnerSeatId && ((!!mySeatId && info.winnerSeatId === mySeatId) || teamWon || (info.mode !== '2v2' && myRank >= 0));
  const bet = Number(info.bet) || 0;
  const seatCount = Array.isArray(info.seats) ? info.seats.length : 0;
  const pot = bet > 0 && seatCount > 0 ? bet * seatCount : 0;
  let payout = 0; // MY share of the pot; 0 when I won no share
  if (pot > 0 && !draw && won) {
    if (info.mode === '2v2') {
      // The winning team takes the whole pot. The live rail splits
      // it evenly across the team (remainder to the finishing seat)
      // — mirrored here when the snapshot still knows the teams;
      // without team info only the pot itself is shown, never a
      // guessed per-player share.
      if (winnerSnapSeat && mySnapSeat && winnerSnapSeat.team && mySnapSeat.team === winnerSnapSeat.team) {
        const teamSize = snap.seats.filter((s) => s.team === winnerSnapSeat.team).length || 1;
        const base = Math.floor(pot / teamSize);
        payout = base + (mySeatId === info.winnerSeatId ? pot - base * teamSize : 0);
      }
    } else if (myRank >= 0) {
      payout = order.length > 1
        ? (myRank === 0 ? pot - Math.floor(pot * 0.4) : Math.floor(pot * 0.4))
        : pot;
    }
  }
  return { mySeatId, draw, won, winner2, myRank, bet, pot, payout };
}
// v5.26.6 FIX 3.4 (b1): rebuild the end-scorecard modal from a tombstone
// for a rejoining Division WINNER — and, since FIX B, a rejoining FREE
// bot-match winner too (same shape, liveKind/quick from the tombstone).
// The room is destroyed, so no live 'state' will ever arrive — the
// tombstone is the whole record. Builds the same synthetic roundEnd
// snapshot renderEnd() paints on the no-reload path (title, table,
// podium, scorecard, XP), stores it as snap so Play Again / Exit / the
// level refresh work, ends the resume flow, and opens the body-level
// #end-modal WITHOUT switching to the game view: the table behind the
// modal is unrendered on this path, and the game view must never
// appear (0 game-view polls). The saved room is deliberately KEPT — as on the no-reload end screen, it is cleared
// only when the player leaves (Exit / Play Again), so a second reload
// from the modal re-opens it. Old (pre-5.26.6) tombstones carry no
// lastRound/stats — the modal still opens with correct totals and an
// empty scorecard section, never a crash. The win-emote picker stays
// visible as on the no-reload screen; its send goes nowhere (dead room)
// and any error text self-clears on exit (showView clears errors).
function showEndFromTombstone(info) {
  info = info || {};
  // Derived BEFORE anything clears the save — the derivation needs the
  // saved seatId (same rule as showResumeOutcome above).
  const res = resumeResultInfo(info);
  const saved = readSavedRoom() || {};
  const mySeatId = res.mySeatId || saved.seatId || null;
  clearGraceCountdown();
  resumeClearTimers();
  resumeState.active = false;
  resumeState.attempts = 0;
  hideResumeOverlay();
  hideResumeBanner();
  hideResumeOutcome();
  const lr = (info.lastRound && typeof info.lastRound === 'object') ? info.lastRound : {};
  const finishOrder = Array.isArray(info.finishOrder) && info.finishOrder.length
    ? info.finishOrder.slice()
    : (Array.isArray(lr.finishOrder) && lr.finishOrder.length ? lr.finishOrder.slice() : (info.winnerSeatId ? [info.winnerSeatId] : []));
  const seats = (Array.isArray(info.seats) ? info.seats : []).map((s, i) => ({
    id: s.seatId, name: s.name || 'Player', isBot: !!s.isBot,
    score: s.score ?? (info.scores ? info.scores[s.seatId] : 0) ?? 0,
    isYou: s.seatId === mySeatId,
    team: null, photo: null, avatar: i % 4, equipped: {},
    playerId: null, level: null, cardCount: 0, connected: false,
    rank: finishOrder.indexOf(s.seatId) + 1 || null,
    isCurrent: false,
  }));
  // Shape mirrors snapshotFor's roundEnd state (room.js) closely
  // enough for renderEnd + its painters; game is null (no live table
  // exists) and hostSeatId is unknown — btn-again stays hidden, while
  // btn-quick-again (Division "play again") works off snap.room.
  // liveKind/quick ride the tombstone's real values (v5.26.6 FIX B):
  // a free bot winner gets the Quick copy, not the Division copy.
  // you.token is carried so a later saveSession() rewrites an
  // equivalent save instead of destroying it (saveSession is only
  // called from onSnapshot, which never runs on this path).
  const synth = {
    type: 'state',
    room: {
      code: info.code || saved.code || '', mode: info.mode || 'classic',
      status: 'roundEnd', hostSeatId: null, roundNo: info.roundNo || 1,
      quick: !!info.quick, bet: info.bet || 0, liveKind: info.liveKind || null,
      tournament: null, rules: null,
    },
    you: { seatId: mySeatId, token: saved.token || null },
    seats,
    chat: [], events: [],
    stats: info.stats || {},
    roundStats: info.roundStats || {},
    game: null,
    winEmote: null,
    lastRound: {
      winnerSeatId: info.winnerSeatId || null,
      winner2SeatId: info.winner2SeatId || lr.winner2SeatId || null,
      finishOrder,
      draw: !!info.draw,
      teamPoints: lr.teamPoints || 0,
      teamPoints2: lr.teamPoints2 || 0,
      breakdown: lr.breakdown || {},
    },
    matchWinnerSeatId: info.winnerSeatId || null,
    spectators: [],
    rematch: null,
  };
  snap = synth;
  renderEnd(synth);
  // v5.26.6 FIX B: renderEnd shows btn-quick-again for any quick
  // room, but its handler can only start a match from quick.tier —
  // unknown after a reload, so the button would hide the modal and
  // do nothing. Hide it on the non-Division tombstone path; Exit
  // (Lobby/Home) is the way out, and a new match starts from the
  // lobby as usual. Division keeps it (startLiveSearch works).
  if (synth.room.liveKind !== 'division') {
    const qa = $('btn-quick-again');
    if (qa) qa.classList.add('hidden');
  }
}
function showResumeOutcome(kind, info) {
  info = info || {};
  // Derived BEFORE leaveRoom() below clears the saved room + snap —
  // the derivation needs the saved seatId.
  const res = kind === 'result' ? resumeResultInfo(info) : null;
  clearGraceCountdown(); // the match is over or the seat is gone: no reconnecting UI survives
  // A round-end screen already showing (normal match end) wins over
  // a late tombstone/room signal for the same match.
  const endOpen = $('end-modal') && !$('end-modal').classList.contains('hidden');
  if (endOpen && (kind === 'result' || kind === 'gone')) return;
  resumeClearTimers();
  resumeState.active = false;
  resumeState.attempts = 0;
  hideResumeOverlay();
  hideResumeBanner();
  const code = info.code || (readSavedRoom() || {}).code || resumeState.outcomeCode;
  resumeState.outcomeCode = code || null;
  // Leaving clears the saved room + socket — except 'unreachable',
  // where the seat may still be resumable and Retry needs the save.
  if (kind !== 'unreachable') { try { leaveRoom(true); } catch { /* already out */ } }
  const titles = {
    result: res && res.draw ? '🤝 ড্র হয়েছে!' : '🏆 ম্যাচ শেষ!',
    gone: '🚪 ম্যাচটি আর নেই',
    'opponent-left': '👋 প্রতিপক্ষ চলে গেছে',
    'seat-given-up': '🪑 আপনার আসনটি ছেড়ে দেওয়া হয়েছে',
    unreachable: '📴 আবার যুক্ত হওয়া যায়নি',
  };
  const texts = {
    result: res && res.draw ? '🤝 ম্যাচটি ড্র হয়েছে!'
      : res && res.winner2 && info.winnerName ? `🏆 ${info.winnerName} ১ম · ${res.winner2.name} ২য় — দুজনেই জয়ী!`
      : res && res.won ? 'আপনি ম্যাচটি জিতেছেন! 🎉'
      // v5.26.4 FIX 3.4: name the Division forfeit loss as a loss.
      // Gated on forfeitSeatId === my seat (tombstoneFor), so a
      // natural Division loss is never mislabelled a forfeit. The
      // 'হেরেছেন' wording is also what the 3.4 re-test looks for.
      : res && !res.won && info.liveKind === 'division' && info.forfeitSeatId && info.forfeitSeatId === res.mySeatId && info.winnerName ? `🏆 ${info.winnerName} ম্যাচটি জিতেছেন — আপনি সংযোগ ছিন্ন হওয়ায় ম্যাচটি হেরেছেন। Division-এ disconnect মানেই হার।`
      : info.winnerName ? `🏆 ${info.winnerName} ম্যাচটি জিতেছেন।` : 'ম্যাচটি শেষ হয়েছে।',
    gone: 'রুমটি শেষ হয়ে গেছে বা বন্ধ করে দেওয়া হয়েছে।',
    'opponent-left': "Your opponent didn't show up — match cancelled. No coins were taken.",
    'seat-given-up': info.reason || 'আপনার আসনটি অন্য কাউকে দেওয়া হয়েছে বা সময় শেষ হয়ে গেছে।',
    unreachable: '৩ বার চেষ্টা করেও আপনার ম্যাচে ফিরে যুক্ত হওয়া যায়নি — নেটওয়ার্ক বা ম্যাচটি শেষ হয়ে থাকতে পারে।',
  };
  const subs = {
    result: (() => {
      if (!res) return '';
      // Division draw: explicit draw text (same copy as the live end
      // screen) — no payout line, the draw is the news.
      if (res.draw) return '⏱ সময় শেষ — দুজনের হাতের মান সমান, তাই ড্র। পয়েন্ট/রেটিং আপডেট হয়েছে।';
      const parts = [];
      if (res.payout > 0) parts.push(`পেআউট: +${fmtCoins(res.payout)} 🪙`);
      else if (res.pot > 0 && res.won && info.mode === '2v2') parts.push(`পট: +${fmtCoins(res.pot)} 🪙 — জয়ী টিম পুরো পট পাবে`);
      else if (res.pot > 0 && !res.won && info.winnerName) parts.push(`${info.winnerName} পট নিয়েছে — পট ছিল ${fmtCoins(res.pot)} 🪙`);
      if (Array.isArray(info.seats) && info.seats.length) {
        parts.push('স্কোর: ' + info.seats.map((s) => `${s.name} ${s.score ?? 0}`).join(' · '));
      }
      return parts.join(' — ');
    })(),
    gone: code ? `রুম কোড: ${code}` : '',
    'opponent-left': code ? `রুম কোড: ${code} — চাইলে দর্শক হিসেবে দেখতে পারেন।` : '',
    'seat-given-up': 'ম্যাচটি চলতে পারে — চাইলে দর্শক হিসেবে দেখতে পারেন।',
    unreachable: 'আপনার আসনটি এখনো সংরক্ষিত থাকতে পারে — আবার চেষ্টা করুন।',
  };
  const titleEl = $('resume-outcome-title'); if (titleEl) titleEl.textContent = titles[kind] || 'ম্যাচ শেষ';
  const textEl = $('resume-outcome-text'); if (textEl) textEl.textContent = texts[kind] || '';
  const subEl = $('resume-outcome-sub'); if (subEl) subEl.textContent = subs[kind] || '';
  // Watch (spectator join) only makes sense while the room may still
  // be live: opponent left / seat given up. Result + gone rooms are
  // finished; unreachable offers Retry instead.
  const watchBtn = $('btn-outcome-watch');
  if (watchBtn) watchBtn.classList.toggle('hidden', !(code && (kind === 'opponent-left' || kind === 'seat-given-up')));
  const retryBtn = $('btn-outcome-retry');
  if (retryBtn) retryBtn.classList.toggle('hidden', kind !== 'unreachable');
  const box = $('resume-outcome'); if (box) box.classList.remove('hidden');
}
function hideResumeOutcome() { const box = $('resume-outcome'); if (box) box.classList.add('hidden'); }
const _btnResumeOverlayHome = $('btn-resume-overlay-home');
if (_btnResumeOverlayHome) _btnResumeOverlayHome.onclick = resumeCancelToHome;
const _btnOutcomeWatch = $('btn-outcome-watch');
if (_btnOutcomeWatch) _btnOutcomeWatch.onclick = () => {
  const code = resumeState.outcomeCode;
  hideResumeOutcome();
  if (code) joinRoomWith(code, true); // spectator: watch the match
};
const _btnOutcomeRetry = $('btn-outcome-retry');
if (_btnOutcomeRetry) _btnOutcomeRetry.onclick = () => { hideResumeOutcome(); startResumeFlow(); };
const _btnOutcomeHome = $('btn-outcome-home');
if (_btnOutcomeHome) _btnOutcomeHome.onclick = hideResumeOutcome;
window.__unoResume = {
  RESUME, readSavedRoom, saveSession, tryRestore, bootAuthCheck,
  startResumeFlow, resumeDone, resumeGiveUp, resumeCancelToHome,
  cancelResumeForNewGame,
  showResumeOutcome, hideResumeOutcome, showEndFromTombstone, showResumeOverlay, hideResumeOverlay,
  showResumeBanner, hideResumeBanner, resumeResultInfo, onReconnectingNotice,
  showOpponentReconnectBanner, hideOpponentReconnectBanner,
  setGraceCountdown, clearGraceCountdown, graceCountdownText,
  getState: () => ({ active: resumeState.active, attempts: resumeState.attempts, outcomeCode: resumeState.outcomeCode, snapSeq, snapSeqAtStart: resumeState.snapSeqAtStart, graceEndsAt: graceState.endsAt, graceKind: graceState.kind, graceSeatId: graceState.seatId, lastGraceEndsAt, pageUnloading }),
};

// ------------------------------------------------------------ pollers (v5.26.3 MEMORY)
// Always-on setInterval pollers were the background half of the crash:
// ~8 of them kept firing network + DOM work while the tab was hidden
// or while a match was running. v5.26.9 fix #5 slowed them all (agent
// 46 measured 42 API calls/min idle-lobby, ~12 s of server round-trip
// occupancy/min): invite 10s (3s while waiting), DM pop 10s, DM badge
// 60s, notifications badge-only 5 min (full list on demand), presence
// 60s (floor — friends see me online only while my last beat is < 90 s
// old), clan/gchat/DM-thread 10s while their modal is open.
// registerPoller() runs the callback ONLY when the poller is allowed:
//   'pause-hidden'        — skip while document.hidden
//   'pause-hidden-ingame' — skip while hidden OR while a match is on screen
//   'always'              — never skipped (reserved; nothing uses it yet —
//                           the wake-lock check stays a raw interval)
// Pausing is real, not a guard: visibilitychange clears the timers of
// every pausable poller and re-arms them on return, so nothing — no
// fetch, no timer wake, no DOM churn — happens in the background.
// resumeAll() re-arms the interval; pollers flagged resumeNow also
// fire once immediately (presence: friends must see me online again
// at once). The tick itself re-checks allowed() as a belt-and-braces
// guard for a timer created just before the tab hid.
// Modal pollers (clan/gchat/DM thread) are registered the same way and
// stopped with Pollers.stop(entry) at their existing close sites —
// never clearInterval(entry): the entry is not a timer id.
const Pollers = {
  list: [],
  isInGame() {
    try { const v = $('view-game'); return !!(v && !v.classList.contains('hidden')); }
    catch { return false; }
  },
  allowed(e) {
    if (typeof document !== 'undefined' && document.hidden && e.mode !== 'always') return false;
    if (e.mode === 'pause-hidden-ingame' && Pollers.isInGame()) return false;
    return true;
  },
  register(name, fn, ms, mode, resumeNow) {
    const e = { name, fn, ms, mode: mode || 'pause-hidden', resumeNow: !!resumeNow, timer: null };
    e.start = () => {
      if (e.timer) return;
      e.timer = setInterval(() => { if (Pollers.allowed(e)) { try { e.fn(); } catch { /* a poller must never throw into the timer */ } } }, e.ms);
    };
    e.stop = () => { if (e.timer) { clearInterval(e.timer); e.timer = null; } };
    Pollers.list.push(e);
    e.start();
    return e;
  },
  stop(e) {
    if (!e) return;
    e.stop();
    const i = Pollers.list.indexOf(e);
    if (i >= 0) Pollers.list.splice(i, 1);
  },
  pauseAll() { Pollers.list.forEach((e) => { if (e.mode !== 'always') e.stop(); }); },
  resumeAll() {
    Pollers.list.forEach((e) => {
      if (e.mode === 'always' || e.timer) return;
      e.start();
      if (e.resumeNow && Pollers.allowed(e)) { try { e.fn(); } catch { /* best-effort */ } }
    });
  },
};

// ------------------------------------------------------------ Tick (v5.26.9 lag fix #2 — timer coalescing)
// BEFORE: ~10 independent setIntervals each wrote the DOM from its
// own task — 120 ms turn bar, 100 ms UNO countdown, 500 ms match
// clock, 180 ms voice meter, 250 ms ×3 (matchmaking elapsed, invite
// wait, invite takeover), 1 s grace countdown, 50 ms pot-pop
// count-up, replay stepping. Every tick was a style/text mutation
// (its own style recalc) and re-dirtied the DOM between snapshots,
// so the next snapshot's captureRects pass forced a layout (agent 45
// §3). AFTER: ONE rAF loop, alive only while a job is registered.
// Every due job paints in the same frame, just before paint, so the
// browser pays one style recalc per frame instead of one per tick.
// Two pinned exceptions (test/crash-memory.js requires the exact
// literals): the UNO 100 ms and match-clock 500 ms drivers stay
// setInterval — but their callbacks now only COMPUTE; every DOM
// write rides Tick.requestWrite into the same rAF batch. A paint
// must never throw into the loop: a failing job is dropped, the
// loop continues.
// Write-only-on-change: paints use setText() below (compare before
// writing) and memoise any continuously-changing value, so a tick
// whose displayed value is unchanged writes nothing at all.
// Pausing: rAF does not fire while the tab is hidden, and
// Tick.pause()/resume() (visibilitychange handler) freeze the loop
// explicitly. Jobs compute from deadlines (Date.now() vs endsAt),
// so pausing loses nothing — resume() repaints every job at once
// from its deadline and the display jumps to the exact current
// value. Pending one-shot writes are DROPPED on pause (they are
// all deadline-derived; the resume repaint replaces them).
// Fallback: environments without requestAnimationFrame (jsdom
// without pretendToBeVisual, old browsers) run the same loop on a
// 16 ms setTimeout — the jobs cannot tell the difference.
function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }
function nextFrame(fn) {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') return window.requestAnimationFrame(fn);
  return setTimeout(fn, 16);
}
function cancelFrame(id, wasRaf) {
  if (!id) return;
  if (wasRaf && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id);
  else clearTimeout(id);
}
const Tick = {
  jobs: new Map(), // name -> { ms, fn, next }
  pendingWrites: [], // one-shot DOM writes waiting for the next frame
  frameId: 0,
  frameIsRaf: false,
  paused: typeof document !== 'undefined' && !!document.hidden,
  has(name) { return this.jobs.has(name); },
  register(name, ms, fn) {
    // Replacing a job (e.g. startTimerBar per snapshot) resets its
    // cadence anchor — same as the old clearInterval + setInterval.
    this.jobs.set(name, { ms, fn, next: Date.now() + ms });
    this.ensure();
  },
  unregister(name) { this.jobs.delete(name); if (!this.jobs.size && !this.pendingWrites.length) this.cancel(); },
  requestWrite(fn) {
    if (this.paused) return; // dropped: the resume repaint recomputes it
    this.pendingWrites.push(fn);
    this.ensure();
  },
  ensure() {
    if (this.frameId || this.paused || (!this.jobs.size && !this.pendingWrites.length)) return;
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      this.frameIsRaf = true;
      this.frameId = window.requestAnimationFrame((t) => Tick.frame(t));
    } else {
      this.frameIsRaf = false;
      this.frameId = setTimeout(() => Tick.frame(0), 16);
    }
  },
  cancel() { if (this.frameId) { cancelFrame(this.frameId, this.frameIsRaf); this.frameId = 0; } },
  frame() {
    this.frameId = 0;
    if (this.paused) return;
    const now = Date.now();
    // Run every due job first (they compute + enqueue writes), then
    // flush all writes in one batch — one style recalc per frame.
    for (const [name, job] of this.jobs) {
      if (now >= job.next) {
        job.next = now + job.ms;
        try { job.fn(now); } catch { this.jobs.delete(name); /* a paint must never kill the loop */ }
      }
    }
    const writes = this.pendingWrites;
    this.pendingWrites = [];
    for (const w of writes) { try { w(); } catch { /* a write must never kill the loop */ } }
    this.ensure();
  },
  pause() {
    this.paused = true;
    this.pendingWrites = [];
    this.cancel();
  },
  resume() {
    if (!this.paused) return;
    this.paused = false;
    // Repaint every job at once from its deadline — the display is
    // exact the moment the tab returns, with no stale intermediate.
    const now = Date.now();
    for (const [name, job] of this.jobs) {
      job.next = now + job.ms;
      try { job.fn(now); } catch { this.jobs.delete(name); }
    }
    const writes = this.pendingWrites;
    this.pendingWrites = [];
    for (const w of writes) { try { w(); } catch { /* best-effort */ } }
    this.ensure();
  },
};

// ------------------------------------------------------------ crash telemetry (v5.26.3 MEMORY)
// window.onerror + session-liveness breadcrumb (see crash-telemetry.js):
// a previous session that never reached pagehide is the low-memory
// killer's signature, and this is what makes the NEXT crash verifiable.
// Installed at boot; breadcrumbs ride showView()/onSnapshot().
if (window.CrashTelemetry) window.CrashTelemetry.install();

// F10 auto-degrade memory guard (v5.26.9): heap + long-task watch
// that sheds decoration in stages when the phone is struggling.
// Silent by design — no toast, no popup (owner rule). State lives
// on window.__unoDegraded / window.__unoDegradeStage (see
// degrade-guard.js); the compositor agent reads the same hook.
if (window.UnoDegrade) window.UnoDegrade.install();

// ------------------------------------------------------------ home setup
function ruleTogglesHtml() {
  return `
    <label><input type="checkbox" data-rule="stacking" checked> Stacking +2/+4</label>
    <label><input type="checkbox" data-rule="allWild"> All Wild</label>
    <label><input type="checkbox" data-rule="hardcore"> 💀 Hardcore (no hints · fast turns)</label>
    <label><input type="checkbox" data-rule="twoDecks"> 🎴 Two Decks (6+ players)</label>`;
}
function readRules(containerId) {
  const rules = {};
  document.querySelectorAll('#' + containerId + ' input[data-rule]').forEach(i => { rules[i.dataset.rule] = i.checked; });
  return rules;
}
$('bot-toggles').innerHTML = ruleTogglesHtml();
$('room-toggles').innerHTML = ruleTogglesHtml();

// ------------------------------------------------------------ friend / bot stake pickers (stake-spec-1)
// Friend rooms and bot games take an optional coin stake from the
// admin tier list (0 = ফ্রি, the default). A stake bot game is a
// single-round quick room riding the standard quick wallet rail; a
// stake friend room settles per round via the stakeGame rail below.
let friendStake = 0;
let botStake = 0;
function stakeChipsHtml(selected) {
  return `<button data-stake="0" class="${selected === 0 ? 'selected' : ''}">ফ্রি</button>` +
    STAKE_TIERS.map((v) => `<button data-stake="${v}" class="${selected === v ? 'selected' : ''}" ${wallet.balance < v ? 'disabled' : ''}>🪙 ${fmtCoins(v)}</button>`).join('');
}
// STAKE SCOPE (owner correction, 2026-11-24 ~21:57): the 60/40
// finish-order split exists ONLY in rounds that start with 5+
// seats. Below 5 the first finisher takes the whole pot; 2v2 pays
// the winning team 100%. Every stake caption routes through here so
// the copy can never promise a split the payout won't make.
function potSplitText(seatCount, mode) {
  if (mode === '2v2') return 'জয়ী টিম পুরো পট পাবে';
  return seatCount >= 5 ? 'পট ভাগ: ১ম ৬০% · ২য় ৪০%' : 'জয়ী পুরো পট পাবে';
}
function paintStakeNotes() {
  const fn = $('friend-stake-note');
  if (fn) fn.textContent = friendStake > 0
    ? `প্রতি রাউন্ডে সবাই ${fmtCoins(friendStake)} স্টেক দেবে — পট ${fmtCoins(friendStake * seatsPick)} · ${potSplitText(seatsPick, friendMode)}`
    : 'ফ্রি খেলা — কোনো স্টেক নেই, শুধু পয়েন্টের লড়াই।';
  const bn = $('bot-stake-note');
  if (bn) bn.textContent = botStake > 0
    ? `এক রাউন্ডের স্টেক ম্যাচ — পট ${fmtCoins(botStake * (botsPick + 1))} · ${potSplitText(botsPick + 1)}`
    : 'ফ্রি খেলা — first to 500 পয়েন্ট।';
}
function renderStakeChips() {
  const f = $('friend-stakes');
  if (f) {
    f.innerHTML = stakeChipsHtml(friendStake);
    f.querySelectorAll('[data-stake]').forEach((b) => {
      b.onclick = () => { friendStake = Number(b.dataset.stake) || 0; renderStakeChips(); sfx('click'); };
    });
  }
  const bb = $('bot-stakes');
  if (bb) {
    bb.innerHTML = stakeChipsHtml(botStake);
    bb.querySelectorAll('[data-stake]').forEach((b) => {
      b.onclick = () => { botStake = Number(b.dataset.stake) || 0; renderStakeChips(); sfx('click'); };
    });
  }
  paintStakeNotes();
}

$('btn-bots').onclick = () => {
  cancelResumeForNewGame(); // v5.26.5 FIX 3.4 (C3): a fresh game never rides a dead room's socket
  if (botStake > 0) {
    // Stake bot game: a one-round quick room. Seed the quick wallet
    // rail (deductLiveStake adopts the room code on first sight —
    // bot rooms have no liveKind) so the pot settles like any quick
    // match: 1st 60% / 2nd 40%.
    quick = { tier: { name: 'বট স্টেক ম্যাচ' }, bet: botStake, hardcore: false, roomCode: null, settledKey: null, payout: 0, botStake: true };
    connect(() => send({
      type: 'create_bot_game', name: myName(), avatar: profile.avatar, session: sessionToken,
      botCount: botsPick, difficulty: botDifficulty, quick: true, bet: botStake,
      rules: Object.assign(readRules('bot-toggles'), { challenge: false, timerSec: botsTimer }),
    }));
    return;
  }
  connect(() => send({
    type: 'create_bot_game', name: myName(), avatar: profile.avatar, session: sessionToken,
    botCount: botsPick, difficulty: botDifficulty,
    rules: Object.assign(readRules('bot-toggles'), { challenge: false, timerSec: botsTimer }),
  }));
};
$('btn-wild-find').onclick = () => startWildMatch(selectedCount);
$('btn-create').onclick = () => { cancelResumeForNewGame(); connect(() => send({
  type: 'create_room', name: myName(), avatar: profile.avatar, session: sessionToken, mode: friendMode, maxSeats: seatsPick, bet: friendStake,
  rules: Object.assign(readRules('room-toggles'), { challenge: false, timerSec: roomTimer }),
})); };
function joinRoomWith(code, watch) {
  cancelResumeForNewGame(); // v5.26.5 FIX 3.4 (C3): an explicit join supersedes a pending resume
  code = String(code || '').trim().toUpperCase(); // Fix 3: codes match case-insensitively
  routeCode = code; // the socket must land on that room's Durable Object
  connect(() => send({ type: 'join_room', code, name: myName(), avatar: profile.avatar, session: sessionToken, watch: !!watch }));
}
function joinCodeFromInput() {
  const code = $('in-code').value.trim().toUpperCase();
  if (code.length !== 6) { showError('Enter the 6-letter room code'); return null; }
  return code;
}
$('btn-join').onclick = () => { const code = joinCodeFromInput(); if (code) joinRoomWith(code, false); };
$('btn-watch').onclick = () => { const code = joinCodeFromInput(); if (code) joinRoomWith(code, true); };

// ------------------------------------------------------------ snapshot routing
// Photo merge for the snapshot diet: during 'playing' the server sends
// each seat's photo only in the first state a socket receives; later
// states carry photo:null and the cached photo is merged back by seat
// id, so avatars never flicker or vanish mid-game.
const photoCache = new Map();
let photoRoomCode = null;
function mergePhotos(msg) {
  if (photoRoomCode !== msg.room.code) { photoCache.clear(); photoRoomCode = msg.room.code; }
  for (const s of msg.seats) {
    if (s.photo) photoCache.set(s.id, s.photo);
    else if (photoCache.has(s.id)) s.photo = photoCache.get(s.id);
  }
}

// ---- F8 snapshot batching (v5.26.9, lag fix) — BEGIN
// One snapshot drives a full render pass (ring + turn bar +
// discard + hand + timers + applyFx), and busy moments deliver
// several `state` messages inside a single frame — each one used to
// run the whole pass. Queue them instead: keep only the LATEST
// state, run onSnapshot once per animation frame. The latest state
// is always processed in full, so nothing is ever dropped — bursts
// collapse to one coherent DOM pass instead of N.
//   - roundEnd is a boundary, never a coalesced frame: a pending
//     roundEnd (or a fresh one) flushes synchronously, so the
//     slow-mo / result path and the Division winner guard never
//     wait on rAF and never sit behind a newer state.
//   - hidden tab: rAF never fires while hidden, so a hidden tab
//     processes synchronously instead of queueing behind an rAF
//     that may never come.
//   - no rAF (jsdom/tests): synchronous, exactly as before.
// `snap` is still set to the latest message at receipt time (in
// ws.onmessage), so anything reading `snap` between receipt and
// the rAF flush already sees the newest server state.
let snapPending = null;
let snapRaf = 0;
function isRoundEndSnap(m) { return !!(m && m.room && m.room.status === 'roundEnd'); }
function flushPendingSnapshot() {
  if (snapRaf) { try { cancelAnimationFrame(snapRaf); } catch (e) { /* no rAF */ } snapRaf = 0; }
  const m = snapPending; snapPending = null;
  if (m) onSnapshot(m);
}
function queueSnapshot(msg) {
  if (isRoundEndSnap(msg) || (snapPending && isRoundEndSnap(snapPending))) {
    if (snapPending) flushPendingSnapshot();
    onSnapshot(msg);
    return;
  }
  snapPending = msg;
  if (snapRaf) return; // a frame is already booked; it picks up the latest
  if (typeof document !== 'undefined' && document.hidden) { flushPendingSnapshot(); return; }
  if (typeof requestAnimationFrame !== 'function') { flushPendingSnapshot(); return; }
  snapRaf = requestAnimationFrame(() => {
    snapRaf = 0;
    const m = snapPending; snapPending = null;
    if (m) onSnapshot(m);
  });
}
// ---- F8 snapshot batching — END

function onSnapshot(msg) {
  snapSeq++; // fresh authoritative state (also the resume rebind proof)
  // A state snapshot proves a resume rebind landed at the table —
  // stop the bounded reconnect flow (overlay + banner) at once.
  if (resumeState.active) resumeDone();
  // v2 (P2): remember the room's grace deadline from every snapshot
  // — if this socket drops later, the resume overlay counts this
  // window down (the time left to win the seat back).
  if (msg.room) lastGraceEndsAt = msg.room.graceEndsAt || null;
  // FX-OFF (v5.26.7): fxRects feeds ONLY applyFxInner's card flights
  // (played / drawn / opponent flights) — all skipped by the FX-off
  // lite path, and runIntro does its own rect reads, never fxRects.
  // The v5.26.9 card feedback in the lite path (cfOnPlay /
  // cfOnMyDraw / cfOnOppDraws) does NOT use fxRects either: it reads
  // the handful of rects it needs itself, and only on a detected
  // play/draw event. captureRects is a pure geometry-read pass on
  // the pre-render DOM (agent 52: ~28 ms/snapshot) — skip the capture
  // when FX is off so nobody pays for rects nothing reads. Safe
  // default: without window.FX (fx.js failed to load) the capture
  // runs as before.
  fxRects = (window.FX && window.FX.FX_ENABLED === false) ? null : captureRects(); // DOM still shows the previous snapshot — flight sources
  routeCode = msg.room.code; // reconnects must return to this room's object
  mergePhotos(msg);
  // Level frames (v5.20): attach known levels to seats so avatarHtml
  // can overlay the tier frame; fetch the rest in bulk.
  const unknownSeatLevels = [];
  for (const s of msg.seats || []) {
    if (!s || s.isBot || !s.playerId) continue;
    const lvl = levelForPlayerId(s.playerId);
    if (lvl != null) s.level = lvl; else unknownSeatLevels.push(s.playerId);
  }
  if (unknownSeatLevels.length) ensureLevels(unknownSeatLevels);
  // Shop REMOVED (v5.26.7, owner 2026-11-27): no shop-apply pass on
  // snapshots any more — the per-snapshot full-DOM pass was the #1
  // lag cause (46% of CPU). Server sends equipped: {} and no aux.
  build3OnSnapshot(msg);
  saveSession();
  // A fresh authoritative state supersedes any stale error text (e.g.
  // "Everyone must be ready first" lingering after the last guest
  // readied up — the display must mirror the server's real gate).
  for (const id of ['home-error', 'lobby-error']) { const el = $(id); if (el) el.textContent = ''; }
  deductLiveStake(msg);
  settleQuick(msg);
  deductFriendStake(msg);
  settleFriendStake(msg);
  maybePotPop(msg);
  countMatchEnd(msg);
  const status = msg.room.status;
  showView(status === 'waiting' ? 'lobby' : 'game');
  // v5.26.3 MEMORY — breadcrumb the room even when the view does not
  // change (rematch / same-view snapshot), so a crash mid-match still
  // names the room it died in.
  if (window.CrashTelemetry) window.CrashTelemetry.breadcrumb(prevView, msg.room.code);
  if (status === 'waiting') renderLobby(msg); else renderGame(msg);
  renderWatching(msg);
  renderVoice(msg);
  handleEvents(msg);
  renderChat('lobby', msg.chat);
  renderChat('game', msg.chat);
  updateOpponentBannerFromSnapshot(msg); // v2 (P5): snapshot is the authority on who is away in grace
  applyFx(msg);
  if (window.Sheru) { try { window.Sheru.onSnapshot(msg); } catch {} } // শেরু ভাই: turn diff + pet re-attach (reports/02)
  if (msg.game && msg.game.youMustPickColor && msg.game.phase === 'firstColor') openColorPicker('first');
  if (status !== 'roundEnd') { $('end-modal').classList.add('hidden'); slowmoKey = null; }
  // v5.26.4 FIX 3.4 (client guard): a finished Division match can
  // never resume — a snapshot of its roundEnd state must open the
  // result at once, never the live table. The 1050 ms slow-mo beat
  // is a celebration for players who were THERE at the finish; for
  // a rejoiner it is a full second of a playable-looking dead table
  // (the 3.4 live failure: +5.5 s, live view, no outcome). Any
  // pending slow-mo timer is cancelled so the result is not painted
  // twice. Non-Division roundEnd snapshots keep the slow-mo path
  // untouched.
  if (status === 'roundEnd') {
    if (msg.room.liveKind === 'division') {
      if (slowmoTimer) { clearTimeout(slowmoTimer); slowmoTimer = null; slowmoMsg = null; }
      slowmoKey = msg.room.code + '|' + msg.room.roundNo;
      renderEnd(msg);
    } else renderEndSlowmo(msg);
  }
  // Silent update (v5.26.3): a round ending is a safe moment — a
  // reload queued mid-match fires here (no-op unless one is queued).
  maybeApplyPendingUpdate();
}

// ------------------------------------------------------------ slow-mo finish (Build 4)
// The winning play gets one brief slow-motion beat — the table zooms
// gently on the final card — before the result screen opens. One-shot
// per round; later snapshots of the same roundEnd render instantly.
let slowmoKey = null;
let slowmoTimer = null;
let slowmoMsg = null;
function renderEndSlowmo(msg) {
  const key = msg.room.code + '|' + msg.room.roundNo;
  if (slowmoKey === key) { renderEnd(msg); return; }
  if (slowmoTimer) { slowmoMsg = msg; return; } // already counting down; keep the freshest state
  slowmoKey = key;
  slowmoMsg = msg;
  const scene = $('table-scene');
  if (scene) scene.classList.add('slowmo');
  slowmoTimer = setTimeout(() => {
    slowmoTimer = null;
    if (scene) scene.classList.remove('slowmo');
    // Only open the result screen if the live snapshot is still THIS
    // round's end (a fast rematch/next round must not be interrupted).
    if (slowmoMsg && snap && snap.room.status === 'roundEnd' &&
        snap.room.code + '|' + snap.room.roundNo === key) renderEnd(slowmoMsg);
    slowmoMsg = null;
  }, 1050);
}

const ALL_VIEWS = ['auth', 'home', 'quick', 'bots', 'wild', 'friends', 'about', 'lobby', 'game', 'count', 'division'];
const APP_VERSION = '5.26.13';
// Silent-update state (v5.26.3): declared up HERE, not in the update
// module further down — buildHandshake() (just below) and boot() run
// during initial script evaluation, before a `let` declared lower in
// the file would exist (TDZ). Function declarations hoist; `let`
// does not — so anything the handshake or boot touches must live
// above them.
let swRegistration = null;    // service-worker registration, once known
let swUpdateArmed = false;    // a newer build was found; a fresh SW may take over
let silentUpdatePending = null; // { appVersion, clientBuild } — newer build known, reload queued
let updatePeriodicTicks = 0;  // 5-min notif-badge ticks since the last periodic check
let socketWasDown = false;    // the live socket dropped; its next open re-checks
// Fix 6: build handshake. A stale cached client (the previous service
// worker serves app.js cache-first, and an already-open page keeps its
// JS in memory) running against newer HTML silently lacks new
// features — Build 4's cosmetics grids sat on "Loading…" forever under
// a Build 3 client. When the page's build tag and this script's tag
// disagree, reload — but BOUNDED, WITH BACKOFF, ACROSS PAGE LOADS, not
// the old one-shot sessionStorage guard: a single reload often
// re-served the same stale pair (cached HTML + cached app.js), which
// stranded the owner's phone on v5.26. Each attempt is counted in
// localStorage under the target build (survives the reload), waits a
// growing 1s → 2s → 4s so a background service-worker refresh has a
// chance to land first, and gives up after 3 tries so a genuinely
// broken deploy can never loop the client forever. A match clears
// the counter.
const CLIENT_BUILD = 'sheru-house-1';
(function buildHandshake() {
  try {
    const meta = document.querySelector('meta[name="uno-build"]');
    const pageBuild = meta ? meta.getAttribute('content') : null;
    if (!pageBuild || pageBuild === CLIENT_BUILD) {
      try { localStorage.removeItem('uno-build-retry'); } catch { /* ignore */ }
      return;
    }
    let st = {};
    try { st = JSON.parse(localStorage.getItem('uno-build-retry') || '{}'); } catch { /* corrupt → restart */ }
    if (!st || st.build !== pageBuild) st = { build: pageBuild, tries: 0 };
    if (st.tries >= 3) return; // bounded: never loop forever
    const delay = Math.min(1000 * Math.pow(2, st.tries), 4000);
    st.tries++;
    try { localStorage.setItem('uno-build-retry', JSON.stringify(st)); } catch { /* ignore */ }
    refreshServiceWorker(); // pull the new SW now so the reload fetches fresh files
    setTimeout(() => silentReload(), delay);
  } catch { /* the handshake must never break boot */ }
})();
// Counts every reload this page ATTEMPTS (handshake + silent update):
// location.reload() is a real navigation in production; in jsdom
// suites this counter is how the reload is observed.
function silentReload() {
  try { window.__unoSilentReloads = (window.__unoSilentReloads || 0) + 1; } catch { /* ignore */ }
  try { location.reload(); } catch { /* odd shells */ }
}

let prevView = null;

function showView(name) {
  if (window.FX) {
    if (prevView === 'home' && name === 'setup') window.FX.playTransition('home-setup');
    else if (prevView === 'setup' && name === 'lobby') window.FX.playTransition('setup-lobby');
  }
  prevView = name;
  // শেরু ভাই: pets live only on the game table. Clear on any non-game view
  // (lobby waiting, home, leave/kick) so no pet survives into the next
  // match; renderGame re-syncs on the next game snapshot. roundEnd keeps
  // view 'game', so win/lose pets stay behind the end modal. clearSeats
  // is a cheap no-op when empty (this runs per lobby snapshot).
  if (name !== 'game' && window.Sheru && Sheru.clearSeats) {
    try { Sheru.clearSeats(); } catch (err) { /* never block navigation */ }
  }
  for (const v of ALL_VIEWS) { const el = $('view-' + v); if (el) el.classList.toggle('hidden', v !== name); }
  document.body.dataset.view = name; // presentation: per-view backdrop art
  // v5.26.3 MEMORY — crash breadcrumb: last view + room before a death.
  if (window.CrashTelemetry) window.CrashTelemetry.breadcrumb(name, snap && snap.room ? snap.room.code : null);
  clearErrors(); // Fix 3: navigating anywhere leaves stale status behind
  histOnView(name); // back-button history layer (below) mirrors the move
  // v5.26 SKY-GLASS: refresh the rewards strip labels on home entry.
  if (name === 'home') paintRewardsStrip();
  // Silent update (v5.26.3): a queued reload fires the moment the
  // player is back somewhere safe — a view switch is the cheapest
  // place to notice (no-op unless a newer build is already known).
  maybeApplyPendingUpdate();
  // v5.26.9 fix #5 (home/lobby): entry overlays never leak across
  // views — leaving home suspends the active one (it re-shows on the
  // next home entry); arriving home flushes the queue.
  if (name === 'home') entryOverlayFlush(); else entryOverlaySuspendAll();
}

// Fix 3: lobby status text auto-clears — a failed join used to sit
// under the tiles forever ("Room not found" stuck on the home screen).
let errorClearTimer = null;
function clearErrors() {
  for (const id of ['home-error', 'lobby-error']) { const el = $(id); if (el) el.textContent = ''; }
  if (errorClearTimer) { clearTimeout(errorClearTimer); errorClearTimer = null; }
}
function showError(message) {
  for (const id of ['home-error', 'lobby-error']) { const el = $(id); if (el) el.textContent = message; }
  if (snap) toast(message);
  if (/This seat belongs to another player/.test(message)) {
    // v5.26.3 resume v2 (P6): the seat token is bound to another
    // account — no retry can ever succeed, so a running resume flow
    // ends NOW on the seat-given-up screen instead of burning all 3
    // attempts against a refusal. The save is for a seat this
    // account can never rebind, so it is dropped. With no flow
    // running (a plain join) the refusal is just painted as the
    // error below, with no retry loop behind it.
    // v5.26.5 FIX 3.4: the save is dropped ONLY while a resume flow
    // owns it. A stray refusal on any other socket (plain join,
    // matchmaker) must never silently delete the saved room — the
    // flow-less case used to nuke the save with no outcome shown.
    if (resumeState.active) {
      localStorage.removeItem('uno-adda-room');
      showResumeOutcome('seat-given-up', { reason: 'এই আসনটি অন্য একজন খেলোয়াড়ের — অন্য অ্যাকাউন্ট দিয়ে লগইন করা হয়েছে।' });
      return;
    }
  }
  if (/Room not found/.test(message)) {
    // v5.26.5 FIX 3.4: same gate as above — a dead-room answer only
    // ends the save when the resume flow asked for that room. A
    // plain join-by-code to a wrong code leaves an unrelated save
    // alone (it self-heals on the next boot via room_gone).
    // A resume attempt that lands on a dead room is over, explicitly:
    // bounded flow ends on the 'gone' outcome screen, not a blank home.
    if (resumeState.active) {
      localStorage.removeItem('uno-adda-room');
      resumeGiveUp('gone');
    }
  }
  if (errorClearTimer) clearTimeout(errorClearTimer);
  errorClearTimer = setTimeout(clearErrors, 6000);
}

// ------------------------------------------------------------ back-button history layer
// The SPA switches views by toggling .hidden, which the browser /
// Android history stack cannot see — one hardware back press used to
// leave the site/app from anywhere. This layer mirrors the UI stack
// into history entries:
//   - showView() reports every top-level destination (histOnView);
//     the root ('home'/'auth') gets a sentinel entry via replaceState
//     plus, in plain browsers, a guard entry on top of it.
//   - Tracked overlays (profile + its sub-views, inbox, dialogs, tour,
//     announcement, match-invite, app-update popup, DM pop) push an
//     entry when they open — watched via MutationObserver, so EVERY
//     open path counts — and consume it when their own UI closes them.
//   - popstate reconciles in order: profile sub-view → topmost open
//     overlay → game leave-confirm → root double-back → navigate to
//     the restored destination.
// In the Android wrapper (window.UnoApp bridge) the root exit belongs
// to the native double-back-to-exit, so no guard entry is kept there —
// webView.canGoBack() must be false at the root for it to engage.
// Game-flow overlays (color picker, end screen, VS, matchmaking) are
// deliberately NOT tracked: the snapshot renderer owns them.
// EVERYTHING here is defensive: any failure falls back to plain view
// switching; this layer must never break navigation.
const HIST_OVERLAY_IDS = [
  'profile-modal', 'inbox-modal', 'missions-modal', 'spin-modal',
  'lucky-modal', 'gift-modal', 'tourney-modal', 'clan-modal',
  'gchat-modal', 'dm-modal', 'report-modal', 'challenges-modal',
  'help-modal', 'board-modal', 'player-modal', 'admin-modal',
  'replay-modal', 'confirm-modal', 'challenge-pop', 'tour-modal',
  'install-guide', 'invite-wait', 'announce-pop',
  'invite-pop', 'dm-pop',
];
let histInited = false;
let histCurrent = null;      // state object of the entry believed on top
let histRestoring = false;   // popstate is driving the UI — no pushes
let histExpectPop = false;   // next popstate only consumes a UI-closed entry
let histHandlingPop = false; // popstate itself is closing an overlay
let histRootArmAt = 0;       // last root back-press toast time (double-back)
const histOpenStack = [];    // overlay ids in open order (topmost = last)

function histIsRootView(v) { return v === 'home' || v === 'auth'; }
function histCurView() { return document.body.dataset.view || 'home'; }
function histInApp() { try { return !!unoAppBridge(); } catch { return false; } }
function histKey(s) { return s ? [s.view || '', s.modal || '', s.sub || ''].join('|') : ''; }
function histNorm(st) {
  if (st && st.uno) {
    return { uno: 1, root: !!st.root, guard: !!st.guard, view: st.view || null, modal: st.modal || null, sub: st.sub || null };
  }
  // A foreign / null entry (e.g. the push-route replaceState) reads as root.
  return { uno: 1, root: true, guard: false, view: null, modal: null, sub: null };
}
function histPushRaw(st) { try { history.pushState(st, ''); } catch { /* ignore */ } }
function histReplaceRaw(st) { try { history.replaceState(st, ''); } catch { /* ignore */ } }
function histEl(id) { return document.getElementById(id); }
function histIsOpen(id) { const el = histEl(id); return !!el && !el.classList.contains('hidden'); }
function histTopOpen() {
  for (let i = histOpenStack.length - 1; i >= 0; i--) {
    if (histIsOpen(histOpenStack[i])) return histOpenStack[i];
  }
  // Fallback: an overlay opened before the observer saw it (or missed).
  for (const id of HIST_OVERLAY_IDS) { if (histIsOpen(id)) return id; }
  return null;
}
function histProfileSub() {
  const s = document.querySelector('#profile-modal .profile-sub:not(.hidden)');
  return s ? s.dataset.sub : null;
}
function histStateFromDom() {
  return {
    uno: 1, root: false, guard: false, view: histCurView(),
    modal: histTopOpen(), sub: histIsOpen('profile-modal') ? histProfileSub() : null,
  };
}
function histCloseOverlay(id) {
  try {
    if (id === 'announce-pop') { hideAnnouncement(); return; }
    if (id === 'dm-pop') { dmPopHide(); return; }
    // Overlays whose own close carries side effects go through their
    // own buttons: confirm = "No", invite = decline (the 3s poll would
    // re-show a merely-hidden invite), invite-wait = cancel, tour =
    // mark seen, profile/inbox = plain hide.
    const btnId = {
      'confirm-modal': 'btn-confirm-no',
      'invite-pop': 'invite-pop-x',
      'invite-wait': 'btn-invite-cancel',
      'tour-modal': 'btn-tour-close',
      'profile-modal': 'btn-profile-close',
      'inbox-modal': 'btn-inbox-close',
    }[id];
    const b = btnId ? $(btnId) : null;
    if (b) { b.click(); return; }
    const el = histEl(id);
    if (el) el.classList.add('hidden');
  } catch { /* ignore */ }
}
function histInit(firstView) {
  histInited = true;
  const rootState = { uno: 1, root: true, guard: false, view: firstView, modal: null, sub: null };
  histReplaceRaw(rootState);
  if (histInApp()) { histCurrent = rootState; return; }
  const guard = { uno: 1, root: true, guard: true, view: firstView, modal: null, sub: null };
  histPushRaw(guard);
  histCurrent = guard;
}
function histOnView(name) {
  try {
    if (histRestoring) return;
    if (!histInited) { histInit(name); return; }
    if (histIsRootView(name)) {
      // Programmatic arrival at the root folds into the current entry
      // instead of pushing, so hardware back from home reaches the
      // root logic rather than resurrecting stale destinations.
      const st = { uno: 1, root: false, guard: false, view: name, modal: null, sub: null };
      histReplaceRaw(st);
      histCurrent = st;
      return;
    }
    const cand = { uno: 1, root: false, guard: false, view: name, modal: null, sub: null };
    if (histKey(cand) === histKey(histCurrent)) { histCurrent = cand; return; }
    histPushRaw(cand);
    histCurrent = cand;
  } catch { /* the history layer must never break navigation */ }
}
function histOnOverlayOpen(id) {
  try {
    if (!histOpenStack.includes(id)) histOpenStack.push(id);
    if (!histInited || histRestoring) return;
    const cand = histStateFromDom();
    if (histKey(cand) === histKey(histCurrent)) { histCurrent = cand; return; }
    histPushRaw(cand);
    histCurrent = cand;
  } catch { /* ignore */ }
}
function histOnOverlayClose(id) {
  try {
    const i = histOpenStack.indexOf(id);
    if (i >= 0) histOpenStack.splice(i, 1);
    if (!histInited || histRestoring || histHandlingPop) return;
    if (histCurrent && histCurrent.modal === id) {
      // The entry naming this overlay is stale now — consume it so the
      // stack stays in sync with the UI.
      histExpectPop = true;
      try { history.back(); } catch { histExpectPop = false; }
    }
  } catch { /* ignore */ }
}
function histOnSub(name) {
  try {
    if (!histInited || histRestoring) return;
    if (!histIsOpen('profile-modal')) return;
    const cand = { uno: 1, root: false, guard: false, view: histCurView(), modal: 'profile-modal', sub: name };
    if (histKey(cand) === histKey(histCurrent)) { histCurrent = cand; return; }
    histPushRaw(cand);
    histCurrent = cand;
  } catch { /* ignore */ }
}
function histOnSubMenu() {
  try {
    if (!histInited || histRestoring) return;
    if (!histIsOpen('profile-modal')) return;
    if (histCurrent && histCurrent.modal === 'profile-modal' && histCurrent.sub) {
      histExpectPop = true;
      try { history.back(); } catch { histExpectPop = false; }
    }
  } catch { /* ignore */ }
}
function histRootBack() {
  const now = Date.now();
  if (histRootArmAt > 0 && now - histRootArmAt < 2000) {
    try { history.back(); } catch { /* ignore */ } // the real exit
    return;
  }
  histRootArmAt = now;
  try { toast('বের হতে আবার ব্যাক চাপুন'); } catch { /* ignore */ }
  const guard = { uno: 1, root: true, guard: true, view: histCurView(), modal: null, sub: null };
  histPushRaw(guard); // re-arm: the next press must reach us again
  histCurrent = guard;
}
function histOnPopState(e) {
  if (histExpectPop) {
    histExpectPop = false;
    histCurrent = histNorm(e && e.state);
    return;
  }
  try {
    const S = histNorm(e && e.state);
    // (1) A profile sub-view is a layer above the profile modal itself.
    if (histIsOpen('profile-modal')) {
      const sub = histProfileSub();
      if (sub && S.sub !== sub) {
        histRestoring = true;
        try { profileShowMenu(); } finally { histRestoring = false; }
        histCurrent = { uno: 1, root: false, guard: false, view: histCurView(), modal: 'profile-modal', sub: null };
        return;
      }
    }
    // (2) An open overlay closes first — one back press, one layer.
    const top = histTopOpen();
    if (top) {
      histHandlingPop = true;
      try { histCloseOverlay(top); } finally { histHandlingPop = false; }
      histCurrent = histStateFromDom();
      return;
    }
    const view = histCurView();
    // (3) Leaving a live game takes the confirm flow — never silent.
    if (view === 'game' && S.view !== 'game') {
      const g = { uno: 1, root: false, guard: false, view: 'game', modal: null, sub: null };
      histPushRaw(g); // re-arm: we stay on the game entry
      histCurrent = g;
      try {
        fpAskConfirm(
          'খেলা ছাড়বেন?',
          'ম্যাচ চলছে — বের হলে এই ম্যাচ ছেড়ে দিতে হবে। সত্যিই বের হবেন?',
          () => { try { leaveRoom(); } catch { /* ignore */ } },
          () => {}
        );
      } catch { /* ignore */ }
      return;
    }
    // (4) Root entries: landing on the guard = arrived home; landing
    // on the sentinel while at the root = a back press AT the root.
    if (S.root) {
      if (S.guard) {
        if (!histIsRootView(view)) {
          histRestoring = true;
          try { showView(sessionToken ? 'home' : 'auth'); } finally { histRestoring = false; }
        }
        histCurrent = S;
        return;
      }
      if (histIsRootView(view)) {
        if (!histInApp()) { histRootBack(); return; }
        histCurrent = S; // in-app: the native double-back owns the exit
        return;
      }
      // Root state but we're on a deeper view → navigate home below.
    }
    // (5) Navigate to the restored destination.
    histRestoring = true;
    try {
      let target = S.root ? (sessionToken ? 'home' : 'auth') : (S.view || 'home');
      if (!sessionToken) target = 'auth';
      if ((target === 'game' || target === 'lobby') && !snap) target = sessionToken ? 'home' : 'auth';
      if (target !== view) showView(target);
      if (S.modal === 'profile-modal' && !histIsOpen('profile-modal')) {
        openProfile();
        if (S.sub) profileOpenSub(S.sub);
      }
    } finally { histRestoring = false; }
    histCurrent = histStateFromDom();
  } catch { /* the history layer must never break navigation */ }
}
window.addEventListener('popstate', histOnPopState);
(function histWatchOverlays() {
  try {
    if (typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver((muts) => {
      for (const m of muts) {
        const id = m.target && m.target.id;
        if (!id) continue;
        if (histIsOpen(id)) histOnOverlayOpen(id); else histOnOverlayClose(id);
      }
    });
    for (const id of HIST_OVERLAY_IDS) {
      const el = histEl(id);
      if (el) obs.observe(el, { attributes: true, attributeFilter: ['class'] });
    }
  } catch { /* ignore */ }
})();
// Test surface for the jsdom suites (harmless in prod).
window.__unoHist = {
  stateFromDom: histStateFromDom,
  getCurrent: () => histCurrent,
  isInited: () => histInited,
};

// ------------------------------------------------------------ lobby
function renderLobby(msg) {
  $('lobby-code').textContent = msg.room.code;
  $('btn-copy').classList.toggle('hidden', !!msg.room.liveKind);
  $('btn-copy-link').classList.toggle('hidden', !!msg.room.liveKind);
  const r = msg.room.rules;
  $('lobby-meta').textContent =
    (msg.room.liveKind === 'quick' ? '⚡ Quick Match — Live' : msg.room.liveKind === 'hardcore' ? '💀 Hardcore — Live' : msg.room.liveKind === 'wild' ? '🌈 Go Wild — Live' : msg.room.liveKind === 'ranked' ? '🎯 Ranked — Live' : (msg.room.mode === '2v2' ? 'Team Mode' : 'Classic')) +
    ' · Seats ' + msg.seats.length + '/' + (msg.room.maxSeats || 4) +
    ' · Stacking ' + (r.stacking ? 'on' : 'off') +
    ' · All Wild ' + (r.allWild ? 'on' : 'off') +
    (r.hardcore ? ' · 💀 Hardcore (no hints)' : '') +
    (r.twoDecks ? ' · 🎴 Two decks' : '') +
    ' · ' + (r.timerSec || 30) + 's turns · first to 500' +
    ((msg.room.bet || 0) > 0 ? ` · 🪙 স্টেক ${fmtCoins(msg.room.bet)} (পট ${fmtCoins(msg.room.bet * (msg.room.maxSeats || 4))} — ${potSplitText(msg.room.maxSeats || 4, msg.room.mode)})` : '');
  const me = msg.seats.find(s => s.isYou);
  const iAmHost = !!(me && me.id === msg.room.hostSeatId);
  const canKick = iAmHost && !msg.room.liveKind && msg.room.status === 'waiting';
  $('lobby-seats').innerHTML = msg.seats.map((s, i) => `
    <div class="seat-row" data-voice-mark="${s.id}"${s.playerId && !s.isBot && !s.isYou ? ` data-player-id="${s.playerId}"` : ''}>
      ${avatarHtml(s, i)}
      <div class="grow"><b>${nameHtml(s)}</b>${badgeDotHtml(s)}${titleTagHtml(s)}${streakHtml(s)}${s.isYou ? ' (you)' : ''}${s.isBot ? ' 🤖' : ''}<br>
      <span class="muted">Score: ${s.score}</span></div>
      ${s.id === msg.room.hostSeatId ? '<span class="badge host">HOST</span>' : ''}
      ${s.ready ? '<span class="badge ready">READY ✓</span>' : '<span class="badge">not ready</span>'}
      ${!s.isYou && !s.isBot && s.playerId ? `<button class="btn small" data-report="${s.playerId}" data-report-name="${esc(s.name)}" title="Report player">🚩</button>` : ''}
      ${canKick && !s.isYou && !s.isBot ? `<button class="btn small danger kick-btn" data-kick="${s.id}" title="Remove from room">✕</button>` : ''}
    </div>`).join('');
  $('lobby-seats').querySelectorAll('[data-kick]').forEach(b => {
    b.onclick = () => { send({ type: 'kick', seatId: b.dataset.kick }); sfx('click'); };
  });
  $('lobby-seats').querySelectorAll('[data-report]').forEach(b => {
    b.onclick = () => openReport(Number(b.dataset.report), b.dataset.reportName);
  });
  // Fix 1: tapping a human seat row opens their player card (the
  // report button inside keeps its own action).
  $('lobby-seats').querySelectorAll('[data-player-id]').forEach(el => {
    el.onclick = (e) => { if (e.target.closest('button')) return; openPlayerProfile(Number(el.dataset.playerId)); };
  });
  const isHost = me && me.id === msg.room.hostSeatId;
  $('btn-ready').classList.toggle('hidden', !!isHost);
  $('btn-ready').textContent = me && me.ready ? 'Ready ✓ (tap to undo)' : "I'm Ready";
  $('btn-start').classList.toggle('hidden', !isHost);
  // Start-button mirror: the button's enabled state and the hint under
  // it are computed from THIS snapshot's ready flags with the same gate
  // the server applies, so what the host sees is what the server will
  // do — no stale "not ready" after the last guest readies up.
  const startBtn = $('btn-start');
  if (msg.room.liveKind) {
    $('btn-ready').classList.add('hidden');
    startBtn.classList.add('hidden');
    $('start-hint').textContent = '⏳ Waiting for your opponent to join — the match starts automatically.';
  } else if (isHost) {
    const others = msg.seats.filter(s => !s.isBot && s.id !== msg.room.hostSeatId);
    // FULL-ROOM START (owner spec, 2026-11-24): the Start button
    // mirrors the server gate — no start until every selected seat
    // is filled, and the hint says exactly how many are missing.
    const maxSeats = msg.room.maxSeats || 4;
    const full = msg.seats.length >= maxSeats;
    let canStart = full && msg.seats.length >= 2 && others.every(s => s.ready);
    if (msg.room.mode === '2v2' && (msg.seats.length < 4 || msg.seats.length % 2 !== 0)) canStart = false;
    startBtn.disabled = !canStart;
    $('start-hint').textContent = !full
      ? `⏳ রুম পূর্ণ হলেই শুরু করা যাবে — ${msg.seats.length}/${maxSeats} জন, আরও ${maxSeats - msg.seats.length} জন বাকি`
      : msg.seats.length < 2
        ? 'Waiting for players to join…'
        : canStart
          ? '✅ Everyone is ready — start when you like!'
          : 'Waiting for ' + others.filter(s => !s.ready).map(s => s.name).join(', ') + ' to ready up…';
  } else {
    startBtn.disabled = false;
    const maxSeats = msg.room.maxSeats || 4;
    $('start-hint').textContent = msg.seats.length < maxSeats
      ? `⏳ রুম পূর্ণ হলেই খেলা শুরু হবে — ${msg.seats.length}/${maxSeats} জন, আরও ${maxSeats - msg.seats.length} জন বাকি`
      : '';
  }
  // Spectator in the lobby (Phase 1): no ready/start — instead a
  // Take-seat button while a seat is free and the game has not begun.
  const spectating = !!(msg.you && msg.you.spectator);
  $('btn-take-seat').classList.toggle('hidden',
    !(spectating && msg.room.status === 'waiting' && !msg.room.liveKind && msg.seats.length < (msg.room.maxSeats || 4)));
  if (spectating) {
    $('btn-ready').classList.add('hidden');
    startBtn.classList.add('hidden');
    $('start-hint').textContent = msg.seats.length < (msg.room.maxSeats || 4)
      ? '👀 You are watching — a seat is open if you want in!'
      : '👀 You are watching this room.';
  }
}
// Shared clipboard path: the async Clipboard API needs a secure
// context AND the document focused — inside an installed PWA both
// can fail while a success toast still shows, which is how the
// Invite-link button once "copied" nothing (a duplicate element id
// sent its taps to the profile handler, but the silent-failure shape
// was real too). Fall back to a temporary textarea +
// execCommand('copy'); if even that fails, toast the text itself so
// the player can long-press and copy it by hand. Success is toasted
// ONLY when a copy actually happened.
async function copyText(text, okMsg) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try { await navigator.clipboard.writeText(text); toast(okMsg); return; } catch { /* fall through */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.readOnly = true;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) { toast(okMsg); return; }
  } catch { /* fall through */ }
  toast(text);
}
$('btn-copy').onclick = () => { copyText($('lobby-code').textContent, 'Room code copied'); };
$('btn-copy-link').onclick = async () => {
  const code = $('lobby-code').textContent.trim();
  const link = location.origin + location.pathname + '?room=' + code;
  if (navigator.share) {
    try { await navigator.share({ title: 'UNO Adda', text: 'Join my UNO Adda room!', url: link }); return; } catch { /* cancelled — fall through to copy */ }
  }
  copyText(link, 'Invite link copied 🔗');
};
$('btn-take-seat').onclick = () => send({ type: 'take_seat', avatar: profile.avatar, session: sessionToken });

// The "Watching" strip (lobby + game): who is spectating this room.
// The host (in the lobby phase) also gets a ✕ per watcher to kick them.
function renderWatching(msg) {
  const specs = msg.spectators || [];
  const me = msg.seats.find(s => s.isYou);
  const canKick = !!(me && me.id === msg.room.hostSeatId && !msg.room.liveKind && msg.room.status === 'waiting');
  for (const id of ['watching-strip-lobby', 'watching-strip-game']) {
    const el = $(id);
    if (!el) continue;
    el.classList.toggle('hidden', !specs.length);
    el.innerHTML = specs.length
      ? '👀 Watching: ' + specs.map(s => `<span class="watcher-chip" data-spec-mark="${s.id}">${esc(s.name)}${canKick && id === 'watching-strip-lobby' ? ` <button class="kick-x" data-kick-spec="${s.id}" title="Remove watcher">✕</button>` : ''}</span>`).join('')
      : '';
    el.querySelectorAll('[data-kick-spec]').forEach(b => {
      b.onclick = () => { send({ type: 'kick', specId: b.dataset.kickSpec }); sfx('click'); };
    });
  }
}
$('btn-ready').onclick = () => {
  const me = snap.seats.find(s => s.isYou);
  send({ type: 'set_ready', ready: !(me && me.ready) });
};
$('btn-start').onclick = () => send({ type: 'start_game' });
$('btn-leave-lobby').onclick = leaveRoom;
$('btn-leave-game').onclick = leaveRoom;

// The matched opponent never showed up (or backed out) before the
// start: the room is gone and no stake was ever taken. Return home
// quietly — without a 'leave' send into the dead room.
function handleOpponentGone() {
  // Explicit outcome screen (Watch / Home) — never a silent drop home.
  showResumeOutcome('opponent-left', { code: snap ? snap.room.code : (readSavedRoom() || {}).code });
}

function leaveRoom(silent) {
  stopUnoTick();
  if (matchClockTimer) { clearInterval(matchClockTimer); matchClockTimer = null; }
  const mc = $('match-clock'); if (mc) mc.classList.add('hidden');
  // paintMatchClock memoises the last painted value (write-only-on-
  // change): reset it here so the next match's first paint — which
  // can legitimately show the same '⏱ 10:00' — is not skipped.
  lastMatchClockText = ''; lastMatchClockShow = false; lastMatchClockLow = false;
  teardownLiveSearch(true);
  leaveVoice(false);
  if (!silent) send({ type: 'leave' });
  // cancel any running round intro — its timers must not fire into the lobby
  introState = null;
  window.__intro = null;
  $('view-game').classList.remove('intro-on');
  document.querySelectorAll('.shuffle-fx').forEach(el => el.remove());
  routeCode = null;
  quick = null;
  photoCache.clear();
  photoRoomCode = null;
  localStorage.removeItem('uno-adda-room');
  snap = null;
  showView('home');
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
}

// ------------------------------------------------------------ game rendering
// Build 4: the viewer's equipped card skin, refreshed per snapshot;
// cardHtml/backsHtml stamp it onto every card they render.
let viewSkin = 'classic';

// v5.26.7 SUNSET BOARD — ring geometry (GEOMETRY-SPEC §3–§4).
// Per-count slot tables: [dx/rx, dy/ry] = offset of the seat's photo
// centre from the felt centre, divided by the felt half-axes
// (rx=0.365W, ry=0.17H in sample fractions). Slot order is CLOCKWISE
// from me (slot 0 = me, bottom-right); the next seat in turn order
// takes the next clockwise slot. Direction (+1 / Reverse) does NOT
// change slot assignment — adjacency is direction-independent.
// Photo-disc diameters are the measured fractions of canvas width.
const RING_SLOTS = {
  2: [[0.70, 1.09], [-0.01, -1.38]],
  3: [[0.70, 1.12], [-0.66, -1.31], [0.66, -1.31]],
  4: [[0.70, 1.09], [-0.68, 1.08], [-0.66, -1.35], [0.66, -1.36]],
  5: [[0.70, 1.09], [-0.68, 1.09], [-1.09, -0.08], [-0.66, -1.35], [0.66, -1.35]],
  6: [[0.70, 1.11], [-0.68, 1.12], [-1.10, -0.05], [-0.66, -1.31], [0.66, -1.31], [1.11, -0.05]],
  7: [[0.70, 1.11], [-0.67, 1.12], [-1.09, -0.05], [-0.66, -1.31], [0.02, -1.54], [0.66, -1.31], [1.11, -0.05]],
  8: [[0.69, 1.11], [-0.01, 1.13], [-0.67, 1.12], [-1.09, -0.06], [-0.66, -1.32], [-0.01, -1.46], [0.66, -1.32], [1.11, -0.06]],
  9: [[0.70, 1.10], [-0.68, 1.11], [-1.10, 0.12], [-1.11, -0.83], [-0.65, -1.39], [0.01, -1.55], [0.65, -1.38], [1.11, -0.84], [1.10, 0.11]],
  10: [[0.62, 1.07], [-1.07, 0.60], [-1.11, -0.12], [-1.07, -0.99], [-0.61, -1.40], [0.01, -1.56], [0.61, -1.39], [1.07, -0.96], [1.11, -0.18], [1.08, 0.62]],
  11: [[0.62, 1.08], [-0.63, 1.07], [-1.07, 0.61], [-1.11, -0.12], [-1.07, -0.99], [-0.61, -1.39], [0.01, -1.56], [0.62, -1.39], [1.07, -0.96], [1.11, -0.17], [1.08, 0.62]],
  12: [[0.62, 1.08], [-0.01, 1.16], [-0.63, 1.08], [-1.07, 0.61], [-1.11, -0.12], [-1.07, -0.99], [-0.61, -1.40], [0.01, -1.57], [0.62, -1.39], [1.07, -0.96], [1.11, -0.17], [1.08, 0.62]],
};
const RING_PHOTO_D = { 2: 0.098, 3: 0.090, 4: 0.090, 5: 0.089, 6: 0.086, 7: 0.086, 8: 0.085, 9: 0.084, 10: 0.082, 11: 0.080, 12: 0.080 };
// NOTE (Geometry B, 2026-11-27): 12p was 0.085 in GEOMETRY-SPEC §3 —
// CORRECTED to 0.080 (identical to 11p; six convergent lines of
// evidence, and 0.085 breaks the spec's own monotonic-shrink series).
// The 12p SLOT table (centres) is unchanged — all 54 centres agree
// ±0.002. fitGameScene's D1 uses this table (f_eff(12) = 0.080).

// Pure slot assignment: rotate the snapshot seat array (which is
// already turn order) so me is first, then assign seats[(myIdx+k)%n]
// to slot k walking clockwise. Spectators pass mySeatId == null:
// no rotation, slot 0 = seats[0] at bottom-right. Returns
// [{ seat, slot, x, y, dx, dy }] with x === dx and y === dy, the
// ellipse-relative coords from GEOMETRY-SPEC section 3. Both spellings
// are returned on purpose: the ring-geometry/ring-slots suites pin
// x/y, the edge-cases suite pins dx/dy. A third argument (direction)
// is accepted and ignored — Reverse never changes slots.
// EXTRACTION-SAFE: the slot tables are inlined in this function body
// (it references no top-level const), so tests-new/edge-cases.js can
// lift it verbatim and eval it standalone. The top-level RING_SLOTS
// above is the same table for the window export and the
// ring-geometry.js module mirror — keep all three in sync; the
// geometry suites guard each copy. No DOM, no game state.
// NOTE: edge-cases.js extracts with naive brace counting, so this
// body holds no braces inside comments or strings — only the balanced
// braces of the table literal and the result object.
function ringSlots(seats, mySeatId) {
  const SLOTS = {
    2: [[0.70, 1.09], [-0.01, -1.38]],
    3: [[0.70, 1.12], [-0.66, -1.31], [0.66, -1.31]],
    4: [[0.70, 1.09], [-0.68, 1.08], [-0.66, -1.35], [0.66, -1.36]],
    5: [[0.70, 1.09], [-0.68, 1.09], [-1.09, -0.08], [-0.66, -1.35], [0.66, -1.35]],
    6: [[0.70, 1.11], [-0.68, 1.12], [-1.10, -0.05], [-0.66, -1.31], [0.66, -1.31], [1.11, -0.05]],
    7: [[0.70, 1.11], [-0.67, 1.12], [-1.09, -0.05], [-0.66, -1.31], [0.02, -1.54], [0.66, -1.31], [1.11, -0.05]],
    8: [[0.69, 1.11], [-0.01, 1.13], [-0.67, 1.12], [-1.09, -0.06], [-0.66, -1.32], [-0.01, -1.46], [0.66, -1.32], [1.11, -0.06]],
    9: [[0.70, 1.10], [-0.68, 1.11], [-1.10, 0.12], [-1.11, -0.83], [-0.65, -1.39], [0.01, -1.55], [0.65, -1.38], [1.11, -0.84], [1.10, 0.11]],
    10: [[0.62, 1.07], [-1.07, 0.60], [-1.11, -0.12], [-1.07, -0.99], [-0.61, -1.40], [0.01, -1.56], [0.61, -1.39], [1.07, -0.96], [1.11, -0.18], [1.08, 0.62]],
    11: [[0.62, 1.08], [-0.63, 1.07], [-1.07, 0.61], [-1.11, -0.12], [-1.07, -0.99], [-0.61, -1.39], [0.01, -1.56], [0.62, -1.39], [1.07, -0.96], [1.11, -0.17], [1.08, 0.62]],
    12: [[0.62, 1.08], [-0.01, 1.16], [-0.63, 1.08], [-1.07, 0.61], [-1.11, -0.12], [-1.07, -0.99], [-0.61, -1.40], [0.01, -1.57], [0.62, -1.39], [1.07, -0.96], [1.11, -0.17], [1.08, 0.62]],
  };
  const list = Array.isArray(seats) ? seats.slice() : [];
  const n = list.length;
  if (!n) return [];
  const table = SLOTS[n] || (n === 1 ? [SLOTS[2][0]] : SLOTS[12]);
  let start = 0;
  if (mySeatId != null) {
    const i = list.findIndex((s) => s && s.id === mySeatId);
    if (i >= 0) start = i;
  }
  const out = [];
  for (let k = 0; k < n; k++) {
    const slot = table[Math.min(k, table.length - 1)];
    out.push({ seat: list[(start + k) % n], slot: k, x: slot[0], y: slot[1], dx: slot[0], dy: slot[1] });
  }
  return out;
}
if (typeof window !== 'undefined') { window.ringSlots = ringSlots; window.RING_SLOTS = RING_SLOTS; window.RING_PHOTO_D = RING_PHOTO_D; window.ringFitClamp = ringFitClamp; }

// v5.26.3 MEMORY — opponent-pod signature. renderGame() used to
// rebuild #opponents innerHTML on EVERY snapshot, which destroyed and
// recreated every pod's frame <img> (a 1024px PNG decoding to 4 MB
// per seat, 8-48 MB per rebuild for 2-12 seats) several times a
// second mid-match. Now the pods rebuild only when their structure
// changes (seat set, tier, turn, connection, UNO state); anything
// else (card count) is patched in place by patchRingSeats().
// The frame itself is the SVG twin now (avatarHtml, size 'sm'), so
// even a rebuild decodes ~6 KB per seat instead of 4 MB.
let lastOppSig = null;
// v5.26.7 SUNSET BOARD — ring structure signature (edge-cases F1,
// hook-audit F12/F13). renderGame rebuilds #opponents only when this
// changes; anything else (card count, current/disc/finished classes)
// is patched in place by patchRingSeats. It covers everything
// ringSeatHtml bakes into a seat: seat set + order (slot assignment
// is a function of seat order + my seat + count, all pinned here),
// level tier, turn, connection, team, AFK, UNO suspect/window,
// equipped crown/frame, and rank/finishOrder — so a finish or an
// equip change arriving alone DOES trigger a rebuild (the old oppSig
// omitted rank/finishOrder and equipped state, and the seat never
// refreshed). Extraction-safe by design: one msg argument, s.level
// only (onSnapshot attaches known levels to the seats before
// renderGame, so a level landing changes s.level and the signature;
// levelForPlayerId is deliberately NOT called here), no ringSlots
// call. The level tier is the raw level number — the tier is a
// function of it.
function ringSig(msg) {
  const g = msg && msg.game ? msg.game : null;
  const seats = (msg && Array.isArray(msg.seats)) ? msg.seats : [];
  const me = seats.find((s) => s && s.isYou);
  const finishOrder = (g && Array.isArray(g.finishOrder)) ? g.finishOrder : [];
  const parts = [];
  for (let i = 0; i < seats.length; i++) {
    const s = seats[i];
    parts.push([
      s.id, s.playerId,
      s.level != null ? s.level : null,
      s.isCurrent, s.connected, s.team, s.afk,
      g && g.unoSuspect === s.id,
      g && g.unoWindow && g.unoWindow.seatId === s.id,
      s.equipped && s.equipped.crown, s.equipped && s.equipped.frame,
      finishOrder.indexOf(s.id),
      s.rank,
    ].join('|'));
  }
  return parts.join(';') + '##' + (me ? me.id : '') + '#' + seats.length;
}
// v5.26.7 SUNSET BOARD — ring patch path. Same memory discipline as
// the old patchOppPods (v5.26.3): the ring rebuilds only when the
// structure signature changes; anything else (card count, plus the
// current/disc/finished classes as belt-and-braces) is patched in
// place. `ring` is the ringSlots() assignment, in DOM order, and it
// covers ALL n seats including me (edge-cases F4) — the old
// patchOppPods covered opponents only. Patching is by data-voice-mark
// KEY (hook-audit F2), never by index: the ring is rotated (me
// first), so pods[i] is NOT seats[i], and a positional patch would
// paint current/disc/counts onto the wrong players — and a .opp
// my-seat would otherwise defeat the v5.26.3 memory fix by forcing a
// rebuild every snapshot. Structure drift (length mismatch) clears
// the signature so the next snapshot rebuilds. The turn ring itself
// is never inserted/removed here: isCurrent is in ringSig (F13), so
// a turn change forces a rebuild and the ring SVG moves with it.
function patchRingSeats(ring, msg) {
  const container = $('opponents');
  const pods = document.querySelectorAll('#opponents .opp');
  if (!pods || pods.length !== ring.length) { lastOppSig = null; return; } // structure drifted — rebuild on the next snapshot
  const g = msg.game;
  ring.forEach((entry) => {
    const s = entry.seat;
    if (!s) return;
    const pod = container ? container.querySelector('[data-voice-mark="' + s.id + '"]') : null;
    if (!pod) return;
    const finished = !!(g && Array.isArray(g.finishOrder) && g.finishOrder.indexOf(s.id) >= 0);
    pod.classList.toggle('current', !!s.isCurrent && !finished);
    pod.classList.toggle('disc', !s.connected);
    pod.classList.toggle('finished', finished);
    const badge = pod.querySelector('.count-badge[data-count]');
    if (badge) {
      const n = String(s.cardCount == null ? 0 : s.cardCount);
      badge.textContent = n;
      badge.dataset.count = n;
    }
  });
}

// DEAD CODE, kept verbatim (edge-cases E4-S1 source-pins its exact
// bail line): the pre-ring positional patcher. The live ring path is
// patchRingSeats above; this function has no callers since the ring
// replaced the docks. Delete together with the dock CSS (plan §6
// step 8) — do not resurrect it for the ring, its positional
// patching is wrong for rotated ring order (hook-audit F2).
function patchOppPods(others, msg) {
  const pods = document.querySelectorAll('#opponents .opp');
  if (!pods || pods.length !== others.length) { lastOppSig = null; return; } // structure drifted — rebuild on the next snapshot
  others.forEach((s, i) => {
    const pod = pods[i];
    if (!pod) return;
    pod.classList.toggle('current', !!s.isCurrent);
    pod.classList.toggle('disc', !s.connected);
    const sub = pod.querySelector('.opp-sub');
    if (sub) sub.textContent = `🃏 ${s.cardCount} · ${s.score} pts${s.team ? ' · Team ' + s.team.toUpperCase() : ''}`;
  });
}

// v5.26.7 SUNSET BOARD — one ring seat (plan §5). Vertical stack:
// crown (equipped.crown only) + photo disc + timer ring (current
// player only) + name + rank badge (finished seats) + blue count
// badge + item badges (via nameHtml, which already appends
// ShopApply.badgesHtml — a separate badgesHtml call here would render
// the same vip/season/clan/deal icons twice). NO score/pts line on
// any seat (O5 + friendroom: the count badge is the only number;
// the score stays in the strip entry). NO second LVL pill: the level
// shows as the ribbon on the frame PNG inside avatarHtml's wrap
// (owner FINAL 2026-11-25; hook-audit F8) — never emit .lvl-badge.
// Replaces the deleted oppPodHtml for the game view. Hooks kept:
// class "opp", data-voice-mark, data-player-id — voice peer rects,
// card FX, floaters, CATCH, profile taps and the winner bounce all
// key on them. Me additionally carries id="my-seat" + #my-avatar +
// #my-ring (renderGame paints those right after the ring rebuild).
// opts: { slot, x, y, rxPct, ryPct, cyShiftPct, isMe, mate, compact }.
// x/y are the ellipse-relative coords from ringSlots(); left/top are
// PLAIN percentages (table-around checkRing parses them with
// parseFloat, so no calc() here): left = 50 + dx*rxPct,
// top = 50 + dy*ryPct - cyShiftPct, where rxPct/ryPct/cyShiftPct are
// the LIVE fitted felt geometry from fitGameScene (RX/sceneW,
// RY/sceneH, shiftUp/sceneH, in %) — the defaults 36.5/30/0 are the
// sample-fraction fallbacks for callers without a fit (the
// ring-render harness overwrites left/top itself). --dx/--dy vars +
// data-dx/data-dy are kept for debugging only.
function ringSeatHtml(s, msg, opts) {
  opts = opts || {};
  const g = msg.game;
  // Me is whoever the snapshot flags isYou — opts.isMe is renderGame's
  // explicit signal for the same thing, but direct callers (tests,
  // the ring-render harness) pass only { slot, mate }, so s.isYou
  // must also select the my-seat treatment (id="my-seat" + #my-avatar
  // + #my-ring, never .team-mate). Both signals agree in renderGame.
  const isMe = !!opts.isMe || !!s.isYou;
  const finishedIdx = (g && Array.isArray(g.finishOrder)) ? g.finishOrder.indexOf(s.id) : -1;
  const finished = finishedIdx >= 0;
  const rank = (s.rank != null && s.rank !== '') ? s.rank : (finished ? finishedIdx + 1 : null);
  // A finished seat is never current, never shows the timer ring,
  // CATCH or the UNO chip — even if the snapshot still flags it
  // (edge-cases E6-D1).
  const isCurrentEff = !!s.isCurrent && !finished;
  // Photo disc + ring. avatarHtml already applies the level frame
  // (SVG twin, F2) — no shop frame, no crown, no frame-* ring
  // class: the shop is removed (owner FINAL 2026-11-27) and the
  // ring shows ONLY photo + level frame + LVL ribbon. The old
  // crown-injection block and the ShopApply DOM pass are gone from
  // this path; the DOM pass itself dies with the shop-apply system
  // (removal agent's scope — see lag-board-f2f5.md). The old per-seat
  // applyAvatarShop call is gone too — avatarHtml applies no shop
  // frame or crown any more.
  // ME: my avatar is painted later by paintAvatarEl + paintLevelFrame
  // (renderGame / applyFxInner), so ringSeatHtml must hand them an
  // element with id="my-avatar" to paint — avatarHtml's output gets
  // the id injected on its avatar div (first class="avatar"
  // occurrence is the avatar itself: the wrap span is
  // lvl-frame-wrap, its inner span lvl-frame-avatar). If the output
  // ever has no avatar div, fall back to wrapping it in a #my-avatar
  // span. The injected id rides inside the level wrap exactly like
  // the old static shell's id did, so paintLevelFrame's in-place
  // update path keeps working.
  let avHtml = avatarHtml(s, msg.seats.indexOf(s), undefined, 'sm', { noShop: true });
  if (isMe && avHtml.indexOf('id="my-avatar"') === -1) {
    const injected = avHtml.replace('class="avatar', 'id="my-avatar" class="avatar');
    avHtml = (injected !== avHtml) ? injected : '<span id="my-avatar" class="my-avatar avatar av av0">' + avHtml + '</span>';
  }
  // Timer ring: the current player only. The 52x52 box (r=23) is kept
  // and scaled by CSS — see RING_C below. The FIRST circle is the
  // backing under-stroke (palette F2 / css-sunset §7): a dark stroke
  // the CSS paints behind the arc so the green/red arc stays legible
  // on the felt; it is styling-only and changes no timer behaviour.
  // Mine is the persistent #my-ring: it keeps its id and carries the
  // turn-ring class ONLY while I am current, otherwise class "hidden"
  // only — querySelectorAll('svg.turn-ring') counts hidden ones too,
  // so a not-current #my-ring must not carry the class (hook B10,
  // edge E4-D1, table-around's one-visible-ring rule).
  const ringSvgInner = '<circle class="turn-ring-under" cx="26" cy="26" r="23"/><circle class="turn-ring-bg" cx="26" cy="26" r="23"/><circle class="turn-ring-fg" cx="26" cy="26" r="23"/>';
  const avWrap = isMe
    ? `<span class="av-wrap">${avHtml}<svg id="my-ring" class="${isCurrentEff ? 'turn-ring' : 'hidden'}" viewBox="0 0 52 52" aria-hidden="true">${ringSvgInner}</svg></span>`
    : `<span class="av-wrap">${avHtml}${isCurrentEff ? `<svg class="turn-ring" viewBox="0 0 52 52" aria-hidden="true">${ringSvgInner}</svg>` : ''}</span>`;
  // Label stack: name (class opp-name — hook B4 queries it — plus
  // ring-name), then the rank badge, then the bare-integer count
  // badge. SHOP REMOVED (owner FINAL 2026-11-27): the name is
  // rendered with equipped stripped, so nameHtml yields the tinted
  // name only — no nameglow, no shop badges (nameHtml itself is
  // untouched: lobby/VS/friends still use it with equipped, and the
  // ring-render suite lifts it verbatim). badgeDot/titleTag/streak
  // stay: wins tier, earned title and win streak are earned, not shop.
  // For me the name slot IS #my-info: it is rendered WITH the name
  // here (ring-render §6 checks .opp-name non-empty on every seat,
  // and the lifted harness never runs renderGame to fill it);
  // renderGame overwrites it with the same content right after the
  // ring rebuild. Team text rides on my line only; opponents show
  // their partnership via the .team-mate tint, not text.
  const nameInner = `${nameHtml({ ...s, equipped: undefined })}${badgeDotHtml(s)}${titleTagHtml(s)}${streakHtml(s)}${s.isBot ? ' 🤖' : ''}${s.afk ? ' <span class="afk-tag">💤</span>' : ''}${isMe && s.team ? ' · Team ' + s.team.toUpperCase() : ''}`;
  const nameSpan = isMe
    ? `<span id="my-info" class="opp-name ring-name">${nameInner}</span>`
    : `<span class="opp-name ring-name">${nameInner}</span>`;
  const r10 = rank != null ? rank % 10 : 0;
  const r100 = rank != null ? rank % 100 : 0;
  const rankLabel = rank != null ? rank + (r10 === 1 && r100 !== 11 ? 'st' : r10 === 2 && r100 !== 12 ? 'nd' : r10 === 3 && r100 !== 13 ? 'rd' : 'th') : '';
  const countN = s.cardCount == null ? 0 : s.cardCount;
  const dx = (opts.x == null ? 0 : opts.x);
  const dy = (opts.y == null ? 0 : opts.y);
  const rxPct = (opts.rxPct != null && isFinite(opts.rxPct)) ? opts.rxPct : 36.5;
  const ryPct = (opts.ryPct != null && isFinite(opts.ryPct)) ? opts.ryPct : 30;
  const cyShiftPct = (opts.cyShiftPct != null && isFinite(opts.cyShiftPct)) ? opts.cyShiftPct : 0;
  const leftPct = (50 + dx * rxPct).toFixed(1);
  const topPct = (50 + dy * ryPct - cyShiftPct).toFixed(1);
  return `
    <div${isMe ? ' id="my-seat"' : ''} class="opp ring-seat${isCurrentEff ? ' current' : ''}${s.connected ? '' : ' disc'}${opts.mate && !isMe ? ' team-mate' : ''}${finished ? ' finished' : ''}${opts.compact ? ' compact' : ''}" data-voice-mark="${s.id}"${s.playerId && !s.isBot ? ` data-player-id="${s.playerId}"` : ''} data-ring-slot="${opts.slot == null ? 0 : opts.slot}" data-dx="${dx}" data-dy="${dy}" style="--dx:${dx}; --dy:${dy}; left:${leftPct}%; top:${topPct}%; transform:translate(-50%, -50%);">
      ${avWrap}
      <span class="ring-labels">${nameSpan}${finished && rank != null ? `<span class="rank-badge" title="Finished #${rank}">${rankLabel}</span>` : ''}<span class="count-badge" data-count="${countN}" title="${esc(s.name || '')} has ${countN} cards">${countN}</span></span>
      ${!finished && g && g.unoSuspect === s.id ? `<button class="catch" data-catch="${s.id}">CATCH!</button>` : ''}
      ${!finished && g && g.unoWindow && g.unoWindow.seatId === s.id ? `<span class="uno-count-chip" data-uno-count>⏱</span>` : ''}
    </div>`;
}

// ------------------------------------------------------------ HARD-FINISH: UNO countdown
// The server owns the 5s UNO-call window; the snapshot carries it as
// game.unoWindow { seatId, endsAt, ms }. A light 100ms tick paints the
// remaining seconds onto my UNO button (conic drain + number) and onto
// the countdown markers on that player's pod / turn-bar entry. State
// indicators only — never a toast.
let unoTickTimer = null;
let unoTickEndsAt = 0;
let unoTickTotal = 5000;
// Write-only-on-change memos for the UNO paint (reset in
// stopUnoTick): the second text changes 5× per window, the conic
// drain changes every tick but only while a window is live (≤5 s).
let lastUnoSec = -1;
let lastUnoBg = '';
function paintUnoCountdown() {
  const left = Math.max(0, unoTickEndsAt - Date.now());
  const sec = Math.ceil(left / 1000);
  // The 100 ms interval only COMPUTES here — every DOM write rides
  // Tick.requestWrite into the single rAF batch (the driver itself
  // stays setInterval(paintUnoCountdown, 100): test/crash-memory.js
  // pins that literal). The class check runs INSIDE the write, at
  // frame time, so a stopUnoTick that lands between compute and
  // paint cannot resurrect a stale 'UNO! N' on the button.
  if (sec !== lastUnoSec) {
    lastUnoSec = sec;
    Tick.requestWrite(() => {
      document.querySelectorAll('[data-uno-count]').forEach((el) => { el.textContent = '⏱ ' + sec; });
      const b = $('btn-uno');
      if (b && b.classList.contains('counting')) b.textContent = 'UNO! ' + sec;
    });
  }
  const b = $('btn-uno');
  if (b && b.classList.contains('counting')) {
    const frac = unoTickTotal > 0 ? left / unoTickTotal : 0;
    const bg = `conic-gradient(rgba(0,0,0,.38) ${(1 - frac) * 360}deg, rgba(0,0,0,0) 0deg), linear-gradient(180deg,#ff5f45,#d21f13)`;
    if (bg !== lastUnoBg) {
      lastUnoBg = bg;
      Tick.requestWrite(() => { const b2 = $('btn-uno'); if (b2 && b2.classList.contains('counting')) b2.style.background = bg; });
    }
  }
  // Window over: stop the driver. (Before, the interval kept
  // painting sec 0 until the next snapshot cleared it; the visible
  // end state is identical — the paints were no-ops after 0 — and
  // the next snapshot still resets the button via stopUnoTick.)
  if (left <= 0 && unoTickTimer) { clearInterval(unoTickTimer); unoTickTimer = null; }
}
function stopUnoTick() {
  if (unoTickTimer) { clearInterval(unoTickTimer); unoTickTimer = null; }
  lastUnoSec = -1;
  lastUnoBg = '';
  const b = $('btn-uno');
  if (b) {
    b.classList.remove('counting');
    b.style.background = '';
    if (b.textContent !== 'UNO!') b.textContent = 'UNO!';
  }
}
function syncUnoCountdown(msg) {
  const uw = msg && msg.game ? msg.game.unoWindow : null;
  if (!uw || !uw.endsAt) { stopUnoTick(); return; }
  unoTickEndsAt = uw.endsAt;
  unoTickTotal = uw.ms || 5000;
  paintUnoCountdown();
  if (!unoTickTimer) unoTickTimer = setInterval(paintUnoCountdown, 100);
}

// The small status line under the table (#game-note): blocked finishes
// and automatic UNO penalties land here (plus voice/sfx) — a single
// quiet line, NOT a stacked event banner.
let gameNoteTimer = null;
function showGameNote(text) {
  const el = $('game-note');
  if (!el || !text) return;
  el.textContent = text;
  if (gameNoteTimer) clearTimeout(gameNoteTimer);
  gameNoteTimer = setTimeout(() => { el.textContent = ''; gameNoteTimer = null; }, 4500);
}

// v5.26.9-DIFF (lag fix #1 — snapshot diffing, ported from agent 21's
// v5.26.6 prototype 21-hand-diff-prototype.md §5, rebased onto
// v5.26.8 b900a09). The prototype's per-card bindHandCard is NOT
// ported: the v5.26.7 leak guard already delegates click/touch ONCE
// from #my-hand and reads handLegal / handHardcore at EVENT time, so
// a reused card can never go stale and a rebuilt card needs no
// binding — listenersBound stays 0 by design (the leak guard, not
// this diff, is what took per-snapshot listeners to zero). What the
// diff removes is the DOM churn: the whole hand, the turn-order bar
// and the discard pile were innerHTML-rebuilt on EVERY snapshot.
// Pattern (same as the v5.26.3 pod fix, lastOppSig): a signature
// guard skips an unchanged section entirely; a changed section gets
// a keyed diff that reuses unchanged elements in place and rebuilds
// only what changed. Counters live on window.__handDiffStats for the
// measurement agent.
function handDiffStats() {
  if (!window.__handDiffStats) window.__handDiffStats = {
    skips: 0, fullRebuilds: 0, diffs: 0, cardsRebuilt: 0, cardsReused: 0,
    cardsRemoved: 0, listenersBound: 0,
    barSkips: 0, barDiffs: 0, pileSkips: 0, pileDiffs: 0,
  };
  return window.__handDiffStats;
}
let lastHandSig = null;
let lastBarSig = null;
let lastPileSig = null;
function handSig(handCards, legal, hardcore, drewCardId, g, roomCode, roundNo) {
  return [
    roomCode || '-', roundNo == null ? '-' : roundNo,
    sortOn ? 's1' : 's0', viewSkin, hardcore ? 'h1' : 'h0',
    fpSettings().colorblind ? 'cb1' : 'cb0',
    g ? (g.isYourTurn ? 't1' : 't0') : 't-', g ? (g.phase || '-') : '-',
    drewCardId || '-',
    handCards.map(c => c.id + ':' + c.color + '/' + c.kind + '/' + (c.value ?? '')
      + ':' + (legal.has(c.id) ? 'P' : 'd')).join(','),
  ].join('|');
}
// Keyed diff for #my-hand: reuse a card whose outerHTML still
// matches (moved into place only if its index changed); rebuild
// only changed cards; drop removed ones. New elements get NO
// listeners — the delegated #my-hand handlers own events (see above).
function renderHandDiff(handCards, legal, hardcore, drewCardId) {
  const st = handDiffStats();
  const handEl = $('my-hand');
  const byId = new Map();
  for (const el of handEl.querySelectorAll('.card')) byId.set(el.dataset.id, el);
  const wanted = new Set(handCards.map(c => c.id));
  let rebuilt = 0, reused = 0;
  handCards.forEach((c, i) => {
    const playable = hardcore ? null : legal.has(c.id);
    const html = cardHtml(c, playable, drewCardId === c.id);
    const old = byId.get(c.id);
    if (old && old.outerHTML === html) {
      reused++;
      if (handEl.children[i] !== old)
        handEl.insertBefore(old, handEl.children[i] || null);
    } else {
      const el = mkElFromHtml(html);
      if (old) {
        // v5.26.10-fixup4: a fan settle in progress survives the
        // rebuild. vwFanStagger adds .vw-fan-in to a live card 380 ms
        // after its draw; the next snapshot's diff would otherwise
        // replace that node with a bare one (its outerHTML no longer
        // matches once the class is on it) and kill the 380 ms settle
        // mid-flight. Carry the class + its angle onto the new node
        // so the settle plays through; vwFanStagger's cleanup (which
        // re-queries by id) still takes it off. .drew-in is NOT
        // carried: re-adding it to a fresh node would replay the
        // draw entrance on every snapshot.
        if (old.classList.contains('vw-fan-in')) {
          el.classList.add('vw-fan-in');
          const rot = old.style.getPropertyValue('--vw-fan-rot');
          if (rot) el.style.setProperty('--vw-fan-rot', rot);
        }
        old.replaceWith(el);
      }
      else handEl.insertBefore(el, handEl.children[i] || null);
      // replaceWith leaves the new card at the OLD card's position —
      // if that is not this card's new index (e.g. a played card
      // shifts the hand while a legality flip rebuilds a survivor),
      // move it into place, exactly like the reuse branch above.
      if (handEl.children[i] !== el)
        handEl.insertBefore(el, handEl.children[i] || null);
      rebuilt++;
    }
  });
  let removed = 0;
  for (const el of [...handEl.querySelectorAll('.card')]) {
    if (!wanted.has(el.dataset.id)) { el.remove(); removed++; }
  }
  st.diffs++;
  st.cardsRebuilt += rebuilt; st.cardsReused += reused; st.cardsRemoved += removed;
}
// Build one element from an HTML string (shared by the bar/pile diffs).
function mkElFromHtml(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstChild;
}

function renderGame(msg) {
  // Pass this snapshot's seat count: the DOM count is the PREVIOUS
  // snapshot's until the ring rebuilds below, so the fit would be
  // one snapshot stale on a join/leave without it.
  // F8 (v5.26.9): one fit per snapshot — see fitGameSceneForSnapshot.
  fitGameSceneForSnapshot(msg.seats.length);
  const g = msg.game;
  const me = msg.seats.find(s => s.isYou);
  const hardcore = !!(msg.room.rules && msg.room.rules.hardcore);
  const isDivision = msg.room.liveKind === 'division';
  // FALLBACK scene (pre-5.2 geometry, restored): opponents dock in
  // one row along the top, the board sits dead-centre, the hand fans
  // along the bottom; the division match clock rides the top bar
  // and all division logic is untouched.
  syncMatchClock();
  if (me && me.cardSkin) viewSkin = me.cardSkin;

  $('game-mode-label').textContent = msg.room.liveKind === 'hardcore'
    ? `💀 Hardcore Match · no hints · stake ${msg.room.bet} · double pot`
    : isDivision
    ? '🏆 Division Match · 1v1 · no stake'
    : msg.room.liveKind === 'ranked'
    ? '🎯 Ranked Match · ELO on the line'
    : msg.room.tournament
      ? '🏆 Tournament Match · winner advances'
      : msg.room.quick
        ? `⚡ Quick Match · stake ${msg.room.bet} · ${potSplitText(msg.seats.length)}`
        : msg.room.liveKind === 'wild'
          ? `🌈 Go Wild — Live · Round ${msg.room.roundNo || 1}`
          : (msg.room.mode === '2v2' ? '👥 Team Mode' : '🎮 Classic') + (hardcore ? ' · 💀 Hardcore' : '') + ` · Round ${msg.room.roundNo || 1}`;

  // v5.26.7 SUNSET BOARD — the ring. Seats are placed by ringSlots()
  // (snapshot order = turn order, rotated so me is slot 0 at
  // bottom-right, walking clockwise; spectators get no rotation).
  // The ring renders EVERY seat — me included, as the slot-0 seat
  // carrying id="my-seat" + #my-avatar + #my-ring — so the
  // innerHTML rebuild below RE-CREATES #my-seat instead of wiping
  // it (the HTML slice moved it inside #opponents; the old code's
  // opponents-only wipe would have deleted it and the my-seat writes
  // below would throw on null). Finished seats stay on the ring,
  // dimmed, with their rank (O6). Rebuild only on structure change
  // (v5.26.3 memory discipline); otherwise patch in place.
  // The signature is ringSig(msg): seat set + order, level tier,
  // turn, connection, team, AFK, UNO suspect/window, equipped
  // crown/frame, rank/finishOrder.
  const ring = ringSlots(msg.seats, me ? me.id : null);
  const oppSig = ringSig(msg);
  // Live fitted felt geometry (fitGameScene ran above with this
  // snapshot's seat count): seat left/top % are computed from the
  // fitted felt half-axes, so seats sit on the felt ellipse instead
  // of the sample fractions. Defaults (36.5/30/0) apply only if the
  // fit produced nothing (e.g. a hidden scene).
  const sceneEl = $('table-scene');
  const sceneW = sceneEl && sceneEl.clientWidth > 0 ? sceneEl.clientWidth : 0;
  const sceneH = sceneEl && sceneEl.clientHeight > 0 ? sceneEl.clientHeight : 0;
  const feltRx = sceneEl ? parseFloat(sceneEl.style.getPropertyValue('--felt-rx')) || 0 : 0;
  const feltRy = sceneEl ? parseFloat(sceneEl.style.getPropertyValue('--felt-ry')) || 0 : 0;
  const cyShift = sceneEl ? parseFloat(sceneEl.style.getPropertyValue('--ring-cy-shift')) || 0 : 0;
  const rxPct = (sceneW > 0 && feltRx > 0) ? (feltRx / sceneW * 100) : 36.5;
  const ryPct = (sceneH > 0 && feltRy > 0) ? (feltRy / sceneH * 100) : 30;
  const cyShiftPct = sceneH > 0 ? (cyShift / sceneH * 100) : 0;
  if (oppSig !== lastOppSig) {
    // Without the HTML slice, a stale #my-area #my-seat shell would
    // duplicate the id once the ring renders its own me-seat.
    // Migrate it away once: #btn-sort moves to #action-row (its new
    // home), the shell itself is dropped — the ring renders me from
    // the snapshot. With the HTML slice applied this is a no-op.
    const legacySeat = document.querySelector('#my-area #my-seat');
    if (legacySeat) {
      const sortBtn = legacySeat.querySelector('#btn-sort');
      if (sortBtn && $('action-row')) $('action-row').appendChild(sortBtn);
      legacySeat.remove();
    }
    const oppEl = $('opponents');
    for (let n = 2; n <= 12; n++) oppEl.classList.remove('ring-n' + n);
    oppEl.classList.add('ring-n' + ring.length);
    oppEl.dataset.seatCount = String(ring.length);
    // Spectators (F6 / edge E2-D1 / ring-render §7): NO #my-seat
    // element at all — the ring renders only the snapshot seats, and
    // the my-seat writes below are all null-guarded, so there is no
    // dead hidden seat to leave behind. (The old hidden placeholder
    // shell was removed for exactly this: it failed E2-D1 and left a
    // #my-seat with no player behind.)
    const ringHtml = ring.map(e => {
      // The mate flag is the plain team equality (edge E1-S3 pins
      // this exact shape); the never-team-mate-me rule lives in
      // ringSeatHtml, which gates the class on !isMe — renderGame
      // must NOT pre-filter it, or the pin above stops matching.
      const s = e.seat;
      return ringSeatHtml(s, msg, {
        slot: e.slot, x: e.x, y: e.y, rxPct, ryPct, cyShiftPct,
        isMe: !!s.isYou,
        mate: !!(me && me.team && s.team && s.team === me.team),
        compact: ring.length > 4,
      });
    }).join('');
    oppEl.innerHTML = ringHtml;
    lastOppSig = oppSig;
  } else {
    patchRingSeats(ring, msg);
  }
  // শেরু ভাই seat layer: reconcile one pet per ring seat (keyed by seatId,
  // #sheru-layer sibling of #opponents — the innerHTML rebuild above must
  // never restart pet animation). leftPct/topPct are read back from the
  // LIVE seat node, not recomputed: on the patch path seat % are stale by
  // design (banner/chat squeeze, resize), and the pet must stay glued to
  // its seat, not to the fresh fit. Formula fallback = ringSeatHtml's
  // (50 + dx*rxPct, 50 + dy*ryPct - cyShiftPct). Pet state is deliberately
  // NOT in ringSig: emotions write to the pet node only. Zone names are
  // the final sheru.css contract (side encoded in the zone; 9-12p side
  // tuck comes from the layer's ring-n classes, not the zone).
  if (window.Sheru && Sheru.syncSeats) {
    try {
      const finishOrder = (g && Array.isArray(g.finishOrder)) ? g.finishOrder : [];
      const posBySeat = {};
      document.querySelectorAll('#opponents .opp[data-voice-mark]').forEach(el => {
        posBySeat[el.dataset.voiceMark] = el.style;
      });
      const zoneOf = (dx, dy) => dy > 1
        ? (Math.abs(dx) <= 0.4 ? 'bottom-centre' : dx < 0 ? 'bottom-left' : 'bottom-right')
        : dy < -1.2
        ? (Math.abs(dx) <= 0.4 ? 'top-centre' : dx < 0 ? 'top-left' : 'top-right')
        : (dx < 0 ? 'side-left' : 'side-right');
      const ringSeats = ring.map(e => {
        const s = e.seat;
        const st = posBySeat[s.id];
        return {
          seatId: s.id,
          leftPct: st && st.left ? parseFloat(st.left) : +(50 + e.x * rxPct).toFixed(1),
          topPct: st && st.top ? parseFloat(st.top) : +(50 + e.y * ryPct - cyShiftPct).toFixed(1),
          zone: zoneOf(e.x, e.y),
          wins: s.wins == null ? null : s.wins,
          isYou: !!s.isYou,
          dimmed: !s.connected || finishOrder.indexOf(s.id) >= 0,
        };
      });
      Sheru.syncSeats(ringSeats, {
        count: ring.length,
        squeezed: sceneH > 0 && sceneH < 330,
      });
    } catch (err) { /* a pet must never take a render down with it */ }
  }
  paintTurnOrderBar(msg);
  document.querySelectorAll('[data-catch]').forEach(b => b.onclick = () => send({ type: 'catch_uno', targetSeatId: b.dataset.catch }));
  // Fix 1: tapping a human opponent's pod opens their player card.
  // A8 pins the exact selector '.opp[data-player-id]' (a
  // :not(#my-seat) suffix breaks the substring match), so the
  // my-seat exclusion is an early return inside the handler instead.
  // #my-seat carries data-player-id too (H5: profile tap +
  // equippedForEl playerId path) — its own avatar opens my profile
  // via the boot binding, re-bound below after each ring rebuild.
  document.querySelectorAll('.opp[data-player-id]').forEach(el => {
    if (el.id === 'my-seat') return;
    el.onclick = (e) => { if (e.target.closest('[data-catch]')) return; openPlayerProfile(Number(el.dataset.playerId)); };
  });

  // piles — the top card rests at its own slight tilt; during the round
  // intro the flip stays hidden until the deal completes
  // Shop REMOVED (v5.26.7): no equipped cardback on the draw pile,
  // no host table theme — the plain skin always applies.
  const drawPileEl = $('draw-pile');
  drawPileEl.className = 'card back skin-' + viewSkin;
  delete drawPileEl.dataset.cardback;
  delete document.body.dataset.shopTabletheme;
  paintDiscardPile(g, msg);
  $('discard-pile').style.visibility = introState ? 'hidden' : '';
  $('draw-count').textContent = g ? g.drawPileCount + ' cards' : '';
  const ci = $('color-indicator');
  if (g && g.currentColor) { ci.style.background = 'var(--' + g.currentColor + ')'; ci.textContent = COLOR_NAMES[g.currentColor]; }
  else { ci.style.background = '#444'; ci.textContent = 'Pick'; }

  // banners
  const current = msg.seats.find(s => s.isCurrent);
  let bannerText = !g ? '' :
    g.phase === 'firstColor' ? (g.youMustPickColor ? 'You flipped a Wild — pick the starting color!' : 'Waiting for the starting color…') :
    g.isYourTurn ? 'Your turn!' : (current ? current.name + "'s turn…" : '');
  // Two winners: the rank-1 finisher sits out while the round plays
  // on — say so clearly instead of showing them someone else's turn.
  const myFinishRank = g && Array.isArray(g.finishOrder) ? g.finishOrder.indexOf(msg.you.seatId) : -1;
  if (g && g.phase === 'playing' && myFinishRank === 0) {
    bannerText = '🏆 আপনি ১ম হয়েছেন! বাকিদের খেলা চলছে…';
  } else if (g && g.phase === 'playing' && myFinishRank === 1) {
    bannerText = '🥈 আপনি ২য় হয়েছেন!';
  }
  $('turn-banner').textContent = bannerText;
  $('pending-banner').textContent = g && g.pendingDraw > 0
    ? (g.isYourTurn
        ? `You owe ${g.pendingDraw} cards — stack a ${g.pendingKind === 'draw2' ? '+2 or +4' : '+4'} or take them`
        : `${current ? current.name : 'Next player'} owes ${g.pendingDraw} cards`)
    : '';

  // actions
  $('btn-pass').classList.toggle('hidden', !(g && g.isYourTurn && g.drewCardId));
  const unoBtn = $('btn-uno');
  unoBtn.classList.toggle('armed', unoArmed);
  unoBtn.classList.toggle('pulse', !!(g && ((me && g.yourHand.length === 2 && g.isYourTurn) || g.unoSuspect === (me && me.id))));
  unoBtn.classList.toggle('counting', !!(g && g.unoWindow && me && g.unoWindow.seatId === me.id));

  // my seat: the turn ring around my own avatar. The ring's slot-0
  // seat carries id="my-seat" (rendered by ringSeatHtml above, or
  // the static shell on first paint); #my-info is its name line.
  // NO score/pts line on my seat (friendroom governs over plan
  // §5.5's aside): the count badge is the only number. Guarded:
  // a spectator snapshot has no me-seat in the ring at all (F6).
  const myInfoEl = $('my-info');
  if (myInfoEl) myInfoEl.innerHTML = me ? `${nameHtml({ ...me, equipped: undefined })}${badgeDotHtml(me)}${titleTagHtml(me)}${streakHtml(me)}${me.afk ? ' · <span class="afk-tag">💤</span>' : ''}${me.team ? ' · Team ' + me.team.toUpperCase() : ''}` : '';
  // HOLE 2 — own in-game seat avatar: applyFxInner paints #my-avatar
  // per snapshot only, so a level-up landing between snapshots left
  // it stale until the next snapshot. Repaint it on every renderGame
  // (the refresh re-runs renderGame with the freshly stamped seats)
  // with the same two calls as applyFxInner — idempotent once the
  // frame wrap exists (paintLevelFrame only swaps img/badge on a
  // tier change). Base class keeps 'avatar' (hook B5: the seat must
  // contain .lvl-frame-wrap AND an .avatar; paintAvatarEl rebuilds
  // the class list, so the class has to ride in the base).
  // Size 'sm' keeps the SVG frame twin (v5.26.3 MEMORY) instead of
  // the 1024px PNG the old 'md' wrap decoded. noShop: the ring shows
  // no shop frame class (shop removed, owner FINAL 2026-11-27).
  if (me) { paintAvatarEl($('my-avatar'), 'my-avatar avatar av', me, msg.seats.indexOf(me), { noShop: true }); paintLevelFrame($('my-avatar'), me, 'sm'); }
  const myRingEl = $('my-ring');
  if (myRingEl) myRingEl.classList.toggle('hidden', !(g && me && me.isCurrent));
  // v5.26.7: a ring rebuild recreates #my-avatar, so the boot-time
  // $('my-avatar').onclick = openProfile binding is lost with it —
  // rebind here, after the paint above (paintLevelFrame's wrap
  // replaces the element, so the lookup must come after it).
  const myAvEl = $('my-avatar');
  if (myAvEl) myAvEl.onclick = openProfile;
  // Spectating (Phase 1): the table renders, my controls hide.
  const spectating = !!(msg.you && msg.you.spectator);
  $('view-game').classList.toggle('spectating', spectating);
  if (spectating && myInfoEl) myInfoEl.innerHTML = '👀 Watching — sit back and enjoy!';
  // draw hint: my turn, nothing playable, nothing drawn yet -> I must
  // draw (or take the pending pile). The finger points at the pile.
  const mustDraw = !!(g && g.isYourTurn && !introState && g.legalCardIds.length === 0 && !g.drewCardId);
  $('draw-hint').classList.toggle('hidden', !mustDraw);
  $('draw-pile').classList.toggle('hint-pulse', mustDraw);

  // my hand — rendered in server order, or sorted by color/value when
  // the Sort toggle is on (render order only; plays use card ids).
  // HARDCORE (Build 4): no playable highlights and no dimming — every
  // card looks the same, and a tap simply attempts the play (the
  // server still rejects illegal cards, but nothing hints at them).
  if (g) {
    const legal = new Set(g.legalCardIds);
    const handCards = sortOn ? g.yourHand.slice().sort(cardSort) : g.yourHand.slice();
    // LEAK-GUARD (v5.26.7, lag fix #2 — addendum 3): NO per-card
    // listeners here any more. The hand's click / touchstart /
    // touchend are delegated ONCE from #my-hand (see the sort-toggle
    // block); this snapshot only refreshes the legality set the
    // delegated handlers read. (The old code attached onclick +
    // 2 addEventListener per card per snapshot: +3 listeners/card/
    // snapshot, 86 → 1,340 in one game, never removed.)
    // v5.26.9-DIFF (lag fix #1): refresh the delegated legality set
    // on EVERY render — including a signature-skipped one — then
    // guard/diff the hand instead of rebuilding it (helpers above
    // renderGame). The deal intro bypasses guard + diff with a full
    // rebuild, exactly as before: the intro mutates intro-hidden
    // classes per frame, so a guard would freeze the reveal.
    handLegal = legal;
    handHardcore = hardcore;
    const st = handDiffStats();
    const sig = handSig(handCards, legal, hardcore, g.drewCardId, g, msg.room && msg.room.code, msg.room && msg.room.roundNo);
    if (introState) {
      $('my-hand').innerHTML = handCards.map(c => cardHtml(c, hardcore ? null : legal.has(c.id), g.drewCardId === c.id)).join('');
      st.fullRebuilds++;
      st.cardsRebuilt += handCards.length;
      lastHandSig = null;
    } else if (sig === lastHandSig) {
      st.skips++;
    } else {
      renderHandDiff(handCards, legal, hardcore, g.drewCardId);
      lastHandSig = sig;
    }
    if (g.isYourTurn && !wasYourTurn) buzz(35);
    wasYourTurn = !!g.isYourTurn;
    // during the intro, my cards stay face-down until their deal flight lands
    if (introState) {
      document.querySelectorAll('#my-hand .card').forEach((el, i) => {
        if (i >= introState.revealedMe) el.classList.add('intro-hidden');
      });
    }
    // v5.26.9-DIFF: the top-of-render fit sized the fan for the
    // PREVIOUS hand (the DOM still showed it); re-fit the fan width
    // for the hand just rendered — one fresh measure, only when the
    // card count actually changed (see fitHandWidth, by fitGameScene).
    fitHandWidth();
  }
  syncUnoCountdown(msg);
  startTimerBar(g);
}

// ------------------------------------------------------------ turn-order bar
// (owner-approved design, 2026-11-24 — build turn-order-bar-1): a
// slim strip under the timer bar listing every ACTIVE player in
// turn order, starting from whoever plays NOW and following the
// live direction — the answer to "কার পরে কে" at a glance. It is
// recomputed from the snapshot on every render, stepping exactly
// like the engine's advance(): over active seats only, so a player
// who already finished (two-winners rounds) drops out of the row,
// a Reverse re-sorts the row and flips the arrows, and a Skip
// never shows because the snapshot's current seat already sits
// past the skipped player. A persistent UI row — never a toast.
function turnOrderSeats(msg) {
  const g = msg.game;
  if (!g || !Array.isArray(msg.seats)) return [];
  const seats = msg.seats;
  const cur = seats.findIndex(s => s.isCurrent);
  if (cur < 0) return [];
  const finished = new Set(Array.isArray(g.finishOrder) ? g.finishOrder : []);
  const dir = g.direction < 0 ? -1 : 1;
  const n = seats.length;
  const order = [];
  for (let k = 0; k < n; k++) {
    const s = seats[(((cur + dir * k) % n) + n) % n];
    if (s && !finished.has(s.id)) order.push(s);
  }
  return order;
}

// F8 (v5.26.9): the turn-order bar rebuilt its innerHTML on EVERY
// snapshot (~70-110 nodes incl. avatar <img>s, re-decoding the SVG
// frames each time) even when nothing about the order changed.
// Signature-guard it: rebuild only when the rendered content would
// differ — seat order + names + photos + levels, direction, phase,
// UNO window. The signature covers everything avatarHtml renders
// for a 'sm' entry (photo or avatar index, level frame tier), so a
// stale bar is impossible without a signature change. The room-code
// label is set before the guard (it is a sibling, not part of the
// bar's innerHTML).
let lastTobSig = null;
function tobSig(order, g) {
  const parts = [g.direction < 0 ? 'L' : 'R', g.phase || '', (g.unoWindow && g.unoWindow.seatId) || ''];
  for (const s of order) {
    const lvl = s.level != null ? s.level : levelForPlayerId(s.playerId);
    const face = s.photo ? ('p' + s.photo.length + ':' + String(s.photo).slice(-12)) : ('a' + (s.avatar != null ? s.avatar : ''));
    parts.push(s.id + ':' + (s.name || '') + ':' + (lvl != null ? lvl : '') + ':' + face);
  }
  return parts.join('|');
}

function paintTurnOrderBar(msg) {
  // v5.26.7: the title row (HTML slice) carries #room-code-label as a
  // SIBLING of this bar — never inside it, because this function
  // replaces the bar's innerHTML every snapshot. Set it here, before
  // the early return, so the room code shows even with <2 players.
  const roomCodeEl = $('room-code-label');
  if (roomCodeEl) roomCodeEl.textContent = (msg && msg.room && msg.room.code) ? `ROOM ${msg.room.code}` : '';
  const bar = $('turn-order-bar');
  if (!bar) return;
  const g = msg.game;
  const order = g && g.phase !== 'finished' ? turnOrderSeats(msg) : [];
  const st = handDiffStats();
  // v5.26.9-DIFF (lag fix #1): the bar was innerHTML-rebuilt on
  // every snapshot. Signature-guard it (desired HTML + size class +
  // hidden state); on change, keyed-diff the entries instead of
  // rebuilding the row.
  // F8 (v5.26.9): cheap pre-guard — tobSig (ids + direction + UNO
  // seat + level/face) is a fraction of the full-HTML signature, so
  // an unchanged order skips building the entries HTML at all. The
  // full-signature guard below stays as the backstop. Only for 2+
  // players: the <2 branch below owns the hide, and it resets
  // lastTobSig so a later return to 2+ can never false-skip past a
  // bar that was hidden and emptied.
  if (order.length >= 2) {
    const tobSignature = tobSig(order, g);
    if (tobSignature === lastTobSig) { st.barSkips++; return; }
    lastTobSig = tobSignature;
  }
  if (order.length < 2) {
    lastTobSig = '∅'; // bar was hidden+emptied — never false-skip on return to 2+
    if (lastBarSig === 'H') { st.barSkips++; return; }
    lastBarSig = 'H';
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  const arrow = `<span class="tob-arrow">${g.direction < 0 ? '←' : '→'}</span>`;
  const entries = order.map((s, i) => {
    const tag = i === 0 ? '<span class="tob-tag now">এখন</span>'
      : i === 1 ? '<span class="tob-tag next">এরপর</span>'
        : '<span class="tob-tag"></span>';
    const cls = i === 0 ? 'tob-entry cur' : i === 1 ? 'tob-entry nxt' : 'tob-entry';
    const unoMark = g.unoWindow && g.unoWindow.seatId === s.id ? '<span class="tob-uno" data-uno-count>⏱</span>' : '';
    return `<div class="${cls}" data-seat="${esc(s.id)}">${tag}<span class="tob-face">${avatarHtml(s, msg.seats.indexOf(s), undefined, 'sm', { noShop: true })}</span><span class="tob-name">${esc(s.name || '')}</span>${unoMark}</div>`;
  });
  const cls = order.length >= 10 ? 'crowd' : order.length >= 5 ? 'many' : '';
  const html = entries.join(arrow);
  const sig = 'V|' + cls + '|' + html;
  if (sig === lastBarSig) { st.barSkips++; return; }
  lastBarSig = sig;
  st.barDiffs++;
  // Keyed diff (same pattern as the hand): reuse an entry whose
  // desired HTML still matches. Reuse is decided by the stored
  // signature, not live outerHTML — the 100ms UNO tick rewrites the
  // [data-uno-count] textContent in place, so a reused entry keeps
  // its ticking countdown instead of resetting to ⏱.
  const seq = [];
  entries.forEach((h, i) => {
    seq.push({ key: 'e:' + order[i].id, html: h });
    if (i < entries.length - 1) seq.push({ key: 'a:' + i, html: arrow });
  });
  const wanted = new Set(seq.map(x => x.key));
  const byKey = new Map();
  for (const el of bar.children) if (el.dataset.tobKey) byKey.set(el.dataset.tobKey, el);
  seq.forEach((item, j) => {
    const old = byKey.get(item.key);
    if (old && old._tobSig === item.html) {
      if (bar.children[j] !== old) bar.insertBefore(old, bar.children[j] || null);
    } else {
      const el = mkElFromHtml(item.html);
      el.dataset.tobKey = item.key;
      el._tobSig = item.html;
      if (old) old.replaceWith(el);
      else bar.insertBefore(el, bar.children[j] || null);
      // replaceWith leaves the new entry at the old entry's position
      // — move it into place when the order also rotated (see the
      // same note in renderHandDiff).
      if (bar.children[j] !== el) bar.insertBefore(el, bar.children[j] || null);
    }
  });
  for (const el of [...bar.children]) if (!wanted.has(el.dataset.tobKey)) el.remove();
  bar.className = cls;
}

// Table V2: the 10-minute Division match clock (top-left chip). The
// deadline rides the snapshot (room.matchEndsAt); a light interval
// keeps the seconds honest between snapshots.
let matchClockTimer = null;
// Write-only-on-change memos for the clock paint (reset in
// leaveRoom): the text only changes once a second, so the 500 ms
// driver writes at most once a second.
let lastMatchClockText = '';
let lastMatchClockShow = false;
let lastMatchClockLow = false;
function paintMatchClock() {
  const el = $('match-clock');
  if (!el) return;
  const show = !!(snap && snap.room.liveKind === 'division' && snap.room.matchEndsAt && snap.room.status === 'playing');
  const left = show ? Math.max(0, snap.room.matchEndsAt - Date.now()) : 0;
  const m = Math.floor(left / 60000);
  const sec = Math.floor((left % 60000) / 1000);
  const text = '⏱ ' + m + ':' + String(sec).padStart(2, '0');
  const low = show && left < 60000;
  // The 500 ms driver only COMPUTES here — the write rides
  // Tick.requestWrite into the single rAF batch, and only when
  // show/text/low actually changed (the driver itself stays
  // setInterval(paintMatchClock, 500): test/crash-memory.js pins
  // that literal). Stale-write safe: a snapshot that lands between
  // compute and paint enqueues a fresher write behind this one, so
  // the last write applied is always the newest value.
  if (text !== lastMatchClockText || show !== lastMatchClockShow || low !== lastMatchClockLow) {
    lastMatchClockText = text; lastMatchClockShow = show; lastMatchClockLow = low;
    Tick.requestWrite(() => {
      const el2 = $('match-clock');
      if (!el2) return;
      el2.classList.toggle('hidden', !show);
      if (!show) return;
      el2.textContent = text;
      el2.classList.toggle('clock-low', low);
    });
  }
}
function syncMatchClock() {
  paintMatchClock();
  const active = !!(snap && snap.room.liveKind === 'division' && snap.room.status === 'playing');
  if (active && !matchClockTimer) matchClockTimer = setInterval(paintMatchClock, 500);
  if (!active && matchClockTimer) { clearInterval(matchClockTimer); matchClockTimer = null; paintMatchClock(); }
}

function cardSort(a, b) {
  const order = { red: 0, yellow: 1, green: 2, blue: 3, wild: 4 };
  if (order[a.color] !== order[b.color]) return order[a.color] - order[b.color];
  return (a.value ?? 99) - (b.value ?? 99);
}

// Card Sort toggle (Phase 1): persisted, default OFF. Sorting changes
// only the render order of my hand — never the cards themselves.
let sortOn = localStorage.getItem('uno-adda-sort') === '1';
function paintSortBtn() { const b = $('btn-sort'); if (b) b.textContent = '⇅ Sort: ' + (sortOn ? 'On' : 'Off'); }
$('btn-sort').onclick = () => {
  sortOn = !sortOn;
  localStorage.setItem('uno-adda-sort', sortOn ? '1' : '0');
  paintSortBtn();
  if (snap) renderGame(snap);
  sfx('click');
};
paintSortBtn();

// LEAK-GUARD (v5.26.7, lag fix #2 — addendum 3, listener leak):
// the hand used to get 3 listeners per card (onclick + touchstart +
// touchend) re-attached on EVERY snapshot — net listeners 86 → 1,340
// in one game, 0 removeEventListener ever, G2 starting at 1,363.
// The three listeners below attach ONCE to #my-hand and delegate via
// .card; renderGame only refreshes the per-snapshot legality set
// (handLegal / handHardcore). #my-hand itself is never replaced
// (renderGame only sets its innerHTML), so these bindings survive
// every snapshot and no listener is ever (re-)attached per snapshot.
// Semantics identical to the old per-card handlers: click plays (or
// shakes) the card; a firm swipe up (>48 px) plays it via the same
// path, guarded by the same 400 ms swipe guard.
let handLegal = new Set();
let handHardcore = false;
let handSwipe = null; // { y, id, el } — the card a swipe started on
const handEl = $('my-hand');
if (handEl) {
  handEl.addEventListener('click', (e) => {
    const cardEl = e.target && e.target.closest ? e.target.closest('.card') : null;
    if (!cardEl || !cardEl.dataset.id) return;
    if (Date.now() < swipeGuardUntil) return; // a swipe just played it
    handHardcore ? onHardcoreTap(cardEl, cardEl.dataset.id) : onCardTap(cardEl, cardEl.dataset.id, handLegal.has(cardEl.dataset.id));
  });
  handEl.addEventListener('touchstart', (ev) => {
    const cardEl = ev.target && ev.target.closest ? ev.target.closest('.card') : null;
    if (!cardEl || !cardEl.dataset.id) return;
    handSwipe = { y: ev.touches && ev.touches[0] ? ev.touches[0].clientY : null, id: cardEl.dataset.id, el: cardEl };
  }, { passive: true });
  handEl.addEventListener('touchend', (ev) => {
    if (!handSwipe || handSwipe.y == null) return;
    const s = handSwipe; handSwipe = null;
    const endY = ev.changedTouches && ev.changedTouches[0] ? ev.changedTouches[0].clientY : s.y;
    if (s.y - endY > 48) {
      swipeGuardUntil = Date.now() + 400;
      handHardcore ? onHardcoreTap(s.el, s.id) : onCardTap(s.el, s.id, handLegal.has(s.id));
    }
  }, { passive: true });
}

// Classic card back (5.2): black face, tilted red oval, our own
// UNO ADDA wordmark inside it — never the UNO logo. One builder so
// the draw pile, flights, round intro and replay all show one back.
function backInner() {
  return '<span class="back-oval"><span class="back-word">UNO<br>ADDA</span></span>';
}
function backCardHtml(skin) {
  return `<div class="card back skin-${skin || viewSkin}">${backInner()}</div>`;
}

function backsHtml(n, skin) {
  let out = '';
  for (let i = 0; i < n; i++) out += backCardHtml(skin);
  return out || '<div class="muted">no cards</div>';
}

function cardHtml(card, playable, isDrew, extraClass) {
  const label = cardLabel(card);
  const cls = ['card', card.color, 'skin-' + viewSkin];
  if (playable === true) cls.push('playable');
  if (playable === false && snap && snap.game) cls.push('dim');
  if (isDrew) cls.push('drew');
  if (extraClass) cls.push(extraClass);
  // Classic face (5.2): corner indices + one tilted oval; wilds put
  // the 4 colour blocks INSIDE the white oval (corners read W / +4).
  const corner = card.kind === 'wild' ? 'W' : label;
  // Build 5 colourblind support: a per-colour SHAPE marker so colour
  // is never the only signal (red ●, blue ▲, green ■, yellow ◆, wild ★).
  const cbMark = fpSettings().colorblind
    ? `<span class="cb-mark">${{ red: '●', blue: '▲', green: '■', yellow: '◆', wild: '★' }[card.color] || ''}</span>`
    : '';
  const inner = (card.color === 'wild'
    ? `<span class="corner tl">${corner}</span><span class="oval"><span class="quad"><i></i><i></i><i></i><i></i></span></span><span class="corner br">${corner}</span>`
    : `<span class="corner tl">${label}</span><span class="oval"><span class="big">${label}</span></span><span class="corner br">${label}</span>`) + cbMark;
  return `<div class="${cls.join(' ')}" data-id="${card.id}" data-kind="${card.kind}">${inner}</div>`;
}
function cardLabel(card) {
  switch (card.kind) {
    case 'number': return String(card.value);
    case 'skip': return '⊘';
    case 'reverse': return '⇋';
    case 'draw2': return '+2';
    case 'wild': return 'WILD';
    case 'wild4': return '+4';
    default: return '?';
  }
}

function onCardTap(el, cardId, playable) {
  if (introState) return; // the shuffle/deal intro owns the table
  if (!snap || !snap.game) return;
  if (!playable) { invalidFeedback(el, cardId); return; }
  const card = snap.game.yourHand.find(c => c.id === cardId);
  if (card && card.color === 'wild') { pendingWildCard = cardId; openColorPicker('wild'); return; }
  doPlay(cardId, undefined);
}

// Hardcore tap (Build 4): no legality knowledge is shown or used —
// the tap attempts the play and the server's verdict is the only
// feedback. Wilds still need their color picker.
function onHardcoreTap(el, cardId) {
  if (introState) return;
  if (!snap || !snap.game) return;
  if (!snap.game.isYourTurn) { toast('আপনার পালা নয়'); return; }
  const card = snap.game.yourHand.find(c => c.id === cardId);
  if (card && card.color === 'wild') { pendingWildCard = cardId; openColorPicker('wild'); return; }
  doPlay(cardId, undefined);
}

// Invalid-card feedback: shake the tapped card and float a Bengali hint
// near the hand explaining WHY it cannot be played, derived from the
// snapshot (turn, pending draw and its led kind, the just-drawn card).
let handHintTimer = null;
function invalidReason(cardId) {
  const g = snap && snap.game;
  if (!g) return 'রঙ বা নম্বর মিলছে না';
  if (!g.isYourTurn) return 'আপনার পালা নয়';
  if (g.pendingDraw > 0) {
    if (g.pendingKind === 'wild4') return '+4 মারতে হবে';
    return 'আগে ড্র কার্ড মারুন বা কার্ড তুলুন';
  }
  if (g.drewCardId && cardId !== g.drewCardId) return 'শুধু তোলা কার্ডটাই খেলতে পারবেন, নাহলে Pass করুন';
  return 'রঙ বা নম্বর মিলছে না';
}
function invalidFeedback(el, cardId) {
  if (el) {
    el.classList.remove('shake');
    void el.offsetWidth;
    el.classList.add('shake');
  }
  const hint = $('hand-hint');
  hint.textContent = invalidReason(cardId);
  hint.classList.remove('hidden');
  if (handHintTimer) clearTimeout(handHintTimer);
  handHintTimer = setTimeout(() => hint.classList.add('hidden'), 2200);
  sfx('skip');
}
function doPlay(cardId, chosenColor) {
  send({ type: 'play_card', cardId, chosenColor, callUno: unoArmed });
  unoArmed = false;
}

$('draw-pile').onclick = () => { if (!introState && snap && snap.game && snap.game.isYourTurn) send({ type: 'draw_card' }); };
$('btn-pass').onclick = () => { if (!introState) send({ type: 'pass' }); };
$('btn-uno').onclick = () => {
  if (introState) return;
  unoArmed = true;
  send({ type: 'call_uno' });
  // v5.26.10 UNO burst (local call): instant feedback on MY seat — the
  // server confirms the same call a moment later via uno_called, which
  // restarts this burst instead of stacking. Guard mirrors the server's
  // applyCallUno acceptance (exactly 1 card in hand).
  if (snap && snap.you && snap.game && snap.game.yourHand && snap.game.yourHand.length === 1) vwUnoBurst(seatHostEl(snap.you.seatId));
  if (window.Sheru && snap && snap.you) { try { window.Sheru.noteLocalUno(snap.you.seatId); } catch {} } // শেরু ভাই instant UNO; S3 suppresses the server echo
  toast('UNO declared!');
  renderGame(snap);
};

// ------------------------------------------------------------ color picker
function openColorPicker(purpose) {
  // Feature-picks setting: confirm before playing a big card
  // (Wild / +4) — only for the wild-play flow, not the round-start
  // first-card colour pick.
  if (purpose === 'wild' && typeof fpConfirmBig === 'function' && fpConfirmBig()) {
    const card = pendingWildCard && snap && snap.game
      ? snap.game.yourHand.find(c => c.id === pendingWildCard) : null;
    fpAskConfirm(
      card && card.kind === 'wild4' ? 'Wild +4 খেলবেন?' : 'Wild কার্ড খেলবেন?',
      'এই বড় কার্ডটি খেলতে চান তো? রঙ বাছাইয়ের আগে একবার নিশ্চিত করুন।',
      () => { colorPurpose = purpose; $('color-modal').classList.remove('hidden'); },
      () => { pendingWildCard = null; }
    );
    return;
  }
  colorPurpose = purpose;
  $('color-modal').classList.remove('hidden');
}
document.querySelectorAll('.color-btn').forEach(b => b.onclick = () => {
  $('color-modal').classList.add('hidden');
  if (introState) return;
  if (colorPurpose === 'first') send({ type: 'pick_color', color: b.dataset.color });
  else if (pendingWildCard) { doPlay(pendingWildCard, b.dataset.color); pendingWildCard = null; }
});

// ------------------------------------------------------------ round end
// শেরু ভাই round-end strip: the WINNER's pet celebrating above the podium,
// keyed to lastRound.winnerSeatId (NOT podium rank-1 — podium ranks by
// total score). Humans only; hidden on draw / bot winner. Seat id is the
// petHtml key so the win emotion from game events lands on this node.
// Idempotent: the pop animation class is only (re)applied when the round
// key changes, so level-refresh / XP-landing repaints never restart it.
function paintEndSheru(msg) {
  const box = $('end-sheru');
  if (!box) return;
  try {
    const lr = msg && msg.lastRound;
    const seats = (msg && msg.seats) || [];
    const winner = lr && !lr.draw ? seats.find(s => s.id === lr.winnerSeatId) : null;
    const winner2 = lr && lr.winner2SeatId ? seats.find(s => s.id === lr.winner2SeatId) : null;
    const humans = [winner, winner2].filter(s => s && !s.isBot);
    if (!window.Sheru || !humans.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      delete box.dataset.roundKey;
      return;
    }
    const winsOf = (s) => (s.wins != null ? s.wins
      : (s.isYou && account ? account.wins : 0));
    const roundKey = (msg.room ? msg.room.code : '') + '|' + (msg.room ? msg.room.roundNo : '');
    const paintKey = roundKey + '|' + humans.map(s => s.id + ':' + winsOf(s)).join(',');
    if (box.dataset.paintKey === paintKey && !box.classList.contains('hidden')) return;
    const firstPaint = box.dataset.roundKey !== roundKey;
    box.dataset.roundKey = roundKey;
    box.dataset.paintKey = paintKey;
    box.innerHTML = humans.map((s, i) =>
      '<span class="sheru-celebrate-one">' +
      window.Sheru.petHtml(s.id, winsOf(s), i === 0 ? 'profile' : 'seat') +
      '<span class="sheru-celebrate-text">' +
      (i === 0 ? 'শেরু ভাই খুশি! 🎉' : 'শেরু ভাইও খুশি! 🎉') +
      ' <span class="muted">' + esc(s.name) + '</span></span></span>'
    ).join('');
    box.classList.remove('hidden');
    box.classList.toggle('sheru-pop', firstPaint);
  } catch {
    box.classList.add('hidden');
    box.innerHTML = '';
  }
}
function renderEnd(msg) {
  if (window.FX) window.FX.playTransition('table-results');
  syncUnoCountdown(msg); // round over — every UNO window is cancelled
  const lr = msg.lastRound;
  if (!lr) return;
  const winner = msg.seats.find(s => s.id === lr.winnerSeatId);
  const winner2 = lr.winner2SeatId ? msg.seats.find(s => s.id === lr.winner2SeatId) : null;
  const twoWinners = !!(winner && winner2);
  const isQuick = !!msg.room.quick;
  $('end-title').textContent = msg.room.liveKind === 'division'
    ? (lr.draw ? '🤝 ড্র হয়েছে!' : winner ? `🏆 ${winner.name} wins the Division match!` : 'Division match over')
    : twoWinners ? `🏆 ${winner.name} ১ম · ${winner2.name} ২য় — দুজনেই জয়ী!`
    : winner ? `🏆 ${winner.name} wins the round!` : 'Round over';
  const mw = msg.matchWinnerSeatId && msg.seats.find(s => s.id === msg.matchWinnerSeatId);
  $('end-match').textContent = msg.room.liveKind === 'division'
    ? (lr.draw ? '⏱ সময় শেষ — দুজনের হাতের মান সমান, তাই ড্র। পয়েন্ট/রেটিং আপডেট হয়েছে।' : '🏆 Division ম্যাচ শেষ — পয়েন্ট/রেটিং আপডেট হয়েছে। Division স্ক্রিনে দেখুন!')
    : isQuick
    ? (twoWinners ? '⚡ Quick Match — single round, pot split 60/40 between the two winners.' : '⚡ Quick Match — single round, winner takes the pot.')
    : mw ? `🎉 ${mw.name} reached 500 and wins the match! Scores keep counting if you play on.` : `Round points: +${lr.teamPoints}`;
  $('end-table').innerHTML = '<tr><th>Player</th><th>Leftover cards</th><th>Total score</th></tr>' +
    msg.seats.map(s => `<tr><td>${esc(s.name)}${s.isYou ? ' (you)' : ''}</td><td>${lr.breakdown[s.id] ?? 0} pts</td><td>${s.score}</td></tr>`).join('');
  // Trophy Podium (Design picks 5.4): the top three by total score
  // stand on pedestals — silver left, gold centre (tallest), bronze
  // right. Pure presentation; the table below keeps every player.
  // Trophy Podium (Design picks 5.4): painted by paintEndPodium
  // (below) so the level refresh can repaint it in place once the
  // fresh levels land — see refreshLevelFrames.
  paintEndPodium(msg);
  paintEndSheru(msg); // শেরু ভাই winner strip (winnerSeatId-keyed)
  const isHost = msg.you.seatId === msg.room.hostSeatId;
  const isLive = !!msg.room.liveKind;
  $('btn-again').classList.toggle('hidden', !isHost || isQuick || isLive);
  $('end-wait').classList.toggle('hidden', isHost || isQuick || isLive);
  $('btn-quick-again').classList.toggle('hidden', !(isQuick || isLive));
  // Rematch (Phase 1): friend rooms + bot games. Everyone human votes;
  // the server resets to a fresh match when the last vote lands.
  const remBtn = $('btn-rematch');
  const remStat = $('rematch-status');
  const showRematch = !isQuick && !isLive && !!msg.rematch;
  remBtn.classList.toggle('hidden', !showRematch);
  remStat.classList.toggle('hidden', !showRematch);
  if (showRematch) {
    const votes = msg.rematch.votes || [];
    const iVoted = votes.includes(msg.you.seatId);
    remBtn.disabled = iVoted;
    remBtn.textContent = iVoted ? '↻ Rematch — you voted ✓' : '↻ Rematch — fresh match';
    remStat.textContent = 'Rematch: ' + msg.seats.filter(s => !s.isBot)
      .map(s => (votes.includes(s.id) ? '✓ ' + s.name + ' ready for rematch' : '… ' + s.name)).join(' · ');
  }
  $('btn-exit').textContent = isQuick ? 'Lobby' : 'Back to Home';
  // Match scorecard: cumulative per-player counters for the whole
  // match (for Quick this IS the match; for multi-round games the line
  // under the table breaks out this round alone). Painted by
  // paintEndScorecard (below) so the level refresh can repaint it in
  // place once the fresh levels land — see refreshLevelFrames.
  const sc = $('end-scorecard');
  if (sc) paintEndScorecard(msg);
  const pay = $('end-payout');
  if (isQuick && quick && quick.settledKey === msg.room.code + '|' + msg.room.roundNo) {
    pay.classList.remove('hidden');
    const myRankIdx = Array.isArray(lr.finishOrder) ? lr.finishOrder.indexOf(msg.you.seatId) : -1;
    pay.innerHTML = quick.payout > 0
      ? (twoWinners
          ? `<img class="coin-ic" src="art/coin_64.webp" alt=""> আপনি ${myRankIdx === 0 ? '১ম' : '২য়'} হয়েছেন — পটের আপনার অংশ: +${fmtCoins(quick.payout)} coins!`
          : `<img class="coin-ic" src="art/coin_64.webp" alt=""> You won the pot: +${fmtCoins(quick.payout)} coins!`)
      : twoWinners
        ? `${esc(winner.name)} ও ${esc(winner2.name)} পট ভাগ করে নিয়েছে — your ${fmtCoins(msg.room.bet)} coins are gone.`
        : `${winner ? esc(winner.name) : 'A bot'} took the pot — your ${fmtCoins(msg.room.bet)} coins are gone.`;
  } else if (!isQuick && stakeGame && stakeGame.settled && stakeGame.key === msg.room.code + '|' + msg.room.roundNo) {
    // Friend-room stake round: the 60/40 story only when the round
    // really had two winners (5+ seats). Below 5 the winner took the
    // whole pot; 2v2 pays the winning team the whole pot.
    pay.classList.remove('hidden');
    const myRankIdx = Array.isArray(lr.finishOrder) ? lr.finishOrder.indexOf(msg.you.seatId) : -1;
    pay.innerHTML = stakeGame.payout > 0
      ? (msg.room.mode === '2v2'
          ? `<img class="coin-ic" src="art/coin_64.webp" alt=""> আপনার টিম জিতেছে — পুরো পট থেকে আপনার অংশ: +${fmtCoins(stakeGame.payout)} coins!`
          : twoWinners
            ? `<img class="coin-ic" src="art/coin_64.webp" alt=""> আপনি ${myRankIdx === 0 ? '১ম' : '২য়'} হয়েছেন — পটের আপনার অংশ: +${fmtCoins(stakeGame.payout)} coins!`
            : `<img class="coin-ic" src="art/coin_64.webp" alt=""> আপনি জিতেছেন — পুরো পট: +${fmtCoins(stakeGame.payout)} coins!`)
      : twoWinners
        ? `পট অন্যরা ভাগ করে নিয়েছে — your ${fmtCoins(msg.room.bet)} coins are gone.`
        : `${winner ? esc(winner.name) : 'প্রতিপক্ষ'} পুরো পট নিয়েছে — your ${fmtCoins(msg.room.bet)} coins are gone.`;
  } else {
    pay.classList.add('hidden');
  }
  // Share-result card data (Build 2).
  const meSeat = msg.seats.find(s => s.isYou);
  lastEndInfo = {
    winnerName: winner ? winner.name : '—',
    winnerIsMe: !!(winner && winner.isYou),
    modeLabel: msg.room.liveKind === 'division' ? '🏆 Division' : msg.room.liveKind === 'hardcore' ? '💀 Hardcore' : isQuick ? '⚡ Quick Match' : msg.room.liveKind === 'wild' ? '🌈 Go Wild' : msg.room.mode === '2v2' ? '👥 Team Mode' : msg.seats.some(s => s.isBot) ? '🤖 Vs Bots' : '👥 Friends',
    myName: meSeat ? meSeat.name : myName(),
    myScore: meSeat ? meSeat.score : 0,
    roundPoints: lr.teamPoints || 0,
    payout: isQuick && quick && quick.settledKey === msg.room.code + '|' + msg.room.roundNo ? quick.payout
      : (stakeGame && stakeGame.settled && stakeGame.key === msg.room.code + '|' + msg.room.roundNo ? stakeGame.payout : null),
    bet: msg.room.bet || 0,
    matchWinnerName: mw ? mw.name : null,
    when: Date.now(),
  };
  // Feature-picks: revenge / honour challenge against the human
  // opponent of this match (1v1-ish rooms: the first human rival).
  const rival = (msg.seats || []).find(s => !s.isYou && !s.isBot && s.playerId);
  const chRow = $('end-challenge-row');
  if (chRow) {
    chRow.classList.toggle('hidden', !rival);
    if (rival) fpLastRival = { playerId: rival.playerId, name: rival.name };
  }
  // Challenge streaks: a match played in a room created for a
  // revenge/honour/board challenge reports its result once.
  if (typeof fpChallengeRoomCode === 'string' && fpChallengeRoomCode && msg.room && msg.room.code === fpChallengeRoomCode) {
    fpChallengeRoomCode = null;
    if (mw) apiPost('/api/challenges/result', { won: !!mw.isYou }).catch(() => {});
  }
  // Win emote (Build 4): the winner (or their team) gets the picker;
  // a pick already made rides the snapshot and shows for everyone.
  const iCelebrate = !!(winner && (winner.isYou || (meSeat && meSeat.team && winner.team && meSeat.team === winner.team)));
  $('win-emote-row').classList.toggle('hidden', !iCelebrate);
  paintWinEmoteShow(msg.winEmote, msg);
  fxRoundEnd(msg, winner, mw);
  paintEndXp(msg);
  $('end-modal').classList.remove('hidden');
}

// Results-screen scorecard, extracted from renderEnd (HOLE 1): renderEnd
// paints it once, before the async XP/level refresh lands, so a level-up
// left stale tiers/LV badges on it until the next match ended.
// refreshLevelFrames re-invokes this with the stored roundEnd snapshot
// once the seats carry the fresh levels. It repaints ONLY #end-scorecard
// — never the XP box, payout, podium or challenge row — so it cannot
// re-trigger the XP fetch loop (renderEnd itself must never be
// re-invoked from the refresh: it calls paintEndXp, which would
// re-fire refreshMatchLevels). Recomputes winner/roundPts from msg
// instead of taking renderEnd locals, so it is callable standalone.
// Trophy Podium (Design picks 5.4): the top three by total score
// stand on pedestals — silver left, gold centre (tallest), bronze
// right. Extracted from renderEnd (like paintEndScorecard) so the
// level refresh can repaint it in place once the fresh levels land —
// the podium is the most prominent results-screen element and its
// avatars carry frames. Pure presentation; the table below keeps
// every player.
function paintEndPodium(msg) {
  const podiumEl = $('end-podium');
  if (!podiumEl || !msg || !msg.lastRound) return;
  const lr = msg.lastRound;
  let ranked = [...msg.seats].sort((a, b) => (b.score || 0) - (a.score || 0));
  // Two winners: the two finishers take the top steps in finishing
  // order (১ম / ২য়), ahead of the score order.
  const fo = Array.isArray(lr.finishOrder) ? lr.finishOrder : [];
  if (fo.length > 1) {
    const f1 = msg.seats.find(s => s.id === fo[0]);
    const f2 = msg.seats.find(s => s.id === fo[1]);
    ranked = [f1, f2, ...ranked.filter(s => s.id !== fo[0] && s.id !== fo[1])].filter(Boolean);
  }
  ranked = ranked.slice(0, 3);
  if (ranked.length >= 2) {
    const medals = ['🥇', '🥈', '🥉'];
    const order = ranked.length >= 3 ? [1, 0, 2] : [1, 0];
    podiumEl.innerHTML = order.map((ri) => {
      const s = ranked[ri];
      const place = fo.indexOf(s.id) === 0 ? ' · ১ম' : fo.indexOf(s.id) === 1 ? ' · ২য়' : '';
      return `<div class="podium-step rank-${ri + 1}"><span class="podium-medal">${medals[ri]}</span>` +
        `${avatarHtml(s, 0, 'span')}<span class="podium-name">${esc(s.name)}${s.isYou ? ' (you)' : ''}${place}</span>` +
        `<span class="podium-score">${s.score || 0} pts</span><span class="podium-block">${ri + 1}</span></div>`;
    }).join('');
    podiumEl.classList.remove('hidden');
  } else {
    podiumEl.classList.add('hidden');
    podiumEl.innerHTML = '';
  }
}

function paintEndScorecard(msg) {
  const sc = $('end-scorecard');
  if (!sc || !msg || !msg.lastRound) return;
  const lr = msg.lastRound;
  const winner = msg.seats.find(s => s.id === lr.winnerSeatId);
  const winner2 = lr.winner2SeatId ? msg.seats.find(s => s.id === lr.winner2SeatId) : null;
  const stats = msg.stats || {};
  const rstats = msg.roundStats || {};
  if (!Object.keys(stats).length) { sc.innerHTML = ''; return; }
  const winnerTeam = winner ? winner.team : null;
  const roundPts = (s) => (winner && s.id === winner.id) ? (lr.teamPoints || 0)
    : (winner2 && s.id === winner2.id) ? (lr.teamPoints2 || 0)
    : (winner && winnerTeam && s.team === winnerTeam) ? (lr.teamPoints || 0) : 0;
  sc.innerHTML = '<h4 class="scorecard-h">📊 Match scorecard</h4>' +
    '<table class="scorecard-table"><tr><th>Player</th><th>Played</th><th>UNO</th><th>Drawn</th><th>Rd pts</th></tr>' +
    msg.seats.map(s => {
      const t = stats[s.id] || { played: 0, uno: 0, drawn: 0 };
      const r = rstats[s.id] || { played: 0, uno: 0, drawn: 0 };
      return `<tr><td>${avatarHtml(s, 0, 'span', 'sm')} ${esc(s.name)}${badgeDotHtml(s)}</td><td>${t.played}</td><td>${t.uno}</td><td>${t.drawn}</td><td>${roundPts(s)}</td></tr>` +
        (msg.room.roundNo > 1 ? `<tr class="scorecard-sub"><td colspan="5">এই রাউন্ডে: ${r.played} played · ${r.uno} UNO · ${r.drawn} drawn</td></tr>` : '');
    }).join('') + '</table>';
}

// ------------------------------------------------------------ Level system (v5.19)
// The results screen shows the XP this match earned — and a LEVEL UP
// banner when a milestone was crossed. The GameRoom reports XP
// server-side at match end, so the client re-fetches /api/auth/me (a
// few retries: the award lands a beat after the round ends) and
// compares against the pre-match level. Nothing shows mid-game — the
// results screen is the only place a level-up surfaces (owner rule).
let endXpTimer = null;
function paintEndXp(msg) {
  const box = $('end-xp');
  if (!box) return;
  box.classList.add('hidden');
  box.innerHTML = '';
  if (endXpTimer) { clearTimeout(endXpTimer); endXpTimer = null; }
  if (!account || !sessionToken) return; // guests earn no XP
  const prevLevel = account.level || 1;
  const roundEndAt = Date.now();
  let tries = 0;
  const attempt = async () => {
    tries++;
    try {
      const res = await apiGet('/api/auth/me');
      if (res.ok && res.data) {
        account = res.data; // refresh the local snapshot (coins too)
        syncFromAccount();
        paintEndSheru(msg); // শেরু ভাই: fresh wins landed — treasure tier exact (idempotent, no re-pop)
        // LEVEL SHOWS LATE (v5.22): the award has landed when
        // lastXpAt is fresh — re-fetch every match player's level
        // and repaint all badges in place (no reload).
        if (res.data.lastXpAt && res.data.lastXpAt >= roundEndAt - 15000) refreshMatchLevels((msg.seats || []).map((s) => s.playerId));
        const gained = res.data.lastXpGain || 0;
        const fresh = res.data.lastXpAt && res.data.lastXpAt >= roundEndAt - 15000;
        if (fresh && gained > 0) {
          const lvl = res.data.level || 1;
          const up = lvl > prevLevel;
          // Level frames (v5.20): a level-up plays the tier's APNG
          // (the lvl15 glow variant at tier 15) in the results box.
          // v5.26.9 fix #4 + F10, merged: the box shows the 256px
          // STATIC thumb by default (0.25 MiB decoded, v2 art
          // identical at 120px). The 36-frame APNG (9.0 MiB
          // decoded) is the lazy second act, not the default: it
          // preloads after the box paints and swaps in only once
          // fully decoded, then swaps back to the static thumb
          // after ~5 s so the 9 MiB decode can be evicted.
          // Reduced-motion users never get the APNG at all. At
          // degrade stage 2+ there is no APNG at all — the SVG
          // twin is the static image instead (degrade-guard swaps
          // a live APNG in place if the stage rises mid-show).
          const degradedCeleb = window.__unoDegradeStage >= 2;
          const frameStatic = up && window.LevelFrames ? (degradedCeleb
            ? (LevelFrames.glowSvgForLevel(lvl) || LevelFrames.frameSvgForLevel(lvl))
            : (LevelFrames.glowThumbForLevel(lvl) || LevelFrames.frameThumbForLevel(lvl, 'lg'))) : null;
          const frameApng = (!degradedCeleb && up && window.LevelFrames) ? (LevelFrames.glowApngForLevel(lvl) || LevelFrames.frameApngForLevel(lvl)) : null;
          box.innerHTML = (up ? `<div class="end-levelup">🎉 LEVEL UP! এখন লেভেল ${lvl}</div>` + (frameStatic ? `<img class="end-frame-apng" src="${frameStatic}" data-apng="${frameApng || ''}" alt="Level ${lvl} frame">` : '') : '') +
            `<div class="end-xp-line">+${gained} XP <span class="muted">· লেভেল ${lvl}${res.data.xpForNext ? ' · পরের লেভেল: ' + (res.data.xpIntoLevel || 0) + '/' + res.data.xpForNext + ' XP' : ' · MAX'}</span></div>`;
          box.classList.remove('hidden');
          if (frameApng && frameStatic) {
            const celebImg = box.querySelector('.end-frame-apng');
            const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            // typeof guard: the lazy preload must never throw (e.g. a
            // minimal DOM shim without Image) and take the xpstar call
            // below down with it — if there is no Image, the static
            // thumb simply stays, which is the correct fallback.
            if (celebImg && !reduceMotion && typeof Image === 'function') {
              const apng = new Image();
              apng.onload = () => {
                // F10: if the degrade stage rose to 2+ while the APNG
                // was preloading, the SVG twin already won — do not
                // swap the 9 MiB APNG in after the fact.
                if (!celebImg.isConnected || celebImg.dataset.apng !== frameApng || window.__unoDegradeStage >= 2) return;
                celebImg.src = frameApng;
                setTimeout(() => { if (celebImg.isConnected && celebImg.src.indexOf(frameApng) !== -1) celebImg.src = frameStatic; }, 5000);
              };
              apng.src = frameApng;
            }
          }
          if (window.FX) window.FX.playFx('xpstar', { container: '#end-xp' });
          return;
        }
      }
    } catch { /* retry below */ }
    if (tries < 6) endXpTimer = setTimeout(attempt, 3000);
  };
  attempt();
}

// The celebration line on the result screen: "Name 👑".
function paintWinEmoteShow(we, msg) {
  const box = $('win-emote-show');
  if (!box) return;
  if (!we || !msg) { box.classList.add('hidden'); box.textContent = ''; return; }
  const s = (msg.seats || []).find(x => x.id === we.seatId);
  box.textContent = (s ? s.name : 'Winner') + ' ' + we.emote;
  box.classList.remove('hidden');
}
document.querySelectorAll('.win-emote-btn').forEach(b => {
  b.onclick = () => { send({ type: 'win_emote', emote: b.dataset.emote }); sfx('uno'); };
});
function onWinEmote(m) {
  if (snap) paintWinEmoteShow({ seatId: m.seatId, emote: m.emote }, snap);
  floatOverSeat(m.seatId, m.emote, 'sticker-bubble');
}
$('btn-again').onclick = () => { $('end-modal').classList.add('hidden'); send({ type: 'start_game' }); };
$('btn-rematch').onclick = () => { send({ type: 'rematch' }); sfx('click'); };
$('btn-quick-again').onclick = () => {
  const tier = quick && quick.tier;
  const wasLive = snap && snap.room ? snap.room.liveKind : null;
  $('end-modal').classList.add('hidden');
  leaveRoom();
  if (tier) startQuickMatch(tier);
  else if (wasLive === 'wild') startWildMatch();
  else if (wasLive === 'ranked') startLiveSearch('ranked', null, 2);
  else if (wasLive === 'division') startLiveSearch('division', null, 2);
};
$('btn-exit').onclick = () => { $('end-modal').classList.add('hidden'); leaveRoom(); };

// ------------------------------------------------------------ chat
// Slide-up panels (Phase 1): the chat lives behind a 💬 toggle with an
// unread badge. Rendering stays snapshot-driven (names/text via
// textContent-safe escaping); chat_msg messages only drive the badge.
const chatOpen = { lobby: false, game: false };
const chatUnread = { lobby: 0, game: 0 };
function paintChatBadge(which) {
  const b = $('chat-badge-' + which);
  if (!b) return;
  b.textContent = chatUnread[which];
  b.classList.toggle('hidden', !chatUnread[which]);
}
function toggleChat(which) {
  chatOpen[which] = !chatOpen[which];
  $('chat-panel-' + which).classList.toggle('hidden', !chatOpen[which]);
  if (chatOpen[which]) {
    chatUnread[which] = 0;
    paintChatBadge(which);
    const log = $('chat-log-' + which);
    if (log) log.scrollTop = log.scrollHeight;
  }
  sfx('click');
}
$('btn-chat-lobby').onclick = () => toggleChat('lobby');
$('btn-chat-game').onclick = () => toggleChat('game');
function onChatMsg(m) {
  if (snap && snap.you && m.seatId === snap.you.seatId) return; // my own message
  for (const which of ['lobby', 'game']) {
    if (!chatOpen[which]) { chatUnread[which]++; paintChatBadge(which); }
  }
}
function renderChat(which, chat) {
  const log = $('chat-log-' + which);
  if (!log) return;
  const last = chat.length ? chat[chat.length - 1] : null;
  const key = chat.length + '|' + (last ? String(last.ts || last.at || '') + ':' + last.text : '');
  if (key === chatSeenKey[which]) return;
  chatSeenKey[which] = key;
  log.innerHTML = chat.map(m => `<div><span class="who">${esc(m.name)}:</span> ${esc(m.text)}</div>`).join('');
  log.scrollTop = log.scrollHeight;
}
document.querySelectorAll('.chat-send').forEach(b => b.onclick = () => sendChat(b.dataset.for));
document.querySelectorAll('.chat-row input').forEach(i => i.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendChat(i.id.includes('lobby') ? 'lobby' : 'game');
}));
function sendChat(which) {
  const input = $('chat-in-' + which);
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  send({ type: 'chat', text });
}

// ------------------------------------------------------------ emoji reactions (Phase 1)
// A tap sends one of the 6 whitelisted emojis; the server broadcasts
// it and every client floats a bubble over the sender's avatar for ~2s.
const REACTION_LIST = ['😂', '😮', '😡', '👏', '❤️', '🎉'];
document.querySelectorAll('.react-btn').forEach(b => {
  b.onclick = () => { send({ type: 'reaction', emoji: b.dataset.emoji }); sfx('click'); $('emoji-popover').classList.add('hidden'); };
});
// Fix 8: reactions + stickers live behind one 😀 toggle — the game
// screen carries no permanent emoji strip anymore.
$('btn-emoji').onclick = () => { $('emoji-popover').classList.toggle('hidden'); sfx('click'); };
function onReaction(m) {
  if (!REACTION_LIST.includes(m.emoji)) return;
  floatOverSeat(m.seatId, m.emoji, 'reaction-bubble');
}

// The DOM host for a seat's floating effects: my pod, an opponent
// pod, or a spectator chip.
function seatHostEl(seatId) {
  let host = null;
  if (snap && snap.you && seatId === snap.you.seatId && !snap.you.spectator) host = $('my-seat');
  if (!host) host = document.querySelector('#opponents .opp[data-voice-mark="' + seatId + '"]');
  if (!host) host = document.querySelector('[data-spec-mark="' + seatId + '"]');
  return host;
}

// Float a one-shot bubble over a seat's pod (mine, an opponent's, or a
// spectator chip). Shared by reactions, stickers and win emotes.
function floatOverSeat(seatId, text, cls) {
  const host = seatHostEl(seatId);
  if (!host) return;
  const bubble = document.createElement('span');
  bubble.className = cls;
  bubble.textContent = text;
  host.appendChild(bubble);
  setTimeout(() => bubble.remove(), 2100);
}

// ------------------------------------------------------------ table stickers (Build 4)
// A second, bigger strip: 8 stickers, server-whitelisted and rate
// limited; the bubble renders oversized over the sender's pod.
const STICKER_LIST = ['👍', '🔥', '😂', '😭', '😡', '😎', '❤️', '🎉'];
document.querySelectorAll('.sticker-btn').forEach(b => {
  b.onclick = () => { send({ type: 'sticker', sticker: b.dataset.sticker }); sfx('click'); $('emoji-popover').classList.add('hidden'); };
});
function onSticker(m) {
  if (!STICKER_LIST.includes(m.sticker)) return;
  floatOverSeat(m.seatId, m.sticker, 'sticker-bubble');
}

// ------------------------------------------------------------ spoken announcements
// Client-side speechSynthesis event announcements (Addition: voice
// announcements). Driven by the same event stream as the toasts.
// Queue discipline: announcements from one burst of states (an inline
// bot chain can produce several in milliseconds) are collected for
// ~130ms, then coalesced — the LAST played card plus at most one
// special line (pending / UNO / win / block / color), never more than
// 2 utterances per burst, and a new burst cancels stale speech.
// Announcements ride the 🔊 sound toggle: sound off = no speech. They
// only start after the first user gesture (autoplay policy).
const ann = { unlocked: false, burst: null, timer: null };
document.addEventListener('pointerdown', () => { ann.unlocked = true; }, { passive: true });

// ------------------------------------------------------------ announcer settings (Build 4)
// Style (Classic / Excited — pitch + rate) and language (Bengali /
// English line sets) for the spoken announcements, chosen in Profile
// and persisted locally. Card names were always spoken in English
// (cardSpeech); the special lines below switch with the language.
let annStyle = localStorage.getItem('uno-adda-ann-style') || 'classic';
let annLang = localStorage.getItem('uno-adda-ann-lang') || 'bn';
const ANN_LINES = {
  bn: {
    turn: () => 'আপনার পালা',
    skipped: (n) => `${n} block!`,
    reversed: () => 'দিক বদলে গেল!',
    counter4: () => '+4 থাকলে মারো',
    counter2: () => 'ড্র কার্ড থাকলে মারো',
    pending: (n, counter, total) => `${n}, ${counter}, নাহলে ${bnCount(total)}টা কার্ড তুলতে হবে`,
    uno: (n) => `${n} UNO!`,
    caught: (n) => `${n} UNO বলতে ভুলেছে — ২টা কার্ড!`,
    powerBlock: (n) => `${n} — পাওয়ার কার্ডে ফিনিশ হয় না! পেনাল্টি ২ কার্ড`,
    firstPlayPenalty: (n) => `${n} — প্রথম চালে পাওয়ার কার্ড! পেনাল্টি ২ কার্ড`,
    unoBlock: (n) => `${n} — UNO বলা হয়নি! ফিনিশ আটকে গেল, পেনাল্টি ২ কার্ড`,
    unoPenalty: (n) => `${n} — UNO বলা হয়নি! ২ কার্ড পেনাল্টি`,
    color: (c) => `${c} বাছাই হয়েছে`,
    winMe: () => 'আপনি জিতেছেন!',
    winOther: (n) => `${n} জিতেছে!`,
  },
  en: {
    turn: () => 'Your turn',
    skipped: (n) => `${n} is blocked!`,
    reversed: () => 'Direction reversed!',
    counter4: () => 'play a +4 if you have one',
    counter2: () => 'play a draw card if you have one',
    pending: (n, counter, total) => `${n}, ${counter}, or draw ${total} cards`,
    uno: (n) => `${n} UNO!`,
    caught: (n) => `${n} forgot to call UNO — draws 2 cards!`,
    powerBlock: (n) => `${n} — no finishing on a power card! 2 penalty cards`,
    firstPlayPenalty: (n) => `${n} — power card as the opening play! 2 penalty cards`,
    unoBlock: (n) => `${n} — UNO not called! Finish blocked, 2 penalty cards`,
    unoPenalty: (n) => `${n} — UNO not called! 2 penalty cards`,
    color: (c) => `${c} chosen`,
    winMe: () => 'You win!',
    winOther: (n) => `${n} wins!`,
  },
};
function annL(key, ...args) {
  const set = ANN_LINES[annLang] || ANN_LINES.bn;
  const f = set[key] || ANN_LINES.bn[key];
  return f ? f(...args) : '';
}

function annVoice() {
  try {
    const vs = window.speechSynthesis ? window.speechSynthesis.getVoices() : [];
    const want = annLang === 'en' ? /^en/i : /bn/i;
    return (vs || []).find(v => want.test(v.lang || '')) || null;
  } catch { return null; }
}
function speakNow(text) {
  const synth = window.speechSynthesis;
  if (!synth || typeof synth.speak !== 'function') return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    const v = annVoice();
    if (v) u.voice = v;
    u.lang = annLang === 'en' ? 'en-US' : 'bn-BD';
    if (annStyle === 'excited') { u.rate = 1.22; u.pitch = 1.35; }
    else { u.rate = 1.05; u.pitch = 1; }
    synth.speak(u);
  } catch { /* speech is best-effort */ }
}
// kind: 'card' (a played card — only the last one of a burst is kept)
// or 'fx' (special lines — only the last one is kept alongside it).
function announce(text, kind) {
  if (!text || sfxState.muted || !ann.unlocked) return;
  if (!ann.burst) ann.burst = { card: null, fx: null };
  if (kind === 'card') ann.burst.card = text; else ann.burst.fx = text;
  if (ann.timer) return;
  ann.timer = setTimeout(() => {
    ann.timer = null;
    const b = ann.burst;
    ann.burst = null;
    if (!b || sfxState.muted) return;
    const synth = window.speechSynthesis;
    if (synth && typeof synth.cancel === 'function') { try { synth.cancel(); } catch { /* ignore */ } }
    if (b.card) speakNow(b.card);
    if (b.fx) speakNow(b.fx);
  }, 130);
}
function cardSpeech(card) {
  if (!card) return '';
  const kindName = {
    number: String(card.value), skip: 'Skip', reverse: 'Reverse',
    draw2: 'Draw Two', wild: 'Wild', wild4: 'Wild Draw Four',
  }[card.kind] || '';
  return card.color === 'wild' ? kindName : (COLOR_NAMES[card.color] + ' ' + kindName);
}
function bnCount(n) { return n === 2 ? '২' : n === 4 ? '৪' : String(n); }

// ------------------------------------------------------------ events
// Owner (2026-11-23): NO event toast banners during a match — the stacked
// black banners covered the table and annoyed him. Events are carried by
// voice announcements, sfx and the table state instead. Toasts elsewhere
// (lobby, errors, profile) are untouched.
function handleEvents(msg) {
  const events = msg.events || [];
  if (!events.length) return;
  const key = JSON.stringify(events) + '|' + msg.room.roundNo + '|' + (msg.game ? msg.game.topCard.id : '');
  if (key === lastEventKey) return;
  lastEventKey = key;
  const name = (id) => { const s = msg.seats.find(x => x.id === id); return s ? s.name : 'Someone'; };
  for (const e of events) {
    if (window.Sheru) { try { window.Sheru.onEvent(e, msg); } catch {} } // শেরু ভাই emotions (reports/02)
    switch (e.type) {
      case 'played':
        announce(cardSpeech(e.card), 'card');
        if (msg.you && e.seatId === msg.you.seatId) buzz(20);
        if (e.card && e.card.kind === 'wild4') cardFx('burst'); // Build 4 effect
        if (window.FX && e.card) {
          if (e.card.kind === 'draw2') window.FX.playFx('powerPlus2', { size: 110 });
          else if (e.card.kind === 'wild4') window.FX.playFx('powerPlus4', { size: 110 });
        }
        break;
      case 'skipped': sfx('skip'); announce(annL('skipped', name(e.seatId)), 'fx'); break;
      case 'reversed': sfx('reverse'); cardFx('swirl'); announce(annL('reversed'), 'fx'); break;
      case 'pending': {
        sfx('sting');
        const counter = annL(e.kind === 'wild4' ? 'counter4' : 'counter2');
        announce(annL('pending', name(e.seatId), counter, e.total), 'fx');
        break;
      }
      case 'took_pending': sfx('draw'); if (msg.you && e.seatId === msg.you.seatId) buzz([40, 30, 40]); break;
      // v5.26.8: challenge_won / challenge_lost removed with the +4 challenge rule (never triggered).
      // v5.26.10 UNO decision (integration): showUnoPop is NOT fired
      // here any more — vwUnoBurst is the single UNO! visual. The pop
      // is a full-screen 4.8rem "UNO!" + "<name> called" (style.css:713)
      // and the burst is a 30px "UNO!" + gold ring on the caller's seat,
      // so firing both put the word UNO! on screen twice at the same
      // instant — visual duplication, and that alone is the reason for
      // the suppression. (The fx-hooks H5/C4 checks do NOT cover this
      // call site: H5/C4 pin showUnoPop's own internals — its guarded
      // playFx('unopop') at size 120 — not whether it is called here.)
      // The caller is still identified: the burst is anchored to their
      // seat (pic + name on the seat) and announce() still speaks their
      // name. showUnoPop itself is KEPT (function, #uno-pop markup,
      // 'unopop' FX hook) so fx-hooks H5/C4 keep passing and the pop
      // can be restored if the owner wants the "<name> called" line
      // back — this call site is its only caller.
      case 'uno_called': sfx('uno'); cardFx('flare', e.seatId); vwUnoBurst(seatHostEl(e.seatId)); announce(annL('uno', name(e.seatId)), 'fx'); break;
      case 'uno_suspect': sfx('alert'); break;
      case 'uno_caught': sfx('sting'); announce(annL('caught', name(e.seatId)), 'fx'); break;
      case 'finish_blocked': {
        if (msg.you && e.seatId === msg.you.seatId) buzz([40, 30, 40]);
        sfx('sting');
        const line = annL(e.power ? 'powerBlock' : 'unoBlock', name(e.seatId));
        announce(line, 'fx');
        showGameNote(line);
        break;
      }
      case 'first_play_penalty': {
        if (msg.you && e.seatId === msg.you.seatId) buzz([40, 30, 40]);
        sfx('sting');
        const line = annL('firstPlayPenalty', name(e.seatId));
        announce(line, 'fx');
        showGameNote(line);
        break;
      }
      case 'uno_penalty': {
        if (msg.you && e.seatId === msg.you.seatId) buzz([40, 30, 40]);
        sfx('sting');
        const line = annL('unoPenalty', name(e.seatId));
        announce(line, 'fx');
        showGameNote(line);
        break;
      }
      case 'timeout': sfx('skip'); break;
      case 'color_chosen': sfx('click'); announce(annL('color', COLOR_NAMES[e.color]), 'fx'); break;
      case 'round_end': {
        const winner = msg.seats.find(s => s.id === e.winnerSeatId);
        if (winner) announce(winner.isYou ? annL('winMe') : annL('winOther', winner.name), 'fx');
        if (winner && winner.isYou) buzz([60, 40, 60, 40, 120]);
        break;
      }
      // Shop REMOVED (v5.26.7): entry_effect / win_effect auxes are
      // never sent by the server any more; ignore them if seen.
      case 'entry_effect':
      case 'win_effect':
        break;
    }
  }
}

// ------------------------------------------------------------ card effects (Build 4)
// One-shot celebrations keyed off the event stream: a Wild +4 bursts
// over the discard pile, a Reverse swirls the direction ring, a UNO
// call flares the caller's pod. Each plays exactly once and cleans
// itself up — no idle or looping motion anywhere on the table.
function cardFx(kind, seatId) {
  try {
    if (kind === 'burst') {
      const pile = $('discard-pile');
      if (!pile) return;
      const fx = document.createElement('div');
      fx.className = 'card-fx burst';
      fx.textContent = '💥';
      pile.appendChild(fx);
      setTimeout(() => fx.remove(), 950);
    } else if (kind === 'swirl') {
      const ringEl = $('direction-ring');
      if (!ringEl) return;
      ringEl.classList.remove('swirl');
      void ringEl.getBoundingClientRect();
      ringEl.classList.add('swirl');
      setTimeout(() => ringEl.classList.remove('swirl'), 950);
    } else if (kind === 'flare') {
      const host = seatHostEl(seatId);
      if (!host) return;
      host.classList.remove('fx-flare');
      void host.offsetWidth;
      host.classList.add('fx-flare');
      setTimeout(() => host.classList.remove('fx-flare'), 950);
    }
  } catch { /* decorative only */ }
}

// v5.26.10 visual wow #3 — UNO! burst (owner-approved demo 2026-11-28
// 05:04, scene 3): when a player calls UNO, a gold wave + big "UNO!"
// bursts from THE CALLER's seat. One shot, ~1s, then removed from the
// DOM — no node survives. Compositor-only (transform/opacity), no FX
// system, no toast, no sound of its own. A fresh call restarts the
// burst on the same seat instead of stacking a second one: the local
// UNO-button press fires it immediately, and the server-confirmed
// uno_called event lands a moment later on the same seat.
function vwUnoBurst(seatEl) {
  try {
    if (typeof cfDegraded === 'function' && cfDegraded()) return;
    if (!seatEl) return;
    seatEl.querySelectorAll('.vw-uno-burst').forEach(el => el.remove());
    const burst = document.createElement('div');
    burst.className = 'vw-uno-burst';
    burst.setAttribute('aria-hidden', 'true');
    const ring = document.createElement('div');
    ring.className = 'vw-uno-ring';
    const text = document.createElement('div');
    text.className = 'vw-uno-text';
    text.textContent = 'UNO!';
    burst.append(ring, text);
    seatEl.appendChild(burst);
    setTimeout(() => burst.remove(), 1050);
  } catch { /* decorative only */ }
}

function toast(text) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), 3400);
}

// ------------------------------------------------------------ timer bar
let lastTickSec = -1;
// v5.26.7 SUNSET BOARD — timer rescale decision: KEEP the 52x52
// SVG (r=23) and let CSS scale it. The SVG's user units scale with
// the element, so stroke-dasharray 144.5 (= RING_C) stays correct at
// any seat size and stroke-dashoffset math is unchanged — no
// per-seat recompute, no resize listener. The ring renders on the
// current seat only (ringSeatHtml emits .turn-ring solely when
// s.isCurrent; #my-ring is toggled .hidden otherwise), and the
// green→red <10s behaviour below is untouched. The first circle in
// each SVG (.turn-ring-under) is the backing under-stroke (palette
// F2 / css-sunset §7): styling-only, the CSS paints the dark stroke
// behind the arc — the .turn-ring-fg selector below still drives
// exactly the arc, and the under-stroke is never touched here.
// F5 (lag, v5.26.7): the ring + bar are TRANSFORM/animation driven
// now — the old 120 ms tick wrote stroke-dashoffset on every
// .turn-ring-fg and width on #timerfill 8x/s, tripping the
// MutationObserver (style-attribute writes) and repainting the ring
// each tick. The ring depletes via ONE CSS animation started per
// turn (turn-ring-drain; duration = turn length, negative delay =
// already-elapsed time, so a mid-turn rebuild resumes mid-drain);
// the bar shrinks via scaleX (compositor-only). The 120 ms interval
// itself stays — it still drives the tick sfx + the bar's colour
// band — but it writes the bar's transform (cheap) and its
// background ONLY when the colour band changes.
// v5.26.9 (lag fix #2 — timer coalescing): the bar drain is a CSS
// animation too (turn-bar-drain, same --turn-ms/--turn-elapsed
// negative-delay pattern as the ring), so the 120 ms tick writes
// NOTHING to the bar at all — no transform write 8×/s, no style
// recalc, no dirty DOM between snapshots. The tick itself is now a
// Tick job (one rAF batch shared with every other ticking display)
// and only does: colour band (write on change), the ring mirror
// (~240 ms, kept: jsdom/tests read ring.style.strokeDashoffset and
// CSS animations do not run in jsdom), and the once-per-second tick
// sfx in my last 10 s. Turn length, UNO window and countdown
// correctness are untouched — everything still derives from
// turnEndsAt vs Date.now().
const RING_C = 2 * Math.PI * 23; // turn-ring circumference (r=23); mirrored as 144.5 in the turn-ring-drain keyframes
let lastTimerKey = '';
let lastFillBand = -1;
function startTimerBar(g) {
  Tick.unregister('turn');
  const fill = $('timerfill');
  if (!g || !g.turnEndsAt) {
    if (fill) { fill.classList.remove('bar-draining'); fill.style.transform = 'scaleX(1)'; fill.style.background = 'var(--green)'; }
    lastFillBand = 0;
    lastTimerKey = '';
    return;
  }
  const total = g.turnMs || 30000;
  const endsAt = g.turnEndsAt;
  // (Re)start the ring drain ONLY on a new turn (new deadline) or
  // when a ring SVG is fresh (seat rebuilt mid-turn, no .draining
  // class yet). renderGame calls this per snapshot — restarting per
  // snapshot would snap the arc back to full every second. A fresh
  // mid-turn ring starts with a negative delay equal to the elapsed
  // time, so the arc resumes at the right length.
  const key = String(endsAt);
  const left0 = Math.max(0, endsAt - Date.now());
  const elapsed = Math.max(0, total - left0);
  const newTurn = key !== lastTimerKey;
  document.querySelectorAll('svg.turn-ring, #my-ring').forEach((svg) => {
    if (!newTurn && svg.classList.contains('draining')) return;
    svg.style.setProperty('--turn-ms', total + 'ms');
    svg.style.setProperty('--turn-elapsed', elapsed + 'ms');
    svg.classList.remove('draining');
    void svg.offsetWidth; // restart the drain animation
    svg.classList.add('draining');
  });
  // The bar drain restarts on the same condition as the ring: a new
  // turn, or the bar somehow lost its animation class mid-turn.
  // One forced layout per TURN (not per snapshot/tick) — the same
  // restart the ring above has used since v5.26.7.
  if (fill && (newTurn || !fill.classList.contains('bar-draining'))) {
    fill.style.setProperty('--turn-ms', total + 'ms');
    fill.style.setProperty('--turn-elapsed', elapsed + 'ms');
    fill.classList.remove('bar-draining');
    void fill.offsetWidth; // restart the drain animation
    fill.classList.add('bar-draining');
  }
  lastTimerKey = key;
  let tickN = 0; // ring-mirror cadence counter (~240 ms grid)
  Tick.register('turn', 120, () => {
    const left = Math.max(0, endsAt - Date.now());
    if (fill) {
      // Colour band: write only when the band changes (was: every tick).
      const band = left < 6000 ? 2 : left < 12000 ? 1 : 0;
      if (band !== lastFillBand) {
        lastFillBand = band;
        fill.style.background = band === 2 ? 'var(--red)' : band === 1 ? 'var(--yellow)' : 'var(--green)';
      }
    }
    // Ring mirror (F5): the drain itself is a CSS animation (compositor-
    // only); mirror the analytic offset into the inline style every ~240 ms
    // so depletion stays observable — jsdom/tests read
    // ring.style.strokeDashoffset, and CSS animations do not run in jsdom.
    // In real browsers the animation overrides the inline value, so the
    // visual is untouched. Mirror to ALL fg circles (at most two: #my-ring
    // + the current seat's) — a reader of the first .turn-ring-fg (tests,
    // and #my-ring when it is not my turn) must see it move too. One narrow
    // querySelectorAll + <=2 writes per ~0.25 s (was: 120 ms querySelectorAll
    // over every ring + two writes each).
    tickN = (tickN + 1) % 2;
    if (tickN === 0) {
      const off = String((RING_C * Math.min(1, (total - left) / total)).toFixed(2));
      document.querySelectorAll('.turn-ring-fg').forEach((fg) => { fg.style.strokeDashoffset = off; });
    }
    // Timer warning ticks: once per second in MY last 10 seconds, soft,
    // and never over announcement speech.
    if (g.isYourTurn && left <= 10000 && left > 0) {
      const sec = Math.ceil(left / 1000);
      if (sec !== lastTickSec) {
        lastTickSec = sec;
        if (!(window.speechSynthesis && window.speechSynthesis.speaking)) sfx('tick');
      }
    } else if (!g.isYourTurn) {
      lastTickSec = -1;
    }
    if (left <= 0) Tick.unregister('turn');
  });
}

// ------------------------------------------------------------ helpers
function initials(name) { return (name || '?').trim().slice(0, 2).toUpperCase(); }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// Build 4: the equipped avatar frame rides as a CSS ring class on
// every avatar render (pods, lobby, friends, board, profile).
function frameCls(s) {
  const f = s && (s.avatarFrame || s.frame);
  return f && f !== 'none' ? ' frame-' + f : '';
}

// A seat's face: the uploaded account photo when there is one, otherwise
// the chosen character sprite. Used for every avatar on every screen.
// ------------------------------------------------------------ level frames (v5.20)
// Other players' levels, fetched in bulk from POST /api/levels and
// cached for the session. Own level comes from account.level. A
// level that is still unknown renders a PLAIN avatar — never a
// guessed LV 1 frame — and the frame appears on the next render once
// the lookup lands.
const levelCache = new Map(); // playerId -> level
let levelsInFlight = null; // Set of playerIds currently being fetched
let lastBoardEntries = null, lastBoardMe = null; // for frame refresh
function levelForPlayerId(pid) {
  if (!pid) return null;
  if (account && account.playerId === pid) return account.level || 1;
  return levelCache.has(pid) ? levelCache.get(pid) : null;
}
async function ensureLevels(playerIds) {
  const missing = [...new Set(playerIds || [])].filter(id => id && !(account && account.playerId === id) && !levelCache.has(id) && !(levelsInFlight && levelsInFlight.has(id)));
  if (!missing.length) return;
  if (!levelsInFlight) levelsInFlight = new Set();
  missing.forEach(id => levelsInFlight.add(id));
  try {
    const res = await apiPost('/api/levels', { playerIds: missing });
    if (res.ok && res.data && res.data.levels) {
      for (const [k, v] of Object.entries(res.data.levels)) levelCache.set(Number(k), v);
      refreshLevelFrames();
    }
  } catch { /* frames appear on the next render */ }
  missing.forEach(id => levelsInFlight.delete(id));
}
// Force-refresh levels for the given players: the bulk cache never
// re-fetched a level it already knew, so a level-up that landed
// mid-session stayed invisible until reload. Deletes the cached
// entries (waiting briefly for any in-flight bulk fetch to settle
// so a stale landing cannot overwrite the fresh one), then
// re-fetches; ensureLevels repaints via refreshLevelFrames.
async function refreshMatchLevels(playerIds) {
  try {
    const list = [...new Set(playerIds || [])].filter((id) => Number.isInteger(id) && id > 0);
    if (!list.length) return;
    const before = new Map(list.map((id) => [id, levelForPlayerId(id)]));
    list.forEach((id) => levelCache.delete(id));
    for (let i = 0; i < 20 && list.some((id) => levelsInFlight && levelsInFlight.has(id)); i++) await new Promise((r) => setTimeout(r, 250));
    list.forEach((id) => levelCache.delete(id));
    await ensureLevels(list);
    // FX: a real level increase plays the level-up + frame-upgrade effects.
    if (window.FX) {
      for (const id of list) {
        const oldLvl = before.get(id), newLvl = levelForPlayerId(id);
        if (oldLvl != null && newLvl != null && newLvl > oldLvl) {
          window.FX.playFx('levelup');
          window.FX.playFx('frameupgrade');
          break; // once per refresh, even if several players levelled
        }
      }
    }
  } catch { /* levels appear on the next render */ }
}
// Re-render every surface whose rows now have levels — lists AND the
// live game/lobby, repainted from the stored snapshot (its seats pick
// up the fresh levels, exactly as onSnapshot attaches them), so a
// level-up shows at once with no reload and no socket traffic.
function refreshLevelFrames() {
  try {
    // Friends rows repaint even when the view is hidden: the first-run
    // feature tour (fpMaybeTour) yanks a fresh client back to home
    // right after entry, so a level landing while the tour is open
    // would never repaint the (hidden) rows — and the level text lives
    // in the DOM either way. Re-rendering a hidden list is one
    // innerHTML rebuild (no network, no side effects; renderFriends
    // no-ops when the view does not exist); the visible case behaves
    // exactly as before.
    if (typeof renderFriends === 'function') renderFriends();
    if (lastBoardEntries && $('board-modal') && !$('board-modal').classList.contains('hidden')) renderBoard(lastBoardEntries, lastBoardMe);
    if ($('profile-modal') && !$('profile-modal').classList.contains('hidden') && typeof paintProfile === 'function') paintProfile();
    if ($('player-modal') && !$('player-modal').classList.contains('hidden') && lastPlayerCardId) paintLevelFrame($('player-photo'), { playerId: lastPlayerCardId }, 'lg');
    if (typeof paintProfileChip === 'function') paintProfileChip();
    if (snap && snap.room) {
      for (const s of snap.seats || []) {
        if (!s || s.isBot || !s.playerId) continue;
        const lvl = levelForPlayerId(s.playerId);
        if (lvl != null) s.level = lvl;
      }
      // HOLE 1 — results-screen scorecard: renderEnd painted it once,
      // before the async level refresh landed. The end modal is still
      // open and snap is the roundEnd state, so repaint the scorecard
      // now that the seats above carry the fresh levels.
      if ($('end-modal') && !$('end-modal').classList.contains('hidden') && snap.room.status === 'roundEnd') { paintEndScorecard(snap); paintEndPodium(snap); }
      if ($('view-game') && !$('view-game').classList.contains('hidden') && typeof renderGame === 'function') renderGame(snap);
      else if ($('view-lobby') && !$('view-lobby').classList.contains('hidden') && typeof renderLobby === 'function') renderLobby(snap);
    }
  } catch { /* next render picks it up */ }
}
// Overlay the auto-equipped tier frame on a DOM avatar element
// painted by paintAvatarEl. Wraps the element once (its id rides
// inside the wrap, so later $('…') lookups still find it); later
// calls refresh the tier image + badge instead of re-wrapping.
function paintLevelFrame(el, levelOrSeat, size) {
  if (!el || !window.LevelFrames) return;
  let level = null;
  if (typeof levelOrSeat === 'number') level = levelOrSeat;
  else if (levelOrSeat) {
    if (levelOrSeat.isBot) return;
    level = levelOrSeat.level != null ? levelOrSeat.level : levelForPlayerId(levelOrSeat.playerId);
  }
  if (level == null) return;
  // F3 fix (v5.26.7): the wrap is NOT the direct parent — the avatar
  // sits inside <span class="lvl-frame-avatar"> inside the wrap, so
  // the old direct-parent check missed an existing wrap and
  // re-wrapped #my-avatar on every renderGame (3 nested wraps seen
  // live). Look for the nearest ancestor wrap instead; the in-place
  // tier-swap path below is unchanged.
  const wrap = (el.closest && el.closest('.lvl-frame-wrap')) || null;
  if (wrap) {
    // LEAK-GUARD (v5.26.7, lag fix #2 — agent 36's validated collapse,
    // MISSING from d989e74 which only has the closest() guard above):
    // sessions/games that already nested wraps before the guard landed
    // — or any path that still nests — heal on the next paint: unwrap
    // every outer wrap onto the single innermost wrap, no reload.
    // Moving the inner wrap out first leaves each outer wrap holding
    // only its own frame img / badge / crown, which die with it.
    let outer = wrap.parentElement ? wrap.parentElement.closest('.lvl-frame-wrap') : null;
    while (outer) {
      const next = outer.parentElement ? outer.parentElement.closest('.lvl-frame-wrap') : null;
      outer.parentNode.insertBefore(wrap, outer);
      outer.remove();
      outer = next;
    }
    const tier = LevelFrames.tierForLevel(level);
    if (wrap.dataset.tier !== tier) {
      wrap.dataset.tier = tier; wrap.dataset.level = String(LevelFrames.clampLevel(level));
      const img = wrap.querySelector(':scope > .lvl-frame-img');
      // v5.26.3 MEMORY — tier-change-only swap, extended to the SVG
      // path: a wrap that was built with the SVG twin keeps the SVG
      // twin (never silently upgrades back to the 1024px PNG).
      // v5.26.9 fix #4: the PNG branch swaps to the display-size
      // thumb (_128.png md / _256.png lg, by the wrap's own size
      // class) — never back to the 1024px master. SVG wraps keep
      // the SVG twin, as before.
      if (img) img.src = (img.src && img.src.endsWith('.svg'))
        ? LevelFrames.frameSvgForLevel(level)
        : LevelFrames.frameThumbForLevel(level, wrap.classList.contains('lvl-frame-lg') ? 'lg' : 'md');
    }
    const badge = wrap.querySelector(':scope > .lvl-badge');
    if (badge) badge.textContent = 'LV ' + LevelFrames.clampLevel(level);
    return;
  }
  el.outerHTML = LevelFrames.wrapAvatar(el.outerHTML, level, size || 'md',
    (size || 'md') === 'sm' ? { svg: true } : undefined);
}

function avatarHtml(s, idx, tag, size, opts) {
  tag = tag || 'div';
  // SHOP REMOVED (owner FINAL 2026-11-27): opts.noShop strips every
  // shop treatment from the avatar — no shop frame replacing the
  // level frame, no crown, no frame-* ring class. The level frame
  // (SVG twin, F2) is the only frame left. Other surfaces keep
  // passing no opts; the removal agent deletes shop-apply itself.
  const noShop = !!(opts && opts.noShop);
  const fc = noShop ? '' : frameCls(s);
  let inner;
  // v5.26.3 hardening: a photo is NEVER swapped for initials. The
  // old low-data branch rendered the player's initials over the
  // sprite face instead of the photo, so the owner saw "TA" painted
  // across his avatar (podium, turn strip, bottom player row). A
  // photo always renders as the photo now, in every mode.
  if (s && s.photo) {
    inner = `<${tag} class="avatar has-photo${fc}"><img class="avatar-img" src="${esc(s.photo)}" alt=""></${tag}>`;
  } else {
    const n = s && s.avatar != null ? s.avatar : ((idx || 0) % 4);
    inner = `<${tag} class="avatar av${n}${fc}"></${tag}>`;
  }
  // Level frames (v5.20): overlay the auto-equipped tier frame + LV
  // badge when the level is known. Bots have no level and never get
  // a frame; unknown levels render plain until ensureLevels lands.
  // v5.26.3 MEMORY: seat-size ('sm') frames use the SVG twin — the
  // 1024px PNG decoded to 4 MB per seat and was rebuilt on every
  // snapshot; the SVG rasterises at display size (~6 KB at 40px).
  // Larger surfaces (lobby/profile) keep the display-size thumb
  // (v5.26.9 fix #4, _128.png md / _256.png lg): one image each,
  // tier-change-only swap, no per-snapshot rebuild.
  let framed = inner;
  if (window.LevelFrames && s && !s.isBot) {
    const lvl = s.level != null ? s.level : levelForPlayerId(s.playerId);
    if (lvl != null) framed = LevelFrames.wrapAvatar(inner, lvl, size || 'md', (size || 'md') === 'sm' ? { svg: true } : undefined);
  }
  // Shop REMOVED (v5.26.7): no frame_gold / crown from s.equipped —
  // the level frame (LevelFrames above) is the only frame now.
  return framed;
}
function paintAvatarEl(el, baseClass, s, idx, opts) {
  if (!el) return;
  // SHOP REMOVED (owner FINAL 2026-11-27): opts.noShop strips the
  // frame-* shop ring class (see avatarHtml). Ring call sites pass
  // it; lobby/VS/profile keep the old behaviour until the removal
  // agent deletes shop-apply.
  const fc = (opts && opts.noShop) ? '' : frameCls(s);
  // v5.26.3 hardening: see avatarHtml — photos are never swapped
  // for initials, even in low-data mode.
  if (s && s.photo) {
    el.className = baseClass + ' has-photo' + fc;
    el.innerHTML = `<img class="avatar-img" src="${esc(s.photo)}" alt="">`;
  } else {
    const n = s && s.avatar != null ? s.avatar : ((idx || 0) % 4);
    el.className = baseClass + ' av' + n + fc;
    el.innerHTML = '';
  }
}

// ------------------------------------------------------------ voice chat (WebRTC mesh)
// Peer-to-peer audio; the server only relays signaling inside the room.
// Optional — the game works fully without it.
//
// Why voice used to fail silently on real phones (fixed in this pass):
//  1. ICE candidates that arrived BEFORE the remote description were
//     passed straight to addIceCandidate, which throws in that state —
//     the catch swallowed the error and the candidate was LOST. On
//     mobile NATs the srflx/relay candidates are exactly the early
//     ones, so pairs never connected. Candidates are now queued per
//     peer and flushed after setRemoteDescription.
//  2. Only the joiner ever offered, and an existing member dropped its
//     peer connection on voice_peer_joined expecting a fresh offer —
//     any hiccup (reconnect, simultaneous join) left pairs with no
//     working connection at all. Negotiation is now PERFECT
//     NEGOTIATION: both sides may offer; the "polite" peer (higher
//     seat number) rolls back on glare, so every pair converges to
//     exactly one working connection.
//  3. Remote <audio> elements were created detached in ontrack and
//     play() was never called — mobile browsers block that. Elements
//     are now created per peer as the peer is set up, play() is called
//     on track arrival and on connection, and a pointerdown unlock
//     retries playback.
//  4. STUN alone cannot cross symmetric NATs (most mobile data). The
//     client now fetches ICE servers from /api/turn-credentials, which
//     adds short-lived Cloudflare TURN credentials when the server has
//     a TURN key configured (STUN-only fallback otherwise).
const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
const voice = {
  joined: false, muted: false, rejoinPending: false,
  stream: null, ctx: null,
  iceServers: null, iceCache: null,
  peers: new Map(),  // seatId -> { pc, audio, polite, makingOffer, ignoreOffer, iceQueue, closed }
  levels: new Map(), // seatId -> { analyser, data }
};

function mySeatId() { return snap && snap.you ? snap.you.seatId : null; }
function seatNum(id) { const n = parseInt(String(id || '').replace(/\D/g, ''), 10); return Number.isFinite(n) ? n : 0; }

function voiceNote(text) {
  document.querySelectorAll('.voice-note').forEach(el => { el.textContent = text; });
  // The in-game note starts hidden and must take no layout space while
  // empty (the game view is a fixed no-scroll column) — reveal it only
  // when there is a message to show. The lobby note is left as-is.
  document.querySelectorAll('.game-voice-note').forEach(el => { el.classList.toggle('hidden', !text); });
  if (text) toast(text);
}

// ICE servers for this session: TURN credentials when the server can
// mint them, STUN-only otherwise. Fetched once, on the Join Voice tap.
async function getIceServers() {
  if (voice.iceCache) return voice.iceCache;
  const r = await apiGet('/api/turn-credentials');
  if (r.ok && r.data && Array.isArray(r.data.iceServers) && r.data.iceServers.length) {
    voice.iceCache = r.data.iceServers;
  }
  return voice.iceCache || ICE_SERVERS;
}

async function joinVoice() {
  if (voice.joined) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof RTCPeerConnection === 'undefined') {
    return voiceNote('Voice chat needs a secure page (HTTPS or localhost) and a browser with microphone support.');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    return voiceNote('মাইক্রোফোনের অনুমতি দিন — Chrome-এর ⋮ মেনু → সেটিংস → সাইট সেটিংস → মাইক্রোফোনে এই সাইট Allow করুন, তারপর আবার মাইক চাপুন।');
  }
  voice.iceServers = await getIceServers();
  voice.stream = stream;
  voice.joined = true;
  voice.muted = false;
  ensureAudioCtx();
  if (mySeatId()) addAnalyser(mySeatId(), stream);
  send({ type: 'voice_join' });
  startMeter();
  voiceNote('');
  renderVoice(snap);
}

function leaveVoice(notify = true) {
  if (!voice.joined) return;
  voice.joined = false;
  voice.rejoinPending = false;
  [...voice.peers.keys()].forEach(closePeer);
  if (voice.stream) { voice.stream.getTracks().forEach(t => t.stop()); voice.stream = null; }
  voice.levels.clear();
  Tick.unregister('voiceMeter');
  if (notify) send({ type: 'voice_leave' });
  renderVoice(snap);
}

function toggleMute() {
  if (!voice.joined || !voice.stream) return;
  voice.muted = !voice.muted;
  voice.stream.getAudioTracks().forEach(t => { t.enabled = !voice.muted; });
  renderVoice(snap);
}

function onVoiceRoster(msg) {
  if (!voice.joined) return;
  // The late joiner sets up a connection to EVERY existing voice
  // member; adding the local track fires negotiationneeded, so the
  // joiner offers to all of them (perfect negotiation resolves any
  // simultaneous offers from the other side).
  for (const seatId of msg.peers || []) peerFor(seatId);
}

function onVoicePeerJoined(seatId) {
  if (!voice.joined) return;
  const p = voice.peers.get(seatId);
  if (p && (p.pc.connectionState === 'failed' || p.pc.connectionState === 'closed')) closePeer(seatId);
  peerFor(seatId); // ensure a connection exists; negotiation does the rest
}

async function flushIce(p) {
  const queued = p.iceQueue.splice(0, p.iceQueue.length);
  for (const c of queued) {
    try { await p.pc.addIceCandidate(new RTCIceCandidate(c)); } catch { /* stale candidate */ }
  }
}

async function onVoiceSignal(msg) {
  if (!voice.joined || !msg.data) return;
  const from = msg.fromSeatId;
  const data = msg.data;
  const p = peerFor(from);
  try {
    if (data.kind === 'offer') {
      const collision = p.makingOffer || p.pc.signalingState !== 'stable';
      p.ignoreOffer = !p.polite && collision;
      if (p.ignoreOffer) return; // the polite side's offer wins; ours stands
      if (collision) { try { await p.pc.setLocalDescription({ type: 'rollback' }); } catch { /* no local offer to roll back */ } }
      await p.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      await flushIce(p);
      const answer = await p.pc.createAnswer();
      await p.pc.setLocalDescription(answer);
      send({ type: 'voice_signal', toSeatId: from, data: { kind: 'answer', sdp: p.pc.localDescription } });
    } else if (data.kind === 'answer') {
      if (p.pc.signalingState === 'have-local-offer') {
        await p.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        await flushIce(p);
      }
    } else if (data.kind === 'ice') {
      if (!data.candidate) return;
      if (p.pc.remoteDescription) {
        try { await p.pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch { /* stale candidate */ }
      } else {
        p.iceQueue.push(data.candidate); // too early — queue, never drop
      }
    }
  } catch { /* a failed negotiation just means that peer stays silent */ }
}

function peerFor(seatId) {
  const existing = voice.peers.get(seatId);
  if (existing) return existing;
  const pc = new RTCPeerConnection({ iceServers: voice.iceServers || ICE_SERVERS });
  const p = {
    pc, audio: null, iceQueue: [], makingOffer: false, ignoreOffer: false, closed: false,
    // Perfect-negotiation roles by seat order: exactly one side of
    // each pair is polite (the higher seat number), so glare always
    // resolves the same way.
    polite: seatNum(mySeatId()) > seatNum(seatId),
  };
  voice.peers.set(seatId, p);
  // The remote audio element exists from the start (created on the
  // back of the Join Voice gesture), so mobile autoplay policies see
  // a user-activated element; the stream attaches on ontrack.
  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.playsInline = true;
  $('voice-audios').appendChild(audio);
  p.audio = audio;
  pc.onicecandidate = (ev) => {
    if (ev.candidate) send({ type: 'voice_signal', toSeatId: seatId, data: { kind: 'ice', candidate: ev.candidate } });
  };
  pc.ontrack = (ev) => {
    p.audio.srcObject = ev.streams[0];
    if (p.audio.play) p.audio.play().catch(() => { /* the pointerdown unlock retries */ });
    addAnalyser(seatId, ev.streams[0]);
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected' && p.audio && p.audio.srcObject && p.audio.play) {
      p.audio.play().catch(() => { /* unlock retries on next tap */ });
    }
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') closePeer(seatId);
  };
  pc.onnegotiationneeded = async () => {
    if (p.makingOffer || p.closed) return;
    p.makingOffer = true;
    try {
      const offer = await pc.createOffer();
      if (p.closed) return;
      await pc.setLocalDescription(offer);
      send({ type: 'voice_signal', toSeatId: seatId, data: { kind: 'offer', sdp: pc.localDescription } });
    } catch { /* peer will stay silent; game is unaffected */ } finally {
      p.makingOffer = false;
    }
  };
  if (voice.stream) voice.stream.getTracks().forEach(t => pc.addTrack(t, voice.stream));
  return p;
}

// Mobile autoplay unlock: any tap retries playback of remote audio.
document.addEventListener('pointerdown', () => {
  voice.peers.forEach(p => {
    if (p.audio && p.audio.srcObject && p.audio.play) p.audio.play().catch(() => { /* still blocked */ });
  });
}, { passive: true });

function closePeer(seatId) {
  const p = voice.peers.get(seatId);
  if (!p) return;
  p.closed = true;
  voice.peers.delete(seatId);
  voice.levels.delete(seatId);
  try { p.pc.close(); } catch { /* already closed */ }
  if (p.audio) p.audio.remove();
}

function ensureAudioCtx() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  if (!voice.ctx) voice.ctx = new AC();
  if (voice.ctx.state === 'suspended') voice.ctx.resume();
}

function addAnalyser(seatId, stream) {
  if (!voice.ctx) return;
  try {
    const src = voice.ctx.createMediaStreamSource(stream);
    const analyser = voice.ctx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    voice.levels.set(seatId, { analyser, data: new Uint8Array(analyser.frequencyBinCount) });
  } catch { /* speaking indicator is best-effort */ }
}

function startMeter() {
  if (Tick.has('voiceMeter')) return;
  // Tick job, not a raw interval: the speaking-indicator paints
  // land in the shared rAF batch and freeze while hidden.
  // classList.toggle with a force flag is already write-only-on-
  // change (no mutation when the class is already in that state).
  Tick.register('voiceMeter', 180, () => {
    voice.levels.forEach((L, seatId) => {
      L.analyser.getByteFrequencyData(L.data);
      let sum = 0;
      for (let i = 0; i < L.data.length; i++) sum += L.data[i];
      const speaking = sum / L.data.length > 12 && !(seatId === mySeatId() && voice.muted);
      document.querySelectorAll('[data-voice-mark="' + seatId + '"]').forEach(el => el.classList.toggle('speaking', speaking));
    });
  });
}

// Notify-hub (C): the in-game mic button — top-left of the game top
// bar, call-style. First tap joins voice (unmuted); further taps
// toggle mute. There is NO voice panel in the game view any more:
// the panel lives only in the room lobby.
function renderMicBtn() {
  const btn = $('btn-mic');
  if (!btn) return;
  const inGame = !$('view-game').classList.contains('hidden');
  const hasPeer = !!(snap && snap.seats && snap.seats.some(s => !s.isYou && !s.isBot));
  btn.classList.toggle('hidden', !(inGame && hasPeer));
  btn.classList.toggle('mic-live', voice.joined && !voice.muted);
  btn.classList.toggle('mic-muted', voice.joined && voice.muted);
  btn.classList.toggle('mic-off', !voice.joined);
  btn.textContent = !voice.joined ? '🎤' : (voice.muted ? '🔇' : '🎙️');
  btn.title = !voice.joined ? 'ভয়েসে জয়েন করুন' : (voice.muted ? 'মিউট খুলুন' : 'মিউট করুন');
}
const micBtn = $('btn-mic');
if (micBtn) micBtn.onclick = () => { if (!voice.joined) joinVoice(); else toggleMute(); };

function renderVoice(msg) {
  // Voice only makes sense with another human in the room — bot games hide it.
  const hasHumanPeer = !!(msg && msg.seats.some(s => !s.isYou && !s.isBot));
  document.querySelectorAll('.voice-panel').forEach(panel => {
    panel.classList.toggle('hidden', !hasHumanPeer);
    if (!hasHumanPeer) return;
    panel.querySelector('.voice-join').classList.toggle('hidden', voice.joined);
    panel.querySelector('.voice-mute').classList.toggle('hidden', !voice.joined);
    panel.querySelector('.voice-leave').classList.toggle('hidden', !voice.joined);
    panel.querySelector('.voice-mute').textContent = voice.muted ? '🔊 Unmute' : '🔇 Mute';
    const inVoice = msg.seats.filter(s => s.inVoice);
    panel.querySelector('.voice-status').textContent = voice.joined
      ? '— you are in voice'
      : inVoice.length ? '— ' + inVoice.length + ' in voice' : '';
    panel.querySelector('.voice-members').innerHTML = inVoice.length
      ? inVoice.map(s => `<span class="voice-member" data-voice-mark="${s.id}">🎤 ${esc(s.name)}${s.isYou ? ' (you)' : ''}</span>`).join('')
      : '<span class="muted">Nobody is in voice yet.</span>';
  });
  // Drop peer connections for seats that left the room entirely.
  if (voice.joined && msg) {
    const present = new Set(msg.seats.map(s => s.id));
    [...voice.peers.keys()].forEach(seatId => { if (!present.has(seatId)) closePeer(seatId); });
  }
  // The game view carries no voice panel (notify-hub) — only the
  // top-bar mic button reflects voice state there.
  renderMicBtn();
}

document.querySelectorAll('.voice-join').forEach(b => { b.onclick = joinVoice; });
document.querySelectorAll('.voice-mute').forEach(b => { b.onclick = toggleMute; });
document.querySelectorAll('.voice-leave').forEach(b => { b.onclick = () => leaveVoice(true); });

// ------------------------------------------------------------ round intro
// Staged round opening, layered over the (already dealt) start snapshot:
// the deck is visibly shuffled on the table, then cards are dealt one by
// one — a card-back flight from the deck to every seat in turn order,
// the player's own cards flipping face-up as they land — and only then
// does the first turn begin. Purely presentational: the server state is
// already final, game input is blocked while it runs (see the guards on
// the action handlers), and it is skipped for a round that has already
// begun (mid-round join / reconnect), which roundProgressed() detects.
const INTRO_DEFAULTS = { shuffleMs: 1100, flightMs: 210 };
let introState = null; // { phase, dealt: {seatId: n}, revealedMe, landed, total }

function tiltFor(cardId) {
  let h = 0;
  const s = String(cardId || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return (h % 9) - 4; // a natural, stable -4°..+4° resting tilt per card
}

// Board (board-1): the discard pile is THROWN, not stacked — the
// cards under the top rest at wide, varied angles with small
// offsets, like they were tossed onto the felt. The pose is a pure
// hash of the card id + its depth under the top, so the same pile
// state renders the exact same scatter on every snapshot — no
// jitter across re-renders, and a card keeps its pose while it
// stays inside the visible window of the pile.
function scatterFor(cardId, depth) {
  let h = 0;
  const s = String(cardId || '') + '#' + depth;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return {
    rot: (h % 29) - 14,       // −14°..+14°
    dx: ((h >> 5) % 13) - 6,  // −6..+6 px
    dy: ((h >> 10) % 11) - 5, // −5..+5 px
  };
}

// Board (board-1): paint the discard pile as a small thrown stack —
// the top card stays in flow (fx flights and the played-in bounce
// target it) with up to three previous cards scattered underneath
// at their hashed poses. Snapshots from before board-1 carry no
// discardTop and simply render the lone top card, as before.
// F8 (v5.26.9): the discard pile rebuilt its innerHTML on EVERY
// snapshot even when the top card had not changed. The pile's HTML
// is a pure function of the visible card ids + card skin + the
// colourblind setting (+ the snap.game dim flag cardHtml reads),
// so signature-guard it. The child-count check catches a pile
// wiped by any path outside this function.
let lastDiscardSig = null;
function discardSig(g) {
  if (!g) return '∅';
  const cards = (Array.isArray(g.discardTop) && g.discardTop.length ? g.discardTop : [g.topCard]).slice(-4);
  let cb = false;
  try { cb = !!(typeof fpSettings === 'function' && fpSettings().colorblind); } catch (e) { cb = false; }
  return cards.map(c => c.id).join(',') + '|skin:' + viewSkin + '|cb:' + (cb ? 1 : 0) + '|dim:' + ((typeof snap !== 'undefined' && snap && snap.game) ? 1 : 0);
}
function paintDiscardPile(g, msg) {
  const pileEl = $('discard-pile');
  if (!pileEl) return;
  const st = handDiffStats();
  // F8 (v5.26.9): cheap pre-guard — discardSig (card ids + skin +
  // colourblind + dim) is a fraction of the full HTML+transform
  // signature below; an unchanged pile skips the cardHtml builds.
  // The child-count check catches a pile wiped outside this
  // function. The full-signature guard + keyed diff below stay as
  // the backstop (v5.26.9-DIFF).
  const dCards = g ? (Array.isArray(g.discardTop) && g.discardTop.length ? g.discardTop : [g.topCard]).slice(-4) : [];
  const dSig = discardSig(g);
  if (dSig === lastDiscardSig && pileEl.childElementCount === dCards.length) { st.pileSkips++; return; }
  lastDiscardSig = dSig;
  // v5.26.9-DIFF (lag fix #1): the pile was innerHTML-rebuilt on
  // every snapshot. Signature-guard it; on change, keyed-diff by
  // card id. The pose is a pure hash of the card id + its depth
  // under the top, so the same pile state renders the exact same
  // scatter on every snapshot — the guard skips the pile entirely
  // on unchanged snapshots, and the diff reuses cards whose pose
  // did not move. Reuse is decided by a stored signature (the
  // transform rides in an inline style, whose serialised form is
  // not a safe string comparison), never by outerHTML.
  if (!g) {
    if (lastPileSig === 'E') { st.pileSkips++; return; }
    lastPileSig = 'E';
    pileEl.innerHTML = '';
    return;
  }
  const cards = (Array.isArray(g.discardTop) && g.discardTop.length ? g.discardTop : [g.topCard]).slice(-4);
  // DOM order is top card first, then the cards underneath, newest
  // to oldest — the same order the old innerHTML build produced.
  const items = [];
  for (let fromTop = 0; fromTop < cards.length; fromTop++) {
    const c = cards[cards.length - 1 - fromTop];
    const html = cardHtml(c, false, false, fromTop === 0 ? undefined : 'pile-under');
    let transform;
    if (fromTop === 0) {
      transform = 'rotate(' + tiltFor(c.id) + 'deg)';
    } else {
      const pose = scatterFor(c.id, fromTop);
      transform = 'translate(' + pose.dx + 'px, ' + pose.dy + 'px) rotate(' + pose.rot + 'deg)';
    }
    items.push({ id: c.id, html, transform, sig: html + '|tf:' + transform });
  }
  const sig = items.map(x => x.sig).join('~');
  if (sig === lastPileSig) { st.pileSkips++; return; }
  lastPileSig = sig;
  st.pileDiffs++;
  const byId = new Map();
  for (const el of pileEl.querySelectorAll('.card')) byId.set(el.dataset.id, el);
  const wanted = new Set(items.map(x => x.id));
  items.forEach((item, j) => {
    const old = byId.get(item.id);
    if (old && old._pileSig === item.sig) {
      if (pileEl.children[j] !== old) pileEl.insertBefore(old, pileEl.children[j] || null);
    } else {
      const el = mkElFromHtml(item.html);
      el.style.transform = item.transform;
      el._pileSig = item.sig;
      if (old) old.replaceWith(el);
      else pileEl.insertBefore(el, pileEl.children[j] || null);
      // replaceWith leaves the new card at the old card's position —
      // move it into place when the pile window also slid (see the
      // same note in renderHandDiff).
      if (pileEl.children[j] !== el) pileEl.insertBefore(el, pileEl.children[j] || null);
    }
  });
  for (const el of [...pileEl.querySelectorAll('.card')]) {
    if (!wanted.has(el.dataset.id)) el.remove();
  }
  // Shop REMOVED (v5.26.7): no cardtheme on the top discard card —
  // the plain card always applies.
  const els = pileEl.querySelectorAll('.card');
  if (els[0]) delete els[0].dataset.cardtheme;
}

function roundProgressed(msg) {
  const g = msg.game;
  if (!g) return true;
  if (msg.seats.some(s => s.cardCount !== 7)) return true;
  const playedTypes = ['played', 'drew', 'timeout', 'skipped', 'reversed', 'color_chosen', 'took_pending', 'pending', 'caught'];
  return (msg.events || []).some(e => playedTypes.includes(e.type));
}

function runIntro(msg) {
  // M8 (v5.26.9): a fast player can deal the next round <4.6 s after
  // the win burst, while ~90 confetti pieces are still falling — each
  // is its own compositor layer over the new game. The celebration
  // already played at round end; a fresh round owns the screen now,
  // so drop any leftovers (and the pending sweep timer).
  const confBox = $('confetti');
  if (confBox) confBox.innerHTML = '';
  if (fxConfettiTimer) { clearTimeout(fxConfettiTimer); fxConfettiTimer = null; }
  const T = Object.assign({}, INTRO_DEFAULTS, window.UNO_INTRO_TIMING || {});
  const total = msg.seats.length * 7;
  const stagger = Math.max(12, Math.min(38, Math.round(1700 / Math.max(1, total))));
  const st = introState = { phase: 'shuffle', dealt: {}, revealedMe: 0, landed: 0, total };
  window.__intro = st;
  $('view-game').classList.add('intro-on');

  // Phase 1 — the shuffle: a riffle visual over the draw pile.
  const pile = $('draw-pile');
  const pr = pile ? pile.getBoundingClientRect() : null;
  let shEl = null;
  if (pr && pr.width) {
    shEl = document.createElement('div');
    shEl.className = 'shuffle-fx';
    shEl.innerHTML = '<div class="sh-half sh-l"></div><div class="sh-half sh-r"></div><div class="card back sh-top">' + backInner() + '</div>';
    shEl.style.left = pr.left + 'px';
    shEl.style.top = pr.top + 'px';
    shEl.style.width = pr.width + 'px';
    shEl.style.height = pr.height + 'px';
    document.body.appendChild(shEl);
  }

  setTimeout(() => {
    if (shEl) shEl.remove();
    if (introState !== st) return;
    st.phase = 'deal';
    try { sfx('deal'); } catch { /* sound must never break the intro */ }
    // Phase 2 — deal one by one, round-robin in seat order
    // (v5.26.10 visual-wow #1: vwDealAnimate, demo scene 1).
    // Seats are passed as snapshot descriptors ({ id, isYou }) — the
    // deal resolves each seat's element FRESH per card (board-hooks
    // §0a.1: seat elements are destroyed/recreated on ringSig change,
    // so no element is ever cached across the deal). The landed hand
    // card is likewise re-queried here: renderGame rebuilds #my-hand
    // on every snapshot during the intro, so a captured node may
    // already be detached when its flight lands.
    vwDealAnimate(msg.seats, {
      fromRect: pr, rounds: 7, flightMs: T.flightMs, staggerMs: stagger,
      onLand: (seat, round) => {
        if (introState !== st) return;
        st.landed++;
        if (seat.isYou) {
          st.revealedMe = Math.max(st.revealedMe, round + 1);
          const el = document.querySelectorAll('#my-hand .card')[round];
          if (el) el.classList.remove('intro-hidden');
        } else {
          st.dealt[seat.id] = (st.dealt[seat.id] || 0) + 1;
        }
        if (st.landed >= st.total) finishIntro(st);
      },
      onDone: () => finishIntro(st),
    });
    // Layout-less environments still complete on the same schedule.
    setTimeout(() => finishIntro(st), total * stagger + T.flightMs + 400);
  }, T.shuffleMs);
}

function finishIntro(st) {
  if (introState !== st) return;
  st.phase = 'done';
  introState = null;
  window.__intro = st;
  $('view-game').classList.remove('intro-on');
  if (snap) renderGame(snap);
}

// ------------------------------------------------------------ visual-wow #1 — deal animation (v5.26.10)
// Owner-approved demo scene 1 (2026-11-28 05:04): when a round starts,
// cards fly one by one from the deck to every player's seat — 2–12
// seats, resolved from the live Sunset-board DOM at call time, never
// hardcoded positions. Compositor-only: each flight animates transform
// + opacity (Web Animations API) on a cloned card-back; clones are
// removed when they land. The deal runs FIRST; the normal hand render
// proceeds only after it finishes (runIntro's finishIntro re-renders).
//   vwDealAnimate(seats, opts)
//     seats: array of seat descriptors ({ id, isYou } — the snapshot
//       msg.seats entries). Seat/hand elements are NEVER cached: each
//       flight re-queries its target fresh (board-hooks §0a.1 — seat
//       elements are destroyed/recreated on ringSig change, and
//       #my-hand's children are rebuilt on every snapshot during the
//       intro). Bare DOM elements are tolerated too (rect read fresh
//       at use time). Targets are resolved by vwDealSeatRect below.
//     opts: { fromRect, rounds (cards per seat, default 7), flightMs,
//             staggerMs, onLand(seat, round), onDone() }
//   Degraded-client gate: when cfDegraded() is true no flight clones
//   are created at all — cards still land on the same schedule (so
//   the hand reveals and the intro completes), just without motion.
//   onLand fires per card as it lands (round = 0-based card index for
//   that seat); onDone fires once when every card has landed. Both are
//   timer-guarded, so a lost animation can never stall the deal.
//   Stagger note: the demo loops 4 cards at ~0.3 s apart; a literal
//   0.3 s per card over a real 7-card deal to 12 seats would take ~25 s,
//   so the stagger scales with the card count (same formula the intro
//   already used) — the whole deal still lands in ~1.7–2 s, one card
//   after another, deck to seat, exactly like the demo's rhythm.
function vwDealAnimate(seats, opts) {
  opts = opts || {};
  const list = Array.isArray(seats) ? seats : [];
  const rounds = Math.max(1, opts.rounds || 7);
  const flightMs = opts.flightMs || 210;
  const total = Math.max(1, list.length * rounds);
  const stagger = typeof opts.staggerMs === 'number'
    ? opts.staggerMs
    : Math.max(12, Math.min(38, Math.round(1700 / total)));
  const fromRect = opts.fromRect || null;
  // Degraded-client gate (cfDegraded, same gate the v5.26.9 card
  // feedback uses): skip the clones entirely. The typeof guard keeps
  // this safe if the function is ever lifted without its neighbours.
  const degraded = (typeof cfDegraded === 'function') && cfDegraded();
  let landed = 0, done = false;
  const finish = () => { if (!done) { done = true; if (opts.onDone) opts.onDone(); } };
  const landOne = (seat, round) => {
    if (opts.onLand) { try { opts.onLand(seat, round); } catch { /* decorative only */ } }
    landed++;
    if (landed >= total) finish();
  };
  let seq = 0;
  for (let round = 0; round < rounds; round++) {
    for (const seat of list) {
      const delay = seq * stagger;
      seq++;
      // Degraded: no clone, just land on schedule.
      if (degraded) { setTimeout(() => landOne(seat, round), delay + flightMs); continue; }
      // getToRect is a closure: the target rect is resolved when the
      // flight STARTS, not when it is scheduled (see vwDealFly).
      vwDealFly(fromRect, () => vwDealSeatRect(seat, round), delay, flightMs, () => landOne(seat, round));
    }
  }
  // Layout-less environments still complete on the same schedule.
  setTimeout(finish, total * stagger + flightMs + 400);
  return total * stagger + flightMs;
}
// Seat target for one deal flight, resolved FRESH on every call —
// never a cached element (board-hooks §0a.1). My card: the live
// #my-hand child for this round, else the hand fan centre. Opponent:
// the live .opp pod for this seat id, card-sized and centred on it.
// A bare DOM element (or { el }) is read fresh the same way.
function vwDealSeatRect(seat, round) {
  if (!seat) return null;
  const el = seat.getBoundingClientRect ? seat : (seat.el || null);
  if (el && el.getBoundingClientRect) {
    const r = el.getBoundingClientRect();
    return r && r.width ? cardRectAround(r, 40, 58) : null;
  }
  if (seat.isYou) {
    const cardEl = document.querySelectorAll('#my-hand .card')[round];
    if (cardEl) {
      const r = cardEl.getBoundingClientRect();
      if (r && r.width) return r;
    }
    const hand = document.getElementById('my-hand');
    if (hand) {
      const r = hand.getBoundingClientRect();
      if (r && r.width) return cardRectAround(r, 40, 58);
    }
    return null;
  }
  if (seat.id == null) return null;
  const pod = document.querySelector('#opponents .opp[data-voice-mark="' + seat.id + '"]');
  if (!pod) return null;
  const r = pod.getBoundingClientRect();
  return r && r.width ? cardRectAround(r, 40, 58) : null;
}
// Exposed for the integration agent / live verification (console call).
if (typeof window !== 'undefined') window.vwDealAnimate = vwDealAnimate;

// One card-back flight from the deck to a seat. The target rect is
// resolved LAZILY — getToRect() runs when the flight actually STARTS,
// not when it is scheduled (board-hooks §0a.1: seat elements are
// destroyed/recreated on ringSig change, so a rect read at schedule
// time can be stale by flight time). Compositor rules: JS writes
// transform/opacity ONLY — the clone's size and anchor are static
// CSS (.vw-deal-fly: fixed, left: 0, top: 0, 40x58), so the flight
// positions it purely with translate (centre to centre) + scale
// (40px base to the deck/seat card size). State progression is driven
// by timers (never by the animation itself), so a missing or
// interrupted animation can never stall the deal.
function vwDealFly(fromRect, getToRect, delayMs, flightMs, onLand) {
  let done = false;
  const land = () => { if (!done) { done = true; if (onLand) onLand(); } };
  const start = () => {
    let toRect = null;
    try { toRect = getToRect(); } catch { toRect = null; }
    if (!fromRect || !fromRect.width || !toRect || !toRect.width) {
      setTimeout(land, flightMs);
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'vw-deal-fly';
    wrap.innerHTML = backCardHtml();
    document.body.appendChild(wrap);
    // Centres + uniform scales from the 40px clone base (the clone's
    // transform-origin is its centre, so translate() moves the centre
    // and scale/rotate happen about it — same flight shape as the old
    // dealFly, with no layout writes at all).
    const dcx = fromRect.left + fromRect.width / 2;
    const dcy = fromRect.top + fromRect.height / 2;
    const scx = toRect.left + toRect.width / 2;
    const scy = toRect.top + toRect.height / 2;
    const sDeck = fromRect.width / 40;
    const sSeat = toRect.width / 40;
    const s0 = sDeck * 0.6;                 // demo: fade in small at the deck
    const sMid = (sDeck + sSeat) / 2;
    const midX = dcx + (scx - dcx) * 0.6;   // 60% along, lifted 16px
    const midY = dcy + (scy - dcy) * 0.6 - 16;
    const at = (cx, cy, s, rot, rotY) =>
      `perspective(800px) translate(${cx - 20}px, ${cy - 29}px) rotate(${rot}deg) rotateY(${rotY}deg) scale(${s})`;
    const endTf = at(scx, scy, sSeat, 6, 0);
    if (wrap.animate) {
      try {
        // Demo scene 1: fade in small at the deck, fly, land full-size
        // at the seat. Transform + opacity only, compositor-only.
        const anim = wrap.animate([
          { transform: at(dcx, dcy, s0, 0, 0), opacity: 0 },
          { transform: at(dcx, dcy, s0, 0, 0), opacity: 1, offset: 0.18 },
          { transform: at(midX, midY, sMid, 3, 30), opacity: 1, offset: 0.6 },
          { transform: endTf, opacity: 1 },
        ], { duration: flightMs, easing: 'cubic-bezier(.3,.7,.3,1)', fill: 'forwards' });
        anim.onfinish = () => { wrap.remove(); land(); };
      } catch { setTimeout(() => { wrap.remove(); land(); }, flightMs); }
    } else {
      wrap.style.transform = at(dcx, dcy, s0, 0, 0);
      wrap.style.transitionDuration = flightMs + 'ms';
      requestAnimationFrame(() => requestAnimationFrame(() => {
        wrap.style.transform = endTf;
      }));
      setTimeout(() => { wrap.remove(); land(); }, flightMs + 60);
    }
    setTimeout(land, flightMs + 1500); // a lost animation never stalls the deal
  };
  setTimeout(start, delayMs);
  setTimeout(land, delayMs + flightMs + 1500); // a lost start never stalls the deal
}

// ------------------------------------------------------------ presentation FX
// Pure presentation: sounds, animations, confetti. Reads snapshots and
// diffs them; never sends protocol messages and never touches game state.
let fxPrev = null;
let fxRects = null; // element rects captured just before each re-render (flight sources)
let fxDealKey = '';
let fxEndKey = '';
let fxPopTimer = null;
let fxConfettiTimer = null;

// ------------------------------------------------------------ game fit (urgent fix)
// The game view never scrolls, so the scene must fit the ACTUAL
// visible height at every size — the first live check found the hand
// clipped even in a tall column: 100dvh overstated the visible
// height there, the pile cards kept a fixed 93px, and the fan was
// sized from a flat 15.5%-of-viewport guess. Now everything is
// measured and shrunk to fit:
//  - fitHandCardWidth: the fan gets exactly the measured space
//    between the hand's top edge and the bottom of the game view;
//  - fitPileHeight: the two piles + count label + rim allowance fit
//    the scene's real height;
//  - fitGameScene: trusts visualViewport when it reports less than
//    the view's dvh height, and stamps both sizes as CSS vars.
function fitHandCardWidth(count, handClientWidth, availPx) {
  if (count <= 0 || handClientWidth <= 0) return 56;
  const byWidth = Math.floor((handClientWidth - 24) / (1 + (count - 1) * 0.58));
  if (availPx > 0) {
    // measured fit: card height (1.45 × width) + the hand's own
    // vertical padding (16px) must stay inside availPx.
    const byHeight = Math.floor((availPx - 22) / 1.45);
    return Math.max(26, Math.min(56, byWidth, byHeight));
  }
  const byHeight = Math.floor((window.innerHeight * 0.155) / 1.45);
  return Math.max(30, Math.min(56, byWidth, Math.max(34, byHeight)));
}
function fitPileHeight(sceneH) {
  // fallback scene: the piles sit side-by-side in one row, so one
  // pile height + the count label and table padding must fit.
  // Board (board-1): the cap rose 93 → 114px (~+23% bigger piles,
  // owner-approved) — the sceneH − 52 bound still guarantees the
  // pile row can never outgrow the scene on short screens.
  return Math.max(46, Math.min(114, sceneH - 52));
}
// Friend-room fit (2026-11-23): the hand is NOT the last block in
// the game view — the chat panel sits BELOW #my-area when open.
// Measuring the fan against the view's bottom edge oversized it by
// the panel's full height, and the flex column took the excess out
// of the only flexible row — the table scene — crushing the piles
// to nothing in big rooms (bot games, where the panel stays hidden,
// measured correctly by accident). handAvailPx measures to the
// first VISIBLE block below the hand instead; a scene starved
// below SCENE_FIT_MIN also takes its deficit out of the fan, so
// the table always keeps room for the piles. (The voice panel that
// originally motivated this fix was removed from the game view by
// the notify-hub build — voice is a top-bar mic button now.)
const SCENE_FIT_MIN = 104;
function handAvailPx(view, handEl) {
  const vRect = view.getBoundingClientRect();
  const hRect = handEl.getBoundingClientRect();
  if (vRect.height <= 0) return 0;
  let limit = vRect.bottom;
  for (const el of [$('chat-panel-game')]) {
    if (el && !el.classList.contains('hidden')) {
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.top > hRect.top && r.top < limit) limit = r.top;
    }
  }
  return Math.max(0, limit - hRect.top);
}
// v5.26.7 SUNSET BOARD — ring fit (fit-sizing.md §1.1, verbatim).
// D4 neighbour-clearance gap for the vertical side pair (§3.3):
// 9p 0.95, 10p 0.72, 11p 0.73, 12p 0.73. For 2–8p the binding pair
// is diagonal, so D4 comes from bisection instead (ringFitD4Bisection
// below) — the closed form with a vertical g_min would understate
// it there (e.g. 6p/360x640: closed form 25.1px vs bisected 30.5px).
const RING_FIT_G_MIN = { 9: 0.95, 10: 0.72, 11: 0.73, 12: 0.73 };
// Pile ladder (§1.1; fix (d) applied — see fitGameScene): pileH and
// the pile row's half extents. RY_MIN = (pileH + 20 count label +
// 24 table padding) / 2; RX_MIN = (2*(pileH/1.45) + 58 colour gem +
// 16 gaps + 20 table side padding) / 2. The ladder steps down ONLY
// when D3 is what pushes min(D1,D2,D3) below 24; D4 never triggers
// a pile step (piles do not affect neighbour clearance).
const RING_FIT_LADDER = [
  { pileH: 114, ryMin: 79, rxMin: 126 },
  { pileH: 96, ryMin: 70, rxMin: 113 },
  { pileH: 80, ryMin: 62, rxMin: 102 },
];
// D4 by bisection (§3.3 method, for n <= 8 where the binding pair is
// diagonal): the largest seat diameter D at which every pair of
// seats keeps 2px clearance on at least one axis of the live box
// (1.72D wide; 1.12D+74 tall: crown K=0.40D+16 above centre, stack
// L=0.72D+58 below). margin(D) is the tightest pairwise margin
// (positive = overlap); it falls monotonically as D shrinks (RX/RY
// grow, the box shrinks), so bisection on [-2] is valid. Returns a
// large number when even D=44 clears (never binds), 0 when not even
// D=0 clears (not reached for n<=8 at real viewports).
function ringFitD4Bisection(table, sceneW, sceneH, T, B) {
  function marginAt(d) {
    const rx = (sceneW / 2 - 2 - 0.68 * d) / 1.11;
    const ry = (sceneH - 8 - 1.12 * d - 74) / (T + B);
    if (rx <= 0 || ry <= 0) return 1e9;
    const boxW = 1.72 * d;
    const boxH = 1.12 * d + 74;
    let worst = -1e9;
    for (let i = 0; i < table.length; i++) {
      for (let j = i + 1; j < table.length; j++) {
        const dxPx = Math.abs(table[i][0] - table[j][0]) * rx;
        const dyPx = Math.abs(table[i][1] - table[j][1]) * ry;
        const m = Math.min(boxW - dxPx, boxH - dyPx);
        if (m > worst) worst = m;
      }
    }
    return worst;
  }
  if (marginAt(44) <= -2) return 1e9;
  if (marginAt(0) > -2) return 0;
  let lo = 0, hi = 44;
  for (let k = 0; k < 20; k++) {
    const mid = (lo + hi) / 2;
    if (marginAt(mid) <= -2) lo = mid; else hi = mid;
  }
  return lo;
}
// Pure ring fit (fit-sizing §1.1, verbatim): given the scene size in
// px and the seat count, returns { d, pileH, rx, ry, shiftUp } — the
// seat diameter, the ladder pile height that produced it, the fitted
// felt half-axes, and the felt centre shift (+ = felt centre above
// scene centre). Null when there is no ring (n < 2) or no scene.
// Inputs are measured live by fitGameScene, never hard-coded px.
//   D1 = f * sceneW            (f = photo-D fraction; f_eff(12) = 0.080)
//   D2 = (sceneW/2 - 2 - 1.11*RX_MIN) / 0.68
//   D3 = (sceneH - 82 - (T+B)*RY_MIN) / 1.12
//   D4 = closed form (n>=9) | bisection (n<=8, diagonal pair binds)
//   D  = max(24, min(D1, D2, D3, D4, 44))
//   RX = (sceneW/2 - 2 - 0.68*D) / 1.11
//   RY = (sceneH - 8 - 1.12*D - 74) / (T+B)
//   shiftUp = (topGap - botGap)/2
// The pile ladder steps down ONLY when D3 is what pushes
// min(D1,D2,D3) below 24; D4 never triggers a pile step. KNOWN
// NON-FIT: at 360x640, 9-12p, D floors at 24px and the side stacks
// overlap by ~29-37px (fit-sizing §3.3) — the remedies are OWNER
// DECISIONS, pending; this clamps at 24 and lets the overlap show.
function ringFitClamp(sceneW, sceneH, n) {
  if (n < 2 || sceneW <= 0 || sceneH <= 0) return null;
  const nn = Math.min(n, 12);
  const table = RING_SLOTS[nn];
  const f = RING_PHOTO_D[nn] || 0.085;
  let T = 0, B = 0;
  for (const p of table) { if (-p[1] > T) T = -p[1]; if (p[1] > B) B = p[1]; }
  let pileH = 114, d1 = 0, d2 = 0, d3 = 0;
  for (let li = 0; li < RING_FIT_LADDER.length; li++) {
    const rung = RING_FIT_LADDER[li];
    pileH = rung.pileH;
    d1 = f * sceneW;
    d2 = (sceneW / 2 - 2 - 1.11 * rung.rxMin) / 0.68;
    d3 = (sceneH - 82 - (T + B) * rung.ryMin) / 1.12;
    if (Math.min(d1, d2, d3) >= 24) break;
    if (d3 <= d1 && d3 <= d2 && li + 1 < RING_FIT_LADDER.length) continue;
    break;
  }
  let d4;
  if (nn >= 9) {
    const gMin = RING_FIT_G_MIN[nn];
    d4 = (gMin * (sceneH - 82) - 76 * (T + B)) / (1.12 * (T + B + gMin));
  } else {
    d4 = ringFitD4Bisection(table, sceneW, sceneH, T, B);
  }
  const d = Math.max(24, Math.min(d1, d2, d3, d4, 44));
  const rx = (sceneW / 2 - 2 - 0.68 * d) / 1.11;
  const ry = (sceneH - 8 - 1.12 * d - 74) / (T + B);
  const topGap = sceneH / 2 - T * ry - (0.40 * d + 16);
  const botGap = sceneH - (sceneH / 2 + B * ry + 0.72 * d + 58);
  const shiftUp = (topGap - botGap) / 2;
  return { d, pileH, rx, ry, shiftUp };
}
// v5.26.9-DIFF — fitGameScene rect cache (lag fix #1, rect caching):
// the fit reads live geometry on every snapshot (view/scene/hand
// client sizes + handAvailPx's getBoundingClientRect pass) even
// though the geometry only moves on resize, seat-count change,
// chat-panel or turn-bar toggle, or a hand-size change. The cache key
// below covers every input that can move those rects; on a key hit
// the cached rects are reused and the (identical) style writes are
// skipped — only the hand-fan width can still move, and only when
// the card count moved (see fitHandWidth). fitGameScene is the SOLE
// writer of --seat-d / --felt-rx / --felt-ry / --ring-cy-shift /
// --pile-h / --hw, so skipping an identical write cannot drift the
// layout. A resize / orientationchange moves innerWidth/innerHeight,
// so the key invalidates itself — no separate invalidation needed.
// Staleness self-heals: the key is computed from live DOM at every
// call, so any layout change the key missed forces a full re-measure
// on the very next snapshot.
let fitCache = null; // { key, count, sceneH, availPx }
function fitGeometryKey(seatCount) {
  const view = $('view-game');
  const scene = $('table-scene');
  const handEl = $('my-hand');
  const chatEl = $('chat-panel-game');
  const barEl = $('turn-order-bar');
  const vv = window.visualViewport;
  const handCount = handEl ? handEl.querySelectorAll('.card').length : 0;
  return [
    window.innerWidth, window.innerHeight,
    vv && vv.height > 0 ? vv.height : 0,
    seatCount,
    chatEl ? (chatEl.classList.contains('hidden') ? 'ch' : 'cv' + chatEl.clientHeight) : 'cn',
    barEl ? (barEl.classList.contains('hidden') ? 'bh' : 'bv') : 'bn',
    scene ? scene.clientWidth : 0, scene ? scene.clientHeight : 0,
    view ? view.clientHeight : 0,
    handEl ? handEl.clientWidth : 0, handCount,
  ].join('|');
}
// v5.26.9-DIFF: re-fit ONLY the hand-fan width for the hand just
// rendered. fitGameScene runs at the top of renderGame, when the DOM
// still shows the previous snapshot's hand — so its --hw is one
// snapshot stale whenever the hand size changes (live today, with FX
// off, the applyFxInner re-fit that used to correct it never runs).
// This takes over that job with one fresh measure, and only when the
// card count actually moved; otherwise it is a no-op. Called from
// renderGame right after the hand block.
function fitHandWidth() {
  const view = $('view-game');
  const handEl = $('my-hand');
  if (!view || view.classList.contains('hidden') || !handEl || handEl.clientWidth <= 0) return;
  const count = handEl.querySelectorAll('.card').length;
  if (count <= 0) return;
  if (fitCache && fitCache.count === count) return; // top fit already sized this hand
  let availPx = handAvailPx(view, handEl);
  const scene = $('table-scene');
  const sceneH = scene ? scene.clientHeight : 0;
  if (sceneH > 0 && sceneH < SCENE_FIT_MIN) availPx = Math.max(0, availPx - (SCENE_FIT_MIN - sceneH));
  handEl.style.setProperty('--hw', fitHandCardWidth(count, handEl.clientWidth, availPx) + 'px');
  // Refresh the cached count/rects, but NOT the key: the key still
  // encodes the pre-render geometry, so the next snapshot does one
  // full re-fit and re-validates everything (a bar toggle between
  // the top fit and here would otherwise be cached over).
  if (fitCache) { fitCache.count = count; fitCache.availPx = availPx; fitCache.sceneH = sceneH; }
}

// F8 (v5.26.9): fitGameScene ran TWICE per snapshot — renderGame
// at the top of the pass plus applyFxInner's hand-density block —
// and every run reads layout (clientWidth/Height) and writes fitted
// geometry. One fit per snapshot is enough: both call sites share
// this guard, keyed on snapSeq. The resize / orientationchange
// listeners still call fitGameScene directly — they are outside the
// snapshot pass and are never deduped here.
let fitSnapSeqDone = -1;
function fitGameSceneForSnapshot(seatCountArg) {
  if (fitSnapSeqDone === snapSeq) return;
  fitSnapSeqDone = snapSeq;
  fitGameScene(seatCountArg);
}
function fitGameScene(seatCountArg) {
  const view = $('view-game');
  if (!view || view.classList.contains('hidden')) return;
  const seatCount = (typeof seatCountArg === 'number' && seatCountArg >= 2)
    ? seatCountArg
    : document.querySelectorAll('#opponents .opp').length;
  // Rect cache (see above): identical geometry → every write below
  // would repeat the same values, including handAvailPx's
  // getBoundingClientRect reads. Skip the whole pass.
  const fitKey = fitGeometryKey(seatCount);
  if (fitCache && fitCache.key === fitKey) return;
  let fitCount = 0;
  let fitAvailPx = 0;
  const vv = window.visualViewport;
  if (vv && vv.height > 0 && view.clientHeight > vv.height + 2) {
    view.style.height = vv.height + 'px';
    view.style.maxHeight = vv.height + 'px';
  } else if (view.style.height) {
    view.style.height = '';
    view.style.maxHeight = '';
  }
  const scene = $('table-scene');
  let sceneH = 0;
  if (scene && scene.clientHeight > 0) sceneH = scene.clientHeight;
  // Fix (d) — pile-row compaction (fit-sizing §1.3, REQUIRED at
  // <=390px wide): without it the live pile row is 291px wide
  // (RX_MIN 146) and D2 lands at 8.7px at 360 wide — infeasible at
  // any legible D. At <=390px viewport width the game-view overrides
  // are compacted here (pile gap 20->8px, colour gem 66->58px,
  // #table side padding 14->10px), so the pile row is 251px
  // (RX_MIN 126) and D2 stays feasible. The ladder below already
  // assumes the compacted row; these inline styles make the
  // assumption true until the CSS slice adopts the same values (then
  // they are redundant but harmless). Above 390px the overrides are
  // cleared so the live CSS values apply.
  const narrow = window.innerWidth <= 390;
  const pileAreaEl = $('pile-area');
  const gemEl = $('color-indicator');
  const tableEl = $('table');
  if (pileAreaEl) pileAreaEl.style.gap = narrow ? '8px' : '';
  if (gemEl) { gemEl.style.width = narrow ? '58px' : ''; gemEl.style.height = narrow ? '58px' : ''; }
  if (tableEl) tableEl.style.padding = narrow ? '12px 10px' : '';
  // v5.26.7 SUNSET BOARD — ring fit (fit-sizing §1.1, verbatim;
  // the pure math lives in ringFitClamp above so it is unit-testable
  // against the §1.4 worked tables). Inputs are measured live each
  // call, never hard-coded px: sceneW/sceneH = #table-scene client
  // size; n = seat count; f = photo-D fraction of scene width
  // (RING_PHOTO_D; f_eff(12) = 0.080 per Geometry B — the spec's
  // 0.085 breaks the monotonic shrink series); T = max |dy| on the
  // top row, B = max dy on the bottom row (derived from the same
  // RING_SLOTS table ringSlots uses — no second transcription).
  // Sets --seat-d, --felt-rx, --felt-ry, --ring-cy-shift on the scene
  // and --pile-h (the ladder pileH that produced D) on the view. The
  // CSS slice sizes #table from --felt-rx/--felt-ry and shifts it by
  // --ring-cy-shift; ringSeatHtml positions seats from the same fitted
  // RX/RY (renderGame reads these vars back), so seats sit on the
  // felt ellipse. KNOWN NON-FIT (do not work around it): at 360x640,
  // 9-12p, D4 is 3.8px (9p) and negative for 10-12p — D floors at
  // 24px and the side stacks overlap by ~29-37px (fit-sizing §3.3).
  // The remedies are OWNER DECISIONS, pending; this code clamps at
  // 24 and lets the overlap show rather than inventing a compaction
  // or a seat cap.
  const fit = (scene && scene.clientWidth > 0 && sceneH > 0 && seatCount >= 2)
    ? ringFitClamp(scene.clientWidth, sceneH, seatCount) : null;
  if (fit) {
    scene.style.setProperty('--seat-d', fit.d + 'px');
    scene.style.setProperty('--felt-rx', fit.rx + 'px');
    scene.style.setProperty('--felt-ry', fit.ry + 'px');
    scene.style.setProperty('--ring-cy-shift', fit.shiftUp + 'px');
    view.style.setProperty('--pile-h', fit.pileH + 'px');
  } else if (sceneH > 0) {
    // No ring (lobby / fewer than 2 seats): piles keep the old
    // height rule (fitPileHeight) — the ladder needs a seat count.
    view.style.setProperty('--pile-h', fitPileHeight(sceneH) + 'px');
  }
  const handEl = $('my-hand');
  if (handEl && handEl.clientWidth > 0) {
    const count = handEl.querySelectorAll('.card').length;
    if (count > 0) {
      let availPx = handAvailPx(view, handEl);
      // starved scene: the fan yields the deficit to the table
      if (sceneH > 0 && sceneH < SCENE_FIT_MIN) availPx = Math.max(0, availPx - (SCENE_FIT_MIN - sceneH));
      handEl.style.setProperty('--hw', fitHandCardWidth(count, handEl.clientWidth, availPx) + 'px');
      fitCount = count;
      fitAvailPx = availPx;
    }
  }
  fitCache = { key: fitKey, count: fitCount, sceneH, availPx: fitAvailPx };
}
window.addEventListener('resize', fitGameScene);
window.addEventListener('orientationchange', fitGameScene);

function applyFx(msg) {
  // FX-OFF (v5.26.7, owner 2026-11-27): with FX off, applyFxInner's
  // render work is a DUPLICATE pass — renderGame (which runs first in
  // onSnapshot) already paints my avatar + level frame (app.js:2133),
  // runs fitGameScene (app.js:1953), and owns the turn ring / UNO
  // state / seat highlights. Agent 52 measured applyFxInner at
  // ~251 ms/snapshot with FX fully off (n=38; ~75% inline code +
  // layout flushes) and showed skipping it is safe with two
  // carve-outs. The lite path below keeps exactly those carve-outs
  // (deal intro + sounds/voice/vibrate) plus the three cheap banner
  // class toggles; everything else (avatar repaint, hand-density +
  // fitGameScene, card flights, opp flashes, colour splash) is
  // skipped. fxPrev is still advanced here, after the lite path has
  // read the previous snapshot. Safe default: if fx.js failed to
  // load (no window.FX), the full path runs as before.
  if (window.FX && window.FX.FX_ENABLED === false) {
    try { applyFxLite(msg); } catch { /* presentation must never break the game */ }
    fxPrev = msg;
    return;
  }
  try { applyFxInner(msg); } catch { /* presentation must never break the game */ }
  fxPrev = msg;
}

// FX-OFF lite path (v5.26.7) — see applyFx above. Deliberately
// contains NO getBoundingClientRect / offsetWidth / innerHTML /
// querySelector(All) / fitGameScene / flyCard / markOpp / splashColor
// / paintAvatarEl / paintLevelFrame calls: pure data comparison
// against the previous snapshot + 3 class toggles + the intro gate +
// sound/voice/vibrate. Expected cost <5 ms/snapshot (agent 52 §4)
// vs ~251 ms for the full pass.
function applyFxLite(msg) {
  const g = msg.game;
  const pg = fxPrev && fxPrev.game;

  // banner visibility + my-turn scene state (3 cheap class toggles;
  // the banner TEXT is set by renderGame — this only shows it).
  const tb = $('turn-banner');
  tb.classList.toggle('show', !!tb.textContent.trim());
  tb.classList.toggle('mine', !!(g && g.isYourTurn));
  $('view-game').classList.toggle('my-turn', !!(g && g.isYourTurn));

  if (!g) return;

  // CARVE-OUT 1 — fresh round dealt? Run the staged intro (shuffle →
  // one-by-one deal) over the start snapshot — unless the round has
  // already begun (mid-round join / reconnect). The intro owns the
  // table until it completes.
  const dealKey = msg.room.code + '|' + msg.room.roundNo;
  const freshRound = msg.room.status === 'playing' && fxDealKey !== dealKey &&
    (!fxPrev || fxPrev.room.status !== 'playing' || fxPrev.room.roundNo !== msg.room.roundNo);
  if (freshRound) {
    fxDealKey = dealKey;
    if (!roundProgressed(msg)) { runIntro(msg); return; }
  }
  if (introState) return;

  if (!pg) return;

  // CARVE-OUT 2 — sounds + voice + vibrate, plus CARD FEEDBACK
  // (v5.26.9, owner-approved demo 2026-11-27 20:47): the played card
  // flies to the pile, the pile flashes gold, the inline line names
  // the play, a drawn card slides in and the count badge ticks.
  // Change detection is the same pure data comparison the sounds
  // already used; rects are read ONLY on a detected event, and only
  // for the handful of elements involved — never a per-snapshot
  // captureRects pass (agent 52: ~28 ms). Same-round only: a new
  // round's first snapshot has a different top card and fresh hands,
  // which is a deal, not a play/draw — feedback there would be a
  // phantom flight. Outside a same-round playing snapshot the old
  // sounds-only behaviour is kept verbatim.
  const sameRound = !!(fxPrev && fxPrev.room && msg.room &&
    fxPrev.room.code === msg.room.code && fxPrev.room.roundNo === msg.room.roundNo);
  if (sameRound && msg.room.status === 'playing') {
    if (g.topCard.id !== pg.topCard.id) cfOnPlay(msg, pg);
    cfOnMyDraw(msg, pg);
    cfOnOppDraws(msg, fxPrev);
  } else {
    // a card landed on the discard pile → play sound (no flight)
    if (g.topCard.id !== pg.topCard.id) sfx('play');
    // I drew cards (hand grew without the top card changing)
    if (g.topCard.id === pg.topCard.id) {
      const prevIds = new Set(pg.yourHand.map(c => c.id));
      if (g.yourHand.some(c => !prevIds.has(c.id))) sfx('draw');
    }
  }
  // the turn came around to me: chime + short buzz + spoken "আপনার পালা"
  if (g.isYourTurn && !pg.isYourTurn) {
    sfx('turn');
    try { if (navigator.vibrate) navigator.vibrate(80); } catch { /* no vibrate API */ }
    announce(annL('turn'), 'fx');
  }
  // social sounds: a human joining or leaving this room
  if (fxPrev && fxPrev.room.code === msg.room.code) {
    const before = new Set(fxPrev.seats.filter(s => !s.isBot).map(s => s.id));
    const nowIds = new Set(msg.seats.filter(s => !s.isBot).map(s => s.id));
    for (const id of nowIds) if (!before.has(id)) sfx('join');
    for (const id of before) if (!nowIds.has(id)) sfx('leave');
  }
}

function applyFxInner(msg) {
  const g = msg.game;
  const pg = fxPrev && fxPrev.game;
  const me = msg.seats.find(s => s.isYou);

  // profile chip: my game avatar shows my photo or chosen character
  // (same call as renderGame's my-seat block; base class keeps
  // 'avatar' per hook B5).
  // LEAK-GUARD (v5.26.7, lag fix #2 — dedupe, agent 36 validated):
  // paintLevelFrame used to run here AND in renderGame, 2x per
  // snapshot. onSnapshot always runs renderGame before applyFx in
  // the same snapshot and applyFx has no other caller, so renderGame's
  // single per-snapshot paint is the only one needed; the call here
  // is removed. paintAvatarEl stays (it only refreshes the avatar's
  // own class/photo inside the wrap, never re-wraps). The onclick
  // rebind stays as a cheap defensive rebind.
  if (me) {
    paintAvatarEl($('my-avatar'), 'my-avatar avatar av', me, msg.seats.indexOf(me), { noShop: true });
    const myAvFx = $('my-avatar');
    if (myAvFx) myAvFx.onclick = openProfile;
  }

  // banner visibility + my-turn scene state
  const tb = $('turn-banner');
  tb.classList.toggle('show', !!tb.textContent.trim());
  tb.classList.toggle('mine', !!(g && g.isYourTurn));
  $('view-game').classList.toggle('my-turn', !!(g && g.isYourTurn));

  if (!g) return;

  // direction of play: the dashed ring around the piles flips its
  // tint when play runs counter-clockwise (fallback scene)
  const ring = $('direction-ring');
  if (ring) ring.classList.toggle('rev', g.direction < 0);

  // hand fan density
  const handEl = $('my-hand');
  const count = g.yourHand.length;
  handEl.classList.toggle('tight', count > 9 && count <= 13);
  handEl.classList.toggle('tight2', count > 13);
  // Fix 8 + fit fix: size the fan to the actual width AND the
  // measured height left for it — as the hand grows the cards shrink
  // and overlap more, so the whole hand, card bottoms included, is
  // always fully visible and the hand area never scrolls. The
  // measure itself lives in fitGameScene (friend-room fix: it
  // accounts for the voice/chat panels below the hand and yields
  // room to a starved table scene — see handAvailPx).
  // F8 (v5.26.9) + v5.26.9-DIFF, merged: one fit per snapshot.
  // renderGame already fitted for this snapSeq at its top, so this
  // call is a no-op on the normal path (fitGameSceneForSnapshot
  // dedupes on snapSeq); it only fits when applyFxInner runs
  // outside a fresh renderGame pass. The hand-fan width for the
  // just-rendered hand is re-fit by fitHandWidth in renderGame, not
  // here — so there is never a second full fit per snapshot.
  if (count > 0 && handEl.clientWidth > 0) fitGameSceneForSnapshot();

  // fresh round dealt? Run the staged intro (shuffle → one-by-one deal)
  // over the start snapshot — unless the round has already begun, which
  // is the case for a mid-round join or a reconnect.
  const dealKey = msg.room.code + '|' + msg.room.roundNo;
  const freshRound = msg.room.status === 'playing' && fxDealKey !== dealKey &&
    (!fxPrev || fxPrev.room.status !== 'playing' || fxPrev.room.roundNo !== msg.room.roundNo);
  if (freshRound) {
    fxDealKey = dealKey;
    if (!roundProgressed(msg)) { runIntro(msg); return; }
  }
  if (introState) return; // the intro owns the table until it completes

  if (!pg) return;

  // a card landed on the discard pile — fly it in from whoever played it
  if (g.topCard.id !== pg.topCard.id) {
    const top = document.querySelector('#discard-pile .card');
    sfx('play');
    const actor = msg.seats.find(s => {
      const p = fxPrev.seats.find(x => x.id === s.id);
      return p && s.cardCount < p.cardCount;
    });
    let flew = false;
    if (top && actor && fxRects) {
      const toRect = top.getBoundingClientRect();
      const from = actor.isYou
        ? fxRects.hand[g.topCard.id]
        : cardRectAround(fxRects.opps[actor.id], toRect.width, toRect.height);
      if (from) flew = flyCard(cardHtml(g.topCard, false), from, toRect, top, { arc: true, tilt: tiltFor(g.topCard.id), flip: true });
    }
    if (!flew && top) top.classList.add('played-in');
    if (actor && !actor.isYou) markOpp(actor.id, 'acted');
  }

  // I drew cards (hand grew without the top card changing)
  const prevIds = new Set(pg.yourHand.map(c => c.id));
  const fresh = g.yourHand.filter(c => !prevIds.has(c.id));
  if (fresh.length && g.topCard.id === pg.topCard.id) {
    const drawRect = fxRects && fxRects.draw;
    fresh.forEach((c, i) => {
      const el = handEl.querySelector('[data-id="' + c.id + '"]');
      if (el) el.classList.add('drew-in');
      // fly a card-back in from the draw pile for the first few
      if (el && drawRect && i < 3) {
        setTimeout(() => flyCard(backCardHtml(), drawRect, el.getBoundingClientRect(), el), i * 90);
      }
    });
    sfx('draw');
    // v5.26.3: the scroll-to-end call that lived here is deleted —
    // Fix 8 fans the hand instead of scrolling it (#my-hand overflow:
    // hidden), so with no overflow the scroll was a permanent no-op.
  }

  // opponents drew cards
  for (const s of msg.seats) {
    if (s.isYou) continue;
    const p = fxPrev.seats.find(x => x.id === s.id);
    if (p && s.cardCount > p.cardCount) {
      markOpp(s.id, 'drew-fx');
      if (fxRects && fxRects.draw) {
        const el = document.querySelector('#opponents .opp[data-voice-mark="' + s.id + '"]');
        const to = el ? cardRectAround(el.getBoundingClientRect(), 40, 58) : null;
        if (to) flyCard(backCardHtml(), fxRects.draw, to, null);
      }
    }
  }

  // the turn came around to me: chime + a short buzz + the spoken
  // "আপনার পালা". Because bot chains resolve inline, intermediate
  // states never show my turn — this fires only when the turn actually
  // settles on me.
  if (g.isYourTurn && !pg.isYourTurn) {
    sfx('turn');
    try { if (navigator.vibrate) navigator.vibrate(80); } catch { /* no vibrate API */ }
    announce(annL('turn'), 'fx');
  }

  // social sounds: a human joining or leaving this room
  if (fxPrev && fxPrev.room.code === msg.room.code) {
    const before = new Set(fxPrev.seats.filter(s => !s.isBot).map(s => s.id));
    const nowIds = new Set(msg.seats.filter(s => !s.isBot).map(s => s.id));
    for (const id of nowIds) if (!before.has(id)) sfx('join');
    for (const id of before) if (!nowIds.has(id)) sfx('leave');
  }

  // current color changed — pulse the gem; a fresh Wild/+4 color bursts
  if (g.currentColor !== pg.currentColor) {
    const ci = $('color-indicator');
    ci.classList.remove('gem-pulse');
    void ci.offsetWidth;
    ci.classList.add('gem-pulse');
    if (g.topCard.kind === 'wild' || g.topCard.kind === 'wild4') splashColor(g.currentColor);
  }
}

// ------------------------------------------------------------ card feedback (v5.26.9)
// Owner-approved demo (2026-11-27 20:47, "এইভাবেই বানাও"), built
// EXACTLY as demoed: (1) the played card flies to the discard pile,
// (2) the pile flashes gold, (3) an inline line near the pile says
// who played what, (4) a drawn card slides in from the draw pile
// and the hand count ticks, (5) soft sounds — whoosh on play, tick
// on draw — through the existing sfx() system, gated by the Profile
// sound switch (sfx() itself returns early when sfxState.muted, so
// no separate gate is needed anywhere in this section).
// This lives in the FX-OFF lite path (applyFxLite), NOT in
// applyFxInner: with FX off the full path's flights are skipped, so
// the feedback is built here instead of resurrecting them. The
// existing machinery is reused, not duplicated: flyCard (FLIP
// clones, transform-only), cardHtml/backCardHtml, tiltFor,
// cardRectAround. No game-rule changes, no new sound assets (the
// synth already has the whoosh 'play' and the short 'tick'), no new
// buttons, no toast — the line is a plain div inside #table-scene.
// Cost: detection is pure data comparison; rects are read ONLY on
// a detected event (a handful of getBoundingClientRect calls), so
// an uneventful snapshot pays nothing. Every clone is removed on a
// timer (M8 confetti lesson: never leave animated nodes in the
// DOM). All motion is transform/opacity only. Degraded clients
// (auto-degrade guard) keep the line, the count tick and the
// sounds, but skip the clones and the flash.
// NOTE (lift-test): the functions below are lifted verbatim into
// test/card-feedback.js — keep every inner closing brace indented
// (no line that is exactly `}` at column 0 except the function's
// own close) so the lift regex keeps working.
const CF_LINE_MS = 3500; // "who played what" line visible ~3.5s, then fades
const CF_FLASH_MS = 600; // gold flash lifetime
const CF_BUMP_MS = 500; // count-badge tick pulse lifetime
let cfLineTimer = null;
const CF_BN_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
function cfBnNum(n) {
  return String(n).split('').map(ch => ((ch >= '0' && ch <= '9') ? CF_BN_DIGITS[+ch] : ch)).join('');
}
const CF_COLOR_DOT = { red: '🔴', yellow: '🟡', green: '🟢', blue: '🔵', wild: '🌈' };
function cfCardLabelBn(card, currentColor) {
  if (!card) return '';
  // Wilds have no colour of their own — the dot is the CHOSEN colour.
  const color = card.color === 'wild' ? (currentColor || 'wild') : card.color;
  const dot = CF_COLOR_DOT[color] || '🃏';
  let label;
  switch (card.kind) {
    case 'number': label = cfBnNum(card.value); break;
    case 'skip': label = 'স্কিপ'; break;
    case 'reverse': label = 'রিভার্স'; break;
    case 'draw2': label = '+২'; break;
    case 'wild': label = 'ওয়াইল্ড'; break;
    case 'wild4': label = '+৪ ওয়াইল্ড'; break;
    default: label = '?';
  }
  return dot + ' ' + label;
}
function cfPlayedLineText(seat, card, currentColor) {
  const cardPart = cfCardLabelBn(card, currentColor);
  if (!seat) return cardPart + ' খেললো'; // actor unknown: card only, never a wrong name
  if (seat.isYou) return 'তুমি ' + cardPart + ' খেললে';
  return (seat.name || 'Someone') + ' ' + cardPart + ' খেললো';
}
function cfShowPlayedLine(text, ms) {
  const el = $('cf-played-line');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  if (cfLineTimer) clearTimeout(cfLineTimer);
  cfLineTimer = setTimeout(() => el.classList.remove('show'), (typeof ms === 'number' ? ms : CF_LINE_MS));
}
function cfDegraded() {
  try {
    return !!(window.__unoDegraded ||
      (document.documentElement && document.documentElement.classList.contains('uno-degraded-3')));
  } catch (e) { return false; }
}
// Gold flash on the discard pile — an OVERLAY element whose ONLY
// animated property is opacity (the demo's box-shadow pulse is
// paint, not compositor-only, so it is deliberately NOT reproduced).
// The overlay is a fixed-position clone of the pile's rect, like
// the existing wild-splash; it never enters #discard-pile, so the
// pile's keyed diff is untouched.
function cfFlashDiscardPile() {
  if (cfDegraded()) return false;
  const top = document.querySelector('#discard-pile .card');
  if (!top) return false;
  const r = top.getBoundingClientRect();
  if (!r || !r.width) return false;
  const el = document.createElement('div');
  el.className = 'cf-flash';
  el.style.left = (r.left - 6) + 'px';
  el.style.top = (r.top - 6) + 'px';
  el.style.width = (r.width + 12) + 'px';
  el.style.height = (r.height + 12) + 'px';
  document.body.appendChild(el);
  void el.offsetWidth; // reflow so the opacity animation starts from 0
  el.classList.add('go');
  setTimeout(() => el.remove(), CF_FLASH_MS + 50);
  return true;
}
// The played card flies (FLIP) from the actor to the discard pile.
// My play: the card is already gone from the hand, so the flight
// starts at the hand's centre; an opponent's starts at their seat
// pod. The real top card is hidden while the clone flies and is
// revealed when the clone is removed — the clone disappears exactly
// when the real pile is showing. Returns false when there is
// nothing safe to fly from (caller still flashes + lines).
// v5.26.10 card 3D flip (visual-wow demo scene 2, owner-approved):
// the flight also passes flip: true, so the card tumbles a full
// turn (rotateY 0 → 180 → 360) mid-flight — same path, lift, tilt
// and landing as before, for every actor (me, opponents, bots).
function cfFlyPlay(msg, pg, actor) {
  if (cfDegraded()) return false;
  const g = msg.game;
  const top = document.querySelector('#discard-pile .card');
  if (!top || !g || !g.topCard) return false;
  const toRect = top.getBoundingClientRect();
  if (!toRect || !toRect.width) return false;
  let fromRect = null;
  if (actor) {
    if (actor.isYou) {
      const hand = $('my-hand');
      if (hand) {
        const hr = hand.getBoundingClientRect();
        if (hr.width) fromRect = cardRectAround(hr, toRect.width, toRect.height);
      }
    } else {
      const pod = document.querySelector('#opponents .opp[data-voice-mark="' + actor.id + '"]');
      if (pod) {
        const pr = pod.getBoundingClientRect();
        if (pr.width) fromRect = cardRectAround(pr, toRect.width, toRect.height);
      }
    }
  }
  if (!fromRect) return false;
  return flyCard(cardHtml(g.topCard, false), fromRect, toRect, top, { arc: true, tilt: tiltFor(g.topCard.id), flip: true });
}
// Hand-count tick: the seat's .count-badge pulses (transform scale
// only). renderGame has already written the new number by the time
// applyFx runs, so this pulse is what makes the tick VISIBLE.
function cfBumpCount(isMe, seatId) {
  let badge = null;
  if (isMe) {
    const mySeat = $('my-seat');
    badge = mySeat ? mySeat.querySelector('.count-badge[data-count]') : null;
  } else if (seatId) {
    const pod = document.querySelector('#opponents .opp[data-voice-mark="' + seatId + '"]');
    badge = pod ? pod.querySelector('.count-badge[data-count]') : null;
  }
  if (!badge) return false;
  badge.classList.remove('cf-bump');
  void badge.offsetWidth; // restart the pulse
  badge.classList.add('cf-bump');
  setTimeout(() => badge.classList.remove('cf-bump'), CF_BUMP_MS);
  return true;
}
// (1)+(2)+(3)+(5-play): a card landed on the discard pile.
function cfOnPlay(msg, pg) {
  const g = msg.game;
  if (!g || !pg || !g.topCard || !pg.topCard) return;
  if (g.topCard.id === pg.topCard.id) return;
  sfx('play'); // short whoosh
  const prevSeats = (typeof fxPrev !== 'undefined' && fxPrev && Array.isArray(fxPrev.seats)) ? fxPrev.seats : [];
  const actor = (Array.isArray(msg.seats) ? msg.seats : []).find(s => {
    const p = prevSeats.find(x => x.id === s.id);
    return p && s.cardCount < p.cardCount;
  });
  cfFlyPlay(msg, pg, actor);
  cfFlashDiscardPile();
  cfShowPlayedLine(cfPlayedLineText(actor || null, g.topCard, g.currentColor));
}
// (4)+(5-draw): I drew — fresh cards in my hand. A card-back clone
// slides in from the draw pile to the first new card, the new cards
// get the existing drew-in entrance, and my count badge ticks.
// v5.26.10 hand fan stagger (owner-approved demo scene 4, 2026-11-28
// 05:04): when new cards arrive in hand they slide in one after
// another and fan out. The draw slide (cfOnMyDraw: the fly + .drew-in,
// 0.34s) owns the arrival itself, so the stagger is the SETTLE that
// follows it — each fresh card dips and rotates from its fan-spread
// angle into its resting tilt, staggered ~0.18s apart. It runs ONLY
// on the fresh ids cfOnMyDraw already computed (no second detector):
// reused/rebuilt nodes are never touched, the delegated #my-hand
// listeners are untouched, and the intro deal never reaches here
// (fresh rounds return from applyFxLite before cfOnMyDraw runs).
// Compositor-only: transform only, one-shot, no infinite; the demo's
// margin-bottom fan is a layout property and is deliberately NOT
// copied (visual-wow-fan.css uses translateY instead). The class is
// added AFTER .drew-in finishes (380 ms) so the two animations never
// fight over the animation cascade; it is removed on animationend
// (plus a timer fallback) so no finished animation holds state on a
// live card. Degraded clients skip it entirely (cfDegraded() gate +
// the html.uno-degraded-3 kill-switch in visual-wow-fan.css).
// v5.26.10-fixup4 (phone verification 2026-11-28): the settle MUST
// re-query the live card node at fire time, never hold the node
// captured at schedule time. renderGame's keyed hand diff rebuilds
// a card whenever its outerHTML changes — and cfOnMyDraw's own
// .drew-in (plus every legality flip) changes it — so the node
// captured at draw time is detached by the next snapshot, usually
// before the 380 ms settle fires, and the old detached-node guard
// then skipped the settle entirely: the fan never showed in live
// play even though the jsdom suite passed. The guard's INTENT is
// kept: a card that has LEFT the hand (no live node with its id)
// is never animated; a card still in hand is settled on its CURRENT
// node, with the fan angle recomputed from the live hand.
function vwFanStagger(newCardIds) {
  if (!Array.isArray(newCardIds) || !newCardIds.length) return;
  if (typeof cfDegraded === 'function' && cfDegraded()) return;
  const handEl = $('my-hand');
  if (!handEl) return;
  const DREW_IN_MS = 340;    // .drew-in duration (style.css)
  const SETTLE_GAP_MS = 40;  // breathe between draw slide and fan settle
  const STAGGER_MS = 180;    // 0.15-0.25s apart, per the demo
  const SETTLE_MS = 380;     // vw-fan-settle duration (visual-wow-fan.css)
  let k = 0;
  for (const id of newCardIds) {
    const delayMs = DREW_IN_MS + SETTLE_GAP_MS + k * STAGGER_MS;
    k++;
    setTimeout(() => {
      // Live node, resolved NOW: the hand diff may have rebuilt the
      // card since the draw (see above). No live node with this id =
      // the card left the hand while the settle was queued — never
      // animate a detached/wrong node.
      const live = handEl.querySelector('[data-id="' + id + '"]');
      if (!live || live.classList.contains('vw-fan-in')) return;
      if (typeof cfDegraded === 'function' && cfDegraded()) return;
      const cards = Array.prototype.slice.call(handEl.querySelectorAll('.card'));
      const idx = cards.indexOf(live);
      // Fan-spread start angle: left of centre starts rotated left,
      // right of centre starts rotated right (max 12deg) — the card
      // fans out from the middle of the hand, then settles to --tilt.
      const rot = Math.max(-12, Math.min(12, (idx - (cards.length - 1) / 2) * 2.5));
      live.style.setProperty('--vw-fan-rot', rot.toFixed(1) + 'deg');
      live.classList.add('vw-fan-in');
      let cleaned = false;
      // Cleanup also re-queries: a rebuild during the settle swaps
      // the node (renderHandDiff carries the class over — see there),
      // so the class must come off the CURRENT node, not this one.
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        const cur = handEl.querySelector('[data-id="' + id + '"]');
        if (cur) {
          cur.classList.remove('vw-fan-in');
          cur.style.removeProperty('--vw-fan-rot');
        }
      };
      live.addEventListener('animationend', cleanup, { once: true });
      setTimeout(() => { live.removeEventListener('animationend', cleanup); cleanup(); }, SETTLE_MS + 300);
    }, delayMs);
  }
}
function cfOnMyDraw(msg, pg) {
  const g = msg.game;
  if (!g || !pg || !Array.isArray(g.yourHand) || !Array.isArray(pg.yourHand)) return false;
  const prevIds = new Set(pg.yourHand.map(c => c.id));
  const fresh = g.yourHand.filter(c => !prevIds.has(c.id));
  if (!fresh.length) return false;
  sfx('tick'); // short tick
  const handEl = $('my-hand');
  fresh.forEach(c => {
    const el = handEl ? handEl.querySelector('[data-id="' + c.id + '"]') : null;
    if (el) el.classList.add('drew-in');
  });
  // v5.26.10 hand fan stagger: the fresh cards settle one after
  // another once the draw slide lands (vwFanStagger schedules the
  // settle itself, after .drew-in finishes). The typeof guard keeps
  // verbatim lifts of this function — e.g. test/card-feedback.js —
  // working without it.
  if (typeof vwFanStagger === 'function') vwFanStagger(fresh.map(c => c.id));
  if (!cfDegraded()) {
    const dp = $('draw-pile');
    const firstEl = handEl ? handEl.querySelector('[data-id="' + fresh[0].id + '"]') : null;
    if (dp && firstEl) {
      const fromRect = dp.getBoundingClientRect();
      const toRect = firstEl.getBoundingClientRect();
      if (fromRect.width && toRect.width) flyCard(backCardHtml(), fromRect, toRect, null);
    }
  }
  cfBumpCount(true, null);
  return true;
}
// Opponents drawing: their seat count bumps and a card-back slides
// in from the draw pile to their pod. One tick per snapshot, however
// many seats drew.
function cfOnOppDraws(msg, prevMsg) {
  if (!prevMsg || !Array.isArray(prevMsg.seats) || !Array.isArray(msg.seats)) return false;
  let any = false;
  for (const s of msg.seats) {
    if (s.isYou) continue;
    const p = prevMsg.seats.find(x => x.id === s.id);
    if (!p || !(s.cardCount > p.cardCount)) continue;
    any = true;
    cfBumpCount(false, s.id);
    if (!cfDegraded()) {
      const dp = $('draw-pile');
      const pod = document.querySelector('#opponents .opp[data-voice-mark="' + s.id + '"]');
      if (dp && pod) {
        const fromRect = dp.getBoundingClientRect();
        const pr = pod.getBoundingClientRect();
        if (fromRect.width && pr.width) {
          flyCard(backCardHtml(), fromRect, cardRectAround(pr, fromRect.width, fromRect.height), null);
        }
      }
    }
  }
  if (any) sfx('tick'); // short tick, once per snapshot
  return any;
}

function markOpp(seatId, cls) {
  document.querySelectorAll('#opponents .opp').forEach(el => {
    if (el.dataset.voiceMark === seatId) {
      el.classList.remove(cls);
      void el.offsetWidth;
      el.classList.add(cls);
    }
  });
}

// ------------------------------------------------------------ card flights & splash
// FLIP flights: rects of the pre-render DOM are captured in onSnapshot
// (fxRects); a fixed-position clone then glides to the post-render target.
// Purely decorative — any missing rect skips the flight silently.
function captureRects() {
  const r = { hand: {}, opps: {}, draw: null };
  try {
    document.querySelectorAll('#my-hand .card').forEach(el => { if (el.dataset.id) r.hand[el.dataset.id] = el.getBoundingClientRect(); });
    document.querySelectorAll('#opponents .opp').forEach(el => { if (el.dataset.voiceMark) r.opps[el.dataset.voiceMark] = el.getBoundingClientRect(); });
    const dp = $('draw-pile');
    if (dp) r.draw = dp.getBoundingClientRect();
  } catch { /* rects are best-effort */ }
  return r;
}

function cardRectAround(rect, w, h) {
  if (!rect || !rect.width) return null;
  return { left: rect.left + rect.width / 2 - w / 2, top: rect.top + rect.height / 2 - h / 2, width: w, height: h };
}

function flyCard(html, fromRect, toRect, hideEl, opts) {
  if (!fromRect || !fromRect.width || !toRect || !toRect.width) return false;
  const wrap = document.createElement('div');
  wrap.className = 'fly-wrap';
  // v5.26.10 card 3D flip: the played-card flight (cfFlyPlay passes
  // flip: true) gets the vw-flip-wrap hook — perspective for the
  // fallback spin below, and the WAAPI keyframes tumble rotateY.
  if (opts && opts.flip) wrap.classList.add('vw-flip-wrap');
  wrap.innerHTML = html;
  wrap.style.left = fromRect.left + 'px';
  wrap.style.top = fromRect.top + 'px';
  wrap.style.width = fromRect.width + 'px';
  wrap.style.height = fromRect.height + 'px';
  document.body.appendChild(wrap);
  if (hideEl) hideEl.style.opacity = '0';
  const dx = (toRect.left + toRect.width / 2) - (fromRect.left + fromRect.width / 2);
  const dy = (toRect.top + toRect.height / 2) - (fromRect.top + fromRect.height / 2);
  const scale = toRect.width / fromRect.width;
  const tilt = opts && typeof opts.tilt === 'number' ? opts.tilt : 7;
  // Played cards arc: lift off the hand, sail with a slight rotation,
  // land on the pile with a small bounce at the card's resting tilt.
  // v5.26.10 card 3D flip (visual-wow demo scene 2, owner-approved):
  // when opts.flip is set the card tumbles a full turn in the air —
  // rotateY 0 → 180 (mid-flight, offset .55, like the demo's 55%) →
  // 360 (landing, offset .85, like the demo's 80%) — while the
  // flight path, lift, tilt and landing stay exactly as before.
  // Draw slides and the intro deal never pass flip, so their
  // keyframes are untouched.
  if (opts && opts.arc && wrap.animate) {
    const lift = Math.min(64, Math.hypot(dx, dy) * 0.22 + 22);
    const flip = !!(opts && opts.flip);
    const midY = flip ? 180 : 44;
    const landY = flip ? 360 : 9;
    const endY = flip ? 360 : 0;
    try {
      const anim = wrap.animate([
        { transform: 'perspective(800px) translate(0px, 0px) rotate(0deg) rotateY(0deg) rotateX(0deg) scale(1)' },
        { transform: `perspective(800px) translate(${dx * 0.55}px, ${dy * 0.55 - lift}px) rotate(${tilt * 0.3}deg) rotateY(${midY}deg) rotateX(14deg) scale(${1 + (scale - 1) * 0.55})`, offset: 0.55 },
        { transform: `perspective(800px) translate(${dx}px, ${dy}px) rotate(${tilt}deg) rotateY(${landY}deg) rotateX(2deg) scale(${scale * 1.06})`, offset: 0.85 },
        { transform: `perspective(800px) translate(${dx}px, ${dy}px) rotate(${tilt}deg) rotateY(${endY}deg) rotateX(0deg) scale(${scale})`, offset: 1 },
      ], { duration: 500, easing: 'cubic-bezier(.3,.7,.3,1)', fill: 'forwards' });
      let cleaned = false;
      const cleanup = () => { if (!cleaned) { cleaned = true; wrap.remove(); if (hideEl) hideEl.style.opacity = ''; } };
      anim.onfinish = cleanup;
      setTimeout(cleanup, 750);
      return true;
    } catch { /* fall through to the transition path */ }
  }
  // No WAAPI (or it threw): the wrapper still translates along the
  // flight path, and the flip rides on the inner card instead — the
  // vw-flip-spin keyframes spin it a full turn in the same 500ms,
  // so the clone is removed exactly when the spin ends.
  if (opts && opts.flip) {
    const inner = wrap.firstElementChild;
    if (inner) inner.classList.add('vw-flip-spin');
  }
  requestAnimationFrame(() => requestAnimationFrame(() => {
    wrap.style.transform = `translate(${dx}px, ${dy}px) rotate(${tilt}deg) scale(${scale})`;
  }));
  setTimeout(() => { wrap.remove(); if (hideEl) hideEl.style.opacity = ''; }, 500);
  return true;
}

function splashColor(color) {
  if (!color) return;
  const pile = $('discard-pile');
  if (pile) {
    const r = pile.getBoundingClientRect();
    if (r.width) {
      const el = document.createElement('div');
      el.className = 'wild-splash';
      el.style.background = 'radial-gradient(circle, var(--' + color + ') 0%, rgba(0,0,0,0) 65%)';
      el.style.left = (r.left + r.width / 2) + 'px';
      el.style.top = (r.top + r.height / 2) + 'px';
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 620);
    }
  }
  const t = $('table');
  if (t) {
    t.style.setProperty('--splash', 'var(--' + color + ')');
    t.classList.remove('splash-glow');
    void t.offsetWidth;
    t.classList.add('splash-glow');
  }
}

function showUnoPop(name) {
  const pop = $('uno-pop');
  pop.querySelector('.uno-pop-name').textContent = name ? name + ' called' : '';
  pop.classList.remove('hidden', 'show');
  void pop.offsetWidth;
  pop.classList.add('show');
  if (window.FX) window.FX.playFx('unopop', { size: 120 });
  if (fxPopTimer) clearTimeout(fxPopTimer);
  fxPopTimer = setTimeout(() => { pop.classList.add('hidden'); pop.classList.remove('show'); }, 1550);
}

function fxRoundEnd(msg, winner) {
  const key = msg.room.code + '|' + msg.room.roundNo + '|' + (winner ? winner.id : '');
  if (fxEndKey === key) return;
  fxEndKey = key;
  const me = msg.seats.find(s => s.isYou);
  const iWon = !!(winner && me && winner.id === me.id);
  const teamWon = !!(winner && me && me.team && winner.team === me.team);
  if (iWon || teamWon) {
    if (window.FX) { window.FX.playFx('winpodium'); window.FX.playFx('coin', { container: '#end-modal' }); }
  }
  if (iWon) { confettiBurst(90); sfx('win'); }
  else if (teamWon) { confettiBurst(45); sfx('win'); }
  else if (winner) sfx('lose'); // someone else took the round — gentle descending tone
  // victory bounce on the winner's pod: opponents are
  // keyed by dataset.voiceMark; my own pod is #my-seat.
  if (winner) {
    setTimeout(() => {
      try {
        let pod = null;
        if (me && winner.id === me.id) pod = $('my-seat');
        else document.querySelectorAll('#opponents .opp').forEach(el => { if (el.dataset.voiceMark === winner.id) pod = el; });
        if (pod) {
          pod.classList.add('winner-bounce');
          setTimeout(() => pod.classList.remove('winner-bounce'), 2700);
        }
      } catch { /* decorative only */ }
    }, 420);
  }
}

function confettiBurst(n) {
  const box = $('confetti');
  const colors = ['#e0342b', '#f6c90e', '#2ea84f', '#2277d4', '#ffffff'];
  for (let i = 0; i < n; i++) {
    const p = document.createElement('span');
    p.className = 'confetti-piece';
    let w = 6 + Math.random() * 5;
    // depth look: every ~7th piece is a big blurred "near-camera" one,
    // faking depth of field over the regular confetti rain.
    if (i % 7 === 3) { p.classList.add('near'); w = 13 + Math.random() * 7; }
    p.style.left = (Math.random() * 100) + '%';
    p.style.width = w + 'px';
    p.style.height = (w * 1.55) + 'px';
    p.style.background = colors[(Math.random() * colors.length) | 0];
    p.style.animationDuration = (2.2 + Math.random() * 1.5) + 's';
    p.style.animationDelay = (Math.random() * 0.35) + 's';
    p.style.setProperty('--dx', ((Math.random() * 180) - 90) + 'px');
    p.style.setProperty('--rot', (360 + Math.random() * 720) + 'deg');
    box.appendChild(p);
  }
  if (fxConfettiTimer) clearTimeout(fxConfettiTimer);
  fxConfettiTimer = setTimeout(() => { box.innerHTML = ''; }, 4600);
}

// ------------------------------------------------------------ sound (WebAudio synth, no files)
const sfxState = { ctx: null, muted: localStorage.getItem('uno-adda-muted') === '1' };
function sfxEnsure() {
  if (sfxState.ctx) { if (sfxState.ctx.state === 'suspended') sfxState.ctx.resume(); return sfxState.ctx; }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try { sfxState.ctx = new AC(); } catch { return null; }
  return sfxState.ctx;
}
document.addEventListener('pointerdown', () => { if (!sfxState.muted) sfxEnsure(); }, { passive: true });

// Sound packs (Build 4): the same synth, three voicings — Classic is
// the original mix; Arcade squares the melodic tones and pitches them
// up; Soft rounds everything to sines, lower and quieter. Chosen in
// Profile, persisted locally. Deliberate textures (the sawtooth sting)
// survive every pack.
let soundPack = localStorage.getItem('uno-adda-sfx-pack') || 'classic';
const SFX_PACKS = {
  classic: { type: null, fm: 1, gm: 1 },
  arcade: { type: 'square', fm: 1.25, gm: 0.8 },
  soft: { type: 'sine', fm: 0.85, gm: 0.55 },
};
function sfxPack() { return SFX_PACKS[soundPack] || SFX_PACKS.classic; }

function tone(freqA, freqB, dur, opts) {
  const o = opts || {};
  const ctx = sfxEnsure(); if (!ctx || sfxState.muted) return;
  const pk = sfxPack();
  const t0 = ctx.currentTime + (o.delay || 0);
  const osc = ctx.createOscillator();
  const gn = ctx.createGain();
  osc.type = pk.type && o.type !== 'sawtooth' ? pk.type : (o.type || 'sine');
  osc.frequency.setValueAtTime(freqA * pk.fm, t0);
  if (freqB && freqB !== freqA) osc.frequency.exponentialRampToValueAtTime(Math.max(30, freqB * pk.fm), t0 + dur);
  gn.gain.setValueAtTime(0, t0);
  gn.gain.linearRampToValueAtTime((o.gain || .1) * pk.gm * fpSfxVolume(), t0 + .012);
  gn.gain.exponentialRampToValueAtTime(.0008, t0 + dur);
  osc.connect(gn); gn.connect(ctx.destination);
  osc.start(t0); osc.stop(t0 + dur + .05);
}
function noiseBurst(dur, opts) {
  const o = opts || {};
  const ctx = sfxEnsure(); if (!ctx || sfxState.muted) return;
  const pk = sfxPack();
  const t0 = ctx.currentTime + (o.delay || 0);
  const len = Math.max(1, (dur * ctx.sampleRate) | 0);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  const src = ctx.createBufferSource(); src.buffer = buf;
  const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 1.1;
  f.frequency.setValueAtTime((o.freqA || 900) * pk.fm, t0);
  f.frequency.exponentialRampToValueAtTime((o.freqB || 2400) * pk.fm, t0 + dur);
  const gn = ctx.createGain();
  gn.gain.setValueAtTime((o.gain || .07) * pk.gm * fpSfxVolume(), t0);
  gn.gain.exponentialRampToValueAtTime(.0008, t0 + dur);
  src.connect(f); f.connect(gn); gn.connect(ctx.destination);
  src.start(t0);
}
function sfx(kind) {
  if (sfxState.muted) return;
  switch (kind) {
    case 'click': tone(620, 340, .06, { type: 'triangle', gain: .055 }); break;
    case 'play':
      noiseBurst(.16, { freqA: 700, freqB: 2800, gain: .09 });
      tone(190, 120, .07, { type: 'triangle', gain: .05, delay: .1 });
      break;
    case 'draw':
      noiseBurst(.09, { freqA: 500, freqB: 1200, gain: .06 });
      noiseBurst(.09, { freqA: 500, freqB: 1200, gain: .06, delay: .11 });
      break;
    case 'deal':
      for (let i = 0; i < 5; i++) noiseBurst(.06, { freqA: 600, freqB: 1500, gain: .045, delay: i * .07 });
      break;
    case 'ding': tone(880, 880, .14, { gain: .07 }); tone(1318, 1318, .2, { gain: .06, delay: .09 }); break;
    case 'turn': tone(1046, 1046, .12, { type: 'triangle', gain: .06 }); tone(1568, 1568, .18, { type: 'triangle', gain: .05, delay: .08 }); break;
    case 'tick': tone(1250, 1250, .03, { type: 'sine', gain: .018 }); break;
    case 'join': tone(520, 940, .09, { type: 'triangle', gain: .06 }); break;
    case 'leave': tone(700, 420, .1, { type: 'triangle', gain: .045 }); break;
    case 'match': [659, 880, 1318].forEach((f, i) => tone(f, f, .12, { type: 'triangle', gain: .07, delay: i * .07 })); break;
    case 'lose': [392, 330, 262].forEach((f, i) => tone(f, f, .22, { type: 'sine', gain: .055, delay: i * .13 })); break;
    case 'alert':
      tone(1174, 1174, .08, { type: 'square', gain: .032 });
      tone(1174, 1174, .08, { type: 'square', gain: .032, delay: .13 });
      break;
    case 'sting': tone(220, 82, .3, { type: 'sawtooth', gain: .07 }); break;
    case 'skip': tone(520, 240, .13, { type: 'triangle', gain: .07 }); break;
    case 'reverse': tone(300, 660, .15, { type: 'triangle', gain: .07 }); break;
    case 'uno': [523, 659, 784, 1046].forEach((f, i) => tone(f, f, .12, { type: 'triangle', gain: .08, delay: i * .07 })); break;
    case 'win': [523, 659, 784, 1046, 784, 1046, 1318].forEach((f, i) => tone(f, f, .16, { type: 'triangle', gain: .085, delay: i * .1 })); break;
  }
}

// ------------------------------------------------------------ app theme (Design picks 5.4)
// The Dark Elite Pack is a SELECTABLE theme in Profile → Theme: the
// classic colourful look stays the default; picking Elite adds the
// 'theme-elite' class to <body> and the matte black + gold overrides
// in style.css take over. The choice is remembered per device.
function applyTheme(name) {
  document.body.classList.toggle('theme-elite', name === 'elite');
  const sel = $('set-theme');
  if (sel) sel.value = name === 'elite' ? 'elite' : 'classic';
}
applyTheme(localStorage.getItem('uno-adda-theme') || 'classic');
const themeSel = $('set-theme');
if (themeSel) themeSel.addEventListener('change', () => {
  localStorage.setItem('uno-adda-theme', themeSel.value === 'elite' ? 'elite' : 'classic');
  applyTheme(themeSel.value);
  sfx('click');
});

// ------------------------------------------------------------ splash (Design picks 5.4: 3D Flip)
// The splash card flips over ONCE (CSS animation, no loop) and the
// splash then fades out for good; a tap dismisses it early.
(function splash() {
  const el = $('splash');
  if (!el) return;
  let gone = false;
  const dismiss = () => {
    if (gone) return;
    gone = true;
    el.classList.add('splash-done');
    setTimeout(() => el.remove(), 500);
  };
  el.addEventListener('pointerdown', dismiss);
  setTimeout(dismiss, 1250);
})();

// The sound on/off switch lives in Profile → Sound & Voice (the
// floating corner buttons were removed by owner request, 5.1). It
// drives the exact same state + persistence the corner button used:
// sfxState.muted, remembered in 'uno-adda-muted'.
const soundSwitch = $('set-sound-on');
function paintSoundBtn() {
  if (soundSwitch) soundSwitch.checked = !sfxState.muted;
}
if (soundSwitch) soundSwitch.addEventListener('change', () => {
  sfxState.muted = !soundSwitch.checked;
  localStorage.setItem('uno-adda-muted', sfxState.muted ? '1' : '0');
  paintSoundBtn();
  if (!sfxState.muted) { sfx('click'); musicStart(); } else musicStop();
});
paintSoundBtn();

// ------------------------------------------------------------ background music
// A light procedural ambient loop (WebAudio oscillators only — no
// files): a slow C–Am–F–G chord drift at very low volume, casino-lobby
// feel. Starts only after the first user gesture, has its own 🎵
// switch in Profile → Sound & Voice (choice remembered), pauses when
// the tab is hidden, and is silenced by the main sound switch too.
const musicState = { on: localStorage.getItem('uno-adda-music') !== '0', timer: null, nextAt: 0, chord: 0 };
const MUSIC_CHORDS = [
  [261.63, 329.63, 392.0],   // C
  [220.0, 261.63, 329.63],   // Am
  [174.61, 220.0, 261.63],   // F
  [196.0, 246.94, 293.66],   // G
];
function musicToneAt(freq, t0, dur) {
  const ctx = sfxState.ctx;
  if (!ctx) return;
  try {
    const osc = ctx.createOscillator();
    const gn = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, t0);
    gn.gain.setValueAtTime(0, t0);
    gn.gain.linearRampToValueAtTime(.026 * fpMusicVolume(), t0 + .15);
    gn.gain.exponentialRampToValueAtTime(.0008, t0 + dur);
    osc.connect(gn); gn.connect(ctx.destination);
    osc.start(t0); osc.stop(t0 + dur + .05);
  } catch { /* music is best-effort */ }
}
function musicSchedule() {
  const ctx = sfxState.ctx;
  if (!ctx) return;
  if (musicState.nextAt < ctx.currentTime) musicState.nextAt = ctx.currentTime + .1;
  while (musicState.nextAt < ctx.currentTime + 1.2) {
    const chord = MUSIC_CHORDS[musicState.chord % MUSIC_CHORDS.length];
    chord.forEach((f, i) => musicToneAt(f, musicState.nextAt + i * .23, 1.9));
    musicToneAt(chord[0] / 2, musicState.nextAt, 2.3); // soft bass root
    musicState.nextAt += 2.4;
    musicState.chord++;
  }
}
function musicStart() {
  if (musicState.timer || !musicState.on || sfxState.muted) return;
  if (!sfxEnsure()) return;
  musicSchedule();
  musicState.timer = setInterval(musicSchedule, 400);
}
function musicStop() {
  if (musicState.timer) { clearInterval(musicState.timer); musicState.timer = null; }
}
const musicSwitch = $('set-music-on');
function paintMusicBtn() {
  if (musicSwitch) musicSwitch.checked = musicState.on;
}
if (musicSwitch) musicSwitch.addEventListener('change', () => {
  musicState.on = musicSwitch.checked;
  localStorage.setItem('uno-adda-music', musicState.on ? '1' : '0');
  paintMusicBtn();
  if (musicState.on) musicStart(); else musicStop();
});
paintMusicBtn();
document.addEventListener('pointerdown', () => { musicStart(); }, { passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    musicStop();
    // v5.26.3 MEMORY — a hidden tab is where the killer strikes: stop
    // every pausable poller AND the in-game paint timers (UNO 100ms
    // tick, division 500ms clock). The socket stays open — the server
    // still sends snapshots — but nothing paints or polls until the
    // tab is visible again; the next snapshot restarts both timers.
    // v5.26.9: Tick.pause() freezes the other ticking displays too
    // (turn, voice meter, elapsed, pot-pop, announce, invite,
    // grace, replay); the two stop calls below stay as-is —
    // test/crash-memory.js pins them.
    Tick.pause();
    Pollers.pauseAll();
    stopUnoTick();
    if (matchClockTimer) { clearInterval(matchClockTimer); matchClockTimer = null; }
  } else {
    musicStart();
    checkForUpdates({ source: 'resume' });
    Pollers.resumeAll();
    // Repaint every Tick job at once from its deadline — the display
    // is exact the moment the tab returns.
    Tick.resume();
    if (snap) { syncMatchClock(); if (snap.game && snap.game.unoWindow) syncUnoCountdown(snap); }
  }
});
// Silent update (v5.26.3): a long-lived or resumed session never
// re-checks on its own — these fire the same silent check whenever
// the app comes back (foreground, tab restore, window focus, or the
// network returning after an offline boot). No prompt ever appears.
// pageshow is gated on persisted (bfcache restore): the initial load
// already checks at boot + entry, so an un-persisted pageshow must
// not triple-fetch at startup.
window.addEventListener('pageshow', (e) => { if (e.persisted && !document.hidden) checkForUpdates({ source: 'resume' }); });
// v5.26.5 FIX 3.4 (B1): the unload flag for the resume guards above.
// pagehide fires before unload (persisted=false); a bfcache entry
// (persisted=true) does NOT set it — a frozen page's timers cannot
// fire anyway. pageshow clears it, so a page that survives a
// cancelled/failed navigation resumes normally afterwards.
window.addEventListener('pagehide', (e) => { if (!e.persisted) pageUnloading = true; });
window.addEventListener('pageshow', () => { pageUnloading = false; });
window.addEventListener('focus', () => checkForUpdates({ source: 'resume' }));
window.addEventListener('online', () => checkForUpdates({ source: 'resume' }));

// ------------------------------------------------------------ badges & skins
// Profile badge tiers from lifetime account wins: Bronze 10+, Silver
// 50+, Gold 150+. One helper maps wins -> tier everywhere it renders.
function badgeTier(wins) {
  const w = Number(wins) || 0;
  if (w >= 150) return { id: 'gold', label: 'Gold', emoji: '🥇' };
  if (w >= 50) return { id: 'silver', label: 'Silver', emoji: '🥈' };
  if (w >= 10) return { id: 'bronze', label: 'Bronze', emoji: '🥉' };
  return null;
}
function badgeChipHtml(wins) {
  const t = badgeTier(wins);
  return t ? `<span class="badge-tier tier-${t.id}">${t.emoji} ${t.label}</span>` : '';
}
function badgeDotHtml(s) {
  const t = s ? badgeTier(s.wins) : null;
  return t ? ` <span class="badge-dot dot-${t.id}" title="${t.label} player · ${s.wins} wins"></span>` : '';
}
// Build 3: win-streak flame + bounty chip for seat pods.
function streakHtml(s) {
  if (!s) return '';
  let out = '';
  if ((s.winStreak || 0) >= 2) out += `<span class="streak-flame" title="Win streak">🔥${s.winStreak}</span>`;
  if (s.bounty) out += `<span class="bounty-chip" title="Beat this player to win the bounty">🎯 বাউন্টি ${s.bounty}</span>`;
  return out;
}
const ELO_TIER_LABELS = { bronze: '🥉 Bronze', silver: '🥈 Silver', gold: '🥇 Gold', platinum: '💠 Platinum', diamond: '💎 Diamond' };

// Name colors (Build 2): the palette mirrors the server's NAME_COLORS.
// nameHtml renders a player's name tinted with their chosen color.
const NAME_COLOR_HEX = {
  crimson: '#f87171', orange: '#fb923c', gold: '#facc15', green: '#4ade80',
  sky: '#38bdf8', violet: '#a78bfa', pink: '#f472b6', teal: '#2dd4bf',
};
const TITLE_LABELS = {
  novice: 'নবাগত', card_master: 'কার্ড মাস্টার', uno_raja: 'UNO রাজা',
  legend: 'কিংবদন্তি', rich: 'ধনী খেলোয়াড়', adda: 'আড্ডাবাজ',
};
function nameHtml(s) {
  const hex = s && s.nameColor ? NAME_COLOR_HEX[s.nameColor] : null;
  // Shop REMOVED (v5.26.7): no nameglow / vip / season / clan / deal
  // badges — the plain name (in its colour) is the whole output.
  return hex ? `<span style="color:${hex}">${esc(s.name)}</span>` : esc(s ? s.name : '');
}
function titleTagHtml(s) {
  const t = s && s.title && s.title !== 'novice' ? TITLE_LABELS[s.title] : null;
  return t ? ` <span class="title-tag">${t}</span>` : '';
}

// Table skins: local cosmetics persisted in localStorage; a class on
// the game view re-tints the felt + ring (tint overlay over the art).
function applySkin() {
  const skin = localStorage.getItem('uno-adda-skin') || 'green';
  const v = $('view-game');
  v.classList.toggle('skin-blue', skin === 'blue');
  v.classList.toggle('skin-purple', skin === 'purple');
  document.querySelectorAll('.skin-pick').forEach(b => b.classList.toggle('selected', b.dataset.skin === skin));
}
document.querySelectorAll('.skin-pick').forEach(b => {
  b.onclick = () => { localStorage.setItem('uno-adda-skin', b.dataset.skin); applySkin(); sfx('click'); };
});
applySkin();
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest && e.target.closest('.btn, .color-btn')) sfx('click');
}, { passive: true });
// ------------------------------------------------------------ accounts: API, wallet, profile, quick match, leaderboard
// Coins and stats live in the player's ACCOUNT on the server (see
// src/accounts.js) — the account is the source of truth. The localStorage
// 'uno-adda-wallet' blob is now only a paint cache so the coin chip can
// render instantly; every API response reconciles it.
// Stake tiers (owner spec, 2026-11-24): stake matches exist ONLY at
// the admin app's configured tiers — served by /api/settings and
// applied by fetchSiteSettings; this default list mirrors the admin
// defaults so the pickers are correct before the first fetch lands.
const STAKE_TIER_DEFAULTS = [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000]; // v5.22: admin-configured tiers (50k..100M); dead 500/1k/5k/10k removed
let STAKE_TIERS = STAKE_TIER_DEFAULTS.slice();
function buildTiers(list) {
  return list.map((bet) => ({ id: 'stake-' + bet, name: fmtCoins(bet) + ' স্টেক', bet }));
}
let TIERS = buildTiers(STAKE_TIERS);

function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}
function loadWallet() {
  try {
    const w = JSON.parse(localStorage.getItem('uno-adda-wallet') || 'null');
    if (w && typeof w.balance === 'number') return { balance: Math.max(0, Math.floor(w.balance)), lastGiftDate: w.lastGiftDate || '', lastRescueDate: w.lastRescueDate || '' };
  } catch { /* fresh wallet */ }
  return { balance: 500, lastGiftDate: '', lastRescueDate: '' };
}
let wallet = loadWallet();
function saveWallet() { localStorage.setItem('uno-adda-wallet', JSON.stringify(wallet)); }

// ------------------------------------------------------------ account API
async function apiFetch(path, opts) {
  opts = opts || {};
  try {
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(sessionToken ? { Authorization: 'Bearer ' + sessionToken } : {}),
      },
      body: opts.body != null ? JSON.stringify(opts.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    if (typeof fpUsageAdd === 'function') {
      fpUsageAdd(opts.body != null ? JSON.stringify(opts.body).length : 0, data ? JSON.stringify(data).length : 0);
    }
    return { status: res.status, ok: res.ok, data };
  } catch {
    return { status: 0, ok: false, data: null };
  }
}
function apiGet(path) { return apiFetch(path); }
function apiPost(path, body) { return apiFetch(path, { method: 'POST', body: body || {} }); }

// Reconcile the painted balance with a server-confirmed coin count.
function setCoins(n) {
  wallet.balance = Math.max(0, Math.floor(Number(n) || 0));
  if (account) account.coins = wallet.balance;
  saveWallet();
  paintWallet();
}

function loadProfile() {
  try {
    const p = JSON.parse(localStorage.getItem('uno-adda-profile') || 'null');
    if (p) return {
      avatar: (Number.isInteger(p.avatar) && p.avatar >= 0 && p.avatar <= 3) ? p.avatar : null,
      wins: Math.max(0, p.wins | 0),
      coinsWon: Math.max(0, p.coinsWon | 0),
    };
  } catch { /* fresh profile */ }
  return { avatar: null, wins: 0, coinsWon: 0 };
}
let profile = loadProfile();
function saveProfile() { localStorage.setItem('uno-adda-profile', JSON.stringify(profile)); }
function myAvatar() { return profile.avatar != null ? profile.avatar : 0; }

// Compact coin display (user order 2026-11-22): balances are
// unbounded, so compact UI shows 500 / 1k / 1.5k / 100k / 1M / 2.5M
// (Latin digits, at most 1 decimal, trimmed). fmtExact keeps the full
// number with thousands separators for detail views + tooltips.
function fmtCoins(n) {
  n = Number(n) || 0;
  const sign = n < 0 ? '-' : '';
  const a = Math.abs(n);
  if (a < 1000) return sign + Math.floor(a);
  const units = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']];
  for (const [u, s] of units) {
    if (a >= u) {
      const v = a / u;
      const str = v >= 10 ? String(Math.floor(v)) : String(Math.round(v * 10) / 10).replace(/\.0$/, '');
      return sign + str + s;
    }
  }
  return sign + Math.floor(a);
}
function fmtExact(n) {
  return (Number(n) || 0).toLocaleString('en-US');
}

let lastPaintedBalance = null;
function paintWallet() {
  const changed = lastPaintedBalance !== null && lastPaintedBalance !== wallet.balance;
  lastPaintedBalance = wallet.balance;
  document.querySelectorAll('.coin-balance').forEach(el => {
    el.textContent = fmtCoins(wallet.balance);
    el.title = fmtExact(wallet.balance) + ' coins';
    if (changed) { // theme pack: the balance ticks with a bounce
      el.classList.remove('bump');
      void el.offsetWidth; // restart the animation
      el.classList.add('bump');
      setTimeout(() => el.classList.remove('bump'), 600);
    }
  });
  paintGift();
  if (typeof paintTierStates === 'function') paintTierStates();
}
function paintGift() {
  const b = $('btn-gift');
  if (!b) return;
  const claimed = wallet.lastGiftDate === todayStr();
  b.disabled = claimed;
  b.textContent = claimed ? '🎁 Come back tomorrow' : '🎁 Daily Gift +200,000';
  paintRewardsStrip(); // v5.26: the strip chip mirrors the gift state
}
function coinBurst(anchor) {
  if (!anchor) return;
  const r = anchor.getBoundingClientRect();
  for (let i = 0; i < 9; i++) {
    const img = document.createElement('img');
    img.src = 'art/coin_64.webp';
    img.alt = '';
    img.className = 'coin-fly';
    img.style.left = (r.left + r.width / 2 - 15) + 'px';
    img.style.top = (r.top + r.height / 2 - 15) + 'px';
    img.style.setProperty('--dx', ((Math.random() * 170) - 85) + 'px');
    img.style.setProperty('--dy', (-(40 + Math.random() * 110)) + 'px');
    document.body.appendChild(img);
    setTimeout(() => img.remove(), 900);
  }
}
async function claimGift() {
  if (wallet.lastGiftDate === todayStr()) return; // button is disabled anyway
  const res = await apiPost('/api/wallet/gift');
  if (res.ok && res.data) {
    wallet.lastGiftDate = todayStr(); // paint hint only — the server decides
    setCoins(res.data.coins);
    if (window.FX) window.FX.playFx('dailygift');
    coinBurst($('rw-gift') || $('btn-gift')); // v5.26: burst from the visible strip chip
    sfx('win');
    toast(res.data.vipBonus
      ? '🎁 Daily gift: +200,000 coins + 💎 VIP বোনাস +' + res.data.vipBonus + '!'
      : '🎁 Daily gift: +200,000 coins!');
  } else if (res.status === 409) {
    wallet.lastGiftDate = todayStr();
    saveWallet();
    paintWallet();
    toast('🎁 Already claimed — come back tomorrow!');
  } else {
    toast('Gift failed — check your connection and try again.');
  }
}
// Free refill so nobody is ever hard-locked: the server grants +1,000,000 once
// a day when the balance is under 500,000 and today's gift is already claimed.
async function apiRescue() {
  const res = await apiPost('/api/wallet/rescue');
  if (res.ok && res.data) {
    wallet.lastRescueDate = todayStr();
    setCoins(res.data.coins);
    toast('🪙 Free refill: +1,000,000 coins — good luck!');
    return true;
  }
  return false;
}
$('btn-gift').onclick = claimGift;

// ------------------------------------------------------------ mode navigation
// The lobby is ONLY a header + the 4 mode tiles. Every tile opens a
// dedicated full-screen mode view (its own screen, back button, and
// one big action); no options ever expand inline in the lobby.
function openMode(name) {
  showView(name);
  // Stake-rail hotfix (v5.22): re-fetch the admin tier list when a
  // stake view opens — a client left open across an admin change
  // kept the old tiers until a full reload.
  if (name === 'quick' || name === 'bots' || name === 'friends') {
    try { fetchSiteSettings(); } catch { /* tiers refresh on next load */ }
  }
  if (name === 'quick') { paintTierStates(); loadRankedSummary(); }
  if (name === 'friends') { loadFriends(); renderStakeChips(); }
  if (name === 'bots') renderStakeChips();
  if (name === 'division') loadDivision();
  sfx('click');
}
document.querySelectorAll('.tile').forEach(t => { t.onclick = () => openMode(t.dataset.tile); });
document.querySelectorAll('[data-back]').forEach(b => { b.onclick = () => { showView('home'); sfx('click'); }; });

// v5.26 SKY-GLASS: hero CTA + bottom nav + rewards strip (all trigger
// existing handlers — no new behaviour, only new entry points).
const heroPlayBtn = $('btn-hero-play');
if (heroPlayBtn) heroPlayBtn.onclick = () => openMode('quick');
document.querySelectorAll('.bottom-nav [data-nav]').forEach(b => {
  b.onclick = () => {
    document.querySelectorAll('.bottom-nav [data-nav]').forEach(x => x.classList.toggle('active', x === b));
    const k = b.dataset.nav;
    if (k === 'home') showView('home');
    else if (k === 'event') openTournaments();
    else if (k === 'adda') openGchat();
    else if (k === 'social') showView('friends');
    sfx('click');
  };
});
function paintRewardsStrip() {
  const g = $('rw-gift-sub');
  if (g) g.textContent = ($('btn-gift') && $('btn-gift').disabled) ? 'নেওয়া হয়েছে' : 'দাবি করুন';
  const m = $('rw-missions-sub');
  if (m) {
    const b = $('missions-badge');
    m.textContent = (b && !b.classList.contains('hidden') && b.textContent.trim()) ? b.textContent.trim() + 'টি বাকি' : 'মিশন';
  }
  const s = $('rw-spin-sub');
  if (s) { const d = $('spin-dot'); s.textContent = (d && !d.classList.contains('hidden')) ? 'ফ্রি স্পিন আছে' : 'স্পিন'; }
}
if ($('rw-gift')) $('rw-gift').onclick = () => $('btn-gift').click();
if ($('rw-spin')) $('rw-spin').onclick = () => $('btn-spin').click();
if ($('rw-board')) $('rw-board').onclick = () => $('btn-board').click();
// v5.26.1 home-scroll-1: header 🏆 icon delegates to the hidden
// #btn-board (same pattern as the rewards-strip chip above).
if ($('btn-board-icon')) $('btn-board-icon').onclick = () => $('btn-board').click();
if ($('rw-missions')) $('rw-missions').onclick = () => $('btn-missions').click();

// ------------------------------------------------------------ quick tiers
let selectedTier = TIERS[0];
function renderTierList() {
  TIERS = buildTiers(STAKE_TIERS);
  if (!TIERS.some((t) => selectedTier && t.id === selectedTier.id)) selectedTier = TIERS[0];
  $('tier-list').innerHTML = TIERS.map(t => `
  <button class="tier" data-tier="${t.id}">
    <span class="tier-main">
      <span class="tier-name">${t.name}</span>
      <span class="tier-tag">জয়ী পট পায় · ৫+ জনে ভাগ ৬০/৪০</span>
      <span class="tier-cant hidden">Not enough coins</span>
    </span>
    <span class="tier-bet"><img class="coin-ic" src="art/coin_64.webp" alt=""> ${fmtCoins(t.bet)}</span>
  </button>`).join('');
  document.querySelectorAll('.tier').forEach(b => {
    b.onclick = () => selectTier(TIERS.find(t => t.id === b.dataset.tier));
  });
  paintTierStates();
}
function selectTier(t) {
  if (!t) return;
  selectedTier = t;
  paintTierStates();
  sfx('click');
}
function paintTierStates() {
  document.querySelectorAll('.tier').forEach(b => {
    const t = TIERS.find(x => x.id === b.dataset.tier);
    if (!t) return;
    b.classList.toggle('selected', selectedTier && t.id === selectedTier.id);
    const cant = wallet.balance < t.bet;
    b.classList.toggle('cant-afford', cant);
    const badge = b.querySelector('.tier-cant');
    if (badge) badge.classList.toggle('hidden', !cant);
  });
  if (selectedTier) {
    $('btn-quick-find').textContent = `🔎 Find Match · stake ${fmtCoins(selectedTier.bet)} 🪙`;
    $('quick-note').textContent = wallet.balance < selectedTier.bet
      ? `You have ${wallet.balance} coins — this tier needs ${selectedTier.bet}. Claim the Daily Gift 🎁 or pick a cheaper tier; a free refill may apply at Find Match.`
      : `পট = স্টেক × খেলোয়াড় — জয়ী পুরো পট পাবে; ৫ জন বা বেশি হলে ২ ওইনার (১ম ৬০% · ২য় ৪০%)। স্টেক কাটা হবে ম্যাচ শুরু হলেই।`;
  }
}
renderTierList();
$('btn-quick-find').onclick = () => openCountPage('quick', selectedTier);

// ------------------------------------------------------------ player-count step (Quick / Wild)
// After the stake tier (Quick) or the mode screen (Wild), the player
// picks how many people they want at the table (2–12). STAKE SPEC
// (owner, 2026-11-24): a Quick (stake) table starts ONLY when it
// fills to exactly the picked count — the pool keys by seat count
// too. Wild (no stake) keeps the flexible grace start.
let pendingLive = null; // { kind: 'quick'|'wild', tier }
let selectedCount = 4;
$('count-grid').innerHTML = Array.from({ length: 11 }, (_, i) => i + 2).map((n) =>
  `<button class="count-opt" data-count="${n}"><b>${n}</b><span>জন</span></button>`).join('');
function paintCountGrid() {
  document.querySelectorAll('.count-opt').forEach((b) =>
    b.classList.toggle('selected', Number(b.dataset.count) === selectedCount));
  // v5.26 SKY-GLASS: the wild screen's inline picker shares selectedCount
  document.querySelectorAll('[data-wcount]').forEach((b) =>
    b.classList.toggle('selected', Number(b.dataset.wcount) === selectedCount));
  if (pendingLive) {
    $('btn-count-find').textContent = pendingLive.kind === 'quick'
      ? `🔍 Find Match · ${pendingLive.tier.bet} 🪙 · সর্বোচ্চ ${selectedCount} জন`
      : `🔍 Find Match · সর্বোচ্চ ${selectedCount} জন`;
  }
}
document.querySelectorAll('.count-opt').forEach((b) => {
  b.onclick = () => { selectedCount = Number(b.dataset.count) || 4; paintCountGrid(); sfx('click'); };
});
// v5.26 SKY-GLASS: the wild screen carries the same count picker inline
// (2/3/4/6/8/12) — it shares selectedCount with the count step.
document.querySelectorAll('[data-wcount]').forEach((b) => {
  b.onclick = () => { selectedCount = Number(b.dataset.wcount) || 4; paintCountGrid(); sfx('click'); };
});
function openCountPage(kind, tier) {
  pendingLive = { kind, tier: tier || null };
  $('view-count').dataset.kind = kind; // v5.26: per-kind selected accent
  $('count-title-sub').textContent = kind === 'quick'
    ? `⚡ Quick Match · ${tier.name} · stake ${tier.bet} 🪙 — ${potSplitText(selectedCount)} · টেবিল পূর্ণ হলেই শুরু`
    : '🌈 Go Wild — Live · কোনো স্টেক নেই · first to 500';
  paintCountGrid();
  showView('count');
  sfx('click');
}
$('btn-count-back').onclick = () => { showView(pendingLive ? pendingLive.kind : 'home'); sfx('click'); };
$('btn-count-find').onclick = () => {
  if (!pendingLive) return;
  if (pendingLive.kind === 'quick') startQuickMatch(pendingLive.tier, selectedCount);
  else startWildMatch(selectedCount);
};

// ------------------------------------------------------------ mode pickers (bots / friends)
let botsPick = 2;
document.querySelectorAll('#bots-pick-row .seg-card').forEach(b => {
  b.onclick = () => {
    botsPick = Number(b.dataset.bots) || 2;
    document.querySelectorAll('#bots-pick-row .seg-card').forEach(x => x.classList.toggle('selected', x === b));
    paintStakeNotes();
    sfx('click');
  };
});
let friendMode = 'classic';
document.querySelectorAll('#mode-pick-row .seg-card').forEach(b => {
  b.onclick = () => {
    friendMode = b.dataset.mode || 'classic';
    document.querySelectorAll('#mode-pick-row .seg-card').forEach(x => x.classList.toggle('selected', x === b));
    sfx('click');
  };
});
let seatsPick = 4;
document.querySelectorAll('#seats-pick-row .seg-chip').forEach(b => {
  b.onclick = () => {
    seatsPick = Number(b.dataset.seats) || 4;
    document.querySelectorAll('#seats-pick-row .seg-chip').forEach(x => x.classList.toggle('selected', x === b));
    paintStakeNotes();
    sfx('click');
  };
});
// Bot difficulty + turn-timer pickers (Phase 1).
let botDifficulty = 'normal';
document.querySelectorAll('#bots-diff-row .seg-card').forEach(b => {
  b.onclick = () => {
    botDifficulty = b.dataset.diff || 'normal';
    document.querySelectorAll('#bots-diff-row .seg-card').forEach(x => x.classList.toggle('selected', x === b));
    sfx('click');
  };
});
let botsTimer = 30;
document.querySelectorAll('#bots-timer-row .seg-chip').forEach(b => {
  b.onclick = () => {
    botsTimer = Number(b.dataset.timer) || 30;
    document.querySelectorAll('#bots-timer-row .seg-chip').forEach(x => x.classList.toggle('selected', x === b));
    sfx('click');
  };
});
let roomTimer = 30;
document.querySelectorAll('#room-timer-row .seg-chip').forEach(b => {
  b.onclick = () => {
    roomTimer = Number(b.dataset.timer) || 30;
    document.querySelectorAll('#room-timer-row .seg-chip').forEach(x => x.classList.toggle('selected', x === b));
    sfx('click');
  };
});

// ------------------------------------------------------------ friends (Phase 1)
// Friend list lives in the AccountsDO: request by Player ID, accept /
// decline, remove, and — while hosting a room lobby — invite (which
// lands as a notification + push on the friend's phone).
let friendsData = { friends: [], requests: [], sent: [] };
async function loadFriends() {
  const res = await apiGet('/api/friends');
  if (res.ok && res.data) friendsData = res.data;
  renderFriends();
  // Level frames (v5.20): fetch levels for friends + requests in bulk.
  ensureLevels([...(friendsData.friends || []).map(f => f.playerId), ...(friendsData.requests || []).map(f => f.playerId)]);
  if (typeof fpLoadFollowing === 'function') fpLoadFollowing();
}
// Friends rows show the level as plain text beside the name (v5.22):
// the LV pill was removed with the frame-outside-photo fix, which also
// removed the only level text from these rows — the level-refresh test
// (stake-spec levelRefreshTest) proves friends rows repaint the level,
// and LV 1 / LV 2 both use the lvl01 frame, so the frame alone cannot
// carry it. A text label in the name column never overlaps the photo,
// so the approved geometry still holds. Resolves the level the same way
// avatarHtml does (row field, else the bulk level cache).
function friendLevelTag(f) {
  const lv = f && f.level != null ? f.level : levelForPlayerId(f && f.playerId);
  return lv != null ? `<span class="friend-level">LV ${lv}</span>` : '';
}
function renderFriends() {
  const reqBox = $('friend-requests');
  if (!reqBox) return;
  reqBox.innerHTML = (friendsData.requests || []).length
    ? '<h4 class="mode-h">Friend requests</h4>' + friendsData.requests.map(f => `
      <div class="friend-row"><span class="tap-profile" data-profile="${f.playerId}">${avatarHtml(f, 0, 'span')}</span>
        <span class="friend-main tap-profile" data-profile="${f.playerId}"><b>${esc(f.name)}</b>${friendLevelTag(f)}<span class="muted">ID ${f.playerId}</span></span>
        <button class="btn small primary" data-accept="${f.playerId}">Accept</button>
        <button class="btn small" data-decline="${f.playerId}">Decline</button>
      </div>`).join('')
    : '';
  reqBox.querySelectorAll('[data-profile]').forEach(el => { el.onclick = () => openPlayerProfile(Number(el.dataset.profile)); });
  reqBox.querySelectorAll('[data-accept]').forEach(b => { b.onclick = async () => { await apiPost('/api/friends/accept', { playerId: Number(b.dataset.accept) }); toast('Friend added 🎉'); loadFriends(); }; });
  reqBox.querySelectorAll('[data-decline]').forEach(b => { b.onclick = async () => { await apiPost('/api/friends/decline', { playerId: Number(b.dataset.decline) }); loadFriends(); }; });
  const inRoomLobby = !!(snap && snap.room.status === 'waiting' && !(snap.you && snap.you.spectator));
  const list = $('friend-list');
  // Feature-picks: starred favourites pin to the top of the list.
  const sortedFriends = [...(friendsData.friends || [])].sort((a, b) =>
    (b.starred ? 1 : 0) - (a.starred ? 1 : 0) || (b.online ? 1 : 0) - (a.online ? 1 : 0));
  list.innerHTML = sortedFriends.length
    ? sortedFriends.map(f => `
      <div class="friend-row"><span class="tap-profile" data-profile="${f.playerId}">${avatarHtml(f, 0, 'span')}</span>
        <span class="friend-main tap-profile" data-profile="${f.playerId}"><b>${nameHtml(f)}</b>${titleTagHtml(f)}${friendLevelTag(f)} <span class="online-dot ${f.online ? 'on' : ''}"></span><span class="muted">ID ${f.playerId}${f.online ? ' · Online' : ' · Offline'}${f.district ? ' · 📍 ' + esc(f.district) : ''}</span>${f.bio ? `<span class="friend-bio">${esc(f.bio)}</span>` : ''}${f.h2h && (f.h2h.w || f.h2h.l) ? `<span class="h2h-tag">⚔️ H2H ${f.h2h.w}–${f.h2h.l}</span>` : ''}</span>
        <span class="friend-acts">
        <button class="btn small star-btn ${f.starred ? 'on' : ''}" data-star="${f.playerId}" data-starred="${f.starred ? '1' : ''}" title="পছন্দের বন্ধু (স্টার)">${f.starred ? '⭐' : '☆'}</button>
        <button class="btn small" data-dm="${f.playerId}" data-dm-name="${esc(f.name)}">💬</button>
        <button class="btn small" data-challenge="${f.playerId}" data-challenge-name="${esc(f.name)}">⚔️ 1v1</button>
        <button class="btn small" data-match-invite="${f.playerId}" data-match-invite-name="${esc(f.name)}" title="স্টেক ম্যাচ ইনভাইট">🎮 ম্যাচ</button>
        <button class="btn small" data-call="${f.playerId}" data-call-name="${esc(f.name)}">📞</button>
        <button class="btn small" data-gift="${f.playerId}" data-gift-name="${esc(f.name)}">🎁 Gift</button>
        ${inRoomLobby ? `<button class="btn small primary" data-invite="${f.playerId}">Invite</button>` : ''}
        <button class="btn small" data-report="${f.playerId}" data-report-name="${esc(f.name)}">🚩</button>
        <button class="btn small" data-block="${f.playerId}" data-block-name="${esc(f.name)}">🚫</button>
        <button class="btn small danger" data-remove-friend="${f.playerId}">Remove</button>
        </span>
      </div>`).join('')
    : '<p class="muted">No friends yet — add one by Player ID!</p>';
  list.querySelectorAll('[data-profile]').forEach(el => { el.onclick = () => openPlayerProfile(Number(el.dataset.profile)); });
  list.querySelectorAll('[data-star]').forEach(b => {
    b.onclick = async () => {
      const res = await apiPost('/api/friends/star', { playerId: Number(b.dataset.star), starred: !b.dataset.starred });
      if (res.ok) { toast(b.dataset.starred ? '☆ স্টার সরানো হয়েছে' : '⭐ পছন্দের বন্ধু করা হয়েছে'); loadFriends(); }
      else toast((res.data && res.data.error) || 'Failed');
    };
  });
  list.querySelectorAll('[data-invite]').forEach(b => { b.onclick = () => inviteFriend(Number(b.dataset.invite)); });
  list.querySelectorAll('[data-gift]').forEach(b => { b.onclick = () => openGiftModal(Number(b.dataset.gift), b.dataset.giftName); });
  list.querySelectorAll('[data-remove-friend]').forEach(b => {
    b.onclick = async () => { await apiPost('/api/friends/remove', { playerId: Number(b.dataset.removeFriend) }); toast('Friend removed'); loadFriends(); };
  });
  list.querySelectorAll('[data-dm]').forEach(b => { b.onclick = () => openDmThread(Number(b.dataset.dm), b.dataset.dmName); });
  list.querySelectorAll('[data-challenge]').forEach(b => { b.onclick = () => startSocialRoom('h2h', Number(b.dataset.challenge), b.dataset.challengeName); });
  list.querySelectorAll('[data-match-invite]').forEach(b => { b.onclick = () => sendMatchInvite(Number(b.dataset.matchInvite), b.dataset.matchInviteName); });
  list.querySelectorAll('[data-call]').forEach(b => { b.onclick = () => startSocialRoom('call', Number(b.dataset.call), b.dataset.callName); });
  list.querySelectorAll('[data-report]').forEach(b => { b.onclick = () => openReport(Number(b.dataset.report), b.dataset.reportName); });
  list.querySelectorAll('[data-block]').forEach(b => {
    b.onclick = async () => {
      const res = await apiPost('/api/blocks', { playerId: Number(b.dataset.block) });
      if (res.ok) { toast('🚫 ' + b.dataset.blockName + ' ব্লক করা হয়েছে'); loadFriends(); }
      else toast((res.data && res.data.error) || 'Block failed');
    };
  });
}
async function inviteFriend(playerId) {
  if (!snap) return;
  const res = await apiPost('/api/invite', { playerId, code: snap.room.code });
  toast(res.ok ? 'Invite sent 🎮' : ((res.data && res.data.error) || 'Invite failed'));
}
$('btn-add-friend').onclick = async () => {
  const id = Number($('in-friend-id').value.trim());
  if (!id) return toast('Enter a Player ID');
  const res = await apiPost('/api/friends/request', { playerId: id });
  if (res.ok) {
    toast(res.data && res.data.state === 'friends' ? 'You are now friends! 🎉' : 'Friend request sent ✓');
    $('in-friend-id').value = '';
    loadFriends();
  } else {
    toast((res.data && res.data.error) || 'Could not send the request');
  }
};

// Presence heartbeat (Phase 1): on entry + every 60s while the app is
// open; friends see me as online while my last beat is < 90s old.
let presenceStarted = false;
function startPresence() {
  if (presenceStarted) return;
  presenceStarted = true;
  const beat = () => { if (sessionToken) apiPost('/api/presence', {}); };
  beat();
  // v5.26.3 MEMORY — was a raw 60s interval; a hidden tab is not
  // "online", so the beat pauses with the tab and fires once on return
  // (resumeNow) so friends see me back immediately.
  // v5.26.9 fix #5: kept at 60 s deliberately — the server treats a
  // beat older than 90 s as offline, so any slower beat would flap
  // presence; this is the floor, not a leftover.
  Pollers.register('presence', beat, 60000, 'pause-hidden', true);
}

// Invite links (Phase 1): ?room=CODE is captured at load (and stripped
// from the URL); once logged in, the join flow opens with the code
// prefilled and joins automatically.
let pendingRoomCode = null;
try {
  const params = new URLSearchParams(location.search);
  const p = params.get('room');
  if (p && /^[A-Za-z0-9]{6}$/.test(p)) {
    pendingRoomCode = p.toUpperCase();
    history.replaceState(null, '', location.pathname);
  }
  // Referral links (Build 2): ?ref=<Player ID> is kept for the signup
  // form (and prefilled into it) until an account is created.
  const ref = params.get('ref');
  if (ref && /^\d{1,8}$/.test(ref)) {
    localStorage.setItem('uno-adda-ref', ref);
    const field = $('auth-ref');
    if (field) field.value = ref;
    history.replaceState(null, '', location.pathname);
  }
} catch { /* no URL API */ }
function handlePendingInvite() {
  if (!pendingRoomCode) return;
  const code = pendingRoomCode;
  pendingRoomCode = null;
  openMode('friends');
  $('in-code').value = code;
  joinRoomWith(code, false);
}

// ------------------------------------------------------------ profile chip & avatar picker
// The home chip shows my account (photo or character, name, Player ID) and
// opens the profile screen. The character picker lives in the profile.
function paintProfileChip() {
  paintAvatarEl($('name-avatar'), 'name-avatar av',
    account ? { photo: account.photo, avatar: myAvatar() } : null, 0);
  paintLevelFrame($('name-avatar'), account ? account.level || 1 : null, 'md');
  const n = $('profile-chip-name');
  if (n) {
    n.textContent = account ? account.name : 'Player';
    n.style.color = account && account.nameColor ? (NAME_COLOR_HEX[account.nameColor] || '') : '';
  }
  const chip = $('profile-chip');
  if (chip) chip.classList.toggle('is-vip', !!(account && account.isVip));
  const i = $('profile-chip-id');
  if (i) {
    const title = account && account.title && account.title !== 'novice' ? TITLE_LABELS[account.title] : null;
    i.textContent = account
      ? 'ID: ' + account.playerId + (title ? ' · ' + title : '') + (account.isVip ? ' · 💎 VIP' : '')
      : 'ID: —';
  }
  // Level system (v5.19): the lobby header shows the level badge.
  const lv = $('profile-chip-level');
  if (lv) {
    lv.textContent = 'LV ' + (account && account.level ? account.level : 1);
    lv.classList.toggle('hidden', !account);
  }
  // শেরু ভাই mini in the chip sub-line (LV • ID • pet+treasure).
  try {
    const chipSheru = $('profile-chip-sheru');
    if (chipSheru) {
      const chipHtml = (account && window.Sheru)
        ? ' • ' + window.Sheru.petHtml(account.playerId, account.wins, 'leaderboard') : '';
      if (chipSheru.innerHTML !== chipHtml) chipSheru.innerHTML = chipHtml;
    }
  } catch { /* শেরু ভাই must never break the chip */ }
}
$('profile-chip').onclick = openProfile;
$('my-avatar').onclick = openProfile;
paintProfileChip();
document.querySelectorAll('.pick-av').forEach(b => {
  b.onclick = () => {
    profile.avatar = Number(b.dataset.av);
    if (account) account.avatar = profile.avatar;
    saveProfile();
    paintProfileChip();
    if (account) paintProfile();
    sfx('click');
  };
});

// ------------------------------------------------------------ live matchmaking
// Quick Match and Go Wild are LIVE-only: a dedicated socket to the
// MatchmakerDO (/ws-match) queues this player in exactly one pool
// ('quick:<bet>' or 'wild'); pools are strictly isolated server-side.
// NO stake is deducted while queueing — the Quick stake moves only
// when the match actually starts (see deductLiveStake), so a search
// that finds nobody, or an opponent who never shows, costs nothing.
let quick = null; // { tier, bet, roomCode, settledKey, payout }
let live = null;  // { kind: 'quick'|'wild', pool, tier, bet, startedAt, notFound }
let mmWs = null;
// v5.26.3 resume (P1, mm heartbeat): the matchmaker socket had NO
// heartbeat — a half-open dead socket hangs the search exactly like
// a dead game socket hangs a match, and worse, Retry reuses a socket
// with readyState <= 1, so a dead one would swallow the retry whole.
// 25s probe, 2 misses = dead: close it and surface the expired
// state (showNotFound 'expired'), never a toast loop, never an
// unbounded retry. The timer is keyed to the socket instance: a
// replaced or closed socket stops its own timer.
// Liveness proof, current server: the MatchmakerDO has NO ping
// handler (src/matchmaker.js answers unknown types with an error),
// so a probe is answered either by a future {type:'pong'} or by the
// 'Unknown message: ping' error — both reset the misses, and the
// error reply is swallowed here, never shown. Any inbound message
// (queue_update, matched, ...) also proves the socket is alive.
const MM_HB = { intervalMs: 25000, maxMisses: 2 };
let mmHb = { timer: null, misses: 0, awaiting: false, sock: null };
function mmHbStop() {
  if (mmHb.timer) { clearInterval(mmHb.timer); mmHb.timer = null; }
  mmHb.sock = null; mmHb.misses = 0; mmHb.awaiting = false;
}
function mmHbNoteTraffic() { mmHb.misses = 0; mmHb.awaiting = false; }
function mmHbStart(sock) {
  mmHbStop();
  if (!sock) return;
  mmHb.sock = sock;
  mmHb.timer = setInterval(() => {
    if (mmWs !== mmHb.sock || !live) { mmHbStop(); return; }
    if (mmHb.awaiting) {
      mmHb.misses++;
      mmHb.awaiting = false;
      if (mmHb.misses >= MM_HB.maxMisses) { mmHbExpire(); return; }
    }
    if (mmWs && mmWs.readyState === 1) {
      try { mmWs.send(JSON.stringify({ type: 'ping' })); mmHb.awaiting = true; }
      catch { mmHb.misses++; if (mmHb.misses >= MM_HB.maxMisses) mmHbExpire(); }
    } else {
      mmHb.misses++;
      if (mmHb.misses >= MM_HB.maxMisses) mmHbExpire();
    }
  }, MM_HB.intervalMs);
}
function mmHbExpire() {
  // Dead socket: detach + close it FIRST so Retry opens a fresh
  // socket instead of reusing this half-open one, then surface the
  // expired state (once — showNotFound is idempotent per search).
  mmHbStop();
  if (mmWs) {
    const s = mmWs;
    mmWs = null;
    s.onclose = s.onmessage = s.onopen = null;
    try { s.close(); } catch { /* already gone */ }
  }
  if (live && !live.notFound) showNotFound('expired');
}
window.__unoMmHb = {
  MM_HB, mmHbStart, mmHbStop, mmHbNoteTraffic, mmHbExpire,
  startLiveSearch, openMmSocket, showNotFound, teardownLiveSearch, cancelLiveSearch,
  getLive: () => live, getMmWs: () => mmWs,
  getState: () => ({ misses: mmHb.misses, awaiting: mmHb.awaiting, running: !!mmHb.timer, sockIsCurrent: !!mmHb.sock && mmHb.sock === mmWs }),
};
const countedMatchRooms = new Set();

async function startQuickMatch(tier, maxSize) {
  if (!tier) return;
  // Build 4: the Quick screen's Hardcore toggle doubles the stake —
  // the wallet flow runs on the EFFECTIVE bet throughout.
  const hardcore = !!($('in-hardcore') && $('in-hardcore').checked);
  // Stake-rail hotfix (v5.22): hardcore doubles the tier, but the
  // owner rule caps the effective bet at the max configured tier —
  // 100M stays the max even in hardcore.
  const maxTier = Math.max(...STAKE_TIERS);
  const effBet = hardcore ? Math.min(tier.bet * 2, maxTier) : tier.bet;
  if (wallet.balance < 20) await apiRescue(); // server grants the free refill if eligible
  if (wallet.balance < effBet) {
    const hint = wallet.lastGiftDate !== todayStr()
      ? 'Claim your Daily Gift 🎁 — or pick a smaller stake.'
      : 'Pick the smallest stake — or come back tomorrow for your Daily Gift.';
    showError(`Not enough coins for ${tier.name}${hardcore ? ' 💀 Hardcore' : ''} (needs ${effBet}, you have ${wallet.balance}). ${hint}`);
    toast(`Not enough coins for ${tier.name} — ${hint}`);
    return;
  }
  quick = { tier, bet: effBet, hardcore, roomCode: null, settledKey: null, payout: 0 };
  startLiveSearch('quick', tier, maxSize, hardcore);
}

function startWildMatch(maxSize) {
  startLiveSearch('wild', null, maxSize);
}

function poolLabel() {
  if (!live) return '';
  if (live.kind === 'ranked') return 'Ranked · 1v1 · ELO match';
  if (live.kind === 'division') return 'Division · 1v1 · no stake · 10-min match';
  return live.kind === 'quick'
    ? `${live.hardcore ? '💀 Hardcore · ' : ''}Quick Match · ${live.tier.name} · stake ${live.bet}`
    : 'Go Wild — Live · no stakes';
}

function startLiveSearch(kind, tier, maxSize, hardcore) {
  cancelResumeForNewGame(); // v5.26.5 FIX 3.4 (C3): a fresh search never lets a later resume attempt hijack the socket
  live = {
    kind,
    tier: tier || null,
    hardcore: !!hardcore,
    bet: tier ? (hardcore ? tier.bet * 2 : tier.bet) : 0,
    pool: kind === 'quick' ? (hardcore ? 'hardcore:' + tier.bet : 'quick:' + tier.bet) : kind === 'ranked' ? 'ranked' : kind === 'division' ? 'division' : 'wild',
    maxSize: (kind === 'ranked' || kind === 'division') ? 2 : (maxSize || 4),
    startedAt: Date.now(),
    notFound: false,
  };
  $('mm-title').textContent = kind === 'quick' ? (hardcore ? '💀 Finding hardcore players…' : '⚡ Finding live players…') : kind === 'ranked' ? '🎯 Ranked opponent খুঁজছি…' : kind === 'division' ? '🏆 Division opponent খুঁজছি…' : '🌈 Finding live players…';
  $('mm-pool-label').textContent = kind === 'quick'
    ? (hardcore ? `💀 Hardcore · no hints · 15s turns · ${potSplitText(live.maxSize)}` : `Quick Match · one round · ${potSplitText(live.maxSize)}`)
    : kind === 'ranked'
      ? 'Ranked · 1v1 · one round · ELO + season points'
      : kind === 'division'
        ? 'Division · 1v1 · কোনো স্টেক নেই · 10 মিনিটের ম্যাচ · ডিসকানেক্ট = হার'
        : 'Go Wild — Live · first to 500';
  $('mm-table-status').textContent = 'টেবিল তৈরি হচ্ছে…';
  $('mm-searching').classList.remove('hidden');
  if (window.FX) window.FX.showLoading($('mm-searching'));
  $('mm-notfound').classList.add('hidden');
  renderMmSlots(null);
  $('mm-modal').classList.remove('hidden');
  Tick.unregister('mmElapsed');
  Tick.register('mmElapsed', 250, paintMmElapsed);
  paintMmElapsed();
  openMmSocket();
}

function paintMmElapsed() {
  if (!live) return;
  const sec = Math.floor((Date.now() - live.startedAt) / 1000);
  // Write-only-on-change: the text only changes once a second, so
  // the 250 ms Tick job writes at most once a second.
  setText($('mm-elapsed'), `Searching… ${sec}s · ${poolLabel()}`);
  // At ~35s show the not-found panel even though the server queue
  // entry lives until its 40s TTL — a match landing in the gap still
  // proceeds straight into the game.
  if (sec >= 35 && !live.notFound) showNotFound();
}

function openMmSocket() {
  if (mmWs && mmWs.readyState <= 1) { sendFindMatch(); mmHbStart(mmWs); return; }
  mmWs = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws-match');
  mmWs.onerror = () => {}; // surfaced through onclose
  mmWs.onopen = () => sendFindMatch();
  mmWs.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    mmHbNoteTraffic(); // any inbound message proves the socket is alive
    if (msg.type === 'pong') return; // future server ping support
    if (msg.type === 'matched') onMatched(msg);
    else if (msg.type === 'queue_update') {
      if (live) {
        // Stake pools fill to the EXACT picked count before starting
        // (owner spec) — say plainly how many are still missing.
        $('mm-table-status').textContent = live.pool !== 'wild' && msg.target > msg.count
          ? `টেবিল তৈরি হচ্ছে… ${msg.count}/${msg.target} জন — আরও ${msg.target - msg.count} জন বাকি`
          : msg.count > 1
            ? `টেবিল তৈরি হচ্ছে… ${msg.count} জন পেয়েছি (সর্বোচ্চ ${msg.target} জন)`
            : 'টেবিল তৈরি হচ্ছে… আরও প্লেয়ার খুঁজছি';
      }
    }
    else if (msg.type === 'match_timeout') showNotFound();
    else if (msg.type === 'error') {
      // The current MatchmakerDO has no ping handler: it answers our
      // heartbeat probe with 'Unknown message: ping'. That reply is
      // liveness proof (already counted above) — never show it.
      if (/^Unknown message: ping$/.test(msg.message || '')) return;
      showError(msg.message);
      if (/Session expired/.test(msg.message)) { teardownLiveSearch(true); forceLogout(); }
    }
  };
  mmWs.onclose = () => {
    mmWs = null;
    mmHbStop();
    if (live && !live.notFound) showNotFound(); // server unreachable mid-search
  };
  mmHbStart(mmWs);
}

function sendFindMatch() {
  if (mmWs && mmWs.readyState === 1 && live) {
    mmWs.send(JSON.stringify({ type: 'find_match', pool: live.pool, session: sessionToken, avatar: profile.avatar, maxSize: live.maxSize || 4 }));
  }
}

// reason 'expired' (heartbeat: dead socket) gets its own text —
// "no player found" would be the wrong explanation for a dropped
// connection. Any other call resets the default text, so a retry
// after an expiry never shows the stale expired wording.
const MM_NOTFOUND_DEFAULT = 'কোনো লাইভ প্লেয়ার পাওয়া যায়নি 😔<br>No live player found — please try again later, or play in another slot.';
const MM_NOTFOUND_EXPIRED = '🔌 সার্চের সংযোগ শেষ হয়ে গেছে — আবার চেষ্টা করুন।<br>Search expired — please try again.';
function showNotFound(reason) {
  if (!live || live.notFound) return;
  live.notFound = true;
  Tick.unregister('mmElapsed');
  $('mm-searching').classList.add('hidden');
  if (window.FX) window.FX.hideLoading();
  const nfText = $('mm-notfound') && $('mm-notfound').querySelector('.mm-notfound-text');
  if (nfText) nfText.innerHTML = reason === 'expired' ? MM_NOTFOUND_EXPIRED : MM_NOTFOUND_DEFAULT;
  $('mm-notfound').classList.remove('hidden');
}

function teardownLiveSearch(closeSocket) {
  mmHbStop();
  Tick.unregister('mmElapsed');
  if (window.FX) window.FX.hideLoading();
  live = null;
  if (closeSocket && mmWs) {
    const s = mmWs;
    mmWs = null;
    s.onclose = s.onmessage = s.onopen = null;
    try { s.close(); } catch { /* already gone */ }
  }
  $('mm-modal').classList.add('hidden');
  $('vs-modal').classList.add('hidden');
}

function cancelLiveSearch() {
  if (mmWs && mmWs.readyState === 1) {
    try { mmWs.send(JSON.stringify({ type: 'cancel_queue' })); } catch { /* ignore */ }
  }
  teardownLiveSearch(true);
}
$('btn-mm-cancel').onclick = () => {
  const backTo = live && live.kind === 'wild' ? 'wild' : live && live.kind === 'division' ? 'division' : 'quick';
  cancelLiveSearch();
  quick = null;
  showView(backTo); // searching cancels back to the mode screen, not the lobby
};
$('btn-mm-retry').onclick = () => {
  if (!live) return;
  live.startedAt = Date.now();
  live.notFound = false;
  $('mm-notfound').classList.add('hidden');
  $('mm-searching').classList.remove('hidden');
  Tick.unregister('mmElapsed');
  Tick.register('mmElapsed', 250, paintMmElapsed);
  paintMmElapsed();
  openMmSocket();
};
$('btn-mm-bots').onclick = () => {
  cancelLiveSearch();
  quick = null;
  openMode('bots');
};

function renderMmSlots(opponent) {
  const box = $('mm-slots');
  if (!box) return;
  box.innerHTML = `
    <div class="mm-slot filled">${avatarHtml({ photo: account && account.photo, avatar: myAvatar() }, 0, 'span')}<b>${esc(myName())}</b></div>
    ${opponent
      ? `<div class="mm-slot filled">${avatarHtml(opponent, 1, 'span')}<b>${esc(opponent.name)}</b></div>`
      : `<div class="mm-slot"><span class="avatar avq">?</span><b>Searching…</b></div>`}`;
}

// A match was found: VS screen up, room join in parallel (the reserved
// seat waits 20s — plenty). The matchmaker socket's job is done.
function onMatched(msg) {
  if (!live) return;
  cancelResumeForNewGame(); // v5.26.5 FIX 3.4 (C3): the matched join owns the socket from here
  const kind = live.kind;
  const bet = live.bet;
  Tick.unregister('mmElapsed');
  mmHbStop(); // the matchmaker socket's job is done
  if (mmWs) {
    const s = mmWs;
    mmWs = null;
    s.onclose = s.onmessage = s.onopen = null;
    try { s.close(); } catch { /* ignore */ }
  }
  if (quick && kind === 'quick') quick.roomCode = msg.code;
  live = null;
  sfx('match');
  renderMmSlots(msg.opponent);
  $('mm-modal').classList.add('hidden');
  showLiveVS(msg.players, msg.opponent, kind, bet, msg.pot);
  routeCode = msg.code;
  connect(() => send({
    type: 'join_room', code: msg.code, ticket: msg.ticket,
    name: myName(), avatar: profile.avatar, session: sessionToken,
  }));
}

function showLiveVS(players, opponent, kind, bet, pot) {
  paintAvatarEl($('vs-my-avatar'), 'avatar', { photo: account && account.photo, avatar: myAvatar(), avatarFrame: account && account.avatarFrame }, 0);
  paintLevelFrame($('vs-my-avatar'), account ? account.level || 1 : null, 'md');
  $('vs-my-name').textContent = myName();
  $('vs-my-badge').innerHTML = badgeChipHtml(account && account.wins);
  // Match-Found screen: the whole table (2–12), not just one opponent.
  const roster = Array.isArray(players) && players.length
    ? players.filter((p) => !p.you)
    : (opponent ? [opponent] : []);
  $('vs-opps').innerHTML = roster.map((p) => `
    <div class="vs-card">${avatarHtml(p, 0, 'span')}<b>${esc(p.name)}</b>${badgeChipHtml(p.wins)}</div>`).join('');
  const n = Array.isArray(players) && players.length ? players.length : roster.length + 1;
  $('vs-sub').textContent = kind === 'quick'
    ? `${live && live.hardcore ? '💀 Hardcore' : '⚡ Quick Match'} · ${n} জন · stake ${bet} · pot ${pot || bet * n} — ${potSplitText(n)}`
    : kind === 'ranked'
      ? '🎯 Ranked · 1v1 · one round — winner takes the ELO'
      : kind === 'division'
        ? '🏆 Division · 1v1 · 10 মিনিটের ম্যাচ — পয়েন্ট/রেটিংয়ের লড়াই!'
        : `🌈 Go Wild — Live · ${n} জন · first to 500`;
  $('vs-modal').classList.remove('hidden');
  setTimeout(() => $('vs-modal').classList.add('hidden'), 1800);
}

// WALLET-SECURITY-1: the Quick stake NO LONGER leaves the wallet from
// the client. The GameRoom settles the pot server-side — it reports the
// authoritative NET delta (pot share minus stake) per seat to
// /internal/match-history and the AccountsDO applies it idempotently
// per match key. A client-side deduction here would double-charge once
// the server settles. This function is kept as the "match started"
// hook (room-code adoption for bot stake games) — it moves no coins.
// Pre-start failure still costs nothing, ever.
function deductLiveStake(msg) {
  if (!quick || !msg.room.quick) return;
  const liveRoom = msg.room.liveKind === 'quick' || msg.room.liveKind === 'hardcore';
  if (!liveRoom && !quick.botStake) return;
  // Bot stake game (stake-spec-1): the room code is only known once
  // the first snapshot lands — adopt it, then the rail is identical.
  if (quick.botStake && !quick.roomCode) quick.roomCode = msg.room.code;
  if (msg.room.code !== quick.roomCode || msg.room.status !== 'playing') return;
  // No wallet call: the ROOM bet (msg.room.bet) is the single source of
  // truth and the server settles it at round end. (v5.22 fixed the old
  // three-numbers-for-one-stake bug — client tier vs clampBet 2M cap vs
  // wallet clamp — by making the room bet final; this change moves the
  // actual money movement server-side too.)
}

// Settle a finished quick match exactly once per room+round. The pot
// is settled SERVER-SIDE by the GameRoom's /internal/match-history
// report (authoritative bet + finishOrder, idempotent per match key) —
// the client only computes its DISPLAY share here (results screen) and
// refreshes its totals via apiStatsMatch. It no longer credits the
// wallet itself: a client-posted credit was an open mint.
function settleQuick(msg) {
  if (!quick || !msg.room.quick || msg.room.status !== 'roundEnd' || !msg.lastRound) return;
  const key = msg.room.code + '|' + msg.room.roundNo;
  if (quick.settledKey === key) return;
  quick.settledKey = key;
  const winner = msg.seats.find(s => s.id === msg.lastRound.winnerSeatId);
  const pot = (msg.room.bet || quick.bet) * msg.seats.length;
  // Two winners (5+ seat rounds): the pot splits 60/40 — rank 2 gets
  // floor(pot × 0.4), rank 1 the rest, so no coin is lost to rounding.
  // My share depends on MY rank in the finish order.
  const order = Array.isArray(msg.lastRound.finishOrder) && msg.lastRound.finishOrder.length
    ? msg.lastRound.finishOrder : (msg.lastRound.winnerSeatId ? [msg.lastRound.winnerSeatId] : []);
  const myRank = order.indexOf(msg.you.seatId);
  if (myRank >= 0) {
    const share2 = Math.floor(pot * 0.4);
    const share = order.length > 1 ? (myRank === 0 ? pot - share2 : share2) : pot;
    quick.payout = share;
    coinBurst($('game-topbar'));
  } else {
    quick.payout = 0;
  }
  apiStatsMatch(myRank >= 0 || !!(winner && winner.isYou), 0, 'identity');
}

// ------------------------------------------------------------ friend-room stake rail (stake-spec-1)
// Friend rooms are multi-round and NOT quick, so the live rail above
// never sees them. A friend room with bet > 0 runs its own pot PER
// ROUND: the stake leaves on the round's first playing snapshot and
// the pot settles on roundEnd. STAKE SCOPE (owner correction,
// 2026-11-24 ~21:57): the pot pays by FINISH ORDER (1st 60% / 2nd
// 40%) only in rounds that started with 5+ seats; below 5 the first
// finisher takes the WHOLE pot and the loser gets nothing back. 2v2
// pays the winning TEAM the whole pot (100%), split equally inside
// the team (rounding remainder to the finisher); no second team is
// paid. This mirrors the server's recordStakeRound exactly — keep
// the two in step.
let stakeGame = null; // { key, bet, settled, payout }
function stakeRoomOf(msg) {
  return !!msg && !!msg.room && !msg.room.liveKind && !msg.room.quick && !msg.room.tournament && (msg.room.bet || 0) > 0;
}
function deductFriendStake(msg) {
  if (!stakeRoomOf(msg) || msg.room.status !== 'playing') return;
  if (!msg.seats.some((s) => s.isYou)) return; // spectators never stake
  const key = msg.room.code + '|' + msg.room.roundNo;
  if (stakeGame && stakeGame.key === key) return;
  stakeGame = { key, bet: msg.room.bet, settled: false, payout: 0 };
  // WALLET-SECURITY-1: no client wallet call here any more — the stake
  // is settled server-side as the NET delta of the GameRoom's
  // /internal/match-history report at round end. A client-side
  // deduction here would double-charge once the server settles.
}
function settleFriendStake(msg) {
  if (!stakeRoomOf(msg) || msg.room.status !== 'roundEnd' || !msg.lastRound) return;
  if (!stakeGame || stakeGame.key !== msg.room.code + '|' + msg.room.roundNo || stakeGame.settled) return;
  stakeGame.settled = true;
  const bet = stakeGame.bet;
  const pot = bet * msg.seats.length;
  let share = 0;
  let won = false;
  if (msg.room.mode === '2v2') {
    const winner = msg.seats.find((s) => s.id === msg.lastRound.winnerSeatId);
    const me = msg.seats.find((s) => s.isYou);
    if (winner && me && winner.team != null && me.team === winner.team) {
      won = true;
      const teamPot = pot; // STAKE SCOPE: the winning team takes 100%
      const teamSize = msg.seats.filter((s) => s.team === winner.team).length || 1;
      const base = Math.floor(teamPot / teamSize);
      share = base + (me.id === winner.id ? teamPot - base * teamSize : 0);
    }
  } else {
    const order = Array.isArray(msg.lastRound.finishOrder) && msg.lastRound.finishOrder.length
      ? msg.lastRound.finishOrder : (msg.lastRound.winnerSeatId ? [msg.lastRound.winnerSeatId] : []);
    // STAKE SCOPE: the 60/40 split exists only when the round really
    // ran two finishers (5+ seats); otherwise the winner takes all.
    const share2 = order.length > 1 ? Math.floor(pot * 0.4) : 0;
    const idx = order.indexOf(msg.you.seatId);
    if (idx === 0) { share = pot - share2; won = true; }
    else if (idx === 1 && share2 > 0) { share = share2; won = true; }
  }
  stakeGame.payout = share;
  // WALLET-SECURITY-1: the pot is settled server-side by the GameRoom's
  // /internal/match-history report (authoritative bet + finish order,
  // idempotent per match key). The share computed above is DISPLAY ONLY
  // (results screen); the client no longer credits the wallet itself.
  if (share > 0) {
    coinBurst($('game-topbar'));
  }
  // BOT-WIN FIX: the server's recordStakeRound feeds this round to the
  // board as a server-result (mode 'friends'/'2v2') whether or not a bot
  // sat in it, so the win is already counted there — with the pot share
  // in coins (server-side settlement). Reporting a bot delta here as
  // well counted the SAME win a second time in bot_wins (the board sums
  // server_wins + bot_wins). Stake rounds therefore never report a bot
  // delta; bot deltas stay the record for bot games the server never
  // feeds (classic bot games, mode 'bots' — see countMatchEnd below).
  apiStatsMatch(won, 0, 'identity');
}

// ------------------------------------------------------------ pot popup (stake-spec-1)
// Pre-match ceremony the owner asked for (NOT an in-game event
// toast): the moment a stake match starts — the first playing
// snapshot of a round with bet > 0 — every player's staked coins
// animate into one pot and the total counts up, with the payout
// rule for this table stated (60/40 split at 5+ seats, whole pot
// below 5, team pot in 2v2). Shows once per room+round,
// auto-dismisses in ~3.4s, and a tap dismisses it instantly.
let potPopKey = null;
let potPopHideTimer = null;
function maybePotPop(msg) {
  if (!msg || !msg.room || msg.room.status !== 'playing' || !(msg.room.bet > 0)) return;
  if (!msg.seats.some((s) => s.isYou)) return;
  const key = msg.room.code + '|' + msg.room.roundNo;
  if (potPopKey === key) return;
  potPopKey = key;
  showPotPop(msg);
}
function showPotPop(msg) {
  const pop = $('pot-pop');
  if (!pop) return;
  const bet = msg.room.bet || 0;
  const pot = bet * msg.seats.length;
  $('pot-pop-coins').innerHTML = msg.seats.map((s, i) => `
    <div class="pot-chip" style="--d:${(i * 0.12).toFixed(2)}s">
      <span class="pot-chip-av">${avatarHtml(s, i, 'span', 'sm')}</span>
      <span class="pot-chip-amt">🪙 ${fmtCoins(bet)}</span>
    </div>`).join('');
  $('pot-pop-total').textContent = '0';
  // STAKE SCOPE: the split line follows the round's seat count —
  // 60/40 only at 5+ seats, whole pot below 5, team pot in 2v2.
  const popSub = pop.querySelector('.pot-pop-sub');
  if (popSub) popSub.textContent = msg.room.mode === '2v2' ? 'জয়ী টিম পুরো পট পাবে'
    : msg.seats.length >= 5 ? '১ম ফিনিশার পাবে ৬০% · ২য় পাবে ৪০%' : 'জয়ী পুরো পট পাবে';
  document.body.dataset.potPop = msg.room.code + '|' + msg.room.roundNo;
  pop.classList.remove('hidden');
  if (window.FX) window.FX.playFx('coin');
  Tick.unregister('potPop');
  if (potPopHideTimer) clearTimeout(potPopHideTimer);
  const t0 = Date.now();
  const dur = 1400;
  // Tick job, not a raw 50 ms interval: the count-up paints land in
  // the shared rAF batch and freeze while hidden. setText skips the
  // ticks where the rounded total did not change (a free game writes
  // '0' once, not 28 times).
  Tick.register('potPop', 50, () => {
    const p = Math.min(1, (Date.now() - t0) / dur);
    setText($('pot-pop-total'), fmtCoins(Math.round(pot * p)));
    if (p >= 1) Tick.unregister('potPop');
  });
  potPopHideTimer = setTimeout(hidePotPop, 3400);
}
function hidePotPop() {
  const pop = $('pot-pop');
  if (pop) pop.classList.add('hidden');
  Tick.unregister('potPop');
  if (potPopHideTimer) { clearTimeout(potPopHideTimer); potPopHideTimer = null; }
}
{ const pp = $('pot-pop'); if (pp) pp.onclick = hidePotPop; }

// Record a finished match in the account stats; the response carries
// the authoritative cumulative totals. WALLET-SECURITY-1: the server
// derives the totals from the GameRoom's /internal/match-history
// report — the `coinsWon` argument here is accepted for back-compat
// and IGNORED server-side, so a tampered client cannot inflate its
// own wins/coins. The response also carries the fresh balance (the
// server-side pot settlement is reflected in it), so the wallet
// display updates without any client wallet call.
function apiStatsMatch(won, coinsWon, board) {
  return apiPost('/api/stats/match', { won: !!won, coinsWon: coinsWon || 0 }).then((res) => {
    if (res.ok && res.data) {
      if (account) {
        account.matches = res.data.matches;
        account.wins = res.data.wins;
        account.coinsWon = res.data.coinsWon;
      }
      if (typeof res.data.coins === 'number') setCoins(res.data.coins);
      profile.wins = res.data.wins;
      profile.coinsWon = res.data.coinsWon;
      saveProfile();
      if (won && board === 'identity') submitStats();
      if (won && board && board.botGameId) reportBotDelta(true, board.botGameId);
    }
  });
}

// Any non-quick match (classic bots or a friend room) ends when someone
// reaches 500 — record it once per room.
function countMatchEnd(msg) {
  if (msg.room.quick || !msg.matchWinnerSeatId) return;
  // Stake friend rooms count PER ROUND on the stake rail above — the
  // first-to-500 match end must not add a second, coin-less record.
  if (stakeRoomOf(msg)) return;
  if (countedMatchRooms.has(msg.room.code)) return;
  countedMatchRooms.add(msg.room.code);
  const won = msg.matchWinnerSeatId === msg.you.seatId;
  // A room with any bot seat is a bot game for board purposes (the
  // server's match-result path agrees: it files those under 'bots'
  // and does not feed the board or the weekly stats from them).
  const botGame = msg.seats.some(s => s.isBot);
  apiStatsMatch(won, 0, botGame ? { botGameId: msg.room.code + '|final' } : 'identity');
}

// ------------------------------------------------------------ leaderboard
// Fix 2: identity refresh only — the server owns the human-match
// counters now; this keeps the board row's name/photo/frame/color
// fresh (it also runs after a cosmetics equip so the frame updates).
async function submitStats() {
  if (!account) return;
  try {
    await fetch('/api/leaderboard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: account.playerId,
        name: myName(), avatar: myAvatar(),
        photo: account.photo ? account.photo : undefined,
        frame: account.avatarFrame && account.avatarFrame !== 'none' ? account.avatarFrame : undefined,
        nameColor: account.nameColor || undefined, title: account.title || undefined,
      }),
    });
  } catch { /* offline — the board is best-effort */ }
}
// Fix 2: a finished bot game is reported as a DELTA keyed by a stable
// game id — the board applies it at most once, so reconnects and
// duplicate snapshots can never double-count a bot win.
async function reportBotDelta(won, gameId) {
  if (!account || !gameId) return;
  try {
    await fetch('/api/leaderboard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playerId: account.playerId,
        name: myName(), avatar: myAvatar(),
        photo: account.photo ? account.photo : undefined,
        frame: account.avatarFrame && account.avatarFrame !== 'none' ? account.avatarFrame : undefined,
        nameColor: account.nameColor || undefined, title: account.title || undefined,
        botDelta: { wins: won ? 1 : 0, coins: 0 }, gameId,
      }),
    });
  } catch { /* offline — the board is best-effort */ }
}
// 6.7 recovery (v5.26.5): if the board is already open with rows loaded
// but me came back null (the open raced the session restore and the
// bounded wait in openBoard gave up), re-fetch once now that `account`
// is set and re-render — the card appears without the user reopening
// the board. No-op for guests (`account` null), when the board is
// closed, when the card is already populated, and when no fetch has
// run yet (openBoard's own wait covers that case). Scroll position is
// preserved across the re-render, like the board-more handler does.
async function refreshBoardMe() {
  if (!account || lastBoardMe || !lastBoardEntries) return;
  const modal = $('board-modal');
  if (!modal || modal.classList.contains('hidden')) return;
  try {
    const res = await fetch('/api/leaderboard', { headers: { 'X-Player-Id': String(account.playerId) } });
    if (!res.ok) return;
    const data = await res.json();
    if (!data.me) return;
    const sc = $('board-scroll');
    const st = sc ? sc.scrollTop : 0;
    lastBoardEntries = data.entries || lastBoardEntries;
    lastBoardMe = data.me;
    renderBoard(lastBoardEntries, lastBoardMe);
    if (sc) sc.scrollTop = st;
    ensureLevels(lastBoardEntries.map((e) => e.playerId));
  } catch { /* best-effort: the rows are already showing */ }
}
async function openBoard() {
  $('board-modal').classList.remove('hidden');
  const activeTab = document.querySelector('.board-tab.active');
  const btab = activeTab ? activeTab.dataset.btab : 'all';
  boardTab = btab;
  boardShown = BOARD_PAGE_SIZE;
  paintBoardChrome(btab);
  const box = $('board-rows');
  box.innerHTML = '<p class="muted">Loading…</p>';
  // 6.7 race (v5.26.5): wait for the boot auth check to settle — bounded,
  // so a hung /api/auth/me can never hang the board — before fetching,
  // so the fetch below carries X-Player-Id whenever a session exists.
  // Already settled on slow opens: this returns immediately and the
  // path is unchanged. Guests settle at once with `account` null: the
  // rows load, no card, no crash. The modal is already unhidden above,
  // so the user sees Loading… while waiting, not a dead tap.
  await Promise.race([
    accountSettled,
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
  try {
    const res = await fetch('/api/leaderboard', account ? { headers: { 'X-Player-Id': String(account.playerId) } } : undefined);
    if (!res.ok) throw new Error('board ' + res.status);
    const data = await res.json();
    renderBoard(data.entries || [], data.me || null);
    // Level frames (v5.20): cache the board for refresh, fetch levels
    // for every visible playerId in bulk.
    lastBoardEntries = data.entries || []; lastBoardMe = data.me || null;
    ensureLevels(lastBoardEntries.map(e => e.playerId));
  } catch {
    box.innerHTML = '<p class="muted">Leaderboard unavailable right now — play a Quick Match and check back!</p>';
  }
}
// ------------------------------------------------------------ leaderboard B
// (v5.26.3 big-update-1, owner pick B compact rows + D podium fixes).
// One scroll region (#board-scroll) — the modal itself never scrolls,
// the column header sits above it, and the "my rank" card is a footer
// BELOW the scroll area, so the last row is never hidden under it.
// Rows are a 5-track grid (rank / avatar / name / wins-number / exact
// coins): the name is the only shrinking column, so real names render
// in full instead of 1–3 chars + "…" (audit #1). Coins are EXACT
// totals (fmtExact), never the lossy "500M" abbreviations (audit #2).
// Client-side search (by name), sort (coins / wins) and paging (12
// rows, "আরও দেখুন" for the rest) replace the 20-row dump (audit #7).
// Podium: each player's OWN level frame (ring only — the frame PNG's
// crown + "LVL n" ribbon are masked out, exactly like the tight-rows
// rule in level-frames.css — so no ribbon can overlap anything),
// plus a separate LVL pill below the avatar with clear air (audit #3,
// owner screenshot 143946). Rank on the podium is shown by medals,
// never by rank-coloured frames. The viewer is highlighted on the
// podium too, not just in the rows (audit #12).
// Shop REMOVED (v5.26.7): no frame_gold / crown on board entries —
// the level frame (LevelFrames) is the only frame on the board now.
// Avatars: a photo is never overlaid with initials; a player with no
// photo gets their initials on the coloured circle instead of a blank
// circle (audit #11).
const BOARD_PAGE_SIZE = 12;
let boardTab = 'all';
let boardQuery = '';
let boardSort = 'coins';
let boardShown = BOARD_PAGE_SIZE;
function boardLevel(e) {
  if (!e) return null;
  return e.level != null ? e.level : levelForPlayerId(e.playerId);
}
function boardIsMine(e) {
  if (!e) return false;
  if (account && e.playerId) return e.playerId === account.playerId;
  return String(e.name || '').toLowerCase() === myName().toLowerCase();
}
// Board avatar: photo (never with initials over it) or coloured
// initials circle; level frame only (shop REMOVED v5.26.7 — no gold
// frame, no crown). Mirrors avatarHtml's branches without touching it.
function boardAvatarHtml(s, idx, tag, size, opts = {}) {
  tag = tag || 'span';
  const n = s && s.avatar != null ? s.avatar : ((idx || 0) % 4);
  let inner;
  // Low-data mode never loads the photo — the coloured initials
  // circle stands in for it (same as avatarHtml); the photo itself
  // is never painted under initials.
  if (s && s.photo && fpSettings().lowData) {
    inner = `<${tag} class="avatar av${n}${frameCls(s)}"><span class="board-initials">${esc(initials(s.name || ''))}</span></${tag}>`;
  } else if (s && s.photo) {
    inner = `<${tag} class="avatar has-photo${frameCls(s)}"><img class="avatar-img" src="${esc(s.photo)}" alt=""></${tag}>`;
  } else {
    inner = `<${tag} class="avatar av${n}${frameCls(s)}"><span class="board-initials">${esc(initials(s.name || ''))}</span></${tag}>`;
  }
  let wrapped;
  if (window.LevelFrames && s && !s.isBot) {
    const lvl = boardLevel(s);
    // F2 (lag, v5.26.7): the board rows are sm/md — use the SVG twin
    // exactly as the seat path does. The 1024px PNG decoded ~4 MB
    // per row on every board render; the SVG rasterises at display
    // size (~6 KB). Same artwork, same tiers (incl. lvl15).
    wrapped = lvl != null ? LevelFrames.wrapAvatar(inner, lvl, size || 'md', { svg: true }) : inner;
  } else {
    wrapped = inner;
  }
  return `<span class="board-av">${wrapped}</span>`;
}
// One board row, shared by all three tabs (Fix 5). Tappable: rows with
// a playerId open that player's profile (Fix 1); legacy rows without
// one resolve by name and are tappable only when a match is found.
function boardRowHtml(e, rankLabel, opts = {}) {
  const mine = boardIsMine(e);
  const tap = e.playerId ? ` data-player-id="${e.playerId}"` : ` data-player-name="${esc(e.name)}"`;
  const badge = badgeTier(e.wins);
  const badgeHtml = badge ? ` <span class="board-badge-emoji" title="${badge.label} player · ${e.wins} wins">${badge.emoji}</span>` : '';
  // শেরু ভাই mini (all-tab only, opts.sheru): pet + treasure beside the
  // name, replacing the badge emoji. Default off — weekly/ELO/Division
  // rows share this helper and their e.wins is not lifetime wins.
  // Wealth tiers from acctWins (canonical accounts.wins) when stamped;
  // ?? not || so a true 0 stays 0.
  let sheruHtml = '';
  try {
    if (opts.sheru && window.Sheru) {
      sheruHtml = ' ' + window.Sheru.petHtml(e.playerId, e.acctWins ?? e.wins, 'leaderboard');
    }
  } catch { sheruHtml = ''; /* badge emoji fallback below */ }
  const youHtml = mine ? ' <span class="you-pill">আপনি</span>' : '';
  const right = opts.right
    ? `<span class="board-right">${opts.right}</span>`
    : `<span class="board-wins">${e.wins}</span><span class="board-coins">${fmtExact(e.coinsWon)}</span>`;
  return `
    <div class="board-row ${mine ? 'mine' : ''}"${tap}>
      <span class="board-rank">${rankLabel}</span>
      ${boardAvatarHtml({ ...e, avatarFrame: e.avatarFrame || e.frame || (mine && account ? account.avatarFrame : null) }, 0, 'span', 'sm')}
      <span class="board-name" title="${esc(e.name)}"><span class="board-name-text">${nameHtml({ name: e.name, nameColor: e.nameColor || (mine && account ? account.nameColor : null) })}</span>${sheruHtml || badgeHtml}${youHtml}</span>
      ${right}
    </div>`;
}
function wireBoardTaps(box) {
  if (!box) return;
  box.querySelectorAll('[data-player-id]').forEach(el => { el.onclick = () => openPlayerProfile(Number(el.dataset.playerId)); });
  box.querySelectorAll('[data-player-name]').forEach(el => { el.onclick = () => openPlayerByName(el.dataset.playerName); });
}
function boardPodiumHtml(entries) {
  const medals = ['🥇', '🥈', '🥉'];
  // Podium: silver left, gold raised in the middle, bronze right.
  const order = [entries[1], entries[0], entries[2]];
  return `<div class="podium">${order.map((e) => {
    const rank = entries.indexOf(e) + 1;
    const mine = boardIsMine(e);
    const tap = e.playerId ? ` data-player-id="${e.playerId}"` : ` data-player-name="${esc(e.name)}"`;
    const lvl = boardLevel(e);
    // শেরু ভাই mini inline in the wins line (podium = all-tab only).
    let sheruMini = '';
    try {
      if (window.Sheru) sheruMini = window.Sheru.petHtml(e.playerId, e.acctWins ?? e.wins, 'leaderboard') + ' ';
    } catch { sheruMini = ''; }
    return `<div class="podium-item rank-${rank}${mine ? ' mine' : ''}"${tap}>
        <span class="podium-medal">${medals[rank - 1]}</span>
        ${boardAvatarHtml({ ...e, avatarFrame: e.avatarFrame || e.frame || null }, 0, 'span', 'md', { crown: true })}
        ${lvl != null ? `<span class="podium-lvl">LVL ${lvl}</span>` : ''}
        <b class="podium-name">${esc(e.name)}${mine ? ' <span class="you-pill">আপনি</span>' : ''}</b>
        <span class="podium-wins">${sheruMini}${e.wins} জয়</span>
        <span class="podium-coins">${fmtExact(e.coinsWon)}</span>
      </div>`;
  }).join('')}</div>`;
}
// Column-header labels + sort availability follow the active tab, so
// all three tabs share one consistent chrome (audit #9).
function paintBoardColhead(tab) {
  const head = $('board-colhead');
  if (!head) return;
  const wins = head.querySelector('.board-colhead-wins');
  const coins = head.querySelector('.board-colhead-coins');
  if (tab === 'elo') {
    if (wins) wins.textContent = 'টিয়ার';
    if (coins) coins.textContent = 'ELO';
  } else {
    if (wins) wins.textContent = 'জয়';
    if (coins) coins.textContent = 'কয়েন';
  }
}
function paintBoardChrome(tab) {
  $('board-podium').classList.toggle('hidden', tab !== 'all');
  const hasMe = !!($('board-myrow') && $('board-myrow').dataset.has);
  $('board-myrow').classList.toggle('hidden', tab !== 'all' || !hasMe);
  const lbl = $('board-myrow-label');
  if (lbl) lbl.classList.toggle('hidden', tab !== 'all' || !hasMe);
  paintBoardColhead(tab);
  const sort = $('board-sort');
  if (sort) sort.disabled = tab !== 'all';
}
// Search filter for the tab lists that render their own rows
// (weekly / ELO): hide non-matching rows in place; the All tab
// re-renders from cache instead (renderBoard).
function applyBoardListFilter() {
  const q = boardQuery.trim().toLowerCase();
  ['board-weekly', 'board-elo'].forEach((id) => {
    const box = $(id);
    if (!box) return;
    let visible = 0;
    box.querySelectorAll('.board-row').forEach((row) => {
      const nameEl = row.querySelector('.board-name-text');
      const hit = !q || (nameEl ? nameEl.textContent : row.textContent).toLowerCase().includes(q);
      row.style.display = hit ? '' : 'none';
      if (hit) visible++;
    });
    let note = box.querySelector('.board-nomatch');
    if (!q || visible > 0) {
      if (note) note.remove();
    } else if (!note) {
      note = document.createElement('p');
      note.className = 'muted board-nomatch';
      note.textContent = 'কাউকে পাওয়া যায়নি — অন্য নাম লিখুন।';
      box.appendChild(note);
    }
  });
}
function renderBoard(entries, me) {
  // Shop REMOVED (v5.26.7): no per-seat shop registry any more.
  const pod = $('board-podium');
  const box = $('board-rows');
  const my = $('board-myrow');
  const myLabel = $('board-myrow-label');
  const medals = ['🥇', '🥈', '🥉'];
  if (!entries.length) {
    pod.innerHTML = '';
    box.innerHTML = '<p class="muted">No scores yet — win a match and be the first!</p>';
    my.classList.add('hidden'); my.innerHTML = ''; delete my.dataset.has;
    if (myLabel) myLabel.classList.add('hidden');
    paintBoardColhead(boardTab);
    return;
  }
  // All-tab view: search filter, then sort (coins = server order),
  // then paging. The podium always shows the top 3 of the CURRENT
  // view; while searching the podium hides and rows carry their true
  // all-time rank.
  const q = boardQuery.trim().toLowerCase();
  const searching = q.length > 0;
  let view = entries.slice();
  if (searching) view = view.filter((e) => String(e.name || '').toLowerCase().includes(q));
  if (boardSort === 'wins') view.sort((a, b) => (b.wins - a.wins) || ((b.coinsWon || 0) - (a.coinsWon || 0)));
  else view.sort((a, b) => ((b.coinsWon || 0) - (a.coinsWon || 0)));
  const hasPodium = !searching && view.length >= 3;
  pod.innerHTML = hasPodium ? boardPodiumHtml(view.slice(0, 3)) : '';
  const rest = hasPodium ? view.slice(3) : view;
  if (!view.length) {
    box.innerHTML = '<p class="muted">কাউকে পাওয়া যায়নি — অন্য নাম লিখুন।</p>';
  } else {
    const shown = searching ? rest : rest.slice(0, boardShown);
    box.innerHTML = shown.map((e, i) => {
      const rankLabel = searching ? (entries.indexOf(e) + 1)
        : (hasPodium ? i + 4 : (medals[i] || i + 1));
      return boardRowHtml(e, rankLabel, { sheru: true }); // শেরু ভাই mini: all-tab only
    }).join('')
      + (!searching && rest.length > boardShown
        ? `<button class="board-more" id="board-more" type="button">আরও দেখুন · আরও ${rest.length - boardShown} জন</button>` : '');
    const more = $('board-more');
    if (more) {
      more.onclick = () => {
        const sc = $('board-scroll');
        const st = sc ? sc.scrollTop : 0;
        boardShown += BOARD_PAGE_SIZE;
        renderBoard(lastBoardEntries, lastBoardMe);
        if (sc) sc.scrollTop = st;
      };
    }
  }
  wireBoardTaps(pod);
  wireBoardTaps(box);
  // "My rank" footer — a flex footer BELOW the scroll area (never an
  // overlay inside it), shown whenever the viewer is on the board.
  if (me && account) {
    my.dataset.has = '1';
    my.classList.remove('hidden');
    if (myLabel) myLabel.classList.remove('hidden');
    // শেরু ভাই mini in the my-row footer (all-tab only, like the rows).
    let mySheru = '';
    try {
      if (window.Sheru) mySheru = ' ' + window.Sheru.petHtml(account.playerId, me.acctWins ?? account.wins, 'leaderboard');
    } catch { mySheru = ''; }
    my.innerHTML = `<span class="board-rank">${me.rank}</span>${boardAvatarHtml({ playerId: account.playerId, level: account.level || 1, photo: account.photo, avatar: myAvatar(), avatarFrame: account.avatarFrame, name: myName(), nameColor: account.nameColor }, 0, 'span', 'sm', { crown: true })}<span class="board-name" title="${esc(myName())}"><span class="board-name-text">আপনি · ${nameHtml({ name: myName(), nameColor: account.nameColor })}</span>${mySheru}<span class="you-pill">আপনি</span></span><span class="board-wins">${me.wins}</span><span class="board-coins">${fmtExact(me.coinsWon)}</span>`;
    paintBoardChrome(boardTab);
  } else {
    my.classList.add('hidden'); my.innerHTML = ''; delete my.dataset.has;
    if (myLabel) myLabel.classList.add('hidden');
  }
  // FX: the board rows inject coin images — swap them for the CSS-spun coin.
  if (window.FX) window.FX.paintFxIcons($('board-modal'));
}
$('btn-board').onclick = openBoard;
$('btn-board-close').onclick = () => $('board-modal').classList.add('hidden');
$('btn-board-x').onclick = () => $('board-modal').classList.add('hidden');
$('board-search').addEventListener('input', (ev) => {
  boardQuery = ev.target.value || '';
  boardShown = BOARD_PAGE_SIZE;
  if (lastBoardEntries) renderBoard(lastBoardEntries, lastBoardMe);
  applyBoardListFilter();
});
$('board-sort').addEventListener('change', (ev) => {
  boardSort = ev.target.value === 'wins' ? 'wins' : 'coins';
  boardShown = BOARD_PAGE_SIZE;
  if (lastBoardEntries) renderBoard(lastBoardEntries, lastBoardMe);
});

// ------------------------------------------------------------ entry-gate (ex-shop, v5.26.7)
// Shop REMOVED (v5.26.7, owner 2026-11-27): the coin shop, its modal,
// its item-18 popup and its shop deep link are gone. What stays
// is the entry-gate machinery below — the announce + tour popups use
// the same gate (deferUntilEntryClear), so it is kept, minus the shop
// slot. No /api/shop fetch happens anywhere in the client any more.
// v5.26.4 FIX-3 (7.1) — login-popup race: the entry popups used to
// fire the instant their GET returned (~381 ms after the login click),
// while the "Welcome, ...! 🎉" toast (3.4 s) was still up and #splash
// still covered the header — so #btn-board-icon was never hittable
// during the toast's life. Every entry popup now waits until the entry
// overlays are ACTUALLY clear: no toast in #toasts, #splash dismissed
// (.splash-done), AND past the post-login floor (set in afterAuth).
// State-gated, not a blind timer: on a later home entry (no toast,
// splash long gone) the gate passes on the first check and the popup
// fires exactly as before.
let entryGateFloorUntil = 0; // ms epoch; entry popups wait until after this
// v5.26.5 FIX-7.1b: whether a floor has EVER been armed on this page
// load. afterAuth arms it (together with the floor) BEFORE
// showView('home'). deferUntilEntryClear refuses an immediate fire
// while this is false: the pre-arm window is exactly when the gated
// state does not exist yet (no toast, floor 0, splash already
// dismissed), so an immediate fire there is always premature.
// Unarmed callers (session restore, later home entries) fall through
// to the 250 ms poll, which re-evaluates — the first tick fires at
// +250 ms when clear, so no popup is lost or visibly delayed by the
// refusal.
let entryGateArmed = false;
const entryGateSlots = { announce: null, tour: null };
function entryOverlaysClear() {
  if (Date.now() < entryGateFloorUntil) return false;
  const splash = $('splash');
  if (splash && !splash.classList.contains('splash-done')) return false;
  if (document.querySelector('#toasts .toast')) return false;
  return true;
}
// Run fn once the entry overlays are clear. `slot` ('announce' |
// 'tour') de-dupes: repeated home entries / onAppEntry
// calls while one wait is already pending do not queue a second
// popup. If the overlays never clear, fn still runs after 10 s so a
// popup is never lost — toasts self-remove after 3.4 s, so the
// deadline is belt-and-braces only. If the player has already left
// home for a match by fire time, the attempt is dropped (no retry
// this entry) so a delayed popup can never ambush a live game; the
// next home entry schedules it again.
// v5.26.5 FIX-7.1b: the immediate fire ALSO requires the gate to
// have been armed (entryGateArmed, set by afterAuth with the floor).
// Without it, a schedule that lands before the floor exists —
// showView('home') inside afterAuth, before toast() and before the
// floor assignment — would see floor 0, no .toast and an already
// dismissed splash and fire at once. The poll loop below is
// self-healing (it re-evaluates every 250 ms), so only this
// synchronous branch can fire on state that does not exist yet.
function deferUntilEntryClear(fn, slot) {
  if (entryGateSlots[slot]) return;
  if (entryGateArmed && entryOverlaysClear()) { fn(); return; }
  const started = Date.now();
  const tick = () => {
    if (entryOverlaysClear() || Date.now() - started > 10000) {
      entryGateSlots[slot] = null;
      const view = (document.body && document.body.dataset.view) || '';
      if (view === 'home') fn();
      return;
    }
    entryGateSlots[slot] = setTimeout(tick, 250);
  };
  entryGateSlots[slot] = setTimeout(tick, 250);
}

// ------------------------------------------------------------ entry overlays: exactly one, ever (v5.26.9 fix #5)
// Agents 10/24/33 measured the same thing on live v5.26.6: on every
// login the entry overlays opened STACKED — shop popup + announcement
// + tour together, home at 8 fps / lobby at 3.6 fps until dismissed —
// and the stack leaked across views (the popup was still covering the
// lobby). The shop popup is gone (v5.26.7, shop removed), but the two
// remaining entry overlays — the admin announcement (#announce-pop)
// and the once-per-build feature tour (#tour-modal) — still fire
// through independent deferUntilEntryClear timers and can land
// together. This manager queues them: exactly ONE entry overlay is
// ever in the DOM at a time. The others are DETACHED from the
// document — not merely .hidden (a hidden overlay still matches
// selectors and its images/animations still cost raster) — held with
// their original insertion point and re-attached only when their turn
// comes. Leaving home suspends the active one (it re-shows on the
// next home entry, front of the queue) so no entry overlay can ever
// cover the lobby, a mode screen, or a game.
// $() is getElementById, which cannot see a detached node — so every
// entry-overlay access below goes through the stored refs, never $().
const ENTRY_OVERLAY_IDS = ['announce-pop', 'tour-modal'];
const entryOverlaySlot = new Map(); // id -> { el, parent, next } (detached home)
let entryOverlayActive = null;      // id currently shown, or null
let entryOverlayQueue = [];         // ids waiting for their turn, in order
function entryOverlayEl(id) { const s = entryOverlaySlot.get(id); return s ? s.el : null; }
function entryOverlayAttach(id) {
  const s = entryOverlaySlot.get(id);
  if (!s || !s.el) return false;
  if (s.el.parentNode) return true; // already in the DOM
  try {
    if (s.parent) s.parent.insertBefore(s.el, s.next);
    else document.body.appendChild(s.el);
  } catch { return false; }
  return true;
}
function entryOverlayDetach(id) {
  const s = entryOverlaySlot.get(id);
  if (!s || !s.el) return;
  try { s.el.classList.add('hidden'); } catch { /* ignore */ }
  if (s.el.parentNode) { try { s.el.parentNode.removeChild(s.el); } catch { /* ignore */ } }
}
// Show id now if nothing else is up; otherwise queue it behind the
// active overlay and report false (the caller must not start any
// countdown/animation — that starts only when it actually shows).
function entryOverlayTake(id) {
  if (entryOverlayActive === id) return true;
  if (entryOverlayActive) {
    if (!entryOverlayQueue.includes(id)) entryOverlayQueue.push(id);
    return false;
  }
  return entryOverlayShowNow(id);
}
function entryOverlayShowNow(id) {
  const el = entryOverlayEl(id);
  if (!el || !entryOverlayAttach(id)) return false;
  el.classList.remove('hidden');
  entryOverlayActive = id;
  if (id === 'announce-pop') announceTickStart();
  return true;
}
// Dismiss id wherever it is: if queued (never shown) just drop it
// from the queue; if active, hide + detach it and advance the queue.
function entryOverlayDismiss(id) {
  const qi = entryOverlayQueue.indexOf(id);
  if (qi >= 0) entryOverlayQueue.splice(qi, 1);
  if (entryOverlayActive !== id) return;
  if (id === 'announce-pop') announceTickStop();
  entryOverlayActive = null;
  entryOverlayDetach(id);
  entryOverlayAdvance();
}
function entryOverlayAdvance() {
  if (entryOverlayActive) return;
  // Entry overlays belong to home only — never surface one while the
  // player is in the lobby, a mode screen, or a game.
  if ((document.body && document.body.dataset.view) !== 'home') return;
  const next = entryOverlayQueue.shift();
  if (next) entryOverlayShowNow(next);
}
// Leaving home: no entry overlay may follow the player into another
// view. The active one is detached and kept at the FRONT of the
// queue, so it re-shows on the next home entry (its 30 s announce
// countdown restarts fresh then — a suspended announce is a new show).
function entryOverlaySuspendAll() {
  if (!entryOverlayActive) return;
  const id = entryOverlayActive;
  if (id === 'announce-pop') announceTickStop(); // deadline resets inside; the countdown restarts fresh on re-show
  entryOverlayActive = null;
  entryOverlayDetach(id);
  entryOverlayQueue = [id, ...entryOverlayQueue.filter(q => q !== id)];
}
function entryOverlayFlush() {
  if (entryOverlayActive) return;
  entryOverlayAdvance();
}
// Detach both entry overlays at boot: until one is shown, neither is
// in the DOM at all. The history layer's MutationObserver (installed
// earlier, observing the nodes themselves) survives the detach, and
// the ✕ button is wired here — $() cannot reach it once detached.
for (const id of ENTRY_OVERLAY_IDS) {
  const el = $(id);
  if (!el) continue;
  entryOverlaySlot.set(id, { el, parent: el.parentNode, next: el.nextSibling });
  entryOverlayDetach(id);
}
{
  const ax = entryOverlayEl('announce-pop')
    ? entryOverlayEl('announce-pop').querySelector('#announce-pop-x') : null;
  if (ax) ax.onclick = hideAnnouncement;
}

// ------------------------------------------------------------ player profiles (Fix 1)
// Tapping any player anywhere opens their public card: cover, framed
// avatar, name in its color, title/district/ELO chips, stat grid, and
// — for someone else — the social actions (friend / challenge / DM /
// call / report / block), reusing the existing Build 3 flows.
async function openPlayerByName(name) {
  try {
    const res = await fetch('/api/players/lookup?name=' + encodeURIComponent(name));
    if (!res.ok) return; // legacy row with no account match: not tappable
    const data = await res.json();
    if (data && data.playerId) openPlayerProfile(data.playerId);
  } catch { /* offline — nothing to open */ }
}

// The currently-open player card (if any) — refreshLevelFrames
// repaints its photo frame from the level cache when it is visible,
// so a viewed player who levelled in your match shows the new frame
// without reopening the card. No fetch, no flicker; cleared never
// (the visibility check guards the repaint).
let lastPlayerCardId = null;
async function openPlayerProfile(playerId) {
  playerId = Number(playerId);
  if (!playerId) return;
  lastPlayerCardId = playerId;
  const modal = $('player-modal');
  modal.classList.remove('hidden');
  $('player-name').textContent = 'Loading…';
  $('player-chips').innerHTML = '';
  $('player-bio').textContent = '';
  // শেরু ভাই: never flash the previous player's pet while loading.
  const loadSheru = $('player-sheru');
  if (loadSheru) { loadSheru.innerHTML = ''; loadSheru.className = 'sheru-hero'; }
  $('player-stats').innerHTML = '';
  $('player-clan').textContent = '';
  $('player-actions').innerHTML = '';
  const res = await apiGet('/api/players/' + playerId);
  if (!res.ok || !res.data) { $('player-name').textContent = 'প্লেয়ার পাওয়া যায়নি'; return; }
  const p = res.data;
  $('player-cover').className = 'profile-cover cover-' + (p.cover || 0);
  // v5.20 drive-by fix: this passed the player object as the CSS
  // class, so the card always showed avatar 0 (red) — pass the class
  // and the player properly, then frame it with the player's level.
  paintAvatarEl($('player-photo'), 'profile-photo av', p, 0);
  paintLevelFrame($('player-photo'), p, 'lg');
  // Feature-picks: profile privacy — a private card shows only the
  // identity basics (the server withholds the rest).
  if (p.private) {
    $('player-name').innerHTML = nameHtml(p);
    $('player-chips').innerHTML = `<span class="title-tag">ID ${p.playerId}</span><span class="title-tag">🔒 প্রাইভেট প্রোফাইল</span>`;
    $('player-stats').innerHTML = '<p class="muted">এই খেলোয়াড় প্রোফাইল প্রাইভেট রেখেছেন।</p>';
    // শেরু ভাই: pet is public, ধনভান্ডার is not. null id + null wins so no
    // cached wealth tier can leak into the markup; CSS hides the treasure.
    try {
      const privSheru = $('player-sheru');
      if (privSheru) {
        privSheru.className = 'sheru-hero sheru-private';
        privSheru.innerHTML = window.Sheru
          ? window.Sheru.petHtml(null, null, 'profile') +
            '<div class="sheru-hero-text"><b>শেরু ভাই</b>' +
            '<span class="muted">🔒 ধনভান্ডার প্রাইভেট</span></div>'
          : '';
      }
    } catch { /* শেরু ভাই must never break the player card */ }
    const actsP = $('player-actions');
    if (account && p.playerId !== account.playerId) {
      actsP.innerHTML = `<button class="btn small" data-pfollow="${p.following ? '0' : '1'}">${p.following ? '✓ ফলো করছেন' : '🌟 ফলো করুন'}</button>`;
      const fb = actsP.querySelector('[data-pfollow]');
      if (fb) fb.onclick = async () => {
        const r = await apiPost(p.following ? '/api/unfollow' : '/api/follow', { playerId: p.playerId });
        if (r.ok) openPlayerProfile(p.playerId);
      };
    }
    return;
  }
  $('player-name').innerHTML = nameHtml(p) + (p.isVip ? ' <span class="title-tag vip-tag">👑 VIP</span>' : '') + (p.verified ? ' <span class="title-tag">✔️ যাচাইকৃত</span>' : '');
  $('player-chips').innerHTML =
    titleTagHtml(p) +
    (p.district ? `<span class="title-tag">📍 ${esc(p.district)}</span>` : '') +
    `<span class="elo-chip tier-${p.tier}">${esc(p.tierLabel || p.tier)} · ${p.elo} ELO</span>` +
    (p.peakElo ? `<span class="title-tag">👑 সর্বোচ্চ ${p.peakElo}</span>` : '') +
    (p.achievementScore != null ? `<span class="title-tag">⭐ স্কোর ${p.achievementScore}</span>` : '') +
    `<span class="title-tag">ID ${p.playerId}</span>`;
  $('player-bio').textContent = p.bio || '';
  $('player-stats').innerHTML = `
    <div><b>${p.matches}</b><span>Matches</span></div>
    <div><b>${p.wins}</b><span>Wins</span></div>
    <div><b>${p.winRate}%</b><span>Win rate</span></div>
    <div><b>${fmtCoins(p.coinsWon)}</b><span>Coins won</span></div>
    <div><b>${p.winStreak} 🔥</b><span>Win streak</span></div>
    <div><b>${p.achievements}/${p.achievementsTotal}</b><span>Achievements 🏆</span></div>`;
  $('player-clan').textContent = p.clan ? `🏰 ${p.clan.name} [${p.clan.tag}]` : '';
  // শেরু ভাই hero (same component as own profile). p.wins absent on a
  // withheld-stats response -> private treatment, never tier-0.
  try {
    const playerSheru = $('player-sheru');
    if (playerSheru && window.Sheru && p.wins != null) {
      playerSheru.className = 'sheru-hero';
      playerSheru.innerHTML =
        window.Sheru.petHtml(p.playerId, p.wins, 'profile') +
        '<div class="sheru-hero-text"><b>শেরু ভাই</b>' +
        '<span class="muted">🏆 ' + p.wins + ' জয়</span></div>';
    } else if (playerSheru && window.Sheru) {
      playerSheru.className = 'sheru-hero sheru-private';
      playerSheru.innerHTML =
        window.Sheru.petHtml(null, null, 'profile') +
        '<div class="sheru-hero-text"><b>শেরু ভাই</b>' +
        '<span class="muted">🔒 ধনভান্ডার প্রাইভেট</span></div>';
    } else if (playerSheru) {
      playerSheru.innerHTML = '';
    }
  } catch { /* শেরু ভাই must never break the player card */ }
  const acts = $('player-actions');
  if ((account && p.playerId === account.playerId) || p.relation === 'self') {
    acts.innerHTML = '<p class="muted">এটা আপনি নিজে 🙂</p>';
    return;
  }
  const rel = p.relation
    || ((friendsData.friends || []).some(f => f.playerId === p.playerId) ? 'friends'
      : (friendsData.sent || []).some(f => f.playerId === p.playerId) ? 'out'
      : (friendsData.requests || []).some(f => f.playerId === p.playerId) ? 'in' : 'none');
  let friendBtn = '';
  if (p.blockedByMe) friendBtn = '<button class="btn small" data-pa="unblock">🚫 Unblock</button>';
  else if (rel === 'friends') friendBtn = '<span class="title-tag">✓ বন্ধু</span>';
  else if (rel === 'out') friendBtn = '<button class="btn small" disabled>Request sent ✓</button>';
  else if (rel === 'in') friendBtn = '<button class="btn small primary" data-pa="accept">✓ Accept request</button>';
  else friendBtn = '<button class="btn small primary" data-pa="add">➕ Add Friend</button>';
  acts.innerHTML = friendBtn + `
    <button class="btn small" data-pa="follow">${p.following ? '✓ ফলো করছেন' : '🌟 ফলো'}</button>
    ${rel === 'friends' ? '<button class="btn small primary" data-pa="match-invite">🎮 ম্যাচ ইনভাইট</button>' : ''}
    <button class="btn small" data-pa="challenge">⚔️ Challenge</button>
    <button class="btn small" data-pa="dm">✉️ Message</button>
    <button class="btn small" data-pa="call">📞 Call</button>
    <button class="btn small" data-pa="report">🚩 Report</button>
    ${p.blockedByMe ? '' : '<button class="btn small" data-pa="block">🚫 Block</button>'}`;
  acts.querySelectorAll('[data-pa]').forEach(b => { b.onclick = () => playerAction(b.dataset.pa, p); });
}

async function playerAction(act, p) {
  if (act === 'follow') {
    const r = await apiPost(p.following ? '/api/unfollow' : '/api/follow', { playerId: p.playerId });
    if (r.ok) { toast(p.following ? 'ফলো সরানো হয়েছে' : '🌟 ফলো করেছেন — বড় জয়ের খবর পাবেন!'); openPlayerProfile(p.playerId); }
    else toast((r.data && r.data.error) || 'Failed');
  } else if (act === 'add') {
    const r = await apiPost('/api/friends/request', { playerId: p.playerId });
    toast(r.ok ? (r.data && r.data.state === 'friends' ? 'You are now friends! 🎉' : 'Friend request sent ✓') : ((r.data && r.data.error) || 'Could not send request'));
    if (r.ok) { loadFriends(); openPlayerProfile(p.playerId); }
  } else if (act === 'accept') {
    await apiPost('/api/friends/accept', { playerId: p.playerId });
    toast('Friend added 🎉'); loadFriends(); openPlayerProfile(p.playerId);
  } else if (act === 'challenge') {
    $('player-modal').classList.add('hidden');
    startSocialRoom('h2h', p.playerId, p.name);
  } else if (act === 'match-invite') {
    $('player-modal').classList.add('hidden');
    sendMatchInvite(p.playerId, p.name);
  } else if (act === 'dm') {
    $('player-modal').classList.add('hidden');
    openDmThread(p.playerId, p.name);
  } else if (act === 'call') {
    $('player-modal').classList.add('hidden');
    startSocialRoom('call', p.playerId, p.name);
  } else if (act === 'report') {
    openReport(p.playerId, p.name);
  } else if (act === 'block') {
    const r = await apiPost('/api/blocks', { playerId: p.playerId });
    if (r.ok) { toast('🚫 ' + p.name + ' ব্লক করা হয়েছে'); $('player-modal').classList.add('hidden'); loadFriends(); }
    else toast((r.data && r.data.error) || 'Block failed');
  } else if (act === 'unblock') {
    const r = await apiPost('/api/blocks/remove', { playerId: p.playerId });
    if (r.ok) { toast('Unblocked'); openPlayerProfile(p.playerId); }
    else toast((r.data && r.data.error) || 'Unblock failed');
  }
}
$('btn-player-close').onclick = () => $('player-modal').classList.add('hidden');

paintWallet();

// ------------------------------------------------------------ auth gate & profile screen
// Playing requires an account: on load, a stored session token is checked
// with GET /api/auth/me; without one (or on a 401) the auth screen is the
// first thing shown and no socket is opened.
function showAuth() {
  for (const v of ALL_VIEWS) { const el = $('view-' + v); if (el) el.classList.toggle('hidden', v !== 'auth'); }
  document.body.dataset.view = 'auth';
}
function setAuthTab(which) {
  $('tab-login').classList.toggle('active', which === 'login');
  $('tab-signup').classList.toggle('active', which === 'signup');
  $('auth-panel-login').classList.toggle('hidden', which !== 'login');
  $('auth-panel-signup').classList.toggle('hidden', which !== 'signup');
  $('auth-error').textContent = '';
}
$('tab-login').onclick = () => setAuthTab('login');
$('tab-signup').onclick = () => setAuthTab('signup');

function authFail(res, fallback) {
  $('auth-error').textContent = (res.data && res.data.error) || fallback;
}
async function doLogin() {
  const res = await apiPost('/api/auth/login', {
    phone: $('auth-login-phone').value.trim(),
    password: $('auth-login-pass').value,
    deviceId: fpDeviceId(),
  });
  if (res.ok && res.data && res.data.token) return afterAuth(res.data);
  authFail(res, 'Login failed — check your number and password.');
}
async function doSignup() {
  if ($('auth-pass').value !== $('auth-pass2').value) {
    $('auth-error').textContent = 'Passwords do not match';
    return;
  }
  const refField = $('auth-ref');
  const ref = (refField && refField.value.trim()) || localStorage.getItem('uno-adda-ref') || '';
  const res = await apiPost('/api/auth/signup', {
    name: $('auth-name').value.trim(),
    phone: $('auth-phone').value.trim(),
    password: $('auth-pass').value,
    deviceId: fpDeviceId(),
    ...(ref ? { ref } : {}),
  });
  if (res.ok && res.data && res.data.token) return afterAuth(res.data);
  authFail(res, 'Could not create the account — please check the details.');
}
// Build 5 account recovery (game side): the public form posts to the
// EXISTING /api/recovery/request — the admin app's queue + approval
// flow does the rest. The endpoint always answers ok (it never
// reveals whether the number has an account).
if ($('btn-recovery-open')) $('btn-recovery-open').onclick = () => {
  $('recovery-form').classList.toggle('hidden');
};
if ($('btn-recovery-send')) $('btn-recovery-send').onclick = async () => {
  const phone = ($('recovery-phone').value || '').trim();
  if (!/^01\d{9}$/.test(phone)) { toast('সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন'); return; }
  const res = await apiPost('/api/recovery/request', { phone, note: ($('recovery-note').value || '').trim() });
  if (res.ok) {
    $('recovery-form').classList.add('hidden');
    $('recovery-done').classList.remove('hidden');
    $('btn-recovery-open').classList.add('hidden');
  } else {
    toast('অনুরোধ পাঠানো যায়নি — আবার চেষ্টা করুন');
  }
};
$('btn-login').onclick = doLogin;
$('btn-signup').onclick = doSignup;
$('auth-login-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
$('auth-pass2').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSignup(); });

function afterAuth(data) {
  sessionToken = data.token;
  localStorage.setItem('uno-adda-session', sessionToken);
  account = data.profile;
  syncFromAccount();
  $('view-auth').classList.add('hidden');
  // v5.26.5 FIX-7.1b (7.1 shop-path bypass): the entry gate MUST be
  // armed — and the welcome toast MUST exist — BEFORE showView('home')
  // schedules the shop popup. v5.26.4 armed the floor AFTER showView,
  // so at schedule time the floor was still 0, no .toast existed yet,
  // and #splash was already dismissed (1,250 ms after load, before a
  // normal login click) — entryOverlaysClear() returned true and the
  // /api/shop fetch fired ungated, putting the popup up mid-toast
  // (live: shop popup 2,714 / 2,797 ms, toast until 4,106 / 4,909 ms).
  // Arming first makes the deferred tick observe BOTH the floor and
  // the toast; the armed-flag refusal in deferUntilEntryClear is the
  // backstop for any future caller that schedules before arming.
  // Floor value unchanged: toast() removes itself after 3,400 ms, so
  // creation + 4,000 ms is ~600 ms past its removal.
  entryGateArmed = true;
  entryGateFloorUntil = Date.now() + 4000;
  toast('Welcome, ' + account.name + '! 🎉');
  showView('home');
  startSocket();
  onAppEntry();
  handlePendingInvite();
}

// Pull the account's coins + cumulative stats into the local paint caches.
function syncFromAccount() {
  if (!account) return;
  wallet.balance = account.coins;
  profile.wins = account.wins;
  profile.coinsWon = account.coinsWon;
  if (profile.avatar == null && Number.isInteger(account.avatar)) profile.avatar = account.avatar;
  saveWallet();
  saveProfile();
  paintWallet();
  paintProfileChip();
  // Feature-picks: cache the account snapshot so the offline stats
  // view (account pick) can paint something when the network is down.
  try { localStorage.setItem('uno-adda-account-cache', JSON.stringify(account)); } catch { /* quota */ }
}

// The saved room code must be known BEFORE the socket opens, so the
// Worker routes us to the right Durable Object. With a saved room the
// boot goes through the bounded resume flow (overlay + 3 attempts);
// without one it is the plain connect, as before.
function startSocket() {
  const saved = readSavedRoom();
  if (saved) {
    routeCode = saved.code;
    startResumeFlow();
    return;
  }
  connect(tryRestore);
}

// Local-only logout cleanup (also used when the server says the session
// is gone). The error toast that triggered it carries the explanation.
function forceLogout() {
  teardownLiveSearch(true);
  if (snap) leaveRoom();
  sessionToken = null;
  account = null;
  localStorage.removeItem('uno-adda-session');
  localStorage.removeItem('uno-adda-room');
  $('profile-modal').classList.add('hidden');
  showAuth();
}
async function doLogout() {
  try { await apiPost('/api/auth/logout'); } catch { /* local cleanup happens anyway */ }
  forceLogout();
  toast('Logged out — see you soon!');
}
$('btn-logout').onclick = doLogout;

// ------------------------------------------------------------ profile screen
function openProfile() {
  if (!account) return;
  profileShowMenu();
  paintProfile();
  loadHistory();
  loadAchievements();
  loadStreak();
  loadCustomize();
  loadCosmetics();
  loadReplays();
  paintSoundSettings();
  loadBlocks();
  // Feature-picks panels.
  if (typeof fpLoadProfileExtras === 'function') fpLoadProfileExtras();
  $('profile-modal').classList.remove('hidden');
}

// Match history (Phase 1): my last 20 finished games from the account.
const HISTORY_MODE_ICONS = { quick: '⚡', wild: '🌈', bots: '🤖', friends: '👥', '2v2': '👥', ranked: '🎯', hardcore: '💀', tournament: '🏆', division: '🏆' };
function relTime(ts) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
}
async function loadHistory() {
  const box = $('profile-history');
  if (!box) return;
  const res = await apiGet('/api/history');
  if (!res.ok || !res.data || !Array.isArray(res.data.history)) {
    box.innerHTML = '<p class="muted">History unavailable right now.</p>';
    return;
  }
  const rows = res.data.history;
  box.innerHTML = rows.length ? rows.map(h => `
    <div class="history-row"><span class="history-ic">${HISTORY_MODE_ICONS[h.mode] || '🎮'}</span>
      <span class="history-main"><b>${h.won ? '🏆 Won' : 'Lost'}</b><span class="muted">vs ${h.opponents.map(esc).join(', ') || '—'}</span></span>
      <span class="history-side">${h.coinsDelta ? `<span class="${h.coinsDelta > 0 ? 'delta-pos' : 'delta-neg'}">${h.coinsDelta > 0 ? '+' : ''}${fmtCoins(h.coinsDelta)} 🪙</span>` : ''}<span class="muted">${relTime(h.createdAt)}</span></span>
    </div>`).join('')
    : '<p class="muted">No finished games yet.</p>';
}
function paintProfile() {
  if (!account) return;
  paintAvatarEl($('profile-photo'), 'profile-photo av', { photo: account.photo, avatar: myAvatar() }, 0);
  paintLevelFrame($('profile-photo'), account.level || 1, 'lg');
  $('profile-name').value = account.name;
  $('profile-name').style.color = account.nameColor ? (NAME_COLOR_HEX[account.nameColor] || '') : '';
  $('profile-cover').className = 'profile-cover cover-' + (account.cover || 0);
  $('profile-id').textContent = 'ID: ' + account.playerId;
  $('profile-phone').textContent = account.phone;
  const titleLabel = account.title && account.title !== 'novice' ? TITLE_LABELS[account.title] : null;
  $('profile-identity').innerHTML =
    (titleLabel ? `<span class="title-tag big">${titleLabel}</span> ` : '') +
    (account.district ? `<span class="district-tag">📍 ${esc(account.district)}</span> ` : '') +
    (account.isVip ? '<span class="vip-tag">💎 VIP</span>' : '') +
    (account.verified ? '<span class="vip-tag">✔️ যাচাইকৃত</span>' : '') +
    (account.isGuest ? '<span class="district-tag">👤 অতিথি</span>' : '');
  if ($('stat-peak')) $('stat-peak').textContent = account.peakElo != null ? account.peakElo : (account.elo || 1000);
  if ($('stat-ach-score') && account.achievementScore != null) $('stat-ach-score').textContent = account.achievementScore;
  $('profile-bio').textContent = account.bio || '';
  $('referral-code').textContent = account.playerId;
  const rcf = $('referral-code-friends'); // v5.26: friends-screen copy
  if (rcf) rcf.textContent = account.playerId;
  $('profile-badge').innerHTML = badgeChipHtml(account.wins) ||
    '<span class="muted">No badge yet — 10 wins earns Bronze 🥉</span>';
  // Level system (v5.19): level + XP progress bar.
  const lvl = account.level || 1;
  const lvBadge = $('profile-level-badge');
  if (lvBadge) lvBadge.textContent = 'LV ' + lvl;
  const lvText = $('profile-level-text');
  if (lvText) lvText.textContent = lvl >= 50
    ? 'MAX · ' + fmtCoins(account.xp || 0) + ' XP'
    : (account.xpIntoLevel || 0) + ' / ' + (account.xpForNext || 100) + ' XP';
  const lvFill = $('profile-xp-fill');
  if (lvFill) lvFill.style.width = (lvl >= 50 ? 100 : Math.min(100, Math.round(((account.xpIntoLevel || 0) / (account.xpForNext || 100)) * 100))) + '%';
  $('stat-matches').textContent = account.matches;
  $('stat-wins').textContent = account.wins;
  // শেরু ভাই hero (owner design): big pet + ধনভান্ডার from lifetime wins.
  // paintProfile re-runs on saves/level-refresh — dataset guard keeps the
  // paint idempotent (no animation restart when nothing changed).
  try {
    const profSheru = $('profile-sheru');
    if (profSheru && window.Sheru && profSheru.dataset.wins !== String(account.wins)) {
      profSheru.dataset.wins = String(account.wins);
      profSheru.innerHTML =
        window.Sheru.petHtml(account.playerId, account.wins, 'profile') +
        '<div class="sheru-hero-text"><b>শেরু ভাই</b>' +
        '<span class="muted">🏆 ' + account.wins + ' জয়</span></div>';
    }
  } catch { /* শেরু ভাই must never break the profile */ }
  $('stat-winrate').textContent = (account.matches ? Math.round((account.wins / account.matches) * 100) : 0) + '%';
  $('stat-coins-won').textContent = fmtCoins(account.coinsWon);
  // Build 3: ELO + tier, win streak, clan.
  if ($('stat-elo')) $('stat-elo').textContent = account.elo != null ? account.elo : 1000;
  if ($('stat-tier')) $('stat-tier').textContent = ELO_TIER_LABELS[account.tier || 'bronze'] || 'Bronze';
  if ($('stat-streak')) $('stat-streak').textContent = (account.winStreak || 0) + ' (best ' + (account.bestWinStreak || 0) + ')';
  if ($('profile-clan')) $('profile-clan').textContent = account.clan ? '🏰 Clan: ' + account.clan.name + ' [' + account.clan.tag + ']' : '';
  $('profile-coins').textContent = fmtExact(account.coins);
  $('btn-admin').classList.toggle('hidden', !account.isAdmin);
  document.querySelectorAll('.pick-av').forEach(b => b.classList.toggle('selected', Number(b.dataset.av) === myAvatar()));
}
$('btn-profile-close').onclick = () => $('profile-modal').classList.add('hidden');
$('btn-save-name').onclick = async () => {
  const name = $('profile-name').value.trim();
  if (name.length < 2) return toast('Name must be at least 2 characters');
  const res = await apiPost('/api/auth/name', { name });
  if (res.ok && res.data && res.data.profile) {
    account = res.data.profile;
    paintProfile();
    paintProfileChip();
    toast('Name saved ✓');
  } else {
    toast((res.data && res.data.error) || 'Could not save the name');
  }
};
$('btn-photo').onclick = () => $('photo-file').click();
$('photo-file').addEventListener('change', () => {
  const file = $('photo-file').files && $('photo-file').files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = async () => {
      try {
        // Center-crop to a square and shrink to 256×256 JPEG (~15KB), so
        // the photo fits the account record and every seat snapshot.
        const c = document.createElement('canvas');
        c.width = 256; c.height = 256;
        const cx = c.getContext('2d');
        const side = Math.min(img.width, img.height);
        cx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 256, 256);
        const data = c.toDataURL('image/jpeg', 0.82);
        const res = await apiPost('/api/auth/photo', { photo: data });
        if (res.ok && res.data && res.data.profile) {
          account = res.data.profile;
          paintProfile();
          paintProfileChip();
          toast('📷 Photo updated!');
        } else {
          toast((res.data && res.data.error) || 'Photo upload failed');
        }
      } catch {
        toast('Could not process that photo');
      }
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
});

// ------------------------------------------------------------ notifications, push, site settings
// Service worker (Web Push receiver). Best-effort: the game works
// without it. The registration is KEPT (v5.26.3 silent update): a
// newer build is pulled with registration.update(), the waiting
// worker is told to SKIP_WAITING, and the one-time controllerchange
// below reloads the page — automatically, never mid-match. Every
// capability check is guarded: older shells and test doubles may
// lack addEventListener/update, and a missing method must never
// break boot.
if ('serviceWorker' in navigator) {
  try {
    navigator.serviceWorker.register('/sw.js').then((reg) => {
      swRegistration = reg || null;
      if (reg && typeof reg.addEventListener === 'function') {
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw || typeof nw.addEventListener !== 'function') return;
          nw.addEventListener('statechange', () => {
            // Only take over when WE asked for the update (a newer
            // build was found). An unarmed install just waits for
            // the next navigation, as before.
            if (nw.state === 'installed' && swUpdateArmed) {
              try { nw.postMessage({ type: 'SKIP_WAITING' }); } catch { /* older shells */ }
            }
          });
        });
      }
    }).catch(() => {});
    if (typeof navigator.serviceWorker.addEventListener === 'function') {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!swUpdateArmed) return;
        swUpdateArmed = false;
        applySilentUpdate(); // reloads now if safe, stays queued mid-match
      });
    }
  } catch { /* no SW */ }
}

// ------------------------------------------------------------ PWA install (Addition, 2026-11-22)
// The homepage carries its own prominent Install button (the browser
// sheet alone told users "This app cannot be installed"). Chrome's
// beforeinstallprompt is captured and fired from the button; browsers
// without it (iOS Safari, in-app browsers) get the Bengali guide sheet
// instead. The button hides once the app runs installed.
let deferredInstallPrompt = null;
function isStandalone() {
  try {
    return !!((window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
      window.navigator.standalone === true);
  } catch { return false; }
}
function paintInstallBtn() {
  const b = $('btn-install');
  if (b) b.classList.toggle('hidden', isStandalone());
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  paintInstallBtn();
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  const b = $('btn-install');
  if (b) b.classList.add('hidden');
  toast('📲 UNO Adda installed!');
});
$('btn-install').onclick = async () => {
  if (deferredInstallPrompt) {
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice && choice.outcome === 'accepted') $('btn-install').classList.add('hidden');
    } catch { /* prompt dismissed — the guide stays one tap away */ }
    return;
  }
  $('install-guide').classList.remove('hidden');
};
$('btn-install-guide-close').onclick = () => $('install-guide').classList.add('hidden');
paintInstallBtn();

// ------------------------------------------------------------ depth look (static)
// The app keeps a static 3D depth LOOK (layered shadows, glossy cards,
// perspective mat, one-shot card-flip flights) but there is NO motion
// engine: an earlier pointer/gyro parallax + hand-card tilt pack was
// removed 2026-11-22 at the owner's request — the screen must sit
// perfectly still, with no idle shifting or tilting, ever.

let siteSettings = { announcement: '', maintenance: false, aboutText: '' };
// Built-in About text — identical to the server's seed; the admin can
// replace it from the panel (settings key about_text) with no redeploy.
const DEFAULT_ABOUT_TEXT = 'UNO Adda একটি সম্পূর্ণ ফ্রি অনলাইন কার্ড গেম — যেখানে বাংলাদেশসহ বিশ্বের যেকোনো প্রান্তের বন্ধুদের সাথে লাইভ খেলা যায়।\n\nআমাদের উদ্দেশ্য একটাই: বন্ধুদের আড্ডা যেন দূরত্বে হারিয়ে না যায়। ব্যস্ত জীবনে সবাই ছড়িয়ে-ছিটিয়ে — কিন্তু এক রাউন্ড খেলা আর ভয়েস আড্ডায় সেই পুরনো মজাটা ফিরে আসে।\n\nএখানে কোনো আসল টাকার খেলা হয় না — সব কয়েন শুধুই খেলার মজার জন্য।\n\nভালোবাসা দিয়ে বানানো — আহমেদ তানভীর, হবিগঞ্জ, বাংলাদেশ।';
let lastSeenNotifId = Number(localStorage.getItem('uno-adda-notif-seen') || 0);
let notifPollStarted = false;

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function subscribePush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    if (!reg || !reg.pushManager) return;
    const keyRes = await apiGet('/api/push/vapid-public-key');
    const pub = keyRes.ok && keyRes.data ? keyRes.data.publicKey : '';
    if (!pub) return;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(pub),
      });
    }
    const json = sub && sub.toJSON ? sub.toJSON() : sub;
    if (json && json.endpoint) await apiPost('/api/push/subscribe', { subscription: json });
  } catch { /* push is best-effort */ }
}

// Notification access on the web — NEVER ASKED (owner rule,
// 2026-11-23: "ওয়েবে চাইবে না"). The web build has no blocking
// gate and never prompts for notification permission — not in a
// browser tab and not installed as a PWA either; permission will
// be asked only inside the native APK (separate build). If a
// player has ALREADY granted permission (via the browser's own
// site settings, or an older build), that grant is honoured:
// subscribe silently and carry on. (This supersedes the mandatory
// Allow gate shipped earlier the same day and its installed-only
// refinement — both are gone.)
function pushSupported() {
  return 'Notification' in window && 'PushManager' in window && 'serviceWorker' in navigator;
}

async function initPush() {
  if (!pushSupported()) return;
  if (Notification.permission === 'granted') return subscribePush();
}

// Runs after every successful login / session restore.
function onAppEntry() {
  initPush();
  startPresence();
  fetchSiteSettings();
  loadRewards();
  refreshNotifications(true);
  // v5.26.4 FIX-3 (7.1): the fullscreen admin announcement is the
  // second login-time popup (GET /api/announcement -> #announce-pop,
  // 30 s countdown) — it waits for the entry overlays like the shop
  // popup, instead of racing the welcome toast. Content, 30 s
  // countdown and every-load-while-active rule are unchanged.
  deferUntilEntryClear(checkAnnouncement, 'announce');
  checkForUpdates({ source: 'entry' });
  routePushTarget();
  if (!notifPollStarted) {
    notifPollStarted = true;
    // v5.26.3 MEMORY — was a raw 60s interval firing mid-match and
    // while hidden; notifications can wait for the lobby.
    // v5.26.9 fix #5 (agent 46 measured it): the 60 s tick re-downloaded
    // the WHOLE inbox (10.8 KB) and re-rendered every row (~81 ms JS,
    // the single biggest poller cost) every minute. The periodic tick
    // is now unread-count-only (44 B, no render) every 5 minutes; the
    // full list is fetched on demand — on entry (above) and whenever
    // the inbox opens or a notification is acted on. The silent-update
    // periodic check still rides this tick: 6 ticks × 5 min = 30 min.
    Pollers.register('notif', () => {
      if (sessionToken) refreshNotificationBadge();
      updatePeriodicTicks++;
      if (updatePeriodicTicks >= 6 && !document.hidden) {
        updatePeriodicTicks = 0;
        checkForUpdates({ source: 'periodic' });
      }
    }, 300000, 'pause-hidden-ingame');
  }
  if (typeof fpOnEntry === 'function') fpOnEntry();
}

async function fetchSiteSettings() {
  const res = await apiGet('/api/settings');
  if (res.ok && res.data) {
    siteSettings = {
      announcement: res.data.announcement || '',
      maintenance: !!res.data.maintenance,
      aboutText: res.data.aboutText || '',
      googleClientId: res.data.googleClientId || null,
      festivalTable: !!res.data.festivalTable,
      limitedMode: !!res.data.limitedMode,
      events: Array.isArray(res.data.events) ? res.data.events : [],
    };
    if (typeof fpWireGoogle === 'function') fpWireGoogle();
    // Stake spec: the admin app's tier list drives every stake
    // picker (quick tiers, invite chips, friend/bot stake chips).
    if (Array.isArray(res.data.stakeTiers) && res.data.stakeTiers.length) {
      const tiers = [...new Set(res.data.stakeTiers.filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
      if (tiers.length && JSON.stringify(tiers) !== JSON.stringify(STAKE_TIERS)) {
        STAKE_TIERS = tiers;
        renderTierList();
      }
    }
    // Idempotent paints: the invite + friend/bot chips are rendered
    // from the tier list (their containers ship empty in the HTML).
    renderInviteStakes();
    renderStakeChips();
  }
  applySiteSettings();
  renderAbout();
}

// ------------------------------------------------------------ ⋯ menu + About screen
function renderAbout() {
  const box = $('about-text');
  if (!box) return;
  const text = siteSettings.aboutText || DEFAULT_ABOUT_TEXT;
  box.innerHTML = text.split(/\n\s*\n/).map(p =>
    '<p>' + escHtml(p).replace(/\n/g, '<br>') + '</p>').join('');
  const v = $('about-version');
  if (v) v.textContent = APP_VERSION;
}
function closeMoreMenu() { $('more-menu').classList.add('hidden'); }
$('btn-more').onclick = (e) => {
  e.stopPropagation();
  $('more-menu').classList.toggle('hidden');
  sfx('click');
};
document.addEventListener('pointerdown', (e) => {
  const menu = $('more-menu');
  if (menu && !menu.classList.contains('hidden') && !e.target.closest('.more-wrap')) closeMoreMenu();
});
$('btn-menu-about').onclick = () => { closeMoreMenu(); renderAbout(); showView('about'); sfx('click'); };
$('btn-menu-gift').onclick = () => { closeMoreMenu(); $('btn-gift').click(); };
$('btn-menu-rules').onclick = () => {
  closeMoreMenu();
  openMode('friends');
  const rules = document.querySelector('#view-friends .rules');
  if (rules) rules.open = true;
};
// The feature buttons that used to crowd the lobby (missions, spin,
// tourney, clan, chats, the bell…) now live inside this menu as
// .more-item entries — picking any of them closes the sheet first,
// exactly like the original entries above.
$('more-menu').addEventListener('click', (e) => {
  if (e.target.closest('.more-item')) closeMoreMenu();
});

function applySiteSettings() {
  // Build 5: festival table theme + limited-mode banner + admin events
  // in the lobby — all driven by the admin app's own switches/rows,
  // served through /api/settings. Off = exactly the old look.
  document.body.classList.toggle('festival-table', !!siteSettings.festivalTable);
  const strip = $('festival-strip');
  if (strip) strip.classList.toggle('hidden', !siteSettings.festivalTable);
  const evBox = $('lobby-events');
  if (evBox) {
    const evs = siteSettings.events || [];
    evBox.innerHTML = evs.map((e) =>
      '<div class="lobby-event"><span class="lobby-event-kind">' + escHtml(e.kind || 'custom') + '</span><b>' + escHtml(e.name || '') + '</b>' +
      (e.note ? '<span class="lobby-event-note">' + escHtml(e.note) + '</span>' : '') + '</div>').join('');
    evBox.classList.toggle('hidden', !evs.length);
  }
  const lim = $('limited-banner');
  if (lim) {
    const limEv = (siteSettings.events || []).find((e) => e.kind === 'limited');
    lim.textContent = siteSettings.limitedMode
      ? '⏳ সীমিত সময়ের মোড খোলা আছে' + (limEv ? ': ' + limEv.name : '') + ' — এখনই খেলুন!'
      : '';
    lim.classList.toggle('hidden', !siteSettings.limitedMode);
  }
  const banner = $('announce-banner');
  if (banner) {
    banner.textContent = siteSettings.announcement ? '📣 ' + siteSettings.announcement : '';
    banner.classList.toggle('hidden', !siteSettings.announcement);
  }
  // Maintenance replaces the login form — unless you are (or may be)
  // the admin: the escape link reveals the form again.
  const maint = $('auth-maintenance');
  if (maint && !account) {
    const showMaint = siteSettings.maintenance && !authEscapeUsed;
    maint.classList.toggle('hidden', !showMaint);
    if (showMaint) {
      document.querySelector('.auth-tabs').classList.add('hidden');
      $('auth-panel-login').classList.add('hidden');
      $('auth-panel-signup').classList.add('hidden');
    } else {
      restoreAuthPanels();
    }
  }
}
let authEscapeUsed = false;
function restoreAuthPanels() {
  document.querySelectorAll('.auth-tabs').forEach((el) => el.classList.remove('hidden'));
  const loginActive = $('tab-login').classList.contains('active');
  $('auth-panel-login').classList.toggle('hidden', !loginActive);
  $('auth-panel-signup').classList.toggle('hidden', loginActive);
}
$('btn-admin-escape').onclick = () => {
  authEscapeUsed = true;
  $('auth-maintenance').classList.add('hidden');
  restoreAuthPanels();
};

async function refreshNotifications(first) {
  if (!sessionToken) return;
  const res = await apiGet('/api/notifications/unread-count');
  if (res.ok && res.data) {
    paintBellBadge(res.data.count || 0);
    paintTopBells(res.data);
  }
  const fpKind = (typeof fpInboxKind === 'string' && fpInboxKind && !$('inbox-modal').classList.contains('hidden')) ? fpInboxKind : '';
  const list = await apiGet('/api/notifications' + (fpKind ? '?kind=' + encodeURIComponent(fpKind) : ''));
  if (list.ok && list.data && Array.isArray(list.data.notifications)) {
    renderInboxRows(list.data.notifications);
    if (typeof fpRenderInboxTabs === 'function') fpRenderInboxTabs(list.data.kindCounts);
    if (!first && typeof fpMaybeLivePopup === 'function') fpMaybeLivePopup(list.data.notifications);
    // A fresh broadcast while the app is open pops a one-time banner.
    const newest = list.data.notifications[0];
    if (newest && newest.id > lastSeenNotifId) {
      if (!first && !newest.read) showNotifBanner(newest);
      lastSeenNotifId = newest.id;
      localStorage.setItem('uno-adda-notif-seen', String(lastSeenNotifId));
    }
  }
}

// v5.26.9 fix #5: badge-only notification refresh for the periodic
// tick — unread-count (44 B) + bell paint, no inbox download, no
// row re-render. The full list still comes from refreshNotifications
// on entry, on inbox open, and on notification actions.
async function refreshNotificationBadge() {
  if (!sessionToken) return;
  const res = await apiGet('/api/notifications/unread-count');
  if (res.ok && res.data) {
    paintBellBadge(res.data.count || 0);
    paintTopBells(res.data);
  }
}

function paintBellBadge(count) {
  const badge = $('bell-badge');
  badge.textContent = count;
  badge.classList.toggle('hidden', !count);
  // The bell lives inside the ⋯ menu now — the ⋯ button itself carries
  // the same unread count, so a closed menu still shows there is news.
  const moreBadge = $('more-badge');
  if (moreBadge) {
    moreBadge.textContent = count;
    moreBadge.classList.toggle('hidden', !count);
  }
}

// Notify-hub: the two lobby top bells (owner pick "দুই ঘণ্টা") — the
// general bell counts unread notifications EXCLUDING friend requests;
// the friend bell counts pending friend requests.
function paintTopBells(data) {
  const general = data && data.general != null ? data.general : (data ? data.count || 0 : 0);
  const friends = data && data.friendRequests != null ? data.friendRequests : 0;
  const gb = $('bell-badge-general');
  if (gb) { gb.textContent = general; gb.classList.toggle('hidden', !general); }
  const fb = $('bell-badge-friends');
  if (fb) { fb.textContent = friends; fb.classList.toggle('hidden', !friends); }
  const pf = $('profile-friends-badge');
  if (pf) { pf.textContent = friends; pf.classList.toggle('hidden', !friends); }
}
const bellGeneralBtn = $('btn-bell-general');
if (bellGeneralBtn) bellGeneralBtn.onclick = () => { fpInboxKind = ''; openInbox(); };
const bellFriendsBtn = $('btn-bell-friends');
if (bellFriendsBtn) bellFriendsBtn.onclick = () => { fpInboxKind = 'friend_request'; openInbox(); };

function showNotifBanner(n) {
  $('notif-banner-title').textContent = n.title;
  $('notif-banner-body').textContent = n.body;
  $('notif-banner').classList.remove('hidden');
  setTimeout(() => $('notif-banner').classList.add('hidden'), 8000);
}
$('notif-banner').onclick = () => { $('notif-banner').classList.add('hidden'); openInbox(); };
$('btn-bell').onclick = () => openInbox();

function renderInboxRows(notifications) {
  const box = $('inbox-rows');
  if (!notifications.length) {
    box.innerHTML = '<p class="muted">No notifications yet.</p>';
  } else {
    box.innerHTML = notifications.map((n) => {
      // Friend requests render as a div row (not a <button>) so the
      // round ✓ / ✕ action buttons can live inside it (owner pick).
      const isFr = n.kind === 'friend_request' && n.meta;
      const tag = isFr ? 'div' : 'button';
      return '<' + tag + ' class="inbox-row' + (n.read ? '' : ' unread') + '" data-nid="' + n.id + '" data-kind="' + escHtml(n.kind || '') + '" data-meta="' + escHtml(n.meta || '') + '">' +
      '<span class="inbox-row-main"><b>' + escHtml(n.title) + '</b><span>' + escHtml(n.body) + '</span>' +
      (() => { try { const m = JSON.parse(n.meta || ''); return m && m.image ? '<img class="inbox-img" src="' + escHtml(m.image) + '" alt="">' : ''; } catch { return ''; } })() +
      ((['invite', 'h2h', 'call', 'tournament', 'revenge', 'honor', 'challenge', 'alliance', 'training'].includes(n.kind)) && n.meta ? '<span class="btn small primary inbox-join" data-room="' + escHtml(n.meta) + '">Join room</span>' : '') +
      (n.kind === 'replay' && n.meta ? '<span class="btn small primary inbox-join" data-replayopen="' + escHtml(n.meta) + '">▶ রিপ্লে দেখুন</span>' : '') +
      (n.kind === 'dm' && n.meta ? '<span class="btn small primary inbox-join" data-dmopen="' + escHtml(n.meta) + '">Open chat</span>' : '') +
      '</span>' +
      (isFr ? '<span class="fr-actions"><button class="fr-btn fr-accept" data-fr-accept="' + escHtml(n.meta) + '" title="Confirm — বন্ধু করুন">✓</button><button class="fr-btn fr-decline" data-fr-decline="' + escHtml(n.meta) + '" title="Reject — বাদ দিন">✕</button></span>' : '') +
      '<span class="inbox-row-time">' + new Date(n.createdAt).toLocaleString() + (n.read ? '' : ' •') + '</span></' + tag + '>';
    }).join('');
    box.querySelectorAll('[data-fr-accept], [data-fr-decline]').forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation();
        const accept = b.hasAttribute('data-fr-accept');
        const playerId = Number(b.dataset.frAccept || b.dataset.frDecline);
        const row = b.closest('.inbox-row');
        const res = await apiPost(accept ? '/api/friends/accept' : '/api/friends/decline', { playerId });
        if (res.ok) {
          toast(accept ? '👥 বন্ধু যোগ হয়েছে!' : 'ফ্রেন্ড রিকোয়েস্ট বাদ দেওয়া হয়েছে');
          if (row) await apiPost('/api/notifications/read', { id: Number(row.dataset.nid) });
          if (typeof loadFriends === 'function') loadFriends();
        } else {
          toast((res.data && res.data.error) || 'হয়নি — আবার চেষ্টা করুন');
        }
        refreshNotifications(true);
      };
    });
    box.querySelectorAll('.inbox-row').forEach((row) => {
      row.onclick = async (e) => {
        if (e.target.closest && e.target.closest('[data-fr-accept], [data-fr-decline]')) return;
        await apiPost('/api/notifications/read', { id: Number(row.dataset.nid) });
        const dmOpen = e.target && e.target.closest ? e.target.closest('[data-dmopen]') : null;
        if (dmOpen) {
          $('inbox-modal').classList.add('hidden');
          openDmThread(Number(dmOpen.dataset.dmopen), '');
          return;
        }
        const replayOpen = e.target && e.target.closest ? e.target.closest('[data-replayopen]') : null;
        if (replayOpen) {
          $('inbox-modal').classList.add('hidden');
          openReplay(Number(replayOpen.dataset.replayopen));
          return;
        }
        const join = e.target && e.target.closest ? e.target.closest('[data-room]') : null;
        if (join) {
          $('inbox-modal').classList.add('hidden');
          if (row.dataset.kind === 'call') pendingAutoVoice = true; // Build 3: voice call room
          joinRoomWith(join.dataset.room, false);
          return;
        }
        refreshNotifications(true);
      };
    });
  }
  // Push state surfaces: denied -> settings hint; still 'default'
  // (automatic attempt blocked) -> the enable button as a fallback.
  const denied = 'Notification' in window && Notification.permission === 'denied';
  $('inbox-push-hint').classList.toggle('hidden', !denied);
  const canAsk = 'Notification' in window && Notification.permission === 'default';
  $('inbox-enable-row').classList.toggle('hidden', !canAsk);
}

function openInbox() {
  renderInboxRows([]);
  $('inbox-modal').classList.remove('hidden');
  if (typeof fpLoadSummary === 'function') fpLoadSummary();
  refreshNotifications(true);
}
$('btn-inbox-close').onclick = () => $('inbox-modal').classList.add('hidden');
$('btn-inbox-readall').onclick = async () => {
  await apiPost('/api/notifications/read', { all: true });
  refreshNotifications(true);
};
$('btn-inbox-enable').onclick = async () => {
  try {
    const r = await Notification.requestPermission();
    if (r === 'granted') { subscribePush(); toast('📲 নোটিফিকেশন চালু হয়েছে!'); }
  } catch { /* ignore */ }
  refreshNotifications(true);
};

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ------------------------------------------------------------ admin control center
function adminConfirm(btn, label, fn) {
  // Two-step confirm without blocking dialogs: first tap arms the
  // button for 3s, second tap executes.
  if (btn.dataset.armed === '1') {
    btn.dataset.armed = '';
    btn.textContent = label;
    fn();
    return;
  }
  btn.dataset.armed = '1';
  btn.textContent = 'Sure? Tap again ✓';
  setTimeout(() => { if (btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = label; } }, 3000);
}

async function openAdmin() {
  if (!account || !account.isAdmin) return;
  $('profile-modal').classList.add('hidden');
  $('admin-modal').classList.remove('hidden');
  loadAdminOverview();
  loadAdminUsers('');
  loadAdminHistory();
  loadAdminBoard();
  loadAdminRooms();
  loadAdminSettings();
  loadAdminPromos();
  loadAdminAudit();
  loadAdminTournaments();
  loadAdminReports();
  loadAdminFair();
  loadAdminAnnouncement();
}
$('btn-admin').onclick = () => openAdmin();
$('btn-admin-close').onclick = () => $('admin-modal').classList.add('hidden');
document.querySelectorAll('.admin-tab').forEach((t) => {
  t.onclick = () => {
    document.querySelectorAll('.admin-tab').forEach((x) => x.classList.toggle('active', x === t));
    document.querySelectorAll('.admin-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.apane !== t.dataset.atab));
    sfx('click');
  };
});

async function adminFail(res) {
  toast((res.data && res.data.error) || 'Admin action failed');
}

function auditRowHtml(a) {
  return '<div class="admin-list-row feed-row"><span><b>' + escHtml(a.action) + '</b>' +
    '<span class="muted"> ' + (a.target ? '→ ' + escHtml(a.target) + ' ' : '') + escHtml(a.detail || '') + '</span></span>' +
    '<span class="muted">' + new Date(a.createdAt).toLocaleString() + '</span></div>';
}

async function loadAdminOverview() {
  const res = await apiGet('/api/admin/stats');
  if (!res.ok) return adminFail(res);
  const d = res.data;
  const cards = [
    ['👥', 'মোট ইউজার', d.totalUsers != null ? d.totalUsers : d.users, 'violet'],
    ['🎮', 'মোট গেম', d.totalGames || 0, 'blue'],
    ['📅', 'আজকের গেম', d.gamesToday || 0, 'green'],
    ['🟢', 'এখন অনলাইন', d.onlineNow || 0, 'pink'],
    ['🪙', 'কয়েন সার্কুলেশন', fmtCoins(d.totalCoins != null ? d.totalCoins : d.coins), 'orange'],
  ];
  $('admin-stats').innerHTML = cards.map((c) =>
    '<div class="stat-card sc-' + c[3] + '"><span class="stat-ic">' + c[0] + '</span><b>' + c[2] + '</b><span class="stat-label">' + c[1] + '</span></div>'
  ).join('');
  const days = Array.isArray(d.last7Days) ? d.last7Days : [];
  const max = Math.max(1, ...days.map((x) => x.games || 0));
  $('admin-chart').innerHTML = '<h4 class="profile-h">📊 গত ৭ দিনের গেম</h4><div class="chart">' +
    days.map((x) =>
      '<div class="chart-col"><span class="chart-val">' + (x.games || 0) + '</span>' +
      '<div class="chart-bar" style="height:' + Math.max(4, Math.round(((x.games || 0) / max) * 100)) + '%"></div>' +
      '<span class="chart-day">' + escHtml(String(x.date || '').slice(5)) + '</span></div>'
    ).join('') + '</div>' +
    '<p class="muted">আজ যোগ দিয়েছে ' + (d.joinedToday || 0) + ' জন · নোটিফিকেশন ' + (d.notifications || 0) + 'টি · মোট ম্যাচ (প্রোফাইল যোগ) ' + (d.matches || 0) + '</p>';
  const a = await apiGet('/api/admin/audit');
  if (a.ok && a.data && Array.isArray(a.data.audit)) {
    $('admin-feed').innerHTML = a.data.audit.slice(0, 8).map(auditRowHtml).join('') || '<p class="muted">No activity yet.</p>';
  }
}

async function loadAdminUsers(q) {
  const res = await apiGet('/api/admin/users' + (q ? '?q=' + encodeURIComponent(q) : ''));
  if (!res.ok) return adminFail(res);
  const box = $('admin-users');
  box.innerHTML = res.data.users.map((u) =>
    '<button class="admin-user-row" data-phone="' + escHtml(u.phone) + '">' +
    avatarHtml(u, 0, 'span') +
    '<span class="aur-main"><b>' + escHtml(u.name) + '</b> ' + badgeChipHtml(u.wins) +
    '<span class="muted">' + escHtml(u.phone) + ' · ID ' + u.playerId + '</span></span>' +
    '<span class="aur-side"><span class="coin-pill">🪙 ' + fmtCoins(u.coins) + '</span> 🏆 ' + u.wins + (u.banned ? ' · 🚫 banned' : '') + '</span></button>'
  ).join('') || '<p class="muted">No users found.</p>';
  box.querySelectorAll('.admin-user-row').forEach((row) => {
    row.onclick = () => loadAdminUserDetail(row.dataset.phone);
  });
}
$('btn-admin-search').onclick = () => loadAdminUsers($('admin-user-q').value.trim());

async function loadAdminUserDetail(phone) {
  const res = await apiGet('/api/admin/users/' + phone);
  if (!res.ok) return adminFail(res);
  const u = res.data.user;
  const box = $('admin-user-detail');
  box.classList.remove('hidden');
  box.innerHTML =
    '<div class="aud-head"><b>' + escHtml(u.name) + '</b> ' + badgeChipHtml(u.wins) +
    '<span class="muted">' + escHtml(u.phone) + ' · ID ' + u.playerId + '</span></div>' +
    '<p class="muted">🪙 ' + fmtExact(u.coins) + ' coins · 🎮 ' + u.matches + ' matches · 🏆 ' + u.wins + ' wins · ' +
    (res.data.pushSubscribed ? '📲 push on' : '📵 no push') + (u.banned ? ' · 🚫 BANNED' : '') + '</p>' +
    '<div class="aud-actions">' +
    '<input id="aud-coins" type="number" placeholder="± coins">' +
    '<button id="aud-adjust" class="btn small">Adjust coins</button>' +
    '<input id="aud-pass" type="text" placeholder="New password (6+)">' +
    '<button id="aud-resetpw" class="btn small">Reset password</button>' +
    '<button id="aud-ban" class="btn small danger">' + (u.banned ? 'Unban' : 'Ban') + '</button>' +
    '<button id="aud-notify" class="btn small">📢 Notify this user</button>' +
    '<input id="aud-del-confirm" type="text" placeholder="Type phone to delete">' +
    '<button id="aud-delete" class="btn small danger">Delete account</button>' +
    '</div>';
  $('aud-adjust').onclick = async () => {
    const amount = Number($('aud-coins').value);
    if (!amount) return toast('Enter an amount');
    const r = await apiPost('/api/admin/users/adjust-coins', { phone: u.phone, amount });
    if (r.ok) { toast('Coins updated: ' + fmtExact(r.data.coins)); loadAdminUserDetail(u.phone); loadAdminUsers($('admin-user-q').value.trim()); }
    else adminFail(r);
  };
  $('aud-resetpw').onclick = (e) => adminConfirm(e.target, 'Reset password', async () => {
    const newPassword = $('aud-pass').value;
    if (newPassword.length < 6) return toast('Password must be 6+ characters');
    const r = await apiPost('/api/admin/users/reset-password', { phone: u.phone, newPassword });
    if (r.ok) toast('Password reset — user logged out everywhere');
    else adminFail(r);
  });
  $('aud-ban').onclick = (e) => adminConfirm(e.target, u.banned ? 'Unban' : 'Ban', async () => {
    const r = await apiPost('/api/admin/users/ban', { phone: u.phone, banned: !u.banned });
    if (r.ok) { toast(u.banned ? 'User unbanned' : 'User banned'); loadAdminUserDetail(u.phone); }
    else adminFail(r);
  });
  $('aud-notify').onclick = () => {
    $('adm-n-phone').value = u.phone;
    document.querySelector('.admin-tab[data-atab="notify"]').click();
  };
  $('aud-delete').onclick = (e) => {
    if ($('aud-del-confirm').value.trim() !== u.phone) return toast('Type the phone number to confirm delete');
    adminConfirm(e.target, 'Delete account', async () => {
      const r = await apiPost('/api/admin/users/delete', { phone: u.phone });
      if (r.ok) { toast('Account deleted'); box.classList.add('hidden'); loadAdminUsers($('admin-user-q').value.trim()); }
      else adminFail(r);
    });
  };
}

$('btn-adm-notify').onclick = (e) => adminConfirm(e.target, '📢 Send notification', async () => {
  const title = $('adm-n-title').value.trim();
  const body = $('adm-n-body').value.trim();
  const phone = $('adm-n-phone').value.trim();
  if (!title || !body) return toast('Title and message are required');
  const r = await apiPost('/api/admin/notify', { title, body, phone: phone || undefined });
  if (r.ok) {
    toast('Sent ✓ (push ok ' + r.data.pushOk + '/' + r.data.pushAttempted + ')');
    $('adm-n-title').value = '';
    $('adm-n-body').value = '';
    loadAdminHistory();
    loadAdminOverview();
  } else adminFail(r);
});

async function loadAdminHistory() {
  const res = await apiGet('/api/admin/history');
  if (!res.ok) return;
  $('admin-history').innerHTML = res.data.history.map((h) =>
    '<div class="admin-list-row"><span><b>' + escHtml(h.title) + '</b> — ' + escHtml(h.body) +
    '<span class="muted"> → ' + (h.target ? escHtml(h.target) : 'everyone') + ' · push ' + h.pushOk + '/' + h.pushAttempted + '</span></span>' +
    '<span class="muted">' + new Date(h.createdAt).toLocaleString() + '</span></div>'
  ).join('') || '<p class="muted">No notifications sent yet.</p>';
}

async function loadAdminBoard() {
  const res = await apiGet('/api/admin/leaderboard');
  if (!res.ok) return;
  $('admin-board').innerHTML = res.data.entries.map((e) =>
    '<div class="admin-list-row"><span><b>' + escHtml(e.name) + '</b> ' + badgeChipHtml(e.wins) +
    '<span class="muted">🏆 ' + e.wins + ' · 🪙 ' + fmtCoins(e.coinsWon) + '</span></span>' +
    '<button class="btn small danger" data-remove="' + escHtml(e.name) + '">Remove</button></div>'
  ).join('') || '<p class="muted">Leaderboard is empty.</p>';
  $('admin-board').querySelectorAll('[data-remove]').forEach((b) => {
    b.onclick = () => adminConfirm(b, 'Remove', async () => {
      const r = await apiPost('/api/admin/leaderboard/remove', { name: b.dataset.remove });
      if (r.ok) { toast('Removed from leaderboard'); loadAdminBoard(); } else adminFail(r);
    });
  });
}
$('btn-adm-board-reset').onclick = (e) => adminConfirm(e.target, 'Reset leaderboard', async () => {
  const r = await apiPost('/api/admin/leaderboard/reset', {});
  if (r.ok) { toast('Leaderboard reset'); loadAdminBoard(); } else adminFail(r);
});

async function loadAdminRooms() {
  const res = await apiGet('/api/admin/rooms');
  if (!res.ok) return;
  $('admin-rooms').innerHTML = res.data.rooms.map((r) =>
    '<div class="admin-list-row"><span><b>' + escHtml(r.code) + '</b>' +
    '<span class="muted"> ' + escHtml(r.mode || '') + ' · host ' + escHtml(r.hostName || '—') +
    ' · ' + r.seats + ' seats · ' + escHtml(r.phase || '') + '</span></span>' +
    '<button class="btn small danger" data-close="' + escHtml(r.code) + '">Close room</button></div>'
  ).join('') || '<p class="muted">No active rooms right now.</p>';
  $('admin-rooms').querySelectorAll('[data-close]').forEach((b) => {
    b.onclick = () => adminConfirm(b, 'Close room', async () => {
      const r = await apiPost('/api/admin/rooms/close', { code: b.dataset.close });
      if (r.ok) { toast('Room closed'); loadAdminRooms(); } else adminFail(r);
    });
  });
}
$('btn-adm-rooms-refresh').onclick = () => loadAdminRooms();

async function loadAdminSettings() {
  const res = await apiGet('/api/admin/settings');
  if (!res.ok) return;
  $('adm-s-announce').value = res.data.announcement || '';
  $('adm-s-maintenance').checked = !!res.data.maintenance;
  $('adm-s-about').value = res.data.aboutText || '';
}
$('btn-adm-settings-save').onclick = async () => {
  const r = await apiPost('/api/admin/settings', {
    announcement: $('adm-s-announce').value,
    maintenance: $('adm-s-maintenance').checked,
    aboutText: $('adm-s-about').value,
  });
  if (r.ok) {
    toast('Settings saved ✓');
    siteSettings = { ...siteSettings, announcement: r.data.announcement, maintenance: r.data.maintenance, aboutText: r.data.aboutText || '' };
    applySiteSettings();
    renderAbout();
  }
  else adminFail(r);
};

async function loadAdminAudit() {
  const res = await apiGet('/api/admin/audit');
  if (!res.ok) return;
  $('admin-audit').innerHTML = res.data.audit.map(auditRowHtml).join('') || '<p class="muted">No admin activity yet.</p>';
}

// Settings are public — fetch at boot too, so the auth screen can show
// the maintenance state before anyone logs in.
fetchSiteSettings();

// ------------------------------------------------------------ boot: auth gate first
// Extracted so the offline-boot path can retry it on `online`:
// the old code painted cached stats and returned without ever
// retrying the saved room. Guarded to run the retry at most once
// per boot (the `online` listener is once:true + flag-checked).
let bootOnlineRetryDone = false;
function bootAuthCheck() {
  // Silent update (v5.26.3): the check runs BEFORE login — the
  // endpoint is public — so even a pre-login / cached client picks
  // up a newer build. And if the previous page reloaded FOR an
  // update, confirm it with a small toast (a confirmation, not a
  // popup): only when the running build really is the target build,
  // otherwise the handshake keeps retrying and stays quiet.
  try {
    const applied = sessionStorage.getItem('uno-update-applied');
    if (applied) {
      sessionStorage.removeItem('uno-update-applied');
      if (applied === APP_VERSION) toast('নতুন ভার্সন v' + applied + ' ✓');
    }
  } catch { /* sessionStorage unavailable */ }
  checkForUpdates({ source: 'boot' });
  apiGet('/api/auth/me').then((res) => {
    if (res.ok && res.data && res.data.playerId) {
      account = res.data;
      settleAccount();
      refreshBoardMe(); // board may already be open from a fast tap (6.7)
      syncFromAccount();
          $('view-auth').classList.add('hidden');
      showView('home');
      startSocket();
      onAppEntry();
      handlePendingInvite();
    } else if (res.status === 0) {
      // Offline: keep the session and paint the cached stats with an
      // "offline" tag (account pick: offline own stats). When the
      // network comes back, retry the auth check — startSocket() then
      // resumes any saved room through the bounded resume flow.
      try {
        const cached = JSON.parse(localStorage.getItem('uno-adda-account-cache') || 'null');
        if (cached && cached.playerId) {
          account = cached;
          settleAccount();
          refreshBoardMe(); // board may already be open from a fast tap (6.7)
          syncFromAccount();
          $('view-auth').classList.add('hidden');
          showView('home');
          toast('📴 অফলাইন — শেষ জানা স্ট্যাট দেখানো হচ্ছে');
          if (!bootOnlineRetryDone) {
            window.addEventListener('online', () => {
              if (bootOnlineRetryDone) return;
              bootOnlineRetryDone = true;
              toast('📶 Back online — reconnecting…');
              bootAuthCheck();
            }, { once: true });
          }
          return;
        }
      } catch { /* fall through to auth */ }
      showAuth();
      settleAccount(); // no session to wait for: board opens guest-style (6.7)
    } else {
      sessionToken = null;
      localStorage.removeItem('uno-adda-session');
      showAuth();
      settleAccount(); // auth failed: nothing for openBoard to wait for (6.7)
    }
  });
}
(function boot() {
  if (window.FX) window.FX.init();
  if (window.Sheru) { try { window.Sheru.init(); } catch {} } // শেরু ভাই pet module boot
  const token = localStorage.getItem('uno-adda-session');
  if (!token) { showAuth(); settleAccount(); return; } // no session: board opens guest-style (6.7)
  sessionToken = token;
  bootAuthCheck();
})();

// ------------------------------------------------------------ long-press hygiene (Addition 13)
// No context menu / text selection / image dragging anywhere in the
// app — a long-press on a card must never pop the Android selection
// toolbar. Real text fields are exempt: editing there stays normal.
document.addEventListener('contextmenu', (e) => {
  if (e.target && e.target.closest && e.target.closest('input, textarea, [contenteditable]')) return;
  e.preventDefault();
});
document.addEventListener('dragstart', (e) => {
  if (e.target && e.target.closest && e.target.closest('input, textarea, [contenteditable]')) return;
  e.preventDefault();
});

// ============================================================ Build 2: Rewards & Identity
// Missions, spin wheel, achievements, login streak, referral display,
// lucky draw, coin gifting, VIP, comeback, mystery box, promo codes,
// profile customization and the share-result card. All state lives in
// the AccountsDO — this section only paints and calls the API.
let lastEndInfo = null;
let rewardsState = null;

// ------------------------------------------------------------ rewards summary (lobby surfaces)
async function loadRewards() {
  if (!sessionToken) return;
  const res = await apiGet('/api/rewards');
  if (!res.ok || !res.data) return;
  rewardsState = res.data;
  paintRewards();
}
function paintRewards() {
  const r = rewardsState;
  if (!r) return;
  const badge = $('missions-badge');
  if (badge) {
    badge.textContent = r.missionsClaimable || 0;
    badge.classList.toggle('hidden', !r.missionsClaimable);
  }
  const dot = $('spin-dot');
  if (dot) dot.classList.toggle('hidden', !r.spinAvailable);
  const box = $('btn-box');
  if (box) box.classList.toggle('hidden', !r.boxPending);
  const cb = $('comeback-banner');
  if (cb) cb.classList.toggle('hidden', !r.comebackPending);
  const sl = $('streak-line');
  if (sl) {
    sl.textContent = r.streak > 0 ? '🔥 Login streak: ' + r.streak + ' দিন' + (r.isVip ? ' · 💎 VIP' : '') : '';
    sl.classList.toggle('hidden', !(r.streak > 0));
  }
}
$('btn-comeback-claim').onclick = async () => {
  const res = await apiPost('/api/comeback/claim');
  if (res.ok && res.data) {
    setCoins(res.data.coins);
    coinBurst($('btn-comeback-claim'));
    toast('👋 স্বাগতম বোনাস: +' + res.data.reward + ' কয়েন!');
    loadRewards();
  } else {
    toast((res.data && res.data.error) || 'Claim failed');
  }
};
$('btn-box').onclick = async () => {
  const res = await apiPost('/api/mystery/claim');
  if (res.ok && res.data) {
    setCoins(res.data.coins);
    coinBurst($('btn-box'));
    sfx('win');
    toast('🎁 মিস্ট্রি বক্স: +' + res.data.prize + ' কয়েন!');
    loadRewards();
  } else {
    toast((res.data && res.data.error) || 'Box failed');
  }
};

// ------------------------------------------------------------ daily missions
async function openMissions() {
  $('missions-modal').classList.remove('hidden');
  const box = $('missions-list');
  box.innerHTML = '<p class="muted">Loading…</p>';
  const res = await apiGet('/api/missions');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">Missions unavailable right now.</p>'; return; }
  renderMissions(res.data.missions || []);
  loadWeeklyMissions();
}
// Feature-picks: weekly big-goal missions + all-done bonus.
async function loadWeeklyMissions() {
  const box = $('weekly-missions-list');
  if (!box) return;
  const res = await apiGet('/api/missions/weekly');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">Weekly missions unavailable.</p>'; return; }
  const d = res.data;
  box.innerHTML = d.missions.map(m => `
    <div class="mission-row ${m.done ? 'done' : ''}">
      <span class="mission-main"><b>${m.icon || '🎯'} ${esc(m.label)}</b>
        <span class="mission-bar"><span class="mission-fill" style="width:${Math.round((m.progress / m.target) * 100)}%"></span></span>
        <span class="muted">${m.progress}/${m.target} · পুরস্কার 🪙 ${m.reward}</span></span>
      ${m.claimed ? '<span class="badge ready">নেওয়া হয়েছে ✓</span>'
        : m.done ? `<button class="btn small primary" data-weekly-claim="${m.key}">Claim +${m.reward}</button>`
        : '<span class="badge">চলছে…</span>'}
    </div>`).join('') + `
    <div class="mission-row ${d.allDone ? 'done' : ''}">
      <span class="mission-main"><b>🌟 সবগুলো শেষ করুন</b>
        <span class="muted">৫টি সাপ্তাহিক মিশন শেষ হলেই বাড়তি বোনাস 🪙 ${d.bonus}</span></span>
      ${d.bonusClaimed ? '<span class="badge ready">নেওয়া হয়েছে ✓</span>'
        : d.allDone ? `<button class="btn small primary" data-weekly-claim="__all__">Claim +${d.bonus}</button>`
        : '<span class="badge">বাকি আছে</span>'}
    </div>`;
  box.querySelectorAll('[data-weekly-claim]').forEach(b => {
    b.onclick = async () => {
      const r = await apiPost('/api/missions/weekly/claim', { key: b.dataset.weeklyClaim });
      if (r.ok && r.data) { setCoins(r.data.coins); toast('📅 সাপ্তাহিক পুরস্কার: +' + r.data.reward + ' কয়েন!'); loadWeeklyMissions(); }
      else toast((r.data && r.data.error) || 'Claim failed');
    };
  });
}
function renderMissions(missions) {
  const box = $('missions-list');
  box.innerHTML = missions.map(m => `
    <div class="mission-row ${m.done ? 'done' : ''}">
      <span class="mission-main"><b>${esc(m.label)}</b>
        <span class="mission-bar"><span class="mission-fill" style="width:${Math.round((m.progress / m.target) * 100)}%"></span></span>
        <span class="muted">${m.progress}/${m.target} · পুরস্কার 🪙 ${m.reward}</span></span>
      ${m.claimed ? '<span class="badge ready">নেওয়া হয়েছে ✓</span>'
        : m.done ? `<button class="btn small primary" data-mission-claim="${m.key}">Claim +${m.reward}</button>`
        : '<span class="badge">চলছে…</span>'}
    </div>`).join('');
  box.querySelectorAll('[data-mission-claim]').forEach(b => {
    b.onclick = async () => {
      const res = await apiPost('/api/missions/claim', { key: b.dataset.missionClaim });
      if (res.ok && res.data) {
        setCoins(res.data.coins);
        toast('🎯 মিশন পুরস্কার: +' + res.data.reward + ' কয়েন!');
        openMissions();
        loadRewards();
      } else {
        toast((res.data && res.data.error) || 'Claim failed');
      }
    };
  });
}
$('btn-missions').onclick = openMissions;
$('btn-missions-close').onclick = () => $('missions-modal').classList.add('hidden');

// ------------------------------------------------------------ spin wheel
// Segment order mirrors the server's SPIN_SEGMENTS exactly; the server
// picks the winning index and the wheel animates onto it.
const SPIN_SEGMENTS = [10, 50, 20, 500, 30, 200, 50, 100];
const SPIN_COLORS = ['#f59e0b', '#8b5cf6', '#06b6d4', '#ef4444', '#22c55e', '#ec4899', '#3b82f6', '#eab308'];
let spinRotation = 0;
let spinning = false;
function buildWheel() {
  const wheel = $('wheel');
  if (!wheel || wheel.dataset.built) return;
  wheel.dataset.built = '1';
  const seg = 360 / SPIN_SEGMENTS.length;
  wheel.style.background = 'conic-gradient(' + SPIN_SEGMENTS.map((v, i) =>
    SPIN_COLORS[i] + ' ' + (i * seg) + 'deg ' + ((i + 1) * seg) + 'deg').join(', ') + ')';
  SPIN_SEGMENTS.forEach((v, i) => {
    const label = document.createElement('span');
    label.className = 'wheel-label';
    label.textContent = v === 500 ? '👑500' : String(v);
    label.style.transform = 'rotate(' + (i * seg + seg / 2) + 'deg) translateY(-86px)';
    wheel.appendChild(label);
  });
}
async function openSpin() {
  buildWheel();
  $('spin-modal').classList.remove('hidden');
  if (window.FX) window.FX.playFx('spinwheel');
  $('spin-result').textContent = '';
  const res = await apiGet('/api/spin');
  const btn = $('btn-do-spin');
  if (res.ok && res.data) {
    btn.disabled = !!res.data.spunToday;
    btn.textContent = res.data.spunToday ? 'আজকের স্পিন শেষ — কাল আবার!' : '🎡 Spin করুন';
    if (res.data.spunToday) $('spin-result').textContent = 'আজ পেয়েছেন: 🪙 ' + res.data.prize;
  }
}
$('btn-spin').onclick = openSpin;
$('btn-spin-close').onclick = () => $('spin-modal').classList.add('hidden');
$('btn-do-spin').onclick = async () => {
  if (spinning) return;
  const res = await apiPost('/api/spin');
  if (!res.ok || !res.data) {
    toast(res.status === 409 ? 'আজকের স্পিন ইতিমধ্যে হয়ে গেছে' : 'Spin failed — try again');
    if (res.status === 409) openSpin();
    return;
  }
  spinning = true;
  const btn = $('btn-do-spin');
  btn.disabled = true;
  const seg = 360 / SPIN_SEGMENTS.length;
  const center = res.data.index * seg + seg / 2;
  // Land the chosen segment's center on the top pointer: rotate so
  // (center + rotation) ≡ 0 (mod 360), with 5 full turns + a jitter.
  const jitter = (Math.random() * 24) - 12;
  const target = 360 * 5 - center + jitter;
  spinRotation += target - (spinRotation % 360);
  const wheel = $('wheel');
  wheel.style.transform = 'rotate(' + spinRotation + 'deg)';
  setTimeout(() => {
    spinning = false;
    setCoins(res.data.coins);
    coinBurst($('btn-do-spin'));
    sfx('win');
    $('spin-result').textContent = '🎉 আপনি পেয়েছেন: 🪙 ' + res.data.prize + '!';
    btn.textContent = 'আজকের স্পিন শেষ — কাল আবার!';
    loadRewards();
  }, 4300);
};

// ------------------------------------------------------------ lucky draw
async function openLucky() {
  $('lucky-modal').classList.remove('hidden');
  const mine = $('lucky-mine');
  const winBox = $('lucky-winners');
  mine.textContent = 'Loading…';
  winBox.innerHTML = '';
  const res = await apiGet('/api/lucky');
  if (!res.ok || !res.data) { mine.textContent = 'Lucky draw unavailable right now.'; return; }
  mine.innerHTML = '🎟️ এই সপ্তাহে আপনার টিকিট: <b>' + (res.data.myTickets || 0) + 'টা</b>';
  const winners = (res.data.lastWinners && res.data.lastWinners.winners) || [];
  winBox.innerHTML = winners.length
    ? winners.map((w, i) => `<div class="lucky-row"><span>${['🥇', '🥈', '🥉'][i] || '🎟️'} <b>${esc(w.name)}</b></span><span class="coin-pill">🪙 ${fmtCoins(w.prize)}</span></div>`).join('')
    : '<p class="muted">এখনো কোনো ড্র হয়নি — প্রথম ড্র সোমবার!</p>';
}
$('btn-lucky').onclick = openLucky;
$('btn-lucky-close').onclick = () => $('lucky-modal').classList.add('hidden');

// ------------------------------------------------------------ achievements + streak (profile)
async function loadAchievements() {
  const box = $('profile-achievements');
  if (!box) return;
  const res = await apiGet('/api/achievements');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">Achievements unavailable.</p>'; return; }
  box.innerHTML = res.data.achievements.map(a => `
    <div class="ach-row ${a.unlocked ? 'unlocked' : ''}">
      <span class="ach-main"><b>${a.unlocked ? '🏅' : '🔒'} ${esc(a.label)}</b>
        <span class="muted">${esc(a.desc)}</span>
        <span class="mission-bar"><span class="mission-fill" style="width:${Math.round((a.progress / a.target) * 100)}%"></span></span>
        <span class="muted">${fmtExact(a.progress)}/${fmtExact(a.target)} · 🪙 ${a.reward}</span></span>
      ${a.claimed ? '<span class="badge ready">✓</span>'
        : a.unlocked ? `<button class="btn small primary" data-ach-claim="${a.key}">Claim +${a.reward}</button>`
        : ''}
    </div>`).join('');
  box.querySelectorAll('[data-ach-claim]').forEach(b => {
    b.onclick = async () => {
      const r = await apiPost('/api/achievements/claim', { key: b.dataset.achClaim });
      if (r.ok && r.data) { setCoins(r.data.coins); toast('🏅 অর্জনের পুরস্কার: +' + r.data.reward + ' কয়েন!'); loadAchievements(); }
      else toast((r.data && r.data.error) || 'Claim failed');
    };
  });
  // Feature-picks: achievement score + secret achievements.
  const scoreEl = $('stat-ach-score');
  if (scoreEl && res.data.score != null) scoreEl.textContent = res.data.score;
  const secBox = $('profile-secrets');
  if (secBox) {
    const secrets = res.data.secrets || [];
    secBox.innerHTML = secrets.length ? secrets.map(a => `
      <div class="ach-row ${a.unlocked ? 'unlocked' : ''}">
        <span class="ach-main"><b>${a.icon || '❓'} ${esc(a.label)}</b>
          <span class="muted">${esc(a.desc)}</span>
          <span class="muted">🪙 ${a.reward}</span></span>
        ${a.claimed ? '<span class="badge ready">✓</span>'
          : a.unlocked ? `<button class="btn small primary" data-sec-claim="${a.key}">Claim +${a.reward}</button>`
          : '<span class="badge">🔒</span>'}
      </div>`).join('') : '<p class="muted">—</p>';
    secBox.querySelectorAll('[data-sec-claim]').forEach(b => {
      b.onclick = async () => {
        const r = await apiPost('/api/achievements/claim', { key: b.dataset.secClaim });
        if (r.ok && r.data) { setCoins(r.data.coins); toast('🕵️ গোপন অর্জন: +' + r.data.reward + ' কয়েন!'); loadAchievements(); }
        else toast((r.data && r.data.error) || 'Claim failed');
      };
    });
  }
}
async function loadStreak() {
  const box = $('profile-streak');
  if (!box) return;
  const res = await apiGet('/api/streak');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">Streak unavailable.</p>'; return; }
  const d = res.data;
  box.innerHTML = `<p class="streak-now">🔥 বর্তমান স্ট্রিক: <b>${d.streak} দিন</b> · মোট লগইন: ${d.totalDays} দিন</p>` +
    d.milestones.map(m => `
      <div class="ach-row ${m.reached ? 'unlocked' : ''}">
        <span class="ach-main"><b>${m.days} দিনের স্ট্রিক</b><span class="muted">পুরস্কার 🪙 ${m.reward}</span></span>
        ${m.claimed ? '<span class="badge ready">✓</span>'
          : m.reached ? `<button class="btn small primary" data-streak-claim="${m.days}">Claim +${m.reward}</button>` : '<span class="badge">🔒</span>'}
      </div>`).join('');
  box.querySelectorAll('[data-streak-claim]').forEach(b => {
    b.onclick = async () => {
      const r = await apiPost('/api/streak/claim', { days: Number(b.dataset.streakClaim) });
      if (r.ok && r.data) { setCoins(r.data.coins); toast('🔥 স্ট্রিক বোনাস: +' + r.data.reward + ' কয়েন!'); loadStreak(); }
      else toast((r.data && r.data.error) || 'Claim failed');
    };
  });
}

// ------------------------------------------------------------ promo redeem (profile)
$('btn-promo').onclick = async () => {
  const code = $('in-promo').value.trim();
  if (!code) return toast('প্রোমো কোডটি লিখুন');
  const res = await apiPost('/api/promo/redeem', { code });
  if (res.ok && res.data) {
    setCoins(res.data.coins);
    coinBurst($('btn-promo'));
    toast('🎟️ প্রোমো সফল: +' + res.data.amount + ' কয়েন!');
    $('in-promo').value = '';
  } else {
    toast((res.data && res.data.error) || 'Redeem failed');
  }
};

// ------------------------------------------------------------ customize (profile)
let profileMeta = null;
let coverPick = 0;
let colorPick = null;
async function loadCustomize() {
  if (!account) return;
  if (!profileMeta) {
    const res = await apiGet('/api/profile/meta');
    if (res.ok && res.data) profileMeta = res.data;
  }
  if (!profileMeta) return;
  coverPick = account.cover || 0;
  colorPick = account.nameColor || null;
  $('in-bio').value = account.bio || '';
  const cg = $('cover-grid');
  cg.innerHTML = '';
  for (let i = 0; i < (profileMeta.covers || 6); i++) {
    const b = document.createElement('button');
    b.className = 'cover-swatch cover-' + i + (i === coverPick ? ' selected' : '');
    b.type = 'button';
    b.onclick = () => { coverPick = i; cg.querySelectorAll('.cover-swatch').forEach(x => x.classList.toggle('selected', x === b)); };
    cg.appendChild(b);
  }
  const col = $('color-grid');
  col.innerHTML = '';
  const none = document.createElement('button');
  none.className = 'color-dot none' + (colorPick === null ? ' selected' : '');
  none.type = 'button';
  none.title = 'Default';
  none.textContent = '✕';
  none.onclick = () => { colorPick = null; col.querySelectorAll('.color-dot').forEach(x => x.classList.toggle('selected', x === none)); };
  col.appendChild(none);
  for (const c of profileMeta.colors || []) {
    const b = document.createElement('button');
    b.className = 'color-dot' + (colorPick === c.key ? ' selected' : '');
    b.type = 'button';
    b.style.background = c.hex;
    b.title = c.label;
    b.onclick = () => { colorPick = c.key; col.querySelectorAll('.color-dot').forEach(x => x.classList.toggle('selected', x === b)); };
    col.appendChild(b);
  }
  const ds = $('in-district');
  ds.innerHTML = '<option value="">— সিলেক্ট করুন —</option>' + (profileMeta.districts || []).map(d =>
    `<option value="${esc(d)}" ${account.district === d ? 'selected' : ''}>${esc(d)}</option>`).join('');
  const ts = $('in-title');
  ts.innerHTML = (profileMeta.titles || []).map(t =>
    `<option value="${t.key}" ${account.title === t.key ? 'selected' : ''} ${t.unlocked ? '' : 'disabled'}>${esc(t.label)}${t.unlocked ? '' : ' 🔒'}</option>`).join('');
}
$('btn-customize-save').onclick = async () => {
  const res = await apiPost('/api/profile/customize', {
    bio: $('in-bio').value,
    cover: coverPick,
    nameColor: colorPick,
    district: $('in-district').value || null,
    title: $('in-title').value,
  });
  if (res.ok && res.data && res.data.profile) {
    account = res.data.profile;
    profileMeta = null; // title unlocks may have changed
    paintProfile();
    paintProfileChip();
    loadCustomize();
    toast('🎨 সেভ হয়েছে!');
  } else {
    toast((res.data && res.data.error) || 'Save failed');
  }
};

// ------------------------------------------------------------ cosmetics (Build 4)
// Card skins + avatar frames: the server decides unlocks (stats, VIP,
// purchases); this UI renders the catalogue, equips what's unlocked
// and offers the coin price for what's buyable.
let cosmeticsLoadSeq = 0;
async function loadCosmetics() {
  const skinBox = $('skin-grid');
  const frameBox = $('frame-grid');
  if (!skinBox || !frameBox || !account) return;
  const seq = ++cosmeticsLoadSeq;
  // Fix 6: never sit on "Loading…" forever — if the fetch fails OR
  // takes too long, paint a retry button instead of the placeholder.
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 8000));
  const res = await Promise.race([apiGet('/api/profile/cosmetics'), timeout]);
  if (seq !== cosmeticsLoadSeq) return; // a newer load superseded this one
  if (!res || !res.ok || !res.data) {
    skinBox.innerHTML = '<p class="muted">Cosmetics unavailable right now. <button class="btn small" data-cos-retry>🔄 Retry</button></p>';
    frameBox.innerHTML = '';
    const b = skinBox.querySelector('[data-cos-retry]');
    if (b) b.onclick = () => loadCosmetics();
    return;
  }
  const paint = (box, items, kind) => {
    box.innerHTML = items.map((it) => `
      <div class="cosmetic-item ${it.equipped ? 'equipped' : ''} ${it.unlocked ? '' : 'locked'}" data-kind="${kind}" data-key="${it.key}">
        ${kind === 'skin'
          ? `<span class="cosmetic-swatch card back skin-${it.key}"><span>A</span></span>`
          : `<span class="cosmetic-swatch avatar av0${it.key !== 'none' ? ' frame-' + it.key : ''}"></span>`}
        <b>${esc(it.label)}</b>${it.rarity ? `<span class="rarity-chip rarity-${it.rarity}">${esc(it.rarityLabel || it.rarity)}</span>` : ''}
        <button class="wish-btn" data-wish="${kind}:${it.key}" title="উইশলিস্ট">${it.wishlisted ? '❤️' : '🤍'}</button>
        <span class="muted cosmetic-desc">${it.equipped ? '✓ পরা আছে' : it.unlocked ? esc(it.desc) : '🔒 ' + esc(it.desc)}</span>
        ${it.limited ? (it.available
          ? `<span class="limited-line">⏳ লিমিটেড — ${it.availableUntil ? Math.max(0, Math.ceil((it.availableUntil - Date.now()) / 86400000)) + ' দিন বাকি' : ''}</span>`
          : '<span class="limited-line">⏳ লিমিটেড অফার শেষ</span>') : ''}
        ${!it.unlocked && it.price && (!it.limited || it.available) ? `<button class="btn small primary" data-buy="${it.key}">🪙 ${it.price} দিয়ে কিনুন</button>` : ''}
        ${it.unlocked && !it.equipped ? `<button class="btn small" data-equip="${kind}:${it.key}">পরুন</button>` : ''}
        <button class="btn small" data-preview="${kind}:${it.key}">👀 প্রিভিউ</button>
      </div>`).join('');
    box.querySelectorAll('[data-wish]').forEach(b => {
      b.onclick = async () => {
        const [k, key] = b.dataset.wish.split(':');
        const wished = b.textContent.includes('❤️');
        const r = await apiPost('/api/profile/cosmetics/wishlist', { kind: k, key, wished: !wished });
        if (r.ok) { toast(wished ? '🤍 উইশলিস্ট থেকে সরানো হয়েছে' : '❤️ উইশলিস্টে যোগ হয়েছে — অফার এলে খবর পাবেন'); loadCosmetics(); }
        else toast((r.data && r.data.error) || 'Failed');
      };
    });
    box.querySelectorAll('[data-preview]').forEach(b => {
      b.onclick = () => { if (typeof fpComboPreview === 'function') fpComboPreview(b.dataset.preview); };
    });
    box.querySelectorAll('[data-equip]').forEach(b => {
      b.onclick = async () => {
        const [k, key] = b.dataset.equip.split(':');
        const patch = k === 'skin' ? { cardSkin: key } : { avatarFrame: key };
        const r = await apiPost('/api/profile/customize', patch);
        if (r.ok && r.data && r.data.profile) {
          account = r.data.profile;
          paintProfile();
          loadCosmetics();
          submitStats(); // the board shows the frame too
          toast('✨ সেভ হয়েছে!');
        } else toast((r.data && r.data.error) || 'Equip failed');
      };
    });
    box.querySelectorAll('[data-buy]').forEach(b => {
      b.onclick = async () => {
        const r = await apiPost('/api/profile/cosmetics/buy', { kind: 'skin', key: b.dataset.buy });
        if (r.ok && r.data) {
          setCoins(r.data.coins);
          toast('🎉 স্কিন কেনা হয়েছে! এবার পরুন।');
          loadCosmetics();
        } else toast((r.data && r.data.error) || 'Buy failed');
      };
    });
  };
  paint(skinBox, res.data.skins || [], 'skin');
  paint(frameBox, res.data.frames || [], 'frame');
  // Feature-picks: random-skin mode + theme-set status.
  const extras = $('cosmetic-extras');
  if (extras) {
    const sets = res.data.sets || [];
    extras.innerHTML = `
      <label class="set-row"><span class="field-label">🎲 র‍্যান্ডম স্কিন (প্রতি ম্যাচে এলোমেলো নিজের স্কিন)</span>
        <span class="switch"><input id="set-skin-random" type="checkbox" ${res.data.skinMode === 'random' ? 'checked' : ''}><span class="switch-track"></span></span>
      </label>
      ${sets.map(s => `<p class="muted">${s.active ? '✨' : s.complete ? '🔓' : '🔒'} <b>${esc(s.label)}</b> — ${s.active ? 'সেট বোনাস সক্রিয়: টেবিলে সোনালি আভা!' : s.complete ? 'স্কিন ও ফ্রেম দুটোই পরে ফেললেই সেট ইফেক্ট!' : 'গোল্ড স্কিন + গোল্ড ফ্রেম সংগ্রহ করুন'}</p>`).join('')}`;
    const sw = $('set-skin-random');
    if (sw) sw.onchange = async () => {
      const r = await apiPost('/api/profile/cosmetics/skin-mode', { mode: sw.checked ? 'random' : 'fixed' });
      if (r.ok) toast(sw.checked ? '🎲 র‍্যান্ডম স্কিন চালু — প্রতি ম্যাচে নতুন স্কিন!' : '🎲 র‍্যান্ডম স্কিন বন্ধ');
      else { sw.checked = !sw.checked; toast('Failed'); }
    };
  }
}

// ------------------------------------------------------------ sound & voice settings (Build 4)
function paintSoundSettings() {
  const p = $('set-sound-pack'); if (p) p.value = soundPack;
  const a = $('set-announcer'); if (a) a.value = annStyle;
  const l = $('set-ann-lang'); if (l) l.value = annLang;
  paintSoundBtn();
  paintMusicBtn();
}
document.querySelectorAll('#set-sound-pack, #set-announcer, #set-ann-lang').forEach(sel => {
  sel.addEventListener('change', () => {
    if (sel.id === 'set-sound-pack') {
      soundPack = sel.value;
      localStorage.setItem('uno-adda-sfx-pack', soundPack);
      sfx('ding');
    } else if (sel.id === 'set-announcer') {
      annStyle = sel.value;
      localStorage.setItem('uno-adda-ann-style', annStyle);
    } else if (sel.id === 'set-ann-lang') {
      annLang = sel.value;
      localStorage.setItem('uno-adda-ann-lang', annLang);
    }
    toast('🔊 সেটিং সেভ হয়েছে');
  });
});

// ------------------------------------------------------------ match replays (Build 4)
// The server stores the last 10 finished rounds (friend / live /
// tournament) as compact frames; the viewer steps through them —
// every hand face-up, the way the round actually unfolded.
let replayData = null;
let replayIdx = 0;
async function loadReplays() {
  const box = $('profile-replays');
  if (!box || !account) return;
  const res = await apiGet('/api/replays');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">Replays unavailable right now.</p>'; return; }
  const rows = res.data.replays || [];
  box.innerHTML = rows.length ? rows.map(r => `
    <div class="history-row"><span class="history-ic">${HISTORY_MODE_ICONS[r.mode] || '🎮'}</span>
      <span class="history-main"><b>${r.winnerName ? '🏆 ' + esc(r.winnerName) : 'Replay'}${r.starred ? ' ⭐' : ''}${r.comeback ? ' <span class="rarity-chip rarity-epic">কামব্যাক</span>' : ''}</b><span class="muted">${r.players.map(esc).join(' · ') || '—'}</span></span>
      <span class="history-side"><button class="btn small primary" data-replay="${r.id}">▶ Watch</button><span class="muted">${relTime(r.createdAt)}</span></span>
    </div>`).join('')
    : '<p class="muted">No replays yet — finish a friend or live match!</p>';
  box.querySelectorAll('[data-replay]').forEach(b => {
    b.onclick = () => openReplay(Number(b.dataset.replay));
  });
}
let replaySpeed = 1;
let replayTurning = -1;
let replayId = null;
async function openReplay(id) {
  const res = await apiGet('/api/replays/' + id);
  if (!res.ok || !res.data || !res.data.replay) return toast('Replay could not be loaded');
  replayData = res.data.replay;
  replayId = id;
  replayIdx = 0;
  replayTurning = -1;
  stopReplayPlay();
  $('replay-title').textContent = '🎬 ' + (HISTORY_MODE_ICONS[replayData.mode] || '') + ' Match Replay';
  $('replay-sub').textContent = (replayData.seats || []).map(s => s.name).join(' · ') +
    (replayData.winnerName ? ' — 🏆 ' + replayData.winnerName : '');
  $('replay-modal').classList.remove('hidden');
  paintReplayFrame();
  // Feature-picks: highlights + turning point + comeback flag.
  const hl = await apiGet('/api/replays/' + id + '/highlights');
  const hlBox = $('replay-highlights');
  if (hlBox) {
    if (hl.ok && hl.data) {
      replayTurning = hl.data.turningPoint;
      hlBox.innerHTML =
        (hl.data.comeback ? '<span class="hl-chip turning">🔥 সেরা কামব্যাক!</span>' : '') +
        (hl.data.highlights || []).map(h =>
          `<button class="hl-chip ${h.frame === replayTurning ? 'turning' : ''}" data-hl="${h.frame}">${esc(h.label)}</button>`).join('');
      hlBox.querySelectorAll('[data-hl]').forEach(b => {
        b.onclick = () => { stopReplayPlay(); replayIdx = Number(b.dataset.hl); paintReplayFrame(); };
      });
      paintReplayFrame();
    } else hlBox.innerHTML = '';
  }
}
function replayCardHtml(c) {
  return cardHtml({ id: 'rp', color: c.c, kind: c.k, value: c.v }, null);
}
function paintReplayFrame() {
  const stage = $('replay-stage');
  if (!replayData || !stage) return;
  const frames = replayData.frames || [];
  replayIdx = Math.max(0, Math.min(replayIdx, frames.length - 1));
  const f = frames[replayIdx];
  if (!f) { stage.innerHTML = '<p class="muted">No frames recorded.</p>'; return; }
  const seatName = (i) => (replayData.seats[i] && replayData.seats[i].name) || 'Player';
  const seatIds = Object.keys(f.hands);
  stage.innerHTML = `
    <div class="replay-top">
      <span class="muted">Top card</span>
      <div class="replay-pile">${replayCardHtml(f.top)}</div>
      <span class="replay-color" style="background:var(--${f.color || 'red'})">${f.color ? COLOR_NAMES[f.color] : '—'}</span>
      ${f.pending ? `<span class="replay-pending">+${f.pending} pending</span>` : ''}
      <span class="muted">${f.dir < 0 ? '⇋ reversed' : ''}</span>
    </div>
    ${seatIds.map((sid, i) => `
      <div class="replay-seat ${f.turn === sid ? 'turn' : ''}">
        <b>${esc(seatName(i))}${f.turn === sid ? ' ▶' : ''}</b>
        <div class="replay-hand">${(f.hands[sid] || []).map(replayCardHtml).join('')}</div>
      </div>`).join('')}`;
  $('replay-step').textContent = 'Step ' + (replayIdx + 1) + ' / ' + frames.length +
    (replayTurning === replayIdx ? ' · 🔄 টার্নিং পয়েন্ট' : '');
  $('btn-replay-play').textContent = Tick.has('replay') ? '⏸ Pause' : '▶ Play';
}
function stopReplayPlay() {
  Tick.unregister('replay');
  const b = $('btn-replay-play'); if (b) b.textContent = '▶ Play';
}
$('btn-replay-prev').onclick = () => { stopReplayPlay(); replayIdx--; paintReplayFrame(); };
$('btn-replay-next').onclick = () => { stopReplayPlay(); replayIdx++; paintReplayFrame(); };
function startReplayPlay() {
  stopReplayPlay();
  // Tick job, not a raw interval: stepping pauses while the tab is
  // hidden instead of advancing unseen in the background.
  Tick.register('replay', Math.round(900 / replaySpeed), () => {
    if (!replayData || replayIdx >= (replayData.frames || []).length - 1) { stopReplayPlay(); paintReplayFrame(); return; }
    replayIdx++;
    paintReplayFrame();
  });
}
$('btn-replay-play').onclick = () => {
  if (Tick.has('replay')) { stopReplayPlay(); paintReplayFrame(); return; }
  startReplayPlay();
  paintReplayFrame();
};
document.querySelectorAll('[data-speed]').forEach(b => {
  b.onclick = () => {
    replaySpeed = Number(b.dataset.speed) || 1;
    if (Tick.has('replay')) startReplayPlay();
    toast('🎬 রিপ্লে গতি: ' + replaySpeed + '×');
  };
});
$('btn-replay-bookmark').onclick = async () => {
  if (!replayId) return;
  const label = 'Step ' + (replayIdx + 1);
  const r = await apiPost('/api/replays/bookmarks', { replayId, frameIdx: replayIdx, label });
  toast(r.ok ? '🔖 বুকমার্ক যোগ হয়েছে' : 'Bookmark failed');
};
$('btn-replay-share').onclick = async () => {
  const pid = Number($('in-replay-share').value.trim());
  if (!pid || !replayId) return toast('Player ID দিন');
  const r = await apiPost('/api/replays/' + replayId + '/share', { playerId: pid });
  toast(r.ok ? '📤 রিপ্লে শেয়ার হয়েছে!' : ((r.data && r.data.error) || 'Share failed'));
};
$('btn-replay-close').onclick = () => { stopReplayPlay(); $('replay-modal').classList.add('hidden'); };

// ------------------------------------------------------------ coin gifting
let giftTarget = null;
async function openGiftModal(playerId, name) {
  giftTarget = { playerId, name };
  $('gift-to-line').innerHTML = '🎁 <b>' + esc(name || '') + '</b>-কে কয়েন পাঠান (শুধু বন্ধুদের, দিনে সর্বোচ্চ 500)';
  $('in-gift-amount').value = '';
  $('gift-modal').classList.remove('hidden');
  const res = await apiGet('/api/gift-coins');
  if (res.ok && res.data) {
    $('gift-remaining').textContent = Math.max(0, (res.data.cap || 500) - (res.data.sentToday || 0));
    $('gift-history').innerHTML = (res.data.transfers || []).length
      ? res.data.transfers.map(t => `<div class="gift-row"><span>${t.dir === 'out' ? '➡️' : '⬅️'} ${esc(t.name)}</span><span class="${t.dir === 'out' ? 'delta-neg' : 'delta-pos'}">${t.dir === 'out' ? '−' : '+'}${fmtCoins(t.amount)} 🪙</span><span class="muted">${relTime(t.createdAt)}</span></div>`).join('')
      : '<p class="muted">এখনো কোনো গিফট নেই।</p>';
  }
}
$('btn-gift-close').onclick = () => $('gift-modal').classList.add('hidden');
$('btn-gift-send').onclick = async () => {
  if (!giftTarget) return;
  const amount = Math.floor(Number($('in-gift-amount').value));
  if (!amount || amount < 1) return toast('সঠিক পরিমাণ দিন');
  if (!window.confirm(giftTarget.name + '-কে ' + amount + ' কয়েন পাঠাবেন?')) return;
  const res = await apiPost('/api/gift-coins', { playerId: giftTarget.playerId, amount });
  if (res.ok && res.data) {
    setCoins(res.data.coins);
    toast('🎁 ' + amount + ' কয়েন পাঠানো হয়েছে!');
    openGiftModal(giftTarget.playerId, giftTarget.name);
  } else {
    toast((res.data && res.data.error) || 'Gift failed');
  }
};

// ------------------------------------------------------------ share result card
// Canvas-rendered result card: downloaded as a PNG, or handed to the
// native share sheet when the platform supports file sharing.
function buildShareCard(info) {
  if (!info) return null;
  let canvas;
  try { canvas = document.createElement('canvas'); } catch { return null; }
  canvas.width = 900;
  canvas.height = 1100;
  let ctx = null;
  try { ctx = canvas.getContext('2d'); } catch { ctx = null; }
  if (!ctx) return null;
  // Trophy Podium (Design picks 5.4): matte black card, gold trim,
  // the winner on the top step of a drawn 2-1-3 podium.
  const grad = ctx.createLinearGradient(0, 0, 0, 1100);
  grad.addColorStop(0, '#18181b');
  grad.addColorStop(1, '#09090b');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 900, 1100);
  ctx.strokeStyle = '#d4af37';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.roundRect(30, 30, 840, 1040, 36);
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.fillStyle = '#f5d76e';
  ctx.font = '900 92px system-ui, sans-serif';
  ctx.fillText('UNO Adda', 450, 190);
  ctx.font = '700 44px system-ui, sans-serif';
  ctx.fillStyle = '#d4d4d8';
  ctx.fillText(info.modeLabel || '🎮 Match', 450, 275);
  ctx.font = '900 120px system-ui, sans-serif';
  ctx.fillText('🏆', 450, 445);
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 64px system-ui, sans-serif';
  ctx.fillText(String(info.winnerName || '—').slice(0, 18), 450, 555);
  ctx.font = '600 40px system-ui, sans-serif';
  ctx.fillStyle = '#a1a1aa';
  ctx.fillText(info.winnerIsMe ? 'আমি জিতেছি! 🎉' : 'রাউন্ড জিতেছে', 450, 615);
  ctx.font = '700 46px system-ui, sans-serif';
  ctx.fillStyle = '#e4e4e7';
  ctx.fillText((info.myName || 'আমি') + ' · স্কোর: ' + (info.myScore || 0), 450, 705);
  if (info.payout != null) {
    ctx.fillStyle = info.payout > 0 ? '#4ade80' : '#f87171';
    ctx.font = '800 52px system-ui, sans-serif';
    ctx.fillText(info.payout > 0 ? '🪙 +' + info.payout + ' কয়েন!' : '🪙 পট হেরেছি', 450, 790);
  } else if (info.matchWinnerName) {
    ctx.fillStyle = '#e4e4e7';
    ctx.font = '700 44px system-ui, sans-serif';
    ctx.fillText('ম্যাচ বিজয়ী: ' + String(info.matchWinnerName).slice(0, 18), 450, 790);
  }
  // the podium: silver step (2) left, gold step (1) centre, bronze (3) right
  const steps = [
    { x: 170, h: 110, fill: '#c0c0c8', label: '2' },
    { x: 360, h: 160, fill: '#d4af37', label: '1' },
    { x: 550, h: 80, fill: '#b0793c', label: '3' },
  ];
  ctx.font = '900 64px system-ui, sans-serif';
  for (const st of steps) {
    ctx.fillStyle = st.fill;
    ctx.beginPath();
    ctx.roundRect(st.x, 1010 - st.h, 180, st.h, 10);
    ctx.fill();
    ctx.fillStyle = 'rgba(0,0,0,.65)';
    ctx.fillText(st.label, st.x + 90, 1010 - st.h + 68);
  }
  ctx.fillStyle = '#a1a1aa';
  ctx.font = '500 28px system-ui, sans-serif';
  ctx.fillText('uno-adda.tanvir778.workers.dev', 450, 1048);
  return canvas;
}
function shareResult() {
  const canvas = buildShareCard(lastEndInfo);
  if (!canvas || !canvas.toBlob) { toast('এই ব্রাউজারে শেয়ার করা যাচ্ছে না'); return; }
  canvas.toBlob(async (blob) => {
    if (!blob) { toast('ছবি তৈরি করা যায়নি'); return; }
    const file = new File([blob], 'uno-adda-result.png', { type: 'image/png' });
    if (navigator.canShare && navigator.share && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'UNO Adda Result' }); return; } catch { /* cancelled — fall through to download */ }
    }
    try {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'uno-adda-result.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast('📥 রেজাল্ট কার্ড ডাউনলোড হয়েছে!');
    } catch { toast('ডাউনলোড করা যায়নি'); }
  }, 'image/png');
}
$('btn-share-result').onclick = shareResult;

// ------------------------------------------------------------ admin: promo codes
async function loadAdminPromos() {
  const box = $('admin-promos');
  if (!box) return;
  const res = await apiGet('/api/admin/promo');
  if (!res.ok || !res.data) { box.innerHTML = ''; return; }
  box.innerHTML = (res.data.promos || []).length
    ? res.data.promos.map(p => `<div class="promo-row"><b>${esc(p.code)}</b><span class="muted">🪙 ${p.amount} · ${p.uses}/${p.maxUses} used · ${p.expiresAt ? 'মেয়াদ ' + new Date(p.expiresAt).toLocaleDateString() : ''}</span></div>`).join('')
    : '<p class="muted">No promo codes yet.</p>';
}
const promoCreateBtn = $('btn-adm-promo-create');
if (promoCreateBtn) promoCreateBtn.onclick = async () => {
  const res = await apiPost('/api/admin/promo', {
    code: $('adm-p-code').value.trim(),
    amount: Number($('adm-p-amount').value),
    maxUses: Number($('adm-p-uses').value),
    expiresInDays: Number($('adm-p-days').value || 30),
  });
  if (res.ok) { toast('🎟️ Promo code তৈরি হয়েছে: ' + res.data.code); loadAdminPromos(); }
  else toast((res.data && res.data.error) || 'Promo create failed');
};

// ============================================================ Build 3: Competition & Social (client)
// Tournaments, ranked ladder, weekly/ELO boards, head-to-head, voice
// calls, clans, global chat, DMs, blocks, reports + admin surfaces.
let pendingSocial = null;      // { kind: 'h2h'|'call', playerId, name } — room created, invite unsent
let pendingAutoVoice = false;  // join voice automatically on the next lobby snapshot
let pendingTourneyCreate = null; // { code, tid, matchId } — join failed, create the bracket room
let dmPeer = null;             // { playerId, name } open DM thread
let dmTimer = null, gchatTimer = null, clanTimer = null;
let reportTarget = null;       // { playerId, name }

function build3OnSnapshot(msg) {
  if (pendingTourneyCreate && msg.room.code === pendingTourneyCreate.code) pendingTourneyCreate = null;
  if (pendingSocial && msg.room.status === 'waiting' && !msg.room.liveKind) {
    const me = msg.seats.find((s) => s.isYou);
    if (me && me.id === msg.room.hostSeatId) {
      const p = pendingSocial;
      pendingSocial = null;
      if (['revenge', 'honor', 'board', 'alliance', 'training'].includes(p.kind)) {
        fpChallengeRoomCode = msg.room.code;
      }
      // Feature-picks kinds ride the same room-then-notify flow.
      const endpoint = p.kind === 'call' ? '/api/call'
        : p.kind === 'revenge' ? '/api/challenges/revenge'
        : p.kind === 'honor' ? '/api/challenges/honor'
        : p.kind === 'board' ? '/api/challenges/board/accept'
        : p.kind === 'alliance' ? '/api/clans/alliance/friendly'
        : p.kind === 'training' ? '/api/help/training'
        : '/api/h2h/challenge';
      const payload = p.kind === 'board' ? { id: p.boardId, code: msg.room.code }
        : p.kind === 'alliance' ? { allianceId: p.allianceId, code: msg.room.code }
        : p.kind === 'training' ? { code: msg.room.code }
        : { playerId: p.playerId, code: msg.room.code };
      apiPost(endpoint, payload)
        .then((res) => {
          if (res.ok && res.data && res.data.autoDeclined) { toast('💤 তিনি এখন ব্যস্ত আছেন — আমন্ত্রণ পৌঁছায়নি'); return; }
          toast(res.ok
            ? (p.kind === 'call' ? '📞 কল পাঠানো হয়েছে — বন্ধু Join করলেই কথা হবে!'
              : p.kind === 'revenge' ? '😤 রিভেঞ্জ চ্যালেঞ্জ পাঠানো হয়েছে!'
              : p.kind === 'honor' ? '🎖️ সম্মানের চ্যালেঞ্জ পাঠানো হয়েছে!'
              : p.kind === 'board' ? '⚔️ চ্যালেঞ্জ গৃহীত — প্রতিপক্ষকে জানানো হয়েছে!'
              : p.kind === 'alliance' ? '🤝 জোটের ক্ল্যানকে ডাকা হয়েছে!'
              : p.kind === 'training' ? '🎓 প্রশিক্ষকদের ডাকা হয়েছে!'
              : '⚔️ চ্যালেঞ্জ পাঠানো হয়েছে!')
            : ((res.data && res.data.error) || 'পাঠানো যায়নি'));
        });
      if (p.kind === 'call') pendingAutoVoice = true;
    }
  }
  if (pendingAutoVoice && msg.room.status === 'waiting') {
    pendingAutoVoice = false;
    joinVoice();
  }
}

// Tournament rooms are created by whichever player arrives first: a
// join that finds no room falls back to creating it with the bracket
// context; a create that loses the race retries the join once.
function build3OnError(message) {
  if (!pendingTourneyCreate) return;
  if (/Room not found/.test(message)) {
    const p = pendingTourneyCreate;
    send({
      type: 'create_room', name: myName(), avatar: profile.avatar, session: sessionToken,
      mode: 'classic', maxSeats: 2, rules: { stacking: true, challenge: false, allWild: false, timerSec: 30 },
      tournament: { tid: p.tid, matchId: p.matchId },
    });
  } else if (/Leave this room first/.test(message)) {
    const p = pendingTourneyCreate;
    setTimeout(() => { if (pendingTourneyCreate === p) joinRoomWith(p.code, false); }, 800);
  }
}

function startSocialRoom(kind, playerId, name) {
  if (snap) { toast('আগে বর্তমান রুম থেকে বের হন'); return; }
  pendingSocial = { kind, playerId, name };
  routeCode = null;
  connect(() => send({
    type: 'create_room', name: myName(), avatar: profile.avatar, session: sessionToken,
    mode: 'classic', maxSeats: 2,
    rules: { stacking: true, challenge: false, allWild: false, timerSec: 30 },
  }));
}

// ------------------------------------------------------------ report + blocks
function openReport(playerId, name) {
  reportTarget = { playerId, name: name || '' };
  $('report-target-line').textContent = 'প্লেয়ার: ' + (name || ('ID ' + playerId));
  $('report-modal').classList.remove('hidden');
}
$('btn-report-close').onclick = () => $('report-modal').classList.add('hidden');
$('btn-report-send').onclick = async () => {
  if (!reportTarget) return;
  const res = await apiPost('/api/report', {
    playerId: reportTarget.playerId,
    reason: $('in-report-reason').value,
    detail: $('in-report-detail').value.trim(),
  });
  $('report-modal').classList.add('hidden');
  toast(res.ok ? '🚩 রিপোর্ট পাঠানো হয়েছে — অ্যাডমিন দেখবেন' : ((res.data && res.data.error) || 'Report failed'));
};

async function loadBlocks() {
  const box = $('profile-blocks');
  if (!box) return;
  const res = await apiGet('/api/blocks');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">লোড করা যায়নি।</p>'; return; }
  box.innerHTML = (res.data.blocks || []).length
    ? res.data.blocks.map((b) => `<div class="friend-row"><span class="friend-main"><b>${esc(b.name)}</b><span class="muted">ID ${b.playerId}</span></span><button class="btn small" data-unblock="${b.playerId}">Unblock</button></div>`).join('')
    : '<p class="muted">কাউকে ব্লক করেননি।</p>';
  box.querySelectorAll('[data-unblock]').forEach((b) => {
    b.onclick = async () => { await apiPost('/api/blocks/remove', { playerId: Number(b.dataset.unblock) }); toast('Unblocked'); loadBlocks(); };
  });
}

// ------------------------------------------------------------ ranked
async function loadRankedSummary() {
  const el = $('ranked-summary');
  if (!el) return;
  const res = await apiGet('/api/ranked/me');
  if (!res.ok || !res.data) { el.textContent = ''; return; }
  const d = res.data;
  el.innerHTML = 'আপনার ELO: <b>' + d.elo + '</b> · ' + esc(d.tierLabel) + ' · এই সিজনে পয়েন্ট: <b>' + d.seasonPoints + '</b> (' + d.seasonWins + ' জয় / ' + d.seasonGames + ' ম্যাচ)';
  loadRankedExtras();
}
// Feature-picks: peak rating, tier rewards, friends league, rating
// history with explanations, top-tier live spectate.
async function loadRankedExtras() {
  const box = $('ranked-extras');
  if (!box || !account) return;
  const [hist, friends, spec] = await Promise.all([
    apiGet('/api/ranked/history'), apiGet('/api/ranked/friends'), apiGet('/api/ranked/spectate'),
  ]);
  const peak = hist.ok && hist.data ? hist.data.peakElo : (account.peakElo || account.elo || 1000);
  const histRows = hist.ok && hist.data ? hist.data.history || [] : [];
  const league = friends.ok && friends.data ? friends.data.league || [] : [];
  const matches = spec.ok && spec.data ? spec.data.matches || [] : [];
  box.innerHTML = `
    <p class="muted">👑 সর্বোচ্চ রেটিং (সবসময়ের): <b>${peak}</b></p>
    <button id="btn-tier-claim" class="btn small primary">🎁 টায়ার পুরস্কার নিন</button>
    <button id="btn-season-cert" class="btn small">🏅 সিজন সার্টিফিকেট</button>
    ${league.length ? `<h4 class="profile-h">👥 বন্ধুদের র‍্যাংক লিগ</h4>` + league.map(r => `
      <div class="friend-row"><span class="friend-main"><b>${r.rank}. ${esc(r.name)}${r.me ? ' (আপনি)' : ''}</b>
        <span class="muted">${ELO_TIER_LABELS[r.tier] || r.tier} · ELO ${r.elo} · ${r.points} পয়েন্ট</span></span></div>`).join('') : ''}
    ${matches.length ? `<h4 class="profile-h">👀 টপ টায়ারের লাইভ ম্যাচ</h4>` + matches.map(m => `
      <div class="friend-row"><span class="friend-main"><b>${m.players.map(p => esc(p.name)).join(' vs ')}</b>
        <span class="muted">${m.players.map(p => (ELO_TIER_LABELS[p.tier] || p.tier) + ' ' + p.elo).join(' · ')}</span></span>
        <button class="btn small primary" data-spectate="${m.code}">👀 Watch</button></div>`).join('') : ''}
    ${histRows.length ? `<h4 class="profile-h">📊 রেটিং বদলের ইতিহাস</h4>` + histRows.slice(0, 8).map(h => `
      <div class="history-row"><span class="history-ic">${h.won ? '🏆' : '💔'}</span>
        <span class="history-main"><b class="${h.delta >= 0 ? 'delta-pos' : 'delta-neg'}">${h.delta >= 0 ? '+' : ''}${h.delta}</b>
        <span class="muted">${esc(h.why)}</span></span>
        <span class="history-side"><span class="muted">${relTime(h.createdAt)}</span></span></div>`).join('') : ''}
    <div id="ranked-h2h-box"></div>`;
  const claimBtn = $('btn-tier-claim');
  if (claimBtn) claimBtn.onclick = async () => {
    const r = await apiPost('/api/ranked/tier-claim', {});
    if (r.ok && r.data) { setCoins(r.data.coins); toast('🎁 টায়ার পুরস্কার: +' + r.data.reward + ' কয়েন!'); }
    else toast((r.data && r.data.error) || 'কোনো পুরস্কার বাকি নেই');
  };
  const certBtn = $('btn-season-cert');
  if (certBtn) certBtn.onclick = () => {
    // Season certificate: reuse the share-card renderer with the
    // season identity (shareResult reads lastEndInfo).
    const prev = lastEndInfo;
    lastEndInfo = {
      winnerName: account.name,
      winnerIsMe: true,
      modeLabel: '🏅 সিজন সার্টিফিকেট · ' + (ELO_TIER_LABELS[account.tier] || account.tier),
      myName: account.name,
      myScore: peak,
      roundPoints: 0,
      payout: null,
      bet: 0,
      matchWinnerName: account.name,
      when: Date.now(),
    };
    shareResult();
    lastEndInfo = prev;
  };
  box.querySelectorAll('[data-spectate]').forEach(b => {
    b.onclick = () => joinRoomWith(b.dataset.spectate, true);
  });
  const h2hRes = await apiGet('/api/ranked/h2h');
  const h2hBox = $('ranked-h2h-box');
  if (h2hBox && h2hRes.ok && h2hRes.data && h2hRes.data.records.length) {
    h2hBox.innerHTML = '<h4 class="profile-h">⚔️ র‍্যাংকড মুখোমুখি রেকর্ড</h4>' + h2hRes.data.records.map(r => `
      <div class="friend-row"><span class="friend-main tap-profile" data-profile="${r.playerId}"><b>${esc(r.name)}</b>
        <span class="muted">র‍্যাংকড H2H ${r.w}–${r.l}</span></span></div>`).join('');
    h2hBox.querySelectorAll('[data-profile]').forEach(el => { el.onclick = () => openPlayerProfile(Number(el.dataset.profile)); });
  }
}
$('btn-ranked').onclick = () => openMode('quick');
$('btn-ranked-find').onclick = () => startLiveSearch('ranked', null, 2);

// ------------------------------------------------------------ division
// The Division screen: my badge + phase progress (points target or
// rating + live rank), the 15-day season countdown, last season's
// summary, and the Div 3+ live ranking (rows tap through to the
// player card, like every other board).
function divisionSeasonText(msLeft) {
  const totalMin = Math.max(0, Math.round(msLeft / 60000));
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  return d > 0 ? d + ' দিন ' + h + ' ঘণ্টা' : h > 0 ? h + ' ঘণ্টা ' + m + ' মিনিট' : m + ' মিনিট';
}
async function loadDivision() {
  const phaseEl = $('division-phase-line');
  if (phaseEl) phaseEl.textContent = 'লোড হচ্ছে…';
  const res = await apiGet('/api/division/me');
  if (!res.ok || !res.data || !res.data.me) {
    if (phaseEl) phaseEl.textContent = 'লোড করা যায়নি — আবার চেষ্টা করুন';
    return;
  }
  const d = res.data.me;
  const badgeNum = document.querySelector('#division-badge .division-badge-num');
  if (badgeNum) badgeNum.textContent = d.division;
  $('division-badge').classList.toggle('badge-rating', d.phase === 'rating');
  if (window.FX) {
    window.FX.playFx('seasonbanner');
    window.FX.playFx(d.division === 1 ? 'divisionGold' : d.division === 2 ? 'divisionSilver' : 'divisionBronze');
  }
  if (d.phase === 'rating') {
    phaseEl.innerHTML = 'রেটিং ধাপ · রেটিং <b>' + d.rating + '</b>' +
      (d.rank ? ' · লাইভ র‍্যাংক <b>#' + d.rank + '</b>' : '') +
      (d.division === 3 ? ' · 1500 হলেই Division 2!' : d.division === 2 ? ' · 1800 হলেই Division 1!' : ' · সেরা ডিভিশন!');
  } else {
    phaseEl.innerHTML = 'পয়েন্ট ধাপ · টার্গেট <b>' + d.target + ' পয়েন্ট</b> (' + d.matchCap + ' ম্যাচে)';
  }
  $('division-season-line').textContent = 'সিজন ' + d.seasonId + ' · শেষ হতে বাকি ' + divisionSeasonText(d.seasonMsLeft);
  const fill = $('division-progress-fill');
  const line = $('division-progress-line');
  if (d.phase === 'rating') {
    const lo = d.division === 3 ? 1200 : d.division === 2 ? 1500 : 1800;
    const hi = d.division === 3 ? 1500 : d.division === 2 ? 1800 : 2100;
    const pct = d.division === 1 ? 100 : Math.max(0, Math.min(100, Math.round(((d.rating - lo) / (hi - lo)) * 100)));
    if (fill) fill.style.width = pct + '%';
    if (line) line.textContent = 'রেটিং ' + d.rating + ' · ফ্লোর 1200' + (d.rank ? ' · আপনি এখন #' + d.rank : '');
  } else {
    const pct = Math.max(0, Math.min(100, Math.round((d.points / d.target) * 100)));
    if (fill) fill.style.width = pct + '%';
    if (line) line.textContent = 'পয়েন্ট ' + d.points + ' / ' + d.target + ' · ম্যাচ খেলেছেন ' + d.matchesPlayed + ' / ' + d.matchCap + ' · বাকি ' + d.matchesLeft + ' ম্যাচ';
  }
  const last = $('division-last');
  const ls = res.data.lastSeason;
  if (last) {
    if (ls) {
      last.textContent = 'গত সিজন: Division ' + ls.division + ' · র‍্যাংক #' + ls.rank + ' · পুরস্কার +' + ls.prize + ' 🪙';
      last.classList.remove('hidden');
    } else {
      last.classList.add('hidden');
    }
  }
  loadDivisionRankings();
}
async function loadDivisionRankings() {
  const box = $('division-rankings');
  if (!box) return;
  const res = await apiGet('/api/division/rankings');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">লোড করা যায়নি।</p>'; return; }
  const rows = res.data.rankings || [];
  box.innerHTML = rows.length
    ? rows.map((r) => boardRowHtml(r, '#' + r.rank, {
        right: '<span class="elo-chip">Div ' + r.division + '</span><span class="board-wins">' + r.rating + ' রেটিং</span>',
      })).join('')
    : '<p class="muted">এখনো কেউ Division 3-তে ওঠেনি — প্রথম হোন! 👑</p>';
  wireBoardTaps(box);
}
$('btn-division-find').onclick = () => startLiveSearch('division', null, 2);

// ------------------------------------------------------------ board tabs (weekly / ELO)
document.querySelectorAll('.board-tab').forEach((t) => {
  t.onclick = () => {
    boardTab = t.dataset.btab;
    document.querySelectorAll('.board-tab').forEach((x) => x.classList.toggle('active', x === t));
    $('board-rows').classList.toggle('hidden', boardTab !== 'all');
    $('board-weekly').classList.toggle('hidden', boardTab !== 'weekly');
    $('board-elo').classList.toggle('hidden', boardTab !== 'elo');
    paintBoardChrome(boardTab);
    applyBoardListFilter();
    if (boardTab === 'weekly') loadWeeklyBoard();
    if (boardTab === 'elo') loadEloBoard();
  };
});
async function loadWeeklyBoard() {
  const box = $('board-weekly');
  box.innerHTML = '<p class="muted">Loading…</p>';
  const res = await apiGet('/api/weekly-top');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">লোড করা যায়নি।</p>'; return; }
  const row = (e, i, val) => boardRowHtml(e, i + 1, { right: `<span class="board-wins">${val}</span>` });
  box.innerHTML =
    '<h4 class="profile-h">🏅 এই সপ্তাহের জয় (সোম–রবি, ঢাকা)</h4>' +
    ((res.data.byWins || []).length ? res.data.byWins.map((e, i) => row(e, i, e.wins + ' wins')).join('') : '<p class="muted">এই সপ্তাহে এখনো কেউ জেতেনি।</p>') +
    '<h4 class="profile-h">🪙 এই সপ্তাহের আয়</h4>' +
    ((res.data.byCoins || []).length ? res.data.byCoins.map((e, i) => row(e, i, fmtExact(e.coins) + ' 🪙')).join('') : '<p class="muted">এখনো কোনো আয় নেই।</p>');
  wireBoardTaps(box);
  applyBoardListFilter();
}
async function loadEloBoard() {
  const box = $('board-elo');
  box.innerHTML = '<p class="muted">Loading…</p>';
  const res = await apiGet('/api/elo-top');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">লোড করা যায়নি।</p>'; return; }
  box.innerHTML = (res.data.top || []).length
    ? res.data.top.map((e, i) => boardRowHtml(e, i + 1, { right: `<span class="elo-chip tier-${e.tier}">${ELO_TIER_LABELS[e.tier] || e.tier}</span><span class="board-wins">${e.elo} ELO</span>` })).join('')
    : '<p class="muted">এখনো কোনো রেটিং নেই।</p>';
  wireBoardTaps(box);
  applyBoardListFilter();
}

// ------------------------------------------------------------ tournaments
$('btn-tourney').onclick = () => openTournaments();
$('btn-tourney-close').onclick = () => { $('tourney-modal').classList.add('hidden'); $('tourney-detail').classList.add('hidden'); $('tourney-list').classList.remove('hidden'); };
async function openTournaments() {
  $('tourney-modal').classList.remove('hidden');
  $('tourney-detail').classList.add('hidden');
  $('tourney-list').classList.remove('hidden');
  const box = $('tourney-list');
  box.innerHTML = '<p class="muted">Loading…</p>';
  const res = await apiGet('/api/tournaments');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">লোড করা যায়নি।</p>'; return; }
  const ts = res.data.tournaments || [];
  box.innerHTML = ts.length ? ts.map((t) => `
    <div class="tourney-row">
      <span class="grow"><b>${esc(t.name)}</b><br><span class="muted">${t.status === 'open' ? '🟢 রেজিস্ট্রেশন চলছে' : t.status === 'running' ? '▶️ চলছে' : t.status === 'done' ? '🏁 শেষ' : 'বাতিল'} · 👥 ${t.entryCount}/${t.maxPlayers} · এন্ট্রি ${t.stake ? fmtCoins(t.stake) + ' 🪙' : 'ফ্রি'}${t.pot ? ' · পট ' + fmtCoins(t.pot) : ''}${t.champion ? ' · 👑 ' + esc(t.champion.name) : ''}<br>শুরু: ${new Date(t.startsAt).toLocaleString()}</span></span>
      <button class="btn small primary" data-tourney-view="${t.id}">দেখুন</button>
      ${t.status === 'open' && !t.mine ? `<button class="btn small" data-tourney-join="${t.id}">Register</button>` : ''}
      ${t.status === 'open' && t.mine ? `<button class="btn small danger" data-tourney-leave="${t.id}">Withdraw</button>` : ''}
    </div>`).join('')
    : '<p class="muted">এখন কোনো টুর্নামেন্ট নেই — অ্যাডমিন নতুন টুর্নামেন্ট দিলে এখানে দেখা যাবে।</p>';
  box.querySelectorAll('[data-tourney-view]').forEach((b) => { b.onclick = () => openTourneyDetail(Number(b.dataset.tourneyView)); });
  box.querySelectorAll('[data-tourney-join]').forEach((b) => {
    b.onclick = async () => {
      const r = await apiPost('/api/tournaments/' + b.dataset.tourneyJoin + '/register', {});
      if (r.ok) { if (r.data && r.data.coins != null) setCoins(r.data.coins); toast('🏆 রেজিস্টার হয়েছে!'); }
      else toast((r.data && r.data.error) || 'Register failed');
      openTournaments();
    };
  });
  box.querySelectorAll('[data-tourney-leave]').forEach((b) => {
    b.onclick = async () => {
      const r = await apiPost('/api/tournaments/' + b.dataset.tourneyLeave + '/withdraw', {});
      if (r.ok) { if (r.data && r.data.coins != null) setCoins(r.data.coins); toast('Withdrawn — ফি ফেরত পেয়েছেন'); }
      else toast((r.data && r.data.error) || 'Withdraw failed');
      openTournaments();
    };
  });
}
async function openTourneyDetail(id) {
  const box = $('tourney-detail');
  box.classList.remove('hidden');
  $('tourney-list').classList.add('hidden');
  box.innerHTML = '<p class="muted">Loading…</p>';
  const res = await apiGet('/api/tournaments/' + id);
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">লোড করা যায়নি।</p>'; return; }
  const t = res.data.tournament;
  const rounds = {};
  for (const m of t.matches || []) { (rounds[m.round] = rounds[m.round] || []).push(m); }
  const roundName = (r, total) => (r === total ? '🏁 Final' : r === total - 1 ? 'Semifinal' : 'Round ' + r);
  const totalRounds = Math.max(0, ...Object.keys(rounds).map(Number));
  box.innerHTML = `
    <button class="btn small" id="btn-tourney-back">‹ সব টুর্নামেন্ট</button>
    <h4 class="profile-h">${esc(t.name)}</h4>
    <p class="muted">${t.status} · 👥 ${t.entryCount}/${t.maxPlayers} · পট ${fmtCoins(t.pot)} 🪙${t.champion ? ' · 👑 চ্যাম্পিয়ন: <b>' + esc(t.champion.name) + '</b>' : ''}</p>
    <p class="muted">খেলোয়াড়: ${(t.entries || []).map((e) => esc(e.name)).join(', ') || '—'}</p>
    ${Object.keys(rounds).sort().map((r) => `
      <div class="bracket-round">${roundName(Number(r), totalRounds)}</div>
      ${rounds[r].map((m) => `
        <div class="bracket-match">
          <span class="${m.winner && m.p1 && m.winner.playerId === m.p1.playerId ? 'winner-name' : ''}">${m.p1 ? esc(m.p1.name) : 'TBD'}</span>
          <span class="vs">vs</span>
          <span class="${m.winner && m.p2 && m.winner.playerId === m.p2.playerId ? 'winner-name' : ''}">${m.p2 ? esc(m.p2.name) : 'TBD'}</span>
          ${m.state === 'done' ? '<span class="muted">✓ শেষ</span>' : m.state === 'ready' ? '<span class="muted">রুম ' + esc(m.roomCode || '') + '</span>' : '<span class="muted">অপেক্ষায়</span>'}
          ${m.mine && m.state === 'ready' ? `<button class="btn small primary" data-tourney-play="${m.id}" data-room="${esc(m.roomCode || '')}">▶ খেলুন</button>` : ''}
        </div>`).join('')}
    `).join('') || '<p class="muted">ব্র্যাকেট এখনো তৈরি হয়নি — টুর্নামেন্ট শুরুর সময় হলে অটো তৈরি হবে।</p>'}`;
  $('btn-tourney-back').onclick = () => openTournaments();
  box.querySelectorAll('[data-tourney-play]').forEach((b) => {
    b.onclick = () => {
      if (snap) { toast('আগে বর্তমান রুম থেকে বের হন'); return; }
      pendingTourneyCreate = { code: b.dataset.room, tid: t.id, matchId: Number(b.dataset.tourneyPlay) };
      $('tourney-modal').classList.add('hidden');
      joinRoomWith(b.dataset.room, false);
    };
  });
}

// ------------------------------------------------------------ clans
$('btn-clan').onclick = () => openClan();
$('btn-clan-close').onclick = () => { $('clan-modal').classList.add('hidden'); if (clanTimer) { Pollers.stop(clanTimer); clanTimer = null; } };
async function openClan() {
  $('clan-modal').classList.remove('hidden');
  if (window.FX) window.FX.playFx('clanCrown'); // emblem key — map from the clan's stored emblem once refreshClan() returns it
  await refreshClan();
  if (clanTimer) Pollers.stop(clanTimer);
  // v5.26.3 MEMORY — modal poller: pauses while the tab is hidden.
  // v5.26.9 fix #5: 4 s -> 10 s (only runs while the clan modal is open).
  clanTimer = Pollers.register('clan', () => {
    if ($('clan-modal').classList.contains('hidden')) return;
    const inp = $('in-clan-chat');
    if (inp && (document.activeElement === inp || inp.value)) return; // never wipe a half-typed message
    refreshClanMine();
  }, 10000, 'pause-hidden');
}
async function refreshClan() {
  const res = await apiGet('/api/clans');
  const top = $('clan-top');
  if (res.ok && res.data) {
    top.innerHTML = (res.data.top || []).length
      ? res.data.top.map((c, i) => `<div class="clan-row"><span class="grow"><b>${i + 1}. ${esc(c.name)}</b> [${esc(c.tag)}]<br><span class="muted">👥 ${c.members} · 🏆 ${c.wins} জয়</span></span>${!res.data.mine ? `<button class="btn small primary" data-clan-join="${c.id}">Join</button>` : ''}</div>`).join('')
      : '<p class="muted">এখনো কোনো ক্ল্যান নেই — প্রথমটা বানান!</p>';
    top.querySelectorAll('[data-clan-join]').forEach((b) => {
      b.onclick = async () => {
        const r = await apiPost('/api/clans/join', { clanId: Number(b.dataset.clanJoin) });
        toast(r.ok ? '🏰 ক্ল্যানে যোগ দিয়েছেন!' : ((r.data && r.data.error) || 'Join failed'));
        refreshClan();
      };
    });
    $('clan-create-box').classList.toggle('hidden', !!res.data.mine);
  }
  await refreshClanMine();
}
async function refreshClanMine() {
  const box = $('clan-mine');
  if (!box || $('clan-modal').classList.contains('hidden')) return;
  const res = await apiGet('/api/clans/mine');
  if (!res.ok || !res.data) return;
  const c = res.data.clan;
  if (!c) {
    box.innerHTML = '<p class="muted">আপনি কোনো ক্ল্যানে নেই — নিচে থেকে বানান বা Join করুন।</p>';
    const ex = $('clan-extra'); if (ex) ex.innerHTML = '';
    return;
  }
  box.innerHTML = `
    <div class="clan-row"><span class="grow"><b>${esc(c.name)}</b> [${esc(c.tag)}]<br><span class="muted">মোট জয়: ${c.totalWins} · সদস্য: ${c.members.length}</span></span>
    <button class="btn small danger" id="btn-clan-leave">Leave</button></div>
    <div>${c.members.map((m) => `<div class="friend-row"><span class="friend-main tap-profile" data-profile="${m.playerId}"><b>${esc(m.name)}</b> <span class="online-dot ${m.online ? 'on' : ''}"></span><span class="muted">${m.wins} জয়${m.leader ? ' · 👑 লিডার' : ''}</span></span></div>`).join('')}</div>
    <h4 class="profile-h">💬 ক্ল্যান চ্যাট</h4>
    <div id="clan-chat-msgs" class="chatlog">${(c.chat || []).map((m) => `<div class="chat-line ${m.mine ? 'mine' : ''}"><b>${esc(m.name)}</b>${esc(m.text)}</div>`).join('') || '<p class="muted">এখনো কোনো মেসেজ নেই।</p>'}</div>
    <div class="join-row big">
      <input id="in-clan-chat" type="text" maxlength="300" placeholder="ক্ল্যানে লিখুন…" autocomplete="off">
      <button id="btn-clan-chat-send" class="btn primary">Send</button>
    </div>`;
  box.querySelectorAll('[data-profile]').forEach(el => { el.onclick = () => openPlayerProfile(Number(el.dataset.profile)); });
  $('btn-clan-leave').onclick = async () => {
    const r = await apiPost('/api/clans/leave', {});
    toast(r.ok ? 'ক্ল্যান ছেড়েছেন' : ((r.data && r.data.error) || 'Failed'));
    refreshClan();
  };
  if (typeof fpRenderClanExtra === 'function') fpRenderClanExtra();
  $('btn-clan-chat-send').onclick = () => sendClanChat();
  $('in-clan-chat').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendClanChat(); });
  const log = $('clan-chat-msgs');
  if (log) log.scrollTop = log.scrollHeight;
}
async function sendClanChat() {
  const inp = $('in-clan-chat');
  const text = inp.value.trim();
  if (!text) return;
  const res = await apiPost('/api/clans/chat', { text });
  if (res.ok) { inp.value = ''; refreshClanMine(); }
  else toast((res.data && res.data.error) || 'Send failed');
}
$('btn-clan-create').onclick = async () => {
  const res = await apiPost('/api/clans', { name: $('in-clan-name').value.trim(), tag: $('in-clan-tag').value.trim() });
  if (res.ok) { toast('🏰 ক্ল্যান তৈরি হয়েছে!'); refreshClan(); }
  else toast((res.data && res.data.error) || 'Create failed');
};

// ------------------------------------------------------------ global chat
$('btn-gchat').onclick = () => openGchat();
$('btn-gchat-close').onclick = () => { $('gchat-modal').classList.add('hidden'); if (gchatTimer) { Pollers.stop(gchatTimer); gchatTimer = null; } };
async function openGchat() {
  $('gchat-modal').classList.remove('hidden');
  await loadGchat();
  if (gchatTimer) Pollers.stop(gchatTimer);
  // v5.26.3 MEMORY — modal poller: pauses while the tab is hidden.
  gchatTimer = Pollers.register('gchat', () => { if (!$('gchat-modal').classList.contains('hidden')) loadGchat(); }, 10000, 'pause-hidden');
}
async function loadGchat() {
  const res = await apiGet('/api/chat/global');
  if (!res.ok || !res.data) return;
  const box = $('gchat-msgs');
  box.innerHTML = (res.data.messages || []).length
    ? res.data.messages.map((m) => `<div class="chat-line ${account && m.playerId === account.playerId ? 'mine' : ''}"><b${m.playerId ? ` class="tap-profile" data-profile="${m.playerId}"` : ''}>${esc(m.name)}</b>${esc(m.text)}<span class="chat-time">${new Date(m.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span></div>`).join('')
    : '<p class="muted">এখনো কোনো মেসেজ নেই — প্রথমটা লিখুন!</p>';
  box.querySelectorAll('[data-profile]').forEach(el => { el.onclick = () => openPlayerProfile(Number(el.dataset.profile)); });
  box.scrollTop = box.scrollHeight;
}
async function sendGchat() {
  const inp = $('in-gchat');
  const text = inp.value.trim();
  if (!text) return;
  const res = await apiPost('/api/chat/global', { text });
  if (res.ok) { inp.value = ''; loadGchat(); }
  else if (res.status === 429) toast('⏳ স্লো-মোড: কয়েক সেকেন্ড পরে আবার লিখুন');
  else toast((res.data && res.data.error) || 'Send failed');
}
$('btn-gchat-send').onclick = sendGchat;
$('in-gchat').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendGchat(); });

// ------------------------------------------------------------ direct messages
$('btn-dm').onclick = () => openDm();
$('btn-dm-close').onclick = () => { $('dm-modal').classList.add('hidden'); if (dmTimer) { Pollers.stop(dmTimer); dmTimer = null; } };
$('btn-dm-back').onclick = () => { dmPeer = null; $('dm-thread').classList.add('hidden'); $('dm-threads').classList.remove('hidden'); openDm(); };
async function refreshDmBadge() {
  const res = await apiGet('/api/dm/unread-count');
  const badge = $('dm-badge');
  if (!badge) return;
  const n = res.ok && res.data ? res.data.count : 0;
  badge.textContent = n;
  badge.classList.toggle('hidden', !n);
}
async function openDm() {
  $('dm-modal').classList.remove('hidden');
  $('dm-thread').classList.add('hidden');
  $('dm-threads').classList.remove('hidden');
  const box = $('dm-threads');
  box.innerHTML = '<p class="muted">Loading…</p>';
  const res = await apiGet('/api/dm');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">লোড করা যায়নি।</p>'; return; }
  box.innerHTML = (res.data.threads || []).length
    ? res.data.threads.map((t) => `<div class="dm-row"><span class="grow tap-profile" data-profile="${t.playerId}"><b>${esc(t.name)}</b>${t.unread ? `<span class="dm-unread">${t.unread}</span>` : ''}<br><span class="muted">${t.mine ? 'আপনি: ' : ''}${esc(t.lastText)}</span></span><button class="btn small primary" data-dm-open="${t.playerId}" data-dm-name="${esc(t.name)}">খুলুন</button></div>`).join('')
    : '<p class="muted">এখনো কোনো মেসেজ নেই — Friends থেকে 💬 চাপ দিয়ে শুরু করুন।</p>';
  box.querySelectorAll('[data-profile]').forEach(el => { el.onclick = () => openPlayerProfile(Number(el.dataset.profile)); });
  box.querySelectorAll('[data-dm-open]').forEach((b) => { b.onclick = () => openDmThread(Number(b.dataset.dmOpen), b.dataset.dmName); });
  refreshDmBadge();
}
async function openDmThread(playerId, name) {
  dmPeer = { playerId, name: name || '' };
  $('dm-modal').classList.remove('hidden');
  $('dm-threads').classList.add('hidden');
  $('dm-thread').classList.remove('hidden');
  $('dm-with').textContent = '💬 ' + (name || ('ID ' + playerId));
  await loadDmThread();
  if (dmTimer) Pollers.stop(dmTimer);
  // v5.26.3 MEMORY — modal poller: pauses while the tab is hidden.
  dmTimer = Pollers.register('dm-thread', () => { if (dmPeer && !$('dm-modal').classList.contains('hidden')) loadDmThread(); }, 10000, 'pause-hidden');
}
async function loadDmThread() {
  if (!dmPeer) return;
  const res = await apiGet('/api/dm/thread?playerId=' + dmPeer.playerId);
  if (!res.ok || !res.data) return;
  if (res.data.with && res.data.with.name) $('dm-with').textContent = '💬 ' + res.data.with.name;
  const box = $('dm-msgs');
  box.innerHTML = (res.data.messages || []).length
    ? res.data.messages.map((m) => `<div class="chat-line ${m.mine ? 'mine' : ''}">${esc(m.text)}<span class="chat-time">${new Date(m.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span></div>`).join('')
    : '<p class="muted">এখনো কোনো মেসেজ নেই।</p>';
  box.scrollTop = box.scrollHeight;
  refreshDmBadge();
}
async function sendDm() {
  if (!dmPeer) return;
  const inp = $('in-dm');
  const text = inp.value.trim();
  if (!text) return;
  const res = await apiPost('/api/dm', { playerId: dmPeer.playerId, text });
  if (res.ok) { inp.value = ''; loadDmThread(); }
  else toast((res.data && res.data.error) || 'Send failed');
}
$('btn-dm-send').onclick = sendDm;
$('in-dm').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendDm(); });
// v5.26.3 MEMORY — was a raw 30s interval; the badge can wait for the lobby.
Pollers.register('dm-badge', () => { if (account) refreshDmBadge(); }, 60000, 'pause-hidden-ingame');

// ------------------------------------------------------------ notify-hub
// (H) In-game DM popup: a friend's message arriving mid-match slides
// a small card in at the TOP of the game screen — sender, text, an
// inline reply box and a ✕. It is NOT a game-event toast (those stay
// banned): it carries a real conversation and its own reply control.
// Pointer events land only on the card; the table stays playable.
const dmPopSeen = new Map();
let dmPopPeer = null;
let dmPopHideTimer = null;
// v5.26.3 resume: DM popups must never cover the table mid-match.
// While inGame, new DMs are QUEUED (latest per sender) and shown only
// once the player leaves the table. dmPopShow itself stays a direct
// show (used by the notify-hub surface) — the queue lives in the poll.
let dmQueued = [];
function dmIsInGame() { const v = $('view-game'); return !!(v && !v.classList.contains('hidden')); }
function dmQueuePop(thread) {
  const i = dmQueued.findIndex(t => t.playerId === thread.playerId);
  if (i >= 0) dmQueued[i] = thread; else dmQueued.push(thread);
}
function flushDmQueue() {
  if (dmIsInGame()) return false;
  const t = dmQueued.shift();
  if (!t) return false;
  dmPopShow(t);
  return true;
}
function dmPopHide() {
  const pop = $('dm-pop');
  if (pop) pop.classList.add('hidden');
  dmPopPeer = null;
  if (dmPopHideTimer) { clearTimeout(dmPopHideTimer); dmPopHideTimer = null; }
}
function dmPopShow(thread) {
  const pop = $('dm-pop');
  if (!pop) return;
  dmPopPeer = { playerId: thread.playerId, name: thread.name };
  $('dm-pop-name').textContent = '💬 ' + thread.name;
  $('dm-pop-text').textContent = thread.lastText || '';
  pop.classList.remove('hidden');
  if (dmPopHideTimer) clearTimeout(dmPopHideTimer);
  dmPopHideTimer = setTimeout(dmPopHide, 10000);
}
async function dmPopMarkRead(playerId) {
  await apiGet('/api/dm/thread?playerId=' + playerId);
  refreshDmBadge();
}
async function dmPopPoll() {
  if (!account || !sessionToken) return;
  const res = await apiGet('/api/dm');
  if (!res.ok || !res.data) return;
  const inGame = dmIsInGame();
  const dmOpen = !$('dm-modal').classList.contains('hidden');
  for (const t of res.data.threads || []) {
    const prev = dmPopSeen.get(t.playerId) || 0;
    const isNew = (t.lastAt || 0) > prev && t.unread > 0 && !t.mine;
    dmPopSeen.set(t.playerId, Math.max(prev, t.lastAt || 0));
    // In-game: queue, never pop over the table. Out of game: show now.
    if (isNew && !dmOpen) { if (inGame) dmQueuePop(t); else dmPopShow(t); }
  }
  // Leaving the table flushes the queue (one pop per poll tick — the
  // 10s auto-hide + next tick deliver the rest). The old blanket
  // `if (!inGame) dmPopHide()` is gone: it would have hidden a
  // just-flushed pop on the very next tick.
  if (!inGame) flushDmQueue();
}
// v5.26.3 MEMORY — was a raw 4s interval; the pop only matters on a
// visible screen.
// v5.26.9 fix #5: 4 s -> 10 s (agent 46: 15 dm-pop calls/min, ~2.6 ms
// JS each) AND pause-hidden-ingame — a DM that arrives mid-match now
// waits for the lobby instead of fetching + queueing through the
// whole game; dmPopPoll's in-game queue stays as belt-and-braces for
// a pop already on screen when a match starts.
Pollers.register('dm-pop', dmPopPoll, 10000, 'pause-hidden-ingame');
async function dmPopSend() {
  if (!dmPopPeer) return;
  const inp = $('dm-pop-in');
  const text = inp.value.trim();
  if (!text) return;
  const res = await apiPost('/api/dm', { playerId: dmPopPeer.playerId, text });
  if (res.ok) {
    inp.value = '';
    dmPopMarkRead(dmPopPeer.playerId);
    dmPopHide();
    toast('💬 রিপ্লাই পাঠানো হয়েছে');
  } else {
    toast((res.data && res.data.error) || 'Send failed');
  }
}
const dmPopSendBtn = $('dm-pop-send');
if (dmPopSendBtn) dmPopSendBtn.onclick = dmPopSend;
const dmPopIn = $('dm-pop-in');
if (dmPopIn) dmPopIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') dmPopSend(); });
const dmPopCloseBtn = $('dm-pop-close');
if (dmPopCloseBtn) dmPopCloseBtn.onclick = () => { if (dmPopPeer) dmPopMarkRead(dmPopPeer.playerId); dmPopHide(); };

// (I) Admin announcement takeover — fetched on every app entry; while
// one is active it shows on EVERY load/refresh (owner rule). ✕ or the
// 30-second countdown dismisses it for this view only.
// Merged v5.26.9 (timer + lobby): the countdown is deadline-derived
// and rides the single Tick rAF scheduler — no own setInterval (the
// 250 ms interval was its own style recalc per tick). The overlay
// itself goes through the entry-overlay queue, so the countdown only
// starts when it actually shows (entryOverlayShowNow calls
// announceTickStart) and restarts fresh after a suspend.
let announceEndsAt = 0; // deadline (Date.now() + 30000) — a hidden-tab pause loses nothing
function announceTickStop() {
  Tick.unregister('announce');
  announceEndsAt = 0;
}
function paintAnnounce() {
  if (!announceEndsAt) return;
  const remain = Math.max(0, (announceEndsAt - Date.now()) / 1000);
  // Write-only-on-change: the second text changes once a second.
  // The fill drains via a CSS transition (started in
  // announceTickStart) — zero JS writes per tick. Element access via
  // the stored overlay ref: $() cannot see a detached node.
  const pop = entryOverlayEl('announce-pop');
  if (!pop) return;
  setText(pop.querySelector('#announce-count-sec'), String(Math.ceil(remain)));
  if (remain <= 0) hideAnnouncement();
}
function announceTickStart() {
  announceTickStop();
  announceEndsAt = Date.now() + 30000;
  const pop = entryOverlayEl('announce-pop');
  if (pop) {
    setText(pop.querySelector('#announce-count-sec'), '30');
    const fill = pop.querySelector('#announce-count-fill');
    if (fill) {
      // Two-step so the transition actually runs: commit 100% in this
      // frame, then drain to 0% over the 30 s from the next frame.
      fill.style.transition = 'none';
      fill.style.width = '100%';
      nextFrame(() => {
        if (!announceEndsAt) return; // dismissed before the frame ran
        fill.style.transition = 'width 30s linear';
        fill.style.width = '0%';
      });
    }
  }
  paintAnnounce();
  Tick.register('announce', 250, paintAnnounce);
}
function hideAnnouncement() {
  announceTickStop();
  entryOverlayDismiss('announce-pop');
}
function showAnnouncement(a) {
  // v5.26.9 fix #5: the pop is a stored ref ($() cannot see a
  // detached node), and it goes through the entry-overlay queue — if
  // the tour is up, this waits detached and its 30 s countdown only
  // starts when it actually shows.
  const pop = entryOverlayEl('announce-pop');
  if (!pop) return;
  const title = pop.querySelector('#announce-pop-title');
  const body = pop.querySelector('#announce-pop-body');
  if (title) title.textContent = a.title || '📣 ঘোষণা';
  if (body) body.textContent = a.body || '';
  entryOverlayTake('announce-pop'); // countdown starts in announceTickStart, only when it actually shows
}
async function checkAnnouncement() {
  const res = await apiGet('/api/announcement');
  if (res.ok && res.data && res.data.active) showAnnouncement(res.data);
}
const announceX = $('announce-pop-x');
if (announceX) announceX.onclick = hideAnnouncement;

// ---------------------------------------------------------- silent web auto-update (v5.26.3)
// OWNER REDIRECT (2026-11-26): "if the update can happen without a
// popup, why show the popup at all — not needed." So there is NO
// update popup, NO banner, NO "পরে" button, NO user tap — ever. The
// old wrapper-popup update functions and their modal markup are
// DELETED (this block replaces them).
// How it works: checkForUpdates() fetches the public /api/app-version
// and compares the RUNNING APP_VERSION / CLIENT_BUILD against the
// server's web block. A mismatch means a newer build shipped: the
// new service worker is pulled + told to SKIP_WAITING, then the page
// reloads itself — automatically, silently. NEVER mid-match: the
// reload is queued until the player is back at home/lobby or the
// round ends (showView / onSnapshot flush the queue). After the
// reload, boot() toasts a small "নতুন ভার্সন vX ✓" confirmation —
// that is a confirmation, not a popup. The wrapper fields
// (latestVersionCode / minVersionCode / apkSha256) are READ but never
// acted on in this release: no forced-wrapper behaviour, no wrapper
// popup — v5.26.3 needs no wrapper change. The 24h snooze is MOOT
// (there is no "পরে" to snooze).
// Triggers (checkForUpdates({ source })): boot (pre-login), entry
// (login/restore), resume (visibilitychange/pageshow/focus/online),
// periodic (every 30 min while visible, piggybacked on the 60s
// notif poll), reconnect (socket re-open), manual ("আপডেট দেখুন" in
// the ⋯ menu + About). Throttle: 15 min per source, persisted in
// localStorage; manual always bypasses it.
const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const UPDATE_CHECK_KEY = 'uno-adda-update-check';
function getLastUpdateCheck(source) {
  try {
    const all = JSON.parse(localStorage.getItem(UPDATE_CHECK_KEY) || '{}');
    return Number(all[source]) || 0;
  } catch { return 0; }
}
function setLastUpdateCheck(source) {
  try {
    const all = JSON.parse(localStorage.getItem(UPDATE_CHECK_KEY) || '{}');
    all[source] = Date.now();
    localStorage.setItem(UPDATE_CHECK_KEY, JSON.stringify(all));
  } catch { /* private mode — throttling just degrades to in-memory */ }
}
// Safe to reload right now? A live round (or the pre-round countdown)
// is never interrupted; a finished round is fine, and so is any
// lobby/home/auth screen with no live round behind it.
function updateReloadSafe() {
  const view = (document.body && document.body.dataset.view) || '';
  if (view === 'game' || view === 'count') {
    return !!(snap && snap.room && snap.room.status === 'roundEnd');
  }
  if (snap && snap.room && snap.room.status === 'playing') return false;
  return true;
}
// Reload if a newer build is queued AND it is safe; otherwise stay
// queued — showView() / onSnapshot() retry at the next safe moment.
// Returns true when the reload was started.
function maybeApplyPendingUpdate() {
  if (!silentUpdatePending) return false;
  if (!updateReloadSafe()) return false;
  const target = silentUpdatePending;
  silentUpdatePending = null;
  swUpdateArmed = false;
  try { sessionStorage.setItem('uno-update-applied', target.appVersion); } catch { /* ignore */ }
  silentReload();
  return true;
}
function applySilentUpdate() { return maybeApplyPendingUpdate(); }
// Best-effort service-worker refresh (the second update channel: a
// new SW precaches the new build even if the version API was
// unreachable). Never throws, never blocks on a missing method.
function refreshServiceWorker() {
  try {
    if (swRegistration && typeof swRegistration.update === 'function') {
      const p = swRegistration.update();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      return;
    }
    if (navigator.serviceWorker && typeof navigator.serviceWorker.getRegistration === 'function') {
      navigator.serviceWorker.getRegistration().then((reg) => {
        if (!reg) return;
        swRegistration = reg;
        if (typeof reg.update === 'function') {
          const p = reg.update();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        }
      }).catch(() => {});
    }
  } catch { /* no SW */ }
}
async function checkForUpdates(opts) {
  const source = (opts && opts.source) || 'periodic';
  const manual = source === 'manual';
  // A newer build is already known: no fetch needed, just re-ask
  // whether the reload is safe now (round ended / back at home).
  if (silentUpdatePending) {
    const done = maybeApplyPendingUpdate();
    if (manual && !done) toast('ম্যাচ শেষ হলে নতুন ভার্সন আসবে ✓');
    return { checked: true, update: true, queued: !done };
  }
  if (!manual) {
    const last = getLastUpdateCheck(source);
    if (last && Date.now() - last < UPDATE_CHECK_INTERVAL_MS) {
      return { checked: false, throttled: true };
    }
  }
  setLastUpdateCheck(source);
  let data = null;
  try {
    const res = await apiGet('/api/app-version');
    if (res.ok && res.data) data = res.data;
  } catch { /* offline — the SW refresh below is the fallback */ }
  // Pull the service worker either way: a new SW means a new build
  // even when the version API was unreachable just now.
  refreshServiceWorker();
  const web = data && data.web;
  if (!web || typeof web.appVersion !== 'string' || typeof web.clientBuild !== 'string') {
    if (manual) toast('আপডেট দেখা যায়নি — পরে আবার চেষ্টা করুন');
    return { checked: true, current: null, offline: true };
  }
  if (web.appVersion === APP_VERSION && web.clientBuild === CLIENT_BUILD) {
    if (manual) toast('আপনি সর্বশেষ ভার্সনে আছেন ✓');
    return { checked: true, current: true };
  }
  // Newer web build found — arm the SW takeover and reload silently
  // (or queue it until the match is over).
  silentUpdatePending = { appVersion: web.appVersion, clientBuild: web.clientBuild };
  swUpdateArmed = true;
  refreshServiceWorker();
  const done = maybeApplyPendingUpdate();
  if (manual && !done) toast('ম্যাচ শেষ হলে নতুন ভার্সন আসবে ✓');
  return { checked: true, update: true, queued: !done };
}
// Manual check: "আপডেট দেখুন" in the ⋯ menu and on the About screen.
// Silent like every other trigger — an update applies itself; only
// the already-current case toasts.
function manualUpdateCheck() { return checkForUpdates({ source: 'manual' }); }
const btnMenuUpdate = $('btn-menu-update');
if (btnMenuUpdate) btnMenuUpdate.onclick = () => { closeMoreMenu(); manualUpdateCheck(); sfx('click'); };
const btnAboutUpdate = $('btn-about-update');
if (btnAboutUpdate) btnAboutUpdate.onclick = () => { manualUpdateCheck(); sfx('click'); };
// The Android wrapper bridge stays: the back-button layer uses it to
// tell app from web (histInApp). It is NOT an update path any more —
// no in-app install call, no result callback, no popup is built on it.
function unoAppBridge() {
  try {
    if (window.UnoApp && typeof window.UnoApp.isApp === 'function' && window.UnoApp.isApp()) return window.UnoApp;
  } catch { /* a bridge can throw in odd WebViews */ }
  return null;
}

// Push tap routing: the SW opens /?open=… — land on the right view
// once, right after login, then clean the URL.
let pushRouteDone = false;
function routePushTarget() {
  if (pushRouteDone) return;
  pushRouteDone = true;
  let params;
  try { params = new URLSearchParams(location.search); } catch { return; }
  const open = params.get('open');
  if (!open) return;
  try { history.replaceState(null, '', location.pathname); } catch { /* ignore */ }
  setTimeout(() => {
    if (open === 'dm') {
      const pid = Number(params.get('playerId'));
      if (pid) openDmThread(pid, ''); else openDm();
    } else if (open === 'friend-req') {
      fpInboxKind = 'friend_request';
      openInbox();
    } else if (open === 'clan') {
      if (typeof openClan === 'function') openClan();
    } else if (open === 'tournaments') {
      if (typeof openTournaments === 'function') openTournaments();
    } else if (open === 'room') {
      const code = params.get('code');
      if (code) joinRoomWith(code, false);
    } else if (open === 'match-invite') {
      invitePollTick();
    }
  }, 600);
}

// ---------------------------------------------------------- (K) match invites
// Fullscreen friend match invite (owner pick "পুরো স্ক্রিন
// ইনভাইট"). Delivery is a light poll of /api/match-invite/pending —
// the server suppresses delivery while the receiver is mid-match and
// rejects sends to busy targets outright ("এই মুহূর্তে ম্যাচে
// আছেন…"). The INVITED player picks the stake; accepting lands
// both players in a reserved live 'quick' room (the matchmaking
// stake rail), so the standard deduct/settle flow applies.
let inviteShown = null;        // invite object on the takeover now
let inviteStake = STAKE_TIERS[0]; // the receiver's chosen stake (admin tier list)
let inviteWait = null;         // { id, expiresAt, name } — I am the inviter
let invitePollBusy = false;
const inviteHandled = new Set(); // outgoing ids already reacted to

async function sendMatchInvite(playerId, name) {
  const res = await apiPost('/api/match-invite', { playerId });
  if (!res.ok) {
    // The busy message (and every other refusal) is the server's
    // exact wording — show it untouched.
    toast((res.data && res.data.error) || 'ইনভাইট পাঠানো যায়নি');
    return false;
  }
  inviteWait = { id: res.data.inviteId, expiresAt: res.data.expiresAt, name: name || '' };
  $('invite-wait-text').textContent = (name || 'বন্ধু') + '-এর উত্তরের অপেক্ষায় আছি… এক্সেপ্ট করলেই স্টেক ম্যাচ শুরু হবে।';
  $('invite-wait').classList.remove('hidden');
  paintInviteWait();
  Tick.unregister('inviteWait');
  Tick.register('inviteWait', 250, paintInviteWait);
  invitePollTick();
  return true;
}
function paintInviteWait() {
  if (!inviteWait) return;
  const left = Math.max(0, Math.ceil((inviteWait.expiresAt - Date.now()) / 1000));
  // Write-only-on-change: the second text changes once a second, so
  // the 250 ms Tick job writes at most once a second.
  setText($('invite-wait-sec'), String(left));
  if (left <= 0) hideInviteWait();
}
function hideInviteWait() {
  inviteWait = null;
  Tick.unregister('inviteWait');
  $('invite-wait').classList.add('hidden');
}
$('btn-invite-cancel').onclick = async () => {
  const w = inviteWait;
  hideInviteWait();
  if (w && w.id) await apiPost('/api/match-invite/cancel', { id: w.id });
};

async function invitePollTick() {
  if (!sessionToken || invitePollBusy) return;
  invitePollBusy = true;
  try {
    const res = await apiGet('/api/match-invite/pending');
    if (!res.ok || !res.data) return;
    const data = res.data;
    for (const o of data.outgoing || []) {
      if (inviteHandled.has(o.id)) continue;
      if (o.status === 'accepted') {
        inviteHandled.add(o.id);
        if (inviteWait && inviteWait.id === o.id) hideInviteWait();
        toast('✅ ' + o.toName + ' ইনভাইট এক্সেপ্ট করেছেন — ম্যাচ শুরু হচ্ছে!');
        joinInviteMatch(o.code, o.ticket, o.stake, o.opponent);
      } else if (o.status === 'declined') {
        inviteHandled.add(o.id);
        if (inviteWait && inviteWait.id === o.id) { hideInviteWait(); toast('❌ ' + o.toName + ' ইনভাইট নাকচ করেছেন'); }
      } else if (o.status === 'expired') {
        inviteHandled.add(o.id);
        if (inviteWait && inviteWait.id === o.id) { hideInviteWait(); toast('⏰ সময় শেষ — ' + o.toName + ' উত্তর দেননি'); }
      }
    }
    const inc = (data.incoming || [])[0];
    if (inc && !inviteShown && $('view-game').classList.contains('hidden')) {
      showInvitePop(inc, data.coins);
    } else if (inviteShown && !(data.incoming || []).some((i) => i.id === inviteShown.id)) {
      hideInvitePop(); // withdrawn or expired while on screen
    }
  } finally {
    invitePollBusy = false;
  }
}
// v5.26.3 MEMORY — was two raw intervals (3s + 1.2s while waiting);
// the server already suppresses invite delivery mid-match, so both
// pause in-game and while hidden.
// v5.26.9 fix #5 (agent 46: 21 invite calls/min, ~2.5 ms JS each,
// ~240 ms server round-trip each): 10 s idle / 3 s while waiting —
// an invite lives ~60 s, so a 3 s wait-tick still catches an accept
// in time, and the idle tick only guards against a missed push.
Pollers.register('invite', () => { if (sessionToken && account) invitePollTick(); }, 10000, 'pause-hidden-ingame');
Pollers.register('invite-wait', () => { if (sessionToken && account && inviteWait) invitePollTick(); }, 3000, 'pause-hidden-ingame');

function showInvitePop(inv, coins) {
  inviteShown = inv;
  inviteStake = 50;
  const balance = coins != null ? coins : (typeof wallet !== 'undefined' && wallet ? wallet.balance : 0);
  $('invite-pop-avatar').innerHTML = avatarHtml({ photo: inv.fromPhoto, avatar: inv.fromAvatar }, 0, 'span');
  $('invite-pop-name').textContent = inv.fromName;
  $('invite-pop-balance').textContent = 'আপনার ব্যালেন্স: ' + fmtCoins(balance) + ' কয়েন';
  $('invite-pop-error').classList.add('hidden');
  paintInviteStakes(balance);
  $('invite-pop').classList.remove('hidden');
  if (window.FX) window.FX.playFx('invite');
  paintInviteCount();
  const total = Math.max(1, inviteShown.expiresAt - inviteShown.createdAt);
  const fill = $('invite-count-fill');
  if (fill) {
    // The fill drains via a CSS transition over the invite's whole
    // lifetime — zero JS writes per tick (same two-step as the
    // announcement fill). The second text still ticks from the
    // deadline in paintInviteCount.
    fill.style.transition = 'none';
    fill.style.width = '100%';
    nextFrame(() => {
      if (!inviteShown) return; // dismissed before the frame ran
      fill.style.transition = 'width ' + total + 'ms linear';
      fill.style.width = '0%';
    });
  }
  Tick.unregister('inviteCount');
  Tick.register('inviteCount', 250, paintInviteCount);
  sfx('match');
}
// Invite stake chips are rendered from the admin tier list (stake
// spec, 2026-11-24) — the server validates the accept against the
// same list, so an old tier can never be picked here.
function renderInviteStakes() {
  const box = $('invite-stakes');
  if (!box) return;
  box.innerHTML = STAKE_TIERS.map((v) => `<button data-stake="${v}">🪙 ${fmtCoins(v)}</button>`).join('');
  paintInviteStakes(wallet.balance);
}
function paintInviteStakes(balance) {
  if (!STAKE_TIERS.includes(inviteStake)) inviteStake = STAKE_TIERS[0];
  if (inviteStake > balance) {
    const ok = [...STAKE_TIERS].reverse().find((v) => v <= balance);
    if (ok) inviteStake = ok;
  }
  document.querySelectorAll('#invite-stakes [data-stake]').forEach((b) => {
    const v = Number(b.dataset.stake);
    b.classList.toggle('selected', v === inviteStake);
    b.disabled = v > balance;
    b.onclick = () => { inviteStake = v; paintInviteStakes(balance); sfx('click'); };
  });
}
function paintInviteCount() {
  if (!inviteShown) return;
  const left = Math.max(0, inviteShown.expiresAt - Date.now());
  // Write-only-on-change: the second text changes once a second; the
  // fill drains via its CSS transition (see showInvitePop).
  setText($('invite-count-sec'), String(Math.ceil(left / 1000)));
  if (left <= 0) hideInvitePop();
}
function hideInvitePop() {
  inviteShown = null;
  Tick.unregister('inviteCount');
  $('invite-pop').classList.add('hidden');
}
async function declineShownInvite() {
  const inv = inviteShown;
  hideInvitePop();
  if (inv) await apiPost('/api/match-invite/decline', { id: inv.id });
}
$('btn-invite-decline').onclick = declineShownInvite;
$('invite-pop-x').onclick = declineShownInvite;
$('btn-invite-accept').onclick = async () => {
  const inv = inviteShown;
  if (!inv) return;
  const res = await apiPost('/api/match-invite/accept', { id: inv.id, stake: inviteStake });
  if (!res.ok) {
    const msg = (res.data && res.data.error) || 'ম্যাচ শুরু করা যায়নি';
    // Balance trouble keeps the takeover open (pick a smaller
    // stake); a dead invite closes it.
    if (res.status === 402) {
      const err = $('invite-pop-error');
      err.textContent = msg;
      err.classList.remove('hidden');
    } else {
      hideInvitePop();
      toast(msg);
    }
    return;
  }
  hideInvitePop();
  joinInviteMatch(res.data.code, res.data.ticket, res.data.stake, res.data.opponent);
};

// Both sides land here: the reserved room is a live 'quick' room,
// so seed the same quick state onMatched builds — stakes leave the
// wallets when the room turns 'playing' and the winner's client
// collects the pot at round end.
function joinInviteMatch(code, ticket, stake, opponent) {
  if (!code || !ticket) return;
  quick = { tier: { name: 'বন্ধুর ম্যাচ' }, bet: stake, hardcore: false, roomCode: code, settledKey: null, payout: 0 };
  const players = [
    { name: myName(), photo: account && account.photo, avatar: myAvatar(), wins: account && account.wins, you: true },
    { name: opponent ? opponent.name : 'বন্ধু', photo: opponent && opponent.photo, avatar: opponent && opponent.avatar, wins: opponent && opponent.wins, you: false },
  ];
  showLiveVS(players, players[1], 'quick', stake, stake * 2);
  routeCode = code;
  connect(() => send({ type: 'join_room', code, ticket, name: myName(), avatar: profile.avatar, session: sessionToken }));
}

// (D)+(F) Profile: grouped menu rows open sub-views; the ফ্রেন্ডস row
// opens the profile friends page (presence + last-seen + 💬 per row).
function profileShowMenu() {
  const menu = $('profile-menu');
  if (menu) menu.classList.remove('hidden');
  document.querySelectorAll('#profile-modal .profile-sub').forEach((s) => s.classList.add('hidden'));
  histOnSubMenu(); // back-button history layer: menu = one layer down
}
function profileOpenSub(name) {
  const menu = $('profile-menu');
  if (menu) menu.classList.add('hidden');
  document.querySelectorAll('#profile-modal .profile-sub').forEach((s) => {
    s.classList.toggle('hidden', s.dataset.sub !== name);
  });
  if (name === 'friends') loadProfileFriends();
  histOnSub(name); // back-button history layer: sub-view = one layer up
}
document.querySelectorAll('#profile-menu [data-open-sub]').forEach((b) => {
  b.onclick = () => { profileOpenSub(b.dataset.openSub); sfx('click'); };
});
document.querySelectorAll('#profile-modal [data-back-sub]').forEach((b) => {
  b.onclick = () => profileShowMenu();
});
function lastSeenText(f) {
  if (f.online) return '🟢 অনলাইন';
  if (!f.lastSeen) return '⚪ এখনো অনলাইন হয়নি';
  const mins = Math.max(1, Math.floor((Date.now() - f.lastSeen) / 60000));
  if (mins < 60) return '⚪ ' + mins + ' মিনিট আগে অ্যাক্টিভ ছিল';
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return '⚪ ' + hrs + ' ঘণ্টা আগে অ্যাক্টিভ ছিল';
  return '⚪ ' + Math.floor(hrs / 24) + ' দিন আগে অ্যাক্টিভ ছিল';
}
async function loadProfileFriends() {
  const box = $('profile-friends');
  if (!box) return;
  box.innerHTML = '<p class="muted">Loading…</p>';
  const res = await apiGet('/api/friends');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">লোড করা যায়নি।</p>'; return; }
  const friends = (res.data.friends || []).slice()
    .sort((a, b) => ((b.online ? 1 : 0) - (a.online ? 1 : 0)) || String(a.name).localeCompare(String(b.name)));
  box.innerHTML = friends.length
    ? friends.map((f) =>
      '<div class="pf-row">' + avatarHtml(f, 0, 'span') +
      '<span class="pf-main"><b>' + esc(f.name) + '</b><span class="muted">' + lastSeenText(f) + '</span></span>' +
      '<span class="pf-actions"><button class="btn small" data-pf-invite="' + f.playerId + '" data-pf-name="' + esc(f.name) + '">🎮 ইনভাইট</button>' +
      '<button class="btn small primary" data-pf-dm="' + f.playerId + '" data-pf-name="' + esc(f.name) + '">💬 মেসেজ</button></span></div>'
    ).join('')
    : '<p class="muted">এখনো কোনো বন্ধু নেই — Friends পেজ থেকে বন্ধু যোগ করুন।</p>';
  box.querySelectorAll('[data-pf-dm]').forEach((b) => {
    b.onclick = () => {
      $('profile-modal').classList.add('hidden');
      openDmThread(Number(b.dataset.pfDm), b.dataset.pfName);
    };
  });
  box.querySelectorAll('[data-pf-invite]').forEach((b) => {
    b.onclick = () => {
      $('profile-modal').classList.add('hidden');
      sendMatchInvite(Number(b.dataset.pfInvite), b.dataset.pfName);
    };
  });
}

// (I) Admin announcement composer wiring.
async function loadAdminAnnouncement() {
  const box = $('adm-announce-state');
  if (!box) return;
  const res = await apiGet('/api/admin/announcement');
  if (!res.ok || !res.data) { box.textContent = '—'; return; }
  const a = res.data;
  box.textContent = a.active
    ? 'চালু আছে: "' + a.title + '" — ' + new Date(a.publishedAt).toLocaleString()
    : 'কোনো ঘোষণা চালু নেই।';
  if (a.title && !$('adm-a-title').value) $('adm-a-title').value = a.title;
  if (a.body && !$('adm-a-body').value) $('adm-a-body').value = a.body;
}
const admAnnounceBtn = $('btn-adm-announce');
if (admAnnounceBtn) admAnnounceBtn.onclick = async () => {
  const title = $('adm-a-title').value.trim();
  const body = $('adm-a-body').value.trim();
  if (!title || !body) return toast('শিরোনাম ও বার্তা দুটোই লিখুন');
  const res = await apiPost('/api/admin/announcement', { title, body });
  if (res.ok) {
    toast('📣 ঘোষণা প্রকাশ হয়েছে — ' + (res.data.delivered || 0) + ' জনকে পাঠানো হয়েছে');
    loadAdminAnnouncement();
  } else toast((res.data && res.data.error) || 'ঘোষণা পাঠানো যায়নি');
};
const admAnnounceStopBtn = $('btn-adm-announce-stop');
if (admAnnounceStopBtn) admAnnounceStopBtn.onclick = async () => {
  const res = await apiPost('/api/admin/announcement/stop', {});
  if (res.ok) { toast('ঘোষণা বন্ধ করা হয়েছে'); loadAdminAnnouncement(); }
  else toast((res.data && res.data.error) || 'বন্ধ করা যায়নি');
};

// ------------------------------------------------------------ admin: Build 3 surfaces
async function loadAdminTournaments() {
  const box = $('admin-tournaments');
  if (!box) return;
  const res = await apiGet('/api/admin/tournaments');
  if (!res.ok || !res.data) { box.innerHTML = ''; return; }
  box.innerHTML = (res.data.tournaments || []).length
    ? res.data.tournaments.map((t) => `<div class="tourney-row"><span class="grow"><b>${esc(t.name)}</b><br><span class="muted">${t.status} · 👥 ${t.entryCount}/${t.maxPlayers} · stake ${t.stake} · ${new Date(t.startsAt).toLocaleString()}${t.champion ? ' · 👑 ' + esc(t.champion) : ''}</span></span>${t.status === 'open' ? `<button class="btn small danger" data-adm-tcancel="${t.id}">Cancel + refund</button>` : ''}</div>`).join('')
    : '<p class="muted">No tournaments yet.</p>';
  box.querySelectorAll('[data-adm-tcancel]').forEach((b) => {
    b.onclick = () => adminConfirm(b, 'Cancel + refund', async () => {
      const r = await apiPost('/api/admin/tournaments/cancel', { id: Number(b.dataset.admTcancel) });
      toast(r.ok ? 'Tournament cancelled — fees refunded' : ((r.data && r.data.error) || 'Cancel failed'));
      loadAdminTournaments();
    });
  });
}
const admTourneyBtn = $('btn-adm-tourney-create');
if (admTourneyBtn) admTourneyBtn.onclick = async () => {
  const mins = Number($('adm-t-mins').value || 30);
  const res = await apiPost('/api/admin/tournaments', {
    name: $('adm-t-name').value.trim(),
    startsAt: Date.now() + mins * 60000,
    maxPlayers: Number($('adm-t-max').value || 8),
    stake: Number($('adm-t-stake').value || 0),
  });
  if (res.ok) { toast('🏆 Tournament তৈরি হয়েছে'); loadAdminTournaments(); }
  else toast((res.data && res.data.error) || 'Create failed');
};

async function loadAdminReports() {
  const box = $('admin-reports');
  if (!box) return;
  const res = await apiGet('/api/admin/reports');
  if (!res.ok || !res.data) { box.innerHTML = ''; return; }
  box.innerHTML = (res.data.reports || []).length
    ? res.data.reports.map((r) => `<div class="report-row"><span class="grow"><b>${esc(r.target.name)}</b> <span class="muted">(ID ${r.target.playerId})</span> — ${esc(r.reason)}<br><span class="muted">রিপোর্ট: ${esc(r.reporter.name)} · ${new Date(r.createdAt).toLocaleString()}${r.detail ? ' · "' + esc(r.detail) + '"' : ''} · অবস্থা: ${r.status}</span></span>${r.status === 'open' ? `<button class="btn small" data-rep-dismiss="${r.id}">Dismiss</button><button class="btn small danger" data-rep-mute="${r.id}" data-rep-phone="${esc(r.target.phone)}">Mute 24h</button>` : ''}</div>`).join('')
    : '<p class="muted">No reports.</p>';
  box.querySelectorAll('[data-rep-dismiss]').forEach((b) => {
    b.onclick = async () => { await apiPost('/api/admin/reports/dismiss', { id: Number(b.dataset.repDismiss) }); loadAdminReports(); };
  });
  box.querySelectorAll('[data-rep-mute]').forEach((b) => {
    b.onclick = async () => {
      const r = await apiPost('/api/admin/users/mute', { phone: b.dataset.repPhone, hours: 24, reportId: Number(b.dataset.repMute) });
      toast(r.ok ? '🔇 24 ঘণ্টা mute করা হয়েছে' : ((r.data && r.data.error) || 'Mute failed'));
      loadAdminReports();
    };
  });
}

async function loadAdminFair() {
  const box = $('admin-fair');
  if (!box) return;
  const res = await apiGet('/api/admin/fair-flags');
  if (!res.ok || !res.data) { box.innerHTML = ''; return; }
  box.innerHTML =
    ((res.data.counts || []).length ? '<h4 class="profile-h">সবচেয়ে বেশি ফ্ল্যাগ</h4>' + res.data.counts.map((c) => `<div class="fair-row"><span class="grow"><b>${esc(c.name)}</b> <span class="muted">ID ${c.playerId}</span></span><span class="dm-unread">${c.count}</span></div>`).join('') : '') +
    '<h4 class="profile-h">সাম্প্রতিক ফ্ল্যাগ</h4>' +
    ((res.data.flags || []).length
      ? res.data.flags.map((f) => `<div class="fair-row"><span class="grow"><b>${esc(f.player.name)}</b> — ${esc(f.kind)}<br><span class="muted">${esc(f.detail)} · ${new Date(f.createdAt).toLocaleString()}</span></span></div>`).join('')
      : '<p class="muted">No flags yet.</p>');
}

// ============================================================ Feature-picks (owner form, 2026-11-23)
// Client half of the 115 picked features: auth extras, social,
// settings, account, history/replay tooling. Server state lives in
// the AccountsDO; this block only paints and calls the APIs.

// ------------------------------------------------------------ core helpers
function fpDeviceId() {
  let id = localStorage.getItem('uno-adda-device');
  if (!id) {
    id = 'd' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('uno-adda-device', id);
  }
  return id;
}
function fpUsageRead() {
  try { return JSON.parse(localStorage.getItem('uno-adda-data-usage') || 'null') || { up: 0, down: 0, since: Date.now() }; }
  catch { return { up: 0, down: 0, since: Date.now() }; }
}
let fpUsageCache = null;
let fpUsageSaveAt = 0;
function fpUsageAdd(up, down) {
  if (!fpUsageCache) fpUsageCache = fpUsageRead();
  fpUsageCache.up += up || 0;
  fpUsageCache.down += down || 0;
  if (Date.now() - fpUsageSaveAt > 5000) {
    fpUsageSaveAt = Date.now();
    try { localStorage.setItem('uno-adda-data-usage', JSON.stringify(fpUsageCache)); } catch { /* quota */ }
  }
}
function fpSettings() {
  try {
    return {
      volSfx: 100, volMusic: 100, defaultMode: '', seatPos: 'normal',
      confirmBig: false, wakeLock: false, leftHand: false, contrast: false,
      bigCards: false, haptics: true, lowData: false, colorblind: false,
      ...JSON.parse(localStorage.getItem('uno-adda-fp-settings') || '{}'),
    };
  } catch {
    return { volSfx: 100, volMusic: 100, defaultMode: '', seatPos: 'normal', confirmBig: false, wakeLock: false, leftHand: false, contrast: false, bigCards: false, haptics: true, lowData: false, colorblind: false };
  }
}
function fpSaveSettings(patch) {
  const next = { ...fpSettings(), ...patch };
  localStorage.setItem('uno-adda-fp-settings', JSON.stringify(next));
  fpApplySettings();
  return next;
}
function fpSfxVolume() { return (fpSettings().volSfx || 0) / 100; }
function fpMusicVolume() { return (fpSettings().volMusic || 0) / 100; }
function fpConfirmBig() { return !!fpSettings().confirmBig; }
function fpApplySettings() {
  const s = fpSettings();
  document.body.classList.toggle('left-hand', !!s.leftHand);
  document.body.classList.toggle('hc', !!s.contrast);
  // Build 5: accessibility / data toggles ride the same settings store.
  document.body.classList.toggle('big-cards', !!s.bigCards);
  document.body.classList.toggle('low-data', !!s.lowData);
  document.body.classList.toggle('colorblind', !!s.colorblind);
  const gv = $('view-game');
  if (gv) {
    // v5.26.7 O2 — seats-flipped is RETIRED for the game view: the
    // ring always puts me bottom-right, so the stored preference is
    // ignored (and the class removed if an older build set it).
    gv.classList.remove('seats-flipped');
  }
  // Default mode: highlight the chosen home tile.
  document.querySelectorAll('.tiles .tile').forEach(t => {
    t.classList.toggle('active', !!s.defaultMode && t.dataset.tile === s.defaultMode);
  });
}
let fpConfirmCb = null;
function fpAskConfirm(title, body, onYes, onNo) {
  $('confirm-title').textContent = title;
  $('confirm-body').textContent = body;
  $('confirm-modal').classList.remove('hidden');
  fpConfirmCb = { onYes, onNo };
}
$('btn-confirm-yes').onclick = () => {
  $('confirm-modal').classList.add('hidden');
  const cb = fpConfirmCb; fpConfirmCb = null;
  if (cb && cb.onYes) cb.onYes();
};
$('btn-confirm-no').onclick = () => {
  $('confirm-modal').classList.add('hidden');
  const cb = fpConfirmCb; fpConfirmCb = null;
  if (cb && cb.onNo) cb.onNo();
};
function fpStartNotifyRoom(kind, extra) {
  if (snap) { toast('আগে বর্তমান রুম থেকে বের হন'); return; }
  pendingSocial = { kind, ...(extra || {}) };
  routeCode = null;
  connect(() => send({
    type: 'create_room', name: myName(), avatar: profile.avatar, session: sessionToken,
    mode: 'classic', maxSeats: 2,
    rules: { stacking: true, challenge: false, allWild: false, timerSec: 30 },
  }));
}
let fpLastRival = null;
let fpChallengeRoomCode = null;
$('btn-revenge').onclick = () => {
  if (!fpLastRival) return;
  $('end-modal').classList.add('hidden');
  fpStartNotifyRoom('revenge', { playerId: fpLastRival.playerId, name: fpLastRival.name });
};
$('btn-honor').onclick = () => {
  if (!fpLastRival) return;
  $('end-modal').classList.add('hidden');
  fpStartNotifyRoom('honor', { playerId: fpLastRival.playerId, name: fpLastRival.name });
};

// ------------------------------------------------------------ auth extras: guest / OTP / QR / Google
$('btn-guest').onclick = async () => {
  const res = await apiPost('/api/auth/guest', { deviceId: fpDeviceId() });
  if (res.ok && res.data && res.data.token) return afterAuth(res.data);
  authFail(res, 'Guest login failed.');
};
$('btn-otp-login-open').onclick = () => {
  $('auth-otp-panel').classList.toggle('hidden');
  $('auth-qr-panel').classList.add('hidden');
};
$('btn-qr-login-open').onclick = () => {
  $('auth-qr-panel').classList.toggle('hidden');
  $('auth-otp-panel').classList.add('hidden');
};
$('btn-otp-send').onclick = async () => {
  const phone = $('auth-otp-phone').value.trim();
  if (!/^01\d{9}$/.test(phone)) return toast('সঠিক মোবাইল নম্বর দিন');
  const res = await apiPost('/api/auth/otp-login/request', { phone });
  toast(res.ok ? '🔐 কোড পাঠানো হয়েছে — আপনার অন্য ডিভাইসের ইনবক্সে দেখুন' : 'কোড পাঠানো যায়নি');
};
$('btn-otp-login').onclick = async () => {
  const res = await apiPost('/api/auth/otp-login/verify', {
    phone: $('auth-otp-phone').value.trim(),
    code: $('auth-otp-code').value.trim(),
    deviceId: fpDeviceId(),
  });
  if (res.ok && res.data && res.data.token) return afterAuth(res.data);
  authFail(res, 'OTP login failed — check the code.');
};
async function fpQrRedeem(token) {
  const res = await apiPost('/api/auth/qr/redeem', { token, deviceId: fpDeviceId() });
  if (res.ok && res.data && res.data.token) { afterAuth(res.data); return true; }
  toast((res.data && res.data.error) || 'QR লগইন ব্যর্থ হয়েছে');
  return false;
}
$('btn-qr-redeem').onclick = () => {
  const token = $('auth-qr-token').value.trim();
  if (token) fpQrRedeem(token);
};
// Google one-tap: only when the server exposes a client id (the
// deployment must configure GOOGLE_CLIENT_ID — see /api/settings).
let fpGoogleWired = false;
function fpWireGoogle() {
  if (fpGoogleWired) return;
  const cid = siteSettings.googleClientId;
  const box = $('google-login-box');
  if (!cid || !box) return;
  fpGoogleWired = true;
  box.classList.remove('hidden');
  box.innerHTML = '<button id="btn-google-login" class="btn big">🔵 Google দিয়ে লগইন</button>';
  $('btn-google-login').onclick = () => {
    const start = () => {
      try {
        window.google.accounts.id.initialize({
          client_id: cid,
          callback: async (resp) => {
            const res = await apiPost('/api/auth/google', { idToken: resp.credential, deviceId: fpDeviceId() });
            if (res.ok && res.data && res.data.token) return afterAuth(res.data);
            authFail(res, 'Google login failed.');
          },
        });
        window.google.accounts.id.prompt();
      } catch { toast('Google লগইন চালু করা যায়নি'); }
    };
    if (window.google && window.google.accounts) return start();
    const sc = document.createElement('script');
    sc.src = 'https://accounts.google.com/gsi/client';
    sc.onload = start;
    sc.onerror = () => toast('Google লগইন লোড হয়নি');
    document.head.appendChild(sc);
  };
}
// Profile links (?player=ID) + QR login links (?qr=TOKEN) at boot.
let fpPendingPlayer = null;
let fpPendingQr = null;
try {
  const params = new URLSearchParams(location.search);
  const pl = params.get('player');
  if (pl && /^\d{1,8}$/.test(pl)) fpPendingPlayer = Number(pl);
  const qr = params.get('qr');
  if (qr && /^[a-f0-9]{16,64}$/.test(qr)) fpPendingQr = qr;
  if (pl || qr) history.replaceState(null, '', location.pathname);
} catch { /* no URL API */ }

// ------------------------------------------------------------ profile extras loader
async function fpLoadProfileExtras() {
  fpPaintSettingsControls();
  fpLoadPrefsControls();
  fpLoadAccountPanel();
  fpLoadHistoryFull();
  fpLoadReplayBookmarks();
  fpLoadReplayCollection();
  const link = $('in-profile-link');
  if (link && account) link.value = location.origin + location.pathname + '?player=' + account.playerId;
  const usage = fpUsageRead();
  const ul = $('data-usage-line');
  if (ul) ul.textContent = 'ডেটা ব্যবহার (এই ডিভাইসে): ↑ ' + fmtCoins(usage.up) + ' B · ↓ ' + fmtCoins(usage.down) + ' B';
  const ai = $('app-info-line');
  if (ai) ai.textContent = 'অ্যাপের তথ্য: UNO Adda v' + APP_VERSION + ' · build ' + CLIENT_BUILD + ' · ' + navigator.userAgent.slice(0, 60) + '…';
  const tb = $('transparency-box');
  if (tb && account) {
    tb.innerHTML = 'আমরা যা রাখি: আপনার নাম, ফোন (লগইন), খেলার রেকর্ড, কয়েন ও সেটিংস। কোনো আসল টাকা বা বিজ্ঞাপন নেই। ' +
      'অ্যাকাউন্ট বয়স: ' + (account.createdAt ? Math.floor((Date.now() - account.createdAt) / 86400000) + ' দিন' : '—') +
      '<br><span id="saved-logins"></span>';
    fpRenderSavedLogins();
  }
}
function fpRenderSavedLogins() {
  const box = $('saved-logins');
  if (!box) return;
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem('uno-adda-saved-logins') || '[]'); } catch { saved = []; }
  const others = saved.filter(s => !account || s.playerId !== account.playerId);
  box.innerHTML = others.length
    ? '🔀 এই ফোনের অন্য প্রোফাইল: ' + others.map(s =>
        `<button class="btn small" data-switch="${s.playerId}">${esc(s.name)}</button>`).join(' ')
    : '';
  box.querySelectorAll('[data-switch]').forEach(b => {
    b.onclick = () => {
      const target = saved.find(s => s.playerId === Number(b.dataset.switch));
      if (!target) return;
      localStorage.setItem('uno-adda-session', target.token);
      location.reload();
    };
  });
}
// ------------------------------------------------------------ settings (server prefs + local)
async function fpLoadPrefsControls() {
  const res = await apiGet('/api/prefs');
  if (!res.ok || !res.data) return;
  const p = res.data.prefs;
  if ($('set-invite-control')) $('set-invite-control').value = p.invite_control;
  if ($('set-auto-decline')) $('set-auto-decline').checked = !!p.auto_decline;
  if ($('set-busy-note')) $('set-busy-note').value = p.busy_note || '';
  if ($('set-privacy')) $('set-privacy').value = p.profile_privacy;
  if ($('set-trainer')) $('set-trainer').checked = !!p.trainer;
}
function fpPaintSettingsControls() {
  const s = fpSettings();
  if ($('set-vol-sfx')) $('set-vol-sfx').value = s.volSfx;
  if ($('set-vol-music')) $('set-vol-music').value = s.volMusic;
  if ($('set-default-mode')) $('set-default-mode').value = s.defaultMode;
  if ($('set-seat-pos')) $('set-seat-pos').value = s.seatPos;
  if ($('set-confirm-big')) $('set-confirm-big').checked = !!s.confirmBig;
  if ($('set-wake-lock')) $('set-wake-lock').checked = !!s.wakeLock;
  if ($('set-left-hand')) $('set-left-hand').checked = !!s.leftHand;
  if ($('set-contrast')) $('set-contrast').checked = !!s.contrast;
  if ($('set-big-cards')) $('set-big-cards').checked = !!s.bigCards;
  if ($('set-haptics')) $('set-haptics').checked = !!s.haptics;
  if ($('set-low-data')) $('set-low-data').checked = !!s.lowData;
  if ($('set-colorblind')) $('set-colorblind').checked = !!s.colorblind;
}
async function fpSavePrefs(patch) {
  const res = await apiPost('/api/prefs', patch);
  if (!res.ok) toast((res.data && res.data.error) || 'সেটিং সেভ হয়নি');
  else toast('⚙️ সেটিং সেভ হয়েছে');
}
document.querySelectorAll('#set-invite-control, #set-privacy').forEach(sel => {
  sel.addEventListener('change', () => {
    if (sel.id === 'set-invite-control') fpSavePrefs({ invite_control: sel.value });
    if (sel.id === 'set-privacy') fpSavePrefs({ profile_privacy: sel.value });
  });
});
if ($('set-auto-decline')) $('set-auto-decline').addEventListener('change', (e) => fpSavePrefs({ auto_decline: e.target.checked ? 1 : 0 }));
if ($('set-trainer')) $('set-trainer').addEventListener('change', (e) => fpSavePrefs({ trainer: e.target.checked ? 1 : 0 }));
if ($('set-busy-note')) $('set-busy-note').addEventListener('change', (e) => fpSavePrefs({ busy_note: e.target.value }));
document.querySelectorAll('#set-vol-sfx, #set-vol-music, #set-default-mode, #set-seat-pos').forEach(el => {
  el.addEventListener('change', () => {
    if (el.id === 'set-vol-sfx') fpSaveSettings({ volSfx: Number(el.value) });
    if (el.id === 'set-vol-music') fpSaveSettings({ volMusic: Number(el.value) });
    if (el.id === 'set-default-mode') fpSaveSettings({ defaultMode: el.value });
    if (el.id === 'set-seat-pos') fpSaveSettings({ seatPos: el.value });
    toast('⚙️ সেটিং সেভ হয়েছে');
  });
});
document.querySelectorAll('#set-confirm-big, #set-wake-lock, #set-left-hand, #set-contrast, #set-big-cards, #set-haptics, #set-low-data, #set-colorblind').forEach(el => {
  el.addEventListener('change', () => {
    if (el.id === 'set-confirm-big') fpSaveSettings({ confirmBig: el.checked });
    if (el.id === 'set-wake-lock') fpSaveSettings({ wakeLock: el.checked });
    if (el.id === 'set-left-hand') fpSaveSettings({ leftHand: el.checked });
    if (el.id === 'set-contrast') fpSaveSettings({ contrast: el.checked });
    if (el.id === 'set-big-cards') fpSaveSettings({ bigCards: el.checked });
    if (el.id === 'set-haptics') fpSaveSettings({ haptics: el.checked });
    if (el.id === 'set-low-data') { fpSaveSettings({ lowData: el.checked }); if (snap) renderGame(snap); }
    if (el.id === 'set-colorblind') { fpSaveSettings({ colorblind: el.checked }); if (snap) renderGame(snap); }
    toast('⚙️ সেটিং সেভ হয়েছে');
  });
});

// ------------------------------------------------------------ Build 5: haptics
// navigator.vibrate on the key beats (your turn, your card played, a
// draw penalty landing on you, your win). Settings-gated, mobile-only
// by nature, and a silent no-op wherever vibrate is unsupported.
function buzz(pattern) {
  try {
    if (!fpSettings().haptics) return;
    if (navigator && typeof navigator.vibrate === 'function') navigator.vibrate(pattern);
  } catch { /* unsupported — stay silent */ }
}
let wasYourTurn = false;
let swipeGuardUntil = 0;
$('btn-clear-cache').onclick = async () => {
  try {
    if (window.caches) { const keys = await caches.keys(); for (const k of keys) await caches.delete(k); }
    if (navigator.serviceWorker) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update();
    }
    toast('🧹 ক্যাশ পরিষ্কার হয়েছে — পেজ রিলোড হচ্ছে');
    setTimeout(() => location.reload(), 600);
  } catch { toast('ক্যাশ পরিষ্কার করা যায়নি'); }
};
$('btn-reset-settings').onclick = () => {
  fpAskConfirm('সেটিংস রিসেট?', 'সব সেটিংস (সার্ভার + এই ডিভাইসের) ডিফল্টে ফিরে যাবে।', async () => {
    localStorage.removeItem('uno-adda-fp-settings');
    localStorage.removeItem('uno-adda-data-usage');
    await apiPost('/api/prefs/reset', {});
    fpApplySettings();
    fpPaintSettingsControls();
    fpLoadPrefsControls();
    toast('↩️ সেটিংস রিসেট হয়েছে');
  });
};

// ------------------------------------------------------------ account panel
async function fpLoadAccountPanel() {
  const guestBox = $('guest-link-box');
  if (guestBox) guestBox.classList.toggle('hidden', !(account && account.isGuest));
  const gl = $('google-link-box');
  if (gl) {
    gl.innerHTML = siteSettings.googleClientId
      ? '<button id="btn-google-link" class="btn">🔵 Google অ্যাকাউন্ট যুক্ত করুন</button>'
      : '<p class="muted">Google লগইন: সার্ভারে এখনো চালু হয়নি (ক্লায়েন্ট আইডি লাগবে)।</p>';
    const b = $('btn-google-link');
    if (b) b.onclick = () => toast('Google যুক্ত করতে লগইন বোতামটি ব্যবহার করুন — শীঘ্রই আসছে');
  }
  const res = await apiGet('/api/auth/devices');
  const box = $('device-list');
  if (box) {
    if (res.ok && res.data) {
      box.innerHTML = res.data.devices.length ? res.data.devices.map(d => `
        <div class="device-row"><span>${d.current ? '📱 <b>এই ডিভাইস</b>' : '📱 ডিভাইস'} · ${new Date(d.createdAt).toLocaleDateString()}
          <span class="muted">${esc((d.userAgent || '').slice(0, 42))}</span></span>
          ${d.current ? '' : `<button class="btn small danger" data-revoke="${d.id}">সরান</button>`}</div>`).join('')
        : '<p class="muted">—</p>';
      box.querySelectorAll('[data-revoke]').forEach(b => {
        b.onclick = async () => {
          const r = await apiPost('/api/auth/devices/revoke', { id: b.dataset.revoke });
          toast(r.ok ? '📱 ডিভাইসটি সরানো হয়েছে' : ((r.data && r.data.error) || 'Failed'));
          if (r.ok) fpLoadAccountPanel();
        };
      });
    } else box.innerHTML = '<p class="muted">ডিভাইস তালিকা পাওয়া যায়নি।</p>';
  }
}
$('btn-logout-all').onclick = () => {
  fpAskConfirm('সব ডিভাইস থেকে লগআউট?', 'অন্য সব ডিভাইসের সেশন বন্ধ হয়ে যাবে (এই ডিভাইস চালু থাকবে)।', async () => {
    const r = await apiPost('/api/auth/logout-all', {});
    toast(r.ok ? '📱 অন্য সব ডিভাইস থেকে লগআউট হয়েছে' : 'Failed');
    fpLoadAccountPanel();
  });
};
$('btn-link-phone').onclick = async () => {
  const res = await apiPost('/api/auth/link-phone', {
    phone: $('in-link-phone').value.trim(),
    password: $('in-link-pass').value,
  });
  if (res.ok && res.data && res.data.profile) {
    account = res.data.profile;
    paintProfile(); paintProfileChip();
    toast('📱 নম্বর যুক্ত হয়েছে — অ্যাকাউন্ট এখন স্থায়ী!');
    fpLoadAccountPanel();
  } else toast((res.data && res.data.error) || 'Link failed');
};
$('btn-otp-req').onclick = async () => {
  const r = await apiPost('/api/auth/otp/request', {});
  toast(r.ok ? '🔐 কোড পাঠানো হয়েছে — ইনবক্সে দেখুন' : 'কোড পাঠানো যায়নি');
};
$('btn-otp-verify').onclick = async () => {
  const r = await apiPost('/api/auth/otp/verify', { code: $('in-otp-code').value.trim() });
  if (r.ok && r.data && r.data.profile) {
    account = r.data.profile;
    paintProfile();
    toast('✔️ অ্যাকাউন্ট যাচাই হয়েছে — ব্যাজ যোগ হয়েছে!');
  } else toast((r.data && r.data.error) || 'যাচাই ব্যর্থ');
};
$('btn-qr-create').onclick = async () => {
  const r = await apiPost('/api/auth/qr/create', {});
  if (!r.ok || !r.data) return toast('QR বানানো যায়নি');
  const link = location.origin + location.pathname + '?qr=' + r.data.token;
  $('qr-line').innerHTML = 'কোড: <b>' + esc(r.data.token) + '</b> · লিংক: ' + esc(link) + '<br>৫ মিনিট মেয়াদ — অন্য ডিভাইসে লিংকটি খুললেই লগইন হয়ে যাবে।';
  const canvas = $('qr-canvas');
  if (canvas && typeof fpDrawQr === 'function') {
    try { fpDrawQr(canvas, link); canvas.classList.remove('hidden'); } catch { canvas.classList.add('hidden'); }
  }
};
$('btn-copy-profile-link').onclick = () => {
  copyText($('in-profile-link').value, '🔗 প্রোফাইল লিংক কপি হয়েছে');
};
$('btn-vanity').onclick = async () => {
  const wanted = Number($('in-vanity').value.trim());
  if (!wanted) return toast('আইডি লিখুন');
  fpAskConfirm('প্লেয়ার আইডি বদলাবেন?', 'নতুন আইডি হবে ' + wanted + ' — এটি একবারই করা যায়!', async () => {
    const r = await apiPost('/api/auth/vanity', { playerId: wanted });
    if (r.ok && r.data && r.data.profile) {
      account = r.data.profile;
      paintProfile(); paintProfileChip();
      toast('✨ নতুন প্লেয়ার আইডি: ' + wanted);
    } else toast((r.data && r.data.error) || 'Failed');
  });
};
$('btn-export').onclick = async () => {
  const r = await apiGet('/api/auth/export');
  if (!r.ok || !r.data) return toast('ডাউনলোড ব্যর্থ');
  const blob = new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'uno-adda-my-data.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('⬇️ আপনার তথ্য ডাউনলোড হয়েছে');
};
$('btn-delete-account').onclick = () => {
  fpAskConfirm('⚠️ অ্যাকাউন্ট মুছে ফেলবেন?', 'এটি স্থায়ী — কয়েন, রেকর্ড, বন্ধু সব মুছে যাবে। ফিরিয়ে আনা যাবে না!', async () => {
    const r = await apiPost('/api/auth/delete', { password: $('in-delete-pass').value });
    if (r.ok) { toast('অ্যাকাউন্ট মুছে ফেলা হয়েছে'); forceLogout(); }
    else toast((r.data && r.data.error) || 'Delete failed');
  });
};

// ------------------------------------------------------------ full history + replay lists
async function fpLoadHistoryFull() {
  const box = $('history-full');
  if (!box || !account) return;
  const mode = $('hist-mode') ? $('hist-mode').value : '';
  const result = $('hist-result') ? $('hist-result').value : '';
  const q = $('hist-q') ? $('hist-q').value.trim() : '';
  const params = new URLSearchParams();
  if (mode) params.set('mode', mode);
  if (result) params.set('result', result);
  if (q) params.set('q', q);
  const res = await apiGet('/api/history/full?' + params.toString());
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">History unavailable.</p>'; return; }
  const d = res.data;
  box.innerHTML = d.entries.length ? d.entries.map(h => `
    <div class="history-row"><span class="history-ic">${HISTORY_MODE_ICONS[h.mode] || '🎮'}</span>
      <span class="history-main"><b>${h.won ? '🏆 Won' : 'Lost'}${h.mode === 'ranked' ? ' <span class="rarity-chip rarity-rare">র‍্যাংকড</span>' : ''}</b><span class="muted">vs ${h.opponents.map(esc).join(', ') || '—'}</span></span>
      <span class="history-side">${h.coinsDelta ? `<span class="${h.coinsDelta > 0 ? 'delta-pos' : 'delta-neg'}">${h.coinsDelta > 0 ? '+' : ''}${fmtCoins(h.coinsDelta)} 🪙</span>` : ''}
      ${h.opponentPlayerId ? `<button class="btn small" data-rematch="${h.opponentPlayerId}">↩️ পাল্টা ম্যাচ</button>` : ''}
      <span class="muted">${relTime(h.createdAt)}</span></span>
    </div>`).join('') : '<p class="muted">এই ফিল্টারে কোনো ম্যাচ নেই।</p>';
  box.querySelectorAll('[data-rematch]').forEach(b => {
    b.onclick = () => {
      $('profile-modal').classList.add('hidden');
      fpStartNotifyRoom('revenge', { playerId: Number(b.dataset.rematch), name: '' });
    };
  });
  const oppBox = $('history-opponents');
  if (oppBox) {
    oppBox.innerHTML = d.perOpponent.length ? d.perOpponent.map(o => `
      <div class="friend-row"><span class="friend-main"><b>${esc(o.name)}</b><span class="muted">রেকর্ড ${o.w}–${o.l}</span></span>
      ${o.playerId ? `<button class="btn small" data-opp-rematch="${o.playerId}">↩️ পাল্টা ম্যাচ</button>` : ''}</div>`).join('')
      : '<p class="muted">এখনো 1v1 রেকর্ড নেই।</p>';
    oppBox.querySelectorAll('[data-opp-rematch]').forEach(b => {
      b.onclick = () => {
        $('profile-modal').classList.add('hidden');
        fpStartNotifyRoom('revenge', { playerId: Number(b.dataset.oppRematch), name: '' });
      };
    });
  }
  fpDrawFormGraph(d.form || []);
}
function fpDrawFormGraph(form) {
  const canvas = $('form-graph');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  if (!form.length) { ctx.fillStyle = '#9aa3b2'; ctx.font = '12px sans-serif'; ctx.fillText('এখনো কোনো ম্যাচ নেই', 8, H / 2); return; }
  const rows = [...form].reverse();
  const bw = Math.max(4, Math.floor(W / 30) - 2);
  rows.forEach((g, i) => {
    const h = g.won ? H - 14 : Math.round(H * 0.38);
    ctx.fillStyle = g.won ? '#22c55e' : '#ef4444';
    ctx.fillRect(4 + i * (bw + 2), H - h - 4, bw, h);
  });
  ctx.fillStyle = '#9aa3b2';
  ctx.font = '10px sans-serif';
  ctx.fillText('সবুজ = জয় · লাল = হার (বাম → ডান: পুরনো → নতুন)', 4, 10);
}
if ($('btn-hist-filter')) $('btn-hist-filter').onclick = () => fpLoadHistoryFull();
async function fpLoadReplayBookmarks() {
  const box = $('replay-bookmarks');
  if (!box || !account) return;
  const res = await apiGet('/api/replays/bookmarks');
  if (!res.ok || !res.data || !res.data.bookmarks.length) { box.innerHTML = ''; return; }
  box.innerHTML = '<h4 class="profile-h">🔖 রিপ্লে বুকমার্ক</h4>' + res.data.bookmarks.map(b => `
    <div class="history-row"><span class="history-ic">🔖</span>
      <span class="history-main"><b>${esc(b.label || 'Bookmark')}</b><span class="muted">${esc(b.mode)} · ধাপ ${b.frameIdx + 1}</span></span>
      <span class="history-side"><button class="btn small primary" data-bm-open="${b.replayId}:${b.frameIdx}">▶ যান</button>
      <button class="btn small" data-bm-del="${b.id}">✕</button></span></div>`).join('');
  box.querySelectorAll('[data-bm-open]').forEach(btn => {
    btn.onclick = async () => {
      const [rid, frame] = btn.dataset.bmOpen.split(':').map(Number);
      await openReplay(rid);
      replayIdx = frame;
      paintReplayFrame();
    };
  });
  box.querySelectorAll('[data-bm-del]').forEach(btn => {
    btn.onclick = async () => { await apiPost('/api/replays/bookmarks/delete', { id: Number(btn.dataset.bmDel) }); fpLoadReplayBookmarks(); };
  });
}
async function fpLoadReplayCollection() {
  const box = $('replay-collection');
  if (!box || !account) return;
  const res = await apiGet('/api/replays/collection');
  if (!res.ok || !res.data || !res.data.comebacks.length) { box.innerHTML = ''; return; }
  box.innerHTML = '<h4 class="profile-h">🔥 সেরা কামব্যাক সংগ্রহ</h4>' + res.data.comebacks.map(r => `
    <div class="history-row"><span class="history-ic">🔥</span>
      <span class="history-main"><b>🏆 ${esc(r.winnerName || 'Comeback')}</b><span class="muted">${r.players.map(esc).join(' · ')}</span></span>
      <span class="history-side"><button class="btn small primary" data-cb-open="${r.id}">▶ Watch</button></span></div>`).join('');
  box.querySelectorAll('[data-cb-open]').forEach(btn => { btn.onclick = () => openReplay(Number(btn.dataset.cbOpen)); });
}
// Combo preview: tap a skin/frame প্রিভিউ to see them together.
const fpCombo = { skin: null, frame: null };
function fpComboPreview(spec) {
  const [kind, key] = spec.split(':');
  if (kind === 'skin') fpCombo.skin = key; else fpCombo.frame = key;
  const box = $('combo-preview');
  if (!box) return;
  const skin = fpCombo.skin || (account && account.cardSkin) || 'classic';
  const frame = fpCombo.frame || (account && account.avatarFrame) || 'none';
  box.innerHTML = `
    <span class="cosmetic-swatch card back skin-${skin}"><span>A</span></span>
    <span class="cosmetic-swatch avatar av0${frame !== 'none' ? ' frame-' + frame : ''}"></span>
    <span class="muted">স্কিন: <b>${esc(skin)}</b> · ফ্রেম: <b>${esc(frame)}</b>${skin === 'gold' && frame === 'gold' ? ' — ✨ রয়েল সেট ইফেক্ট সক্রিয় হবে!' : ''}</span>`;
}

// ------------------------------------------------------------ wake lock during matches
let fpWakeLock = null;
setInterval(async () => {
  const want = fpSettings().wakeLock && $('view-game') && !$('view-game').classList.contains('hidden');
  try {
    if (want && !fpWakeLock && navigator.wakeLock) fpWakeLock = await navigator.wakeLock.request('screen');
    if (!want && fpWakeLock) { await fpWakeLock.release(); fpWakeLock = null; }
  } catch { /* wake lock is best-effort */ }
}, 5000);

// ------------------------------------------------------------ entry hooks: summary, saved logins, tour
let fpEntryDone = false;
function fpOnEntry() {
  fpApplySettings();
  if (account && sessionToken) {
    try {
      const saved = JSON.parse(localStorage.getItem('uno-adda-saved-logins') || '[]');
      const mine = saved.find(s => s.playerId === account.playerId);
      if (mine) { mine.token = sessionToken; mine.name = account.name; }
      else saved.push({ playerId: account.playerId, name: account.name, token: sessionToken });
      localStorage.setItem('uno-adda-saved-logins', JSON.stringify(saved.slice(-4)));
    } catch { /* storage unavailable */ }
  }
  if (fpPendingQr && !fpEntryDone) {
    fpEntryDone = true;
    const token = fpPendingQr; fpPendingQr = null;
    fpQrRedeem(token);
    return;
  }
  fpEntryDone = true;
  fpLoadSummary();
  // v5.26.4 FIX-3 (7.1): the once-per-build feature tour is the
  // third login-time fullscreen overlay — same entry-overlay gate,
  // so it can never cover the header during the welcome toast either.
  // Once-per-build rule and content are unchanged.
  deferUntilEntryClear(fpMaybeTour, 'tour');
  if (fpPendingPlayer && account) {
    const pid = fpPendingPlayer; fpPendingPlayer = null;
    setTimeout(() => openPlayerProfile(pid), 400);
  }
  // Golden set effect on the game table when the Royal set is active.
  if (account && account.cosmetics && account.cosmetics.setEffect === 'golden') {
    $('view-game').classList.add('set-golden');
  }
}
// Missed-while-offline summary card on the home screen.
async function fpLoadSummary() {
  const card = $('summary-card');
  if (!card || !account) return;
  const res = await apiGet('/api/notifications/summary');
  if (!res.ok || !res.data) { card.classList.add('hidden'); return; }
  const s = res.data;
  const rows = [];
  if (Array.isArray(s.missed) && s.missed.length) {
    rows.push('🔔 ' + s.missed.length + 'টি নতুন নোটিফিকেশন এসেছে');
    rows.push(...s.missed.slice(0, 3).map(n => '· ' + esc(n.title)));
  }
  if (s.friendRequests) rows.push('👥 ' + s.friendRequests + 'টি বন্ধুর রিকোয়েস্ট অপেক্ষা করছে');
  if (s.claimable) rows.push('🎯 ' + s.claimable + 'টি মিশন পুরস্কার নেওয়ার মতো আছে');
  if (s.clanBox) rows.push('🎁 ক্ল্যান উপহার বক্স তৈরি — ক্ল্যান পেজে যান');
  if (s.comeback) rows.push('🔥 কামব্যাক বোনাস পাওয়া যাচ্ছে — রিওয়ার্ড পেজে দেখুন');
  if (!rows.length) { card.classList.add('hidden'); return; }
  $('summary-body').innerHTML = rows.join('<br>');
  card.classList.remove('hidden');
}
$('btn-summary-dismiss').onclick = async () => {
  $('summary-card').classList.add('hidden');
  await apiPost('/api/notifications/summary/seen', {});
};
// Feature tour: shown once per client build, after login.
function fpMaybeTour() {
  try {
    if (CLIENT_BUILD === 'sheru-house-1') return; // Sheru release: tour still suppressed (content predates clan/ranked era fixes; no Sheru mention); rewrite content before re-enabling.
    if (localStorage.getItem('uno-adda-tour-seen') === CLIENT_BUILD) return;
    if (!account) return;
    // v5.26.9 fix #5: stored ref ($() cannot see a detached node);
    // goes through the entry-overlay queue, so it can never stack on
    // the announcement — it waits detached until its turn.
    const modal = entryOverlayEl('tour-modal');
    if (!modal) return;
    const body = modal.querySelector('#tour-body');
    if (!body) return;
    body.innerHTML = `
      <p>🎉 <b>নতুন ফিচার ট্যুর</b> — এই আপডেটে যা যা এসেছে:</p>
      <ul class="help-list">
        <li>📅 সাপ্তাহিক মিশন + সব-শেষ বোনাস (মিশন মেনুতে)</li>
        <li>⭐ বন্ধুদের স্টার করুন, ফলো করুন, আইডি/ফোন/কন্টাক্ট দিয়ে খুঁজুন</li>
        <li>🏰 ক্ল্যান: লেভেল, যুদ্ধ, ট্রেজারি, ভূমিকা, জোট — সব ক্ল্যান পেজে</li>
        <li>📊 র‍্যাংকড: রেটিং ইতিহাস ও ব্যাখ্যা, টায়ার পুরস্কার, লাইভ টপ ম্যাচ দেখা</li>
        <li>⚔️ চ্যালেঞ্জ বোর্ড, রিভেঞ্জ ও সম্মানের চ্যালেঞ্জ</li>
        <li>🎬 রিপ্লে: হাইলাইট, গতি, বুকমার্ক, ভিডিও সেভ, কামব্যাক সংগ্রহ</li>
        <li>❓ হেল্প: নিয়মের গাইড, প্র্যাকটিস, Q&A, সাপোর্ট টিকিট</li>
        <li>⚙️ নতুন সেটিংস ও অ্যাকাউন্ট টুলস — প্রোফাইল পেজে</li>
      </ul>`;
    entryOverlayTake('tour-modal');
  } catch { /* storage unavailable */ }
}
// v5.26.9 fix #5: the close button lives inside the (detached)
// tour modal, so $() cannot reach it — use the stored ref. Dismiss
// goes through the manager: detach + advance the entry queue.
const _tourCloseBtn = entryOverlayEl('tour-modal')
  ? entryOverlayEl('tour-modal').querySelector('#btn-tour-close')
  : $('btn-tour-close');
if (_tourCloseBtn) _tourCloseBtn.onclick = () => {
  entryOverlayDismiss('tour-modal');
  try { localStorage.setItem('uno-adda-tour-seen', CLIENT_BUILD); } catch { /* ignore */ }
};

// ------------------------------------------------------------ inbox kind tabs + live challenge popup
let fpInboxKind = '';
let fpSeenNotifIds = null;
function fpRenderInboxTabs(kindCounts) {
  const box = $('inbox-tabs');
  if (!box) return;
  const kinds = Object.keys(kindCounts || {}).filter(k => kindCounts[k] > 0);
  box.innerHTML = ['<button class="inbox-tab' + (fpInboxKind === '' ? ' on' : '') + '" data-kind="">সব</button>',
    ...kinds.map(k => `<button class="inbox-tab${fpInboxKind === k ? ' on' : ''}" data-kind="${k}">${esc(NOTIF_KIND_LABELS[k] || k)} (${kindCounts[k]})</button>`)].join('');
  box.querySelectorAll('[data-kind]').forEach(b => {
    b.onclick = () => { fpInboxKind = b.dataset.kind; openInbox(); };
  });
}
const NOTIF_KIND_LABELS = {
  friend: 'বন্ধু', room: 'রুম', reward: 'পুরস্কার', gift: 'উপহার', vip: 'VIP',
  tournament: 'টুর্নামেন্ট', admin: 'অ্যাডমিন', clan: 'ক্ল্যান', division: 'ডিভিশন',
  h2h: 'চ্যালেঞ্জ', call: 'কল', system: 'সিস্টেম', revenge: 'রিভেঞ্জ', honor: 'সম্মান',
  challenge: 'চ্যালেঞ্জ', alliance: 'জোট', training: 'প্রশিক্ষণ', otp: 'কোড', follow: 'ফলো',
  war: 'ক্ল্যান যুদ্ধ', qa: 'Q&A', security: 'নিরাপত্তা', notice: 'খবর', replay: 'রিপ্লে',
  friend_request: 'ফ্রেন্ড রিকোয়েস্ট', announcement: 'ঘোষণা', dm: 'মেসেজ', clan_announce: 'ক্ল্যান ঘোষণা',
};
let fpPopNotif = null;
function fpMaybeLivePopup(notifications) {
  if (!fpSeenNotifIds) { fpSeenNotifIds = new Set(notifications.map(n => n.id)); return; }
  const fresh = notifications.find(n => !n.read && !fpSeenNotifIds.has(n.id)
    && ['challenge', 'revenge', 'honor', 'h2h', 'alliance', 'training'].includes(n.kind)
    && typeof n.meta === 'string' && /^[A-Z0-9]{6}$/.test(n.meta));
  notifications.forEach(n => fpSeenNotifIds.add(n.id));
  if (!fresh) return;
  fpPopNotif = fresh;
  $('challenge-pop-title').textContent = fresh.title;
  $('challenge-pop-body').textContent = fresh.body || '';
  $('challenge-pop').classList.remove('hidden');
}
$('btn-chpop-decline').onclick = async () => {
  $('challenge-pop').classList.add('hidden');
  if (fpPopNotif) await apiPost('/api/notifications/read', { id: fpPopNotif.id });
  fpPopNotif = null;
  refreshNotifications(false);
};
$('btn-chpop-accept').onclick = async () => {
  $('challenge-pop').classList.add('hidden');
  const n = fpPopNotif; fpPopNotif = null;
  if (!n) return;
  await apiPost('/api/notifications/read', { id: n.id });
  if (typeof n.meta === 'string' && n.meta) joinRoomWith(n.meta, false);
};

// ------------------------------------------------------------ friends: find / contacts / following
function fpPaintFindResults(box, players, emptyMsg) {
  box.innerHTML = players.length ? players.map(p => `
    <div class="friend-row">${avatarHtml(p)}<span class="friend-main tap-profile" data-profile="${p.playerId}"><b>${esc(p.name)}</b>
      <span class="muted">ID ${p.playerId} · ${p.online ? '🟢 অনলাইন' : '⚪ অফলাইন'}</span></span>
      ${p.state === 'friends' ? '<span class="title-tag">✓ বন্ধু</span>'
        : p.state === 'out' ? '<span class="title-tag">Request sent</span>'
        : `<button class="btn small primary" data-find-add="${p.playerId}">➕ Add</button>`}</div>`).join('')
    : '<p class="muted">' + emptyMsg + '</p>';
  box.querySelectorAll('[data-profile]').forEach(el => { el.onclick = () => openPlayerProfile(Number(el.dataset.profile)); });
  box.querySelectorAll('[data-find-add]').forEach(b => {
    b.onclick = async () => {
      const r = await apiPost('/api/friends/request', { playerId: Number(b.dataset.findAdd) });
      toast(r.ok ? 'Friend request sent ✓' : ((r.data && r.data.error) || 'Failed'));
      if (r.ok) loadFriends();
    };
  });
}
$('btn-friend-find').onclick = async () => {
  const q = $('in-friend-find').value.trim();
  const box = $('friend-find-results');
  if (!q) { box.innerHTML = ''; return; }
  const res = await apiGet('/api/friends/find?q=' + encodeURIComponent(q));
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">খোঁজা যায়নি।</p>'; return; }
  fpPaintFindResults(box, res.data.players || [], 'কেউ পাওয়া যায়নি — আইডি বা ফোন নম্বর যাচাই করুন।');
};
$('btn-contacts').onclick = async () => {
  let tels = [];
  if (navigator.contacts && navigator.contacts.select) {
    try {
      const picked = await navigator.contacts.select(['tel'], { multiple: true });
      tels = picked.flatMap(c => c.tel || []);
    } catch { /* user cancelled */ }
  }
  if (!tels.length) {
    const manual = window.prompt('কন্টাক্টের ফোন নম্বরগুলো কমা দিয়ে লিখুন (যেমন 017..., 018...):');
    if (!manual) return;
    tels = manual.split(/[\s,]+/).filter(Boolean);
  }
  if (!tels.length) return;
  const res = await apiPost('/api/friends/contacts', { phones: tels });
  const box = $('friend-find-results');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">খোঁজা যায়নি।</p>'; return; }
  if ((res.data.players || []).length) {
    box.innerHTML = '<p class="muted">📇 কন্টাক্টে পাওয়া খেলোয়াড়:</p><div id="contacts-results"></div>';
    fpPaintFindResults($('contacts-results'), res.data.players, '');
  } else {
    box.innerHTML = '<p class="muted">কন্টাক্টে কোনো UNO Adda খেলোয়াড় পাওয়া যায়নি।</p>';
  }
};
async function fpLoadFollowing() {
  const box = $('following-list');
  if (!box || !account) return;
  const res = await apiGet('/api/following');
  if (!res.ok || !res.data) { box.innerHTML = ''; return; }
  box.innerHTML = res.data.following.length ? '<h4 class="profile-h">🌟 ফলো করছেন</h4>' + res.data.following.map(p => `
    <div class="friend-row">${avatarHtml(p)}<span class="friend-main tap-profile" data-profile="${p.playerId}"><b>${esc(p.name)}</b>
      <span class="muted">${p.online ? '🟢 অনলাইন' : '⚪ অফলাইন'}</span></span>
      <button class="btn small" data-unfollow="${p.playerId}">Unfollow</button></div>`).join('') : '';
  box.querySelectorAll('[data-profile]').forEach(el => { el.onclick = () => openPlayerProfile(Number(el.dataset.profile)); });
  box.querySelectorAll('[data-unfollow]').forEach(b => {
    b.onclick = async () => { await apiPost('/api/unfollow', { playerId: Number(b.dataset.unfollow) }); fpLoadFollowing(); };
  });
}

// ------------------------------------------------------------ clan extras
const CLAN_ROLE_LABELS = { leader: '👑 লিডার', 'co-leader': '⭐ কো-লিডার', elder: '🌿 এল্ডার', member: 'সদস্য' };
async function fpRenderClanExtra() {
  const box = $('clan-extra');
  if (!box) return;
  const [detail, war, missions, ally] = await Promise.all([
    apiGet('/api/clans/detail'), apiGet('/api/clans/war'), apiGet('/api/clans/missions'), apiGet('/api/clans/alliances'),
  ]);
  if (!detail.ok || !detail.data || !detail.data.clan) { box.innerHTML = ''; return; }
  const c = detail.data.clan;
  const myRole = c.myRole;
  const canManage = myRole === 'leader' || myRole === 'co-leader';
  const xpPct = c.xpNext ? Math.min(100, Math.round((c.xp / c.xpNext) * 100)) : 100;
  const warData = war.ok && war.data ? war.data : null;
  const allyData = ally.ok && ally.data ? ally.data : { alliances: [], incoming: [], outgoing: [] };
  const memberRow = (m, manage) => `
    <div class="friend-row"><span class="friend-main"><b>${esc(m.name)}</b> <span class="role-tag">${CLAN_ROLE_LABELS[m.role] || m.role}</span>
      <span class="muted">${m.online ? '🟢 অনলাইন' : 'শেষ সক্রিয় ' + relTime(m.lastSeenAt)} · এই সপ্তাহে অবদান ${m.contribPoints} পয়েন্ট · 🪙 ${m.contribCoins}</span></span>
      ${manage && myRole === 'leader' && m.playerId !== account.playerId ? `<select data-role="${m.playerId}">
        ${['member', 'elder', 'co-leader'].map(r => `<option value="${r}"${m.role === r ? ' selected' : ''}>${CLAN_ROLE_LABELS[r]}</option>`).join('')}</select>` : ''}</div>`;
  box.innerHTML = `
    ${c.announcement ? `<div class="clan-announce">📢 ${esc(c.announcement)}</div>` : ''}
    <div class="mission-row"><span class="mission-main"><b>🏰 লেভেল ${c.level}</b>
      <span class="mission-bar"><span class="mission-fill" style="width:${xpPct}%"></span></span>
      <span class="muted">XP ${c.xp}${c.xpNext ? ' / ' + c.xpNext : ' (সর্বোচ্চ)'} · আপনার ভূমিকা: ${CLAN_ROLE_LABELS[myRole] || myRole}</span></span></div>
    <div class="friend-row"><span class="friend-main"><b>💰 ট্রেজারি: 🪙 ${fmtCoins(c.treasury)}</b>
      <span class="muted">দান করুন — লিডার সদস্যদের বণ্টন করতে পারেন</span></span>
      <input id="in-treasury" type="number" min="1" placeholder="পরিমাণ" style="width:90px">
      <button id="btn-treasury" class="btn small primary">দান</button>
      ${canManage ? '<button id="btn-treasury-dist" class="btn small">বণ্টন</button>' : ''}</div>
    ${warData ? `<div class="mission-row"><span class="mission-main"><b>⚔️ ক্ল্যান যুদ্ধ (এই সপ্তাহ)</b>
      <span class="muted">আমাদের XP: ${warData.myClanXp} · ${warData.standings.slice(0, 5).map(s => esc(s.tag) + ' ' + s.xp).join(' · ') || '—'}${warData.lastWinner ? ' · গত সপ্তাহের বিজয়ী: ' + esc(warData.lastWinner) : ''}</span></span></div>` : ''}
    ${missions.ok && missions.data ? missions.data.missions.map(m => `
      <div class="mission-row ${m.done ? 'done' : ''}"><span class="mission-main"><b>🎯 ${esc(m.label)}</b>
        <span class="muted">${m.progress}/${m.target} · 🪙 ${m.reward} (সবার জন্য)</span></span>
        ${m.claimed ? '<span class="badge ready">✓</span>' : m.done ? `<button class="btn small primary" data-clan-mission="${m.key}">Claim</button>` : '<span class="badge">চলছে</span>'}</div>`).join('') : ''}
    ${c.boxPending ? '<button id="btn-clan-box" class="btn primary">🎁 ক্ল্যান উপহার বক্স খুলুন</button>' : ''}
    <p class="muted">🔗 আমন্ত্রণ কোড: <b>${esc(c.inviteCode || '')}</b> — বন্ধুকে দিন, সে ক্ল্যান খোঁজায় কোডটি বসালেই যোগ দিতে পারবে।</p>
    ${canManage ? `
      <div class="clan-manage">
        <input id="in-clan-announce" type="text" maxlength="200" placeholder="📢 ঘোষণা লিখুন" value="${esc(c.announcement || '')}">
        <button id="btn-clan-announce" class="btn small">ঘোষণা সেভ</button>
        <input id="in-clan-logo" type="text" maxlength="80" placeholder="🎨 লোগো (ইমোজি বা টেক্সট)" value="${esc(c.logo && c.logo !== '🏰' ? c.logo : '')}">
        <button id="btn-clan-logo" class="btn small">লোগো সেভ</button>
        <input id="in-clan-rename" type="text" maxlength="24" placeholder="নতুন নাম (৩০ দিনে একবার)">
        <button id="btn-clan-rename" class="btn small">নাম বদল</button>
        <label class="check-row"><input id="in-clan-joinmode" type="checkbox" ${c.joinMode === 'apply' ? 'checked' : ''}> আবেদন করে যোগ (লিডার অনুমোদন লাগবে)</label>
      </div>
      ${c.applications.length ? '<h4 class="profile-h">📝 যোগদানের আবেদন</h4>' + c.applications.map(a => `
        <div class="friend-row"><span class="friend-main"><b>${esc(a.name)}</b><span class="muted">ID ${a.playerId}</span></span>
          <button class="btn small primary" data-app-yes="${a.id}">✓</button>
          <button class="btn small danger" data-app-no="${a.id}">✕</button></div>`).join('') : ''}
      <h4 class="profile-h">👥 সদস্য সক্রিয়তা ও ভূমিকা</h4>` + c.members.map(m => memberRow(m, true)).join('')
      : `
      <h4 class="profile-h">👥 সদস্য সক্রিয়তা ও অবদান</h4>` + c.members.map(m => memberRow(m, false)).join('')}
    <h4 class="profile-h">🤝 ক্ল্যান জোট</h4>
    ${allyData.alliances.length ? allyData.alliances.map(a => `
      <div class="friend-row"><span class="friend-main"><b>${esc(a.other.name)} [${esc(a.other.tag)}]</b><span class="muted">সক্রিয় জোট</span></span>
        ${canManage ? `<button class="btn small primary" data-ally-friendly="${a.id}">⚔️ ফ্রেন্ডলি ম্যাচ</button>` : ''}</div>`).join('') : ''}
    ${allyData.incoming.length ? allyData.incoming.map(a => `
      <div class="friend-row"><span class="friend-main"><b>${esc(a.other.name)} [${esc(a.other.tag)}]</b><span class="muted">জোটের প্রস্তাব এসেছে</span></span>
        ${canManage ? `<button class="btn small primary" data-ally-yes="${a.id}">✓ গ্রহণ</button>
        <button class="btn small danger" data-ally-no="${a.id}">✕</button>` : ''}</div>`).join('') : ''}
    ${allyData.outgoing.length ? allyData.outgoing.map(a => `
      <div class="friend-row"><span class="friend-main"><b>${esc(a.other.name)} [${esc(a.other.tag)}]</b><span class="muted">প্রস্তাব অপেক্ষমাণ</span></span></div>`).join('') : ''}
    ${!allyData.alliances.length && !allyData.incoming.length && !allyData.outgoing.length ? '<p class="muted">এখনো কোনো জোট নেই।</p>' : ''}
    ${canManage ? `<div class="row-inline"><input id="in-ally-tag" type="text" maxlength="5" placeholder="অন্য ক্ল্যানের TAG">
      <button id="btn-ally-propose" class="btn small">জোট প্রস্তাব</button>
      <button id="btn-clan-tourney" class="btn small">🏆 ক্ল্যান টুর্নামেন্ট বানান</button></div>` : ''}
    ${c.events && c.events.length ? '<h4 class="profile-h">📰 সাম্প্রতিক ঘটনা</h4>' + c.events.map(e => `
      <div class="history-row"><span class="history-main"><span class="muted">${esc(e.text)}</span></span>
      <span class="history-side"><span class="muted">${relTime(e.createdAt)}</span></span></div>`).join('') : ''}`;
  const wire = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
  wire('btn-treasury', async () => {
    const amount = Math.floor(Number($('in-treasury').value));
    if (!amount || amount < 1) return toast('পরিমাণ দিন');
    const r = await apiPost('/api/clans/treasury/donate', { amount });
    if (r.ok && r.data) { setCoins(r.data.coins); toast('💰 ট্রেজারিতে দান হয়েছে'); fpRenderClanExtra(); }
    else toast((r.data && r.data.error) || 'Failed');
  });
  wire('btn-treasury-dist', async () => {
    const r = await apiPost('/api/clans/treasury/distribute', {});
    toast(r.ok ? '💰 ট্রেজারি বণ্টন হয়েছে!' : ((r.data && r.data.error) || 'Failed'));
    if (r.ok) fpRenderClanExtra();
  });
  wire('btn-clan-box', async () => {
    const r = await apiPost('/api/clans/box/claim', {});
    if (r.ok && r.data) { setCoins(r.data.coins); toast('🎁 ক্ল্যান বক্স: +' + r.data.prize + ' কয়েন!'); }
    else toast((r.data && r.data.error) || 'Failed');
    fpRenderClanExtra();
  });
  wire('btn-clan-announce', async () => {
    const r = await apiPost('/api/clans/update', { announcement: $('in-clan-announce').value });
    toast(r.ok ? '📢 ঘোষণা সেভ হয়েছে' : ((r.data && r.data.error) || 'Failed'));
    if (r.ok) fpRenderClanExtra();
  });
  wire('btn-clan-logo', async () => {
    const r = await apiPost('/api/clans/update', { logo: $('in-clan-logo').value });
    toast(r.ok ? '🎨 লোগো সেভ হয়েছে' : ((r.data && r.data.error) || 'Failed'));
    if (r.ok) fpRenderClanExtra();
  });
  wire('btn-clan-rename', async () => {
    const r = await apiPost('/api/clans/update', { name: $('in-clan-rename').value.trim() });
    toast(r.ok ? '✏️ ক্ল্যানের নাম বদল হয়েছে' : ((r.data && r.data.error) || 'Failed'));
    if (r.ok) { fpRenderClanExtra(); refreshClanMine(); }
  });
  const jm = $('in-clan-joinmode');
  if (jm) jm.onchange = async () => {
    await apiPost('/api/clans/update', { joinMode: jm.checked ? 'apply' : 'open' });
    toast('⚙️ যোগদানের নিয়ম বদল হয়েছে');
  };
  wire('btn-ally-propose', async () => {
    const r = await apiPost('/api/clans/alliance', { tag: $('in-ally-tag').value.trim() });
    toast(r.ok ? '🤝 জোট প্রস্তাব পাঠানো হয়েছে' : ((r.data && r.data.error) || 'Failed'));
    if (r.ok) fpRenderClanExtra();
  });
  wire('btn-clan-tourney', async () => {
    const r = await apiPost('/api/clans/tournament', {
      name: c.name + ' কাপ',
      startsAt: Date.now() + 60 * 60 * 1000,
    });
    toast(r.ok ? '🏆 ক্ল্যান টুর্নামেন্ট তৈরি! টুর্নামেন্ট পেজে দেখুন' : ((r.data && r.data.error) || 'Failed'));
  });
  box.querySelectorAll('[data-clan-mission]').forEach(b => {
    b.onclick = async () => {
      const r = await apiPost('/api/clans/missions/claim', { key: b.dataset.clanMission });
      if (r.ok && r.data) { setCoins(r.data.coins); toast('🎯 ক্ল্যান মিশন: +' + r.data.reward + ' কয়েন!'); }
      else toast((r.data && r.data.error) || 'Failed');
      fpRenderClanExtra();
    };
  });
  box.querySelectorAll('[data-app-yes], [data-app-no]').forEach(b => {
    b.onclick = async () => {
      const appId = Number(b.dataset.appYes || b.dataset.appNo);
      const r = await apiPost('/api/clans/applications/decide', { id: appId, accept: !!b.dataset.appYes });
      toast(r.ok ? 'সিদ্ধান্ত নেওয়া হয়েছে' : ((r.data && r.data.error) || 'Failed'));
      fpRenderClanExtra(); refreshClanMine();
    };
  });
  box.querySelectorAll('[data-role]').forEach(sel => {
    sel.onchange = async () => {
      const r = await apiPost('/api/clans/role', { playerId: Number(sel.dataset.role), role: sel.value });
      toast(r.ok ? 'ভূমিকা বদল হয়েছে' : ((r.data && r.data.error) || 'Failed'));
      fpRenderClanExtra();
    };
  });
  box.querySelectorAll('[data-ally-yes], [data-ally-no]').forEach(b => {
    b.onclick = async () => {
      const id = Number(b.dataset.allyYes || b.dataset.allyNo);
      const r = await apiPost('/api/clans/alliance/decide', { id, accept: !!b.dataset.allyYes });
      toast(r.ok ? (b.dataset.allyYes ? '🤝 জোট সক্রিয়!' : 'প্রস্তাব বাতিল হয়েছে') : ((r.data && r.data.error) || 'Failed'));
      fpRenderClanExtra();
    };
  });
  box.querySelectorAll('[data-ally-friendly]').forEach(b => {
    b.onclick = () => {
      $('clan-modal').classList.add('hidden');
      fpStartNotifyRoom('alliance', { allianceId: Number(b.dataset.allyFriendly) });
    };
  });
}
$('btn-clan-search').onclick = async () => {
  const params = new URLSearchParams();
  const q = $('in-clan-search').value.trim();
  const district = $('in-clan-district').value.trim();
  const lang = $('in-clan-lang').value.trim();
  const level = $('in-clan-level').value.trim();
  if (q) params.set('q', q);
  if (district) params.set('district', district);
  if (lang) params.set('language', lang);
  if (level) params.set('level', level);
  const res = await apiGet('/api/clans/search?' + params.toString());
  const box = $('clan-search-results');
  if (!res.ok || !res.data) { box.innerHTML = '<p class="muted">খোঁজা যায়নি।</p>'; return; }
  box.innerHTML = res.data.clans.length ? res.data.clans.map(cl => `
    <div class="friend-row"><span class="friend-main"><b>${esc(cl.logo || '🏰')} ${esc(cl.name)} [${esc(cl.tag)}]</b>
      <span class="muted">লেভেল ${cl.level} · ${cl.members} সদস্য${cl.district ? ' · 📍 ' + esc(cl.district) : ''}${cl.language ? ' · 🗣️ ' + esc(cl.language) : ''} · ${cl.joinMode === 'apply' ? 'আবেদন লাগবে' : 'সরাসরি যোগ'}</span></span>
      <button class="btn small primary" data-clan-join="${cl.id}:${cl.joinMode}">${cl.joinMode === 'apply' ? '📝 আবেদন' : 'Join'}</button></div>`).join('')
    : '<p class="muted">কোনো ক্ল্যান মেলেনি।</p>';
  box.querySelectorAll('[data-clan-join]').forEach(b => {
    b.onclick = async () => {
      const [id, mode] = b.dataset.clanJoin.split(':');
      if (mode === 'apply') {
        const r = await apiPost('/api/clans/apply', { clanId: Number(id) });
        toast(r.ok ? '📝 আবেদন পাঠানো হয়েছে' : ((r.data && r.data.error) || 'Failed'));
      } else {
        const r = await apiPost('/api/clans/join', { clanId: Number(id) });
        toast(r.ok ? 'ক্ল্যানে যোগ দিয়েছেন! 🏰' : ((r.data && r.data.error) || 'Failed'));
        if (r.ok) refreshClan();
      }
    };
  });
};
$('btn-clan-joinlink').onclick = async () => {
  const code = $('in-clan-link-code').value.trim();
  if (!code) return toast('আমন্ত্রণ কোড দিন');
  const r = await apiPost('/api/clans/join-link', { code });
  toast(r.ok ? 'ক্ল্যানে যোগ দিয়েছেন! 🏰' : ((r.data && r.data.error) || 'Failed'));
  if (r.ok) refreshClan();
};
// ------------------------------------------------------------ challenges modal
async function fpOpenChallenges() {
  $('challenges-modal').classList.remove('hidden');
  fpLoadChallenges();
}
async function fpLoadChallenges() {
  const [me, board, leagues] = await Promise.all([
    apiGet('/api/challenges/me'), apiGet('/api/challenges/board'), apiGet('/api/leagues'),
  ]);
  if (me.ok && me.data) {
    const m = me.data;
    const got = (m.badges || []).filter(b => b.got);
    $('challenge-stats').innerHTML = 'আপনার চ্যালেঞ্জ স্ট্রিক: <b>' + m.streak + '</b> (সেরা: ' + (m.best || 0) + ')' +
      (got.length ? ' · ব্যাজ: ' + got.map(b => '🏅 স্ট্রিক ' + b.at).join(' ') : '') +
      '<br><span class="muted">জিতলেই স্ট্রিক বাড়ে — ৩, ৫, ১০ স্ট্রিকে ব্যাজ!</span>';
  }
  const bb = $('challenge-board-list');
  if (board.ok && board.data) {
    bb.innerHTML = board.data.challenges.length ? board.data.challenges.map(c => `
      <div class="friend-row"><span class="friend-main"><b>${esc(c.name)}</b><span class="muted">স্টেক 🪙 ${c.stake}${c.note ? ' · ' + esc(c.note) : ''} · ${relTime(c.createdAt)}</span></span>
        ${c.mine ? `<button class="btn small danger" data-ch-cancel="${c.id}">বাতিল</button>`
          : `<button class="btn small primary" data-ch-accept="${c.id}:${c.playerId}">⚔️ গ্রহণ</button>`}</div>`).join('')
      : '<p class="muted">এখনো কোনো ওপেন চ্যালেঞ্জ নেই — প্রথমটি পোস্ট করুন!</p>';
    bb.querySelectorAll('[data-ch-cancel]').forEach(b => {
      b.onclick = async () => { await apiPost('/api/challenges/board/cancel', { id: Number(b.dataset.chCancel) }); fpLoadChallenges(); };
    });
    bb.querySelectorAll('[data-ch-accept]').forEach(b => {
      b.onclick = () => {
        const [id, pid] = b.dataset.chAccept.split(':').map(Number);
        $('challenges-modal').classList.add('hidden');
        fpStartNotifyRoom('board', { boardId: id, playerId: pid });
      };
    });
  }
  const lb = $('league-list');
  if (leagues.ok && leagues.data) {
    lb.innerHTML = leagues.data.leagues.length ? leagues.data.leagues.map(l => `
      <div class="friend-row"><span class="friend-main"><b>🏆 ${esc(l.name)}</b><span class="muted">কোড ${esc(l.code)} · ${(l.table || []).length} জন</span></span></div>
      ${(l.table || []).map((s, i) => `<div class="friend-row"><span class="friend-main">${i + 1}. ${esc(s.name)}<span class="muted"> ${s.points} পয়েন্ট (${s.w}W/${s.l}L)</span></span></div>`).join('')}`).join('')
      : '<p class="muted">কোনো লিগে নেই — বন্ধুদের নিয়ে বানান!</p>';
  }
}
$('btn-challenges').onclick = fpOpenChallenges;
$('btn-challenges-close').onclick = () => $('challenges-modal').classList.add('hidden');
$('btn-ch-post').onclick = async () => {
  const stake = Math.floor(Number($('in-ch-stake').value)) || 0;
  const r = await apiPost('/api/challenges/board', { stake, note: $('in-ch-note').value.trim() });
  toast(r.ok ? '⚔️ চ্যালেঞ্জ পোস্ট হয়েছে!' : ((r.data && r.data.error) || 'Failed'));
  if (r.ok) fpLoadChallenges();
};
$('btn-league-create').onclick = async () => {
  const r = await apiPost('/api/leagues', { name: $('in-league-name').value.trim() });
  if (r.ok && r.data) toast('🏆 লিগ তৈরি! কোড: ' + r.data.code);
  else toast((r.data && r.data.error) || 'Failed');
  if (r.ok) fpLoadChallenges();
};
$('btn-league-join').onclick = async () => {
  const r = await apiPost('/api/leagues/join', { code: $('in-league-code').value.trim() });
  toast(r.ok ? '🏆 লিগে যোগ দিয়েছেন!' : ((r.data && r.data.error) || 'Failed'));
  if (r.ok) fpLoadChallenges();
};

// ------------------------------------------------------------ help centre
const HELP_TIPS = [
  'শেষ কার্ড ফেলার আগে UNO! বলতে ভুলবেন না — না বললে ২ কার্ড জরিমানা!',
  '+4 পেলে চ্যালেঞ্জ করুন — প্রতিপক্ষের হাতে মিলে যাওয়া কার্ড থাকলে তিনিই ৬ কার্ড নেবেন।',
  'Wild কার্ড শেষের দিকে রাখুন — যেকোনো সময় রং বদলাতে পারবেন।',
  'প্রতিপক্ষের কার্ড কম হলে রং বদলে দিন যাতে তার মিল না থাকে।',
  'স্ট্যাকিং চালু থাকলে +2-এর উপর +2 বা +4 ফেলা যায় — বড় পেনাল্টি জমে!',
  'রিভার্স কার্ড একা খেললে আবার আপনার পালা — ফিনিশিংয়ে দারুণ কাজে লাগে।',
  'ডিভিশনে ১০ মিনিটের ঘড়ি থাকে — সময় শেষে হাতের কার্ডের মান কম যার, সে জেতে।',
];
const HELP_GLOSSARY = [
  ['Wild', 'যেকোনো সময় ফেলা যায়; ফেলার পর রং বেছে নিতে হয়।'],
  ['Wild +4', 'পরের জন ৪ কার্ড তোলে (বা চ্যালেঞ্জ করে); রং বদলায়।'],
  ['Skip ⃠', 'পরের খেলোয়াড়ের পালা বাদ যায়।'],
  ['Reverse ⇄', 'খেলার দিক উল্টে যায়; ২ জনে আবার নিজের পালা।'],
  ['Draw +2', 'পরের জন ২ কার্ড তোলে ও পালা হারায়।'],
  ['স্ট্যাকিং', '+2 চলমান থাকলে +2/+4, +4 চলমান থাকলে শুধু +4 ফেলে জমা বাড়ানো যায়।'],
  ['UNO!', 'এক কার্ড বাকি থাকলে ডাকতে হয়; ভুললে ২ কার্ড জরিমানা।'],
  ['ELO', 'র‍্যাংকড রেটিং — জিতলে বাড়ে, হারলে কমে; টায়ার: Bronze→Diamond।'],
  ['Division', '১v১ লিগ: পয়েন্ট ধাপ (Div 9–4) ও রেটিং ধাপ (Div 3–1)।'],
  ['কয়েন', 'খেলার মুদ্রা — স্টেক, পুরস্কার ও কেনাকাটায় লাগে। আসল টাকা নয়।'],
];
const HELP_FAQ = [
  ['কয়েন শেষ হয়ে গেলে কী করব?', 'প্রতিদিন Daily Gift, মিশন, স্পিন ও কামব্যাক বোনাস থেকে ফ্রি কয়েন পাওয়া যায়।'],
  ['বন্ধুর সাথে খেলব কীভাবে?', 'Friends পেজ থেকে বন্ধু যোগ করুন, তারপর রুম বানিয়ে কোড পাঠান অথবা ⚔️ চ্যালেঞ্জ পাঠান।'],
  ['র‍্যাংকড আর Division-এর পার্থক্য কী?', 'র‍্যাংকড = ELO রেটিং ও টায়ার (Quick পেজে)। Division = ১৫ দিনের সিজনে ধাপে ধাপে ওঠা (Division টাইলে)।'],
  ['প্রোফাইল ছবি বদলাব কীভাবে?', 'প্রোফাইল পেজে নিজের ছবি আপলোডের অপশন আছে; না চাইলে অ্যাভাটার বেছে নিন।'],
  ['সমস্যা হলে কোথায় জানাব?', 'এই হেল্প পেজের সাপোর্ট ট্যাবে টিকিট পাঠান — স্ট্যাটাসও এখানেই দেখা যাবে। সাপোর্ট সময়: প্রতিদিন সকাল ৯টা – রাত ১০টা (ঢাকা)।'],
];
const HELP_RULE_CHANGES = [
  ['2026-11-23', 'ফিচার-পিকস আপডেট: ১১৫টি নতুন ফিচার যোগ হয়েছে (সাপ্তাহিক মিশন, ক্ল্যান যুদ্ধ, চ্যালেঞ্জ বোর্ড ইত্যাদি)।'],
  ['2026-11-22', 'Division মোড চালু: পয়েন্ট ধাপ ও রেটিং ধাপ, ১৫ দিনের সিজন।'],
  ['2026-11-22', 'স্ট্যাকিং নিয়ম স্পষ্ট করা হয়েছে: +2 চলমানে +2/+4; +4 চলমানে শুধু +4।'],
];
let fpHelpTab = 'rules';
function fpHelpCard(color, kind, value) {
  try { return cardHtml({ id: 'help-' + kind, color, kind, value }, null, false); } catch { return ''; }
}
function fpRenderHelp() {
  const body = $('help-body');
  if (!body) return;
  document.querySelectorAll('.help-tab').forEach(t => t.classList.toggle('on', t.dataset.htab === fpHelpTab));
  if (fpHelpTab === 'rules') {
    body.innerHTML = `
      <h4 class="profile-h">🎴 কীভাবে খেলবেন (ছবিসহ)</h4>
      <div class="help-cards">${fpHelpCard('red', 'number', 7)}${fpHelpCard('blue', 'skip', 0)}${fpHelpCard('green', 'reverse', 0)}${fpHelpCard('yellow', 'draw2', 0)}${fpHelpCard('wild', 'wild', 0)}${fpHelpCard('wild', 'wild4', 0)}</div>
      <ul class="help-list">
        <li>উপরের কার্ডের <b>রং, সংখ্যা বা চিহ্ন</b> মিলিয়ে কার্ড ফেলুন।</li>
        <li>মিল না থাকলে ডেক থেকে কার্ড তুলুন।</li>
        <li><b>Skip</b> = পরের জনের পালা বাদ · <b>Reverse</b> = দিক উল্টে যায় · <b>+2</b> = পরের জন ২ কার্ড তোলে।</li>
        <li><b>Wild</b> যেকোনো সময় ফেলা যায় ও রং বদলায়; <b>+4</b>-তে চ্যালেঞ্জ করা যায়।</li>
        <li>হাতে <b>১ কার্ড</b> বাকি থাকলে <b>UNO!</b> চাপুন — না হলে ২ কার্ড জরিমানা।</li>
        <li>সবার আগে হাত খালি করলেই রাউন্ড জয়!</li>
      </ul>
      <h4 class="profile-h">📜 নিয়ম বদলের ইতিহাস</h4>
      ${HELP_RULE_CHANGES.map(r => `<div class="history-row"><span class="history-main"><b>${r[0]}</b><span class="muted">${esc(r[1])}</span></span></div>`).join('')}
      <h4 class="profile-h">🎓 টিউটোরিয়াল</h4>
      <div id="help-tutorial"></div>
      <button id="btn-help-practice" class="btn primary">🤖 ঝুঁকিমুক্ত প্র্যাকটিস (বটের সাথে)</button>
      <button id="btn-help-training" class="btn">🎓 প্রশিক্ষণ রুম খুলুন</button>
      <p class="muted">হেল্পের সব লেখা অফলাইনেও পড়া যায় — পেজটি ক্যাশে থাকে।</p>`;
    fpLoadTutorial();
    $('btn-help-practice').onclick = async () => {
      $('help-modal').classList.add('hidden');
      await apiPost('/api/help/tutorial', { step: 'practice_done' });
      openMode('bots');
      toast('🤖 প্র্যাকটিস মোড — বটের সাথে খেলে শিখুন!');
    };
    $('btn-help-training').onclick = () => {
      $('help-modal').classList.add('hidden');
      fpStartNotifyRoom('training', {});
    };
  } else if (fpHelpTab === 'modes') {
    body.innerHTML = `
      <h4 class="profile-h">🎮 মোড অনুযায়ী হেল্প</h4>
      <ul class="help-list">
        <li><b>⚡ Quick Match:</b> লাইভ খেলোয়াড়ের সাথে স্টেক ম্যাচ; র‍্যাংকড হলে ELO বদলায়।</li>
        <li><b>🤖 Vs Bots:</b> যেকোনো সময় অনুশীলন; কঠিনতা বেছে নেওয়া যায়।</li>
        <li><b>🌈 Go Wild:</b> সব কার্ড Wild — বিশৃঙ্খল মজা!</li>
        <li><b>👥 Friends:</b> রুম কোড দিয়ে বন্ধুদের সাথে; ভয়েস চ্যাটও আছে।</li>
        <li><b>🏆 Division:</b> ১v১ লিগ — উপরের ডিভিশনে উঠুন, সিজন শেষে পুরস্কার।</li>
        <li><b>💀 Hardcore:</b> অভিজ্ঞদের জন্য কঠিন নিয়মের মোড।</li>
        <li><b>🏟️ Tournament:</b> ব্র্যাকেট আকারে নকআউট প্রতিযোগিতা।</li>
      </ul>`;
  } else if (fpHelpTab === 'strategy') {
    body.innerHTML = `
      <h4 class="profile-h">🧠 কৌশল গাইড</h4>
      <ul class="help-list">
        <li>বড় পয়েন্টের কার্ড (Wild/+4/অ্যাকশন) আগে খেলে ফেলুন — হারলে হাতের মানই পয়েন্ট গুনে।</li>
        <li>কোন রঙে প্রতিপক্ষ আটকায় খেয়াল রাখুন; Wild দিয়ে সেই রঙ এড়ান।</li>
        <li>+4 হাতে রাখুন জরুরি মুহূর্তের জন্য; অযথা চ্যালেঞ্জে ফাঁসাবেন না।</li>
        <li>শেষ দুই কার্ড একই রঙের হলে ফিনিশ সহজ হয়।</li>
        <li>Division-এ ঘড়ি দেখুন: সময় কম থাকলে কম-মানের হাত ধরে রাখাই জয়।</li>
      </ul>`;
  } else if (fpHelpTab === 'glossary') {
    body.innerHTML = '<h4 class="profile-h">📖 UNO শব্দকোষ</h4>' + HELP_GLOSSARY.map(g => `
      <div class="gloss-row"><b>${esc(g[0])}</b><span>${esc(g[1])}</span></div>`).join('');
    apiPost('/api/help/tutorial', { step: 'glossary_seen' }).catch(() => {});
  } else if (fpHelpTab === 'faq') {
    body.innerHTML = '<h4 class="profile-h">❓ সাধারণ প্রশ্ন</h4>' + HELP_FAQ.map((f, i) => `
      <div class="faq-row"><button class="faq-q" data-faq="${i}">▸ ${esc(f[0])}</button>
      <div class="faq-a hidden" id="faq-a-${i}">${esc(f[1])}</div></div>`).join('');
    body.querySelectorAll('[data-faq]').forEach(b => {
      b.onclick = () => { const a = $('faq-a-' + b.dataset.faq); if (a) a.classList.toggle('hidden'); };
    });
  } else if (fpHelpTab === 'qa') {
    fpRenderQa(body);
  } else if (fpHelpTab === 'support') {
    fpRenderSupport(body);
  }
}
const FP_TUTORIAL_LABELS = {
  rules_read: '📖 নিয়মের গাইড পড়ুন',
  practice_done: '🤖 প্র্যাকটিস ম্যাচ খেলুন',
  first_game: '🎮 প্রথম আসল ম্যাচ খেলুন',
  glossary_seen: '📚 শব্দকোষ দেখুন',
};
async function fpLoadTutorial() {
  const box = $('help-tutorial');
  if (!box) return;
  const res = await apiGet('/api/help/tutorial');
  if (!res.ok || !res.data) { box.innerHTML = ''; return; }
  const d = res.data;
  box.innerHTML = Object.keys(FP_TUTORIAL_LABELS).map(k => `
    <div class="mission-row ${d.steps[k] ? 'done' : ''}"><span class="mission-main"><b>${d.steps[k] ? '✅' : '⬜'} ${FP_TUTORIAL_LABELS[k]}</b></span></div>`).join('') +
    (d.giftClaimed
      ? '<p class="muted">🎁 টিউটোরিয়াল উপহার (+100,000) পেয়ে গেছেন ✓</p>'
      : '<p class="muted">সব ধাপ শেষ হলেই 🎁 100 কয়েন উপহার অটো পেয়ে যাবেন!</p>');
  apiPost('/api/help/tutorial', { step: 'rules_read' }).catch(() => {});
}
async function fpRenderQa(body) {
  body.innerHTML = '<h4 class="profile-h">💬 প্লেয়ারদের প্রশ্নোত্তর</h4><p class="muted">Loading…</p>';
  const res = await apiGet('/api/qa');
  const posts = res.ok && res.data ? res.data.questions : [];
  body.innerHTML = `
    <h4 class="profile-h">💬 প্লেয়ারদের প্রশ্নোত্তর</h4>
    <div class="row-inline"><input id="in-qa-q" type="text" maxlength="300" placeholder="আপনার প্রশ্ন লিখুন">
    <button id="btn-qa-ask" class="btn small primary">জিজ্ঞাসা</button></div>
    ${posts.length ? posts.map(p => `
      <div class="qa-post"><p><b>${esc(p.name)}:</b> ${esc(p.text)}</p>
      ${p.answers.map(a => `<p class="qa-a">↳ <b>${esc(a.name)}:</b> ${esc(a.text)}</p>`).join('')}
      <div class="row-inline"><input type="text" maxlength="300" placeholder="উত্তর লিখুন" data-qa-in="${p.id}">
      <button class="btn small" data-qa-answer="${p.id}">উত্তর</button></div></div>`).join('')
    : '<p class="muted">এখনো কোনো প্রশ্ন নেই — প্রথমটি করুন!</p>'}`;
  $('btn-qa-ask').onclick = async () => {
    const q = $('in-qa-q').value.trim();
    if (!q) return;
    const r = await apiPost('/api/qa', { text: q });
    toast(r.ok ? 'প্রশ্ন পোস্ট হয়েছে' : ((r.data && r.data.error) || 'Failed'));
    if (r.ok) fpRenderHelp();
  };
  body.querySelectorAll('[data-qa-answer]').forEach(b => {
    b.onclick = async () => {
      const input = body.querySelector('[data-qa-in="' + b.dataset.qaAnswer + '"]');
      const text = input ? input.value.trim() : '';
      if (!text) return;
      const r = await apiPost('/api/qa/answer', { questionId: Number(b.dataset.qaAnswer), text });
      toast(r.ok ? 'উত্তর যোগ হয়েছে' : ((r.data && r.data.error) || 'Failed'));
      if (r.ok) fpRenderHelp();
    };
  });
}
async function fpRenderSupport(body) {
  const dhakaHour = Number(new Date(Date.now() + 6 * 3600000).toISOString().slice(11, 13));
  const open = dhakaHour >= 9 && dhakaHour < 22;
  body.innerHTML = `
    <h4 class="profile-h">🎫 সাপোর্ট টিকিট</h4>
    <p class="muted">সাপোর্টের সময়সূচি: প্রতিদিন সকাল ৯টা – রাত ১০টা (ঢাকা) — এখন ${open ? '🟢 খোলা' : '🔴 বন্ধ (টিকিট পাঠানো যাবে, উত্তর সময়মতো আসবে)'}</p>
    <select id="in-ticket-kind">
      <option value="ticket">সাধারণ সমস্যা</option>
      <option value="bug">🐛 বাগ রিপোর্ট</option>
      <option value="feedback">💡 মতামত</option>
    </select>
    <input id="in-ticket-subject" type="text" maxlength="120" placeholder="বিষয়">
    <textarea id="in-ticket-body" maxlength="1000" rows="3" placeholder="বিস্তারিত লিখুন"></textarea>
    <label class="muted">স্ক্রিনশট (ঐচ্ছিক, ছবি): <input id="in-ticket-shot" type="file" accept="image/*"></label>
    <button id="btn-ticket-send" class="btn primary">পাঠান</button>
    <h4 class="profile-h">আমার টিকিট</h4>
    <div id="my-tickets"><p class="muted">Loading…</p></div>`;
  $('btn-ticket-send').onclick = async () => {
    let shot = '';
    const file = $('in-ticket-shot').files && $('in-ticket-shot').files[0];
    if (file) {
      shot = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || '').slice(0, 200000));
        reader.onerror = () => resolve('');
        reader.readAsDataURL(file);
      });
    }
    const r = await apiPost('/api/support', {
      kind: $('in-ticket-kind').value,
      subject: $('in-ticket-subject').value.trim(),
      body: $('in-ticket-body').value.trim(),
      screenshot: shot,
    });
    toast(r.ok ? '🎫 টিকিট পাঠানো হয়েছে' : ((r.data && r.data.error) || 'Failed'));
    if (r.ok) fpRenderHelp();
  };
  const res = await apiGet('/api/support/mine');
  const box = $('my-tickets');
  if (box) {
    box.innerHTML = res.ok && res.data && res.data.tickets.length ? res.data.tickets.map(t => `
      <div class="history-row"><span class="history-ic">${t.kind === 'bug' ? '🐛' : t.kind === 'feedback' ? '💡' : '🎫'}</span>
        <span class="history-main"><b>${esc(t.subject)}</b><span class="muted">${esc(t.body)}</span>
        ${t.reply ? `<span class="qa-a">সাপোর্ট: ${esc(t.reply)}</span>` : ''}</span>
        <span class="history-side"><span class="badge ${t.status === 'open' ? '' : 'ready'}">${t.status === 'open' ? 'খোলা' : t.status === 'answered' ? 'উত্তর এসেছে' : 'বন্ধ'}</span></span></div>`).join('')
      : '<p class="muted">কোনো টিকিট নেই।</p>';
  }
}
function fpOpenHelp() {
  $('help-modal').classList.remove('hidden');
  const dayIdx = Math.floor(Date.now() / 86400000) % HELP_TIPS.length;
  $('help-daily-tip').textContent = '💡 আজকের টিপস: ' + HELP_TIPS[dayIdx];
  fpRenderHelp();
}
$('btn-help').onclick = fpOpenHelp;
$('btn-help-close').onclick = () => $('help-modal').classList.add('hidden');
document.querySelectorAll('.help-tab').forEach(t => {
  t.onclick = () => { fpHelpTab = t.dataset.htab; fpRenderHelp(); };
});
$('btn-help-search').onclick = () => {
  const q = $('in-help-search').value.trim().toLowerCase();
  if (!q) return;
  const index = [
    ['rules', 'নিয়ম খেলা কার্ড uno'], ['modes', 'মোড quick bots division tournament'],
    ['strategy', 'কৌশল টিপস জয়'], ['glossary', 'শব্দকোষ wild skip reverse elo'],
    ['faq', 'প্রশ্ন কয়েন বন্ধু'], ['qa', 'প্রশ্নোত্তর কমিউনিটি'], ['support', 'সাপোর্ট টিকিট বাগ মতামত সমস্যা'],
  ];
  const hit = index.find(([, keys]) => keys.split(' ').some(k => q.includes(k) || k.includes(q)));
  if (hit) { fpHelpTab = hit[0]; fpRenderHelp(); }
  else toast('মিল পাওয়া যায়নি — ট্যাবগুলো ঘুরে দেখুন');
};

// ------------------------------------------------------------ replay → video (WebM via canvas capture)
$('btn-replay-video').onclick = async () => {
  if (!replayData || !(replayData.frames || []).length) return toast('আগে একটি রিপ্লে খুলুন');
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    return toast('এই ব্রাউজারে ভিডিও সেভ সাপোর্ট নেই');
  }
  const canvas = document.createElement('canvas');
  canvas.width = 540; canvas.height = 760;
  const ctx = canvas.getContext('2d');
  const stream = canvas.captureStream(8);
  let rec;
  try { rec = new MediaRecorder(stream, { mimeType: 'video/webm' }); }
  catch { return toast('এই ব্রাউজারে ভিডিও সেভ সাপোর্ট নেই'); }
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const done = new Promise((resolve) => { rec.onstop = resolve; });
  const frames = replayData.frames;
  const seats = replayData.seats || [];
  const draw = (f) => {
    ctx.fillStyle = '#0b3d2e'; ctx.fillRect(0, 0, 540, 760);
    ctx.fillStyle = '#f5f5f4'; ctx.font = 'bold 26px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('UNO Adda — Replay', 270, 52);
    ctx.font = '18px sans-serif';
    ctx.fillText('ধাপ ' + (f.turn + 1) + ' / ' + frames.length, 270, 84);
    const top = f.top || {};
    const colorMap = { red: '#dc2626', blue: '#2563eb', green: '#16a34a', yellow: '#eab308', wild: '#171717' };
    ctx.fillStyle = colorMap[top.c] || '#44403c';
    ctx.beginPath(); ctx.roundRect(195, 260, 150, 220, 18); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = 'bold 64px sans-serif';
    ctx.fillText(String(cardLabel(top)), 270, 390);
    ctx.font = '16px sans-serif'; ctx.textAlign = 'left';
    seats.forEach((s, i) => {
      const hand = (f.hands && f.hands[s.id]) || [];
      ctx.fillStyle = '#f5f5f4';
      ctx.fillText((s.name || 'Player') + ': ' + hand.length + ' কার্ড', 40, 560 + i * 34);
    });
    ctx.fillStyle = '#fbbf24'; ctx.font = '15px sans-serif';
    ctx.fillText((f.ev || []).join(' · '), 40, 720);
  };
  toast('🎥 ভিডিও তৈরি হচ্ছে…');
  rec.start(250);
  for (const f of frames) {
    draw(f);
    await new Promise(r => setTimeout(r, 420));
  }
  rec.stop();
  await done;
  const blob = new Blob(chunks, { type: 'video/webm' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'uno-adda-replay.webm';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('🎥 রিপ্লে ভিডিও সেভ হয়েছে!');
};

// ------------------------------------------------------------ QR encoder (byte mode, EC level L, mask 0)
// Compact self-contained generator for the login-pairing link; the
// token is ALSO printed as text under the canvas as a fallback.
const FP_QR_ECC = { // version: [ecCodewords, blocks] for level L, versions 1..10
  1: [7, 1], 2: [10, 1], 3: [15, 1], 4: [20, 1], 5: [26, 1],
  6: [18, 2], 7: [20, 2], 8: [24, 2], 9: [30, 2], 10: [18, 2],
};
const FP_QR_CAP = { 1: 17, 2: 32, 3: 53, 4: 78, 5: 106, 6: 134, 7: 154, 8: 192, 9: 230, 10: 271 };
const FP_QR_ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };
const FP_GF_EXP = new Array(512).fill(0);
const FP_GF_LOG = new Array(256).fill(0);
(function fpGfInit() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    FP_GF_EXP[i] = x; FP_GF_LOG[x] = i;
    x <<= 1; if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) FP_GF_EXP[i] = FP_GF_EXP[i - 255];
})();
function fpGfMul(a, b) { return a && b ? FP_GF_EXP[FP_GF_LOG[a] + FP_GF_LOG[b]] : 0; }
function fpRsDivisor(degree) {
  // Reference construction (qrcodegen): coefficients of the
  // generator polynomial, highest degree first, leading 1 excluded.
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = fpGfMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = fpGfMul(root, 0x02);
  }
  return result;
}
function fpRsRemainder(data, divisor) {
  const res = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ res.shift();
    res.push(0);
    divisor.forEach((coef, i) => { res[i] ^= fpGfMul(coef, factor); });
  }
  return res;
}
function fpDrawQr(canvas, text) {
  const bytes = Array.from(new TextEncoder().encode(text));
  let version = 1;
  while (version <= 9 && bytes.length > FP_QR_CAP[version]) version++;
  if (version > 9) throw new Error('QR data too long');
  const [ecLen, blocks] = FP_QR_ECC[version];
  // Total codewords per version (standard table) minus EC:
  const TOTAL_CW = { 1: 26, 2: 44, 3: 70, 4: 100, 5: 134, 6: 172, 7: 196, 8: 242, 9: 292, 10: 346 };
  const dataCwTotal = TOTAL_CW[version] - ecLen * blocks;
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushBits(0b0100, 4);
  pushBits(bytes.length, version >= 10 ? 16 : 8);
  bytes.forEach(b => pushBits(b, 8));
  const capBits = dataCwTotal * 8;
  pushBits(0, Math.min(4, capBits - bits.length));
  while (bits.length % 8) bits.push(0);
  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataBytes.push(b);
  }
  for (let pad = 0xec; dataBytes.length < dataCwTotal; pad ^= 0xec ^ 0x11) dataBytes.push(pad);
  // Split into blocks, EC per block, interleave. (For EC level L,
  // versions 1–9 all split evenly or near-evenly, handled below.)
  const perBlock = Math.floor(dataCwTotal / blocks);
  const gen = fpRsDivisor(ecLen);
  const blockData = [];
  let off = 0;
  for (let b = 0; b < blocks; b++) {
    const len = perBlock + (b >= blocks - (dataCwTotal % blocks) && dataCwTotal % blocks ? 1 : 0);
    blockData.push(dataBytes.slice(off, off + len));
    off += len;
  }
  const blockEc = blockData.map(d => fpRsRemainder(d, gen));
  const finalBits = [];
  const maxData = Math.max(...blockData.map(d => d.length));
  for (let i = 0; i < maxData; i++) blockData.forEach(d => { if (i < d.length) pushBitsFinal(finalBits, d[i]); });
  for (let i = 0; i < ecLen; i++) blockEc.forEach(e => { if (i < e.length) pushBitsFinal(finalBits, e[i]); });
  function pushBitsFinal(arr, byte) { for (let i = 7; i >= 0; i--) arr.push((byte >>> i) & 1); }
  // Matrix
  const size = version * 4 + 17;
  const mod = Array.from({ length: size }, () => new Array(size).fill(null));
  const setF = (x, y, dark) => { if (x >= 0 && x < size && y >= 0 && y < size) mod[y][x] = dark; };
  const drawFinder = (x0, y0) => {
    for (let dy = -1; dy <= 7; dy++) for (let dx = -1; dx <= 7; dx++) {
      const xx = x0 + dx, yy = y0 + dy;
      if (xx < 0 || xx >= size || yy < 0 || yy >= size) continue;
      const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      mod[yy][xx] = dist !== 2 && dist !== 4;
    }
  };
  drawFinder(0, 0); drawFinder(size - 7, 0); drawFinder(0, size - 7);
  const aligns = FP_QR_ALIGN[version];
  for (const cx of aligns) for (const cy of aligns) {
    if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      mod[cy + dy][cx + dx] = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
    }
  }
  for (let i = 0; i < size; i++) {
    if (mod[6][i] === null) mod[6][i] = i % 2 === 0;
    if (mod[i][6] === null) mod[i][6] = i % 2 === 0;
  }
  mod[size - 8][8] = true; // dark module
  // Reserve format info cells.
  const fmtCells = [];
  for (let i = 0; i <= 5; i++) fmtCells.push([8, i]);
  fmtCells.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) fmtCells.push([14 - i, 8]);
  for (let i = 0; i < 8; i++) fmtCells.push([size - 1 - i, 8]);
  for (let i = 8; i < 15; i++) fmtCells.push([8, size - 15 + i]);
  fmtCells.push([8, size - 8]);
  fmtCells.forEach(([x, y]) => { if (mod[y][x] === null) mod[y][x] = false; });
  if (version >= 7) {
    // Version info bits — the standard BCH computation (12 rounds;
    // verified against the spec's published version-info table).
    let remBits = version;
    for (let i = 0; i < 12; i++) remBits = (remBits << 1) ^ ((remBits >>> 11) * 0x1f25);
    const vinfo = (version << 12) | (remBits & 0xfff);
    for (let i = 0; i < 18; i++) {
      const bit = ((vinfo >>> i) & 1) === 1;
      mod[Math.floor(i / 3)][size - 11 + (i % 3)] = bit;
      mod[size - 11 + (i % 3)][Math.floor(i / 3)] = bit;
    }
  }
  // Place data bits (mask 0: flip where (r+c) even).
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (mod[y][x] !== null) continue;
        let dark = bitIdx < finalBits.length ? finalBits[bitIdx] === 1 : false;
        bitIdx++;
        if ((x + y) % 2 === 0) dark = !dark;
        mod[y][x] = dark;
      }
    }
    upward = !upward;
  }
  // Format info for EC level L + mask 0: 111011111000100 (standard).
  const fmt = '111011111000100';
  const fmtPos1 = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const fmtPos2 = [[size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8], [size - 8, 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1]];
  for (let i = 0; i < 15; i++) {
    // Bits land on the position lists LSB-first (verified against a
    // reference encoder's matrix, module for module).
    const dark = fmt[14 - i] === '1';
    mod[fmtPos1[i][1]][fmtPos1[i][0]] = dark;
    mod[fmtPos2[i][1]][fmtPos2[i][0]] = dark;
  }
  // Draw with quiet zone.
  const scale = Math.max(2, Math.floor(220 / (size + 8)));
  canvas.width = (size + 8) * scale;
  canvas.height = (size + 8) * scale;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (mod[y][x]) ctx.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
  }
}

// Small test surface for the local jsdom suites (harmless in prod).
window.__unoBuild2 = { buildShareCard, SPIN_SEGMENTS, fmtCoins };
window.__unoPicks = {
  CLIENT_BUILD, fpDeviceId, fpDrawQr, fpLoadSummary, fpOpenHelp, fpOpenChallenges,
  fpRenderClanExtra, fpLoadProfileExtras, fpLoadHistoryFull, fpMaybeLivePopup, fpMaybeTour,
};
window.__unoBuild3 = { openTournaments, openClan, openGchat, openDm, openReport, loadWeeklyBoard, loadEloBoard, startSocialRoom };
window.__unoBuild4 = {
  loadCosmetics, loadReplays, openReplay, paintReplayFrame, cardFx,
  getSoundPack: () => soundPack,
  setSoundPack: (p) => { soundPack = p; localStorage.setItem('uno-adda-sfx-pack', p); },
  getAnnouncer: () => ({ style: annStyle, lang: annLang }),
  annL,
};
window.__unoFix = {
  openPlayerProfile, openPlayerByName, renderBoard, boardRowHtml,
  showError, clearErrors, joinRoomWith, reportBotDelta, submitStats,
  CLIENT_BUILD,
  getErrorText: () => ($('home-error') ? $('home-error').textContent : ''),
  getRouteCode: () => routeCode,
};
window.__unoHub = {
  CLIENT_BUILD, paintTopBells, profileOpenSub, profileShowMenu, loadProfileFriends,
  dmPopShow, dmPopHide, dmPopPoll, dmIsInGame, flushDmQueue, showView,
  getDmQueued: () => dmQueued.map(t => ({ playerId: t.playerId, name: t.name })),
  getDmQueuedCount: () => dmQueued.length,
  showAnnouncement, hideAnnouncement, checkAnnouncement,
  renderMicBtn, lastSeenText,
  // v5.22 test seam: the level-refresh path (refreshMatchLevels /
  // refreshLevelFrames) is exercised by test/stake-spec.js §9.
  refreshMatchLevels, refreshLevelFrames,
  getDmPopPeer: () => dmPopPeer,
  sendMatchInvite, showInvitePop, hideInvitePop, joinInviteMatch, invitePollTick,
  getInviteShown: () => inviteShown,
  getInviteWait: () => inviteWait,
  getInviteStake: () => inviteStake,
};
// v5.26.9 fix #5 test surface: entry-overlay queue state (harmless in prod).
window.__unoEntryOverlays = {
  getActive: () => entryOverlayActive,
  getQueue: () => [...entryOverlayQueue],
  inDom: (id) => !!document.getElementById(id),
  isDetached: (id) => { const el = entryOverlayEl(id); return !!el && !el.parentNode; },
  take: entryOverlayTake,
  dismiss: entryOverlayDismiss,
  suspendAll: entryOverlaySuspendAll,
  flush: entryOverlayFlush,
};
window.__unoUpdate = {
  APP_VERSION, CLIENT_BUILD,
  checkForUpdates, manualUpdateCheck, updateReloadSafe, applySilentUpdate,
  isUpdatePending: () => !!silentUpdatePending,
  getPending: () => silentUpdatePending,
  getReloadCount: () => { try { return window.__unoSilentReloads || 0; } catch { return 0; } },
  getLastCheck: (source) => getLastUpdateCheck(source),
  isSwArmed: () => swUpdateArmed,
  getHandshakeRetries: () => {
    try { return JSON.parse(localStorage.getItem('uno-build-retry') || 'null'); } catch { return null; }
  },
};
