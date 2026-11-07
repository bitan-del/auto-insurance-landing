/* ==========================================================================
   DELHIVERY pincode serviceability — read-only.

   One endpoint: GET /c/api/pin-codes/json/?filter_codes=<pin[,pin,…]> with an
   `Authorization: Token <token>` header. `filter_codes` is comma-separated, so we
   can resolve many pincodes in a single call. Response:
     { delivery_codes: [ { postal_code: { pin, city, district, state_code, cod,
       pre_paid, pickup, is_oda, … } }, … ] }
   An empty delivery_codes array for a pin = NOT serviceable.

   `is_oda` ("out of delivery area") = a remote/rural pincode — the strongest T4
   signal there is, and something an IP lookup can never tell us.

   Plain TLS to track.delhivery.com, so Node's fetch works (no curl shim). Every
   call is best-effort: on failure returns { ok:false, error } and never throws.
   ========================================================================== */

const BASE = "https://track.delhivery.com/c/api/pin-codes/json/";
const YN = (v) => String(v || "").trim().toUpperCase() === "Y";

// Fetch a batch of pincodes. Returns { ok, byPin } where byPin[pin] = normalized info,
// or { ok:false, error }. Unknown/blank pins simply won't appear in byPin.
export async function fetchPincodes(token, pins) {
  if (!token) return { ok: false, error: "Delhivery token not configured" };
  const clean = [...new Set((pins || []).map((p) => String(p || "").replace(/\D/g, "")).filter((p) => /^\d{6}$/.test(p)))];
  if (!clean.length) return { ok: true, byPin: {} };
  const url = BASE + "?filter_codes=" + encodeURIComponent(clean.join(","));
  try {
    const r = await fetch(url, { headers: { Authorization: "Token " + token, Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch { j = null; }
    if (!r.ok || !j) return { ok: false, error: `delhivery ${r.status}: ${text.slice(0, 120)}` };
    const byPin = {};
    (j.delivery_codes || []).forEach((row) => {
      const pc = (row && row.postal_code) || {};
      const pin = String(pc.pin || "").replace(/\D/g, "");
      if (!pin) return;
      byPin[pin] = {
        pin, serviceable: true,
        city: pc.city || "", district: pc.district || "", state: pc.state_code || pc.state || "",
        cod: YN(pc.cod), prepaid: YN(pc.pre_paid), pickup: YN(pc.pickup), oda: YN(pc.is_oda),
      };
    });
    return { ok: true, byPin };
  } catch (e) {
    return { ok: false, error: e.message || "delhivery fetch failed" };
  }
}

/* ---- NDR action (the only WRITE call we make) ------------------------------
   POST https://track.delhivery.com/api/p/update
     { data: [ { waybill, act, action_data:{…} } ] }
   act: "RE-ATTEMPT" (try again per our instruction) | "DEFER_DLV" (deliver on a
   later date) | "EDIT_DETAILS" (fix phone/address — pending packages only).
   Asynchronous: Delhivery replies with a UPL id, the action lands minutes later.

   Scope caveat: a token can only act on waybills booked on ITS OWN Delhivery
   account. If our fulfilment partner ships on their account this returns an
   auth/not-found error — so we hand the caller the raw response verbatim and let
   the NDR desk show exactly what Delhivery said instead of pretending it worked.
   -------------------------------------------------------------------------- */
export async function ndrAction(token, { waybill, act = "RE-ATTEMPT", date = "", remark = "" } = {}) {
  if (!token) return { ok: false, error: "Delhivery token not configured" };
  const wb = String(waybill || "").trim();
  if (!wb) return { ok: false, error: "waybill required" };
  const action_data = {};
  if (date) action_data.deferred_date = date;            // YYYY-MM-DD for DEFER_DLV
  if (remark) action_data.remark = String(remark).slice(0, 200);
  const body = { data: [{ waybill: wb, act, ...(Object.keys(action_data).length ? { action_data } : {}) }] };
  try {
    const r = await fetch("https://track.delhivery.com/api/p/update", {
      method: "POST",
      headers: { Authorization: "Token " + token, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch { j = null; }
    if (!r.ok) return { ok: false, error: `delhivery ndr ${r.status}: ${text.slice(0, 200)}`, raw: j || text };
    // Their success shape varies (upl id / request_id / per-waybill status) — pass it all back.
    return { ok: true, sent: body, raw: j || text };
  } catch (e) {
    return { ok: false, error: e.message || "delhivery ndr action failed" };
  }
}

// Convenience: one pincode -> its info (or null if not serviceable / error).
export async function fetchPincode(token, pin) {
  const r = await fetchPincodes(token, [pin]);
  if (!r.ok) return { ok: false, error: r.error };
  const p = String(pin || "").replace(/\D/g, "");
  const info = r.byPin[p];
  return { ok: true, info: info || { pin: p, serviceable: false } };
}

/* ---- Scan detail ----------------------------------------------------------
   Delhivery nests the per-scan trail as Shipment.Scans[].ScanDetail with keys
   ScanDateTime / ScanType / Scan / Instructions / ScannedLocation / StatusCode.
   Casing and nesting have drifted between account types, so every field is read
   through a list of aliases and an unknown shape degrades to blank, never throws.

   NOTE (documented limitation): the Track API does NOT return the delivery agent
   (field executive) name or phone. No courier public API does. Those are captured
   operationally in the portal (fe_agents) — see the NDR desk in server.js.
   -------------------------------------------------------------------------- */
const pick = (o, keys) => { for (const k of keys) { if (o && o[k] != null && String(o[k]).trim()) return String(o[k]).trim(); } return ""; };
export function scansOf(shipment) {
  const s = shipment || {};
  const raw = Array.isArray(s.Scans) ? s.Scans : (Array.isArray(s.scans) ? s.scans : []);
  return raw.map((x) => {
    const d = (x && (x.ScanDetail || x.scan_detail || x.scandetail)) || x || {};
    return {
      at: pick(d, ["ScanDateTime", "StatusDateTime", "scan_date_time", "date"]),
      status: pick(d, ["Scan", "Status", "scan", "status"]),
      type: pick(d, ["ScanType", "StatusType", "scan_type"]),
      location: pick(d, ["ScannedLocation", "ScanLocation", "StatusLocation", "scanned_location", "location"]),
      instructions: pick(d, ["Instructions", "instructions", "Remarks", "remark"]),
      nsl: pick(d, ["StatusCode", "NSLCode", "ScanNslCode", "nsl_code"]),
    };
  }).filter((v) => v.at || v.status)
    .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
}
// A scan that says "the courier tried and failed" — i.e. an NDR attempt.
export const isUndelivered = (scan) => {
  /* Deliberately NOT keyed on ScanType "UD". Measured against this account's live Track feed, UD is
     written on "In Transit" (609), "Manifested" (88), "Dispatched" (66) and "Pending" (46) as well
     as on real failures — it marks a non-terminal scan, not an undelivered one. Trusting the code
     counted ordinary movement as failed attempts and inflated every NDR attempt count. The status
     and instructions text is the only signal that actually distinguishes a failed knock. */
  const s = String((scan && scan.status) || "") + " " + String((scan && scan.instructions) || "");
  return /undeliver|not deliver|non.?deliver|attempt.*fail|fail.*attempt|customer not available|refus/i.test(s);
};
/* The scan that ends the parcel's journey at the customer. Undelivered is tested FIRST because the
   word "Undelivered" contains "delivered" and would otherwise match. */
export const isDelivered = (scan) => {
  if (isUndelivered(scan)) return false;
  const t = String((scan && scan.type) || "").toUpperCase();
  if (t === "DL") return true;
  return /^\s*deliver(ed)?\b/i.test(String((scan && scan.status) || ""));
};
/* The scan that proves the parcel physically left our side — the point a transit clock may start.
   A manifest is deliberately NOT movement: it is a label being generated, and starting the clock
   there measures our dispatch queue rather than the courier, which is the exact mistake the CRM
   clock was making. Pickup, in-transit, out-for-delivery and both end states all count. */
export const isMovement = (scan) => {
  /* An attempt at the door is movement by definition, and this must be tested BEFORE the text
     patterns: a courier that writes only "Delivered to consignee" or "Undelivered" with no status
     code matches none of the transit wording below, and the parcel would then look like it had an
     end state but never moved — undercounting exactly the parcels we can measure. */
  if (isDelivered(scan) || isUndelivered(scan)) return true;
  const t = String((scan && scan.type) || "").toUpperCase();
  const s = String((scan && scan.status) || "");
  /* Nothing before the parcel leaves counts. "Pending" is bare in this feed (46 scans) and sits
     with Manifested at the start of the trail, so it is excluded by text — the ScanType cannot be
     used to tell these apart, as UD covers all of them. */
  if (/manifest|not picked|pending|label/i.test(s)) return false;
  if (t === "MN" || t === "PP") return false;
  if (t === "IT" || t === "OO" || t === "RT") return true;
  return /pick(ed)?.?up|in.?transit|dispatch|out for delivery|received at|bag|shipment booked/i.test(s);
};
// A delivery attempt at the door: either it landed, or the courier tried and failed.
export const isAttempt = (scan) => isDelivered(scan) || isUndelivered(scan);

// ---- Shipment tracking (Track API) ----
// Look up shipment(s) by client reference id(s) (our order ref) OR by waybill(s).
// Returns the raw Delhivery response so callers can adapt to the exact shape.
// Endpoint: GET https://track.delhivery.com/api/v1/packages/json/?ref_ids=... (or ?waybill=...)
export async function trackShipments(token, { refs, waybills } = {}) {
  if (!token) return { ok: false, error: "Delhivery token not configured" };
  const list = (x) => [...new Set([].concat(x || []).map((v) => String(v || "").trim()).filter(Boolean))];
  const refIds = list(refs), wbs = list(waybills);
  if (!refIds.length && !wbs.length) return { ok: true, shipments: [], raw: null };
  const qs = wbs.length ? "waybill=" + encodeURIComponent(wbs.join(",")) : "ref_ids=" + encodeURIComponent(refIds.join(","));
  const url = "https://track.delhivery.com/api/v1/packages/json/?" + qs;
  try {
    const r = await fetch(url, { headers: { Authorization: "Token " + token, Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch { j = null; }
    if (!r.ok || !j) return { ok: false, error: `delhivery track ${r.status}: ${text.slice(0, 160)}` };
    // Normalize the common shape: { ShipmentData: [ { Shipment: {...} } ] }
    const arr = Array.isArray(j.ShipmentData) ? j.ShipmentData : [];
    const shipments = arr.map((x) => {
      const s = (x && x.Shipment) || x || {};
      const st = s.Status || {};
      const scans = scansOf(s);
      // NDR attempts = how many times a courier scan said "undelivered". StatusType "UD" is
      // Delhivery's undelivered code; the free-text fallbacks cover other spellings/couriers.
      const attempts = scans.filter((v) => isUndelivered(v)).length;
      const lastNdr = [...scans].reverse().find((v) => isUndelivered(v)) || null;
      const lastScan = scans.length ? scans[scans.length - 1] : null;
      return {
        waybill: s.AWB || s.Waybill || s.waybill || "",
        ref: s.ReferenceNo || s.OrderId || s.order_id || "",
        status: st.Status || st.status || "",
        statusType: st.StatusType || "",
        statusAt: st.StatusDateTime || "",
        // Where the parcel physically is, and what the courier last wrote on it. The Track API
        // gives us this per scan — it is the only real "which location" signal available.
        location: (st.StatusLocation || (lastScan && lastScan.location) || ""),
        instructions: st.Instructions || (lastScan && lastScan.instructions) || "",
        nsl: st.NSLCode || (lastScan && lastScan.nsl) || "",
        edd: s.ExpectedDeliveryDate || s.PromisedDeliveryDate || "",
        courier: "Delhivery",
        attempts,
        ndrReason: lastNdr ? (lastNdr.instructions || lastNdr.status || "") : "",
        ndrAt: lastNdr ? lastNdr.at : "",
        scans,
      };
    });
    return { ok: true, shipments, raw: j };
  } catch (e) {
    return { ok: false, error: e.message || "delhivery track failed" };
  }
}
