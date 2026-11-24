/* ==========================================================================
   META CUSTOMER-LIST AUDIENCES — drop files in, people land in the Meta audiences (/admin/meta/audiences).

   Owner, 2026-11-23: "build a panel in the backend where we can drag and drop the .zip or csv files, you auto scan,
   make them as per Meta and push them inside these same sets ... also give an API end point to push data directly
   and it should automatically go in the Meta custom audience".

   SCAN    every CSV (alone, or each one inside a .zip, inflated with zlib as it streams) is read line by line. Columns are
           recognised by name (email, phone, first/last/full name, city, state, ZIP, country, and the opt-out columns:
           unsubscribed, bounced, complained, status). Each value is normalised as Meta asks; one person per email (else
           phone), details merged across rows and files. Anyone unsubscribed / bounced / complained on ANY row is held back
           (owner, 2026-11-23). People already sent are recognised from the ledger.
   PUSH    each person goes to ONE audience of the set, chosen by their email hash, so the same person always lands in the
           same audience. Only SHA-256 hashes leave this server. 10,000 people per Meta call, one upload session per
           audience, one push at a time (a queue), Meta hiccups retried.
   LEDGER  meta_audience_sent: hash -> audience, written batch by batch as Meta accepts them, so later files report
           "already sent" and skip those people, and a stopped push resumes by simply pushing again.
   API     POST /api/audience/push with  Authorization: Bearer <key>  (key made in the panel, stored only as a hash):
           JSON people, or a CSV / ZIP body. Goes straight to the set. GET /api/audience/push/<id> for progress.
           Whether repeats and opt-outs go too is the panel's "What to include" (settings skipSent / dropOptouts, both on by
           default = skip / hold back); a sender can't override it (owner, 2026-11-23: "add a check box: do we want to include
           this data or not").
   REMOVE  the same dropped files can instead be taken OUT of Meta (owner, 2026-11-24: "build a remove option for future",
           after the opener lists were cut to the "rac" list only). Everyone in the files goes, opt-outs too. Each person is
           removed from the audience the ledger says they were sent to; people the ledger doesn't know are removed from
           every audience in the set (removing someone who isn't there does nothing). Meta's DELETE /{audience}/users, same
           hashes and batches as a push; the ledger forgets them, so a later push can add them back.
           POST audience-users?mode=remove does the same for one CSV and one audience.

   Uploads go through Cloudflare (100 MB per request, 100 s to answer), so the panel sends big files in 32 MB parts:
   a CSV is scanned part by part, a zip is joined and opened after its last part.
   ========================================================================== */
import crypto from "node:crypto";
import zlib from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { withHeader } from "./panel-header.js";

const KEYS = ["EMAIL", "PHONE", "FN", "LN", "CT", "ST", "ZIP", "COUNTRY"];
const BATCH = 10000;                      // Meta's limit per /users call
const MAX_PEOPLE = 3000000;               // per scan, protects the server's memory
const MAX_ZIP = 400 * 1024 * 1024;
const SCAN_TTL = 3 * 3600 * 1000;
const MAX_SCANS = 4;
const HEX64 = /^[a-f0-9]{64}$/;
const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const clip = (v, n = 300) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const isId = (v) => /^\d{1,25}$/.test(String(v || ""));
const rid = (p) => p + crypto.randomBytes(6).toString("hex");
const tick = () => new Promise((r) => setImmediate(r));

/* ---------- Meta's normalisation ----------
   email trimmed + lowercase; phone digits only with country code (a 10-digit US number gets the 1); names and city
   lowercase letters only (UTF-8 kept, no spaces or punctuation); state the 2-letter code; US ZIP the first 5 digits
   (a 4-digit one lost its leading zero); country the 2-letter code. An existing SHA-256 hash passes through. */
const US_STATES = { alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca", colorado: "co", connecticut: "ct", delaware: "de",
  "district of columbia": "dc", florida: "fl", georgia: "ga", hawaii: "hi", idaho: "id", illinois: "il", indiana: "in", iowa: "ia", kansas: "ks",
  kentucky: "ky", louisiana: "la", maine: "me", maryland: "md", massachusetts: "ma", michigan: "mi", minnesota: "mn", mississippi: "ms",
  missouri: "mo", montana: "mt", nebraska: "ne", nevada: "nv", "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny",
  "north carolina": "nc", "north dakota": "nd", ohio: "oh", oklahoma: "ok", oregon: "or", pennsylvania: "pa", "puerto rico": "pr",
  "rhode island": "ri", "south carolina": "sc", "south dakota": "sd", tennessee: "tn", texas: "tx", utah: "ut", vermont: "vt", virginia: "va",
  washington: "wa", "west virginia": "wv", wisconsin: "wi", wyoming: "wy" };
export function normAudience(key, raw) {
  const v = String(raw == null ? "" : raw).trim().toLowerCase();
  if (!v) return "";
  if (HEX64.test(v)) return v;
  switch (key) {
    case "EMAIL": return /^[^@\s,;"<>]+@[^@\s,;"<>]+\.[a-z]{2,}$/.test(v) ? v : "";
    case "PHONE": { let d = v.replace(/\D/g, "").replace(/^0+/, ""); if (d.length === 10) d = "1" + d; return d.length >= 8 && d.length <= 15 ? d : ""; }
    case "FN": case "LN": case "CT": return v.normalize("NFC").replace(/[^\p{L}]/gu, "");
    case "ST": { const s = v.replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim(); return /^[a-z]{2}$/.test(s) ? s : (US_STATES[s] || s.replace(/ /g, "")); }
    case "ZIP": { const z = v.replace(/[\s-]/g, ""); if (!/^\d+$/.test(z)) return z; const d = z.length === 4 ? "0" + z : z; return d.length >= 5 ? d.slice(0, 5) : ""; }
    case "COUNTRY": { const c = v.replace(/[^a-z]/g, ""); return c.length === 2 ? c : (c === "usa" || c === "unitedstates" ? "us" : ""); }
  }
  return "";
}
const hashAud = (v) => (!v ? "" : HEX64.test(v) ? v : sha256(v));
const keyHash = (key) => { const k = key.startsWith("p:") ? key.slice(2) : key; return HEX64.test(k) ? k : sha256(k); };

