// ---------------------------------------------------------------------------
// Guide navigation planning — the single source of truth for every guide LINK
// ---------------------------------------------------------------------------
// Four places on the site can point at a guide: the tool page (already, via the registry index), the
// category page ("latest guides" strip), a guide page's own related block, and the /<locale>/guides/ hub.
// Each of them has to answer the same three questions — is this row live IN THIS LOCALE, how many may I
// show, and in what order — and if each template answers them independently then the build ships one
// answer and scripts/check-guides-delivery.mjs asserts another. So the answers live here, as pure
// functions over the registry: no fs, no clock, no config reading. build.mjs imports this to decide what
// to write; the delivery gate imports the same module to prove dist/ matches the plan.
//
// The registry (src/data/guides.json) only ever contains rows whose ledger status is "live" —
// scripts/build-guides.mjs and scripts/guides-release.mjs maintain that, and the gate re-checks it in both
// directions. "live in this locale" is therefore `g.locales.includes(locale)`, never a status lookup here:
// a queued row is not in the registry at all, and a row that is live for en but still queued for de is not
// live for de. Nothing in this file may invent a URL, which is what keeps the crawler entry points honest.
export const NAV_DEFAULTS = {
  categoryMax: 5,    // guide cards under the tool grid on a category page
  relatedMax: 4,     // sibling guide cards at the foot of a guide page
  hubThreshold: 15,  // live guides a locale needs before /<locale>/guides/ is worth building at all
  hubPageSize: 12    // guides per hub page once it exists
};
// /<locale>/guides/ is page 1; /<locale>/guides/page/2/ onwards are the rest. `guides` is not a category
// and not a tool id, and a guide route is never a single path segment, so these cannot shadow anything.
export const HUB_DIR = 'guides';
export const HUB_PAGE_DIR = 'page';
export const hubPathOf = (page = 1) => (page <= 1 ? `${HUB_DIR}/` : `${HUB_DIR}/${HUB_PAGE_DIR}/${page}/`);

export function navConfig(cfg = {}) {
  const src = cfg.guides || {};
  const out = {};
  for (const [key, dflt] of Object.entries(NAV_DEFAULTS)) {
    const v = src[key] === undefined ? dflt : src[key];
    // A non-integer or a zero would silently disable a whole entry point (slice(0, 0) renders nothing), so
    // it stops the build instead of shipping a strip that quietly shows zero cards forever.
    if (!Number.isInteger(v) || v < 1) throw new Error(`config/site.json guides.${key} must be a positive integer, got ${JSON.stringify(v)}`);
    out[key] = v;
  }
  if (out.hubPageSize > out.hubThreshold) {
    throw new Error(`config/site.json guides.hubPageSize (${out.hubPageSize}) exceeds hubThreshold (${out.hubThreshold}): the hub would ship as one page and the cap would never be reached`);
  }
  return out;
}

// The rows one locale may link to. `.published[locale]` is the sort key the site already publishes, so the
// "newest first" a crawler sees matches the <time> on the page — no third date is introduced here.
export function liveGuides(registry, locale) {
  const rows = registry && Array.isArray(registry.guides) ? registry.guides : [];
  return rows
    .filter(g => Array.isArray(g.locales) && g.locales.includes(locale))
    .map(g => ({ route: g.route, path: g.path, tool: g.tool, cat: g.cat, locale, published: g.published[locale], updated: g.updated[locale] }));
}
const byNewest = (a, b) => Date.parse(b.published) - Date.parse(a.published) || a.route.localeCompare(b.route);
const stamp = iso => String(iso || '');
// Both ends come from rows this page lists, and they must be different values on a page that lists
// several guides; min/max of the same stamp would be a date no ledger row ever claimed.
const minStamp = items => items.map(i => stamp(i.published)).filter(Boolean).sort()[0] || null;
const maxStamp = items => items.map(i => stamp(i.updated)).filter(Boolean).sort().slice(-1)[0] || null;

