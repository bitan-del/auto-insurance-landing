/* ==========================================================================
   Shopify Admin API integration.
   Two helpers:
   - createDraftCheckout(): builds a DRAFT ORDER from the landing-page data and
     returns its invoice_url. Opening that URL drops the customer on Shopify's
     own checkout, pre-filled with their contact + address + the product, where
     they pay / confirm COD. (This is the funnel in use.)
   - createShopifyOrder(): creates a finished COD-pending order directly (kept
     available for the no-checkout funnel).
   --------------------------------------------------------------------------
   Setup: Shopify admin -> Settings -> Apps and sales channels -> Develop apps
   -> create app -> Admin API scopes: write_orders, read_orders, write_draft_orders,
   read_products, read_inventory -> Install -> copy token. Put shop/token/variant
   ids in server/config.json (shopify block) and set "enabled": true.
   ========================================================================== */

import { sourceOf } from "./attribution.js";

/* Address line 2 on the label: the landmark, then the way to the house as the customer explained it on the call
   (leads.delivery_directions) — the line the courier reads when the address has no house number (owner, 2026-09-04). */
function shipLine2(data) {
  const lm = String(data.landmark || "").trim();
  const dir = String(data.delivery_directions || data.directions || "").trim();
  return [lm, dir && dir !== lm ? dir : ""].filter(Boolean).join(" | ").slice(0, 250);
}
function buildParts(data, config) {
  const sh = config.shopify || {};
  const variantId = (sh.variants || {})[String(data.pack)];
  if (!variantId) throw new Error(`no Shopify variant id configured for pack "${data.pack}" (config.shopify.variants)`);

  const phone = "+91" + String(data.phone || "").replace(/\D/g, "").slice(-10);
  const parts = String(data.fullName || data.name || "").trim().split(/\s+/);
  const first = parts.shift() || "Customer";
  const last = parts.join(" ") || "-";

  const address = {
    first_name: first, last_name: last,
    address1: data.address || "",
    address2: shipLine2(data),
    city: data.city || "",
    province: data.state || "",      // Shopify maps Indian state names
    zip: data.pincode || "",
    country: "India",
    phone,
  };
  const noteAttributes = [
    { name: "source", value: "ashwagold-landing" },
    { name: "nh_session", value: data.sessionId || "" },
    { name: "local_order_id", value: data.orderId || "" },
    { name: "delivery_directions", value: String(data.delivery_directions || "").slice(0, 250) },
    { name: "payment_choice", value: data.payment || "cod" },
  ];
  return { sh, variantId, phone, first, last, address, noteAttributes };
}

async function shopifyFetch(sh, pathName, body) {
  const version = sh.apiVersion || "2025-01";
  const url = `https://${sh.shop}/admin/api/${version}/${pathName}`;
  let lastErr;
  // retry transient failures (network "fetch failed", 429, 5xx) up to 3 attempts
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "X-Shopify-Access-Token": sh.accessToken, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok) return j;
      if (res.status === 429 || res.status >= 500) lastErr = new Error(`shopify ${res.status}`);
      else throw new Error(`shopify ${res.status}: ${JSON.stringify(j).slice(0, 300)}`); // 4xx: don't retry
    } catch (e) {
      lastErr = e; // network error (e.g. "fetch failed") -> retry
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 600 * attempt));
  }
  throw lastErr;
}

const PACK_LABEL = { "10": "10 Gram (1 month)", "20": "20 Gram (2 months)", "50": "50 Gram (5 months)",
  // Strength & Stamina Kit sold on /new — one line item, so the picker sees both items
  "kit": "20 Gram AshwaGold + Safed Musli (Strength & Stamina Kit)",
  // The pure Shilajit Resin ladder on /new. "sr" prefix so a bare "10" stays the
  // AshwaGold 10 g pack. Each base pack, alone and with either add-on or both.
  "sr10": "Shilajit Resin — 10 Gram (20 days)",
  "sr10-m": "Shilajit Resin — 10 Gram (20 days) + Safed Musli",
  "sr10-a": "Shilajit Resin — 10 Gram (20 days) + Shilajit AshwaGold",
  "sr10-ma": "Shilajit Resin — 10 Gram (20 days) + Safed Musli + Shilajit AshwaGold",
  "sr30": "Shilajit Resin — 30 Gram (2 months)",
  "sr30-m": "Shilajit Resin — 30 Gram (2 months) + Safed Musli",
  "sr30-a": "Shilajit Resin — 30 Gram (2 months) + Shilajit AshwaGold",
  "sr30-ma": "Shilajit Resin — 30 Gram (2 months) + Safed Musli + Shilajit AshwaGold",
  "sr60": "Shilajit Resin — 30 + 30 Gram (4 months)",
  "sr60-m": "Shilajit Resin — 30 + 30 Gram (4 months) + Safed Musli",
  "sr60-a": "Shilajit Resin — 30 + 30 Gram (4 months) + Shilajit AshwaGold",
  "sr60-ma": "Shilajit Resin — 30 + 30 Gram (4 months) + Safed Musli + Shilajit AshwaGold",
  // The Testo Plans sold on /testo-test. server.js sends these as one line PER ITEM via
  // testoLineItems; this label is the single-line fallback and the words other copy uses.
  "tp-m1": "Testo Plan · Month 1 (AshwaGold 50g + Oh Yes 60 + Safed Musli 60 + Multivitamin 30)",
  "tp-90": "Testo Plan · 90 days (AshwaGold 50g + 3× Oh Yes 60 + 3× Safed Musli 60 + 3× Multivitamin 30)",
  "tp-drive": "Testo Plan · Drive first (AshwaGold 50g + 2× Oh Yes 60 + Safed Musli 60)",
  "tp-clean": "Testo Plan · Clean stack (Pure Shilajit 30g + 2× Safed Musli 60 + 2× Multivitamin 30)",
  "tp-protect": "Testo Plan · Protect (AshwaGold 50g + 3× Multivitamin 30)" };

