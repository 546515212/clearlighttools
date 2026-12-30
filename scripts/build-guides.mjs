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
// browser-uncertain / copy-pending / not-a-built-locale and never half-built. Machine-filled English
// placeholders for a missing translation are the failure mode this script is designed to refuse.
//
//   node scripts/build-guides.mjs --dry-run                 what would be claimed today, no writes
//   node scripts/build-guides.mjs                           claim the batch, write registry + ledger
//   node scripts/build-guides.mjs --count 10 --priority P0  explicit batch size / tier window
//   node scripts/build-guides.mjs --tiers Tier1             only workbook Tier 1 locales (en es de fr)
//   node scripts/build-guides.mjs --locales en,es           narrow the locale set for this run
//   node scripts/build-guides.mjs --map-only                just print the workbook <-> repo diff
//   node scripts/build-guides.mjs --force                   re-claim rows already in the ledger
//
// The workbook itself is deliberately NOT in the repo: it is the owner's keyword roadmap (and a public
// repo is a bad place for it, or for the machine path it lives on). It is found per run as: --xlsx,
// then $GUIDES_XLSX, then <repo>/clearlighttools-seo-keywords-master.xlsx, ~/Downloads/, ~/Desktop/, ~/.
// With none of those present the script lists what it searched and stops — it never invents rows.
// ---------------------------------------------------------------------------
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { createHash, randomInt } from 'node:crypto';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './lib-node.mjs';
import { readWorkbook, toObjects } from './lib-xlsx.mjs';

const argv = process.argv.slice(2);
const opt = (n, d = null) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const flag = n => argv.includes('--' + n);

const P = (...a) => join(ROOT, ...a);
export const COPY_DIR = P('src', 'data', 'guides');
export const REGISTRY = P('src', 'data', 'guides.json');
export const LEDGER = P('data', 'guides-manifest.json');
export const QUEUE = P('data', 'publish-queue.json');
export const LOCK = P('data', 'guides-release.lock');
// The release drip the owner asked for: one page every 20-60 minutes, never a fixed cadence.
export const GAP = { min: 20, max: 60 };
// The workbook is the owner's keyword roadmap; it is deliberately NOT committed (public repo, and a
// spreadsheet of trading secrets has no business on a CDN). Located per run instead of hardcoded to one
// machine: --xlsx, then $GUIDES_XLSX, then <repo>/, ~/Downloads/, ~/Desktop/, ~/.
const WORKBOOK_NAME = 'clearlighttools-seo-keywords-master.xlsx';
export function workbookCandidates() {
  const home = homedir();
  return [opt('xlsx'), process.env.GUIDES_XLSX, P(WORKBOOK_NAME),
    join(home, 'Downloads', WORKBOOK_NAME), join(home, 'Desktop', WORKBOOK_NAME), join(home, WORKBOOK_NAME)].filter(Boolean);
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
  ledger.source = 'clearlighttools-seo-keywords-master.xlsx / Keywords_Master';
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

  const body = [doc.lede, ...(doc.steps || []).map(s => s.p), ...(doc.why || []), ...(doc.faqs || []).map(f => f.a)].join(' ');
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
  const cands = workbookCandidates();
  const told = opt('xlsx') || process.env.GUIDES_XLSX;
  const xlsxPath = told ? told : cands.find(existsSync);
  if (!xlsxPath || !existsSync(xlsxPath)) {
    failExit(`workbook not found: ${told || '(searched ' + cands.length + ' default locations)'}\n  searched:\n    ${cands.join('\n    ')}\n  pass --xlsx <path> or set GUIDES_XLSX. The roadmap file is not in the repo on purpose.`);
  }
  const count = Number(opt('count', '10'));
  if (!Number.isInteger(count) || count < 1) failExit(`--count must be a positive integer, got "${opt('count')}"`);
  const priorityFilter = opt('priority') ? norm(opt('priority')).toUpperCase() : null;
  if (priorityFilter && !['P0', 'P1', 'P2'].includes(priorityFilter)) failExit(`--priority must be P0, P1 or P2`);
  const tierFilter = opt('tiers') ? normTier(opt('tiers')) : null;
  const localeFilter = opt('locales') ? norm(opt('locales')).split(',').map(s => s.trim()).filter(Boolean) : null;
  const dry = flag('dry-run');
  const mapOnly = flag('map-only');

  const wb = loadWorkbook(xlsxPath, cands);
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

  console.log(`\nClearLight Guides batch — workbook ${xlsxPath.replace(/^.*[\\/]/, '')}`);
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
  // a guide may cross-link a sibling route; that route has to be one the map says is buildable
  const buildable = new Set(diff.ready.map(x => x.slug));
  for (const x of pool) {
    if (picked.length >= count) break;
    const want = runLocales.filter(l => x.withCopy.includes(l));
    if (!want.length) { skippedLedger.push({ slug: x.slug, why: 'no locale left with copy' }); continue; }
    const fresh = want.filter(l => flag('force') || !ledger.entries[`${x.slug}|${l}`]);
    if (!fresh.length) { skippedLedger.push({ slug: x.slug, why: `already claimed for ${want.join(',')}` }); continue; }
    const reasons = [];
    for (const l of fresh) {
      const doc = copy[l].docs[x.slug];
      for (const b of validateDoc({ route: x.slug, locale: l, doc, toolId: x.tool, map, builtRoutes: buildable })) {
        reasons.push(`${l}: ${b}`);
      }
    }
    if (reasons.length) { rejected.push({ slug: x.slug, reasons }); continue; }
    picked.push({ ...x, locales: fresh });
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
  if (!picked.length) { console.log('\n  nothing to claim — no registry write.\n'); return; }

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

  const rel = p => String(p).replace(ROOT + sep, '');
  if (dry) {
    console.log(`\n  --dry-run: nothing written.`);
    console.log(`    ${rel(REGISTRY)}  ${registry.guides.length} live guide route(s) (queued rows never reach it)`);
    console.log(`    ${rel(LEDGER)}    ${Object.keys(ledger.entries).length} entries: +${claimed.length} this batch (${toQueue.length} queued, ${claimed.length - toQueue.length} live${publishNow ? ' via --publish-now' : ''})`);
    console.log(`    ${rel(QUEUE)}     ${queue.items.length} scheduled: +${added.length} at a random ${GAP.min}-${GAP.max} min gap`);
    for (const it of added) console.log(`      ${it.publishAt}  +${String(it.intervalMin).padStart(2)}min  ${it.key}`);
    console.log(`    release with: npm run guides:release   (one due page per run, no sleeping)`);
    return;
  }
  saveLedger(ledger);
  saveQueue(queue);
  const bytes = (p) => readFileSync(p).length;
  console.log(`\n  wrote ${rel(REGISTRY)}  ${registry.guides.length} live guides  ${bytes(REGISTRY)} bytes`);
  console.log(`  wrote ${rel(LEDGER)}  ${Object.keys(ledger.entries).length} entries  ${bytes(LEDGER)} bytes`);
  console.log(`  wrote ${rel(QUEUE)}  ${queue.items.length} queued  ${bytes(QUEUE)} bytes`);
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
