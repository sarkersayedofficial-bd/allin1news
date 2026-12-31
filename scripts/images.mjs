// Photo finder, separate from the collector and from the website deployment.
// It takes a batch of waiting tasks from D1, reads the preview image (og:image)
// that the publisher's own story page declares, and writes the address back to
// D1. Progress is saved after every batch, so an interrupted run simply
// continues next time. No picture file is downloaded or stored.

import fs from "node:fs";
import { api } from "./lib/api.mjs";
import { hostOf, onSite, pagePhoto, shortError, checkPicture, checkPictures } from "./lib/web.mjs";

const MAX = Number(process.env.IMAGE_MAX || 240);
const BATCH = Number(process.env.IMAGE_BATCH || 40);
const CONCURRENCY = Number(process.env.IMAGE_CONCURRENCY || 6);
const BUDGET_MS = Number(process.env.IMAGE_BUDGET_MS || 15 * 60000);

const cfg = JSON.parse(fs.readFileSync(process.env.FEEDS_FILE || "feeds.json", "utf8"));
const papers = new Map(cfg.papers.map(p => [p.n, p]));
const imagesAllowed = paper => !!paper && paper.img !== false && (cfg.images === "feed" || paper.img === true);

// "none": the publisher offers no picture. "blocked": the site does not want
// automated reading, so it is left alone. Only "retry" is tried again (with
// growing pauses, at most three times in all).
function outcome(why) {
  if (/^no og:image|^HTTP (404|410)/.test(why)) return "none";
  if (/robots|off site|private address|not a web page|too many redirects|HTTP (401|402|403|405|406|451)/.test(why)) return "blocked";
  return "retry";
}

async function look(task) {
  const paper = papers.get(task.s);
  if (!imagesAllowed(paper)) return { id: task.id, status: "blocked", error: "publisher does not allow photos" };
  const site = hostOf(paper.h || "");
  if (!onSite(task.l, site)) return { id: task.id, status: "blocked", error: "off site" };
  try {
    const { photo, why } = await pagePhoto(task.l, site);
    if (!photo) return { id: task.id, status: outcome(why), error: why };
    // Only a picture that actually opens is saved.
    if ((await checkPicture(photo)) === "broken") return { id: task.id, status: "none", error: "picture does not open" };
    return { id: task.id, status: "found", img: photo, credit: task.s };
  } catch (error) {
    return { id: task.id, status: "retry", error: shortError(error) };
  }
}

async function pool(list, size, work) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, list.length) }, async () => {
    while (next < list.length) {
      const at = next++;
      results[at] = await work(list[at]);
    }
  }));
  return results;
}

const started = Date.now();
const total = { processed: 0, found: 0, none: 0, blocked: 0, retry: 0 };
const reasons = new Map();
let budgetReached = false;

while (total.processed < MAX && Date.now() - started < BUDGET_MS) {
  const claim = await api("images/tasks", { limit: Math.min(BATCH, MAX - total.processed) });
  budgetReached = !!claim.budget;
  if (!claim.tasks.length) break;
  const results = await pool(claim.tasks, CONCURRENCY, look);
  await api("images/update", { results });
  for (const r of results) {
    total.processed++;
    total[r.status]++;
    if (r.error) reasons.set(r.error, (reasons.get(r.error) || 0) + 1);
  }
  console.log(`Batch of ${results.length} saved; found ${total.found} of ${total.processed} so far`);
}

// Stored photo addresses are checked a batch at a time; dead ones are removed
// and queued for a new lookup.
const VERIFY_MAX = Number(process.env.VERIFY_MAX || 300);
const verify = { checked: 0, ok: 0, broken: 0, unsure: 0 };
while (verify.checked < VERIFY_MAX && Date.now() - started < BUDGET_MS) {
  const batch = await api(`images/verify?limit=${Math.min(500, VERIFY_MAX - verify.checked)}`);
  if (!batch.items.length) break;
  const seen = await checkPictures(batch.items.map(i => i.img));
  const results = batch.items.map(i => ({ id: i.id, result: seen.get(i.img) })).filter(i => i.result);
  const broken = results.filter(r => r.result === "broken").map(r => r.id);
  const part = {
    checked: results.length,
    ok: results.filter(r => r.result === "ok").length,
    unsure: results.filter(r => r.result === "unsure").length
  };
  // The cursor moves only when the whole batch was looked at.
  await api("images/verified", { ...part, broken, ...(results.length === batch.items.length ? { next: batch.next } : {}) });
  verify.checked += part.checked;
  verify.ok += part.ok;
  verify.unsure += part.unsure;
  verify.broken += broken.length;
  if (!batch.next || results.length < batch.items.length) break;
}
console.log(`Photo check: ${JSON.stringify(verify)}`);

const report = {
  ...total,
  verify,
  writeBudgetReached: budgetReached,
  topReasons: Object.fromEntries([...reasons].sort((a, b) => b[1] - a[1]).slice(0, 8)),
  seconds: Math.round((Date.now() - started) / 1000)
};
report.cleanup = await api("maintenance", {});
await api("state", {
  meta: { last_image_run: new Date().toISOString() },
  logs: [{ source: "images", level: "info", message: "image run", data: JSON.stringify(report) }]
});
report.queue = (await api("images/tasks")).tasks;
console.log(JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Image run\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`);
}
