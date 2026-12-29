// AllIn1News fetcher.
// Reads feeds.json, collects headlines (RSS / Atom / RDF, RSS autodiscovery,
// Google News RSS fallback), and writes docs/data/news.json.
//
// Only headline, publisher, original link and date are stored. Full article
// text is never copied.

import fs from "node:fs";
import dns from "node:dns/promises";

const OUT = process.env.OUT_FILE || "docs/data/news.json";
// Stories older than 24 hours live in a second file so the page opens fast.
const OUT_OLDER = process.env.OUT_OLDER_FILE || OUT.replace(/news\.json$/, "news-3d.json");
const FEEDS = process.env.FEEDS_FILE || "feeds.json";
const TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_MS || 10000);
const RETRIES = Number(process.env.FETCH_RETRIES ?? 1);
const CONCURRENCY = Number(process.env.FETCH_CONCURRENCY || 12);
const PAPER_BUDGET_MS = Number(process.env.PAPER_BUDGET_MS || 40000);
const MIN_PUBLISHERS = Number(process.env.MIN_PUBLISHERS || 15);
const MIN_STORIES = Number(process.env.MIN_STORIES || 50);
const GN_GAP_MS = Number(process.env.GN_GAP_MS ?? 1000);
const GN_RETRIES = Number(process.env.GN_RETRIES ?? 3);

// Stories are kept for 3 days (the site shows 24 hours or 3 days).
const KEEP_MS = 3 * 24 * 60 * 60 * 1000;
const OFFLINE_AFTER = 48 * 60 * 60 * 1000;
const MAX_FUTURE = 60 * 60 * 1000;
const MAX_PER_FEED = 40;
const MAX_TOTAL = 30000;
// Many news sites answer 403 to unknown bots, so the request looks like a normal browser.
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 AllIn1NewsReader/3.0";

const now = Date.now();
const startedAt = Date.now();
const cfg = JSON.parse(fs.readFileSync(FEEDS, "utf8"));

if (!Array.isArray(cfg.papers) || !cfg.papers.length) {
  throw new Error("feeds.json must contain a non-empty papers array.");
}

const topics = Array.isArray(cfg.topics) ? cfg.topics : [];

const hostOf = value => {
  try {
    return new URL(value).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};
const paperHosts = cfg.papers.map(paper => ({ paper, host: hostOf(paper.h) }));
const paperNames = new Map(
  cfg.papers.map(paper => [paper.n.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""), paper])
);

