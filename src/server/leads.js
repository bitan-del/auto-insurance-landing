/* Leads + privacy requests for the SmartRateFind auto-insurance funnel.
 *
 *   POST /api/ins_leads              the optional "your details" steps on /auto-insurance (name, email, phone,
 *                                address, when cover should start) with the visitor's TCPA/email consent.
 *   POST /api/privacy-request    the "Data Privacy and Do Not Call Requests" form (/data-privacy).
 *   GET  /admin/ins_leads            private list of ins_leads and privacy requests (admin login), CSV export.
 *
 * Rules this module enforces (Meta ad policy + CCPA/CPRA + TCPA, see the Meta policy file):
 *  - No lead is stored for a visitor who opted out of selling/sharing (cookie trg_optout=1, set by
 *    /do-not-sell or the footer "Do Not Sell My Info" link) or whose browser sends Global Privacy Control.
 *  - Consent must be ticked; the stored proof is the SERVER's copy of the consent wording (by version),
 *    plus time, IP, user agent and page, never wording supplied by the browser.
 *  - Never asks for SSN, bank or card details. Personal data travels only in the POST body, never in a URL.
 *  - Leads are deleted automatically after RETENTION_DAYS; Do Not Call / opt-out / delete requests act on
 *    every lead matching the email or phone.
 */
import crypto from "node:crypto";
import { readCookie } from "./capi.js";

export const RETENTION_DAYS = 730;   // 24 months, as stated in the Privacy Policy

// The exact wording shown next to the checkbox on /auto-insurance. Change the text => bump the version and
// update the page copy (src/auto-insurance.html, id="consentText") in the same commit.
export const CONSENT = {
  v1: "By checking this box and clicking \"See my quotes\", I agree that SmartRateFind and the partners listed at "
    + "smartratefind.com/partners may contact me at the email address and phone number I provided, including by calls "
    + "and text messages that may use automated technology or prerecorded or artificial voice messages, about insurance "
    + "quotes and policy renewal reminders. Consent is not a condition of any purchase. Message and data rates may apply. "
    + "I can opt out at any time by replying STOP, using the unsubscribe link in an email, or at smartratefind.com/data-privacy. "
    + "I also agree to the Terms of Use and Privacy Policy.",
};

const clip = (v, n = 200) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const digits = (v) => String(v || "").replace(/\D/g, "");
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,24}$/;
const START_CHOICES = ["asap", "2_weeks", "30_days", "1_3_months", "not_sure"];
const REQUEST_TYPES = ["access", "optout", "delete", "dnc"];

function optedOut(req) {
  return readCookie(req, "trg_optout") === "1" || req.headers["sec-gpc"] === "1";
}
function usPhone(v) {
  let d = digits(v);
  if (d.length === 11 && d[0] === "1") d = d.slice(1);
  // NANP: area code and exchange can't start with 0/1
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(d) ? d : "";
}

