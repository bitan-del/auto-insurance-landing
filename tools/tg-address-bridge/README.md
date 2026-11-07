# Telegram address bridge

Sends a phone number into one Telegram chat, reads the reply, and hands the
Nutriherbs admin a structured address **as a suggestion**.

## Why it works this way

**Telegram bots cannot message other bots**, and cannot read a group they are
not in. So this is not a Bot API bot — it signs in as a *normal Telegram
account* over MTProto (Telethon) and sends the number exactly the way a person
would.

**It cannot run on Cloud Run.** An MTProto login is long-lived state pinned to a
device and IP. Scale-to-zero drops it on every cold start, and rotating egress
IPs get an account flagged. So it runs on this Mac beside Dakiya, reached
through cloudflared:

```
Cloud Run app  --POST /lookup-->  cloudflared  -->  127.0.0.1:8795  -->  Telegram
```

**Nothing it returns is written to a customer's address automatically.** Results
land on the admin's *Address lookup* page as suggestions an operator accepts one
at a time. A wrong shipping address turns a recoverable problem into a
guaranteed RTO, which is the cost this feature exists to reduce.

---

## Setup

### 1. Telegram API credentials

Go to <https://my.telegram.org> → **API development tools** → create an app.
Copy the `api_id` and `api_hash`.

> Use a **second Telegram account/number**, not your personal one. Automated
> sending from a user account can get that account rate-limited or banned, and
> you do not want that to be the number you use every day.

### 2. Install

