/* ==========================================================================
   META ADS MANAGER — run the Meta ad account from the admin (/admin/meta).

   Owner, 2026-11-20: "a feature in the back end with api where all the ads can be started, paused, viewed,
   everything that can be done in Meta Ads". Scope agreed: view (campaign -> ad set -> ad, with spend and
   results), start / pause, budgets and schedule, placements and targeting, rename / duplicate / archive /
   delete, and creating new campaigns, ad sets and ads with image or video upload.

   Safety rules (agreed):
   - admin login on every call;
   - anything that can change spend (start, budget, schedule, targeting, copy, create) needs  confirm:true
     from the page, which first shows the before -> after values;
   - every write is recorded in meta_changes (what, before, after, ok / Meta's error);
   - new campaigns, ad sets, ads and copies are always created PAUSED;
   - every write is checked against the configured ad account first, so a pasted id from another account is refused.

   Auth: the same Meta Ads token + ad account as the reporting panel (Settings -> Connect Meta Ads, or
   META_ADS_TOKEN). Writes need the ads_management permission; reads need ads_read.
   META_GRAPH_BASE overrides the Graph address (tests point it at a local fake).
   ========================================================================== */
import crypto from "node:crypto";
import { withHeader } from "./panel-header.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const GRAPH = () => (process.env.META_GRAPH_BASE || "https://graph.facebook.com/v21.0").replace(/\/+$/, "");
const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "HUF", "TWD", "IDR", "PYG", "UGX", "COP", "CRC"]);
const DEFAULT_URL_TAGS = "utm_source={{site_source_name}}&utm_medium=paid&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&utm_term={{adset.name}}";
const LEVELS = {
  campaigns: "id,name,status,effective_status,objective,promoted_object,special_ad_categories,daily_budget,lifetime_budget,budget_remaining,bid_strategy,start_time,stop_time,created_time,updated_time",
  adsets: "id,name,status,effective_status,campaign_id,daily_budget,lifetime_budget,budget_remaining,optimization_goal,billing_event,bid_strategy,promoted_object,start_time,end_time,targeting,created_time,updated_time",
  ads: "id,name,status,effective_status,campaign_id,adset_id,creative{id,name,title,body,call_to_action_type,thumbnail_url,image_url,object_story_spec,url_tags,effective_object_story_id},preview_shareable_link,created_time,updated_time",
};
const INSIGHT_FIELDS = "spend,impressions,reach,clicks,inline_link_clicks,inline_link_click_ctr,cost_per_inline_link_click,ctr,cpc,cpm,actions,cost_per_action_type";
const PRESETS = new Set(["today", "yesterday", "last_7d", "last_14d", "last_30d", "maximum"]);
const PLATFORMS = ["facebook", "instagram", "audience_network", "messenger"];

const clip = (v, n = 300) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const isId = (v) => /^\d{1,25}$/.test(String(v || ""));

class MetaError extends Error {}

/* ---------- customer-list audiences: Meta's normalisation, then SHA-256 ----------
   Meta matches people only if each value is normalised exactly as it asks before hashing: email trimmed + lowercase;
   phone digits only with country code (a 10-digit US number gets the 1); names and city lowercase letters only (UTF-8 kept,
   no spaces or punctuation); state the 2-letter code; US ZIP the first 5 digits (a 4-digit one lost its leading zero);
   country the 2-letter code. A value that is already a SHA-256 hash passes through. Empty stays empty. */
const AUD_COLUMNS = { email: "EMAIL", em: "EMAIL", e_mail: "EMAIL", phone: "PHONE", ph: "PHONE", fn: "FN", first_name: "FN", firstname: "FN",
  ln: "LN", last_name: "LN", lastname: "LN", ct: "CT", city: "CT", st: "ST", state: "ST", zip: "ZIP", zp: "ZIP", postal: "ZIP", postcode: "ZIP",
  postal_code: "ZIP", zip_code: "ZIP", country: "COUNTRY" };
const US_STATES = { alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca", colorado: "co", connecticut: "ct", delaware: "de",
  "district of columbia": "dc", florida: "fl", georgia: "ga", hawaii: "hi", idaho: "id", illinois: "il", indiana: "in", iowa: "ia", kansas: "ks",
  kentucky: "ky", louisiana: "la", maine: "me", maryland: "md", massachusetts: "ma", michigan: "mi", minnesota: "mn", mississippi: "ms",
  missouri: "mo", montana: "mt", nebraska: "ne", nevada: "nv", "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny",
  "north carolina": "nc", "north dakota": "nd", ohio: "oh", oklahoma: "ok", oregon: "or", pennsylvania: "pa", "puerto rico": "pr",
  "rhode island": "ri", "south carolina": "sc", "south dakota": "sd", tennessee: "tn", texas: "tx", utah: "ut", vermont: "vt", virginia: "va",
  washington: "wa", "west virginia": "wv", wisconsin: "wi", wyoming: "wy" };
const HEX64 = /^[a-f0-9]{64}$/;
const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
export function normAudience(key, raw) {
  let v = String(raw == null ? "" : raw).trim().toLowerCase();
  if (!v) return "";
  if (HEX64.test(v)) return v;
  switch (key) {
    case "EMAIL": return /^[^@\s,;]+@[^@\s,;]+\.[a-z]{2,}$/.test(v) ? v : "";
    case "PHONE": { let d = v.replace(/\D/g, "").replace(/^0+/, ""); if (d.length === 10) d = "1" + d; return d.length >= 8 && d.length <= 15 ? d : ""; }
    case "FN": case "LN": case "CT": return v.normalize("NFC").replace(/[^\p{L}]/gu, "");
    case "ST": { const s = v.replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim(); return /^[a-z]{2}$/.test(s) ? s : (US_STATES[s] || s.replace(/ /g, "")); }
    case "ZIP": { const z = v.replace(/[\s-]/g, ""); if (!/^\d+$/.test(z)) return z; const d = z.length === 4 ? "0" + z : z; return d.length >= 5 ? d.slice(0, 5) : ""; }
    case "COUNTRY": { const c = v.replace(/[^a-z]/g, ""); return c.length === 2 ? c : (c === "usa" || c === "unitedstates" ? "us" : ""); }
  }
  return "";
}
const hashAud = (v) => (!v ? "" : HEX64.test(v) ? v : sha256(v));
/* RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF; blank lines dropped */
export function parseCsv(text) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(f); f = ""; if (row.length > 1 || row[0] !== "") rows.push(row); row = []; }
    else f += c;
  }
  if (f !== "" || row.length) { row.push(f); if (row.length > 1 || row[0] !== "") rows.push(row); }
  return rows;
}

/* ---------- Gemini, for AI suggestions ----------
   Owner, 2026-11-23: "use the latest google model which is best for reasoning". Default gemini-4-neon (Google's newest, released
   18 Nov 2026, listed by the live key's ListModels) at thinkingLevel "high" (Gemini 4 needs thinkingLevel; thinking can't be off).
   Measured on the live key: about 16 s for a short review. If Neon errors (5xx, 404, overloaded) it falls back to gemini-4-argon.
   Setting meta_suggest_model overrides the first choice; GEMINI_BASE overrides the endpoint (tests).
   Owner, 2026-11-23: "it's taking very long to respond". Measured on a real ad (picture + numbers): Neon takes 30-37 s at any
   thinking level (low 23 s), so the dialog asks twice at once: a QUICK take from gemini-3.5-flash with thinking off (about 3 s)
   shows first, and Neon's DEEP review replaces it when ready. Deep reviews are kept 6 hours per item and date range. */
