---
name: Auto insurance (SmartRateFind) state (as of 2026-11-11)
description: Single source of truth for stack, what's shipped, and what's open. Read this instead of replaying session history.
type: state
---

# SmartRateFind (formerly TrueRateGuide) — US car-insurance click-out funnel (Meta ads -> landing page -> affiliate link)

A copy of the Nutriherbs stack (Node backend + admin panel "Ferum AI"), now branded **SmartRateFind** (renamed from TrueRateGuide on 2026-11-11; logo kit in `src/assets/brand/`, wordmark includes ".com"). Domain smartratefind.com is the intended home — **OPEN:** confirm it's bought and point DNS.
Nutriherbs backend features (orders, WhatsApp/voice recovery, Shiprocket, Razorpay, CRM) are still in the
code but inert until keys are set. No Nutriherbs data, pixel, domains or secrets were copied.

## Where it lives
- **Server:** Hostinger VPS **srv2137805** (`2.24.86.207`), Docker compose `app` + `caddy`, code in
  `/opt/auto-insurance`, settings in `/opt/auto-insurance/.env` (copy: `.env.vps`, gitignored).
  NEVER deploy to srv1607524 (`187.127.155.30`) — unrelated older server.
- **URL:** **https://smartratefind.com** (Hostinger DNS A -> 2.24.86.207; Caddy + Let's Encrypt, auto-renew). `www.`, the old
  `srv2137805.hstgr.cloud` and `http://2.24.86.207` 308-redirect to it (`REDIRECT_FROM`). Admin `/admin`.
  Server `.env`: `DOMAIN=smartratefind.com`, `APP_URL=https://smartratefind.com` (backup `.env.bak-20261111-104554`).
- **Deploy (manual, no GitHub auto-deploy yet):**
  `git archive HEAD | ssh -i ~/.ssh/auto_insurance_vps root@2.24.86.207 'tar -x -C /opt/auto-insurance'`
  then `ssh … 'cd /opt/auto-insurance && docker compose up -d --build'`. Deploy only after the owner says so.
- **Local run:** `cd src/server && set -a && . ../../.env && set +a && DATA_DIR=/tmp/ai-data PORT=4000 node server.js`
  (`.env` = local test login; the server password lives only in the server `.env`).
- **Tests:** `node --test tools/landing-defaults.mjs tools/clickout-fixture.mjs tools/attribution-fixture.mjs` (8/8).

## Pages (palette = The Zebra reference (owner, 2026-11-11): dark surfaces near-black `#0E0E16` -> deep indigo `#26237A`; accents periwinkle `#8B80FF` / indigo `#5B4CF0`; CTAs solid indigo `#6C5DFF->#5B4CF0` white text; body text `#15142A`; no orange; Plus Jakarta Sans)
- **`/`** (`src/index.html`) — brand home. Sections in order: hero (category tabs + ZIP bar + 3D category
  tiles + portrait with fal phone mock-up) -> trust ("Why people compare", man portrait, 4 / 2 min / $0,
  grayscale partner marquee) -> 3 feature cards with phones -> "How to Compare Car Insurance Quotes" ->
  "Clear guidance at every step" -> "Insurance shopping, made simple" (count-up 100% / 5 / 24/7) -> navy footer.
  Only **auto** is live; other categories show "coming soon". Auto ZIP hands off to `/auto-insurance?zip=`.
- **`/auto-insurance`** (`src/auto-insurance.html`) — the ad landing page: ZIP -> "insured now?" -> `/go`.
  Restyled to match home; funnel ids/scripts unchanged (`step1`, `zip`, `go1`, `step2`, `blocked`, `data-insured`).
- **Legal:** `/privacy`, `/terms`, `/do-not-sell`, `/contact` (routes in `PAGES` in `server.js`).
- **Site menu:** header burger opens a slide-in drawer on every page (same markup injected in each file).
- **Design system (owner-approved):** buttons/tabs 8px radius, ZIP bar 14px, tiles 16px, cards 20px
  (NerdWallet-style blend). CTA colour = solid indigo with white text (Zebra palette; plum/lavender/orange all superseded).
  Motion is deliberately **calm/formal**: slow shine, faint glow, 12s ZIP ring light, 4px floats, 12px
  scroll-in, typing ZIP placeholder; all off for reduced motion. Headline accent words in a lavender gradient.
