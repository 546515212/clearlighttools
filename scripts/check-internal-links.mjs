#!/usr/bin/env node
// Internal-linking contract for every built page: 80 tool detail pages × 13 locales, plus the guide
// pages src/data/guides.json claims (scripts/build-guides.mjs writes both the registry and its copy).
// The owner asked for a breadcrumb (UI + JSON-LD) and a same-category "related tools" matrix on each
// tool page, and for >=2 anchored links from every guide to its tool page; this gate proves both
// shipped correctly on the BUILT dist/ artifacts, in every locale, and keeps them correct.
//
//   node scripts/check-internal-links.mjs            # scan every built page, report
//   node scripts/check-internal-links.mjs --strict   # exit 1 on any finding
//   node scripts/check-internal-links.mjs --selftest # prove each rule can see a regression
//
//   B1  visible <nav class="breadcrumb" aria-label="Breadcrumb"> with exactly three levels:
//       Home (link /<loc>/), Category (link /<loc>/<cat>/), current tool (span aria-current="page",
//       NO link). Every href keeps the page's OWN locale prefix; every name is non-empty.
//   B2  exactly one BreadcrumbList JSON-LD: 3 ListItem, position 1/2/3, each with a non-empty name and
//       an ABSOLUTE item on the owner domain with a SINGLE locale prefix — paths /<loc>/, /<loc>/<cat>/,
//       /<loc>/<cat>/<id>/, INCLUDING the current tool (level 3). Names equal the visible nav names.
//       This is the rule that catches the old /en//en/ double-prefix bug and the missing level-3 item.
//   R1  a related-tools card grid <section id="related"> BELOW the tool panel, with exactly min(6, N-1)
//       (=> 4–6) <a class="tool-card"> links, ALL in the page's own category (data-cat), NONE pointing
//       at the current tool, every href locale-prefixed /<loc>/<cat>/<otherId>/, each card carrying a
//       localized name <b> AND a short description <small>. No duplicate targets.
//   G1–G5 (guide pages) and G6 (the tool page that owns a guide) are documented above judgeGuidePage
//       and judgeToolGuides: breadcrumb, BreadcrumbList, >=2 tool anchors with one inside the steps,
//       HowTo/FAQPage kept in sync with the visible content, valid cross-link cards, exact mount.
// Every rule is paired with a mutation in --selftest that must flip its verdict, so a check that
// silently stops comparing is refused. Pure judge: the HTML travels in, the selftest hands it sabotage.
import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './lib-node.mjs';

const strict = process.argv.includes('--strict');
const cfg = JSON.parse(await readFile(join(ROOT, 'config', 'site.json'), 'utf8'));
const tools = JSON.parse(await readFile(join(ROOT, 'src', 'data', 'tools.json'), 'utf8'));
const BASE = String(cfg.baselineUrl).replace(/\/$/, '');

const unescape = s => String(s)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// ids of the OTHER tools in the same category — the only legal related targets, self excluded.
const sameCatOf = cat => tools.filter(t => t.cat === cat).map(t => t.id);
function ctxFor(loc, tool) {
  const sameCat = sameCatOf(tool.cat).filter(id => id !== tool.id);
  return { loc, cat: tool.cat, id: tool.id, base: BASE, sameCat, expect: Math.min(6, sameCat.length) };
}

// Guide registry (written by scripts/build-guides.mjs). Absent registry = no guide pages expected, and
// the guide half of this gate reports zero pages rather than inventing a contract.
const guidesFile = join(ROOT, 'src', 'data', 'guides.json');
const guideRegistry = existsSync(guidesFile) ? (JSON.parse(await readFile(guidesFile, 'utf8')).guides || []) : [];
const TOOL_KEYS = new Set(tools.map(t => `${t.cat}/${t.id}`));
const routesIn = {};                     // loc -> Set(routes that ship in that locale)
const routesByTool = {};                 // `${loc}|${toolId}` -> [route]
for (const g of guideRegistry) {
  for (const l of g.locales || []) {
    (routesIn[l] ||= new Set()).add(g.route);
    (routesByTool[`${l}|${g.tool}`] ||= []).push(g.route);
  }
}
function guideCtxFor(loc, g) {
  return { loc, route: g.route, cat: g.cat, toolId: g.tool, base: BASE, guidePaths: routesIn[loc] || new Set() };
}

