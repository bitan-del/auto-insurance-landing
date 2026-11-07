/* ==========================================================================================
   Shiprocket Checkout — CUSTOM (headless) integration. No Shopify: WE own the catalog + variant
   ids, Shiprocket runs the auto-fill checkout. Ref: "API Doc - SRC Custom Integration".

   Flow:
   1. Catalog APIs (we host): Shiprocket pulls our products to sync its catalog.       [srCatalog]
   2. Access token (we call): POST /api/v1/access-token/checkout -> { token }.  [srCheckoutToken]
   3. Frontend: HeadlessCheckout.addToCart(event, token, {fallbackUrl}) opens the checkout.
   4. Order webhook (we host): Shiprocket POSTs the completed order back to us.  [srVerifyWebhook]

   Auth on Shiprocket-bound calls + inbound webhooks:
     X-Api-Key         : provided by Shiprocket
     X-Api-HMAC-SHA256 : base64( HMAC_SHA256( apiSecret, rawRequestBody ) )
   ========================================================================================== */
import crypto from "node:crypto";

const BASE = { prod: "https://checkout-api.shiprocket.com", staging: "https://fastrr-api-dev.pickrr.com" };
export const SR_UI = { prod: "https://checkout-ui.shiprocket.com", staging: "https://customcheckoutfastrr.netlify.app" };
export function srApiBase(env) { return env === "staging" ? BASE.staging : BASE.prod; }

/* OUR catalog. variant_id must be a unique long number, stable across catalog+checkout+webhook.

   THESE ARE THE PRODUCT PRICES — the same ones the landing page shows, against the real MRP. The
   ₹150 COD delivery charge is NOT baked in here. It is applied by Fastrr > Settings > Shipping
   Settings, which STACK on whatever this endpoint supplies:

       COD Charges       ₹150   ->  349/499/1049 + 150 = 499/649/1199   (COD, ~94% of orders)
       Prepaid Discount  ₹0     ->  349/499/1049        = 349/499/1049  (page price, paid online)

   Keep those two fields and these prices in lockstep — the customer-facing total is their SUM, so
   moving one alone silently mis-bills every order. Same for CONFIG.codFee in js/app.js, which
   prices the embedded form on /order and /.

   AND SEQUENCE THE CHANGE. Shiprocket serves a cached copy of this endpoint and re-pulls on its
   own schedule (~10-15 min, no control, no signal when it lands). Deploy a price cut here FIRST
   and move the dashboard AFTER the new price shows up in the checkout: that way the gap
   undercharges briefly instead of overcharging. Doing it the other way round bills customers more
   than the page promises for as long as the cache is stale.

   Verifying: use the checkout's PAYMENT step, not the cart — the cart's "Bill summary" shows only
   the item price and looks identical either way. And test with a phone number that has never
   checked out. Fastrr prices a cart when it is CREATED and replays that price on return, so an
   existing session shows its old total and reads exactly like a failed change. */
const PRODUCT_ID = 900000000001;
export const SR_VARIANTS = {
  "10": { id: 900000000010, title: "10g", price: "349.00", mrp: "449.00", sku: "AG-10G", grams: 10 },
  "20": { id: 900000000020, title: "20g", price: "499.00", mrp: "898.00", sku: "AG-20G", grams: 20 },
  "50": { id: 900000000050, title: "50g", price: "1049.00", mrp: "2245.00", sku: "AG-50G", grams: 50 },
};
// Product images shown INSIDE the Shiprocket checkout. Must be absolute, public URLs (Shiprocket
// fetches them). The old ashwagold.png 404'd — the checkout showed a broken thumbnail. These are
// real assets that resolve on prod; IMG (first) is the primary thumbnail, PRODUCT_IMAGES the gallery.
const IMG_BASE = "https://first.try.nutriherbs.in/assets/";
const PRODUCT_IMAGES = [
  "shilajit-jar.webp",          // the product jar — primary
  "showcase-1-filtrations.webp",
  "showcase-3-trusted.webp",
  "showcase-4-dosage.webp",
  "showcase-5-wellness.webp",
].map((f) => IMG_BASE + f);
const IMG = PRODUCT_IMAGES[0];
// variant_id -> pack (for reading the checkout / order webhook back)
export function srPackForVariant(vid) {
  const s = String(vid);
  for (const p in SR_VARIANTS) if (String(SR_VARIANTS[p].id) === s) return p;
  return "";
}
function srProduct() {
  const now = new Date().toISOString();
  return {
    id: PRODUCT_ID,
    title: "Shilajit Resin AshwaGold",
    body_html: "<p>100% Pure Himalayan Shilajit Resin with 75%+ fulvic acid, Ashwagandha & Swarna.</p>",
    vendor: "Nutriherbs",
    product_type: "Ayurvedic Wellness",
    handle: "shilajit-resin-ashwagold",
    status: "active",
    tags: "shilajit, ashwagandha, ayurveda",
    created_at: now, updated_at: now,
    image: { src: IMG },
    images: PRODUCT_IMAGES.map((src, i) => ({ id: PRODUCT_ID * 10 + i + 1, src, position: i + 1 })),
    options: [{ name: "Size", values: Object.values(SR_VARIANTS).map((v) => v.title) }],
    variants: Object.values(SR_VARIANTS).map((v) => ({
      id: v.id, title: v.title, price: v.price, compare_at_price: v.mrp, sku: v.sku,
      quantity: 1000, taxable: false, grams: v.grams, weight: v.grams, weight_unit: "g",
      image: { src: IMG }, option_values: { Size: v.title },
      created_at: now, updated_at: now,
    })),
  };
}
// paged catalog response in the documented shape
export function srCatalog(page, limit) {
  const products = [srProduct()];
  return { data: { total: products.length, products } };
}

// base64 HMAC-SHA256 of the raw body with the api secret
export function srHmac(secret, rawBody) {
  return crypto.createHmac("sha256", String(secret || "")).update(String(rawBody || ""), "utf8").digest("base64");
}
// constant-time verify of an inbound webhook / call signature
export function srVerify(secret, rawBody, sigHeader) {
  try {
    const calc = srHmac(secret, rawBody);
    const a = Buffer.from(calc), b = Buffer.from(String(sigHeader || ""));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

// Ask Shiprocket for a checkout access token for the given cart. Secret never leaves the server.
export async function srCheckoutToken({ apiKey, apiSecret, env, items, redirectUrl, customAttributes }) {
  const bodyObj = {
    cart_data: { items: items, custom_attributes: customAttributes || {}, mobile_app: false },
    redirect_url: redirectUrl,
    timestamp: new Date().toISOString(),
  };
  const raw = JSON.stringify(bodyObj);
  const r = await fetch(srApiBase(env) + "/api/v1/access-token/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Api-Key": apiKey, "X-Api-HMAC-SHA256": srHmac(apiSecret, raw) },
    body: raw,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !(j && j.result && j.result.token)) {
    throw new Error("shiprocket token " + r.status + ": " + JSON.stringify(j).slice(0, 200));
  }
  return { token: j.result.token, orderId: (j.result.data && j.result.data.order_id) || "", expiresAt: j.result.expires_at || "" };
}