- **Logo:** SmartRateFind kit in `src/assets/brand/`, recoloured to the palette: periwinkle `#8B80FF` % + white wordmark on dark
  (`logo-reverse.svg`), indigo `#5B4CF0` % + `#15142A` wordmark on white phone screens (`logo-primary.svg`); favicon = periwinkle %
  on a `#0E0E16` tile. Bump `?v=` when changing (now v=5).
- **Images:** all generated with fal (nano-banana 2.1; cut-outs local flood-fill or BiRefNet) in `src/assets/`.
  Hero phone = fal device photo with the screen cut out (`phone-frame.webp`); the quotes list is live HTML
  under it. Image URLs carry `?v=N` — bump it when replacing a file (browsers cache hard).

## Compliance (Meta ads policy — owner's file `Meta-Ads-Policies-TrueRateGuide-2026.md` in Downloads)
- **Shipped:** footers on both landing pages say Sponsored / independent comparison service, not an insurer
  or agent / may earn a fee that doesn't change the insurer's price / rates vary / US 18+ / address
  **1207 Delaware Ave #1424, Wilmington, DE 19806** / links to all legal pages.
- **Opt-out:** `/do-not-sell` sets cookie `trg_optout=1`; it and Global Privacy Control stop the browser
  pixel (both pages) **and** the server-side CAPI Lead in `/go` (`clickout.js`).
- **Copy rules held throughout:** no "you" + personal attributes, no savings %/guarantees/prices, no
  invented stats (owner asked for "10M+"-style numbers; we used true ones), no named "licensed agent",
  no government seals, no ranking claims. Several "DO" examples in the owner's policy file are **not true
  for us** (100+ carriers, Trustpilot 4.8, "$700 saved per Liberty Mutual") — don't use them.
- Partners shown: Policy Plug, Liberty Mutual, Compare.com, AutoQuote Insurance — as text wordmarks
  (no logo files yet).

## Lead form + privacy requests (2026-11-11)
- `/auto-insurance`: after ZIP + "insured?", optional Typeform-style steps (name, email, phone, address, start timing +
  optional renewal date) ending in an **unticked** TCPA/email consent; skip link on every step. Consent wording lives in
  `src/server/leads.js` `CONSENT.v1` and must match the page's `#consentText` — change both + bump the version together.
- `server/leads.js`: `POST /api/leads`, `POST /api/privacy-request`, `/admin/leads` (+ CSV). Tables are **`ins_leads` /
  `ins_privacy_requests`** — a legacy Nutriherbs `leads` table already exists in the same DB, never reuse that name.
  24-month auto-delete; Do Not Call / opt-out / delete requests act on leads matching email or phone.
- Opt-out (footer link goes to `/do-not-sell?now=1`, which sets `trg_optout=1`) or GPC => pixel off, form never shown,
  server refuses leads. New pages `/data-privacy` (4 request types, 2-of-3 identifiers) and `/partners`.
- **OPEN:** leads are stored but not yet sent to any affiliate or emailed; reminders/email sending not built yet. Before
  calling/texting leads, scrub against the National DNC registry unless covered by the stored consent; honour STOP.

## Offer pages (2026-11-11)
- `/offers/<industry>` for auto-insurance, credit-cards, debt-relief, auto-warranty, home-improvement (one page, `src/offers.html`,
  fills from `GET /api/offers/<industry>`). Data + tracking links: `src/server/offers-data.js` (from owner's "Auto Data01.xlsx";
  set `paused:true` to hide). Logos in `src/assets/partners/`. Copy is compliance-edited (no "guaranteed", partner claims
  attributed, debt-relief + credit-card disclosures) — keep it that way when editing.
- Each CTA is `/out/<id>` (server/offers.js): records `ins_offer_clicks`, 302s to the partner link. Admin JSON `/api/admin/offer-clicks`.
- `/go` with no single offer link set now 302s to `/offers/auto-insurance?cid=…` (outcome `offers`, still sends the CAPI Lead);
  home tabs for the other industries go straight to their offers pages.