/* ---------- CSV ---------- */
/* whole text at once (RFC 4180: quoted fields, doubled quotes, CRLF or LF; blank lines dropped) */
export function parseCsv(text, delim = ",") {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(f); f = ""; if (row.length > 1 || row[0] !== "") rows.push(row); row = []; }
    else f += c;
  }
  if (f !== "" || row.length) { row.push(f); if (row.length > 1 || row[0] !== "") rows.push(row); }
  return rows;
}
const quotes = (s) => { let n = 0; for (let i = s.indexOf('"'); i >= 0; i = s.indexOf('"', i + 1)) n++; return n; };
/* streaming: bytes in, rows out. Delimiter (, ; tab |) taken from the header line. A quoted field may span lines. */
export class CsvStream {
  constructor(onRow) { this.onRow = onRow; this.buf = ""; this.pending = null; this.dec = new TextDecoder("utf-8"); this.delim = null; }
  push(bytes) { this.feed(this.dec.decode(bytes, { stream: true })); }
  end() { this.feed(this.dec.decode()); if (this.buf) { const l = this.buf; this.buf = ""; this.line(l); } if (this.pending != null) { const p = this.pending; this.pending = null; this.emit(p); } }
  feed(s) {
    if (!s) return;
    const text = this.buf + s; let start = 0, i;
    while ((i = text.indexOf("\n", start)) >= 0) { this.line(text.slice(start, i)); start = i + 1; }
    this.buf = text.slice(start);
  }
  line(l) {
    if (l.endsWith("\r")) l = l.slice(0, -1);
    if (this.pending != null) {
      this.pending += "\n" + l;
      if (quotes(this.pending) % 2 && this.pending.length < 1e6) return;
      l = this.pending; this.pending = null;
    } else if (l.indexOf('"') >= 0 && quotes(l) % 2) { this.pending = l; return; }
    this.emit(l);
  }
  emit(l) {
    if (this.delim === null) {
      l = l.replace(/^﻿/, "");
      if (!l.trim()) return;
      const n = (c) => l.split(c).length - 1, cand = [",", ";", "\t", "|"].map((c) => [c, n(c)]).sort((a, b) => b[1] - a[1]);
      this.delim = cand[0][1] > 0 ? cand[0][0] : ",";
    }
    if (!l.trim()) return;
    this.onRow(l.indexOf('"') < 0 ? l.split(this.delim) : (parseCsv(l, this.delim)[0] || []));
  }
}

/* ---------- ZIP (central directory + zlib; no ZIP64) ---------- */
export function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new AudError("This .zip can't be read (no file list at its end); is it complete?");
  const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  if (cdOff === 0xffffffff || count === 0xffff) throw new AudError("This .zip is in ZIP64 format (over 4 GB or 65,535 files); split it into smaller zips.");
  const out = []; let p = cdOff;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new AudError("This .zip is damaged.");
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), loff = buf.readUInt32LE(p + 42);
    out.push({ name: buf.toString(flags & 0x800 ? "utf8" : "latin1", p + 46, p + 46 + nlen), method, csize, usize, loff, encrypted: !!(flags & 1) });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}
export async function* zipEntryChunks(buf, e) {
  if (buf.readUInt32LE(e.loff) !== 0x04034b50) throw new AudError(e.name + ": damaged inside the zip.");
  const start = e.loff + 30 + buf.readUInt16LE(e.loff + 26) + buf.readUInt16LE(e.loff + 28);
  const data = buf.subarray(start, start + e.csize);
  if (e.method === 0) { for (let i = 0; i < data.length; i += 1 << 20) yield data.subarray(i, i + (1 << 20)); return; }
  if (e.method !== 8) throw new AudError(e.name + ": packed with a compression this reader doesn't know (method " + e.method + "); re-zip it normally.");
  const inf = zlib.createInflateRaw({ chunkSize: 256 * 1024 });
  inf.end(data);
  for await (const c of inf) yield c;
}

/* ---------- columns ---------- */
const ALIASES = {
  EMAIL: "email emailaddress email1 mail em useremail emailid primaryemail contactemail subscriberemail",
  PHONE: "phone phonenumber phone1 mobile mobilenumber mobilephone cell cellphone ph telephone tel primaryphone",
  FN: "fn firstname fname first givenname forename",
  LN: "ln lastname lname last surname familyname",
  NAME: "name fullname contactname subscribername",
  CT: "ct city town",
  ST: "st state statecode province region",
  ZIP: "zip zipcode zp postal postalcode postcode zip5",
  COUNTRY: "country countrycode",
  UNSUB: "unsubscribed unsubscribe unsub optedout optout isunsubscribed donotemail donotcontact emailoptout suppressed",
  BOUNCED: "bounced bounce hardbounce isbounced",
  COMPLAINED: "complained complaint spamcomplaint markedasspam markedspam",
  STATUS: "status subscriptionstatus emailstatus subscriberstatus",
};
const ALIAS = {};
for (const [k, v] of Object.entries(ALIASES)) for (const a of v.split(" ")) ALIAS[a] = k;
const FLAG_KINDS = new Set(["UNSUB", "BOUNCED", "COMPLAINED", "STATUS"]);
export const COLUMN_LABEL = { EMAIL: "email", PHONE: "phone", FN: "first name", LN: "last name", NAME: "full name", CT: "city", ST: "state", ZIP: "ZIP",
  COUNTRY: "country", UNSUB: "unsubscribed", BOUNCED: "bounced", COMPLAINED: "complained", STATUS: "status" };
export function detectColumns(header) {
  const cols = {}, flags = [], found = [], ignored = [];
  header.forEach((h, i) => {
    const raw = clip(h, 60), k = ALIAS[raw.toLowerCase().replace(/[^a-z0-9]/g, "")];
    if (!k) { if (raw) ignored.push(raw); return; }
    if (FLAG_KINDS.has(k)) { flags.push({ k, i }); found.push({ col: raw, as: k }); return; }
    if (cols[k] === undefined) { cols[k] = i; found.push({ col: raw, as: k }); } else ignored.push(raw);
  });
  return { cols, flags, found, ignored };
}
const YES = new Set(["yes", "y", "true", "t", "1", "x"]);
const BAD_STATUS = /unsub|opt.?out|opted.?out|bounc|complain|spam|suppress|cleaned|blocked|invalid|do.?not/i;
function heldBack(row, flags) {
  for (const f of flags) {
    const v = String(row[f.i] == null ? "" : row[f.i]).trim().toLowerCase();
    if (!v) continue;
    if (f.k === "STATUS" ? BAD_STATUS.test(v) : YES.has(v)) return f.k === "STATUS" ? (/bounc/.test(v) ? "BOUNCED" : /complain|spam/.test(v) ? "COMPLAINED" : "UNSUB") : f.k;
  }
  return "";
}
function rowValues(row, c, country) {
  const at = (k) => (c[k] === undefined ? "" : row[c[k]]);
  let fn = at("FN"), ln = at("LN");
  if ((!String(fn || "").trim() || !String(ln || "").trim()) && c.NAME !== undefined) {
    const parts = String(row[c.NAME] || "").trim().split(/\s+/).filter(Boolean);
    if (!String(fn || "").trim()) fn = parts[0] || "";
    if (!String(ln || "").trim() && parts.length > 1) ln = parts[parts.length - 1];
  }
  return [normAudience("EMAIL", at("EMAIL")), normAudience("PHONE", at("PHONE")), normAudience("FN", fn), normAudience("LN", ln),
    normAudience("CT", at("CT")), normAudience("ST", at("ST")), normAudience("ZIP", at("ZIP")), normAudience("COUNTRY", at("COUNTRY")) || country || ""];
}

