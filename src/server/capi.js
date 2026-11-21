/* ==========================================================================
   META CONVERSIONS API (CAPI) — server-side mirror of the browser pixel.
   Sends events to Meta with the SAME event_id as the browser pixel so Meta
   de-duplicates the pair (browser + server). This recovers conversions lost
   to ad-blockers, iOS/ITP and dropped beacons, and improves match quality.

   Zero external dependencies. Safe no-op until META_CAPI_TOKEN is configured —
   if there is no token, sendCapiEvent() returns immediately and never throws,
   so orders are never affected.
   ========================================================================== */
import crypto from "node:crypto";

const GRAPH_VERSION = "v21.0";

const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");

// Meta normalization rules before hashing.
const normEmail = (v) => String(v || "").trim().toLowerCase();
const normName  = (v) => String(v || "").trim().toLowerCase();
const normCity  = (v) => String(v || "").trim().toLowerCase().replace(/[^a-z]/g, "");
const normState = (v) => String(v || "").trim().toLowerCase().replace(/[^a-z]/g, "");
const normZip   = (v) => String(v || "").trim().toLowerCase().replace(/\s/g, "");
const normPhone = (v) => {
  const d = String(v || "").replace(/\D/g, "");
  if (!d) return "";
  return d.length === 10 ? "91" + d : d; // assume India if a bare 10-digit number
};
const h = (v) => (v ? sha256(v) : undefined);

function buildUserData(u = {}) {
  const ud = {};
  if (u.email)     ud.em = [h(normEmail(u.email))];
  // US leads: a bare 10-digit number is +1 (normPhone's India default is for the old store's events)
  const ph = String(u.country || "").toLowerCase() === "us" ? ((d) => (d.length === 10 ? "1" + d : d))(String(u.phone || "").replace(/\D/g, "")) : normPhone(u.phone);
  if (ph) ud.ph = [h(ph)];
  if (u.firstName) ud.fn = [h(normName(u.firstName))];
  if (u.lastName)  ud.ln = [h(normName(u.lastName))];
  if (u.city)      ud.ct = [h(normCity(u.city))];
  if (u.state)     ud.st = [h(normState(u.state))];
  if (u.zip)       ud.zp = [h(normZip(u.zip))];
  if (u.country)   ud.country = [h(String(u.country).trim().toLowerCase())];
  if (u.sessionId) ud.external_id = [h(String(u.sessionId).trim().toLowerCase())];
  // these three must NOT be hashed
  if (u.ip)        ud.client_ip_address = u.ip;
  if (u.userAgent) ud.client_user_agent = u.userAgent;
  if (u.fbp)       ud.fbp = u.fbp;
  if (u.fbc)       ud.fbc = u.fbc;
  return ud;
}

/* Fire one server-side event. Fire-and-forget friendly: never rejects. */
/* actionSource defaults to "website" so every existing caller behaves exactly as before. Events
   that are NOT a browser action (an RTO score arriving on a webhook, a parcel being delivered days
   later) pass "other" — Meta requires an event_source_url alongside "website", which those events
   have no honest value for. */
/* pixelId (optional) sends to another pixel the same token can reach (a landing page with its own pixel);
   eventTime (optional, unix seconds) dates the event when it happened, e.g. a partner conversion found later. */
export async function sendCapiEvent({ config, eventName, eventId, eventSourceUrl, user, custom, actionSource, pixelId: pixelOverride, eventTime }) {
  const capi = (config && config.capi) || {};
  const token = capi.token;
  const pixelId = pixelOverride || capi.pixelId;
  if (!token || !pixelId) return { skipped: true, reason: "capi not configured" };

  const event = {
    event_name: eventName,
    event_time: eventTime || Math.floor(Date.now() / 1000),
    event_id: eventId,
    action_source: actionSource || "website",
    ...(eventSourceUrl ? { event_source_url: eventSourceUrl } : {}),
    user_data: buildUserData(user || {}),
    ...(custom ? { custom_data: custom } : {}),
  };

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${pixelId}/events?access_token=${encodeURIComponent(token)}`;
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: [event], ...(capi.testCode ? { test_event_code: capi.testCode } : {}) }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error(`[capi] ${eventName} to ${pixelId} failed:`, (j.error && j.error.message) || r.status);
      return { ok: false, error: (j.error && j.error.message) || r.status };
    }
    console.log(`[capi] ${eventName} sent to ${pixelId} (event_id=${eventId}) received=${j.events_received ?? "?"}`);
    return { ok: true, received: j.events_received };
  } catch (e) {
    console.error(`[capi] ${eventName} error:`, e.message);
    return { ok: false, error: e.message };
  }
}

/* Read one cookie value from a request (used for _fbp / _fbc). */
export function readCookie(req, name) {
  const raw = (req.headers && req.headers.cookie) || "";
  const m = raw.match(new RegExp("(?:^|;\\s*)" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : "";
}
