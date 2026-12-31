// --------------------------------------------------------------------------- Windows scheduled tasks for the guides drip
// The queue is data, but data does not drain itself: 27 pages sat past their publishAt because nothing ran
// `guides:release`, and the daily refill never produced a second batch because nobody asked it to. This script
// registers the two tasks that close that loop on a Windows machine.
//
//   node scripts/install-guides-tasks.mjs                    print the plan, change nothing (default)
//   node scripts/install-guides-tasks.mjs --probe            run both commands once with --dry-run, through the
//                                                            same PowerShell wiring the tasks use, show the log,
//                                                            and register+delete two throwaway tasks to prove
//                                                            the trigger XML and the argument vector
//   node scripts/install-guides-tasks.mjs --install          register (replacing any previous version)
//   node scripts/install-guides-tasks.mjs --print            the same PowerShell as pasteable text, unrun
//   node scripts/install-guides-tasks.mjs --status           state, last result, next run, queue depth
//   node scripts/install-guides-tasks.mjs --uninstall        remove them
//   ... [--every 15] [--refill-at 09:20] [--node <path>] [--selftest]
//
// Two choices were made deliberately, and both change what you see on the site:
//
//   * The release task polls on a FIXED interval (15 min); the *pages* keep their random 20-60 min slots.
//     Task Scheduler cannot express "every 15 to 20 minutes", and it does not need to: guides-release promotes
//     only pages whose publishAt has passed, so the jitter that matters lives in data/publish-queue.json — where
//     a human can read and retime it. A 15-minute poll means a page ships within 15 minutes of its slot, never
//     before it.
//   * Neither task pushes, and neither commits. Pushing needs a credential stored somewhere durable, and the
//     task XML under C:\Windows\System32\Tasks is plain text — this project's token lives in one inline URL per
//     push and nowhere else. guides-release only commits as part of --push, so an unattended tick promotes the
//     page in the ledger, the queue, the registry and dist/, and then waits for a human. That waiting costs
//     nothing in signal: a released page carries its publishedAt/updatedAt in its JSON-LD, its visible update
//     line and its sitemap <lastmod> from the moment it was promoted, not from the moment the deploy ran.
//
// Nothing here writes a machine path into the repo: ROOT comes from this file's own location and the node
// binary from the process running it, so a different checkout needs no edits. The task definition itself is
// only ever printed or handed to the OS.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT } from './lib-node.mjs';

const argv = process.argv.slice(2);
const flag = n => argv.includes('--' + n);
const opt = (n, d = null) => {
  const i = argv.lastIndexOf('--' + n);
  const j = argv.findLastIndex(a => a.startsWith(`--${n}=`));
  if (j > i) return argv[j].slice(n.length + 3) || d;
  if (i >= 0) { const v = argv[i + 1]; if (v && !v.startsWith('--')) return v; }
  return d;
};

const NODE = opt('node') || process.execPath;
const EVERY = Number(opt('every', '15'));
const REFILL_AT = opt('refill-at', '09:20');
const LOG = join(ROOT, 'data', 'guides-tasks.log');   // gitignored by the *.log rule, never by a new line
const TASKS = [
  { name: 'ClearLight Guides Release', script: join(ROOT, 'scripts', 'guides-release.mjs'),
    args: ['--due-only', '--limit', '1'], kind: 'every' },
  { name: 'ClearLight Guides Daily Refill', script: join(ROOT, 'scripts', 'build-guides.mjs'),
    args: ['--refill', '--count', '10', '--threshold', '10'], kind: 'daily' }
];
// A build + delivery gate can take a couple of minutes; the cap has to be long enough that a slow machine is
// not called dead, and short enough that a wedged run does not block the drip for a day.
// -ExecutionTimeLimit is a [TimeSpan], so it takes an object, not the PT1H the XML ends up showing.
const RUN_HOURS = 1;
const FOREVER_DAYS = 3650;                            // repetition horizon: the site is not dying this year