const SUGGEST_MODEL = "gemini-4-neon";
const SUGGEST_FALLBACK = "gemini-4-argon";
const SUGGEST_QUICK = "gemini-3.5-flash";
async function geminiJson({ key, model, system, parts, maxTokens = 2500, quick = false }) {
  const base = process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com";
  const models = quick ? [model] : [...new Set([model, SUGGEST_FALLBACK])];
  let last;
  for (const m of models) {
    const url = base + "/v1beta/models/" + encodeURIComponent(m) + ":generateContent?key=" + encodeURIComponent(key);
    for (const level of quick ? ["off", null] : ["high", null]) {
      const thinking = level === "off" ? { thinkingConfig: { thinkingBudget: 0 } } : level ? { thinkingConfig: { thinkingLevel: level } } : {};
      let r, j;
      try {
        r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(quick ? 30000 : 150000),
          body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts }],
            /* thinking tokens count against maxOutputTokens, so leave plenty of room above the answer itself */
            generationConfig: { temperature: 1, maxOutputTokens: maxTokens + 24000, responseMimeType: "application/json", ...thinking } }) });
        j = await r.json().catch(() => ({}));
      } catch (e) { last = new Error("Gemini didn't answer in time. Try again."); break; }
      if (!r.ok) {
        last = new Error("Gemini " + r.status + ": " + clip(j.error && j.error.message, 200));
        if (r.status === 400 && /think/i.test(last.message)) continue; /* model without thinking levels: retry plain */
        if (r.status === 404 || r.status === 429 || r.status >= 500) break; /* try the fallback model */
        throw last;
      }
      const cand = (j.candidates || [])[0] || {};
      const text = ((cand.content || {}).parts || []).filter((x) => !x.thought).map((x) => x.text || "").join("").trim();
      if (!text || cand.finishReason === "MAX_TOKENS") { last = new Error("Gemini's answer came back unfinished. Try again."); break; }
      try { const out = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")); out.__model = m; return out; }
      catch { last = new Error("Gemini's answer wasn't readable. Try again."); break; }
    }
  }
  throw last;
}
const SUGGEST_SYSTEM = `You are a senior Meta (Facebook/Instagram) ads strategist for SmartRateFind, a US car insurance COMPARISON site.
The business is affiliate lead generation: a visitor taps an age button on our landing page, goes to a partner (FastInsureRates) and
we are paid about $20 for each completed partner form ("Lead" in Meta). InitiateCheckout = a tap through to the partner.
The campaign runs in Meta's Special Ad Category "Financial products and services": no age, gender or ZIP targeting, minimum 15-mile radius.
HARD RULES for any copy you write: never assert or imply the viewer's personal attributes ("you're over 50", "your credit", "your rate is"),
no invented savings figures or percentages, no "free money"/government-program framing, no fake urgency, no brand names of insurers,
no word salad. Plain American English, short lines, one clear promise per ad. Headline up to 40 characters, primary text up to 125
characters before "See more", description up to 30 characters. Judge performance on cost per lead, landing page views per link click
and CTR (link). If the data is too thin to judge, say so plainly instead of guessing.
Answer ONLY as JSON: {"verdict": "one sentence on how it is doing and why", "fixes": [{"title": "short action", "why": "one or two sentences tied to the numbers or the creative"}], "copies": [{"headline": "...", "primaryText": "...", "description": "...", "angle": "what this version tests"}], "compliance": ["any line in the CURRENT ad that risks rejection, with the reason"]}
Give 3 to 5 fixes, exactly 3 copies (only when the item is an ad; otherwise an empty list), and an empty compliance list if nothing is risky.`;

