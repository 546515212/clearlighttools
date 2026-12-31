#!/usr/bin/env node
// ---------------------------------------------------------------------------
// The release schedule for the Guides pipeline: which page goes live next, and how far apart.
//
// data/publish-queue.json is the schedule and the release log; data/guides-manifest.json stays the dedup
// truth. A claimed page is status "queued" until its publishAt has passed AND guides-release.mjs promotes it,
// so nothing is built ahead of its slot — src/data/guides.json (and therefore dist/ and sitemap.xml) is
// derived from status "live" rows only. That is what makes the queue real rather than decorative. A promoted
// page stays in the list as a status "live" record carrying publishedAt (first release) and updatedAt (the
// last time its copy changed); those two stamps are the only dates the site publishes.
//
//   node scripts/guides-queue.mjs                          print the 排期表, change nothing
//   node scripts/guides-queue.mjs --json                   the same data, machine-readable
//   node scripts/guides-queue.mjs --adopt [--first <iso>]   book already-claimed, never-released pages
//   node scripts/guides-queue.mjs --retime [--first <iso>]  fresh 20-60 min gaps, re-anchored
//   node scripts/guides-queue.mjs --cancel <route>|<lang>   take one page off the schedule (status -> held)
//   node scripts/guides-queue.mjs --resume <route>|<lang>   put a held page back at the tail
//   node scripts/guides-queue.mjs --touch [<route>|<lang>]  re-hash released copy; move updatedAt only where it changed
//   node scripts/guides-queue.mjs --backfill-metadata       copy the workbook columns into the ledger
//   node scripts/guides-queue.mjs --selftest                prove the scheduling maths with sabotage cases
//
// Add --dry-run to any of the mutating commands above to see the plan and the diff with NOTHING written.
// --first is an ISO timestamp (UTC "…Z" or with an offset); without it the anchor is "now".
// Nothing here sleeps or fires on a timer: the OS scheduler that runs `npm run guides:release` every few
// minutes is the clock, and this file only says when.
// ---------------------------------------------------------------------------
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './lib-node.mjs';
import {
  GAP, GuideError, LEDGER, QUEUE, REGISTRY, TOOL_IDS, buildRegistry, chainSchedule, docFingerprint, dueItems,
  enqueueItems, failExit, isoSec, loadCopy, loadLedger, loadMap, loadQueue, loadWorkbook, normalizeTimes,
  randGap, saveLedger as writeLedger, saveQueue as writeQueue, saveRegistry as writeRegistry, slugOf, today,
  toolCat, workbookCandidates
} from './build-guides.mjs';

const argv = process.argv.slice(2);
const opt = (n, d = null) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const flag = n => argv.includes('--' + n);

// --dry-run is enforced at the write layer, not inside each command. Every mutation in this file goes
// through saveLedger/saveQueue/saveRegistry, so shadowing those three imports means a future command cannot
// forget to check the flag — forgetting is the only way a "planned" run could still hit disk, and the files
// it would hit (data/publish-queue.json, data/guides-manifest.json) hold the release stamps the site
// publishes. DRY is a variable, not a constant read of argv, so the selftest can flip it without exec'ing.
let DRY = false;
const dryNotes = [];
function makeSaver(path, write) {
  return payload => {
    if (DRY) { const p = rel(path); if (!dryNotes.includes(p)) dryNotes.push(p); return payload; }
    return write(payload);
  };
}
const saveLedger = makeSaver(LEDGER, writeLedger);
const saveQueue = makeSaver(QUEUE, writeQueue);
const saveRegistry = makeSaver(REGISTRY, writeRegistry);
// "wrote" vs "would write": a report that says the file changed when it did not is the worst kind of tidy.
const wroteVerb = () => (DRY ? 'would write' : 'wrote');
function drySummary() {
  if (!DRY) return;
  console.log(dryNotes.length
    ? `  --dry-run: nothing written — ${dryNotes.join(', ')} left exactly as they are.\n`
    : '  --dry-run: this command needed no write at all.\n');
}

const rel = p => { const s = String(p).replace(/\\/g, '/'); const r = ROOT.replace(/\\/g, '/'); return s.startsWith(r + '/') ? s.slice(r.length + 1) : s; };  // src/data/guides.json, never an absolute machine path
const pad = (s, n) => String(s).padEnd(n);
const hhmm = ms => ms < 60000 ? `${Math.max(0, Math.round(ms / 1000))}s` : ms < 3600000 ? `${Math.round(ms / 60000)}m` : `${(ms / 3600000).toFixed(1)}h`;
function when(iso, now = Date.now()) {
  const t = Date.parse(iso);
  const d = new Date(t);
  const delta = t - now;
  return { stamp: `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}Z`, delta, rel: delta <= 0 ? 'DUE' : `in ${hhmm(delta)}` };
}
function anchorMs(label) {
  if (!label) return Date.now();
  const t = Date.parse(label);
  if (Number.isNaN(t)) failExit(`--first "${label}" is not a timestamp (use UTC, e.g. 2026-12-29T18:00:00Z)`);
  return t;
}

