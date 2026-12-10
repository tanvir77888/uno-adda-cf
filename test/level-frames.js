// UNO Adda — level-frames test (v5.20, Package 2).
//
// Plain `node test/level-frames.js` — NO wrangler, NO server, NO jsdom.
// Loads public/level-frames.js in a vm sandbox (the module is a plain
// script that attaches to window.LevelFrames) and checks:
//   - tier boundaries, clamping, and level -> asset paths
//   - badge text, wrapAvatar output (frame path + badge + avatar html)
//   - every referenced PNG/APNG actually exists on disk
//   - the CSS hooks the module needs exist in level-frames.css
//
// Exit code: 0 when every check passes, 1 on the FIRST failure.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(__dirname, '..');
const pub = path.join(repo, 'public');

let pass = 0;
function check(label, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS -', label);
  } else {
    console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : '');
    console.log(`level-frames: ${pass} passed, 1 failed — ${label}`);
    process.exit(1);
  }
}

// ------------------------------------------------------------ load the module
const src = fs.readFileSync(path.join(pub, 'level-frames.js'), 'utf8');
const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'level-frames.js' });
const LF = sandbox.window.LevelFrames;
check('module attaches window.LevelFrames', !!LF && typeof LF === 'object');
for (const fn of ['tierForLevel', 'framePngForLevel', 'frameThumbForLevel', 'frameSvgForLevel', 'frameApngForLevel',
  'glowPngForLevel', 'glowThumbForLevel', 'glowSvgForLevel', 'badgeHtml', 'wrapAvatar']) {
  check(`LevelFrames.${fn} is a function`, typeof LF[fn] === 'function');
}

// ------------------------------------------------------------ tier boundaries
console.log('--- tier boundaries');
check('1 -> lvl01', LF.tierForLevel(1) === 'lvl01');
check('4 -> lvl01', LF.tierForLevel(4) === 'lvl01');
check('5 -> lvl05', LF.tierForLevel(5) === 'lvl05');
check('9 -> lvl05', LF.tierForLevel(9) === 'lvl05');
check('10 -> lvl10', LF.tierForLevel(10) === 'lvl10');
check('14 -> lvl10', LF.tierForLevel(14) === 'lvl10');
check('15 -> lvl15', LF.tierForLevel(15) === 'lvl15');
check('19 -> lvl15', LF.tierForLevel(19) === 'lvl15');
check('20 -> lvl20', LF.tierForLevel(20) === 'lvl20');
check('24 -> lvl20', LF.tierForLevel(24) === 'lvl20');
check('25 -> lvl25', LF.tierForLevel(25) === 'lvl25');
check('29 -> lvl25', LF.tierForLevel(29) === 'lvl25');
check('30 -> lvl30', LF.tierForLevel(30) === 'lvl30');
check('34 -> lvl30', LF.tierForLevel(34) === 'lvl30');
check('35 -> lvl35', LF.tierForLevel(35) === 'lvl35');
check('44 -> lvl35', LF.tierForLevel(44) === 'lvl35');
check('45 -> lvl45', LF.tierForLevel(45) === 'lvl45');
check('49 -> lvl45', LF.tierForLevel(49) === 'lvl45');
check('50 -> lvl50_max', LF.tierForLevel(50) === 'lvl50_max');
check('999 -> lvl50_max (clamped)', LF.tierForLevel(999) === 'lvl50_max');
check('0 -> lvl01 (clamped)', LF.tierForLevel(0) === 'lvl01');
check('-3 -> lvl01 (clamped)', LF.tierForLevel(-3) === 'lvl01');
check('undefined -> lvl01', LF.tierForLevel(undefined) === 'lvl01');
check('null -> lvl01', LF.tierForLevel(null) === 'lvl01');
check('7.9 -> lvl05 (floored)', LF.tierForLevel(7.9) === 'lvl05');

