// AllIn1News API: public read-only news endpoints and authenticated internal
// endpoints, backed by the D1 database bound as DB. JSON is built inside SQLite
// (json_group_array / json_each) so the Worker spends very little CPU.

const DAY = 86400000;
const KEEP_MS = 3 * DAY;
const SCOPES = ["bd", "in", "pk", "intl"];
const REGIONS = ["south-asia", "asia-pacific", "middle-east", "europe", "africa", "americas"];
const CATEGORIES = ["national", "politics", "business", "jobs", "education", "health", "crime", "world", "expat", "sports", "entertainment", "tech", "religion", "lifestyle", "opinion", "weather"];

const ITEM_JSON =
  "json_object('id',id,'t',title,'l',link,'s',publisher_name,'c',category,'d',published_at,'o',country,'r',region,'g',language,'k',group_key," +
  "'imageUrl',CASE WHEN image_permission_status='permitted' THEN image_url END," +
  "'imagePermitted',CASE WHEN image_permission_status='permitted' AND image_url IS NOT NULL THEN json('true') END," +
  "'imageCredit',CASE WHEN image_permission_status='permitted' THEN image_credit END)";

const idFloor = ms => Math.floor(ms / 1000) * 1000000;

/* ------------------------------------------------------------- responses */

function reply(env, body, status, cache) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: status || 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": env.ALLOW_ORIGIN,
      "x-content-type-options": "nosniff",
      "cache-control": cache ? "public, max-age=" + cache : "no-store"
    }
  });
}

/* ------------------------------------------- GitHub Actions OIDC tokens */

let jwks = null;
let jwksAt = 0;

const b64 = text => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const b64json = text => JSON.parse(new TextDecoder().decode(b64(text)));

async function authorized(request, env) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer /i, "");
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const header = b64json(parts[0]);
    const claims = b64json(parts[1]);
    const now = Date.now() / 1000;
    if (header.alg !== "RS256" || claims.iss !== "https://token.actions.githubusercontent.com") return false;
    if (claims.aud !== "allin1news-api" || claims.exp < now || claims.nbf > now + 60) return false;
    if (claims.repository !== env.GITHUB_REPO || claims.ref !== "refs/heads/main") return false;
    if (!jwks || Date.now() - jwksAt > 3600000) {
      const res = await fetch("https://token.actions.githubusercontent.com/.well-known/jwks");
      if (!res.ok) return false;
      jwks = (await res.json()).keys;
      jwksAt = Date.now();
    }
    const jwk = jwks.find(k => k.kid === header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  } catch {
    return false;
  }
}

/* ------------------------------------------------------- write budget */

const today = () => "writes:" + new Date().toISOString().slice(0, 10);

async function written(env) {
  const row = await env.DB.prepare("SELECT value FROM app_metadata WHERE key=?1").bind(today()).first();
  return Number(row?.value || 0);
}

async function write(env, statements) {
  const results = await env.DB.batch(statements);
  const rows = results.reduce((n, r) => n + (r.meta?.rows_written || 0), 0);
  if (rows) {
    await env.DB.prepare("INSERT INTO app_metadata VALUES (?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+?2, updated_at=?3")
      .bind(today(), rows + 1, Date.now()).run();
  }
  return { results, rows };
}

const setMeta = (env, key, value) =>
  env.DB.prepare("INSERT INTO app_metadata VALUES (?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=?2, updated_at=?3").bind(key, value, Date.now());

/* ------------------------------------------------------ public reads */

