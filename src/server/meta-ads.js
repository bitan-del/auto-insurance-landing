/* ==========================================================================
   META ADS — read-only Marketing API insights for the admin Ads panel.

   Pulls spend / reach / impressions / clicks / CTR / CPC / CPM for the
   configured ad account — account totals, and rows at all three levels
   (campaign, ad set, ad), plus Meta-reported purchases/value so the panel can
   show Meta's own ROAS alongside our first-party orders/revenue. Ad-level rows
   also carry the live creative thumbnail + a link to view it in full, so you
   can decide what to kill/scale from this table directly.

   Auth: a long-lived **system-user** token with `ads_read` + `read_insights`
   (config.metaAds.token), against ad account config.metaAds.accountId (act_…).
   Read-only everywhere EXCEPT the CAMPAIGN SWITCHES block at the bottom, which can move a
   campaign / ad set / ad between ACTIVE and PAUSED (needs ads_management) and nothing else.

   Graph API speaks plain TLS to graph.facebook.com, so Node's fetch is fine
   here (unlike DoubleTick, which needs the system curl shim). Every call is
   best-effort: on any failure we return { ok:false, error } and never throw,
   so a Meta outage or an expired token can never break the admin dashboard.
   ========================================================================== */

const GRAPH_VERSION = "v21.0";
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