function die(msg) { console.error('\n  FATAL ' + msg + '\n'); process.exit(1); }

// --------------------------------------------------------------------------- the command the task runs
// PowerShell quoting rules: a single-quoted literal takes everything literally except a doubled quote, and
// paths here contain spaces and non-ASCII characters that cmd.exe would mangle through a .cmd file. So one
// quoted string per element, and the whole verb lives in a -Command block the task stores verbatim.
const psq = s => `'${String(s).replace(/'/g, "''")}'`;
// Out-File -Encoding utf8 rather than *>>: PowerShell 5.1's default redirect writes UTF-16LE, and a log that
// reads as "r e v i e w" when the operator opens it in an editor is worse than no log. 2>&1 keeps the failure
// text in the same stream, which is the only reason anyone opens this file.
// Setting [Console]::OutputEncoding is the other half: PowerShell 5.1 decodes a native command's stdout with
// the console codepage, so on a cp936 box our UTF-8 output arrives as "鈺?" garbage before it ever reaches the
// file. The try/catch is because the assignment throws when the host has no console to reconfigure.
export function psBody(t, extra = []) {
  return `try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }; ` +
    `& ${psq(NODE)} ${psq(t.script)} ${[...t.args, ...extra].map(a => psq(a)).join(' ')} 2>&1 | Out-File -FilePath ${psq(t.log || LOG)} -Append -Encoding utf8`;
}

// --------------------------------------------------------------------------- pure parts, pinned by --selftest
// The trigger XML is the piece that silently degrades: a -Once trigger whose Repetition interval never got set
// becomes a task that runs exactly once and reports success forever.
export function judgeTask({ every, refillAt }) {
  if (!Number.isInteger(every) || every < 5 || every > 59) return `--every must be a whole number of minutes from 5 to 59 (a poll longer than the 20-min floor of the slot window starts shipping pages late), got "${every}"`;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(refillAt)) return `--refill-at must look like 09:20 in 24-hour local time, got "${refillAt}"`;
  return null;
}
// The two shapes that silently produce a task that never runs, so they are built here and pinned by --selftest:
//
//   * Repetition is a nested CIM property that is $null on a fresh trigger — assigning
//     "$tr.Repetition.Interval" throws "property not found". The -RepetitionInterval / -RepetitionDuration
//     parameters are what actually reach the XML.
//   * New-ScheduledTaskAction -Argument is [String] on PowerShell 5.1, not [String[]]; a comma list fails the
//     parameter binding, and a bare joined string would arrive as one argv entry.
export function triggerLine({ kind, every, refillAt, start = '(Get-Date).AddMinutes(1)', foreverDays = FOREVER_DAYS }) {
  if (kind !== 'every') return `$tr = New-ScheduledTaskTrigger -Daily -At '${refillAt}'`;
  return `$tr = New-ScheduledTaskTrigger -Once -At ${start} ` +
    `-RepetitionInterval (New-TimeSpan -Minutes ${every}) -RepetitionDuration (New-TimeSpan -Days ${foreverDays})`;
}
// One command line for the task XML, with the PowerShell verb inside a single double-quoted token so the
// native parser hands powershell.exe exactly one -Command argument. Characters that would not survive that
// trip are refused rather than quietly mangled.
export function actionLine(body) {
  const unsafe = [...body].find(ch => ch === '"' || ch === '$' || ch === '`');
  if (unsafe) return { error: `the task command contains ${JSON.stringify(unsafe)} — Task Scheduler passes -Argument as a raw command line, where that character changes meaning. Keep the body to single-quoted paths.` };
  return { line: `$ac = New-ScheduledTaskAction -Execute ${psq('powershell.exe')} -Argument ${psq(`-NoProfile -WindowStyle Hidden -Command "${body}"`)}` };
}

