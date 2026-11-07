"""One-time interactive login. Creates nutri_tg.session next to this file.

Run it once, by hand, in a terminal:   python3 login.py
Telegram sends a code to the account's own app; paste it when asked. If the
account has 2FA on you are asked for that password too.

The session file that comes out is a FULL CREDENTIAL for this Telegram account.
It is gitignored. Do not copy it anywhere.
"""
import os
from pathlib import Path
from dotenv import load_dotenv
from telethon import TelegramClient

HERE = Path(__file__).resolve().parent
load_dotenv(HERE / ".env")

api_id = int(os.getenv("TG_API_ID") or 0)
api_hash = os.getenv("TG_API_HASH") or ""
session = str(HERE / (os.getenv("TG_SESSION") or "nutri_tg"))

if not api_id or not api_hash:
    raise SystemExit("Put TG_API_ID and TG_API_HASH in .env first — see README.md")

with TelegramClient(session, api_id, api_hash) as client:
    me = client.get_me()
    print(f"\nLogged in as {me.first_name} (@{me.username or me.phone})")
    print(f"Session saved to {session}.session\n")
    print("Chats this account can see (use one of these as the target):\n")
    for d in client.iter_dialogs(limit=40):
        e = d.entity
        kind = "bot" if getattr(e, "bot", False) else ("group" if d.is_group else "chat")
        handle = f"@{e.username}" if getattr(e, "username", None) else d.id
        print(f"  [{kind:5}] {str(d.name)[:44]:44}  {handle}")
