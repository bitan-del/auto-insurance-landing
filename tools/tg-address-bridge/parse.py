"""
Turn a Telegram reply into structured Indian delivery addresses.

Written against the real reply shape, which has four properties that drive every
decision here:

  1. LABELS ARE TRANSLITERATED. "Adres", not "Address". "Nick", "The name of the
     father", "Region". So labels are matched from a synonym table, not guessed.

  2. ONE REPLY CARRIES SEVERAL RECORDS, separated by a blank line — different
     people who have held the same number. Each record lists its own phones.

  3. ONE RECORD CARRIES SEVERAL ADDRESSES, and they genuinely differ ("Hno 45"
     vs "178" vs a degenerate "0 mohanpur na"). There is no way to know which is
     current, so we return ALL of them ranked and let a human pick. Guessing
     silently is how you ship to the wrong house.

  4. CITY AND STATE ARE NOT LABELLED — they are buried at the tail of the address
     string, as "<address> <STATE> <PINCODE>". So the state is found by matching a
     known state name and the pincode by regex; the city is better resolved from
     the pincode via India Post than guessed from the repeated tokens.

Two hard rules:
  - Only postal fields survive. Aadhaar / document / passport / voter numbers and
    parentage are DROPPED, not parsed, so they can never reach the orders table.
  - When any record lists the number we asked for, only those records are used.
    Otherwise a reply about a previous holder of the number could hand back a
    stranger's address.
"""

import re
import unicodedata

# ---- reply triage ----------------------------------------------------------
_WAIT = re.compile(
    r"\b(search|searching|please\s*wait|wait|processing|fetching|loading|"
    r"checking|in\s*progress|queue[d]?)\b", re.I)
_EMPTY = re.compile(
    r"\b(not\s*found|no\s*(data|result|record|match|info)|nothing\s*found|"
    r"unavailable|no\s*such|invalid|does\s*not\s*exist|out\s*of\s*(credit|balance)|"
    r"limit\s*(reached|exceeded)|unauthor)", re.I)

# ---- labels ----------------------------------------------------------------
_LABELS = {
    "phone":   ("telephone", "telefon", "phone", "mobile", "number", "msisdn", "contact"),
    "address": ("adres", "address", "addres", "adress", "addr", "add", "full address",
                "permanent address", "residence", "res address", "house", "locality"),
    "name":    ("full name", "fullname", "name", "nick", "subscriber name", "subscriber",
                "holder", "account holder", "customer"),
    "city":    ("city", "town", "district", "dist", "place", "taluka", "tehsil"),
    "state":   ("state", "circle", "province"),
    "pincode": ("pincode", "pin code", "pin", "postal code", "post code", "zip", "zipcode"),
}
# Matched as substrings of the label and never stored. "document" and "passport"
# are the id numbers in this feed; parentage and region are noise.
_DROP = ("document", "aadhaar", "aadhar", "adhar", "uid", "pan", "voter", "epic",
         "passport", "licence", "license", "dl no", "driving", "father", "mother",
         "husband", "spouse", "dob", "date of birth", "gender", "email", "imei",
         "sim", "operator", "region", "circle", "alt", "alternate", "id number", "idno")

_LABEL_OF = {}
for _canon, _syns in _LABELS.items():
    for _s in _syns:
        _LABEL_OF[_s] = _canon

# ---- Indian states & union territories ------------------------------------
# Used to split "<address> <STATE> <PINCODE>" apart. Longest first so
# "ANDHRA PRADESH" wins over a bare "PRADESH"-style partial.
_STATES = [
    "ANDAMAN AND NICOBAR ISLANDS", "ANDHRA PRADESH", "ARUNACHAL PRADESH", "ASSAM",
    "BIHAR", "CHANDIGARH", "CHHATTISGARH", "DADRA AND NAGAR HAVELI AND DAMAN AND DIU",
    "DADRA AND NAGAR HAVELI", "DAMAN AND DIU", "DELHI", "NEW DELHI", "GOA", "GUJARAT",
    "HARYANA", "HIMACHAL PRADESH", "JAMMU AND KASHMIR", "JHARKHAND", "KARNATAKA",
    "KERALA", "LADAKH", "LAKSHADWEEP", "MADHYA PRADESH", "MAHARASHTRA", "MANIPUR",
    "MEGHALAYA", "MIZORAM", "NAGALAND", "ODISHA", "ORISSA", "PUDUCHERRY", "PONDICHERRY",
    "PUNJAB", "RAJASTHAN", "SIKKIM", "TAMIL NADU", "TELANGANA", "TRIPURA",
    "UTTAR PRADESH", "UTTARAKHAND", "UTTARANCHAL", "WEST BENGAL",
]
_STATES.sort(key=len, reverse=True)
_STATE_RE = re.compile(r"(?<![A-Za-z])(" + "|".join(re.escape(s) for s in _STATES) + r")(?![A-Za-z])", re.I)
_CANON_STATE = {
    "ORISSA": "Odisha", "UTTARANCHAL": "Uttarakhand", "PONDICHERRY": "Puducherry",
    "NEW DELHI": "Delhi",
}

