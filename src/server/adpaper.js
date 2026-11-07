/* ---- AD PAPER TRADING — the Test-net sim's live, read-only calls on the REAL creatives ----
   Owner, 28 Sep 2026: "I want to know what creative you would scale and what you would stop to
   make it profitable, live from the Meta read API; if your calls are perfect I will make it live."

   So this NEVER touches Meta. Every few minutes it reads today's hourly rows + each ad's last 7
   days, makes a call per creative, and writes a ledger row whenever an ad's call CHANGES. The
   ledger stores the ad's lifetime spend/purchases at that moment; grading later subtracts, so
   "what happened after the call" is measured on the real ad. Because nobody acts on the call the
   ad keeps running, which is exactly the clean natural experiment that proves the rule.

   Calls (same rules as the simulator, same inputs):
     STOP   unsold: spent ≥ killAt since its last sale (and no sale in 7 days)
            proven: its 7-day P&L fell ≥ trailDD below its own best (trailing stop)
     SCALE  proven (≥3 orders in 7d), 7-day CPA ≤ 80% of break-even, last-3-day CPA ≤ break-even,
            and not stopped: raise budget +20% (the owner's CBO step is 15-20%)
     HOLD   everything else (still testing, or profitable without enough proof)
   Grades: STOP is right if the ad LOST money after the call, SCALE is right if it MADE money.
   Graded once ₹500+ has been spent after the call (or 24h passed with no spend = "no data").
   "Orders" are Meta-reported purchases; real COD orders can differ — the unit economics carry
   the delivery rate. */

export const ADPAPER_DEFAULTS = { killAt: 150, grace: 0, trail: 1, trailDD: 1000, aov: 467, deny: 5, del: 44, prod: 90, ship: 75, rtoShip: 0, ops: 0, gst: 18 };

export function unitOf(P) {
  const d = P.del / 100;
  const c = (1 - P.deny / 100) * (d * (P.aov - P.prod) - P.ship - P.ops - (P.rtoShip ? (1 - d) * P.ship : 0));
  return { contrib: c, beCpa: c / (1 + P.gst / 100), gm: 1 + P.gst / 100 };
}

/* One ad's call. `days` = { "YYYY-MM-DD": {s, p} } for the last 7 IST days (today may be partial);
   `hours` = today's { "HH": {s, p} } which, when present, replaces today's day row so the stop
   can fire mid-day rather than at midnight. */
export function callFor(P, { days = {}, hours = null, today = "" }) {
  const U = unitOf(P);
  const seq = [];
  Object.keys(days).sort().forEach((d) => { if (d !== today || !hours) seq.push({ k: d, s: +days[d].s || 0, p: +days[d].p || 0 }); });
  if (hours) Object.keys(hours).sort().forEach((h) => seq.push({ k: today + " " + h + ":00", s: +hours[h].s || 0, p: +hours[h].p || 0 }));
  let s7 = 0, p7 = 0, since = 0, pl = 0, peak = 0;
  seq.forEach((x) => { s7 += x.s; p7 += x.p; pl += x.p * U.contrib - x.s * U.gm; if (pl > peak) peak = pl; since = x.p > 0 ? 0 : since + x.s; });
  const days3 = Object.keys(days).sort().slice(-3);
  let s3 = 0, p3 = 0;
  days3.forEach((d) => { if (d === today && hours) { Object.values(hours).forEach((h) => { s3 += +h.s || 0; p3 += +h.p || 0; }); } else { s3 += +days[d].s || 0; p3 += +days[d].p || 0; } });
  const cpa7 = p7 ? s7 / p7 : 0, cpa3 = p3 ? s3 / p3 : 0, dd = peak - pl;
  const money = (v) => "₹" + Math.round(v).toLocaleString("en-IN");
  const f = { s7, p7, cpa7, pl7: pl, peak, dd, since, s3, p3, cpa3, be: U.beCpa };
  if (s7 >= P.grace) {
    if (p7 === 0 && since >= P.killAt) return { call: "STOP", reason: money(since) + " spent, no sale in 7 days", f };
    if (P.trail && p7 > 0 && dd >= P.trailDD) return { call: "STOP", reason: "P&L fell " + money(dd) + " from its best (trailing stop " + money(P.trailDD) + ")", f };
    if (!P.trail && p7 > 0 && since >= P.killAt) return { call: "STOP", reason: money(since) + " spent since its last sale", f };
  }
  if (p7 >= 3 && cpa7 <= 0.8 * U.beCpa && p3 > 0 && cpa3 <= U.beCpa)
    return { call: "SCALE", reason: "CPA " + money(cpa7) + " vs break-even " + money(U.beCpa) + "; last 3 days " + money(cpa3) + " — raise budget +20%", f };
  if (p7 === 0) return { call: "HOLD", reason: "testing — " + money(since) + " of " + money(P.killAt) + " spent without a sale", f };
  if (cpa7 > U.beCpa) return { call: "HOLD", reason: "selling but above break-even (" + money(cpa7) + " vs " + money(U.beCpa) + "); trailing stop at " + money(Math.max(0, P.trailDD - dd)) + " more loss", f };
  return { call: "HOLD", reason: "profitable (" + money(cpa7) + " CPA) but not enough proof to scale yet", f };
}

