# Nutriherbs — Shilajit AshwaGold landing page

A conversion landing page for the Meta-ad funnel, plus a tiny zero-dependency
Node backend that stores leads/orders in a database, shows them in an admin panel,
and auto-sends a WhatsApp nudge to people who start the form but don't buy.

```
index.html        markup + content
css/styles.css    dark premium theme (gold accent locked)
js/app.js         multi-step form, popup, partial-lead tracking
assets/           images (see "Drop in real assets" below)
server/
  server.js       Node server: serves the page + API + admin + abandoned-cart worker
  whatsapp.js     WhatsApp sender (log / Meta Cloud API)
  config.example.json   copy to config.json and edit
data/             SQLite database lives here (auto-created, gitignored)
```

## Run it (needs Node >= 22.5; you have 24)

```
cd server
copy config.example.json config.json   # then edit config.json
node server.js
```

Then open **http://localhost:4000** (the page) and **http://localhost:4000/admin**
(leads + orders dashboard). The form, lead capture, database and auto-WhatsApp all
work on port 4000. Opening the raw `index.html` still renders, but the `/api` calls
need this server running.

### `server/config.json`

| Key | What it does |
|---|---|
| `port` | Server port (default 4000). |
| `admin.user` / `admin.pass` | Login for `/admin`. **Change the password.** |
| `abandonMinutes` | Minutes after a partial form is touched before the auto-WhatsApp fires (default 30). |
| `businessNumber` | Your WhatsApp number (with country code) used in links/messages. |
| `whatsapp.provider` | `"log"` (default, prints the message to the console — great for testing) or `"meta"` (sends via WhatsApp Business Cloud API). |
| `whatsapp.meta.*` | For `provider:"meta"` — your `phoneNumberId`, `accessToken`, approved `template` name and `language`. Business-initiated messages require a **pre-approved template** with one `{{1}}` placeholder (the first name). |

The front-end `CONFIG` block in `js/app.js` only needs `whatsappNumber` (for the
floating button + popup link); the endpoints there are already pointed at this server.

## Going live with WhatsApp (Meta Cloud API)

The sender is already built for the Meta WhatsApp Business Cloud API. One-time setup:

