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
import { withHeader } from "./panel-header.js";
import crypto from "node:crypto";
import { readCookie, sendCapiEvent } from "./capi.js";
import { sourceFor, backfillSources } from "./lead-source.js";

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
  // all industries (debt relief, vehicle protection, home improvement, insurance; credit cards until 2026-11-16)
  v2: "By checking this box and clicking \"See my offers\", I agree that SmartRateFind and the partners listed at "
    + "smartratefind.com/partners may contact me at the email address and phone number I provided, including by calls "
    + "and text messages that may use automated technology or prerecorded or artificial voice messages, about offers for "
    + "the products I asked about and related reminders. Consent is not a condition of any purchase. Message and data rates "
    + "may apply. I can opt out at any time by replying STOP, using the unsubscribe link in an email, or at "
    + "smartratefind.com/data-privacy. I also agree to the Terms of Use and Privacy Policy.",
  // /auto-insurance from 2026-11-21 (owner: no insurance wording anywhere on the site); v1 stays for older leads
  v3: "By checking this box and clicking \"See my rates\", I agree that SmartRateFind and the partners listed at "
    + "smartratefind.com/partners may contact me at the email address and phone number I provided, including by calls "
    + "and text messages that may use automated technology or prerecorded or artificial voice messages, about car rates "
    + "and related reminders. Consent is not a condition of any purchase. Message and data rates may apply. "
    + "I can opt out at any time by replying STOP, using the unsubscribe link in an email, or at smartratefind.com/data-privacy. "
    + "I also agree to the Terms of Use and Privacy Policy.",
};

// Per-industry qualifying questions: answer key -> allowed values (anything else is rejected).
export const QUESTIONS = {
  "debt-relief": { amount: ["under_10k", "10k_20k", "20k_50k", "over_50k"], type: ["credit_cards", "personal_loans", "medical", "other"] },
  "auto-warranty": { year: ["2020_plus", "2015_2019", "2010_2014", "older"], miles: ["under_50k", "50k_100k", "100k_150k", "over_150k"] },
  "home-improvement": { project: ["roofing", "windows", "siding", "other"], owner: ["yes", "no"] },
};
export const LEAD_VERTICALS = ["auto-insurance", ...Object.keys(QUESTIONS)];
/* What the car rates ad page (/compare-auto-insurance) saves with its partial form, besides the contact columns
   (owner, 2026-12-05: "you can enable storing data in the server", with the network's written OK): the visitor's own
   answers, answer key -> what a value must look like. Anything else is dropped. */
