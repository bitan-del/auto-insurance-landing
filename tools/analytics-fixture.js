#!/usr/bin/env node
/* =============================================================================
 * MAKE THE VOLUME FIXTURE ABLE TO FAIL
 *
 * tools/analytics-golden.sh compares /api/admin/analytics byte-for-byte before and
 * after a change. That is only as strong as the data underneath it, and the 60k-lead
 * / 68k-visit seed was built to test MEMORY at scale, not correctness: every column
 * the analytics counters group by holds exactly one value.
 *
 *   device   mobile x68000        os        (empty)      referrer  '' x68000
 *   ip_type  mobile x68000        brand     (empty)      site      null x68000
 *   name     '' x68000            wa_clicks 0 x68000     country   IN x68000
 *   first_seen == last_seen on every row
 *
 * A GROUP BY over that is indistinguishable from a broken GROUP BY, and the tally
 * tie-break, the slice(0,10)/slice(0,12) cutoffs, the storefront page namespace, the
 * embedded-/order roll-up and the visit-duration sum are all unreachable. "ALL
 * IDENTICAL" on that fixture proves close to nothing. Measured: reversing the tally
 * tie-break passes on the raw seed and fails 12+ queries once this has run.
 *
 * So this fills those columns in, choosing counts so the HARD cases are live:
 *   - device / ip_type   two values with EXACTLY equal counts -> the tally tie-break
 *   - os                 12 distinct, #10 and #11 tied -> slice(0,10) must pick one
 *   - brand              14 distinct, #12 and #13 tied -> slice(0,12) must pick one
 *   - geo_country        includes "British Indian Ocean Territory", which the intl
 *                        test /india|^in$/i matches on a SUBSTRING and therefore
 *                        counts as domestic. Locking that quirk in is the point.
 *   - referrer + utm     rows with no utm_source fall through to host(referrer)
 *   - site=storefront    makes the page key "main:<path>", so page=main:* is live
 *   - page=/order        framed by one of our pages, so visitPagePath's embed
 *                        roll-up fires -- the branch a SQL rewrite is most likely to
 *                        get wrong, and zero rows exercised it before
 *   - first_seen         pulled back on 1 row in 17, so the last_seen-based 10k cap
 *                        and the first_seen window filter stop selecting the same
 *                        rows. In production they diverge constantly (a visitor who
 *                        landed weeks ago and came back today is loaded by last_seen
 *                        then excluded by first_seen) and the previous-period deltas
 *                        depend on that; with the two equal, inRange came out as the
 *                        entire capped set for every window of 14 days or more.
 *
 * Everything is derived from rowid, never from a clock or a random number, so a
 * re-run reproduces the identical fixture and a golden baseline stays meaningful.
 *
 * ⚠️ REWRITES THE visits TABLE IN PLACE. Point it at a scratch copy, never at
 * anything you care about. Take the copy with VACUUM INTO rather than cp -- the
 * seed carries a -wal, and copying the .db alone can silently drop commits.
 *
 *   node -e 'const{DatabaseSync}=require("node:sqlite");
 *            new DatabaseSync(SRC,{readOnly:true}).exec("VACUUM INTO \x27DST\x27")'
 *   node tools/analytics-fixture.js DST
 *   DATA_DIR=$(dirname DST) PORT=4598 node src/server/server.js &
 *   ./tools/analytics-golden.sh capture baseline
 * =============================================================================
 */
const { DatabaseSync } = require("node:sqlite");

const target = process.argv[2];
const force = process.argv.includes("--force");
if (!target) {
  console.error("usage: node tools/analytics-fixture.js <path-to-scratch-db> [--force]");
  process.exit(2);
}
const db = new DatabaseSync(target);