// --------------------------------------------------------------------------- workbook metadata
// The .xlsx never enters the repo, so the keyword columns a released page needs are copied into the ledger
// once — at claim time by build-guides.mjs, or here for rows claimed before the fields existed. After that
// a release run works with the roadmap absent, which is what a scheduled/cron release has to do.
const WB_COLS = { headKeyword: 'Head_Keyword', longTail: 'Long_Tail_Keyword', intent: 'Search_Intent', anchorEn: 'Anchor_Text_EN', workbookTitleEn: 'Recommended_Guide_Title' };
function openWorkbook() {
  const cands = workbookCandidates();
  const told = opt('xlsx') || process.env.GUIDES_XLSX;
  const p = told || cands.find(existsSync);
  if (!p || !existsSync(p)) return null;
  const wb = loadWorkbook(p, cands);
  const bySlug = {};
  for (const r of wb.rows) { let s = null; try { s = slugOf(r); } catch { continue; } if (s && !bySlug[s]) bySlug[s] = r; }
  return { p, bySlug };
}
function metaFromRow(row) {
  const out = {};
  for (const [k, col] of Object.entries(WB_COLS)) { const v = String(row?.[col] ?? '').trim(); if (v) out[k] = v; }
  const pr = String(row?.Priority ?? '').trim().toUpperCase();
  if (pr) out.priority = pr;
  const cat = String(row?.Category ?? '').trim().toLowerCase();
  if (cat) out.cat = cat;
  return out;
}
// Every field buildRegistry() needs to render a guide without the workbook.
const NEEDED = [...Object.keys(WB_COLS), 'priority', 'cat'];
function gapsIn(entries) {
  const out = [];
  for (const [key, e] of Object.entries(entries)) {
    const no = NEEDED.filter(k => !e[k]);
    if (no.length) out.push({ key, no });
  }
  return out;
}
function fillMetadata(entries, wb) {
  let filled = 0;
  for (const e of Object.values(entries)) {
    const add = { ...(wb?.bySlug[e.route] ? metaFromRow(wb.bySlug[e.route]) : {}), cat: e.cat || toolCat[e.tool] };
    for (const [k, v] of Object.entries(add)) if (v && !e[k]) { e[k] = v; filled++; }
  }
  return filled;
}
// A booked slot must be shippable: mapped to a real tool, copy present for that locale. Printed in the
// table so an impossible schedule is visible at a glance instead of failing unattended at 03:00.
function auditQueued(ledger, map, copy) {
  const rows = [];
  for (const [key, e] of Object.entries(ledger.entries)) {
    if (e.status !== 'queued') continue;
    const m = map.routes[e.route];
    rows.push({ key, problem: !m ? 'unmapped' : m.status !== 'ready' ? m.status : !TOOL_IDS.has(e.tool) ? 'tool-gone'
      : !copy[e.lang]?.docs?.[e.route] ? 'no-copy' : null });
  }
  return rows;
}

// --------------------------------------------------------------------------- the table
function printTable(q, ledger, map, copy) {
  const now = Date.now();
  const log = q.items.filter(i => i.status === 'live').sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  const items = q.items.filter(i => (i.status || 'queued') === 'queued').sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt));
  const status = Object.values(ledger.entries).reduce((m, e) => { const s = e.status || 'live'; m[s] = (m[s] || 0) + 1; return m; }, {});
  console.log(`\nClearLight release queue — ${rel(QUEUE)}`);
  console.log(`  ledger ${rel(LEDGER)}: ${Object.keys(ledger.entries).length} row(s) keyed <route>|<lang>`);
  console.log(`    live ${status.live || 0} · queued ${status.queued || 0} · held ${status.held || 0}   interval ${GAP.min}-${GAP.max} min, one page per release`);
  if (log.length) {
    console.log(`  released ${log.length} page(s) — publishedAt / updatedAt as the pages and sitemap publish them`);
    for (const it of log.slice(0, 12)) {
      console.log(`    ${pad(it.key, 34)}published ${it.publishedAt}${it.updatedAt !== it.publishedAt ? `  updated ${it.updatedAt}` : '  updated (same)  '}`);
    }
    if (log.length > 12) console.log(`    … ${log.length - 12} more in ${rel(QUEUE)}`);
  }
  if (!items.length) { console.log('\n  queue empty — nothing to release. Claim rows with: npm run guides:batch\n'); return { items, blocked: [] }; }
  const first = when(items[0].publishAt, now);
  const last = when(items[items.length - 1].publishAt, now);
  const due = dueItems(q, now).length;
  console.log(`  next   ${first.stamp}  ${first.rel}${due ? `   (${due} already past due — released oldest-first)` : ''}`);
  console.log(`  window ${first.stamp} -> ${last.stamp}  (${hhmm(Date.parse(items[items.length - 1].publishAt) - Date.parse(items[0].publishAt))} across ${items.length} page(s))`);
  console.log(`\n  ${pad('#', 3)}${pad('publishAt (UTC)', 18)}${pad('gap', 6)}${pad('key', 34)}${pad('tool', 24)}${pad('prio', 5)}state`);
  items.forEach((it, i) => {
    const w = when(it.publishAt, now);
    const gap = i ? Math.round((Date.parse(it.publishAt) - Date.parse(items[i - 1].publishAt)) / 60000) : 0;
    console.log(`  ${pad(i + 1, 3)}${pad(w.stamp, 18)}${pad(gap ? '+' + gap : '—', 6)}${pad(it.key, 34)}${pad(it.tool, 24)}${pad(it.priority || '?', 5)}${w.rel}`);
  });
  const gaps = items.slice(1).map((it, i) => Math.round((Date.parse(it.publishAt) - Date.parse(items[i].publishAt)) / 60000));
  const tight = gaps.filter(g => g < GAP.min);
  const wide = gaps.filter(g => g > GAP.max);
  const audit = auditQueued(ledger, map, copy);
  const blocked = audit.filter(a => a.problem);
  // A gap wider than the window is what an early release looks like: the page it used to sit behind went
  // live hours ahead of its slot, so the survivors are simply further apart. The booking itself is still
  // 20-60 min (guides-release and check-guides-delivery both enforce intervalMin), so this is a note.
  if (wide.length) console.log(`\n  NOTE ${wide.length}/${gaps.length} gap(s) exceed ${GAP.max} min (${wide.join(', ')}) — an earlier page released ahead of its slot. Preview a fresh chain with: node scripts/guides-queue.mjs --retime --dry-run (retime re-anchors at "now", so it also pushes every overdue slot into the future)`);
  if (tight.length) console.log(`  WARN ${tight.length}/${gaps.length} gap(s) are tighter than ${GAP.min} min (${tight.join(', ')}) — two pages could ship in one deploy. Same preview command fixes those, or move one slot with --first.`);
  if (blocked.length) {
    console.log(`\n  BLOCKED ${blocked.length}: ${blocked.map(b => `${b.key} (${b.problem})`).join(', ')}`);
    console.log('    the slot stays booked, but guides-release refuses to build those pages.');
  }
  console.log('');
  return { items, blocked };
}