// Pure: hand it a page's HTML and its context; it returns findings. The selftest reuses this verbatim
// on sabotaged copies, so the rules cannot drift from what is actually scanned.
export function judgeToolPage(html, ctx) {
  const fails = [];
  let cases = 0;
  const { loc, cat, id, base, sameCat, expect } = ctx;
  const tag = `${loc}/${cat}/${id}`;
  const src = String(html || '');
  if (!src.trim()) return { fails: [`${tag}: blank page (non-empty guard)`], cases: 1 };

  const paths = ['', `${cat}/`, `${cat}/${id}/`];
  const wantItems = paths.map(p => `${base}/${loc}/${p}`);

  // ---- B1 visible breadcrumb -----------------------------------------------------------------
  cases++;
  const navM = src.match(/<nav class="breadcrumb"([^>]*)>([\s\S]*?)<\/nav>/);
  const navNames = [null, null, null];
  if (!navM) {
    fails.push(`B1 ${tag}: no <nav class="breadcrumb"> (blank or removed?)`);
  } else {
    if (!/aria-label="Breadcrumb"/.test(navM[1])) fails.push(`B1 ${tag}: breadcrumb nav missing aria-label="Breadcrumb"`);
    const inner = navM[2];
    const l0 = inner.match(/^\s*<a href="([^"]+)">([^<]*)<\/a>/);
    const l1 = inner.match(/<span><a href="([^"]+)">([^<]*)<\/a><\/span>/);
    const l2 = inner.match(/<span aria-current="page">([\s\S]*?)<\/span>/);
    if (!l0 || l0[1] !== `/${loc}/`) fails.push(`B1 ${tag}: level-1 Home link is not /${loc}/ (got ${l0 ? l0[1] : 'none'})`);
    if (!l1 || l1[1] !== `/${loc}/${cat}/`) fails.push(`B1 ${tag}: level-2 Category link is not /${loc}/${cat}/ (got ${l1 ? l1[1] : 'none'})`);
    if (!l2) fails.push(`B1 ${tag}: level-3 current tool is not <span aria-current="page">`);
    else if (/<a\b/.test(l2[1])) fails.push(`B1 ${tag}: level-3 current tool must NOT be a link`);
    navNames[0] = l0 ? unescape(l0[2]).trim() : '';
    navNames[1] = l1 ? unescape(l1[2]).trim() : '';
    navNames[2] = l2 ? unescape(l2[1].replace(/<[^>]*>/g, '')).trim() : '';
    navNames.forEach((n, i) => { if (!n) fails.push(`B1 ${tag}: level-${i + 1} name is empty`); });
  }

  // ---- B2 BreadcrumbList JSON-LD -------------------------------------------------------------
  cases++;
  const lds = [];
  for (const m of src.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { lds.push(JSON.parse(m[1])); }
    catch (e) { fails.push(`B2 ${tag}: a JSON-LD block does not parse: ${e.message}`); }
  }
  const bcs = lds.filter(o => o && o['@type'] === 'BreadcrumbList');
  if (bcs.length !== 1) {
    fails.push(`B2 ${tag}: expected exactly 1 BreadcrumbList, found ${bcs.length}`);
  } else {
    const list = Array.isArray(bcs[0].itemListElement) ? bcs[0].itemListElement : [];
    if (list.length !== 3) fails.push(`B2 ${tag}: BreadcrumbList has ${list.length} items, expected 3`);
    list.forEach((it, i) => {
      if (!it || it['@type'] !== 'ListItem') { fails.push(`B2 ${tag}: item ${i + 1} is not a ListItem`); return; }
      if (it.position !== i + 1) fails.push(`B2 ${tag}: item ${i + 1} position is ${it.position}, expected ${i + 1}`);
      const nm = String(it.name || '').trim();
      if (!nm) fails.push(`B2 ${tag}: item ${i + 1} name is empty`);
      else if (navNames[i] && nm !== navNames[i]) fails.push(`B2 ${tag}: item ${i + 1} name "${nm}" != nav name "${navNames[i]}"`);
      if (it.item !== wantItems[i]) fails.push(`B2 ${tag}: item ${i + 1} item is "${it.item}", expected "${wantItems[i]}" (absolute, single locale prefix, level 3 included)`);
    });
  }

  // ---- R1 related-tools card grid ------------------------------------------------------------
  cases++;
  const secM = src.match(/<section class="prose" id="related">([\s\S]*?)<\/section>/);
  if (!secM) {
    fails.push(`R1 ${tag}: no <section id="related"> related-tools grid`);
  } else {
    const sec = secM[1];
    const head = sec.match(/<h2>([^<]*)<\/h2>/);
    if (!head || !unescape(head[1]).trim()) fails.push(`R1 ${tag}: related grid heading is empty`);
    const cards = [...sec.matchAll(/<a class="tool-card" href="([^"]+)"[^>]*data-cat="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
    if (cards.length !== expect) fails.push(`R1 ${tag}: related grid has ${cards.length} cards, expected ${expect} (4–6, same category, self excluded)`);
    if (expect < 4 || expect > 6) fails.push(`R1 ${tag}: expected related count ${expect} is outside 4–6 (category too small?)`);
    const seen = new Set();
    for (const c of cards) {
      const href = c[1], dcat = c[2], body = c[3];
      const hm = href.match(new RegExp(`^/${loc}/${cat}/([^/]+)/$`));
      if (dcat !== cat) fails.push(`R1 ${tag}: related card data-cat="${dcat}" != page category "${cat}"`);
      if (!hm) fails.push(`R1 ${tag}: related href "${href}" is not /${loc}/${cat}/<id>/ (locale/category prefix broken)`);
      else {
        const oid = hm[1];
        if (oid === id) fails.push(`R1 ${tag}: related grid links to the current tool (${oid}) — self must be excluded`);
        else if (!sameCat.includes(oid)) fails.push(`R1 ${tag}: related target "${oid}" is not a same-category tool`);
        if (seen.has(href)) fails.push(`R1 ${tag}: duplicate related target ${href}`);
        seen.add(href);
      }
      const nm = body.match(/<b>([^<]*)<\/b>/);
      const ds = body.match(/<small>([^<]*)<\/small>/);
      if (!nm || !unescape(nm[1]).trim()) fails.push(`R1 ${tag}: related card ${href} has no name`);
      if (!ds || !unescape(ds[1]).trim()) fails.push(`R1 ${tag}: related card ${href} has no short description`);
    }
    // placement: the grid sits BELOW the interactive panel, not above it
    const relIdx = src.indexOf('id="related"');
    const panelIdx = src.indexOf('id="tool-panel"');
    if (panelIdx >= 0 && relIdx >= 0 && relIdx < panelIdx) fails.push(`R1 ${tag}: related grid is above the tool panel, must be below main content`);
  }

  return { fails, cases };
}

