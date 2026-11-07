/* ==========================================================================
   CRM fulfillment (Skygain rootpanel "source-report") — dispatch/delivery status.

   The CRM tracks every order's fulfillment lifecycle (Approval Pending →
   Confirm → Pickup → In-transit → Delivered / Canceled), keyed to our orders
   two ways:
     - it_easy_other_order_id  "s373434"  ↔ our Shopify order name "#373434"
     - it_easy_marketer_publisher note     contains our "Local id NH-XXXXXX"
   So we can join CRM status back onto our leads by Shopify name OR our order id.

   Read-only. Token is admin-set (DB settings) — the report URL carries it as a
   query param (their API design). Every call is best-effort: on failure returns
   { ok:false, error } and never throws, so the admin dashboard can't break.
   ========================================================================== */

const DEFAULT_URL = "https://rootpanel.skygainnutricare.com/backend/web/chatgpt/source-report";
const digits = (s) => String(s || "").replace(/\D/g, "");

// Lifecycle bucket from a free-text status. Regex-based so it survives new CRM
// vocabulary. Order matters: RTO/return (even "RTO Delivered…") is a LOSS, checked
// before the generic "delivered"; and "out for delivery" / "undelivered" / failed
// attempts contain the substring "deliver" but are NOT delivered, so they're caught
// before the generic "deliver" match too.
export const bucketOf = (status) => {
  const s = String(status || "").toLowerCase();
  if (!s) return "pre_dispatch";
  if (/rto|return/.test(s)) return "cancelled";                              // returned to origin = lost
  if (/cancel/.test(s)) return "cancelled";
  /* "Delivered after failed attempt" / "Delivered on 2nd attempt" are DELIVERIES, but the
     failed-attempt alternation below used to swallow them and book them as still-in-transit — so a
     genuine delivery was never recognised, understating delivered and the NDR-saved payout. The
     past-tense word "delivered", with no negation in front of it, settles it first. */
  if (/\bdelivered\b/.test(s) && !/undeliver|not deliver|non.?deliver|un-?deliver/.test(s)) return "delivered";
  // not-yet-delivered states that still contain "deliver" — keep them in transit
  if (/out for deliver|undeliver|not deliver|non.?deliver|deliver.*(fail|attempt)|(fail|attempt).*deliver/.test(s)) return "in_transit";
  if (/deliver/.test(s)) return "delivered";                                 // now only genuine deliveries
  if (/transit|pickup|picked|manifest|ship|dispatch|out for/.test(s)) return "in_transit";
  return "pre_dispatch";                                                     // approval pending / confirm / hold
};

// True only for the "out for delivery" leg (the courier is at/near the door today) — a subset
// of the in_transit bucket, used to fire the OFD "be available / keep change ready" message.
export const isOutForDelivery = (status) => /out\s*for\s*deliver|ofd\b/i.test(String(status || ""));

// Find a value in a raw CRM row by fuzzy key match (the CRM's exact field names for the AWB /
// courier aren't documented to us). An explicit override key (from settings) wins if given.
function pickField(row, override, re) {
  if (override && row[override] != null && String(row[override]).trim()) return String(row[override]).trim();
  for (const k of Object.keys(row)) {
    if (re.test(k) && row[k] != null && String(row[k]).trim()) return String(row[k]).trim();
  }
  return "";
}
let _loggedCrmKeys = false;   // dump the raw key list once, so we can learn the real AWB field name

/**
 * Fetch the full fulfillment report (paginated) since N days ago, indexed for joins.
 * @returns { ok, total, counts, byShopify, byLocalId, sinceDays, fetchedAt } | { ok:false, error }
 */
/* The CRM sends timestamps with no timezone ("2026-07-20 18:30:00"). Date.parse() then reads them
   as the SERVER's zone (UTC in production), and the dashboard adds +5:30 on top to get an IST day —
   so an evening dispatch was double-shifted onto the next IST day and could fall out of a range
   entirely. Stamp the offset the CRM actually means (+05:30) so every consumer gets a real instant. */
function crmTime(v) {
  const s = String(v || "").trim();
  if (!s) return "";
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s)) return s;              // already carries a zone
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)/);
  return m ? `${m[1]}T${m[2]}${m[2].length === 5 ? ":00" : ""}+05:30` : s;
}

/* maxPages 100 x limit 100 = 10,000 shipments. The old cap was 20 pages (2,000) against a 60-day
   window: at ~1,000 orders a month the feed itself was being cut off, which made "dispatched" quietly
   smaller than reality with no error anywhere. `truncated` is returned so the UI can admit it if we
   ever hit the new ceiling too. */
