"""
Telegram address bridge — a local HTTP front door onto one Telegram chat.

WHY A USERBOT: Telegram bots cannot message other bots, and cannot read a group
they are not in. So this logs in as a NORMAL account (yours) over MTProto and
sends the number exactly the way a person would.

WHY IT RUNS HERE AND NOT ON CLOUD RUN: an MTProto login is a long-lived stateful
session pinned to a device+IP. Scale-to-zero would drop it on every cold start and
rotating egress IPs get an account flagged fast. So it lives on this Mac beside
Dakiya and is reached through the same cloudflared pattern.

    Cloud Run app  --POST /lookup--> cloudflared --> 127.0.0.1:8787 --> Telegram

ENDPOINTS
    GET  /health           account, resolved target, queue depth, flood state
    GET  /dialogs          recent chats, so the admin UI can offer a picker
    POST /config  {target} point the bridge at a chat (persisted in runtime.json)
    POST /lookup  {phone}  send + await + parse. Serialized, rate-limited.

Every endpoint except /health requires X-API-Key.
"""

import asyncio
import json
import os
import re
import sys
import time
from pathlib import Path

from aiohttp import web
from dotenv import load_dotenv
from telethon import TelegramClient, events
from telethon.errors import FloodWaitError
from telethon.tl.types import User
from telethon.utils import get_peer_id

import parse as addrparse

HERE = Path(__file__).resolve().parent
load_dotenv(HERE / ".env")

API_ID = int(os.getenv("TG_API_ID") or 0)
API_HASH = os.getenv("TG_API_HASH") or ""
SESSION = str(HERE / (os.getenv("TG_SESSION") or "nutri_tg"))
BRIDGE_KEY = os.getenv("BRIDGE_KEY") or ""
PORT = int(os.getenv("BRIDGE_PORT") or 8787)
MIN_GAP = float(os.getenv("MIN_GAP_SECONDS") or 4)
TIMEOUT = float(os.getenv("LOOKUP_TIMEOUT") or 25)
MAX_PAGES = int(os.getenv("MAX_PAGES") or 25)
PAGE_DELAY = float(os.getenv("PAGE_DELAY") or 1.2)
RUNTIME = HERE / "runtime.json"
# Serve the same routes under a path prefix as well as at the root. cloudflared
# does NOT strip the matched path, so routing "whatsapp.outreach-pro.in/tgaddr/*"
# here delivers "/tgaddr/health" — which 404s without this. Reusing that hostname
# avoids a new DNS record, and unlike edith.outreach-pro.in it is not behind
# Cloudflare Access, so Cloud Run can actually reach it.
BASE = (os.getenv("BASE_PATH") or "").rstrip("/")
# What we actually TYPE into the chat. Everything internal works on the bare last
# 10 digits, but this feed is 91-prefixed ("Telephone: 918950739767") and the bot
# wants the query in the same shape. Set QUERY_PREFIX="" to send bare 10 digits,
# or "91" for no plus sign.
QUERY_PREFIX = os.getenv("QUERY_PREFIX", "+91")

# Checked here, not in main(): TelegramClient's constructor raises its own opaque
# "API ID or Hash cannot be empty" before main() ever runs, and that is the first
# thing a new operator would see.
def die_config(msg):
    """Exit 0 so launchd leaves it down — this needs a person, not a relaunch."""
    print("[bridge] " + msg, flush=True)
    sys.exit(0)


if not API_ID or not API_HASH:
    die_config("TG_API_ID / TG_API_HASH missing — copy .env.example to .env, see README.md step 1")
if not BRIDGE_KEY:
    die_config("BRIDGE_KEY missing — the bridge refuses to run unauthenticated. See README.md step 3")

client = TelegramClient(SESSION, API_ID, API_HASH,
                        connection_retries=5, retry_delay=3, timeout=20)