// Map our requested window to Meta's range params. An explicit from/to (YYYY-MM-DD)
// wins (matches the dashboard calendar); otherwise an explicit time_range of the
// last N days INCLUDING today.
//
// ⚠️ NO date_preset. Meta's last_7d / last_14d / last_30d all END YESTERDAY, while
// "today" covers today alone — so a day-count mapped onto those presets produced
// windows that were not even monotonic: days=1 returned more spend than days=30,
// because the busiest day was the one every multi-day preset left out. Worse, the
// dashboard's own analytics count today, so every Meta number was being compared
// against first-party revenue from a different window.
//
// Dates are resolved in IST because that is the ad account's timezone and Meta
// reads a time_range in the account's own zone; using the server's UTC date would
// slip the window by one day for the first 5.5 hours of every IST day.
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const IST_MS = 5.5 * 3600 * 1000;
const istDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);
function rangeParams(days, from, to) {
  if (isDay(from) && isDay(to)) return { time_range: JSON.stringify({ since: from, until: to }) };
  const d = Math.max(1, Number(days) || 7);
  const now = Date.now();
  return { time_range: JSON.stringify({ since: istDay(now - (d - 1) * 86400000), until: istDay(now) }) };
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

// Pull Meta's own purchase count + value out of the insights `actions` /
// `action_values` arrays (used for Meta-attributed ROAS, shown beside ours).
function purchasesFrom(row) {
  const findVal = (arr) => {
    if (!Array.isArray(arr)) return 0;
    // prefer the omni/standard purchase actions; fall back to any *purchase* type
    const hit = arr.find((a) => a.action_type === "omni_purchase")
      || arr.find((a) => a.action_type === "purchase")
      || arr.find((a) => /purchase/.test(String(a.action_type || "")));
    return hit ? num(hit.value) : 0;
  };
  return { purchases: findVal(row.actions), purchaseValue: findVal(row.action_values) };
}

/* Affiliate funnel counts (owner, 2026-11-21: "make it according to affiliate CPL"). Meta files ONE conversion under
   several action types (lead, offsite_conversion.fb_pixel_lead, onsite_web_lead, ...), so take the first alias that is
   present, never a sum. leads = the Spunkstats partner conversion (Lead); checkouts = taps to the partner offer
   (InitiateCheckout, sent by our pixel and server). */
function firstAction(arr, keys) {
  if (!Array.isArray(arr)) return 0;
  for (const k of keys) { const a = arr.find((x) => x.action_type === k); if (a) return num(a.value); }
  return 0;
}
function funnelFrom(row) {
  return {
    leads: firstAction(row.actions, ["offsite_conversion.fb_pixel_lead", "lead", "onsite_web_lead"]),
    checkouts: firstAction(row.actions, ["offsite_conversion.fb_pixel_initiate_checkout", "initiate_checkout", "omni_initiated_checkout"]),
    linkClicks: firstAction(row.actions, ["link_click"]),
  };
}

function normalizeRow(row) {
  const { purchases, purchaseValue } = purchasesFrom(row);
  const { leads, checkouts, linkClicks } = funnelFrom(row);
  return {
    campaign: row.campaign_name || row.adset_name || row.ad_name || "",
    campaignId: row.campaign_id || "",
    adset: row.adset_name || "",
    adsetId: row.adset_id || "",
    ad: row.ad_name || "",
    adId: row.ad_id || "",
    spend: num(row.spend),
    impressions: num(row.impressions),
    reach: num(row.reach),
    clicks: num(row.clicks),
    ctr: num(row.ctr),                 // %
    cpc: num(row.cpc),                 // ₹ per link/any click
    cpm: num(row.cpm),                 // ₹ per 1000 impressions
    frequency: num(row.frequency),     // impressions / reach — creative fatigue
    purchases,
    purchaseValue,
    leads, checkouts, linkClicks,
  };
}

const FIELDS = "spend,impressions,reach,frequency,clicks,ctr,cpc,cpm,actions,action_values";

// Best-effort: attach each ad's live creative (thumbnail + a link to see it in full) by
// looking up the Ad object's `creative` field for the ad ids that actually spent. Isolated in
// its own try/catch so a hiccup here (e.g. a paused/deleted ad with no creative left) never
// blanks the ad performance numbers, which already succeeded.
/* An ad can carry its destination in three different shapes depending on how it
   was built — a plain link ad, a Dynamic-Creative ad with a url list, or a call
   to action object. Take whichever is present; the caller only needs the path
   to know which landing page the ad sends people to. */
function destinationOf(creative) {
  const c = creative || {};
  const spec = c.object_story_spec || {};
  const cands = [
    spec.link_data && spec.link_data.link,
    spec.video_data && spec.video_data.call_to_action
      && spec.video_data.call_to_action.value && spec.video_data.call_to_action.value.link,
    ...(((c.asset_feed_spec || {}).link_urls || []).map((l) => l && (l.website_url || l.display_url))),
    c.url_tags && null,   // url_tags are query params, never a destination
  ].filter((u) => typeof u === "string" && /^https?:\/\//i.test(u));
  return cands[0] || "";
}

/* Batches of 100: the lookup below is one filtering=IN call plus one adimages call (hashes capped at
   100), sized for the 100-ad page it used to get. The ad rows are paged now (29 Sep 2026), so a long
   window can bring several hundred. */
/* Fresh pictures + post links for a list of ad ids. Meta's image urls are signed and expire, so a url stored days
   ago turns into a broken image (the profit-by-ad tile, 15 Oct 2026); ask again instead of keeping one. */
export async function fetchMetaAdPictures({ config, adIds = [] } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token;
  let acct = String(ma.accountId || "").trim();
  if (!token || !acct) return { ok: false, error: "Meta Ads not configured" };
  if (!/^act_/.test(acct)) acct = "act_" + acct.replace(/\D/g, "");
  const ids = [...new Set(adIds.map(String).filter((x) => /^\d+$/.test(x)))];
  const rows = await attachCreatives(ids.map((adId) => ({ adId })), acct, token);
  const ads = {};
  rows.forEach((r) => { ads[r.adId] = { img: r.imageUrl || r.thumbnailUrl || "", link: r.creativeUrl || "", destPath: r.destPath || "" }; });
  return { ok: true, ads };
}
async function attachCreatives(ads, acct, token) {
  if (ads.length <= 100) return attachCreativesBatch(ads, acct, token);
  const out = [];
  for (let i = 0; i < ads.length; i += 100) out.push(...(await attachCreativesBatch(ads.slice(i, i + 100), acct, token)));
  return out;
}
async function attachCreativesBatch(ads, acct, token) {
  const adIds = ads.filter((a) => a.adId).map((a) => a.adId);
  if (!adIds.length) return ads;
  try {
    const filtering = encodeURIComponent(JSON.stringify([{ field: "ad.id", operator: "IN", value: adIds }]));
    const fields = encodeURIComponent(
      "id,effective_status,creative{thumbnail_url,image_url,image_hash,effective_object_story_id,instagram_permalink_url," +
      "object_story_spec{link_data{link,picture,image_hash},video_data{call_to_action,image_url,image_hash,video_id}}," +
      "asset_feed_spec{link_urls,images,videos}}");
    // thumbnail_url defaults to a ~64px crop, which looks like mud on a card.
    // These two params resize it at source; image_url (full creative) is still
    // preferred where the ad has one.
    const resp = await graphGet(`${GRAPH}/${acct}/ads?fields=${fields}&thumbnail_width=600&thumbnail_height=600&filtering=${filtering}&limit=${adIds.length}&access_token=${encodeURIComponent(token)}`);
    const byId = {};
    (resp.data || []).forEach((a) => { byId[a.id] = a; });

    /* Full-resolution stills. thumbnail_url is a 64px crop and the sizing params
       are ignored through a field expansion, so the only dependable route to a
       usable picture is the account's own image library: every image creative
       references an image_hash, and /adimages turns a batch of hashes into full
       -size urls in one call. Videos have no hash — their creative carries a
       frame url instead, which the fallback chain below picks up. */
    const hashes = [];
    Object.values(byId).forEach((row) => {
      const c = (row && row.creative) || {}, spec = c.object_story_spec || {};
      const h = c.image_hash || (spec.link_data && spec.link_data.image_hash)
        || (spec.video_data && spec.video_data.image_hash);
      if (h && hashes.indexOf(h) < 0) hashes.push(h);
    });
    const byHash = {};
    if (hashes.length) {
      try {
        const hq = encodeURIComponent(JSON.stringify(hashes.slice(0, 100)));
        const imgs = await graphGet(`${GRAPH}/${acct}/adimages?fields=hash,url,permalink_url&hashes=${hq}&access_token=${encodeURIComponent(token)}`);
        (imgs.data || []).forEach((im) => { if (im && im.hash) byHash[im.hash] = im.url || im.permalink_url || ""; });
      } catch { /* no library access — the fallback chain still has something */ }
    }
    return ads.map((a) => {
      const row = byId[a.adId] || {};
      const c = row.creative || {};
      const creativeUrl = c.instagram_permalink_url || (c.effective_object_story_id ? `https://www.facebook.com/${c.effective_object_story_id}` : "");
      const destination = destinationOf(c);
      // Best picture this ad can give us, biggest first — a board shows it at
      // card size, where the 64px thumbnail is unusable.
      const spec = c.object_story_spec || {};
      const hash = c.image_hash || (spec.link_data && spec.link_data.image_hash)
        || (spec.video_data && spec.video_data.image_hash);
      const imageUrl = (hash && byHash[hash])
        || c.image_url
        || (spec.video_data && spec.video_data.image_url)
        || (spec.link_data && spec.link_data.picture)
        || (((c.asset_feed_spec || {}).images || [])[0] || {}).url
        || "";
      // Which keys Meta actually returned, so a missing picture can be diagnosed
      // from the response instead of by guessing at the field list again.
      const creativeKeys = Object.keys(c).join(",");
      // A Dynamic Creative ad is one ad object holding several images/videos that
      // Meta mixes; assetCount > 1 is what lets a caller offer a per-asset drill-in.
      const afs = c.asset_feed_spec || {};
      const assetCount = Math.max((afs.images || []).length, (afs.videos || []).length);
      /* What makes two ads the SAME creative. Ads get duplicated into new ad sets and
         campaigns all the time (the pop-art image ran as three ads in a week), and a
         board that lists ads shows one picture three times and reads as "one ad with
         several creatives". The image hash is the file itself, so it survives a
         duplicate; a video has no hash but keeps its video id. */
      const videoId = (spec.video_data && spec.video_data.video_id) || "";
      const creativeKey = hash ? "img:" + hash : videoId ? "vid:" + videoId : "";
      let destPath = "";
      try { destPath = destination ? new URL(destination).pathname.replace(/\/+$/, "") || "/" : ""; } catch { destPath = ""; }
      return { ...a, thumbnailUrl: c.thumbnail_url || "", imageUrl, imageHash: hash || "", videoId, creativeKey, creativeKeys, assetCount, creativeUrl, destination, destPath, status: row.effective_status || "" };
    });
  } catch {
    return ads; // creative lookup failed — still show the performance numbers, just no thumbnail/link
  }
}

async function graphGet(url) {
  const r = await fetch(url, { method: "GET" });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  if (!r.ok || !json || json.error) {
    const msg = (json && json.error && (json.error.message || json.error.type)) || `HTTP ${r.status}`;
    const err = new Error(msg);
    err.fbCode = json && json.error && json.error.code;
    throw err;
  }
  return json;
}

/* ⚠️ INSIGHTS ARE PAGED — ONE graphGet IS ONE PAGE (28 Sep 2026).
   The daily-series calls read only the first page: 500 campaign×day rows with a filter, Meta's
   default 25 rows without one. Aug 1 → Sep 27 with ~9 campaigns is >500 rows, so every September
   row fell off and the P&L charged August's Meta spend alone for the two months (₹1.75L instead of
   ₹3.77L) — a ₹2.38L phantom profit. Anything that SUMS rows must walk paging.next. */
async function graphGetAll(url, maxPages = 40) {
  const data = [];
  for (let i = 0; i < maxPages && url; i++) {
    const r = await graphGet(url);
    data.push(...(r.data || []));
    url = r.paging && r.paging.next ? r.paging.next : "";
  }
  return { data };
}

/* ---- OPPORTUNITY SCORE + RECOMMENDATIONS (read-only) ----------------------------------------
   What Ads Manager shows as "Applying 2 recommendations can help increase your score by 3 points"
   and, per recommendation, a "Potential outcome" such as "73% more conversions".

   Read-only and best-effort like everything else here: any failure resolves to { ok:false, error }
   so a Meta outage cannot break the panel that calls it.

   ⚠️ lift_estimate IS PROSE, NOT A NUMBER. Meta's documented examples are "Up to 3% more Traffic"
   and "Up to 8% lower cost per result"; production screenshots show "73% more conversions" and
   "10% higher clickthrough rate". So any threshold rule has to parse a percentage out of a
   sentence, across 40+ recommendation types that each word it differently. This function does NOT
   parse — it returns exactly what Meta said, so the parser can be written against real strings
   rather than against a guess about them. Deliberately no threshold logic here.

   recommendation_signature is the stable per-recommendation identity: it is what makes
   "alert once, not every morning" possible without inventing a key. */
export async function fetchMetaRecommendations({ config } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token;
  let acct = String(ma.accountId || "").trim();
  if (!token || !acct) return { ok: false, error: "Meta Ads not configured (token + ad account id required)" };
  if (!/^act_/.test(acct)) acct = "act_" + acct.replace(/\D/g, "");
  const FIELDS = [
    "recommendation_signature", "recommendation_stage", "recommendation_time",
    "type", "object_ids", "lift_estimate", "body", "opportunity_score_lift", "url",
  ].join(",");
  /* ⚠️ PROBES SEVERAL SHAPES ON PURPOSE. The first version came back ok:true with an EMPTY list
     while the same call reported opportunity_score 77 and Ads Manager was offering 3 points of
     lift -- so "no recommendations" was not the truth, the request was looking in the wrong place.
     Meta has two surfaces here and they are easy to conflate:
       - the ACCOUNT EDGE /act_<id>/recommendations, the newer Opportunity Score feed
       - a "recommendations" FIELD on individual campaign / adset / ad objects, which is where the
         older per-object advice has always lived
     Rather than guess which one this account populates, ask both and report what each said.
     "attempts" carries the per-attempt error and result count, because an empty result and an
     unsupported one look identical from the outside and telling them apart is the whole point. */
  const out = { ok: true, account: acct, opportunityScore: null, recommendations: [],
    attempts: [], byObject: [], generatedAt: new Date().toISOString() };
  const tryGet = async (label, url) => {
    try {
      const j = await graphGet(url);
      out.attempts.push({ label, ok: true, keys: Object.keys(j || {}), count: Array.isArray(j && j.data) ? j.data.length : null });
      return j;
    } catch (e) {
      out.attempts.push({ label, ok: false, error: e.message, fbCode: e.fbCode });
      return null;
    }
  };
  // account-level score, separately: it is a field on the account, not on the edge, and a failure
  // here must not cost us the recommendations themselves
  try {
    const a = await graphGet(`${GRAPH}/${acct}?fields=opportunity_score&access_token=${encodeURIComponent(token)}`);
    out.opportunityScore = a && a.opportunity_score != null ? a.opportunity_score : null;
  } catch (e) { out.scoreError = e.message; }
  const T = encodeURIComponent(token);
  // 1. the account edge, with our field list
  const a1 = await tryGet("account-edge+fields", `${GRAPH}/${acct}/recommendations?fields=${FIELDS}&limit=100&access_token=${T}`);
  if (a1 && Array.isArray(a1.data) && a1.data.length) out.recommendations = a1.data;
  /* 2. the same edge with NO field list. An unsupported field can silently empty a response, so the
        default projection separates "nothing is there" from "you asked for the wrong columns". */
  const a2 = await tryGet("account-edge+defaults", `${GRAPH}/${acct}/recommendations?limit=100&access_token=${T}`);
  if (!out.recommendations.length && a2 && Array.isArray(a2.data) && a2.data.length) out.recommendations = a2.data;
  // 3. recommendations as a FIELD on the account object rather than an edge
  const a3 = await tryGet("account-field", `${GRAPH}/${acct}?fields=recommendations&access_token=${T}`);
  if (!out.recommendations.length && a3 && Array.isArray(a3.recommendations) && a3.recommendations.length) out.recommendations = a3.recommendations;
  /* 4. per-campaign, the historical home of Meta's per-object advice. Active only and capped small:
        this is a diagnostic, not a report, and each campaign is its own round trip. */
  const camps = await tryGet("campaigns-list", `${GRAPH}/${acct}/campaigns?fields=id,name,status&effective_status=["ACTIVE"]&limit=10&access_token=${T}`);
  for (const c of (camps && Array.isArray(camps.data) ? camps.data : []).slice(0, 6)) {
    const cr = await tryGet("campaign:" + c.id, `${GRAPH}/${c.id}?fields=recommendations&access_token=${T}`);
    const list = cr && Array.isArray(cr.recommendations) ? cr.recommendations : [];
    out.byObject.push({ level: "campaign", id: c.id, name: c.name, status: c.status, count: list.length, recommendations: list });
  }
  return out;
}

/**
 * Fetch the full Ads breakdown for the admin panel.
 * @returns { ok, account, currency, totals, campaigns[], series[], generatedAt } | { ok:false, error }
 */
export async function fetchMetaAds({ config, days = 7, from, to, excludeCampaignIds } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token;
  let acct = String(ma.accountId || "").trim();
  if (!token || !acct) return { ok: false, error: "Meta Ads not configured (token + ad account id required)" };
  if (!/^act_/.test(acct)) acct = "act_" + acct.replace(/\D/g, "");
  // Campaign selector: when a non-empty include-list is set, only those campaigns count toward
  // totals / daily series / P&L ad spend (the other campaigns in the account — other products,
  // engagement, etc. — are excluded). Empty/unset = include everything (unchanged behaviour).
  /* A LEAVE-OUT list, not an only-these list (25 Sep 2026). The include list it replaced left every
     campaign launched after it was saved out of the totals, until the account's Meta spend read ₹0
     while eight live campaigns were spending. Now a campaign counts unless it was explicitly left out. */
  const excSet = new Set((excludeCampaignIds || []).map(String));
  const hasFilter = excSet.size > 0;

  const range = rangeParams(days, from, to);
  const qs = (extra) => new URLSearchParams({ access_token: token, ...range, ...extra }).toString();

  try {
    // account-level totals (single aggregated row) + currency
    const acctMeta = await graphGet(`${GRAPH}/${acct}?fields=currency,name,timezone_name&access_token=${encodeURIComponent(token)}`);
    const totalsResp = await graphGet(`${GRAPH}/${acct}/insights?${qs({ fields: FIELDS, level: "account" })}`);
    const totalsRow = (totalsResp.data && totalsResp.data[0]) || {};
    const totals = normalizeRow(totalsRow);

    // per-campaign rows (sorted by spend desc), capped
    const campResp = await graphGetAll(`${GRAPH}/${acct}/insights?${qs({ fields: FIELDS + ",campaign_name,campaign_id", level: "campaign", limit: "100", sort: "spend_descending" })}`, 10);   // filtered totals are summed from these
    const campaigns = (campResp.data || []).map(normalizeRow).sort((a, b) => b.spend - a.spend);

    // per-ad-set rows — same metrics one level down, for "which audience/placement is working"
    const adsetResp = await graphGet(`${GRAPH}/${acct}/insights?${qs({ fields: FIELDS + ",adset_name,adset_id,campaign_name,campaign_id", level: "adset", limit: "100", sort: "spend_descending" })}`);
    const adsets = (adsetResp.data || []).map(normalizeRow).sort((a, b) => b.spend - a.spend);

    // per-ad rows — the actual creative/copy — plus its thumbnail + a link to view it in full,
    // so you can act on "which creative to kill/scale" directly from this table.
    /* PAGED (29 Sep 2026): one page held the top 100 ads by spend, so on a long window a page's
       spend on the creative board, the Meta panel and Total ad spend silently lost every ad past 100. */
    const adResp = await graphGetAll(`${GRAPH}/${acct}/insights?${qs({ fields: FIELDS + ",ad_name,ad_id,adset_name,adset_id,campaign_name,campaign_id", level: "ad", limit: "100", sort: "spend_descending" })}`, 5);
    let ads = (adResp.data || []).map(normalizeRow).filter((a) => a.spend > 0).sort((a, b) => b.spend - a.spend);
    ads = await attachCreatives(ads, acct, token);

    // daily spend series (one row per day) for the chart. With no filter this is the account-level
    // series (authoritative). With a filter we pull campaign-level daily rows and sum only the
    // included campaigns, so the chart + P&L match the filtered totals.
    let series;
    if (hasFilter) {
      const dayResp = await graphGetAll(`${GRAPH}/${acct}/insights?${qs({ fields: "spend,impressions,clicks,actions,action_values,campaign_id", level: "campaign", time_increment: "1", limit: "500" })}`);
      const byDate = {};
      (dayResp.data || []).forEach((row) => {
        if (excSet.has(String(row.campaign_id || ""))) return;
        const d = row.date_start || "";
        const e = byDate[d] || (byDate[d] = { date: d, spend: 0, impressions: 0, clicks: 0, purchases: 0, purchaseValue: 0 });
        const { purchases, purchaseValue } = purchasesFrom(row);
        e.spend += num(row.spend); e.impressions += num(row.impressions); e.clicks += num(row.clicks);
        e.purchases += purchases; e.purchaseValue += purchaseValue;
      });
      series = Object.values(byDate).sort((a, b) => (a.date < b.date ? -1 : 1));
    } else {
      const dayResp = await graphGetAll(`${GRAPH}/${acct}/insights?${qs({ fields: "spend,impressions,clicks,actions,action_values", level: "account", time_increment: "1", limit: "500" })}`);
      series = (dayResp.data || []).map((row) => {
        const { purchases, purchaseValue } = purchasesFrom(row);
        return { date: row.date_start || "", spend: num(row.spend), impressions: num(row.impressions), clicks: num(row.clicks), purchases, purchaseValue };
      });
    }

    // mark every campaign included/excluded (UI selector reads this); when filtering, recompute
    // account totals from just the included campaigns so spend / ROAS / P&L all reflect the picks.
    campaigns.forEach((c) => { c.included = !excSet.has(String(c.campaignId)); });
    adsets.forEach((a) => { a.included = !excSet.has(String(a.campaignId)); });
    ads.forEach((a) => { a.included = !excSet.has(String(a.campaignId)); });
    let outTotals = totals;
    if (hasFilter) {
      const inc = campaigns.filter((c) => c.included);
      const t = { spend: 0, impressions: 0, reach: 0, clicks: 0, purchases: 0, purchaseValue: 0, leads: 0, checkouts: 0, linkClicks: 0 };
      inc.forEach((c) => { t.spend += c.spend; t.impressions += c.impressions; t.reach += c.reach; t.clicks += c.clicks; t.purchases += c.purchases; t.purchaseValue += c.purchaseValue; t.leads += c.leads; t.checkouts += c.checkouts; t.linkClicks += c.linkClicks; });
      outTotals = { ...totals, ...t, ctr: t.impressions ? (t.clicks / t.impressions) * 100 : 0, cpc: t.clicks ? t.spend / t.clicks : 0, cpm: t.impressions ? (t.spend / t.impressions) * 1000 : 0 };
    }

    return {
      ok: true,
      account: { id: acct, name: acctMeta.name || "", currency: acctMeta.currency || "INR", timezone: acctMeta.timezone_name || "" },
      currency: acctMeta.currency || "INR",
      totals: outTotals, campaigns, adsets, ads, series,
      filtered: hasFilter,
      generatedAt: new Date().toISOString(),
    };
  } catch (e) {
    return { ok: false, error: e.message || "Meta Ads fetch failed", fbCode: e.fbCode };
  }
}


/* ---- PER-ASSET BREAKDOWN (Dynamic Creative) -------------------------------
   One Dynamic Creative ad carries several images and Meta decides which to show
   whom, so the ad-level row answers "is this ad working" but never "which of
   these pictures is working". Insights can break the same ad down by asset,
   which is the only way to see that.

   Meta accepts exactly ONE asset breakdown per call and rejects the request
   outright when the ad is not Dynamic Creative, so each is tried in turn and
   the first that answers wins. Everything is best-effort: a plain ad, an ad
   whose breakdown Meta will not serve, or a hiccup all resolve to an empty
   list rather than throwing, because this only ever decorates a card that has
   already rendered.

   NOTE ON CONVERSIONS: Meta serves spend/impressions/clicks per asset
   reliably; purchases it often withholds at this grain. Where they are absent
   the caller gets 0 and should say so rather than imply the asset made no
   sales — "not reported at asset level" and "none" are different claims. */
/* Everything Meta will say about what one ad is actually made of. A single ad
   can hold pictures in several different places — a carousel keeps them in
   child_attachments, Dynamic Creative in asset_feed_spec, Advantage+ generates
   its own under degrees_of_freedom_spec — and which one is in play decides
   whether "show me all the graphics" is even answerable. Read-only, admin-only,
   and used to look rather than to guess. */
export async function fetchMetaAdCreativeRaw({ config, adId } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token;
  if (!token) return { ok: false, error: "Meta Ads not configured" };
  if (!adId || !/^\d+$/.test(String(adId))) return { ok: false, error: "adId required" };
  try {
    const fields = encodeURIComponent(
      "id,name,effective_status,creative{id,name,thumbnail_url,image_url,image_hash,object_type," +
      "object_story_spec,asset_feed_spec,degrees_of_freedom_spec,contextual_multi_ads,product_set_id," +
      "effective_object_story_id,instagram_permalink_url}");
    const tk = encodeURIComponent(token);
    const r = await graphGet(`${GRAPH}/${adId}?fields=${fields}&access_token=${tk}`);
    /* The two places a creative can hide that the creative object itself does not show.
       A Flexible-format ad keeps its up-to-ten images on the AD, in
       creative_asset_groups_spec, not on the creative; and an ad that was edited keeps
       every creative it has ever carried on its adcreatives edge. Each is asked for on
       its own, because a field Meta does not recognise fails the whole request — a
       missing answer here must read "could not check", never take the ad down with it. */
    const extra = async (url) => { try { return { ok: true, data: await graphGet(url) }; } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 200) }; } };
    const [groups, history] = await Promise.all([
      extra(`${GRAPH}/${adId}?fields=creative_asset_groups_spec&access_token=${tk}`),
      extra(`${GRAPH}/${adId}/adcreatives?fields=id,name,image_hash,object_type,object_story_spec{link_data{image_hash,child_attachments},video_data{video_id}},asset_feed_spec{images,videos}&limit=50&access_token=${tk}`),
    ]);
    /* Every distinct picture or video this ad has ever been able to show, from all three
       sources. This is the number that answers "did the sale come from this image or one
       of the others": one means there were no others. */
    const media = new Set();
    const addCreative = (c) => {
      if (!c) return;
      const sp = c.object_story_spec || {}, ld = sp.link_data || {}, vd = sp.video_data || {};
      [c.image_hash, ld.image_hash, vd.image_hash].forEach((h) => { if (h) media.add("img:" + h); });
      if (vd.video_id) media.add("vid:" + vd.video_id);
      (ld.child_attachments || []).forEach((ch) => { if (ch && ch.image_hash) media.add("img:" + ch.image_hash); if (ch && ch.video_id) media.add("vid:" + ch.video_id); });
      const af = c.asset_feed_spec || {};
      (af.images || []).forEach((im) => { if (im && im.hash) media.add("img:" + im.hash); });
      (af.videos || []).forEach((v) => { if (v && v.video_id) media.add("vid:" + v.video_id); });
    };
    addCreative(r && r.creative);
    ((history.ok && history.data && history.data.data) || []).forEach(addCreative);
    const gs = (groups.ok && groups.data && groups.data.creative_asset_groups_spec) || null;
    ((gs && gs.groups) || []).forEach((g) => {
      (g.images || []).forEach((im) => { if (im && (im.hash || im.image_hash)) media.add("img:" + (im.hash || im.image_hash)); });
      (g.videos || []).forEach((v) => { if (v && v.video_id) media.add("vid:" + v.video_id); });
    });
    return {
      ok: true, raw: r, assetGroups: groups, creativeHistory: history,
      media: [...media],
      checked: { creative: true, flexibleGroups: groups.ok, history: history.ok },
      historyCount: ((history.ok && history.data && history.data.data) || []).length,
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

/* Every rendering of an ad, as Meta itself draws it.

   This is the honest answer to "show me all the graphics". An ad that holds a
   single image still LOOKS like several in Ads Manager, because each placement
   crops and frames it differently and wraps it in different chrome — a Story is
   9:16 with the page name over it, a Feed card is 1:1 with a headline bar under
   it. Listing hashes cannot show that; only Meta's own renderer can, and
   /previews is it.

   One call per format, each isolated: a format the ad is not eligible for
   (Reels on a link ad, say) is simply dropped rather than failing the set. The
   returned body is an <iframe> whose src is signed and short-lived, so the src
   is handed back for the caller to embed and nothing is cached. */
const PREVIEW_FORMATS = [
  ["MOBILE_FEED_STANDARD", "Facebook feed"],
  ["INSTAGRAM_STANDARD", "Instagram feed"],
  ["INSTAGRAM_STORY", "Instagram story"],
  ["FACEBOOK_STORY_MOBILE", "Facebook story"],
  ["INSTAGRAM_REELS", "Instagram reels"],
  ["DESKTOP_FEED_STANDARD", "Desktop feed"],
  ["RIGHT_COLUMN_STANDARD", "Right column"],
  ["MARKETPLACE_MOBILE", "Marketplace"],
];
export async function fetchMetaAdPreviews({ config, adId } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token;
  if (!token) return { ok: false, error: "Meta Ads not configured" };
  if (!adId || !/^\d+$/.test(String(adId))) return { ok: false, error: "adId required" };
  const out = [];
  for (const [fmt, label] of PREVIEW_FORMATS) {
    try {
      const r = await graphGet(`${GRAPH}/${adId}/previews?ad_format=${fmt}&access_token=${encodeURIComponent(token)}`);
      const body = ((r.data || [])[0] || {}).body || "";
      const m = body.match(/src=\"([^\"]+)\"/) || body.match(/src='([^']+)'/);
      if (!m) continue;
      // the body arrives HTML-escaped inside the JSON string
      const src = m[1].replace(/&amp;/g, "&");
      out.push({ format: fmt, label, src });
    } catch { /* not eligible for this placement — skip it */ }
  }
  return { ok: true, adId: String(adId), previews: out };
}

export async function fetchMetaAdAssets({ config, adId, days = 7, from, to } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token;
  if (!token) return { ok: false, error: "Meta Ads not configured" };
  if (!adId || !/^\d+$/.test(String(adId))) return { ok: false, error: "adId required" };

  const range = rangeParams(days, from, to);
  const fields = "spend,impressions,clicks,ctr,cpc,actions,action_values";
  const tries = [
    { breakdown: "image_asset", key: "image_asset" },
    { breakdown: "video_asset", key: "video_asset" },
  ];
  let lastErr = "";
  for (const t of tries) {
    try {
      const qs = new URLSearchParams({ access_token: token, ...range, fields, breakdowns: t.breakdown, limit: "100" }).toString();
      const r = await graphGet(`${GRAPH}/${adId}/insights?${qs}`);
      const rows = (r.data || []).map((row) => {
        const asset = row[t.key] || {};
        const { purchases, purchaseValue } = purchasesFrom(row);
        return {
          assetId: String(asset.video_id || asset.hash || asset.image_hash || asset.id || ""),
          name: String(asset.name || ""),
          url: String(asset.url || asset.image_url || asset.thumbnail_url || ""),
          spend: num(row.spend),
          impressions: num(row.impressions),
          clicks: num(row.clicks),
          ctr: num(row.ctr),
          cpc: num(row.cpc),
          purchases,
          purchaseValue,
        };
      }).filter((x) => x.spend > 0 || x.impressions > 0);
      if (rows.length) {
        rows.sort((a, b) => b.spend - a.spend);
        const conversionsReported = rows.some((x) => x.purchases > 0);
        return { ok: true, adId: String(adId), kind: t.breakdown, conversionsReported, assets: rows };
      }
    } catch (e) { lastErr = String((e && e.message) || e).slice(0, 200); }
  }
  return { ok: true, adId: String(adId), kind: "", conversionsReported: false, assets: [], note: lastErr || "no per-asset breakdown for this ad" };
}

/* ==========================================================================
   CAMPAIGN SWITCHES — the ONE place this module writes to Meta.
   Everything above is read-only; these three exist so the admin can pause or
   start a campaign, ad set or ad without opening Ads Manager.

   Needs `ads_management` on the token (the original system-user token was
   issued with ads_read only). metaCanEdit() asks Meta which permissions the
   token actually holds, so the panel can say "not allowed yet" plainly
   instead of failing on the first click.

   Only status moves, and only between ACTIVE and PAUSED — no budgets, no
   bids, no deletes, no creative edits. The caller (server.js) checks that the
   object belongs to the configured ad account before calling setMetaStatus.
   ========================================================================== */
async function graphPost(url, form) {
  const body = new URLSearchParams(form).toString();
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  if (!r.ok || !json || json.error) {
    const e = json && json.error;
    const err = new Error((e && (e.error_user_msg || e.message || e.type)) || `HTTP ${r.status}`);
    err.fbCode = e && e.code;
    throw err;
  }
  return json;
}

export async function metaCanEdit({ config } = {}) {
  const token = (config && config.metaAds && config.metaAds.token) || "";
  if (!token) return { ok: false, canEdit: false, error: "Meta Ads not configured" };
  try {
    const r = await graphGet(`${GRAPH}/me/permissions?access_token=${encodeURIComponent(token)}`);
    const granted = (r.data || []).filter((p) => p.status === "granted").map((p) => p.permission);
    return { ok: true, canEdit: granted.includes("ads_management"), granted };
  } catch (e) {
    return { ok: false, canEdit: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

/* One LEVEL at a time, fetched only when asked for: the campaigns of the account, the ad sets
   of one campaign, or the ads of one ad set. The first version pulled all of it at once —
   122 campaigns, 778 ad sets, 2,000+ ads, ~15 paged calls — on every Insights load, and Meta
   answered "User request limit reached", a limit the spend panels share. Paused objects are
   included on purpose: a paused campaign spends nothing, so it never appears in the insights
   rows the rest of the panel is built from, and "start" needs something to click. */
const CTL_FIELDS = {
  campaigns: "id,name,status,effective_status,objective,daily_budget,lifetime_budget,updated_time",
  adsets: "id,name,status,effective_status,campaign_id,daily_budget,lifetime_budget,updated_time",
  ads: "id,name,status,effective_status,campaign_id,adset_id,updated_time",
};
export async function fetchMetaControls({ config, level = "campaigns", parentId = "" } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token, acct = ma.accountId ? (String(ma.accountId).startsWith("act_") ? ma.accountId : "act_" + ma.accountId) : "";
  if (!token || !acct) return { ok: false, error: "Meta Ads not configured" };
  if (!CTL_FIELDS[level]) return { ok: false, error: "bad level" };
  if (level !== "campaigns" && !/^\d+$/.test(String(parentId))) return { ok: false, error: "bad parent" };
  const owner = level === "campaigns" ? acct : parentId;
  try {
    const out = [];
    let url = `${GRAPH}/${owner}/${level}?fields=${encodeURIComponent(CTL_FIELDS[level])}&limit=200&access_token=${encodeURIComponent(token)}`;
    for (let i = 0; i < 3 && url; i++) {          // 600 is plenty for one campaign or one ad set
      const r = await graphGet(url);
      out.push(...(r.data || []));
      url = r.paging && r.paging.next ? r.paging.next : "";
    }
    return { ok: true, account: acct, level, parentId, items: out, fetchedAt: new Date().toISOString() };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

export async function getMetaObject({ config, id } = {}) {
  const token = (config && config.metaAds && config.metaAds.token) || "";
  if (!token || !/^\d+$/.test(String(id || ""))) return { ok: false, error: "bad id" };
  try {
    const r = await graphGet(`${GRAPH}/${id}?fields=id,name,status,effective_status,account_id&access_token=${encodeURIComponent(token)}`);
    return { ok: true, obj: r };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

export async function setMetaStatus({ config, id, status } = {}) {
  const token = (config && config.metaAds && config.metaAds.token) || "";
  if (!token) return { ok: false, error: "Meta Ads not configured" };
  if (!/^\d+$/.test(String(id || ""))) return { ok: false, error: "bad id" };
  if (status !== "ACTIVE" && status !== "PAUSED") return { ok: false, error: "status must be ACTIVE or PAUSED" };
  try {
    const r = await graphPost(`${GRAPH}/${id}`, { status, access_token: token });
    return { ok: !!(r && r.success !== false), raw: r };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300), fbCode: e && e.fbCode };
  }
}

/* Find ads BY NAME, any status and any age — for links whose tags were typed as fixed text
   instead of Meta's dynamic {{ad.name}}. A duplicated ad keeps its original's fixed tags, so its
   clicks name an ad that may be paused, renamed or months old and therefore absent from the
   insights windows the rest of the board is built from. The copy shows the same picture as the
   original, so finding the original by name recovers the creative. Read-only, a handful of
   names at a time (the caller rate-limits and caches every answer). */
export async function findMetaAdsByName({ config, names = [] } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token, acct = ma.accountId ? (String(ma.accountId).startsWith("act_") ? ma.accountId : "act_" + ma.accountId) : "";
  if (!token || !acct) return { ok: false, error: "Meta Ads not configured" };
  const tk = encodeURIComponent(token);
  const fields = encodeURIComponent("id,name,effective_status,campaign{name},adset{name},creative{image_hash,image_url,thumbnail_url,effective_object_story_id,object_story_spec{link_data{image_hash,picture},video_data{image_url,image_hash,video_id}}}");
  const out = {};
  try {
    for (const name of names.slice(0, 15)) {
      const filtering = encodeURIComponent(JSON.stringify([{ field: "name", operator: "EQUAL", value: name }]));
      const r = await graphGet(`${GRAPH}/${acct}/ads?fields=${fields}&filtering=${filtering}&limit=10&thumbnail_width=600&thumbnail_height=600&access_token=${tk}`);
      out[name] = (r.data || []).map((a) => {
        const c = a.creative || {}, sp = c.object_story_spec || {};
        const hash = c.image_hash || (sp.link_data && sp.link_data.image_hash) || (sp.video_data && sp.video_data.image_hash) || "";
        const vid = (sp.video_data && sp.video_data.video_id) || "";
        return { adId: a.id, ad: a.name, campaign: (a.campaign && a.campaign.name) || "", adset: (a.adset && a.adset.name) || "",
          status: a.effective_status || "", imageHash: hash,
          imageUrl: c.image_url || (sp.video_data && sp.video_data.image_url) || (sp.link_data && sp.link_data.picture) || c.thumbnail_url || "",
          creativeUrl: c.effective_object_story_id ? `https://www.facebook.com/${c.effective_object_story_id}` : "",
          creativeKey: hash ? "img:" + hash : vid ? "vid:" + vid : "" };
      });
    }
    // full-size pictures for the hashes, one call
    const hashes = [...new Set(Object.values(out).flat().map((a) => a.imageHash).filter(Boolean))];
    if (hashes.length) {
      try {
        const imgs = await graphGet(`${GRAPH}/${acct}/adimages?fields=hash,url&hashes=${encodeURIComponent(JSON.stringify(hashes.slice(0, 100)))}&access_token=${tk}`);
        const byHash = {}; (imgs.data || []).forEach((im) => { if (im && im.hash && im.url) byHash[im.hash] = im.url; });
        Object.values(out).flat().forEach((a) => { if (a.imageHash && byHash[a.imageHash]) a.imageUrl = byHash[a.imageHash]; });
      } catch { /* the thumbnail stays */ }
    }
    return { ok: true, found: out };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300), found: out };
  }
}

/* ---- LIFETIME, PER AD (read-only) -------------------------------------------------------------
   The creative board's scale / stop call must be made on everything an ad has done since it
   started, not on the day being looked at: an ad launched on the 1st and checked on the 5th was
   being judged on the 5th alone, so one quiet morning said "stop" to an ad that was 3x overall.
   One `date_preset=maximum` insights read per 50 ads (lifetime is the one place a preset is right —
   see the note on rangeParams), the same read for the last 3 IST days (is it holding, or was it a
   spike), and each ad's created_time. Also the funnel the Data Playbook reads, layer by layer:
   3-second video views (hook rate), all clicks and link clicks (CTR), landing page views,
   add to cart, initiate checkout, purchase. */
function actionOf(arr, types) {
  if (!Array.isArray(arr)) return 0;
  for (const t of types) { const hit = arr.find((a) => a.action_type === t); if (hit) return num(hit.value); }
  return 0;
}
const LT_TYPES = {
  lpv: ["omni_landing_page_view", "landing_page_view"],
  atc: ["omni_add_to_cart", "offsite_conversion.fb_pixel_add_to_cart", "add_to_cart"],
  ic: ["omni_initiated_checkout", "offsite_conversion.fb_pixel_initiate_checkout", "initiate_checkout"],
  v3s: ["video_view"],
};
function lifetimeRow(row) {
  const { purchases, purchaseValue } = purchasesFrom(row);
  return {
    spend: num(row.spend), impressions: num(row.impressions), reach: num(row.reach), frequency: num(row.frequency),
    clicks: num(row.clicks), linkClicks: num(row.inline_link_clicks), cpm: num(row.cpm),
    lpv: actionOf(row.actions, LT_TYPES.lpv), atc: actionOf(row.actions, LT_TYPES.atc),
    ic: actionOf(row.actions, LT_TYPES.ic), v3s: actionOf(row.actions, LT_TYPES.v3s),
    purchases, purchaseValue,
  };
}
export async function fetchMetaAdLifetime({ config, adIds = [] } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token;
  let acct = String(ma.accountId || "").trim();
  if (!token || !acct) return { ok: false, error: "Meta Ads not configured" };
  if (!/^act_/.test(acct)) acct = "act_" + acct.replace(/\D/g, "");
  const ids = [...new Set(adIds.map(String).filter((x) => /^\d+$/.test(x)))].slice(0, 150);
  const out = {};
  const now = Date.now();
  /* The windows the board shows beside the lifetime (owner, 25 Sep 2026): today, yesterday, the last
     3 and 7 days. ONE daily-rows call over the last 7 IST days gives all four (aggregated below),
     instead of four separate window calls — that quadrupling of Graph calls was tripping Meta's
     "user request limit" and slowing the board (26 Sep 2026). Per chunk this is now 3 calls
     (lifetime + daily-7 + objects), the same as before the windows were added. */
  const week = JSON.stringify({ since: istDay(now - 6 * 86400000), until: istDay(now) });
  const tDay = istDay(now), yDay = istDay(now - 86400000);
  const d3set = new Set([tDay, yDay, istDay(now - 2 * 86400000)]);
  const F = "ad_id,spend,impressions,reach,frequency,clicks,inline_link_clicks,cpm,actions,action_values";
  const winRow = (l) => ({ spend: l.spend, purchases: l.purchases, purchaseValue: l.purchaseValue, impressions: l.impressions, linkClicks: l.linkClicks });
  const add = (a, l) => { a.spend += l.spend; a.purchases += l.purchases; a.purchaseValue += l.purchaseValue; a.impressions += l.impressions; a.linkClicks += l.linkClicks; };
  try {
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const filtering = JSON.stringify([{ field: "ad.id", operator: "IN", value: chunk }]);
      const q = (extra) => new URLSearchParams({ access_token: token, level: "ad", fields: F, filtering, limit: "500", ...extra }).toString();
      const [life, daily, objs] = await Promise.all([
        graphGet(`${GRAPH}/${acct}/insights?${q({ date_preset: "maximum" })}`),
        graphGet(`${GRAPH}/${acct}/insights?${q({ time_range: week, time_increment: "1" })}`),
        graphGet(`${GRAPH}/?ids=${chunk.join(",")}&fields=created_time,effective_status,name,campaign{id,name,daily_budget,lifetime_budget,smart_promotion_type},adset{id,name,daily_budget,lifetime_budget},creative{effective_object_story_id}&access_token=${encodeURIComponent(token)}`),
      ]);
      (life.data || []).forEach((r) => { if (r.ad_id) out[r.ad_id] = { ...lifetimeRow(r), last3: null, created: "", v: 3 }; });
      // one row per ad per day -> aggregate into today / yesterday / last3 / last7
      (daily.data || []).forEach((r) => {
        if (!r.ad_id) return;
        const x = out[r.ad_id] || (out[r.ad_id] = { ...lifetimeRow({}), last3: null, created: "", v: 3 });
        x.last7 = x.last7 || { spend: 0, purchases: 0, purchaseValue: 0, impressions: 0, linkClicks: 0 };
        x.last3 = x.last3 || { spend: 0, purchases: 0, purchaseValue: 0, impressions: 0, linkClicks: 0 };
        const l = lifetimeRow(r), day = r.date_start || "";
        /* v3: the day rows themselves too, so the Test-net sim can replay its kill rule over a
           REAL ad's week (spend + Meta-reported purchases per IST day). */
        x.days = x.days || {};
        if (day) x.days[day] = { s: Math.round(l.spend * 100) / 100, p: l.purchases };
        add(x.last7, l);
        if (d3set.has(day)) add(x.last3, l);
        if (day === tDay) x.today = winRow(l);
        if (day === yDay) x.yday = winRow(l);
      });
      Object.entries(objs || {}).forEach(([id, o]) => {
        if (!o || !out[id]) return;
        // "2026-09-21T12:34:56+0530" is not a date every browser parses; hand back plain ISO
        const t = Date.parse(String(o.created_time || "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
        out[id].created = Number.isFinite(t) ? new Date(t).toISOString() : "";
        out[id].status = o.effective_status || "";
        /* Where the budget sits decides the scaling step: a campaign budget (CBO) is the
           scaling engine, raised 15-20%; an ad-set budget (ABO) is the testing sandbox, and a
           winner there graduates by its Post ID so the likes and comments come with it. */
        const c = o.campaign || {}, a = o.adset || {};
        const cb = num(c.daily_budget) || num(c.lifetime_budget), ab = num(a.daily_budget) || num(a.lifetime_budget);
        out[id].budget = cb ? { level: "campaign", daily: !!num(c.daily_budget), amount: cb / 100, id: c.id || "", name: c.name || "" }
          : ab ? { level: "adset", daily: !!num(a.daily_budget), amount: ab / 100, id: a.id || "", name: a.name || "" } : null;
        // an Advantage+ shopping campaign is already the broad scaling engine, wherever its budget sits
        if (out[id].budget) out[id].budget.asc = /AUTOMATED_SHOPPING/i.test(String(c.smart_promotion_type || ""));
        out[id].campaignId = c.id || "";
        out[id].campaignName = c.name || "";
        // the ad's own name and ad set: Profit by ad splits an ad's copies by ad set, all time too
        out[id].adName = o.name || "";
        out[id].adsetName = a.name || "";
        out[id].postId = (o.creative && o.creative.effective_object_story_id) || "";
      });
    }
    return { ok: true, ads: out, fetchedAt: new Date().toISOString() };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300), ads: out };
  }
}

/* ---- TODAY, HOUR BY HOUR, PER AD — the Test-net sim's live paper-trading feed (28 Sep 2026) ----
   Read-only. One paged Insights call: every ad that spent today, broken down by the ad account's
   own hour. Meta's insights lag ~15-30 min, so polling this faster than every few minutes buys
   nothing but rate-limit risk ("user request limit" already bit the board once, 26 Sep).
   Falls back to today's totals without the hourly breakdown if Meta refuses the breakdown. */
export async function fetchMetaAdsToday({ config, excludeCampaignIds = [], withCreatives = [] } = {}) {
  const ma = (config && config.metaAds) || {};
  const token = ma.token;
  let acct = String(ma.accountId || "").trim();
  if (!token || !acct) return { ok: false, error: "Meta Ads not configured" };
  if (!/^act_/.test(acct)) acct = "act_" + acct.replace(/\D/g, "");
  const exc = new Set((excludeCampaignIds || []).map(String));
  const base = { access_token: token, level: "ad", date_preset: "today", limit: "500",
    fields: "ad_id,ad_name,adset_name,campaign_id,campaign_name,spend,actions,action_values" };
  try {
    let rows, hourly = true;
    try {
      rows = (await graphGetAll(`${GRAPH}/${acct}/insights?${new URLSearchParams({ ...base, breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone" })}`)).data;
    } catch (e) {
      hourly = false;
      rows = (await graphGetAll(`${GRAPH}/${acct}/insights?${new URLSearchParams(base)}`)).data;
    }
    const ads = {};
    rows.forEach((r) => {
      if (!r.ad_id || exc.has(String(r.campaign_id || ""))) return;
      const a = ads[r.ad_id] || (ads[r.ad_id] = { adId: r.ad_id, ad: r.ad_name || "", adset: r.adset_name || "", campaign: r.campaign_name || "", campaignId: r.campaign_id || "", s: 0, p: 0, hours: {} });
      const s = num(r.spend), p = purchasesFrom(r).purchases;
      a.s += s; a.p += p;
      const hh = String(r.hourly_stats_aggregated_by_advertiser_time_zone || "").slice(0, 2);
      if (hourly && /^\d\d$/.test(hh)) { const e = a.hours[hh] || (a.hours[hh] = { s: 0, p: 0 }); e.s += s; e.p += p; }
    });
    // thumbnails only for the ads the caller has not seen yet (they rarely change)
    const need = withCreatives.filter((id) => ads[id]).slice(0, 100);
    if (need.length) {
      const withC = await attachCreatives(need.map((id) => ({ adId: id, spend: ads[id].s })), acct, token).catch(() => []);
      (withC || []).forEach((c) => { if (ads[c.adId]) Object.assign(ads[c.adId], { imageUrl: c.imageUrl || "", thumbnailUrl: c.thumbnailUrl || "", creativeUrl: c.creativeUrl || "" }); });
    }
    return { ok: true, hourly, ads, fetchedAt: new Date().toISOString() };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}
