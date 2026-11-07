#!/usr/bin/env node
/* =============================================================================
 * THE VOLUME SEED. tools/analytics-verify/README.md used to end with:
 *
 *   "⚠️ The 60k-lead / 68k-visit SEED is not in this repo."
 *
 * which made the whole rig unrunnable by anyone who did not already have the file.
 * analytics-fixture.js ENRICHES a seed; the golden harness COMPARES against one;
 * neither creates it. This creates it.
 *
 * Deliberately MONOTONE in every column analytics-fixture.js overwrites (device,
 * ip_type, os, brand, geo_country, referrer, utm_*, site, page, first_seen). That is
 * not laziness -- the fixture refuses to run on a database with more than 3 distinct
 * device values, because its whole job is to turn a single-valued column into a
 * distribution with exact tie-breaks. Seed monotone, then enrich:
 *
 *   node tools/analytics-seed.js /scratch/seed.db
 *   node -e 'const{DatabaseSync}=require("node:sqlite");
 *            new DatabaseSync("/scratch/seed.db",{readOnly:true}).exec("VACUUM INTO \x27/scratch/fx.db\x27")'
 *   node tools/analytics-fixture.js /scratch/fx.db
 *   DATA_DIR=/scratch PORT=4598 node src/server/server.js &   # wait for "remaining 0"
 *   ./tools/analytics-golden.sh capture baseline
 *
 * ⚠️ REQUIRES AN EXISTING SCHEMA. It INSERTs; it does not CREATE TABLE. Boot the
 * server once against an empty DATA_DIR to get a schema, then point this at that file.
 * Refuses a database that already holds leads, so it can never double-seed a baseline.
 *
 * Everything derives from a fixed-seed PRNG and the row index -- never Date.now() or
 * Math.random() -- so a re-run byte-reproduces the same database and a golden baseline
 * captured against it stays meaningful. The one clock read is the END of the date
 * window, which must be "today" for the days=N presets to cover data at all; pass
 * --end YYYY-MM-DD to pin it.
 *
 * WHAT IS SHAPED ON PURPOSE (the analytics endpoint's cost lives in these):
 *   - phone REPEATS. ~25% of leads reuse a phone, so the abandoned/recovered CTEs
 *     (leads x leads on nh_digits10(phone), an unindexable UDF join) get real fan-out
 *     instead of a degenerate 1:1. Profiling on unique phones understates them badly.
 *   - a SAME-DAY completion for a slice of repeat phones, so AN_ABANDONED_FROM's
 *     `done` anti-join actually eliminates rows and recoveryRate is not 0 or 100.
 *   - visit_sid linkage on ~70% of leads, so the LEFT JOIN visits leg is exercised.
 *   - step spread across 0..4 so the funnel has all five bins non-empty.
 * =============================================================================
 */
"use strict";
const { DatabaseSync } = require("node:sqlite");

const argv = process.argv.slice(2);
const target = argv.find((a) => !a.startsWith("--"));
const opt = (name, dflt) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
if (!target) {
  console.error("usage: node tools/analytics-seed.js <path-to-db-with-schema> [--leads N] [--visits N] [--days N] [--end YYYY-MM-DD] [--force]");
  process.exit(2);
}
const N_LEADS = Number(opt("leads", 60000));
const N_VISITS = Number(opt("visits", 68000));
const DAYS = Number(opt("days", 205));
const END = opt("end", new Date().toISOString().slice(0, 10));
const force = argv.includes("--force");

const db = new DatabaseSync(target);
db.exec("PRAGMA journal_mode = WAL");

// Refuse to double-seed: a second run would double every count and silently desync
// any baseline captured against the first.
const have = db.prepare("SELECT COUNT(*) c FROM leads").get().c;
const haveV = db.prepare("SELECT COUNT(*) c FROM visits").get().c;
if (!force && (have || haveV)) {
  console.error(`refusing: ${target} already holds ${have} leads / ${haveV} visits.`);
  console.error("Seeding again would double the counts. Start from a fresh empty schema, or --force.");
  process.exit(1);
}

/* mulberry32 -- small, fast, fully determined by its seed. Every value below comes
   from this or from the row index, so the output is byte-reproducible. */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(0x4E555452);            // "NUTR"
const pick = (arr, r) => arr[Math.floor(r * arr.length) % arr.length];

const DAY = 86400000;
const endMs = Date.parse(END + "T00:00:00.000Z");
const startMs = endMs - (DAYS - 1) * DAY;
// A timestamp inside day d, spread across the working hours of that IST day so the
// IST-midnight bucketing in the endpoint has something to actually decide.
const tsInDay = (d, r) => new Date(startMs + d * DAY + Math.floor(r * 20 * 3600000) + 1800000).toISOString();

