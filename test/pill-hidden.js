// UNO Adda — LV-pill-hidden verification test (v5.22 frame fix).
//
// APPROVED GEOMETRY (owner FINAL 2026-11-25 17:17, "এইভাবেই বসাও"):
// the PNG ribbon shows the level — there is NO separate gold LV pill.
// But wrapAvatar() still emits the gold LV pill unconditionally
// (badgeHtml, bottom:-4px) and it covers the bottom rim of the photo
// at every size (proven by two independent audits: the phone-size
// render and the CSS geometry audit).
//
// Plain `node test-pill-hidden.js` — NO wrangler, NO server, NO jsdom.
// Loads public/level-frames.js in a vm sandbox (same style as
// test/level-frames.js) and reads public/level-frames.css as text.
//
// Checks:
//   (1) level-frames.css hides the badge at ALL sizes — a rule whose
//       selector covers .lvl-badge (scoped under .lvl-frame-wrap or
//       bare) sets display: none, and NO size rule (sm/md/lg) or
//       later rule re-shows it (the LAST display value among all
//       .lvl-badge rules in file order must be none).
//   (2) wrapAvatar() output contains NO .lvl-badge element, at every
//       size (sm/md/lg), every tier (levels 1/5/50), and with the
//       animated + glow opts.
//   (3) the tier frame PNG path is STILL present in the output —
//       the ring is not removed along with the pill.
//   (4) badgeHtml() is either removed from level-frames.js or no
//       longer called by wrapAvatar() (grep of the wrapAvatar body).
//
// Runs ALL checks and reports every failure (no fail-fast), so the
// coordinator gets the complete fix list in one run.
// Exit code: 0 when every check passes, 1 when any check fails.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// NOTE: this file lives in ~/workspace/uno-adda-build/ (NOT in the
// repo's test/ dir), so the repo root is ../uno-adda-cf, not ..
const repo = path.join(__dirname, '..');
const pub = path.join(repo, 'public');

let pass = 0;
const failures = [];
function check(label, cond, extra) {
  if (cond) {
    pass++;
    console.log('  PASS -', label);
  } else {
    console.log('  FAIL -', label, extra !== undefined ? JSON.stringify(extra) : '');
    failures.push(label);
  }
}

// ------------------------------------------------------------ load sources
const jsSrc = fs.readFileSync(path.join(pub, 'level-frames.js'), 'utf8');
const cssRaw = fs.readFileSync(path.join(pub, 'level-frames.css'), 'utf8');
const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(jsSrc, sandbox, { filename: 'level-frames.js' });
const LF = sandbox.window.LevelFrames;
check('module attaches window.LevelFrames', !!LF && typeof LF === 'object');

// Strip CSS comments so a commented-out hide rule cannot fake a pass.
const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');

// Collect every declaration block whose selector mentions .lvl-badge,
// in file order, with the display value it sets (if any).
const badgeRules = [];
const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
let m;
while ((m = ruleRe.exec(css)) !== null) {
  const selector = m[1].trim();
  const body = m[2];
  if (selector.includes('.lvl-badge')) {
    const disp = /display\s*:\s*([^;!]+)/i.exec(body);
    badgeRules.push({ selector, display: disp ? disp[1].trim().toLowerCase() : null });
  }
}

// ------------------------------------------------------------ (1) CSS hides the pill
console.log('--- (1) CSS hides the badge at all sizes');
check('CSS has at least one .lvl-badge rule', badgeRules.length > 0);
const hideRule = badgeRules.find(
  (r) => r.display === 'none' && r.selector.includes('.lvl-badge')
);
check(
  'CSS hides the badge (a .lvl-badge rule sets display: none)',
  !!hideRule,
  hideRule ? hideRule.selector : badgeRules
);
// The scoped form from the brief is the preferred one.
const scopedHide = badgeRules.find(
  (r) => r.display === 'none' && /\.lvl-frame-wrap\s+\.lvl-badge/.test(r.selector)
);
check(
  'CSS hides it via the scoped rule .lvl-frame-wrap .lvl-badge { display: none }',
  !!scopedHide,
  badgeRules
);
// No size rule may re-show it: the LAST display value among all
// .lvl-badge rules (file order) must be none.
const displays = badgeRules.filter((r) => r.display !== null).map((r) => r.display);
const lastDisplay = displays.length ? displays[displays.length - 1] : null;
check(
  'no later .lvl-badge rule re-shows the pill (last display value is none)',
  lastDisplay === 'none',
  { displays, lastDisplay }
);
for (const size of ['sm', 'md', 'lg']) {
  const sizeRule = badgeRules.find((r) => r.selector.includes('.lvl-frame-' + size));
  check(
    `size rule .lvl-frame-${size} .lvl-badge does not re-show the pill`,
    !sizeRule || sizeRule.display === null || sizeRule.display === 'none',
    sizeRule || null
  );
}
// The base .lvl-badge rule must not leave display: inline-block as
// the effective value (a hide rule must come after / outrank it).
const baseRule = badgeRules.find((r) => r.selector === '.lvl-badge');
check(
  'base .lvl-badge rule does not leave display: inline-block effective',
  !baseRule || baseRule.display === null || baseRule.display === 'none' ||
    (hideRule && css.indexOf(hideRule.selector) > css.indexOf('.lvl-badge {')),
  baseRule || null
);