1. **Create a WhatsApp Business app** at developers.facebook.com → add the *WhatsApp* product. You get a **Phone number ID** and a temporary token; for production generate a **permanent System User access token** (Business Settings → System Users → assign the WhatsApp app, generate token with `whatsapp_business_messaging` permission).
2. **Create + submit a message template** (WhatsApp Manager → Message templates). Because the nudge is sent later (business-initiated), it MUST be an approved template. Suggested:
   - Name: `abandoned_cart`  ·  Category: `MARKETING`  ·  Language: `en`
   - Body: `Hi {{1}}, you were a step away from ordering Nutriherbs Shilajit Resin AshwaGold. Reply here and we'll help you complete your order. Cash on Delivery available.`
   - (The code fills `{{1}}` with the customer's first name.)
3. **Fill `server/config.json`:**
   ```json
   "whatsapp": {
     "provider": "meta",
     "meta": {
       "phoneNumberId": "YOUR_PHONE_NUMBER_ID",
       "accessToken": "YOUR_PERMANENT_TOKEN",
       "template": "abandoned_cart",
       "language": "en"
     }
   }
   ```
4. Restart `node server.js`. Test with the "Send WA" button in `/admin` on a lead whose phone is your own number (must have messaged the number once, or be a verified test recipient, while the template is still in review).

Notes: keep the template wording in sync with the `{{1}}` placeholder; if you change the body variables, update the `components` in `server/whatsapp.js`. Recipients who never opted in may not receive marketing templates depending on Meta's regional rules.

## Connect to Shopify (prefilled checkout funnel)

How it flows:
1. Visitor fills the landing-page form. We save them locally (status **`checkout`**) with all
   their details, then create a Shopify **draft order** and get its checkout link.
2. The page **redirects them to your Shopify checkout, pre-filled** (the screen in your
   screenshot) where they pay / confirm COD using your existing Shopify setup.
3. When they pay, Shopify fires a **webhook** to us and the lead flips to **`completed`**.
4. Anyone who doesn't complete stays `checkout`/`partial` in our DB, and the WhatsApp worker
   reaches out (we captured their phone on the landing page, before Shopify).

Field mapping (landing → Shopify checkout): email→Email, full name→First+Last (auto-split),
address→Address, landmark→Apartment, city→City, state→State, pincode→PIN code, phone→Phone,
pack 10/20/50g→the cart line item. The "pay online" choice adds a fixed discount equal to
`onlineDiscount` so the Shopify total matches the page.

### Setup
1. **Shopify admin → Settings → Apps and sales channels → Develop apps →** create an app.
   Admin API scopes: `write_draft_orders`, `write_orders`, `read_orders`, `read_products`,
   `read_inventory`. Install it and copy the **Admin API token** (`shpat_…`).
2. **Get the three variant IDs** (10g / 20g / 50g) — open each variant in the admin; the long
   number in the URL is the id. (Keys in config are `10`/`20`/`50`.)
3. **Add an order webhook**: Settings → Notifications → Webhooks → create
   **Order payment** (and/or **Order creation**) → URL `https://YOUR_SERVER/api/shopify/webhook`,
   format JSON. Copy the **webhook signing secret** shown on that page.
4. **Fill `server/config.json`** and set `enabled: true`:
   ```json
   "shopify": {
     "enabled": true,
     "shop": "your-store.myshopify.com",
     "accessToken": "shpat_xxx",
     "apiVersion": "2025-01",
     "variants": { "10": "4567...", "20": "4567...", "50": "4567..." },
     "tags": "ashwagold-landing,COD",
     "webhookSecret": "paste-signing-secret"
   }
   ```
5. Restart `node server.js`.

Notes:
- The server must be **publicly reachable** for Shopify to call the webhook (deploy it, or use a tunnel like `ngrok` / `cloudflared` while testing). Without the webhook, leads stay `checkout` and the worker may nudge a buyer.
- Variant prices in Shopify should match the page (₹249 / ₹489 / ₹1,099) so totals line up.
- Accessing customer/order data may require turning on **protected customer data** access on the custom app (Shopify prompts for this).
- If the draft can't be created (Shopify down), the page falls back to its own success screen so the customer is never blocked; the lead is flagged in `/admin`.
- Keep `shpat_…` and the webhook secret out of git (already gitignored).
- A finished-order funnel (no checkout shown) is also available — set `createShopifyOrder` instead of `createDraftCheckout` in `server/server.js`.

## How the data + abandoned-cart flow works

1. As a visitor types, the page saves a **partial lead** (`status: "partial"`) to
   `POST /api/lead`, keyed by a per-visitor session id. It also sends a final
   snapshot via `navigator.sendBeacon` when they leave the tab.
2. Completing the form posts to `POST /api/order` (`status: "completed"`) and returns
   a server order id (`NH-xxxxxx`).
3. Every record is visible at `/admin`: live counts, search, filter
   (incomplete vs completed), CSV export, and a manual "Send WA" button.
4. The worker runs every minute: any **partial** lead with a valid phone, untouched
   for `abandonMinutes`, gets ONE automatic WhatsApp nudge and is flagged so it's
   never messaged twice.

## Drop in real assets (in `assets/`)

The page uses ONLY these local files — no external/stock images. If a file is missing
it simply hides (never a random fallback). The jar and mountain are already in place;
add the rest when ready.

| File | Used for | Suggested size |
|---|---|---|
| `assets/shilajit-jar.png` | Hero jar in the interactive Himalayan scene. **Transparent PNG required** for the layered hover effect. | 900×900 |
| `assets/mountain.png` | Hero snow peak behind the jar. **Transparent PNG required.** | 1200×800 |
| `assets/lab.mp4` + `assets/lab-poster.jpg` | "Honest science" section — looping muted lab b-roll (plays only when scrolled into view). Compress any new clip to web size (H.264, ~720p, no audio) before adding. | — |
| `assets/ing-shilajit.jpg` | Ingredient: Himalayan Shilajit | 400×400 |
| `assets/ing-ashwagandha.jpg` | Ingredient: Ashwagandha | 400×400 |
| `assets/ing-swarna-bhasma.jpg` | Ingredient: Swarna Bhasma (gold ash) | 400×400 |
| `assets/ing-swarna-vanga.jpg` | Ingredient: Swarna Vanga | 400×400 |
| `assets/logo.svg` | Official Nutriherbs logo (currently an SVG approximation in the nav) | — |

## Interactive hero scene

The hero is a layered "living" composition: `mountain.png` sits in a starlit night sky with
the `shilajit-jar.png` on the peak. On hover (or tap on mobile) the scene charges up: light
rays flare and spin faster, clouds/smoke brighten and rise, electric bolts crackle around the
lid, gold dust erupts from the jar, and the jar lifts with a golden glow plus a subtle
pointer-parallax tilt. All of it collapses to a calm static scene under
`prefers-reduced-motion`. Until you add the two transparent PNGs it falls back to placeholder
photos, so the layering effect only looks right once the real cut-out PNGs are in place.

## Things to confirm before launch

- **Prices** are set to the live gram-based pricing: 10g ₹249 (MRP ₹449), 20g ₹489 (MRP ₹898), 50g ₹1,099 (MRP ₹2,245). Edit the `data-price` / `data-mrp` attributes on the pack options in `index.html` to change them.
- **Review names/text** are illustrative. Swap for real verified reviews.
- **Claims & disclaimer** — the footer carries an Ayurvedic-use disclaimer. Have your team confirm all health claims comply with local advertising rules.
- **Fonts** load from Google Fonts for convenience. For best performance, self-host Sora + Plus Jakarta Sans with `@font-face` and `font-display: swap`.

## Order payload shape (what `orderEndpoint` receives)

```json
{
  "pack": "2",
  "fullName": "Rahul Sharma",
  "phone": "9812345678",
  "email": "rahul@example.com",
  "pincode": "560001",
  "address": "12 MG Road",
  "landmark": "Near Metro",
  "city": "Bengaluru",
  "state": "Karnataka",
  "payment": "cod",
  "amount": 1199,
  "product": "Shilajit Resin AshwaGold",
  "ts": "2026-06-16T10:00:00.000Z"
}
```
