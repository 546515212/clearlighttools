#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Daily incremental Guides pipeline.
//
// Reads the owner's keyword roadmap workbook (three sheets), keeps a dedup ledger, and writes the
// registry (src/data/guides.json) that build.mjs turns into real pages. Nothing in this file renders
// HTML and nothing in it guesses: a workbook row only becomes a page when ALL FOUR of these hold —
//
//   1. the row is Publish_Status = Pending and inside the --priority / --tiers window for this run;
//   2. src/data/guides/_map.json lists its Guide_Route_EN with status "ready", i.e. a human already
//      audited which REAL tool in src/data/tools.json satisfies the query, and the mapped tool id
//      still exists in tools.json (re-checked on every run, so a renamed tool fails here instead of
//      shipping a guide whose CTA points at a 404);
//   3. src/data/guides/<locale>.json carries complete copy for that route (title/desc/h1/lede/steps/
//      why/faqs + >=2 anchors to the tool page, one of them inside the steps);
//   4. the locale is one the site actually builds (config/site.json -> locales).
//
// Anything that fails 2-4 is printed in the mapping-diff list ("映射差异清单") as blocked /
// browser-uncertain / copy-pending / copy-partial / not-a-built-locale and never half-built. Machine-filled
// English placeholders for a missing translation are the failure mode this script is designed to refuse, and
// two guards back that promise: a locale only enters a batch if src/data/guides/<locale>.json carries its
// own doc, and a non-default doc whose fingerprint equals the default locale's is deferred as untranslated.
//
//   node scripts/build-guides.mjs --dry-run                 what would be claimed today, no writes
//   node scripts/build-guides.mjs                           claim the batch, write registry + ledger
//   node scripts/build-guides.mjs --count 10 --priority P0  explicit batch size / tier window
//   node scripts/build-guides.mjs --tiers Tier1             only workbook Tier 1 locales (en es de fr)
//   node scripts/build-guides.mjs --locales en,es           narrow the locale set for this run
//   node scripts/build-guides.mjs --map-only                just print the workbook <-> repo diff
//   node scripts/build-guides.mjs --force                   re-claim rows already in the ledger
//
// The daily closed loop (npm run guides:daily-refill) is the same scan with two extra rules and one output:
//
//   node scripts/build-guides.mjs --refill [--threshold 10] [--count 10] [--always] [--force-day]
//
//   * it skips unless data/publish-queue.json holds fewer than --threshold status "queued" pages, and unless
//     today's batch has not been claimed already (data/guides-refill.json); a pass that claimed nothing does
//     not consume the day, so a human filling copy at noon is picked up by the next run;
//   * it orders the pool P0 -> P1 -> P2 instead of filtering to one priority, and queues per locale: a route
//     whose French copy is thin (or absent) still ships en/de/es and lands in the partial list with the exact
//     doc keys the missing locales need — it is never queued with English text standing in for a translation,
//     and never counted as needing copy, because that would give one route two next actions;
//   * it writes data/guides-review.json (gitignored, local): per route, either "claimed + slots", or the
//     exact file and doc key the authoring pass must fill, or the Tool_Slug to audit into _map.json.
//
//   node scripts/build-guides.mjs --export-roadmap          snapshot Keywords_Master to data/guides-roadmap.json
//   node scripts/build-guides.mjs --export-roadmap --roadmap data/guides-roadmap-1000.json
//                                          a SECOND workbook, snapshotted beside the first instead of over it
//   node scripts/build-guides.mjs --refill --dry-run --roadmap data/guides-roadmap-1000.json
//                                          the same audit pass, reading that file — the live pool is untouched
//   node scripts/build-guides.mjs --selftest                refill guards; prints the case list it covers
//
// The workbook itself is deliberately NOT in the repo: it is the owner's keyword roadmap (and a public
// repo is a bad place for it, or for the machine path it lives on). It is found per run as: --xlsx <path>
// (also accepted as --xlsx=<path>), then $GUIDES_XLSX, then <repo>/clearlighttools-seo-keywords-master.xlsx,
// ~/Downloads/, ~/Desktop/, ~/.
// With none of those present a run reads the local snapshot instead (and prints how old it is); with
// neither, it lists what it searched and stops — it never invents rows.
// ---------------------------------------------------------------------------
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createHash, randomInt } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './lib-node.mjs';
import { readWorkbook, toObjects } from './lib-xlsx.mjs';

const argv = process.argv.slice(2);
// "--count 10" and "--count=10" both read, and the last one wins. The "=" form is a correctness fix, not
// sugar: with positional-only parsing, "--xlsx=<path>" matched no option and was not rejected either, so an
// explicit pool path was silently ignored and the run claimed from whichever workbook it happened to find.
// Last-occurrence-wins is the other half: `npm run guides:daily-refill -- --count 3` appends after the
// --count 10 baked into the script, and an override typed at the prompt has to beat the baked default.
export function argOpt(list, n, d = null) {
  const i = list.lastIndexOf('--' + n);
  const j = list.findLastIndex(a => a.startsWith(`--${n}=`));
  if (j > i) return list[j].slice(n.length + 3) || d;
  if (i >= 0) { const v = list[i + 1]; if (v && !v.startsWith('--')) return v; }
  return j >= 0 ? (list[j].slice(n.length + 3) || d) : d;
}
const opt = (n, d = null) => argOpt(argv, n, d);
const flag = n => argv.includes('--' + n);

const P = (...a) => join(ROOT, ...a);
export const rel = p => String(p).replace(ROOT + sep, '').replace(ROOT + '/', '');
// Which pool the running process actually read, so saveLedger() can write a source string that is true
// instead of always naming the workbook (a refill off the snapshot would otherwise claim otherwise).
export const POOL = { source: 'clearlighttools-seo-keywords-master.xlsx / Keywords_Master' };
export const COPY_DIR = P('src', 'data', 'guides');
export const REGISTRY = P('src', 'data', 'guides.json');
export const LEDGER = P('data', 'guides-manifest.json');
export const QUEUE = P('data', 'publish-queue.json');
export const LOCK = P('data', 'guides-release.lock');
// One source of truth for what "a release is running" means: guides-release writes this file and replaces it
// past the TTL; a claiming pass reads the same number before it may overwrite the same three files.
export const LOCK_TTL = 15 * 60000;
// Three local working files for the daily loop. They are gitignored on purpose: a snapshot of the owner's
// keyword sheet and a to-do list of routes derived from it have no business in a public repo, and the
// release commit stages three named files only, so none of these can be swept in by accident.
export const ROADMAP = P('data', 'guides-roadmap.json');       // export of Keywords_Master + locale/rule sheets
export const REVIEW = P('data', 'guides-review.json');         // what the authoring pass still owes, per route
export const REFILL_MARK = P('data', 'guides-refill.json');    // "has today's batch been claimed already"
export const REFILL = { threshold: 10, count: 10 };            // waiting pages that keep the queue full
// The release drip the owner asked for: one page every 20-60 minutes, never a fixed cadence.
export const GAP = { min: 20, max: 60 };
// The workbook is the owner's keyword roadmap; it is deliberately NOT committed (public repo, and a
// spreadsheet of trading secrets has no business on a CDN). Located per run instead of hardcoded to one
// machine: --xlsx, then $GUIDES_XLSX, then <repo>/, ~/Downloads/, ~/Desktop/, ~/. A run given --roadmap
// instead asks for none of them — see judgeRoadmap — so an isolated pool cannot be preempted by whichever
// workbook happens to sit in the Downloads folder.
const WORKBOOK_NAME = 'clearlighttools-seo-keywords-master.xlsx';
export function workbookCandidates() {
  const home = homedir();
  return [opt('xlsx'), process.env.GUIDES_XLSX, P(WORKBOOK_NAME),
    join(home, 'Downloads', WORKBOOK_NAME), join(home, 'Desktop', WORKBOOK_NAME), join(home, WORKBOOK_NAME)].filter(Boolean);
}

// --roadmap <path> is the isolation knob for a second keyword workbook. The daily loop claims from ROADMAP,
// so importing a new sheet has to land in its own snapshot file: exporting over ROADMAP would replace the pool
// the live queue is draining from, and the rows already booked would stop matching anything. Same promise as
// --xlsx — an explicit path is honoured, never quietly swapped for the default — plus one extra rule a public
// repo needs: the snapshot must resolve inside the repo, because the ignore line that keeps keyword data out
// of git only covers files under it. Pure (argv in, verdict out) so the selftest can prove all three halves.
export function judgeRoadmap(list, defaultPath = ROADMAP) {
  const v = argOpt(list, 'roadmap');
  const given = list.includes('--roadmap') || list.some(a => a.startsWith('--roadmap='));
  if (given && !v) {
    return { error: `--roadmap was given without a path. Use --roadmap data/guides-roadmap-1000.json, `
      + `or drop it to read ${rel(defaultPath)}.` };
  }
  if (!v) return { path: defaultPath, explicit: false };
  const p = isAbsolute(v) ? v : join(ROOT, v);
  if (p !== ROOT && !p.startsWith(ROOT + sep)) {
    return { error: `--roadmap "${v}" resolves outside the repo (${p}) — a keyword snapshot has to live under `
      + `it (e.g. data/guides-roadmap-1000.json), or .gitignore cannot keep the roadmap out of a public repo.` };
  }
  return { path: p, explicit: true };
}
export function roadmapTarget() {
  const r = judgeRoadmap(argv);
  if (r.error) failExit(r.error);
  return r.path;
}

const cfg = JSON.parse(readFileSync(P('config', 'site.json'), 'utf8'));
const tools = JSON.parse(readFileSync(P('src', 'data', 'tools.json'), 'utf8'));
export const TOOL_IDS = new Set(tools.map(t => t.id));
export const toolCat = Object.fromEntries(tools.map(t => [t.id, t.cat]));
export const SITE_LOCALES = cfg.locales;                       // what the build actually renders
export const DEFAULT_LOCALE = cfg.defaultLocale;
// A release stamps its time signals once, and the page, the JSON-LD and the sitemap <lastmod> all quote
// that same string. Second precision (no milliseconds) keeps them byte-identical and W3C-parseable.
export const isoSec = d => new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z');
export const today = new Date().toISOString().slice(0, 10);
export const GUIDE_BASE = 'guides';                             // /<locale>/guides/<route>/
export const SITE_BASE = (cfg.baselineUrl || '').replace(/\/$/, '');   // owner domain, no trailing slash

// --------------------------------------------------------------------------- inputs
export function loadWorkbook(path, cands) {
  if (!existsSync(path)) {
    failExit(`workbook not found.\n  searched: ${cands.join('\n            ')}\n  pass --xlsx <path> or set GUIDES_XLSX. The roadmap file is not in the repo on purpose.`);
  }
  const wb = readWorkbook(path);
  for (const need of ['Keywords_Master', 'Locales_13_Langs', 'Qoder_Batch_Rules']) {
    if (!wb.sheets[need]) failExit(`workbook is missing the "${need}" sheet (sheets found: ${wb.names.join(', ')})`);
  }
  return {
    rows: toObjects(wb.sheets.Keywords_Master),
    langs: toObjects(wb.sheets.Locales_13_Langs),
    rules: toObjects(wb.sheets.Qoder_Batch_Rules)
  };
}