async function listNews(env, params) {
  const where = [];
  const binds = [];
  const add = (sql, ...values) => { where.push(sql); binds.push(...values); };

  const category = params.get("category") || "all";
  if (category !== "all" && !CATEGORIES.includes(category)) return null;
  const scope = params.get("scope") || "all";
  if (SCOPES.includes(scope)) add(category === "all" ? "+country=?" : "country=?", scope);
  else if (scope === "region:all") add("region<>'global'");
  else if (REGIONS.includes(scope.slice(7)) && scope.startsWith("region:")) add("region=?", scope.slice(7));
  else if (scope !== "all") return null;
  if (category !== "all") add("category=?", category);

  const language = params.get("lang");
  if (language) {
    if (!/^[a-z]{2,3}$/.test(language)) return null;
    add(language === "en" ? "language=?" : "language<>'en' AND language=?", language);
  }

  const publisher = (params.get("publisher") || "").slice(0, 120);
  if (publisher) {
    const row = await env.DB.prepare("SELECT id FROM publishers WHERE name=?1").bind(publisher).first();
    // Stories imported before the publisher table was filled have no publisher_id.
    if (row) add("(publisher_id=? OR (publisher_id IS NULL AND publisher_name=?))", row.id, publisher);
    else add("publisher_name=?", publisher);
  }

  const q = (params.get("q") || "").trim().toLowerCase().slice(0, 80);
  if (q) add("(instr(lower(title),?)>0 OR instr(lower(publisher_name),?)>0)", q, q);

  const period = params.get("period") === "day" ? DAY : KEEP_MS;
  add("id>=?", idFloor(Date.now() - period));

  const sort = params.get("sort") || "newest";
  const limit = Math.min(200, Math.max(1, parseInt(params.get("limit"), 10) || 35));
  const cursor = params.get("cursor") || "";
  let order = "id DESC";
  if (sort === "oldest") {
    order = "id ASC";
    if (cursor) add("id>?", Number(cursor) || 0);
  } else if (sort === "source") {
    order = "publisher_name ASC, id DESC";
    const cut = cursor.lastIndexOf("|");
    if (cut > 0) {
      const name = cursor.slice(0, cut);
      add("(publisher_name>? OR (publisher_name=? AND id<?))", name, name, Number(cursor.slice(cut + 1)) || 0);
    }
  } else if (sort === "newest") {
    if (cursor) add("id<?", Number(cursor) || 0);
  } else return null;

  const sql = "SELECT * FROM news WHERE " + where.join(" AND ") + " ORDER BY " + order + " LIMIT " + limit;
  const rows = await env.DB.prepare(
    "SELECT json_group_array(" + ITEM_JSON + ") AS items, COUNT(*) AS n, " +
    "(SELECT " + (sort === "source" ? "publisher_name || '|' || id" : "id") + " FROM (" + sql + ") ORDER BY " +
    (sort === "source" ? "publisher_name DESC, id ASC" : sort === "oldest" ? "id DESC" : "id ASC") + " LIMIT 1) AS last " +
    "FROM (" + sql + ")"
  ).bind(...binds, ...binds).first();
  return {
    items: rows.items,
    count: rows.n,
    cursor: rows.n === limit && rows.last != null ? String(rows.last) : null
  };
}

const listBody = (list, extra) =>
  "{" + (extra || "") + '"count":' + list.count + ',"cursor":' + JSON.stringify(list.cursor) + ',"items":' + list.items + "}";

async function home(env, params) {
  const scope = params.get("scope") || "bd";
  const valid = SCOPES.includes(scope) || scope === "region:all" || (scope.startsWith("region:") && REGIONS.includes(scope.slice(7)));
  if (!valid) return null;
  const list = await listNews(env, new URLSearchParams({ scope, period: "day", limit: "150" }));
  const meta = await env.DB.prepare("SELECT key, value FROM app_metadata WHERE key IN (?1,'last_collection')").bind("home:" + scope).all();
  const values = Object.fromEntries(meta.results.map(r => [r.key, r.value]));
  return listBody(list,
    '"updated":' + JSON.stringify(values.last_collection || null) +
    ',"snapshot":' + (values["home:" + scope] || "null") + ",");
}

async function publishers(env, internal) {
  // The feed address and failure count are only needed by the collector.
  const extra = internal ? ",'feed',feed_url,'fails',fails" : "";
  const row = await env.DB.prepare(
    "SELECT json_group_array(json_object('n',name,'h',home_url,'o',country,'g',language,'r',region,'feedType',feed_type,'state',status,'itemCount',item_count,'lastOk',last_ok,'error',health_status" + extra + ")) AS list FROM publishers"
  ).first();
  return '{"publishers":' + row.list + "}";
}