function matchPaper(sourceUrl, name) {
  const host = hostOf(sourceUrl);
  if (host) {
    const hit = paperHosts.find(
      entry => entry.host && (host === entry.host || host.endsWith("." + entry.host))
    );
    if (hit) return hit.paper;
  }
  return paperNames.get(String(name || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")) || null;
}

/* ---------------------------------------------------------------- text */

function decodeEntities(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([\da-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function safeCodePoint(n) {
  try {
    return String.fromCodePoint(n);
  } catch {
    return "";
  }
}

function cleanText(value = "") {
  // Decode twice: some feeds double-escape markup inside titles.
  let text = decodeEntities(value);
  if (/&(lt|gt|amp|quot|#\d+);/.test(text)) text = decodeEntities(text);
  return text
    .replace(/<[^>]*>/g, " ")
    .replace(/<[^>]*$/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getTag(block, name) {
  const safe = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = block.match(
    new RegExp(
      `<(?:[\\w.-]+:)?${safe}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${safe}\\s*>`,
      "i"
    )
  );
  return match ? cleanText(match[1]) : "";
}

function getLink(block, base) {
  for (const match of block.matchAll(/<link\b([^>]*?)\/?>/gi)) {
    const attrs = match[1];
    const href = attrs.match(/\bhref=["']([^"']+)["']/i)?.[1];
    const rel = attrs.match(/\brel=["']([^"']+)["']/i)?.[1] || "alternate";
    if (href && rel === "alternate") {
      try {
        return new URL(decodeEntities(href), base).href;
      } catch {
        /* try next */
      }
    }
  }
  const raw = getTag(block, "link") || getTag(block, "guid");
  try {
    return raw ? new URL(raw, base).href : "";
  } catch {
    return "";
  }
}

const COUNTRY_OFFSET_MS = { bd: 6 * 3600e3, in: 5.5 * 3600e3, pk: 5 * 3600e3 };
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC|UT|[ECMP][SD]T|BST|IST|PKT|BDT)|[+-]\d{2})\s*$/i;

// Dates without a zone are the publisher's local time, not UTC.
function parseDate(block, offsetMs = 0) {
  const raw = ["pubDate", "published", "updated", "date", "dc:date"]
    .map(name => getTag(block, name.replace(/^dc:/, "")))
    .find(Boolean);
  if (!raw) return null;
  const text = raw.trim();
  if (HAS_ZONE.test(text)) {
    const value = Date.parse(text);
    return Number.isFinite(value) ? value : null;
  }
  const value = Date.parse(text + " UTC");
  return Number.isFinite(value) ? value - offsetMs : null;
}

// A date in the future means the feed labelled local time as GMT. Shift it back
// instead of showing the story as "just now"; drop it when it cannot be fixed.
function fixFuture(published, now, offsetMs) {
  const slack = 5 * 60e3;
  if (published <= now + slack) return Math.min(published, now);
  const candidates = offsetMs
    ? [published - offsetMs]
    : [1, 2, 3, 4, 5, 5.5, 6, 7, 8, 9, 10, 11, 12].map(h => published - h * 3600e3);
  const fixed = candidates.find(c => c <= now + slack);
  return fixed === undefined ? null : Math.min(fixed, now);
}

function canonicalUrl(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref$|ref_|source$|cmpid|ocid)/i.test(key)) {
        u.searchParams.delete(key);
      }
    }
    u.hostname = u.hostname.toLowerCase();
    let href = u.href;
    if (href.endsWith("/") && u.pathname !== "/") href = href.slice(0, -1);
    return href;
  } catch {
    return url;
  }
}

const normTitle = title =>
  String(title)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/* ----------------------------------------------------------- categories */

const EN = (words) => new RegExp(`\\b(?:${words})\\b`, "i");
// NFC on both sides: Bengali letters such as য় can be encoded in two ways.
const BN = (words) => new RegExp(`(?:${words.normalize("NFC")})`);
// Like BN, but the word must not start in the middle of another word
// (বিনিয়োগ is not নিয়োগ, সহজ is not হজ).
const BNW = (words) => new RegExp(`(?<![\\u0980-\\u09FF])(?:${words.normalize("NFC")})`);

const RULES = [
  [
    "weather",
    EN("weather|cyclone|hurricane|typhoon|tornado|heat ?wave|cold ?wave|monsoon|rainfall|downpour|thunderstorm|storm surge|flash flood|flood(?:s|ing)?|landslides?|cloudburst|low pressure|imd|met department|meteorological"),
    BN("আবহাওয়া|ঘূর্ণিঝড়|বন্যা|বৃষ্টি|তাপপ্রবাহ|শৈত্যপ্রবাহ|নিম্নচাপ|কালবৈশাখী|বজ্রপাত|সতর্কসংকেত|জলোচ্ছ্বাস|মৌসুমী|मौसम|चक्रवात|बाढ़|बारिश|लू|शीतलहर|موسم|سیلاب|بارش|طوفان")
  ],
  [
    "jobs",
    EN("jobs|job circular|job openings?|recruitment|vacanc(?:y|ies)|hiring|bcs|employment|layoffs?|career"),
    BNW("চাকরি|চাকুরি|চাকরির|নিয়োগ|বিসিএস|কর্মসংস্থান|ক্যারিয়ার|शिक्षक भर्ती|भर्ती|नौकरी|ملازمت|بھرتی")
  ],
  [
    "opinion",
    EN("opinion|editorial|op-ed"),
    BNW("মতামত|সম্পাদকীয়|উপসম্পাদকীয়|কলাম")
  ],
  [
    "entertainment",
    EN("entertainment|showbiz|cinema|movies?|films?|celebrity|dhallywood|bollywood|hollywood|music|drama|actor|actress|box office|web series"),
    BN("বিনোদন|সিনেমা|চলচ্চিত্র|নাটক|অভিনেতা|অভিনেত্রী|সংগীত|তারকা")
  ],
  [
    "sports",
    EN("sports?|cricket|football|soccer|tennis|olympics?|fifa|icc|bpl|ipl|matches|match|tournament|champions league|world cup|golf|hockey|badminton"),
    BN("খেলা|ক্রিকেট|ফুটবল|বিশ্বকাপ|ম্যাচ|খেলোয়াড়|অলিম্পিক|বিপিএল")
  ],
  [
    "expat",
    EN("expats?|expatriates?|migrant workers?|diaspora|remittances?"),
    BNW("প্রবাস|প্রবাসী|রেমিট্যান্স|অভিবাসী")
  ],
  [
    "education",
    EN("education|schools?|college|university|universities|students?|admissions?|exam results?|ssc|hsc|campus"),
    BNW("শিক্ষা|শিক্ষার্থী|শিক্ষক|বিশ্ববিদ্যালয়|স্কুল|কলেজ|মাদ্রাসা|এসএসসি|এইচএসসি|ভর্তি পরীক্ষা|ক্যাম্পাস")
  ],
  [
    "health",
    EN("health|hospitals?|doctors?|disease|dengue|virus|vaccines?|cancer|medical"),
    BNW("স্বাস্থ্য|হাসপাতাল|ডেঙ্গু|চিকিৎসা|চিকিৎসক|ভাইরাস|রোগী|টিকা")
  ],
  [
    "crime",
    EN("crime|murder(?:ed)?|arrest(?:ed|s)?|police|court|fraud|robbery|smuggling|rape|jailed"),
    BNW("হত্যা|খুন|গ্রেপ্তার|গ্রেফতার|ধর্ষণ|পুলিশ|আদালত|হাইকোর্ট|মামলা|ডাকাতি|ছিনতাই|অপরাধ|কারাগার")
  ],
  [
    "religion",
    EN("religion|religious|islamic|hajj|umrah|ramadan|eid|puja|temple|mosque|church"),
    BNW("ধর্ম(?!ঘট)|ইসলামি|ইসলামিক|হজ|ওমরাহ|রমজান|রোজা|নামাজ|মসজিদ|মন্দির|পূজা|ঈদ")
  ],
  [
    "lifestyle",
    EN("lifestyle|recipes?|fashion|travel|tourism|beauty|wellness"),
    BNW("লাইফস্টাইল|জীবনযাপন|রেসিপি|রান্না|ফ্যাশন|রূপচর্চা|ভ্রমণ|পর্যটন")
  ],
  [
    "politics",
    EN("politics?|political|election|polls?|parliament|minister|government|opposition|cabinet|senate|congress|president|prime minister|lawmakers?"),
    BN("রাজনীতি|নির্বাচন|সংসদ|মন্ত্রী|সরকার|বিরোধী দল|ভোট|দল")
  ],
  [
    "business",
    EN("business|economy|economic|bank|banking|finance|financial|market|stocks?|shares|trade|investment|budget|inflation|gdp|export|import|tax|taka|rupee"),
    BN("অর্থনীতি|ব্যবসা|বাণিজ্য|ব্যাংক|শেয়ার|বাজার|বিনিয়োগ|বাজেট|টাকা|মূল্যস্ফীতি")
  ],
  [
    "tech",
    EN("technology|tech|science|artificial intelligence|ai|software|smartphone|google|microsoft|apple|cyber|startup|robot|space|nasa|isro"),
    BN("প্রযুক্তি|বিজ্ঞান|কৃত্রিম বুদ্ধিমত্তা|মোবাইল|সফটওয়্যার|মহাকাশ")
  ],
  [
    "world",
    EN("international|world|global|foreign|united states|usa|china|russia|ukraine|gaza|israel|middle east|europe|africa"),
    BN("আন্তর্জাতিক|বিশ্ব|বিদেশ|যুক্তরাষ্ট্র|চীন|রাশিয়া|ইউক্রেন|গাজা|ইসরায়েল")
  ]
];

function categoryOf(url, title, paper, forced) {
  if (forced) return forced;

  let path = "";
  try {
    const parsed = new URL(url);
    path = decodeURIComponent(parsed.pathname);
  } catch {
    path = "";
  }

  const text = `${path} ${title}`.replace(/[-_/]+/g, " ").normalize("NFC");

  for (const [category, en, bn] of RULES) {
    if (en.test(text) || bn.test(text)) return category;
  }

  return paper.o === "intl" ? "world" : "national";
}

/* ------------------------------------------------------------- network */

const gates = new Map();

async function gate(host, gap) {
  if (!gap) return;
  const prev = gates.get(host) || Promise.resolve();
  let release;
  const next = new Promise(resolve => (release = resolve));
  gates.set(host, prev.then(() => next));
  await prev;
  setTimeout(release, gap);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function shortError(error) {
  const msg = String(error?.cause?.code || error?.message || error);
  return msg.replace(/\s+/g, " ").slice(0, 120);
}

async function fetchText(url, deadline) {
  const host = new URL(url).hostname;
  const isGoogle = host === "news.google.com";
  let lastError;
  const maxRetries = isGoogle ? GN_RETRIES : RETRIES;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (isGoogle) {
      await gate(host, GN_GAP_MS);
      // Waiting in the Google News queue must not use up the request budget.
      deadline = Math.max(deadline, Date.now() + TIMEOUT_MS + 2000);
    }

    const remaining = deadline - Date.now();
    if (remaining < 1500) {
      throw new Error(lastError ? shortError(lastError) : "time budget exhausted");
    }

    try {
      const response = await fetch(url, {
        headers: {
          "user-agent": UA,
          accept:
            "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8, */*;q=0.5",
          "accept-language": "bn-BD,bn;q=0.9,en;q=0.8"
        },
        signal: AbortSignal.timeout(Math.min(TIMEOUT_MS, remaining)),
        redirect: "follow"
      });

      if (!response.ok) {
        const err = new Error(`HTTP ${response.status}`);
        err.retry = response.status === 429 || response.status >= 500;
        throw err;
      }

      return { text: await response.text(), url: response.url || url };
    } catch (error) {
      lastError = error;
      const retryable =
        error.retry === true ||
        error.name === "TimeoutError" ||
        error.name === "AbortError" ||
        error.name === "TypeError";
      if (!retryable || attempt === maxRetries) break;
      const rateLimited = /429/.test(String(error.message));
      await sleep((rateLimited ? 4000 : 700) * 2 ** attempt + Math.random() * 400);
    }
  }

  throw new Error(shortError(lastError));
}

async function pool(list, size, worker) {
  const results = new Array(list.length);
  let next = 0;
  async function run() {
    while (next < list.length) {
      const index = next++;
      results[index] = await worker(list[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, list.length) }, run));
  return results;
}

/* --------------------------------------------------------------- parse */

// Photos come only from the publisher's own feed. "images": "feed" in feeds.json turns
// them on for every publisher; "img": false removes one publisher (takedown requests).
const imagesAllowed = paper => !!paper && paper.img !== false && (cfg.images === "feed" || paper.img === true);

function publicHttps(value) {
  try {
    const u = new URL(value);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || u.username || u.password || u.href.length > 600) return "";
    // names only: no IP literals, localhost or private suffixes
    if (!host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[") || /\.(local|internal|localhost|lan|home)\.?$/.test(host)) return "";
    return u.href;
  } catch {
    return "";
  }
}

// The site is HTTPS, so plain or protocol-relative addresses are upgraded. A picture
// that then fails to load is replaced by artwork in the browser.
const securePhoto = url => publicHttps(String(url || "").trim().replace(/^(http:)?\/\//i, "https://"));

function feedImage(block) {
  for (const match of block.matchAll(/<(media:content|media:thumbnail|enclosure)\b([^>]*)>/gi)) {
    const tag = match[1].toLowerCase();
    const attr = name => decodeEntities(match[2].match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, "i"))?.[1] || "");
    const type = attr("type");
    const url = attr("url");
    const isImage =
      tag === "media:thumbnail" ||
      /^image\//i.test(type) ||
      (tag === "media:content" && !type && (attr("medium") === "image" || /\.(jpe?g|png|webp|avif|gif)(\?|$)/i.test(url)));
    const safe = isImage ? securePhoto(url) : "";
    if (safe) return safe;
  }

  const own = securePhoto(getTag(block, "image"));
  if (own) return own;

  // Many feeds (WordPress and others) put the picture inside the story text.
  const body = block.match(/<(content:encoded|description|content|summary)\b[^>]*>[\s\S]*?<\/\1\s*>/gi) || [];
  for (const [tag] of decodeEntities(body.join(" ")).matchAll(/<img\b[^>]*>/gi)) {
    const src = decodeEntities(tag.match(/\ssrc\s*=\s*["']([^"']+)["']/i)?.[1] || "");
    const size = name => Number(tag.match(new RegExp(`\\s${name}\\s*=\\s*["']?(\\d+)`, "i"))?.[1] || Infinity);
    // tracking pixels, avatars and emoji are not story photos
    if (size("width") < 80 || size("height") < 80) continue;
    if (/gravatar|feedburner|doubleclick|s\.w\.org|\/emoji\/|pixel|spacer|1x1/i.test(src)) continue;
    const safe = securePhoto(src);
    if (safe) return safe;
  }
  return "";
}

const imageCreditOf = block =>
  cleanText(block.match(/<media:credit\b[^>]*>([\s\S]*?)<\/media:credit>/i)?.[1] || "").slice(0, 80);

function isFeedDocument(text) {
  const head = text.replace(/^﻿/, "").slice(0, 4000);
  return /<(rss|feed|rdf:RDF)\b/i.test(head);
}

function discoverFeedUrls(html, homepage) {
  const found = [];
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const rel = tag.match(/\brel=["']([^"']+)["']/i)?.[1] || "";
    const type = tag.match(/\btype=["']([^"']+)["']/i)?.[1] || "";
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1];
    if (href && /alternate/i.test(rel) && /(rss|atom|xml)/i.test(type)) {
      try {
        found.push(new URL(decodeEntities(href), homepage).href);
      } catch {
        /* ignore */
      }
    }
  }
  return [...new Set(found)].slice(0, 3);
}

function parseFeed(xml, paper, feedUrl, opts = {}) {
  if (!isFeedDocument(xml)) {
    throw new Error("not an RSS/Atom document");
  }

  const blocks = xml.match(/<(item|entry)\b[\s\S]*?<\/\1\s*>/gi) || [];
  if (!blocks.length) throw new Error("feed has no items");

  const region = opts.region || paper.r;
  const items = [];

  for (const block of blocks.slice(0, MAX_PER_FEED * 2)) {
    let title = getTag(block, "title");
    const link = getLink(block, feedUrl);
    const offsetMs = COUNTRY_OFFSET_MS[paper.o] || 0;
    let published = parseDate(block, offsetMs);
    if (published) published = fixFuture(published, now, offsetMs);
    if (!title || !link || !published) continue;

    try {
      if (!/^https?:$/i.test(new URL(link).protocol)) continue;
    } catch {
      continue;
    }

    if (published < now - KEEP_MS) continue;

    let publisher = paper.n;
    let country = paper.o;
    let language = paper.g;

    if (opts.googleTopic) {
      // Google News titles end with " - Publisher".
      const source = getTag(block, "source");
      const sourceUrl = block.match(/<source\b[^>]*\burl=["']([^"']+)["']/i)?.[1] || "";
      const known = matchPaper(sourceUrl, source);

      if (opts.topicStrict && !known) continue; // Bangladesh/India/Pakistan topics: only publishers of that country
      if (opts.topicStrict && known.o !== paper.o) continue;
      if (known) {
        country = known.o;
        language = known.g;
      }

      if (source) {
        publisher = known ? known.n : source;
        const suffix = ` - ${source}`;
        if (title.endsWith(suffix)) title = title.slice(0, -suffix.length).trim();
      } else if (known) {
        publisher = known.n;
        const cut = title.lastIndexOf(" - ");
        if (cut > 20) title = title.slice(0, cut).trim();
      } else {
        const cut = title.lastIndexOf(" - ");
        if (cut > 20) {
          publisher = title.slice(cut + 3).trim();
          title = title.slice(0, cut).trim();
        }
      }
    } else if (opts.googleSite) {
      const cut = title.lastIndexOf(" - ");
      if (cut > 20 && title.length - cut < 60) title = title.slice(0, cut).trim();
    }

    if (!title || !publisher) continue;

    const image = !opts.googleTopic && !opts.googleSite && imagesAllowed(paper) ? feedImage(block) : "";
    const credit = image ? imageCreditOf(block) : "";

    items.push({
      ...(image && { imageUrl: image, imagePermitted: true }),
      ...(credit && { imageCredit: credit }),
      t: title,
      l: link,
      s: publisher,
      c: categoryOf(link, title, paper, opts.category),
      d: published,
      o: country,
      r: region,
      g: language
    });

    if (items.length >= MAX_PER_FEED) break;
  }

  if (!items.length) throw new Error("no valid items from the last 3 days");
  return items;
}

function googleFeedUrl(query, lang, country) {
  const hl = { bn: "bn", hi: "hi", ur: "ur" }[lang] || "en";
  const gl = country;
  const url = new URL(process.env.GN_BASE || "https://news.google.com/rss/search");
  url.searchParams.set("q", `${query} when:3d`);
  url.searchParams.set("hl", hl);
  url.searchParams.set("gl", gl);
  url.searchParams.set("ceid", `${gl}:${hl}`);
  return url.href;
}

const GL_COUNTRY = { bd: "BD", in: "IN", pk: "PK", intl: "US" };

/* ------------------------------------------------------- publisher site */

const onSite = (url, site) => {
  const host = hostOf(url);
  return !!site && (host === site || host.endsWith("." + site));
};
const privateAddress = address =>
  /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::|f[cd]|fe80:)/i.test(address);

function parseRobots(text) {
  const rules = [];
  let ours = false;
  let inAgents = false;
  for (const line of text.split(/\r?\n/)) {
    const match = line.replace(/#.*/, "").trim().match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === "user-agent") {
      if (!inAgents) ours = false;
      inAgents = true;
      if (value === "*") ours = true;
      continue;
    }
    inAgents = false;
    if (ours && value && (key === "allow" || key === "disallow")) rules.push([key === "allow", value]);
  }
  return rules;
}

// The longest matching rule wins.
function robotsAllow(rules, path) {
  let allowed = true;
  let length = 0;
  for (const [allow, rule] of rules) {
    const pattern = rule.replace(/[.+?^{}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    if (rule.length > length && new RegExp("^" + pattern).test(path)) {
      allowed = allow;
      length = rule.length;
    }
  }
  return allowed;
}

const robots = new Map();
function robotsFor(origin) {
  if (!robots.has(origin)) {
    robots.set(origin, fetch(origin + "/robots.txt", { headers: { "user-agent": UA }, signal: AbortSignal.timeout(5000) })
      .then(async res => {
        const text = res.ok ? (await res.text()).slice(0, 200000) : "";
        const sitemaps = [...text.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map(m => m[1]);
        return { rules: parseRobots(text), sitemaps };
      })
      .catch(() => ({ rules: [], sitemaps: [] })));
  }
  return robots.get(origin);
}

/* -------------------------------------------------------- news sitemaps */

// Many publishers without RSS publish a Google News sitemap: their own article
// links and titles, often with the photo. It is better than the Google News
// fallback, whose links never lead to a picture.
const MAP_BUDGET_MS = 20000;
const MAP_PATHS = ["/news-sitemap.xml", "/sitemap-news.xml", "/news_sitemap.xml"];

function parseNewsSitemap(xml, paper, site) {
  const prefix = new URL(paper.h).pathname.replace(/\/$/, "");
  const offsetMs = COUNTRY_OFFSET_MS[paper.o] || 0;
  const items = [];

  for (const [block] of xml.matchAll(/<url\b[^>]*>[\s\S]*?<\/url\s*>/gi)) {
    const tag = name => cleanText(block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, "i"))?.[1] || "");
    const link = tag("loc");
    const title = tag("news:title");
    const raw = tag("news:publication_date");
    const language = tag("news:language").toLowerCase();

    if (!title || !/^https?:/i.test(link) || !onSite(link, site) || !raw.includes("T")) continue;
    if (prefix && !new URL(link).pathname.startsWith(prefix + "/")) continue;
    if (language && ["bn", "en"].includes(paper.g) && !language.startsWith(paper.g)) continue;

    let published = HAS_ZONE.test(raw) ? Date.parse(raw) : Date.parse(raw + "Z") - offsetMs;
    if (published) published = fixFuture(published, now, offsetMs);
    if (!published || published < now - KEEP_MS) continue;

    const image = imagesAllowed(paper) ? securePhoto(tag("image:loc")) : "";
    items.push({
      ...(image && { imageUrl: image, imagePermitted: true }),
      t: title,
      l: link,
      s: paper.n,
      c: categoryOf(link, title, paper),
      d: published,
      o: paper.o,
      r: paper.r,
      g: paper.g
    });
  }

  return items.sort((a, b) => b.d - a.d).slice(0, MAX_PER_FEED);
}

async function fromSitemap(paper, remembered) {
  const site = hostOf(paper.h);
  const origin = new URL(paper.h).origin.replace(/^http:/, "https:");
  const deadline = Date.now() + MAP_BUDGET_MS;
  const { rules, sitemaps } = await robotsFor(origin);
  const listed = sitemaps.filter(u => onSite(u, site));
  const queue = [...new Set([remembered, ...listed.filter(u => /news/i.test(u)), ...MAP_PATHS.map(p => origin + p), ...listed].filter(Boolean))];

  for (let tries = 0; queue.length && tries < 6 && Date.now() < deadline; ) {
    const url = queue.shift();
    if (!onSite(url, site) || !robotsAllow(rules, new URL(url).pathname)) continue;
    tries++;
    try {
      const { text } = await fetchText(url, deadline);
      if (/<sitemapindex\b/i.test(text.slice(0, 2000))) {
        const children = [...text.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc\s*>/gi)].map(m => cleanText(m[1]));
        queue.unshift(...children.filter(c => /news|latest|today/i.test(c)).slice(0, 2));
        continue;
      }
      const items = parseNewsSitemap(text, paper, site);
      if (items.length >= 3) return { feed: url, items };
    } catch {
      /* try the next address */
    }
  }
  return null;
}

/* ---------------------------------------------------- per-publisher job */

function feedEntries(paper, remembered) {
  const raw = Array.isArray(paper.fs) ? paper.fs : paper.f ? [paper.f] : [];
  const entries = raw.map(f => (typeof f === "string" ? { u: f } : f));
  const multi = entries.some(e => e.r);

  if (!multi && remembered && !entries.some(e => e.u === remembered)) {
    entries.unshift({ u: remembered });
  } else if (!multi && remembered) {
    entries.sort((a, b) => (b.u === remembered) - (a.u === remembered));
  }

  return { entries, multi };
}

async function grab(paper, rememberedFeed, rememberedMap) {
  const { entries, multi } = feedEntries(paper, rememberedFeed);
  const errors = [];
  const deadline = Date.now() + PAPER_BUDGET_MS;

  const tryEntry = async entry => {
    const result = await fetchText(entry.u, deadline);
    const items = parseFeed(result.text, paper, result.url || entry.u, {
      region: entry.r
    });
    return { feed: result.url || entry.u, items };
  };

  const done = (feedType, feed, items) => ({
    paper,
    ok: true,
    feed,
    feedType,
    items,
    error: ""
  });

  // 1. Explicit feeds. Region-split feeds (e.g. BBC) are all collected.
  if (multi) {
    const settled = await Promise.allSettled(entries.map(tryEntry));
    const good = settled.filter(s => s.status === "fulfilled").map(s => s.value);
    settled.forEach((s, i) => {
      if (s.status === "rejected") errors.push(`${entries[i].u}: ${shortError(s.reason)}`);
    });
    if (good.length) return done("native", good[0].feed, good.flatMap(g => g.items));
  } else {
    for (const entry of entries) {
      try {
        const g = await tryEntry(entry);
        return done("native", g.feed, g.items);
      } catch (error) {
        errors.push(`${entry.u}: ${shortError(error)}`);
      }
    }
  }

  // 2. RSS/Atom autodiscovery from the publisher homepage.
  try {
    const home = await fetchText(paper.h, deadline);
    const known = new Set(entries.map(e => e.u));
    for (const url of discoverFeedUrls(home.text, home.url || paper.h)) {
      if (known.has(url)) continue;
      try {
        const g = await tryEntry({ u: url });
        return done("native", g.feed, g.items);
      } catch (error) {
        errors.push(`${url}: ${shortError(error)}`);
      }
    }
  } catch (error) {
    errors.push(`homepage: ${shortError(error)}`);
  }

  // 3. The publisher's own news sitemap.
  try {
    const map = await fromSitemap(paper, rememberedMap);
    if (map) return done("sitemap", map.feed, map.items);
  } catch (error) {
    errors.push(`sitemap: ${shortError(error)}`);
  }

  // 4. Google News RSS fallback for publishers without a usable feed.
  try {
    const domain = new URL(paper.h).hostname.replace(/^www\./, "");
    const path = new URL(paper.h).pathname.replace(/\/$/, "");
    const query = `site:${domain}${path}`;
    const feedUrl = googleFeedUrl(query, paper.g, GL_COUNTRY[paper.o] || "US");
    const result = await fetchText(feedUrl, Date.now() + 30000);
    const items = parseFeed(result.text, paper, result.url || feedUrl, {
      googleSite: true
    });
    return done("google-news", feedUrl, items);
  } catch (error) {
    errors.push(`google-news: ${shortError(error)}`);
  }

  return {
    paper,
    ok: false,
    feed: entries[0]?.u || "",
    feedType: "failed",
    items: [],
    error: errors.join("; ").slice(0, 300)
  };
}

async function grabTopic(topic) {
  const url = googleFeedUrl(topic.q, topic.g || "en", GL_COUNTRY[topic.o] || "US");
  const paper = { n: topic.n, h: "https://news.google.com", o: topic.o, r: topic.r, g: topic.g || "en" };
  try {
    const result = await fetchText(url, Date.now() + 30000);
    const items = parseFeed(result.text, paper, result.url || url, {
      googleTopic: true,
      topicStrict: ["bd", "in", "pk"].includes(topic.o),
      category: topic.c || "weather"
    });
    return { topic, ok: true, items, error: "" };
  } catch (error) {
    return { topic, ok: false, items: [], error: shortError(error) };
  }
}

/* ------------------------------------------------------------ previous */

let previousItems = [];
let previousSources = new Map();
let previousOlder = [];
if (fs.existsSync(OUT_OLDER)) {
  try {
    const olderFile = JSON.parse(fs.readFileSync(OUT_OLDER, "utf8"));
    previousOlder = Array.isArray(olderFile.items) ? olderFile.items : [];
  } catch {}
}

if (fs.existsSync(OUT)) {
  try {
    const old = JSON.parse(fs.readFileSync(OUT, "utf8"));
    previousItems = Array.isArray(old.items) ? old.items : [];
    for (const source of Array.isArray(old.sources) ? old.sources : []) {
      previousSources.set(source.n, {
        ...source,
        lastOk: source.lastOk || (source.ok ? old.updated : null)
      });
    }
  } catch (error) {
    console.warn("Previous news JSON could not be parsed:", error.message);
  }
}

/* ----------------------------------------------------------------- run */

console.log(`Fetching ${cfg.papers.length} publishers and ${topics.length} topics (concurrency ${CONCURRENCY})`);

const results = await pool(cfg.papers, CONCURRENCY, paper => {
  const remembered = previousSources.get(paper.n);
  return grab(
    paper,
    remembered?.feedType === "native" ? remembered.feed : "",
    remembered?.feedType === "sitemap" ? remembered.feed : ""
  );
});

const topicResults = await pool(topics, 3, grabTopic);

const okResults = results.filter(r => r.ok && r.items.length);
const failedResults = results.filter(r => !r.ok);
const topicOk = topicResults.filter(r => r.ok);
const freshItems = [...okResults.flatMap(r => r.items), ...topicOk.flatMap(r => r.items)];

for (const r of results) {
  console.log(
    r.ok ? "OK  " : "FAIL",
    r.paper.n,
    r.ok ? `${r.items.length} items [${r.feedType}] ${r.feed}` : r.error
  );
}
for (const r of topicResults) {
  console.log(r.ok ? "OK  " : "FAIL", `topic ${r.topic.id}`, r.ok ? `${r.items.length} items` : r.error);
}

const uniqueFresh = new Set(freshItems.map(i => canonicalUrl(i.l))).size;

console.log("");
console.log(`Publishers OK: ${okResults.length}, failed: ${failedResults.length}`);
console.log(`Topics OK: ${topicOk.length}/${topicResults.length}`);
console.log(`Unique fresh stories: ${uniqueFresh}`);

if (okResults.length < MIN_PUBLISHERS || uniqueFresh < MIN_STORIES) {
  // Never replace a good database with a poor result.
  const message = `Coverage too low (${okResults.length} publishers, ${uniqueFresh} stories; need ${MIN_PUBLISHERS}/${MIN_STORIES}). Previous database kept.`;
  console.log(`::warning::${message}`);
  console.log(message);
  writeSummary(`### News update skipped\n\n${message}\n`);
  process.exit(0);
}

/* --------------------------------------------------------------- merge */

const configByName = new Map(cfg.papers.map(p => [p.n, p]));
const byKey = new Map();
const seenTitle = new Set();

function consider(item, preferNew) {
  const timestamp = Number(item.d);
  if (!item.l || !item.t || !Number.isFinite(timestamp)) return;
  if (timestamp < now - KEEP_MS || timestamp > now + MAX_FUTURE) return;

  const paper = configByName.get(item.s);
  if (["bd", "in", "pk"].includes(item.o || paper?.o) && !paper) return;
  const entry = {
    ...item,
    d: timestamp,
    o: item.o || paper?.o || "intl",
    r: item.r || paper?.r || "global",
    g: item.g || paper?.g || "en"
  };
  delete entry.k;
  // Permission can be withdrawn: stored photos follow the current feeds.json.
  if (!imagesAllowed(paper)) {
    delete entry.imageUrl;
    delete entry.imageCredit;
    delete entry.imagePermitted;
  }

  const key = canonicalUrl(entry.l);
  const existing = byKey.get(key);
  if (existing) {
    if (!preferNew) return;
    // Same story from a region-specific and a global feed: keep the region.
    if (entry.r === "global" && existing.r !== "global") return;
    // A photo found on an earlier run stays with the story.
    if (!entry.imageUrl && existing.imageUrl && imagesAllowed(paper)) {
      entry.imageUrl = existing.imageUrl;
      entry.imagePermitted = true;
      if (existing.imageCredit) entry.imageCredit = existing.imageCredit;
    }
    if (existing.noImg) entry.noImg = existing.noImg;
  }
  byKey.set(key, entry);
}

for (const item of previousItems) consider(item, false);
for (const item of previousOlder) consider(item, false);
for (const item of freshItems) consider(item, true);

// Remove the same story from the same publisher when it came through
// different URLs or different feeds (e.g. regional BBC feeds).
// Of two copies of a story keep the publisher's own link, which can carry a photo.
const viaGoogle = item => /^https?:\/\/news\.google\./.test(item.l);
let merged = [...byKey.values()].sort((a, b) => viaGoogle(a) - viaGoogle(b) || b.d - a.d);
const deduped = [];

for (const item of merged) {
  const key = `${item.s}|${normTitle(item.t)}`;
  if (seenTitle.has(key)) continue;
  seenTitle.add(key);
  deduped.push(item);
}

deduped.sort((a, b) => b.d - a.d);

// Fair selection inside the MAX_TOTAL budget: each age bucket (24h, 24-48h,
// 48-72h) gets its own quota so the 3-day view is never filled by today's
// stories only, and inside a bucket publishers are served round-robin so
// busy publishers cannot crowd out the others.
function fairSelect(list, quota) {
  const groups = new Map();
  for (const item of list) {
    if (!groups.has(item.s)) groups.set(item.s, []);
    groups.get(item.s).push(item); // list is newest first
  }
  const queues = [...groups.values()];
  const picked = [];
  for (let round = 0; picked.length < quota; round++) {
    let any = false;
    for (const queue of queues) {
      if (round < queue.length) {
        picked.push(queue[round]);
        any = true;
        if (picked.length >= quota) break;
      }
    }
    if (!any) break;
  }
  return picked;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const buckets = [[], [], []];
for (const item of deduped) {
  const age = Math.max(0, now - item.d);
  buckets[Math.min(2, Math.floor(age / DAY_MS))].push(item);
}

const shares = [0.4, 0.32, 0.28];
let carry = 0;
const items = [];
buckets.forEach((bucket, index) => {
  const quota = Math.floor(MAX_TOTAL * shares[index]) + carry;
  const chosen = fairSelect(bucket, quota);
  carry = Math.max(0, quota - chosen.length); // unused room goes to the next (older) bucket
  items.push(...chosen);
});
items.sort((a, b) => b.d - a.d);

/* ------------------------------------------------------- page photos */

// Publishers whose feed has no picture usually declare one for link previews
// (og:image). Only the publisher's own pages are read, robots.txt is respected,
// and each run has a fixed request and time budget.
const OG_MAX = Number(process.env.OG_MAX ?? 1500);
const OG_BUDGET_MS = Number(process.env.OG_BUDGET_MS || 240000);
const OG_BYTES = 300000;

async function readHead(res) {
  const decoder = new TextDecoder();
  let html = "";
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    html += decoder.decode(chunk, { stream: true });
    if (bytes >= OG_BYTES || /<\/head>/i.test(html)) break; // leaving the loop cancels the download
  }
  return html;
}

function metaImage(html, base) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const name of ["og:image:secure_url", "og:image", "twitter:image"]) {
    for (const tag of tags) {
      if (tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1].toLowerCase() !== name) continue;
      const content = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const raw = decodeEntities(content?.[1] ?? content?.[2] ?? "");
      if (!raw) continue;
      try {
        const url = securePhoto(new URL(raw, base).href);
        if (url && !/(logo|default|placeholder|no[-_]?image)/i.test(url)) return url;
      } catch {
        /* try next */
      }
    }
  }
  return "";
}

