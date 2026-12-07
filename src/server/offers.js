/* Partner offer pages (/offers/<industry>) and the tracked partner redirect.
 *
 *   GET /api/offers/<industry>   offers for one industry (no raw partner URLs; each card links /out/<id>)
 *   GET /out/<id>?cid=&sid=      records the click, then 302s to the partner's tracking link
 *   GET /api/admin/offer-clicks  clicks per offer, last 30 days (admin login)
 *
 * Nothing personal travels to partners here: the partner's own tracking link, plus Meta's browser ids
 * (fbp/fbc) on spunkstats links for visitors who haven't opted out.
 */
import crypto from "node:crypto";
import { VERTICALS, offerById } from "./offers-data.js";
import { completedVerticals, isOptedOut } from "./leads.js";
import { readCookie, sendCapiEvent } from "./capi.js";
import { sourceFor } from "./lead-source.js";

// Offers are shown only after that industry's form is done (cookie srf_ok). Visitors who opted out of
// selling/sharing (or send GPC) skip the form: CCPA forbids treating them worse for using that right.
const formUrl = (v) => (v === "auto-insurance" ? "/auto-insurance" : "/get-quotes/" + v);
const allowed = (req, v) => isOptedOut(req) || completedVerticals(req).includes(v);

/* Spunkstats tracker links get the visitor's Meta browser ids (fbp, fbc) appended, as spunkstats' own
   trk.min.js does for links it sees, so its Conversions API can match a sale to the ad click.
   Only spunkstats hosts; never for visitors who opted out of sharing. */
const TRACKER_HOSTS = new Set(["goo.truerateguide.com", "offers.spunkstats.net", "fbt.smartratefind.com"]);
function withMetaIds(dest, req, fbclid = "") {
  try {
    const u = new URL(dest);
    if (!TRACKER_HOSTS.has(u.host) || isOptedOut(req)) return dest;
    const fbp = readCookie(req, "_fbp");
    let fbc = readCookie(req, "_fbc");
    // no Meta cookie yet: the ad click from the landing fbclid (owner, 2026-12-02: every ad tap carries fbc)
    if (!/^fb\.\d\.\d+\.[\w.-]{1,600}$/.test(fbc || "") && /^[\w-]{8,500}$/.test(fbclid || "")) fbc = "fb.1." + Date.now() + "." + fbclid;
    if (/^fb\.\d\.\d+\.[\w.-]{1,300}$/.test(fbp || "")) u.searchParams.set("fbp", fbp);
    if (/^fb\.\d\.\d+\.[\w.-]{1,600}$/.test(fbc || "")) u.searchParams.set("fbc", fbc);
    return u.toString();
  } catch { return dest; }
}
/* Our click id rides on the partner link as s1 and sub1 (checked 2026-11-20: Spunkstats passes both through to
   the network's redirect), so the network's conversion postback can name the exact click. */
function withClickId(dest, cid) {
  try { const u = new URL(dest); if (!cid || !TRACKER_HOSTS.has(u.host)) return dest; u.searchParams.set("s1", cid); u.searchParams.set("sub1", cid); u.searchParams.set("subid", cid); return u.toString(); }
  catch { return dest; }
}
// The partner the landing pages (/compare-auto-insurance, /your-quotes) send people to. An id from offers-data.js.
const LANDING_OFFER = "fastinsurerates";
/* WhatsApp visitors go out on the WhatsApp shortlink (b), everyone else on the Facebook one (a), so Spunkstats
   reports each channel separately (utm_content a / b). WhatsApp = ch=wa from the page, from=whatsapp (/your-quotes)
   or utm_source=whatsapp. */
const LANDING_PATHS = new Set(["/compare-car-rates", "/your-request", "/compare-auto-insurance-green", "/compare-auto-insurance-purple", "/compare-auto-insurance-form", "/compare-auto-insurance-cheap"]);
/* Landing pages with their own Meta pixel (owner, 2026-11-21). The page loads that pixel in the browser
   (src/compare-car-rates.html, keep the id in sync); here the server sends the same events to it:
   InitiateCheckout on the tap (same event_id as the browser's, so Meta counts it once) and Lead when the tap
   turns into a partner form fill (Spunkstats). Everything else keeps the site pixel. */
const LANDING_PIXEL = { "/compare-car-rates": "1601120445149088" };
/* Lead from this server to a landing pixel is OFF: since 2026-11-21 Spunkstats sends Lead to pixel 1601120445149088
   itself (offer #9282 / 1303 -> Meta data source "SmartRateFind - Compare car rates", next to the site pixel), so a
   second Lead from here would count each form fill twice. Turn on only if that Spunkstats data source is switched off. */
const LANDING_LEAD_FROM_SERVER = false;
const isWaQ = (q) => q.get("ch") === "wa" || q.get("from") === "whatsapp" || /whatsapp/i.test(q.get("utm_source") || "");
const linkFor = (o, wa) => (wa && o.urlWhatsapp ? { url: o.urlWhatsapp, link: "b" } : { url: o.url, link: "a" });
/* Owner's partner requirement (2026-11-19): a visitor who clicked "Do Not Sell or Share" (cookie trg_optout=1)
   is not sent on to any partner site; every click-out shows LOCK_PAGE instead. Browsers that only send Global
   Privacy Control are not locked (they still get no pixel, tracker or Meta ids). Undo on /do-not-sell lifts it. */
export const isLockedOut = (req) => readCookie(req, "trg_optout") === "1";
export const LOCK_PATH = "/quotes-unavailable";
const LOCK_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
  + '<meta name="robots" content="noindex"><title>Partner Rates Unavailable · SmartRateFind</title>'
  + '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#F4F8F6;color:#17292C}'
  + 'main{max-width:440px;background:#fff;border:1px solid #E3ECE8;border-radius:18px;padding:28px 24px;text-align:center}h1{font-size:1.35rem;line-height:1.25;margin:10px 0 8px}'
  + 'p{margin:0 0 12px;color:#55686B}.ic{width:46px;height:46px;border-radius:50%;background:#EAF6EF;display:inline-grid;place-items:center}a{color:#2A9655;font-weight:600}</style></head>'
  + '<body><main><span class="ic" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#2A9655" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg></span>'
  + '<h1>Partner rates aren\u2019t available</h1>'
  + '<p>You\u2019ve opted out of the sale and sharing of your personal information on this browser. Our partners require that sharing to show you rates, so we can\u2019t send you on to a partner site.</p>'
  + '<p>You can change this at any time on our <a href="/do-not-sell">Do Not Sell or Share</a> page.</p>'
  + '<p style="margin:0"><a href="/">Back to SmartRateFind</a></p></main></body></html>';
function sendLock(res) {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(LOCK_PAGE);
}
const clip = (v, n = 120) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, n);
const safeId = (v) => (/^[A-Za-z0-9_-]{1,80}$/.test(String(v || "")) ? String(v) : "");

/* Test and team taps never reach Meta (owner, 2026-12-04, after a proxy trial sent Meta 6 checkouts: "Yes, block them").
   A visitor is "quiet" when any of these hold (quietFor gives the reason, "" = a real visitor):
     · a test tag: utm_source ending in "test" (test, fb_test, rdp_test, claude_test ...), on the page or the visit's first touch;
     · the team: the visit was first seen outside the US (the admin panels already file those visits as team);
     · the IP right now is outside the US, or is a datacenter / VPN / hosting IP: ip-api's hosting or proxy flag, or a
       hosting company's name, unless ip-api says mobile carrier or the name is a US home / phone network. ip-api calls
       some Verizon Business and Spectrum ranges "hosting" (a real Nov 20 iPhone sale among them), hence that list.
   Checked 2026-12-04 on every sale so far: no real US buyer is quiet; the Delhi team sale, Meta's own crawler taps
   (2a03:2880::) and the trial's Datacamp / M247 IPs are.
   Quiet: the page's /api/landing-offer answer says quiet:true, so the page skips its browser InitiateCheckout and the
   Meta ids on the partner link, and /go/compare sends no server InitiateCheckout (capi_status 'test').
   A lookup that fails or is slow counts as NOT quiet, so a real buyer is never held back by it.
   QUIET_HOSTING_RE is server.js's HOSTING_RE (classifyIp); keep the two in sync. */
