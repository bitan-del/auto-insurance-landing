#!/usr/bin/env node
/* Independent verification of the three NEW rollup dims (traffic / domain / section).
 *
 * The golden harness cannot see these yet — nothing in the payload reads them — so "ALL IDENTICAL"
 * proves only that commit 1 left the payload alone. This checks the dim CONTENTS instead, and
 * deliberately formulates every check differently from the code under test:
 *   - section  is built with json_each; checked with json_extract on a named path
 *   - domain   is built through the nh_domain_of_visit UDF; checked with a plain host/site GROUP BY
 *   - traffic  is built through classifyTraffic; checked by the invariant that every visit must be
 *              classified EXACTLY once, plus direct predicates for the click-id precedence branches
 *
 * Usage: node verify-dims.js <db>
 */
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const all = (s, p) => db.prepare(s).all(p || {});
const one = (s, p) => db.prepare(s).get(p || {});

let pass = 0, fail = 0;
const check = (name, got, want, note) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n         got  ${JSON.stringify(got)}\n         want ${JSON.stringify(want)}`}${note && !ok ? `\n         ${note}` : ""}`);
};

console.log("\n=== INVARIANT: every visit is classified exactly once ===");
/* traffic and domain are total functions of a visit row — classifyTraffic always returns a type and
   domainOfVisit always returns a string — so per (day, page_key) their visit counts must reproduce
   visit_daily.visits EXACTLY. A dropped row, a double-counted row or a NULL swallowed by the HAVING
   clause all show up here as a mismatch. (device/os/brand cannot be checked this way: their empty
   values are deliberately dropped.) */
for (const dim of ["traffic", "domain"]) {
  const bad = all(`
    SELECT vd.day, vd.page_key, vd.visits AS want, COALESCE(SUM(d.visits), 0) AS got
      FROM visit_daily vd
      LEFT JOIN visit_daily_dim d ON d.day = vd.day AND d.page_key = vd.page_key AND d.dim = :dim
     GROUP BY vd.day, vd.page_key
     HAVING got <> want`, { dim });
  check(`dim '${dim}' sums to visit_daily.visits on every (day, page)`, bad.length, 0,
    bad.length ? `first mismatch: ${JSON.stringify(bad[0])} (${bad.length} rows)` : "");
}

console.log("\n=== section: json_each build vs json_extract check ===");
const labels = all(`SELECT DISTINCT value v FROM visit_daily_dim WHERE dim='section' ORDER BY v`).map((r) => r.v);
console.log(`  labels in rollup: ${labels.join(", ")}`);
for (const lab of labels) {
  const roll = one(`SELECT COALESCE(SUM(visits),0) v, COALESCE(SUM(metric),0) m
                      FROM visit_daily_dim WHERE dim='section' AND value = :lab`, { lab });
  /* json_extract with a literal path, on the raw rows, with the SAME guards. Note the JS the rollup
     replaces counted a visitor for a section present with value 0, so this must test IS NOT NULL,
     never truthiness.
     ⚠️ AN ARRAY BLOB IS ADDRESSED DIFFERENTLY. for-in over a parsed array yields its indices, so
     "[1,2,3]" contributes labels 0/1/2 — but json_extract reaches those as $[0], not $."0". Checking
     only the object path is how this verifier first agreed with a build that had silently dropped
     them. COALESCE covers both spellings for a numeric label. */
  const numeric = /^\d+$/.test(lab);
  const pathExpr = numeric
    ? `COALESCE(json_extract(sections, '$."${lab}"'), json_extract(sections, '$[${lab}]'))`
    : `json_extract(sections, '$."${lab}"')`;
  const raw = one(`SELECT COUNT(*) v, COALESCE(SUM(CAST(${pathExpr} AS INTEGER)),0) m
                     FROM visits
                    WHERE sections IS NOT NULL AND json_valid(sections)
                      AND json_type(sections) IN ('object','array')
                      AND ${pathExpr} IS NOT NULL`);
  check(`section '${lab}' visitors`, roll.v, raw.v);
  check(`section '${lab}' seconds (metric)`, roll.m, raw.m);
}
// the malformed / scalar / null rows must contribute NOTHING
const secRows = one(`SELECT COUNT(*) c FROM visits
   WHERE sections IS NOT NULL AND json_valid(sections) AND json_type(sections) IN ('object','array')`).c;
const secKeyed = one(`SELECT COUNT(*) c FROM (SELECT DISTINCT v.rowid FROM visits v, json_each(v.sections) j
   WHERE v.sections IS NOT NULL AND json_valid(v.sections) AND json_type(v.sections) IN ('object','array'))`).c;
check("only well-formed section objects/arrays contributed", secKeyed, secRows,
  "a malformed or scalar sections blob leaked into the rollup");

console.log("\n=== domain: UDF build vs plain host/site GROUP BY ===");
/* Rebuilt from the columns, not from the function: a storefront row is placed by its SITE, every
   other row by its host, and a row with neither is the legacy fallback. Both fallbacks land on the
   same domain string, so they are compared as one bucket and the legacy count is checked separately
   — that split is the whole point of the metric column here. */