async function pagePhoto(link, site) {
  let url = link.replace(/^http:/i, "https:");
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.port || !onSite(url, site)) return { why: "off site" };
    const addresses = await dns.lookup(u.hostname, { all: true });
    if (addresses.some(a => privateAddress(a.address))) return { why: "private address" };
    if (!robotsAllow((await robotsFor(u.origin)).rules, u.pathname + u.search)) return { why: "robots.txt" };
    const res = await fetch(u, {
      headers: { "user-agent": UA, accept: "text/html" },
      redirect: "manual", // every hop is checked again
      signal: AbortSignal.timeout(6000)
    });
    const to = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && to) {
      await res.body?.cancel();
      url = new URL(to, u).href;
      continue;
    }
    if (!res.ok || !/text\/html/i.test(res.headers.get("content-type") || "")) {
      await res.body?.cancel();
      return { why: res.ok ? "not a web page" : `HTTP ${res.status}` };
    }
    const photo = metaImage(await readHead(res), url);
    return photo ? { photo } : { why: "no og:image" };
  }
  return { why: "too many redirects" };
}

async function addPagePhotos(list) {
  const deadline = Date.now() + OG_BUDGET_MS;
  const siteOf = item => hostOf(configByName.get(item.s)?.h || "");
  // Google News links never match the publisher's host, so they are skipped.
  const todo = list
    .filter(i => !i.imageUrl && !(i.noImg >= 2) && imagesAllowed(configByName.get(i.s)) && onSite(i.l, siteOf(i)))
    .sort((a, b) => (b.o === "bd") - (a.o === "bd") || b.d - a.d)
    .slice(0, OG_MAX);
  let found = 0;
  const misses = new Map();

  await pool(todo, 8, async item => {
    if (Date.now() > deadline) return;
    let photo = "";
    let why = "";
    try {
      ({ photo, why } = await pagePhoto(item.l, siteOf(item)));
    } catch (error) {
      why = shortError(error); // tried once more on a later run
    }
    if (why) misses.set(`${item.s}: ${why}`, (misses.get(`${item.s}: ${why}`) || 0) + 1);
    if (photo) {
      Object.assign(item, { imageUrl: photo, imagePermitted: true });
      found++;
    } else item.noImg = (item.noImg || 0) + 1;
  });

  // A picture shared by 3 or more stories of one publisher is its banner, not a story photo.
  const uses = new Map();
  const keyOf = i => `${i.s}|${i.imageUrl}`;
  for (const i of list) if (i.imageUrl) uses.set(keyOf(i), (uses.get(keyOf(i)) || 0) + 1);
  for (const i of list) {
    if (!i.imageUrl || uses.get(keyOf(i)) < 3) continue;
    delete i.imageUrl;
    delete i.imageCredit;
    delete i.imagePermitted;
    i.noImg = 2;
  }
  console.log(`Page photos: ${found} found in ${todo.length} candidates`);
  for (const [reason, count] of [...misses].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`No photo x${count} | ${reason}`);
}