export function createAdPaper({ db, getSetting, setSetting, metaConfig, excludedCampaignIds, fetchMetaAdsToday, fetchMetaAdLifetime, istDay }) {
  db.exec("CREATE TABLE IF NOT EXISTS adsim_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, ad_id TEXT, ad_name TEXT, campaign TEXT, call TEXT, reason TEXT, life_s REAL, life_p REAL, s7 REAL, p7 REAL, cpa7 REAL)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_adsim_calls_ad ON adsim_calls(ad_id, id)");
  const qLast = db.prepare("SELECT * FROM adsim_calls WHERE ad_id = ? ORDER BY id DESC LIMIT 1");
  const qIns = db.prepare("INSERT INTO adsim_calls (at, ad_id, ad_name, campaign, call, reason, life_s, life_p, s7, p7, cpa7) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const qRecent = db.prepare("SELECT * FROM adsim_calls WHERE at >= ? ORDER BY id DESC LIMIT 300");

  const params = () => {
    let s = {};
    try { s = JSON.parse(getSetting("adsim_params") || "{}") || {}; } catch {}
    const P = { ...ADPAPER_DEFAULTS };
    for (const k of Object.keys(ADPAPER_DEFAULTS)) if (typeof s[k] === "number" && isFinite(s[k])) P[k] = s[k];
    return P;
  };
  const saveParams = (x) => {
    const P = params();
    for (const k of Object.keys(ADPAPER_DEFAULTS)) if (x && typeof x[k] === "number" && isFinite(x[k])) P[k] = x[k];
    setSetting("adsim_params", JSON.stringify(P));
    return P;
  };

  const state = { at: 0, lifeAt: 0, today: null, life: {}, thumbs: {}, error: "", running: false, hourly: true };
  const TICK_MS = 5 * 60 * 1000, LIFE_MS = 15 * 60 * 1000;

  async function tick(force) {
    if (state.running) return;
    if (!force && getSetting("adsim_paper") === "0") return;
    state.running = true;
    try {
      const cfg = metaConfig();
      if (!cfg.metaAds.token || !cfg.metaAds.accountId) { state.error = "Meta Ads not configured"; return; }
      const needThumbs = Object.keys(state.today ? state.today.ads : {}).filter((id) => !state.thumbs[id]);
      const t = await fetchMetaAdsToday({ config: cfg, excludeCampaignIds: excludedCampaignIds(), withCreatives: needThumbs });
      if (!t.ok) { state.error = t.error || "Meta read failed"; return; }
      // a first sight of an ad: fetch its thumbnail on this same call next time round
      const fresh = Object.keys(t.ads).filter((id) => !state.thumbs[id] && !needThumbs.includes(id));
      Object.values(t.ads).forEach((a) => { if (a.imageUrl || a.thumbnailUrl) state.thumbs[a.adId] = { img: a.imageUrl || a.thumbnailUrl, url: a.creativeUrl || "" }; });
      state.today = t; state.hourly = t.hourly; state.at = Date.now(); state.error = "";
      // lifetime + last-7-day rows for every ad live today AND every ad with an ungraded call
      const openIds = qRecent.all(new Date(Date.now() - 7 * 86400000).toISOString()).map((r) => r.ad_id);
      const ids = [...new Set([...Object.keys(t.ads), ...openIds])].slice(0, 150);
      if (force || Date.now() - state.lifeAt > LIFE_MS || ids.some((id) => !state.life[id])) {
        const L = await fetchMetaAdLifetime({ config: cfg, adIds: ids });
        if (L && L.ads) { Object.assign(state.life, L.ads); state.lifeAt = Date.now(); }
      }
      if (fresh.length) setTimeout(() => { tick(true).catch(() => {}); }, 20 * 1000);
      // record every change of call
      const P = params(), today = istDay(Date.now());
      for (const a of Object.values(t.ads)) {
        const L = state.life[a.adId]; if (!L) continue;
        const c = callFor(P, { days: L.days || {}, hours: t.hourly ? a.hours : null, today });
        const last = qLast.get(a.adId);
        if (!last || last.call !== c.call) {
          qIns.run(new Date().toISOString(), a.adId, a.ad, a.campaign, c.call, c.reason, L.spend || 0, L.purchases || 0, c.f.s7, c.f.p7, c.f.cpa7);
        }
      }
    } catch (e) {
      state.error = String((e && e.message) || e).slice(0, 300);
    } finally { state.running = false; }
  }

  function grade(row, U) {
    const L = state.life[row.ad_id];
    if (!L) return { status: "pending" };
    const s = Math.max(0, (L.spend || 0) - (row.life_s || 0)), p = Math.max(0, (L.purchases || 0) - (row.life_p || 0));
    const pl = p * U.contrib - s * U.gm;
    const ageH = (Date.now() - Date.parse(row.at)) / 3600000;
    const out = { s, p, pl };
    if (row.call === "HOLD") return { ...out, status: "info" };
    if (s < 500) return { ...out, status: ageH >= 24 && s < 1 ? "nodata" : "pending" };
    const right = row.call === "STOP" ? pl < 0 : pl > 0;
    return { ...out, status: right ? "right" : "wrong" };
  }

  function view() {
    const P = params(), U = unitOf(P), today = istDay(Date.now());
    const t = state.today;
    const ads = t ? Object.values(t.ads).map((a) => {
      const L = state.life[a.adId] || null;
      const c = L ? callFor(P, { days: L.days || {}, hours: t.hourly ? a.hours : null, today }) : null;
      const last = qLast.get(a.adId);
      return { adId: a.adId, ad: a.ad, adset: a.adset, campaign: a.campaign, todayS: a.s, todayP: a.p, hours: a.hours,
        status: L ? L.status || "" : "", budget: L ? L.budget || null : null, life: L ? { s: L.spend || 0, p: L.purchases || 0 } : null,
        thumb: state.thumbs[a.adId] || null, call: c ? c.call : "WAIT", reason: c ? c.reason : "reading its last 7 days…", f: c ? c.f : null,
        since: last && c && last.call === c.call ? last.at : "" };
    }) : [];
    const order = { STOP: 0, SCALE: 1, HOLD: 2, WAIT: 3 };
    ads.sort((x, y) => (order[x.call] - order[y.call]) || (y.todayS - x.todayS));
    const rows = qRecent.all(new Date(Date.now() - 14 * 86400000).toISOString());
    const ledger = rows.slice(0, 150).map((r) => ({ ...r, g: grade(r, U), thumb: state.thumbs[r.ad_id] || null }));
    const sc = { STOP: { right: 0, wrong: 0, pending: 0, saved: 0 }, SCALE: { right: 0, wrong: 0, pending: 0, earned: 0 } };
    rows.forEach((r) => {
      if (!sc[r.call]) return; const g = grade(r, U);
      if (g.status === "right" || g.status === "wrong") sc[r.call][g.status]++; else if (g.status === "pending") sc[r.call].pending++;
      if (r.call === "STOP" && g.s != null) sc.STOP.saved += -g.pl;      // what obeying the STOP would have saved
      if (r.call === "SCALE" && g.s != null) sc.SCALE.earned += g.pl;
    });
    return { ok: !state.error || !!t, error: state.error, enabled: getSetting("adsim_paper") !== "0", hourly: state.hourly,
      asOf: state.at ? new Date(state.at).toISOString() : "", lifeAsOf: state.lifeAt ? new Date(state.lifeAt).toISOString() : "",
      params: P, unit: U, ads, ledger, score: sc };
  }

  setInterval(() => { tick(false).catch(() => {}); }, TICK_MS);
  setTimeout(() => { tick(false).catch(() => {}); }, 90 * 1000);
  return { tick, view, params, saveParams, state };
}