/* Sync a COMPLETED sale to Shopify as a real order using a custom line item
   (title + price) — no product/variant mapping required. COD -> financial
   status "pending"; prepaid -> "paid" with a recorded transaction. Gated on
   config.shopify.sync so it stays independent of the old draft-checkout flow. */
export async function syncSaleToShopify({ data, orderId, paymentMethod, total, paymentId, advance, config, lineItems, noteText, tag }) {
  const sh = config.shopify || {};
  if (!sh.sync) return { skipped: true, reason: "sync off" };
  if (!sh.shop || !sh.accessToken) return { skipped: true, reason: "shopify not configured" };

  const phone = "+91" + String(data.phone || "").replace(/\D/g, "").slice(-10);
  const parts = String(data.fullName || data.name || "").trim().split(/\s+/);
  const first = parts.shift() || "Customer";
  const last = parts.join(" ") || "-";
  const pack = String(data.pack || "");
  const label = PACK_LABEL[pack] || (pack ? pack + " Gram" : "AshwaGold");
  /* Shopify line-item title. Only the bare gram packs ("10"/"20"/"50", and the unknown-pack
     fallback) carry a SIZE-ONLY label, so only they need the product name in front. Every other
     PACK_LABEL entry already names its own product - "Shilajit Resin — 10 Gram (20 days)",
     the Testo Plans, the Strength & Stamina Kit - and prefixing those is what shipped
     /shilajit-resin orders to Shopify titled "Shilajit Resin AshwaGold — Shilajit Resin
     — 10 Gram (20 days)". _packFromTitle() is unaffected: it reads the first "<n>g" and the
     prefix carries no digits. */
  const sizeOnlyLabel = !PACK_LABEL[pack] || /^\d+$/.test(pack);
  const lineTitle = pack
    ? (sizeOnlyLabel ? "Shilajit Resin AshwaGold — " + label : label)
    : "Shilajit Resin AshwaGold";
  const amount = String(Number(total) || 0);
  const prepaid = paymentMethod === "prepaid";
  // partial-COD: customer paid `advance` online, courier collects (total - advance) on delivery.
  // Shopify records it as partially_paid with a transaction of just the advance, so the order's
  // outstanding balance = what the courier must collect. NEVER the full total.
  const partial = paymentMethod === "partial" && Number(advance) > 0;
  const advanceStr = String(Math.round(Number(advance) || 0));
  const balanceStr = String(Math.max(0, (Number(total) || 0) - (Number(advance) || 0)));
  // Shopify IGNORES any latitude/longitude we send on the address and re-geocodes the
  // text itself (verified), so its native "View map" pin is only as good as the text.
  // Drop an exact-coordinate maps link into the order (note + note attribute) — Shopify
  // never touches this, so the merchant gets the precise spot we captured.
  const mapUrl = (data.lat && data.lng) ? "https://maps.google.com/?q=" + data.lat + "," + data.lng : "";
  /* Who actually took the money. Defaults to Razorpay because that is who takes it on every path
     that existed when this was written; the Shiprocket checkout collects its own prepaid payments,
     and stamping those "Razorpay" would send someone hunting for a payout that is not there. */
  const gateway = String(data.gateway || "Razorpay");

  const address = {
    first_name: first, last_name: last,
    address1: data.address || "", address2: shipLine2(data),
    city: data.city || "", province: data.state || "", zip: data.pincode || "",
    country: "India", phone,
    // Exact coordinates we captured (device GPS / WhatsApp) so Shopify's "View map"
    // pins the real spot instead of geocoding the ambiguous text address.
    ...(data.lat && data.lng ? { latitude: Number(data.lat), longitude: Number(data.lng) } : {}),
  };

  // Always give the order a customer so the NAME shows in Shopify's "Customer" field (not just
  // inside the shipping address). COD orders with no email get a synthetic <phone>@nutriherbs.in
  // address so Shopify still creates/links a named customer. If the buyer later provides a REAL
  // email, we overwrite that placeholder on their existing customer record.
  const phone10 = String(data.phone || "").replace(/\D/g, "").slice(-10);
  const realEmail = String(data.email || "").trim();
  const placeholderEmail = phone10 ? phone10 + "@nutriherbs.in" : "";
  const emailToUse = realEmail || placeholderEmail;

  let customer = { first_name: first, last_name: last, ...(phone ? { phone } : {}), ...(emailToUse ? { email: emailToUse } : {}) };
  let orderEmail = emailToUse;
  // Reconcile with an existing customer (matched by phone) so repeats don't duplicate and a
  // real email replaces the earlier <phone>@nutriherbs.in placeholder. Best-effort: if the
  // token lacks read/write_customers the search/update just no-op and we use the inline block.
  if (phone10) {
    try {
      const found = await shopifyGet(sh, `customers/search.json?query=${encodeURIComponent("phone:" + phone10)}&limit=1`)
        .then((r) => (r.json.customers || [])[0]).catch(() => null);
      if (found && found.id) {
        // upgrade a placeholder (or missing) email to the real one the buyer just entered
        if (realEmail && found.email !== realEmail && (!found.email || /@nutriherbs\.in$/i.test(found.email))) {
          try { await shopifyPut(sh, `customers/${found.id}.json`, { customer: { id: found.id, email: realEmail } }); found.email = realEmail; } catch (e) { /* update refused — keep going */ }
        }
        customer = { id: found.id };                    // link to the existing customer (no duplicate)
        orderEmail = found.email || emailToUse;
      }
    } catch (e) { /* customer search unavailable — fall back to the inline customer block */ }
  }

  const order = {
    /* Caller-supplied line items win, so a product with add-ons can show each one as its
       own row in Shopify. Falls back to the single AshwaGold line item when absent. */
    line_items: (Array.isArray(lineItems) && lineItems.length)
      ? lineItems.map((li) => ({ title: String(li.title || "Item"), price: String(Number(li.price) || 0),
          quantity: Number(li.quantity) || 1, taxable: false, requires_shipping: true }))
      : [{ title: lineTitle, price: amount, quantity: 1, taxable: false, requires_shipping: true }],
    customer,
    ...(orderEmail ? { email: orderEmail } : {}),
    phone,
    shipping_address: address, billing_address: address,
    currency: "INR",
    financial_status: prepaid ? "paid" : (partial ? "partially_paid" : "pending"),
    ...(prepaid
      ? { transactions: [{ kind: "sale", status: "success", amount, currency: "INR", gateway, ...(paymentId ? { authorization: String(paymentId) } : {}) }] }
      : partial
      ? { transactions: [{ kind: "sale", status: "success", amount: advanceStr, currency: "INR", gateway, ...(paymentId ? { authorization: String(paymentId) } : {}) }] }
      : {}),
    inventory_behaviour: "bypass",
    send_receipt: false, send_fulfillment_receipt: false,
    tags: (tag || sh.tags || "nutriherbs-landing") + ", " + (paymentMethod || "cod") + (partial ? ", partial-cod" : ""),
    note: (noteText || `Landing-page ${paymentMethod || "cod"} order. Pack ${pack}g. Local id ${orderId || "-"}.`)
      + (partial ? ` ⚠️ PARTIAL COD: ₹${advanceStr} paid online, COLLECT ₹${balanceStr} on delivery.` : "")
      + (paymentId ? ` Razorpay ${paymentId}.` : "") + (mapUrl ? ` 📍 Exact GPS location: ${mapUrl}` : ""),
    note_attributes: [
      { name: "source", value: "nutriherbs-landing" },
      { name: "nh_session", value: data.sessionId || "" },
      { name: "local_order_id", value: orderId || "" },
      { name: "payment", value: paymentMethod || "cod" },
      ...(mapUrl ? [{ name: "Exact GPS location", value: mapUrl }] : []),
      ...(paymentId ? [{ name: "razorpay_payment_id", value: paymentId }] : []),
    ],
  };
  let j;
  try {
    j = await shopifyFetch(sh, "orders.json", { order });
  } catch (e) {
    // identifier already belongs to another customer -> sync the order without linking a customer
    if (/taken|customer/i.test(String(e.message || ""))) { delete order.customer; j = await shopifyFetch(sh, "orders.json", { order }); }
    else throw e;
  }
  return { ok: true, id: j.order?.id, name: j.order?.name };
}