async function health(env) {
  const res = await env.DB.prepare("SELECT value FROM app_metadata WHERE key='last_collection'").all();
  const row = res.results[0];
  const age = row ? Math.round((Date.now() - Date.parse(row.value)) / 60000) : null;
  // Collection runs every 30 minutes; two hours without one means something is wrong.
  return { ok: true, database: "ok", lastCollection: row?.value || null, ageMinutes: age, stale: age === null || age > 120, databaseBytes: res.meta.size_after };
}

async function publicRoute(env, url) {
  const path = url.pathname.replace(/\/+$/, "");
  const params = url.searchParams;
  if (path === "/api/health") return reply(env, await health(env), 200, 60);
  if (path === "/api/publishers") return reply(env, await publishers(env), 200, 600);
  if (path === "/api/news/home") {
    const body = await home(env, params);
    return body ? reply(env, body, 200, 120) : reply(env, { error: "bad request" }, 400);
  }
  const single = path.match(/^\/api\/news\/(\d{1,18})$/);
  if (single) {
    const row = await env.DB.prepare("SELECT " + ITEM_JSON + " AS item FROM news WHERE id=?1").bind(Number(single[1])).first();
    return row ? reply(env, row.item, 200, 300) : reply(env, { error: "not found" }, 404, 60);
  }
  let match;
  if ((match = path.match(/^\/api\/news\/category\/([a-z-]+)$/))) params.set("category", match[1]);
  else if ((match = path.match(/^\/api\/news\/publisher\/([^/]+)$/))) params.set("publisher", decodeURIComponent(match[1]));
  else if (path === "/api/news/search") { if (!params.get("q")) return reply(env, { error: "q is required" }, 400); }
  else if (path !== "/api/news" && path !== "/api/news/latest") return reply(env, { error: "not found" }, 404);
  const list = await listNews(env, params);
  return list ? reply(env, listBody(list), 200, params.get("q") ? 300 : 120) : reply(env, { error: "bad request" }, 400);
}

/* ----------------------------------------------------- internal: news */

const KEEP_OR = (old, next) =>
  "CASE WHEN excluded.image_url IS NULL OR news.image_status IN ('broken','banner') OR news.image_source='page' THEN " + old + " ELSE " + next + " END";

const INSERT_NEWS =
  "INSERT INTO news (id,canonical_url,title,link,publisher_id,publisher_name,category,country,region,language,published_at,collected_at,updated_at,image_url,image_source,image_credit,image_permission_status,image_status,group_key) " +
  "SELECT j.value->>'$.id', j.value->>'$.u', j.value->>'$.t', j.value->>'$.l', p.id, j.value->>'$.s', j.value->>'$.c', j.value->>'$.o', j.value->>'$.r', j.value->>'$.g', j.value->>'$.d', ?2, ?2, " +
  "j.value->>'$.img', j.value->>'$.isrc', j.value->>'$.icr', CASE WHEN j.value->>'$.img' IS NULL THEN 'none' ELSE 'permitted' END, " +
  "CASE WHEN j.value->>'$.img' IS NOT NULL THEN 'ok' WHEN j.value->>'$.need'=1 THEN 'needed' ELSE 'none' END, j.value->>'$.k' " +
  "FROM json_each(?1,'$.items') j LEFT JOIN publishers p ON p.name=j.value->>'$.s' " +
  "WHERE length(j.value->>'$.u') BETWEEN 10 AND 2000 AND j.value->>'$.u' LIKE 'http%' AND j.value->>'$.l' LIKE 'http%' AND length(j.value->>'$.t') BETWEEN 1 AND 1000 " +
  "AND j.value->>'$.o' IN ('bd','in','pk','intl') AND j.value->>'$.id'>0 " +
  "AND (j.value->>'$.img' IS NULL OR j.value->>'$.img' LIKE 'https://%') " +
  "ON CONFLICT(canonical_url) DO UPDATE SET title=excluded.title, category=excluded.category, country=excluded.country, region=excluded.region, updated_at=excluded.updated_at, " +
  "image_url=" + KEEP_OR("news.image_url", "excluded.image_url") + ", " +
  "image_source=" + KEEP_OR("news.image_source", "excluded.image_source") + ", " +
  "image_credit=" + KEEP_OR("news.image_credit", "excluded.image_credit") + ", " +
  "image_permission_status=" + KEEP_OR("news.image_permission_status", "'permitted'") + ", " +
  "image_status=" + KEEP_OR("news.image_status", "'ok'") + " " +
  "WHERE news.title IS NOT excluded.title OR news.category IS NOT excluded.category OR news.country IS NOT excluded.country OR news.region IS NOT excluded.region " +
  "OR (excluded.image_url IS NOT NULL AND news.image_status NOT IN ('broken','banner') AND news.image_source IS NOT 'page' AND news.image_url IS NOT excluded.image_url) " +
  "ON CONFLICT DO NOTHING";

