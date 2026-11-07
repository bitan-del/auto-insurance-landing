#!/usr/bin/env node
/* Do the NEW order-side aggregates match the raw rows?
 *
 * Independent by CONSTRUCTION: every predicate is spelled out here in SQL from the definitions in
 * server.js, NOT by calling the nh_* UDFs the endpoint uses. So a disagreement means one of the two
 * spellings is wrong, and that is exactly the thing worth being told about.
 *
 *   isShopifyRef      /^#?\d{3,}$/  ->  GLOB on an optional '#' then 3+ digits, trimmed
 *   saidNoOnCall      denied OR confirm_state='cancelled_by_customer' OR lower(confirm_reply)='no'
 *                     OR ai_call_status='cancelled'
 *   saidYesOnCall     confirm_reply='yes' OR confirm_state='ready_to_deliver'
 *                     OR ai_call_status='confirmed' OR ofd_reply='yes'
 *   isPendingRecovery recovered_step4 AND status='completed'
 *                     AND confirm_state='confirmation_sent' AND NOT denied
 *
 * Only page=all is checked: page attribution needs nh_page_key, and reimplementing visitPagePath
 * here would be a second copy of the very thing under test.
 *
 * Usage: node verify-orderside.js <db> <base> <user> <pass>
 */
const { DatabaseSync } = require("node:sqlite");
const [dbPath, base, user, pass] = process.argv.slice(2);
const db = new DatabaseSync(dbPath, { readOnly: true });

let ok = 0, bad = 0;
const check = (name, got, want) => {
  const same = JSON.stringify(got) === JSON.stringify(want);
  same ? ok++ : bad++;
  console.log(`  ${same ? "PASS" : "FAIL"}  ${name}${same ? "" : `\n          served ${JSON.stringify(got)}\n          raw    ${JSON.stringify(want)}`}`);
};

const IST = 5.5 * 3600000;
const istDay = (ms) => new Date(ms + IST).toISOString().slice(0, 10);
const istMid = (d) => Date.parse(d + "T00:00:00.000Z") - IST;

/* The predicates, spelled out rather than called.
   ⚠️ EVERY ONE IS WRAPPED IN COALESCE(..., 0), and that is not defensive noise. SQLite is
   three-valued: `1 AND NULL` is NULL, and `NOT NULL` is NULL, which a WHERE clause treats as false —
   so the naive spelling of isPendingRecovery silently DROPPED the 469 rows with recovered_step4=1
   and a NULL confirm_state, and this verifier failed the endpoint for it on every window. JS has no
   such rule: `1 && null` is falsy, full stop. The endpoint is not exposed to this (its predicates are
   UDFs returning 0 or 1); a hand-written SQL paraphrase very much is. */
const bool = (e) => `COALESCE(${e}, 0)`;
const REF = "TRIM(COALESCE(shopify_order,'')) GLOB '#[0-9][0-9][0-9]*' OR TRIM(COALESCE(shopify_order,'')) GLOB '[0-9][0-9][0-9]*'";
const NO = bool("COALESCE(denied,0) OR confirm_state='cancelled_by_customer' OR LOWER(COALESCE(confirm_reply,''))='no' OR ai_call_status='cancelled'");
const YES = bool("confirm_reply='yes' OR confirm_state='ready_to_deliver' OR ai_call_status='confirmed' OR ofd_reply='yes'");
const PEND = bool("COALESCE(recovered_step4,0) AND status='completed' AND confirm_state='confirmation_sent' AND NOT COALESCE(denied,0)");
// ⚠️ GLOB '#[0-9][0-9][0-9]*' matches "#12345abc" too, which the regex would not. Anchor with a
// NOT-GLOB on any trailing non-digit, so this really is the same set.
const REF_STRICT = bool(`(${REF}) AND NOT TRIM(COALESCE(shopify_order,'')) GLOB '*[^#0-9]*'`);

