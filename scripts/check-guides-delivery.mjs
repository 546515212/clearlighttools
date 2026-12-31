// Batch acceptance gate for the Guides pipeline (`npm run guides:batch`, `npm run guides:release`, then
// `node build.mjs`). It is deliberately NOT inside `npm run check` — it reads every built page twice, and
// the CI chain already proves the tool pages. Run it after each batch and after each release, before pushing.
//
//   node scripts/check-guides-delivery.mjs          # verify the built guide pages + the release queue
//   node scripts/check-guides-delivery.mjs --csv=0  # skip writing data/guides-backfill.csv
//   node scripts/check-guides-delivery.mjs --selftest  # prove the queue + entry-point rules with sabotage cases
//
// Proves, on the BUILT dist/ artifacts: every internal href/src/LD URL on a guide page resolves to a
// built file (no dead link anywhere, not only in the card grids), no guide <title>/<h1> collides with
// any other built page, no guide anchor text is a button label lifted off the tool page (R-02), every
// JSON-LD block parses with its typed fields filled and in sync with the visible page, the four guide
// schema blocks (BreadcrumbList/TechArticle/HowTo/FAQPage) all carry the SAME published + modified stamps
// as the ledger row and as the visible <time> line, the sitemap carries exactly the released guide URLs
// and dates only those, registry == ledger, and the tool pages mount the guides block for exactly the
// tool×locale pairs the registry claims.
//
// Plus the crawler discovery surfaces (E1-E6 in judgeEntries below), read across EVERY built page: E1 no
// page links a guide that is not live in its own locale, and none links a hub the threshold withheld; E2
// each category page's strip is exactly categoryGuides() — rows, order, cap, absent when empty; E3 each
// guide page keeps its tool back-link and exactly relatedGuides(); E4 each hub page is exactly its plan
// slice, with CollectionPage dates derived from its own rows, resolvable anchors and a pager that only
// points at pages the plan built; E5 no hub exists outside the plan; E6 the breadcrumb's category level
// uses the URL and the label the category page itself uses, and gains a Guides level only where the hub
// shipped.
//
// The date rules exist because a date is a ranking signal AND a promise to the reader: build.mjs has no
// code path that stamps a page with the build date, so anything here that smells of "today" is a bug —
// a publishedAt in the future, a lastmod that is not the ledger's updatedAt, or a non-guide URL that
// picked up a date.
//
// And it proves the schedule is real, not decorative (Q1-Q6 in judgeQueue below): a row whose status is
// "queued" or "held" must have NO page on disk and NO sitemap entry, a "live" row must have both plus its
// two stamps, the ledger and data/publish-queue.json must agree one-to-one, and every booked gap must be
// inside 20-60.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './lib-node.mjs';
import { GAP, normalizeTimes } from './build-guides.mjs';
// The same planner build.mjs followed. Importing it — rather than re-implementing the caps and the hub
// threshold here — is what makes "dist matches the plan" a check instead of an opinion.
import { categoryGuides, HUB_PAGE_DIR, hubPlan, liveGuides, navConfig, relatedGuides } from '../src/guides-nav.mjs';

process.chdir(ROOT);   // every path below is repo-relative on purpose

const cfg = JSON.parse(await readFile('config/site.json', 'utf8'));
const tools = JSON.parse(await readFile('src/data/tools.json', 'utf8'));
const rel = p => String(p).replace(/\\/g, '/').replace(/^.*\/(?=data\/|src\/)/, '');
// Every date the site publishes — page, JSON-LD, sitemap, ledger — uses this one shape, so the four can be
// compared as strings instead of re-parsed and re-serialised (which is how a build date sneaks back in).
// Declared above the --selftest exit below: the queue rules read it, and a `const` lower down is still in
// its temporal dead zone when the selftest runs.
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// Crumb labels come out of the template escaped, so comparing them needs unescaping on both sides. Same
// hoisting reason as ISO_STAMP: the entry-point rules (judgeEntries) read this, and --selftest runs before
// the dist/ guards below.
const unesc = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
// The queue rules are pure, so they can be proved without a build. `--selftest` must therefore run before
// the dist/ guards below: demanding a finished build to test arithmetic would be backwards.
if (process.argv.includes('--selftest')) process.exit(selftestQueue() && selftestEntries() ? 0 : 1);
// A repo with no guides yet is a legitimate state (the pipeline has not been run); say so and pass,
// rather than verifying nothing while printing a success line.
if (!existsSync('src/data/guides.json')) { console.log('no src/data/guides.json — nothing to verify (run: npm run guides:batch)'); process.exit(0); }
if (!existsSync('dist')) { console.log('FAIL dist/ is missing — run `node build.mjs` first'); process.exit(1); }
const reg = JSON.parse(await readFile('src/data/guides.json', 'utf8'));
const ledger = existsSync('data/guides-manifest.json')
  ? JSON.parse(await readFile('data/guides-manifest.json', 'utf8'))
  : { entries: {}, _missing: true };
// normalizeTimes is the ledger's own migration: an older file with "released"/"releasedAt" reads as the
// publishedAt/updatedAt pair every check below expects, instead of the gate inventing a date to compare.
if (!ledger._missing) normalizeTimes(ledger.entries || {});
const BASE = String(cfg.baselineUrl).replace(/\/$/, '');
const toolById = new Map(tools.map(t => [t.id, t]));
const distFiles = new Set();

