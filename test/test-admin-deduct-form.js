// UNO Adda — admin bulk-deduct form (v5.26.3 big-update-1).
//
// Plain `node test-admin-deduct-form.js` — NO wrangler, NO server, NO
// jsdom. Reads public/admin/index.html, public/admin/admin.js and
// src/accounts.js as TEXT (the repo's established pattern — see
// test/level-frames.js CSS-hook checks and test/test-admin-version.js)
// and asserts the deduct UI + handler + endpoint shape from
// ~/workspace/uno-adda-build/deduct-design.md:
//
//   - #page-deduct right after #page-grant, .card.danger-zone, verbatim
//     description; hub row after the grant row, icon ✂️, owner's exact
//     label "সবার থেকে একসাথে কয়েন কাটুন"
//   - #deduct-form: #deduct-amount (number, min=1, required),
//     #deduct-reason (maxlength=120, required, verbatim placeholder),
//     submit .btn.danger.big "সবার থেকে কাটুন", #deduct-result
//   - PAGE_SECTION (game) + PAGE_TITLE registration, NO PAGE_LOADERS
//     entry
//   - handler: reason first, then amount, preview, askConfirm with the
//     verbatim snapshot confirm body + "হ্যাঁ, কেটে নিন", execute with
//     reason, verbatim success result / toast / delta line, error
//     toasts, three-part double-submit guard (deductBusy preview
//     flight only, early-return on the confirm page, busy again on
//     execute), staleness guard
//   - server: preview + deduct endpoints, negative-amount pre-check
//     BEFORE clampInt, audit 'app-deduct-all' with numbers before the
//     reason, exactly one audit call, no coins_earned touch
//
// Exit code: 0 when every check passes, 1 otherwise.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(__dirname, '..');
const adminDir = path.join(repo, 'public', 'admin');

