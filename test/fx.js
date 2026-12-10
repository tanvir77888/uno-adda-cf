// UNO Adda — FX test (v5.23, Package FX; FX-OFF v5.26.7).
//
// Plain `node test/fx.js` — NO wrangler, NO server, NO jsdom.
// Loads public/fx.js in a vm sandbox (the module is a plain script that
// attaches to window.FX) and checks:
//   - registry: 41 entries, every file exists, coin/winpodium are the
//     PNG+CSS fallbacks (no APNG twin), everything else is APNG
//   - every APNG decodes (minimal pure-node PNG/APNG decoder below):
//     256x256 RGBA (128x128 / 24 frames for the six v5.26.3 regen
//     files — see REGEN_128 below), frame count from acTL, real
//     transparent pixels
//     (alpha == 0) in the first / middle / last frames
//   - helpers: fxFile / fxClass / fxImg, TRANSITIONS (3, 450/500/900ms),
//     MODE_TILE (all 5 tiles resolve), no .webm anywhere
//   - FX-OFF (owner order 2026-11-27 15:46: "এফেক্ট একদম বন্ধ করে
//     দাও"): FX_ENABLED is false; playFx / fxPlay / showLoading /
//     playTransition / paintFxIcons are no-ops — every event returns
//     false, no .fx-layer ever enters the DOM, no FX asset is ever
//     fetched, the loading spinner is never hidden by FX, and
//     playTransition calls done immediately with no class applied.
//     The registry, files and fx.css stay intact (reversible: flip
//     FX_ENABLED to true and playback returns).
//   - fx.css carries the coin-spin + podium float/bounce keyframes,
//     .fx-layer, and all three transition classes
//
// Exit code: 0 when every check passes, 1 on the FIRST failure.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(__dirname, '..');
const pub = path.join(repo, 'public');
const fxDir = path.join(pub, 'assets', 'fx');

let pass = 0;
function check(label, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS -', label);
  } else {
    console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : '');
    console.log(`fx: ${pass} passed, 1 failed — ${label}`);
    process.exit(1);
  }
}

// ------------------------------------------------------------ minimal PNG/APNG decode
// Parses chunks, inflates each frame's zlib stream (frame 0 = IDAT,
// later frames = fdAT, all full-size in these files), unfilters the
// scanlines, and counts fully-transparent pixels per frame.
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function unfilter(raw, width, height) {
  const stride = width * 4;
  const out = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? cur[x - 4] : 0;
      const b = prev[x];
      const c = x >= 4 ? prev[x - 4] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (v + paeth(a, b, c)) & 255;
      cur[x] = v;
    }
    prev = cur;
  }
  return out;
}
// v5.26.3 APNG regen: the six in-game FX were regenerated at 128x128
// with 24 frames (was 256x256, 36/45 frames) — the manifest's
// Dimensions column is the source of truth; every other APNG is
// still 256x256 with >= 30 frames.
const REGEN_128 = new Set(['fx_power_plus2_transparent.apng', 'fx_power_plus4_transparent.apng', 'fx_unopop_transparent.apng', 'fx_levelup_transparent.apng', 'fx_frameupgrade_transparent.apng', 'fx_xpstar_transparent.apng']);
function decodeApng(buf, file) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  check(file + ': PNG signature', buf.subarray(0, 8).equals(sig));
  let off = 8;
  let width = 0, height = 0, colorType = 0, bitDepth = 0;
  let numFrames = 0;
  // A frame's zlib stream can span MULTIPLE fdAT chunks (large frames
  // are split), so group data by fcTL: each fcTL starts a new frame,
  // and the IDAT/fdAT chunks after it belong to that frame.
  const framesData = [];
  let current = null;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'acTL') {
      numFrames = data.readUInt32BE(0);
    } else if (type === 'fcTL') {
      current = [];
      framesData.push(current);
    } else if (type === 'IDAT') {
      if (current) current.push(data);
    } else if (type === 'fdAT') {
      if (current) current.push(data.subarray(4));
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const wantSize = REGEN_128.has(file) ? 128 : 256;
  check(file + ': IHDR ' + wantSize + 'x' + wantSize + ' RGBA8', width === wantSize && height === wantSize && colorType === 6 && bitDepth === 8,
    { width, height, colorType, bitDepth });
  check(file + ': acTL frame count matches fcTL frames', numFrames === framesData.length,
    { numFrames, fcTL: framesData.length });
  const streams = framesData.map((parts) => Buffer.concat(parts));
  const frames = streams.map((s) => {
    const raw = zlib.inflateSync(s);
    const px = unfilter(raw, width, height);
    let transparent = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i] === 0) transparent++;
    return transparent;
  });
  return { width, height, numFrames, frames };
}

