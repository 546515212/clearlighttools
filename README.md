# ClearLight Tools — an 80-tool browser toolbox in 13 languages

Static site: PDF, image/audio, text/code and calculator tools that all run **in the visitor's
browser**. No uploads, no backend, no user data. Ads (Google AdSense) hold their slots in the
layout; language is picked from the visitor's country and can be overridden by hand.

Built as plain HTML + a Node build script. No framework, no bundler, no runtime dependencies.

```
npm install        # only jsdom, and only for the test harness
npm run dev        # build + serve on http://localhost:5173
```

Then open <http://localhost:5173/en/pdf/compress-pdf/> and try something. `npm test` equivalent is
`npm run check` — build, translation gaps, six static checks (imports, label collisions, fullwidth
punctuation, cross-locale title leaks, widget-label survival, the routing table), byte-checked
fixtures and a headless smoke of all 80 tools. Each check carries a `--selftest` that proves it can
still fail. The real browser sweep that feeds files through each tool is `npm run report`; both are
described in [docs/TESTING.md](docs/TESTING.md).

## What is where

```
config/site.json          brand, locales, country table (consent only), ad slots, consent
src/data/tools.json       the 80 tools: id, category, hot flag, vendor libs needed, keywords
src/data/categories.json  the six categories and their copy
src/scripts/lib.js        shared widget helpers (fields, drop zone, run(), download, loadLib…)
src/scripts/runtime.js    what runs on every page: manual language menu, dictionary, mount the tool
src/scripts/tools/*.js    the tools, one bundle per category (pdf, image, audio, video, text, calc)
src/templates.mjs         home, category, tool, legal and 404 page templates
src/locales/              <lang>.json chrome, <lang>.tools.json tool copy, titles.json headlines
src/styles/site.css       the whole stylesheet
vendor/                   pdf-lib, pdf.js, jszip, qrcode-generator, gifenc, marked
build.mjs                 generator → dist/ (1223 pages: tool, category, legal, guide — plus
                          sitemap.xml + robots + llms.txt; ads.txt only once config/site.json has
                          a real ads.clientId)
dev-server.mjs            local static server + /api/geo stand-in + test-only routes
scripts/                  fixtures, smoke test, translation report, browser sweep, guides pipeline
                          (build-guides / guides-queue / guides-release / check-guides-delivery)
docs/                     DEPLOY.md · TESTING.md
api/geo.js                Vercel function: visitor country from the platform header
functions/api/geo.js      the same contract for Cloudflare Pages
```

A built page lives at `dist/<locale>/<category>/<tool-id>/index.html`, so
`https://<domain>/de/pdf/compress-pdf/` is the German version of that tool. `/` redirects to
`/<locale>/` once the language is known.

## Language routing

Priority, first match wins (implemented in `src/scripts/runtime.js`, table in `config/site.json`):

1. the `th_locale` cookie, set by the language switcher — a human choice always wins;
2. the visitor country from `/api/geo` (`cf-ipcountry` on Cloudflare, `x-vercel-ip-country` on
   Vercel). For multi-language countries the table lists candidates and the browser language picks
   between them (Malaysia → `ms, en, zh`);
3. `navigator.language`, if it matches a supported locale;
4. the browser timezone, through `routing.timezoneToLocale`;
5. `defaultLocale`.

Locales: en (default), zh, es, fr, de, pt, ja, ko, ru, vi, ms, id, hi.

## Tools

| category | count | examples |
|---|---|---|
| PDF | 12 | compress (pdf + word), merge, split, rotate, watermark, pdf→jpg, pdf→text, images→pdf, html→pdf, page numbers, invoice |
| Image | 14 | compress, convert, resize, base64 both ways, QR, favicon, colour picker, gif, contrast, signature, ID photo, mosaic, grid split |
| Audio | 10 | trim, join, convert, volume, reverse, speed, pitch, equalizer, voice recorder, sound level meter |
| Video | 5 | compress, screen recorder, webcam recorder, camera/mic test, teleprompter |
| Text / code | 22 | word count, case, json, csv→json, markdown, hash, uuid, regex, diff, speech, encrypt, css |
| Calculators | 17 | percentage, BMI, age, dates, loan, discount, units, colour, currency, calories, timestamp, shoe size, world clock, pomodoro, random pick |

