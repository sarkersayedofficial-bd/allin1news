// Browser checks of the live website. Run by .github/workflows/verify.yml.

import fs from "node:fs";
import { chromium } from "playwright";

const SITE = process.env.SITE_URL || "https://allin1news.pages.dev/";
const API = "allin1news-api.sarkersayed-official.workers.dev";
fs.mkdirSync("shots", { recursive: true });
let failures = 0;
const check = (ok, name, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
};

const browser = await chromium.launch();

async function open(width, height, before) {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const log = { api: [], static: [], errors: [] };
  page.on("request", r => {
    if (r.url().includes(API)) log.api.push(r.url().split("/api")[1]);
    if (/data\/news.*\.json/.test(r.url())) log.static.push(r.url());
  });
  page.on("pageerror", e => log.errors.push(e.message));
  page.on("console", m => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) log.errors.push(m.text()); });
  if (before) await before(page);
  const started = Date.now();
  await page.goto(SITE);
  return { context, page, log, started };
}
const rows = page => page.locator(".newsrow").count();
const settle = page => page.waitForTimeout(1800);

const { page, log, started, context } = await open(1280, 900);
await page.waitForSelector(".newsrow", { timeout: 20000 });
check(true, "homepage shows stories", `${((Date.now() - started) / 1000).toFixed(1)}s`);
await settle(page);
check(log.static.length === 0 && log.api.some(u => u.startsWith("/news/home")), "news comes from the D1 API, not from JSON files");
check(log.api.length <= 3, "few requests on first load", log.api.join(" "));
check(await page.locator(".slide").count() === 3 && await page.locator(".sidecard").count() === 3, "lead slider and side stories");
check(await page.locator(".trendlist li").count() >= 3, "trending list");
await page.waitForTimeout(2500);
const photos = await page.$$eval("img.news-photo", list => ({ total: list.length, shown: list.filter(i => i.complete && i.naturalWidth > 0).length }));
check(photos.shown > 0, "story photos display", `${photos.shown} of ${photos.total} loaded so far`);
check(await page.locator(".art").count() > 0, "stories without a photo show artwork");
check(await page.locator("#photoSources .plist a").count() > 0, "photo sources are credited in the footer");
await page.screenshot({ path: "shots/desktop.png" });

const before = await rows(page);
for (let i = 0; i < 5; i++) { await page.click("#loadMore"); await page.waitForTimeout(700); }
await settle(page);
const links = await page.$$eval("#latestList h3 a", list => list.map(a => a.href));
check(links.length > before + 100 && log.api.some(u => u.includes("cursor=")), "load more pages through D1", `${before} -> ${links.length} rows`);
check(new Set(links).size === links.length, "no repeated story across pages");

for (const category of ["national", "politics", "business", "jobs", "education", "health", "crime", "world", "expat", "sports", "entertainment", "tech", "religion", "lifestyle", "opinion", "weather"]) {
  await page.click(`[data-cat="${category}"]`);
  await page.waitForFunction(() => !document.querySelector("#latestList .skel"), null, { timeout: 15000 });
  await page.waitForTimeout(400);
  // With very few stories they can all sit in the lead slider and side cards.
  const total = (await rows(page)) + (await page.locator("#side .sidecard").count()) + (await page.locator(".slide").count());
  check(total > 0, `category ${category}`, `${await page.locator("#resultCount").innerText()}`);
}
await page.click('[data-cat="all"]');

for (const scope of ["in", "pk", "intl", "region"]) {
  await page.click(`[data-scope="${scope}"]`);
  await settle(page);
  check(await rows(page) > 0, `section ${scope}`);
}
await page.click('[data-region="europe"]');
await settle(page);
check(await rows(page) > 0, "region europe");
await page.click("[data-home]");
await settle(page);

await page.fill("#searchInput", "প্রথম আলো");
await settle(page);
const sources = await page.$$eval("#latestList .newssource", list => list.map(e => e.textContent));
check(sources.length > 0 && log.api.some(u => u.includes("q=")), "search and publisher filtering", `${sources.length} rows`);
await page.fill("#searchInput", "zzqqxxnothing");
await settle(page);
check(await page.locator("#latestList .state").count() === 1, "empty search message");
await page.fill("#searchInput", "");
await page.click('[data-period="days3"]');
await settle(page);
check(await rows(page) > 0, "3-day view");
await page.click('[data-period="day"]');
await page.locator(".rbtn.star:visible").first().click();
await page.click("#savedToggle");
check(await rows(page) === 1, "saved stories");
await page.click("#savedToggle");
await page.click("#directory summary");
await page.waitForTimeout(800);
check(await page.locator(".dirrow .nm").count() > 10, "publisher directory", await page.locator("#sourceCount").innerText());
check(/°/.test(await page.locator("#wxBtn").innerText()), "weather widget shows temperature");
await page.click("#wxBtn");
check(await page.locator(".wx-days li").count() === 3, "weather 3-day panel");
await page.click('[data-lang="en"]');
await settle(page);
check((await page.locator("#latestList").innerText()).includes("Source:"), "English interface");
check(log.errors.length === 0, "no script errors", log.errors.slice(0, 3).join(" | "));
await context.close();

for (const width of [390, 320]) {
  const m = await open(width, 844);
  await m.page.waitForSelector(".newsrow", { timeout: 20000 });
  await settle(m.page);
  const overflow = await m.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  check(overflow <= 0 && m.log.errors.length === 0, `mobile ${width}px fits without errors`, `overflow ${overflow}`);
  await m.page.screenshot({ path: `shots/mobile-${width}.png` });
  await m.context.close();
}

const down = await open(390, 844, page => page.route(`**://${API}/**`, route => route.abort()));
await down.page.waitForSelector("#retryBtn", { timeout: 20000 });
check(await rows(down.page) === 0, "API unreachable: clear error with a retry button");
await down.page.unroute(`**://${API}/**`);
await down.page.click("#retryBtn");
await down.page.waitForSelector(".newsrow", { timeout: 20000 });
check(await rows(down.page) > 0, "retry recovers");
await down.context.close();

await browser.close();
if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