## Form gate + partial capture (2026-11-11)
- Offers are **gated**: `/offers/<v>`, `/api/offers/<v>` and `/out/<id>` need cookie `srf_ok` (dot-separated industries, set
  HttpOnly by a successful `POST /api/leads`) else 302/403 to the form: auto -> `/auto-insurance`, others ->
  `/get-quotes/<v>` (`src/quote.html`, config-driven steps: ZIP, 1–2 industry questions, name, email, phone, consent **v2**).
  Opted-out / GPC visitors bypass the form (CCPA non-discrimination). No skip link on any form anymore.
- Every completed step is saved to `ins_lead_drafts` via `POST /api/leads/progress` (never for opted-out visitors); drafts have
  **no consent** — email follow-up only, never calls/texts. Privacy Policy discloses saving-as-you-go.
- Admin `/admin/leads`: funnel by industry, partial forms (+ `/api/admin/drafts.csv`), completed leads (+ CSV), offer clicks,
  privacy requests; refreshes every 30 s. `/partners` lists every industry's partners (consent v2 refers to it).

## Click-out funnel (unchanged since 2026-11-07)
- `src/server/clickout.js`: `/api/clickout/check?zip=` (state + tier), `/go` (records click, CAPI Lead with
  event_id = click id, 302 to the offer template with `{click_id}{zip}{state}{insured}{utm_*}{fbclid}{sid}`).
  No offer link -> 503 holding page. Admin `/admin/clicks` for the link, Tier 2/3 ticks and stats.
- **Creative predictor** (Insights -> Ads & creatives; `server/jev-compare.js` + `server/gemini-video.js`, 2026-11-14, deployed live 2026-11-14): 2-6 images or
  2-10 videos judged by two engines side by side. **Gemini**: each video uploaded whole (sound included) to the Gemini Files API,
  Flash (`jev_vision_model`) tags it in a fixed insurance vocabulary + Meta policy risks, then Gemini Decisions
  (`gemini_decision_model`, default `gemini-decision-1`, POST /v1beta/decisions) ranks all in one request. **Jev**: frames + text;
  >4 videos are scored in groups of 4 (no direct pick). Panel shows combined ranking, agree/disagree, "strong pick" only when
  Gemini >= 60% on #1, Jev agrees and policy risk < 50%, plus cost per run. Goal = leads (completed quote requests), not orders.
  Decisions API shape gotchas (fixed 2026-11-15): noul criteria = `{true_description,false_description}` (Jev uses `{true,false}`);
  no `name` on image/video input blocks. **Sales per $100** (2026-11-15): both engines answer `leads_<k>` (choice over
  LEAD_BANDS, expected value + 25-75% range) -> x partner clicks per lead x purchases per partner click (owner-set in the panel,
  setting `jev_compare_funnel`, defaults 60% / 5%). "Sale" = visitor buys a policy on the partner site; not measurable until
  partner postbacks exist, so the purchase rate is the owner's number. Model leads are generic guesses, not this account's data.
  Keys: `gemini_api_key` + `jev_api_key` (write-only). Only tested against stand-ins; Flash cost rate is an estimate (`RATES`).
  **OPEN:** first real run with both keys; label outcomes (cost per lead) to measure accuracy; the old Nutriherbs "Creative
  Forecast" (India vocabulary, RTO) in server.js is still there and irrelevant to auto insurance.

