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
          ON CONFLICT(draft_id) DO UPDATE SET updated_at=:now, last_step=:last_step,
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
      const drafts = db.prepare(`SELECT created_at, updated_at, vertical, last_step, steps_done, first_name, last_name, email, phone,
        address1, city, state, zip, insured, start_when, answers, utm_source, utm_campaign, source FROM ins_lead_drafts
        WHERE completed = 0 ORDER BY updated_at DESC LIMIT 500`).all();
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
        address1, address2, city, state, zip, insured, start_when, answers, source, utm_source, utm_campaign, utm_content FROM ins_lead_drafts ORDER BY updated_at DESC`).all();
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

/* Admin page. Every visitor-supplied value is inserted with textContent, never innerHTML. */
const ADMIN_LEADS_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="robots" content="noindex"/>
<title>Leads — Ferum AI</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#f6f6f7;color:#111;font:14px/1.5 "Helvetica Neue",Helvetica,Arial,sans-serif}
  main{max-width:1320px;margin:0 auto;padding:20px 16px 48px}
  .card{background:#fff;border:1px solid #e3e3df;padding:18px;margin-bottom:16px}
  h2{margin:0 0 12px;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#555;display:flex;align-items:center;gap:12px}
  h2 a{margin-left:auto;font-size:12px;letter-spacing:0;text-transform:none;color:#111;border:1px solid #111;padding:6px 12px;text-decoration:none}
  h2 a+a{margin-left:0}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:16px}
  .kpi{background:#fff;border:1px solid #e3e3df;padding:14px}.kpi b{display:block;font-size:26px;line-height:1.1}.kpi span{font-size:12px;color:#666}
  .grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:16px}
  .tbl{width:100%;overflow-x:auto;max-height:560px;overflow-y:auto}table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #eee;white-space:nowrap;vertical-align:top}
  th{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#777;font-weight:600;position:sticky;top:0;background:#fff}
  td.n{text-align:right;font-variant-numeric:tabular-nums}
  .tag{display:inline-block;padding:1px 7px;font-size:11px;border-radius:99px;background:#eee;margin-right:4px}
  .tag.ok{background:#e3f4e8;color:#1d7a3a}.tag.no{background:#fff4e5;color:#7a4a00}.tag.bad{background:#fbe9e5;color:#b4452b}
  .muted{color:#888}.hint{font-size:12px;color:#666;margin:-4px 0 12px}
  .src{display:inline-block;padding:1px 8px;font-size:11px;font-weight:700;border-radius:99px;white-space:nowrap}
  .src-whatsapp{background:#e3f7ea;color:#127a3b}.src-meta{background:#e6edfd;color:#1c4fbf}.src-other{background:#eee;color:#555}
  .sf{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 12px}
  .sf button{border:1px solid #ccc;background:#fff;border-radius:99px;padding:6px 12px;font:inherit;font-size:13px;font-weight:600;cursor:pointer}
  .sf button.on{background:#111;color:#fff;border-color:#111}
  #srcTbl td.n b{font-size:16px}
</style></head><body>
<!--FERUM_HEADER-->
<main>
  <div class="kpis" id="kpis"></div>
  <section class="card"><h2>Where leads come from · 30 days</h2>
    <p class="hint"><b>WhatsApp</b>: reached us from a WhatsApp chat (links tagged utm_source=whatsapp, or the /your-quotes page). <b>Meta ads</b>: clicked a Facebook or Instagram ad straight to our pages. <b>Other</b>: everything else.</p>
    <div class="tbl"><table id="srcTbl"></table></div>
    <div class="sf" id="sf" style="margin-top:12px"></div></section>
  <section class="card"><h2>Form funnel by industry · 30 days</h2><div class="tbl"><table id="funnel"></table></div></section>
  <section class="card"><h2>Partial forms (not finished) <a href="/api/admin/drafts.csv">Download CSV</a></h2>
    <p class="hint">Saved step by step as people fill the forms. <b>No consent was given</b>: use these for email follow-up only, never calls or texts. Opted-out visitors are never saved. Forms from the car rates ad page are here too: step &ldquo;sent to partner&rdquo; means they went on to the partner with their answers, and &ldquo;finished: all&rdquo; that they filled in everything first.</p>
    <div class="tbl"><table id="drafts"></table></div></section>
  <section class="card"><h2>Completed leads <a href="/api/admin/leads.csv">Download CSV</a></h2>
    <p class="hint" id="ret"></p><div class="tbl"><table id="leads"></table></div></section>
  <div class="grid2">
    <section class="card"><h2>Offer clicks by partner · 30 days</h2><div class="tbl"><table id="clicksBy"></table></div></section>
    <section class="card"><h2>Latest offer clicks</h2><div class="tbl"><table id="clicks"></table></div></section>
  </div>
  <section class="card"><h2>Privacy &amp; Do Not Call requests</h2>
    <p class="hint">Opt-out and Do Not Call flags and deletions are applied automatically to matching leads (and partial forms are removed). Reply to access requests within 45 days.</p>
    <div class="tbl"><table id="reqs"></table></div></section>
</main>
<script>
(function(){
  var $=function(id){return document.getElementById(id);};
  var LBL={"auto-insurance":"Auto insurance","credit-cards":"Credit cards","debt-relief":"Debt relief","auto-warranty":"Auto warranty","home-improvement":"Home improvement"};
  var WHEN={asap:"As soon as possible","2_weeks":"Within 2 weeks","30_days":"Within 30 days","1_3_months":"1–3 months",not_sure:"Not sure yet"};
  function ans(a,r){var o={};try{o=JSON.parse(a||"{}");}catch(e){}var p=[];for(var k in o)p.push(k+": "+String(o[k]).replace(/_/g," "));
    if(r&&r.insured)p.push("insured: "+r.insured);if(r&&r.start_when)p.push("starts: "+(WHEN[r.start_when]||r.start_when));return p.join(" · ")||"—";}
  function cell(tr,t,c){var td=document.createElement("td");td.textContent=t==null||t===""?"—":String(t);if(c)td.className=c;tr.appendChild(td);return td;}
  function tag(tr,txt,cls){var td=document.createElement("td");var s=document.createElement("span");s.className="tag "+(cls||"");s.textContent=txt;td.appendChild(s);tr.appendChild(td);return td;}
  function table(el,heads,rows,fill){el.textContent="";var h=document.createElement("tr");heads.forEach(function(x){var th=document.createElement("th");th.textContent=x;h.appendChild(th);});el.appendChild(h);
    if(!rows.length){var tr=document.createElement("tr");var td=cell(tr,"Nothing yet");td.className="muted";td.colSpan=heads.length;el.appendChild(tr);return;}
    rows.forEach(function(r){var tr=document.createElement("tr");fill(tr,r);el.appendChild(tr);});}
  function kpi(l,v){var d=document.createElement("div");d.className="kpi";var b=document.createElement("b");b.textContent=v;var s=document.createElement("span");s.textContent=l;d.appendChild(b);d.appendChild(s);return d;}
  function t(x){return x?new Date(x).toLocaleString():"—";}
  var SRC={whatsapp:"WhatsApp",meta:"Meta ads",other:"Other"},SF="",LAST=null;
  function src(tr,s){var td=document.createElement("td");var b=document.createElement("span");s=SRC[s]?s:"other";b.className="src src-"+s;b.textContent=SRC[s];td.appendChild(b);tr.appendChild(td);}
  function only(rows){return SF?rows.filter(function(r){return (SRC[r.source]?r.source:"other")===SF;}):rows;}
  function render(d){
    LAST=d;
    var S=d.sources||{leads:{},drafts:{},clicks:{}};
    table($("srcTbl"),["","WhatsApp","Meta ads","Other","Total"],[["Completed leads",S.leads],["Partial forms",S.drafts],["Partner clicks",S.clicks]],function(tr,r){
      cell(tr,r[0]);var tot=(r[1].whatsapp||0)+(r[1].meta||0)+(r[1].other||0);
      ["whatsapp","meta","other"].forEach(function(s){var td=cell(tr,"","n");var b=document.createElement("b");b.textContent=String(r[1][s]||0);td.textContent="";td.appendChild(b);
        if(tot){var sp=document.createElement("span");sp.className="muted";sp.textContent=" "+Math.round((r[1][s]||0)/tot*100)+"%";td.appendChild(sp);}});
      cell(tr,tot,"n");});
    var sf=$("sf");sf.textContent="";[["","All sources"],["whatsapp","Only WhatsApp"],["meta","Only Meta ads"],["other","Only other"]].forEach(function(x){
      var b=document.createElement("button");b.type="button";b.textContent=x[1];if(SF===x[0])b.className="on";b.onclick=function(){SF=x[0];render(LAST);};sf.appendChild(b);});
    var k=$("kpis");k.textContent="";
    var started=d.funnel.reduce(function(a,r){return a+r.started;},0);
    k.appendChild(kpi("Completed leads today",d.counts.today));k.appendChild(kpi("Completed · 30 days",d.counts.d30));
    k.appendChild(kpi("Forms started · 30 days",started));k.appendChild(kpi("Partial forms open",d.drafts.length));
    k.appendChild(kpi("Offer clicks · latest 200",d.clicks.length));k.appendChild(kpi("Privacy requests",d.counts.requests));
    $("ret").textContent="Leads with consent. Deleted automatically after "+d.retentionDays+" days. Showing the latest 500.";
    table($("funnel"),["Industry","Started","Gave email","Gave phone","Completed","Completion"],d.funnel,function(tr,r){
      cell(tr,LBL[r.vertical]||r.vertical);cell(tr,r.started,"n");cell(tr,r.with_email,"n");cell(tr,r.with_phone,"n");cell(tr,r.completed,"n");
      cell(tr,r.started?Math.round(r.completed/r.started*100)+"%":"—","n");});
    table($("drafts"),["Last update","Came from","Industry","Reached step","Name","Email","Phone","ZIP","Address","Answers","Source","Campaign",""],only(d.drafts),function(tr,r){
      cell(tr,t(r.updated_at));src(tr,r.source);cell(tr,LBL[r.vertical]||r.vertical);cell(tr,(r.last_step||"").replace(/^q_/,"")+" ("+r.steps_done+")");
      cell(tr,[r.first_name,r.last_name].filter(Boolean).join(" "));cell(tr,r.email);cell(tr,r.phone);cell(tr,r.zip);
      cell(tr,[r.address1,r.city,r.state].filter(Boolean).join(", "));cell(tr,ans(r.answers,r));cell(tr,r.utm_source);cell(tr,r.utm_campaign);
      tag(tr,"No consent · email only","no");});
    table($("leads"),["Time","Came from","Industry","Name","Email","Phone","ZIP","Address","Answers","Source","Campaign","Status"],only(d.leads),function(tr,r){
      cell(tr,t(r.created_at));src(tr,r.source);cell(tr,LBL[r.vertical||"auto-insurance"]||r.vertical);cell(tr,r.first_name+" "+r.last_name);cell(tr,r.email);cell(tr,r.phone);cell(tr,r.zip);
      cell(tr,[r.address1,r.address2,r.city,r.state].filter(Boolean).join(", "));cell(tr,ans(r.answers,r));cell(tr,r.utm_source);cell(tr,r.utm_campaign);
      var td=tag(tr,"Consent ✓ ("+r.consent_version+")","ok");
      if(r.dnc){var a=document.createElement("span");a.className="tag bad";a.textContent="Do Not Call";td.appendChild(a);}
      if(r.optout){var b=document.createElement("span");b.className="tag bad";b.textContent="Opted out";td.appendChild(b);}});
    table($("clicksBy"),["Industry","Partner offer","Clicks"],d.clicksBy,function(tr,r){cell(tr,LBL[r.vertical]||r.vertical);cell(tr,r.offer_id);cell(tr,r.clicks,"n");});
    table($("clicks"),["Time","Came from","Industry","Partner offer","Detail","Source","Campaign"],only(d.clicks),function(tr,r){cell(tr,t(r.created_at));src(tr,r.source);cell(tr,LBL[r.vertical]||r.vertical);cell(tr,r.offer_id);cell(tr,r.detail);cell(tr,r.utm_source);cell(tr,r.utm_campaign);});
    table($("reqs"),["Time","Requests","Last name","Email","Phone","Matched leads"],d.requests,function(tr,r){
      cell(tr,t(r.created_at));cell(tr,r.types.replace("access","send my data").replace("optout","do not sell").replace("dnc","do not call"));
      cell(tr,r.last_name);cell(tr,r.email);cell(tr,r.phone);cell(tr,r.matched,"n");});
    if(window.ferumStamp)window.ferumStamp();
  }
  function load(){fetch("/api/admin/leads",{credentials:"same-origin"}).then(function(r){if(r.status===401){location.href="/admin/login";return null;}return r.json();}).then(function(d){if(d)render(d);}).catch(function(){});}
  load();setInterval(load,30000);
})();
</script></body></html>`;
const ADMIN_LEADS_PAGE = withHeader(ADMIN_LEADS_HTML, "leads");
