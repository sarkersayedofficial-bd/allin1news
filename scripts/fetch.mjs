
import fs from "node:fs";

const OUT = "docs/data/news.json";
const WEEK = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE = 60 * 60 * 1000;
const UA = "Mozilla/5.0 (compatible; AllIn1NewsBot/2.0; +https://github.com/sarkersayedofficial-bd/allin1news)";
const cfg = JSON.parse(fs.readFileSync("feeds.json", "utf8"));
const now = Date.now();

if (!Array.isArray(cfg.papers) || !cfg.papers.length) {
  throw new Error("feeds.json must contain a non-empty papers array.");
}

function decodeEntities(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([\da-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function cleanText(value = "") {
  return decodeEntities(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/<[^>]*$/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getTag(block, name) {
  const safe = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = block.match(
    new RegExp(
      `<(?:(?:[\\w.-]+):)?${safe}\\b[^>]*>([\\s\\S]*?)<\\/(?:(?:[\\w.-]+):)?${safe}\\s*>`,
      "i"
    )
  );

  return match ? cleanText(match[1]) : "";
}

function getLink(block, base) {
  const atomLinks = [...block.matchAll(/<link\b([^>]*)\/?\s*>/gi)];

  for (const match of atomLinks) {
    const attrs = match[1];
    const href = attrs.match(/\bhref=["']([^"']+)["']/i)?.[1];
    const rel = attrs.match(/\brel=["']([^"']+)["']/i)?.[1] || "alternate";

    if (href && (rel === "alternate" || rel === "")) {
      try {
        return new URL(decodeEntities(href), base).href;
      } catch {}
    }
  }

  const raw = getTag(block, "link") || getTag(block, "guid");

  try {
    return raw ? new URL(raw, base).href : "";
  } catch {
    return "";
  }
}

function parseDate(block) {
  const raw = ["pubDate", "published", "updated", "date"]
    .map(name => getTag(block, name))
    .find(Boolean);

  if (!raw) return null;

  const value = Date.parse(raw);
  return Number.isFinite(value) ? value : null;
}

const RULES = [
  ["entertainment", /entertain|showbiz|cinema|movie|celebrit|dhallywood|বিনোদন/i],
  ["sports", /sport|cricket|football|খেলা/i],
  ["politics", /politic|রাজনীতি/i],
  ["business", /business|econom|market|অর্থনীতি|বাণিজ্য/i],
  ["world", /international|world|আন্তর্জাতিক|বিশ্ব/i],
  ["tech", /tech|science|প্রযুক্তি|বিজ্ঞান/i]
];

function categoryOf(url, fallback) {
  let path = url;

  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {}

  return RULES.find(([, pattern]) => pattern.test(path))?.[0]
    || fallback
    || "national";
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: {
      "user-agent": UA,
      accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.8"
    },
    signal: AbortSignal.timeout(15000),
    redirect: "follow"
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return {
    text: await response.text(),
    url: response.url || url
  };
}

function discoverFeedUrl(html, homepage) {
  const links = [...html.matchAll(/<link\b[^>]*>/gi)]
    .map(match => match[0]);

  for (const tag of links) {
    const rel = tag.match(/\brel=["']([^"']+)["']/i)?.[1] || "";
    const type = tag.match(/\btype=["']([^"']+)["']/i)?.[1] || "";
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1];

    if (
      href &&
      /alternate/i.test(rel) &&
      /(rss|atom|xml)/i.test(type)
    ) {
      try {
        return new URL(decodeEntities(href), homepage).href;
      } catch {}
    }
  }

  return null;
}

function parseFeed(xml, paper, feedUrl) {
  const blocks = xml.match(
    /<(item|entry)\b[\s\S]*?<\/\1\s*>/gi
  ) || [];

  if (!blocks.length) {
    throw new Error("Feed returned no RSS item/Atom entry blocks.");
  }

  const items = blocks.slice(0, 80).map(block => {
  const title = getTag(block, "title");
  const link = getLink(block, feedUrl);
  const published = parseDate(block);

  if (!title || !link || !published) return null;

  try {
    if (!/^https?:$/i.test(new URL(link).protocol)) {
      return null;
    }
  } catch {
    return null;
  }

  if (
    published < now - WEEK ||
    published > now + MAX_FUTURE
  ) {
    return null;
  }

  return {
    t: title,
    l: link,
    s: paper.n,
    c: categoryOf(link, paper.c),
    d: published
  };
}).filter(Boolean);

if (!items.length) {
  throw new Error(
    "Feed has no valid recent news items."
  );
}

return items;
}

async function grab(paper) {
  const candidates = Array.isArray(paper.fs)
  ? [...paper.fs]
  : paper.f
    ? [paper.f]
    : [];
  let lastError = "No feed URL available.";

  async function tryCandidates() {
    for (const feedUrl of [...new Set(candidates)]) {
      try {
        const result = await fetchText(feedUrl);

        const items = parseFeed(
          result.text,
          paper,
          result.url || feedUrl
        );

        return {
          paper,
          ok: true,
          feed: result.url || feedUrl,
          items,
          error: ""
        };
      } catch (error) {
        lastError =
          `${feedUrl}: ${String(error.message || error)}`;
      }
    }

    return null;
  }

  const firstAttempt = await tryCandidates();

  if (firstAttempt) return firstAttempt;

  // Try the publisher's own RSS/Atom autodiscovery.
  try {
    const home = await fetchText(paper.h);

    const discovered = discoverFeedUrl(
      home.text,
      home.url || paper.h
    );

    if (discovered && !candidates.includes(discovered)) {
      candidates.push(discovered);
    }
  } catch (error) {
    lastError +=
      `; homepage discovery failed: ${String(error.message || error)}`;
  }

  const fallbackAttempt = await tryCandidates();

  if (fallbackAttempt) return fallbackAttempt;

  // Google News RSS fallback for publishers
  // whose native RSS feeds are blocked or unavailable.
  try {
    const domain = new URL(paper.h).hostname.replace(/^www\./, "");

    const googleFeed = new URL(
      "https://news.google.com/rss/search"
    );

    googleFeed.searchParams.set(
      "q",
      `site:${domain} when:7d`
    );

    googleFeed.searchParams.set("hl", "bn");
    googleFeed.searchParams.set("gl", "BD");
    googleFeed.searchParams.set("ceid", "BD:bn");

    const result = await fetchText(googleFeed.href);

    const items = parseFeed(
      result.text,
      paper,
      result.url || googleFeed.href
    );

    if (items.length) {
      return {
        paper,
        ok: true,
        feed: result.url || googleFeed.href,
        items,
        error: ""
      };
    }
  } catch (error) {
    lastError +=
      `; Google News fallback failed: ${String(error.message || error)}`;
  }


  return {
    paper,
    ok: false,
    feed: candidates[0] || "",
    items: [],
    error: lastError
  };
}

let previous = [];

if (fs.existsSync(OUT)) {
  try {
    const oldData = JSON.parse(fs.readFileSync(OUT, "utf8"));

    previous = Array.isArray(oldData.items)
      ? oldData.items
      : [];
  } catch (error) {
    console.warn(
      "Previous news JSON could not be parsed:",
      error.message
    );
  }
}

const results = await Promise.all(cfg.papers.map(grab));

const successfulResults = results.filter(
  result => result.ok && result.items.length > 0
);

const successfulPublishers = new Set(
  successfulResults.map(result => result.paper.n)
);

const freshItems = successfulResults.flatMap(
  result => result.items
);

for (const result of results) {
  if (result.ok) {
    console.log(
      "OK  ",
      result.paper.n,
      result.items.length,
      result.feed
    );
  } else {
    console.log(
      "FAIL",
      result.paper.n,
      result.error
    );
  }
}

// Never replace the previous database with an incomplete result.
const uniqueFreshCount = new Set(
  freshItems.map(item => item.l)
).size;

if (
  successfulPublishers.size < 15 ||
  uniqueFreshCount < 50
) {
  throw new Error(
    `Minimum coverage not met: ${
      successfulPublishers.size
    } publishers and ${
      uniqueFreshCount
    } unique fresh stories. Need at least 15 publishers and 50 stories. Previous database was preserved.`
  );
}

const byLink = new Map();

for (const item of previous) {
  const timestamp = Number(item.d);

  if (
    item.l &&
    Number.isFinite(timestamp) &&
    timestamp >= now - WEEK &&
    timestamp <= now + MAX_FUTURE
  ) {
    byLink.set(item.l, {
      ...item,
      d: timestamp
    });
  }
}

for (const item of freshItems) {
  byLink.set(item.l, item);
}

const items = [...byLink.values()]
  .filter(item =>
    Number.isFinite(Number(item.d)) &&
    Number(item.d) >= now - WEEK &&
    Number(item.d) <= now + MAX_FUTURE
  )
  .sort((a, b) => Number(b.d) - Number(a.d));

// Prepare status for every newspaper.
const grouped = new Map();

for (const paper of cfg.papers) {
  if (!grouped.has(paper.n)) {
    grouped.set(paper.n, {
      n: paper.n,
      h: paper.h,
      feedCount: 0,
      successCount: 0,
      ok: false,
      active: false,
      itemCount: 0
    });
  }

  grouped.get(paper.n).feedCount++;
}

for (const result of results) {
  const source = grouped.get(result.paper.n);

  if (result.ok) {
    source.successCount++;
    source.ok = true;
    source.active = true;
  }
}

for (const item of items) {
  const source = grouped.get(item.s);

  if (source) {
    source.itemCount++;
  }
}

const sources = [...grouped.values()];

// Group similar headlines across newspapers.
const tokens = title => new Set(
  title.toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(word => word.length > 2)
);

const representatives = [];

for (const item of items) {
  const words = tokens(item.t);
  let bestIndex = -1;
  let bestScore = 0;

  representatives.forEach((representative, index) => {
    let intersection = 0;

    words.forEach(word => {
      if (representative.has(word)) intersection++;
    });

    const score =
      intersection /
      (words.size + representative.size - intersection || 1);

    if (intersection >= 3 && score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  });

  if (bestScore >= 0.34) {
    item.k = bestIndex;
  } else {
    item.k = representatives.length;
    representatives.push(words);
  }
}

fs.mkdirSync("docs/data", { recursive: true });

fs.writeFileSync(
  OUT,
  JSON.stringify(
    {
      updated: new Date().toISOString(),

      summary: {
        totalItems: items.length,
        configuredPublishers: sources.length,
        successfulPublishers: successfulPublishers.size,
        successfulFeeds: successfulResults.length,
        failedFeeds: results.length - successfulResults.length
      },

      sources,
      items
    },
    null,
    2
  ) + "\n"
);

console.log("মোট খবর:", items.length);
console.log(
  "সক্রিয় সংবাদমাধ্যম:",
  successfulPublishers.size,
  "/",
  sources.length
);
console.log(
  "সফল ফিড:",
  successfulResults.length,
  "/",
  results.length
);
