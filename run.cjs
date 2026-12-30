#!/usr/bin/env node
/**
 * آزمون خودکار مسیرهای حساس صندوق
 * اجرا: node tests/run.mjs
 * (از ریشهٔ پروژه یا از پوشه artifacts)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const HTML = path.join(ROOT, 'index.html');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name) {
  passed++;
  console.log('  ✓ ' + name);
}
function fail(name, err) {
  failed++;
  const msg = err && err.message ? err.message : String(err);
  failures.push({ name, msg });
  console.log('  ✗ ' + name + '\n    → ' + msg);
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function extractScripts(html) {
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1] || '';
    if (/\bsrc\s*=/.test(attrs)) continue;
    const body = m[2] || '';
    if (!body.trim()) continue;
    out.push({ attrs, body, index: out.length });
  }
  return out;
}

function section(title) {
  console.log('\n▸ ' + title);
}

/* ───────────────────── 1) Syntax ───────────────────── */
function testSyntax(scripts) {
  section('سینتکس اسکریپت‌های توکار (رگرسیون SyntaxError)');
  for (const s of scripts) {
    const tmp = path.join(__dirname, `._script_${s.index}.js`);
    fs.writeFileSync(tmp, s.body, 'utf8');
    const r = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8' });
    try {
      fs.unlinkSync(tmp);
    } catch (_) {}
    if (r.status === 0) ok(`script[${s.index}] parse OK (${s.body.length} chars)`);
    else fail(`script[${s.index}] parse`, new Error((r.stderr || r.stdout || 'check failed').trim().slice(0, 400)));
  }
}