// ------------------------------------------------------------ asset paths
console.log('--- asset paths');
check('framePngForLevel(1) = /assets/frames/lvl01.png',
  LF.framePngForLevel(1) === '/assets/frames/lvl01.png', LF.framePngForLevel(1));
check('framePngForLevel(7) = /assets/frames/lvl05.png',
  LF.framePngForLevel(7) === '/assets/frames/lvl05.png', LF.framePngForLevel(7));
check('framePngForLevel(50) = /assets/frames/lvl50_max.png',
  LF.framePngForLevel(50) === '/assets/frames/lvl50_max.png', LF.framePngForLevel(50));
// v5.26.9 fix #4: display-size thumbs (probe-41 method) — the 1024px
// master is never painted any more; md/sm use the 128px thumb, lg the
// 256px thumb. framePngForLevel above stays the full-res accessor.
check('frameThumbForLevel(1, md) = /assets/frames/lvl01_128.png',
  LF.frameThumbForLevel(1, 'md') === '/assets/frames/lvl01_128.png', LF.frameThumbForLevel(1, 'md'));
check('frameThumbForLevel(7, lg) = /assets/frames/lvl05_256.png',
  LF.frameThumbForLevel(7, 'lg') === '/assets/frames/lvl05_256.png', LF.frameThumbForLevel(7, 'lg'));
check('frameThumbForLevel(50, lg) = /assets/frames/lvl50_max_256.png',
  LF.frameThumbForLevel(50, 'lg') === '/assets/frames/lvl50_max_256.png', LF.frameThumbForLevel(50, 'lg'));
check('frameThumbForLevel defaults (no size) to the 128px thumb',
  LF.frameThumbForLevel(3) === '/assets/frames/lvl01_128.png', LF.frameThumbForLevel(3));
check('glowThumbForLevel(15) = /assets/frames/lvl15_glow_256.png',
  LF.glowThumbForLevel(15) === '/assets/frames/lvl15_glow_256.png', LF.glowThumbForLevel(15));
check('glowThumbForLevel(20) = null (no glow variant)',
  LF.glowThumbForLevel(20) === null, LF.glowThumbForLevel(20));
check('frameApngForLevel(1) = /assets/fx/lvl01_transparent.apng',
  LF.frameApngForLevel(1) === '/assets/fx/lvl01_transparent.apng', LF.frameApngForLevel(1));
check('frameApngForLevel(50) = /assets/fx/lvl50_max_transparent.apng',
  LF.frameApngForLevel(50) === '/assets/fx/lvl50_max_transparent.apng', LF.frameApngForLevel(50));
check('glowPngForLevel(15) = /assets/frames/lvl15_glow.png',
  LF.glowPngForLevel(15) === '/assets/frames/lvl15_glow.png', LF.glowPngForLevel(15));
check('glowPngForLevel(17) = glow (still tier lvl15)',
  LF.glowPngForLevel(17) === '/assets/frames/lvl15_glow.png', LF.glowPngForLevel(17));
check('glowPngForLevel(10) = null (no glow variant)',
  LF.glowPngForLevel(10) === null, LF.glowPngForLevel(10));
check('glowPngForLevel(20) = null (no glow variant)',
  LF.glowPngForLevel(20) === null, LF.glowPngForLevel(20));
check('glowPngForLevel(50) = null (no glow variant)',
  LF.glowPngForLevel(50) === null, LF.glowPngForLevel(50));

// ------------------------------------------------------------ badge
console.log('--- badge');
const badge5 = LF.badgeHtml(5);
check('badgeHtml(5) contains "LV 5"', badge5.includes('LV 5'), badge5);
check('badgeHtml(5) uses .lvl-badge class', badge5.includes('lvl-badge'), badge5);
check('badgeHtml(50) contains "LV 50"', LF.badgeHtml(50).includes('LV 50'));
check('badgeHtml(999) clamps to "LV 50"', LF.badgeHtml(999).includes('LV 50'));
check('badgeHtml() defaults to "LV 1"', LF.badgeHtml().includes('LV 1'));

