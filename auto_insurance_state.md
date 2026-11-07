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

## Open / next
- [ ] Owner buys the VPS; then add SSH key, create `.env` (new ADMIN_PASS, APP_URL), first deploy.
- [ ] Owner sends the domain → A record to the VPS, `DOMAIN` + `APP_URL` in `.env`.
- [ ] GitHub: no remote yet — create a private repo (owner's call) and add the VPS secrets.
- [ ] Fine-tune: car-insurance landing page as `/`; click-out to the owner's main affiliate link with
      click tracking (+ subid passthrough); Meta event on click-out (this copy's pixel + CAPI);
      block Rohit's states — Tier 1 AK CA ND NV SD WY (never), Tier 2 FL GA and Tier 3 AL HI RI
      (blocked by default).
- [ ] Remove or hide Nutriherbs-only features in the panel (COD, Shiprocket, Razorpay, WhatsApp
      recovery, voice calls, CRM/courier) once the click-out funnel works.

## Behavior rules
- Verify every change (syntax + embedded admin JS + local run) before commit. End commits with the
  Claude co-author line.
- Never commit secrets or `.env`; never point anything at Nutriherbs' pixel, domains, bucket or GCP.
