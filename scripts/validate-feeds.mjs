// Strict feed validation.
//
//   node scripts/validate-feeds.mjs           static checks on feeds.json only
//   node scripts/validate-feeds.mjs --live    also download every explicit feed
//                                             and check it is real RSS/Atom/RDF
//   node scripts/validate-feeds.mjs --live --prune
//                                             remove explicit feed URLs that fail
//                                             the live check (publisher stays and
//                                             falls back to autodiscovery / Google News)
//
// Exit code is 1 if the static checks fail. Live failures are reported but do
// not fail the process unless --strict is passed.

import fs from "node:fs";

const FILE = process.env.FEEDS_FILE || "feeds.json";
const args = new Set(process.argv.slice(2));
const live = args.has("--live");
const prune = args.has("--prune");
const strict = args.has("--strict");

const COUNTRIES = new Set(["bd", "in", "pk", "intl"]);
const REGIONS = new Set(["south-asia", "asia-pacific", "middle-east", "europe", "africa", "americas", "global"]);

const cfg = JSON.parse(fs.readFileSync(FILE, "utf8"));
const problems = [];
const fail = message => problems.push(message);

const names = new Set();
const homes = new Set();
const feedUrls = new Map();

function httpUrl(value) {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) ? u : null;
  } catch {
    return null;
  }
}

for (const paper of cfg.papers || []) {
  const label = paper.n || "(no name)";
  if (!paper.n) fail(`${label}: missing name`);
  if (names.has(paper.n)) fail(`${label}: duplicate publisher name`);
  names.add(paper.n);

  const home = httpUrl(paper.h);
  if (!home) fail(`${label}: invalid homepage ${paper.h}`);
  else {
    const key = home.hostname.replace(/^www\./, "") + home.pathname.replace(/\/$/, "");
    if (homes.has(key)) fail(`${label}: duplicate homepage ${paper.h}`);
    homes.add(key);
  }

  if (!COUNTRIES.has(paper.o)) fail(`${label}: country must be one of ${[...COUNTRIES]}`);
  if (!REGIONS.has(paper.r)) fail(`${label}: unknown region ${paper.r}`);
  if (!paper.g) fail(`${label}: missing language`);

  for (const entry of paper.fs || []) {
    const url = typeof entry === "string" ? entry : entry.u;
    const region = typeof entry === "string" ? null : entry.r;
    if (!httpUrl(url)) fail(`${label}: invalid feed URL ${url}`);
    if (region && !REGIONS.has(region)) fail(`${label}: unknown feed region ${region}`);
    if (feedUrls.has(url)) fail(`${label}: feed URL already used by ${feedUrls.get(url)}: ${url}`);
    feedUrls.set(url, label);
  }
}

for (const topic of cfg.topics || []) {
  if (!topic.id || !topic.q) fail(`topic ${topic.id || "?"}: needs id and q`);
  if (!COUNTRIES.has(topic.o)) fail(`topic ${topic.id}: bad country`);
  if (!REGIONS.has(topic.r)) fail(`topic ${topic.id}: bad region`);
}

const byCountry = {};
for (const p of cfg.papers) byCountry[p.o] = (byCountry[p.o] || 0) + 1;
console.log(`Publishers: ${cfg.papers.length}`, byCountry);
console.log(`Explicit feed URLs: ${feedUrls.size}, topics: ${(cfg.topics || []).length}`);

if (problems.length) {
  console.log(`\nStatic check FAILED (${problems.length}):`);
  for (const p of problems) console.log(" -", p);
  process.exit(1);
}
console.log("Static check passed.");

if (!live) process.exit(0);

/* ------------------------------------------------------------ live check */

const UA = "Mozilla/5.0 (compatible; AllIn1NewsBot/3.0; +https://github.com/sarkersayedofficial-bd/allin1news)";

async function check(url) {
  try {
    const response = await fetch(url, {
      headers: { "user-agent": UA, accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*;q=0.5" },
      signal: AbortSignal.timeout(15000),
      redirect: "follow"
    });
    if (!response.ok) return { ok: false, why: `HTTP ${response.status}` };

    const text = (await response.text()).replace(/^﻿/, "");
    const root = text.slice(0, 4000).match(/<(rss|feed|rdf:RDF)\b/i)?.[1];
    if (!root) return { ok: false, why: "not an RSS/Atom/RDF document" };

    const items = (text.match(/<(item|entry)\b/gi) || []).length;
    if (!items) return { ok: false, why: "no items" };

    const withLinkAndTitle = (text.match(/<(item|entry)\b[\s\S]*?<\/\1\s*>/gi) || []).filter(
      block => /<title\b/i.test(block) && (/<link\b/i.test(block) || /<guid\b/i.test(block))
    ).length;
    if (!withLinkAndTitle) return { ok: false, why: "items have no title/link" };

    return { ok: true, why: `${root.toLowerCase()} · ${items} items` };
  } catch (error) {
    return { ok: false, why: String(error?.cause?.code || error?.message || error).slice(0, 80) };
  }
}

const urls = [...feedUrls.keys()];
const results = new Map();
let next = 0;

await Promise.all(
  Array.from({ length: 8 }, async () => {
    while (next < urls.length) {
      const url = urls[next++];
      results.set(url, await check(url));
    }
  })
);

let good = 0;
const bad = [];
for (const url of urls) {
  const r = results.get(url);
  if (r.ok) good++;
  else bad.push(url);
  console.log(r.ok ? "VALID  " : "INVALID", feedUrls.get(url), "|", url, "|", r.why);
}

console.log(`\nLive check: ${good} valid, ${bad.length} invalid of ${urls.length}`);

if (prune && bad.length) {
  const drop = new Set(bad);
  for (const paper of cfg.papers) {
    if (!paper.fs) continue;
    paper.fs = paper.fs.filter(entry => !drop.has(typeof entry === "string" ? entry : entry.u));
    if (!paper.fs.length) delete paper.fs;
  }
  fs.writeFileSync(FILE, JSON.stringify(cfg, null, 1) + "\n");
  console.log(`Pruned ${bad.length} invalid feed URLs from ${FILE}.`);
}

if (strict && bad.length) process.exit(1);