/* ⚠️ THIS IS A ONE-SHOT TRANSFORM ON A PRISTINE SNAPSHOT, NOT AN IDEMPOTENT MIGRATION.
   The timestamp rewrite reads first_seen and writes a shifted first_seen, so a second
   run shifts the already-shifted value again: returning visitors slide another 3-42
   days back, last_seen slides with them, and the fixture silently stops matching the
   golden baseline captured against it. Every other column IS stable across a re-run,
   which is exactly what makes this easy to miss. So detect this script's own output
   and refuse. (Found the hard way: a re-run desynced a live baseline.)

   Also refuse anything that does not look like the synthetic seed at all, since the
   only thing this does is overwrite real columns with fake ones. --force overrides
   both, for a fixture deliberately shaped some other way. */
const total = db.prepare("SELECT COUNT(*) c FROM visits").get().c;
const mine = db.prepare(`SELECT COUNT(*) c FROM visits
  WHERE site = 'storefront' AND name LIKE 'Visitor %'`).get().c;
const distinctDevice = db.prepare("SELECT COUNT(DISTINCT device) c FROM visits").get().c;
if (!force && mine > 0) {
  console.error(`refusing: ${target} already carries this script's output (${mine} marker rows).`);
  console.error("Re-running would shift the timestamps a second time and desync any baseline");
  console.error("captured against it. Start from a fresh VACUUM INTO snapshot of the seed.");
  process.exit(1);
}
if (!force && distinctDevice > 3) {
  console.error(`refusing: ${target} has ${distinctDevice} distinct device values across ${total} visits,`);
  console.error("which does not look like the synthetic volume seed. Pass --force if you mean it.");
  process.exit(1);
}

const rows = db.prepare("SELECT rowid AS rid, utm_source, page, first_seen FROM visits ORDER BY rowid").all();
const N = rows.length;
if (!N) { console.error("no visits rows — nothing to do"); process.exit(1); }
console.log(`visits rows: ${N}`);

// expand a [value, count] plan into exactly N values, so every count is exact
const plan = (pairs, label) => {
  const out = [];
  for (const [v, c] of pairs) for (let i = 0; i < c; i++) out.push(v);
  if (out.length !== N) throw new Error(`${label} plan sums to ${out.length}, need ${N}`);
  return out;
};
// deal the plan round-robin rather than in contiguous blocks, so each value appears
// across the whole date range instead of only in one slice of it
const spread = (arr) => {
  const out = new Array(N);
  let i = 0;
  for (let off = 0; off < 7; off++) for (let r = off; r < N; r += 7) out[r] = arr[i++];
  return out;
};
// scale a plan written against 68,000 rows to whatever this database actually holds,
// putting the rounding remainder on the largest bucket so the totals still add up
const scale = (pairs) => {
  const base = pairs.reduce((s, [, c]) => s + c, 0);
  const out = pairs.map(([v, c]) => [v, Math.round((c / base) * N)]);
  const drift = N - out.reduce((s, [, c]) => s + c, 0);
  out[0][1] += drift;
  return out;
};

const devices = spread(plan(scale([["mobile", 30000], ["desktop", 19000], ["tablet", 19000]]), "device"));
const ipTypes = spread(plan(scale([["residential", 30000], ["mobile", 15000],
  ["datacenter", 11500], ["business", 11500]]), "ip_type"));
const oses = spread(plan(scale([["Android", 19800], ["iOS", 15000], ["Windows", 9000], ["macOS", 6000],
  ["Linux", 4000], ["Chrome OS", 3000], ["HarmonyOS", 2500], ["Windows Phone", 2000],
  ["KaiOS", 1800], ["Tizen", 1700], ["watchOS", 1700], ["Ubuntu Touch", 1500]]), "os"));
const brands = spread(plan(scale([["Samsung", 14000], ["Xiaomi", 11000], ["Vivo", 9000], ["Oppo", 8000],
  ["Realme", 6000], ["OnePlus", 4500], ["Apple", 4000], ["Motorola", 3000], ["Nothing", 2200],
  ["Infinix", 1800], ["Tecno", 1500], ["Lava", 1200], ["Micromax", 1200], ["iQOO", 600]]), "brand"));
const countries = spread(plan(scale([["IN", 60000], ["US", 3000], ["United Arab Emirates", 2000],
  ["GB", 1500], ["British Indian Ocean Territory", 1500]]), "country"));