const ORDERS = `FROM leads WHERE status='completed' AND NOT ${PEND}
  AND substr(COALESCE(session_id,''),1,8) <> 'shopify:'
  AND COALESCE(NULLIF(converted_at,''), created_at) >= :from
  AND COALESCE(NULLIF(converted_at,''), created_at) < :to`;

async function main() {
  const login = await fetch(base + "/admin/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user, pass }),
  });
  const cookie = (login.headers.getSetCookie() || []).map((c) => c.split(";")[0]).join("; ");

  for (const days of [1, 7, 30, 90]) {
    const j = await (await fetch(`${base}/api/admin/analytics?days=${days}`, { headers: { cookie } })).json();
    const endDay = istDay(Date.now());
    const startDay = istDay(istMid(endDay) - (days - 1) * 86400000);
    const w = { from: new Date(istMid(startDay)).toISOString(), to: new Date(istMid(endDay) + 86400000).toISOString() };
    console.log(`\n=== days=${days} ===`);

    const g = db.prepare(`SELECT
      COUNT(*) n,
      COALESCE(SUM(CASE WHEN denied THEN 1 ELSE 0 END),0) q_denied,
      COALESCE(SUM(CASE WHEN denied THEN COALESCE(amount,0) ELSE 0 END),0) q_denied_val,
      COALESCE(SUM(CASE WHEN COALESCE(shopify_order,'') <> '' THEN 1 ELSE 0 END),0) q_synced,
      COALESCE(SUM(CASE WHEN COALESCE(shopify_order,'') <> '' THEN COALESCE(amount,0) ELSE 0 END),0) q_synced_val,
      COALESCE(SUM(CASE WHEN recovered_cod OR recovered_step4 OR COALESCE(converted_by,'') <> '' THEN 1 ELSE 0 END),0) q_recov,
      COALESCE(SUM(CASE WHEN ${REF_STRICT} THEN 1 ELSE 0 END),0) ref_n,
      COALESCE(SUM(CASE WHEN ${REF_STRICT} THEN COALESCE(amount,0) ELSE 0 END),0) ref_val,
      COALESCE(SUM(CASE WHEN ${REF_STRICT} AND denied THEN 1 ELSE 0 END),0) ref_denied,
      COALESCE(SUM(CASE WHEN NOT (${REF_STRICT}) AND NOT ${NO} THEN 1 ELSE 0 END),0) unsync_n,
      COALESCE(SUM(CASE WHEN NOT (${REF_STRICT}) AND NOT ${NO} THEN COALESCE(amount,0) ELSE 0 END),0) unsync_val,
      COALESCE(SUM(CASE WHEN (${REF_STRICT}) AND NOT ${NO} THEN 1 ELSE 0 END),0) sy_asked,
      COALESCE(SUM(CASE WHEN (${REF_STRICT}) AND NOT ${NO} AND ${YES} THEN 1 ELSE 0 END),0) sy_yes,
      COALESCE(SUM(CASE WHEN (${REF_STRICT}) AND NOT ${NO} AND ${YES} THEN COALESCE(amount,0) ELSE 0 END),0) sy_yes_val,
      COALESCE(SUM(CASE WHEN ${NO} THEN 1 ELSE 0 END),0) no_n
      ${ORDERS}`).get(w);

    const q = j.ordersQuality;
    check("ordersQuality.rows", q.rows, Number(g.n));
    check("ordersQuality.denied", q.denied, Number(g.q_denied));
    check("ordersQuality.deniedValue", q.deniedValue, Number(g.q_denied_val));
    check("ordersQuality.synced", q.synced, Number(g.q_synced));
    check("ordersQuality.syncedValue", q.syncedValue, Number(g.q_synced_val));
    check("ordersQuality.unsynced", q.unsynced, Number(g.n) - Number(g.q_synced));
    check("ordersQuality.recoveries", q.recoveries, Number(g.q_recov));

    const ss = j.shopifySync;
    check("shopifySync.syncedFromLanding", ss.syncedFromLanding, Number(g.ref_n));
    check("shopifySync.syncedFromLandingRevenue", ss.syncedFromLandingRevenue, Number(g.ref_val));
    check("shopifySync.unsyncedOrders", ss.unsyncedOrders, Number(g.unsync_n));
    check("shopifySync.unsyncedRevenue", ss.unsyncedRevenue, Number(g.unsync_val));
    check("shopifySync.syncedDenied", ss.syncedDenied, Number(g.ref_denied));
    // the reconciliation the card exists for
    check("shopifySync.expected == synced + unsynced",
      ss.expectedOrders, ss.syncedOrders + ss.unsyncedOrders);
    check("shopifySync.series sums to syncedFromLanding",
      ss.series.reduce((s, r) => s + r.synced, 0) - ss.nativeOrders, Number(g.ref_n));

    const sy = j.totals.saidYes;
    check("saidYes.asked", sy.asked, Number(g.sy_asked));
    check("saidYes.yes", sy.yes, Number(g.sy_yes));
    check("saidYes.value", sy.value, Number(g.sy_yes_val));
    check("saidYes.base == asked + storefront", sy.base, sy.asked + sy.storefront);
    check("segments.saidno.count", j.segments.saidno.count, Number(g.no_n));

    // whole-site totals ignore the page filter and drop declines, keeping recoveries
    const st = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) rev ${ORDERS} AND NOT ${NO}`).get(w);
    check("siteTotals.orders", j.siteTotals.orders, Number(st.n) + j.mainSite.orders);

    // dupes: consecutive same phone+amount within 10 minutes
    const dup = db.prepare(`SELECT COUNT(*) n FROM (
      SELECT (julianday(t) - julianday(LAG(t) OVER (PARTITION BY k ORDER BY t))) * 86400.0 gap FROM (
        SELECT substr(replace(replace(replace(replace(COALESCE(phone,''),'-',''),' ',''),'(',''),')',''), -10) || '|' || COALESCE(amount,0) k,
               COALESCE(NULLIF(converted_at,''), created_at) t
        ${ORDERS} AND COALESCE(phone,'') <> '')) WHERE gap IS NOT NULL AND gap <= 600`).get(w);
    check("ordersQuality.dupes", q.dupes, Number(dup.n));

    // previous period: the deliberately looser definition, reproduced
    const pw = {
      pfrom: new Date(istMid(startDay) - days * 86400000).toISOString(),
      pto: new Date(istMid(startDay)).toISOString(),
    };
    const pv = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) rev FROM leads
      WHERE status='completed' AND substr(COALESCE(session_id,''),1,8) <> 'shopify:'
        AND COALESCE(NULLIF(converted_at,''), created_at) >= :pfrom
        AND COALESCE(NULLIF(converted_at,''), created_at) < :pto`).get(pw);
    /* prev.orders = landing + the previous window's storefront orders. Storefront orders come from
       Shopify's API, not this database, so they are only separable when there are none — which is
       the case whenever the token is absent, as in this rig. Assert equality then, and the
       one-directional bound otherwise, rather than pretending to know the split. */
    const noShopify = j.mainSite.orders === 0 && j.shopifySync.shopReport.orders === 0;
    if (noShopify) {
      check("prev.orders (no storefront data: exact)", j.prev.orders, Number(pv.n));
      check("prev.revenue (no storefront data: exact)", j.prev.revenue, Number(pv.rev));
    } else {
      check("prev.orders >= landing-only raw count", j.prev.orders >= Number(pv.n), true);
    }
    check("prev.aov == revenue/orders", j.prev.aov,
      j.prev.orders ? Math.round(j.prev.revenue / j.prev.orders) : 0);
  }
  console.log(`\n${bad ? "FAIL" : "PASS"} ${ok}/${ok + bad} checks\n`);
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