# One lookup at a time. Telegram punishes bursts with FLOOD_WAIT, and a shared
# group makes concurrent replies impossible to attribute anyway.
#
# Built inside main() rather than here on purpose: on Python 3.9 a Semaphore or
# Queue created at import time binds to the default loop, which is NOT the loop
# asyncio.run() then creates — every await would raise "attached to a different
# loop". Assigning them once the loop is running is correct on every version.
_gate = None
_inbox = None
_state = {"target": None, "entity": None, "title": "", "is_group": False, "last_send": 0.0,
          "flood_until": 0.0, "waiting": 0, "lookups": 0, "hits": 0}

_PHONE = re.compile(r"(?<!\d)(\d{10,13})(?!\d)")


# ---- target chat -----------------------------------------------------------
def _load_target():
    env = os.getenv("TG_TARGET") or ""
    try:
        if RUNTIME.exists():
            saved = json.loads(RUNTIME.read_text()).get("target") or ""
            if saved:
                return saved
    except Exception:
        pass
    return env


def _save_target(t):
    try:
        RUNTIME.write_text(json.dumps({"target": t}, indent=2))
    except Exception as e:
        print("[bridge] could not persist target:", e, flush=True)


async def _resolve(target):
    """Accept @handle, a t.me link, or a numeric/-100 chat id."""
    if not target:
        return None
    t = str(target).strip()
    t = re.sub(r"^https?://t\.me/", "@", t).rstrip("/")
    if re.fullmatch(r"-?\d+", t):
        t = int(t)
    ent = await client.get_entity(t)
    return ent


async def _use_target(target, persist=False):
    ent = await _resolve(target)
    _state["target"] = target
    _state["entity"] = ent
    _state["title"] = getattr(ent, "title", None) or getattr(ent, "username", None) \
        or getattr(ent, "first_name", None) or str(getattr(ent, "id", ""))
    # A 1:1 chat with a bot needs no attribution: every incoming message is ours.
    # Only a shared group can deliver somebody else's answer into our inbox.
    _state["is_group"] = not isinstance(ent, User)
    if persist:
        _save_target(target)
    print(f"[bridge] target -> {_state['title']}", flush=True)
    return ent


# ---- inbound collection ----------------------------------------------------
@events.register(events.NewMessage(incoming=True))
async def _on_message(event):
    # Keep only messages from the chat we are pointed at. get_peer_id is the
    # reliable comparison; raw chat_id shapes differ between groups and channels.
    ent = _state.get("entity")
    if ent is None:
        return
    try:
        if event.chat_id != get_peer_id(ent):
            return
    except Exception:
        return
    if event.out:
        return
    await _inbox.put(event.message)


def _drain():
    while True:
        try:
            _inbox.get_nowait()
        except asyncio.QueueEmpty:
            return


def _relevant(msg, phone, sent_id):
    """In a shared group, reject someone else's answer.

    A reply pointed at our own message is accepted outright. In a group, a message
    that names phone numbers but NOT the one we asked for is another person's
    lookup. Numbers are compared on their last 10 digits because this feed echoes
    them 91-prefixed ("919499212634") while we ask with the bare 10.
    """
    if getattr(msg, "reply_to_msg_id", None) == sent_id:
        return True
    if not _state.get("is_group"):
        return True
    text = msg.message or ""
    nums = {d[-10:] for d in _PHONE.findall(re.sub(r"\D", " ", text))}
    if nums and phone not in nums:
        return False
    return True


# ---- pagination ------------------------------------------------------------
# The reply is not one message. It is ONE message with an inline keyboard —
# [<-] [1\22] [->] — that EDITS itself in place when you press an arrow. Reading
# only the first page loses 21 pages of records, which is exactly the manual work
# this bridge exists to remove. So: click "next", re-read the same message id,
# repeat, and hand the parser every page joined together.
_NEXT = re.compile(r"(\u2192|\u27a1|\u25b6|\u23e9|>>|next|\u0441\u043b\u0435\u0434)", re.I)
_PAGE_OF = re.compile(r"(\d+)\s*[\\/|]\s*(\d+)")


def _page_info(msg):
    """Read "1\22" off the keyboard. Returns (current, total) or None."""
    for row in (msg.buttons or []):
        for b in row:
            m = _PAGE_OF.search(b.text or "")
            if m:
                return int(m.group(1)), int(m.group(2))
    return None


