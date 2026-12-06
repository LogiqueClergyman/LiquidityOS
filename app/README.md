# LiquidityOS web app

Static, no-build web app for judges and the owner: a landing page, replays, model comparison, live testnet evidence
and the owner config. Plain HTML + CSS + ES modules; charts by [uPlot](https://github.com/leeoniya/uPlot) (MIT,
vendored in `vendor/uplot/`). Every URL is relative, so it works offline and under a sub-path (GitHub Pages). No
external fonts or CDNs: the system font stack (SF Pro on Apple devices).

## Run locally

```sh
npx --yes http-server app -p 8090      # or
python3 -m http.server -d app 8090
```

Open <http://localhost:8090/>. It must be served over HTTP (`file://` cannot `fetch`).

## Data

The app renders everything from JSON at view time (contract: `src/export/contract.ts`, `SITE_DATA_VERSION` 1):

| File | Content |
|---|---|
| `data/index.json` | `SiteIndex`: windows, models, every run's summary, live testnet evidence |
| `data/runs/<runId>.json` | `RunDetail`: hourly series, baselines, daily cumulative, sessions, rule fires, switches, pool share |

- `data/` is written by `scripts/export-data.ts`. If `data/index.json` is missing, the app falls back to the sample
  fixtures in `fixtures/` and shows a **sample data** badge. `?data=fixtures` forces the fixtures, `?data=data` forbids
  the fallback.
- Run files load lazily from `summary.file`, relative to the chosen data root.
- An unknown major `version` shows a warning banner.
- Regenerate the fixtures: `node app/fixtures/make-fixtures.mjs` (synthetic paths around the reported totals).

All numbers are labelled **REPLAY** (simulated on historical mainnet data, no lookahead) or **TESTNET**; none is profit.

## Views (hash routes)

| Route | What |
|---|---|
| `#/` or `#/overview` | Landing page: hero, key numbers, the idea, how it works, one real live decision, 13 held-out weeks, the bad week, verify, every model side by side |
| `#/runs/<runId>[/<session>]` | Run explorer: excess over time vs engine / farmer / unmanaged, session timeline (click a marker), risk, attribution, NAV, process stats |
| `#/compare[/<window>]` | Per window: grouped bars per model, worst week vs budget, cost per week, decisions, consistency across passes; sortable table |
| `#/live` | The running agent's API (polled every 30 s); without an API, the exported testnet evidence |
| `#/config` | Owner config (needs the live API and the owner token) |

## Live mode

API base: `?api=<url>` (saved in `localStorage`; `?api=off` forgets it), else the same origin when `GET api/health`
returns `{ ok: true }` (skipped on `*.github.io`). Example with the API running (`npm run api`, port 8787):

```
http://localhost:8090/?api=http://localhost:8787#/live
```

Reads `/api/health`, `/api/state?run=live`, `/api/sessions`, `/api/decisions`, `/api/marks`, `/api/receipts`,
`/api/actions`. The config page also uses `GET|PUT /api/agent-config` and `POST /api/control/pause|resume` with
`Authorization: Bearer <token>`; the token is kept in `sessionStorage` only. A 404 on `/api/agent-config` shows “not
available on this server”.

Cross-origin writes need CORS on the server for `PUT` / `POST` and the `Authorization` header (the current server
allows only `GET`, `HEAD`, `OPTIONS` on `/api/*`), or serve the app from the API's origin.

## Deploy to GitHub Pages

Publish a copy of `app/` **including `data/`** (e.g. to a `gh-pages` branch, or upload it as the Pages artifact in a
workflow): the site is then `https://<user>.github.io/LiquidityOS/`. No build step; `fixtures/` can stay as the
fallback. Judges see replays and the exported testnet evidence; the Live tab connects only when given `?api=`.

## Layout

```
index.html             shell (global nav, banners, footer)
css/tokens.css         design tokens (colour, type, radii), reset, base typography
css/base.css           buttons, tags, segmented controls, page header, cards, stat rows, tables, forms
css/nav.css            global navigation (translucent, mobile menu) + footer
css/charts.css         uPlot overrides, tooltip, legends, gauges, bars, waterfall
css/landing.css        landing page (Midnight bloom hero + CTA, sections, scroll reveal)
css/app-pages.css      run explorer, compare, live, config
js/main.js             hash router + chrome (nav, mobile menu, footer)
js/theme.js            the one palette for every chart, legend and marker
js/ui.js               page header, segmented control, stat, line icons
js/data.js             data/ → fixtures/ loader, version check, run cache
js/api.js              live API discovery, GET / authenticated writes, token (sessionStorage)
js/charts.js           uPlot wrapper (end-of-line labels, tooltip), bars, gauge, waterfall, stack bar, session shapes
js/model.js            derived values (session kinds, strategy roles, vs engine / farmer, stats)
js/fmt.js              number / time formatting (UTC)
js/views/landing*.js   landing page (facts from data, sections, the live decision story, results)
js/views/run*.js       run explorer (+ timeline and session sheet)
js/views/*.js          compare, live, config (+ shared)
fixtures/              sample data + make-fixtures.mjs
vendor/uplot/          uPlot 1.6.31 (MIT, LICENSE included)
```

Design: Apple-inspired. A near-black neutral canvas, typography for hierarchy, cards without borders, segmented
controls, hairline tables. The Midnight bloom gradient (#12142E → #4C3894 → #B387E8 → #F6C6E2) is reserved for the
landing hero and the closing call-to-action. Series colours (`js/theme.js`): engine teal, Nemotron green, Gemini
purple, Claude Sonnet orange, Claude Opus coral, naive farmer yellow (dashed), passive pool gray. Motion is subtle and
off under `prefers-reduced-motion`; scroll reveals only hide content after IntersectionObserver has run.
