#!/usr/bin/env node
/* Do the NEW uncapped visit-side numbers actually match the raw rows?
 *
 * The golden harness cannot answer that: these numbers changed on purpose, so "differs" is expected
 * and proves nothing about the new value. This computes each one straight from `visits` with plain
 * SQL — no rollup tables, no server code — and compares it to what the endpoint served.
 *
 * Deliberately limited to what raw SQL can express WITHOUT reimplementing the app's helpers: a
 * second copy of classifyTraffic or visitPagePath in a test is a second thing that can be wrong, and
 * then a disagreement tells you nothing about which side is at fault. So:
 *   sectionAttention  fully independent (json_each over the raw blobs)
 *   domains visitors  fully independent (plain host/site GROUP BY)
 *   aiVisits          fully independent (AI classification is a referrer-host match, and only a
 *                     click-id can outrank it)
 *   pages, seoGeo     by INVARIANT against totals.visitors, which needs no page-key reimplementation
 *
 * Usage: node verify-visitside.js <db> <base-url> <user> <pass>
 */
const { DatabaseSync } = require("node:sqlite");
const [dbPath, base, user, pass] = process.argv.slice(2);
const db = new DatabaseSync(dbPath, { readOnly: true });
const one = (s, p) => db.prepare(s).get(p || {});
const all = (s, p) => db.prepare(s).all(p || {});

let pass_ = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass_++ : fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n          served ${JSON.stringify(got)}\n          raw    ${JSON.stringify(want)}`}`);
};

// IST day arithmetic, same as the endpoint's
const IST = 5.5 * 3600000;
const istDay = (ms) => new Date(ms + IST).toISOString().slice(0, 10);
const istMid = (d) => Date.parse(d + "T00:00:00.000Z") - IST;

const AI_HOSTS = ["chat.openai.com", "chatgpt.com", "perplexity.ai", "gemini.google.com",
  "bard.google.com", "copilot.microsoft.com", "claude.ai", "you.com"];

