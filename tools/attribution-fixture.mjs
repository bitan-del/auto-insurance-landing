// Synthetic, isolated regression checks; no production data or credentials.
// Run: node --test tools/attribution-fixture.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { sourceOf, metaPlatform } from "../src/server/attribution.js";
import { shopifyAttribution } from "../src/server/shopify.js";
import { attributionRollupRepair, ATTRIBUTION_VERSION } from "../src/server/attribution-rollup.js";
import { makeAdAsOf } from "../src/server/ad-asof.js";

const cases = [
  ["facebook", "https://instagram.com/", "instagram"],
  ["facebook", "http://m.facebook.com/", "facebook"],
  ["ig", "", "instagram"],
  ["FB", "", "facebook"],
  ["  Instagram  ", "", "instagram"],
  ["", "https://l.facebook.com/", "facebook"],
  ["facebook.com", "", "facebook"],
  ["", "https://l.instagram.com/", "instagram"],
  ["meta", "https://instagram.com/", "instagram"],
  ["meta", "", "meta"],
  ["{{site_source_name}}", "https://instagram.com/", "instagram"],
  ["{{site_source_name}}", "", "unknown"],
  ["email", "https://instagram.com/", "email"],
  ["google", "https://instagram.com/", "google"],
  ["facebook", "https://instagram.com.evil.example/", "facebook"],
  ["facebook", "https://evil.example/instagram.com", "facebook"],
  ["facebook", "https://instagram.com@evil.example/", "facebook"],
  ["LaunchCampaign", "", "LaunchCampaign"],
  ["", "not a url", "direct"],
];
test("sources use platform evidence, preserve other campaigns, and reject lookalike hosts", () => {
  for (const [utm_source, referrer, expected] of cases) {
    const row = Object.freeze({ utm_source, referrer });
    assert.equal(sourceOf(row), expected, JSON.stringify(row));
    assert.equal(row.utm_source, utm_source);
  }
  assert.equal(metaPlatform({ utm_source: "ig", fbclid: "test" }), "instagram");
});

test("Shopify uses the same source labels without dropping the original campaign stamp", () => {
  const order = shopifyAttribution("/products/glu?utm_source=facebook&utm_medium=paid&fbclid=test", "https://instagram.com/", []);
  assert.equal(order.source, "instagram");
  assert.equal(order.sourceRaw, "facebook");
  assert.equal(order.fbclid, "test");
  const stamped = shopifyAttribution("/products/glu", "", [{ name: "nh_source", value: "ig" }]);
  assert.equal(stamped.source, "instagram");
  assert.equal(stamped.stamped, true);
  assert.equal(shopifyAttribution("/?gclid=test", "https://instagram.com/", []).source, "google");
  assert.equal(shopifyAttribution("/?fbclid=test", "", []).source, "meta");
});