def _next_button(msg):
    """The forward arrow, or None when this reply is a single page."""
    rows = msg.buttons or []
    for row in rows:
        for b in row:
            if _NEXT.search(b.text or ""):
                return b
    return None


async def _collect_pages(msg):
    """Walk every page of a paginated reply. Returns the page texts in order."""
    pages = [msg.message or ""]
    try:
        info = _page_info(msg)
    except Exception:
        info = None
    total = info[1] if info else None
    if total:
        print(f"[bridge] paginated reply: {total} pages", flush=True)

    cur = msg
    budget = min(MAX_PAGES, total or MAX_PAGES)
    for _ in range(budget - 1):
        try:
            btn = _next_button(cur)
        except Exception:
            break
        if btn is None:
            break
        try:
            await btn.click()
        except FloodWaitError as e:
            _state["flood_until"] = time.time() + e.seconds
            print(f"[bridge] flood wait {e.seconds}s mid-pagination", flush=True)
            break
        except Exception as e:
            print("[bridge] could not turn the page: " + str(e), flush=True)
            break
        await asyncio.sleep(PAGE_DELAY)
        try:
            upd = await client.get_messages(_state["entity"], ids=cur.id)
        except Exception:
            break
        text = (upd.message or "") if upd else ""
        if not text or text == cur.message:
            break                       # the page did not advance: we are at the end
        pages.append(text)
        cur = upd
    if len(pages) > 1:
        print(f"[bridge] read {len(pages)} pages", flush=True)
    return pages


# ---- the lookup ------------------------------------------------------------
async def _lookup(phone):
    now = time.time()
    if now < _state["flood_until"]:
        return {"ok": False, "error": "flood_wait",
                "retry_after": int(_state["flood_until"] - now)}
    ent = _state.get("entity")
    if ent is None:
        return {"ok": False, "error": "no_target"}

    gap = MIN_GAP - (now - _state["last_send"])
    if gap > 0:
        await asyncio.sleep(gap)

    _drain()
    query = QUERY_PREFIX + phone
    try:
        sent = await client.send_message(ent, query)
    except FloodWaitError as e:
        _state["flood_until"] = time.time() + e.seconds
        return {"ok": False, "error": "flood_wait", "retry_after": e.seconds}
    _state["last_send"] = time.time()
    _state["lookups"] += 1

    deadline = time.time() + TIMEOUT
    best = None
    while time.time() < deadline:
        try:
            msg = await asyncio.wait_for(_inbox.get(), timeout=max(0.5, deadline - time.time()))
        except asyncio.TimeoutError:
            break
        text = msg.message or ""
        if not text or not _relevant(msg, phone, sent.id):
            continue
        # Pages are joined with a SINGLE newline, not a blank line: a record split
        # across a page boundary then reconstitutes whole, which keeps its phone
        # numbers attached to its addresses. Two abutting records merging is the
        # lesser evil — every candidate is shown with its own name for the operator.
        pages = await _collect_pages(msg)
        full = "\n".join(pages)
        parsed = addrparse.parse(full, want_phone=phone)
        parsed["pages"] = len(pages)
        if parsed["found"]:
            parsed["ok"] = True
            parsed["phone"] = phone
            _state["hits"] += 1
            return parsed
        if addrparse.looks_final(text):
            best = {"ok": True, "found": False, "phone": phone,
                    "raw": parsed["raw"], "reason": "no_data",
                    "pages": parsed.get("pages", 1)}
            # a definite miss can still be followed by the real answer, so keep
            # reading until the timeout rather than returning on the first no
    if best:
        return best
    return {"ok": True, "found": False, "phone": phone, "reason": "timeout", "raw": ""}


# ---- HTTP ------------------------------------------------------------------
def _auth(req):
    return bool(BRIDGE_KEY) and req.headers.get("X-API-Key") == BRIDGE_KEY