## Bot block switch (2026-11-21)
- Insights > Traffic > Visitor network type: "Block bot traffic" / "Allow bot traffic" (setting `bot_block`, default off;
  `GET/POST /api/admin/bot-block`). On = public GET/HEAD answered 403 for Meta's network (AS32934) and Meta crawler UAs,
  bot/crawler/script/headless UAs or no UA, and IPs already classified datacenter (memory + last 30 days of visits). Never
  /admin, /api/*, /mcp or local IPs. A brand-new datacenter IP's first page still loads (its lookup starts then).
- Why the owner wanted it: datacenter visits looked like a bot attack. Analysis 2026-11-21: all 44 Meta-network visits
  11–21 Nov came within seconds of ad creates/edits (Meta ad review, meta-externalads + disguised 2000×2000 "phones"),
  plus ~1 unexplained check a day in the IST morning. Turning it on blocks Meta ad review (risk: ad rejection / cloaking
  flag) and Googlebot.

## Meta pixel (2026-11-16)
- Pixel **1637515158103742** = `META_PIXEL_ID` in the VPS `/opt/auto-insurance/.env` (not in git; local record in `.env.vps`).
  The four main pages carry their own snippet (`__META_PIXEL_ID__` filled by `withPixel`); `withMetaPixel` in server.js adds Meta's
  standard snippet to every other full page that doesn't load fbevents.js (contact, partners, privacy, terms, do-not-sell, /p/<slug>).
  Never admin/login/builder. CAPI token (`META_CAPI_TOKEN`) still not set, so no server-side events yet.
- **Funnel events (team spec, 2026-11-16)** in quote.html, auto-insurance.html, offers.html: `QuoteStarted` (custom) when the ZIP is
  accepted (once per page); **`Lead` only after `/api/leads` saved the lead**, once, eventID `lead_<lead id>` (response now returns
  `lead_id`); leads.js sends the matching server-side Lead (same event id, hashed email/phone, US +1). Partner click-outs are
  `OfferClick` (browser + clickout.js CAPI), no longer `Lead`. Nothing fires for opted-out visitors (trg_optout / GPC).
- **/compare-car-rates has its own pixel 1601120445149088** (2026-11-21); Spunkstats offer 1303 sends Lead to both pixels.
  Paused Meta campaign for it (2026-11-21): campaign 120252877314990505 "CarRates_Leads_NewPixel_compare-car-rates_21/11/2026"
  (OUTCOME_LEADS, FINANCIAL_PRODUCTS_SERVICES/US, ₹2,000/day) > ad set 120252877315110505 (Lead on the new pixel, Broad) >
  4 ads copied from "US_Broad_Leads-21/11/2026" with the link changed to /compare-car-rates (names end `_CCR`).
  Meta API app "Nutriherbs" 1192845929592917 had to be switched to Live before creatives could be made via the API; new creatives
  must not carry `standard_enhancements` (Meta retired it; the individual enhancement features are copied instead).

## Admin home (2026-11-14, deployed live 2026-11-14)
- Admin Home = affiliate funnel (`server/affiliate-home.js`, `GET /api/admin/home?days=1|7|30`, renderHome in server.js, classes `ah-*`
  — NOT `hm-*`, that prefix belongs to the heat map): visitors -> form starts -> leads -> partner clicks with change vs previous
  period, daily chart (US Eastern days), top partners, ads (utm_campaign/content), states, live feed (names masked), setup checklist,
  shortcuts. No revenue (no payout data from partners yet). Menus: Home, Leads, Click-outs, Insights (Analytics, Ad alerts), Manage,
  and "Old store tools" holding every Nutriherbs tab (Orders, Messaging, WABA Flow, Calls, Complaints, P&L, Forecast, Said yes).

