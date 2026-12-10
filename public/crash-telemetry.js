// UNO Adda — crash telemetry (v5.26.3, Package MEM).
//
// Why this exists: the v5.26.3 crash is a PROCESS DEATH (most likely
// Android's low-memory killer taking a WebView bloated by decoded
// bitmaps). window.onerror can never fire for a process death — so
// telemetry has three legs, and the third is the one that catches LMK:
//
//   1. window.onerror + unhandledrejection -> tiny best-effort beacon
//      to POST /api/telemetry/crash (JS errors that precede a death).
//   2. performance.memory sampling (Chrome/Android WebView only) —
//      usedJSHeapSize / total / limit, peak tracked, attached to every
//      report so a rising heap is visible before the kill.
//   3. Session-liveness breadcrumb: every session writes
//      { startedAt, view, room, clean: false } to localStorage; a real
//      unload (pagehide) flips clean:true. On the NEXT boot, a previous
//      record with clean:false means the last session died without an
//      unload — the LMK signature — and a single 'crash-suspected'
//      beacon is sent with the last view + room. Deliberately NOT
//      flipped on visibilitychange hidden: backgrounding is exactly
//      when the killer strikes, and marking it clean there would erase
//      the evidence.
//
// The beacon is tiny (<= ~1 KB JSON), rate-limited (5/session, >= 5s
// apart), sent with navigator.sendBeacon when available (survives
// unload) and fetch(keepalive) as fallback. EVERYTHING here is
// best-effort and wrapped in try/catch: telemetry must never break
// gameplay, never throw, and never block on the network. No auth is
// required server-side (a dying session's token may already be dead);
// the payload carries playerId only when the app has one, and no
// message, name, chat text or coin value is ever included.
//
// Plain script, no imports, no DOM at load (guards `typeof document`
// / `typeof window`); the test suite loads it in a vm sandbox with
// stub globals. Attach: window.CrashTelemetry. app.js calls
// CrashTelemetry.install() at boot and .breadcrumb(view, roomCode)
// from showView()/onSnapshot().
(function (root) {
  'use strict';

  var ENDPOINT = '/api/telemetry/crash';
  var SESSION_KEY = 'uno-adda-session-state';
  var APP_VERSION = '5.26.13';
  var CLIENT_BUILD = 'sheru-house-1';
  var MAX_REPORTS_PER_SESSION = 5;
  var MIN_REPORT_GAP_MS = 5000;
  var MAX_MSG_LEN = 200;
  var MAX_STACK_LEN = 300;

  var state = {
    installed: false,
    sessionId: null,
    reportsSent: 0,
    lastReportAt: 0,
    view: null,
    room: null,
    heap: null, // { usedMB, totalMB, limitMB, peakMB }
    beacons: [], // test hook: payloads that would have been sent (only when no sendBeacon/fetch exists)
  };

  function now() { return Date.now(); }

  function safeJsonParse(s) {
    try { return JSON.parse(s); } catch (e) { return null; }
  }

  function storage() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch (e) { /* storage unavailable (private mode, sandbox) */ }
    return null;
  }

  function readSession() {
    var ls = storage();
    if (!ls) return null;
    try {
      var raw = ls.getItem(SESSION_KEY);
      return raw ? safeJsonParse(raw) : null;
    } catch (e) { return null; }
  }

  function writeSession(rec) {
    var ls = storage();
    if (!ls) return;
    try { ls.setItem(SESSION_KEY, JSON.stringify(rec)); } catch (e) { /* best-effort */ }
  }

  // performance.memory (Chrome/Android WebView; undefined elsewhere).
  // Returns MB with 1 decimal, or null when unavailable.
  function sampleMemory() {
    try {
      var p = (typeof performance !== 'undefined') ? performance : null;
      var m = p && p.memory ? p.memory : null;
      if (!m) return state.heap;
      var used = Math.round((m.usedJSHeapSize / 1048576) * 10) / 10;
      var heap = {
        usedMB: used,
        totalMB: Math.round((m.totalJSHeapSize / 1048576) * 10) / 10,
        limitMB: Math.round((m.jsHeapSizeLimit / 1048576) * 10) / 10,
        peakMB: Math.max(used, state.heap ? state.heap.peakMB : 0),
      };
      state.heap = heap;
      return heap;
    } catch (e) { return state.heap; }
  }

  function breadcrumb(view, room) {
    if (typeof view === 'string' && view) state.view = view;
    if (typeof room === 'string' && room) state.room = room;
    else if (room === null) state.room = null;
    sampleMemory();
    var prev = readSession();
    if (prev) {
      prev.view = state.view;
      prev.room = state.room;
      prev.updatedAt = now();
      writeSession(prev);
    }
  }

  function buildPayload(kind, extra) {
    sampleMemory();
    var p = {
      v: 1,
      kind: String(kind || 'error').slice(0, 32),
      app: APP_VERSION,
      build: CLIENT_BUILD,
      session: state.sessionId,
      view: state.view,
      room: state.room,
      heap: state.heap,
      ts: now(),
    };
    if (extra) {
      if (typeof extra.msg === 'string') p.msg = extra.msg.slice(0, MAX_MSG_LEN);
      if (typeof extra.src === 'string') p.src = extra.src.slice(0, MAX_MSG_LEN);
      if (typeof extra.line === 'number' && isFinite(extra.line)) p.line = extra.line;
      if (typeof extra.col === 'number' && isFinite(extra.col)) p.col = extra.col;
      if (typeof extra.stack === 'string') p.stack = extra.stack.slice(0, MAX_STACK_LEN);
      if (typeof extra.playerId === 'number' && isFinite(extra.playerId)) p.playerId = extra.playerId;
      if (typeof extra.prevView === 'string') p.prevView = extra.prevView.slice(0, 32);
      if (typeof extra.prevRoom === 'string') p.prevRoom = extra.prevRoom.slice(0, 16);
    }
    return p;
  }

  // Tiny + best-effort: never throws, never awaits, never blocks.
  // sendBeacon first (survives unload); fetch keepalive fallback;
  // when neither exists (vm tests) the payload is recorded on
  // state.beacons so tests can assert the shape.
  function beacon(payload) {
    if (state.reportsSent >= MAX_REPORTS_PER_SESSION) return false;
    if (now() - state.lastReportAt < MIN_REPORT_GAP_MS && state.reportsSent > 0) return false;
    var body = '';
    try { body = JSON.stringify(payload); } catch (e) { return false; }
    if (body.length > 1024) return false; // tiny by contract; oversize payloads are dropped, not trimmed mid-flight
    state.reportsSent++;
    state.lastReportAt = now();
    try {
      if (typeof navigator !== 'undefined' && navigator && typeof navigator.sendBeacon === 'function') {
        return navigator.sendBeacon(ENDPOINT, body);
      }
    } catch (e) { /* fall through to fetch */ }
    try {
      if (typeof fetch === 'function') {
        fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body,
          keepalive: true,
        }).catch(function () { /* unreachable endpoint must never break gameplay */ });
        return true;
      }
    } catch (e) { /* fall through to the test hook */ }
    state.beacons.push(payload);
    return true;
  }

  function report(kind, extra) {
    try { return beacon(buildPayload(kind, extra)); } catch (e) { return false; }
  }

  function onError(message, src, line, col, err) {
    var extra = {
      msg: String(message == null ? 'unknown error' : message),
      src: src || '',
      line: line,
      col: col,
      stack: err && err.stack ? String(err.stack) : '',
    };
    return report('js-error', extra);
  }

  function onUnhandledRejection(ev) {
    var reason = ev && ev.reason != null ? ev.reason : 'unhandled rejection';
    var extra = {
      msg: String(reason && reason.message ? reason.message : reason),
      stack: reason && reason.stack ? String(reason.stack) : '',
    };
    return report('unhandled-rejection', extra);
  }

  function markCleanExit() {
    var prev = readSession();
    if (prev && prev.id === state.sessionId) {
      prev.clean = true;
      writeSession(prev);
    }
  }

  function install(opts) {
    if (state.installed) return state;
    state.installed = true;
    opts = opts || {};
    state.sessionId = (opts.sessionId != null ? String(opts.sessionId) :
      's-' + now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36));
    if (typeof opts.playerId === 'number') state.playerId = opts.playerId;

    // Leg 3 — did the PREVIOUS session die without an unload?
    var prev = readSession();
    if (prev && prev.clean === false && prev.startedAt &&
        now() - prev.startedAt > 10000 && prev.id !== state.sessionId) {
      report('crash-suspected', { prevView: prev.view || '', prevRoom: prev.room || '' });
    }
    writeSession({ id: state.sessionId, startedAt: now(), updatedAt: now(), view: null, room: null, clean: false });

    sampleMemory();
    try {
      if (typeof window !== 'undefined' && window) {
        window.onerror = onError;
        window.addEventListener('unhandledrejection', onUnhandledRejection);
        window.addEventListener('pagehide', markCleanExit);
      }
    } catch (e) { /* handlers are best-effort */ }
    try {
      if (typeof document !== 'undefined' && document && document.addEventListener) {
        document.addEventListener('visibilitychange', function () {
          if (!document.hidden) sampleMemory();
        });
      }
    } catch (e) { /* sampling is best-effort */ }
    if (typeof setInterval === 'function') {
      try {
        setInterval(function () {
          try {
            if (typeof document === 'undefined' || !document.hidden) sampleMemory();
          } catch (e) { /* sampling is best-effort */ }
        }, 60000);
      } catch (e) { /* sampling is best-effort */ }
    }
    return state;
  }

  root.CrashTelemetry = {
    ENDPOINT: ENDPOINT,
    APP_VERSION: APP_VERSION,
    CLIENT_BUILD: CLIENT_BUILD,
    MAX_REPORTS_PER_SESSION: MAX_REPORTS_PER_SESSION,
    MIN_REPORT_GAP_MS: MIN_REPORT_GAP_MS,
    install: install,
    breadcrumb: breadcrumb,
    sampleMemory: sampleMemory,
    buildPayload: buildPayload,
    beacon: beacon,
    report: report,
    onError: onError,
    onUnhandledRejection: onUnhandledRejection,
    markCleanExit: markCleanExit,
    _state: state,
  };
})(typeof window !== 'undefined' ? window : this);