async function main() {
  const cookieRes = await fetch(base + "/admin/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user, pass }),
  });
  const cookie = (cookieRes.headers.getSetCookie() || []).map((c) => c.split(";")[0]).join("; ");

  for (const days of [1, 7, 30, 90]) {
    const res = await fetch(`${base}/api/admin/analytics?days=${days}`, { headers: { cookie } });
    const j = await res.json();
    const endDay = istDay(Date.now());
    const startDay = istDay(istMid(endDay) - (days - 1) * 86400000);
    const from = new Date(istMid(startDay)).toISOString();
    const to = new Date(istMid(endDay) + 86400000).toISOString();
    const win = { from, to };
    console.log(`\n=== days=${days}  (${startDay} .. ${endDay})  served visitors ${j.totals.visitors} ===`);

    // ---- the window's visitor count itself, straight off visits
    const rawVisitors = one("SELECT COUNT(*) c FROM visits WHERE first_seen >= :from AND first_seen < :to", win).c;
    check("totals.visitors == raw sessions started in window", j.totals.visitors, rawVisitors);

    // ---- sectionAttention: json_each over the raw blobs, arrays included (as the JS for-in did)
    const rawSec = all(`
      SELECT j.key k, COUNT(*) v, COALESCE(SUM(CAST(j.value AS INTEGER)),0) sec
        FROM (SELECT sections FROM visits
               WHERE first_seen >= :from AND first_seen < :to
                 AND sections IS NOT NULL AND json_valid(sections)
                 AND json_type(sections) IN ('object','array')) x,
             json_each(x.sections) j
       WHERE j.key IS NOT NULL AND j.key <> ''
       GROUP BY j.key`, win);
    const rawMap = new Map(rawSec.map((r) => [String(r.k), r]));
    check("sectionAttention label set", j.sectionAttention.map((s) => s.label).sort(),
      [...rawMap.keys()].sort());
    let secBad = [];
    for (const s of j.sectionAttention) {
      const r = rawMap.get(String(s.label));
      if (!r || Number(r.v) !== s.visitors || Number(r.sec) !== s.sec) {
        secBad.push(`${s.label}: served ${s.sec}/${s.visitors} raw ${r ? r.sec + "/" + r.v : "absent"}`);
      }
    }
    check("sectionAttention seconds + visitors, every label", secBad, []);

    // ---- domains: plain host/site GROUP BY. site='storefront' is placed by its site, so its rows
    //      are excluded here and checked as the remainder instead.
    const served = new Map(j.domains.rows.map((r) => [r.domain, r]));
    const rawVed = one(`SELECT COUNT(*) c FROM visits WHERE first_seen >= :from AND first_seen < :to
                          AND COALESCE(site,'') = '' AND host = 'vedroots.shop'`, win).c;
    check("domains: vedroots.shop visitors", (served.get("vedroots.shop") || { visitors: 0 }).visitors, rawVed);
    const rawStore = one(`SELECT COUNT(*) c FROM visits WHERE first_seen >= :from AND first_seen < :to
                            AND COALESCE(site,'') <> ''`, win).c;
    check("domains: storefront visitors (placed by site)",
      (served.get("nutriherbs.in") || { visitors: 0 }).visitors, rawStore);
    check("domains: visitors sum == totals.visitors",
      j.domains.rows.reduce((s, r) => s + r.visitors, 0), rawVisitors);
    // legacy must be exactly "this domain absorbed rows with neither host nor site"
    const rawLegacyDomains = one(`SELECT COUNT(*) c FROM visits WHERE first_seen >= :from AND first_seen < :to
                                    AND COALESCE(host,'')='' AND COALESCE(site,'')=''`, win).c;
    check("domains: exactly one domain flagged legacy when fallback rows exist",
      j.domains.rows.filter((r) => r.legacy).length, rawLegacyDomains > 0 ? 1 : 0);
    // and the money still reconciles to the headline
    check("domains: rows + unattributed == totals.orders",
      j.domains.rows.reduce((s, r) => s + r.orders, 0) + j.domains.unattributed.orders,
      j.totals.orders);

    // ---- aiVisits: an AI referrer, with no click-id able to outrank it
    const hostList = AI_HOSTS.map((h) => `'${h}'`).join(",");
    const rawAi = one(`
      SELECT COUNT(*) c FROM visits
       WHERE first_seen >= :from AND first_seen < :to
         AND COALESCE(gclid,'')='' AND COALESCE(msclkid,'')='' AND COALESCE(fbclid,'')=''
         AND LOWER(REPLACE(REPLACE(SUBSTR(referrer, INSTR(referrer,'//')+2), 'www.',''), '/', '|'))
             <> ''
         AND (${AI_HOSTS.map((h) => `LOWER(referrer) LIKE 'https://${h}/%' OR LOWER(referrer) LIKE 'https://${h}'`).join(" OR ")})`, win).c;
    check("aiVisits", j.aiVisits, rawAi);

    // ---- invariants that need no helper reimplementation
    check("paid + organic + ai <= visitors",
      j.paidVisits + j.organicVisits + j.aiVisits <= j.totals.visitors, true);
    // every page key except the "<ns>:*" roll-ups partitions the window's visits exactly once
    const pageSum = j.pages.filter((p) => !String(p.path).endsWith(":*")).reduce((s, p) => s + (p.count || 0), 0);
    check("sum(pages[].count, excluding the ns:* roll-ups) == visitors", pageSum, rawVisitors);
    // seoGeo is a top-60 slice, so it can only ever be a subset
    check("sum(seoGeo[].visits) <= visitors",
      j.seoGeo.reduce((s, r) => s + r.visits, 0) <= rawVisitors, true);
    check("seoGeo carries no preloaded visitor sample", j.seoGeo.some((r) => r.visitors !== undefined), false);
    void hostList;
  }
  console.log(`\n${fail ? "FAIL" : "PASS"} ${pass_}/${pass_ + fail} checks\n`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
