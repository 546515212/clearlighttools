#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Release ONE due guide page from data/publish-queue.json.
//
// This is the only command that turns a claimed page into a built page. Run it from a scheduler every few
// minutes; it looks at the clock, and if nothing has reached its publishAt it prints one line and exits.
// It never sleeps, never waits, and never releases two pages at once (default --due-only --limit 1), which
// is how the 20-60 minute drip survives a laptop that was asleep, a cron that fired twice, or a batch of
// forty rows booked in the same second.
//
//   npm run guides:release                          one due page, build + verify, no push
//   npm run guides:release -- --dry-run             what the next release would do, write nothing
//   npm run guides:release -- --limit 3             catch up on three due pages, still one slot apart
//   npm run guides:release -- --group compress-pdf-200kb   every booked locale of one route at once
//   npm run guides:release -- --next                publish the next scheduled page even if it is early
//   npm run guides:release -- --push                commit + push (needs GUIDES_PUSH_TOKEN for this run only)
//   node scripts/guides-release.mjs --selftest      prove the guards with sabotage cases
//
// "--due-only --limit 1" is the default behaviour, so passing --due-only explicitly changes nothing;
// --next is the only way to release ahead of the schedule and it refuses to combine with --due-only.
//
// Safety properties, all enforced below rather than in a comment:
//   * data/guides-release.lock — a second concurrent run reports the lock and leaves; a lock older than
//     15 minutes is treated as a crashed run and taken over.
//   * a page is only released when its _map.json route is "ready", its tool id still exists, the locale
//     copy is present, and (for non-default locales) the route's default-locale row is already live, because
//     x-default points at /en/ and an alternate that 404s is worse than a short hreflang list.
//   * the three state files are written, then `node build.mjs` + the guides gate + the internal-link gate
//     run against the result. If any of them fails, all three files are restored byte-for-byte and rebuilt,
//     so a bad release cannot leave dist/ ahead of the ledger.
//   * the push token is read from the environment for one invocation, masked in every line of output, and
//     never written to .git/config, the queue, the ledger or memory. The repo has no remote by design.
// ---------------------------------------------------------------------------
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT } from './lib-node.mjs';
import {
  GAP, LEDGER, LOCK, LOCK_TTL, QUEUE, REGISTRY, SITE_LOCALES, SITE_BASE, TOOL_IDS, DEFAULT_LOCALE, GuideError,
  buildRegistry, dueItems, failExit, isoSec, loadCopy, loadLedger, loadMap, loadQueue, qfail, randGap, saveLedger,
  saveQueue, saveRegistry, today
} from './build-guides.mjs';

const argv = process.argv.slice(2);
const opt = (n, d = null) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const flag = n => argv.includes('--' + n);

const REPO = '546515212/clearlighttools';
// LOCK_TTL comes from build-guides (15 min): the same window decides when a crashed release stops holding
// the lock, when this script replaces the file, and when a claiming refill is allowed to write anyway.
// repo-relative, so "src/data/guides.json" never prints as the misleading "data/guides.json"
const rel = p => { const s = String(p).replace(/\\/g, '/'); const r = ROOT.replace(/\\/g, '/'); return s.startsWith(r + '/') ? s.slice(r.length + 1) : s; };
const hhmm = ms => ms < 60000 ? `${Math.round(ms / 1000)}s` : ms < 3600000 ? `${Math.round(ms / 60000)}m` : `${(ms / 3600000).toFixed(1)}h`;
const stamp = iso => `${String(iso).slice(0, 10)} ${String(iso).slice(11, 16)}Z`;

// --------------------------------------------------------------------------- lock
function takeLock(path = LOCK) {
  mkdirSync(join(ROOT, 'data'), { recursive: true });
  if (existsSync(path)) {
    let info = null;
    try { info = JSON.parse(readFileSync(path, 'utf8')); } catch { info = { unparsable: true }; }
    const at = info && info.at ? Date.parse(info.at) : statSync(path).mtimeMs;
    const age = Date.now() - (Number.isNaN(at) ? 0 : at);
    if (age < LOCK_TTL) return { held: true, age, info };
    console.log(`  note: replacing a stale lock (pid ${info?.pid || '?'}, ${hhmm(age)} old) — a previous release did not finish`);
  }
  writeFileSync(path, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), cmd: 'guides-release' }, null, 2), 'utf8');
  return { held: false };
}
function dropLock(path = LOCK) {
  try {
    const i = JSON.parse(readFileSync(path, 'utf8'));
    if (i.pid === process.pid) rmSync(path, { force: true });
  } catch { /* already gone */ }
}