// --------------------------------------------------------------------------- the OS calls
function runPS(command) {
  // The encoding line first, so a PowerShell error message from a non-UTF8 console still arrives readable —
  // an unreadable failure is exactly what this function exists to report.
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }; ${command}`],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 8 << 20 });
  return { ok: r.status === 0, code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}
const tailOf = (s, n = 4) => s.trim().split(/\r?\n/).filter(Boolean).slice(-n);

function installLines(t) {
  // A throwaway probe task is armed for tomorrow so reading its XML cannot publish a page on the way past.
  const trig = triggerLine({ kind: t.kind, every: EVERY, refillAt: REFILL_AT, start: t.startAt });
  const act = actionLine(`& { ${psBody(t)} }`);
  if (act.error) die(act.error);
  return [
    `$ErrorActionPreference='Stop'`,
    `Unregister-ScheduledTask -TaskName ${psq(t.name)} -Confirm:$false -ErrorAction SilentlyContinue`,
    // The account is read at run time, never written into this file: a committed task definition with a machine
    // user name would be wrong on the next checkout, and quoting the expression would register an account
    // literally named "[Environment]::UserName".
    `$who = [Environment]::UserName`,
    trig,
    act.line,
    `$st = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours ${RUN_HOURS})`,
    // -User with no -Password is what keeps this credential-free: Register-ScheduledTask then binds the task to
    // the interactive session, and there is no -LogonType parameter on 5.1 to ask for anything else. The task XML
    // is plain text under C:\Windows\System32\Tasks, so a stored password would be a plaintext secret on disk.
    `Register-ScheduledTask -TaskName ${psq(t.name)} -Action $ac -Trigger $tr -Settings $st -User $who -Description ${psq(`ClearLight guides ${t.kind === 'every' ? `release: one due page every ${EVERY} min` : `refill: claim 10 routes daily at ${REFILL_AT}`} (scripts/install-guides-tasks.mjs)`)} | Out-Null`,
    `Write-Output ${psq('registered ' + t.name)}`
  ];
}
const buildInstallPS = t => installLines(t).join('; ');

function printScript() {
  console.log('# ClearLight guides — the two scheduled tasks, as PowerShell you can paste into a normal prompt.');
  console.log('# (Registration needs no elevation: the tasks bind to the interactive session.)');
  console.log('# Generated by scripts/install-guides-tasks.mjs, so it matches --install exactly.');
  console.log(`# repo ${ROOT}`);
  console.log(`# node ${NODE}`);
  console.log(`# release every ${EVERY} min · refill daily at ${REFILL_AT} local · each run capped at ${RUN_HOURS} h · log ${LOG}`);
  console.log('# Neither task pushes nor commits — see the header. The push stays a one-time inline URL.');
  console.log('');
  for (const t of TASKS) {
    console.log(`# ---- ${t.name}: ${t.kind === 'every' ? `one due page every ${EVERY} minutes` : `claim 10 routes once a day at ${REFILL_AT}`} ----`);
    for (const l of installLines(t)) console.log(l);
    console.log('');
  }
}

function printPlan() {
  console.log(`\nClearLight guides — two scheduled tasks (nothing has been changed yet)\n`);
  console.log(`  repo          ${ROOT}`);
  console.log(`  node          ${NODE}`);
  console.log(`  log           ${LOG}   appended by the task; *.log is already gitignored`);
  for (const t of TASKS) {
    console.log(`\n  ${t.name}`);
    console.log(`    trigger     ${t.kind === 'every' ? `once now, then every ${EVERY} minutes for ${FOREVER_DAYS} days` : `daily at ${REFILL_AT}, machine local`}`);
    console.log(`    runs        node ${t.script.split(/[\\/]/).pop()} ${t.args.join(' ')}`);
    console.log(`    policy      runs on battery, is not stopped by battery, starts when available, never two at once, ${RUN_HOURS} h cap`);
  }
  console.log(`\n  push          not part of either task, and neither one commits: a task would need the token stored`);
  console.log(`                in its XML. Push stays a one-time inline URL; page dates are stamped at promotion,`);
  console.log(`                so a push a day later publishes the same dates for the pages it carries.`);
  console.log(`  overlap       a claiming pass waits on data/guides-release.lock (15 min TTL), so the two tasks`);
  console.log(`                cannot write the ledger over each other. A dead release's lock expires on its own.`);
  console.log(`\n  check wiring  node scripts/install-guides-tasks.mjs --probe      (dry-runs + a throwaway register)`);
  console.log(`  install       node scripts/install-guides-tasks.mjs --install`);
  console.log(`  or paste it   node scripts/install-guides-tasks.mjs --print      (the PowerShell, unrun)`);
  console.log(`  undo          node scripts/install-guides-tasks.mjs --uninstall\n`);
}

