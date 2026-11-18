/* Follows an ad's link the way a phone browser would, to find the site it finally lands on.
   - HTTP redirects (301/302/303/307/308), <meta http-equiv="refresh"> and the one-line JavaScript
     redirects click trackers use (location.href = "...", location.replace("...")) on small pages.
   - Only public http(s) hosts on ports 80/443: every DNS answer is checked inside the socket's own
     lookup, so a host can't be pointed at this server's private network between check and connect.
   - At most 10 hops, 8 s per hop, 25 s in all, 1.5 MB read per page. Nothing is ever executed. */
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import zlib from "node:zlib";

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const MAX_HOPS = 10, HOP_MS = 8000, TOTAL_MS = 25000, MAX_BODY = 1536 * 1024;

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    const m = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m) return isPrivateIp(m[1]);
    return s === "::" || s === "::1" || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || /^ff/.test(s) || s.startsWith("64:ff9b:") || s.startsWith("2001:db8:");
  }
  return true;
}
function safeLookup(host, opts, cb) {
  dns.lookup(host, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const list = (addrs || []).filter((a) => !isPrivateIp(a.address));
    if (!list.length || list.length !== addrs.length) return cb(Object.assign(new Error("private address"), { code: "EPRIVATE" }));
    if (opts && opts.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

export function checkUrl(raw) {
  let u; try { u = new URL(String(raw)); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  if (u.port && !["80", "443"].includes(u.port)) return null;
  const h = u.hostname.replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return null;
  if (net.isIP(h) && isPrivateIp(h)) return null;
  return u;
}

function get(u, signal) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(u, { method: "GET", lookup: safeLookup, signal, timeout: HOP_MS,
      headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9", "Accept-Encoding": "gzip, deflate, br" } }, (res) => {
      const loc = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc) { res.resume(); return resolve({ status: res.statusCode, location: loc }); }
      const type = String(res.headers["content-type"] || "");
      if (!/html/i.test(type)) { res.resume(); return resolve({ status: res.statusCode, type }); }
      const enc = String(res.headers["content-encoding"] || "").toLowerCase();
      const body = enc === "gzip" ? res.pipe(zlib.createGunzip()) : enc === "deflate" ? res.pipe(zlib.createInflate()) : enc === "br" ? res.pipe(zlib.createBrotliDecompress()) : res;
      const chunks = []; let n = 0, done = false;
      const finish = () => { if (done) return; done = true; resolve({ status: res.statusCode, type, html: Buffer.concat(chunks).toString("utf8") }); };
      body.on("data", (c) => { n += c.length; chunks.push(c); if (n >= MAX_BODY) { finish(); req.destroy(); } });
      body.on("end", finish); body.on("error", () => finish());
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}

const unq = (s) => s.replace(/&amp;/g, "&").replace(/\\\//g, "/").trim();
/* The next URL a small redirect page sends the browser to, or null for a real page. */
export function pageRedirect(html) {
  const meta = html.match(/<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["']?\s*\d+\s*;\s*url\s*=\s*['"]?([^"'>\s]+)/i)
    || html.match(/<meta[^>]+content=["']?\s*\d+\s*;\s*url\s*=\s*['"]?([^"'>\s]+)[^>]*http-equiv=["']?refresh/i);
  if (meta) return unq(meta[1]);
  // a click tracker's page is tiny; a real landing page that merely mentions location.href is not followed
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (html.length > 30000 || text.length > 400) return null;
  const js = html.match(/(?:window\.|document\.|top\.|self\.)?location(?:\.href)?\s*=\s*["'`]([^"'`]+)["'`]/i)
    || html.match(/location\.(?:replace|assign)\(\s*["'`]([^"'`]+)["'`]\s*\)/i);
  return js ? unq(js[1]) : null;
}

const WA = /(^|\.)(wa\.me|whatsapp\.com)$/i;

/* → { final, host, hops, chain, err } — err set when the chain could not be followed to the end. */
export async function resolveFinal(start) {
  let u = checkUrl(start);
  if (!u) return { final: String(start || ""), host: "", hops: 0, chain: [], err: "not a public web address" };
  const chain = [u.href], seen = new Set([u.href]);
  const ctl = new AbortController(), stop = setTimeout(() => ctl.abort(), TOTAL_MS);
  try {
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      if (WA.test(u.hostname)) break;   // a WhatsApp chat link is the end of the road
      let r;
      try { r = await get(u, ctl.signal); }
      catch (e) { return out(u, chain, e.code === "EPRIVATE" ? "points at a private address" : e.name === "AbortError" ? "took too long" : "couldn't connect (" + (e.code || e.message || "error") + ")"); }
      const next = r.location || (r.html && r.status < 400 ? pageRedirect(r.html) : null);
      if (!next) return { ...out(u, chain, r.status >= 400 ? "the page answered " + r.status : ""), page: r.html && r.status < 400 ? analyzePage(r.html, u) : null };
      let nu; try { nu = checkUrl(new URL(next, u)); } catch { nu = null; }
      if (!nu) return out(u, chain, "redirects to a non-web address");
      if (seen.has(nu.href)) return out(nu, chain, "redirect loop");
      seen.add(nu.href); chain.push(nu.href); u = nu;
    }
    return out(u, chain, chain.length > MAX_HOPS ? "more than " + MAX_HOPS + " redirects" : "");
  } finally { clearTimeout(stop); }
}
function out(u, chain, err) {
  return { final: u.href, host: u.hostname.replace(/^www\./, "").toLowerCase(), hops: chain.length - 1, chain: chain.map((x) => x.slice(0, 1500)), err: err || "" };
}

/* ---- what the final page sends people on to ----
   Read from the page's HTML only (nothing on it is clicked): the links that leave the site (offer buttons,
   "Get my quote" links), carriers named in those links or logos, the offer networks and lead-capture tools
   whose scripts are on the page, and phone numbers for call funnels. Offer walls that only load after a ZIP
   is typed are not in the HTML; the network line still says who supplies them. */
const CARRIERS = [["Progressive", /progressive/i], ["GEICO", /geico/i], ["State Farm", /state\s?farm/i], ["Allstate", /allstate/i],
  ["Liberty Mutual", /liberty\s?mutual/i], ["Farmers", /farmers(insurance|\.com)|farmers insurance/i], ["Nationwide", /nationwide/i], ["Travelers", /travelers(\.com| insurance)/i],
  ["USAA", /usaa/i], ["American Family", /amfam|american family/i], ["Root", /joinroot|root insurance/i], ["Lemonade", /lemonade/i], ["The General", /thegeneral|the general/i],
  ["Direct Auto", /directauto|direct auto/i], ["Mercury", /mercuryinsurance|mercury insurance/i], ["Safeco", /safeco/i], ["Kemper", /kemper/i], ["Dairyland", /dairyland/i],
  ["Bristol West", /bristolwest|bristol west/i], ["The Hartford", /thehartford|the hartford/i], ["Clearcover", /clearcover/i], ["Elephant", /elephant(\.com| insurance)/i],
  ["Infinity", /infinityauto|infinity insurance/i], ["Erie", /erieinsurance|erie insurance/i], ["National General", /nationalgeneral|national general/i], ["Gainsco", /gainsco/i],
  ["Esurance", /esurance/i], ["Assurance IQ", /assurance\.com|assuranceiq/i], ["Compare.com", /compare\.com/i], ["Insurify", /insurify/i], ["The Zebra", /thezebra|the zebra/i],
  ["EverQuote", /everquote/i], ["SmartFinancial", /smartfinancial/i], ["Gabi", /gabi\.com/i], ["Jerry", /getjerry/i], ["NerdWallet", /nerdwallet/i], ["Policygenius", /policygenius/i]];
const NETWORKS = [["MediaAlpha (offer wall)", /mediaalpha/i], ["QuinStreet", /quinstreet|qs-cdn|qnst/i], ["EverQuote (widget)", /everquote\.com\/(?:widget|embed)|eq-widget/i],
  ["SmartFinancial (widget)", /smartfinancial\.com\/(?:widget|embed)/i], ["Digital Media Solutions", /digitalmediasolutions|dmsgroup/i], ["Excel Impact", /excelimpact/i],
  ["TrustedForm (lead is certified for sale)", /trustedform|activeprospect/i], ["Jornaya LeadiD (lead is certified for sale)", /leadid|jornaya/i],
  ["Ringba (calls are tracked and sold)", /ringba/i], ["Invoca (call tracking)", /invoca/i], ["Retreaver (call tracking)", /retreaver/i],
  ["Everflow (affiliate tracker)", /everflow|\/aff_c\?|\/aff_r\?/i], ["Voluum (tracker)", /voluum/i], ["RedTrack (tracker)", /redtrack/i], ["ClickFlare (tracker)", /clickflare/i],
  ["Spunkstats (tracker)", /spunkstats/i], ["HasOffers / TUNE", /hasoffers|tune\.com/i]];
const SKIP_HOST = /(^|\.)(facebook|fb|instagram|twitter|x|youtube|youtu|google|googleapis|gstatic|googletagmanager|doubleclick|apple|linkedin|tiktok|pinterest|w3|schema|cloudflare|jsdelivr|unpkg|bing|microsoft|wordpress|wp|gravatar|trustpilot|bbb|truste|onetrust|cookiebot|hotjar|clarity)\.(com|org|net|be|co|ms|io)$/i;
const rootOf = (h) => h.replace(/^www\./, "").split(".").slice(-2).join(".").toLowerCase();
const strip = (s) => s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
export function analyzePage(html, base) {
  const own = rootOf(base.hostname), links = [], seen = new Set(), brandHits = new Set(), nets = new Set(), phones = new Set();
  const title = strip((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "").slice(0, 160);
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = (m[1].match(/href\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (!href) continue;
    const alt = (m[2].match(/alt\s*=\s*["']([^"']*)["']/i) || [])[1] || "";
    const text = (strip(m[2]) || alt || (m[1].match(/(?:title|aria-label)\s*=\s*["']([^"']*)["']/i) || [])[1] || "").slice(0, 80);
    const tel = href.match(/^tel:\s*([+\d().\-\s]{7,20})/i); if (tel) { phones.add(tel[1].replace(/[^\d+]/g, "")); continue; }
    let u; try { u = new URL(href.replace(/&amp;/g, "&"), base); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || SKIP_HOST.test(u.hostname) || rootOf(u.hostname) === own) continue;
    for (const [n, re] of CARRIERS) if (re.test(u.hostname) || re.test(text) || re.test(u.search)) brandHits.add(n);
    if (seen.has(u.href) || links.length >= 15) continue;
    seen.add(u.href); links.push({ url: u.href.slice(0, 1500), host: u.hostname.replace(/^www\./, "").toLowerCase(), text });
  }
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) { const t = m[0]; for (const [n, re] of CARRIERS) if (re.test((t.match(/alt\s*=\s*["']([^"']*)/i) || [])[1] || "") || re.test((t.match(/src\s*=\s*["']([^"']*)/i) || [])[1] || "")) brandHits.add(n); }
  for (const [n, re] of NETWORKS) if (re.test(html)) nets.add(n);
  const ownBrand = CARRIERS.find(([, re]) => re.test(base.hostname));
  if (ownBrand) brandHits.delete(ownBrand[0]);   // a carrier's own site naming itself says nothing
  return { title, links, brands: [...brandHits], networks: [...nets], phones: [...phones].slice(0, 5) };
}
