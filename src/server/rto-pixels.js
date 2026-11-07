/* ==========================================================================================
   RTO-QUALITY AUDIENCE PIXELS — two server-side custom events whose only job is to feed Meta
   lookalikes of the customers who DON'T cost us money.

   WHY THIS EXISTS
   Ad optimisation on "Purchase" treats every order as equally good. It is not: a COD order that
   comes back as RTO cost us forward shipping, handling and the ad spend that bought it, and
   returned nothing. The two cohorts below are the orders that actually worked, so a lookalike
   built on them prospects for people who behave the same way.

     1 LowRTORisk     — Shiprocket scored this order "low" for return-to-origin. They score across
                        ALL their merchants, so they see what one store cannot: a pincode that
                        returns parcels, a number that has refused delivery before.
     2 OrderDelivered — the parcel was actually received. The strongest signal we have, because
                        nothing about the delivery is a prediction any more. It happened.

   WHY BOTH ARE SERVER-SIDE AND NOT BROWSER PIXELS
   Neither of these facts is known while the customer is on the site:
     - the RTO score arrives on Shiprocket's order webhook, server-to-server. No browser involved.
     - delivery happens DAYS after the session ended. There is no page left to fire from.
   So there is no fbq() version of either event. They can only go through the Conversions API.

   WHY CUSTOM EVENTS ON THE EXISTING PIXEL, NOT NEW PIXEL IDS
   A lookalike is built from a Custom Audience, and a Custom Audience can be defined by a custom
   event name + parameter on the pixel we already have. Minting separate pixel ids would split the
   conversion history three ways, start each new pixel with no learning, and buy nothing that a
   custom event does not already give us.

   WHAT IS DELIBERATELY NOT SENT
   No client_ip_address, no client_user_agent, no _fbp / _fbc on either event. The obvious thing to
   do is forward the incoming request's IP — but on the Shiprocket webhook that IP is SHIPROCKET'S
   SERVER, not the customer, and on the delivered sweep there is no request at all. Handing Meta a
   datacentre IP as the buyer's location is worse than sending nothing: it corrupts match quality
   and geo-attribution for the very audience we are trying to build cleanly. The lead's own stored
   IP is no better on the delivered event, where it is days stale. Hashed phone + name + city +
   state + pincode is a strong match set in India on its own, so we send that and nothing false.

   SAFE BY CONSTRUCTION
   sendCapiEvent() is a no-op that never throws while META_CAPI_TOKEN is unset, and every call here
   is fire-and-forget. Nothing in this file can fail an order, a webhook or a CRM refresh.
   ========================================================================================== */
import crypto from "node:crypto";
import { sendCapiEvent } from "./capi.js";

/* The two audience labels. These strings are the contract with Ads Manager — the Custom Audience
   rule matches on rto_label, so RENAMING ONE ORPHANS THE AUDIENCE BUILT ON IT. Add, don't rename. */
export const RTO_LABELS = {
  LOW_RISK: "low_risk_shiprocket",
  DELIVERED: "delivered_confirmed",
};

export const RTO_EVENTS = {
  LOW_RISK: "LowRTORisk",
  DELIVERED: "OrderDelivered",
};

/* action_source "other": neither event is a browser action, and "other" is the one value that does
   not require an event_source_url we would have to invent. Custom Audiences are built from the
   event name + custom_data regardless of action_source, so this costs us nothing. */
const ACTION_SOURCE = "other";

const digits10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);

/* The PII we can honestly vouch for, pulled off our own lead row. capi.js does the Meta
   normalisation and hashing — this only decides WHICH fields are real enough to send. */
function userFromLead(lead) {
  const parts = String(lead.name || "").trim().split(/\s+/).filter(Boolean);
  return {
    phone: lead.phone || "",
    email: lead.email || "",
    firstName: parts[0] || "",
    lastName: parts.slice(1).join(" "),
    city: lead.city || lead.gps_city || lead.wa_city || "",
    state: lead.state || lead.gps_state || "",
    zip: lead.pincode || lead.gps_pincode || lead.wa_pincode || "",
    country: "in",
    sessionId: lead.session_id || "",
  };
}

/* ---------------------------------------------------------------------------------------------
   1) LOW RTO RISK — fired from the Shiprocket order webhook, where rto_prediction lands.

   event_id is derived from the order id, so a webhook Shiprocket retries (they do) dedupes at
   Meta's end even if our own DB stamp never got written. Idempotency does not depend on us.
   --------------------------------------------------------------------------------------------- */
