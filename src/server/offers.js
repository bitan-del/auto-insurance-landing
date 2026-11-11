/* Partner offer pages (/offers/<industry>) and the tracked partner redirect.
 *
 *   GET /api/offers/<industry>   offers for one industry (no raw partner URLs; each card links /out/<id>)
 *   GET /out/<id>?cid=&sid=      records the click, then 302s to the partner's tracking link
 *   GET /api/admin/offer-clicks  clicks per offer, last 30 days (admin login)
 *
 * Nothing personal travels to partners here: only the partner's own tracking link is used, unchanged.
 */
import crypto from "node:crypto";
import { VERTICALS, offerById } from "./offers-data.js";

const clip = (v, n = 120) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, n);
const safeId = (v) => (/^[A-Za-z0-9_-]{1,80}$/.test(String(v || "")) ? String(v) : "");

export function createOffers({ db, isAuthed, send }) {
  db.exec(`CREATE TABLE IF NOT EXISTS ins_offer_clicks (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, offer_id TEXT, vertical TEXT, click_id TEXT, session_id TEXT,
    utm_source TEXT, utm_campaign TEXT, utm_content TEXT, ip TEXT, ua TEXT)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_insoffer_at ON ins_offer_clicks(created_at)");
  const qClick = db.prepare(`INSERT INTO ins_offer_clicks (id, created_at, offer_id, vertical, click_id, session_id,
    utm_source, utm_campaign, utm_content, ip, ua) VALUES (:id, :created_at, :offer_id, :vertical, :click_id, :session_id,
    :utm_source, :utm_campaign, :utm_content, :ip, :ua)`);

  function publicList(key) {
    const v = VERTICALS[key];
    if (!v) return null;
    const others = Object.entries(VERTICALS).map(([k, x]) => ({ key: k, label: x.label }));
    return {
      vertical: key, label: v.label, title: v.title, heading: v.heading, intro: v.intro, disclosure: v.disclosure, others,
      offers: v.offers.filter((o) => !o.paused).map((o) => ({
        id: o.id, name: o.name, cta: o.cta, tagline: o.tagline || "", features: o.features || [], fine: o.fine || "",
        badge: o.badge || "", monogram: o.monogram || "", logo: o.logo ? "/assets/partners/" + o.logo : "", href: "/out/" + o.id,
      })),
    };
  }

  async function handle(req, res, method, url, ip) {
    const path = url.split("?")[0];
    if (method === "GET" && path.startsWith("/api/offers/")) {
      const d = publicList(path.slice("/api/offers/".length));
      if (!d) { send(res, 404, { error: "not_found" }); return true; }
      send(res, 200, d, { "Cache-Control": "public, max-age=300" });
      return true;
    }
    if (method === "GET" && path.startsWith("/out/")) {
      const o = offerById(path.slice(5));
      if (!o || !/^https:\/\//.test(o.url)) { res.writeHead(302, { Location: "/" }); res.end(); return true; }
      const q = new URL(url, "http://x").searchParams;
      try {
        qClick.run({ id: "oc_" + crypto.randomBytes(9).toString("base64url"), created_at: new Date().toISOString(),
          offer_id: o.id, vertical: o.vertical, click_id: safeId(q.get("cid")), session_id: safeId(q.get("sid")),
          utm_source: clip(q.get("utm_source")), utm_campaign: clip(q.get("utm_campaign"), 200), utm_content: clip(q.get("utm_content"), 200),
          ip: clip(ip, 64), ua: clip(req.headers["user-agent"], 300) });
      } catch (e) { console.error("[offers] click record failed:", e.message); }
      res.writeHead(302, { Location: o.url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer-when-downgrade" });
      res.end();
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
