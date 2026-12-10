// UNO Adda — design-picks release (owner form, 2026-11-22).
//
// The owner picked twelve looks from the screenshot-style design
// form; this suite pins each one structurally (the CSS hook exists
// and is scoped to the right surface) and the two behavioural
// pieces: the 3D Flip splash shows once and removes itself, and
// the Dark Elite theme pack is a SELECTABLE Profile setting that
// persists — the default look is untouched.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(__dirname, '..', 'public');

let pass = 0, fail = 0;
function check(label, cond, extra) {
  if (cond) { pass++; console.log('  ok -', label); }
  else { fail++; console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
const appJs = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');

const designAt = css.indexOf('DESIGN PICKS');
check('design: the design-picks block exists in style.css', designAt > 0);
const design = designAt > 0 ? css.slice(designAt) : '';

// ------------------------------------------------------------ the twelve looks
console.log('--- design-picks: the twelve looks');
check('1 Glass Sky: frosted-glass lobby panels (blur + translucent white + light border)',
  /#view-home \.name-chip[^}]*backdrop-filter: blur\(14px\)/.test(design) &&
  /#view-home \.name-chip[^}]*rgba\(255, 255, 255, \.36\)/.test(design) &&
  /#view-home \.tile \{[^}]*rgba\(255, 255, 255, \.55\)/.test(design));
check('1 Glass Sky: lobby ARRANGEMENT untouched (no home markup moved)',
  html.indexOf('id="view-home"') > 0 && html.includes('id="more-menu"') && html.includes('id="btn-bell"'));
check('2 Trophy Podium: end-screen podium steps (gold 1st, silver 2nd, bronze 3rd)',
  /\.end-podium \.rank-1 \.podium-block \{[^}]*height: 52px/.test(design) &&
  /\.end-podium \.rank-2 \.podium-block \{[^}]*height: 36px/.test(design) &&
  /\.end-podium \.rank-3 \.podium-block \{[^}]*height: 24px/.test(design));
check('2 Trophy Podium: #end-podium lives in the end modal and renderEnd fills it',
  html.includes('id="end-podium"') && appJs.includes("$('end-podium')") && appJs.includes('podium-step rank-'));
check('2 Trophy Podium: the share card is repainted in the podium style',
  appJs.includes('Trophy Podium') && appJs.includes("'#d4af37'"));
check('3 Classic Casino: casino-felt spin box + gold-rimmed wheel + gold hub',
  /\.spin-box \{[^}]*#0a3d21/.test(design) &&
  /#spin-modal \.wheel \{[^}]*border: 10px solid #8a6d1f/.test(design) &&
  /#spin-modal \.wheel::after \{[^}]*#ffe97a/.test(design));
check('4 Midnight Gold: card back is near-black with a gold oval (wordmark kept)',
  /\.card\.back \{ background: #0b0b0d; \}/.test(design) &&
  /\.card\.back \.back-oval \{[^}]*#d4af37/.test(design) &&
  /\.mini-back \{[^}]*#0b0b0d 60%\)/.test(design) &&
  appJs.includes('back-word') && appJs.includes('UNO<br>ADDA'));
check('5 Golden Table: board modal is green felt with a gold frame',
  /#board-modal \.modal-box \{[^}]*#052914[^}]*border: 2px solid var\(--gold\)/.test(design) &&
  /#board-modal \.podium-item\.rank-1 \{[^}]*243, 210, 122/.test(design));
check('6 Dark Elite League: division screen goes matte black / silver / gold',
  /#view-division \.division-badge \{[^}]*#09090b/.test(design) &&
  /#view-division \.mode-card \{[^}]*background: #101013/.test(design) &&
  /#view-division \.division-progress \{[^}]*212, 175, 55/.test(design));
check('7 Dark Elite Draw: tournament bracket goes matte black with gold winners',
  /#tourney-modal \.modal-box \{[^}]*#09090b/.test(design) &&
  /#tourney-modal \.bracket-match \.winner-name \{[^}]*--gold-bright/.test(design) &&
  /#tourney-modal \.bracket-round \{[^}]*text-transform: uppercase/.test(design));
check('8 Library Room: waiting room is warm wood with book-spine seat rows',
  /#view-lobby \.lobby-title \{[^}]*#4a2c14/.test(design) &&
  /#view-lobby \.seat-row \{[^}]*border-left: 7px solid #b3402e/.test(design) &&
  /#view-lobby \.seat-row:nth-child\(4n\+2\) \{[^}]*#2e6db3/.test(design));
check('9 Esports Config: setup screens are dark HUD panels with cyan trim',
  /\.mode-view \.mode-card \{[^}]*56, 224, 255/.test(design) &&
  /\.mode-view \.tier\.selected \{[^}]*#38e0ff/.test(design) &&
  /\.mode-view \.mode-back \{[^}]*56, 224, 255/.test(design));
check('9 Esports Config: Division keeps its Dark Elite look over the HUD (ID scope)',
  design.indexOf('#view-division .mode-card') > design.indexOf('.mode-view .mode-card') ||
  /#view-division \.mode-card/.test(design));
check('10 3D Flip: splash overlay + one-shot flip keyframes (nothing loops)',
  html.includes('id="splash"') && html.includes('splash-card') &&
  /#splash \{[^}]*position: fixed/.test(design) &&
  /@keyframes splash-flip/.test(design) &&
  !/animation:[^;}]*infinite/.test(design));
check('11 Minimal Thread: chat lines are flat with hairline separators',
  /\.chatlog \.chat-line \{[^}]*background: transparent[^}]*border-bottom: 1px solid/.test(design) &&
  /\.chat-log > div \{[^}]*border-bottom: 1px solid/.test(design));
check('12 Dark Elite Pack: a body.theme-elite override set exists (panels, buttons, tiles)',
  /body\.theme-elite \.modal-box/.test(design) &&
  /body\.theme-elite \.btn\.primary \{[^}]*#fafafa/.test(design) &&
  /body\.theme-elite \.tile \{[^}]*#101013/.test(design));
check('12 Dark Elite Pack: the pack is LAST in the file so its overrides win ties',
  css.lastIndexOf('body.theme-elite') > css.indexOf('.mode-view .mode-card'));
check('plumbing: release is APP_VERSION 5.26.13 / CLIENT_BUILD sheru-house-1 / SW v56',
  appJs.includes("const APP_VERSION = '5.26.13'") && appJs.includes("const CLIENT_BUILD = 'sheru-house-1'") &&
  sw.includes("uno-adda-v56") && html.includes('content="sheru-house-1"'));
check('theme hook: Profile carries the theme select and app.js wires it',
  html.includes('id="set-theme"') && appJs.includes('function applyTheme') &&
  appJs.includes("uno-adda-theme") && appJs.includes("theme-elite"));

// ------------------------------------------------------------ behaviour: splash + theme
console.log('--- design-picks: splash + theme behaviour');
function makePage(storage) {
  const store = new Map(Object.entries(storage || {}));
  const dom = new JSDOM(html, {
    url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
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
        constructor() { this.readyState = 1; this.sent = []; setTimeout(() => this.onopen && this.onopen(), 0); }
        send(data) { this.sent.push(JSON.parse(data)); }
        close() { this.readyState = 3; }
      }
      FakeWebSocket.OPEN = 1;
      window.WebSocket = FakeWebSocket;
      window.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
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
  return { dom, store };
}

{
  const { dom, store } = makePage({});
  const doc = dom.window.document;
  check('splash: the flip splash is up at first paint', !!doc.getElementById('splash'));
  check('theme: default look has NO elite class (pack is opt-in)', !doc.body.classList.contains('theme-elite'));
  const sel = doc.getElementById('set-theme');
  check('theme: the Profile select defaults to classic', !!sel && sel.value === 'classic', sel && sel.value);
  sel.value = 'elite';
  sel.dispatchEvent(new dom.window.Event('change'));
  check('theme: picking Dark Elite applies the body class', doc.body.classList.contains('theme-elite'));
  check('theme: the pick persists to localStorage', store.get('uno-adda-theme') === 'elite', store.get('uno-adda-theme'));
  sel.value = 'classic';
  sel.dispatchEvent(new dom.window.Event('change'));
  check('theme: switching back removes the class and persists classic',
    !doc.body.classList.contains('theme-elite') && store.get('uno-adda-theme') === 'classic');
  const end = Date.now() + 3500;
  let gone = false;
  while (Date.now() < end) { if (!doc.getElementById('splash')) { gone = true; break; } await sleep(150); }
  check('splash: the splash dismisses itself after the flip', gone);
  dom.window.close();
}
{
  const { dom } = makePage({ 'uno-adda-theme': 'elite' });
  const doc = dom.window.document;
  check('theme: a saved Dark Elite pick is applied at boot', doc.body.classList.contains('theme-elite'));
  check('theme: the select reflects the saved pick', doc.getElementById('set-theme').value === 'elite');
  dom.window.close();
}

console.log(`\ndesign-picks: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