/* ───────────────────── 2) Structure / guards ───────────────────── */
function testStructure(html, scripts) {
  section('نگهبان ساختاری مسیرهای حساس');
  const main = scripts.map(s => s.body).join('\n');

  const mustExist = [
    'function persistEntryMutation',
    'async function persistEntryMutation',
    'function validateUndoSnapshot',
    'function validateImportedState',
    'async function deleteDraw',
    'async function cancelExitPackage',
    'function beginMutationSnapshot',
    'function presentStartupFailure',
    'function sandoghTabBroadcast',
    'function enterProtectiveMode',
    'function stmtZoomChartSVG',
    'function summarizeFundState'
  ];
  // persist may be async function inside IIFE or function
  for (const needle of mustExist) {
    try {
      if (needle === 'function persistEntryMutation' || needle === 'async function persistEntryMutation') {
        assert(
          /function\s+persistEntryMutation\s*\(/.test(main) || /async\s+function\s+persistEntryMutation\s*\(/.test(main),
          'persistEntryMutation تعریف نشده'
        );
      } else {
        assert(main.includes(needle) || new RegExp(needle.replace(/\s+/g, '\\s+')).test(main), needle + ' یافت نشد');
      }
      ok('وجود: ' + needle.replace(/^function |^async function /, ''));
    } catch (e) {
      fail('وجود: ' + needle, e);
    }
  }

  try {
    assert(!/alert\s*\(\s*['"]راه‌اندازی امن انجام نشد/.test(main), 'alert بومی راه‌اندازی هنوز در کد است');
    ok('بدون alert بومی برای شکست راه‌اندازی');
  } catch (e) {
    fail('بدون alert بومی', e);
  }

  try {
    // deleteDraw: snapshot before mutating transactions/loans
    const m = main.match(/async function deleteDraw\s*\([\s\S]{0,2500}?const __agBeforeDeleteDraw = beginMutationSnapshot\(\);/);
    assert(m, 'deleteDraw باید beginMutationSnapshot داشته باشد');
    const beforeSnap = m[0];
    // after snapshot should still have mutations; before snapshot should not filter installments
    const idx = main.indexOf('async function deleteDraw');
    const chunk = main.slice(idx, idx + 2800);
    const snapAt = chunk.indexOf('beginMutationSnapshot()');
    const filterInstAt = chunk.indexOf("S.transactions = S.transactions.filter(t => !(t.kind === 'installment'");
    assert(snapAt >= 0 && (filterInstAt < 0 || filterInstAt > snapAt), 'فیلتر اقساط باید بعد از snapshot باشد');
    ok('deleteDraw: snapshot قبل از mutation');
  } catch (e) {
    fail('deleteDraw snapshot order', e);
  }

  try {
    assert(/sandoghTabBroadcast\s*\(\s*\{\s*type:\s*['"]commit['"]/.test(main), 'broadcast بعد از commit نیست');
    ok('persist: broadcast پس از commit');
  } catch (e) {
    fail('persist broadcast', e);
  }

  try {
    const fn = main.match(/async function cancelExitPackage\s*\([^)]*\)\s*\{[\s\S]*?\n\}/);
    assert(fn, 'cancelExitPackage یافت نشد');
    // brace/paren balance rough check on the function text
    let p = 0, b = 0, c = 0;
    for (const ch of fn[0]) {
      if (ch === '(') p++;
      else if (ch === ')') p--;
      else if (ch === '[') b++;
      else if (ch === ']') b--;
      else if (ch === '{') c++;
      else if (ch === '}') c--;
      if (p < 0 || b < 0 || c < 0) throw new Error('بسته شدن زودهنگام پرانتز/براکت');
    }
    assert(p === 0 && b === 0 && c === 0, `تعادل پرانتز برقرار نیست p=${p} b=${b} c=${c}`);
    ok('cancelExitPackage: تعادل پرانتز/براکت');
  } catch (e) {
    fail('cancelExitPackage balance', e);
  }
}

/* ───────────────────── 3) Pure logic via extracted sources ───────────────────── */
function extractFn(source, name) {
  // match function name(...) { ... } with brace depth
  const re = new RegExp(
    `(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`
  );
  const m = re.exec(source);
  if (!m) return null;
  let i = m.index + m[0].length;
  let depth = 1;
  while (i < source.length && depth > 0) {
    const ch = source[i++];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return source.slice(m.index, i);
}

function testLogic(scripts) {
  section('منطق خالص: اعتبارسنجی snapshot / import / نقاط تجمعی');
  const main = scripts.map(s => s.body).join('\n');

  // Build minimal sandbox with dependencies for validation helpers
  const sandbox = {
    console,
    STATE_SCHEMA_VERSION: 2,
    UNDO_ARRAY_FIELDS: [
      'members',
      'transactions',
      'loans',
      'draws',
      'loanPeriods',
      'groups',
      'exitRequests',
      'sponsorPeriods',
      'multiplierLocks'
    ],
    detectSchemaVersion: function (state) {
      if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
      if (state.schemaVersion === undefined || state.schemaVersion === null || state.schemaVersion === '')
        return 0;
      const v = Number(state.schemaVersion);
      if (!Number.isInteger(v) || v < 0) return null;
      return v;
    },
    lastWrittenJSON: null,
    S: null
  };

  const names = [
    'validateUndoSnapshot',
    'validateImportedState',
    'canonicalizeForFingerprint',
    'undoFingerprint',
    'businessFingerprint',
    'beginMutationSnapshot',
    'stmtCumPts',
    'summarizeFundState'
  ];

  let code = '';
  for (const n of names) {
    const fn = extractFn(main, n);
    if (!fn) {
      fail('extract ' + n, new Error('تابع استخراج نشد'));
      continue;
    }
    code += fn + '\n';
    ok('استخراج تابع: ' + n);
  }

  try {
    vm.runInNewContext(code, sandbox, { timeout: 2000 });
  } catch (e) {
    fail('بارگذاری توابع در sandbox', e);
    return;
  }

  // --- validateUndoSnapshot ---
  try {
    const empty = {
      members: [],
      transactions: [],
      loans: [],
      draws: [],
      loanPeriods: [],
      groups: [],
      exitRequests: [],
      sponsorPeriods: [],
      multiplierLocks: [],
      settings: { history: [] },
      schemaVersion: 2
    };
    const r = sandbox.validateUndoSnapshot(empty);
    assert(r && r.ok === true, 'snapshot خالی باید ok باشد: ' + JSON.stringify(r));
    ok('validateUndoSnapshot: state خالی معتبر');
  } catch (e) {
    fail('validateUndoSnapshot empty', e);
  }

  try {
    const bad = {
      members: [{ id: 'm1' }, { id: 'm1' }],
      transactions: [],
      loans: [],
      draws: [],
      loanPeriods: [],
      groups: [],
      exitRequests: [],
      sponsorPeriods: [],
      multiplierLocks: [],
      settings: { history: [] }
    };
    const r = sandbox.validateUndoSnapshot(bad);
    assert(r && r.ok === false, 'شناسه تکراری عضو باید رد شود');
    ok('validateUndoSnapshot: رد شناسه تکراری عضو');
  } catch (e) {
    fail('validateUndoSnapshot dupe member', e);
  }

  try {
    const badTx = {
      members: [{ id: 'm1', accountNumber: '1001' }],
      transactions: [{ id: 't1', memberId: 'ghost' }],
      loans: [],
      draws: [],
      loanPeriods: [],
      groups: [],
      exitRequests: [],
      sponsorPeriods: [],
      multiplierLocks: [],
      settings: { history: [] }
    };
    const r = sandbox.validateUndoSnapshot(badTx);
    assert(r && r.ok === false, 'ارجاع تراکنش به عضو ناموجود باید رد شود');
    ok('validateUndoSnapshot: رد ارجاع تراکنش نامعتبر');
  } catch (e) {
    fail('validateUndoSnapshot bad tx ref', e);
  }

  // --- validateImportedState ---
  try {
    const good = {
      members: [{ id: 'm1', accountNumber: '1001' }],
      transactions: [{ id: 't1', memberId: 'm1' }],
      loans: [{ id: 'l1', memberId: 'm1' }],
      loanPeriods: [],
      groups: [],
      draws: [],
      exitRequests: [],
      sponsorPeriods: [],
      multiplierLocks: []
    };
    const err = sandbox.validateImportedState(good);
    assert(err === '', 'import معتبر نباید خطا بدهد: ' + err);
    ok('validateImportedState: فایل معتبر');
  } catch (e) {
    fail('validateImportedState good', e);
  }

  try {
    const bad = {
      members: [{ id: 'm1', accountNumber: '1001' }],
      transactions: [{ id: 't1', memberId: 'nope' }],
      loans: [],
      loanPeriods: [],
      groups: [],
      draws: [],
      exitRequests: [],
      sponsorPeriods: [],
      multiplierLocks: []
    };
    const err = sandbox.validateImportedState(bad);
    assert(err && err.length > 0, 'import نامعتبر باید خطا بدهد');
    ok('validateImportedState: رد تراکنش یتیم');
  } catch (e) {
    fail('validateImportedState orphan tx', e);
  }

  try {
    const badAcc = {
      members: [
        { id: 'm1', accountNumber: '1001' },
        { id: 'm2', accountNumber: '1001' }
      ],
      transactions: [],
      loans: [],
      loanPeriods: [],
      groups: [],
      draws: [],
      exitRequests: [],
      sponsorPeriods: [],
      multiplierLocks: []
    };
    const err = sandbox.validateImportedState(badAcc);
    assert(err && /حساب/.test(err), 'شماره حساب تکراری باید رد شود');
    ok('validateImportedState: رد شماره حساب تکراری');
  } catch (e) {
    fail('validateImportedState dupe account', e);
  }

  // --- stmtCumPts (capital/savings chart data) ---
  try {
    const pts = sandbox.stmtCumPts([
      { d: '2024-01-02', v: 100 },
      { d: '2024-01-01', v: 50 },
      { d: '2024-01-02', v: 25 }
    ]);
    assert(pts.length === 2, 'باید ۲ نقطه بعد از ادغام هم‌روز باشد');
    assert(pts[0].d === '2024-01-01' && pts[0].b === 50, 'نقطه اول');
    assert(pts[1].d === '2024-01-02' && pts[1].b === 175, 'نقطه دوم تجمعی');
    ok('stmtCumPts: مرتب‌سازی و ادغام روزانه');
  } catch (e) {
    fail('stmtCumPts', e);
  }

  // --- fingerprints / beginMutationSnapshot ---
  try {
    const a = { members: [{ id: '1', z: 1, a: 2 }], settings: { name: 'x' }, rev: 9, schemaVersion: 2 };
    const b = { settings: { name: 'x' }, members: [{ a: 2, z: 1, id: '1' }], rev: 100, schemaVersion: 2 };
    // need array fields for business fingerprint
    for (const k of sandbox.UNDO_ARRAY_FIELDS) {
      if (a[k] === undefined) a[k] = [];
      if (b[k] === undefined) b[k] = [];
    }
    a.members = [{ id: '1', z: 1, a: 2 }];
    b.members = [{ a: 2, z: 1, id: '1' }];
    const fa = sandbox.undoFingerprint(a);
    const fb = sandbox.undoFingerprint(b);
    assert(fa && fa === fb, 'اثرانگشت باید به ترتیب کلید حساس نباشد');
    ok('undoFingerprint: پایداری نسبت به ترتیب کلید و rev');
  } catch (e) {
    fail('undoFingerprint', e);
  }

  try {
    sandbox.S = { hello: 1 };
    sandbox.lastWrittenJSON = null;
    sandbox.beginMutationSnapshot();
    assert(typeof sandbox.lastWrittenJSON === 'string' && sandbox.lastWrittenJSON.includes('hello'), 'باید lastWrittenJSON پر شود');
    ok('beginMutationSnapshot: پر کردن lastWrittenJSON خالی');
  } catch (e) {
    fail('beginMutationSnapshot', e);
  }

  try {
    const sum = sandbox.summarizeFundState({
      members: [
        { id: '1', status: 'active' },
        { id: '2', status: 'exited' }
      ],
      transactions: [{ id: 't', date: '2024-06-01' }],
      loans: [{ id: 'l', status: 'active', paidOut: true }],
      draws: [],
      loanPeriods: [],
      groups: [],
      exitRequests: [],
      settings: { name: 'تست', fundStartISO: '2024-01-01' },
      schemaVersion: 2
    });
    assert(sum.members === 2 && sum.active === 1 && sum.exited === 1, 'شمارش اعضا');
    assert(sum.transactions === 1 && sum.name === 'تست', 'تراکنش و نام');
    ok('summarizeFundState: خلاصه پیش‌نمایش بازیابی');
  } catch (e) {
    fail('summarizeFundState', e);
  }
}

/* ───────────────────── 4) Simulated mutation contract ───────────────────── */
async function testMutationContract(scripts) {
  section('قرارداد mutation (شبیه‌سازی persist سبک)');
  const main = scripts.map(s => s.body).join('\n');

  // Lightweight mock of CAS-style persist used by app paths
  const calls = [];
  const repo = {
    async commitAtomic(input) {
      calls.push(input);
      if (input.expectedMainRaw !== repo._main) {
        const err = new Error('CAS');
        err.code = 'E_CAS_CONFLICT';
        throw err;
      }
      repo._main = input.mainRaw;
      repo._undo = input.undoRaw;
      return true;
    },
    _main: null,
    _undo: '[]'
  };

  try {
    const before = JSON.stringify({
      members: [],
      transactions: [],
      loans: [],
      draws: [],
      loanPeriods: [],
      groups: [],
      exitRequests: [],
      sponsorPeriods: [],
      multiplierLocks: [],
      settings: { history: [] },
      rev: 1,
      schemaVersion: 2
    });
    repo._main = before;
    const afterObj = JSON.parse(before);
    afterObj.members.push({ id: 'm1', accountNumber: '1001', status: 'active' });
    afterObj.rev = 2;
    const mainRaw = JSON.stringify(afterObj);
    const undoRaw = JSON.stringify([before]);
    await repo.commitAtomic({
      expectedMainRaw: before,
      mainRaw,
      backupRaw: before,
      undoRaw,
      undoTransactionRaw: null
    });
    assert(calls.length === 1 && repo._main === mainRaw, 'commit باید main را عوض کند');
    ok('CAS mock: commit موفق با expectedMain درست');
  } catch (e) {
    fail('CAS mock success', e);
  }

  try {
    let threw = false;
    try {
      await repo.commitAtomic({
        expectedMainRaw: 'stale',
        mainRaw: '{}',
        backupRaw: 'stale',
        undoRaw: '[]',
        undoTransactionRaw: null
      });
    } catch (e) {
      threw = e.code === 'E_CAS_CONFLICT';
    }
    assert(threw, 'باید CAS conflict بدهد');
    ok('CAS mock: تشخیص conflict');
  } catch (e) {
    fail('CAS mock conflict', e);
  }

  // Structural: import path must call validateImportedState before assign
  try {
    const idxVal = main.indexOf('validateImportedState(candidate)');
    const idxAssign = main.indexOf('S = candidate');
    assert(idxVal > 0 && idxAssign > idxVal, 'validateImportedState باید قبل از S = candidate باشد');
    ok('import: اعتبارسنجی قبل از جایگزینی S');
  } catch (e) {
    fail('import order', e);
  }

  // exit package cancel uses persistEntryMutation
  try {
    const idx = main.indexOf('async function cancelExitPackage');
    const chunk = main.slice(idx, idx + 1500);
    assert(/persistEntryMutation\s*\(/.test(chunk), 'cancelExitPackage باید persist کند');
    ok('exit: cancelExitPackage از persistEntryMutation استفاده می‌کند');
  } catch (e) {
    fail('exit persist', e);
  }

  try {
    const idx = main.indexOf('async function deleteDraw');
    const chunk = main.slice(idx, idx + 3500);
    assert(/persistEntryMutation\s*\(\s*__agBeforeDeleteDraw/.test(chunk), 'deleteDraw باید با snapshot خودش persist کند');
    ok('draw: deleteDraw persist با snapshot اختصاصی');
  } catch (e) {
    fail('deleteDraw persist', e);
  }
}

/* async helper for top-level */
async function main() {
  console.log('آزمون مسیرهای حساس — sandogh');
  console.log('فایل: ' + HTML);
  if (!fs.existsSync(HTML)) {
    console.error('index.html پیدا نشد');
    process.exit(2);
  }
  const html = fs.readFileSync(HTML, 'utf8');
  const scripts = extractScripts(html);
  assert(scripts.length > 0, 'هیچ اسکریپتی یافت نشد');

  testSyntax(scripts);
  testStructure(html, scripts);
  testLogic(scripts);
  await testMutationContract(scripts);

  console.log('\n────────────────────────');
  console.log(`نتیجه: ${passed} موفق، ${failed} ناموفق`);
  if (failures.length) {
    console.log('جزئیات خطا:');
    failures.forEach(f => console.log(' - ' + f.name + ': ' + f.msg));
  }
  process.exit(failed ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(2);
});