// --------------------------------------------------------------------------- selection
// reason codes are printed verbatim in the report, because "nothing was released" must say why.
function blocked(item, { ledger, map, copy, isLive }) {
  const e = ledger.entries[item.key];
  if (!e) return 'no ledger row (the queue and the ledger disagree — run: npm run guides:queue)';
  if (e.status !== 'queued') return `ledger status is "${e.status || 'live'}", not queued`;
  if ((item.status || 'queued') !== 'queued') return `queue item status is "${item.status}"`;
  const m = map.routes[item.route];
  if (!m) return 'route is not in src/data/guides/_map.json';
  if (m.status !== 'ready') return `route is "${m.status}" in the audit${m.why ? `: ${m.why}` : ''}`;
  if (!TOOL_IDS.has(m.tool)) return `mapped tool "${m.tool}" no longer exists in src/data/tools.json`;
  if (!copy[item.lang]?.docs?.[item.route]) return `src/data/guides/${item.lang}.json has no copy for ${item.route}`;
  if (!SITE_LOCALES.includes(item.lang)) return `${item.lang} is not a locale config/site.json builds`;
  if (item.lang !== DEFAULT_LOCALE && !isLive(`${item.route}|${DEFAULT_LOCALE}`)) {
    return `waits for ${item.route}|${DEFAULT_LOCALE}: x-default points at /${DEFAULT_LOCALE}/`;
  }
  return null;
}
// data/publish-queue.json keeps a released page as a status:"live" record (its slot, publishedAt and
// updatedAt), so the file is both the waiting list and the release log. Every scheduling decision below
// is about what is still waiting, which is why ordered() is queued-only.
const isQueued = i => (i.status || 'queued') === 'queued';
function ordered(q) { return q.items.filter(isQueued).sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt)); }
const liveLog = q => q.items.filter(i => i.status === 'live');

// --------------------------------------------------------------------------- sitemap time signals
// "<loc>" -> "<lastmod>" (null when the entry carries no date). The release run diffs this map before and
// after the build: a drip must move exactly the dates of the page(s) it published, and nothing else on the
// site may acquire or change a date because a build happened to run today.
const SM = () => join(ROOT, 'dist', 'sitemap.xml');
function sitemapDates(p = SM()) {
  if (!existsSync(p)) return null;
  const out = new Map();
  for (const blk of String(readFileSync(p, 'utf8')).matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const loc = (blk[1].match(/<loc>([^<]+)<\/loc>/) || [])[1];
    if (!loc) continue;
    out.set(loc, (blk[1].match(/<lastmod>([^<]*)<\/lastmod>/) || [])[1] || null);
  }
  return out;
}
function dateDelta(before, after) {
  const r = { changed: [], gained: [], lost: [], newLoc: [], goneLoc: [] };
  if (!before || !after) return r;
  for (const [loc, lm] of after) {
    if (!before.has(loc)) { r.newLoc.push(loc); continue; }
    const b = before.get(loc);
    if (b === lm) continue;
    if (b === null) r.gained.push(loc); else if (lm === null) r.lost.push(loc); else r.changed.push(loc);
  }
  for (const loc of before.keys()) if (!after.has(loc)) r.goneLoc.push(loc);
  return r;
}

