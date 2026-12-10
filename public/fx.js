/* ------------------------------------------------------------ UNO Adda FX
 * FX module (v5.23 'fx-1'). Plain script — attaches to window.FX.
 * Loads with NO DOM (every helper guards `typeof document`); the test
 * suite loads it in a vm sandbox and drives it with stub documents.
 *
 * FX-OFF (v5.26.7, owner order 2026-11-27 15:46): FX_ENABLED = false
 * below — every playback entry point is a no-op (see the flag).
 *
 * Assets live in assets/fx/ (see public/assets/MANIFEST.md):
 *   - 28 FX APNGs + 11 level APNGs (256px at v5.26.2; a later pass
 *     regenerates them smaller — NO code here assumes a pixel size:
 *     fxImg() sizes come from the caller, never from the file).
 *   - fx_coin.png + fx_winpodium.png — transparent PNGs, NO APNG exists
 *     (keying them out punches holes / leaves them ghostly), so they are
 *     animated with CSS instead (spin / float-bounce in fx.css).
 *   - NO .webm anywhere: the supplied WebMs have solid backgrounds.
 *
 * v5.26.3 MEMORY: APNGs are decoded bitmaps — a 256px frame is 0.25 MB
 * and the 39 files hold 1,473 frames (~368 MB if all decoded). Two
 * caps keep a match from dying to the Android low-memory killer:
 *   - paintFxIcons() no longer paints ANY APNG at boot (the 5 mode
 *     tiles + 60-frame logo alone decoded to ~60 MB before the user
 *     could even tap Play);
 *   - playFx() dedupes by event and caps live timed layers at 2, so a
 *     stacking war can never hold 2-3 powerPlus2/4 layers at once.
 *
 * The coordinator wires this in (see the integration snippet in the
 * FX handover): index.html loads fx.css + fx.js before app.js, and
 * app.js calls FX.playFx(...) from the named hooks + FX.init() at boot.
 * Do NOT re-wire the v5.20 level-up celebration: the results-screen XP
 * box keeps its tier-APNG celebration (paintEndXp). The 'levelup' /
 * 'frameupgrade' events here are for OTHER surfaces (profile / lobby
 * level badge changing after a match); 'xpstar' is a small accent on
 * XP gain and never replaces the tier APNG.
 */