// --------------------------------------------------------------------------- mutations
function adopt(ledger, map, copy, wb) {
  const q = loadQueue();
  const scheduled = new Set(q.items.filter(i => (i.status || 'queued') === 'queued').map(i => i.key));
  // Only rows that were never released: un-listing a page production already serves would 404 it, and that
  // is a manual decision (delete the ledger row + rebuild), not a queue command. publishedAt is the marker —
  // guides-release stamps it the first time a row goes live, so a live row without one was never released.
  const candidates = Object.entries(ledger.entries).filter(([key, e]) => (e.status || 'live') === 'live' && !e.publishedAt && !scheduled.has(key));
  if (!candidates.length) {
    console.log(`\n  --adopt: nothing to book. ${scheduled.size} row(s) are already scheduled and every other live row`);
    console.log('           carries a publishedAt, i.e. it is on production. Refusing to un-publish anything.\n');
    return;
  }
  if (!wb) failExit(`--adopt has to copy the keyword columns into the ledger for ${candidates.length} row(s) and the owner workbook was not found.\n  searched: ${workbookCandidates().join('\n            ')}\n  pass --xlsx <path>, or run --backfill-metadata when the roadmap is available.`);
  fillMetadata(Object.fromEntries(candidates), wb);
  const short = gapsIn(Object.fromEntries(candidates));
  if (short.length) failExit(`still missing metadata after the workbook pass: ${short.slice(0, 5).map(s => `${s.key} (${s.no.join(',')})`).join('; ')} — the Keywords_Master row for that route needs those columns filled.`);
  const anchor = anchorMs(opt('first'));
  for (const [key, e] of candidates) { e.status = 'queued'; e.publishedAt = null; e.updatedAt = null; e.bookedAt = new Date(anchor).toISOString(); }
  const added = enqueueItems(q, candidates.map(([key, e]) => ({ key, ...e })), { now: anchor, anchorFirst: !!opt('first') });
  const registry = buildRegistry({ ledger, map, rowBySlug: wb.bySlug, copy, day: today });
  saveLedger(ledger); saveQueue(q); saveRegistry(registry);
  console.log(`\n  --adopt: booked ${added.length} page(s) from the workbook rows in ${rel(LEDGER)}`);
  console.log(`    first release ${added[0].publishAt}`);
  console.log(`    last release  ${added[added.length - 1].publishAt}`);
  console.log(`    ${wroteVerb()} ${rel(QUEUE)}  ${q.items.length} item(s)`);
  console.log(`    ${wroteVerb()} ${rel(REGISTRY)}  ${registry.guides.length} live route(s) — the ${added.length} adopted pages are OUT of the build until they release`);
  console.log('    next: npm run guides:verify   then release one due page with: npm run guides:release\n');
  printTable(DRY ? q : loadQueue(), DRY ? ledger : loadLedger(), map, copy);
  drySummary();
}
// The mutating half of --retime, split out so the selftest can prove it cannot reach a released row: it
// takes the whole queue list and returns only the QUEUED items re-chained from `anchor`. A live record keeps
// its publishAt / publishedAt / updatedAt exactly as they were, because those stamps are what the pages,
// the JSON-LD and sitemap.xml publish — a command that tidies a schedule must be structurally unable to
// rewrite a publication date.
function retimeChain(items, anchor, { anchorFirst = false } = {}) {
  const queued = items.filter(i => (i.status || 'queued') === 'queued');
  const untouched = items.filter(i => (i.status || 'queued') !== 'queued');
  queued.sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt));
  for (const it of queued) it.intervalMin = randGap();
  chainSchedule(queued, { from: anchor, retime: true, anchorFirst });
  return { queued, untouched };
}
function retime(q, ledger, map, copy) {
  const booked = q.items.filter(i => (i.status || 'queued') === 'queued');
  if (!booked.length) { console.log('\n  --retime: the queue is empty, nothing to move.\n'); drySummary(); return; }
  const before = new Map(booked.map(i => [i.key, i.publishAt]));
  const dueBefore = booked.filter(i => Date.parse(i.publishAt) <= Date.now()).length;
  const { queued } = retimeChain(q.items, anchorMs(opt('first')), { anchorFirst: !!opt('first') });
  const moved = queued.filter(it => before.get(it.key) !== it.publishAt);
  const dueAfter = queued.filter(i => Date.parse(i.publishAt) <= Date.now()).length;
  console.log(`\n  --retime: ${queued.length} slot(s) re-anchored at ${opt('first') || 'now'} with fresh ${GAP.min}-${GAP.max} min gaps.`);
  console.log(`    ${moved.length} slot(s) actually moved · ${q.items.length - booked.length} live record(s) left alone (their stamps are published dates)`);
  for (const it of queued.slice(0, 6)) console.log(`    ${pad(it.key, 34)}${before.get(it.key)} -> ${it.publishAt}  (+${it.intervalMin} min)`);
  if (queued.length > 6) console.log(`    … ${queued.length - 6} more slot(s)`);
  // The one reason to think twice before retime: every overdue slot becomes future, so tonight's pages stop
  // being releasable. Printed rather than silently accepted, because the owner releases from the due end.
  if (dueBefore !== dueAfter) console.log(`    NOTE ${dueBefore} slot(s) are releasable right now; after this retime ${dueAfter} would be — re-anchoring at "now" pushes the whole chain (and every overdue page with it) into the future.`);
  saveQueue(q);
  if (DRY) console.log('\n  PLANNED table below — the chain as it would read after the retime, from memory:');
  printTable(DRY ? q : loadQueue(), ledger, map, copy);
  drySummary();
}
function needKey(kind) {
  const key = opt(kind);
  if (!key) failExit(`--${kind} needs a <route>|<lang> key, e.g. --${kind} merge-pdf-private|de`);
  if (!key.includes('|')) failExit(`--${kind} "${key}" is not a <route>|<lang> key`);
  return key;
}
function cancel(ledger, q, key) {
  const e = ledger.entries[key];
  if (!e) failExit(`--cancel ${key}: no such row in ${rel(LEDGER)} — check the table above for the exact key`);
  if ((e.status || 'live') === 'live') failExit(`--cancel ${key}: this page is LIVE. Removing it from the ledger would delete a published URL; that is a deliberate content decision (drop the row + the copy, then rebuild), not a queue command.`);
  const before = q.items.length;
  q.items = q.items.filter(i => i.key !== key);
  const dropped = before - q.items.length;
  e.status = 'held';
  saveLedger(ledger); saveQueue(q);
  console.log(`\n  --cancel ${key}: dropped ${dropped} slot(s)${dropped ? '' : ' (it had no slot left — the row was already off the schedule)'}; ledger status -> held. Not built, not scheduled.`);
  drySummary();
}
function resume(ledger, q, key) {
  const e = ledger.entries[key];
  if (!e) failExit(`--resume ${key}: no such row in ${rel(LEDGER)}`);
  if ((e.status || 'live') !== 'held') failExit(`--resume ${key}: status is "${e.status || 'live'}", not held — only a cancelled row needs re-booking`);
  if (q.items.some(i => i.key === key)) failExit(`--resume ${key}: the queue already holds a slot for it (--cancel should have removed it); running anyway would book the page twice`);
  e.status = 'queued';
  const tail = enqueueItems(q, [{ key, ...e }], { now: anchorMs(opt('first')), anchorFirst: !!opt('first') });
  saveLedger(ledger); saveQueue(q);
  console.log(`\n  --resume ${key}: re-booked for ${tail[0].publishAt} (+${tail[0].intervalMin} min after the current tail).`);
  drySummary();
}

