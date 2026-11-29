/* ==========================================================================
   STRATEGY — Ferum's creative strategist (/admin/strategy).

   Three stages, in the order a new owner meets them:
     1. Brand    paste the website; the server reads the page and Gemini drafts the identity (name,
                 industry, who it serves) and the essence (story, product lines, USPs). Everything is
                 editable before it is saved.
     2. Watch    our own brand plus the competitors to follow. Suggestions come from two places: the
                 advertisers that actually show up in our Trending-ads scans (with how many ads), and
                 Gemini's read of who competes for the same buyer.
     3. Ask      a chat. Every answer is built only from what Ferum holds — the brand profile, the
                 watchlist's ads in our scans, the category rankings and copy patterns, and our own
                 click-outs and leads by ad — and lists the sources it used. When the data to answer
                 is missing, it says what to collect instead of guessing.

   Gemini key and model come from the same settings as the rest of the panel (gemini_api_key;
   strategist_model, default gemini-3.5-flash). GEMINI_BASE overrides the endpoint (tests).

   Routes (admin login):
     GET  /admin/strategy                     page
     GET  /api/admin/strategy                 brand, watchlist, suggestions seen in scans, chat
     POST /api/admin/strategy/fetch {url}     read a website, return a draft profile (not saved)
     POST /api/admin/strategy/brand {brand}   save the profile
     POST /api/admin/strategy/suggest         competitor suggestions
     POST /api/admin/strategy/watch {watch}   save the watchlist
     POST /api/admin/strategy/ask {q}         answer, grounded, with sources
     POST /api/admin/strategy/clear           clear the chat
   ========================================================================== */
import fs from "node:fs";
import dns from "node:dns/promises";
import net from "node:net";
import { uploadVideo } from "./gemini-video.js";
import { withHeader } from "./panel-header.js";
import { competitorVerdict, ownVerdicts, parseAdIds, parseStart } from "./ad-verdicts.js";

const PAGE = withHeader(fs.readFileSync(new URL("./strategist-page.html", import.meta.url), "utf8"), "strategy");
const DAY = 86400000;

const clip = (s, n) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, n);
const list = (a, n, len) => (Array.isArray(a) ? a : []).map((x) => clip(x, len)).filter(Boolean).slice(0, n);

export function cleanBrand(b = {}) {
  return {
    url: clip(b.url, 300), name: clip(b.name, 80), industry: clip(b.industry, 80), tagline: clip(b.tagline, 160),
    context: clip(b.context, 900), audience: clip(b.audience, 400), story: clip(b.story, 1200),
    categories: list(b.categories, 12, 60), usps: list(b.usps, 10, 160),
  };
}

const TAGS = ["SCALE", "ITERATE", "KILL", "TEST", "WATCH", "NEED DATA"];
export function cleanCard(o = {}) {
  const v = o.verdict || {};
  const tone = (t) => (["good", "bad", "neutral"].includes(t) ? t : "neutral");
  const t = o.table && Array.isArray(o.table.rows) ? { title: clip(o.table.title, 80), rows: o.table.rows.slice(0, 6).map((r) => ({ label: clip(r.label, 90), value: clip(r.value, 40), badge: clip(r.badge, 30) })).filter((r) => r.label) } : null;
  return {
    verdict: { tag: TAGS.includes(String(v.tag).toUpperCase()) ? String(v.tag).toUpperCase() : "WATCH", line: clip(v.line || o.answer, 300) },
    metrics: (Array.isArray(o.metrics) ? o.metrics : []).slice(0, 5).map((m) => ({ label: clip(m.label, 40), value: clip(m.value, 30), delta: clip(m.delta, 24), tone: tone(m.tone) })).filter((m) => m.label && m.value),
    table: t && t.rows.length ? t : null,
    ads: (Array.isArray(o.ads) ? o.ads : []).slice(0, 3).map((a) => ({ advertiser: clip(a.advertiser, 60), rank: Number(a.rank) || null, category: clip(a.category, 40),
      tag: TAGS.includes(String(a.tag).toUpperCase()) ? String(a.tag).toUpperCase() : "WATCH", note: clip(a.note, 160) })).filter((a) => a.advertiser),
    read: clip(o.read, 500), next: list(o.next, 3, 200),
    confidence: Math.max(0, Math.min(100, Math.round(Number(o.confidence) || 0))), follow_ups: list(o.follow_ups, 3, 140),
  };
}

/* ---------- reading a website ---------- */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v = ip.toLowerCase();
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80") || v.startsWith("::ffff:");
}
async function safeUrl(raw) {
  let u; try { u = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw); } catch { throw new Error("That doesn't look like a website address."); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("Only http and https websites can be read.");
  if (process.env.STRATEGIST_ALLOW_LOCAL === "1") return u;          // fixture only
  const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw new Error("Couldn't find " + u.hostname + " — check the address.");
  if (addrs.some((a) => privateIp(a.address))) throw new Error("That address points inside a private network.");
  return u;
}
export function pageText(html) {
  const meta = (re) => { const m = html.match(re); return m ? clip(m[1].replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"'), 400) : ""; };
  const title = meta(/<title[^>]*>([^<]*)<\/title>/i);
  const description = meta(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i) || meta(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)/i);
  const siteName = meta(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']*)/i);
  const text = html.replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(h[1-6]|p|li|div|section|br|tr)>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&[a-z#0-9]+;/gi, " ")
    .split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => l.length > 2).join("\n");
  return { title, description, siteName, text: text.slice(0, 9000) };
}
async function readSite(raw) {
  const u = await safeUrl(String(raw || "").trim());
  const r = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(12000),
    headers: { "User-Agent": "Mozilla/5.0 (compatible; FerumBrandReader/1.0)", Accept: "text/html" } });
  if (!r.ok) throw new Error("The site answered " + r.status + ".");
  const buf = Buffer.from(await r.arrayBuffer()).subarray(0, 600000);
  return { url: r.url || u.href, ...pageText(buf.toString("utf8")) };
}

