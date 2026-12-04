/* "Send missed sales to Meta" (/admin/meta, meta-manage.js missedSales/sendMissed) against a fake Graph API.
 * Nothing leaves the machine: Graph reads go to a local fake (META_GRAPH_BASE), the Conversions API send is
 * caught by tools/capi-capture-stub.mjs and written to a file.
 *   node tools/missed-sales-fixture.mjs           runs the checks and exits
 *   node tools/missed-sales-fixture.mjs --serve   stays up after the checks, for a look at /admin/meta
 */
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GPORT = 4690, SPORT = 4691, KEY = crypto.randomBytes(12).toString("hex"), ACC = "1234567", PIXEL = "1637515158103742";
const TZ = "Asia/Kolkata", HOUR = 3600000, DAY = 86400000, now = Date.now();
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
const ist = (ms) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit" })
  .formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return { day: `${p.year}-${p.month}-${p.day}`, hour: p.hour }; };

// sales: [key, ad, saleAgo, device, extra]
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_1 like Mac OS X) AppleWebKit/605.1.15 [FBAN/FBIOS]";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; SM-S918U) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36 [FB_IAB/FB4A]";
const DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36";
const sales = [
  { k: "s1", ad: "501", ago: 2 * DAY, ua: ANDROID },                 // Meta has a Lead in its hour -> counted
  { k: "s2", ad: "501", ago: 2 * DAY + 5 * HOUR, ua: ANDROID },      // no Lead -> ready
  { k: "s3", ad: "501", ago: 1 * DAY, ua: IPHONE },                  // no Lead, iPhone a day old -> ready too (no wait since 2026-12-02)
  { k: "s4", ad: "501", ago: 10 * DAY, ua: DESKTOP },                // old, Meta counted it (lifetime)
  { k: "b1", ad: "502", ago: 3 * DAY, ua: ANDROID },                 // ad 502: 2 sales, Meta 1, neither paired -> unsure
  { k: "b2", ad: "502", ago: 4 * DAY, ua: ANDROID },
  { k: "c1", ad: "503", ago: 2 * DAY, ua: ANDROID, optOut: true },   // visitor opted out -> never sent
  { k: "d1", ad: "504", ago: 7.5 * DAY, ua: ANDROID },               // past Meta's 7 days -> too old
  { k: "t1", ad: "501", ago: 2 * DAY, ua: ANDROID, src: "rdp_test" },// our own test -> left out
  { k: "r1", ad: "501", ago: 2 * DAY, ua: ANDROID, rejected: true }, // rejected by the partner -> left out
  { k: "e1", ad: "505", ago: 3.5 * DAY, ua: ANDROID },               // tapped ad 505; Meta filed its Lead on ad 506, same ad set -> counted
];
const metaLife = { "501": 2, "502": 1, "506": 1 };
// each ad's campaign and ad set (Meta's): 501, 505 and 506 share campaign 7001 and ad set 9501
const CAMP = { "501": "7001", "502": "7002", "503": "7003", "504": "7004", "505": "7001", "506": "7001" };
const ADSET = { "501": "9501", "505": "9501", "506": "9501", "502": "9502", "503": "9503", "504": "9504" };
const s1Tap = now - 2 * DAY - 40000;
const hourly = [{ ad_id: "501", ...ist(s1Tap) }, { ad_id: "506", ...ist(now - 3.5 * DAY) },
  { ad_id: "501", ...ist(now + 60000) }];   // Meta files a sale we send at the hour we send it (the tests send "now")