const CITIES = [
  ["Mumbai", "Maharashtra"], ["Delhi", "Delhi"], ["Bengaluru", "Karnataka"],
  ["Hyderabad", "Telangana"], ["Chennai", "Tamil Nadu"], ["Kolkata", "West Bengal"],
  ["Pune", "Maharashtra"], ["Ahmedabad", "Gujarat"], ["Jaipur", "Rajasthan"],
  ["Lucknow", "Uttar Pradesh"], ["Surat", "Gujarat"], ["Indore", "Madhya Pradesh"],
  ["Patna", "Bihar"], ["Bhopal", "Madhya Pradesh"], ["Nagpur", "Maharashtra"],
  ["Kochi", "Kerala"], ["Guwahati", "Assam"], ["Chandigarh", "Punjab"],
];
const PACKS = [["10", 1299], ["20", 2299], ["50", 4999]];
const LAND = ["/", "/ashwagold-10g", "/titanik-horse-gold", "/ashwagold-classic"];

/* PHONE POOL, smaller than the lead count on purpose -- see the header. 75% unique
   means ~15k of 60k leads share a phone with another row, which is what gives the
   leads x leads UDF joins a realistic amount of work to do. */
const N_PHONES = Math.floor(N_LEADS * 0.75);
const phones = new Array(N_PHONES);
for (let i = 0; i < N_PHONES; i++) phones[i] = "9" + String(100000000 + i * 7919 % 899999999).slice(0, 9);

console.log(`seeding ${N_LEADS} leads / ${N_VISITS} visits over ${DAYS} days ending ${END}`);
console.log(`phone pool ${N_PHONES} (=> ~${N_LEADS - N_PHONES} repeat-phone leads)`);

// ---------------------------------------------------------------- visits
const vCols = ["session_id", "first_seen", "last_seen", "ip", "ua", "device", "page", "referrer",
  "utm_source", "utm_medium", "utm_campaign", "geo_city", "geo_region", "geo_country", "max_step",
  "name", "phone", "ordered", "pageviews", "max_scroll", "sections", "last_section", "wa_clicks",
  "ip_type", "isp", "os", "brand", "model", "browser", "screen", "order_amount", "order_pack",
  "order_payment", "site", "host"];
const vIns = db.prepare(
  `INSERT INTO visits (${vCols.join(",")}) VALUES (${vCols.map(() => "?").join(",")})`
);
const visitSids = new Array(N_VISITS);

db.exec("BEGIN");
for (let i = 0; i < N_VISITS; i++) {
  const d = Math.floor(rnd() * DAYS);
  const first = tsInDay(d, rnd());
  // dwell of 0-40 min; first_seen == last_seen on most rows, which the fixture then
  // deliberately breaks apart for a slice of them
  const last = new Date(Date.parse(first) + Math.floor(rnd() * 2400000)).toISOString();
  const sid = "sess_" + i.toString(36).padStart(6, "0");
  visitSids[i] = sid;
  const r = rnd();
  // funnel-shaped: most land, fewer reach payment
  const step = r < 0.52 ? 0 : r < 0.72 ? 1 : r < 0.85 ? 2 : r < 0.94 ? 3 : 4;
  const ordered = step === 4 && rnd() < 0.45 ? 1 : 0;
  const [pk, amt] = pick(PACKS, rnd());
  const [city, region] = pick(CITIES, rnd());
  vIns.run(
    sid, first, last, "49.36." + (i % 250) + "." + ((i * 7) % 250), "Mozilla/5.0",
    "mobile",                                   // MONOTONE -- fixture overwrites
    "/",                                        // MONOTONE -- fixture overwrites
    "",                                         // MONOTONE -- fixture overwrites
    null, null, null,                           // utm_* -- fixture overwrites
    city, region, "IN",                         // geo_country MONOTONE -- fixture overwrites
    step,
    "",                                         // name -- fixture marks its own rows here
    step >= 2 ? pick(phones, rnd()) : null,
    ordered,
    1 + Math.floor(rnd() * 6), Math.floor(rnd() * 101),
    null, null, 0,
    "mobile",                                   // ip_type MONOTONE -- fixture overwrites
    "Jio", null, null, null, null, null,        // isp/os/brand/model/browser/screen
    ordered ? amt : null, ordered ? pk : null, ordered ? "cod" : null,
    null,                                       // site MONOTONE (null) -- fixture overwrites
    "nutriherbs.in"
  );
  if (i % 20000 === 19999) { db.exec("COMMIT"); db.exec("BEGIN"); }
}
db.exec("COMMIT");
console.log(`visits: ${db.prepare("SELECT COUNT(*) c FROM visits").get().c}`);