export function createMetaManage({ db, isAuthed, send, getSetting, config }) {
  db.exec(`CREATE TABLE IF NOT EXISTS meta_changes (
    id TEXT PRIMARY KEY, at TEXT NOT NULL, action TEXT, object_id TEXT, object_name TEXT, level TEXT,
    before TEXT, after TEXT, ok INTEGER, error TEXT, ip TEXT)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_meta_changes_at ON meta_changes(at)");
  const qLog = db.prepare(`INSERT INTO meta_changes (id, at, action, object_id, object_name, level, before, after, ok, error, ip)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const log = (o) => { try { qLog.run("mc_" + crypto.randomBytes(9).toString("base64url"), new Date().toISOString(), o.action, o.id || "", clip(o.name, 200), o.level || "",
    JSON.stringify(o.before ?? null).slice(0, 4000), JSON.stringify(o.after ?? null).slice(0, 4000), o.ok ? 1 : 0, clip(o.error, 500), clip(o.ip, 64)); } catch (e) { console.error("[meta-manage] log failed:", e.message); } };

  const cfg = () => {
    const token = getSetting("meta_ads_token") || (config.metaAds && config.metaAds.token) || "";
    let acct = String(getSetting("meta_ads_account") || (config.metaAds && config.metaAds.accountId) || "").trim();
    if (acct && !acct.startsWith("act_")) acct = "act_" + acct;
    return { token, acct };
  };

  // ---- Graph calls -------------------------------------------------------------------------
  async function call(method, pathOrUrl, params = {}, { form } = {}) {
    const { token } = cfg();
    if (!token) throw new MetaError("Meta Ads isn't connected yet: add the token and ad account in Settings → Connect Meta Ads.");
    let url = pathOrUrl.startsWith("http") ? pathOrUrl : GRAPH() + "/" + pathOrUrl.replace(/^\/+/, "");
    let init = { method };
    if (method === "GET" || method === "DELETE") {
      const u = new URL(url);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      if (!u.searchParams.has("access_token")) u.searchParams.set("access_token", token);
      url = u.toString();
    } else if (form) {
      form.set("access_token", token);
      init.body = form;
    } else {
      const body = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) body.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      body.set("access_token", token);
      init.headers = { "Content-Type": "application/x-www-form-urlencoded" };
      init.body = body.toString();
    }
    let r, text;
    try { r = await fetch(url, init); text = await r.text(); }
    catch (e) { throw new MetaError("Couldn't reach Meta: " + e.message); }
    let json = null; try { json = JSON.parse(text); } catch {}
    if (!r.ok || !json || json.error) {
      const e = (json && json.error) || {};
      throw new MetaError(e.error_user_msg || e.message || ("Meta returned HTTP " + r.status));
    }
    return json;
  }
  async function all(pathname, params, maxPages = 10) {
    const out = []; let r = await call("GET", pathname, { limit: 200, ...params });
    for (let i = 0; i < maxPages; i++) {
      out.push(...(r.data || []));
      if (!(r.paging && r.paging.next)) break;
      r = await call("GET", r.paging.next);
    }
    return out;
  }

  let acctCache = null;
  async function account(force) {
    const { acct } = cfg();
    if (!acct) throw new MetaError("No ad account saved: add it in Settings → Connect Meta Ads.");
    if (!force && acctCache && acctCache.id === acct && Date.now() - acctCache.at < 10 * 60000) return acctCache.data;
    const a = await call("GET", acct, { fields: "id,account_id,name,currency,timezone_name,account_status,amount_spent,spend_cap,business{id,name}" });
    let perms = [];
    try { const p = await call("GET", "me/permissions"); perms = (p.data || []).filter((x) => x.status === "granted").map((x) => x.permission); } catch {}
    const data = { ...a, offset: ZERO_DECIMAL.has(String(a.currency || "").toUpperCase()) ? 1 : 100, canEdit: perms.includes("ads_management"), permissions: perms };
    acctCache = { id: acct, at: Date.now(), data };
    return data;
  }
  // the object must belong to the configured ad account
  // which kind of object an id is (campaign | adset | ad), so we only ask for fields that kind has
  const TYPE_FIELDS = {
    campaign: "id,name,account_id,status,objective,daily_budget,lifetime_budget,start_time,stop_time,special_ad_categories",
    adset: "id,name,account_id,status,campaign_id,daily_budget,lifetime_budget,start_time,end_time,targeting",
    ad: "id,name,account_id,status,campaign_id,adset_id",
  };
  async function owned(id) {
    if (!isId(id)) throw new MetaError("That isn't a Meta id.");
    const a = await account();
    const m = await call("GET", id, { fields: "id,account_id", metadata: 1 });
    const raw = String((m.metadata && m.metadata.type) || "");
    if (String(m.account_id || "") !== String(a.account_id)) throw new MetaError("That item belongs to a different ad account, so it was left alone.");
    let type = raw === "adgroup" || raw === "ad" ? "ad" : raw === "adset" || raw === "adcampaign" ? "adset" : raw === "campaign" || raw === "adcampaign_group" ? "campaign" : "";
    /* Meta stopped returning metadata.type for ads objects (seen live 2026-11-21: every drill-down said "That id isn't a
       campaign, ad set or ad"). Tell them apart by a field only that type has: an ad has adset_id, an ad set has
       campaign_id but no adset_id, a campaign has objective. Asking a type for a field it lacks is an error, so probe. */
    if (!type) {
      const has = async (f) => { try { const r = await call("GET", id, { fields: "id," + f }); return r && r[f] !== undefined; } catch { return false; } };
      type = (await has("adset_id")) ? "ad" : (await has("campaign_id")) ? "adset" : (await has("objective")) ? "campaign" : "";
    }
    if (!type) throw new MetaError("That id isn't a campaign, ad set or ad.");
    const o = await call("GET", id, { fields: TYPE_FIELDS[type] });
    return { ...o, type };
  }
  const toMinor = (major, a) => { const n = Number(major); if (!(n > 0) || n > 1e7) throw new MetaError("Enter a budget above 0."); return Math.round(n * a.offset); };
  const toMajor = (minor, a) => (minor == null || minor === "" ? null : Number(minor) / a.offset);

  // ---- reads -------------------------------------------------------------------------------
  const actionCount = (arr, types) => (arr || []).filter((x) => types.some((t) => x.action_type === t || x.action_type.endsWith("." + t) || x.action_type.includes(t)))
    .reduce((s, x) => s + Number(x.value || 0), 0);
  /* "Results" = filled Leads, each counted once (see pickResults). Meta files a single conversion under several
     action types at once (a Lead shows as lead, offsite_conversion.fb_pixel_lead, onsite_web_lead, omni_... all = 1),
     so adding types together counted one sale as 2-4 (owner, 2026-11-21: "it shows 4 results, Meta shows 1"). */
  const PIXEL_EVENT = { LEAD: "lead", PURCHASE: "purchase", INITIATED_CHECKOUT: "initiate_checkout", COMPLETE_REGISTRATION: "complete_registration",
    SUBMIT_APPLICATION: "submit_application", ADD_TO_CART: "add_to_cart", CONTACT: "contact", SCHEDULE: "schedule" };
  const RESULT_LABEL = { lead: "Leads", purchase: "Purchases", initiate_checkout: "Checkouts started", complete_registration: "Registrations",
    submit_application: "Applications", add_to_cart: "Adds to cart", contact: "Contacts", schedule: "Schedules", custom: "Custom conversions",
    link_click: "Link clicks", landing_page_view: "Landing page views", post_engagement: "Post engagements", video_view: "ThruPlays", onsite_lead: "Leads (form)" };
  function resultTypes(po, opt) {
    po = po || {}; opt = String(opt || "");
    if (po.custom_conversion_id) return { keys: ["offsite_conversion.custom." + po.custom_conversion_id], label: "custom" };
    const ev = PIXEL_EVENT[po.custom_event_type];
    if (ev) return { keys: ["offsite_conversion.fb_pixel_" + ev, ev === "initiate_checkout" ? "initiate_checkout" : ev], label: ev };
    if (po.custom_event_type === "OTHER" || po.custom_event_str) return { keys: ["offsite_conversion.fb_pixel_custom"], label: "custom" };
    if (opt === "LINK_CLICKS") return { keys: ["link_click"], label: "link_click" };
    if (opt === "LANDING_PAGE_VIEWS") return { keys: ["landing_page_view"], label: "landing_page_view" };
    if (opt === "LEAD_GENERATION" || opt === "QUALITY_LEAD") return { keys: ["onsite_conversion.lead_grouped", "lead"], label: "onsite_lead" };
    if (opt === "POST_ENGAGEMENT") return { keys: ["post_engagement"], label: "post_engagement" };
    if (opt === "THRUPLAY") return { keys: ["video_view"], label: "video_view" };
    return null;
  }
  /* Results = filled leads only (owner, 2026-11-21: "only show accurate results, i.e. when a lead is filled"). The old
     fallback for a row with no goal of its own took the largest of Lead / Purchase / InitiateCheckout / custom events,
     so a campaign (Meta keeps the goal on its ad sets) showed an age tap as a result: Broad said 1 while its ad set
     said 0 Leads. Now an ad set optimising for a pixel Lead or an instant form counts that event, and every other
     goal (traffic, engagement, checkout, custom conversion) or none counts the Leads Meta credits it with, never taps,
     checkouts, custom events or clicks (those have their own columns). A campaign row (no goal of its own) counts its
     website Leads plus its instant-form Leads: the two never overlap, so a campaign = the sum of its ad sets. */
  const LEAD_ONLY = { keys: ["offsite_conversion.fb_pixel_lead", "onsite_conversion.lead_grouped", "lead"], label: "lead" };
  const leadGoal = (rt) => (rt && (rt.label === "lead" || rt.label === "onsite_lead") ? rt : LEAD_ONLY);
  function pickResults(actions, rt) {
    const get = (k) => { const a = (actions || []).find((x) => x.action_type === k); return a ? Number(a.value || 0) : null; };
    rt = leadGoal(rt);
    if (rt === LEAD_ONLY) {
      const web = get("offsite_conversion.fb_pixel_lead"), form = get("onsite_conversion.lead_grouped");
      return web != null || form != null ? (web || 0) + (form || 0) : (get("lead") || 0);
    }
    // the ad set's own Lead goal: first matching alias wins, never a sum (one Lead is filed under several types)
    for (const k of rt.keys) { const v = get(k); if (v != null) return v; }
    return 0;
  }
  function shapeInsights(ins, rt) {
    const i = (ins && ins.data && ins.data[0]) || {};
    const results = pickResults(i.actions, rt);
    // Ads Manager's default columns: Link clicks, CTR (link click-through rate), CPC (cost per link click), Landing page views
    const act = (k) => { const a = (i.actions || []).find((x) => x.action_type === k); return a ? Number(a.value || 0) : null; };
    const linkClicks = act("link_click") != null ? act("link_click") : Number(i.inline_link_clicks || 0);
    const spend = Number(i.spend || 0), impressions = Number(i.impressions || 0);
    return { spend, impressions, reach: Number(i.reach || 0), clicks: Number(i.clicks || 0), linkClicks, landingPageViews: act("landing_page_view") || 0,
      ctr: i.inline_link_click_ctr != null ? Number(i.inline_link_click_ctr) : (impressions ? linkClicks / impressions * 100 : 0),
      cpc: i.cost_per_inline_link_click != null ? Number(i.cost_per_inline_link_click) : (linkClicks ? spend / linkClicks : 0),
      cpm: Number(i.cpm || 0), results, costPerResult: results ? spend / results : null };
  }
  function placementsOf(t) {
    t = t || {};
    const pp = t.publisher_platforms;
    return { auto: !pp || !pp.length, platforms: pp || PLATFORMS.slice(), facebook_positions: t.facebook_positions || [], instagram_positions: t.instagram_positions || [],
      audience_network_positions: t.audience_network_positions || [], messenger_positions: t.messenger_positions || [] };
  }
  function targetingSummary(t) {
    t = t || {};
    const g = t.geo_locations || {}, x = t.excluded_geo_locations || {};
    return { countries: g.countries || [], regions: (g.regions || []).map((r) => ({ key: String(r.key), name: r.name || String(r.key) })),
      excludedRegions: (x.regions || []).map((r) => ({ key: String(r.key), name: r.name || String(r.key) })),
      ageMin: t.age_min || 18, ageMax: t.age_max || 65, genders: t.genders || [], placements: placementsOf(t) };
  }
  async function list(level, parent, preset, since, until) {
    if (!LEVELS[level]) throw new MetaError("Unknown level.");
    const a = await account();
    if (level !== "campaigns") await owned(parent);
    const owner = level === "campaigns" ? a.id : parent;
    const p = PRESETS.has(preset) ? preset : "last_7d";
    /* Meta's API presets last_7d / last_14d / last_30d stop at YESTERDAY; Ads Manager's do not leave today out the way
       the owner reads them ("we have 2 link clicks, the panel says 1": the second was today's). So those three become
       an explicit range ending today, in the ad account's own timezone. today / yesterday / maximum stay presets. */
    const N = { last_7d: 7, last_14d: 14, last_30d: 30 }[p];
    let range = "date_preset(" + p + ")";
    const YMD = /^\d{4}-\d{2}-\d{2}$/;
    if (preset === "custom") {
      // a picked range (owner, 2026-11-21: "need a custom date selector"); inclusive days in the ad account's timezone
      if (!YMD.test(since || "") || !YMD.test(until || "")) throw new MetaError("Pick a start and an end date.");
      if (since > until) [since, until] = [until, since];
      if (Date.parse(until) - Date.parse(since) > 1100 * 86400000) throw new MetaError("Pick a range of three years or less.");
      range = "time_range(" + JSON.stringify({ since, until }) + ")";
    } else if (N) {
      const tz = a.timezone_name || "UTC";
      const day = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
      range = "time_range(" + JSON.stringify({ since: day(Date.now() - (N - 1) * 86400000), until: day(Date.now()) }) + ")";
    }
    const rows = await all(owner + "/" + level, { fields: LEVELS[level] + ",insights." + range + "{" + INSIGHT_FIELDS + "}" });
    const OURS = await oursInRange(a, p, since, until, level, parent);
    // what each row's "Results" means: its own promoted object (campaign, ad set); an ad uses its ad set's
    let parentGoal = null;
    if (level === "ads") { try { const as = await call("GET", parent, { fields: "promoted_object,optimization_goal" }); parentGoal = resultTypes(as.promoted_object, as.optimization_goal); } catch {} }
    const rtOf = (r) => leadGoal(level === "ads" ? parentGoal : resultTypes(r.promoted_object, r.optimization_goal));
    return rows.filter((r) => r.effective_status !== "DELETED").map((r) => ({
      id: r.id, name: r.name, status: r.status, effective: r.effective_status, objective: r.objective || "",
      dailyBudget: toMajor(r.daily_budget, a), lifetimeBudget: toMajor(r.lifetime_budget, a), budgetRemaining: toMajor(r.budget_remaining, a),
      start: r.start_time || "", end: r.end_time || r.stop_time || "", optimization: r.optimization_goal || "", promoted: r.promoted_object || null,
      targeting: r.targeting ? targetingSummary(r.targeting) : null, specialAdCategories: r.special_ad_categories || [],
      creative: r.creative ? (() => {
        // the ad's own copy, so the ad level reads as creatives: picture, headline, primary text, button
        const os = r.creative.object_story_spec || {}, ld = os.link_data || {}, vd = os.video_data || {};
        const cta = (ld.call_to_action || vd.call_to_action || {});
        return { id: r.creative.id, thumb: r.creative.thumbnail_url || r.creative.image_url || "", image: r.creative.image_url || ld.picture || vd.image_url || r.creative.thumbnail_url || "",
          video: !!vd.video_id, urlTags: r.creative.url_tags || "",
          title: r.creative.title || ld.name || vd.title || "", body: r.creative.body || ld.message || vd.message || "", description: ld.description || "",
          cta: String(r.creative.call_to_action_type || cta.type || "").replace(/_/g, " ").toLowerCase(), ctaType: r.creative.call_to_action_type || cta.type || "",
          editable: !!os.page_id,
          link: ld.link || ((cta.value || {}).link) || "" };
      })() : null,
      preview: r.preview_shareable_link || "", campaignId: r.campaign_id || "", adsetId: r.adset_id || "",
      updated: r.updated_time || "", resultLabel: (rtOf(r) && RESULT_LABEL[rtOf(r).label]) || "", stats: shapeInsights(r.insights, rtOf(r)),
    })).map((x) => ({ ...x, ours: oursFor(level, x) }));
    /* OUR SALES (owner, 2026-11-22: "I got one more sale, but the Meta Ads dashboard isn't showing it"). Meta only
       knows the sales Spunkstats manages to send it and match; one of three real sales never reached Meta. Every
       click on our page carries the ad's campaign id (utm_campaign) and ad id (utm_content), so each Spunkstats form
       fill is credited here to the exact campaign / ad set / ad, whatever Meta received. Counted by when the form was
       finished, in the ad account's timezone, over the same dates as the row. */
    function oursFor(lvl, x) {
      const hit = lvl === "campaigns" ? OURS.byCampaign[x.id] : lvl === "ads" ? OURS.byAd[x.id] : OURS.byAdset[x.id];
      return hit ? { sales: hit.n, payout: Math.round(hit.payout * 100) / 100 } : { sales: 0, payout: 0 };
    }
  }
  /* HOUR BY HOUR (owner, 2026-11-22: "track spend hourly; we run from India, sales come in our evening while it is
     still the previous day in the US"). Meta's spend per hour in the ad account's timezone (India), next to our own
     taps and Spunkstats sales in the same hours. The page shows each hour in India time and US Eastern time. Scope:
     the whole account, or one campaign / ad set / ad. Up to 14 days. Meta's hourly figures fill in 1-3 hours late. */
  async function hourly(q) {
    const a = await account();
    const tz = a.timezone_name || "UTC";
    const fmt = (ms, o) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", ...o }).format(new Date(ms));
    const dayOf = (ms) => fmt(ms, { year: "numeric", month: "2-digit", day: "2-digit" });
    const hourOf = (ms) => Number(fmt(ms, { hour: "2-digit" })) % 24;
    const now = Date.now(), today = dayOf(now), YMD = /^\d{4}-\d{2}-\d{2}$/;
    const preset = String(q.get("preset") || "today");
    let from = today, to = today;
    if (preset === "custom") { from = q.get("since") || ""; to = q.get("until") || ""; if (!YMD.test(from) || !YMD.test(to)) throw new MetaError("Pick a start and an end date."); if (from > to) [from, to] = [to, from]; }
    else if (preset === "yesterday") { from = to = dayOf(now - 86400000); }
    else if (preset !== "today") from = dayOf(now - ((({ last_7d: 7, last_14d: 14, last_30d: 14, maximum: 14 })[preset] || 7) - 1) * 86400000);
    if (Date.parse(to) - Date.parse(from) > 13 * 86400000) from = dayOf(Date.parse(to + "T12:00:00Z") - 13 * 86400000);
    const id = String(q.get("id") || "");
    let scope = { type: "account", name: a.name || "" };
    if (id) { const o = await owned(id); scope = { type: o.type, name: o.name, id: o.id }; }
    const rows = await all((id || a.id) + "/insights", { time_range: { since: from, until: to }, time_increment: 1,
      breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone", fields: "spend,impressions,inline_link_clicks,actions", limit: 500 }, 20);
    const act = (x, k) => { const f = (x.actions || []).find((y) => y.action_type === k); return f ? Number(f.value || 0) : 0; };
    const key = (d, h) => d + " " + String(h).padStart(2, "0");
    const H = {};
    const cell = (d, h) => H[key(d, h)] || (H[key(d, h)] = { day: d, hour: h, spend: 0, impressions: 0, linkClicks: 0, lpv: 0, checkouts: 0, leads: 0, taps: 0, sales: 0, payout: 0 });
    for (const x of rows) {
      const h = Number(String(x.hourly_stats_aggregated_by_advertiser_time_zone || "").slice(0, 2));
      if (!Number.isFinite(h)) continue;
      const c = cell(x.date_start, h);
      c.spend += Number(x.spend || 0); c.impressions += Number(x.impressions || 0); c.linkClicks += Number(x.inline_link_clicks || 0);
      c.lpv += act(x, "landing_page_view"); c.checkouts += act(x, "offsite_conversion.fb_pixel_initiate_checkout"); c.leads += act(x, "offsite_conversion.fb_pixel_lead");
    }
    // our side, in the same hours: taps on the age buttons and Spunkstats sales, limited to the scope's ad ids
    let adIds = null;
    if (scope.type === "campaign" || scope.type === "adset") { try { adIds = new Set((await all(id + "/ads", { fields: "id", limit: 200 })).map((r) => r.id)); } catch { adIds = new Set(); } }
    const inScope = (camp, ad) => scope.type === "account" ? !!camp : scope.type === "ad" ? ad === id : scope.type === "campaign" ? (camp === id || (adIds && adIds.has(ad))) : !!(adIds && adIds.has(ad));
    const lo = Date.parse(from + "T00:00:00Z") - 86400000, hi = Date.parse(to + "T00:00:00Z") + 2 * 86400000;
    if (db) {
      try {
        for (const r of db.prepare("SELECT created_at at, utm_campaign camp, utm_content ad FROM ins_offer_clicks WHERE created_at >= ? AND created_at < ? AND (COALESCE(detail,'') LIKE 'age %' OR detail = 'whatsapp')")
          .all(new Date(lo).toISOString(), new Date(hi).toISOString())) {
          if (!inScope(String(r.camp || ""), String(r.ad || ""))) continue;
          const t = Date.parse(r.at), d = dayOf(t); if (d < from || d > to) continue; cell(d, hourOf(t)).taps++;
        }
        for (const r of db.prepare(`SELECT x.at, x.payout, c.utm_campaign camp, c.utm_content ad FROM ins_conversions x JOIN ins_offer_clicks c ON c.click_id = x.click_id AND x.click_id <> ''
            WHERE x.status <> 'rejected' AND x.at >= ? AND x.at < ?`).all(new Date(lo).toISOString(), new Date(hi).toISOString())) {
          if (!inScope(String(r.camp || ""), String(r.ad || ""))) continue;
          const t = Date.parse(r.at), d = dayOf(t); if (d < from || d > to) continue; const c = cell(d, hourOf(t)); c.sales++; c.payout += Number(r.payout || 0);
        }
      } catch {}
    }
    // every hour of the range up to now, oldest first, each with the UTC instant it starts at (the page shows US time from it)
    const offsetMin = (ms) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
      return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute) - Math.floor(ms / 60000) * 60000) / 60000; };
    const out = [];
    for (let d = from; d <= to; d = new Date(Date.parse(d + "T12:00:00Z") + 86400000).toISOString().slice(0, 10)) {
      for (let h = 0; h < 24; h++) {
        const guess = Date.parse(d + "T" + String(h).padStart(2, "0") + ":00:00Z");
        const start = guess - offsetMin(guess) * 60000;
        if (start > now) break;
        const c = H[key(d, h)] || { day: d, hour: h, spend: 0, impressions: 0, linkClicks: 0, lpv: 0, checkouts: 0, leads: 0, taps: 0, sales: 0, payout: 0 };
        out.push({ ...c, spend: Math.round(c.spend * 100) / 100, payout: Math.round(c.payout * 100) / 100, start: new Date(start).toISOString() });
      }
    }
    return { ok: true, tz, currency: a.currency, from, to, scope, hours: out, lateHours: 3 };
  }

  async function oursInRange(a, p, since, until, level, parent) {
    const out = { byCampaign: {}, byAd: {}, byAdset: {} };
    if (!db) return out;
    const tz = a.timezone_name || "UTC";
    const day = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
    const now = Date.now(), today = day(now);
    let from = "", to = today;
    if (p === "custom") { from = since; to = until; }
    else if (p === "today") from = today;
    else if (p === "yesterday") { from = day(now - 86400000); to = from; }
    else if (p !== "maximum") from = day(now - (({ last_7d: 7, last_14d: 14, last_30d: 30 })[p] - 1) * 86400000);
    let rows = [];
    try {
      rows = db.prepare(`SELECT x.at, x.payout, c.utm_campaign camp, c.utm_content ad FROM ins_conversions x
          JOIN ins_offer_clicks c ON c.click_id = x.click_id AND x.click_id <> ''
          WHERE x.status <> 'rejected' AND COALESCE(c.utm_campaign,'') <> ''`).all();
    } catch { return out; }
    rows = rows.filter((r) => { const d = day(Date.parse(r.at)); return (!from || d >= from) && d <= to; });
    const add = (m, k, r) => { if (!k) return; const e = m[k] || (m[k] = { n: 0, payout: 0 }); e.n++; e.payout += Number(r.payout || 0); };
    for (const r of rows) { add(out.byCampaign, String(r.camp), r); add(out.byAd, String(r.ad || ""), r); }
    // an ad set's sales are its ads' sales: ask Meta once which ads belong to which ad set under this campaign
    if (level === "adsets" && rows.length) {
      try { const ads = await all(parent + "/ads", { fields: "id,adset_id", limit: 200 });
        for (const ad of ads) { const e = out.byAd[ad.id]; if (!e || !ad.adset_id) continue; const t = out.byAdset[ad.adset_id] || (out.byAdset[ad.adset_id] = { n: 0, payout: 0 }); t.n += e.n; t.payout += e.payout; } } catch {}
    }
    return out;
  }
  async function assets() {
    const a = await account();
    const [pixels, conversions, pages] = await Promise.all([
      all(a.id + "/adspixels", { fields: "id,name" }).catch(() => []),
      all(a.id + "/customconversions", { fields: "id,name,custom_event_type,rule,pixel{id}" }).catch(() => []),
      all(a.id + "/promote_pages", { fields: "id,name,instagram_business_account{id,username}" }).catch(() => []),
    ]);
    return { pixels, conversions: conversions.map((c) => ({ id: c.id, name: c.name, event: c.custom_event_type, pixel: c.pixel && c.pixel.id })),
      pages: pages.map((p) => ({ id: p.id, name: p.name, instagram: p.instagram_business_account || null })) };
  }

  // ---- targeting builder (merges into the ad set's current targeting) ----------------------
  function buildTargeting(cur, ch) {
    const t = JSON.parse(JSON.stringify(cur || {}));
    if (ch.countries || ch.regions) {
      t.geo_locations = { ...(t.geo_locations || {}) };
      if (ch.countries) t.geo_locations.countries = ch.countries.filter((c) => /^[A-Z]{2}$/.test(c));
      if (ch.regions) { const r = ch.regions.filter((x) => /^\d+$/.test(String(x.key))).map((x) => ({ key: String(x.key) })); if (r.length) t.geo_locations.regions = r; else delete t.geo_locations.regions; }
      if (t.geo_locations.regions && t.geo_locations.regions.length && t.geo_locations.countries) delete t.geo_locations.countries;
      if (!t.geo_locations.countries && !(t.geo_locations.regions || []).length) t.geo_locations.countries = ["US"];
    }
    if (ch.excludedRegions) {
      const r = ch.excludedRegions.filter((x) => /^\d+$/.test(String(x.key))).map((x) => ({ key: String(x.key) }));
      if (r.length) t.excluded_geo_locations = { ...(t.excluded_geo_locations || {}), regions: r }; else if (t.excluded_geo_locations) delete t.excluded_geo_locations.regions;
      if (t.excluded_geo_locations && !Object.keys(t.excluded_geo_locations).length) delete t.excluded_geo_locations;
    }
    if (ch.ageMin != null) t.age_min = Math.max(18, Math.min(65, Number(ch.ageMin) || 18));
    if (ch.ageMax != null) t.age_max = Math.max(t.age_min || 18, Math.min(65, Number(ch.ageMax) || 65));
    if (ch.genders) { const g = ch.genders.filter((x) => x === 1 || x === 2); if (g.length === 1) t.genders = g; else delete t.genders; }
    if (ch.placements) {
      const p = ch.placements;
      for (const k of ["publisher_platforms", "facebook_positions", "instagram_positions", "audience_network_positions", "messenger_positions", "device_platforms"]) delete t[k];
      if (!p.auto) {
        const plats = (p.platforms || []).filter((x) => PLATFORMS.includes(x));
        if (!plats.length) throw new MetaError("Pick at least one placement.");
        t.publisher_platforms = plats;
        for (const k of ["facebook_positions", "instagram_positions", "audience_network_positions", "messenger_positions"]) if (Array.isArray(p[k]) && p[k].length) t[k] = p[k].map(String);
      }
    }
    return t;
  }

  // ---- writes ------------------------------------------------------------------------------
  const MONEY = new Set(["start", "budget", "schedule", "targeting", "copy"]);
  async function act(body, ip) {
    const { id, action } = body;
    if (MONEY.has(action) && body.confirm !== true) throw new MetaError("Please confirm this change first.");
    const o = await owned(id);
    const a = await account();
    const level = o.type;
    const entry = { action, id, name: o.name, level, ip };
    try {
      let after;
      if (action === "start" || action === "pause") {
        after = { status: action === "start" ? "ACTIVE" : "PAUSED" };
        entry.before = { status: o.status };
        await call("POST", id, after);
      } else if (action === "archive") {
        entry.before = { status: o.status }; after = { status: "ARCHIVED" };
        await call("POST", id, after);
      } else if (action === "delete") {
        entry.before = { status: o.status }; after = { status: "DELETED" };
        await call("DELETE", id);
      } else if (action === "rename") {
        const name = clip(body.name, 400); if (!name) throw new MetaError("Enter a name.");
        entry.before = { name: o.name }; after = { name };
        await call("POST", id, after);
      } else if (action === "budget") {
        const kind = body.kind === "lifetime" ? "lifetime_budget" : "daily_budget";
        if (level === "ad") throw new MetaError("Budgets are set on campaigns or ad sets, not ads.");
        if (o[kind] === undefined || o[kind] === null || o[kind] === "0") throw new MetaError(kind === "daily_budget" ? "This item has no daily budget (its budget is set on the campaign or as a lifetime budget)." : "This item has no lifetime budget.");
        entry.before = { [kind]: toMajor(o[kind], a) }; after = { [kind]: toMinor(body.amount, a) };
        await call("POST", id, after);
        after = { [kind]: Number(body.amount) };
      } else if (action === "schedule") {
        after = {};
        if (level === "ad") throw new MetaError("Schedules are set on campaigns or ad sets.");
        const endKey = level === "campaign" ? "stop_time" : "end_time";
        if (body.start) after.start_time = new Date(body.start).toISOString();
        if (body.end === "") after[endKey] = 0; else if (body.end) after[endKey] = new Date(body.end).toISOString();
        if (!Object.keys(after).length) throw new MetaError("Nothing to change.");
        entry.before = { start_time: o.start_time || "", end: o.end_time || o.stop_time || "" };
        await call("POST", id, after);
      } else if (action === "targeting") {
        if (level !== "adset") throw new MetaError("Targeting and placements are set on ad sets.");
        const t = buildTargeting(o.targeting, body.changes || {});
        entry.before = targetingSummary(o.targeting); after = targetingSummary(t);
        await call("POST", id, { targeting: t });
      } else if (action === "copy") {
        const r = await call("POST", id + "/copies", { deep_copy: body.deep === false ? "false" : "true", status_option: "PAUSED", rename_options: { rename_suffix: " – copy" } });
        after = { copied_id: r.copied_campaign_id || r.copied_adset_id || r.copied_ad_id || r.id || "", status: "PAUSED" };
      } else throw new MetaError("Unknown action.");
      log({ ...entry, after, ok: true });
      return { ok: true, after };
    } catch (e) { log({ ...entry, after: body, ok: false, error: e.message }); throw e; }
  }

  async function createCampaign(b, ip) {
    if (b.confirm !== true) throw new MetaError("Please confirm first.");
    const a = await account();
    const name = clip(b.name, 400); if (!name) throw new MetaError("Name the campaign.");
    const objective = ["OUTCOME_SALES", "OUTCOME_LEADS", "OUTCOME_TRAFFIC", "OUTCOME_ENGAGEMENT", "OUTCOME_AWARENESS"].includes(b.objective) ? b.objective : "OUTCOME_SALES";
    const cats = (b.specialAdCategories || []).filter((c) => /^[A-Z_]{3,40}$/.test(c));
    const p = { name, objective, status: "PAUSED", buying_type: "AUCTION", special_ad_categories: cats.length ? cats : ["NONE"] };
    if (cats.length) p.special_ad_category_country = ["US"];
    if (b.dailyBudget) { p.daily_budget = toMinor(b.dailyBudget, a); p.bid_strategy = "LOWEST_COST_WITHOUT_CAP"; }
    else p.is_adset_budget_sharing_enabled = false;
    const entry = { action: "create_campaign", name, level: "campaign", ip, before: null };
    try { const r = await call("POST", a.id + "/campaigns", p); log({ ...entry, id: r.id, after: { ...p, daily_budget: b.dailyBudget || null }, ok: true }); return { ok: true, id: r.id }; }
    catch (e) { log({ ...entry, after: p, ok: false, error: e.message }); throw e; }
  }

  async function createAdset(b, ip) {
    if (b.confirm !== true) throw new MetaError("Please confirm first.");
    const a = await account();
    const camp = await owned(b.campaignId);
    if (camp.type !== "campaign") throw new MetaError("Pick a campaign for the ad set.");
    const name = clip(b.name, 400); if (!name) throw new MetaError("Name the ad set.");
    const goal = ["OFFSITE_CONVERSIONS", "LINK_CLICKS", "LANDING_PAGE_VIEWS", "LEAD_GENERATION", "REACH", "IMPRESSIONS"].includes(b.optimization) ? b.optimization : "OFFSITE_CONVERSIONS";
    const p = { name, campaign_id: camp.id, status: "PAUSED", billing_event: "IMPRESSIONS", optimization_goal: goal, destination_type: "WEBSITE",
      targeting: buildTargeting({ geo_locations: { countries: ["US"] }, age_min: 18, age_max: 65 }, b.targeting || {}) };
    if (!(camp.daily_budget && camp.daily_budget !== "0") && !(camp.lifetime_budget && camp.lifetime_budget !== "0")) {
      p.daily_budget = toMinor(b.dailyBudget, a); p.bid_strategy = "LOWEST_COST_WITHOUT_CAP";
    }
    if (goal === "OFFSITE_CONVERSIONS") {
      const c = b.conversion || {};
      if (!isId(c.pixelId)) throw new MetaError("Pick the pixel the conversion is counted on.");
      if (c.customConversionId) p.promoted_object = { pixel_id: c.pixelId, custom_conversion_id: String(c.customConversionId), custom_event_type: "OTHER" };
      else if (c.customEvent) p.promoted_object = { pixel_id: c.pixelId, custom_event_type: "OTHER", custom_event_str: clip(c.customEvent, 50) };
      else p.promoted_object = { pixel_id: c.pixelId, custom_event_type: /^[A-Z_]{3,30}$/.test(c.event || "") ? c.event : "LEAD" };
    }
    if (b.start) p.start_time = new Date(b.start).toISOString();
    if (b.end) p.end_time = new Date(b.end).toISOString();
    const entry = { action: "create_adset", name, level: "adset", ip, before: null };
    try { const r = await call("POST", a.id + "/adsets", p); log({ ...entry, id: r.id, after: { ...p, daily_budget: p.daily_budget ? Number(b.dailyBudget) : null }, ok: true }); return { ok: true, id: r.id }; }
    catch (e) { log({ ...entry, after: p, ok: false, error: e.message }); throw e; }
  }

  async function upload(req, kind, name) {
    const a = await account();
    const max = kind === "video" ? 95 * 1024 * 1024 : 25 * 1024 * 1024;
    const chunks = []; let size = 0;
    await new Promise((resolve, reject) => {
      req.on("data", (c) => { size += c.length; if (size > max) { reject(new MetaError("File is too large (max " + Math.round(max / 1048576) + " MB).")); req.destroy(); } else chunks.push(c); });
      req.on("end", resolve); req.on("error", reject);
    });
    const buf = Buffer.concat(chunks);
    if (!buf.length) throw new MetaError("Empty file.");
    const fname = clip(name || (kind + "-" + Date.now()), 120).replace(/[^\w.-]+/g, "_");
    if (kind === "image") {
      const r = await call("POST", a.id + "/adimages", { bytes: buf.toString("base64"), name: fname });
      const img = Object.values(r.images || {})[0] || {};
      log({ action: "upload_image", name: fname, level: "media", before: null, after: { hash: img.hash, bytes: buf.length }, ok: true });
      return { ok: true, hash: img.hash, url: img.url || "" };
    }
    const form = new FormData();
    form.set("source", new Blob([buf]), fname);
    form.set("name", fname);
    const r = await call("POST", a.id + "/advideos", {}, { form });
    log({ action: "upload_video", id: r.id, name: fname, level: "media", before: null, after: { video_id: r.id, bytes: buf.length }, ok: true });
    return { ok: true, videoId: r.id };
  }

  /* CUSTOMER-LIST AUDIENCES (owner, 2026-11-23: "upload the [email openers] data in the custom audience using our api", added
     to the existing meta_audience_part1-4.csv audiences). POST a CSV in Meta's customer-list layout (headers email, phone, fn,
     ln, ct, st, zip, country; plain or already hashed): every value is normalised as Meta asks and SHA-256 hashed HERE, so
     Meta only ever receives hashes. Duplicate rows and columns empty on every row are dropped. Rows go to /{audience}/users
     in batches of 10,000 (Meta's per-call limit) as one upload session, in the background; GET audience-jobs reports progress.
     Adding never removes anyone; a failed run can be resumed with from=<batch>. */
  const AUD_JOBS = new Map();
  const AUD_BATCH = 10000;
  const pubJob = (j) => ({ id: j.id, audienceId: j.audienceId, audienceName: j.audienceName, state: j.state, rows: j.rows, skipped: j.skipped,
    schema: j.schema, batches: j.batches, done: j.done, received: j.received, invalid: j.invalid, started: j.started, finished: j.finished || "", error: j.error });
  async function audiences() {
    const a = await account();
    const rows = await all(a.id + "/customaudiences", { fields: "id,name,subtype,approximate_count_lower_bound,approximate_count_upper_bound,operation_status,delivery_status,customer_file_source,time_updated" });
    return rows.map((r) => ({ id: r.id, name: r.name, subtype: r.subtype || "", sizeLow: r.approximate_count_lower_bound ?? null, sizeHigh: r.approximate_count_upper_bound ?? null,
      operation: (r.operation_status || {}).description || "", delivery: (r.delivery_status || {}).description || "", source: r.customer_file_source || "", updated: r.time_updated || null }));
  }
  async function addAudienceUsers(req, id, confirmed, from, ip) {
    if (!confirmed) throw new MetaError("Please confirm first.");
    if (!isId(id)) throw new MetaError("Pick an audience.");
    const a = await account();
    let aud; try { aud = await call("GET", id, { fields: "id,name,account_id,subtype" }); } catch { throw new MetaError("Couldn't find that audience on Meta."); }
    if (String(aud.account_id || "").replace(/^act_/, "") !== String(a.account_id || a.id || "").replace(/^act_/, "")) throw new MetaError("That audience belongs to a different ad account.");
    if (aud.subtype && aud.subtype !== "CUSTOM") throw new MetaError("Only customer-list audiences take uploaded people (this one is " + aud.subtype + ").");
    for (const j of AUD_JOBS.values()) if (j.audienceId === id && j.state === "running") throw new MetaError("An upload to this audience is still running.");
    const max = 60 * 1024 * 1024, chunks = []; let size = 0;
    await new Promise((resolve, reject) => {
      req.on("data", (c) => { size += c.length; if (size > max) { reject(new MetaError("File is too large (max 60 MB); split it.")); req.destroy(); } else chunks.push(c); });
      req.on("end", resolve); req.on("error", reject);
    });
    const rows = parseCsv(Buffer.concat(chunks).toString("utf8").replace(/^﻿/, ""));
    const head = (rows.shift() || []).map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, "_"));
    const cols = []; const seen = new Set();
    head.forEach((h, i) => { const k = AUD_COLUMNS[h]; if (k && !seen.has(k)) { seen.add(k); cols.push({ i, k }); } });
    if (!seen.has("EMAIL") && !seen.has("PHONE")) throw new MetaError("The file needs an email or phone column (Meta's customer-list headers: email, phone, fn, ln, ct, st, zip, country).");
    const data = [], dup = new Set(); let skipped = 0;
    for (const r of rows) {
      const vals = cols.map((c) => normAudience(c.k, r[c.i]));
      if (!cols.some((c, j) => (c.k === "EMAIL" || c.k === "PHONE") && vals[j])) { skipped++; continue; }
      const key = vals.join("|"); if (dup.has(key)) { skipped++; continue; } dup.add(key);
      data.push(vals);
    }
    if (!data.length) throw new MetaError("No usable rows: each row needs a valid email or phone.");
    const keep = cols.map((c, j) => data.some((v) => v[j]));            // a column empty on every row adds nothing
    const schema = cols.filter((c, j) => keep[j]).map((c) => c.k);
    const packed = data.map((v) => v.filter((x, j) => keep[j]));
    const batches = Math.ceil(packed.length / AUD_BATCH), start = Math.min(Math.max(1, Math.floor(from) || 1), batches);
    const job = { id: "aj_" + crypto.randomBytes(6).toString("hex"), audienceId: aud.id || id, audienceName: aud.name || "", state: "running", rows: packed.length, skipped,
      schema, batches, done: start - 1, received: 0, invalid: 0, started: new Date().toISOString(), error: "" };
    AUD_JOBS.set(job.id, job);
    if (AUD_JOBS.size > 50) AUD_JOBS.delete(AUD_JOBS.keys().next().value);
    runAudienceJob(job, packed, ip);
    return { ok: true, job: pubJob(job) };
  }
  async function runAudienceJob(job, packed, ip) {
    const sessionId = crypto.randomInt(1, 2 ** 47);
    const wait = Number(process.env.META_AUDIENCE_RETRY_MS || 2000);
    const transient = /unknown error|unexpected|temporar|try again|too many|rate limit|request limit|timed? ?out|couldn't reach meta|http 5\d\d/i;
    try {
      for (let b = job.done; b < job.batches; b++) {
        const data = packed.slice(b * AUD_BATCH, (b + 1) * AUD_BATCH).map((v) => v.map(hashAud));
        const params = { payload: { schema: job.schema, data },
          session: { session_id: sessionId, batch_seq: b + 1, last_batch_flag: b === job.batches - 1, estimated_num_total: job.rows } };
        let r;
        for (let t = 1; ; t++) {
          try { r = await call("POST", job.audienceId + "/users", params); break; }
          catch (e) { if (t >= 5 || !transient.test(e.message)) throw e; await new Promise((ok) => setTimeout(ok, wait * 2 ** (t - 1))); }
        }
        /* Meta answers with totals for the whole session so far, not for this batch (seen live 2026-11-23: 10,000, 20,000 ...
           ending at the row count), so keep the latest */
        job.done = b + 1; job.received = Number(r.num_received || 0); job.invalid = Number(r.num_invalid_entries || 0);
      }
      job.state = "done";
    } catch (e) { job.state = "failed"; job.error = e.message + " (stopped after batch " + job.done + " of " + job.batches + "; resume with from=" + (job.done + 1) + ")"; }
    job.finished = new Date().toISOString();
    log({ action: "audience_add_users", id: job.audienceId, name: job.audienceName, level: "audience", ip, before: null,
      after: { rows: job.rows, skipped: job.skipped, schema: job.schema, batches: job.done + "/" + job.batches, received: job.received, invalid: job.invalid }, ok: job.state === "done", error: job.error });
  }

  async function createAd(b, ip) {
    if (b.confirm !== true) throw new MetaError("Please confirm first.");
    const a = await account();
    const adset = await owned(b.adsetId);
    if (adset.type !== "adset") throw new MetaError("Pick an ad set for the ad.");
    const name = clip(b.name, 400); if (!name) throw new MetaError("Name the ad.");
    if (!isId(b.pageId)) throw new MetaError("Pick the Facebook page the ad runs from.");
    let link; try { link = new URL(String(b.link || "")); if (!/^https?:$/.test(link.protocol)) throw 0; } catch { throw new MetaError("Enter the full website link (https://…)."); }
    const cta = /^[A-Z_]{3,30}$/.test(b.cta || "") ? b.cta : "LEARN_MORE";
    const text = clip(b.primaryText, 2000), headline = clip(b.headline, 255), desc = clip(b.description, 255);
    const spec = { page_id: b.pageId };
    if (isId(b.instagramId)) spec.instagram_user_id = b.instagramId;
    if (b.videoId) {
      if (!isId(b.videoId)) throw new MetaError("Bad video id.");
      let thumb = b.imageHash ? { image_hash: b.imageHash } : null;
      if (!thumb) {
        try { const t = await call("GET", b.videoId + "/thumbnails", {}); const pick = (t.data || []).find((x) => x.is_preferred) || (t.data || [])[0]; if (pick) thumb = { image_url: pick.uri }; } catch {}
      }
      if (!thumb) throw new MetaError("Meta is still processing the video. Wait a minute and try again, or add a thumbnail image.");
      spec.video_data = { video_id: b.videoId, message: text, title: headline, link_description: desc, ...thumb, call_to_action: { type: cta, value: { link: link.toString() } } };
    } else if (b.imageHash) {
      spec.link_data = { link: link.toString(), message: text, name: headline, description: desc, image_hash: String(b.imageHash), call_to_action: { type: cta, value: { link: link.toString() } } };
    } else throw new MetaError("Upload an image or a video first.");
    const urlTags = b.urlTags === "" ? "" : clip(b.urlTags || DEFAULT_URL_TAGS, 1000);
    const entry = { action: "create_ad", name, level: "ad", ip, before: null };
    try {
      const cr = await call("POST", a.id + "/adcreatives", { name: name + " – creative", object_story_spec: spec, ...(urlTags ? { url_tags: urlTags } : {}) });
      const ad = await call("POST", a.id + "/ads", { name, adset_id: adset.id, creative: { creative_id: cr.id }, status: "PAUSED" });
      log({ ...entry, id: ad.id, after: { adset: adset.id, creative: cr.id, link: link.toString(), urlTags, status: "PAUSED" }, ok: true });
      return { ok: true, id: ad.id, creativeId: cr.id };
    } catch (e) { log({ ...entry, after: { adset: adset.id, link: link.toString() }, ok: false, error: e.message }); throw e; }
  }

  /* EDIT AD (owner, 2026-11-21: "edit ads like pictures, targeting, everything, how it happens in Meta"). Meta never
     edits a creative in place: a new creative is made from the old one with the changes, and the ad is pointed at it,
     exactly what Ads Manager does behind "Edit" (and, like there, the ad goes back through review and its learning
     resets). Anything not sent keeps its current value; the page, Instagram account and picture carry over. */
  async function editAd(b, ip) {
    if (b.confirm !== true) throw new MetaError("Please confirm first.");
    const a = await account();
    const ad = await owned(b.id);
    if (ad.type !== "ad") throw new MetaError("Pick an ad to edit.");
    const cur = await call("GET", ad.id, { fields: "name,creative{id,name,object_story_spec,url_tags}" });
    const c = cur.creative || {}, os = c.object_story_spec || {};
    if (!os.page_id) throw new MetaError("This ad was made from an existing Facebook post, so its picture and text can't be swapped here. Duplicate it, or make a new ad.");
    const ld = os.link_data, vd = os.video_data;
    const old = ld ? { text: ld.message || "", headline: ld.name || "", desc: ld.description || "", link: ld.link || "", cta: (ld.call_to_action || {}).type || "LEARN_MORE" }
      : vd ? { text: vd.message || "", headline: vd.title || "", desc: vd.link_description || "", link: ((vd.call_to_action || {}).value || {}).link || "", cta: (vd.call_to_action || {}).type || "LEARN_MORE" }
      : null;
    if (!old) throw new MetaError("This ad's format (carousel or catalogue) can't be edited here yet. Edit it in Ads Manager.");
    const pick = (k, max, o) => (b[k] === undefined || b[k] === null ? o : clip(b[k], max));
    const text = pick("primaryText", 2000, old.text), headline = pick("headline", 255, old.headline), desc = pick("description", 255, old.desc);
    let link; try { link = new URL(String(b.link == null ? old.link : b.link)); if (!/^https?:$/.test(link.protocol)) throw 0; } catch { throw new MetaError("Enter the full website link (https://…)."); }
    const cta = /^[A-Z_]{3,30}$/.test(b.cta || "") ? b.cta : old.cta;
    const spec = { page_id: os.page_id };
    if (os.instagram_user_id) spec.instagram_user_id = os.instagram_user_id;
    else if (os.instagram_actor_id) spec.instagram_actor_id = os.instagram_actor_id;
    const ctaObj = { type: cta, value: { link: link.toString() } };
    let media = "kept";
    if (b.videoId) {
      if (!isId(b.videoId)) throw new MetaError("Bad video id.");
      let thumb = b.imageHash ? { image_hash: String(b.imageHash) } : null;
      if (!thumb) { try { const t = await call("GET", b.videoId + "/thumbnails", {}); const pk = (t.data || []).find((x) => x.is_preferred) || (t.data || [])[0]; if (pk) thumb = { image_url: pk.uri }; } catch {} }
      if (!thumb) throw new MetaError("Meta is still processing the video. Wait a minute and try again, or add a thumbnail image.");
      spec.video_data = { video_id: b.videoId, message: text, title: headline, link_description: desc, ...thumb, call_to_action: ctaObj }; media = "new video";
    } else if (b.imageHash) {
      spec.link_data = { link: link.toString(), message: text, name: headline, description: desc, image_hash: String(b.imageHash), call_to_action: ctaObj }; media = "new image";
    } else if (ld) {
      const img = ld.image_hash ? { image_hash: ld.image_hash } : ld.picture ? { picture: ld.picture } : {};
      spec.link_data = { link: link.toString(), message: text, name: headline, description: desc, ...img, call_to_action: ctaObj };
    } else {
      const th = vd.image_hash ? { image_hash: vd.image_hash } : vd.image_url ? { image_url: vd.image_url } : {};
      spec.video_data = { video_id: vd.video_id, message: text, title: headline, link_description: desc, ...th, call_to_action: ctaObj };
    }
    const urlTags = b.urlTags === undefined || b.urlTags === null ? (c.url_tags || "") : clip(b.urlTags, 1000);
    const before = { creative: c.id, text: old.text, headline: old.headline, description: old.desc, link: old.link, cta: old.cta, urlTags: c.url_tags || "" };
    const entry = { action: "edit_ad", id: ad.id, name: ad.name, level: "ad", ip, before };
    try {
      const cr = await call("POST", a.id + "/adcreatives", { name: (cur.name || ad.name) + " – edit " + new Date().toISOString().slice(0, 16).replace("T", " "), object_story_spec: spec, ...(urlTags ? { url_tags: urlTags } : {}) });
      await call("POST", ad.id, { creative: { creative_id: cr.id } });
      const after = { creative: cr.id, text, headline, description: desc, link: link.toString(), cta, urlTags, media };
      log({ ...entry, after, ok: true });
      for (const k of SUG_DEEP.keys()) if (k.startsWith(ad.id + "|")) SUG_DEEP.delete(k);   /* the copy changed: old review is stale */
      return { ok: true, creativeId: cr.id, after };
    } catch (e) { log({ ...entry, after: { text, headline, link: link.toString(), media }, ok: false, error: e.message }); throw e; }
  }

  /* AI SUGGESTIONS (owner, 2026-11-21: "add AI suggestions in ads to make it better"). Gemini reads the item's own numbers
     for the chosen range (and, for an ad, its picture and copy) and answers with fixes and three compliant copy versions. */
  /* the quick and deep requests arrive together: they share one read of Meta (2 minutes); deep answers are kept 6 hours */
  const SUG_FACTS = new Map(), SUG_DEEP = new Map();
  async function suggestInput(b) {
    const o = await owned(b.id);
    const level = o.type === "campaign" ? "campaigns" : o.type === "adset" ? "adsets" : "ads";
    const parent = o.type === "campaign" ? "" : o.type === "adset" ? o.campaign_id : o.adset_id;
    const preset = b.preset || "last_7d";
    const [rows, acct, kids] = await Promise.all([
      list(level, parent, preset, b.since || "", b.until || ""),
      account(),
      o.type !== "ad" ? list(o.type === "campaign" ? "adsets" : "ads", o.id, preset, b.since || "", b.until || "").catch(() => []) : Promise.resolve([]),
    ]);
    const me = rows.find((r) => r.id === o.id);
    if (!me) throw new MetaError("Couldn't read this item's numbers.");
    const facts = { level: o.type, name: me.name, status: me.status, delivery: me.effective, objective: me.objective, optimization: me.optimization,
      resultType: me.resultLabel, budget: me.dailyBudget ? me.dailyBudget + " a day" : me.lifetimeBudget ? me.lifetimeBudget + " lifetime" : "", currency: acct.currency,
      range: b.preset === "custom" ? b.since + " to " + b.until : preset, stats: me.stats, targeting: me.targeting || null };
    if (o.type !== "ad") {
      facts.children = kids.slice(0, 15).map((k) => ({ name: k.name, status: k.status, stats: k.stats, copy: k.creative ? { headline: k.creative.title, text: k.creative.body } : undefined }));
    } else if (me.creative) {
      facts.creative = { headline: me.creative.title, primaryText: me.creative.body, description: me.creative.description, button: me.creative.cta, link: me.creative.link, video: me.creative.video };
    }
    const parts = [{ text: "Item to review (JSON):\n" + JSON.stringify(facts) }];
    const img = me.creative && (me.creative.image || me.creative.thumb);
    if (img) {
      try {
        const r = await fetch(img, { signal: AbortSignal.timeout(12000) });
        const buf = Buffer.from(await r.arrayBuffer());
        if (r.ok && buf.length < 4e6) parts.push({ text: "The ad's picture:" }, { inline_data: { mime_type: (r.headers.get("content-type") || "image/jpeg").split(";")[0], data: buf.toString("base64") } });
      } catch {}
    }
    return { type: o.type, parts };
  }
  async function suggest(b) {
    const key = getSetting("gemini_api_key") || process.env.GEMINI_API_KEY || "";
    if (!key) throw new MetaError("Add a Gemini key first (Insights → Ads & creatives → Creative predictor), then try again.");
    const quick = b.mode === "quick";
    const model = quick ? SUGGEST_QUICK : getSetting("meta_suggest_model") || SUGGEST_MODEL;
    const ck = [b.id, b.preset || "last_7d", b.since || "", b.until || ""].join("|");
    const now = Date.now();
    for (const [k, v] of SUG_FACTS) if (now - v.at > 120000) SUG_FACTS.delete(k);
    for (const [k, v] of SUG_DEEP) if (now - v.at > 6 * 3600000) SUG_DEEP.delete(k);
    if (!quick && !b.fresh && SUG_DEEP.has(ck)) { const c = SUG_DEEP.get(ck); return { ...c.out, cachedAt: new Date(c.at).toISOString() }; }
    let f = SUG_FACTS.get(ck);
    if (!f) { f = { at: now, p: suggestInput(b) }; SUG_FACTS.set(ck, f); f.p.catch(() => SUG_FACTS.delete(ck)); }
    const { type, parts } = await f.p;
    const out = await geminiJson({ key, model, system: SUGGEST_SYSTEM, parts, quick });
    const arr = (x) => (Array.isArray(x) ? x : []);
    const res = { ok: true, level: type, mode: quick ? "quick" : "deep", verdict: clip(out.verdict, 400),
      fixes: arr(out.fixes).slice(0, 6).map((f) => ({ title: clip(f.title, 120), why: clip(f.why, 500) })),
      copies: type === "ad" ? arr(out.copies).slice(0, 3).map((c) => ({ headline: clip(c.headline, 255), primaryText: clip(c.primaryText, 2000), description: clip(c.description, 255), angle: clip(c.angle, 200) })) : [],
      compliance: arr(out.compliance).slice(0, 6).map((x) => clip(x, 300)), model: out.__model || model, sawImage: parts.length > 1 };
    if (!quick) SUG_DEEP.set(ck, { at: Date.now(), out: res });
    return res;
  }

  async function searchRegions(q) {
    const r = await call("GET", "search", { type: "adgeolocation", location_types: ["region"], country_code: "US", q: clip(q, 60), limit: 15 });
    return (r.data || []).map((x) => ({ key: String(x.key), name: x.name }));
  }

  // ---- page ----------------------------------------------------------------------------------
  let PAGE = "";
  try { PAGE = withHeader(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "meta-manage.html"), "utf8"), "meta"); }
  catch (e) { console.error("[meta-manage] page missing:", e.message); }

  async function readJson(req) {
    return new Promise((resolve) => { let d = ""; req.on("data", (c) => { d += c; if (d.length > 2e6) req.destroy(); }); req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } }); req.on("error", () => resolve({})); });
  }

  async function handle(req, res, method, url, ip) {
    const [pathname, qs] = url.split("?");
    if (pathname === "/admin/meta" || pathname === "/admin/meta/") {
      if (method !== "GET") return false;
      if (!isAuthed(req)) { res.writeHead(302, { Location: "/admin/login" }); res.end(); return true; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.end(PAGE); return true;
    }
    if (!pathname.startsWith("/api/admin/meta/")) return false;
    if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
    const q = new URLSearchParams(qs || "");
    const route = pathname.slice("/api/admin/meta/".length);
    const ok = (d) => send(res, 200, d, { "Cache-Control": "no-store" });
    try {
      if (method === "GET" && route === "account") { const a = await account(q.get("fresh") === "1"); return ok({ ok: true, account: a }), true; }
      if (method === "GET" && route === "assets") return ok({ ok: true, ...(await assets()) }), true;
      if (method === "GET" && route === "list") return ok({ ok: true, items: await list(q.get("level") || "campaigns", q.get("parent") || "", q.get("preset") || "last_7d", q.get("since") || "", q.get("until") || "") }), true;
      if (method === "GET" && route === "hourly") return ok(await hourly(q)), true;
      if (method === "GET" && route === "regions") return ok({ ok: true, items: await searchRegions(q.get("q") || "") }), true;
      if (method === "GET" && route === "changes") {
        const rows = db.prepare("SELECT at, action, object_id, object_name, level, before, after, ok, error FROM meta_changes ORDER BY at DESC LIMIT 200").all()
          .map((r) => ({ ...r, before: safeParse(r.before), after: safeParse(r.after), ok: !!r.ok }));
        return ok({ ok: true, items: rows }), true;
      }
      if (method === "POST" && route === "upload") return ok(await upload(req, q.get("kind") === "video" ? "video" : "image", q.get("name") || "")), true;
      if (method === "GET" && route === "audiences") return ok({ ok: true, items: await audiences() }), true;
      if (method === "GET" && route === "audience-jobs") return ok({ ok: true, items: [...AUD_JOBS.values()].reverse().map(pubJob) }), true;
      if (method === "POST" && route === "audience-users") return ok(await addAudienceUsers(req, q.get("id") || "", q.get("confirm") === "1", Number(q.get("from") || 1), ip)), true;
      if (method === "POST") {
        const b = await readJson(req);
        if (route === "action") return ok(await act(b, ip)), true;
        if (route === "campaign") return ok(await createCampaign(b, ip)), true;
        if (route === "adset") return ok(await createAdset(b, ip)), true;
        if (route === "ad") return ok(await createAd(b, ip)), true;
        if (route === "edit-ad") return ok(await editAd(b, ip)), true;
        if (route === "suggest") return ok(await suggest(b)), true;
      }
      send(res, 404, { ok: false, error: "not found" }); return true;
    } catch (e) {
      const msg = e instanceof MetaError ? e.message : ("Something went wrong: " + e.message);
      if (!(e instanceof MetaError)) console.error("[meta-manage]", e);
      send(res, 200, { ok: false, error: msg }, { "Cache-Control": "no-store" }); return true;
    }
  }
  return { handle };
}
function safeParse(s) { try { return JSON.parse(s); } catch { return s; } }
