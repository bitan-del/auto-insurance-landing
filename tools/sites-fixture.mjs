/* Regression fixture for the Connected sites registry (Admin -> Settings -> Connected sites).
   Run from the repo root:   node tools/sites-fixture.mjs
   Exits non-zero on any failure. Boots src/server/server.js on port 8931 against a THROWAWAY
   temp DATA_DIR, so it never touches src/data/nutriherbs.db or anything in production.

   Boots server.js against a THROWAWAY DATA_DIR (never the dev DB) and drives it over HTTP,
   because the things that can break here are request-shaped: CORS decisions, which site an
   Origin resolves to, what page key a visit gets, and whether a secret leaks.

   The single most important assertion is SAME-ORIGIN ISOLATION: our own landing pages POST to
   /api/track too, and if they ever resolved to a registered site, every landing page's page
   key would gain a namespace and every per-page number on the dashboard would move. */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PORT = 8931;
const APP = "http://127.0.0.1:" + PORT;
const KEY = "fixture-pass";
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "nh-sites-"));
const APP_HOST = "first.try.nutriherbs.in";

let pass = 0, fail = 0;
const ok = (cond, name, detail) => {
  if (cond) { pass++; console.log("  \x1b[32mPASS\x1b[0m " + name); }
  else { fail++; console.log("  \x1b[31mFAIL\x1b[0m " + name + (detail ? "  -> " + detail : "")); }
};
const eq = (got, want, name) => ok(got === want, name, "got " + JSON.stringify(got) + ", want " + JSON.stringify(want));

