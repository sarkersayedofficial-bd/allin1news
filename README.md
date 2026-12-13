
# AllIn1News

A bilingual Bengali and English news aggregator.

## Features

- Bengali and English interface
- Light and dark themes
- Search news by headline
- Category filtering
- Latest and trending news
- 24-hour and 7-day filters
- Newspaper directory
- Automatic RSS news updates
- Responsive mobile-friendly design

## Project Structure

```text
allin1news/
├── .github/
│   └── workflows/
│       └── update-news.yml
├── docs/
│   ├── index.html
│   └── data/
│       └── news.json
├── scripts/
│   └── fetch.mjs
└── feeds.json
```

## GitHub Pages Setup

1. Open Settings → Pages.
2. Select Deploy from a branch.
3. Select branch `main`.
4. Select folder `/docs`.
5. Save.

## Automatic News Updates

GitHub Actions runs the news fetcher every 30 minutes.

The system attempts to collect news using:

1. Publisher-provided RSS or Atom feeds.
2. RSS/Atom autodiscovery from publisher websites.
3. Google News RSS fallback when native feeds are unavailable.

News is filtered by publication date and duplicate article URLs.

The workflow validates the generated news database before committing it.

You can also run it manually:

Actions → Update AllIn1News → Run workflow.

## Adding a Newspaper

Edit `feeds.json` and add a newspaper entry using the existing format.

Use `fs` for multiple RSS feed URLs:

- `n`: Newspaper name.
- `h`: Newspaper homepage.
- `fs`: Array of RSS or Atom feed URLs.

The Source Directory displays the configured feed count and whether the newspaper is using Native RSS, Google News fallback, or is offline.
## Important

The interface supports Bengali and English. Original news headlines remain in the language supplied by their publishers.
