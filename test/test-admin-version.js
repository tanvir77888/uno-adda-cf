// UNO Adda — admin version display + "new version available" notice test.
//
// Plain `node test-admin-version.js` — NO wrangler, NO server, NO jsdom.
// Reads public/admin/index.html, admin.js and admin.css as TEXT (the same
// style test/level-frames.js uses for its CSS-hook checks) and asserts the
// spec in ~/workspace/uno-adda-build/admin-version-notice-spec.md:
//
//   - one build tag ADMIN_BUILD in admin.js == <meta name="admin-build">
//     in index.html <head> (first application ships as admin-2, spec §4)
//   - the ?v= cache-busters on admin.css + admin.js are equal AND bumped
//     together with the build tag (admin-N -> ?v >= N+2; the stale
//     baseline is ?v=3 with no build tag at all)
//   - .admin-version-line exists on the auth card, the dashboard AND the
//     settings page, and is stamped from showAuth() + enterApp()
//   - boot handshake (before api('/auth/state')): meta-vs-JS mismatch
//     reloads ONCE (sessionStorage guard) and never loops — verified
//     BEHAVIOURALLY in a vm sandbox with fake document/sessionStorage/
//     location, not just by regex
//   - periodic check in enterApp(): every 5 min, fetch('/admin/?_=' +
//     Date.now(), { cache: 'no-store' }), banner on a newer build, NO
//     mid-session auto-reload (reload only via the banner button)
//   - #update-banner + #btn-update-reload exist in index.html
//   - admin.css carries .update-banner + .admin-version-line styles
//
// Unlike test/level-frames.js this suite runs EVERY check and reports the
// full failure list (exit 1 if any fail) — the coordinator needs the whole
// red list to flip it green, not just the first failure.
//
// Exit code: 0 when every check passes, 1 otherwise.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(__dirname, '..'); // this file lives in repo test/
const adminDir = path.join(repo, 'public', 'admin');

const html = fs.readFileSync(path.join(adminDir, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(adminDir, 'admin.js'), 'utf8');
const css = fs.readFileSync(path.join(adminDir, 'admin.css'), 'utf8');
const htmlLines = html.split('\n');

let pass = 0;
const failures = [];
function check(label, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS -', label);
  } else {
    failures.push(label);
    console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : '');
  }
}

// ------------------------------------------------------------ helpers
// Extract the brace-balanced block starting at the first '{' at/after idx.
function extractBalanced(src, idx) {
  const open = src.indexOf('{', idx);
  if (open === -1) return null;
  let depth = 0;
  let inStr = null;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (c === '\\') { i++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
    if (c === '/') {
      if (src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (src[i + 1] === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i++; continue; }
      // Regex literal vs division: a '/' after an operator / keyword /
      // opener starts a regex — its quotes and braces must NOT be counted
      // (e.g. /<meta name="admin-build" content="([^"]+)"/ would otherwise
      // break brace matching via the quotes inside it).
      let k = i - 1;
      while (k >= open && /\s/.test(src[k])) k--;
      let prev = '';
      if (k >= open) {
        if (/[A-Za-z0-9_$]/.test(src[k])) {
          let w = k;
          while (w >= open && /[A-Za-z0-9_$]/.test(src[w])) w--;
          prev = src.slice(w + 1, k + 1);
        } else prev = src[k];
      }
      const regexCtx = prev === '' || '=(:,[!&|?;{}<>+-*'.includes(prev) ||
        ['return', 'typeof', 'case', 'delete', 'void', 'in', 'of', 'new',
         'instanceof', 'yield', 'await'].includes(prev);
      if (regexCtx) {
        i++; // past the opening '/'
        let inClass = false;
        while (i < src.length) {
          const rc = src[i];
          if (rc === '\\') { i += 2; continue; }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) break;
          else if (rc === '\n') break; // unterminated — bail out
          i++;
        }
        continue; // i is at the closing '/', loop's i++ moves past it
      }
      // otherwise it is division — an ordinary character, keep scanning
      continue;
    }
    if (c === '{') depth++;
    if (c === '}') { depth--; if (depth === 0) return src.slice(idx, i + 1); }
  }
  return null;
}
function extractFunctionBody(src, fnName) {
  const m = new RegExp('function\\s+' + fnName + '\\s*\\([^)]*\\)\\s*\\{').exec(src);
  if (!m) return null;
  return extractBalanced(src, m.index + m[0].length - 1);
}
function lineNoOf(needle, fromLine = 0) {
  for (let i = fromLine; i < htmlLines.length; i++) {
    if (htmlLines[i].includes(needle)) return i + 1; // 1-based
  }
  return -1;
}