// ------------------------------------------------------------ (2) wrapAvatar emits no pill
console.log('--- (2) wrapAvatar() output contains no .lvl-badge element');
const AV = '<span class="avatar av2"></span>';
for (const size of ['sm', 'md', 'lg']) {
  for (const lv of [1, 5, 50]) {
    const out = LF.wrapAvatar(AV, lv, size);
    check(
      `wrapAvatar(lv ${lv}, ${size}) has no lvl-badge`,
      !out.includes('lvl-badge'),
      out
    );
  }
}
check(
  'wrapAvatar animated opts has no lvl-badge',
  !LF.wrapAvatar(AV, 10, 'lg', { animated: true }).includes('lvl-badge')
);
check(
  'wrapAvatar glow opts (tier lvl15) has no lvl-badge',
  !LF.wrapAvatar(AV, 15, 'lg', { glow: true }).includes('lvl-badge')
);
check(
  'wrapAvatar default size has no lvl-badge',
  !LF.wrapAvatar(AV, 7).includes('lvl-badge')
);

// ------------------------------------------------------------ (3) the ring survives
// v5.26.9 fix #4: the frame in the output is the display-size thumb
// (_128.png at md), not the 1024px master.
console.log('--- (3) the tier frame thumb is still in the output');
for (const lv of [1, 5, 50]) {
  const out = LF.wrapAvatar(AV, lv, 'md');
  check(
    `wrapAvatar(lv ${lv}) still contains the tier frame thumb path`,
    out.includes(LF.frameThumbForLevel(lv, 'md')) && out.includes('lvl-frame-img'),
    out
  );
}
check(
  'wrapAvatar animated opts still uses the tier APNG',
  LF.wrapAvatar(AV, 10, 'lg', { animated: true }).includes(LF.frameApngForLevel(10))
);
check(
  'wrapAvatar still carries data-tier + data-level',
  LF.wrapAvatar(AV, 7, 'md').includes('data-tier="lvl05"') &&
    LF.wrapAvatar(AV, 7, 'md').includes('data-level="7"')
);

// ------------------------------------------------------------ (4) badgeHtml removed or unused by wrapAvatar
console.log('--- (4) badgeHtml() removed or unused by wrapAvatar()');
const wrapMatch = /function wrapAvatar\(avatarHtml, level, size, opts\) \{[\s\S]*?\n  \}/.exec(jsSrc);
const wrapBody = wrapMatch ? wrapMatch[0] : '';
check('wrapAvatar function found in level-frames.js', wrapBody.length > 0);
check(
  'wrapAvatar() body does not call badgeHtml()',
  !wrapBody.includes('badgeHtml'),
  wrapBody
);
// badgeHtml may still exist for other callers, but nothing in this
// file may call it except its own definition.
const badgeCalls = (jsSrc.match(/badgeHtml\(/g) || []).length;
const badgeDef = /function badgeHtml\(level\)/.test(jsSrc);
check(
  'badgeHtml() is removed, or only its definition remains (no callers in level-frames.js)',
  !badgeDef || badgeCalls === 1,
  { badgeDef, badgeCalls }
);

// ------------------------------------------------------------ summary
console.log('');
if (failures.length === 0) {
  console.log(`pill-hidden: ALL ${pass} checks passed.`);
  process.exit(0);
} else {
  console.log(`pill-hidden: ${pass} passed, ${failures.length} failed:`);
  for (const f of failures) console.log('  FAILED -', f);
  process.exit(1);
}