/* Draft order -> prefilled checkout link */
export async function createDraftCheckout({ data, config }) {
  const sh = config.shopify || {};
  if (!sh.enabled) return { skipped: true };
  if (!sh.shop || !sh.accessToken) throw new Error("shopify.shop or shopify.accessToken missing in config.json");
  const { variantId, address, noteAttributes } = buildParts(data, config);

  const draft_order = {
    line_items: [{ variant_id: Number(variantId), quantity: 1 }],
    ...(data.email ? { email: data.email } : {}),
    shipping_address: address,
    billing_address: address,
    tags: sh.tags || "ashwagold-landing",
    note: `Landing-page checkout. Pack ${data.pack}g. Payment: ${data.payment || "cod"}. Local id ${data.orderId || "-"}`,
    note_attributes: noteAttributes,
    use_customer_default_address: false,
  };
  if (data.payment === "online" && (config.onlineDiscount || 0) > 0) {
    draft_order.applied_discount = {
      value_type: "fixed_amount", value: String(config.onlineDiscount),
      title: "Online payment", description: "Pay-online discount",
    };
  }
  const j = await shopifyFetch(sh, "draft_orders.json", { draft_order });
  return { ok: true, id: j.draft_order?.id, name: j.draft_order?.name, checkoutUrl: j.draft_order?.invoice_url };
}

