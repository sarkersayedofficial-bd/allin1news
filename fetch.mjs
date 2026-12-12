import fs from "node:fs";
const OUT = "docs/data/news.json", WEEK = 7 * 864e5, UA = "Mozilla/5.0 (compatible; SobPatrikaBot/1.0)";
const cfg = JSON.parse(fs.readFileSync("feeds.json", "utf8"));
const dec = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const tag = (x, n) => { const m = x.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i")); return m ? dec(m[1]) : ""; };
const RULES = [
  ["entertainment", /entertain|showbiz|cinema|movie|celebrit|dhallywood|বিনোদন/i],
  ["sports", /sport|cricket|football|খেলা/i],
  ["politics", /politic|রাজনীতি/i],
  ["business", /business|econom|market|অর্থনীতি|বাণিজ্য/i],
  ["world", /international|world|আন্তর্জাতিক|বিশ্ব/i],
  ["tech", /tech|science|প্রযুক্তি|বিজ্ঞান/i]];
const catOf = (u, d) => { let p = u; try { p = decodeURIComponent(new URL(u).pathname); } catch {} return (RULES.find(([, r]) => r.test(p)) || [])[0] || d || "national"; };

async function grab(p) {
  const r = await fetch(p.f, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const x = await r.text();
  return (x.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || []).slice(0, 60).map(b => {
    const l = tag(b, "link") || (b.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || "";
    const t = tag(b, "title");
    const d = Date.parse(tag(b, "pubDate") || tag(b, "published") || tag(b, "updated") || tag(b, "dc:date")) || Date.now();
    return l && t ? { t, l, s: p.n, c: catOf(l, p.c), d } : null;
  }).filter(Boolean);
}

const old = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")).items : [];
const map = new Map(old.map(i => [i.l, i]));
const live = cfg.papers.filter(p => p.f);
const res = await Promise.allSettled(live.map(grab));
res.forEach((r, i) => {
  const p = live[i];
  if (r.status === "fulfilled") {
    console.log("OK  ", p.n, r.value.length);
    r.value.forEach(x => { const o = map.get(x.l); map.set(x.l, { ...x, d: o ? o.d : x.d }); });
  } else console.log("FAIL", p.n, p.f, String(r.reason));
});

const now = Date.now();
const items = [...map.values()].filter(i => i.d >= now - WEEK && i.d <= now + 36e5).sort((a, b) => b.d - a.d);
// একই খবর কয়টা পত্রিকায় গেছে: শিরোনামের শব্দ মিলিয়ে গুচ্ছ বানানো
const tok = t => new Set(t.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").split(/\s+/).filter(w => w.length > 2));
const reps = [];
items.forEach(i => {
  const a = tok(i.t); let best = -1, bs = 0;
  reps.forEach((r, j) => { let n = 0; a.forEach(w => r.has(w) && n++); const s = n / (a.size + r.size - n || 1); if (n >= 3 && s > bs) { bs = s; best = j; } });
  if (bs >= 0.34) i.k = best; else { i.k = reps.length; reps.push(a); }
});
const seen = new Set();
const sources = cfg.papers.filter(p => !seen.has(p.n) && seen.add(p.n)).map(p => ({ n: p.n, h: p.h }));
fs.mkdirSync("docs/data", { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ updated: new Date().toISOString(), sources, items }));
console.log("মোট খবর:", items.length);