export function createLeads({ db, isAuthed, send }) {
  db.exec(`CREATE TABLE IF NOT EXISTS ins_leads (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, session_id TEXT, click_id TEXT,
    first_name TEXT, last_name TEXT, email TEXT, phone TEXT,
    address1 TEXT, address2 TEXT, city TEXT, state TEXT, zip TEXT, insured TEXT,
    start_when TEXT, start_date TEXT,
    consent_version TEXT, consent_text TEXT, consent_at TEXT, ip TEXT, ua TEXT, page TEXT,
    utm_source TEXT, utm_campaign TEXT, utm_content TEXT,
    dnc INTEGER DEFAULT 0, optout INTEGER DEFAULT 0)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_insleads_at ON ins_leads(created_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_insleads_email ON ins_leads(email)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_insleads_phone ON ins_leads(phone)");
  db.exec(`CREATE TABLE IF NOT EXISTS ins_privacy_requests (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, types TEXT, last_name TEXT, email TEXT, phone TEXT,
    matched INTEGER DEFAULT 0, ip TEXT, ua TEXT, status TEXT DEFAULT 'received')`);

  const qLead = db.prepare(`INSERT INTO ins_leads (id, created_at, session_id, click_id, first_name, last_name, email, phone,
    address1, address2, city, state, zip, insured, start_when, start_date, consent_version, consent_text, consent_at,
    ip, ua, page, utm_source, utm_campaign, utm_content)
    VALUES (:id, :created_at, :session_id, :click_id, :first_name, :last_name, :email, :phone, :address1, :address2,
    :city, :state, :zip, :insured, :start_when, :start_date, :consent_version, :consent_text, :consent_at,
    :ip, :ua, :page, :utm_source, :utm_campaign, :utm_content)`);
  const qReq = db.prepare(`INSERT INTO ins_privacy_requests (id, created_at, types, last_name, email, phone, matched, ip, ua)
    VALUES (:id, :created_at, :types, :last_name, :email, :phone, :matched, :ip, :ua)`);

  // retention: drop ins_leads older than RETENTION_DAYS, once at start and then daily
  function purge() {
    try {
      const cut = new Date(Date.now() - RETENTION_DAYS * 86400000).toISOString();
      const r = db.prepare("DELETE FROM ins_leads WHERE created_at < ?").run(cut);
      if (r.changes) console.log(`[leads] retention: deleted ${r.changes} lead(s) older than ${RETENTION_DAYS} days`);
    } catch (e) { console.error("[leads] purge failed:", e.message); }
  }
  purge();
  setInterval(purge, 86400000).unref();

  // light per-IP rate limit (in memory): 8 lead posts and 6 privacy requests an hour
  const hits = new Map();
  function limited(key, max) {
    const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < 3600000);
    arr.push(now); hits.set(key, arr);
    if (hits.size > 5000) hits.clear();
    return arr.length > max;
  }

  // body reader with a small cap (personal data forms are tiny)
  function readSmall(req) {
    return new Promise((resolve) => {
      let data = "", dead = false;
      req.on("data", (c) => { data += c; if (data.length > 16384 && !dead) { dead = true; resolve(null); req.destroy(); } });
      req.on("end", () => { if (dead) return; try { resolve(data ? JSON.parse(data) : {}); } catch { resolve(null); } });
      req.on("error", () => { if (!dead) resolve(null); });
    });
  }

  function leadsList() {
    return db.prepare(`SELECT created_at, first_name, last_name, email, phone, address1, address2, city, state, zip, insured,
      start_when, start_date, consent_version, utm_source, utm_campaign, utm_content, dnc, optout
      FROM ins_leads ORDER BY created_at DESC LIMIT 500`).all();
  }
  function counts() {
    const since = (d) => new Date(Date.now() - d * 86400000).toISOString();
    const n = (sql, ...a) => db.prepare(sql).get(...a).n;
    return {
      today: n("SELECT COUNT(*) n FROM ins_leads WHERE created_at >= ?", new Date(new Date().toDateString()).toISOString()),
      d7: n("SELECT COUNT(*) n FROM ins_leads WHERE created_at >= ?", since(7)),
      d30: n("SELECT COUNT(*) n FROM ins_leads WHERE created_at >= ?", since(30)),
      total: n("SELECT COUNT(*) n FROM ins_leads"),
      requests: n("SELECT COUNT(*) n FROM ins_privacy_requests"),
    };
  }
  const csvCell = (v) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;          // no spreadsheet formula injection
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };

  async function handle(req, res, method, url, ip) {
    const path = url.split("?")[0];

    if (method === "POST" && path === "/api/leads") {
      if (optedOut(req)) { send(res, 403, { ok: false, error: "opted_out" }); return true; }
      if (limited("l:" + ip, 8)) { send(res, 429, { ok: false, error: "Too many attempts. Please try again later." }); return true; }
      const b = await readSmall(req);
      if (!b) { send(res, 400, { ok: false, error: "bad_request" }); return true; }
      const errs = {};
      const first = clip(b.first_name, 60), last = clip(b.last_name, 60);
      const email = clip(b.email, 254).toLowerCase(), phone = usPhone(b.phone);
      const zip = digits(b.zip).slice(0, 5), version = String(b.consent_version || "");
      if (!first) errs.first_name = "required";
      if (!last) errs.last_name = "required";
      if (!EMAIL_RE.test(email)) errs.email = "invalid";
      if (!phone) errs.phone = "invalid";
      if (!clip(b.address1)) errs.address1 = "required";
      if (!clip(b.city)) errs.city = "required";
      if (!/^\d{5}$/.test(zip)) errs.zip = "invalid";
      if (b.consent !== true || !CONSENT[version]) errs.consent = "required";
      if (Object.keys(errs).length) { send(res, 400, { ok: false, errors: errs }); return true; }
      const now = new Date().toISOString();
      try {
        qLead.run({
          id: "ld_" + crypto.randomBytes(9).toString("base64url"), created_at: now,
          session_id: clip(b.sid, 80), click_id: clip(b.cid, 80),
          first_name: first, last_name: last, email, phone,
          address1: clip(b.address1, 120), address2: clip(b.address2, 60), city: clip(b.city, 80),
          state: clip(b.state, 2).toUpperCase(), zip, insured: /^(yes|no)$/.test(b.insured) ? b.insured : "",
          start_when: START_CHOICES.includes(b.start_when) ? b.start_when : "",
          start_date: /^\d{4}-\d{2}-\d{2}$/.test(b.start_date || "") ? b.start_date : "",
          consent_version: version, consent_text: CONSENT[version], consent_at: now,
          ip: clip(ip, 64), ua: clip(req.headers["user-agent"], 300), page: clip(req.headers.referer, 300),
          utm_source: clip(b.utm_source, 120), utm_campaign: clip(b.utm_campaign, 200), utm_content: clip(b.utm_content, 200),
        });
      } catch (e) { console.error("[leads] insert failed:", e.message); send(res, 500, { ok: false }); return true; }
      send(res, 200, { ok: true }, { "Cache-Control": "no-store" });
      return true;
    }

    if (method === "POST" && path === "/api/privacy-request") {
      if (limited("p:" + ip, 6)) { send(res, 429, { ok: false, error: "Too many requests. Please try again later." }); return true; }
      const b = await readSmall(req);
      if (!b) { send(res, 400, { ok: false, error: "bad_request" }); return true; }
      const types = (Array.isArray(b.types) ? b.types : []).filter((t) => REQUEST_TYPES.includes(t));
      const last = clip(b.last_name, 60), email = clip(b.email, 254).toLowerCase(), phone = usPhone(b.phone);
      const ids = [last, EMAIL_RE.test(email) ? email : "", phone].filter(Boolean).length;
      if (!types.length) { send(res, 400, { ok: false, error: "Choose at least one request." }); return true; }
      if (ids < 2) { send(res, 400, { ok: false, error: "Please give at least two of: last name, email, phone." }); return true; }
      // act on matching ins_leads right away (email OR phone match)
      const where = [], args = [];
      if (EMAIL_RE.test(email)) { where.push("email = ?"); args.push(email); }
      if (phone) { where.push("phone = ?"); args.push(phone); }
      let matched = 0;
      try {
        if (where.length) {
          const w = where.join(" OR ");
          matched = db.prepare(`SELECT COUNT(*) n FROM ins_leads WHERE ${w}`).get(...args).n;
          if (types.includes("delete")) db.prepare(`DELETE FROM ins_leads WHERE ${w}`).run(...args);
          else {
            if (types.includes("dnc")) db.prepare(`UPDATE ins_leads SET dnc = 1 WHERE ${w}`).run(...args);
            if (types.includes("optout")) db.prepare(`UPDATE ins_leads SET optout = 1 WHERE ${w}`).run(...args);
          }
        }
        qReq.run({ id: "pr_" + crypto.randomBytes(9).toString("base64url"), created_at: new Date().toISOString(),
          types: types.join(","), last_name: last, email, phone, matched, ip: clip(ip, 64), ua: clip(req.headers["user-agent"], 300) });
      } catch (e) { console.error("[leads] privacy request failed:", e.message); send(res, 500, { ok: false }); return true; }
      send(res, 200, { ok: true }, { "Cache-Control": "no-store" });
      return true;
    }

    if (method === "GET" && path === "/admin/leads") {
      if (!isAuthed(req)) { res.writeHead(302, { Location: "/admin/login" }); res.end(); return true; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
      res.end(ADMIN_LEADS_HTML);
      return true;
    }
    if (method === "GET" && path === "/api/admin/leads") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      const requests = db.prepare("SELECT created_at, types, last_name, email, phone, matched, status FROM ins_privacy_requests ORDER BY created_at DESC LIMIT 200").all();
      send(res, 200, { counts: counts(), leads: leadsList(), requests, retentionDays: RETENTION_DAYS }, { "Cache-Control": "no-store" });
      return true;
    }
    if (method === "GET" && path === "/api/admin/leads.csv") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      const rows = db.prepare(`SELECT created_at, first_name, last_name, email, phone, address1, address2, city, state, zip, insured,
        start_when, start_date, consent_version, consent_at, ip, utm_source, utm_campaign, utm_content, dnc, optout
        FROM ins_leads ORDER BY created_at DESC`).all();
      const cols = rows.length ? Object.keys(rows[0]) : ["created_at"];
      const out = [cols.join(",")].concat(rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))).join("\n");
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="smartratefind-leads-${new Date().toISOString().slice(0, 10)}.csv"` });
      res.end(out);
      return true;
    }
    return false;
  }

  return { handle };
}

