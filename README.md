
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

GitHub Actions runs the RSS fetcher every 30 minutes.

You can also run it manually:

Actions → Update AllIn1News → Run workflow.

## Adding a Newspaper

Edit `feeds.json` and add a newspaper entry using the existing format.

A newspaper must have a valid RSS feed URL (`f`) to be included in automatic news fetching.

## Important

The interface supports Bengali and English. Original news headlines remain in the language supplied by their publishers.