// ------------------------------------------------------------ 1. build tag
console.log('--- build tag: ADMIN_BUILD == <meta name="admin-build">');
const buildDecl = /const\s+ADMIN_BUILD\s*=\s*['"](admin-\d+)['"]/.exec(js);
check('admin.js declares const ADMIN_BUILD', !!buildDecl);
const buildTag = buildDecl ? buildDecl[1] : null;
const metaMatch = /<meta\s+name="admin-build"\s+content="(admin-\d+)">/.exec(html);
check('index.html has <meta name="admin-build" content="admin-N">', !!metaMatch);
const metaTag = metaMatch ? metaMatch[1] : null;
check('ADMIN_BUILD equals the meta tag value', !!buildTag && buildTag === metaTag,
  { ADMIN_BUILD: buildTag, meta: metaTag });
const metaLine = lineNoOf('name="admin-build"');
const headCloseLine = lineNoOf('</head>');
check('meta tag is inside <head>', metaLine !== -1 && headCloseLine !== -1 && metaLine < headCloseLine,
  { metaLine, headCloseLine });
const buildNum = buildTag ? parseInt(buildTag.split('-')[1], 10) : null;
// Spec §4: the stale baseline is "?v=3 with no build tag at all" — the first
// application of this spec ships as admin-2 + ?v=4, so admin-1 would still
// be the unbumped state in disguise.
check('build number is >= 2 (first application ships as admin-2, spec §4)',
  buildNum !== null && buildNum >= 2, { buildTag });

// ------------------------------------------------------------ 2. ?v= busters
console.log('--- cache-busters: ?v= on admin.css + admin.js');
const cssV = /href="\/admin\/admin\.css\?v=(\d+)"/.exec(html);
const jsV = /src="\/admin\/admin\.js\?v=(\d+)"/.exec(html);
check('index.html has admin.css?v=N', !!cssV);
check('index.html has admin.js?v=N', !!jsV);
const vCss = cssV ? parseInt(cssV[1], 10) : null;
const vJs = jsV ? parseInt(jsV[1], 10) : null;
check('both ?v= values are equal (bumped together)', vCss !== null && vCss === vJs,
  { css: vCss, js: vJs });
// admin-N ships with ?v = N+2 (admin-2 -> ?v=4). A build bump that leaves
// ?v behind is exactly the silent-stale failure this spec exists to catch.
check('?v= moved with the build tag (?v >= build number + 2)',
  buildNum !== null && vCss !== null && vJs !== null && vCss >= buildNum + 2 && vJs >= buildNum + 2,
  { buildNum, vCss, vJs });

// ------------------------------------------------------------ 3. version lines
console.log('--- version lines: auth card + dashboard + settings');
const versionLineCount = (html.match(/admin-version-line/g) || []).length;
check('.admin-version-line appears at least 3 times in index.html', versionLineCount >= 3,
  { count: versionLineCount });
// Auth card: after line 17 (<p class="auth-sub">গোল্ডেন ভল্ট প্যানেল</p>),
// inside the auth card (lines ~13-40).
const authSubLine = lineNoOf('class="auth-sub"');
const authLine = htmlLines.findIndex((l, i) => i + 1 > authSubLine && l.includes('admin-version-line'));
check('version line on the auth card (after the auth-sub line)',
  authLine !== -1 && authLine + 1 <= 45, { authSubLine, foundLine: authLine + 1 });
// Dashboard: after line 78 (#dash-refresh button), before </section>.
const dashBtnLine = lineNoOf('id="dash-refresh"');
const dashLine = htmlLines.findIndex((l, i) => i + 1 > dashBtnLine && l.includes('admin-version-line'));
check('version line on the dashboard (after #dash-refresh)',
  dashLine !== -1 && dashLine + 1 <= dashBtnLine + 5, { dashBtnLine, foundLine: dashLine + 1 });
// Settings: after line 733 (</form> inside the settings card).
const settingsFormEnd = lineNoOf('</form>', lineNoOf('id="page-settings"') - 1);
const settingsLine = htmlLines.findIndex((l, i) => i + 1 > settingsFormEnd && l.includes('admin-version-line'));
check('version line on the settings page (after the settings </form>)',
  settingsLine !== -1 && settingsLine + 1 <= settingsFormEnd + 4,
  { settingsFormEnd, foundLine: settingsLine + 1 });
// Stamping: a function sets .admin-version-line text from ADMIN_BUILD,
// called from BOTH showAuth() and enterApp() (visible before login too).
const stampFn = /function\s+(\w+)\s*\([^)]*\)\s*\{[^}]*querySelectorAll\(['"]\.admin-version-line['"]\)/.exec(js);
check('admin.js has a stamp function for .admin-version-line', !!stampFn);
const stampName = stampFn ? stampFn[1] : null;
check('stamp function writes ADMIN_BUILD into the lines',
  !!stampFn && /ADMIN_BUILD/.test(stampFn[0] + js.slice(js.indexOf(stampFn[0]), js.indexOf(stampFn[0]) + 600)),
  { stampName });
const showAuthBody = extractFunctionBody(js, 'showAuth');
const enterAppBody = extractFunctionBody(js, 'enterApp');
check('showAuth() stamps the version (called before login)',
  !!showAuthBody && (!!stampName ? showAuthBody.includes(stampName) : showAuthBody.includes('admin-version-line')),
  { stampName });
check('enterApp() stamps the version',
  !!enterAppBody && (!!stampName ? enterAppBody.includes(stampName) : enterAppBody.includes('admin-version-line')),
  { stampName });

// ------------------------------------------------------------ 4. boot handshake
console.log('--- boot handshake: reload once on mismatch, never loop');
const metaRead = /querySelector\(['"]meta\[name="admin-build"\]['"]\)/.test(js);
check('admin.js reads meta[name="admin-build"]', metaRead);
check('handshake compares the page build against ADMIN_BUILD',
  /pageBuild\s*(===|!==|==|!=)\s*ADMIN_BUILD|ADMIN_BUILD\s*(===|!==|==|!=)\s*pageBuild/.test(js));
check('handshake uses the sessionStorage guard (admin-build-reload)',
  js.includes("sessionStorage.getItem('admin-build-reload')") &&
  js.includes("sessionStorage.setItem('admin-build-reload'"));
const bootMark = js.indexOf('boot */');
const bootIife = js.indexOf('(async () => {', bootMark === -1 ? 0 : bootMark);
const authStateCall = js.indexOf("api('/auth/state')", bootIife === -1 ? 0 : bootIife);
const metaReadPos = js.search(/querySelector\(['"]meta\[name="admin-build"\]['"]\)/);
check('handshake runs at the top of the boot IIFE, BEFORE api(\'/auth/state\')',
  bootIife !== -1 && metaReadPos !== -1 && metaReadPos > bootIife && metaReadPos < authStateCall,
  { bootIife, metaReadPos, authStateCall });

// Behavioural: extract the handshake code and run it in a vm sandbox with
// fake document / sessionStorage / location, across four scenarios.
function extractHandshake(src) {
  // Preferred shape: the spec's named IIFE (function adminBuildHandshake() {...})();
  const named = src.indexOf('(function adminBuildHandshake');
  if (named !== -1) {
    const block = extractBalanced(src, named);
    // block ends at the function body's '}' — the IIFE's closing is ')();'
    if (block) return block + ')();';
  }
  // Fallback shape: handshake inlined at the top of the boot IIFE — take
  // ONLY the statements between the boot try-block's opening brace and the
  // line that calls api('/auth/state') (the spec puts the handshake there
  // and nowhere else before that call). Slice to the START of the api line
  // so no dangling `const state = await ` is left behind.
  const bootStart = src.indexOf('(async () => {', src.indexOf('boot */'));
  const readPos = src.search(/querySelector\(['"]meta\[name="admin-build"\]['"]\)/);
  if (bootStart !== -1 && readPos > bootStart) {
    const tryPos = src.indexOf('try {', bootStart);
    const apiPos = src.indexOf("api('/auth/state')", bootStart);
    if (tryPos !== -1 && apiPos !== -1 && readPos < apiPos) {
      const lineStart = src.lastIndexOf('\n', apiPos) + 1;
      const prefix = src.slice(tryPos + 'try {'.length, lineStart).trim();
      if (prefix.includes('admin-build')) return prefix;
    }
  }
  return null;
}
const handshakeCode = extractHandshake(js);
check('handshake code is extractable (named IIFE or inline try-block in boot)',
  !!handshakeCode);
if (handshakeCode) {
  function runHandshake(metaContent, sharedStorage) {
    const storage = sharedStorage || {};
    let reloads = 0;
    const sandbox = {
      ADMIN_BUILD: buildTag,
      document: {
        querySelector: (sel) => {
          if (sel === 'meta[name="admin-build"]') {
            return metaContent === null ? null : { getAttribute: () => metaContent };
          }
          return null;
        },
      },
      sessionStorage: {
        getItem: (k) => (k in storage ? storage[k] : null),
        setItem: (k, v) => { storage[k] = v; },
      },
      location: { reload: () => { reloads++; } },
      console,
    };
    vm.createContext(sandbox);
    vm.runInContext(handshakeCode, sandbox, { filename: 'admin-handshake.js' });
    return { reloads, storage };
  }
  // (a) mismatch on a fresh tab -> exactly one reload, guard set to the page build
  const fresh = runHandshake('admin-9', {});
  check('handshake: mismatch reloads EXACTLY once', fresh.reloads === 1, { reloads: fresh.reloads });
  check('handshake: guard is set to the page build after the reload',
    fresh.storage['admin-build-reload'] === 'admin-9', { guard: fresh.storage['admin-build-reload'] });
  // (b) same tab, run again (guard already set) -> no further reload (no loop)
  const again = runHandshake('admin-9', fresh.storage);
  check('handshake: second run with the guard set does NOT reload again (no loop)',
    again.reloads === 0, { reloads: again.reloads });
  // (c) matching build -> no reload
  const match = runHandshake(buildTag, {});
  check('handshake: matching build does not reload', match.reloads === 0, { reloads: match.reloads });
  // (d) no meta tag at all -> no reload, no throw
  let noMetaThrew = false;
  let noMetaReloads = -1;
  try {
    noMetaReloads = runHandshake(null, {}).reloads;
  } catch { noMetaThrew = true; }
  check('handshake: missing meta tag does not reload and does not throw',
    !noMetaThrew && noMetaReloads === 0, { threw: noMetaThrew, reloads: noMetaReloads });
} else {
  // Extraction failed — the behavioural checks cannot run; count them failed.
  for (const label of [
    'handshake: mismatch reloads EXACTLY once',
    'handshake: guard is set to the page build after the reload',
    'handshake: second run with the guard set does NOT reload again (no loop)',
    'handshake: matching build does not reload',
    'handshake: missing meta tag does not reload and does not throw',
  ]) {
    failures.push(label);
    console.log('  FAIL -', label, '(handshake code not extractable)');
  }
}

// ------------------------------------------------------------ 5. periodic check
console.log('--- periodic check in enterApp(): 5 min, no-store, banner, no auto-reload');
check('enterApp() exists', !!enterAppBody);
if (enterAppBody) {
  check('enterApp sets a 5-minute interval (5 * 60 * 1000)',
    /setInterval\s*\(/.test(enterAppBody) && /5\s*\*\s*60\s*\*\s*1000|300000/.test(enterAppBody));
  check('periodic fetch carries a timestamped cache-busting query (/_= + Date.now())',
    /fetch\s*\(\s*['"]\/admin\/\?_=['"]\s*\+\s*Date\.now\(\)/.test(enterAppBody));
  check("periodic fetch uses cache: 'no-store'",
    /cache\s*:\s*['"]no-store['"]/.test(enterAppBody));
  check('periodic check reads the admin-build meta from the fetched HTML',
    /admin-build/.test(enterAppBody) && /\.match\s*\(/.test(enterAppBody));
  check('periodic check shows the banner on a newer build (showUpdateBanner)',
    enterAppBody.includes('showUpdateBanner'));
  // The interval callback must never reload by itself — extract the
  // setInterval callback body and assert no location.reload inside it.
  const siPos = enterAppBody.indexOf('setInterval(');
  const cbBody = siPos === -1 ? null : extractBalanced(enterAppBody, siPos);
  check('periodic check NEVER auto-reloads mid-session (no location.reload in the interval)',
    !!cbBody && !cbBody.includes('location.reload'));
}
// showUpdateBanner: fills the build + unhides the banner.
const bannerFn = extractFunctionBody(js, 'showUpdateBanner');
check('showUpdateBanner() exists', !!bannerFn);
if (bannerFn) {
  check('showUpdateBanner fills #update-banner-build with the new build',
    bannerFn.includes('update-banner-build') && bannerFn.includes('textContent'));
  check('showUpdateBanner unhides #update-banner',
    bannerFn.includes('update-banner') && /hidden\s*=\s*false/.test(bannerFn));
}
check('banner button reloads ONLY on click (manual reload)',
  /\$\('btn-update-reload'\)\.addEventListener\('click'[^;]*location\.reload/.test(js));

// ------------------------------------------------------------ 6. banner HTML
console.log('--- update banner markup in index.html');
const toastLine = lineNoOf('id="toast"');
const bannerLine = lineNoOf('id="update-banner"');
check('#update-banner exists in index.html', bannerLine !== -1);
check('#update-banner sits after the toast div (index.html:840 area)',
  toastLine !== -1 && bannerLine !== -1 && bannerLine > toastLine, { toastLine, bannerLine });
check('#update-banner starts hidden', bannerLine !== -1 && /id="update-banner"[^>]*hidden/.test(html));
check('#update-banner-build span exists inside the banner',
  html.includes('id="update-banner-build"'));
const reloadBtnLine = lineNoOf('id="btn-update-reload"');
check('#btn-update-reload button exists', reloadBtnLine !== -1);
check('button text is "এখনই রিফ্রেশ করুন"',
  reloadBtnLine !== -1 && htmlLines[reloadBtnLine - 1].includes('এখনই রিফ্রেশ করুন'));

// ------------------------------------------------------------ 7. CSS
console.log('--- admin.css: banner + version-line styles');
check('admin.css has a .update-banner rule', css.includes('.update-banner'));
check('admin.css has a .admin-version-line rule', css.includes('.admin-version-line'));

// ------------------------------------------------------------ summary
console.log(`\nadmin-version: ${pass} passed, ${failures.length} failed.`);
if (failures.length) {
  console.log('Failing checks:');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
console.log('admin-version: ALL checks passed.');
process.exit(0);