const srv = spawn(process.execPath, ["src/server/server.js"], {
  env: {
    ...process.env, PORT: String(PORT), DATA_DIR: DATA,
    ADMIN_USER: "admin", ADMIN_PASS: KEY,
    // app_url decides which Origin counts as "our own pages" — pin it so the test is
    // independent of whatever is in the dev DB
    APP_URL: "https://" + APP_HOST,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
srv.stdout.on("data", (d) => { log += d; });
srv.stderr.on("data", (d) => { log += d; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(APP + "/api/health"); if (r.status < 500) return true; } catch {}
    try { const r = await fetch(APP + "/"); if (r.status) return true; } catch {}
    await sleep(150);
  }
  return false;
}

const admin = (p, init = {}) => fetch(APP + p, { ...init, headers: { "X-Admin-Key": KEY, "Content-Type": "application/json", ...(init.headers || {}) } });
/* /api/admin/analytics caches per query string for 20s. Every read here appends a unique
   param so each assertion sees freshly computed numbers instead of a payload from an earlier
   step (which would let a "this did not change" assertion pass for the wrong reason). */
let _bust = 0;
const analytics = (qs) => admin("/api/admin/analytics?" + qs + "&_fresh=" + (++_bust)).then((r) => r.json());
const track = (origin, body) => fetch(APP + "/api/track", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
  body: JSON.stringify(body),
});

try {
  if (!(await waitUp())) throw new Error("server never came up:\n" + log);
  console.log("server up on " + PORT + " (data: " + DATA + ")\n");

  /* ---------- 1. seed + CRUD ---------- */
  console.log("1. registry CRUD");
  let r = await admin("/api/admin/sites");
  let j = await r.json();
  const seeded = (j.sites || []).find((s) => s.key === "storefront");
  ok(!!seeded, "storefront row is seeded on first boot");
  eq(seeded && seeded.domain, "nutriherbs.in", "seeded storefront domain");
  eq(seeded && seeded.namespace, "main", "storefront keeps the legacy 'main' namespace");
  eq(seeded && seeded.meta_pixel, "", "seeded storefront has NO pixel (zero behaviour change on deploy)");
  ok(seeded && seeded.stamp_cart === true, "seeded storefront keeps cart stamping on");

  r = await admin("/api/admin/sites", { method: "POST", body: JSON.stringify({
    key: "brandb", label: "Brand Two", domain: "https://Brand-Two.com/collections/all",
    aliases: "brandtwo.in, *.brandtwo-staging.com",
    meta_pixel: "998877665544", capi_token: "SECRET_CAPI_TOKEN_VALUE", ga4_id: "g-abc123xyz",
    gads_id: "aw-55554444", gads_label: "AbCd_1234", currency: "inr",
    purchase_url: "/thank_you, /orders/", purchase_ref_sel: ".order-number",
    sel_atc: ".add-to-cart", sel_checkout: "#checkout",
    custom_head: "<script>window.__brandb=1</scr" + "ipt>",
  }) });
  j = await r.json();
  ok(r.ok && j.ok, "create a second site", JSON.stringify(j));
  eq(j.tag, "https://" + APP_HOST + "/js/track.js?s=brandb", "tag URL is returned for the copy button");

  r = await admin("/api/admin/sites"); j = await r.json();
  const b = (j.sites || []).find((s) => s.key === "brandb");
  eq(b && b.domain, "brand-two.com", "a pasted URL is normalised to a bare host");
  eq(b && b.ga4_id, "G-ABC123XYZ", "GA4 id is upper-cased");
  eq(b && b.gads_id, "AW-55554444", "Ads id is upper-cased");
  ok(b && b.capiTokenPresent === true, "CAPI token is recorded as present");
  ok(!JSON.stringify(j).includes("SECRET_CAPI_TOKEN_VALUE"), "CAPI TOKEN NEVER LEAVES THE SERVER in the admin payload");

  // duplicate domain must be refused, or site resolution becomes order-dependent
  r = await admin("/api/admin/sites", { method: "POST", body: JSON.stringify({ key: "clashy", domain: "www.brand-two.com" }) });
  eq(r.status, 409, "a domain already covered by another site is refused");
  r = await admin("/api/admin/sites", { method: "POST", body: JSON.stringify({ key: "main", domain: "x.com" }) });
  eq(r.status, 400, "reserved key 'main' is refused");
  r = await admin("/api/admin/sites", { method: "POST", body: JSON.stringify({ key: "nodots", domain: "localhost" }) });
  eq(r.status, 400, "a domain with no dot is refused");

  // editing without resending the token must KEEP it
  r = await admin("/api/admin/sites", { method: "POST", body: JSON.stringify({ key: "brandb", domain: "brand-two.com", meta_pixel: "111222333444" }) });
  j = await (await admin("/api/admin/sites")).json();
  const b2 = j.sites.find((s) => s.key === "brandb");
  eq(b2.meta_pixel, "111222333444", "pixel id updates");
  ok(b2.capiTokenPresent, "a blank token field keeps the stored token instead of wiping it");
  eq(b2.gads_label, "AbCd_1234", "untouched fields survive a partial edit");

  /* ---------- 2. CORS ---------- */
  console.log("\n2. cross-domain permission");
  const pre = (origin) => fetch(APP + "/api/track", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" } });
  let p = await pre("https://brand-two.com");
  eq(p.headers.get("access-control-allow-origin"), "https://brand-two.com", "registered domain is allowed");
  p = await pre("https://www.brand-two.com");
  eq(p.headers.get("access-control-allow-origin"), "https://www.brand-two.com", "www of a registered domain is allowed");
  p = await pre("https://shop.brandtwo-staging.com");
  eq(p.headers.get("access-control-allow-origin"), "https://shop.brandtwo-staging.com", "wildcard alias subdomain is allowed");
  p = await pre("https://nutriherbs.in");
  eq(p.headers.get("access-control-allow-origin"), "https://nutriherbs.in", "the live storefront is allowed");
  p = await pre("https://some-random-scraper.example");
  eq(p.headers.get("access-control-allow-origin"), null, "an unregistered domain is NOT allowed");

  /* ---------- 3. site resolution + page keys ---------- */
  console.log("\n3. which property is a ping from");
  await track("https://brand-two.com", { sessionId: "fx_b1", event: "pageview", page: "/cart", ua: "Mozilla/5.0 (iPhone)" });
  await track("https://nutriherbs.in", { sessionId: "fx_s1", event: "pageview", page: "/products/shilajit", site: "storefront", ua: "Mozilla/5.0 (Android)" });
  // our OWN pages: same-origin POST. This is the regression that would silently move every number.
  await track("https://" + APP_HOST, { sessionId: "fx_own1", event: "pageview", page: "/ohyes-tablets", ua: "Mozilla/5.0" });
  await track("", { sessionId: "fx_own2", event: "pageview", page: "/light", ua: "Mozilla/5.0" });
  // a payload that LIES about its site key
  await track("https://brand-two.com", { sessionId: "fx_liar", event: "pageview", page: "/x", site: "storefront", ua: "Mozilla/5.0" });
  // an unregistered domain must not be able to inject visits at all
  const strayRes = await track("https://some-random-scraper.example", { sessionId: "fx_stray", event: "pageview", page: "/junk", ua: "Mozilla/5.0" });
  const strayJson = await strayRes.json();
  eq(strayJson.ignored, "origin not registered", "a stray copy of the tag on an unknown domain is dropped");
  await sleep(400);

  const vis = await (await admin("/api/admin/visitors?days=1")).json().catch(() => ({}));
  const rows = vis.visitors || vis.rows || [];
  const bySid = (sid) => rows.find((v) => (v.session_id || v.sid) === sid);
  // fall back to the analytics page list if the visitors shape differs
  const an = await analytics("days=1");
  const paths = (an.pages || []).map((x) => x.path);
  ok(paths.includes("brandb:/cart"), "a connected site's visit is namespaced: brandb:/cart", JSON.stringify(paths));
  ok(paths.includes("main:/products/shilajit"), "the storefront still writes main:<path>", JSON.stringify(paths));
  ok(paths.includes("/ohyes-tablets"), "OUR OWN page keeps a BARE path (no namespace)", JSON.stringify(paths));
  ok(!paths.some((x) => x.startsWith("brandb:") && x.includes("ohyes")), "our own pages never get a site namespace");
  ok(paths.includes("brandb:/x"), "a payload claiming another site key is overridden by the Origin", JSON.stringify(paths));
  ok(!paths.includes("main:/x"), "the lying payload did NOT land in the storefront's namespace");
  ok(!paths.some((x) => x.includes("junk")), "the stray domain's visit was never recorded");

  // roll-ups + grouping
  const rollups = (an.pages || []).filter((x) => String(x.path).endsWith(":*")).map((x) => x.path);
  ok(rollups.includes("main:*"), "main:* roll-up still exists (saved selections keep resolving)", JSON.stringify(rollups));
  ok(rollups.includes("brandb:*"), "the new site gets its own all-pages roll-up", JSON.stringify(rollups));
  const bLabel = (an.pages || []).find((x) => x.path === "brandb:/cart");
  eq(bLabel && bLabel.label, "brand-two.com/cart", "page label uses the registered domain");
  eq(bLabel && bLabel.site, "brandb", "page rows carry their namespace for grouping");
  eq(an.siteDomains && an.siteDomains.brandb, "brand-two.com", "payload ships namespace -> domain for the admin JS");

  /* ---------- 3b. a colon in one of OUR paths is not a namespace ---------- */
  console.log("\n3b. page keys that merely contain a colon");
  await track("", { sessionId: "fx_colon", event: "pageview", page: "/promo:summer", ua: "Mozilla/5.0" });
  await sleep(300);
  const anC = await analytics("days=1");
  const colon = (anC.pages || []).find((x) => x.path === "/promo:summer");
  ok(!!colon, "a landing path containing a colon is still a bare page key", JSON.stringify((anC.pages || []).map((x) => x.path)));
  eq(colon && colon.site, "landing", "…and is grouped as a landing page, not as a site namespace");
  eq(colon && colon.label, "/promo:summer", "…and is labelled as itself, not as a domain");

  /* ---------- 4. page filter ---------- */
  console.log("\n4. page filter scoping");
  const scoped = async (page) => (await analytics("days=1&page=" + encodeURIComponent(page)));
  const all = await scoped("all");
  const onlyB = await scoped("brandb:*");
  const onlyOne = await scoped("brandb:/cart");
  const onlyMain = await scoped("main:*");
  ok((all.totals.visitors || 0) >= 4, "unfiltered sees every property", String(all.totals.visitors));
  eq(onlyB.totals.visitors, 2, "brandb:* scopes to that domain's 2 visits");
  eq(onlyOne.totals.visitors, 1, "an exact page key scopes to 1 visit");
  eq(onlyMain.totals.visitors, 1, "main:* still scopes to the storefront alone");

  /* ---------- 5. conversions ---------- */
  console.log("\n5. purchase events");
  const purchase = () => track("https://brand-two.com", {
    sessionId: "fx_b1", event: "purchase", page: "/thank_you", value: 1499,
    order_ref: "SO-1001", event_id: "evt-1", currency: "INR", ua: "Mozilla/5.0",
  });
  await purchase(); await sleep(250);
  await purchase(); await purchase(); await sleep(350);   // a refreshed receipt + a second tab
  j = await (await admin("/api/admin/sites")).json();
  const bb = j.sites.find((s) => s.key === "brandb");
  eq(bb.events7d.purchase && bb.events7d.purchase.n, 1, "purchase is recorded ONCE per order ref, not once per page view");
  eq(bb.events7d.purchase && bb.events7d.purchase.total, 1499, "purchase value is captured");
  // a different order on the same site DOES count
  await track("https://brand-two.com", { sessionId: "fx_b1", event: "purchase", page: "/thank_you", value: 500, order_ref: "SO-1002", ua: "Mozilla/5.0" });
  await sleep(300);
  j = await (await admin("/api/admin/sites")).json();
  eq(j.sites.find((s) => s.key === "brandb").events7d.purchase.n, 2, "a genuinely different order still counts");

  // the accounting model must be untouched: no lead row, no headline order
  const an2 = await analytics("days=1");
  eq(an2.totals.orders, 0, "a connected site's purchase does NOT enter the headline order count");
  eq(an2.totals.revenue, 0, "…nor the headline revenue");
  const ordersList = await (await admin("/api/admin/orders?days=1")).json().catch(() => ({ orders: [] }));
  ok(!JSON.stringify(ordersList).includes("SO-1001"), "…nor the orders table / Shopify sync queue");

  /* ---------- 6. the served tag ---------- */
  console.log("\n6. the tracker script");
  let t = await fetch(APP + "/js/track.js?s=brandb");
  let src = await t.text();
  eq(t.status, 200, "/js/track.js?s=<key> serves");
  ok(src.includes('"pixel":"111222333444"'), "it carries that site's own pixel id");
  ok(src.includes('"ga4":"G-ABC123XYZ"'), "…its GA4 id");
  ok(src.includes('"gads":"AW-55554444"'), "…its Ads conversion id");
  ok(src.includes("__brandb"), "…its custom snippet");
  ok(!src.includes("SECRET_CAPI_TOKEN_VALUE"), "THE CAPI TOKEN IS NEVER IN THE BROWSER SCRIPT");
  ok(!/<\/script>/.test(src), "a custom snippet cannot break out of a <script> tag");
  eq(t.headers.get("cache-control"), "public, max-age=300", "a ?s= keyed script is safe for a shared cache");

  // the tag already live in the Shopify theme: no query string at all
  t = await fetch(APP + "/js/site-track.js");
  src = await t.text();
  eq(t.status, 200, "the legacy /js/site-track.js URL still serves");
  ok(src.includes('"key":"storefront"'), "…and defaults to the storefront config");
  ok(/private/.test(t.headers.get("cache-control") || ""), "an unkeyed script is never shared-cached", t.headers.get("cache-control"));
  ok((t.headers.get("vary") || "").includes("Origin"), "…and varies on Origin/Referer");

  // resolution by Referer, for a tag pasted without ?s=
  t = await fetch(APP + "/js/track.js", { headers: { Referer: "https://www.brand-two.com/cart" } });
  src = await t.text();
  ok(src.includes('"key":"brandb"'), "a tag with no ?s= resolves by Referer");

  // turned off -> inert, not a 404
  await admin("/api/admin/sites", { method: "POST", body: JSON.stringify({ key: "brandb", domain: "brand-two.com", enabled: false }) });
  t = await fetch(APP + "/js/track.js?s=brandb");
  src = await t.text();
  eq(t.status, 200, "a turned-off site still serves 200 (no console 404 on their pages)");
  ok(src.includes("is turned off"), "…but the script is inert");
  ok(!src.includes("111222333444"), "…and no longer ships the pixel");
  // and a disabled site loses cross-domain permission
  p = await pre("https://brand-two.com");
  eq(p.headers.get("access-control-allow-origin"), null, "a turned-off site is no longer an allowed origin");
  await admin("/api/admin/sites", { method: "POST", body: JSON.stringify({ key: "brandb", domain: "brand-two.com", enabled: true }) });

  /* ---------- 7. delete keeps history ---------- */
  console.log("\n7. removal");
  r = await admin("/api/admin/sites?key=brandb", { method: "DELETE" });
  ok(r.ok, "delete succeeds");
  const an3 = await analytics("days=1");
  ok((an3.pages || []).some((x) => x.path === "brandb:/cart"), "visits already recorded keep their page keys after removal");
  p = await pre("https://brand-two.com");
  eq(p.headers.get("access-control-allow-origin"), null, "a removed domain stops being allowed");

  console.log("\n" + "=".repeat(58));
  console.log(pass + " passed, " + fail + " failed");
  if (fail) { console.log("\n--- server log tail ---\n" + log.slice(-3000)); }
} catch (e) {
  console.error("HARNESS ERROR:", e.message);
  console.error(log.slice(-3000));
  fail++;
} finally {
  srv.kill("SIGKILL");
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
}