// --------------------------------------------------------------------------- the release
// `at` is the release instant. Production calls it without the argument (the clock), but the selftest has to
// pin it: promoting off a fixture dated in the past while re-anchoring the follower against the real wall
// clock made that test pass on one day and fail the next, which is a broken assertion, not a broken release.
function promote(item, { ledger, q, at = Date.now() }) {
  const e = ledger.entries[item.key];
  const atMs = new Date(at).getTime();
  if (Number.isNaN(atMs)) qfail(`promote got release instant "${at}", which is not a time — refusing to stamp a guide with an invented date`);
  const stamp = isoSec(atMs);
  e.status = 'live';
  // publishedAt is written once, ever. updatedAt starts as the same instant and only moves when the copy
  // hash moves — so a release run cannot re-date a page it did not change.
  e.publishedAt = e.publishedAt || stamp;
  e.updatedAt = stamp;
  item.publishedAt = e.publishedAt;
  item.updatedAt = e.updatedAt;
  item.status = 'live';   // the slot stays in the file as the release log for that page (see _note)
  // The next booked page keeps its distance from THIS release, not from the slot written days ago: if a
  // scheduler ran late and two items are due, the follower is pushed a fresh 20-60 min from now instead of
  // publishing five minutes after its sibling.
  const next = ordered(q)[0];          // this item is already flipped to "live", so it cannot book itself out
  let pushed = null;
  if (next) {
    const floor = atMs + GAP.min * 60000;
    if (Date.parse(next.publishAt) < floor) {
      const before = next.publishAt;
      next.intervalMin = randGap();
      next.publishAt = isoSec(atMs + next.intervalMin * 60000);
      pushed = { key: next.key, before, after: next.publishAt, gap: next.intervalMin };
    }
  }
  return pushed;
}
function runBuild(label, args) {
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (r.error) return { ok: false, out: String(r.error.message), code: 1 };
  return { ok: r.status === 0, out, code: r.status };
}
function tail(out, n = 6) {
  return out.trimEnd().split(/\r?\n/).filter(Boolean).slice(-n).join('\n    ');
}
// A commit is only ever made for files this repo tracks plus the queue state; test-files/ output and the
// workbook stay out of it, so the public repo cannot pick up a local artefact by accident.
function git(args, tok = null) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  const mask = s => (tok ? String(s).split(tok).join('‹clearlight-push›') : String(s));
  return { ok: r.status === 0, out: mask(`${r.stdout || ''}${r.stderr || ''}`), code: r.status };
}

