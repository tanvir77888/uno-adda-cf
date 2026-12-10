// UNO Adda — level frames (v5.20, Package 2).
//
// EARNED prestige frames: a player's frame tier follows their level
// (1-50, stored by the coordinator's level system) and upgrades
// automatically the moment they level up — nobody equips anything
// manually. These are NOT shop frames: the shop sells its own
// frame_gold design; level frames live in /assets/frames/ and are
// never sold, never priced, never listed in the shop.
//
// Plain script, no imports, no network, no toasts, no game logic.
// Attach: window.LevelFrames. The coordinator calls wrapAvatar()
// from the existing avatar render sites (avatarHtml / paintAvatarEl
// in public/app.js) — pass the avatar HTML through unchanged.
//
//   LevelFrames.wrapAvatar(avatarHtml(player, 0, 'span'), player.level || 1, 'md')
//
// Asset layout (verified against public/assets/MANIFEST.md):
//   display PNG : /assets/frames/<tier>.png            (1024x1024 RGBA)
//   display thumb (v5.26.9 fix #4, probe-41 method): the md/lg display
//     paths below use LANCZOS downscales of the v2 masters instead of
//     the 1024px file — <tier>_128.png for sm/md (~56px display,
//     64 KiB decoded) and <tier>_256.png for lg (~120px display,
//     256 KiB decoded). Decoded 4.0 MiB -> 0.06/0.25 MiB per tier,
//     pixel-identical at display size (worst mean diff 3.83/255 at
//     56px, 2.67/255 at 120px — same bar probe 41 shipped at).
//     The 1024px masters stay on disk untouched (framePngForLevel).
//   WHY NOT THE SVG TWINS at md/lg: the .svg files still show the
//     v1 designs — the frames-v2 swap (2026-11-25, owner FINAL)
//     replaced the PNGs only (MANIFEST.md). An md/lg surface on SVG
//     would render DIFFERENT (old) art, breaking visual parity, so
//     the SVG stays exactly where it already is: sm seats only
//     (pods / turn bar / board), which already show v1 art today.
//     The thumbs keep the v2 art everywhere it shows today.
//   animated    : /assets/fx/<tier>_transparent.apng   (256x256, true alpha)
//   lvl15 glow  : /assets/frames/lvl15_glow.png — celebration variant,
//                 shown at the level-up moment only, never as the
//                 everyday display frame.
(function (global) {
  'use strict';

  // Milestone tiers, lowest level first. Between milestones the last
  // unlocked tier shows (e.g. level 14 -> lvl10, level 49 -> lvl45).
  var TIERS = [
    { min: 1, tier: 'lvl01' },
    { min: 5, tier: 'lvl05' },
    { min: 10, tier: 'lvl10' },
    { min: 15, tier: 'lvl15' },
    { min: 20, tier: 'lvl20' },
    { min: 25, tier: 'lvl25' },
    { min: 30, tier: 'lvl30' },
    { min: 35, tier: 'lvl35' },
    { min: 45, tier: 'lvl45' },
    { min: 50, tier: 'lvl50_max' }
  ];

  var SIZES = { sm: 'sm', md: 'md', lg: 'lg' };

  // Coerce anything level-ish into a whole level in 1..50.
  // Missing / NaN / non-numeric -> 1; above 50 clamps to 50.
  function clampLevel(level) {
    var n = Math.floor(Number(level));
    if (!isFinite(n)) return 1;
    if (n < 1) return 1;
    if (n > 50) return 50;
    return n;
  }

  // Tier key for any level, e.g. tierForLevel(7) === 'lvl05'.
  function tierForLevel(level) {
    var lv = clampLevel(level);
    var tier = 'lvl01';
    for (var i = 0; i < TIERS.length; i++) {
      if (lv >= TIERS[i].min) tier = TIERS[i].tier;
      else break;
    }
    return tier;
  }

  // Static display frame (the everyday frame on every avatar).
  // v5.26.9 fix #4: no display path uses the 1024px master any more —
  // see frameThumbForLevel below. Kept as the full-res accessor.
  function framePngForLevel(level) {
    return '/assets/frames/' + tierForLevel(level) + '.png';
  }

  // Display-size thumb of the static frame (v5.26.9 fix #4, probe-41
  // method: LANCZOS downscale of the v2 master, same art at display
  // size). 'sm'/'md' (~56px display) -> 128px file (64 KiB decoded);
  // 'lg' (~120px display) -> 256px file (256 KiB decoded). Either is
  // >=2x the display size at DSF 2, so no sharpness loss.
  function frameThumbForLevel(level, size) {
    var tier = tierForLevel(level);
    return '/assets/frames/' + tier + ((size === 'lg') ? '_256.png' : '_128.png');
  }

  // Vector twin of the display frame (same tier, .svg).
  function frameSvgForLevel(level) {
    return '/assets/frames/' + tierForLevel(level) + '.svg';
  }

  // Animated frame (256px APNG, true alpha) — for the level-up
  // celebration moment only; too heavy (~2.5-3 MB each) to overlay
  // on every avatar on a crowded screen.
  function frameApngForLevel(level) {
    return '/assets/fx/' + tierForLevel(level) + '_transparent.apng';
  }

  // The lvl15 glow variant exists ONLY for tier lvl15 (levels 15-19).
  // Returns the glow PNG path, or null where no glow variant exists.
  function glowPngForLevel(level) {
    return tierForLevel(level) === 'lvl15' ? '/assets/frames/lvl15_glow.png' : null;
  }

  // Animated twin of the lvl15 glow (celebration moment), else null.
  function glowApngForLevel(level) {
    return tierForLevel(level) === 'lvl15' ? '/assets/fx/lvl15_glow_transparent.apng' : null;
  }

  // Display-size thumb of the lvl15 glow (celebration moment only),
  // 256px — the celebration box shows it at 120px. Else null.
  function glowThumbForLevel(level) {
    return tierForLevel(level) === 'lvl15' ? '/assets/frames/lvl15_glow_256.png' : null;
  }

  // Vector twin of the lvl15 glow (same tier, .svg), else null.
  // v5.26.3 MEMORY: the SVG seat-frame path uses this when the glow
  // variant is shown at seat size, so no 1024px PNG decodes there.
  function glowSvgForLevel(level) {
    return tierForLevel(level) === 'lvl15' ? '/assets/frames/lvl15_glow.svg' : null;
  }

  // "LV n" badge. Standalone use only (lobby chip, profile) — it is
  // NOT embedded by wrapAvatar() any more: the frame PNG's own
  // "LVL n" ribbon shows the level (owner FINAL 2026-11-25 17:17),
  // and the pill covered the photo's bottom rim at every size.
  function badgeHtml(level) {
    var lv = clampLevel(level);
    return '<span class="lvl-badge" data-level="' + lv + '" title="Level ' + lv + '">LV ' + lv + '</span>';
  }

  // Wrap an avatar's HTML with its auto-equipped level frame (no LV
  // pill — the ribbon on the frame PNG shows the level).
  //   avatarHtml : the string avatarHtml(s, idx, tag) already produced
  //                (photo <img>, coloured initials sprite, or plain
  //                .avatar div) — passed through unchanged.
  //   level      : player level 1-50 (anything falsy/invalid -> 1).
  //   size       : 'sm' ~40px (table pods / turn bar),
  //                'md' ~56px (lobby / leaderboard / friends),
  //                'lg' ~120px (profile). Anything else -> 'md'.
  //   opts       : optional { animated: bool, glow: bool, svg: bool }.
  //                animated -> the tier APNG instead of the PNG
  //                (celebration use only); glow -> the lvl15 glow
  //                PNG when the tier is lvl15 (celebration use only).
  //                svg -> the vector twin (.svg) instead of the
  //                1024px PNG (v5.26.3 MEMORY: seat frames at table
  //                size — the PNG decodes to 4 MB per seat and was
  //                rebuilt as a new <img> on every snapshot; the SVG
  //                rasterises at display size, ~6 KB at 40px, and is
  //                cached by the browser across rebuilds).
  //                No opts -> the display-size thumb (v5.26.9 fix #4):
  //                _128.png at sm/md, _256.png at lg. The 1024px PNG
  //                is never painted by any display path any more.
  function wrapAvatar(avatarHtml, level, size, opts) {
    var lv = clampLevel(level);
    var tier = tierForLevel(lv);
    var sz = SIZES[size] || 'md';
    opts = opts || {};
    var src;
    // F10 (v5.26.9): at degrade stage 2+ an animated frame request
    // (celebration APNG, ~9 MB decoded) serves the SVG twin instead
    // — same artwork, no decode spike. The everyday static frame is
    // untouched; only the animated variant degrades. (global here is
    // window in the browser, so this reads window.__unoDegradeStage.)
    var degradedAnim = !!opts.animated && typeof global !== 'undefined' && global && global.__unoDegradeStage >= 2;
    // Degraded-animated first: at stage 2+ an animated request
    // serves the SVG twin even for the lvl15 glow variant. (When
    // not degraded, degradedAnim is false and the order below is
    // exactly the images agent's one.)
    // v5.26.9 fix #4: display-size thumbs — the 1024px master is
    // never painted by any display path any more.
    if (opts.animated && degradedAnim) src = (opts.glow && tier === 'lvl15') ? glowSvgForLevel(lv) : frameSvgForLevel(lv);
    else if (opts.glow && tier === 'lvl15') src = opts.svg ? glowSvgForLevel(lv) : glowThumbForLevel(lv);
    else if (opts.animated) src = frameApngForLevel(lv);
    else if (opts.svg) src = frameSvgForLevel(lv);
    else src = frameThumbForLevel(lv, sz);
    var imgCls = 'lvl-frame-img' + (opts.animated && !degradedAnim ? ' lvl-frame-animated' : '') +
      (opts.glow && tier === 'lvl15' ? ' lvl-frame-glow' : '') +
      (opts.svg ? ' lvl-frame-svg' : '');
    return '<span class="lvl-frame-wrap lvl-frame-' + sz + '" data-tier="' + tier +
      '" data-level="' + lv + '">' +
      '<span class="lvl-frame-avatar">' + (avatarHtml || '') + '</span>' +
      '<img class="' + imgCls + '" src="' + src + '" alt="" aria-hidden="true" draggable="false">' +
      '</span>';
  }

  global.LevelFrames = {
    TIERS: TIERS,
    SIZES: ['sm', 'md', 'lg'],
    clampLevel: clampLevel,
    tierForLevel: tierForLevel,
    framePngForLevel: framePngForLevel,
    frameThumbForLevel: frameThumbForLevel,
    frameSvgForLevel: frameSvgForLevel,
    frameApngForLevel: frameApngForLevel,
    glowPngForLevel: glowPngForLevel,
    glowThumbForLevel: glowThumbForLevel,
    glowApngForLevel: glowApngForLevel,
    glowSvgForLevel: glowSvgForLevel,
    badgeHtml: badgeHtml,
    wrapAvatar: wrapAvatar
  };
})(typeof window !== 'undefined' ? window : globalThis);