// Keywords_Master column names are a contract; a renamed header would silently produce rows of
// undefined, so check them before anything else uses them.
const COLS = ['Category', 'Tool_Slug', 'Head_Keyword', 'Long_Tail_Keyword', 'Search_Intent',
  'Recommended_Guide_Title', 'Priority', 'Anchor_Text_EN', 'Guide_Route_EN', 'Publish_Status'];

// --------------------------------------------------------------------------- the pool without the workbook
// A daily loop may not depend on a spreadsheet that lives in ~/Downloads: the owner moves it and the cron
// then silently stops claiming. --export-roadmap snapshots the three sheets this script reads into a local,
// gitignored JSON; a run uses the workbook when it is reachable and the snapshot otherwise, and always
// prints which source it read and how old that snapshot is — so a stale pool is visible, never guessed at.
// --roadmap <path> picks a different snapshot file (and stops the workbook search: see judgeRoadmap), which
// is how a new keyword sheet gets audited without ever touching the pool the live queue drains.
const RNOTE = 'Local snapshot of Keywords_Master / Locales_13_Langs / Qoder_Batch_Rules so the daily refill '
  + 'can claim rows without the owner workbook. NOT committed (public repo, and this is the keyword roadmap). '
  + 'Refresh with: node scripts/build-guides.mjs --export-roadmap';
export function writeRoadmap(wb, path = ROADMAP, day = today, sourceName = 'workbook') {
  const first = (wb.rows || [])[0];
  const missing = COLS.filter(c => !(c in (first || {})));
  // qfail, not failExit: the selftest has to be able to prove a truncated sheet is refused, and runCli()
  // already prints a thrown GuideError as the same FATAL line the CLI path would have exited with.
  if (missing.length) qfail(`refusing to export a sheet that is missing column(s): ${missing.join(', ')}`);
  mkdirSync(join(path, '..'), { recursive: true });
  // An isolated snapshot has to say how it is refreshed, or the next reader re-exports the default pool
  // over it and wonders why their inventory changed.
  const note = path === ROADMAP ? RNOTE
    : RNOTE.replace('--export-roadmap', `--export-roadmap --roadmap ${rel(path).split(sep).join('/')}`);
  writeFileSync(path, JSON.stringify({ _note: note, day, source: sourceName, rows: wb.rows, langs: wb.langs, rules: wb.rules || [] }, null, 2) + '\n', 'utf8');
  return { path, day, rows: wb.rows.length };
}
export function loadRoadmap(path = ROADMAP) {
  if (!existsSync(path)) qfail(`${path} is missing — make it while the workbook is reachable: node scripts/build-guides.mjs --export-roadmap`);
  let j; try { j = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { qfail(`${path} is not readable JSON (${e.message}) — re-export it`); }
  if (!Array.isArray(j.rows) || !j.rows.length) qfail(`${path} has no rows — an empty pool would claim nothing and report success; re-export it`);
  const missing = COLS.filter(c => !(c in j.rows[0]));
  if (missing.length) qfail(`${path} export is missing column(s) ${missing.join(', ')} — the workbook header moved; re-export with --export-roadmap`);
  if (!Array.isArray(j.langs) || !j.langs.length) qfail(`${path} export has no langs block — locale tiers would be guessed`);
  return { rows: j.rows, langs: j.langs, rules: Array.isArray(j.rules) ? j.rules : [], day: j.day || null };
}
export function exportRoadmapCli(path = ROADMAP) {
  const cands = workbookCandidates();
  const told = opt('xlsx') || process.env.GUIDES_XLSX;
  const x = told || cands.find(existsSync);
  if (!x || !existsSync(x)) failExit(`--export-roadmap reads the owner workbook and none was found.\n  searched:\n    ${cands.join('\n    ')}\n  pass --xlsx <path> or set GUIDES_XLSX.`);
  const wb = loadWorkbook(x, cands);
  const out = writeRoadmap(wb, path, today, String(x).split(/[\\/]/).pop());
  const pend = wb.rows.filter(r => norm(r.Publish_Status).toLowerCase() === 'pending').length;
  console.log(`\n  wrote ${rel(out.path)}  ${out.rows} keyword row(s) (${pend} Pending), ${wb.langs.length} locale(s), ${wb.rules.length} rule(s)`);
  console.log(`  it stays out of git (.gitignore: ${rel(ROADMAP).split(sep).join('/').replace(/\.json$/, '*.json')}) so the public repo never sees the roadmap;`);
  if (path !== ROADMAP) console.log(`  it is a separate pool file — the daily refill keeps reading ${rel(ROADMAP).split(sep).join('/')} until told otherwise;`);
  console.log('  refresh it whenever the sheet changes, and the daily refill works with the workbook closed.\n');
}

// --------------------------------------------------------------------------- the daily refill gate
// Pure, so the cron logic is testable without touching data/: at most one CLAIMING pass per day, a pass that
// only found the queue full does not consume that day's slot, and the waiting count is what decides.
export function judgeRefill({ mark = null, day = today, waiting, threshold = REFILL.threshold, forceDay = false, always = false } = {}) {
  if (!Number.isInteger(threshold) || threshold < 0) return { run: false, why: `--threshold "${threshold}" is not a non-negative integer` };
  if (!Number.isInteger(waiting) || waiting < 0) return { run: false, why: `waiting count "${waiting}" is not a non-negative integer` };
  if (!forceDay && mark && mark.day === day && Array.isArray(mark.claimed) && mark.claimed.length) {
    return { run: false, why: `today's batch is already claimed (${mark.claimed.length} route(s) at ${mark.at}) — --force-day claims another` };
  }
  if (!always && waiting >= threshold) return { run: false, why: `${waiting} page(s) are already waiting (>= threshold ${threshold}) — nothing to add` };
  return {
    run: true,
    why: always && waiting >= threshold ? `--always: claiming despite ${waiting} waiting page(s)` : `${waiting} waiting page(s) is under the ${threshold}-page buffer`,
    freshDay: !mark || mark.day !== day
  };
}
// A release holds data/guides-release.lock while it promotes, builds and verifies — the same three files a
// claiming pass writes (ledger, queue, registry). Two schedulers running on this repo (release every 15 min,
// refill once a day) WILL meet, and a refill that read the ledger before the release committed it would
// write back a copy without the released page — the page stays queued and its <lastmod> jumps. So a pass that
// is about to write honours the lock; --dry-run never writes, so it never has to wait. A lock past LOCK_TTL
// is a crashed run, which guides-release reports and replaces, so the refill goes on with a warning instead
// of blocking forever on a dead pid.
export function judgeRefillLock({ exists = false, at = null, now = Date.now(), ttl = LOCK_TTL, dry = false } = {}) {
  if (dry || !exists) return { stop: false, warn: false };
  const atMs = at ? Date.parse(at) : NaN;
  if (Number.isNaN(atMs)) return { stop: true, warn: false, why: `${rel(LOCK)} is held with an unreadable timestamp — refusing to write over an unknown release run` };
  const age = now - atMs;
  if (age >= ttl) return { stop: false, warn: true, age, why: `${rel(LOCK)} is ${(age / 60000).toFixed(1)} min old (past the ${(ttl / 60000).toFixed(0)}-min TTL) — that release did not finish; claiming anyway` };
  // A stamp in the future is clock skew, and skew must not be read as "nobody is home".
  const mins = Math.max(0, Math.round(age / 60000));
  return { stop: true, warn: false, age, why: `a guides release is running (${rel(LOCK)}, started ${mins} min ago) and writes the ledger, the queue and the registry — run this pass again once it finishes` };
}
// The one failure mode validateDoc cannot see on its own: the copy is complete, well-formed and link-checked,
// it is simply the English text pasted into a de/es/fr file. Identical fingerprint to the default locale means
// nobody translated it, so the locale is deferred to the review list instead of queued with a placeholder.
export function judgeUntranslated({ lang, defaultLocale, sum, refSum }) {
  if (lang === defaultLocale || !refSum) return null;
  return sum === refSum ? `copy is byte-identical to ${defaultLocale} — an untranslated placeholder, not a translation` : null;
}
// The marker set IS the link structure: src/templates.mjs turns [label](tool) and [label](guide:<route>)
// into locale-prefixed URLs, so a translation that adds, drops or retargets a marker gives that language a
// different site graph from the rest — and a link to a route that may not be live in that locale. Anchor
// text is free to differ; the targets are not. Same rule the locale _note files promise.
export function judgeMarkers({ lang, defaultLocale, marks, refMarks }) {
  if (lang === defaultLocale || !refMarks) return null;
  const got = [...marks].sort().join(' '), want = [...refMarks].sort().join(' ');
  return got === want ? null : `link markers differ from ${defaultLocale} — expected ${want.split(' ').join(', ')}, found ${got.split(' ').join(', ') || 'none'}`;
}
// The authoring to-do list, one entry per route, from the buckets the scan already built. Kept separate from
// the claim path so --dry-run and a pass that claims nothing still produce it.
export function reviewOf({ day = today, source = null, locales = [], ready = [], copyPending = [], noCopyLocale = [],
  unmapped = [], blocked = [], browserUncertain = [], staleTool = [], rejected = [], partial = [], claimed = [] } = {}) {
  const docPointer = (slug, l) => `src/data/guides/${l}.json -> docs["${slug}"]`;
  const claimedLocales = new Map(claimed.map(x => [x.slug, x.locales || []]));
  const needsCopy = [], shippedPartial = [];
  for (const x of [...copyPending.map(y => ({ slug: y.slug, tool: y.tool, have: [], missing: [...locales] })),
    ...noCopyLocale.map(y => ({ slug: y.slug, tool: y.tool, have: [...y.have], missing: [...y.missing] }))]) {
    if (!claimedLocales.has(x.slug)) { needsCopy.push({ ...x, docs: x.missing.map(l => docPointer(x.slug, l)) }); continue; }
    // The route goes out this run in the languages that have copy, so it does not "need copy" as a whole — it
    // owes the rest. Reporting it as needsCopy too would put one route in two buckets, and the whole refill
    // would abort on the first en-only batch instead of shipping the page that is ready.
    shippedPartial.push({
      slug: x.slug, tool: x.tool, queued: claimedLocales.get(x.slug),
      reasons: x.missing.map(l => `${l}: no copy in src/data/guides/${l}.json`),
      docs: x.missing.map(l => docPointer(x.slug, l))
    });
  }
  // one line per route even when a locale was both missing and rejected by its own check
  const bySlug = new Map();
  for (const p of [...partial, ...shippedPartial]) {
    const cur = bySlug.get(p.slug);
    if (!cur) { bySlug.set(p.slug, { ...p, queued: [...p.queued], reasons: [...p.reasons], docs: [...(p.docs || [])] }); continue; }
    cur.queued = [...new Set([...cur.queued, ...p.queued])];
    cur.reasons = [...new Set([...cur.reasons, ...p.reasons])];
    cur.docs = [...new Set([...(cur.docs || []), ...(p.docs || [])])];
  }
  const merged = [...bySlug.values()];
  const notBuildable = [
    ...blocked.map(x => ({ slug: x.slug, status: 'blocked', why: x.why })),
    ...browserUncertain.map(x => ({ slug: x.slug, status: 'browser-uncertain', why: x.why })),
    ...staleTool.map(x => ({ slug: x.slug, status: 'stale-tool', why: x.why }))
  ];
  // A route owes exactly one next action. `partial` stays outside the net on purpose: a route that ships in
  // some languages and owes others is legitimately claimed AND still on the authoring list.
  const seen = new Set();
  for (const b of [needsCopy, unmapped, notBuildable, rejected, claimed]) for (const x of b) {
    if (seen.has(x.slug)) qfail(`review: ${x.slug} landed in two buckets — one route must have exactly one next action`);
    seen.add(x.slug);
  }
  return {
    day, source, locales, claimed, needsCopy, needsAudit: unmapped.map(x => ({ slug: x.slug, toolSlug: x.toolSlug })),
    refused: rejected, partial: merged, notBuildable,
    counts: {
      claimed: claimed.length, needsCopy: needsCopy.length, needsAudit: unmapped.length, refused: rejected.length,
      partial: merged.length, notBuildable: notBuildable.length, readyUnclaimed: ready.length
    }
  };
}

export function loadCopy() {
  const out = {};
  for (const f of readdirSync(COPY_DIR)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue;      // _map.json is metadata, not copy
    const locale = f.replace(/\.json$/, '');
    out[locale] = JSON.parse(readFileSync(join(COPY_DIR, f), 'utf8'));
  }
  for (const l of Object.keys(out)) {
    if (!out[l].docs || !Object.keys(out[l].docs).length) failExit(`src/data/guides/${l}.json has no docs block`);
    if (!out[l].ui) failExit(`src/data/guides/${l}.json has no ui block`);
  }
  if (!Object.keys(out).length) failExit(`no locale copy files in ${COPY_DIR}`);
  return out;
}

export function loadMap() {
  const p = join(COPY_DIR, '_map.json');
  if (!existsSync(p)) failExit(`${p} is missing — the workbook route -> real tool audit has to exist before a batch runs`);
  const m = JSON.parse(readFileSync(p, 'utf8'));
  if (!m.routes || !Object.keys(m.routes).length) failExit('_map.json has no routes block');
  return m;
}

// Every <route>|<lang> row carries the two time signals the pages and the sitemap publish:
//   publishedAt  the instant that locale's row was first released (never rewritten afterwards)
//   updatedAt    the instant its COPY last changed — equal to publishedAt until the fingerprint moves
// Older ledgers only had "released" (a bare date) plus "releasedAt"; they are folded into the pair here so
// every consumer (build, release, queue, gates) reads one field and no code path has to invent a date.
// That fallback runs on LIVE rows only: "generated" is the day the copy was drafted, and a row that has not
// shipped yet must carry null stamps, or a queued page would get a publication date it never had.
export function normalizeTimes(entries) {
  for (const [key, e] of Object.entries(entries)) {
    if (typeof e !== 'object' || e === null) qfail(`ledger entry "${key}" is not an object`);
    const live = (e.status || 'live') === 'live';
    if (!e.publishedAt && live) {
      e.publishedAt = e.releasedAt || (e.released ? `${e.released}T00:00:00Z` : (e.generated ? `${e.generated}T00:00:00Z` : null));
    }
    if (!e.publishedAt) e.publishedAt = null;
    if (!e.updatedAt) e.updatedAt = live ? e.publishedAt : null;
    if (e.publishedAt && Number.isNaN(Date.parse(e.publishedAt))) qfail(`ledger ${key}: publishedAt "${e.publishedAt}" is not a timestamp`);
    if (e.updatedAt && Number.isNaN(Date.parse(e.updatedAt))) qfail(`ledger ${key}: updatedAt "${e.updatedAt}" is not a timestamp`);
    // one format for every consumer: the page, the JSON-LD and the sitemap must be able to agree byte for byte
    if (e.publishedAt) e.publishedAt = isoSec(e.publishedAt);
    if (e.updatedAt) e.updatedAt = isoSec(e.updatedAt);
    if (e.updatedAt && e.publishedAt && Date.parse(e.updatedAt) < Date.parse(e.publishedAt)) {
      qfail(`ledger ${key}: updatedAt ${e.updatedAt} is earlier than publishedAt ${e.publishedAt}`);
    }
    delete e.released;
    delete e.releasedAt;
  }
  return entries;
}

export function loadLedger() {
  if (!existsSync(LEDGER)) return { _note: 'Dedup ledger for the daily Guides batches. Key = "<route>|<lang>".', entries: {} };
  const j = JSON.parse(readFileSync(LEDGER, 'utf8'));
  if (!j.entries) failExit(`${LEDGER} exists but has no "entries" object — refusing to overwrite a ledger it does not understand`);
  normalizeTimes(j.entries);
  return j;
}

export class GuideError extends Error {}
// failExit is for the CLI path (print, exit 1). Inside an imported helper the same problem must THROW, so
// guides-release.mjs can report it and release nothing instead of killing its own process.
export const qfail = msg => { throw new GuideError(msg); };
export function failExit(msg) { console.error('\n  FATAL ' + msg + '\n'); process.exit(1); }

// --------------------------------------------------------------------------- release queue
// Two files, two jobs:
//   data/guides-manifest.json  the dedup truth, keyed <route>|<lang>. An entry carries status
//                              "queued" (claimed + copy-validated, NOT built) or "live" (released,
//                              therefore present in src/data/guides.json, built, and in sitemap.xml).
//   data/publish-queue.json    the release schedule: intervalMin (a fresh 20-60 for every item) and the
//                              publishAt timestamp it implies, chained from the previous item.
// build.mjs renders the registry and nothing else, so a queued page cannot leak into the sitemap.
// guides-queue.mjs edits the schedule; guides-release.mjs promotes the items whose publishAt has passed.
// Neither one sleeps — the drip comes from the clock, so a run with nothing due exits in milliseconds.
export function loadQueue(path = QUEUE) {
  if (!existsSync(path)) return { _note: QNOTE, updated: today, key: '<route>|<lang>', gap: { ...GAP }, items: [] };
  const j = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(j.items)) qfail(`${path} exists but has no "items" array — refusing to overwrite a queue it does not understand`);
  for (const it of j.items) {
    if (!it.key || !it.publishAt) qfail(`${path}: an item is missing key/publishAt (${JSON.stringify(it).slice(0, 80)})`);
    if (Number.isNaN(Date.parse(it.publishAt))) qfail(`${path}: ${it.key} publishAt "${it.publishAt}" is not a timestamp`);
    // a status:"live" record is the release log for a page that shipped: it must carry both stamps
    if (it.status === 'live' && !(it.publishedAt && it.updatedAt)) qfail(`${path}: ${it.key} is marked live in the schedule with no publishedAt/updatedAt`);
    if ((it.status || 'queued') === 'queued' && it.publishedAt) qfail(`${path}: ${it.key} is still queued but already carries publishedAt ${it.publishedAt}`);
  }
  return j;
}
const QNOTE = 'Release schedule + release log for the Guides pipeline. status "queued" items are the waiting '
  + 'list (one random 20-60 min slot each); a page guides-release.mjs promoted stays in the list as a '
  + 'status "live" record with its slot, publishedAt and updatedAt, so this file alone answers "when did each '
  + 'guide actually go out". Written by scripts/build-guides.mjs (claim), scripts/guides-queue.mjs (edit) and '
  + 'scripts/guides-release.mjs (promote). Do not hand-edit publishAt without running `npm run guides:queue` '
  + 'afterwards: the list is chained, one change moves the rest.';