// --------------------------------------------------------------------------- selftest
// Same rule as the rest of the pipeline: every guard is paired with the sabotage that must trip it, so a
// guard that stopped working shows up here instead of shipping a page that 404s its own hreflang.
function selftest() {
  const now = Date.parse('2026-12-29T00:00:00.000Z');
  let pass = 0; const fails = [];
  const t = (name, fn) => { try { fn(); pass++; } catch (e) { fails.push(`${name}: ${e.message}`); } };
  const need = (c, m) => { if (!c) throw new Error(m); };
  const item = (lang, over = {}) => ({
    key: `r|${lang}`, route: 'r', lang, tool: 'merge-pdf', priority: 'P0',
    guide_url: `/${lang}/guides/r/`, status: 'queued', publishAt: new Date(now).toISOString(), ...over
  });
  const ctx = (over = {}) => ({
    ledger: { entries: {
      'r|en': { status: 'queued', route: 'r', lang: 'en' },
      'r|de': { status: 'queued', route: 'r', lang: 'de' }
    } },
    map: { routes: { r: { status: 'ready', tool: 'merge-pdf', cat: 'pdf' } } },
    copy: Object.fromEntries(SITE_LOCALES.map(l => [l, { ui: {}, docs: { r: { title: 'x' } } }])),
    isLive: () => false,
    ...over
  });

  t('a locale may not release before the route default, which x-default points at', () => {
    const c = ctx();
    need(!blocked(item('en'), c), `en was refused: ${blocked(item('en'), c)}`);
    const why = blocked(item('de'), c);
    need(why && /x-default/.test(why), `de released while en was still queued (reason: ${why})`);
    c.isLive = k => k === 'r|en';
    need(!blocked(item('de'), c), `de was still refused after en went live: ${blocked(item('de'), c)}`);
  });
  t('every broken dependency is refused with its own reason', () => {
    const cases = [
      [() => ctx({ map: { routes: {} } }), /not in src\/data\/guides\/_map\.json/, 'an unaudited route'],
      [() => ctx({ map: { routes: { r: { status: 'blocked', why: 'no tool does this' } } } }), /"blocked"/, 'a route the audit blocked'],
      [() => ctx({ map: { routes: { r: { status: 'ready', tool: 'gone-tool', cat: 'pdf' } } } }), /no longer exists/, 'a tool id that was renamed away'],
      [() => ctx({ copy: { en: { ui: {}, docs: {} } } }), /has no copy/, 'missing copy'],
      [() => ctx({ ledger: { entries: { 'r|en': { status: 'live', route: 'r', lang: 'en' } } } }), /status is "live"/, 'a row the ledger already published'],
      [() => ctx({ ledger: { entries: {} } }), /no ledger row/, 'a queue item with no ledger row'],
    ];
    for (const [mk, re, what] of cases) {
      const why = blocked(item('en'), mk());
      need(why && re.test(why), `${what} was not refused with the expected reason (got: ${why})`);
    }
    // and a locale config/site.json does not build is refused too, even if every other dependency is fine
    const xx = ctx();
    xx.ledger.entries['r|xx'] = { status: 'queued', route: 'r', lang: 'xx' };
    xx.copy.xx = { ui: {}, docs: { r: { title: 'x' } } };
    const why2 = blocked({ key: 'r|xx', route: 'r', lang: 'xx', status: 'queued', publishAt: new Date(now).toISOString() }, xx);
    need(why2 && /not a locale config\/site\.json builds/.test(why2), `an unbuilt locale slipped through: ${why2}`);
  });
  t('promote publishes one page, stamps both dates and keeps the next one at a real distance', () => {
    const c = ctx();
    const q = { items: [
      item('en', { publishAt: new Date(now).toISOString() }),
      item('de', { publishAt: new Date(now + 5 * 60000).toISOString(), intervalMin: 5 }),
      { key: 'other|en', route: 'other', lang: 'en', status: 'queued', publishAt: new Date(now + 10 * 3600000).toISOString(), intervalMin: 40 }
    ] };
    const pushed = promote(q.items[0], { ledger: c.ledger, q, at: now });
    const row = c.ledger.entries['r|en'];
    need(row.status === 'live', 'the ledger row did not become live');
    need(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(row.publishedAt || ''), `publishedAt "${row.publishedAt}" is not a second-precision ISO stamp`);
    need(row.publishedAt === isoSec(now), `publishedAt ${row.publishedAt} ignored the pinned release instant (isoSec(now) = ${isoSec(now)})`);
    need(row.publishedAt === row.updatedAt, 'a first release must record updatedAt = publishedAt, not two different times');
    const log = q.items.find(i => i.key === 'r|en');
    need(log && log.status === 'live', 'the released slot is not kept as the release-log record');
    need(log && log.publishedAt === row.publishedAt && log.updatedAt === row.updatedAt, 'the queue record and the ledger disagree about the dates');
    need(dueItems(q, now + 99 * 86400000).every(i => i.key !== 'r|en'), 'a released page is still counted as due — it would publish twice');
    need(ordered(q)[0] && ordered(q)[0].key === 'r|de', 'ordered() still lists the released page as the next slot');
    need(pushed && pushed.key === 'r|de', 'the 5-minute follower was not re-anchored — two pages five minutes apart is exactly what the drip forbids');
    need(pushed.gap >= GAP.min && pushed.gap <= GAP.max, `the new gap ${pushed.gap} is outside ${GAP.min}-${GAP.max}`);
    const far = Date.parse(q.items.find(i => i.key === 'other|en').publishAt);
    need(far === now + 10 * 3600000, 'an item far in the future was moved by a release it does not follow');
    // a second promote of the same row (a re-release after re-translation) never rewrites publishedAt
    const first = row.publishedAt;
    c.ledger.entries['r|en'].status = 'queued';
    promote(q.items.find(i => i.key === 'r|en'), { ledger: c.ledger, q, at: now + 3600000 });
    need(c.ledger.entries['r|en'].publishedAt === first, 'publishedAt moved on a re-release — the original publication date is a fact');
    need(Date.parse(c.ledger.entries['r|en'].updatedAt) >= Date.parse(first), 'updatedAt went backwards past publishedAt');
  });
  t('dateDelta credits the released page only and catches a stray site-wide stamp', () => {
    const before = new Map([['/a/', '2026-01-01T00:00:00Z'], ['/g/', '2026-01-02T00:00:00Z'], ['/t/', null]]);
    const after = new Map([['/a/', '2026-01-01T00:00:00Z'], ['/g/', '2026-01-05T00:00:00Z'],
      ['/t/', '2026-12-29T00:00:00Z'], ['/new/', '2026-12-29T00:00:00Z']]);
    const d = dateDelta(before, after);
    need(d.changed.length === 1 && d.changed[0] === '/g/', `a moved date was not reported as changed: ${JSON.stringify(d.changed)}`);
    need(d.gained.length === 1 && d.gained[0] === '/t/', `a page that suddenly carries a date was not reported: ${JSON.stringify(d.gained)}`);
    need(d.newLoc.length === 1 && d.newLoc[0] === '/new/', `a sitemap entry added by this build was not reported: ${JSON.stringify(d.newLoc)}`);
    need(!d.lost.length && !d.goneLoc.length, `a plain release lost nothing: ${JSON.stringify(d)}`);
    const back = dateDelta(after, before);
    need(back.changed.length === 1 && back.lost.length === 1 && back.goneLoc.length === 1 && !back.gained.length,
      `a date removal / URL removal was not classified: ${JSON.stringify(back)}`);
    need(dateDelta(null, after).changed.length === 0, 'a first build (no sitemap yet) must not report changes');
  });
  t('a fresh lock blocks a second release, a crashed one is taken over', () => {
    const dir = join(ROOT, 'tmp-release-selftest');
    const f = join(dir, 'release.lock');
    mkdirSync(dir, { recursive: true });
    try {
      need(!takeLock(f).held, 'the first takeLock reported someone else holding it');
      const again = takeLock(f);
      need(again.held, 'a second concurrent run was allowed in — two releases would race on the same files');
      writeFileSync(f, JSON.stringify({ pid: 999999, at: new Date(Date.now() - LOCK_TTL - 60000).toISOString() }), 'utf8');
      need(!takeLock(f).held, 'a lock older than the TTL was treated as live (one crashed run would freeze the drip)');
      dropLock(f);
      need(!existsSync(f), 'dropLock left the lock behind');
      dropLock(f);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  console.log(`\n  selftest ${fails.length ? 'FAIL' : 'ok'} — ${pass}/${pass + fails.length} case(s): x-default ordering, dead-link refusals, one-page promote, re-anchoring, release lock`);
  for (const f of fails) console.log('    FAIL ' + f);
  console.log('');
  process.exitCode = fails.length ? 1 : 0;
}

function main() {
  if (flag('selftest')) return selftest();
  // --due-only is what npm run guides:release passes so the intent is visible in the command; it is the
  // default here, and --next is the only way around it. Passing both is a contradiction, not a preference.
  if (flag('due-only') && flag('next')) failExit('--due-only and --next ask for opposite things; drop one.');
  const dry = flag('dry-run');
  const group = opt('group');
  if (group && !/^[a-z0-9-]+$/.test(group)) failExit(`--group "${group}" is not a guide route slug (lowercase letters, digits, hyphens)`);
  const limitRaw = opt('limit', group ? '99' : '1');
  const limit = Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1) failExit(`--limit must be a positive integer, got "${limitRaw}"`);
  if (!flag('no-lock')) {
    const lock = takeLock();
    if (lock.held) {
      console.log(`\n  another guides release is already running (pid ${lock.info?.pid || '?'}, started ${hhmm(lock.age)} ago).`);
      console.log('  nothing was changed. If that run crashed, delete data/guides-release.lock or pass --no-lock once.\n');
      process.exitCode = 0; return;
    }
  }
  try { return doRelease({ dry, group, limit }); } finally { if (!flag('no-lock')) dropLock(); }
}

function doRelease({ dry, group, limit }) {
  if (!existsSync(QUEUE)) {
    console.log(`\n  no ${rel(QUEUE)} yet — the queue is empty, so there is nothing to release.`);
    console.log('  claim rows first with: npm run guides:batch (they are booked at a random 20-60 min cadence)\n');
    return;
  }
  const q = loadQueue();
  const ledger = loadLedger();
  const map = loadMap();
  const copy = loadCopy();
  const waiting = ordered(q);
  if (!waiting.length) {
    const live = Object.values(ledger.entries).filter(e => (e.status || 'live') === 'live').length;
    console.log(`\n  nothing waiting — ${live} guide page(s) live, ${Object.values(ledger.entries).filter(e => e.status === 'held').length} held, ${liveLog(q).length} record(s) in the release log.`);
    console.log('  next batch: npm run guides:batch\n');
    return;
  }
  const isLive = key => (ledger.entries[key]?.status || 'live') === 'live';
  const now = Date.now();
  const all = waiting;
  const due = flag('next') ? all : dueItems(q, now);
  if (!due.length) {
    const n = all[0];
    const wait = Date.parse(n.publishAt) - now;
    console.log(`\n  nothing due: ${all.length} page(s) scheduled, next is ${n.key} at ${stamp(n.publishAt)} (in ${hhmm(wait)}).`);
    console.log('  exiting without building. Re-run after that time, or force it with --next.\n');
    return;
  }
  const picks = []; const skips = [];
  for (const item of due) {
    if (picks.length >= limit) break;
    if (group && item.route !== group) continue;
    const why = blocked(item, { ledger, map, copy, isLive });
    if (why) { skips.push({ item, why }); continue; }
    picks.push(item);
  }
  if (!picks.length) {
    console.log(`\n  ${due.length} slot(s) are past due but none can be released:`);
    for (const s of skips.slice(0, 12)) console.log(`    ${s.item.key.padEnd(34)} ${s.why}`);
    if (skips.length > 12) console.log(`    … ${skips.length - 12} more`);
    console.log('  the schedule is untouched. Fix the cause (copy, _map.json, or the ledger) and re-run.\n');
    process.exitCode = 1;
    return;
  }
  const snapshot = { [REGISTRY]: existsSync(REGISTRY) ? readFileSync(REGISTRY) : null, [LEDGER]: readFileSync(LEDGER), [QUEUE]: readFileSync(QUEUE) };
  const smBefore = sitemapDates();
  const restore = (why, detail) => {
    console.error(`\n  ${why} — rolling the release back so dist/ matches the ledger:`);
    console.error('    ' + String(detail).split('\n').join('\n    '));
    for (const [p, buf] of Object.entries(snapshot)) { if (buf === null) rmSync(p, { force: true }); else writeFileSync(p, buf); }
    const rebuild = runBuild('build', ['build.mjs']);
    console.log(`  rollback ${rebuild.ok ? 'rebuilt the previous site' : 'REBUILT FAILED — run npm run build by hand'}; the released row is queued again.`);
    process.exitCode = 1;
  };
  const pushed = [];
  for (const item of picks) {
    const p = promote(item, { ledger, q });
    if (p) pushed.push(p);
  }
  const registry = buildRegistry({ ledger, map, copy, day: today });   // no rowBySlug: a release never needs the workbook
  const waitingLeft = ordered(q).length;
  console.log(`\nClearLight guide release — ${isoSec(Date.now())}`);
  console.log(`  releasing ${picks.length} page(s)${group ? ` (group ${group})` : ''}${limit > 1 ? ` (--limit ${limit})` : ''}`);
  for (const it of picks) {
    console.log(`    ${it.key.padEnd(34)} was due ${stamp(it.publishAt)}  ->  ${it.guide_url}`);
    console.log(`    ${''.padEnd(34)} publishedAt ${it.publishedAt}${it.updatedAt === it.publishedAt ? ' (= first release)' : `, updatedAt ${it.updatedAt}`}`);
  }
  for (const s of skips) console.log(`    skipped ${s.item.key}: ${s.why}`);
  for (const p of pushed) console.log(`    re-anchored ${p.key} -> ${stamp(p.after)} (+${p.gap}min after this release)`);
  console.log(`  ${rel(REGISTRY)} would hold ${registry.guides.length} route(s); ${waitingLeft} page(s) still scheduled; ${liveLog(q).length} record(s) in the release log`);
  if (dry) {
    console.log('\n  --dry-run: nothing written, no build, no commit.\n');
    return;
  }
  saveLedger(ledger); saveQueue(q); saveRegistry(registry);
  const steps = [['build', ['build.mjs']], ['guides gate', ['scripts/check-guides-delivery.mjs', '--csv=0']], ['link gate', ['scripts/check-internal-links.mjs']]];
  for (const [label, args] of steps) {
    const r = runBuild(label, args);
    if (!r.ok) { restore(`${label} FAILED (exit ${r.code})`, tail(r.out, 14)); return; }
    console.log(`  ${label.padEnd(12)} ok  ${tail(r.out, 1).slice(0, 160)}`);
  }
  // ---- the drip's time-signal promise, checked rather than assumed: only the page(s) this run released
  // move a <lastmod>, no other URL gains one, and no guide URL loses one.
  const d = dateDelta(smBefore, sitemapDates());
  const expected = new Set(picks.map(i => `${SITE_BASE}${i.guide_url}`));
  const strays = [...d.changed, ...d.gained, ...d.newLoc, ...d.goneLoc].filter(loc => !expected.has(loc));
  const guideLost = d.lost.filter(loc => /\/guides\//.test(loc));
  const otherLost = d.lost.length - guideLost.length;
  if (strays.length || guideLost.length) {
    restore('sitemap time signals moved outside the released page(s)', [
      strays.length ? `date/URL movement on ${strays.length} other entry(ies): ${strays.slice(0, 6).join(', ')}${strays.length > 6 ? ` … (+${strays.length - 6})` : ''}` : '',
      guideLost.length ? `guide <lastmod> removed on: ${guideLost.join(', ')}` : ''
    ].filter(Boolean).join('\n'));
    return;
  }
  console.log(`  ${'time signal'.padEnd(12)} ok  ${expected.size} released URL(s) carry the only dates that moved (${d.changed.length} updated, ${d.newLoc.length + d.gained.length} newly listed); ${otherLost} other date(s) removed${otherLost ? ' — the build-date stamp is gone for good' : ''}`);
  const urls = picks.map(i => `${SITE_BASE}${i.guide_url}`).join('\n    ');
  console.log(`\n  pages in this release:`);
  console.log(`    ${urls}`);
  console.log(`  state: ${rel(LEDGER)} + ${rel(QUEUE)} + ${rel(REGISTRY)} updated; ${waitingLeft} page(s) still scheduled${waitingLeft ? `, next ${stamp(ordered(q)[0].publishAt)}` : ''}; release log holds ${liveLog(q).length} page(s).`);
  const files = ['src/data/guides.json', 'data/guides-manifest.json', 'data/publish-queue.json',
    ...new Set(picks.map(i => `dist/**${i.route}/**`))];   // one route in 4 locales is one dist folder
  console.log(`  changed: ${files.join(', ')}`);
  if (flag('push')) {
    const tok = process.env.GUIDES_PUSH_TOKEN;
    if (!tok) failExit('--push needs GUIDES_PUSH_TOKEN set for this one command, e.g.\n    GUIDES_PUSH_TOKEN=<clearlight-push> npm run guides:release -- --push\n  The token is used in an inline URL, masked in the log, and never stored in .git/config or any file.');
    if (/<|token>/i.test(tok)) failExit('GUIDES_PUSH_TOKEN does not look like a token (it still contains the placeholder angle brackets) — paste the real value.');
    const msg = `guides: release ${picks.map(i => i.key).join(', ')}`;
    const add = git(['add', '--', 'src/data/guides.json', 'data/guides-manifest.json', 'data/publish-queue.json']);
    if (!add.ok) { console.error('  git add failed: ' + tail(add.out, 5)); process.exitCode = 1; return; }
    const commit = git(['-c', 'user.name=546515212', '-c', 'user.email=546515212@qq.com', 'commit', '-m', msg]);
    if (!commit.ok && !/nothing to commit/.test(commit.out)) { console.error('  git commit failed: ' + tail(commit.out, 6)); process.exitCode = 1; return; }
    const url = `https://x-access-token:${tok}@github.com/${REPO}.git`;
    // -c credential.helper= keeps the inline token out of any credential store, not just out of .git/config
    const push = git(['-c', 'credential.helper=', 'push', url, 'HEAD:main'], tok);
    console.log(`  ${push.ok ? 'pushed' : 'PUSH FAILED'} to ${REPO} main — Cloudflare Pages deploys from that push.`);
    if (!push.ok) console.log('    ' + tail(push.out, 8));
    const rem = git(['remote']);
    console.log(`  remotes after push: ${rem.out.trim() ? rem.out.trim() : '(none — the token was only ever in one command line)'}`);
  } else {
    console.log('\n  not pushed (by design). To publish this page:');
    console.log(`    git add src/data/guides.json data/guides-manifest.json data/publish-queue.json`);
    console.log(`    git commit -m "guides: release ${picks.map(i => i.key).join(', ')}"`);
    console.log('    GUIDES_PUSH_TOKEN=<clearlight-push> npm run guides:release -- --push   (or push yourself)');
    console.log('');
  }
}
try { main(); } catch (e) { failExit(e instanceof GuideError ? e.message : ((e && e.stack) || String(e))); }