export async function fetchFulfillment({ config, sinceDays = 60, maxPages = 100 } = {}) {
  const crm = (config && config.crm) || {};
  const token = crm.token;
  const base = crm.url || DEFAULT_URL;
  if (!token) return { ok: false, error: "CRM not configured (token required)" };
  const since = new Date(Date.now() - sinceDays * 86400000).toISOString().slice(0, 10) + " 00:00:00";
  const rows = [];
  let truncated = false;
  try {
    for (let page = 1; page <= maxPages; page++) {
      const url = `${base}?token=${encodeURIComponent(token)}&since=${encodeURIComponent(since)}&page=${page}&limit=100`;
      const r = await fetch(url, { method: "GET" });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.success === false) throw new Error((j && (j.message || j.error)) || ("CRM HTTP " + r.status));
      const data = j.data || [];
      data.forEach((x) => rows.push(x));
      // Their paginator advertises the next page as `next_page_url`; a full page with no such hint
      // still means "there is probably more", so keep going rather than stopping silently.
      const more = j.next_page_url || data.length >= 100;
      if (!more || data.length === 0) break;
      if (page === maxPages) truncated = true;
    }
  } catch (e) {
    return { ok: false, error: e.message || "CRM fetch failed" };
  }

  const awbKey = (crm.awbField || "").trim();
  const courierKey = (crm.courierField || "").trim();
  const eddKey = (crm.eddField || "").trim();
  const norm = (row) => ({
    status: row.it_easy_order_status_name || "",
    bucket: bucketOf(row.it_easy_order_status_name || ""),
    ofd: isOutForDelivery(row.it_easy_order_status_name || ""),
    statusId: row.it_easy_order_status_id,
    amount: Number(row.it_easy_ordered_amount) || 0,
    created: crmTime(row.it_easy_created_time),
    updated: crmTime(row.it_easy_updated_time || row.it_easy_created_time),
    crmId: row.it_easy_order_id || "",
    // digits-only, but a 1-3 digit remnant is not an order number — indexing it invites FALSE
    // matches (any lead whose shopify_order digitises to the same scrap would join to it)
    shopify: (() => { const d = digits(row.it_easy_other_order_id); return d.length >= 4 ? d : ""; })(),
    // the customer's phone, if the CRM sends one under any of its usual names: the last-resort join
    // key for shipments whose Shopify id / local id never made it across
    phone: digits(pickField(row, (crm.phoneField || "").trim(), /phone|mobile|contact|whats|cust.?no/i)).slice(-10),
    // tracking (Feature 1) — fuzzy-matched from the raw row until the CRM's exact field is known
    awb: pickField(row, awbKey, /awb|waybill|way_?bill|tracking.?(id|no|num)|docket|lr.?no|consignment/i),
    courier: pickField(row, courierKey, /courier|carrier|logistic|transporter|partner_?name|shipping.?(company|partner)/i),
    edd: pickField(row, eddKey, /edd|expected.?deliver|promise.?date|estimated.?deliver/i),
  });

  // One-time: dump the raw field names so we can discover the CRM's real AWB/courier keys.
  if (!_loggedCrmKeys && rows.length) {
    _loggedCrmKeys = true;
    try { console.log("[crm] raw row keys:", Object.keys(rows[0]).join(", ")); } catch {}
  }

  const byShopify = {}, byLocalId = {}, byPhone = {};
  const counts = {}, buckets = {};
  const records = [];
  /* Index build used to be last-write-wins: with two CRM rows for one order (a re-booking after an
     RTO, a split shipment, a duplicate import) whichever appeared last in page order won, which
     could be the STALER row. Keep the most recently updated one instead. */
  const fresher = (a, b) => {
    if (!a) return true;
    const ta = Date.parse(a.updated || a.created || 0) || 0;
    const tb = Date.parse(b.updated || b.created || 0) || 0;
    return tb >= ta;
  };
  rows.forEach((row) => {
    const n = norm(row);
    n.localId = (String(row.it_easy_marketer_publisher || "").match(/NH-\d{4,}/) || [""])[0];
    n.raw = row;   // the row exactly as Skygain sent it — served by /api/admin/crm-raw for checking against the rootpanel
    records.push(n);
    counts[n.status || "Unknown"] = (counts[n.status || "Unknown"] || 0) + 1;
    buckets[n.bucket] = (buckets[n.bucket] || 0) + 1;
    if (n.shopify && fresher(byShopify[n.shopify], n)) byShopify[n.shopify] = n;
    if (n.localId && fresher(byLocalId[n.localId], n)) byLocalId[n.localId] = n;
    if (/^\d{10}$/.test(n.phone) && fresher(byPhone[n.phone], n)) byPhone[n.phone] = n;
  });

  // sampleRaw: the first raw CRM row (all field names + values) so the admin can discover the
  // CRM's exact AWB/courier field names and set the awbField/courierField overrides.
  return { ok: true, sinceDays, total: rows.length, truncated, counts, buckets,
    byShopify, byLocalId, byPhone, phoneKeys: Object.keys(byPhone).length,
    records, sampleRaw: rows[0] || null, fetchedAt: new Date().toISOString() };
}

/* Join a CRM shipment onto one of our lead rows. Key order is strongest-first, and each match
   records HOW it matched so the dashboard can report join quality instead of asserting it:
     1 our own NH- order id, which we stamp into the Shopify order note
     2 the Shopify order number (digits), needing >=4 digits so a scrap can't false-match
     3 the customer's phone — last resort, only when the CRM sends a phone field, and only for a
       clean 10-digit match. Weak on repeat buyers, so it is tried last and flagged as weak. */
export function statusForLead(fulfillment, lead) {
  if (!fulfillment || !fulfillment.ok || !lead) return null;
  const oid = lead.order_id || "";
  if (oid && fulfillment.byLocalId[oid]) return { ...fulfillment.byLocalId[oid], matchedBy: "localId" };
  const sh = digits(lead.shopify_order);
  if (sh.length >= 4 && fulfillment.byShopify[sh]) return { ...fulfillment.byShopify[sh], matchedBy: "shopify" };
  const ph = digits(lead.phone).slice(-10);
  if (fulfillment.byPhone && /^\d{10}$/.test(ph) && fulfillment.byPhone[ph]) {
    return { ...fulfillment.byPhone[ph], matchedBy: "phone", weakMatch: true };
  }
  return null;
}