/* ---------- Gemini ---------- */
export async function gemini({ key, model, system, contents, json = true, maxTokens = 2000 }) {
  const base = process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com";
  const url = base + "/v1beta/models/" + encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(key);
  const body = (cfg) => JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents,
    generationConfig: { temperature: 0.35, maxOutputTokens: maxTokens, ...(json ? { responseMimeType: "application/json" } : {}), ...cfg } });
  let last;
  for (const cfg of [{ thinkingConfig: { thinkingBudget: 0 } }, { maxOutputTokens: maxTokens * 3 }]) {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: body(cfg), signal: AbortSignal.timeout(45000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { last = new Error("Gemini " + r.status + ": " + clip(j.error && j.error.message, 200)); if (r.status === 400 && /think/i.test(last.message)) continue; throw last; }
    const cand = (j.candidates || [])[0] || {};
    const text = ((cand.content || {}).parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
    if (!text || cand.finishReason === "MAX_TOKENS") { last = new Error("Gemini reply came back unfinished."); continue; }
    if (!json) return text;
    try { return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { last = new Error("Gemini reply wasn't readable."); }
  }
  throw last;
}

export function createStrategist({ db, isAuthed, send, readBody, getSetting, setSetting, trends, categories, metaAds = null }) {
  db.exec(`CREATE TABLE IF NOT EXISTS strat_chat (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, role TEXT, text TEXT, sources TEXT)`);
  const ai = () => ({ key: getSetting("gemini_api_key") || process.env.GEMINI_API_KEY || "", model: getSetting("strategist_model") || "gemini-3.5-flash" });
  const readJson = (k, d) => { try { return JSON.parse(getSetting(k) || "") ?? d; } catch { return d; } };
  const brand = () => readJson("strategist_brand", null);
  const watch = () => readJson("strategist_watch", []);
  const cats = () => (typeof categories === "function" ? categories() : []);

  /* advertisers that appear in our latest scan of each category, with how many ads and their best rank */
  function seenAdvertisers() {
    const by = new Map();
    for (const c of cats()) {
      let r; try { r = trends.ranked(c.key); } catch { continue; }
      for (const a of r.ads || []) {
        const k = a.advertiser.toLowerCase(); if (!k) continue;
        const e = by.get(k) || { name: a.advertiser, ads: 0, best: 1e9, cats: new Set(), hosts: new Map() };
        e.ads++; e.best = Math.min(e.best, a.rank); e.cats.add(c.label);
        if (a.host) e.hosts.set(a.host, (e.hosts.get(a.host) || 0) + 1);
        by.set(k, e);
      }
    }
    return [...by.values()].sort((a, b) => b.ads - a.ads || a.best - b.best).slice(0, 40)
      .map((e) => ({ name: e.name, ads: e.ads, bestRank: e.best, categories: [...e.cats], domain: [...e.hosts.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0])[0] || "" }));
  }

  /* ---------- detail: every ad scored, videos ranked with reasons, each brand broken down ---------- */
  const r1 = (x) => Math.round(x * 10) / 10;
  function detail() {
    const w = watch();
    const matches = (adv, name) => { const x = adv.toLowerCase(), n = name.toLowerCase(); return x === n || x.includes(n) || n.includes(x); };
    const all = [], overview = [];
    for (const c of cats()) {
      let r; try { r = trends.ranked(c.key); } catch { continue; }
      if (!r.latest || !(r.ads || []).length) continue;
      const n = r.latest.n;
      const vids = r.ads.filter((a) => a.media === "video").length;
      overview.push({ category: c.label, key: c.key, scannedAt: r.latest.at, ads: n, totalOnMeta: r.latest.total, days: r.history.days, comparedWith: r.history.comparedWith,
        video: vids, image: r.ads.filter((a) => a.media === "image").length, carousel: r.ads.filter((a) => a.media === "carousel").length,
        rising: r.ads.filter((a) => a.scores.rising > 0).length, longRunning: r.ads.filter((a) => a.tags.includes("Long-running")).length,
        scaled: r.ads.filter((a) => a.tags.includes("Scaled")).length, advertisers: new Set(r.ads.map((a) => a.advertiser)).size, patterns: trends.strategy(r.ads, c.query) });
      for (const a of r.ads) {
        const wm = w.find((x) => matches(a.advertiser, x.name));
        all.push({ ...a, category: c.label, cat: c.key, of: n, watched: wm ? wm.name : "", self: !!(wm && wm.self) });
      }
    }
    // video score, 0-100, every part shown so the number can be checked by hand
    const scoreVideo = (a) => {
      const parts = [
        { key: "placement", label: "Placement", max: 40, pts: 40 * a.scores.impressions,
          why: "#" + a.rank + " of " + a.of + " in Meta's impressions order (better than " + Math.round(a.scores.impressions * 100) + "% of ads in the scan)" },
        { key: "momentum", label: "Momentum", max: 20, pts: 20 * Math.min(1, a.scores.rising * 2),
          why: a.scores.rising > 0 ? "Climbed " + Math.round(a.scores.rising * 100) + " places-percentile since the last weekly scan" : "No climb since the last weekly scan (or only one scan so far)" },
        { key: "staying", label: "Staying power", max: 20, pts: 20 * a.scores.sustained,
          why: "In the top 40% in " + Math.round(a.scores.sustained * 100) + "% of daily scans this month" },
        { key: "longevity", label: "Longevity", max: 10, pts: 10 * Math.min(1, (a.liveDays || 0) / 60),
          why: a.liveDays != null ? "Running " + a.liveDays + " days — advertisers rarely keep paying for losers this long" : "Start date not shown" },
        { key: "scaling", label: "Scaling", max: 10, pts: a.dup >= 3 || a.multi ? 10 : a.dup === 2 ? 5 : 0,
          why: a.dup > 1 ? a.dup + " copies of this creative are running" + (a.multi ? ", plus extra versions" : "") : a.multi ? "Has several versions" : "Single copy" },
      ].map((p) => ({ ...p, pts: r1(p.pts) }));
      return { score: Math.round(parts.reduce((t, p) => t + p.pts, 0)), parts };
    };
    const brief = (a) => ({ id: a.id, advertiser: a.advertiser, category: a.category, cat: a.cat, rank: a.rank, of: a.of, media: a.media, cta: a.cta, start: a.start,
      liveDays: a.liveDays, copies: a.dup, multi: a.multi, tags: a.tags, img: a.img, video: a.video, host: a.host, link: a.link, watched: a.watched, self: a.self,
      copy: a.copy || [], placement: Math.round(a.scores.impressions * 100), momentum: Math.round(a.scores.rising * 100), held: Math.round(a.scores.sustained * 100),
      best: Math.round(a.scores.best * 100) });
    const videos = all.filter((a) => a.media === "video").map((a) => ({ ...brief(a), ...scoreVideo(a) }))
      .sort((a, b) => b.score - a.score || a.rank - b.rank).slice(0, 60).map((v, i) => ({ ...v, videoRank: i + 1 }));
    const ads = all.slice().sort((a, b) => b.scores.best - a.scores.best).slice(0, 200).map(brief);
    // per brand: the watchlist first, then the biggest advertisers in the scans
    const names = [...w.map((x) => x.name)];
    const byAdv = new Map(); for (const a of all) byAdv.set(a.advertiser, (byAdv.get(a.advertiser) || 0) + 1);
    for (const [n] of [...byAdv.entries()].sort((a, b) => b[1] - a[1])) { if (names.length >= 16) break; if (!names.some((x) => matches(n, x))) names.push(n); }
    const top = (arr) => { const m = new Map(); for (const x of arr) if (x) m.set(x, (m.get(x) || 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1])[0] || null; };
    const brands = names.map((name) => {
      const mine = all.filter((a) => matches(a.advertiser, name));
      const wm = w.find((x) => x.name === name);
      if (!mine.length) return { name, watched: !!wm, self: !!(wm && wm.self), ads: 0 };
      const sorted = mine.slice().sort((a, b) => b.scores.best - a.scores.best);
      const live = mine.map((a) => a.liveDays).filter((d) => d != null);
      const longest = mine.filter((a) => a.liveDays != null).sort((a, b) => b.liveDays - a.liveDays)[0];
      const share = (m) => Math.round((mine.filter((a) => a.media === m).length / mine.length) * 100);
      return { name, watched: !!wm, self: !!(wm && wm.self), ads: mine.length, categories: [...new Set(mine.map((a) => a.category))],
        bestRank: Math.min(...mine.map((a) => a.rank)), inTop10: mine.filter((a) => a.rank <= 10).length,
        formats: { video: share("video"), image: share("image"), carousel: share("carousel") },
        avgLiveDays: live.length ? Math.round(live.reduce((t, d) => t + d, 0) / live.length) : null,
        longest: longest ? { days: longest.liveDays, copy: (longest.copy || [])[0] || "", link: longest.link } : null,
        rising: mine.filter((a) => a.scores.rising > 0).length, scaled: mine.filter((a) => a.tags.includes("Scaled")).length,
        topCta: top(mine.map((a) => a.cta)), topSite: top(mine.map((a) => a.host)),
        bestAd: brief(sorted[0]), hooks: sorted.slice(0, 3).map((a) => (a.copy || [])[0] || "").filter(Boolean) };
    });
    return { overview, videos, ads, brands };
  }

  /* ---------- one video, broken down by Gemini (the video itself when Meta's link still works, else the poster) ---------- */
  db.exec("CREATE TABLE IF NOT EXISTS strat_video_notes (ad_id TEXT PRIMARY KEY, at TEXT, source TEXT, json TEXT)");
  const metaCdn = (u) => { try { const x = new URL(u); return x.protocol === "https:" && /(\.|^)(fbcdn\.net|cdninstagram\.com)$/.test(x.hostname); } catch { return false; } };
  async function grab(u, max) {
    if (!metaCdn(u) && process.env.STRATEGIST_ALLOW_LOCAL !== "1") return null;
    const r = await fetch(u, { signal: AbortSignal.timeout(60000) }).catch(() => null);
    if (!r || !r.ok) return null;
    const len = Number(r.headers.get("content-length") || 0); if (len > max) return null;
    const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > max) return null;
    return { buf, mime: (r.headers.get("content-type") || "").split(";")[0] || "application/octet-stream" };
  }
  const VIDEO_PROMPT = [
    "You are breaking down a competitor's Meta video ad for a US auto-insurance comparison brand's creative team. Be concrete and detailed.",
    "Use what you can see and hear; when only a poster frame is given, say so in 'limits' and don't invent the audio or later scenes.",
    "Return JSON: {",
    "\"summary\": one plain sentence,",
    "\"hook\": {\"text\": exact words shown/spoken in the first 3 seconds, \"type\": e.g. question|bold claim|price|testimonial|news|problem|demo, \"why\": why it stops the scroll},",
    "\"timeline\": [{\"t\": e.g. '0-3s', \"what\": what happens on screen and in audio}] (up to 8 beats),",
    "\"format\": e.g. UGC selfie|talking head|motion graphics|screen recording|skit|slideshow, \"length\": seconds or '',",
    "\"persona\": who is on screen, \"voiceover\": bool, \"captions\": bool, \"music\": short or '',",
    "\"offer\": the promise or offer, \"proof\": proof devices used (numbers, logos, reviews, comparisons), \"cta\": as said/shown,",
    "\"emotion\": main emotion it plays on, \"angle\": the strategic angle in a few words,",
    "\"scores\": {\"hook\":1-10, \"clarity\":1-10, \"offer\":1-10, \"trust\":1-10, \"cta\":1-10},",
    "\"why_it_works\": [3-5 bullets], \"weak_spots\": [2-4 bullets],",
    "\"compliance\": [risks under Meta's personal-attributes and financial-claims rules, or state insurance ad rules; empty if none],",
    "\"our_version\": {\"hook\": a hook for our brand, \"script\": [4-6 lines, beat by beat], \"shots\": [3-5 shots to film], \"length\": seconds},",
    "\"limits\": what you could not judge}",
  ].join(" ");
  async function analyseVideo(id) {
    const cached = db.prepare("SELECT * FROM strat_video_notes WHERE ad_id = ?").get(id);
    if (cached) return { ok: true, cached: true, source: cached.source, at: cached.at, note: JSON.parse(cached.json) };
    const v = detail().videos.find((x) => x.id === id) || detail().ads.find((x) => x.id === id);
    if (!v) return { ok: false, error: "That ad isn't in the latest scans." };
    const { key, model } = ai();
    if (!key) return { ok: false, error: "Add the Gemini key in Settings first." };
    const facts = "Advertiser: " + v.advertiser + "\nCategory: " + v.category + "\nAd text: " + v.copy.join(" | ") + "\nCTA button: " + (v.cta || "none") +
      "\nLanding site: " + (v.host || "?") + "\nPlacement: #" + v.rank + " of " + v.of + " by impressions; live " + (v.liveDays ?? "?") + " days; " + v.copies + " copies.";
    let part = null, source = "text only";
    if (v.video) {
      const f = await grab(v.video, 60 * 1024 * 1024);
      if (f) { try { const up = await uploadVideo(key, f.buf, /video/.test(f.mime) ? f.mime : "video/mp4", v.advertiser + " " + v.id); part = { file_data: { mime_type: up.mime, file_uri: up.uri } }; source = "full video"; } catch (e) { console.error("[strategy] video upload:", e.message); } }
    }
    if (!part && v.img) {
      const f = await grab(v.img, 8 * 1024 * 1024);
      if (f) { part = { inline_data: { mime_type: /image/.test(f.mime) ? f.mime : "image/jpeg", data: f.buf.toString("base64") } }; source = "poster frame"; }
    }
    const out = await gemini({ key, model, system: VIDEO_PROMPT, maxTokens: 4000,
      contents: [{ role: "user", parts: [...(part ? [part] : []), { text: facts + "\n\nMedia given: " + source + "." }] }] });
    db.prepare("INSERT OR REPLACE INTO strat_video_notes (ad_id, at, source, json) VALUES (?, ?, ?, ?)").run(id, new Date().toISOString(), source, JSON.stringify(out));
    return { ok: true, cached: false, source, at: new Date().toISOString(), note: out };
  }

  /* ---------- verdicts for every ad, from its whole scan history (rules in ad-verdicts.js) ---------- */
  db.exec("CREATE TABLE IF NOT EXISTS strat_saved (ad_id TEXT PRIMARY KEY, saved_at TEXT, note TEXT)");
  function catScans(cat, days = 90) {
    const rows = db.prepare("SELECT id, at, n FROM trend_scans WHERE cat = ? AND at >= ? ORDER BY at").all(cat, new Date(Date.now() - days * DAY).toISOString());
    const byDay = new Map(); for (const r of rows) byDay.set(r.at.slice(0, 10), r);     // one scan per day: the latest that day
    return [...byDay.values()];
  }
  function verdictsAll() {
    const out = [];
    for (const c of cats()) {
      const scans = catScans(c.key);
      if (!scans.length) continue;
      const byId = new Map(scans.map((x) => [x.id, x]));
      const rows = db.prepare("SELECT * FROM trend_ads WHERE scan_id IN (" + scans.map(() => "?").join(",") + ")").all(...scans.map((x) => x.id));
      const ads = new Map();
      for (const r of rows) {
        const sc = byId.get(r.scan_id);
        let e = ads.get(r.ad_id); if (!e) { e = { points: new Map(), last: null, lastAt: "" }; ads.set(r.ad_id, e); }
        e.points.set(sc.at, { rank: r.rank, dup: r.dup });
        if (sc.at > e.lastAt) { e.lastAt = sc.at; e.last = r; }
      }
      const latest = scans[scans.length - 1];
      for (const [id, e] of ads) {
        const startMs = parseStart(e.last.start);
        const liveDays = startMs != null ? Math.max(0, Math.round((Date.parse(e.lastAt) - startMs) / DAY)) : null;
        const v = competitorVerdict({ scans: scans.map((x) => ({ at: x.at, n: x.n })), points: e.points, liveDays });
        let copy = []; try { copy = JSON.parse(e.last.copy || "[]"); } catch {}
        out.push({ id, cat: c.key, category: c.label, advertiser: e.last.advertiser, media: e.last.media, cta: e.last.cta, host: e.last.host, img: e.last.img, video: e.last.video || "",
          copy, start: e.last.start, liveDays, link: "https://www.facebook.com/ads/library/?id=" + encodeURIComponent(id),
          verdict: v.verdict, confidence: v.confidence, evidence: v.evidence, stats: v.stats, latestScan: latest.at,
          history: v.history.map((h) => ({ at: h.at, n: h.n, rank: h.rank, dup: h.dup })) });
      }
    }
    return out;
  }
  const ORDER = { "WORKING": 0, "GAINING": 1, "LIKELY WORKING": 2, "STEADY": 3, "FADING": 4, "TOO EARLY": 5, "NOT CHECKED": 6, "GONE": 7, "NOT SEEN": 8 };
  function verdictBoard() {
    const all = verdictsAll();
    const counts = {}; for (const v of all) counts[v.verdict] = (counts[v.verdict] || 0) + 1;
    const lite = (v) => ({ ...v, history: v.history.slice(-30) });
    const list = all.filter((v) => v.verdict !== "GONE" || v.stats.latestRank == null)
      .sort((a, b) => ORDER[a.verdict] - ORDER[b.verdict] || (a.stats.latestRank || 1e9) - (b.stats.latestRank || 1e9)).slice(0, 300).map(lite);
    const saved = db.prepare("SELECT * FROM strat_saved ORDER BY saved_at DESC").all().map((s) => {
      const hits = all.filter((v) => v.id === s.ad_id);
      if (!hits.length) return { id: s.ad_id, savedAt: s.saved_at, note: s.note || "", verdict: "NOT SEEN", confidence: "—", link: "https://www.facebook.com/ads/library/?id=" + s.ad_id,
        evidence: ["Not in any scan from the last 90 days. Scan the category or advertiser it runs under — Ferum starts tracking it the moment it appears."], history: [], stats: {} };
      const best = hits.sort((a, b) => ORDER[a.verdict] - ORDER[b.verdict])[0];
      return { ...best, savedAt: s.saved_at, note: s.note || "", alsoIn: hits.filter((h) => h !== best).map((h) => h.category) };
    });
    return { verdicts: list, verdictCounts: counts, saved };
  }

  /* ---------- our own ads: visits → conversions per ad tag (utm_content), plus Meta spend when connected ---------- */
  async function ownAds(days = 30) {
    const since = new Date(Date.now() - days * DAY).toISOString();
    const rows = new Map();
    const get = (k) => { const key = String(k || "").trim(); if (!key) return null; let r = rows.get(key.toLowerCase()); if (!r) { r = { key, visits: 0, clickouts: 0, leads: 0, conversions: 0, spend: 0, impressions: 0, metaClicks: 0, matched: false }; rows.set(key.toLowerCase(), r); } return r; };
    const q = (sql) => { try { return db.prepare(sql).all(since); } catch { return []; } };
    for (const x of q("SELECT utm_content k, COUNT(*) n FROM visits WHERE first_seen >= ? AND COALESCE(utm_content,'') <> '' GROUP BY utm_content")) { const r = get(x.k); if (r) r.visits += x.n; }
    for (const x of q("SELECT utm_content k, COUNT(*) n FROM clickouts WHERE created_at >= ? AND outcome = 'sent' AND COALESCE(utm_content,'') <> '' GROUP BY utm_content")) { const r = get(x.k); if (r) r.clickouts += x.n; }
    for (const x of q("SELECT utm_content k, COUNT(*) n FROM ins_leads WHERE created_at >= ? AND COALESCE(utm_content,'') <> '' GROUP BY utm_content")) { const r = get(x.k); if (r) r.leads += x.n; }
    // a visitor who both clicked out and left a lead is one conversion, not two
    for (const x of q(`SELECT k, COUNT(DISTINCT sid) n FROM (
        SELECT utm_content k, COALESCE(NULLIF(session_id,''), 'c' || id) sid FROM clickouts WHERE created_at >= ? AND outcome = 'sent' AND COALESCE(utm_content,'') <> ''
        UNION ALL SELECT utm_content k, COALESCE(NULLIF(session_id,''), 'l' || id) sid FROM ins_leads WHERE created_at >= '` + since + `' AND COALESCE(utm_content,'') <> '') GROUP BY k`)) { const r = get(x.k); if (r) r.conversions += x.n; }
    let meta = { connected: false, error: "", currency: "" };
    if (metaAds) {
      try {
        const m = await metaAds(days);
        if (m && m.ok) {
          meta = { connected: true, error: "", currency: m.currency || "" };
          for (const a of m.ads || []) {
            const r = rows.get(String(a.ad || "").trim().toLowerCase()) || rows.get(String(a.adId || "")) || get(a.ad || a.adId);
            if (!r) continue;
            r.spend += a.spend || 0; r.impressions += a.impressions || 0; r.metaClicks += a.clicks || 0; r.matched = true; r.adId = a.adId; r.campaign = a.campaign;
          }
        } else meta.error = (m && m.error) || "";
      } catch (e) { meta.error = e.message; }
    }
    const minVisits = Math.max(20, Number(getSetting("strategist_min_visits")) || 100);
    const cur = meta.currency === "USD" || !meta.currency ? "$" : meta.currency + " ";
    const v = ownVerdicts([...rows.values()].map((r) => ({ ...r, formLeads: r.leads, clicks: r.visits, leads: r.conversions })), { minClicks: minVisits, currency: cur });
    const untagged = (() => { try { return db.prepare("SELECT COUNT(*) n FROM visits WHERE first_seen >= ? AND COALESCE(utm_content,'') = '' AND COALESCE(fbclid,'') <> ''").get(since).n; } catch { return 0; } })();
    return { days, minVisits, meta, untagged, account: { visits: v.account.clicks, conversions: v.account.leads, rate: v.account.rate, spend: v.account.spend },
      ads: v.ads.map((a) => ({ key: a.key, visits: a.visits, clickouts: a.clickouts, leads: a.formLeads, conversions: a.conversions, spend: a.spend, impressions: a.impressions,
        metaClicks: a.metaClicks, matched: a.matched, ctr: a.impressions ? a.metaClicks / a.impressions : null, rate: a.rate, low: a.low, high: a.high,
        costPerConversion: a.spend && a.conversions ? a.spend / a.conversions : null, verdict: a.verdict, evidence: a.evidence, campaign: a.campaign || "" })) };
  }

  /* ---------- the board: signal chips + watched brands' ads as cards, computed straight from the data ---------- */
  function board() {
    const signals = [], ads = [];
    const w = watch();
    const pct = (x) => Math.round(x || 0) + "%";            // trends.strategy shares are already 0-100
    const matches = (adv, name) => { const x = adv.toLowerCase(), n = name.toLowerCase(); return x === n || x.includes(n) || n.includes(x); };
    for (const c of cats()) {
      let r; try { r = trends.ranked(c.key); } catch { continue; }
      if (!r.latest || !(r.ads || []).length) continue;
      const st = trends.strategy(r.ads, c.query);
      const f = st.formats || {};
      const lead = Object.entries(f).sort((a, b) => b[1] - a[1])[0];
      if (lead) signals.push({ kind: "meta", tone: "neutral", text: c.label + ": " + lead[0] + " is " + pct(lead[1]) + " of top ads" });
      if (st.ctas && st.ctas[0]) signals.push({ kind: "meta", tone: "neutral", text: c.label + ": \u201c" + st.ctas[0][0] + "\u201d is the leading CTA" });
      if (st.withNumber) signals.push({ kind: "meta", tone: "neutral", text: pct(st.withNumber) + " of top " + c.label.toLowerCase() + " ads put a number in the copy" });
      if (st.phrases && st.phrases[0]) signals.push({ kind: "meta", tone: "neutral", text: "\u201c" + st.phrases[0][0] + "\u201d repeats in " + st.phrases[0][1] + " top ads" });
      const rising = r.ads.filter((a) => a.scores.rising > 0).length;
      if (rising) signals.push({ kind: "meta", tone: "good", text: rising + " " + c.label.toLowerCase() + " ads climbing this week" });
      const longr = r.ads.filter((a) => a.tags.includes("Long-running")).length;
      if (longr) signals.push({ kind: "meta", tone: "neutral", text: longr + " ads live 30+ days in " + c.label.toLowerCase() });
      for (const x of w) for (const a of r.ads) if (matches(a.advertiser, x.name)) ads.push({ ...a, category: c.label, of: r.latest.n, self: !!x.self, watched: x.name });
    }
    for (const x of w) {
      const mine = ads.filter((a) => a.watched === x.name);
      if (!mine.length) continue;
      const up = mine.filter((a) => a.scores.rising > 0).length;
      signals.push({ kind: "watch", tone: up ? "good" : "neutral", text: x.name + ": " + mine.length + " ads in scans" + (up ? ", " + up + " rising" : "") });
    }
    const since = (d) => new Date(Date.now() - d * DAY).toISOString();
    try {
      const a = db.prepare("SELECT SUM(outcome='sent') s FROM clickouts WHERE created_at >= ?").get(since(7)).s || 0;
      const b = db.prepare("SELECT SUM(outcome='sent') s FROM clickouts WHERE created_at >= ? AND created_at < ?").get(since(14), since(7)).s || 0;
      if (a || b) signals.push({ kind: "funnel", tone: a >= b ? "good" : "bad", text: "Click-outs " + a + " this week vs " + b + " last week" });
      const blocked = db.prepare("SELECT COUNT(*) n FROM clickouts WHERE created_at >= ? AND outcome='blocked'").get(since(7)).n || 0;
      if (blocked) signals.push({ kind: "funnel", tone: "bad", text: blocked + " visitors from blocked states this week" });
    } catch {}
    try {
      const n = db.prepare("SELECT COUNT(*) n FROM ins_leads WHERE created_at >= ?").get(since(7)).n || 0;
      if (n) signals.push({ kind: "funnel", tone: "good", text: n + " leads this week" });
    } catch {}
    const verdict = (a) => (a.scores.rising >= 0.15 ? "RISING" : a.tags.includes("Scaled") && a.tags.includes("Long-running") ? "PROVEN" : a.tags.includes("Long-running") ? "STEADY" : a.scores.impressions >= 0.6 ? "STRONG" : "NEW");
    const cards = ads.sort((a, b) => b.scores.best - a.scores.best).slice(0, 9).map((a) => ({ advertiser: a.advertiser, category: a.category, rank: a.rank, of: a.of, media: a.media,
      cta: a.cta, start: a.start, copies: a.dup, tags: a.tags, img: a.img, host: a.host, self: a.self, verdict: verdict(a),
      copy: (a.copy || [])[0] ? String(a.copy[0]).slice(0, 140) : "", impressions: Math.round(a.scores.impressions * 100), rising: Math.round(a.scores.rising * 100), held: Math.round(a.scores.sustained * 100) }));
    return { signals: signals.slice(0, 24), board: cards };
  }

  /* ---------- everything the strategist is allowed to know, as labelled blocks ---------- */
  function grounding() {
    const blocks = [];
    const b = brand();
    if (b) blocks.push({ id: "brand", label: "Brand profile", text: JSON.stringify(b) });
    const w = watch();
    const matches = (adv, name) => { const x = adv.toLowerCase(), n = name.toLowerCase(); return x === n || x.includes(n) || n.includes(x); };
    const perCat = [];
    for (const c of cats()) {
      let r; try { r = trends.ranked(c.key); } catch { continue; }
      if (!r.latest || !(r.ads || []).length) continue;
      perCat.push({ c, r });
      const brief = (a) => ({ rank: a.rank, advertiser: a.advertiser, media: a.media, cta: a.cta, live_since: a.start, copies: a.dup, tags: a.tags,
        scores: a.scores, copy: (a.copy || []).slice(0, 3).join(" | ").slice(0, 300), landing: a.host });
      const best = r.ads.slice().sort((x, y) => y.scores.best - x.scores.best).slice(0, 12).map(brief);
      const rising = r.ads.filter((a) => a.scores.rising > 0).sort((x, y) => y.scores.rising - x.scores.rising).slice(0, 8).map(brief);
      blocks.push({ id: "trends:" + c.key, label: "Trending ads · " + c.label + " (" + String(r.latest.at || "").slice(0, 10) + ", " + r.latest.n + " ads, " + (r.history.days || 1) + " days of history)",
        text: JSON.stringify({ category: c.label, latest_scan: r.latest, history: r.history, top_by_best: best, rising_this_week: rising, patterns: trends.strategy(r.ads, c.query) }) });
    }
    for (const x of w) {
      const hits = [];
      for (const { c, r } of perCat) for (const a of r.ads) if (matches(a.advertiser, x.name)) hits.push({ category: c.label, rank: a.rank, of: r.latest.n, media: a.media, cta: a.cta,
        live_since: a.start, copies: a.dup, tags: a.tags, rising: a.scores.rising, copy: (a.copy || []).slice(0, 3).join(" | ").slice(0, 300), landing: a.host });
      blocks.push({ id: "watch:" + x.name.toLowerCase(), label: (x.self ? "Your ads · " : "Watchlist · ") + x.name + " (" + hits.length + " ads in scans)",
        text: JSON.stringify({ name: x.name, own_brand: !!x.self, domain: x.domain || "", ads_in_latest_scans: hits.slice(0, 25) }), empty: !hits.length });
    }
    try {
      const v = detail().videos.slice(0, 15).map((x) => ({ video_rank: x.videoRank, score: x.score, advertiser: x.advertiser, category: x.category, rank: x.rank, of: x.of,
        live_days: x.liveDays, copies: x.copies, momentum: x.momentum, cta: x.cta, copy: x.copy.slice(0, 2).join(" | ").slice(0, 240),
        breakdown: x.parts.map((p) => p.label + " " + p.pts + "/" + p.max).join(", ") }));
      const notes = db.prepare("SELECT ad_id, json FROM strat_video_notes ORDER BY at DESC LIMIT 6").all().map((r) => { const j = JSON.parse(r.json); return { ad: r.ad_id, hook: j.hook, angle: j.angle, format: j.format, scores: j.scores }; });
      if (v.length) blocks.push({ id: "videos", label: "Video ranking (" + v.length + " top videos)", text: JSON.stringify({ how_scored: "placement 40, momentum 20, staying power 20, longevity 10, scaling 10", videos: v, ai_breakdowns: notes }) });
    } catch {}
    const since = (d) => new Date(Date.now() - d * DAY).toISOString();
    try {
      const rows = db.prepare(`SELECT COALESCE(NULLIF(utm_content,''),'(no ad tag)') ad, COALESCE(NULLIF(utm_campaign,''),'') campaign,
        SUM(outcome='sent') sent, COUNT(*) visits FROM clickouts WHERE created_at >= ? GROUP BY ad, campaign ORDER BY sent DESC LIMIT 25`).all(since(30));
      const week = db.prepare("SELECT SUM(outcome='sent') sent, COUNT(*) n FROM clickouts WHERE created_at >= ?").get(since(7));
      if (rows.length) blocks.push({ id: "clickouts", label: "Your click-outs by ad (30 days)", text: JSON.stringify({ last_7_days: week, by_ad_30_days: rows }) });
    } catch {}
    try {
      const rows = db.prepare(`SELECT COALESCE(NULLIF(utm_content,''),'(no ad tag)') ad, COALESCE(NULLIF(utm_campaign,''),'') campaign, COUNT(*) leads
        FROM ins_leads WHERE created_at >= ? GROUP BY ad, campaign ORDER BY leads DESC LIMIT 25`).all(since(30));
      if (rows.length) blocks.push({ id: "leads", label: "Your leads by ad (30 days)", text: JSON.stringify(rows) });
    } catch {}
    return blocks;
  }

  const SYSTEM = [
    "You are Ferum, a senior performance-creative strategist for a US lead-generation business that runs Meta ads.",
    "Answer ONLY from the DATA blocks provided. Never invent numbers, advertisers, ads, spend or results. Ad Library order is by impressions; it does not show spend or conversions — say so when it matters.",
    "If the data needed to answer is missing (no scans yet, a competitor with no ads in scans, no click-out or lead data for an ad), say exactly what is missing and the one step in Ferum that collects it (e.g. 'run Send to Ferum on the Auto insurance search', 'tag ads with utm_content').",
    "Be specific and practical: name ads by advertiser and rank, quote short phrases from copy, give hooks/angles the creative team can shoot this week.",
    "For kill/iterate/scale use our own click-outs and leads per ad when present; use competitor longevity, copies and rising as market signals, not proof.",
    "Stay within insurance/finance ad rules: no guaranteed savings, no fake urgency, no implying government affiliation; flag risky claims you see.",
    "Return JSON shaped for cards (the page draws them; keep every string short):",
    "{\"verdict\": {\"tag\": one of SCALE|ITERATE|KILL|TEST|WATCH|NEED DATA, \"line\": one sentence},",
    " \"metrics\": [up to 5 {\"label\", \"value\", \"delta\" (e.g. '+12 pts', '#10 → #2', or ''), \"tone\": good|bad|neutral}] — only numbers present in DATA,",
    " \"table\": {\"title\", \"rows\": [up to 6 {\"label\", \"value\", \"badge\" (short, e.g. 'rising', '3 competitors', 'untested', 'long-running')}]} or null,",
    " \"ads\": [up to 3 {\"advertiser\", \"rank\", \"category\", \"tag\": SCALE|ITERATE|KILL|WATCH, \"note\"}] — ads from DATA worth looking at, or [],",
    " \"read\": one or two sentences of creative reasoning (the 'why'),",
    " \"next\": [up to 3 concrete tests or actions for this week],",
    " \"sources\": [ids of the DATA blocks you actually used], \"confidence\": 0-100 (low when data is thin), \"follow_ups\": [2-3 short next questions]}",
  ].join("\n");

  async function ask(q) {
    const { key, model } = ai();
    const blocks = grounding();
    try {
      const vb = verdictBoard();
      const pick = (v) => ({ advertiser: v.advertiser, category: v.category, verdict: v.verdict, confidence: v.confidence, rank: v.stats.latestRank, of: v.stats.latestOf,
        media: v.media, copy: (v.copy || [])[0] ? String(v.copy[0]).slice(0, 160) : "", evidence: v.evidence });
      if (vb.verdicts.length) blocks.push({ id: "verdicts", label: "Ad verdicts from scan history", text: JSON.stringify({ rules: "WORKING = top 40% in 70%+ of scans over 7+ days; GAINING/FADING = ±15 percentile pts in ~7 days; GONE = missing from 2 deep-enough scans; TOO EARLY = <3 scans and <7 days",
        counts: vb.verdictCounts, working_or_gaining: vb.verdicts.filter((v) => ["WORKING", "GAINING", "LIKELY WORKING"].includes(v.verdict)).slice(0, 15).map(pick),
        fading: vb.verdicts.filter((v) => v.verdict === "FADING").slice(0, 8).map(pick) }) });
      if (vb.saved.length) blocks.push({ id: "saved", label: "Saved ads (" + vb.saved.length + ")", text: JSON.stringify(vb.saved.slice(0, 25).map((v) => ({ id: v.id, note: v.note, ...pick({ ...v, stats: v.stats || {}, copy: v.copy || [] }) }))) });
    } catch (e) { console.error("[strategy] verdict grounding:", e.message); }
    try {
      const o = await ownAds(30);
      if (o.ads.length) blocks.push({ id: "own", label: "Your ads' real results (30 days" + (o.meta.connected ? ", with Meta spend" : "") + ")",
        text: JSON.stringify({ rule: "verdict uses a 90% Wilson interval on conversions per visit vs your average; min " + o.minVisits + " visits", account: o.account, ads: o.ads.slice(0, 25).map((a) => ({ ad: a.key, visits: a.visits, conversions: a.conversions, rate: a.rate, spend: a.spend, cost_per_conversion: a.costPerConversion, verdict: a.verdict, evidence: a.evidence })) }) });
    } catch (e) { console.error("[strategy] own grounding:", e.message); }
    const usable = blocks.filter((b) => !b.empty);
    const hist = db.prepare("SELECT role, text FROM strat_chat ORDER BY id DESC LIMIT 6").all().reverse();
    const data = blocks.map((b) => "### DATA [" + b.id + "] " + b.label + "\n" + b.text).join("\n\n") || "(no data in Ferum yet)";
    const contents = [
      ...hist.map((h) => ({ role: h.role === "assistant" ? "model" : "user", parts: [{ text: String(h.text).slice(0, 2500) }] })),
      { role: "user", parts: [{ text: "Today is " + new Date().toISOString().slice(0, 10) + ".\n\n" + data + "\n\n### QUESTION\n" + q }] },
    ];
    let out;
    if (!key) out = { verdict: { tag: "NEED DATA", line: "Ferum's AI isn't connected yet. Add the Gemini key in Settings, then ask again." }, sources: [], follow_ups: [] };
    else out = await gemini({ key, model, system: SYSTEM, contents, maxTokens: 2500 });
    const ids = new Set((Array.isArray(out.sources) ? out.sources : []).map(String));
    let used = blocks.filter((b) => ids.has(b.id));
    if (!used.length && key) used = usable;
    const sources = used.map((b) => ({ id: b.id, label: b.label }));
    const card = cleanCard(out);
    const at = new Date().toISOString();
    db.prepare("INSERT INTO strat_chat (at, role, text, sources) VALUES (?, 'user', ?, NULL)").run(at, q);
    db.prepare("INSERT INTO strat_chat (at, role, text, sources) VALUES (?, 'assistant', ?, ?)").run(at, JSON.stringify(card), JSON.stringify(sources));
    return { ok: true, card, sources, available: usable.length, missing: blocks.filter((b) => b.empty).map((b) => b.label) };
  }

  async function draftFromSite(url) {
    const site = await readSite(url);
    const host = new URL(site.url).hostname.replace(/^www\./, "");
    const fallback = cleanBrand({ url: site.url, name: site.siteName || clip(site.title.split(/[|\-–—:]/)[0], 60) || host, context: site.description, tagline: site.description });
    const { key, model } = ai();
    if (!key) return { ok: true, brand: fallback, note: "Read the page; add the Gemini key in Settings for the full profile." };
    const prompt = "Website: " + site.url + "\nTitle: " + site.title + "\nDescription: " + site.description + "\n\nPAGE TEXT:\n" + site.text +
      "\n\nFrom this page only, draft the brand profile. Return JSON {name, industry, tagline, context (2-3 sentences: what they do and for whom), audience (who buys), story (3-4 sentences in the brand's voice), categories (product/service lines, short), usps (unique selling points, each one short sentence)}. Use only what the page supports; leave a field empty rather than guess.";
    const out = await gemini({ key, model, system: "You extract factual brand profiles from website text. JSON only.", contents: [{ role: "user", parts: [{ text: prompt }] }] });
    return { ok: true, brand: cleanBrand({ ...fallback, ...out, url: site.url }) };
  }

  async function suggest() {
    const seen = seenAdvertisers();
    const b = brand();
    const { key, model } = ai();
    let ai_list = [];
    if (key && b) {
      try {
        const out = await gemini({ key, model, system: "You are a market analyst. JSON only.", contents: [{ role: "user", parts: [{ text:
          "Brand: " + JSON.stringify(b) + "\nAdvertisers seen in our Meta Ad Library scans: " + JSON.stringify(seen.slice(0, 25).map((s) => s.name)) +
          "\n\nList up to 8 US companies that compete with this brand for the same buyer on paid social (prefer ones from the scan list when they fit). Return JSON {competitors:[{name, domain, why (max 12 words)}]}." }] }] });
        ai_list = (out.competitors || []).slice(0, 8).map((c) => ({ name: clip(c.name, 60), domain: clip(c.domain, 80), why: clip(c.why, 120) })).filter((c) => c.name);
      } catch (e) { console.error("[strategy] suggest:", e.message); }
    }
    const key2 = (n) => n.toLowerCase();
    const merged = new Map();
    for (const c of ai_list) { const s = seen.find((x) => key2(x.name).includes(key2(c.name)) || key2(c.name).includes(key2(x.name))); merged.set(key2(c.name), { ...c, ads: s ? s.ads : 0, bestRank: s ? s.bestRank : null, from: "ai" }); }
    for (const s of seen.slice(0, 12)) if (![...merged.values()].some((m) => key2(m.name).includes(key2(s.name)) || key2(s.name).includes(key2(m.name))))
      merged.set(key2(s.name), { name: s.name, domain: s.domain, why: "Seen in your " + s.categories.join(", ") + " scans", ads: s.ads, bestRank: s.bestRank, from: "scans" });
    return [...merged.values()];
  }

  async function handle(req, res, method, url) {
    const path = url.split("?")[0];
    if (!(path === "/admin/strategy" || path.startsWith("/api/admin/strategy"))) return false;
    if (!isAuthed(req)) {
      if (path === "/admin/strategy") { res.writeHead(302, { Location: "/admin/login" }); res.end(); } else send(res, 401, { error: "unauthorized" });
      return true;
    }
    const nc = { "Cache-Control": "no-store" };
    try {
      if (method === "GET" && path === "/admin/strategy") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...nc }); res.end(PAGE); return true; }
      if (method === "GET" && path === "/api/admin/strategy") {
        const chat = db.prepare("SELECT id, at, role, text, sources FROM strat_chat ORDER BY id DESC LIMIT 40").all().reverse()
          .map((m) => { let card = null; if (m.role === "assistant") { try { card = cleanCard(JSON.parse(m.text)); } catch { card = cleanCard({ read: m.text }); } }
            return { id: m.id, at: m.at, role: m.role, text: m.role === "user" ? m.text : "", card, sources: m.sources ? JSON.parse(m.sources) : [] }; });
        const blocks = grounding();
        send(res, 200, { ok: true, brand: brand(), watch: watch(), seen: seenAdvertisers(), chat, aiReady: !!ai().key, ...board(), ...detail(),
          analysed: db.prepare("SELECT ad_id FROM strat_video_notes").all().map((r) => r.ad_id), ...verdictBoard(),
          data: blocks.map((b) => ({ id: b.id, label: b.label, empty: !!b.empty })) }, nc);
        return true;
      }
      if (method !== "POST") { send(res, 404, { error: "not found" }); return true; }
      const body = await readBody(req, 256 * 1024);
      if (path === "/api/admin/strategy/fetch") { send(res, 200, await draftFromSite(body.url), nc); return true; }
      if (path === "/api/admin/strategy/brand") {
        const b = cleanBrand(body.brand || {});
        if (!b.name) { send(res, 200, { ok: false, error: "The brand needs a name." }); return true; }
        setSetting("strategist_brand", JSON.stringify(b));
        const w = watch();
        if (!w.some((x) => x.self)) setSetting("strategist_watch", JSON.stringify([{ name: b.name, domain: b.url ? new URL(b.url).hostname.replace(/^www\./, "") : "", self: true }, ...w]));
        send(res, 200, { ok: true, brand: b }); return true;
      }
      if (path === "/api/admin/strategy/suggest") { send(res, 200, { ok: true, suggestions: await suggest() }, nc); return true; }
      if (path === "/api/admin/strategy/watch") {
        const w = (Array.isArray(body.watch) ? body.watch : []).slice(0, 20).map((x) => ({ name: clip(x.name, 60), domain: clip(x.domain, 80), self: !!x.self })).filter((x) => x.name);
        setSetting("strategist_watch", JSON.stringify(w)); send(res, 200, { ok: true, watch: w }); return true;
      }
      if (path === "/api/admin/strategy/ask") {
        const q = clip(body.q, 1000);
        if (!q) { send(res, 200, { ok: false, error: "Ask a question first." }); return true; }
        send(res, 200, await ask(q), nc); return true;
      }
      if (path === "/api/admin/strategy/video") { send(res, 200, await analyseVideo(clip(body.id, 40)), nc); return true; }
      if (path === "/api/admin/strategy/save") {
        const ids = [...new Set([...(Array.isArray(body.ids) ? body.ids.map((x) => String(x).replace(/\D/g, "")) : []), ...parseAdIds(body.text)])].filter((x) => /^\d{6,25}$/.test(x)).slice(0, 200);
        if (!ids.length) { send(res, 200, { ok: false, error: "No Ad Library IDs found. Paste Ad Library links (…?id=123…) or the ID numbers." }); return true; }
        const at = new Date().toISOString();
        const ins = db.prepare("INSERT INTO strat_saved (ad_id, saved_at, note) VALUES (?, ?, ?) ON CONFLICT(ad_id) DO UPDATE SET note = COALESCE(NULLIF(excluded.note,''), strat_saved.note)");
        for (const id of ids) ins.run(id, at, clip(body.note, 200));
        send(res, 200, { ok: true, ...verdictBoard(), added: ids.length }, nc); return true;
      }
      if (path === "/api/admin/strategy/unsave") { db.prepare("DELETE FROM strat_saved WHERE ad_id = ?").run(String(body.id || "")); send(res, 200, { ok: true, ...verdictBoard() }, nc); return true; }
      if (path === "/api/admin/strategy/own") { send(res, 200, { ok: true, ...(await ownAds(Math.min(90, Math.max(1, Number(body.days) || 30)))) }, nc); return true; }
      if (path === "/api/admin/strategy/clear") { db.exec("DELETE FROM strat_chat"); send(res, 200, { ok: true }); return true; }
      send(res, 404, { error: "not found" }); return true;
    } catch (e) {
      console.error("[strategy]", e.message);
      send(res, 200, { ok: false, error: e.message }); return true;
    }
  }
  return { handle, grounding, seenAdvertisers, verdictsAll, ownAds };
}