```bash
cd tools/tg-address-bridge
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

### 3. Configure

```bash
cp .env.example .env
openssl rand -hex 32        # paste as BRIDGE_KEY
```

Fill in `TG_API_ID`, `TG_API_HASH`, `BRIDGE_KEY`. Leave `TG_TARGET` blank —
you pick the chat from the admin UI later.

### 4. Log in (once, interactively)

```bash
.venv/bin/python login.py
```

Telegram sends a code to that account's own app. It prints every chat the
account can see, then saves `nutri_tg.session`.

> `nutri_tg.session` is a **full credential** for that Telegram account. It is
> gitignored. Do not copy it anywhere.

### 5. Run

```bash
.venv/bin/python bridge.py
```

Check it:

```bash
curl -s localhost:8795/tgaddr/health
```

### 6. Expose it through cloudflared

Same pattern as the Dakiya service. `edith.outreach-pro.in` is **behind Cloudflare Access** (`cf-access-aud`), so
Cloud Run cannot reach it — every request gets the Access login page, not the
bridge. `whatsapp.outreach-pro.in` is not, and the app already calls it for
Dakiya, so the bridge shares that hostname under a path:

```yaml
# ~/.cloudflared/config.yml, ABOVE the existing /api/* rule
  - hostname: whatsapp.outreach-pro.in
    path: /tgaddr/*
    service: http://localhost:8795
```

cloudflared does **not** strip the matched path, so the bridge runs with
`BASE_PATH=/tgaddr` and serves its routes under that prefix as well as at the
root. Validate and reload without dropping the tunnel (Dakiya rides on it):

```bash
cloudflared --config ~/.cloudflared/config.yml tunnel ingress validate
kill -HUP $(pgrep -f 'cloudflared tunnel')
```

The bridge URL for the admin is then `https://whatsapp.outreach-pro.in/tgaddr`.

**The bridge owns 8795, and must never be put back on 8787.** edith
(`~/edith/server.js`, and the `edith.outreach-pro.in` ingress rule below) binds
8787 at boot and wins the race, so a bridge configured for 8787 crash-loops on
`OSError: [Errno 48] address already in use` — while cloudflared happily sends
`/tgaddr/*` to edith, which answers 404. The admin card then reads
"bridge offline · bridge 404" and nothing in it points at the port. That is
exactly what happened on 11 Sep 2026; it was stopping edith to free 8787 that
made this look fixed the first time, and rebooting undid it. Two ports, no race.

### 7. Keep it running (launchd) — from ~/nutri-tg-bridge, not the repo

**macOS TCC will not let a launchd agent read `~/Desktop`** unless its binary has
Full Disk Access, and a venv python does not. The agent dies with
`PermissionError: Operation not permitted: .venv/pyvenv.cfg`. So the runtime copy
lives outside Desktop, exactly like `com.edith.listener` runs from `~/edith`.

This repo stays the source of truth. One-time setup:

```bash
mkdir -p ~/nutri-tg-bridge
cp bridge.py parse.py login.py requirements.txt .env nutri_tg.session ~/nutri-tg-bridge/
/opt/homebrew/bin/python3.13 -m venv ~/nutri-tg-bridge/.venv
~/nutri-tg-bridge/.venv/bin/pip install -r ~/nutri-tg-bridge/requirements.txt
cp com.nutriherbs.tgbridge.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.nutriherbs.tgbridge.plist
```

After editing a `.py` in this repo, sync and restart:

```bash
cp bridge.py parse.py login.py ~/nutri-tg-bridge/
launchctl kickstart -k gui/$(id -u)/com.nutriherbs.tgbridge
```

Logs are `~/nutri-tg-bridge/bridge.out` / `bridge.err`.

```bash
launchctl list | grep tgbridge          # is it up
launchctl unload ~/Library/LaunchAgents/com.nutriherbs.tgbridge.plist   # stop
```

### 8. Connect it in the admin

**Manage → Settings → Telegram address lookup**:

1. Bridge URL — `https://whatsapp.outreach-pro.in/tgaddr`
2. Bridge key — the `BRIDGE_KEY` from `.env`
3. Tick **Turn lookups on** → Save connection
4. **Load my chats** → pick the bot or group → **Use this chat**
5. **Test it** — type a number you know the answer for

Then use **Orders → Address lookup**.

---

## What the reply actually looks like

Labels are transliterated (`Adres`, not `Address`), and one reply carries
**several records** separated by a blank line — different people who have held
that number — each with **several addresses**:

```
📞Telephone:  919468479956
📞Telephone:  919499212634
🏘️Adres:  S/O Subhash Chand Hno 45 nangal choudhary mohanpur ... HARYANA 123023
🏘️Adres:  S/O SUBHASH CHAND,178,MOHANPUR NANGAL,...,HARYANA,123023
🏘️Adres:  0 mohanpur na Nangal choudhary mohanpur Mahendragarh HARYANA 123023
🃏Document number:  549918757009
👤Full name:  SUBASH CHAND
👨The name of the father:  ANKIT
```

Four things follow from that shape, and they drive the whole design:

1. **City and state are not labelled.** They sit at the tail of the address as
   `<address> <STATE> <PINCODE>`. The state is matched against a list of Indian
   states/UTs; the city comes from India Post via the pincode, which is more
   reliable than the repeated district tokens in the string.

2. **Several addresses per person, and no way to know which is current.** So all
   of them are returned, ranked, and a human picks. A house number scores well,
   a leading bare `0` is penalised as this feed's "no house number" placeholder.

3. **A number can belong to more than one person.** When any record lists the
   number we asked for, only those records are used — otherwise a previous
   holder's address could come back as if it were the customer's. Every candidate
   is shown with its own name so the operator can see when they differ.

4. **Ids are dropped, not parsed.** `Document number` (Aadhaar), `Passport
   number`, parentage, DOB and telecom `Region` never leave the parser, so they
   cannot reach the orders table.

## What is stored, and what is not

A lookup persists only postal fields on the lead: `tg_address`, `tg_city`,
`tg_state`, `tg_pincode`, `tg_name`, plus the ranked candidate list in
`tg_alts`.

`tg_raw` keeps the reply text so an operator can press **see reply** and check a
suspicious parse — but every `_DROP` line is blanked to `[removed]` first, so
Aadhaar, passport, parentage and telecom region are not written to the database
even though they arrive in the message.

The bridge itself logs **no message content** — only page counts, the chat name
and connection status. The only file it writes besides its session is
`runtime.json`, which holds the target chat string.

## Pagination

The reply is **one message with an inline keyboard** — `[⬅] [1\22] [➡]` — that
edits itself in place when you press an arrow. Reading only the first page loses
21 pages of records, which is the manual work this bridge exists to remove.

So `_collect_pages()` reads the page counter, clicks forward, re-reads the same
message id, and repeats until the last page or `MAX_PAGES`. Pages are joined with
a **single** newline so a record split across a page boundary reconstitutes whole
and keeps its phone numbers attached to its addresses.

One lookup can therefore take ~30-60s. That is why the sweep does 3 at a time.

## The operator panel

**Orders → Address lookup** lists every order whose address is missing or too
short to ship. When a number returns more than one address the row shows a
radio list — name, address, pincode, confidence — and picking one loads it into
editable fields. **Accept** writes what is on screen to the order; **Reject**
drops the suggestion and leaves the address untouched.

Nothing writes to a real address without that click.

## The query format

`QUERY_PREFIX` (default `+91`) is prepended to the bare 10 digits before the
message is sent, because this feed is 91-prefixed and the bot expects the query
in the same shape. Everything internal — record matching, group attribution —
works on the last 10 digits, so the prefix only affects what gets typed.

Check what it will send without sending anything:

```bash
curl -s localhost:8795/tgaddr/health | python3 -m json.tool | grep -i query
```

Set `QUERY_PREFIX=91` to drop the plus, or `QUERY_PREFIX=` for bare digits. It
is read at startup, so sync and restart after changing it.

## Tuning the parser

`parse.py` is the file to edit once you have real replies. It already handles
labelled lines, inline `label - value` pairs, and a plain blob with a pincode
in it. If your chat answers in a shape it misses:

- add the label word to `_LABELS` (it is matched lowercased, after emoji are stripped)
- add anything that must never be stored to `_DROP` (matched as a substring)
- add any "still working" wording to `_WAIT` and any miss wording to `_EMPTY`
- a state spelled differently goes in `_STATES` / `_CANON_STATE`
- if the forward arrow is not one of `→ ➡ ▶ ⏩ >> next`, add it to `_NEXT` in
  `bridge.py`, or pagination will stop after page 1

Test a sample without touching Telegram — pass the number you asked for, so the
record filter is exercised too:

```bash
.venv/bin/python -c "import parse,sys; r=parse.parse(open('sample.txt').read(), want_phone='9499212634'); [print(c['confidence'], c['name'], '|', c['address']) for c in r['candidates']]"
```

Two rules are deliberate and should stay: anything matching `_DROP` (Aadhaar,
PAN, voter id, DOB, …) is discarded rather than parsed, so ids can never reach
the orders table; and a reply is only `found` when it yields an address or a
pincode, so a bare name is not treated as an answer.

---

## Operational notes

**FLOOD_WAIT is the main failure mode.** Telegram punishes bursts. `MIN_GAP_SECONDS`
(default 4) is the floor between two sends and is the single best defence —
raise it before you raise throughput. When Telegram does impose a wait the
bridge reports `flood_wait` with the remaining seconds and the admin sweep stops
instead of hammering.

**Lookups are serialized.** One at a time, by design: a shared group makes
concurrent replies impossible to attribute.

**In a shared group**, a reply that names a *different* 10-digit number is
treated as somebody else's lookup and skipped. A reply pointed at our own
message is always accepted.

**Re-pointing the chat** is a UI action (`POST /config`), persisted in
`runtime.json`. It is validated against Telegram before it is stored, so an
unresolvable handle cannot be saved as though it worked.

## Endpoints

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | none | account, resolved chat, queue depth, flood state |
| `GET /dialogs` | `X-API-Key` | recent chats, for the admin picker |
| `POST /config` | `X-API-Key` | `{target}` — point at a chat |
| `POST /lookup` | `X-API-Key` | `{phone}` — send, await, walk every page, parse |