const CLEAR_IMAGES =
  "UPDATE news SET image_url=NULL, image_source=NULL, image_credit=NULL, image_permission_status='revoked', image_status='none', updated_at=?2 " +
  "WHERE canonical_url IN (SELECT value FROM json_each(?1,'$.clear')) AND image_url IS NOT NULL";

const RELINK =
  "UPDATE news SET canonical_url=r.value->>'$.to', link=r.value->>'$.link', updated_at=?2 FROM json_each(?1,'$.relink') r " +
  "WHERE news.canonical_url=r.value->>'$.from' AND r.value->>'$.to' LIKE 'http%' AND r.value->>'$.link' LIKE 'http%' " +
  "AND NOT EXISTS (SELECT 1 FROM news x WHERE x.canonical_url=r.value->>'$.to')";

const INSERT_TASKS =
  "INSERT INTO image_tasks (news_id,priority,rank,status,attempts,created_at,updated_at) " +
  "SELECT n.id, j.value->>'$.p', j.value->>'$.n', 'pending', 0, ?2, ?2 FROM json_each(?1,'$.tasks') j " +
  "JOIN news n ON n.canonical_url=j.value->>'$.u' LEFT JOIN image_cache c ON c.cache_key=n.canonical_url " +
  "WHERE n.image_url IS NULL AND (c.cache_key IS NULL OR c.expires_at<?2) " +
  "ON CONFLICT(news_id) DO UPDATE SET priority=excluded.priority, rank=excluded.rank, updated_at=excluded.updated_at " +
  "WHERE image_tasks.status='pending' AND excluded.priority<image_tasks.priority";

// A new row costs four written rows (table plus three indexes) on D1.
async function upsert(env, body) {
  const limit = Number(env.WRITE_BUDGET);
  const used = await written(env);
  const counts = await env.DB.prepare(
    "SELECT json_array_length(?1,'$.items') AS items, json_array_length(?1,'$.tasks') AS tasks, json_array_length(?1,'$.clear') AS clear, json_array_length(?1,'$.relink') AS relink"
  ).bind(body).first();
  if (used + (counts.items || 0) * 4 + (counts.tasks || 0) * 2 > limit) return { deferred: true, used };
  const now = Date.now();
  const statements = [];
  if (counts.relink) statements.push(env.DB.prepare(RELINK).bind(body, now));
  if (counts.items) statements.push(env.DB.prepare(INSERT_NEWS).bind(body, now));
  if (counts.clear) statements.push(env.DB.prepare(CLEAR_IMAGES).bind(body, now));
  if (counts.tasks) statements.push(env.DB.prepare(INSERT_TASKS).bind(body, now));
  const { results, rows } = statements.length ? await write(env, statements) : { results: [], rows: 0 };
  return { deferred: false, rows, changes: results.map(r => r.meta.changes), used: used + rows };
}

async function exportNews(env, params) {
  const before = Number(params.get("before")) || Number.MAX_SAFE_INTEGER;
  const limit = Math.min(1500, Math.max(1, Number(params.get("limit")) || 1000));
  const sql = "SELECT * FROM news WHERE id<?1 AND id>=?2 ORDER BY id DESC LIMIT " + limit;
  const row = await env.DB.prepare(
    "SELECT json_group_array(json_object('id',id,'u',canonical_url,'t',title,'l',link,'s',publisher_name,'c',category,'d',published_at,'o',country,'r',region,'g',language,'k',group_key,'img',image_url,'icr',image_credit,'is',image_status,'src',image_source)) AS items, COUNT(*) AS n, MIN(id) AS last FROM (" + sql + ")"
  ).bind(before, idFloor(Date.now() - KEEP_MS)).first();
  return '{"cursor":' + (row.n === limit ? row.last : null) + ',"items":' + row.items + "}";
}