const QUIET_HOSTING_RE = /\b(amazon|aws|ec2|google cloud|google llc|googleusercontent|gcp|microsoft|azure|digital\s?ocean|ovh|hetzner|linode|akamai|cloudflare|oracle|alibaba|aliyun|tencent|contabo|vultr|leaseweb|m247|choopa|datacamp|hostinger|godaddy|namecheap|scaleway|upcloud|kamatera|fastly|colo(?:cation)?|hosting|data\s?cent(?:er|re)|server farm|\bcdn\b|\bvpn\b|proxy|gigenet|psychz|quadranet|nforce)\b/i;
const US_HOME_NET_RE = /\b(verizon|cellco|at&t|t-mobile|tmobile|sprint|comcast|xfinity|charter|spectrum|cox|centurylink|lumen|brightspeed|frontier|cablevision|optimum|altice|suddenlink|windstream|kinetic|mediacom|cable one|sparklight|wideopenwest|wow|rcn|astound|grande|c spire|us cellular|boost|dish wireless|consolidated communications|ziply|tds telecom|google fiber|earthlink|starlink|spacex|hughes|viasat|metronet|armstrong|midco|breezeline|penteledata|shentel|fiber|fibre|broadband|cable|telephone|telecom|wireless|mobile|cellular)\b/i;
const quietIps = new Map(), quietIpsInflight = new Map();
const isLocalAddr = (c) => !c || c === "127.0.0.1" || c.startsWith("::1") || c.startsWith("192.168.") || c.startsWith("10.") ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(c) || c.startsWith("169.254.") || /^f[cd]/i.test(c);
// one ip-api lookup per IP (cached 6 h; ip-api's free tier allows 45 a minute), resolves null when it can't tell
function quietIp(ip) {
  const c = String(ip || "").trim().replace(/^::ffff:/i, "").toLowerCase();
  if (isLocalAddr(c)) return Promise.resolve(null);
  const hit = quietIps.get(c);
  if (hit && Date.now() - hit.at < 6 * 3600000) return Promise.resolve(hit);
  if (quietIpsInflight.has(c)) return quietIpsInflight.get(c);
  const p = (async () => {
    const r = await fetch("http://ip-api.com/json/" + encodeURIComponent(c) + "?fields=status,countryCode,isp,org,mobile,proxy,hosting", { signal: AbortSignal.timeout(4000) });
    const j = await r.json().catch(() => ({}));
    if (!(j && j.status === "success")) return null;
    const name = ((j.isp || "") + " " + (j.org || "")).trim();
    const flagged = !!j.hosting || !!j.proxy || QUIET_HOSTING_RE.test(name);
    const v = { at: Date.now(), country: String(j.countryCode || ""), dc: flagged && !j.mobile && !US_HOME_NET_RE.test(name), name };
    if (quietIps.size >= 5000) quietIps.clear();
    quietIps.set(c, v);
    return v;
  })().catch(() => null).finally(() => quietIpsInflight.delete(c));
  quietIpsInflight.set(c, p);
  return p;
}
// whichever comes first: the answer or "" (not quiet) after ms; the lookup keeps going and fills the cache
const quietWithin = (p, ms) => Promise.race([p.catch(() => ""), new Promise((r) => setTimeout(() => r(""), ms))]);