Every one of them reads files with the local vendor library and hands back a blob. Nothing is
posted anywhere except to `/_sources/` in your own browser.

## Guide pages

Long-form "how to do X with Y" pages that point at a tool. They are the only part of the site that
arrives over time instead of all at once, and the schedule is data, not a cron memory: 13 pages live
across 9 routes × 4 built locales (`en de es fr`), 71 waiting for their slot.

```
src/data/guides/_map.json        audited workbook route -> tool id, status per route (37 routes)
src/data/guides/<locale>.json    the copy: title, intro, steps, faqs, notes (4 locales)
src/data/guides.json             the registry build.mjs turns into pages  ← status "live" rows only
data/guides-manifest.json        the ledger: one <route>|<lang> row, dedup truth + publishedAt/updatedAt
data/publish-queue.json          the schedule and the release log
scripts/build-guides.mjs         claim rows from the keyword pool → ledger + queue + registry
src/guides-nav.mjs               the link plan (pure): who may link what, how many, in what order
scripts/guides-queue.mjs         the schedule table: --retime, --adopt, --cancel/--resume, --touch, --dry-run
scripts/guides-release.mjs       promote ONE due page, build, verify, optionally commit + push
scripts/install-guides-tasks.mjs the Windows side of the cadence: print / probe / install / status / remove
scripts/check-guides-delivery.mjs the gate: dead links, dup title/h1, JSON-LD, sitemap, ledger == registry,
                                 and every guide link on the site (the E1–E6 entry-point rules)
```

### Four ways a crawler reaches a guide

One module answers every "may this page link a guide?" question. `src/guides-nav.mjs` is pure — no fs, no
clock, no config read — and `build.mjs` and `scripts/check-guides-delivery.mjs` both import it, so the gate
asserts the plan the generator followed instead of forming a second opinion. Nothing there invents a URL: a
row is linkable in a locale only when `src/data/guides.json` carries that locale, and the registry holds
`status: "live"` rows only. A queued page therefore has no link, no page and no sitemap entry anywhere.

| entry | where | cap | order |
|---|---|---|---|
| tool page | `Guides for this tool` block (`#related-guides`) under the tool | every live guide of that tool in that locale | the registry's own order |
| category / `all` page | `Latest guides` strip (`#latest-guides`) below the tool grid | `config/site.json → guides.categoryMax` (5) | newest first; no heading at all when the list is empty |
| guide page | `Related guides` at the foot, plus the CTA back to the tool | `guides.relatedMax` (4) | same tool's guides, then the category, then the rest |
| hub | `/<locale>/guides/`, then `/guides/page/2/`… | `guides.hubPageSize` (12) per page | newest first, grouped by category on the page |

The hub is a progressive surface, and today it is deliberately absent: `en` has 9 released guides, under
`guides.hubThreshold` (15), so `/en/guides/` is not built, no footer or home link points at it, and no
locale's guide breadcrumb grows a Guides level — a 9-card index page is the thin page a crawler judges the
whole site by. Cross the threshold in a locale and its hub appears with `CollectionPage` + `BreadcrumbList` +
`ItemList` JSON-LD, `#hub-<cat>` anchors, a `prev`/`next` pager and `hreflang` listing hub locales only. When
the default locale is the one still below the threshold, every hub is withheld, because `x-default` may not
resolve to a 404.

Dates keep the same single-source rule: a hub page's `datePublished` / `dateModified` — the visible `<time>`,
the JSON-LD and the sitemap `<lastmod>`, all one string — are the oldest and newest ledger stamps among the
guides that page lists. Adding entry points therefore cannot invent a date, and tool / category / home URLs
stay dateless in the sitemap.

### Daily cadence