/* ---------------------------------------- internal: publishers, state */

async function savePublishers(env, body) {
  const { rows } = await write(env, [env.DB.prepare(
    "INSERT INTO publishers (name,domain,home_url,feed_url,feed_type,feed_count,country,region,language,category,status,health_status,item_count,fails,last_ok,last_checked_at) " +
    "SELECT value->>'$.n', value->>'$.domain', value->>'$.h', value->>'$.feed', value->>'$.feedType', value->>'$.feedCount', value->>'$.o', value->>'$.r', value->>'$.g', value->>'$.category', value->>'$.state', value->>'$.error', value->>'$.itemCount', value->>'$.fails', value->>'$.lastOk', ?2 " +
    "FROM json_each(?1,'$.publishers') WHERE length(value->>'$.n') BETWEEN 1 AND 200 " +
    "ON CONFLICT(name) DO UPDATE SET domain=excluded.domain, home_url=excluded.home_url, feed_url=excluded.feed_url, feed_type=excluded.feed_type, feed_count=excluded.feed_count, country=excluded.country, region=excluded.region, language=excluded.language, category=excluded.category, status=excluded.status, health_status=excluded.health_status, item_count=excluded.item_count, fails=excluded.fails, last_ok=excluded.last_ok, last_checked_at=excluded.last_checked_at"
  ).bind(body, new Date().toISOString())]);
  return { rows };
}

async function saveState(env, body) {
  const now = Date.now();
  const statements = [
    env.DB.prepare("INSERT INTO app_metadata (key,value,updated_at) SELECT key, value, ?2 FROM json_each(?1,'$.meta') WHERE key NOT LIKE 'writes:%' ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").bind(body, now),
    env.DB.prepare("INSERT INTO system_logs (at,source,level,message,data) SELECT ?2, substr(value->>'$.source',1,40), substr(value->>'$.level',1,10), substr(value->>'$.message',1,500), substr(value->>'$.data',1,4000) FROM json_each(?1,'$.logs')").bind(body, now)
  ];
  const { rows } = await write(env, statements);
  return { rows };
}

/* --------------------------------------------------- internal: images */

async function claimTasks(env, body) {
  const limit = Math.min(100, Math.max(1, Number(JSON.parse(body || "{}").limit) || 40));
  // Photo work stops before it could use up the writes the collector needs.
  if (await written(env) > Number(env.WRITE_BUDGET) - 12000) return '{"tasks":[],"budget":true}';
  const now = Date.now();
  const claim = (where, order, n) => env.DB.prepare(
    "UPDATE image_tasks SET status='processing', last_attempt_at=?1, updated_at=?1 WHERE news_id IN (SELECT news_id FROM image_tasks WHERE " + where + " ORDER BY " + order + " LIMIT " + n + ")"
  );
  const first = await write(env, [
    env.DB.prepare("UPDATE image_tasks SET status='pending' WHERE status='processing' AND updated_at<?1").bind(now - 1800000),
    claim("status='pending'", "priority, rank, news_id DESC", limit).bind(now)
  ]);
  const got = first.results[1].meta.changes;
  if (got < limit) await write(env, [claim("status='failed' AND next_attempt_at<=?1", "priority, rank", limit - got).bind(now)]);
  const row = await env.DB.prepare(
    "SELECT json_group_array(json_object('id',n.id,'u',n.canonical_url,'l',n.link,'s',n.publisher_name,'p',t.priority,'attempts',t.attempts)) AS tasks FROM (SELECT * FROM image_tasks WHERE status='processing' AND last_attempt_at=?1) t JOIN news n ON n.id=t.news_id"
  ).bind(now).first();
  return '{"tasks":' + row.tasks + "}";
}

async function taskSummary(env) {
  const rows = await env.DB.prepare("SELECT status, priority, COUNT(*) AS n FROM image_tasks GROUP BY status, priority ORDER BY status, priority").all();
  return { tasks: rows.results };
}

