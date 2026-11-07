/* ==========================================================================
   GOOGLE ADS — read-only reporting for the admin Ads panel.

   Pulls spend / impressions / clicks / CTR / CPC / conversions / conversion
   value for the configured ad account — account totals, per-campaign rows, and
   a daily series — plus Google-reported conversions/value so the panel can show
   Google's own ROAS beside our first-party orders/revenue (mirrors meta-ads.js).

   Auth: OAuth2 refresh-token flow (client id/secret + refresh token) -> a short-
   lived access token (cached), a developer token, and — because the ad account
   sits under an MCC — the manager account in the `login-customer-id` header.
   Everything is read-only (googleAds:search); this module never mutates anything.

   Best-effort: any failure returns { ok:false, error } and never throws, so a
   Google outage or an expired token can't break the admin dashboard.
   ========================================================================== */

/* Google Ads API version. Google retires versions ~yearly, so this WILL break again on a schedule
   nobody is watching — which makes the failure mode matter as much as the value.

   ⚠️ A RETIRED VERSION IS A BARE 404, NOT AN ERROR MESSAGE. The note here used to say the API
   answers UNSUPPORTED_VERSION. It does not: the whole path stops existing, so there is no JSON body
   to read a reason out of, and the panel showed exactly "Google Ads error: HTTP 404" — naming
   neither the cause nor the fix. That is why this sat broken instead of being obvious. The 404
   branch in gaql() below now says what it is.

   To find a live version, probe UNAUTHENTICATED — 401 means the version exists and only auth is
   missing, 404 means it is gone. No credentials involved:

     for v in v22 v23 v24 v25; do curl -s -o /dev/null -w "$v %{http_code}\n" -X POST \
       -H 'Content-Type: application/json' -d '{}' \
       "https://googleads.googleapis.com/$v/customers/1234567890/googleAds:search"; done

   Measured 2026-08-26: v17–v21 all 404 (retired), v22/v23/v24 all 401 (live). v21 was the pinned
   value, hence the outage. v23 over v22 because v22 is the oldest live one and sunsets first; v23
   over v24 because every GAQL field this module asks for is a long-stable core field, so the newest
   version buys nothing and carries one more unknown. */
const API_VERSION = "v23";
const OAUTH_URL = "https://oauth2.googleapis.com/token";

const digits = (s) => String(s || "").replace(/\D/g, "");
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));

// access-token cache, keyed by the refresh token (tokens last ~1h; refresh at 55m)
let _tok = { key: "", token: "", exp: 0 };
async function getAccessToken(cred) {
  const now = Date.now();
  if (_tok.key === cred.refreshToken && _tok.token && now < _tok.exp) return _tok.token;
  const body = new URLSearchParams({
    client_id: cred.clientId, client_secret: cred.clientSecret,
    refresh_token: cred.refreshToken, grant_type: "refresh_token",
  });
  const r = await fetch(OAUTH_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(j.error_description || j.error || ("oauth " + r.status));
  _tok = { key: cred.refreshToken, token: j.access_token, exp: now + (Number(j.expires_in || 3600) - 300) * 1000 };
  return j.access_token;
}

async function gaql(cred, token, query) {
  const url = `https://googleads.googleapis.com/${API_VERSION}/customers/${digits(cred.customerId)}/googleAds:search`;
  const headers = { Authorization: "Bearer " + token, "developer-token": cred.devToken, "Content-Type": "application/json" };
  const login = digits(cred.loginCustomerId || "");
  if (login) headers["login-customer-id"] = login;  // required when the account is under an MCC
  const r = await fetch(url, { method: "POST", headers, body: JSON.stringify({ query }) });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = null; }
  if (!r.ok || !j || j.error) {
    const errs = j && j.error && j.error.details && j.error.details[0] && j.error.details[0].errors;
    /* 404 here means the VERSION IN THE URL is gone — not a bad account and not a bad query. A
       retired version takes the whole path with it, so nothing comes back that can explain itself.
       Say it plainly, because a naked "HTTP 404" sent this straight to a dead end. */
    if (r.status === 404) {
      throw new Error("Google Ads API " + API_VERSION + " is retired (HTTP 404) — bump API_VERSION"
        + " in src/server/google-ads.js. Probe for a live one: POST to"
        + " googleads.googleapis.com/vNN/customers/1234567890/googleAds:search — 401 = live, 404 = gone.");
    }
    const msg = (errs && errs[0] && errs[0].message) || (j && j.error && j.error.message) || `HTTP ${r.status}`;
    throw new Error(msg);
  }
  return j.results || [];
}

