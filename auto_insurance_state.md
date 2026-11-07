---
name: Auto insurance (copy of the Nutriherbs stack) state (as of 2026-11-07)
description: Single source of truth for this copy — where it came from, what was changed for safety, how to run and deploy it, and what is still open.
type: state
---

# Auto insurance panel + landing pages — a copy of the Nutriherbs stack

A ditto copy of the Nutriherbs landing/checkout + Node backend + admin panel, to be fine-tuned into
a **US car-insurance click-out funnel** (Meta ads → landing page → the owner's affiliate link).
Everything Nutriherbs had is still in the code (orders, WhatsApp recovery, voice calls, Shopify,
Shiprocket, Razorpay, CRM, P&L, Insights, page builder, Meta/Google ads analytics); it is inert
until keys are configured.

## Origin
- `git archive` of `bitan-del/nutriherbs-landing` **origin/main @ cfe4cdd** (2026-11-03), exported
  2026-11-07 into `~/Desktop/auto insurance` with a fresh git history. The user's Nutriherbs clone
  (`~/Desktop/nutriherb`) was not touched.
- No Nutriherbs database, customers, orders or secrets were copied (secrets lived in Cloud Run env,
  Secret Manager and the prod DB, never in the repo).

## Disconnected from Nutriherbs (safety changes)
- **Meta pixel**: `643525794033129` replaced by the placeholder `__META_PIXEL_ID__` in every page
  and in `src/js/app.js` + `src/glutathione/js/checkout.js`. `withPixel()` in `server.js` fills it
  from `config.capi.pixelId` (env `META_PIXEL_ID` / Settings) for every HTML page
  (`withLandingDefaults`) and every `.js` file (`serveStatic`). Blank until configured → no events go
  anywhere. Default `capi.pixelId` is `""`.
- **Wigzo**: Nutriherbs' org key removed from `src/js/wigzo.js`; the tracker does not load while the
  key is blank.
- **Site registry seeds**: the first-boot rows for `nutriherbs.in` (storefront) and `vedroots.shop`
  (with VedRoots' pixel `3926524380927040`) are removed — the copy starts with no tracked sites.
- **WhatsApp number**: default `businessNumber` and the `|| "918588088955"` fallbacks in `server.js`
  are now `""`. The old number is still printed in the Nutriherbs HTML pages (content to be replaced).
- **URLs**: `appUrl()` falls back to `APP_URL` env then `http://localhost:4000` (was
  first.try.nutriherbs.in); `domainOfVisit` falls back to `localhost`; the Razorpay-link CAPI host,
  DoubleTick webhook URL and Shiprocket page URL are built from `appUrl()`.
  `tools/analytics-mcp` + `tools/landing-mcp` default `NUTRI_BASE` to `http://localhost:4000`.
- **Deploy**: Cloud Run workflow (Nutriherbs GCP project) and `deploy-to-cloud.*`, `src/DEPLOY.md`,
  `src/nutriherbs_landing_state.md` deleted. Litestream replica path is `autoinsurance` and Litestream
  only runs when `LITESTREAM_BUCKET` is set (use this business's own bucket).
- Left as is (harmless on an empty DB): owner/test numbers in the WhatsApp blocklist, dated one-off
  Nutriherbs routines (e.g. the 30 Aug–1 Sep Yes/No blast — flag-gated, finds 0 leads), comments.

## Run locally (Mac, no Docker needed — Node 22.13+; prod image is Node 24)
```bash
cd src/server
set -a; . ../../.env; set +a          # .env = local test login (gitignored)
DATA_DIR=/tmp/ai-data PORT=4000 node server.js
```
Open http://localhost:4000 and http://localhost:4000/admin (user `admin`, password in `.env`).

## Verified 2026-11-07 (local, Node v22.23.4, fresh DB)
- `node --check` on every server module; the admin page's embedded script (~1 MB) and the login
  page script extracted and `node --check`ed clean.
- `/` and landing pages 200; `/admin` → 302 `/admin/login`; wrong password and the old default
  `change-this-password` → 401; new password → 200 + session cookie; `/api/admin/data` 200 with the
  cookie, 401 without.
- No page or script contains the Nutriherbs pixel or Wigzo key; placeholder becomes `""` when unset
  and the configured id when `META_PIXEL_ID` is set (tested with a dummy id).
- Running with a fetch/http/child-process logger: zero outbound calls and no errors over the run.
- `node --test tools/attribution-fixture.mjs tools/landing-defaults.mjs` → 7/7 pass.

## Deploy plan (Hostinger VPS) — see DEPLOY.md
- Buy **KVM 2** (2 CPU / 8 GB), **Boston**, **Ubuntu 24.04** (+ Docker template). The Hostinger account
  currently has only a shared Business Web Hosting plan (14 sites) and no VPS; shared hosting cannot
  run this app.
- `docker-compose.yml`: `app` (src/Dockerfile, `data` volume at /data, `mem_limit 4g`, heap 2048) +
  `caddy` (`Caddyfile`, automatic HTTPS once `DOMAIN` is set; plain HTTP by IP before that).
- `.github/workflows/deploy.yml`: checks, then rsync + `docker compose up -d --build` over SSH using
  secrets `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY` (`VPS_PATH` optional). Skips the deploy until set.
- Server settings live in `/opt/auto-insurance/.env` on the VPS (template: `.env.example`).

## LIVE (2026-11-07)
- **Server:** Hostinger VPS **srv2137805** (`2.24.86.207`, new Hostinger account, Ubuntu 22.04.5,
  2 CPU / 7.8 GiB / 95 GB). Docker 29.9 + compose plugin from Docker's apt repo, enabled on boot.
  NOT srv1607524 (`187.127.155.30`) — that is an older, unrelated server of the owner's; never deploy there.
- **URL:** http://2.24.86.207 (plain HTTP until a domain is set). Admin: http://2.24.86.207/admin.
- **On the server:** `/opt/auto-insurance` (code from `git archive HEAD`, deployed commit c7a7d56) +
  `/opt/auto-insurance/.env` (mode 600). DB on the `auto-insurance_data` volume.
- **Admin password:** only in the server `.env` and its copy `~/Desktop/auto insurance/.env.vps`
  (gitignored). The local test password in `.env` does NOT work on the server.
- **SSH:** key `~/.ssh/auto_insurance_vps` on the owner's Mac (comment `auto-insurance-deploy`),
  installed in the VPS root `authorized_keys`.
- **Verified from outside:** `/` + landing pages 200; `/admin` → 302 login; wrong and local-test
  passwords 401, server password 200; data API 401 without cookie. No Nutriherbs/VedRoots pixel and no
  Wigzo key in any page. App ~67 MB RAM idle, 0 errors in app/Caddy logs. Real reboot: both containers
  came back on their own (`restart: unless-stopped`, docker enabled).
- **Manual deploy** (until GitHub auto-deploy is wired):
  `git archive HEAD | ssh -i ~/.ssh/auto_insurance_vps root@2.24.86.207 'tar -x -C /opt/auto-insurance'`
  then `ssh … 'cd /opt/auto-insurance && docker compose up -d --build'`.
- Still Nutriherbs **content**: the pages are the shilajit pages, so their text keeps Nutriherbs'
  WhatsApp number (wa.me/918588088955), nutriherbs.in mentions and one og:image URL on
  first.try.nutriherbs.in. Goes away when the car-insurance page replaces them.
- Pre-existing (also in the Nutriherbs original, same line): boot warns `[admin] 1 escape(s) inside
  ADMIN_HTML_SRC will be eaten` — `\D` in a template literal at ~line 29607 becomes `D`.

## Ferum AI + Nutriherbs pages removed (2026-11-07, later)
- **Name:** the panel is **Ferum AI** (owner's spelling; "Fe", iron, the trace element in every human).
  Login page: periodic-table "Fe / 26" tile + tagline *"Traced in every human. Tracked in every click."*;
  admin `<title>` and header, and the boot log line, say Ferum AI.
- **Removed:** every Nutriherbs product page and its files — AshwaGold (dark, light, classic, /secure,
  /shiprocket, /ashwagold-magic), Shilajit Resin (+ /new), Testo Test, Glutathione (all 4 pages +
  checkout), Titanik (+ /ohyes-tablets, vedroots.shop ALT_DOMAINS row), /order, thank-you and policy
  pages; `src/css/`, page scripts (app, magic, shiprocket, ohyes-lead, titanik-lead), product images
  under `src/assets/` (kept `assets/ivr/` voice clips) and `src/tools/` image scripts. ~115 MB.
- **Server:** `PAGES`, `PAGE_LABELS`, `STOCK_PAGES`, `ALT_DOMAINS`, both `INTERNAL_PAGES`, the settings
  `pages` list, the builder clone `SITE` list and the admin "Site pages" list now hold only `/`.
- **Home `/`:** `src/index.html`, a neutral noindex placeholder ("Compare auto insurance quotes —
  being set up") until the car-insurance page replaces it.
- **Test:** `tools/landing-defaults.mjs` now asserts every old Nutriherbs URL returns 404.
- Left on purpose: Nutriherbs **backend** features (orders, WhatsApp/voice recovery, Shiprocket,
  Razorpay, CRM) and their labels — removed as their own change once the click-out funnel works.
- `/js/track.js` / `/js/site-track.js` answer 404 until a connected site is added in Settings (the
  Nutriherbs storefront row they fell back to is gone) — expected.

## Click-out funnel (2026-11-07, later)
- **`/` landing page** (`src/index.html`): ZIP → "Do you have car insurance right now?" → `/go`. Copy follows
  the ad research (short promise, "compare in minutes", Free / No obligation / About 2 minutes, no
  unapproved savings numbers). Mobile-first, system fonts, ~16 KB, noindex. Meta pixel loads only when
  `META_PIXEL_ID` is set (placeholder pattern). Inline visit tracker = `server/pages.js` TRACKER, so
  visits show in Analytics and share `nh_sid`. Footer: affiliate disclosure + `/privacy`
  (`src/privacy.html`, generic — **needs the business name + contact email before ads run**).
- **`src/server/clickout.js`** (wired in `server.js` right after `diagRequest`):
  - `GET /api/clickout/check?zip=` → state + allowed. Not-allowed checks are recorded as `blocked`
    (one row per sid+ZIP) so leaked blocked-state ad traffic is visible.
  - `GET /go` → validates ZIP→state (USPS 3-digit prefixes) and tiers (Tier 1 never; Tier 2/3 only when
    ticked in admin), records the click in `clickouts`, sends a server-side Meta **Lead** (CAPI,
    event_id = click id, deduped with the browser pixel Lead), then 302s to the offer link. No link set →
    503 "temporarily unavailable" holding page (recorded `no_url`).
  - Offer link is a **template** (setting `clickout_url`, env fallback `CLICKOUT_URL`): `{click_id}`
    `{zip}` `{state}` `{insured}` `{utm_*}` `{fbclid}` `{sid}` are filled per click; without placeholders
    it is used as pasted.
- **Admin `/admin/clicks`** (link "Click-outs" in the panel's top menu): paste the offer link, tick Tier
  2 / Tier 3, KPIs (today / 7 / 30 days), by state, by ad (utm_source / campaign / content), latest 100.
- **Test:** `tools/clickout-fixture.mjs` (also in the deploy workflow).

## Jev compare — which creative / which video sells more (2026-11-07, later)
- Admin → Insights → Analytics → **Ads & creatives** → "Jev · which creative will work better?". Owner chose
  Ferum AI and "sale = an order placed".
- **Jev 1.14 reads the pictures itself** (docs.typesafe.ai/images, changelog 14 Oct 2026): images go in the
  request's `assets` map (base64 JPEG/PNG, 280–1568 px a side, request ≤ 32 MiB) with header
  `TypeSafe-Danger-Zone-Images: true`; TypeSafe calls it "Dreamer-ready", not production-ready (said in the panel).
  **No native video**: TypeSafe's advice is ordered frames with times, which is what we send.
- **Browser** (`src/js/jev-compare.js`, loaded by the admin page, owns `#jevBody`): images → JPEG ≤ 1024 px
  (small ones scaled up to 280); videos → ~6 frames (0.3 s, 1.5 s, 3 s, ½, ¾, end) ≤ 768 px via `<video>`+canvas
  (WebM with unknown length is probed first). No server image library needed.
- **Server** (`src/server/jev-compare.js`, wired after clickouts): one System One request per comparison —
  `best` Choice over the creatives (calibrated chance each is best), `worth_<k>` Noul (test budget?), and 0–4
  Score per creative on atomic dimensions (images: scroll-stop, clarity, trust, fit; videos: 3-second hook,
  clarity, trust, call to action) combined with fixed weights in code. `max_tokens_exceeded` → retry with
  `TypeSafe-Danger-Zone-Long-Context: true`, then (videos) 5 and 3 frames. Runs + small thumbnails stored
  (`jev_compare_runs`, `jev_images`). Context (product, audience, market notes from the ad research) is
  remembered in `jev_compare_context`; notes can be switched off per run.
- Key: existing write-only `jev_api_key` (`apikey_…`), pasted in the panel. `JEV_ENDPOINT` env overrides the
  URL (tests). The old single-ad forecast (buyer grade / ROAS / RTO, built on Nutriherbs' India COD data) is
  still in `server.js` but no longer drawn (`jevMaybeLoad` / `jevRender` hand over to `window.jvcMount`).
- **Test:** `tools/jev-compare-fixture.mjs` — a stand-in System One that enforces the documented request rules
  (header, every asset referenced, base64 JPEG/PNG, 5-level scores) and forces the long-context retry.
  Browser-checked with real MP4s (6 frames each) and PNGs. **Not yet run against the real Jev** (no key here).

## Speed (2026-11-07, later)
- **Address is now https://srv2137805.hstgr.cloud** (Hostinger's name for the VPS; Let's Encrypt cert via
  Caddy). `http://2.24.86.207` 308-redirects there (`REDIRECT_FROM`). HTTP/1.1, HTTP/2 and HTTP/3 (UDP 443)
  are on. Server `.env` and `.env.vps`: `DOMAIN=srv2137805.hstgr.cloud`, `APP_URL=https://srv2137805.hstgr.cloud`.
- Measured from India (RTT 250-370 ms to Boston; the server itself answers in ~0.3 s, idle CPU): the panel's
  12 start-up API calls 5.1 s on HTTP/1.1 -> 1.5 s on one HTTP/2 connection; admin repeat visit 2.4-3.7 s
  (340 KB every time) -> 1.0 s (304, ETag = ADMIN_BUILD); landing 1.3 s -> 0.8 s.
- `?v=<hash>` .js/.css cached a year; admin `load()` runs one at a time.
- Further: Cloudflare in front once the real domain exists (TLS ends near India); trimming the Nutriherbs-only
  admin features would shrink the ~1 MB admin script (first visit 2.4 s).

## Open / next
- [x] VPS bought (srv2137805) and the copy deployed — see LIVE.
- [ ] Owner sends the domain → A record to `2.24.86.207`, then `DOMAIN` + `APP_URL=https://…` in
      the server `.env` (and `.env.vps`), `docker compose up -d` → Caddy gets HTTPS.
- [ ] GitHub repo exists (bitan-del/auto-insurance-landing, private). Auto-deploy needs repo secrets
      `VPS_HOST=2.24.86.207`, `VPS_USER=root`, `VPS_SSH_KEY` (owner's OK first — it uploads a server key).
- [x] Car-insurance landing page + click-out funnel — see "Click-out funnel".
- [ ] Owner pastes the affiliate link in Admin → Click-outs (until then /go shows a holding page).
- [ ] Owner sets this site's Meta pixel + CAPI token (`META_PIXEL_ID`, `META_CAPI_TOKEN` in the server `.env`).
- [ ] Add the business name + contact email to `src/privacy.html` before ads run.
- [ ] Owner pastes the TypeSafe (Jev) key in the Jev panel, then a first real comparison to confirm Jev 1.14's
      answers (only a stand-in has been called so far).
- [ ] Later: link each compared creative to its Meta ad and score Jev's pick against real orders.
- [ ] Remove or hide Nutriherbs-only features in the panel (COD, Shiprocket, Razorpay, WhatsApp
      recovery, voice calls, CRM/courier) once the click-out funnel works.

## Behavior rules
- Verify every change (syntax + embedded admin JS + local run) before commit. End commits with the
  Claude co-author line.
- Never commit secrets or `.env`; never point anything at Nutriherbs' pixel, domains, bucket or GCP.
