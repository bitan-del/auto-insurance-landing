/* ==========================================================================
   JEV COMPARE — which creative will work better / which video will get more leads.

   Two engines since 14 Nov 2026 (owner): Jev (below) and Gemini (gemini-video.js: Flash breakdown + Gemini
   Decisions watching the full video with sound). Both run side by side on the same creatives; the panel shows
   each engine's ranking, a combined ranking, whether they agree, Meta policy risk and what the run cost.
   "Sale" now means a lead: a completed quote request (auto insurance, not orders).

   Jev is TypeSafe's System One model (docs.typesafe.ai). Since Jev 1.13/1.14 (Oct 2026) it reads images
   itself: each picture goes in the request's `assets` map (base64 JPEG/PNG, 280-1568 px a side) and is
   referenced by its key from the state; requests carry `TypeSafe-Danger-Zone-Images: true`. TypeSafe calls
   this "Dreamer-ready", not production-ready, so the panel says so. There is no video input: TypeSafe's
   advice is to send frames in order with their times, which is what the browser extracts and sends here.

   One request per comparison, everything evaluated against the same state (all creatives at once):
     best        Choice over the creatives — Jev's direct pick, with a calibrated probability for each;
     worth_<k>   Noul — is creative k worth a test budget;
     <dim>_<k>   Score 0-4 per creative on atomic dimensions (images: scroll-stop, clarity, trust, fit;
                 videos: 3-second hook, clarity, trust, call to action). Code combines them with fixed
                 weights (TypeSafe's composite-scoring pattern), so the ranking is not one opaque number.
   Jev takes at most 4 videos per request (64k tokens): with 5-10 videos it scores them in groups of up to 4
   and ranks on the scores alone (its direct pick only exists within one request).

   Routes (admin only): POST /api/admin/jev/compare, GET /api/admin/jev/compare/runs,
   GET /api/admin/jev/compare/thumb?id=, POST /api/admin/jev/compare/delete, POST /api/admin/jev/compare/context.
   The Jev key is the existing write-only `jev_api_key` setting (POST /api/admin/jev/key).
   ========================================================================== */
import crypto from "node:crypto";
import { runGemini, uploadVideo, combine, costOf, GEMINI_BASE, MAX_VIDEO_BYTES, leadsQuestion, parseLeads } from "./gemini-video.js";

/* Sales per $100 = leads per $100 (the engines' estimate) x partner clicks per lead x purchases per partner click.
   The last two are the owner's numbers (editable in the panel) until partner postbacks report real purchases. */
export const DEFAULT_FUNNEL = { clickRate: 0.6, buyRate: 0.05 };

const JEV_ENDPOINT = process.env.JEV_ENDPOINT || "https://api.typesafe.ai/v1/systemone";

export const LIMITS = { image: { min: 2, max: 6, frames: 1 }, video: { min: 2, max: 10, frames: 8 } };
const JEV_VIDEOS_PER_REQUEST = 4;
const MAX_FRAME_B64 = 4 * 1024 * 1024;      // per frame, base64 characters (~3 MB of JPEG)
const MAX_TOTAL_B64 = 24 * 1024 * 1024;     // per comparison; TypeSafe's whole-request limit is 32 MiB