await addPagePhotos(items);

/* ------------------------------------------------------------- sources */

const itemCounts = new Map();
for (const item of items) itemCounts.set(item.s, (itemCounts.get(item.s) || 0) + 1);

const sources = results.map(result => {
  const paper = result.paper;
  const prev = previousSources.get(paper.n);
  const feedCount = Array.isArray(paper.fs) ? paper.fs.length : paper.f ? 1 : 0;

  let state;
  let lastOk = prev?.lastOk || null;
  let fails = prev?.fails || 0;

  if (result.ok) {
    state = "active";
    lastOk = new Date().toISOString();
    fails = 0;
  } else {
    fails += 1;
    state =
      lastOk && now - Date.parse(lastOk) < OFFLINE_AFTER ? "failed" : "offline";
  }

  const source = {
    n: paper.n,
    h: paper.h,
    o: paper.o,
    g: paper.g,
    r: paper.r,
    feedCount,
    feedType: result.feedType,
    feed: result.ok ? result.feed : "",
    ok: result.ok,
    state,
    itemCount: itemCounts.get(paper.n) || 0,
    lastOk,
    fails
  };

  if (!result.ok) source.error = result.error;
  return source;
});

const count = state => sources.filter(s => s.state === state).length;
const byCountry = {};
for (const item of items) byCountry[item.o] = (byCountry[item.o] || 0) + 1;