async function imageResults(env, body) {
  const now = Date.now();
  const R = "json_each(?1,'$.results') r";
  const { rows, results } = await write(env, [
    env.DB.prepare(
      "UPDATE news SET image_url=r.value->>'$.img', image_source='page', image_credit=r.value->>'$.credit', image_permission_status='permitted', image_status='ok', updated_at=?2 " +
      "FROM " + R + " WHERE news.id=r.value->>'$.id' AND r.value->>'$.status'='found' AND r.value->>'$.img' LIKE 'https://%' " +
      "AND NOT EXISTS (SELECT 1 FROM image_cache c WHERE c.cache_key=news.canonical_url AND c.result_status='broken' AND c.image_url=r.value->>'$.img')"
    ).bind(body, now),
    env.DB.prepare(
      "UPDATE news SET image_status='none' FROM " + R + " WHERE news.id=r.value->>'$.id' AND r.value->>'$.status' IN ('none','blocked') AND news.image_status='needed'"
    ).bind(body),
    env.DB.prepare(
      "UPDATE image_tasks SET attempts=attempts+1, updated_at=?2, error_message=substr(r.value->>'$.error',1,200), " +
      "status=CASE WHEN r.value->>'$.status'='found' THEN 'done' WHEN r.value->>'$.status'='retry' AND attempts<2 THEN 'failed' WHEN r.value->>'$.status'='retry' THEN 'exhausted' ELSE r.value->>'$.status' END, " +
      "next_attempt_at=CASE WHEN r.value->>'$.status'='retry' AND attempts<2 THEN ?2 + 3600000*(2<<attempts) END " +
      "FROM " + R + " WHERE image_tasks.news_id=r.value->>'$.id' AND r.value->>'$.status' IN ('found','none','blocked','retry')"
    ).bind(body, now),
    env.DB.prepare(
      "INSERT INTO image_cache (cache_key,image_url,source_url,attribution,permission_status,result_status,last_checked_at,expires_at) " +
      "SELECT n.canonical_url, r.value->>'$.img', n.link, r.value->>'$.credit', CASE WHEN r.value->>'$.status'='found' THEN 'permitted' ELSE 'none' END, r.value->>'$.status', ?2, ?3 " +
      "FROM " + R + " JOIN news n ON n.id=r.value->>'$.id' WHERE r.value->>'$.status' IN ('found','none','blocked') " +
      "ON CONFLICT(cache_key) DO UPDATE SET image_url=excluded.image_url, result_status=excluded.result_status, last_checked_at=excluded.last_checked_at, expires_at=excluded.expires_at " +
      "WHERE image_cache.result_status<>'broken' OR excluded.result_status='found'"
    ).bind(body, now, now + KEEP_MS)
  ]);
  return { rows, found: results[0].meta.changes, tasks: results[2].meta.changes };
}

/* --------------------------------------------- maintenance and stats */

// Stories are never deleted here. Only finished photo tasks, expired lookup
// results and old logs are cleared. Runs at most every six hours.
async function maintenance(env, body) {
  const now = Date.now();
  const floor = idFloor(now - KEEP_MS);
  if (!body?.force) {
    const last = await env.DB.prepare("SELECT updated_at FROM app_metadata WHERE key='last_maintenance'").first();
    if (last && now - last.updated_at < 6 * 3600000) return { skipped: true, rows: 0 };
  }
  const { results, rows } = await write(env, [
    env.DB.prepare("DELETE FROM image_tasks WHERE news_id<?1 AND status IN ('done','none','blocked','exhausted')").bind(floor),
    env.DB.prepare("DELETE FROM image_cache WHERE expires_at<?1").bind(now),
    env.DB.prepare("DELETE FROM system_logs WHERE at<?1").bind(now - 30 * DAY),
    env.DB.prepare("DELETE FROM app_metadata WHERE key LIKE 'writes:%' AND updated_at<?1").bind(now - 30 * DAY),
    // One picture on three or more stories of a publisher is its banner, not a story photo.
    env.DB.prepare(
      "UPDATE news SET image_url=NULL, image_source=NULL, image_credit=NULL, image_status='banner' WHERE id>=?1 AND (publisher_name, image_url) IN " +
      "(SELECT publisher_name, image_url FROM news WHERE id>=?1 AND image_url IS NOT NULL GROUP BY publisher_name, image_url HAVING COUNT(*)>=3)"
    ).bind(floor),
    setMeta(env, "last_maintenance", new Date(now).toISOString())
  ]);
  return { rows, expiredStories: 0, finishedTasksCleared: results[0].meta.changes, bannerImagesCleared: results[4].meta.changes };
}