const text = h => unesc(String(h).replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
async function walk(dir) {
  if (!existsSync(dir)) return;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p);
    else distFiles.add(p.replace(/\\/g, '/').replace(/^dist\//, '/'));
  }
}
await walk('dist');

const dead = [], ldFail = [], dupTitle = [], dupH1 = [], smFail = [], other = [];
const titles = new Map(), h1s = new Map();
let hrefCount = 0, pageBytes = 0, words = 0;

function resolveToDisk(href) {
  let p = href.split('#')[0].split('?')[0];
  if (!p.startsWith('/')) return null;
  p = decodeURIComponent(p);
  if (p.endsWith('/')) return 'dist' + p + 'index.html';
  return 'dist' + p;
}
function checkHref(loc, where, href) {
  if (/^(mailto:|tel:|javascript:)/i.test(href) || href.startsWith('#')) return;   // in-page skip links are not the link graph
  if (/^https?:\/\//i.test(href)) {
    const u = new URL(href);
    if (u.origin !== BASE) return;               // external/ad domains are not our link graph
    href = u.pathname + (href.includes('#') ? '#' + href.split('#')[1] : '');
  }
  if (!href.startsWith('/')) { other.push(`${where}: relative href "${href}" is not rooted`); return; }
  hrefCount++;
  const disk = resolveToDisk(href);
  if (!existsSync(disk)) { dead.push(`${where}: ${href} -> ${disk} missing`); return; }
  if (/^\/[a-z]{2}(\/|$)/.test(href) && cfg.locales.includes(href.split('/')[1]) && href.split('/')[1] !== loc) {
    // cross-locale link is legal (language switcher), just counted so the report can show it exists
  }
}

const rows = [];
for (const g of reg.guides) {
  for (const loc of g.locales) {
    const f = `dist/${loc}/guides/${g.route}/index.html`;
    // A registry row with no page means the build was skipped, not that the guide is bad: report it and keep
    // checking the rest, because a stack trace here would hide every other finding in the batch.
    if (!existsSync(f)) { other.push(`registry ${g.route}|${loc} claims a page that dist/ does not have (${f}) — run node build.mjs`); continue; }
    const h = await readFile(f, 'utf8');
    pageBytes += h.length;
    const where = `${loc}/guides/${g.route}`;
    // ---- links (head + body + nav + footer, everything) ----
    for (const m of h.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>/g)) checkHref(loc, where, unesc(m[1]));
    for (const m of h.matchAll(/<link\b[^>]*href="([^"]+)"[^>]*>/g)) { const d = resolveToDisk(unesc(m[1])); if (d && unesc(m[1]).startsWith('/') && !existsSync(d)) dead.push(`${where}: <link> ${m[1]} missing`); }
    for (const m of h.matchAll(/<(?:img|script|source)\b[^>]*src="([^"]+)"[^>]*>/g)) { const d = resolveToDisk(unesc(m[1])); if (d && unesc(m[1]).startsWith('/') && !existsSync(d)) dead.push(`${where}: <${m[0].match(/^<(\w+)/)[1]}> ${m[1]} missing`); }
    // ---- head contract ----
    const title = text((h.match(/<title>([\s\S]*?)<\/title>/) || ['', ''])[1]);
    const h1 = text((h.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || ['', ''])[1]);
    if (titles.has(title)) dupTitle.push(`${where} == ${titles.get(title)} :: "${title}"`); else titles.set(title, where);
    if (h1s.has(h1)) dupH1.push(`${where} == ${h1s.get(h1)} :: "${h1}"`); else h1s.set(h1, where);
    const canon = (h.match(/<link rel="canonical" href="([^"]+)"/) || [])[1];
    if (canon !== `${BASE}/${loc}/guides/${g.route}/`) ldFail.push(`${where}: canonical is ${canon}`);
    const alts = [...h.matchAll(/<link rel="alternate" hreflang="([a-z-]+)" href="([^"]+)"/g)].map(m => [m[1], m[2]]);
    const wantAlts = [...g.locales.map(l => [l, `${BASE}/${l}/guides/${g.route}/`]), ['x-default', `${BASE}/${cfg.defaultLocale}/guides/${g.route}/`]];
    for (const [l, u] of wantAlts) { const hit = alts.find(a => a[0] === l); if (!hit) ldFail.push(`${where}: hreflang ${l} missing`); else if (hit[1] !== u) ldFail.push(`${where}: hreflang ${l} -> ${hit[1]}`); else checkHref(loc, where, u); }
    if (alts.length !== wantAlts.length) ldFail.push(`${where}: ${alts.length} hreflang tags, expected ${wantAlts.length}`);
    // ---- JSON-LD ----
    const blocks = [...h.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    const types = [];
    const ldBy = {};
    for (const b of blocks) {
      let o; try { o = JSON.parse(b[1]); } catch (e) { ldFail.push(`${where}: LD parse error ${e.message}`); continue; }
      types.push(o['@type']);
      ldBy[o['@type']] = o;
      if (o['@type'] === 'HowTo') {
        if (!String(o.name || '').trim()) ldFail.push(`${where}: HowTo name empty`);
        if (o.description !== undefined && !String(o.description).trim()) ldFail.push(`${where}: HowTo description empty`);
        if (!Array.isArray(o.step) || !o.step.length) ldFail.push(`${where}: HowTo has no steps`);
        else o.step.forEach((s, i) => {
          if (!s || s['@type'] !== 'HowToStep') ldFail.push(`${where}: HowTo step ${i + 1} type ${s && s['@type']}`);
          if (!String(s && s.name || '').trim()) ldFail.push(`${where}: HowTo step ${i + 1} name empty`);
          const dirs = Array.isArray(s && s.itemListElement) ? s.itemListElement : [s && s.itemListElement];
          if (!dirs.length || !dirs.every(d => d && d['@type'] === 'HowToDirection' && String(d.text || '').trim())) ldFail.push(`${where}: HowTo step ${i + 1} has no HowToDirection text`);
          if (!Number.isInteger(s && s.position)) ldFail.push(`${where}: HowTo step ${i + 1} position ${s && s.position}`);
          const urls = JSON.stringify(s).match(/"(?:https?:\/\/[^"]+)"/g) || [];
          for (const u of urls) checkHref(loc, `${where} HowTo step ${i + 1}`, u.slice(1, -1));
        });
      }
      if (o['@type'] === 'FAQPage') {
        if (!Array.isArray(o.mainEntity) || o.mainEntity.length < 3) ldFail.push(`${where}: FAQPage entities ${o.mainEntity && o.mainEntity.length}`);
        (o.mainEntity || []).forEach((q, i) => {
          if (q['@type'] !== 'Question') ldFail.push(`${where}: FAQ ${i + 1} type ${q['@type']}`);
          if (!String(q.name || '').trim()) ldFail.push(`${where}: FAQ ${i + 1} name empty`);
          const a = q.acceptedAnswer;
          if (!a || a['@type'] !== 'Answer' || !String(a.text || '').trim()) ldFail.push(`${where}: FAQ ${i + 1} has no acceptedAnswer text`);
          if (a) { const urls = JSON.stringify(a).match(/"(?:https?:\/\/[^"]+)"/g) || []; for (const u of urls) checkHref(loc, `${where} FAQ ${i + 1}`, u.slice(1, -1)); }
        });
      }
      if (o['@type'] === 'BreadcrumbList') {
        (o.itemListElement || []).forEach((it, i) => {
          if (!it.item || !it.item.startsWith(BASE + '/')) ldFail.push(`${where}: crumb ${i + 1} item ${it.item}`);
          else checkHref(loc, `${where} crumb ${i + 1}`, it.item);
        });
      }
      for (const u of JSON.stringify(o).match(/"https?:\/\/[^"]+"/g) || []) checkHref(loc, `${where} ${o['@type']}`, u.slice(1, -1));
    }
    for (const t of ['BreadcrumbList', 'TechArticle', 'HowTo', 'FAQPage']) if (!types.includes(t)) ldFail.push(`${where}: no ${t} block (found ${types.join(',')})`);
    // ---- time signals: one truth (the ledger row), four places that must show it identically ----
    const led = ledger.entries[`${g.route}|${loc}`];
    const want = { datePublished: led && led.publishedAt, dateModified: led && led.updatedAt };
    const regPub = g.published && g.published[loc];
    const regUpd = g.updated && g.updated[loc];
    if (!regPub || !regUpd) ldFail.push(`${where}: registry has no published/updated stamp for ${loc} — the page can only ship an invented date`);
    if (!led || !led.publishedAt || !led.updatedAt) ldFail.push(`${where}: ledger row ${g.route}|${loc} has no publishedAt/updatedAt to compare against`);
    else if (led.publishedAt !== regPub || led.updatedAt !== regUpd) ldFail.push(`${where}: registry ${regPub}/${regUpd} does not match ledger ${led.publishedAt}/${led.updatedAt}`);
    for (const [t, o] of Object.entries(ldBy)) {
      if (!o.datePublished && !o.dateModified) continue;                 // BreadcrumbList/FAQPage carry none
      for (const [field, v] of [['datePublished', o.datePublished], ['dateModified', o.dateModified]]) {
        if (!v) { ldFail.push(`${where}: ${t} has no ${field}`); continue; }
        if (!ISO_STAMP.test(String(v))) ldFail.push(`${where}: ${t} ${field} "${v}" is not a second-precision UTC stamp`);
        if (Date.parse(v) > Date.now()) ldFail.push(`${where}: ${t} ${field} ${v} is in the future — nothing has been published then`);
      }
      if (o.datePublished && o.dateModified && Date.parse(o.dateModified) < Date.parse(o.datePublished)) ldFail.push(`${where}: ${t} dateModified precedes datePublished`);
      if (o.datePublished && regPub && o.datePublished !== regPub) ldFail.push(`${where}: ${t} datePublished ${o.datePublished} != registry ${regPub}`);
      if (o.dateModified && regUpd && o.dateModified !== regUpd) ldFail.push(`${where}: ${t} dateModified ${o.dateModified} != registry ${regUpd}`);
    }
    // The reader must see the same two instants the crawler does, in the page's own language, server-rendered.
    const stamps = [...h.matchAll(/<span class="guide-stamp">([^<]*?)\s*<time datetime="([^"]+)">([^<]*)<\/time><\/span>/g)].map(m => ({ label: m[1].trim(), iso: m[2], text: m[3].trim() }));
    if (stamps.length !== 2) ldFail.push(`${where}: ${stamps.length} visible date stamp(s) in .guide-meta, expected 2 (published + updated)`);
    const seenIso = stamps.map(s => s.iso);
    for (const [field, v] of [['published', regPub], ['updated', regUpd]]) if (v && !seenIso.includes(v)) ldFail.push(`${where}: no visible <time datetime="${v}"> for the ${field} stamp (JSON-LD says ${v}, the page shows ${seenIso.join(' / ') || 'nothing'})`);
    for (const s of stamps) {
      if (!s.label || !/[A-Za-zÀ-ÿ]/.test(s.label)) ldFail.push(`${where}: a date stamp has no translated label ("${s.label}")`);
      if (!/\d/.test(s.text) || s.text === s.iso) ldFail.push(`${where}: <time> shows "${s.text}" instead of a human date for ${s.iso}`);
      if (!ISO_STAMP.test(s.iso)) ldFail.push(`${where}: visible <time datetime="${s.iso}"> is not the second-precision UTC form the sitemap uses`);
    }
    // ---- visible content / copy quality ----
    const body = text(h.match(/<article class="prose guide-prose">[\s\S]*?<\/article>/)[0]);
    const w = body.split(' ').length; words += w;
    const steps = (h.match(/<section id="how-to">[\s\S]*?<\/section>/)[0].match(/<li>/g) || []).length;
    const faqs = (h.match(/<details class="faq-item"/g) || []).length;
    const toolLinks = (h.match(/<article[\s\S]*?<\/article>/)[0].match(new RegExp('href="/' + loc + '/' + g.cat + '/' + g.tool + '/"', 'g')) || []).length;
    rows.push({ route: g.route, loc, url: `/${loc}/guides/${g.route}/`, tool: g.tool, cat: g.cat, priority: g.priority, words: w, steps, faqs, toolLinks, titleCp: [...title].length, bytes: h.length, ld: types.join('+'), published: regPub, updated: regUpd });
  }
}

// ---- global uniqueness: guide <title>/<h1> must not collide with ANY built page, and a guide's
//      anchor text must not be a button label lifted off the tool page (owner rule R-02)
const titlesEverywhere = new Map(), h1Everywhere = new Map();
let siteDupes = 0;
for (const f of distFiles) {
  if (!f.endsWith('/index.html')) continue;
  const h = await readFile('dist' + f, 'utf8');
  for (const [map, kind, re] of [[titlesEverywhere, '<title>', /<title>([\s\S]*?)<\/title>/], [h1Everywhere, '<h1>', /<h1[^>]*>([\s\S]*?)<\/h1>/]]) {
    const v = text((h.match(re) || ['', ''])[1]);
    if (!v) continue;
    const isGuide = f.includes('/guides/');
    const prev = map.get(v);
    if (prev) {
      if (isGuide || prev.includes('/guides/')) dupTitle.push(`${kind} "${v}" shared by ${prev} and ${f}`);
      if (!isGuide && !prev.includes('/guides/')) siteDupes++;
    } else map.set(v, f);
  }
}
for (const r of rows) {
  const tp = await readFile(`dist/${r.loc}/${toolById.get(r.tool).cat}/${r.tool}/index.html`, 'utf8');
  const btn = new Set([...tp.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map(m => text(m[1]).toLowerCase()).filter(Boolean));
  const gh = await readFile(`dist/${r.loc}/guides/${r.route}/index.html`, 'utf8');
  for (const m of gh.matchAll(new RegExp(`<a\\b[^>]*href="/${r.loc}/${r.cat}/${r.tool}/"[^>]*>([\\s\\S]*?)</a>`, 'g'))) {
    const a = text(m[1]).toLowerCase();
    if (btn.has(a)) dupH1.push(`${r.loc}/guides/${r.route}: anchor "${text(m[1])}" is the tool page's own button label (R-02 wants a descriptive anchor)`);
  }
}

// ---- the guide entry-point plan, resolved once and shared by the sitemap rules and the E1-E6 scan ----
// Same calls build.mjs makes, same module: agreement between the two is the claim, not a re-derivation here.
const nav = navConfig(cfg);
const hubs = {};
for (const l of cfg.locales) {
  const plan = hubPlan({ registry: reg, locale: l, threshold: nav.hubThreshold, pageSize: nav.hubPageSize });
  if (plan.built) hubs[l] = plan;
}
// build.mjs withholds every hub when the DEFAULT locale has none, because hreflang's x-default must not
// point at a 404. Mirroring that rule here is what lets E1 call a lone non-default hub an exposure bug.
if (Object.keys(hubs).length && !hubs[cfg.defaultLocale]) for (const k of Object.keys(hubs)) delete hubs[k];
const hubPagesPlanned = Object.values(hubs).reduce((a, p) => a + p.pages.length, 0);
const plannedHubUrls = new Set(Object.entries(hubs).flatMap(([l, p]) => p.pages.map(pg => `${BASE}/${l}/${pg.path}`)));

// ---- sitemap ----
const sm = await readFile('dist/sitemap.xml', 'utf8');
const smUrls = [...sm.matchAll(/<url>([\s\S]*?)<\/url>/g)].map(m => ({ loc: (m[1].match(/<loc>([^<]+)<\/loc>/) || [])[1], lastmod: (m[1].match(/<lastmod>([^<]*)<\/lastmod>/) || [])[1] }));
const smSet = new Set(smUrls.map(u => u.loc));
// A released guide is the ONLY thing in this file with a date, and its date is that row's updatedAt.
// Everything else must be dateless: a <lastmod> on a tool page means the build stamped the whole site with
// the day it ran, which is exactly the signal a crawler learns to ignore.
for (const r of rows) {
  const want = `${BASE}/${r.url.slice(1)}`;
  const hit = smUrls.find(u => u.loc === want);
  if (!hit) { smFail.push(`sitemap lacks ${want}`); continue; }
  if (!hit.lastmod) { smFail.push(`sitemap entry ${want} has no <lastmod>`); continue; }
  if (!ISO_STAMP.test(hit.lastmod)) smFail.push(`sitemap ${want} <lastmod> "${hit.lastmod}" is not the second-precision UTC stamp the ledger holds`);
  if (hit.lastmod !== r.updated) smFail.push(`sitemap ${want} <lastmod> ${hit.lastmod} != updatedAt ${r.updated} (the page and its sitemap date must be the same instant)`);
  const led = ledger.entries[`${r.route}|${r.loc}`];
  if (led && hit.lastmod !== led.updatedAt) smFail.push(`sitemap ${want} <lastmod> ${hit.lastmod} != ledger updatedAt ${led.updatedAt}`);
}
// A released guide page and a built hub page are the ONLY things in this file with a date. Everything else
// must be dateless: a <lastmod> on a tool page means the build stamped the whole site with the day it ran,
// which is exactly the signal a crawler learns to ignore.
const datedNonGuide = smUrls.filter(u => u.lastmod && !/\/guides\//.test(u.loc));
if (datedNonGuide.length) smFail.push(`${datedNonGuide.length} non-guide URL(s) carry a <lastmod> (first: ${datedNonGuide[0].loc}) — only released guides and hub pages may be dated`);
// Split the /guides/ subtree three ways, because the rules differ per shape: a bare /<loc>/guides/ or
// /<loc>/guides/page/<n>/ is a hub page, /<loc>/guides/<route>/ is a guide, and anything else under
// /guides/ is a URL neither the registry nor the planner produced.
const guideSm = [], hubSm = [], weirdSm = [];
for (const u of smUrls.filter(x => /\/guides\//.test(x.loc))) {
  const rest = u.loc.startsWith(BASE + '/') ? u.loc.slice(BASE.length + 1) : null;
  const seg = rest === null ? null : rest.replace(/\/$/, '').split('/');   // sitemap <loc> always ends in "/"
  if (!seg || seg[0] === '' || !cfg.locales.includes(seg[0]) || seg[1] !== 'guides') weirdSm.push(u.loc);
  else if (seg.length === 2) hubSm.push(u);
  else if (seg.length === 3 && seg[2] !== HUB_PAGE_DIR) guideSm.push(u);
  else if (seg.length === 4 && seg[2] === HUB_PAGE_DIR && /^\d+$/.test(seg[3])) hubSm.push(u);
  else weirdSm.push(u.loc);
}
if (weirdSm.length) smFail.push(`sitemap has ${weirdSm.length} URL(s) under /guides/ that are neither a guide route nor a hub page (first: ${weirdSm[0]})`);
if (guideSm.length !== rows.length) smFail.push(`sitemap has ${guideSm.length} guide URLs, registry claims ${rows.length}`);
for (const u of guideSm) {
  const seg = u.loc.slice(BASE.length + 1).replace(/\/$/, '').split('/');   // ["en","guides","<route>"]
  const g = reg.guides.find(x => x.route === seg[2]);
  if (!g || !g.locales.includes(seg[0])) smFail.push(`sitemap advertises ${u.loc}, which no registry locale claims`);
}
// The hub: exactly the planned pages, dated with the newest updatedAt among the rows that page lists.
if (hubSm.length !== hubPagesPlanned) smFail.push(`sitemap has ${hubSm.length} guides-hub URL(s), the plan builds ${hubPagesPlanned}`);
for (const u of hubSm) {
  if (!plannedHubUrls.has(u.loc)) { smFail.push(`sitemap lists the hub page ${u.loc}, which the ${nav.hubThreshold}-guide threshold did not authorize`); continue; }
  const seg = u.loc.slice(BASE.length + 1).replace(/\/$/, '').split('/');   // ["en","guides"] or ["en","guides","page","2"]
  const plan = hubs[seg[0]];
  const page = plan.pages.find(p => p.n === (seg.length === 2 ? 1 : Number(seg[3])));
  if (!u.lastmod) smFail.push(`sitemap hub ${u.loc} has no <lastmod>`);
  else if (!ISO_STAMP.test(u.lastmod)) smFail.push(`sitemap hub ${u.loc} <lastmod> "${u.lastmod}" is not a second-precision UTC stamp`);
  else if (u.lastmod !== page.updated) smFail.push(`sitemap hub ${u.loc} <lastmod> ${u.lastmod} != newest updatedAt on that page (${page.updated}) — a hub date must come from its rows`);
}
for (const [l, plan] of Object.entries(hubs)) for (const pg of plan.pages) {
  const want = `${BASE}/${l}/${pg.path}`;
  if (!smSet.has(want)) smFail.push(`sitemap lacks the hub page ${want}`);
}

// --------------------------------------------------------------------------- entry-point rules E1-E6
// The discovery surfaces are the part of this round a build can get wrong silently: a category strip that
// lists a still-queued route would 404, a hub under its threshold would be a thin page, a related block that
// drifts from the plan means the build and the gate disagree. So every rule here compares the BUILT html
// against what src/guides-nav.mjs says should be there — the same module build.mjs used, imported, not
// re-derived. Pure on purpose: it takes page records, so --selftest can hand it a broken dist and watch each
// rule fire. `pages` = [{loc, kind: 'tool'|'category'|'guide'|'hub'|'other', cat, page, html}], `hubs` =
// the locale -> hubPlan map, `crumbLabels` = { <loc>: { <cat>: label } } read off the category pages.
export function judgeEntries({ pages, reg, nav, hubs, crumbLabels, toolById }) {
  const findings = [];
  const counts = { strips: 0, stripCards: 0, related: 0, hubPages: 0, hubCards: 0, guideHrefs: 0 };
  const byLocale = new Map();                       // loc -> Map(route -> live row)
  for (const p of pages) {
    if (!byLocale.has(p.loc)) byLocale.set(p.loc, new Map(liveGuides(reg, p.loc).map(g => [g.route, g])));
    const live = byLocale.get(p.loc);
    const html = String(p.html || '');
    const hubBuilt = !!(hubs && hubs[p.loc]);
    // ---- E1 exposure: nothing may link a guide that is not live in THIS locale, or a hub that was withheld
    for (const m of html.matchAll(/href="\/([a-z]{2,3})\/guides\/([^/]+)\/"/g)) {
      counts.guideHrefs++;
      if (m[1] !== p.loc) continue;                 // a cross-locale link is the language switcher's business, not this page's claim
      if (!live.has(m[2])) findings.push(`E1 ${p.loc}/${p.kind}${p.cat ? '/' + p.cat : ''}: links /${m[1]}/guides/${m[2]}/, which is not live in ${p.loc}`);
    }
    for (const m of html.matchAll(/href="\/([a-z]{2,3})\/guides\/"/g)) {
      if (m[1] !== p.loc) continue;
      if (!hubBuilt) findings.push(`E1 ${p.loc}/${p.kind}${p.cat ? '/' + p.cat : ''}: links the guides hub /${p.loc}/guides/, which the threshold withheld (no such page)`);
    }
    const section = id => {
      const at = html.indexOf(`id="${id}"`);
      if (at < 0) return null;
      const end = html.indexOf('</section>', at);
      return html.slice(at, end < 0 ? at + 4000 : end);
    };
    const cardsIn = frag => frag ? [...frag.matchAll(/<a class="tool-card" href="\/[a-z]{2,3}\/guides\/([^/]+)\/"/g)].map(m => m[1]) : null;
    if (p.kind === 'category') {
      // ---- E2 the strip is exactly the plan: same rows, same order (newest first), same cap, absent if empty
      const want = categoryGuides({ registry: reg, locale: p.loc, cat: p.cat, max: nav.categoryMax }).map(g => g.route);
      const frag = section('latest-guides');
      const got = cardsIn(frag);
      if (!want.length) {
        if (frag) findings.push(`E2 ${p.loc}/${p.cat || 'all'}: ships a latest-guides strip with ${got ? got.length : '?'} card(s) but no live guide qualifies`);
      } else if (!frag) {
        findings.push(`E2 ${p.loc}/${p.cat || 'all'}: ${want.length} live guide(s) for this category and no strip was rendered`);
      } else {
        if (got.length > nav.categoryMax) findings.push(`E2 ${p.loc}/${p.cat || 'all'}: strip shows ${got.length} cards, cap is ${nav.categoryMax}`);
        if (got.join(' ') !== want.join(' ')) findings.push(`E2 ${p.loc}/${p.cat || 'all'}: strip [${got.join(' ')}] != plan [${want.join(' ')}] (order is published desc)`);
        counts.strips++; counts.stripCards += got.length;
      }
    }
    if (p.kind === 'guide') {
      // ---- E3 the guide keeps its tool back-link and exactly relatedMax siblings
      const row = live.get(p.route);
      if (!row) continue;                                     // E1 already reported it; nothing else is knowable
      const want = relatedGuides({ registry: reg, locale: p.loc, route: p.route, cat: row.cat, tool: row.tool, max: nav.relatedMax }).map(g => g.route);
      const got = cardsIn(section('related-guides')) || [];
      if (got.join(' ') !== want.join(' ')) findings.push(`E3 ${p.loc}/guides/${p.route}: related cards [${got.join(' ')}] != plan [${want.join(' ')}]`);
      if (got.length) counts.related += got.length;
      const tool = toolById && toolById.get(row.tool);
      if (!tool || !html.includes(`href="/${p.loc}/${tool.cat}/${tool.id}/"`)) findings.push(`E3 ${p.loc}/guides/${p.route}: no link back to its tool page /${p.loc}/${row.tool}/`);
      // ---- E6 breadcrumb: the category level must be the URL and the label the category page itself uses
      const crumb = [...html.matchAll(/<nav class="breadcrumb"[\s\S]*?<\/nav>/g)][0];
      if (!crumb) findings.push(`E6 ${p.loc}/guides/${p.route}: no breadcrumb`);
      else {
        const links = [...crumb[0].matchAll(/<a href="([^"]+)">([\s\S]*?)<\/a>/g)].map(m => [m[1], m[2]]);
        const catLink = links.find(l => l[0] === `/${p.loc}/${row.cat}/`);
        if (!catLink) findings.push(`E6 ${p.loc}/guides/${p.route}: breadcrumb has no /${p.loc}/${row.cat}/ level (${links.map(l => l[0]).join(' ')})`);
        else if (crumbLabels && crumbLabels[p.loc] && crumbLabels[p.loc][row.cat] && unesc(catLink[1]) !== crumbLabels[p.loc][row.cat]) {
          // Both sides are template-escaped HTML, so both are unescaped before comparing: "PDF &amp; Word
          // tools" and "PDF & Word tools" are the same label, and a gate that calls that a mismatch teaches
          // nobody anything about the site.
          findings.push(`E6 ${p.loc}/guides/${p.route}: crumb calls the category "${unesc(catLink[1])}" while the category page itself says "${crumbLabels[p.loc][row.cat]}"`);
        }
        const hasHubLevel = links.some(l => l[0] === `/${p.loc}/guides/`);
        if (hasHubLevel !== !!hubBuilt) findings.push(`E6 ${p.loc}/guides/${p.route}: hub breadcrumb level ${hasHubLevel ? 'present but the hub was withheld' : 'absent although the hub is built'}`);
      }
    }
    if (p.kind === 'hub') {
      // ---- E4/E5 the hub only exists where the plan built one, and each page is exactly its plan slice
      if (!hubBuilt) { findings.push(`E5 ${p.loc}/guides/: a hub page was built for a locale below the ${nav.hubThreshold}-guide threshold`); continue; }
      const plan = hubs[p.loc];
      const page = plan.pages.find(x => x.n === p.page);
      if (!page) { findings.push(`E4 ${p.loc}: hub page ${p.page} is not in the plan (${plan.pages.length} page(s))`); continue; }
      // The cards on this page, in the order the plan says they are rendered (category groups, newest first
      // inside each). Only the group sections use the card markup, so the breadcrumb, the pager and the
      // footer links cannot be mistaken for content.
      const got = cardsIn(html) || [];
      const order = page.render.map(i => i.route);
      if (got.join(' ') !== order.join(' ')) findings.push(`E4 ${p.loc}: hub page ${p.page} cards [${got.join(' ')}] != plan [${order.join(' ')}]`);
      if (new Set(got).size !== page.items.length || !page.items.every(it => got.includes(it.route))) findings.push(`E4 ${p.loc}: hub page ${p.page} does not show exactly its planned ${page.items.length} row(s)`);
      if (p.page === 1) {
        const all = pages.filter(x => x.kind === 'hub' && x.loc === p.loc);
        if (all.length !== plan.pages.length) findings.push(`E4 ${p.loc}: ${all.length} hub page(s) on disk, plan has ${plan.pages.length}`);
        if (new Set(plan.pages.flatMap(x => x.items.map(i => i.route))).size !== plan.total) findings.push(`E4 ${p.loc}: hub pages do not partition the ${plan.total} live guide(s) exactly once`);
      }
      counts.hubPages++; counts.hubCards += got.length;
      // dates: the hub publishes min/max of its own rows, never a build date
      const lds = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => { try { return JSON.parse(m[1]); } catch { return null; } });
      const coll = lds.find(o => o && o['@type'] === 'CollectionPage');
      if (!coll) findings.push(`E4 ${p.loc}: hub page ${p.page} has no CollectionPage block`);
      else {
        if (coll.dateModified !== page.updated) findings.push(`E4 ${p.loc}: hub dateModified ${coll.dateModified} != newest updatedAt among its rows (${page.updated})`);
        if (coll.datePublished !== page.published) findings.push(`E4 ${p.loc}: hub datePublished ${coll.datePublished} != earliest published among its rows (${page.published})`);
        const urls = (coll.mainEntity && coll.mainEntity.itemListElement || []).map(i => i.url);
        if (urls.length !== page.items.length) findings.push(`E4 ${p.loc}: hub ItemList has ${urls.length} entries, the page lists ${page.items.length}`);
        // Absolute URL = origin + "/" + locale + row.path, cut the same way for every row so a path that
        // belongs to another locale or another page cannot pass by accident.
        const rootUrl = urls.length ? urls[0].slice(0, urls[0].indexOf(`/${p.loc}/`) + `/${p.loc}/`.length) : '';
        for (const u of urls) if (!page.items.some(it => u === rootUrl + it.path)) findings.push(`E4 ${p.loc}: hub ItemList url ${u} is not one of this page's rows`);
        // Same sequence, not just the same set: ListItem positions claim to describe the visible list.
        const wantUrls = page.render.map(it => rootUrl + it.path);
        if (urls.length === wantUrls.length && urls.some((u, i) => u !== wantUrls[i])) {
          findings.push(`E4 ${p.loc}: hub ItemList order [${urls.map(u => u.slice(rootUrl.length)).join(' ')}] != visible card order [${wantUrls.map(u => u.slice(rootUrl.length)).join(' ')}]`);
        }
      }
      // category anchors: every #hub-x link must land on an id that exists on this page
      for (const m of html.matchAll(/href="#hub-([a-z]+)"/g)) if (!html.includes(`id="hub-${m[1]}"`)) findings.push(`E4 ${p.loc}: hub anchor #hub-${m[1]} has no matching section id`);
      // E6 for the hub itself: the breadcrumb has to END on the page it is on. A hub page whose last crumb
      // level repeats Home is the bug this rule was written for — the index rendered "Home › Home" and its
      // BreadcrumbList carried one level, so the crawler saw an index that belonged nowhere in the tree.
      const crumbNav = (html.match(/<nav class="breadcrumb"[\s\S]*?<\/nav>/) || [])[0] || '';
      const cur = unesc((crumbNav.match(/<span aria-current="page">([\s\S]*?)<\/span>/) || [])[1] || '').trim();
      const homeLabel = unesc((crumbNav.match(/<a href="[^"]*">([\s\S]*?)<\/a>/) || [])[1] || '').trim();
      if (!cur) findings.push(`E6 ${p.loc}: hub page ${p.page} renders no aria-current breadcrumb level`);
      else if (homeLabel && cur.toLowerCase() === homeLabel.toLowerCase()) findings.push(`E6 ${p.loc}: hub page ${p.page} breadcrumb repeats its own first level ("${cur}") instead of naming the page`);
      const bc = lds.find(o => o && o['@type'] === 'BreadcrumbList');
      if (!bc) findings.push(`E4 ${p.loc}: hub page ${p.page} has no BreadcrumbList block`);
      else {
        const items = bc.itemListElement || [];
        const last = items[items.length - 1];
        if (!last || !String(last.item || '').endsWith(`/${p.loc}/${page.path}`)) findings.push(`E4 ${p.loc}: hub page ${p.page} BreadcrumbList ends at ${last && last.item}, not at its own /${p.loc}/${page.path}`);
        if (items.length && !String(items[0].item || '').endsWith(`/${p.loc}/`)) findings.push(`E4 ${p.loc}: hub page ${p.page} BreadcrumbList does not start at /${p.loc}/`);
      }
      // pager: rel=prev / rel=next must point at hub pages that exist
      for (const m of html.matchAll(/<a rel="(prev|next)" href="([^"]+)">/g)) {
        const want = m[1] === 'prev' ? p.page - 1 : p.page + 1;
        const hit = plan.pages.find(x => x.n === want);
        if (!hit) findings.push(`E4 ${p.loc}: hub page ${p.page} links rel=${m[1]} to ${m[2]} but the plan has no page ${want}`);
        else if (m[2] !== `/${p.loc}/${hit.path}`) findings.push(`E4 ${p.loc}: hub rel=${m[1]} href ${m[2]} != ${`/${p.loc}/${hit.path}`}`);
      }
    }
  }
  return { findings, counts };
}

// --------------------------------------------------------------------------- queue rules Q1-Q7
// Pure on purpose: it takes the ledger, the schedule and two lookups, so --selftest can hand it a broken
// state and watch each rule fire. distHas takes "/<lang>/guides/<route>/" (page form), smSet holds the
// absolute sitemap URLs. `tools` is a Set of real tool ids. `now` only exists so a case can prove the
// no-future-date rule without waiting for the clock.
export function judgeQueue({ ledger, queue, tools, distHas, smSet, BASE, now = Date.now() }) {
  const bad = []; const blocked = [];
  const items = (queue && queue.items) || [];
  const byKey = new Map();
  const statusOf = e => e.status || 'live';
  for (const it of items) {
    if (!it.key || byKey.has(it.key)) bad.push(`queue: ${it.key ? 'duplicate key' : 'blank key'} "${it.key || ''}" — one slot per <route>|<lang>`);
    byKey.set(it.key, it);
    // The 20-60 window is a property of the waiting schedule. A release-log record keeps whatever gap it
    // was booked with, and a migrated one may not carry one at all — inventing a number here would be
    // fabricating history, which is the exact thing this whole change is about not doing.
    if ((it.status || 'queued') === 'queued' && (!Number.isInteger(it.intervalMin) || it.intervalMin < GAP.min || it.intervalMin > GAP.max)) {
      bad.push(`queue ${it.key}: intervalMin ${it.intervalMin} is outside ${GAP.min}-${GAP.max} min`);
    }
    if (Number.isNaN(Date.parse(it.publishAt))) bad.push(`queue ${it.key}: publishAt "${it.publishAt}" is not a timestamp`);
    // saveQueue() writes isoSec, so a slot in the old millisecond form means it was hand-edited or came from
    // a pre-isoSec run. Format only — the instant it books is compared nowhere on the page.
    else if (!ISO_STAMP.test(it.publishAt)) bad.push(`queue ${it.key}: publishAt "${it.publishAt}" is not a second-precision UTC stamp — normalize it with: node scripts/guides-queue.mjs --retime`);
    if (!ledger.entries[it.key]) bad.push(`queue ${it.key}: the ledger has no such row (an orphan slot would release a page nothing booked)`);
    else if ((it.status || 'queued') === 'live') {
      // The release-log half of the file must mirror the ledger, which is where the page's own dates come
      // from; two copies of one fact that disagree is how a stale <lastmod> survives a re-translation.
      const e = ledger.entries[it.key];
      if (statusOf(e) !== 'live') bad.push(`queue ${it.key}: the schedule keeps a release-log record but the ledger says "${statusOf(e)}"`);
      for (const f of ['publishedAt', 'updatedAt']) if (!it[f]) bad.push(`queue ${it.key}: marked live with no ${f} — the log does not say when the page went out`);
      for (const f of ['publishedAt', 'updatedAt']) if (it[f] && e[f] && it[f] !== e[f]) bad.push(`queue ${it.key}: ${f} ${it[f]} disagrees with the ledger ${e[f]} (the page and the log would report different dates)`);
    } else {
      if (statusOf(ledger.entries[it.key]) !== 'queued') bad.push(`queue ${it.key}: ledger status is "${statusOf(ledger.entries[it.key])}" but the schedule still books it`);
      if (it.publishedAt || it.updatedAt) bad.push(`queue ${it.key}: still queued but stamped ${it.publishedAt ? 'publishedAt ' + it.publishedAt : ''}${it.updatedAt ? ' updatedAt ' + it.updatedAt : ''} — a page that has not shipped has no publication date`);
    }
  }
  // "no two pages in one deploy" is a rule about the waiting schedule. Release-log records are history:
  // the forced first batch did ship 11 pages in the same second, and rewriting those stamps to look spaced
  // out would be exactly the fabrication the other checks exist to catch.
  const sorted = items.filter(i => (i.status || 'queued') === 'queued').sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt));
  for (let i = 1; i < sorted.length; i++) {
    if (Date.parse(sorted[i].publishAt) <= Date.parse(sorted[i - 1].publishAt)) bad.push(`queue: ${sorted[i - 1].key} -> ${sorted[i].key} is not a later slot (two pages would publish together)`);
  }
  for (const [k, e] of Object.entries(ledger.entries)) {
    const st = statusOf(e);
    if (!['live', 'queued', 'held'].includes(st)) { bad.push(`ledger ${k}: unknown status "${st}"`); continue; }
    // A live row is a page the world can read, so it has to say when. build.mjs refuses to substitute the
    // build date, and this gate refuses to accept a row without the pair, so neither can a stale file.
    if (st === 'live') {
      if (!e.publishedAt) bad.push(`ledger ${k}: live with no publishedAt — the page would publish an invented date (record the release instant with scripts/guides-queue.mjs --touch)`);
      if (!e.updatedAt) bad.push(`ledger ${k}: live with no updatedAt — dateModified and <lastmod> would have nothing to publish`);
      for (const f of ['publishedAt', 'updatedAt']) {
        if (e[f] && !ISO_STAMP.test(e[f])) bad.push(`ledger ${k}: ${f} "${e[f]}" is not a second-precision UTC stamp (the page, the JSON-LD and the sitemap all copy this string)`);
      }
      if (e.publishedAt && Date.parse(e.publishedAt) > now) bad.push(`ledger ${k}: publishedAt ${e.publishedAt} is in the future — nothing was published then`);
      if (e.publishedAt && e.updatedAt && Date.parse(e.updatedAt) < Date.parse(e.publishedAt)) bad.push(`ledger ${k}: updatedAt ${e.updatedAt} precedes publishedAt ${e.publishedAt}`);
    }
    if (st !== 'live' && (e.publishedAt || e.updatedAt)) bad.push(`ledger ${k}: status "${st}" but carries ${e.publishedAt ? 'publishedAt ' + e.publishedAt : ''}${e.updatedAt ? ' updatedAt ' + e.updatedAt : ''} — an unreleased row must be dateless`);
    const page = `/${e.lang}/guides/${e.route}/`;
    const built = distHas(page);
    const samed = smSet.has(`${BASE}${page}`);
    if (st !== 'live' && (built || samed)) bad.push(`ledger ${k}: status "${st}" but ${page} is ${built ? 'built' : ''}${built && samed ? ' and ' : ''}${samed ? 'in sitemap.xml' : ''} — an unreleased page must not be public`);
    if (st === 'live' && !built) bad.push(`ledger ${k}: live but dist${page}index.html is missing (run node build.mjs)`);
    if (st === 'live' && !samed) bad.push(`ledger ${k}: live but ${BASE}${page} is not in sitemap.xml`);
    if (st === 'queued' && !byKey.has(k)) bad.push(`ledger ${k}: queued with no slot in data/publish-queue.json — it would never be released`);
    if (st === 'held' && byKey.has(k)) bad.push(`ledger ${k}: held but still scheduled (--cancel did not finish)`);
    if (st !== 'held' && !tools.has(e.tool)) blocked.push(`${st} ${k}: tool "${e.tool}" is not in src/data/tools.json — the page would link to a 404`);
    if (st !== 'held' && !cfg.locales.includes(e.lang)) blocked.push(`${st} ${k}: locale "${e.lang}" is not built by config/site.json`);
  }
  return { bad, blocked };
}

// --------------------------------------------------------------------------- queue state
const queue = existsSync('data/publish-queue.json')
  ? JSON.parse(await readFile('data/publish-queue.json', 'utf8'))
  : { items: [], _missing: true };
const liveRows = Object.entries(ledger.entries).filter(([, e]) => (e.status || 'live') === 'live').map(([k]) => k);
const qJudge = judgeQueue({
  ledger, queue, tools: new Set(tools.map(t => t.id)), BASE,
  distHas: p => existsSync('dist' + p + 'index.html'),
  smSet
});

// --------------------------------------------------------------------------- queue selftest
// Each case is the sabotage the rule exists to catch. The first case is the positive control: if a clean
// state produced findings, the rules would be noise rather than a gate.
function selftestQueue() {
  const B = 'https://clearlighttools.com';
  const NOW = Date.parse('2026-12-29T12:00:00Z');
  const live = { status: 'live', lang: 'en', route: 'a', tool: 'merge-pdf', fingerprint: 'a'.repeat(12), publishedAt: '2026-12-28T09:15:00Z', updatedAt: '2026-12-28T09:15:00Z' };
  const queued = { status: 'queued', lang: 'de', route: 'a', tool: 'merge-pdf', fingerprint: 'b'.repeat(12), publishedAt: null, updatedAt: null };
  const held = { status: 'held', lang: 'en', route: 'b', tool: 'merge-pdf', fingerprint: 'c'.repeat(12), publishedAt: null, updatedAt: null };
  const legacy = { lang: 'en', route: 'c', tool: 'merge-pdf', fingerprint: 'd'.repeat(12), publishedAt: '2026-12-27T08:00:00Z', updatedAt: '2026-12-27T08:00:00Z' };   // pre-queue row, post-migration
  const ledger = () => ({ entries: { 'a|en': { ...live }, 'a|de': { ...queued }, 'b|en': { ...held } } });
  const queue = () => ({ items: [{ key: 'a|de', intervalMin: 40, publishAt: '2026-12-29T03:00:00Z' }] });
  const builtPages = () => new Set(['/en/guides/a/']);
  const smUrls = () => new Set([B + '/en/guides/a/']);
  const run = (o = {}) => judgeQueue({
    ledger: o.ledger || ledger(), queue: o.queue || queue(), tools: o.tools || new Set(['merge-pdf']),
    distHas: o.distHas || (p => (o.pages || builtPages()).has(p)), smSet: o.smSet || (o.sm || smUrls()), BASE: B, now: o.now || NOW
  });
  const count = (r, re) => r.bad.filter(s => re.test(s)).length;
  const cases = [
    ['clean ledger + clean schedule reports nothing', () => run().bad.length === 0 && run().blocked.length === 0, 'a correct state must pass'],
    ['a queued page must not be built', () => run({ pages: new Set(['/en/guides/a/', '/de/guides/a/']) }).bad.some(s => /status "queued".*built/.test(s)), 'Q6'],
    ['a held page must not be in the sitemap', () => run({ sm: new Set([B + '/en/guides/a/', B + '/en/guides/b/']) }).bad.some(s => /held.*in sitemap/.test(s)), 'Q6'],
    ['a live page must exist on disk', () => run({ pages: new Set() }).bad.some(s => /live but dist/.test(s)), 'Q2'],
    ['a live page must be in the sitemap', () => run({ sm: new Set() }).bad.some(s => /live but .* is not in sitemap/.test(s)), 'Q2'],
    ['gaps outside 20-60 are rejected, 20 and 60 are allowed', () => {
      const out = q => run({ queue: { items: [{ key: 'a|de', intervalMin: q, publishAt: '2026-12-29T03:00:00Z' }] } }).bad.filter(s => /intervalMin/.test(s)).length;
      return out(5) === 1 && out(120) === 1 && out(20) === 0 && out(60) === 0;
    }, 'Q4'],
    ['one key cannot hold two slots', () => run({ queue: { items: [...queue().items, { ...queue().items[0] }] } }).bad.some(s => /duplicate key/.test(s)), 'Q3'],
    ['two pages cannot share a slot', () => run({
      ledger: { entries: { ...ledger().entries, 'b|de': { ...held, status: 'queued' } } },
      queue: { items: [queue().items[0], { key: 'b|de', intervalMin: 25, publishAt: '2026-12-29T03:00:00Z' }] }
    }).bad.some(s => /not a later slot/.test(s)), 'Q5'],
    ['a slot with no ledger row is an orphan', () => run({ queue: { items: [{ key: 'ghost|en', intervalMin: 30, publishAt: '2026-12-29T03:00:00Z' }] } }).bad.some(s => /no such row/.test(s)), 'Q3'],
    ['a slot in the old millisecond form is named, not silently re-parsed', () => {
      const ms = run({ queue: { items: [{ key: 'a|de', intervalMin: 40, publishAt: '2026-12-29T03:00:00.000Z' }] } });
      return count(ms, /publishAt ".*" is not a second-precision UTC stamp/) === 1 && count(ms, /is not a timestamp/) === 0;
    }, 'Q8'],
    ['a queued row with no slot would never publish', () => run({ queue: { items: [] } }).bad.some(s => /queued with no slot/.test(s)), 'Q3'],
    ['re-booking a held row is legal and must not be flagged', () => run({
      ledger: { entries: { ...ledger().entries, 'b|en': { ...held, status: 'queued' } } },
      queue: { items: [...queue().items, { key: 'b|en', intervalMin: 30, publishAt: '2026-12-29T04:00:00Z' }] }
    }).bad.some(s => /status "live"|still books it|queued with no slot/.test(s)) === false, 'the valid re-book must not be flagged'],
    ['an unknown status is refused', () => run({ ledger: { entries: { 'a|en': { ...live, status: 'published' } } } }).bad.some(s => /unknown status/.test(s)), 'Q1'],
    ['a live row needs both stamps, in the shape the pages publish', () => {
      const noPub = run({ ledger: { entries: { 'a|en': { ...live, publishedAt: undefined, updatedAt: undefined } } } });
      const noUpd = run({ ledger: { entries: { 'a|en': { ...live, updatedAt: undefined } } } });
      const dayOnly = run({ ledger: { entries: { 'a|en': { ...live, publishedAt: '2026-12-28', updatedAt: '2026-12-28' } } } });
      return count(noPub, /live with no publishedAt/) === 1 && count(noPub, /live with no updatedAt/) === 1
        && count(noUpd, /live with no updatedAt/) === 1 && count(noUpd, /no publishedAt/) === 0
        && count(dayOnly, /not a second-precision UTC stamp/) === 2;
    }, 'D1/D2'],
    ['a date cannot be in the future or run backwards', () => {
      const future = run({ ledger: { entries: { 'a|en': { ...live, publishedAt: '2027-06-01T00:00:00Z', updatedAt: '2027-06-01T00:00:00Z' } } } });
      const back = run({ ledger: { entries: { 'a|en': { ...live, publishedAt: '2026-12-28T09:15:00Z', updatedAt: '2026-12-27T09:15:00Z' } } } });
      return count(future, /is in the future/) === 1 && count(back, /precedes publishedAt/) === 1;
    }, 'D3/D4'],
    ['an unreleased row must be dateless, in the ledger and in the schedule', () => {
      const led = run({ ledger: { entries: { 'a|en': { ...live }, 'a|de': { ...queued, publishedAt: '2026-12-29T09:00:00Z', updatedAt: '2026-12-29T09:00:00Z' } } } });
      const q = run({ queue: { items: [{ key: 'a|de', intervalMin: 40, publishAt: '2026-12-29T03:00:00Z', publishedAt: '2026-12-29T09:00:00Z' }] } });
      return count(led, /unreleased row must be dateless/) === 1 && count(q, /still queued but stamped/) === 1;
    }, 'D5'],
    ['the release log must mirror the ledger exactly', () => {
      const ok = { key: 'a|en', status: 'live', intervalMin: 30, publishAt: '2026-12-28T09:00:00Z', publishedAt: live.publishedAt, updatedAt: live.updatedAt };
      const clean = run({ queue: { items: [queue().items[0], ok] } });
      const drift = run({ queue: { items: [queue().items[0], { ...ok, updatedAt: '2026-12-29T07:30:00Z' }] } });
      const unlive = run({ queue: { items: [queue().items[0], { ...ok, publishedAt: undefined, updatedAt: undefined }] } });
      return count(clean, /disagrees with the ledger|marked live with no/) === 0
        && count(drift, /updatedAt .* disagrees with the ledger/) === 1
        && count(unlive, /marked live with no publishedAt/) === 1 && count(unlive, /marked live with no updatedAt/) === 1;
    }, 'D6'],
    ['a migrated pre-queue row is judged on its stamps, not on the old field', () => {
      const r = run({ ledger: { entries: { 'c|en': legacy } }, queue: { items: [] }, pages: new Set(['/en/guides/c/']), sm: new Set([B + '/en/guides/c/']) });
      return r.bad.length === 0;
    }, 'Q1 exemption'],
    ['a dead tool id on a scheduled page is reported as unreleasable', () => run({ tools: new Set(['other-tool']) }).blocked.some(s => /not in src\/data\/tools\.json/.test(s)), 'Q7'],
    ['a locale the site does not build is reported', () => run({ ledger: { entries: { 'a|th': { ...queued, lang: 'th' } } }, queue: { items: [{ key: 'a|th', intervalMin: 30, publishAt: '2026-12-29T03:00:00Z' }] }, pages: new Set(['/en/guides/a/']), sm: new Set([B + '/en/guides/a/']) }).blocked.some(s => /not built by config\/site\.json/.test(s)), 'Q7'],
  ];
  const fails = cases.filter(([name, fn]) => { try { return !fn(); } catch (e) { console.log(`  FAIL ${name}: ${e.message}`); return true; } });
  console.log(`  queue selftest ${fails.length ? 'FAIL' : 'ok'} — ${cases.length - fails.length}/${cases.length} cases (built-vs-scheduled agreement, ${GAP.min}-${GAP.max} min window, orphan slots, unreleasable rows, release stamps)`);
  for (const [name] of fails) console.log('  FAIL ' + name);
  return fails.length === 0;
}

// --------------------------------------------------------------------------- entry-point selftest
// judgeEntries is pure over page records, so a broken dist can be handed to it in memory. The fixtures here
// mirror src/templates.mjs markup exactly — a `#latest-guides` section wrapping a `.related-grid` of
// `<a class="tool-card" href="/<loc>/guides/<route>/">`, a `.breadcrumb` nav, a `#hub-<cat>` group section
// and a CollectionPage block — and the LAST case asserts those hooks are still spelled that way in the
// template source. Without that, renaming one class in templates.mjs would quietly turn every E-rule into a
// check of nothing, which is worse than no check because it reads as a pass.
function selftestEntries() {
  const B = 'https://x.test';
  const nav = { categoryMax: 2, relatedMax: 1, hubThreshold: 2, hubPageSize: 2 };
  const reg = { guides: [
    { route: 'alpha', path: 'guides/alpha/', tool: 'merge-pdf', cat: 'pdf', locales: ['en'], published: { en: '2026-12-20T10:00:00Z' }, updated: { en: '2026-12-22T10:00:00Z' } },
    { route: 'beta', path: 'guides/beta/', tool: 'split-pdf', cat: 'pdf', locales: ['en'], published: { en: '2026-12-26T10:00:00Z' }, updated: { en: '2026-12-27T10:00:00Z' } },
    // live for de only: an `en` page that links it is exactly the "queued in this locale" leak E1 exists for
    { route: 'gamma', path: 'guides/gamma/', tool: 'merge-pdf', cat: 'pdf', locales: ['de'], published: { de: '2026-12-21T10:00:00Z' }, updated: { de: '2026-12-23T10:00:00Z' } }
  ] };
  const toolById = new Map([['merge-pdf', { id: 'merge-pdf', cat: 'pdf' }], ['split-pdf', { id: 'split-pdf', cat: 'pdf' }]]);
  const planOf = pageSize => hubPlan({ registry: reg, locale: 'en', threshold: nav.hubThreshold, pageSize });
  const hubs = { en: planOf(nav.hubPageSize) };
  const card = r => `<a class="tool-card" href="/en/guides/${r}/"><span><b>T</b><small>d</small></span></a>`;
  const ldBlock = (pub, upd, routes) => `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org', '@type': 'CollectionPage', datePublished: pub, dateModified: upd, url: `${B}/en/guides/`,
    mainEntity: { '@context': 'https://schema.org', '@type': 'ItemList', numberOfItems: routes.length,
      itemListElement: routes.map((r, i) => ({ '@type': 'ListItem', position: i + 1, url: `${B}/en/guides/${r}/` })) }
  })}</script>`;
  const catPage = (cat, cards, o = {}) => ({
    loc: 'en', kind: 'category', cat, route: null, page: 0,
    html: `<nav class="breadcrumb"><a href="/en/">Home</a><span>${o.label || 'PDF'}</span></nav>`
      + `<section class="prose cat-guides" id="latest-guides"><h2>${o.hub === false ? 'Latest guides' : '<a class="cat-guides-more" href="/en/guides/">Latest guides</a>'}</h2><div class="related-grid">${cards}</div></section>`
  });
  const guidePage = (route, tool, cards, o = {}) => ({
    loc: 'en', kind: 'guide', cat: 'pdf', route, page: 0,
    html: `<nav class="breadcrumb" aria-label="Breadcrumb"><a href="/en/">Home</a>${o.hubLevel === false ? '' : '<span><a href="/en/guides/">Guides</a></span>'}<span><a href="/en/pdf/">${o.crumbLabel || 'PDF'}</a></span><span aria-current="page">${route}</span></nav>`
      + (o.backLink === false ? '<p>no tool link</p>' : `<p><a href="/en/pdf/${tool}/">${tool} free</a></p>`)
      + `<section class="prose" id="related-guides"><h2>More guides</h2><div class="related-grid">${cards}</div></section>`
  });
  const hubPage = o => ({
    loc: 'en', kind: 'hub', cat: null, route: null, page: o.page || 1,
    html: `<nav class="breadcrumb" aria-label="Breadcrumb"><a href="/en/">Home</a>${o.page > 1 ? '<span><a href="/en/guides/">Guides</a></span><span aria-current="page">2</span>' : '<span aria-current="page">Guides</span>'}</nav>`
      + (o.nav || '<nav class="hub-cats"><a href="#hub-pdf">PDF <small>2</small></a></nav>')
      + (o.sections || `<section class="prose hub-group" id="hub-pdf"><h2>PDF</h2><div class="related-grid">${o.cards}</div></section>`)
      + (o.extra || '')
      + ldScripts(o.pub, o.upd, o.routes, o.page > 1 ? `guides/page/${o.page}/` : 'guides/')
  });
  const ldScripts = (pub, upd, routes, pagePath) => {
    const crumbs = pagePath === 'guides/' ? [`${B}/en/`, `${B}/en/guides/`] : [`${B}/en/`, `${B}/en/guides/`, `${B}/en/${pagePath}`];
    return `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: crumbs.map((u, i) => ({ '@type': 'ListItem', position: i + 1, name: 'l' + (i + 1), item: u })) })}</script>` + ldBlock(pub, upd, routes);
  };
  // The one clean state: 2 live en guides, newest-first everywhere, hub page 1 holding both.
  const cleanPages = () => [
    catPage('pdf', card('beta') + card('alpha')),
    guidePage('alpha', 'merge-pdf', card('beta')),
    guidePage('beta', 'split-pdf', card('alpha')),
    hubPage({ cards: card('beta') + card('alpha'), pub: '2026-12-20T10:00:00Z', upd: '2026-12-27T10:00:00Z', routes: ['beta', 'alpha'] })
  ];
  const run = (pages, o = {}) => judgeEntries({ pages, reg, nav, hubs: 'hubs' in o ? o.hubs : hubs, crumbLabels: o.crumbLabels || { en: { pdf: 'PDF' } }, toolById });
  const hit = (pages, o, re) => run(pages, o).findings.filter(s => re.test(s)).length;
  const cases = [
    ['a clean build reports nothing AND counts what it saw', () => {
      const r = run(cleanPages());
      return r.findings.length === 0 && r.counts.strips === 1 && r.counts.stripCards === 2
        && r.counts.related === 2 && r.counts.hubPages === 1 && r.counts.hubCards === 2;
    }, 'positive control — the counts prove the rules read real markup, not an empty string'],
    ['E1 names a guide that is not live in the page locale', () => hit([catPage('pdf', card('beta') + card('gamma'))], {}, /E1 .*\/en\/guides\/gamma\/, which is not live in en/) === 1, 'a de-only route must not appear on an en strip'],
    ['E1 accepts the same route on a page where it IS live', () => {
      const deCat = { loc: 'de', kind: 'category', cat: 'pdf', route: null, page: 0, html: '<nav class="breadcrumb"><a href="/de/">Start</a><span>PDF</span></nav><section class="prose cat-guides" id="latest-guides"><h2>Neueste Anleitungen</h2><div class="related-grid"><a class="tool-card" href="/de/guides/gamma/"><span><b>T</b></span></a></div></section>' };
      return judgeEntries({ pages: [deCat], reg, nav, hubs: {}, crumbLabels: {}, toolById }).findings.length === 0;
    }, 'the rule keys on the page locale, not on the route name'],
    ['E1 flags a hub link the threshold never built', () => hit([{ loc: 'en', kind: 'home', cat: null, route: null, page: 0, html: `<a href="/en/guides/">Guides</a>` }], { hubs: {} }, /E1 .*which the threshold withheld/) === 1, 'a footer link to a withheld hub is a dead link'],
    ['E2 refuses an empty shell strip', () => hit([catPage('image', '')], {}, /E2 en\/image: ships a latest-guides strip with 0 card\(s\) but no live guide qualifies/) === 1, 'a heading over zero cards'],
    ['E2 wants the plan order, not insertion order', () => hit([catPage('pdf', card('alpha') + card('beta'))], {}, /E2 .*strip \[alpha beta\] != plan \[beta alpha\]/) === 1, 'published desc is the contract'],
    ['E2 caps the strip at categoryMax', () => hit([catPage('pdf', card('beta') + card('alpha') + card('beta'))], {}, /strip shows 3 cards, cap is 2/) === 1, 'the tools stay the headline'],
    ['E2 flags a missing strip', () => hit([{ loc: 'en', kind: 'category', cat: 'pdf', route: null, page: 0, html: '<nav class="breadcrumb"><a href="/en/">Home</a><span>PDF</span></nav>' }], {}, /E2 .*no strip was rendered/) === 1, 'a build that forgot the block'],
    ['E3 keeps the tool back-link', () => hit([guidePage('alpha', 'merge-pdf', card('beta'), { backLink: false })], {}, /E3 en\/guides\/alpha: no link back to its tool page/) === 1, 'every guide returns to its main tool'],
    ['E3 pins the sibling list to the plan', () => hit([guidePage('alpha', 'merge-pdf', card('gamma'))], {}, /E3 .*related cards \[gamma\] != plan \[beta\]/) === 1, 'a guide page is not free to pick its own siblings'],
    ['E5 refuses a hub below the threshold', () => hit([hubPage({ cards: card('beta') + card('alpha'), pub: '2026-12-20T10:00:00Z', upd: '2026-12-27T10:00:00Z', routes: ['beta', 'alpha'] })], { hubs: {} }, /E5 en\/guides\/: a hub page was built .*below the 2-guide threshold/) === 1, 'no thin index pages'],
    ['E4 takes its dates from the rows on the page', () => {
      const wrongMod = hit([hubPage({ cards: card('beta') + card('alpha'), pub: '2026-12-20T10:00:00Z', upd: '2026-12-31T00:00:00Z', routes: ['beta', 'alpha'] })], {}, /E4 en: hub dateModified .* != newest updatedAt/);
      const wrongPub = hit([hubPage({ cards: card('beta') + card('alpha'), pub: '2026-12-31T00:00:00Z', upd: '2026-12-27T10:00:00Z', routes: ['beta', 'alpha'] })], {}, /E4 en: hub datePublished .* != earliest published/);
      return wrongMod === 1 && wrongPub === 1;
    }, 'a build date sneaking onto an index page'],
    ['E4 keeps ItemList to this page rows', () => hit([hubPage({ cards: card('beta') + card('alpha'), pub: '2026-12-20T10:00:00Z', upd: '2026-12-27T10:00:00Z', routes: ['beta', 'gamma'] })], {}, /E4 en: hub ItemList url .* is not one of this page/) === 1, 'the JSON-LD list and the visible list are one list'],
    ['E4 checks anchors and the pager against the plan', () => {
      const anchor = hit([hubPage({ cards: card('beta') + card('alpha'), pub: '2026-12-20T10:00:00Z', upd: '2026-12-27T10:00:00Z', routes: ['beta', 'alpha'], extra: '<a href="#hub-image">Image</a>' })], {}, /E4 en: hub anchor #hub-image has no matching section id/);
      const pager = hit([hubPage({ cards: card('beta') + card('alpha'), pub: '2026-12-20T10:00:00Z', upd: '2026-12-27T10:00:00Z', routes: ['beta', 'alpha'], extra: `<a rel="next" href="/en/guides/page/2/">next</a>` })], {}, /E4 en: hub page 1 links rel=next .* the plan has no page 2/);
      const okHref = hit([hubPage({ cards: card('beta'), pub: '2026-12-26T10:00:00Z', upd: '2026-12-27T10:00:00Z', routes: ['beta'], extra: `<a rel="next" href="/en/guides/page/9/">next</a>` })], { hubs: { en: planOf(1) } }, /rel=next href \/en\/guides\/page\/9\/ != \/en\/guides\/page\/2\//);
      return anchor === 1 && pager === 1 && okHref === 1;
    }, 'a pager that points at a page nobody built'],
    ['E4 pagination partitions the live guides', () => {
      const p2 = { en: planOf(1) };
      const pages = [
        hubPage({ cards: card('beta'), pub: '2026-12-26T10:00:00Z', upd: '2026-12-27T10:00:00Z', routes: ['beta'], extra: `<a rel="next" href="/en/guides/page/2/">next</a>` }),
        hubPage({ page: 2, cards: card('alpha'), pub: '2026-12-20T10:00:00Z', upd: '2026-12-22T10:00:00Z', routes: ['alpha'], extra: `<a rel="prev" href="/en/guides/">prev</a>` })
      ];
      const two = judgeEntries({ pages, reg, nav, hubs: p2, crumbLabels: { en: { pdf: 'PDF' } }, toolById });
      const one = judgeEntries({ pages: [pages[0]], reg, nav, hubs: p2, crumbLabels: { en: { pdf: 'PDF' } }, toolById });
      return two.findings.length === 0 && one.findings.filter(s => /1 hub page\(s\) on disk, plan has 2/.test(s)).length === 1;
    }, 'the real multi-page hub path'],
    ['E6 wants the category page own label', () => {
      const mismatch = hit([guidePage('alpha', 'merge-pdf', card('beta'), { crumbLabel: 'Pdf Tools' })], {}, /E6 .*calls the category "Pdf Tools" while the category page itself says "PDF"/);
      const escaped = hit([guidePage('alpha', 'merge-pdf', card('beta'), { crumbLabel: 'PDF &amp; Word tools' })], { crumbLabels: { en: { pdf: 'PDF & Word tools' } } }, /E6/);
      const noCat = hit([guidePage('alpha', 'merge-pdf', card('beta'))], { crumbLabels: {} }, /E6 .*calls the category/);
      return mismatch === 1 && escaped === 0 && noCat === 0;
    }, 'a renamed nav label must not split the site into two taxonomies'],
    ['E6 ties the hub crumb level to the built hub', () => {
      const absent = hit([guidePage('alpha', 'merge-pdf', card('beta'), { hubLevel: false })], {}, /E6 .*hub breadcrumb level absent although the hub is built/);
      const extra = hit([guidePage('alpha', 'merge-pdf', card('beta'))], { hubs: {} }, /E6 .*hub breadcrumb level present but the hub was withheld/);
      return absent === 1 && extra === 1;
    }, 'the breadcrumb may only gain a level that has a page behind it'],
    ['E4 renders and lists one slice in category-group order', () => {
      // x1 newest, x2 middle, x3 oldest; x1+x3 are pdf and x2 is image, so the newest-first slice and the
      // grouped rendering genuinely differ — the case only means something if it does.
      const r2 = { guides: [
        { route: 'x1', path: 'guides/x1/', tool: 'merge-pdf', cat: 'pdf', locales: ['en'], published: { en: '2026-12-26T10:00:00Z' }, updated: { en: '2026-12-27T10:00:00Z' } },
        { route: 'x2', path: 'guides/x2/', tool: 'split-pdf', cat: 'image', locales: ['en'], published: { en: '2026-12-25T10:00:00Z' }, updated: { en: '2026-12-26T10:00:00Z' } },
        { route: 'x3', path: 'guides/x3/', tool: 'merge-pdf', cat: 'pdf', locales: ['en'], published: { en: '2026-12-24T10:00:00Z' }, updated: { en: '2026-12-25T10:00:00Z' } }
      ] };
      const plan2 = hubPlan({ registry: r2, locale: 'en', threshold: 2, pageSize: 3 });
      const pg = plan2.pages[0];
      const flat = pg.items.map(i => i.route), grouped = pg.render.map(i => i.route);
      if (flat.join(' ') !== 'x1 x2 x3' || grouped.join(' ') !== 'x1 x3 x2') return false;
      const sections = pg.groups.map(g => `<section class="prose hub-group" id="hub-${g.cat}"><h2>${g.cat}</h2><div class="related-grid">${g.rows.map(i => card(i.route)).join('')}</div></section>`).join('');
      const catsNav = `<nav class="hub-cats">${pg.groups.map(g => `<a href="#hub-${g.cat}">${g.cat} <small>${g.rows.length}</small></a>`).join('')}</nav>`;
      const judge = pages => judgeEntries({ pages, reg: r2, nav, hubs: { en: plan2 }, crumbLabels: {}, toolById }).findings;
      const asGrouped = judge([hubPage({ sections, nav: catsNav, routes: grouped, pub: pg.published, upd: pg.updated })]);
      const asFlatCards = judge([hubPage({ cards: flat.map(card).join(''), routes: grouped, pub: pg.published, upd: pg.updated })]);
      const asFlatLd = judge([hubPage({ sections, nav: catsNav, routes: flat, pub: pg.published, upd: pg.updated })]);
      return asGrouped.length === 0
        && asFlatCards.filter(s => /E4 .*cards \[x1 x2 x3\] != plan \[x1 x3 x2\]/.test(s)).length === 1
        && asFlatLd.filter(s => /E4 .*ItemList order .* != visible card order/.test(s)).length === 1;
    }, 'the anchors, the cards and the ListItem positions are one sequence'],
    ['E6 flags a hub breadcrumb that repeats its own Home level', () => {
      const good = hubPage({ cards: card('beta') + card('alpha'), pub: '2026-12-20T10:00:00Z', upd: '2026-12-27T10:00:00Z', routes: ['beta', 'alpha'] });
      const oneLevel = `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home', item: `${B}/en/` }] })}</script>`;
      const broken = good.html.split(/(?=<script type="application\/ld\+json">)/)
        .map(s => s.includes('"BreadcrumbList"') ? oneLevel : s).join('')
        .replace('<span aria-current="page">Guides</span>', '<span aria-current="page">Home</span>');
      const f = run([{ ...good, html: broken }]).findings;
      return f.filter(s => /E6 en: hub page 1 breadcrumb repeats its own first level \("Home"\)/.test(s)).length === 1
        && f.filter(s => /E4 en: hub page 1 BreadcrumbList ends at https:\/\/x\.test\/en\/, not at its own \/en\/guides\//.test(s)).length === 1;
    }, 'the index page must sit at the bottom of its own branch'],
    ['the template still spells the hooks the rules parse', () => {
      const tpl = readFileSync('src/templates.mjs', 'utf8');
      return ['id="latest-guides"', 'id="related-guides"', 'class="tool-card" href="${pageHref(locale, g.path)}"', 'class="prose hub-group" id="hub-${g.cat}"', 'href="#hub-${attr(g.cat)}"', '<a rel="prev" href="${pageHref(locale, prev.path)}"', '<a rel="next" href="${pageHref(locale, next.path)}"', '<span aria-current="page">', "'@type': 'CollectionPage'", "'@type': 'BreadcrumbList'"].every(s => tpl.includes(s));
    }, 'E1-E6 are only as good as these selectors'],
  ];
  const fails = cases.filter(([name, fn]) => { try { return !fn(); } catch (e) { console.log(`  FAIL ${name}: ${e.message}`); return true; } });
  console.log(`  entry-point selftest ${fails.length ? 'FAIL' : 'ok'} — ${cases.length - fails.length}/${cases.length} cases (exposure of non-live guides, strip plan + cap, sibling plan + tool back-link, hub threshold / pages / dates / pager / anchors, breadcrumb parity)`);
  for (const [name] of fails) console.log('  FAIL ' + name);
  return fails.length === 0;
}

// --------------------------------------------------------------------------- report
const statusCount = Object.values(ledger.entries).reduce((m, e) => { const s = e.status || 'live'; m[s] = (m[s] || 0) + 1; return m; }, {});
console.log(`\nledger ${rel('data/guides-manifest.json')}   live ${statusCount.live || 0} · queued ${statusCount.queued || 0} · held ${statusCount.held || 0}   (key <route>|<lang>)`);
// "next" has to mean the next page still waiting. Sorting every record mixes the release log into it, and a
// shipped page keeps its old booked slot as history — that made a healthy queue read as 20h overdue.
const waitingSlots = queue.items.filter(i => (i.status || 'queued') === 'queued').map(i => i.publishAt).sort();
console.log(`schedule ${rel('data/publish-queue.json')}${queue._missing ? ' (absent)' : ''}  ${queue.items.length} record(s) = ${waitingSlots.length} waiting + ${queue.items.length - waitingSlots.length} released, gaps ${GAP.min}-${GAP.max} min${waitingSlots.length ? `, next ${waitingSlots[0]}` : ', nothing waiting'}`);
console.log(`queue problems           ${qJudge.bad.length}   unreleasable slots ${qJudge.blocked.length}`);
for (const f of qJudge.bad.slice(0, 12)) console.log('  FAIL ' + f);
for (const f of qJudge.blocked.slice(0, 12)) console.log('  BLOCKED ' + f);
if (ledger._missing) other.push('data/guides-manifest.json is missing — the ledger is the dedup truth, every live page must have a row');
if (liveRows.length !== reg.guides.reduce((a, g) => a + g.locales.length, 0)) {
  for (const k of liveRows) if (!rows.some(r => `${r.route}|${r.loc}` === k)) other.push(`ledger ${k} is live but no page was built for it`);
}
for (const f of qJudge.bad.concat(qJudge.blocked)) other.push(f);

// ---- registry <-> ledger ----
// Only "live" rows may appear in the registry (and therefore in dist/ and sitemap.xml); "queued" and
// "held" rows must be absent. That is the whole point of the schedule, so it is checked in both directions.
const ledKeys = Object.keys(ledger.entries);
const regKeys = rows.map(r => `${r.route}|${r.loc}`);
for (const k of regKeys) if (!ledger.entries[k]) other.push(`the registry built ${k} but the ledger has no such row`);
for (const k of ledKeys) {
  const st = ledger.entries[k].status || 'live';
  const built = regKeys.includes(k);
  if (st === 'live' && !built) other.push(`ledger ${k} is live but the registry dropped it — the page would vanish from the sitemap`);
  if (st !== 'live' && built) other.push(`ledger ${k} is "${st}" yet the registry built it — the release queue is being ignored`);
}
for (const [k, e] of Object.entries(ledger.entries)) {
  if (!toolById.has(e.tool)) other.push(`ledger ${k}: tool "${e.tool}" is not a real tool id`);
  if (!cfg.locales.includes(e.lang)) other.push(`ledger ${k}: locale "${e.lang}" is not built`);
  if (!/^[a-f0-9]{12}$/.test(e.fingerprint)) other.push(`ledger ${k}: fingerprint "${e.fingerprint}" is not sha256-12`);
}

// ---- entry points: one read of every built page, then rules E1-E6 over what it found ----
// The scan is the exposure proof for the WHOLE site, not just the guide pages: a queued route that leaked
// into a tool page, a category strip, the footer or a hub is the failure this round could introduce, and
// only reading every page can say "0". Pages that never mention /guides/ contribute an empty record, so the
// pass stays cheap (~35 of 1223 pages carry text worth parsing). The tool-page mount count rides along in
// the same read instead of opening all 1040 tool pages a second time.
const catsJson = JSON.parse(await readFile('src/data/categories.json', 'utf8'));
const entryPages = [];
const crumbLabels = {};
let mounted = 0, unmountedExpected = 0;
const catSet = new Set(Object.keys(catsJson));
for (const f of [...distFiles].filter(p => p.endsWith('.html')).sort()) {
  const html = await readFile('dist' + f, 'utf8');
  const seg = f.slice(1).split('/');                     // "/en/pdf/index.html" -> ["en","pdf","index.html"]
  const loc = seg[0];
  if (!cfg.locales.includes(loc)) continue;              // the root redirect shell and the root 404
  const dirs = seg.slice(1, -1).join('/');
  const rec = { loc, kind: 'other', cat: null, route: null, page: 0, html: html.includes('/guides/') ? html : '' };
  if (dirs === '') rec.kind = 'home';
  else if (dirs === 'all') { rec.kind = 'category'; rec.cat = null; }
  else if (catSet.has(dirs)) { rec.kind = 'category'; rec.cat = dirs; }
  else if (dirs === 'guides') { rec.kind = 'hub'; rec.page = 1; }
  else if (/^guides\/page\/\d+$/.test(dirs)) { rec.kind = 'hub'; rec.page = Number(dirs.split('/')[2]); }
  else if (/^guides\/[^/]+$/.test(dirs)) { rec.kind = 'guide'; rec.route = dirs.slice(7); }
  else if (/^[^/]+\/[^/]+$/.test(dirs) && catSet.has(dirs.split('/')[0])) {
    rec.kind = 'tool'; rec.cat = dirs.split('/')[0];
    const toolId = dirs.split('/')[1];
    const expect = reg.guides.some(g => g.tool === toolId && g.locales.includes(loc));
    if (html.includes('id="related-guides"')) mounted++;
    if (!html.includes('id="related-guides"') && expect) unmountedExpected++;
  }
  if (rec.kind === 'category') {
    // The category page's own crumb label is the reference E6 compares a guide breadcrumb against, so read
    // it out of the <nav> only — the <h1> below it is the long-tail SEO name, deliberately a different string.
    const navHtml = (html.match(/<nav class="breadcrumb">([\s\S]*?)<\/nav>/) || [])[1] || '';
    const label = [...navHtml.matchAll(/<span[^>]*>([^<]+)<\/span>/g)].pop();
    if (label) { (crumbLabels[loc] = crumbLabels[loc] || {})[rec.cat || 'all'] = unesc(label[1]); }
  }
  entryPages.push(rec);
}
const entry = judgeEntries({ pages: entryPages, reg, nav, hubs, crumbLabels, toolById });

console.log(`guide pages built        ${rows.length} (${reg.guides.length} routes × locales) over ${new Set(rows.map(r => r.loc)).size} locale(s)`);
console.log(`internal links checked   ${hrefCount} (all resolved against dist/) — dead: ${dead.length}`);
console.log(`duplicate <title>        ${dupTitle.length}   duplicate <h1> ${dupH1.length}   (${rows.length} guide titles compared against ${titlesEverywhere.size} unique page titles / ${h1Everywhere.size} unique <h1>; pre-existing non-guide collisions ignored: ${siteDupes})`);
console.log(`JSON-LD problems         ${ldFail.length}`);
console.log(`sitemap problems         ${smFail.length}  (${smUrls.length} URLs total, ${guideSm.length} guide pages, ${hubSm.length} hub page(s))`);
console.log(`registry/ledger problems ${other.length}  (ledger entries ${ledKeys.length})`);
const wantMounts = new Set(rows.map(r => r.tool + '|' + r.loc)).size;
console.log(`tool pages with a guides block ${mounted} (expected ${wantMounts} tool×locale mounts, wrongly missing ${unmountedExpected})`);
// The four crawler entry points, counted so "0 dead links" is backed by "and here is what links guides".
const catKeys = Object.keys(catsJson).concat([null]);                  // every category plus /all/ (cat null)
const wantStrips = cfg.locales.reduce((a, l) => a + catKeys
  .filter(cat => categoryGuides({ registry: reg, locale: l, cat, max: nav.categoryMax }).length).length, 0);
console.log(`guide entry points       ${entry.counts.guideHrefs} in-site guide href(s) over ${entryPages.length} built page(s); category strips ${entry.counts.strips}/${wantStrips} with ${entry.counts.stripCards} card(s) (cap ${nav.categoryMax}, ${catKeys.length} category pages × ${cfg.locales.length} locales); guide→guide cards ${entry.counts.related} (cap ${nav.relatedMax}); hub ${hubPagesPlanned ? `${entry.counts.hubPages} page(s) with ${entry.counts.hubCards} card(s) — ${Object.entries(hubs).map(([l, p]) => `${l}:${p.pages.length}p/${p.total}`).join(' ')}` : `withheld — every locale below ${nav.hubThreshold}`}`);
console.log(`entry-point problems     ${entry.findings.length}`);
for (const f of entry.findings.slice(0, 12)) console.log('  FAIL ' + f);
const rng = (k, fmt = String) => rows.length ? `${fmt(Math.min(...rows.map(r => r[k])))}–${fmt(Math.max(...rows.map(r => r[k])))}` : '—';
console.log(`copy: ${rng('words')} words/page, ${rng('steps')} steps, ${rng('faqs')} FAQs, ${rng('titleCp')} cp titles, ${rng('toolLinks')} tool anchors`);
for (const list of [dead, ldFail, dupTitle, dupH1, smFail, other, entry.findings]) for (const f of list.slice(0, 12)) console.log('  FAIL ' + f);
const bad = dead.length + ldFail.length + dupTitle.length + dupH1.length + smFail.length + other.length + entry.findings.length;
console.log(bad ? `\n${bad} delivery finding(s)` : '\nDELIVERY CHECKS PASS — no dead link, no duplicate title/h1, every JSON-LD block parses and matches the visible page, sitemap exact, ledger == registry, and every guide link on the site points at a page that is live in its own locale');

// workbook backfill: one row per LEDGER entry, ready to paste into Keywords_Master. Publish_Status tells
// the owner what the pipeline actually did — Queued is booked and copy-validated but not public yet, Live
// is built and sitemapped (and carries its word count), Held was taken off the schedule on purpose.
// Published_At / Updated_At are copied verbatim from the ledger, i.e. they are the exact strings the page's
// JSON-LD and the sitemap <lastmod> publish, so the workbook can never drift from what shipped.
if (!process.argv.includes('--csv=0')) {
  const wordsBy = new Map(rows.map(r => [`${r.route}|${r.loc}`, r.words]));
  const stateOf = e => e.status === 'queued' ? 'Queued' : e.status === 'held' ? 'Held' : 'Live';
  const csv = ['Lang,Guide_Route_EN_url,Guide_URL,Tool_Slug,Priority,Fingerprint,Generated,Published_At,Updated_At,ContentWords,Publish_Status']
    .concat(Object.entries(ledger.entries).map(([k, e]) => {
      const w = wordsBy.get(k);
      return `${e.lang},${e.route}/,${e.guide_url},${e.tool_slug || e.tool},${e.priority || ''},${e.fingerprint},${e.generated},${e.publishedAt || ''},${e.updatedAt || ''},${w === undefined ? '' : w},${stateOf(e)}`;
    })).join('\n') + '\n';
  await writeFile('data/guides-backfill.csv', csv, 'utf8');
  const cnt = Object.values(ledger.entries).reduce((m, e) => { const s = stateOf(e); m[s] = (m[s] || 0) + 1; return m; }, {});
  console.log(`wrote data/guides-backfill.csv (${Object.keys(ledger.entries).length} rows: ${Object.entries(cnt).map(([k, v]) => `${v} ${k}`).join(', ')})`);
}
process.exitCode = bad ? 1 : 0;