// ---------------- fake Graph ----------------
const calls = [];
const graph = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"); const p = u.pathname.replace(/^\/v\d+\.\d+\//, "");
  const j = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  if (u.searchParams.get("access_token") !== "good_token") return j(400, { error: { message: "Invalid OAuth access token" } });
  calls.push(p + "?" + u.searchParams.toString());
  if (p === "act_" + ACC) return j(200, { id: "act_" + ACC, account_id: ACC, name: "SRF", currency: "INR", timezone_name: TZ, account_status: 1 });
  if (p === `act_${ACC}/campaigns`) return j(200, { data: [{ id: "7003", name: "Campaign 7003", status: "ACTIVE", effective_status: "ACTIVE", objective: "OUTCOME_SALES",
    promoted_object: { pixel_id: PIXEL, custom_event_type: "INITIATED_CHECKOUT" }, optimization_goal: "OFFSITE_CONVERSIONS",
    insights: { data: [{ spend: "1282.12", impressions: "125", actions: [{ action_type: "offsite_conversion.fb_pixel_lead", value: "2" }, { action_type: "lead", value: "2" }, { action_type: "link_click", value: "4" }] }] } }] });
  if (p === "me/permissions") return j(200, { data: [{ permission: "ads_read", status: "granted" }] });
  if (p === `act_${ACC}/insights` && u.searchParams.get("date_preset") === "maximum")
    return j(200, { data: Object.entries(metaLife).map(([ad, n]) => ({ ad_id: ad, ad_name: "Ad " + ad, campaign_id: CAMP[ad], adset_id: ADSET[ad], actions: [{ action_type: "offsite_conversion.fb_pixel_lead", value: String(n) }, { action_type: "lead", value: String(n) }] })) });
  if (p === `act_${ACC}/insights` && u.searchParams.get("breakdowns"))
    return j(200, { data: hourly.map((h) => ({ ad_id: h.ad_id, ad_name: "Ad " + h.ad_id, campaign_id: CAMP[h.ad_id], adset_id: ADSET[h.ad_id], date_start: h.day, date_stop: h.day, hourly_stats_aggregated_by_advertiser_time_zone: `${h.hour}:00:00 - ${h.hour}:59:59`,
      spend: "100.00", actions: [{ action_type: "offsite_conversion.fb_pixel_lead", value: "1" }] })) });
  if (p === "" && u.searchParams.get("ids")) return j(200, Object.fromEntries(u.searchParams.get("ids").split(",").map((id) => [id, { id, name: (id === "7001" ? "Campaign " : "Ad ") + id }])));
  if (/^50\d$/.test(p)) return j(200, { id: p, name: "Ad " + p, campaign_id: CAMP[p], adset_id: ADSET[p], adset: { promoted_object: { pixel_id: PIXEL, custom_event_type: "INITIATED_CHECKOUT" }, id: "9" + p } });
  return j(400, { error: { message: "Unsupported get request: " + p } });
});
await new Promise((r) => graph.listen(GPORT, r));

// ---------------- app server ----------------
const dataDir = fs.mkdtempSync(path.join(tmpdir(), "missed-"));
const capture = path.join(dataDir, "capi.jsonl");
const srv = spawn(process.execPath, ["--import", path.join(ROOT, "tools/capi-capture-stub.mjs"), "server.js"], { cwd: path.join(ROOT, "src/server"), stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, DATA_DIR: dataDir, PORT: String(SPORT), ADMIN_USER: "admin", ADMIN_PASS: KEY, META_PIXEL_ID: "1111111111111111", META_CAPI_TOKEN: "fixture-token",
    CAPI_CAPTURE: capture, LITESTREAM_BUCKET: "", META_AUTO_LEAD_OFF: "1", SPK_SYNC_OFF: "1", META_ADS_TOKEN: "good_token", META_AD_ACCOUNT_ID: ACC, META_GRAPH_BASE: `http://127.0.0.1:${GPORT}/v21.0` } });