async def h_health(req):
    me = None
    try:
        u = await client.get_me()
        me = {"id": u.id, "username": u.username, "phone": u.phone}
    except Exception:
        pass
    return web.json_response({
        "ok": True,
        "connected": client.is_connected(),
        "authorized": await client.is_user_authorized() if client.is_connected() else False,
        "account": me,
        "target": _state["target"], "targetTitle": _state["title"],
        "waiting": _state["waiting"], "lookups": _state["lookups"], "hits": _state["hits"],
        "floodFor": max(0, int(_state["flood_until"] - time.time())),
        "minGap": MIN_GAP, "timeout": TIMEOUT, "maxPages": MAX_PAGES,
        "queryPrefix": QUERY_PREFIX, "querySample": QUERY_PREFIX + "9876543210",
    })


async def h_dialogs(req):
    if not _auth(req):
        return web.json_response({"ok": False, "error": "unauthorized"}, status=401)
    out = []
    try:
        async for d in client.iter_dialogs(limit=80):
            e = d.entity
            out.append({
                "id": str(d.id),
                "title": d.name or "",
                "username": getattr(e, "username", None) or "",
                "kind": "bot" if getattr(e, "bot", False) else
                        ("group" if d.is_group else "channel" if d.is_channel else "user"),
            })
    except Exception as ex:
        return web.json_response({"ok": False, "error": str(ex)}, status=500)
    return web.json_response({"ok": True, "dialogs": out})


async def h_config(req):
    if not _auth(req):
        return web.json_response({"ok": False, "error": "unauthorized"}, status=401)
    body = await req.json()
    target = str(body.get("target") or "").strip()
    if not target:
        return web.json_response({"ok": False, "error": "target required"}, status=400)
    try:
        await _use_target(target, persist=True)
    except Exception as ex:
        return web.json_response({"ok": False, "error": str(ex)}, status=400)
    return web.json_response({"ok": True, "target": target, "targetTitle": _state["title"]})


async def h_lookup(req):
    if not _auth(req):
        return web.json_response({"ok": False, "error": "unauthorized"}, status=401)
    body = await req.json()
    phone = re.sub(r"\D", "", str(body.get("phone") or ""))[-10:]
    if len(phone) != 10:
        return web.json_response({"ok": False, "error": "10-digit phone required"}, status=400)
    _state["waiting"] += 1
    try:
        async with _gate:
            return web.json_response(await _lookup(phone))
    finally:
        _state["waiting"] -= 1


async def main():
    global _gate, _inbox
    _gate = asyncio.Semaphore(1)
    _inbox = asyncio.Queue()

    client.add_event_handler(_on_message)
    # connect(), NOT start(): start() PROMPTS on stdin for a phone number when there
    # is no session. Under launchd there is no stdin, so it would hang forever
    # instead of telling anyone why. connect() just fails the auth check below.
    try:
        await client.connect()
    except Exception as e:
        # Almost always transient (no network yet at login, Telegram unreachable).
        # Non-zero so launchd tries again after ThrottleInterval.
        print("[bridge] could not reach Telegram: " + str(e), flush=True)
        sys.exit(1)
    if not await client.is_user_authorized():
        die_config("Not logged in — run:  .venv/bin/python login.py   (README.md step 4)")
    me = await client.get_me()
    print(f"[bridge] signed in as {me.username or me.phone}", flush=True)

    target = _load_target()
    if target:
        try:
            await _use_target(target)
        except Exception as e:
            print("[bridge] target not resolvable yet:", e, flush=True)
    else:
        print("[bridge] no target set — pick one from the admin UI", flush=True)

    app = web.Application()
    # dict.fromkeys dedupes when BASE is empty, so local calls and tunnelled calls
    # hit the same handlers without registering a route twice (aiohttp would raise).
    for pre in dict.fromkeys(["", BASE]):
        app.router.add_get(pre + "/health", h_health)
        app.router.add_get(pre + "/dialogs", h_dialogs)
        app.router.add_post(pre + "/config", h_config)
        app.router.add_post(pre + "/lookup", h_lookup)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", PORT).start()
    print(f"[bridge] listening on 127.0.0.1:{PORT}" + (f" (also under {BASE}/)" if BASE else ""), flush=True)
    await client.run_until_disconnected()


if __name__ == "__main__":
    asyncio.run(main())