// ------------------------------------------------------------ wrapAvatar
console.log('--- wrapAvatar');
const AV = '<span class="avatar av2"></span>';
const wrapped = LF.wrapAvatar(AV, 7, 'md');
check('wrapAvatar keeps the passed avatar html', wrapped.includes(AV), wrapped);
check('wrapAvatar contains the tier frame thumb (/assets/frames/lvl05_128.png)',
  wrapped.includes('/assets/frames/lvl05_128.png'), wrapped);
check('wrapAvatar does NOT paint the 1024px master',
  !wrapped.includes('/assets/frames/lvl05.png'), wrapped);
check('wrapAvatar has NO LV badge (ribbon on the frame PNG shows the level)', !wrapped.includes('lvl-badge'), wrapped);
check('wrapAvatar has .lvl-frame-wrap', wrapped.includes('lvl-frame-wrap'), wrapped);
check('wrapAvatar md has .lvl-frame-md', wrapped.includes('lvl-frame-md'), wrapped);
check('wrapAvatar sm has .lvl-frame-sm, 40px frame thumb',
  LF.wrapAvatar(AV, 1, 'sm').includes('lvl-frame-sm') &&
  LF.wrapAvatar(AV, 1, 'sm').includes('/assets/frames/lvl01_128.png'));
check('wrapAvatar lg has .lvl-frame-lg, max-tier frame thumb',
  LF.wrapAvatar(AV, 50, 'lg').includes('lvl-frame-lg') &&
  LF.wrapAvatar(AV, 50, 'lg').includes('/assets/frames/lvl50_max_256.png'));
check('wrapAvatar defaults unknown size to md',
  LF.wrapAvatar(AV, 3, 'xxl').includes('lvl-frame-md'));
check('wrapAvatar defaults missing size to md',
  LF.wrapAvatar(AV, 3).includes('lvl-frame-md'));
check('wrapAvatar carries data-tier + data-level',
  wrapped.includes('data-tier="lvl05"') && wrapped.includes('data-level="7"'), wrapped);
check('wrapAvatar animated opts uses the tier APNG',
  LF.wrapAvatar(AV, 10, 'lg', { animated: true }).includes('/assets/fx/lvl10_transparent.apng'));
check('wrapAvatar glow opts uses lvl15_glow_256.png at level 15',
  LF.wrapAvatar(AV, 15, 'lg', { glow: true }).includes('/assets/frames/lvl15_glow_256.png'));
check('wrapAvatar glow opts falls back to the plain thumb off tier 15',
  LF.wrapAvatar(AV, 20, 'lg', { glow: true }).includes('/assets/frames/lvl20_256.png'));

// ------------------------------------------------------------ v5.26.3 MEMORY: SVG seat frames
// The 1024px PNG decodes to 4 MB per seat; the SVG twin rasterises at
// display size. wrapAvatar defaults are the display-size THUMBS
// (v5.26.9 fix #4) — only an explicit { svg: true } switches, and
// only seat-size ('sm') callers pass it (avatarHtml / paintLevelFrame
// in app.js). The SVG twins still show the v1 art (PNGs are the
// owner-final v2), so md/lg must NOT silently switch to SVG.
console.log('--- SVG seat frames (v5.26.3)');
check('frameSvgForLevel(1) = /assets/frames/lvl01.svg',
  LF.frameSvgForLevel(1) === '/assets/frames/lvl01.svg', LF.frameSvgForLevel(1));
check('frameSvgForLevel(7) = /assets/frames/lvl05.svg',
  LF.frameSvgForLevel(7) === '/assets/frames/lvl05.svg', LF.frameSvgForLevel(7));
check('frameSvgForLevel(50) = /assets/frames/lvl50_max.svg',
  LF.frameSvgForLevel(50) === '/assets/frames/lvl50_max.svg', LF.frameSvgForLevel(50));
