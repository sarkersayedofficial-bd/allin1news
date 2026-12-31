// Fails when the API is down or news has not been collected for too long.
const BASE = (process.env.API_URL || "https://allin1news-api.sarkersayed-official.workers.dev").replace(/\/$/, "");
const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(30000) });
const health = await res.json().catch(() => ({}));
console.log(res.status, JSON.stringify(health));
if (!res.ok || !health.ok || health.stale) {
  console.log("::error::The API is unavailable or news collection has stalled.");
  process.exit(1);
}
// D1 Free holds 500 MB. Warn early, because nothing is deleted automatically.
if (health.databaseBytes > 350e6) {
  console.log(`::error::The database is ${Math.round(health.databaseBytes / 1e6)} MB of 500 MB. Decide on an archive or retention rule.`);
  process.exit(1);
}