// Category page: this category's live guides, newest first, capped. `cat` null means the /all/ listing,
// which takes the newest guides from any category. An empty list means no strip at all — a heading over
// zero cards is the empty shell the owner asked not to ship.
export function categoryGuides({ registry, locale, cat, max }) {
  const rows = liveGuides(registry, locale);
  return (cat ? rows.filter(g => g.cat === cat) : rows).sort(byNewest).slice(0, max);
}

// Guide page: 3-4 siblings, this tool's own guides first, then the rest of the category, then anything
// else — a reader who finished "split pdf by page" is most likely to want the other split pages, then any
// other pdf walkthrough. Ordering is deterministic (published desc, route asc) so two builds of the same
// registry emit byte-identical HTML.
export function relatedGuides({ registry, locale, route, cat, tool, max }) {
  const rank = g => (g.tool === tool ? 0 : g.cat === cat ? 1 : 2);
  return liveGuides(registry, locale)
    .filter(g => g.route !== route)
    .sort((a, b) => rank(a) - rank(b) || byNewest(a, b))
    .slice(0, max);
}

// How a hub page LAYS OUT its slice: category groups, in the order the categories first appear in the
// newest-first list, newest-first inside each group. Pagination and the ItemList positions both follow this
// order, so the visible list, the JSON-LD list and the #hub-<cat> anchors are three views of one sequence —
// which is why the grouping lives here instead of inside the template.
function groupByCat(rows) {
  const groups = [];
  for (const it of rows) {
    let g = groups.find(x => x.cat === it.cat);
    if (!g) { g = { cat: it.cat, rows: [] }; groups.push(g); }
    g.rows.push(it);
  }
  return groups;
}

// The hub. Below the threshold a locale gets NO hub: an index page holding 4 cards adds nothing for the
// crawler and gives the site a thin page to judge itself by, which is exactly what the owner's rule about
// empty shells is about. Once built, every live guide for that locale must appear on exactly one page, so
// pagination is a partition of the same list, not a "top N".
export function hubPlan({ registry, locale, threshold, pageSize }) {
  const items = liveGuides(registry, locale).sort(byNewest);
  const built = items.length >= threshold;
  if (!built) return { built: false, locale, total: items.length, needed: threshold - items.length, pages: [], cats: [] };
  const pages = [];
  for (let i = 0; i < items.length; i += pageSize) {
    const slice = items.slice(i, i + pageSize);
    const groups = groupByCat(slice);
    pages.push({
      n: pages.length + 1, path: hubPathOf(pages.length + 1), items: slice, groups,
      render: groups.flatMap(g => g.rows), published: minStamp(slice), updated: maxStamp(slice)
    });
  }
  const cats = [];
  for (const it of items) {
    const row = cats.find(c => c.cat === it.cat) || (cats.push({ cat: it.cat, count: 0, routes: [] }) && cats[cats.length - 1]);
    row.count++; row.routes.push(it.route);
  }
  return { built: true, locale, total: items.length, needed: 0, pages, cats, published: minStamp(items), updated: maxStamp(items) };
}

// Which locales have a hub. A guide's breadcrumb may only gain a Guides level when the URL behind it
// really exists, and hreflang may only list locales in this set.
export function hubLocales({ registry, locales, threshold, pageSize }) {
  const out = {};
  for (const l of locales) {
    const plan = hubPlan({ registry, locale: l, threshold, pageSize });
    if (plan.built) out[l] = plan;
  }
  return out;
}

// A guide route named exactly "page" would sit on top of the pagination directory (/guides/page/ is page 1
// of the hub's pagination AND that guide's own URL). Return the offenders so the build can refuse.
export function hubCollisions(registry) {
  const rows = registry && Array.isArray(registry.guides) ? registry.guides : [];
  return rows.filter(g => g.route === HUB_PAGE_DIR || g.route === HUB_DIR).map(g => g.route);
}
