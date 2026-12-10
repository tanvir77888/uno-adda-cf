// UNO Adda — auto-degrade memory guard (v5.26.9, Wave 2 — F10).
//
// Why this exists: the lag report (27 Nov 2026) proved the in-game
// stall is render/DOM churn, but the 26 Nov crash investigation also
// showed a worst case the fixes cannot fully remove — decoded images
// alone can reach ~300 MB RSS, the Android low-memory-killer line,
// and a tab killed mid-game is worse than a laggy one. This guard
// watches the phone's actual pressure during a game and sheds
// DECORATION ONLY, in stages, silently — it never touches game
// rules, cards, turns, timers, UNO, or the network.
//
//   Stage 0 — healthy. Nothing changes.
//   Stage 1 — shine/glow sweeps off: the level-frame shine sweep,
//             the playable-card glow pulse, the lvl50 pulse/float.
//             Frames stay; only the motion goes.
//   Stage 2 — animated frames -> their SVG twins: the level-up
//             celebration APNG (~9 MB decoded) and any animated
//             level frame serve the vector twin instead. Any such
//             APNG already in the DOM is swapped in place.
//   Stage 3 — APNG playback off + remaining decorative motion off:
//             no new FX APNG layer (fx.js consults the stage),
//             deal/played/draw entrance animations off, the draw-hint
//             pulse stilled (the gold ring stays), backdrop blur off
//             over the game.
//
// Signals (sampled every 5 s while installed; all best-effort):
//   - performance.memory.usedJSHeapSize (Chromium / Android
//     WebView only) — absolute AND growth vs the session baseline.
//     The JS heap itself is small live (2.8-3.3 MB in the A/B), so
//     the thresholds below are deliberately growth-led, not tuned
//     to the desktop heap: a phone WebView under image pressure
//     shows it in heap growth first. M6's sandbox budget (peak
//     <300 MB, game-2 growth <50 MB) sets the stage-3 / stage-1
//     growth lines.
//   - long-task rate via PerformanceObserver('longtask') — the
//     lag report's sharpest metric (live: ~3.2 long tasks/s in a
//     bad game, ~0 in a healthy one). A burst of long tasks is a
//     stall the owner feels, whatever the heap says.
//   - DOM pressure: document.images.length + total node count —
//     the leak probe's signature (a leaked game held 124 imgs in
//     #my-seat alone; a healthy game holds well under 100 imgs
//     total). This is the only signal that fires when the heap
//     API is absent (non-Chromium) and the leak returns.
//
// Recovery: hysteresis only. After 60 s continuously calm the
// guard steps DOWN one stage; it never jumps straight to 0, and
// it never restores above stage 0 while pressure is still present.
// A stage change is a CrashTelemetry beacon ('degrade-stage-N',
// best-effort, rate-limited there) — silent in the UI. NO toast,
// NO popup, ever (owner rule: no in-game event toasts).
//
// Contract (shared with the compositor agent — do NOT invent a
// second mechanism):
//   window.__unoDegraded     — boolean, true at any stage > 0
//   window.__unoDegradeStage — 0..3, the current stage
//   html.uno-degraded-1/2/3  — cumulative classes on <html>;
//                              the CSS that sheds the decoration
//                              keys off these (style.css,
//                              level-frames.css).
//   window.UnoDegrade        — this module (force/auto/console API).
//
// Debug override: ?degrade=N (N = 0..3) in the page URL.
//   degrade=1/2/3 forces that stage and freezes auto changes, so
//   the ladder can be tested on a cool phone. degrade=0 disables
//   auto-degrade entirely (A/B baseline). Invalid values are
//   ignored. Console: UnoDegrade.force(n) / UnoDegrade.auto().
//
// Plain script, no imports, no DOM at load (guards typeof
// document / typeof window); the test suite loads it in a vm
// sandbox with stub globals. Attach: window.UnoDegrade. app.js
// calls UnoDegrade.install() at boot, next to
// CrashTelemetry.install().
(function (root) {
  'use strict';

  // Thresholds — see the header. Heap numbers are MB of
  // usedJSHeapSize; growth is vs the first sample of the session.
  var SAMPLE_MS = 5000;
  var LONGTASK_WINDOW_MS = 60000;
  var CALM_MS = 60000; // continuous calm before stepping down
  var THRESHOLDS = {
    // stage: [heapMB, growthMB, longTasksPer60s, images, domNodes]
    1: { heapMB: 120, growthMB: 40, longTasks: 8, images: 220, nodes: 6000 },
    2: { heapMB: 200, growthMB: 80, longTasks: 20, images: 320, nodes: 9000 },
    3: { heapMB: 300, growthMB: 150, longTasks: 40, images: 450, nodes: 12000 },
  };
  // Calm is stricter than stage-1 entry on every axis, so the
  // guard cannot flap between stages on a borderline phone.
  var CALM = { heapMB: 100, growthMB: 20, longTasks: 2, images: 150, nodes: 4000 };

  var state = {
    installed: false,
    forced: null, // null = auto; 0..3 = ?degrade=N / force(n) holds
    stage: 0,
    baselineHeapMB: null,
    heapMB: null,
    longTasks: [], // timestamps (ms) of longtask entries, last 60 s
    images: 0,
    nodes: 0,
    calmSince: null,
    timer: null,
    observer: null,
    samples: 0,
  };

  function now() { return Date.now(); }

  function hasDoc() {
    try { return typeof document !== 'undefined' && document; } catch (e) { return null; }
  }

  // ?degrade=N from the page URL (or an injected query string in
  // tests). Returns 0..3, or null when absent/invalid.
  function forcedFromQuery(search) {
    try {
      var s = (typeof search === 'string') ? search : '';
      if (!s && typeof location !== 'undefined' && location && typeof location.search === 'string') s = location.search;
      if (!s) return null;
      var m = s.match(/[?&]degrade=([0-9])/);
      if (!m) return null;
      var n = Number(m[1]);
      return (n >= 0 && n <= 3) ? n : null;
    } catch (e) { return null; }
  }

  // performance.memory (Chromium/Android WebView; undefined
  // elsewhere). Returns used MB with 1 decimal, or null.
  function sampleHeapMB() {
    try {
      var p = (typeof performance !== 'undefined') ? performance : null;
      var m = p && p.memory ? p.memory : null;
      if (!m || !isFinite(m.usedJSHeapSize)) return null;
      return Math.round((m.usedJSHeapSize / 1048576) * 10) / 10;
    } catch (e) { return null; }
  }

  // DOM pressure: live <img> count + total node count. Both are
  // cheap reads; a healthy game sits far below every threshold.
  function sampleDom() {
    var d = hasDoc();
    if (!d) return { images: 0, nodes: 0 };
    var images = 0, nodes = 0;
    try { images = d.images ? d.images.length : 0; } catch (e) { images = 0; }
    try {
      var all = d.getElementsByTagName ? d.getElementsByTagName('*') : null;
      nodes = all ? all.length : 0;
    } catch (e) { nodes = 0; }
    return { images: images, nodes: nodes };
  }

  function pruneLongTasks(t) {
    var cut = t - LONGTASK_WINDOW_MS;
    var kept = [];
    for (var i = 0; i < state.longTasks.length; i++) {
      if (state.longTasks[i] >= cut) kept.push(state.longTasks[i]);
    }
    state.longTasks = kept;
    return kept.length;
  }

  // Which stage do the current readings demand? Highest matching
  // stage wins; any single signal can escalate (heap OR stalls OR
  // DOM pressure — they measure different failure modes).
  function stageForReadings(r) {
    var growth = (r.heapMB != null && state.baselineHeapMB != null)
      ? r.heapMB - state.baselineHeapMB : null;
    for (var s = 3; s >= 1; s--) {
      var t = THRESHOLDS[s];
      if ((r.heapMB != null && r.heapMB >= t.heapMB) ||
          (growth != null && growth >= t.growthMB) ||
          r.longTasks >= t.longTasks ||
          r.images >= t.images ||
          r.nodes >= t.nodes) return s;
    }
    return 0;
  }

  function isCalm(r) {
    var growth = (r.heapMB != null && state.baselineHeapMB != null)
      ? r.heapMB - state.baselineHeapMB : null;
    if (r.heapMB != null && r.heapMB >= CALM.heapMB) return false;
    if (growth != null && growth >= CALM.growthMB) return false;
    if (r.longTasks >= CALM.longTasks) return false;
    if (r.images >= CALM.images) return false;
    if (r.nodes >= CALM.nodes) return false;
    return true;
  }

  // /assets/fx/<tier>_transparent.apng -> /assets/frames/<tier>.svg
  // (the LevelFrames SVG twin). Only frame tiers match (lvl01 …
  // lvl50_max, incl. lvl15_glow) — a non-frame APNG such as
  // fx_levelup returns null and is never swapped.
  function apngToSvgSrc(src) {
    if (typeof src !== 'string') return null;
    var m = src.match(/\/assets\/fx\/(lvl[0-9]+(?:_glow|_max)?)_transparent\.apng$/);
    if (!m) return null;
    return '/assets/frames/' + m[1] + '.svg';
  }

  // On entering stage 2+, swap any animated level-frame APNG
  // already in the DOM (results-screen celebration, animated
  // wrap) for its SVG twin in place — same artwork, no decode
  // spike, no re-render needed. New renders consult the stage in
  // level-frames.js / app.js and pick the SVG up front.
  function swapLiveFrameApngs() {
    var d = hasDoc();
    if (!d || typeof d.querySelectorAll !== 'function') return 0;
    var swapped = 0;
    try {
      var imgs = d.querySelectorAll('img.end-frame-apng, img.lvl-frame-animated');
      for (var i = 0; i < imgs.length; i++) {
        var img = imgs[i];
        var next = apngToSvgSrc(img.getAttribute ? img.getAttribute('src') : img.src);
        if (next) {
          try { img.src = next; } catch (e) { /* one img must never break the pass */ }
          if (img.classList && img.classList.remove) { try { img.classList.remove('lvl-frame-animated'); } catch (e) { /* ignore */ } }
          swapped++;
        }
      }
    } catch (e) { /* best-effort */ }
    return swapped;
  }

  function beaconStage(n, r, why) {
    try {
      var ct = root ? root.CrashTelemetry : null;
      if (!ct || typeof ct.report !== 'function') return;
      var growth = (r && r.heapMB != null && state.baselineHeapMB != null)
        ? Math.round((r.heapMB - state.baselineHeapMB) * 10) / 10 : null;
      ct.report('degrade-stage-' + n, {
        msg: 'stage=' + n + ' heap=' + (r && r.heapMB != null ? r.heapMB : '?') +
          ' growth=' + (growth != null ? growth : '?') +
          ' lt60=' + (r ? r.longTasks : '?') +
          ' imgs=' + (r ? r.images : '?') + ' nodes=' + (r ? r.nodes : '?') +
          ' ' + (why || ''),
      });
    } catch (e) { /* telemetry must never break gameplay */ }
  }

  // The single place stages change. Sets the shared hook
  // (window.__unoDegraded / window.__unoDegradeStage) the
  // compositor agent reads, the cumulative html classes the CSS
  // keys off, and the stage-2+ APNG swap. Never throws, never
  // toasts, never touches gameplay.
  function applyStage(n, readings, why) {
    n = Math.max(0, Math.min(3, Math.floor(Number(n)) || 0));
    var prev = state.stage;
    if (n === prev) return false;
    state.stage = n;
    state.calmSince = null;
    // root IS window in the browser, so this sets the shared hook
    // window.__unoDegraded / window.__unoDegradeStage directly.
    try {
      if (root) {
        root.__unoDegraded = n > 0;
        root.__unoDegradeStage = n;
      }
    } catch (e) { /* hook is best-effort */ }
    var d = hasDoc();
    try {
      if (d && d.documentElement && d.documentElement.classList) {
        var cl = d.documentElement.classList;
        for (var s = 1; s <= 3; s++) {
          var name = 'uno-degraded-' + s;
          if (n >= s) { if (cl.add) cl.add(name); }
          else if (cl.remove) cl.remove(name);
        }
      }
    } catch (e) { /* classes are best-effort */ }
    if (n >= 2 && prev < 2) swapLiveFrameApngs();
    if (n >= 3 && prev < 3) {
      // FX is off (v5.26.7), so this is normally a no-op — but a
      // live layer left from before the guard installed is still a
      // decoded APNG. Drop it; the game underneath is untouched.
      try {
        if (root && root.FX && typeof root.FX.clearFx === 'function') root.FX.clearFx();
      } catch (e) { /* ignore */ }
    }
    beaconStage(n, readings, why || (state.forced != null ? 'forced' : 'auto'));
    return true;
  }

  // One evaluation tick: sample everything, escalate at once when
  // pressure demands it, step down one stage after 60 s calm.
  function evaluate(t) {
    var heapMB = sampleHeapMB();
    if (heapMB != null) {
      if (state.baselineHeapMB == null) state.baselineHeapMB = heapMB;
      state.heapMB = heapMB;
    }
    var dom = sampleDom();
    var r = {
      heapMB: state.heapMB,
      longTasks: pruneLongTasks(t),
      images: dom.images,
      nodes: dom.nodes,
    };
    state.images = r.images;
    state.nodes = r.nodes;
    state.samples++;
    if (state.forced != null) return r; // held stage: sample only
    var want = stageForReadings(r);
    if (want > state.stage) {
      applyStage(want, r, 'auto');
      return r;
    }
    if (want === state.stage) { state.calmSince = null; return r; }
    // want < stage: step down only after sustained calm.
    if (isCalm(r)) {
      if (state.calmSince == null) state.calmSince = t;
      if (t - state.calmSince >= CALM_MS) applyStage(state.stage - 1, r, 'recover');
    } else {
      state.calmSince = null;
    }
    return r;
  }

  function observeLongTasks() {
    try {
      var PO = (typeof PerformanceObserver !== 'undefined') ? PerformanceObserver : null;
      if (!PO) return;
      var ob = new PO(function (list) {
        try {
          var entries = list.getEntries ? list.getEntries() : [];
          for (var i = 0; i < entries.length; i++) state.longTasks.push(now());
          pruneLongTasks(now());
        } catch (e) { /* observer must never throw into the app */ }
      });
      if (ob.observe) ob.observe({ type: 'longtask', buffered: true });
      state.observer = ob;
    } catch (e) { state.observer = null; }
  }

  function install(opts) {
    if (state.installed) return state;
    state.installed = true;
    opts = opts || {};
    // Forced stage wins over auto: ?degrade=N (parsed at load too,
    // so a forced first paint is already degraded) or opts.force.
    var forced = (opts.force != null) ? opts.force : forcedFromQuery();
    if (forced != null) {
      state.forced = Math.max(0, Math.min(3, Math.floor(Number(forced)) || 0));
      applyStage(state.forced, null, 'forced');
    }
    observeLongTasks();
    // Baseline heap on install so growth is measured from boot, not
    // from the first mid-game sample.
    var heapMB = sampleHeapMB();
    if (heapMB != null) { state.baselineHeapMB = heapMB; state.heapMB = heapMB; }
    if (typeof setInterval === 'function') {
      try {
        state.timer = setInterval(function () {
          try { evaluate(now()); } catch (e) { /* a tick must never throw */ }
        }, SAMPLE_MS);
      } catch (e) { state.timer = null; }
    }
    return state;
  }

  // Hold a stage (0..3) and freeze auto changes. force(0) holds
  // healthy (auto off); use auto() to resume monitoring.
  function force(n) {
    n = Math.max(0, Math.min(3, Math.floor(Number(n)) || 0));
    state.forced = n;
    applyStage(n, null, 'forced');
    return state.stage;
  }

  function auto() {
    state.forced = null;
    state.calmSince = null;
    try { evaluate(now()); } catch (e) { /* ignore */ }
    return state.stage;
  }

  // Apply a ?degrade=N present at script load, so the very first
  // paint is already degraded when a tester forces it. install()
  // later re-applies the same stage and starts monitoring.
  try {
    var atLoad = forcedFromQuery();
    if (atLoad != null) {
      state.forced = atLoad;
      applyStage(atLoad, null, 'forced');
    }
  } catch (e) { /* load-time force is best-effort */ }

  root.UnoDegrade = {
    SAMPLE_MS: SAMPLE_MS,
    LONGTASK_WINDOW_MS: LONGTASK_WINDOW_MS,
    CALM_MS: CALM_MS,
    THRESHOLDS: THRESHOLDS,
    CALM: CALM,
    install: install,
    force: force,
    setStage: force,
    auto: auto,
    evaluate: evaluate,
    applyStage: applyStage,
    stageForReadings: stageForReadings,
    sampleHeapMB: sampleHeapMB,
    sampleDom: sampleDom,
    apngToSvgSrc: apngToSvgSrc,
    swapLiveFrameApngs: swapLiveFrameApngs,
    _state: state,
  };

  // Keep the shared hook defined even before install(), so the
  // compositor agent and level-frames.js can read it at any time
  // without a typeof dance (stage 0 = healthy).
  try {
    if (root && root.__unoDegradeStage == null) root.__unoDegradeStage = 0;
    if (root && root.__unoDegraded == null) root.__unoDegraded = false;
  } catch (e) { /* hook init is best-effort */ }
})(typeof window !== 'undefined' ? window : this);
