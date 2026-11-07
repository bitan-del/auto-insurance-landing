/* ==========================================================================
   Minimal spreadsheet reader for customer lists (owner, 2026-09-06: "create a front-end panel where I can
   upload such sheets"). Zero dependencies: an .xlsx is a zip of XML, so the central directory is walked by
   hand, entries are inflated with node:zlib, and the first worksheet plus sharedStrings are parsed with
   regexes. CSV is handled too. Column meaning is guessed from the header text (customer / mobile / address /
   city / state / pincode / product / variation / price / delivered time), which is what CRM exports look like.
   ========================================================================== */
import zlib from "node:zlib";

function readZip(buf) {
  // End of central directory record: signature 0x06054b50, scan backwards (comment may follow)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
  if (eocd < 0) throw new Error("not a zip / xlsx file");
  const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  let p = cdOff;
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString("utf8");
    files.set(name, { method, csize, usize, lho });
    p += 46 + nlen + xlen + clen;
  }
  const get = (name) => {
    const f = files.get(name); if (!f) return null;
    const q = f.lho; if (buf.readUInt32LE(q) !== 0x04034b50) return null;
    const nlen = buf.readUInt16LE(q + 26), xlen = buf.readUInt16LE(q + 28);
    const start = q + 30 + nlen + xlen, data = buf.slice(start, start + f.csize);
    if (f.method === 0) return data;
    if (f.method === 8) return zlib.inflateRawSync(data);
    throw new Error("unsupported zip method " + f.method);
  };
  return { names: [...files.keys()], get };
}
const unesc = (s) => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").replace(/_x([0-9A-Fa-f]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
function excelSerialToIso(n) { const ms = Math.round((n - 25569) * 86400000); const d = new Date(ms); return isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 19).replace("T", " "); }
const colIndex = (ref) => { let n = 0; for (const ch of String(ref).replace(/\d+/g, "")) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };

export function parseXlsx(buf) {
  const zip = readZip(buf);
  const shared = [];
  const ss = zip.get("xl/sharedStrings.xml");
  if (ss) { const x = ss.toString("utf8"); const re = /<si>([\s\S]*?)<\/si>/g; let m; while ((m = re.exec(x))) { const t = []; const tre = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm; while ((tm = tre.exec(m[1]))) t.push(unesc(tm[1])); shared.push(t.join("")); } }
  // first sheet in workbook order
  let sheetPath = "xl/worksheets/sheet1.xml";
  const wb = zip.get("xl/workbook.xml"), rels = zip.get("xl/_rels/workbook.xml.rels");
  if (wb && rels) {
    const first = /<sheet\b[^>]*r:id="([^"]+)"/.exec(wb.toString("utf8"));
    if (first) { const r = new RegExp('<Relationship\\b[^>]*Id="' + first[1] + '"[^>]*Target="([^"]+)"').exec(rels.toString("utf8")) || new RegExp('<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="' + first[1] + '"').exec(rels.toString("utf8")); if (r) sheetPath = "xl/" + r[1].replace(/^\/?xl\//, "").replace(/^\//, ""); }
  }
  const sheet = zip.get(sheetPath) || zip.get("xl/worksheets/sheet1.xml");
  if (!sheet) throw new Error("no worksheet found");
  const x = sheet.toString("utf8");
  const rows = [];
  const rre = /<row\b[^>]*>([\s\S]*?)<\/row>/g; let rm;
  while ((rm = rre.exec(x))) {
    const cells = [];
    const cre = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g; let cm;
    while ((cm = cre.exec(rm[1]))) {
      const attrs = cm[1] || "", inner = cm[2] || "";
      const ref = /r="([A-Z]+)\d*"/.exec(attrs); const idx = ref ? colIndex(ref[1]) : cells.length;
      const type = (/t="([^"]+)"/.exec(attrs) || [])[1] || "";
      let v = "";
      if (type === "s") { const i = Number((/<v>([\s\S]*?)<\/v>/.exec(inner) || [])[1]); v = shared[i] != null ? shared[i] : ""; }
      else if (type === "inlineStr") { const t = []; const tre = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm; while ((tm = tre.exec(inner))) t.push(unesc(tm[1])); v = t.join(""); }
      else if (type === "b") { v = (/<v>1<\/v>/.test(inner)) ? "TRUE" : "FALSE"; }
      else { const raw = (/<v>([\s\S]*?)<\/v>/.exec(inner) || [])[1]; v = raw == null ? "" : unesc(raw); if (type === "d") v = String(v).replace("T", " ").slice(0, 19); }
      cells[idx] = v;
    }
    rows.push(cells);
  }
  return rows;
}

export function parseCsv(text) {
  const rows = []; let row = [], field = "", q = false;
  const s = String(text).replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c; continue; }
    if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(field); field = ""; if (row.some((f) => f !== "")) rows.push(row); row = []; }
    else field += c;
  }
  row.push(field); if (row.some((f) => f !== "")) rows.push(row);
  return rows;
}

