
import fs from "node:fs";

const OUT = "docs/data/news.json";
const WEEK = 7 * 864e5;
const UA = "Mozilla/5.0 (compatible; AllIn1NewsBot/1.0)";
const cfg = JSON.parse(fs.readFileSync("feeds.json", "utf8"));

const dec = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&#0?39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/<[^>]+>/g, "").replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();

const tag = (x, n) => {
  const m = x.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i"));
  return m ? dec(m[1]) : "";
};

const RULES = [
  ["entertainment", /entertain|showbiz|cinema|movie|celebrit|dhallywood|বিনোদন/i],
  ["sports", /sport|cricket|football|খেলা/i],
  ["politics", /politic|রাজনীতি/i],
  ["business", /business|econom|market|অর্থনীতি|বাণিজ্য/i],
  ["world", /international|world|আন্তর্জাতিক|বিশ্ব/i],
  ["tech", /tech|science|প্রযুক্তি|বিজ্ঞান/i]
];

const catOf = (url, fallback) => {
  let path = url;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {}
  return RULES.find(([, re]) => re.test(path))?.[0] || fallback || "national";
};

async function grab(paper) {
  const response = await fetch(paper.f, {
    headers: { "user-agent": UA },
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const xml = await response.text();

  return (xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [])
    .slice(0, 60)
    .map(block => {
      const link = tag(block, "link") ||
        (block.match(/<link[^>]*href=["']([^"']+)["']/i) || [])[1] || "";

      const title = tag(block, "title");

      const published = Date.parse(
        tag(block, "pubDate") ||
        tag(block, "published") ||
        tag(block, "updated") ||
        tag(block, "dc:date")
      ) || Date.now();

      return link && title
        ? {
            t: title,
            l: link,
            s: paper.n,
            c: catOf(link, paper.c),
            d: published
          }
        : null;
    })
    .filter(Boolean);
}

const previous = fs.existsSync(OUT)
  ? (JSON.parse(fs.readFileSync(OUT, "utf8")).items || [])
  : [];

const byLink = new Map(previous.map(item => [item.l, item]));
const activeFeeds = cfg.papers.filter(paper => paper.f);
const results = await Promise.allSettled(activeFeeds.map(grab));

results.forEach((result, index) => {
  const paper = activeFeeds[index];

  if (result.status === "fulfilled") {
    console.log("OK  ", paper.n, result.value.length);

    for (const item of result.value) {
      const old = byLink.get(item.l);
      byLink.set(item.l, { ...item, d: old ? old.d : item.d });
    }
  } else {
    console.log("FAIL", paper.n, paper.f, String(result.reason));
  }
});

const now = Date.now();

const items = [...byLink.values()]
  .filter(item =>
    Number.isFinite(Number(item.d)) &&
    item.d >= now - WEEK &&
    item.d <= now + 36e5
  )
  .sort((a, b) => b.d - a.d);

// Group similar headlines covered by multiple newspapers.
const tokens = title => new Set(
  title.toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(word => word.length > 2)
);

const representatives = [];

items.forEach(item => {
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
});

const seenPapers = new Set();

const sources = cfg.papers
  .filter(paper => !seenPapers.has(paper.n) && seenPapers.add(paper.n))
  .map(paper => ({ n: paper.n, h: paper.h }));

fs.mkdirSync("docs/data", { recursive: true });

fs.writeFileSync(
  OUT,
  JSON.stringify(
    {
      updated: new Date().toISOString(),
      sources,
      items
    },
    null,
    2
  ) + "\n"
);

console.log("মোট খবর:", items.length);
    