// ---------------------------------------------------------------------------
// Guide pages (src/data/guides.json -> /<locale>/guides/<route>/)
// ---------------------------------------------------------------------------
// G1  breadcrumb: same 3-level contract as B1, but level 2 is the tool's CATEGORY page (no /guides/
//     hub exists, so the middle crumb is a URL that really ships).
// G2  BreadcrumbList JSON-LD: 3 items whose names equal the visible crumbs and whose items are
//     absolute, single-prefix: /<loc>/, /<loc>/<cat>/, /<loc>/guides/<route>/.
// G3  the owner's anchor rule (Qoder_Batch_Rules R-03): at least TWO links to the mapped tool page
//     inside the article, and at least ONE of them inside the numbered steps — not both above the fold.
// G4  structured data must describe what the visitor sees: HowTo step count == <ol class="steps"> <li>
//     count, FAQPage entity count == <details> count, and every visible question text is a LD name.
// G5  bottom cross-links: #related-guides + #related-tools together carry >=3 distinct tool-card
//     links, each locale-prefixed, each target real: a guide the registry ships in THIS locale, or a
//     tool page that exists. Never the page itself.
export function judgeGuidePage(html, ctx) {
  const fails = [];
  let cases = 0;
  const { loc, route, cat, toolId, base, guidePaths } = ctx;
  const tag = `${loc}/guides/${route}`;
  const src = String(html || '');
  if (!src.trim()) return { fails: [`${tag}: blank page (non-empty guard)`], cases: 1 };
  const article = (src.match(/<article class="prose guide-prose">([\s\S]*?)<\/article>/) || [])[1];
  if (!article) return { fails: [`${tag}: no <article class="prose guide-prose"> — the template changed`], cases: 1 };

  const paths = ['', `${cat}/`, `guides/${route}/`];
  const wantItems = paths.map(p => `${base}/${loc}/${p}`);

  // ---- G1 visible breadcrumb --------------------------------------------------------------------
  cases++;
  const navM = src.match(/<nav class="breadcrumb"([^>]*)>([\s\S]*?)<\/nav>/);
  const navNames = [null, null, null];
  if (!navM) fails.push(`G1 ${tag}: no <nav class="breadcrumb">`);
  else {
    if (!/aria-label="Breadcrumb"/.test(navM[1])) fails.push(`G1 ${tag}: breadcrumb nav missing aria-label="Breadcrumb"`);
    const inner = navM[2];
    const l0 = inner.match(/^\s*<a href="([^"]+)">([^<]*)<\/a>/);
    const l1 = inner.match(/<span><a href="([^"]+)">([^<]*)<\/a><\/span>/);
    const l2 = inner.match(/<span aria-current="page">([\s\S]*?)<\/span>/);
    if (!l0 || l0[1] !== `/${loc}/`) fails.push(`G1 ${tag}: level-1 Home link is not /${loc}/ (got ${l0 ? l0[1] : 'none'})`);
    if (!l1 || l1[1] !== `/${loc}/${cat}/`) fails.push(`G1 ${tag}: level-2 Category link is not /${loc}/${cat}/ (got ${l1 ? l1[1] : 'none'})`);
    if (!l2) fails.push(`G1 ${tag}: level-3 current guide is not <span aria-current="page">`);
    else if (/<a\b/.test(l2[1])) fails.push(`G1 ${tag}: level-3 current guide must NOT be a link`);
    navNames[0] = l0 ? unescape(l0[2]).trim() : '';
    navNames[1] = l1 ? unescape(l1[2]).trim() : '';
    navNames[2] = l2 ? unescape(l2[1].replace(/<[^>]*>/g, '')).trim() : '';
    navNames.forEach((n, i) => { if (!n) fails.push(`G1 ${tag}: level-${i + 1} name is empty`); });
  }

  // ---- G2 BreadcrumbList JSON-LD ----------------------------------------------------------------
  cases++;
  const lds = [];
  for (const m of src.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { lds.push(JSON.parse(m[1])); } catch (e) { fails.push(`G2 ${tag}: a JSON-LD block does not parse: ${e.message}`); }
  }
  const bcs = lds.filter(o => o && o['@type'] === 'BreadcrumbList');
  if (bcs.length !== 1) fails.push(`G2 ${tag}: expected exactly 1 BreadcrumbList, found ${bcs.length}`);
  else {
    const list = Array.isArray(bcs[0].itemListElement) ? bcs[0].itemListElement : [];
    if (list.length !== 3) fails.push(`G2 ${tag}: BreadcrumbList has ${list.length} items, expected 3`);
    list.forEach((it, i) => {
      if (!it || it['@type'] !== 'ListItem') { fails.push(`G2 ${tag}: item ${i + 1} is not a ListItem`); return; }
      if (it.position !== i + 1) fails.push(`G2 ${tag}: item ${i + 1} position is ${it.position}, expected ${i + 1}`);
      const nm = String(it.name || '').trim();
      if (!nm) fails.push(`G2 ${tag}: item ${i + 1} name is empty`);
      else if (navNames[i] && nm !== navNames[i]) fails.push(`G2 ${tag}: item ${i + 1} name "${nm}" != nav name "${navNames[i]}"`);
      if (it.item !== wantItems[i]) fails.push(`G2 ${tag}: item ${i + 1} item is "${it.item}", expected "${wantItems[i]}"`);
    });
  }

  // ---- G3 tool anchors ---------------------------------------------------------------------------
  cases++;
  const toolHref = `/${loc}/${cat}/${toolId}/`;
  const inArticle = [...article.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
  const toTool = inArticle.filter(a => a[1] === toolHref);
  if (toTool.length < 2) fails.push(`G3 ${tag}: ${toTool.length} link(s) to the tool page ${toolHref}, expected >=2 (R-03)`);
  const stepsSec = (article.match(/<section id="how-to">([\s\S]*?)<\/section>/) || [])[1];
  if (!stepsSec) fails.push(`G3 ${tag}: no <section id="how-to"> steps block`);
  else if (!stepsSec.includes(`href="${toolHref}"`)) fails.push(`G3 ${tag}: no tool anchor inside the steps (one must be above the fold, one in the steps)`);
  for (const a of inArticle) {
    if (!a[1].startsWith(`/${loc}/`)) fails.push(`G3 ${tag}: body link "${a[1]}" drops the /${loc}/ prefix`);
    if (!unescape(a[2]).trim()) fails.push(`G3 ${tag}: body link "${a[1]}" has empty anchor text`);
  }

  // ---- G4 LD matches the visible content ---------------------------------------------------------
  cases++;
  const how = lds.filter(o => o && o['@type'] === 'HowTo');
  const faq = lds.filter(o => o && o['@type'] === 'FAQPage');
  if (how.length !== 1) fails.push(`G4 ${tag}: expected exactly 1 HowTo, found ${how.length}`);
  else if (stepsSec) {
    const vis = [...stepsSec.matchAll(/<li>/g)].length;
    const ld = (how[0].step || []).length;
    if (ld !== vis) fails.push(`G4 ${tag}: HowTo has ${ld} steps, the page shows ${vis}`);
    if (!String(how[0].name || '').trim()) fails.push(`G4 ${tag}: HowTo name is empty`);
  }
  if (faq.length !== 1) fails.push(`G4 ${tag}: expected exactly 1 FAQPage, found ${faq.length}`);
  else {
    const faqSec = (article.match(/<section id="faq">([\s\S]*?)<\/section>/) || [])[1];
    const vis = faqSec ? [...faqSec.matchAll(/<summary>([\s\S]*?)<\/summary>/g)].map(m => unescape(m[1].replace(/<[^>]*>/g, '')).trim()) : [];
    const ent = (faq[0].mainEntity || []).map(e => String(e && e.name || '').trim());
    if (ent.length !== vis.length) fails.push(`G4 ${tag}: FAQPage has ${ent.length} entities, the page shows ${vis.length}`);
    vis.forEach((q, i) => { if (ent[i] !== q) fails.push(`G4 ${tag}: FAQ ${i + 1} visible question "${q}" != LD name "${ent[i]}"`); });
    ent.forEach(t => { if (!t) fails.push(`G4 ${tag}: a FAQPage entity has an empty name`); });
  }

  // ---- G5 cross-link cards -----------------------------------------------------------------------
  cases++;
  const cards = [];
  for (const id of ['related-guides', 'related-tools']) {
    const sec = (src.match(new RegExp(`<section class="prose" id="${id}">([\\s\\S]*?)<\\/section>`)) || [])[1];
    if (!sec) continue;
    const head = sec.match(/<h2>([^<]*)<\/h2>/);
    if (!head || !unescape(head[1]).trim()) fails.push(`G5 ${tag}: section ${id} has no heading`);
    for (const c of sec.matchAll(/<a class="tool-card" href="([^"]+)"[^>]*>/g)) cards.push(c[1]);
  }
  if (cards.length < 3) fails.push(`G5 ${tag}: ${cards.length} cross-link card(s) at the bottom, expected >=3`);
  if (new Set(cards).size !== cards.length) fails.push(`G5 ${tag}: duplicate cross-link card target`);
  for (const h of cards) {
    if (!h.startsWith(`/${loc}/`)) fails.push(`G5 ${tag}: card href "${h}" drops the /${loc}/ prefix`);
    if (h === `/${loc}/guides/${route}/`) fails.push(`G5 ${tag}: page links itself as a related guide`);
    const gm = new RegExp(`^\\/${loc}\\/guides\\/([^/]+)\\/$`).exec(h);
    if (gm) { if (!guidePaths.has(gm[1])) fails.push(`G5 ${tag}: card links guide "${gm[1]}", which the registry does not ship in ${loc}`); continue; }
    const tm = new RegExp(`^\\/${loc}\\/([^/]+)\\/([^/]+)\\/$`).exec(h);
    if (!tm) fails.push(`G5 ${tag}: card href "${h}" is neither a guide nor a /${loc}/<cat>/<tool>/ page`);
    else if (!TOOL_KEYS.has(`${tm[1]}/${tm[2]}`)) fails.push(`G5 ${tag}: card links tool "${tm[1]}/${tm[2]}", which tools.json does not have`);
  }
  return { fails, cases };
}

