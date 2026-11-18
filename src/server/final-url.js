/* Follows an ad's link the way a phone browser would, to find the site it finally lands on.
   - HTTP redirects (301/302/303/307/308), <meta http-equiv="refresh"> and the one-line JavaScript
     redirects click trackers use (location.href = "...", location.replace("...")) on small pages.
   - Only public http(s) hosts on ports 80/443: every DNS answer is checked inside the socket's own
     lookup, so a host can't be pointed at this server's private network between check and connect.
   - At most 10 hops, 8 s per hop, 25 s in all, 256 KB read per page. Nothing is ever executed. */
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import zlib from "node:zlib";

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const MAX_HOPS = 10, HOP_MS = 8000, TOTAL_MS = 25000, MAX_BODY = 256 * 1024;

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
      if (!next) return out(u, chain, r.status >= 400 ? "the page answered " + r.status : "");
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