export function sendLowRiskPixel({ config, lead, orderId, amount, pack, payment, risk }) {
  if (!lead) return Promise.resolve({ skipped: true, reason: "no lead" });
  const value = Number(amount) || Number(lead.amount) || 0;
  return sendCapiEvent({
    config,
    eventName: RTO_EVENTS.LOW_RISK,
    eventId: String(orderId || lead.order_id || lead.session_id || "") + "_lowrisk",
    actionSource: ACTION_SOURCE,
    user: userFromLead(lead),
    custom: {
      currency: "INR",
      value,
      rto_label: RTO_LABELS.LOW_RISK,
      risk_source: "shiprocket",
      // the raw verdict alongside our label, so a later "was medium worth including?" is answerable
      // from the event data instead of a guess
      rto_prediction: String(risk || "low"),
      pack: String(pack || lead.pack || ""),
      payment: String(payment || lead.payment || ""),
    },
  });
}

/* ---------------------------------------------------------------------------------------------
   2) DELIVERED — fired when the CRM's status for an order first becomes a delivered bucket.

   `record` is the normalised CRM shipment (crm.js norm()), used only for the delivery timestamp
   and courier. The money comes off OUR lead row, never the CRM's amount: the CRM figure includes
   the courier's COD fee, so trusting it would inflate the audience's value signal.
   --------------------------------------------------------------------------------------------- */
export function sendDeliveredPixel({ config, lead, record }) {
  if (!lead) return Promise.resolve({ skipped: true, reason: "no lead" });
  const value = Number(lead.amount) || 0;
  return sendCapiEvent({
    config,
    eventName: RTO_EVENTS.DELIVERED,
    eventId: String(lead.order_id || lead.session_id || "") + "_delivered",
    actionSource: ACTION_SOURCE,
    user: userFromLead(lead),
    custom: {
      currency: "INR",
      value,
      rto_label: RTO_LABELS.DELIVERED,
      pack: String(lead.pack || ""),
      payment: String(lead.payment || ""),
      courier: String((record && record.courier) || ""),
      crm_status: String((record && record.status) || ""),
      // whether this one ALSO carried a low Shiprocket score, so the overlap between the two
      // audiences is visible in Ads Manager rather than something to go and join by hand
      sr_rto_risk: String(lead.sr_rto_risk || ""),
    },
  });
}

/* ---------------------------------------------------------------------------------------------
   SEED EXPORT — hashed Customer List rows.

   Meta rejects any CAPI event whose event_time is more than 7 DAYS old, so the orders already
   delivered cannot be replayed as events to seed the audience. A Customer List upload is the
   supported path for history, and a lookalike needs ~1,000+ people before Meta will build a
   reliable one — which the live events alone would take weeks to reach.

   Hashing: phone / name / city / state / pincode are SHA-256'd after Meta's normalisation, which
   is what "pre-hashed upload" expects. country stays plaintext 2-letter, per Meta's customer-list
   schema. Nothing here leaves the server on its own — it is served to an authenticated admin who
   uploads it themselves.
   --------------------------------------------------------------------------------------------- */
const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const hashed = (v) => { const s = String(v || "").trim().toLowerCase(); return s ? sha256(s) : ""; };
const hashedAlpha = (v) => { const s = String(v || "").trim().toLowerCase().replace(/[^a-z]/g, ""); return s ? sha256(s) : ""; };

export const AUDIENCE_CSV_HEADER = "phone,fn,ln,ct,st,zip,country";

/* One CSV line per customer. Returns "" for a lead with no usable phone — a row with every column
   blank is a row Meta counts against the list's match rate for nothing. */
export function audienceCsvRow(lead) {
  const ph = digits10(lead.phone);
  if (!/^[6-9]\d{9}$/.test(ph)) return "";
  const parts = String(lead.name || "").trim().split(/\s+/).filter(Boolean);
  const zip = String(lead.pincode || lead.gps_pincode || "").replace(/\D/g, "");
  return [
    sha256("91" + ph),
    hashed(parts[0] || ""),
    hashed(parts.slice(1).join(" ")),
    hashedAlpha(lead.city || lead.gps_city || ""),
    hashedAlpha(lead.state || lead.gps_state || ""),
    zip ? sha256(zip) : "",
    "in",
  ].join(",");
}