/* Admin page. Every visitor-supplied value is inserted with textContent, never innerHTML. */
const ADMIN_LEADS_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="robots" content="noindex"/>
<title>Leads — Ferum AI</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#f4f4f2;color:#111;font:14px/1.5 "Helvetica Neue",Helvetica,Arial,sans-serif}
  header{display:flex;align-items:center;gap:16px;padding:14px 20px;background:#fff;border-bottom:1px solid #e3e3df}
  header h1{margin:0;font-size:14px;letter-spacing:.14em;text-transform:uppercase}
  header nav{margin-left:auto;display:flex;gap:16px}header a{color:#111;font-size:13px}
  main{max-width:1200px;margin:0 auto;padding:20px 16px 48px}
  .card{background:#fff;border:1px solid #e3e3df;padding:18px;margin-bottom:16px}
  h2{margin:0 0 12px;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#555;display:flex;align-items:center;gap:12px}
  h2 a{margin-left:auto;font-size:12px;letter-spacing:0;text-transform:none;color:#111;border:1px solid #111;padding:6px 12px;text-decoration:none}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:16px}
  .kpi{background:#fff;border:1px solid #e3e3df;padding:14px}.kpi b{display:block;font-size:26px;line-height:1.1}.kpi span{font-size:12px;color:#666}
  .tbl{width:100%;overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #eee;white-space:nowrap}
  th{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#777;font-weight:600}
  .tag{display:inline-block;padding:1px 7px;font-size:11px;border-radius:99px;background:#fbe9e5;color:#b4452b;margin-right:4px}
  .muted{color:#888}.hint{font-size:12px;color:#666;margin:-4px 0 12px}
</style></head><body>
<header><h1>Ferum AI · Leads</h1><nav><a href="/admin/clicks">Click-outs</a><a href="/admin">← Back to panel</a></nav></header>
<main>
  <div class="kpis" id="kpis"></div>
  <section class="card"><h2>Leads <a href="/api/admin/leads.csv">Download CSV</a></h2>
    <p class="hint" id="ret"></p><div class="tbl"><table id="leads"></table></div></section>
  <section class="card"><h2>Privacy &amp; Do Not Call requests</h2>
    <p class="hint">Opt-out and Do Not Call flags and deletions are applied automatically to matching leads. Reply to access requests within 45 days.</p>
    <div class="tbl"><table id="reqs"></table></div></section>
</main>
<script>
(function(){
  var $=function(id){return document.getElementById(id);};
  var WHEN={asap:"As soon as possible","2_weeks":"Within 2 weeks","30_days":"Within 30 days","1_3_months":"1–3 months",not_sure:"Not sure yet"};
  function cell(tr,t){var td=document.createElement("td");td.textContent=t==null?"":String(t);tr.appendChild(td);return td;}
  function table(el,heads,rows,fill){el.textContent="";var h=document.createElement("tr");heads.forEach(function(x){var th=document.createElement("th");th.textContent=x;h.appendChild(th);});el.appendChild(h);
    if(!rows.length){var tr=document.createElement("tr");var td=cell(tr,"Nothing yet");td.className="muted";td.colSpan=heads.length;el.appendChild(tr);return;}
    rows.forEach(function(r){var tr=document.createElement("tr");fill(tr,r);el.appendChild(tr);});}
  function kpi(l,v){var d=document.createElement("div");d.className="kpi";var b=document.createElement("b");b.textContent=v;var s=document.createElement("span");s.textContent=l;d.appendChild(b);d.appendChild(s);return d;}
  function render(d){
    var k=$("kpis");k.textContent="";k.appendChild(kpi("Leads today",d.counts.today));k.appendChild(kpi("Leads · 7 days",d.counts.d7));
    k.appendChild(kpi("Leads · 30 days",d.counts.d30));k.appendChild(kpi("All leads",d.counts.total));k.appendChild(kpi("Privacy requests",d.counts.requests));
    $("ret").textContent="Leads are deleted automatically after "+d.retentionDays+" days. Showing the latest 500.";
    table($("leads"),["Time","Name","Email","Phone","Address","State","ZIP","Insured","Starts","Source","Campaign","Flags"],d.leads,function(tr,r){
      cell(tr,new Date(r.created_at).toLocaleString());cell(tr,r.first_name+" "+r.last_name);cell(tr,r.email);cell(tr,r.phone);
      cell(tr,[r.address1,r.address2,r.city].filter(Boolean).join(", "));cell(tr,r.state);cell(tr,r.zip);cell(tr,r.insured||"—");
      cell(tr,(WHEN[r.start_when]||"—")+(r.start_date?" · "+r.start_date:""));cell(tr,r.utm_source||"—");cell(tr,r.utm_campaign||"—");
      var td=cell(tr,"");if(r.dnc){var a=document.createElement("span");a.className="tag";a.textContent="Do Not Call";td.appendChild(a);}
      if(r.optout){var b=document.createElement("span");b.className="tag";b.textContent="Opted out";td.appendChild(b);}});
    table($("reqs"),["Time","Requests","Last name","Email","Phone","Matched leads"],d.requests,function(tr,r){
      cell(tr,new Date(r.created_at).toLocaleString());cell(tr,r.types.replace("access","send my data").replace("optout","do not sell").replace("dnc","do not call"));
      cell(tr,r.last_name);cell(tr,r.email);cell(tr,r.phone);cell(tr,r.matched);});
  }
  function load(){fetch("/api/admin/leads",{credentials:"same-origin"}).then(function(r){if(r.status===401){location.href="/admin/login";return null;}return r.json();}).then(function(d){if(d)render(d);}).catch(function(){});}
  load();setInterval(load,30000);
})();
</script></body></html>`;
