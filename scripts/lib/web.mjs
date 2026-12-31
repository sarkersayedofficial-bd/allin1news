// Network and page helpers shared by the collector (fetch.mjs) and the image
// processor (images.mjs), so both follow the same rules: publisher's own pages
// only, robots.txt respected, no private addresses, https pictures only.

import dns from "node:dns/promises";

// Many news sites answer 403 to unknown bots, so the request looks like a normal browser.
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 AllIn1NewsReader/3.0";

const hostOf = value => {
  try {
    return new URL(value).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};

function decodeEntities(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([\da-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function safeCodePoint(n) {
  try {
    return String.fromCodePoint(n);
  } catch {
    return "";
  }
}

function shortError(error) {
  const msg = String(error?.cause?.code || error?.message || error);
  return msg.replace(/\s+/g, " ").slice(0, 120);
}

function publicHttps(value) {
  try {
    const u = new URL(value);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || u.username || u.password || u.href.length > 600) return "";
    // names only: no IP literals, localhost or private suffixes
    if (!host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[") || /\.(local|internal|localhost|lan|home)\.?$/.test(host)) return "";
    return u.href;
  } catch {
    return "";
  }
}

// The site is HTTPS, so plain or protocol-relative addresses are upgraded. A picture
// that then fails to load is replaced by artwork in the browser.
const securePhoto = url => publicHttps(String(url || "").trim().replace(/^(http:)?\/\//i, "https://"));

const onSite = (url, site) => {
  const host = hostOf(url);
  return !!site && (host === site || host.endsWith("." + site));
};

const privateAddress = address =>
  /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::|f[cd]|fe80:)/i.test(address);

function parseRobots(text) {
  const rules = [];
  let ours = false;
  let inAgents = false;
  for (const line of text.split(/\r?\n/)) {
    const match = line.replace(/#.*/, "").trim().match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === "user-agent") {
      if (!inAgents) ours = false;
      inAgents = true;
      if (value === "*") ours = true;
      continue;
    }
    inAgents = false;
    if (ours && value && (key === "allow" || key === "disallow")) rules.push([key === "allow", value]);
  }
  return rules;
}

// The longest matching rule wins.
function robotsAllow(rules, path) {
  let allowed = true;
  let length = 0;
  for (const [allow, rule] of rules) {
    const pattern = rule.replace(/[.+?^{}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    if (rule.length > length && new RegExp("^" + pattern).test(path)) {
      allowed = allow;
      length = rule.length;
    }
  }
  return allowed;
}

const robots = new Map();

function robotsFor(origin) {
  if (!robots.has(origin)) {
    robots.set(origin, fetch(origin + "/robots.txt", { headers: { "user-agent": UA }, signal: AbortSignal.timeout(5000) })
      .then(async res => {
        const text = res.ok ? (await res.text()).slice(0, 200000) : "";
        const sitemaps = [...text.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map(m => m[1]);
        return { rules: parseRobots(text), sitemaps };
      })
      .catch(() => ({ rules: [], sitemaps: [] })));
  }
  return robots.get(origin);
}

const OG_BYTES = 300000;

async function readHead(res) {
  const decoder = new TextDecoder();
  let html = "";
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    html += decoder.decode(chunk, { stream: true });
    if (bytes >= OG_BYTES || /<\/head>/i.test(html)) break; // leaving the loop cancels the download
  }
  return html;
}

// Site artwork (logo, "no image", fallback) is not the story's photo. Only the
// file name is judged, so folders such as /logo/ or a real default.jpg pass.
function genericPicture(url) {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() || "").toLowerCase();
    return /(^|[-_])(logo|placeholder|fallback|no[-_]?(image|img|photo))([-_.]|$)|^(default[-_](image|img|thumb|og|share|news)|og[-_](default|image))[-_.]/.test(name);
  } catch {
    return true;
  }
}

// Asks for the picture's headers only. "broken" is certain (gone, unknown host,
// or a web page instead of a picture); anything else that is not "ok" is left
// alone, because a site may refuse a checker while showing readers the photo.
async function checkPicture(url) {
  try {
    let at = url;
    for (let hop = 0; hop < 4; hop++) {
      const u = new URL(at);
      if (!publicHttps(at)) return "unsure";
      const addresses = await dns.lookup(u.hostname, { all: true });
      if (addresses.some(a => privateAddress(a.address))) return "unsure";
      const res = await fetch(u, {
        headers: { "user-agent": UA, accept: "image/avif,image/webp,image/*,*/*;q=0.8", range: "bytes=0-1023" },
        redirect: "manual",
        signal: AbortSignal.timeout(8000)
      });
      const type = res.headers.get("content-type") || "";
      const to = res.headers.get("location");
      await res.body?.cancel();
      if (res.status >= 300 && res.status < 400 && to) {
        at = new URL(to, u).href;
        continue;
      }
      if (res.status === 404 || res.status === 410) return "broken";
      if (res.ok) return /^text\/html/i.test(type) ? "broken" : "ok";
      return "unsure";
    }
    return "unsure";
  } catch (error) {
    return /ENOTFOUND/.test(String(error?.cause?.code || error?.code || "")) ? "broken" : "unsure";
  }
}

// Runs the check over many addresses, never more than two at once per host.
async function checkPictures(list, { concurrency = 16, budgetMs = 120000 } = {}) {
  const deadline = Date.now() + budgetMs;
  const queues = new Map();
  for (const url of new Set(list)) (queues.get(hostOf(url)) || queues.set(hostOf(url), []).get(hostOf(url))).push(url);
  const lanes = [...queues.values()].flatMap(q => [q, q]);
  const results = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, lanes.length) }, async () => {
    while (next < lanes.length) {
      const queue = lanes[next++];
      while (queue.length && Date.now() < deadline) {
        const url = queue.shift();
        results.set(url, await checkPicture(url));
      }
    }
  }));
  return results;
}

function metaImage(html, base) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const name of ["og:image:secure_url", "og:image", "twitter:image"]) {
    for (const tag of tags) {
      if (tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1].toLowerCase() !== name) continue;
      const content = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const raw = decodeEntities(content?.[1] ?? content?.[2] ?? "");
      if (!raw) continue;
      try {
        const url = securePhoto(new URL(raw, base).href);
        if (url && !genericPicture(url)) return url;
      } catch {
        /* try next */
      }
    }
  }
  return "";
}

