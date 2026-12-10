'use strict';
/*
 * Friend-room game-fit tests (2026-11-23) for UNO Adda.
 *
 * The owner reports: bot games render fine on his phone, but FRIENDS
 * ROOM matches break — the table/piles vanish or spill, opponent pods
 * cluster, the hand is pushed out — specifically with 5–6 humans in
 * the room and the voice-chat panel open. Root cause (two halves):
 *
 *   1. The fit pass was self-referential and blind below the hand.
 *      fitGameScene / applyFx sized the hand fan from "the space the
 *      hand already occupies" (hand top → view bottom), never seeing
 *      the voice panel that sits BELOW #my-area in friend rooms, and
 *      never yielding space back to the table scene. The scene is the
 *      only flexible row in the 100dvh column, so when the fixed
 *      stack (5 pods + banners + actions + hand + a voice panel that
 *      grows a row per member) exceeds the viewport, the scene is
 *      crushed to ~0 and --pile-h floors at 46px inside a zero-height
 *      scene — piles spill over the banners, and any further excess
 *      clips the panel controls and the hand off the bottom.
 *   2. Nothing bounded the voice panel: .voice-members wraps ~1–2
 *      chips per row, so 6 friends in voice could stake out 200px+.
 *
 * The fix (game view only):
 *   - handAvailPx(): the fan's limit is the first VISIBLE block
 *     below the hand (the chat panel), not the view's bottom edge;
 *     a starved scene (< SCENE_FIT_MIN) takes its deficit out of
 *     the fan as well.
 *   - Notify-hub (2026-11-23): the voice panel was REMOVED from the
 *     game view entirely — voice is the top-bar mic button now — so
 *     the panel can never eat the table's space again, and the
 *     .voice-on compact state is retired with it. The room-lobby
 *     voice panel is untouched.
 *
 * Parts:
 *   A — static anchors for the fix's shape (CSS + app.js + HTML).
 *   B — the shipped fit functions, lifted verbatim (the game-fit
 *       idiom), driven with stubbed phone geometry: friend room at
 *       360×640 and 390×844, plus the bot-game control (no below-hand
 *       block → the stamped --hw is byte-identical to the legacy
 *       formula).
 *   C — a vertical-budget model of the exact scenario (6 humans,
 *       metrics read from the shipped CSS): with no voice panel in
 *       the column the scene must keep SCENE_FIT_MIN at both sizes.
 *   D — live drive (needs BASE_URL): a real 6-player friend room —
 *       one jsdom phone + five raw clients — with voice joins; the
 *       phone's DOM must show 5 ring seats with name + count badge, NO voice
 *       panel anywhere in the game view, and the mic button visible.
 *       Control: a bot game on the same phone hides the mic button.
 *
 * Run: BASE_URL=http://127.0.0.1:8787 node test/friendroom-fit.js
 * (Parts A–C also run without a server.)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

// ------------------------------------------------------------ A: anchors
console.log('--- friendroom-fit: static anchors');
check('css: no .voice-on rules remain (the compact-panel state is retired)',
  !/\.voice-on/.test(css));
{
  const domA = new JSDOM(html);
  const docA = domA.window.document;
  check('html: the game view contains NO voice panel',
    !docA.querySelector('#view-game .voice-panel'));
  check('html: the room lobby keeps its voice panel',
    !!docA.querySelector('#view-lobby .voice-panel'));
  const mic = docA.getElementById('btn-mic');
  check('html: the mic button sits in the game top bar (top-left, before the mode label)',
    !!mic && !!mic.closest('#game-topbar') &&
    (mic.compareDocumentPosition(docA.getElementById('game-mode-label')) & 4) !== 0);
  domA.window.close();
}
const renderVoiceSrc = (appJs.match(/function renderVoice\(msg\) \{[\s\S]*?\n\}/) || [''])[0];
check('app: renderVoice no longer toggles any .voice-on state',
  !renderVoiceSrc.includes('voice-on'));
check('app: renderVoice refreshes the mic button',
  renderVoiceSrc.includes('renderMicBtn()'));
check('app: a shared below-hand-aware measure exists (handAvailPx)',
  appJs.includes('function handAvailPx('));
// NB: fitGameScene takes a seat-count arg since the Sunset ring
// (fitGameScene(seatCountArg)) — the regex must accept params, not
// empty parens. The [\s\S]*?\n\} capture is exact: the first
// column-0 `}` inside the function is its own close (verified:
// 4245 chars, contains handAvailPx( + SCENE_FIT_MIN).
const fitSceneSrc = (appJs.match(/function fitGameScene\([^)]*\) \{[\s\S]*?\n\}/) || [''])[0];
check('app: fitGameScene measures the hand through handAvailPx',
  fitSceneSrc.includes('handAvailPx('));
check('app: fitGameScene lets a starved scene take its deficit from the fan',
  fitSceneSrc.includes('SCENE_FIT_MIN'));
const applyFxSrc = (appJs.match(/function applyFxInner\(msg\) \{[\s\S]*?\n\}/) || [''])[0];
// v5.26.10 fixup: the literal 'fitGameScene()' call NEVER existed —
// fitGameScene takes a seat-count arg, and applyFxInner has invoked it
// through the fitGameSceneForSnapshot dedupe wrapper since the
// friend-room fix (verified: base 1cd6f3d's applyFxInner is identical
// here — same wrapper call, same legacy-measure absence). The pinned
// behaviour is the call chain applyFxInner -> fitGameSceneForSnapshot
// -> fitGameScene -> handAvailPx (below-hand-aware), never a direct
// hand-to-view-bottom measure inside applyFxInner.
const snapFitSrc = (appJs.match(/function fitGameSceneForSnapshot\([^)]*\) \{[\s\S]*?\n\}/) || [''])[0];
check('app: applyFx no longer re-measures the hand to the view bottom',
  !applyFxSrc.includes('vRect.bottom - hRect.top') && applyFxSrc.includes('fitGameSceneForSnapshot()') &&
  snapFitSrc.includes('fitGameScene('));

// ------------------------------------------------------------ B: lifted fit math
console.log('--- friendroom-fit: lifted fit functions, stubbed phone geometry');
const lift = (name) => {
  const m = appJs.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
  return m ? m[0] : null;
};
const minMatch = appJs.match(/const SCENE_FIT_MIN = (\d+);/);
// v5.26.10 fixup: fitGameScene calls fitGeometryKey (its rect-cache
// key) and reads/writes the module-level `fitCache` — both must ride
// into the eval scope with the lifted functions, or the first
// fitGameScene() call throws ReferenceError (the v5.26.10 suite crash
// at line 166). fitGeometryKey only needs $ + window (both passed in);
// fitCache is seeded null, exactly like the module level.
const FIT_NAMES = ['fitHandCardWidth', 'fitPileHeight', 'handAvailPx', 'fitGeometryKey', 'fitGameScene'];
const srcs = FIT_NAMES.map(lift);
check('fit: fitHandCardWidth / fitPileHeight / handAvailPx / fitGeometryKey / fitGameScene all lift',
  srcs.every(Boolean) && !!minMatch, { missing: srcs.map((s, i) => s ? null : FIT_NAMES[i]).filter(Boolean) });

if (srcs.every(Boolean) && minMatch) {
  const SCENE_FIT_MIN = Number(minMatch[1]);
  check('fit: SCENE_FIT_MIN is the pile-visibility floor (104)', SCENE_FIT_MIN === 104, SCENE_FIT_MIN);
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true });
  const doc = dom.window.document;
  const winStub = { innerHeight: 800, visualViewport: undefined };
  // game-fit edit #7 pattern: the lifted fitGameScene uses bare
  // `document.querySelectorAll('#opponents .opp')` (ring-seat count
  // for the D4 clamp), so the jsdom document is passed in as
  // `document` — without it the lift throws ReferenceError.
  const api = new Function('window', '$', 'document',
    'const SCENE_FIT_MIN = ' + SCENE_FIT_MIN + ';\nlet fitCache = null;\n' + srcs.join('\n') +
    '\nreturn { fitHandCardWidth, fitPileHeight, handAvailPx, fitGameScene };')(
    winStub, (id) => doc.getElementById(id), doc);
  const { fitHandCardWidth, fitGameScene } = api;

  const view = doc.getElementById('view-game');
  const handEl = doc.getElementById('my-hand');
  const scene = doc.getElementById('table-scene');
  // The below-hand block in the shipped game view is the chat panel
  // (the voice panel is gone — see Part A).
  const panel = doc.getElementById('chat-panel-game');
  view.classList.remove('hidden');
  handEl.innerHTML = Array.from({ length: 7 }, () => '<div class="card"></div>').join('');
  const rect = (el, top, height, width) => {
    el.getBoundingClientRect = () => ({ top, left: 0, width, height, bottom: top + height, right: width });
  };
  const legacyHw = (count, w, avail) => fitHandCardWidth(count, w, avail); // same fan fn, legacy avail

  // B1 — friend room, 360×640: a below-hand block (the chat panel)
  // is open below the hand (top edge at 415). The legacy measure
  // (hand top → view bottom) stamps a fan whose bottom lands BELOW
  // the panel top — in the real column that excess crushes the
  // table scene. The shipped measure must keep the fan above it.
  {
    Object.defineProperty(handEl, 'clientWidth', { value: 340, configurable: true });
    Object.defineProperty(scene, 'clientHeight', { value: 200, configurable: true });
    rect(view, 0, 640, 360); rect(handEl, 324, 97, 340); rect(panel, 415, 200, 340);
    panel.classList.remove('hidden');
    const legacy = legacyHw(7, 340, 640 - 324);
    check('B1: the legacy measure oversizes the fan into the below-hand block (bug)',
      324 + 16 + legacy * 1.45 > 415, { legacy });
    fitGameScene();
    const hw = parseFloat(handEl.style.getPropertyValue('--hw'));
    check('B1: shipped fit keeps the hand fully above the below-hand block at 360×640',
      !!hw && 324 + 16 + hw * 1.45 <= 415, { hw });
  }
  // B2 — friend room, 390×844, scene starved to 60px: the fan must
  // yield the deficit (stamps the 26px floor).
  {
    Object.defineProperty(handEl, 'clientWidth', { value: 370, configurable: true });
    Object.defineProperty(scene, 'clientHeight', { value: 60, configurable: true });
    rect(view, 0, 844, 390); rect(handEl, 482, 97, 370); rect(panel, 579, 250, 370);
    fitGameScene();
    const hw = parseFloat(handEl.style.getPropertyValue('--hw'));
    check('B2: a starved scene shrinks the fan to its floor at 390×844',
      hw === 26, { hw });
    const pileH = parseFloat(view.style.getPropertyValue('--pile-h'));
    check('B2: --pile-h is stamped from the measured scene', pileH === api.fitPileHeight(60), { pileH });
  }
  // B3 — 360×640, scene crushed to 30px: fan yields vs the B1 case.
  {
    Object.defineProperty(scene, 'clientHeight', { value: 30, configurable: true });
    rect(view, 0, 640, 360); rect(handEl, 324, 97, 340); rect(panel, 415, 200, 340);
    fitGameScene();
    const hw = parseFloat(handEl.style.getPropertyValue('--hw'));
    check('B3: the deeper the scene starvation, the smaller the fan', hw === 26, { hw });
  }
  // B4 — bot-game control: panel hidden → the shipped measure is
  // the legacy measure, byte for byte (same stamped --hw).
  {
    panel.classList.add('hidden');
    Object.defineProperty(scene, 'clientHeight', { value: 200, configurable: true });
    rect(view, 0, 640, 360); rect(handEl, 324, 97, 340);
    fitGameScene();
    const hw = parseFloat(handEl.style.getPropertyValue('--hw'));
    check('B4: bot game (panel hidden) stamps the legacy --hw unchanged',
      hw === legacyHw(7, 340, 640 - 324), { hw, legacy: legacyHw(7, 340, 640 - 324) });
  }
  dom.window.close();
}

// ------------------------------------------------------------ C: budget model
console.log('--- friendroom-fit: vertical budget, 6 humans, no voice panel');
// Box metrics from public/style.css (16px root, ≈1.2 line-height,
// ≈0.52em mean glyph advance at the chip sizes). Since notify-hub
// there is NO voice panel in the game column at all (panelH = 0) —
// the space that used to crush the scene is simply never spent.
function budget(W, H, pendingLines) {
  const contentW = W - 20;
  const rows = (widths, avail, gap) => {
    let r = 1, cur = 0;
    for (const w of widths) { const need = cur === 0 ? w : cur + gap + w; if (need > avail) { r++; cur = w; } else cur = need; }
    return r;
  };
  const oppNames = ['Mehedi Hasan Mahi', 'Sk Alfaz', 'ARIF', 'Ruhan', 'Asif'];
  const chipW = (n) => Math.min(0.46 * contentW, 54 + Math.max(n.length * 6.7, 63));
  const chipH = 40;
  const dockH = rows(oppNames.map(chipW), contentW, 6) * chipH + 6 + 8;
  const panelH = 0; // no voice panel in the game view (notify-hub)
  const fixed = 16 + 40 + 9 + dockH + 37 + (pendingLines === 2 ? 40 : 21) + 50 + 46 + panelH;
  return { fixed, dockH, panelH };
}
for (const [W, H] of [[360, 640], [390, 844]]) {
  for (const pendingLines of [1, 2]) {
    const b = budget(W, H, pendingLines);
    // the fan can yield down to its floor (hw 26 → 16 + 26×1.45 ≈ 54)
    const scene = H - b.fixed - 54;
    check(`C: scene keeps its ${104}px floor at ${W}×${H} (pending ${pendingLines} line${pendingLines > 1 ? 's' : ''})`,
      scene >= 104, { fixed: b.fixed, scene });
  }
}

// ------------------------------------------------------------ D: live drive
async function req(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let parsed = null;
  try { parsed = await res.json(); } catch { /* ignore */ }
  return { status: res.status, body: parsed };
}
class Client {
  constructor() { this.states = []; this.errors = []; this.latest = null; this.ws = null; }
  open(p = '/ws') {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(WS_BASE + p);
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === 'state') { this.states.push(msg); this.latest = msg; }
        if (msg.type === 'error') this.errors.push(msg.message);
      });
      this.ws.on('open', res);
      this.ws.on('error', rej);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  async waitFor(pred, timeoutMs, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.latest && pred(this.latest)) return this.latest;
      await sleep(50);
    }
    throw new Error('timeout waiting for: ' + label + ' (errors: ' + this.errors.join('; ') + ')');
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}
function makePage(token) {
  const store = new Map();
  if (token) store.set('uno-adda-session', token);
  const dom = new JSDOM(html, {
    url: BASE + '/',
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
      window.WebSocket = WebSocket;
      window.fetch = (u, init) => fetch(new URL(u, BASE + '/').toString(), init);
      window.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
      window.AudioContext = class {
        constructor() { this.currentTime = 0; this.destination = {}; this.state = 'running'; }
        resume() { return Promise.resolve(); }
        createOscillator() { return { connect() {}, start() {}, stop() {}, type: '', frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
        createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
        createBuffer() { return { getChannelData: () => new Float32Array(8) }; }
        createBufferSource() { return { connect() {}, start() {}, stop() {}, buffer: null }; }
        createBiquadFilter() { return { connect() {}, type: '', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, Q: { value: 0 } }; }
      };
      window.webkitAudioContext = window.AudioContext;
    },
  });
  dom.window.eval(appJs);
  return dom;
}
const $d = (dom, id) => dom.window.document.getElementById(id);
async function waitDom(dom, fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); }
  throw new Error('timeout waiting (dom): ' + label);
}

