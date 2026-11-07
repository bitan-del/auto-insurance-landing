/* ==========================================================================
   LOCATION VERIFICATION — cross-check the GPS location a customer shares on
   WhatsApp (via the OutreachPro/dakiya bot) against the address they typed at
   checkout, and return a verdict for the admin.

   How the data connects:
   - OpenWA reverse-geocodes every inbound WhatsApp location and stores
     { latitude, longitude, placeName, city, ... } on the message.
   - Inbound locations land in the customer's "@lid" chat (WhatsApp privacy id),
     NOT "<phone>@c.us". The contacts list bridges them: a contact row has
     id="<phone>@c.us" and number="<lid>", so phone -> lid -> location chat.
   - We pull the pincode out of the reverse-geocoded placeName and compare it
     (plus city/state) to the checkout address.
   ========================================================================== */

const UA = "Mozilla/5.0 (compatible; NutriherbsAdmin/1.0)";

async function owaGet(op, path) {
  const url = `${op.baseUrl.replace(/\/$/, "")}${path}`;
  const res = await fetch(url, { headers: { "X-API-Key": op.apiKey, "User-Agent": UA } });
  if (!res.ok) throw new Error(`owa ${res.status} ${path}`);
  return res.json();
}

const pin6 = (s) => { const m = String(s || "").match(/\b(\d{6})\b/); return m ? m[1] : null; };
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z]/g, "");

// Cache the contacts list per session (it's the same for every lead lookup).
const _contacts = new Map(); // sessionId -> { rows, ts }
const CONTACTS_TTL = 5 * 60 * 1000;
async function getContacts(op) {
  const c = _contacts.get(op.sessionId);
  if (c && Date.now() - c.ts < CONTACTS_TTL) return c.rows;
  const contacts = await owaGet(op, `/api/sessions/${op.sessionId}/contacts`);
  const rows = Array.isArray(contacts) ? contacts : (contacts.data || contacts.contacts || []);
  _contacts.set(op.sessionId, { rows, ts: Date.now() });
  return rows;
}

// Resolve a phone number to the latest WhatsApp location the customer shared.
async function getCustomerLocation(op, phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return null;
  const pn = digits.length === 10 ? "91" + digits : digits;

  const candidates = [pn + "@c.us"];
  try {
    const rows = await getContacts(op);
    for (const c of rows) {
      const id = String(c.id || "");
      const num = String(c.number || "");
      // contact row tying this phone to its LID -> the lid chat holds inbound msgs
      if (id === pn + "@c.us" && num && num !== pn && !id.startsWith(num)) {
        candidates.push(num + "@lid");
      }
    }
  } catch { /* contacts unavailable: fall back to the c.us chat only */ }

  const seen = new Set();
  for (const chat of candidates) {
    if (seen.has(chat)) continue;
    seen.add(chat);
    try {
      const conv = await owaGet(op, `/api/sessions/${op.sessionId}/conversations/${chat}`);
      const msgs = Array.isArray(conv) ? conv : (conv.messages || conv.data || []);
      const locs = msgs.filter((m) => m.location && typeof m.location.latitude === "number");
      if (locs.length) return locs[locs.length - 1].location; // latest shared location
    } catch { /* try next candidate */ }
  }
  return null;
}

/* Return a verdict object for one lead. status:
   verified | review | mismatch | no_location | no_address | no_phone | unconfigured | error */
export async function verifyLocation(config, lead) {
  const op = (config.whatsapp && config.whatsapp.outreachpro) || {};
  if (!op.apiKey || !op.sessionId || !op.baseUrl) return { status: "unconfigured" };
  if (!lead.phone) return { status: "no_phone" };

  let loc;
  try { loc = await getCustomerLocation(op, lead.phone); }
  catch (e) { return { status: "error", error: e.message }; }
  if (!loc) return { status: "no_location" };

  const place = loc.placeName || loc.address || "";
  const sharedPin = pin6(place);
  const sharedCity = loc.city || "";
  const coPin = (lead.pincode || "").trim();
  const coCity = (lead.city || "").trim();
  const coState = (lead.state || "").trim();

  let status;
  // Only "gps_only" when checkout captured NO location at all (pin/city/state).
  // A state-only partial still falls through so we can match at state level.
  if (!coPin && !coCity && !coState) status = "gps_only";
  else if (sharedPin && coPin && sharedPin === coPin) status = "verified";
  else if (
    (coCity && norm(place).includes(norm(coCity))) ||
    (sharedCity && coCity && norm(sharedCity) === norm(coCity)) ||
    (coState && norm(place).includes(norm(coState)))
  ) status = "review";
  else status = "mismatch";

  return {
    status,
    sharedPincode: sharedPin,
    sharedCity,
    placeName: place,
    lat: loc.latitude,
    lng: loc.longitude,
    checkoutPincode: coPin,
    checkoutCity: coCity,
    checkoutState: coState,
    mapUrl: `https://www.google.com/maps?q=${loc.latitude},${loc.longitude}`,
  };
}