export function saveQueue(q) {
  q._note = q._note || QNOTE;
  q.updated = today;
  q.key = '<route>|<lang>';
  q.gap = { min: GAP.min, max: GAP.max };
  // One notation for every timestamp this pipeline owns. publishAt never reaches a page, but a slot still
  // written as "2026-12-29T12:11:00.000Z" is the last leftover of the pre-isoSec scheduler, and two
  // spellings of one instant is how a date comparison starts to drift. Same moment, canonical form: this
  // normalizes format only — it cannot move a slot, and publishedAt/updatedAt already arrive as isoSec.
  for (const it of q.items || []) for (const f of ['publishAt', 'publishedAt', 'updatedAt']) {
    if (it[f] && !Number.isNaN(Date.parse(it[f]))) it[f] = isoSec(it[f]);
  }
  mkdirSync(join(QUEUE, '..'), { recursive: true });
  writeFileSync(QUEUE, JSON.stringify(q, null, 2) + '\n', 'utf8');
  return q;
}
// One gap per article, never the same interval twice in a row as a habit: uniform over 20..60 minutes.
export const randGap = () => randomInt(GAP.min, GAP.max + 1);
// Chain publishAt from the previous item so "20-60 minutes apart" is a property of the whole schedule,
// not of one row. Existing timestamps are kept unless retime is asked for.
// anchorFirst puts item 0 exactly at `from` — that is what an explicit `--first <iso>` means ("release this
// one at 18:00"), whereas a fresh claim batch has to wait its own 20-60 minutes before anything goes out.
export function chainSchedule(items, { from = Date.now(), retime = false, anchorFirst = false } = {}) {
  let t = from;
  items.forEach((it, i) => {
    if (!Number.isInteger(it.intervalMin) || it.intervalMin < GAP.min || it.intervalMin > GAP.max) it.intervalMin = randGap();
    if (retime || !it.publishAt) {
      if (anchorFirst && i === 0) it.publishAt = isoSec(from);
      else { t += it.intervalMin * 60000; it.publishAt = isoSec(t); }
    } else t = Math.max(t, Date.parse(it.publishAt));
  });
  return items;
}
export const dueItems = (q, now = Date.now()) => q.items
  .filter(i => (i.status || 'queued') === 'queued' && Date.parse(i.publishAt) <= now)
  .sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt));