(function (root) {
  'use strict';

  var FX_BASE = 'assets/fx/';

  // FX-OFF (owner order 2026-11-27 15:46 Dhaka: "এফেক্ট একদম বন্ধ করে
  // দাও"). The whole FX overlay system is OFF: playFx / fxPlay,
  // showLoading, playTransition and paintFxIcons are no-ops, so no
  // FX APNG/PNG is ever fetched or played and no .fx-layer ever
  // enters the DOM. Single reversible kill-switch: set this to true
  // and every entry point below works exactly as before — no call
  // site was deleted (app.js still calls window.FX.* guarded), the
  // registry, files and fx.css are untouched, and the level frames
  // (level-frames.js, static PNG/SVG) are a separate system that
  // keeps rendering. hideLoading() / clearFx() stay live so any
  // stale layer is still removable.
  var FX_ENABLED = false;

  // key -> { file, kind: 'apng' | 'png', label }
  var REGISTRY = {
    levelup:        { file: 'fx_levelup_transparent.apng',        kind: 'apng', label: 'Level up' },
    frameupgrade:   { file: 'fx_frameupgrade_transparent.apng',   kind: 'apng', label: 'Frame upgrade' },
    xpstar:         { file: 'fx_xpstar_transparent.apng',         kind: 'apng', label: 'XP star' },
    divisionBronze: { file: 'fx_division_bronze_transparent.apng', kind: 'apng', label: 'Division bronze' },
    divisionSilver: { file: 'fx_division_silver_transparent.apng', kind: 'apng', label: 'Division silver' },
    divisionGold:   { file: 'fx_division_gold_transparent.apng',   kind: 'apng', label: 'Division gold' },
    unopop:         { file: 'fx_unopop_transparent.apng',         kind: 'apng', label: 'UNO pop' },
    powerPlus2:     { file: 'fx_power_plus2_transparent.apng',    kind: 'apng', label: 'Power +2' },
    powerPlus4:     { file: 'fx_power_plus4_transparent.apng',    kind: 'apng', label: 'Power +4' },
    winpodium:      { file: 'fx_winpodium.png',                   kind: 'png',  label: 'Win podium' },
    coin:           { file: 'fx_coin.png',                        kind: 'png',  label: 'Coin' },
    logo:           { file: 'fx_logo_transparent.apng',           kind: 'apng', label: 'UNO Adda logo' },
    seasonbanner:   { file: 'fx_seasonbanner_transparent.apng',   kind: 'apng', label: 'Season banner' },
    invite:         { file: 'fx_invite_transparent.apng',         kind: 'apng', label: 'Invite' },
    dailygift:      { file: 'fx_dailygift_transparent.apng',      kind: 'apng', label: 'Daily gift' },
    loading:        { file: 'fx_loading_transparent.apng',        kind: 'apng', label: 'Loading' },
    spinwheel:      { file: 'fx_spinwheel_transparent.apng',      kind: 'apng', label: 'Spin wheel' },
    modeCards:      { file: 'fx_mode_cards_transparent.apng',     kind: 'apng', label: 'Classic mode' },
    modeFriends:    { file: 'fx_mode_friends_transparent.apng',   kind: 'apng', label: 'Friends mode' },
    modeLightning:  { file: 'fx_mode_lightning_transparent.apng', kind: 'apng', label: 'Quick Match mode' },
    modeShield:     { file: 'fx_mode_shield_transparent.apng',    kind: 'apng', label: 'Shield mode' },
    modeSwirl:      { file: 'fx_mode_swirl_transparent.apng',     kind: 'apng', label: 'Go Wild mode' },
    modeTarget:     { file: 'fx_mode_target_transparent.apng',    kind: 'apng', label: 'Target mode' },
    modeTrophy:     { file: 'fx_mode_trophy_transparent.apng',    kind: 'apng', label: 'Division mode' },
    clanBolt:       { file: 'fx_clan_bolt_transparent.apng',      kind: 'apng', label: 'Clan bolt' },
    clanCrown:      { file: 'fx_clan_crown_transparent.apng',     kind: 'apng', label: 'Clan crown' },
    clanFlame:      { file: 'fx_clan_flame_transparent.apng',     kind: 'apng', label: 'Clan flame' },
    clanMoon:       { file: 'fx_clan_moon_transparent.apng',      kind: 'apng', label: 'Clan moon' },
    clanStar:       { file: 'fx_clan_star_transparent.apng',      kind: 'apng', label: 'Clan star' },
    clanSwords:     { file: 'fx_clan_swords_transparent.apng',    kind: 'apng', label: 'Clan swords' },
    level01:        { file: 'lvl01_transparent.apng',             kind: 'apng', label: 'Level 1 frame' },
    level05:        { file: 'lvl05_transparent.apng',             kind: 'apng', label: 'Level 5 frame' },
    level10:        { file: 'lvl10_transparent.apng',             kind: 'apng', label: 'Level 10 frame' },
    level15:        { file: 'lvl15_transparent.apng',             kind: 'apng', label: 'Level 15 frame' },
    level15Glow:    { file: 'lvl15_glow_transparent.apng',        kind: 'apng', label: 'Level 15 glow frame' },
    level20:        { file: 'lvl20_transparent.apng',             kind: 'apng', label: 'Level 20 frame' },
    level25:        { file: 'lvl25_transparent.apng',             kind: 'apng', label: 'Level 25 frame' },
    level30:        { file: 'lvl30_transparent.apng',             kind: 'apng', label: 'Level 30 frame' },
    level35:        { file: 'lvl35_transparent.apng',             kind: 'apng', label: 'Level 35 frame' },
    level45:        { file: 'lvl45_transparent.apng',             kind: 'apng', label: 'Level 45 frame' },
    level50Max:     { file: 'lvl50_max_transparent.apng',         kind: 'apng', label: 'Level 50 MAX frame' }
  };

  // Screen transitions (timings from transitions.md, public/assets/screens/).
  var TRANSITIONS = {
    'home-setup':    { ms: 450, cls: 'fx-tr-home-setup' },
    'setup-lobby':   { ms: 500, cls: 'fx-tr-setup-lobby' },
    'table-results': { ms: 900, cls: 'fx-tr-table-results' }
  };

  // Home mode tile (data-tile) -> mode-icon registry key.
  // v5.26.3 MEMORY: retained for compatibility (tests + any future
  // on-demand use), but paintFxIcons() NO LONGER paints these at boot
  // — the five 36-frame mode APNGs decoded to ~45 MB before play.
  var MODE_TILE = {
    quick: 'modeLightning',
    bots: 'modeCards',
    wild: 'modeSwirl',
    friends: 'modeFriends',
    division: 'modeTrophy'
  };

  // Event -> registry key + default anchor + auto-dismiss.
  // Anchors are elements that already exist in index.html; when the
  // anchor is absent the layer falls back to document.body.
  var EVENTS = {
    unopop:         { key: 'unopop',         ms: 1550, anchor: '#uno-pop' },
    powerPlus2:     { key: 'powerPlus2',     ms: 1200, anchor: '#view-game' },
    powerPlus4:     { key: 'powerPlus4',     ms: 1200, anchor: '#view-game' },
    winpodium:      { key: 'winpodium',      ms: 2500, anchor: '#end-podium' },
    coin:           { key: 'coin',           ms: 1400, anchor: '#pot-pop' },
    levelup:        { key: 'levelup',        ms: 2200, anchor: '#profile-modal' },
    frameupgrade:   { key: 'frameupgrade',   ms: 2200, anchor: '#profile-modal' },
    xpstar:         { key: 'xpstar',         ms: 1200, anchor: '#end-modal' },
    spinwheel:      { key: 'spinwheel',      ms: 2000, anchor: '#spin-modal' },
    dailygift:      { key: 'dailygift',      ms: 2000, anchor: '#btn-gift' },
    invite:         { key: 'invite',         ms: 1800, anchor: '#invite-pop' },
    loading:        { key: 'loading',        ms: 0,    anchor: null }, // persistent; hideLoading() removes it
    seasonbanner:   { key: 'seasonbanner',   ms: 2500, anchor: '#view-division' },
    logo:           { key: 'logo',           ms: 2000, anchor: null },
    divisionBronze: { key: 'divisionBronze', ms: 1800, anchor: '#view-division' },
    divisionSilver: { key: 'divisionSilver', ms: 1800, anchor: '#view-division' },
    divisionGold:   { key: 'divisionGold',   ms: 1800, anchor: '#view-division' },
    clanBolt:       { key: 'clanBolt',       ms: 1800, anchor: '#clan-modal' },
    clanCrown:      { key: 'clanCrown',      ms: 1800, anchor: '#clan-modal' },
    clanFlame:      { key: 'clanFlame',      ms: 1800, anchor: '#clan-modal' },
    clanMoon:       { key: 'clanMoon',       ms: 1800, anchor: '#clan-modal' },
    clanStar:       { key: 'clanStar',       ms: 1800, anchor: '#clan-modal' },
    clanSwords:     { key: 'clanSwords',     ms: 1800, anchor: '#clan-modal' },
    modeCards:      { key: 'modeCards',      ms: 1500, anchor: null },
    modeFriends:    { key: 'modeFriends',    ms: 1500, anchor: null },
    modeLightning:  { key: 'modeLightning',  ms: 1500, anchor: null },
    modeShield:     { key: 'modeShield',     ms: 1500, anchor: null },
    modeSwirl:      { key: 'modeSwirl',      ms: 1500, anchor: null },
    modeTarget:     { key: 'modeTarget',     ms: 1500, anchor: null },
    modeTrophy:     { key: 'modeTrophy',     ms: 1500, anchor: null }
  };

  function doc() {
    return (typeof document !== 'undefined') ? document : null;
  }

  function fxFile(key) {
    var e = REGISTRY[key];
    return e ? FX_BASE + e.file : '';
  }

  function fxClass(key) {
    var e = REGISTRY[key];
    if (!e) return '';
    var c = e.kind === 'png' ? 'fx-png' : 'fx-apng';
    if (key === 'coin') c += ' fx-coin';
    if (key === 'winpodium') c += ' fx-winpodium';
    return c;
  }

  function fxImg(key, size) {
    var e = REGISTRY[key];
    if (!e) return '';
    var s = (typeof size === 'number' && size > 0) ? size : 128;
    return '<img class="fx-img ' + fxClass(key) + '" src="' + FX_BASE + e.file +
      '" alt="' + e.label + '" width="' + s + '" height="' + s + '">';
  }

  function resolveContainer(d, opts, anchorSel) {
    if (opts && opts.container) {
      if (typeof opts.container === 'string') return d.querySelector(opts.container);
      return opts.container; // element (or stub with appendChild)
    }
    if (anchorSel) {
      var a = d.querySelector(anchorSel);
      if (a) return a;
    }
    return d.body || null;
  }

  var loadingEl = null;

  // v5.26.3 MEMORY — live-layer budget. Timed FX layers are decoded
  // APNG bitmaps (~9 MB each at 256px); without a cap a stacking war
  // (+2 on +2 on +4, UNO pop on top) held 3+ at once on top of the
  // boot-painted tiles. MAX_LIVE_FX = 2 timed layers, deduped by event:
  // replaying an event restarts it instead of stacking a second copy,
  // and a third distinct event evicts the oldest. The persistent
  // 'loading' layer is exempt (it is the only layer while searching)
  // and is never evicted.
  var MAX_LIVE_FX = 2;
  var liveFx = []; // [{ event, layer, timer }] — timed layers only, oldest first

  function removeLive(rec) {
    var i = liveFx.indexOf(rec);
    if (i >= 0) liveFx.splice(i, 1);
    if (rec.timer) {
      try { clearTimeout(rec.timer); } catch (e) { /* timer already fired */ }
      rec.timer = null;
    }
    if (rec.layer && rec.layer.parentNode && typeof rec.layer.parentNode.removeChild === 'function') {
      try { rec.layer.parentNode.removeChild(rec.layer); } catch (e) { /* already gone */ }
    }
  }

  function liveFxCount() {
    return liveFx.length;
  }

  function clearFx() {
    while (liveFx.length) removeLive(liveFx[0]);
    if (loadingEl && loadingEl.parentNode && typeof loadingEl.parentNode.removeChild === 'function') {
      try { loadingEl.parentNode.removeChild(loadingEl); } catch (e) { /* already gone */ }
    }
    loadingEl = null;
  }

  // Play one FX event. opts: { container (selector|element), size, ms }.
  // Returns true when a layer was added, false otherwise (no DOM,
  // unknown event, or no container to attach to). 'loading' is
  // persistent — hideLoading() removes it; every other event removes
  // its own layer after `ms`. Dedupe + cap (v5.26.3): a repeat of a
  // live event restarts it; more than MAX_LIVE_FX timed layers evicts
  // the oldest first.
  function playFx(event, opts) {
    if (!FX_ENABLED) return false; // FX-OFF (owner 2026-11-27): no overlay, no fetch
    // F10 (v5.26.9): at degrade stage 3 no new APNG layer is
    // created at all — the game carries on without the effect.
    // (FX is off in v5.26.7+, so this is a dormant guard for any
    // future re-enable; it costs one comparison when FX is on.)
    if (typeof window !== 'undefined' && window.__unoDegradeStage >= 3) return false;
    var ev = EVENTS[event];
    if (!ev) return false;
    var d = doc();
    if (!d) return false;
    var container = resolveContainer(d, opts || {}, ev.anchor);
    if (!container || typeof container.appendChild !== 'function') return false;
    var size = (opts && typeof opts.size === 'number' && opts.size > 0) ? opts.size : 160;
    var layer = d.createElement('div');
    layer.className = 'fx-layer fx-ev-' + event + ' ' + fxClass(ev.key);
    // v5.26.3 FX-size fix: pin the requested size on the layer as
    // --fx-size; fx.css sizes .fx-layer .fx-img from it. The
    // width/height attributes fxImg() emits are presentational hints
    // (specificity 0) and the old `width:auto` in fx.css overrode
    // them, so every effect rendered at its 256px intrinsic size.
    // Guarded: stub documents in the test suite have no style object.
    if (layer.style && typeof layer.style.setProperty === 'function') {
      layer.style.setProperty('--fx-size', size + 'px');
    }
    layer.innerHTML = fxImg(ev.key, size);
    if (event === 'loading') {
      if (loadingEl && loadingEl.parentNode) loadingEl.parentNode.removeChild(loadingEl);
      container.appendChild(layer);
      loadingEl = layer;
      return true;
    }
    var i, rec;
    for (i = liveFx.length - 1; i >= 0; i--) {
      if (liveFx[i].event === event) removeLive(liveFx[i]); // dedupe: restart, don't stack
    }
    while (liveFx.length >= MAX_LIVE_FX) removeLive(liveFx[0]); // cap: evict oldest
    container.appendChild(layer);
    rec = { event: event, layer: layer, timer: null };
    liveFx.push(rec);
    var ms = (opts && typeof opts.ms === 'number' && opts.ms > 0) ? opts.ms : ev.ms;
    if (typeof setTimeout === 'function') {
      rec.timer = setTimeout(function () { removeLive(rec); }, ms);
    }
    return true;
  }
  // Alias — app.js calls it fxPlay in places.
  function fxPlay(event, opts) { return playFx(event, opts); }

  // The live-search screen has its own CSS ring spinner (.mm-spinner);
  // the FX card-fan would cover it (two spinners, one invisible) —
  // hide it while the loading layer shows, restore it on hideLoading.
  var hiddenSpinner = null;

  function showLoading(container) {
    if (!FX_ENABLED) return false; // FX-OFF: no loading layer; the .mm-spinner ring stays the indicator
    if (container && typeof container.querySelector === 'function') {
      try {
        var sp = container.querySelector('.mm-spinner');
        if (sp && sp.classList && typeof sp.classList.add === 'function') {
          sp.classList.add('hidden');
          hiddenSpinner = sp;
        }
      } catch (e) { /* no spinner or stub DOM — loading still shows */ }
    }
    return playFx('loading', container ? { container: container } : {});
  }

  function hideLoading() {
    if (hiddenSpinner && hiddenSpinner.classList && typeof hiddenSpinner.classList.remove === 'function') {
      try { hiddenSpinner.classList.remove('hidden'); } catch (e) { /* ignore */ }
      hiddenSpinner = null;
    }
    if (loadingEl && loadingEl.parentNode) {
      try { loadingEl.parentNode.removeChild(loadingEl); } catch (e) { /* already gone */ }
    }
    loadingEl = null;
    return true;
  }

  // Screen transition. `done` fires mid-flight (~45% of the duration)
  // so the caller can switch views while the outgoing screen is still
  // covered; the class is removed at 100%. Without DOM, or for an
  // unknown name, `done` is called immediately and false is returned.
  function playTransition(name, done) {
    var tr = TRANSITIONS[name];
    var hasDom = !!doc();
    if (!FX_ENABLED || !tr || !hasDom) { // FX-OFF: no transition; done fires at once so no caller ever waits
      if (typeof done === 'function') done();
      return false;
    }
    var body = doc().body;
    if (!body || !body.classList) {
      if (typeof done === 'function') done();
      return false;
    }
    body.classList.add(tr.cls);
    body.classList.add('fx-tr-active');
    setTimeout(function () {
      if (typeof done === 'function') done();
    }, Math.round(tr.ms * 0.45));
    setTimeout(function () {
      body.classList.remove(tr.cls);
      body.classList.remove('fx-tr-active');
    }, tr.ms);
    return true;
  }

  // Paint the static FX icons at boot (idempotent — already-swapped
  // nodes carry data-fx="1"):
  //   - coin <img class="coin-ic" src="art/coin_64.webp"> -> CSS-spun coin
  //     (fx_coin.png is ONE static frame — cheap, and it stays).
  //
  // v5.26.3 MEMORY: this used to ALSO paint APNGs at boot — the five
  // home mode tiles (emoji -> mode APNG, ~45 MB decoded) and the brand /
  // splash logo (60-frame logo APNG, ~15 MB decoded). That is gone:
  // the tiles keep their emoji (the static art already in index.html)
  // and the logos keep their static PNG src. Nothing here decodes an
  // APNG before the user taps anything. MODE_TILE above is kept only
  // for compatibility; nothing paints from it at boot any more.
  // Pass a root element to limit the swap (e.g. after a re-render);
  // defaults to the whole document.
  function paintFxIcons(root) {
    if (!FX_ENABLED) return false; // FX-OFF: coin imgs keep art/coin_64.webp; no fx_coin.png fetch
    var d = doc();
    if (!d) return false;
    var scope = root || d;
    var q = function (sel) {
      try { return scope.querySelectorAll(sel); } catch (e) { return []; }
    };
    var i, el;
    var coins = q('img.coin-ic[src="art/coin_64.webp"]');
    for (i = 0; i < coins.length; i++) {
      el = coins[i];
      if (el.getAttribute('data-fx')) continue;
      var span = d.createElement('span');
      span.className = 'fx-coin-chip fx-coin';
      span.innerHTML = fxImg('coin', 20);
      span.setAttribute('data-fx', '1');
      if (el.parentNode) el.parentNode.replaceChild(span, el);
    }
    return true;
  }

  function init() {
    return paintFxIcons();
  }

  root.FX = {
    FX_ENABLED: FX_ENABLED,
    FX_BASE: FX_BASE,
    REGISTRY: REGISTRY,
    TRANSITIONS: TRANSITIONS,
    MODE_TILE: MODE_TILE,
    EVENTS: EVENTS,
    fxFile: fxFile,
    fxClass: fxClass,
    fxImg: fxImg,
    playFx: playFx,
    fxPlay: fxPlay,
    showLoading: showLoading,
    hideLoading: hideLoading,
    playTransition: playTransition,
    paintFxIcons: paintFxIcons,
    init: init,
    MAX_LIVE_FX: MAX_LIVE_FX,
    liveFxCount: liveFxCount,
    clearFx: clearFx
  };
})(typeof window !== 'undefined' ? window : this);