/* --------------------------------------- internal: photo address checks */

// Walks the photos of current stories from newest to oldest, a small batch per
// run, and starts again from the top when it reaches the end.
async function verifyBatch(env, params) {
  const limit = Math.min(500, Math.max(1, Number(params.get("limit")) || 300));
  const meta = await env.DB.prepare("SELECT value FROM app_metadata WHERE key='verify_state'").first();
  const state = JSON.parse(meta?.value || "{}");
  const floor = idFloor(Date.now() - KEEP_MS);
  const pick = below => env.DB.prepare(
    "SELECT json_group_array(json_object('id',id,'img',image_url)) AS items, COUNT(*) AS n, MIN(id) AS last FROM " +
    "(SELECT id, image_url FROM news WHERE id<?1 AND id>=?2 AND image_url IS NOT NULL ORDER BY id DESC LIMIT " + limit + ")"
  ).bind(below, floor).first();
  let row = await pick(state.cursor || Number.MAX_SAFE_INTEGER);
  if (!row.n && state.cursor) row = await pick(Number.MAX_SAFE_INTEGER);
  return '{"next":' + (row.n === limit ? row.last : 0) + ',"items":' + row.items + "}";
}

async function verified(env, body) {
  const now = Date.now();
  const input = JSON.parse(body);
  const meta = await env.DB.prepare("SELECT value FROM app_metadata WHERE key='verify_state'").first();
  const state = JSON.parse(meta?.value || "{}");
  const add = (key, n) => (state[key] = (state[key] || 0) + (Number(n) || 0));
  add("checked", input.checked);
  add("ok", input.ok);
  add("unsure", input.unsure);
  add("broken", (input.broken || []).length);
  state.since = state.since || new Date(now).toISOString();
  state.at = new Date(now).toISOString();
  if (input.next !== undefined) state.cursor = Number(input.next) || 0;
  const B = "json_each(?1,'$.broken') b";
  const statements = [setMeta(env, "verify_state", JSON.stringify(state))];
  if ((input.broken || []).length) {
    statements.push(
      // The dead address is remembered for 30 days so a lookup cannot return it again.
      env.DB.prepare(
        "INSERT INTO image_cache (cache_key,image_url,source_url,permission_status,result_status,last_checked_at,expires_at) " +
        "SELECT n.canonical_url, n.image_url, n.link, 'none', 'broken', ?2, ?3 FROM " + B + " JOIN news n ON n.id=b.value WHERE n.image_url IS NOT NULL " +
        "ON CONFLICT(cache_key) DO UPDATE SET image_url=excluded.image_url, result_status='broken', last_checked_at=excluded.last_checked_at, expires_at=excluded.expires_at"
      ).bind(body, now, now + 30 * DAY),
      // Queue a fresh lookup on the story's own page (not for Google News links).
      env.DB.prepare(
        "INSERT INTO image_tasks (news_id,priority,rank,status,attempts,created_at,updated_at) " +
        "SELECT n.id, 2, 0, 'pending', 0, ?2, ?2 FROM " + B + " JOIN news n ON n.id=b.value WHERE n.link NOT LIKE 'https://news.google.%' " +
        "ON CONFLICT(news_id) DO UPDATE SET status='pending', priority=2, attempts=0, updated_at=?2 WHERE image_tasks.error_message IS NOT 'recovery'"
      ).bind(body, now),
      env.DB.prepare("UPDATE image_tasks SET error_message='recovery' WHERE news_id IN (SELECT value FROM json_each(?1,'$.broken')) AND status='pending'").bind(body),
      env.DB.prepare(
        "UPDATE news SET image_url=NULL, image_source=NULL, image_credit=NULL, image_status='broken', updated_at=?2 WHERE id IN (SELECT value FROM json_each(?1,'$.broken'))"
      ).bind(body, now)
    );
  }
  const { rows } = await write(env, statements);
  return { rows, state };
}