// The tool page half of the same contract: where a locale HAS guides for a tool, the page must mount
// the block; where it does not, the block must be absent (an unmounted guide is an orphan, a mounted
// one that 404s is a dead link — both are findings).
export function judgeToolGuides(html, ctx) {
  const { loc, toolId, routes } = ctx;
  const fails = [];
  const src = String(html || '');
  const tag = `${loc}/tool/${toolId}`;
  const sec = (src.match(/<section class="prose" id="related-guides">([\s\S]*?)<\/section>/) || [])[1];
  if (!routes.length) {
    if (sec) fails.push(`G6 ${tag}: guides block mounted but the registry has no ${loc} guide for this tool`);
    return { fails, cases: 1 };
  }
  if (!sec) { fails.push(`G6 ${tag}: ${routes.length} guide(s) exist for this tool in ${loc} but no #related-guides block was mounted`); return { fails, cases: 1 }; }
  let cases = 0;
  cases++;
  const head = sec.match(/<h2>([^<]*)<\/h2>/);
  if (!head || !unescape(head[1]).trim()) fails.push(`G6 ${tag}: guides block heading is empty`);
  const hrefs = [...sec.matchAll(/<a class="tool-card" href="([^"]+)"[^>]*>/g)].map(m => m[1]);
  if (hrefs.length !== routes.length) fails.push(`G6 ${tag}: guides block lists ${hrefs.length} card(s), expected ${routes.length}`);
  const want = new Set(routes.map(r => `/${loc}/guides/${r}/`));
  for (const h of hrefs) if (!want.has(h)) fails.push(`G6 ${tag}: guides card "${h}" is not an indexed guide for this tool/locale`);
  for (const w of want) if (!hrefs.includes(w)) fails.push(`G6 ${tag}: guide ${w} is not linked from the tool page`);
  return { fails, cases };
}

