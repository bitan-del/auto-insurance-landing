/* ==========================================================================
   TRENDING ADS — what is winning on Meta in our own categories (Ferum → Trending ads, /admin/trends).

   Scans come from the owner's own browser: the "Send to Ferum" bookmark, run on a Meta Ad Library results
   page (US, active, exact phrase, "total impressions" order — the links on /admin/trends open exactly that),
   scrolls the page like a person would, reads the ad cards and copies them; the import box here stores them.
   (An automated server-side browser was tried and dropped: Meta serves it an empty page, and getting past
   that would mean disguising automation, which we don't do.) Each scan is kept, so the rankings come from
   our own history, the same four readings deepsolv.ai publishes:

     Best performing   default; 50% placement + 25% momentum + 25% staying power
     Top impressions   placement in Meta's impressions order as a percentile of the scan (so rank 10 of 200
                       and rank 5 of 100 score the same)
     Rising momentum   percentile gained since the scan ~7 days earlier, counted only for ads now in the
                       top 40% (a new entrant counts as rising from zero)
     Sustained         share of the last 30 days' scans in which the ad sat in the top 40%; "held every
                       scan" needs at least 7 days of history before it is claimed

   Tags: Scaled (3+ copies of the same creative, or several versions), Long-running (live 30+ days),
   Rising (gained 15+ percentile points).

   Routes (admin login): /admin/trends, GET /api/admin/trends?cat=&sort=&media=, POST /api/admin/trends/import.
   ========================================================================== */

import { cleanScan, parseStart, competitorVerdict } from "./ad-verdicts.js";
import { withHeader } from "./panel-header.js";
import crypto from "node:crypto";
import { resolveFinal, checkUrl } from "./final-url.js";

export const CATEGORIES = [
  { key: "auto-insurance", label: "Auto insurance", query: "auto insurance" },
  { key: "credit-cards", label: "Credit cards", query: "credit card" },
  { key: "debt-relief", label: "Debt relief", query: "debt relief" },
  { key: "auto-warranty", label: "Auto warranty", query: "car warranty" },
  { key: "home-improvement", label: "Home improvement", query: "roof replacement" },
];
const TOP = 0.4;          // "top 40%"
const DAY = 86400000;

/* AUTOMATIC CATEGORY — a pasted scan goes to its category without anyone choosing:
     1. the category picked by hand, if any;
     2. the search words ("car insurance", "cheap auto insurance quotes", "credit card debt help"…), checked
        most-specific first, so "credit card debt relief" is Debt relief and "car warranty" is not insurance;
     3. if the search says nothing, what the ads themselves say (a clear majority only);
     4. last, the tab that was open when it was pasted.
   The answer always comes back with the reason, and the page shows it. */