/* Finished COD-pending order (alternative funnel, no checkout shown) */
export async function createShopifyOrder({ data, config }) {
  const sh = config.shopify || {};
  if (!sh.enabled) return { skipped: true };
  if (!sh.shop || !sh.accessToken) throw new Error("shopify.shop or shopify.accessToken missing in config.json");
  const { variantId, first, last, phone, address, noteAttributes } = buildParts(data, config);

  const order = {
    line_items: [{ variant_id: Number(variantId), quantity: 1 }],
    customer: { first_name: first, last_name: last, ...(data.email ? { email: data.email } : {}), phone },
    ...(data.email ? { email: data.email } : {}),
    phone,
    shipping_address: address,
    billing_address: address,
    financial_status: "pending",
    inventory_behaviour: "decrement_obeying_policy",
    send_receipt: false,
    send_fulfillment_receipt: false,
    tags: sh.tags || "ashwagold-landing",
    note: `Landing-page order. Pack ${data.pack}g. Payment: ${data.payment || "cod"}. Local id ${data.orderId || "-"}`,
    note_attributes: noteAttributes,
  };
  if (data.payment === "online" && (config.onlineDiscount || 0) > 0) {
    order.discount_codes = [{ code: "ONLINE", amount: String(config.onlineDiscount), type: "fixed_amount" }];
  }
  const j = await shopifyFetch(sh, "orders.json", { order });
  return { ok: true, id: j.order?.id, name: j.order?.name };
}

/* ==========================================================================
   READ native storefront orders from Shopify (nutriherbs.in) for analytics.
   These are orders placed directly on the shop — NOT the ones we sync in from
   the landing pages (those carry source=nutriherbs-landing, and are excluded so
   nothing is double-counted). Cached 5 min so the 15s admin auto-refresh never
   hammers the Shopify API. Degrades to { ok:false } (e.g. token lacks read_orders).
   ========================================================================== */
let _shopOrdersCache = { at: 0, data: null };
const SHOP_ORDERS_TTL = 5 * 60 * 1000;

async function shopifyGet(sh, pathAndQuery) {
  const version = sh.apiVersion || "2025-01";
  const url = `https://${sh.shop}/admin/api/${version}/${pathAndQuery}`;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "X-Shopify-Access-Token": sh.accessToken } });
      const j = await res.json().catch(() => ({}));
      if (res.ok) return { json: j, link: res.headers.get("link") || "" };
      /* 401 and 403 mean DIFFERENT things and telling them apart is worth the two lines.
         401 = Shopify does not recognise the credential at all: not an Admin API token, a token
         for a different store, revoked, or truncated on paste. 403 = the token is real and this
         app simply lacks the scope. Reporting both as "missing read_orders" sent a real debugging
         session off to re-check scopes on an app whose token had never been the right KIND. */
      if (res.status === 401) {
        const e = new Error("Shopify rejected the token (401). It must be an Admin API access token starting with shpat_ , issued by THIS store — an app's API secret key (shpss_…), a Storefront token, or a token from another store all fail here.");
        e.scope = false; e.auth = true; throw e;
      }
      if (res.status === 403) {
        const e = new Error("The token is valid but this app lacks the read_orders scope (403). Add it in the app's Admin API scopes, then reinstall the app — a scope added after install does not apply to an already-issued token.");
        e.scope = true; throw e;
      }
      if (res.status === 429 || res.status >= 500) lastErr = new Error(`shopify ${res.status}`);
      else throw new Error(`shopify ${res.status}: ${JSON.stringify(j).slice(0, 200)}`);
    } catch (e) { if (e.scope) throw e; lastErr = e; }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
  }
  throw lastErr;
}