/* Atomic dimensions, 5 ordered levels each (Score criteria: position = score, 0..4). */
const LEVELS = (worst, low, mid, good, best) => [worst, low, mid, good, best];
export const DIMS = {
  image: [
    ["stop", 0.35, "Scroll-stopping power: would this make someone scrolling a Facebook or Instagram feed stop and look?",
      LEVELS("easy to scroll past: nothing stands out", "weak: a quick glance at most", "average: noticeable but ordinary",
        "strong: a clear visual or headline that makes people stop", "exceptional: very hard to scroll past")],
    ["clarity", 0.25, "Clarity: can a viewer tell within two seconds what is offered and why it matters to them?",
      LEVELS("unclear what is offered", "takes effort to work out", "understandable after a moment",
        "clear offer and benefit at a glance", "instantly obvious offer, benefit and next step")],
    ["trust", 0.20, "Credibility: does it look trustworthy and believable, without exaggerated or suspicious claims?",
      LEVELS("looks like a scam or makes unbelievable claims", "doubtful", "neutral", "credible", "highly credible and reassuring")],
    ["fit", 0.20, "Audience fit: does it speak to the target audience described in the state, in their language and situation?",
      LEVELS("wrong audience", "weak fit", "generic fit", "good fit", "made for exactly this audience")],
  ],
  video: [
    ["hook", 0.35, "The first three seconds (frames at 3 seconds or earlier): would they make someone scrolling Reels or a feed keep watching?",
      LEVELS("no hook: easy to scroll past", "weak hook", "average hook", "strong hook", "exceptional hook: very hard to skip")],
    ["clarity", 0.25, "Clarity across the frames: is it clear what is offered and why it matters to the viewer?",
      LEVELS("unclear what is offered", "takes effort to work out", "understandable", "clear offer and benefit", "instantly obvious offer and benefit")],
    ["trust", 0.15, "Credibility: does it look trustworthy and believable, without exaggerated or suspicious claims?",
      LEVELS("looks like a scam or makes unbelievable claims", "doubtful", "neutral", "credible", "highly credible and reassuring")],
    ["cta", 0.25, "The ending (last frames): is there a clear call to action telling the viewer what to do next?",
      LEVELS("no call to action", "vague or hidden call to action", "a call to action is present", "clear call to action", "clear, compelling call to action with a reason to act now")],
  ],
};

export const DEFAULT_CONTEXT = {
  product: "Auto insurance quotes for US drivers: a free comparison, the visitor clicks through to compare insurers' rates",
  audience: "US drivers aged 25-65 on Facebook and Instagram, outside AK, CA, ND, NV, SD and WY",
  notes: [
    "From a Nov 2026 scan of the top ~500 US auto insurance ads in the Meta Ad Library:",
    "short primary text (about 70 characters) with one clear promise, such as comparing rates in minutes;",
    "one specific number (a dollar amount or a percentage) where the offer allows it;",
    "naming a state or a group of drivers;",
    "a Get Quote button; statements rather than questions;",
    "simple static images win as often as video; long-running winners use a free comparison tool angle.",
  ].join(" "),
};

const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
const ref = () => "asset-" + crypto.randomUUID();
const letter = (i) => String.fromCharCode(65 + i);   // A, B, C...

/* Build the TypeSafe request for one comparison. Exported for the fixture test. */
export function buildRequest(kind, items, ctx, { maxFrames, noBest } = {}) {
  const assets = {};
  const creatives = {};
  const keys = items.map((_, i) => letter(i));
  items.forEach((it, i) => {
    const k = keys[i];
    const frames = maxFrames ? thinFrames(it.frames, maxFrames) : it.frames;
    const c = { name: clip(it.name, 80) || "Creative " + k };
    if (it.caption) c.ad_text = clip(it.caption, 1500);
    if (kind === "image") {
      const r = ref(); assets[r] = { type: "image", format: frames[0].format, data_base64: frames[0].b64 };
      c.image = r;
    } else {
      if (it.duration) c.length_seconds = Math.round(Number(it.duration) * 10) / 10;
      c.frames_in_order = frames.map((f) => {
        const r = ref(); assets[r] = { type: "image", format: f.format, data_base64: f.b64 };
        return { at_second: Math.round(Number(f.t) * 10) / 10, frame: r };
      });
    }
    creatives[k] = c;
  });
  const what = kind === "image" ? "ad image" : "video ad (shown as frames in time order)";
  const state = {
    task: "Compare these Facebook and Instagram " + what + "s before any money is spent on them.",
    product: clip(ctx.product, 400),
    audience: clip(ctx.audience, 400),
    goal: "the most leads (completed quote requests) for the money spent",
    ...(ctx.notes ? { what_works_in_this_market: clip(ctx.notes, 1500) } : {}),
    creatives,
  };
  const questions = noBest ? {} : {
    best: {
      type: "choice",
      instructions: kind === "image"
        ? "Which of these creatives will work best as a paid ad for this product and audience: the most leads (completed quote requests) for the money spent?"
        : "Which of these videos will get the most leads (completed quote requests) for the money spent on this product and audience?",
      criteria: Object.fromEntries(keys.map((k) => [k, "`creatives." + k + "` (" + creatives[k].name + ")"])),
    },
  };
  for (const k of keys) {
    questions["worth_" + k] = {
      type: "noul",
      instructions: "Is `creatives." + k + "` worth a small test budget for this product, audience and goal?",
      criteria: { true: "worth testing: likely to bring leads at a reasonable cost", false: "not worth testing: likely to waste the budget" },
    };
    for (const [dim, , q, levels] of DIMS[kind]) {
      questions[dim + "_" + k] = { type: "score", instructions: "Rate `creatives." + k + "`. " + q, criteria: levels };
    }
    questions["leads_" + k] = leadsQuestion("`creatives." + k + "`");
  }
  return { model: "jev-latest", state, questions, assets };
}

