// Checks the live API: public endpoints, paging, filters, and that the internal
// endpoints refuse anyone who is not this repository's workflow.
// Run inside GitHub Actions (or set API_URL / API_TOKEN for local testing).

import { api } from "./lib/api.mjs";

const BASE = (process.env.API_URL || "https://allin1news-api.sarkersayed-official.workers.dev").replace(/\/$/, "");
const SITE = "https://allin1news.pages.dev";
let failures = 0;
const check = (ok, name, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
};
async function get(path, init) {
  const res = await fetch(BASE + path, { signal: AbortSignal.timeout(30000), ...init });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, body, text };
}

const health = await get("/api/health");
check(health.status === 200 && health.body?.ok, "health", JSON.stringify(health.body));

const first = await get("/api/news?scope=bd&limit=20");
check(first.status === 200 && first.body.items.length === 20, "news list from D1", `${first.body?.items?.length} items`);
check(first.headers.get("access-control-allow-origin") === SITE, "CORS limited to the website");
const second = await get(`/api/news?scope=bd&limit=20&cursor=${first.body.cursor}`);
const ids = new Set([...first.body.items, ...second.body.items].map(i => i.id));
check(second.body.items.length === 20 && ids.size === 40, "cursor pagination without repeats");
check(first.body.items.every((i, n, a) => !n || a[n - 1].id > i.id), "newest first");

const cat = await get("/api/news/category/sports?scope=bd&limit=10");
check(cat.status === 200 && cat.body.items.length && cat.body.items.every(i => i.c === "sports" && i.o === "bd"), "category filter", `${cat.body?.count}`);
const publisher = first.body.items[0].s;
const byPub = await get(`/api/news/publisher/${encodeURIComponent(publisher)}?limit=10`);
check(byPub.status === 200 && byPub.body.items.length && byPub.body.items.every(i => i.s === publisher), "publisher filter", publisher);
const word = first.body.items[0].t.split(/\s+/).find(w => w.length > 3) || first.body.items[0].t.slice(0, 4);
const search = await get(`/api/news/search?q=${encodeURIComponent(word)}&limit=10`);
check(search.status === 200 && search.body.items.length > 0, "search", `${search.body?.count} for "${word}"`);
const latest = await get("/api/news/latest?limit=5");
check(latest.status === 200 && latest.body.items.length === 5, "latest");
const one = await get(`/api/news/${first.body.items[0].id}`);
check(one.status === 200 && one.body.l === first.body.items[0].l, "single story");
const home = await get("/api/news/home?scope=bd");
check(home.status === 200 && home.body.items.length > 0 && home.body.snapshot?.counts?.day?.all > 0, "home snapshot",
  `items ${home.body?.items?.length}, day count ${home.body?.snapshot?.counts?.day?.all}, trending ${home.body?.snapshot?.trending?.length}`);
const pubs = await get("/api/publishers");
check(pubs.status === 200 && pubs.body.publishers.length >= 400, "publisher directory", `${pubs.body?.publishers?.length}`);
check(!/"feed"|authorization|token/i.test(pubs.text), "public directory exposes no internal fields");
const cached = await get("/api/news?scope=bd&limit=20");
console.log(`INFO  cache-control: ${cached.headers.get("cache-control")}; cf-cache-status: ${cached.headers.get("cf-cache-status")}`);

check((await get("/api/news?category=nope")).status === 400, "bad input rejected");
check((await get("/api/news/search?q=" + encodeURIComponent("'; DROP TABLE news;--"))).status === 200, "SQL in search is only text");
check((await get("/api/news?limit=3")).body.items.length === 3, "data intact after injection attempt");

for (const [method, path] of [["GET", "stats"], ["GET", "news/export"], ["GET", "images/tasks"], ["POST", "news/upsert"], ["POST", "news/delete"], ["POST", "images/update"], ["POST", "images/tasks"], ["POST", "maintenance"], ["POST", "state"], ["POST", "publishers"]]) {
  const res = await get(`/api/internal/${path}`, { method, ...(method === "POST" ? { body: "{}" } : {}) });
  check(res.status === 401, `no token: ${method} ${path} refused`, `HTTP ${res.status}`);
}
const junk = await get("/api/internal/stats", { headers: { authorization: "Bearer aaa.bbb.ccc" } });
check(junk.status === 401, "junk token refused");
if (process.env.ACTIONS_ID_TOKEN_REQUEST_URL) {
  // A genuine GitHub token meant for another service must not work either.
  const res = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=someone-else`, {
    headers: { authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` }
  });
  const other = (await res.json()).value;
  check((await get("/api/internal/stats", { headers: { authorization: `Bearer ${other}` } })).status === 401, "real token for another audience refused");
}

const stats = await api("stats");
check(stats.news.total === stats.news.uniqueUrls, "no duplicate stories in D1", `${stats.news.total} stories`);
const row = (await api("news/export?limit=1")).items[0];
const again = await api("news/upsert", { items: [{ id: row.id + 1, u: row.u, l: row.l, t: row.t, s: row.s, c: row.c, o: row.o, r: row.r, g: row.g, d: row.d, k: row.k }] });
const after = await api("stats");
check(after.news.total === stats.news.total, "sending a known story again adds nothing", `changes ${again.changes}`);

// Retention: a test story older than 3 days is inserted and then cleaned away.
const old = Date.now() - 4 * 86400000;
const testId = Math.floor(old / 1000) * 1000000 + 7;
await api("news/upsert", { items: [{ id: testId, u: "https://example.invalid/retention-test", l: "https://example.invalid/retention-test", t: "Retention test", s: "Retention test", c: "national", o: "intl", r: "global", g: "en", d: old }] });
const before = await get(`/api/news/${testId}?check=1`);
const cleaned = await api("maintenance", {});
const gone = await get(`/api/news/${testId}?check=2`);
check(before.status === 200 && gone.status === 404 && cleaned.expiredStories >= 1, "retention removes stories older than 3 days", `${cleaned.expiredStories} removed`);
console.log("STATS " + JSON.stringify(after));

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