const summary = {
  totalItems: items.length,
  configuredPublishers: sources.length,
  successfulPublishers: count("active"),
  activePublishers: count("active"),
  failedPublishers: count("failed"),
  offlinePublishers: count("offline"),
  successfulFeeds: okResults.length + topicOk.length,
  failedFeeds: failedResults.length + (topicResults.length - topicOk.length),
  nativeFeeds: sources.filter(s => s.feedType === "native").length,
  sitemapFeeds: sources.filter(s => s.feedType === "sitemap").length,
  googleNewsFeeds: sources.filter(s => s.feedType === "google-news").length,
  topics: { ok: topicOk.length, total: topicResults.length },
  weatherItems: items.filter(i => i.c === "weather").length,
  itemsByCountry: byCountry
};

/* ----------------------------------------------- group similar stories */

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "has", "have", "will", "are", "was", "its", "after", "over", "says", "say", "new"]);

const tokens = title =>
  new Set(
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter(word => word.length > 2 && !STOP.has(word))
  );

const representatives = [];
const index = new Map();

for (const item of items) {
  const words = tokens(item.t);
  const hits = new Map();

  for (const word of words) {
    const posting = index.get(word);
    if (!posting || posting.length > 400) continue;
    for (const rep of posting) hits.set(rep, (hits.get(rep) || 0) + 1);
  }

  let bestIndex = -1;
  let bestScore = 0;

  for (const [rep, intersection] of hits) {
    if (intersection < 3) continue;
    const score = intersection / (words.size + representatives[rep].size - intersection || 1);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = rep;
    }
  }

  if (bestScore >= 0.34) {
    item.k = bestIndex;
  } else {
    item.k = representatives.length;
    representatives.push(words);
    for (const word of words) {
      if (!index.has(word)) index.set(word, []);
      index.get(word).push(item.k);
    }
  }
}

