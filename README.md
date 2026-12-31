# AllIn1News

A bilingual (Bengali and English) news aggregator with nearly 500 publishers from Bangladesh, India, Pakistan and the rest of the world. It shows headlines, the publisher name and logo, the publication time and a link to the original story. It never copies full articles; photos come only from publishers' own feeds.

Live site: https://allin1news.pages.dev/

## Features

- Default feed: Bangladesh. Menu: Bangladesh, India, Pakistan, International, Regional (South Asia, Asia-Pacific, Middle East, Europe, Africa, Americas)
- The chosen country or region is remembered after a reload and is not changed by the language switch
- Categories: National, Politics, Business, Jobs, Education, Health, Law & Crime, World, Expatriates, Sports, Entertainment, Technology, Religion, Lifestyle, Opinion and Weather (weather is news only, not a live forecast)
- Search, Saved stories (kept even after a story leaves the 3-day feed), sorting and compact view
- Light and dark themes, Bengali and English interface
- Publisher logos next to every story, and the duplicated publisher name is removed from headlines
- Stories load a page at a time from the API; searching and filtering run on the server
- Footer with credit, copyright and a removal contact for publishers
- Search engine basics: meta tags, Open Graph, structured data, `robots.txt`, `sitemap.xml` and a web app manifest
- News directory with active, failing and offline publishers, filtered by country
- Automatic updates every 30 minutes, without redeploying the website

## Photos

`"images": "feed"` in `feeds.json` shows the photo each publisher puts in its own feed (`media:content`, `media:thumbnail`, image `enclosure`, `<image>` or the first picture in the story text), credited underneath. To remove one publisher's photos, add `"img": false` to it. If the feed has no picture, the article page on the publisher's own site is read once for its `og:image` (robots.txt respected, at most 1500 pages per run). Google News items have no photo. A feed carrying a photo is not a licence to reuse it, so act on removal requests.

## Weather widget

Current weather and a 3-day forecast from [Open-Meteo](https://open-meteo.com/) (no key; the free tier is for non-commercial use, data is CC BY 4.0). Dhaka is the default. With location permission the position is rounded to about 1 km, sent to Open-Meteo and to BigDataCloud (for the place name), and cached in the visitor's browser.

## Architecture

```text
Cloudflare Pages (static docs/)  ->  Worker allin1news-api  ->  D1 allin1news-db
                                          ^            ^
      GitHub Actions: update-news.yml ----+            +---- images.yml
      (collect every 30 minutes)                             (photo queue)
```

News and photo updates are written to D1 only, so they never commit to this
repository or redeploy the website.

## Structure

```text
.github/workflows/update-news.yml   collector: D1 -> fetch -> D1
.github/workflows/images.yml        photo finder and health check
.github/workflows/d1-migrate.yml    import of docs/data/*.json and live API checks
worker/index.js                     API Worker (schema.sql, wrangler.jsonc)
docs/index.html                     the website
docs/data/*.json                    last JSON export, no longer updated (kept for rollback)
scripts/fetch.mjs                   news fetcher
scripts/sync.mjs                    D1 pull, push and migration
scripts/images.mjs                  photo queue processor
scripts/lib/                        shared helpers
scripts/verify-api.mjs, verify-site.mjs, health.mjs  checks
scripts/validate-feeds.mjs, validate-data.mjs
feeds.json                          publishers and weather topics
```

## API

Base: `https://allin1news-api.sarkersayed-official.workers.dev`

Public, read-only: `/api/health`, `/api/publishers`, `/api/news/home?scope=bd`,
`/api/news`, `/api/news/latest`, `/api/news/category/:category`,
`/api/news/publisher/:publisher`, `/api/news/search?q=`, `/api/news/:id`.
Parameters: `scope`, `category`, `period=day|days3`, `sort=newest|oldest|source`,
`cursor`, `limit` (up to 200).

`/api/internal/*` accepts only this repository's GitHub Actions runs on `main`
(GitHub OIDC token, audience `allin1news-api`); there is no password to leak.

## D1 Free limits

100,000 rows can be written a day. A new story costs four, so each collection
adds at most 2,000 new stories (`NEW_PER_RUN`, shared fairly between
publishers) and the Worker stops inserting at `WRITE_BUDGET`.

## Rollback

1. Bring back the old page and the JSON collector, then push:
   `git checkout 9bae639 -- docs/index.html .github/workflows/update-news.yml`
2. Run "Update AllIn1News" once from the Actions tab to refresh the JSON files.

The Worker and database can stay; nothing else depends on them.

## Hosting

Cloudflare Pages serves the `docs` folder of branch `main`
(https://allin1news.pages.dev/).

## How updates work

The Cloudflare Worker `allin1news-corn` (cron `0 */5 * * *`) starts the
collector with `workflow_dispatch`. It reads the stories already in D1, fetches
the feeds, merges them and writes back only what changed; stories older than 3
days are deleted. After each collection (and every 3 hours) the photo workflow
takes waiting stories from the queue, first visible cards first, and saves the
picture address the publisher declares.

For each publisher the fetcher tries, in order:

1. The publisher's own RSS, Atom or RDF feed (`fs` in `feeds.json`). The last working feed is tried first.
2. RSS autodiscovery from the publisher homepage.
3. The publisher's Google News sitemap (from `robots.txt` or common paths).
4. Google News RSS (`site:` search) as the fallback.

Every response must really be an RSS, Atom or RDF document with items, otherwise it counts as a failure. Requests use a timeout, one retry for temporary errors (timeouts, 429, 5xx), at most 12 requests in parallel, a time budget per publisher and a gentle rate for Google News. A slow or broken source cannot block the run.

Weather news comes from `topics` in `feeds.json` (Google News RSS searches per country and region) and from weather keywords in normal feeds.

The same story from the same publisher is stored once (links are compared without tracking parameters, and titles are compared too). Stories are kept for 3 days (the site shows 24 hours or 3 days, at most 30000 stories). If too few publishers answer, the previous `news.json` is kept and the run only shows a warning.

Each run writes a summary (active, failed, offline publishers, failing publisher list) to the Actions run page.

## Feed validation

`node scripts/validate-feeds.mjs` checks `feeds.json` (duplicates, URLs, country and region values). It also runs in the workflow.

`node scripts/validate-feeds.mjs --live` downloads every explicit feed URL and checks that it is real RSS/Atom/RDF with items. Add `--prune` to remove URLs that fail. In GitHub you can run it from Actions with the option "Also download every configured feed", and the report is attached to the run.

## Adding a publisher

Add an entry to `papers` in `feeds.json`:

```json
{ "n": "Name", "h": "https://example.com", "o": "bd", "g": "en", "r": "south-asia", "fs": ["https://example.com/feed"] }
```

- `o` country: `bd`, `in`, `pk` or `intl`
- `g` language code, `r` region: `south-asia`, `asia-pacific`, `middle-east`, `europe`, `africa`, `americas` or `global`
- `fs` is optional. A list of strings means alternatives (the first working one is used). A list of `{ "u": "...", "r": "europe" }` objects means region-specific feeds that are all collected.
- Without `fs` the fetcher uses autodiscovery and then Google News.

Only add publishers that really exist, and respect their terms of use.