// --------------------------------------------------------------------------- updatedAt bookkeeping
// dateModified / <lastmod> may only move when the copy actually moved. The ledger already stores the hash
// of every released document (fingerprint, written at claim and re-checked at release), so --touch compares
// the shipped copy against it and stamps ONLY the rows whose hash differs. An unchanged row keeps its old
// updatedAt, which is what stops one command from refreshing 1200 dates.
// Returns [{key, changed, stored, current, prev, next}] — pure, so the selftest can sabotage it.
function judgeTouch(rows, copy, at = Date.now()) {
  const next = isoSec(at);
  return rows.map(([key, e]) => {
    const doc = copy[e.lang]?.docs?.[e.route];
    const current = doc ? docFingerprint(doc) : null;
    const stored = e.fingerprint || null;
    const changed = !!current && current !== stored;
    const prev = e.updatedAt || null;
    return {
      key, route: e.route, lang: e.lang, changed, stored, current, prev,
      next: changed ? (prev && Date.parse(prev) > Date.parse(next) ? prev : next) : prev,
      reason: !doc ? 'no-copy' : !stored ? 'no-stored-hash' : changed ? 'hash-moved' : 'copy-identical'
    };
  });
}
function touch(ledger, map, copy, q) {
  const want = opt('touch');
  const live = Object.entries(ledger.entries).filter(([, e]) => (e.status || 'live') === 'live');
  const rows = live.filter(([key, e]) => !want || key === want || e.route === want);
  if (!rows.length) failExit(`--touch ${want || ''}: no LIVE ledger row matches. ${live.length} live row(s) are bookable; a queued/held page has no publication date to update yet.`);
  const plan = judgeTouch(rows, copy);
  const missing = plan.filter(p => p.reason === 'no-copy');
  if (missing.length) failExit(`--touch refused: ${missing.map(m => `${m.key} has no document in src/data/guides/${m.lang}.json`).join(', ')} — a hash cannot be recomputed against an absent copy, and stamping it anyway would be a fabricated update.`);
  const moved = plan.filter(p => p.changed);
  console.log(`\n  --touch ${want || `all ${live.length} live row(s)`}: ${moved.length} of ${plan.length} row(s) have copy that differs from the stored hash`);
  for (const p of plan) console.log(`    ${pad(p.key, 34)}${p.changed ? `updatedAt ${p.prev} -> ${p.next}  (copy hash ${p.stored || 'unset'} -> ${p.current})` : `unchanged — updatedAt stays ${p.prev}  (byte-identical copy)`}`);
  if (!moved.length) { console.log('  nothing written: dateModified and <lastmod> stay exactly where they are.\n'); return; }
  const at = Date.now();
  for (const p of moved) {
    const e = ledger.entries[p.key];
    e.publishedAt = e.publishedAt || p.next;                     // a row that shipped before stamps existed
    e.updatedAt = p.next;
    e.fingerprint = p.current;
    e.touchedAt = p.next;
    const item = q.items.find(i => i.key === p.key);
    if (item) { item.publishedAt = e.publishedAt; item.updatedAt = e.updatedAt; item.fingerprint = e.fingerprint; }
  }
  const registry = buildRegistry({ ledger, map, copy, day: today });
  saveLedger(ledger); saveQueue(q); saveRegistry(registry);
  console.log(`\n    ${wroteVerb()} ${rel(LEDGER)}, ${rel(QUEUE)} and ${rel(REGISTRY)} — ${moved.length} page(s) ${DRY ? 'WOULD publish a new dateModified' : 'now publish the new dateModified'}.`);
  console.log(`    next: npm run guides:verify   then npm run build to refresh dist/ and sitemap.xml`);
  drySummary();
}