/* --------------------------------------------------------------- write */

fs.mkdirSync(OUT.replace(/[^/]+$/, "") || ".", { recursive: true });

const recent = items.filter(i => now - i.d < DAY_MS);
const older = items.filter(i => now - i.d >= DAY_MS);
const stamp = JSON.stringify(new Date().toISOString());

const body =
  `{"updated":${stamp},\n` +
  `"summary":${JSON.stringify(summary)},\n` +
  `"sources":[\n${sources.map(s => JSON.stringify(s)).join(",\n")}\n],\n` +
  `"olderFile":"news-3d.json",\n` +
  `"items":[\n${recent.map(i => JSON.stringify(i)).join(",\n")}\n]}\n`;

const olderBody =
  `{"updated":${stamp},\n` +
  `"items":[\n${older.map(i => JSON.stringify(i)).join(",\n")}\n]}\n`;

function writeJson(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text);
  JSON.parse(fs.readFileSync(tmp, "utf8")); // never publish broken JSON
  fs.renameSync(tmp, file);
}
writeJson(OUT_OLDER, olderBody); // older file first: a reader never sees a gap
writeJson(OUT, body);

console.log("");
console.log(`Stories: ${items.length} (last 24h: ${recent.length}, older: ${older.length}; weather: ${summary.weatherItems})`);
console.log(`Publishers active/failed/offline: ${summary.activePublishers}/${summary.failedPublishers}/${summary.offlinePublishers} of ${sources.length}`);
console.log(`Feeds OK/failed: ${summary.successfulFeeds}/${summary.failedFeeds}`);
console.log(`File size: ${(body.length / 1024).toFixed(0)} KB, took ${((Date.now() - startedAt) / 1000).toFixed(0)}s`);

function writeSummary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  }
}

const failedList = sources
  .filter(s => !s.ok)
  .slice(0, 60)
  .map(s => `| ${s.n.replace(/\|/g, "/")} | ${s.state} | ${String(s.error || "").replace(/\|/g, "/").slice(0, 110)} |`)
  .join("\n");

writeSummary(
  `### News update\n\n` +
    `| Metric | Value |\n|---|---|\n` +
    `| Stories | ${items.length} |\n` +
    `| Weather stories | ${summary.weatherItems} |\n` +
    `| Publishers active | ${summary.activePublishers} / ${sources.length} |\n` +
    `| Failed (recent) | ${summary.failedPublishers} |\n` +
    `| Offline | ${summary.offlinePublishers} |\n` +
    `| Native feeds | ${summary.nativeFeeds} |\n` +
    `| Google News fallback | ${summary.googleNewsFeeds} |\n` +
    `| Topic feeds OK | ${topicOk.length} / ${topicResults.length} |\n\n` +
    (failedList ? `#### Failing publishers\n\n| Publisher | State | Error |\n|---|---|---|\n${failedList}\n` : "")
);