export const AUTO_ANSWERS = {
  age: /^(18-34|35-44|45-54|55-64|65\+)$/, car_year: /^(19|20)\d{2}$/, car_make: /^[\w .&'\/-]{1,40}$/, car_model: /^[\w .,&'()+\/-]{1,40}$/,
  cars: /^(1|2 or more)$/, provider: /^[\w .&'\/-]{1,40}$/, with_provider: /^[\w +-]{1,20}$/, own_home: /^(yes|no)$/, home_and_car: /^(yes|no)$/,
  birth_date: /^\d{2}-\d{2}-\d{4}$/, gender: /^(male|female)$/, married: /^(yes|no)$/, at_fault_3y: /^(yes|no)$/, dui_3y: /^(yes|no)$/,
  military: /^(yes|no)$/, finished: /^(all|on partner)$/,
};

// The industries this browser has completed the form for (cookie srf_ok, set on a successful lead).
export function completedVerticals(req) {
  return readCookie(req, "srf_ok").split(".").filter((v) => LEAD_VERTICALS.includes(v));
}
export function isOptedOut(req) { return optedOut(req); }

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

export function createLeads({ db, isAuthed, send, config }) {
  db.exec(`CREATE TABLE IF NOT EXISTS ins_leads (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, session_id TEXT, click_id TEXT,
    first_name TEXT, last_name TEXT, email TEXT, phone TEXT,
    address1 TEXT, address2 TEXT, city TEXT, state TEXT, zip TEXT, insured TEXT,
    start_when TEXT, start_date TEXT,
    consent_version TEXT, consent_text TEXT, consent_at TEXT, ip TEXT, ua TEXT, page TEXT,
    utm_source TEXT, utm_campaign TEXT, utm_content TEXT,
    dnc INTEGER DEFAULT 0, optout INTEGER DEFAULT 0)`);
  for (const col of ["vertical TEXT", "answers TEXT", "capi_status TEXT", "capi_error TEXT", "source TEXT"]) { try { db.exec("ALTER TABLE ins_leads ADD COLUMN " + col); } catch {} }
  db.exec("CREATE INDEX IF NOT EXISTS idx_insleads_at ON ins_leads(created_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_insleads_email ON ins_leads(email)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_insleads_phone ON ins_leads(phone)");
  // in-progress forms, saved step by step (no consent until the form is completed with the box ticked)
  db.exec(`CREATE TABLE IF NOT EXISTS ins_lead_drafts (
    draft_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, vertical TEXT, last_step TEXT,
    steps_done INTEGER DEFAULT 0, completed INTEGER DEFAULT 0, session_id TEXT, click_id TEXT,
    first_name TEXT, last_name TEXT, email TEXT, phone TEXT, address1 TEXT, address2 TEXT, city TEXT, state TEXT, zip TEXT,
    insured TEXT, start_when TEXT, answers TEXT, utm_source TEXT, utm_campaign TEXT, utm_content TEXT, ip TEXT, ua TEXT)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_insdrafts_upd ON ins_lead_drafts(updated_at)");
  try { db.exec("ALTER TABLE ins_lead_drafts ADD COLUMN source TEXT"); } catch {}   // whatsapp | meta | other (lead-source.js)
  // "finish your form" links (owner, 2026-12-07: "add a link in the back end so we can send the user the half filled link and
  // they could complete it later ... we will send it via email"): a random token per draft, valid 14 days
  for (const col of ["resume_token TEXT", "resume_exp TEXT"]) { try { db.exec("ALTER TABLE ins_lead_drafts ADD COLUMN " + col); } catch {} }
  db.exec("CREATE INDEX IF NOT EXISTS idx_insdrafts_resume ON ins_lead_drafts(resume_token)");
  db.exec(`CREATE TABLE IF NOT EXISTS ins_privacy_requests (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, types TEXT, last_name TEXT, email TEXT, phone TEXT,
    matched INTEGER DEFAULT 0, ip TEXT, ua TEXT, status TEXT DEFAULT 'received')`);

  const qLead = db.prepare(`INSERT INTO ins_leads (id, created_at, session_id, click_id, first_name, last_name, email, phone,
    address1, address2, city, state, zip, insured, start_when, start_date, consent_version, consent_text, consent_at,
    ip, ua, page, utm_source, utm_campaign, utm_content, vertical, answers)
    VALUES (:id, :created_at, :session_id, :click_id, :first_name, :last_name, :email, :phone, :address1, :address2,
    :city, :state, :zip, :insured, :start_when, :start_date, :consent_version, :consent_text, :consent_at,
    :ip, :ua, :page, :utm_source, :utm_campaign, :utm_content, :vertical, :answers)`);
  const qReq = db.prepare(`INSERT INTO ins_privacy_requests (id, created_at, types, last_name, email, phone, matched, ip, ua)
    VALUES (:id, :created_at, :types, :last_name, :email, :phone, :matched, :ip, :ua)`);

  // retention: drop ins_leads older than RETENTION_DAYS, once at start and then daily
  function purge() {
    try {
      const cut = new Date(Date.now() - RETENTION_DAYS * 86400000).toISOString();
      const r = db.prepare("DELETE FROM ins_leads WHERE created_at < ?").run(cut);
      db.prepare("DELETE FROM ins_lead_drafts WHERE updated_at < ?").run(cut);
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
    return db.prepare(`SELECT created_at, vertical, answers, first_name, last_name, email, phone, address1, address2, city, state, zip, insured,
      start_when, start_date, consent_version, utm_source, utm_campaign, utm_content, dnc, optout, source
      FROM ins_leads ORDER BY created_at DESC LIMIT 500`).all();
  }
  /* The person's IPv4 and IPv6, as the Deep Ledger shows them (owner, 2026-12-12: "i want the ip of every user like its shown
     in deep ledger here as well"): visits.ip_v4 / ip_v6 come from /api/ip-pair on the ad pages; older visits fall back to the
     one address they reached us from (the visit, else their tap). Admin only; nothing here goes to a partner. */
  function addIps(rows) {
    let qv = null, qc = null;
    try { qv = db.prepare("SELECT ip, ip_v4, ip_v6, ip_type, isp, ip_org FROM visits WHERE session_id = ?"); } catch { return rows; }
    try { qc = db.prepare("SELECT ip FROM ins_offer_clicks WHERE click_id = ? AND COALESCE(ip, '') <> '' LIMIT 1"); } catch {}
    for (const r of rows) {
      let v = {};
      try { if (r.session_id) v = qv.get(r.session_id) || {}; } catch {}
      let ip = String(v.ip || "");
      try { if (!ip && qc && r.click_id) ip = String((qc.get(r.click_id) || {}).ip || ""); } catch {}
      r.ip = ip;
      r.ipv4 = v.ip_v4 || (/^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : "");
      r.ipv6 = v.ip_v6 || (ip.includes(":") ? ip : "");
      r.ip_type = v.ip_type || "";
      r.isp = [v.isp, v.ip_org].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(" · ");
    }
    return rows;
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

  /* A saved draft back in the shape the form pages keep their answers in (sessionStorage "srf_fl"), so a "finish your form"
     link opens the page at the first question still open. Built from the saved columns, so older drafts work too. */
  const RESUME_PAGES = ["/compare-auto-insurance-form", "/compare-auto-insurance-cheap"];
  const SINCE_V = { "under 1 year": "6", "1-2 years": "24", "2-3 years": "36", "3-5 years": "60", "5+ years": "72" };
  function resumeState(r) {
    let a = {}; try { a = JSON.parse(r.answers || "{}") || {}; } catch {}
    const S = { dr: r.draft_id, age: AUTO_ANSWERS.age.test(a.age || "") ? a.age : "35-44" };
    if (a.car_year) S.year = Number(a.car_year);
    if (a.car_make) { S.make = a.car_make; S.makeT = a.car_make; }
    if (a.car_model) S.model = a.car_model;
    if (a.cars) S.cars = a.cars === "1" ? "1" : "2";
    if (r.insured === "no") { S.plan = "no"; S.prov = ""; S.provT = ""; }
    else if (a.provider) { S.plan = "yes"; S.provT = a.provider; S.prov = a.provider === "AAA" ? "AAA Insurance Co." : a.provider;
      if (SINCE_V[a.with_provider]) S.since = SINCE_V[a.with_provider]; }
    if (a.own_home) { S.home = a.own_home; if (a.own_home === "yes" && a.home_and_car) S.bundle = a.home_and_car; }
    if (a.birth_date) { S.dob = a.birth_date; const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(a.birth_date); if (m) { S.dobM = m[1]; S.dobD = m[2]; S.dobY = m[3]; } }
    const qk = { gender: a.gender, married: a.married, fault: a.at_fault_3y, dui: a.dui_3y, military: a.military };
    for (const [k, v] of Object.entries(qk)) if (v) S[k] = v;
    if (Object.values(qk).every(Boolean)) S.quick = "1";
    if (r.first_name) S.first = r.first_name; if (r.last_name) S.last = r.last_name;
    if (r.email) { S.email = r.email; S.emailT = r.email; }
    if (r.phone) { const d = String(r.phone).replace(/\D/g, "").replace(/^1(?=\d{10}$)/, ""); S.phone = d;
      S.phoneT = d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d; }
    if (S.first && S.email) S.hello = "1";   // the first-name-and-email screen (2026-12-08)
    if (S.first && S.last && S.email && S.phone) { S.name = "1"; S.contact = "1"; }
    if (r.zip) S.zip = r.zip;
    if (r.address1 && r.zip) { S.street = r.address1; S.city = r.city || ""; S.state = r.state || ""; S.addr = "1"; }
    return S;
  }
  function resumePage(r) {
    let lp = "";
    try { if (r.click_id) lp = (db.prepare("SELECT landing FROM ins_offer_clicks WHERE click_id = ? LIMIT 1").get(r.click_id) || {}).landing || ""; } catch {}
    try { if (!lp && r.session_id) lp = (db.prepare("SELECT page FROM visits WHERE session_id = ? LIMIT 1").get(r.session_id) || {}).page || ""; } catch {}
    lp = String(lp).split("?")[0];
    return RESUME_PAGES.includes(lp) ? lp : RESUME_PAGES[0];
  }

  async function handle(req, res, method, url, ip) {
    const path = url.split("?")[0];

    // the visitor's side of a "finish your form" link: token in the body (it rides after "#" in the link, so it never reaches logs or pixels)
    if (method === "POST" && path === "/api/leads/resume") {
      if (optedOut(req)) { send(res, 403, { ok: false }); return true; }
      if (limited("r:" + ip, 30)) { send(res, 429, { ok: false }); return true; }
      const b = await readSmall(req);
      const tok = b && /^[A-Za-z0-9_-]{20,40}$/.test(b.r || "") ? b.r : "";
      const r = tok ? db.prepare("SELECT * FROM ins_lead_drafts WHERE resume_token = ?").get(tok) : null;
      if (!r || !(Date.parse(r.resume_exp) > Date.now())) { send(res, 404, { ok: false }, { "Cache-Control": "no-store" }); return true; }
      send(res, 200, { ok: true, state: resumeState(r) }, { "Cache-Control": "no-store" });
      return true;
    }
    // admin: make (or reuse) the link for one draft
    if (method === "POST" && path === "/api/admin/leads/resume-link") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      const host = String(req.headers.host || "smartratefind.com"), o = req.headers.origin;
      const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host), base = (local ? "http://" : "https://") + host;
      if (o && o !== base) { send(res, 403, { error: "bad_origin" }); return true; }
      const b = await readSmall(req);
      const id = b && /^dr_[A-Za-z0-9_-]{8,40}$/.test(b.draft_id || "") ? b.draft_id : "";
      const r = id ? db.prepare("SELECT draft_id, click_id, session_id, resume_token, resume_exp FROM ins_lead_drafts WHERE draft_id = ?").get(id) : null;
      if (!r) { send(res, 404, { error: "not_found" }); return true; }
      let tok = r.resume_token, exp = r.resume_exp;
      if (!tok || !(Date.parse(exp) > Date.now() + 86400000)) {   // keep a link already sent working; a fresh one when it has under a day left
        tok = crypto.randomBytes(18).toString("base64url"); exp = new Date(Date.now() + 14 * 86400000).toISOString();
        db.prepare("UPDATE ins_lead_drafts SET resume_token = ?, resume_exp = ? WHERE draft_id = ?").run(tok, exp, id);
      }
      /* the person's own first ad click rides along (owner, 2026-12-07: "I want the link with all the details ... so that when the
         same user clicks and buys from here it gets attributed to Meta and Meta can train better"): utm_* and fbclid from their
         first ad visit, in the order Meta writes them. No ad visit on record: plain email tags. */
      let ad = null;
      try { if (r.session_id) ad = db.prepare(`SELECT utm_medium, utm_source, utm_content, utm_term, utm_campaign, fbclid FROM touchpoints
        WHERE session_id = ? AND COALESCE(fbclid, '') <> '' ORDER BY occurred_at LIMIT 1`).get(r.session_id); } catch {}
      try { if (!ad && r.session_id) ad = db.prepare(`SELECT utm_medium, utm_source, utm_content, utm_term, utm_campaign, fbclid FROM visits
        WHERE session_id = ? AND COALESCE(fbclid, '') <> '' LIMIT 1`).get(r.session_id); } catch {}
      const qs = new URLSearchParams();
      if (ad && /^[\w-]{8,500}$/.test(ad.fbclid || "")) {
        for (const k of ["utm_medium", "utm_source", "utm_content", "utm_term", "utm_campaign"]) { const v = String(ad[k] || ""); if (v && /^[\w .:|+-]{1,200}$/.test(v)) qs.set(k, v); }
        qs.set("fbclid", ad.fbclid);
      } else { qs.set("utm_source", "email"); qs.set("utm_medium", "finish_link"); }
      send(res, 200, { ok: true, url: base + resumePage(r) + "?" + qs.toString() + "#r=" + tok, exp, ad: !!(ad && ad.fbclid) }, { "Cache-Control": "no-store" });
      return true;
    }

    if (method === "POST" && path === "/api/leads/progress") {
      if (optedOut(req)) { send(res, 204, ""); return true; }
      if (limited("d:" + ip, 120)) { send(res, 429, { ok: false }); return true; }
      const b = await readSmall(req);
      const id = b && /^dr_[A-Za-z0-9_-]{8,40}$/.test(b.draft_id || "") ? b.draft_id : "";
      if (!id) { send(res, 400, { ok: false }); return true; }
      const vertical = LEAD_VERTICALS.includes(b.vertical) ? b.vertical : "auto-insurance";
      const now = new Date().toISOString(), f = b.fields || {};
      const answers = {};
      if (QUESTIONS[vertical]) for (const [k, allowed] of Object.entries(QUESTIONS[vertical])) if (allowed.includes(f.answers && f.answers[k])) answers[k] = f.answers[k];
      if (vertical === "auto-insurance" && f.answers && typeof f.answers === "object")
        for (const [k, re] of Object.entries(AUTO_ANSWERS)) { const v = clip(f.answers[k], 40); if (v && re.test(v)) answers[k] = v; }
      const row = {
        draft_id: id, now, vertical, last_step: clip(b.step, 30), steps_done: Math.max(0, Math.min(20, parseInt(b.steps_done, 10) || 0)),
        session_id: clip(b.sid, 80), click_id: clip(b.cid, 80),
        first_name: clip(f.first_name, 60), last_name: clip(f.last_name, 60), email: clip(f.email, 254).toLowerCase(),
        phone: usPhone(f.phone) || digits(f.phone).slice(0, 15), address1: clip(f.address1, 120), address2: clip(f.address2, 60),
        city: clip(f.city, 80), state: clip(f.state, 2).toUpperCase(), zip: digits(f.zip).slice(0, 5),
        insured: /^(yes|no)$/.test(f.insured) ? f.insured : "", start_when: START_CHOICES.includes(f.start_when) ? f.start_when : "",
        answers: JSON.stringify(answers), utm_source: clip(b.utm_source, 120), utm_campaign: clip(b.utm_campaign, 200),
        utm_content: clip(b.utm_content, 200), ip: clip(ip, 64), ua: clip(req.headers["user-agent"], 300),
      };
      row.source = sourceFor(db, { utm_source: row.utm_source, session_id: row.session_id, page: req.headers.referer, fbc: readCookie(req, "_fbc") });
      try {
        db.prepare(`INSERT INTO ins_lead_drafts (draft_id, created_at, updated_at, vertical, last_step, steps_done, session_id, click_id,
          first_name, last_name, email, phone, address1, address2, city, state, zip, insured, start_when, answers, utm_source, utm_campaign, utm_content, ip, ua, source)
          VALUES (:draft_id, :now, :now, :vertical, :last_step, :steps_done, :session_id, :click_id, :first_name, :last_name, :email, :phone,
          :address1, :address2, :city, :state, :zip, :insured, :start_when, :answers, :utm_source, :utm_campaign, :utm_content, :ip, :ua, :source)
          ON CONFLICT(draft_id) DO UPDATE SET updated_at=:now, last_step=:last_step, click_id=COALESCE(NULLIF(:click_id,''), click_id),
            steps_done=MAX(steps_done, :steps_done),
            first_name=COALESCE(NULLIF(:first_name,''), first_name), last_name=COALESCE(NULLIF(:last_name,''), last_name),
            email=COALESCE(NULLIF(:email,''), email), phone=COALESCE(NULLIF(:phone,''), phone),
            address1=COALESCE(NULLIF(:address1,''), address1), address2=COALESCE(NULLIF(:address2,''), address2),
            city=COALESCE(NULLIF(:city,''), city), state=COALESCE(NULLIF(:state,''), state), zip=COALESCE(NULLIF(:zip,''), zip),
            insured=COALESCE(NULLIF(:insured,''), insured), start_when=COALESCE(NULLIF(:start_when,''), start_when),
            answers=CASE WHEN :answers='{}' THEN answers ELSE :answers END`).run(row);
      } catch (e) { console.error("[leads] draft save failed:", e.message); }
      send(res, 200, { ok: true }, { "Cache-Control": "no-store" });
      return true;
    }

    if (method === "POST" && path === "/api/leads") {
      if (optedOut(req)) { send(res, 403, { ok: false, error: "opted_out" }); return true; }
      if (limited("l:" + ip, 8)) { send(res, 429, { ok: false, error: "Too many attempts. Please try again later." }); return true; }
      const b = await readSmall(req);
      if (!b) { send(res, 400, { ok: false, error: "bad_request" }); return true; }
      const errs = {};
      const first = clip(b.first_name, 60), last = clip(b.last_name, 60);
      const email = clip(b.email, 254).toLowerCase(), phone = usPhone(b.phone);
      const zip = digits(b.zip).slice(0, 5), version = String(b.consent_version || "");
      const vertical = LEAD_VERTICALS.includes(b.vertical) ? b.vertical : "auto-insurance";
      const answers = {};
      if (QUESTIONS[vertical]) for (const [k, allowed] of Object.entries(QUESTIONS[vertical])) {
        const v = b.answers && b.answers[k];
        if (allowed.includes(v)) answers[k] = v; else errs[k] = "required";
      }
      if (!first) errs.first_name = "required";
      if (!last) errs.last_name = "required";
      if (!EMAIL_RE.test(email)) errs.email = "invalid";
      if (!phone) errs.phone = "invalid";
      if (vertical === "auto-insurance" && !clip(b.address1)) errs.address1 = "required";
      if (vertical === "auto-insurance" && !clip(b.city)) errs.city = "required";
      if (!/^\d{5}$/.test(zip)) errs.zip = "invalid";
      if (b.consent !== true || !CONSENT[version]) errs.consent = "required";
      if (Object.keys(errs).length) { send(res, 400, { ok: false, errors: errs }); return true; }
      const now = new Date().toISOString();
      const leadId = "ld_" + crypto.randomBytes(9).toString("base64url");
      try {
        qLead.run({
          id: leadId, created_at: now,
          session_id: clip(b.sid, 80), click_id: clip(b.cid, 80),
          first_name: first, last_name: last, email, phone,
          address1: clip(b.address1, 120), address2: clip(b.address2, 60), city: clip(b.city, 80),
          state: clip(b.state, 2).toUpperCase(), zip, insured: /^(yes|no)$/.test(b.insured) ? b.insured : "",
          start_when: START_CHOICES.includes(b.start_when) ? b.start_when : "",
          start_date: /^\d{4}-\d{2}-\d{2}$/.test(b.start_date || "") ? b.start_date : "",
          consent_version: version, consent_text: CONSENT[version], consent_at: now,
          ip: clip(ip, 64), ua: clip(req.headers["user-agent"], 300), page: clip(req.headers.referer, 300),
          utm_source: clip(b.utm_source, 120), utm_campaign: clip(b.utm_campaign, 200), utm_content: clip(b.utm_content, 200),
          vertical, answers: JSON.stringify(answers),
        });
        db.prepare("UPDATE ins_leads SET source = ? WHERE id = ?").run(sourceFor(db, { utm_source: b.utm_source, session_id: clip(b.sid, 80),
          page: req.headers.referer, fbc: readCookie(req, "_fbc") }), leadId);
        if (/^dr_[A-Za-z0-9_-]{8,40}$/.test(b.draft_id || "")) db.prepare("UPDATE ins_lead_drafts SET completed = 1, updated_at = ? WHERE draft_id = ?").run(now, b.draft_id);
      } catch (e) { console.error("[leads] insert failed:", e.message); send(res, 500, { ok: false }); return true; }
      // remember (in this browser) which industries' forms are done, so their offer pages open
      const done = Array.from(new Set(completedVerticals(req).concat(vertical))).join(".");
      const secure = (req.headers["x-forwarded-proto"] || "").includes("https") ? "; Secure" : "";
      /* Server-side SubmitApplication (Meta Conversions API; was "Lead" until 2026-11-20, now reserved for the partner conversion from Spunkstats), sent only now that the lead is SAVED. Same event id as the
         browser's Lead ("lead_" + lead id, see fbLeadComplete in the quote pages), so Meta counts it once.
         A no-op until META_CAPI_TOKEN is set; opted-out visitors never reach here (403 above). */
      if (config) {
        let fbc = readCookie(req, "_fbc");
        const fbclid = (() => { try { return new URL(String(req.headers.referer || "")).searchParams.get("fbclid") || ""; } catch { return ""; } })();
        if (!fbc && fbclid) fbc = "fb.1." + Date.now() + "." + fbclid;
        sendCapiEvent({ config, eventName: "SubmitApplication", eventId: "lead_" + leadId, eventSourceUrl: clip(req.headers.referer, 300) || undefined,
          user: { email, phone, firstName: first, lastName: last, city: clip(b.city, 80), state: clip(b.state, 2), zip, country: "us",
            ip, userAgent: req.headers["user-agent"], fbp: readCookie(req, "_fbp"), fbc, sessionId: clip(b.sid, 80) },
          custom: { content_name: vertical === "auto-insurance" ? "Auto Insurance Quote" : vertical + "_form", content_category: vertical } })
          // remember what Meta said, so the admin home can show how many forms reached Meta server-side
          .then((r) => {
            const st = r && r.ok ? "sent" : r && r.skipped ? "skipped" : "failed";
            const err = st === "failed" ? String((r && r.error) || "unknown").slice(0, 300) : null;
            try { db.prepare("UPDATE ins_leads SET capi_status = ?, capi_error = ? WHERE id = ?").run(st, err, leadId); } catch {}
          }).catch(() => {});
      }
      send(res, 200, { ok: true, lead_id: leadId }, { "Cache-Control": "no-store",
        "Set-Cookie": `srf_ok=${done}; Max-Age=2592000; Path=/; SameSite=Lax; HttpOnly${secure}` });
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
          if (types.includes("delete") || types.includes("optout") || types.includes("dnc")) db.prepare(`DELETE FROM ins_lead_drafts WHERE ${w}`).run(...args);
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
      res.end(ADMIN_LEADS_PAGE);
      return true;
    }
    if (method === "GET" && path === "/api/admin/leads") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      backfillSources(db, "ins_leads", "id", ["utm_source", "session_id", "page"]);
      backfillSources(db, "ins_lead_drafts", "draft_id", ["utm_source", "session_id"]);
      try { backfillSources(db, "ins_offer_clicks", "id", ["utm_source", "session_id", "detail"]); } catch {}
      const requests = db.prepare("SELECT created_at, types, last_name, email, phone, matched, status FROM ins_privacy_requests ORDER BY created_at DESC LIMIT 200").all();
      const DRAFT_COLS = `draft_id, created_at, updated_at, vertical, last_step, steps_done, first_name, last_name, email, phone,
        address1, city, state, zip, insured, start_when, answers, utm_source, utm_campaign, source, session_id, click_id`;
      // sale: what the partner paid for this person's tap (their click id), null when it has not become a sale
      let drafts;
      try { drafts = db.prepare(`SELECT ${DRAFT_COLS}, (SELECT c.payout FROM ins_conversions c WHERE c.click_id = ins_lead_drafts.click_id
        AND COALESCE(ins_lead_drafts.click_id, '') <> '' AND COALESCE(c.status, '') <> 'rejected' LIMIT 1) sale
        FROM ins_lead_drafts WHERE completed = 0 ORDER BY updated_at DESC LIMIT 500`).all(); }
      catch { drafts = db.prepare(`SELECT ${DRAFT_COLS} FROM ins_lead_drafts WHERE completed = 0 ORDER BY updated_at DESC LIMIT 500`).all(); }
      addIps(drafts);
      const since30 = new Date(Date.now() - 30 * 86400000).toISOString();
      const funnel = db.prepare(`SELECT vertical, COUNT(*) started, SUM(completed) completed,
        SUM(email <> '') with_email, SUM(phone <> '') with_phone FROM ins_lead_drafts WHERE created_at >= ? GROUP BY vertical`).all(since30);
      let clicks = [], clicksBy = [];
      try {
        clicks = db.prepare(`SELECT created_at, vertical, offer_id, utm_source, utm_campaign, detail, source FROM ins_offer_clicks ORDER BY created_at DESC LIMIT 200`).all();
        clicksBy = db.prepare(`SELECT vertical, offer_id, COUNT(*) clicks FROM ins_offer_clicks WHERE created_at >= ? GROUP BY vertical, offer_id ORDER BY clicks DESC`).all(since30);
      } catch {}
      // where leads come from (WhatsApp vs Meta ads vs other), last 30 days
      const by = (sql) => { const o = { whatsapp: 0, meta: 0, other: 0 }; try { for (const r of db.prepare(sql).all(since30)) o[r.source in o ? r.source : "other"] += r.n; } catch {} return o; };
      const sources = {
        leads: by("SELECT COALESCE(source,'other') source, COUNT(*) n FROM ins_leads WHERE created_at >= ? GROUP BY 1"),
        drafts: by("SELECT COALESCE(source,'other') source, COUNT(*) n FROM ins_lead_drafts WHERE completed = 0 AND created_at >= ? GROUP BY 1"),
        clicks: by("SELECT COALESCE(source,'other') source, COUNT(*) n FROM ins_offer_clicks WHERE created_at >= ? GROUP BY 1"),
      };
      send(res, 200, { counts: counts(), leads: leadsList(), drafts, funnel, clicks, clicksBy, requests, sources, retentionDays: RETENTION_DAYS }, { "Cache-Control": "no-store" });
      return true;
    }
    if (method === "GET" && path === "/api/admin/drafts.csv") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      const rows = db.prepare(`SELECT created_at, updated_at, vertical, last_step, steps_done, completed, first_name, last_name, email, phone,
        address1, address2, city, state, zip, insured, start_when, answers, source, utm_source, utm_campaign, utm_content, session_id, click_id
        FROM ins_lead_drafts ORDER BY updated_at DESC`).all();
      addIps(rows);
      for (const r of rows) { delete r.session_id; delete r.click_id; delete r.ip_type; delete r.isp; }
      const cols = rows.length ? Object.keys(rows[0]) : ["created_at"];
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="smartratefind-partial-forms-${new Date().toISOString().slice(0, 10)}.csv"` });
      res.end([cols.join(",")].concat(rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))).join("\n"));
      return true;
    }
    if (method === "GET" && path === "/api/admin/leads.csv") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      const rows = db.prepare(`SELECT created_at, vertical, answers, first_name, last_name, email, phone, address1, address2, city, state, zip, insured,
        start_when, start_date, consent_version, consent_at, ip, source, utm_source, utm_campaign, utm_content, dnc, optout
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

/* Admin page (redesigned 2026-12-05, owner: "make the lead page look proper it looks clumsy"): the people first, one row each
   (who, contact, address, car, what happened), every answer behind a click, search and filters; the older tables folded
   away below. Same look as the panel header. Every visitor-supplied value is inserted with textContent, never innerHTML. */
const ADMIN_LEADS_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="robots" content="noindex"/>
<title>Leads — Ferum AI</title>
<style>
  /* Same language as the panel header: Inter, soft grey lines, rounded cards, black pills. */
  :root{--ink:#0c0c0d;--mut:#6b6b76;--faint:#9a9aa3;--line:#ebebee;--bg:#f6f6f7;--card:#fff;--soft:#f1f1f3;
    --ok:#127a3b;--okbg:#e6f6ec;--info:#1c4fbf;--infobg:#e8eefc;--warn:#8a5a00;--warnbg:#fdf3df;--bad:#b4321f;--badbg:#fbe9e5}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 "Inter",-apple-system,BlinkMacSystemFont,"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif;letter-spacing:-.006em;-webkit-font-smoothing:antialiased}
  main{max-width:1480px;margin:0 auto;padding:28px 24px 64px}
  a{color:inherit}
  button{font:inherit;color:inherit}

  .head{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;flex-wrap:wrap;margin-bottom:20px}
  .head h1{margin:0;font-size:26px;font-weight:800;letter-spacing:-.02em;line-height:1.15}
  .head p{margin:6px 0 0;color:var(--mut);max-width:720px}
  .head p b{color:var(--ink);font-weight:600}
  .acts{display:flex;gap:8px;flex-wrap:wrap}
  .btn{display:inline-flex;align-items:center;gap:8px;height:40px;padding:0 16px;border-radius:11px;border:1px solid var(--line);background:#fff;font-weight:600;font-size:13.5px;text-decoration:none;cursor:pointer;box-shadow:0 1px 2px rgba(16,24,40,.05)}
  .btn:hover{border-color:#d6d6db}
  .btn.dark{background:var(--ink);border-color:var(--ink);color:#fff}
  .btn svg{width:16px;height:16px}

  .kpis{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;margin-bottom:18px}
  .kpi{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px;box-shadow:0 1px 2px rgba(16,24,40,.03)}
  .kpi b{display:block;font-size:28px;font-weight:800;letter-spacing:-.02em;line-height:1.1;font-variant-numeric:tabular-nums}
  .kpi span{display:block;margin-top:4px;font-size:12.5px;color:var(--mut)}
  .kpi.hl{background:var(--ink);border-color:var(--ink);color:#fff}.kpi.hl span{color:#c9c9d1}

  .panel{background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:0 1px 2px rgba(16,24,40,.03);overflow:hidden}
  .bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:14px 16px;border-bottom:1px solid var(--line)}
  .search{position:relative;flex:1 1 260px;max-width:380px}
  .search svg{position:absolute;left:12px;top:50%;width:16px;height:16px;margin-top:-8px;color:var(--faint)}
  .search input{width:100%;height:40px;padding:0 12px 0 36px;border:1px solid var(--line);border-radius:11px;background:var(--bg);font:inherit;outline:none}
  .search input:focus{border-color:var(--ink);background:#fff}
  .seg{display:inline-flex;gap:3px;padding:4px;border-radius:12px;background:var(--soft);border:1px solid var(--line)}
  .seg button{height:32px;padding:0 12px;border:0;border-radius:8px;background:transparent;font-weight:600;font-size:13px;color:#52525b;cursor:pointer;white-space:nowrap}
  .seg button:hover{background:#fff;color:var(--ink)}
  .seg button.on{background:var(--ink);color:#fff}
  .seg button i{font-style:normal;opacity:.6;margin-left:5px;font-variant-numeric:tabular-nums}
  .count{margin-left:auto;font-size:12.5px;color:var(--mut);white-space:nowrap}

  .cols,.row{display:grid;grid-template-columns:minmax(210px,1.25fr) minmax(210px,1.25fr) minmax(190px,1.3fr) minmax(150px,1fr) minmax(190px,auto) 36px;gap:16px;align-items:center}
  .cols{padding:10px 18px;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--faint);border-bottom:1px solid var(--line);background:#fcfcfd}
  .person{border-bottom:1px solid var(--line)}
  .person:last-child{border-bottom:0}
  .row{padding:14px 18px;cursor:pointer}
  .row:hover{background:#fafafb}
  .who{display:flex;align-items:center;gap:12px;min-width:0}
  .av{flex:none;width:38px;height:38px;border-radius:50%;display:grid;place-items:center;background:var(--soft);font-weight:700;font-size:13px;color:#52525b}
  .av.full{background:var(--okbg);color:var(--ok)}
  .who b{display:block;font-weight:650;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .who b.none{color:var(--faint);font-weight:500}
  .who small,.cell small{display:block;font-size:12.5px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .cell{min-width:0}
  .cell div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .cell a{text-decoration:none}.cell a:hover{text-decoration:underline}
  .dash{color:#c4c4cb}
  .st{display:flex;flex-direction:column;align-items:flex-start;gap:6px}
  .chip{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:99px;font-size:12px;font-weight:650;white-space:nowrap;background:var(--soft);color:#52525b}
  .chip::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.9}
  .chip.ok{background:var(--okbg);color:var(--ok)}.chip.info{background:var(--infobg);color:var(--info)}.chip.warn{background:var(--warnbg);color:var(--warn)}
  .chip.sale{background:var(--ink);color:#fff}.chip.plain::before{display:none}
  .prog{width:120px;height:4px;border-radius:99px;background:var(--soft);overflow:hidden}
  .prog i{display:block;height:100%;border-radius:99px;background:var(--ink)}
  .tog{width:32px;height:32px;border-radius:9px;border:1px solid var(--line);background:#fff;display:grid;place-items:center;cursor:pointer}
  .tog svg{width:14px;height:14px;transition:transform .15s}
  .person.open .tog svg{transform:rotate(180deg)}
  .more{display:none;padding:4px 18px 18px 68px}
  .person.open .more{display:block}
  .person.open .row{background:#fafafb}
  .resume{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-top:10px}
  .resume .rbtn{font:inherit;font-weight:700;font-size:14px;padding:9px 14px;border-radius:10px;border:1px solid #1E7A47;background:#1E9E5A;color:#fff;cursor:pointer}
  .resume .rbtn:disabled{opacity:.6;cursor:default}
  .resume .rurl{flex:1 1 320px;min-width:0;font:13px ui-monospace,Menlo,monospace;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:#fff}
  .resume .rnote{flex:1 0 100%;color:#667085;font-size:12.5px}
  .facts{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px 18px;padding:16px 18px;border-radius:12px;background:var(--bg);border:1px solid var(--line)}
  .facts dt{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--faint)}
  .facts dd{margin:2px 0 0;font-weight:600;overflow-wrap:anywhere}
  .facts dd.ip{display:flex;align-items:flex-start;gap:6px;font:600 13px ui-monospace,Menlo,monospace}
  .facts dd.ip span{min-width:0;overflow-wrap:anywhere}
  .facts .cp{flex:none;font:600 11px Inter,system-ui,sans-serif;padding:1px 7px;border-radius:6px;border:1px solid var(--line);background:#fff;color:var(--ink);cursor:pointer}
  .empty{padding:44px 18px;text-align:center;color:var(--mut)}
  .empty b{display:block;font-size:16px;color:var(--ink);margin-bottom:4px}

  details.sec{margin-top:14px;background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:0 1px 2px rgba(16,24,40,.03);overflow:hidden}
  details.sec>summary{list-style:none;display:flex;align-items:center;gap:10px;padding:15px 18px;cursor:pointer;font-weight:650}
  details.sec>summary::-webkit-details-marker{display:none}
  details.sec>summary .n{font-size:12px;font-weight:650;color:var(--mut);background:var(--soft);border-radius:99px;padding:2px 9px}
  details.sec>summary .sp{margin-left:auto;display:flex;align-items:center;gap:10px;color:var(--faint);font-weight:500;font-size:12.5px}
  details.sec>summary svg{width:14px;height:14px;transition:transform .15s}
  details.sec[open]>summary svg{transform:rotate(180deg)}
  details.sec[open]>summary{border-bottom:1px solid var(--line)}
  .inner{padding:14px 18px 18px}
  .hint{margin:0 0 12px;font-size:12.5px;color:var(--mut)}
  .tbl{width:100%;overflow:auto;max-height:520px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);white-space:nowrap;vertical-align:top}
  th{position:sticky;top:0;background:#fff;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--faint)}
  td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
  td.wrap{white-space:normal;min-width:260px;color:var(--mut)}
  .muted{color:var(--faint)}
  .tag{display:inline-block;padding:2px 9px;font-size:11.5px;font-weight:650;border-radius:99px;background:var(--soft);color:#52525b;margin-right:4px}
  .tag.ok{background:var(--okbg);color:var(--ok)}.tag.bad{background:var(--badbg);color:var(--bad)}
  .two{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:18px}

  @media (max-width:1180px){ .kpis{grid-template-columns:repeat(3,1fr)}
    .cols{display:none}
    .row{grid-template-columns:1fr 36px;gap:10px 12px}
    .row>.who{grid-column:1} .row>.tog{grid-column:2;grid-row:1}
    .row>.cell,.row>.st{grid-column:1/-1;padding-left:50px}
    .st{flex-direction:row;flex-wrap:wrap;align-items:center}
    .more{padding-left:18px} }
  @media (max-width:640px){ main{padding:18px 14px 48px} .kpis{grid-template-columns:repeat(2,1fr)} .count{margin-left:0} .two{grid-template-columns:1fr} }
</style></head><body>
<!--FERUM_HEADER-->
<main>
  <div class="head">
    <div>
      <h1>Leads</h1>
      <p>Everyone who started the form on the car rates page, saved as they fill it in. <b>Email follow-up only</b>: these people have not agreed to calls or texts.</p>
    </div>
    <div class="acts">
      <a class="btn dark" href="/api/admin/drafts.csv"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 11l5 5 5-5M5 20h14"/></svg>Download CSV</a>
    </div>
  </div>

  <div class="kpis" id="kpis"></div>

  <section class="panel" aria-label="People">
    <div class="bar">
      <label class="search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>
        <input id="q" type="search" placeholder="Search name, email, phone, city, ZIP or IP" autocomplete="off"></label>
      <div class="seg" id="fStatus" role="group" aria-label="Status"></div>
      <div class="seg" id="fSource" role="group" aria-label="Came from"></div>
      <span class="count" id="count"></span>
    </div>
    <div class="cols"><span>Person</span><span>Contact</span><span>Address</span><span>Car</span><span>Status</span><span></span></div>
    <div id="people"></div>
  </section>

  <details class="sec" id="secLeads"><summary>Completed leads with consent <span class="n" id="nLeads">0</span><span class="sp"><span id="ret"></span><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span></summary>
    <div class="inner"><p class="hint">People who finished one of the site's own forms and ticked its consent box. <a href="/api/admin/leads.csv">Download CSV</a></p><div class="tbl"><table id="leads"></table></div></div></details>

  <details class="sec"><summary>Where people come from and how far they get <span class="sp">last 30 days<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span></summary>
    <div class="inner"><div class="two">
      <div><p class="hint">Meta ads: clicked a Facebook or Instagram ad. WhatsApp: came from a WhatsApp chat link. Other: everything else.</p><div class="tbl"><table id="srcTbl"></table></div></div>
      <div><p class="hint">Forms started, and how many gave an email or a phone number.</p><div class="tbl"><table id="funnel"></table></div></div>
    </div></div></details>

  <details class="sec"><summary>Partner clicks <span class="n" id="nClicks">0</span><span class="sp">latest 200<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span></summary>
    <div class="inner"><div class="two">
      <div><p class="hint">Clicks by partner, last 30 days.</p><div class="tbl"><table id="clicksBy"></table></div></div>
      <div><p class="hint">Latest clicks.</p><div class="tbl"><table id="clicks"></table></div></div>
    </div></div></details>

  <details class="sec"><summary>Privacy and Do Not Call requests <span class="n" id="nReqs">0</span><span class="sp"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span></summary>
    <div class="inner"><p class="hint">Opt-out and Do Not Call flags and deletions are applied automatically to matching entries. Reply to "send my data" requests within 45 days.</p><div class="tbl"><table id="reqs"></table></div></div></details>
</main>
<script>
/* Every visitor-supplied value goes in with textContent, never innerHTML. */
(function(){
  var $=function(id){return document.getElementById(id);};
  function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e;}
  var LBL={"auto-insurance":"Car rates","credit-cards":"Credit cards","debt-relief":"Debt relief","auto-warranty":"Auto warranty","home-improvement":"Home improvement"};
  var STEP={year:"car year",make:"car make",model:"car model",cars:"number of cars",plan:"current plan",prov:"provider",since:"time with provider",home:"home",bundle:"home and car",
    dob:"birth date",gender:"gender",married:"married",fault:"accidents",dui:"DUI",name:"name",military:"military",addr:"address",email:"email",phone:"phone",quick:"quick questions",hello:"first name and email",contact:"name, email and phone"};
  var FACT=[["age","Age range"],["cars","Cars at home"],["insured","Has a plan now"],["provider","Current provider"],["with_provider","With them for"],["own_home","Owns home"],["home_and_car","Wants home and car"],
    ["birth_date","Birth date"],["gender","Gender"],["married","Married"],["at_fault_3y","At-fault accident, 3 yrs"],["dui_3y","DUI, 3 yrs"],["military","Military or veteran"]];
  var SRC={whatsapp:"WhatsApp",meta:"Meta ads",other:"Other"};
  var S={q:"",status:"all",source:"all",open:{},data:null};

  function parse(a){try{return JSON.parse(a||"{}")||{};}catch(e){return {};}}
  function phone(p){p=String(p||"").replace(/[^0-9]/g,"");return p.length===10?"("+p.slice(0,3)+") "+p.slice(3,6)+"-"+p.slice(6):p;}
  function cap(v){v=String(v==null?"":v);return v?v.charAt(0).toUpperCase()+v.slice(1):"";}
  function when(x){if(!x)return "";var d=new Date(x),n=new Date(),day=function(z){return new Date(z.getFullYear(),z.getMonth(),z.getDate()).getTime();};
    var diff=Math.round((day(n)-day(d))/864e5),t=d.toLocaleTimeString([], {hour:"numeric",minute:"2-digit"});
    return diff===0?"Today, "+t:diff===1?"Yesterday, "+t:d.toLocaleDateString([], {day:"numeric",month:"short"})+", "+t;}
  function ago(x){var s=Math.max(0,(Date.now()-new Date(x).getTime())/1000);return s<90?"just now":s<3600?Math.round(s/60)+" min ago":s<86400?Math.round(s/3600)+" h ago":Math.round(s/86400)+" d ago";}
  function srcOf(r){return SRC[r.source]?r.source:"other";}
  // what happened with this person
  function statusOf(r,a){
    if(a.finished==="all")return {k:"full",cls:"ok",t:"Filled everything"};
    if(r.last_step==="sent to partner")return {k:"partner",cls:"info",t:"Went to partner part-way"};
    var s=String(r.last_step||"").replace(/^q_/,"");return {k:"stopped",cls:"warn",t:"Stopped at "+(STEP[s]||s||"the start")};}
  function carOf(a){return [a.car_year,a.car_make,a.car_model].filter(Boolean).join(" ");}

  function kpi(l,v,hl){var d=el("div","kpi"+(hl?" hl":""));d.appendChild(el("b","",String(v)));d.appendChild(el("span","",l));return d;}
  function seg(box,items,cur,set){box.textContent="";items.forEach(function(x){var b=el("button",cur===x[0]?"on":"",x[1]);b.type="button";if(x[2]!=null)b.appendChild(el("i","",String(x[2])));
    b.onclick=function(){set(x[0]);draw();};box.appendChild(b);});}
  function fact(dl,l,v){if(v==null||v==="")return;var d=el("div");d.appendChild(el("dt","",l));d.appendChild(el("dd","",cap(v)));dl.appendChild(d);}
  // an IP address as is (no capital letter), with a Copy button like the Deep Ledger
  function ipFact(dl,l,v){if(!v)return;var d=el("div"),dd=el("dd","ip"),b=el("button","cp","Copy");d.appendChild(el("dt","",l));dd.appendChild(el("span","",v));
    b.type="button";b.onclick=function(ev){ev.stopPropagation();try{navigator.clipboard.writeText(v).then(function(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy";},1500);});}catch(e){}};
    dd.appendChild(b);d.appendChild(dd);dl.appendChild(d);}
  function line(parent,text,cls){var d=el("div",cls||"",text||"—");if(!text)d.className="dash";parent.appendChild(d);return d;}

  function person(r){
    var a=parse(r.answers),st=statusOf(r,a),name=[r.first_name,r.last_name].filter(Boolean).join(" "),key=r.created_at+"|"+(r.email||"")+"|"+(r.phone||"");
    var p=el("div","person"+(S.open[key]?" open":"")),row=el("div","row");
    var who=el("div","who"),av=el("div","av"+(st.k==="full"?" full":""),name?((r.first_name||"").charAt(0)+(r.last_name||"").charAt(0)).toUpperCase():"?");
    var wt=el("div");wt.style.minWidth="0";wt.appendChild(el("b",name?"":"none",name||"No name yet"));var sm=el("small","",when(r.updated_at)+" · "+ago(r.updated_at));sm.title=new Date(r.updated_at).toLocaleString();wt.appendChild(sm);
    who.appendChild(av);who.appendChild(wt);row.appendChild(who);
    var c=el("div","cell");
    if(r.email){var d1=el("div"),m=el("a","",r.email);m.href="mailto:"+r.email;m.onclick=function(e){e.stopPropagation();};d1.appendChild(m);c.appendChild(d1);}else line(c,"");
    c.appendChild(el("small","",r.phone?phone(r.phone):"No phone yet"));row.appendChild(c);
    var ad=el("div","cell");line(ad,r.address1||"");ad.appendChild(el("small","",[[r.city,r.state].filter(Boolean).join(", "),r.zip].filter(Boolean).join(" ")||(r.address1?"":"No address yet")));row.appendChild(ad);
    var car=el("div","cell");line(car,carOf(a));car.appendChild(el("small","",a.cars?(a.cars==="1"?"1 car at home":a.cars+" cars at home"):LBL[r.vertical]||r.vertical||""));row.appendChild(car);
    var s=el("div","st");s.appendChild(el("span","chip "+st.cls,st.t));
    if(r.sale!=null){s.appendChild(el("span","chip sale","Paid sale"+(Number(r.sale)?" · $"+Number(r.sale):"")));}
    else{var pr=el("div","prog"),bar=el("i");bar.style.width=Math.max(4,Math.min(100,Math.round((r.steps_done||0)/20*100)))+"%";pr.appendChild(bar);pr.title=(r.steps_done||0)+" of 20 steps";s.appendChild(pr);}
    row.appendChild(s);
    var tg=el("button","tog");tg.type="button";tg.setAttribute("aria-label","Show all answers");tg.innerHTML='<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';row.appendChild(tg);
    row.onclick=function(){S.open[key]=!S.open[key];p.className="person"+(S.open[key]?" open":"");};
    p.appendChild(row);
    var more=el("div","more"),dl=el("dl","facts");
    var all={};for(var k in a)all[k]=a[k];if(r.insured)all.insured=r.insured;
    FACT.forEach(function(f){fact(dl,f[1],all[f[0]]);});
    for(var k2 in a){if(!FACT.some(function(f){return f[0]===k2;})&&!/^(car_|finished)/.test(k2))fact(dl,cap(k2.replace(/_/g," ")),a[k2]);}
    fact(dl,"Came from",SRC[srcOf(r)]);fact(dl,"Ad tag",r.utm_source);fact(dl,"Campaign",r.utm_campaign);fact(dl,"First seen",new Date(r.created_at).toLocaleString());
    ipFact(dl,"IPv4",r.ipv4);ipFact(dl,"IPv6",r.ipv6);if(r.ip&&r.ip!==r.ipv4&&r.ip!==r.ipv6)ipFact(dl,"IP they came from",r.ip);
    fact(dl,"Network type",r.ip_type);fact(dl,"ISP / organisation",r.isp);
    more.appendChild(dl);
    if(r.draft_id&&r.vertical==="auto-insurance"&&!(a.finished==="all"&&r.sale!=null)){   // "finish your form" link to email them
      var rs=el("div","resume"),rb=el("button","rbtn","Copy link to finish the form"),ru=el("input","rurl"),rn=el("small","rnote","Opens our form where they stopped, with their answers filled in. Works for 14 days. Carries their first Meta ad click, so a sale from it counts for that ad.");
      rb.type="button";ru.readOnly=true;ru.hidden=true;ru.setAttribute("aria-label","Link to finish the form");
      ru.onclick=function(ev){ev.stopPropagation();ru.select();};
      rb.onclick=function(ev){ev.stopPropagation();rb.disabled=true;rb.textContent="Making the link…";
        fetch("/api/admin/leads/resume-link",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({draft_id:r.draft_id})})
          .then(function(x){return x.json();}).then(function(d){rb.disabled=false;
            if(!d||!d.url){rb.textContent=d&&d.error==="opted_out"?"They opted out: no link":"Could not make a link";return;}
            ru.value=d.url;ru.hidden=false;ru.select();
            var done=function(){rb.textContent="Copied · works until "+new Date(d.exp).toLocaleDateString();};
            try{navigator.clipboard.writeText(d.url).then(done,function(){rb.textContent="Link ready: copy it below";});}catch(e){rb.textContent="Link ready: copy it below";}})
          .catch(function(){rb.disabled=false;rb.textContent="Could not make a link";});};
      rs.appendChild(rb);rs.appendChild(ru);rs.appendChild(rn);more.appendChild(rs);}
    p.appendChild(more);
    return p;
  }

  function table(elm,heads,rows,fill){elm.textContent="";var h=el("tr");heads.forEach(function(x){var th=el("th",/^#/.test(x)?"n":"",x.replace(/^#/,""));h.appendChild(th);});elm.appendChild(h);
    if(!rows.length){var tr=el("tr"),td=el("td","muted","Nothing yet");td.colSpan=heads.length;tr.appendChild(td);elm.appendChild(tr);return;}
    rows.forEach(function(r){var tr=el("tr");fill(tr,r);elm.appendChild(tr);});}
  function cell(tr,t,c){var td=el("td",c||"",t==null||t===""?"—":String(t));tr.appendChild(td);return td;}

  function draw(){
    var d=S.data;if(!d)return;
    var rows=d.drafts.map(function(r){var a=parse(r.answers);return {r:r,a:a,st:statusOf(r,a),src:srcOf(r)};});
    var wk=Date.now()-7*864e5,t0=new Date();t0.setHours(0,0,0,0);
    var in7=rows.filter(function(x){return new Date(x.r.updated_at).getTime()>=wk;});
    var k=$("kpis");k.textContent="";
    k.appendChild(kpi("Started today",rows.filter(function(x){return new Date(x.r.created_at).getTime()>=t0.getTime();}).length,true));
    k.appendChild(kpi("Started · last 7 days",in7.length));
    k.appendChild(kpi("Filled everything · 7 days",in7.filter(function(x){return x.st.k==="full";}).length));
    k.appendChild(kpi("Went to partner · 7 days",in7.filter(function(x){return x.r.last_step==="sent to partner";}).length));
    k.appendChild(kpi("Gave an email · 7 days",in7.filter(function(x){return x.r.email;}).length));
    k.appendChild(kpi("Paid sales · 7 days",in7.filter(function(x){return x.r.sale!=null;}).length));

    var by=function(f){return rows.filter(f).length;};
    seg($("fStatus"),[["all","All",rows.length],["full","Filled everything",by(function(x){return x.st.k==="full";})],["partner","Went part-way",by(function(x){return x.st.k==="partner";})],["stopped","Stopped",by(function(x){return x.st.k==="stopped";})]],S.status,function(v){S.status=v;});
    seg($("fSource"),[["all","All sources"],["meta","Meta ads"],["whatsapp","WhatsApp"],["other","Other"]],S.source,function(v){S.source=v;});
    var q=S.q.toLowerCase().trim(),qd=q.replace(/[^0-9]/g,"");
    var shown=rows.filter(function(x){
      if(S.status!=="all"&&x.st.k!==S.status)return false;
      if(S.source!=="all"&&x.src!==S.source)return false;
      if(!q)return true;var r=x.r,hay=[r.first_name,r.last_name,r.email,r.city,r.state,r.zip,r.address1,carOf(x.a),r.ip,r.ipv4,r.ipv6].join(" ").toLowerCase();
      return hay.indexOf(q)>=0||(qd.length>=3&&String(r.phone||"").indexOf(qd)>=0);});
    $("count").textContent=shown.length+(shown.length===1?" person":" people")+(shown.length!==rows.length?" of "+rows.length:"");
    var box=$("people");box.textContent="";
    if(!shown.length){var e=el("div","empty");e.appendChild(el("b","",rows.length?"Nobody matches":"No one yet"));e.appendChild(document.createTextNode(rows.length?"Try another search or filter.":"People appear here within seconds of starting the form on the car rates page."));box.appendChild(e);}
    shown.forEach(function(x){box.appendChild(person(x.r));});

    $("nLeads").textContent=String(d.leads.length);$("nClicks").textContent=String(d.clicks.length);$("nReqs").textContent=String(d.requests.length);
    $("ret").textContent="deleted automatically after "+d.retentionDays+" days";
    table($("leads"),["Time","Came from","Form","Name","Email","Phone","Address","Status"],d.leads,function(tr,r){
      cell(tr,when(r.created_at));cell(tr,SRC[srcOf(r)]);cell(tr,LBL[r.vertical||"auto-insurance"]||r.vertical);cell(tr,[r.first_name,r.last_name].filter(Boolean).join(" "));cell(tr,r.email);cell(tr,phone(r.phone));
      cell(tr,[r.address1,r.address2,r.city,r.state,r.zip].filter(Boolean).join(", "));
      var td=el("td");td.appendChild(el("span","tag ok","Consent ("+r.consent_version+")"));if(r.dnc)td.appendChild(el("span","tag bad","Do Not Call"));if(r.optout)td.appendChild(el("span","tag bad","Opted out"));tr.appendChild(td);});
    var SS=d.sources||{leads:{},drafts:{},clicks:{}};
    table($("srcTbl"),["","#Meta ads","#WhatsApp","#Other","#Total"],[["Completed leads",SS.leads],["Form fills",SS.drafts],["Partner clicks",SS.clicks]],function(tr,r){
      cell(tr,r[0]);var tot=(r[1].whatsapp||0)+(r[1].meta||0)+(r[1].other||0);["meta","whatsapp","other"].forEach(function(s){cell(tr,String(r[1][s]||0)+(tot?"  ·  "+Math.round((r[1][s]||0)/tot*100)+"%":""),"n");});cell(tr,tot,"n");});
    table($("funnel"),["Form","#Started","#Gave email","#Gave phone","#Completed with consent"],d.funnel,function(tr,r){
      cell(tr,LBL[r.vertical]||r.vertical);cell(tr,r.started,"n");cell(tr,r.with_email,"n");cell(tr,r.with_phone,"n");cell(tr,r.completed,"n");});
    table($("clicksBy"),["Form","Partner offer","#Clicks"],d.clicksBy,function(tr,r){cell(tr,LBL[r.vertical]||r.vertical);cell(tr,r.offer_id);cell(tr,r.clicks,"n");});
    table($("clicks"),["Time","Came from","Partner offer","Detail","Ad tag"],d.clicks,function(tr,r){cell(tr,when(r.created_at));cell(tr,SRC[srcOf(r)]);cell(tr,r.offer_id);cell(tr,r.detail);cell(tr,r.utm_source);});
    table($("reqs"),["Time","Request","Last name","Email","Phone","#Matched"],d.requests,function(tr,r){
      cell(tr,when(r.created_at));cell(tr,String(r.types||"").replace("access","send my data").replace("optout","do not sell").replace("dnc","do not call"));cell(tr,r.last_name);cell(tr,r.email);cell(tr,phone(r.phone));cell(tr,r.matched,"n");});
    if(window.ferumStamp)window.ferumStamp();
  }
  $("q").addEventListener("input",function(){S.q=this.value;draw();});
  function load(){fetch("/api/admin/leads",{credentials:"same-origin"}).then(function(r){if(r.status===401){location.href="/admin/login";return null;}return r.json();}).then(function(d){if(d){S.data=d;draw();}}).catch(function(){});}
  load();setInterval(load,30000);
})();
</script></body></html>`;
const ADMIN_LEADS_PAGE = withHeader(ADMIN_LEADS_HTML, "leads");