async function pagePhoto(link, site) {
  let url = link.replace(/^http:/i, "https:");
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.port || !onSite(url, site)) return { why: "off site" };
    const addresses = await dns.lookup(u.hostname, { all: true });
    if (addresses.some(a => privateAddress(a.address))) return { why: "private address" };
    if (!robotsAllow((await robotsFor(u.origin)).rules, u.pathname + u.search)) return { why: "robots.txt" };
    const res = await fetch(u, {
      headers: { "user-agent": UA, accept: "text/html" },
      redirect: "manual", // every hop is checked again
      signal: AbortSignal.timeout(6000)
    });
    const to = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && to) {
      await res.body?.cancel();
      url = new URL(to, u).href;
      continue;
    }
    if (!res.ok || !/text\/html/i.test(res.headers.get("content-type") || "")) {
      await res.body?.cancel();
      return { why: res.ok ? "not a web page" : `HTTP ${res.status}` };
    }
    const photo = metaImage(await readHead(res), url);
    return photo ? { photo } : { why: "no og:image" };
  }
  return { why: "too many redirects" };
}

function canonicalUrl(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref$|ref_|source$|cmpid|ocid)/i.test(key)) {
        u.searchParams.delete(key);
      }
    }
    u.hostname = u.hostname.toLowerCase();
    let href = u.href;
    if (href.endsWith("/") && u.pathname !== "/") href = href.slice(0, -1);
    return href;
  } catch {
    return url;
  }
}

const normTitle = title =>
  String(title)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

export { genericPicture, checkPicture, checkPictures, canonicalUrl, normTitle, UA, hostOf, decodeEntities, shortError, securePhoto, publicHttps, onSite, privateAddress, robotsAllow, robotsFor, pagePhoto };
