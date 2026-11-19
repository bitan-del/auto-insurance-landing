/* Trending ads — run in CI. Two scans a week apart go in through the admin import (what the Send to Ferum
   bookmark copies); checks the login guard, US-only, the four sort orders, the tags and the bookmark link. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectCategory, filterAds, facets, markPersonAggregators, personNetworks, markWhatsApp, whatsAppPages } from "../src/server/trends.js";
import { pageRedirect, checkUrl, isPrivateIp, resolveFinal } from "../src/server/final-url.js";

const root = fileURLToPath(new URL("../", import.meta.url));

test("scans sort themselves into categories", () => {
  const k = (query, extra = {}) => (detectCategory({ query, ...extra }) || {}).key || null;
  for (const q of ["car insurance", "\"car insurance\"", "Auto Insurance", "cheap car insurance quotes", "full coverage car insurance", "sr22 insurance", "vehicle insurance", "insurance for my car", "car insurance rates"])
    assert.equal(k(q), "auto-insurance", q);
  for (const q of ["credit card", "best cash back cards", "balance transfer", "0% apr credit card"]) assert.equal(k(q), "credit-cards", q);
  for (const q of ["debt relief", "credit card debt relief", "debt consolidation", "consolidate my loans"]) assert.equal(k(q), "debt-relief", q);
  for (const q of ["car warranty", "extended auto warranty", "vehicle protection plan", "warranty"]) assert.equal(k(q), "auto-warranty", q);
  for (const q of ["roof replacement", "solar panels", "walk-in tub", "replacement windows", "bathroom remodel"]) assert.equal(k(q), "home-improvement", q);
  // search says nothing: the ads decide, but only on a clear majority
  const ads = (t, n) => Array.from({ length: n }, () => ({ copy: [t] }));
  assert.equal(k("best deals", { ads: [...ads("Compare car insurance quotes", 8), ...ads("Hello", 2)] }), "auto-insurance");
  assert.equal(k("best deals", { ads: [...ads("car insurance", 3), ...ads("credit card", 3), ...ads("hi", 4)] }), null, "no clear majority, no guess");
  // last resort: the open tab
  const t = detectCategory({ query: "pizza", ads: ads("Hot pizza", 5), current: "credit-cards" });
  assert.equal(t.key, "credit-cards"); assert.equal(t.how, "tab");
  // a hand pick always wins
  assert.equal(k("car insurance", { picked: "debt-relief" }), "debt-relief");
});

test("sorts and filters on the ad grid", () => {
  const A = (id, o) => ({ id, rank: Number(id), advertiser: "Adv" + id, copy: ["text"], cta: "Get Quote", host: "a.com", media: "image", dup: 1, liveDays: 10, tags: [], verdict: "STEADY",
    scores: { best: 0.5, impressions: 0.5, rising: 0, sustained: 0.5 }, ...o });
  const ads = [A("1", { liveDays: 400, advertiser: "Zeta" }), A("2", { liveDays: 3, dup: 4, tags: ["Scaled"], media: "video", copy: ["Save $900 a year"] }),
    A("3", { liveDays: null, verdict: "WORKING", cta: "Learn More", copy: ["Are you overpaying?"] }), A("4", { liveDays: 95, host: "b.com", scores: { best: 0.9, impressions: 0.9, rising: 0.3, sustained: 1 } })];
  const ids = (p) => filterAds(ads, p).list.map((a) => a.id);
  assert.deepEqual(ids({ sort: "longest" }), ["1", "4", "2", "3"], "longest first, unknown start last");
  assert.deepEqual(ids({ sort: "newest" }), ["2", "4", "1", "3"]);
  assert.deepEqual(ids({ sort: "copies" })[0], "2");
  assert.deepEqual(ids({ sort: "rising" }), ["4"], "rising shows only climbers");
  assert.deepEqual(ids({ age: "90" }), ["4", "1"]);
  assert.deepEqual(ids({ age: "new" }), ["2"]);
  assert.deepEqual(ids({ media: "video" }), ["2"]);
  assert.deepEqual(ids({ verdict: "working" }), ["3"], "verdict is case-insensitive");
  assert.deepEqual(ids({ copies: "3" }), ["2"]);
  assert.deepEqual(ids({ tag: "Scaled" }), ["2"]);
  assert.deepEqual(ids({ cta: "Learn More" }), ["3"]);
  assert.deepEqual(ids({ host: "b.com" }), ["4"]);
  assert.deepEqual(ids({ advertiser: "Zeta" }), ["1"]);
  assert.deepEqual(ids({ money: "1" }), ["2"]);
  assert.deepEqual(ids({ question: "1" }), ["3"]);
  assert.deepEqual(ids({ q: "save $900" }), ["2"], "search needs every word");
  assert.deepEqual(ids({ sort: "nonsense", media: "gif" }).length, 4, "unknown values are ignored");
  assert.deepEqual(ids({ sort: "longest", media: "image", age: "30" }), ["1", "4"], "filters combine");
  const f = facets(ads);
  assert.equal(f.longest, 400); assert.deepEqual(f.ctas[0], ["Get Quote", 3]); assert.ok(f.ages.find((x) => x[0] === "90")[1] === 2);
});

test("trending ads: ingest, rankings, tags, auth", { timeout: 90000 }, async () => {
  const scratch = path.resolve(root, "..", "attribution-tests");
  fs.mkdirSync(scratch, { recursive: true });
  const data = fs.mkdtempSync(path.join(scratch, "trends-"));
  const port = 8947, base = "http://127.0.0.1:" + port, key = "trends-fixture-only";
  const server = spawn(process.execPath, ["src/server/server.js"], {
    cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, ADMIN_USER: "admin", ADMIN_PASS: key, APP_URL: base,
      META_CAPI_TOKEN: "", LITESTREAM_BUCKET: "", TRENDS_AUTO_RESOLVE: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = ""; server.stdout.on("data", (b) => { log += b; }); server.stderr.on("data", (b) => { log += b; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const admin = { "X-Admin-Key": key };
  try {
    for (let i = 0; i < 150; i++) {
      if (server.exitCode !== null) throw new Error("server exited: " + log.slice(-1500));
      try { if ((await fetch(base + "/admin/login")).status === 200) break; } catch {}
      await sleep(100);
    }
    const N = (id) => String(1000000000 + id.charCodeAt(0));          // Ad Library IDs are numbers
    const ad = (id, extra = {}) => ({ id: N(id), advertiser: "Brand " + id, start: "1 Sep 2026", dup: 1, media: "image", cta: "Get Quote", copy: ["Compare rates in minutes"], ...extra });
    const ingest = (at, ads, extra = {}, h = { "X-Admin-Key": key }) => fetch(base + "/api/admin/trends/import", { method: "POST",
      headers: { "Content-Type": "application/json", ...h }, body: JSON.stringify({ v: 1, query: "auto insurance", country: "US", at, ads, ...extra }) });
    assert.equal((await ingest("2026-11-01T06:00:00Z", [ad("A")], {}, {})).status, 401, "admin login required");
    assert.equal((await (await ingest("2026-11-01T06:00:00Z", [ad("A")], { country: "GB" })).json()).ok, false, "US only");
    assert.equal((await (await ingest("2026-11-01T06:00:00Z", [ad("A")], { query: "pizza" })).json()).ok, false, "unknown search needs a category");
    // the user's case: a "car insurance" search goes to Auto insurance on its own, and says why
    const auto = await (await ingest("2026-10-01T06:00:00Z", [ad("Z")], { query: "car insurance" })).json();
    assert.equal(auto.ok, true); assert.equal(auto.cat, "auto-insurance"); assert.equal(auto.how, "search"); assert.ok(/car insurance/.test(auto.reason));
    // week 1: A leads, C is near the bottom
    const w1 = ["A", "B", "D", "E", "F", "G", "H", "I", "J", "C"].map((id, i) => ({ ...ad(id), rank: i + 1 }));
    assert.equal((await (await ingest("2026-11-01T06:00:00Z", w1)).json()).ok, true);
    // week 2: C jumps to #2 as a scaled video; K is new at #3
    const w2 = ["A", "C", "K", "B", "D", "E", "F", "G", "H", "I"].map((id, i) => ({ ...ad(id, id === "C" ? { media: "video", dup: 4, start: "1 Nov 2026" } : {}), rank: i + 1 }));
    assert.equal((await (await ingest("2026-11-08T06:00:00Z", w2)).json()).ok, true);

    const get = async (q) => (await fetch(base + "/api/admin/trends?cat=auto-insurance" + q, { headers: admin })).json();
    let d = await get("&sort=impressions");
    assert.equal(d.latest.n, 10); assert.equal(d.history.days, 2);
    const L = (a) => String.fromCharCode(Number(a.id) - 1000000000);
    assert.deepEqual(d.ads.slice(0, 3).map(L), ["A", "C", "K"]);
    // every card carries its verdict and its position in each scan, for the chart
    const C = d.ads.find((x) => L(x) === "C");
    assert.deepEqual(C.trail.map((t) => t.r), [10, 2], "position chart: #10 then #2");
    assert.equal(C.verdict, "GAINING", "#10 -> #2 across two scans a week apart");
    assert.ok(Array.isArray(C.evidence) && C.evidence.length > 0);
    // the API applies the same filters and returns the dropdown counts
    const lf = await get("&sort=longest&media=video&limit=12");
    assert.ok(lf.ads.every((x) => x.media === "video") && lf.facets && lf.total === 10 && lf.matching === lf.ads.length);
    d = await get("&sort=rising");
    assert.equal(L(d.ads[0]), "C", "#10 -> #2 is the biggest climb");
    assert.ok(d.ads.some((a) => L(a) === "K"), "a new entrant in the top 40% rises from zero");
    assert.ok(d.ads.some((a) => L(a) === "C" && a.tags.includes("Rising") && a.tags.includes("Scaled")));
    assert.ok(!d.ads.some((a) => L(a) === "B"), "ads outside the top 40% never count as rising");
    d = await get("&media=video");
    assert.deepEqual(d.ads.map(L), ["C"]);
    d = await get("");
    assert.ok(d.ads.find((a) => L(a) === "A").tags.includes("Long-running"), "live since 1 Sep");
    assert.ok(d.strategy && d.strategy.ctas[0][0] === "Get Quote");
    assert.ok(/^javascript:/.test(d.bookmarklet) && d.categories[0].url.includes("ads/library"), "bookmark + Ad Library links");
    assert.equal((await fetch(base + "/api/admin/trends")).status, 401);
    const page = await fetch(base + "/admin/trends", { redirect: "manual" });
    assert.equal(page.status, 302);
  } finally { server.kill(); }
});

test("person-named aggregator pages are found and grouped by operator", () => {
  const ad = (advertiser, host, copy = "") => ({ advertiser, host, copy: [copy], rank: 1, scores: { best: 1 }, tags: [] });
  const ads = markPersonAggregators([
    ad("Amanda Dawson", "affordablequotesusa.com", "Smart drivers found a little-known website"),
    ad("Amanda Dawson", "auto.transparentrate.com"), ad("Steve Johnson", "cars.transparentrate.com"),
    ad("Alisha Nicholson", "affordablequotesusa.com"), ad("Michael Miller", "clk.celatrack.com"), ad("Ryan Whitmore", "autoratesnow.com"),
    // not personas: brands, partnerships, agents, own-name sites, public figures, businesses that look like names
    ad("GEICO", "geico.com"), ad("GEICO with Tommy Guarino", "geico.com"), ad("Amy Wakem - State Farm Insurance Agent", "amywakem.com"),
    ad("Jose Jimenez", "insuredbyjose.com"), ad("Dave Ramsey", "ramseysolutions.com"), ad("Dave Ramsey", "ter.li"),
    ad("Compensation Accident Assist", "getyourvehiclereplacedforfree.com"), ad("Linda Smith", "statefarm.com"), ad("Realmelaninking", "financewyze.com"),
  ]);
  const flagged = [...new Set(ads.filter((a) => a.persona).map((a) => a.advertiser))].sort();
  assert.deepEqual(flagged, ["Alisha Nicholson", "Amanda Dawson", "Michael Miller", "Ryan Whitmore", "Steve Johnson"]);
  const nets = personNetworks(ads);
  assert.deepEqual(nets[0].sites, ["affordablequotesusa.com", "transparentrate.com"]);   // joined through Amanda Dawson
  assert.deepEqual(nets[0].pages.map((p) => p[0]).sort(), ["Alisha Nicholson", "Amanda Dawson", "Steve Johnson"]);
  assert.ok(ads.find((a) => a.advertiser === "Michael Miller").persona.reasons.some((r) => /click tracker/.test(r)));
  assert.ok(ads[0].persona.reasons.some((r) => /little-known/.test(r)));
  assert.equal(filterAds(ads, { persona: "1" }).list.length, 6);
  assert.equal(facets(ads).personaPages, 5);
});

test("WhatsApp ads are found and final sites filter", async () => {
  const sc = { scores: { best: 0.5, impressions: 0.5, rising: 0, sustained: 0 } };
  const ads = markWhatsApp([
    { ...sc, rank: 1, id: "1", advertiser: "Quote Pro", cta: "Send WhatsApp message", host: "api.whatsapp.com", url: "https://api.whatsapp.com/send?phone=15551234567", copy: ["Hi"] },
    { ...sc, rank: 2, id: "2", advertiser: "Old Scan Page", cta: "", host: "", copy: ["Save now", "Send WhatsApp message"] },
    { ...sc, rank: 3, id: "3", advertiser: "Web Page", cta: "Learn More", host: "trk.example.com", copy: ["x"], final: { host: "policyable.com" } },
    { ...sc, rank: 4, id: "4", advertiser: "Wa Me", cta: "", host: "wa.me", url: "https://wa.me/447700900123", copy: ["y"] },
  ]);
  assert.deepEqual(ads.map((a) => a.wa), [true, true, false, true]);
  assert.equal(ads[1].cta, "Send WhatsApp message"); assert.deepEqual(ads[1].copy, ["Save now"], "button moved out of the copy");
  assert.equal(ads[0].waPhone, "15551234567"); assert.equal(ads[3].waPhone, "447700900123");
  assert.deepEqual(filterAds(ads, { wa: "1" }).list.map((a) => a.id).sort(), ["1", "2", "4"]);
  assert.deepEqual(filterAds(ads, { final: "policyable.com" }).list.map((a) => a.id), ["3"]);
  assert.deepEqual(filterAds(ads, { final: "WhatsApp chat" }).list.map((a) => a.id).sort(), ["1", "2", "4"]);
  const f = facets(ads); assert.equal(f.was, 3); assert.equal(f.waPages, 3); assert.equal(f.unchecked, 0);
  assert.deepEqual(whatsAppPages(ads).find((g) => g.page === "Quote Pro").phones, ["15551234567"]);
  // redirect pages
  assert.equal(pageRedirect('<meta http-equiv="refresh" content="0; url=https://b.com/x?a=1&amp;b=2">'), "https://b.com/x?a=1&b=2");
  assert.equal(pageRedirect('<html><script>window.location.href="https:\\/\\/c.com\\/p"</script></html>'), "https://c.com/p");
  assert.equal(pageRedirect("<html><body>" + "Real landing page text. ".repeat(40) + '<script>if(x)location.href="https://d.com"</script></body></html>'), null, "real pages are not followed");
  // never reaches private addresses
  assert.equal(checkUrl("http://127.0.0.1/"), null); assert.equal(checkUrl("http://localhost/"), null); assert.equal(checkUrl("https://a.com:8080/"), null);
  assert.equal(checkUrl("ftp://a.com/"), null); assert.ok(checkUrl("https://a.com/x"));
  for (const ip of ["10.1.2.3", "192.168.0.1", "172.20.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1", "100.64.0.1"]) assert.ok(isPrivateIp(ip), ip);
  assert.equal(isPrivateIp("8.8.8.8"), false);
  assert.match((await resolveFinal("http://10.0.0.1/")).err, /public/);
});

test("final page: offer links, carriers, networks and call numbers are read", async () => {
  const { analyzePage } = await import("../src/server/final-url.js");
  const html = `<title>Top 5 Car Insurance Deals</title>
    <a href="/privacy">Privacy</a><a href="https://www.facebook.com/x">fb</a>
    <a href="https://trk.offers.net/c?o=12&amp;s1=ab">Get Quote</a><img alt="Progressive logo" src="/l/progressive.png">
    <a href="https://www.libertymutual.com/auto?src=aff"><img alt="Liberty Mutual"></a>
    <a href="https://compare.com/?aff=1">See rates</a><a href="tel:+1 (800) 555-0100">Call</a>
    <script src="https://cdn.trustedform.com/trustedform.js"></script><script src="https://insurance.mediaalpha.com/js/serve.js"></script>`;
  const p = analyzePage(html, new URL("https://bestquotes.example/lp"));
  assert.equal(p.title, "Top 5 Car Insurance Deals");
  assert.deepEqual(p.links.map((l) => l.host), ["trk.offers.net", "libertymutual.com", "compare.com"], "only links leaving the site, no social");
  assert.equal(p.links[0].url, "https://trk.offers.net/c?o=12&s1=ab");
  assert.deepEqual(p.brands.sort(), ["Compare.com", "Liberty Mutual", "Progressive"]);
  assert.ok(p.networks.some((n) => /MediaAlpha/.test(n)) && p.networks.some((n) => /TrustedForm/.test(n)));
  assert.deepEqual(p.phones, ["+18005550100"]);
  const own = analyzePage('<a href="https://www.progressive.com/x">Progressive</a>', new URL("https://www.progressive.com/"));
  assert.deepEqual(own.brands, [], "a carrier naming itself is not a partner");
});

test("lead source: WhatsApp vs Meta ads vs other", async () => {
  const { classifySource, sourceFor } = await import("../src/server/lead-source.js");
  assert.equal(classifySource({ utm_source: "whatsapp" }), "whatsapp");
  assert.equal(classifySource({ utm_source: "WA" }), "whatsapp");
  assert.equal(classifySource({ detail: "whatsapp" }), "whatsapp");
  assert.equal(classifySource({ page: "https://smartratefind.com/your-quotes?x=1" }), "whatsapp");
  assert.equal(classifySource({ referrer: "https://wa.me/" }), "whatsapp");
  assert.equal(classifySource({ utm_source: "whatsapp", fbclid: "abc" }), "whatsapp", "explicit WhatsApp tag wins");
  assert.equal(classifySource({ fbclid: "IwAR123" }), "meta");
  assert.equal(classifySource({ fbc: "fb.1.1700000000000.IwAR123" }), "meta");
  assert.equal(classifySource({ utm_source: "facebook" }), "meta");
  assert.equal(classifySource({ utm_source: "ig" }), "meta");
  assert.equal(classifySource({ referrer: "https://www.facebook.com/" }), "other", "organic social without an ad click is not an ad");
  assert.equal(classifySource({ utm_source: "google" }), "other");
  assert.equal(classifySource({}), "other");
  // first touch from the visit fills in what the row lacks; the page address is read too
  const fake = { prepare: () => ({ get: (sid) => (sid === "s1" ? { utm_source: "", fbclid: "IwAR9", referrer: "", page: "/auto-insurance" } : undefined) }) };
  assert.equal(sourceFor(fake, { session_id: "s1" }), "meta");
  assert.equal(sourceFor(fake, { session_id: "s2", page: "https://smartratefind.com/auto-insurance?utm_source=whatsapp" }), "whatsapp");
  assert.equal(sourceFor(fake, { session_id: "s2" }), "other");
});