// ---------------------------------------------------------------- leads
const lCols = ["session_id", "name", "phone", "email", "pincode", "address", "city", "state",
  "pack", "payment", "amount", "status", "step", "order_id", "product", "nudged", "note",
  "shopify_order", "ip", "page", "created_at", "updated_at", "visit_sid", "denied",
  "confirm_state", "recovered_cod", "converted_by", "crm_pushed", "awb", "courier", "host"];
const lIns = db.prepare(
  `INSERT INTO leads (${lCols.join(",")}) VALUES (${lCols.map(() => "?").join(",")})`
);

/* Same-day completions for a slice of repeat phones. AN_ABANDONED_FROM anti-joins on
   (nh_digits10(phone), nh_ist_day(created_at)), so without a phone that both abandoned
   AND completed on the SAME IST day, that leg never eliminates anything and both
   `abandoned` and `recoveryRate` become degenerate. Built as an explicit plan rather
   than left to chance so the count is known and stable. */
const sameDayPairs = new Set();
for (let i = 0; i < Math.floor(N_LEADS * 0.04); i++) sameDayPairs.add(i * 23 % N_LEADS);

let nCompleted = 0, nAband = 0;
db.exec("BEGIN");
for (let i = 0; i < N_LEADS; i++) {
  const d = Math.floor(rnd() * DAYS);
  const created = tsInDay(d, rnd());
  const r = rnd();
  const isDone = sameDayPairs.has(i) ? true : r < 0.07;
  const status = isDone ? "completed" : (r < 0.25 ? "checkout" : "pending");
  const step = isDone ? 4 : (r < 0.25 ? 3 : Math.floor(rnd() * 3));
  const [pk, amt] = pick(PACKS, rnd());
  const [city, state] = pick(CITIES, rnd());
  const phone = pick(phones, rnd());
  const updated = new Date(Date.parse(created) + Math.floor(rnd() * 6 * 3600000)).toISOString();
  const payment = rnd() < 0.75 ? "cod" : "prepaid";
  if (isDone) nCompleted++; else nAband++;
  lIns.run(
    "sess_" + (i % N_VISITS).toString(36).padStart(6, "0"),
    "Customer " + i, phone, null,
    String(110001 + (i * 13) % 700000).slice(0, 6),
    "H.No " + (i % 900) + ", Sector " + (i % 60), city, state,
    pk, payment, isDone ? amt : null, status, step,
    isDone ? "NH" + (100000 + i) : null, "AshwaGold",
    rnd() < 0.3 ? 1 : 0, null,
    isDone && rnd() < 0.35 ? "shp_" + i : null,
    "49.36." + (i % 250) + "." + ((i * 3) % 250),
    pick(LAND, rnd()), created, updated,
    // ~70% linked to a real visit row, the rest orphaned (WhatsApp / CRM / off-site orders)
    rnd() < 0.7 ? visitSids[i % N_VISITS] : null,
    rnd() < 0.03 ? 1 : 0,
    isDone ? pick(["confirmation_sent", "ready_to_deliver", null], rnd()) : null,
    isDone && rnd() < 0.08 ? 1 : 0,
    isDone && rnd() < 0.2 ? pick(["desk", "dakiya", "aisha"], rnd()) : null,
    isDone && rnd() < 0.5 ? 1 : 0,
    isDone && rnd() < 0.4 ? "AWB" + (900000 + i) : null,
    isDone && rnd() < 0.4 ? pick(["delhivery", "xpressbees", "shiprocket"], rnd()) : null,
    "nutriherbs.in"
  );
  if (i % 20000 === 19999) { db.exec("COMMIT"); db.exec("BEGIN"); }
}
db.exec("COMMIT");

const stats = db.prepare(
  "SELECT status, COUNT(*) c FROM leads GROUP BY status ORDER BY c DESC"
).all();
console.log(`leads: ${db.prepare("SELECT COUNT(*) c FROM leads").get().c}` +
  ` (completed ${nCompleted}, non-completed ${nAband})`);
console.log("status mix: " + stats.map((s) => `${s.status}=${s.c}`).join(" "));
console.log("distinct phones: " + db.prepare("SELECT COUNT(DISTINCT phone) c FROM leads").get().c);
console.log("\nnext: VACUUM INTO a copy, then node tools/analytics-fixture.js <copy>");