// Append fresh claims after the last scheduled item, so two batches in one day do not overlap.
export function enqueueItems(q, entries, { now = Date.now(), anchorFirst = false } = {}) {
  const queued = q.items.filter(i => (i.status || 'queued') === 'queued');
  const base = queued.length ? Math.max(now, ...queued.map(i => Date.parse(i.publishAt))) : now;
  // Within one route the default locale is booked first: x-default points at /en/, so a guide whose en row
  // is still queued may not ship in de/es/fr (src/templates.mjs layout() throws on exactly that). Ordering
  // here means the schedule rarely needs a release-time skip. sort() is stable, so routes keep their order.
  const firstOf = e => (e.lang === DEFAULT_LOCALE ? 0 : 1);
  const ordered = [...entries].sort((a, b) => (a.route === b.route ? firstOf(a) - firstOf(b) : 0));
  const tail = [];
  for (const e of ordered) {
    if (q.items.some(i => i.key === e.key && i.status === 'live')) {
      qfail(`${e.key} is already in the release log — a re-translation updates updatedAt (node scripts/guides-queue.mjs --touch), it does not put a live page back on the schedule`);
    }
    if (queued.some(i => i.key === e.key)) {
      qfail(`queue already holds ${e.key} — a claim cannot be scheduled twice (delete it with: node scripts/guides-queue.mjs --cancel ${e.key})`);
    }
    tail.push({
      key: e.key, route: e.route, lang: e.lang, tool: e.tool, cat: e.cat, priority: e.priority,
      guide_url: e.guide_url, fingerprint: e.fingerprint, status: 'queued', publishedAt: null, updatedAt: null,
      queuedAt: isoSec(now), intervalMin: randGap(), publishAt: null
    });
  }
  chainSchedule(tail, { from: base, anchorFirst });
  q.items = [...q.items, ...tail];
  return tail;
}

// Same rule as the rest of the pipeline: every guard here is paired with the state that must trip it, so a
// guard that stops working is a failing selftest rather than a queue that silently stops refilling.
function selftestRefill() {
  let pass = 0; const fails = [];
  const titles = [];
  const t = (name, fn) => { titles.push(name); try { fn(); pass++; } catch (e) { fails.push(`${name}: ${e.message}`); } };
  const need = (c, m) => { if (!c) throw new Error(m); };
  const claimedMark = { day: '2026-12-30', at: '2026-12-30T07:00:00Z', claimed: ['a|en', 'a|de'] };
  const skippedMark = { day: '2026-12-30', at: '2026-12-30T07:00:00Z', claimed: [] };

  t('a day claims one batch, and only a claiming pass consumes that slot', () => {
    need(judgeRefill({ mark: claimedMark, day: '2026-12-30', waiting: 0 }).run === false, 'a second batch was allowed on the same day');
    need(judgeRefill({ mark: claimedMark, day: '2026-12-30', waiting: 0, forceDay: true }).run === true, '--force-day did not override the marker');
    need(judgeRefill({ mark: claimedMark, day: '2026-12-31', waiting: 0 }).run === true, 'the next day was blocked by yesterday\'s marker');
    const s = judgeRefill({ mark: skippedMark, day: '2026-12-30', waiting: 3 });
    need(s.run === true, `a pass that claimed nothing blocked the day: ${s.why}`);
    need(judgeRefill({ mark: null, day: '2026-12-30', waiting: 3 }).freshDay === true, 'a first-ever pass was not reported as a new day');
  });
  t('the queue buffer decides whether a refill is owed', () => {
    need(judgeRefill({ day: 'd', waiting: 10 }).run === false, 'a full queue (10 >= 10) was refilled anyway');
    need(judgeRefill({ day: 'd', waiting: 9 }).run === true, 'a queue below the buffer was not refilled');
    need(judgeRefill({ day: 'd', waiting: 40, always: true }).run === true, '--always did not force a batch');
    need(judgeRefill({ day: 'd', waiting: 40, threshold: 0 }).run === false, 'threshold 0 was read as "never" instead of "always owe"');
    need(judgeRefill({ day: 'd', waiting: 40, threshold: 10, always: true }).run === true, 'a forced pass was refused');
    for (const bad of [undefined, -1, 2.5, 'ten']) need(judgeRefill({ day: 'd', waiting: 40, threshold: bad }).run === false, `threshold ${bad} was accepted`);
    for (const bad of [undefined, -3, 'x']) need(judgeRefill({ day: 'd', waiting: bad }).run === false, `waiting ${bad} was accepted`);
  });
  t('an untranslated slot is deferred, a real translation is not', () => {
    const why = judgeUntranslated({ lang: 'de', defaultLocale: 'en', sum: 'aa', refSum: 'aa' });
    need(why && /byte-identical/.test(why), `identical de copy slipped through: ${why}`);
    need(judgeUntranslated({ lang: 'de', defaultLocale: 'en', sum: 'ab', refSum: 'aa' }) === null, 'a translated doc was accused');
    need(judgeUntranslated({ lang: 'en', defaultLocale: 'en', sum: 'aa', refSum: 'aa' }) === null, 'the default locale was accused of being English');
    need(judgeUntranslated({ lang: 'de', defaultLocale: 'en', sum: 'aa', refSum: null }) === null, 'a route with no en copy was refused on a comparison it cannot make');
  });
  t('a translation keeps the link structure of the default locale', () => {
    const mk = body => docMarkers({ lede: body, steps: [], why: [], faqs: [] });
    need(judgeMarkers({ lang: 'en', defaultLocale: 'en', marks: mk('a [x](tool)'), refMarks: mk('a [x](tool)') }) === null, 'the default locale was compared with itself');
    need(judgeMarkers({ lang: 'de', defaultLocale: 'en', marks: mk('[a](tool)'), refMarks: null }) === null, 'a route with no en copy was refused on a comparison it cannot make');
    need(judgeMarkers({ lang: 'de', defaultLocale: 'en', marks: mk('[e](tool) [w](word-counter)'), refMarks: mk('[w](word-counter) [e](tool)') }) === null, 'the same markers in another sentence order were refused');
    const drift = judgeMarkers({ lang: 'de', defaultLocale: 'en', marks: mk('[e](tool)'), refMarks: mk('[e](tool) [c](compress-image)') });
    need(drift && /differ from en/.test(drift), `a dropped cross-link passed: ${drift}`);
    need(drift.includes('expected compress-image, tool') && drift.includes('found tool'), `the message did not show both marker sets: ${drift}`);
    const invented = judgeMarkers({ lang: 'fr', defaultLocale: 'en', marks: mk('[e](tool) [x](not-a-live-route)'), refMarks: mk('[e](tool)') });
    need(invented && /not-a-live-route/.test(invented), 'a link the English doc does not have was accepted');
    need(docBody({ lede: 'a', steps: [{ h: 'heading (tool)', p: 'body [x](tool)' }], why: ['w'], faqs: [{ q: 'q', a: 'a [y](other)' }] }) === 'a body [x](tool) w a [y](other)', 'docBody leaked a step heading into the marker scan');
  });
  t('the review list gives every deferred route exactly one next action, and demotes a partly shipped one to partial', () => {
    const r = reviewOf({
      day: '2026-12-30', source: { kind: 'export', path: 'data/guides-roadmap.json', day: '2026-12-20' }, locales: ['en', 'de', 'es', 'fr'],
      copyPending: [{ slug: 'no-copy', tool: 'word-counter' }],
      noCopyLocale: [{ slug: 'partial', tool: 'case-converter', have: ['en', 'de'], missing: ['es', 'fr'] }],
      unmapped: [{ slug: 'never-audited', toolSlug: 'qr-code-generator' }],
      blocked: [{ slug: 'impossible', why: 'no such tool' }], browserUncertain: [], staleTool: [],
      rejected: [{ slug: 'thin', reasons: ['de: only 2 FAQs (need >=3)'] }],
      partial: [{ slug: 'fresh', locales: ['fr'], reasons: ['fr: only 2 FAQs (need >=3)'], queued: ['en', 'de', 'es'] }],
      claimed: [{ slug: 'fresh', locales: ['en', 'de', 'es'] }]
    });
    const r2 = reviewOf({
      day: '2026-12-30', locales: ['en', 'de', 'es', 'fr'],
      noCopyLocale: [{ slug: 'en-only', tool: 'json-formatter', have: ['en'], missing: ['de', 'es', 'fr'] },
        { slug: 'fresh', tool: 'case-converter', have: ['en', 'de', 'es'], missing: ['fr'] }],
      claimed: [{ slug: 'en-only', locales: ['en'] }, { slug: 'fresh', locales: ['en', 'de', 'es'] }],
      partial: [{ slug: 'fresh', locales: ['fr'], reasons: ['fr: only 2 FAQs (need >=3)'], queued: ['en', 'de', 'es'] }]
    });
    need(r.counts.needsCopy === 2, `needsCopy came out ${r.counts.needsCopy}`);
    need(r.needsCopy[0].missing.join(',') === 'en,de,es,fr', 'a route with no copy at all must list every locale');
    need(r.needsCopy[1].docs.join(' ') === 'src/data/guides/es.json -> docs["partial"] src/data/guides/fr.json -> docs["partial"]', `doc pointers are wrong: ${JSON.stringify(r.needsCopy[1].docs)}`);
    need(r.needsAudit[0].toolSlug === 'qr-code-generator', 'the audit list lost the Tool_Slug to look up');
    need(r.notBuildable[0].why === 'no such tool', 'a blocked route lost the reason it is blocked');
    need(r.counts.claimed === 1 && r.counts.refused === 1, `claimed/refused counts ${r.counts.claimed}/${r.counts.refused}`);
    need(r.counts.partial === 1, 'a route that shipped three languages and owes one lost its partial entry');
    // an en-only route ships, so it must move to partial with the locales it still owes — not stay in needsCopy,
    // which would put one route in two buckets and abort the whole refill on the first partial batch
    need(!r2.needsCopy.some(x => x.slug === 'en-only'), 'a claimed route stayed on the needsCopy list');
    const eo = r2.partial.find(x => x.slug === 'en-only');
    need(eo && eo.queued.join(',') === 'en', 'the en-only route lost its partial entry');
    need(eo && eo.reasons.map(s => s.split(':')[0]).join(',') === 'de,es,fr', `the partial lost the owed locales: ${JSON.stringify(eo && eo.reasons)}`);
    need(eo && eo.docs.join(' ') === 'src/data/guides/de.json -> docs["en-only"] src/data/guides/es.json -> docs["en-only"] src/data/guides/fr.json -> docs["en-only"]', `partial doc pointers are wrong: ${JSON.stringify(eo && eo.docs)}`);
    const fr = r2.partial.find(x => x.slug === 'fresh');
    need(r2.partial.length === 2 && fr && fr.reasons.length === 2 && fr.queued.join(',') === 'en,de,es',
      `a route both rejected and missing a locale split into two lines: ${JSON.stringify(fr)}`);
    need(r2.counts.needsCopy === 0 && r2.counts.partial === 2, `counts after the demotion: needsCopy ${r2.counts.needsCopy}, partial ${r2.counts.partial}`);
    let threw = false;
    try { reviewOf({ copyPending: [{ slug: 'x', tool: 't' }], noCopyLocale: [{ slug: 'x', tool: 't', have: ['en'], missing: ['de'] }] }); } catch (e) { threw = /two buckets/.test(e.message); }
    need(threw, 'a route listed in two buckets passed the review builder');
    threw = false;
    try { reviewOf({ claimed: [{ slug: 'x', locales: ['en'] }], rejected: [{ slug: 'x', reasons: ['en: thin'] }] }); } catch (e) { threw = /two buckets/.test(e.message); }
    need(threw, 'a route both claimed and refused passed the review builder');
  });
  t('the pool export round-trips and refuses a truncated sheet', () => {
    const p = join(tmpdir(), `guides-roadmap-selftest-${process.pid}.json`);
    try {
      const rows = COLS.reduce((a, c) => ({ ...a, [c]: c === 'Guide_Route_EN' ? '/en/guides/x/' : `v-${c}` }), {});
      const w = writeRoadmap({ rows: [rows], langs: [{ Lang_Code: 'en', URL_Prefix: '/en/', Rollout_Tier: 'Tier 1 (Primary)', Notes_For_Qoder: '' }], rules: [] }, p, '2026-12-30', 'fixture');
      need(w.rows === 1 && existsSync(p), 'the export wrote nothing');
      const back = loadRoadmap(p);
      need(back.rows[0].Guide_Route_EN === '/en/guides/x/' && back.langs[0].Lang_Code === 'en', 'the round trip lost a column');
      need(back.day === '2026-12-30', 'the export lost its date, so a run could not report how stale the pool is');
      const noCol = { ...rows }; delete noCol.Publish_Status;
      let threw = false; try { writeRoadmap({ rows: [noCol], langs: [{ Lang_Code: 'en' }], rules: [] }, p + '2', '2026-12-30'); } catch { threw = true; }
      need(threw, 'an export missing a contract column was written anyway');
      rmSync(p, { force: true });
      threw = false; try { loadRoadmap(p); } catch (e) { threw = /is missing/.test(e.message); }
      need(threw, 'loadRoadmap returned success for an absent file');
      writeFileSync(p, JSON.stringify({ day: 'x', rows: [], langs: [{ Lang_Code: 'en' }] }), 'utf8');
      threw = false; try { loadRoadmap(p); } catch (e) { threw = /no rows/.test(e.message); }
      need(threw, 'an empty pool passed as a usable one — it would claim nothing and report success');
      writeFileSync(p, JSON.stringify({ day: 'x', rows: [{ Guide_Route_EN: 'x' }], langs: [] }), 'utf8');
      threw = false; try { loadRoadmap(p); } catch (e) { threw = /missing column|no langs/.test(e.message); }
      need(threw, 'a pool missing contract columns or the langs block was accepted');
    } finally { rmSync(p, { force: true }); rmSync(p + '2', { force: true }); }
  });
  t('a claiming pass waits for a running release and ignores a dead one', () => {
    const now = Date.parse('2026-12-31T09:00:00Z');
    const at = mins => new Date(now - mins * 60000).toISOString();
    need(judgeRefillLock({ dry: true, exists: true, at: at(1), now }).stop === false, '--dry-run was blocked; a scan writes nothing and must always be allowed');
    need(judgeRefillLock({ exists: false, now }).stop === false, 'a run with no lock was blocked');
    const held = judgeRefillLock({ exists: true, at: at(3), now });
    need(held.stop === true && !held.warn && /release is running/.test(held.why), `a fresh lock did not stop the pass: ${JSON.stringify(held)}`);
    need(judgeRefillLock({ exists: true, at: at(-5), now }).stop === true, 'a lock stamped in the future (clock skew) was read as free');
    const dead = judgeRefillLock({ exists: true, at: at(20), now });
    need(dead.stop === false && dead.warn === true, `a lock past the TTL still blocked the refill, so a crashed release would wedge the loop: ${JSON.stringify(dead)}`);
    need(judgeRefillLock({ exists: true, at: 'not a date', now }).stop === true, 'an unreadable lock timestamp was treated as no lock');
  });
  t('--roadmap isolates a second pool and never guesses one', () => {
    const d = judgeRoadmap([]);
    need(d.path === ROADMAP && d.explicit === false && !d.error, `no flag no longer means the daily pool: ${JSON.stringify(d)}`);
    const iso = judgeRoadmap(['--roadmap', 'data/guides-roadmap-1000.json']);
    need(iso.path === P('data', 'guides-roadmap-1000.json') && iso.explicit === true && !iso.error,
      `a relative snapshot path did not resolve inside the repo: ${JSON.stringify(iso)}`);
    need(judgeRoadmap(['--roadmap=data/guides-roadmap-1000.json']).path === iso.path, 'the "=" form was ignored');
    need(judgeRoadmap(['--roadmap', 'data/a.json', '--roadmap', 'data/b.json']).path === P('data', 'b.json'),
      'the first --roadmap won, so an override at the prompt was ignored');
    // an empty or missing value must stop the run: falling back to ROADMAP here would import a new workbook
    // over the pool the live queue is draining from, which is the exact thing this flag exists to prevent.
    for (const list of [['--roadmap'], ['--roadmap', '--dry-run'], ['--roadmap=']]) {
      const r = judgeRoadmap(list);
      need(!!r.error, `${JSON.stringify(list)} silently fell back to the default pool instead of stopping`);
    }
    const out = judgeRoadmap(['--roadmap', join(ROOT, '..', 'pool.json')]);
    need(out.error && /outside the repo/.test(out.error), `a snapshot above the repo was accepted: ${JSON.stringify(out)}`);
    const abs = judgeRoadmap(['--roadmap', P('data', 'guides-roadmap-x.json')]);
    need(abs.path === P('data', 'guides-roadmap-x.json') && !abs.error, 'an absolute path inside the repo was refused');
  });

  t('--key=value and --key value reach the same reader, and neither invents a path', () => {
    need(argOpt(['--xlsx', 'C:/pool/a.xlsx'], 'xlsx') === 'C:/pool/a.xlsx', 'the positional form stopped working');
    need(argOpt(['--xlsx=C:/pool/b.xlsx'], 'xlsx') === 'C:/pool/b.xlsx', 'the "=" form was ignored — an explicit pool path would be dropped and the run would claim from whatever workbook it auto-found');
    need(argOpt(['--xlsx', '--dry-run'], 'xlsx') === null, 'the following flag was eaten as the path');
    need(argOpt(['--xlsx='], 'xlsx') === null, 'an empty value read as a path');
    need(argOpt(['--count', '3'], 'limit', '9') === '9', 'an absent key no longer fell back to its default');
    need(argOpt(['--count', '10', '--count', '3'], 'count') === '3', 'the first --count won, so an override at the prompt was ignored');
    need(argOpt(['--count', '10', '--count=1'], 'count') === '1', 'the "=" form did not override an earlier positional value');
    need(argOpt(['--count=10', '--count', '1'], 'count') === '1', 'the positional form did not override an earlier "=" value');
    need(argOpt(['--count=10', '--count'], 'count') === '10', 'a trailing flag with no value destroyed the earlier setting');
  });

  const bad = fails.length;
  for (const f of fails) console.log('  FAIL ' + f);
  console.log(`\n  refill selftest ${bad ? 'FAIL' : 'ok'} — ${pass}/${pass + bad} case(s):`);
  for (const s of titles) console.log('    · ' + s);
  console.log('');
  return bad === 0;
}

