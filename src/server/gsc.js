/* ==========================================================================
   GOOGLE SEARCH CONSOLE — read-only organic search queries for the admin.

   This is the ONLY real source of Google organic keywords: Google strips the
   search term from the referrer ("not provided"), so the client-side analytics
   can never see it. Search Console reports the actual queries people typed, the
   page they landed on, and clicks / impressions / CTR / average position.

   Auth: OAuth2 authorization-code flow. The admin consents once in the browser
   (access_type=offline, prompt=consent) which returns a refresh token; that is
   stored server-side and exchanged for short-lived access tokens (cached). The
   only scope requested is webmasters.readonly — read-only, never mutates.

   Best-effort: any failure returns { ok:false, error } and never throws, so a
   Google outage or an expired token can't break the admin dashboard.
   ========================================================================== */

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const API = "https://searchconsole.googleapis.com/webmasters/v3";

const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
// requested window -> concrete YYYY-MM-DD start/end. Explicit from/to wins; else last-N-days.
// GSC data lags ~2-3 days, so the freshest rows may be partial (dataState:"all" includes them).
function dateRange(days, from, to) {
  if (isDay(from) && isDay(to)) return { startDate: from, endDate: to };
  const end = new Date();
  const start = new Date(end.getTime() - (Math.max(1, Number(days) || 28) - 1) * 86400000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  return { startDate: fmt(start), endDate: fmt(end) };
}

// access-token cache, keyed by the refresh token (tokens last ~1h; refresh early at ~55m)
let _tok = { key: "", token: "", exp: 0 };
async function getAccessToken(cred) {
  const now = Date.now();
  if (_tok.key === cred.refreshToken && _tok.token && now < _tok.exp) return _tok.token;
  const body = new URLSearchParams({
    client_id: cred.clientId, client_secret: cred.clientSecret,
    refresh_token: cred.refreshToken, grant_type: "refresh_token",
  });
  const r = await fetch(OAUTH_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(j.error_description || j.error || ("oauth " + r.status));
  _tok = { key: cred.refreshToken, token: j.access_token, exp: now + (Number(j.expires_in || 3600) - 300) * 1000 };
  return j.access_token;
}

// Build the Google consent URL the admin's browser is redirected to (step 1 of connect).
export function authUrl({ clientId, redirectUri, state }) {
  const p = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: "code",
    scope: SCOPE, access_type: "offline", prompt: "consent", include_granted_scopes: "true",
    state: state || "",
  });
  return OAUTH_AUTH_URL + "?" + p.toString();
}

// Exchange the one-time ?code from the callback for a refresh token (step 2 of connect).
export async function exchangeCode({ clientId, clientSecret, code, redirectUri }) {
  const body = new URLSearchParams({
    client_id: clientId, client_secret: clientSecret, code,
    redirect_uri: redirectUri, grant_type: "authorization_code",
  });
  const r = await fetch(OAUTH_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (!j.refresh_token && !j.access_token)) {
    throw new Error(j.error_description || j.error || ("token exchange failed (" + r.status + ")"));
  }
  return { refreshToken: j.refresh_token || "", accessToken: j.access_token || "" };
}

// The Search Console properties this Google account can read (for the site picker).
export async function listSites(cred) {
  if (!cred.clientId || !cred.clientSecret || !cred.refreshToken) return { ok: false, error: "Search Console not connected" };
  try {
    const token = await getAccessToken(cred);
    const r = await fetch(API + "/sites", { headers: { Authorization: "Bearer " + token } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error && j.error.message) || ("HTTP " + r.status));
    const sites = (j.siteEntry || [])
      .filter((s) => s.permissionLevel !== "siteUnverifiedUser")
      .map((s) => ({ siteUrl: s.siteUrl, permission: s.permissionLevel }));
    return { ok: true, sites };
  } catch (e) { return { ok: false, error: e.message }; }
}

// Top organic-search rows for a window. dimensions default to query; pass ["query","page"]
// or ["page"] for other breakdowns. Returns { ok, rows:[{keys,clicks,impressions,ctr,position}] }.
export async function fetchSearchAnalytics({ cred, siteUrl, days = 28, from, to, limit = 250, dimensions = ["query"] } = {}) {
  if (!cred || !cred.clientId || !cred.clientSecret || !cred.refreshToken) return { ok: false, error: "Search Console not connected (Settings → Connect Google Search Console)" };
  if (!siteUrl) return { ok: false, error: "No Search Console property selected yet" };
  try {
    const token = await getAccessToken(cred);
    const { startDate, endDate } = dateRange(days, from, to);
    const r = await fetch(API + "/sites/" + encodeURIComponent(siteUrl) + "/searchAnalytics/query", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ startDate, endDate, dimensions, rowLimit: Math.min(1000, Math.max(1, limit)), dataState: "all", type: "web" }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error && j.error.message) || ("HTTP " + r.status));
    const rows = (j.rows || []).map((row) => ({
      keys: row.keys || [], clicks: row.clicks || 0, impressions: row.impressions || 0,
      ctr: row.ctr || 0, position: row.position || 0,
    }));
    const tot = rows.reduce((a, x) => ({ clicks: a.clicks + x.clicks, impressions: a.impressions + x.impressions }), { clicks: 0, impressions: 0 });
    return { ok: true, siteUrl, startDate, endDate, dimensions, rows, totals: { clicks: tot.clicks, impressions: tot.impressions, ctr: tot.impressions ? tot.clicks / tot.impressions : 0 } };
  } catch (e) { return { ok: false, error: e.message }; }
}