| when | command | what it does |
|---|---|---|
| once a day | `npm run guides:daily-refill` | claims the next 10 Pending keywords (P0 → P1 → P2) and books their slots 20–60 min apart; skips when the queue already holds ≥ 10 waiting pages or when today's batch is claimed |
| every 15–20 min | `npm run guides:release` | releases one page whose `publishAt` has passed; if none is due it prints a line and exits |
| after either | `npm run guides:verify` | rebuilds and runs the delivery gate |
| before a push | `npm run guides:selftest` | the five selftest bundles (9 + 14 + 5 + 20 + 20 + 4 sabotage cases; the delivery gate prints its queue half and its entry-point half separately) |

The refill is a normal scan with two extra rules, so reading it takes one command: `--threshold 10`
is the queue buffer (raise it to keep more pages staged, `--always` ignores it), `--count 10` is the
batch size, `--force-day` re-claims on a day that already has a batch. Only a pass that actually
claimed something consumes the day — fill copy at noon and the next run picks it up.

Two ways to run it. Look at the diff first, then release by hand:

```
npm run guides:daily-refill          # claims, or prints why it skipped + the last review list
node scripts/guides-queue.mjs        # the 排期表: what is queued, when, how far apart
node scripts/build-guides.mjs --refill --always --dry-run   # rebuild the to-do list on demand
```

A full queue is the usual state, and a skipped scan still prints the to-do list from
`data/guides-review.json`, so the daily glance never depends on whether the gate fired.

Or let the OS drive both ends. `guides-release` is idempotent and holds `data/guides-release.lock` while it
promotes, builds and verifies; a claiming refill refuses to write until that lock is gone or past its 15-minute
TTL. So the two schedules cannot overwrite each other's ledger, and a tick that fired while the laptop was
asleep just catches up:

```
# cron / launchd — one release every 20 minutes, one refill a day
*/20 * * * *  cd /path/to/repo && npm run guides:release
15 9 * * *   cd /path/to/repo && npm run guides:daily-refill
```

On Windows the tasks come from `scripts/install-guides-tasks.mjs`, which builds them from its own location —
no repo path and no account name anywhere in the file, so a moved checkout needs no edits:

```
node scripts/install-guides-tasks.mjs              # the plan; changes nothing
node scripts/install-guides-tasks.mjs --probe      # dry-runs both commands through the real wiring, then
                                                   # registers and deletes two throwaway tasks to read the XML
node scripts/install-guides-tasks.mjs --print      # the same definition as pasteable PowerShell
node scripts/install-guides-tasks.mjs --install    # ClearLight Guides Release — one due page every 15 min
                                                   # ClearLight Guides Daily Refill — 09:20 local
node scripts/install-guides-tasks.mjs --status     # state, last result, next run, queue depth
node scripts/install-guides-tasks.mjs --uninstall
```

Four things the installer pins that a hand-written `schtasks /TR "cmd /d <repo> && npm run …"` gets wrong, each
one found by `--probe` failing on a real machine: the action is `powershell.exe` with the whole command as one
`-Argument` string (`-Argument` is a single `[String]` on 5.1, so a comma list fails binding, and cmd mangles a
non-ASCII path plus a pipe); the trigger passes `-RepetitionInterval`/`-RepetitionDuration` as parameters,
because `$tr.Repetition` is null on a fresh trigger and assigning into it throws at registration; and
`-ExecutionTimeLimit` takes a `TimeSpan`, not the `PT1H` the XML shows. Registration runs with `-User` and no
`-Password`, which is what makes the task `InteractiveToken` — the only binding that keeps a credential out of
the plain-text XML under `C:\Windows\System32\Tasks`.

Neither task pushes and neither commits, and neither needs to. A scheduled task can only authenticate from a
credential stored somewhere durable, and this repo's token lives in one inline URL per push; `guides-release`
commits only as part of `--push`. So an unattended tick promotes the page in the ledger, the queue, the registry
and `dist/`, and then waits for a human. Waiting costs no signal — a released page carries its
`publishedAt`/`updatedAt` in its JSON-LD, its visible update line and its sitemap `<lastmod>` from the moment it
was promoted, not from the moment the deploy ran.