// --------------------------------------------------------------------------- registry
// The registry is the ONLY thing build.mjs turns into pages, and it is derived from the ledger's live
// rows — so a queued row cannot reach dist/ or sitemap.xml by accident, and a released row keeps its
// place across batches instead of being replaced by the next ten.
const WB_FIELD = { headKeyword: 'Head_Keyword', longTail: 'Long_Tail_Keyword', intent: 'Search_Intent', anchorEn: 'Anchor_Text_EN', workbookTitleEn: 'Recommended_Guide_Title' };
export function buildRegistry({ ledger, map, rowBySlug = null, copy = null, day = today }) {
  const byRoute = {};
  for (const [key, e] of Object.entries(ledger.entries)) {
    if ((e.status || 'live') !== 'live') continue;
    const route = key.split('|')[0];
    (byRoute[route] = byRoute[route] || []).push(e);
  }
  // a live row without its release stamp is a broken record, not a licence to print today's date
  const stampOf = (e, field, route, lang) => {
    const v = e && e[field];
    if (!v) qfail(`ledger ${route}|${lang} is live with no "${field}" — the page would publish an invented date. Record the real one: node scripts/guides-queue.mjs --touch`);
    return isoSec(v);
  };
  const guides = Object.keys(byRoute).sort().map(route => {
    const m = map.routes[route];
    if (!m || m.status !== 'ready') qfail(`ledger has ${route} but _map.json says "${m ? m.status : 'absent'}" — a live guide may not point at a blocked route`);
    if (!TOOL_IDS.has(m.tool)) qfail(`ledger has ${route} but tool "${m.tool}" is gone from src/data/tools.json`);
    const langs = SITE_LOCALES.filter(l => byRoute[route].some(e => e.lang === l));
    if (!langs.length) qfail(`ledger route ${route} claims no locale the site builds`);
    const row = rowBySlug?.[route];
    const meta = {};
    for (const [k, col] of Object.entries(WB_FIELD)) {
      const fromLedger = byRoute[route].map(e => e[k]).find(Boolean);
      const v = fromLedger ?? (row ? norm(row[col]) : null);
      if (v == null) qfail(`ledger entry for ${route} lacks "${k}" and no workbook row was supplied — run: node scripts/guides-queue.mjs --backfill-metadata`);
      meta[k] = v;
    }
    const priority = byRoute[route].map(e => e.priority).find(Boolean) || (row ? norm(row.Priority).toUpperCase() : null);
    if (!priority) qfail(`ledger entry for ${route} lacks "priority"`);
    return {
      route,
      path: `${GUIDE_BASE}/${route}/`,
      tool: m.tool,
      cat: m.cat || toolCat[m.tool],
      priority,
      ...meta,
      locales: langs,
      // The page's visible "Updated …" line, the TechArticle/HowTo datePublished + dateModified and the
      // sitemap <lastmod> all read these two maps, so a released page can only publish a date its ledger
      // row really recorded. A live row without one fails here instead of shipping the build date.
      published: Object.fromEntries(langs.map(l => [l, stampOf(byRoute[route].find(e => e.lang === l), 'publishedAt', route, l)])),
      updated: Object.fromEntries(langs.map(l => [l, stampOf(byRoute[route].find(e => e.lang === l), 'updatedAt', route, l)]))
    };
  });
  for (const g of guides) {
    if (!g.locales.includes(DEFAULT_LOCALE)) qfail(`guide ${g.route} has no ${DEFAULT_LOCALE} row, so x-default would 404`);
    if (!toolCat[g.tool]) qfail(`guide ${g.route} points at unknown tool ${g.tool}`);
    if (g.cat !== toolCat[g.tool]) qfail(`guide ${g.route} says cat "${g.cat}" but tool ${g.tool} lives in "${toolCat[g.tool]}"`);
    // copy is a build-time dependency: a live row without it would render an empty page
  }
  if (copy) for (const g of guides) {
    const missing = g.locales.filter(l => !copy[l]?.docs?.[g.route]);
    if (missing.length) qfail(`registry lists ${g.route} for ${missing.join(',')} without copy`);
  }
  return {
    _note: `Generated by scripts/build-guides.mjs from the owner keyword workbook + data/guides-manifest.json.`
      + ` Hand edits here are overwritten on the next batch: guide copy lives in src/data/guides/<locale>.json,`
      + ` the route -> real tool audit in src/data/guides/_map.json, the claimed rows in data/guides-manifest.json,`
      + ` and the release schedule in data/publish-queue.json (only status "live" rows reach this file).`,
    generated: day,
    base: GUIDE_BASE,
    guides
  };
}
export function saveRegistry(registry) {
  writeFileSync(REGISTRY, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  return registry;
}
export function saveLedger(ledger) {
  ledger.updated = today;
  ledger.source = POOL.source;   // the pool this run actually read, not whatever the field said last time
  ledger.key = '<route>|<lang>';
  mkdirSync(join(LEDGER, '..'), { recursive: true });
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  return ledger;
}

// --------------------------------------------------------------------------- helpers
export const norm = s => String(s ?? '').trim();
const normTier = s => norm(s).replace(/\s+/g, '').replace(/\(.*?\)/, '').toLowerCase();   // "Tier 1 (Primary)" -> "tier1"
const routeOf = r => {
  // Guide_Route_EN is absolute-ish ("/en/guides/compress-png-to-50kb/"); the locale prefix is the
  // workbook's URL_Prefix rule, so strip it and keep the locale-relative directory.
  const raw = norm(r.Guide_Route_EN).replace(/^\/+/, '');
  const parts = raw.split('/').filter(Boolean);
  if (parts.length < 2) failExit(`Guide_Route_EN "${raw}" is not <locale>/<base>/<route>/`);
  if (parts[0] !== DEFAULT_LOCALE) failExit(`Guide_Route_EN "${raw}" starts with "${parts[0]}", expected the default locale "${DEFAULT_LOCALE}"`);
  return parts.slice(1).join('/').replace(/\/?$/, '/');          // "guides/<slug>/"
};
export const slugOf = r => routeOf(r).replace(/^guides\//, '').replace(/\/$/, '');
const fp = s => createHash('sha256').update(s).digest('hex').slice(0, 12);
export const docFingerprint = doc => fp(JSON.stringify([doc.title, doc.desc, doc.h1, doc.lede,
  doc.steps.map(s => [s.h, s.p]), doc.why, doc.faqs.map(f => [f.q, f.a])]));
const cps = s => [...String(s ?? '')].length;
// The body is what link markers are read from: lede, step prose, the two "why" paragraphs and the FAQ
// answers. Headings and the meta fields never carry a marker, so including them would let a stray bracket
// in a title change the verdict.
export const docBody = doc => [doc.lede, ...(doc.steps || []).map(s => s.p), ...(doc.why || []), ...(doc.faqs || []).map(f => f.a)].join(' ');
export const docMarkers = doc => [...docBody(doc).matchAll(/\]\(([^)]+)\)/g)].map(m => m[1]).sort();