// What the collector needs on every run, without counting whole tables.
async function quickStats(env) {
  const meta = await env.DB.prepare(
    "SELECT key, value FROM app_metadata WHERE key IN ('last_collection','last_publishers','migrate_cursor','migrate_done','verify_state',?1)"
  ).bind(today()).all();
  return {
    metadata: Object.fromEntries(meta.results.map(r => [r.key, r.value])),
    databaseBytes: meta.meta.size_after,
    writeBudget: Number(env.WRITE_BUDGET)
  };
}

async function stats(env) {
  const [news, tasks, meta] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS total, COUNT(image_url) AS withImages, COUNT(*)-COUNT(image_url) AS withoutImages, SUM(collected_at>?1) AS collectedLast24h, COUNT(DISTINCT canonical_url) AS uniqueUrls, MIN(published_at) AS oldest, MAX(published_at) AS newest FROM news").bind(Date.now() - DAY),
    env.DB.prepare("SELECT status, COUNT(*) AS n FROM image_tasks GROUP BY status"),
    env.DB.prepare("SELECT key, value FROM app_metadata WHERE key IN ('last_collection','last_image_run','last_migration','schema_version',?1)").bind(today())
  ]);
  const pubs = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(status='active') AS active FROM publishers").first();
  return {
    news: news.results[0],
    publishers: pubs,
    imageTasks: Object.fromEntries(tasks.results.map(r => [r.status, r.n])),
    metadata: Object.fromEntries(meta.results.map(r => [r.key, r.value])),
    databaseBytes: meta.meta.size_after,
    writeBudget: Number(env.WRITE_BUDGET)
  };
}

async function internalRoute(request, env, url) {
  if (!(await authorized(request, env))) return reply(env, { error: "unauthorized" }, 401);
  const path = url.pathname.slice("/api/internal/".length);
  if (request.method === "GET") {
    if (path === "stats") return reply(env, url.searchParams.get("light") ? await quickStats(env) : await stats(env));
    if (path === "images/verify") return reply(env, await verifyBatch(env, url.searchParams));
    if (path === "news/export") return reply(env, await exportNews(env, url.searchParams));
    if (path === "images/tasks") return reply(env, await taskSummary(env));
    if (path === "publishers") return reply(env, await publishers(env, true));
  }
  if (request.method === "POST") {
    if (Number(request.headers.get("content-length") || 0) > 1500000) return reply(env, { error: "body too large" }, 413);
    const body = (await request.text()) || "{}";
    try { JSON.parse(body); } catch { return reply(env, { error: "invalid JSON" }, 400); }
    if (path === "news/upsert") return reply(env, await upsert(env, body));
    if (path === "publishers") return reply(env, await savePublishers(env, body));
    if (path === "state") return reply(env, await saveState(env, body));
    if (path === "images/tasks") return reply(env, await claimTasks(env, body));
    if (path === "images/update") return reply(env, await imageResults(env, body));
    if (path === "images/verified") return reply(env, await verified(env, body));
    if (path === "maintenance") return reply(env, await maintenance(env, JSON.parse(body)));
  }
  return reply(env, { error: "not found" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { "access-control-allow-origin": env.ALLOW_ORIGIN, "access-control-allow-methods": "GET", "access-control-max-age": "86400" } });
      }
      if (url.pathname.startsWith("/api/internal/")) return await internalRoute(request, env, url);
      if (request.method !== "GET" && request.method !== "HEAD") return reply(env, { error: "method not allowed" }, 405);
      const who = request.headers.get("cf-connecting-ip") || "unknown";
      const limiter = url.searchParams.get("q") ? env.SEARCH_LIMIT : env.READ_LIMIT;
      if (limiter && !(await limiter.limit({ key: who })).success) return reply(env, { error: "too many requests" }, 429);
      return await publicRoute(env, url);
    } catch (error) {
      console.error(url.pathname, error.message);
      return reply(env, { error: "temporarily unavailable" }, 503);
    }
  },

  async scheduled(event, env) {
    console.log("maintenance", JSON.stringify(await maintenance(env)));
  }
};