/* Keep the opening frames (the hook) and the last one (the call to action) when frames must be dropped. */
function thinFrames(frames, n) {
  if (frames.length <= n) return frames;
  const keep = new Set([0, frames.length - 1]);
  for (let i = 1; keep.size < n && i < frames.length - 1; i++) keep.add(i);
  return frames.filter((_, i) => keep.has(i));
}

/* Turn Jev's answers into a ranking: Jev's pick decides the order; the composite explains it. */
export function summarise(kind, items, answers) {
  const keys = items.map((_, i) => letter(i));
  const best = answers.best || {};
  const probs = best.probabilities || {};
  const rows = keys.map((k, i) => {
    const scores = {};
    let w = 0, s = 0;
    for (const [dim, wt] of DIMS[kind]) {
      const a = answers[dim + "_" + k];
      if (a && typeof a.score === "number") {
        const v = Math.max(0, Math.min(1, a.score / 4));   // expected level 0..4 -> 0..1
        scores[dim] = { value: Math.round(v * 100) / 100, confidence: a.confidence ?? null };
        w += wt; s += wt * v;
      }
    }
    const worth = answers["worth_" + k];
    return { key: k, name: items[i].name, pBest: typeof probs[k] === "number" ? probs[k] : null,
      composite: w ? Math.round((s / w) * 100) / 100 : null, worth: worth && typeof worth.noul === "number" ? worth.noul : null,
      leads100: parseLeads(answers["leads_" + k]), scores };
  });
  rows.sort((a, b) => (b.pBest ?? -1) - (a.pBest ?? -1) || (b.composite ?? -1) - (a.composite ?? -1));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return { best: best.choice || (rows[0] && rows[0].key) || null, bestConfidence: best.confidence ?? null, ranking: rows };
}