_PIN = re.compile(r"(?<!\d)([1-9]\d{5})(?!\d)")
_DIGITS = re.compile(r"(?<!\d)(\d{10,13})(?!\d)")
_SPLIT = re.compile(r"\s*[:=]\s*|\s{2,}")


def _clean(text):
    """Strip emoji, markdown and zero-width noise; keep the line structure."""
    if not text:
        return ""
    out = []
    for ch in unicodedata.normalize("NFKC", str(text)):
        cat = unicodedata.category(ch)
        if ch == "\n":
            out.append("\n")
        elif ch in "\r\t" or cat in ("So", "Sk", "Cf", "Cs", "Mn"):
            out.append(" ")
        else:
            out.append(ch)
    s = "".join(out)
    s = re.sub(r"[*_`~]{1,3}", "", s)
    s = re.sub(r"[  \t]+", " ", s)
    return "\n".join(l.strip(" |,​") for l in s.split("\n")).strip()


def _last10(d):
    """91XXXXXXXXXX, 0XXXXXXXXXX and XXXXXXXXXX all reduce to the same 10."""
    d = re.sub(r"\D", "", str(d or ""))
    return d[-10:] if len(d) >= 10 else ""


def _rows(block):
    """Yield (canonical_label, value) for every labelled line in one record."""
    for line in block.split("\n"):
        if not line:
            continue
        parts = _SPLIT.split(line, maxsplit=1)
        if len(parts) != 2:
            continue
        lab, val = parts[0].strip().lower(), parts[1].strip()
        if not val or any(d in lab for d in _DROP):
            continue
        canon = _LABEL_OF.get(lab)
        if canon:
            yield canon, val


def _despace(s):
    """Re-space tokens the source glued together: "MohanpurMAHENDRAGARH"."""
    s = re.sub(r"([a-z])([A-Z])", r"\1 \2", s)
    s = re.sub(r"([A-Za-z])(\d)", r"\1 \2", s)
    s = re.sub(r"(\d)([A-Za-z])", r"\1 \2", s)
    return re.sub(r"\s{2,}", " ", s).strip()


def _split_address(raw):
    """Pull state + pincode off the tail and return the address without them."""
    s = _despace(str(raw or "").strip())
    pincode, state = "", ""

    m = None
    for m in _PIN.finditer(s):
        pass                                  # keep the LAST pincode in the string
    if m:
        pincode = m.group(1)
        s = (s[:m.start()] + " " + s[m.end():]).strip(" ,-")

    sm = None
    for sm in _STATE_RE.finditer(s):
        pass                                  # keep the LAST state mentioned
    if sm:
        found = sm.group(1).upper()
        state = _CANON_STATE.get(found, sm.group(1).title())
        s = (s[:sm.start()] + " " + s[sm.end():]).strip(" ,-")

    # "NA" is this feed's placeholder for an absent field and appears mid-address
    # as ",NA,". Dropping it shortens the label without losing anything.
    s = re.sub(r"(?i)(?<![A-Za-z])N\.?\s?A\.?(?![A-Za-z])", " ", s)
    s = re.sub(r"\s*,\s*", ", ", s)
    s = re.sub(r"(,\s*)+", ", ", s)
    s = re.sub(r"\s{2,}", " ", s).strip(" ,-")
    return s, state, pincode


def _redact(clean):
    """Blank the value of every _DROP line before the reply is stored.

    `raw` is kept so an operator can press "see reply" and sanity-check a weird
    parse, and it lands in leads.tg_raw — a permanent row in our own database. The
    structured fields already discard ids, but the verbatim blob did not, so an
    Aadhaar and a passport number were being persisted for every lookup. The label
    stays visible (it explains what was removed) and only the value goes.
    """
    out = []
    for line in clean.split("\n"):
        parts = _SPLIT.split(line, maxsplit=1)
        if len(parts) == 2 and any(d in parts[0].strip().lower() for d in _DROP):
            out.append(parts[0].strip() + ": [removed]")
        else:
            out.append(line)
    return "\n".join(out)


def _dedupe_key(addr):
    return re.sub(r"[^a-z0-9]", "", str(addr or "").lower())