const html = fs.readFileSync(path.join(adminDir, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(adminDir, 'admin.js'), 'utf8');
const accountsJs = fs.readFileSync(path.join(repo, 'src', 'accounts.js'), 'utf8');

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

const LABEL = 'সবার থেকে একসাথে কয়েন কাটুন';

// ------------------------------------------------------------ hub row
console.log('--- hub row');
const grantRowAt = html.indexOf('data-go="grant"');
const deductRowAt = html.indexOf('data-go="deduct"');
const luckyRowAt = html.indexOf('data-go="lucky"');
check('hub: deduct row exists in #page-game', deductRowAt > 0);
check('hub: deduct row is immediately after the grant row',
  grantRowAt > 0 && deductRowAt > grantRowAt && luckyRowAt > deductRowAt, { grantRowAt, deductRowAt, luckyRowAt });
const deductRow = html.slice(deductRowAt, html.indexOf('</button>', deductRowAt));
check('hub: row icon is ✂️', deductRow.includes('✂️'));
check('hub: row label is the owner\'s exact words', deductRow.includes(LABEL));

// ------------------------------------------------------------ deduct section
console.log('--- #page-deduct');
const grantSecAt = html.indexOf('id="page-grant"');
const deductSecAt = html.indexOf('id="page-deduct"');
const luckySecAt = html.indexOf('id="page-lucky"');
check('section: #page-deduct exists', deductSecAt > 0);
check('section: #page-deduct is right after #page-grant',
  grantSecAt > 0 && deductSecAt > grantSecAt && luckySecAt > deductSecAt, { grantSecAt, deductSecAt, luckySecAt });
const deductSec = html.slice(deductSecAt, html.indexOf('</section>', deductSecAt));
check('section: heading is the owner\'s exact words', deductSec.includes('<h2>' + LABEL + '</h2>'));
check('section: card class is .card.danger-zone', deductSec.includes('class="card danger-zone"'));
check('section: description is verbatim',
  deductSec.includes('সব প্লেয়ারের ব্যালেন্স থেকে একসঙ্গে কয়েন কাটা হবে। যার ব্যালেন্স কাটার পরিমাণের চেয়ে কম, তার ব্যালেন্স শূন্য হবে — কখনো মাইনাস হবে না। কারণ লগে থাকবে।'));
check('form: #deduct-form exists', deductSec.includes('id="deduct-form"'));
check('form: #deduct-amount is number, min=1, required',
  deductSec.includes('id="deduct-amount"') && /id="deduct-amount"[^>]*type="number"|type="number"[^>]*id="deduct-amount"/.test(deductSec)
  && deductSec.includes('min="1"') && deductSec.includes('required'));
check('form: amount label is "জনপ্রতি কয়েন"', deductSec.includes('জনপ্রতি কয়েন'));
check('form: #deduct-reason maxlength=120, required, verbatim placeholder',
  deductSec.includes('id="deduct-reason"') && deductSec.includes('maxlength="120"')
  && deductSec.includes('placeholder="যেমন: ভুল করে দেওয়া কয়েন ফেরত"'));
check('form: reason label is "কারণ (বাধ্যতামূলক)"', deductSec.includes('কারণ (বাধ্যতামূলক)'));
check('form: submit is .btn.danger.big "সবার থেকে কাটুন"',
  deductSec.includes('class="btn danger big"') && deductSec.includes('>সবার থেকে কাটুন</button>'));
check('form: submit is NOT .btn.primary', !/id="deduct-form"[\s\S]*?class="btn primary big"/.test(deductSec));
check('form: #deduct-result exists', deductSec.includes('id="deduct-result"'));

// ------------------------------------------------------------ registration
console.log('--- PAGE_SECTION / PAGE_TITLE');
check('register: deduct in PAGE_SECTION (game)',
  /deduct:\s*'game'/.test(js));
check('register: deduct in PAGE_TITLE with the owner\'s exact words',
  js.includes("deduct: 'সবার থেকে একসাথে কয়েন কাটুন'"));
check('register: NO PAGE_LOADERS entry for deduct',
  !js.includes('PAGE_LOADERS.deduct') && !js.includes("PAGE_LOADERS['deduct']") && !js.includes('PAGE_LOADERS["deduct"]'));

// ------------------------------------------------------------ handler
console.log('--- handler');
const handlerAt = js.indexOf("$('deduct-form').addEventListener");
check('handler: deduct-form submit handler exists', handlerAt > 0);
const handler = handlerAt >= 0 ? js.slice(handlerAt, handlerAt + 6000) : '';
check('handler: validates reason FIRST (কারণ লিখতেই হবে)', handler.includes("toast('কারণ লিখতেই হবে')"));
check('handler: validates amount (কয়েনের পরিমাণ দিন)', handler.includes("toast('কয়েনের পরিমাণ দিন')"));
check('handler: reason check comes before the amount check',
  handler.indexOf('কারণ লিখতেই হবে') > 0
  && handler.indexOf('কারণ লিখতেই হবে') < handler.indexOf('কয়েনের পরিমাণ দিন'));
check('handler: calls the preview endpoint', handler.includes("api('/players/deduct-all/preview'"));
check('handler: preview body is {amount}', handler.includes("body: { amount }"));
check('handler: executes with {amount, reason}', handler.includes("api('/players/deduct-all'") && handler.includes('body: { amount, reason }'));
check('handler: confirm title is the owner\'s exact words',
  handler.includes("askConfirm('সবার থেকে একসাথে কয়েন কাটুন'"));
check('handler: confirm body prefixes "এই মুহূর্তের হিসাব — "',
  handler.includes('এই মুহূর্তের হিসাব — 🪙 '));
check('handler: confirm body carries the snapshot sentence verbatim',
  handler.includes('এটি এখনকার ব্যালেন্সের হিসাব। কনফার্ম করার আগেই কারও ব্যালেন্স বদলে গেলে (ম্যাচ, কেনাকাটা, গিফট) আসল কাটা আলাদা হতে পারে।'));
check('handler: confirm body is flowing text on ONE line (no real line break, no \\n escape)',
  (() => {
    const line = js.split('\n').find((l) => l.includes('এই মুহূর্তের হিসাব — '));
    return !!line && line.includes('আসল কাটা আলাদা হতে পারে।') && !line.includes('\\n');
  })());
check('handler: confirm button is "হ্যাঁ, কেটে নিন"', handler.includes("'হ্যাঁ, কেটে নিন'"));
check('handler: success result template is verbatim',
  handler.includes("জন প্লেয়ারের কাছ থেকে মোট 🪙 ") && handler.includes(" কাটা হয়েছে।")
  && handler.includes(" জনের ব্যালেন্স শূন্য হয়েছে।"));
check('handler: delta line "প্রিভিউতে ছিল X, আসলে কাটা হয়েছে Y"',
  handler.includes('প্রিভিউতে ছিল ') && handler.includes(', আসলে কাটা হয়েছে '));
check('handler: toast template is verbatim',
  handler.includes(" জন প্লেয়ারের কাছ থেকে কয়েন কাটা হয়েছে ✂️")
  && handler.includes(" জনের ব্যালেন্স শূন্য হয়েছে ✂️"));
check('handler: preview failure result line is verbatim',
  handler.includes('❌ প্রিভিউ আসেনি — আবার চেষ্টা করুন'));
check('handler: clears inputs only after a successful deduct POST',
  handler.indexOf("$('deduct-amount').value = ''") > handler.indexOf("api('/players/deduct-all'"));
check('handler: does NOT toast inside the execute callback (confirm-yes toasts)',
  !/async \(\) => \{\s*deductBusy[\s\S]{0,400}toast\(e\.message\)/.test(handler));
check('guard: deductBusy flag exists', js.includes('let deductBusy = false;'));
check('guard: busy covers the preview flight (set at submit, cleared in preview finally)',
  handler.includes('deductBusy = true;') && handler.includes('}).finally(() => {'));
check('guard: early-return when the stack-top page is already confirm',
  handler.includes("cur.page === 'confirm'"));
check('guard: busy again during the execute POST',
  (() => {
    const askAt = handler.indexOf("askConfirm('সবার থেকে একসাথে কয়েন কাটুন'");
    const firstBusy = handler.indexOf('deductBusy = true;');
    const secondBusy = handler.indexOf('deductBusy = true;', firstBusy + 1);
    return firstBusy > 0 && secondBusy > askAt;
  })());
check('guard: submit button disabled while in flight', handler.includes("btn.disabled = true") && handler.includes('btn.disabled = false'));
check('guard: monotonic reqId + still-on-deduct staleness check',
  handler.includes('deductReqId') && handler.includes("top.page !== 'deduct'"));

// ------------------------------------------------------------ server
console.log('--- server endpoints');
const previewAt = accountsJs.indexOf("'/players/deduct-all/preview'");
const deductAt = accountsJs.indexOf("'/players/deduct-all'");
check('server: preview endpoint exists', previewAt > 0);
check('server: deduct endpoint exists', deductAt > 0);
const previewBlock = previewAt >= 0 ? accountsJs.slice(previewAt, previewAt + 1500) : '';
check('server: preview SQL is the proven form (<=, COALESCE on both SUMs)',
  previewBlock.includes('COALESCE(SUM(min(?, MAX(0, coins))), 0)')
  && previewBlock.includes('COALESCE(SUM(CASE WHEN coins <= ? THEN 1 ELSE 0 END), 0)'));
const deductBlock = deductAt >= 0 ? accountsJs.slice(deductAt, accountsJs.indexOf('if (sub ===', deductAt + 10)) : '';
check('server: negative-amount pre-check BEFORE any clamp',
  deductBlock.includes('Number.isFinite(rawAmount)') && deductBlock.includes('rawAmount <= 0')
  && deductBlock.indexOf('Number.isFinite(rawAmount)') < deductBlock.indexOf('clampInt(rawAmount'));
check('server: > 100M rejected (not clamped into a valid amount)',
  deductBlock.includes('rawAmount > 100000000'));
check('server: reason mandatory, server-side string verbatim',
  deductBlock.includes('কারণ লিখুন — কারণ ছাড়া সবার থেকে কয়েন কাটা যাবে না'));
check('server: per-player floor Math.min(amount, Math.max(0, fresh.coins))',
  deductBlock.includes('Math.min(amount, Math.max(0, fresh.coins))'));
check('server: guarded relative UPDATE (no absolute SET)',
  deductBlock.includes('UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?')
  && !/UPDATE accounts SET coins = \? WHERE phone/.test(deductBlock));
check('server: no await inside the per-player loop',
  (() => {
    const forAt = deductBlock.indexOf('for (');
    const auditAt = deductBlock.indexOf('this.audit(', forAt);
    return forAt > 0 && auditAt > forAt && !deductBlock.slice(forAt, auditAt).includes('await');
  })());
check('server: response is {ok, affected, totalDeducted, floored}',
  deductBlock.includes('return json({ ok: true, affected, totalDeducted, floored })'));
check('server: exactly ONE audit call, action app-deduct-all, numbers before reason',
  (deductBlock.match(/this\.audit\(/g) || []).length === 1
  && deductBlock.includes("'app-deduct-all'")
  && deductBlock.includes("'-' + amount + ' from ' + affected + ' players | total -' + totalDeducted")
  && deductBlock.includes("floored + ' hit zero floor | ' + reason"));
check('server: coins_earned is NOT touched by the deduct (no counter write)',
  !deductBlock.includes('counterAdd(') && !deductBlock.includes('UPDATE counters')
  && !deductBlock.includes('INSERT OR IGNORE INTO counters'));

console.log(failures.length === 0
  ? `\nadmin-deduct-form: ALL ${pass} checks passed.`
  : `\nadmin-deduct-form: ${pass} passed, ${failures.length} failed — ${failures.join('; ')}`);
process.exit(failures.length === 0 ? 0 : 1);