export function createOffers({ db, isAuthed, send, config = {}, getSetting = () => "", setSetting = () => {} }) {
  db.exec(`CREATE TABLE IF NOT EXISTS ins_offer_clicks (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, offer_id TEXT, vertical TEXT, click_id TEXT, session_id TEXT,
    utm_source TEXT, utm_campaign TEXT, utm_content TEXT, ip TEXT, ua TEXT)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_insoffer_at ON ins_offer_clicks(created_at)");
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN detail TEXT"); } catch {}
  // test / team visitor (see QUIET_HOSTING_RE above): the reason, or "" for a real visitor
  let qVisitOf = null;
  async function quietFor(ip, sid, utm) {
    if (/test$/i.test(String(utm || "").trim())) return "test tag " + String(utm).trim();
    let v = null;
    try { if (sid) { qVisitOf = qVisitOf || db.prepare("SELECT geo_country, utm_source FROM visits WHERE session_id = ?"); v = qVisitOf.get(sid) || null; } } catch {}
    if (v && /test$/i.test(String(v.utm_source || "").trim())) return "test tag " + String(v.utm_source).trim();
    if (v && v.geo_country && v.geo_country !== "United States") return "team (first seen in " + v.geo_country + ")";
    const c = await quietIp(ip);
    if (c && c.country && c.country !== "US") return "outside the US (" + c.country + ")";
    if (c && c.dc) return "datacenter / VPN IP (" + c.name + ")";
    return "";
  }
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN source TEXT"); } catch {}
  // landing-page clicks also go to Meta server-side (Conversions API "InitiateCheckout", formerly the custom OfferClick; same event id as the browser pixel,
  // so Meta counts it once); capi_status = sent | failed | skipped | internal | test (test / team visitor, quietFor) | repeat (a second tap in the same visit:
  // nothing sent, Meta already has that checkout), so the admin can see what Meta received
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN capi_status TEXT"); } catch {}
  // which Spunkstats shortlink the click went out on: "a" (Facebook / Meta) or "b" (WhatsApp)
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN partner_link TEXT"); } catch {}
  // which landing page the tap came from, when that page says so (lp=...): /compare-car-rates shares the age buttons
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN landing TEXT"); } catch {}
  // the Meta pixel this tap's events went to when it isn't the site pixel (LANDING_PIXEL), and the browser ids
  // Meta matches on, kept so the Lead sent later (partner conversion) matches the same person
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN pixel TEXT"); } catch {}
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN fbp TEXT"); } catch {}
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN fbc TEXT"); } catch {}
  // the exact link sent to the partner on this tap (owner, 2026-12-02), with the fbp / fbc it carried
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN partner_link_sent TEXT"); } catch {}
  /* Conversions reported back by the affiliate network (Spunkstats postback). One row per conversion;
     click_id is ours (from s1/sub1 on the partner link) when the network sends it back. */
  db.exec(`CREATE TABLE IF NOT EXISTS ins_conversions (
    id TEXT PRIMARY KEY, at TEXT NOT NULL, dedupe TEXT UNIQUE, click_id TEXT, network_click_id TEXT, status TEXT,
    payout REAL, currency TEXT, offer TEXT, raw TEXT, ip TEXT)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_insconv_at ON ins_conversions(at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_insconv_click ON ins_conversions(click_id)");
  // Lead sent by us to a landing page's own pixel for this conversion: sent / failed / dup / skipped
  try { db.exec("ALTER TABLE ins_conversions ADD COLUMN capi_lead TEXT"); } catch {}

  /* PARTNER LINK SWAP (owner, 2026-11-21: "partners keep changing their offer, I need one button that changes the
     link on the whole website", then "make it valid on the offers people get after filling the form too, and show
     which link is on which page and where it redirects"). Every partner link can be swapped from the admin Home card:
     - the main link (LANDING_OFFER): a = Facebook / Meta ads, b = WhatsApp (blank = a). Used by /compare-car-rates,
       /compare-auto-insurance, /your-quotes, /your-request and the offers-page button. Settings partner_link / partner_link_history.
     - every other partner button on the offers pages (/out/<id>, shown after the forms on Home, /auto-insurance and
       /get-quotes/...). Settings partner_link:<id> / partner_link_history:<id> (newest first, 20 kept).
     offerFor() applies them, so a swap is live at once with no deploy. Each tap records the exact link it went out on
     (ins_offer_clicks.partner_url) for clicks and form fills per link. Where each link lands (from a Test or Check)
     is kept per link address in partner_link_checks. */
  try { db.exec("ALTER TABLE ins_offer_clicks ADD COLUMN partner_url TEXT"); } catch {}
  const readJson = (k, dflt) => { try { const v = JSON.parse(getSetting(k) || "null"); return v == null ? dflt : v; } catch { return dflt; } };
  const linkKey = (id) => (id === LANDING_OFFER ? "partner_link" : "partner_link:" + id);
  const histKey = (id) => (id === LANDING_OFFER ? "partner_link_history" : "partner_link_history:" + id);
  const plCache = {};
  const savedLink = (id = LANDING_OFFER) => {
    const raw = getSetting(linkKey(id)) || "";
    if (!plCache[id] || plCache[id].raw !== raw) {
      let v = null; try { v = JSON.parse(raw || "null"); } catch {}
      plCache[id] = { raw, val: v && /^https:\/\//.test(v.a || "") ? v : null };
    }
    return plCache[id].val;
  };
  const offerFor = (id) => {
    const o = offerById(id);
    if (!o) return o;
    const sv = savedLink(o.id);
    if (!sv) return o;
    return o.id === LANDING_OFFER ? { ...o, url: sv.a, urlWhatsapp: sv.b || "", warm: Array.isArray(sv.warm) ? sv.warm : [] } : { ...o, url: sv.a };
  };
  /* PAGE LINKS (owner, 2026-11-21: "put car rates as a separate page and link"): a landing page that can have its own
     partner link instead of the main one. Until one is saved it follows the main link; "Back" makes it follow again. */
  // page-green (owner, 2026-12-04): the green FastInsureRates-era copy of the compare page goes out on its own link
  // page-cai (owner, 2026-12-04): the main ad page runs the green design on FastInsureRates; the navy copy (-purple) follows the main link
  // page-form (owner, 2026-12-05): the full-form version of the ad page at its own address, own link (FastInsureRates) and tag f1
  const PAGE_LINKS = { "page-ccr": "/compare-car-rates", "page-green": "/compare-auto-insurance-green", "page-cai": "/compare-auto-insurance", "page-form": "/compare-auto-insurance-form",
    "page-cheap": "/compare-auto-insurance-cheap" };   // page-cheap (owner, 2026-12-06): the form page on CheapInsureRates (offer 1278), tag ch1
  const PAGE_ID = Object.fromEntries(Object.entries(PAGE_LINKS).map(([k, v]) => [v, k]));
  const isPageId = (id) => Object.prototype.hasOwnProperty.call(PAGE_LINKS, id);
  const isLinkId = (id) => isPageId(id) || !!offerById(id);
  /* Spunkstats utm_content per landing page (owner, 2026-11-21: "c1 to track this page"). Every tap from the page goes
     out with utm_content=<tag> (only on Spunkstats links) and is saved with partner_link = <tag>, so Spunkstats reports
     and the admin Spunkstats table show that page on its own next to a (Facebook) and b (WhatsApp). */
  const PAGE_TAG = { "/compare-car-rates": "c1", "/compare-auto-insurance-green": "g1", "/compare-auto-insurance-form": "f1", "/compare-auto-insurance-cheap": "ch1" };
  const withPageTag = (u, lp) => {
    const tag = PAGE_TAG[String(lp || "")];
    if (!tag) return u;
    try { const x = new URL(u); if (!TRACKER_HOSTS.has(x.host)) return u; x.searchParams.set("utm_content", tag); return x.toString(); } catch { return u; }
  };
  // the main offer as a given landing page (?lp=) sends it: that page's own saved link, else the main link
  const offerForPage = (lp) => {
    const base = offerFor(LANDING_OFFER) || offerFor("compare");
    const pid = PAGE_ID[String(lp || "")], sv = pid ? savedLink(pid) : null;
    return base && sv ? { ...base, url: sv.a, urlWhatsapp: sv.b || "", warm: Array.isArray(sv.warm) ? sv.warm : [] } : base;
  };
  /* A link may also be a page on this site (owner, 2026-11-21: "redirect to the same site's pages until I get an offer"),
     typed in full or as a path (/auto-insurance). Only the addresses that would bounce straight back here are refused:
     /go, /out, /api, /admin, /mcp. While a link points here, taps send no InitiateCheckout to Meta (no partner click). */
  const SITE_HOST = /^(www\.)?smartratefind\.com$/i;
  const LOOP_PATH = /^\/(go|out|api|admin|mcp)(\/|$)/i;
  const isOwnSite = (u) => { try { return SITE_HOST.test(new URL(u).hostname); } catch { return false; } };
  const cleanLink = (v) => {
    let t = String(v || "").trim();
    if (!t) return "";
    if (t.startsWith("/") && !t.startsWith("//")) t = "https://smartratefind.com" + t;
    let u; try { u = new URL(t); } catch { return null; }
    if (u.protocol !== "https:" || t.length > 600) return null;
    if (SITE_HOST.test(u.hostname)) { if (LOOP_PATH.test(u.pathname)) return null; u.hostname = "smartratefind.com"; }
    return u.toString();
  };
  const CHECK_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  // Opens the link once from the server and follows its redirects (like a phone would), to show where it lands.
  const LOCAL_BASE = "http://127.0.0.1:" + (process.env.PORT || (config && config.port) || 4000);
  async function followLink(u) {
    const hops = []; let cur = u;
    try {
      for (let i = 0; i < 10; i++) {
        // a page on this site: ask this server directly (the bot block would refuse the server's own public IP)
        const own = isOwnSite(cur), x = new URL(cur);
        const r = await fetch(own ? LOCAL_BASE + x.pathname + x.search : cur, { redirect: "manual", headers: { "User-Agent": CHECK_UA, Accept: "text/html,*/*" }, signal: AbortSignal.timeout(7000) });
        const host = own ? "smartratefind.com (this site)" : x.host, loc = r.headers.get("location");
        hops.push({ host, status: r.status });
        try { await r.body?.cancel(); } catch {}
        if (r.status >= 300 && r.status < 400 && loc) { cur = new URL(loc, cur).toString(); continue; }
        return { ok: r.status < 400, status: r.status, finalHost: own ? "smartratefind.com" + x.pathname : host, final: cur.split(/[?#]/)[0].slice(0, 200), hops,
          tracked: TRACKER_HOSTS.has(new URL(u).host), internal: isOwnSite(u) };   // Spunkstats link: our click id rides along
      }
      return { ok: false, error: "too many redirects", hops, tracked: TRACKER_HOSTS.has(new URL(u).host) };
    } catch (e) { return { ok: false, error: e && e.name === "TimeoutError" ? "no answer within 7 seconds" : String((e && e.message) || e).slice(0, 120), hops }; }
  }
  // where each link address landed the last time it was tested or checked (80 newest kept)
  const checksGet = () => { const m = readJson("partner_link_checks", {}); return m && typeof m === "object" && !Array.isArray(m) ? m : {}; };
  const checksPut = (pairs) => {
    const m = checksGet(), at = new Date().toISOString();
    for (const [url, r] of pairs) if (url && r) m[url] = { ok: !!r.ok, status: r.status || 0, finalHost: r.finalHost || "", error: r.error || "",
      hops: (r.hops || []).slice(0, 10), tracked: r.tracked, at };
    const keep = Object.keys(m).sort((x, y) => String(m[y].at).localeCompare(String(m[x].at))).slice(0, 80), out = {};
    keep.forEach((k) => { out[k] = m[k]; });
    setSetting("partner_link_checks", JSON.stringify(out));
  };
  const linkStats = (urls, landing) => {   // landing: count only taps from that page (a page link)
    urls = [...new Set(urls.filter(Boolean))];
    if (!urls.length) return { clicks: 0, fills: 0 };
    try {
      const r = db.prepare(`SELECT COUNT(DISTINCT c.id) clicks, COUNT(DISTINCT x.id) fills FROM ins_offer_clicks c
        LEFT JOIN ins_conversions x ON x.click_id = c.click_id AND c.click_id <> '' AND x.status <> 'rejected'
        WHERE c.partner_url IN (${urls.map(() => "?").join(",")})${landing ? " AND c.landing = ?" : ""}`).get(...urls, ...(landing ? [landing] : []));
      return { clicks: r.clicks || 0, fills: r.fills || 0 };
    } catch { return { clicks: 0, fills: 0 }; }
  };
  const verticalOf = (id) => { for (const [vk, v] of Object.entries(VERTICALS)) if (v.offers.some((o) => o.id === id)) return vk; return ""; };
  const OFFERS_PAGE = { "auto-insurance": "/offers/auto-insurance (after the car rates form on Home and /auto-insurance)",
    "auto-warranty": "/offers/auto-warranty (after the auto warranty form)", "home-improvement": "/offers/home-improvement (after the home improvement form)" };
  const pagesFor = (id) => {
    if (isPageId(id)) return [PAGE_LINKS[id]];
    const main = ["/compare-car-rates", "/compare-auto-insurance", "/your-quotes (WhatsApp link)", "/your-request (WhatsApp template link)"]
      .filter((pg) => !PAGE_ID[pg] || !savedLink(PAGE_ID[pg])).map((pg) => (PAGE_ID[pg] ? pg + " (until it has its own link)" : pg));
    return (id === LANDING_OFFER ? main : []).concat(OFFERS_PAGE[verticalOf(id)] ? [OFFERS_PAGE[verticalOf(id)]] : []);
  };
  function linkState(id = LANDING_OFFER) {
    if (isPageId(id)) {
      const sv = savedLink(id), m = linkState(LANDING_OFFER).current, hist = readJson(histKey(id), []), pg = PAGE_LINKS[id];
      const cur = sv ? { a: sv.a, b: sv.b || "", name: sv.name || "", since: sv.at || "", finalHost: sv.finalHost || "", warm: sv.warm || [], saved: true, follows: false }
        : { a: m.a, b: m.b || "", name: "", since: "", finalHost: m.finalHost || "", warm: m.warm || [], saved: false, follows: true };
      return { id, name: pg, label: pg, main: false, page: true, usedOn: pagesFor(id),
        current: { ...cur, ...linkStats([cur.a, cur.b], pg) }, builtIn: { a: m.a, b: m.b || "" },
        history: (Array.isArray(hist) ? hist : []).slice(0, 20).map((h) => ({ ...h, ...linkStats([h.a, h.b], pg) })) };
    }
    const bi = offerById(id) || {}, sv = savedLink(id), main = id === LANDING_OFFER;
    const cur = sv ? { a: sv.a, b: main ? sv.b || "" : "", name: sv.name || "", since: sv.at || "", finalHost: sv.finalHost || "", warm: sv.warm || [], saved: true }
      : { a: bi.url || "", b: main ? bi.urlWhatsapp || "" : "", name: "", since: "", finalHost: "", warm: bi.warm || [], saved: false };
    const hist = readJson(histKey(id), []);
    return {
      id, name: bi.adminName || bi.name || id, label: bi.name || id, main, usedOn: pagesFor(id),
      current: { ...cur, ...linkStats([cur.a, cur.b]) },
      builtIn: { a: bi.url || "", b: main ? bi.urlWhatsapp || "" : "" },
      history: (Array.isArray(hist) ? hist : []).slice(0, 20).map((h) => ({ ...h, ...linkStats([h.a, h.b]) })),
    };
  }
  // every partner link a visitor can reach: the main link plus each live partner button on the offers pages
  function overview() {
    const ck = checksGet(), rows = [];
    for (const [vk, v] of Object.entries(VERTICALS)) {
      if (v.hidden) continue;
      for (const o of v.offers) {
        if (o.paused) continue;
        const st = linkState(o.id), c = st.current, prev = st.history[0];
        rows.push({ id: o.id, name: st.name, label: st.label, main: st.main, vertical: vk, verticalLabel: v.label, pages: st.usedOn,
          a: c.a, b: c.b, saved: c.saved, since: c.since, check: ck[c.a] || null, checkB: c.b && c.b !== c.a ? ck[c.b] || null : null,
          prev: prev ? { a: prev.a, b: prev.b || "", name: prev.name || "", to: prev.to, builtIn: !!prev.builtIn } : null,
          clicks: c.clicks, fills: c.fills });
        if (o.id === LANDING_OFFER) for (const pid of Object.keys(PAGE_LINKS)) {
          const ps = linkState(pid), pc = ps.current, pp = ps.history[0];
          rows.push({ id: pid, name: ps.name, label: ps.label, main: false, page: true, vertical: vk, verticalLabel: v.label, pages: ps.usedOn,
            a: pc.a, b: pc.b, saved: pc.saved, follows: pc.follows, since: pc.since, check: ck[pc.a] || null, checkB: pc.b && pc.b !== pc.a ? ck[pc.b] || null : null,
            prev: pp ? { a: pp.a, b: pp.b || "", name: pp.name || "", to: pp.to, builtIn: !!pp.builtIn, follows: !!pp.follows } : null,
            clicks: pc.clicks, fills: pc.fills });
        }
      }
    }
    const single = String(getSetting("clickout_url") || process.env.CLICKOUT_URL || "").trim();
    return { rows, formRoute: single ? { mode: "single", url: single } : { mode: "offers" } };
  }
  const plPayload = (id) => ({ main: linkState(LANDING_OFFER), all: overview(), master: masterState(), statsSince: "2026-11-21",
    ...(id && id !== LANDING_OFFER && isLinkId(id) ? { target: linkState(id) } : {}) });
  function saveLink(id, next) {   // next = null: back to the link built into offers-data.js
    const prev = linkState(id).current, now = new Date().toISOString();
    if (next && prev.a === next.a && (prev.b || "") === (next.b || "")) return;
    let hist = readJson(histKey(id), []);
    if (!Array.isArray(hist)) hist = [];
    if (prev.a) hist.unshift({ a: prev.a, b: prev.b || "", name: prev.name || "", from: prev.since || "", to: now, builtIn: !prev.saved,
      follows: isPageId(id) && !prev.saved, warm: prev.warm || [], finalHost: prev.finalHost || "" });
    setSetting(histKey(id), JSON.stringify(hist.slice(0, 20)));
    setSetting(linkKey(id), next ? JSON.stringify({ ...next, at: now }) : "");
    console.log("[partner-link] " + id + ": " + (next ? "swapped to " + next.a + (next.b ? " / " + next.b : "") : "back to the built-in link"));
  }
  /* MASTER SWAP (owner, 2026-11-21: "a master swap that swaps all links to one, and later swaps them back to what they
     were"). Every live partner link (main link + WhatsApp + each offers-page button) goes to one link in one go. What each
     was before is kept in partner_link_master; "Swap all back" puts every one back exactly (saved link or built-in).
     A second master swap while one is on keeps the first "before", so swap back always returns to the pre-master state. */
  function masterState() {
    const m = readJson("partner_link_master", null);
    return m && m.a ? { active: true, a: m.a, name: m.name || "", at: m.at || "", count: Object.keys(m.before || {}).length } : { active: false };
  }
  function masterSwap(next) {
    const m = readJson("partner_link_master", null), rows = overview().rows;
    let before = m && m.before && typeof m.before === "object" ? m.before : null;
    if (!before) {
      before = {};
      for (const r of rows) { const sv = savedLink(r.id);
        before[r.id] = sv ? { saved: true, a: sv.a, b: sv.b || "", name: sv.name || "", warm: sv.warm || [], finalHost: sv.finalHost || "" } : { saved: false }; }
    }
    for (const r of rows) saveLink(r.id, { a: next.a, b: "", name: next.name || "Master swap", warm: r.id === LANDING_OFFER || isPageId(r.id) ? next.warm : [], finalHost: next.finalHost });
    setSetting("partner_link_master", JSON.stringify({ a: next.a, name: next.name || "", at: new Date().toISOString(), before }));
    console.log("[partner-link] master swap: " + rows.length + " links -> " + next.a);
    return rows.length;
  }
  function masterRestore() {
    const m = readJson("partner_link_master", null);
    if (!m || !m.before) return 0;
    let n = 0;
    for (const [id, b] of Object.entries(m.before)) {
      if (!isLinkId(id)) continue;
      saveLink(id, b && b.saved ? { a: b.a, b: b.b || "", name: b.name || "", warm: b.warm || [], finalHost: b.finalHost || "" } : null);
      n++;
    }
    setSetting("partner_link_master", "");
    console.log("[partner-link] master swap off: " + n + " links back to what they were");
    return n;
  }

  /* (Off, see LANDING_LEAD_FROM_SERVER.) Lead to a landing page's own pixel (LANDING_PIXEL): for each partner conversion whose tap went to such a
     pixel, once per tap (event_id lead_<click id>), dated when the conversion happened. Spunkstats keeps
     sending its own Lead to the pixel set in Spunkstats. Meta takes events up to 7 days old. */
  let leadsBusy = false;
  async function sendLandingLeads() {
    if (!LANDING_LEAD_FROM_SERVER || leadsBusy) return; leadsBusy = true;
    try {
      const since = new Date(Date.now() - 7 * 86400000 + 3600000).toISOString();
      const rows = db.prepare(`SELECT x.id, x.at, x.payout, x.click_id, MAX(c.pixel) pixel, MAX(c.ip) ip, MAX(c.ua) ua, MAX(c.fbp) fbp,
          MAX(c.fbc) fbc, MAX(c.session_id) sid, MAX(c.landing) landing, MAX(c.capi_status) capi_status
        FROM ins_conversions x JOIN ins_offer_clicks c ON c.click_id = x.click_id AND x.click_id <> ''
        WHERE x.capi_lead IS NULL AND x.status <> 'rejected' AND x.at >= ? AND COALESCE(c.pixel, '') <> ''
        GROUP BY x.id ORDER BY x.at`).all(since);
      const mark = db.prepare("UPDATE ins_conversions SET capi_lead = ? WHERE id = ?");
      const sentFor = db.prepare("SELECT 1 FROM ins_conversions WHERE click_id = ? AND capi_lead = 'sent' LIMIT 1");
      for (const r of rows) {
        if (sentFor.get(r.click_id)) { mark.run("dup", r.id); continue; }            // one Lead per tap
        if (r.capi_status === "skipped") { mark.run("skipped", r.id); continue; }  // visitor opted out: nothing to Meta
        const t = Math.floor(Date.parse(r.at) / 1000) || undefined;
        const res = await sendCapiEvent({ config, pixelId: r.pixel, eventName: "Lead", eventId: "lead_" + r.click_id, eventTime: t,
          eventSourceUrl: "https://smartratefind.com" + (r.landing || "/"),
          user: { country: "us", ip: r.ip || "", userAgent: r.ua || "", fbp: r.fbp || "", fbc: r.fbc || "", sessionId: r.sid || "" },
          custom: { content_name: "compare_age_clickout", content_category: "auto_insurance", value: Number(r.payout) || 0, currency: "USD" } });
        mark.run(res && res.ok ? "sent" : res && res.skipped ? "skipped" : "failed", r.id);
      }
    } catch (e) { console.error("[offers] landing Lead failed:", e.message); }
    finally { leadsBusy = false; }
  }
  const postbackKey = () => {
    let k = getSetting("postback_key");
    if (!k) { k = crypto.randomBytes(18).toString("base64url"); setSetting("postback_key", k); }
    return k;
  };
  const statusOf = (v) => {
    const x = String(v || "").toLowerCase().trim();
    if (!x || /^(1|approved?|accepted|paid|confirmed|valid|success|converted|sale|lead)$/.test(x)) return "approved";
    if (/^(0|rejected?|reversed?|declined|invalid|fraud|chargeback|cancel(l)?ed|refunded|scrub(bed)?)$/.test(x)) return "rejected";
    return "pending";
  };   // whatsapp | meta | other (lead-source.js)
  // where a partner click came from: the click's own tags, the Meta click cookie, then the visit's first touch
  const setSource = (cid, offerId, q, req, detail) => {
    if (!cid) return;
    try { db.prepare("UPDATE ins_offer_clicks SET source = ? WHERE click_id = ? AND offer_id = ?").run(
      sourceFor(db, { utm_source: q.get("utm_source"), utm_medium: q.get("utm_medium"), fbclid: q.get("fbclid"), fbc: readCookie(req, "_fbc"),
        session_id: q.get("sid"), detail, referrer: req.headers.referer }), cid, offerId); } catch {}
  };   // e.g. the age range picked on /compare-auto-insurance
  const qClick = db.prepare(`INSERT INTO ins_offer_clicks (id, created_at, offer_id, vertical, click_id, session_id,
    utm_source, utm_campaign, utm_content, ip, ua) VALUES (:id, :created_at, :offer_id, :vertical, :click_id, :session_id,
    :utm_source, :utm_campaign, :utm_content, :ip, :ua)`);

  function publicList(key) {
    const v = VERTICALS[key];
    if (!v || v.hidden) return null;
    const others = Object.entries(VERTICALS).filter(([, x]) => !x.hidden).map(([k, x]) => ({ key: k, label: x.label }));
    return {
      vertical: key, label: v.label, title: v.title, heading: v.heading, intro: v.intro, disclosure: v.disclosure, others,
      offers: v.offers.filter((o) => !o.paused).map((o) => ({
        id: o.id, name: o.name, cta: o.cta, tagline: o.tagline || "", features: o.features || [], fine: o.fine || "",
        badge: o.badge || "", monogram: o.monogram || "", logo: o.logo ? "/assets/partners/" + o.logo : "", href: "/out/" + o.id,
      })),
    };
  }

  /* Spunkstats conversion API (TrafficManager): pulls the affiliate conversion log every 10 minutes instead of
     waiting for a postback (the organisation doesn't allow postbacks). Docs: dashboard.spunkstats.net/en/help/api/offerConversions.
     Auth is two headers, x-user-id and x-api-key, saved from admin (the key is never sent back to the browser).
     Each conversion is saved once by its Spunkstats id; a later pull updates its status (Pending -> Approved / Canceled)
     and payout. Our click id rides on the partner link as subid, so it ties the conversion to the click. */
  const SPK_BASE = process.env.SPK_API_BASE || "https://dashboard.spunkstats.net/api/v1";
  const spk = { lastAt: "", lastOk: null, lastError: "", lastNew: 0, lastSeen: 0, running: false };
  const nyIso = (v) => {   // "2026-11-19 10:48:17" in New York time -> UTC ISO
    const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)/.exec(String(v || ""));
    if (!m) return new Date().toISOString();
    const asUtc = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric",
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(asUtc)).map((x) => [x.type, x.value]));
    const shown = Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    return new Date(asUtc + (asUtc - shown)).toISOString();
  };
  const ourClick = (v) => {
    const id = String(v || "");
    if (!/^[A-Za-z0-9_-]{2,80}$/.test(id)) return "";
    try { if (db.prepare("SELECT 1 FROM ins_offer_clicks WHERE click_id = ? LIMIT 1").get(id)) return id; } catch {}
    try { if (db.prepare("SELECT 1 FROM clickouts WHERE click_id = ? LIMIT 1").get(id)) return id; } catch {}
    return "";
  };
  async function spkSync(days = 3) {
    const uid = getSetting("spk_user_id"), key = getSetting("spk_api_key");
    if (!uid || !key) return { ok: false, error: "not_connected" };
    if (spk.running) return { ok: false, error: "busy" };
    spk.running = true;
    try {
      const now = Math.floor(Date.now() / 1000), start = now - Math.min(Math.max(days, 1), 90) * 86400;
      const fields = "id,status,timestamp,click_date,clickid,payout,event,offer_id,offer_name,cc,subid,subid2,utm_source,utm_content";
      const r = await fetch(`${SPK_BASE}/offerConversions/${start}/${now + 300}/?fields=${fields}&limit=10000`,
        { headers: { "x-api-key": key, "x-user-id": uid, accept: "application/json" }, signal: AbortSignal.timeout(25000) });
      const text = await r.text();
      let rows; try { rows = JSON.parse(text); } catch { rows = null; }
      if (!r.ok || !Array.isArray(rows)) throw new Error(`Spunkstats answered ${r.status}: ${String((rows && (rows.error || rows.message)) || text).slice(0, 160)}`);
      const exists = db.prepare("SELECT 1 FROM ins_conversions WHERE dedupe = ?");
      const up = db.prepare(`INSERT INTO ins_conversions (id, at, dedupe, click_id, network_click_id, status, payout, currency, offer, raw, ip)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, 'spunkstats-api')
        ON CONFLICT(dedupe) DO UPDATE SET status = excluded.status, payout = excluded.payout, raw = excluded.raw,
          click_id = CASE WHEN COALESCE(ins_conversions.click_id, '') = '' THEN excluded.click_id ELSE ins_conversions.click_id END`);
      let added = 0;
      for (const c of rows) {
        if (!c || c.id == null) continue;
        const dedupe = "spk:" + String(c.id).slice(0, 80);
        if (!exists.get(dedupe)) added++;
        const st = /^approved$/i.test(c.status) ? "approved" : /^cancel/i.test(c.status) ? "rejected" : "pending";
        up.run("cv_" + crypto.randomBytes(9).toString("base64url"), nyIso(c.timestamp), dedupe, ourClick(c.subid), clip(c.clickid, 80), st,
          Number(c.payout) || 0, clip([c.offer_id, c.offer_name].filter(Boolean).join(" "), 200), JSON.stringify(c).slice(0, 4000));
      }
      Object.assign(spk, { lastAt: new Date().toISOString(), lastOk: true, lastError: "", lastNew: added, lastSeen: rows.length });
      if (added) console.log(`[spunkstats] ${added} new conversion(s), ${rows.length} in the last ${days} day(s)`);
      sendLandingLeads().catch(() => {});
      return { ok: true, seen: rows.length, added };
    } catch (e) {
      Object.assign(spk, { lastAt: new Date().toISOString(), lastOk: false, lastError: String(e.message || e).slice(0, 200) });
      console.error("[spunkstats] sync failed:", spk.lastError);
      return { ok: false, error: spk.lastError };
    } finally { spk.running = false; }
  }
  // every 10 minutes (and once shortly after start, looking back 30 days so older conversions come in too)
  if (!process.env.SPK_SYNC_OFF) {
    setTimeout(() => { spkSync(30).catch(() => {}); }, 20000).unref?.();
    setInterval(() => { spkSync(3).catch(() => {}); }, 10 * 60000).unref?.();
  }
  const spkStatus = () => ({ connected: !!(getSetting("spk_user_id") && getSetting("spk_api_key")), userId: getSetting("spk_user_id") || "",
    lastAt: spk.lastAt, lastOk: spk.lastOk, lastError: spk.lastError, lastNew: spk.lastNew, lastSeen: spk.lastSeen,
    total: (() => { try { return db.prepare("SELECT COUNT(*) n FROM ins_conversions WHERE dedupe LIKE 'spk:%'").get().n; } catch { return 0; } })() });

  async function handle(req, res, method, url, ip) {
    const path = url.split("?")[0];
    const qs = url.includes("?") ? url.slice(url.indexOf("?")) : "";
    // Credit cards (2026-11-16) and debt relief (2026-11-21, no financial services on the site) were removed:
    // old links and ads land on the home page.
    if (method === "GET" && /^\/(offers|get-quotes)\/(credit-cards|debt-relief)\/?$/.test(path)) { res.writeHead(301, { Location: "/" + qs }); res.end(); return true; }
    if (method === "GET" && path === "/get-quotes/auto-insurance") { res.writeHead(302, { Location: "/auto-insurance" + qs }); res.end(); return true; }
    if (method === "GET" && path.startsWith("/offers/")) {
      const v = path.slice("/offers/".length).replace(/\/+$/, "");
      if (VERTICALS[v] && !allowed(req, v)) { res.writeHead(302, { Location: formUrl(v) + qs, "Cache-Control": "no-store" }); res.end(); return true; }
      return false;   // page itself is served by PAGES (src/offers.html)
    }
    if (method === "GET" && path.startsWith("/api/offers/")) {
      const key = path.slice("/api/offers/".length);
      const d = publicList(key);
      if (!d) { send(res, 404, { error: "not_found" }); return true; }
      if (!allowed(req, key)) { send(res, 403, { error: "form_required", form: formUrl(key) }, { "Cache-Control": "no-store" }); return true; }
      send(res, 200, d, { "Cache-Control": "private, no-store" });
      return true;
    }
    if (method === "GET" && (path === LOCK_PATH || path === LOCK_PATH + "/")) { sendLock(res); return true; }
    if (method === "GET" && path.startsWith("/out/")) {
      if (isLockedOut(req)) { sendLock(res); return true; }
      const o = offerFor(path.slice(5));
      if (!o || VERTICALS[o.vertical]?.hidden || !/^https:\/\//.test(o.url)) { res.writeHead(302, { Location: "/" }); res.end(); return true; }
      if (!allowed(req, o.vertical)) { res.writeHead(302, { Location: formUrl(o.vertical), "Cache-Control": "no-store" }); res.end(); return true; }
      const q = new URL(url, "http://x").searchParams;
      try {
        const rowId = "oc_" + crypto.randomBytes(9).toString("base64url");
        qClick.run({ id: rowId, created_at: new Date().toISOString(),
          offer_id: o.id, vertical: o.vertical, click_id: safeId(q.get("cid")), session_id: safeId(q.get("sid")),
          utm_source: clip(q.get("utm_source")), utm_campaign: clip(q.get("utm_campaign"), 200), utm_content: clip(q.get("utm_content"), 200),
          ip: clip(ip, 64), ua: clip(req.headers["user-agent"], 300) });
        db.prepare("UPDATE ins_offer_clicks SET partner_url = ? WHERE id = ?").run(o.url, rowId);
        setSource(safeId(q.get("cid")), o.id, q, req, "");
      } catch (e) { console.error("[offers] click record failed:", e.message); }
      res.writeHead(302, { Location: withClickId(withMetaIds(o.url, req), safeId(q.get("cid"))), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer-when-downgrade" });
      res.end();
      return true;
    }
    /* /compare-auto-insurance and /your-quotes: the buttons go straight to the landing-page partner link
       (LANDING_OFFER; the page asks its one question itself, so there is no form gate here). Records the click. */
    /* The landing pages fetch this on load, then send the visitor straight to the partner link on tap (no stop
       at /go/compare) and pre-open connections to the hosts that link redirects through. */
    if (method === "GET" && path === "/api/landing-offer") {
      const sp = new URL(url, "http://x").searchParams;
      const lp = sp.get("lp"), o = offerForPage(lp);
      const ok = o && /^https:\/\//.test(o.url) && !isLockedOut(req);
      const pick = ok ? linkFor(o, isWaQ(sp)) : null;
      // a test / team visitor (quietFor): the page sends Meta nothing on the tap. The page sends its sid and its utm_source as src.
      const quiet = ok && !isOwnSite(pick.url) ? await quietWithin(quietFor(ip, safeId(sp.get("sid")), clip(sp.get("src"))), 1200) : "";
      send(res, 200, ok ? { url: withPageTag(pick.url, lp), link: PAGE_TAG[lp] || pick.link, warm: Array.isArray(o.warm) ? o.warm : [],
        ...(isOwnSite(pick.url) ? { internal: true } : {}), ...(quiet ? { quiet: true } : {}) } : { url: "" }, { "Cache-Control": "private, no-store" });
      return true;
    }
    // GET: the redirect (fallback when the page couldn't load the link). POST ?beacon=1: record only (sendBeacon on tap).
    if ((method === "GET" || method === "POST") && (path === "/go/compare" || path === "/go/compare/")) {
      if (isLockedOut(req)) { if (method === "POST") { res.writeHead(204); res.end(); } else sendLock(res); return true; }
      const o = offerForPage(new URL(url, "http://x").searchParams.get("lp"));
      if (!o || !/^https:\/\//.test(o.url)) { res.writeHead(302, { Location: new URL(url, "http://x").searchParams.get("lp") === "/compare-car-rates" ? "/" : "/auto-insurance" }); res.end(); return true; }
      const q = new URL(url, "http://x").searchParams;
      const age = ["18-34", "35-44", "45-54", "55-64", "65+"].includes(q.get("age")) ? q.get("age") : "";
      let quiet = "";
      try {
        qClick.run({ id: "oc_" + crypto.randomBytes(9).toString("base64url"), created_at: new Date().toISOString(),
          offer_id: o.id, vertical: o.vertical, click_id: safeId(q.get("cid")), session_id: safeId(q.get("sid")),
          utm_source: clip(q.get("utm_source")), utm_campaign: clip(q.get("utm_campaign"), 200), utm_content: clip(q.get("utm_content"), 200),
          ip: clip(ip, 64), ua: clip(req.headers["user-agent"], 300) });
        const detail = age ? "age " + age : q.get("from") === "whatsapp" ? "whatsapp" : q.get("from") === "offer" ? "offer" : "";   // /your-quotes sends from=whatsapp; the exclusive-offer banner from=offer
        if (detail) db.prepare("UPDATE ins_offer_clicks SET detail = ? WHERE click_id = ? AND offer_id = ?").run(detail, safeId(q.get("cid")), o.id);
        db.prepare("UPDATE ins_offer_clicks SET partner_link = ?, partner_url = ? WHERE click_id = ? AND offer_id = ?").run(PAGE_TAG[q.get("lp")] || linkFor(o, isWaQ(q)).link, linkFor(o, isWaQ(q)).url, safeId(q.get("cid")), o.id);
        if (LANDING_PATHS.has(q.get("lp"))) db.prepare("UPDATE ins_offer_clicks SET landing = ? WHERE click_id = ? AND offer_id = ?").run(q.get("lp"), safeId(q.get("cid")), o.id);
        const lpPixel = LANDING_PIXEL[q.get("lp")] || "";
        if (lpPixel) db.prepare("UPDATE ins_offer_clicks SET pixel = ?, fbp = ?, fbc = ? WHERE click_id = ? AND offer_id = ?")
          .run(lpPixel, clip(readCookie(req, "_fbp"), 200), clip(readCookie(req, "_fbc") || (q.get("fbclid") ? "fb.1." + Date.now() + "." + clip(q.get("fbclid"), 500) : ""), 700), safeId(q.get("cid")), o.id);
        setSource(safeId(q.get("cid")), o.id, q, req, detail);
        const cid = safeId(q.get("cid"));
        // the page sends the link it is about to open (pl); its fbp / fbc are what the partner (and so Spunkstats' Lead) got
        let sentFbc = "";
        const pl = String(q.get("pl") || "").slice(0, 2000);
        if (pl && cid) { try { const pu = new URL(pl);
          if (pu.protocol === "https:" && (TRACKER_HOSTS.has(pu.host) || pu.host === new URL(linkFor(o, isWaQ(q)).url).host)) {
            const fp = clip(pu.searchParams.get("fbp"), 200), fc = clip(pu.searchParams.get("fbc"), 700); sentFbc = fc;
            db.prepare("UPDATE ins_offer_clicks SET partner_link_sent = ?, fbp = CASE WHEN ? <> '' THEN ? ELSE fbp END, fbc = CASE WHEN ? <> '' THEN ? ELSE fbc END WHERE click_id = ? AND offer_id = ?")
              .run(pu.toString(), fp, fp, fc, fc, cid, o.id);
          } } catch {} }
        /* One InitiateCheckout per visit (fix 2026-12-01: Back + tap again sent Meta a second checkout with a new id).
           The page keeps the visit's first click id and sends it as eid on every tap; that is Meta's event id, the
           same one the browser pixel used. A later tap (eid = an earlier tap we already recorded) sends nothing to
           Meta. Each tap keeps its own cid, so the partner postback still matches exactly one click row. */
        const eid = safeId(q.get("eid")) || cid;
        let repeat = false;
        if (cid && eid !== cid) { try { repeat = !!db.prepare("SELECT 1 FROM ins_offer_clicks WHERE click_id = ? LIMIT 1").get(eid); } catch {} }
        // test / team visitor: usually known already from the page's /api/landing-offer call (cached per IP)
        if (cid) quiet = await quietWithin(quietFor(ip, safeId(q.get("sid")), clip(q.get("utm_source"))), 1500);
        if (cid) {
          const mark = (st) => { try { db.prepare("UPDATE ins_offer_clicks SET capi_status = ? WHERE click_id = ? AND offer_id = ?").run(st, cid, o.id); } catch {} };
          if (isOwnSite(linkFor(o, isWaQ(q)).url)) mark("internal");   // holding page on this site: no partner click for Meta
          else if (quiet) { mark("test"); console.log("[offers] test tap, nothing sent to Meta:", cid, quiet); }   // test / team visitor
          else if (q.get("ic") === "0") mark("partial");   // form page hand-off before the form was finished: no checkout to Meta (owner, 2026-12-07: pixel for sales, not clicks)
          else if (repeat) mark("repeat");   // same visitor tapped again: Meta already has this checkout
          else if (isOptedOut(req)) mark("skipped");   // Global Privacy Control: nothing goes to Meta
          else {
            let fbc = readCookie(req, "_fbc") || sentFbc;
            const fbclid = clip(q.get("fbclid"), 500);
            if (!fbc && fbclid) fbc = "fb.1." + Date.now() + "." + fbclid;
            sendCapiEvent({ config, pixelId: lpPixel || undefined, eventName: "InitiateCheckout", eventId: eid, eventSourceUrl: clip(req.headers.referer, 500) || undefined,
              user: { country: "us", ip: clip(ip, 64), userAgent: clip(req.headers["user-agent"], 300), fbp: readCookie(req, "_fbp"), fbc, sessionId: safeId(q.get("sid")) },
              custom: { content_name: detail === "whatsapp" ? "whatsapp_quotes_clickout" : "compare_age_clickout", content_category: "auto_insurance", ...(age ? { age_range: age } : {}) } })
              .then((r) => mark(r && r.ok ? "sent" : r && r.skipped ? "skipped" : "failed")).catch(() => mark("failed"));
          }
        }
      } catch (e) { console.error("[offers] compare click record failed:", e.message); }
      if (method === "POST" || q.get("beacon") === "1") { res.writeHead(204, { "Cache-Control": "no-store" }); res.end(); return true; }
      const plain = withPageTag(linkFor(o, isWaQ(q)).url, q.get("lp"));
      const dest = withClickId(quiet ? plain : withMetaIds(plain, req, clip(q.get("fbclid"), 500)), safeId(q.get("cid")));   // a test tap carries no Meta ids
      if (safeId(q.get("cid")) && /^https:/.test(dest)) { try { const du = new URL(dest);
        db.prepare("UPDATE ins_offer_clicks SET partner_link_sent = ?, fbp = CASE WHEN ? <> '' THEN ? ELSE fbp END, fbc = CASE WHEN ? <> '' THEN ? ELSE fbc END WHERE click_id = ? AND offer_id = ?")
          .run(dest, clip(du.searchParams.get("fbp"), 200), clip(du.searchParams.get("fbp"), 200), clip(du.searchParams.get("fbc"), 700), clip(du.searchParams.get("fbc"), 700), safeId(q.get("cid")), o.id); } catch {} }
      res.writeHead(302, { Location: dest, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer-when-downgrade" });
      res.end();
      return true;
    }
    /* Affiliate network postback: Spunkstats (or the network) calls this when a click converts.
       GET or POST /api/postback/conversion?key=<secret>&click_id=<our s1>&payout=<amount>&status=<approved|rejected|...>&txid=<their id>
       Accepts the common names for each field. Always answers 200 "ok" for a valid key, so the network doesn't retry forever. */
    if ((method === "GET" || method === "POST") && (path === "/api/postback/conversion" || path === "/api/postback/conversion/")) {
      const q = new URL(url, "http://x").searchParams;
      if (method === "POST") {
        const body = await new Promise((r) => { let d = ""; req.on("data", (c) => { d += c; if (d.length > 20000) req.destroy(); }); req.on("end", () => r(d)); req.on("error", () => r("")); });
        try { const j = JSON.parse(body); for (const [k, v] of Object.entries(j || {})) if (!q.has(k)) q.set(k, String(v)); }
        catch { for (const [k, v] of new URLSearchParams(body)) if (!q.has(k)) q.set(k, v); }
      }
      const given = q.get("key") || q.get("secret") || q.get("token") || "";
      const want = postbackKey();
      if (!given || given.length !== want.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want))) {
        res.writeHead(403, { "Content-Type": "text/plain" }); res.end("bad key"); return true;
      }
      const pick = (...names) => { for (const n of names) { const v = q.get(n); if (v && !/^[#{].*[#}]$/.test(v)) return clip(v, 200); } return ""; };   // skip unfilled macros like {s1} or #s1#
      const ours = pick("click_id", "clickid", "cid", "s1", "sub1", "subid", "sub_id", "aff_sub", "aff_click_id");
      // ours only if it is a click we actually recorded
      let clickId = "";
      if (/^[A-Za-z0-9_-]{2,80}$/.test(ours)) {
        try { if (db.prepare("SELECT 1 FROM ins_offer_clicks WHERE click_id = ? LIMIT 1").get(ours)) clickId = ours; } catch {}
        if (!clickId) { try { if (db.prepare("SELECT 1 FROM clickouts WHERE click_id = ? LIMIT 1").get(ours)) clickId = ours; } catch {} }
      }
      const netId = pick("txid", "transaction_id", "conversion_id", "network_click_id", "s2", "spk", "lead_id", "id");
      const status = statusOf(pick("status", "conversion_status", "state"));
      const payoutRaw = pick("payout", "amount", "revenue", "price", "commission", "value");
      const payout = Number(String(payoutRaw).replace(/[^0-9.\-]/g, "")) || 0;
      // a report with nothing filled in (e.g. the link opened by hand, every {macro} left as is) is not a conversion
      if (!ours && !netId && !payoutRaw) { res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }); res.end("ignored: no click id, transaction id or payout"); return true; }
      const dedupe = (netId || clickId || crypto.randomBytes(8).toString("hex")) + ":" + status;
      const raw = {}; for (const [k, v] of q) if (!/^(key|secret|token)$/.test(k)) raw[k] = clip(v, 200);
      try {
        db.prepare(`INSERT INTO ins_conversions (id, at, dedupe, click_id, network_click_id, status, payout, currency, offer, raw, ip)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe) DO UPDATE SET payout = excluded.payout, raw = excluded.raw`)
          .run("cv_" + crypto.randomBytes(9).toString("base64url"), new Date().toISOString(), dedupe, clickId, netId, status, payout,
            clip(pick("currency") || "USD", 8).toUpperCase(), pick("offer", "offer_id", "campaign"), JSON.stringify(raw).slice(0, 4000), clip(ip, 64));
        console.log(`[postback] conversion ${status} payout=${payout} click=${clickId || "(not ours)"}`);
        sendLandingLeads().catch(() => {});
      } catch (e) { console.error("[postback] save failed:", e.message); }
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }); res.end("ok");
      return true;
    }
    if (method === "GET" && path === "/api/admin/postback") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      const base = "https://" + String(req.headers.host || "smartratefind.com") + "/api/postback/conversion?key=" + postbackKey();
      send(res, 200, { url: base, examples: {
        curly: base + "&click_id={subid}&payout={payout}&status={status}&txid={transaction_id}",
        cake: base + "&click_id=#subid#&payout=#price#&txid=#tid#" } }, { "Cache-Control": "no-store" });
      return true;
    }
    // Spunkstats API connection: status, save user id + key, sync now (admin only; the key is write-only)
    if (path === "/api/admin/spunkstats" && (method === "GET" || method === "POST")) {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      if (method === "GET") { send(res, 200, spkStatus(), { "Cache-Control": "no-store" }); return true; }
      const body = await new Promise((r) => { let d = ""; req.on("data", (c) => { d += c; if (d.length > 5000) req.destroy(); }); req.on("end", () => r(d)); req.on("error", () => r("")); });
      let b = {}; try { b = JSON.parse(body || "{}"); } catch {}
      if (typeof b.userId === "string" && b.userId.trim()) setSetting("spk_user_id", b.userId.trim().slice(0, 80));
      if (typeof b.apiKey === "string" && b.apiKey.trim()) setSetting("spk_api_key", b.apiKey.trim().slice(0, 200));
      if (b.disconnect === true) { setSetting("spk_api_key", ""); }
      const result = b.disconnect ? { ok: true } : await spkSync(Number(b.days) || 30);
      send(res, 200, { ...spkStatus(), result }, { "Cache-Control": "no-store" });
      return true;
    }
    // Partner links (admin Home card). GET (?id=<offer>): the main link, every partner link, and that offer's details.
    // POST {checkAll:true}: open every live link once and remember where it lands. POST {check:true,id,a,b}: test new
    // links. POST {id,a,b,name,warm,finalHost}: swap that offer's link everywhere. POST {reset:true,id}: built-in link.
    if (path === "/api/admin/partner-link" && (method === "GET" || method === "POST")) {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      if (method === "GET") { send(res, 200, plPayload(new URL(url, "http://x").searchParams.get("id") || ""), { "Cache-Control": "no-store" }); return true; }
      const body = await new Promise((r) => { let d = ""; req.on("data", (c) => { d += c; if (d.length > 8000) req.destroy(); }); req.on("end", () => r(d)); req.on("error", () => r("")); });
      let b = {}; try { b = JSON.parse(body || "{}"); } catch {}
      if (b.checkAll === true) {
        const urls = [...new Set(overview().rows.flatMap((r) => [r.a, r.b]).filter(Boolean))];
        const results = await Promise.all(urls.map((u) => followLink(u)));
        checksPut(urls.map((u, i) => [u, results[i]]));
        send(res, 200, { ok: true, checked: urls.length, ...plPayload(String(b.id || "")) }, { "Cache-Control": "no-store" });
        return true;
      }
      if (b.masterRestore === true) {
        const n = masterRestore();
        send(res, 200, { ok: true, restored: n, ...plPayload(String(b.id || "")) }, { "Cache-Control": "no-store" });
        return true;
      }
      if (b.masterSwap === true) {
        const ma = cleanLink(b.a);
        if (!ma) { send(res, 400, { error: "Paste the link every partner should go to: a full https:// address, or a page on this site like /auto-insurance (not /go, /out or /api)." }); return true; }
        const mwarm = (Array.isArray(b.warm) ? b.warm : []).map((h) => String(h || "").toLowerCase().trim())
          .filter((h) => /^[a-z0-9.-]{3,100}(:\d{2,5})?$/.test(h) && !/(^|\.)smartratefind\.com$/.test(h)).slice(0, 8);
        const n = masterSwap({ a: ma, name: String(b.name || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 80), warm: [...new Set(mwarm)],
          finalHost: String(b.finalHost || "").replace(/[^a-z0-9.:-]/gi, "").slice(0, 100) });
        send(res, 200, { ok: true, swapped: n, ...plPayload(String(b.id || "")) }, { "Cache-Control": "no-store" });
        return true;
      }
      const id = String(b.id || LANDING_OFFER), main = id === LANDING_OFFER || isPageId(id);   // main: has a WhatsApp link too
      if (!isLinkId(id)) { send(res, 400, { error: "Unknown partner." }); return true; }
      if (b.reset === true) { saveLink(id, null); send(res, 200, { ok: true, ...plPayload(id) }, { "Cache-Control": "no-store" }); return true; }
      const a = cleanLink(b.a), w = main ? cleanLink(b.b) : "";
      if (!a) { send(res, 400, { error: "Paste the new link: a full https:// address, or a page on this site like /auto-insurance (not /go, /out or /api, which would loop)." }); return true; }
      if (w === null) { send(res, 400, { error: "The WhatsApp link must be a full https:// address, or leave it empty to use the same link." }); return true; }
      if (b.check === true) {
        const [ra, rb] = await Promise.all([followLink(a), w ? followLink(w) : Promise.resolve(null)]);
        checksPut([[a, ra], [w, rb]]);
        send(res, 200, { a: ra, b: rb }, { "Cache-Control": "no-store" });
        return true;
      }
      const warm = !main ? [] : (Array.isArray(b.warm) ? b.warm : []).map((h) => String(h || "").toLowerCase().trim())
        .filter((h) => /^[a-z0-9.-]{3,100}(:\d{2,5})?$/.test(h) && !/(^|\.)smartratefind\.com$/.test(h)).slice(0, 8);
      saveLink(id, { a, b: w || "", name: String(b.name || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 80), warm: [...new Set(warm)],
        finalHost: String(b.finalHost || "").replace(/[^a-z0-9.:-]/gi, "").slice(0, 100) });
      send(res, 200, { ok: true, ...plPayload(id) }, { "Cache-Control": "no-store" });
      return true;
    }
    if (method === "GET" && path === "/api/admin/offer-clicks") {
      if (!isAuthed(req)) { send(res, 401, { error: "unauthorized" }); return true; }
      const since = new Date(Date.now() - 30 * 86400000).toISOString();
      const rows = db.prepare(`SELECT vertical, offer_id, COUNT(*) clicks, MAX(created_at) last FROM ins_offer_clicks
        WHERE created_at >= ? GROUP BY vertical, offer_id ORDER BY clicks DESC`).all(since);
      send(res, 200, { since, rows }, { "Cache-Control": "no-store" });
      return true;
    }
    return false;
  }
  return { handle, verticals: Object.keys(VERTICALS) };
}