`--push` on the release command commits exactly three files — `src/data/guides.json`,
`data/guides-manifest.json`, `data/publish-queue.json` — and pushes `HEAD:main`. Copy files
(`src/data/guides/<locale>.json`) are never swept in, so authored text stays a deliberate commit. The
token comes from `GUIDES_PUSH_TOKEN` for that one invocation, is masked in every line, and is never
written to `.git/config` or committed. The repo has no `origin` by design — pushing is always an
explicit, single-use URL.

### Three guards worth knowing

**A row is claimed per locale, and an untranslated placeholder is refused.** If the French doc is
byte-identical to the English one it is not queued and not labelled "missing": it is reported as an
untranslated placeholder, because publishing English under `hreflang="fr"` and a `/fr/` URL is worse
than not shipping it. A route whose weak locale is `en` cannot ship its translations either — the
default-locale row goes live first, since `x-default` points at `/en/`.

**A translation keeps the English link structure.** `[label](tool)` and `[label](guide:<route>)` are
resolved into locale-prefixed URLs by `src/templates.mjs`, so the set of targets — not the anchor text —
is the site graph. A German doc that drops a cross-link or invents one is refused for that locale while
en/es/fr still ship, and the reason (with both marker sets) lands in the route's `partial` entry.

**Published timestamps are write-once.** `publishedAt` never moves; `updatedAt` moves only where the
copy hash actually changed (`guides-queue --touch`). Rebooking the queue touches waiting slots only —
`retimeChain()` is fed the whole queue and returns the queued rows, so a `--retime` cannot quietly refresh
13 live pages and hand Google a site-wide date bump (a selftest case asserts the live row comes out
byte-identical). Every mutating command also takes `--dry-run`, which prints the plan and the before → after
diff with no write at all. That is how a retime gets judged before it gets run: today the chain holds one
419-minute gap, and its two ends are already in the past, so the overdue pages drain on their own while a
blanket `--retime --dry-run` shows it would move 71 slots and turn 30 releasable pages into 0. Leave it.

### Local files that stay out of git

`data/guides-roadmap*.json`, `data/guides-review.json` and `data/guides-refill.json` are gitignored.
The first is a snapshot of the owner's keyword workbook (`--export-roadmap` writes it once, so the
daily loop still runs while the `.xlsx` is away — every run prints which pool it read and how old the
snapshot is); the second is the authoring to-do list; the third is today's marker. The workbook and
the machine path it sits on have no business in a public repo, so no path to it is ever stored — each
run resolves it from `--xlsx`, `$GUIDES_XLSX`, then the repo and the home-directory candidates.

**`--roadmap <path>` isolates a second pool.** A new keyword sheet is snapshotted beside the one the
queue is draining from, never over it, and a run given `--roadmap` reads that file only — the workbook
in `~/Downloads` is not consulted, so an inventory of the new pool cannot silently report on the old
one (`--xlsx` still wins if you name a workbook explicitly). It is the switch for auditing a batch
before any of it is claimed:

```
node scripts/build-guides.mjs --export-roadmap --xlsx "<downloads>/clearlighttools-seo-keywords-1000.xlsx" \
                               --roadmap data/guides-roadmap-1000.json
node scripts/build-guides.mjs --refill --always --dry-run --roadmap data/guides-roadmap-1000.json
```

The snapshot must resolve inside the repo, because the ignore rule above is what keeps keyword data
out of a public repo; a path outside it stops the run instead of writing where git can see it.

`data/guides-review.json` is the output that matters on any day the refill has nothing to claim —
which is the normal state while the buffer is full or the pool is thin. Right now it says: 12 routes
are mapped in `_map.json` but still need copy written into `src/data/guides/<locale>.json` under
`docs["<slug>"]` (the exact file and key per missing locale), 62 `Tool_Slug` values still need
auditing into `_map.json`, and 4 routes stay off the site (3 with no matching tool, 1 whose browser
behaviour is unverified). Refill prints the same list rather than reporting "0 claimed" and nothing
else.