// ------------------------------------------------------------ load the module (no DOM)
const src = fs.readFileSync(path.join(pub, 'fx.js'), 'utf8');
const sandbox = { window: {}, console, setTimeout, clearTimeout };
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'fx.js' });
const FX = sandbox.window.FX;
check('module attaches window.FX', !!FX && typeof FX === 'object');
for (const fn of ['fxFile', 'fxClass', 'fxImg', 'playFx', 'fxPlay', 'showLoading',
  'hideLoading', 'playTransition', 'paintFxIcons', 'init', 'liveFxCount', 'clearFx']) {
  check('FX.' + fn + ' exists', typeof FX[fn] === 'function');
}
check('FX.MAX_LIVE_FX is 2', FX.MAX_LIVE_FX === 2, FX.MAX_LIVE_FX);
check('FX_ENABLED is false (FX-OFF, owner 2026-11-27)', FX.FX_ENABLED === false, FX.FX_ENABLED);
check('fx.js source carries the FX-OFF kill-switch guard in playFx',
  src.includes('if (!FX_ENABLED) return false;'));
check('FX_BASE is assets/fx/', FX.FX_BASE === 'assets/fx/');
check('no .webm file referenced in fx.js source',
  !src.includes('.webm"') && !src.includes(".webm'") && !src.includes('.webm`'));
check('no .webm in registry', !Object.values(FX.REGISTRY).some((e) => e.file.includes('.webm')));

// ------------------------------------------------------------ registry + files on disk
const keys = Object.keys(FX.REGISTRY);
check('registry is non-empty — 41 entries', keys.length === 41, keys.length);
for (const key of keys) {
  const e = FX.REGISTRY[key];
  const p = path.join(fxDir, e.file);
  check('file exists: ' + key + ' -> ' + e.file, fs.existsSync(p));
  check('fxImg(' + key + ') contains path + alt',
    FX.fxImg(key).includes('assets/fx/' + e.file) && FX.fxImg(key).includes('alt="'));
}
check('fxImg default size is 128', FX.fxImg('levelup').includes('width="128"'));
check('fxImg custom size is honoured', FX.fxImg('levelup', 200).includes('width="200"'));
check("fxImg('nope') is ''", FX.fxImg('nope') === '');
check("fxClass('nope') is ''", FX.fxClass('nope') === '');
check("fxFile('nope') is ''", FX.fxFile('nope') === '');

// PNG+CSS fallbacks: coin + winpodium are PNGs with NO APNG twin.
for (const key of ['coin', 'winpodium']) {
  const e = FX.REGISTRY[key];
  check(key + ' is a .png file — ' + e.file, e.file.endsWith('.png'));
  check(key + ' kind is png (CSS-animated)', e.kind === 'png');
  check(key + ' has no APNG twin on disk',
    !fs.existsSync(path.join(fxDir, e.file.replace('.png', '_transparent.apng'))));
  check(key + ' fxClass marks it fx-png', FX.fxClass(key).includes('fx-png'));
}
check('coin fxClass is fx-coin', FX.fxClass('coin').includes('fx-coin'));
check('winpodium fxClass is fx-winpodium', FX.fxClass('winpodium').includes('fx-winpodium'));
for (const key of keys) {
  if (key === 'coin' || key === 'winpodium') continue;
  check(key + ' is an APNG', FX.REGISTRY[key].file.endsWith('.apng') && FX.REGISTRY[key].kind === 'apng');
}