test("historical repair is atomic, resumable, idempotent, and preserves totals and raw rows", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE rollup_state(k TEXT PRIMARY KEY,v TEXT);
    CREATE TABLE visits(day TEXT,utm_source TEXT,referrer TEXT);
    CREATE TABLE visit_daily(day TEXT,visits INTEGER);
    CREATE TABLE order_daily(day TEXT,orders INTEGER,revenue INTEGER);
    CREATE TABLE visit_daily_dim(day TEXT,dim TEXT,value TEXT,visits INTEGER);
    INSERT INTO visits VALUES('2026-09-14','facebook','https://instagram.com/'),('2026-09-13','ig','');
    INSERT INTO visit_daily VALUES('2026-09-14',1),('2026-09-13',1);
    INSERT INTO order_daily VALUES('2026-09-14',1,999),('2026-09-13',1,999);
    INSERT INTO visit_daily_dim VALUES('2026-09-14','source','facebook',1),('2026-09-13','source','ig',1),
      ('2026-09-14','traffic','Facebook Ads',1),('2026-09-14','device','mobile',1);`);
  const snapshot = () => JSON.stringify(["visits", "visit_daily", "order_daily"].map(t => db.prepare("SELECT * FROM " + t).all()));
  const original = snapshot();
  const originalDims = JSON.stringify(db.prepare("SELECT * FROM visit_daily_dim").all());
  db.function("source", (utm_source, referrer) => sourceOf({ utm_source, referrer }));
  const build = db.prepare("INSERT INTO visit_daily_dim SELECT day,'source',source(utm_source,referrer),COUNT(*) FROM visits WHERE day=:day GROUP BY 1,3");
  const broken = attributionRollupRepair(db, [build, { run() { throw new Error("test rollback"); } }], day => ({ day }));
  assert.throws(() => broken.step(), /test rollback/);
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM visit_daily_dim").all()), originalDims);
  const repair = attributionRollupRepair(db, [build], day => ({ day }));
  assert.deepEqual(repair.step(), { done: false, day: "2026-09-14" });
  // Simulate a restart after one committed day.
  const resumed = attributionRollupRepair(db, [build], day => ({ day }));
  assert.deepEqual(resumed.step(), { done: false, day: "2026-09-13" });
  assert.equal(resumed.step().done, true);
  assert.equal(resumed.step().done, true);
  assert.equal(db.prepare("SELECT SUM(visits) AS n FROM visit_daily_dim WHERE dim='source' AND value='instagram'").get().n, 2);
  assert.equal(db.prepare("SELECT visits FROM visit_daily_dim WHERE dim='device'").get().visits, 1);
  assert.equal(snapshot(), original);
  assert.equal(db.prepare("SELECT v FROM rollup_state WHERE k='attribution_version'").get().v, ATTRIBUTION_VERSION);
  db.close();
});

test("live endpoints, SQL source buckets, and admin scripts agree on corrected sources", { timeout: 60000 }, async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "run-"));
  const port = 8936;
  const base = "http://127.0.0.1:" + port;
  const key = "attribution-fixture-only";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key,
      APP_URL: base, SHOPIFY_SYNC: "false", SHOPIFY_ACCESS_TOKEN: "", DOUBLETICK_API_KEY: "",
      OUTREACH_WA_KEY: "", RAZORPAY_KEY_SECRET: "", META_CAPI_TOKEN: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "", db;
  server.stdout.on("data", b => { log += b; });
  server.stderr.on("data", b => { log += b; });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function get(url) {
    const response = await fetch(base + url, { headers: { "X-Admin-Key": key } });
    assert.equal(response.status, 200, url);
    return response.json();
  }
  try {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw new Error("Fixture server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await sleep(100);
    }
    db = new DatabaseSync(path.join(data, "nutriherbs.db"));
    const at = new Date(Date.now() - 2 * 86400000).toISOString();
    const rows = [
      { sid: "nh_test_glu_ig", page: "/Glutathione", raw: "facebook", ref: "https://instagram.com/", want: "instagram", engine: "Instagram Ads" },
      { sid: "nh_test_glu_fb", page: "/Glutathione", raw: "facebook", ref: "https://m.facebook.com/", want: "facebook", engine: "Facebook Ads" },
      { sid: "nh_test_ag_ig", page: "/ashwagold-10g", raw: "ig", ref: "", want: "instagram", engine: "Instagram Ads" },
      { sid: "nh_test_ag_fb", page: "/ashwagold-10g", raw: "fb", ref: "", want: "facebook", engine: "Facebook Ads" },
    ];
    const insertVisit = db.prepare(`INSERT INTO visits(session_id,first_seen,last_seen,page,host,utm_source,referrer,utm_medium,fbclid,ordered,pageviews,max_step)
      VALUES(?,?,?,?,?,?,?,'paid','fixture-click',1,1,4)`);
    const insertLead = db.prepare(`INSERT INTO leads(session_id,visit_sid,status,order_id,page,product,pack,payment,amount,created_at,updated_at)
      VALUES(?,?,'completed',?,?,?,'10','cod',999,?,?)`);
    for (const row of rows) {
      insertVisit.run(row.sid, at, at, row.page, "first.try.nutriherbs.in", row.raw, row.ref);
      insertLead.run("order:" + row.sid, row.sid, "FIXTURE-" + row.sid, row.page, row.page === "/Glutathione" ? "L-Glutathione" : "Ashwagold", at, at);
      const visit = await get("/api/admin/visit?sid=" + row.sid);
      assert.equal(visit.source, row.want);
      assert.equal(visit.sourceEngine, row.engine);
      assert.equal(visit.utm.source, row.raw);
      assert.equal(visit.sourceRaw, row.raw);
    }
    db.prepare(`INSERT INTO glu_orders(order_id,session_id,created_at,status,utm_source,referrer,amount)
      VALUES('FIXTURE-GLU','nh_test_glu_ig',?,'placed','facebook','https://instagram.com/',999)`).run(at);
    const glu = await get("/api/admin/glu/orders");
    assert.equal(glu.rows[0].source, "instagram");
    assert.equal(glu.rows[0].utm_source, "facebook");
    assert.equal(glu.orders, 1);

    // Let the real boot rollup run; never modify production or dispatch an order.
    for (let i = 0; i < 220; i++) {
      if (db.prepare("SELECT COUNT(*) n FROM visit_daily").get().n > 0) break;
      await sleep(100);
    }
    for (const page of ["/Glutathione", "/ashwagold-10g"]) {
      const analytics = await get("/api/admin/analytics?days=7&segUsers=cod&page=" + encodeURIComponent(page));
      assert.equal(analytics.totals.orders, 2, page + " order total");
      assert.equal(analytics.totals.revenue, 1998, page + " revenue");
      assert.deepEqual(analytics.sources.map(s => [s.source, s.visits, s.orders]).sort(), [["facebook", 1, 1], ["instagram", 1, 1]]);
      assert.deepEqual(analytics.segments.cod.users.map(u => u.source).sort(), ["facebook", "instagram"]);
      assert.equal(analytics.sourceAttribution.version, ATTRIBUTION_VERSION);
    }
    const raw = db.prepare("SELECT utm_source FROM visits WHERE session_id='nh_test_glu_ig'").get();
    assert.equal(raw.utm_source, "facebook");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM leads").get().n, 4);
    const response = await fetch(base + "/admin", { headers: { "X-Admin-Key": key } });
    const html = await response.text();
    assert.equal(response.status, 200);
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).filter(Boolean);
    for (const script of scripts) new vm.Script(script);
    assert.ok(html.includes("Original tracking tag:"));
    console.log("Synthetic data retained at " + data);
  } catch (error) {
    console.error(log.slice(-2200));
    throw error;
  } finally {
    if (db) db.close();
    if (server.exitCode === null) { server.kill(); await once(server, "exit"); }
  }
});

/* The ledger (ad_outcomes, behind the Deliveries card) needs the CRM to run, so its clear-or-keep rule is checked on the
   helpers themselves (src/server/ad-asof.js, the module server.js uses). Wiping a stored ad is destructive, so it must
   happen only on proof that the ad came from a click the buyer made AFTER the order. */
test("a stored ledger ad is cleared only when it came from a later click", () => {
  const adNorm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const h = makeAdAsOf({ touchpointsFor: () => [], isChannelTouch: (o) => !!(o.utm_source || o.fbclid || o.gclid || o.msclkid),
    adNorm, tagVariants: (x) => [adNorm(x)] });
  const PRE = { ad_id: "120000000000000009", ad_name: "Prepaid_receipt_30/09/2026", ad_k: "exact", campaign: "Creative_Testing_3" };
  const tagged = (at, content, camp = "Creative_Testing_3") => ({ occurred_at: at, utm_source: "ig", utm_campaign: camp, utm_term: content + "_set", utm_content: content });
  const bare = (at, camp) => ({ occurred_at: at, utm_source: "ig", utm_campaign: camp || null, utm_term: null, utm_content: null });
  const row = (content, camp = "Creative_Testing_3") => ({ session_id: "s", utm_source: "ig", utm_campaign: camp, utm_term: content + "_set", utm_content: content });
  const asOf = (v, t, tps) => h.visitAsOf(v, t, tps);
  const later = (t, tps) => h.adCameLater(PRE, asOf(row(PRE.ad_id), t, tps));

  // ordered through another ad, tapped Prepaid afterwards: cleared
  assert.equal(later("2026-09-25T13:14:00Z", [tagged("2026-09-25T13:13:13Z", "Real_Shiajit_No_Shortcut"), tagged("2026-10-01T05:20:20Z", PRE.ad_id)]), true);
  // a tagless pre-24-Sep touch in ANOTHER campaign, Prepaid tapped later: the stored tag is a later click, cleared
  assert.equal(later("2026-09-06T00:00:00Z", [bare("2026-08-05T21:47:00Z", "Campaign_28_June"), tagged("2026-10-01T01:21:42Z", PRE.ad_id)]), true);
  // ... in the SAME campaign as the stored ad: a re-click of the ad it came through, kept
  assert.equal(later("2026-09-10T00:00:00Z", [bare("2026-09-09T23:00:00Z", "Creative_Testing_3"), tagged("2026-09-26T10:00:00Z", PRE.ad_id)]), false);
  // ... and with no campaign at all (an editorial page before 30 Sep): nothing says either way, kept
  assert.equal(later("2026-09-27T00:00:00Z", [bare("2026-09-26T23:00:00Z"), tagged("2026-09-30T10:00:00Z", PRE.ad_id)]), false);
  // a real Prepaid buyer, and one who tapped the same ad again afterwards: kept
  assert.equal(later("2026-10-01T07:01:55Z", [tagged("2026-10-01T07:00:43Z", PRE.ad_id)]), false);
  assert.equal(later("2026-10-01T07:01:55Z", [tagged("2026-10-01T07:00:43Z", PRE.ad_id), tagged("2026-10-01T09:00:00Z", PRE.ad_id)]), false);
  // an order older than every touch of its browser, whose stored ad is a later click: cleared
  assert.equal(later("2026-09-06T00:00:00Z", [tagged("2026-10-01T01:21:42Z", PRE.ad_id)]), true);
  // no visit row, or no later click on the stored ad: kept
  assert.equal(h.adCameLater(PRE, null), false);
  assert.equal(h.adCameLater(PRE, asOf(row("x"), "2026-09-10T00:00:00Z", [tagged("2026-09-09T23:00:00Z", "Some_Other")])), false);

  // a one-touch legacy buyer (tagless touch, the row holds the ad): the row's tags come back
  const legacy = asOf(row(PRE.ad_id), "2026-09-10T00:00:00Z", [bare("2026-09-09T23:00:00Z", "Creative_Testing_3")]);
  assert.equal(legacy.utm_content, PRE.ad_id);
  assert.equal(legacy.tagsUnknown, false);
  // pre-24-Sep the row's ad set / ad stayed the FIRST touch's: a second tagless touch in another campaign is unknown
  const two = [bare("2026-09-01T10:00:00Z", "C1"), bare("2026-09-05T10:00:00Z", "C2")];
  assert.equal(asOf(row("X", "C2"), "2026-09-02T00:00:00Z", two).utm_content, "X");
  assert.equal(asOf(row("X", "C2"), "2026-09-06T00:00:00Z", two).tagsUnknown, true);

  // order timing: a recovered cart at its own session, a glu-closed draft at the close, an order at its conversion
  assert.equal(h.leadAdAt({ status: "completed", recovery_via: "voice", created_at: "T1", converted_at: "T3" }), "T1");
  assert.equal(h.leadAdAt({ status: "completed", denied_by: "glu-order", denied_at: "T2", created_at: "T1" }), "T2");
  assert.equal(h.leadAdAt({ status: "completed", created_at: "T1", converted_at: "T3" }), "T3");
  assert.equal(h.leadAdAt({ status: "partial", created_at: "T1", converted_at: "T3" }), "T1");
});

/* An order belongs to the ad clicked BEFORE it, not to the browser's latest click (1 Oct 2026): the Prepaid_receipt
   card listed a 6 Sep order because that buyer tapped the new ad on 30 Sep. */
test("an order keeps the ad it came through when the same browser later clicks another ad", { timeout: 60000 }, async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "asof-"));
  const port = 8937;
  const base = "http://127.0.0.1:" + port;
  const key = "attribution-fixture-only";
  const OLD = "120000000000000001", NEW = "120000000000000002", LEG = "120000000000000003";
  const ad = (adId, name) => ({ adId, ad: name, campaign: "Fixture_Camp", adset: name + "_set", creativeKey: "img:" + adId, spend: 1 });
  // the ad catalog is cached for minutes once built, so the two ads are known before the server first starts
  const seed = new DatabaseSync(path.join(data, "nutriherbs.db"));
  seed.exec("CREATE TABLE IF NOT EXISTS meta_ad_names (name_norm TEXT PRIMARY KEY, name TEXT, payload TEXT, at TEXT)");
  seed.prepare("INSERT INTO meta_ad_names VALUES ('fixture', 'fixture', ?, ?)")
    .run(JSON.stringify([ad(OLD, "Fixture_Old_Ad"), ad(NEW, "Fixture_New_Ad"), ad(LEG, "Fixture_Legacy_Ad")]), new Date().toISOString());
  seed.close();
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root,
    windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key,
      APP_URL: base, SHOPIFY_SYNC: "false", SHOPIFY_ACCESS_TOKEN: "", DOUBLETICK_API_KEY: "",
      OUTREACH_WA_KEY: "", RAZORPAY_KEY_SECRET: "", META_CAPI_TOKEN: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "", db;
  server.stdout.on("data", b => { log += b; });
  server.stderr.on("data", b => { log += b; });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function get(url) {
    const response = await fetch(base + url, { headers: { "X-Admin-Key": key } });
    assert.equal(response.status, 200, url);
    return response.json();
  }
  try {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw new Error("Fixture server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await sleep(100);
    }
    db = new DatabaseSync(path.join(data, "nutriherbs.db"));
    const H = 3600000, now = Date.now(), iso = (ms) => new Date(ms).toISOString();
    const touch = db.prepare(`INSERT INTO touchpoints(session_id,occurred_at,utm_source,utm_medium,utm_campaign,utm_term,utm_content,fbclid,page)
      VALUES(?,?,'ig','paid','Fixture_Camp',?,?,'fixture-click','/ashwagold-10g')`);
    const visit = db.prepare(`INSERT INTO visits(session_id,first_seen,last_seen,page,host,utm_source,utm_medium,utm_campaign,utm_term,utm_content,fbclid,ordered,pageviews,max_step)
      VALUES(?,?,?,'/ashwagold-10g','first.try.nutriherbs.in','ig','paid','Fixture_Camp',?,?,'fixture-click',1,2,4)`);
    const lead = db.prepare(`INSERT INTO leads(session_id,visit_sid,status,order_id,page,product,pack,payment,amount,name,phone,created_at,converted_at,updated_at)
      VALUES(?,?,'completed',?,'/ashwagold-10g','Ashwagold','10','cod',349,?,?,?,?,?)`);
    // returning buyer: ordered through the OLD ad, a day later tapped the NEW ad and did not order again
    touch.run("nh_asof_return", iso(now - 50 * H), "Fixture_Old_Ad_set", OLD);
    touch.run("nh_asof_return", iso(now - 24 * H), "Fixture_New_Ad_set", NEW);
    visit.run("nh_asof_return", iso(now - 50 * H), iso(now - 24 * H), "Fixture_New_Ad_set", NEW);
    lead.run("order:asof_return", "nh_asof_return", "FIXTURE-ASOF-1", "Returning", "9000000001", iso(now - 49 * H), iso(now - 49 * H), iso(now - 49 * H));
    // a real buyer of the NEW ad still counts for it
    touch.run("nh_asof_new", iso(now - 10 * H), "Fixture_New_Ad_set", NEW);
    visit.run("nh_asof_new", iso(now - 10 * H), iso(now - 10 * H), "Fixture_New_Ad_set", NEW);
    lead.run("order:asof_new", "nh_asof_new", "FIXTURE-ASOF-2", "Fresh", "9000000002", iso(now - 9 * H), iso(now - 9 * H), iso(now - 9 * H));
    // an order older than every touch its browser has: no ad is known for it, so it gets none
    touch.run("nh_asof_later", iso(now - 5 * H), "Fixture_New_Ad_set", NEW);
    visit.run("nh_asof_later", iso(now - 5 * H), iso(now - 5 * H), "Fixture_New_Ad_set", NEW);
    lead.run("order:asof_later", "nh_asof_later", "FIXTURE-ASOF-3", "Earlier", "9000000003", iso(now - 30 * H), iso(now - 30 * H), iso(now - 30 * H));
    /* Touches logged before 24 Sep 2026 carry no ad set / ad (and the editorial pages' until 30 Sep): the visit row's
       tags are the ad. A one-touch buyer keeps it — the first cut of this fix read the NULLs as "no ad". */
    const bareTouch = db.prepare(`INSERT INTO touchpoints(session_id,occurred_at,utm_source,utm_medium,utm_campaign,fbclid,page)
      VALUES(?,?,'ig','paid','Fixture_Camp','fixture-click','/ashwagold-10g')`);
    bareTouch.run("nh_asof_legacy", iso(now - 40 * H));
    visit.run("nh_asof_legacy", iso(now - 40 * H), iso(now - 40 * H), "Fixture_Legacy_Ad_set", LEG);
    lead.run("order:asof_legacy", "nh_asof_legacy", "FIXTURE-ASOF-4", "Legacy", "9000000004", iso(now - 39 * H), iso(now - 39 * H), iso(now - 39 * H));
    // ... but once a later tagged click has overwritten the row, the earlier touch's ad is unknown — never the later one
    bareTouch.run("nh_asof_legacy2", iso(now - 40 * H));
    touch.run("nh_asof_legacy2", iso(now - 20 * H), "Fixture_New_Ad_set", NEW);
    visit.run("nh_asof_legacy2", iso(now - 40 * H), iso(now - 20 * H), "Fixture_New_Ad_set", NEW);
    lead.run("order:asof_legacy2", "nh_asof_legacy2", "FIXTURE-ASOF-5", "Legacy2", "9000000005", iso(now - 39 * H), iso(now - 39 * H), iso(now - 39 * H));

    for (const q of ["/api/admin/data", "/api/admin/data?full=1"]) {
      const orders = await get(q);
      const byOrder = Object.fromEntries(orders.rows.map(r => [r.order_id, r]));
      const adOf = (id) => byOrder[id].ad && byOrder[id].ad.id;
      assert.equal(adOf("FIXTURE-ASOF-1"), OLD, q + ": the returning buyer's order stays on the ad it came through");
      assert.equal(adOf("FIXTURE-ASOF-2"), NEW, q + ": a buyer of the new ad counts for it");
      assert.ok(!adOf("FIXTURE-ASOF-3"), q + ": an order before every touch gets no ad");
      assert.equal(adOf("FIXTURE-ASOF-4"), LEG, q + ": a tagless legacy touch keeps the visit row's ad");
      assert.notEqual(adOf("FIXTURE-ASOF-5"), NEW, q + ": a legacy order is not credited to a click made after it");
    }
    const people = await get("/api/admin/ad-people?days=7&page=" + encodeURIComponent("/ashwagold-10g"));
    const phonesOf = (id) => ((people.byAd[id] && people.byAd[id].people) || []).filter(p => p.ordered).map(p => p.phone).sort();
    assert.deepEqual(phonesOf(OLD), ["9000000001"]);
    assert.deepEqual(phonesOf(NEW), ["9000000002"]);
    assert.deepEqual(phonesOf(LEG), ["9000000004"]);
    // OLD's only buyer's browser now points at NEW: the board still counts that one browser for OLD, exactly once
    assert.equal(people.byAd[OLD].visits, 1, "an ad reached only through an earlier touch has its visit");
    // the browser's own row still says what it clicked last — nothing here rewrites tracking data
    assert.equal(db.prepare("SELECT utm_content FROM visits WHERE session_id='nh_asof_return'").get().utm_content, NEW);
  } catch (error) {
    console.error(log.slice(-2200));
    throw error;
  } finally {
    if (db) db.close();
    if (server.exitCode === null) { server.kill(); await once(server, "exit"); }
  }
});
