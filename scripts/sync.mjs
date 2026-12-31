// Moves collected news between the runner and D1 (through the API Worker).
//
//   node scripts/sync.mjs pull <dir>     D1 -> <dir>/news.json, news-3d.json (collector input)
//   node scripts/fetch.mjs               collects and merges (OUT_FILE=<dir>/news.json)
//   node scripts/sync.mjs push <dir>     writes only what changed back to D1
//   node scripts/sync.mjs migrate <dir>  one-time import of docs/data/*.json; safe to repeat
//
// Nothing here commits to Git, so routine updates never redeploy the website.

import fs from "node:fs";
import path from "node:path";
import { api } from "./lib/api.mjs";
import { canonicalUrl, normTitle, hostOf, onSite, checkPictures } from "./lib/web.mjs";

const DAY = 86400000;
const KEEP_MS = 3 * DAY;
const BATCH = 200;
// D1 Free allows 100,000 written rows a day; one new story costs four.
const NEW_PER_RUN = Number(process.env.NEW_PER_RUN || 2000);
const INTERVAL_MIN = Number(process.env.INTERVAL_MIN || 30);
// Most records one archive import run may walk through.
const MIGRATE_MAX = Number(process.env.MIGRATE_MAX || 4000);
// Share of each run's new stories that arrive with a photo. The rest keeps
// publishers without pictures (mostly Google News links) visible.
const PHOTO_SHARE = Number(process.env.PHOTO_SHARE || 0.92);
// Written rows left aside for overhead, photo work and the archive import.
const RESERVE = 10000;
const ARCHIVE_RESERVE = 10000;
const isGoogle = url => /^https?:\/\/news\.google\./.test(url);
const SECTION_CARDS = 12; // "first visible" stories of each country and category

const SCOPES = ["bd", "in", "pk", "intl", "region:all", "region:south-asia", "region:asia-pacific", "region:middle-east", "region:europe", "region:africa", "region:americas"];

const cfg = JSON.parse(fs.readFileSync(process.env.FEEDS_FILE || "feeds.json", "utf8"));
const papers = new Map(cfg.papers.map(p => [p.n, p]));
const imagesAllowed = paper => !!paper && paper.img !== false && (cfg.images === "feed" || paper.img === true);

const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const inScope = (i, scope) =>
  scope === "region:all" ? !!i.r && i.r !== "global" : scope.startsWith("region:") ? i.r === scope.slice(7) : i.o === scope;

/* ----------------------------------------------------------------- pull */