async function partD() {
  console.log('--- friendroom-fit: live 6-player friend room with voice open');
  const stamp = Date.now().toString().slice(-8);
  const signup = async (tag, suffix) => {
    const phone = '017' + String(Number(stamp) + suffix).padStart(8, '0');
    const r = await req('POST', '/api/auth/signup', { phone, password: 'secret1', name: tag });
    if (r.status !== 200) throw new Error('signup failed for ' + tag + ': ' + JSON.stringify(r.body));
    return r.body.token;
  };
  const guestToken = await signup('Tanvir', 601);
  await signup('Host', 602);
  const names = ['Mehedi Hasan Mahi', 'Sk Alfaz', 'ARIF', 'Ruhan'];
  for (let i = 0; i < names.length; i++) await signup(names[i], 603 + i);

  const host = new Client(); await host.open();
  host.send({ type: 'create_room', name: 'Host', avatar: 0, mode: 'classic', maxSeats: 6, rules: {} });
  const created = await host.waitFor(s => s.room && s.room.status === 'waiting' && s.room.code, 6000, 'room created');
  const code = created.room.code;
  const joiners = [];
  for (let i = 0; i < names.length; i++) {
    const c = new Client(); await c.open('/ws/' + code);
    c.send({ type: 'join_room', code, name: names[i], avatar: i % 4 });
    await c.waitFor(s => s.room && s.room.code === code, 6000, 'raw joiner ' + names[i]);
    joiners.push(c);
  }

  const guest = makePage(guestToken);
  try {
    await waitDom(guest, () => !$d(guest, 'view-home').classList.contains('hidden'), 9000, 'guest home');
    $d(guest, 'in-code').value = code;
    $d(guest, 'btn-join').click();
    await waitDom(guest, () => ($d(guest, 'lobby-code').textContent || '').trim() === code, 9000, 'guest in lobby');
    $d(guest, 'btn-ready').click();
    for (const c of joiners) c.send({ type: 'set_ready', ready: true });
    await host.waitFor(s => s.seats.every(x => x.isYou || x.ready), 8000, 'all ready');
    host.send({ type: 'start_game' });
    await waitDom(guest, () => !$d(guest, 'view-game').classList.contains('hidden') &&
      guest.window.document.querySelectorAll('#my-hand .card').length >= 7, 15000, 'guest dealt in');
    await waitDom(guest, () => !guest.window.document.getElementById('view-game').classList.contains('intro-on'),
      15000, 'intro done');

    // Everyone else piles into voice — this used to grow a panel
    // inside the game column; now it must change nothing but the
    // mic button's availability.
    host.send({ type: 'voice_join' });
    for (const c of joiners) c.send({ type: 'voice_join' });
    const doc = guest.window.document;
    await waitDom(guest, () => {
      const mic = doc.getElementById('btn-mic');
      return mic && !mic.classList.contains('hidden');
    }, 10000, 'mic button visible with human peers in voice range');
    check('D: the mic button is visible in the friend-room game', true);
    check('D: there is NO voice panel anywhere in the game view',
      !doc.querySelector('#view-game .voice-panel'));
    check('D: the game view does NOT carry the retired voice-on state',
      !$d(guest, 'view-game').classList.contains('voice-on'));

    // Sunset board (v5.26.7, IMPLEMENTATION-PLAN §5–§6): opponents are
    // .ring-seat elements (keeping the .opp class) inside #opponents,
    // which is now the ring layer — and my own seat is a ring seat
    // there too (id my-seat), so opponents are the ring seats minus me.
    // The old .opp-chip dock + its "🃏 N · pts" .opp-sub line are gone:
    // the count now rides on a blue count badge whose text is exactly
    // the bare card count, so the badge is found by content, not by a
    // class the plan does not pin. Name is matched by content too
    // (the label stack is rebuilt; no .opp-name class is guaranteed).
    const pods = [...doc.querySelectorAll('#opponents .ring-seat:not(#my-seat)')];
    check('D: all 5 opponent seats are rendered on the ring', pods.length === 5, 'seats=' + pods.length);
    check('D: my own seat is a ring seat inside #opponents (bottom-right slot)',
      !!doc.querySelector('#opponents #my-seat.ring-seat'));
    const seats = (host.latest && host.latest.seats) || [];
    const badgeNum = (p) => {
      const el = [...p.querySelectorAll('*')].find(e => /^\d+$/.test((e.textContent || '').trim()));
      return el ? Number(el.textContent.trim()) : null;
    };
    check('D: every ring seat shows its player name and a card-count badge matching the snapshot',
      pods.length === 5 && pods.every(p => {
        const text = p.textContent || '';
        const seat = seats.find(s => s.name && text.includes(s.name));
        return !!seat && badgeNum(p) === seat.cardCount;
      }),
      pods.map(p => (p.textContent || '').trim().replace(/\s+/g, ' ')).join(' | '));
    check('D: piles are on the table (draw back + discard face rendered)',
      !!doc.querySelector('#draw-pile') && !!doc.querySelector('#discard-pile .card'));
    check('D: my hand is fully rendered (7 cards)', doc.querySelectorAll('#my-hand .card').length >= 7);
  } finally {
    guest.window.close();
    host.close(); joiners.forEach(c => c.close());
  }

  // Control: a bot game hides the mic button (no human peers).
  console.log('--- friendroom-fit: bot-game control');
  const botToken = await signup('BotControl', 610);
  const bot = makePage(botToken);
  try {
    await waitDom(bot, () => !$d(bot, 'view-home').classList.contains('hidden'), 9000, 'bot home');
    bot.window.document.querySelector('.tile[data-tile="bots"]').click();
    bot.window.document.querySelector('[data-bots="3"]').click();
    $d(bot, 'btn-bots').click();
    await waitDom(bot, () => !$d(bot, 'view-game').classList.contains('hidden') &&
      bot.window.document.querySelectorAll('#my-hand .card').length >= 7, 45000, 'bot game dealt');
    check('D: bot game has no voice panel in the game view',
      !bot.window.document.querySelector('#view-game .voice-panel'));
    check('D: bot game hides the mic button (no human peers)',
      bot.window.document.getElementById('btn-mic').classList.contains('hidden'));
  } finally {
    bot.window.close();
  }
}

try {
  await partD();
} catch (e) {
  check('D: live drive completed', false, e.message);
}

console.log(`\nfriendroom-fit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