const LAND = ["/", "/ashwagold-10g", "/titanik-horse-gold", "/ashwagold-classic"];
const REFS = ["https://www.google.com/search?q=shilajit+resin", "https://l.instagram.com/",
  "https://www.bing.com/search?q=ashwagandha", "https://t.co/abc123", "", "https://chat.openai.com/"];

/* ---- THE COLUMNS THE THREE NEWEST DIMS READ, WHICH WERE ALSO CONSTANT ----------------------
 * traffic / domain / section group by columns this seed never filled, so each of those GROUP BYs
 * was, again, indistinguishable from a broken one:
 *
 *   gclid msclkid fbclid  0 rows      every PAID branch of classifyTraffic dead -- and with it the
 *                                     precedence rule that a click-id BEATS the referrer. A Google
 *                                     Ads click still referrers from google.com, so getting that
 *                                     order wrong silently reclassifies paid traffic as organic
 *                                     search: the single most likely thing a rewrite breaks.
 *   utm_medium  'cpc' x68000          isPaid always true, so type 'campaign' was unreachable
 *   utm_term    '' x68000             keyword null on every paid and campaign bucket
 *   host        null x68000           domainOfVisit could only ever return its appUrl() fallback:
 *                                     ONE domain row, and the legacy flag all-or-nothing. The
 *                                     vedroots.shop case -- the live one -- was untested.
 *   sections    2 labels              only 'hero' and 'ingredients'; nothing outside SECTION_ORDER
 *                                     (whose indexOf is -1 and must sort first) and nothing
 *                                     malformed, so the json_valid / json_type guards guarded
 *                                     nothing observable.
 *
 * Click-ids are laid on coprime strides so they overlap each other AND land on rows that already
 * carry a search referrer and a utm_source -- overlap is the point, it is what pins the precedence
 * down. Every value is still a function of the row index alone, so a re-run reproduces it. */
const HOSTS = ["vedroots.shop", "first.try.nutriherbs.in", null];   // null = pre-host-column row
const TERMS = ["shilajit resin price", "ashwagandha for men", "pure himalayan shilajit"];
const SECTIONS = ["Hero", "Benefits", "About", "Science", "Ingredients", "How to use",
  "Reviews", "Proof", "Order form", "FAQ", "Final CTA",
  "Sticky bar"];                       // deliberately NOT in the panel's SECTION_ORDER
// how far down the page they got, and how long they lingered on each section they reached
const sectionsFor = (i) => {
  if (i % 59 === 11) return null;                       // never sent any section timing
  if (i % 47 === 5) return "{oops";                     // malformed -> json_valid must reject it
  if (i % 53 === 7) return "[1,2,3]";                   // valid JSON, not an object -> json_type must
  const reached = 1 + (i % SECTIONS.length);
  const o = {};
  for (let k = 0; k < reached; k++) o[SECTIONS[k]] = (i * 7 + k * 13) % 90;   // includes real 0s
  return JSON.stringify(o);
};

const up = db.prepare(`UPDATE visits SET device=:device, os=:os, brand=:brand, model=:model,
  ip_type=:ip_type, geo_country=:country, name=:name, wa_clicks=:wa, utm_source=:utm,
  referrer=:ref, site=:site, page=:page, first_seen=:first, last_seen=:last,
  gclid=:gclid, msclkid=:msclkid, fbclid=:fbclid, utm_medium=:medium, utm_term=:term,
  host=:host, sections=:sections WHERE rowid=:rid`);