def _score(cand):
    """Rank candidates. A pincode and real detail beat length alone."""
    score = 0
    a = cand["address"]
    if cand["pincode"]:
        score += 40
    if cand["state"]:
        score += 8
    # a house/door number is the single best signal that this is deliverable
    if re.search(r"\b(h\.?\s?no|hno|house\s*no|flat|plot|door|d\.?\s?no)\b", a, re.I):
        score += 18
    elif re.search(r"(?<!\d)\d{1,4}(?!\d)", a):
        score += 8
    score += min(24, len(a) // 4)
    # a leading bare "0" is this feed's placeholder for "no house number known"
    if re.match(r"^0\b", a):
        score -= 22
    if re.search(r"\bna\b", a, re.I):
        score -= 6
    words = len(a.split())
    if words < 4:
        score -= 15
    return max(0, min(100, score))


def split_records(clean):
    """One reply, several people. Blocks are separated by a blank line."""
    blocks = [b.strip() for b in re.split(r"\n\s*\n", clean) if b.strip()]
    return blocks or ([clean] if clean else [])


def parse_record(block):
    """Everything postal in one record, plus the phones it is filed under."""
    phones, addrs, name, city, state, pincode = [], [], "", "", "", ""
    for canon, val in _rows(block):
        if canon == "phone":
            p = _last10(val)
            if p and p not in phones:
                phones.append(p)
        elif canon == "address":
            addrs.append(val)
        elif canon == "name" and not name:
            name = val[:120]
        elif canon == "city" and not city:
            city = val[:80]
        elif canon == "state" and not state:
            state = val[:80]
        elif canon == "pincode" and not pincode:
            m = _PIN.search(val)
            if m:
                pincode = m.group(1)
    # FALLBACK: no line carried a label we recognise as an address, but an Indian
    # postal address in this feed always ends "<STATE> <PINCODE>". So any line
    # holding a standalone 6-digit pincode is an address candidate, whatever it is
    # labelled. This is what stops a new label spelling from silently yielding
    # nothing -- the failure mode is invisible, because the reply looks fine.
    #
    # Lines whose label we DO know (phone, name, pincode, city, state) and lines we
    # deliberately drop (document, passport, father...) are skipped, so an id number
    # cannot be mistaken for an address.
    if not addrs:
        for line in block.split("\n"):
            parts = _SPLIT.split(line, maxsplit=1)
            lab = parts[0].strip().lower() if len(parts) == 2 else ""
            if lab and (_LABEL_OF.get(lab) or any(d in lab for d in _DROP)):
                continue
            m = _PIN.search(line)
            if not m or len(line.strip()) < 16:
                continue
            val = (parts[1] if len(parts) == 2 else line).strip()
            # A single-line reply would otherwise swallow the whole message: keep a
            # window ending at the pincode rather than everything before it.
            if len(val) > 400:
                mm = _PIN.search(val)
                if mm:
                    val = val[max(0, mm.start() - 220):mm.end()]
            addrs.append(val)
    return {"phones": phones, "addresses": addrs, "name": name,
            "city": city, "state": state, "pincode": pincode}


def looks_final(text):
    """True when this message is an answer (or a definite miss), not an ack."""
    c = _clean(text)
    if not c:
        return False
    if _EMPTY.search(c):
        return True
    if _PIN.search(c):
        return True
    if sum(1 for _ in _rows(c)) >= 2:
        return True
    return not _WAIT.search(c) and len(c) > 60


def parse(text, want_phone=None):
    """Parse a reply into ranked address candidates.

    `want_phone` is the number we asked about. When any record lists it, ONLY
    those records are used — a reply can carry a previous holder of the number,
    and their address is not ours to hand back.

    Returns the best candidate flattened onto the top level (so existing callers
    keep working) plus every candidate under "candidates".
    """
    raw = str(text or "")
    clean = _clean(raw)
    out = {"found": False, "name": "", "address": "", "city": "", "state": "",
           "pincode": "", "raw": _redact(clean)[:4000], "confidence": 0,
           "candidates": [], "records": 0, "matchedPhone": False}
    if not clean or _EMPTY.search(clean):
        return out

    want = _last10(want_phone) if want_phone else ""
    records = [parse_record(b) for b in split_records(clean)]
    records = [r for r in records if r["addresses"] or r["name"]]
    out["records"] = len(records)

    if want:
        hit = [r for r in records if want in r["phones"]]
        if hit:
            records, out["matchedPhone"] = hit, True

    seen, cands = {}, []
    for rec in records:
        for raw_addr in rec["addresses"]:
            addr, state, pin = _split_address(raw_addr)
            if not addr:
                continue
            cand = {
                "address": addr[:300],
                "city": rec["city"],
                "state": state or rec["state"],
                "pincode": pin or rec["pincode"],
                "name": rec["name"],
            }
            cand["confidence"] = _score(cand)
            key = _dedupe_key(cand["address"])
            if key in seen:
                if cand["confidence"] > seen[key]["confidence"]:
                    seen[key].update(cand)
                continue
            seen[key] = cand
            cands.append(cand)

    cands.sort(key=lambda c: -c["confidence"])
    out["candidates"] = cands
    if cands:
        best = cands[0]
        out.update({k: best[k] for k in ("address", "city", "state", "pincode", "confidence")})
        out["name"] = best["name"] or next((r["name"] for r in records if r["name"]), "")
        out["found"] = True
    elif records:
        out["name"] = next((r["name"] for r in records if r["name"]), "")
    return out