function probe() {
  mkdirSync(join(ROOT, 'data'), { recursive: true });
  console.log(`\n  probing the task wiring with --dry-run (no state is written by either script)\n`);
  let bad = 0;
  for (const t of TASKS) {
    const before = existsSync(LOG) ? readFileSync(LOG, 'utf8').length : 0;
    const r = runPS(`& { ${psBody(t, ['--dry-run'])} }`);
    // The child's output goes to the file, not to this terminal, so the honest "did the wiring work" answer is
    // the lines this run appended — which also proves the log is readable UTF-8 rather than mojibake.
    const fresh = existsSync(LOG) ? readFileSync(LOG, 'utf8').slice(before) : '';
    if (!r.ok) bad++;
    console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${t.name.padEnd(30)} exit ${r.code}  ${(tailOf(fresh, 1)[0] || '(nothing appended to the log)').slice(0, 110)}`);
  }
  console.log(`\n  log ${LOG} tail:`);
  for (const l of existsSync(LOG) ? tailOf(readFileSync(LOG, 'utf8'), 4) : ['(empty)']) console.log('    ' + l.slice(0, 150));
  console.log(`\n  ${bad ? bad + ' command(s) failed — fix that before installing.' : 'both commands run through the same quoting the tasks will use.'}`);
  if (!registerProbe()) bad++;
  console.log(`  ${bad ? 'do not install until the lines above read ok.' : '--probe is green: node scripts/install-guides-tasks.mjs --install is safe to run, and --status checks it after.'}\n`);
  if (bad) process.exitCode = 1;
}

// The part --probe cannot reach: whether Register-ScheduledTask accepts this exact definition (it needs no
// elevation, but it can fail on policy), whether the repetition survives into the XML as PT15M/P3650D, and
// whether the -Argument vector arrives as separate argv entries. It registers two throwaway tasks — one per
// trigger kind — runs each once on a script that only appends a line to a temp log, reads the XML back, and
// deletes them. It never touches the real tasks, the repo, or the queue.
function registerProbe() {
  const dir = join(tmpdir(), 'clearlight-guides-task-probe');
  mkdirSync(dir, { recursive: true });
  const PROBE = [
    { name: 'ClearLight Guides Install Probe (every)', kind: 'every', startAt: '(Get-Date).AddDays(1)' },
    { name: 'ClearLight Guides Install Probe (daily)', kind: 'daily', startAt: '(Get-Date).AddDays(1)' }
  ];
  const noop = join(dir, 'noop.mjs');
  writeFileSync(noop, "console.log('argv ' + JSON.stringify(process.argv.slice(2)));\n");
  const checks = [];
  let bad = 0;
  for (const p of PROBE) {
    const t = { ...p, script: noop, args: ['--alpha', 'one two', '--beta=3'], log: join(dir, `${p.kind}.log`) };
    if (existsSync(t.log)) rmSync(t.log);   // a line left by the previous probe would vouch for nothing
    const reg = runPS(installLines(t).join('; '));
    if (!reg.ok) { bad++; checks.push(`FAIL register ${p.name}:`); for (const l of tailOf(reg.out, 14)) checks.push(`       ${l.slice(0, 150)}`); continue; }
    const xml = runPS(`(Export-ScheduledTask -TaskName ${psq(t.name)} -TaskPath (Get-ScheduledTask -TaskName ${psq(t.name)}).TaskPath)`);
    runPS(`Start-ScheduledTask -TaskName ${psq(t.name)}`);
    let line = '';
    for (let i = 0; i < 24 && !line; i++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      line = existsSync(t.log) ? readFileSync(t.log, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter(Boolean).pop() || '' : '';
    }
    runPS(`Unregister-ScheduledTask -TaskName ${psq(t.name)} -Confirm:$false -ErrorAction SilentlyContinue`);
    const x = xml.out || '';
    const want = p.kind === 'every'
      ? [{ re: /<Interval>PT15M<\/Interval>/, why: 'the poll interval never reached the XML' },
         { re: /<Duration>P3650D<\/Duration>/, why: 'the repetition has no horizon, so Windows stops repeating after 3 days' }]
      : [{ re: /<ScheduleByDay>/, why: 'the daily trigger is not a schedule-by-day trigger' },
         { re: new RegExp(`<Start(Boundary|Time)>[^<]*T${REFILL_AT}:00`), why: `the daily start time is not ${REFILL_AT}` }];
    for (const w of want) if (!w.re.test(x)) { bad++; checks.push(`FAIL ${p.name}: ${w.why}`); }
    if (!/["']one two["']/.test(x)) { bad++; checks.push(`FAIL ${p.name}: "one two" is not quoted in the XML, so one argument arrives as three`) }
    // The evidence, not just the verdict — the fields that decide whether this task ever runs on time.
    const shown = (x.match(/<(Interval|Duration|StartTime|StartBoundary|DaysInterval|ExecutionTimeLimit|MultipleInstancesPolicy|LogonType)>[^<]*<\/\1>/g) || [])
      .map(s => s.replace(/^<([^>]+)>([^<]*)<\/[^>]+>$/, '$1=$2'));
    checks.push(`       XML ${p.kind.padEnd(5)} ` + (shown.join(' · ') || '(nothing readable came back)'));
    // The log line is the proof the whole chain works: the task action ran, node parsed the vector as three
    // arguments, and the redirect wrote something a human can read.
    if (!line.includes('"one two"')) { bad++; checks.push(`FAIL ${p.name}: the run logged ${line.slice(0, 80) || 'nothing in 12s'} — node saw a split argument vector`) }
    else checks.push(`  ok ${p.name.padEnd(42)} ${line.slice(0, 70)}`);
  }
  const gone = runPS(`@(Get-ScheduledTask -TaskName 'ClearLight Guides Install Probe (every)','ClearLight Guides Install Probe (daily)' -ErrorAction SilentlyContinue).Count`);
  checks.push(`  ${gone.out.trim() === '0' ? 'ok' : 'FAIL'} probe tasks removed after the run (left: ${gone.out.trim() || '?'})`);
  if (gone.out.trim() !== '0') bad++;
  console.log(`\n  register probe (throwaway tasks, armed for tomorrow, deleted afterwards):`);
  for (const l of checks) console.log('    ' + l);
  console.log(`  ${bad ? bad + ' problem(s) above — fix the installer before --install.' : 'the task XML and the argument vector are correct; registration needed no elevation.'}\n`);
  return bad === 0;
}

function install() {
  mkdirSync(join(ROOT, 'data'), { recursive: true });
  for (const t of TASKS) {
    const r = runPS(buildInstallPS(t));
    console.log(`  ${r.ok ? 'registered' : 'FAILED    '} ${t.name}${r.ok ? '' : '\n    ' + tailOf(r.out, 5).join('\n    ')}`);
    if (!r.ok) { process.exitCode = 1; return; }
  }
  console.log('');
  status();
}

function status() {
  const names = TASKS.map(t => psq(t.name)).join(',');
  const r = runPS(
    `Get-ScheduledTask -TaskName ${names} -ErrorAction SilentlyContinue | ForEach-Object { $i = $_ | Get-ScheduledTaskInfo; ` +
    `'{0} | {1} | last {2} | result {3} | next {4}' -f $_.TaskName, $_.State, ` +
    `$(if ($i.LastRunTime -and $i.LastRunTime.Year -gt 1999) { $i.LastRunTime.ToString('MM-dd HH:mm') } else { '-' }), ` +
    `$i.LastTaskResult, $(if ($i.NextRunTime -and $i.NextRunTime.Year -gt 1999) { $i.NextRunTime.ToString('MM-dd HH:mm') } else { '-' }) }`);
  const lines = tailOf(r.out, 99);
  console.log('  tasks:');
  if (!lines.length) console.log('    (none registered — node scripts/install-guides-tasks.mjs --install)');
  for (const l of lines) console.log('    ' + l);
  const q = spawnSync(NODE, [join(ROOT, 'scripts', 'guides-queue.mjs')], { encoding: 'utf8', windowsHide: true });
  const head = (q.stdout || '').split(/\r?\n/).find(l => /live \d+ · queued \d+/.test(l));
  const due = (q.stdout || '').match(/(\d+) already past due/);
  console.log(`  queue: ${head ? head.trim() : '(unreadable)'}${due ? `  ·  ${due[1]} past due` : ''}`);
  console.log(`  result 0 = last run succeeded; 267011 = the task has not run yet; anything else = read ${LOG}\n`);
}

function uninstall() {
  for (const t of TASKS) {
    const r = runPS(`Unregister-ScheduledTask -TaskName ${psq(t.name)} -Confirm:$false -ErrorAction SilentlyContinue; Write-Output removed`);
    console.log(`  ${r.ok ? 'removed' : 'FAILED'} ${t.name}`);
    if (!r.ok) process.exitCode = 1;
  }
  console.log('');
}

// --------------------------------------------------------------------------- selftest
function selftest() {
  const cases = []; let pass = 0; const fails = [];
  const t = (name, fn) => { cases.push(name); try { fn(); pass++; } catch (e) { fails.push(`${name}: ${e.message}`); } };
  const need = (cond, msg) => { if (!cond) throw new Error(msg); };
  t('the poll interval is bounded by the slot window it has to serve', () => {
    need(judgeTask({ every: 15, refillAt: '09:20' }) === null, 'the default plan was rejected');
    need(judgeTask({ every: 0, refillAt: '09:20' }) !== null, 'a zero-minute poll passed');
    need(judgeTask({ every: 60, refillAt: '09:20' }) !== null, 'an hourly poll passed, which would ship pages up to an hour late');
    need(judgeTask({ every: 15, refillAt: '9:20' }) !== null, 'a one-digit hour passed — Task Scheduler rejects it');
    need(judgeTask({ every: 15, refillAt: '24:00' }) !== null, 'a 24:00 start time passed');
    need(judgeTask({ every: 7.5, refillAt: '09:20' }) !== null, 'a fractional interval passed');
  });
  t('the trigger and the action reach Task Scheduler in the forms its cmdlets accept', () => {
    const rep = triggerLine({ kind: 'every', every: 15, refillAt: '09:20' });
    need(rep.includes('-RepetitionInterval (New-TimeSpan -Minutes 15)'), 'the interval was not passed as a parameter — a $null Repetition object throws at registration');
    need(rep.includes('-RepetitionDuration (New-TimeSpan -Days 3650)'), 'no repetition horizon, so Windows stops repeating after three days');
    need(!/\.Repetition\./.test(rep), 'the trigger still assigns into $tr.Repetition, which is null on a fresh trigger');
    need(triggerLine({ kind: 'daily', every: 15, refillAt: '09:20' }) === `$tr = New-ScheduledTaskTrigger -Daily -At '09:20'`, 'the daily trigger drifted');
    const a = actionLine(`& { run 'a path' --due-only }`);
    need(a.line.includes(`-Argument '-NoProfile -WindowStyle Hidden -Command "& { run ''a path'' --due-only }"'`), `unexpected action: ${a.line}`);
    need(!/-Argument\s+'[^']*',/.test(a.line), '-Argument was handed a comma list, and on 5.1 that parameter is a single [String]');
    for (const ch of ['"', '$', '`']) {
      const r = actionLine(`& { bad ${ch}char }`);
      need(r.error && /Task Scheduler passes/.test(r.error), `${JSON.stringify(ch)} in the body slipped through unguarded`);
    }
    // -ExecutionTimeLimit is a [TimeSpan] too, so the XML's own PT1H string is not what the cmdlet takes.
    const set = installLines(TASKS[0]).find(l => l.startsWith('$st ='));
    need(set.includes('-ExecutionTimeLimit (New-TimeSpan -Hours 1)'), `the run cap is not a TimeSpan: ${set}`);
    need(!/'PT\d/.test(set), 'an ISO-8601 string was passed where a TimeSpan is required');
  });
  t('the task command survives spaces, non-ASCII paths and single quotes', () => {
    const body = psBody(TASKS[0]);
    need(body.includes(`& '${NODE}' '${TASKS[0].script}' '--due-only' '--limit' '1' 2>&1 | Out-File -FilePath '${LOG}' -Append -Encoding utf8`), `unexpected body: ${body}`);
    need(body.includes('[Console]::OutputEncoding = [Text.Encoding]::UTF8'), 'the console codepage is left alone, and a cp936 machine writes mojibake into the log');
    const q = psBody({ script: "C:\\a'b\\x.mjs", args: [] });
    need(q.includes(`'C:\\a''b\\x.mjs'`), 'a single quote in a path was not doubled, which would break the command');
    need(psBody({ script: 's.mjs', args: ['--name', 'one two'] }).includes(`'--name' 'one two'`), 'a bare argument with a space was emitted — the task would hand node three argv entries');
  });
  t('the task runs as the logged-in account and stores no credential', () => {
    const lines = installLines(TASKS[0]);
    const reg = lines.find(l => l.startsWith('Register-ScheduledTask'));
    need(reg.includes('-User $who'), 'the account is not the read-at-run-time variable, so it is either a literal or a machine user name');
    need(!/-LogonType/.test(reg), 'there is no -LogonType parameter on Register-ScheduledTask in 5.1 — registration fails outright');
    need(!/-Password/.test(lines.join(' ')), 'a password reached the task definition, which is a plaintext secret in C:\\Windows\\System32\\Tasks');
    need(lines.some(l => l === '$who = [Environment]::UserName'), 'the account variable was never set');
    // The action line has to carry absolute paths (Task Scheduler has no cwd), but the description is the one
    // field a human reads, so it stays repo-relative — and nothing here is ever written back into the repo.
    need(reg.includes('(scripts/install-guides-tasks.mjs)') && !reg.includes(ROOT), 'the register line put a machine path where a relative one reads better');
  });
  const bad = fails.length;
  for (const f of fails) console.log('  FAIL ' + f);
  console.log(`\n  installer selftest ${bad ? 'FAIL' : 'ok'} — ${pass}/${pass + bad} case(s):`);
  for (const s of cases) console.log('    · ' + s);
  console.log('');
  return bad === 0;
}

if (flag('selftest')) process.exit(selftest() ? 0 : 1);
if (!existsSync(NODE)) die(`node binary "${NODE}" does not exist — pass --node <path>.`);
for (const t of TASKS) if (!existsSync(t.script)) die(`${t.script} is missing — run me from inside the ClearLight repo.`);
const bad = judgeTask({ every: EVERY, refillAt: REFILL_AT });
if (bad) die(bad);

if (flag('status')) status();
else if (flag('probe')) probe();
else if (flag('install')) install();
else if (flag('uninstall')) uninstall();
else if (flag('print')) printScript();
else printPlan();