db.exec("BEGIN");
let storefront = 0, embed = 0, noUtm = 0, named = 0, returning = 0;
rows.forEach((r, i) => {
  const isStore = i % 11 === 0;                       // storefront session -> "main:<path>"
  const isEmbed = !isStore && i % 34 === 7;           // the embedded order iframe
  const dropUtm = i % 5 === 3;                        // forces the host(referrer) fallback
  const isReturning = i % 17 === 5;                   // landed earlier, came back
  if (isStore) storefront++;
  if (isEmbed) embed++;
  if (dropUtm) noUtm++;
  if (isReturning) returning++;
  const nm = i % 9 === 2 ? "Visitor " + (i % 997) : "";
  if (nm) named++;

  const base = Date.parse(r.first_seen);
  const dwell = i % 23 === 0 ? 0 : ((i * 37) % 1200); // seconds; a real slice of 0s (bounced)
  const first = Number.isFinite(base) ? base - (isReturning ? (3 + (i % 40)) * 86400000 : 0) : null;
  const last = Number.isFinite(base) ? base + dwell * 1000 : null;

  up.run({
    rid: r.rid, device: devices[i], os: oses[i], brand: brands[i],
    model: brands[i] === "Apple" ? "iPhone 15" : (brands[i] === "Samsung" ? "SM-G991B" : ""),
    ip_type: ipTypes[i], country: countries[i], name: nm,
    wa: i % 13 === 0 ? (i % 3) + 1 : 0,
    utm: dropUtm ? null : r.utm_source,
    ref: isEmbed ? "https://first.try.nutriherbs.in" + LAND[i % 4] : (dropUtm ? REFS[i % REFS.length] : ""),
    site: isStore ? "storefront" : null,
    page: isEmbed ? "/order" : (r.page || LAND[i % 4]),
    first: first == null ? r.first_seen : new Date(first).toISOString(),
    last: last == null ? r.first_seen : new Date(last).toISOString(),
    // coprime strides: these overlap each other, and they land on rows that already have a
    // search referrer and a utm_source, which is what makes the precedence order observable
    gclid: i % 29 === 0 ? "Cj0KCQ" + i : null,
    msclkid: i % 31 === 1 ? "ms" + i.toString(16) : null,
    fbclid: i % 37 === 2 ? "IwAR" + i : null,
    // not every campaign is an ad: a non-paid medium is what makes type 'campaign' reachable
    medium: i % 7 === 4 ? "email" : (i % 7 === 5 ? "referral" : "cpc"),
    term: i % 11 === 3 ? TERMS[i % TERMS.length] : null,
    host: isStore ? null : HOSTS[i % HOSTS.length],   // a storefront row is placed by its site, not its host
    sections: sectionsFor(i),
  });
});
db.exec("COMMIT");

console.log(`storefront:${storefront}  embedded /order:${embed}  utm-less:${noUtm}  named:${named}  returning:${returning}`);

/* ===========================================================================
 * PHASE 2 — leads. The same problem as visits, with far higher stakes: these
 * are the money rows, and on the raw seed EVERY accounting predicate the money
 * numbers depend on is constant-false.
 *
 *   denied            0 x60201        confirm_state     null x60201
 *   confirm_reply     null x60201     ai_call_status    null x60201
 *   recovered_cod     0 x60201        recovered_step4   0 x60201
 *   converted_by      null x60201     sales_wa_state    null x60201
 *   shopify_order     '' x60201       converted_at      '' x60201
 *   payment           null x60201     session_id        no shopify:* rows
 *
 * So saidNoOnCall, isRecoveryOrder, isPendingRecovery, isShopifyRef and
 * isPrepaid are all indistinguishable from `return false`. Three more things
 * are dead on arrival:
 *
 *   - visit_sid resolves to ZERO real visits, so leadVisit() is always null and
 *     the whole lead->visit join is untested: the funnel's Ordered step, every
 *     orders column beside a visits count, the domain rollup and the Meta/Google
 *     order buckets all read 0 no matter what computes them.
 *   - all 60,201 phones are DISTINCT, so the duplicate-order counter, the
 *     same-IST-day retry dedupe and the abandoned->recovered match can never
 *     fire.
 *   - every lead sits inside one 4-day window, so the previous-period deltas
 *     have no rows to compare against at any window length.
 *
 * The state file records what a wrong predicate here costs: treating any
 * converted_by value as a recovery moved 547 genuine landing sales out of the
 * headline on production. A harness that cannot see that is worse than none.
 * =========================================================================== */
