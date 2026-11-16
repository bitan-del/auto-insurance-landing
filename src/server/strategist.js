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

const PAGE = fs.readFileSync(new URL("./strategist-page.html", import.meta.url), "utf8");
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
async function gemini({ key, model, system, contents, json = true, maxTokens = 2000 }) {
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

export function createStrategist({ db, isAuthed, send, readBody, getSetting, setSetting, trends, categories }) {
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
        send(res, 200, { ok: true, brand: brand(), watch: watch(), seen: seenAdvertisers(), chat, aiReady: !!ai().key, ...board(),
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
      if (path === "/api/admin/strategy/clear") { db.exec("DELETE FROM strat_chat"); send(res, 200, { ok: true }); return true; }
      send(res, 404, { error: "not found" }); return true;
    } catch (e) {
      console.error("[strategy]", e.message);
      send(res, 200, { ok: false, error: e.message }); return true;
    }
  }
  return { handle, grounding, seenAdvertisers };
}
