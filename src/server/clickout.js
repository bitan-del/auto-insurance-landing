/* ==========================================================================
   Click-out funnel for the auto-insurance landing page.

   Visitor flow:  "/" (ZIP + one question)  ->  GET /go  ->  302 to the affiliate offer.
   /go is the only way out to the offer, so every click is recorded here (with its ad parameters and
   the shared nh_sid that joins it to the visit, recording and heat map) and the offer URL never
   appears in the page source.

   State rules (Rohit Ranjan, Spunkads, email of 5 Nov 2026):
     Tier 1 — blocked, non-negotiable ............ AK CA ND NV SD WY   (never served; no setting)
     Tier 2 — ideally blocked, some flexibility ... FL GA              (blocked unless allowed in admin)
     Tier 3 — ideally blocked, more flexibility ... AL HI RI           (blocked unless allowed in admin)
   The state comes from the visitor's ZIP code (USPS 3-digit prefixes below). Territories, military
   and unknown ZIPs are not served.

   Admin: /admin/clicks (settings + numbers), /api/admin/clicks (JSON), POST /api/admin/clicks/settings.
   ========================================================================== */
import crypto from "node:crypto";
import { sendCapiEvent, readCookie } from "./capi.js";

export const STATE_NAMES = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado",
  CT: "Connecticut", DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia",
  HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky",
  LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota",
  MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire",
  NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota",
  OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island",
  SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont",
  VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
};

export const TIERS = { AK: 1, CA: 1, ND: 1, NV: 1, SD: 1, WY: 1, FL: 2, GA: 2, AL: 3, HI: 3, RI: 3 };

/* USPS 3-digit ZIP prefix ranges -> state. Gaps (territories 006-009, military 090-099 / 340 /
   962-966, Guam 969, unassigned prefixes) resolve to no state and are not served. A handful of
   single 5-digit ZIPs sit in a neighbour's prefix (e.g. 06390 Fishers Island NY in CT's 063); the
   prefix wins, which is the conservative call for those few addresses. */
const ZIP3 = [
  [5, 5, "NY"], [10, 27, "MA"], [28, 29, "RI"], [30, 38, "NH"], [39, 49, "ME"], [50, 54, "VT"],
  [55, 55, "MA"], [56, 59, "VT"], [60, 69, "CT"], [70, 89, "NJ"], [100, 149, "NY"], [150, 196, "PA"],
  [197, 199, "DE"], [200, 200, "DC"], [201, 201, "VA"], [202, 205, "DC"], [206, 219, "MD"],
  [220, 246, "VA"], [247, 268, "WV"], [270, 289, "NC"], [290, 299, "SC"], [300, 319, "GA"],
  [320, 339, "FL"], [341, 349, "FL"], [350, 369, "AL"], [370, 385, "TN"], [386, 397, "MS"],
  [398, 399, "GA"], [400, 427, "KY"], [430, 459, "OH"], [460, 479, "IN"], [480, 499, "MI"],
  [500, 528, "IA"], [530, 549, "WI"], [550, 567, "MN"], [569, 569, "DC"], [570, 577, "SD"],
  [580, 588, "ND"], [590, 599, "MT"], [600, 629, "IL"], [630, 658, "MO"], [660, 679, "KS"],
  [680, 693, "NE"], [700, 714, "LA"], [716, 729, "AR"], [730, 732, "OK"], [733, 733, "TX"],
  [734, 749, "OK"], [750, 799, "TX"], [800, 816, "CO"], [820, 831, "WY"], [832, 838, "ID"],
  [840, 847, "UT"], [850, 865, "AZ"], [870, 884, "NM"], [885, 885, "TX"], [889, 898, "NV"],
  [900, 961, "CA"], [967, 968, "HI"], [970, 979, "OR"], [980, 994, "WA"], [995, 999, "AK"],
];

export function zipToState(zip) {
  const z = String(zip || "").trim();
  if (!/^\d{5}$/.test(z)) return "";
  const p = Number(z.slice(0, 3));
  for (const [lo, hi, st] of ZIP3) if (p >= lo && p <= hi) return st;
  return "";
}