const leads = db.prepare("SELECT id, status, pack, amount, created_at FROM leads ORDER BY id").all();
const L = leads.length;
if (L) {
  // real session ids to attribute orders through, newest first. Leads pointed at the
  // tail of this list resolve to a visit OUTSIDE the 10,000-row analytics cap, which is
  // what produces the "ordered earlier / off-site" split -- so both sides are covered.
  const sids = db.prepare("SELECT session_id FROM visits ORDER BY last_seen DESC").all().map((r) => r.session_id);
  const SPAN_DAYS = 100;                    // wide enough that days=1..90 AND their previous periods all hold rows
  const newest = Date.parse(leads[L - 1].created_at) || Date.now();
  /* ~5 leads per phone, so duplicates, same-IST-day retries and abandoned->recovered
     matches are all reachable. The count must be ODD: the seed lays completed rows down
     on a stride of 4, so an even phone count makes i and i+PHONES agree mod 4 and every
     phone is shared only by rows of the SAME status -- an abandoned cart then never has
     a completed order on its phone and `recovered` sits at 0 while looking populated. */
  const PHONES = (Math.max(1, Math.floor(L / 5)) | 1);
  const phoneOf = (n) => "98" + String(10000000 + (n % PHONES)).slice(-8);
  const PIN = [["400001", "Mumbai", "Maharashtra"], ["110001", "Delhi", "Delhi"],
    ["560001", "Bengaluru", "Karnataka"], ["452001", "Indore", "Madhya Pradesh"],
    ["781001", "Guwahati", "Assam"], ["263139", "Nainital", "Uttarakhand"]];

  /* One profile per accounting branch, so each is reachable from the harness. The
     comment on each says which predicate it is there to hold honest -- a profile
     removed here silently un-tests that predicate. */
  const PROFILES = [
    {},                                                                        // 0  plain landing sale
    { denied: 1, denied_by: "admin", denied_reason: "cancelled on call" },      // 1  saidNoOnCall via denied
    { denied: 1, denied_by: "auto-dedupe", confirm_state: "duplicate" },        // 2  ...and the auto-dedupe flavour
    { confirm_state: "cancelled_by_customer" },                                // 3  saidNoOnCall with denied=0
    { confirm_reply: "no" },                                                   // 4  saidNoOnCall via reply
    { confirm_reply: "No" },                                                   // 5  ...mixed case: the predicate lowercases
    { ai_call_status: "cancelled" },                                           // 6  saidNoOnCall via the AI call
    { recovered_cod: 1, convertLater: 2 },                                     // 7  CPR recovery, converted 2 days later
    { converted_by: "dakiya", convertLater: 1 },                               // 8  Dakiya recovery
    { page: "/dakiya" },                                                       // 9  Dakiya by page
    { sales_wa_state: "completed" },                                           // 10 Dakiya by the retired sweep
    { recovered_step4: 1, converted_by: "auto" },                              // 11 auto-placed recovery
    { recovered_step4: 1, confirm_state: "confirmation_sent" },                // 12 isPendingRecovery -> EXCLUDED from orders
    { converted_by: "aisha" },                                                 // 13 NOT a recovery (the 547-sales bug)
    { converted_by: "doctor" },                                                // 14 NOT a recovery
    { converted_by: "doubletick" },                                            // 15 NOT a recovery
    { confirm_reply: "yes", shopify: "hash" },                                 // 16 saidYes, needs a Shopify ref to count
    { confirm_state: "ready_to_deliver", shopify: "hash" },                    // 17 saidYes via state
    { ai_call_status: "confirmed", shopify: "hash" },                          // 18 saidYes via the AI call
    { ofd_reply: "yes", shopify: "hash" },                                     // 19 saidYes via out-for-delivery
    { shopify: "hash" },                                                       // 20 synced, no confirmation either way
    { shopify: "bare" },                                                       // 21 isShopifyRef without the leading #
    { shopify: "failed" },                                                     // 22 non-empty but NOT a ref -- the trap
    { shopify: "short" },                                                      // 23 "#12" is too short to be a ref
    { storefront: true },                                                      // 24 shopify:* session -> excluded, shopOrders owns it
    { payment: "online" },                                                     // 25 prepaid
    { payment: "online", advance_paid: 1 },                                    // 26 prepaid with an advance
    { page: "/?utm_source=whatsapp" },                                         // 27 isDakiyaOrder by utm
    { page: "/x?utm_medium=abandoned_cart" },                                  // 28 isDakiyaOrder by medium
    { dupeOf: 1 },                                                             // 29 same phone+amount as the row before, inside 10 min
    { noVisit: true },                                                         // 30 no placing session at all -> off-site
    { oldVisit: true },                                                        // 31 session outside the 10k cap -> "ordered earlier"
  ];

  const upL = db.prepare(`UPDATE leads SET phone=:phone, visit_sid=:vs, pincode=:pin, city=:city,
    state=:state, payment=:payment, denied=:denied, denied_by=:denied_by, denied_reason=:denied_reason,
    confirm_state=:confirm_state, confirm_reply=:confirm_reply, ai_call_status=:ai_call_status,
    ofd_reply=:ofd_reply, recovered_cod=:recovered_cod, recovered_step4=:recovered_step4,
    converted_by=:converted_by, sales_wa_state=:sales_wa_state, shopify_order=:shopify_order,
    order_id=:order_id, advance_paid=:advance_paid, converted_at=:converted_at, nudged=:nudged, amount=:amount,
    page=:page, session_id=:session_id, created_at=:created_at, updated_at=:updated_at
    WHERE id=:id`);

  db.exec("BEGIN");
  const tally = {};
  const bump = (k) => { tally[k] = (tally[k] || 0) + 1; };
  let prevPhone = null, prevAmount = null, prevCreated = null;
  /* Profiles are indexed by a counter over COMPLETED rows, never by the global row
     index: the seed lays completed rows down at a regular stride, so `i % 32` only
     ever visits every 4th residue and 24 of the 32 profiles never fire. Cost me a
     rebuild — the tallies printed below are what caught it. */
  let cIdx = -1;

  leads.forEach((r, i) => {
    const completed = r.status === "completed";
    if (completed) cIdx++;
    const p = completed ? PROFILES[cIdx % PROFILES.length] : {};
    if (completed) bump("profile" + (cIdx % PROFILES.length));

    /* Respread created_at across SPAN_DAYS, newest last, so every window preset and its
       previous period hold rows. updated_at trails created_at by a few minutes, with
       deliberate ties, because qLeadsSince sorts on updated_at DESC and the 50,000 cap
       therefore selects on it. */
    const created = newest - Math.round(((L - 1 - i) / Math.max(1, L - 1)) * SPAN_DAYS * 86400000);
    const updated = created + (i % 7) * 60000;

    /* dupeOf: reuse the previous completed row's phone AND amount, 4 minutes later. The
       duplicate key is phone-last-10 + "|" + amount, so copying the phone alone leaves the
       pair looking like two distinct sales and `dupes` stays 0 -- which is exactly how this
       read as covered on the first build. */
    const isDupe = !!p.dupeOf && prevPhone;
    const phone = isDupe ? prevPhone : phoneOf(i);
    const amount = isDupe && prevAmount != null ? prevAmount : r.amount;
    const createdMs = isDupe ? prevCreated + 4 * 60000 : created;

    const pin = PIN[i % PIN.length];
    const sid = p.noVisit ? "" : (p.oldVisit ? sids[sids.length - 1 - (i % 500)] : sids[i % Math.min(sids.length, 9000)]);
    const shopRef = p.shopify === "hash" ? "#" + (100000 + i)
      : p.shopify === "bare" ? String(200000 + i)
      : p.shopify === "failed" ? "FAILED"
      : p.shopify === "short" ? "#12" : "";

    upL.run({
      id: r.id,
      phone,
      vs: sid || "",
      pin: pin[0], city: pin[1], state: pin[2],
      payment: p.payment || (i % 4 === 1 ? "cod" : null),
      denied: p.denied || 0,
      denied_by: p.denied_by || null,
      denied_reason: p.denied_reason || null,
      confirm_state: p.confirm_state || null,
      confirm_reply: p.confirm_reply || null,
      ai_call_status: p.ai_call_status || null,
      ofd_reply: p.ofd_reply || null,
      recovered_cod: p.recovered_cod || 0,
      recovered_step4: p.recovered_step4 || 0,
      converted_by: p.converted_by || null,
      sales_wa_state: p.sales_wa_state || null,
      shopify_order: shopRef,
      order_id: completed ? "NH-" + String(100000 + i) : "",
      advance_paid: p.advance_paid || 0,
      // a recovery is booked on the day the desk CONVERTED it, not the day the cart landed,
      // so put converted_at on a different IST day and let series/today prove they use orderAt
      converted_at: p.convertLater ? new Date(createdMs + p.convertLater * 86400000).toISOString() : "",
      nudged: !completed && i % 3 === 0 ? 1 : 0,
      amount,
      page: p.page || (i % 9 === 4 ? "/titanik-horse-gold" : "/ashwagold-10g"),
      session_id: p.storefront ? "shopify:" + (900000 + i) : ("nh_seed_" + i),
      created_at: new Date(createdMs).toISOString(),
      updated_at: new Date(Math.max(updated, createdMs)).toISOString(),
    });

    if (completed) { prevPhone = phone; prevAmount = amount; prevCreated = createdMs; }
  });
  db.exec("COMMIT");

  const n = (s) => db.prepare(s).get().n;
  console.log("\nleads: " + L + " rows respread over " + SPAN_DAYS + " days, ~" + PHONES + " distinct phones");
  console.log("  saidNoOnCall reachable  : denied=" + n("SELECT COUNT(*) n FROM leads WHERE denied=1")
    + "  cancelled_by_customer=" + n("SELECT COUNT(*) n FROM leads WHERE confirm_state='cancelled_by_customer'")
    + "  reply no/No=" + n("SELECT COUNT(*) n FROM leads WHERE LOWER(confirm_reply)='no'")
    + "  ai cancelled=" + n("SELECT COUNT(*) n FROM leads WHERE ai_call_status='cancelled'"));
  console.log("  recoveries              : cpr=" + n("SELECT COUNT(*) n FROM leads WHERE recovered_cod=1")
    + "  dakiya=" + n("SELECT COUNT(*) n FROM leads WHERE converted_by='dakiya' OR page='/dakiya' OR sales_wa_state='completed'")
    + "  step4=" + n("SELECT COUNT(*) n FROM leads WHERE recovered_step4=1")
    + "  pendingRecovery=" + n("SELECT COUNT(*) n FROM leads WHERE recovered_step4=1 AND status='completed' AND confirm_state='confirmation_sent' AND denied=0"));
  console.log("  NOT recoveries          : aisha/doctor/doubletick="
    + n("SELECT COUNT(*) n FROM leads WHERE converted_by IN ('aisha','doctor','doubletick')"));
  console.log("  isShopifyRef            : valid=" + n("SELECT COUNT(*) n FROM leads WHERE shopify_order GLOB '#[0-9][0-9][0-9]*' OR shopify_order GLOB '[0-9][0-9][0-9]*'")
    + "  non-empty but invalid=" + n("SELECT COUNT(*) n FROM leads WHERE shopify_order IN ('FAILED','#12')"));
  console.log("  prepaid / storefront    : online=" + n("SELECT COUNT(*) n FROM leads WHERE payment='online'")
    + "  shopify:*=" + n("SELECT COUNT(*) n FROM leads WHERE session_id LIKE 'shopify:%'"));
  console.log("  converted_at off-day    : " + n("SELECT COUNT(*) n FROM leads WHERE converted_at <> '' AND substr(converted_at,1,10) <> substr(created_at,1,10)"));
  console.log("  visit_sid -> real visit : " + n("SELECT COUNT(*) n FROM leads l JOIN visits v ON v.session_id = l.visit_sid")
    + " of " + L + "  (none=" + n("SELECT COUNT(*) n FROM leads WHERE visit_sid = ''") + ")");
  console.log("  phones shared by >1 lead: " + n("SELECT COUNT(*) n FROM (SELECT phone FROM leads GROUP BY 1 HAVING COUNT(*) > 1)"));
  console.log("  completed per IST day   : " + n("SELECT COUNT(DISTINCT substr(created_at,1,10)) n FROM leads WHERE status='completed'") + " distinct days");
}