let log = ""; srv.stdout.on("data", (d) => (log += d)); srv.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${SPORT}/privacy`); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
const B = `http://127.0.0.1:${SPORT}`, H = { "X-Admin-Key": KEY };
const get = (p) => fetch(B + p, { headers: H }).then((r) => r.json());
const post = (p, b) => fetch(B + p, { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());

// seed the database the way live taps and the Spunkstats sync leave it
const db = new DatabaseSync(path.join(dataDir, "nutriherbs.db"));
db.exec("PRAGMA busy_timeout = 5000");
const ids = {};
// a new-style fbclid like Facebook's (made up values): ad id, browser id and app id packed inside
const adBuf = Buffer.alloc(8); adBuf.writeBigUInt64BE(120250000000000505n);
const NEW_FBCLID = "Iw" + Buffer.concat([Buffer.from("extn\x03aem\x010\x00pdof\x05adid", "latin1"), adBuf, Buffer.from("Ubrid\x11TESTbrowserID12345\x06app_id\x101111222233334444\x00\x01", "latin1")])
  .toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") + "_aem_testAEMtoken";
for (const s of sales) {
  const sale = now - s.ago, tap = s.k === "s1" ? s1Tap : sale - 40000, land = tap - 6000;
  const cid = "cc_" + s.k + crypto.randomBytes(3).toString("hex"), sid = "nh_" + s.k + "sid", xid = "cv_" + s.k;
  ids[s.k] = { cid, sid, xid, sale, land };
  db.prepare(`INSERT INTO visits (session_id, first_seen, last_seen, ip, ua, device, page, utm_source, utm_campaign, fbclid, geo_city, geo_region)
    VALUES (?, ?, ?, ?, ?, 'mobile', '/compare-auto-insurance', ?, '7001', ?, 'Columbus', 'Ohio')`)
    .run(sid, new Date(land).toISOString(), new Date(tap).toISOString(), "203.0.113." + sales.indexOf(s), s.ua, s.src || "facebook", s.k === "b1" ? NEW_FBCLID : "IwAR_" + s.k);
  db.prepare(`INSERT INTO ins_offer_clicks (id, created_at, offer_id, vertical, click_id, session_id, utm_source, utm_campaign, utm_content, ip, ua, detail, capi_status)
    VALUES (?, ?, 'compare', 'auto', ?, ?, ?, '7001', ?, ?, ?, 'age 65+', ?)`)
    .run("oc_" + s.k, new Date(tap).toISOString(), cid, sid, s.src || "facebook", s.ad, "203.0.113." + sales.indexOf(s), s.ua, s.optOut ? "skipped" : "sent");
  db.prepare(`INSERT INTO ins_conversions (id, at, dedupe, click_id, network_click_id, status, payout, currency, offer, raw, ip)
    VALUES (?, ?, ?, ?, ?, ?, 22, 'USD', '1331', ?, 'spunkstats-api')`).run(xid, new Date(sale).toISOString(), "spk:" + s.k, cid, "TOK_" + s.k, s.rejected ? "rejected" : "approved",
    JSON.stringify({ id: s.k, clickid: "TOK_" + s.k, subid: cid, cc: "US" }));
}

let passed = 0, failed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log("ok -", name); } catch (e) { failed++; console.log("FAIL -", name, "\n   ", e.message); } }
const stateOf = (list, k) => (list.items.find((x) => x.id === ids[k].xid) || {}).state;
const sent = () => (fs.existsSync(capture) ? fs.readFileSync(capture, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

await t("signed out is refused", async () => { assert.equal((await fetch(B + "/api/admin/meta/missed-sales")).status, 401); });
let list;
await t("each sale gets the right state", async () => {
  list = await get("/api/admin/meta/missed-sales");
  assert.ok(list.ok, list.error);
  assert.equal(list.rows, undefined, "tap data must not be sent to the page");
  const want = { s1: "counted", s2: "ready", s3: "ready", b1: "unsure", b2: "unsure", c1: "opted_out", d1: "too_old" };
  for (const [k, st] of Object.entries(want)) assert.equal(stateOf(list, k), st, k);
  for (const k of ["s4", "t1", "r1"]) assert.equal(stateOf(list, k), undefined, k + " should be left out");
  const e1 = list.items.find((x) => x.id === ids.e1.xid);
  assert.equal(e1.state, "counted", "Meta's Lead on another ad of the same ad set counts"); assert.equal(e1.creditedAdName, "Ad 506");
  const s3 = list.items.find((x) => x.id === ids.s3.xid);
  assert.equal(s3.device, "iPhone"); assert.equal(s3.readyAt, null, "no waiting");
});
await t("sending needs confirm", async () => { const r = await post("/api/admin/meta/missed-sales", {}); assert.equal(r.ok, false); assert.equal(sent().length, 0); });
await t("send: only the ready sales go, as a Lead with the tap's data", async () => {
  const r = await post("/api/admin/meta/missed-sales", { confirm: true });
  assert.ok(r.ok, r.error); assert.equal(r.sent, 2); assert.equal(r.failed, 0);
  const ev = sent().sort((p, q) => p.body.data[0].event_time - q.body.data[0].event_time); assert.equal(ev.length, 2);
  assert.deepEqual(ev.map((x) => x.body.data[0].event_id), ["lead_" + ids.s2.cid, "lead_" + ids.s3.cid]);
  assert.ok(ev[0].url.includes("/" + PIXEL + "/events"), "goes to the ad set's pixel: " + ev[0].url);
  const e = ev[0].body.data[0], s = ids.s2;
  assert.equal(e.event_name, "Lead"); assert.equal(e.event_id, "lead_" + s.cid);
  assert.equal(e.event_time, Math.floor(s.sale / 1000), "dated when the sale happened");
  assert.equal(e.action_source, "website"); assert.equal(e.event_source_url, "https://smartratefind.com/compare-auto-insurance");
  assert.equal(e.user_data.fbc, "fb.1." + s.land + ".IwAR_s2", "click id rebuilt from the landing fbclid and time");
  assert.deepEqual(e.user_data.external_id, [sha(s.sid)], "same visitor id as the checkout");
  assert.equal(e.user_data.client_ip_address, "203.0.113.1"); assert.equal(e.user_data.client_user_agent, ANDROID);
  assert.equal(e.custom_data.value, 22); assert.equal(e.custom_data.currency, "USD");
});
await t("a sent sale shows as sent and is never sent again", async () => {
  const l = await get("/api/admin/meta/missed-sales");
  assert.equal(stateOf(l, "s2"), "counted", "Meta's Lead at the hour we sent it counts"); assert.equal(l.items.find((x) => x.id === ids.s2.xid).sentByUs, true);
  assert.equal(stateOf(l, "s3"), "sent", "only one Lead arrived: the other stays Sent by us");
  const r = await post("/api/admin/meta/missed-sales", { confirm: true }); assert.equal(r.sent, 0); assert.equal(sent().length, 2);
  const ev = sent();
  assert.ok(!ev.some((x) => [ids.c1, ids.b1, ids.b2, ids.d1, ids.s1].some((k) => x.body.data[0].event_id === "lead_" + k.cid)));
});
await t("auto send: a new Facebook-ad sale goes to Meta at once, older ones and tests are left alone", async () => {
  let r = await post("/api/admin/meta/auto-send-now", {}); assert.ok(r.ok);          // first run only marks where to start
  assert.equal(sent().length, 2, "sales from before are not re-sent");
  const mk = (k, src, ad) => { const cid = "cc_" + k, sid = "nh_" + k + "sid", tap = Date.now() - 60000;
    db.prepare(`INSERT INTO visits (session_id, first_seen, last_seen, ip, ua, device, page, utm_source, utm_campaign, fbclid) VALUES (?, ?, ?, '198.51.100.7', ?, 'mobile', '/compare-auto-insurance', ?, '7001', ?)`)
      .run(sid, new Date(tap - 5000).toISOString(), new Date(tap).toISOString(), IPHONE, src, "IwAR_" + k);
    db.prepare(`INSERT INTO ins_offer_clicks (id, created_at, offer_id, vertical, click_id, session_id, utm_source, utm_campaign, utm_content, ip, ua, detail, capi_status)
      VALUES (?, ?, 'compare', 'auto', ?, ?, ?, '7001', ?, '198.51.100.7', ?, 'age 65+', 'sent')`).run("oc_" + k, new Date(tap).toISOString(), cid, sid, src, ad, IPHONE);
    db.prepare(`INSERT INTO ins_conversions (id, at, dedupe, click_id, network_click_id, status, payout, currency, offer, raw, ip) VALUES (?, ?, ?, ?, 'T', 'approved', 22, 'USD', '1331', '{}', 'spunkstats-api')`)
      .run("cv_" + k, new Date(tap + 30000).toISOString(), "spk:" + k, cid);
    return cid; };
  const cid = mk("n1", "facebook", "501"); mk("n2", "rdp_test", "501"); mk("n3", "whatsapp", "");
  r = await post("/api/admin/meta/auto-send-now", {}); assert.ok(r.ok);
  const ev = sent(); assert.equal(ev.length, 3, "only the new Facebook-ad sale");
  assert.equal(ev[2].body.data[0].event_id, "lead_" + cid); assert.ok(ev[2].url.includes("/" + PIXEL + "/events"));
  assert.match(ev[2].body.data[0].user_data.fbc, /^fb\.1\.\d+\.IwAR_n1$/);
  await post("/api/admin/meta/auto-send-now", {}); assert.equal(sent().length, 3, "never twice");
  const l = await get("/api/admin/meta/missed-sales"); const n1 = l.items.find((x) => x.id === "cv_n1") || {};
  assert.equal(n1.state, "counted", "Meta's Lead in its hour counts it"); assert.equal(n1.sentByUs, true);
  const c = await get("/api/admin/meta/changes"); assert.ok(c.items.some((x) => x.action === "auto_send_sale" && x.ok));
});
await t("a sale Meta counted twice (Spunkstats' copy + ours) is found and stored once", async () => {
  // a new sale on ad 503 (its own campaign), sent by us; Meta then shows two Leads in its hour
  const tap = Date.now() - 60000, cid = "cc_n4", sid = "nh_n4sid";
  db.prepare(`INSERT INTO visits (session_id, first_seen, last_seen, ip, ua, device, page, utm_source, utm_campaign, fbclid) VALUES (?, ?, ?, '198.51.100.8', ?, 'mobile', '/compare-auto-insurance', 'facebook', '7003', 'IwAR_n4')`)
    .run(sid, new Date(tap - 5000).toISOString(), new Date(tap).toISOString(), ANDROID);
  db.prepare(`INSERT INTO ins_offer_clicks (id, created_at, offer_id, vertical, click_id, session_id, utm_source, utm_campaign, utm_content, ip, ua, detail, capi_status)
    VALUES ('oc_n4', ?, 'compare', 'auto', ?, ?, 'facebook', '7003', '503', '198.51.100.8', ?, 'age 65+', 'sent')`).run(new Date(tap).toISOString(), cid, sid, ANDROID);
  db.prepare(`INSERT INTO ins_conversions (id, at, dedupe, click_id, network_click_id, status, payout, currency, offer, raw, ip) VALUES ('cv_n4', ?, 'spk:n4', ?, 'T', 'approved', 22, 'USD', '1331', '{}', 'spunkstats-api')`)
    .run(new Date(tap + 30000).toISOString(), cid);
  await post("/api/admin/meta/auto-send-now", {});
  hourly.push({ ad_id: "503", ...ist(Date.now()) }, { ad_id: "503", ...ist(Date.now()) });
  const l = await get("/api/admin/meta/missed-sales"); const n4 = l.items.find((x) => x.id === "cv_n4");
  assert.equal(n4.state, "counted"); assert.equal(n4.sentByUs, true); assert.equal(n4.metaTwice, true);
  const rows = db.prepare("SELECT sale_id, ad, camp FROM meta_doubles").all();
  assert.deepEqual(rows.map((r) => [r.sale_id, r.ad, r.camp]), [["cv_n4", "503", "7003"]]);
  hourly.pop();
  const l2 = await get("/api/admin/meta/missed-sales"); assert.equal(l2.items.find((x) => x.id === "cv_n4").metaTwice, false, "gone when Meta no longer shows it");
  hourly.pop();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM meta_doubles").get().n, 0);
  // the panel shows that campaign's 2 Meta Leads as 1 while the double is on record
  db.prepare("INSERT INTO meta_doubles (sale_id, ad, adset, camp, at) VALUES ('cv_n4', '503', '9503', '7003', ?)").run(new Date().toISOString());
  const c = await get("/api/admin/meta/list?level=campaigns&preset=today"); assert.ok(c.ok, c.error);
  const row = c.items.find((x) => x.id === "7003");
  assert.equal(row.stats.results, 1); assert.equal(row.stats.metaResults, 2); assert.equal(row.stats.doubles, 1); assert.equal(row.stats.costPerResult, 1282.12);
  db.prepare("DELETE FROM meta_doubles").run();
  const c2 = await get("/api/admin/meta/list?level=campaigns&preset=today"); assert.equal(c2.items.find((x) => x.id === "7003").stats.results, 2);
});
await t("spend: Meta's hourly spend over the asked hours, cut hours in proportion", async () => {
  const h0 = Math.floor(s1Tap / HOUR) * HOUR;   // IST hours start on the half hour UTC; take the whole IST hour around the tap
  const st = h0 + (s1Tap - h0 >= 1800000 ? 1800000 : -1800000);
  let r = await get(`/api/admin/meta/spend?since=${st - HOUR}&until=${st + 2 * HOUR}`); assert.ok(r.ok, r.error); assert.equal(r.spend, 100); assert.equal(r.currency, "INR");
  r = await get(`/api/admin/meta/spend?since=${st + 1800000}&until=${st + 2 * HOUR}`); assert.equal(r.spend, 50);
  r = await get(`/api/admin/meta/spend?since=${st + HOUR}&until=${st + 2 * HOUR}`); assert.equal(r.spend, 0);
  assert.equal((await fetch(B + "/api/admin/meta/spend?since=1&until=2")).status, 401);
});
await t("live rupee rate: answers with a sane rate, signed in only", async () => {
  const r = await get("/api/admin/meta/fx"); assert.ok(r.ok); assert.ok(r.usdInr > 50 && r.usdInr < 200, String(r.usdInr)); assert.ok(r.source);
  assert.equal((await fetch(B + "/api/admin/meta/fx")).status, 401);
  const h = await (await fetch(B + "/admin", { headers: H })).text(); assert.ok(h.includes("/api/admin/meta/fx") && !h.includes('localStorage.getItem("srf_usd_inr")'));
});
await t("home page shows the spend beside the payout", async () => {
  const h = await (await fetch(B + "/admin", { headers: H })).text(); assert.ok(h.includes("homeSpendLoad(j)") && h.includes('id="hmSpend"'));
});
await t("tap: the exact partner link is saved with its fbp / fbc; links to other hosts are ignored", async () => {
  const lo = await (await fetch(B + "/api/landing-offer")).json(); assert.match(lo.url || "", /^https:\/\//, "a partner link is set");
  const link = new URL(lo.url); for (const k of ["s1", "sub1", "subid"]) link.searchParams.set(k, "cc_tapA");
  link.searchParams.set("fbp", "fb.1.1700000000000.123456789"); link.searchParams.set("fbc", "fb.1.1700000000500.IwAR_tapA");
  let r = await fetch(B + "/go/compare?beacon=1&age=65%2B&cid=cc_tapA&eid=cc_tapA&sid=nh_tapA&utm_source=fb&utm_content=501&utm_campaign=7001&fbclid=IwAR_tapA&pl=" + encodeURIComponent(link.toString()), { method: "POST" });
  assert.equal(r.status, 204);
  const row = db.prepare("SELECT partner_link_sent, fbp, fbc FROM ins_offer_clicks WHERE click_id = 'cc_tapA'").get();
  assert.equal(row.partner_link_sent, link.toString()); assert.equal(row.fbp, "fb.1.1700000000000.123456789"); assert.equal(row.fbc, "fb.1.1700000000500.IwAR_tapA");
  const led = await get("/api/admin/meta/ledger?team=1"); const x = led.items.find((i) => i.clickId === "cc_tapA");
  assert.ok(x && x.partnerLinkSaved); assert.equal(x.partnerLink, link.toString()); assert.equal(x.fbp, "fb.1.1700000000000.123456789"); assert.equal(x.fbcFrom, "sent on the partner link");
  await fetch(B + "/go/compare?beacon=1&cid=cc_tapB&sid=nh_tapB&pl=" + encodeURIComponent("https://evil.example.com/x?fbc=fb.1.1.abc"), { method: "POST" });
  assert.equal(db.prepare("SELECT partner_link_sent FROM ins_offer_clicks WHERE click_id = 'cc_tapB'").get().partner_link_sent, null);
});
await t("exclusive-offer tap is recorded as 'offer' and counted like an age tap; the state lookup answers", async () => {
  const r = await fetch(B + "/go/compare?beacon=1&from=offer&cid=cc_off1&eid=cc_off1&sid=nh_off1&utm_source=fb&utm_content=501&utm_campaign=7001&fbclid=IwAR_offer1234567890", { method: "POST" });
  assert.equal(r.status, 204);
  const row = db.prepare("SELECT detail, partner_link FROM ins_offer_clicks WHERE click_id = 'cc_off1'").get();
  assert.equal(row.detail, "offer"); assert.equal(row.partner_link, "a", "Facebook link, not WhatsApp");
  const g = await (await fetch(B + "/api/geo-state")).json(); assert.equal(g.state, "", "local address: no US state, so no offer");
  for (const page of ["/compare-auto-insurance-offer", "/compare-car-rates-offer"]) {
    const h = await (await fetch(B + page)).text();
    assert.ok(h.includes('id="xo"') && h.includes("30&ndash;40%") && h.includes("Fill in the whole form") && h.includes("SRF_XO_CID"), page + " has the offer in the age card");
    assert.ok(!h.includes("xoBtn"), page + ": no second button competing with the ages");
  }
  // owner, 2026-12-04: the ad addresses are back to the Dec 2 pages (the offer lives on as the -offer variation)
  for (const page of ["/compare-auto-insurance", "/compare-car-rates"]) {
    const h = await (await fetch(B + page)).text();
    assert.ok(h.includes('data-age="65+"') && !h.includes("SRF_XO_CID"), page + " is the Dec 2 page (age buttons, no offer)");
  }
});
await t("offer terms: public page with the default wording and contact; owner edits it; the editor and API need the login", async () => {
  let r = await fetch(B + "/offer-terms"); assert.equal(r.status, 200); let h = await r.text();
  assert.ok(h.includes("Exclusive offer terms") && h.includes("given by our comparison partner, Compare.com") && h.includes("depends on your answers") && h.includes("+1 (774) 278-6408"), "default terms");
  assert.equal((await fetch(B + "/admin/meta/offer-terms", { redirect: "manual" })).status, 302);
  assert.equal((await fetch(B + "/api/admin/meta/offer-terms")).status, 401);
  const ed = await (await fetch(B + "/admin/meta/offer-terms", { headers: H })).text(); assert.ok(ed.includes("Offer terms") && ed.includes("FERUM AI"));
  const s = await post("/api/admin/meta/offer-terms", { title: "Holiday offer terms", body: "## Who\nOnly <b>you</b>.\n\n- one\n- two", phone: "+1 555", address: "Somewhere", email: "help@example.com" });
  assert.ok(s.ok, s.error);
  h = await (await fetch(B + "/offer-terms")).text();
  assert.ok(h.includes("<h1>Holiday offer terms</h1>") && h.includes("<h2>Who</h2>") && h.includes("<li>one</li>") && h.includes("mailto:help@example.com"));
  assert.ok(h.includes("Only &lt;b&gt;you&lt;/b&gt;."), "typed HTML is shown as text, never run");
  const bad = await post("/api/admin/meta/offer-terms", { title: "x", body: "y", email: "nope" }); assert.equal(bad.ok, false);
  const m = await (await fetch(B + "/admin/meta", { headers: H })).text(); assert.ok(m.includes('href="/admin/meta/offer-terms"'), "in the Manage menu");
  for (const page of ["/compare-auto-insurance-offer", "/compare-car-rates-offer"]) assert.ok((await (await fetch(B + page)).text()).includes('href="/offer-terms"'), page + " links the terms");
});
await t("tap without the page's link (server redirect): fbc built from the fbclid when there is no cookie, and saved", async () => {
  const r = await fetch(B + "/go/compare?age=65%2B&cid=cc_tapC&sid=nh_tapC&utm_source=fb&fbclid=IwAR_tapC123", { redirect: "manual" });
  assert.equal(r.status, 302); const loc = new URL(r.headers.get("location"));
  assert.match(loc.searchParams.get("fbc") || "", /^fb\.1\.\d{13}\.IwAR_tapC123$/); assert.equal(loc.searchParams.get("s1"), "cc_tapC");
  assert.equal(db.prepare("SELECT partner_link_sent FROM ins_offer_clicks WHERE click_id = 'cc_tapC'").get().partner_link_sent, loc.toString());
});
await t("the four pages: a fast tap still sends fbc from the fbclid, and the beacon carries the exact link", async () => {
  const vm = await import("node:vm");
  for (const page of ["compare-auto-insurance", "compare-car-rates", "your-request", "your-quotes"]) {
    const html = fs.readFileSync(path.join(ROOT, "src", page + ".html"), "utf8");
    const code = html.match(/<script>(window\.SRF_LP="[^"]*";)?window\.SRF_GO=\(function\(\)\{[\s\S]*?\}\)\(\);<\/script>/)[0].replace(/^<script>|<\/script>$/g, "");
    const run = async (cookie, search, stored) => {
      const beacons = [], store = { ...(stored || {}) }; let went = "";
      const ctx = { window: {}, navigator: { sendBeacon: (u) => (beacons.push(u), true) }, URL, URLSearchParams, JSON, Date, encodeURIComponent, decodeURIComponent, RegExp,
        document: { cookie, createElement: () => ({}), head: { appendChild() {} } },
        location: { search, assign: (u) => (went = u) },
        localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => (store[k] = String(v)) },
        fetch: () => Promise.resolve({ json: () => ({ url: "https://fbt.smartratefind.com/9RZxT6", link: "a", warm: [] }) }) };
      ctx.window = ctx; vm.createContext(ctx); vm.runInContext(code, ctx);
      await new Promise((r) => setTimeout(r, 20));
      ctx.window.SRF_GO(new URLSearchParams("age=65%2B&cid=cc_v1&sid=nh_v1" + (search.includes("fbclid") ? "&fbclid=" + new URLSearchParams(search).get("fbclid") : "")));
      return { went: new URL(went), beacon: beacons[0] || "", store };
    };
    // no Meta cookies yet, fbclid in the address: fbc built from it with the landing time
    let o = await run("", "?fbclid=IwZXh0bgNhZW0BMABfast", null);
    assert.match(o.went.searchParams.get("fbc") || "", /^fb\.1\.\d{13}\.IwZXh0bgNhZW0BMABfast$/, page);
    assert.equal(o.went.searchParams.get("s1"), "cc_v1");
    const pl = new URLSearchParams(o.beacon.split("?")[1]).get("pl"); assert.equal(pl, o.went.toString(), page + ": beacon carries the exact link");
    // Meta's cookies win when set
    o = await run("_fbp=fb.1.1700000000000.42; _fbc=fb.1.1700000000001.IwFromCookie", "?fbclid=IwZXh0bgNhZW0BMABfast", null);
    assert.equal(o.went.searchParams.get("fbc"), "fb.1.1700000000001.IwFromCookie"); assert.equal(o.went.searchParams.get("fbp"), "fb.1.1700000000000.42");
    // a later page with no fbclid in the address: the stored one (with its landing time) is used
    o = await run("", "", { srf_fbclid: JSON.stringify({ f: "IwStoredClick123", t: Date.now() - 60000 }) });
    assert.match(o.went.searchParams.get("fbc") || "", /^fb\.1\.\d{13}\.IwStoredClick123$/, page + ": stored fbclid");
  }
});
await t("deep ledger: visitors who came in on the same ad click are one person", async () => {
  db.prepare(`INSERT INTO visits (session_id, first_seen, last_seen, ip, ua, device, page, utm_source, fbclid, geo_city, geo_region)
    VALUES ('nh_travel', ?, ?, '198.51.100.9', ?, 'mobile', '/compare-auto-insurance', 'facebook', 'IwAR_s2', 'Austin', 'Texas')`).run(new Date(now - DAY).toISOString(), new Date(now - DAY).toISOString(), ANDROID);
  const r = await get("/api/admin/meta/ledger"); const x = r.items.find((i) => i.clickId === ids.s2.cid);
  assert.equal(x.samePerson.length, 1); assert.equal(x.samePerson[0].place, "Austin, Texas");
  assert.equal(x.personId, [ids.s2.sid, "nh_travel"].sort()[0]);
  const other = r.items.find((i) => i.clickId === ids.s1.cid); assert.equal(other.samePerson.length, 0);
  const sale = x.sales[0]; assert.equal(sale.meta, "sent");
});
await t("the send is in the change log", async () => {
  const c = await get("/api/admin/meta/changes"); assert.ok(c.items.some((x) => x.action === "send_missed_sales" && x.ok));
});
await t("panel page has the button", async () => { const h = await (await fetch(B + "/admin/meta", { headers: H })).text(); assert.ok(h.includes("missedDlg()")); });

await t("deep ledger: page needs login and has its link", async () => {
  assert.equal((await fetch(B + "/admin/meta/ledger", { redirect: "manual" })).status, 302);
  assert.equal((await fetch(B + "/api/admin/meta/ledger")).status, 401);
  const h = await (await fetch(B + "/admin/meta/ledger", { headers: H })).text(); assert.ok(h.includes("Deep ledger") && h.includes("FERUM AI"));
  const m = await (await fetch(B + "/admin/meta", { headers: H })).text(); assert.ok(m.includes('href="/admin/meta/ledger"'));
});
await t("deep ledger: every id, place and sale for each tap", async () => {
  const r = await get("/api/admin/meta/ledger"); assert.ok(r.ok, r.error);
  const by = (k) => r.items.find((x) => x.clickId === ids[k].cid);
  const x = by("s2"); assert.ok(x, "s2 tap listed");
  assert.equal(x.fbclid, "IwAR_s2"); assert.equal(x.fbc, "fb.1." + ids.s2.land + ".IwAR_s2"); assert.match(x.fbcFrom, /rebuilt/);
  assert.equal(x.sessionId, ids.s2.sid); assert.equal(x.place, "Columbus, Ohio"); assert.equal(x.ip, "203.0.113.1");
  assert.equal(x.adId, "501"); assert.equal(x.adName, "Ad 501"); assert.equal(x.campaignName, "Campaign 7001"); assert.equal(x.inApp, "Facebook app");
  assert.equal(x.sales.length, 1); assert.equal(x.sales[0].partnerClickToken, "TOK_s2"); assert.equal(x.sales[0].partnerConversionId, "s2");
  assert.equal(x.sales[0].meta, "sent"); assert.equal(x.sales[0].metaSentByUs, "resent"); assert.equal(x.sales[0].raw.cc, "US");
  assert.ok(x.partnerLink === "" || x.partnerLink.includes(ids.s2.cid));
  assert.match(x.landingLink, /^https:\/\/smartratefind\.com\/compare-auto-insurance\?.*utm_content=501.*fbclid=IwAR_s2/);
  assert.deepEqual(by("b1").fbclidParts, { parts: by("b1").fbclidParts.parts, adId: "120250000000000505", brid: "TESTbrowserID1234", appId: "1111222233334444", aem: "0", aemToken: "testAEMtoken" });
  assert.equal(by("r1").sales[0].status, "rejected");
  assert.equal(by("t1"), undefined, "test source hidden"); assert.ok(r.hiddenTeam >= 1);
  assert.equal(by("s4"), undefined, "outside the 7 days");
  const all = await get("/api/admin/meta/ledger?team=1"); assert.ok(all.items.some((y) => y.clickId === ids.t1.cid));
  const wide = await get("/api/admin/meta/ledger?from=2020-01-01&to=2020-01-02"); assert.equal(wide.items.length, 0);
});
if (process.argv.includes("--serve")) { db.prepare("UPDATE ins_conversions SET capi_lead = NULL WHERE id = ?").run(ids.s2.xid); console.log(`serving ${B}/admin/meta (admin / ${KEY}); Ctrl-C to stop`); await new Promise(() => {}); }
srv.kill(); graph.close();
if (failed) console.log(log.split("\n").filter((l) => /error|fail|meta-manage/i.test(l)).slice(-20).join("\n"));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