/* Is this state served right now? Tier 1 never; Tier 2 / 3 only when allowed in the admin. */
export function stateRule(state, getSetting) {
  const tier = TIERS[state] || 0;
  if (!STATE_NAMES[state]) return { allowed: false, tier, reason: "not a US state" };
  if (tier === 1) return { allowed: false, tier, reason: "Tier 1: blocked, non-negotiable" };
  if (tier === 2 && getSetting("clickout_allow_tier2") !== "1") return { allowed: false, tier, reason: "Tier 2: blocked (can be allowed in admin)" };
  if (tier === 3 && getSetting("clickout_allow_tier3") !== "1") return { allowed: false, tier, reason: "Tier 3: blocked (can be allowed in admin)" };
  return { allowed: true, tier, reason: "" };
}

/* The offer URL is a template: {click_id} {zip} {state} {insured} {utm_source} {utm_medium}
   {utm_campaign} {utm_content} {utm_term} {fbclid} {sid} are replaced, URL-encoded. A URL with no
   placeholders is used exactly as pasted (appending our own params could break a network's link). */
export const PLACEHOLDERS = ["click_id", "zip", "state", "insured", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid", "sid"];
export function buildDest(template, vals) {
  return String(template).replace(/\{([a-z_]+)\}/g, (m, k) => (PLACEHOLDERS.includes(k) ? encodeURIComponent(String(vals[k] || "")) : m));
}
function validOfferUrl(u) {
  try { const x = new URL(String(u)); return (x.protocol === "https:" || x.protocol === "http:") && String(u).length <= 2000; } catch { return false; }
}

const clip = (v, n = 200) => String(v == null ? "" : v).slice(0, n);
const safeId = (v) => (/^[A-Za-z0-9_-]{6,64}$/.test(String(v || "")) ? String(v) : "");

export function createClickouts({ db, getSetting, setSetting, config, appUrl, isAuthed, send, sendCompressed, readBody }) {
  db.exec(`CREATE TABLE IF NOT EXISTS clickouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    click_id TEXT UNIQUE, created_at TEXT, outcome TEXT, session_id TEXT,
    zip TEXT, state TEXT, tier INTEGER, insured TEXT,
    utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, utm_content TEXT, utm_term TEXT, fbclid TEXT,
    ip TEXT, ua TEXT, referrer TEXT, dest_host TEXT)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_clickouts_at ON clickouts(created_at)");
  const qInsert = db.prepare(`INSERT OR IGNORE INTO clickouts
    (click_id, created_at, outcome, session_id, zip, state, tier, insured, utm_source, utm_medium, utm_campaign, utm_content, utm_term, fbclid, ip, ua, referrer, dest_host)
    VALUES (:click_id, :created_at, :outcome, :session_id, :zip, :state, :tier, :insured, :utm_source, :utm_medium, :utm_campaign, :utm_content, :utm_term, :fbclid, :ip, :ua, :referrer, :dest_host)`);

  const offerTemplate = () => String(getSetting("clickout_url") || process.env.CLICKOUT_URL || "").trim();

  function record(row) { try { qInsert.run(row); } catch (e) { console.error("[clickout] record failed:", e.message); } }

  function sinceIso(days) { return new Date(Date.now() - days * 86400000).toISOString(); }
  function summary() {
    const counts = (since) => {
      const o = { sent: 0, blocked: 0, no_url: 0, bad_zip: 0 };
      for (const r of db.prepare("SELECT outcome, COUNT(*) n FROM clickouts WHERE created_at >= ? GROUP BY outcome").all(since)) o[r.outcome] = r.n;
      o.sent += o.offers || 0;   // visitors shown the offers page count as sent
      return o;
    };
    const since30 = sinceIso(30);
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    return {
      configured: !!offerTemplate(),
      offerUrl: offerTemplate(),
      allowTier2: getSetting("clickout_allow_tier2") === "1",
      allowTier3: getSetting("clickout_allow_tier3") === "1",
      placeholders: PLACEHOLDERS,
      tiers: TIERS,
      totals: { today: counts(today.toISOString()), d7: counts(sinceIso(7)), d30: counts(since30) },
      byState: db.prepare(`SELECT state, SUM(outcome IN ('sent','offers')) sent, SUM(outcome='blocked') blocked, COUNT(*) total
        FROM clickouts WHERE created_at >= ? AND state != '' GROUP BY state ORDER BY total DESC LIMIT 60`).all(since30),
      byAd: db.prepare(`SELECT utm_source, utm_campaign, utm_content, SUM(outcome IN ('sent','offers')) sent, COUNT(*) total
        FROM clickouts WHERE created_at >= ? GROUP BY utm_source, utm_campaign, utm_content ORDER BY sent DESC, total DESC LIMIT 50`).all(since30),
      recent: db.prepare(`SELECT created_at, outcome, zip, state, insured, utm_source, utm_campaign, utm_content, dest_host
        FROM clickouts ORDER BY id DESC LIMIT 100`).all(),
    };
  }

  function sendHtml(req, res, code, html) {
    return sendCompressed(req, res, code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }, html);
  }
  function redirect(res, location) {
    res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
    return res.end();
  }

  /* Returns true when it handled the request. */
  async function handle(req, res, method, url, ip) {
    const path = url.split("?")[0];

    // ZIP check for the landing page (it never sees the offer URL or the tier table).
    if (method === "GET" && path === "/api/clickout/check") {
      const q = new URL(url, "http://x").searchParams;
      const zip = (q.get("zip") || "").replace(/\D/g, "").slice(0, 5);
      const state = zipToState(zip);
      if (!state) { send(res, 200, { ok: false, error: "zip" }, { "Cache-Control": "no-store" }); return true; }
      const rule = stateRule(state, getSetting);
      /* A visitor turned away here never reaches /go, so record it now: blocked-state traffic is ad
         spend that leaked past the campaign's location targeting. One row per visitor + ZIP. */
      if (!rule.allowed) {
        const sid = safeId(q.get("sid"));
        record({
          click_id: sid ? "blk_" + sid + "_" + zip : "blk_" + crypto.randomBytes(9).toString("base64url"),
          created_at: new Date().toISOString(), outcome: "blocked", session_id: sid,
          zip, state, tier: TIERS[state] || 0, insured: "",
          utm_source: clip(q.get("utm_source")), utm_medium: clip(q.get("utm_medium")), utm_campaign: clip(q.get("utm_campaign")),
          utm_content: clip(q.get("utm_content")), utm_term: clip(q.get("utm_term")), fbclid: clip(q.get("fbclid"), 500),
          ip: clip(ip, 64), ua: clip(req.headers["user-agent"], 300), referrer: clip(req.headers.referer, 500), dest_host: "",
        });
      }
      send(res, 200, { ok: true, state, stateName: STATE_NAMES[state], allowed: rule.allowed }, { "Cache-Control": "no-store" });
      return true;
    }

    if (method === "GET" && (path === "/go" || path === "/go/")) {
      const q = new URL(url, "http://x").searchParams;
      const zip = (q.get("zip") || "").replace(/\D/g, "").slice(0, 5);
      const state = zipToState(zip);
      const rule = stateRule(state, getSetting);
      const insured = /^(yes|no)$/.test(q.get("insured") || "") ? q.get("insured") : "";
      const row = {
        click_id: safeId(q.get("cid")) || "co_" + crypto.randomBytes(9).toString("base64url"),
        created_at: new Date().toISOString(), outcome: "", session_id: safeId(q.get("sid")),
        zip, state, tier: TIERS[state] || 0, insured,
        utm_source: clip(q.get("utm_source")), utm_medium: clip(q.get("utm_medium")), utm_campaign: clip(q.get("utm_campaign")),
        utm_content: clip(q.get("utm_content")), utm_term: clip(q.get("utm_term")), fbclid: clip(q.get("fbclid"), 500),
        ip: clip(ip, 64), ua: clip(req.headers["user-agent"], 300), referrer: clip(req.headers.referer, 500), dest_host: "",
      };
      if (!state) { record({ ...row, outcome: "bad_zip" }); redirect(res, "/auto-insurance?err=zip"); return true; }
      if (!rule.allowed) { record({ ...row, outcome: "blocked" }); redirect(res, "/auto-insurance?blocked=" + state); return true; }
      const template = offerTemplate();
      if (!validOfferUrl(template)) {
        // No single affiliate link set: show the auto-insurance offers page (each card is a tracked /out/ link).
        // Same Lead event as a normal click-out, deduped with the browser pixel by the click id.
        record({ ...row, outcome: "offers", dest_host: "offers" });
        if (!(readCookie(req, "trg_optout") === "1" || req.headers["sec-gpc"] === "1")) {
          let fbc0 = readCookie(req, "_fbc");
          if (!fbc0 && row.fbclid) fbc0 = "fb.1." + Date.now() + "." + row.fbclid;
          sendCapiEvent({ config, eventName: "Lead", eventId: row.click_id, eventSourceUrl: row.referrer || (appUrl() + "/"),
            user: { zip, state: state.toLowerCase(), country: "us", ip: row.ip, userAgent: row.ua, fbp: readCookie(req, "_fbp"), fbc: fbc0, sessionId: row.session_id },
            custom: { content_name: "auto_insurance_offers", content_category: "auto_insurance" } }).catch(() => {});
        }
        const oq = new URLSearchParams({ cid: row.click_id });
        if (row.session_id) oq.set("sid", row.session_id);
        for (const k of ["utm_source", "utm_campaign", "utm_content"]) if (row[k]) oq.set(k, row[k]);
        redirect(res, "/offers/auto-insurance?" + oq.toString());
        return true;
      }
      if (false) {
        record({ ...row, outcome: "no_url" });
        sendHtml(req, res, 503, '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Please try again soon</title>'
          + '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;font:16px/1.5 system-ui,sans-serif;background:#f5f7fb;color:#14213d}main{max-width:420px;text-align:center}a{color:#1f5eff}</style></head>'
          + '<body><main><h1 style="font-size:1.4rem">Quotes are temporarily unavailable</h1><p>Please try again in a little while.</p><p><a href="/">Back</a></p></main></body></html>');
        return true;
      }
      const dest = buildDest(template, { ...row, sid: row.session_id });
      let host = ""; try { host = new URL(dest).host; } catch {}
      record({ ...row, outcome: "sent", dest_host: host });

      // Server-side Lead, deduplicated against the browser pixel's Lead by the shared event id.
      // Skipped for visitors who opted out of sharing (/do-not-sell cookie) or send Global Privacy Control.
      const optedOut = readCookie(req, "trg_optout") === "1" || req.headers["sec-gpc"] === "1";
      if (optedOut) { redirect(res, dest); return true; }
      let fbc = readCookie(req, "_fbc");
      if (!fbc && row.fbclid) fbc = "fb.1." + Date.now() + "." + row.fbclid;
      sendCapiEvent({
        config, eventName: "Lead", eventId: row.click_id,
        eventSourceUrl: row.referrer || (appUrl() + "/"),
        user: { zip, state: state.toLowerCase(), country: "us", ip: row.ip, userAgent: row.ua, fbp: readCookie(req, "_fbp"), fbc, sessionId: row.session_id },
        custom: { content_name: "auto_insurance_clickout", content_category: "auto_insurance" },
      }).catch(() => {});
      redirect(res, dest);
      return true;
    }

    if (method === "GET" && path === "/admin/clicks") {
      if (!isAuthed(req)) { redirect(res, "/admin/login"); return true; }
      sendHtml(req, res, 200, ADMIN_CLICKS_HTML);
      return true;
    }
    if (method === "GET" && path === "/api/admin/clicks") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      send(res, 200, summary(), { "Cache-Control": "no-store" });
      return true;
    }
    if (method === "POST" && path === "/api/admin/clicks/settings") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      const b = await readBody(req);
      if (b.offerUrl !== undefined) {
        const u = String(b.offerUrl || "").trim();
        if (u && !validOfferUrl(u)) { send(res, 400, { ok: false, error: "The offer link must start with https:// (or http://)." }); return true; }
        setSetting("clickout_url", u);
      }
      if (b.allowTier2 !== undefined) setSetting("clickout_allow_tier2", b.allowTier2 ? "1" : "0");
      if (b.allowTier3 !== undefined) setSetting("clickout_allow_tier3", b.allowTier3 ? "1" : "0");
      send(res, 200, { ok: true, ...summary() }, { "Cache-Control": "no-store" });
      return true;
    }
    return false;
  }

  return { handle, summary };
}

/* Admin page: offer link + state toggles, then the numbers. All visitor-supplied text is inserted
   with textContent, never innerHTML. */
const ADMIN_CLICKS_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Click-outs — Ferum AI</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#f4f4f2;color:#111;font:14px/1.5 "Helvetica Neue",Helvetica,Arial,sans-serif}
  header{display:flex;align-items:center;gap:16px;padding:14px 20px;background:#fff;border-bottom:1px solid #e3e3df}
  header h1{margin:0;font-size:14px;letter-spacing:.14em;text-transform:uppercase}
  header a{margin-left:auto;color:#111;font-size:13px}
  main{max-width:1100px;margin:0 auto;padding:20px 16px 48px}
  .card{background:#fff;border:1px solid #e3e3df;padding:18px 18px 16px;margin-bottom:16px}
  h2{margin:0 0 12px;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#555}
  label{display:block;font-size:12px;color:#555;margin:0 0 6px}
  input[type=url]{width:100%;padding:10px 12px;border:1px solid #ccc;font:inherit}
  .row{display:flex;flex-wrap:wrap;gap:18px;align-items:center;margin-top:12px}
  .row label{display:flex;gap:8px;align-items:center;margin:0;color:#111;font-size:13px}
  button{padding:10px 18px;border:0;background:#111;color:#fff;font:inherit;font-size:12px;letter-spacing:.1em;text-transform:uppercase;cursor:pointer}
  button:hover{background:#b4452b}
  .hint{font-size:12px;color:#666;margin-top:8px}
  code{background:#f1f1ee;padding:1px 5px;font-size:12px}
  .warn{background:#fff4e5;border:1px solid #f0c48a;color:#7a4a00;padding:10px 12px;margin-bottom:16px}
  .ok{color:#1d7a3a}.bad{color:#b4452b}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
  .kpi{background:#fff;border:1px solid #e3e3df;padding:14px}
  .kpi b{display:block;font-size:26px;line-height:1.1}
  .kpi span{font-size:12px;color:#666}
  .grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}
  .tbl{width:100%;overflow-x:auto}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #eee;white-space:nowrap}
  th{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#777;font-weight:600}
  td.n{text-align:right;font-variant-numeric:tabular-nums}
  .tag{display:inline-block;padding:1px 7px;font-size:11px;border-radius:99px;background:#eee}
  .tag.sent{background:#e3f4e8;color:#1d7a3a}.tag.blocked{background:#fbe9e5;color:#b4452b}
  .tag.no_url,.tag.bad_zip{background:#fff4e5;color:#7a4a00}
  .tag.offers{background:#ecebfe;color:#4f40e0}
  .muted{color:#888}
</style></head><body>
<header><h1>Ferum AI · Click-outs</h1><a href="/admin/leads">Leads</a><a href="/admin" style="margin-left:16px">← Back to panel</a></header>
<main>
  <div id="warn" class="warn" style="background:#ecebfe;border-color:#c9c4fb;color:#2b2470" hidden>No single offer link is set, so visitors who pass the ZIP check see the auto-insurance offers page (smartratefind.com/offers/auto-insurance). Paste a link below only if you want to send everyone straight to one offer instead.</div>

  <section class="card">
    <h2>Offer link</h2>
    <label for="url">Affiliate link visitors are sent to</label>
    <input type="url" id="url" placeholder="https://your-network.com/offer?id=123&amp;sub1={click_id}" autocomplete="off"/>
    <div class="hint">Optional placeholders, filled in for each click: <span id="ph"></span>. Put <code>{click_id}</code> in your network's sub-id field to match its conversions back to these clicks. A link without placeholders is used exactly as pasted.</div>
    <div class="row">
      <label><input type="checkbox" id="t2"/> Allow Tier 2 states (FL, GA)</label>
      <label><input type="checkbox" id="t3"/> Allow Tier 3 states (AL, HI, RI)</label>
      <button id="save">Save</button><span id="msg" class="hint"></span>
    </div>
    <div class="hint">Tier 1 (AK, CA, ND, NV, SD, WY) is always blocked. Per Rohit's state rules, Tier 2 and 3 stay blocked unless you tick them.</div>
  </section>

  <div class="kpis" id="kpis"></div>

  <div class="grid2" style="margin-top:16px">
    <section class="card"><h2>By state · 30 days</h2><div class="tbl"><table id="byState"></table></div></section>
    <section class="card"><h2>By ad · 30 days</h2><div class="tbl"><table id="byAd"></table></div></section>
  </div>
  <section class="card"><h2>Latest clicks</h2><div class="tbl"><table id="recent"></table></div></section>
</main>
<script>
(function(){
  var $=function(id){return document.getElementById(id);};
  function cell(tr,text,cls){var td=document.createElement("td");td.textContent=text==null?"":String(text);if(cls)td.className=cls;tr.appendChild(td);return td;}
  function table(el,heads,rows,fill){
    el.textContent="";var thead=document.createElement("tr");
    heads.forEach(function(h){var th=document.createElement("th");th.textContent=h;thead.appendChild(th);});el.appendChild(thead);
    if(!rows.length){var tr=document.createElement("tr");var td=cell(tr,"Nothing yet","muted");td.colSpan=heads.length;el.appendChild(tr);return;}
    rows.forEach(function(r){var tr=document.createElement("tr");fill(tr,r);el.appendChild(tr);});
  }
  function tag(tr,outcome){var td=document.createElement("td");var s=document.createElement("span");s.className="tag "+outcome;s.textContent=outcome==="no_url"?"no link":outcome==="bad_zip"?"bad zip":outcome;td.appendChild(s);tr.appendChild(td);}
  function kpi(label,value,sub){var d=document.createElement("div");d.className="kpi";var b=document.createElement("b");b.textContent=value;var s=document.createElement("span");s.textContent=label+(sub?" · "+sub:"");d.appendChild(b);d.appendChild(s);return d;}
  function render(d){
    $("warn").hidden=!!d.configured;
    if(document.activeElement!==$("url"))$("url").value=d.offerUrl||"";
    $("t2").checked=!!d.allowTier2;$("t3").checked=!!d.allowTier3;
    $("ph").textContent=d.placeholders.map(function(p){return "{"+p+"}";}).join(" ");
    var k=$("kpis");k.textContent="";
    k.appendChild(kpi("Sent to offer · today",d.totals.today.sent));
    k.appendChild(kpi("Sent · 7 days",d.totals.d7.sent));
    k.appendChild(kpi("Sent · 30 days",d.totals.d30.sent));
    k.appendChild(kpi("Blocked state · 30 days",d.totals.d30.blocked));
    k.appendChild(kpi("Lost (no link / bad ZIP) · 30 days",(d.totals.d30.no_url||0)+(d.totals.d30.bad_zip||0)));
    table($("byState"),["State","Sent","Blocked","Total"],d.byState,function(tr,r){cell(tr,r.state);cell(tr,r.sent,"n");cell(tr,r.blocked,"n");cell(tr,r.total,"n");});
    table($("byAd"),["Source","Campaign","Ad (utm_content)","Sent","Total"],d.byAd,function(tr,r){cell(tr,r.utm_source||"—");cell(tr,r.utm_campaign||"—");cell(tr,r.utm_content||"—");cell(tr,r.sent,"n");cell(tr,r.total,"n");});
    table($("recent"),["Time","Result","ZIP","State","Insured","Source","Campaign","Ad","Sent to"],d.recent,function(tr,r){
      cell(tr,new Date(r.created_at).toLocaleString());tag(tr,r.outcome);cell(tr,r.zip);cell(tr,r.state);cell(tr,r.insured||"—");
      cell(tr,r.utm_source||"—");cell(tr,r.utm_campaign||"—");cell(tr,r.utm_content||"—");cell(tr,r.dest_host||"—");});
  }
  function load(){fetch("/api/admin/clicks",{credentials:"same-origin"}).then(function(r){if(r.status===401){location.href="/admin/login";return null;}return r.json();}).then(function(d){if(d)render(d);}).catch(function(){});}
  $("save").addEventListener("click",function(){
    $("msg").textContent="Saving…";
    fetch("/api/admin/clicks/settings",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({offerUrl:$("url").value.trim(),allowTier2:$("t2").checked,allowTier3:$("t3").checked})})
      .then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j};});})
      .then(function(x){if(!x.ok){$("msg").textContent=x.j.error||"Could not save.";$("msg").className="hint bad";return;}
        $("msg").textContent="Saved.";$("msg").className="hint ok";render(x.j);})
      .catch(function(){$("msg").textContent="Network error — try again.";$("msg").className="hint bad";});
  });
  load();setInterval(load,30000);
})();
</script>
</body></html>`;