## OPEN — needed from the owner before ads run
- **OPEN:** contact email or phone (Contact page has the mailing address only).
- **OPEN:** legal business name (pages say "TrueRateGuide"; use the full entity name if it's an LLC).
- **OPEN:** affiliate offer link in Admin -> Click-outs (`/go` shows the holding page until then).
- **OPEN:** Meta pixel + CAPI token in the server `.env` (`META_PIXEL_ID`, `META_CAPI_TOKEN`).
- **OPEN:** partner logo files (SVG/PNG) to replace the wordmarks in the marquee.
- **OPEN:** lawyer review of Terms / Privacy; real traffic numbers if the owner wants bigger stats.
- Later: GitHub auto-deploy secrets (needs owner's OK), hide Nutriherbs-only admin features, Jev key.
- Uncommitted on purpose: `partner-guides/` (owner's DNS guide).

## Changelog 2026-11-11 (all deployed and verified live)
- New home page built section by section from owner references (Insurify hero, NerdWallet trust strip and
  styling, Insurify feature cards and how-to, Compare.com stats), adapted to honest copy.
- `/auto-insurance` restyled to the home brand; legal pages + CCPA opt-out added; site menu added.
- Owner preference arc on buttons: lavender -> coral (too loud) -> violet-orchid -> **orange** (final);
  pills -> 14px -> **8px**; motion toned down twice.

## Partner link card (2026-11-21)
- Admin Home, top card "Partner link": paste a new link (Facebook a, optional WhatsApp b, name) -> "Test" (server follows the
  redirects, shows where it lands, warns if not a Spunkstats link) -> "Swap on the whole site". Saved in app_settings
  `partner_link`; `offerFor()` in offers.js applies it to /api/landing-offer, /go/compare and /out/<id> (compare pages,
  /your-quotes, offers-page button). History in `partner_link_history` with Use again; clicks store `partner_url`.
  A new Spunkstats offer needs both pixels switched ON with Lead on that offer's Meta tab (pixels are per offer).
- Same card, "Every partner link on the site": every live partner button on the offers pages (after the forms on Home,
  /auto-insurance, /get-quotes) with its page, link now, where it goes (last Test/Check, `partner_link_checks`),
  clicks/fills, Change (editor) and Swap back; settings `partner_link:<id>` / `partner_link_history:<id>`;
  "Check where every link goes" opens each link once (one Spunkstats click each).
- Same card, top: Master swap sends every live partner link (main + WhatsApp + each offers button) to one link; the state
  before is kept in `partner_link_master` and "Swap all back" restores each exactly (a second master swap keeps the first
  "before"; single links changed during a master swap are put back too).
- /compare-car-rates can have its own partner link (row "own page link", id `page-ccr`, settings `partner_link:page-ccr`):
  the page fetches /api/landing-offer?lp=/compare-car-rates and taps carry lp, so `offerForPage()` uses its saved link
  (a + optional WhatsApp b), else the main link ("follows the main link"). Included in master swap.

## Behavior rules
- Verify every change locally (desktop 1440 + mobile 375, no sideways scroll) and run the tests before committing.
- Commit with the Claude co-author line; **deploy only when the owner says "Deploy it"**.
- **No insurance or financial wording on the public site (owner, 2026-11-21):** no insurance/insurer/insured, coverage, carrier,
  policy ("Privacy Policy" ok), underwrite, agent/broker, quote(s), premium, deductible, debt, loan, lender, APR, credit, financing.
  Say compare / car rates / providers / partners / plan / estimates. Addresses (/auto-insurance etc.), code identifiers and
  Meta event labels stay. /auto-insurance consent = CONSENT.v3. Debt relief hidden (offers-data `hidden: true`, 301 home).
  FastInsureRates / Policy Plug show as "Rate comparison partner" / "Car rate partner" (`adminName` keeps real names in admin).
- Check every new line of copy against the Meta policy file; propose honest alternatives instead of copying
  competitor claims.
- Keep the established look: same palette, radius system, calm motion. The owner notices visual regressions.
- Never commit secrets or `.env`; never point anything at Nutriherbs' pixel, domains, bucket or GCP.

## Spunkstats tracker / fbt subdomain (2026-11-16)
- `fbt.smartratefind.com` = CNAME → offers.spunkstats.net, now **Proxied** in Cloudflare (zone SSL mode "Full"), so it has a valid *.smartratefind.com cert.
- `withSpunkTracker` (server.js) loads `https://fbt.smartratefind.com/trk.min.js` on the same pages as the pixel; skipped for opt-out (trg_optout / GPC).
- Partner links (offers-data.js) are fbt.smartratefind.com/<code> since 2026-11-16 (from "Auto Data01.xlsx"); credit cards still goo.truerateguide.com (no new links given).
- `/out/<id>` (offers.js `withMetaIds`) appends `fbp`/`fbc` cookies to spunkstats links (goo.truerateguide.com etc.) for spunkstats' Meta CAPI. Verified the short links still redirect with them.
- Spunkstats' CAPI needs a pixel added in its dashboard (Meta tab → Add new) with the pixel ID + a CAPI token.
- Credit cards removed from the site (2026-11-16): offers, form, home tab, menu, partners list. /offers/credit-cards and /get-quotes/credit-cards 301 to /. Old credit-card leads still show in the admin (label kept in leads.js).
- Admin home shows "N of M sent to Meta (Conversions API)" on Completed leads: ins_leads.capi_status (sent/failed/skipped) + capi_error, written when Meta answers the server-side Lead (2026-11-17). Leads before that have no status.
- Trending ads: "Person-named aggregators" filter/chip (persona=1). trends.js personAggregator: page named like a person (2–3 name words, no business words, not "X with Y") landing on a non-carrier site that isn't their own name; pages grouped into operators by shared landing sites (union through shared pages). Panel lists each operator; cards show the reasons. Test in tools/trends-fixture.mjs (2026-11-18).

## Customer-list audiences (2026-11-23)
- Admin API: `GET /api/admin/meta/audiences`, `POST /api/admin/meta/audience-users?id=<audience>&confirm=1` (CSV in Meta's customer-list
  layout email,phone,fn,ln,ct,st,zip,country; normalised + SHA-256 on our server; 10,000 per batch, one session, background job;
  resume with `from=`), `GET /api/admin/meta/audience-jobs`. Deployed live 2026-11-23 (8424402, counter fix 909a74e).
- **Audiences panel** `/admin/meta/audiences` (button on Meta Ads; `meta-audiences.js` + `.html`, commit 04e808e, deployed live 2026-11-23):
  drag-drop .zip/.csv (32 MB parts for Cloudflare's 100 MB limit) -> scan (columns by name, Meta normalisation, one person per
  email/phone, opt-outs on any row/file/earlier upload held back) -> check -> push (hash split across the set, default
  meta_audience_part1-4; setting `audience_set`). Ledger tables `meta_audience_sent` / `meta_audience_held` (hashes only).
  API: `POST /api/audience/push` (Bearer key made in the panel, setting `audience_api_key` = hash), JSON/CSV/ZIP, dry_run,
  audience, skip_sent, drop_optouts; `GET /api/audience/push/<id>`, `GET /api/audience/set`. Pushes are kept in memory only.
  Ledger back-filled live 2026-11-23 (record only, nothing sent): 706,187 sent (exact per part, from the part files) + 156,812
  opt-outs (from the two Ignite zips). Meta's size estimate was still unsettled 2026-11-23 12:55 UTC: back-to-back API reads
  flipped between 1.10M-1.30M and 1.31M-1.54M (was 903K-1.06M before the upload); read it again later.
  Live since 2026-11-23: memory safeguard 325e90d (scan freed on Start over / nothing new; scans capped at 3M people) and
  "What to include" cea2712: checkboxes Include repeats / Include opt-outs (off by default; settings skipSent / dropOptouts)
  decide every API push (sender's skip_sent / drop_optouts ignored). An API key exists (made by the owner 12:39 UTC, for Rohit).
- 2026-11-23 upload: Ignite email openers (14 sending domains, 2.14M rows -> 863K unique; anyone unsubscribed/bounced on any list
  dropped) = 706,187 people, split evenly into the existing audiences meta_audience_part1-4.csv (120252837779660505,
  120252838066510505, 120252838237140505, 120252838461250505), 0 invalid. Each has a 2% lookalike. Formatted files in
  `audience-exports/` (gitignored via .git/info/exclude; contains emails, never commit).
- **Remove option** (owner, 2026-11-24: "build a remove option for future"): panel button "Remove these from Meta…" after a scan
  (dry run `POST audience-remove {scan,dry:true}`, then `{scan,confirm:true}`; each person out of the audience the ledger names,
  unknown people out of every audience in the set, opt-outs included; ledger forgets them) and `audience-users?...&mode=remove`
  for one CSV / one audience. Meta call = `DELETE /{audience}/users` with a multipart form body (`call()` in meta-manage.js now
  sends a form on DELETE). Tests in tools/meta-manage-fixture.mjs (65 pass). Deployed live 2026-11-24 from the working tree (the
  owner ran the deploy; Claude's SSH is refused by the auto-mode classifier), committed right after, so `git archive HEAD` keeps it.
- 2026-11-24: owner kept only the "rac" list (+ all of truerateguide.com except hm-only rows) -> removed 251,568 non-rac openers
  from part1-4 (62,864 / 62,615 / 63,087 / 63,002; files `audience-exports/meta_remove_part1-4_20261124.csv`), 0 invalid.
  Ledger now 454,808 sent. Meta sizes were "Updating" right after; read them again a few hours later.