for (const c of ["device", "os", "brand", "ip_type", "geo_country"]) {
  const v = db.prepare(`SELECT ${c} k, COUNT(*) n FROM visits
    WHERE ${c} IS NOT NULL AND ${c} <> '' GROUP BY 1 ORDER BY n DESC`).all();
  console.log(`  ${c.padEnd(12)} ${v.map((r) => `${r.k}:${r.n}`).join("  ")}`);
}
/* What the traffic / domain / section dims can now SEE. A zero on any line below means that
   branch is unreachable again and a golden pass over it proves nothing -- which is the whole
   reason this file exists. Printed rather than asserted: the counts shift with N. */
const n1 = (s) => db.prepare(s).get().n;
console.log("\n  click-ids     : gclid=" + n1("SELECT COUNT(*) n FROM visits WHERE gclid IS NOT NULL")
  + "  msclkid=" + n1("SELECT COUNT(*) n FROM visits WHERE msclkid IS NOT NULL")
  + "  fbclid=" + n1("SELECT COUNT(*) n FROM visits WHERE fbclid IS NOT NULL")
  + "  overlapping=" + n1("SELECT COUNT(*) n FROM visits WHERE (gclid IS NOT NULL) + (msclkid IS NOT NULL) + (fbclid IS NOT NULL) > 1"));