const domRoll = all(`SELECT value d, SUM(visits) v, SUM(metric) legacy
   FROM visit_daily_dim WHERE dim='domain' GROUP BY 1 ORDER BY 1`);
console.log(`  rollup: ${domRoll.map((r) => `${r.d}=${r.v}(legacy ${r.legacy})`).join("  ")}`);
const byHost = all(`SELECT COALESCE(NULLIF(host,''), '(fallback)') h, COUNT(*) c
   FROM visits WHERE COALESCE(site,'') = '' GROUP BY 1 ORDER BY 1`);
console.log(`  raw non-storefront by host: ${byHost.map((r) => `${r.h}=${r.c}`).join("  ")}`);
check("vedroots.shop visits",
  (domRoll.find((r) => r.d === "vedroots.shop") || {}).v,
  (byHost.find((r) => r.h === "vedroots.shop") || {}).c);
check("storefront rows are placed by site, not host",
  domRoll.reduce((s, r) => s + r.v, 0) - (domRoll.find((r) => r.d === "vedroots.shop") || { v: 0 }).v,
  one("SELECT COUNT(*) c FROM visits WHERE COALESCE(site,'') <> '' OR COALESCE(host,'') <> 'vedroots.shop'").c);
check("legacy metric = rows with neither host nor site",
  domRoll.reduce((s, r) => s + r.legacy, 0),
  one("SELECT COUNT(*) c FROM visits WHERE COALESCE(host,'')='' AND COALESCE(site,'')=''").c);
check("a domain with no legacy rows is not flagged",
  (domRoll.find((r) => r.d === "vedroots.shop") || {}).legacy, 0);

console.log("\n=== traffic: the precedence branches, by direct predicate ===");
const tRoll = all(`SELECT value k, SUM(visits) v FROM visit_daily_dim WHERE dim='traffic' GROUP BY 1`);
const byType = {};
for (const r of tRoll) { const t = r.k.split("||")[0]; byType[t] = (byType[t] || 0) + r.v; }
console.log(`  types: ${Object.entries(byType).map(([k, v]) => `${k}=${v}`).join("  ")}`);
const engineOf = (t, e) => tRoll.filter((r) => r.k.startsWith(t + "||" + e + "||")).reduce((s, r) => s + r.v, 0);
// a gclid outranks everything, including a google.com/search referrer that would read as organic
check("gclid -> paid/Google Ads", engineOf("paid", "Google Ads"),
  one("SELECT COUNT(*) c FROM visits WHERE COALESCE(gclid,'') <> ''").c);
check("msclkid -> paid/Microsoft Ads (Bing)", engineOf("paid", "Microsoft Ads (Bing)"),
  one("SELECT COUNT(*) c FROM visits WHERE COALESCE(gclid,'')='' AND COALESCE(msclkid,'') <> ''").c);
check("fbclid+ig -> paid/Instagram Ads", engineOf("paid", "Instagram Ads"),
  one(`SELECT COUNT(*) c FROM visits WHERE COALESCE(gclid,'')='' AND COALESCE(msclkid,'')=''
        AND COALESCE(fbclid,'') <> ''
        AND (LOWER(COALESCE(referrer,'')) LIKE '%instagram%' OR LOWER(COALESCE(utm_source,'')) LIKE '%instagram%')`).c);
check("fbclid otherwise -> paid/Facebook Ads", engineOf("paid", "Facebook Ads"),
  one(`SELECT COUNT(*) c FROM visits WHERE COALESCE(gclid,'')='' AND COALESCE(msclkid,'')=''
        AND COALESCE(fbclid,'') <> ''
        AND NOT (LOWER(COALESCE(referrer,'')) LIKE '%instagram%' OR LOWER(COALESCE(utm_source,'')) LIKE '%instagram%')`).c);
// a non-paid medium on a utm campaign must be 'campaign', never 'paid'
check("non-paid utm_medium -> campaign", byType.campaign || 0,
  one(`SELECT COUNT(*) c FROM visits
        WHERE COALESCE(gclid,'')='' AND COALESCE(msclkid,'')='' AND COALESCE(fbclid,'')=''
          AND COALESCE(utm_source,'') <> ''
          AND utm_medium NOT IN ('cpc','ppc','paid','display','adwords','ads','ad')
          AND LOWER(COALESCE(referrer,'')) NOT LIKE '%chat.openai.com%'
          AND LOWER(COALESCE(referrer,'')) NOT LIKE '%perplexity%'`).c);
// keyword must survive into the value's third field for the rows that carry a utm_term
const withKw = tRoll.filter((r) => (r.k.split("||")[2] || "") !== "" && r.k.startsWith("paid||"))
  .reduce((s, r) => s + r.v, 0);
check("utm_term reaches the keyword field on paid rows", withKw > 0, true,
  "every paid bucket came back with an empty keyword — utm_term is not being read");

console.log(`\n${fail ? "FAIL" : "PASS"} ${pass}/${pass + fail} checks\n`);
process.exit(fail ? 1 : 0);