// ------------------------------------------------------------ every APNG decodes with real alpha
for (const key of keys) {
  const e = FX.REGISTRY[key];
  if (e.kind !== 'apng') continue;
  const buf = fs.readFileSync(path.join(fxDir, e.file));
  const dec = decodeApng(buf, e.file);
  const wantFrames = REGEN_128.has(e.file) ? 24 : 30;
  check(e.file + ': frames decoded', dec.numFrames >= wantFrames, dec.numFrames);
  const first = dec.frames[0];
  const mid = dec.frames[Math.floor(dec.frames.length / 2)];
  const last = dec.frames[dec.frames.length - 1];
  check(e.file + ': real alpha in first/mid/last frames', first > 0 && mid > 0 && last > 0,
    { first, mid, last });
}
// PNG fallbacks: real alpha too (static PNG, alpha channel present).
for (const file of ['fx_coin.png', 'fx_winpodium.png']) {
  const buf = fs.readFileSync(path.join(fxDir, file));
  check(file + ': PNG signature', buf.subarray(0, 8).equals(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
  check(file + ': IHDR RGBA8', buf[24] === 8 && buf[25] === 6);
}

// ------------------------------------------------------------ transitions + mode tiles
check('exactly three transitions — home-setup, setup-lobby, table-results',
  Object.keys(FX.TRANSITIONS).length === 3);
check('transition "home-setup" exists with 450ms', FX.TRANSITIONS['home-setup'] && FX.TRANSITIONS['home-setup'].ms === 450);
check('transition "setup-lobby" exists with 500ms', FX.TRANSITIONS['setup-lobby'] && FX.TRANSITIONS['setup-lobby'].ms === 500);
check('transition "table-results" exists with 900ms', FX.TRANSITIONS['table-results'] && FX.TRANSITIONS['table-results'].ms === 900);
for (const [tile, key] of Object.entries(FX.MODE_TILE)) {
  check('MODE_TILE.' + tile + ' -> ' + key + ' exists in registry', !!FX.REGISTRY[key]);
}

// ------------------------------------------------------------ fx.css
const css = fs.readFileSync(path.join(pub, 'fx.css'), 'utf8');
check('fx.css has coin-spin keyframes', css.includes('@keyframes fx-coin-spin'));
check('fx.css has podium float keyframes', css.includes('@keyframes fx-podium-float'));
check('fx.css has podium bounce keyframes', css.includes('@keyframes fx-podium-bounce'));
check('fx.css has .fx-layer', css.includes('.fx-layer'));
check('fx.css covers all three transitions',
  css.includes('fx-tr-home-setup') && css.includes('fx-tr-setup-lobby') && css.includes('fx-tr-table-results'));
check('fx.css anchors FX layers to results containers', css.includes('#end-modal .fx-layer'));

// ------------------------------------------------------------ FX-OFF: no rendered FX (v5.26.7)
//
// The v5.26.3 rendered-size checks (playFx -> +2 110px, UNO 120px,
// default 160px, --fx-size pinning) are RETIRED: with FX_ENABLED
// false, playFx creates no layer at all, so there is no rendered
// box to measure. What remains pinned here:
//   - every event returns false and appends NOTHING (no .fx-layer,
//     no <img> with an assets/fx src — nothing is fetched);
//   - fxImg() is still a pure string builder (no prod caller inserts
//     it into the DOM any more), so the coin-chip / tile-icon markup
//     checks survive unchanged;
//   - the fx.css sizing rules themselves are unchanged (a layer with
//     no --fx-size still renders 160px by the var default) so a
//     future re-enable restores the v5.26.3 fix exactly.
{
  const page = '<!doctype html><html><head><style>' + css + '</style></head><body>' +
    '<div id="view-game"></div><div id="uno-pop"></div><div id="end-modal"></div>' +
    '<div id="end-podium"></div><div id="end-xp"></div><div id="profile-modal"></div>' +
    '<div id="pot-pop"></div><div id="spin-modal"></div><div id="btn-gift"></div>' +
    '<div id="invite-pop"></div><div id="view-division"></div><div id="clan-modal"></div>' +
    '</body></html>';
  const dom = new JSDOM(page, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
  dom.window.eval(src);
  const RFX = dom.window.FX;
  check('rendered-size harness: FX loads in jsdom', !!RFX && typeof RFX.playFx === 'function');
  check('FX_ENABLED is false in the jsdom module too', RFX.FX_ENABLED === false);
  for (const event of Object.keys(RFX.EVENTS)) {
    check("FX-OFF: playFx('" + event + "') returns false and appends no layer",
      RFX.playFx(event) === false && !dom.window.document.querySelector('.fx-layer'));
  }
  check('FX-OFF: no <img> with an assets/fx src exists anywhere in the DOM',
    dom.window.document.querySelectorAll('img[src*="assets/fx"]').length === 0);
  check('FX-OFF: liveFxCount stays 0 after every event', RFX.liveFxCount() === 0);
  // CSS var fallback: a layer with NO --fx-size at all still renders
  // 160px — the var default, not the 256px intrinsic size.
  const bare = dom.window.document.createElement('div');
  bare.className = 'fx-layer';
  bare.innerHTML = '<img class="fx-img" src="assets/fx/fx_coin.png" alt="Coin" width="256" height="256">';
  dom.window.document.body.appendChild(bare);
  const bareCs = dom.window.getComputedStyle(bare.querySelector('.fx-img'));
  check('CSS var default: layer without --fx-size renders 160px, not 256px',
    bareCs.width === '160px' && bareCs.height === '160px', bareCs.width + ' x ' + bareCs.height);
  // Source-level pins for the rule itself (unchanged by FX-OFF).
  const imgRule = css.match(/\.fx-layer\s+\.fx-img\s*\{[^}]*\}/);
  check('fx.css .fx-layer .fx-img rule exists', !!imgRule);
  check('fx.css sizes .fx-img from var(--fx-size, 160px)',
    !!imgRule && imgRule[0].includes('width: var(--fx-size, 160px)') &&
    imgRule[0].includes('height: var(--fx-size, 160px)'), imgRule && imgRule[0]);
  check('fx.css .fx-layer .fx-img has no width:auto / height:auto',
    !!imgRule && !/width:\s*auto/.test(imgRule[0]) && !/height:\s*auto/.test(imgRule[0]));
  check('fx.css .fx-layer .fx-img keeps the art proportional (object-fit:contain)',
    !!imgRule && imgRule[0].includes('object-fit: contain'));
  check('fx.css caps are 52vw/34vh, old 78vw/60vh gone from the rule',
    !!imgRule && imgRule[0].includes('max-width: 52vw') && imgRule[0].includes('max-height: 34vh') &&
    !imgRule[0].includes('78vw') && !imgRule[0].includes('60vh'));
  // Non-layer consumers must be unaffected by the layer rule.
  const chip = dom.window.document.createElement('span');
  chip.className = 'fx-coin-chip';
  chip.innerHTML = RFX.fxImg('coin', 20);
  dom.window.document.body.appendChild(chip);
  check('coin chip still renders 20px (chip rule, not the layer rule)',
    dom.window.getComputedStyle(chip.querySelector('.fx-img')).width === '20px');
  const tile = dom.window.document.createElement('div');
  tile.className = 'tile-emoji';
  tile.innerHTML = RFX.fxImg('modeLightning', 44);
  dom.window.document.body.appendChild(tile);
  check('tile icon keeps width="44" and sits outside any .fx-layer',
    tile.querySelector('.fx-img').getAttribute('width') === '44' &&
    !tile.querySelector('.fx-img').closest('.fx-layer'));
}

// ------------------------------------------------------------ triggers on stub documents
function stubEl() {
  const el = {
    className: '', innerHTML: '', parentNode: null, children: [],
    setAttribute() {}, getAttribute() { return null; },
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) { el.children = el.children.filter((x) => x !== c); c.parentNode = null; return c; },
    replaceChild(n, o) { el.children = el.children.map((x) => (x === o ? n : x)); return o; },
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    closest() { return null; },
  };
  return el;
}
function stubDoc(bodyEl) {
  return {
    body: bodyEl,
    createElement() { return stubEl(); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

// No DOM at all.
check('playFx without DOM returns false', FX.playFx('coin') === false);
check('playFx unknown event returns false', FX.playFx('nope') === false);
check('playTransition unknown name returns false + calls done', (() => {
  let done = false;
  const r = FX.playTransition('nope', () => { done = true; });
  return r === false && done;
})());
check('playTransition known name without DOM returns false + calls done', (() => {
  let done = false;
  const r = FX.playTransition('home-setup', () => { done = true; });
  return r === false && done;
})());
check('paintFxIcons without DOM returns false', FX.paintFxIcons() === false);

// Stub document with NO container anywhere (body null, no anchors).
const noContainerDoc = stubDoc(null);
const sandbox2 = { window: {}, console, setTimeout, clearTimeout, document: noContainerDoc };
vm.createContext(sandbox2);
vm.runInContext(src, sandbox2, { filename: 'fx.js' });
const FX2 = sandbox2.window.FX;
check('playFx without container returns false', FX2.playFx('coin') === false);

// Stub document with a body: FX-OFF — every event is a no-op.
const body = stubEl();
const sandbox3 = { window: {}, console, setTimeout, clearTimeout, document: stubDoc(body) };
vm.createContext(sandbox3);
vm.runInContext(src, sandbox3, { filename: 'fx.js' });
const FX3 = sandbox3.window.FX;
// FX-OFF (v5.26.7): no event plays, nothing is appended, the live
// count stays 0 — the v5.26.3 dedupe/cap machinery is unreachable
// while the flag is false, and returns exactly as before on
// re-enable (the code below the guard is untouched).
for (const event of Object.keys(FX3.EVENTS)) {
  const ok = FX3.playFx(event);
  check("FX-OFF: playFx('" + event + "') returns false on stub document", ok === false);
  check("FX-OFF: playFx('" + event + "') appends no layer", body.children.length === 0);
}
check('FX-OFF: liveFxCount stays 0 after every event', FX3.liveFxCount() === 0);
check('FX-OFF: no .apng src anywhere in the stub body',
  !body.children.map((c) => c.innerHTML).join('|').includes('.apng'));
check('FX-OFF: fxPlay alias is a no-op too', FX3.fxPlay('unopop') === false && body.children.length === 0);
FX3.clearFx();
check('clearFx() still runs clean with nothing live', FX3.liveFxCount() === 0 && body.children.length === 0);

// ------------------------------------------------------------ FX-OFF: dedupe + cap retired
console.log('--- FX-OFF: no stacking, no cap needed (v5.26.7)');
check('replaying powerPlus2 three times appends nothing (0 live layers)', (() => {
  FX3.playFx('powerPlus2');
  FX3.playFx('powerPlus2');
  FX3.playFx('powerPlus2');
  return FX3.liveFxCount() === 0 && body.children.length === 0;
})());
check('powerPlus4 + unopop + coin together append nothing', (() => {
  FX3.playFx('powerPlus4');
  FX3.playFx('unopop');
  FX3.playFx('coin');
  return FX3.liveFxCount() === 0 && body.children.length === 0;
})());

// ------------------------------------------------------------ FX-OFF: boot paints nothing
console.log('--- boot paint (FX-OFF v5.26.7)');
{
  const paintSrc = src.slice(src.indexOf('function paintFxIcons'), src.indexOf('function init'));
  check('paintFxIcons is guarded by the FX-OFF flag',
    paintSrc.includes('if (!FX_ENABLED) return false;'));
  check('paintFxIcons never touches mode tiles (no MODE_TILE / tile-emoji)',
    !paintSrc.includes('MODE_TILE') && !paintSrc.includes('tile-emoji'));
  check('paintFxIcons never swaps a logo to the APNG (no fxFile(logo) / splash-logo)',
    !paintSrc.includes("fxFile('logo')") && !paintSrc.includes('splash-logo') && !paintSrc.includes('brand-logo'));
  check('paintFxIcons keeps the coin-swap code below the guard (re-enable restores it)',
    paintSrc.includes('img.coin-ic[src="art/coin_64.webp"]') && paintSrc.includes("fxImg('coin'")); // v5.26.9 fix #4: the swap selector follows the display-size twin
}
check('paintFxIcons returns false on a stub document and swaps nothing', (() => {
  const n = body.children.length;
  const r = FX3.paintFxIcons();
  return r === false && body.children.length === n;
})());
check('init() returns false while FX is OFF', FX3.init() === false);
// showLoading is a no-op: no layer, and the .mm-spinner is NOT
// hidden any more — the ring spinner stays the loading indicator.
check('showLoading returns false and appends no layer', (() => {
  const n = body.children.length;
  const r = FX3.showLoading();
  return r === false && body.children.length === n;
})());
check('showLoading(container) returns false and leaves the .mm-spinner visible', (() => {
  const spin = stubEl();
  const mm = stubEl();
  mm.querySelector = (sel) => (sel === '.mm-spinner' ? spin : null);
  const r = FX3.showLoading(mm);
  return r === false && !spin.classList.contains('hidden') && body.children.length === 0;
})());
check('hideLoading still returns true (safe no-op) and changes nothing', (() => {
  const n = body.children.length;
  const r = FX3.hideLoading();
  return r === true && body.children.length === n;
})());

// playTransition with a stub document: FX-OFF — returns false, calls
// done SYNCHRONOUSLY (no mid-flight wait), applies no class, and no
// class ever appears afterwards.
{
  let done = 0;
  const r = FX3.playTransition('home-setup', () => { done++; });
  check("FX-OFF: playTransition('home-setup') returns false with DOM", r === false);
  check('FX-OFF: playTransition calls done synchronously', done === 1);
  check('FX-OFF: playTransition applies no transition class',
    !body.classList.contains('fx-tr-home-setup') && !body.classList.contains('fx-tr-active'));
  await new Promise((resolve) => setTimeout(() => {
    check('FX-OFF: done is called exactly once, no class appears late',
      done === 1 && !body.classList.contains('fx-tr-home-setup'));
    resolve();
  }, 600));
}

console.log(`fx: all ${pass} checks passed.`);