check('frameSvgForLevel follows the same tier boundaries as the PNG',
  [1, 4, 5, 9, 10, 14, 15, 19, 20, 24, 25, 29, 30, 34, 35, 44, 45, 49, 50].every((lv) =>
    LF.frameSvgForLevel(lv) === LF.framePngForLevel(lv).replace(/\.png$/, '.svg')));
check('wrapAvatar defaults to the display-size thumb (never the 1024px master, never SVG)',
  LF.wrapAvatar(AV, 7, 'md').includes('/assets/frames/lvl05_128.png') &&
  !LF.wrapAvatar(AV, 7, 'md').includes('/assets/frames/lvl05.png') &&
  !LF.wrapAvatar(AV, 7, 'md').includes('.svg'));
check('wrapAvatar { svg: true } uses the .svg twin, not the thumb',
  LF.wrapAvatar(AV, 7, 'sm', { svg: true }).includes('/assets/frames/lvl05.svg') &&
  !LF.wrapAvatar(AV, 7, 'sm', { svg: true }).includes('/assets/frames/lvl05_128.png'));
check('wrapAvatar { svg: true } marks the img .lvl-frame-svg',
  LF.wrapAvatar(AV, 7, 'sm', { svg: true }).includes('lvl-frame-svg'));
check('wrapAvatar { svg: true, glow: true } uses lvl15_glow.svg at level 15',
  LF.wrapAvatar(AV, 15, 'sm', { svg: true, glow: true }).includes('/assets/frames/lvl15_glow.svg'));
check('glowSvgForLevel(15) = /assets/frames/lvl15_glow.svg',
  LF.glowSvgForLevel(15) === '/assets/frames/lvl15_glow.svg', LF.glowSvgForLevel(15));
check('glowSvgForLevel(20) is null (no glow variant off tier 15)',
  LF.glowSvgForLevel(20) === null, LF.glowSvgForLevel(20));
check('wrapAvatar { svg: true, animated: true } still uses the celebration APNG',
  LF.wrapAvatar(AV, 10, 'lg', { svg: true, animated: true }).includes('/assets/fx/lvl10_transparent.apng'));