async function shopifyPut(sh, pathName, body) {
  const version = sh.apiVersion || "2025-01";
  const url = `https://${sh.shop}/admin/api/${version}/${pathName}`;
  const res = await fetch(url, { method: "PUT", headers: { "X-Shopify-Access-Token": sh.accessToken, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) { const t = await res.text().catch(() => ""); throw new Error(`shopify PUT ${res.status}: ${t.slice(0, 150)}`); }
  return res.json().catch(() => ({}));
}

const _packFromTitle = (t) => { const m = String(t || "").match(/(\d+)\s*g/i); return m ? m[1] : ""; };
const _pathOf = (u) => { if (!u) return "/"; try { return new URL(u, "https://x").pathname || "/"; } catch { return "/"; } };

/* AD ATTRIBUTION FOR A NATIVE STOREFRONT ORDER.
   A landing-page order knows its source from the browser session that placed it (visit_sid ->
   the visit's utm/click ids). An order placed on nutriherbs.in has no such session to join to —
   it reaches us through the Shopify API — so the only attribution that exists is what Shopify
   itself recorded ON the order: landing_site (the first URL of that visit, query string intact,
   which is where Google/Bing auto-tagging puts gclid/msclkid and Meta puts fbclid) and
   referring_site. Both were already being fetched; only landing_site's PATH was being kept and
   the query string — the actual attribution — was thrown away. That is why Google, whose ads
   point at the storefront, could only ever report 0 orders.
   Keep the original source tag and use the same Meta-platform reconciliation as visits.
   Untagged Google/Microsoft clicks still supply their source; fbclid alone means Meta,
   not necessarily Facebook. */
const _attrOf = (landingSite, referringSite, noteAttributes) => {
  let q = null;
  try { q = new URL(landingSite || "", "https://x").searchParams; } catch { q = null; }
  const g = (k) => (q && q.get(k)) || "";
  /* OUR OWN STAMP WINS. site-track.js writes the remembered ad touch onto the cart, so it
     arrives here as note_attributes. It beats landing_site because landing_site is per checkout
     session: a buyer who clicks the ad, leaves, and returns days later to buy reads as "direct"
     to Shopify while our stamp still knows it was a Google click. nh_-prefixed so it can never
     collide with the bare "source" attribute that marks our own pushed landing orders. */
  const na = {};
  (noteAttributes || []).forEach((a) => { if (a && a.name != null) na[String(a.name)] = a.value == null ? "" : String(a.value); });
  const gclid = na.nh_gclid || g("gclid");
  const fbclid = na.nh_fbclid || g("fbclid");
  const msclkid = na.nh_msclkid || g("msclkid");
  const sourceRaw = na.nh_source || g("utm_source") || "";
  const source = sourceOf({ utm_source: sourceRaw || (gclid && "google") || (msclkid && "bing") || "", referrer: referringSite });
  return {
    source: source === "direct" && fbclid ? "meta" : source, sourceRaw, referrer: referringSite || "",
    medium: g("utm_medium"), campaign: na.nh_campaign || g("utm_campaign"), term: g("utm_term"),
    gclid, fbclid, msclkid,
    stamped: !!(na.nh_source || na.nh_gclid || na.nh_fbclid || na.nh_msclkid),   // came from our cart stamp, not a guess
  };
};

export { _attrOf as shopifyAttribution };

// Cached list of native (non-landing) Shopify orders from the last ~90 days.
// nowMs is passed in so the analytics window/TTL use one stable clock.
/* Ensure an orders/create webhook is registered on the store so NATIVE storefront orders
   (placed directly on nutriherbs.in, not via our landing pages) POST to us in real time and
   can trigger the WhatsApp confirm/notify flow. Idempotent: lists existing webhooks first and
   only creates the one for our address if it's missing. Best-effort — returns {ok,...}, never
   throws, so a Shopify hiccup or a token without webhook access can't block startup. */
/* ==========================================================================
   REPLACE THE SHIPPING ADDRESS ON AN ALREADY-PLACED ORDER.

   Used when a phone lookup finds a better address AFTER the order reached Shopify
   (see tgaddr.js). We store the human order NAME ("#376424"), not the numeric id,
   so this resolves the id first — Shopify's update endpoint is keyed on the id.

   The customer's NAME and PHONE on the order are preserved: only the postal lines
   are replaced. Overwriting the recipient from a lookup record would rename the
   parcel after a stranger who once held the number.

   fulfillment_status is returned so the caller can warn: Shopify accepts the edit
   on a fulfilled order, but the parcel is already labelled and the courier will not
   see it. Only an unfulfilled order actually ships to the new address.
   ========================================================================== */
export async function updateOrderShippingAddress({ config, orderName, addr, forceName = false }) {
  const sh = config.shopify;
  if (!sh || !sh.shop || !sh.accessToken) return { ok: false, reason: "Shopify is not configured" };
  const name = String(orderName || "").trim();
  if (!name) return { ok: false, reason: "this order was never pushed to Shopify" };
  /* A NAME WITH NO ADDRESS IS STILL A WRITE (owner, 11 Sep 2026). This used to refuse with "no address to write",
     so on every call where she got the name but not the address the parcel kept its blank recipient. Now either
     half is enough on its own: whichever the call produced is pushed, and the other half keeps what Shopify has. */
  const hasPostal = !!(addr && String(addr.address || "").trim());
  const hasName = !!(addr && String(addr.name || "").trim());
  if (!hasPostal && !hasName) return { ok: false, reason: "no address to write" };

  let order;
  try {
    const q = await shopifyGet(sh, `orders.json?status=any&limit=1&name=${encodeURIComponent(name)}` +
      `&fields=id,name,fulfillment_status,cancelled_at,shipping_address`);
    order = (q.json.orders || [])[0];
  } catch (e) { return { ok: false, reason: e.message }; }
  if (!order) return { ok: false, reason: `Shopify has no order named ${name}` };
  if (order.cancelled_at) return { ok: false, reason: `${name} is cancelled in Shopify` };

  const before = order.shipping_address || {};
  /* WHO it goes to: a name learned on the call fills an order that had none, and with forceName it REPLACES the one
     there — the owner's rule is that the corrected name is the one that ships (11 Sep 2026). */
  const givenName = String((addr && addr.name) || "").trim();
  const hadName = !!(String(before.first_name || "").trim() || String(before.last_name || "").trim());
  const fillName = !!givenName && (forceName || !hadName);
  const parts = givenName.split(/\s+/);
  /* WHERE it goes: only replaced when this call actually produced postal lines. Every field falls back to what
     Shopify already holds instead of being blanked — an empty payload field must never erase a live address. */
  const keep = (v, was) => { const s = String(v == null ? "" : v).trim(); return s || String(was || ""); };
  const shipping = {
    first_name: fillName ? parts[0] : (before.first_name || ""),
    last_name: fillName ? parts.slice(1).join(" ") : (before.last_name || ""),
    phone: before.phone || "",
    address1: hasPostal ? String(addr.address).slice(0, 255) : (before.address1 || ""),
    address2: hasPostal ? keep(addr.landmark, before.address2).slice(0, 255) : (before.address2 || ""),
    city: hasPostal ? keep(addr.city, before.city) : (before.city || ""),
    province: hasPostal ? keep(addr.state, before.province) : (before.province || ""),
    zip: hasPostal ? keep(addr.pincode, before.zip) : (before.zip || ""),
    country: before.country || "India",
  };

  try {
    const r = await shopifyPut(sh, `orders/${order.id}.json`, { order: { id: order.id, shipping_address: shipping } });
    const after = (r && r.order && r.order.shipping_address) || {};
    return {
      ok: true, name: order.name, id: order.id,
      fulfillment: order.fulfillment_status || null,
      before: [before.address1, before.city, before.province, before.zip].filter(Boolean).join(", "),
      after: [after.address1, after.city, after.province, after.zip].filter(Boolean).join(", "),
    };
  } catch (e) { return { ok: false, reason: e.message }; }
}

/* Cancel one order by its name (#1234) — used for the owner's own test orders. Refuses a fulfilled
   order (it has already shipped; that needs a return, not a cancel) and one already cancelled.
   No customer email, stock restocked. */
export async function cancelShopifyOrder({ config, orderName, reason = "other" }) {
  const sh = config.shopify;
  if (!sh || !sh.shop || !sh.accessToken) return { ok: false, reason: "Shopify is not configured" };
  const name = String(orderName || "").trim();
  if (!name) return { ok: false, reason: "no Shopify order" };
  let order;
  try {
    const q = await shopifyGet(sh, `orders.json?status=any&limit=1&name=${encodeURIComponent(name)}&fields=id,name,fulfillment_status,cancelled_at`);
    order = (q.json.orders || [])[0];
  } catch (e) { return { ok: false, reason: e.message }; }
  if (!order) return { ok: false, reason: `Shopify has no order named ${name}` };
  if (order.cancelled_at) return { ok: true, name, already: true };
  if (order.fulfillment_status === "fulfilled") return { ok: false, name, reason: `${name} is already fulfilled (shipped) — cancel it as a return in Shopify` };
  const version = sh.apiVersion || "2025-01";
  try {
    const res = await fetch(`https://${sh.shop}/admin/api/${version}/orders/${order.id}/cancel.json`, {
      method: "POST", headers: { "X-Shopify-Access-Token": sh.accessToken, "Content-Type": "application/json" },
      body: JSON.stringify({ reason, email: false, restock: true }),
    });
    if (!res.ok) { const t = await res.text().catch(() => ""); return { ok: false, name, reason: `shopify ${res.status}: ${t.slice(0, 150)}` }; }
    return { ok: true, name };
  } catch (e) { return { ok: false, name, reason: e.message }; }
}

export async function ensureOrderWebhook(config, address) {
  const sh = config.shopify || {};
  if (!sh.shop || !sh.accessToken || !address) return { ok: false, reason: "not configured" };
  const version = sh.apiVersion || "2025-01";
  const base = `https://${sh.shop}/admin/api/${version}`;
  const headers = { "X-Shopify-Access-Token": sh.accessToken, "Content-Type": "application/json" };
  try {
    const lr = await fetch(`${base}/webhooks.json?topic=orders/create&limit=250`, { headers });
    const lj = await lr.json().catch(() => ({}));
    if (!lr.ok) return { ok: false, reason: `list ${lr.status}: ${JSON.stringify(lj).slice(0, 200)}` };
    const existing = (lj.webhooks || []).find((w) => w.topic === "orders/create" && String(w.address || "") === address);
    if (existing) return { ok: true, created: false, id: existing.id, address };
    const cr = await fetch(`${base}/webhooks.json`, {
      method: "POST", headers,
      body: JSON.stringify({ webhook: { topic: "orders/create", address, format: "json" } }),
    });
    const cj = await cr.json().catch(() => ({}));
    if (!cr.ok) return { ok: false, reason: `create ${cr.status}: ${JSON.stringify(cj).slice(0, 200)}` };
    return { ok: true, created: true, id: cj.webhook && cj.webhook.id, address };
  } catch (e) { return { ok: false, reason: e.message }; }
}

// List our registered orders/create webhooks (for the Settings status display).
export async function listOrderWebhooks(config) {
  const sh = config.shopify || {};
  if (!sh.shop || !sh.accessToken) return { ok: false, reason: "not configured" };
  const version = sh.apiVersion || "2025-01";
  try {
    const r = await fetch(`https://${sh.shop}/admin/api/${version}/webhooks.json?topic=orders/create&limit=250`, {
      headers: { "X-Shopify-Access-Token": sh.accessToken },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, reason: `list ${r.status}` };
    return { ok: true, webhooks: (j.webhooks || []).map((w) => ({ id: w.id, address: w.address, created_at: w.created_at })) };
  } catch (e) { return { ok: false, reason: e.message }; }
}

/* ==========================================================================
   ORDERS FROM *ANOTHER* SHOPIFY STORE (a connected site that sells on its own Shopify).

   Deliberately NOT fetchNativeShopifyOrders with a different argument. That one is about OUR
   store: it knows our landing-order tags, it excludes the orders we pushed there ourselves, and
   it feeds the AshwaGold sales cards and the module-level 5-minute cache. None of that is true
   of a second brand's store — it has no landing orders of ours to exclude, its money is in its
   own currency, and its results are written to site_events rather than read per request. Sharing
   the function would mean teaching it which store it is talking about at every one of those
   points; a separate, smaller reader is the honest shape.

   `since` bounds the pull; the caller decides how far back (a first sync wants the full window,
   a routine one only needs the recent tail). Cancelled orders are returned FLAGGED, not dropped,
   so the caller can retire a sale it already recorded.
   ========================================================================== */
/* ==========================================================================
   CLIENT CREDENTIALS GRANT — how a 2026 Shopify app gets an Admin API token.

   Shopify stopped issuing permanent shpat_ tokens to new apps on 2026-01-01. An app created in
   the Dev Dashboard is given a Client ID and a Client Secret instead, and exchanges them for an
   access token that is valid for exactly 24 hours (expires_in is always 86399). Refreshing is
   the same call again.

   So a stored "paste your access token here" field is a trap on any store created or re-appped
   since then: it works for a day and then silently 401s forever. We store the two credentials
   and mint tokens on demand.

   The app must already be INSTALLED on the store — the grant authenticates the app, it does not
   install it.
   https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/client-credentials-grant
   ========================================================================== */
export async function exchangeClientCredentials({ shop, clientId, clientSecret }) {
  if (!shop || !clientId || !clientSecret) return { ok: false, reason: "not configured" };
  try {
    const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
    });
    /* ⚠️ THIS ENDPOINT ANSWERS FAILURES IN HTML, NOT JSON — a full styled error page, so
       res.json() yields {} and a message built from the body reads "failed (400): {}".
       But that page CARRIES THE ANSWER: it contains "Oauth error <code>: <sentence>", and the
       code is the whole diagnosis. app_not_installed cost an afternoon of re-checking scopes and
       re-pasting secrets that were correct all along — the app had simply never been installed
       on the shop (releasing an app VERSION is not installing it). So: scrape that line out and
       show Shopify's own words, and only fall back to a guess when it isn't there. */
    const j = res.ok ? await res.json().catch(() => ({})) : {};
    if (!res.ok || !j.access_token) {
      let why = "";
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const text = body.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")
          .replace(/&[a-z]+;/gi, " ").replace(/\s+/g, " ").trim();
        /* The code appears TWICE on that page: once in the bare "400 - Oauth error <code>"
           heading, and once as "Oauth error <code>: <the actual sentence>". Match the colon form
           first — matching the heading instead splices in the page furniture ("Shopify logo Alert
           sign Oops, something went wrong.") as if it were the explanation. */
        const m = /Oauth error ([a-z_]+)\s*:\s*([^.]*\.)/i.exec(text) || /Oauth error ([a-z_]+)/i.exec(text);
        if (m) {
          why = `Shopify says: ${m[1]}${m[2] ? " — " + m[2].trim() : ""}`;
          if (/app_not_installed/i.test(m[1])) {
            why += " Install the app on this store from the Dev Dashboard — releasing an app version does NOT install it.";
          }
        }
      }
      if (!why) {
        why = (res.status === 400 || res.status === 401)
          ? "Shopify rejected the Client ID / Client secret — wrong pair, pasted wrong, or the app is not installed on this store."
          : `Shopify returned ${res.status} from the token endpoint.`;
      }
      return { ok: false, reason: why, status: res.status };
    }
    return {
      ok: true,
      token: j.access_token,
      scope: String(j.scope || ""),
      // refresh a minute early rather than racing the boundary mid-pagination
      expiresAt: Date.now() + (Number(j.expires_in) || 86399) * 1000 - 60000,
    };
  } catch (e) { return { ok: false, reason: e.message }; }
}