// --------------------------------------------------------------------------- copy validation
// Runs on the routes this batch claims. A guide that fails here is dropped from the batch with a
// reason (it does not silently ship a thin page), because R-02/R-03/R-04 are the owner's rules.
function validateDoc({ route, locale, doc, toolId, map, builtRoutes }) {
  const bad = [];
  const need = (cond, why) => { if (!cond) bad.push(why); };
  need(['title', 'desc', 'h1', 'lede'].every(k => cps(doc[k]) > 0), 'empty title/desc/h1/lede');
  need(cps(doc.title) <= 62, `title ${cps(doc.title)}cp > 62`);
  need(cps(doc.desc) <= 168, `meta description ${cps(doc.desc)}cp > 168`);
  need(Array.isArray(doc.steps) && doc.steps.length >= 3, `only ${doc.steps?.length || 0} how-to steps (need >=3)`);
  need((doc.steps || []).every(s => cps(s.h) && cps(s.p)), 'a step is missing its heading or body');
  need((doc.steps || []).every(s => Object.keys(s).every(k => k === 'h' || k === 'p')), 'a step carries an unexpected key');
  need(Array.isArray(doc.why) && doc.why.length >= 2, 'fewer than 2 "why browser-side" paragraphs');
  need((doc.faqs || []).length >= 3, `only ${doc.faqs?.length || 0} FAQs (need >=3)`);
  need((doc.faqs || []).every(f => cps(f.q) && cps(f.a) && Object.keys(f).every(k => k === 'q' || k === 'a')), 'a FAQ is incomplete');

  const body = docBody(doc);
  const marks = [...body.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)];
  const toolMarks = marks.filter(m => m[2] === 'tool');
  need(marks.length >= 3, `only ${marks.length} internal anchor(s) in the body (need >=3)`);
  need(toolMarks.length >= 2, `only ${toolMarks.length} anchor(s) to the tool page (need >=2)`);
  need((doc.steps || []).some(s => /\]\(tool\)/.test(s.p)), 'no tool anchor inside the steps (one must be above the fold, one in the steps)');
  need(/[^\]]+\]\(guide:([^\)]+)\)/.test(body) || marks.some(m => m[2] !== 'tool'), 'no cross-link to a sibling guide or a second tool');
  need(toolMarks.every(m => cps(m[1]) >= 3), 'a tool anchor has empty anchor text');
  for (const m of marks) {
    if (m[2] === 'tool') continue;
    if (m[2].startsWith('guide:')) need(builtRoutes.has(m[2].slice(6)), `guide:${m[2].slice(6)} is not a route this run builds in ${locale}`);
    else need(TOOL_IDS.has(m[2]), `anchor target "${m[2]}" is not a tool id in src/data/tools.json`);
  }
  // the workbook's own title is a suggestion, not a string to paste; catch an accidental copy
  const row = map.routes[route];
  need(row && row.status === 'ready', `route is ${row ? row.status : 'absent'} in _map.json`);
  need(row && row.tool === toolId, `_map.json tool "${row?.tool}" != batch tool "${toolId}"`);
  return bad;
}