## Before you go live

`config/site.json` already carries the live brand and domain (`ClearLight Tools`,
`https://clearlighttools.com`). Ads ship **off** behind the `ENABLE_ADS` master switch
(`ads.enabled: false`):

- while the switch is off — or `ads.clientId` / `ads.slotIds` are empty — the native `adSlot()`
  renderer emits no ad DOM at all: no placeholder boxes, no loader, nothing requested from Google.
  This is the clean state for the AdSense review submission and local testing.
- after approval, set `ads.enabled: true` and fill `clientId` (your `ca-pub-…`) plus the per-unit
  `slotIds`. Tool/home/category pages then render at most 2 slots (above the tool + below results),
  legal pages 1; `?noads=1` force-hides them for screenshots. No popups or interstitials.

`baselineUrl` is baked into every canonical, og:url, sitemap and llms.txt.

Then follow [docs/DEPLOY.md](docs/DEPLOY.md) for the platform, the AdSense slot ids and the GDPR
consent requirement. Verify with [docs/TESTING.md](docs/TESTING.md) before publishing.

## Status

Working and tested locally: all 80 tools implemented, 1223 pages building across 13 locales, the
root / fixed to the English home /en/ (manual language switching only — no IP / browser / cookie
guess), ads off by default behind ENABLE_ADS (no placeholder boxes), and all 13 locales fully
translated (chrome, tool copy, widget labels and SEO). The full `npm run check` chain — build,
translation parity, the SEO gates (`check:tkd`, `check:toolseo`, `check:seotags`, `check:serp`),
fixtures, and the headless smoke + per-locale mounts — exits 0.

The guides pipeline is live on the site and drips on its own: 13 pages released, 71 booked, one
claimable batch a day (`npm run guides:daily-refill`) and one release per 20 minutes
(`npm run guides:release`).

Still open, deliberately:

- **AdSense ids** — ads ship off (`ads.enabled: false`, the ENABLE_ADS switch). `ads.clientId` and the
  per-unit `ads.slotIds` stay empty until AdSense approves the site; until then no ad DOM renders at all.
- **No `origin` remote, on purpose** — the tree is committed and published to Cloudflare Pages
  (`https://clearlighttools.com`), but a push is always an explicit one-time
  `https://<token>@github.com/…` URL, so the credential never reaches `.git/config` or a commit.
- **Guides authoring backlog** — the pool only yields what has copy. `data/guides-review.json`
  currently names 12 mapped routes needing locale copy and 62 `Tool_Slug` values to audit into
  `_map.json`; the daily refill runs clean either way and prints that list instead of "0 claimed".
  The 12 are the whole authoring queue, and they are planned as five days of two-to-three routes,
  four locales each (48 documents), grouped so one person reads one part of the site per day:
  **D1** `rotate-pdf-pages`, `watermark-pdf-text` · **D2** `age-calculator`,
  `date-difference-calculator`, `mortgage-calculator` · **D3** `url-encoder-decoder`,
  `regex-tester-js` · **D4** `sha256-generator`, `hex-to-rgb-converter` · **D5**
  `lorem-ipsum-generator`, `markdown-to-html`. Each day is: write `docs["<slug>"]` into
  `src/data/guides/{en,de,es,fr}.json`, flip that route's `_map.json` status to `ready`, run
  `npm run guides:daily-refill` (it books the slots) and `npm run guides:verify`. Nothing is
  auto-filled: a translation that comes out byte-identical to the English is refused as an
  untranslated placeholder rather than queued, so a route ships in four locales or it ships in none.
- **compress-video** is implemented but untested: there is no video fixture.
- **html-to-pdf** works, but its final step is the browser print dialog, which no script can
  press. The automated sweep checks the preview render only.
- **Offline badge is not yet true** — the home page promises "runs offline after first visit", and
  there is no service worker. See the last item of docs/TESTING.md.