console.log("  precedence    : click-id ON a search referrer="
  + n1("SELECT COUNT(*) n FROM visits WHERE gclid IS NOT NULL AND referrer LIKE '%google.com/search%'")
  + "  fbclid+ig source=" + n1("SELECT COUNT(*) n FROM visits WHERE fbclid IS NOT NULL AND utm_source='ig'")
  + "  fbclid+other=" + n1("SELECT COUNT(*) n FROM visits WHERE fbclid IS NOT NULL AND COALESCE(utm_source,'') <> 'ig'"));
console.log("  campaign vs ad: paid medium=" + n1("SELECT COUNT(*) n FROM visits WHERE utm_medium='cpc'")
  + "  non-paid=" + n1("SELECT COUNT(*) n FROM visits WHERE utm_medium IN ('email','referral')")
  + "  with a keyword=" + n1("SELECT COUNT(*) n FROM visits WHERE COALESCE(utm_term,'') <> ''"));
const doms = db.prepare("SELECT COALESCE(host,'(null)') k, COUNT(*) n FROM visits GROUP BY 1 ORDER BY n DESC").all();
console.log("  hosts         : " + doms.map((r) => r.k + ":" + r.n).join("  ")
  + "   legacy rows=" + n1("SELECT COUNT(*) n FROM visits WHERE COALESCE(host,'')='' AND COALESCE(site,'')=''"));
console.log("  sections      : objects=" + n1("SELECT COUNT(*) n FROM visits WHERE json_valid(sections) AND json_type(sections)='object'")
  + "  malformed=" + n1("SELECT COUNT(*) n FROM visits WHERE sections IS NOT NULL AND NOT json_valid(sections)")
  + "  non-object JSON=" + n1("SELECT COUNT(*) n FROM visits WHERE json_valid(sections) AND json_type(sections) <> 'object'")
  + "  null=" + n1("SELECT COUNT(*) n FROM visits WHERE sections IS NULL")
  + "  distinct labels=" + n1("SELECT COUNT(*) n FROM (SELECT DISTINCT j.key FROM visits v, json_each(v.sections) j WHERE json_valid(v.sections) AND json_type(v.sections)='object')"));
const bad = db.prepare("SELECT COUNT(*) c FROM visits WHERE first_seen > last_seen").get().c;
console.log(`  first_seen > last_seen: ${bad}${bad ? "  <-- BUG, must be 0" : " (ok)"}`);
console.log("\nnow: capture a baseline BEFORE changing code, then compare after each slice.");
if (bad) process.exit(1);