export async function fetchStoreOrders({ shop, accessToken, apiVersion }, sinceIso, maxPages) {
  if (!shop || !accessToken) return { ok: false, reason: "not configured" };
  const sh = { shop, accessToken, apiVersion };
  const fields = "id,name,created_at,current_total_price,total_price,currency,financial_status," +
    "cancelled_at,note_attributes,landing_site,referring_site,line_items,customer,shipping_address";
  const out = [];
  try {
    let path = `orders.json?status=any&limit=250&created_at_min=${encodeURIComponent(sinceIso)}&fields=${fields}`;
    for (let page = 0; page < (maxPages || 8) && path; page++) {
      const { json, link } = await shopifyGet(sh, path);
      (json.orders || []).forEach((o) => {
        const addr = o.shipping_address || {};
        out.push({
          id: o.id, name: o.name || String(o.id || ""), created_at: o.created_at,
          amount: Number(o.current_total_price || o.total_price || 0),
          currency: String(o.currency || "").toUpperCase(),
          cancelled: !!o.cancelled_at,
          payment: /paid/i.test(o.financial_status || "") ? "online" : "cod",
          path: _pathOf(o.landing_site),
          attribution: _attrOf(o.landing_site, o.referring_site, o.note_attributes),
          items: (o.line_items || []).map((li) => li.title).filter(Boolean).slice(0, 6),
          city: addr.city || "", country: addr.country_code || addr.country || "",
        });
      });
      const m = link && link.match(/<[^>]*[?&]page_info=([^>&]+)[^>]*>;\s*rel="next"/);
      path = m ? `orders.json?limit=250&fields=${fields}&page_info=${m[1]}` : "";
    }
    return { ok: true, orders: out };
  } catch (e) {
    return { ok: false, reason: e.message, needScope: !!e.scope, orders: [] };
  }
}

