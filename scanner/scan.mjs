/* ==========================================================================
   Trending-ads scanner (its own container, see ../docker-compose.yml).

   Once a day (and on demand from Ferum → Trending ads → "Scan now") it opens the public Meta Ad Library
   for each category's search phrase — US, active ads, exact phrase, sorted by Meta's own impressions
   order — scrolls until it has up to MAX ads, reads each ad card, and posts the list to the app, which
   keeps the daily history and works out the rankings (src/server/trends.js).

   Meta's Ad Library API does not return ordinary commercial ads for the US, so this reads the public
   website with a headless browser, like the manual scans. It is fragile by nature: when Meta changes the
   page, `cards()` below is the place to fix.

   HTTP (internal only, port 9090):  POST /scan {key, query}  ·  GET /status
   ========================================================================== */
import http from "node:http";
import { chromium } from "playwright";

const APP = process.env.APP_INTERNAL_URL || "http://app:8080";
const KEY = process.env.SCANNER_KEY || "";
const MAX = Number(process.env.SCAN_MAX || 200);
const DAILY_UTC_HOUR = Number(process.env.SCAN_HOUR_UTC || 6);

const state = { running: null, queue: [], last: {} };
const log = (...a) => console.log(new Date().toISOString(), "[scanner]", ...a);

function libraryUrl(query) {
  const q = encodeURIComponent('"' + query + '"');
  return "https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&is_targeted_country=false" +
    "&media_type=all&q=" + q + "&search_type=keyword_exact_phrase&sort_data[mode]=total_impressions&sort_data[direction]=desc";
}

/* Runs inside the page: every ad card currently on screen, in page order. */
function cards() {
  const CTAS = ["Learn More", "Learn more", "Get Quote", "Get quote", "Sign Up", "Sign up", "Apply Now", "Apply now", "Shop Now", "Shop now",
    "Get Offer", "Get offer", "Call Now", "Call now", "Contact Us", "Book Now", "Download", "Watch More", "Send Message", "Send message",
    "Subscribe", "Get Started", "Order Now", "Install Now", "See More", "Get Access", "Open Link", "See Menu", "Like Page"];
  const out = [];
  const marks = [...document.querySelectorAll("span, div")].filter((e) => e.childElementCount === 0 && /^Library ID:/.test(e.textContent.trim()));
  for (const s of marks) {
    const id = s.textContent.replace("Library ID:", "").trim();
    let card = s;
    for (let i = 0; i < 12 && card && !/Sponsored/.test(card.innerText); i++) card = card.parentElement;
    if (!card) continue;
    const L = card.innerText.split("\n").map((x) => x.replace(/​/g, "").trim()).filter(Boolean);
    const startLine = L.find((l) => l.startsWith("Started running on")) || "";
    const dupLine = L.find((l) => /ads use this creative and text/.test(l));
    const i0 = L.findIndex((l) => l === "See ad details" || l === "See summary details");
    const body = L.slice(i0 + 1);
    const sp = body.indexOf("Sponsored");
    let rest = body.slice(sp + 1).filter((l) => !/^\d+:\d\d \/ \d+:\d\d$/.test(l));
    const video = !!card.querySelector("video") || body.some((l) => /^\d+:\d\d \/ \d+:\d\d$/.test(l));
    const carousel = !!card.querySelector('[aria-label*="Slide"], [aria-roledescription="carousel"]') || /Slide \d+ of \d+/.test(card.innerText);
    const cta = CTAS.includes(rest[rest.length - 1]) ? rest.pop() : "";
    let host = "";
    for (const a of card.querySelectorAll("a[href]")) {
      try {
        const u = new URL(a.href);
        const real = u.hostname.startsWith("l.facebook.com") ? new URL(decodeURIComponent(u.searchParams.get("u") || "")) : u;
        if (!/facebook\.com|instagram\.com|fb\.me/.test(real.hostname)) { host = real.hostname.replace(/^www\./, ""); break; }
      } catch (e) {}
    }
    const imgs = [...card.querySelectorAll("img")].filter((im) => (im.naturalWidth || im.width) >= 150);
    const vid = card.querySelector("video");
    const img = (vid && vid.poster) || (imgs[0] && imgs[0].src) || "";
    out.push({ id, advertiser: body[0] || "", start: startLine.replace("Started running on ", "").split(" · ")[0],
      dup: dupLine ? parseInt(dupLine, 10) || 1 : 1, multi: L.includes("This ad has multiple versions"),
      media: video ? "video" : carousel ? "carousel" : "image", cta, copy: rest.slice(0, 6).map((x) => x.slice(0, 400)), host, img });
  }
  return out;
}

