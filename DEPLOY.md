# Deploy to a Hostinger VPS

One VPS runs everything: the Node app (panel + landing pages + SQLite) and Caddy in front of it
for HTTPS. Recommended plan: **KVM 2** (2 CPU / 8 GB), **Boston** data centre, **Ubuntu 24.04**.

## 1. One-time server setup
1. Buy the VPS in hPanel. Pick Ubuntu 24.04 (the "Ubuntu 24.04 with Docker" template saves step 3).
2. Add an SSH key in hPanel → VPS → SSH keys, so you (and the deploy) can log in without a password.
3. If Docker isn't installed: `curl -fsSL https://get.docker.com | sh`
4. Make the app folder and its settings file:
   ```bash
   mkdir -p /opt/auto-insurance && cd /opt/auto-insurance
   nano .env        # paste .env.example and fill it in: at least ADMIN_PASS and APP_URL
   ```

## 2. Automatic deploys (push to main = live)
In the GitHub repo → Settings → Secrets and variables → Actions, add:
- `VPS_HOST` — the VPS IP
- `VPS_USER` — usually `root`
- `VPS_SSH_KEY` — a private key whose public half is in the VPS's `~/.ssh/authorized_keys`
- `VPS_PATH` (optional) — defaults to `/opt/auto-insurance`

Every push to `main` then runs the checks, copies the code to the VPS and runs
`docker compose up -d --build`. Without `VPS_HOST` the workflow only runs the checks.

Manual deploy instead: copy the folder to the VPS and run `docker compose up -d --build` there.

## 3. Domain + HTTPS
Until your own domain is ready, the Hostinger name of the VPS works too (e.g. `DOMAIN=srv2137805.hstgr.cloud`),
and `REDIRECT_FROM=http://<VPS IP>` sends the bare IP there. HTTPS also turns on HTTP/2 and HTTP/3 (UDP 443).

1. Point the domain's **A record** at the VPS IP (Hostinger DNS or wherever the domain lives).
2. In `/opt/auto-insurance/.env` set `DOMAIN=yourdomain.com` and `APP_URL=https://yourdomain.com`.
3. `docker compose up -d` — Caddy fetches the certificate on its own.

## Useful commands (on the VPS, in /opt/auto-insurance)
- Logs: `docker compose logs -f app`
- Restart: `docker compose restart app`
- Database file: inside the `data` volume (`docker volume inspect auto-insurance_data`).
  Set `LITESTREAM_BUCKET` in `.env` to also stream it to a GCS bucket you own.

## Run on a Mac/PC for testing (no Docker needed, Node 22.13+)
```bash
cd src/server
DATA_DIR=/tmp/ai-data PORT=4000 ADMIN_PASS=pick-one node server.js
```
Then open http://localhost:4000 and http://localhost:4000/admin
