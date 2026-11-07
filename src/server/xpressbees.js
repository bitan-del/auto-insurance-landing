/* ==========================================================================
   XPRESSBEES tracking — real EDD (expected delivery date) by AWB.

   Auth: POST /api/auth/generateToken with { username, password, secretkey }
   (all lowercase keys) -> a ~1h JWT. Tracking: POST GetCurrentShipmentStatus
   with headers { token, versionnumber: "v2" } and body { AWBNumber } -> the
   EDD lives at CurrentShipmentStatus.EDD as "DD-MM-YYYY HH:MM:SS" (v2+ only;
   v1 omits it). Best-effort: any failure returns "" so /track never breaks.
   ========================================================================== */
const AUTH_URL = "https://userauthapis.xbees.in/api/auth/generateToken";
const TRACK_URL = "https://apishipmenttracking.xbees.in/GetCurrentShipmentStatus";

let _tok = { token: "", at: 0 };

async function xbToken({ username, password, secretkey } = {}) {
  if (!username || !password || !secretkey) return "";
  if (_tok.token && Date.now() - _tok.at < 45 * 60000) return _tok.token; // reuse ~45m (token ~1h)
  try {
    const r = await fetch(AUTH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, secretkey }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (j && j.token) { _tok = { token: j.token, at: Date.now() }; return j.token; }
  } catch { /* network/timeout — caller falls back */ }
  return "";
}

// Real EDD for one AWB, normalized to "YYYY-MM-DD" (parseable) so the caller can prettify it.
// Returns "" on any miss. creds = { username, password, secretkey }.
export async function xpressbeesEdd(creds, awb) {
  const a = String(awb || "").replace(/\s/g, "");
  if (!a) return "";
  const token = await xbToken(creds);
  if (!token) return "";
  try {
    const r = await fetch(TRACK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", token, versionnumber: "v2" },
      body: JSON.stringify({ AWBNumber: a }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => null);
    const row = Array.isArray(j) ? j[0] : j;
    const edd = row && row.CurrentShipmentStatus && row.CurrentShipmentStatus.EDD;
    if (!edd) return "";
    const m = String(edd).match(/^(\d{2})-(\d{2})-(\d{4})/); // "DD-MM-YYYY HH:MM:SS" -> ISO date
    return m ? `${m[3]}-${m[2]}-${m[1]}` : String(edd);
  } catch { return ""; }
}
