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
- Last 24 hours load first; the 3-day archive loads only when it is needed (3-day view or search)
- Footer with credit, copyright and a removal contact for publishers
- Search engine basics: meta tags, Open Graph, structured data, `robots.txt`, `sitemap.xml` and a web app manifest
- News directory with active, failing and offline publishers, filtered by country
- Automatic updates every 30 minutes (Cloudflare Worker starts the GitHub Actions workflow)

## Photos

`"images": "feed"` in `feeds.json` shows the photo each publisher puts in its own feed (`media:content`, `media:thumbnail`, image `enclosure`, `<image>` or the first picture in the story text), credited underneath. To remove one publisher's photos, add `"img": false` to it. If the feed has no picture, the article page on the publisher's own site is read once for its `og:image` (robots.txt respected, at most 1500 pages per run). Google News items have no photo. A feed carrying a photo is not a licence to reuse it, so act on removal requests.

## Weather widget

Current weather and a 3-day forecast from [Open-Meteo](https://open-meteo.com/) (no key; the free tier is for non-commercial use, data is CC BY 4.0). Dhaka is the default. With location permission the position is rounded to about 1 km, sent to Open-Meteo and to BigDataCloud (for the place name), and cached in the visitor's browser.

## Structure

```text
.github/workflows/update-news.yml   schedule, push and manual trigger
docs/index.html                     the website (GitHub Pages)
docs/data/news.json                 last 24 hours + sources (generated)
docs/data/news-3d.json              older stories, loaded on demand (generated)
docs/logo-light.png, logo-dark.png, favicon.png, apple-touch-icon.png, og-image.png
docs/robots.txt, sitemap.xml, manifest.webmanifest   search engine and install files
scripts/fetch.mjs                   news fetcher
scripts/validate-feeds.mjs          feed list and live feed validator
scripts/validate-data.mjs           checks the generated data
feeds.json                          publishers and weather topics
```

## Hosting

The site is served from the `docs` folder (GitHub Pages: branch `main`, folder `/docs`; public address https://allin1news.pages.dev/). If it is also connected to Cloudflare Pages through Git, leave the build command empty and set the output directory to `docs`. Note that Cloudflare's free plan allows 500 builds a month, so do not auto-build on every data commit.

## GitHub Pages

Settings, Pages, Deploy from a branch, branch `main`, folder `/docs`.

## How updates work

The 30 minute timer is a Cloudflare Worker (cron `*/30 * * * *`) that starts the workflow with `workflow_dispatch`; GitHub's own `schedule` is not used. The workflow also runs on every push to `main` (except pushes that only change `docs/data/news.json`), and manually from Actions, Update AllIn1News, Run workflow. Only one run happens at a time.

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