async function scanOne(job) {
  const t0 = Date.now();
  const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await (await browser.newContext({
      locale: "en-US", viewport: { width: 1280, height: 1600 },
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    })).newPage();
    await page.goto(libraryUrl(job.query), { waitUntil: "domcontentloaded", timeout: 60000 });
    // cookie banner, if any: decline optional cookies
    for (const label of ["Decline optional cookies", "Only allow essential cookies"]) {
      const b = page.getByRole("button", { name: label });
      if (await b.count().catch(() => 0)) { await b.first().click().catch(() => {}); break; }
    }
    try {
      await page.waitForFunction(() => !!document.body && /Library ID:/.test(document.body.innerText), null, { timeout: 45000 });
    } catch (e) {
      // say what Meta showed instead (a login wall, a block page, an empty result), so the fix is obvious
      const seen = await page.evaluate(() => (document.title + " | " + location.href + " | " + (document.body ? document.body.innerText.slice(0, 200) : "")).replace(/\s+/g, " ")).catch(() => "");
      throw new Error("no ads on the page: " + seen);
    }
    const seen = new Map();
    let stall = 0;
    while (seen.size < MAX && stall < 6) {
      const before = seen.size;
      for (const c of await page.evaluate(cards)) if (!seen.has(c.id)) seen.set(c.id, { ...c, rank: seen.size + 1 });
      stall = seen.size === before ? stall + 1 : 0;
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(2200);
    }
    const ads = [...seen.values()].slice(0, MAX);
    const total = await page.evaluate(() => { const m = (document.body ? document.body.innerText : "").match(/~?([\d,]+) results/); return m ? Number(m[1].replace(/,/g, "")) : null; });
    log(job.key, "→", ads.length, "ads in", Math.round((Date.now() - t0) / 1000) + "s");
    const r = await fetch(APP + "/api/internal/trends/ingest", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Scanner-Key": KEY },
      body: JSON.stringify({ key: job.key, query: job.query, at: new Date().toISOString(), total, ads }),
    });
    if (!r.ok) throw new Error("ingest HTTP " + r.status);
    return { ok: true, n: ads.length, total };
  } finally {
    await browser.close().catch(() => {});
  }
}

async function pump() {
  if (state.running || !state.queue.length) return;
  const job = state.queue.shift();
  state.running = { ...job, since: new Date().toISOString() };
  try { state.last[job.key] = { at: new Date().toISOString(), ...(await scanOne(job)) }; }
  catch (e) { log(job.key, "failed:", e.message); state.last[job.key] = { at: new Date().toISOString(), ok: false, error: e.message.slice(0, 200) }; }
  state.running = null;
  setTimeout(pump, 5000);   // a short pause between categories
}
function enqueue(job) {
  if (!/^[a-z0-9-]{2,40}$/.test(job.key || "") || !job.query) return false;
  if (state.running && state.running.key === job.key) return true;
  if (!state.queue.some((j) => j.key === job.key)) state.queue.push({ key: job.key, query: String(job.query).slice(0, 80) });
  pump();
  return true;
}

async function daily() {
  try {
    const r = await fetch(APP + "/api/internal/trends/categories", { headers: { "X-Scanner-Key": KEY } });
    const d = await r.json();
    (d.categories || []).forEach((c) => enqueue({ key: c.key, query: c.query }));
    log("daily run queued", (d.categories || []).length, "categories");
  } catch (e) { log("daily run could not reach the app:", e.message); }
}
function scheduleDaily() {
  const now = new Date(), next = new Date(now);
  next.setUTCHours(DAILY_UTC_HOUR, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  setTimeout(() => { daily(); scheduleDaily(); }, next - now);
  log("next daily run", next.toISOString());
}

http.createServer((req, res) => {
  const json = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  if (req.headers["x-scanner-key"] !== KEY || !KEY) return json(401, { error: "unauthorized" });
  if (req.method === "GET" && req.url === "/status") return json(200, { running: state.running, queue: state.queue, last: state.last });
  if (req.method === "POST" && req.url === "/scan") {
    let b = "";
    req.on("data", (c) => { b += c; if (b.length > 1e4) req.destroy(); });
    req.on("end", () => { let j = {}; try { j = JSON.parse(b || "{}"); } catch {} ; const jobs = Array.isArray(j.jobs) ? j.jobs : [j];
      json(200, { ok: jobs.map(enqueue).every(Boolean), queue: state.queue.map((x) => x.key), running: state.running && state.running.key }); });
    return;
  }
  json(404, { error: "not found" });
}).listen(9090, () => { log("listening on 9090"); scheduleDaily(); });