async function readPage(loc, tool) {
  const f = join(ROOT, 'dist', loc, tool.cat, tool.id, 'index.html');
  if (!existsSync(f)) return null;
  return readFile(f, 'utf8');
}
async function readGuidePage(loc, route) {
  const f = join(ROOT, 'dist', loc, 'guides', route, 'index.html');
  if (!existsSync(f)) return null;
  return readFile(f, 'utf8');
}

// ---------------------------------------------------------------- selftest
if (process.argv.includes('--selftest')) {
  const probe = tools.find(t => t.cat === 'image' && t.id === 'compress-image') || tools[0];
  const loc = cfg.defaultLocale;
  const ctx = ctxFor(loc, probe);
  const realHtml = await readPage(loc, probe);
  if (realHtml == null) { console.log('  FAIL dist tool page missing — run `node build.mjs` first'); process.exit(1); }
  const selfHref = `/${loc}/${probe.cat}/${probe.id}/`;
  const firstCardHref = (realHtml.match(/<section class="prose" id="related">[\s\S]*?<a class="tool-card" href="([^"]+)"/) || [])[1];
  const secOuter = realHtml.match(/<section class="prose" id="related">[\s\S]*?<\/section>/)[0];

  const cases = [
    ['the real page passes every rule', h => h, r => !r.fails.length && r.cases >= 3],
    ['a blanked page fails the non-empty guard', () => '', r => r.fails.some(f => /non-empty guard/.test(f))],
    ['a wrong aria-label is caught', h => h.replace('aria-label="Breadcrumb"', 'aria-label="Home"'), r => r.fails.some(f => /B1.*aria-label/.test(f))],
    ['a linked current-tool level is caught', h => h.replace(/<span aria-current="page">([^<]*)<\/span>/, `<span aria-current="page"><a href="${selfHref}">$1</a></span>`), r => r.fails.some(f => /B1.*must NOT be a link/.test(f))],
    ['a Home link that drops the locale is caught', h => h.replace('<nav class="breadcrumb" aria-label="Breadcrumb">\n      <a href="/' + loc + '/">', '<nav class="breadcrumb" aria-label="Breadcrumb">\n      <a href="/">'), r => r.fails.some(f => /B1.*level-1 Home/.test(f))],
    ['a double-locale JSON-LD item is caught', h => h.replace(`"item":"${BASE}/${loc}/${probe.cat}/"`, `"item":"${BASE}/${loc}/${loc}/${probe.cat}/"`), r => r.fails.some(f => /B2.*item 2 item/.test(f))],
    ['a missing level-3 JSON-LD item is caught', h => h.replace(`,"item":"${BASE}/${loc}/${probe.cat}/${probe.id}/"`, ''), r => r.fails.some(f => /B2.*item 3 item/.test(f))],
    ['a wrong JSON-LD position is caught', h => h.replace('"position":2', '"position":9'), r => r.fails.some(f => /B2.*position/.test(f))],
    ['a self-link in the related grid is caught', h => h.replace(`class="tool-card" href="${firstCardHref}"`, `class="tool-card" href="${selfHref}"`), r => r.fails.some(f => /R1.*self must be excluded/.test(f))],
    ['a wrong-category related card is caught', h => h.replace(`data-cat="${probe.cat}"`, 'data-cat="pdf"'), r => r.fails.some(f => /R1.*data-cat/.test(f))],
    ['a related card without a description is caught', h => h.replace(/(<section class="prose" id="related">[\s\S]*?)<small>[^<]*<\/small>/, '$1'), r => r.fails.some(f => /R1.*no short description/.test(f))],
    ['too few related cards are caught', h => {
      const kept = [...secOuter.matchAll(/<a class="tool-card"[\s\S]*?<\/a>/g)].slice(0, 3).join('\n        ');
      const rebuilt = secOuter.replace(/(<div class="related-grid">)[\s\S]*?(<\/div>)/, `$1\n        ${kept}\n      $2`);
      return h.replace(secOuter, rebuilt);
    }, r => r.fails.some(f => /R1.*expected/.test(f))],
    ['a related grid moved above the panel is caught', h => {
      const without = h.replace(secOuter, '');
      const at = without.indexOf('<div class="panel tool-panel"');
      return without.slice(0, at) + secOuter + '\n' + without.slice(at);
    }, r => r.fails.some(f => /R1.*above the tool panel/.test(f))]
  ];
  // ---- guide rules (G1–G6) get the same sabotage proof, on a real built guide page --------------
  // each entry: [judge, name, mutate, ok, ctxOverride?]  — judge is 'guide' or 'tool', so a case can
  // never silently run against the wrong page.
  const gcases = [];
  const probeGuide = guideRegistry.find(g => (g.locales || []).includes(loc));
  if (probeGuide) {
    const gctx = guideCtxFor(loc, probeGuide);
    const gHtml = await readGuidePage(loc, probeGuide.route);
    if (gHtml == null) { console.log(`  FAIL dist/${loc}/guides/${probeGuide.route}/index.html missing — run \`node build.mjs\` first`); process.exit(1); }
    const toolHtml = await readPage(loc, { cat: probeGuide.cat, id: probeGuide.tool });
    if (toolHtml == null) { console.log(`  FAIL dist tool page for ${probeGuide.tool} missing`); process.exit(1); }
    const tctx = { loc, toolId: probeGuide.tool, routes: routesByTool[`${loc}|${probeGuide.tool}`] || [] };
    if (!tctx.routes.length) { console.log(`  FAIL registry has no ${loc} guide for ${probeGuide.tool} — selftest probe is broken`); process.exit(1); }
    const tsec = (toolHtml.match(/<section class="prose" id="related-guides">[\s\S]*?<\/section>/) || [])[0];
    if (!tsec) { console.log(`  FAIL tool page ${loc}/${probeGuide.cat}/${probeGuide.tool} has no #related-guides block to sabotage`); process.exit(1); }
    const toolHref = `/${loc}/${probeGuide.cat}/${probeGuide.tool}/`;
    const grout = `/${loc}/guides/${probeGuide.route}/`;
    const bcBlock = (gHtml.match(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g) || []).find(b => b.includes('"BreadcrumbList"'));
    if (!bcBlock) { console.log('  FAIL built guide page carries no BreadcrumbList JSON-LD block'); process.exit(1); }
    const renameLastCrumb = txt => {
      const i = bcBlock.lastIndexOf('"name":"'), j = bcBlock.indexOf('"', i + 8);
      return bcBlock.slice(0, i + 8) + txt + bcBlock.slice(j);
    };
    // scope a mutation to ONE region so a sabotage proves one rule and not an accidental side effect
    const scope = re => fn => h => {
      const m = h.match(re);
      if (!m) throw new Error(`selftest: region ${re} not found in the built guide page`);
      return h.replace(m[0], () => fn(m[0]));
    };
    const inNav = scope(/<nav class="breadcrumb"[\s\S]*?<\/nav>/);
    const inSteps = scope(/<section id="how-to">[\s\S]*?<\/section>/);
    const inArticle = scope(/<article class="prose guide-prose">[\s\S]*?<\/article>/);
    const inCardSec = scope(/<section class="prose" id="related-guides">[\s\S]*?<\/section>/);
    const dropCard = h => {
      const at = tsec.indexOf('<a class="tool-card"', tsec.indexOf('<a class="tool-card"') + 5);
      const end = tsec.indexOf('</a>', at) + 4;
      return h.replace(tsec, () => tsec.slice(0, at) + tsec.slice(end));
    };
    gcases.push(
      ['guide', 'the real guide page passes G1–G5', h => h, r => !r.fails.length && r.cases >= 5],
      ['guide', 'a blanked guide page fails the non-empty guard', () => '', r => r.fails.some(f => /non-empty guard/.test(f))],
      ['guide', 'a renamed article wrapper is caught', h => h.replace('class="prose guide-prose"', 'class="prose"'), r => r.fails.some(f => /template changed/.test(f))],
      ['guide', 'a breadcrumb that points at a /guides/ hub page is caught', inNav(s => s.replace(`href="/${loc}/${probeGuide.cat}/"`, `href="${grout}"`)), r => r.fails.some(f => /G1.*level-2 Category/.test(f))],
      ['guide', 'a linked current-guide crumb is caught', inNav(s => s.replace(/<span aria-current="page">([\s\S]*?)<\/span>/, '<span aria-current="page"><a href="#">$1</a></span>')), r => r.fails.some(f => /G1.*must NOT be a link/.test(f))],
      ['guide', 'a breadcrumb whose last name is empty is caught', inNav(s => s.replace(/<span aria-current="page">[\s\S]*?<\/span>/, '<span aria-current="page"></span>')), r => r.fails.some(f => /G1.*level-3 name is empty/.test(f))],
      ['guide', 'a BreadcrumbList that points its last item at the tool page is caught', h => h.replace(`"item":"${BASE}${grout}"`, `"item":"${BASE}${toolHref}"`), r => r.fails.some(f => /G2.*item 3 item/.test(f))],
      ['guide', 'a BreadcrumbList name that drifted from the visible crumb is caught', h => h.replace(bcBlock, () => renameLastCrumb('Not The Visible Crumb')), r => r.fails.some(f => /G2.*!= nav name/.test(f))],
      ['guide', 'the in-step tool anchor moved to the category page is caught', inSteps(s => s.replace(`href="${toolHref}"`, `href="/${loc}/${probeGuide.cat}/"`)), r => r.fails.some(f => /G3.*inside the steps/.test(f))],
      ['guide', 'a body that lost every tool anchor is caught', inArticle(s => s.split(toolHref).join(`/${loc}/${probeGuide.cat}/`)), r => r.fails.some(f => /G3.*expected >=2/.test(f))],
      ['guide', 'a body link that drops the locale prefix is caught', inArticle(s => s.replace(`href="${toolHref}"`, `href="${toolHref.slice(1)}"`)), r => r.fails.some(f => /G3.*drops the/.test(f))],
      ['guide', 'an empty anchor text is caught', inArticle(s => s.replace(new RegExp(`<a href="${toolHref}">[\\s\\S]*?</a>`), `<a href="${toolHref}"></a>`)), r => r.fails.some(f => /G3.*empty anchor text/.test(f))],
      ['guide', 'a visible step missing from HowTo is caught', inSteps(s => s.replace('<li>', '<li hidden>')), r => r.fails.some(f => /G4.*HowTo has/.test(f))],
      ['guide', 'a FAQ question renamed only in the prose is caught', h => h.replace(/<summary>/, () => '<summary>Renamed in the prose only — '), r => r.fails.some(f => /G4.*FAQ 1 visible question/.test(f))],
      ['guide', 'a bottom with no cross-link cards is caught', h => h.replace(/<section class="prose" id="related-guides">[\s\S]*?<\/section>\s*<section class="prose" id="related-tools">[\s\S]*?<\/section>/, () => ''), r => r.fails.some(f => /G5.*expected >=3/.test(f))],
      ['guide', 'a card for a guide this locale does not ship is caught', inCardSec(s => s.replace(/href="\/[a-z]+\/guides\/[a-z0-9-]+\/"/, `href="/${loc}/guides/heic-to-jpg-online/"`)), r => r.fails.some(f => /G5.*does not ship in/.test(f))],
      ['guide', 'a card for a tool that does not exist is caught', inCardSec(s => s.replace(/href="\/[a-z]+\/guides\/[a-z0-9-]+\/"/, `href="/${loc}/pdf/no-such-tool/"`)), r => r.fails.some(f => /G5.*tools\.json does not have/.test(f))],
      ['guide', 'a card that points back at this guide is caught', inCardSec(s => s.replace(/href="\/[a-z]+\/guides\/[a-z0-9-]+\/"/, `href="${grout}"`)), r => r.fails.some(f => /G5.*links itself/.test(f))],
      ['tool', 'the tool page mounts exactly its indexed guides', h => h, r => !r.fails.length && r.cases >= 1],
      ['tool', 'an unmounted guides block is caught', h => h.replace(tsec, () => ''), r => r.fails.some(f => /G6.*no #related-guides block/.test(f))],
      ['tool', 'a guides block on a tool with no indexed guide is caught', h => h, r => r.fails.some(f => /G6.*mounted but the registry has no/.test(f)), { ...tctx, routes: [] }],
      ['tool', 'a card that is not an indexed guide for this tool is caught', h => h.replace(tsec, () => tsec.replace(/href="\/[a-z]+\/guides\/[a-z0-9-]+\/"/, `href="/${loc}/guides/split-pdf-pages/"`)), r => r.fails.some(f => /G6.*is not an indexed guide/.test(f))],
      ['tool', 'one card short of the index is caught', dropCard, r => r.fails.some(f => /G6.*card\(s\), expected/.test(f))]
    );
    let bad = 0, total = cases.length + gcases.length;
    for (const [name, mutate, ok] of cases) {
      const got = judgeToolPage(mutate(realHtml), ctx);
      const pass = ok(got);
      if (!pass) bad++;
      console.log(`  ${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ` -> ${JSON.stringify((got.fails || []).slice(0, 3))}`}`);
    }
    for (const [which, name, mutate, ok, octx] of gcases) {
      const isTool = which === 'tool';
      const got = isTool ? judgeToolGuides(mutate(toolHtml), octx || tctx) : judgeGuidePage(mutate(gHtml), octx || gctx);
      const pass = ok(got);
      if (!pass) { bad++; console.log(`  FAIL ${name} -> ${JSON.stringify((got.fails || []).slice(0, 3))}`); }
      else console.log(`  ok   ${name}`);
    }
    if (bad) { console.log(`selftest: ${bad} case(s) failed — this internal-links check cannot be trusted`); process.exit(1); }
    console.log(`selftest ok — ${total} cases: tool pages (blank guard, aria-label, linked current level, locale drop, double-prefix item, missing level-3 item, position, self-link, wrong category, missing desc, too few, placement) + guide pages (G1 breadcrumb · G2 BreadcrumbList · G3 tool anchors · G4 HowTo/FAQPage sync · G5 cross-link targets · G6 tool-page mount)`);
    // no exit: --selftest gates the real scan, it is not the deliverable
  } else {
    let bad = 0;
    for (const [name, mutate, ok] of cases) {
      const got = judgeToolPage(mutate(realHtml), ctx);
      const pass = ok(got);
      if (!pass) bad++;
      console.log(`  ${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ` -> ${JSON.stringify((got.fails || []).slice(0, 3))}`}`);
    }
    console.log('  skip guide rules (G1–G6) — src/data/guides.json has no guide for the default locale');
    if (bad) { console.log(`selftest: ${bad} case(s) failed — this internal-links check cannot be trusted`); process.exit(1); }
    console.log(`selftest ok — ${cases.length} cases: blank guard, aria-label, linked current level, locale drop, double-prefix item, missing level-3 item, position, self-link, wrong category, missing desc, too few, placement`);
  }
}

// ---------------------------------------------------------------- real scan
if (!tools.length) { console.log('  FAIL tools.json is empty (non-empty guard)'); process.exit(1); }
let scanned = 0, missing = 0, ruleCases = 0;
const fails = [];
for (const loc of cfg.locales) {
  for (const tool of tools) {
    const html = await readPage(loc, tool);
    if (html == null) { missing++; fails.push(`MISSING dist/${loc}/${tool.cat}/${tool.id}/index.html`); continue; }
    scanned++;
    const r = judgeToolPage(html, ctxFor(loc, tool));
    ruleCases += r.cases;
    for (const f of r.fails) fails.push(f);
    const g = judgeToolGuides(html, { loc, toolId: tool.id, routes: routesByTool[`${loc}|${tool.id}`] || [] });
    ruleCases += g.cases;
    for (const f of g.fails) fails.push(f);
  }
}
if (!scanned) { console.log('  FAIL no tool pages scanned — run `node build.mjs` first'); process.exit(1); }

// every (route × locale) the registry claims must be built and must satisfy G1–G5; every guide folder
// on disk that the registry does not claim is a stale page in the sitemap.
let guidesScanned = 0;
for (const g of guideRegistry) {
  for (const l of g.locales || []) {
    const html = await readGuidePage(l, g.route);
    if (html == null) { missing++; fails.push(`MISSING dist/${l}/guides/${g.route}/index.html (registry claims it)`); continue; }
    guidesScanned++;
    const r = judgeGuidePage(html, guideCtxFor(l, g));
    ruleCases += r.cases;
    for (const f of r.fails) fails.push(f);
  }
}
if (guideRegistry.length && !guidesScanned) { console.log('  FAIL registry lists guides but not one built page was found'); process.exit(1); }
const orphanDirs = [];
for (const loc of cfg.locales) {
  const dir = join(ROOT, 'dist', loc, 'guides');
  if (!existsSync(dir)) continue;
  const claimed = routesIn[loc] || new Set();
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory() && !claimed.has(e.name)) orphanDirs.push(`${loc}/guides/${e.name}`);
  }
}
for (const o of orphanDirs) fails.push(`ORPHAN dist/${o} — built guide folder the registry does not claim for that locale`);

console.log(`internal-links check — ${scanned} tool pages (${tools.length} tools × ${cfg.locales.length} locales) + ${guidesScanned} guide pages (${guideRegistry.length} route(s)), ${ruleCases} rule cases (B1 breadcrumb UI · B2 BreadcrumbList JSON-LD · R1 related matrix · G1–G5 guide contract · G6 tool-page guide mount)`);
for (const f of fails.slice(0, 40)) console.log(`  FAIL ${f}`);
if (fails.length > 40) console.log(`  … ${fails.length - 40} more`);
console.log(fails.length ? `  ${fails.length} internal-link finding(s)${missing ? `, ${missing} missing page(s)` : ''}` : `  every tool page: 3-level breadcrumb (locale-kept links + absolute 3-item JSON-LD), a 4–6 same-category related matrix and a guides block that matches the registry exactly; every guide page: breadcrumb, >=2 tool anchors (one inside the steps), HowTo/FAQPage in sync with the visible content, >=3 valid cross-link cards`);
if (strict && fails.length) process.exit(1);