const SEARCH_RULES = [
  ["debt-relief", /\bdebts?\b|\bconsolidat|\bdebt[- ]?free\b|\bsettle(ment)? (my )?(bills|loans)\b|\bcredit counsel/],
  ["auto-warranty", /\b(car|auto|vehicle|truck|extended|powertrain|bumper[- ]to[- ]bumper)\s*(warrant(y|ies)|protection( plan)?|service contracts?|repair (plan|coverage))\b|\bwarrant(y|ies)\b/],
  ["auto-insurance", /\b(car|auto|automobile|vehicle|motor|truck|driver'?s?|sr-?22|full coverage|liability)\s*(insurance|insurer|coverage|cover|policy|policies|quotes?|rates?|premiums?)\b|\binsurance\b.*\b(car|auto|vehicle|driver)s?\b/],
  ["credit-cards", /\bcredit\s*cards?\b|\b(cash ?back|balance transfer|0% (intro )?apr|rewards? cards?|secured cards?|travel cards?)\b/],
  ["home-improvement", /\b(home improvement|roof(s|ing)?|replacement windows?|windows? replacement|siding|gutters?|solar( panels?)?|bath(room)? (remodel|renovation)|walk[- ]in (tubs?|showers?)|kitchen remodel|hvac|furnace|flooring|basement waterproofing|remodel(ing)?)\b/],
];
const AD_WORDS = {
  "auto-insurance": /\b(car|auto) insurance\b|\binsurance (quotes?|rates?)\b|\bpremiums?\b|\bdrivers?\b.*\binsur/,
  "credit-cards": /\bcredit cards?\b|\bapr\b|\bcash ?back\b|\bannual fee\b|\bbalance transfer\b/,
  "debt-relief": /\bdebts?\b|\bconsolidat/,
  "auto-warranty": /\bwarrant(y|ies)\b|\bvehicle protection\b|\brepair (bills|costs)\b/,
  "home-improvement": /\broof(ing)?\b|\bwindows?\b|\bsiding\b|\bsolar\b|\bremodel\b|\bwalk[- ]in tub\b|\bgutters?\b/,
};
export function detectCategory({ picked = "", query = "", ads = [], current = "" } = {}, cats = CATEGORIES) {
  const keys = new Set(cats.map((c) => c.key));
  const label = (k) => (cats.find((c) => c.key === k) || {}).label || k;
  if (picked && keys.has(picked)) return { key: picked, how: "picked", reason: "you picked " + label(picked) };
  const q = String(query || "").toLowerCase().replace(/["“”]/g, "").replace(/\s+/g, " ").trim();
  if (q) {
    const exact = cats.find((c) => c.query.toLowerCase() === q);
    if (exact) return { key: exact.key, how: "search", reason: "the search \"" + q + "\" is " + exact.label };
    for (const [k, re] of SEARCH_RULES) if (keys.has(k) && re.test(q)) return { key: k, how: "search", reason: "the search \"" + q + "\" is about " + label(k).toLowerCase() };
  }
  const list = Array.isArray(ads) ? ads : [];
  if (list.length) {
    const hits = Object.fromEntries([...keys].map((k) => [k, 0]));
    for (const a of list) {
      const t = (Array.isArray(a && a.copy) ? a.copy.join(" ") : "").toLowerCase();
      for (const k of keys) if (AD_WORDS[k] && AD_WORDS[k].test(t)) hits[k]++;
    }
    const ranked = Object.entries(hits).sort((x, y) => y[1] - x[1]);
    const [best, n] = ranked[0], second = ranked[1] ? ranked[1][1] : 0;
    if (n >= Math.max(3, list.length * 0.3) && n >= second * 2) return { key: best, how: "ads", reason: n + " of " + list.length + " ads talk about " + label(best).toLowerCase() };
  }
  if (current && keys.has(current)) return { key: current, how: "tab", reason: "the search didn't say, so it went to the open tab, " + label(current) };
  return null;
}

/* SORT + FILTER for the ad grid — one pure function so the rules are tested, and the facet counts that fill
   the dropdowns come from the same list. Unknown values are ignored, never an error. */
/* Person-named aggregator pages: a Facebook page named like a private person ("Amanda Dawson",
   "Ryan Whitmore") that sends clicks to a quote/lead site or a click tracker instead of the person's
   own business. Lead buyers run many of these pages at once, often into the same funnel. Not flagged:
   brand partnerships ("GEICO with …"), agents ("… - State Farm Agent", or a site with their own name),
   pages that land on a carrier's own site. Returns null, or { reasons, root }. */
const BIZ_WORD = /\b(insurance|insure|insurer|agency|agent|agents|law|lawyer|lawyers|attorney|llc|inc|ltd|corp|group|auto|autos|car|cars|rate|rates|save|savings|saver|finance|financial|health|community|academy|care|stories|news|deals|club|company|solutions|services|motors|bank|capital|official|team|usa|america|american|the|of|and|for|quotes?|compare|best|cheap|direct|smart|help|center|daily|finds|insider|today|now|store|shop|media|tv|radio|ministries|church|foundation|dr|doctor|md|accident|accidents|compensation|assist|assistance|claims?|rights|relief|legal|protection|home|homes|state|farm|guide|plans?|benefits|program|support|network|hub|online|digital|global|national|united|premier|pro|experts?|reviews?|tips|info|world|life|living|money|cash|credit|loans?|debt|tax|wealth|realty|travel|fitness|beauty|kitchen|garden|pets?|kids|baby|moms?|deal|offers?|hoome|cozy)\b/i;
const NAME_PART = /^[A-Z][a-z'’]+(?:-[A-Z][a-z'’]+)?$/;
const BRAND_HOSTS = /(^|\.)(geico|progressive|statefarm|allstate|libertymutual|farmers|usaa|nationwide|travelers|travl|amfam|aaa|lemonade|thegeneral|directauto|mapfre|safeco|esurance|root|hagerty|erieinsurance|kemper|dairyland|bristolwest|metlife|thehartford|sentry|elephant|clearcover|mercuryinsurance|infinityauto)\./i;
const TRACK_HOST = /^(t|trk|track|tracking|clk|click|clicks|go|link|links|lnk|r|rd|redirect|offer|offers|lp|get|try|start)\.|(trk|clk|track|click|celatrack)[a-z0-9-]*\.[a-z]+$/i;
const LEAD_HOST = /quote|rate|polic|insur|cover|save|saving|cheap|afford|compare|deal|finds|news|consumer|guru|professor|wyze|finance|smart|offer|report|advisor|daily|trending/i;
const LEAD_COPY = /\b(zip ?code|compare (your )?rates|little[- ]known|drivers? (in|who|are)|seniors?|nurses?|teachers?|veterans?|may qualify|per month|\/mo(nth)?|as low as|takes? (only )?\d+ (seconds|minutes)|new rates|rates? (just )?dropped|overpaying|neighbou?rs|won'?t affect (your )?credit|free quotes?)\b/i;
export function personPage(advertiser) {
  const n = String(advertiser || "").replace(/\s+/g, " ").trim();
  if (!n || / with |[-–—|&@#:,0-9]|\./.test(n) || BIZ_WORD.test(n)) return null;
  const parts = n.split(" ");
  if (parts.length < 2 || parts.length > 3 || !parts.every((x, i) => NAME_PART.test(x) || (i === 1 && parts.length === 3 && /^[A-Z]\.?$/.test(x)))) return null;
  return parts;
}
const rootOf = (host) => String(host || "").toLowerCase().split(".").slice(-2).join(".");
export function personAggregator(ad) {
  const parts = personPage(ad.advertiser);
  if (!parts) return null;
  const host = String(ad.host || "").toLowerCase();
  if (!host || BRAND_HOSTS.test(host)) return null;
  const bare = host.replace(/[^a-z]/g, "");
  if (parts.some((x) => x.length >= 4 && bare.includes(x.toLowerCase().replace(/[^a-z]/g, "")))) return null;   // their own site: an agent or a creator
  const reasons = ["Page named like a person"];
  if (TRACK_HOST.test(host)) reasons.push("Lands on a click tracker (" + host + ")");
  else if (LEAD_HOST.test(rootOf(host))) reasons.push("Lands on a quote/lead site (" + host + ")");
  else reasons.push("Lands on " + host + ", not a carrier");
  const hook = String((ad.copy || []).join(" ")).match(LEAD_COPY);
  if (hook) reasons.push("Lead-gen hook: “" + hook[0] + "”");
  return { reasons, root: rootOf(host) };
}
/* Tag every person-named aggregator ad, then group them into operators: pages that land on the same
   site, joined with any other site one of those pages also uses (Amanda Dawson on two sites links them). */
function operators(ads) {
  const parent = new Map(), find = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
  const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
  const join = (a, b) => { add(a); add(b); const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  for (const a of ads) if (a.persona) join("s:" + a.persona.root, "p:" + a.advertiser);
  const groups = new Map();
  for (const a of ads) if (a.persona) {
    const k = find("s:" + a.persona.root);
    const g = groups.get(k) || { sites: new Set(), hosts: new Set(), pages: new Map() };
    g.sites.add(a.persona.root); g.hosts.add(a.host); g.pages.set(a.advertiser, (g.pages.get(a.advertiser) || 0) + 1); groups.set(k, g);
    a.persona.group = k;
  }
  return groups;
}
export function markPersonAggregators(ads) {
  for (const a of ads) a.persona = personAggregator(a);
  /* a page that also sends ads to a site carrying its own name is a real person's business or a public
     figure (an agent, a creator, a TV host), not a lead buyer's persona: drop all of its ads */
  const own = new Set(ads.filter((a) => !a.persona && personPage(a.advertiser) && a.host && !BRAND_HOSTS.test(a.host)).map((a) => a.advertiser));
  for (const a of ads) if (a.persona && own.has(a.advertiser)) a.persona = null;
  const groups = operators(ads);
  for (const a of ads) if (a.persona) {
    const g = groups.get(a.persona.group);
    a.persona.network = [...g.pages.keys()].filter((x) => x !== a.advertiser).sort();
    a.persona.sites = [...g.sites].sort();
    delete a.persona.group;
  }
  return ads;
}
export function personNetworks(ads) {
  const copy = ads.map((a) => (a.persona ? { ...a, persona: { ...a.persona } } : a));
  return [...operators(copy).values()].map((g) => ({ sites: [...g.sites].sort(), hosts: [...g.hosts].sort(),
    pages: [...g.pages.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])), ads: [...g.pages.values()].reduce((x, y) => x + y, 0) }))
    .sort((x, y) => y.pages.length - x.pages.length || y.ads - x.ads || x.sites[0].localeCompare(y.sites[0]));
}

/* Click-to-WhatsApp ads: the button says WhatsApp, or the link opens wa.me / api.whatsapp.com. Older scans kept
   the button text as the last line of the copy, so that is read too (and moved back to the button). */
const WA_HOST = /(^|\.)(wa\.me|whatsapp\.com)$/i;
const WA_LINE = /^(send whatsapp message|whatsapp|chat on whatsapp|send message on whatsapp)$/i;
export function whatsAppOf(ad) {
  let cta = String(ad.cta || ""), copy = Array.isArray(ad.copy) ? ad.copy : [];
  const last = String(copy[copy.length - 1] || "").trim();
  if (!cta && WA_LINE.test(last)) { cta = last; copy = copy.slice(0, -1); }
  let phone = "";
  try { const u = new URL(ad.url || ""); if (WA_HOST.test(u.hostname)) phone = (u.searchParams.get("phone") || (/wa\.me$/i.test(u.hostname) ? u.pathname.slice(1) : "")).replace(/\D/g, "").slice(0, 15); } catch {}
  return { wa: /whatsapp/i.test(cta) || WA_HOST.test(String(ad.host || "")), cta, copy, phone };
}
export function markWhatsApp(ads) {
  for (const a of ads) { const w = whatsAppOf(a); a.cta = w.cta; a.copy = w.copy; a.wa = w.wa; a.waPhone = w.phone; }
  return ads;
}
export function whatsAppPages(ads) {
  const m = new Map();
  for (const a of ads) if (a.wa) { const g = m.get(a.advertiser) || { page: a.advertiser, ads: 0, phones: new Set() }; g.ads++; if (a.waPhone) g.phones.add(a.waPhone); m.set(a.advertiser, g); }
  return [...m.values()].map((g) => ({ page: g.page, ads: g.ads, phones: [...g.phones] })).sort((x, y) => y.ads - x.ads || x.page.localeCompare(y.page));
}
/* The address an ad's click starts at: the full link from the scan, else the landing host's home page. */
export const srcOf = (a) => (a.url ? a.url : a.host ? "https://" + a.host + "/" : "");
/* Where the ad finally lands: "WhatsApp chat", the resolved site, or "" when not checked yet. */
export const finalHostOf = (a) => (a.wa ? "WhatsApp chat" : a.final && a.final.host ? a.final.host : "");
/* Companies an ad's final page sends people on to: carriers and comparison sites named in its links or logos,
   plus the site each offer link ends up on once it has been followed. */
export function partnersOf(a) {
  const pg = a.final && a.final.page; if (!pg) return [];
  const set = new Set(pg.brands || []);
  for (const l of pg.links || []) if (l.out && l.out.host && !l.out.err) set.add(l.out.host);
  return [...set];
}

const VERDICT_ORDER = ["WORKING", "GAINING", "LIKELY WORKING", "STEADY", "FADING", "TOO EARLY", "NOT CHECKED", "GONE"];
const AGES = { new: [0, 6], week: [7, 29], "30": [30, 1e9], "60": [60, 1e9], "90": [90, 1e9], "180": [180, 1e9] };
export function filterAds(ads, p = {}) {
  const get = (k) => String((typeof p.get === "function" ? p.get(k) : p[k]) || "").trim();
  const text = (a) => (a.advertiser + " " + (a.copy || []).join(" ") + " " + (a.cta || "") + " " + (a.host || "") + " " + finalHostOf(a) + " " + partnersOf(a).join(" ")).toLowerCase();
  const prim = (a) => String((a.copy || [])[0] || "");
  let list = ads.slice();
  const media = get("media"); if (["video", "image", "carousel"].includes(media)) list = list.filter((a) => a.media === media);
  const verdict = get("verdict").toUpperCase(); if (VERDICT_ORDER.includes(verdict)) list = list.filter((a) => a.verdict === verdict);
  const tag = get("tag"); if (["Scaled", "Long-running", "Rising", "Sustained"].includes(tag)) list = list.filter((a) => (a.tags || []).includes(tag));
  const age = AGES[get("age")]; if (age) list = list.filter((a) => a.liveDays != null && a.liveDays >= age[0] && a.liveDays <= age[1]);
  const copies = Number(get("copies")); if (copies >= 2) list = list.filter((a) => (a.dup || 1) >= copies || (copies === 2 && a.multi));
  const adv = get("advertiser"); if (adv) list = list.filter((a) => a.advertiser === adv);
  const cta = get("cta"); if (cta) list = list.filter((a) => (a.cta || "") === cta);
  const host = get("host"); if (host) list = list.filter((a) => (a.host || "") === host);
  if (get("money") === "1") list = list.filter((a) => /\$\s?\d|\d+\s?%/.test((a.copy || []).join(" ")));
  if (get("question") === "1") list = list.filter((a) => /\?/.test(prim(a)));
  if (get("persona") === "1") list = list.filter((a) => a.persona);
  if (get("wa") === "1") list = list.filter((a) => a.wa);
  const fin = get("final"); if (fin) list = list.filter((a) => (fin === "-" ? !finalHostOf(a) : finalHostOf(a) === fin));
  const partner = get("partner"); if (partner) list = list.filter((a) => partnersOf(a).includes(partner));
  const q = get("q").toLowerCase(); if (q) list = list.filter((a) => q.split(/\s+/).every((w) => text(a).includes(w)));
  const by = {
    best: (a, b) => b.scores.best - a.scores.best, impressions: (a, b) => b.scores.impressions - a.scores.impressions,
    rising: (a, b) => b.scores.rising - a.scores.rising, sustained: (a, b) => b.scores.sustained - a.scores.sustained,
    longest: (a, b) => (b.liveDays ?? -1) - (a.liveDays ?? -1), newest: (a, b) => (a.liveDays ?? 1e9) - (b.liveDays ?? 1e9),
    copies: (a, b) => (b.dup || 1) - (a.dup || 1), verdict: (a, b) => VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict),
    advertiser: (a, b) => a.advertiser.localeCompare(b.advertiser),
  };
  const sort = by[get("sort")] ? get("sort") : "best";
  if (sort === "rising") list = list.filter((a) => a.scores.rising > 0);
  if (sort === "sustained") list = list.filter((a) => a.scores.sustained > 0);
  list.sort((a, b) => by[sort](a, b) || a.rank - b.rank);
  return { sort, list };
}
export function facets(ads) {
  const count = (f) => { const m = new Map(); for (const a of ads) { const v = f(a); if (v) m.set(v, (m.get(v) || 0) + 1); } return [...m.entries()].sort((x, y) => y[1] - x[1] || String(x[0]).localeCompare(y[0])); };
  return { advertisers: count((a) => a.advertiser), ctas: count((a) => a.cta), hosts: count((a) => a.host), verdicts: count((a) => a.verdict),
    media: count((a) => a.media), tags: count(() => null).concat(["Scaled", "Long-running", "Rising", "Sustained"].map((t) => [t, ads.filter((a) => (a.tags || []).includes(t)).length]).filter((x) => x[1])),
    ages: Object.keys(AGES).map((k) => [k, ads.filter((a) => a.liveDays != null && a.liveDays >= AGES[k][0] && a.liveDays <= AGES[k][1]).length]),
    longest: ads.reduce((m, a) => Math.max(m, a.liveDays || 0), 0),
    personas: ads.filter((a) => a.persona).length, personaPages: new Set(ads.filter((a) => a.persona).map((a) => a.advertiser)).size,
    finals: count(finalHostOf), unchecked: ads.filter((a) => !finalHostOf(a)).length,
    partners: (() => { const m = new Map(); for (const a of ads) for (const x of partnersOf(a)) m.set(x, (m.get(x) || 0) + 1); return [...m.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])); })(),
    was: ads.filter((a) => a.wa).length, waPages: new Set(ads.filter((a) => a.wa).map((a) => a.advertiser)).size };
}

export function libraryUrl(query) {
  return "https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&is_targeted_country=false&media_type=all&q=" +
    encodeURIComponent('"' + query + '"') + "&search_type=keyword_exact_phrase&sort_data[mode]=total_impressions&sort_data[direction]=desc";
}

/* "Send to Ferum": runs on the owner's own Ad Library page, scrolls it like a person would (a pause per
   screen, at most 200 ads), reads the ad cards and offers a Copy button. Nothing is sent anywhere by it. */
function collect() {
  if (!/facebook\.com\/ads\/library/.test(location.href)) { alert("Open a Meta Ad Library results page first, then click Send to Ferum."); return; }
  var CTAS = ["Learn More","Learn more","Get Quote","Get quote","Sign Up","Sign up","Apply Now","Apply now","Shop Now","Shop now","Get Offer","Get offer",
    "Call Now","Call now","Contact Us","Book Now","Download","Watch More","Send Message","Send message","Subscribe","Get Started","Order Now","Install Now","See More","Get Access","Open Link","See Menu","Like Page",
    "Send WhatsApp message","Send WhatsApp Message","Send Whatsapp Message","WhatsApp","Chat on WhatsApp"];
  var box = document.createElement("div");
  box.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#111;color:#fff;padding:14px 16px;border-radius:12px;font:14px/1.4 system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.4);max-width:320px";
  box.textContent = "Ferum: reading ads…"; document.body.appendChild(box);
  var seen = {}, list = [], stall = 0, MAX = 200;
  function read() {
    var marks = Array.prototype.filter.call(document.querySelectorAll("span, div"), function (e) { return e.childElementCount === 0 && /^Library ID:/.test(e.textContent.trim()); });
    marks.forEach(function (s) {
      var id = s.textContent.replace("Library ID:", "").trim(); if (seen[id]) return;
      var card = s; for (var i = 0; i < 12 && card && !/Sponsored/.test(card.innerText); i++) card = card.parentElement;
      if (!card) return;
      var L = card.innerText.split("\n").map(function (x) { return x.replace(/\u200b/g, "").trim(); }).filter(Boolean);
      var startLine = L.filter(function (l) { return l.indexOf("Started running on") === 0; })[0] || "";
      var dupLine = L.filter(function (l) { return /ads use this creative and text/.test(l); })[0];
      var i0 = L.findIndex(function (l) { return l === "See ad details" || l === "See summary details"; });
      var body = L.slice(i0 + 1), sp = body.indexOf("Sponsored");
      var timer = /^\d+:\d\d \/ \d+:\d\d$/;
      var rest = body.slice(sp + 1).filter(function (l) { return !timer.test(l); });
      var video = !!card.querySelector("video") || body.some(function (l) { return timer.test(l); });
      var carousel = /Slide \d+ of \d+/.test(card.innerText);
      var cta = CTAS.indexOf(rest[rest.length - 1]) >= 0 ? rest.pop() : "";
      var host = "", link = "";
      Array.prototype.some.call(card.querySelectorAll("a[href]"), function (a) {
        try { var u = new URL(a.href); var real = u.hostname.indexOf("l.facebook.com") === 0 ? new URL(u.searchParams.get("u") || "") : u;
          if (!/facebook\.com|instagram\.com|fb\.me/.test(real.hostname)) { real.searchParams.delete("fbclid"); host = real.hostname.replace(/^www\./, ""); link = real.href; return true; } } catch (e) {}
        return false;
      });
      var imgs = Array.prototype.filter.call(card.querySelectorAll("img"), function (im) { return (im.naturalWidth || im.width) >= 150; });
      var vid = card.querySelector("video");
      seen[id] = 1;
      list.push({ rank: list.length + 1, id: id, advertiser: body[0] || "", start: startLine.replace("Started running on ", "").split(" · ")[0],
        dup: dupLine ? parseInt(dupLine, 10) || 1 : 1, multi: L.indexOf("This ad has multiple versions") >= 0,
        media: video ? "video" : carousel ? "carousel" : "image", cta: cta, copy: rest.slice(0, 6).map(function (x) { return x.slice(0, 400); }), host: host, url: link,
        img: (vid && vid.poster) || (imgs[0] && imgs[0].src) || "",
        video: vid && /^https:/.test(vid.currentSrc || vid.src || "") ? (vid.currentSrc || vid.src) : "" });
    });
  }
  function done() {
    var q = new URL(location.href).searchParams, m = document.body.innerText.match(/~?([\d,]+) results/);
    var out = JSON.stringify({ v: 1, source: "meta-ad-library", at: new Date().toISOString(), query: (q.get("q") || "").replace(/"/g, ""),
      country: q.get("country") || "", sort: q.get("sort_data[mode]") || "", total: m ? Number(m[1].replace(/,/g, "")) : null, ads: list.slice(0, MAX) });
    box.textContent = ""; var p = document.createElement("div"); p.textContent = "Ferum: " + Math.min(list.length, MAX) + " ads read. Copy, then paste into Ferum → Trending ads.";
    var b = document.createElement("button"); b.textContent = "Copy for Ferum";
    b.style.cssText = "margin-top:10px;width:100%;padding:10px;border:0;border-radius:8px;background:#A577FF;color:#fff;font-weight:700;cursor:pointer";
    b.onclick = function () {
      var t = document.createElement("textarea"); t.value = out; document.body.appendChild(t); t.select();
      var ok = false; try { ok = document.execCommand("copy"); } catch (e) {}
      t.remove(); if (!ok && navigator.clipboard) navigator.clipboard.writeText(out);
      b.textContent = "Copied ✓ — now paste it in Ferum"; setTimeout(function () { box.remove(); }, 4000);
    };
    box.appendChild(p); box.appendChild(b);
  }
  (function step() {
    var before = list.length; read();
    box.textContent = "Ferum: reading ads… " + list.length + " so far (scrolling like you would)";
    stall = list.length === before ? stall + 1 : 0;
    if (list.length >= MAX || stall >= 6) return done();
    window.scrollTo(0, document.body.scrollHeight);
    // the Ad Library now loads more results with a "See more" button instead of on scroll
    var more = Array.prototype.filter.call(document.querySelectorAll("div[role=button], button, a[role=button]"), function (e) { return /^See more$/i.test((e.innerText || "").trim()); }).pop();
    if (more) more.click();
    setTimeout(step, 2200);
  })();
}
const BOOKMARKLET = "javascript:" + encodeURIComponent("(" + collect.toString() + ")()");

const STOP = new Set("a an and are as at be by can for from get has have how i if in is it its just more my no not now of on or our out see so than that the their them this to up us was we what when who why will with you your yours".split(" "));

export function createTrends({ db, isAuthed, send, readBody, getSetting, setSetting }) {
  db.exec(`CREATE TABLE IF NOT EXISTS trend_scans (id INTEGER PRIMARY KEY AUTOINCREMENT, cat TEXT, query TEXT, at TEXT, n INTEGER, total INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS trend_ads (scan_id INTEGER, rank INTEGER, ad_id TEXT, advertiser TEXT, start TEXT, dup INTEGER,
    multi INTEGER, media TEXT, cta TEXT, copy TEXT, host TEXT, img TEXT)`);
  try { db.exec("ALTER TABLE trend_ads ADD COLUMN video TEXT"); } catch {}
  try { db.exec("ALTER TABLE trend_ads ADD COLUMN url TEXT"); } catch {}   // the ad's full click link (scans from Nov 2026 on)
  // where each click link finally lands, looked up once and shared by every ad and scan that uses the same link
  db.exec("CREATE TABLE IF NOT EXISTS trend_final (src TEXT PRIMARY KEY, final TEXT, host TEXT, hops INTEGER, chain TEXT, err TEXT, at TEXT)");
  try { db.exec("ALTER TABLE trend_final ADD COLUMN page TEXT"); } catch {}   // what the final page links out to (JSON)
  // where each offer link on a final page ends up, followed only when the owner asks for that ad
  db.exec("CREATE TABLE IF NOT EXISTS trend_out (url TEXT PRIMARY KEY, final TEXT, host TEXT, hops INTEGER, chain TEXT, err TEXT, at TEXT)");
  try { db.exec("ALTER TABLE trend_scans ADD COLUMN fp TEXT"); } catch {}   // fingerprint of the ad list, to refuse double pastes   // the ad's video file (Meta's link, expires after some days)
  db.exec("CREATE INDEX IF NOT EXISTS idx_trend_ads_scan ON trend_ads(scan_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_trend_ads_ad ON trend_ads(ad_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_trend_scans_cat ON trend_scans(cat, at)");

  const categories = () => {
    let over = {}; try { over = JSON.parse(getSetting("trends_queries") || "{}") || {}; } catch {}
    return CATEGORIES.map((c) => ({ ...c, query: over[c.key] || c.query }));
  };

  function ingest(b) {
    const cat = categories().find((c) => c.key === b.key);
    if (!cat || !Array.isArray(b.ads)) return { ok: false, error: "bad payload" };
    const { ads: cleaned, issues } = cleanScan(b.ads.slice(0, 500));
    const ads = cleaned;
    if (!ads.length) return { ok: false, error: "None of the pasted ads had a Library ID, so nothing could be stored.", issues };
    // a timestamp from the browser that is missing, unreadable or in the future is replaced with now
    let at = /^\d{4}-\d\d-\d\dT/.test(b.at || "") && Number.isFinite(Date.parse(b.at)) ? new Date(Date.parse(b.at)).toISOString() : new Date().toISOString();
    if (Date.parse(at) > Date.now() + 3600000) { at = new Date().toISOString(); issues.push("Scan time was in the future; used now instead"); }
    // pasting the same scan twice must not count twice: same category + same ads in the same order within 6 hours
    const fp = crypto.createHash("sha1").update(ads.map((a) => a.id).join(",")).digest("hex");
    const twin = db.prepare("SELECT id, at FROM trend_scans WHERE cat = ? AND fp = ? ORDER BY at DESC LIMIT 1").get(cat.key, fp);
    if (twin && Math.abs(Date.parse(twin.at) - Date.parse(at)) < 6 * 3600000) return { ok: true, duplicate: true, scan: Number(twin.id), n: ads.length, issues: [...issues, "Same scan was already saved at " + twin.at.slice(0, 16).replace("T", " ") + " UTC — not stored again"] };
    if (ads.some((a) => a.host) && !ads.some((a) => a.url)) issues.push("These ads have no full links, so their final sites can't be found exactly: your Send to Ferum bookmark is the old version. Drag the purple button to your bookmarks bar again (replace the old one) and rescan");
    if (ads.length < 30) issues.push("Only " + ads.length + " ads read — a deeper scan (scroll further) makes rankings and 'gone' checks more reliable");
    db.exec("BEGIN");
    try {
      const sid = db.prepare("INSERT INTO trend_scans (cat, query, at, n, total, fp) VALUES (?, ?, ?, ?, ?, ?)")
        .run(cat.key, String(b.query || cat.query).slice(0, 80), at, ads.length, Number(b.total) || null, fp).lastInsertRowid;
      const ins = db.prepare("INSERT INTO trend_ads (scan_id, rank, ad_id, advertiser, start, dup, multi, media, cta, copy, host, img, video, url) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
      ads.forEach((a, i) => ins.run(sid, Number(a.rank) || i + 1, String(a.id || "").slice(0, 40), String(a.advertiser || "").slice(0, 120),
        String(a.start || "").slice(0, 20), Math.max(1, Number(a.dup) || 1), a.multi ? 1 : 0, ["video", "carousel", "image"].includes(a.media) ? a.media : "image",
        String(a.cta || "").slice(0, 40), JSON.stringify((Array.isArray(a.copy) ? a.copy : []).slice(0, 6).map((x) => String(x).slice(0, 400))),
        String(a.host || "").slice(0, 100), /^https:\/\//.test(a.img || "") ? String(a.img).slice(0, 900) : "",
        /^https:\/\//.test(a.video || "") ? String(a.video).slice(0, 1500) : "",
        /^https?:\/\//.test(a.url || "") ? String(a.url).slice(0, 1500) : ""));
      // older scans of the same ads (made before full links were saved) get the real link too
      const fill = db.prepare("UPDATE trend_ads SET url = ? WHERE ad_id = ? AND (url IS NULL OR url = '')");
      for (const a of ads) if (/^https?:\/\//.test(a.url || "")) fill.run(String(a.url).slice(0, 1500), String(a.id));
      db.exec("COMMIT");
      return { ok: true, scan: Number(sid), n: ads.length, issues };
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  /* One scan per calendar day per category counts (the latest that day). */
  function dailyScans(cat, sinceMs) {
    const rows = db.prepare("SELECT id, at, n FROM trend_scans WHERE cat = ? AND at >= ? ORDER BY at").all(cat, new Date(sinceMs).toISOString());
    const byDay = new Map();
    for (const r of rows) byDay.set(r.at.slice(0, 10), r);
    return [...byDay.values()];
  }

  function ranked(catKey) {
    const latest = db.prepare("SELECT * FROM trend_scans WHERE cat = ? ORDER BY at DESC LIMIT 1").get(catKey);
    if (!latest) return { latest: null, ads: [], history: { days: 0 } };
    const now = Date.parse(latest.at);
    const days = dailyScans(catKey, now - 30 * DAY);
    const pctOf = (rank, n) => (n > 1 ? 1 - (rank - 1) / (n - 1) : 1);
    // rank of every ad in every daily scan of the window
    const seen = new Map();   // ad_id -> [{day, pct, top}]
    const pts = new Map();    // ad_id -> Map(scan time -> { rank, dup }) for the verdict and the position chart
    const q = db.prepare("SELECT ad_id, rank, dup FROM trend_ads WHERE scan_id = ?");
    for (const s of days) for (const r of q.all(s.id)) {
      if (!pts.has(r.ad_id)) pts.set(r.ad_id, new Map());
      pts.get(r.ad_id).set(s.at, { rank: r.rank, dup: r.dup });
      if (!seen.has(r.ad_id)) seen.set(r.ad_id, []);
      seen.get(r.ad_id).push({ day: s.at.slice(0, 10), pct: pctOf(r.rank, s.n), top: r.rank <= Math.ceil(s.n * TOP) });
    }
    // the comparison scan for momentum: the newest one at least 6 days older than the latest, else the oldest
    const older = days.filter((s) => now - Date.parse(s.at) >= 6 * DAY).pop() || (days.length > 1 ? days[0] : null);
    const thenRank = new Map();
    if (older && older.id !== latest.id) for (const r of q.all(older.id)) thenRank.set(r.ad_id, pctOf(r.rank, older.n));
    const rows = db.prepare("SELECT * FROM trend_ads WHERE scan_id = ? ORDER BY rank").all(latest.id);
    const ads = rows.map((a) => {
      const pct = pctOf(a.rank, latest.n);
      const top = a.rank <= Math.ceil(latest.n * TOP);
      const hist = seen.get(a.ad_id) || [];
      const rise = older && older.id !== latest.id && top ? pct - (thenRank.get(a.ad_id) ?? 0) : 0;
      const held = days.length ? hist.filter((h) => h.top).length / days.length : 0;
      const startMs = parseStart(a.start) ?? NaN;
      const liveDays = Number.isFinite(startMs) ? Math.max(0, Math.round((now - startMs) / DAY)) : null;
      const sustained = days.length >= 7 && held === 1;
      const tags = [];
      if (a.dup >= 3 || a.multi) tags.push("Scaled");
      if (liveDays != null && liveDays >= 30) tags.push("Long-running");
      if (rise >= 0.15) tags.push("Rising");
      if (sustained) tags.push("Sustained");
      return {
        id: a.ad_id, rank: a.rank, advertiser: a.advertiser, start: a.start, liveDays, dup: a.dup, multi: !!a.multi, media: a.media, cta: a.cta,
        copy: JSON.parse(a.copy || "[]"), host: a.host, url: a.url || "", img: a.img, video: a.video || "", tags,
        scores: { impressions: round(pct), rising: round(Math.max(0, rise)), sustained: round(held), best: round(0.5 * pct + 0.25 * Math.min(1, Math.max(0, rise) * 2) + 0.25 * held) },
        link: "https://www.facebook.com/ads/library/?id=" + encodeURIComponent(a.ad_id),
        ...(() => {   // same rules as Strategy → Which ads work, plus the position in each of the last 14 scan days
          const p = pts.get(a.ad_id) || new Map();
          const v = competitorVerdict({ scans: days.map((x) => ({ at: x.at, n: x.n })), points: p, liveDays });
          return { verdict: v.verdict, confidence: v.confidence, evidence: v.evidence,
            trail: days.slice(-14).map((x) => { const h = p.get(x.at); return { d: x.at.slice(0, 10), r: h ? h.rank : null, n: x.n }; }) };
        })(),
      };
    });
    markPersonAggregators(ads);
    markWhatsApp(ads);
    const fq = db.prepare("SELECT * FROM trend_final WHERE src = ?"), oq = db.prepare("SELECT * FROM trend_out WHERE url = ?");
    for (const a of ads) {
      a.src = a.wa ? "" : srcOf(a);
      const f = a.src ? fq.get(a.src) : null;
      a.final = f ? { url: f.final, host: f.host, hops: f.hops, chain: JSON.parse(f.chain || "[]"), err: f.err || "", at: f.at, page: f.page ? JSON.parse(f.page) : null } : null;
      if (a.final && a.final.page) for (const l of a.final.page.links || []) {
        const o = oq.get(l.url); l.out = o ? { final: o.final, host: o.host, hops: o.hops, chain: JSON.parse(o.chain || "[]"), err: o.err || "" } : null;
      }
    }
    return { latest: { at: latest.at, n: latest.n, total: latest.total, query: latest.query },
      history: { days: days.length, comparedWith: older && older.id !== latest.id ? older.at : null }, ads };
  }
  const round = (x) => Math.round(x * 1000) / 1000;

  /* Final-URL lookups: one link at a time from a card, or every link of a category's latest scan in the
     background (4 at once). A link checked in the last 7 days without an error is not fetched again. */
  const jobs = new Map();
  async function resolveOne(src) {
    const r = await resolveFinal(src);
    db.prepare("INSERT OR REPLACE INTO trend_final (src, final, host, hops, chain, err, at, page) VALUES (?,?,?,?,?,?,?,?)")
      .run(src, r.final.slice(0, 1500), r.host.slice(0, 120), r.hops, JSON.stringify(r.chain), r.err.slice(0, 200), new Date().toISOString(), r.page ? JSON.stringify(r.page) : null);
    return r;
  }
  /* Follows every offer link on one ad's final page (at most 15, 3 at a time). Each follow counts as a click
     on that link, so it only runs when the owner presses the button for that ad. */
  async function followLinks(page) {
    const urls = (page && page.links || []).map((l) => l.url);
    let i = 0;
    const save = db.prepare("INSERT OR REPLACE INTO trend_out (url, final, host, hops, chain, err, at) VALUES (?,?,?,?,?,?,?)");
    const worker = async () => { while (i < urls.length) { const u = urls[i++]; try { const r = await resolveFinal(u);
      save.run(u, r.final.slice(0, 1500), r.host.slice(0, 120), r.hops, JSON.stringify(r.chain), r.err.slice(0, 200), new Date().toISOString()); } catch {} } };
    await Promise.all([0, 1, 2].map(worker));
    return urls.length;
  }
  function startJob(catKey, force = false) {
    const cur = jobs.get(catKey); if (cur && cur.running) return cur;
    const fresh = Date.now() - 7 * DAY, srcs = new Set();
    for (const a of ranked(catKey).ads) if (a.src && (force || !a.final || a.final.err || Date.parse(a.final.at) < fresh)) srcs.add(a.src);
    const list = [...srcs], job = { running: list.length > 0, total: list.length, done: 0 };
    jobs.set(catKey, job);
    let i = 0;
    const worker = async () => { while (i < list.length) { const s = list[i++]; try { await resolveOne(s); } catch {} job.done++; } };
    if (list.length) Promise.all([0, 1, 2, 3].map(worker)).finally(() => { job.running = false; });
    return job;
  }

  /* What the leaders have in common — the "strategy" read for a category (top 50 by best performing). */
  function strategy(ads, query = "") {
    const top = ads.slice().sort((a, b) => b.scores.best - a.scores.best).slice(0, 50);
    if (!top.length) return null;
    const share = (f) => Math.round((top.filter(f).length / top.length) * 100);
    const count = (arr) => { const m = new Map(); arr.forEach((x) => x && m.set(x, (m.get(x) || 0) + 1)); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
    const primary = (a) => (a.copy[0] || "");
    const phrases = new Map();
    for (const a of top) {
      const words = a.copy.join(" ").toLowerCase().replace(/[^a-z0-9$% ]+/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w));
      const seenHere = new Set();
      for (let i = 0; i < words.length - 1; i++) { const p = words[i] + " " + words[i + 1]; if (!seenHere.has(p)) { seenHere.add(p); phrases.set(p, (phrases.get(p) || 0) + 1); } }
    }
    const lens = top.map((a) => primary(a).length).filter(Boolean).sort((a, b) => a - b);
    return {
      based_on: top.length,
      formats: { video: share((a) => a.media === "video"), image: share((a) => a.media === "image"), carousel: share((a) => a.media === "carousel") },
      medianPrimaryText: lens.length ? lens[Math.floor(lens.length / 2)] : null,
      withNumber: share((a) => /\$\s?\d|\d+%/.test(a.copy.join(" "))),
      questions: share((a) => /\?/.test(primary(a))),
      scaled: share((a) => a.tags.includes("Scaled")),
      longRunning: share((a) => a.tags.includes("Long-running")),
      ctas: count(top.map((a) => a.cta || "none")).slice(0, 5),
      advertisers: count(ads.slice(0, 100).map((a) => a.advertiser)).slice(0, 8),
      landingSites: count(ads.slice(0, 100).map((a) => a.host)).slice(0, 8),
      // the search phrase itself is in every ad, so it says nothing
      phrases: [...phrases.entries()].filter(([p, n]) => n >= 3 && p !== String(query).toLowerCase()).sort((a, b) => b[1] - a[1]).slice(0, 12),
    };
  }

  async function handle(req, res, method, url) {
    const path = url.split("?")[0];
    if (!(path === "/admin/trends" || path.startsWith("/api/admin/trends"))) return false;
    if (!isAuthed(req)) {
      if (path === "/admin/trends") { res.writeHead(302, { Location: "/admin/login" }); res.end(); } else send(res, 401, { error: "unauthorized" });
      return true;
    }
    if (method === "GET" && path === "/admin/trends") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(PAGE_H);
      return true;
    }
    if (method === "GET" && path === "/api/admin/trends") {
      const p = new URL(url, "http://x").searchParams;
      const cat = categories().find((c) => c.key === p.get("cat")) || categories()[0];
      const r = ranked(cat.key);
      const { sort: sortKey, list } = filterAds(r.ads, p);
      const media = p.get("media") || "";
      const limit = Math.min(200, Math.max(12, Number(p.get("limit")) || 60));
      send(res, 200, { ok: true, bookmarklet: BOOKMARKLET, categories: categories().map((c) => ({ ...c, url: libraryUrl(c.query) })), cat, sort: sortKey, media, latest: r.latest, history: r.history, facets: facets(r.ads), total: r.ads.length,
        strategy: strategy(r.ads, cat.query), networks: p.get("persona") === "1" ? personNetworks(r.ads) : null,
        waPages: p.get("wa") === "1" ? whatsAppPages(r.ads) : null, finalJob: jobs.get(cat.key) || null, ads: list.slice(0, limit), shown: Math.min(limit, list.length), matching: list.length }, { "Cache-Control": "no-store" });
      return true;
    }
    if (method === "POST" && path === "/api/admin/trends/import") {
      const b = await readBody(req, 8 * 1024 * 1024);
      const cats = categories();
      const found = detectCategory({ picked: b.cat, query: b.query, ads: b.ads, current: b.current }, cats);
      const cat = found && cats.find((c) => c.key === found.key);
      if (!cat) { send(res, 200, { ok: false, error: "Couldn't tell which category the search \"" + (b.query || "?") + "\" belongs to. Pick it in the box next to Import." }); return true; }
      if (!Array.isArray(b.ads) || !b.ads.length) { send(res, 200, { ok: false, error: "No ads in what was pasted. Run the bookmark on an Ad Library results page first." }); return true; }
      if (b.country && b.country !== "US") { send(res, 200, { ok: false, error: "That scan is for " + b.country + "; these rankings are US only." }); return true; }
      try {
        const r = ingest({ key: cat.key, query: b.query || cat.query, at: b.at, total: b.total, ads: b.ads });
        if (r.ok && !r.duplicate && process.env.TRENDS_AUTO_RESOLVE !== "0") startJob(cat.key);   // look up the final sites of the new ads
        send(res, 200, { ...r, cat: cat.key, catLabel: cat.label, how: found.how, reason: found.reason });
      }
      catch (e) { send(res, 200, { ok: false, error: e.message }); }
      return true;
    }
    if (method === "POST" && path === "/api/admin/trends/link") {
      const b = await readBody(req, 64 * 1024);
      const cat = categories().find((c) => c.key === b.cat);
      const ad = cat && ranked(cat.key).ads.find((a) => a.id === String(b.id || ""));
      if (!ad) { send(res, 200, { ok: false, error: "That ad isn't in the latest scan." }); return true; }
      let raw = String(b.url || "").trim();
      try { const u = new URL(raw); if (/(^|\.)facebook\.com$/i.test(u.hostname) && u.searchParams.get("u")) raw = u.searchParams.get("u"); } catch {}   // Meta's l.facebook.com wrapper
      const u = checkUrl(raw);
      if (!u || /(^|\.)(facebook|instagram)\.com$/i.test(u.hostname)) { send(res, 200, { ok: false, error: "Paste the ad's own link (starting with https://), not a Facebook page." }); return true; }
      u.searchParams.delete("fbclid");
      db.prepare("UPDATE trend_ads SET url = ? WHERE ad_id = ?").run(u.href.slice(0, 1500), ad.id);   // every scan of this ad uses the real link from now on
      send(res, 200, { ok: true, result: await resolveOne(u.href.slice(0, 1500)) }); return true;
    }
    if (method === "POST" && path === "/api/admin/trends/final") {
      const b = await readBody(req, 64 * 1024);
      const cat = categories().find((c) => c.key === b.cat);
      if (!cat) { send(res, 200, { ok: false, error: "unknown category" }); return true; }
      if (b.src) {   // only links that belong to an ad in this category's latest scan are fetched
        const ad = ranked(cat.key).ads.find((a) => a.src && a.src === b.src);
        if (!ad) { send(res, 200, { ok: false, error: "That link isn't in the latest scan." }); return true; }
        if (b.follow) {
          if (!ad.final || !ad.final.page) await resolveOne(b.src);
          const row = db.prepare("SELECT page FROM trend_final WHERE src = ?").get(b.src);
          send(res, 200, { ok: true, followed: await followLinks(row && row.page ? JSON.parse(row.page) : null) }); return true;
        }
        send(res, 200, { ok: true, result: await resolveOne(b.src) }); return true;
      }
      send(res, 200, { ok: true, job: startJob(cat.key, !!b.force) }); return true;
    }
    send(res, 404, { error: "not found" }); return true;
  }
  return { handle, ingest, ranked, strategy, categories };
}

/* ---------------- admin page (vanilla; visitor-supplied text only ever goes in via textContent) ---------------- */
const PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trending ads — Ferum AI</title>
<style>
  *{box-sizing:border-box} body{margin:0;background:#f6f6f7;color:#111;font:14px/1.5 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
  main{max-width:1280px;margin:0 auto;padding:18px 16px 60px}
  .tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
  .tabs button{border:1px solid #ddd;background:#fff;border-radius:99px;padding:8px 14px;font:inherit;font-weight:600;cursor:pointer}
  .tabs button.on{background:#111;color:#fff;border-color:#111}
  .bar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px}
  .filt{background:#fff;border:1px solid #ebebee;border-radius:16px;box-shadow:0 1px 2px rgba(16,24,40,.04),0 1px 3px rgba(16,24,40,.06);padding:14px 16px;margin:0 0 12px;display:grid;gap:12px}
  .quick{display:flex;gap:6px;flex-wrap:wrap}
  .quick button{border:1px solid #dfdfe4;background:#fff;border-radius:99px;padding:6px 12px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;color:#3f3f46}
  .quick button:hover{border-color:#0c0c0d;color:#0c0c0d} .quick button.on{background:#0c0c0d;border-color:#0c0c0d;color:#fff}
  .frow{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px;align-items:end}
  .frow label{display:grid;gap:4px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#5a5a63;min-width:0}
  .frow select,.frow input[type=search]{width:100%;min-width:0;border:1px solid #dfdfe4;border-radius:10px;padding:8px 10px;background:#fff;font:inherit;font-size:14px;color:#0c0c0d;text-transform:none;letter-spacing:0;font-weight:400}
  .frow .grow{grid-column:span 2} @media(max-width:560px){.frow{grid-template-columns:1fr 1fr;gap:8px}.frow .grow{grid-column:1/-1}.frow label{font-size:10px}.frow select,.frow input[type=search]{font-size:16px;padding:7px 8px}}
  .frow.small{display:flex;flex-wrap:wrap;gap:16px;align-items:center}
  .frow .chk{display:flex;gap:6px;align-items:center;text-transform:none;letter-spacing:0;font-size:13px;font-weight:600;color:#3f3f46}
  .frow .reset{margin-left:auto;border:1px solid #dfdfe4;background:#fff;border-radius:10px;padding:7px 12px;font:inherit;font-size:13px;font-weight:600;cursor:pointer}
  .frow .reset:hover{border-color:#0c0c0d}
  .frow select.on,.frow input.on{border-color:#5b4cf0;box-shadow:0 0 0 3px rgba(139,128,255,.18)}
  .more{text-align:center;margin:16px 0} .more button{border:1px solid #0c0c0d;background:#0c0c0d;color:#fff;border-radius:10px;padding:10px 18px;font:inherit;font-weight:600;cursor:pointer}
  select,.btn{border:1px solid #ccc;background:#fff;border-radius:8px;padding:8px 10px;font:inherit}
  .btn{background:#111;color:#fff;border-color:#111;font-weight:600;cursor:pointer} .btn.ghost{background:#fff;color:#111}
  .muted{color:#777;font-size:12px} .err{color:#b4452b}
  .imp{background:#fff;border:1px solid #e3e3df;border-radius:12px;padding:14px 16px;margin:0 0 14px}
  .imp-steps{display:grid;gap:6px;font-size:13px;margin-bottom:10px}
  .bm{display:inline-block;margin-left:6px;padding:5px 12px;border-radius:99px;background:#A577FF;color:#fff!important;text-decoration:none;font-weight:700;cursor:grab}
  #open a{margin-right:10px;color:#111}
  .imp-row{display:grid;grid-template-columns:1fr auto;gap:10px;align-items:start}
  .imp-row textarea{width:100%;padding:8px 10px;border:1px solid #ccc;border-radius:8px;font:12px/1.4 ui-monospace,Menlo,monospace;resize:vertical}
  .imp-row div{display:flex;flex-direction:column;gap:6px}
  @media(max-width:700px){.imp-row{grid-template-columns:1fr}}
  .how{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin:0 0 14px}
  .how div{background:#fff;border:1px solid #e3e3df;border-radius:10px;padding:10px 12px;font-size:12px;color:#555}
  .how b{display:block;color:#111;font-size:13px;margin-bottom:2px}
  .strat{background:#fff;border:1px solid #e3e3df;border-radius:12px;padding:14px 16px;margin-bottom:16px}
  .strat h2{margin:0 0 10px;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#555}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:10px}
  .kpis div{background:#f7f7f5;border-radius:8px;padding:8px 10px} .kpis b{display:block;font-size:20px}
  .lists{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;font-size:13px}
  .lists h3{margin:0 0 4px;font-size:12px;color:#555} .lists ol{margin:0;padding-left:18px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px}
  .ad{background:#fff;border:1px solid #e3e3df;border-radius:12px;overflow:hidden;display:flex;flex-direction:column}
  .ad .top{display:flex;align-items:center;gap:8px;padding:10px 12px 6px}
  .ad .rk{font-weight:800;color:#999;min-width:30px} .ad .adv{font-weight:700;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ad .meta{padding:0 12px;color:#777;font-size:12px}
  .ad img{width:100%;aspect-ratio:1/1;object-fit:cover;background:#eee;display:block;margin-top:8px}
  .ad .noimg{aspect-ratio:1/1;display:grid;place-items:center;background:#f2f2ef;color:#999;margin-top:8px;font-size:12px}
  .ad .copy{padding:10px 12px;font-size:13px;color:#333;flex:1;white-space:pre-line;max-height:9.5em;overflow:hidden}
  .perf{border-top:1px solid #ebebee;padding:12px 12px 10px;display:grid;gap:10px;background:#fcfcfd}
  .ph{display:grid;grid-template-columns:56px 1fr auto;gap:10px;align-items:center}
  .ring{display:block}
  .pm{display:grid;gap:3px;justify-items:start;min-width:0}
  .vb{font-size:11px;font-weight:800;letter-spacing:.04em;border-radius:6px;padding:3px 8px;white-space:nowrap}
  .v-WORKING{background:#0f7a37;color:#fff}.v-GAINING{background:#e8f5ed;color:#0f7a37}.v-LIKELY{background:#f3faf6;color:#0f7a37;border:1px dashed #9ccfb0}
  .v-STEADY{background:#f0eeff;color:#5b4cf0}.v-FADING{background:#fdf3e1;color:#9a5b00}.v-GONE{background:#fdeceb;color:#cf2a26}.v-TOO,.v-NOT{background:#f1f1f3;color:#5a5a63}
  .pc{font-size:11px;color:#767680}
  .pp{text-align:right;line-height:1.15}.pp b{display:block;font-size:20px;letter-spacing:-.02em}.pp span{font-size:11px;color:#767680}
  .pchart{display:block;width:100%;height:54px;border:1px solid #ebebee;border-radius:8px;background:#fff}
  .pcap{font-size:10.5px;color:#767680;margin-top:3px}
  .mbars{display:grid;gap:6px}
  .mb{display:grid;grid-template-columns:92px 1fr 64px;gap:8px;align-items:center;font-size:12px}
  .ml{color:#3f3f46}.mv{text-align:right;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap}
  .mt{height:7px;border-radius:9px;background:#eeeef0;overflow:hidden}.mt i{display:block;height:100%;background:#8b80ff;border-radius:9px}
  .pev summary{cursor:pointer;font-size:12px;font-weight:600;color:#3f3f46}.pev ul{margin:6px 0 0;padding-left:16px;font-size:12px;color:#5a5a63;line-height:1.5}
  .ad .foot{display:flex;gap:6px;flex-wrap:wrap;align-items:center;padding:8px 12px 12px;border-top:1px solid #f0f0ee}
  .tag{font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;background:#eee}
  .t-Scaled{background:#e8e3ff;color:#4b36c9}.t-Long-running{background:#e3f4e8;color:#1d7a3a}.t-Rising{background:#fff1dc;color:#9a5a00}.t-Sustained{background:#e2eefc;color:#1f4f9a}
  .ad .foot a{margin-left:auto;font-size:12px;color:#111}
  .sc{display:flex;gap:10px;padding:0 12px 8px;font-size:11px;color:#666}
  .pz{margin:8px 12px 0;padding:8px 10px;border-radius:10px;background:#fff4e5;color:#7a4300;font-size:12px}.pz b{display:block;font-size:12px}.pz ul{margin:4px 0 0;padding-left:16px;line-height:1.45}
  .nets{background:#fff;border:1px solid #ececec;border-radius:16px;padding:16px;margin:12px 0}.nets h2{font-size:15px;margin:0 0 10px}
  .net{padding:10px 0;border-top:1px solid #f0f0ee}.net-h{display:flex;gap:10px;flex-wrap:wrap;align-items:baseline}.net-h b{font-size:14px}
  .net-p{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}.net-p button{border:1px solid #dfdfe4;background:#fafafa;border-radius:99px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer}
  .net-p button:hover{border-color:#0c0c0d}.net .small{font-size:12px;margin:6px 0 0}
  .fin{margin:0 12px 10px;padding:8px 10px;border:1px solid #ebebee;border-radius:10px;background:#fafafb;font-size:12px;display:grid;gap:4px}
  .fin-h{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.fin-h>b{color:#5a5a63;font-weight:700}
  .fin button{border:1px solid #dfdfe4;background:#fff;border-radius:99px;padding:2px 10px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;max-width:100%;overflow:hidden;text-overflow:ellipsis}
  .fin button:hover{border-color:#0c0c0d}.fin button.site{border-color:#5b4cf0;color:#3b2fd0;background:#f3f1ff}
  .fin .err{font-size:11px}.fin details summary{cursor:pointer;color:#5a5a63}.fin ol{margin:4px 0 0;padding-left:18px;word-break:break-all;color:#3f3f46}
  .fin.wa{background:#e9f9ef;border-color:#bfe8cf;color:#0f6b34}.fin.wa b{color:#0f6b34}
  .fin .pg{color:#3f3f46}.fin .chips{display:flex;gap:4px;flex-wrap:wrap;align-items:center}
  .fin .chips button{font-weight:600}.fin .net2{color:#7a4300}
  .fin .offers{margin:2px 0 0;padding-left:18px;display:grid;gap:3px}.fin .offers li{word-break:break-word}
  .fin .offers .to{color:#0f6b34;font-weight:700}.fin .offers .lt{color:#5a5a63}
  .fin .paste form{display:flex;gap:6px;margin-top:4px}.fin .paste input{flex:1;min-width:0;border:1px solid #dfdfe4;border-radius:8px;padding:5px 8px;font:inherit;font-size:12px}
  .fin .paste summary{cursor:pointer;color:#3b2fd0;font-weight:600}
  .finbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:0 0 8px}
  .finbar button{border:1px solid #0c0c0d;background:#fff;border-radius:10px;padding:7px 12px;font:inherit;font-size:13px;font-weight:600;cursor:pointer}
  .finbar button[disabled]{opacity:.5;cursor:default}
</style></head><body>
<!--FERUM_HEADER-->
<main>
  <div class="tabs" id="tabs"></div>
  <div class="bar">
    <span class="muted" id="info"></span>
  </div>
  <section class="imp">
    <div class="imp-steps">
      <div><b>1 · Once:</b> drag this button to your bookmarks bar <a class="bm" id="bm" href="#">Send to Ferum</a></div>
      <div><b>2 · Open</b> today's results: <span id="open"></span></div>
      <div><b>3 · On that page</b> click the <i>Send to Ferum</i> bookmark, wait ~1 minute while it scrolls, then <i>Copy for Ferum</i>.</div>
    </div>
    <div class="imp-row"><textarea id="paste" rows="2" placeholder="4 · Paste here and press Import"></textarea>
      <div><select id="pcat"><option value="">Category: automatic</option></select><button class="btn" id="imp">Import</button></div></div>
    <p class="muted" id="impmsg"></p>
  </section>
  <div class="how">
    <div><b>Best performing</b>Our default: half placement, a quarter momentum, a quarter staying power.</div>
    <div><b>Top impressions</b>Where Meta places the ad in its own impressions order, as a share of the whole scan.</div>
    <div><b>Rising momentum</b>Places gained since the scan about 7 days earlier, counted only for ads now in the top 40%.</div>
    <div><b>Sustained performance</b>Share of the last 30 days' scans in which the ad stayed in the top 40%.</div>
  </div>
  <section class="strat" id="strat"></section>
  <section class="filt" id="filt">
    <div class="quick" id="quick"></div>
    <div class="frow">
      <label>Sort<select id="sort">
        <option value="best">Best performing</option><option value="longest">Running longest</option><option value="impressions">Top impressions</option>
        <option value="rising">Rising momentum</option><option value="sustained">Sustained performance</option><option value="copies">Most copies</option>
        <option value="newest">Newest first</option><option value="verdict">Verdict</option><option value="advertiser">Advertiser A–Z</option></select></label>
      <label>Format<select id="media"><option value="">All formats</option><option value="video">Video</option><option value="image">Image</option><option value="carousel">Carousel</option></select></label>
      <label>Verdict<select id="fverdict"><option value="">Any verdict</option></select></label>
      <label>Running for<select id="fage"><option value="">Any length</option></select></label>
      <label>Copies<select id="fcopies"><option value="">Any</option><option value="2">2 or more</option><option value="3">3 or more</option><option value="5">5 or more</option></select></label>
      <label>Tag<select id="ftag"><option value="">Any tag</option></select></label>
    </div>
    <div class="frow">
      <label>Advertiser<select id="fadv"><option value="">All advertisers</option></select></label>
      <label>Button<select id="fcta"><option value="">Any button</option></select></label>
      <label>Landing site<select id="fhost"><option value="">Any site</option></select></label>
      <label title="The site the ad's link finally lands on, after every redirect and click tracker">Final site<select id="ffinal"><option value="">Any final site</option></select></label>
      <label title="Carriers and sites the final page sends people on to (named in its links or logos, or where its offer links end up)">Sends people to<select id="fpartner"><option value="">Any company</option></select></label>
      <label class="grow">Search the ad text<input type="search" id="fq" placeholder="e.g. switch, \$900, bundle"></label>
    </div>
    <div class="frow small">
      <label class="chk"><input type="checkbox" id="fmoney"> Mentions a \$ amount or %</label>
      <label class="chk"><input type="checkbox" id="fquestion"> Opens with a question</label>
      <label class="chk" title="Pages named like a private person (e.g. Amanda Dawson) that send clicks to a quote site or click tracker: lead buyers and affiliates running ads through personal pages"><input type="checkbox" id="fpersona"> Person-named aggregator pages <span id="npersona" class="muted"></span></label>
      <label class="chk" title="Click-to-WhatsApp ads: the button says WhatsApp or the link opens a WhatsApp chat"><input type="checkbox" id="fwa"> Runs WhatsApp ads <span id="nwa" class="muted"></span></label>
      <button type="button" class="reset" id="freset">Reset filters</button>
    </div>
  </section>
  <section class="nets" id="nets" hidden></section>
  <section class="nets" id="wanet" hidden></section>
  <div class="finbar"><button type="button" id="finall">Find final sites for all ads</button><span class="muted" id="finmsg"></span></div>
  <p class="muted" id="count"></p>
  <div class="grid" id="grid"></div>
  <div class="more"><button type="button" id="more" hidden>Show more ads</button></div>
</main>
<script>
(function(){
  var S={cat:"",sort:"best",media:"",verdict:"",age:"",copies:"",tag:"",advertiser:"",cta:"",host:"",q:"",money:"",question:"",persona:"",wa:"",final:"",partner:"",limit:60},$=function(i){return document.getElementById(i);};
  function el(t,c,txt){var e=document.createElement(t);if(c)e.className=c;if(txt!=null)e.textContent=String(txt);return e;}
  function get(p){return fetch(p,{credentials:"same-origin",cache:"no-store"}).then(function(r){if(r.status===401){location.href="/admin/login";throw 0;}return r.json();});}
  function post(p,b){return fetch(p,{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)}).then(function(r){return r.json();});}
  function list(title,rows,fmt){var w=el("div");w.appendChild(el("h3",null,title));var ol=el("ol");(rows||[]).forEach(function(r){ol.appendChild(el("li",null,fmt(r)));});if(!(rows||[]).length)ol.appendChild(el("li","muted","—"));w.appendChild(ol);return w;}
  function kpi(v,l){var d=el("div");d.appendChild(el("b",null,v));d.appendChild(el("span","muted",l));return d;}
  /* ---- per-ad performance panel: score ring, verdict, position chart across scans, five metric bars ---- */
  var NS="http://www.w3.org/2000/svg";
  function sv(tag,at){var e=document.createElementNS(NS,tag);for(var k in at)e.setAttribute(k,at[k]);return e;}
  var VT={"WORKING":"Working","GAINING":"Gaining","LIKELY WORKING":"Likely working","STEADY":"Steady","FADING":"Fading","TOO EARLY":"Too early","NOT CHECKED":"Not checked","GONE":"Gone","NOT SEEN":"Not seen"};
  function ring(score){
    var r=22,C=2*Math.PI*r,g=sv("svg",{viewBox:"0 0 56 56",width:56,height:56,"class":"ring"});
    g.appendChild(sv("circle",{cx:28,cy:28,r:r,fill:"none",stroke:"#eeeef0","stroke-width":6}));
    g.appendChild(sv("circle",{cx:28,cy:28,r:r,fill:"none",stroke:score>=70?"#0c0c0d":"#8b80ff","stroke-width":6,"stroke-linecap":"round",
      "stroke-dasharray":(C*score/100).toFixed(1)+" "+C.toFixed(1),transform:"rotate(-90 28 28)"}));
    var t=sv("text",{x:28,y:33,"text-anchor":"middle","font-size":16,"font-weight":800,fill:"#0c0c0d"});t.textContent=String(score);g.appendChild(t);
    return g;
  }
  function chart(trail){
    var W=260,H=54,P=6,g=sv("svg",{viewBox:"0 0 "+W+" "+H,preserveAspectRatio:"none","class":"pchart"});
    var band=(H-2*P)*0.4;g.appendChild(sv("rect",{x:0,y:P,width:W,height:band,fill:"#f0eeff"}));
    var t=(trail||[]).filter(function(){return true;});if(!t.length)return g;
    var x=function(i){return t.length===1?W/2:P+i*(W-2*P)/(t.length-1);};
    var y=function(p){var q=p.n>1?1-(p.r-1)/(p.n-1):1;return P+(1-q)*(H-2*P);};
    var d="",pen=false;t.forEach(function(p,i){if(p.r==null){pen=false;return;}d+=(pen?"L":"M")+x(i).toFixed(1)+" "+y(p).toFixed(1)+" ";pen=true;});
    if(d)g.appendChild(sv("path",{d:d,fill:"none",stroke:"#5b4cf0","stroke-width":2,"vector-effect":"non-scaling-stroke","stroke-linejoin":"round"}));
    t.forEach(function(p,i){var c=sv("circle",{cx:x(i),cy:p.r==null?H-P:y(p),r:2.6,fill:p.r==null?"#cf2a26":"#5b4cf0"});
      var ti=sv("title",{});ti.textContent=p.d+": "+(p.r==null?"not in this scan":"#"+p.r+" of "+p.n);c.appendChild(ti);g.appendChild(c);});
    return g;
  }
  function bar(label,frac,val,hint){
    var r=el("div","mb");r.title=hint||"";
    r.appendChild(el("span","ml",label));var b=el("span","mt"),f=el("i");f.style.width=Math.max(0,Math.min(100,Math.round(frac*100)))+"%";b.appendChild(f);r.appendChild(b);
    r.appendChild(el("span","mv",val));return r;
  }
  function perf(a,n){
    var p=el("div","perf"),h=el("div","ph"),score=Math.round(a.scores.best*100);
    h.appendChild(ring(score));
    var mid=el("div","pm");var vp=el("span","vb v-"+String(a.verdict||"").split(" ")[0],VT[a.verdict]||a.verdict||"—");mid.appendChild(vp);
    mid.appendChild(el("span","pc",(a.confidence&&a.confidence!=="—"?a.confidence+" confidence":"needs more scans")));h.appendChild(mid);
    var pos=el("div","pp");pos.appendChild(el("b",null,"#"+a.rank));pos.appendChild(el("span",null,"of "+n+" · top "+Math.max(1,Math.round(100-a.scores.impressions*100))+"%"));h.appendChild(pos);
    p.appendChild(h);
    var ch=el("div","pch");ch.appendChild(chart(a.trail));
    var tl=(a.trail||[]).length;ch.appendChild(el("div","pcap",tl>1?"Position in the last "+tl+" scans · shaded = top 40%":"Position chart fills in from the 2nd scan"));p.appendChild(ch);
    var bars=el("div","mbars");
    bars.appendChild(bar("Placement",a.scores.impressions,"top "+Math.max(1,Math.round(100-a.scores.impressions*100))+"%","Where Meta puts it in its own most-shown order"));
    bars.appendChild(bar("Momentum",Math.min(1,a.scores.rising*2),a.scores.rising>0?"+"+Math.round(a.scores.rising*100)+" pts":"flat","Places gained since the scan ~7 days earlier"));
    bars.appendChild(bar("Staying power",a.scores.sustained,Math.round(a.scores.sustained*100)+"%","Share of this month's scans in the top 40%"));
    bars.appendChild(bar("Longevity",Math.min(1,(a.liveDays||0)/60),a.liveDays!=null?a.liveDays+" days":"—","Days running; 60+ fills the bar"));
    bars.appendChild(bar("Scaling",a.dup>=3||a.multi?1:a.dup===2?0.5:0.08,a.dup>1?a.dup+" copies":"1 copy","Copies of this creative live at once"));
    p.appendChild(bars);
    if(a.evidence&&a.evidence.length){var ev=el("details","pev");ev.appendChild(el("summary",null,"Why this verdict"));var ul=el("ul");a.evidence.forEach(function(e){ul.appendChild(el("li",null,e));});ev.appendChild(ul);p.appendChild(ev);}
    return p;
  }
  function render(d){
    var tabs=$("tabs");tabs.textContent="";
    d.categories.forEach(function(c){var b=el("button",c.key===d.cat.key?"on":"",c.label);b.title='Search phrase: "'+c.query+'"';b.onclick=function(){S.cat=c.key;load();};tabs.appendChild(b);});
    S.cat=d.cat.key;
    $("bm").href=d.bookmarklet;
    var op=$("open");op.textContent="";d.categories.forEach(function(c){var a=el("a",null,c.label+" ↗");a.href=c.url;a.target="_blank";a.rel="noopener noreferrer";op.appendChild(a);});
    var pc=$("pcat");if(pc.options.length===1)d.categories.forEach(function(c){var o=el("option",null,c.label);o.value=c.key;pc.appendChild(o);});
    $("info").textContent=d.latest?("Last import "+new Date(d.latest.at).toLocaleString()+" · "+d.latest.n+" ads read"+(d.latest.total?" of ~"+d.latest.total.toLocaleString()+" live":"")+" · "+d.history.days+" day"+(d.history.days===1?"":"s")+" of history"):"No scans yet for this category: follow the steps below.";
    var s=$("strat");s.textContent="";
    s.appendChild(el("h2",null,"What the leaders have in common · "+d.cat.label));
    if(!d.strategy){s.appendChild(el("p","muted","No data yet."));}
    else{var st=d.strategy,k=el("div","kpis");
      k.appendChild(kpi(st.formats.video+"% / "+st.formats.image+"% / "+st.formats.carousel+"%","video / image / carousel"));
      k.appendChild(kpi(st.medianPrimaryText!=null?st.medianPrimaryText+" chars":"—","typical main text"));
      k.appendChild(kpi(st.withNumber+"%","use a $ amount or %"));
      k.appendChild(kpi(st.questions+"%","open with a question"));
      k.appendChild(kpi(st.scaled+"%","scaled (many copies)"));
      k.appendChild(kpi(st.longRunning+"%","running 30+ days"));
      s.appendChild(k);
      var L=el("div","lists");
      L.appendChild(list("Buttons",st.ctas,function(r){return r[0]+" · "+r[1];}));
      L.appendChild(list("Advertisers in the top 100",st.advertisers,function(r){return r[0]+" · "+r[1]+" ads";}));
      L.appendChild(list("Landing sites",st.landingSites,function(r){return (r[0]||"(none)")+" · "+r[1];}));
      L.appendChild(list("Phrases that keep coming back",st.phrases,function(r){return "“"+r[0]+"” · "+r[1]+" ads";}));
      s.appendChild(L);
      s.appendChild(el("p","muted","Based on the top "+st.based_on+" ads by Best performing."+(d.history.days<7?" Momentum and Sustained need about a week of daily scans to mean much.":"")));}
    drawFilters(d);
    var nw=$("nets");nw.textContent="";nw.hidden=!d.networks;
    if(d.networks){nw.appendChild(el("h2",null,"Who runs person-named aggregator ads · grouped by the site they send clicks to"));
      if(!d.networks.length)nw.appendChild(el("p","muted","None in this scan."));
      d.networks.forEach(function(g){var r=el("div","net");var h=el("div","net-h");h.appendChild(el("b",null,g.sites.join(" + ")));
        h.appendChild(el("span","muted",g.pages.length+" page"+(g.pages.length===1?"":"s")+" · "+g.ads+" ad"+(g.ads===1?"":"s")+" · links go to "+g.hosts.join(", ")));r.appendChild(h);
        var ps=el("div","net-p");g.pages.forEach(function(p){var b=el("button",null,p[0]+(p[1]>1?" ×"+p[1]:""));b.type="button";b.title="Show only this page's ads";
          b.onclick=function(){S.advertiser=p[0];S.limit=60;load();};ps.appendChild(b);});r.appendChild(ps);
        if(g.pages.length>1)r.appendChild(el("p","muted small","Several personal pages sending clicks to the same funnel"+(g.sites.length>1?" (one page uses more than one of these sites)":"")+": most likely one lead buyer or affiliate running all of them."));
        nw.appendChild(r);});}
    var wn=$("wanet");wn.textContent="";wn.hidden=!d.waPages;
    if(d.waPages){wn.appendChild(el("h2",null,"Who runs WhatsApp ads in this scan"));
      if(!d.waPages.length)wn.appendChild(el("p","muted","No click-to-WhatsApp ads in this scan."));
      d.waPages.forEach(function(g){var r=el("div","net"),h=el("div","net-h"),b=el("button",null,g.page);b.type="button";b.title="Show only this page's ads";
        b.onclick=function(){S.advertiser=g.page;S.limit=60;load();};var ps=el("div","net-p");ps.appendChild(b);r.appendChild(ps);
        h.appendChild(el("span","muted",g.ads+" WhatsApp ad"+(g.ads===1?"":"s")+(g.phones.length?" · chat number"+(g.phones.length>1?"s":"")+": +"+g.phones.join(", +"):" · number not captured (rescan to get it)")));r.appendChild(h);wn.appendChild(r);});}
    var fj=d.finalJob,fm=$("finmsg"),fb=$("finall");fb.disabled=!!(fj&&fj.running);
    fm.textContent=fj&&fj.running?"Following each ad's link to its final site… "+fj.done+" of "+fj.total+" done":fj&&fj.total?"Checked "+fj.total+" link"+(fj.total===1?"":"s")+". Pick a site in Final site to filter.":(d.facets&&d.facets.unchecked?d.facets.unchecked+" ads not checked yet":"All final sites checked");
    clearTimeout(window.__finT);if(fj&&fj.running)window.__finT=setTimeout(load,3000);
    $("count").textContent="Showing "+d.shown+" of "+d.matching+" matching ads"+(d.matching!==d.total?" ("+d.total+" in this scan)":"")+".";
    $("more").hidden=!(d.matching>d.shown&&d.shown<200);
    var g=$("grid");g.textContent="";
    d.ads.forEach(function(a,i){
      var c=el("article","ad"),t=el("div","top");t.appendChild(el("span","rk","#"+a.rank));t.appendChild(el("span","adv",a.advertiser));c.appendChild(t);
      c.appendChild(el("div","meta",(a.start?"Since "+a.start:"")+(a.liveDays!=null?" · "+a.liveDays+" days live":"")+" · "+a.media+(a.dup>1?" · "+a.dup+" copies":"")));
      if(a.img){var im=el("img");im.loading="lazy";im.referrerPolicy="no-referrer";im.alt="";im.src=a.img;im.onerror=function(){var n=el("div","noimg","Preview expired, open it on Meta");im.replaceWith(n);};c.appendChild(im);} else c.appendChild(el("div","noimg","No preview"));
      if(a.persona){var pz=el("div","pz");pz.appendChild(el("b",null,"Person-named aggregator"));
        var ul=el("ul");a.persona.reasons.forEach(function(r){ul.appendChild(el("li",null,r));});
        if(a.persona.network&&a.persona.network.length)ul.appendChild(el("li",null,"Same operator ("+a.persona.sites.join(" + ")+") as: "+a.persona.network.join(", ")));
        pz.appendChild(ul);c.appendChild(pz);}
      c.appendChild(el("div","copy",(a.copy||[]).join("\\n")));
      c.appendChild(finalBox(a));
      c.appendChild(perf(a,d.latest?d.latest.n:0));
      var f=el("div","foot");(a.tags||[]).forEach(function(tg){f.appendChild(el("span","tag t-"+tg,tg));});if(a.cta)f.appendChild(el("span","tag",a.cta));
      var l=el("a",null,"View on Meta ↗");l.href=a.link;l.target="_blank";l.rel="noopener noreferrer";f.appendChild(l);c.appendChild(f);g.appendChild(c);
    });
  }
  function pasteBox(a){
    var d=el("details","paste");d.open=!a.url;d.appendChild(el("summary",null,a.url?"Use a different link":"Paste the ad's real link"));
    var f=el("form"),i=el("input");i.type="url";i.required=true;i.placeholder="https://… (from a link checker, or the ad's button on Meta)";
    var b=el("button",null,"Find final site");b.type="submit";var m=el("span","muted");
    f.appendChild(i);f.appendChild(b);d.appendChild(f);d.appendChild(m);
    f.onsubmit=function(e){e.preventDefault();b.disabled=true;b.textContent="Following…";m.textContent="";
      post("/api/admin/trends/link",{cat:S.cat,id:a.id,url:i.value}).then(function(r){if(!r.ok){m.className="err";m.textContent=r.error;b.disabled=false;b.textContent="Find final site";return;}load();})
      .catch(function(){b.disabled=false;b.textContent="Retry";});};
    return d;
  }
  function finalBox(a){
    var w=el("div","fin"+(a.wa?" wa":"")),h=el("div","fin-h");w.appendChild(h);
    function pick(v){var b=el("button","site",v);b.type="button";b.title="Show only ads that land here";b.onclick=function(){S.final=v;S.limit=60;load();};return b;}
    h.appendChild(el("b",null,"Final site:"));
    if(a.wa){h.appendChild(pick("WhatsApp chat"));if(a.waPhone)h.appendChild(el("span",null,"+"+a.waPhone));return w;}
    if(!a.src){h.appendChild(el("span","muted","no link captured for this ad"));w.appendChild(pasteBox(a));return w;}
    var chk=el("button",null,a.final?"Recheck":"Check");chk.type="button";chk.title="Follow this ad's link now";
    chk.onclick=function(){chk.disabled=true;chk.textContent="Checking…";post("/api/admin/trends/final",{cat:S.cat,src:a.src}).then(function(){load();}).catch(function(){chk.disabled=false;chk.textContent="Retry";});};
    if(!a.final){h.appendChild(el("span","muted","not checked yet"));h.appendChild(chk);return w;}
    h.appendChild(pick(a.final.host));h.appendChild(el("span","muted",a.final.hops?a.final.hops+" redirect"+(a.final.hops===1?"":"s"):"no redirects"));h.appendChild(chk);
    if(a.final.err)w.appendChild(el("span","err","Stopped here: "+a.final.err));
    var pg=a.final.page;
    if(pg){
      if(pg.title)w.appendChild(el("span","pg","Page: "+pg.title));
      function chips(label,arr,key){if(!arr||!arr.length)return;var r=el("div","chips");r.appendChild(el("b",null,label));
        arr.forEach(function(x){var b=el("button",null,x);b.type="button";b.title="Show every ad that sends people here";b.onclick=function(){S.partner=x;S.limit=60;load();};r.appendChild(b);});w.appendChild(r);}
      chips("Companies named:",pg.brands);
      if(pg.networks&&pg.networks.length)w.appendChild(el("span","net2","Tools on the page: "+pg.networks.join(", ")));
      if(pg.phones&&pg.phones.length)w.appendChild(el("span",null,"Call numbers: "+pg.phones.join(", ")));
      if(pg.links&&pg.links.length){
        var od=el("details");od.open=pg.links.some(function(l){return l.out;});od.appendChild(el("summary",null,"Links out of this page ("+pg.links.length+")"));
        var ul=el("ol","offers");pg.links.forEach(function(l){var li=el("li");li.appendChild(el("span","lt",(l.text?"“"+l.text+"” → ":"")+l.host));
          if(l.out){li.appendChild(el("span",null," ⇒ "));var tb=el("button","to",l.out.err&&!l.out.host?"couldn't follow":l.out.host);tb.type="button";tb.title=l.out.final+(l.out.err?" · stopped: "+l.out.err:"");
            tb.onclick=function(){S.partner=l.out.host;S.limit=60;load();};li.appendChild(tb);}
          ul.appendChild(li);});od.appendChild(ul);
        var fl=el("button",null,pg.links.some(function(l){return l.out;})?"Follow again":"Follow these links to their final sites");fl.type="button";
        fl.title="Opens each link the way a visitor would, to see the company it ends at. Each one counts as a click on that link.";
        fl.onclick=function(){fl.disabled=true;fl.textContent="Following "+pg.links.length+" links…";post("/api/admin/trends/final",{cat:S.cat,src:a.src,follow:true}).then(function(){load();}).catch(function(){fl.disabled=false;fl.textContent="Retry";});};
        od.appendChild(fl);w.appendChild(od);
      } else w.appendChild(el("span","muted","No links leave this page in its HTML (it may be a quote form, or its offers load after a ZIP is typed)."));
    }
    var dt=el("details");dt.appendChild(el("summary",null,"Full path"));var ol=el("ol");
    (a.final.chain&&a.final.chain.length?a.final.chain:[a.final.url]).forEach(function(u){ol.appendChild(el("li",null,u));});dt.appendChild(ol);w.appendChild(dt);
    if(!a.url)w.appendChild(el("span","err","Older scan: only "+a.host+" was saved, so this is its home page, not where the ad really goes. Paste the ad's real link below, or rescan with the new bookmark."));
    w.appendChild(pasteBox(a));
    return w;
  }
  var FKEYS=["sort","media","verdict","age","copies","tag","advertiser","cta","host","final","partner","q","money","question","persona","wa","limit"];
  function load(){var q="?cat="+encodeURIComponent(S.cat);FKEYS.forEach(function(k){if(S[k]!==""&&S[k]!=null)q+="&"+k+"="+encodeURIComponent(S[k]);});get("/api/admin/trends"+q).then(render).catch(function(){});}
  var AGEL={"new":"Under 7 days","week":"7–29 days","30":"30+ days","60":"60+ days","90":"90+ days","180":"180+ days"};
  var VL={"WORKING":"Working","GAINING":"Gaining","LIKELY WORKING":"Likely working","STEADY":"Steady","FADING":"Fading","TOO EARLY":"Too early","NOT CHECKED":"Not checked","GONE":"Gone"};
  var QUICK=[["Running longest",{sort:"longest"}],["Running 90+ days",{age:"90"}],["Climbing now",{sort:"rising"}],["Working",{verdict:"WORKING"}],["Most copies",{sort:"copies"}],
    ["Newest",{sort:"newest"}],["Videos only",{media:"video"}],["Mentions \$ or %",{money:"1"}],["Person-named aggregators",{persona:"1"}],["WhatsApp ads",{wa:"1"}]];
  function isOn(o){for(var k in o)if(String(S[k])!==String(o[k]))return false;return true;}
  function fill(id,first,rows,lab){var sel=$(id),cur=S[sel.dataset.k];sel.textContent="";var o=el("option",null,first);o.value="";sel.appendChild(o);
    rows.forEach(function(r){if(!r[1]&&String(r[0])!==String(cur))return;var op=el("option",null,(lab?lab(r[0]):r[0])+" ("+r[1]+")");op.value=r[0];sel.appendChild(op);});sel.value=cur||"";}
  function drawFilters(d){
    var f=d.facets||{};
    fill("fverdict","Any verdict",(f.verdicts||[]).slice().sort(function(a,b){return Object.keys(VL).indexOf(a[0])-Object.keys(VL).indexOf(b[0]);}),function(v){return VL[v]||v;});
    fill("fage","Any length",f.ages||[],function(v){return AGEL[v]||v;});
    fill("ftag","Any tag",f.tags||[]);
    fill("fadv","All advertisers",f.advertisers||[]);
    fill("fcta","Any button",f.ctas||[]);
    fill("fhost","Any site",f.hosts||[]);
    fill("fpartner","Any company",f.partners||[]);
    fill("ffinal","Any final site",(f.finals||[]).concat(f.unchecked?[["-",f.unchecked]]:[]),function(v){return v==="-"?"Not checked yet":v;});
    $("sort").value=S.sort;$("media").value=S.media;$("fcopies").value=S.copies;$("fq").value=S.q;$("fmoney").checked=S.money==="1";$("fquestion").checked=S.question==="1";$("fpersona").checked=S.persona==="1";$("fwa").checked=S.wa==="1";
    $("nwa").textContent=f.was?"("+f.waPages+" page"+(f.waPages===1?"":"s")+", "+f.was+" ad"+(f.was===1?"":"s")+")":"(none in this scan)";
    $("npersona").textContent=f.personas?"("+f.personaPages+" page"+(f.personaPages===1?"":"s")+", "+f.personas+" ad"+(f.personas===1?"":"s")+")":"(none in this scan)";
    [["sort","best"],["media",""],["fverdict",""],["fage",""],["fcopies",""],["ftag",""],["fadv",""],["fcta",""],["fhost",""],["ffinal",""],["fpartner",""],["fq",""]].forEach(function(x){var e=$(x[0]);e.classList.toggle("on",e.value!==x[1]);});
    var qk=$("quick");qk.textContent="";QUICK.forEach(function(x){var b=el("button",isOn(x[1])?"on":"",x[0]);b.type="button";
      b.onclick=function(){var on=isOn(x[1]);for(var k in x[1])S[k]=on?(k==="sort"?"best":""):x[1][k];S.limit=60;load();};qk.appendChild(b);});
  }
  $("bm").onclick=function(e){e.preventDefault();alert("Drag this button onto your bookmarks bar, then click it on a Meta Ad Library page.");};
  $("imp").onclick=function(){
    var m=$("impmsg"),data;m.className="muted";
    try{data=JSON.parse($("paste").value);}catch(e){m.className="muted err";m.textContent="That isn't what the bookmark copies. Run Send to Ferum on an Ad Library page, press Copy for Ferum, and paste again.";return;}
    if($("pcat").value)data.cat=$("pcat").value;
    data.current=S.cat;
    m.textContent="Importing…";
    post("/api/admin/trends/import",data).then(function(r){if(!r.ok){m.className="muted err";m.textContent=r.error;return;}
      m.textContent=(r.duplicate?"Already saved in ":"Imported "+r.n+" ads into ")+r.catLabel+" ("+r.reason+"). "+(r.issues&&r.issues.length?"Notes: "+r.issues.join("; ")+".":"");$("paste").value="";S.cat=r.cat;load();}).catch(function(){m.className="muted err";m.textContent="Network error, try again.";});
  };
  $("sort").dataset.k="sort";$("media").dataset.k="media";
  [["fverdict","verdict"],["fage","age"],["fcopies","copies"],["ftag","tag"],["fadv","advertiser"],["fcta","cta"],["fhost","host"],["ffinal","final"],["fpartner","partner"]].forEach(function(x){$(x[0]).dataset.k=x[1];});
  ["sort","media","fverdict","fage","fcopies","ftag","fadv","fcta","fhost","ffinal","fpartner"].forEach(function(id){$(id).onchange=function(){S[this.dataset.k]=this.value;S.limit=60;load();};});
  var qt;$("fq").oninput=function(){var v=this.value;clearTimeout(qt);qt=setTimeout(function(){S.q=v.trim();S.limit=60;load();},300);};
  $("fmoney").onchange=function(){S.money=this.checked?"1":"";S.limit=60;load();};
  $("fquestion").onchange=function(){S.question=this.checked?"1":"";S.limit=60;load();};
  $("fpersona").onchange=function(){S.persona=this.checked?"1":"";S.limit=60;load();};
  $("fwa").onchange=function(){S.wa=this.checked?"1":"";S.limit=60;load();};
  $("finall").onclick=function(){var b=this;b.disabled=true;post("/api/admin/trends/final",{cat:S.cat,force:false}).then(function(){load();}).catch(function(){b.disabled=false;});};
  $("freset").onclick=function(){FKEYS.forEach(function(k){S[k]=k==="sort"?"best":k==="limit"?60:"";});load();};
  $("more").onclick=function(){S.limit=Math.min(200,(S.limit||60)+60);load();};
  load();
})();
</script></body></html>`;
const PAGE_H = withHeader(PAGE, "trends");