async function exportRows() {
  const rows = [];
  let cursor = "";
  do {
    const page = await api(`news/export?limit=1000${cursor ? `&before=${cursor}` : ""}`);
    rows.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return rows;
}

const toItem = row => ({
  t: row.t, l: row.l, s: row.s, c: row.c, d: row.d, o: row.o, r: row.r, g: row.g,
  ...(row.img ? { imageUrl: row.img, imagePermitted: true, ...(row.icr ? { imageCredit: row.icr } : {}) } : {})
});

async function pull(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const rows = await exportRows();
  const { publishers } = await api("publishers");
  const recent = [], older = [];
  for (const row of rows) (Date.now() - row.d < DAY ? recent : older).push(toItem(row));
  fs.writeFileSync(path.join(dir, "news.json"), JSON.stringify({ updated: null, sources: publishers, items: recent }));
  fs.writeFileSync(path.join(dir, "news-3d.json"), JSON.stringify({ items: older }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(rows));
  console.log(`Pulled ${rows.length} stories and ${publishers.length} publishers from D1`);
}

/* ----------------------------------------------------------------- push */

// How many new stories this run may add: what is left of today's write budget,
// shared between the collections still to come today (UTC).
async function allowance(status) {
  const { metadata, writeBudget } = status;
  const now = new Date();
  const used = Number(metadata[`writes:${now.toISOString().slice(0, 10)}`] || 0);
  const runsLeft = Math.floor((1440 - now.getUTCHours() * 60 - now.getUTCMinutes()) / INTERVAL_MIN) + 1;
  const reserve = RESERVE + (metadata.migrate_done ? 0 : ARCHIVE_RESERVE);
  const share = Math.floor((writeBudget - used - reserve) / runsLeft / 5);
  return Math.max(100, Math.min(NEW_PER_RUN, share));
}

function idFor(url, published) {
  let hash = 2166136261;
  for (let i = 0; i < url.length; i++) hash = Math.imul(hash ^ url.charCodeAt(i), 16777619);
  return Math.floor(published / 1000) * 1000000 + ((hash >>> 0) % 1000000);
}

// Newest first, but one publisher at a time so busy sites cannot take the whole budget.
function fairPick(list, limit) {
  const queues = new Map();
  for (const item of list) (queues.get(item.s) || queues.set(item.s, []).get(item.s)).push(item);
  const picked = [];
  for (let round = 0; picked.length < limit; round++) {
    let any = false;
    for (const queue of queues.values()) {
      if (round < queue.length && picked.length < limit) {
        picked.push(queue[round]);
        any = true;
      }
    }
    if (!any) break;
  }
  return picked;
}

// What one run adds, in this order: the stories that fill the first cards of
// every country and category, then other stories with photos, then a small share
// without. Stories without a photo stay waiting and are not lost.
function choose(fresh, limit) {
  // Places kept for stories without a photo, even when the run is small.
  const kept = Math.min(fresh.filter(i => !i.img).length, Math.max(3, Math.floor(limit * (1 - PHOTO_SHARE))));
  const forPhotos = limit - kept;
  const sections = new Map();
  const first = [];
  for (const item of fresh) {
    if (!item.img || Date.now() - item.d >= DAY) continue;
    let top = false;
    for (const key of [`${item.o}|all`, `${item.o}|${item.c}`]) {
      const rank = sections.get(key) || 0;
      sections.set(key, rank + 1);
      if (rank < SECTION_CARDS) top = true;
    }
    if (top && first.length < forPhotos) first.push(item);
  }
  const taken = new Set(first);
  const pictured = fairPick(fresh.filter(i => i.img && !taken.has(i)), forPhotos - first.length);
  const withPhoto = first.length + pictured.length;
  const room = Math.min(limit - withPhoto, Math.max(3, Math.floor(withPhoto * (1 - PHOTO_SHARE) / PHOTO_SHARE)));
  const others = fairPick(fresh.filter(i => !i.img), room);
  return { first, rest: [...pictured, ...others] };
}

const needsPhoto = item => {
  const paper = papers.get(item.s);
  return !item.img && imagesAllowed(paper) && onSite(item.l, hostOf(paper.h || ""));
};

const publicItem = i => ({
  id: i.id, t: i.t, l: i.l, s: i.s, c: i.c, d: i.d, o: i.o, r: i.r, g: i.g, k: i.k,
  ...(i.img ? { imageUrl: i.img, imagePermitted: true, imageCredit: i.icr || undefined } : {})
});

function snapshot(stored, scope) {
  const list = stored.filter(i => inScope(i, scope));
  const counts = { day: { all: 0 }, days3: { all: 0 } };
  for (const i of list) {
    for (const [period, span] of [["day", DAY], ["days3", KEEP_MS]]) {
      if (Date.now() - i.d >= span) continue;
      counts[period].all++;
      counts[period][i.c] = (counts[period][i.c] || 0) + 1;
    }
  }
  const groups = new Map();
  for (const i of list) if (Date.now() - i.d < DAY) (groups.get(i.k) || groups.set(i.k, []).get(i.k)).push(i);
  const ranked = [...groups.values()]
    .map(arr => {
      const onePerPublisher = [...new Map(arr.sort((a, b) => b.d - a.d).map(i => [i.s, i])).values()];
      return { arr: onePerPublisher, size: onePerPublisher.length };
    })
    .filter(g => g.size > 1)
    .sort((a, b) => b.size - a.size || b.arr[0].d - a.arr[0].d);
  // The best stories overall, plus the two best of every category.
  const chosen = new Set(ranked.slice(0, 18));
  const perCategory = {};
  for (const g of ranked) {
    const c = g.arr[0].c;
    if ((perCategory[c] = (perCategory[c] || 0) + 1) <= 2) chosen.add(g);
  }
  const trending = [...chosen].flatMap(g => {
    const top = g.arr.slice(0, 5);
    const photo = g.arr.find(i => i.img);
    if (photo && !top.includes(photo)) top.push(photo);
    return top.map(publicItem);
  });
  return { counts, trending };
}

async function push(dir, migrate) {
  const started = Date.now();
  const out = readJson(path.join(dir, "news.json"));
  const older = readJson(path.join(dir, "news-3d.json"));
  if (!migrate && !out.updated) {
    console.log("The collector kept the previous data (coverage too low). Nothing to write.");
    return;
  }
  const rows = migrate ? await exportRows() : readJson(path.join(dir, "state.json"));
  const old = new Map(rows.map(r => [r.u, r]));
  const status = await api("stats?light=1");

  // Validate and normalise.
  const collected = new Map();
  let invalid = 0, expired = 0, duplicates = 0;
  for (const i of [...out.items, ...older.items]) {
    const d = Number(i.d);
    const l = String(i.l || "");
    const t = String(i.t || "").trim().slice(0, 1000);
    const o = i.o || "bd";
    if (!t || !i.s || !/^https?:\/\//i.test(l) || !Number.isFinite(d) || !["bd", "in", "pk", "intl"].includes(o)) { invalid++; continue; }
    if ((!migrate && d < Date.now() - KEEP_MS) || d > Date.now() + 3600000) { expired++; continue; }
    const u = canonicalUrl(l);
    if (u.length > 2000) { invalid++; continue; }
    if (collected.has(u)) { duplicates++; continue; }
    const img = i.imagePermitted === true && /^https:\/\//.test(i.imageUrl || "") ? i.imageUrl : null;
    collected.set(u, {
      u, l, t, d, o, s: String(i.s), c: i.c || "national", r: i.r || (o === "intl" ? "global" : "south-asia"),
      g: i.g || "en", cluster: i.k, img, icr: img ? i.imageCredit || null : null
    });
  }

  // An article whose address changed (a Google News link replaced by the
  // publisher's own, or a new slug within a few hours) is updated in place.
  // Nothing is deleted and no second copy is added.
  const relink = [];
  if (!migrate) {
    const own = new Map([...collected.values()].filter(i => !old.has(i.u) && !isGoogle(i.u)).map(i => [`${i.s}|${normTitle(i.t)}`, i]));
    for (const row of rows) {
      const match = !collected.has(row.u) && own.get(`${row.s}|${normTitle(row.t)}`);
      if (!match || relink.length >= 300 || !(isGoogle(row.u) || Math.abs(match.d - row.d) < 6 * 3600000)) continue;
      own.delete(`${row.s}|${normTitle(row.t)}`);
      relink.push({ from: row.u, to: match.u, link: match.l });
      old.delete(row.u);
      Object.assign(row, { u: match.u, l: match.l });
      old.set(match.u, row);
    }
  }
  // Pictures that were found dead or generic are not taken again, and a photo
  // taken from the story's own page stays.
  for (const item of collected.values()) {
    const known = old.get(item.u);
    if (["broken", "banner"].includes(known?.is)) item.img = item.icr = null;
    else if (known?.src === "page" && known.img) {
      item.img = known.img;
      item.icr = known.icr || null;
    }
  }

  // Story groups keep the key they already have in D1.
  const keys = new Map();
  for (const item of collected.values()) {
    const known = old.get(item.u)?.k;
    if (known && item.cluster !== undefined && !keys.has(item.cluster)) keys.set(item.cluster, known);
  }
  // Two different stories can never share an id (same second, same hash).
  const used = new Set(rows.map(r => r.id));
  for (const item of collected.values()) {
    const known = old.get(item.u);
    item.id = known ? known.id : idFor(item.u, item.d);
    if (!known) {
      while (used.has(item.id)) item.id++;
      used.add(item.id);
    }
    if (item.cluster === undefined) item.k = known?.k || String(item.id);
    else {
      if (!keys.has(item.cluster)) keys.set(item.cluster, String(item.id));
      item.k = known?.k || keys.get(item.cluster);
    }
  }

  const all = [...collected.values()].sort((a, b) => b.d - a.d);
  const fresh = all.filter(i => !old.has(i.u));
  let chosen, homepage = 0, cursor = 0, total = 0, unopened = 0;
  if (migrate) {
    // The archive import walks the JSON records newest first, using only write
    // capacity the day's news did not need, and remembers where it stopped.
    const used = Number(status.metadata[`writes:${new Date().toISOString().slice(0, 10)}`] || 0);
    const room = Math.max(0, Math.min(MIGRATE_MAX, Math.floor((status.writeBudget - used - 3000) / 5)));
    total = all.length;
    cursor = Math.min(total, Number(status.metadata.migrate_cursor || 0));
    chosen = [];
    const titles = new Set(rows.map(r => `${r.s}|${normTitle(r.t)}`));
    while (cursor < total && chosen.length < room) {
      const item = all[cursor++];
      if (!old.has(item.u) && !titles.has(`${item.s}|${normTitle(item.t)}`)) chosen.push(item);
    }
  } else {
    const picked = choose(fresh, await allowance(status));
    homepage = picked.first.length;
    chosen = [...picked.first, ...picked.rest.sort((a, b) => b.d - a.d)];
    // New and replaced pictures must open before they are saved.
    const replaced = all.filter(i => i.img && old.has(i.u) && i.img !== old.get(i.u).img);
    const incoming = [...chosen, ...replaced].filter(i => i.img);
    const seen = await checkPictures(incoming.map(i => i.img), { budgetMs: 90000 });
    for (const item of incoming) {
      if (item.img && seen.get(item.img) === "broken") {
        item.img = item.icr = null;
        unopened++;
      }
    }
  }
  const changed = migrate ? [] : all.filter(i => {
    const o = old.get(i.u);
    return o && (o.t !== i.t || o.c !== i.c || o.o !== i.o || o.r !== i.r || (i.img && i.img !== o.img));
  });
  const clear = migrate ? [] : all.filter(i => old.get(i.u)?.img && !i.img).map(i => i.u);

  const payload = i => ({
    id: i.id, u: i.u, l: i.l, t: i.t, s: i.s, c: i.c, o: i.o, r: i.r, g: i.g, d: i.d, k: i.k,
    ...(i.img ? { img: i.img, icr: i.icr, isrc: "feed" } : needsPhoto(i) ? { need: 1 } : {})
  });

  // Publisher health. Saved before the stories so they can be linked to their
  // publisher. The migration only fills an empty table.
  // Every six hours is enough, which saves several thousand written rows a day.
  if (!migrate && Date.now() - Date.parse(status.metadata.last_publishers || 0) > 6 * 3600000 || !status.metadata.last_publishers && !migrate) {
    const sources = new Map((out.sources || []).map(s => [s.n, s]));
    const list = cfg.papers.map(p => {
      const s = sources.get(p.n) || {};
      return {
        n: p.n, domain: hostOf(p.h || ""), h: p.h, o: p.o, r: p.r, g: p.g, category: "news",
        feed: s.feed || p.fs?.[0]?.u || p.f || "", feedType: s.feedType || null,
        feedCount: Array.isArray(p.fs) ? p.fs.length : p.f ? 1 : 0,
        state: s.state || null, error: s.error || null, itemCount: s.itemCount || 0, fails: s.fails || 0, lastOk: s.lastOk || null
      };
    });
    await api("publishers", { publishers: list });
    await api("state", { meta: { last_publishers: new Date().toISOString() }, logs: [] });
  }

  let written = 0, sent = 0, deferred = false;
  const upsert = async body => {
    const result = await api("news/upsert", body);
    if (result.deferred) deferred = true;
    else written += result.rows;
    return !result.deferred;
  };
  if (relink.length) await upsert({ relink });

  const stored = new Map(rows.map(r => [r.u, r]));
  const queue = [...chosen, ...changed];
  for (let at = 0; at < queue.length; at += BATCH) {
    const batch = queue.slice(at, at + BATCH);
    if (!(await upsert({ items: batch.map(payload) }))) break;
    for (const i of batch) stored.set(i.u, i);
    sent += batch.length;
  }
  for (let at = 0; at < clear.length && !deferred; at += BATCH) await upsert({ clear: clear.slice(at, at + BATCH) });
  for (const u of clear) if (stored.has(u)) stored.set(u, { ...stored.get(u), img: null });

  // Photo queue: 1 = first visible cards (round-robin over sections by rank),
  // 2 = other new stories, 3 = older stories. Newest first inside each.
  const live = [...stored.values()].filter(i => i.d > Date.now() - KEEP_MS).sort((a, b) => b.d - a.d);
  const tasks = new Map();
  const sections = new Map();
  for (const i of live) {
    if (Date.now() - i.d >= DAY || !["bd", "in", "pk", "intl"].includes(i.o)) continue;
    for (const key of [`${i.o}|all`, `${i.o}|${i.c}`]) {
      const rank = sections.get(key) || 0;
      sections.set(key, rank + 1);
      if (rank < SECTION_CARDS && needsPhoto(i) && (!tasks.has(i.u) || tasks.get(i.u).n > rank)) tasks.set(i.u, { u: i.u, p: 1, n: rank });
    }
  }
  const backlog = chosen.filter(i => stored.has(i.u) && needsPhoto(i) && !tasks.has(i.u));
  for (const i of migrate ? backlog.slice(0, 500) : backlog) tasks.set(i.u, { u: i.u, p: Date.now() - i.d < DAY ? 2 : 3, n: 0 });
  const taskList = [...tasks.values()];
  for (let at = 0; at < taskList.length && !deferred; at += BATCH) await upsert({ tasks: taskList.slice(at, at + BATCH) });

  const meta = {};
  const coverage = list => {
    const withPhoto = list.filter(i => i.img).length;
    return { stories: list.length, withPhoto, percent: list.length ? Math.round(withPhoto / list.length * 1000) / 10 : 0 };
  };
  if (migrate) {
    // The archive import must not change what the homepage shows.
    meta.last_migration = new Date().toISOString();
    if (!deferred) {
      meta.migrate_cursor = String(cursor);
      if (cursor >= total) meta.migrate_done = new Date().toISOString();
    }
  } else {
    for (const scope of SCOPES) meta[`home:${scope}`] = snapshot(live, scope);
    meta.photo_publishers = [...new Set(live.filter(i => i.img).map(i => i.s))].sort();
    meta.last_collection = new Date().toISOString();
  }
  const report = {
    mode: migrate ? "migrate" : "collect",
    sourceRecords: out.items.length + (older.items || []).length,
    validUnique: collected.size, invalid, expired, duplicates,
    alreadyInD1: collected.size - fresh.length,
    new: fresh.length, inserted: Math.min(sent, chosen.length), heldBack: fresh.length - Math.min(sent, chosen.length),
    updated: changed.length, imagesCleared: clear.length, relinked: relink.length,
    ...(migrate ? { archiveCursor: cursor, archiveTotal: total } : {
      homepageFirst: homepage,
      newWithPhoto: chosen.filter(i => i.img).length,
      waitingWithPhoto: fresh.filter(i => i.img).length - chosen.filter(i => i.img).length,
      photosThatDidNotOpen: unopened,
      coverage3Days: coverage(live),
      coverage24Hours: coverage(live.filter(i => Date.now() - i.d < DAY))
    }),
    photoTasks: taskList.length, rowsWritten: written, writeBudgetReached: deferred,
    seconds: Math.round((Date.now() - started) / 1000)
  };
  await api("state", { meta, logs: [{ source: "collector", level: deferred ? "warn" : "info", message: report.mode, data: JSON.stringify(report) }] });
  report.retention = await api("maintenance", {});

  console.log(JSON.stringify(report, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### D1 ${report.mode} report\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`);
  }
  if (migrate && chosen.length && !sent && !deferred) throw new Error("Migration inserted nothing");
}

const [command, dir] = process.argv.slice(2);
if (command === "pull") await pull(dir);
else if (command === "push") await push(dir, false);
else if (command === "migrate") await push(dir || "docs/data", true);
else {
  console.error("usage: node scripts/sync.mjs pull|push|migrate <dir>");
  process.exit(1);
}