export async function fetchNativeShopifyOrders(config, nowMs) {
  const sh = config.shopify || {};
  if (!sh.shop || !sh.accessToken) return { ok: false, reason: "not configured" };
  const now = nowMs || 0;
  if (_shopOrdersCache.data && now && (now - _shopOrdersCache.at) < SHOP_ORDERS_TTL) {
    return _shopOrdersCache.data;
  }
  // our own synced landing orders (to EXCLUDE): source note-attr, or the landing tag
  const landingTag = String(sh.tags || "nutriherbs-landing").split(",")[0].trim().toLowerCase();
  const isLanding = (o) => {
    if ((o.note_attributes || []).some((a) => a.name === "source" && /nutriherbs-landing/i.test(a.value || ""))) return true;
    return String(o.tags || "").toLowerCase().split(",").map((t) => t.trim()).includes(landingTag);
  };
  const minIso = new Date((now || Date.parse(new Date().toISOString())) - 90 * 86400000).toISOString();
  const fields = "id,name,created_at,current_total_price,total_price,financial_status,tags,note_attributes,line_items,landing_site,referring_site,shipping_address,customer,phone,email,cancelled_at";
  try {
    const out = [];
    /* `all` = EVERY order Shopify has in the window, including the ones we pushed there ourselves
       and the cancelled ones, each flagged. `out` stays what it always was (storefront-native only)
       so the sales cards are unaffected. The reconciliation panel counts `all`, because the only way
       to match Shopify's own report exactly is to take the number FROM Shopify. */
    const all = [];
    // 250 per page x 20 = 5000 orders of history. The old cap of 6 pages (1500) silently truncated
    // a 90-day window once the store passed ~500 orders a month, which quietly lost storefront sales.
    let path = `orders.json?status=any&limit=250&created_at_min=${encodeURIComponent(minIso)}&fields=${fields}`;
    for (let page = 0; page < 20 && path; page++) {
      const { json, link } = await shopifyGet(sh, path);
      (json.orders || []).forEach((o) => {
        all.push({
          id: o.id, name: o.name, created_at: o.created_at,
          amount: Number(o.current_total_price || o.total_price || 0),
          landing: isLanding(o), cancelled: !!o.cancelled_at,
        });
        if (o.cancelled_at) return;              // skip cancelled
        if (isLanding(o)) return;                // skip our own synced landing orders
        const addr = o.shipping_address || {};
        const cust = o.customer || {};
        out.push({
          id: o.id, name: o.name, created_at: o.created_at,
          amount: Number(o.current_total_price || o.total_price || 0),
          pack: _packFromTitle((o.line_items || []).map((li) => li.title).join(" ")),
          /* WHAT THE STOREFRONT ACTUALLY SOLD (owner, 11 Sep 2026: "track orders from the shopify page for
             glutathione and show me in the glutathione analytics"). Only `pack` was derived, so downstream had no
             way to tell a Glutathione order from an AshwaGold one and every storefront sale looked like Shilajit. */
          items: (o.line_items || []).map((li) => String(li.title || "")).filter(Boolean).slice(0, 6),
          glu: /glutathione|skin\s*glow/i.test((o.line_items || []).map((li) => li.title).join(" ")),
          payment: /paid/i.test(o.financial_status || "") ? "online" : "cod",
          path: _pathOf(o.landing_site),
          attribution: _attrOf(o.landing_site, o.referring_site, o.note_attributes),
          fullName: [cust.first_name || addr.first_name, cust.last_name || addr.last_name].filter(Boolean).join(" "),
          phone: addr.phone || o.phone || cust.phone || "",
          city: addr.city || "", state: addr.province || "",
        });
      });
      // follow cursor pagination via the Link header (rel="next")
      const m = link && link.match(/<[^>]*[?&]page_info=([^>&]+)[^>]*>;\s*rel="next"/);
      path = m ? `orders.json?limit=250&fields=${fields}&page_info=${m[1]}` : "";
    }
    const data = { ok: true, orders: out, all };
    _shopOrdersCache = { at: now, data };
    return data;
  } catch (e) {
    const data = { ok: false, reason: e.message, needScope: !!e.scope };
    _shopOrdersCache = { at: now, data }; // cache the failure briefly so a broken token doesn't retry every 15s
    return data;
  }
}