export class AudError extends Error {}

export function createMetaAudiences({ db, call, all, account, log, getSetting, setSetting, isAuthed, send }) {
  db.exec("CREATE TABLE IF NOT EXISTS meta_audience_sent (h TEXT PRIMARY KEY, audience_id TEXT NOT NULL, at TEXT NOT NULL) WITHOUT ROWID");
  /* people held back (unsubscribed / bounced / complained) are remembered too, by hash: a later file that doesn't carry
     the flag can't bring them back (seen on the real Ignite data: 13,222 people unsubscribed on a batch-1 list only) */
  db.exec("CREATE TABLE IF NOT EXISTS meta_audience_held (h TEXT PRIMARY KEY, why TEXT NOT NULL, at TEXT NOT NULL) WITHOUT ROWID");
  const qSent = db.prepare("SELECT 1 FROM meta_audience_sent WHERE h = ?");
  const qMark = db.prepare("INSERT OR REPLACE INTO meta_audience_sent (h, audience_id, at) VALUES (?, ?, ?)");
  const qUnmark = db.prepare("DELETE FROM meta_audience_sent WHERE h = ? AND audience_id = ?");
  const qSentAud = db.prepare("SELECT audience_id FROM meta_audience_sent WHERE h = ?");
  const qHeldGet = db.prepare("SELECT why FROM meta_audience_held WHERE h = ?");
  const qHeldMark = db.prepare("INSERT OR IGNORE INTO meta_audience_held (h, why, at) VALUES (?, ?, ?)");
  function rememberHeld(s) {
    if (!s.held.size) return;
    const at = new Date().toISOString();
    db.exec("BEGIN");
    try { for (const [key, why] of s.held) qHeldMark.run(keyHash(key), why, at); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  }
  const saveSetting = setSetting || ((k, v) => db.prepare("INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)").run(k, String(v), new Date().toISOString()));
  const readJsonSetting = (k, d) => { try { const v = getSetting(k); return v ? JSON.parse(v) : d; } catch { return d; } };

  /* ---------- settings: the set, the defaults, the API key ---------- */
  const conf = () => {
    const c = readJsonSetting("audience_set", {});
    return { ids: Array.isArray(c.ids) ? c.ids.filter(isId) : null, dropOptouts: c.dropOptouts !== false, skipSent: c.skipSent !== false, country: /^[a-z]{2}$/.test(c.country || "") ? c.country : (c.country === "" ? "" : "us") };
  };
  let audCache = null;
  async function audiences(force) {
    if (!force && audCache && Date.now() - audCache.at < 60000) return audCache.items;
    const a = await account();
    const rows = await all(a.id + "/customaudiences", { fields: "id,name,subtype,approximate_count_lower_bound,approximate_count_upper_bound,operation_status,delivery_status,customer_file_source,time_updated" });
    const items = rows.map((r) => ({ id: r.id, name: r.name, subtype: r.subtype || "", sizeLow: r.approximate_count_lower_bound ?? null, sizeHigh: r.approximate_count_upper_bound ?? null,
      operation: (r.operation_status || {}).description || "", delivery: (r.delivery_status || {}).description || "", source: r.customer_file_source || "", updated: r.time_updated || null }));
    audCache = { at: Date.now(), items };
    return items;
  }
  /* the set: what the owner saved, else the customer lists named meta_audience_part<N> in part order */
  async function targetSet(force) {
    const list = (await audiences(force)).filter((x) => x.subtype === "CUSTOM");
    const c = conf();
    let ids = c.ids;
    if (!ids) ids = list.filter((x) => /^meta_audience_part\s*\d+/i.test(x.name)).sort((x, y) => Number(x.name.match(/\d+/)[0]) - Number(y.name.match(/\d+/)[0])).map((x) => x.id);
    return ids.map((id) => list.find((x) => x.id === id)).filter(Boolean);
  }
  function keyInfo() { const k = readJsonSetting("audience_api_key", null); return k && k.hash ? { exists: true, last4: k.last4, created: k.created, lastUsed: KEY_USED || k.lastUsed || null } : { exists: false }; }
  let KEY_USED = null;
  function apiAuthed(req) {
    const k = readJsonSetting("audience_api_key", null);
    if (!k || !k.hash) return false;
    const m = String(req.headers.authorization || "").match(/^Bearer\s+(\S+)/i);
    const given = (m && m[1]) || String(req.headers["x-api-key"] || "");
    if (!given) return false;
    const a = Buffer.from(sha256(given), "hex"), b = Buffer.from(k.hash, "hex");
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (ok) KEY_USED = new Date().toISOString();
    return ok;
  }

  /* ---------- scans (in memory, a few hours) ---------- */
  const SCANS = new Map();
  function newScan(source) {
    for (const [id, s] of SCANS) if (Date.now() - s.touched > SCAN_TTL) SCANS.delete(id);
    while (SCANS.size >= MAX_SCANS) SCANS.delete(SCANS.keys().next().value);
    /* memory: scans waiting for a push hold everyone in them; keep their total under MAX_PEOPLE (oldest dropped first) */
    let total = 0; for (const s of SCANS.values()) total += s.people.size;
    while (SCANS.size && total > MAX_PEOPLE) { const [id, s] = SCANS.entries().next().value; total -= s.people.size; SCANS.delete(id); }
    const s = { id: rid("sc_"), source, created: new Date().toISOString(), touched: Date.now(), files: [], people: new Map(), held: new Map(), rows: 0, noId: 0, repeats: 0, uploads: new Map() };
    SCANS.set(s.id, s);
    return s;
  }
  function addPerson(s, v, why) {
    const key = v[0] || (v[1] ? "p:" + v[1] : "");
    if (!key) { s.noId++; return; }
    const cur = s.people.get(key);
    if (cur === undefined) {
      if (s.people.size >= MAX_PEOPLE) throw new AudError("More than " + MAX_PEOPLE.toLocaleString("en-US") + " people in one go; push these first, then add the rest.");
      s.people.set(key, v.join("\t"));
    } else {
      s.repeats++;
      const c = cur.split("\t"); let ch = false;
      for (let i = 0; i < 8; i++) if (!c[i] && v[i]) { c[i] = v[i]; ch = true; }
      if (ch) s.people.set(key, c.join("\t"));
    }
    if (why && !s.held.has(key)) s.held.set(key, why);
  }
  /* one CSV (a whole file, or one inside a zip). `chunks` = async iterable of bytes. */
  async function scanCsv(s, chunks, name) {
    const f = { name: clip(name, 200), rows: 0, newPeople: 0, found: [], ignored: [], error: "" };
    const before = s.people.size, country = conf().country;
    let det = null;
    const csv = new CsvStream((row) => {
      if (!det) {
        det = detectColumns(row);
        f.found = det.found.map((x) => ({ col: x.col, as: COLUMN_LABEL[x.as] })); f.ignored = det.ignored.slice(0, 40);
        if (det.cols.EMAIL === undefined && det.cols.PHONE === undefined) throw new AudError(f.name + ": no email or phone column (its columns: " + row.slice(0, 10).map((x) => clip(x, 30)).join(", ") + ").");
        return;
      }
      f.rows++; s.rows++;
      addPerson(s, rowValues(row, det.cols, country), heldBack(row, det.flags));
    });
    let n = 0;
    for await (const ch of chunks) { csv.push(ch); if (++n % 64 === 0) await tick(); }
    csv.end();
    if (!det) throw new AudError(f.name + ": the file is empty.");
    f.newPeople = s.people.size - before;
    s.files.push(f);
    return f;
  }
  async function scanZip(s, buf, name) {
    const entries = zipEntries(buf);
    if (entries.some((e) => /^\[Content_Types\]\.xml$/.test(e.name))) throw new AudError(name + " is an Excel file: open it and save it as CSV first.");
    const csvs = entries.filter((e) => !/(^|\/)__MACOSX\//.test(e.name) && !/(^|\/)\._/.test(e.name) && /\.(csv|tsv|txt)$/i.test(e.name));
    if (!csvs.length) throw new AudError(name + " has no .csv files inside.");
    for (const e of csvs) {
      if (e.encrypted) throw new AudError(e.name + " in " + name + " is password-protected; zip it without a password.");
      await scanCsv(s, zipEntryChunks(buf, e), name + " › " + e.name.split("/").pop());
    }
  }
  /* one uploaded file, possibly in several parts (Cloudflare's 100 MB request limit). Kind from the first bytes. */
  async function scanPart(s, req, { upload, name, last }) {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 120 * 1024 * 1024) throw new AudError("Send at most 100 MB per request (the panel splits big files by itself)."); chunks.push(c); }
    const buf = Buffer.concat(chunks);
    let u = s.uploads.get(upload);
    if (u && u.err) throw u.err;
    if (!u) {
      if (!buf.length) throw new AudError(name + " is empty.");
      const zip = buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50;
      if (!zip && (buf.length >= 4 && buf.readUInt32LE(0) === 0xe011cfd0)) throw new AudError(name + " is an old Excel file: save it as CSV first.");
      u = { kind: zip ? "zip" : "csv", parts: [], size: 0, queue: [], done: false };
      if (!zip) {
        /* a CSV is scanned as its parts arrive: a small async queue the scanner pulls from */
        u.feed = (b) => { u.queue.push(b); if (u.wake) { const w = u.wake; u.wake = null; w(); } };
        u.close = () => { u.done = true; if (u.wake) { const w = u.wake; u.wake = null; w(); } };
        const it = (async function* () { for (;;) { if (u.queue.length) { yield u.queue.shift(); continue; } if (u.done) return; await new Promise((w) => (u.wake = w)); } })();
        u.scan = scanCsv(s, it, name); u.scan.catch((e) => { u.err = e; u.queue.length = 0; });
      }
      s.uploads.set(upload, u);
    }
    u.size += buf.length;
    if (u.kind === "zip") { if (u.size > MAX_ZIP) { s.uploads.delete(upload); throw new AudError(name + " is over " + (MAX_ZIP >> 20) + " MB; split it."); } u.parts.push(buf); }
    else u.feed(buf);
    if (!last) return null;
    s.uploads.delete(upload);
    if (u.kind === "zip") await scanZip(s, Buffer.concat(u.parts), name);
    else { u.close(); await u.scan; }
    return true;
  }
  /* API: JSON people. Each object's keys are recognised like CSV columns, one by one (so "Email" on one person and
     "email" on the next both count), into a fixed row. */
  const CANON = ["EMAIL", "PHONE", "FN", "LN", "NAME", "CT", "ST", "ZIP", "COUNTRY", "UNSUB", "BOUNCED", "COMPLAINED", "STATUS"];
  const CANON_DET = detectColumns(["email", "phone", "fn", "ln", "name", "city", "state", "zip", "country", "unsubscribed", "bounced", "complained", "status"]);
  function scanObjects(s, people, label) {
    const kindOf = new Map(), kindFor = (k) => { let v = kindOf.get(k); if (v === undefined) { v = ALIAS[String(k).toLowerCase().replace(/[^a-z0-9]/g, "")] || ""; kindOf.set(k, v); } return v; };
    const sample = people.slice(0, 5000).filter((p) => p && typeof p === "object");
    if (!sample.some((p) => Object.keys(p).some((k) => ["EMAIL", "PHONE"].includes(kindFor(k))))) throw new AudError("Each person needs an email or phone field (e.g. {\"email\": \"...\", \"first_name\": \"...\"}).");
    const country = conf().country, before = s.people.size;
    const f = { name: clip(label || "API", 200), rows: 0, newPeople: 0, found: [], ignored: [], error: "" };
    for (const p of people) {
      if (!p || typeof p !== "object" || Array.isArray(p)) { s.noId++; continue; }
      const row = new Array(CANON.length).fill("");
      for (const k of Object.keys(p)) {
        const kind = kindFor(k), v = p[k];
        if (!kind || v == null || typeof v === "object") continue;
        const i = CANON.indexOf(kind), sv = String(v);
        if (!row[i] || (FLAG_KINDS.has(kind) && YES.has(sv.trim().toLowerCase()))) row[i] = sv;
      }
      f.rows++; s.rows++;
      addPerson(s, rowValues(row, CANON_DET.cols, country), heldBack(row, CANON_DET.flags));
    }
    for (const [k, kind] of kindOf) (kind ? f.found.push({ col: clip(k, 60), as: COLUMN_LABEL[kind] }) : f.ignored.length < 40 && f.ignored.push(clip(k, 60)));
    f.newPeople = s.people.size - before;
    s.files.push(f);
  }

  /* who goes where: the kept people of a scan, each with its audience index by hash */
  const pick = (h, n) => Math.min(n - 1, Math.floor(parseInt(h.slice(0, 8), 16) / 4294967296 * n));
  async function selectPeople(s, o, onKeep) {
    const r = { held: { total: 0, UNSUB: 0, BOUNCED: 0, COMPLAINED: 0, earlier: 0 }, sentBefore: 0, ready: 0, cover: Object.fromEntries(KEYS.map((k) => [k, 0])) };
    let i = 0;
    for (const [key, rec] of s.people) {
      if (++i % 25000 === 0) await tick();
      const h = keyHash(key);
      let why = s.held.get(key);
      if (!why) { const e = qHeldGet.get(h); if (e) { why = e.why; r.held.earlier++; } }
      if (why) { r.held.total++; r.held[why] = (r.held[why] || 0) + 1; if (o.dropOptouts) continue; }
      if (qSent.get(h)) { r.sentBefore++; if (o.skipSent) continue; }
      r.ready++;
      const v = rec.split("\t"); for (let k = 0; k < 8; k++) if (v[k]) r.cover[KEYS[k]]++;
      if (onKeep) onKeep(key, rec, h);
    }
    return r;
  }
  function options(src, c) {
    const b = (v, d) => (v === undefined || v === null || v === "" ? d : v === true || v === "1" || v === "true" || v === 1);
    return { dropOptouts: b(src.dropOptouts ?? src.drop_optouts, c.dropOptouts), skipSent: b(src.skipSent ?? src.skip_sent, c.skipSent), audience: isId(src.audience) ? String(src.audience) : "" };
  }
  async function resolveTargets(o) {
    if (o.audience) {
      const a = (await audiences()).find((x) => x.id === o.audience);
      if (!a) throw new AudError("That audience isn't on this ad account.");
      if (a.subtype !== "CUSTOM") throw new AudError("Only customer-list audiences take uploaded people (" + a.name + " is " + a.subtype + ").");
      return [a];
    }
    const set = await targetSet();
    if (!set.length) throw new AudError("No audiences in the set yet: tick at least one customer-list audience under \"Your audience set\".");
    return set;
  }
  async function summary(s, o) {
    let targets = [], setError = "";
    try { targets = await resolveTargets(o); } catch (e) { if (!(e instanceof AudError)) throw e; setError = e.message; }
    const split = targets.map((t) => ({ id: t.id, name: t.name, sizeLow: t.sizeLow, sizeHigh: t.sizeHigh, people: 0 }));
    const r = await selectPeople(s, o, (key, rec, h) => { if (split.length) split[pick(h, split.length)].people++; });
    s.touched = Date.now();
    return { id: s.id, files: s.files, rows: s.rows, people: s.people.size, repeats: s.repeats, noId: s.noId, ...r, split, setError, options: o };
  }

  /* ---------- sending (one push at a time) ---------- */
  const JOBS = new Map(), PUSHES = new Map();
  let chain = Promise.resolve();
  const enqueue = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const pubJob = (j) => (j ? { id: j.id, audienceId: j.audienceId, audienceName: j.audienceName, state: j.state, rows: j.rows, skipped: j.skipped, schema: j.schema,
    batches: j.batches, done: j.done, received: j.received, invalid: j.invalid, recordOnly: !!j.recordOnly, remove: !!j.remove, started: j.started, finished: j.finished || "", error: j.error } : null);
  const pubPush = (p) => ({ ...p, audiences: p.audiences.map((a) => ({ ...a, job: pubJob(JOBS.get(a.jobId)) })) });
  function newJob(aud, rows, schema, extra = {}) {
    const j = { id: rid("aj_"), audienceId: aud.id, audienceName: aud.name || "", state: "waiting", rows, skipped: 0, schema, batches: Math.ceil(rows / BATCH),
      done: 0, received: 0, invalid: 0, started: "", error: "", ...extra };
    JOBS.set(j.id, j);
    if (JOBS.size > 300) JOBS.delete(JOBS.keys().next().value);
    return j;
  }
  /* send one audience's people: rowAt(b) gives batch b as hashed rows in the job's schema. Every accepted batch is
     written to the ledger (by the email hash, else the phone hash). A remove job sends the same batches to Meta's
     DELETE /{audience}/users (form body) and takes them out of the ledger instead. */
  async function runJob(job, rowAt, ip) {
    job.state = "running"; job.started = new Date().toISOString();
    const sessionId = crypto.randomInt(1, 2 ** 47);
    const wait = Number(process.env.META_AUDIENCE_RETRY_MS || 2000);
    const transient = /unknown error|unexpected|temporar|try again|too many|rate limit|request limit|timed? ?out|couldn't reach meta|http 5\d\d/i;
    const eIdx = job.schema.indexOf("EMAIL"), pIdx = job.schema.indexOf("PHONE");
    const idOf = (row) => (eIdx >= 0 && row[eIdx]) || (pIdx >= 0 && row[pIdx]) || "";
    try {
      for (let b = job.done; b < job.batches; b++) {
        const data = rowAt(b);
        if (!job.recordOnly) {
          const params = { payload: { schema: job.schema, data }, session: { session_id: sessionId, batch_seq: b + 1, last_batch_flag: b === job.batches - 1, estimated_num_total: job.rows } };
          let r;
          const send1 = () => {
            if (!job.remove) return call("POST", job.audienceId + "/users", params);
            const form = new FormData();
            form.set("payload", JSON.stringify(params.payload)); form.set("session", JSON.stringify(params.session));
            return call("DELETE", job.audienceId + "/users", {}, { form });
          };
          for (let t = 1; ; t++) {
            try { r = await send1(); break; }
            catch (e) { if (t >= 5 || !transient.test(e.message)) throw e; await new Promise((ok) => setTimeout(ok, wait * 2 ** (t - 1))); }
          }
          /* Meta answers with totals for the whole session so far (seen live 2026-11-23), so keep the latest */
          job.received = Number(r.num_received || 0); job.invalid = Number(r.num_invalid_entries || 0);
        } else job.received += data.length;
        const at = new Date().toISOString();
        db.exec("BEGIN");
        try { for (const row of data) { const h = idOf(row); if (h) (job.remove ? qUnmark.run(h, job.audienceId) : qMark.run(h, job.audienceId, at)); } db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
        job.done = b + 1;
        if (b % 3 === 2) await tick();
      }
      job.state = "done";
    } catch (e) { job.state = "failed"; job.error = e.message + " (stopped after batch " + job.done + " of " + job.batches + ")"; }
    job.finished = new Date().toISOString();
    log({ action: job.recordOnly ? "audience_record_only" : job.remove ? "audience_remove_users" : "audience_add_users", id: job.audienceId, name: job.audienceName, level: "audience", ip, before: null,
      after: { rows: job.rows, skipped: job.skipped, schema: job.schema, batches: job.done + "/" + job.batches, received: job.received, invalid: job.invalid, push: job.pushId || "" }, ok: job.state === "done", error: job.error });
  }
  /* a scan -> one job per audience of the set, queued */
  async function startPush(s, o, { source, ip, recordOnly }) {
    const targets = await resolveTargets(o);
    const groups = targets.map(() => []);
    const r = await selectPeople(s, o, (key, rec, h) => { groups[pick(h, targets.length)].push(rec); });
    rememberHeld(s);                                     // even when nothing is sent: an opt-out is worth keeping
    if (!r.ready) { SCANS.delete(s.id); throw new AudError("Nobody new to send: everyone here is held back or already sent."); }
    const slots = KEYS.map((k, i) => i).filter((i) => r.cover[KEYS[i]] > 0);
    const schema = slots.map((i) => KEYS[i]);
    const push = { id: rid("ap_"), source, label: [...new Set(s.files.map((f) => f.name.split(" › ")[0]))].join(", ").slice(0, 300), created: new Date().toISOString(), state: "queued",
      recordOnly: !!recordOnly, people: r.ready, held: r.held.total, sentBefore: r.sentBefore, schema, finished: "", error: "",
      audiences: targets.map((t, i) => ({ id: t.id, name: t.name, people: groups[i].length, jobId: "" })), kind: "add" };
    PUSHES.set(push.id, push);
    if (PUSHES.size > 40) PUSHES.delete(PUSHES.keys().next().value);
    SCANS.delete(s.id);                                   // the groups keep what is needed; the rest of the scan is freed
    push.audiences.forEach((a, i) => { if (groups[i].length) a.jobId = newJob(targets[i], groups[i].length, schema, { recordOnly: !!recordOnly, pushId: push.id }).id; });
    queuePush(push, groups, slots, ip);
    return push;
  }
  /* run a push's jobs one audience after another; groups[i] = the people (scan records) for push.audiences[i] */
  function queuePush(push, groups, slots, ip) {
    enqueue(async () => {
      push.state = "running";
      for (let i = 0; i < push.audiences.length; i++) {
        const g = groups[i], job = JOBS.get(push.audiences[i].jobId);
        if (!job) continue;
        await runJob(job, (b) => g.slice(b * BATCH, (b + 1) * BATCH).map((rec) => { const v = rec.split("\t"); return slots.map((k) => hashAud(v[k])); }), ip);
        groups[i] = null;
      }
      const jobs = push.audiences.map((a) => JOBS.get(a.jobId)).filter(Boolean);
      push.state = jobs.some((j) => j.state === "failed") ? "failed" : "done";
      push.error = jobs.filter((j) => j.error).map((j) => j.audienceName + ": " + j.error).join(" · ");
      push.finished = new Date().toISOString();
      log({ action: push.kind === "remove" ? "audience_remove" : "audience_push", id: push.id, name: push.label, level: "audience", ip, before: null,
        after: { source: push.source, people: push.people, held: push.held, sentBefore: push.sentBefore, recordOnly: !!push.recordOnly, audiences: push.audiences.map((a) => a.name + ": " + a.people) }, ok: push.state === "done", error: push.error });
    });
  }

  /* ---------- removing (owner, 2026-11-24) ----------
     Everyone in the scan, opt-outs included. With one chosen audience: all from that one. Otherwise each person from the
     audience the ledger says they went to (any customer list on the account), and people the ledger doesn't know from
     every audience in the set. `keep` false = counts only (the confirm step). */
  async function removePlan(s, o, keep) {
    const set = await resolveTargets(o);
    const byId = new Map((o.audience ? set : (await audiences()).filter((x) => x.subtype === "CUSTOM")).map((a) => [a.id, a]));
    const groups = new Map();
    const add = (a, rec) => { let g = groups.get(a.id); if (!g) groups.set(a.id, (g = { aud: a, n: 0, recs: keep ? [] : null })); g.n++; if (keep) g.recs.push(rec); };
    let known = 0, unknown = 0, i = 0;
    for (const [key, rec] of s.people) {
      if (++i % 25000 === 0) await tick();
      if (o.audience) { add(set[0], rec); continue; }
      const row = qSentAud.get(keyHash(key)), a = row && byId.get(row.audience_id);
      if (a) { known++; add(a, rec); } else { unknown++; for (const t of set) add(t, rec); }
    }
    s.touched = Date.now();
    const list = [...groups.values()].sort((x, y) => String(x.aud.name).localeCompare(String(y.aud.name), undefined, { numeric: true }));
    return { people: s.people.size, known, unknown, audience: o.audience || "", setNames: set.map((a) => a.name), groups: list,
      split: list.map((g) => ({ id: g.aud.id, name: g.aud.name, sizeLow: g.aud.sizeLow ?? null, sizeHigh: g.aud.sizeHigh ?? null, people: g.n })) };
  }
  async function startRemove(s, o, { source, ip }) {
    if (!s.people.size) throw new AudError("Nobody in these files to remove.");
    const plan = await removePlan(s, o, true);
    const cover = new Array(KEYS.length).fill(0);
    for (const rec of s.people.values()) { const v = rec.split("\t"); for (let k = 0; k < KEYS.length; k++) if (v[k]) cover[k]++; }
    const slots = KEYS.map((k, i) => i).filter((i) => cover[i] > 0);
    const schema = slots.map((i) => KEYS[i]);
    const push = { id: rid("ap_"), kind: "remove", source, label: [...new Set(s.files.map((f) => f.name.split(" › ")[0]))].join(", ").slice(0, 300), created: new Date().toISOString(), state: "queued",
      recordOnly: false, people: plan.people, held: 0, sentBefore: plan.known, notSent: plan.unknown, schema, finished: "", error: "",
      audiences: plan.groups.map((g) => ({ id: g.aud.id, name: g.aud.name, people: g.n, jobId: "" })) };
    PUSHES.set(push.id, push);
    if (PUSHES.size > 40) PUSHES.delete(PUSHES.keys().next().value);
    SCANS.delete(s.id);
    push.audiences.forEach((a, i) => { a.jobId = newJob(plan.groups[i].aud, plan.groups[i].n, schema, { remove: true, pushId: push.id }).id; });
    queuePush(push, plan.groups.map((g) => g.recs), slots, ip);
    return push;
  }

  /* the original single-audience upload (POST audience-users): a CSV in Meta's layout to ONE audience, no ledger skip.
     mode=remove takes the same people OUT of that audience. */
  async function addAudienceUsers(req, id, confirmed, from, ip, remove) {
    if (!confirmed) throw new AudError("Please confirm first.");
    if (!isId(id)) throw new AudError("Pick an audience.");
    const a = await account();
    let aud; try { aud = await call("GET", id, { fields: "id,name,account_id,subtype" }); } catch { throw new AudError("Couldn't find that audience on Meta."); }
    if (String(aud.account_id || "").replace(/^act_/, "") !== String(a.account_id || a.id || "").replace(/^act_/, "")) throw new AudError("That audience belongs to a different ad account.");
    if (aud.subtype && aud.subtype !== "CUSTOM") throw new AudError("Only customer-list audiences take uploaded people (this one is " + aud.subtype + ").");
    for (const j of JOBS.values()) if (j.audienceId === id && j.state === "running") throw new AudError("An upload to this audience is still running.");
    const max = 60 * 1024 * 1024, chunks = []; let size = 0;
    await new Promise((resolve, reject) => {
      req.on("data", (c) => { size += c.length; if (size > max) { reject(new AudError("File is too large (max 60 MB); split it.")); req.destroy(); } else chunks.push(c); });
      req.on("end", resolve); req.on("error", reject);
    });
    const rows = parseCsv(Buffer.concat(chunks).toString("utf8").replace(/^﻿/, ""));
    const head = (rows.shift() || []).map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, "_"));
    const COLS = { email: "EMAIL", em: "EMAIL", e_mail: "EMAIL", phone: "PHONE", ph: "PHONE", fn: "FN", first_name: "FN", firstname: "FN", ln: "LN", last_name: "LN", lastname: "LN",
      ct: "CT", city: "CT", st: "ST", state: "ST", zip: "ZIP", zp: "ZIP", postal: "ZIP", postcode: "ZIP", postal_code: "ZIP", zip_code: "ZIP", country: "COUNTRY" };
    const cols = []; const seen = new Set();
    head.forEach((h, i) => { const k = COLS[h]; if (k && !seen.has(k)) { seen.add(k); cols.push({ i, k }); } });
    if (!seen.has("EMAIL") && !seen.has("PHONE")) throw new AudError("The file needs an email or phone column (Meta's customer-list headers: email, phone, fn, ln, ct, st, zip, country).");
    const data = [], dup = new Set(); let skipped = 0;
    for (const r of rows) {
      const vals = cols.map((c) => normAudience(c.k, r[c.i]));
      if (!cols.some((c, j) => (c.k === "EMAIL" || c.k === "PHONE") && vals[j])) { skipped++; continue; }
      const key = vals.join("|"); if (dup.has(key)) { skipped++; continue; } dup.add(key);
      data.push(vals);
    }
    if (!data.length) throw new AudError("No usable rows: each row needs a valid email or phone.");
    const keep = cols.map((c, j) => data.some((v) => v[j]));
    const schema = cols.filter((c, j) => keep[j]).map((c) => c.k);
    const packed = data.map((v) => v.filter((x, j) => keep[j]));
    const job = newJob(aud, packed.length, schema, { skipped, remove: !!remove });
    job.done = Math.min(Math.max(1, Math.floor(from) || 1), job.batches) - 1;
    enqueue(() => runJob(job, (b) => packed.slice(b * BATCH, (b + 1) * BATCH).map((v) => v.map(hashAud)), ip));
    job.state = "running";
    return { ok: true, job: pubJob(job) };
  }

  function ledgerStats() {
    const by = {}; let total = 0;
    for (const r of db.prepare("SELECT audience_id, COUNT(*) n FROM meta_audience_sent GROUP BY audience_id").all()) { by[r.audience_id] = r.n; total += r.n; }
    return { total, byAudience: by, held: db.prepare("SELECT COUNT(*) n FROM meta_audience_held").get().n };
  }
  async function overview(force) {
    const list = (await audiences(force)).filter((x) => x.subtype === "CUSTOM");
    const set = (await targetSet()).map((x) => x.id), c = conf();
    return { ok: true, audiences: list, set, saved: !!c.ids, defaults: { dropOptouts: c.dropOptouts, skipSent: c.skipSent, country: c.country }, key: keyInfo(), ledger: ledgerStats(),
      pushes: [...PUSHES.values()].reverse().map(pubPush) };
  }

  async function readLimited(req, max) {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > max) throw new AudError("Body too large (max " + (max >> 20) + " MB); split it."); chunks.push(c); }
    return Buffer.concat(chunks);
  }

  let PAGE = "";
  try { PAGE = withHeader(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "meta-audiences.html"), "utf8"), "meta"); }
  catch (e) { console.error("[meta-audiences] page:", e.message); }

  /* ---------- routes ---------- */
  async function handle(req, res, method, url, ip) {
    const [pathname, qs] = url.split("?");
    const q = new URLSearchParams(qs || "");
    if (pathname === "/admin/meta/audiences" || pathname === "/admin/meta/audiences/") {
      if (method !== "GET") return false;
      if (!isAuthed(req)) { res.writeHead(302, { Location: "/admin/login" }); res.end(); return true; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.end(PAGE); return true;
    }

    /* public API, key-protected */
    if (pathname === "/api/audience/push" || pathname.startsWith("/api/audience/")) {
      const j = (code, o) => send(res, code, o, { "Cache-Control": "no-store" });
      if (!apiAuthed(req)) return j(401, { ok: false, error: "Missing or wrong API key. Send  Authorization: Bearer <key>  (make the key in Meta Ads › Audiences › Push by API)." }), true;
      try {
        if (method === "GET" && pathname === "/api/audience/set") return j(200, { ok: true, audiences: (await targetSet()).map((a) => ({ id: a.id, name: a.name, sizeLow: a.sizeLow, sizeHigh: a.sizeHigh })) }), true;
        const m = pathname.match(/^\/api\/audience\/push\/(ap_[a-f0-9]+)$/);
        if (method === "GET" && m) { const p = PUSHES.get(m[1]); return (p ? j(200, { ok: true, push: pubPush(p) }) : j(404, { ok: false, error: "No such push (pushes are kept until the server restarts)." })), true; }
        if (method === "POST" && pathname === "/api/audience/push") {
          const ct = String(req.headers["content-type"] || "").toLowerCase();
          const s = newScan("api");
          let src = Object.fromEntries(q.entries()), label = q.get("label") || q.get("filename") || "";
          try {
            if (ct.includes("json")) {
              let body; try { body = JSON.parse((await readLimited(req, 95 * 1024 * 1024)).toString("utf8")); } catch (e) { if (e instanceof AudError) throw e; throw new AudError("The body isn't valid JSON."); }
              const people = Array.isArray(body) ? body : body && Array.isArray(body.people) ? body.people : null;
              if (!people) throw new AudError("Send {\"people\": [{\"email\": \"...\"}, ...]} (or a CSV / ZIP body).");
              if (!Array.isArray(body)) { src = { ...body, ...src }; delete src.people; label = label || body.label || ""; }
              if (!people.length) throw new AudError("people is empty.");
              scanObjects(s, people, label || "API (JSON)");
            } else await scanPart(s, req, { upload: "api", name: label || "API upload", last: true });
            /* repeats and opt-outs follow the panel's "What to include" (owner, 2026-11-23); a sender can only pick one audience */
            const o = options({ audience: src.audience }, conf());
            const dry =["1", "true"].includes(String(src.dry_run ?? src.dryRun ?? "").toLowerCase()) || src.dry_run === true;
            const sum = await summary(s, o);
            if (dry) { SCANS.delete(s.id); return j(200, { ok: true, dry_run: true, summary: sum }), true; }
            if (!sum.ready) { rememberHeld(s); SCANS.delete(s.id); return j(200, { ok: true, push_id: null, note: "Nobody new to send: everyone is held back or already sent.", summary: sum }), true; }
            const p = await startPush(s, o, { source: "api", ip });
            return j(202, { ok: true, push_id: p.id, status_url: "/api/audience/push/" + p.id, summary: sum, push: pubPush(p) }), true;
          } catch (e) { SCANS.delete(s.id); throw e; }
        }
        return j(404, { ok: false, error: "Unknown endpoint. POST /api/audience/push, GET /api/audience/push/<id>, GET /api/audience/set." }), true;
      } catch (e) {
        const known = e instanceof AudError || (e && e.constructor && e.constructor.name === "MetaError");
        if (!known) console.error("[meta-audiences] api", e);
        return j(known ? 400 : 500, { ok: false, error: known ? e.message : "Something went wrong: " + e.message }), true;
      }
    }

    /* admin */
    const ADMIN = ["audiences", "audience-users", "audience-jobs", "audience-overview", "audience-set", "audience-scan", "audience-scan-drop", "audience-push", "audience-remove", "audience-pushes", "audience-key"];
    if (!pathname.startsWith("/api/admin/meta/")) return false;
    const route = pathname.slice("/api/admin/meta/".length);
    if (!ADMIN.includes(route)) return false;
    if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
    const ok = (d) => send(res, 200, d, { "Cache-Control": "no-store" });
    try {
      if (method === "GET" && route === "audiences") return ok({ ok: true, items: await audiences(q.get("fresh") === "1") }), true;
      if (method === "GET" && route === "audience-jobs") return ok({ ok: true, items: [...JOBS.values()].reverse().map(pubJob) }), true;
      if (method === "POST" && route === "audience-users") return ok(await addAudienceUsers(req, q.get("id") || "", q.get("confirm") === "1", Number(q.get("from") || 1), ip, q.get("mode") === "remove")), true;
      if (method === "GET" && route === "audience-overview") return ok(await overview(q.get("fresh") === "1")), true;
      if (method === "GET" && route === "audience-pushes") return ok({ ok: true, items: [...PUSHES.values()].reverse().map(pubPush), ledger: ledgerStats() }), true;
      if (method === "POST" && route === "audience-scan") {
        let s = q.get("scan") ? SCANS.get(q.get("scan")) : null;
        if (q.get("scan") && !s) throw new AudError("That scan has expired (scans are kept 3 hours); drop the files again.");
        if (!s) s = newScan("panel");
        const name = clip(q.get("name") || "file", 200), last = q.get("last") !== "0";
        try { await scanPart(s, req, { upload: clip(q.get("upload") || "u", 40), name, last }); }
        catch (e) { s.uploads.delete(clip(q.get("upload") || "u", 40)); if (!s.files.length) SCANS.delete(s.id); throw e; }
        if (!last) return ok({ ok: true, scan: { id: s.id, partial: true } }), true;
        return ok({ ok: true, scan: await summary(s, options(Object.fromEntries(q.entries()), conf())) }), true;
      }
      if (method === "GET" && route === "audience-scan") {
        const s = SCANS.get(q.get("id") || "");
        if (!s) throw new AudError("That scan has expired; drop the files again.");
        return ok({ ok: true, scan: await summary(s, options(Object.fromEntries(q.entries()), conf())) }), true;
      }
      if (method === "POST") {
        const b = await (async () => { try { return JSON.parse((await readLimited(req, 1e6)).toString("utf8") || "{}"); } catch { return {}; } })();
        if (route === "audience-set") {
          const list = (await audiences(true)).filter((x) => x.subtype === "CUSTOM");
          const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(String))].filter((id) => list.some((x) => x.id === id)) : conf().ids;
          if (Array.isArray(b.ids) && !ids.length) throw new AudError("Tick at least one customer-list audience.");
          const c = conf();
          const next = { ids: ids || null, dropOptouts: b.dropOptouts === undefined ? c.dropOptouts : !!b.dropOptouts, skipSent: b.skipSent === undefined ? c.skipSent : !!b.skipSent,
            country: b.country === undefined ? c.country : (/^[a-z]{2}$/i.test(b.country) ? String(b.country).toLowerCase() : "") };
          saveSetting("audience_set", JSON.stringify(next));
          log({ action: "audience_set", id: "", name: "audience set", level: "audience", ip, before: c, after: next, ok: true });
          return ok(await overview()), true;
        }
        if (route === "audience-scan-drop") { SCANS.delete(String(b.scan || "")); return ok({ ok: true }), true; }
        if (route === "audience-push") {
          if (b.confirm !== true) throw new AudError("Please confirm first.");
          const s = SCANS.get(String(b.scan || ""));
          if (!s) throw new AudError("That scan has expired; drop the files again.");
          if (s.uploads.size) throw new AudError("A file is still uploading.");
          const p = await startPush(s, options(b, conf()), { source: "panel", ip, recordOnly: b.recordOnly === true });
          return ok({ ok: true, push: pubPush(p) }), true;
        }
        /* {scan, audience?, dry:true} -> who would be removed from where; {scan, audience?, confirm:true} -> remove */
        if (route === "audience-remove") {
          const s = SCANS.get(String(b.scan || ""));
          if (!s) throw new AudError("That scan has expired; drop the files again.");
          if (s.uploads.size) throw new AudError("A file is still uploading.");
          const o = { audience: isId(b.audience) ? String(b.audience) : "" };
          if (b.dry === true) { const plan = await removePlan(s, o, false); delete plan.groups; return ok({ ok: true, plan }), true; }
          if (b.confirm !== true) throw new AudError("Please confirm first.");
          const p = await startRemove(s, o, { source: "panel", ip });
          return ok({ ok: true, push: pubPush(p) }), true;
        }
        if (route === "audience-key") {
          if (b.confirm !== true) throw new AudError("Please confirm first.");
          const before = keyInfo();
          if (b.revoke) { saveSetting("audience_api_key", ""); log({ action: "audience_api_key", name: "revoked", level: "audience", ip, before, after: { exists: false }, ok: true }); return ok({ ok: true, key: keyInfo() }), true; }
          const key = "srfa_" + crypto.randomBytes(24).toString("base64url");
          saveSetting("audience_api_key", JSON.stringify({ hash: sha256(key), last4: key.slice(-4), created: new Date().toISOString() }));
          KEY_USED = null;
          log({ action: "audience_api_key", name: before.exists ? "replaced" : "created", level: "audience", ip, before, after: { last4: key.slice(-4) }, ok: true });
          return ok({ ok: true, apiKey: key, key: keyInfo() }), true;
        }
      }
      send(res, 404, { ok: false, error: "not found" }); return true;
    } catch (e) {
      const known = e instanceof AudError || (e && e.constructor && e.constructor.name === "MetaError");
      if (!known) console.error("[meta-audiences]", e);
      send(res, 200, { ok: false, error: known ? e.message : "Something went wrong: " + e.message }, { "Cache-Control": "no-store" }); return true;
    }
  }
  return { handle };
}
