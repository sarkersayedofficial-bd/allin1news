// Fails when the API is down or news has not been collected for too long.
const BASE = (process.env.API_URL || "https://allin1news-api.sarkersayed-official.workers.dev").replace(/\/$/, "");
const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(30000) });
const health = await res.json().catch(() => ({}));
console.log(res.status, JSON.stringify(health));
if (!res.ok || !health.ok || health.stale) {
  console.log("::error::The API is unavailable or news collection has stalled.");
  process.exit(1);
}
