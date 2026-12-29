// Validates docs/data/news.json after a fetch run.
import fs from "node:fs";

const file = process.env.OUT_FILE || "docs/data/news.json";
const MIN_PUBLISHERS = Number(process.env.MIN_PUBLISHERS || 15);
const MIN_STORIES = Number(process.env.MIN_STORIES || 50);

if (!fs.existsSync(file)) throw new Error(`${file} was not generated.`);

const data = JSON.parse(fs.readFileSync(file, "utf8"));
const olderFile = process.env.OUT_OLDER_FILE || file.replace(/news\.json$/, "news-3d.json");
if (!fs.existsSync(olderFile)) throw new Error(`${olderFile} was not generated.`);
const older = JSON.parse(fs.readFileSync(olderFile, "utf8"));
if (!older || !Array.isArray(older.items)) throw new Error("Invalid older news items array.");
data.items = [...data.items, ...older.items];

if (!data || !Array.isArray(data.items)) throw new Error("Invalid news items array.");
if (!Array.isArray(data.sources)) throw new Error("Invalid news sources array.");

const active = data.sources.filter(s => s.ok === true);
const links = new Set(data.items.map(i => i.l));
const represented = new Set(data.items.map(i => i.s));

if (active.length < MIN_PUBLISHERS) {
  throw new Error(`Only ${active.length} active publishers. Minimum required: ${MIN_PUBLISHERS}.`);
}
if (links.size < MIN_STORIES) {
  throw new Error(`Only ${links.size} unique stories. Minimum required: ${MIN_STORIES}.`);
}

const COUNTRIES = new Set(["bd", "in", "pk", "intl"]);

for (const item of data.items) {
  if (!item.t || !item.l || !item.s || !Number.isFinite(Number(item.d))) {
    throw new Error(`A news item has invalid required fields: ${JSON.stringify(item).slice(0, 160)}`);
  }
  if (!COUNTRIES.has(item.o)) throw new Error(`Item has no valid country: ${item.l}`);
  if (!item.r) throw new Error(`Item has no region: ${item.l}`);
  if (item.imageUrl && (item.imagePermitted !== true || !String(item.imageUrl).startsWith("https://"))) {
    throw new Error(`Item has an unsafe or unapproved image: ${item.l}`);
  }

  let url;
  try {
    url = new URL(item.l);
  } catch {
    throw new Error(`Invalid news URL: ${item.l}`);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`Unsupported news URL: ${item.l}`);
  }
}

console.log(`Validated ${data.items.length} stories (${links.size} unique links).`);
console.log(`Active publishers: ${active.length}/${data.sources.length}`);
console.log(`Publishers represented in news: ${represented.size}`);
console.log("By country:", JSON.stringify(data.summary?.itemsByCountry || {}));