// --------------------------------------------------------------------------- selection
function main() {
  if (flag('selftest')) process.exit(selftestRefill() ? 0 : 1);
  if (flag('export-roadmap')) return exportRoadmapCli(roadmapTarget());
  const refill = flag('refill');
  const dry = flag('dry-run');
  const mapOnly = flag('map-only');
  const count = Number(opt('count', String(refill ? REFILL.count : 10)));
  if (!Number.isInteger(count) || count < 1) failExit(`--count must be a positive integer, got "${opt('count')}"`);

  // ---- 0. daily gate: a cron may run this every hour and still claim at most one batch a day ----
  let gate = null, mark = null, waiting = 0;
  if (refill) {
    try { mark = existsSync(REFILL_MARK) ? JSON.parse(readFileSync(REFILL_MARK, 'utf8')) : null; }
    catch (e) { failExit(`${rel(REFILL_MARK)} is not readable JSON (${e.message}) — delete it or pass --force-day`); }
    // Released records are history, not backlog: only a status "queued" slot is still waiting to ship.
    waiting = loadQueue().items.filter(i => (i.status || 'queued') === 'queued').length;
    gate = judgeRefill({ mark, day: today, waiting, threshold: Number(opt('threshold', String(REFILL.threshold))), forceDay: flag('force-day'), always: flag('always') });
    if (!gate.run) {
      console.log(`\nClearLight daily refill — ${isoSec(Date.now())}`);
      console.log(`  skip     ${gate.why}`);
      console.log(`  queue    ${waiting} page(s) waiting · release one with: npm run guides:release`);
      // A skipped scan is exactly when the daily glance still needs the to-do list, so echo the last
      // written review instead of ending on "nothing to add". Read-only: no workbook, no writes.
      if (existsSync(REVIEW)) {
        let r = null;
        try { r = JSON.parse(readFileSync(REVIEW, 'utf8')); } catch { r = null; }
        if (r && r.counts) console.log(`  review   ${rel(REVIEW)} as of ${r.day || 'unknown date'}: ${r.counts.needsCopy || 0} route(s) need copy · ${r.counts.needsAudit || 0} keyword(s) to audit · ${r.counts.notBuildable || 0} stay off the site`);
        else console.log(`  review   ${rel(REVIEW)} is unreadable — rewrite it with the scan below`);
        console.log(`           fresh list from the pool: node scripts/build-guides.mjs --refill --always --dry-run${judgeRoadmap(argv).explicit ? ' --roadmap ' + rel(roadmapTarget()).split(sep).join('/') : ''}\n`);
      } else console.log('');
      return;                       // a skip needs no workbook at all, so the cron keeps working while the .xlsx is away
    }
  }

  // ---- 0b. where the keyword pool comes from ----
  // Precedence is one rule: an explicit instruction beats auto-discovery. --xlsx names the workbook; --roadmap
  // names a snapshot and, given on its own, means "this run's pool is that file" — the owner workbook in
  // ~/Downloads is NOT consulted, because an inventory of an isolated pool that quietly read the live pool
  // would be the one mistake this knob exists to prevent. With neither, the workbook is searched and the
  // default snapshot is the fallback.
  const cands = workbookCandidates();
  const told = opt('xlsx') || process.env.GUIDES_XLSX;
  if (!told && (argv.includes('--xlsx') || argv.some(a => a.startsWith('--xlsx=')))) failExit('--xlsx was given without a path. Use --xlsx "C:\\path\\file.xlsx" (or set GUIDES_XLSX), or drop it to read the auto-found workbook / the local snapshot.');
  if (told && !existsSync(told)) failExit(`"${told}" (--xlsx / GUIDES_XLSX) does not exist.\n  searched: ${cands.join('\n            ')}\n  an explicit path is honoured, never silently swapped for the local snapshot.`);
  let wb, src;
  const snap = roadmapTarget();
  const isolated = judgeRoadmap(argv).explicit;   // --roadmap given: this run's pool IS that snapshot
  const xlsxPath = told ? told : (isolated ? null : cands.find(existsSync));
  if (xlsxPath && existsSync(xlsxPath)) { wb = loadWorkbook(xlsxPath, cands); src = { kind: 'xlsx', path: String(xlsxPath).split(/[\\/]/).pop(), day: today }; }
  else if (existsSync(snap)) { wb = loadRoadmap(snap); src = { kind: 'export', path: rel(snap).split(sep).join('/'), day: wb.day }; }
  else failExit(isolated
    ? `--roadmap "${rel(snap).split(sep).join('/')}" is the pool for this run and the file is absent. Make it while the workbook is reachable:\n    node scripts/build-guides.mjs --export-roadmap --roadmap ${rel(snap).split(sep).join('/')}`
    : `no keyword pool to read.\n  workbook searched:\n    ${cands.join('\n    ')}\n  and ${rel(snap).split(sep).join('/')} is absent. While the workbook is reachable, snapshot it once with:\n    node scripts/build-guides.mjs --export-roadmap`);
  POOL.source = src.kind === 'xlsx' ? 'clearlighttools-seo-keywords-master.xlsx / Keywords_Master'
    : `${src.path} (exported ${src.day || 'unknown date'}) / Keywords_Master`;

  const priorityFilter = opt('priority') ? norm(opt('priority')).toUpperCase() : null;
  if (priorityFilter && !['P0', 'P1', 'P2'].includes(priorityFilter)) failExit(`--priority must be P0, P1 or P2`);
  const tierFilter = opt('tiers') ? normTier(opt('tiers')) : null;
  const localeFilter = opt('locales') ? norm(opt('locales')).split(',').map(s => s.trim()).filter(Boolean) : null;

  const missingCols = COLS.filter(c => !(c in wb.rows[0]));
  if (missingCols.length) failExit(`Keywords_Master is missing column(s): ${missingCols.join(', ')}`);
  const map = loadMap();
  const copy = loadCopy();
  const ledger = loadLedger();

  // ---- 1. workbook locales vs what the repo builds (reported, never guessed) ----
  const wbLocales = wb.langs.map(l => norm(l.Lang_Code)).filter(Boolean);
  const wbPrefix = Object.fromEntries(wb.langs.map(l => [norm(l.Lang_Code), norm(l.URL_Prefix)]));
  const wbTier = Object.fromEntries(wb.langs.map(l => [norm(l.Lang_Code), norm(l.Rollout_Tier)]));
  const wbNotes = Object.fromEntries(wb.langs.map(l => [norm(l.Lang_Code), norm(l.Notes_For_Qoder)]));
  const notBuilt = wbLocales.filter(l => !SITE_LOCALES.includes(l));
  const notInWorkbook = SITE_LOCALES.filter(l => !wbLocales.includes(l));

  // ---- 2. copy languages available vs requested ----
  let runLocales = Object.keys(copy).filter(l => SITE_LOCALES.includes(l));
  if (localeFilter) {
    const unknown = localeFilter.filter(l => !SITE_LOCALES.includes(l));
    if (unknown.length) console.log(`\n  NOTE --locales ignores ${unknown.join(', ')}: config/site.json does not build them.`);
    runLocales = runLocales.filter(l => localeFilter.includes(l));
  }
  if (tierFilter) {
    const tierLocales = wbLocales.filter(l => normTier(wbTier[l]) === tierFilter);
    const drop = runLocales.filter(l => !tierLocales.includes(l));
    runLocales = runLocales.filter(l => tierLocales.includes(l));
    if (drop.length) console.log(`\n  NOTE --tiers ${opt('tiers')} restricts the run to ${tierLocales.join(', ')}; skipped ${drop.join(', ')} (workbook tier: ${drop.map(l => wbTier[l] || '?').join(', ')}).`);
  }
  for (const l of runLocales) {
    if (wbPrefix[l] && wbPrefix[l] !== `/${l}/`) failExit(`workbook URL_Prefix for ${l} is "${wbPrefix[l]}", the build writes /${l}/ — reconcile before generating`);
  }

  // ---- 3. mapping diff: every Pending row, classified ----
  const seen = new Set();
  const rows = wb.rows.filter(r => {
    const k = slugOf(r);
    if (seen.has(k)) return false;                       // duplicate route in the sheet: keep the first
    seen.add(k);
    return norm(r.Publish_Status).toLowerCase() === 'pending';
  });
  const diff = { ready: [], staleTool: [], copyPending: [], unmapped: [], blocked: [], browserUncertain: [], noCopyLocale: [] };
  for (const r of rows) {
    const slug = slugOf(r);
    const m = map.routes[slug];
    if (!m) { diff.unmapped.push({ slug, row: r }); continue; }
    if (m.status === 'blocked') { diff.blocked.push({ slug, why: m.why }); continue; }
    if (m.status === 'browser-uncertain') { diff.browserUncertain.push({ slug, why: m.why }); continue; }
    if (!m.tool || !TOOL_IDS.has(m.tool)) { diff.staleTool.push({ slug, tool: m.tool, why: m.why || 'mapped tool id is not in src/data/tools.json' }); continue; }
    const withCopy = runLocales.filter(l => copy[l].docs[slug]);
    if (!withCopy.length) { diff.copyPending.push({ slug, tool: m.tool }); continue; }
    if (withCopy.length < runLocales.length) diff.noCopyLocale.push({ slug, tool: m.tool, have: withCopy, missing: runLocales.filter(l => !withCopy.includes(l)) });
    diff.ready.push({ slug, tool: m.tool, cat: m.cat || toolCat[m.tool], status: m.status, row: r, withCopy });
  }
  // routes whose mapped tool id no longer exists, even if the sheet already says Built
  const staleAll = Object.entries(map.routes).filter(([, m]) => m.tool && !TOOL_IDS.has(m.tool));

  console.log(`\nClearLight ${refill ? 'daily refill' : 'Guides batch'} — pool ${src.kind === 'xlsx' ? 'workbook' : 'snapshot'} ${src.path}`);
  const snapRel = rel(snap).split(sep).join('/');
  if (src.kind === 'export') {
    const age = src.day ? Math.floor((Date.now() - Date.parse(src.day + 'T00:00:00Z')) / 86400000) : null;
    console.log(`  snapshot      ${src.path} exported ${src.day || 'without a date'}${age === null ? '' : ` (${age}d old)`} — refresh it with: node scripts/build-guides.mjs --export-roadmap${isolated ? ' --roadmap ' + snapRel : ''}`);
  } else if (isolated) {
    console.log(`  snapshot      --xlsx wins over --roadmap: ${src.path} was read and ${snapRel} was left alone. Drop --xlsx to run against the snapshot.`);
  }
  console.log(`  batch rules   ${wb.rules.length} row(s) in Qoder_Batch_Rules, ${wb.rows.length} keyword rows (${rows.length} Pending)`);
  console.log(`  locales       run ${runLocales.join(',') || '(none)'}   site ${SITE_LOCALES.length}   workbook ${wbLocales.length}`);
  if (notBuilt.length) console.log(`  workbook locales the repo does NOT build: ${notBuilt.map(l => `${l} (${wbTier[l]})`).join(', ')}`);
  if (notInWorkbook.length) console.log(`  repo locales absent from the workbook: ${notInWorkbook.join(', ')}`);
  if (staleAll.length) console.log(`  STALE TOOL MAP ${staleAll.length}: ${staleAll.map(([s, m]) => `${s}->${m.tool}`).join(', ')}`);

  console.log(`\n  映射差异清单 / mapping diff (Pending rows only)`);
  console.log(`    ready          ${diff.ready.length}`);
  console.log(`    copy-pending   ${diff.copyPending.length}${diff.copyPending.length ? '  -> ' + diff.copyPending.slice(0, 12).map(x => `${x.slug}(${x.tool})`).join(' ') : ''}`);
  console.log(`    unmapped       ${diff.unmapped.length}${diff.unmapped.length ? '  -> ' + diff.unmapped.slice(0, 12).map(x => `${x.slug}[${x.row.Tool_Slug}]`).join(' ') : ''}`);
  console.log(`    stale tool id  ${diff.staleTool.length}${diff.staleTool.length ? '  -> ' + diff.staleTool.map(x => `${x.slug}->${x.tool}`).join(' ') : ''}`);
  console.log(`    blocked        ${diff.blocked.length}${diff.blocked.length ? '  -> ' + diff.blocked.map(x => x.slug).join(' ') : ''}`);
  console.log(`    browser-limit  ${diff.browserUncertain.length}${diff.browserUncertain.length ? '  -> ' + diff.browserUncertain.map(x => x.slug).join(' ') : ''}`);
  // A route with copy for some locales only is not a failure: the ones that read well go out, the rest are
  // listed here so the authoring pass knows exactly what is owed. It used to be counted and never printed.
  console.log(`    copy-partial   ${diff.noCopyLocale.length}${diff.noCopyLocale.length ? '  -> ' + diff.noCopyLocale.map(x => `${x.slug}(have ${x.have.join('/')} miss ${x.missing.join('/')})`).join(' ') : ''}`);
  for (const x of diff.staleTool) console.log(`      WHY ${x.slug}: ${x.why}`);
  for (const x of diff.blocked) console.log(`      WHY ${x.slug}: ${x.why}`);
  for (const x of diff.browserUncertain) console.log(`      WHY ${x.slug}: ${x.why}`);
  for (const x of diff.unmapped) console.log(`      TODO ${x.slug}: Tool_Slug "${x.row.Tool_Slug}" was never audited into _map.json`);
  if (mapOnly) { console.log('\n  --map-only: nothing written.\n'); return; }

  // ---- 4. order P0 -> P1 -> P2, take the next N not already in the ledger ----
  const rank = { P0: 0, P1: 1, P2: 2 };
  const pool = diff.ready
    .filter(x => !priorityFilter || norm(x.row.Priority).toUpperCase() === priorityFilter)
    .sort((a, b) => (rank[norm(a.row.Priority).toUpperCase()] ?? 9) - (rank[norm(b.row.Priority).toUpperCase()] ?? 9));
  const picked = [];
  const skippedLedger = [];
  const rejected = [];
  // Locales that failed their own copy check while the route still goes out in the languages that passed.
  // This is the "只把文案校验通过的语种推进 queued" rule: a thin German draft never blocks the French page.
  const deferredLocales = [];
  // a guide may cross-link a sibling route; that route has to be one the map says is buildable
  const buildable = new Set(diff.ready.map(x => x.slug));
  for (const x of pool) {
    if (picked.length >= count) break;
    const want = runLocales.filter(l => x.withCopy.includes(l));
    if (!want.length) { skippedLedger.push({ slug: x.slug, why: 'no locale left with copy' }); continue; }
    const fresh = want.filter(l => flag('force') || !ledger.entries[`${x.slug}|${l}`]);
    if (!fresh.length) { skippedLedger.push({ slug: x.slug, why: `already claimed for ${want.join(',')}` }); continue; }
    const reasons = [];
    const okLocales = [];
    // compare every non-default locale against the default one: identical fingerprints mean nobody translated it
    const refDoc = copy[DEFAULT_LOCALE]?.docs?.[x.slug];
    const refSum = refDoc ? docFingerprint(refDoc) : null;
    const refMarks = refDoc ? docMarkers(refDoc) : null;
    for (const l of fresh) {
      const doc = copy[l].docs[x.slug];
      const why = judgeUntranslated({ lang: l, defaultLocale: DEFAULT_LOCALE, sum: docFingerprint(doc), refSum })
        || judgeMarkers({ lang: l, defaultLocale: DEFAULT_LOCALE, marks: docMarkers(doc), refMarks });
      const bad = why ? [why] : validateDoc({ route: x.slug, locale: l, doc, toolId: x.tool, map, builtRoutes: buildable });
      if (bad.length) reasons.push(...bad.map(b => `${l}: ${b}`)); else okLocales.push(l);
    }
    // x-default points at the default locale and every sibling is released after it, so a route whose en copy
    // is broken cannot queue de/es/fr either — that one goes back whole, with its reasons.
    const defSettled = okLocales.includes(DEFAULT_LOCALE) || !!ledger.entries[`${x.slug}|${DEFAULT_LOCALE}`];
    if (!defSettled) { rejected.push({ slug: x.slug, reasons: reasons.length ? reasons : [`${DEFAULT_LOCALE}: no copy in src/data/guides/${DEFAULT_LOCALE}.json`] }); continue; }
    if (!okLocales.length) { rejected.push({ slug: x.slug, reasons }); continue; }
    if (reasons.length) deferredLocales.push({ slug: x.slug, tool: x.tool, reasons, queued: okLocales });
    picked.push({ ...x, locales: okLocales });
  }

  console.log(`\n  batch (${priorityFilter || 'P0>P1>P2'}, up to ${count}) -> ${picked.length} route(s)`);
  for (const x of picked) {
    console.log(`    + ${x.slug.padEnd(26)} ${norm(x.row.Priority)}  ->  /${DEFAULT_LOCALE}/${routeOf(x.row)}  tool=${x.tool}  locales=${x.locales.join(',')}`);
  }
  if (skippedLedger.length) console.log(`    ledger skip ${skippedLedger.length}: ${skippedLedger.map(s => `${s.slug} (${s.why})`).join('; ')}`);
  for (const x of rejected) {
    console.log(`    REJECT ${x.slug}`);
    for (const r of x.reasons.slice(0, 8)) console.log(`      ${r}`);
  }
  // ---- 3b. the authoring to-do list: written on every path that scanned the pool, claiming or not ----
  const pad2 = s => String(s).padEnd(26);
  const reviewBuild = (added = []) => reviewOf({
    day: today, source: src, locales: runLocales, ready: diff.ready,
    copyPending: diff.copyPending, noCopyLocale: diff.noCopyLocale,
    unmapped: diff.unmapped.map(x => ({ slug: x.slug, toolSlug: norm(x.row.Tool_Slug) })),
    blocked: diff.blocked, browserUncertain: diff.browserUncertain, staleTool: diff.staleTool,
    rejected, partial: deferredLocales,
    claimed: picked.map(x => ({
      slug: x.slug, tool: x.tool, priority: norm(x.row.Priority), locales: x.locales,
      slots: added.filter(i => i.route === x.slug).map(i => `${i.lang} ${i.publishAt}`)
    }))
  });
  const reportReview = r => {
    console.log(`\n  待校对清单 / what the authoring pass owes (data/guides-review.json)`);
    console.log(`    needs copy    ${r.counts.needsCopy} route(s) mapped and ready but without complete copy`);
    for (const x of r.needsCopy.slice(0, 12)) console.log(`      ${pad2(x.slug)} missing ${x.missing.join(',')}  ->  ${x.docs[0]}${x.docs.length > 1 ? ` (+${x.docs.length - 1} more)` : ''}`);
    console.log(`    needs audit   ${r.counts.needsAudit} Pending row(s) whose Tool_Slug was never audited into _map.json`);
    for (const x of r.needsAudit.slice(0, 8)) console.log(`      ${pad2(x.slug)} Tool_Slug ${x.toolSlug} -> add ready / blocked / browser-uncertain to src/data/guides/_map.json`);
    if (r.counts.refused) console.log(`    refused       ${r.counts.refused} route(s) failed their own copy check (REJECT lines above) — not queued`);
    for (const x of r.partial) console.log(`    partial       ${x.slug}: queued ${x.queued.join(',')} · deferred ${[...new Set(x.reasons.map(s => s.split(':')[0]))].join(',')}${x.docs && x.docs.length ? ` -> ${x.docs.join(', ')}` : ' (see reasons)'}`);
    console.log(`    not buildable ${r.counts.notBuildable} route(s) stay off the site entirely (blocked / browser-limit / stale tool)`);
  };
  const saveReview = (r, dryRun) => {
    if (dryRun) { console.log('  --dry-run: data/guides-review.json not written.'); return; }
    mkdirSync(join(REVIEW, '..'), { recursive: true });
    writeFileSync(REVIEW, JSON.stringify(r, null, 2) + '\n', 'utf8');
    console.log(`  wrote ${rel(REVIEW)}  ${r.counts.needsCopy} to author · ${r.counts.needsAudit} to audit · ${r.counts.claimed} claimed`);
  };
  if (!picked.length) {
    const r = reviewBuild();
    reportReview(r); saveReview(r, dry);
    console.log(`\n  nothing to claim — no registry write.${mapOnly ? '' : ' The pool above is the daily work list.'}\n`);
    return;
  }

  // ---- 5. ledger (status "queued") -> schedule -> registry (live rows only) ----
  // The ledger is the truth about what has been claimed; the registry is regenerated from it so a
  // second batch ADDS to yesterday's guides instead of replacing them (a replacing registry would
  // silently de-list live pages from the sitemap). Claimed rows start as "queued", so they are
  // validated and booked but NOT built: guides-release.mjs turns them "live", one at a time.
  const rowBySlug = {};
  for (const r of wb.rows) { const s = slugOf(r); if (!rowBySlug[s]) rowBySlug[s] = r; }
  const now = Date.now();
  const publishNow = flag('publish-now');
  const claimed = [];
  for (const x of picked) {
    for (const l of x.locales) {
      const key = `${x.slug}|${l}`;
      const doc = copy[l].docs[x.slug];
      const prev = ledger.entries[key] || {};
      const sum = docFingerprint(doc);
      const entry = {
        tool_slug: norm(x.row.Tool_Slug),
        tool: x.tool,
        cat: x.cat,
        priority: norm(x.row.Priority).toUpperCase(),
        route: x.slug,
        lang: l,
        // A re-claim (--force, or copy that changed after release) must not un-publish a live page.
        status: prev.status === 'live' || publishNow ? 'live' : 'queued',
        // the workbook columns are copied in so a release run needs no .xlsx (the roadmap stays out of
        // the repo); buildRegistry falls back to the workbook only for rows claimed before this existed.
        headKeyword: norm(x.row.Head_Keyword),
        longTail: norm(x.row.Long_Tail_Keyword),
        intent: norm(x.row.Search_Intent),
        anchorEn: norm(x.row.Anchor_Text_EN),
        workbookTitleEn: norm(x.row.Recommended_Guide_Title),
        generated: prev.sum === sum ? (prev.generated || today) : today,
        sum,
        fingerprint: sum,
        guide_url: `/${l}/${GUIDE_BASE}/${x.slug}/`
      };
      if (entry.status === 'live') {
        // A row that was already live keeps its original publication instant; only a COPY change (the
        // fingerprint moved) bumps updatedAt. A batch run must never re-date a page it did not change.
        entry.publishedAt = prev.publishedAt || isoSec(now);
        const moved = !!prev.fingerprint && prev.fingerprint !== sum;
        entry.updatedAt = moved ? isoSec(now) : (prev.updatedAt || entry.publishedAt);
      } else {
        entry.publishedAt = prev.publishedAt || null;
        entry.updatedAt = prev.updatedAt || null;
      }
      ledger.entries[key] = entry;
      claimed.push({ key, ...entry });
    }
  }
  const queue = loadQueue();
  const toQueue = claimed.filter(e => e.status === 'queued');
  const added = toQueue.length ? enqueueItems(queue, toQueue, { now }) : [];
  if (publishNow) {
    const keys = new Set(claimed.map(e => e.key));
    queue.items = queue.items.filter(i => !keys.has(i.key));
  }
  const registry = buildRegistry({ ledger, map, rowBySlug, copy, day: today });

  const review = reviewBuild(added);
  reportReview(review);
  if (dry) {
    console.log(`\n  --dry-run: nothing written.`);
    console.log(`    ${rel(REGISTRY)}  ${registry.guides.length} live guide route(s) (queued rows never reach it)`);
    console.log(`    ${rel(LEDGER)}    ${Object.keys(ledger.entries).length} entries: +${claimed.length} this batch (${toQueue.length} queued, ${claimed.length - toQueue.length} live${publishNow ? ' via --publish-now' : ''})`);
    console.log(`    ${rel(QUEUE)}     ${queue.items.length} scheduled: +${added.length} at a random ${GAP.min}-${GAP.max} min gap`);
    for (const it of added) console.log(`      ${it.publishAt}  +${String(it.intervalMin).padStart(2)}min  ${it.key}`);
    saveReview(review, true);
    console.log(`    release with: npm run guides:release   (one due page per run, no sleeping)`);
    return;
  }
  // Nothing above writes; everything below does. A release running at the same moment (the timers make that
  // routine, not theoretical) owns these files for the length of its run, so claiming now would hand back a
  // ledger without the page it just promoted.
  const lockAt = existsSync(LOCK)
    ? (() => { try { return JSON.parse(readFileSync(LOCK, 'utf8')).at || null; } catch { return null; } })()
    : null;
  const writeGate = judgeRefillLock({ exists: existsSync(LOCK), at: lockAt, dry: false });
  if (writeGate.stop) failExit(`not claimed, nothing written.\n  ${writeGate.why}`);
  if (writeGate.warn) console.log(`\n  note     ${writeGate.why}\n`);
  saveLedger(ledger);
  saveQueue(queue);
  // The registry is what build.mjs renders, so a claim that turned any row live (--publish-now, or a
  // re-claim of a live route) has to reach this file in the same run. It used to be computed, printed and
  // never written — harmless while every claimed row stayed "queued", wrong the moment one did not.
  saveRegistry(registry);
  saveReview(review, false);
  if (refill) {
    writeFileSync(REFILL_MARK, JSON.stringify({
      _note: 'One claiming pass per day for scripts/build-guides.mjs --refill. A pass that claimed nothing is '
        + 'not recorded here, so the daily cron retries until the pool is filled.',
      day: today, at: isoSec(now), source: src, waitingBefore: waiting,
      claimed: picked.map(x => x.slug), queuedRows: toQueue.length
    }, null, 2) + '\n', 'utf8');
    console.log(`  wrote ${rel(REFILL_MARK)}  day ${today}, ${picked.length} route(s) claimed`);
  }
  const bytes = (p) => readFileSync(p).length;
  console.log(`\n  wrote ${rel(REGISTRY)}  ${registry.guides.length} live guides  ${bytes(REGISTRY)} bytes`);
  console.log(`  wrote ${rel(LEDGER)}  ${Object.keys(ledger.entries).length} entries  ${bytes(LEDGER)} bytes`);
  console.log(`  wrote ${rel(QUEUE)}  ${queue.items.length} records  ${bytes(QUEUE)} bytes`);
  if (added.length) console.log(`  first release ${added[0].publishAt} — last ${added[added.length - 1].publishAt}`);
  console.log(`  next: npm run build && npm run check   (release: npm run guides:release)\n`);
}

// Importable without running the batch: guides-queue.mjs and guides-release.mjs reuse loadLedger,
// buildRegistry, loadQueue and the copy validator from this file.
const invokedDirectly = (() => {
  const self = process.argv[1];
  if (!self) return false;
  try { return realpathSync(self) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (invokedDirectly) runCli();
// main() is synchronous today; the wrapper keeps a thrown GuideError (a data problem the queue helpers
// report instead of exiting) printed like every other FATAL line, whatever calls it.
async function runCli() {
  try { await main(); } catch (e) { failExit(e instanceof GuideError ? e.message : ((e && e.stack) || String(e))); }
}