/* Which column means what. Scores every header against keyword lists; the best column per meaning wins. */
const MEANINGS = {
  name: [/^customer(\s*name)?$/i, /\b(customer|buyer|consignee|full)\s*name\b/i, /^name$/i, /\bname\b/i],
  phone: [/\bmobile\b/i, /\bphone\b/i, /\bcontact\b/i, /\bwhatsapp\b/i, /\bnumber\b/i],
  address: [/^address\s*1$/i, /^address$/i, /\baddress\b(?!\s*2)/i, /\bstreet\b/i],
  address2: [/^address\s*2$/i, /\blandmark\b/i, /\barea\b/i, /\blocality\b/i],
  city: [/^city$/i, /\bcity\b/i, /\btown\b/i, /\bdistrict\b/i],
  state: [/^state$/i, /\bstate\b/i, /\bprovince\b/i],
  pincode: [/\bpin\s*code\b/i, /^pin$/i, /\bpincode\b/i, /\bzip\b/i, /\bpostal\b/i],
  product: [/\bproduct\s*name\b/i, /^product$/i, /\bitem\b/i, /\bsku\b/i, /\bproduct\b/i],
  pack: [/\bvariation\b/i, /\bvariant\b/i, /\bpack\b/i, /\bweight\b/i, /\bgram\b/i, /\bsize\b/i],
  amount: [/\bproduct\s*total\s*price\b/i, /\btotal\s*price\b/i, /\bamount\b/i, /\btotal\b/i, /\bprice\b/i, /\bvalue\b/i],
  email: [/\bemail\b/i],
  date: [/\bdelivered\s*time\b/i, /\bdelivered\b/i, /\border\s*(place\s*)?(time|date)\b/i, /\bcreated\s*(time|at|date)\b/i, /\bdate\b/i, /\btime\b/i],
  orderId: [/\border\s*(number|no|id)\b/i, /\binvoice\b/i],
};
export function mapHeaders(headers) {
  const map = {}; const used = new Set();
  for (const [meaning, pats] of Object.entries(MEANINGS)) {
    let best = -1, bestScore = 0;
    headers.forEach((h, i) => {
      if (used.has(i)) return;
      const t = String(h || "").trim(); if (!t) return;
      pats.forEach((p, rank) => { if (p.test(t)) { const sc = pats.length - rank; if (sc > bestScore) { bestScore = sc; best = i; } } });
    });
    if (best >= 0) { map[meaning] = best; used.add(best); }
  }
  return map;
}
const digits10 = (p) => { const d = String(p || "").replace(/\D/g, ""); return d.length > 10 ? d.slice(-10) : d; };
/* Our packs are 10 / 20 / 50 gram; an older 15 or 30 gram order maps to the nearest one. */
export function packFromVariation(v) {
  const g = Number((String(v || "").match(/(\d+(?:\.\d+)?)\s*(g|gm|gram|grams)\b/i) || [])[1] || String(v || "").replace(/\D/g, "") || 0);
  if (!g) return "10";
  return g <= 15 ? "10" : g <= 35 ? "20" : "50";
}
function looksLikeDate(v) { return /^\d{4}-\d{2}-\d{2}/.test(String(v || "")) || /^\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}/.test(String(v || "")); }

/* buffer + filename -> { headers, mapping, contacts, skipped } — one contact per phone, first occurrence wins
   (a CRM export repeats the order row for each line item, with the customer columns blank on the extra rows). */
export function parseCustomerSheet(buf, filename) {
  const isCsv = /\.csv$/i.test(String(filename || "")) || (buf.length > 3 && buf[0] !== 0x50);
  const rows = isCsv ? parseCsv(buf.toString("utf8")) : parseXlsx(buf);
  if (!rows.length) return { headers: [], mapping: {}, contacts: [], skipped: { noPhone: 0, badPhone: 0, dup: 0 } };
  // header row = the first row with at least 3 non-empty cells
  let hi = rows.findIndex((r) => r.filter((c) => String(c || "").trim()).length >= 3); if (hi < 0) hi = 0;
  const headers = rows[hi].map((h) => String(h || "").trim());
  const map = mapHeaders(headers);
  const get = (r, k) => (map[k] == null ? "" : String(r[map[k]] == null ? "" : r[map[k]]).trim());
  const contacts = []; const seen = new Set(); const skipped = { noPhone: 0, badPhone: 0, dup: 0 };
  for (const r of rows.slice(hi + 1)) {
    const phoneRaw = get(r, "phone");
    if (!phoneRaw) { skipped.noPhone++; continue; }
    const phone = digits10(phoneRaw.replace(/\.0+$/, ""));
    if (!/^[6-9]\d{9}$/.test(phone)) { skipped.badPhone++; continue; }
    if (seen.has(phone)) { skipped.dup++; continue; } seen.add(phone);
    let when = get(r, "date"); if (/^\d+(\.\d+)?$/.test(when) && Number(when) > 30000 && Number(when) < 60000) when = excelSerialToIso(Number(when)); if (!looksLikeDate(when)) when = "";
    const amt = Number(String(get(r, "amount")).replace(/[^\d.]/g, "")) || 0;
    contacts.push({
      name: get(r, "name").replace(/\s+/g, " ").slice(0, 80), phone, email: get(r, "email").slice(0, 120),
      address: get(r, "address").slice(0, 300), landmark: get(r, "address2").slice(0, 120), city: get(r, "city").slice(0, 80), state: get(r, "state").slice(0, 80),
      pincode: (get(r, "pincode").match(/\d{6}/) || [""])[0], product: get(r, "product").slice(0, 120), variation: get(r, "pack").slice(0, 40),
      pack: packFromVariation(get(r, "pack")), amount: amt, lastOrderAt: when, orderRef: get(r, "orderId").slice(0, 60),
    });
  }
  return { headers, mapping: map, contacts, skipped, rows: rows.length - hi - 1 };
}
