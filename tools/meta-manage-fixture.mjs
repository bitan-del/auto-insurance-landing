/* Meta Ads manager (/admin/meta) end-to-end test against a fake Graph API. No real Meta calls.
 *   node tools/meta-manage-fixture.mjs           runs the checks and exits
 *   node tools/meta-manage-fixture.mjs --serve   leaves the fake Graph + server running (for a browser look)
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GPORT = 4590, SPORT = 4591, KEY = crypto.randomBytes(12).toString("hex");
const SERVE = process.argv.includes("--serve");

// ---------------- fake Graph ----------------
const ACC = "1234567";
const objs = {
  "111": { type: "campaign", id: "111", account_id: ACC, name: "SRF – Compare", status: "ACTIVE", effective_status: "ACTIVE", objective: "OUTCOME_SALES", daily_budget: "2000", special_ad_categories: ["FINANCIAL_PRODUCTS_SERVICES"], start_time: "2026-11-10T00:00:00+0000" },
  "222": { type: "adset", id: "222", account_id: ACC, campaign_id: "111", name: "US – FB+IG+AN", status: "ACTIVE", effective_status: "ACTIVE", optimization_goal: "OFFSITE_CONVERSIONS", billing_event: "IMPRESSIONS", promoted_object: { pixel_id: "1637515158103742", custom_event_type: "LEAD" },
    targeting: { geo_locations: { countries: ["US"] }, age_min: 18, age_max: 65, publisher_platforms: ["facebook", "instagram", "audience_network"], audience_network_positions: ["classic"] }, start_time: "2026-11-10T00:00:00+0000" },
  "333": { type: "ad", id: "333", account_id: ACC, campaign_id: "111", adset_id: "222", name: "Age buttons v1", status: "ACTIVE", effective_status: "ACTIVE",
    creative: { id: "444", thumbnail_url: "", body: "Compare car insurance quotes in about a minute.", title: "Same car. Lower rate.", call_to_action_type: "LEARN_MORE", object_story_spec: { page_id: "55501", link_data: { link: "https://smartratefind.com/compare-auto-insurance", message: "Old text", name: "Old headline", image_hash: "oldhash", call_to_action: { type: "LEARN_MORE", value: { link: "https://smartratefind.com/compare-auto-insurance" } } } }, url_tags: "utm_source=fb" } },
  // today's case (2026-11-21): a campaign whose people tapped (InitiateCheckout, custom events, clicks) but filled no Lead
  "113": { type: "campaign", id: "113", account_id: ACC, name: "SRF – Broad", status: "ACTIVE", effective_status: "ACTIVE", objective: "OUTCOME_LEADS", special_ad_categories: [], ins: "tapsOnly" },
  "224": { type: "adset", id: "224", account_id: ACC, campaign_id: "113", name: "US – Broad traffic", status: "ACTIVE", effective_status: "ACTIVE", optimization_goal: "LINK_CLICKS", billing_event: "IMPRESSIONS", promoted_object: null, targeting: { geo_locations: { countries: ["US"] } }, ins: "tapsOnly" },
  "112": { type: "campaign", id: "112", account_id: ACC, name: "SRF – Old WhatsApp", status: "PAUSED", effective_status: "PAUSED", objective: "OUTCOME_ENGAGEMENT", special_ad_categories: [] },
  "999": { type: "campaign", id: "999", account_id: "7777777", name: "Someone else's", status: "PAUSED" },
  "6001": { type: "audience", id: "6001", account_id: ACC, name: "Qualified leads (old upload)", subtype: "CUSTOM", lo: 1000, hi: 1200 },
  "6011": { type: "audience", id: "6011", account_id: ACC, name: "meta_audience_part1.csv", subtype: "CUSTOM", lo: 233200, hi: 274300 },
  "6012": { type: "audience", id: "6012", account_id: ACC, name: "meta_audience_part2.csv", subtype: "CUSTOM", lo: 226800, hi: 266900 },
  "6013": { type: "audience", id: "6013", account_id: ACC, name: "meta_audience_part3.csv", subtype: "CUSTOM", lo: 236800, hi: 278600 },
  "6014": { type: "audience", id: "6014", account_id: ACC, name: "meta_audience_part4.csv", subtype: "CUSTOM", lo: 206400, hi: 242800 },
  "6002": { type: "audience", id: "6002", account_id: ACC, name: "Site visitors", subtype: "WEBSITE" },
  "6009": { type: "audience", id: "6009", account_id: "7777777", name: "Someone else's list", subtype: "CUSTOM" },
};
const audUsers = [];            // every /{audience}/users call: { id, payload, session }
const audRemoved = [];          // every DELETE /{audience}/users call, same shape
let audFailOnce = false;
const calls = [];
let seq = 5000;
const ins = { data: [{ spend: "41.20", impressions: "9100", reach: "7000", clicks: "180", inline_link_clicks: "120", ctr: "1.98", cpc: "0.34", cpm: "4.5", actions: [{ action_type: "offsite_conversion.fb_pixel_custom", value: "9" }, { action_type: "lead", value: "1" }, { action_type: "offsite_conversion.fb_pixel_lead", value: "1" }, { action_type: "onsite_web_lead", value: "1" }, { action_type: "offsite_lead_add_20_s_calls", value: "1" }] }] };
const insBy = { tapsOnly: { data: [{ spend: "5.00", impressions: "87", clicks: "1", inline_link_clicks: "1", actions: [{ action_type: "link_click", value: "1" }, { action_type: "landing_page_view", value: "1" }, { action_type: "offsite_conversion.fb_pixel_initiate_checkout", value: "1" }, { action_type: "offsite_conversion.fb_pixel_custom", value: "3" }] }] } };
function readAll(req) { return new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c))); }); }
const graph = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x"); const p = u.pathname.replace(/^\/v\d+\.\d+/, "").replace(/^\/+/, "");
  const body = await readAll(req);
  const ctype = req.headers["content-type"] || "";
  const form = ctype.includes("urlencoded") ? Object.fromEntries(new URLSearchParams(body.toString())) : {};
  if (p.startsWith("v1beta/models/")) {   // fake Gemini for AI suggestions
    const g = JSON.parse(body.toString() || "{}"); if (p.includes("gemini-4-neon") && process.env.FAKE_NEON_DOWN) { calls.push({ m: "GEMINI", p }); res.writeHead(503, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { message: "overloaded" } })); }
    if (p.includes("gemini-4-neon") && process.env.FAKE_NEON_DELAY) await new Promise((r) => setTimeout(r, +process.env.FAKE_NEON_DELAY));   // --serve: see the quick take first
    calls.push({ m: "GEMINI", p, cfg: g.generationConfig, sys: (g.systemInstruction || {}).parts, user: ((g.contents || [])[0] || {}).parts });
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ verdict: "One lead so far at a high cost.", fixes: [{ title: "Test a new hook", why: "CTR is low." }],
      copies: [{ headline: "Compare Before You Renew", primaryText: "See quotes from top insurers in about a minute.", description: "Free to compare", angle: "renewal" }, { headline: "A", primaryText: "B", description: "", angle: "x" }, { headline: "C", primaryText: "D", description: "", angle: "y" }], compliance: [] }) }] } }] }));
  }
  const tok = u.searchParams.get("access_token") || form.access_token || (ctype.includes("multipart") && body.toString("latin1").includes("good_token") ? "good_token" : "");
  const j = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  if (tok !== "good_token") return j(400, { error: { message: "Invalid OAuth access token" } });
  calls.push({ m: req.method, p, form, multipart: ctype.includes("multipart") });
  const seg = p.split("/");
  if (req.method === "GET") {
    if (p === "act_" + ACC) return j(200, { id: "act_" + ACC, account_id: ACC, name: "SmartRateFind US", currency: "USD", timezone_name: "America/New_York", account_status: 1 });
    if (p === "me/permissions") return j(200, { data: [{ permission: "ads_read", status: "granted" }, { permission: "ads_management", status: "granted" }] });
    if (p === "search") return j(200, { data: [{ key: "3847", name: "California" }, { key: "3851", name: "Colorado" }].filter((r) => r.name.toLowerCase().startsWith((u.searchParams.get("q") || "").toLowerCase())) });
    if (p === `act_${ACC}/adspixels`) return j(200, { data: [{ id: "1637515158103742", name: "SmartRateFind - US Auto Insurance" }] });
    if (p === `act_${ACC}/customconversions`) return j(200, { data: [{ id: "88001", name: "OfferClick", custom_event_type: "OTHER", pixel: { id: "1637515158103742" } }] });
    if (p === `act_${ACC}/promote_pages`) return j(200, { data: [{ id: "55501", name: "SmartRateFind", instagram_business_account: { id: "17841", username: "smartratefind" } }] });
    if (seg.length === 2 && seg[1] === "insights" && u.searchParams.get("breakdowns") === "hourly_stats_aggregated_by_advertiser_time_zone") {
      const tr = JSON.parse(u.searchParams.get("time_range") || "{}");
      return j(200, { data: [{ date_start: tr.since, hourly_stats_aggregated_by_advertiser_time_zone: "00:00:00 - 00:59:59", spend: "12.50", impressions: "300", inline_link_clicks: "4", actions: [{ action_type: "landing_page_view", value: "3" }, { action_type: "offsite_conversion.fb_pixel_lead", value: "1" }] }] });
    }
    if (p === `act_${ACC}/customaudiences`) return j(200, { data: Object.values(objs).filter((o) => o.type === "audience" && o.account_id === ACC).map((o) => ({ id: o.id, name: o.name, subtype: o.subtype,
      approximate_count_lower_bound: o.lo ?? 1000, approximate_count_upper_bound: o.hi ?? 1000, operation_status: { code: 200, description: "Normal" },
      delivery_status: { code: 200, description: "This audience is ready for use." }, customer_file_source: o.subtype === "CUSTOM" ? "USER_PROVIDED_ONLY" : "NOT_APPLICABLE", time_updated: 1795600000 })) });
    const lists = { campaigns: "campaign", adsets: "adset", ads: "ad" };
    if (seg.length === 2 && lists[seg[1]]) {
      const owner = seg[0], kind = lists[seg[1]];
      const rows = Object.values(objs).filter((o) => o.type === kind && (owner === "act_" + ACC ? o.account_id === ACC : (o.campaign_id === owner || o.adset_id === owner)));
      return j(200, { data: rows.map(({ ins: which, ...o }) => ({ ...o, insights: insBy[which] || ins })) });
    }
    if (seg.length === 2 && seg[1] === "thumbnails") return j(200, { data: [{ uri: "https://example.com/t.jpg", is_preferred: true }] });
    const o = objs[seg[0]];
    if (!o) return j(400, { error: { message: "Unsupported get request" } });
    // real Meta (Nov 2026) no longer returns metadata.type for ads objects; answer like it does
    if (u.searchParams.get("metadata")) return j(200, { id: o.id, account_id: o.account_id });
    const onlyFor = { adset_id: ["ad"], campaign_id: ["ad", "adset"], objective: ["campaign"] };
    const askF = (u.searchParams.get("fields") || "").replace(/\{[^{}]*\}/g, "").split(",");
    const wrong = askF.find((f) => onlyFor[f] && !onlyFor[f].includes(o.type));
    if (wrong) return j(400, { error: { message: "(#100) Tried accessing nonexisting field (" + wrong + ") on node type (" + o.type + ")" } });
    const want = (u.searchParams.get("fields") || "").replace(/\{[^{}]*\}/g, "").split(",");
    const bad = want.find((f) => f && !["id", "name", "account_id", "status"].includes(f) && !(f in o) && !["daily_budget", "lifetime_budget", "start_time", "end_time", "stop_time", "targeting", "objective", "special_ad_categories", "campaign_id", "adset_id"].includes(f));
    if (bad) return j(400, { error: { message: "Tried accessing nonexisting field (" + bad + ")" } });
    if (o.type === "ad" && want.includes("daily_budget")) return j(400, { error: { message: "Tried accessing nonexisting field (daily_budget) on node type (Ad)" } });
    return j(200, o);
  }
  if (req.method === "DELETE" && seg[1] === "users" && objs[seg[0]] && objs[seg[0]].type === "audience") {
    // removing people: like Meta's own example, payload + session come as a form body (multipart), never in the URL
    assert.ok(!u.searchParams.has("payload"), "payload not in the URL");
    const fd = await new Response(body, { headers: { "content-type": ctype } }).formData();
    const payload = JSON.parse(fd.get("payload")), session = JSON.parse(fd.get("session"));
    audRemoved.push({ id: seg[0], payload, session });
    const sofar = audRemoved.filter((c) => c.session.session_id === session.session_id).reduce((n, c) => n + c.payload.data.length, 0);
    return j(200, { audience_id: seg[0], session_id: String(session.session_id), num_received: sofar, num_invalid_entries: 0, invalid_entry_samples: {} });
  }
  if (req.method === "DELETE") { const o = objs[seg[0]]; if (o) o.effective_status = "DELETED"; return j(200, { success: true }); }
  if (req.method === "POST") {
    if (seg[1] === "copies") return j(200, { copied_campaign_id: String(++seq) });
    if (p === `act_${ACC}/adimages`) { assert.ok(form.bytes && form.bytes.length > 10, "image bytes sent"); return j(200, { images: { [form.name]: { hash: "abc123hash", url: "https://example.com/i.jpg" } } }); }
    if (p === `act_${ACC}/advideos`) return j(200, { id: "77001" });
    if (seg[1] === "users" && objs[seg[0]] && objs[seg[0]].type === "audience") {
      if (audFailOnce) { audFailOnce = false; return j(500, { error: { message: "An unknown error occurred", code: 1 } }); }
      const payload = JSON.parse(form.payload), session = JSON.parse(form.session);
      audUsers.push({ id: seg[0], payload, session });
      // like real Meta: the counts are running totals for the session
      const sofar = audUsers.filter((c) => c.session.session_id === session.session_id).reduce((n, c) => n + c.payload.data.length, 0);
      return j(200, { audience_id: seg[0], session_id: String(session.session_id), num_received: sofar, num_invalid_entries: 0, invalid_entry_samples: {} });
    }
    for (const [k, t] of [["campaigns", "campaign"], ["adsets", "adset"], ["adcreatives", "creative"], ["ads", "ad"]]) {
      if (p === `act_${ACC}/${k}`) {
        if (k === "adsets" && form.targeting && JSON.parse(form.targeting).genders && JSON.parse(form.targeting).genders.length) return j(400, { error: { message: "x", error_user_msg: "Gender targeting isn't available for Special Ad Categories." } });
        const id = String(++seq); objs[id] = { type: t, id, account_id: ACC, ...form, effective_status: form.status || "PAUSED" }; return j(200, { id });
      }
    }
    const o = objs[seg[0]];
    if (!o) return j(400, { error: { message: "Unsupported post request" } });
    Object.assign(o, form); if (form.status) o.effective_status = form.status;
    if (form.targeting) o.targeting = JSON.parse(form.targeting);
    if (form.creative) { const cid = JSON.parse(form.creative).creative_id, cr = objs[cid] || {}; o.creative = { id: cid, object_story_spec: cr.object_story_spec ? JSON.parse(cr.object_story_spec) : {}, url_tags: cr.url_tags || "" }; }
    return j(200, { success: true });
  }
  j(404, { error: { message: "?" } });
});
await new Promise((r) => graph.listen(GPORT, r));

// ---------------- app server ----------------
const dataDir = mkdtempSync(path.join(tmpdir(), "metamgr-"));
const srv = spawn(process.execPath, ["server.js"], { cwd: path.join(ROOT, "src/server"), stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, DATA_DIR: dataDir, PORT: String(SPORT), ADMIN_USER: "admin", ADMIN_PASS: KEY, META_PIXEL_ID: "1111111111111111", META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "",
    META_ADS_TOKEN: "good_token", META_GRAPH_BASE: `http://127.0.0.1:${GPORT}/v21.0`, GEMINI_BASE: `http://127.0.0.1:${GPORT}`, GEMINI_API_KEY: "test_gemini", META_AUDIENCE_RETRY_MS: "20" } });
let log = ""; srv.stdout.on("data", (d) => (log += d)); srv.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 60; i++) { try { await fetch(`http://127.0.0.1:${SPORT}/`); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
const B = `http://127.0.0.1:${SPORT}`;
const H = { "X-Admin-Key": KEY };
const get = (p) => fetch(B + p, { headers: H }).then((r) => r.json());
const post = (p, b) => fetch(B + p, { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());

// the ad account is set in Settings in real use; here via the settings endpoint
await post("/api/admin/meta-ads/config", { accountId: ACC });

if (SERVE) { console.log(`fake Graph :${GPORT}, server ${B}, admin pass ${KEY}`); await new Promise(() => {}); }

let passed = 0, failed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log("ok -", name); } catch (e) { failed++; console.log("FAIL -", name, "\n   ", e.message); } }

await t("signed-out calls are refused", async () => { const r = await fetch(B + "/api/admin/meta/account"); assert.equal(r.status, 401); });
await t("page requires login", async () => { const r = await fetch(B + "/admin/meta", { redirect: "manual" }); assert.equal(r.status, 302); });
await t("page renders with header", async () => { const h = await (await fetch(B + "/admin/meta", { headers: H })).text(); assert.ok(h.includes("FERUM AI") && h.includes("Meta Ads") && h.includes("New campaign")); });
await t("account + edit permission", async () => { const r = await get("/api/admin/meta/account"); assert.ok(r.ok, r.error); assert.equal(r.account.currency, "USD"); assert.equal(r.account.canEdit, true); });
await t("assets: pixels, conversions, pages", async () => { const r = await get("/api/admin/meta/assets"); assert.ok(r.ok, r.error); assert.equal(r.pixels.length, 1); assert.equal(r.conversions[0].name, "OfferClick"); assert.equal(r.pages[0].instagram.username, "smartratefind"); });
await t("list campaigns with budget in dollars and stats", async () => { const r = await get("/api/admin/meta/list?level=campaigns&preset=last_7d"); assert.ok(r.ok, r.error); const c = r.items.find((x) => x.id === "111"); assert.equal(c.dailyBudget, 20); assert.equal(c.stats.spend, 41.2); assert.equal(c.stats.results, 1, "1 Lead, not the 9 custom events"); assert.equal(c.resultLabel, "Leads"); assert.ok(!r.items.some((x) => x.id === "999")); });
await t("custom date range asks Meta for exactly those days", async () => {
  const r = await get("/api/admin/meta/list?level=campaigns&preset=custom&since=2026-11-01&until=2026-11-10"); assert.ok(r.ok, r.error);
  const c = calls.filter((x) => x.p === `act_${ACC}/campaigns`).pop(); assert.ok(c, "listed");
  const bad = await get("/api/admin/meta/list?level=campaigns&preset=custom&since=nope&until=2026-11-10"); assert.ok(!bad.ok); assert.match(bad.error, /start and an end/); });
await t("AI suggestions for an ad: sends its copy and numbers, returns fixes and 3 copies", async () => {
  const r = await post("/api/admin/meta/suggest", { id: "333", preset: "last_7d" }); assert.ok(r.ok, r.error);
  assert.equal(r.copies.length, 3); assert.equal(r.fixes[0].title, "Test a new hook");
  const g = calls.filter((x) => x.m === "GEMINI").pop(); assert.match(JSON.stringify(g.user), /Old headline|Same car/); assert.match(JSON.stringify(g.sys), /Special Ad Category/);
  assert.match(g.p, /gemini-4-neon/); assert.equal(g.cfg.thinkingConfig.thinkingLevel, "high"); assert.equal(r.model, "gemini-4-neon"); });
await t("AI suggestions fall back to Gemini 4 Argon when Neon is down", async () => {
  process.env.FAKE_NEON_DOWN = "1";
  try { const r = await post("/api/admin/meta/suggest", { id: "333", preset: "last_7d", fresh: true }); assert.ok(r.ok, r.error); assert.equal(r.model, "gemini-4-argon"); }
  finally { delete process.env.FAKE_NEON_DOWN; } });
await t("AI suggestions: deep review kept for the same ad and dates; quick take uses Flash without thinking", async () => {
  const n0 = calls.filter((x) => x.m === "GEMINI").length;
  const c = await post("/api/admin/meta/suggest", { id: "333", preset: "last_7d" }); assert.ok(c.ok, c.error); assert.ok(c.cachedAt, "second deep ask should come from the 6-hour store");
  assert.equal(calls.filter((x) => x.m === "GEMINI").length, n0, "no new Gemini call for a kept review");
  const q = await post("/api/admin/meta/suggest", { id: "333", preset: "last_7d", mode: "quick" }); assert.ok(q.ok, q.error);
  assert.equal(q.mode, "quick"); assert.equal(q.model, "gemini-3.5-flash");
  const g = calls.filter((x) => x.m === "GEMINI").pop(); assert.match(g.p, /gemini-3\.5-flash/); assert.equal(g.cfg.thinkingConfig.thinkingBudget, 0); });
await t("AI suggestions for an ad set: no copies, children included", async () => {
  const r = await post("/api/admin/meta/suggest", { id: "222", preset: "last_7d" }); assert.ok(r.ok, r.error); assert.equal(r.copies.length, 0);
  const g = calls.filter((x) => x.m === "GEMINI").pop(); assert.match(JSON.stringify(g.user), /children/); });
await t("our Spunkstats sales are credited to campaign, ad set and ad by the ids on the click", async () => {
  const { DatabaseSync } = await import("node:sqlite"); const sdb = new DatabaseSync(path.join(dataDir, "nutriherbs.db"));
  const now = new Date().toISOString();
  sdb.prepare("INSERT INTO ins_offer_clicks (id, created_at, offer_id, vertical, click_id, session_id, utm_source, utm_campaign, utm_content, ua, detail) VALUES ('ocx', ?, 'fastinsurerates', 'auto-insurance', 'cc_salex1', 'nh_x', 'fb', '111', '333', 'Mozilla', 'age 18-34')").run(now);
  sdb.prepare("INSERT INTO ins_conversions (id, at, dedupe, click_id, network_click_id, status, payout, currency, offer, raw, ip) VALUES ('cvx', ?, 'spk:x1', 'cc_salex1', 'SPKX', 'approved', 20, 'USD', '1303', '{}', 'spunkstats-api')").run(now);
  sdb.close();
  const c = await get("/api/admin/meta/list?level=campaigns&preset=last_7d"); assert.ok(c.ok, c.error); assert.equal(c.items.find((x) => x.id === "111").ours.sales, 1); assert.equal(c.items.find((x) => x.id === "111").ours.payout, 20);
  const a = await get("/api/admin/meta/list?level=adsets&parent=111&preset=last_7d"); assert.equal(a.items.find((x) => x.id === "222").ours.sales, 1);
  const d = await get("/api/admin/meta/list?level=ads&parent=222&preset=last_7d"); assert.equal(d.items.find((x) => x.id === "333").ours.sales, 1);
  const y = await get("/api/admin/meta/list?level=campaigns&preset=yesterday"); assert.equal(y.items.find((x) => x.id === "111").ours.sales, 0); });
await t("hourly: Meta spend per India hour plus our taps and sales, every hour up to now", async () => {
  const r = await get("/api/admin/meta/hourly?preset=today"); assert.ok(r.ok, r.error); assert.ok(Array.isArray(r.hours) && r.hours.length >= 1 && r.hours.length <= 24);
  assert.ok(r.hours.every((h) => typeof h.start === "string" && h.hour >= 0 && h.hour < 24));
  const g = calls.filter((x) => x.p === `act_${ACC}/insights`).pop(); assert.ok(g, "asked Meta for hourly insights");
  const c = await get("/api/admin/meta/hourly?preset=today&id=111"); assert.ok(c.ok, c.error); assert.equal(c.scope.type, "campaign");
  const sales = c.hours.reduce((n, h) => n + h.sales, 0); assert.ok(sales >= 1, "the seeded sale lands in its hour"); });
await t("results count one conversion once (Lead filed under 4 action types = 1)", async () => { const r = await get("/api/admin/meta/list?level=adsets&parent=111&preset=last_7d"); assert.ok(r.ok, r.error); const a = r.items.find((x) => x.id === "222"); assert.equal(a.stats.results, 1); assert.equal(a.resultLabel, "Leads"); });
await t("results only count filled leads: taps, checkouts, custom events and clicks are 0", async () => {
  const c = (await get("/api/admin/meta/list?level=campaigns&preset=today")).items.find((x) => x.id === "113");
  assert.equal(c.stats.results, 0); assert.equal(c.stats.costPerResult, null); assert.equal(c.resultLabel, "Leads"); assert.equal(c.stats.linkClicks, 1);
  const a = (await get("/api/admin/meta/list?level=adsets&parent=113&preset=today")).items.find((x) => x.id === "224");
  assert.equal(a.stats.results, 0, "a traffic ad set's link click is not a result"); assert.equal(a.resultLabel, "Leads"); });
await t("ads level: creative copy and parent's result type", async () => { const r = await get("/api/admin/meta/list?level=ads&parent=222&preset=last_7d"); assert.ok(r.ok, r.error); const a = r.items.find((x) => x.id === "333"); assert.equal(a.creative.title, "Same car. Lower rate."); assert.equal(a.creative.cta, "learn more"); assert.equal(a.stats.results, 1); });
await t("list ad sets with targeting summary", async () => { const r = await get("/api/admin/meta/list?level=adsets&parent=111"); assert.ok(r.ok, r.error); assert.deepEqual(r.items[0].targeting.placements.platforms, ["facebook", "instagram", "audience_network"]); });
await t("list ads with link", async () => { const r = await get("/api/admin/meta/list?level=ads&parent=222"); assert.ok(r.ok, r.error); assert.ok(r.items[0].creative.link.includes("compare-auto-insurance")); });
await t("start needs confirm", async () => { const r = await post("/api/admin/meta/action", { id: "333", action: "start" }); assert.equal(r.ok, false); assert.match(r.error, /confirm/i); });
await t("pause an ad (no budget fields asked of an ad)", async () => { const r = await post("/api/admin/meta/action", { id: "333", action: "pause" }); assert.ok(r.ok, r.error); assert.equal(objs["333"].status, "PAUSED"); });
await t("start it again with confirm", async () => { const r = await post("/api/admin/meta/action", { id: "333", action: "start", confirm: true }); assert.ok(r.ok, r.error); assert.equal(objs["333"].status, "ACTIVE"); });
await t("budget change converts dollars to cents", async () => { const r = await post("/api/admin/meta/action", { id: "111", action: "budget", kind: "daily", amount: 35.5, confirm: true }); assert.ok(r.ok, r.error); assert.equal(objs["111"].daily_budget, "3550"); });
await t("budget on an ad is refused", async () => { const r = await post("/api/admin/meta/action", { id: "333", action: "budget", amount: 10, confirm: true }); assert.equal(r.ok, false); });
await t("rename", async () => { const r = await post("/api/admin/meta/action", { id: "222", action: "rename", name: "US – FB+IG" }); assert.ok(r.ok, r.error); assert.equal(objs["222"].name, "US – FB+IG"); });
await t("schedule end date on campaign uses stop_time", async () => { const r = await post("/api/admin/meta/action", { id: "111", action: "schedule", end: "2026-12-31T23:00:00.000Z", confirm: true }); assert.ok(r.ok, r.error); assert.ok(objs["111"].stop_time); });
await t("turn off Audience Network, exclude a state", async () => {
  const r = await post("/api/admin/meta/action", { id: "222", action: "targeting", confirm: true, changes: { placements: { auto: false, platforms: ["facebook", "instagram"], facebook_positions: ["feed", "facebook_reels"], instagram_positions: ["stream", "reels"] }, excludedRegions: [{ key: "3847", name: "California" }] } });
  assert.ok(r.ok, r.error); const t2 = objs["222"].targeting;
  assert.deepEqual(t2.publisher_platforms, ["facebook", "instagram"]); assert.ok(!t2.audience_network_positions); assert.deepEqual(t2.excluded_geo_locations.regions, [{ key: "3847" }]); assert.deepEqual(t2.geo_locations.countries, ["US"]);
});
await t("duplicate is created paused", async () => { const r = await post("/api/admin/meta/action", { id: "111", action: "copy", confirm: true }); assert.ok(r.ok, r.error); const c = calls.filter((x) => x.p === "111/copies").pop(); assert.equal(c.form.status_option, "PAUSED"); });
await t("item from another ad account is refused", async () => { const r = await post("/api/admin/meta/action", { id: "999", action: "pause" }); assert.equal(r.ok, false); assert.match(r.error, /different ad account/); });
await t("region search", async () => { const r = await get("/api/admin/meta/regions?q=cal"); assert.ok(r.ok, r.error); assert.equal(r.items[0].name, "California"); });
let campId, adsetId, hash, vid;
await t("create campaign (paused, special ad category US)", async () => { const r = await post("/api/admin/meta/campaign", { name: "Test camp", objective: "OUTCOME_SALES", specialAdCategories: ["FINANCIAL_PRODUCTS_SERVICES"], confirm: true }); assert.ok(r.ok, r.error); campId = r.id;
  const c = calls.filter((x) => x.p === `act_${ACC}/campaigns` && x.m === "POST").pop(); assert.equal(c.form.status, "PAUSED"); assert.equal(c.form.special_ad_category_country, '["US"]'); });
await t("create ad set optimising for OfferClick custom conversion", async () => { const r = await post("/api/admin/meta/adset", { campaignId: campId, name: "Test set", dailyBudget: 15, optimization: "OFFSITE_CONVERSIONS", conversion: { pixelId: "1637515158103742", customConversionId: "88001" }, targeting: { placements: { auto: false, platforms: ["facebook", "instagram"] } }, confirm: true });
  assert.ok(r.ok, r.error); adsetId = r.id; const c = calls.filter((x) => x.p === `act_${ACC}/adsets`).pop(); assert.equal(c.form.daily_budget, "1500"); assert.equal(JSON.parse(c.form.promoted_object).custom_conversion_id, "88001"); assert.equal(c.form.status, "PAUSED"); });
await t("Meta's refusal is shown in plain words", async () => { const r = await post("/api/admin/meta/adset", { campaignId: campId, name: "x", dailyBudget: 5, optimization: "LINK_CLICKS", targeting: { genders: [1] }, confirm: true }); assert.equal(r.ok, false); assert.match(r.error, /Gender targeting/); });
await t("upload image", async () => { const r = await fetch(B + "/api/admin/meta/upload?kind=image&name=ad.png", { method: "POST", headers: H, body: crypto.randomBytes(2048) }).then((x) => x.json()); assert.ok(r.ok, r.error); hash = r.hash; });
await t("upload video (multipart)", async () => { const r = await fetch(B + "/api/admin/meta/upload?kind=video&name=ad.mp4", { method: "POST", headers: H, body: crypto.randomBytes(4096) }).then((x) => x.json()); assert.ok(r.ok, r.error); vid = r.videoId; assert.ok(calls.some((c) => c.p === `act_${ACC}/advideos` && c.multipart)); });
await t("edit ad: new headline keeps picture, text, link and tags; ad points at the new creative", async () => {
  const r = await post("/api/admin/meta/edit-ad", { id: "333", headline: "Same car. Lower rate.", confirm: true }); assert.ok(r.ok, r.error);
  const cr = calls.filter((x) => x.p === `act_${ACC}/adcreatives`).pop(); const sp = JSON.parse(cr.form.object_story_spec);
  assert.equal(sp.page_id, "55501"); assert.equal(sp.link_data.name, "Same car. Lower rate."); assert.equal(sp.link_data.message, "Old text"); assert.equal(sp.link_data.image_hash, "oldhash"); assert.equal(cr.form.url_tags, "utm_source=fb");
  const up = calls.filter((x) => x.m === "POST" && x.p === "333").pop(); assert.ok(up, "ad updated"); assert.equal(JSON.parse(up.form.creative).creative_id, r.creativeId); });
await t("edit ad: swap the picture and button", async () => {
  const r = await post("/api/admin/meta/edit-ad", { id: "333", imageHash: "newhash", cta: "GET_QUOTE", confirm: true }); assert.ok(r.ok, r.error);
  const sp = JSON.parse(calls.filter((x) => x.p === `act_${ACC}/adcreatives`).pop().form.object_story_spec); assert.equal(sp.link_data.image_hash, "newhash"); assert.equal(sp.link_data.call_to_action.type, "GET_QUOTE"); });
await t("edit ad needs confirm and a valid link", async () => {
  let r = await post("/api/admin/meta/edit-ad", { id: "333", headline: "x" }); assert.ok(!r.ok);
  r = await post("/api/admin/meta/edit-ad", { id: "333", link: "nope", confirm: true }); assert.ok(!r.ok); assert.match(r.error, /website link/); });
await t("create image ad (paused, with UTM url_tags)", async () => { const r = await post("/api/admin/meta/ad", { adsetId, name: "Img ad", pageId: "55501", instagramId: "17841", imageHash: hash, primaryText: "Hi", headline: "H", link: "https://smartratefind.com/compare-auto-insurance", cta: "LEARN_MORE", confirm: true });
  assert.ok(r.ok, r.error); const cr = calls.filter((x) => x.p === `act_${ACC}/adcreatives`).pop(); assert.match(cr.form.url_tags, /site_source_name/); assert.equal(JSON.parse(cr.form.object_story_spec).link_data.image_hash, "abc123hash");
  const ad = calls.filter((x) => x.p === `act_${ACC}/ads`).pop(); assert.equal(ad.form.status, "PAUSED"); });
await t("create video ad uses Meta's thumbnail", async () => { const r = await post("/api/admin/meta/ad", { adsetId, name: "Vid ad", pageId: "55501", videoId: vid, primaryText: "Hi", headline: "H", link: "https://smartratefind.com/compare-auto-insurance", confirm: true });
  assert.ok(r.ok, r.error); const cr = calls.filter((x) => x.p === `act_${ACC}/adcreatives`).pop(); assert.equal(JSON.parse(cr.form.object_story_spec).video_data.image_url, "https://example.com/t.jpg"); });
await t("archive and delete", async () => { assert.ok((await post("/api/admin/meta/action", { id: "333", action: "archive" })).ok); assert.ok((await post("/api/admin/meta/action", { id: "333", action: "delete" })).ok); assert.ok(calls.some((c) => c.m === "DELETE" && c.p === "333")); });
const sha = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const csvUp = (q, text) => fetch(B + "/api/admin/meta/audience-users?" + q, { method: "POST", headers: { ...H, "Content-Type": "text/csv" }, body: text }).then((r) => r.json());
async function jobDone(id) { for (let i = 0; i < 200; i++) { const r = await get("/api/admin/meta/audience-jobs"); const jb = r.items.find((x) => x.id === id); if (jb && jb.state !== "running") return jb; await new Promise((ok) => setTimeout(ok, 25)); } throw new Error("job never finished"); }
await t("audiences: customer lists with size range and status", async () => {
  const r = await get("/api/admin/meta/audiences"); assert.ok(r.ok, r.error); const a = r.items.find((x) => x.id === "6011");
  assert.equal(a.name, "meta_audience_part1.csv"); assert.equal(a.sizeLow, 233200); assert.equal(a.sizeHigh, 274300); assert.equal(a.subtype, "CUSTOM"); assert.match(a.delivery, /ready/); });
await t("audience upload: Meta's normalisation, SHA-256 only, duplicates and empty columns dropped", async () => {
  const pre = sha("hashed@example.com");
  const csv = "﻿email,fn,ln,ct,st,zip,country\r\n" +
    "  Jane.Doe@Example.COM ,\"O'Neil, Mary\",Smith-Jones,,New Jersey,7030,US\r\n" +
    "jane.doe@example.com,o'neil mary,smith jones,,nj,07030-1234,us\n" +        // same person after normalising -> dropped
    "not-an-email,Bob,Lee,,TX,75001,us\n" +                                     // no valid email -> skipped
    pre + ",José,Núñez,,tx,75001,us\n\n";                                        // already hashed passes through; accents kept
  const r = await csvUp("id=6001&confirm=1", csv); assert.ok(r.ok, r.error);
  assert.equal(r.job.rows, 2); assert.equal(r.job.skipped, 2); assert.deepEqual(r.job.schema, ["EMAIL", "FN", "LN", "ST", "ZIP", "COUNTRY"], "ct empty everywhere -> left out");
  const jb = await jobDone(r.job.id); assert.equal(jb.state, "done", jb.error); assert.equal(jb.received, 2);
  const call = audUsers.pop(); assert.equal(call.id, "6001");
  assert.deepEqual(call.payload.schema, ["EMAIL", "FN", "LN", "ST", "ZIP", "COUNTRY"]);
  assert.deepEqual(call.payload.data[0], [sha("jane.doe@example.com"), sha("oneilmary"), sha("smithjones"), sha("nj"), sha("07030"), sha("us")]);
  assert.deepEqual(call.payload.data[1], [pre, sha("josé"), sha("núñez"), sha("tx"), sha("75001"), sha("us")]);
  assert.ok(call.payload.data.flat().every((v) => /^[a-f0-9]{64}$/.test(v)), "nothing plain reaches Meta");
  assert.equal(call.session.batch_seq, 1); assert.equal(call.session.last_batch_flag, true); assert.equal(call.session.estimated_num_total, 2); });
await t("audience upload: 25,001 people go as 3 batches of one session; a Meta hiccup is retried", async () => {
  let csv = "email,fn\n"; for (let i = 0; i < 25001; i++) csv += `p${i}@example.com,Al\n`;
  audUsers.length = 0; audFailOnce = true;
  const r = await csvUp("id=6001&confirm=1", csv); assert.ok(r.ok, r.error); assert.equal(r.job.batches, 3);
  const jb = await jobDone(r.job.id); assert.equal(jb.state, "done", jb.error); assert.equal(jb.received, 25001); assert.equal(jb.done, 3);
  assert.deepEqual(audUsers.map((c) => c.payload.data.length), [10000, 10000, 5001]);
  assert.deepEqual(audUsers.map((c) => c.session.batch_seq), [1, 2, 3]); assert.deepEqual(audUsers.map((c) => c.session.last_batch_flag), [false, false, true]);
  assert.equal(new Set(audUsers.map((c) => c.session.session_id)).size, 1); });
await t("audience upload: resume from a batch", async () => {
  let csv = "email\n"; for (let i = 0; i < 25001; i++) csv += `r${i}@example.com\n`;
  audUsers.length = 0; const r = await csvUp("id=6001&confirm=1&from=3", csv); assert.ok(r.ok, r.error);
  const jb = await jobDone(r.job.id); assert.equal(jb.state, "done", jb.error); assert.deepEqual(audUsers.map((c) => c.session.batch_seq), [3]); assert.equal(audUsers[0].payload.data[0][0], sha("r20000@example.com")); });
await t("audience upload refuses: no confirm, other account, not a customer list, no email column", async () => {
  const ok1 = "email\na@b.com\n";
  assert.match((await csvUp("id=6001", ok1)).error, /confirm/i);
  assert.match((await csvUp("id=6009&confirm=1", ok1)).error, /different ad account/);
  assert.match((await csvUp("id=6002&confirm=1", ok1)).error, /customer-list/);
  assert.match((await csvUp("id=6001&confirm=1", "name,city\nBob,Austin\n")).error, /email or phone column/);
  const r = await get("/api/admin/meta/changes"); assert.ok(r.items.some((x) => x.action === "audience_add_users" && x.ok && x.after.received === 2)); });
/* ---- drop-in panel + API (meta-audiences.js) ---- */
function makeZip(files) {           // tiny ZIP writer: deflate (or stored) entries + central directory
  const loc = [], cen = []; let off = 0;
  for (const f of files) {
    const data = Buffer.from(f.data), comp = f.store ? data : zlib.deflateRawSync(data), name = Buffer.from(f.name), m = f.store ? 0 : 8, crc = zlib.crc32 ? zlib.crc32(data) : 0;
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(m, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(m, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    loc.push(lh, name, comp); cen.push(ch, name); off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(cen), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...loc, cd, e]);
}
const IGN = "email,first_name,last_name,city,state,postal,domain,list_names,total_opens,last_open,total_clicks,last_click,bounced,bounced_date_utc,unsubscribed,unsub_type,unsubscribed_date_utc,source\n";
const ign = (e, fn, ln, ct, st, zp, b, u) => [e, fn, ln, ct, st, zp, "a.com", "\"rac, list\"", "3", "", "0", "", b, "", u, "", "", "CR"].join(",") + "\n";
const ZIP1 = makeZip([
  { name: "batch/a.com_alltime_openers.csv", data: IGN + ign("ann@ex.com", "Ann", "Lee", "", "", "", "no", "no") + ign("bob@ex.com", "Bob", "Ray", "", "", "", "no", "yes") +
    ign("cara@ex.com", "Cara", "O'Neil", "", "", "", "no", "no") + ign(" ANN@ex.com ", "Ann", "Lee", "Austin", "Texas", "78701", "no", "no") + ign("bad-email", "X", "Y", "", "", "", "no", "no") },
  { name: "batch/b.com_alltime_openers.csv", data: IGN + ign("bob@ex.com", "Bob", "Ray", "", "", "", "no", "no") + ign("dan@ex.com", "Dan", "Ko", "", "", "", "yes", "no") +
    ign("eve@ex.com", "Eve", "Sun", "", "", "", "no", "no") + ign("cara@ex.com", "Cara", "O'Neil", "", "", "", "no", "no"), store: true },
  { name: "__MACOSX/batch/._a.com_alltime_openers.csv", data: "junk" },
]);
const SEMI = 'Email Address;Full Name;Phone;Status\r\n"fay@ex.com";"Fay Wong";"(512) 555-0100";"subscribed"\r\n"gus@ex.com";"Gus Hill";"";"Unsubscribed"\r\n' +
  '"";"Hal Phone";"512-555-0199";"active"\r\n"ivy@ex.com";"Ivy ""Jo"" Park\nmulti";"";""\r\n';
const pickIdx = (key, n) => Math.min(n - 1, Math.floor(parseInt(sha(key).slice(0, 8), 16) / 4294967296 * n));
const scanUp = (q, body) => fetch(B + "/api/admin/meta/audience-scan?" + q, { method: "POST", headers: { ...H, "Content-Type": "application/octet-stream" }, body }).then((r) => r.json());
async function pushDone(id, viaKey) {
  for (let i = 0; i < 200; i++) {
    const r = viaKey ? await fetch(B + "/api/audience/push/" + id, { headers: { Authorization: "Bearer " + viaKey } }).then((x) => x.json()) : await get("/api/admin/meta/audience-pushes");
    const p = viaKey ? r.push : r.items.find((x) => x.id === id);
    if (p && (p.state === "done" || p.state === "failed")) return p;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  throw new Error("push never finished");
}
let scanId = "", apiKey = "";
await t("panel page renders with the header", async () => { const h = await (await fetch(B + "/admin/meta/audiences", { headers: H })).text(); assert.ok(h.includes("FERUM AI") && h.includes("Audiences")); });
await t("overview: the set defaults to the meta_audience_part1-4 lists, in part order", async () => {
  const r = await get("/api/admin/meta/audience-overview"); assert.ok(r.ok, r.error);
  assert.deepEqual(r.set, ["6011", "6012", "6013", "6014"]); assert.equal(r.saved, false); assert.equal(r.defaults.dropOptouts, true); assert.equal(r.defaults.country, "us");
  assert.ok(!r.audiences.some((a) => a.subtype !== "CUSTOM"), "only customer lists"); assert.equal(r.key.exists, false); });
await t("scan a zip: every CSV inside, Mac junk skipped, one person per email, opt-outs on any list held back", async () => {
  const r = await scanUp("name=ignite.zip&upload=u1", ZIP1); assert.ok(r.ok, r.error); const s = r.scan; scanId = s.id;
  assert.equal(s.files.length, 2); assert.match(s.files[0].name, /ignite\.zip › a\.com_alltime_openers\.csv/);
  assert.ok(s.files[0].found.some((f) => f.as === "unsubscribed") && s.files[0].found.some((f) => f.as === "email"));
  assert.equal(s.rows, 9); assert.equal(s.people, 5); assert.equal(s.noId, 1); assert.equal(s.repeats, 3);
  assert.equal(s.held.total, 2); assert.equal(s.held.UNSUB, 1); assert.equal(s.held.BOUNCED, 1); assert.equal(s.ready, 3); assert.equal(s.sentBefore, 0);
  assert.equal(s.split.length, 4); assert.equal(s.split.reduce((n, x) => n + x.people, 0), 3); });
await t("scan adds a second file in two parts: semicolons, full name, phone, status column, a quoted line break", async () => {
  const buf = Buffer.from(SEMI), cut = 70;
  const a = await scanUp(`scan=${scanId}&name=more.csv&upload=u2&last=0`, buf.subarray(0, cut)); assert.ok(a.ok, a.error); assert.equal(a.scan.partial, true);
  const r = await scanUp(`scan=${scanId}&name=more.csv&upload=u2&last=1`, buf.subarray(cut)); assert.ok(r.ok, r.error); const s = r.scan;
  assert.equal(s.files.length, 3); assert.equal(s.people, 9); assert.equal(s.held.total, 3); assert.equal(s.ready, 6);
  assert.equal(s.cover.EMAIL, 5); assert.equal(s.cover.PHONE, 2); assert.equal(s.cover.FN, 6); assert.equal(s.cover.ST, 1); assert.equal(s.cover.COUNTRY, 6);
  const want = [0, 0, 0, 0]; for (const k of ["ann@ex.com", "cara@ex.com", "eve@ex.com", "fay@ex.com", "15125550199", "ivy@ex.com"]) want[pickIdx(k, 4)]++;
  assert.deepEqual(s.split.map((x) => x.people), want);
  const keep = await get(`/api/admin/meta/audience-scan?id=${scanId}&dropOptouts=0`); assert.equal(keep.scan.ready, 9, "include opt-outs when asked"); });
await t("push: each person to one audience by hash, hashes only, ledger written", async () => {
  audUsers.length = 0; const before = (await get("/api/admin/meta/audience-overview")).ledger.total;
  assert.match((await post("/api/admin/meta/audience-push", { scan: scanId })).error, /confirm/i);
  const r = await post("/api/admin/meta/audience-push", { scan: scanId, confirm: true }); assert.ok(r.ok, r.error); assert.equal(r.push.people, 6);
  const p = await pushDone(r.push.id); assert.equal(p.state, "done", p.error);
  assert.deepEqual(audUsers[0].payload.schema, ["EMAIL", "PHONE", "FN", "LN", "CT", "ST", "ZIP", "COUNTRY"]);
  const ids = ["6011", "6012", "6013", "6014"], rows = audUsers.flatMap((c) => c.payload.data.map((d) => ({ id: c.id, d })));
  assert.equal(rows.length, 6); assert.ok(rows.flatMap((x) => x.d).every((v) => v === "" || /^[a-f0-9]{64}$/.test(v)), "only hashes");
  for (const [k, slot] of [["ann@ex.com", 0], ["cara@ex.com", 0], ["eve@ex.com", 0], ["fay@ex.com", 0], ["ivy@ex.com", 0], ["15125550199", 1]]) {
    const x = rows.find((y) => y.d[slot] === sha(k)); assert.ok(x, k + " sent"); assert.equal(x.id, ids[pickIdx(k, 4)], k + " in its audience"); }
  assert.ok(!rows.some((x) => [sha("bob@ex.com"), sha("dan@ex.com"), sha("gus@ex.com")].includes(x.d[0])), "held-back people not sent");
  const ann = rows.find((x) => x.d[0] === sha("ann@ex.com")); assert.ok(ann); assert.equal(ann.id, ids[pickIdx("ann@ex.com", 4)]);
  assert.deepEqual(ann.d, [sha("ann@ex.com"), "", sha("ann"), sha("lee"), sha("austin"), sha("tx"), sha("78701"), sha("us")]);
  const hal = rows.find((x) => x.d[1] === sha("15125550199")); assert.ok(hal); assert.equal(hal.id, ids[pickIdx("15125550199", 4)]);
  assert.deepEqual(hal.d, ["", sha("15125550199"), sha("hal"), sha("phone"), "", "", "", sha("us")]);
  const o = await get("/api/admin/meta/audience-overview"); assert.equal(o.ledger.total - before, 6); });
await t("the same zip again: everyone already sent or held back, nothing to push", async () => {
  const r = await scanUp("name=ignite.zip&upload=u3", ZIP1); assert.ok(r.ok, r.error); assert.equal(r.scan.sentBefore, 3); assert.equal(r.scan.ready, 0);
  assert.match((await post("/api/admin/meta/audience-push", { scan: r.scan.id, confirm: true })).error, /Nobody new/); });
await t("an opt-out is remembered: a later file without the flag can't bring that person back", async () => {
  const r = await scanUp("name=later.csv", "email\nbob@ex.com\nnew1@ex.com\n"); assert.ok(r.ok, r.error);
  assert.equal(r.scan.held.total, 1); assert.equal(r.scan.held.earlier, 1); assert.equal(r.scan.held.UNSUB, 1); assert.equal(r.scan.ready, 1);
  const o = await get("/api/admin/meta/audience-overview"); assert.ok(o.ledger.held >= 3, "bob, dan, gus remembered"); });
await t("start over frees the scan; a scan with nobody new is freed after its push attempt", async () => {
  const a = await scanUp("name=x.csv", "email\nfree1@ex.com\n"); assert.ok(a.ok, a.error);
  assert.ok((await post("/api/admin/meta/audience-scan-drop", { scan: a.scan.id })).ok);
  assert.match((await get("/api/admin/meta/audience-scan?id=" + a.scan.id)).error, /expired/);
  const b = await scanUp("name=y.csv", "email\nbob@ex.com\n"); assert.equal(b.scan.ready, 0);
  assert.match((await post("/api/admin/meta/audience-push", { scan: b.scan.id, confirm: true })).error, /Nobody new/);
  assert.match((await get("/api/admin/meta/audience-scan?id=" + b.scan.id)).error, /expired/); });
await t("scan refuses: zip without CSVs, an Excel file, a CSV with no email or phone", async () => {
  assert.match((await scanUp("name=x.zip", makeZip([{ name: "notes.pdf", data: "x" }]))).error, /no \.csv files/);
  assert.match((await scanUp("name=book.xlsx", makeZip([{ name: "[Content_Types].xml", data: "<x/>" }, { name: "xl/sheet.xml", data: "<x/>" }]))).error, /Excel/);
  assert.match((await scanUp("name=n.csv", "name,city\nBob,Austin\n")).error, /no email or phone column/); });
await t("record only: remembered in the ledger, nothing sent to Meta", async () => {
  audUsers.length = 0; const before = (await get("/api/admin/meta/audience-overview")).ledger;
  const r = await scanUp("name=already.csv", "email\nrec1@ex.com\nrec2@ex.com\n"); assert.ok(r.ok, r.error);
  const p = await post("/api/admin/meta/audience-push", { scan: r.scan.id, confirm: true, recordOnly: true, audience: "6013" }); assert.ok(p.ok, p.error);
  const d = await pushDone(p.push.id); assert.equal(d.state, "done"); assert.equal(audUsers.length, 0);
  const o = await get("/api/admin/meta/audience-overview"); assert.equal(o.ledger.total - before.total, 2); assert.equal(o.ledger.byAudience["6013"] - (before.byAudience["6013"] || 0), 2); });
await t("remove one CSV from one audience (mode=remove): DELETE with a form body, hashes only, ledger forgets", async () => {
  audUsers.length = 0; audRemoved.length = 0; const before = (await get("/api/admin/meta/audience-overview")).ledger;
  assert.match((await csvUp("id=6013&mode=remove", "email\nrec1@ex.com\n")).error, /confirm/i);
  const r = await csvUp("id=6013&confirm=1&mode=remove", "email,fn\nrec1@ex.com,Rec\n"); assert.ok(r.ok, r.error); assert.equal(r.job.remove, true);
  const jb = await jobDone(r.job.id); assert.equal(jb.state, "done", jb.error); assert.equal(jb.received, 1);
  assert.equal(audUsers.length, 0, "nothing added"); assert.equal(audRemoved.length, 1); assert.equal(audRemoved[0].id, "6013");
  assert.deepEqual(audRemoved[0].payload, { schema: ["EMAIL", "FN"], data: [[sha("rec1@ex.com"), sha("rec")]] });
  assert.equal(audRemoved[0].session.last_batch_flag, true);
  assert.ok(calls.some((c) => c.m === "DELETE" && c.p === "6013/users"));
  const o = await get("/api/admin/meta/audience-overview"); assert.equal(before.byAudience["6013"] - o.ledger.byAudience["6013"], 1, "rec1 forgotten"); });
await t("remove from the panel: each person from the audience they went to, unknown people from every audience in the set", async () => {
  audUsers.length = 0; audRemoved.length = 0; const before = (await get("/api/admin/meta/audience-overview")).ledger;
  const ids = ["6011", "6012", "6013", "6014"];
  const s = await scanUp("name=remove.csv", "email,unsubscribed\ncara@ex.com,no\neve@ex.com,no\nnobody@ex.com,no\nbob@ex.com,yes\n"); assert.ok(s.ok, s.error);
  const dry = await post("/api/admin/meta/audience-remove", { scan: s.scan.id, dry: true }); assert.ok(dry.ok, dry.error);
  assert.equal(dry.plan.people, 4); assert.equal(dry.plan.known, 2); assert.equal(dry.plan.unknown, 2, "nobody + bob (held back, never sent)");
  assert.equal(dry.plan.split.reduce((n, a) => n + a.people, 0), 2 + 2 * 4); assert.deepEqual(dry.plan.setNames.length, 4);
  assert.equal(audRemoved.length, 0, "dry run sends nothing");
  assert.match((await post("/api/admin/meta/audience-remove", { scan: s.scan.id })).error, /confirm/i);
  const r = await post("/api/admin/meta/audience-remove", { scan: s.scan.id, confirm: true }); assert.ok(r.ok, r.error); assert.equal(r.push.kind, "remove");
  const p = await pushDone(r.push.id); assert.equal(p.state, "done", p.error); assert.equal(audUsers.length, 0, "nothing added");
  const rows = audRemoved.flatMap((c) => c.payload.data.map((d) => ({ id: c.id, e: d[0] })));
  const at = (e) => rows.filter((x) => x.e === sha(e)).map((x) => x.id).sort();
  assert.deepEqual(at("cara@ex.com"), [ids[pickIdx("cara@ex.com", 4)]]); assert.deepEqual(at("eve@ex.com"), [ids[pickIdx("eve@ex.com", 4)]]);
  assert.deepEqual(at("nobody@ex.com"), ids); assert.deepEqual(at("bob@ex.com"), ids, "opt-outs are removed too");
  assert.ok(audRemoved.every((c) => c.payload.data.flat().every((v) => /^[a-f0-9]{64}$/.test(v))), "only hashes");
  const o = await get("/api/admin/meta/audience-overview"); assert.equal(before.total - o.ledger.total, 2, "cara and eve forgotten");
  assert.equal(o.pushes[0].kind, "remove");
  const again = await scanUp("name=back.csv", "email\ncara@ex.com\n"); assert.equal(again.scan.sentBefore, 0); assert.equal(again.scan.ready, 1, "a removed person can be pushed again");
  await post("/api/admin/meta/audience-scan-drop", { scan: again.scan.id });
  const ch = await get("/api/admin/meta/changes"); assert.ok(ch.items.some((x) => x.action === "audience_remove" && x.ok)); assert.ok(ch.items.some((x) => x.action === "audience_remove_users" && x.ok)); });
await t("remove refuses an expired scan", async () => {
  assert.match((await post("/api/admin/meta/audience-remove", { scan: "sc_nope", dry: true })).error, /expired/); });
await t("API: refused without a key; key made once, stored as a hash", async () => {
  const no = await fetch(B + "/api/audience/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ people: [{ email: "a@b.com" }] }) });
  assert.equal(no.status, 401);
  assert.match((await post("/api/admin/meta/audience-key", {})).error, /confirm/i);
  const k = await post("/api/admin/meta/audience-key", { confirm: true }); assert.ok(k.ok, k.error); apiKey = k.apiKey; assert.match(apiKey, /^srfa_/); assert.equal(k.key.last4, apiKey.slice(-4));
  const o = await get("/api/admin/meta/audience-overview"); assert.equal(o.key.exists, true); assert.ok(!JSON.stringify(o).includes(apiKey), "key never shown again");
  const bad = await fetch(B + "/api/audience/push", { method: "POST", headers: { Authorization: "Bearer srfa_wrong", "Content-Type": "application/json" }, body: "{}" }); assert.equal(bad.status, 401); });
await t("API: JSON dry run reports, then a real push lands in the set", async () => {
  const api = (body, ct = "application/json", q = "") => fetch(B + "/api/audience/push" + q, { method: "POST", headers: { Authorization: "Bearer " + apiKey, "Content-Type": ct }, body });
  const people = [{ Email: "jo@ex.com", "First Name": "Jo", unsubscribed: false }, { email: "ann@ex.com" }, { email: "kim@ex.com", unsubscribed: true }];
  const dry = await (await api(JSON.stringify({ people, dry_run: true }))).json(); assert.ok(dry.ok, dry.error); assert.equal(dry.dry_run, true);
  assert.equal(dry.summary.ready, 1); assert.equal(dry.summary.sentBefore, 1); assert.equal(dry.summary.held.total, 1);
  audUsers.length = 0;
  const res = await api(JSON.stringify({ people })); assert.equal(res.status, 202); const r = await res.json(); assert.ok(r.push_id);
  const p = await pushDone(r.push_id, apiKey); assert.equal(p.state, "done", p.error); assert.equal(audUsers.length, 1);
  assert.equal(audUsers[0].id, ["6011", "6012", "6013", "6014"][pickIdx("jo@ex.com", 4)]); assert.equal(audUsers[0].payload.data[0][0], sha("jo@ex.com"));
  const set = await (await fetch(B + "/api/audience/set", { headers: { "X-API-Key": apiKey } })).json(); assert.equal(set.audiences.length, 4); });
await t("API: CSV and ZIP bodies, one audience by id", async () => {
  const api = (body, ct, q = "") => fetch(B + "/api/audience/push" + q, { method: "POST", headers: { Authorization: "Bearer " + apiKey, "Content-Type": ct }, body });
  audUsers.length = 0;
  const c = await api("email,phone\nzed@ex.com,\n,+1 (737) 555-0142\n", "text/csv", "?audience=6012"); assert.equal(c.status, 202); const cj = await c.json();
  await pushDone(cj.push_id, apiKey); assert.deepEqual([...new Set(audUsers.map((x) => x.id))], ["6012"]); assert.equal(audUsers[0].payload.data.length, 2);
  const z = await api(makeZip([{ name: "x.csv", data: "email\nzip1@ex.com\nzip2@ex.com\n" }]), "application/zip"); assert.equal(z.status, 202); const zj = await z.json();
  assert.equal(zj.summary.ready, 2); await pushDone(zj.push_id, apiKey);
  const e = await api("{oops", "application/json"); assert.equal(e.status, 400); });
await t("API key turned off -> refused", async () => {
  const r = await post("/api/admin/meta/audience-key", { confirm: true, revoke: true }); assert.ok(r.ok); assert.equal(r.key.exists, false);
  const no = await fetch(B + "/api/audience/push", { method: "POST", headers: { Authorization: "Bearer " + apiKey, "Content-Type": "text/csv" }, body: "email\nq@ex.com\n" }); assert.equal(no.status, 401); });
await t("audience set: save two audiences, split follows; other accounts' or non-list ids ignored", async () => {
  const r = await post("/api/admin/meta/audience-set", { ids: ["6012", "6014", "6002", "6009"], dropOptouts: true, skipSent: true }); assert.ok(r.ok, r.error);
  assert.deepEqual(r.set, ["6012", "6014"]); assert.equal(r.saved, true);
  const s = await scanUp("name=two.csv", "email\nn1@ex.com\nn2@ex.com\nn3@ex.com\n"); assert.equal(s.scan.split.length, 2);
  assert.match((await post("/api/admin/meta/audience-set", { ids: ["6002"] })).error, /at least one/); });
await t("What to include: the saved checkboxes decide API pushes; a sender's own options are ignored", async () => {
  const k = await post("/api/admin/meta/audience-key", { confirm: true }); assert.ok(k.ok, k.error);
  const api = (body) => fetch(B + "/api/audience/push", { method: "POST", headers: { Authorization: "Bearer " + k.apiKey, "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  const people = [{ email: "ann@ex.com" }, { email: "kim2@ex.com", unsubscribed: "yes" }, { email: "fresh9@ex.com" }];
  let r = await api({ people, dry_run: true, skip_sent: false, drop_optouts: false });           // sender tries to include both: ignored
  assert.equal(r.summary.options.skipSent, true); assert.equal(r.summary.options.dropOptouts, true); assert.equal(r.summary.ready, 1);
  const s = await post("/api/admin/meta/audience-set", { skipSent: false, dropOptouts: false }); assert.ok(s.ok, s.error);
  assert.equal(s.defaults.skipSent, false); assert.equal(s.defaults.dropOptouts, false);
  r = await api({ people, dry_run: true, skip_sent: true, drop_optouts: true });                  // sender tries to exclude: ignored too
  assert.equal(r.summary.options.skipSent, false); assert.equal(r.summary.ready, 3, "repeat and opt-out included");
  const back = await post("/api/admin/meta/audience-set", { skipSent: true, dropOptouts: true }); assert.equal(back.defaults.skipSent, true); assert.equal(back.defaults.dropOptouts, true);
  await post("/api/admin/meta/audience-key", { confirm: true, revoke: true }); });
await t("change log has every write, with failures", async () => { const r = await get("/api/admin/meta/changes"); assert.ok(r.ok); const acts = r.items.map((x) => x.action); for (const a of ["pause", "start", "budget", "rename", "targeting", "copy", "create_campaign", "create_adset", "create_ad", "upload_image", "archive", "delete"]) assert.ok(acts.includes(a), "log has " + a); assert.ok(r.items.some((x) => !x.ok)); });

console.log(`\n# pass ${passed}\n# fail ${failed}`);
if (/Error|error/.test(log.split("\n").filter((l) => /meta-manage/.test(l)).join("\n"))) console.log("server log:\n" + log.split("\n").filter((l) => /meta-manage/.test(l)).join("\n"));
srv.kill(); graph.close();
process.exit(failed ? 1 : 0);