// requested window -> concrete from/to (YYYY-MM-DD). Explicit from/to wins (dashboard
// calendar); otherwise last-N-days ending today.
function dateRange(days, from, to) {
  if (isDay(from) && isDay(to)) return { from, to };
  const d = Number(days) || 7;
  const end = new Date();
  const start = new Date(end.getTime() - (d - 1) * 86400000);
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
}

/**
 * Fetch the Google Ads breakdown for the admin panel.
 * @returns { ok, account, currency, totals, campaigns[], series[], generatedAt } | { ok:false, error }
 */
export async function fetchGoogleAds({ config, days = 7, from, to, includeCampaigns } = {}) {
  // Campaign selector: when a non-empty include-list is set, only those campaigns count toward
  // totals / series / P&L (the account's other-product campaigns are excluded). Empty = all.
  const incSet = new Set((includeCampaigns || []).map(String));
  const hasFilter = incSet.size > 0;
  const g = (config && config.googleAds) || {};
  const cred = {
    devToken: g.devToken, clientId: g.clientId, clientSecret: g.clientSecret,
    refreshToken: g.refreshToken, customerId: g.customerId, loginCustomerId: g.loginCustomerId,
  };
  if (!cred.devToken || !cred.clientId || !cred.clientSecret || !cred.refreshToken || !cred.customerId) {
    return { ok: false, error: "Google Ads not configured (developer token, client id/secret, refresh token, customer id required)" };
  }
  const { from: F, to: T } = dateRange(days, from, to);
  try {
    const token = await getAccessToken(cred);

    // account name + currency (best-effort)
    let acct = { name: "", currency: "INR" };
    try {
      const a = await gaql(cred, token, "SELECT customer.descriptive_name, customer.currency_code FROM customer LIMIT 1");
      const c = (a[0] && a[0].customer) || {};
      acct = { name: c.descriptiveName || "", currency: c.currencyCode || "INR" };
    } catch { /* keep defaults */ }

    // per-campaign rows (spend desc)
    const campRows = await gaql(cred, token,
      `SELECT campaign.id, campaign.name, campaign.status, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.ctr, metrics.average_cpc, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${F}' AND '${T}' ORDER BY metrics.cost_micros DESC`);
    const campaigns = campRows.map((r) => {
      const c = r.campaign || {}, m = r.metrics || {};
      const spend = num(m.costMicros) / 1e6, clicks = num(m.clicks), impr = num(m.impressions);
      const id = String(c.id || "");
      return {
        campaignId: id, campaign: c.name || "", status: c.status || "",
        included: !hasFilter || incSet.has(id),
        spend, impressions: impr, clicks,
        ctr: num(m.ctr) * 100,                 // Google ctr is a 0..1 ratio
        cpc: num(m.averageCpc) / 1e6,          // micros -> ₹
        cpm: impr ? (spend / impr) * 1000 : 0,
        purchases: num(m.conversions), purchaseValue: num(m.conversionsValue),
      };
    });

    // one level down for the accordion: ad groups (Search/Shopping) + asset groups (Pmax),
    // each tagged with its campaign so the client can nest them. Best-effort per query.
    const grp = (row, kind, node) => {
      const c = row.campaign || {}, a = row[node] || {}, m = row.metrics || {};
      const spend = num(m.costMicros) / 1e6, clicks = num(m.clicks), impr = num(m.impressions);
      return { campaign: c.name || "", name: a.name || "", kind,
        spend, impressions: impr, clicks, ctr: impr ? (clicks / impr) * 100 : 0, cpc: clicks ? spend / clicks : 0,
        purchases: num(m.conversions), purchaseValue: num(m.conversionsValue) };
    };
    let groups = [];
    try {
      const ag = await gaql(cred, token,
        `SELECT campaign.name, ad_group.name, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value FROM ad_group WHERE segments.date BETWEEN '${F}' AND '${T}' AND metrics.cost_micros > 0 ORDER BY metrics.cost_micros DESC`);
      groups = groups.concat(ag.map((r) => grp(r, "Ad group", "adGroup")));
    } catch { /* no ad groups (e.g. Pmax-only) */ }
    try {
      const asg = await gaql(cred, token,
        `SELECT campaign.name, asset_group.name, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value FROM asset_group WHERE segments.date BETWEEN '${F}' AND '${T}' AND metrics.cost_micros > 0 ORDER BY metrics.cost_micros DESC`);
      groups = groups.concat(asg.map((r) => grp(r, "Asset group", "assetGroup")));
    } catch { /* asset groups unavailable */ }

    // totals = sum of the INCLUDED campaigns (when a filter is set; else all)
    const counted = campaigns.filter((x) => x.included);
    const sum = (f) => counted.reduce((s, x) => s + f(x), 0);
    const tSpend = sum((x) => x.spend), tClicks = sum((x) => x.clicks), tImpr = sum((x) => x.impressions);
    const totals = {
      spend: tSpend, impressions: tImpr, clicks: tClicks,
      ctr: tImpr ? (tClicks / tImpr) * 100 : 0,
      cpc: tClicks ? tSpend / tClicks : 0,
      cpm: tImpr ? (tSpend / tImpr) * 1000 : 0,
      purchases: sum((x) => x.purchases), purchaseValue: sum((x) => x.purchaseValue),
    };

    // daily series for the chart / P&L day-wise (best-effort). With no filter this is the
    // account-level series; with a filter we pull campaign-level daily rows and sum only the
    // included campaigns so the series matches the filtered totals.
    let series = [];
    try {
      if (hasFilter) {
        const s = await gaql(cred, token,
          `SELECT segments.date, campaign.id, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${F}' AND '${T}' ORDER BY segments.date`);
        const byDate = {};
        s.forEach((r) => {
          const cid = String((r.campaign && r.campaign.id) || "");
          if (!incSet.has(cid)) return;
          const m = r.metrics || {}, d = (r.segments && r.segments.date) || "";
          const e = byDate[d] || (byDate[d] = { date: d, spend: 0, impressions: 0, clicks: 0, purchases: 0, purchaseValue: 0 });
          e.spend += num(m.costMicros) / 1e6; e.impressions += num(m.impressions); e.clicks += num(m.clicks);
          e.purchases += num(m.conversions); e.purchaseValue += num(m.conversionsValue);
        });
        series = Object.values(byDate).sort((a, b) => (a.date < b.date ? -1 : 1));
      } else {
        const s = await gaql(cred, token,
          `SELECT segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value FROM customer WHERE segments.date BETWEEN '${F}' AND '${T}' ORDER BY segments.date`);
        series = s.map((r) => {
          const m = r.metrics || {};
          return { date: (r.segments && r.segments.date) || "", spend: num(m.costMicros) / 1e6, impressions: num(m.impressions), clicks: num(m.clicks), purchases: num(m.conversions), purchaseValue: num(m.conversionsValue) };
        });
      }
    } catch { /* series is optional */ }

    return {
      ok: true,
      account: { id: digits(cred.customerId), name: acct.name, currency: acct.currency },
      currency: acct.currency,
      totals, campaigns, groups, series, filtered: hasFilter,
      generatedAt: new Date().toISOString(),
    };
  } catch (e) {
    return { ok: false, error: e.message || "Google Ads fetch failed" };
  }
}