/* Validate what the browser sent: names, captions and frames it already resized to Jev's limits. */
function cleanItems(kind, raw) {
  const lim = LIMITS[kind];
  if (!Array.isArray(raw) || raw.length < lim.min || raw.length > lim.max)
    throw new Error("Add " + lim.min + " to " + lim.max + " " + (kind === "image" ? "images" : "videos") + " to compare.");
  let total = 0;
  const items = raw.map((it, i) => {
    const frames = (Array.isArray(it.frames) ? it.frames : []).slice(0, lim.frames).map((f) => {
      const format = String(f.format || "").toLowerCase();
      const b64 = String(f.b64 || "");
      if (!["jpg", "jpeg", "png"].includes(format)) throw new Error("Frames must be JPEG or PNG.");
      if (!b64 || b64.length > MAX_FRAME_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error("A frame of creative " + letter(i) + " is too large or not base64.");
      total += b64.length;
      return { format, b64, t: Number(f.t) || 0 };
    });
    if (!frames.length) throw new Error("Creative " + letter(i) + " has no picture.");
    // a video already uploaded to Gemini (POST /api/admin/jev/compare/upload): only Google's own file addresses
    let video = null;
    if (kind === "video" && it.video && typeof it.video.uri === "string") {
      const mime = String(it.video.mime || "").toLowerCase();
      if (!it.video.uri.startsWith(GEMINI_BASE + "/") || !/^video\/[a-z0-9.+-]+$/.test(mime)) throw new Error("Video " + letter(i) + " has a bad Gemini file address.");
      video = { uri: it.video.uri, mime };
    }
    return { name: clip(it.name, 80).trim() || "Creative " + letter(i), caption: clip(it.caption, 1500).trim(), duration: Number(it.duration) || null, frames, video };
  });
  if (total > MAX_TOTAL_B64) throw new Error("These creatives are too large together. Compare fewer, or shorter videos.");
  return items;
}

export function createJevCompare({ db, getSetting, setSetting, isAuthed, send, readBody }) {
  db.exec(`CREATE TABLE IF NOT EXISTS jev_compare_runs (id TEXT PRIMARY KEY, at TEXT, kind TEXT, context TEXT, items TEXT, result TEXT, model TEXT, usage TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS jev_images (id TEXT PRIMARY KEY, data BLOB, type TEXT)`);
  const qThumbPut = db.prepare("INSERT OR REPLACE INTO jev_images (id, data, type) VALUES (?, ?, ?)");
  const qThumbGet = db.prepare("SELECT data, type FROM jev_images WHERE id = ?");

  const context = () => {
    try { return { ...DEFAULT_CONTEXT, ...(JSON.parse(getSetting("jev_compare_context") || "{}") || {}) }; } catch { return { ...DEFAULT_CONTEXT }; }
  };

  const funnel = () => {
    try { const f = JSON.parse(getSetting("jev_compare_funnel") || "{}") || {}; return { ...DEFAULT_FUNNEL, ...f, custom: !!(f.clickRate != null || f.buyRate != null) }; }
    catch { return { ...DEFAULT_FUNNEL, custom: false }; }
  };
  /* The site's own record so far: completed leads, and partner clicks (offer-page clicks + direct single-offer links). */
  const siteRecord = () => {
    const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
    const n = (sql) => { try { return db.prepare(sql).get().n || 0; } catch { return 0; } };
    const leads = has("ins_leads") ? n("SELECT COUNT(*) n FROM ins_leads") : 0;
    const clicks = (has("ins_offer_clicks") ? n("SELECT COUNT(*) n FROM ins_offer_clicks") : 0) + (has("clickouts") ? n("SELECT COUNT(*) n FROM clickouts WHERE outcome = 'sent'") : 0);
    return { leads, clicks };
  };

  async function ask(body, longContext) {
    const key = getSetting("jev_api_key");
    if (!key) throw new Error("Jev key not set");
    const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json", "TypeSafe-Danger-Zone-Images": "true" };
    if (longContext) headers["TypeSafe-Danger-Zone-Long-Context"] = "true";
    let last = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await fetch(JEV_ENDPOINT, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
      const j = await r.json().catch(() => null);
      if (r.ok && j && j.answers) return j;
      const detail = j && (j.detail || j.error || j.message);
      const msg = typeof detail === "string" ? detail : JSON.stringify(detail || "");
      last = new Error("jev " + r.status + ": " + msg.slice(0, 200));
      last.status = r.status; last.tooLong = /max_tokens_exceeded/.test(msg);
      if (!(r.status === 429 || r.status === 529 || r.status >= 500)) throw last;
      await new Promise((res) => setTimeout(res, 800 * 2 ** attempt));
    }
    throw last;
  }

  /* Too long for the context: first the long-context header, then (videos) fewer frames per video. */
  async function compare(kind, items, ctx) {
    const attempts = kind === "video" ? [[null, false], [null, true], [5, true], [3, true]] : [[null, false], [null, true]];
    let last = null;
    for (const [maxFrames, long] of attempts) {
      try { return { res: await ask(buildRequest(kind, items, ctx, { maxFrames }), long), framesPerVideo: maxFrames, longContext: long }; }
      catch (e) { last = e; if (!e.tooLong) throw e; }
    }
    throw last;
  }

  /* Jev over any number of creatives: one request when they fit (its direct pick + scores), else groups of up to
     JEV_VIDEOS_PER_REQUEST scored without a pick, ranked on composite then "worth". Keys stay global (A..J). */
  async function runJev(kind, items, ctx) {
    if (kind === "image" || items.length <= JEV_VIDEOS_PER_REQUEST) {
      const out = await compare(kind, items, ctx);
      return { summary: summarise(kind, items, out.res.answers), framesPerVideo: out.framesPerVideo, longContext: out.longContext,
        usage: { in: (out.res.usage && out.res.usage.input_tokens) || 0, out: 0 }, model: out.res.model || "" };
    }
    const rows = [];
    let usageIn = 0, framesPerVideo = null, longContext = false, model = "";
    for (let o = 0; o < items.length; o += JEV_VIDEOS_PER_REQUEST) {
      const group = items.slice(o, o + JEV_VIDEOS_PER_REQUEST);
      const attempts = [[null, false], [null, true], [5, true], [3, true]];
      let out = null, last = null;
      for (const [maxFrames, long] of attempts) {
        try { out = { res: await ask(buildRequest(kind, group, ctx, { maxFrames, noBest: true }), long), maxFrames, long }; break; }
        catch (e) { last = e; if (!e.tooLong) throw e; }
      }
      if (!out) throw last;
      usageIn += (out.res.usage && out.res.usage.input_tokens) || 0;
      if (out.maxFrames) framesPerVideo = Math.min(framesPerVideo || 99, out.maxFrames);
      longContext = longContext || out.long; model = out.res.model || model;
      summarise(kind, group, out.res.answers).ranking.forEach((r) => {
        const gi = o + (r.key.charCodeAt(0) - 65);
        rows.push({ ...r, key: letter(gi), name: items[gi].name, pBest: null });
      });
    }
    rows.sort((a, b) => (b.composite ?? -1) - (a.composite ?? -1) || (b.worth ?? -1) - (a.worth ?? -1));
    rows.forEach((r, i) => { r.rank = i + 1; });
    return { summary: { best: rows[0] ? rows[0].key : null, bestConfidence: null, ranking: rows, grouped: true }, framesPerVideo, longContext, usage: { in: usageIn, out: 0 }, model };
  }

  /* Raw request body as bytes, refusing anything over the cap. */
  const readBytes = (req, max) => new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n > max) { reject(Object.assign(new Error("too large"), { tooLarge: true })); req.destroy(); return; } chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

  async function handle(req, res, method, url) {
    const path = url.split("?")[0];
    if (!path.startsWith("/api/admin/jev/compare")) return false;
    if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }

    if (method === "GET" && path === "/api/admin/jev/compare/runs") {
      const runs = db.prepare("SELECT id, at, kind, items, result, model FROM jev_compare_runs ORDER BY at DESC LIMIT 30").all().map((r) => ({
        id: r.id, at: r.at, kind: r.kind, model: r.model, items: JSON.parse(r.items || "[]"), result: JSON.parse(r.result || "null") }));
      send(res, 200, { ok: true, keySet: !!getSetting("jev_api_key"), geminiKeySet: !!getSetting("gemini_api_key"), maxVideoBytes: MAX_VIDEO_BYTES,
        context: context(), defaults: DEFAULT_CONTEXT, limits: LIMITS, funnel: funnel(), defaultFunnel: DEFAULT_FUNNEL, site: siteRecord(),
        dims: Object.fromEntries(Object.entries(DIMS).map(([k, v]) => [k, v.map((d) => ({ key: d[0], weight: d[1] }))])), runs }, { "Cache-Control": "no-store" });
      return true;
    }
    if (method === "GET" && path === "/api/admin/jev/compare/thumb") {
      const id = new URL(url, "http://x").searchParams.get("id") || "";
      const row = /^jc[a-z0-9]{6,40}_[A-J](_[0-9])?$/.test(id) ? qThumbGet.get(id) : null;
      if (!row) { send(res, 404, { error: "not found" }); return true; }
      res.writeHead(200, { "Content-Type": row.type || "image/jpeg", "Cache-Control": "private, max-age=86400" });
      res.end(Buffer.from(row.data));
      return true;
    }
    if (method === "POST" && path === "/api/admin/jev/compare/context") {
      const b = await readBody(req);
      const ctx = { product: clip(b.product, 400), audience: clip(b.audience, 400), notes: clip(b.notes, 1500) };
      setSetting("jev_compare_context", JSON.stringify(ctx));
      send(res, 200, { ok: true, context: context() });
      return true;
    }
    if (method === "POST" && path === "/api/admin/jev/compare/funnel") {
      const b = await readBody(req);
      const rate = (v, lo, hi) => { const x = Number(v); return isFinite(x) && x >= lo && x <= hi ? Math.round(x * 10000) / 10000 : null; };
      if (b.reset) setSetting("jev_compare_funnel", "{}");
      else {
        const clickRate = rate(b.clickRate, 0, 5), buyRate = rate(b.buyRate, 0, 1);   // clicks per lead can pass 100% (several offers)
        if (clickRate == null || buyRate == null) { send(res, 200, { ok: false, error: "Use a percentage: clicks 0–500%, purchases 0–100%." }); return true; }
        setSetting("jev_compare_funnel", JSON.stringify({ clickRate, buyRate }));
      }
      send(res, 200, { ok: true, funnel: funnel() });
      return true;
    }
    if (method === "POST" && path === "/api/admin/jev/compare/delete") {
      const b = await readBody(req);
      const id = String(b.id || "");
      if (!/^jc[a-z0-9]{6,40}$/.test(id)) { send(res, 400, { ok: false, error: "bad id" }); return true; }
      const n = db.prepare("DELETE FROM jev_compare_runs WHERE id = ?").run(id).changes;
      // its thumbnails are "<id>_<k>" / "<id>_<k>_<frame>": everything from "<id>_" up to "<id>`" ("`" sorts right after "_")
      db.prepare("DELETE FROM jev_images WHERE id >= ? AND id < ?").run(id + "_", id + "`");
      send(res, 200, { ok: true, deleted: n });
      return true;
    }
    if (method === "POST" && path === "/api/admin/jev/compare/gemini-key") {
      const b = await readBody(req);
      const k = String(b.key || "").trim();
      if (!/^[A-Za-z0-9_\-]{20,200}$/.test(k)) { send(res, 200, { ok: false, error: "That doesn't look like a Gemini API key." }); return true; }
      setSetting("gemini_api_key", k);              // write-only; the same key the rest of the admin uses for Gemini
      send(res, 200, { ok: true });
      return true;
    }
    /* One video, raw bytes in the body (Content-Type video/*, X-File-Name), sent on to the Gemini Files API.
       The browser calls this per video before comparing; the server keeps nothing. */
    if (method === "POST" && path === "/api/admin/jev/compare/upload") {
      const key = getSetting("gemini_api_key");
      if (!key) { send(res, 200, { ok: false, error: "Gemini key not set." }); return true; }
      const mime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      if (!/^video\/[a-z0-9.+-]+$/.test(mime)) { send(res, 200, { ok: false, error: "Send a video file (MP4, MOV or WebM)." }); return true; }
      let buf;
      try { buf = await readBytes(req, MAX_VIDEO_BYTES); }
      catch (e) { send(res, 200, { ok: false, error: e.tooLarge ? "Video is over " + Math.round(MAX_VIDEO_BYTES / 1048576) + " MB. Export a smaller copy." : "Upload failed." }); return true; }
      if (!buf.length) { send(res, 200, { ok: false, error: "Empty file." }); return true; }
      try {
        const name = decodeURIComponent(String(req.headers["x-file-name"] || "ad video")).slice(0, 100);
        send(res, 200, { ok: true, video: await uploadVideo(key, buf, mime, name) });
      } catch (e) {
        console.error("[jev-compare upload]", e.message);
        send(res, 200, { ok: false, error: e.status === 400 || e.status === 403 ? "Google rejected the Gemini key or the file: " + e.message : "Couldn't upload to Gemini: " + e.message });
      }
      return true;
    }
    if (method === "POST" && path === "/api/admin/jev/compare") {
      const jevKey = !!getSetting("jev_api_key"), gemKey = getSetting("gemini_api_key");
      if (!jevKey && !gemKey) { send(res, 200, { ok: false, error: "No key set. Paste a Gemini key or your TypeSafe (Jev) key in this panel first." }); return true; }
      const b = await readBody(req, 30 * 1024 * 1024);
      const kind = b.kind === "video" ? "video" : "image";
      let items;
      try { items = cleanItems(kind, b.items); } catch (e) { send(res, 200, { ok: false, error: e.message }); return true; }
      const ctx = { ...context(), ...(b.context ? { product: clip(b.context.product, 400), audience: clip(b.context.audience, 400), notes: b.context.useNotes === false ? "" : clip(b.context.notes, 1500) } : {}) };
      const want = b.engines || {};
      const useJev = jevKey && want.jev !== false;
      const gemSkip = !gemKey ? "no Gemini key" : want.gemini === false ? "switched off" : kind === "video" && items.some((it) => !it.video) ? "a video wasn't uploaded to Gemini" : null;
      if (!useJev && gemSkip) { send(res, 200, { ok: false, error: "Nothing to run: Gemini " + gemSkip + (jevKey ? ", Jev switched off." : ", and no Jev key.") }); return true; }
      try {
        const [g, j] = await Promise.allSettled([
          gemSkip ? Promise.resolve(null) : runGemini({ key: gemKey, kind, items, ctx,
            flashModel: getSetting("jev_vision_model") || "gemini-3.5-flash", decisionModel: getSetting("gemini_decision_model") || "gemini-decision-1" }),
          useJev ? runJev(kind, items, ctx) : Promise.resolve(null),
        ]);
        const gem = g.status === "fulfilled" ? g.value : null, jev = j.status === "fulfilled" ? j.value : null;
        const errors = {
          gemini: g.status === "rejected" ? "Gemini could not answer: " + g.reason.message : gemSkip ? "Not run: " + gemSkip + "." : null,
          jev: j.status === "rejected" ? (j.reason.tooLong ? "Too much for Jev in one go even with fewer frames." : j.reason.status === 401 ? "TypeSafe rejected the Jev key." : "Jev could not answer: " + j.reason.message) : !useJev ? (jevKey ? "Not run: switched off." : "Not run: no Jev key.") : null,
        };
        if (!gem && !jev) { console.error("[jev-compare]", errors.gemini, errors.jev); send(res, 200, { ok: false, error: [errors.gemini, errors.jev].filter(Boolean).join(" ") }); return true; }
        const both = combine(items, gem && gem.summary, jev && jev.summary);
        const cost = costOf({ decisions: gem && gem.usage.decisions, flash: gem && gem.usage.flash, jev: jev && jev.usage });
        const result = { ...both, engines: { gemini: gem ? gem.summary : null, jev: jev ? jev.summary : null }, errors, cost,
          framesPerVideo: jev ? jev.framesPerVideo : null, longContext: jev ? jev.longContext : false };
        const out = { res: { model: [gem && gem.model, jev && jev.model].filter(Boolean).join(" + "), usage: cost.usage } };
        const id = "jc" + Date.now().toString(36) + crypto.randomBytes(4).toString("hex");
        items.forEach((it, i) => {
          const k = letter(i);
          // the picture (image) or every frame (video), small, for the panel's history
          it.frames.forEach((f, j) => qThumbPut.run(id + "_" + k + (kind === "video" ? "_" + j : ""), Buffer.from(f.b64, "base64"), f.format === "png" ? "image/png" : "image/jpeg"));
        });
        const meta = items.map((it, i) => ({ key: letter(i), name: it.name, caption: it.caption, duration: it.duration, frames: it.frames.map((f) => f.t) }));
        db.prepare("INSERT INTO jev_compare_runs (id, at, kind, context, items, result, model, usage) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(id, new Date().toISOString(), kind, JSON.stringify(ctx), JSON.stringify(meta), JSON.stringify(result), String(out.res.model || ""), JSON.stringify(out.res.usage || null));
        send(res, 200, { ok: true, run: { id, at: new Date().toISOString(), kind, items: meta, result, model: out.res.model || "" } }, { "Cache-Control": "no-store" });
      } catch (e) {
        console.error("[jev-compare]", e.message);
        send(res, 200, { ok: false, error: "Couldn't save the comparison: " + e.message });
      }
      return true;
    }
    send(res, 404, { error: "not found" });
    return true;
  }

  return { handle };
}