// --------------------------------------------------------------------------- selftest
// A guard that has never been shown to fire is a comment, not a check: every case below pairs the
// behaviour with the sabotage that must trip it.
function selftest() {
  const now = Date.parse('2026-12-29T00:00:00.000Z');
  let pass = 0; const fails = [];
  const t = (name, fn) => { try { fn(); pass++; } catch (e) { fails.push(`${name}: ${e.message}`); } };
  const throws = fn => { try { fn(); return null; } catch (e) { return e instanceof GuideError ? e.message : `wrong error type (${e && e.message})`; } };
  const need = (c, m) => { if (!c) throw new Error(m); };
  const mkEntry = (route, lang, extra = {}) => ({
    key: `${route}|${lang}`, route, lang, tool: 'merge-pdf', cat: 'pdf', priority: 'P0',
    guide_url: `/${lang}/guides/${route}/`, fingerprint: 'x'.repeat(12), ...extra
  });

  t('randGap stays in 20-60 and is genuinely varied', () => {
    const seen = new Set();
    for (let i = 0; i < 400; i++) { const g = randGap(); need(g >= 20 && g <= 60, `randGap() returned ${g}`); seen.add(g); }
    need(seen.size > 25, `only ${seen.size} distinct values across 400 draws — three repeating numbers are a cadence, not a drip`);
    need(Math.min(...seen) <= 24 && Math.max(...seen) >= 56, `never drew near the ends of the window (min ${Math.min(...seen)}, max ${Math.max(...seen)})`);
  });
  t('a chained schedule increases by exactly each item gap', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({ key: `r${i}|en`, intervalMin: null, publishAt: null }));
    chainSchedule(items, { from: now });
    items.forEach((it, i) => {
      need(it.intervalMin >= 20 && it.intervalMin <= 60, `item ${i} gap ${it.intervalMin} out of window`);
      const prev = i ? Date.parse(items[i - 1].publishAt) : now;
      need(Date.parse(it.publishAt) === prev + it.intervalMin * 60000, `item ${i} is not gap minutes after the previous slot`);
    });
    need(new Set(items.map(i => i.intervalMin)).size > 1, 'all six gaps came out identical');
  });
  t('chainSchedule respects an existing slot unless retime is asked', () => {
    const fixed = '2027-01-01T00:00:00.000Z';
    const items = [{ key: 'a|en', intervalMin: 30, publishAt: fixed }, { key: 'b|en', intervalMin: 30, publishAt: null }];
    chainSchedule(items, { from: now });
    need(items[0].publishAt === fixed, 'a plain chain moved a slot that was already scheduled');
    need(Date.parse(items[1].publishAt) === Date.parse(fixed) + 30 * 60000, 'the new slot did not chain off the kept anchor');
    chainSchedule(items, { from: now, retime: true });
    need(items[0].publishAt !== fixed, '--retime left the old anchor in place');
  });
  t('--first anchors the first slot exactly, a fresh batch waits its own gap', () => {
    const anchored = chainSchedule([{ key: 'a|en' }, { key: 'b|en' }], { from: now, anchorFirst: true });
    need(anchored[0].publishAt === isoSec(now), `--first put page one at ${anchored[0].publishAt}, not at the requested time (and not in the second-precision form the pages publish)`);
    need(Date.parse(anchored[1].publishAt) === now + anchored[1].intervalMin * 60000, 'the second slot did not chain off the anchor');
    const fresh = enqueueItems({ items: [] }, [mkEntry('c', 'en')], { now });
    need(Date.parse(fresh[0].publishAt) > now, 'a newly claimed batch was scheduled at claim time — it would publish before anyone could read the report');
    need(Date.parse(fresh[0].publishAt) - now >= GAP.min * 60000 && Date.parse(fresh[0].publishAt) - now <= GAP.max * 60000, `the first slot is ${hhmm(Date.parse(fresh[0].publishAt) - now)} away, outside the gap window`);
  });

  t('two batches do not overlap and a double booking is refused', () => {
    const q = { items: [] };
    const one = enqueueItems(q, [mkEntry('a', 'en'), mkEntry('b', 'en')], { now });
    const two = enqueueItems(q, [mkEntry('c', 'en')], { now: now + 1000 });
    need(one.length === 2 && two.length === 1, `enqueue counts ${one.length}/${two.length}`);
    need(Date.parse(two[0].publishAt) > Date.parse(one[1].publishAt), 'the second batch started before the first tail');
    const err = throws(() => enqueueItems(q, [mkEntry('a', 'en')], { now }));
    need(err && /cannot be scheduled twice/.test(err), 're-booking a queued key was accepted (the page would publish twice)');
  });
  t('the default locale of a route is booked before its translations', () => {
    const q = { items: [] };
    const added = enqueueItems(q, [mkEntry('a', 'de'), mkEntry('a', 'en'), mkEntry('a', 'fr'), mkEntry('a', 'es')], { now });
    need(added[0].key === 'a|en', `first slot is ${added[0].key}; x-default points at /en/, so en must go live first`);
    need(added.map(i => i.key).join(',') === 'a|en,a|de,a|fr,a|es', `order became ${added.map(i => i.key).join(',')}; en must lead and the rest keep the claimed order`);
  });
  t('dueItems is due-only, oldest first, and ignores non-queued rows', () => {
    const q = { items: [
      { key: 'x|en', publishAt: new Date(now + 3600000).toISOString(), status: 'queued' },
      { key: 'y|en', publishAt: new Date(now - 60000).toISOString(), status: 'queued' },
      { key: 'z|en', publishAt: new Date(now - 120000).toISOString(), status: 'queued' },
      { key: 'w|en', publishAt: new Date(now - 300000).toISOString(), status: 'live' }
    ] };
    need(dueItems(q, now).map(i => i.key).join(',') === 'z|en,y|en', `due list ${dueItems(q, now).map(i => i.key).join(',')}`);
    need(dueItems(q, now - 121000).length === 0, 'a slot 120s in the future counted as due (a page would ship early)');
  });
  t('loadQueue refuses a schedule it does not understand', () => {
    const dir = join(process.cwd(), 'tmp-queue-selftest');
    const f = join(dir, 'q.json');
    mkdirSync(dir, { recursive: true });
    try {
      const cases = [
        [{ items: [{ key: 'a|en' }] }, /missing key\/publishAt/, 'an item with no publishAt'],
        [{ items: [{ key: 'a|en', publishAt: 'not-a-date' }] }, /is not a timestamp/, 'a non-date publishAt'],
        [{ items: [{ key: 'a|en', publishAt: '2027-01-01T00:00:00Z', status: 'queued', publishedAt: '2026-12-29T00:00:00Z' }] }, /still queued but already carries publishedAt/, 'a waiting item that already claims a publication date'],
        [{ items: [{ key: 'a|en', publishAt: '2026-12-29T00:00:00Z', status: 'live' }] }, /marked live in the schedule with no publishedAt/, 'a release-log record with no dates'],
        [{ entries: {} }, /no "items" array/, 'a ledger-shaped object'],
      ];
      for (const [body, re, what] of cases) {
        writeFileSync(f, JSON.stringify(body), 'utf8');
        const err = throws(() => loadQueue(f));
        need(err && re.test(err), `${what} loaded without complaint`);
      }
      need(loadQueue(join(dir, 'absent.json')).items.length === 0, 'a missing queue did not read as empty');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  t('normalizeTimes migrates released rows and leaves waiting rows dateless', () => {
    const ok = normalizeTimes({
      'a|en': { status: 'live', released: '2026-12-28', releasedAt: '2026-12-28T10:20:30.400Z', generated: '2026-12-20' },
      'a|de': { status: 'queued', generated: '2026-12-20' },
      'b|en': { status: 'live', publishedAt: '2026-12-29T08:00:00Z', updatedAt: '2026-12-29T08:00:00Z' }
    });
    need(ok['a|en'].publishedAt === '2026-12-28T10:20:30Z', `legacy releasedAt did not become a second-precision publishedAt (${ok['a|en'].publishedAt})`);
    need(ok['a|en'].updatedAt === ok['a|en'].publishedAt, 'a migrated row that was never edited got a different dateModified');
    need(!('released' in ok['a|en']) && !('releasedAt' in ok['a|en']), 'the legacy fields survived the migration');
    need(ok['a|de'].publishedAt === null && ok['a|de'].updatedAt === null, `a queued row inherited "${ok['a|de'].publishedAt}" from its draft date — an unreleased page would publish a publication date`);
    need(ok['b|en'].publishedAt === '2026-12-29T08:00:00Z', 'an existing stamp was rewritten by the migration');
    const back = throws(() => normalizeTimes({ 'c|en': { status: 'live', publishedAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z' } }));
    need(back && /earlier than publishedAt/.test(back), `updatedAt before publishedAt loaded anyway: ${back}`);
    const junk = throws(() => normalizeTimes({ 'd|en': { status: 'live', publishedAt: 'yesterday' } }));
    need(junk && /is not a timestamp/.test(junk), 'a non-date publishedAt loaded anyway');
  });
  t('buildRegistry publishes exactly the live rows, and only with their real stamps', () => {
    const map = { routes: { a: { status: 'ready', tool: 'merge-pdf', cat: 'pdf' }, b: { status: 'ready', tool: 'merge-pdf', cat: 'pdf' } } };
    const meta = { headKeyword: 'k', longTail: 'l', intent: 'i', anchorEn: 'an', workbookTitleEn: 't', priority: 'P0', cat: 'pdf', tool: 'merge-pdf' };
    const ledger = { entries: {
      'a|en': { ...meta, route: 'a', lang: 'en', status: 'live', publishedAt: '2026-12-28T09:15:00Z', updatedAt: '2026-12-28T09:15:00Z', generated: '2026-12-20' },
      'a|de': { ...meta, route: 'a', lang: 'de', status: 'queued', publishedAt: null, updatedAt: null, generated: '2026-12-20' },
      'b|en': { ...meta, route: 'b', lang: 'en', status: 'held', publishedAt: null, updatedAt: null, generated: '2026-12-20' }
    } };
    const reg = buildRegistry({ ledger, map, day: '2026-12-29' });
    need(reg.guides.length === 1, `registry listed ${reg.guides.length} route(s), expected only a`);
    need(reg.guides[0].locales.join(',') === 'en', 'a queued locale leaked into the live registry (it would be built and sitemapped)');
    need(reg.guides[0].published.en === '2026-12-28T09:15:00Z', 'the page datePublished is not the release stamp the ledger recorded');
    need(reg.guides[0].updated.en === '2026-12-28T09:15:00Z', 'the visible Updated date is not the release stamp the ledger recorded');
    const err = throws(() => { ledger.entries['b|en'].status = 'live'; buildRegistry({ ledger, map }); });
    need(err && /is live with no "publishedAt"/.test(err), `a live row with no release date was published anyway (the page would invent one): ${err}`);
    ledger.entries['b|en'].publishedAt = '2026-12-29T10:00:00Z';
    ledger.entries['b|en'].updatedAt = '2026-12-29T10:00:00Z';
    need(buildRegistry({ ledger, map }).guides.length === 2, 'promoting a stamped row did not publish it');
  });
  t('--touch moves updatedAt only where the copy hash moved', () => {
    const at = '2027-01-05T12:00:00.000Z';
    const doc = { title: 'T', desc: 'D', h1: 'H', lede: 'L', steps: [{ h: 's', p: 'p' }], why: ['w'], faqs: [{ q: 'q', a: 'a' }] };
    const copy = { en: { docs: { a: doc } }, de: { docs: { a: doc } } };
    const hash = docFingerprint(doc);
    const rows = [
      ['a|en', { route: 'a', lang: 'en', status: 'live', fingerprint: hash, publishedAt: '2026-12-28T09:15:00Z', updatedAt: '2026-12-28T09:15:00Z' }],
      ['a|de', { route: 'a', lang: 'de', status: 'live', fingerprint: 'deadbeefdead', publishedAt: '2026-12-28T09:16:00Z', updatedAt: '2026-12-28T09:16:00Z' }]
    ];
    const plan = judgeTouch(rows, copy, Date.parse(at));
    const en = plan.find(p => p.key === 'a|en'); const de = plan.find(p => p.key === 'a|de');
    need(!en.changed && en.next === '2026-12-28T09:15:00Z', 'an untouched translation had its dateModified moved — that is the whole site looking freshly edited');
    need(de.changed && de.next === '2027-01-05T12:00:00Z', `a retranslated row did not move: ${JSON.stringify(de)}`);
    need(de.reason === 'hash-moved' && en.reason === 'copy-identical', `reasons came out ${en.reason}/${de.reason}`);
    const dropped = judgeTouch([['a|fr', { route: 'a', lang: 'fr', status: 'live', fingerprint: hash, publishedAt: '2026-12-28T09:17:00Z', updatedAt: '2026-12-28T09:17:00Z' }]], copy, Date.parse(at));
    need(dropped[0].reason === 'no-copy' && !dropped[0].changed, 'a row whose copy file is missing was treated as updated');
    const stale = judgeTouch([['a|es', { route: 'a', lang: 'es', status: 'live', fingerprint: 'aaaa1111bbbb', publishedAt: '2027-02-01T00:00:00Z', updatedAt: '2027-02-01T00:00:00Z' }]], { es: { docs: { a: doc } } }, Date.parse(at));
    need(!stale[0].changed || Date.parse(stale[0].next) >= Date.parse(stale[0].prev), 'touch moved updatedAt backwards, under its own publishedAt');
  });
  t('--retime re-chains queued slots and cannot touch a released row', () => {
    const live = { key: 'z|en', status: 'live', publishAt: '2026-12-28T09:15:00Z', publishedAt: '2026-12-28T09:15:00Z', updatedAt: '2026-12-28T09:15:00Z', intervalMin: 30 };
    const items = [
      live,
      { key: 'a|en', status: 'queued', publishAt: '2027-01-04T00:00:00.000Z', intervalMin: 240 },
      { key: 'b|en', status: 'queued', publishAt: '2027-01-04T04:00:00Z', intervalMin: 45 }
    ];
    const before = JSON.stringify(live);
    const { queued, untouched } = retimeChain(items, now);
    need(JSON.stringify(live) === before, '--retime rewrote a released row — a published date is not a schedule slot');
    need(untouched.length === 1 && untouched[0].key === 'z|en', 'the live record was not reported as untouched');
    need(queued.map(i => i.key).join(',') === 'a|en,b|en', `queued came out ${queued.map(i => i.key).join(',')}`);
    need(queued[0].intervalMin >= GAP.min && queued[0].intervalMin <= GAP.max, `the 240-minute gap survived: ${queued[0].intervalMin}`);
    need(Date.parse(queued[0].publishAt) === now + queued[0].intervalMin * 60000, 'the first re-anchored slot is not one gap after the anchor');
    need(Date.parse(queued[1].publishAt) === Date.parse(queued[0].publishAt) + queued[1].intervalMin * 60000, 'the chain broke between the two moved slots');
    need(/Z$/.test(queued[0].publishAt) && !/\.\d{3}Z/.test(queued[0].publishAt), `retime wrote ${queued[0].publishAt}, not the second-precision form the sitemap publishes`);
  });
  t('--dry-run turns every save into a recorder that writes nothing', () => {
    const notes = dryNotes.slice(); dryNotes.length = 0;
    const was = DRY;
    try {
      let hits = 0;
      const saver = makeSaver('data/publish-queue.json', () => { hits++; });
      DRY = true;
      const r = saver({ items: [] });
      need(hits === 0, '--dry-run still called the real writer — the ledger/queue would be modified by a preview');
      need(dryNotes.includes('data/publish-queue.json'), 'the dry run did not report which file it declined to write');
      need(r && Array.isArray(r.items), 'the saver stopped handing the payload back, so the caller breaks only in preview mode');
      DRY = false;
      saver({ items: [] });
      need(hits === 1, 'a normal run did not reach the writer — every command would silently stop saving');
    } finally {
      DRY = was; dryNotes.length = 0; notes.forEach(n => dryNotes.push(n));
    }
  });
  t('buildRegistry fails loudly instead of inventing metadata or links', () => {
    const map = { routes: { a: { status: 'ready', tool: 'merge-pdf', cat: 'pdf' } } };
    const base = { route: 'a', lang: 'en', status: 'live', generated: '2026-12-29', publishedAt: '2026-12-29T09:00:00Z', updatedAt: '2026-12-29T09:00:00Z', tool: 'merge-pdf', cat: 'pdf', priority: 'P0' };
    const err = throws(() => buildRegistry({ ledger: { entries: { 'a|en': base } }, map }));
    need(err && /--backfill-metadata/.test(err), `empty keyword columns did not produce the fix hint: ${err}`);
    const full = { ...base, headKeyword: 'k', longTail: 'l', intent: 'i', anchorEn: 'an', workbookTitleEn: 't' };
    // the audited map, not the ledger, is what the page renders from — so these two sabotages mutate map.
    const err2 = throws(() => buildRegistry({ ledger: { entries: { 'a|en': full } }, map: { routes: { a: { status: 'ready', tool: 'nope', cat: 'pdf' } } } }));
    need(err2 && /gone from src\/data\/tools\.json/.test(err2), `a dead tool id in _map.json slipped through (guide CTA into a 404): ${err2}`);
    const err3 = throws(() => buildRegistry({ ledger: { entries: { 'a|en': full } }, map: { routes: { a: { status: 'ready', tool: 'merge-pdf', cat: 'image' } } } }));
    need(err3 && /lives in/.test(err3), `a breadcrumb category that disagrees with the tool slipped through: ${err3}`);
    const err4 = throws(() => buildRegistry({ ledger: { entries: { 'a|th': { ...full, lang: 'th' } } }, map }));
    need(err4 && /claims no locale|no en row/.test(err4), `a locale the site does not build was accepted: ${err4}`);
    const err5 = throws(() => buildRegistry({ ledger: { entries: { 'a|en': { ...full, status: 'live' } } }, map: { routes: { a: { status: 'blocked', why: 'x' } } } }));
    need(err5 && /blocked/.test(err5), 'a route the audit blocked was published anyway');
  });
  console.log(`\n  selftest ${fails.length ? 'FAIL' : 'ok'} — ${pass}/${pass + fails.length} case(s): ${GAP.min}-${GAP.max} min chain, double booking, due-only selection, registry/ledger agreement, release stamps, load-time refusal, retime cannot move a released row, --dry-run writes nothing`);
  for (const f of fails) console.log('    FAIL ' + f);
  console.log('');
  process.exitCode = fails.length ? 1 : 0;
}

// --------------------------------------------------------------------------- entry
function main() {
  if (flag('selftest')) return selftest();
  DRY = flag('dry-run');
  const ledger = loadLedger();
  const map = loadMap();
  const copy = loadCopy();
  const wantsWb = flag('adopt') || flag('backfill-metadata') || gapsIn(ledger.entries).length > 0;
  const wb = wantsWb ? openWorkbook() : null;
  if (flag('backfill-metadata')) {
    if (!wb) failExit(`--backfill-metadata reads the owner workbook and none was found.\n  searched: ${workbookCandidates().join('\n            ')}`);
    const filled = fillMetadata(ledger.entries, wb);
    const short = gapsIn(ledger.entries);
    saveLedger(ledger);
    console.log(`\n  --backfill-metadata from ${rel(wb.p)}: filled ${filled} field(s) into ${rel(LEDGER)}`);
    if (short.length) console.log(`  still short ${short.length} row(s): ${short.slice(0, 6).map(s => `${s.key} (${s.no.join(',')})`).join('; ')}\n  those guides cannot be released until the workbook columns are filled.`);
    console.log('  releases now run without the .xlsx present.\n');
    drySummary();
    return;
  }
  if (flag('adopt')) return adopt(ledger, map, copy, wb);
  const q = loadQueue();
  if (flag('touch')) return touch(ledger, map, copy, q);
  if (flag('cancel')) return cancel(ledger, q, needKey('cancel'));
  if (flag('resume')) return resume(ledger, q, needKey('resume'));
  if (flag('retime')) return retime(q, ledger, map, copy);
  if (flag('json')) {
    const byStatus = Object.entries(ledger.entries).reduce((m, [k, e]) => { const s = e.status || 'live'; (m[s] ||= []).push(k); return m; }, {});
    console.log(JSON.stringify({ gap: GAP, due: dueItems(q).map(i => i.key), queue: q, ledger: byStatus }, null, 2));
    return;
  }
  const { items, blocked } = printTable(q, ledger, map, copy);
  if (items.length) {
    console.log('  release one due page (build + verify, never sleeps):  npm run guides:release');
    console.log('  every locale of one guide at once:                    npm run guides:release -- --group <route>\n');
  }
  if (blocked.length) process.exitCode = 1;
}
main();