// ------------------------------------------------------------ files on disk
console.log('--- referenced files exist on disk');
const tiers = ['lvl01', 'lvl05', 'lvl10', 'lvl15', 'lvl20', 'lvl25', 'lvl30', 'lvl35', 'lvl45', 'lvl50_max'];
for (const tier of tiers) {
  const png = path.join(pub, 'assets', 'frames', tier + '.png');
  check(`frames/${tier}.png exists`, fs.existsSync(png));
  // v5.26.9 fix #4: the display-size thumbs the code actually paints.
  const t128 = path.join(pub, 'assets', 'frames', tier + '_128.png');
  check(`frames/${tier}_128.png exists (md display thumb)`, fs.existsSync(t128));
  const t256 = path.join(pub, 'assets', 'frames', tier + '_256.png');
  check(`frames/${tier}_256.png exists (lg display thumb)`, fs.existsSync(t256));
  const apng = path.join(pub, 'assets', 'fx', tier + '_transparent.apng');
  check(`fx/${tier}_transparent.apng exists`, fs.existsSync(apng));
}
// Every level 1..50 resolves to a PNG + APNG that exist.
for (let lv = 1; lv <= 50; lv++) {
  const pngPath = path.join(pub, LF.framePngForLevel(lv).replace(/^\//, ''));
  const apngPath = path.join(pub, LF.frameApngForLevel(lv).replace(/^\//, ''));
  check(`level ${lv}: ${LF.framePngForLevel(lv)} exists`, fs.existsSync(pngPath));
  check(`level ${lv}: ${LF.frameApngForLevel(lv)} exists`, fs.existsSync(apngPath));
  // v5.26.3 MEMORY: the SVG twin every seat-size caller uses must exist too.
  const svgPath = path.join(pub, LF.frameSvgForLevel(lv).replace(/^\//, ''));
  check(`level ${lv}: ${LF.frameSvgForLevel(lv)} exists`, fs.existsSync(svgPath));
  // v5.26.9 fix #4: the display-size thumbs every md/lg caller paints.
  const thumbMd = path.join(pub, LF.frameThumbForLevel(lv, 'md').replace(/^\//, ''));
  check(`level ${lv}: ${LF.frameThumbForLevel(lv, 'md')} exists`, fs.existsSync(thumbMd));
  const thumbLg = path.join(pub, LF.frameThumbForLevel(lv, 'lg').replace(/^\//, ''));
  check(`level ${lv}: ${LF.frameThumbForLevel(lv, 'lg')} exists`, fs.existsSync(thumbLg));
}
check('frames/lvl15_glow.png exists',
  fs.existsSync(path.join(pub, 'assets', 'frames', 'lvl15_glow.png')));
check('frames/lvl15_glow_256.png exists (v5.26.9: celebration static thumb)',
  fs.existsSync(path.join(pub, 'assets', 'frames', 'lvl15_glow_256.png')));
check('frames/lvl15_glow.svg exists (v5.26.3: glow SVG twin)',
  fs.existsSync(path.join(pub, 'assets', 'frames', 'lvl15_glow.svg')));
check('fx/lvl15_glow_transparent.apng exists',
  fs.existsSync(path.join(pub, 'assets', 'fx', 'lvl15_glow_transparent.apng')));

// ------------------------------------------------------------ CSS hooks
console.log('--- CSS hooks');
const css = fs.readFileSync(path.join(pub, 'level-frames.css'), 'utf8');
for (const sel of ['.lvl-frame-wrap', '.lvl-frame-img', '.lvl-badge',
  '.lvl-frame-sm', '.lvl-frame-md', '.lvl-frame-lg',
  'lvl-frame-shine', 'lvl-frame-float']) {
  check(`level-frames.css contains ${sel}`, css.includes(sel));
}

// ------------------------------------------------------------ v5.20 integration
console.log('--- v5.20 integration');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
check('index.html loads level-frames.css', html.includes('href="level-frames.css"'));
check('index.html loads level-frames.js before app.js',
  html.indexOf('src="level-frames.js"') !== -1 && html.indexOf('src="level-frames.js"') < html.indexOf('src="app.js"'));
check('app.js wraps avatars via LevelFrames.wrapAvatar', appJs.includes('LevelFrames.wrapAvatar('));
check('app.js has level cache + bulk lookup', appJs.includes('levelForPlayerId') && appJs.includes('ensureLevels(') && appJs.includes("apiPost('/api/levels'"));
check('app.js overlays frames on DOM avatars', appJs.includes('paintLevelFrame('));
check('app.js attaches seat levels in onSnapshot', appJs.includes('unknownSeatLevels'));
check('app.js level-up shows the tier APNG (lazy second act, v5.26.9 fix #4)', appJs.includes('frameApngForLevel(lvl)'));
check('app.js level-up defaults to the static thumb (frameStatic + glowThumbForLevel)',
  appJs.includes('frameStatic') && appJs.includes('glowThumbForLevel(lvl)') && appJs.includes('frameThumbForLevel(lvl'));
// v5.20 restyle: the wrap is content-sized — the size classes must NOT
// force a fixed width/height, or the fitted pods/rows would resize.
check('CSS size classes do not force fixed dimensions',
  !/\.lvl-frame-(sm|md|lg)\s*\{[^}]*width/.test(css));
check('CSS keeps the profile-photo wrap centred',
  css.includes('.profile-box > .lvl-frame-wrap'));

// ------------------------------------------------------------ v5.22 frame fix (owner report)
// The frame must sit OUTSIDE the photo: the photo fully visible, the
// frame a clear outer ring. The v5.20 render (120% over the avatar)
// covered the photo's outer ring — the frame PNG's ring starts at
// ~56% of its radius, so at 120% the ornaments sat on the photo.
console.log('--- v5.22 frame fix: frame outside the photo');
const styleCss = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
check('frame img renders at 172% (inset -36%, approved mockup geometry: photo 58.2% of frame)',
  /\.lvl-frame-img\s*\{[^}]*inset:\s*-36%/.test(css) && css.includes('width: 172%'));
check('frame img is radially masked to the ring outside the photo (clear ~0.10R gap, owner 2026-11-25)',
  css.includes('mask-image: radial-gradient(circle, transparent 44%, black 46%)'));
check('shine inset matches the 172% frame (inset -36%)',
  /\.lvl-frame-wrap::after\s*\{[^}]*inset:\s*-36%/.test(css));
check('no -46px cover overlap left in level-frames.css', !css.includes('-46px'));
check('profile/player photo no longer pulls -46px over the cover',
  /\.profile-box \.profile-photo, \.player-box \.profile-photo\s*\{\s*margin-top:\s*0;/.test(styleCss));
check('profile-photo wrap stays centred without the overlap',
  css.includes('.profile-box > .lvl-frame-wrap') && css.includes('margin: 0 auto 10px'));

// ------------------------------------------------------------ v5.22 level refresh (owner report)
// A level-up that lands mid-session must repaint everywhere it shows
// without a reload: the cache is invalidated and re-fetched, the
// results screen repaints the match, and every visible surface
// (game, lobby, profile chip, friends, board, profile) re-renders.
console.log('--- v5.22 level refresh');
check('app.js has refreshMatchLevels', appJs.includes('async function refreshMatchLevels('));
check('refreshMatchLevels invalidates the cached entries',
  /refreshMatchLevels[\s\S]{0,900}levelCache\.delete\(id\)/.test(appJs));
check('refreshMatchLevels re-fetches via ensureLevels',
  /refreshMatchLevels[\s\S]{0,1200}await ensureLevels\(list\)/.test(appJs));
check('paintEndXp refreshes the match seats after the XP lands',
  /paintEndXp[\s\S]{0,3000}refreshMatchLevels\(/.test(appJs));
check('refreshLevelFrames repaints the live game view',
  /function refreshLevelFrames[\s\S]{0,2000}renderGame\(snap\)/.test(appJs));
check('refreshLevelFrames repaints the waiting lobby',
  /function refreshLevelFrames[\s\S]{0,2000}renderLobby\(snap\)/.test(appJs));
check('refreshLevelFrames repaints the profile chip',
  /function refreshLevelFrames[\s\S]{0,2000}paintProfileChip\(\)/.test(appJs));
check('refreshLevelFrames repaints the friends list when visible',
  /function refreshLevelFrames[\s\S]{0,2000}renderFriends\(\)/.test(appJs));
check('__unoHub exposes the refresh path (test seam)',
  appJs.includes('refreshMatchLevels, refreshLevelFrames'));

// ------------------------------------------------------------ v5.26.9 fix #4: display-size twins
// Every <img>/background in the game view that decoded a large
// original for a small display now serves a twin at display size.
// The 1024px frame masters, 256px coin, 880px sprite and 512px logo
// stay on disk untouched; the code below only ever requests the twins.
console.log('--- v5.26.9 fix #4: display-size twins');
check('art/coin_64.webp exists (coin chips display at 26-30px)',
  fs.existsSync(path.join(pub, 'art', 'coin_64.webp')));
check('art/avatars_440.webp exists (sprite cells display at <=56px)',
  fs.existsSync(path.join(pub, 'art', 'avatars_440.webp')));
check('icons/logo_192.png exists (splash displays at 96px)',
  fs.existsSync(path.join(pub, 'icons', 'logo_192.png')));
check('app.js + index.html reference coin_64.webp, never the 256px coin',
  !appJs.includes('art/coin.webp') && !html.includes('art/coin.webp') &&
  appJs.includes('art/coin_64.webp') && html.includes('art/coin_64.webp'));
check('style.css paints the half-size sprite, never the 880px original',
  styleCss.includes("url('art/avatars_440.webp')") && !styleCss.includes("url('art/avatars.webp')"));
check('index.html display logos use logo_192.png (splash 96px + header 44px)',
  (html.match(/src="icons\/logo_192\.png"/g) || []).length === 2 &&
  !html.includes('src="icons/logo.png"'));
check('icons/logo.png still exists (sw.js SHELL precache keeps it)',
  fs.existsSync(path.join(pub, 'icons', 'logo.png')));
const swJs = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
check('sw.js still precaches icons/logo.png (PWA/splash source, untouched)',
  swJs.includes("'/icons/logo.png'"));
check('no display path in app.js calls framePngForLevel (1024px master unpainted)',
  !appJs.includes('framePngForLevel('));
check('no display path paints the 1024px frame master directly',
  !/assets\/frames\/lvl\d+(_max)?\.png/.test(appJs));

// ------------------------------------------------------------ v5.26.3 MEMORY: SVG seats + no per-snapshot rebuild
console.log('--- v5.26.3 seat frames: SVG + tier-change-only pods');
check('avatarHtml passes { svg: true } for seat size (sm)',
  /wrapAvatar\(inner, lvl, size \|\| 'md', \(size \|\| 'md'\) === 'sm' \? \{ svg: true \} : undefined\)/.test(appJs));
// F2 (v5.26.7): boardAvatarHtml passes { svg: true } unconditionally,
// so the bare pattern matches the BOARD path too — scope this check to
// the avatarHtml function body (its seat path keeps PNG for md/lg).
const avatarHtmlSrc = appJs.slice(appJs.indexOf('function avatarHtml'), appJs.indexOf('function paintAvatarEl'));
check('avatarHtml does NOT pass svg for larger sizes (thumb default kept)',
  !/wrapAvatar\(inner, lvl, size \|\| 'md', \{ svg: true \}\)/.test(avatarHtmlSrc));
check('boardAvatarHtml passes { svg: true } for board rows (F2, v5.26.7)',
  /function boardAvatarHtml[\s\S]{0,3000}wrapAvatar\(inner, lvl, size \|\| 'md', \{ svg: true \}\)/.test(appJs));
check('paintLevelFrame keeps the SVG twin on a tier change (PNG branch uses the display thumb, never the 1024px master)',
  /img\.src = \(img\.src && img\.src\.endsWith\('\.svg'\)\)\s*\n?\s*\? LevelFrames\.frameSvgForLevel\(level\)\s*\n?\s*: LevelFrames\.frameThumbForLevel\(level, wrap\.classList\.contains\('lvl-frame-lg'\) \? 'lg' : 'md'\)/.test(appJs));
check('renderGame rebuilds opponent pods only when the signature changes',
  appJs.includes('lastOppSig') && appJs.includes('if (oppSig !== lastOppSig)'));
check('renderGame patches counts/scores in place otherwise (patchOppPods)',
  appJs.includes('function patchOppPods(others, msg)') && appJs.includes('patchOppPods(others, msg)'));
// v5.26.7 SUNSET: the inline oppSig computation was replaced by
// ringSig(msg) (app.js:1705) — same coverage (tier/turn/connection/
// team/UNO) plus afk, equipped, finishOrder and rank. renderGame
// calls it as `const oppSig = ringSig(msg)`.
check('pod signature covers tier, turn, connection, team and UNO state',
  /const oppSig = ringSig\(msg\)/.test(appJs) &&
  /function ringSig\(msg\)[\s\S]{0,1500}s\.level[\s\S]{0,500}s\.isCurrent[\s\S]{0,300}s\.connected[\s\S]{0,300}s\.team[\s\S]{0,500}unoSuspect[\s\S]{0,300}unoWindow/.test(appJs));
check('milestone logic untouched: TIERS + tierForLevel unchanged in level-frames.js',
  LF.TIERS.length === 10 && LF.tierForLevel(1) === 'lvl01' && LF.tierForLevel(50) === 'lvl50_max');

console.log(`\nlevel-frames: ALL ${pass} checks passed.`);
process.exit(0);
